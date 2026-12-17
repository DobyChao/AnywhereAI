/**
 * Fold one turn's events into the facts a digest entry needs (super-agent-tools §3.3, v4 C2). Own work. Pure (no I/O): `TurnFold`.
 *  - query        = the first root `user_message` of the turn (fallback: `turn_started.input`)
 *  - reply        = the LAST assistant text block of the root agent, and only if it came after the last root tool call (text before a tool call is narration);
 *                   phase `commentary` blocks (Codex) never win over a non-commentary block; intermediate blocks are never kept
 *  - tools        = counts per root tool name
 *  - files        = distinct paths of edit tools from BOTH root AND nested sub-agents (`agentPath.length > 0`) (cap 20 stored, total counted)
 *  - filesReadHot = top 10 most-read / key files from read/grep/view tool calls (root + sub-agents) for context handoff anchors
 *  - sub-agent text, tool counts, and `turn_ended` never leak into the root digest
 */
import { LIMITS, nativeQuestionReply } from '@anywhereai/protocol'
import { boundMarkdownHeadTailParts, boundMarkdownText } from './markdown-bound.ts'

export interface TurnEvent { seq: number; kind: string; payload: Record<string, unknown>; agentPath: string[]; receivedAt: number }

/** Keeps a text's first `HEAD` chars, last `TAIL` chars and total length: enough to build "first 3000 + last 800" without holding a huge reply. */
class TextCollector {
  len = 0
  private head = ''
  private tail = ''
  static readonly HEAD = LIMITS.digest.replyText
  static readonly TAIL = 3_200
  add(s: string): void {
    this.len += s.length
    if (this.head.length < TextCollector.HEAD) this.head += s.slice(0, TextCollector.HEAD - this.head.length)
    this.tail = (this.tail + s).slice(-TextCollector.TAIL)
  }
  /** The text capped at `max` characters using Markdown-safe line/block boundaries. */
  value(max: number): { text: string; truncated: boolean } {
    if (this.len <= TextCollector.HEAD) {
      if (this.head.length <= max) return { text: this.head, truncated: false }
      return { text: boundMarkdownText(this.head, max, { tailShare: 0.2 }), truncated: true }
    }
    return { text: boundMarkdownHeadTailParts(this.head, this.tail, max), truncated: true }
  }
}

interface Block { id: string | undefined; phase: string | undefined; text: TextCollector; toolsBefore: number }

export const MAX_FILES_READ_HOT = 10

export interface TurnFacts {
  queryText: string
  queryOrigin: string
  /** True iff this turn contained a root `user_message` (excluding `nativeQuestionReply`) or a `turn_started.input`. */
  hasUserQuery: boolean
  startedAt: number | undefined
  endedAt: number | undefined
  reply: { text: string; len: number; truncated: boolean } | null
  outcome: 'done' | 'stopped' | 'failed' | 'interrupted' | 'waiting_user'
  /** Optional concise error detail carried by `turn_ended.outcome` when `outcome === 'failed'`. */
  outcomeDetail: string | undefined
  toolsUsed: Record<string, number>
  files: { paths: string[]; total: number }
  /** Top 10 most-read / key files explored in this turn via read/view/grep tools (root + sub-agents). */
  filesReadHot: string[]
  /** the window held at least one root event that is part of a turn (not just a bare `turn_ended`) */
  hasContent: boolean
  explicitTurn: number | undefined
  turnRef: { fromSeq: number | undefined; toSeq: number | undefined; engineTurnId: string | undefined }
}

export function originLabel(o: unknown): string {
  const origin = (o ?? {}) as { kind?: string; source?: string }
  if (origin.kind === 'automation') return origin.source === 'chief' ? 'chief' : origin.source ? `automation:${origin.source.slice(0, 80)}` : 'automation'
  if (origin.kind === 'notification') return 'notification'
  return 'you'
}

const EDIT_INPUT_PATH_KEYS = ['path', 'Path', 'file_path', 'filePath', 'target_file', 'TargetFile', 'filename', 'file', 'AbsolutePath', 'absolute_path'] as const
const READ_INPUT_PATH_KEYS = ['path', 'Path', 'file_path', 'filePath', 'target_file', 'TargetFile', 'AbsolutePath', 'absolute_path', 'filename', 'file', 'File', 'SearchPath', 'search_path', 'searchPath'] as const
const READ_INPUT_ARRAY_KEYS = ['paths', 'files', 'filePaths', 'file_paths'] as const

const EDIT_TOOL_NAMES = new Set([
  'edit', 'write', 'write_file', 'edit_file', 'multi_edit', 'apply_patch',
  'replace_file_content', 'multi_replace_file_content', 'write_to_file', 'str_replace_editor', 'create_file',
])
const DIRECT_READ_TOOL_NAMES = new Set([
  'read', 'read_file', 'view_file', 'view_file_outline', 'view_code_item', 'open_file', 'cat', 'read_image',
])
const SEARCH_READ_TOOL_NAMES = new Set([
  'grep', 'grep_search', 'rg', 'ripgrep', 'search', 'find', 'find_by_name', 'glob', 'ls', 'list_dir', 'list',
])
const NOISY_READ_PATH_RE = /(?:^|[\\/])(?:node_modules|\.git|dist|build|__pycache__|\.venv|\.next|coverage)(?:[\\/]|$)/i
const KNOWN_EXTENSIONLESS_FILES = new Set(['dockerfile', 'makefile', 'cmakelists.txt', 'justfile', 'rakefile', 'gemfile', 'readme', 'license', 'procfile'])

function parseToolInputObj(raw: unknown): Record<string, unknown> | undefined {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (!trimmed.startsWith('{') || trimmed.length > 65_536) return undefined
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>
    } catch {
      return undefined
    }
  }
  return undefined
}

function extractPatchFilePaths(patchText: string): string[] {
  const out: string[] = []
  const re = /^\*\*\*\s+(?:Add|Update|Delete)\s+File:\s*(.+)$|^\*\*\*\s+Move to:\s*(.+)$/gm
  let m: RegExpExecArray | null
  while ((m = re.exec(patchText)) !== null) {
    const p = (m[1] ?? m[2] ?? '').trim()
    if (p && p.length <= 4_096 && !out.includes(p)) out.push(p)
  }
  return out
}

function extractEditPathsFromToolInput(raw: unknown, toolName?: string): string[] {
  const out: string[] = []
  const push = (v: unknown): void => {
    if (typeof v !== 'string') return
    const s = v.trim()
    if (s !== '' && s.length <= 4_096 && !out.includes(s)) out.push(s)
  }
  if (typeof raw === 'string' && toolName === 'apply_patch') {
    for (const p of extractPatchFilePaths(raw)) push(p)
    if (out.length > 0) return out
  }
  const obj = parseToolInputObj(raw)
  if (!obj) return out
  for (const key of EDIT_INPUT_PATH_KEYS) push(obj[key])
  if (typeof obj['patch'] === 'string') for (const p of extractPatchFilePaths(obj['patch'])) push(p)
  if (typeof obj['input'] === 'string' && toolName === 'apply_patch') for (const p of extractPatchFilePaths(obj['input'])) push(p)
  if (Array.isArray(obj['edits'])) {
    for (const item of obj['edits']) {
      if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>
        for (const key of EDIT_INPUT_PATH_KEYS) push(rec[key])
      }
    }
  }
  return out
}

function looksLikeConcreteFilePath(rawPath: string): boolean {
  const clean = rawPath.replace(/[?#].*$/, '').trim()
  if (!clean || clean === '.' || clean === '..' || clean === '/' || clean === '\\') return false
  if (clean.endsWith('/') || clean.endsWith('\\')) return false
  const base = clean.slice(Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\')) + 1)
  if (!base || base === '.' || base === '..') return false
  if (KNOWN_EXTENSIONLESS_FILES.has(base.toLowerCase())) return true
  const dot = base.lastIndexOf('.')
  return dot > 0 && dot < base.length - 1 && /^[a-zA-Z0-9]{1,10}$/.test(base.slice(dot + 1))
}

function extractReadPathsFromToolInput(raw: unknown): string[] {
  const obj = parseToolInputObj(raw)
  if (!obj) return []
  const out: string[] = []
  const push = (v: unknown): void => {
    if (typeof v !== 'string') return
    const s = v.trim()
    if (s !== '' && s.length <= 4_096 && !out.includes(s)) out.push(s)
  }
  for (const key of READ_INPUT_PATH_KEYS) push(obj[key])
  for (const key of READ_INPUT_ARRAY_KEYS) {
    const arr = obj[key]
    if (Array.isArray(arr)) for (const item of arr) push(item)
  }
  return out
}

function isEditToolCall(toolKind: unknown, toolNameLower: string): boolean {
  if (toolKind === 'edit') return true
  if (typeof toolKind === 'string' && toolKind !== '' && toolKind !== 'other') return false
  return EDIT_TOOL_NAMES.has(toolNameLower)
}

function classifyReadToolCall(toolKind: unknown, toolNameLower: string): 'direct' | 'search' | null {
  if (toolKind === 'read') return 'direct'
  if (toolKind === 'search') return 'search'
  if (DIRECT_READ_TOOL_NAMES.has(toolNameLower)) return 'direct'
  if (SEARCH_READ_TOOL_NAMES.has(toolNameLower)) return 'search'
  return null
}

function scopedCallId(agentPath: readonly string[], callId: string): string {
  return agentPath.length === 0 ? callId : `${agentPath.join('/')}\0${callId}`
}

export class TurnFold {
  private query: string | undefined
  private queryFromTurnStarted: string | undefined
  private origin = 'you'
  private startedAt: number | undefined
  private cur: Block | undefined
  private lastFinalish: Block | undefined
  private lastAny: Block | undefined
  private toolCount = 0
  private tools: Record<string, number> = {}
  private editCallIds = new Set<string>()
  private readCallIds = new Map<string, 'direct' | 'search'>()
  private files = new Set<string>()
  private readCounts = new Map<string, { count: number; firstOrder: number }>()
  private readOrder = 0
  private content = false
  private end: TurnEvent | undefined
  private released = false
  private firstSeq: number | undefined
  private lastSeq: number | undefined
  private lastReceivedAt: number | undefined

  private recordEditPath(raw: unknown): void {
    if (typeof raw !== 'string') return
    const clean = raw.trim()
    if (clean !== '' && clean.length <= 4_096 && this.files.size < 1_000) {
      this.files.add(clean)
    }
  }

  private recordReadPath(raw: unknown, mode: 'direct' | 'search'): void {
    if (typeof raw !== 'string') return
    const clean = raw.trim()
    if (clean === '' || clean.length > 4_096) return
    if (clean === '.' || clean === '..' || clean === '/' || clean === '\\') return
    if (clean.endsWith('/') || clean.endsWith('\\')) return
    if (NOISY_READ_PATH_RE.test(clean)) return
    if (mode === 'search' && !looksLikeConcreteFilePath(clean)) return
    const prev = this.readCounts.get(clean)
    if (prev) {
      prev.count++
      return
    }
    if (this.readCounts.size >= 500) return
    this.readCounts.set(clean, { count: 1, firstOrder: ++this.readOrder })
  }

  private captureToolFileSignals(e: TurnEvent): void {
    const p = e.payload
    if (e.kind === 'tool_call_started') {
      const name = String(p['toolName'] ?? p['tool'] ?? 'tool').slice(0, 100)
      const nameLower = name.toLowerCase()
      const rawCallId = typeof p['callId'] === 'string' && p['callId'] !== '' ? p['callId'] : undefined
      const callKey = rawCallId ? scopedCallId(e.agentPath, rawCallId) : undefined

      if (isEditToolCall(p['toolKind'], nameLower)) {
        if (callKey && this.editCallIds.size < 1_000) this.editCallIds.add(callKey)
        if (Array.isArray(p['locations'])) {
          for (const l of p['locations'] as { path?: unknown }[]) this.recordEditPath(l?.path)
        }
        for (const path of extractEditPathsFromToolInput(p['input'], nameLower)) {
          this.recordEditPath(path)
        }
        return
      }

      const readMode = classifyReadToolCall(p['toolKind'], nameLower)
      if (readMode) {
        if (callKey && this.readCallIds.size < 1_000) this.readCallIds.set(callKey, readMode)
        if (Array.isArray(p['locations'])) {
          for (const l of p['locations'] as { path?: unknown }[]) this.recordReadPath(l?.path, readMode)
        }
        for (const path of extractReadPathsFromToolInput(p['input'])) {
          this.recordReadPath(path, readMode)
        }
      }
      return
    }

    if (e.kind === 'tool_call_input') {
      const rawCallId = typeof p['callId'] === 'string' && p['callId'] !== '' ? p['callId'] : ''
      if (!rawCallId) return
      const callKey = scopedCallId(e.agentPath, rawCallId)
      if (this.editCallIds.has(callKey)) {
        const nameLower = String(p['toolName'] ?? p['tool'] ?? '').toLowerCase()
        for (const path of extractEditPathsFromToolInput(p['input'], nameLower)) {
          this.recordEditPath(path)
        }
      }
      const readMode = this.readCallIds.get(callKey)
      if (readMode) {
        for (const path of extractReadPathsFromToolInput(p['input'])) {
          this.recordReadPath(path, readMode)
        }
      }
      return
    }

    if (e.kind === 'tool_call_ended') {
      if (Array.isArray(p['diff'])) {
        for (const d of p['diff'] as { path?: unknown }[]) this.recordEditPath(d?.path)
      }
      const rawCallId = typeof p['callId'] === 'string' && p['callId'] !== '' ? p['callId'] : ''
      const readMode = rawCallId ? this.readCallIds.get(scopedCallId(e.agentPath, rawCallId)) : undefined
      if (readMode && Array.isArray(p['locations'])) {
        for (const l of p['locations'] as { path?: unknown }[]) this.recordReadPath(l?.path, readMode)
      }
      return
    }

    if (e.kind === 'doc_written') {
      this.recordEditPath(p['path'])
    }
  }

  feed(e: TurnEvent): void {
    // Nested sub-agent events never enter root text/tools/outcome/turnRef, but their file writes & hot reads ARE captured (v4 C2).
    if (e.agentPath.length > 0) {
      this.captureToolFileSignals(e)
      return
    }
    const p = e.payload
    this.firstSeq ??= e.seq
    this.lastSeq = e.seq
    this.lastReceivedAt = e.receivedAt
    switch (e.kind) {
      case 'user_message': {
        const rawInput = typeof p['input'] === 'string'
          ? p['input'].replace(/^\s*\[Anywhere Pre-Turn Context\]\r?\n[\s\S]*?\r?\n\[\/Anywhere Pre-Turn Context\](?:\r?\n)*/g, '')
          : undefined
        if (rawInput !== undefined && nativeQuestionReply(rawInput)) break
        this.content = true; this.closeBlock()
        if (this.query === undefined && rawInput !== undefined) { this.query = rawInput; this.origin = originLabel(p['origin']) }
        break
      }
      case 'turn_started': {
        this.content = true; this.closeBlock()
        this.startedAt ??= e.receivedAt
        if (typeof p['input'] === 'string' && this.queryFromTurnStarted === undefined) this.queryFromTurnStarted = p['input']
        if (this.query === undefined && p['trigger'] === 'task_notification') this.origin = 'notification'
        break
      }
      case 'turn_yielded': {
        this.content = true; this.closeBlock()
        break
      }
      case 'text_delta': {
        this.content = true
        const id = typeof p['messageId'] === 'string' ? p['messageId'] : undefined
        const phase = typeof p['phase'] === 'string' ? p['phase'] : undefined
        if (!this.cur || this.cur.id !== id) { this.closeBlock(); this.cur = { id, phase, text: new TextCollector(), toolsBefore: 0 } }
        this.cur.text.add(String(p['text'] ?? ''))
        break
      }
      case 'message': {
        if (p['role'] !== 'agent') { if (p['role'] === 'user') this.content = true; break }
        this.content = true; this.closeBlock()
        const b: Block = { id: typeof p['id'] === 'string' ? p['id'] : undefined, phase: undefined, text: new TextCollector(), toolsBefore: 0 }
        b.text.add(String(p['text'] ?? ''))
        this.cur = b; this.closeBlock()
        break
      }
      case 'text_end': this.closeBlock(); break
      case 'tool_call_started': {
        this.content = true
        // a message with an id keeps accumulating across tool calls only if more deltas with that id arrive; the text so far is narration
        this.closeBlock()
        this.toolCount++
        const name = String(p['toolName'] ?? p['tool'] ?? 'tool').slice(0, 100)
        this.tools[name] = (this.tools[name] ?? 0) + 1
        this.captureToolFileSignals(e)
        break
      }
      case 'tool_call_input': {
        this.captureToolFileSignals(e)
        break
      }
      case 'tool_call_ended': {
        this.captureToolFileSignals(e)
        break
      }
      case 'doc_written': {
        if (typeof p['path'] === 'string' && p['path'].trim() !== '') {
          this.content = true
          this.recordEditPath(p['path'])
        }
        break
      }
      case 'released': this.released = true; break
      case 'turn_ended': this.closeBlock(); this.end = e; break
      default: break
    }
  }

  private closeBlock(): void {
    const b = this.cur
    if (!b) return
    this.cur = undefined
    if (b.text.len === 0) return
    b.toolsBefore = this.toolCount
    this.lastAny = b
    if (b.phase !== 'commentary') this.lastFinalish = b
  }

  result(maxReply = LIMITS.digest.replyText, opts?: { allowUnclosed?: boolean }): TurnFacts | undefined {
    if (!this.end && opts?.allowUnclosed !== true) return undefined
    this.closeBlock()
    const best = this.lastFinalish ?? this.lastAny
    // text that precedes the turn's last tool call is narration, not a reply
    const reply = best && best.toolsBefore === this.toolCount ? best : undefined
    const out = this.end?.payload['outcome'] as { kind?: string; failure?: unknown; reason?: unknown; message?: unknown } | undefined
    const outcome: TurnFacts['outcome'] = out?.kind === 'aborted' ? (this.released ? 'interrupted' : 'stopped') : out?.kind === 'failed' ? 'failed' : 'done'
    let outcomeDetail: string | undefined
    if (outcome === 'failed' && out) {
      const reason = typeof out.reason === 'string' && out.reason.trim() !== '' ? out.reason.trim() : undefined
      const message = typeof out.message === 'string' && out.message.trim() !== '' ? out.message.trim() : undefined
      const failure = typeof out.failure === 'string' && out.failure.trim() !== '' ? out.failure.trim() : undefined
      const parts = [failure, reason ?? message].filter((x, i, arr): x is string => Boolean(x) && arr.indexOf(x) === i)
      if (parts.length > 0) outcomeDetail = parts.join(': ').slice(0, 240)
    }
    const v = reply?.text.value(maxReply)
    const paths = [...this.files]
    const filesReadHot = [...this.readCounts.entries()]
      .sort((a, b) => b[1].count - a[1].count || a[1].firstOrder - b[1].firstOrder)
      .slice(0, MAX_FILES_READ_HOT)
      .map(([p]) => p)
    return {
      queryText: this.query ?? this.queryFromTurnStarted ?? '',
      queryOrigin: this.origin,
      hasUserQuery: this.query !== undefined || this.queryFromTurnStarted !== undefined,
      startedAt: this.startedAt,
      endedAt: this.end?.receivedAt ?? this.lastReceivedAt,
      reply: reply && v ? { text: v.text, len: reply.text.len, truncated: v.truncated } : null,
      outcome,
      outcomeDetail,
      toolsUsed: this.tools,
      files: { paths: paths.slice(0, 20), total: paths.length },
      filesReadHot,
      hasContent: this.content,
      explicitTurn: typeof this.end?.payload['turn'] === 'number' ? (this.end.payload['turn'] as number) : undefined,
      turnRef: {
        fromSeq: this.firstSeq,
        toSeq: this.end?.seq ?? this.lastSeq,
        engineTurnId: typeof this.end?.payload['inputId'] === 'string' ? (this.end.payload['inputId'] as string) : undefined,
      },
    }
  }
}
