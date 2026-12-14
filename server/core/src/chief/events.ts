/**
 * Chief wake-up feed (v1.3 §6.4, super-agent-tools §3.7 #4). Own work.
 * Sources: digest `turn_done` (carries the turn's reply summary), task review/failed, device offline/online, approval waiting (session enters waiting_user),
 * agent stuck (running session silent for AA_CHIEF_STUCK_MIN). Backed by `SseReplayStore` (Postgres) when wired so `id` is strictly monotonic across
 * Core restarts and disconnected consumers resume with zero gap (or explicit `gap` if pruned); falls back to the in-memory ring for standalone tests.
 */
import type { ChiefEvent, ChiefEventKind, JsonValue } from '@anywhereai/protocol'
import type { SseReplayStore } from '../hub/sse-replay.ts'

export interface ChiefEventSink { write(ev: ChiefEvent): void; backlog(): number; close(reason: string): void }
export type EmitInput = { kind: ChiefEventKind; summary: string; sessionId?: string; deviceId?: string; taskId?: string; replySummary?: string; details?: Record<string, JsonValue>; at?: number }

export class ChiefEvents {
  private readonly ring: ChiefEvent[] = []
  private nextId = 1
  private prunedBeforeId = 0
  private readonly subs = new Set<{ sink: ChiefEventSink; closed: boolean }>()
  private readonly ringSize: number
  private readonly maxBacklog: number
  private readonly now: () => number
  private readonly replay: SseReplayStore | undefined
  private sink: ((ev: ChiefEvent) => void) | undefined
  readonly stats = { emitted: 0, slowConsumers: 0 }

  setSink(fn: (ev: ChiefEvent) => void): void { this.sink = fn }

  constructor(o: { ringSize?: number; maxBacklog?: number; now?: () => number; replay?: SseReplayStore } = {}) {
    this.ringSize = o.ringSize ?? 500
    this.maxBacklog = o.maxBacklog ?? 262_144
    this.now = o.now ?? Date.now
    this.replay = o.replay
  }

  async init(): Promise<void> {
    if (!this.replay) return
    await this.replay.init()
    const rows = await this.replay.latest<ChiefEvent>('chief', this.ringSize)
    this.ring.length = 0
    for (const r of rows) this.ring.push({ ...r.payload, id: r.id })
    this.prunedBeforeId = this.replay.prunedBeforeId('chief')
    this.nextId = this.replay.lastKnownSeq('chief') + 1
  }

  get subscribers(): number { return this.subs.size }
  get lastId(): number { return this.nextId - 1 }

  emit(e: EmitInput): ChiefEvent {
    const at = e.at ?? this.now()
    let ev: ChiefEvent
    if (this.replay) {
      const id = this.replay.enqueue(
        'chief',
        e.kind,
        (seq: number) => ({ ...e, id: seq, at }),
        e.sessionId,
        at,
      )
      ev = { ...e, id, at }
      this.nextId = Math.max(this.nextId, id + 1)
    } else {
      ev = { ...e, id: this.nextId++, at }
    }
    this.ring.push(ev)
    if (this.ring.length > this.ringSize) this.ring.shift()
    this.stats.emitted++
    try { this.sink?.(ev) } catch { /* queue failures never break the event ring */ }
    for (const s of [...this.subs]) this.send(s, ev)
    return ev
  }

  async flush(): Promise<void> {
    if (this.replay) await this.replay.flush('chief')
  }

  private send(s: { sink: ChiefEventSink; closed: boolean }, ev: ChiefEvent): void {
    if (s.closed) return
    try { s.sink.write(ev) } catch { return this.drop(s, 'sink_error') }
    if (s.sink.backlog() > this.maxBacklog) { this.stats.slowConsumers++; this.drop(s, 'slow_consumer') }
  }
  private drop(s: { sink: ChiefEventSink; closed: boolean }, reason: string): void {
    if (s.closed) return
    s.closed = true; this.subs.delete(s)
    try { s.sink.close(reason) } catch { /* transport gone */ }
  }

  /** Events with id > `after` still in the ring; `gap` = the consumer's cursor is older than the oldest retained event (something was missed). */
  since(after: number, kinds?: ReadonlySet<ChiefEventKind>, limit = 200): { events: ChiefEvent[]; gap: boolean; lastId: number } {
    const first = this.ring[0]?.id
    const minAvailable = Math.max(first ?? 0, this.prunedBeforeId)
    const gap = (minAvailable > 0 && after + 1 < minAvailable) || after > this.lastId
    const events = this.ring.filter((e) => e.id > after && (!kinds || kinds.has(e.kind))).slice(0, limit)
    return { events, gap, lastId: this.lastId }
  }

  /** Durable Postgres-backed query when `SseReplayStore` is attached; falls back to in-memory ring otherwise. */
  async sinceAsync(after: number, kinds?: ReadonlySet<ChiefEventKind>, limit = 200): Promise<{ events: ChiefEvent[]; gap: boolean; lastId: number }> {
    if (!this.replay) return this.since(after, kinds, limit)
    const page = await this.replay.since<ChiefEvent>('chief', after, { kinds, limit })
    return {
      events: page.events.map((r) => ({ ...r.payload, id: r.id })),
      gap: page.gap,
      lastId: page.lastId,
    }
  }

  /** Replay from `after` then go live, atomically (single-threaded: no emit can interleave between the replay and the subscribe). */
  subscribe(sink: ChiefEventSink, after: number | undefined, kinds?: ReadonlySet<ChiefEventKind>): { gap: boolean; unsubscribe(): void } {
    const rep = after === undefined ? { events: [] as ChiefEvent[], gap: false } : this.since(after, kinds, this.ringSize)
    const sub = { sink: kinds ? { write: (e: ChiefEvent) => { if (kinds.has(e.kind)) sink.write(e) }, backlog: () => sink.backlog(), close: (r: string) => sink.close(r) } : sink, closed: false }
    for (const e of rep.events) this.send(sub, e)
    if (!sub.closed) this.subs.add(sub)
    return { gap: rep.gap, unsubscribe: () => { sub.closed = true; this.subs.delete(sub) } }
  }

  /**
   * Zero-gap durable subscribe: attaches a live buffer BEFORE reading Postgres replay so no emitted event
   * between replay and live handoff can be lost or duplicated.
   */
  async subscribeAsync(
    sink: ChiefEventSink,
    after: number | undefined,
    kinds?: ReadonlySet<ChiefEventKind>,
    opts: { onGap?: (lastId: number) => void } = {},
  ): Promise<{ gap: boolean; lastId: number; unsubscribe(): void }> {
    if (!this.replay) {
      const r = this.subscribe(sink, after, kinds)
      if (r.gap) opts.onGap?.(this.lastId)
      return { ...r, lastId: this.lastId }
    }
    let buffering = true
    const held: ChiefEvent[] = []
    const directSink: ChiefEventSink = kinds
      ? { write: (e: ChiefEvent) => { if (kinds.has(e.kind)) sink.write(e) }, backlog: () => sink.backlog(), close: (r: string) => sink.close(r) }
      : sink
    const directSub = { sink: directSink, closed: false }
    const sub = {
      sink: {
        write: (e: ChiefEvent) => {
          if (kinds && !kinds.has(e.kind)) return
          if (buffering) {
            if (held.length >= 5_000) {
              this.drop(sub, 'slow_consumer')
              return
            }
            held.push(e)
          }
          else sink.write(e)
        },
        backlog: () => sink.backlog(),
        close: (r: string) => { directSub.closed = true; sink.close(r) },
      },
      closed: false,
    }
    this.subs.add(sub)
    let gap = false
    let lastId = this.lastId
    let replayedMaxId = after ?? 0
    try {
      if (after !== undefined) {
        let cursor = after
        for (;;) {
          const page = await this.replay.since<ChiefEvent>('chief', cursor, { kinds, limit: 200 })
          lastId = page.lastId
          if (page.gap) {
            gap = true
            replayedMaxId = Math.max(replayedMaxId, page.lastId)
            opts.onGap?.(lastId)
            break
          }
          for (const row of page.events) {
            if (sub.closed || directSub.closed) break
            const ev = { ...row.payload, id: row.id }
            this.send(directSub, ev)
            if (directSub.closed) { this.drop(sub, 'sink_error'); break }
            replayedMaxId = Math.max(replayedMaxId, row.id)
          }
          if (sub.closed || !page.hasMore) break
          cursor = replayedMaxId
        }
      }
    } finally {
      buffering = false
    }
    for (const ev of held) {
      if (sub.closed) break
      if (after !== undefined && ev.id <= replayedMaxId) continue
      this.send(sub, ev)
    }
    held.length = 0
    return {
      gap,
      lastId,
      unsubscribe: () => { sub.closed = true; this.subs.delete(sub) },
    }
  }

  closeAll(reason: string): void { for (const s of [...this.subs]) this.drop(s, reason) }
}
