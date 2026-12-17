/**
 * Live fan-out of committed events to client streams (SSE / WS). Own work.
 *  - Publication happens only after the DB commit (the store emits post-commit), so a client never sees an event that is not durable.
 *  - Per-subscriber Channel: leading-edge 33 ms coalescing of *adjacent* same-item deltas (text_delta / tool_call_input_delta / tool_call_progress);
 *    a merged event carries the newest seq and `coalescedFromSeq`. Everything else is passed through in order.
 *  - Barriers (meta / queue / reset / lifecycle) flush pending events first, then are written immediately: order is preserved.
 *  - Backpressure: if the sink's backlog exceeds `maxBacklog` the channel is closed with `slow_consumer`; the client reconnects with its last cursor and
 *    `eventsAfter` replays every event exactly once (never a global lossy broadcast like opencode's SSE).
 *  - Attach in `buffering` mode: live events are held while the caller replays the DB catch-up, then `goLive(afterSeq)` drops duplicates (<= afterSeq).
 */
import type { SessionEvent, StreamMsg } from '@anywhereai/protocol'
import type { SseReplayStore } from './sse-replay.ts'

export type GlobalSink = (sessionId: string, msg: StreamMsg, replayId?: number) => void
const EPHEMERAL_REPLAY_TYPES = new Set(['closing', 'subscribed', 'snapshot_required'])

export interface Sink {
  /** Non-blocking hand-off to the transport. */
  write(msg: StreamMsg): void
  /** Bytes/messages the transport has not flushed yet. */
  backlog(): number
  close(reason: string): void
}

export interface FanoutOpts { coalesceMs: number; maxBacklog: number; maxBuffered: number }

const MAX_COALESCED_DELTA_CHARS = 256 * 1024

type Delta = SessionEvent & Record<string, unknown>
function mergeKey(e: SessionEvent): string | null {
  const x = e as Delta
  switch (e.kind) {
    case 'text_delta': return `t|${JSON.stringify(e.agentPath)}|${String(x['messageId'] ?? '')}|${String(x['phase'] ?? '')}`
    case 'reasoning': {
      const c = x['content'] as { kind?: string; text?: unknown } | undefined
      return c?.kind === 'text' && typeof c.text === 'string'
        ? `r|${JSON.stringify(e.agentPath)}|${String(x['messageId'] ?? '')}`
        : null
    }
    case 'tool_call_input_delta': return `d|${JSON.stringify(e.agentPath)}|${String(x['callId'])}`
    case 'tool_call_progress': return x['outputDelta'] !== undefined && x['output'] === undefined ? `p|${JSON.stringify(e.agentPath)}|${String(x['callId'])}` : null
    default: return null
  }
}
const mergeField = (e: SessionEvent): 'text' | 'delta' | 'outputDelta' => (e.kind === 'text_delta' ? 'text' : e.kind === 'tool_call_input_delta' ? 'delta' : 'outputDelta')

/** Merge two adjacent same-session, strictly contiguous (`next.seq === prev.seq + 1`), same-item delta StreamMsgs (`text_delta` / `reasoning` / `tool_call_input_delta` / `tool_call_progress`). Returns null if not mergeable. */
export function coalesceStreamDelta(prev: StreamMsg, next: StreamMsg): StreamMsg | null {
  if (prev.type !== 'event' || next.type !== 'event') return null
  if (prev.event.sessionId !== next.event.sessionId) return null
  if (next.event.seq !== prev.event.seq + 1) return null
  const k = mergeKey(next.event)
  if (k === null || mergeKey(prev.event) !== k) return null
  const a = prev.event as Delta
  const b = next.event as Delta
  if (next.event.kind === 'reasoning') {
    const ca = a['content'] as { kind: 'text'; text: string }
    const cb = b['content'] as { kind: 'text'; text: string }
    if (ca.text.length + cb.text.length > MAX_COALESCED_DELTA_CHARS) return null
    const merged: Record<string, unknown> = {
      ...a,
      content: { ...ca, text: ca.text + cb.text },
      seq: next.event.seq,
      receivedAt: next.event.receivedAt,
      coalescedFromSeq: (a['coalescedFromSeq'] as number | undefined) ?? prev.event.seq,
    }
    return { type: 'event', event: merged as unknown as SessionEvent }
  }
  const f = mergeField(next.event)
  const sa = String(a[f] ?? '')
  const sb = String(b[f] ?? '')
  if (sa.length + sb.length > MAX_COALESCED_DELTA_CHARS) return null
  const merged: Delta = {
    ...a,
    [f]: sa + sb,
    seq: next.event.seq,
    receivedAt: next.event.receivedAt,
  }
  merged['coalescedFromSeq'] = (a['coalescedFromSeq'] as number | undefined) ?? prev.event.seq
  return { type: 'event', event: merged as SessionEvent }
}

export class Channel {
  private state: 'buffering' | 'live' | 'closed' = 'live'
  private held: StreamMsg[] = []
  private pending: StreamMsg[] = []
  private timer: ReturnType<typeof setTimeout> | undefined
  readonly sessionId: string
  private readonly sink: Sink
  private readonly o: FanoutOpts
  private readonly onClose: (c: Channel) => void
  constructor(sessionId: string, sink: Sink, o: FanoutOpts, buffering: boolean, onClose: (c: Channel) => void) {
    this.sessionId = sessionId; this.sink = sink; this.o = o; this.onClose = onClose
    if (buffering) this.state = 'buffering'
  }
  get closed(): boolean { return this.state === 'closed' }

  push(msg: StreamMsg): void {
    if (this.state === 'closed') return
    if (this.state === 'buffering') {
      if (this.held.length >= this.o.maxBuffered) return this.fail('slow_consumer')
      this.held.push(msg)
      return
    }
    this.pushLive(msg)
  }

  /** Write directly in order with live traffic (used for the catch-up replay and lifecycle messages while buffering). */
  direct(msg: StreamMsg): void {
    if (this.state === 'closed') return
    try { this.sink.write(msg) } catch { this.fail('sink_error') }   // no backlog check: the replaying caller paces itself (awaits drain)
  }

  /** End buffering: events <= `afterSeq` were already replayed, drop them; metas/queues held meanwhile are passed on. */
  goLive(afterSeq: number): void {
    if (this.state !== 'buffering') return
    this.state = 'live'
    const held = this.held
    this.held = []
    for (const m of held) {
      if (this.closed) break
      if (m.type === 'event' && m.event.seq <= afterSeq) continue
      this.pushLive(m)
    }
  }

  private isBarrier(m: StreamMsg): boolean { return m.type !== 'event' }

  private pushLive(msg: StreamMsg): void {
    if (this.closed) return
    if (this.isBarrier(msg)) { this.flushPending(); this.write(msg); return }
    if (this.timer === undefined) {
      this.write(msg)
      if (!this.closed) this.arm()
      return
    }
    const last = this.pending[this.pending.length - 1]
    const merged = last ? coalesceStreamDelta(last, msg) : null
    if (merged !== null) {
      this.pending[this.pending.length - 1] = merged
    } else this.pending.push(msg)
    if (this.pending.length > this.o.maxBuffered) this.fail('slow_consumer')
  }

  private arm(): void {
    if (this.closed) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      if (this.closed) return
      if (this.pending.length > 0) {
        this.flushPending()
        if (!this.closed) this.arm()
      }
    }, this.o.coalesceMs)
    this.timer.unref?.()
  }

  private flushPending(): void {
    const p = this.pending
    this.pending = []
    for (const m of p) {
      if (this.closed) break
      this.write(m)
    }
  }

  private write(msg: StreamMsg): void {
    if (this.state === 'closed') return
    try { this.sink.write(msg) } catch { return this.fail('sink_error') }
    if (this.sink.backlog() > this.o.maxBacklog) this.fail('slow_consumer')
  }

  private fail(reason: string): void { this.close(reason) }
  close(reason: string): void {
    if (this.state === 'closed') return
    this.state = 'closed'
    if (this.timer) clearTimeout(this.timer)
    this.held = []; this.pending = []
    this.onClose(this)
    try { this.sink.close(reason) } catch { /* transport already gone */ }
  }
}

export class Fanout {
  private readonly bySession = new Map<string, Set<Channel>>()
  /** Whole-app subscribers (one connection per client shell instead of one stream per session). */
  private readonly all = new Set<GlobalSink>()
  private replay: SseReplayStore | undefined
  readonly stats = { slowConsumers: 0, published: 0 }
  readonly opts: FanoutOpts
  constructor(opts: FanoutOpts = { coalesceMs: 33, maxBacklog: 1_000_000, maxBuffered: 5_000 }, replay?: SseReplayStore) {
    this.opts = opts
    this.replay = replay
  }
  setReplay(replay: SseReplayStore | undefined): void { this.replay = replay }

  get subscribers(): number { let n = 0; for (const s of this.bySession.values()) n += s.size; return n }

  /**
   * Subscribe to EVERY session's committed messages (events/meta/queue). One client connection then covers the whole
   * shell: switching sessions is a local operation and does not pay a ticket + SSE handshake per switch (the DSH-style
   * single mux). Messages arrive uncoalesced (no adjacent-delta batching) because there is no per-session channel; the
   * client merges deltas by id already.
   */
  attachAll(sink: GlobalSink): () => void {
    this.all.add(sink)
    return () => { this.all.delete(sink) }
  }

  get globalSubscribers(): number { return this.all.size }

  attach(sessionId: string, sink: Sink, opts: { buffering?: boolean } = {}): Channel {
    const wrapped: Sink = {
      write: (m) => sink.write(m), backlog: () => sink.backlog(),
      close: (r) => { if (r === 'slow_consumer') this.stats.slowConsumers++; sink.close(r) },
    }
    const ch = new Channel(sessionId, wrapped, this.opts, opts.buffering ?? false, (c) => {
      const set = this.bySession.get(sessionId)
      set?.delete(c)
      if (set && set.size === 0) this.bySession.delete(sessionId)
    })
    let set = this.bySession.get(sessionId)
    if (!set) { set = new Set(); this.bySession.set(sessionId, set) }
    set.add(ch)
    return ch
  }

  publish(sessionId: string, msg: StreamMsg): void {
    const wire = msg.type === 'reset' && !msg.sessionId && sessionId ? { ...msg, sessionId } : msg
    const replayId = this.replay && !EPHEMERAL_REPLAY_TYPES.has(wire.type)
      ? this.replay.enqueue('client', wire.type, wire, sessionId || undefined)
      : undefined
    const set = this.bySession.get(sessionId)
    if (set && set.size > 0) for (const ch of [...set]) ch.push(msg)
    if (this.all.size > 0) {
      for (const sink of [...this.all]) {
        try { sink(sessionId, wire, replayId) } catch { this.all.delete(sink) }
      }
    }
    if (set || this.all.size > 0 || replayId !== undefined) this.stats.published++
  }

  /** Publish a hub-wide message (e.g. `device_presence`, `inbox_changed`) to all global shell streams and durable replay log. */
  publishGlobal(msg: StreamMsg): void {
    const replayId = this.replay && !EPHEMERAL_REPLAY_TYPES.has(msg.type)
      ? this.replay.enqueue('client', msg.type, msg)
      : undefined
    if (this.all.size === 0) {
      if (replayId !== undefined) this.stats.published++
      return
    }
    for (const sink of [...this.all]) {
      try { sink('', msg, replayId) } catch { this.all.delete(sink) }
    }
    this.stats.published++
  }

  closeSession(sessionId: string, reason: string): void {
    const set = this.bySession.get(sessionId)
    if (!set) return
    for (const ch of [...set]) ch.close(reason)
  }

  closeAll(reason: string): void { for (const set of [...this.bySession.values()]) for (const ch of [...set]) ch.close(reason) }
}
