/**
 * File-like session explorer (outline / read / grep) over durable `session_events`,
 * with automatic fallback to `session_digest_entry` when a session only has pushed digests.
 *
 * Security invariants:
 * - Private/sensitive sessions must be rejected by caller before calling `sessionOutline` / `sessionRead`,
 *   and `sessionGrep` never searches non-normal privacy sessions.
 * - All returned text passes through `scrubText` so secrets never leak.
 * - Regex patterns are length-bounded and checked for catastrophic backtracking constructs.
 */
import { ProtocolError } from '@anywhereai/protocol'
import type { Db } from '../db/pool.ts'
import type { SessionRow } from '../store/rows.ts'
import { nativeQuestionReply } from '@anywhereai/protocol'
import { scrubText } from './scrub.ts'
import { compressText } from './summarize.ts'
import { originLabel } from './capture.ts'

const MAX_EVENTS_PER_SESSION = 50_000
const MAX_TOOL_OUTPUT_CHARS = 200_000
const MAX_TOOL_INPUT_CHARS = 100_000
const EVENT_PAGE_SIZE = 4_000

export interface ExploredToolCall {
  callId: string
  seq: number
  tool: string
  server?: string
  toolKind?: string
  title?: string
  input: string
  output: string
  result: 'ok' | 'failed' | 'running'
  exitCode: number | null
  isError: boolean
  locations: string[]
  diffPaths: string[]
  diffPreview?: string
}

export interface ExploredSubagent {
  agentPath: string
  turns: number
  toolCount: number
  toolsUsed: Record<string, number>
  lastText: string
  outcome: string
  hasError: boolean
}

export interface ExploredDocWrite {
  path: string
  revision: number
  change: string
}

export interface ExploredTurn {
  turn: number
  fromSeq: number | null
  toSeq: number | null
  startedAt: number | null
  endedAt: number | null
  outcome: string
  queryOrigin: string | null
  query: string
  reply: string
  narration: string
  reasoning: string
  toolsUsed: Record<string, number>
  toolCalls: ExploredToolCall[]
  filesTouched: string[]
  filesEdited: string[]
  docsWritten: ExploredDocWrite[]
  subagents: ExploredSubagent[]
  hasError: boolean
}

export interface LoadedSessionTurns {
  source: 'events' | 'digest_fallback'
  turns: ExploredTurn[]
}

interface RawEventRow {
  seq: number
  kind: string
  agent_path: string[] | null
  payload: Record<string, unknown>
  received_at: number
}

interface ActiveBlock {
  id: string | undefined
  phase: string | undefined
  text: string
  toolsBefore: number
}

interface TurnBuilder {
  fromSeq: number | null
  toSeq: number | null
  startedAt: number | null
  endedAt: number | null
  query: string | undefined
  queryFromTurnStarted: string | undefined
  queryOrigin: string
  blocks: ActiveBlock[]
  curBlock: ActiveBlock | undefined
  reasoningParts: string[]
  toolCount: number
  toolsUsed: Record<string, number>
  toolCalls: ExploredToolCall[]
  toolById: Map<string, ExploredToolCall>
  filesTouched: Set<string>
  filesEdited: Set<string>
  docsWritten: ExploredDocWrite[]
  subagents: Map<string, {
    agentPath: string
    turns: number
    toolCount: number
    toolsUsed: Record<string, number>
    lastText: string
    outcome: string
    hasError: boolean
  }>
  released: boolean
  hasContent: boolean
  explicitTurn: number | undefined
}

function newTurnBuilder(): TurnBuilder {
  return {
    fromSeq: null,
    toSeq: null,
    startedAt: null,
    endedAt: null,
    query: undefined,
    queryFromTurnStarted: undefined,
    queryOrigin: 'you',
    blocks: [],
    curBlock: undefined,
    reasoningParts: [],
    toolCount: 0,
    toolsUsed: {},
    toolCalls: [],
    toolById: new Map(),
    filesTouched: new Set(),
    filesEdited: new Set(),
    docsWritten: [],
    subagents: new Map(),
    released: false,
    hasContent: false,
    explicitTurn: undefined,
  }
}

function clean(s: string): string {
  return s === '' ? '' : scrubText(s).text
}

function appendBounded(cur: string, delta: string, max: number): string {
  if (cur.length >= max) return cur
  const remain = max - cur.length
  return cur + (delta.length <= remain ? delta : delta.slice(0, remain))
}

function extractToolContent(content: unknown): string {
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const item of content) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    if (rec['type'] === 'text' && typeof rec['text'] === 'string') parts.push(rec['text'])
    else if (rec['type'] === 'image') parts.push(`[image: ${String(rec['mediaType'] ?? 'image')}]`)
    else if (rec['type'] === 'other' && rec['value'] !== undefined) {
      try { parts.push(JSON.stringify(rec['value'])) } catch { /* ignore */ }
    }
  }
  return parts.join('\n')
}

function closeActiveBlock(b: TurnBuilder): void {
  if (!b.curBlock) return
  const blk = b.curBlock
  b.curBlock = undefined
  if (blk.text.length === 0) return
  blk.toolsBefore = b.toolCount
  b.blocks.push(blk)
}

function finalizeTurn(b: TurnBuilder, ordinal: number, outcome: string, endEvent?: RawEventRow, minTurn = 0): ExploredTurn {
  closeActiveBlock(b)
  let lastFinalish: ActiveBlock | undefined
  let lastAny: ActiveBlock | undefined
  for (const blk of b.blocks) {
    lastAny = blk
    if (blk.phase !== 'commentary') lastFinalish = blk
  }
  const best = lastFinalish ?? lastAny
  const replyBlock = best && best.toolsBefore === b.toolCount ? best : undefined
  const narrationParts: string[] = []
  for (const blk of b.blocks) {
    if (blk !== replyBlock && blk.text.trim() !== '') narrationParts.push(blk.text)
  }
  const query = clean(b.query ?? b.queryFromTurnStarted ?? '')
  const reply = clean(replyBlock?.text ?? '')
  const narration = clean(narrationParts.join('\n\n'))
  const reasoning = clean(b.reasoningParts.join('\n'))
  const toolCalls: ExploredToolCall[] = b.toolCalls.map((tc) => ({
    ...tc,
    input: clean(tc.input),
    output: clean(tc.output),
    ...(tc.title !== undefined ? { title: clean(tc.title) } : {}),
    locations: tc.locations.map((l) => clean(l)),
    diffPaths: tc.diffPaths.map((p) => clean(p)),
    ...(tc.diffPreview !== undefined ? { diffPreview: clean(tc.diffPreview) } : {}),
  }))
  const subagents: ExploredSubagent[] = [...b.subagents.values()].map((s) => ({
    ...s,
    lastText: clean(s.lastText),
  }))
  const hasError = outcome === 'failed' || outcome === 'stopped' || outcome === 'interrupted'
    || toolCalls.some((tc) => tc.isError)
    || subagents.some((s) => s.hasError)
  const turn = b.explicitTurn !== undefined && b.explicitTurn >= minTurn
    ? b.explicitTurn
    : Math.max(ordinal, minTurn)
  return {
    turn,
    fromSeq: b.fromSeq,
    toSeq: endEvent?.seq ?? b.toSeq,
    startedAt: b.startedAt,
    endedAt: endEvent?.received_at ?? b.endedAt,
    outcome,
    queryOrigin: b.queryOrigin,
    query,
    reply,
    narration,
    reasoning,
    toolsUsed: b.toolsUsed,
    toolCalls,
    filesTouched: [...b.filesTouched].map(clean),
    filesEdited: [...b.filesEdited].map(clean),
    docsWritten: b.docsWritten,
    subagents,
    hasError,
  }
}

export interface LoadSessionTurnsOpts {
  /** Skip loading large tool input/output strings (used by `sessionOutline` and text-only `sessionRead`). */
  omitToolPayloads?: boolean | undefined
}

/** Reconstruct complete per-turn records from `session_events`, falling back to `session_digest_entry` if empty. */
export async function loadSessionTurns(db: Db, sessionId: string, opts: LoadSessionTurnsOpts = {}): Promise<LoadedSessionTurns> {
  const omitToolPayloads = opts.omitToolPayloads === true
  const turns: ExploredTurn[] = []
  const nextMinTurn = (): number => (turns.length > 0 ? turns[turns.length - 1]!.turn + 1 : 0)
  let b = newTurnBuilder()
  let afterSeq = 0
  let totalRead = 0
  let endedCount = 0

  const sql = omitToolPayloads
    ? `SELECT seq, kind, agent_path, payload, received_at
         FROM session_events
        WHERE session_id = $1 AND seq > $2
          AND kind NOT IN ('tool_call_input', 'tool_call_input_delta', 'tool_call_progress')
        ORDER BY seq ASC
        LIMIT $3`
    : `SELECT seq, kind, agent_path, payload, received_at
         FROM session_events
        WHERE session_id = $1 AND seq > $2
        ORDER BY seq ASC
        LIMIT $3`

  while (totalRead < MAX_EVENTS_PER_SESSION) {
    const rows = (await db.query<RawEventRow>(sql, [sessionId, afterSeq, EVENT_PAGE_SIZE])).rows
    if (rows.length === 0) break
    totalRead += rows.length
    afterSeq = rows[rows.length - 1]!.seq

    for (const row of rows) {
      const agentPath = Array.isArray(row.agent_path) ? row.agent_path : []
      const p = (row.payload ?? {}) as Record<string, unknown>

      if (agentPath.length > 0) {
        const key = agentPath.join('/')
        let sub = b.subagents.get(key)
        if (!sub) {
          sub = { agentPath: key, turns: 0, toolCount: 0, toolsUsed: {}, lastText: '', outcome: 'running', hasError: false }
          b.subagents.set(key, sub)
        }
        if (row.kind === 'turn_started') sub.turns++
        else if (row.kind === 'text_delta' && typeof p['text'] === 'string') {
          sub.lastText = appendBounded(sub.lastText, p['text'], 4_000)
        } else if (row.kind === 'message' && p['role'] === 'agent' && typeof p['text'] === 'string') {
          sub.lastText = p['text'].slice(0, 4_000)
        } else if (row.kind === 'tool_call_started') {
          sub.toolCount++
          const name = String(p['toolName'] ?? p['tool'] ?? 'tool').slice(0, 100)
          sub.toolsUsed[name] = (sub.toolsUsed[name] ?? 0) + 1
        } else if (row.kind === 'turn_ended') {
          const outKind = (p['outcome'] as { kind?: string } | undefined)?.kind
          sub.outcome = outKind === 'failed' ? 'failed' : outKind === 'aborted' ? 'stopped' : 'done'
          if (sub.outcome !== 'done') sub.hasError = true
        }
        continue
      }

      if (b.fromSeq === null) b.fromSeq = row.seq
      b.toSeq = row.seq

      switch (row.kind) {
        case 'user_message': {
          if (typeof p['input'] === 'string' && nativeQuestionReply(p['input'])) break
          if (b.hasContent && (b.blocks.length > 0 || b.toolCount > 0)) {
            // Unclosed previous turn before a new user message
            turns.push(finalizeTurn(b, endedCount, 'interrupted', undefined, nextMinTurn()))
            endedCount++
            b = newTurnBuilder()
            b.fromSeq = row.seq
            b.toSeq = row.seq
          }
          b.hasContent = true
          b.startedAt ??= row.received_at
          closeActiveBlock(b)
          if (b.query === undefined && typeof p['input'] === 'string') {
            b.query = p['input']
            b.queryOrigin = originLabel(p['origin'])
          }
          break
        }
        case 'turn_started': {
          b.hasContent = true
          b.startedAt ??= row.received_at
          closeActiveBlock(b)
          if (typeof p['input'] === 'string' && b.queryFromTurnStarted === undefined) {
            b.queryFromTurnStarted = p['input']
          }
          if (typeof p['turn'] === 'number' && b.explicitTurn === undefined) {
            b.explicitTurn = p['turn']
          }
          break
        }
        case 'text_delta': {
          b.hasContent = true
          b.startedAt ??= row.received_at
          const id = typeof p['messageId'] === 'string' ? p['messageId'] : undefined
          const phase = typeof p['phase'] === 'string' ? p['phase'] : undefined
          if (!b.curBlock || b.curBlock.id !== id) {
            closeActiveBlock(b)
            b.curBlock = { id, phase, text: '', toolsBefore: 0 }
          }
          if (typeof p['text'] === 'string') b.curBlock.text += p['text']
          break
        }
        case 'message': {
          if (p['role'] === 'user') {
            b.hasContent = true
            b.startedAt ??= row.received_at
            if (b.query === undefined && typeof p['text'] === 'string') b.query = p['text']
            break
          }
          if (p['role'] !== 'agent') break
          b.hasContent = true
          b.startedAt ??= row.received_at
          closeActiveBlock(b)
          const text = typeof p['text'] === 'string' ? p['text'] : ''
          if (text !== '') {
            b.curBlock = { id: typeof p['id'] === 'string' ? p['id'] : undefined, phase: undefined, text, toolsBefore: 0 }
            closeActiveBlock(b)
          }
          break
        }
        case 'text_end':
          closeActiveBlock(b)
          break
        case 'reasoning': {
          const content = p['content'] as { kind?: string; text?: string } | undefined
          if (content?.kind === 'text' && typeof content.text === 'string' && content.text !== '') {
            b.hasContent = true
            b.reasoningParts.push(content.text)
          }
          break
        }
        case 'tool_call_started': {
          b.hasContent = true
          b.startedAt ??= row.received_at
          closeActiveBlock(b)
          b.toolCount++
          const callId = typeof p['callId'] === 'string' && p['callId'] !== '' ? p['callId'] : `call_${String(row.seq)}`
          const name = String(p['toolName'] ?? p['tool'] ?? 'tool').slice(0, 120)
          b.toolsUsed[name] = (b.toolsUsed[name] ?? 0) + 1
          const locations: string[] = []
          if (Array.isArray(p['locations'])) {
            for (const loc of p['locations'] as { path?: unknown }[]) {
              if (typeof loc?.path === 'string' && loc.path.trim() !== '') {
                locations.push(loc.path)
                if (b.filesTouched.size < 1_000) b.filesTouched.add(loc.path)
                if (p['toolKind'] === 'edit' && b.filesEdited.size < 1_000) b.filesEdited.add(loc.path)
              }
            }
          }
          const tc: ExploredToolCall = {
            callId,
            seq: row.seq,
            tool: name,
            ...(typeof p['server'] === 'string' ? { server: p['server'] } : {}),
            ...(typeof p['toolKind'] === 'string' ? { toolKind: p['toolKind'] } : {}),
            ...(typeof p['title'] === 'string' ? { title: p['title'] } : {}),
            input: !omitToolPayloads && typeof p['input'] === 'string' ? p['input'].slice(0, MAX_TOOL_INPUT_CHARS) : '',
            output: '',
            result: 'running',
            exitCode: null,
            isError: false,
            locations,
            diffPaths: [],
          }
          b.toolCalls.push(tc)
          b.toolById.set(callId, tc)
          break
        }
        case 'tool_call_input': {
          const callId = typeof p['callId'] === 'string' ? p['callId'] : ''
          const tc = b.toolById.get(callId)
          if (tc && typeof p['input'] === 'string') tc.input = p['input'].slice(0, MAX_TOOL_INPUT_CHARS)
          break
        }
        case 'tool_call_input_delta': {
          const callId = typeof p['callId'] === 'string' ? p['callId'] : ''
          const tc = b.toolById.get(callId)
          if (tc && typeof p['delta'] === 'string') tc.input = appendBounded(tc.input, p['delta'], MAX_TOOL_INPUT_CHARS)
          break
        }
        case 'tool_call_progress': {
          const callId = typeof p['callId'] === 'string' ? p['callId'] : ''
          const tc = b.toolById.get(callId)
          if (tc) {
            if (typeof p['output'] === 'string') tc.output = p['output'].slice(0, MAX_TOOL_OUTPUT_CHARS)
            else if (typeof p['outputDelta'] === 'string') tc.output = appendBounded(tc.output, p['outputDelta'], MAX_TOOL_OUTPUT_CHARS)
          }
          break
        }
        case 'tool_call_ended': {
          const callId = typeof p['callId'] === 'string' ? p['callId'] : ''
          const tc = b.toolById.get(callId)
          if (tc) {
            if (!omitToolPayloads) {
              const txt = extractToolContent(p['content'])
              if (txt !== '') tc.output = txt.slice(0, MAX_TOOL_OUTPUT_CHARS)
            }
            tc.result = p['result'] === 'failed' ? 'failed' : 'ok'
            tc.exitCode = typeof p['exitCode'] === 'number' ? p['exitCode'] : null
            tc.isError = tc.result === 'failed' || (tc.exitCode !== null && tc.exitCode !== 0)
            if (Array.isArray(p['diff'])) {
              const diffs = p['diff'] as { path?: unknown; oldText?: unknown; newText?: unknown }[]
              const previewParts: string[] = []
              for (const d of diffs) {
                if (typeof d?.path === 'string' && d.path.trim() !== '') {
                  tc.diffPaths.push(d.path)
                  if (b.filesTouched.size < 1_000) b.filesTouched.add(d.path)
                  if (b.filesEdited.size < 1_000) b.filesEdited.add(d.path)
                  const oldLen = typeof d.oldText === 'string' ? d.oldText.length : 0
                  const newLen = typeof d.newText === 'string' ? d.newText.length : 0
                  previewParts.push(`${d.path} (${String(oldLen)} -> ${String(newLen)} chars)`)
                }
              }
              if (previewParts.length > 0) tc.diffPreview = previewParts.join('; ')
            }
          }
          break
        }
        case 'doc_written': {
          if (typeof p['path'] === 'string') {
            b.hasContent = true
            b.docsWritten.push({
              path: p['path'],
              revision: typeof p['revision'] === 'number' ? p['revision'] : 1,
              change: typeof p['change'] === 'string' ? p['change'] : 'update',
            })
            if (b.filesEdited.size < 1_000) b.filesEdited.add(p['path'])
            if (b.filesTouched.size < 1_000) b.filesTouched.add(p['path'])
          }
          break
        }
        case 'released':
          b.released = true
          break
        case 'turn_ended': {
          if (typeof p['turn'] === 'number') b.explicitTurn = p['turn']
          if (b.hasContent) {
            const outKind = (p['outcome'] as { kind?: string } | undefined)?.kind
            const outcome = outKind === 'aborted' ? (b.released ? 'interrupted' : 'stopped') : outKind === 'failed' ? 'failed' : 'done'
            turns.push(finalizeTurn(b, endedCount, outcome, row, nextMinTurn()))
            endedCount++
          }
          b = newTurnBuilder()
          break
        }
        default:
          break
      }
    }

    if (rows.length < EVENT_PAGE_SIZE) break
  }

  if (b.hasContent) {
    turns.push(finalizeTurn(b, endedCount, 'running', undefined, nextMinTurn()))
  }

  if (turns.length > 0) {
    return { source: 'events', turns }
  }

  // Fallback: device-pushed digest entries without raw session_events stored on hub
  const digestRows = (await db.query<{
    turn: number
    query_origin: string | null
    query_text: string | null
    query_summary: string | null
    reply_text: string | null
    reply_summary: string | null
    outcome: string
    files_touched: { paths?: string[]; total?: number } | null
    tools_used: Record<string, number> | null
    started_at: number | null
    ended_at: number | null
    turn_ref: { fromSeq?: number; toSeq?: number } | null
  }>(
    `SELECT turn, query_origin, query_text, query_summary, reply_text, reply_summary, outcome, files_touched, tools_used, started_at, ended_at, turn_ref
       FROM session_digest_entry
      WHERE session_id = $1
      ORDER BY turn ASC`,
    [sessionId],
  )).rows

  return {
    source: 'digest_fallback',
    turns: digestRows.map((r) => {
      const files = Array.isArray(r.files_touched?.paths) ? r.files_touched.paths : []
      return {
        turn: r.turn,
        fromSeq: typeof r.turn_ref?.fromSeq === 'number' ? r.turn_ref.fromSeq : null,
        toSeq: typeof r.turn_ref?.toSeq === 'number' ? r.turn_ref.toSeq : null,
        startedAt: r.started_at,
        endedAt: r.ended_at,
        outcome: r.outcome,
        queryOrigin: r.query_origin,
        query: r.query_text ?? r.query_summary ?? '',
        reply: r.reply_text ?? r.reply_summary ?? '',
        narration: '',
        reasoning: '',
        toolsUsed: r.tools_used ?? {},
        toolCalls: [],
        filesTouched: files,
        filesEdited: files,
        docsWritten: [],
        subagents: [],
        hasError: r.outcome === 'failed' || r.outcome === 'stopped' || r.outcome === 'interrupted',
      }
    }),
  }
}

// ── 1. session_outline ──────────────────────────────────────────────────────────────────────────────────────
export interface SessionOutlineOpts {
  offsetTurn?: number | undefined
  limit?: number | undefined
}

export async function sessionOutline(db: Db, s: SessionRow, opts: SessionOutlineOpts = {}): Promise<Record<string, unknown>> {
  const loaded = await loadSessionTurns(db, s.id, { omitToolPayloads: true })
  const offset = Math.max(0, opts.offsetTurn ?? 0)
  const limit = Math.min(Math.max(1, opts.limit ?? 50), 200)
  const page = loaded.turns.slice(offset, offset + limit)
  const nextOffset = offset + page.length < loaded.turns.length ? offset + page.length : null

  return {
    session_id: s.id,
    title: s.title,
    agent_id: s.agent_id,
    device_id: s.device_id,
    cwd: s.cwd,
    state: s.state,
    worker: s.worker,
    source: loaded.source,
    total_turns: loaded.turns.length,
    offset_turn: offset,
    returned_turns: page.length,
    next_offset_turn: nextOffset,
    turns: page.map((t) => ({
      turn: t.turn,
      from_seq: t.fromSeq,
      to_seq: t.toSeq,
      started_at: t.startedAt,
      ended_at: t.endedAt,
      outcome: t.outcome,
      query_origin: t.queryOrigin,
      query_preview: compressText(t.query, 240, 0.35),
      reply_preview: compressText(t.reply || t.narration, 360, 0.45),
      query_chars: t.query.length,
      reply_chars: t.reply.length,
      narration_chars: t.narration.length,
      reasoning_chars: t.reasoning.length,
      tools_used: t.toolsUsed,
      tool_call_count: t.toolCalls.length > 0 ? t.toolCalls.length : Object.values(t.toolsUsed).reduce((a, b) => a + b, 0),
      files_touched: t.filesTouched.slice(0, 15),
      files_touched_total: t.filesTouched.length,
      files_edited: t.filesEdited.slice(0, 15),
      ...(t.docsWritten.length > 0 ? { docs_written: t.docsWritten } : {}),
      has_error: t.hasError,
      has_subagents: t.subagents.length > 0,
      ...(t.subagents.length > 0 ? { subagent_count: t.subagents.length } : {}),
    })),
  }
}

// ── 2. session_read ─────────────────────────────────────────────────────────────────────────────────────────
export interface SessionReadOpts {
  turn?: number | undefined
  turns?: [number, number] | undefined
  tail?: number | undefined
  callId?: string | undefined
  field?: 'reply' | 'query' | 'reasoning' | 'narration' | undefined
  charOffset?: number | undefined
  charLimit?: number | undefined
  includeTools?: boolean | undefined
  includeReasoning?: boolean | undefined
  includeSubagents?: boolean | undefined
}

function sliceWithOffset(text: string, offset: number, limit: number): {
  text: string
  totalChars: number
  charOffset: number
  truncated: boolean
  nextCharOffset: number | null
} {
  const safeOff = Math.max(0, Math.min(offset, text.length))
  const end = Math.min(text.length, safeOff + Math.max(1, limit))
  return {
    text: text.slice(safeOff, end),
    totalChars: text.length,
    charOffset: safeOff,
    truncated: end < text.length || safeOff > 0,
    nextCharOffset: end < text.length ? end : null,
  }
}

function compactToolCall(tc: ExploredToolCall): Record<string, unknown> {
  return {
    call_id: tc.callId,
    seq: tc.seq,
    tool: tc.tool,
    ...(tc.server ? { server: tc.server } : {}),
    ...(tc.toolKind ? { tool_kind: tc.toolKind } : {}),
    ...(tc.title ? { title: tc.title } : {}),
    result: tc.result,
    ...(tc.exitCode !== null ? { exit_code: tc.exitCode } : {}),
    is_error: tc.isError,
    ...(tc.locations.length > 0 ? { locations: tc.locations.slice(0, 10) } : {}),
    ...(tc.diffPaths.length > 0 ? { diff_paths: tc.diffPaths.slice(0, 10) } : {}),
    ...(tc.diffPreview ? { diff_preview: tc.diffPreview } : {}),
    input_chars: tc.input.length,
    input_preview: compressText(tc.input, 300, 0.3),
    output_chars: tc.output.length,
    output_preview: compressText(tc.output, 500, 0.4),
  }
}

export async function sessionRead(db: Db, s: SessionRow, opts: SessionReadOpts = {}): Promise<Record<string, unknown>> {
  const loaded = await loadSessionTurns(db, s.id, { omitToolPayloads: opts.callId === undefined && opts.includeTools !== true })
  const charOffset = Math.max(0, opts.charOffset ?? 0)
  const charLimit = Math.min(Math.max(200, opts.charLimit ?? 6_000), 24_000)

  // Mode A: inspect one specific tool call in full with offset paging
  if (opts.callId !== undefined) {
    let found: { turn: ExploredTurn; tc: ExploredToolCall } | undefined
    for (const t of loaded.turns) {
      if (opts.turn !== undefined && t.turn !== opts.turn) continue
      const tc = t.toolCalls.find((c) => c.callId === opts.callId)
      if (tc) { found = { turn: t, tc }; break }
    }
    if (!found) {
      throw new ProtocolError('E_NOT_FOUND', `tool call ${opts.callId} not found in session ${s.id}`)
    }
    const { turn, tc } = found
    const inputSlice = sliceWithOffset(tc.input, 0, Math.min(6_000, Math.floor(charLimit / 3)))
    const outputBudget = Math.max(500, charLimit - inputSlice.text.length)
    const outputSlice = sliceWithOffset(tc.output, charOffset, outputBudget)
    return {
      session_id: s.id,
      title: s.title,
      source: loaded.source,
      mode: 'tool_call',
      turn: turn.turn,
      tool_call: {
        call_id: tc.callId,
        seq: tc.seq,
        tool: tc.tool,
        ...(tc.server ? { server: tc.server } : {}),
        ...(tc.toolKind ? { tool_kind: tc.toolKind } : {}),
        ...(tc.title ? { title: tc.title } : {}),
        result: tc.result,
        exit_code: tc.exitCode,
        is_error: tc.isError,
        locations: tc.locations,
        diff_paths: tc.diffPaths,
        ...(tc.diffPreview ? { diff_preview: tc.diffPreview } : {}),
        input: inputSlice.text,
        input_total_chars: inputSlice.totalChars,
        input_truncated: inputSlice.truncated,
        output: outputSlice.text,
        output_total_chars: outputSlice.totalChars,
        output_char_offset: outputSlice.charOffset,
        output_truncated: outputSlice.truncated,
        next_char_offset: outputSlice.nextCharOffset,
      },
    }
  }

  // Mode B: single turn with exact char_offset / char_limit paging
  if (opts.turn !== undefined) {
    const t = loaded.turns.find((x) => x.turn === opts.turn)
    if (!t) {
      throw new ProtocolError('E_NOT_FOUND', `turn ${String(opts.turn)} not found in session ${s.id}`, {
        available_turns: loaded.turns.map((x) => x.turn).slice(0, 50),
      })
    }
    const targetField = opts.field ?? 'reply'
    const queryBudget = targetField === 'query' ? charLimit : Math.min(6_000, Math.floor(charLimit * 0.35))
    const querySlice = targetField === 'query'
      ? sliceWithOffset(t.query, charOffset, queryBudget)
      : sliceWithOffset(t.query, 0, queryBudget)

    const remainAfterQuery = Math.max(1_000, charLimit - querySlice.text.length)
    const replySlice = targetField === 'reply'
      ? sliceWithOffset(t.reply, charOffset, remainAfterQuery)
      : sliceWithOffset(t.reply, 0, Math.min(remainAfterQuery, 12_000))

    const outTurn: Record<string, unknown> = {
      turn: t.turn,
      from_seq: t.fromSeq,
      to_seq: t.toSeq,
      started_at: t.startedAt,
      ended_at: t.endedAt,
      outcome: t.outcome,
      query_origin: t.queryOrigin,
      query: querySlice.text,
      query_total_chars: querySlice.totalChars,
      query_truncated: querySlice.truncated,
      ...(targetField === 'query' ? { query_char_offset: querySlice.charOffset, next_char_offset: querySlice.nextCharOffset } : {}),
      reply: replySlice.text,
      reply_total_chars: replySlice.totalChars,
      reply_truncated: replySlice.truncated,
      ...(targetField === 'reply' ? { reply_char_offset: replySlice.charOffset, next_char_offset: replySlice.nextCharOffset } : {}),
      tools_used: t.toolsUsed,
      files_touched: t.filesTouched,
      files_edited: t.filesEdited,
      ...(t.docsWritten.length > 0 ? { docs_written: t.docsWritten } : {}),
      has_error: t.hasError,
    }

    if (targetField === 'narration' || (t.narration !== '' && t.reply === '')) {
      const narSlice = sliceWithOffset(t.narration, targetField === 'narration' ? charOffset : 0, Math.min(charLimit, 8_000))
      outTurn['narration'] = narSlice.text
      outTurn['narration_total_chars'] = narSlice.totalChars
      outTurn['narration_truncated'] = narSlice.truncated
      if (targetField === 'narration') {
        outTurn['narration_char_offset'] = narSlice.charOffset
        outTurn['next_char_offset'] = narSlice.nextCharOffset
      }
    }
    if (opts.includeReasoning === true || targetField === 'reasoning') {
      const rSlice = sliceWithOffset(t.reasoning, targetField === 'reasoning' ? charOffset : 0, Math.min(charLimit, 8_000))
      outTurn['reasoning'] = rSlice.text
      outTurn['reasoning_total_chars'] = rSlice.totalChars
      outTurn['reasoning_truncated'] = rSlice.truncated
      if (targetField === 'reasoning') {
        outTurn['reasoning_char_offset'] = rSlice.charOffset
        outTurn['next_char_offset'] = rSlice.nextCharOffset
      }
    }
    if (opts.includeTools === true) {
      outTurn['tool_calls'] = t.toolCalls.map(compactToolCall)
    }
    if (opts.includeSubagents === true && t.subagents.length > 0) {
      outTurn['subagents'] = t.subagents.map((sub) => ({
        agent_path: sub.agentPath,
        turns: sub.turns,
        tool_count: sub.toolCount,
        tools_used: sub.toolsUsed,
        outcome: sub.outcome,
        has_error: sub.hasError,
        last_text: compressText(sub.lastText, 1_200, 0.45),
      }))
    }
    return {
      session_id: s.id,
      title: s.title,
      source: loaded.source,
      mode: 'single_turn',
      total_turns: loaded.turns.length,
      turn: outTurn,
    }
  }

  // Mode C: turn range or tail
  let selected: ExploredTurn[]
  if (opts.turns) {
    const [lo, hi] = opts.turns[0] <= opts.turns[1] ? opts.turns : [opts.turns[1], opts.turns[0]]
    selected = loaded.turns.filter((t) => t.turn >= lo && t.turn <= hi)
  } else {
    const tail = Math.min(Math.max(1, opts.tail ?? 2), 50)
    selected = loaded.turns.slice(-tail)
  }

  const count = Math.max(1, selected.length)
  let remaining = charLimit
  let anyTruncated = false
  const outTurns: Record<string, unknown>[] = []

  for (let i = 0; i < selected.length; i++) {
    const t = selected[i]!
    const leftCount = selected.length - i
    const fairShare = Math.max(400, Math.floor(remaining / leftCount))
    const qMax = Math.min(4_000, Math.max(300, Math.floor(fairShare * 0.35)))
    const q = t.query.length <= qMax ? t.query : compressText(t.query, qMax, 0.3)
    const rMax = Math.max(200, fairShare - q.length)
    const r = t.reply.length <= rMax ? t.reply : compressText(t.reply, rMax, 0.45)
    const qTrunc = q.length < t.query.length
    const rTrunc = r.length < t.reply.length
    if (qTrunc || rTrunc) anyTruncated = true
    remaining = Math.max(0, remaining - q.length - r.length)

    const item: Record<string, unknown> = {
      turn: t.turn,
      from_seq: t.fromSeq,
      to_seq: t.toSeq,
      started_at: t.startedAt,
      ended_at: t.endedAt,
      outcome: t.outcome,
      query_origin: t.queryOrigin,
      query: q,
      query_total_chars: t.query.length,
      ...(qTrunc ? { query_truncated: true } : {}),
      reply: r,
      reply_total_chars: t.reply.length,
      ...(rTrunc ? { reply_truncated: true } : {}),
      tools_used: t.toolsUsed,
      files_touched: t.filesTouched.slice(0, 20),
      files_edited: t.filesEdited.slice(0, 20),
      ...(t.docsWritten.length > 0 ? { docs_written: t.docsWritten } : {}),
      has_error: t.hasError,
    }
    if (opts.includeTools === true) item['tool_calls'] = t.toolCalls.map(compactToolCall)
    if (opts.includeReasoning === true && t.reasoning !== '') item['reasoning'] = compressText(t.reasoning, 1_000, 0.4)
    if (opts.includeSubagents === true && t.subagents.length > 0) {
      item['subagents'] = t.subagents.map((sub) => ({
        agent_path: sub.agentPath,
        turns: sub.turns,
        tool_count: sub.toolCount,
        outcome: sub.outcome,
        has_error: sub.hasError,
        last_text: compressText(sub.lastText, 600, 0.4),
      }))
    }
    outTurns.push(item)
  }

  return {
    session_id: s.id,
    title: s.title,
    source: loaded.source,
    mode: 'turns',
    total_turns: loaded.turns.length,
    returned_turns: outTurns.length,
    truncated: anyTruncated,
    ...(anyTruncated ? { hint: 'Some turns were compressed to fit char_limit; call session_read with a specific `turn` and `char_offset` to read full text verbatim.' } : {}),
    turns: outTurns,
  }
}

// ── 3. session_grep ─────────────────────────────────────────────────────────────────────────────────────────
export interface SessionGrepOpts {
  pattern?: string | undefined
  regex?: boolean | undefined
  scope?: 'all' | 'messages' | 'query' | 'reply' | 'tools' | 'files' | undefined
  session?: string | undefined
  agent?: string | undefined
  device?: string | undefined
  projectId?: string | undefined
  cwd?: string | undefined
  since?: number | string | undefined
  until?: number | string | undefined
  outcome?: string | undefined
  tool?: string | undefined
  file?: string | undefined
  contextChars?: number | undefined
  limit?: number | undefined
  cursor?: number | undefined
  /** Optional device/agent permission check (returns true if caller has >= read tier on deviceId/agentId). */
  canReadDevice?: ((deviceId: string | null, agentId?: string) => Promise<boolean>) | undefined
  /** Optional list of system/internal agent IDs excluded from search results (e.g. for Monitor read-only grep). */
  excludeAgents?: string[] | undefined
  /** If true, exclude worker sessions even when `session` is explicitly provided. */
  excludeWorkers?: boolean | undefined
  /** Include archived sessions during cross-session grep (default false: archived sessions are excluded unless `session` is explicitly named). */
  includeArchived?: boolean | undefined
  /** Byte budget for `matches` array so cursor pagination never skips entries under capResult. */
  pageBudgetBytes?: number | undefined
}

export interface GrepMatch {
  session_id: string
  session_title: string
  agent_id: string
  device_id: string | null
  cwd: string | null
  turn: number
  seq: number | null
  call_id?: string
  where: 'query' | 'reply' | 'narration' | 'tool_input' | 'tool_output' | 'file'
  tool?: string
  file?: string
  outcome: string
  timestamp: number | null
  snippet: string
  char_offset: number
}

/** Reject nested quantifiers / obvious ReDoS patterns before compiling user regex. */
function compileSafeMatcher(pattern: string, isRegex: boolean): (text: string) => { index: number; length: number } | null {
  if (!isRegex) {
    const needle = pattern.toLowerCase()
    return (text: string) => {
      const idx = text.toLowerCase().indexOf(needle)
      return idx < 0 ? null : { index: idx, length: needle.length }
    }
  }
  if (pattern.length > 200) {
    throw new ProtocolError('E_VALIDATION', 'regex pattern must be at most 200 characters')
  }
  // Reject nested quantifiers such as (a+)+, (a*)+, (.*)*, (.+){2,}
  if (/\([^)]*[+*?]\)[+*?{]/.test(pattern) || /\([^)]*\{[^}]*\}\)[+*?{]/.test(pattern)) {
    throw new ProtocolError('E_VALIDATION', 'unsafe nested quantifier in regex pattern')
  }
  let re: RegExp
  try {
    re = new RegExp(pattern, 'i')
  } catch (e) {
    throw new ProtocolError('E_VALIDATION', `invalid regex pattern: ${(e as Error).message}`)
  }
  return (text: string) => {
    const m = re.exec(text)
    return m ? { index: m.index, length: m[0].length } : null
  }
}

function parseTimeFilter(v: number | string | undefined): number | undefined {
  if (v === undefined) return undefined
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined
  const trimmed = v.trim()
  if (trimmed === '') return undefined
  if (/^\d+$/.test(trimmed)) return Number(trimmed)
  const parsed = Date.parse(trimmed)
  return Number.isNaN(parsed) ? undefined : parsed
}

function buildSnippet(text: string, index: number, matchLen: number, ctx: number): string {
  const start = Math.max(0, index - ctx)
  const end = Math.min(text.length, index + Math.max(1, matchLen) + ctx)
  const prefix = start > 0 ? '…' : ''
  const suffix = end < text.length ? '…' : ''
  return `${prefix}${text.slice(start, end)}${suffix}`
}

function fitMatches(items: GrepMatch[], budget: number): GrepMatch[] {
  const fits = (n: number): boolean => Buffer.byteLength(JSON.stringify(items.slice(0, n))) <= budget
  if (items.length === 0 || fits(items.length)) return items
  let lo = 1
  let hi = items.length - 1
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (fits(mid)) lo = mid
    else hi = mid - 1
  }
  return items.slice(0, lo)
}

export async function sessionGrep(db: Db, opts: SessionGrepOpts): Promise<Record<string, unknown>> {
  const pattern = opts.pattern?.trim() ?? ''
  const fileFilter = opts.file?.trim().toLowerCase() ?? ''
  const toolFilter = opts.tool?.trim().toLowerCase() ?? ''
  const outcomeFilter = opts.outcome?.trim() ?? ''
  if (pattern === '' && fileFilter === '' && toolFilter === '' && outcomeFilter === '') {
    throw new ProtocolError('E_VALIDATION', 'provide at least one of pattern, file, tool, or outcome')
  }

  const matcher = pattern !== '' ? compileSafeMatcher(pattern, opts.regex === true) : null
  const scope = opts.scope ?? 'all'
  const ctx = Math.min(Math.max(40, opts.contextChars ?? 180), 600)
  const limit = Math.min(Math.max(1, opts.limit ?? 15), 100)
  const cursor = Math.max(0, opts.cursor ?? 0)
  const since = parseTimeFilter(opts.since)
  const until = parseTimeFilter(opts.until)

  // Candidate sessions
  const where: string[] = [`s.kind = 'normal'`, `s.privacy = 'normal'`]
  const args: unknown[] = []
  if (opts.session) {
    args.push(opts.session)
    where.push(`s.id = $${String(args.length)}`)
    if (opts.excludeWorkers === true) where.push(`s.worker = false`)
  } else {
    where.push(`s.worker = false`)
    if (opts.includeArchived !== true) where.push(`s.state <> 'archived'`)
  }
  if (opts.excludeAgents && opts.excludeAgents.length > 0) {
    args.push(opts.excludeAgents)
    where.push(`NOT (s.agent_id = ANY($${String(args.length)}::text[]))`)
  }
  if (opts.agent) { args.push(opts.agent); where.push(`s.agent_id = $${String(args.length)}`) }
  if (opts.device) { args.push(opts.device); where.push(`s.device_id = $${String(args.length)}`) }
  if (opts.projectId) { args.push(opts.projectId); where.push(`s.project_id = $${String(args.length)}`) }
  if (opts.cwd) { args.push(opts.cwd.replace(/[\\%_]/g, (m) => '\\' + m) + '%'); where.push(`s.cwd LIKE $${String(args.length)} ESCAPE '\\'`) }
  if (since !== undefined) { args.push(since); where.push(`s.last_at >= $${String(args.length)}`) }
  if (until !== undefined) { args.push(until); where.push(`s.created_at <= $${String(args.length)}`) }
  args.push(opts.session ? 1 : 80)

  const candidates = (await db.query<{ id: string; title: string; agent_id: string; device_id: string | null; cwd: string | null; last_at: number }>(
    `SELECT s.id, s.title, s.agent_id, s.device_id, s.cwd, s.last_at
       FROM sessions s
      WHERE ${where.join(' AND ')}
      ORDER BY s.last_at DESC, s.id
      LIMIT $${String(args.length)}`,
    args,
  )).rows

  const allowedCandidates: typeof candidates = []
  for (const s of candidates) {
    if (opts.canReadDevice && !(await opts.canReadDevice(s.device_id, s.agent_id))) continue
    allowedCandidates.push(s)
  }

  const allMatches: GrepMatch[] = []
  const maxCollect = cursor + limit + 20
  let scannedSessions = 0

  for (const sess of allowedCandidates) {
    if (allMatches.length >= maxCollect) break
    scannedSessions++
    const loaded = await loadSessionTurns(db, sess.id)
    for (const t of loaded.turns) {
      if (allMatches.length >= maxCollect) break
      const ts = t.endedAt ?? t.startedAt
      if (since !== undefined && ts !== null && ts < since) continue
      if (until !== undefined && ts !== null && ts > until) continue
      if (outcomeFilter !== '' && t.outcome !== outcomeFilter) continue

      const turnHasTool = toolFilter === ''
        || Object.keys(t.toolsUsed).some((k) => k.toLowerCase().includes(toolFilter))
        || t.toolCalls.some((tc) => tc.tool.toLowerCase().includes(toolFilter))
      if (!turnHasTool) continue

      const turnFiles = [...new Set([...t.filesTouched, ...t.filesEdited])]
      const turnHasFile = fileFilter === ''
        || turnFiles.some((f) => f.toLowerCase().includes(fileFilter))
      if (!turnHasFile) continue

      const base = {
        session_id: sess.id,
        session_title: sess.title,
        agent_id: sess.agent_id,
        device_id: sess.device_id,
        cwd: sess.cwd,
        turn: t.turn,
        outcome: t.outcome,
        timestamp: ts,
      }

      if (!matcher) {
        // Filter-only search (by file / tool / outcome)
        const matchedFile = fileFilter !== '' ? turnFiles.find((f) => f.toLowerCase().includes(fileFilter)) : undefined
        const matchedTool = toolFilter !== '' ? t.toolCalls.find((tc) => tc.tool.toLowerCase().includes(toolFilter)) : undefined
        const previewSource = t.reply || t.query || t.narration
        allMatches.push({
          ...base,
          seq: matchedTool?.seq ?? t.fromSeq,
          ...(matchedTool ? { call_id: matchedTool.callId, tool: matchedTool.tool } : {}),
          ...(matchedFile ? { file: matchedFile } : {}),
          where: matchedFile ? 'file' : matchedTool ? 'tool_output' : 'reply',
          snippet: compressText(previewSource, ctx * 2, 0.4),
          char_offset: 0,
        })
        continue
      }

      const wantQuery = scope === 'all' || scope === 'messages' || scope === 'query'
      const wantReply = scope === 'all' || scope === 'messages' || scope === 'reply'
      const wantTools = scope === 'all' || scope === 'tools'
      const wantFiles = scope === 'all' || scope === 'files'

      if (wantQuery && t.query !== '') {
        const hit = matcher(t.query)
        if (hit) {
          allMatches.push({
            ...base,
            seq: t.fromSeq,
            where: 'query',
            snippet: buildSnippet(t.query, hit.index, hit.length, ctx),
            char_offset: hit.index,
          })
        }
      }
      if (wantReply && t.reply !== '') {
        const hit = matcher(t.reply)
        if (hit) {
          allMatches.push({
            ...base,
            seq: t.toSeq ?? t.fromSeq,
            where: 'reply',
            snippet: buildSnippet(t.reply, hit.index, hit.length, ctx),
            char_offset: hit.index,
          })
        }
      } else if (wantReply && t.narration !== '') {
        const hit = matcher(t.narration)
        if (hit) {
          allMatches.push({
            ...base,
            seq: t.toSeq ?? t.fromSeq,
            where: 'narration',
            snippet: buildSnippet(t.narration, hit.index, hit.length, ctx),
            char_offset: hit.index,
          })
        }
      }
      if (wantTools) {
        for (const tc of t.toolCalls) {
          if (allMatches.length >= maxCollect) break
          if (toolFilter !== '' && !tc.tool.toLowerCase().includes(toolFilter)) continue
          const hitOut = tc.output !== '' ? matcher(tc.output) : null
          if (hitOut) {
            allMatches.push({
              ...base,
              seq: tc.seq,
              call_id: tc.callId,
              tool: tc.tool,
              where: 'tool_output',
              snippet: buildSnippet(tc.output, hitOut.index, hitOut.length, ctx),
              char_offset: hitOut.index,
            })
            continue
          }
          const hitIn = tc.input !== '' ? matcher(tc.input) : null
          if (hitIn) {
            allMatches.push({
              ...base,
              seq: tc.seq,
              call_id: tc.callId,
              tool: tc.tool,
              where: 'tool_input',
              snippet: buildSnippet(tc.input, hitIn.index, hitIn.length, ctx),
              char_offset: hitIn.index,
            })
          }
        }
      }
      if (wantFiles) {
        for (const fp of turnFiles) {
          if (allMatches.length >= maxCollect) break
          if (fileFilter !== '' && !fp.toLowerCase().includes(fileFilter)) continue
          const hit = matcher(fp)
          if (hit) {
            allMatches.push({
              ...base,
              seq: t.fromSeq,
              where: 'file',
              file: fp,
              snippet: buildSnippet(fp, hit.index, hit.length, ctx),
              char_offset: hit.index,
            })
          }
        }
      }
    }
  }

  const sliced = allMatches.slice(cursor, cursor + limit)
  const budget = opts.pageBudgetBytes ?? 12_000
  const page = fitMatches(sliced, budget)
  const hasMore = allMatches.length > cursor + page.length

  return {
    query: {
      ...(pattern !== '' ? { pattern, regex: opts.regex === true } : {}),
      scope,
      ...(opts.session ? { session: opts.session } : {}),
      ...(opts.agent ? { agent: opts.agent } : {}),
      ...(toolFilter !== '' ? { tool: opts.tool } : {}),
      ...(fileFilter !== '' ? { file: opts.file } : {}),
      ...(outcomeFilter !== '' ? { outcome: outcomeFilter } : {}),
    },
    scanned_sessions: scannedSessions,
    returned: page.length,
    matches: page,
    ...(hasMore ? { next_cursor: cursor + page.length } : {}),
  }
}
