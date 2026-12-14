/**
 * Durable Postgres-backed SSE replay log & pruning watermark store for `/api/v1/client/events` and `/api/v1/chief/events`.
 * Own work. Ensures strictly monotonic per-stream cursors across Core restarts and explicit `gap`/`reset` signaling on pruned/stale cursors.
 */
import { sanitizePgText, sanitizePgValue } from '@anywhereai/protocol'
import type { Db } from '../db/pool.ts'
import type { Log } from '../util/logger.ts'

const MAX_PENDING_PER_KIND = 10_000
const MAX_PENDING_BYTES_PER_KIND = 16 * 1024 * 1024
/**
 * Entries are held this long before a batch INSERT, so a streaming turn (one frame per text delta) is written as a few
 * multi-row INSERTs instead of one round trip per frame. Readers (`since`/`latest`) and shutdown call `flush()`, which
 * skips the wait, so nothing read through this store is ever missing an enqueued entry.
 */
const BATCH_DELAY_MS = 15
const DRAIN_BATCH_ROWS = 200
const isPgEncodingError = (err: unknown): boolean => {
  const code = err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
    ? (err as { code: string }).code
    : undefined
  return code === '22P05' || code === '22021' || code === '22P02'
}

export type SseStreamKind = 'client' | 'chief'

export interface ReplayEventRow<T = unknown> {
  id: number
  eventType: string
  sessionId: string | null
  payload: T
  createdAt: number
}

export interface ReplayPage<T = unknown> {
  events: ReplayEventRow<T>[]
  gap: boolean
  gapReason?: 'pruned' | 'cursor_ahead'
  lastId: number
  hasMore: boolean
}

interface QueuedEntry {
  streamSeq: number
  eventType: string
  sessionId: string | null
  payload: unknown
  approxBytes: number
  createdAt: number
}

function estimatePayloadBytes(v: unknown): number {
  if (v === null || v === undefined) return 16
  if (typeof v === 'string') return v.length * 2 + 16
  if (typeof v !== 'object') return 32
  try { return JSON.stringify(v).length } catch { return 512 }
}

export async function pruneSseReplay(
  db: Db,
  opts: { maxAgeMs: number; maxRowsPerKind: number; now?: number },
): Promise<number> {
  const now = opts.now ?? Date.now()
  const ageCutoff = now - opts.maxAgeMs
  let removed = 0
  for (const kind of ['client', 'chief'] as const) {
    removed += await db.tx(async (c) => {
      const ageRes = await c.query<{ cut: number | null }>(
        `SELECT MAX(stream_seq) AS cut FROM sse_replay_events WHERE stream_kind = $1 AND created_at < $2`,
        [kind, ageCutoff],
      )
      const countRes = await c.query<{ cut: number | null }>(
        `SELECT stream_seq AS cut FROM sse_replay_events WHERE stream_kind = $1 ORDER BY stream_seq DESC OFFSET $2 LIMIT 1`,
        [kind, opts.maxRowsPerKind],
      )
      const cutoff = Math.max(ageRes.rows[0]?.cut ?? 0, countRes.rows[0]?.cut ?? 0)
      if (cutoff <= 0) return 0
      const del = await c.query(
        `DELETE FROM sse_replay_events WHERE stream_kind = $1 AND stream_seq <= $2`,
        [kind, cutoff],
      )
      await c.query(
        `UPDATE sse_replay_watermarks
            SET pruned_before_id = GREATEST(pruned_before_id, $2), updated_at = $3
          WHERE stream_kind = $1`,
        [kind, cutoff + 1, now],
      )
      return del.rowCount ?? 0
    })
  }
  return removed
}

export class SseReplayStore {
  private readonly db: Db
  private readonly log: Log | undefined
  private readonly nextSeq: Record<SseStreamKind, number> = { client: 1, chief: 1 }
  private readonly prunedBefore: Record<SseStreamKind, number> = { client: 0, chief: 0 }
  private readonly pending: Record<SseStreamKind, QueuedEntry[]> = { client: [], chief: [] }
  private readonly pendingBytes: Record<SseStreamKind, number> = { client: 0, chief: 0 }
  private readonly scheduled: Record<SseStreamKind, boolean> = { client: false, chief: false }
  private readonly lastDrainFailed: Record<SseStreamKind, boolean> = { client: false, chief: false }
  private readonly lanes: Record<SseStreamKind, Promise<void>> = {
    client: Promise.resolve(),
    chief: Promise.resolve(),
  }
  private readonly timers: Record<SseStreamKind, ReturnType<typeof setTimeout> | null> = { client: null, chief: null }

  constructor(db: Db, log?: Log) {
    this.db = db
    this.log = log
  }

  async init(): Promise<void> {
    const rows = (
      await this.db.query<{ stream_kind: SseStreamKind; pruned_before_id: number; max_seq: number }>(
        `SELECT w.stream_kind,
                w.pruned_before_id,
                COALESCE((SELECT MAX(e.stream_seq) FROM sse_replay_events e WHERE e.stream_kind = w.stream_kind), 0) AS max_seq
           FROM sse_replay_watermarks w`,
      )
    ).rows
    for (const r of rows) {
      this.prunedBefore[r.stream_kind] = r.pruned_before_id
      this.nextSeq[r.stream_kind] = Math.max(r.max_seq, r.pruned_before_id > 0 ? r.pruned_before_id - 1 : 0, 0) + 1
    }
  }

  lastKnownSeq(kind: SseStreamKind): number {
    return this.nextSeq[kind] - 1
  }

  prunedBeforeId(kind: SseStreamKind): number {
    return this.prunedBefore[kind]
  }

  /**
   * Synchronously allocate a monotonic durable sequence number and schedule a serialized batch INSERT.
   * Call `flush(kind)` before reading from Postgres or shutting down.
   */
  enqueue(
    kind: SseStreamKind,
    eventType: string,
    payloadOrFactory: unknown | ((seq: number) => unknown),
    sessionId?: string,
    createdAt = Date.now(),
  ): number {
    const streamSeq = this.nextSeq[kind]++
    const payload = typeof payloadOrFactory === 'function' ? (payloadOrFactory as (seq: number) => unknown)(streamSeq) : payloadOrFactory
    const queue = this.pending[kind]
    const approxBytes = estimatePayloadBytes(payload)
    let dropped = 0
    while (queue.length >= MAX_PENDING_PER_KIND || (this.pendingBytes[kind] + approxBytes > MAX_PENDING_BYTES_PER_KIND && queue.length > 0)) {
      const evicted = queue.shift()
      if (!evicted) break
      this.pendingBytes[kind] = Math.max(0, this.pendingBytes[kind] - evicted.approxBytes)
      dropped += 1
    }
    if (dropped > 0) {
      this.log?.warn({ kind, dropped, cap: MAX_PENDING_PER_KIND, maxBytes: MAX_PENDING_BYTES_PER_KIND }, 'sse replay pending queue exceeded cap; dropping oldest buffered entries')
    }
    queue.push({
      streamSeq,
      eventType: sanitizePgText(eventType).slice(0, 64) || 'unknown',
      sessionId: sessionId !== undefined ? sanitizePgText(sessionId) : null,
      payload,
      approxBytes,
      createdAt,
    })
    this.pendingBytes[kind] += approxBytes
    this.lastDrainFailed[kind] = false
    this.scheduleFlush(kind)
    return streamSeq
  }

  async append(
    kind: SseStreamKind,
    eventType: string,
    payloadOrFactory: unknown | ((seq: number) => unknown),
    sessionId?: string,
    createdAt = Date.now(),
  ): Promise<number> {
    const seq = this.enqueue(kind, eventType, payloadOrFactory, sessionId, createdAt)
    await this.flush(kind)
    return seq
  }

  private scheduleFlush(kind: SseStreamKind): void {
    if (this.scheduled[kind]) {
      // A full batch is waiting: write it now instead of at the end of the delay.
      if (this.timers[kind] !== null && this.pending[kind].length >= DRAIN_BATCH_ROWS) this.drainNow(kind)
      return
    }
    this.scheduled[kind] = true
    const timer = setTimeout(() => { if (this.timers[kind] === timer) { this.timers[kind] = null; this.startDrain(kind) } }, BATCH_DELAY_MS)
    timer.unref?.()
    this.timers[kind] = timer
  }

  /** Cancel a pending delayed drain and start it immediately (no-op when no timer is pending). */
  private drainNow(kind: SseStreamKind): void {
    const timer = this.timers[kind]
    if (timer === null) return
    clearTimeout(timer)
    this.timers[kind] = null
    this.startDrain(kind)
  }

  private startDrain(kind: SseStreamKind): void {
    this.lanes[kind] = this.lanes[kind]
      .then(async () => {
        this.scheduled[kind] = false
        this.lastDrainFailed[kind] = false
        await this.drainKind(kind)
      })
      .catch((err: unknown) => {
        this.scheduled[kind] = false
        this.lastDrainFailed[kind] = true
        this.log?.warn({ kind, err: (err as Error).message }, 'sse replay batch persist failed')
      })
  }

  private async drainKind(kind: SseStreamKind): Promise<void> {
    while (this.pending[kind].length > 0) {
      const batch = this.pending[kind].splice(0, DRAIN_BATCH_ROWS)
      if (batch.length === 0) break
      for (const item of batch) {
        this.pendingBytes[kind] = Math.max(0, this.pendingBytes[kind] - item.approxBytes)
      }
      const prepared = batch.map((item) => ({
        item,
        json: JSON.stringify(sanitizePgValue(item.payload)),
      }))
      const values: unknown[] = []
      const tuples: string[] = []
      let idx = 1
      for (const { item, json } of prepared) {
        tuples.push(`($${String(idx)}, $${String(idx + 1)}, $${String(idx + 2)}, $${String(idx + 3)}, $${String(idx + 4)}::jsonb, $${String(idx + 5)})`)
        values.push(kind, item.streamSeq, item.eventType, item.sessionId, json, item.createdAt)
        idx += 6
      }
      try {
        await this.db.query(
          `INSERT INTO sse_replay_events(stream_kind, stream_seq, event_type, session_id, payload, created_at)
           VALUES ${tuples.join(', ')}
           ON CONFLICT (stream_kind, stream_seq) DO NOTHING`,
          values,
        )
      } catch (err) {
        if (!isPgEncodingError(err)) throw err
        // Defense-in-depth: isolate any poison row so sibling events in the batch still persist.
        this.log?.warn({ kind, batchSize: prepared.length, err: (err as Error).message }, 'sse replay batch hit encoding error; falling back to per-row insert')
        for (const { item, json } of prepared) {
          try {
            await this.db.query(
              `INSERT INTO sse_replay_events(stream_kind, stream_seq, event_type, session_id, payload, created_at)
               VALUES ($1, $2, $3, $4, $5::jsonb, $6)
               ON CONFLICT (stream_kind, stream_seq) DO NOTHING`,
              [kind, item.streamSeq, item.eventType, item.sessionId, json, item.createdAt],
            )
          } catch (rowErr) {
            if (!isPgEncodingError(rowErr)) throw rowErr
            this.log?.warn({ kind, streamSeq: item.streamSeq, eventType: item.eventType, err: (rowErr as Error).message }, 'dropping unserializable sse replay row')
          }
        }
      }
    }
  }

  async flush(kind?: SseStreamKind): Promise<void> {
    const kinds: SseStreamKind[] = kind ? [kind] : ['client', 'chief']
    for (const k of kinds) {
      while (this.pending[k].length > 0 || this.scheduled[k]) {
        if (this.pending[k].length > 0 && !this.scheduled[k]) {
          if (this.lastDrainFailed[k]) break
          this.scheduleFlush(k)
        }
        this.drainNow(k)
        await this.lanes[k]
        if (this.lastDrainFailed[k]) break
      }
      await this.lanes[k]
    }
  }

  async latest<T = unknown>(kind: SseStreamKind, limit = 500): Promise<ReplayEventRow<T>[]> {
    await this.flush(kind)
    const rows = (
      await this.db.query<ReplayEventRow<T>>(
        `SELECT stream_seq AS id, event_type AS "eventType", session_id AS "sessionId", payload, created_at AS "createdAt"
           FROM sse_replay_events
          WHERE stream_kind = $1
          ORDER BY stream_seq DESC
          LIMIT $2`,
        [kind, limit],
      )
    ).rows
    return rows.reverse()
  }

  async since<T = unknown>(
    kind: SseStreamKind,
    afterId: number,
    opts: { limit?: number; kinds?: ReadonlySet<string> } = {},
  ): Promise<ReplayPage<T>> {
    await this.flush(kind)
    const limit = Math.min(Math.max(opts.limit ?? 500, 1), 1_000)
    const types = opts.kinds && opts.kinds.size > 0 ? [...opts.kinds] : null
    return this.db.tx(
      async (c) => {
        const meta = (
          await c.query<{ pruned_before_id: number; max_seq: number }>(
            `SELECT w.pruned_before_id,
                    COALESCE((SELECT MAX(e.stream_seq) FROM sse_replay_events e WHERE e.stream_kind = $1), 0) AS max_seq
               FROM sse_replay_watermarks w
              WHERE w.stream_kind = $1`,
            [kind],
          )
        ).rows[0]
        const prunedBeforeId = meta?.pruned_before_id ?? 0
        const maxSeq = meta?.max_seq ?? 0
        const latestId = Math.max(maxSeq, prunedBeforeId > 0 ? prunedBeforeId - 1 : 0)

        if (afterId + 1 < prunedBeforeId) {
          return { events: [], gap: true, gapReason: 'pruned', lastId: latestId, hasMore: false }
        }
        if (afterId > latestId) {
          return { events: [], gap: true, gapReason: 'cursor_ahead', lastId: latestId, hasMore: false }
        }

        const args: unknown[] = [kind, afterId]
        let typeFilter = ''
        if (types !== null) {
          args.push(types)
          typeFilter = `AND event_type = ANY($${String(args.length)}::text[])`
        }
        args.push(limit + 1)
        const rows = (
          await c.query<ReplayEventRow<T>>(
            `SELECT stream_seq AS id, event_type AS "eventType", session_id AS "sessionId", payload, created_at AS "createdAt"
               FROM sse_replay_events
              WHERE stream_kind = $1 AND stream_seq > $2 ${typeFilter}
              ORDER BY stream_seq ASC
              LIMIT $${String(args.length)}`,
            args,
          )
        ).rows
        const hasMore = rows.length > limit
        const events = hasMore ? rows.slice(0, limit) : rows
        return { events, gap: false, lastId: latestId, hasMore }
      },
      { isolation: 'REPEATABLE READ', readOnly: true },
    )
  }

  async prune(opts: { maxAgeMs: number; maxRowsPerKind: number; now?: number }): Promise<number> {
    await this.flush()
    const removed = await pruneSseReplay(this.db, opts)
    const wm = (
      await this.db.query<{ stream_kind: SseStreamKind; pruned_before_id: number }>(
        `SELECT stream_kind, pruned_before_id FROM sse_replay_watermarks`,
      )
    ).rows
    for (const r of wm) this.prunedBefore[r.stream_kind] = r.pruned_before_id
    return removed
  }
}
