/** Row <-> protocol object mapping for sessions and events. Own work. */
import { type SessionEvent, type SessionEventDraft, type SessionMeta, type SessionState, type EventSource, type AgentModeDecl, type SlashCommandDecl, type WorkingMode, type BackgroundTaskSummary } from '@anywhereai/protocol'

export type TitleSource = 'default' | 'auto' | 'user' | 'engine'

export interface SessionRow {
  id: string; agent_id: string; device_id: string | null; title: string; cwd: string | null; engine_ref: string | null
  title_source?: TitleSource; model?: string | null; effort?: string | null
  no_project?: boolean; permission_mode?: 'read'|'write'|'full'; state: SessionState; started_by: 'you' | 'chief' | 'device'; writes: boolean; task_id: string | null; queued_count: number
  privacy: 'normal' | 'private' | 'sensitive'; kind: 'normal' | 'ask-fork'; parent_session_id: string | null
  /** An EXTRA conversation of a single-session Bot (monitor worker round); never its permanent one. */
  worker?: boolean
  turn_count: number; turn_active: boolean; last_seq: number; reset_seq: number; last_source: EventSource | null
  pending_requests: string[]; queue: unknown[]; queue_revision: number; created_at: number; last_at: number; last_read_at?: number; last_unread_at?: number
  /** Subquery column: latest turn_ended reason (not a real sessions column). */
  last_turn_reason?: string | null
  /** Collapsed last visible message preview (only stored/exposed when privacy === 'normal'). */
  last_preview?: string | null
  plan_mode?: boolean | null
  mode_id?: string | null
  available_modes?: AgentModeDecl[] | null
  commands?: SlashCommandDecl[] | null
  project_id?: string | null
  project_pin?: 'auto' | 'manual' | 'detached'
  working_mode?: WorkingMode | null
  background_tasks?: BackgroundTaskSummary[] | null
  bot_id?: string | null
  execution_mode?: 'server' | 'local' | null
  executor_kind?: 'dsh-builtin' | 'local-cli' | 'acp' | 'external-mcp' | 'custom' | null
  rebound_at?: number | null
  rebound_switch_id?: string | null
  last_human_turn_at?: number | null
  human_lease_until?: number | null
  human_presence_mode?: 'observer' | 'active' | null
  last_human_stopped_at?: number | null
  git_common_dir?: string | null
}

export function rowToMeta(r: SessionRow): SessionMeta {
  const m: SessionMeta = {
    id: r.id, agentId: r.agent_id, deviceId: r.device_id, title: r.title, state: r.state, startedBy: r.started_by, writes: r.writes,
    noProject:r.no_project??false, permissionMode:r.permission_mode??(r.writes?'write':'read'), queued: r.queued_count, privacy: r.privacy, kind: r.kind, createdAt: r.created_at, lastAt: r.last_at, lastSeq: r.last_seq, turnCount: r.turn_count,
    titleSource: r.title_source ?? 'default', pendingCount: Array.isArray(r.pending_requests) ? r.pending_requests.length : 0,
    projectId: r.project_id ?? null,
    projectPin: r.project_pin ?? 'auto',
  }
  if (typeof r.last_read_at === 'number' && r.last_read_at > 0) m.lastReadAt = r.last_read_at
  if (r.last_unread_at !== undefined && r.last_unread_at !== null) {
    const u = Number(r.last_unread_at)
    if (Number.isFinite(u) && u >= 0) m.lastUnreadAt = Math.trunc(u)
  }
  if (r.cwd !== null) m.cwd = r.cwd
  if (r.engine_ref !== null) m.engineRef = r.engine_ref
  if (r.task_id !== null) m.taskId = r.task_id
  if (r.parent_session_id !== null) m.parentSessionId = r.parent_session_id
  if (r.model !== null && r.model !== undefined) m.model = r.model
  if (r.effort !== null && r.effort !== undefined) m.effort = r.effort
  if (r.worker === true) m.worker = true
  if (r.last_turn_reason === 'done' || r.last_turn_reason === 'cancelled' || r.last_turn_reason === 'error' || r.last_turn_reason === 'overflow') m.lastTurnReason = r.last_turn_reason
  if (r.privacy === 'normal' && typeof r.last_preview === 'string' && r.last_preview !== '') m.lastPreview = r.last_preview
  if (typeof r.plan_mode === 'boolean') m.planMode = r.plan_mode
  if (typeof r.mode_id === 'string' && r.mode_id !== '') m.modeId = r.mode_id
  if (Array.isArray(r.available_modes)) m.availableModes = r.available_modes
  if (Array.isArray(r.commands)) m.commands = r.commands
  if (r.working_mode === 'monitoring') m.workingMode = 'monitoring'
  if (Array.isArray(r.background_tasks) && r.background_tasks.length > 0) m.backgroundTasks = r.background_tasks
  if (r.bot_id !== undefined && r.bot_id !== null) m.botId = r.bot_id
  if (r.execution_mode === 'server' || r.execution_mode === 'local') m.executionMode = r.execution_mode
  if (r.executor_kind) m.executorKind = r.executor_kind
  if (typeof r.rebound_at === 'number' && r.rebound_at > 0) m.reboundAt = Number(r.rebound_at)
  if (typeof r.last_human_turn_at === 'number' && r.last_human_turn_at > 0) m.lastHumanTurnAt = Number(r.last_human_turn_at)
  if (typeof r.human_lease_until === 'number' && r.human_lease_until > 0) m.humanLeaseUntil = Number(r.human_lease_until)
  if (r.human_presence_mode === 'observer' || r.human_presence_mode === 'active') m.humanPresenceMode = r.human_presence_mode
  if (typeof r.last_human_stopped_at === 'number' && r.last_human_stopped_at > 0) m.lastHumanStoppedAt = Number(r.last_human_stopped_at)
  if (typeof r.git_common_dir === 'string' && r.git_common_dir !== '') m.gitCommonDir = r.git_common_dir
  return m
}

/** Title any device/engine may claim; a session title is only taken when it is not the user's (bugfix-contract §3.7). */
export function isEngineTitle(title: string | undefined): title is string {
  return typeof title === 'string' && title.trim() !== '' && title.trim() !== 'New session'
}

/** Collapse whitespace and cut to `max` chars: the automatic title of a session taken from its first user message. */
export function autoTitleOf(text: string, max = 40): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : flat.slice(0, max).trimEnd()
}

export interface EventRow { seq: number; agent_path: string[]; payload: Record<string, unknown>; source: EventSource | null; received_at: number }

/** Envelope fields live in columns; everything else (kind + body + spanId/elided + unknown fields) stays in `payload`. */
export function splitDraft(d: SessionEventDraft): { payload: Record<string, unknown>; source: EventSource | undefined } {
  const { sessionId: _s, agentPath: _a, receivedAt: _r, source, ...rest } = d as SessionEventDraft & { seq?: number }
  delete (rest as { seq?: number }).seq
  return { payload: rest as Record<string, unknown>, source }
}

export function rowToEvent(sessionId: string, r: EventRow): SessionEvent {
  const e: Record<string, unknown> = { ...r.payload, sessionId, agentPath: r.agent_path, receivedAt: r.received_at, seq: r.seq }
  if (r.source) e['source'] = r.source
  return e as unknown as SessionEvent
}

/** Dedup key of a source: (stream '', seq, index 0) when the draft carries a source, otherwise null (hub-generated). */
export function sourceKey(s: EventSource | undefined): { stream: string; seq: number; index: number } | null {
  return s ? { stream: s.streamId ?? '', seq: s.seq, index: s.index ?? 0 } : null
}
