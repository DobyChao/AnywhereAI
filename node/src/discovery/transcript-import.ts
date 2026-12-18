/**
 * Lossless full-transcript importers and on-disk native store scanners for bidirectional session interoperability.
 *
 * Converts Claude Code JSONL, Codex rollout JSONL (v1 flat & v2 envelope), and native ACP agent stores into
 * deterministic, idempotent `SessionEventDraft[]` batches with `source: { streamId: 'import:<engineRef>', seq, index }`.
 * Because `SessionStore.append()` deduplicates on `(source_stream, source_seq, source_index)`, both initial import
 * and incremental catch-up (`afterSourceSeq`) are 100% idempotent.
 */
import { existsSync, readdirSync, readFileSync, statSync, type Dirent } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  BackgroundTaskTracker,
  boundText,
  canonicalizeToolStart,
  classifyFailure,
  compactDiffToHunks,
  DEFAULT_TOOL_OUTPUT_MAX_BYTES,
  deriveDiffs,
  extractSubagentIdsFromOutput,
  LIMITS,
  sanitizePgText,
  sanitizePgValue,
  subagentCallOf,
  utf8ByteLength,
  type SessionEventDraft,
} from '@anywhereai/protocol'
import { clip, isObj, readJsonlWindow, readPossiblyZstText, str, textOfContent, toMs } from './lines.ts'
import type { DiscoveredSession } from './types.ts'
import type { ExternalRunState, ImportedHistoryBatch } from '../adapters/types.ts'
import { extractToolCallDescription } from '../adapters/background-helpers.ts'

const MAX_IMPORT_FILE_BYTES = 24 * 1024 * 1024 // 24 MiB safety ceiling per transcript
const MAX_IMPORT_LONG_TEXT = 180_000
const MAX_IMPORT_TOOL_INPUT = 32_768
const MAX_IMPORT_TOOL_PART_TEXT = 64_000
const MAX_IMPORT_TOOL_TOTAL_TEXT = 160_000
const MAX_IMPORT_DIFF_SIDE = 48_000
const MAX_IMPORT_DIFF_TOTAL = 160_000
const MAX_IMPORT_DIFF_FILES = 200
const MAX_IMPORT_PAGE_BYTES = 700_000
const CLAUDE_SYSTEM_PREFIXES = ['<command-name>', '<local-command-', '<system-reminder>', '<task-notification', 'Caveat:', '[Request interrupted']
const CODEX_NOISE_PREFIXES = ['<environment_context>', '<user_instructions>', '# AGENTS.md', '<permissions']

/** Recency ceilings guarding against crashed/abandoned external processes without terminal markers (Orca pattern). */
export const TRANSCRIPT_RUNNING_RECENCY_MS = 5 * 60_000
export const BG_MONITORING_RECENCY_MS = 30 * 60_000
export const CODEX_TASK_RUNNING_RECENCY_MS = 10 * 60_000
export const ANTIGRAVITY_DB_RUNNING_RECENCY_MS = 15 * 60_000
export const CLAUDE_TERMINAL_STOP_REASONS = new Set(['end_turn', 'max_tokens', 'stop_sequence', 'refusal'])

function safeStatMtimeMs(file: string): number | undefined {
  try { return statSync(file).mtimeMs } catch { return undefined }
}

/**
 * Per-file memo for the native ACP store scan (`scanNativeAcpStores`), which runs on every external-session sync
 * pass. A file whose (size, mtime, inode) did not change is not read or parsed again. `compute` returning `null`
 * (corrupt or skipped file) is memoized too; a throw is not.
 */
const storeScanMemo = new Map<string, { stamp: string; value: unknown }>()
const STORE_SCAN_MEMO_MAX = 8_192
function memoStoreFile<T>(scope: string, file: string, compute: () => T): T {
  let stamp: string
  try {
    const st = statSync(file)
    stamp = `${st.size}:${st.mtimeMs}:${st.ino}`
  } catch {
    return compute()
  }
  const key = `${scope}\u0000${file}`
  const hit = storeScanMemo.get(key)
  if (hit && hit.stamp === stamp) {
    storeScanMemo.delete(key)
    storeScanMemo.set(key, hit)
    return hit.value as T
  }
  const value = compute()
  storeScanMemo.delete(key)
  storeScanMemo.set(key, { stamp, value })
  while (storeScanMemo.size > STORE_SCAN_MEMO_MAX) {
    const oldest = storeScanMemo.keys().next().value
    if (oldest === undefined) break
    storeScanMemo.delete(oldest)
  }
  return value
}

/** Test hook: clears the store-scan memo and returns how many entries it held. */
export function resetStoreScanMemo(): number {
  const n = storeScanMemo.size
  storeScanMemo.clear()
  return n
}

function copySession<T extends { recent: unknown[] }>(s: T): T {
  return { ...s, recent: [...s.recent] }
}

/** True when both the file modification time and the latest transcript timestamp fall within `maxAgeMs` of `now`. */
export function isFreshExternalActivity(
  now: number,
  maxAgeMs: number,
  fileMtimeMs: number | undefined,
  lastAt: number | undefined,
): boolean {
  if (fileMtimeMs !== undefined && now - fileMtimeMs > maxAgeMs) return false
  if (lastAt !== undefined && now - lastAt > maxAgeMs) return false
  return fileMtimeMs !== undefined || lastAt !== undefined
}

/** Resolve live Antigravity run state from `conversation_summaries.db` columns, guarded by recency against crashed apps. */
export function resolveAntigravityDbState(input: {
  status?: string | undefined
  notFullyIdle?: unknown
  killed?: unknown
  dbLastAt?: number | undefined
  transcriptAt?: number | undefined
  now?: number | undefined
}): ExternalRunState | undefined {
  const killed = input.killed === true || input.killed === 1 || input.killed === '1'
  if (killed) return 'idle'
  const st = (input.status ?? '').trim().toUpperCase()
  const notFullyIdle = input.notFullyIdle === true || input.notFullyIdle === 1 || input.notFullyIdle === '1'
  const now = input.now ?? Date.now()
  const freshness = Math.max(input.dbLastAt ?? 0, input.transcriptAt ?? 0)
  const fresh = freshness > 0 && now - freshness <= ANTIGRAVITY_DB_RUNNING_RECENCY_MS
  if (st.includes('WAITING')) return fresh ? 'waiting_user' : 'idle'
  // Antigravity sets `status = 'CASCADE_RUN_STATUS_IDLE'` while keeping `not_fully_idle = 1`
  // whenever the LLM yields its turn to wait for a running background task or subagent wakeup.
  if (st === 'CASCADE_RUN_STATUS_RUNNING' || st.includes('RUNNING') || notFullyIdle) {
    return fresh ? 'running' : 'idle'
  }
  if (st === 'CASCADE_RUN_STATUS_IDLE' || st === 'IDLE') return 'idle'
  return undefined
}

/** True when a finalized event sequence ends with an unclosed root `turn_started`. */
export function hasOpenRootTurn(events: readonly SessionEventDraft[]): boolean {
  let open = false
  for (const ev of events) {
    if (Array.isArray(ev.agentPath) && ev.agentPath.length > 0) continue
    if (ev.kind === 'turn_started' || ev.kind === 'turn_yielded') open = true
    else if (ev.kind === 'turn_ended') open = false
  }
  return open
}

/** Classify a Claude assistant record's turn lifecycle following Orca's `decodeClaudeTurnLifecycle` rules. */
export function classifyClaudeAssistantLifecycle(msg: Record<string, unknown>): 'working' | 'completed' | undefined {
  const stopReason = str(msg['stop_reason'])
  const content = msg['content']
  let hasToolUse = false
  let hasText = false
  let hasRenderable = false
  if (typeof content === 'string') {
    if (content.trim().length > 0) { hasText = true; hasRenderable = true }
  } else if (Array.isArray(content)) {
    for (const item of content) {
      if (!isObj(item)) continue
      const bType = str(item['type'])
      if (bType === 'tool_use') hasToolUse = true
      else if (bType === 'text' && typeof item['text'] === 'string' && item['text'].trim().length > 0) {
        hasText = true
        hasRenderable = true
      } else if (bType === 'thinking' || bType === 'redacted_thinking') {
        hasRenderable = true
      }
    }
  }
  if (hasToolUse || stopReason === 'tool_use') return 'working'
  if (stopReason !== undefined && CLAUDE_TERMINAL_STOP_REASONS.has(stopReason)) {
    // Claude often emits a `thinking` line and sibling `text` line both stamped `stop_reason: 'end_turn'`.
    // Only treat the message as turn-complete once renderable content is present (or non-thinking stop).
    return hasText || hasRenderable ? 'completed' : undefined
  }
  if (msg['stop_reason'] == null && hasRenderable && !hasToolUse) return 'completed'
  return undefined
}

/**
 * Normalize an imported working directory path: resolves `file://` URIs, strips trailing slashes
 * (preserving `/` and Windows drive roots like `C:/`), and rejects empty strings.
 */
export function normalizeImportedCwd(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  let s = raw.trim()
  if (!s) return undefined
  if (s.startsWith('file://')) {
    try { s = fileURLToPath(s) } catch { return undefined }
  }
  if (!s.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(s)) return undefined
  while (s.length > 1 && !/^[A-Za-z]:[\\/]$/.test(s) && (s.endsWith('/') || s.endsWith('\\'))) {
    s = s.slice(0, -1)
  }
  return s || undefined
}

/** True when a path is just the filesystem root (`/` or `C:/`) and should lose to any concrete workspace path. */
export function isRootLikeCwd(p: string | undefined): boolean {
  if (!p) return true
  const s = p.trim()
  return s === '' || s === '/' || /^[A-Za-z]:[\\/]?$/.test(s)
}

type ValidTaskStatus = 'pending' | 'running' | 'paused' | 'completed' | 'failed' | 'stopped'

function normalizeTaskStatus(raw: string | undefined): ValidTaskStatus | undefined {
  if (!raw) return undefined
  const s = raw.trim().toLowerCase()
  if (s === 'pending' || s === 'queued' || s === 'waiting' || s === 'scheduled' || s === 'created') return 'pending'
  if (s === 'running' || s === 'in_progress' || s === 'active' || s === 'started' || s === 'working' || s === 'event' || s === 'update') return 'running'
  if (s === 'paused' || s === 'suspended') return 'paused'
  if (s === 'completed' || s === 'done' || s === 'succeeded' || s === 'success') return 'completed'
  if (s === 'failed' || s === 'error' || s === 'errored' || s === 'timeout' || s === 'timed_out') return 'failed'
  if (s === 'stopped' || s === 'killed' || s === 'cancelled' || s === 'canceled' || s === 'aborted') return 'stopped'
  return undefined
}

const VALID_TASK_TYPES = new Set(['shell', 'agent', 'tool', 'workflow', 'other'])

/**
 * Enforce all `@anywhereai/protocol` `SessionEventDraftSchema` scalar/array bounds AND WebSocket frame safety
 * ceilings on an imported event so `node.session.import_history` and `GET /sessions/:id/snapshot` never fail
 * Zod validation or `E_PAYLOAD_TOO_LARGE` on huge diffs, long tool commands, or oversize outputs.
 */
export function sanitizeImportedEvent(ev: SessionEventDraft): SessionEventDraft {
  // Use `Object.entries` rather than object spread so no non-JSON Symbol keys can ever leak into wire frames.
  const raw: Record<string, unknown> = Object.fromEntries(Object.entries(ev as unknown as Record<string, unknown>))
  const clamp = (v: unknown, maxBytes: number): string | undefined => {
    if (typeof v !== 'string') return undefined
    return utf8ByteLength(v) <= maxBytes ? v : boundText(v, maxBytes, { mode: 'head-tail' }).text
  }
  if (typeof raw['sessionId'] === 'string') raw['sessionId'] = raw['sessionId'].slice(0, 200)
  if (isObj(raw['source']) && typeof raw['source']['streamId'] === 'string') {
    raw['source'] = { ...raw['source'], streamId: raw['source']['streamId'].slice(0, 200) }
  }
  switch (raw['kind']) {
    case 'turn_ended': {
      const oc = isObj(raw['outcome']) ? raw['outcome'] : undefined
      const kind = oc && typeof oc['kind'] === 'string' ? oc['kind'] : 'completed'
      if (kind === 'completed') {
        raw['outcome'] = oc?.['structuredOutput'] !== undefined
          ? { kind: 'completed', structuredOutput: oc['structuredOutput'] }
          : { kind: 'completed' }
      } else if (kind === 'aborted' || kind === 'interrupted' || kind === 'cancelled' || kind === 'canceled') {
        raw['outcome'] = { kind: 'aborted' }
      } else if (kind === 'failed') {
        const rawReason = typeof oc?.['reason'] === 'string'
          ? oc['reason']
          : typeof oc?.['message'] === 'string'
            ? oc['message']
            : 'turn failed'
        const reason = rawReason.slice(0, 8_000)
        const rawFailure = typeof oc?.['failure'] === 'string' && oc['failure'].trim()
          ? oc['failure'].trim().slice(0, 60)
          : classifyFailure(reason)
        const nextOutcome: Record<string, unknown> = { kind: 'failed', failure: rawFailure, reason }
        if (typeof oc?.['status'] === 'number' && Number.isInteger(oc['status'])) nextOutcome['status'] = oc['status']
        if (typeof oc?.['resetsAt'] === 'string') nextOutcome['resetsAt'] = oc['resetsAt']
        if (oc?.['credential'] === 'missing' || oc?.['credential'] === 'rejected') nextOutcome['credential'] = oc['credential']
        raw['outcome'] = nextOutcome
      } else {
        raw['outcome'] = { kind: 'completed' }
      }
      break
    }
    case 'task_started':
      raw['taskId'] = (typeof raw['taskId'] === 'string' && raw['taskId'].trim() ? raw['taskId'].trim() : 'task').slice(0, 200)
      raw['taskType'] = typeof raw['taskType'] === 'string' && VALID_TASK_TYPES.has(raw['taskType']) ? raw['taskType'] : 'other'
      if (typeof raw['nativeType'] === 'string') raw['nativeType'] = raw['nativeType'].slice(0, 100)
      if (typeof raw['description'] === 'string') raw['description'] = raw['description'].slice(0, 2_000)
      if (typeof raw['toolCallId'] === 'string') raw['toolCallId'] = raw['toolCallId'].slice(0, 200)
      if (typeof raw['childSessionId'] === 'string') raw['childSessionId'] = raw['childSessionId'].slice(0, 200)
      if (typeof raw['model'] === 'string') raw['model'] = raw['model'].slice(0, 200)
      if (typeof raw['effort'] === 'string') raw['effort'] = raw['effort'].slice(0, 60)
      if (typeof raw['cwd'] === 'string') raw['cwd'] = raw['cwd'].slice(0, 4_096)
      break
    case 'task_updated': {
      raw['taskId'] = (typeof raw['taskId'] === 'string' && raw['taskId'].trim() ? raw['taskId'].trim() : 'task').slice(0, 200)
      if (raw['status'] !== undefined) {
        const norm = typeof raw['status'] === 'string' ? normalizeTaskStatus(raw['status']) : undefined
        if (norm) raw['status'] = norm
        else delete raw['status']
      }
      if (typeof raw['nativeType'] === 'string') raw['nativeType'] = raw['nativeType'].slice(0, 100)
      if (typeof raw['description'] === 'string') raw['description'] = raw['description'].slice(0, 2_000)
      if (typeof raw['error'] === 'string') raw['error'] = raw['error'].slice(0, 2_000)
      if (typeof raw['model'] === 'string') raw['model'] = raw['model'].slice(0, 200)
      if (typeof raw['effort'] === 'string') raw['effort'] = raw['effort'].slice(0, 60)
      if (typeof raw['cwd'] === 'string') raw['cwd'] = raw['cwd'].slice(0, 4_096)
      break
    }
    case 'task_ended': {
      raw['taskId'] = (typeof raw['taskId'] === 'string' && raw['taskId'].trim() ? raw['taskId'].trim() : 'task').slice(0, 200)
      const norm = typeof raw['status'] === 'string' ? normalizeTaskStatus(raw['status']) : undefined
      raw['status'] = norm === 'completed' || norm === 'failed' || norm === 'stopped' ? norm : 'completed'
      if (typeof raw['summary'] === 'string') raw['summary'] = clamp(raw['summary'], MAX_IMPORT_LONG_TEXT) ?? ''
      if (typeof raw['outputFile'] === 'string') raw['outputFile'] = raw['outputFile'].slice(0, 4_096)
      break
    }
    case 'user_message':
      if (typeof raw['input'] === 'string') raw['input'] = clamp(raw['input'], MAX_IMPORT_LONG_TEXT) ?? ''
      break
    case 'text_delta':
      if (typeof raw['text'] === 'string') raw['text'] = clamp(raw['text'], MAX_IMPORT_LONG_TEXT) ?? ''
      break
    case 'reasoning':
      if (isObj(raw['content']) && raw['content']['kind'] === 'text' && typeof raw['content']['text'] === 'string') {
        raw['content'] = { ...raw['content'], text: clamp(raw['content']['text'], MAX_IMPORT_LONG_TEXT) ?? '' }
      }
      break
    case 'tool_call_started':
      raw['callId'] = (typeof raw['callId'] === 'string' && raw['callId'].trim() ? raw['callId'].trim() : 'tc').slice(0, 200)
      raw['tool'] = (typeof raw['tool'] === 'string' && raw['tool'].trim() ? raw['tool'].replace(/[\r\n]+/g, ' ').trim() : 'tool').slice(0, 200)
      if (typeof raw['server'] === 'string') raw['server'] = raw['server'].slice(0, 200)
      if (typeof raw['toolName'] === 'string') raw['toolName'] = raw['toolName'].slice(0, 200)
      if (typeof raw['title'] === 'string') raw['title'] = raw['title'].slice(0, 2_000)
      if (typeof raw['input'] === 'string') raw['input'] = clamp(raw['input'], MAX_IMPORT_TOOL_INPUT)
      if (Array.isArray(raw['locations'])) {
        raw['locations'] = (raw['locations'] as unknown[])
          .filter((l): l is Record<string, unknown> => isObj(l) && typeof l['path'] === 'string')
          .slice(0, 100)
          .map((l) => ({ ...l, path: String(l['path']).slice(0, 4_096) }))
      }
      break
    case 'tool_call_progress':
      raw['callId'] = (typeof raw['callId'] === 'string' && raw['callId'].trim() ? raw['callId'].trim() : 'tc').slice(0, 200)
      if (typeof raw['output'] === 'string') raw['output'] = clamp(raw['output'], MAX_IMPORT_TOOL_PART_TEXT) ?? ''
      if (typeof raw['outputDelta'] === 'string') raw['outputDelta'] = clamp(raw['outputDelta'], MAX_IMPORT_TOOL_PART_TEXT) ?? ''
      break
    case 'tool_call_ended':
      raw['callId'] = (typeof raw['callId'] === 'string' && raw['callId'].trim() ? raw['callId'].trim() : 'tc').slice(0, 200)
      if (Array.isArray(raw['content'])) {
        let remaining = MAX_IMPORT_TOOL_TOTAL_TEXT
        const parts: Record<string, unknown>[] = []
        for (const p of (raw['content'] as unknown[]).filter(isObj).slice(0, 200)) {
          if (p['type'] === 'text' && typeof p['text'] === 'string') {
            if (remaining <= 0) continue
            const limit = Math.min(MAX_IMPORT_TOOL_PART_TEXT, remaining)
            const txt = clamp(p['text'], limit) ?? ''
            remaining -= utf8ByteLength(txt)
            parts.push({ ...p, text: txt })
          } else {
            parts.push(p)
          }
        }
        raw['content'] = parts
      }
      if (Array.isArray(raw['diff'])) {
        const compacted: Array<{ path: string; oldText: string | null; newText: string }> = []
        for (const d of (raw['diff'] as unknown[])
          .filter((x): x is Record<string, unknown> => isObj(x) && typeof x['path'] === 'string' && typeof x['newText'] === 'string')) {
          if (compacted.length >= MAX_IMPORT_DIFF_FILES) break
          const path = String(d['path']).slice(0, 4_096)
          const rawOld = typeof d['oldText'] === 'string' ? d['oldText'] : null
          const rawNew = String(d['newText'])
          for (const h of compactDiffToHunks({ path, oldText: rawOld, newText: rawNew })) {
            if (compacted.length >= MAX_IMPORT_DIFF_FILES) break
            compacted.push(h)
          }
        }
        let remaining = MAX_IMPORT_DIFF_TOTAL
        const diffs: Array<{ path: string; oldText: string | null; newText: string }> = []
        for (const d of compacted) {
          const oldBudget = Math.min(MAX_IMPORT_DIFF_SIDE, Math.max(0, Math.floor(remaining / 2)))
          const oldText = d.oldText !== null
            ? (oldBudget > 0 ? clamp(d.oldText, oldBudget) ?? '' : '')
            : null
          if (oldText !== null) remaining -= utf8ByteLength(oldText)
          const newBudget = Math.min(MAX_IMPORT_DIFF_SIDE, Math.max(0, remaining))
          const newText = newBudget > 0 ? clamp(d.newText, newBudget) ?? '' : ''
          remaining -= utf8ByteLength(newText)
          diffs.push({ path: d.path, oldText, newText })
        }
        raw['diff'] = diffs
      }
      break
    case 'plan':
      if (Array.isArray(raw['entries'])) {
        raw['entries'] = (raw['entries'] as unknown[])
          .filter(isObj)
          .slice(0, 200)
          .map((e) => ({ ...e, text: String(e['text'] ?? '').slice(0, 2_000) }))
      }
      break
    case 'model':
      if (typeof raw['model'] === 'string') raw['model'] = raw['model'].slice(0, 200)
      break
    case 'effort':
      if (typeof raw['effort'] === 'string') raw['effort'] = raw['effort'].slice(0, 60)
      break
    default:
      break
  }
  return raw as unknown as SessionEventDraft
}

/**
 * Side-table marker for synthetic/asynchronous completion events (e.g. Antigravity background-task
 * `SYSTEM_MESSAGE` completions) so `finalizeImportedEvents()` attaches them to `(lastRealSeq, index: 1..k)`
 * without shifting `nextRealSeq` for subsequent real transcript steps — and without attaching any Symbol
 * property onto the event object (Zod v4's `z.record(z.string(), ...)` in `encodeFrame` rejects Symbol keys!).
 */
const attachToPrevSeqEvents = new WeakSet<object>()

/**
 * Guarantee structural completeness on an imported event timeline across every agent/store:
 * - Every real transcript event gets strictly monotonic `(source.seq, index: 0)`.
 * - Synthetic closing events (closing dangling `tool_call_started` or `turn_started` before a subsequent
 *   `user_message` or at EOF when `!keepOpenTurn`) and `ATTACH_TO_PREV_SEQ` completions attach to
 *   `(lastRealSeq, index: 1..k)` so live mid-turn tailing -> turn completion -> subsequent turns preserve
 *   100% invariant `(streamId, seq, index)` identities.
 * - When `keepOpenTurn` is `true` (actively running external session), the trailing open root turn and its
 *   in-flight tool calls stay open at EOF so Hub/UI reflect genuine live running state.
 */
export function finalizeImportedEvents(
  rawEvents: readonly SessionEventDraft[],
  opts: {
    sessionId: string
    streamId: string
    fallbackAt?: number | undefined
    keepOpenTurn?: boolean | undefined
    /** Terminal outcome used when closing an unclosed trailing root turn at EOF (default `completed`). */
    eofOutcome?: { kind: 'completed' } | { kind: 'aborted' } | { kind: 'failed'; failure: 'runtime_exited'; reason: string } | undefined
    closeCallPayload?: ((callId: string) => Record<string, unknown> | undefined) | undefined
  },
): SessionEventDraft[] {
  const out: SessionEventDraft[] = []
  const openCalls = new Map<string, number>()
  let openTurn = false
  const fallbackTs = opts.fallbackAt ?? Date.now()
  let lastEventAt = 0
  let nextRealSeq = 0
  let lastRealSeq = -1
  let nextSyntheticIndex = 1

  const currentTs = (): number => (lastEventAt > 0 ? lastEventAt : fallbackTs)

  const pushReal = (ev: SessionEventDraft): void => {
    const seq = nextRealSeq++
    lastRealSeq = seq
    nextSyntheticIndex = 1
    const receivedAt = typeof ev.receivedAt === 'number' && Number.isFinite(ev.receivedAt) && ev.receivedAt > 0 ? ev.receivedAt : currentTs()
    lastEventAt = Math.max(lastEventAt, receivedAt)
    out.push(sanitizeImportedEvent({
      ...ev,
      sessionId: opts.sessionId,
      agentPath: Array.isArray(ev.agentPath) ? ev.agentPath : [],
      receivedAt,
      source: { streamId: opts.streamId, seq, index: 0 },
    } as SessionEventDraft))
  }

  const pushSyntheticClose = (ev: SessionEventDraft): void => {
    const seq = lastRealSeq >= 0 ? lastRealSeq : nextRealSeq++
    const index = lastRealSeq >= 0 ? nextSyntheticIndex++ : 0
    if (lastRealSeq < 0) lastRealSeq = seq
    const receivedAt = typeof ev.receivedAt === 'number' && Number.isFinite(ev.receivedAt) && ev.receivedAt > 0 ? ev.receivedAt : currentTs()
    lastEventAt = Math.max(lastEventAt, receivedAt)
    out.push(sanitizeImportedEvent({
      ...ev,
      sessionId: opts.sessionId,
      agentPath: Array.isArray(ev.agentPath) ? ev.agentPath : [],
      receivedAt,
      source: { streamId: opts.streamId, seq, index },
    } as SessionEventDraft))
  }

  const closeOpenCalls = (at: number, result: 'ok' | 'failed' = 'ok'): void => {
    for (const [callId, startedAt] of openCalls) {
      const extra = opts.closeCallPayload?.(callId)
      pushSyntheticClose({
        kind: 'tool_call_ended',
        callId,
        result,
        ...(extra ?? {}),
        sessionId: opts.sessionId,
        agentPath: [],
        receivedAt: Math.max(at, startedAt),
      } as unknown as SessionEventDraft)
    }
    openCalls.clear()
  }

  for (const ev of rawEvents) {
    const isRoot = !Array.isArray(ev.agentPath) || ev.agentPath.length === 0
    const evAt = typeof ev.receivedAt === 'number' && Number.isFinite(ev.receivedAt) && ev.receivedAt > 0 ? ev.receivedAt : currentTs()
    const attachPrev = attachToPrevSeqEvents.has(ev)
    if (attachPrev) {
      if (isRoot && ev.kind === 'tool_call_ended') {
        const sanitized = sanitizeImportedEvent(ev)
        const cid = String((sanitized as { callId?: unknown }).callId ?? 'tc')
        openCalls.delete(cid)
        pushSyntheticClose(sanitized)
        continue
      }
      pushSyntheticClose(ev)
      continue
    }
    if (isRoot && ev.kind === 'user_message') {
      const prevAt = currentTs()
      if (openCalls.size > 0) closeOpenCalls(prevAt)
      if (openTurn) {
        pushSyntheticClose({
          kind: 'turn_ended',
          outcome: { kind: 'completed' },
          sessionId: opts.sessionId,
          agentPath: [],
          receivedAt: prevAt,
        } as unknown as SessionEventDraft)
        openTurn = false
      }
      pushReal(ev)
      continue
    }
    if (isRoot && ev.kind === 'turn_ended') {
      if (openCalls.size > 0) closeOpenCalls(evAt)
      if (openTurn) {
        pushReal(ev)
        openTurn = false
      }
      continue
    }
    if (isRoot && ev.kind === 'turn_started') {
      if (openTurn) continue
      openTurn = true
      pushReal(ev)
      continue
    }
    if (isRoot && ev.kind === 'turn_yielded') {
      if (!openTurn) openTurn = true
      pushReal(ev)
      continue
    }
    if (isRoot && ev.kind === 'tool_call_started') {
      const sanitized = sanitizeImportedEvent(ev)
      const cid = String((sanitized as { callId?: unknown }).callId ?? 'tc')
      if (!openTurn) {
        openTurn = true
        pushReal({
          kind: 'turn_started',
          sessionId: opts.sessionId,
          agentPath: [],
          receivedAt: evAt,
        } as unknown as SessionEventDraft)
      }
      openCalls.set(cid, evAt)
      pushReal(sanitized)
      continue
    }
    if (isRoot && ev.kind === 'tool_call_ended') {
      const sanitized = sanitizeImportedEvent(ev)
      const cid = String((sanitized as { callId?: unknown }).callId ?? 'tc')
      openCalls.delete(cid)
      pushReal(sanitized)
      continue
    }
    pushReal(ev)
  }

  if (!opts.keepOpenTurn) {
    const eofAt = currentTs()
    const outcome = opts.eofOutcome ?? { kind: 'completed' as const }
    const callRes: 'ok' | 'failed' = outcome.kind === 'completed' ? 'ok' : 'failed'
    if (openCalls.size > 0) closeOpenCalls(eofAt, callRes)
    if (openTurn) {
      pushSyntheticClose({
        kind: 'turn_ended',
        outcome,
        sessionId: opts.sessionId,
        agentPath: [],
        receivedAt: eofAt,
      } as unknown as SessionEventDraft)
    }
  }
  return out
}

/** Sanitize every event and metadata field in an `ImportedHistoryBatch` before wire transport. */
export function sanitizeImportedBatch(batch: ImportedHistoryBatch): ImportedHistoryBatch {
  const normCwd = normalizeImportedCwd(batch.cwd)
  return {
    ...batch,
    ...(typeof batch.title === 'string' ? { title: sanitizePgText(batch.title).slice(0, 500) } : {}),
    ...(normCwd ? { cwd: sanitizePgText(normCwd).slice(0, 4_096) } : {}),
    ...(typeof batch.model === 'string' ? { model: sanitizePgText(batch.model).slice(0, 200) } : {}),
    events: batch.events.map((ev) => sanitizePgValue(sanitizeImportedEvent(ev))),
  }
}

interface SyncSqliteStatement {
  all(...params: unknown[]): Array<Record<string, unknown>>
  get(...params: unknown[]): Record<string, unknown> | undefined
}
interface SyncSqliteDb {
  exec(sql: string): void
  prepare(sql: string): SyncSqliteStatement
  close(): void
}
type SyncSqliteCtor = new (path: string, opts?: { readOnly?: boolean }) => SyncSqliteDb

let cachedSyncSqlite: SyncSqliteCtor | null | undefined

function getSyncSqlite(): SyncSqliteCtor | null {
  if (cachedSyncSqlite !== undefined) return cachedSyncSqlite
  try {
    const req = createRequire(import.meta.url)
    const mod = req('node:sqlite') as { DatabaseSync?: SyncSqliteCtor }
    cachedSyncSqlite = typeof mod.DatabaseSync === 'function' ? mod.DatabaseSync : null
  } catch {
    cachedSyncSqlite = null
  }
  return cachedSyncSqlite
}

function sqliteColumns(db: SyncSqliteDb, table: string): Set<string> {
  try {
    const rows = db.prepare(`PRAGMA table_info(${table})`).all()
    return new Set(rows.map((r) => String(r['name'] ?? '')).filter(Boolean))
  } catch {
    return new Set()
  }
}

function sqliteHasTable(db: SyncSqliteDb, table: string): boolean {
  try {
    const row = db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name=?`).get(table)
    return Boolean(row)
  } catch {
    return false
  }
}

function parseTimestampMs(v: unknown): number | undefined {
  if (typeof v === 'string') {
    const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(v) ? v.replace(' ', 'T') : v
    const t = Date.parse(normalized)
    if (!Number.isNaN(t)) return t
  }
  return toMs(v)
}

function parseWorkspaceUris(raw: unknown): string | undefined {
  let arr: unknown[] | undefined
  if (Array.isArray(raw)) {
    arr = raw
  } else if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) arr = parsed
    } catch {
      if (raw.startsWith('file://') || raw.startsWith('/')) arr = [raw]
    }
  }
  if (!arr) return undefined
  let rootFallback: string | undefined
  for (const item of arr) {
    const p = normalizeImportedCwd(item)
    if (!p) continue
    if (!isRootLikeCwd(p)) return p
    rootFallback ??= p
  }
  return rootFallback
}

export interface AntigravitySummaryMeta {
  cwd?: string
  title?: string
  lastAt?: number
  status?: string
  notFullyIdle?: unknown
  killed?: unknown
  externalState?: ExternalRunState
}

function lookupAntigravitySummaryMeta(
  storeDir: string,
  engineRef: string,
  now = Date.now(),
): AntigravitySummaryMeta | undefined {
  if (!storeDir || !engineRef) return undefined
  const dbPath = join(storeDir, 'conversation_summaries.db')
  const DbCtor = existsSync(dbPath) ? getSyncSqlite() : null
  if (!DbCtor || !existsSync(dbPath)) return undefined
  let db: SyncSqliteDb | undefined
  try {
    db = new DbCtor(dbPath, { readOnly: true })
    db.exec('PRAGMA busy_timeout = 3000')
    if (!sqliteHasTable(db, 'conversation_summaries')) return undefined
    const cols = sqliteColumns(db, 'conversation_summaries')
    if (!cols.has('conversation_id')) return undefined
    const sel = [
      'title', 'preview', 'workspace_uris', 'last_modified_time', 'last_user_input_time',
      'status', 'not_fully_idle', 'killed',
    ].filter((c) => cols.has(c))
    if (sel.length === 0) return undefined
    const row = db.prepare(`SELECT ${sel.join(', ')} FROM conversation_summaries WHERE conversation_id = ? LIMIT 1`).get(engineRef)
    if (!row) return undefined
    const cwd = parseWorkspaceUris(row['workspace_uris'])
    const rawTitle = str(row['title']) ?? str(row['preview'])
    const title = rawTitle ? clip(rawTitle.replace(/\s+/g, ' ').trim(), 200) : undefined
    const lastAt = parseTimestampMs(row['last_modified_time']) ?? parseTimestampMs(row['last_user_input_time'])
    const status = typeof row['status'] === 'string' ? row['status'] : undefined
    const notFullyIdle = row['not_fully_idle']
    const killed = row['killed']
    const externalState = resolveAntigravityDbState({ status, notFullyIdle, killed, dbLastAt: lastAt, now })
    return {
      ...(cwd ? { cwd } : {}),
      ...(title ? { title } : {}),
      ...(lastAt !== undefined ? { lastAt } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(notFullyIdle !== undefined ? { notFullyIdle } : {}),
      ...(killed !== undefined ? { killed } : {}),
      ...(externalState !== undefined ? { externalState } : {}),
    }
  } catch {
    return undefined
  } finally {
    try { db?.close() } catch { /* ignore */ }
  }
}

/** Look up authoritative Antigravity session metadata (`cwd`, `title`, `lastAt`, `externalState`) from local `conversation_summaries.db`. */
export function lookupAntigravitySessionMeta(
  homeDir: string,
  engineRef: string,
  sourceStore?: string,
  now = Date.now(),
): AntigravitySummaryMeta | undefined {
  if (!homeDir || !isSafePathSegment(engineRef)) return undefined
  const stores: string[] = []
  const pushStore = (s: string | undefined): void => {
    if (!s || !isSafePathSegment(s)) return
    if (!stores.includes(s)) stores.push(s)
  }
  pushStore(sourceStore)
  pushStore('antigravity')
  pushStore('antigravity-cli')
  for (const appData of stores) {
    const storePath = join(homeDir, '.gemini', appData)
    if (!isContainedPath(join(homeDir, '.gemini'), storePath)) continue
    const hit = lookupAntigravitySummaryMeta(storePath, engineRef, now)
    if (hit && (hit.cwd || hit.title || hit.externalState)) return hit
  }
  return undefined
}

/** Extract working directory from Antigravity transcript metadata (`Command Working Directory:` / `Active Workspaces:`). */
function extractCwdFromAntigravityText(text: string): string | undefined {
  if (!text) return undefined
  const cmdCwd = /Command Working Directory:\s*([^\r\n]+)/i.exec(text)?.[1]
  const normCmd = normalizeImportedCwd(cmdCwd)
  if (normCmd && !isRootLikeCwd(normCmd)) return normCmd
  const activeBlock = /Active Workspaces:\s*\r?\n((?:\s*-\s+[^\r\n]+\r?\n?)+)/i.exec(text)?.[1]
  if (activeBlock) {
    for (const line of activeBlock.split(/\r?\n/)) {
      const m = /^\s*-\s+(.+)$/.exec(line)
      const norm = normalizeImportedCwd(m?.[1])
      if (norm && !isRootLikeCwd(norm)) return norm
    }
  }
  return undefined
}

function inferAntigravityStoreDir(transcriptFile: string): string | undefined {
  // `<storeDir>/brain/<conversationId>/.system_generated/logs/transcript[_full].jsonl`
  const logsDir = dirname(transcriptFile)
  if (basename(logsDir) !== 'logs') return undefined
  const sysDir = dirname(logsDir)
  if (basename(sysDir) !== '.system_generated') return undefined
  const convDir = dirname(sysDir)
  const brainDir = dirname(convDir)
  if (basename(brainDir) !== 'brain') return undefined
  return dirname(brainDir)
}

export interface TranscriptImportOptions {
  sessionId: string
  engineRef: string
  afterSourceSeq?: number | undefined
  maxEvents?: number | undefined
  maxBytes?: number | undefined
  /**
   * Internal in-process full-file read mode (bypasses per-page wire caps in `paginateDrafts`).
   * Used exclusively by `DeviceNode.probeLocalTranscriptStatus` so >550 KB transcripts are never truncated at page 1.
   */
  includeAll?: boolean | undefined
  /** Explicit external run state override (e.g. queried from remote SQLite over SSH). */
  externalState?: ExternalRunState | undefined
  /** Original file mtime in epoch ms (critical for remote temp-file copies so local write time does not spoof freshness). */
  fileMtimeMs?: number | undefined
  /** Optional clock override for deterministic tests. */
  now?: number | undefined
}

function readBoundedLines(file: string): { lines: string[]; fileTruncated: boolean } {
  const { text, truncated } = readPossiblyZstText(file, MAX_IMPORT_FILE_BYTES)
  const lines = text.split(/\r?\n/)
  if (truncated) lines.shift() // drop partial first line
  return { lines, fileTruncated: truncated }
}

function paginateDrafts(
  allEvents: SessionEventDraft[],
  opts: TranscriptImportOptions,
  fileTruncated: boolean,
): Pick<ImportedHistoryBatch, 'events' | 'nextSourceSeq' | 'hasMore' | 'truncated' | 'totalMessages'> {
  const after = opts.afterSourceSeq ?? -1
  const maxEvents = Math.min(opts.maxEvents ?? 300, LIMITS.maxBatchEvents)
  const maxBytes = Math.min(opts.maxBytes ?? 550_000, MAX_IMPORT_PAGE_BYTES)
  // Include all events strictly after `after`, PLUS synthetic closing events (`index > 0`) attached
  // to `seq === after` so an active turn that transitions to completed with 0 new transcript lines
  // (or before a new Turn 2 arrives) delivers its closing `tool_call_ended` / `turn_ended` cleanly.
  const filtered = allEvents.filter((e) => {
    const seq = e.source?.seq ?? 0
    if (seq > after) return true
    return after >= 0 && seq === after && (e.source?.index ?? 0) > 0
  })
  if (opts.includeAll === true) {
    const nextSourceSeq = filtered.length > 0
      ? (filtered[filtered.length - 1]!.source?.seq ?? Math.max(0, after))
      : Math.max(0, after)
    const totalMessages = allEvents.filter((e) => e.kind === 'user_message').length
    return {
      events: filtered,
      nextSourceSeq,
      hasMore: false,
      truncated: fileTruncated,
      totalMessages,
    }
  }
  // Group contiguous events sharing the same `source.seq` so a page boundary never splits
  // `(seq, index=0)` from its synthetic closing `(seq, index=1..k)`. Groups are built lazily and sized only until
  // the page is full: sizing every remaining event on every page made a paginated import quadratic.
  const page: SessionEventDraft[] = []
  let bytes = 0
  let hasMore = false
  let lastAddedSeq = -1
  let i = 0
  while (i < filtered.length) {
    const seq = filtered[i]!.source?.seq ?? 0
    let j = i
    let groupBytes = 0
    while (j < filtered.length && (filtered[j]!.source?.seq ?? 0) === seq) {
      groupBytes += utf8ByteLength(JSON.stringify(filtered[j])) + 2
      j += 1
    }
    const groupLen = j - i
    const wouldExceedHardCap = page.length > 0 && page.length + groupLen > LIMITS.maxBatchEvents
    const wouldExceedCount = page.length > 0 && page.length + groupLen > maxEvents
    const wouldExceedBytes = page.length > 0 && bytes + groupBytes > maxBytes
    const onlyAtAfterSoFar = page.length > 0 && lastAddedSeq === after && seq > after
    if (wouldExceedHardCap || ((wouldExceedCount || wouldExceedBytes) && !onlyAtAfterSoFar)) {
      hasMore = true
      break
    }
    for (let k = i; k < j; k++) page.push(filtered[k]!)
    bytes += groupBytes
    lastAddedSeq = seq
    i = j
  }
  const nextSourceSeq = page.length > 0
    ? (page[page.length - 1]!.source?.seq ?? Math.max(0, after))
    : Math.max(0, after)
  const totalMessages = allEvents.filter((e) => e.kind === 'user_message').length
  return {
    events: page,
    nextSourceSeq,
    hasMore,
    truncated: fileTruncated || hasMore,
    totalMessages,
  }
}

/**
 * Parsed-transcript cache shared by paginated imports. The hub pulls history 300 events per page, and each page used
 * to re-read and re-parse the whole transcript (a 20 MB file ≈ 100 full parses for one import). The full parse is
 * now computed once per file state and every page is sliced from it with `paginateDrafts`.
 *
 * - Keyed by importer + file + every option that changes the parse (session id, engine ref, run-state override,
 *   mtime override, test clock); page options (`afterSourceSeq`, `maxEvents`, `maxBytes`, `includeAll`) are not part
 *   of the key.
 * - Invalidated when the file's (size, mtime, ino, ctime) changes, so appended lines and replaced files re-parse.
 * - Also expires after `TRANSCRIPT_IMPORT_CACHE_TTL_MS`: the "still running" verdict depends on the wall clock
 *   (recency windows of 5–30 min), so a cached verdict is at most this stale.
 * - Bounded by entry count and by the summed source-file size (parsed events are roughly proportional).
 * Callers never mutate returned events (`sanitizeImportedBatch` maps to new objects), so entries are shared.
 */
export const TRANSCRIPT_IMPORT_CACHE_TTL_MS = 15_000
const TRANSCRIPT_IMPORT_CACHE_MAX_ENTRIES = 8
const TRANSCRIPT_IMPORT_CACHE_MAX_SOURCE_BYTES = 96 * 1024 * 1024
interface TranscriptImportCacheEntry { stamp: string; at: number; bytes: number; full: ImportedHistoryBatch }
const transcriptImportCache = new Map<string, TranscriptImportCacheEntry>()
let transcriptImportCacheBytes = 0
const transcriptImportCacheStats = { hits: 0, misses: 0 }

/** Test/diagnostic hook: drop all cached parses and return hit/miss counters since the last reset. */
export function resetTranscriptImportCache(): { hits: number; misses: number } {
  const out = { ...transcriptImportCacheStats }
  transcriptImportCache.clear()
  transcriptImportCacheBytes = 0
  transcriptImportCacheStats.hits = 0
  transcriptImportCacheStats.misses = 0
  return out
}

function cachedTranscriptImport(
  kind: string,
  file: string,
  opts: TranscriptImportOptions,
  run: (file: string, opts: TranscriptImportOptions) => ImportedHistoryBatch,
): ImportedHistoryBatch {
  let st: ReturnType<typeof statSync>
  try { st = statSync(file) } catch { return run(file, opts) }
  if (!st.isFile()) return run(file, opts)
  let extraStamp = ''
  if (kind === 'claude' && isSafePathSegment(opts.engineRef)) {
    const baseDir = dirname(file)
    const subDir = join(baseDir, opts.engineRef, 'subagents')
    if (isContainedPath(baseDir, subDir)) {
      try {
        const subSt = statSync(subDir)
        if (subSt.isDirectory()) {
          let maxMtime = subSt.mtimeMs
          let totalSize = 0
          let fileCount = 0
          try {
            const entries = readdirSync(subDir)
            for (const name of entries) {
              if (!name.endsWith('.jsonl')) continue
              fileCount++
              if (fileCount > 32) break
              try {
                const fst = statSync(join(subDir, name))
                if (fst.isFile()) {
                  if (fst.mtimeMs > maxMtime) maxMtime = fst.mtimeMs
                  totalSize += fst.size
                }
              } catch { /* ignore transient file */ }
            }
          } catch { /* ignore unreadable subDir */ }
          extraStamp = `:sub:${String(subSt.mtimeMs)}:${String(fileCount)}:${String(maxMtime)}:${String(totalSize)}`
        }
      } catch { /* no subagents dir */ }
    }
  }
  const stamp = `${String(st.size)}:${String(st.mtimeMs)}:${String(st.ino)}:${String(st.ctimeMs)}${extraStamp}`
  const key = [kind, file, opts.sessionId, opts.engineRef, opts.externalState ?? '', String(opts.fileMtimeMs ?? ''), String(opts.now ?? '')].join('\u0000')
  const nowMs = Date.now()
  let entry = transcriptImportCache.get(key)
  if (entry !== undefined && entry.stamp === stamp && nowMs - entry.at <= TRANSCRIPT_IMPORT_CACHE_TTL_MS) {
    transcriptImportCacheStats.hits++
    transcriptImportCache.delete(key)
    transcriptImportCache.set(key, entry)
  } else {
    transcriptImportCacheStats.misses++
    const full = run(file, {
      sessionId: opts.sessionId,
      engineRef: opts.engineRef,
      includeAll: true,
      ...(opts.externalState !== undefined ? { externalState: opts.externalState } : {}),
      ...(opts.fileMtimeMs !== undefined ? { fileMtimeMs: opts.fileMtimeMs } : {}),
      ...(opts.now !== undefined ? { now: opts.now } : {}),
    })
    if (entry !== undefined) { transcriptImportCache.delete(key); transcriptImportCacheBytes -= entry.bytes }
    entry = { stamp, at: nowMs, bytes: Number(st.size), full }
    transcriptImportCache.set(key, entry)
    transcriptImportCacheBytes += entry.bytes
    for (const [k, e] of transcriptImportCache) {
      if (transcriptImportCache.size <= TRANSCRIPT_IMPORT_CACHE_MAX_ENTRIES && transcriptImportCacheBytes <= TRANSCRIPT_IMPORT_CACHE_MAX_SOURCE_BYTES) break
      if (k === key) continue
      transcriptImportCache.delete(k)
      transcriptImportCacheBytes -= e.bytes
    }
  }
  const { events, nextSourceSeq: _n, hasMore: _h, truncated, totalMessages, ...meta } = entry.full
  const paged = paginateDrafts(events, opts, truncated)
  // Early-return results (unreadable/empty store) never carried a message count; keep that shape.
  if (totalMessages === undefined) { const { totalMessages: _drop, ...rest } = paged; return { ...meta, ...rest } }
  return { ...meta, ...paged }
}

/** Locate a Claude Code JSONL transcript file under `<claudeRoot>/projects`. */
export function findClaudeTranscriptFile(claudeRoot: string, engineRef: string): string | undefined {
  if (!claudeRoot || !isSafePathSegment(engineRef)) return undefined
  return cachedTranscriptPath(`claude\u0000${claudeRoot}\u0000${engineRef}`, () => findClaudeTranscriptFileUncached(claudeRoot, engineRef))
}

/**
 * Resolved transcript paths, so each import page / sync pass does not re-list every Claude project directory or walk
 * the whole Codex sessions tree. Only hits are cached, and a hit is re-validated with `existsSync` (a moved, deleted
 * or zstd-archived rollout falls back to a fresh lookup).
 */
const transcriptPathCache = new Map<string, string>()
const TRANSCRIPT_PATH_CACHE_MAX = 2_048
function cachedTranscriptPath(key: string, find: () => string | undefined): string | undefined {
  const hit = transcriptPathCache.get(key)
  if (hit !== undefined) {
    if (existsSync(hit)) return hit
    transcriptPathCache.delete(key)
  }
  const found = find()
  if (found !== undefined) {
    transcriptPathCache.set(key, found)
    if (transcriptPathCache.size > TRANSCRIPT_PATH_CACHE_MAX) {
      const oldest = transcriptPathCache.keys().next().value
      if (oldest !== undefined) transcriptPathCache.delete(oldest)
    }
  }
  return found
}

function findClaudeTranscriptFileUncached(claudeRoot: string, engineRef: string): string | undefined {
  const projects = join(claudeRoot, 'projects')
  if (!existsSync(projects)) return undefined
  const targetName = `${engineRef}.jsonl`
  let entries
  try { entries = readdirSync(projects, { withFileTypes: true }) } catch { return undefined }
  for (const proj of entries) {
    if (!proj.isDirectory()) continue
    const candidate = join(projects, proj.name, targetName)
    if (existsSync(candidate)) return candidate
  }
  // Fallback: bounded header scan in case the file basename differs from the transcript's internal `sessionId`.
  const candidates: Array<{ file: string; mtimeMs: number }> = []
  for (const proj of entries) {
    if (!proj.isDirectory()) continue
    const pdir = join(projects, proj.name)
    let names: string[]
    try { names = readdirSync(pdir).filter((n) => n.endsWith('.jsonl') && !n.startsWith('agent-')) } catch { continue }
    for (const n of names) {
      const full = join(pdir, n)
      const mtimeMs = safeStatMtimeMs(full)
      if (mtimeMs !== undefined) candidates.push({ file: full, mtimeMs })
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
  for (const { file } of candidates.slice(0, 200)) {
    const w = readJsonlWindow(file, 8_192, 0)
    for (const rec of w.head) {
      if (!isObj(rec)) continue
      const sid = str(rec['sessionId']) ?? str(rec['session_id'])
      if (sid === engineRef) return file
      if (sid) break
    }
  }
  return undefined
}

/** Locate a Codex rollout JSONL (or `.jsonl.zst` archived) file under `<codexRoot>/sessions`. */
export function findCodexRolloutFile(codexRoot: string, engineRef: string): string | undefined {
  if (!codexRoot || !engineRef || engineRef.includes('\0')) return undefined
  const found = cachedTranscriptPath(`codex\u0000${codexRoot}\u0000${engineRef}`, () => findCodexRolloutFileUncached(codexRoot, engineRef))
  // A cached `.jsonl.zst` must not hide a plain `.jsonl` that reappeared (the walk prefers plain files).
  if (found !== undefined && found.toLowerCase().endsWith('.zst') && existsSync(found.slice(0, -4))) {
    transcriptPathCache.set(`codex\u0000${codexRoot}\u0000${engineRef}`, found.slice(0, -4))
    return found.slice(0, -4)
  }
  return found
}

function findCodexRolloutFileUncached(codexRoot: string, engineRef: string): string | undefined {
  if (!codexRoot || !engineRef || engineRef.includes('\0')) return undefined
  const sessionsDir = join(codexRoot, 'sessions')
  if (!existsSync(sessionsDir)) return undefined
  const plainSuffix = `${engineRef}.jsonl`
  const zstSuffix = `${engineRef}.jsonl.zst`
  let zstFallback: string | undefined
  const stack: Array<{ dir: string; depth: number }> = [{ dir: sessionsDir, depth: 0 }]
  while (stack.length > 0) {
    const cur = stack.pop()!
    if (cur.depth > 5) continue
    let entries
    try { entries = readdirSync(cur.dir, { withFileTypes: true }) } catch { continue }
    for (const e of entries) {
      const full = join(cur.dir, e.name)
      if (e.isDirectory()) {
        stack.push({ dir: full, depth: cur.depth + 1 })
      } else if (e.isFile()) {
        if (e.name.endsWith(plainSuffix)) return full
        if (!zstFallback && e.name.endsWith(zstSuffix)) zstFallback = full
      }
    }
  }
  return zstFallback
}

/** Parse a full Claude Code JSONL transcript into idempotent `SessionEventDraft`s. */
/** Parse a full Claude Code JSONL transcript into idempotent `SessionEventDraft`s with live turn-lifecycle detection. */
export function importClaudeTranscript(file: string, opts: TranscriptImportOptions): ImportedHistoryBatch {
  return cachedTranscriptImport('claude', file, opts, importClaudeTranscriptUncached)
}

const MAX_SUBAGENT_IMPORT_CHILDREN = 12
const MAX_SUBAGENT_IMPORT_EVENTS = 200
const MAX_SUBAGENT_FILE_BYTES = 2 * 1024 * 1024 // 2 MiB ceiling per child transcript file
const MAX_SUBAGENT_TOTAL_READ_BYTES = 8 * 1024 * 1024 // 8 MiB ceiling across all child & grandchild files
const MAX_SUBAGENT_PER_ROOT_EMIT_BYTES = 180_000 // keeps any single attached seq group well below 550 KB page cap
const MAX_SUBAGENT_TOTAL_EMIT_BYTES = 400_000
const MAX_SUBAGENT_TEXT_BYTES = 16_384
const MAX_SUBAGENT_TOOL_TEXT_BYTES = 8_192

export function isSafePathSegment(id: string): boolean {
  if (!id || id.length > 160) return false
  if (id === '.' || id === '..') return false
  if (id.includes('..') || id.includes('/') || id.includes('\\') || id.includes(':') || /[\x00-\x1f\x7f]/.test(id)) return false
  return true
}

function isContainedPath(baseDir: string, candidate: string): boolean {
  const base = resolve(baseDir)
  const target = resolve(candidate)
  return target.startsWith(base.endsWith(sep) ? base : `${base}${sep}`)
}

function isSafeChildRef(id: string): boolean {
  return id.length >= 3 && isSafePathSegment(id)
}

interface SubagentImportBudget {
  filesRemaining: number
  readBytesRemaining: number
  totalEmitBytesRemaining: number
}

interface SubagentRootCap {
  eventsRemaining: number
  emitBytesRemaining: number
}

function createSubagentBudget(): SubagentImportBudget {
  return {
    filesRemaining: MAX_SUBAGENT_IMPORT_CHILDREN,
    readBytesRemaining: MAX_SUBAGENT_TOTAL_READ_BYTES,
    totalEmitBytesRemaining: MAX_SUBAGENT_TOTAL_EMIT_BYTES,
  }
}

function createSubagentRootCap(): SubagentRootCap {
  return {
    eventsRemaining: MAX_SUBAGENT_IMPORT_EVENTS,
    emitBytesRemaining: MAX_SUBAGENT_PER_ROOT_EMIT_BYTES,
  }
}

function readBoundedChildLines(file: string, budget: SubagentImportBudget): string[] {
  if (budget.filesRemaining <= 0 || budget.readBytesRemaining <= 0) return []
  const cap = Math.min(MAX_SUBAGENT_FILE_BYTES, budget.readBytesRemaining)
  const { text, truncated } = readPossiblyZstText(file, cap)
  budget.filesRemaining--
  budget.readBytesRemaining = Math.max(0, budget.readBytesRemaining - Math.max(1, utf8ByteLength(text)))
  const lines = text.split(/\r?\n/)
  if (truncated) lines.shift()
  return lines
}

function emitBoundedChildEvent(
  emitAt: (body: Record<string, unknown>, at: number | undefined, path: readonly string[], attachPrev?: boolean) => void,
  body: Record<string, unknown>,
  at: number | undefined,
  childPath: readonly string[],
  budget: SubagentImportBudget,
  rootCap: SubagentRootCap,
): boolean {
  if (rootCap.eventsRemaining <= 0 || rootCap.emitBytesRemaining <= 0 || budget.totalEmitBytesRemaining <= 0) return false
  const estBytes = utf8ByteLength(JSON.stringify(body)) + 128
  if (estBytes > rootCap.emitBytesRemaining || estBytes > budget.totalEmitBytesRemaining) return false
  rootCap.eventsRemaining--
  rootCap.emitBytesRemaining -= estBytes
  budget.totalEmitBytesRemaining -= estBytes
  emitAt(body, at, childPath, true)
  return true
}

function findClaudeSubagentFile(parentFile: string, engineRef: string, agentId: string): string | undefined {
  if (!isSafeChildRef(agentId)) return undefined
  const parentDir = dirname(parentFile)
  const parentResolved = resolve(parentFile)
  const cleanId = agentId.startsWith('agent-') ? agentId.slice('agent-'.length) : agentId
  if (!isSafePathSegment(cleanId)) return undefined
  const candidates: string[] = []
  if (isSafePathSegment(engineRef)) {
    candidates.push(
      join(parentDir, engineRef, 'subagents', `agent-${cleanId}.jsonl`),
      join(parentDir, engineRef, 'subagents', `${agentId}.jsonl`),
    )
  }
  candidates.push(
    join(parentDir, 'subagents', `agent-${cleanId}.jsonl`),
    join(parentDir, `agent-${cleanId}.jsonl`),
  )
  for (const c of candidates) {
    if (!isContainedPath(parentDir, c)) continue
    if (resolve(c) === parentResolved) continue
    if (existsSync(c)) return c
  }
  return undefined
}

function appendClaudeSubagentTranscript(
  childFile: string,
  childPath: readonly string[],
  budget: SubagentImportBudget,
  rootCap: SubagentRootCap,
  emitAt: (body: Record<string, unknown>, at: number | undefined, path: readonly string[], attachPrev?: boolean) => void,
): number {
  const lines = readBoundedChildLines(childFile, budget)
  if (lines.length === 0) return 0
  const childPendingTools = new Map<string, { toolName: string; inputObj: unknown }>()
  let count = 0
  let childModel: string | undefined
  for (const rawLine of lines) {
    if (rootCap.eventsRemaining <= 0 || rootCap.emitBytesRemaining <= 0 || budget.totalEmitBytesRemaining <= 0) break
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    let rec: unknown
    try { rec = JSON.parse(trimmed) } catch { continue }
    if (!isObj(rec)) continue
    if (rec['isMeta'] === true || rec['isSynthetic'] === true || rec['isCompactSummary'] === true) continue
    const type = str(rec['type'])
    const at = toMs(rec['timestamp'])
    if (type === 'assistant') {
      const msg = isObj(rec['message']) ? rec['message'] : rec
      const msgModel = str(msg['model'])
      if (msgModel && msgModel !== childModel) {
        childModel = msgModel
        if (emitBoundedChildEvent(emitAt, { kind: 'model', model: msgModel }, at, childPath, budget, rootCap)) count++
      }
      const content = msg['content']
      if (typeof content === 'string' && content) {
        const text = boundText(content, MAX_SUBAGENT_TEXT_BYTES, { mode: 'head-tail' }).text
        if (emitBoundedChildEvent(emitAt, { kind: 'text_delta', text }, at, childPath, budget, rootCap)) count++
      } else if (Array.isArray(content)) {
        for (const block of content) {
          if (rootCap.eventsRemaining <= 0 || rootCap.emitBytesRemaining <= 0 || budget.totalEmitBytesRemaining <= 0) break
          if (!isObj(block)) continue
          const bType = str(block['type'])
          if (bType === 'thinking' && typeof block['thinking'] === 'string' && block['thinking']) {
            const text = boundText(block['thinking'], MAX_SUBAGENT_TEXT_BYTES, { mode: 'head-tail' }).text
            if (emitBoundedChildEvent(emitAt, { kind: 'reasoning', content: { kind: 'text', text } }, at, childPath, budget, rootCap)) count++
          } else if (bType === 'text' && typeof block['text'] === 'string' && block['text']) {
            const text = boundText(block['text'], MAX_SUBAGENT_TEXT_BYTES, { mode: 'head-tail' }).text
            if (emitBoundedChildEvent(emitAt, { kind: 'text_delta', text }, at, childPath, budget, rootCap)) count++
          } else if (bType === 'tool_use') {
            const callId = String(block['id'] ?? `sub-tu-${count}`)
            const toolName = String(block['name'] ?? 'tool')
            const inputObj = block['input']
            childPendingTools.set(callId, { toolName, inputObj })
            const canon = canonicalizeToolStart(toolName, inputObj)
            const inputStr = inputObj !== undefined && inputObj !== null ? JSON.stringify(inputObj) : undefined
            if (emitBoundedChildEvent(emitAt, {
              kind: 'tool_call_started',
              callId,
              tool: toolName,
              toolKind: canon.toolKind,
              ...(canon.title ? { title: canon.title } : {}),
              ...(inputStr ? { input: boundText(inputStr, MAX_SUBAGENT_TOOL_TEXT_BYTES).text } : {}),
              ...(canon.locations && canon.locations.length > 0 ? { locations: canon.locations } : {}),
            }, at, childPath, budget, rootCap)) count++
          }
        }
      }
    } else if (type === 'user') {
      const msg = isObj(rec['message']) ? rec['message'] : rec
      const content = msg['content']
      if (!Array.isArray(content)) continue
      for (const item of content) {
        if (rootCap.eventsRemaining <= 0 || rootCap.emitBytesRemaining <= 0 || budget.totalEmitBytesRemaining <= 0) break
        if (!isObj(item) || item['type'] !== 'tool_result') continue
        const callId = String(item['tool_use_id'] ?? `sub-tr-${count}`)
        const rawOut = typeof item['content'] === 'string'
          ? item['content']
          : Array.isArray(item['content'])
            ? textOfContent(item['content'])
            : JSON.stringify(item['content'] ?? '')
        const bounded = rawOut ? boundText(rawOut, MAX_SUBAGENT_TOOL_TEXT_BYTES, { mode: 'head-tail' }).text : ''
        const pendingTool = childPendingTools.get(callId)
        childPendingTools.delete(callId)
        const diffs = item['is_error'] !== true && pendingTool ? deriveDiffs(pendingTool.toolName, pendingTool.inputObj) : []
        if (emitBoundedChildEvent(emitAt, {
          kind: 'tool_call_ended',
          callId,
          result: item['is_error'] === true ? 'failed' : 'ok',
          ...(bounded ? { content: [{ type: 'text', text: bounded }] } : {}),
          ...(diffs.length > 0 ? { diff: diffs } : {}),
        }, at, childPath, budget, rootCap)) count++
      }
    }
  }
  return count
}

function importClaudeTranscriptUncached(file: string, opts: TranscriptImportOptions): ImportedHistoryBatch {
  const { lines, fileTruncated } = readBoundedLines(file)
  const streamId = `import:${opts.engineRef}`
  let seq = 0
  let title: string | undefined
  let firstUser: string | undefined
  let cwd: string | undefined
  let model: string | undefined
  let createdAt: number | undefined
  let lastAt: number | undefined
  let openTurn = false
  let turnLifecycle: 'working' | 'completed' | 'interrupted' | undefined
  let yieldedMonitoring = false
  const bgTracker = new BackgroundTaskTracker()
  /** Display-only fallback descriptions keyed by tool_use_id (attached only when an authoritative `system:task_started` omits description). */
  const toolCallDescriptions = new Map<string, string>()
  /** Tool call name + parsed input keyed by tool_use_id so `tool_call_ended` can attach accurate `deriveDiffs()`. */
  const pendingToolInputs = new Map<string, { toolName: string; inputObj: unknown }>()
  /** Subagent spawn tool_use_id -> label/linked state for history replay. */
  const subagentSpawns = new Map<string, { label?: string; linked: boolean; taskId?: string; importedChild?: boolean }>()
  const linkedSubagentIds = new Set<string>()
  const importedChildFiles = new Set<string>([resolve(file)])
  const subagentBudget = createSubagentBudget()
  const events: SessionEventDraft[] = []

  const emitAt = (body: Record<string, unknown>, at: number | undefined, agentPath: readonly string[] = [], attachPrev = false): void => {
    const draft = {
      ...body,
      sessionId: opts.sessionId,
      agentPath: [...agentPath],
      receivedAt: at ?? lastAt ?? Date.now(),
      source: { streamId, seq: seq++, index: 0 },
    } as unknown as SessionEventDraft
    if (attachPrev) attachToPrevSeqEvents.add(draft)
    events.push(draft)
  }
  const emit = (body: Record<string, unknown>, at?: number): void => emitAt(body, at, [], false)

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    let rec: unknown
    try { rec = JSON.parse(trimmed) } catch { continue }
    if (!isObj(rec)) continue
    if (rec['isSidechain'] === true) continue
    if (rec['isMeta'] === true || rec['isSynthetic'] === true || rec['isCompactSummary'] === true) continue

    const type = str(rec['type'])
    cwd ??= str(rec['cwd'])
    const at = toMs(rec['timestamp'])
    if (at !== undefined) {
      createdAt = createdAt === undefined ? at : Math.min(createdAt, at)
      lastAt = lastAt === undefined ? at : Math.max(lastAt, at)
    }

    if (type === 'summary' && str(rec['summary'])) {
      title ??= str(rec['summary'])
      continue
    }
    if (type === 'custom-title' || type === 'ai-title') {
      title = str(rec['customTitle']) ?? str(rec['title']) ?? str(rec['aiTitle']) ?? title
      continue
    }
    if (type === 'api-request') {
      if (openTurn) {
        turnLifecycle = 'working'
        yieldedMonitoring = false
      }
      continue
    }
    if (type === 'system') {
      const sub = str(rec['subtype'])
      if (sub === 'task_started' && str(rec['task_id'])) {
        const taskId = str(rec['task_id'])!
        const rawType = str(rec['task_type'])
        const toolUseId = str(rec['tool_use_id'])
        const fallbackDesc = toolUseId ? toolCallDescriptions.get(toolUseId) : undefined
        const taskType = rawType === 'monitor' || rawType === 'tool'
          ? 'tool'
          : rawType === 'workflow' || rawType === 'local_workflow'
            ? 'workflow'
            : rawType === 'local_bash' || rawType === 'bash' || rawType === 'shell' || rawType === 'background_shell'
              ? 'shell'
              : rawType && rawType.includes('agent')
                ? 'agent'
                : 'other'
        const isBg = rec['background'] === true || rec['is_backgrounded'] === true || rawType === 'monitor' || taskType === 'workflow'
        const persistent = rec['persistent'] === true
        const desc = str(rec['description']) ?? fallbackDesc
        const childSessionId = taskType === 'agent' ? (toolUseId ?? taskId) : undefined
        if (childSessionId && !linkedSubagentIds.has(childSessionId)) {
          linkedSubagentIds.add(childSessionId)
          emitAt({ kind: 'session_linked', parent: opts.sessionId, child: childSessionId, via: 'tool_call' }, at, [], true)
        }
        if (toolUseId && taskType === 'agent') {
          const prev = subagentSpawns.get(toolUseId)
          subagentSpawns.set(toolUseId, { ...(prev?.label ?? desc ? { label: desc ?? prev?.label } : {}), linked: true, taskId, importedChild: prev?.importedChild })
        }
        const ev = {
          kind: 'task_started',
          taskId,
          taskType,
          ...(rawType ? { nativeType: rawType.slice(0, 100) } : {}),
          ...(desc ? { description: desc.slice(0, 2_000) } : {}),
          ...(toolUseId ? { toolCallId: toolUseId } : {}),
          ...(childSessionId ? { childSessionId } : {}),
          background: isBg,
          ...(persistent ? { persistent: true } : {}),
        }
        bgTracker.apply({ ...ev, receivedAt: at })
        emit(ev, at)
      } else if (sub === 'task_notification' && str(rec['task_id'])) {
        const taskId = str(rec['task_id'])!
        const st = str(rec['status'])?.toLowerCase()
        if (st === 'running' || st === 'in_progress' || st === 'event' || st === 'update') {
          const desc = str(rec['description']) ?? str(rec['summary'])
          const ev = {
            kind: 'task_updated',
            taskId,
            status: 'running',
            ...(desc ? { description: desc } : {}),
          }
          bgTracker.apply({ ...ev, receivedAt: at })
          emit(ev, at)
        } else {
          const finalStatus = st === 'completed' || st === 'done'
            ? 'completed'
            : st === 'stopped' || st === 'killed' || st === 'cancelled' || st === 'canceled'
              ? 'stopped'
              : 'failed'
          const ev = { kind: 'task_ended', taskId, status: finalStatus, ...(str(rec['summary']) ? { summary: str(rec['summary']) } : {}) }
          bgTracker.apply({ ...ev, receivedAt: at })
          emit(ev, at)
        }
      } else if (sub === 'task_updated' && str(rec['task_id'])) {
        const taskId = str(rec['task_id'])!
        const patch = isObj(rec['patch']) ? rec['patch'] : rec
        const st = str(patch['status'])?.toLowerCase()
        if (st === 'completed' || st === 'done' || st === 'failed' || st === 'error' || st === 'stopped' || st === 'killed' || st === 'cancelled' || st === 'canceled') {
          const finalStatus = st === 'completed' || st === 'done'
            ? 'completed'
            : st === 'failed' || st === 'error'
              ? 'failed'
              : 'stopped'
          const ev = { kind: 'task_ended', taskId, status: finalStatus, ...(str(patch['summary']) ? { summary: str(patch['summary']) } : {}) }
          bgTracker.apply({ ...ev, receivedAt: at })
          emit(ev, at)
        } else {
          const desc = str(patch['description']) ?? str(patch['summary'])
          const normSt = normalizeTaskStatus(st)
          const ev = {
            kind: 'task_updated',
            taskId,
            ...(normSt ? { status: normSt } : {}),
            ...(desc ? { description: desc.slice(0, 2_000) } : {}),
            ...(patch['background'] === true || patch['is_backgrounded'] === true ? { background: true } : {}),
            ...(patch['persistent'] === true ? { persistent: true } : {}),
          }
          bgTracker.apply({ ...ev, receivedAt: at })
          emit(ev, at)
        }
      } else if (sub === 'background_tasks_changed') {
        const rawList = Array.isArray(rec['tasks']) ? rec['tasks'] : []
        const seenLive = new Set<string>()
        for (const item of rawList) {
          if (!isObj(item)) continue
          const taskId = str(item['task_id']) ?? str(item['id'])
          if (!taskId) continue
          const st = str(item['status'])?.toLowerCase() ?? 'running'
          if (st === 'completed' || st === 'done' || st === 'failed' || st === 'error' || st === 'stopped' || st === 'killed' || st === 'cancelled' || st === 'canceled') {
            if (bgTracker.has(taskId)) {
              const finalStatus = st === 'completed' || st === 'done' ? 'completed' : st === 'failed' || st === 'error' ? 'failed' : 'stopped'
              const ev = { kind: 'task_ended', taskId, status: finalStatus }
              bgTracker.apply({ ...ev, receivedAt: at })
              emit(ev, at)
            }
            continue
          }
          seenLive.add(taskId)
          if (!bgTracker.has(taskId)) {
            const rawType = str(item['task_type'])
            const taskType = rawType === 'monitor' || rawType === 'tool'
              ? 'tool'
              : rawType === 'workflow' || rawType === 'local_workflow'
                ? 'workflow'
                : rawType === 'local_bash' || rawType === 'bash' || rawType === 'shell' || rawType === 'background_shell'
                  ? 'shell'
                  : rawType && rawType.includes('agent')
                    ? 'agent'
                    : 'other'
            const desc = str(item['description'])
            const ev = {
              kind: 'task_started',
              taskId,
              taskType,
              ...(rawType ? { nativeType: rawType.slice(0, 100) } : {}),
              ...(desc ? { description: desc.slice(0, 2_000) } : {}),
              background: true,
              ...(item['persistent'] === true ? { persistent: true } : {}),
            }
            bgTracker.apply({ ...ev, receivedAt: at })
            emit(ev, at)
          }
        }
        for (const prev of bgTracker.liveBackgroundTasks()) {
          if (!seenLive.has(prev.taskId)) {
            const ev = { kind: 'task_ended', taskId: prev.taskId, status: 'completed' as const }
            bgTracker.apply({ ...ev, receivedAt: at })
            emit(ev, at)
          }
        }
      }
      continue
    }

    if (type === 'user') {
      const msg = isObj(rec['message']) ? rec['message'] : rec
      const content = msg['content']
      const toolResults: Array<Record<string, unknown>> = []
      const textParts: string[] = []
      if (typeof content === 'string') {
        textParts.push(content)
      } else if (Array.isArray(content)) {
        for (const item of content) {
          if (!isObj(item)) continue
          if (item['type'] === 'tool_result') toolResults.push(item)
          else if (item['type'] === 'text' && typeof item['text'] === 'string') textParts.push(item['text'])
        }
      }
      for (const tr of toolResults) {
        const callId = String(tr['tool_use_id'] ?? `tr-${seq}`)
        const rawOut = typeof tr['content'] === 'string'
          ? tr['content']
          : Array.isArray(tr['content'])
            ? textOfContent(tr['content'])
            : JSON.stringify(tr['content'] ?? '')
        const bounded = rawOut ? boundText(rawOut, DEFAULT_TOOL_OUTPUT_MAX_BYTES, { mode: 'head-tail' }).text : ''
        const pendingTool = pendingToolInputs.get(callId)
        pendingToolInputs.delete(callId)
        const diffs = tr['is_error'] !== true && pendingTool
          ? deriveDiffs(pendingTool.toolName, pendingTool.inputObj)
          : []
        const spawnInfo = subagentSpawns.get(callId)
        if (spawnInfo && !linkedSubagentIds.has(callId)) {
          linkedSubagentIds.add(callId)
          emitAt({ kind: 'session_linked', parent: opts.sessionId, child: callId, via: 'tool_call' }, at, [], true)
          emitAt({
            kind: 'task_started',
            taskId: spawnInfo.taskId ?? callId,
            taskType: 'agent',
            toolCallId: callId,
            childSessionId: callId,
            ...(spawnInfo.label ? { description: spawnInfo.label.slice(0, 2_000) } : {}),
            background: false,
          }, at, [], true)
        }
        emit({
          kind: 'tool_call_ended',
          callId,
          result: tr['is_error'] === true ? 'failed' : 'ok',
          ...(bounded ? { content: [{ type: 'text', text: bounded }] } : {}),
          ...(diffs.length > 0 ? { diff: diffs } : {}),
        }, at)
        if (spawnInfo && !spawnInfo.importedChild && subagentBudget.filesRemaining > 0) {
          const toolUseResult = isObj(rec['toolUseResult']) ? rec['toolUseResult'] : undefined
          const candidateAgentIds = [
            str(toolUseResult?.['agentId']),
            str(toolUseResult?.['agent_id']),
            ...extractSubagentIdsFromOutput(rawOut),
          ].filter((x): x is string => x !== undefined)
          for (const candId of candidateAgentIds) {
            const childFile = findClaudeSubagentFile(file, opts.engineRef, candId)
            const childResolved = childFile ? resolve(childFile) : undefined
            if (childFile && childResolved && !importedChildFiles.has(childResolved)) {
              importedChildFiles.add(childResolved)
              spawnInfo.importedChild = true
              appendClaudeSubagentTranscript(childFile, [callId], subagentBudget, createSubagentRootCap(), emitAt)
              break
            }
          }
        }
        if (spawnInfo && !spawnInfo.taskId) {
          emitAt({
            kind: 'task_ended',
            taskId: callId,
            status: tr['is_error'] === true ? 'failed' : 'completed',
          }, at, [], true)
        }
        turnLifecycle = 'working'
        yieldedMonitoring = false
      }
      const userText = textParts.join('\n').trim()
      if (userText.startsWith('[Request interrupted')) {
        if (openTurn) {
          emit({ kind: 'turn_ended', outcome: { kind: 'aborted' } }, at)
          openTurn = false
        }
        turnLifecycle = 'interrupted'
        yieldedMonitoring = false
        continue
      }
      if (userText.startsWith('<task-notification')) {
        if (openTurn) {
          emit({ kind: 'turn_active' }, at)
        } else {
          emit({ kind: 'turn_started', trigger: 'task_notification' }, at)
          openTurn = true
        }
        turnLifecycle = 'working'
        yieldedMonitoring = false
        continue
      }
      if (
        userText
        && toolResults.length === 0
        && !CLAUDE_SYSTEM_PREFIXES.some((p) => userText.startsWith(p))
        && !userText.startsWith('<bash-input>')
      ) {
        firstUser ??= userText
        emit({ kind: 'user_message', input: userText, evidence: 'conversation' }, at)
        emit({ kind: 'turn_started', trigger: 'user' }, at)
        openTurn = true
        turnLifecycle = 'working'
        yieldedMonitoring = false
      }
      continue
    }

    if (type === 'assistant') {
      const msg = isObj(rec['message']) ? rec['message'] : rec
      const msgModel = str(msg['model'])
      if (msgModel && msgModel !== model) {
        model = msgModel
        emit({ kind: 'model', model: msgModel }, at)
      }
      if (!openTurn) {
        emit({ kind: 'turn_started' }, at)
        openTurn = true
      }
      const content = msg['content']
      if (typeof content === 'string' && content) {
        emit({ kind: 'text_delta', text: content }, at)
      } else if (Array.isArray(content)) {
        for (const block of content) {
          if (!isObj(block)) continue
          const bType = str(block['type'])
          if (bType === 'thinking' && typeof block['thinking'] === 'string' && block['thinking']) {
            emit({ kind: 'reasoning', content: { kind: 'text', text: block['thinking'] } }, at)
          } else if (bType === 'text' && typeof block['text'] === 'string' && block['text']) {
            emit({ kind: 'text_delta', text: block['text'] }, at)
          } else if (bType === 'tool_use') {
            const callId = String(block['id'] ?? `tu-${seq}`)
            const toolName = String(block['name'] ?? 'tool')
            const inputObj = block['input']
            pendingToolInputs.set(callId, { toolName, inputObj })
            const desc = extractToolCallDescription(inputObj)
            if (desc) toolCallDescriptions.set(callId, desc)
            const canon = canonicalizeToolStart(toolName, inputObj)
            const subCall = subagentCallOf(toolName, inputObj)
            if (subCall?.action === 'spawn') {
              const label = desc ?? subCall.role ?? subCall.prompt
              subagentSpawns.set(callId, { ...(label ? { label } : {}), linked: false })
            }
            const inputStr = inputObj !== undefined && inputObj !== null ? JSON.stringify(inputObj) : undefined
            emit({
              kind: 'tool_call_started',
              callId,
              tool: toolName,
              toolKind: canon.toolKind,
              ...(canon.title ? { title: canon.title } : {}),
              ...(inputStr ? { input: boundText(inputStr, 32_768).text } : {}),
              ...(canon.locations && canon.locations.length > 0 ? { locations: canon.locations } : {}),
            }, at)
          }
        }
      }
      const rawUsage = isObj(msg['usage']) ? msg['usage'] : undefined
      if (rawUsage) {
        const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0)
        const inp = num(rawUsage['input_tokens'])
        const out = num(rawUsage['output_tokens'])
        const cacheCreate = num(rawUsage['cache_creation_input_tokens'])
        const cacheRead = num(rawUsage['cache_read_input_tokens'])
        const ctxTokens = inp + cacheCreate + cacheRead
        if (ctxTokens > 0) {
          emit({
            kind: 'usage',
            usage: {
              context: { tokens: ctxTokens, contextWindow: null, percent: null },
              tokens: {
                input: ctxTokens,
                output: out,
                ...(cacheRead > 0 ? { cacheRead } : {}),
                ...(cacheCreate > 0 ? { cacheWrite: cacheCreate } : {}),
              },
            },
          }, at)
        }
      }
      const cls = classifyClaudeAssistantLifecycle(msg)
      if (cls === 'completed' && bgTracker.hasFiniteBackgroundWork()) {
        const yieldMode = bgTracker.finiteLiveness() === 'working' ? 'background_agent' : 'monitoring'
        emit({ kind: 'turn_yielded', mode: yieldMode, activeTasks: bgTracker.finiteBackgroundCount() }, at)
        yieldedMonitoring = yieldMode === 'monitoring'
        turnLifecycle = 'working'
      } else if (cls !== undefined) {
        yieldedMonitoring = false
        turnLifecycle = cls
      }
    }
  }

  const now = opts.now ?? Date.now()
  const fileMtimeMs = opts.fileMtimeMs ?? safeStatMtimeMs(file)
  const hasBgMonitor = bgTracker.hasFiniteBackgroundWork()
  const recencyWindow = hasBgMonitor ? BG_MONITORING_RECENCY_MS : TRANSCRIPT_RUNNING_RECENCY_MS
  const isRecent = isFreshExternalActivity(now, recencyWindow, fileMtimeMs, lastAt)
  const keepOpen = opts.externalState === 'running'
    || opts.externalState === 'waiting_user'
    || (opts.externalState === undefined && (turnLifecycle === 'working' || hasBgMonitor) && openTurn && isRecent)

  const abnormalEof = !keepOpen && openTurn && turnLifecycle === 'working' && !isRecent
  const finalized = finalizeImportedEvents(events, {
    sessionId: opts.sessionId,
    streamId,
    fallbackAt: lastAt,
    keepOpenTurn: keepOpen,
    ...(abnormalEof ? { eofOutcome: { kind: 'aborted' as const } } : {}),
  })
  const inProgress = keepOpen && hasOpenRootTurn(finalized)
  const externalState: ExternalRunState = inProgress
    ? (opts.externalState === 'waiting_user' ? 'waiting_user' : 'running')
    : 'idle'
  const workingMode = inProgress && yieldedMonitoring && bgTracker.finiteLiveness() === 'monitoring'
    ? ('monitoring' as const)
    : undefined
  const finalTitle = clip((title ?? firstUser ?? '').replace(/\s+/g, ' ').trim(), 200) || undefined
  const normCwd = normalizeImportedCwd(cwd)
  const paged = paginateDrafts(finalized, opts, fileTruncated)
  return {
    ...(finalTitle ? { title: finalTitle } : {}),
    ...(normCwd ? { cwd: normCwd } : {}),
    ...(model ? { model } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(lastAt !== undefined ? { lastAt } : {}),
    inProgress,
    externalState,
    ...(workingMode ? { workingMode } : {}),
    ...paged,
  }
}

/** Parse a full Codex rollout JSONL file (v1 flat or v2 envelope) into idempotent `SessionEventDraft`s with live turn-lifecycle detection. */
export function importCodexRollout(file: string, opts: TranscriptImportOptions): ImportedHistoryBatch {
  return cachedTranscriptImport('codex', file, opts, importCodexRolloutUncached)
}

function findCodexChildRolloutFile(parentFile: string, childThreadId: string): string | undefined {
  if (!isSafeChildRef(childThreadId)) return undefined
  const parentResolved = resolve(parentFile)
  const suffixes = [`-${childThreadId}.jsonl`, `-${childThreadId}.jsonl.zst`, `${childThreadId}.jsonl`, `${childThreadId}.jsonl.zst`]
  const scanDir = (dir: string): string | undefined => {
    let entries: string[]
    try { entries = readdirSync(dir) } catch { return undefined }
    for (const name of entries) {
      if (suffixes.some((s) => name.endsWith(s))) {
        const candidate = join(dir, name)
        if (isContainedPath(dir, candidate)) return candidate
      }
    }
    return undefined
  }
  const dayDir = dirname(parentFile)
  const direct = scanDir(dayDir)
  if (direct && resolve(direct) !== parentResolved) return direct
  const monthDir = dirname(dayDir)
  let dayEntries: Dirent[]
  try { dayEntries = readdirSync(monthDir, { withFileTypes: true }) } catch { return undefined }
  let checked = 0
  for (const d of dayEntries) {
    if (!d.isDirectory() || checked >= 6) continue
    const candDir = join(monthDir, d.name)
    if (candDir === dayDir) continue
    checked++
    const found = scanDir(candDir)
    if (found && resolve(found) !== parentResolved) return found
  }
  return undefined
}

function appendCodexChildRollout(
  childFile: string,
  childPath: readonly string[],
  budget: SubagentImportBudget,
  rootCap: SubagentRootCap,
  emitAt: (body: Record<string, unknown>, at: number | undefined, path: readonly string[], attachPrev?: boolean) => void,
): { count: number; done: boolean } {
  const lines = readBoundedChildLines(childFile, budget)
  if (lines.length === 0) return { count: 0, done: false }
  const pendingTools = new Map<string, { toolName: string; diffInput: unknown }>()
  let count = 0
  let done = false
  let childModel: string | undefined
  let lastAgentText = ''
  for (const rawLine of lines) {
    if (rootCap.eventsRemaining <= 0 || rootCap.emitBytesRemaining <= 0 || budget.totalEmitBytesRemaining <= 0) break
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    let rec: unknown
    try { rec = JSON.parse(trimmed) } catch { continue }
    if (!isObj(rec)) continue
    const type = str(rec['type'])
    const payload = isObj(rec['payload']) ? rec['payload'] : undefined
    const at = toMs(rec['timestamp'])
    if (type === 'session_meta' && payload) {
      const m = str(payload['model'])
      if (m && m !== childModel) {
        childModel = m
        if (emitBoundedChildEvent(emitAt, { kind: 'model', model: m }, at, childPath, budget, rootCap)) count++
      }
      continue
    }
    if (type === 'response_item' && payload) {
      const pType = str(payload['type'])
      if (pType === 'message' && str(payload['role']) === 'assistant') {
        const text = textOfContent(payload['content'])
        if (text && text !== lastAgentText) {
          lastAgentText = text
          const bounded = boundText(text, MAX_SUBAGENT_TEXT_BYTES, { mode: 'head-tail' }).text
          if (emitBoundedChildEvent(emitAt, { kind: 'text_delta', text: bounded }, at, childPath, budget, rootCap)) count++
        }
      } else if (pType === 'reasoning') {
        const summary = Array.isArray(payload['summary'])
          ? (payload['summary'] as unknown[]).filter(isObj).map((s) => str(s['text']) ?? '').filter(Boolean).join('\n')
          : textOfContent(payload['content'])
        if (summary) {
          const bounded = boundText(summary, MAX_SUBAGENT_TEXT_BYTES, { mode: 'head-tail' }).text
          if (emitBoundedChildEvent(emitAt, { kind: 'reasoning', content: { kind: 'text', text: bounded } }, at, childPath, budget, rootCap)) count++
        }
      } else if (pType === 'function_call' || pType === 'custom_tool_call' || pType === 'local_shell_call') {
        const callId = str(payload['call_id']) ?? str(payload['id']) ?? `cx-sub-${count}`
        const toolName = str(payload['name']) ?? (pType === 'local_shell_call' ? 'shell' : 'tool')
        const rawArgs = payload['arguments'] ?? payload['input'] ?? payload['action']
        let parsedArgs: unknown = rawArgs
        if (typeof rawArgs === 'string') { try { parsedArgs = JSON.parse(rawArgs) } catch { parsedArgs = rawArgs } }
        const diffInput = typeof parsedArgs === 'string' ? { input: parsedArgs } : parsedArgs
        pendingTools.set(callId, { toolName, diffInput })
        const canon = canonicalizeToolStart(toolName, parsedArgs)
        const inputStr = typeof rawArgs === 'string' ? rawArgs : rawArgs !== undefined ? JSON.stringify(rawArgs) : undefined
        if (emitBoundedChildEvent(emitAt, {
          kind: 'tool_call_started',
          callId,
          tool: toolName,
          toolKind: canon.toolKind,
          ...(canon.title ? { title: canon.title } : {}),
          ...(inputStr ? { input: boundText(inputStr, MAX_SUBAGENT_TOOL_TEXT_BYTES).text } : {}),
          ...(canon.locations && canon.locations.length > 0 ? { locations: canon.locations } : {}),
        }, at, childPath, budget, rootCap)) count++
      } else if (pType === 'function_call_output' || pType === 'custom_tool_call_output' || pType === 'local_shell_call_output') {
        const callId = str(payload['call_id']) ?? str(payload['id']) ?? `cx-sub-${count}`
        const rawOut = typeof payload['output'] === 'string' ? payload['output'] : JSON.stringify(payload['output'] ?? '')
        const bounded = rawOut ? boundText(rawOut, MAX_SUBAGENT_TOOL_TEXT_BYTES, { mode: 'head-tail' }).text : ''
        const pendingTool = pendingTools.get(callId)
        pendingTools.delete(callId)
        const diffs = payload['is_error'] !== true && pendingTool ? deriveDiffs(pendingTool.toolName, pendingTool.diffInput) : []
        if (emitBoundedChildEvent(emitAt, {
          kind: 'tool_call_ended',
          callId,
          result: payload['is_error'] === true ? 'failed' : 'ok',
          ...(bounded ? { content: [{ type: 'text', text: bounded }] } : {}),
          ...(diffs.length > 0 ? { diff: diffs } : {}),
        }, at, childPath, budget, rootCap)) count++
      }
      continue
    }
    if (type === 'event_msg' && payload) {
      const pType = str(payload['type'])
      if (pType === 'agent_message') {
        const text = str(payload['message']) ?? ''
        if (text && text !== lastAgentText) {
          lastAgentText = text
          const bounded = boundText(text, MAX_SUBAGENT_TEXT_BYTES, { mode: 'head-tail' }).text
          if (emitBoundedChildEvent(emitAt, { kind: 'text_delta', text: bounded }, at, childPath, budget, rootCap)) count++
        }
      } else if (pType === 'agent_reasoning') {
        const txt = str(payload['text']) ?? str(payload['message'])
        if (txt) {
          const bounded = boundText(txt, MAX_SUBAGENT_TEXT_BYTES, { mode: 'head-tail' }).text
          if (emitBoundedChildEvent(emitAt, { kind: 'reasoning', content: { kind: 'text', text: bounded } }, at, childPath, budget, rootCap)) count++
        }
      } else if (pType === 'task_complete' || pType === 'turn_aborted') {
        done = true
      }
    }
  }
  return { count, done }
}

function importCodexRolloutUncached(file: string, opts: TranscriptImportOptions): ImportedHistoryBatch {
  const { lines, fileTruncated } = readBoundedLines(file)
  const streamId = `import:${opts.engineRef}`
  let seq = 0
  let title: string | undefined
  let firstUser: string | undefined
  let cwd: string | undefined
  let model: string | undefined
  let createdAt: number | undefined
  let lastAt: number | undefined
  let openTurn = false
  let lastUserEmitted = ''
  let lastAgentEmitted = ''
  let hasExplicitLifecycle = false
  let turnLifecycle: 'working' | 'completed' | 'interrupted' | undefined
  let openToolCalls = 0
  const pendingToolInputs = new Map<string, { toolName: string; diffInput: unknown }>()
  const codexSubagents = new Map<string, { callId: string; label?: string; imported: boolean; ended: boolean }>()
  const importedCodexFiles = new Set<string>([resolve(file)])
  const subagentBudget = createSubagentBudget()
  const events: SessionEventDraft[] = []

  const emitAt = (body: Record<string, unknown>, at: number | undefined, agentPath: readonly string[] = [], attachPrev = false): void => {
    const draft = {
      ...body,
      sessionId: opts.sessionId,
      agentPath: [...agentPath],
      receivedAt: at ?? lastAt ?? Date.now(),
      source: { streamId, seq: seq++, index: 0 },
    } as unknown as SessionEventDraft
    if (attachPrev) attachToPrevSeqEvents.add(draft)
    events.push(draft)
  }
  const emit = (body: Record<string, unknown>, at?: number): void => emitAt(body, at, [], false)

  const emitUser = (text: string, at?: number): void => {
    const clean = text.trim()
    if (!clean || CODEX_NOISE_PREFIXES.some((n) => clean.startsWith(n))) return
    if (clean === lastUserEmitted && openTurn && lastAgentEmitted === '') return
    firstUser ??= clean
    lastUserEmitted = clean
    lastAgentEmitted = ''
    openToolCalls = 0
    emit({ kind: 'user_message', input: clean, evidence: 'conversation' }, at)
    emit({ kind: 'turn_started' }, at)
    openTurn = true
    turnLifecycle = 'working'
  }

  const emitAgent = (text: string, at?: number): void => {
    if (!text.trim()) return
    if (text === lastAgentEmitted) return
    if (!openTurn) {
      emit({ kind: 'turn_started' }, at)
      openTurn = true
    }
    lastAgentEmitted = text
    emit({ kind: 'text_delta', text }, at)
    if (!hasExplicitLifecycle && openToolCalls <= 0) {
      turnLifecycle = 'completed'
    }
  }

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    let rec: unknown
    try { rec = JSON.parse(trimmed) } catch { continue }
    if (!isObj(rec)) continue

    const type = str(rec['type'])
    const payload = isObj(rec['payload']) ? rec['payload'] : undefined
    const at = toMs(rec['timestamp'])
    if (at !== undefined) {
      createdAt = createdAt === undefined ? at : Math.min(createdAt, at)
      lastAt = lastAt === undefined ? at : Math.max(lastAt, at)
    }

    if (type === 'session_meta' && payload) {
      cwd ??= str(payload['cwd'])
      model ??= str(payload['model'])
      const metaCreated = toMs(payload['timestamp'])
      if (metaCreated !== undefined) createdAt = createdAt === undefined ? metaCreated : Math.min(createdAt, metaCreated)
      title ??= str(payload['title']) ?? str(payload['name'])
      continue
    }
    if (type === undefined && str(rec['id'])) {
      cwd ??= str(rec['cwd'])
      const metaCreated = toMs(rec['timestamp'])
      if (metaCreated !== undefined) createdAt = createdAt === undefined ? metaCreated : Math.min(createdAt, metaCreated)
      continue
    }
    if (type === 'turn_context' && payload) {
      cwd ??= str(payload['cwd'])
      const m = str(payload['model'])
      if (m && m !== model) {
        model = m
        emit({ kind: 'model', model: m }, at)
      }
      continue
    }

    if (type === 'response_item' && payload) {
      const pType = str(payload['type'])
      if (pType === 'message') {
        const role = str(payload['role'])
        const text = textOfContent(payload['content'])
        if (role === 'user') emitUser(text, at)
        else if (role === 'assistant') emitAgent(text, at)
      } else if (pType === 'reasoning') {
        const summary = Array.isArray(payload['summary'])
          ? (payload['summary'] as unknown[]).filter(isObj).map((s) => str(s['text']) ?? '').filter(Boolean).join('\n')
          : textOfContent(payload['content'])
        if (summary) {
          if (!openTurn) { emit({ kind: 'turn_started' }, at); openTurn = true }
          emit({ kind: 'reasoning', content: { kind: 'text', text: summary } }, at)
          turnLifecycle = 'working'
        }
      } else if (pType === 'function_call' || pType === 'custom_tool_call' || pType === 'local_shell_call') {
        if (!openTurn) { emit({ kind: 'turn_started' }, at); openTurn = true }
        openToolCalls++
        turnLifecycle = 'working'
        const callId = str(payload['call_id']) ?? str(payload['id']) ?? `cx-${seq}`
        const toolName = str(payload['name']) ?? (pType === 'local_shell_call' ? 'shell' : 'tool')
        const rawArgs = payload['arguments'] ?? payload['input'] ?? payload['action']
        let parsedArgs: unknown = rawArgs
        if (typeof rawArgs === 'string') {
          try { parsedArgs = JSON.parse(rawArgs) } catch { parsedArgs = rawArgs }
        }
        const diffInput = typeof parsedArgs === 'string' ? { input: parsedArgs } : parsedArgs
        pendingToolInputs.set(callId, { toolName, diffInput })
        const canon = canonicalizeToolStart(toolName, parsedArgs)
        const inputStr = typeof rawArgs === 'string' ? rawArgs : rawArgs !== undefined ? JSON.stringify(rawArgs) : undefined
        emit({
          kind: 'tool_call_started',
          callId,
          tool: toolName,
          toolKind: canon.toolKind,
          ...(canon.title ? { title: canon.title } : {}),
          ...(inputStr ? { input: boundText(inputStr, 32_768).text } : {}),
          ...(canon.locations && canon.locations.length > 0 ? { locations: canon.locations } : {}),
        }, at)
      } else if (pType === 'function_call_output' || pType === 'custom_tool_call_output' || pType === 'local_shell_call_output') {
        openToolCalls = Math.max(0, openToolCalls - 1)
        turnLifecycle = 'working'
        const callId = str(payload['call_id']) ?? str(payload['id']) ?? `cx-${seq}`
        const rawOut = typeof payload['output'] === 'string' ? payload['output'] : JSON.stringify(payload['output'] ?? '')
        const bounded = rawOut ? boundText(rawOut, DEFAULT_TOOL_OUTPUT_MAX_BYTES, { mode: 'head-tail' }).text : ''
        const pendingTool = pendingToolInputs.get(callId)
        pendingToolInputs.delete(callId)
        const diffs = payload['is_error'] !== true && pendingTool
          ? deriveDiffs(pendingTool.toolName, pendingTool.diffInput)
          : []
        emit({
          kind: 'tool_call_ended',
          callId,
          result: payload['is_error'] === true ? 'failed' : 'ok',
          ...(bounded ? { content: [{ type: 'text', text: bounded }] } : {}),
          ...(diffs.length > 0 ? { diff: diffs } : {}),
        }, at)
        if (pendingTool && payload['is_error'] !== true) {
          const subCall = subagentCallOf(pendingTool.toolName, pendingTool.diffInput)
          if (subCall?.action === 'spawn') {
            const childId = subCall.receivers[0] ?? extractSubagentIdsFromOutput(rawOut)[0]
            if (childId && !codexSubagents.has(childId) && codexSubagents.size < MAX_SUBAGENT_IMPORT_CHILDREN) {
              const label = subCall.role ?? subCall.prompt
              const entry = { callId, ...(label ? { label } : {}), imported: false, ended: false }
              codexSubagents.set(childId, entry)
              emitAt({ kind: 'session_linked', parent: opts.sessionId, child: childId, via: 'tool_call' }, at, [], true)
              emitAt({
                kind: 'task_started',
                taskId: childId,
                taskType: 'agent',
                toolCallId: callId,
                childSessionId: childId,
                ...(label ? { description: label.slice(0, 2_000) } : {}),
                ...(model ? { model } : {}),
                ...(cwd ? { cwd } : {}),
                background: true,
              }, at, [], true)
              // Anchor child rollout events right to this spawn's stable `source.seq` (`attachPrev = true`) so later
              // parent turns never collide with or duplicate child events on incremental catch-up.
              const childFile = findCodexChildRolloutFile(file, childId)
              const childResolved = childFile ? resolve(childFile) : undefined
              if (childFile && childResolved && !importedCodexFiles.has(childResolved) && subagentBudget.filesRemaining > 0) {
                importedCodexFiles.add(childResolved)
                entry.imported = true
                const res = appendCodexChildRollout(childFile, [childId], subagentBudget, createSubagentRootCap(), emitAt)
                if (res.done && !entry.ended) {
                  entry.ended = true
                  emitAt({ kind: 'task_ended', taskId: childId, status: 'completed' }, at, [], true)
                }
              }
            }
          } else if (subCall?.action === 'wait' || subCall?.action === 'close') {
            const targetIds = [...new Set([...subCall.receivers, ...extractSubagentIdsFromOutput(rawOut)])]
            for (const cid of targetIds) {
              const entry = codexSubagents.get(cid)
              if (entry && !entry.imported) {
                const childFile = findCodexChildRolloutFile(file, cid)
                const childResolved = childFile ? resolve(childFile) : undefined
                if (childFile && childResolved && !importedCodexFiles.has(childResolved) && subagentBudget.filesRemaining > 0) {
                  importedCodexFiles.add(childResolved)
                  entry.imported = true
                  const res = appendCodexChildRollout(childFile, [cid], subagentBudget, createSubagentRootCap(), emitAt)
                  if ((res.done || subCall.action === 'close') && !entry.ended) {
                    entry.ended = true
                    emitAt({ kind: 'task_ended', taskId: cid, status: subCall.action === 'close' ? 'stopped' : 'completed' }, at, [], true)
                  }
                }
              } else if (entry && subCall.action === 'close' && !entry.ended) {
                entry.ended = true
                emitAt({ kind: 'task_ended', taskId: cid, status: 'stopped' }, at, [], true)
              }
            }
          }
        }
      }
      continue
    }

    if (type === 'event_msg' && payload) {
      const pType = str(payload['type'])
      if (pType === 'task_started') {
        hasExplicitLifecycle = true
        turnLifecycle = 'working'
      } else if (pType === 'task_complete') {
        hasExplicitLifecycle = true
        turnLifecycle = 'completed'
        if (openTurn) {
          const err = payload['error']
          const errText = err != null
            ? (typeof err === 'string' ? err : JSON.stringify(err)).slice(0, 2_000)
            : undefined
          emit({
            kind: 'turn_ended',
            outcome: errText !== undefined
              ? { kind: 'failed', failure: classifyFailure(errText), reason: errText }
              : { kind: 'completed' },
          }, at)
          openTurn = false
          openToolCalls = 0
        }
      } else if (pType === 'turn_aborted') {
        hasExplicitLifecycle = true
        turnLifecycle = 'interrupted'
        if (openTurn) {
          emit({ kind: 'turn_ended', outcome: { kind: 'aborted' } }, at)
          openTurn = false
          openToolCalls = 0
        }
      } else if (pType === 'user_message') emitUser(str(payload['message']) ?? '', at)
      else if (pType === 'agent_message') emitAgent(str(payload['message']) ?? '', at)
      else if (pType === 'agent_reasoning') {
        const txt = str(payload['text']) ?? str(payload['message'])
        if (txt) {
          if (!openTurn) { emit({ kind: 'turn_started' }, at); openTurn = true }
          emit({ kind: 'reasoning', content: { kind: 'text', text: txt } }, at)
          turnLifecycle = 'working'
        }
      } else if (pType === 'token_count') {
        const info = isObj(payload['info']) ? payload['info'] : undefined
        const lastUsage = info && isObj(info['last_token_usage'])
          ? info['last_token_usage']
          : info && isObj(info['total_token_usage'])
            ? info['total_token_usage']
            : undefined
        if (lastUsage) {
          const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined)
          const input = num(lastUsage['input_tokens']) ?? 0
          const output = num(lastUsage['output_tokens']) ?? 0
          const cacheRead = num(lastUsage['cached_input_tokens'])
          const reasoning = num(lastUsage['reasoning_output_tokens'])
          const total = num(lastUsage['total_tokens']) ?? (input + output > 0 ? input + output : undefined)
          const win = num(info?.['model_context_window']) ?? null
          if (total !== undefined && total > 0) {
            const pct = win !== null && win > 0 ? Math.round((total / win) * 1000) / 10 : null
            emit({
              kind: 'usage',
              usage: {
                tokens: {
                  input,
                  output,
                  ...(reasoning && reasoning > 0 ? { reasoning } : {}),
                  ...(cacheRead && cacheRead > 0 ? { cacheRead } : {}),
                },
                context: { tokens: total, contextWindow: win, percent: pct },
              },
            }, at)
          }
        }
      }
      continue
    }

    if (type === 'message') {
      const role = str(rec['role'])
      const text = textOfContent(rec['content'])
      if (role === 'user') emitUser(text, at)
      else if (role === 'assistant') emitAgent(text, at)
    }
  }

  const now = opts.now ?? Date.now()
  const fileMtimeMs = opts.fileMtimeMs ?? safeStatMtimeMs(file)
  const maxAgeMs = hasExplicitLifecycle ? CODEX_TASK_RUNNING_RECENCY_MS : TRANSCRIPT_RUNNING_RECENCY_MS
  const isRecent = isFreshExternalActivity(now, maxAgeMs, fileMtimeMs, lastAt)
  const keepOpen = opts.externalState === 'running'
    || opts.externalState === 'waiting_user'
    || (opts.externalState === undefined && turnLifecycle === 'working' && openTurn && isRecent)

  for (const [cid, entry] of codexSubagents) {
    if (!keepOpen && !entry.ended) {
      entry.ended = true
      emitAt({ kind: 'task_ended', taskId: cid, status: 'completed' }, lastAt, [], true)
    }
  }

  const abnormalEof = !keepOpen && openTurn && (turnLifecycle === 'interrupted' || (turnLifecycle === 'working' && !isRecent))
  const finalized = finalizeImportedEvents(events, {
    sessionId: opts.sessionId,
    streamId,
    fallbackAt: lastAt,
    keepOpenTurn: keepOpen,
    ...(abnormalEof ? { eofOutcome: { kind: 'aborted' as const } } : {}),
  })
  const inProgress = keepOpen && hasOpenRootTurn(finalized)
  const externalState: ExternalRunState = inProgress
    ? (opts.externalState === 'waiting_user' ? 'waiting_user' : 'running')
    : 'idle'
  const finalTitle = clip((title ?? firstUser ?? '').replace(/\s+/g, ' ').trim(), 200) || undefined
  const normCwd = normalizeImportedCwd(cwd)
  const paged = paginateDrafts(finalized, opts, fileTruncated)
  return {
    ...(finalTitle ? { title: finalTitle } : {}),
    ...(normCwd ? { cwd: normCwd } : {}),
    ...(model ? { model } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(lastAt !== undefined ? { lastAt } : {}),
    inProgress,
    externalState,
    ...paged,
  }
}

function extractAntigravityUserRequest(content: string): string {
  const opener = '<USER_REQUEST>'
  const start = content.indexOf(opener)
  if (start === -1) return content.trim()
  const bodyStart = start + opener.length
  const end = content.indexOf('</USER_REQUEST>', bodyStart)
  return (end === -1 ? content.slice(bodyStart) : content.slice(bodyStart, end)).trim()
}

/** Locate an Antigravity `transcript_full.jsonl` or `transcript.jsonl` file across Desktop & CLI stores. */
export function findAntigravityTranscriptFile(
  homeDir: string,
  engineRef: string,
  sourceStore?: string,
): string | undefined {
  if (!homeDir || !isSafePathSegment(engineRef)) return undefined
  const stores: string[] = []
  const pushStore = (s: string | undefined): void => {
    if (!s || !isSafePathSegment(s)) return
    if (!stores.includes(s)) stores.push(s)
  }
  pushStore(sourceStore)
  pushStore('antigravity')
  pushStore('antigravity-cli')
  for (const appData of stores) {
    const brainDir = join(homeDir, '.gemini', appData, 'brain')
    const logsDir = join(brainDir, engineRef, '.system_generated', 'logs')
    if (!isContainedPath(brainDir, logsDir)) continue
    for (const name of ['transcript_full.jsonl', 'transcript.jsonl']) {
      const candidate = join(logsDir, name)
      if (!isContainedPath(brainDir, candidate)) continue
      if (existsSync(candidate)) return candidate
    }
  }
  return undefined
}

function findAntigravityChildTranscriptInStore(storeDir: string | undefined, childConvId: string): string | undefined {
  if (!storeDir || !isSafeChildRef(childConvId)) return undefined
  const brainDir = join(storeDir, 'brain')
  const logsDir = join(brainDir, childConvId, '.system_generated', 'logs')
  if (!isContainedPath(brainDir, logsDir)) return undefined
  for (const name of ['transcript_full.jsonl', 'transcript.jsonl']) {
    const candidate = join(logsDir, name)
    if (!isContainedPath(brainDir, candidate)) continue
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

function appendAntigravitySubagentTranscript(
  storeDir: string | undefined,
  parentFileResolved: string,
  childConvId: string,
  childPath: readonly string[],
  visited: Set<string>,
  budget: SubagentImportBudget,
  rootCap: SubagentRootCap,
  emitAt: (body: Record<string, unknown>, at: number | undefined, path: readonly string[], attachPrev?: boolean) => void,
): { count: number; working: boolean } {
  if (childPath.length > 2 || visited.has(childConvId) || budget.filesRemaining <= 0) return { count: 0, working: false }
  visited.add(childConvId)
  const childFile = findAntigravityChildTranscriptInStore(storeDir, childConvId)
  if (!childFile || resolve(childFile) === parentFileResolved) return { count: 0, working: false }
  const lines = readBoundedChildLines(childFile, budget)
  if (lines.length === 0) return { count: 0, working: false }
  const pendingCalls: Array<{ callId: string; toolName: string; argsObj: unknown }> = []
  let count = 0
  let childModel: string | undefined
  let working = false
  for (const rawLine of lines) {
    if (rootCap.eventsRemaining <= 0 || rootCap.emitBytesRemaining <= 0 || budget.totalEmitBytesRemaining <= 0) break
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    let rec: unknown
    try { rec = JSON.parse(trimmed) } catch { continue }
    if (!isObj(rec)) continue
    const source = str(rec['source'])
    const type = str(rec['type'])
    const recStatus = (str(rec['status']) ?? '').toUpperCase()
    const at = parseTimestampMs(rec['created_at'])
    if (source === 'MODEL' && type === 'PLANNER_RESPONSE') {
      const recModel = str(rec['model'])
      if (recModel && recModel !== childModel) {
        childModel = recModel
        if (emitBoundedChildEvent(emitAt, { kind: 'model', model: recModel }, at, childPath, budget, rootCap)) count++
      }
      const thinking = str(rec['thinking'])
      if (thinking) {
        const bounded = boundText(thinking, MAX_SUBAGENT_TEXT_BYTES, { mode: 'head-tail' }).text
        if (emitBoundedChildEvent(emitAt, { kind: 'reasoning', content: { kind: 'text', text: bounded } }, at, childPath, budget, rootCap)) count++
      }
      const content = str(rec['content']) ?? str(rec['response'])
      if (content) {
        const bounded = boundText(content, MAX_SUBAGENT_TEXT_BYTES, { mode: 'head-tail' }).text
        if (emitBoundedChildEvent(emitAt, { kind: 'text_delta', text: bounded }, at, childPath, budget, rootCap)) count++
      }
      const toolCalls = Array.isArray(rec['tool_calls']) ? rec['tool_calls'].filter(isObj) : []
      for (const rawCall of toolCalls) {
        if (rootCap.eventsRemaining <= 0 || rootCap.emitBytesRemaining <= 0 || budget.totalEmitBytesRemaining <= 0) break
        const toolName = str(rawCall['name']) ?? 'tool'
        const callId = str(rawCall['id']) ?? `agy-sub-${count}`
        const argsObj = rawCall['args']
        const canon = canonicalizeToolStart(toolName, argsObj)
        const inputStr = argsObj !== undefined && argsObj !== null ? JSON.stringify(argsObj) : undefined
        pendingCalls.push({ callId, toolName, argsObj })
        if (emitBoundedChildEvent(emitAt, {
          kind: 'tool_call_started',
          callId,
          tool: toolName,
          toolKind: canon.toolKind,
          ...(canon.title ? { title: canon.title } : {}),
          ...(inputStr ? { input: boundText(inputStr, MAX_SUBAGENT_TOOL_TEXT_BYTES).text } : {}),
          ...(canon.locations && canon.locations.length > 0 ? { locations: canon.locations } : {}),
        }, at, childPath, budget, rootCap)) count++
      }
      if (toolCalls.length > 0 || recStatus === 'RUNNING') working = true
      else if (content && content.trim().length > 0) working = false
    } else if (source === 'MODEL' && type === 'GENERIC') {
      working = true
      if (pendingCalls.length > 0) {
        const pending = pendingCalls.shift()!
        const rawOut = str(rec['content']) ?? ''
        const bounded = rawOut ? boundText(rawOut, MAX_SUBAGENT_TOOL_TEXT_BYTES, { mode: 'head-tail' }).text : ''
        const diffs = deriveDiffs(pending.toolName, pending.argsObj)
        if (emitBoundedChildEvent(emitAt, {
          kind: 'tool_call_ended',
          callId: pending.callId,
          result: recStatus === 'ERROR' ? 'failed' : 'ok',
          ...(bounded ? { content: [{ type: 'text', text: bounded }] } : {}),
          ...(diffs.length > 0 ? { diff: diffs } : {}),
        }, at, childPath, budget, rootCap)) count++
        const nestedCall = subagentCallOf(pending.toolName, pending.argsObj)
        if (nestedCall?.action === 'spawn' && recStatus !== 'ERROR' && childPath.length < 2 && budget.filesRemaining > 0) {
          const grandId = nestedCall.receivers[0] ?? extractSubagentIdsFromOutput(rawOut)[0]
          if (grandId && isSafeChildRef(grandId) && !visited.has(grandId)) {
            const label = nestedCall.role ?? nestedCall.prompt
            emitBoundedChildEvent(emitAt, { kind: 'session_linked', parent: childConvId, child: grandId, via: 'tool_call' }, at, childPath, budget, rootCap)
            emitBoundedChildEvent(emitAt, {
              kind: 'task_started',
              taskId: grandId,
              taskType: 'agent',
              toolCallId: pending.callId,
              childSessionId: grandId,
              ...(label ? { description: label.slice(0, 2_000) } : {}),
              background: true,
            }, at, childPath, budget, rootCap)
            const grandRes = appendAntigravitySubagentTranscript(storeDir, parentFileResolved, grandId, [...childPath, grandId], visited, budget, rootCap, emitAt)
            if (!grandRes.working) {
              emitBoundedChildEvent(emitAt, { kind: 'task_ended', taskId: grandId, status: 'completed' }, at, childPath, budget, rootCap)
            }
          }
        }
      }
    }
  }
  return { count, working }
}

/**
 * Lightweight tail probe of an Antigravity `transcript*.jsonl` file used when `conversation_summaries.db`
 * lags behind recent writes to `transcript_full.jsonl`.
 *
 * Uses ONLY structured step fields (`source`, `type`, `status`, `tool_calls`); never scrapes command output
 * or system message text for background task IDs.
 */
function probeAntigravityTranscriptWorking(file: string): {
  working: boolean
  lastUserAt?: number
  lastAt?: number
} {
  try {
    const w = readJsonlWindow(file, 8_192, 65_536)
    const recs = w.tail.length > 0 ? w.tail : w.head
    let lastAt: number | undefined
    let lastUserAt: number | undefined
    let working = false
    for (const rec of recs) {
      if (!isObj(rec)) continue
      const src = str(rec['source'])
      const typ = str(rec['type'])
      const recStatus = (str(rec['status']) ?? '').toUpperCase()
      const at = parseTimestampMs(rec['created_at'])
      if (at !== undefined) lastAt = Math.max(lastAt ?? 0, at)
      const content = str(rec['content']) ?? str(rec['response']) ?? ''
      if ((src === 'USER_EXPLICIT' || src === 'USER') && (typ === 'USER_INPUT' || typ === 'REQUEST')) {
        if (at !== undefined) lastUserAt = Math.max(lastUserAt ?? 0, at)
        working = true
      } else if (src === 'MODEL' && typ === 'GENERIC') {
        working = true
      } else if (src === 'MODEL' && typ === 'PLANNER_RESPONSE') {
        const toolCalls = Array.isArray(rec['tool_calls']) ? rec['tool_calls'].filter(isObj) : []
        if (toolCalls.length > 0 || recStatus === 'RUNNING') {
          working = true
        } else if (content.trim().length > 0) {
          working = false
        }
      }
    }
    return {
      working,
      ...(lastUserAt !== undefined ? { lastUserAt } : {}),
      ...(lastAt !== undefined ? { lastAt } : {}),
    }
  } catch {
    return { working: false }
  }
}

/** Parse an Antigravity `transcript.jsonl` / `transcript_full.jsonl` into deterministic `SessionEventDraft`s with live run-state detection. */
export function importAntigravityTranscript(file: string, opts: TranscriptImportOptions): ImportedHistoryBatch {
  const { lines, fileTruncated } = readBoundedLines(file)
  const streamId = `import:${opts.engineRef}`
  const now = opts.now ?? Date.now()
  const storeDir = inferAntigravityStoreDir(file)
  const summaryMeta = storeDir ? lookupAntigravitySummaryMeta(storeDir, opts.engineRef, now) : undefined
  let seq = 0
  let firstUser: string | undefined
  let cwd: string | undefined = summaryMeta?.cwd
  let model: string | undefined
  let createdAt: number | undefined
  let lastAt: number | undefined
  let lastUserAt: number | undefined
  let openTurn = false
  let transcriptWorking = false
  let hasFinalReplyAfterTools = false
  const pendingCalls: Array<{ callId: string; toolName: string; argsObj: unknown }> = []
  const callMeta = new Map<string, { toolName: string; argsObj: unknown }>()
  const agySubagents = new Map<string, { callId: string; label?: string; imported: boolean; ended: boolean }>()
  const visitedSubagentIds = new Set<string>([opts.engineRef])
  const parentFileResolved = resolve(file)
  const subagentBudget = createSubagentBudget()
  const events: SessionEventDraft[] = []

  const emitAt = (body: Record<string, unknown>, at: number | undefined, agentPath: readonly string[] = [], attachPrev = false): void => {
    const draft = {
      ...body,
      sessionId: opts.sessionId,
      agentPath: [...agentPath],
      receivedAt: at ?? lastAt ?? Date.now(),
      source: { streamId, seq: seq++, index: 0 },
    } as unknown as SessionEventDraft
    if (attachPrev) attachToPrevSeqEvents.add(draft)
    events.push(draft)
  }
  const emit = (body: Record<string, unknown>, at?: number): void => emitAt(body, at, [], false)

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    let rec: unknown
    try { rec = JSON.parse(trimmed) } catch { continue }
    if (!isObj(rec)) continue

    const source = str(rec['source'])
    const type = str(rec['type'])
    const recStatus = (str(rec['status']) ?? '').toUpperCase()
    const at = parseTimestampMs(rec['created_at'])
    if (at !== undefined) {
      createdAt = createdAt === undefined ? at : Math.min(createdAt, at)
      lastAt = lastAt === undefined ? at : Math.max(lastAt, at)
    }

    if (!cwd || isRootLikeCwd(cwd)) {
      const recCwd = normalizeImportedCwd(rec['cwd'] ?? rec['workspace'])
        ?? (typeof rec['content'] === 'string' ? extractCwdFromAntigravityText(rec['content']) : undefined)
      if (recCwd && !isRootLikeCwd(recCwd)) cwd = recCwd
    }

    if ((source === 'USER_EXPLICIT' || source === 'USER') && (type === 'USER_INPUT' || type === 'REQUEST')) {
      const text = extractAntigravityUserRequest(str(rec['content']) ?? '')
      if (!text) continue
      // Drop any unmatched prior-turn pending calls so the new turn's GENERIC steps cannot bind to them;
      // finalizeImportedEvents closes those prior calls cleanly at `(lastRealSeq, index: 1..k)` with derived diffs.
      pendingCalls.length = 0
      if (at !== undefined) lastUserAt = Math.max(lastUserAt ?? 0, at)
      firstUser ??= text
      emit({ kind: 'user_message', input: text, evidence: 'conversation' }, at)
      emit({ kind: 'turn_started' }, at)
      openTurn = true
      transcriptWorking = true
      hasFinalReplyAfterTools = false
      continue
    }

    if (source === 'SYSTEM' && type === 'SYSTEM_MESSAGE') {
      continue
    }

    if (source === 'MODEL' && type === 'PLANNER_RESPONSE') {
      const recModel = str(rec['model'])
      if (recModel && recModel !== model) {
        model = recModel
        emit({ kind: 'model', model: recModel }, at)
      }
      if (!openTurn) {
        emit({ kind: 'turn_started' }, at)
        openTurn = true
      }
      const thinking = str(rec['thinking'])
      if (thinking) {
        emit({ kind: 'reasoning', content: { kind: 'text', text: thinking } }, at)
      }
      const content = str(rec['content']) ?? str(rec['response'])
      if (content) {
        emit({ kind: 'text_delta', text: content }, at)
      }
      const toolCalls = Array.isArray(rec['tool_calls']) ? rec['tool_calls'].filter(isObj) : []
      for (const rawCall of toolCalls) {
        const toolName = str(rawCall['name']) ?? 'tool'
        const callId = str(rawCall['id']) ?? `agy-${seq}`
        const argsObj = rawCall['args']
        const canon = canonicalizeToolStart(toolName, argsObj)
        const inputStr = argsObj !== undefined && argsObj !== null ? JSON.stringify(argsObj) : undefined
        const meta = { toolName, argsObj }
        pendingCalls.push({ callId, ...meta })
        callMeta.set(callId, meta)
        emit({
          kind: 'tool_call_started',
          callId,
          tool: toolName,
          toolKind: canon.toolKind,
          ...(canon.title ? { title: canon.title } : {}),
          ...(inputStr ? { input: boundText(inputStr, 32_768).text } : {}),
          ...(canon.locations && canon.locations.length > 0 ? { locations: canon.locations } : {}),
        }, at)
      }
      if (toolCalls.length > 0 || recStatus === 'RUNNING') {
        transcriptWorking = true
        hasFinalReplyAfterTools = false
      } else if (content && content.trim().length > 0) {
        hasFinalReplyAfterTools = true
        transcriptWorking = false
      }
      continue
    }

    if (source === 'MODEL' && type === 'GENERIC') {
      transcriptWorking = true
      hasFinalReplyAfterTools = false
      if (pendingCalls.length > 0) {
        const pending = pendingCalls.shift()!
        const rawOut = str(rec['content']) ?? ''
        const bounded = rawOut ? boundText(rawOut, DEFAULT_TOOL_OUTPUT_MAX_BYTES, { mode: 'head-tail' }).text : ''
        callMeta.delete(pending.callId)
        const diffs = deriveDiffs(pending.toolName, pending.argsObj)
        emit({
          kind: 'tool_call_ended',
          callId: pending.callId,
          result: recStatus === 'ERROR' ? 'failed' : 'ok',
          ...(bounded ? { content: [{ type: 'text', text: bounded }] } : {}),
          ...(diffs.length > 0 ? { diff: diffs } : {}),
        }, at)
        if (recStatus !== 'ERROR') {
          const subCall = subagentCallOf(pending.toolName, pending.argsObj)
          if (subCall?.action === 'spawn') {
            const childConvId = subCall.receivers[0] ?? extractSubagentIdsFromOutput(rawOut)[0]
            if (childConvId && isSafeChildRef(childConvId) && !agySubagents.has(childConvId) && agySubagents.size < MAX_SUBAGENT_IMPORT_CHILDREN) {
              const label = subCall.role ?? subCall.prompt
              const entry = { callId: pending.callId, ...(label ? { label } : {}), imported: false, ended: false }
              agySubagents.set(childConvId, entry)
              emitAt({ kind: 'session_linked', parent: opts.sessionId, child: childConvId, via: 'tool_call' }, at, [], true)
              emitAt({
                kind: 'task_started',
                taskId: childConvId,
                taskType: 'agent',
                toolCallId: pending.callId,
                childSessionId: childConvId,
                ...(label ? { description: label.slice(0, 2_000) } : {}),
                ...(model ? { model } : {}),
                ...(cwd ? { cwd } : {}),
                background: true,
              }, at, [], true)
              // Import child + grandchild steps anchored to this spawn's stable `source.seq` (`attachPrev = true`)
              // so subsequent parent turns never drop or duplicate imported subagent timelines.
              entry.imported = true
              const res = appendAntigravitySubagentTranscript(
                storeDir,
                parentFileResolved,
                childConvId,
                [childConvId],
                visitedSubagentIds,
                subagentBudget,
                createSubagentRootCap(),
                emitAt,
              )
              if (!res.working) {
                entry.ended = true
                emitAt({ kind: 'task_ended', taskId: childConvId, status: 'completed' }, at, [], true)
              }
            }
          }
        }
      }
    }
  }

  const fileMtimeMs = opts.fileMtimeMs ?? safeStatMtimeMs(file)
  const dbKilled = summaryMeta?.killed === true || summaryMeta?.killed === 1 || summaryMeta?.killed === '1'
  const dbState = summaryMeta
    ? resolveAntigravityDbState({
        status: summaryMeta.status,
        notFullyIdle: summaryMeta.notFullyIdle,
        killed: summaryMeta.killed,
        dbLastAt: summaryMeta.lastAt,
        transcriptAt: lastAt ?? fileMtimeMs,
        now,
      })
    : undefined
  const recentTranscript = isFreshExternalActivity(now, TRANSCRIPT_RUNNING_RECENCY_MS, fileMtimeMs, lastAt)
  const newTurnAfterDb = lastUserAt !== undefined && summaryMeta?.lastAt !== undefined && lastUserAt > summaryMeta.lastAt + 1_000
  const transcriptActiveNow = (transcriptWorking || pendingCalls.length > 0) && openTurn && recentTranscript
  const resolvedState: ExternalRunState = opts.externalState
    ?? (dbKilled
      ? 'idle'
      : dbState === 'running' || dbState === 'waiting_user'
        ? dbState
        : (newTurnAfterDb && transcriptActiveNow)
          ? 'running'
          : dbState ?? (transcriptActiveNow ? 'running' : 'idle'))
  const keepOpen = resolvedState === 'running' || resolvedState === 'waiting_user'

  for (const [childConvId, entry] of agySubagents) {
    if (!keepOpen && !entry.ended) {
      entry.ended = true
      emitAt({ kind: 'task_ended', taskId: childConvId, status: 'completed' }, lastAt, [], true)
    }
  }

  const dbClaimedRunning = summaryMeta !== undefined && (
    (summaryMeta.status ?? '').toUpperCase().includes('RUNNING')
    || summaryMeta.notFullyIdle === true
    || summaryMeta.notFullyIdle === 1
    || summaryMeta.notFullyIdle === '1'
  )
  const abnormalEof = !keepOpen && openTurn && (
    dbKilled
    || (!hasFinalReplyAfterTools && (
      (dbClaimedRunning && dbState === 'idle')
      || ((transcriptWorking || pendingCalls.length > 0) && !recentTranscript)
    ))
  )
  const finalized = finalizeImportedEvents(events, {
    sessionId: opts.sessionId,
    streamId,
    fallbackAt: lastAt,
    keepOpenTurn: keepOpen,
    ...(abnormalEof ? { eofOutcome: { kind: 'aborted' as const } } : {}),
    closeCallPayload: (callId) => {
      const info = callMeta.get(callId)
      if (!info) return undefined
      const diffs = deriveDiffs(info.toolName, info.argsObj)
      return diffs.length > 0 ? { diff: diffs } : undefined
    },
  })
  const inProgress = keepOpen && hasOpenRootTurn(finalized)
  const externalState: ExternalRunState = inProgress
    ? (resolvedState === 'waiting_user' ? 'waiting_user' : 'running')
    : 'idle'
  const finalTitle = clip(((summaryMeta?.title && summaryMeta.title !== '(untitled)' ? summaryMeta.title : undefined) ?? firstUser ?? '').replace(/\s+/g, ' ').trim(), 200) || undefined
  const normCwd = normalizeImportedCwd(cwd)
  const paged = paginateDrafts(finalized, opts, fileTruncated)
  const effectiveLastAt = Math.max(lastAt ?? 0, summaryMeta?.lastAt ?? 0) || undefined
  return {
    ...(finalTitle ? { title: finalTitle } : {}),
    ...(normCwd ? { cwd: normCwd } : {}),
    ...(model ? { model } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(effectiveLastAt !== undefined ? { lastAt: effectiveLastAt } : {}),
    inProgress,
    externalState,
    ...paged,
  }
}

/** Locate a Gemini CLI `session-*.json` chat file under `~/.gemini/tmp/<hash>/chats`. */
export function findGeminiTranscriptFile(homeDir: string, engineRef: string): string | undefined {
  if (!homeDir || !engineRef || engineRef.includes('\0')) return undefined
  const tmpRoot = join(homeDir, '.gemini', 'tmp')
  if (!existsSync(tmpRoot)) return undefined
  let projDirs
  try { projDirs = readdirSync(tmpRoot, { withFileTypes: true }) } catch { return undefined }
  for (const proj of projDirs) {
    if (!proj.isDirectory()) continue
    const chatsDir = join(tmpRoot, proj.name, 'chats')
    if (!existsSync(chatsDir)) continue
    let files
    try { files = readdirSync(chatsDir).filter((f) => f.endsWith('.json')) } catch { continue }
    for (const f of files) {
      const full = join(chatsDir, f)
      if (basename(f, '.json') === engineRef || f.includes(engineRef)) return full
      try {
        const raw = JSON.parse(readFileSync(full, 'utf8')) as Record<string, unknown>
        if (str(raw['sessionId']) === engineRef) return full
      } catch { /* ignore */ }
    }
  }
  return undefined
}

/** Parse a Gemini CLI JSON session (`~/.gemini/tmp/<hash>/chats/session-*.json`) into `SessionEventDraft`s. */
export function importGeminiTranscript(file: string, opts: TranscriptImportOptions): ImportedHistoryBatch {
  return cachedTranscriptImport('gemini', file, opts, importGeminiTranscriptUncached)
}

function importGeminiTranscriptUncached(file: string, opts: TranscriptImportOptions): ImportedHistoryBatch {
  let raw: Record<string, unknown>
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown
    if (!isObj(parsed)) return { events: [], nextSourceSeq: Math.max(0, opts.afterSourceSeq ?? 0), hasMore: false, truncated: false }
    raw = parsed
  } catch {
    return { events: [], nextSourceSeq: Math.max(0, opts.afterSourceSeq ?? 0), hasMore: false, truncated: false }
  }

  const streamId = `import:${opts.engineRef}`
  let seq = 0
  let firstUser: string | undefined
  let model: string | undefined
  let createdAt = parseTimestampMs(raw['startTime'])
  let lastAt = parseTimestampMs(raw['lastUpdated'])
  let cwd: string | undefined
  try {
    const rootMarker = join(dirname(dirname(file)), '.project_root')
    if (existsSync(rootMarker)) {
      const p = readFileSync(rootMarker, 'utf8').trim()
      if (p) cwd = p
    }
  } catch { /* ignore */ }

  const events: SessionEventDraft[] = []
  let openTurn = false
  const emit = (body: Record<string, unknown>, at?: number): void => {
    events.push({
      ...body,
      sessionId: opts.sessionId,
      agentPath: [],
      receivedAt: at ?? lastAt ?? Date.now(),
      source: { streamId, seq: seq++, index: 0 },
    } as unknown as SessionEventDraft)
  }

  const messages = Array.isArray(raw['messages']) ? raw['messages'] : []
  for (const item of messages) {
    if (!isObj(item)) continue
    const mType = str(item['type']) ?? str(item['role'])
    const at = parseTimestampMs(item['timestamp'])
    if (at !== undefined) {
      createdAt = createdAt === undefined ? at : Math.min(createdAt, at)
      lastAt = lastAt === undefined ? at : Math.max(lastAt, at)
    }
    const text = typeof item['content'] === 'string'
      ? item['content'].trim()
      : textOfContent(item['content']).trim()

    if (mType === 'user') {
      if (!text) continue
      if (openTurn) {
        emit({ kind: 'turn_ended', outcome: { kind: 'completed' } }, at)
        openTurn = false
      }
      firstUser ??= text
      emit({ kind: 'user_message', input: text, evidence: 'conversation' }, at)
      emit({ kind: 'turn_started' }, at)
      openTurn = true
      continue
    }

    if (mType === 'gemini' || mType === 'assistant' || mType === 'model') {
      const recModel = str(item['model'])
      if (recModel && recModel !== model) {
        model = recModel
        emit({ kind: 'model', model: recModel }, at)
      }
      if (!openTurn) {
        emit({ kind: 'turn_started' }, at)
        openTurn = true
      }
      if (Array.isArray(item['thoughts'])) {
        const thoughtText = (item['thoughts'] as unknown[])
          .map((th) => isObj(th) ? [str(th['subject']), str(th['description'])].filter(Boolean).join(': ') : typeof th === 'string' ? th : '')
          .filter(Boolean)
          .join('\n')
        if (thoughtText) emit({ kind: 'reasoning', content: { kind: 'text', text: thoughtText } }, at)
      }
      if (Array.isArray(item['toolCalls'])) {
        for (const tc of item['toolCalls']) {
          if (!isObj(tc)) continue
          const callId = str(tc['id']) ?? `gem-${seq}`
          const toolName = str(tc['name']) ?? 'tool'
          const argsObj = tc['args']
          const canon = canonicalizeToolStart(toolName, argsObj)
          const inputStr = argsObj !== undefined && argsObj !== null ? JSON.stringify(argsObj) : undefined
          emit({
            kind: 'tool_call_started',
            callId,
            tool: toolName,
            toolKind: canon.toolKind,
            ...(canon.title ? { title: canon.title } : {}),
            ...(inputStr ? { input: boundText(inputStr, 32_768).text } : {}),
            ...(canon.locations && canon.locations.length > 0 ? { locations: canon.locations } : {}),
          }, at)
          const rawRes = tc['resultDisplay'] ?? tc['result']
          const outText = typeof rawRes === 'string' ? rawRes : rawRes !== undefined ? JSON.stringify(rawRes) : ''
          const bounded = outText ? boundText(outText, DEFAULT_TOOL_OUTPUT_MAX_BYTES, { mode: 'head-tail' }).text : ''
          emit({
            kind: 'tool_call_ended',
            callId,
            result: str(tc['status']) === 'error' ? 'failed' : 'ok',
            ...(bounded ? { content: [{ type: 'text', text: bounded }] } : {}),
          }, at)
        }
      }
      if (text) emit({ kind: 'text_delta', text }, at)
    }
  }

  if (openTurn) emit({ kind: 'turn_ended', outcome: { kind: 'completed' } }, lastAt)
  const finalized = finalizeImportedEvents(events, { sessionId: opts.sessionId, streamId, fallbackAt: lastAt })
  const title = clip((str(raw['title']) ?? firstUser ?? '').replace(/\s+/g, ' ').trim(), 200) || undefined
  const normCwd = normalizeImportedCwd(cwd)
  const paged = paginateDrafts(finalized, opts, false)
  return {
    ...(title ? { title } : {}),
    ...(normCwd ? { cwd: normCwd } : {}),
    ...(model ? { model } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(lastAt !== undefined ? { lastAt } : {}),
    ...paged,
  }
}

/**
 * Parse a generic role-based JSONL transcript (Cursor `agent-transcripts`, Factory Droid, Copilot, OMP/Pi)
 * into deterministic `SessionEventDraft`s.
 */
export function importSimpleRoleJsonlTranscript(file: string, opts: TranscriptImportOptions): ImportedHistoryBatch {
  return cachedTranscriptImport('simple', file, opts, importSimpleRoleJsonlTranscriptUncached)
}

function importSimpleRoleJsonlTranscriptUncached(file: string, opts: TranscriptImportOptions): ImportedHistoryBatch {
  const { lines, fileTruncated } = readBoundedLines(file)
  const streamId = `import:${opts.engineRef}`
  let seq = 0
  let title: string | undefined
  let firstUser: string | undefined
  let cwd: string | undefined
  let model: string | undefined
  let createdAt: number | undefined
  let lastAt: number | undefined
  let openTurn = false
  const pendingToolInputs = new Map<string, { toolName: string; inputObj: unknown }>()
  const events: SessionEventDraft[] = []

  const emit = (body: Record<string, unknown>, at?: number): void => {
    events.push({
      ...body,
      sessionId: opts.sessionId,
      agentPath: [],
      receivedAt: at ?? lastAt ?? Date.now(),
      source: { streamId, seq: seq++, index: 0 },
    } as unknown as SessionEventDraft)
  }

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    let rec: unknown
    try { rec = JSON.parse(trimmed) } catch { continue }
    if (!isObj(rec)) continue

    const recType = str(rec['type'])
    const dataObj = isObj(rec['data']) ? rec['data'] : undefined
    const ctxObj = dataObj && isObj(dataObj['context']) ? dataObj['context'] : undefined
    cwd ??= str(rec['cwd']) ?? str(rec['workingDirectory']) ?? str(rec['directory']) ?? str(dataObj?.['cwd']) ?? str(ctxObj?.['cwd'])
    title ??= str(rec['title']) ?? str(rec['summary'])
    const at = parseTimestampMs(rec['timestamp'] ?? rec['createdAt'] ?? rec['created_at'])
    if (at !== undefined) {
      createdAt = createdAt === undefined ? at : Math.min(createdAt, at)
      lastAt = lastAt === undefined ? at : Math.max(lastAt, at)
    }

    // GitHub Copilot CLI `events.jsonl` records (`session.start`, `user.message`, `assistant.message`, `tool.execution_*`)
    if (recType === 'session.start') continue
    if (recType === 'user.message' && dataObj) {
      const text = textOfContent(dataObj['content'] ?? dataObj['transformedContent'] ?? dataObj['text']).trim()
      if (text) {
        if (openTurn) { emit({ kind: 'turn_ended', outcome: { kind: 'completed' } }, at); openTurn = false }
        firstUser ??= text
        emit({ kind: 'user_message', input: text, evidence: 'conversation' }, at)
        emit({ kind: 'turn_started' }, at)
        openTurn = true
      }
      continue
    }
    if (recType === 'assistant.message' && dataObj) {
      const m = str(dataObj['model']) ?? str(rec['model'])
      if (m && m !== model) { model = m; emit({ kind: 'model', model: m }, at) }
      const reasoning = str(dataObj['reasoningText']) ?? str(dataObj['thinking'])
      const text = textOfContent(dataObj['content'] ?? dataObj['text']).trim()
      const toolReqs = Array.isArray(dataObj['toolRequests']) ? dataObj['toolRequests'] : []
      if (reasoning || text || toolReqs.length > 0) {
        if (!openTurn) { emit({ kind: 'turn_started' }, at); openTurn = true }
        if (reasoning) emit({ kind: 'reasoning', content: { kind: 'text', text: reasoning } }, at)
        if (text) emit({ kind: 'text_delta', text }, at)
        for (const tr of toolReqs) {
          if (!isObj(tr)) continue
          const callId = str(tr['toolCallId']) ?? str(tr['id']) ?? `tc-${seq}`
          const toolName = str(tr['name']) ?? 'tool'
          const args = tr['arguments'] ?? tr['input']
          pendingToolInputs.set(callId, { toolName, inputObj: args })
          const canon = canonicalizeToolStart(toolName, args)
          const inputStr = args !== undefined && args !== null ? (typeof args === 'string' ? args : JSON.stringify(args)) : undefined
          emit({
            kind: 'tool_call_started',
            callId,
            tool: toolName,
            toolKind: canon.toolKind,
            ...(canon.title ? { title: canon.title } : {}),
            ...(inputStr ? { input: boundText(inputStr, 32_768).text } : {}),
            ...(canon.locations && canon.locations.length > 0 ? { locations: canon.locations } : {}),
          }, at)
        }
      }
      continue
    }
    if (recType === 'tool.execution_start' && dataObj) {
      const callId = str(dataObj['toolCallId']) ?? str(dataObj['id']) ?? `tc-${seq}`
      const toolName = str(dataObj['toolName']) ?? str(dataObj['name']) ?? 'tool'
      if (!pendingToolInputs.has(callId)) {
        if (!openTurn) { emit({ kind: 'turn_started' }, at); openTurn = true }
        const args = dataObj['arguments'] ?? dataObj['input']
        pendingToolInputs.set(callId, { toolName, inputObj: args })
        const canon = canonicalizeToolStart(toolName, args)
        const inputStr = args !== undefined && args !== null ? (typeof args === 'string' ? args : JSON.stringify(args)) : undefined
        emit({
          kind: 'tool_call_started',
          callId,
          tool: toolName,
          toolKind: canon.toolKind,
          ...(canon.title ? { title: canon.title } : {}),
          ...(inputStr ? { input: boundText(inputStr, 32_768).text } : {}),
          ...(canon.locations && canon.locations.length > 0 ? { locations: canon.locations } : {}),
        }, at)
      }
      continue
    }
    if (recType === 'tool.execution_complete' && dataObj) {
      const callId = str(dataObj['toolCallId']) ?? str(dataObj['id']) ?? `tc-${seq}`
      const success = dataObj['success'] !== false && !dataObj['error']
      const resObj = isObj(dataObj['result']) ? dataObj['result'] : undefined
      const rawOut = str(resObj?.['content']) ?? str(dataObj['output']) ?? str(dataObj['error']) ?? (resObj ? JSON.stringify(resObj) : '')
      const bounded = rawOut ? boundText(rawOut, DEFAULT_TOOL_OUTPUT_MAX_BYTES, { mode: 'head-tail' }).text : ''
      const pendingTool = pendingToolInputs.get(callId)
      pendingToolInputs.delete(callId)
      const diffs = success && pendingTool ? deriveDiffs(pendingTool.toolName, pendingTool.inputObj) : []
      emit({
        kind: 'tool_call_ended',
        callId,
        result: success ? 'ok' : 'failed',
        ...(bounded ? { content: [{ type: 'text', text: bounded }] } : {}),
        ...(diffs.length > 0 ? { diff: diffs } : {}),
      }, at)
      continue
    }

    const msgObj = isObj(rec['message']) ? rec['message'] : dataObj ?? rec
    const role = str(msgObj['role']) ?? str(rec['role']) ?? (recType === 'user' || recType === 'assistant' ? recType : undefined)
    if (!role) continue

    const rawContent = msgObj['content'] ?? rec['content'] ?? msgObj['text'] ?? rec['text']
    if (role === 'user') {
      const toolResults: Array<Record<string, unknown>> = []
      if (Array.isArray(rawContent)) {
        for (const b of rawContent) {
          if (isObj(b) && b['type'] === 'tool_result') toolResults.push(b)
        }
      }
      for (const tr of toolResults) {
        const callId = String(tr['tool_use_id'] ?? tr['call_id'] ?? `tr-${seq}`)
        const rawOut = typeof tr['content'] === 'string'
          ? tr['content']
          : Array.isArray(tr['content'])
            ? textOfContent(tr['content'])
            : JSON.stringify(tr['content'] ?? '')
        const bounded = rawOut ? boundText(rawOut, DEFAULT_TOOL_OUTPUT_MAX_BYTES, { mode: 'head-tail' }).text : ''
        const pendingTool = pendingToolInputs.get(callId)
        pendingToolInputs.delete(callId)
        const diffs = tr['is_error'] !== true && pendingTool ? deriveDiffs(pendingTool.toolName, pendingTool.inputObj) : []
        emit({
          kind: 'tool_call_ended',
          callId,
          result: tr['is_error'] === true ? 'failed' : 'ok',
          ...(bounded ? { content: [{ type: 'text', text: bounded }] } : {}),
          ...(diffs.length > 0 ? { diff: diffs } : {}),
        }, at)
      }
      const text = textOfContent(rawContent).trim()
      if (!text || toolResults.length > 0) continue
      if (openTurn) {
        emit({ kind: 'turn_ended', outcome: { kind: 'completed' } }, at)
        openTurn = false
      }
      firstUser ??= text
      emit({ kind: 'user_message', input: text, evidence: 'conversation' }, at)
      emit({ kind: 'turn_started' }, at)
      openTurn = true
    } else if (role === 'assistant' || role === 'model') {
      const m = str(msgObj['model']) ?? str(rec['model'])
      if (m && m !== model) {
        model = m
        emit({ kind: 'model', model: m }, at)
      }
      if (Array.isArray(rawContent)) {
        let emittedAny = false
        for (const b of rawContent) {
          if (!isObj(b)) continue
          const bt = str(b['type'])
          if ((bt === 'thinking' || bt === 'reasoning') && typeof (b['thinking'] ?? b['text']) === 'string') {
            const rt = String(b['thinking'] ?? b['text']).trim()
            if (rt) {
              if (!openTurn) { emit({ kind: 'turn_started' }, at); openTurn = true }
              emit({ kind: 'reasoning', content: { kind: 'text', text: rt } }, at)
              emittedAny = true
            }
          } else if ((bt === 'text' || bt === 'output_text') && typeof b['text'] === 'string' && b['text'].trim()) {
            if (!openTurn) { emit({ kind: 'turn_started' }, at); openTurn = true }
            emit({ kind: 'text_delta', text: b['text'] }, at)
            emittedAny = true
          } else if (bt === 'tool_use') {
            if (!openTurn) { emit({ kind: 'turn_started' }, at); openTurn = true }
            const callId = String(b['id'] ?? `tu-${seq}`)
            const toolName = String(b['name'] ?? 'tool')
            const inputObj = b['input']
            pendingToolInputs.set(callId, { toolName, inputObj })
            const canon = canonicalizeToolStart(toolName, inputObj)
            const inputStr = inputObj !== undefined && inputObj !== null ? JSON.stringify(inputObj) : undefined
            emit({
              kind: 'tool_call_started',
              callId,
              tool: toolName,
              toolKind: canon.toolKind,
              ...(canon.title ? { title: canon.title } : {}),
              ...(inputStr ? { input: boundText(inputStr, 32_768).text } : {}),
              ...(canon.locations && canon.locations.length > 0 ? { locations: canon.locations } : {}),
            }, at)
            emittedAny = true
          }
        }
        if (emittedAny) continue
      }
      const text = textOfContent(rawContent).trim()
      if (!text) continue
      if (!openTurn) {
        emit({ kind: 'turn_started' }, at)
        openTurn = true
      }
      emit({ kind: 'text_delta', text }, at)
    }
  }

  if (!cwd && file.includes('agent-transcripts')) {
    cwd = inferCursorCwdFromPath(file)
  }
  if (openTurn) emit({ kind: 'turn_ended', outcome: { kind: 'completed' } }, lastAt)
  const finalized = finalizeImportedEvents(events, { sessionId: opts.sessionId, streamId, fallbackAt: lastAt })
  const finalTitle = clip((title ?? firstUser ?? '').replace(/\s+/g, ' ').trim(), 200) || undefined
  const normCwd = normalizeImportedCwd(cwd)
  const paged = paginateDrafts(finalized, opts, fileTruncated)
  return {
    ...(finalTitle ? { title: finalTitle } : {}),
    ...(normCwd ? { cwd: normCwd } : {}),
    ...(model ? { model } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(lastAt !== undefined ? { lastAt } : {}),
    ...paged,
  }
}

/** Import an OpenCode / Kilo / MiMo session from on-disk v1 JSON (`storage/message` + `storage/part`) or v2 SQLite (`opencode.db`). */
export function importOpenCodeStoreTranscript(
  shareDir: string,
  engineRef: string,
  opts: TranscriptImportOptions,
): ImportedHistoryBatch | undefined {
  if (!shareDir || !engineRef || !existsSync(shareDir)) return undefined

  const streamId = `import:${opts.engineRef}`
  let seq = 0
  let title: string | undefined
  let cwd: string | undefined
  let model: string | undefined
  let createdAt: number | undefined
  let lastAt: number | undefined
  let openTurn = false
  const events: SessionEventDraft[] = []

  const emit = (body: Record<string, unknown>, at?: number): void => {
    events.push({
      ...body,
      sessionId: opts.sessionId,
      agentPath: [],
      receivedAt: at ?? lastAt ?? Date.now(),
      source: { streamId, seq: seq++, index: 0 },
    } as unknown as SessionEventDraft)
  }

  const emitOpenCodeMessage = (role: string | undefined, msgModel: string | undefined, parts: Record<string, unknown>[], at: number | undefined): void => {
    if (role === 'user') {
      const texts: string[] = []
      for (const pd of parts) {
        if (pd['type'] === 'text' && typeof pd['text'] === 'string' && pd['text'].trim()) {
          texts.push(pd['text'])
        }
      }
      const joined = texts.join('\n').trim()
      if (!joined) return
      if (openTurn) { emit({ kind: 'turn_ended', outcome: { kind: 'completed' } }, at); openTurn = false }
      emit({ kind: 'user_message', input: joined, evidence: 'conversation' }, at)
      emit({ kind: 'turn_started' }, at)
      openTurn = true
      return
    }
    if (role !== 'assistant') return

    let startedForMsg = false
    const ensureTurn = (): void => {
      if (startedForMsg) return
      startedForMsg = true
      if (msgModel && msgModel !== model) { model = msgModel; emit({ kind: 'model', model: msgModel }, at) }
      if (!openTurn) { emit({ kind: 'turn_started' }, at); openTurn = true }
    }

    for (const pd of parts) {
      const pType = str(pd['type'])
      if ((pType === 'reasoning' || pType === 'thinking') && typeof (pd['text'] ?? pd['reasoning']) === 'string') {
        const rText = String(pd['text'] ?? pd['reasoning']).trim()
        if (rText) {
          ensureTurn()
          emit({ kind: 'reasoning', content: { kind: 'text', text: rText } }, at)
        }
      } else if (pType === 'text' && typeof pd['text'] === 'string' && pd['text'].trim()) {
        ensureTurn()
        emit({ kind: 'text_delta', text: pd['text'] }, at)
      } else if (pType === 'tool' || pType === 'tool-invocation' || pType === 'tool_use') {
        const inv = isObj(pd['toolInvocation']) ? pd['toolInvocation'] : undefined
        const stateObj = isObj(pd['state']) ? pd['state'] : undefined
        const callId = str(pd['callID']) ?? str(pd['callId']) ?? str(inv?.['toolCallId']) ?? str(pd['id']) ?? `oc-${seq}`
        const toolName = str(pd['tool']) ?? str(inv?.['toolName']) ?? str(pd['name']) ?? 'tool'
        const inputObj = stateObj?.['input'] ?? inv?.['args'] ?? pd['input']
        const canon = canonicalizeToolStart(toolName, inputObj)
        const inputStr = inputObj !== undefined && inputObj !== null
          ? (typeof inputObj === 'string' ? inputObj : JSON.stringify(inputObj))
          : undefined
        ensureTurn()
        emit({
          kind: 'tool_call_started',
          callId,
          tool: toolName,
          toolKind: canon.toolKind,
          ...(str(stateObj?.['title']) || canon.title ? { title: str(stateObj?.['title']) ?? canon.title } : {}),
          ...(inputStr ? { input: boundText(inputStr, 32_768).text } : {}),
          ...(canon.locations && canon.locations.length > 0 ? { locations: canon.locations } : {}),
        }, at)
        const stName = str(stateObj?.['status']) ?? str(inv?.['state'])
        const hasOutcome = stName === 'completed' || stName === 'error' || stName === 'result' || stateObj?.['output'] !== undefined || stateObj?.['error'] !== undefined || inv?.['result'] !== undefined
        if (hasOutcome) {
          const isFailed = stName === 'error' || stateObj?.['error'] !== undefined
          const rawOutVal = isFailed
            ? (stateObj?.['error'] ?? inv?.['result'])
            : (stateObj?.['output'] ?? inv?.['result'])
          const rawOut = typeof rawOutVal === 'string'
            ? rawOutVal
            : rawOutVal !== undefined && rawOutVal !== null
              ? JSON.stringify(rawOutVal)
              : ''
          const bounded = rawOut ? boundText(rawOut, DEFAULT_TOOL_OUTPUT_MAX_BYTES, { mode: 'head-tail' }).text : ''
          const diffs = !isFailed ? deriveDiffs(toolName, inputObj) : []
          emit({
            kind: 'tool_call_ended',
            callId,
            result: isFailed ? 'failed' : 'ok',
            ...(bounded ? { content: [{ type: 'text', text: bounded }] } : {}),
            ...(diffs.length > 0 ? { diff: diffs } : {}),
          }, at)
        }
      }
    }
  }

  // 1. Try SQLite (`opencode.db` / `kilo.db`) first if present
  const DbCtor = getSyncSqlite()
  for (const dbName of ['opencode.db', 'kilo.db']) {
    const dbPath = join(shareDir, dbName)
    if (!DbCtor || !existsSync(dbPath)) continue
    let db: SyncSqliteDb | undefined
    try {
      db = new DbCtor(dbPath, { readOnly: true })
      db.exec('PRAGMA busy_timeout = 3000')
      for (const sessTable of ['session_v2', 'session']) {
        if (!sqliteHasTable(db, sessTable)) continue
        const sCols = sqliteColumns(db, sessTable)
        if (!sCols.has('id')) continue
        const sRow = db.prepare(`SELECT * FROM ${sessTable} WHERE id = ?`).get(engineRef)
        if (!sRow) continue
        title ??= str(sRow['title'])
        cwd ??= str(sRow['directory'])
        createdAt ??= parseTimestampMs(sRow['time_created'])
        lastAt ??= parseTimestampMs(sRow['time_updated'])
      }
      if (sqliteHasTable(db, 'message') && sqliteHasTable(db, 'part')) {
        const msgRows = db.prepare(`SELECT id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created ASC`).all(engineRef)
        if (msgRows.length > 0) {
          const partStmt = db.prepare(`SELECT data FROM part WHERE message_id = ? ORDER BY time_created ASC`)
          for (const mr of msgRows) {
            const msgId = str(mr['id'])
            if (!msgId) continue
            const at = parseTimestampMs(mr['time_created'])
            let mData: Record<string, unknown> = {}
            try { const p = JSON.parse(String(mr['data'] ?? '{}')); if (isObj(p)) mData = p } catch { /* ignore */ }
            const role = str(mData['role'])
            const msgModel = str(mData['modelID']) ?? str(mData['model'])
            const pRows = partStmt.all(msgId)
            const parts: Record<string, unknown>[] = []
            for (const pr of pRows) {
              try {
                const pd = JSON.parse(String(pr['data'] ?? '{}'))
                if (isObj(pd)) parts.push(pd)
              } catch { /* ignore */ }
            }
            emitOpenCodeMessage(role, msgModel, parts, at)
          }
          if (openTurn) emit({ kind: 'turn_ended', outcome: { kind: 'completed' } }, lastAt)
          const finalized = finalizeImportedEvents(events, { sessionId: opts.sessionId, streamId, fallbackAt: lastAt })
          const normCwd = normalizeImportedCwd(cwd)
          return {
            ...(title ? { title } : {}),
            ...(normCwd ? { cwd: normCwd } : {}),
            ...(model ? { model } : {}),
            ...(createdAt !== undefined ? { createdAt } : {}),
            ...(lastAt !== undefined ? { lastAt } : {}),
            ...paginateDrafts(finalized, opts, false),
          }
        }
      }
    } catch { /* fall back to JSON store */ } finally {
      try { db?.close() } catch { /* ignore */ }
    }
  }

  // 2. Try v1 JSON session metadata (`storage/session/*/<engineRef>.json`) + message/part directories
  const sessRoot = join(shareDir, 'storage', 'session')
  if (existsSync(sessRoot) && (!title || !cwd)) {
    const readSessMeta = (filePath: string): boolean => {
      if (!existsSync(filePath)) return false
      try {
        const raw = JSON.parse(readFileSync(filePath, 'utf8')) as unknown
        if (!isObj(raw)) return false
        title ??= str(raw['title'])
        cwd ??= str(raw['directory']) ?? str(raw['cwd'])
        const tm = isObj(raw['time']) ? raw['time'] : undefined
        createdAt ??= parseTimestampMs(tm?.['created'] ?? raw['createdAt'])
        lastAt ??= parseTimestampMs(tm?.['updated'] ?? raw['updatedAt'])
        return true
      } catch {
        return false
      }
    }
    if (!readSessMeta(join(sessRoot, `${engineRef}.json`))) {
      let dirs: Dirent[] = []
      try { dirs = readdirSync(sessRoot, { withFileTypes: true }) } catch { dirs = [] }
      for (const d of dirs) {
        if (d.isDirectory() && readSessMeta(join(sessRoot, d.name, `${engineRef}.json`))) break
      }
    }
  }

  const msgDir = join(shareDir, 'storage', 'message', engineRef)
  if (!existsSync(msgDir)) return undefined
  let msgFiles: string[]
  try { msgFiles = readdirSync(msgDir).filter((f) => f.endsWith('.json')) } catch { return undefined }
  const msgs: Array<{ id: string; role?: string; createdAt?: number; model?: string }> = []
  for (const f of msgFiles) {
    try {
      const raw = JSON.parse(readFileSync(join(msgDir, f), 'utf8')) as unknown
      if (!isObj(raw)) continue
      const id = str(raw['id']) ?? basename(f, '.json')
      const time = isObj(raw['time']) ? raw['time'] : undefined
      msgs.push({
        id,
        role: str(raw['role']),
        createdAt: parseTimestampMs(time?.['created'] ?? raw['createdAt']),
        model: str(raw['modelID']) ?? str(raw['model']),
      })
    } catch { /* ignore */ }
  }
  msgs.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
  for (const m of msgs) {
    const partDir = join(shareDir, 'storage', 'part', m.id)
    const parts: Record<string, unknown>[] = []
    if (existsSync(partDir)) {
      let partFiles: string[] = []
      try { partFiles = readdirSync(partDir).filter((f) => f.endsWith('.json')).sort() } catch { /* ignore */ }
      for (const pf of partFiles) {
        try {
          const pd = JSON.parse(readFileSync(join(partDir, pf), 'utf8')) as unknown
          if (isObj(pd)) parts.push(pd)
        } catch { /* ignore */ }
      }
    }
    if (parts.length === 0) continue
    if (m.createdAt !== undefined) {
      createdAt = createdAt === undefined ? m.createdAt : Math.min(createdAt, m.createdAt)
      lastAt = lastAt === undefined ? m.createdAt : Math.max(lastAt, m.createdAt)
    }
    emitOpenCodeMessage(m.role, m.model, parts, m.createdAt)
  }
  if (events.length === 0) return undefined
  if (openTurn) emit({ kind: 'turn_ended', outcome: { kind: 'completed' } }, lastAt)
  const finalized = finalizeImportedEvents(events, { sessionId: opts.sessionId, streamId, fallbackAt: lastAt })
  const normCwd = normalizeImportedCwd(cwd)
  return {
    ...(title ? { title } : {}),
    ...(normCwd ? { cwd: normCwd } : {}),
    ...(model ? { model } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(lastAt !== undefined ? { lastAt } : {}),
    ...paginateDrafts(finalized, opts, false),
  }
}

function scanAntigravityAppDataStore(
  storeDir: string,
  sourceStore: string,
  sourceLabel: string,
  maxItems: number,
): DiscoveredSession[] {
  if (!existsSync(storeDir)) return []
  const byId = new Map<string, DiscoveredSession>()
  const subagentIds = new Set<string>()
  const convDir = join(storeDir, 'conversations')
  const brainDir = join(storeDir, 'brain')

  const hasLocalData = (id: string): { hasDb: boolean; transcriptFile?: string } => {
    const hasDb = existsSync(join(convDir, `${id}.db`)) || existsSync(join(convDir, `${id}.pb`))
    for (const name of ['transcript_full.jsonl', 'transcript.jsonl']) {
      const tf = join(brainDir, id, '.system_generated', 'logs', name)
      if (existsSync(tf)) return { hasDb, transcriptFile: tf }
    }
    return { hasDb }
  }

  // 1. Read-only query on `conversation_summaries.db`
  const dbPath = join(storeDir, 'conversation_summaries.db')
  const DbCtor = existsSync(dbPath) ? getSyncSqlite() : null
  if (DbCtor && existsSync(dbPath)) {
    let db: SyncSqliteDb | undefined
    try {
      db = new DbCtor(dbPath, { readOnly: true })
      db.exec('PRAGMA busy_timeout = 3000')
      if (sqliteHasTable(db, 'conversation_summaries')) {
        const cols = sqliteColumns(db, 'conversation_summaries')
        if (cols.has('conversation_id')) {
          // Record known subagent conversation IDs so the brain/ supplement never surfaces internal subagents.
          const subConds: string[] = []
          if (cols.has('parent_conversation_id')) subConds.push(`COALESCE(parent_conversation_id, '') != ''`)
          if (cols.has('nesting_depth')) subConds.push(`COALESCE(nesting_depth, 0) > 0`)
          if (subConds.length > 0) {
            try {
              const subRows = db.prepare(`SELECT conversation_id FROM conversation_summaries WHERE ${subConds.join(' OR ')}`).all()
              for (const sr of subRows) {
                const sid = str(sr['conversation_id'])
                if (sid) subagentIds.add(sid)
              }
            } catch { /* ignore */ }
          }
          const sel = [
            'conversation_id', 'title', 'preview', 'step_count', 'last_modified_time',
            'workspace_uris', 'parent_conversation_id', 'nesting_depth', 'last_user_input_time',
            'created_time', 'created_at', 'start_time',
            'status', 'not_fully_idle', 'killed',
          ].filter((c) => cols.has(c))
          const wheres: string[] = []
          if (cols.has('parent_conversation_id')) wheres.push(`COALESCE(parent_conversation_id, '') = ''`)
          if (cols.has('nesting_depth')) wheres.push(`COALESCE(nesting_depth, 0) = 0`)
          if (cols.has('step_count')) wheres.push(`COALESCE(step_count, 0) > 0`)
          const whereSql = wheres.length > 0 ? `WHERE ${wheres.join(' AND ')}` : ''
          const orderCol = cols.has('last_modified_time') ? 'last_modified_time' : 'rowid'
          const rows = db.prepare(`SELECT ${sel.join(', ')} FROM conversation_summaries ${whereSql} ORDER BY ${orderCol} DESC LIMIT ?`).all(maxItems * 2)
          const now = Date.now()
          for (const r of rows) {
            const id = str(r['conversation_id'])
            if (!id) continue
            const local = hasLocalData(id)
            // Only emit sessions whose actual conversation DB or transcript lives in this app-data-dir
            // (prevents antigravity-cli synced summary index from duplicating Desktop-only sessions).
            if (!local.hasDb && !local.transcriptFile) continue
            const rawTitle = str(r['title']) ?? str(r['preview']) ?? '(untitled)'
            const cwd = parseWorkspaceUris(r['workspace_uris'])
            const dbCreatedAt = parseTimestampMs(r['created_time']) ?? parseTimestampMs(r['created_at']) ?? parseTimestampMs(r['start_time'])
            const dbLastAt = parseTimestampMs(r['last_modified_time']) ?? parseTimestampMs(r['last_user_input_time'])
            const tfMtime = local.transcriptFile ? safeStatMtimeMs(local.transcriptFile) : undefined
            const killed = r['killed'] === true || r['killed'] === 1 || r['killed'] === '1'
            let externalState = resolveAntigravityDbState({
              status: typeof r['status'] === 'string' ? r['status'] : undefined,
              notFullyIdle: r['not_fully_idle'],
              killed: r['killed'],
              dbLastAt,
              transcriptAt: tfMtime,
              now,
            })
            let probedLastAt: number | undefined
            // When a transcript file was modified recently (within 5 min), probe its tail so lagging
            // `conversation_summaries.db` rows never hide open background tasks or a newly-started Turn 2.
            if (
              !killed
              && externalState !== 'running'
              && externalState !== 'waiting_user'
              && local.transcriptFile
              && tfMtime !== undefined
              && now - tfMtime <= TRANSCRIPT_RUNNING_RECENCY_MS
            ) {
              const probed = probeAntigravityTranscriptWorking(local.transcriptFile)
              probedLastAt = probed.lastAt
              const newTurnAfterDb = probed.lastUserAt !== undefined
                && (dbLastAt === undefined || probed.lastUserAt > dbLastAt + 1_000)
              if (
                newTurnAfterDb
                && probed.working
                && isFreshExternalActivity(now, TRANSCRIPT_RUNNING_RECENCY_MS, tfMtime, probed.lastAt)
              ) {
                externalState = 'running'
              }
            }
            const lastAt = Math.max(
              dbLastAt ?? 0,
              tfMtime !== undefined ? Math.round(tfMtime) : 0,
              probedLastAt ?? 0,
            ) || undefined
            byId.set(id, {
              engine: 'antigravity',
              engineRef: id,
              ...(cwd ? { cwd } : {}),
              title: clip(rawTitle.replace(/\s+/g, ' ').trim(), 200),
              ...(dbCreatedAt !== undefined ? { createdAt: dbCreatedAt } : {}),
              ...(lastAt !== undefined ? { lastAt } : {}),
              ...(externalState !== undefined ? { externalState } : {}),
              startedBy: 'device',
              file: local.transcriptFile ?? join(convDir, `${id}.db`),
              recent: [],
              skippedLines: 0,
              format: 'antigravity-sqlite',
              sourceStore,
              sourceLabel,
              canImportHistory: true,
            })
          }
        }
      }
    } catch { /* fallback to brain/ scan below */ } finally {
      try { db?.close() } catch { /* ignore */ }
    }
  }

  // 2. Always supplement from `brain/<id>/.system_generated/logs/transcript*.jsonl` (sorted newest-first)
  //    so sessions not yet indexed in `conversation_summaries.db` are never missed, while excluding known subagents.
  if (existsSync(brainDir)) {
    let entries: Dirent[] = []
    try { entries = readdirSync(brainDir, { withFileTypes: true }) } catch { entries = [] }
    const candidates: Array<{ id: string; tf: string; mtimeMs: number }> = []
    for (const e of entries) {
      if (!e.isDirectory()) continue
      const id = e.name
      if (byId.has(id) || subagentIds.has(id)) continue
      const logsDir = join(brainDir, id, '.system_generated', 'logs')
      const tf = existsSync(join(logsDir, 'transcript_full.jsonl'))
        ? join(logsDir, 'transcript_full.jsonl')
        : existsSync(join(logsDir, 'transcript.jsonl'))
          ? join(logsDir, 'transcript.jsonl')
          : undefined
      if (!tf) continue
      const mtimeMs = safeStatMtimeMs(tf)
      if (mtimeMs === undefined) continue
      candidates.push({ id, tf, mtimeMs })
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
    const remainingBudget = Math.max(0, maxItems * 2 - byId.size)
    for (const { id, tf, mtimeMs } of candidates.slice(0, remainingBudget)) {
      try {
        const w = readJsonlWindow(tf, 32_768, 8_192)
        let firstUser: string | undefined
        let cwd: string | undefined
        let parsedCreatedAt: number | undefined
        let parsedLastAt: number | undefined
        let transcriptWorking = false
        for (const rec of w.head) {
          if (!isObj(rec)) continue
          if (!cwd || isRootLikeCwd(cwd)) {
            const c = normalizeImportedCwd(rec['cwd'] ?? rec['workspace'])
              ?? (typeof rec['content'] === 'string' ? extractCwdFromAntigravityText(rec['content']) : undefined)
            if (c && !isRootLikeCwd(c)) cwd = c
          }
          const src = str(rec['source'])
          const typ = str(rec['type'])
          const at = parseTimestampMs(rec['created_at'])
          if (at !== undefined) {
            parsedCreatedAt = parsedCreatedAt === undefined ? at : Math.min(parsedCreatedAt, at)
            parsedLastAt = Math.max(parsedLastAt ?? 0, at)
          }
          if (!firstUser && (src === 'USER_EXPLICIT' || src === 'USER') && (typ === 'USER_INPUT' || typ === 'REQUEST')) {
            const text = extractAntigravityUserRequest(str(rec['content']) ?? '')
            if (text) firstUser = text
          }
        }
        const probed = probeAntigravityTranscriptWorking(tf)
        if (probed.lastAt !== undefined) parsedLastAt = Math.max(parsedLastAt ?? 0, probed.lastAt)
        transcriptWorking = probed.working
        if (!firstUser) continue
        const lastAt = Math.max(parsedLastAt ?? 0, Math.round(mtimeMs)) || Math.round(mtimeMs)
        const externalState: ExternalRunState = transcriptWorking
          && isFreshExternalActivity(Date.now(), TRANSCRIPT_RUNNING_RECENCY_MS, mtimeMs, parsedLastAt)
          ? 'running'
          : 'idle'
        byId.set(id, {
          engine: 'antigravity',
          engineRef: id,
          ...(cwd ? { cwd } : {}),
          title: clip(firstUser.replace(/\s+/g, ' ').trim(), 200),
          ...(parsedCreatedAt !== undefined ? { createdAt: parsedCreatedAt } : {}),
          lastAt,
          externalState,
          startedBy: 'device',
          file: tf,
          recent: [],
          skippedLines: 0,
          format: 'antigravity-jsonl',
          sourceStore,
          sourceLabel,
          canImportHistory: true,
        })
      } catch { /* skip unreadable */ }
    }
  }

  return [...byId.values()]
    .sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0))
    .slice(0, maxItems)
}

function scanOpenCodeLikeStore(opts: {
  shareDir: string
  engines: readonly string[]
  sourceStore: string
  sourceLabel: string
  dbFiles?: readonly string[]
  maxPerAgent: number
}): DiscoveredSession[] {
  if (!existsSync(opts.shareDir)) return []
  const byId = new Map<string, Omit<DiscoveredSession, 'engine'>>()

  // 1. SQLite store (`opencode.db`, `kilo.db` — supports both OpenCode v1 `session` and v2 `session_v2`)
  const DbCtor = getSyncSqlite()
  for (const dbName of opts.dbFiles ?? []) {
    const dbPath = join(opts.shareDir, dbName)
    if (!DbCtor || !existsSync(dbPath)) continue
    let db: SyncSqliteDb | undefined
    try {
      db = new DbCtor(dbPath, { readOnly: true })
      db.exec('PRAGMA busy_timeout = 3000')
      for (const table of ['session_v2', 'session']) {
        if (!sqliteHasTable(db, table)) continue
        const cols = sqliteColumns(db, table)
        if (!cols.has('id')) continue
        const sel = ['id', 'title', 'directory', 'time_created', 'time_updated'].filter((c) => cols.has(c))
        const wheres: string[] = []
        if (cols.has('parent_id')) wheres.push('parent_id IS NULL')
        if (cols.has('time_archived')) wheres.push('time_archived IS NULL')
        const whereSql = wheres.length > 0 ? `WHERE ${wheres.join(' AND ')}` : ''
        const orderCol = cols.has('time_updated') ? 'time_updated' : cols.has('time_created') ? 'time_created' : 'rowid'
        const rows = db.prepare(`SELECT ${sel.join(', ')} FROM ${table} ${whereSql} ORDER BY ${orderCol} DESC LIMIT ?`).all(opts.maxPerAgent)
        for (const r of rows) {
          const id = str(r['id'])
          if (!id || byId.has(id)) continue
          const createdAt = parseTimestampMs(r['time_created'])
          const lastAt = parseTimestampMs(r['time_updated']) ?? createdAt
          const cwd = str(r['directory'])
          const title = clip((str(r['title']) ?? '(untitled)').replace(/\s+/g, ' ').trim(), 200)
          byId.set(id, {
            engineRef: id,
            ...(cwd ? { cwd } : {}),
            title,
            ...(createdAt !== undefined ? { createdAt } : {}),
            ...(lastAt !== undefined ? { lastAt } : {}),
            startedBy: 'device',
            file: dbPath,
            recent: [],
            skippedLines: 0,
            format: 'opencode-sqlite',
            sourceStore: opts.sourceStore,
            sourceLabel: opts.sourceLabel,
            canImportHistory: true,
          })
        }
      }
    } catch { /* fall through to JSON */ } finally {
      try { db?.close() } catch { /* ignore */ }
    }
  }

  // 2. JSON session store (`storage/session/<project>/<ses_...>.json`) — sorted newest-first before capping
  const sessRoot = join(opts.shareDir, 'storage', 'session')
  if (existsSync(sessRoot)) {
    const candidates: Array<{ full: string; mtimeMs: number }> = []
    const walk = (dir: string, depth: number): void => {
      if (depth > 3 || candidates.length >= 5_000) return
      let entries
      try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
      for (const e of entries) {
        const full = join(dir, e.name)
        if (e.isDirectory()) walk(full, depth + 1)
        else if (e.isFile() && e.name.endsWith('.json')) {
          const mtimeMs = safeStatMtimeMs(full)
          if (mtimeMs !== undefined) candidates.push({ full, mtimeMs })
        }
      }
    }
    walk(sessRoot, 0)
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
    for (const { full, mtimeMs } of candidates) {
      if (byId.size >= opts.maxPerAgent * 2) break
      try {
        const row = memoStoreFile(`opencode-json\u0000${opts.sourceStore}\u0000${opts.sourceLabel}`, full, (): Omit<DiscoveredSession, 'engine'> | null => {
          const raw = JSON.parse(readFileSync(full, 'utf8')) as Record<string, unknown>
          if (raw['parentID'] || raw['parent_id']) return null
          const id = str(raw['id']) ?? basename(full, '.json')
          const time = isObj(raw['time']) ? raw['time'] : undefined
          const createdAt = toMs(time?.['created'] ?? raw['createdAt'])
          const lastAt = toMs(time?.['updated'] ?? raw['updatedAt']) ?? Math.round(mtimeMs)
          const title = clip((str(raw['title']) ?? '(untitled)').replace(/\s+/g, ' ').trim(), 200)
          const cwd = str(raw['directory']) ?? str(raw['cwd'])
          return {
            engineRef: id,
            ...(cwd ? { cwd } : {}),
            title,
            ...(createdAt !== undefined ? { createdAt } : {}),
            lastAt,
            startedBy: 'device',
            file: full,
            recent: [],
            skippedLines: 0,
            format: 'opencode-json',
            sourceStore: opts.sourceStore,
            sourceLabel: opts.sourceLabel,
            canImportHistory: true,
          }
        })
        if (!row || byId.has(row.engineRef)) continue
        byId.set(row.engineRef, copySession(row))
      } catch { /* skip corrupt entry */ }
    }
  }

  const sorted = [...byId.values()].sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0)).slice(0, opts.maxPerAgent)
  const out: DiscoveredSession[] = []
  for (const engine of opts.engines) {
    for (const s of sorted) out.push({ ...s, engine })
  }
  return out
}

/**
 * Greedily decode a Cursor `~/.cursor/projects/<encoded-proj>` directory name back to a real filesystem path
 * (e.g. `Users-alice-my-app` -> `/Users/alice/my-app`), ignoring internal `.agent-data-*` or `empty-window` entries.
 */
export function decodeCursorProjectDir(encoded: string): string | undefined {
  if (!encoded || encoded.startsWith('.')) return undefined
  const parts = encoded.split('-').filter(Boolean)
  if (parts.length === 0) return undefined
  let cur = '/'
  let i = 0
  while (i < parts.length) {
    let matched: string | undefined
    let matchedEnd = i + 1
    const maxSpan = Math.min(parts.length, i + 8)
    for (let end = maxSpan; end > i; end--) {
      const seg = parts.slice(i, end).join('-')
      const cand = join(cur, seg)
      if (existsSync(cand)) {
        matched = cand
        matchedEnd = end
        break
      }
      if (end > i + 1) {
        const underCand = join(cur, parts.slice(i, end).join('_'))
        if (existsSync(underCand)) {
          matched = underCand
          matchedEnd = end
          break
        }
      }
    }
    if (!matched) break
    cur = matched
    i = matchedEnd
  }
  if (i === parts.length && cur !== '/') return cur
  if (i >= 2 && cur !== '/') return join(cur, parts.slice(i).join('-'))
  return undefined
}

export function inferCursorCwdFromPath(filePath: string): string | undefined {
  const segs = filePath.split(/[/\\]/)
  const idx = segs.lastIndexOf('agent-transcripts')
  if (idx <= 0) return undefined
  return decodeCursorProjectDir(segs[idx - 1]!)
}

function isCursorSubagentOrCompactionPath(fullPath: string): boolean {
  const norm = fullPath.replace(/\\/g, '/')
  return norm.includes('/subagents/') || norm.includes('/compaction/')
}

function probeClaudeLikeWindow(file: string): {
  sessionId?: string
  cwd?: string
  title?: string
  firstUser?: string
  createdAt?: number
  lastAt?: number
  sidechain: boolean
  skipped: number
} {
  const w = readJsonlWindow(file, 32_768, 16_384)
  let sessionId: string | undefined
  let cwd: string | undefined
  let title: string | undefined
  let firstUser: string | undefined
  let createdAt: number | undefined
  let lastAt: number | undefined
  let sidechain = false
  const inspect = (rec: unknown, isHead: boolean): void => {
    if (!isObj(rec)) return
    if (rec['isSidechain'] === true) sidechain = true
    if (rec['isMeta'] === true || rec['isSynthetic'] === true || rec['isCompactSummary'] === true) return
    sessionId ??= str(rec['sessionId']) ?? str(rec['session_id'])
    cwd ??= str(rec['cwd'])
    const at = toMs(rec['timestamp'])
    if (at !== undefined) {
      lastAt = Math.max(lastAt ?? 0, at)
      if (isHead) createdAt = createdAt === undefined ? at : Math.min(createdAt, at)
    }
    const type = str(rec['type'])
    if (type === 'summary' && str(rec['summary'])) title ??= str(rec['summary'])
    if (type === 'custom-title' || type === 'ai-title') {
      title = str(rec['customTitle']) ?? str(rec['title']) ?? str(rec['aiTitle']) ?? title
    }
    if (type === 'user' && !firstUser) {
      const m = isObj(rec['message']) ? rec['message'] : rec
      const txt = textOfContent(m['content'] ?? rec['content']).trim()
      if (txt && !CLAUDE_SYSTEM_PREFIXES.some((p) => txt.startsWith(p)) && !txt.startsWith('<bash-input>')) {
        firstUser = txt
      }
    }
  }
  for (const r of w.head) inspect(r, true)
  for (const r of w.tail) inspect(r, false)
  return {
    ...(sessionId ? { sessionId } : {}),
    ...(cwd ? { cwd } : {}),
    ...(title ? { title } : {}),
    ...(firstUser ? { firstUser } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(lastAt !== undefined ? { lastAt } : {}),
    sidechain,
    skipped: w.skipped,
  }
}

function scanSimpleJsonlFiles(opts: {
  engine: string
  files: readonly string[]
  sourceStore: string
  sourceLabel: string
  maxPerAgent: number
}): DiscoveredSession[] {
  const withStat = opts.files
    .map((file) => {
      try { return { file, mtimeMs: statSync(file).mtimeMs } } catch { return undefined }
    })
    .filter((x): x is { file: string; mtimeMs: number } => x !== undefined)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, opts.maxPerAgent)

  const out: DiscoveredSession[] = []
  const scope = `simple-jsonl\u0000${opts.engine}\u0000${opts.sourceStore}\u0000${opts.sourceLabel}`
  for (const { file, mtimeMs } of withStat) {
    try {
      out.push(copySession(memoStoreFile(scope, file, () => probeSimpleJsonlFile(opts, file, mtimeMs))))
    } catch { /* skip unreadable */ }
  }
  return out
}

function probeSimpleJsonlFile(
  opts: { engine: string; sourceStore: string; sourceLabel: string },
  file: string,
  mtimeMs: number,
): DiscoveredSession {
  const w = readJsonlWindow(file, 32_768, 8_192)
  let id: string | undefined
  let cwd: string | undefined
  let title: string | undefined
  let firstUser: string | undefined
  let createdAt: number | undefined
  let lastAt: number | undefined
  for (const rec of [...w.head, ...w.tail]) {
    if (!isObj(rec)) continue
    const recType = str(rec['type'])
    const dataObj = isObj(rec['data']) ? rec['data'] : undefined
    const ctxObj = dataObj && isObj(dataObj['context']) ? dataObj['context'] : undefined
    id ??= str(rec['sessionId']) ?? str(rec['session_id']) ?? (recType === 'session.start' ? str(dataObj?.['sessionId']) : undefined) ?? str(rec['id'])
    cwd ??= str(rec['cwd']) ?? str(rec['workingDirectory']) ?? str(rec['directory']) ?? str(dataObj?.['cwd']) ?? str(ctxObj?.['cwd'])
    const at = parseTimestampMs(rec['timestamp'] ?? rec['createdAt'] ?? rec['created_at'])
    if (at !== undefined) {
      createdAt = createdAt === undefined ? at : Math.min(createdAt, at)
      lastAt = lastAt === undefined ? at : Math.max(lastAt, at)
    }
    if (recType === 'summary' && str(rec['summary'])) title ??= str(rec['summary'])
    if (str(rec['title'])) title ??= str(rec['title'])
    if (recType === 'user.message' && dataObj && !firstUser) {
      const text = textOfContent(dataObj['content'] ?? dataObj['transformedContent'] ?? dataObj['text']).trim()
      if (text && !CLAUDE_SYSTEM_PREFIXES.some((p) => text.startsWith(p))) firstUser = text
    }
    const msgObj = isObj(rec['message']) ? rec['message'] : dataObj ?? rec
    const role = str(msgObj['role']) ?? str(rec['role']) ?? (recType === 'user' ? 'user' : undefined)
    if (role === 'user' && !firstUser) {
      const text = textOfContent(msgObj['content'] ?? rec['content'] ?? msgObj['text'] ?? rec['text']).trim()
      if (text && !CLAUDE_SYSTEM_PREFIXES.some((p) => text.startsWith(p))) firstUser = text
    }
  }
  if (!cwd && opts.engine === 'cursor') {
    cwd = inferCursorCwdFromPath(file)
  }
  const fallbackId = basename(file, '.jsonl') === 'events'
    ? basename(dirname(file))
    : basename(file, '.jsonl')
  const engineRef = id ?? fallbackId
  return {
    engine: opts.engine,
    engineRef,
    ...(cwd ? { cwd } : {}),
    title: clip((title ?? firstUser ?? '(untitled)').replace(/\s+/g, ' ').trim(), 200),
    ...(createdAt !== undefined ? { createdAt } : {}),
    lastAt: lastAt ?? Math.round(mtimeMs),
    startedBy: 'device',
    file,
    recent: [],
    skippedLines: w.skipped,
    format: 'simple-jsonl',
    sourceStore: opts.sourceStore,
    sourceLabel: opts.sourceLabel,
    canImportHistory: true,
  }
}

/** Locate an on-disk transcript file for native ACP stores when ACP `session/load` is unavailable or fails. */
export function findNativeAcpTranscriptFile(
  homeDir: string,
  agentId: string,
  engineRef: string,
  sourceStore?: string,
): { file: string; kind: 'claude' | 'antigravity' | 'gemini' | 'opencode-dir' | 'simple-jsonl' } | undefined {
  if (!homeDir || !engineRef || engineRef.includes('\0')) return undefined
  if (agentId === 'antigravity') {
    const f = findAntigravityTranscriptFile(homeDir, engineRef, sourceStore)
    return f ? { file: f, kind: 'antigravity' } : undefined
  }
  if (agentId === 'codebuddy' || agentId === 'qwen-code' || agentId === 'qoder') {
    const dirName = agentId === 'codebuddy' ? '.codebuddy' : agentId === 'qwen-code' ? '.qwen' : '.qoder'
    const f = findClaudeTranscriptFile(join(homeDir, dirName), engineRef)
    return f ? { file: f, kind: 'claude' } : undefined
  }
  if (agentId === 'gemini') {
    const f = findGeminiTranscriptFile(homeDir, engineRef)
    return f ? { file: f, kind: 'gemini' } : undefined
  }
  if (agentId === 'opencode' || agentId === 'opencode2') {
    const d = join(homeDir, '.local', 'share', 'opencode')
    return existsSync(d) ? { file: d, kind: 'opencode-dir' } : undefined
  }
  if (agentId === 'kilo') {
    const d = join(homeDir, '.local', 'share', 'kilo')
    return existsSync(d) ? { file: d, kind: 'opencode-dir' } : undefined
  }
  if (agentId === 'mimo') {
    const d = join(homeDir, '.local', 'share', 'mimocode')
    return existsSync(d) ? { file: d, kind: 'opencode-dir' } : undefined
  }
  if (agentId === 'kimi') {
    for (const root of [join(homeDir, '.kimi-code', 'sessions'), join(homeDir, '.kimi', 'sessions')]) {
      if (!existsSync(root)) continue
      for (const fn of ['context.jsonl', 'wire.jsonl']) {
        const direct = join(root, engineRef, fn)
        if (existsSync(direct)) return { file: direct, kind: 'simple-jsonl' }
      }
      let dirs: Dirent[] = []
      try { dirs = readdirSync(root, { withFileTypes: true }) } catch { continue }
      for (const d of dirs) {
        if (!d.isDirectory()) continue
        const sdir = join(root, d.name)
        const statePath = join(sdir, 'state.json')
        let matches = d.name === engineRef
        if (!matches && existsSync(statePath)) {
          try {
            const raw = JSON.parse(readFileSync(statePath, 'utf8')) as unknown
            if (isObj(raw) && (str(raw['session_id']) === engineRef || str(raw['id']) === engineRef)) matches = true
          } catch { /* ignore */ }
        }
        if (matches) {
          for (const fn of ['context.jsonl', 'wire.jsonl']) {
            const cand = join(sdir, fn)
            if (existsSync(cand)) return { file: cand, kind: 'simple-jsonl' }
          }
        }
      }
    }
    return undefined
  }
  const simpleRoots: Record<string, { roots: string[]; maxDepth: number; excludeSubagents?: boolean }> = {
    cursor: { roots: [join(homeDir, '.cursor', 'projects')], maxDepth: 6, excludeSubagents: true },
    droid: { roots: [join(homeDir, '.factory', 'sessions'), join(homeDir, '.factory', 'projects')], maxDepth: 5 },
    copilot: { roots: [join(homeDir, '.copilot', 'session-state')], maxDepth: 5 },
    omp: { roots: [join(homeDir, '.omp', 'agent', 'sessions'), join(homeDir, '.pi', 'agent', 'sessions')], maxDepth: 5 },
  }
  const spec = simpleRoots[agentId]
  if (spec) {
    const target = `${engineRef}.jsonl`
    for (const root of spec.roots) {
      if (!existsSync(root)) continue
      const stack: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }]
      while (stack.length > 0) {
        const cur = stack.pop()!
        if (cur.depth > spec.maxDepth) continue
        let entries
        try { entries = readdirSync(cur.dir, { withFileTypes: true }) } catch { continue }
        for (const e of entries) {
          const full = join(cur.dir, e.name)
          if (e.isDirectory()) {
            if (spec.excludeSubagents && (e.name === 'subagents' || e.name === 'compaction')) continue
            stack.push({ dir: full, depth: cur.depth + 1 })
          } else if (e.isFile()) {
            if (spec.excludeSubagents && isCursorSubagentOrCompactionPath(full)) continue
            if (
              e.name === target
              || (e.name === 'events.jsonl' && basename(cur.dir) === engineRef)
              || (e.name.endsWith('.jsonl') && e.name.includes(engineRef))
            ) {
              return { file: full, kind: 'simple-jsonl' }
            }
          }
        }
      }
    }
  }
  return undefined
}

/**
 * Scan native on-disk session stores across all supported ACP agents (Antigravity Desktop & CLI, OpenCode/OpenCode 2,
 * Kilo, MiMo, CodeBuddy, Qwen Code, Qoder, Gemini CLI, Kimi CLI, Cursor, Droid, Copilot, Cline, Kiro, Devin, Grok,
 * Hermes, Goose, Oh My Pi). Strictly read-only and best-effort; never throws on missing or unreadable stores.
 */
export function scanNativeAcpStores(homeDir: string, opts: { maxPerAgent?: number } = {}): DiscoveredSession[] {
  const maxPerAgent = opts.maxPerAgent ?? 500
  const out: DiscoveredSession[] = []

  // 1. Antigravity Desktop (`~/.gemini/antigravity`) + Antigravity CLI (`~/.gemini/antigravity-cli`)
  out.push(
    ...scanAntigravityAppDataStore(
      join(homeDir, '.gemini', 'antigravity'),
      'antigravity-desktop',
      'Antigravity Desktop',
      maxPerAgent,
    ),
  )
  out.push(
    ...scanAntigravityAppDataStore(
      join(homeDir, '.gemini', 'antigravity-cli'),
      'antigravity-cli',
      'Antigravity CLI',
      maxPerAgent,
    ),
  )

  // 2. OpenCode / OpenCode 2 (`~/.local/share/opencode`), Kilo (`~/.local/share/kilo`), MiMo (`~/.local/share/mimocode`)
  out.push(
    ...scanOpenCodeLikeStore({
      shareDir: join(homeDir, '.local', 'share', 'opencode'),
      engines: ['opencode', 'opencode2'],
      sourceStore: 'opencode',
      sourceLabel: 'OpenCode',
      dbFiles: ['opencode.db'],
      maxPerAgent,
    }),
  )
  out.push(
    ...scanOpenCodeLikeStore({
      shareDir: join(homeDir, '.local', 'share', 'kilo'),
      engines: ['kilo'],
      sourceStore: 'kilo',
      sourceLabel: 'Kilo Code',
      dbFiles: ['kilo.db'],
      maxPerAgent,
    }),
  )
  out.push(
    ...scanOpenCodeLikeStore({
      shareDir: join(homeDir, '.local', 'share', 'mimocode'),
      engines: ['mimo'],
      sourceStore: 'mimo',
      sourceLabel: 'MiMo Code',
      maxPerAgent,
    }),
  )

  // 3. Claude-compatible JSONL stores: CodeBuddy (`~/.codebuddy/projects`), Qwen Code (`~/.qwen/projects`), Qoder (`~/.qoder/projects`)
  //    Sort all candidate files by mtime descending BEFORE slicing and parse only head/tail windows (fast + never drops recent sessions).
  const claudeCompatAgents: Array<{ engine: string; root: string; store: string; label: string }> = [
    { engine: 'codebuddy', root: join(homeDir, '.codebuddy'), store: 'codebuddy', label: 'CodeBuddy (~/.codebuddy)' },
    { engine: 'qwen-code', root: join(homeDir, '.qwen'), store: 'qwen-code', label: 'Qwen Code (~/.qwen)' },
    { engine: 'qoder', root: join(homeDir, '.qoder'), store: 'qoder', label: 'Qoder (~/.qoder)' },
  ]
  for (const entry of claudeCompatAgents) {
    const projects = join(entry.root, 'projects')
    if (!existsSync(projects)) continue
    let dirs
    try { dirs = readdirSync(projects, { withFileTypes: true }) } catch { continue }
    const candidates: Array<{ full: string; mtimeMs: number }> = []
    for (const proj of dirs) {
      if (!proj.isDirectory()) continue
      const pdir = join(projects, proj.name)
      let files
      try { files = readdirSync(pdir).filter((f) => f.endsWith('.jsonl') && !f.startsWith('agent-')) } catch { continue }
      for (const f of files) {
        const full = join(pdir, f)
        const mtimeMs = safeStatMtimeMs(full)
        if (mtimeMs !== undefined) candidates.push({ full, mtimeMs })
      }
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
    const found: DiscoveredSession[] = []
    for (const { full, mtimeMs } of candidates) {
      if (found.length >= maxPerAgent) break
      try {
        const meta = memoStoreFile('claude-like-window', full, () => probeClaudeLikeWindow(full))
        if (meta.sidechain) continue
        const id = meta.sessionId ?? basename(full, '.jsonl')
        found.push({
          engine: entry.engine,
          engineRef: id,
          ...(meta.cwd ? { cwd: meta.cwd } : {}),
          title: clip((meta.title ?? meta.firstUser ?? '(untitled)').replace(/\s+/g, ' ').trim(), 200),
          ...(meta.createdAt !== undefined ? { createdAt: meta.createdAt } : {}),
          lastAt: meta.lastAt ?? Math.round(mtimeMs),
          startedBy: 'device',
          file: full,
          recent: [],
          skippedLines: meta.skipped,
          format: 'claude-compat-jsonl',
          sourceStore: entry.store,
          sourceLabel: entry.label,
          canImportHistory: true,
        })
      } catch { /* skip unreadable */ }
    }
    out.push(...found.sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0)))
  }

  // 4. Gemini CLI (`~/.gemini/tmp/<projectHash>/chats/session-*.json`) — sorted newest-first before capping
  const geminiTmp = join(homeDir, '.gemini', 'tmp')
  if (existsSync(geminiTmp)) {
    let projDirs: Dirent[] = []
    try { projDirs = readdirSync(geminiTmp, { withFileTypes: true }) } catch { projDirs = [] }
    const candidates: Array<{ full: string; projCwd?: string; mtimeMs: number }> = []
    for (const proj of projDirs) {
      if (!proj.isDirectory()) continue
      const chatsDir = join(geminiTmp, proj.name, 'chats')
      if (!existsSync(chatsDir)) continue
      let projCwd: string | undefined
      try {
        const marker = join(geminiTmp, proj.name, '.project_root')
        if (existsSync(marker)) projCwd = readFileSync(marker, 'utf8').trim() || undefined
      } catch { /* ignore */ }
      let files
      try { files = readdirSync(chatsDir).filter((f) => f.startsWith('session-') && f.endsWith('.json')) } catch { continue }
      for (const f of files) {
        const full = join(chatsDir, f)
        const mtimeMs = safeStatMtimeMs(full)
        if (mtimeMs !== undefined) candidates.push({ full, ...(projCwd ? { projCwd } : {}), mtimeMs })
      }
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
    const found: DiscoveredSession[] = []
    for (const { full, projCwd, mtimeMs } of candidates.slice(0, maxPerAgent)) {
      try {
        const row = memoStoreFile(`gemini-json\u0000${projCwd ?? ''}`, full, (): DiscoveredSession | null => {
          const raw = JSON.parse(readFileSync(full, 'utf8')) as unknown
          if (!isObj(raw)) return null
          const id = str(raw['sessionId']) ?? basename(full, '.json')
          const msgs = Array.isArray(raw['messages']) ? raw['messages'] : []
          let firstUser: string | undefined
          for (const m of msgs) {
            if (isObj(m) && (m['type'] === 'user' || m['role'] === 'user')) {
              const t = typeof m['content'] === 'string' ? m['content'].trim() : textOfContent(m['content']).trim()
              if (t) { firstUser = t; break }
            }
          }
          const createdAt = parseTimestampMs(raw['startTime'])
          const lastAt = parseTimestampMs(raw['lastUpdated']) ?? Math.round(mtimeMs)
          return {
            engine: 'gemini',
            engineRef: id,
            ...(projCwd ? { cwd: projCwd } : {}),
            title: clip((str(raw['title']) ?? firstUser ?? '(untitled)').replace(/\s+/g, ' ').trim(), 200),
            ...(createdAt !== undefined ? { createdAt } : {}),
            lastAt,
            startedBy: 'device',
            file: full,
            recent: [],
            skippedLines: 0,
            format: 'gemini-json',
            sourceStore: 'gemini-cli',
            sourceLabel: 'Gemini CLI',
            canImportHistory: true,
          }
        })
        if (row) found.push(copySession(row))
      } catch { /* skip corrupt */ }
    }
    out.push(...found.sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0)))
  }

  // 5. Kimi CLI (`~/.kimi-code/sessions/*` & `~/.kimi/sessions/*`: `state.json`, `context.jsonl`, `wire.jsonl`)
  const kimiCandidates: Array<{ dir: string; dirName: string; stateFile?: string; jsonlFile?: string; mtimeMs: number }> = []
  for (const kimiRoot of [join(homeDir, '.kimi-code', 'sessions'), join(homeDir, '.kimi', 'sessions')]) {
    if (!existsSync(kimiRoot)) continue
    let dirs
    try { dirs = readdirSync(kimiRoot, { withFileTypes: true }) } catch { continue }
    for (const d of dirs) {
      if (!d.isDirectory()) continue
      const sdir = join(kimiRoot, d.name)
      const stateFile = existsSync(join(sdir, 'state.json')) ? join(sdir, 'state.json') : undefined
      const jsonlFile = existsSync(join(sdir, 'context.jsonl'))
        ? join(sdir, 'context.jsonl')
        : existsSync(join(sdir, 'wire.jsonl'))
          ? join(sdir, 'wire.jsonl')
          : undefined
      if (!stateFile && !jsonlFile) continue
      const mtimeMs = Math.max(
        stateFile ? (safeStatMtimeMs(stateFile) ?? 0) : 0,
        jsonlFile ? (safeStatMtimeMs(jsonlFile) ?? 0) : 0,
      )
      kimiCandidates.push({
        dir: sdir,
        dirName: d.name,
        ...(stateFile ? { stateFile } : {}),
        ...(jsonlFile ? { jsonlFile } : {}),
        mtimeMs,
      })
    }
  }
  kimiCandidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
  const kimiFound: DiscoveredSession[] = []
  const kimiSeen = new Set<string>()
  for (const cand of kimiCandidates) {
    if (kimiFound.length >= maxPerAgent) break
    try {
      let id = cand.dirName
      let cwd: string | undefined
      let title: string | undefined
      let createdAt: number | undefined
      let lastAt: number | undefined
      if (cand.stateFile) {
        const raw = JSON.parse(readFileSync(cand.stateFile, 'utf8')) as unknown
        if (isObj(raw)) {
          id = str(raw['session_id']) ?? str(raw['id']) ?? id
          cwd = str(raw['work_dir']) ?? str(raw['cwd']) ?? str(raw['directory'])
          title = str(raw['title']) ?? str(raw['name'])
          createdAt = parseTimestampMs(raw['created_at'] ?? raw['createdAt'])
          lastAt = parseTimestampMs(raw['updated_at'] ?? raw['updatedAt'])
        }
      }
      if ((!title || !cwd) && cand.jsonlFile) {
        const w = readJsonlWindow(cand.jsonlFile, 16_384, 4_096)
        for (const rec of w.head) {
          if (!isObj(rec)) continue
          cwd ??= str(rec['cwd']) ?? str(rec['work_dir']) ?? str(rec['directory'])
          const msgObj = isObj(rec['message']) ? rec['message'] : rec
          const role = str(msgObj['role']) ?? str(rec['role'])
          if (role === 'user' && !title) {
            const t = textOfContent(msgObj['content'] ?? rec['content'] ?? rec['text']).trim()
            if (t) title = t
          }
        }
      }
      if (kimiSeen.has(id)) continue
      kimiSeen.add(id)
      kimiFound.push({
        engine: 'kimi',
        engineRef: id,
        ...(cwd ? { cwd } : {}),
        title: clip((title ?? '(untitled)').replace(/\s+/g, ' ').trim(), 200),
        ...(createdAt !== undefined ? { createdAt } : {}),
        lastAt: lastAt ?? Math.round(cand.mtimeMs),
        startedBy: 'device',
        file: cand.jsonlFile ?? cand.stateFile ?? cand.dir,
        recent: [],
        skippedLines: 0,
        format: 'kimi-json',
        sourceStore: 'kimi',
        sourceLabel: 'Kimi CLI',
        canImportHistory: true,
      })
    } catch { /* skip */ }
  }
  if (kimiFound.length > 0) {
    out.push(...kimiFound.sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0)))
  }

  // 6. Role-based JSONL stores: Cursor, Factory Droid, GitHub Copilot, Oh My Pi (OMP)
  const collectJsonlFiles = (
    roots: readonly string[],
    optsCollect: { maxDepth?: number; predicate?: (fullPath: string) => boolean; skipDir?: (dirName: string) => boolean } = {},
  ): string[] => {
    const files: string[] = []
    const maxDepth = optsCollect.maxDepth ?? 5
    for (const root of roots) {
      if (!existsSync(root)) continue
      const stack: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }]
      while (stack.length > 0 && files.length < 5_000) {
        const cur = stack.pop()!
        if (cur.depth > maxDepth) continue
        let entries
        try { entries = readdirSync(cur.dir, { withFileTypes: true }) } catch { continue }
        for (const e of entries) {
          const full = join(cur.dir, e.name)
          if (e.isDirectory()) {
            if (optsCollect.skipDir?.(e.name)) continue
            stack.push({ dir: full, depth: cur.depth + 1 })
          } else if (e.isFile() && e.name.endsWith('.jsonl') && (!optsCollect.predicate || optsCollect.predicate(full))) {
            files.push(full)
          }
        }
      }
    }
    return files
  }

  const cursorFiles = collectJsonlFiles([join(homeDir, '.cursor', 'projects')], {
    maxDepth: 6,
    skipDir: (name) => name === 'subagents' || name === 'compaction' || name.startsWith('.agent-data-'),
    predicate: (p) => p.includes('agent-transcripts') && !isCursorSubagentOrCompactionPath(p),
  })
  if (cursorFiles.length > 0) {
    out.push(...scanSimpleJsonlFiles({ engine: 'cursor', files: cursorFiles, sourceStore: 'cursor', sourceLabel: 'Cursor Agent', maxPerAgent }))
  }
  // Cursor ACP persisted sessions (`~/.cursor/acp-sessions/<uuid>/{meta.json,store.db}`), loaded via ACP `session/load`.
  const cursorAcpRoot = join(homeDir, '.cursor', 'acp-sessions')
  if (existsSync(cursorAcpRoot)) {
    let dirs: Dirent[] = []
    try { dirs = readdirSync(cursorAcpRoot, { withFileTypes: true }) } catch { dirs = [] }
    const acpCandidates: Array<{ name: string; metaPath: string; dbPath: string; mtimeMs: number }> = []
    for (const d of dirs) {
      if (!d.isDirectory()) continue
      const metaPath = join(cursorAcpRoot, d.name, 'meta.json')
      const dbPath = join(cursorAcpRoot, d.name, 'store.db')
      if (!existsSync(metaPath) || !existsSync(dbPath)) continue
      const mtimeMs = safeStatMtimeMs(dbPath)
      if (mtimeMs !== undefined) acpCandidates.push({ name: d.name, metaPath, dbPath, mtimeMs })
    }
    acpCandidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
    const cursorAcpFound: DiscoveredSession[] = []
    for (const { name, metaPath, dbPath, mtimeMs } of acpCandidates.slice(0, maxPerAgent)) {
      try {
        const raw = JSON.parse(readFileSync(metaPath, 'utf8')) as unknown
        if (!isObj(raw)) continue
        const cwd = str(raw['cwd'])
        const title = clip((str(raw['title']) ?? '(untitled)').replace(/\s+/g, ' ').trim(), 200)
        cursorAcpFound.push({
          engine: 'cursor',
          engineRef: name,
          ...(cwd ? { cwd } : {}),
          title,
          lastAt: Math.round(mtimeMs),
          startedBy: 'device',
          file: dbPath,
          recent: [],
          skippedLines: 0,
          format: 'cursor-acp-sqlite',
          sourceStore: 'cursor-acp',
          sourceLabel: 'Cursor Agent',
          canImportHistory: true,
        })
      } catch { /* skip unreadable */ }
    }
    if (cursorAcpFound.length > 0) {
      out.push(...cursorAcpFound)
    }
  }
  const droidFiles = collectJsonlFiles([join(homeDir, '.factory', 'sessions'), join(homeDir, '.factory', 'projects')])
  if (droidFiles.length > 0) {
    out.push(...scanSimpleJsonlFiles({ engine: 'droid', files: droidFiles, sourceStore: 'droid', sourceLabel: 'Factory Droid', maxPerAgent }))
  }
  const copilotFiles = collectJsonlFiles([join(homeDir, '.copilot', 'session-state')])
  if (copilotFiles.length > 0) {
    out.push(...scanSimpleJsonlFiles({ engine: 'copilot', files: copilotFiles, sourceStore: 'copilot', sourceLabel: 'GitHub Copilot CLI', maxPerAgent }))
  }
  const ompFiles = collectJsonlFiles([join(homeDir, '.omp', 'agent', 'sessions'), join(homeDir, '.pi', 'agent', 'sessions')])
  if (ompFiles.length > 0) {
    out.push(...scanSimpleJsonlFiles({ engine: 'omp', files: ompFiles, sourceStore: 'omp', sourceLabel: 'Oh My Pi', maxPerAgent }))
  }

  // 7. JSON metadata stores: Cline, Kiro, Grok, Devin — sorted newest-first before capping
  const scanJsonMetaStore = (spec: {
    engine: string
    roots: readonly string[]
    sourceStore: string
    sourceLabel: string
    fileFilter?: (name: string) => boolean
  }): void => {
    const candidates: Array<{ full: string; mtimeMs: number }> = []
    for (const root of spec.roots) {
      if (!existsSync(root)) continue
      const stack: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }]
      while (stack.length > 0 && candidates.length < 5_000) {
        const cur = stack.pop()!
        if (cur.depth > 3) continue
        let entries
        try { entries = readdirSync(cur.dir, { withFileTypes: true }) } catch { continue }
        for (const e of entries) {
          const full = join(cur.dir, e.name)
          if (e.isDirectory()) stack.push({ dir: full, depth: cur.depth + 1 })
          else if (e.isFile() && e.name.endsWith('.json') && (!spec.fileFilter || spec.fileFilter(e.name))) {
            const mtimeMs = safeStatMtimeMs(full)
            if (mtimeMs !== undefined) candidates.push({ full, mtimeMs })
          }
        }
      }
    }
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs)
    const found: DiscoveredSession[] = []
    for (const { full, mtimeMs } of candidates.slice(0, maxPerAgent)) {
      try {
        const row = memoStoreFile(`json-meta\u0000${spec.engine}\u0000${spec.sourceStore}\u0000${spec.sourceLabel}`, full, (): DiscoveredSession | null => {
          const raw = JSON.parse(readFileSync(full, 'utf8')) as unknown
          if (!isObj(raw)) return null
          const id = str(raw['session_id']) ?? str(raw['sessionId']) ?? str(raw['id']) ?? basename(full, '.json')
          const cwd = str(raw['cwd']) ?? str(raw['working_directory']) ?? str(raw['workspace']) ?? str(raw['directory'])
          const title = clip(
            (str(raw['title']) ?? str(raw['name']) ?? str(raw['summary']) ?? str(raw['first_prompt']) ?? '(untitled)').replace(/\s+/g, ' ').trim(),
            200,
          )
          const createdAt = parseTimestampMs(raw['created_at'] ?? raw['createdAt'] ?? raw['timestamp'])
          const lastAt = parseTimestampMs(raw['updated_at'] ?? raw['updatedAt'] ?? raw['last_modified']) ?? Math.round(mtimeMs)
          return {
            engine: spec.engine,
            engineRef: id,
            ...(cwd ? { cwd } : {}),
            title,
            ...(createdAt !== undefined ? { createdAt } : {}),
            lastAt,
            startedBy: 'device',
            file: full,
            recent: [],
            skippedLines: 0,
            format: `${spec.engine}-json`,
            sourceStore: spec.sourceStore,
            sourceLabel: spec.sourceLabel,
            canImportHistory: true,
          }
        })
        if (row) found.push(copySession(row))
      } catch { /* skip corrupt */ }
    }
    if (found.length > 0) {
      out.push(...found.sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0)))
    }
  }

  scanJsonMetaStore({
    engine: 'cline',
    roots: [join(homeDir, '.cline', 'data', 'sessions')],
    sourceStore: 'cline',
    sourceLabel: 'Cline',
  })
  scanJsonMetaStore({
    engine: 'kiro',
    roots: [join(homeDir, '.kiro', 'sessions', 'cli')],
    sourceStore: 'kiro',
    sourceLabel: 'Kiro',
  })
  scanJsonMetaStore({
    engine: 'grok',
    roots: [join(homeDir, '.grok', 'sessions'), join(homeDir, '.config', 'grok', 'sessions')],
    sourceStore: 'grok',
    sourceLabel: 'Grok CLI',
    fileFilter: (n) => n === 'summary.json',
  })
  scanJsonMetaStore({
    engine: 'devin',
    roots: [
      join(homeDir, '.local', 'share', 'devin', 'cli', 'transcripts'),
      join(homeDir, '.local', 'share', 'devin', 'cli', 'agent_logs'),
    ],
    sourceStore: 'devin',
    sourceLabel: 'Devin CLI',
  })

  // 8. SQLite session stores: Hermes (`$HERMES_HOME/state.db` or `~/.hermes/state.db`) & Goose (`~/.local/share/goose/sessions/sessions.db`)
  const DbCtor = getSyncSqlite()
  const hermesHome = process.env['HERMES_HOME']?.trim() || join(homeDir, '.hermes')
  const sqliteStores: Array<{ engine: string; dbPath: string; sourceStore: string; sourceLabel: string }> = [
    { engine: 'hermes', dbPath: join(hermesHome, 'state.db'), sourceStore: 'hermes', sourceLabel: 'Hermes' },
    { engine: 'goose', dbPath: join(homeDir, '.local', 'share', 'goose', 'sessions', 'sessions.db'), sourceStore: 'goose', sourceLabel: 'Goose' },
  ]
  for (const st of sqliteStores) {
    if (!DbCtor || !existsSync(st.dbPath)) continue
    let db: SyncSqliteDb | undefined
    try {
      db = new DbCtor(st.dbPath, { readOnly: true })
      db.exec('PRAGMA busy_timeout = 3000')
      if (!sqliteHasTable(db, 'sessions')) continue
      const cols = sqliteColumns(db, 'sessions')
      if (!cols.has('id')) continue
      const sel = ['id', 'title', 'name', 'description', 'cwd', 'working_dir', 'created_at', 'started_at', 'updated_at', 'last_activity_at'].filter((c) => cols.has(c))
      const orderCol = ['last_activity_at', 'updated_at', 'started_at', 'created_at'].find((c) => cols.has(c)) ?? 'rowid'
      const wheres: string[] = []
      if (cols.has('parent_session_id')) wheres.push(`COALESCE(parent_session_id, '') = ''`)
      const whereSql = wheres.length > 0 ? `WHERE ${wheres.join(' AND ')}` : ''
      const rows = db.prepare(`SELECT ${sel.join(', ')} FROM sessions ${whereSql} ORDER BY ${orderCol} DESC LIMIT ?`).all(maxPerAgent)
      for (const r of rows) {
        const id = str(r['id'])
        if (!id) continue
        const cwd = str(r['cwd']) ?? str(r['working_dir'])
        const title = clip((str(r['title']) ?? str(r['name']) ?? str(r['description']) ?? '(untitled)').replace(/\s+/g, ' ').trim(), 200)
        const createdAt = parseTimestampMs(r['created_at'] ?? r['started_at'])
        const lastAt = parseTimestampMs(r['last_activity_at'] ?? r['updated_at']) ?? createdAt
        out.push({
          engine: st.engine,
          engineRef: id,
          ...(cwd ? { cwd } : {}),
          title,
          ...(createdAt !== undefined ? { createdAt } : {}),
          ...(lastAt !== undefined ? { lastAt } : {}),
          startedBy: 'device',
          file: st.dbPath,
          recent: [],
          skippedLines: 0,
          format: `${st.engine}-sqlite`,
          sourceStore: st.sourceStore,
          sourceLabel: st.sourceLabel,
          canImportHistory: true,
        })
      }
    } catch { /* ignore unreadable sqlite */ } finally {
      try { db?.close() } catch { /* ignore */ }
    }
  }

  return out
}
