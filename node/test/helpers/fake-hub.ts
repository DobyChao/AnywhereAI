/** In-process fake hub for node tests: pairing, hello (cursors), events.append with seq assignment + (streamId,seq,index) dedupe, RPC to the node. */
import { WebSocketServer, WebSocket } from 'ws'
import { randomUUID } from 'node:crypto'
import { decodeFrame, encodeFrame, parseRequest, makeError, type Frame, type SessionEventDraft } from '@anywhereai/protocol'

export interface StoredEvent { seq: number; draft: SessionEventDraft }

export class FakeHub {
  readonly wss: WebSocketServer
  readonly events = new Map<string, StoredEvent[]>()
  readonly seen = new Set<string>()
  readonly notifications: Array<{ method: string; params: unknown }> = []
  readonly hellos: Array<Record<string, unknown>> = []
  readonly synced: unknown[] = []
  readonly upserts: Array<Record<string, unknown>> = []
  /** `core.node.update` payloads (the node pushes a refreshed hello after a declaration change, e.g. a new Bot). */
  readonly updates: unknown[] = []
  /** `core.node.update` payloads that passed the revision gate when `enforceNodeRevisionGate` is enabled. */
  readonly acceptedUpdates: unknown[] = []
  /** `core.vault.observe` payloads (guide reads / native Vault writes). */
  readonly vaultObserves: unknown[] = []
  conn: WebSocket | undefined
  pairCodes = new Set<string>()
  tokens = new Map<string, string>()
  duplicatesSeen = 0
  appendCalls = 0
  /** Drop the connection after storing the next append (the node never gets its ack). */
  dropAfterNextAppend = false
  /** Simulate a reverse proxy / wedged hub that answers WS pong frames but never replies to `core.ping`. */
  dropCorePing = false
  /** Simulate a stalled `core.hello` handshake on the next connection (never replies to `core.hello`). */
  holdNextHello = false
  /** Fail upcoming `core.hello` calls in FIFO order with these protocol error codes (for transient auth resilience tests). */
  failNextHellosWith: Array<Parameters<typeof makeError>[0]> = []
  /** Count of `core.ping` requests received by the hub. */
  corePingCalls = 0
  /** Fail the next `core.events.append` once with this protocol error code (for retry tests). */
  failNextAppendWith: Parameters<typeof makeError>[0] | undefined
  /** Optional custom hook invoked before accepting `core.events.append`; return an error code to reject. */
  onAppend: ((sessionId: string, events: SessionEventDraft[]) => Parameters<typeof makeError>[0] | undefined) | undefined
  /** Pretend to be an older hub that returns no resume cursors (node must re-send; dedupe is by source). */
  omitCursors = false
  /** Durable `node_rev` watermark this hub reports in `core.hello` (a restarted node must adopt it). */
  nodeRevision = 0
  /** Simulate an older hub that omits `nodeRevision` from `core.hello` (tests client self-healing on `core.node.update`). */
  omitHelloNodeRevision = false
  /** Enforce the real hub's `$3 >= node_rev` gate on `core.node.update`, returning the durable watermark. */
  enforceNodeRevisionGate = false
  /** Optional async barrier invoked after receiving `core.hello` and before replying (for mid-handshake race tests). */
  beforeHelloReply: (() => Promise<void>) | undefined
  private pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: unknown) => void }>()
  private n = 0
  port = 0

  static async start(): Promise<FakeHub> {
    const h = new FakeHub()
    await new Promise<void>((r) => { h.wss.on('listening', () => { r() }) })
    h.port = (h.wss.address() as { port: number }).port
    return h
  }
  private constructor() {
    this.wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
    this.wss.on('connection', (ws) => { this.onConn(ws) })
  }
  get url(): string { return `ws://127.0.0.1:${String(this.port)}/ws` }
  async close(): Promise<void> { for (const c of this.wss.clients) c.terminate(); await new Promise<void>((r) => this.wss.close(() => { r() })) }

  private onConn(ws: WebSocket): void {
    let authed = false
    // Like the real hub: calls in flight on a dropped connection resolve as E_OUTCOME_UNKNOWN (never hang, never auto-retried).
    ws.on('close', () => { if (this.conn === ws) { for (const [id, p] of [...this.pending]) { this.pending.delete(id); p.reject({ code: 'E_OUTCOME_UNKNOWN', message: 'connection lost' }) } } })
    ws.on('message', (data) => {
      const d = decodeFrame(data.toString())
      if (!d.ok) return
      const f: Frame = d.value
      if (f.type === 'response') { const p = this.pending.get(f.id); if (p) { this.pending.delete(f.id); f.ok ? p.resolve(f.result) : p.reject(f.error) } return }
      if (f.type === 'notification') { this.notifications.push({ method: f.method, params: f.params }); return }
      const reply = (result: unknown): void => { ws.send(encodeFrame({ type: 'response', id: f.id, ok: true, result: result as never })) }
      const fail = (code: Parameters<typeof makeError>[0], msg: string): void => { ws.send(encodeFrame({ type: 'response', id: f.id, ok: false, error: makeError(code, msg) })) }
      const p = parseRequest(f, 'device_to_hub')
      if (!p.ok) { ws.send(encodeFrame({ type: 'response', id: f.id, ok: false, error: p.error })); return }
      const params = p.value.params as Record<string, any>
      switch (p.value.method) {
        case 'core.pair': {
          if (!this.pairCodes.delete(params.pairingCode)) { fail('E_PAIRING_INVALID', 'bad code'); return }
          const token = `tok_${randomUUID()}`; const deviceId = `dev_${randomUUID().slice(0, 8)}`
          this.tokens.set(token, deviceId)
          reply({ selectedVersion: '1.0', deviceId, deviceToken: token, tokenId: 't1', issuedAt: Date.now() }); return
        }
        case 'core.hello': {
          if (this.failNextHellosWith.length > 0) {
            const code = this.failNextHellosWith.shift()!
            fail(code, 'injected hello error')
            return
          }
          const deviceId = this.tokens.get(params.deviceToken)
          if (deviceId === undefined) { fail('E_TOKEN_REVOKED', 'revoked'); return }
          if (this.holdNextHello) {
            this.holdNextHello = false
            this.conn = ws
            return
          }
          authed = true; this.conn = ws; this.hellos.push(params)
          const helloRev = typeof params.node?.revision === 'number' ? params.node.revision : 0
          this.nodeRevision = Math.max(this.nodeRevision, helloRev)
          const sendHelloReply = (): void => {
            const cursors = this.omitCursors ? [] : [...this.events.entries()].map(([sessionId, evs]) => {
              const last = evs[evs.length - 1]!
              return { sessionId, lastSeq: last.seq, ...(last.draft.source ? { lastSource: { streamId: last.draft.source.streamId, seq: last.draft.source.seq, index: last.draft.source.index ?? 0 } } : {}) }
            })
            reply({
              selectedVersion: '1.0', serverVersion: 'fake', features: [], deviceId, connectionId: randomUUID(),
              serverTime: Date.now(), heartbeatMs: 1000, limits: { maxFrameBytes: 1048576, maxBatchEvents: 500 }, cursors,
              ...(this.omitHelloNodeRevision ? {} : { nodeRevision: this.nodeRevision }),
            })
          }
          if (this.beforeHelloReply) {
            const gate = this.beforeHelloReply
            this.beforeHelloReply = undefined
            void gate().then(sendHelloReply, sendHelloReply)
          } else {
            sendHelloReply()
          }
          return
        }
        default: break
      }
      if (!authed) { fail('E_UNAUTHENTICATED', 'hello first'); return }
      switch (p.value.method) {
        case 'core.ping':
          this.corePingCalls++
          if (this.dropCorePing) return
          reply({ serverTime: Date.now() })
          return
        case 'core.events.append': {
          this.appendCalls++
          if (this.failNextAppendWith !== undefined) {
            const code = this.failNextAppendWith
            this.failNextAppendWith = undefined
            fail(code, 'injected transient error')
            return
          }
          if (this.onAppend !== undefined) {
            const errCode = this.onAppend(params.sessionId, params.events as SessionEventDraft[])
            if (errCode !== undefined) {
              fail(errCode, 'injected append error')
              return
            }
          }
          const list = this.events.get(params.sessionId) ?? []
          let accepted = 0, dup = 0
          for (const e of params.events as SessionEventDraft[]) {
            const key = `${params.sessionId}|${e.source?.streamId}|${e.source?.seq}|${e.source?.index ?? 0}`
            if (this.seen.has(key)) { dup++; this.duplicatesSeen++; continue }
            this.seen.add(key); list.push({ seq: list.length + 1, draft: e }); accepted++
          }
          this.events.set(params.sessionId, list)
          if (this.dropAfterNextAppend) { this.dropAfterNextAppend = false; ws.terminate(); return }
          reply({ lastSeq: list.length, accepted, duplicates: dup }); return
        }
        case 'core.session.upsert': this.upserts.push(params.session); reply({ session: params.session }); return
        case 'core.sessions.sync': this.synced.push(params); reply({ count: params.sessions.length }); return
        case 'core.node.update': {
          this.updates.push(params.node)
          const rev = (params.node as { revision?: number }).revision ?? 1
          if (this.enforceNodeRevisionGate) {
            if (rev >= this.nodeRevision) {
              this.nodeRevision = rev
              this.acceptedUpdates.push(params.node)
            }
            reply({ revision: this.nodeRevision })
          } else {
            reply({ revision: rev })
          }
          return
        }
        case 'core.vault.observe': this.vaultObserves.push(params); reply({ accepted: (params.writes as unknown[] | undefined)?.length ?? 0, results: [] }); return
        default: fail('E_UNSUPPORTED_METHOD', 'fake hub'); return
      }
    })
  }

  /** Hub -> node RPC. Rejects with the wire error object. */
  call(method: string, params: unknown, idempotencyKey?: string, requestId?: string): Promise<any> {
    const ws = this.conn
    if (ws === undefined) return Promise.reject(new Error('no node connected'))
    const id = requestId ?? `h${String(++this.n)}`
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      ws.send(encodeFrame({ type: 'request', id, method, params: params as never, ...(idempotencyKey ? { idempotencyKey } : {}) }))
    })
  }
  push(method: string, params: unknown): void { this.conn?.send(encodeFrame({ type: 'notification', method, params: params as never })) }
  eventsOf(sessionId: string): StoredEvent[] { return this.events.get(sessionId) ?? [] }
}

export const waitFor = async (pred: () => boolean, ms = 6000, label = 'condition'): Promise<void> => {
  const t = Date.now()
  while (!pred()) { if (Date.now() - t > ms) throw new Error(`timeout waiting for ${label}`); await new Promise((r) => setTimeout(r, 15)) }
}
