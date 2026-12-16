/**
 * Per-window monitor sessions ("worker sessions"): every extraction window runs in its OWN isolated monitor-bot
 * conversation, linked back through `source_windows.session_id` (migration 0035). Context isolation is the point:
 * one window's events, brief and document lookup never leak into the next window's conversation. The monitor bot's
 * permanent main conversation is untouched; worker sessions are extra, read-only sessions.
 *
 * Lifecycle (see /tmp/aa-monitor-worker-contract.md §B):
 *   claim → openWindowSession (new session, source_windows.session_id written) → deliver (with previous-window brief)
 *   → window completes done/skipped/failed → sweepWindowSessions archives the session (or leaves it for a later tick
 *   when the device is offline — archiving NEVER blocks the window state machine).
 * A retried window opens a fresh session and overwrites `session_id`; the previous attempt is archived first when it is
 * still open (best effort) so no orphan session survives.
 */
import { ProtocolError } from '@anywhereai/protocol'
import type { Config } from '../config.ts'
import type { Db } from '../db/pool.ts'
import type { Hub } from '../hub/hub.ts'
import type { Log } from '../util/logger.ts'
import type { WindowRow } from './windows.ts'

/** What these helpers need: the DB, just the two hub operations, a logger, and the archive-age config. */
export interface WorkerSessionDeps {
  db: Db
  hub: Pick<Hub, 'openSession' | 'archiveSession'>
  log: Log
  cfg: Pick<Config, 'AA_MONITOR_WORKER_ARCHIVE_MIN'>
}

/** Session link of one window, as exposed to the API and MCP tools. */
export interface WindowSessionInfo {
  sessionId: string | null
  sessionArchived: boolean
}

/** Context summary of the window that came before this one (same source + monitored subject). */
export interface PreviousWindowBrief {
  /** previous done window's event watermark, e.g. `event #123 · 2026-11-20T02:00:00.000Z`; `无` when there is none */
  watermark: string
  /** up to 5 candidate titles of that window (what was already recorded), one per line; `无` when empty */
  summary: string
}

export interface ArchiveWindowSessionResult {
  archived: boolean
  sessionId?: string | undefined
  /** protocol error code when the device could not archive it right now (the sweep retries) */
  error?: string | undefined
}

/** Upper bound of windows archived per tick; keeps one sweep bounded when many sessions finished. */
const ARCHIVE_BATCH = 50

const windowTitle = (windowId: string): string => `监控窗口 ${windowId.slice(-8)}`

/** Log-safe session identity: never the whole id (log hygiene), just enough to correlate. */
const sessionRef = (sessionId: string): string => `…${sessionId.slice(-8)}`

const isoOf = (ms: number | null): string => (ms === null ? '未知时间' : new Date(ms).toISOString())

/**
 * The previous done window of the same source+subject, as an injection-ready brief: its event watermark (so the
 * monitor knows what has already been consumed) and the candidate titles it produced (so notes are not duplicated).
 */
export async function previousWindowBrief(db: Db, win: Pick<WindowRow, 'id' | 'source_id' | 'subject_id' | 'from_event_id'>): Promise<PreviousWindowBrief> {
  const prev = (await db.query<{ id: string; to_event_id: number; last_occurred_at: number | null; processed_at: number | null }>(
    `SELECT id, to_event_id, last_occurred_at, processed_at FROM source_windows
      WHERE source_id=$1 AND subject_id IS NOT DISTINCT FROM $2 AND state='done' AND to_event_id < $3
      ORDER BY to_event_id DESC, id DESC LIMIT 1`,
    [win.source_id, win.subject_id, win.from_event_id])).rows[0]
  if (prev === undefined) return { watermark: '无', summary: '无' }
  const titles = (await db.query<{ title: string }>(
    `SELECT title FROM candidates WHERE window_id=$1 ORDER BY created_at, id LIMIT 5`, [prev.id]))
    .rows.map((r) => r.title.trim()).filter((t) => t !== '')
  return {
    watermark: `event #${String(prev.to_event_id)} · ${isoOf(prev.last_occurred_at ?? prev.processed_at)}`,
    summary: titles.length === 0 ? '无' : titles.map((t, i) => `${String(i + 1)}. ${t}`).join('\n'),
  }
}

/**
 * Open the worker session of one window and link it: hub session with `worker:true` (read-only, isolated context),
 * then `source_windows.session_id` + `session_archived=false`. A leftover session from an earlier attempt of the same
 * window is archived first (best effort) so a retry never orphans it.
 */
export async function openWindowSession(
  deps: WorkerSessionDeps,
  win: Pick<WindowRow, 'id'>,
  o: {
    agentId: string
    deviceId: string
    botId?: string | undefined
    executorKind?: import('@anywhereai/protocol').BotExecutorKind | undefined
    model?: string | undefined
    effort?: string | undefined
  },
): Promise<string> {
  const row = (await deps.db.query<{ session_id: string | null; session_archived: boolean }>(
    `SELECT session_id, session_archived FROM source_windows WHERE id=$1`, [win.id])).rows[0]
  if (row === undefined) throw new ProtocolError('E_NOT_FOUND', 'window not found')
  if (row.session_id !== null && row.session_id !== undefined && row.session_archived !== true) {
    const old = await archiveWindowSession(deps, win.id, { allowProcessing: true, expectedSessionId: row.session_id })
    if (!old.archived) deps.log.debug({ windowId: win.id, code: old.error, session: old.sessionId === undefined ? null : sessionRef(old.sessionId) }, 'previous window session could not be archived before retry; sweep retries')
  }
  const isDsh = !o.executorKind || o.executorKind === 'dsh-builtin'
  const cleanModel = o.model && o.model !== 'dsh-default' ? o.model : undefined
  // `worker:true` is the hub contract for an extra, isolated bot conversation (contract §A).
  const params: Parameters<Hub['openSession']>[0] & { worker: true } = {
    deviceId: o.deviceId,
    agentId: o.agentId,
    mode: 'new',
    ...(isDsh ? { engineRef: o.agentId } : {}),
    ...(o.botId ? { botId: o.botId } : {}),
    ...(cleanModel ? { model: cleanModel } : {}),
    ...(o.effort ? { effort: o.effort } : {}),
    worker: true,
    permissionMode: 'read',
    writes: false,
    startedBy: 'chief',
    title: windowTitle(win.id),
  }
  const opened = await deps.hub.openSession(params)
  const sessionId = opened.session.id
  const upd = await deps.db.query(`UPDATE source_windows SET session_id=$2, session_archived=false WHERE id=$1`, [win.id, sessionId])
  if ((upd.rowCount ?? 0) === 0) throw new ProtocolError('E_NOT_FOUND', 'window not found')
  return sessionId
}

/**
 * Archive the worker session of one window. Idempotent: an absent session or an already-archived one is a no-op.
 * Device errors (offline, unknown session) are NOT thrown and leave `session_archived=false` for the next sweep —
 * the window state machine must never be blocked by archive trouble.
 */
export async function archiveWindowSession(
  deps: WorkerSessionDeps,
  windowId: string,
  opts: { allowProcessing?: boolean; expectedSessionId?: string } = {},
): Promise<ArchiveWindowSessionResult> {
  const row = (await deps.db.query<{ state: string; session_id: string | null; session_archived: boolean }>(
    `SELECT state, session_id, session_archived FROM source_windows WHERE id=$1`, [windowId])).rows[0]
  if (row === undefined) return { archived: false, error: 'E_NOT_FOUND' }
  const sessionId = row.session_id
  if (sessionId === null || sessionId === undefined) return { archived: false }
  if (opts.expectedSessionId !== undefined && sessionId !== opts.expectedSessionId) {
    return { archived: false, sessionId }
  }
  if (!opts.allowProcessing && row.state === 'processing') {
    return { archived: false, sessionId, error: 'E_CONFLICT' }
  }
  if (row.session_archived) return { archived: true, sessionId }
  try {
    const r = await deps.hub.archiveSession(sessionId)
    if (!r.archived) return { archived: false, sessionId, error: 'E_NOT_ARCHIVED' }
    await deps.db.query(`UPDATE source_windows SET session_archived=true WHERE id=$1 AND session_id=$2`, [windowId, sessionId])
    return { archived: true, sessionId }
  } catch (e) {
    const code = e instanceof ProtocolError ? e.code : 'E_INTERNAL'
    if (code === 'E_SESSION_NOT_FOUND' || code === 'E_NOT_FOUND' || code === 'E_SESSION_ARCHIVED') {
      await deps.db.query(`UPDATE source_windows SET session_archived=true WHERE id=$1 AND session_id=$2`, [windowId, sessionId])
      return { archived: true, sessionId }
    }
    deps.log.debug({ windowId, code, session: sessionRef(sessionId) }, 'window session archive deferred to the next sweep')
    return { archived: false, sessionId, error: code }
  }
}

/**
 * Archive finished windows' sessions: (a) terminal windows (done/skipped/failed) that still have a session, and
 * (b) windows stuck back in `closed` whose session is older than `AA_MONITOR_WORKER_ARCHIVE_MIN` (retry leftovers).
 * Returns how many sessions were archived this tick. Offline devices simply stay queued for the next tick.
 */
export async function sweepWindowSessions(deps: WorkerSessionDeps, now = Date.now()): Promise<number> {
  const archiveBefore = now - Math.max(1, deps.cfg.AA_MONITOR_WORKER_ARCHIVE_MIN) * 60_000
  const rows = (await deps.db.query<{ id: string; session_id: string }>(
    `SELECT id, session_id FROM source_windows
      WHERE session_id IS NOT NULL AND session_archived=false
        AND (state IN ('done','skipped','failed') OR (state='closed' AND closed_at < $1))
      ORDER BY closed_at, id LIMIT ${String(ARCHIVE_BATCH)}`, [archiveBefore])).rows
  let archived = 0
  for (const r of rows) if ((await archiveWindowSession(deps, r.id, { expectedSessionId: r.session_id })).archived) archived++
  return archived
}

/** Session link of one window (for the HTTP API and MCP tools); undefined when the window does not exist. */
export async function getWindowSession(db: Db, windowId: string): Promise<(WindowSessionInfo & { windowId: string }) | undefined> {
  const row = (await db.query<{ id: string; session_id: string | null; session_archived: boolean }>(
    `SELECT id, session_id, session_archived FROM source_windows WHERE id=$1`, [windowId])).rows[0]
  if (row === undefined) return undefined
  return { windowId: row.id, sessionId: row.session_id, sessionArchived: row.session_archived === true }
}

/** Session links of many windows in one query (list endpoints); a missing window is simply absent from the map. */
export async function windowSessionMap(db: Db, windowIds: readonly string[]): Promise<Map<string, WindowSessionInfo>> {
  const map = new Map<string, WindowSessionInfo>()
  const ids = [...new Set(windowIds.filter((id) => id !== ''))]
  if (ids.length === 0) return map
  const rows = (await db.query<{ id: string; session_id: string | null; session_archived: boolean }>(
    `SELECT id, session_id, session_archived FROM source_windows WHERE id = ANY($1::text[])`, [ids])).rows
  for (const row of rows) map.set(row.id, { sessionId: row.session_id, sessionArchived: row.session_archived === true })
  return map
}
