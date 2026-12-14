/**
 * Window builder / queue for the extraction pipeline (design §2 step ①). Own work.
 * Windows are derived from the durable `source_events` rows: same subject, closed by an idle gap or by size.
 * `source_events.id` is the core-assigned order (BIGSERIAL), so windows never depend on the source's own clock.
 */
import { randomBytes } from 'node:crypto'
import type { Db } from '../db/pool.ts'

export interface WindowRow {
  id: string; source_id: string; subject_id: string | null; subject_kind: string | null
  from_event_id: number; to_event_id: number; event_count: number
  first_occurred_at: number | null; last_occurred_at: number | null
  closed_reason: string; state: string; attempts: number; next_attempt_at: number | null
  last_error: string | null; closed_at: number; processed_at: number | null
  /** The independent monitor session that processed this window (0035); null when the legacy single-session mode ran it. */
  session_id?: string | null
  /** true once that session has been archived on the device (sweep retries while it is false). */
  session_archived?: boolean
}
export interface EventRow { id: number; external_id: string; subject_id: string | null; subject_kind: string | null; kind: string; occurred_at: number; received_at: number; actor: string; conversation: string; title: string; text: string }
type WindowBuildEventRow = Pick<EventRow, 'id' | 'subject_id' | 'subject_kind' | 'kind' | 'occurred_at' | 'received_at'>

export interface WindowOpts { idleMinutes?: number; maxEvents?: number; maxSources?: number; scanEvents?: number }
const newId = (): string => 'win_' + randomBytes(9).toString('base64url')
const WINDOW_BUILD_LOCK_NS = 727_011
const WINDOW_CLAIM_LOCK_NS = 727_012

/**
 * Per-source scan floor: every `source_events.id` below it is already inside a window, so `buildWindows` starts its index
 * range there instead of re-reading every retained event of the source each tick. Kept in memory (a restart rescans once).
 * Only ids received at least FLOOR_SETTLE_MS ago advance it, so an ingest transaction that allocated a smaller id but commits
 * late is still picked up.
 */
const scanFloors = new WeakMap<object, Map<string, number>>()
const FLOOR_SETTLE_MS = 10 * 60_000
function floorsOf(db: Db): Map<string, number> {
  let m = scanFloors.get(db)
  if (!m) { m = new Map(); scanFloors.set(db, m) }
  return m
}

interface Group { subjectId: string | null; subjectKind: string | null; events: WindowBuildEventRow[] }

const isDocEvent = (e: WindowBuildEventRow): boolean => e.kind === 'meeting' || e.kind === 'note'

function occurredRange(win: readonly WindowBuildEventRow[]): { first: number; last: number } {
  let first = win[0]!.occurred_at
  let last = win[0]!.occurred_at
  for (let i = 1; i < win.length; i++) {
    const t = win[i]!.occurred_at
    if (t < first) first = t
    if (t > last) last = t
  }
  return { first, last }
}

/** Split one subject's events into windows by idle gap / size; a trailing window stays open until it is idle. */
function split(events: WindowBuildEventRow[], idleMs: number, maxEvents: number, now: number): { closed: WindowBuildEventRow[][]; openRemainder: number } {
  const closed: WindowBuildEventRow[][] = []
  let cur: WindowBuildEventRow[] = []
  let curMaxOccurredAt = 0
  let curDocBatch = true
  const flush = (): void => {
    if (cur.length > 0) {
      closed.push(cur)
      cur = []
      curMaxOccurredAt = 0
      curDocBatch = true
    }
  }
  const docIdleMs = Math.min(idleMs, 60_000)
  for (const e of events) {
    if (cur.length > 0) {
      const gapIdleMs = curDocBatch && isDocEvent(e) ? docIdleMs : idleMs
      if (e.occurred_at - curMaxOccurredAt > gapIdleMs || cur.length >= maxEvents) flush()
    }
    if (cur.length === 0) {
      curMaxOccurredAt = e.occurred_at
      curDocBatch = isDocEvent(e)
    } else {
      if (e.occurred_at > curMaxOccurredAt) curMaxOccurredAt = e.occurred_at
      if (!isDocEvent(e)) curDocBatch = false
    }
    cur.push(e)
  }
  if (cur.length === 0) return { closed, openRemainder: 0 }
  // Meeting transcripts and standalone notes are complete documents rather than ongoing chat threads,
  // so close their trailing window after a short 1-minute debounce (still grouping chunks pushed in a batch).
  const trailingIdleMs = curDocBatch ? docIdleMs : idleMs
  const idleReached = now - curMaxOccurredAt >= trailingIdleMs
  const full = cur.length >= maxEvents
  if (idleReached || full) flush()
  else return { closed, openRemainder: cur.length }
  return { closed, openRemainder: 0 }
}

/** Create windows for every analysed source. Idempotent even when subject_id is NULL (advisory lock + NOT EXISTS). */
export async function buildWindows(db: Db, opts: WindowOpts = {}, now = Date.now()): Promise<{ created: number; sources: number }> {
  const idleMs = Math.max(1, opts.idleMinutes ?? 10) * 60_000
  const maxEvents = Math.max(1, opts.maxEvents ?? 50)
  const scanEvents = Math.min(Math.max(opts.scanEvents ?? 5_000, 1), 20_000)
  const sources = (await db.query<{ id: string }>(
    `SELECT s.id FROM information_sources s
       LEFT JOIN extraction_policies p ON p.source_id = s.id
      WHERE s.paused = false AND s.cloud_analysis = true AND COALESCE(p.default_level, 'approve') <> 'off'
      ORDER BY s.created_at LIMIT $1`, [opts.maxSources ?? 50])).rows
  let created = 0
  const floors = floorsOf(db)
  for (const s of sources) {
    const floor = floors.get(s.id) ?? 0
    created += await db.tx(async (tx) => {
      await tx.query(`SELECT pg_advisory_xact_lock($1::int, hashtext($2))`, [WINDOW_BUILD_LOCK_NS, s.id])
      // Track watermark per (source_id, subject_id) so closing a window on subject B never skips open events of subject A.
      const events = (await tx.query<WindowBuildEventRow>(
        `SELECT e.id, e.subject_id, e.subject_kind, e.kind, e.occurred_at, e.received_at
           FROM source_events e
           LEFT JOIN (
             SELECT COALESCE(subject_id, '') AS subject_key, MAX(to_event_id) AS max_id
               FROM source_windows
              WHERE source_id = $1 AND to_event_id >= $3
              GROUP BY COALESCE(subject_id, '')
           ) w ON w.subject_key = COALESCE(e.subject_id, '')
          WHERE e.source_id = $1 AND e.id >= $3 AND e.id > COALESCE(w.max_id, 0)
          ORDER BY e.id LIMIT $2`, [s.id, scanEvents, floor])).rows
      if (events.length === 0) return 0
      const groups = new Map<string, Group>()
      for (const e of events) {
        const key = e.subject_id ?? ''
        const g = groups.get(key) ?? { subjectId: e.subject_id, subjectKind: e.subject_kind, events: [] }
        g.events.push(e)
        if (g.subjectKind === null && e.subject_kind !== null) g.subjectKind = e.subject_kind
        groups.set(key, g)
      }
      let added = 0
      // Next floor: the first event still left open, else just past the scan; never past an unsettled id.
      // An uncommitted id is newer than every settled event, so it lies above the last settled id before the first recent one.
      let nextFloor = Number(events[events.length - 1]!.id) + 1
      let prevId = floor - 1
      for (const e of events) {
        if (Number(e.received_at) > now - FLOOR_SETTLE_MS) { nextFloor = Math.min(nextFloor, prevId + 1); break }
        prevId = Number(e.id)
      }
      for (const g of groups.values()) {
        const { closed, openRemainder } = split(g.events, idleMs, maxEvents, now)
        if (openRemainder > 0) nextFloor = Math.min(nextFloor, Number(g.events[g.events.length - openRemainder]!.id))
        for (const win of closed) {
          const first = win[0] as WindowBuildEventRow
          const last = win[win.length - 1] as WindowBuildEventRow
          const range = occurredRange(win)
          const reason = g.subjectKind === 'meeting' || win.every((e) => e.kind === 'meeting') ? 'meeting_end' : win.length >= maxEvents ? 'size' : 'idle'
          // Guard NULL subject_id explicitly (standard SQL UNIQUE treats NULL != NULL).
          const r = await tx.query(
            `INSERT INTO source_windows(id, source_id, subject_id, subject_kind, from_event_id, to_event_id, event_count, first_occurred_at, last_occurred_at, closed_reason, state, closed_at)
             SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'closed',$11
              WHERE NOT EXISTS (
                SELECT 1 FROM source_windows
                 WHERE source_id = $2 AND subject_id IS NOT DISTINCT FROM $3 AND from_event_id = $5
              )
             ON CONFLICT (source_id, subject_id, from_event_id) DO NOTHING`,
            [newId(), s.id, g.subjectId, g.subjectKind, first.id, last.id, win.length, range.first, range.last, reason, now])
          added += r.rowCount ?? 0
        }
      }
      if (nextFloor > floor) floors.set(s.id, nextFloor)
      return added
    })
  }
  return { created, sources: sources.length }
}

/** Close the newest open tail of one source (the `分析` button / API "process now"), chunked by `maxEvents` so downstream caps never drop events. */
export async function closePendingTail(db: Db, sourceId: string, now = Date.now(), maxEvents = 50): Promise<{ created: number }> {
  const chunkCap = Math.max(1, maxEvents)
  const created = await db.tx(async (tx) => {
    await tx.query(`SELECT pg_advisory_xact_lock($1::int, hashtext($2))`, [WINDOW_BUILD_LOCK_NS, sourceId])
    const events = (await tx.query<WindowBuildEventRow>(
      `SELECT e.id, e.subject_id, e.subject_kind, e.kind, e.occurred_at, e.received_at
         FROM source_events e
         LEFT JOIN (
           SELECT COALESCE(subject_id, '') AS subject_key, MAX(to_event_id) AS max_id
             FROM source_windows
            WHERE source_id = $1
            GROUP BY COALESCE(subject_id, '')
         ) w ON w.subject_key = COALESCE(e.subject_id, '')
        WHERE e.source_id = $1 AND e.id > COALESCE(w.max_id, 0)
        ORDER BY e.id LIMIT 20000`, [sourceId])).rows
    let added = 0
    const groups = new Map<string, Group>()
    for (const e of events) {
      const key = e.subject_id ?? ''
      const g = groups.get(key) ?? { subjectId: e.subject_id, subjectKind: e.subject_kind, events: [] }
      g.events.push(e)
      if (g.subjectKind === null && e.subject_kind !== null) g.subjectKind = e.subject_kind
      groups.set(key, g)
    }
    for (const g of groups.values()) {
      for (let i = 0; i < g.events.length; i += chunkCap) {
        const chunk = g.events.slice(i, i + chunkCap)
        const first = chunk[0] as WindowBuildEventRow
        const last = chunk[chunk.length - 1] as WindowBuildEventRow
        const range = occurredRange(chunk)
        const r = await tx.query(
          `INSERT INTO source_windows(id, source_id, subject_id, subject_kind, from_event_id, to_event_id, event_count, first_occurred_at, last_occurred_at, closed_reason, state, closed_at)
           SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,'manual','closed',$10
            WHERE NOT EXISTS (
              SELECT 1 FROM source_windows
               WHERE source_id = $2 AND subject_id IS NOT DISTINCT FROM $3 AND from_event_id = $5
            )
           ON CONFLICT (source_id, subject_id, from_event_id) DO NOTHING`,
          [newId(), sourceId, g.subjectId, g.subjectKind, first.id, last.id, chunk.length, range.first, range.last, now])
        added += r.rowCount ?? 0
      }
    }
    return added
  })
  return { created }
}

/** Atomically take the oldest due window for processing (optionally scoped to one `sourceId` and/or enforcing a global in-flight `maxProcessing` cap). */
export async function claimWindow(
  db: Db,
  now = Date.now(),
  deadlineMs = 15 * 60_000,
  sourceOrOpts?: string | { sourceId?: string | undefined; maxProcessing?: number | undefined },
): Promise<WindowRow | undefined> {
  const sourceId = typeof sourceOrOpts === 'string' ? sourceOrOpts : sourceOrOpts?.sourceId
  const cap = typeof sourceOrOpts === 'object' ? sourceOrOpts?.maxProcessing : undefined
  if (cap !== undefined && cap > 0) {
    return db.tx(async (tx) => {
      await tx.query(`SELECT pg_advisory_xact_lock($1::int, 1)`, [WINDOW_CLAIM_LOCK_NS])
      const active = Number((await tx.query<{ n: string }>(`SELECT count(*)::text AS n FROM source_windows WHERE state='processing'`)).rows[0]?.n ?? 0)
      if (active >= cap) return undefined
      const r = await tx.query<WindowRow>(
        `UPDATE source_windows SET state='processing', attempts=attempts+1, next_attempt_at=$2
          WHERE id = (SELECT id FROM source_windows
                       WHERE state='closed'
                         AND ($3::text IS NULL OR source_id = $3)
                         AND (next_attempt_at IS NULL OR next_attempt_at <= $1)
                       ORDER BY closed_at, id LIMIT 1 FOR UPDATE SKIP LOCKED)
          RETURNING *`, [now, now + deadlineMs, sourceId ?? null])
      return r.rows[0]
    })
  }
  const r = await db.query<WindowRow>(
    `UPDATE source_windows SET state='processing', attempts=attempts+1, next_attempt_at=$2
      WHERE id = (SELECT id FROM source_windows
                   WHERE state='closed'
                     AND ($3::text IS NULL OR source_id = $3)
                     AND (next_attempt_at IS NULL OR next_attempt_at <= $1)
                   ORDER BY closed_at, id LIMIT 1 FOR UPDATE SKIP LOCKED)
      RETURNING *`, [now, now + deadlineMs, sourceId ?? null])
  return r.rows[0]
}

/** Requeue windows whose processing deadline passed (a bot turn that never completed). Returns the number requeued. */
export async function requeueStaleWindows(db: Db, now = Date.now()): Promise<number> {
  const r = await db.query(
    `UPDATE source_windows SET state='closed', next_attempt_at=null, last_error=COALESCE(last_error,'处理超时，已重新排队')
      WHERE state='processing' AND next_attempt_at IS NOT NULL AND next_attempt_at <= $1`, [now])
  return r.rowCount ?? 0
}

export async function completeWindow(db: Db, id: string, state: 'done' | 'skipped' | 'failed' | 'closed', o: { error?: string | undefined; retryAt?: number | undefined } = {}, now = Date.now()): Promise<void> {
  await db.query(
    `UPDATE source_windows SET state=$2, processed_at=$3, last_error=$4, next_attempt_at=$5 WHERE id=$1`,
    [id, state, state === 'done' || state === 'skipped' ? now : null, o.error === undefined ? null : o.error.slice(0, 2000), o.retryAt ?? null])
}

/** Events of one window, scoped strictly to the window's subject in core order. */
export async function windowEvents(
  db: Db,
  w: Pick<WindowRow, 'source_id' | 'subject_id' | 'from_event_id' | 'to_event_id'>,
  limit = 200,
): Promise<EventRow[]> {
  return (await db.query<EventRow>(
    `SELECT id, external_id, subject_id, subject_kind, kind, occurred_at, received_at, actor, conversation, title, text
       FROM source_events
      WHERE source_id=$1
        AND id BETWEEN $2 AND $3
        AND (($4::text IS NULL AND subject_id IS NULL) OR subject_id = $4)
      ORDER BY id LIMIT $5`,
    [w.source_id, w.from_event_id, w.to_event_id, w.subject_id, limit])).rows
}

/** Queue depth for the source page. */
export async function windowStats(db: Db, sourceId?: string): Promise<{ sourceId: string; pending: number; processing: number; lastProcessedAt: number | null; lastError: string | null }[]> {
  const rows = (await db.query<{ source_id: string; pending: string; processing: string; last_processed_at: number | null; last_error: string | null }>(
    `SELECT source_id,
            count(*) FILTER (WHERE state='closed')::text AS pending,
            count(*) FILTER (WHERE state='processing')::text AS processing,
            max(processed_at) AS last_processed_at,
            (SELECT w2.last_error FROM source_windows w2 WHERE w2.source_id=w.source_id AND w2.last_error IS NOT NULL ORDER BY w2.closed_at DESC LIMIT 1) AS last_error
       FROM source_windows w ${sourceId !== undefined ? 'WHERE source_id=$1' : ''} GROUP BY source_id`, sourceId !== undefined ? [sourceId] : [])).rows
  return rows.map((r) => ({ sourceId: r.source_id, pending: Number(r.pending), processing: Number(r.processing), lastProcessedAt: r.last_processed_at, lastError: r.last_error }))
}

/** Old windows are deleted with their source; failed ones can be retried by the user with a fresh attempt budget. */
export async function retryWindow(db: Db, id: string, now = Date.now()): Promise<boolean> {
  const r = await db.query(`UPDATE source_windows SET state='closed', attempts=0, next_attempt_at=NULL, last_error=NULL WHERE id=$1 AND state IN ('failed','skipped')`, [id])
  void now
  return (r.rowCount ?? 0) > 0
}
