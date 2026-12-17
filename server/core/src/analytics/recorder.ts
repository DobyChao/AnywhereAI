/**
 * Non-blocking, fail-open analytics recorder. Own work.
 *
 * Guarantees:
 * - Zero impact on primary platform functionality: every public record* method is synchronous/non-blocking,
 *   pushes a small job onto a bounded sequential queue, and never throws to callers.
 * - All free-text excerpts/notes pass through `scrubText` so secrets never land in analytics tables.
 * - Private/sensitive sessions (`sessions.privacy !== 'normal'`) never persist conversation text excerpts.
 * - Uses at most one DB connection at a time (sequential drain) so it can never starve the main PG pool.
 */
import type { SessionEvent, SessionMeta } from '@anywhereai/protocol'
import type { Db } from '../db/pool.ts'
import type { Log } from '../util/logger.ts'
import { scrubText } from '../digest/scrub.ts'
import { newId } from '../util/ids.ts'
import type {
  AnalyticsEventInput,
  ApprovalCategory,
  ApprovalStatus,
  MonitorDisposition,
  MonitorOriginKind,
} from './types.ts'

const MAX_QUEUE_SIZE = 5_000
const MAX_NOTE_CHARS = 4_000
const MAX_DETAIL_CHARS = 2_000
const MAX_EXCERPT_CHARS = 800

export function cleanText(s: string | null | undefined, max = MAX_DETAIL_CHARS): string | null {
  if (s === null || s === undefined) return null
  const trimmed = s.trim()
  if (trimmed === '') return null
  const scrubbed = scrubText(trimmed).text
  return scrubbed.length > max ? scrubbed.slice(0, max - 1) + '…' : scrubbed
}

export function cleanEvidence(evidence: unknown): unknown[] {
  if (!Array.isArray(evidence)) return []
  return evidence.slice(0, 20).map((item) => {
    if (!item || typeof item !== 'object') return item
    const r = item as Record<string, unknown>
    return {
      ...r,
      ...(typeof r['quote'] === 'string' ? { quote: cleanText(r['quote'], MAX_EXCERPT_CHARS) } : {}),
    }
  })
}

export function mapSessionDecisionToStatus(
  decision: string | undefined,
  by: string | undefined,
  kind: 'app_resolved' | 'app_answered' | 'app_request_cancelled' | 'answer_rpc',
  requestCategory: 'session_approval' | 'session_question',
): ApprovalStatus {
  if (kind === 'app_request_cancelled') return 'cancelled'
  if (by === 'timeout') return 'timeout'
  if (kind === 'app_answered') {
    if (decision === 'deny') return 'rejected'
    if (decision === 'cancelled') return 'cancelled'
    if (decision === 'allow_once' || decision === 'allow_always') return 'auto_approved'
    return 'unknown'
  }
  if (requestCategory === 'session_question') {
    return decision === 'deny' ? 'rejected' : 'approved'
  }
  if (decision === 'deny') return 'rejected'
  if (decision === 'allow_once' || decision === 'allow_always') return 'approved'
  if (decision === 'cancelled') return 'cancelled'
  return 'approved'
}

export interface SessionSegmentContext {
  deviceId: string | null
  agentId: string | null
  agentKind: string | null
  model: string | null
  effort: string | null
  taskId: string | null
  title: string | null
  privacy: string
  worker: boolean
  turnNumber: number | null
  segmentFromSeq: number | null
  segmentToSeq: number | null
  segmentSnapshot: Record<string, unknown>
}

interface RawSessionEventRow {
  seq: number
  kind: string
  agent_path: string[] | null
  payload: Record<string, unknown>
  received_at: number
}

/**
 * Resolve exact conversation segment anchors and a compact, scrubbed context snapshot around `targetSeq`
 * in `session_events`. Respects `sessions.privacy` (non-normal sessions emit metadata/seq anchors only).
 */
export async function extractSessionSegment(
  db: Db,
  sessionId: string,
  targetSeq: number | null,
  opts: { callId?: string | null | undefined; requestPayload?: Record<string, unknown> | undefined } = {},
): Promise<SessionSegmentContext> {
  const sRow = (await db.query<{
    device_id: string | null
    agent_id: string
    model: string | null
    effort: string | null
    task_id: string | null
    title: string | null
    privacy: string
    worker: boolean
    turn_count: number
    last_seq: number
  }>(
    `SELECT device_id, agent_id, model, effort, task_id, title, privacy, worker, turn_count, last_seq
       FROM sessions WHERE id=$1`,
    [sessionId],
  )).rows[0]

  const deviceId = sRow?.device_id ?? null
  const agentId = sRow?.agent_id ?? null
  let agentKind: string | null = null
  if (deviceId && agentId) {
    const devRow = (await db.query<{ node_hello: { agents?: Array<{ id?: string; kind?: string }> } | null }>(
      `SELECT node_hello FROM devices WHERE id=$1`,
      [deviceId],
    )).rows[0]
    const decl = devRow?.node_hello?.agents?.find((a) => a.id === agentId)
    if (decl?.kind) agentKind = decl.kind
  }

  const privacy = sRow?.privacy ?? 'normal'
  const seq = targetSeq ?? (sRow ? Number(sRow.last_seq) : null)
  if (seq === null || seq <= 0) {
    return {
      deviceId,
      agentId,
      agentKind,
      model: sRow?.model ?? null,
      effort: sRow?.effort ?? null,
      taskId: sRow?.task_id ?? null,
      title: privacy === 'normal' ? cleanText(sRow?.title, 300) : null,
      privacy,
      worker: sRow?.worker === true,
      turnNumber: sRow ? Number(sRow.turn_count) + 1 : null,
      segmentFromSeq: null,
      segmentToSeq: null,
      segmentSnapshot: privacy !== 'normal' ? { redacted: true, privacy } : {},
    }
  }

  const prevTurns = (await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM session_events
      WHERE session_id=$1 AND seq < $2 AND kind='turn_ended' AND agent_path='[]'::jsonb`,
    [sessionId, seq],
  )).rows[0]
  const turnNumber = Number(prevTurns?.n ?? 0) + 1

  const nextEnd = (await db.query<{ seq: number }>(
    `SELECT seq FROM session_events
      WHERE session_id=$1 AND seq >= $2 AND kind='turn_ended' AND agent_path='[]'::jsonb
      ORDER BY seq ASC LIMIT 1`,
    [sessionId, seq],
  )).rows[0]

  // Bounded lookback window within the same session (indexed on (session_id, seq))
  const windowRows = (await db.query<RawSessionEventRow>(
    `SELECT seq, kind, agent_path, payload, received_at
       FROM session_events
      WHERE session_id=$1 AND seq <= $2 AND seq >= GREATEST(1, $2 - 300)
      ORDER BY seq ASC`,
    [sessionId, seq],
  )).rows

  // Find start of the turn containing `seq` (after the previous root turn_ended)
  let turnStartIdx = 0
  for (let i = windowRows.length - 1; i >= 0; i--) {
    const r = windowRows[i]!
    const isRoot = !Array.isArray(r.agent_path) || r.agent_path.length === 0
    if (isRoot && r.kind === 'turn_ended' && Number(r.seq) < seq) {
      turnStartIdx = i + 1
      break
    }
  }
  const turnEvents = windowRows.slice(turnStartIdx)
  const segmentFromSeq = turnEvents[0] ? Number(turnEvents[0].seq) : seq
  const segmentToSeq = nextEnd ? Number(nextEnd.seq) : seq

  if (privacy !== 'normal') {
    return {
      deviceId,
      agentId,
      agentKind,
      model: sRow?.model ?? null,
      effort: sRow?.effort ?? null,
      taskId: sRow?.task_id ?? null,
      title: null,
      privacy,
      worker: sRow?.worker === true,
      turnNumber,
      segmentFromSeq,
      segmentToSeq,
      segmentSnapshot: { redacted: true, privacy },
    }
  }

  let userQuery: string | null = null
  let userOrigin: string | null = null
  const textParts: string[] = []
  let matchedTool: Record<string, unknown> | null = null
  let lastTool: Record<string, unknown> | null = null
  const wantCallId = opts.callId ?? (typeof opts.requestPayload?.['callId'] === 'string' ? opts.requestPayload['callId'] : null)

  for (const r of turnEvents) {
    const p = r.payload ?? {}
    if (r.kind === 'user_message' && userQuery === null && typeof p['input'] === 'string') {
      userQuery = cleanText(p['input'], MAX_EXCERPT_CHARS)
      const o = p['origin'] as { kind?: string; source?: string } | undefined
      userOrigin = o?.source ? `${o.kind ?? 'user'}:${o.source}` : (o?.kind ?? 'user')
    } else if (r.kind === 'turn_started' && userQuery === null && typeof p['input'] === 'string') {
      userQuery = cleanText(p['input'], MAX_EXCERPT_CHARS)
    } else if (r.kind === 'text_delta' && typeof p['text'] === 'string') {
      textParts.push(p['text'])
    } else if (r.kind === 'message' && p['role'] === 'agent' && typeof p['text'] === 'string') {
      textParts.push(p['text'])
    } else if (r.kind === 'tool_call_started') {
      const tc: Record<string, unknown> = {
        seq: Number(r.seq),
        callId: typeof p['callId'] === 'string' ? p['callId'] : null,
        tool: typeof p['toolName'] === 'string' ? p['toolName'] : (typeof p['tool'] === 'string' ? p['tool'] : null),
        toolKind: typeof p['toolKind'] === 'string' ? p['toolKind'] : null,
        title: typeof p['title'] === 'string' ? cleanText(p['title'], 300) : null,
        inputPreview: typeof p['input'] === 'string' ? cleanText(p['input'], MAX_EXCERPT_CHARS) : null,
      }
      lastTool = tc
      if (wantCallId && tc['callId'] === wantCallId) matchedTool = tc
    }
  }

  const combinedText = textParts.join('')
  const agentBefore = combinedText.trim() !== ''
    ? cleanText(combinedText.length > MAX_EXCERPT_CHARS ? combinedText.slice(-MAX_EXCERPT_CHARS) : combinedText, MAX_EXCERPT_CHARS)
    : null

  const snapshot: Record<string, unknown> = {}
  if (userQuery !== null) snapshot['userQuery'] = userQuery
  if (userOrigin !== null) snapshot['userOrigin'] = userOrigin
  if (agentBefore !== null) snapshot['agentBefore'] = agentBefore
  if (matchedTool ?? lastTool) snapshot['toolCall'] = matchedTool ?? lastTool
  if (opts.requestPayload) {
    if (Array.isArray(opts.requestPayload['options'])) {
      snapshot['options'] = (opts.requestPayload['options'] as Array<Record<string, unknown>>).slice(0, 20).map((o) => ({
        id: o['id'],
        kind: o['kind'],
        name: typeof o['name'] === 'string' ? cleanText(o['name'], 200) : null,
      }))
    }
    if (Array.isArray(opts.requestPayload['questions'])) {
      snapshot['questions'] = (opts.requestPayload['questions'] as Array<Record<string, unknown>>).slice(0, 20).map((q) => ({
        id: q['id'],
        text: typeof q['text'] === 'string' ? cleanText(q['text'], 400) : null,
        multi: q['multi'] === true,
        allowOther: q['allowOther'] === true,
        optionCount: Array.isArray(q['options']) ? q['options'].length : 0,
      }))
    }
    if (typeof opts.requestPayload['optionsSource'] === 'string') {
      snapshot['optionsSource'] = opts.requestPayload['optionsSource']
    }
    if (opts.requestPayload['persistent'] === true) snapshot['persistent'] = true
  }

  return {
    deviceId,
    agentId,
    agentKind,
    model: sRow?.model ?? null,
    effort: sRow?.effort ?? null,
    taskId: sRow?.task_id ?? null,
    title: cleanText(sRow?.title, 300),
    privacy,
    worker: sRow?.worker === true,
    turnNumber,
    segmentFromSeq,
    segmentToSeq,
    segmentSnapshot: snapshot,
  }
}

/** Find the active built-in Super Agent session + its current turn seq range for provenance linking. */
export async function findActiveChiefAnchor(db: Db): Promise<{ sessionId: string; seqFrom: number; seqTo: number } | null> {
  const row = (await db.query<{ id: string; last_seq: number }>(
    `SELECT s.id, s.last_seq
       FROM sessions s
       JOIN devices d ON d.id = s.device_id
      WHERE s.state <> 'archived' AND s.worker = false
        AND EXISTS (
          SELECT 1 FROM jsonb_array_elements(COALESCE(d.node_hello->'agents', '[]'::jsonb)) ag
           WHERE ag->>'id' = s.agent_id AND ag->>'kind' = 'super'
        )
      ORDER BY s.last_at DESC LIMIT 1`,
  )).rows[0]
  if (!row) return null
  const seqTo = Number(row.last_seq)
  const start = (await db.query<{ seq: number }>(
    `SELECT seq FROM session_events
      WHERE session_id=$1 AND seq <= $2 AND kind IN ('turn_started','user_message') AND agent_path='[]'::jsonb
      ORDER BY seq DESC LIMIT 1`,
    [row.id, seqTo],
  )).rows[0]
  return { sessionId: row.id, seqFrom: start ? Number(start.seq) : seqTo, seqTo }
}

export class AnalyticsRecorder {
  private readonly db: Db
  private readonly log: Log
  private readonly now: () => number
  private readonly enabled: boolean
  private readonly queue: Array<() => Promise<void>> = []
  private draining = false
  private idleWaiters: Array<() => void> = []
  private droppedCount = 0
  private errorCount = 0
  private lastWarnAt = 0

  constructor(deps: { db: Db; log: Log; enabled?: boolean | undefined; now?: (() => number) | undefined }) {
    this.db = deps.db
    this.log = deps.log
    this.enabled = deps.enabled !== false
    this.now = deps.now ?? Date.now
  }

  get isEnabled(): boolean { return this.enabled }
  get pendingCount(): number { return this.queue.length + (this.draining ? 1 : 0) }
  get stats(): { queued: number; dropped: number; errors: number } {
    return { queued: this.queue.length, dropped: this.droppedCount, errors: this.errorCount }
  }

  /** Enqueue one isolated background DB task. Never throws, never blocks the caller. */
  enqueue(fn: () => Promise<void>): void {
    if (!this.enabled) return
    if (this.queue.length >= MAX_QUEUE_SIZE) {
      this.droppedCount++
      return
    }
    this.queue.push(fn)
    if (!this.draining) void this.drain()
  }

  /** Wait until all currently queued jobs finish (bounded by `timeoutMs` so shutdown can never hang). */
  async flush(timeoutMs = 5_000): Promise<void> {
    if (!this.draining && this.queue.length === 0) return
    await new Promise<void>((resolve) => {
      const done = (): void => { clearTimeout(timer); resolve() }
      const timer = setTimeout(() => {
        this.idleWaiters = this.idleWaiters.filter((w) => w !== done)
        resolve()
      }, timeoutMs)
      timer.unref?.()
      this.idleWaiters.push(done)
    })
  }

  private async drain(): Promise<void> {
    if (this.draining) return
    this.draining = true
    try {
      while (this.queue.length > 0) {
        const job = this.queue.shift()!
        try {
          await job()
        } catch (err) {
          this.errorCount++
          const t = this.now()
          if (t - this.lastWarnAt > 30_000) {
            this.lastWarnAt = t
            this.log.warn({ err: (err as Error).message, errors: this.errorCount }, 'analytics background job failed (ignored)')
          }
        }
      }
    } finally {
      this.draining = false
      const waiters = this.idleWaiters.splice(0, this.idleWaiters.length)
      for (const w of waiters) w()
      if (this.queue.length > 0) void this.drain()
    }
  }

  // ── raw event helper ──────────────────────────────────────────────────────────────────────────────────────
  async insertEventDirect(e: AnalyticsEventInput): Promise<void> {
    const at = e.occurredAt ?? this.now()
    await this.db.query(
      `INSERT INTO analytics_events(
         occurred_at, domain, event_type, actor_kind, actor_id,
         session_id, device_id, agent_id, task_id, source_id, window_id,
         candidate_id, proposal_id, acceptance_id, request_id, changeset_id,
         seq_from, seq_to, turn_number, outcome, note, payload, dedupe_key
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22::jsonb,$23)
       ON CONFLICT (dedupe_key) DO NOTHING`,
      [
        at,
        e.domain.slice(0, 64),
        e.eventType.slice(0, 100),
        e.actorKind ?? 'system',
        e.actorId ?? null,
        e.sessionId ?? null,
        e.deviceId ?? null,
        e.agentId ?? null,
        e.taskId ?? null,
        e.sourceId ?? null,
        e.windowId ?? null,
        e.candidateId ?? null,
        e.proposalId ?? null,
        e.acceptanceId ?? null,
        e.requestId ?? null,
        e.changesetId ?? null,
        e.seqFrom ?? null,
        e.seqTo ?? null,
        e.turnNumber ?? null,
        e.outcome ?? null,
        cleanText(e.note, MAX_NOTE_CHARS),
        JSON.stringify(e.payload ?? {}),
        e.dedupeKey ?? null,
      ],
    )
  }

  recordEvent(e: AnalyticsEventInput): void {
    this.enqueue(() => this.insertEventDirect(e))
  }

  // ── 1) Session timeline events (app_request / app_resolved / app_answered / app_request_cancelled / turn_ended) ──
  recordSessionEvents(sessionId: string, events: SessionEvent[], meta: SessionMeta): void {
    if (!this.enabled || events.length === 0) return
    const interesting = events.filter((e) =>
      e.kind === 'app_request'
      || e.kind === 'app_resolved'
      || e.kind === 'app_answered'
      || e.kind === 'app_request_cancelled'
      || (e.kind === 'turn_ended' && e.agentPath.length === 0),
    )
    if (interesting.length === 0) return
    this.enqueue(async () => {
      for (const ev of interesting) {
        const p = ev as unknown as Record<string, unknown>
        if (ev.kind === 'app_request') {
          await this.handleAppRequest(sessionId, ev.seq, ev.receivedAt, p, meta)
        } else if (ev.kind === 'app_resolved' || ev.kind === 'app_answered' || ev.kind === 'app_request_cancelled') {
          await this.handleAppResolution(sessionId, ev.seq, ev.receivedAt, ev.kind, p, meta)
        } else if (ev.kind === 'turn_ended') {
          await this.handleTurnEnded(sessionId, ev.seq, ev.receivedAt, p, meta)
        }
      }
    })
  }

  private async handleAppRequest(
    sessionId: string,
    seq: number,
    receivedAt: number,
    p: Record<string, unknown>,
    meta?: SessionMeta,
  ): Promise<void> {
    const requestId = typeof p['requestId'] === 'string' ? p['requestId'] : null
    if (!requestId) return
    const rawKind = typeof p['requestKind'] === 'string' ? p['requestKind'] : (typeof p['type'] === 'string' ? p['type'] : 'unknown')
    const category: ApprovalCategory = rawKind === 'question' ? 'session_question' : 'session_approval'
    const sourceKey = `${category}:${sessionId}:${requestId}`
    const callId = typeof p['callId'] === 'string' ? p['callId'] : null
    const ctx = await extractSessionSegment(this.db, sessionId, seq, { callId, requestPayload: p })
    const action = typeof p['action'] === 'string'
      ? cleanText(p['action'], 300)
      : (typeof p['type'] === 'string' ? cleanText(p['type'], 300) : null)
    const detail = ctx.privacy === 'normal' ? cleanText(typeof p['detail'] === 'string' ? p['detail'] : null, MAX_DETAIL_CHARS) : null
    const at = Number.isFinite(receivedAt) && receivedAt > 0 ? receivedAt : this.now()
    const now = this.now()

    await this.db.query(
      `INSERT INTO analytics_approvals(
         id, source_key, category, status, title, action, detail,
         session_id, device_id, agent_id, agent_kind, model, effort, request_id, call_id, task_id,
         turn_number, request_seq, segment_from_seq, segment_to_seq, segment_snapshot,
         metadata, requested_at, updated_at
       ) VALUES (
         $1,$2,$3,'pending',$4,$5,$6,
         $7,$8,$9,$10,$11,$12,$13,$14,$15,
         $16,$17,$18,$19,$20::jsonb,
         $21::jsonb,$22,$23
       )
       ON CONFLICT (source_key) DO UPDATE SET
         title = COALESCE(analytics_approvals.title, EXCLUDED.title),
         action = COALESCE(analytics_approvals.action, EXCLUDED.action),
         detail = COALESCE(analytics_approvals.detail, EXCLUDED.detail),
         agent_kind = COALESCE(analytics_approvals.agent_kind, EXCLUDED.agent_kind),
         model = COALESCE(analytics_approvals.model, EXCLUDED.model),
         effort = COALESCE(analytics_approvals.effort, EXCLUDED.effort),
         call_id = COALESCE(analytics_approvals.call_id, EXCLUDED.call_id),
         turn_number = COALESCE(analytics_approvals.turn_number, EXCLUDED.turn_number),
         request_seq = COALESCE(analytics_approvals.request_seq, EXCLUDED.request_seq),
         segment_from_seq = COALESCE(analytics_approvals.segment_from_seq, EXCLUDED.segment_from_seq),
         segment_to_seq = GREATEST(COALESCE(analytics_approvals.segment_to_seq, 0), COALESCE(EXCLUDED.segment_to_seq, 0)),
         segment_snapshot = CASE
           WHEN analytics_approvals.segment_snapshot = '{}'::jsonb THEN EXCLUDED.segment_snapshot
           ELSE EXCLUDED.segment_snapshot || analytics_approvals.segment_snapshot
         END,
         requested_at = LEAST(analytics_approvals.requested_at, EXCLUDED.requested_at),
         latency_ms = CASE
           WHEN analytics_approvals.decided_at IS NOT NULL THEN GREATEST(0, analytics_approvals.decided_at - LEAST(analytics_approvals.requested_at, EXCLUDED.requested_at))
           ELSE analytics_approvals.latency_ms
         END,
         updated_at = EXCLUDED.updated_at`,
      [
        newId('apvrec'),
        sourceKey,
        category,
        ctx.title ?? (meta && ctx.privacy === 'normal' ? cleanText(meta.title, 300) : null),
        action,
        detail,
        sessionId,
        ctx.deviceId ?? meta?.deviceId ?? null,
        ctx.agentId ?? meta?.agentId ?? null,
        ctx.agentKind,
        ctx.model ?? meta?.model ?? null,
        ctx.effort ?? meta?.effort ?? null,
        requestId,
        callId,
        ctx.taskId ?? meta?.taskId ?? null,
        ctx.turnNumber,
        seq,
        ctx.segmentFromSeq,
        ctx.segmentToSeq,
        JSON.stringify(ctx.segmentSnapshot),
        JSON.stringify({ requestKind: rawKind, nativeType: typeof p['type'] === 'string' ? p['type'] : null, worker: ctx.worker }),
        at,
        now,
      ],
    )

    await this.insertEventDirect({
      occurredAt: at,
      domain: 'approval',
      eventType: `${category}.requested`,
      actorKind: 'agent',
      actorId: ctx.agentId ?? meta?.agentId ?? null,
      sessionId,
      deviceId: ctx.deviceId ?? meta?.deviceId ?? null,
      agentId: ctx.agentId ?? meta?.agentId ?? null,
      taskId: ctx.taskId ?? meta?.taskId ?? null,
      requestId,
      seqFrom: ctx.segmentFromSeq,
      seqTo: seq,
      turnNumber: ctx.turnNumber,
      payload: { category, action, callId, requestKind: rawKind },
      dedupeKey: `ev:req:${sessionId}:${requestId}:${seq}`,
    })
  }

  private async handleAppResolution(
    sessionId: string,
    seq: number,
    receivedAt: number,
    kind: 'app_resolved' | 'app_answered' | 'app_request_cancelled',
    p: Record<string, unknown>,
    meta?: SessionMeta,
  ): Promise<void> {
    const requestId = typeof p['requestId'] === 'string' ? p['requestId'] : null
    if (!requestId) return
    const existing = (await this.db.query<{
      id: string; source_key: string; category: ApprovalCategory; requested_at: number; segment_to_seq: number | null; privacy_redacted?: boolean
    }>(
      `SELECT id, source_key, category, requested_at, segment_to_seq
         FROM analytics_approvals
        WHERE session_id=$1 AND request_id=$2 AND category IN ('session_approval','session_question')
        LIMIT 1`,
      [sessionId, requestId],
    )).rows[0]

    let category: 'session_approval' | 'session_question' = existing?.category === 'session_question' ? 'session_question' : 'session_approval'
    if (!existing) {
      const reqEv = (await this.db.query<{ payload: Record<string, unknown> }>(
        `SELECT payload FROM session_events WHERE session_id=$1 AND kind='app_request' AND payload->>'requestId'=$2 ORDER BY seq DESC LIMIT 1`,
        [sessionId, requestId],
      )).rows[0]
      if (reqEv?.payload?.['requestKind'] === 'question') category = 'session_question'
    }

    const decision = typeof p['decision'] === 'string' ? p['decision'] : undefined
    const by = kind === 'app_answered' ? (typeof p['by'] === 'string' ? p['by'] : 'auto')
      : kind === 'app_request_cancelled' ? 'system'
        : (typeof p['by'] === 'string' ? p['by'] : 'user')
    const status = mapSessionDecisionToStatus(decision, by, kind, category)
    const rawDecision = decision ?? (kind === 'app_request_cancelled' ? 'cancelled' : (p['answers'] || p['optionId'] ? 'answered' : null))
    const sPrivacy = (await this.db.query<{ privacy: string; device_id: string | null; agent_id: string; model: string | null; effort: string | null; task_id: string | null }>(
      `SELECT privacy, device_id, agent_id, model, effort, task_id FROM sessions WHERE id=$1`,
      [sessionId],
    )).rows[0]
    const allowText = (sPrivacy?.privacy ?? 'normal') === 'normal'
    const eventNote = allowText && typeof p['message'] === 'string' ? cleanText(p['message'], MAX_NOTE_CHARS) : null
    const extraSnap: Record<string, unknown> = {}
    if (allowText && p['answers'] && typeof p['answers'] === 'object') {
      const cleaned: Record<string, string> = {}
      for (const [k, v] of Object.entries(p['answers'] as Record<string, unknown>)) {
        cleaned[k] = cleanText(String(v ?? ''), MAX_EXCERPT_CHARS) ?? ''
      }
      extraSnap['answers'] = cleaned
    }
    if (typeof p['optionId'] === 'string') extraSnap['optionId'] = p['optionId']

    const at = Number.isFinite(receivedAt) && receivedAt > 0 ? receivedAt : this.now()
    const now = this.now()
    const sourceKey = existing?.source_key ?? `${category}:${sessionId}:${requestId}`

    await this.db.query(
      `INSERT INTO analytics_approvals(
         id, source_key, category, status, raw_decision, decided_by, note,
         session_id, device_id, agent_id, model, effort, request_id, task_id,
         resolved_seq, segment_to_seq, segment_snapshot, requested_at, decided_at, latency_ms, updated_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$15,$16::jsonb,$17,$17,0,$18)
       ON CONFLICT (source_key) DO UPDATE SET
         status = CASE
           WHEN analytics_approvals.status = 'pending' OR EXCLUDED.status IN ('approved','rejected','auto_approved','timeout')
           THEN EXCLUDED.status
           ELSE analytics_approvals.status
         END,
         raw_decision = COALESCE(EXCLUDED.raw_decision, analytics_approvals.raw_decision),
         decided_by = COALESCE(EXCLUDED.decided_by, analytics_approvals.decided_by),
         note = COALESCE(analytics_approvals.note, EXCLUDED.note),
         resolved_seq = COALESCE(EXCLUDED.resolved_seq, analytics_approvals.resolved_seq),
         segment_to_seq = GREATEST(COALESCE(analytics_approvals.segment_to_seq, 0), COALESCE(EXCLUDED.segment_to_seq, 0)),
         segment_snapshot = analytics_approvals.segment_snapshot || EXCLUDED.segment_snapshot,
         decided_at = COALESCE(analytics_approvals.decided_at, EXCLUDED.decided_at),
         latency_ms = GREATEST(0, COALESCE(analytics_approvals.decided_at, EXCLUDED.decided_at) - analytics_approvals.requested_at),
         updated_at = EXCLUDED.updated_at`,
      [
        newId('apvrec'),
        sourceKey,
        category,
        status,
        rawDecision,
        by,
        eventNote,
        sessionId,
        sPrivacy?.device_id ?? meta?.deviceId ?? null,
        sPrivacy?.agent_id ?? meta?.agentId ?? null,
        sPrivacy?.model ?? meta?.model ?? null,
        sPrivacy?.effort ?? meta?.effort ?? null,
        requestId,
        sPrivacy?.task_id ?? meta?.taskId ?? null,
        seq,
        JSON.stringify(extraSnap),
        at,
        now,
      ],
    )

    await this.insertEventDirect({
      occurredAt: at,
      domain: 'approval',
      eventType: kind === 'app_request_cancelled' ? `${category}.cancelled` : `${category}.decided`,
      actorKind: by === 'chief' ? 'chief' : by === 'user' ? 'user' : 'system',
      sessionId,
      deviceId: sPrivacy?.device_id ?? meta?.deviceId ?? null,
      agentId: sPrivacy?.agent_id ?? meta?.agentId ?? null,
      taskId: sPrivacy?.task_id ?? meta?.taskId ?? null,
      requestId,
      seqTo: seq,
      outcome: status,
      note: eventNote,
      payload: { category, kind, rawDecision, by },
      dedupeKey: `ev:res:${sessionId}:${requestId}:${kind}:${seq}`,
    })
  }

  private async handleTurnEnded(
    sessionId: string,
    seq: number,
    receivedAt: number,
    p: Record<string, unknown>,
    meta: SessionMeta,
  ): Promise<void> {
    const outObj = p['outcome'] as { kind?: string; failure?: string } | undefined
    const outcome = outObj?.kind === 'completed' ? 'done'
      : outObj?.kind === 'aborted' ? 'cancelled'
        : outObj?.kind === 'failed' ? (outObj.failure === 'input_too_large' ? 'overflow' : 'failed')
          : (typeof p['reason'] === 'string' ? p['reason'] : 'done')

    // Find start of this turn
    const prevEnd = (await this.db.query<{ seq: number }>(
      `SELECT seq FROM session_events WHERE session_id=$1 AND seq < $2 AND kind='turn_ended' AND agent_path='[]'::jsonb ORDER BY seq DESC LIMIT 1`,
      [sessionId, seq],
    )).rows[0]
    const fromSeq = prevEnd ? Number(prevEnd.seq) + 1 : 1

    const statsRow = (await this.db.query<{
      started_at: number | null
      tool_calls: number
      tool_failures: number
      tokens_in: number
      tokens_out: number
      tokens_reasoning: number
      tokens_cache_read: number
      tokens_cache_write: number
    }>(
      `SELECT
         MIN(received_at) FILTER (WHERE kind IN ('turn_started','user_message'))::bigint AS started_at,
         COUNT(*) FILTER (WHERE kind = 'tool_call_started')::int AS tool_calls,
         COUNT(*) FILTER (WHERE kind = 'tool_call_ended' AND payload->>'result' = 'failed')::int AS tool_failures,
         COALESCE(SUM(COALESCE((payload->'usage'->'tokens'->>'input')::bigint, 0)), 0)::bigint AS tokens_in,
         COALESCE(SUM(COALESCE((payload->'usage'->'tokens'->>'output')::bigint, 0)), 0)::bigint AS tokens_out,
         COALESCE(SUM(COALESCE((payload->'usage'->'tokens'->>'reasoning')::bigint, 0)), 0)::bigint AS tokens_reasoning,
         COALESCE(SUM(COALESCE((payload->'usage'->'tokens'->>'cacheRead')::bigint, 0)), 0)::bigint AS tokens_cache_read,
         COALESCE(SUM(COALESCE((payload->'usage'->'tokens'->>'cacheWrite')::bigint, 0)), 0)::bigint AS tokens_cache_write
       FROM session_events
      WHERE session_id=$1 AND seq >= $2 AND seq <= $3`,
      [sessionId, fromSeq, seq],
    )).rows[0]

    // Extend segment_to_seq on approvals that happened during this turn so the trace covers the full turn
    await this.db.query(
      `UPDATE analytics_approvals
          SET segment_to_seq = GREATEST(COALESCE(segment_to_seq, 0), $2), updated_at = $3
        WHERE session_id = $1 AND request_seq IS NOT NULL AND request_seq >= $4 AND request_seq <= $2`,
      [sessionId, seq, this.now(), fromSeq],
    )

    const startedAt = statsRow?.started_at ? Number(statsRow.started_at) : null
    const durationMs = startedAt !== null && receivedAt >= startedAt ? receivedAt - startedAt : null

    await this.insertEventDirect({
      occurredAt: receivedAt || this.now(),
      domain: 'session',
      eventType: 'session.turn_ended',
      actorKind: meta.worker ? 'monitor' : 'agent',
      actorId: meta.agentId,
      sessionId,
      deviceId: meta.deviceId ?? null,
      agentId: meta.agentId,
      taskId: meta.taskId ?? null,
      seqFrom: fromSeq,
      seqTo: seq,
      turnNumber: meta.turnCount ?? null,
      outcome,
      payload: {
        durationMs,
        toolCalls: Number(statsRow?.tool_calls ?? 0),
        toolFailures: Number(statsRow?.tool_failures ?? 0),
        tokens: {
          input: Number(statsRow?.tokens_in ?? 0),
          output: Number(statsRow?.tokens_out ?? 0),
          reasoning: Number(statsRow?.tokens_reasoning ?? 0),
          cacheRead: Number(statsRow?.tokens_cache_read ?? 0),
          cacheWrite: Number(statsRow?.tokens_cache_write ?? 0),
        },
        worker: meta.worker === true,
      },
      dedupeKey: `ev:turn:${sessionId}:${seq}`,
    })
  }

  // ── 2) Direct capture of Hub answerRequest (preserves approval remarks even when not delivered natively!) ──
  recordSessionAnswer(input: {
    sessionId: string
    requestId: string
    by: 'user' | 'chief'
    decision?: 'allow_once' | 'allow_always' | 'deny' | undefined
    optionId?: string | undefined
    answers?: Record<string, string> | undefined
    message?: string | undefined
    replyDelivery?: 'native' | 'message' | 'failed' | undefined
    at?: number | undefined
  }): void {
    this.enqueue(async () => {
      const at = input.at ?? this.now()
      const sRow = (await this.db.query<{
        privacy: string; device_id: string | null; agent_id: string; model: string | null; effort: string | null; task_id: string | null
      }>(`SELECT privacy, device_id, agent_id, model, effort, task_id FROM sessions WHERE id=$1`, [input.sessionId])).rows[0]
      const allowText = (sRow?.privacy ?? 'normal') === 'normal'

      const existing = (await this.db.query<{ source_key: string; category: ApprovalCategory }>(
        `SELECT source_key, category FROM analytics_approvals WHERE session_id=$1 AND request_id=$2 AND category IN ('session_approval','session_question') LIMIT 1`,
        [input.sessionId, input.requestId],
      )).rows[0]

      let category: 'session_approval' | 'session_question' = existing?.category === 'session_question' ? 'session_question' : 'session_approval'
      if (!existing) {
        const reqEv = (await this.db.query<{ payload: Record<string, unknown> }>(
          `SELECT payload FROM session_events WHERE session_id=$1 AND kind='app_request' AND payload->>'requestId'=$2 ORDER BY seq DESC LIMIT 1`,
          [input.sessionId, input.requestId],
        )).rows[0]
        if (reqEv?.payload?.['requestKind'] === 'question') category = 'session_question'
      }

      const sourceKey = existing?.source_key ?? `${category}:${input.sessionId}:${input.requestId}`
      const status = mapSessionDecisionToStatus(input.decision, input.by, 'answer_rpc', category)
      const rawDecision = input.decision ?? (input.answers || input.optionId ? 'answered' : null)
      const note = allowText ? cleanText(input.message, MAX_NOTE_CHARS) : null
      const extraSnap: Record<string, unknown> = {}
      if (allowText && input.answers) {
        const cleaned: Record<string, string> = {}
        for (const [k, v] of Object.entries(input.answers)) cleaned[k] = cleanText(v, MAX_EXCERPT_CHARS) ?? ''
        extraSnap['answers'] = cleaned
      }
      if (input.optionId) extraSnap['optionId'] = input.optionId
      if (note !== null) extraSnap['userReply'] = note

      const now = this.now()
      await this.db.query(
        `INSERT INTO analytics_approvals(
           id, source_key, category, status, raw_decision, decided_by, note, reply_delivery,
           session_id, device_id, agent_id, model, effort, request_id, task_id,
           segment_snapshot, requested_at, decided_at, latency_ms, updated_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16::jsonb,$17,$17,0,$18)
         ON CONFLICT (source_key) DO UPDATE SET
           status = CASE WHEN analytics_approvals.status = 'pending' THEN EXCLUDED.status ELSE analytics_approvals.status END,
           raw_decision = COALESCE(EXCLUDED.raw_decision, analytics_approvals.raw_decision),
           decided_by = COALESCE(EXCLUDED.decided_by, analytics_approvals.decided_by),
           note = COALESCE(EXCLUDED.note, analytics_approvals.note),
           reply_delivery = COALESCE(EXCLUDED.reply_delivery, analytics_approvals.reply_delivery),
           segment_snapshot = analytics_approvals.segment_snapshot || EXCLUDED.segment_snapshot,
           decided_at = COALESCE(analytics_approvals.decided_at, EXCLUDED.decided_at),
           latency_ms = GREATEST(0, COALESCE(analytics_approvals.decided_at, EXCLUDED.decided_at) - analytics_approvals.requested_at),
           updated_at = EXCLUDED.updated_at`,
        [
          newId('apvrec'),
          sourceKey,
          category,
          status,
          rawDecision,
          input.by,
          note,
          input.replyDelivery ?? null,
          input.sessionId,
          sRow?.device_id ?? null,
          sRow?.agent_id ?? null,
          sRow?.model ?? null,
          sRow?.effort ?? null,
          input.requestId,
          sRow?.task_id ?? null,
          JSON.stringify(extraSnap),
          at,
          now,
        ],
      )

      await this.insertEventDirect({
        occurredAt: at,
        domain: 'approval',
        eventType: `${category}.answered`,
        actorKind: input.by === 'chief' ? 'chief' : 'user',
        sessionId: input.sessionId,
        deviceId: sRow?.device_id ?? null,
        agentId: sRow?.agent_id ?? null,
        taskId: sRow?.task_id ?? null,
        requestId: input.requestId,
        outcome: status,
        note,
        payload: {
          category,
          rawDecision,
          replyDelivery: input.replyDelivery ?? null,
          hasNote: note !== null,
          hasAnswers: input.answers !== undefined,
          optionId: input.optionId ?? null,
        },
        dedupeKey: `ev:ans:${input.sessionId}:${input.requestId}`,
      })
    })
  }

  // ── 3) Monitor candidates & validation rejections ─────────────────────────────────────────────────────────
  recordCandidatesInserted(input: {
    sourceId: string
    sourceKind?: string | undefined
    windowId?: string | null | undefined
    originKind?: MonitorOriginKind | undefined
    parentCandidateId?: string | null | undefined
    inserted: Array<{
      id: string
      kind: 'doc_patch' | 'todo' | 'task'
      title: string
      confidence: number
      evidence: unknown[]
      payload: unknown
      createdAt: number
    }>
    rejectedReasons?: Array<{ index: number; code: string; message: string }> | undefined
    alreadyStored?: number | undefined
  }): void {
    this.enqueue(async () => {
      const srcRow = (await this.db.query<{ kind: string; name: string }>(
        `SELECT kind, name FROM information_sources WHERE id=$1`,
        [input.sourceId],
      )).rows[0]
      const winRow = input.windowId
        ? (await this.db.query<{ subject_id: string | null; subject_kind: string | null; session_id: string | null }>(
          `SELECT subject_id, subject_kind, session_id FROM source_windows WHERE id=$1`,
          [input.windowId],
        )).rows[0]
        : undefined
      const now = this.now()
      const originKind: MonitorOriginKind = input.originKind ?? 'monitor'

      for (const c of input.inserted) {
        const evidenceSnap = cleanEvidence(c.evidence)
        const targetPath = typeof (c.payload as { target?: { path?: unknown } } | null)?.target?.path === 'string'
          ? String((c.payload as { target: { path: string } }).target.path)
          : null

        await this.db.query(
          `INSERT INTO analytics_monitor_items(
             candidate_id, parent_candidate_id, source_id, source_kind, source_name,
             subject_id, subject_kind, window_id, monitor_session_id,
             kind, origin_kind, title, confidence, evidence_snapshot,
             disposition, raw_status, resolution_doc_path, created_at, updated_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,'pending','pending',$15,$16,$17)
           ON CONFLICT (candidate_id) DO UPDATE SET
             parent_candidate_id = COALESCE(analytics_monitor_items.parent_candidate_id, EXCLUDED.parent_candidate_id),
             origin_kind = CASE WHEN EXCLUDED.origin_kind = 'derived_from_task' THEN 'derived_from_task' ELSE analytics_monitor_items.origin_kind END,
             monitor_session_id = COALESCE(analytics_monitor_items.monitor_session_id, EXCLUDED.monitor_session_id),
             updated_at = EXCLUDED.updated_at`,
          [
            c.id,
            input.parentCandidateId ?? null,
            input.sourceId,
            srcRow?.kind ?? input.sourceKind ?? null,
            srcRow?.name ?? null,
            winRow?.subject_id ?? null,
            winRow?.subject_kind ?? null,
            input.windowId || null,
            winRow?.session_id ?? null,
            c.kind,
            originKind,
            cleanText(c.title, 500) ?? c.title.slice(0, 500),
            c.confidence,
            JSON.stringify(evidenceSnap),
            targetPath,
            c.createdAt,
            now,
          ],
        )

        if (c.kind === 'doc_patch' || c.kind === 'todo') {
          const category: ApprovalCategory = c.kind === 'doc_patch' ? 'candidate_doc_patch' : 'candidate_todo'
          const sourceKey = `${category}:${c.id}`
          await this.db.query(
            `INSERT INTO analytics_approvals(
               id, source_key, category, status, title, action, detail,
               monitor_session_id, source_id, window_id, candidate_id,
               segment_snapshot, metadata, requested_at, updated_at
             ) VALUES ($1,$2,$3,'pending',$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12::jsonb,$13,$14)
             ON CONFLICT (source_key) DO NOTHING`,
            [
              newId('apvrec'),
              sourceKey,
              category,
              cleanText(c.title, 500),
              targetPath,
              cleanText(String((c.payload as { why?: unknown } | null)?.why ?? ''), MAX_DETAIL_CHARS),
              winRow?.session_id ?? null,
              input.sourceId,
              input.windowId || null,
              c.id,
              JSON.stringify({ evidence: evidenceSnap }),
              JSON.stringify({ originKind, parentCandidateId: input.parentCandidateId ?? null, confidence: c.confidence, targetPath }),
              c.createdAt,
              now,
            ],
          )
        }

        await this.insertEventDirect({
          occurredAt: c.createdAt,
          domain: 'monitor',
          eventType: 'candidate.created',
          actorKind: originKind === 'derived_from_task' ? 'chief' : 'monitor',
          sessionId: winRow?.session_id ?? null,
          sourceId: input.sourceId,
          windowId: input.windowId || null,
          candidateId: c.id,
          payload: {
            kind: c.kind,
            originKind,
            parentCandidateId: input.parentCandidateId ?? null,
            confidence: c.confidence,
            targetPath,
          },
          dedupeKey: `ev:cand:created:${c.id}`,
        })
      }

      if (input.rejectedReasons && input.rejectedReasons.length > 0) {
        for (const r of input.rejectedReasons) {
          await this.insertEventDirect({
            occurredAt: now,
            domain: 'monitor',
            eventType: 'candidate.write_rejected',
            actorKind: 'monitor',
            sessionId: winRow?.session_id ?? null,
            sourceId: input.sourceId,
            windowId: input.windowId || null,
            outcome: r.code,
            note: cleanText(r.message, 600),
            payload: { index: r.index, code: r.code },
          })
        }
      }
    })
  }

  recordCandidateDecision(input: {
    candidateId: string
    kind: 'doc_patch' | 'todo' | 'task'
    action: 'approve' | 'reject' | 'auto_apply'
    by: 'user' | 'system'
    reason?: string | null | undefined
    editedByUser?: boolean | undefined
    editSummary?: Record<string, unknown> | undefined
    changesetId?: string | null | undefined
    policyLevel?: string | null | undefined
    at?: number | undefined
  }): void {
    this.enqueue(async () => {
      const at = input.at ?? this.now()
      const note = cleanText(input.reason, MAX_NOTE_CHARS)
      const disposition: MonitorDisposition = input.action === 'auto_apply'
        ? 'auto_applied'
        : input.action === 'approve'
          ? 'user_approved_applied'
          : 'user_rejected'
      const rawStatus = input.action === 'reject' ? 'rejected' : 'applied'

      await this.db.query(
        `UPDATE analytics_monitor_items
            SET disposition = $2,
                raw_status = $3,
                decided_by = $4,
                resolution_summary = COALESCE($5, resolution_summary),
                applied_changeset_id = COALESCE($6, applied_changeset_id),
                edited_by_user = edited_by_user OR $7,
                resolved_at = COALESCE(resolved_at, $8),
                evaluation_latency_ms = COALESCE(evaluation_latency_ms, GREATEST(0, $8 - created_at)),
                metadata = CASE WHEN $9::jsonb = '{}'::jsonb THEN metadata ELSE metadata || $9::jsonb END,
                updated_at = $8
          WHERE candidate_id = $1`,
        [
          input.candidateId,
          disposition,
          rawStatus,
          input.by,
          note,
          input.changesetId ?? null,
          input.editedByUser === true,
          at,
          JSON.stringify({
            ...(input.policyLevel ? { policyLevel: input.policyLevel } : {}),
            ...(input.editSummary ? { editSummary: input.editSummary } : {}),
          }),
        ],
      )

      if (input.kind === 'doc_patch' || input.kind === 'todo') {
        const category: ApprovalCategory = input.kind === 'doc_patch' ? 'candidate_doc_patch' : 'candidate_todo'
        const sourceKey = `${category}:${input.candidateId}`
        const approvalStatus: ApprovalStatus = input.action === 'auto_apply'
          ? 'auto_approved'
          : input.action === 'approve'
            ? 'approved'
            : 'rejected'

        await this.db.query(
          `UPDATE analytics_approvals
              SET status = $2,
                  raw_decision = $3,
                  decided_by = $4,
                  note = CASE WHEN $4 = 'user' THEN COALESCE($5, note) ELSE note END,
                  reason = COALESCE($5, reason),
                  edited_by_user = edited_by_user OR $6,
                  changeset_id = COALESCE($7, changeset_id),
                  decided_at = $8,
                  latency_ms = GREATEST(0, $8 - requested_at),
                  metadata = CASE WHEN $9::jsonb = '{}'::jsonb THEN metadata ELSE metadata || $9::jsonb END,
                  updated_at = $8
            WHERE source_key = $1`,
          [
            sourceKey,
            approvalStatus,
            input.action,
            input.by,
            note,
            input.editedByUser === true,
            input.changesetId ?? null,
            at,
            JSON.stringify({
              ...(input.policyLevel ? { policyLevel: input.policyLevel } : {}),
              ...(input.editSummary ? { editSummary: input.editSummary } : {}),
            }),
          ],
        )
      }

      await this.insertEventDirect({
        occurredAt: at,
        domain: input.action === 'auto_apply' ? 'monitor' : 'approval',
        eventType: input.action === 'auto_apply' ? 'candidate.auto_applied' : 'candidate.decided',
        actorKind: input.by === 'user' ? 'user' : 'system',
        candidateId: input.candidateId,
        changesetId: input.changesetId ?? null,
        outcome: disposition,
        note,
        payload: {
          kind: input.kind,
          action: input.action,
          editedByUser: input.editedByUser === true,
          policyLevel: input.policyLevel ?? null,
        },
      })
    })
  }

  /** Record Super Agent (or worker) disposition of a `task` candidate: done / todo / proposal / dismissed / infeasible. */
  recordTaskCandidateResolution(input: {
    candidateId: string
    disposition: MonitorDisposition
    rawStatus: string
    summary?: string | null | undefined
    docPath?: string | null | undefined
    derivedTodoCandidateId?: string | null | undefined
    proposalId?: string | null | undefined
    appliedChangesetId?: string | null | undefined
    actorKind?: 'chief' | 'system' | undefined
    at?: number | undefined
  }): void {
    this.enqueue(async () => {
      const at = input.at ?? this.now()
      const chiefAnchor = input.actorKind !== 'system' ? await findActiveChiefAnchor(this.db) : null
      const wakeRow = (await this.db.query<{ id: number }>(
        `SELECT id FROM chief_wakes WHERE kind='task_candidate' AND payload->>'candidateId'=$1 ORDER BY id DESC LIMIT 1`,
        [input.candidateId],
      )).rows[0]
      const summary = cleanText(input.summary, MAX_NOTE_CHARS)

      await this.db.query(
        `UPDATE analytics_monitor_items
            SET disposition = $2,
                raw_status = $3,
                decided_by = 'system',
                resolution_summary = COALESCE($4, resolution_summary),
                resolution_doc_path = COALESCE($5, resolution_doc_path),
                wake_id = COALESCE(wake_id, $6),
                chief_session_id = COALESCE(chief_session_id, $7),
                chief_seq_from = COALESCE(chief_seq_from, $8),
                chief_seq_to = COALESCE($9, chief_seq_to),
                derived_todo_candidate_id = COALESCE($10, derived_todo_candidate_id),
                proposal_id = COALESCE($11, proposal_id),
                proposal_status = CASE WHEN $11 IS NOT NULL THEN COALESCE(proposal_status, 'pending') ELSE proposal_status END,
                applied_changeset_id = COALESCE($12, applied_changeset_id),
                resolved_at = COALESCE(resolved_at, $13),
                evaluation_latency_ms = COALESCE(evaluation_latency_ms, GREATEST(0, $13 - created_at)),
                updated_at = $13
          WHERE candidate_id = $1`,
        [
          input.candidateId,
          input.disposition,
          input.rawStatus,
          summary,
          input.docPath ?? null,
          wakeRow ? Number(wakeRow.id) : null,
          chiefAnchor?.sessionId ?? null,
          chiefAnchor?.seqFrom ?? null,
          chiefAnchor?.seqTo ?? null,
          input.derivedTodoCandidateId ?? null,
          input.proposalId ?? null,
          input.appliedChangesetId ?? null,
          at,
        ],
      )

      await this.insertEventDirect({
        occurredAt: at,
        domain: 'monitor',
        eventType: 'candidate.task_resolved',
        actorKind: input.actorKind ?? 'chief',
        sessionId: chiefAnchor?.sessionId ?? null,
        candidateId: input.candidateId,
        proposalId: input.proposalId ?? null,
        changesetId: input.appliedChangesetId ?? null,
        seqFrom: chiefAnchor?.seqFrom ?? null,
        seqTo: chiefAnchor?.seqTo ?? null,
        outcome: input.disposition,
        note: summary,
        payload: {
          disposition: input.disposition,
          docPath: input.docPath ?? null,
          derivedTodoCandidateId: input.derivedTodoCandidateId ?? null,
          wakeId: wakeRow ? Number(wakeRow.id) : null,
        },
      })
    })
  }

  recordWindowOutcome(input: {
    windowId: string
    sourceId?: string | null | undefined
    state: 'done' | 'skipped' | 'failed'
    reason?: string | null | undefined
    acceptedCandidates?: number | undefined
    autoApplied?: number | undefined
    at?: number | undefined
  }): void {
    this.enqueue(async () => {
      const at = input.at ?? this.now()
      const winRow = (await this.db.query<{ source_id: string; session_id: string | null; event_count: number; closed_at: number }>(
        `SELECT source_id, session_id, event_count, closed_at FROM source_windows WHERE id=$1`,
        [input.windowId],
      )).rows[0]
      await this.insertEventDirect({
        occurredAt: at,
        domain: 'monitor',
        eventType: input.state === 'skipped' ? 'window.skipped' : input.state === 'failed' ? 'window.failed' : 'window.completed',
        actorKind: 'monitor',
        sessionId: winRow?.session_id ?? null,
        sourceId: input.sourceId ?? winRow?.source_id ?? null,
        windowId: input.windowId,
        outcome: input.state,
        note: cleanText(input.reason, 1_000),
        payload: {
          eventCount: winRow?.event_count ?? null,
          durationMs: winRow ? Math.max(0, at - Number(winRow.closed_at)) : null,
          acceptedCandidates: input.acceptedCandidates ?? null,
          autoApplied: input.autoApplied ?? null,
        },
      })
    })
  }

  // ── 4) Proposals (Gate 1) & Delivery Acceptances (Gate 2) ─────────────────────────────────────────────────
  recordProposalCreated(input: {
    proposalId: string
    candidateId?: string | null | undefined
    title: string
    risk: string
    target: Record<string, unknown>
    sideEffects: unknown[]
    evidence: unknown[]
    createdAt: number
    actorKind?: 'chief' | 'system' | undefined
  }): void {
    this.enqueue(async () => {
      const chiefAnchor = input.actorKind !== 'system' ? await findActiveChiefAnchor(this.db) : null
      let sourceId: string | null = null
      let windowId: string | null = null
      let monitorSessionId: string | null = null
      if (input.candidateId) {
        const cRow = (await this.db.query<{ source_id: string; window_id: string | null; session_id: string | null }>(
          `SELECT c.source_id, c.window_id, w.session_id
             FROM candidates c LEFT JOIN source_windows w ON w.id = c.window_id
            WHERE c.id=$1`,
          [input.candidateId],
        )).rows[0]
        sourceId = cRow?.source_id ?? null
        windowId = cRow?.window_id ?? null
        monitorSessionId = cRow?.session_id ?? null
      }
      const now = this.now()
      const targetAgent = typeof input.target['agentId'] === 'string' ? input.target['agentId'] : null
      const targetDevice = typeof input.target['deviceId'] === 'string' ? input.target['deviceId'] : null
      const targetSession = typeof input.target['sessionId'] === 'string' ? input.target['sessionId'] : null
      const targetModel = typeof input.target['model'] === 'string' ? input.target['model'] : null
      const targetEffort = typeof input.target['effort'] === 'string' ? input.target['effort'] : null

      await this.db.query(
        `INSERT INTO analytics_approvals(
           id, source_key, category, status, title, action, risk,
           session_id, chief_session_id, monitor_session_id,
           device_id, agent_id, model, effort,
           source_id, window_id, candidate_id, proposal_id,
           segment_from_seq, segment_to_seq, segment_snapshot, metadata,
           requested_at, updated_at
         ) VALUES (
           $1,$2,'proposal_gate1','pending',$3,$4,$5,
           $6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19::jsonb,$20::jsonb,$21,$22
         )
         ON CONFLICT (source_key) DO NOTHING`,
        [
          newId('apvrec'),
          `proposal_gate1:${input.proposalId}`,
          cleanText(input.title, 500),
          typeof input.target['mode'] === 'string' ? `proposal:${input.target['mode']}` : 'proposal',
          input.risk,
          targetSession,
          chiefAnchor?.sessionId ?? null,
          monitorSessionId,
          targetDevice,
          targetAgent,
          targetModel,
          targetEffort,
          sourceId,
          windowId,
          input.candidateId ?? null,
          input.proposalId,
          chiefAnchor?.seqFrom ?? null,
          chiefAnchor?.seqTo ?? null,
          JSON.stringify({ evidence: cleanEvidence(input.evidence) }),
          JSON.stringify({ sideEffects: input.sideEffects, targetMode: input.target['mode'] ?? null, decisionHistory: [] }),
          input.createdAt,
          now,
        ],
      )

      await this.insertEventDirect({
        occurredAt: input.createdAt,
        domain: 'proposal',
        eventType: 'proposal.created',
        actorKind: input.actorKind ?? 'chief',
        sessionId: chiefAnchor?.sessionId ?? null,
        deviceId: targetDevice,
        agentId: targetAgent,
        sourceId,
        windowId,
        candidateId: input.candidateId ?? null,
        proposalId: input.proposalId,
        seqFrom: chiefAnchor?.seqFrom ?? null,
        seqTo: chiefAnchor?.seqTo ?? null,
        payload: { risk: input.risk, targetMode: input.target['mode'] ?? null, sideEffectsCount: input.sideEffects.length },
        dedupeKey: `ev:prop:created:${input.proposalId}`,
      })
    })
  }

  recordProposalDecision(input: {
    proposalId: string
    candidateId?: string | null | undefined
    action: 'approve' | 'reject' | 'defer'
    note?: string | null | undefined
    reason?: string | null | undefined
    editedByUser?: boolean | undefined
    editedFields?: string[] | undefined
    acceptanceMode?: 'user' | 'auto' | undefined
    model?: string | null | undefined
    effort?: string | null | undefined
    taskId?: string | null | undefined
    executionSessionId?: string | null | undefined
    dispatchOk?: boolean | undefined
    dispatchCode?: string | null | undefined
    at?: number | undefined
  }): void {
    this.enqueue(async () => {
      const at = input.at ?? this.now()
      const note = cleanText(input.note, MAX_NOTE_CHARS)
      const reason = cleanText(input.reason, MAX_NOTE_CHARS)
      const status: ApprovalStatus = input.action === 'approve' ? 'approved' : input.action === 'reject' ? 'rejected' : 'deferred'
      const historyItem = {
        at,
        action: input.action,
        note,
        reason,
        editedByUser: input.editedByUser === true,
        ...(input.editedFields && input.editedFields.length > 0 ? { editedFields: input.editedFields } : {}),
        ...(input.acceptanceMode ? { acceptanceMode: input.acceptanceMode } : {}),
      }

      await this.db.query(
        `UPDATE analytics_approvals
            SET status = $2,
                raw_decision = $3,
                decided_by = 'user',
                note = COALESCE($4, note),
                reason = COALESCE($5, reason),
                edited_by_user = edited_by_user OR $6,
                model = COALESCE($7, model),
                effort = COALESCE($8, effort),
                task_id = COALESCE($9, task_id),
                session_id = COALESCE($10, session_id),
                decided_at = $11,
                latency_ms = GREATEST(0, $11 - requested_at),
                metadata = jsonb_set(
                  metadata || $12::jsonb,
                  '{decisionHistory}',
                  COALESCE(metadata->'decisionHistory', '[]'::jsonb) || $13::jsonb,
                  true
                ),
                updated_at = $11
          WHERE source_key = $1`,
        [
          `proposal_gate1:${input.proposalId}`,
          status,
          input.action,
          note,
          reason,
          input.editedByUser === true,
          input.model ?? null,
          input.effort ?? null,
          input.taskId ?? null,
          input.executionSessionId ?? null,
          at,
          JSON.stringify({
            ...(input.acceptanceMode ? { acceptanceMode: input.acceptanceMode } : {}),
            ...(input.dispatchOk !== undefined ? { dispatchOk: input.dispatchOk } : {}),
            ...(input.dispatchCode ? { dispatchCode: input.dispatchCode } : {}),
          }),
          JSON.stringify([historyItem]),
        ],
      )

      const propStatus = input.action === 'approve'
        ? (input.dispatchOk ? 'dispatched' : 'approved')
        : input.action === 'reject' ? 'rejected' : 'deferred'

      await this.db.query(
        `UPDATE analytics_monitor_items
            SET proposal_status = $2,
                task_id = COALESCE($3, task_id),
                execution_session_id = COALESCE($4, execution_session_id),
                updated_at = $5
          WHERE proposal_id = $1`,
        [input.proposalId, propStatus, input.taskId ?? null, input.executionSessionId ?? null, at],
      )

      await this.insertEventDirect({
        occurredAt: at,
        domain: 'approval',
        eventType: 'proposal.decided',
        actorKind: 'user',
        sessionId: input.executionSessionId ?? null,
        candidateId: input.candidateId ?? null,
        proposalId: input.proposalId,
        taskId: input.taskId ?? null,
        outcome: status,
        note: note ?? reason,
        payload: {
          action: input.action,
          editedByUser: input.editedByUser === true,
          editedFields: input.editedFields ?? [],
          acceptanceMode: input.acceptanceMode ?? null,
          dispatchOk: input.dispatchOk ?? null,
          dispatchCode: input.dispatchCode ?? null,
        },
      })
    })
  }

  recordAcceptanceCreated(input: {
    acceptanceId: string
    proposalId: string
    taskId?: string | null | undefined
    summary?: string | null | undefined
    createdAt: number
  }): void {
    this.enqueue(async () => {
      const pRow = (await this.db.query<{ candidate_id: string | null; title: string; risk: string; task_id: string | null }>(
        `SELECT candidate_id, title, risk, task_id FROM proposals WHERE id=$1`,
        [input.proposalId],
      )).rows[0]
      const tRow = (input.taskId ?? pRow?.task_id)
        ? (await this.db.query<{ session_ids: string[] | null; agent_id: string | null; device_id: string | null }>(
          `SELECT session_ids, agent_id, device_id FROM tasks WHERE id=$1`,
          [input.taskId ?? pRow?.task_id],
        )).rows[0]
        : undefined
      const execSession = Array.isArray(tRow?.session_ids) && tRow.session_ids.length > 0 ? tRow.session_ids[0] ?? null : null
      const now = this.now()

      await this.db.query(
        `INSERT INTO analytics_approvals(
           id, source_key, category, status, title, action, detail, risk,
           session_id, device_id, agent_id, candidate_id, proposal_id, acceptance_id, task_id,
           requested_at, updated_at
         ) VALUES ($1,$2,'acceptance_gate2','pending',$3,'delivery_acceptance',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
         ON CONFLICT (source_key) DO NOTHING`,
        [
          newId('apvrec'),
          `acceptance_gate2:${input.acceptanceId}`,
          cleanText(pRow?.title, 500),
          cleanText(input.summary, MAX_DETAIL_CHARS),
          pRow?.risk ?? null,
          execSession,
          tRow?.device_id ?? null,
          tRow?.agent_id ?? null,
          pRow?.candidate_id ?? null,
          input.proposalId,
          input.acceptanceId,
          input.taskId ?? pRow?.task_id ?? null,
          input.createdAt,
          now,
        ],
      )

      await this.db.query(
        `UPDATE analytics_monitor_items
            SET proposal_status = 'awaiting_acceptance',
                acceptance_id = $2,
                acceptance_status = 'pending',
                execution_session_id = COALESCE(execution_session_id, $3),
                updated_at = $4
          WHERE proposal_id = $1`,
        [input.proposalId, input.acceptanceId, execSession, now],
      )
    })
  }

  recordAcceptanceDecision(input: {
    acceptanceId?: string | null | undefined
    proposalId: string
    taskId?: string | null | undefined
    action: 'accept' | 'reject' | 'auto_accept'
    by: 'user' | 'system'
    note?: string | null | undefined
    reason?: string | null | undefined
    at?: number | undefined
  }): void {
    this.enqueue(async () => {
      const at = input.at ?? this.now()
      const note = cleanText(input.note, MAX_NOTE_CHARS)
      const reason = cleanText(input.reason, MAX_NOTE_CHARS)
      const status: ApprovalStatus = input.action === 'auto_accept'
        ? 'auto_approved'
        : input.action === 'accept'
          ? 'approved'
          : 'rejected'

      if (input.acceptanceId) {
        await this.db.query(
          `UPDATE analytics_approvals
              SET status = $2,
                  raw_decision = $3,
                  decided_by = $4,
                  note = COALESCE($5, note),
                  reason = COALESCE($6, reason),
                  decided_at = $7,
                  latency_ms = GREATEST(0, $7 - requested_at),
                  updated_at = $7
            WHERE source_key = $1`,
          [`acceptance_gate2:${input.acceptanceId}`, status, input.action, input.by, note, reason, at],
        )
      } else if (input.action === 'auto_accept') {
        // Auto-acceptance in sweepAcceptances may happen before a pending acceptance row is inserted.
        const pRow = (await this.db.query<{ candidate_id: string | null; title: string; risk: string; created_at: number }>(
          `SELECT candidate_id, title, risk, created_at FROM proposals WHERE id=$1`,
          [input.proposalId],
        )).rows[0]
        await this.db.query(
          `INSERT INTO analytics_approvals(
             id, source_key, category, status, raw_decision, decided_by, reason,
             title, action, risk, candidate_id, proposal_id, task_id,
             requested_at, decided_at, latency_ms, updated_at
           ) VALUES ($1,$2,'acceptance_gate2','auto_approved','auto_accept','system',$3,$4,'delivery_acceptance',$5,$6,$7,$8,$9,$9,0,$9)
           ON CONFLICT (source_key) DO UPDATE SET
             status='auto_approved', raw_decision='auto_accept', decided_by='system', reason=COALESCE($3, analytics_approvals.reason), decided_at=$9, updated_at=$9`,
          [
            newId('apvrec'),
            `acceptance_gate2:auto:${input.proposalId}`,
            reason ?? '自动验收（提案声明的条件满足）',
            cleanText(pRow?.title, 500),
            pRow?.risk ?? null,
            pRow?.candidate_id ?? null,
            input.proposalId,
            input.taskId ?? null,
            at,
          ],
        )
      }

      await this.db.query(
        `UPDATE analytics_monitor_items
            SET proposal_status = $2,
                acceptance_status = $3,
                task_state = $4,
                updated_at = $5
          WHERE proposal_id = $1`,
        [
          input.proposalId,
          input.action === 'reject' ? 'failed' : 'done',
          input.action === 'reject' ? 'rejected' : 'accepted',
          input.action === 'reject' ? 'failed' : 'done',
          at,
        ],
      )

      await this.insertEventDirect({
        occurredAt: at,
        domain: 'approval',
        eventType: input.action === 'auto_accept' ? 'acceptance.auto_accepted' : 'acceptance.decided',
        actorKind: input.by === 'user' ? 'user' : 'system',
        proposalId: input.proposalId,
        acceptanceId: input.acceptanceId ?? null,
        taskId: input.taskId ?? null,
        outcome: status,
        note: note ?? reason,
        payload: { action: input.action, by: input.by },
      })
    })
  }

  // ── 5) Super Agent Task Reviews (review_request + POST /tasks/:id/review + standalone acceptances) ────────
  recordTaskReviewRequested(input: {
    taskId?: string | null | undefined
    acceptanceId?: string | null | undefined
    title: string
    summary: string
    notificationId?: number | undefined
    sessionIds?: string[] | undefined
    agentId?: string | null | undefined
    at?: number | undefined
  }): void {
    this.enqueue(async () => {
      const at = input.at ?? this.now()
      const chiefAnchor = await findActiveChiefAnchor(this.db)
      const execSession = input.sessionIds?.[0] ?? null
      const sourceKey = input.acceptanceId
        ? `task_review:acc:${input.acceptanceId}`
        : `task_review:${input.taskId ?? 'standalone'}:${input.notificationId ?? at}`
      await this.db.query(
        `INSERT INTO analytics_approvals(
           id, source_key, category, status, title, action, detail,
           session_id, chief_session_id, agent_id, acceptance_id, task_id,
           segment_from_seq, segment_to_seq, metadata, requested_at, updated_at
         ) VALUES ($1,$2,'task_review','pending',$3,'task_review',$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$13)
         ON CONFLICT (source_key) DO NOTHING`,
        [
          newId('apvrec'),
          sourceKey,
          cleanText(input.title, 500),
          cleanText(input.summary, MAX_DETAIL_CHARS),
          execSession,
          chiefAnchor?.sessionId ?? null,
          input.agentId ?? null,
          input.acceptanceId ?? null,
          input.taskId ?? null,
          chiefAnchor?.seqFrom ?? null,
          chiefAnchor?.seqTo ?? null,
          JSON.stringify({ notificationId: input.notificationId ?? null, acceptanceId: input.acceptanceId ?? null, sessionIds: input.sessionIds ?? [] }),
          at,
        ],
      )
      await this.insertEventDirect({
        occurredAt: at,
        domain: 'approval',
        eventType: 'task_review.requested',
        actorKind: input.agentId && input.agentId !== 'chief' ? 'agent' : 'chief',
        sessionId: chiefAnchor?.sessionId ?? null,
        agentId: input.agentId ?? null,
        acceptanceId: input.acceptanceId ?? null,
        taskId: input.taskId ?? null,
        seqFrom: chiefAnchor?.seqFrom ?? null,
        seqTo: chiefAnchor?.seqTo ?? null,
        payload: { notificationId: input.notificationId ?? null, acceptanceId: input.acceptanceId ?? null },
      })
    })
  }

  recordTaskReviewDecision(input: {
    taskId?: string | null | undefined
    acceptanceId?: string | null | undefined
    title?: string | null | undefined
    decision: 'accept' | 'reject'
    note?: string | null | undefined
    notificationId?: number | undefined
    sessionIds?: string[] | undefined
    at?: number | undefined
  }): void {
    this.enqueue(async () => {
      const at = input.at ?? this.now()
      const note = cleanText(input.note, MAX_NOTE_CHARS)
      const status: ApprovalStatus = input.decision === 'accept' ? 'approved' : 'rejected'
      const pending = input.acceptanceId
        ? (await this.db.query<{ id: string }>(
            `SELECT id FROM analytics_approvals
              WHERE category='task_review' AND acceptance_id=$1 AND status='pending'
              ORDER BY requested_at DESC LIMIT 1`,
            [input.acceptanceId],
          )).rows[0]
        : input.taskId
          ? (await this.db.query<{ id: string }>(
              `SELECT id FROM analytics_approvals
                WHERE category='task_review' AND task_id=$1 AND status='pending'
                ORDER BY requested_at DESC LIMIT 1`,
              [input.taskId],
            )).rows[0]
          : undefined

      if (pending) {
        await this.db.query(
          `UPDATE analytics_approvals
              SET status=$2, raw_decision=$3, decided_by='user', note=COALESCE($4, note),
                  decided_at=$5, latency_ms=GREATEST(0, $5 - requested_at), updated_at=$5
            WHERE id=$1`,
          [pending.id, status, input.decision, note, at],
        )
      } else {
        const sourceKey = input.acceptanceId
          ? `task_review:acc:${input.acceptanceId}`
          : `task_review:${input.taskId ?? 'standalone'}:${input.notificationId ?? at}`
        await this.db.query(
          `INSERT INTO analytics_approvals(
             id, source_key, category, status, raw_decision, decided_by, note,
             title, action, session_id, acceptance_id, task_id, metadata, requested_at, decided_at, latency_ms, updated_at
           ) VALUES ($1,$2,'task_review',$3,$4,'user',$5,$6,'task_review',$7,$8,$9,$10::jsonb,$11,$11,0,$11)
           ON CONFLICT (source_key) DO UPDATE SET
             status=$3, raw_decision=$4, decided_by='user', note=COALESCE($5, analytics_approvals.note),
             decided_at=$11, updated_at=$11`,
          [
            newId('apvrec'),
            sourceKey,
            status,
            input.decision,
            note,
            cleanText(input.title, 500),
            input.sessionIds?.[0] ?? null,
            input.acceptanceId ?? null,
            input.taskId ?? null,
            JSON.stringify({ notificationId: input.notificationId ?? null, acceptanceId: input.acceptanceId ?? null }),
            at,
          ],
        )
      }

      await this.insertEventDirect({
        occurredAt: at,
        domain: 'approval',
        eventType: 'task_review.decided',
        actorKind: 'user',
        acceptanceId: input.acceptanceId ?? null,
        taskId: input.taskId ?? null,
        outcome: status,
        note,
        payload: { decision: input.decision, notificationId: input.notificationId ?? null, acceptanceId: input.acceptanceId ?? null },
      })
    })
  }

  // ── 6) Document approvals, commits, failures & reverts ────────────────────────────────────────────────────
  recordDocApprovalRequired(input: { session: string; paths: string[]; source: 'human' | 'agent' | 'sync'; at?: number | undefined }): void {
    this.enqueue(async () => {
      const at = input.at ?? this.now()
      await this.insertEventDirect({
        occurredAt: at,
        domain: 'doc',
        eventType: 'doc_approval.required',
        actorKind: input.source === 'human' ? 'user' : 'agent',
        sessionId: input.session.startsWith('ses_') ? input.session : null,
        payload: { writerSession: input.session, paths: input.paths, source: input.source },
      })
    })
  }

  recordDocApprovalGranted(input: { session: string; paths: string[]; at?: number | undefined }): void {
    this.enqueue(async () => {
      const at = input.at ?? this.now()
      const id = newId('apvrec')
      await this.db.query(
        `INSERT INTO analytics_approvals(
           id, source_key, category, status, raw_decision, decided_by,
           title, action, session_id, metadata, requested_at, decided_at, latency_ms, updated_at
         ) VALUES ($1,$2,'doc_approval','approved','approve','user',$3,$4,$5,$6::jsonb,$7,$7,0,$7)`,
        [
          id,
          `doc_approval:${id}`,
          input.paths.slice(0, 5).join(', '),
          'doc_approval',
          input.session.startsWith('ses_') ? input.session : null,
          JSON.stringify({ writerSession: input.session, paths: input.paths }),
          at,
        ],
      )
      await this.insertEventDirect({
        occurredAt: at,
        domain: 'approval',
        eventType: 'doc_approval.granted',
        actorKind: 'user',
        sessionId: input.session.startsWith('ses_') ? input.session : null,
        outcome: 'approved',
        payload: { writerSession: input.session, paths: input.paths },
      })
    })
  }

  recordDocCommit(input: {
    source: 'human' | 'agent' | 'sync'
    session: string
    changesetId: string
    paths: string[]
    withApprovalToken?: boolean | undefined
    at?: number | undefined
  }): void {
    this.enqueue(async () => {
      const at = input.at ?? this.now()
      await this.insertEventDirect({
        occurredAt: at,
        domain: 'doc',
        eventType: 'doc.committed',
        actorKind: input.source === 'human' ? 'user' : input.session === 'extract' ? 'monitor' : 'agent',
        sessionId: input.session.startsWith('ses_') ? input.session : null,
        changesetId: input.changesetId,
        outcome: 'ok',
        payload: {
          source: input.source,
          writerSession: input.session,
          paths: input.paths.slice(0, 50),
          pathCount: input.paths.length,
          withApprovalToken: input.withApprovalToken === true,
        },
        dedupeKey: `ev:doc:commit:${input.changesetId}`,
      })
    })
  }

  recordDocCommitFailed(input: {
    source: 'human' | 'agent' | 'sync'
    session: string
    code: string
    paths: string[]
    issueCodes: string[]
    at?: number | undefined
  }): void {
    this.enqueue(async () => {
      const at = input.at ?? this.now()
      await this.insertEventDirect({
        occurredAt: at,
        domain: 'doc',
        eventType: 'doc.commit_failed',
        actorKind: input.source === 'human' ? 'user' : 'agent',
        sessionId: input.session.startsWith('ses_') ? input.session : null,
        outcome: input.code,
        payload: {
          source: input.source,
          writerSession: input.session,
          code: input.code,
          paths: input.paths.slice(0, 20),
          issueCodes: input.issueCodes.slice(0, 20),
        },
      })
    })
  }

  recordDocReverted(input: {
    revertedChangesetId: string
    newChangesetId: string
    session: string
    paths: string[]
    at?: number | undefined
  }): void {
    this.enqueue(async () => {
      const at = input.at ?? this.now()
      // Automatically mark any monitor candidate or approval whose applied changeset was undone by the user!
      await this.db.query(
        `UPDATE analytics_monitor_items SET reverted_at = $2, updated_at = $2 WHERE applied_changeset_id = $1 AND reverted_at IS NULL`,
        [input.revertedChangesetId, at],
      )
      await this.db.query(
        `UPDATE analytics_approvals
            SET metadata = metadata || jsonb_build_object('revertedAt', $2::bigint, 'revertChangesetId', $3::text),
                updated_at = $2
          WHERE changeset_id = $1`,
        [input.revertedChangesetId, at, input.newChangesetId],
      )
      await this.insertEventDirect({
        occurredAt: at,
        domain: 'doc',
        eventType: 'doc.reverted',
        actorKind: 'user',
        changesetId: input.revertedChangesetId,
        outcome: 'reverted',
        payload: {
          revertedChangesetId: input.revertedChangesetId,
          newChangesetId: input.newChangesetId,
          writerSession: input.session,
          paths: input.paths.slice(0, 50),
        },
        dedupeKey: `ev:doc:revert:${input.revertedChangesetId}`,
      })
    })
  }

  // ── 7) Session lifecycle, Chief MCP tools & periodic reports ──────────────────────────────────────────────
  recordSessionLifecycle(input: {
    eventType: 'session.opened' | 'session.forked' | 'session.stopped' | 'session.archived' | 'session.deleted' | 'session.imported'
    actorKind: 'user' | 'chief' | 'system'
    sessionId: string
    deviceId?: string | null | undefined
    agentId?: string | null | undefined
    taskId?: string | null | undefined
    payload?: Record<string, unknown> | undefined
    at?: number | undefined
  }): void {
    this.enqueue(async () => {
      await this.insertEventDirect({
        occurredAt: input.at ?? this.now(),
        domain: 'session',
        eventType: input.eventType,
        actorKind: input.actorKind,
        sessionId: input.sessionId,
        deviceId: input.deviceId ?? null,
        agentId: input.agentId ?? null,
        taskId: input.taskId ?? null,
        payload: input.payload,
      })
    })
  }

  recordChiefToolCall(input: {
    tool: string
    actor: string
    actorKind: 'chief' | 'monitor' | 'reporter' | 'agent' | 'system'
    status: string
    target?: string | null | undefined
    durationMs?: number | undefined
    details?: Record<string, unknown> | undefined
    at?: number | undefined
  }): void {
    this.enqueue(async () => {
      await this.insertEventDirect({
        occurredAt: input.at ?? this.now(),
        domain: 'chief',
        eventType: 'chief.tool_called',
        actorKind: input.actorKind,
        actorId: input.actor,
        outcome: input.status,
        payload: {
          tool: input.tool,
          target: input.target ?? null,
          durationMs: input.durationMs ?? null,
          ...(input.details ?? {}),
        },
      })
    })
  }

  recordReportDelivered(input: {
    runId: string
    reportKind: string
    scopeKey: string
    workerSessionId?: string | null | undefined
    docsUpdatedCount: number
    at?: number | undefined
  }): void {
    this.enqueue(async () => {
      await this.insertEventDirect({
        occurredAt: input.at ?? this.now(),
        domain: 'report',
        eventType: 'report.delivered',
        actorKind: 'reporter',
        sessionId: input.workerSessionId ?? null,
        outcome: 'delivered',
        payload: {
          runId: input.runId,
          reportKind: input.reportKind,
          scopeKey: input.scopeKey,
          docsUpdatedCount: input.docsUpdatedCount,
        },
        dedupeKey: `ev:report:delivered:${input.runId}`,
      })
    })
  }
}
