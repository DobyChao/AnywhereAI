/**
 * Session + timeline store. Own work; recovery semantics from Agents-Anywhere docs/api/realtime.md + session-cache.md and
 * deepseek-harness session-projection (snapshot + asOfSeq), re-implemented on Postgres.
 *
 * Invariants
 *  - `session_events.seq` is assigned by the hub inside the append transaction while holding the session row lock (FOR UPDATE) => gapless, strictly
 *    increasing per session; `sessions.last_seq` is updated in the same transaction, so `last_seq = N` implies every event <= N is committed & visible.
 *  - Events are published to live subscribers only AFTER commit ("durable before visible").
 *  - Appends are idempotent by source triple (stream, seq, index): a replay after a reconnect is counted as `duplicates` and stored once.
 *  - Reads (snapshot / after / history) run in one REPEATABLE READ READ ONLY transaction so the watermark and the rows agree.
 */
import { ProtocolError, LIMITS, QUEUE_LIMIT, formatCursor, sanitizePgText, sanitizePgValue, type SessionEvent, type SessionEventDraft, type SessionMeta, type SessionQueueState,
  type SnapshotResponse, type EventsAfterResponse, type SnapshotRequiredReason, type JsonValue, type PendingRequestSummary, type ApprovalOption, type AppQuestion,
  type SlashCommandDecl, type AgentModeDecl } from '@anywhereai/protocol'
import type { Db, Tx } from '../db/pool.ts'
import type { Log } from '../util/logger.ts'
import { KeyedQueue } from '../util/sync.ts'
import { newId } from '../util/ids.ts'
import { rowToEvent, rowToMeta, sourceKey, splitDraft, isEngineTitle, type EventRow, type SessionRow, type TitleSource } from './rows.ts'
import { applyEvent, deriveState, extractTurnReason, type DerivedState } from './derive.ts'
import { pickDeepestProject } from '../projects/paths.ts'

export interface CommitInfo { sessionId: string; events: SessionEvent[]; meta: SessionMeta }
export interface StoreListener {
  onEvents?(c: CommitInfo): void
  onMeta?(meta: SessionMeta): void
  onQueue?(q: SessionQueueState): void
  onReset?(sessionId: string, resetSeq: number): void
}

export interface StoreConfig { catchupMaxEvents: number; now?: () => number }

export interface AppendResult { lastSeq: number; accepted: number; duplicates: number }

export interface SessionListFilter { deviceId?: string | undefined; agentId?: string | undefined; projectId?: string | undefined; state?: string | undefined; includeHidden?: boolean | undefined; limit: number; before?: number | undefined
  /** Worker sessions are extra conversations: they never appear in an ordinary list unless explicitly asked for. */
  includeWorker?: boolean | undefined }

const SESSION_COLS = `id, agent_id, device_id, title, title_source, model, effort, cwd, git_common_dir, engine_ref, state, started_by, writes, task_id, queued_count, privacy, kind, parent_session_id,
  no_project, permission_mode, worker, turn_count, turn_active, last_seq, reset_seq, last_source, pending_requests, queue, queue_revision, created_at, last_at, last_read_at, last_unread_at, last_turn_reason, last_preview,
  plan_mode, mode_id, available_modes, commands, project_id, project_pin, working_mode, background_tasks, bot_id, execution_mode, executor_kind, rebound_at, rebound_switch_id,
  last_human_turn_at, human_lease_until, human_presence_mode, last_human_stopped_at`

/**
 * Columns returned by `GET /api/v1/sessions` list queries: omits the heavy `commands` catalog (often 10–30 KB of
 * repeated JSONB per row) so a 100-session page stays ~30–50 KB instead of 600 KB–1.5 MB. Single-session endpoints
 * (`GET /api/v1/sessions/:id`, `/snapshot`, `/commands`) continue to select `SESSION_COLS` with full `commands`.
 */
const LIST_COLS = `id, agent_id, device_id, title, title_source, model, effort, cwd, git_common_dir, engine_ref, state, started_by, writes, task_id, queued_count, privacy, kind, parent_session_id,
  no_project, permission_mode, worker, turn_count, turn_active, last_seq, reset_seq, last_source, pending_requests, queue, queue_revision, created_at, last_at, last_read_at, last_unread_at, last_turn_reason, last_preview,
  plan_mode, mode_id, available_modes, project_id, project_pin, working_mode, background_tasks, bot_id, execution_mode, executor_kind, rebound_at, rebound_switch_id,
  last_human_turn_at, human_lease_until, human_presence_mode, last_human_stopped_at`

/**
 * Columns the per-batch append needs. The slash-command / mode catalogs (often 10–30 KB of JSONB) and the queue are left
 * out: a streaming turn appends many small batches, and reading + JSON-parsing the catalogs under the row lock each time
 * was most of the per-batch cost. They are loaded only when a batch changes them or when a full `onMeta` is emitted.
 */
const APPEND_COLS = `id, agent_id, device_id, title, title_source, model, effort, cwd, git_common_dir, engine_ref, state, started_by, writes, task_id, queued_count, privacy, kind, parent_session_id,
  no_project, permission_mode, worker, turn_count, turn_active, last_seq, reset_seq, last_source, pending_requests, queue_revision, created_at, last_at, last_read_at, last_unread_at, last_turn_reason, last_preview,
  plan_mode, mode_id, project_id, project_pin, working_mode, background_tasks, bot_id, execution_mode, executor_kind, rebound_at, rebound_switch_id,
  last_human_turn_at, human_lease_until, human_presence_mode, last_human_stopped_at`

/** Streaming kinds whose batches may leave the indexed `last_at` untouched for up to LAST_AT_COALESCE_MS (so the row update can be HOT). */
const STREAMING_KINDS = new Set(['text_delta', 'tool_call_input_delta'])
const LAST_AT_COALESCE_MS = 1000

/**
 * Passive metadata / lifecycle / bookkeeping events that never represent new conversation activity
 * and must NEVER bump `sessions.last_at` (nor trigger unread indicators), e.g. startup eager-resume
 * `mode_changed` / `commands_updated` / `session_linked`, usage reports, or doc write receipts.
 */
const PASSIVE_META_KINDS = new Set([
  'commands_updated',
  'mode_changed',
  'state_changed',
  'session_linked',
  'usage',
  'model',
  'effort',
  'service_tier',
  'goal_changed',
  'doc_written',
  'app_request_cancelled',
  'released',
  'unknown_runtime_event',
])

const SILENT_NO_REPLY_RE = /^\[(?:NO_REPLY|PASS)\](?:[^\s\p{P}\p{S}]?[\s\p{P}\p{S}]*)$/iu
const isSilentNoReplyText = (s: string): boolean => {
  const clean = s.trim().replace(/^`+|`+$/g, '').trim()
  return SILENT_NO_REPLY_RE.test(clean)
}

function isPassiveActivityEvent(d: SessionEventDraft, turnActive: boolean): boolean {
  if (PASSIVE_META_KINDS.has(d.kind)) return true
  if (!turnActive) {
    if (Array.isArray(d.agentPath) && d.agentPath.length > 0) return true
    if (d.kind === 'task_started' || d.kind === 'task_updated' || d.kind === 'task_ended') return true
    if (d.kind === 'notice') return true
  }
  return false
}

function isAbortedHubReconcileEvent(d: SessionEventDraft): boolean {
  if (d.kind === 'task_ended' || d.kind === 'tool_call_ended' || d.kind === 'app_request_cancelled' || d.kind === 'notice' || d.kind === 'state_changed') {
    return true
  }
  if (d.kind === 'turn_ended') {
    return extractTurnReason({
      kind: d.kind,
      agentPath: d.agentPath,
      reason: (d as { reason?: unknown }).reason,
      outcome: (d as { outcome?: unknown }).outcome,
    }) === 'cancelled'
  }
  return false
}

interface TurnTextState {
  sawVisibleText: boolean
  sawSilent: boolean
  lastTextWasSilent: boolean
  startedInMemory: boolean
}

const PRE_TURN_CTX_RE = /^\s*\[Anywhere Pre-Turn Context\]\r?\n[\s\S]*?\r?\n\[\/Anywhere Pre-Turn Context\](?:\r?\n)*/
const stripPreTurnContext = (s: string): string => {
  let out = s
  while (PRE_TURN_CTX_RE.test(out)) out = out.replace(PRE_TURN_CTX_RE, '')
  return out
}
const collapsePreview = (s: string): string => stripPreTurnContext(s).replace(/\s+/g, ' ').trim().slice(0, 140).trimEnd()

/** One open approval/question, resolved from the durable session row plus its `app_request` events (bugfix-contract §3.3). */
export interface InboxItem {
  sessionId: string; agentId: string; deviceId?: string
  requestId: string; kind: 'approval' | 'question' | 'unknown'
  action?: string; detail?: string
  options?: ApprovalOption[]
  questions?: AppQuestion[]
  persistent?: boolean
  askedAt: number
  title?: string
}

export interface ForkTimelineRow {
  seq: number
  agent_path: unknown
  kind: string
  payload?: unknown
  received_at: number
}

export interface ForkTimelineSelection {
  rows: ForkTimelineRow[]
  cutSeq: number | undefined
  cutAt: number | undefined
  cutCompletedTurns: number
  totalCompletedTurns: number
  hasOpenTurn: boolean
  lastEndSeq: number
  lastEndAt: number | undefined
  historicalCut: boolean
}

const FORK_CONVERSATION_EVENT_KINDS = new Set([
  'user_message',
  'turn_started',
  'turn_ended',
  'text_delta',
  'message',
  'tool_call_started',
  'tool_call_ended',
  'reasoning',
])

/**
 * Pure selection of the exact displayable source events that belong in a forked session.
 * Shared by `hub.forkSession` (before calling `node.session.fork`) and `store.copyForkTimeline`
 * so the engine cutoff and platform timeline cutoff always agree to the exact root turn & event seq.
 */
export function selectForkTimelineRows(
  all: readonly ForkTimelineRow[],
  opts: { upToAt?: number | undefined; upToSeq?: number | undefined } = {},
): ForkTimelineSelection {
  const isRoot = (r: ForkTimelineRow): boolean => Array.isArray(r.agent_path) && r.agent_path.length === 0
  const scanRootTurns = (
    list: readonly ForkTimelineRow[],
  ): { openRootTurn: boolean; openStartSeq: number | undefined; lastEndSeq: number | undefined; lastEndAt: number | undefined; completedTurns: number } => {
    let openRootTurn = false
    let openStartSeq: number | undefined
    let lastEndSeq: number | undefined
    let lastEndAt: number | undefined
    let completedTurns = 0
    for (const r of list) {
      if (!isRoot(r)) continue
      if (r.kind === 'turn_started') {
        if (!openRootTurn) openStartSeq = r.seq
        openRootTurn = true
      } else if (r.kind === 'turn_ended') {
        openRootTurn = false
        openStartSeq = undefined
        lastEndSeq = r.seq
        lastEndAt = r.received_at
        completedTurns += 1
      }
    }
    return { openRootTurn, openStartSeq, lastEndSeq, lastEndAt, completedTurns }
  }
  const dropUnclosedTail = (
    list: readonly ForkTimelineRow[],
    st: { openStartSeq: number | undefined; lastEndSeq: number | undefined },
  ): ForkTimelineRow[] => {
    if (st.lastEndSeq !== undefined) return list.filter((r) => r.seq <= st.lastEndSeq!)
    if (st.openStartSeq !== undefined) return list.filter((r) => r.seq < st.openStartSeq!)
    return [...list]
  }

  const fullState = scanRootTurns(all)
  let rows: ForkTimelineRow[] = [...all]

  if (opts.upToSeq !== undefined) {
    if (opts.upToSeq <= 0) {
      rows = []
    } else {
      const cut = all.filter((r) => r.seq <= opts.upToSeq!)
      const last = cut.at(-1)
      if (last === undefined) {
        rows = []
      } else {
        const st = scanRootTurns(cut)
        if (!st.openRootTurn) {
          rows = cut
        } else {
          let end: ForkTimelineRow | undefined
          for (const r of all) {
            if (r.seq <= last.seq || !isRoot(r)) continue
            if (r.kind === 'turn_ended') {
              end = r
              break
            }
            if (r.kind === 'turn_started') break
          }
          rows = end ? all.filter((r) => r.seq <= end.seq) : dropUnclosedTail(cut, st)
        }
      }
    }
  } else if (opts.upToAt !== undefined) {
    const cut = all.filter((r) => r.received_at <= opts.upToAt!)
    const last = cut.at(-1)
    if (last === undefined) {
      rows = []
    } else {
      const st = scanRootTurns(cut)
      if (!st.openRootTurn) {
        rows = cut
      } else {
        let end: ForkTimelineRow | undefined
        for (const r of all) {
          if (r.seq <= last.seq || !isRoot(r)) continue
          if (r.kind === 'turn_ended') {
            end = r
            break
          }
          if (r.kind === 'turn_started') break
        }
        rows = end ? all.filter((r) => r.seq <= end.seq) : dropUnclosedTail(cut, st)
      }
    }
  } else if (fullState.openRootTurn) {
    rows = dropUnclosedTail(all, fullState)
  }

  const cutState = scanRootTurns(rows)
  const cutSeq = rows.at(-1)?.seq
  const cutAt = rows.at(-1)?.received_at
  const hasExplicitCut = opts.upToSeq !== undefined || opts.upToAt !== undefined
  const hasSubsequentConversation = cutSeq === undefined
    ? all.some((r) => FORK_CONVERSATION_EVENT_KINDS.has(r.kind))
    : all.some((r) => r.seq > cutSeq && FORK_CONVERSATION_EVENT_KINDS.has(r.kind))
  const historicalCut = hasExplicitCut && (cutState.completedTurns < fullState.completedTurns || hasSubsequentConversation)

  return {
    rows,
    cutSeq,
    cutAt,
    cutCompletedTurns: cutState.completedTurns,
    totalCompletedTurns: fullState.completedTurns,
    hasOpenTurn: fullState.openRootTurn,
    lastEndSeq: fullState.lastEndSeq ?? 0,
    lastEndAt: fullState.lastEndAt,
    historicalCut,
  }
}

export class SessionStore {
  private readonly lanes = new KeyedQueue()
  private readonly listeners = new Set<StoreListener>()
  private readonly textStreams = new Map<string, { messageId?: string | undefined; buf: string }>()
  private readonly turnTextStates = new Map<string, TurnTextState>()
  /** Bumped whenever a session's stored events are deleted or renumbered (reset, fork copy); see `timelineEpoch`. */
  private readonly timelineEpochs = new Map<string, number>()
  /** Highest known applied queue revision per session+device so duplicate/stale pushes skip `lanes.run` + DB locks. */
  private readonly lastQueueRevisions = new Map<string, { deviceId: string; revision: number }>()
  private readonly now: () => number
  readonly stats = { appended: 0, duplicates: 0, appendBatches: 0 }

  readonly db: Db
  readonly log: Log
  readonly cfg: StoreConfig
  constructor(db: Db, log: Log, cfg: StoreConfig) { this.db = db; this.log = log; this.cfg = cfg; this.now = cfg.now ?? Date.now }

  addListener(l: StoreListener): () => void { this.listeners.add(l); return () => this.listeners.delete(l) }
  private emit<K extends keyof StoreListener>(k: K, ...args: Parameters<NonNullable<StoreListener[K]>>): void {
    for (const l of this.listeners) {
      try { (l[k] as ((...a: unknown[]) => void) | undefined)?.(...args) } catch (e) { this.log.error({ err: (e as Error).message, hook: k }, 'store listener failed') }
    }
  }
  get laneCount(): number { return this.lanes.size }

  // ── sessions ────────────────────────────────────────────────────────────────────────────────────────────────
  async getRow(id: string, q?: Tx): Promise<SessionRow | undefined> {
    const r = q ? await q.query<SessionRow>(`SELECT ${SESSION_COLS} FROM sessions WHERE id=$1`, [id]) : await this.db.query<SessionRow>(`SELECT ${SESSION_COLS} FROM sessions WHERE id=$1`, [id])
    return r.rows[0]
  }
  /**
   * In-process counter that changes whenever a session's stored events are deleted or renumbered. Between two equal
   * values the session's events are append-only, so a cached scan result up to some `last_seq` stays valid.
   */
  timelineEpoch(sessionId: string): number { return this.timelineEpochs.get(sessionId) ?? 0 }
  private bumpTimelineEpoch(sessionId: string): void { this.timelineEpochs.set(sessionId, (this.timelineEpochs.get(sessionId) ?? 0) + 1) }

  /** Rows for many ids in one query (missing ids are absent from the map). */
  async getRows(ids: readonly string[]): Promise<Map<string, SessionRow>> {
    const out = new Map<string, SessionRow>()
    if (ids.length === 0) return out
    const r = await this.db.query<SessionRow>(`SELECT ${SESSION_COLS} FROM sessions WHERE id = ANY($1::text[])`, [[...new Set(ids)]])
    for (const row of r.rows) out.set(row.id, row)
    return out
  }
  async getMeta(id: string): Promise<SessionMeta | undefined> { const r = await this.getRow(id); return r ? rowToMeta(r) : undefined }

  /** Row the caller may see/act on; a session owned by another device is reported as not found (no existence leak to devices). */
  async requireOwned(deviceId: string, sessionId: string, c?: Tx): Promise<SessionRow> {
    const r = await this.getRow(sessionId, c)
    if (!r || r.device_id !== deviceId) throw new ProtocolError('E_SESSION_NOT_FOUND', 'session not found')
    return r
  }
  async require(sessionId: string): Promise<SessionRow> {
    const r = await this.getRow(sessionId)
    if (!r) throw new ProtocolError('E_SESSION_NOT_FOUND', 'session not found')
    return r
  }

  /** Resolve deepest matching non-archived project on `deviceId` for a normal non-worker non-bot session. */
  async resolveAutoProjectInTx(
    c: Tx,
    deviceId: string,
    agentId: string,
    cwd: string | null,
    noProject: boolean,
    kind: string,
    worker: boolean,
    lockedProjects?: Array<{ id: string; root_path: string; legacy_root_paths?: unknown }>,
    gitCommonDir?: string | null,
  ): Promise<string | null> {
    if (worker || kind !== 'normal' || noProject || !cwd) return null
    if (agentId === 'chief' || agentId === 'ag_monitor' || agentId === 'ag_reporter') return null
    const dev = (await c.query<{ node_hello: { agents?: { id: string; kind: string }[] } | null }>(
      `SELECT node_hello FROM devices WHERE id=$1`,
      [deviceId],
    )).rows[0]
    const decl = dev?.node_hello?.agents?.find((a) => a.id === agentId)
    if (decl && (decl.kind === 'super' || decl.kind === 'server-bot')) return null
    const botCheck = (await c.query<{ id: string }>(
      `SELECT id FROM projects WHERE bot_agent_id=$1 LIMIT 1`,
      [agentId],
    )).rows[0]
    if (botCheck) return null
    const projects = lockedProjects ?? (await c.query<{ id: string; root_path: string; legacy_root_paths: unknown }>(
      `SELECT id, root_path, legacy_root_paths FROM projects WHERE device_id=$1 AND status <> 'archived' ORDER BY id FOR SHARE`,
      [deviceId],
    )).rows
    return pickDeepestProject(projects, cwd, gitCommonDir ? [gitCommonDir] : undefined)?.id ?? null
  }

  /**
   * Create/update a session reported by its device. State is derived by the hub; only an explicit device-side `archived` is honoured.
   * Titles: the hub owns them (bugfix-contract §3.7) - a device may only propose one while the title is still `default`/`auto`; it is then adopted as
   * `engine`. A user-renamed title (`user`) is never overwritten by a device. `model`/`effort` are runtime facts and are stored when reported.
   */
  async upsertSession(
    deviceId: string,
    rawMeta: SessionMeta,
    leases?: { acquire(c: Tx, deviceId: string, cwd: string, sessionId: string, title: string): Promise<void>; release(c: Tx, sessionId: string, reason: string): Promise<void> },
    rawConfigure?: { title?: string | undefined; permissionMode?: 'read'|'write'|'full'|undefined; model?: string | null | undefined; effort?: string | null | undefined; cwd?: string | null | undefined; noProject?: boolean | undefined; planMode?: boolean | null | undefined; modeId?: string | null | undefined },
    projectOverride?: { projectId: string | null; pin: 'auto' | 'manual' | 'detached' },
  ): Promise<SessionMeta> {
    const m = sanitizePgValue(rawMeta)
    const configure = rawConfigure ? sanitizePgValue(rawConfigure) : undefined
    const t = this.now()
    const engineTitle = isEngineTitle(m.title) ? m.title : undefined
    const incomingSource: TitleSource | undefined = m.titleSource
    const out = await this.lanes.run(m.id, () => this.db.tx(async (c) => {
      // Maintain strict `projects -> sessions` lock order to prevent AB-BA deadlocks with project archival.
      let lockedProjects: Array<{ id: string; root_path: string; legacy_root_paths?: unknown }> | undefined
      if (projectOverride !== undefined) {
        if (projectOverride.projectId !== null) {
          const proj = (
            await c.query<{ id: string; status: string }>(
              `SELECT id, status FROM projects WHERE id = $1 FOR SHARE`,
              [projectOverride.projectId],
            )
          ).rows[0]
          if (!proj || proj.status === 'archived') {
            throw new ProtocolError('E_CONFLICT', 'project is archived or not found', {
              projectId: projectOverride.projectId,
            })
          }
        }
      } else {
        lockedProjects = (
          await c.query<{ id: string; root_path: string; legacy_root_paths: unknown }>(
            `SELECT id, root_path, legacy_root_paths FROM projects WHERE device_id=$1 AND status <> 'archived' ORDER BY id FOR SHARE`,
            [deviceId],
          )
        ).rows
      }
      const cur = (await c.query<SessionRow>(`SELECT ${SESSION_COLS} FROM sessions WHERE id=$1 FOR UPDATE`, [m.id])).rows[0]
      if (cur && cur.device_id !== deviceId) throw new ProtocolError('E_SESSION_BOUND_ELSEWHERE', 'session belongs to another device')
      const wantWrites = m.writes && m.cwd !== undefined
      if (!cur) {
        const src: TitleSource = incomingSource ?? (engineTitle !== undefined ? 'engine' : 'default')
        const title = incomingSource === 'user' ? m.title : engineTitle ?? m.title ?? ''
        const createdAt = m.createdAt ?? t
        await c.query(
          `INSERT INTO sessions(id, agent_id, device_id, title, title_source, cwd, git_common_dir, engine_ref, state, started_by, writes, task_id, privacy, kind, parent_session_id, model, effort, created_at, last_at, last_read_at, worker, plan_mode, mode_id, available_modes, commands)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,false,$11,$12,$13,$14,$15,$16,$17,$17,$18,$19,$20,$21,$22::jsonb,$23::jsonb)`,
          [m.id, m.agentId, deviceId, title, src, m.cwd ?? null, m.gitCommonDir ?? null, m.engineRef ?? null, m.state === 'archived' ? 'archived' : 'idle', m.startedBy, m.taskId ?? null,
            m.privacy ?? 'normal', m.kind ?? 'normal', m.parentSessionId ?? null, m.model ?? null, m.effort ?? null, createdAt,
            m.startedBy === 'you' ? createdAt : 0, m.worker === true,
            typeof m.planMode === 'boolean' ? m.planMode : null, m.modeId || null,
            m.availableModes !== undefined ? JSON.stringify(m.availableModes) : null,
            m.commands !== undefined ? JSON.stringify(m.commands) : null])
      } else {
        const archived = cur.state === 'archived' || m.state === 'archived'
        const curSource: TitleSource = cur.title_source ?? 'default'
        // Engine names may be REFINED (DSH first-prompt fallback → LLM title, Codex rename): an engine title may replace
        // default/auto/engine, but never a user rename.
        const adopt = engineTitle !== undefined && curSource !== 'user' && (incomingSource === 'engine' || incomingSource === 'auto' || curSource === 'default' || curSource === 'auto')
        const title = incomingSource === 'user' ? m.title : adopt ? (engineTitle as string) : cur.title
        const titleSource: TitleSource = incomingSource === 'user' ? 'user' : adopt ? (incomingSource === 'auto' ? 'auto' : 'engine') : curSource
        const nextPrivacy = m.privacy ?? cur.privacy
        await c.query(
          `UPDATE sessions SET agent_id=$2, title=$3, title_source=$4, cwd=COALESCE($5,cwd), git_common_dir=COALESCE($6,git_common_dir), engine_ref=COALESCE($7,engine_ref), task_id=COALESCE($8,task_id), privacy=$9,
                  last_preview=CASE WHEN $9 = 'normal' THEN last_preview ELSE NULL END,
                  model=COALESCE($10,model), effort=COALESCE($11,effort), state=$12, last_at=GREATEST(last_at,$13), worker=worker OR $14,
                  plan_mode=COALESCE($15::boolean, plan_mode), mode_id=COALESCE($16::text, mode_id),
                  available_modes=COALESCE($17::jsonb, available_modes), commands=COALESCE($18::jsonb, commands) WHERE id=$1`,
          [m.id, m.agentId, title, titleSource, m.cwd ?? null, m.gitCommonDir ?? null, m.engineRef ?? null, m.taskId ?? null, nextPrivacy,
            m.model ?? null, m.effort ?? null, archived ? 'archived' : cur.state, m.lastAt ?? cur.last_at, m.worker === true,
            typeof m.planMode === 'boolean' ? m.planMode : null, m.modeId || null,
            m.availableModes !== undefined ? JSON.stringify(m.availableModes) : null,
            m.commands !== undefined ? JSON.stringify(m.commands) : null])
      }
      if(m.noProject!==undefined)await c.query('UPDATE sessions SET no_project=$2 WHERE id=$1',[m.id,m.noProject])
      if(m.permissionMode)await c.query('UPDATE sessions SET permission_mode=$2 WHERE id=$1',[m.id,m.permissionMode])
      if (leases) {
        const archivedNow = (cur?.state === 'archived') || m.state === 'archived'
        if (wantWrites && !archivedNow) { await leases.acquire(c, deviceId, m.cwd as string, m.id, m.title); await c.query(`UPDATE sessions SET writes=true WHERE id=$1`, [m.id]) }
        else { await leases.release(c, m.id, archivedNow ? 'archived' : 'manual'); await c.query(`UPDATE sessions SET writes=false WHERE id=$1`, [m.id]) }
      }
      if (configure) {
        const sets: string[] = []; const v: unknown[] = []
        const put = (sql: string, val: unknown): void => { v.push(val); sets.push(sql.replace('?', `$${v.length + 1}`)) }
        if (configure.title !== undefined) { put('title = ?', configure.title); put('title_source = ?', 'user') }
        if (configure.model !== undefined) put('model = ?', configure.model)
        if (configure.effort !== undefined) put('effort = ?', configure.effort)
        if (configure.cwd !== undefined) put('cwd = ?', configure.cwd)
        if (configure.noProject !== undefined) put('no_project = ?', configure.noProject)
        if (configure.permissionMode !== undefined) put('permission_mode = ?', configure.permissionMode)
        if (configure.planMode !== undefined) put('plan_mode = ?', configure.planMode)
        if (configure.modeId !== undefined && configure.modeId !== '') put('mode_id = ?', configure.modeId)
        if (sets.length > 0) await c.query(`UPDATE sessions SET ${sets.join(', ')} WHERE id=$1`, [m.id, ...v])
      }
      const after = (await this.getRow(m.id, c)) as SessionRow
      let nextProjectId = after.project_id ?? null
      let nextProjectPin = after.project_pin ?? 'auto'
      if (projectOverride !== undefined) {
        nextProjectId = projectOverride.projectId
        nextProjectPin = projectOverride.pin
        await c.query(`UPDATE sessions SET project_id=$2, project_pin=$3 WHERE id=$1`, [m.id, nextProjectId, nextProjectPin])
      } else if (!cur || nextProjectPin === 'auto') {
        nextProjectId = await this.resolveAutoProjectInTx(
          c,
          deviceId,
          after.agent_id,
          after.cwd,
          after.no_project === true,
          after.kind,
          after.worker === true,
          lockedProjects,
          after.git_common_dir ?? null,
        )
        if (nextProjectId !== (after.project_id ?? null)) {
          await c.query(`UPDATE sessions SET project_id=$2 WHERE id=$1`, [m.id, nextProjectId])
        }
      }
      await c.query(`UPDATE session_digest_head SET project_id=$2 WHERE session_id=$1`, [m.id, nextProjectId])
      return rowToMeta((await this.getRow(m.id, c)) as SessionRow)
    }))
    this.emit('onMeta', out)
    return out
  }

  /** Rename by hand: the title becomes the user's (`titleSource='user'`) and no device may replace it afterwards. */
  async patchTitle(sessionId: string, title: string): Promise<SessionMeta> {
    const cleanTitle = sanitizePgText(title)
    const meta = await this.lanes.run(sessionId, () => this.db.tx(async (c) => {
      const cur = (await c.query<SessionRow>(`SELECT ${SESSION_COLS} FROM sessions WHERE id=$1 FOR UPDATE`, [sessionId])).rows[0]
      if (!cur) throw new ProtocolError('E_SESSION_NOT_FOUND', 'session not found')
      await c.query(`UPDATE sessions SET title=$2, title_source='user' WHERE id=$1`, [sessionId, cleanTitle])
      return rowToMeta((await this.getRow(sessionId, c)) as SessionRow)
    }))
    this.emit('onMeta', meta)
    return meta
  }

  /** Advance the cross-device read watermark monotonically and fan out updated meta to all connected clients. */
  async markRead(sessionId: string, readAt?: number): Promise<SessionMeta> {
    const out = await this.lanes.run(sessionId, () => this.db.tx(async (c) => {
      const cur = (await c.query<SessionRow>(`SELECT ${SESSION_COLS} FROM sessions WHERE id=$1 FOR UPDATE`, [sessionId])).rows[0]
      if (!cur) throw new ProtocolError('E_SESSION_NOT_FOUND', 'session not found')
      const curUnread = Number(cur.last_unread_at ?? 0)
      const ceiling = Math.max(this.now(), cur.last_at, Number.isFinite(curUnread) ? curUnread : 0)
      const requested = typeof readAt === 'number' && Number.isFinite(readAt) && readAt > 0
        ? Math.min(Math.trunc(readAt), ceiling)
        : ceiling
      const prevReadAt = Number(cur.last_read_at ?? 0) || 0
      const nextReadAt = Math.max(prevReadAt, requested)
      if (nextReadAt <= prevReadAt) return { changed: false, meta: rowToMeta(cur) }
      await c.query(`UPDATE sessions SET last_read_at = GREATEST(last_read_at, $2) WHERE id=$1`, [sessionId, nextReadAt])
      return { changed: true, meta: rowToMeta({ ...cur, last_read_at: nextReadAt }) }
    }))
    if (out.changed) this.emit('onMeta', out.meta)
    return out.meta
  }

  /** Determine whether a session row belongs to a permanent Bot (Chief, Project Keeper, Custom Bot, or builtin worker). */
  private async isBotSessionInTx(c: Tx, cur: SessionRow): Promise<boolean> {
    if (cur.bot_id != null && cur.bot_id !== '') return true
    if (cur.agent_id === 'chief' || cur.agent_id === 'ag_monitor' || cur.agent_id === 'ag_reporter') return true
    const projHit = (await c.query<{ id: string }>(
      `SELECT id FROM projects WHERE bot_session_id=$1 OR bot_agent_id=$2 LIMIT 1`,
      [cur.id, cur.agent_id],
    )).rows[0]
    if (projHit) return true
    if (cur.device_id) {
      const dev = (await c.query<{ node_hello: { agents?: { id: string; kind: string }[] } | null }>(
        `SELECT node_hello FROM devices WHERE id=$1`,
        [cur.device_id],
      )).rows[0]
      const decl = dev?.node_hello?.agents?.find((a) => a.id === cur.agent_id)
      if (decl && (decl.kind === 'super' || decl.kind === 'server-bot')) return true
    }
    return false
  }

  /**
   * Recover root-turn text classification from `session_events` when `turn_ended` arrives for a turn that started
   * before this Hub process booted (rare mid-turn restart case). Uses the partial index `session_events_root_turn_ended`.
   */
  private async inspectPersistedTurnTextInTx(c: Tx, sessionId: string): Promise<{ sawVisibleText: boolean; sawSilent: boolean; lastTextWasSilent: boolean }> {
    const prevEnd = (await c.query<{ max_seq: string | number | null }>(
      `SELECT MAX(seq) AS max_seq FROM session_events WHERE session_id=$1 AND agent_path='[]'::jsonb AND kind='turn_ended'`,
      [sessionId],
    )).rows[0]
    const afterSeq = prevEnd?.max_seq != null ? Number(prevEnd.max_seq) : 0
    const rows = (await c.query<{ kind: string; payload: Record<string, unknown> }>(
      `SELECT kind, payload
         FROM session_events
        WHERE session_id=$1 AND seq > $2 AND agent_path='[]'::jsonb
          AND kind IN ('turn_started', 'tool_call_started', 'text_delta', 'text_end')
        ORDER BY seq ASC`,
      [sessionId, afterSeq],
    )).rows
    let sawVisibleText = false
    let sawSilent = false
    let lastTextWasSilent = false
    let buf: { messageId?: string | undefined; text: string } | undefined
    const flush = (): void => {
      if (!buf) return
      const trimmed = buf.text.trim()
      if (trimmed !== '') {
        if (isSilentNoReplyText(trimmed)) {
          sawSilent = true
          lastTextWasSilent = true
        } else {
          sawVisibleText = true
          lastTextWasSilent = false
        }
      }
      buf = undefined
    }
    for (const r of rows) {
      if (r.kind === 'turn_started') {
        buf = undefined
        sawVisibleText = false
        sawSilent = false
        lastTextWasSilent = false
      } else if (r.kind === 'tool_call_started' || r.kind === 'text_end') {
        flush()
      } else if (r.kind === 'text_delta') {
        const msgId = typeof r.payload?.['messageId'] === 'string' ? (r.payload['messageId'] as string) : undefined
        const text = typeof r.payload?.['text'] === 'string' ? (r.payload['text'] as string) : ''
        if (buf && msgId !== undefined && buf.messageId !== undefined && buf.messageId !== msgId) flush()
        if (!buf) buf = { messageId: msgId, text: '' }
        else if (msgId !== undefined && buf.messageId === undefined) buf.messageId = msgId
        if (buf.text.length < 600) buf.text += text
      }
    }
    flush()
    return { sawVisibleText, sawSilent, lastTextWasSilent }
  }

  /**
   * Persist the outcome of `node.session.configure` (bugfix-contract §3.2): the fields the user asked for are authoritative, so `null` clears a value
   * back to the engine default instead of being ignored (an upsert can only fill values in).
   */
  async applyConfigure(sessionId: string, rawFields: { permissionMode?: 'read'|'write'|'full'|undefined; model?: string | null | undefined; effort?: string | null | undefined; cwd?: string | null | undefined; noProject?: boolean | undefined; planMode?: boolean | null | undefined; modeId?: string | null | undefined }, meta?: SessionMeta): Promise<SessionMeta> {
    const f = sanitizePgValue(rawFields)
    const sets: string[] = []; const v: unknown[] = []
    const put = (sql: string, val: unknown): void => { v.push(val); sets.push(sql.replace('?', `$${v.length + 1}`)) }
    if (f.model !== undefined) put('model = ?', f.model)
    if (f.effort !== undefined) put('effort = ?', f.effort)
    if (f.cwd !== undefined) put('cwd = ?', f.cwd)
    if (f.noProject !== undefined) put('no_project = ?', f.noProject)
    if (f.permissionMode !== undefined) {
      put('permission_mode = ?', f.permissionMode)
      put('writes = ?', f.permissionMode !== 'read')
    }
    if (f.planMode !== undefined) put('plan_mode = ?', f.planMode)
    if (f.modeId !== undefined && f.modeId !== '') put('mode_id = ?', f.modeId)
    if (sets.length === 0 && meta === undefined) return this.require(sessionId).then((r) => rowToMeta(r))
    const out = await this.lanes.run(sessionId, () => this.db.tx(async (c) => {
      let lockedProjects: Array<{ id: string; root_path: string }> | undefined
      if (f.cwd !== undefined || f.noProject !== undefined) {
        const pre = (await c.query<{ device_id: string | null }>(`SELECT device_id FROM sessions WHERE id=$1`, [sessionId])).rows[0]
        if (pre?.device_id) {
          lockedProjects = (
            await c.query<{ id: string; root_path: string }>(
              `SELECT id, root_path FROM projects WHERE device_id=$1 AND status <> 'archived' ORDER BY id FOR SHARE`,
              [pre.device_id],
            )
          ).rows
        }
      }
      const cur = (await c.query<SessionRow>(`SELECT ${SESSION_COLS} FROM sessions WHERE id=$1 FOR UPDATE`, [sessionId])).rows[0]
      if (!cur) throw new ProtocolError('E_SESSION_NOT_FOUND', 'session not found')
      if (sets.length > 0) await c.query(`UPDATE sessions SET ${sets.join(', ')} WHERE id=$1`, [sessionId, ...v])
      if ((f.cwd !== undefined || f.noProject !== undefined) && (cur.project_pin ?? 'auto') === 'auto') {
        const after = (await this.getRow(sessionId, c)) as SessionRow
        const nextProjectId = after.device_id
          ? await this.resolveAutoProjectInTx(
              c,
              after.device_id,
              after.agent_id,
              after.cwd,
              after.no_project === true,
              after.kind,
              after.worker === true,
              lockedProjects,
            )
          : null
        if (nextProjectId !== (after.project_id ?? null)) {
          await c.query(`UPDATE sessions SET project_id=$2 WHERE id=$1`, [sessionId, nextProjectId])
        }
        await c.query(`UPDATE session_digest_head SET project_id=$2 WHERE session_id=$1`, [sessionId, nextProjectId])
      }
      return rowToMeta((await this.getRow(sessionId, c)) as SessionRow)
    }))
    this.emit('onMeta', out)
    return out
  }

  /** Persist discovered commands, available modes, and mode flags returned by `node.session.commands`. */
  async updateCommandsAndModes(
    sessionId: string,
    rawPatch: {
      commands?: SlashCommandDecl[] | undefined
      modes?: AgentModeDecl[] | undefined
      planMode?: boolean | undefined
      modeId?: string | undefined
    },
  ): Promise<SessionMeta> {
    const patch = sanitizePgValue(rawPatch)
    const out = await this.lanes.run(sessionId, () => this.db.tx(async (c) => {
      const cur = (await c.query<SessionRow>(`SELECT ${SESSION_COLS} FROM sessions WHERE id=$1 FOR UPDATE`, [sessionId])).rows[0]
      if (!cur) throw new ProtocolError('E_SESSION_NOT_FOUND', 'session not found')
      const sets: string[] = []; const v: unknown[] = []
      const put = (sql: string, val: unknown): void => { v.push(val); sets.push(sql.replace('?', `$${v.length + 1}`)) }
      let changed = false
      if (patch.commands !== undefined && JSON.stringify(cur.commands ?? null) !== JSON.stringify(patch.commands)) {
        put('commands = ?::jsonb', JSON.stringify(patch.commands))
        changed = true
      }
      if (patch.modes !== undefined && JSON.stringify(cur.available_modes ?? null) !== JSON.stringify(patch.modes)) {
        put('available_modes = ?::jsonb', JSON.stringify(patch.modes))
        changed = true
      }
      if (patch.planMode !== undefined && cur.plan_mode !== patch.planMode) {
        put('plan_mode = ?', patch.planMode)
        changed = true
      }
      if (patch.modeId !== undefined && patch.modeId !== '' && cur.mode_id !== patch.modeId) {
        put('mode_id = ?', patch.modeId)
        changed = true
      }
      if (!changed) return { changed: false, meta: rowToMeta(cur) }
      await c.query(`UPDATE sessions SET ${sets.join(', ')} WHERE id=$1`, [sessionId, ...v])
      return { changed: true, meta: rowToMeta((await this.getRow(sessionId, c)) as SessionRow) }
    }))
    if (out.changed) this.emit('onMeta', out.meta)
    return out.meta
  }

  async list(f: SessionListFilter): Promise<{ sessions: SessionMeta[]; nextBefore: number | null }> {
    const where: string[] = []; const v: unknown[] = []
    const add = (sql: string, val: unknown) => { v.push(val); where.push(sql.replace('?', `$${v.length}`)) }
    if (f.deviceId) add('device_id = ?', f.deviceId)
    if (f.agentId) add('agent_id = ?', f.agentId)
    if (f.projectId) add('project_id = ?', f.projectId)
    if (f.state) add('state = ?', f.state)
    if (!f.includeHidden) where.push(`kind = 'normal'`)
    // A worker session is an extra, short-lived conversation of a Bot; ordinary lists never include one (the UI
    // filters the monitor agent anyway, and the API must not expose it either).
    if (!f.includeWorker) where.push('worker = false')
    if (f.before !== undefined) add('last_at < ?', f.before)
    v.push(f.limit + 1)
    const rows = (await this.db.query<SessionRow>(`SELECT ${LIST_COLS} FROM sessions ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY last_at DESC, id LIMIT $${v.length}`, v)).rows
    const page = rows.slice(0, f.limit)
    return { sessions: page.map(rowToMeta), nextBefore: rows.length > f.limit ? (page[page.length - 1]?.last_at ?? null) : null }
  }

  /** Resume cursors the device needs after `core.hello` (what the hub already holds). */
  async cursorsFor(deviceId: string, max = 5_000): Promise<{ sessionId: string; lastSeq: number; lastSource?: NonNullable<SessionRow['last_source']>; turnCount?: number }[]> {
    const r = await this.db.query<{ id: string; last_seq: number; last_source: SessionRow['last_source']; turn_count: number }>(
      `SELECT s.id,
              s.last_seq,
              s.last_source,
              GREATEST(
                COALESCE(s.turn_count, 0),
                COALESCE(d.next_turn, 0)
              )::int AS turn_count
         FROM sessions s
         LEFT JOIN (
           SELECT session_id,
                  MAX(
                    GREATEST(
                      turn,
                      CASE WHEN turn = 0 AND (turn_ref->>'compacted') = 'true'
                           THEN COALESCE((turn_ref->>'toTurn')::int, 0)
                           ELSE turn END
                    )
                  ) + 1 AS next_turn
             FROM session_digest_entry
            GROUP BY session_id
         ) d ON d.session_id = s.id
        WHERE s.device_id=$1 AND s.state <> 'archived'
        ORDER BY s.last_at DESC
        LIMIT $2`,
      [deviceId, max],
    )
    return r.rows.map((x) => ({
      sessionId: x.id,
      lastSeq: x.last_seq,
      ...(x.last_source ? { lastSource: x.last_source } : {}),
      ...(x.turn_count > 0 ? { turnCount: x.turn_count } : {}),
    }))
  }

  async archive(sessionId: string): Promise<SessionMeta> {
    const meta = await this.lanes.run(sessionId, () => this.db.tx(async (c) => {
      const r = (await c.query<SessionRow>(`SELECT ${SESSION_COLS} FROM sessions WHERE id=$1 FOR UPDATE`, [sessionId])).rows[0]
      if (!r) throw new ProtocolError('E_SESSION_NOT_FOUND', 'session not found')
      await c.query(`UPDATE sessions SET state='archived', writes=false, turn_active=false, working_mode=NULL, background_tasks='[]'::jsonb WHERE id=$1`, [sessionId])
      await c.query(`UPDATE leases SET released_at=$2, release_reason='archived' WHERE session_id=$1 AND released_at IS NULL`, [sessionId, this.now()])
      return rowToMeta((await this.getRow(sessionId, c)) as SessionRow)
    }))
    this.emit('onMeta', meta)
    return meta
  }

  /** Restore an archived non-worker session back to `idle` (device session re-opens lazily on next send). */
  async unarchive(sessionId: string): Promise<SessionMeta> {
    const meta = await this.lanes.run(sessionId, () => this.db.tx(async (c) => {
      const r = (await c.query<SessionRow>(`SELECT ${SESSION_COLS} FROM sessions WHERE id=$1 FOR UPDATE`, [sessionId])).rows[0]
      if (!r) throw new ProtocolError('E_SESSION_NOT_FOUND', 'session not found')
      if (r.state !== 'archived') return rowToMeta(r)
      await c.query(`UPDATE sessions SET state='idle', turn_active=false, working_mode=NULL, last_at=GREATEST(last_at, $2) WHERE id=$1`, [sessionId, this.now()])
      return rowToMeta((await this.getRow(sessionId, c)) as SessionRow)
    }))
    this.emit('onMeta', meta)
    return meta
  }

  /**
   * Permanently delete a session and its hub-stored timeline, digest, deliveries, queue, leases, and receipts.
   * Never touches local device workspaces or external CLI disk files. Idempotent: returns `{ deleted: false }`
   * if the session row is already absent.
   */
  async deleteSession(sessionId: string): Promise<{ deleted: boolean; row?: SessionRow }> {
    return this.lanes.run(sessionId, () => this.db.tx(async (c) => {
      const r = (await c.query<SessionRow>(`SELECT ${SESSION_COLS} FROM sessions WHERE id=$1 FOR UPDATE`, [sessionId])).rows[0]
      if (!r) return { deleted: false }
      this.bumpTimelineEpoch(sessionId)
      // `agent_dispatch_receipts` has NO ACTION FKs to `sessions(id)` — clear before deleting the session row.
      await c.query(`DELETE FROM agent_dispatch_receipts WHERE session_id=$1`, [sessionId])
      await c.query(`UPDATE agent_dispatch_receipts SET from_session=NULL WHERE from_session=$1`, [sessionId])
      // Non-FK auxiliary tables referencing `session_id`. (`message_ledger` is append-only by trigger and intentionally outlives sessions.)
      await c.query(`DELETE FROM event_raw WHERE session_id=$1`, [sessionId])
      await c.query(`DELETE FROM guide_receipts WHERE session_id=$1`, [sessionId])
      await c.query(`DELETE FROM sse_replay_events WHERE session_id=$1`, [sessionId])
      await c.query(`UPDATE projects SET bot_session_id=NULL WHERE bot_session_id=$1`, [sessionId])
      await c.query(`UPDATE source_windows SET session_id=NULL WHERE session_id=$1`, [sessionId])
      await c.query(`UPDATE reminders SET session_id=NULL WHERE session_id=$1`, [sessionId])
      await c.query(`UPDATE acceptances SET session_id=NULL WHERE session_id=$1`, [sessionId])
      await c.query(`UPDATE acceptances SET owner_session_id=NULL WHERE owner_session_id=$1`, [sessionId])
      await c.query(
        `UPDATE tasks
            SET origin_session_id = CASE WHEN origin_session_id = $1 THEN NULL ELSE origin_session_id END,
                session_ids = CASE
                  WHEN session_ids ? $1 THEN COALESCE(
                    (SELECT jsonb_agg(elem) FROM jsonb_array_elements(session_ids) AS elem WHERE elem #>> '{}' <> $1),
                    '[]'::jsonb
                  )
                  ELSE session_ids
                END
          WHERE origin_session_id = $1 OR session_ids ? $1`,
        [sessionId],
      )
      // Deleting the row cascades to session_events, leases, session_digest_head, session_digest_entry,
      // deliveries, answer_ledger, report_worker_sessions, session_action_confirmations, human_lease_wait_queue,
      // and sets NULL on sessions.parent_session_id, attachments.session_id, bots.primary_session_id, etc.
      await c.query(`DELETE FROM sessions WHERE id=$1`, [sessionId])
      this.textStreams.delete(sessionId)
      this.turnTextStates.delete(sessionId)
      this.lastQueueRevisions.delete(sessionId)
      this.timelineEpochs.delete(sessionId)
      return { deleted: true, row: r }
    }))
  }

  /** Drop the write lease mirror of a session (device released it) and clear `writes`. */
  async releaseWrites(sessionId: string, reason: string): Promise<SessionMeta> {
    const meta = await this.lanes.run(sessionId, () => this.db.tx(async (c) => {
      const r = (await c.query<SessionRow>(`SELECT ${SESSION_COLS} FROM sessions WHERE id=$1 FOR UPDATE`, [sessionId])).rows[0]
      if (!r) throw new ProtocolError('E_SESSION_NOT_FOUND', 'session not found')
      await c.query(`UPDATE sessions SET writes=false WHERE id=$1`, [sessionId])
      await c.query(`UPDATE leases SET released_at=$2, release_reason=$3 WHERE session_id=$1 AND released_at IS NULL`, [sessionId, this.now(), reason])
      return rowToMeta((await this.getRow(sessionId, c)) as SessionRow)
    }))
    this.emit('onMeta', meta)
    return meta
  }

  // ── append ────────────────────────────────────────────────────────────────────────────────────────────────────
  /**
   * Idempotent append of a device batch. `deviceId = null` is for hub-generated events (no source, never deduped).
   * Returns after COMMIT; live fan-out happens afterwards, in seq order per session.
   */
  async append(deviceId: string | null, sessionId: string, drafts: SessionEventDraft[], raw?: JsonValue[]): Promise<AppendResult> {
    if (drafts.length === 0) throw new ProtocolError('E_VALIDATION', 'empty batch')
    if (drafts.length > LIMITS.maxBatchEvents) throw new ProtocolError('E_PAYLOAD_TOO_LARGE', 'batch too large', { max: LIMITS.maxBatchEvents })
    for (const d of drafts) if (d.sessionId !== sessionId) throw new ProtocolError('E_VALIDATION', 'event.sessionId does not match the batch sessionId')
    return this.lanes.run(sessionId, async () => {
      const t = this.now()
      const res = await this.db.tx(async (c) => {
        const cur = (await c.query<SessionRow>(`SELECT ${APPEND_COLS} FROM sessions WHERE id=$1 FOR UPDATE`, [sessionId])).rows[0]
        if (!cur || (deviceId !== null && cur.device_id !== deviceId)) throw new ProtocolError('E_SESSION_NOT_FOUND', 'session not found')
        // Catalog columns are not in APPEND_COLS; fetch them (row already locked) only when this batch needs them.
        let catalogsLoaded = false
        const loadCatalogs = async (): Promise<void> => {
          if (catalogsLoaded) return
          const r = (await c.query<Pick<SessionRow, 'available_modes' | 'commands'>>(`SELECT available_modes, commands FROM sessions WHERE id=$1`, [sessionId])).rows[0]
          cur.available_modes = r?.available_modes ?? null
          cur.commands = r?.commands ?? null
          catalogsLoaded = true
        }
        if (cur.state === 'archived' && deviceId !== null) { /* late events of an archived session are still stored (history stays complete) */ }

        // 1) drop duplicates: already stored, or repeated inside this batch
        const seen = new Set<string>()
        const fresh: SessionEventDraft[] = []
        const keyed: { i: number; k: NonNullable<ReturnType<typeof sourceKey>> }[] = []
        drafts.forEach((d, i) => {
          const k = sourceKey(d.source)
          if (k) { const id = `${k.stream}\u0000${k.seq}\u0000${k.index}`; if (seen.has(id)) return; seen.add(id); keyed.push({ i, k }) }
          fresh.push(d)
        })
        let stored = new Set<string>()
        if (keyed.length > 0) {
          const q = await c.query<{ st: string; sq: number; ix: number }>(
            `SELECT e.source_stream AS st, e.source_seq AS sq, e.source_index AS ix
               FROM unnest($2::text[], $3::bigint[], $4::int[]) AS u(st, sq, ix)
               JOIN session_events e ON e.session_id=$1 AND e.source_stream=u.st AND e.source_seq=u.sq AND e.source_index=u.ix`,
            [sessionId, keyed.map((x) => x.k.stream), keyed.map((x) => x.k.seq), keyed.map((x) => x.k.index)])
          stored = new Set(q.rows.map((r) => `${r.st}\u0000${r.sq}\u0000${r.ix}`))
        }
        const toInsert = fresh.filter((d) => { const k = sourceKey(d.source); return !k || !stored.has(`${k.stream}\u0000${k.seq}\u0000${k.index}`) })
        const duplicates = drafts.length - toInsert.length
        if (toInsert.length === 0) return { cur, events: [] as SessionEvent[], duplicates, meta: rowToMeta(cur), accepted: 0, titled: false, metaChanged: false, unreadAdvanced: false, nextStream: undefined as { messageId?: string | undefined; buf: string } | undefined | null, nextTurnText: undefined as TurnTextState | undefined | null }
        if (toInsert.some((d) => d.agentPath.length === 0 && d.kind === 'commands_updated')) await loadCatalogs()

        // 2) assign seq + fold derived state
        const ds: DerivedState = {
          turnActive: cur.turn_active,
          turnCount: cur.turn_count,
          pending: [...cur.pending_requests],
          lastTurnReason: (cur.last_turn_reason as DerivedState['lastTurnReason']) ?? null,
          workingMode: cur.working_mode ?? null,
          backgroundTasks: Array.isArray(cur.background_tasks) ? [...cur.background_tasks] : [],
        }
        const prevWorkingMode = cur.working_mode ?? null
        const prevBgJson = JSON.stringify(Array.isArray(cur.background_tasks) ? cur.background_tasks : [])
        let seq = cur.last_seq
        let nextPreview: string | null = cur.privacy === 'normal' ? (cur.last_preview ?? null) : null
        let nextPlanMode: boolean | null = cur.plan_mode ?? null
        let nextModeId: string | null = cur.mode_id ?? null
        let nextPermissionMode = cur.permission_mode
        let nextAvailableModes: AgentModeDecl[] | null = cur.available_modes ?? null
        let nextCommands: SlashCommandDecl[] | null = cur.commands ?? null
        let metaChanged = false
        let modesChanged = false
        let commandsChanged = false
        let shouldAdvanceUnread = false
        let botSessionCached: boolean | undefined
        const checkIsBotSession = async (): Promise<boolean> => {
          if (botSessionCached === undefined) botSessionCached = await this.isBotSessionInTx(c, cur)
          return botSessionCached
        }
        const curStream = this.textStreams.get(sessionId)
        let stagedStream: { messageId?: string | undefined; buf: string } | undefined = curStream ? { ...curStream } : undefined
        const curTurnText = this.turnTextStates.get(sessionId)
        let stagedTurnText: TurnTextState | undefined = curTurnText ? { ...curTurnText } : undefined
        const ensureTurnText = (startedInMemory: boolean): TurnTextState => {
          if (!stagedTurnText) {
            stagedTurnText = { sawVisibleText: false, sawSilent: false, lastTextWasSilent: false, startedInMemory }
          }
          return stagedTurnText
        }
        const flushStagedStream = (): void => {
          if (!stagedStream) return
          const trimmed = stagedStream.buf.trim()
          if (trimmed !== '') {
            const ts = ensureTurnText(false)
            if (isSilentNoReplyText(trimmed)) {
              ts.sawSilent = true
              ts.lastTextWasSilent = true
            } else {
              ts.sawVisibleText = true
              ts.lastTextWasSilent = false
            }
          }
          stagedStream = undefined
        }
        const canTrackUnread = cur.kind === 'normal' && cur.worker !== true && cur.state !== 'archived'
        const events: SessionEvent[] = []
        const cols = { seq: [] as number[], ap: [] as string[], kind: [] as string[], payload: [] as string[], src: [] as (string | null)[], ss: [] as (string | null)[], sq: [] as (number | null)[], ix: [] as (number | null)[], ra: [] as number[] }
        for (const rawDraft of toInsert) {
          const d = sanitizePgValue(rawDraft)
          seq += 1
          const { payload, source } = splitDraft(d)
          const k = sourceKey(source)
          cols.seq.push(seq); cols.ap.push(JSON.stringify(d.agentPath)); cols.kind.push(d.kind); cols.payload.push(JSON.stringify(payload))
          cols.src.push(source ? JSON.stringify(source) : null); cols.ss.push(k ? k.stream : null); cols.sq.push(k ? k.seq : null); cols.ix.push(k ? k.index : null); cols.ra.push(d.receivedAt)
          applyEvent(ds, {
            kind: d.kind,
            agentPath: d.agentPath,
            receivedAt: d.receivedAt,
            requestId: (d as { requestId?: unknown }).requestId,
            reason: (d as { reason?: unknown }).reason,
            outcome: (d as { outcome?: unknown }).outcome,
            code: (d as { code?: unknown }).code,
            mode: (d as { mode?: unknown }).mode,
            state: (d as { state?: unknown }).state,
            workingMode: (d as { workingMode?: unknown }).workingMode,
            taskId: (d as { taskId?: unknown }).taskId,
            taskType: (d as { taskType?: unknown }).taskType,
            nativeType: (d as { nativeType?: unknown }).nativeType,
            description: (d as { description?: unknown }).description,
            status: (d as { status?: unknown }).status,
            background: (d as { background?: unknown }).background,
            persistent: (d as { persistent?: unknown }).persistent,
            stoppable: (d as { stoppable?: unknown }).stoppable,
          })
          if (d.agentPath.length === 0) {
            if (d.kind === 'mode_changed') {
              if (typeof d.planMode === 'boolean' && d.planMode !== nextPlanMode) { nextPlanMode = d.planMode; metaChanged = true }
              if (typeof d.modeId === 'string' && d.modeId !== '' && d.modeId !== nextModeId) { nextModeId = d.modeId; metaChanged = true }
              if ((d.permissionMode === 'read' || d.permissionMode === 'write' || d.permissionMode === 'full') && d.permissionMode !== nextPermissionMode) {
                nextPermissionMode = d.permissionMode; metaChanged = true
              }
            } else if (d.kind === 'commands_updated') {
              if (Array.isArray(d.commands) && JSON.stringify(d.commands) !== JSON.stringify(nextCommands)) { nextCommands = d.commands; metaChanged = true; commandsChanged = true }
              if (Array.isArray(d.modes) && JSON.stringify(d.modes) !== JSON.stringify(nextAvailableModes)) { nextAvailableModes = d.modes; metaChanged = true; modesChanged = true }
            } else if (d.kind === 'command_result') {
              if (typeof d.planMode === 'boolean' && d.planMode !== nextPlanMode) { nextPlanMode = d.planMode; metaChanged = true }
              if (typeof d.modeId === 'string' && d.modeId !== '' && d.modeId !== nextModeId) { nextModeId = d.modeId; metaChanged = true }
            }

            if (d.kind === 'turn_started' || d.kind === 'turn_active') {
              stagedStream = undefined
              stagedTurnText = { sawVisibleText: false, sawSilent: false, lastTextWasSilent: false, startedInMemory: true }
            } else if (d.kind === 'tool_call_started' || d.kind === 'text_end') {
              flushStagedStream()
            } else if (d.kind === 'user_message') {
              stagedStream = undefined
              if (cur.privacy === 'normal') {
                const p = collapsePreview(d.input)
                if (p !== '') nextPreview = p
                else if (d.attachments?.length) {
                  const ap = collapsePreview(d.attachments.map((a) => `[${a.name}]`).join(' '))
                  if (ap !== '') nextPreview = ap
                }
              }
            } else if (d.kind === 'text_delta') {
              if (stagedStream && d.messageId !== undefined && stagedStream.messageId !== undefined && stagedStream.messageId !== d.messageId) {
                flushStagedStream()
              }
              if (!stagedStream) {
                stagedStream = { messageId: d.messageId, buf: '' }
              } else if (d.messageId !== undefined && stagedStream.messageId === undefined) {
                stagedStream.messageId = d.messageId
              }
              if (stagedStream.buf.length < 600) stagedStream.buf += d.text
              if (cur.privacy === 'normal') {
                const p = collapsePreview(stagedStream.buf)
                if (p !== '' && !isSilentNoReplyText(p)) nextPreview = p
              }
            } else if (d.kind === 'turn_yielded') {
              flushStagedStream()
              if (canTrackUnread && stagedTurnText?.sawVisibleText && !stagedTurnText.lastTextWasSilent) {
                shouldAdvanceUnread = true
              }
            } else if (d.kind === 'turn_ended') {
              flushStagedStream()
              const turnText = stagedTurnText
              stagedTurnText = undefined
              const outcomeReason = extractTurnReason({
                kind: d.kind,
                agentPath: d.agentPath,
                reason: (d as { reason?: unknown }).reason,
                outcome: (d as { outcome?: unknown }).outcome,
              })
              if (canTrackUnread && outcomeReason !== 'cancelled') {
                let sawVisible = turnText?.sawVisibleText === true
                let sawSilent = turnText?.sawSilent === true
                let lastSilent = turnText?.lastTextWasSilent === true
                if (!sawVisible && !sawSilent && turnText?.startedInMemory !== true) {
                  const persisted = await this.inspectPersistedTurnTextInTx(c, sessionId)
                  sawVisible = persisted.sawVisibleText
                  sawSilent = persisted.sawSilent
                  lastSilent = persisted.lastTextWasSilent
                }
                if (lastSilent) {
                  // Explicit `[NO_REPLY]` / `[PASS]` silent absorption: never mark unread.
                } else if (sawVisible) {
                  shouldAdvanceUnread = true
                } else if (!sawSilent && deviceId !== null) {
                  // Zero-text completed/failed turn from a device runtime: non-Bot execution sessions still mark
                  // unread on completion, while Bots only notify unread when they actually produce a visible reply.
                  if (!(await checkIsBotSession())) shouldAdvanceUnread = true
                }
              }
            } else if (d.kind === 'message') {
              const isDispatchReceipt = d.source?.streamId === 'dispatch-receipts'
                || (typeof d.id === 'string' && d.id.startsWith('receipt:'))
              if (
                canTrackUnread
                && d.role === 'agent'
                && !isDispatchReceipt
                && !isSilentNoReplyText(d.text ?? '')
                && ((typeof d.text === 'string' && d.text.trim() !== '') || d.card !== undefined)
              ) {
                shouldAdvanceUnread = true
              }
            }
          }
          events.push({ ...(d as object), seq } as unknown as SessionEvent)
        }
        await c.query(
          `INSERT INTO session_events(session_id, seq, agent_path, kind, payload, source, source_stream, source_seq, source_index, received_at)
           SELECT $1, u.seq, u.ap::jsonb, u.kind, u.payload::jsonb, u.src::jsonb, u.ss, u.sq, u.ix, u.ra
             FROM unnest($2::bigint[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::bigint[], $9::int[], $10::bigint[]) AS u(seq, ap, kind, payload, src, ss, sq, ix, ra)`,
          [sessionId, cols.seq, cols.ap, cols.kind, cols.payload, cols.src, cols.ss, cols.sq, cols.ix, cols.ra])
        if (raw && raw.length > 0) {
          await c.query(`INSERT INTO event_raw(session_id, received_at, payload) SELECT $1, $2, x::jsonb FROM unnest($3::text[]) AS x`, [sessionId, t, raw.map((r) => JSON.stringify(sanitizePgValue(r)))])
        }
        const lastSource = toInsert[toInsert.length - 1]?.source ?? cur.last_source
        const state = deriveState(cur.state, ds, cur.queued_count)
        // 3) Titles belong to the ENGINE: the hub never invents one from the first user message. A device reports the
        // engine's own name (DSH session/title, Codex thread/name/updated) through `core.session.upsert`
        // (`titleSource='engine'`), and an explicit rename is `user`. Without one the title stays `default` (untitled).
        const autoTitle: string | undefined = undefined
        const nextLastTurnReason = ds.lastTurnReason ?? null
        const nextWorkingMode = state === 'archived' ? null : (ds.workingMode ?? null)
        const nextBgTasks = state === 'archived' ? [] : (ds.backgroundTasks ?? [])
        const nextBgJson = JSON.stringify(nextBgTasks)
        if (nextWorkingMode !== prevWorkingMode || nextBgJson !== prevBgJson) metaChanged = true
        // `last_at` is indexed, so touching it makes every row update non-HOT (a new entry in each of the table's indexes).
        // Leave `last_at` untouched for:
        //  1) pure streaming deltas within LAST_AT_COALESCE_MS,
        //  2) passive metadata/lifecycle/idle-subagent batches (e.g. startup eager-resume `mode_changed` / `session_linked`),
        //  3) hub-synthesized aborted reconciliation closures (runtime restart / offline stale finalization).
        const turnActiveEither = cur.turn_active || ds.turnActive
        const passiveBatch = toInsert.every((d) => isPassiveActivityEvent(d, turnActiveEither))
        const abortedReconcileBatch = deviceId === null && toInsert.every(isAbortedHubReconcileEvent)
        const coalesceLastAt = (t - cur.last_at < LAST_AT_COALESCE_MS && state === cur.state && toInsert.every((d) => STREAMING_KINDS.has(d.kind)))
          || passiveBatch
          || abortedReconcileBatch
        const nextLastAt = coalesceLastAt ? cur.last_at : Math.max(cur.last_at, t)
        const curLastUnread = Number(cur.last_unread_at ?? 0) || 0
        const curLastRead = Number(cur.last_read_at ?? 0) || 0
        let nextLastUnreadAt = curLastUnread
        if (shouldAdvanceUnread && state !== 'archived') {
          const candidate = Math.max(t, curLastUnread)
          nextLastUnreadAt = candidate <= curLastRead ? curLastRead + 1 : candidate
        }
        const unreadAdvanced = nextLastUnreadAt > curLastUnread
        await c.query(
          `UPDATE sessions SET last_seq=$2, last_at=GREATEST(last_at,$3), last_source=$4, turn_active=$5, turn_count=$6, pending_requests=$7, state=$8,
                  last_turn_reason=$9, last_preview=$11, working_mode=$18, background_tasks=$19::jsonb,
                  last_unread_at=GREATEST(last_unread_at,$20),
                  title=CASE WHEN $10::text IS NULL THEN title ELSE $10::text END,
                  title_source=CASE WHEN $10::text IS NULL THEN title_source ELSE 'auto' END,
                  plan_mode=CASE WHEN $12::boolean THEN $13::boolean ELSE plan_mode END,
                  mode_id=CASE WHEN $12::boolean THEN $14::text ELSE mode_id END,
                  permission_mode=CASE WHEN $12::boolean THEN COALESCE($15::text, permission_mode) ELSE permission_mode END,
                  available_modes=COALESCE($16::jsonb, available_modes),
                  commands=COALESCE($17::jsonb, commands) WHERE id=$1`,
          [sessionId, seq, nextLastAt, lastSource ? JSON.stringify(lastSource) : null, ds.turnActive, ds.turnCount, JSON.stringify(ds.pending), state, nextLastTurnReason, autoTitle ?? null, nextPreview,
            metaChanged, nextPlanMode, nextModeId, nextPermissionMode ?? null,
            // A catalog is written only when this batch replaced it (catalogs are only ever replaced by another array).
            modesChanged && nextAvailableModes !== null ? JSON.stringify(nextAvailableModes) : null,
            commandsChanged && nextCommands !== null ? JSON.stringify(nextCommands) : null,
            nextWorkingMode, nextBgJson, nextLastUnreadAt])
        // A full meta (with catalogs) is needed only when it will be published through onMeta.
        if (state !== cur.state || metaChanged || autoTitle !== undefined || unreadAdvanced) await loadCatalogs()
        const meta = rowToMeta({ ...cur, last_seq: seq, last_at: nextLastAt, last_unread_at: nextLastUnreadAt, turn_active: ds.turnActive, turn_count: ds.turnCount, pending_requests: ds.pending, state, last_turn_reason: nextLastTurnReason, last_preview: nextPreview,
          working_mode: nextWorkingMode, background_tasks: nextBgTasks,
          ...(metaChanged ? {
            plan_mode: nextPlanMode,
            mode_id: nextModeId,
            ...(nextPermissionMode ? { permission_mode: nextPermissionMode } : {}),
            ...(modesChanged ? { available_modes: nextAvailableModes } : {}),
            ...(commandsChanged ? { commands: nextCommands } : {}),
          } : {}),
          ...(autoTitle !== undefined ? { title: autoTitle, title_source: 'auto' as TitleSource } : {}) })
        return { cur, events, duplicates, meta, accepted: events.length, titled: autoTitle !== undefined, metaChanged, unreadAdvanced, nextStream: stagedStream ?? null, nextTurnText: stagedTurnText ?? null }
      })
      if (res.accepted > 0) {
        if (res.nextStream) this.textStreams.set(sessionId, res.nextStream)
        else this.textStreams.delete(sessionId)
        if (res.nextTurnText) this.turnTextStates.set(sessionId, res.nextTurnText)
        else this.turnTextStates.delete(sessionId)
      }
      this.stats.appendBatches++; this.stats.appended += res.accepted; this.stats.duplicates += res.duplicates
      if (res.events.length > 0) this.emit('onEvents', { sessionId, events: res.events, meta: res.meta })
      if (res.events.length > 0 && (res.titled || res.meta.state !== res.cur.state || res.metaChanged || res.unreadAdvanced)) this.emit('onMeta', res.meta)
      return { lastSeq: res.meta.lastSeq ?? res.cur.last_seq, accepted: res.accepted, duplicates: res.duplicates }
    })
  }

  /** Durable app_request payload for one still-pending request (used to normalize `optionId` answers). */
  async pendingRequestDetail(sessionId: string, requestId: string): Promise<Record<string, unknown> | undefined> {
    const r = await this.db.query<{ payload: Record<string, unknown> }>(
      `SELECT payload FROM session_events WHERE session_id=$1 AND kind='app_request' AND payload->>'requestId'=$2 ORDER BY seq DESC LIMIT 1`,
      [sessionId, requestId])
    return r.rows[0]?.payload
  }

  /** Read-only preview of the exact fork boundary in `sourceId` before asking the device runtime to fork. */
  async previewForkCut(
    sourceId: string,
    opts: { upToAt?: number | undefined; upToSeq?: number | undefined } = {},
  ): Promise<ForkTimelineSelection> {
    const all = (await this.db.query<ForkTimelineRow>(
      `SELECT seq, agent_path, kind, received_at FROM session_events
        WHERE session_id=$1
          AND kind NOT IN ('app_request','app_request_cancelled','app_request_answered','app_answered')
        ORDER BY seq ASC`,
      [sourceId],
    )).rows
    return selectForkTimelineRows(all, opts)
  }

  /**
   * Copy displayable source events into a forked session inside the target session's lane and row lock.
   * Any early resume events already appended to `targetId` (e.g. `commands_updated` / `mode_changed` emitted
   * during `node.session.open`) are shifted cleanly after the copied history so `UNIQUE (session_id, seq)`
   * never collides and chronological order is preserved.
   */
  async copyForkTimeline(sourceId: string, targetId: string, upToAt?: number, upToSeq?: number): Promise<{ copiedCount: number; seqPreserved: boolean; completedTurns: number; lastTurnEndSeq?: number | undefined }> {
    const all = (await this.db.query<ForkTimelineRow>(
      `SELECT seq, agent_path, kind, received_at FROM session_events
        WHERE session_id=$1
          AND kind NOT IN ('app_request','app_request_cancelled','app_request_answered','app_answered')
        ORDER BY seq ASC`,
      [sourceId],
    )).rows
    const sel = selectForkTimelineRows(all, { upToAt, upToSeq })
    const { rows } = sel
    const isExactPrefix = rows.length > 0 && rows.length <= all.length && rows.every((r, i) => r.seq === all[i]!.seq)
    const cutSeq = rows.at(-1)?.seq
    const turns = sel.cutCompletedTurns
    let lastAt = 0
    const rootTurnEndSeqs: number[] = []
    const previewGroups: number[][] = []
    let currentPreviewGroup: number[] | null = null
    for (const r of rows) {
      if (r.received_at > lastAt) lastAt = r.received_at
      const isRoot = Array.isArray(r.agent_path) && r.agent_path.length === 0
      if (!isRoot) continue
      if (r.kind === 'turn_ended') {
        rootTurnEndSeqs.push(r.seq)
        currentPreviewGroup = null
      } else if (r.kind === 'turn_started' || r.kind === 'tool_call_started') {
        currentPreviewGroup = null
      } else if (r.kind === 'user_message') {
        currentPreviewGroup = [r.seq]
        previewGroups.push(currentPreviewGroup)
      } else if (r.kind === 'text_delta' || r.kind === 'message') {
        if (!currentPreviewGroup) {
          currentPreviewGroup = []
          previewGroups.push(currentPreviewGroup)
        }
        currentPreviewGroup.push(r.seq)
      }
    }

    let copiedCount = 0
    await this.lanes.run(targetId, async () => {
      await this.db.tx(async (c) => {
        const cur = (await c.query<SessionRow>(`SELECT ${SESSION_COLS} FROM sessions WHERE id=$1 FOR UPDATE`, [targetId])).rows[0]
        if (!cur) return
        if (rows.length === 0) {
          await c.query(
            `UPDATE sessions SET turn_active=false, pending_requests='[]'::jsonb, queue='[]'::jsonb, queued_count=0,
                    background_tasks='[]'::jsonb, working_mode=NULL, state='idle',
                    parent_session_id=COALESCE(parent_session_id, $2)
              WHERE id=$1`,
            [targetId, sourceId],
          )
          return
        }
        const hasExisting = cur.last_seq > 0
        this.bumpTimelineEpoch(targetId)
        if (hasExisting) {
          await c.query(`UPDATE session_events SET seq = -seq WHERE session_id=$1 AND seq > 0`, [targetId])
        }
        // Server-side INSERT ... SELECT copies JSONB payloads directly inside Postgres without round-tripping MBs through JS.
        const ins = isExactPrefix && cutSeq !== undefined
          ? await c.query(
              `INSERT INTO session_events(session_id, seq, agent_path, kind, payload, source, received_at)
               SELECT $2, ROW_NUMBER() OVER (ORDER BY seq ASC), agent_path, kind, payload, NULL, received_at
                 FROM session_events
                WHERE session_id=$1
                  AND seq <= $3
                  AND kind NOT IN ('app_request','app_request_cancelled','app_request_answered','app_answered')
                ORDER BY seq ASC`,
              [sourceId, targetId, cutSeq],
            )
          : await c.query(
              `INSERT INTO session_events(session_id, seq, agent_path, kind, payload, source, received_at)
               SELECT $2, ROW_NUMBER() OVER (ORDER BY seq ASC), agent_path, kind, payload, NULL, received_at
                 FROM session_events
                WHERE session_id=$1
                  AND seq = ANY($3::bigint[])
                ORDER BY seq ASC`,
              [sourceId, targetId, rows.map((r) => r.seq)],
            )
        const copyCount = ins.rowCount ?? rows.length
        copiedCount = copyCount

        let lastTurnReason: 'done' | 'cancelled' | 'error' | 'overflow' | null = null
        if (rootTurnEndSeqs.length > 0) {
          const tailEndSeqs = rootTurnEndSeqs.slice(-8)
          const endRows = (await c.query<{ seq: number; kind: string; payload: unknown }>(
            `SELECT seq, kind, payload FROM session_events
              WHERE session_id=$1 AND seq = ANY($2::bigint[])
              ORDER BY seq DESC`,
            [sourceId, tailEndSeqs],
          )).rows
          for (const er of endRows) {
            const payloadObj = er.payload && typeof er.payload === 'object' && !Array.isArray(er.payload)
              ? (er.payload as Record<string, unknown>)
              : {}
            const reason = extractTurnReason({
              kind: er.kind,
              agentPath: [],
              reason: payloadObj['reason'],
              outcome: payloadObj['outcome'],
            })
            if (reason !== undefined) {
              lastTurnReason = reason
              break
            }
          }
        }

        let lastPreview: string | null = null
        if (cur.privacy === 'normal' && previewGroups.length > 0) {
          let endIdx = previewGroups.length
          let batchSize = 4
          while (endIdx > 0 && lastPreview === null) {
            const startIdx = Math.max(0, endIdx - batchSize)
            const chunkGroups = previewGroups.slice(startIdx, endIdx)
            const neededSeqs = chunkGroups.flat()
            const evRows = (await c.query<{ seq: number; kind: string; payload: unknown }>(
              `SELECT seq, kind, payload FROM session_events
                WHERE session_id=$1 AND seq = ANY($2::bigint[])
                ORDER BY seq ASC`,
              [sourceId, neededSeqs],
            )).rows
            const bySeq = new Map<number, { kind: string; payload: unknown }>()
            for (const er of evRows) bySeq.set(er.seq, er)
            for (let g = chunkGroups.length - 1; g >= 0 && lastPreview === null; g--) {
              const grp = chunkGroups[g]!
              let groupPreview: string | null = null
              let textStream: { messageId?: string | undefined; buf: string } | undefined
              for (const s of grp) {
                const er = bySeq.get(s)
                if (!er) continue
                const payloadObj = er.payload && typeof er.payload === 'object' && !Array.isArray(er.payload)
                  ? (er.payload as Record<string, unknown>)
                  : {}
                if (er.kind === 'user_message') {
                  textStream = undefined
                  const input = typeof payloadObj['input'] === 'string' ? payloadObj['input'] : ''
                  const p = collapsePreview(input)
                  if (p !== '') groupPreview = p
                  else if (Array.isArray(payloadObj['attachments']) && payloadObj['attachments'].length > 0) {
                    const names = (payloadObj['attachments'] as Array<{ name?: unknown }>)
                      .map((a) => (typeof a?.name === 'string' ? `[${a.name}]` : ''))
                      .filter(Boolean)
                      .join(' ')
                    const ap = collapsePreview(names)
                    if (ap !== '') groupPreview = ap
                  }
                } else if (er.kind === 'text_delta') {
                  const msgId = typeof payloadObj['messageId'] === 'string' ? payloadObj['messageId'] : undefined
                  const text = typeof payloadObj['text'] === 'string' ? payloadObj['text'] : ''
                  if (!textStream || (msgId !== undefined && textStream.messageId !== undefined && textStream.messageId !== msgId)) {
                    textStream = { messageId: msgId, buf: '' }
                  } else if (msgId !== undefined && textStream.messageId === undefined) {
                    textStream.messageId = msgId
                  }
                  if (textStream.buf.length < 600) textStream.buf += text
                  const p = collapsePreview(textStream.buf)
                  if (p !== '' && !isSilentNoReplyText(p)) groupPreview = p
                } else if (er.kind === 'message') {
                  const text = typeof payloadObj['text'] === 'string' ? payloadObj['text'] : ''
                  const p = collapsePreview(text)
                  if (p !== '') groupPreview = p
                }
              }
              if (groupPreview !== null) lastPreview = groupPreview
            }
            endIdx = startIdx
            batchSize = Math.min(batchSize * 4, 64)
          }
        }

        let finalLastSeq = copyCount
        if (hasExisting) {
          await c.query(`UPDATE session_events SET seq = (-seq) + $2 WHERE session_id=$1 AND seq < 0`, [targetId, copyCount])
          const maxRow = (await c.query<{ max_seq: string | number | null }>(
            `SELECT MAX(seq) AS max_seq FROM session_events WHERE session_id=$1`,
            [targetId],
          )).rows[0]
          finalLastSeq = Math.max(copyCount, Number(maxRow?.max_seq ?? copyCount))
        }
        await c.query(
          `UPDATE sessions SET last_seq=$2, last_at=GREATEST(last_at,$3), turn_count=$4, turn_active=false,
                  pending_requests='[]'::jsonb, queue='[]'::jsonb, queued_count=0,
                  background_tasks='[]'::jsonb, working_mode=NULL, state='idle',
                  last_turn_reason=$6, last_preview=$7,
                  parent_session_id=COALESCE(parent_session_id, $5)
            WHERE id=$1`,
          [targetId, finalLastSeq, lastAt, turns, sourceId, lastTurnReason, lastPreview],
        )
      })
      // Bumped again after COMMIT: a scan that started between the first bump and the commit read the old numbering.
      this.bumpTimelineEpoch(targetId)
    })
    const seqPreserved = rows.length === 0 || (isExactPrefix && cutSeq !== undefined && copiedCount === cutSeq)
    const lastTurnEndSeq = seqPreserved ? rootTurnEndSeqs.at(-1) : undefined
    return {
      copiedCount,
      seqPreserved,
      completedTurns: turns,
      ...(lastTurnEndSeq !== undefined ? { lastTurnEndSeq } : {}),
    }
  }

  /**
   * Cross-session inbox: every open approval/question, derived from durable state (bugfix-contract §3.3).
   * The source of truth is the `pending_requests` column plus the `app_request` events, so the list survives a hub restart and a device reconnect -
   * it is deliberately NOT a hub-process memory map.
   */
  async inbox(limit = 50): Promise<InboxItem[]> {
    const lim = Math.min(Math.max(1, limit), 200)
    const rows = (await this.db.query<Pick<SessionRow, 'id' | 'agent_id' | 'device_id' | 'title' | 'pending_requests' | 'last_at'>>(
      `SELECT id, agent_id, device_id, title, pending_requests, last_at FROM sessions
        WHERE kind = 'normal' AND worker = false AND state <> 'archived' AND jsonb_array_length(pending_requests) > 0
        ORDER BY last_at DESC, id LIMIT $1`, [lim])).rows
    if (rows.length === 0) return []
    const wanted = [...new Set(rows.flatMap((r) => r.pending_requests.filter((x) => typeof x === 'string')))]
    if (wanted.length === 0) return []
    const details = (await this.db.query<EventRow & { session_id: string }>(
      `SELECT DISTINCT ON (session_id, payload->>'requestId') session_id, seq, agent_path, payload, source, received_at
         FROM session_events
        WHERE session_id = ANY($1::text[]) AND kind = 'app_request' AND payload->>'requestId' = ANY($2::text[])
        ORDER BY session_id, payload->>'requestId', seq DESC`, [rows.map((r) => r.id), wanted])).rows
    const byKey = new Map<string, EventRow>()
    for (const d of details) byKey.set(`${d.session_id}\u0000${String((d.payload as Record<string, unknown>)['requestId'])}`, d)
    const items: InboxItem[] = []
    for (const r of rows) {
      for (const requestId of r.pending_requests) {
        const ev = byKey.get(`${r.id}\u0000${requestId}`)
        const p = (ev?.payload ?? {}) as Record<string, unknown>
        const rawKind = typeof p['requestKind'] === 'string' ? p['requestKind'] : typeof p['type'] === 'string' ? p['type'] : 'unknown'
        const kind: InboxItem['kind'] = rawKind === 'approval' || rawKind === 'question' ? rawKind : 'unknown'
        const item: InboxItem = { sessionId: r.id, agentId: r.agent_id, requestId, kind, askedAt: ev?.received_at ?? r.last_at }
        if (r.device_id !== null) item.deviceId = r.device_id
        if (typeof p['action'] === 'string') item.action = p['action']
        if (typeof p['detail'] === 'string') item.detail = p['detail']
        if (Array.isArray(p['options'])) item.options = p['options'] as ApprovalOption[]
        if (Array.isArray(p['questions'])) item.questions = p['questions'] as AppQuestion[]
        if (p['persistent'] === true) item.persistent = true
        item.title = r.title
        items.push(item)
      }
    }
    return items.sort((a, b) => b.askedAt - a.askedAt || (a.sessionId + a.requestId < b.sessionId + b.requestId ? -1 : 1)).slice(0, lim)
  }

  // ── queue ─────────────────────────────────────────────────────────────────────────────────────────────────────
  private recordQueueRevision(sessionId: string, deviceId: string, revision: number): void {
    if (this.lastQueueRevisions.size >= 4000 && !this.lastQueueRevisions.has(sessionId)) {
      const oldest = this.lastQueueRevisions.keys().next().value
      if (oldest !== undefined) this.lastQueueRevisions.delete(oldest)
    }
    this.lastQueueRevisions.set(sessionId, { deviceId, revision })
  }

  /** Drop cached queue revisions after direct SQL `sessions.device_id` reassignment (e.g. `adoptSupersededDevices`). */
  invalidateQueueRevisionCache(sessionIds: Iterable<string>): void {
    for (const sid of sessionIds) this.lastQueueRevisions.delete(sid)
  }

  /** Device-pushed full queue state; the highest `revision` wins, older ones are ignored. Returns whether it was applied. */
  async setQueue(deviceId: string, rawQueue: SessionQueueState): Promise<boolean> {
    const q = sanitizePgValue(rawQueue)
    if (q.items.length > QUEUE_LIMIT) throw new ProtocolError('E_VALIDATION', 'queue exceeds limit', { limit: QUEUE_LIMIT })
    // Fast-path: ignore duplicate or older revisions from the same owning device without waiting on `lanes.run` / DB row locks.
    const cached = this.lastQueueRevisions.get(q.sessionId)
    if (cached && cached.deviceId === deviceId && q.revision <= cached.revision) return false
    const outcome = await this.lanes.run(q.sessionId, async () => {
      const txRes = await this.db.tx(async (c) => {
        const cur = (await c.query<SessionRow>(`SELECT ${SESSION_COLS} FROM sessions WHERE id=$1 FOR UPDATE`, [q.sessionId])).rows[0]
        if (!cur || cur.device_id !== deviceId) throw new ProtocolError('E_SESSION_NOT_FOUND', 'session not found')
        if (q.revision <= cur.queue_revision) {
          return { applied: null as SessionMeta | null, committedRev: cur.queue_revision }
        }
        const ds: DerivedState = { turnActive: cur.turn_active, turnCount: cur.turn_count, pending: cur.pending_requests }
        const state = deriveState(cur.state, ds, q.items.length)
        await c.query(`UPDATE sessions SET queue=$2, queue_revision=$3, queued_count=$4, state=$5 WHERE id=$1`, [q.sessionId, JSON.stringify(q.items), q.revision, q.items.length, state])
        return { applied: rowToMeta({ ...cur, queued_count: q.items.length, state }), committedRev: q.revision }
      })
      this.recordQueueRevision(q.sessionId, deviceId, txRes.committedRev)
      return txRes.applied
    })
    if (!outcome) return false
    this.emit('onQueue', q)
    this.emit('onMeta', outcome)
    return true
  }

  queueOf(r: SessionRow): SessionQueueState { return { sessionId: r.id, revision: r.queue_revision, items: r.queue as SessionQueueState['items'] } }

  async createBotPrimarySession(input: {
    botId: string
    engineRef?: string | null
    agentId: string
    deviceId: string | null
    title: string
    executionMode: 'server' | 'local'
    executorKind: 'dsh-builtin' | 'local-cli' | 'acp' | 'external-mcp' | 'custom'
    permissionMode?: 'read' | 'write' | 'full' | undefined
    modeId?: string | null | undefined
    switchId?: string | null
    reboundAt?: number | undefined
  }): Promise<SessionRow> {
    const id = newId('ses')
    const now = input.reboundAt ?? this.now()
    const permissionMode: 'read' | 'write' | 'full' = input.executorKind === 'external-mcp'
      ? 'read'
      : (input.permissionMode ?? 'full')
    const modeId = input.executorKind === 'external-mcp' ? null : (input.modeId ?? null)
    const planMode = modeId === 'plan'
    const writes = permissionMode !== 'read'
    const row = (await this.db.query<SessionRow>(
      `INSERT INTO sessions(
         id, agent_id, device_id, title, title_source, state, started_by, writes, permission_mode, mode_id, plan_mode, privacy, kind,
         worker, created_at, last_at, last_read_at, bot_id, execution_mode, executor_kind, rebound_at, rebound_switch_id, engine_ref
       ) VALUES ($1,$2,$3,$4,'user','idle','you',$5,$6,$13,$14,'normal','normal',false,$7,$7,$7,$8,$9,$10,$11,$12,$15)
       RETURNING ${SESSION_COLS}`,
      [
        id,
        input.agentId,
        input.deviceId,
        input.title,
        writes,
        permissionMode,
        now,
        input.botId,
        input.executionMode,
        input.executorKind,
        input.switchId ? now : null,
        input.switchId ?? null,
        modeId,
        planMode,
        input.engineRef ?? null,
      ],
    )).rows[0]!
    this.emit('onMeta', rowToMeta(row))
    return row
  }

  /**
   * Losslessly rebind an existing session to a new `(deviceId, agentId, executionMode, executorKind, engineRef)`
   * without touching its `id`, `session_events` timeline, `last_seq`, `reset_seq`, `turn_count`, `queue`,
   * `queued_count`, `title`, or `last_preview`. Resets `queue_revision` to 0 when the hosting device changes
   * so the newly bound device's fresh `SessionQueue` revisions are accepted cleanly.
   */
  async rebindSession(
    sessionId: string,
    target: {
      deviceId: string | null
      agentId: string
      botId: string
      executionMode: 'server' | 'local'
      executorKind: 'dsh-builtin' | 'local-cli' | 'acp' | 'external-mcp' | 'custom'
      engineRef: string | null
      reboundAt?: number | undefined
      switchId?: string | null | undefined
      clearModelEffort?: boolean | undefined
      allowBusy?: boolean | undefined
      expectedQueueRevision?: number | undefined
      permissionMode?: 'read' | 'write' | 'full' | undefined
      modeId?: string | null | undefined
      noticeText?: string | undefined
    },
  ): Promise<{ meta: SessionMeta; previous: { deviceId: string | null; agentId: string; engineRef: string | null; lastSeq: number; turnCount: number; queue: SessionQueueState['items'] } }> {
    const reboundAt = target.reboundAt ?? this.now()
    const clearModelEffort = target.clearModelEffort === true
    const nextPerm = target.permissionMode ?? null
    const hasExplicitModeId = target.modeId !== undefined
    const nextModeId = target.modeId ?? null
    const nextPlanMode = hasExplicitModeId ? nextModeId === 'plan' : null
    const out = await this.lanes.run(sessionId, () => this.db.tx(async (c) => {
      const cur = (await c.query<SessionRow>(`SELECT ${SESSION_COLS} FROM sessions WHERE id=$1 FOR UPDATE`, [sessionId])).rows[0]
      if (!cur) throw new ProtocolError('E_SESSION_NOT_FOUND', 'session not found')
      if (cur.state === 'archived') throw new ProtocolError('E_CONFLICT', 'cannot rebind an archived session')
      if (target.allowBusy === false && (cur.turn_active || cur.state === 'running' || cur.state === 'waiting_user')) {
        throw new ProtocolError('E_CONFLICT', 'session started another turn during executor handoff', { sessionId, state: cur.state })
      }
      if (target.expectedQueueRevision !== undefined && Number(cur.queue_revision) !== target.expectedQueueRevision) {
        throw new ProtocolError('E_CONFLICT', 'session queue changed during executor handoff; retry after refresh', { sessionId })
      }
      const deviceChanged = cur.device_id !== target.deviceId
      await c.query(`UPDATE leases SET released_at=$2, release_reason='rebound' WHERE session_id=$1 AND released_at IS NULL`, [sessionId, reboundAt])
      const nextState = cur.queued_count > 0 ? 'queued' : 'idle'
      const nextQueueRev = deviceChanged ? 0 : cur.queue_revision
      const updated = (await c.query<SessionRow>(
        `UPDATE sessions
            SET device_id = $2,
                agent_id = $3,
                engine_ref = $4,
                bot_id = $5,
                execution_mode = $6,
                executor_kind = $7,
                rebound_at = $8,
                rebound_switch_id = COALESCE($11, rebound_switch_id),
                model = CASE WHEN $12::boolean THEN NULL ELSE model END,
                effort = CASE WHEN $12::boolean THEN NULL ELSE effort END,
                mode_id = CASE WHEN $14::boolean THEN $15::text WHEN $12::boolean THEN NULL ELSE mode_id END,
                plan_mode = CASE WHEN $16::boolean IS NOT NULL THEN $16::boolean WHEN $12::boolean THEN false ELSE plan_mode END,
                permission_mode = COALESCE($13::text, permission_mode),
                state = $9,
                turn_active = false,
                writes = CASE WHEN $13::text IS NOT NULL THEN ($13::text <> 'read') ELSE false END,
                queue_revision = $10,
                last_at = GREATEST(last_at, $8)
          WHERE id = $1
         RETURNING ${SESSION_COLS}`,
        [
          sessionId,
          target.deviceId,
          target.agentId,
          target.engineRef,
          target.botId,
          target.executionMode,
          target.executorKind,
          reboundAt,
          nextState,
          nextQueueRev,
          target.switchId ?? null,
          clearModelEffort,
          nextPerm,
          hasExplicitModeId,
          nextModeId,
          nextPlanMode,
        ],
      )).rows[0]!
      await c.query(
        `UPDATE session_digest_head SET device_id = $2, agent_id = $3 WHERE session_id = $1`,
        [sessionId, target.deviceId, target.agentId],
      )
      this.lastQueueRevisions.delete(sessionId)
      return {
        meta: rowToMeta(updated),
        previous: {
          deviceId: cur.device_id,
          agentId: cur.agent_id,
          engineRef: cur.engine_ref,
          lastSeq: Number(cur.last_seq),
          turnCount: Number(cur.turn_count),
          queue: (cur.queue ?? []) as SessionQueueState['items'],
        },
      }
    }))
    this.emit('onMeta', out.meta)
    if (target.noticeText) {
      await this.append(null, sessionId, [{
        sessionId,
        agentPath: [],
        kind: 'notice',
        tone: 'info',
        text: target.noticeText,
        receivedAt: reboundAt,
      }]).catch((err: unknown) => {
        this.log.warn({ sessionId, err: err instanceof Error ? err.message : String(err) }, 'rebind notice append failed')
      })
    }
    return out
  }

  // ── reads ─────────────────────────────────────────────────────────────────────────────────────────────────────
  private readTx<T>(fn: (c: Tx) => Promise<T>): Promise<T> { return this.db.tx(fn, { isolation: 'REPEATABLE READ', readOnly: true }) }

  private async fetchAfter(c: Tx, sessionId: string, after: number, limit: number): Promise<EventRow[]> {
    return (await c.query<EventRow>(`SELECT seq, agent_path, payload, source, received_at FROM session_events WHERE session_id=$1 AND seq > $2 ORDER BY seq ASC LIMIT $3`, [sessionId, after, limit])).rows
  }

  /** `events.after(seq:N)`: catch-up. snapshotRequired only when recovery is impossible (cursor ahead / before reset / too many events). */
  async eventsAfter(sessionId: string, after: number, limit: number = LIMITS.defaultPageEvents): Promise<EventsAfterResponse> {
    const lim = Math.min(Math.max(1, limit), LIMITS.maxPageEvents)
    return this.readTx(async (c) => {
      const s = await this.getRow(sessionId, c)
      if (!s) throw new ProtocolError('E_SESSION_NOT_FOUND', 'session not found')
      const base = { sessionId, asOfSeq: s.last_seq, serverTime: this.now(), queue: this.queueOf(s) }
      const need = (reason: SnapshotRequiredReason): EventsAfterResponse => ({ ...base, events: [], nextCursor: formatCursor(after), hasMore: false, snapshotRequired: true, snapshotRequiredReason: reason })
      if (after > s.last_seq) return need('after_beyond_current')
      if (after < s.reset_seq) return need('before_reset')
      if (s.last_seq - after > this.cfg.catchupMaxEvents) return need('too_many_events')
      const rows = await this.fetchAfter(c, sessionId, after, lim + 1)
      const page = rows.slice(0, lim)
      const last = page[page.length - 1]?.seq ?? after
      return { ...base, events: page.map((r) => rowToEvent(sessionId, r)), nextCursor: formatCursor(last), hasMore: rows.length > lim, snapshotRequired: false }
    })
  }

  /** Latest window + watermark, all from one DB snapshot: every event with seq <= asOfSeq is reflected, none above it. */
  async snapshot(sessionId: string, limit: number = LIMITS.defaultPageEvents): Promise<SnapshotResponse> {
    const lim = Math.min(Math.max(1, limit), LIMITS.maxPageEvents)
    return this.readTx(async (c) => {
      const s = await this.getRow(sessionId, c)
      if (!s) throw new ProtocolError('E_SESSION_NOT_FOUND', 'session not found')
      const rows = (await c.query<EventRow>(
        `SELECT seq, agent_path, payload, source, received_at FROM session_events WHERE session_id=$1 AND seq <= $2 ORDER BY seq DESC LIMIT $3`, [sessionId, s.last_seq, lim + 1])).rows
      const hasMoreBefore = rows.length > lim
      const win = rows.slice(0, lim).reverse()

      // Build PendingRequestSummary for the still-open request ids so a client joining late
      // can render and answer them, including persistent DSH cards older than
      // the history window. Query by still-pending ids at this snapshot watermark.
      const pendingIds: string[] = s.pending_requests
      const requestRows = pendingIds.length ? (await c.query<EventRow>(
        `SELECT DISTINCT ON (payload->>'requestId') seq,agent_path,payload,source,received_at FROM session_events
         WHERE session_id=$1 AND seq<=$2 AND kind='app_request' AND payload->>'requestId'=ANY($3::text[])
         ORDER BY payload->>'requestId',seq DESC`, [sessionId,s.last_seq,pendingIds])).rows : []
      const detailMap = new Map<string, PendingRequestSummary>()
      for (const r of requestRows) {
        const p = r.payload as Record<string, unknown>
        const kind = p['kind']
        const rid = p['requestId']
        if (kind === 'app_request' && typeof rid === 'string' && pendingIds.includes(rid)) {
          const rkind = typeof p['requestKind'] === 'string' ? p['requestKind'] : (typeof p['type'] === 'string' ? p['type'] : 'unknown')
          const summary: PendingRequestSummary = { id: rid, kind: rkind }
          if (Array.isArray(p['options'])) summary.options = (p['options'] as Array<Record<string, unknown>>).map((o) => ({ id: String(o['id'] ?? ''), kind: String(o['kind'] ?? ''), name: String(o['name'] ?? '') }))
          if (Array.isArray(p['questions'])) summary.questions = (p['questions'] as Array<Record<string, unknown>>).map((q) => ({ id: String(q['id'] ?? ''), text: String(q['text'] ?? ''), options: Array.isArray(q['options']) ? q['options'] as Array<{id: string; label: string; hint?: string}> : [], ...(q['multi'] === true ? { multi: true } : {}), ...(q['allowOther'] === true ? { allowOther: true } : q['allowOther'] === false ? { allowOther: false } : {}), ...(q['secret'] === true ? { secret: true } : {}) }))
          if (typeof p['action'] === 'string') summary.action = p['action']
          if (typeof p['detail'] === 'string') summary.detail = p['detail']
          if (p['persistent'] === true) summary.persistent = true
          detailMap.set(rid, summary)
        }
      }
      const pendingRequestDetails: PendingRequestSummary[] = pendingIds.map((id) => detailMap.get(id) ?? { id, kind: 'unknown' })

      return {
        session: rowToMeta(s), asOfSeq: s.last_seq, cursor: formatCursor(s.last_seq), events: win.map((r) => rowToEvent(sessionId, r)),
        hasMoreBefore, oldestOrderSeq: win[0]?.seq ?? null, queue: this.queueOf(s), pendingRequests: s.pending_requests,
        pendingRequestDetails, serverTime: this.now(),
      }
    })
  }

  /** History page strictly before `beforeOrderSeq`; never touches the live cursor (response says `cursorAdvance: 'none'`). */
  async history(sessionId: string, before: number, limit: number = LIMITS.defaultPageEvents): Promise<{ sessionId: string; events: SessionEvent[]; hasMore: boolean; nextBeforeOrderSeq: number | null; cursorAdvance: 'none' }> {
    const lim = Math.min(Math.max(1, limit), LIMITS.maxPageEvents)
    return this.readTx(async (c) => {
      const s = await this.getRow(sessionId, c)
      if (!s) throw new ProtocolError('E_SESSION_NOT_FOUND', 'session not found')
      const rows = (await c.query<EventRow>(
        `SELECT seq, agent_path, payload, source, received_at FROM session_events WHERE session_id=$1 AND seq < $2 ORDER BY seq DESC LIMIT $3`, [sessionId, before, lim + 1])).rows
      const hasMore = rows.length > lim
      const win = rows.slice(0, lim).reverse()
      return { sessionId, events: win.map((r) => rowToEvent(sessionId, r)), hasMore, nextBeforeOrderSeq: hasMore ? (win[0]?.seq ?? null) : null, cursorAdvance: 'none' }
    })
  }

  // ── maintenance ───────────────────────────────────────────────────────────────────────────────────────────────
  /** Drop the stored events of a session (e.g. runtime reset). Cursors below the new `reset_seq` get `snapshotRequired: before_reset`. */
  async resetSession(sessionId: string): Promise<number> {
    const resetSeq = await this.lanes.run(sessionId, () => this.db.tx(async (c) => {
      const s = (await c.query<SessionRow>(`SELECT ${SESSION_COLS} FROM sessions WHERE id=$1 FOR UPDATE`, [sessionId])).rows[0]
      if (!s) throw new ProtocolError('E_SESSION_NOT_FOUND', 'session not found')
      this.bumpTimelineEpoch(sessionId)
      await c.query(`DELETE FROM session_events WHERE session_id=$1`, [sessionId])
      await c.query(`UPDATE sessions SET reset_seq=last_seq, turn_active=false, turn_count=0, pending_requests='[]', last_source=NULL, last_turn_reason=NULL, last_preview=NULL, working_mode=NULL, background_tasks='[]'::jsonb, last_unread_at=0 WHERE id=$1`, [sessionId])
      this.textStreams.delete(sessionId)
      this.turnTextStates.delete(sessionId)
      return s.last_seq
    }).finally(() => this.bumpTimelineEpoch(sessionId)))
    this.emit('onReset', sessionId, resetSeq)
    return resetSeq
  }

  async pruneRaw(maxAgeMs = 30 * 24 * 3600_000): Promise<number> {
    const r = await this.db.query(`DELETE FROM event_raw WHERE received_at < $1`, [this.now() - maxAgeMs])
    return r.rowCount ?? 0
  }

  async backlogStats(): Promise<{ sessions: number; events: number }> {
    const r = await this.db.query<{ s: number; e: number }>(`SELECT (SELECT count(*) FROM sessions)::bigint AS s, (SELECT count(*) FROM session_events)::bigint AS e`)
    return { sessions: r.rows[0]?.s ?? 0, events: r.rows[0]?.e ?? 0 }
  }

  newId = newId
}
