/**
 * Hub link: ONE WebSocket per device, token auth, bidirectional RPC + events (architecture §3 decision 1). Own work.
 *
 *  - pairing: `pair(code)` -> `core.pair` -> device token stored via TokenStore (never logged)
 *  - connect: `core.hello` with the NodeHello declaration; resume cursors come back and prune the outbox
 *  - events: `emit(draft)` -> disk outbox -> `core.events.append` batches; re-sent idempotently via `source` after a reconnect
 *  - reconnect: exponential backoff with full jitter; token revoked / pairing invalid stop the loop
 *  - hub -> node requests: ONLY methods catalogued as hub_to_device AND registered via `handle()`. `node.tool.call` is further
 *    restricted to tools declared in the current NodeHello. The node never executes a command line sent by the hub.
 *  - side-effecting calls: results are kept in a ledger keyed by idempotencyKey / request id; a replayed request is answered
 *    from the ledger (executed once) and results of calls whose connection dropped are re-announced after the next hello
 *    (`core.call.settled` notification, an additive method receivers may ignore) -> hub resolves E_OUTCOME_UNKNOWN.
 */
import { WebSocket } from 'ws'
import {
  PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS, METHODS, NOTIFICATIONS, LIMITS, FEATURES,
  decodeFrame, encodeFrame, parseRequest, parseResult, makeError, ProtocolError, describeFrame,
  type Frame, type NodeHello, type SessionEventDraft, type ErrorObject, type HelloResult, type PairResult, type DeviceInfo, type MethodName, type NotificationName,
} from '@anywhereai/protocol'
import { Outbox, outboxEventKey } from './outbox.ts'
import { backoffDelay } from './backoff.ts'
import { sanitizeSessionEventDraft } from './sanitize.ts'
import type { TokenStore } from './token-store.ts'

export type LinkState = 'idle' | 'connecting' | 'online' | 'backoff' | 'revoked' | 'stopped'
export type Handler = (params: never, ctx: { requestId: string; idempotencyKey?: string | undefined }) => Promise<unknown> | unknown

export interface HubLinkOptions {
  url: string
  store: TokenStore
  device: DeviceInfo
  /** Builds the declaration for each hello (so capability changes are picked up on reconnect). */
  hello: () => NodeHello
  outbox?: Outbox
  clientVersion?: string
  /** Structured, secret-free logging. */
  log?: (level: 'debug' | 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void
  random?: () => number
  backoff?: { baseMs?: number; capMs?: number }
  /** Called after each successful hello with the resume cursors. */
  onCursors?: (cursors: HelloResult['cursors']) => void
  /** Called after each successful hello with the whole result (used to adopt the hub's node-revision watermark). */
  onHello?: (result: HelloResult) => void
  /** Called after `flush()` delivers queued outbox batches and empties the outbox. */
  onOutboxDrained?: (sessionIds: string[]) => void
  onState?: (s: LinkState) => void
  onRevoked?: () => void
  /** Test hook: extra WebSocket options. */
  wsOptions?: ConstructorParameters<typeof WebSocket>[2]
  requestTimeoutMs?: number
  /** App-layer RPC heartbeat interval (`core.ping`) when protocol-silent. Defaults to 1.5x negotiated `heartbeatMs` (30s at 20s hb). */
  appHeartbeatMs?: number
  /** App-layer RPC heartbeat timeout. Defaults to 1.5x negotiated `heartbeatMs`. */
  appHeartbeatTimeoutMs?: number
  /** Decisive wake probe deadline (ms) on OS resume / network recovery / clock jump. Default 5_000ms. */
  wakeProbeTimeoutMs?: number
  /** Recent app-frame grace (ms) below which a wake probe is skipped. Default 3_000ms. */
  wakeRecentActivityMs?: number
  /** Hold time (ms) a connection must remain online before resetting reconnect backoff (flapping guard). Default 30_000ms. */
  stableConnectionMs?: number
  /** Minimum age (ms) of an in-flight `connecting` handshake before `kick()` aborts and redials it. Default 2_000ms. */
  staleConnectMs?: number
  /** Consecutive `E_UNAUTHENTICATED` hello errors required before clearing local credentials (explicit `E_TOKEN_REVOKED` / `node.auth.revoked` still revoke immediately). Default 5. */
  unauthRevokeThreshold?: number
}

interface Pending { method: string; ws: WebSocket; resolve: (v: unknown) => void; reject: (e: unknown) => void; timer: NodeJS.Timeout | undefined; sideEffects: boolean }
interface Settled { id: string; method: string; idempotencyKey?: string | undefined; ok: boolean; result?: unknown; error?: ErrorObject; at: number }

const LEDGER_MAX = 500
const OUTBOX_BATCH_MAX_BYTES = 768 * 1024
const TRANSPORT_MISSED_PROBE_LIMIT = 3
const DEFAULT_WAKE_PROBE_TIMEOUT_MS = 5_000
const DEFAULT_WAKE_RECENT_ACTIVITY_MS = 3_000
const DEFAULT_STABLE_CONNECTION_MS = 30_000
const DEFAULT_STALE_CONNECT_MS = 2_000

export class HubLink {
  private ws: WebSocket | undefined
  private connectingWs: WebSocket | undefined
  private connectStartedAt = 0
  private connectGeneration = 0
  private st: LinkState = 'idle'
  private attempt = 0
  private reconnectTimer: NodeJS.Timeout | undefined
  private hbTimer: NodeJS.Timeout | undefined
  private probeTimer: NodeJS.Timeout | undefined
  private stableResetTimer: NodeJS.Timeout | undefined
  private flushRetryTimer: NodeJS.Timeout | undefined
  private lastRxAt = 0
  private lastAppRxAt = 0
  private lastHbTickAt = 0
  private transportAlive = false
  private transportMissedProbes = 0
  private appProbeInFlight = false
  private wakeProbeInFlight = false
  private wakeProbeStartedAt = 0
  private flushAttempt = 0
  private nextId = 0
  private readonly pending = new Map<string, Pending>()
  private readonly handlers = new Map<string, Handler>()
  private readonly notifHandlers = new Map<string, (params: unknown) => void>()
  private readonly ledger = new Map<string, Settled>()
  private readonly socketIds = new WeakMap<WebSocket, number>()
  private nextSocketId = 0
  private inflight = new Set<string>()
  private unsent: Settled[] = []
  private flushPromise: Promise<void> | undefined
  private notFoundAttempts = new Map<string, { count: number; firstAt: number }>()
  private internalErrors = new Map<string, { count: number; firstAt: number; ackSeq: number; probedBisect: boolean }>()
  private singleInternalErrors = new Map<string, { count: number; firstAt: number; ackSeq: number; provenHealthy: boolean }>()
  private sessionStalledSince = new Map<string, number>()
  /** Sessions with pre-connect/offline outbox backlog that should emit `core.outbox.drained` once drained. */
  private readonly backlogSessions = new Set<string>()
  private appendAckSeq = 0
  private hello_: HelloResult | undefined
  private helloRevision = 0
  private consecutiveUnauth = 0
  private stopped = false
  readonly outbox: Outbox
  private readonly o: HubLinkOptions

  constructor(o: HubLinkOptions) {
    this.o = o
    this.outbox = o.outbox ?? new Outbox()
  }

  state(): LinkState { return this.st }
  helloResult(): HelloResult | undefined { return this.hello_ }
  private setState(s: LinkState): void { if (this.st !== s) { this.st = s; this.o.onState?.(s) } }
  private log(level: 'debug' | 'info' | 'warn' | 'error', msg: string, f?: Record<string, unknown>): void { this.o.log?.(level, msg, f) }

  /** Register a handler for a hub -> device method. Only catalogued `node.*` methods are accepted. */
  handle<M extends MethodName>(method: M, fn: Handler): void {
    if (METHODS[method].direction !== 'hub_to_device') throw new Error(`${method} is not a hub->device method`)
    this.handlers.set(method, fn)
  }

  /** Register a handler for a hub -> device notification (fire-and-forget). */
  onNotification<N extends NotificationName>(method: N, fn: (params: unknown) => void): void {
    if (NOTIFICATIONS[method].direction !== 'hub_to_device') throw new Error(`${method} is not a hub->device notification`)
    this.notifHandlers.set(method, fn)
  }

  // ── pairing ──────────────────────────────────────────────────────────────────────────────────────────────────────
  /** Exchange a one-time pairing code for a device token and store it. Opens its own short-lived socket. */
  async pair(pairingCode: string): Promise<PairResult> {
    const ws = await this.open()
    const failPairPending = (err: ProtocolError): void => {
      for (const [id, p] of [...this.pending]) {
        if (p.ws !== ws) continue
        clearTimeout(p.timer)
        this.pending.delete(id)
        p.reject(err)
      }
    }
    ws.on('message', (data) => { this.onMessage(ws, typeof data === 'string' ? data : (data as Buffer).toString('utf8')) })
    ws.on('error', () => { failPairPending(new ProtocolError('E_DEVICE_OFFLINE', 'pair socket error')) })
    ws.on('close', () => { failPairPending(new ProtocolError('E_DEVICE_OFFLINE', 'pair socket closed')) })
    try {
      const res = await this.rawRequest(ws, 'core.pair', { protocolVersions: [...SUPPORTED_PROTOCOL_VERSIONS], pairingCode, device: this.o.device, client: { kind: 'node', name: 'anywhereai-node', version: this.o.clientVersion ?? '0.1.0' } })
      const parsed = parseResult('core.pair', res)
      if (!parsed.ok) throw new ProtocolError('E_VALIDATION', 'invalid pair result')
      this.o.store.save({ deviceId: parsed.value.deviceId, deviceToken: parsed.value.deviceToken, tokenId: parsed.value.tokenId, hubUrl: this.o.url })
      return parsed.value
    } finally {
      failPairPending(new ProtocolError('E_DEVICE_OFFLINE', 'pair closed'))
      try {
        if (ws.readyState === WebSocket.OPEN) ws.close(1000, 'paired')
        else ws.terminate()
      } catch { /* already gone */ }
    }
  }

  // ── lifecycle ────────────────────────────────────────────────────────────────────────────────────────────────────
  start(): void {
    if (this.stopped) return
    if (this.st === 'connecting' || this.st === 'online') return
    void this.connectOnce()
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.connectGeneration++
    this.setState('stopped')
    clearTimeout(this.reconnectTimer); clearInterval(this.hbTimer); clearTimeout(this.probeTimer); clearTimeout(this.stableResetTimer); clearTimeout(this.flushRetryTimer)
    this.reconnectTimer = undefined
    this.hbTimer = undefined
    this.probeTimer = undefined
    this.stableResetTimer = undefined
    this.flushRetryTimer = undefined
    this.appProbeInFlight = false
    this.wakeProbeInFlight = false
    this.flushAttempt = 0
    this.sessionStalledSince.clear()
    this.failPending(new ProtocolError('E_DEVICE_OFFLINE', 'link stopped'))
    const pendingWs = this.connectingWs
    this.connectingWs = undefined
    if (pendingWs && pendingWs !== this.ws) {
      try { pendingWs.terminate() } catch { /* ignore */ }
    }
    const ws = this.ws
    this.ws = undefined
    if (ws) {
      if (ws.readyState === WebSocket.OPEN) {
        await new Promise<void>((r) => {
          let settled = false
          const finish = (): void => {
            if (settled) return
            settled = true
            clearTimeout(t)
            r()
          }
          const t = setTimeout(() => {
            try { ws.terminate() } catch { /* ignore */ }
            finish()
          }, 1_000)
          t.unref?.()
          ws.once('close', finish)
          try { ws.close(1000, 'bye') } catch { try { ws.terminate() } catch { /* ignore */ } finish() }
        })
      } else if (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.CLOSING) {
        try { ws.terminate() } catch { /* ignore */ }
      }
    }
  }

  /** Test/ops hook: drop the socket without stopping (reconnect logic takes over). */
  forceDisconnect(): void { this.ws?.terminate() }

  /** Wake the link after sleep or network recovery: reset backoff, abort stalled handshakes, or run a decisive end-to-end probe. */
  kick(): void {
    if (this.stopped || this.st === 'revoked') return
    // Wake / network return always resets the reconnect backoff ladder (failures while asleep do not prove current unreachability).
    this.attempt = 0
    if (this.st === 'backoff' || this.st === 'idle') {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = undefined
      void this.connectOnce()
      return
    }
    if (this.st === 'connecting') {
      const staleMs = this.o.staleConnectMs ?? DEFAULT_STALE_CONNECT_MS
      if (Date.now() - this.connectStartedAt >= staleMs) {
        this.connectGeneration++
        const stalePending = this.connectingWs
        this.connectingWs = undefined
        const staleWs = this.ws
        this.ws = undefined
        this.failPending(new ProtocolError('E_DEVICE_OFFLINE', 'aborted stalled handshake on wake'))
        try { stalePending?.terminate() } catch { /* ignore */ }
        if (staleWs && staleWs !== stalePending) {
          try { staleWs.terminate() } catch { /* ignore */ }
        }
        void this.connectOnce()
      }
      return
    }
    if (this.st === 'online' && this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.runDecisiveWakeProbe(this.ws, 'wake')
    }
  }

  private clearWakeProbe(): void {
    clearTimeout(this.probeTimer)
    this.probeTimer = undefined
    this.wakeProbeInFlight = false
  }

  /**
   * Decisive short-deadline probe on OS wake, network switch, or timer clock jump:
   * sends BOTH a WS transport ping and an end-to-end `core.ping` RPC so proxy/NAT-answered WS pongs
   * cannot mask a wedged or orphaned Hub connection. Any valid protocol frame settles the probe immediately.
   */
  private runDecisiveWakeProbe(ws: WebSocket, cause: 'wake' | 'clock_jump'): void {
    if (this.stopped || ws !== this.ws || ws.readyState !== WebSocket.OPEN) return
    if (this.wakeProbeInFlight) return
    const probeAt = Date.now()
    const recentMs = this.o.wakeRecentActivityMs ?? DEFAULT_WAKE_RECENT_ACTIVITY_MS
    if (cause === 'wake' && probeAt - this.lastAppRxAt < recentMs) return
    const timeoutMs = Math.max(200, this.o.wakeProbeTimeoutMs ?? DEFAULT_WAKE_PROBE_TIMEOUT_MS)
    this.wakeProbeInFlight = true
    this.wakeProbeStartedAt = probeAt
    try {
      ws.ping()
    } catch {
      this.clearWakeProbe()
      this.attempt = 0
      ws.terminate()
      return
    }
    this.probeTimer = setTimeout(() => {
      this.probeTimer = undefined
      if (ws === this.ws && this.wakeProbeInFlight && this.lastAppRxAt < probeAt) {
        this.wakeProbeInFlight = false
        this.attempt = 0
        this.log('warn', 'wake probe timed out; reconnecting', { cause, timeoutMs })
        ws.terminate()
      } else {
        this.wakeProbeInFlight = false
      }
    }, timeoutMs)
    this.probeTimer.unref()
    void this.rawRequest(ws, 'core.ping', { t: probeAt }, undefined, timeoutMs).then(
      () => {
        if (ws === this.ws) this.clearWakeProbe()
      },
      () => {
        if (ws !== this.ws || this.stopped || !this.wakeProbeInFlight) return
        if (this.lastAppRxAt >= probeAt) {
          this.clearWakeProbe()
          return
        }
        this.clearWakeProbe()
        this.attempt = 0
        this.log('warn', 'wake probe RPC failed; reconnecting', { cause, timeoutMs })
        ws.terminate()
      },
    )
  }

  private startAppHeartbeatProbe(ws: WebSocket, startedAt: number, timeoutMs: number): void {
    this.appProbeInFlight = true
    void this.rawRequest(ws, 'core.ping', { t: startedAt }, undefined, timeoutMs).then(
      () => {
        // Response frame already updated lastAppRxAt in onMessage.
      },
      (err: unknown) => {
        if (ws !== this.ws || this.stopped) return
        const code = err instanceof ProtocolError ? err.code : undefined
        if (code !== 'E_TIMEOUT') return
        if (this.lastAppRxAt >= startedAt) return
        // If this process slept/stalled across the timeout window, do not misblame the hub.
        if (Date.now() - startedAt > timeoutMs * 1.75) return
        this.log('warn', 'app heartbeat timed out (hub unresponsive); reconnecting', {
          silentAppMs: Date.now() - this.lastAppRxAt,
          timeoutMs,
        })
        ws.terminate()
      },
    ).finally(() => {
      if (ws === this.ws) this.appProbeInFlight = false
    })
  }

  private open(trackConnecting = false): Promise<WebSocket> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.o.url, { maxPayload: LIMITS.maxFrameBytes, handshakeTimeout: 10_000, ...this.o.wsOptions })
      if (trackConnecting) this.connectingWs = ws
      let settled = false
      const cleanup = (): void => {
        if (trackConnecting && this.connectingWs === ws) this.connectingWs = undefined
      }
      ws.once('open', () => {
        if (settled) return
        settled = true
        cleanup()
        const sock = (ws as unknown as { _socket?: { setNoDelay?: (v: boolean) => void; setKeepAlive?: (enable: boolean, delay?: number) => void } })._socket
        sock?.setNoDelay?.(true)
        sock?.setKeepAlive?.(true, 15_000)
        resolve(ws)
      })
      ws.once('error', (e) => {
        if (settled) return
        settled = true
        cleanup()
        reject(e)
      })
      ws.once('close', () => {
        if (settled) return
        settled = true
        cleanup()
        reject(new Error('socket closed during connect'))
      })
    })
  }

  private async connectOnce(): Promise<void> {
    const creds = this.o.store.load()
    if (creds === undefined) { this.log('warn', 'no device token: pair first'); this.setState('idle'); return }
    const gen = ++this.connectGeneration
    this.connectStartedAt = Date.now()
    this.setState('connecting')
    let ws: WebSocket
    try {
      ws = await this.open(true)
    } catch (e) {
      if (gen !== this.connectGeneration || this.stopped) return
      this.log('warn', 'connect failed', { error: String((e as Error).message) })
      this.scheduleReconnect()
      return
    }
    if (gen !== this.connectGeneration || this.stopped) {
      try { ws.terminate() } catch { /* ignore */ }
      return
    }
    this.ws = ws
    const connectedAt = Date.now()
    this.lastRxAt = connectedAt
    this.lastAppRxAt = connectedAt
    this.transportAlive = true
    this.transportMissedProbes = 0
    this.appProbeInFlight = false
    this.wakeProbeInFlight = false
    this.socketIds.set(ws, ++this.nextSocketId)
    ws.on('message', (data) => { this.onMessage(ws, typeof data === 'string' ? data : (data as Buffer).toString('utf8')) })
    ws.on('ping', () => { if (ws === this.ws) { this.lastRxAt = Date.now(); this.transportAlive = true } })
    ws.on('pong', () => { if (ws === this.ws) { this.lastRxAt = Date.now(); this.transportAlive = true } })
    ws.on('close', () => { this.onClose(ws) })
    ws.on('error', () => { /* close follows */ })
    try {
      const node = this.o.hello()
      this.helloRevision = node.revision
      const res = await this.rawRequest(ws, 'core.hello', {
        protocolVersions: [...SUPPORTED_PROTOCOL_VERSIONS], deviceToken: creds.deviceToken,
        client: { kind: 'node', name: 'anywhereai-node', version: this.o.clientVersion ?? '0.1.0' },
        features: [FEATURES.eventsAfter, FEATURES.lease, FEATURES.deliver, FEATURES.idempotency, FEATURES.queueSteerText], node,
      })
      if (gen !== this.connectGeneration || ws !== this.ws || this.stopped) {
        try { ws.terminate() } catch { /* ignore */ }
        return
      }
      const parsed = parseResult('core.hello', res)
      if (!parsed.ok) throw new ProtocolError('E_VALIDATION', 'invalid hello result')
      this.hello_ = parsed.value
      this.consecutiveUnauth = 0
    } catch (e) {
      if (gen !== this.connectGeneration || ws !== this.ws || this.stopped) {
        try { ws.terminate() } catch { /* ignore */ }
        return
      }
      const code = e instanceof ProtocolError ? e.code : undefined
      if (code === 'E_TOKEN_REVOKED') { this.revoke(); ws.close(); return }
      if (code === 'E_UNAUTHENTICATED') {
        this.consecutiveUnauth += 1
        const limit = Math.max(1, this.o.unauthRevokeThreshold ?? 5)
        if (this.consecutiveUnauth >= limit) {
          this.log('warn', 'persistent E_UNAUTHENTICATED on hello; revoking local credentials', { consecutiveUnauth: this.consecutiveUnauth })
          this.revoke()
          ws.close()
          return
        }
        this.log('warn', 'transient E_UNAUTHENTICATED on hello; keeping credentials and retrying with backoff', { consecutiveUnauth: this.consecutiveUnauth, limit })
        ws.terminate()
        return
      }
      this.log('warn', 'hello failed', { code })
      ws.terminate()
      return
    }
    const stableMs = this.o.stableConnectionMs ?? DEFAULT_STABLE_CONNECTION_MS
    clearTimeout(this.stableResetTimer)
    this.stableResetTimer = undefined
    if (stableMs <= 0) {
      this.attempt = 0
    } else {
      // Only reset the reconnect backoff ladder once the link holds steady, preventing tight flapping loops.
      this.stableResetTimer = setTimeout(() => {
        this.stableResetTimer = undefined
        if (ws === this.ws && this.st === 'online') this.attempt = 0
      }, stableMs)
      this.stableResetTimer.unref()
    }
    this.flushAttempt = 0
    const readyAt = Date.now()
    this.lastRxAt = readyAt
    this.lastAppRxAt = readyAt
    this.lastHbTickAt = readyAt
    this.transportAlive = true
    this.transportMissedProbes = 0
    this.notFoundAttempts.clear()
    this.internalErrors.clear()
    this.singleInternalErrors.clear()
    this.sessionStalledSince.clear()
    clearTimeout(this.flushRetryTimer)
    this.flushRetryTimer = undefined
    // Deliver `onHello` BEFORE transitioning to `online` so `DeviceNode` adopts the Hub's `nodeRevision`
    // watermark before `onState('online')` flushes any `nodeUpdatePending` capability updates.
    this.o.onHello?.(this.hello_)
    this.setState('online')
    this.o.onCursors?.(this.hello_.cursors)
    const prePruneBacklog = new Set(this.outbox.sessionIds())
    for (const c of this.hello_.cursors) if (c.lastSource) this.outbox.pruneToCursor(c.sessionId, c.lastSource)
    const prunedDrained: string[] = []
    for (const sid of prePruneBacklog) {
      if (this.outbox.hasSession(sid)) this.backlogSessions.add(sid)
      else {
        this.backlogSessions.delete(sid)
        prunedDrained.push(sid)
      }
    }
    if (prunedDrained.length > 0) {
      try { this.o.onOutboxDrained?.(prunedDrained) } catch { /* ignore */ }
    }
    clearInterval(this.hbTimer)
    const hb = Math.max(1_000, this.hello_.heartbeatMs)
    const appIntervalMs = this.o.appHeartbeatMs ?? Math.round(hb * 1.5)
    const appTimeoutMs = this.o.appHeartbeatTimeoutMs ?? Math.round(hb * 1.5)
    this.hbTimer = setInterval(() => {
      if (ws !== this.ws) return
      const now = Date.now()
      const tickElapsedMs = now - this.lastHbTickAt
      this.lastHbTickAt = now
      // Sleep / event-loop stall detection (works even for standalone CLI nodes without Electron powerMonitor):
      // do not blindly reap on stale timestamps or passively wait 3x hb — fire a decisive short probe immediately.
      if (tickElapsedMs < 0 || tickElapsedMs > hb * 1.5) {
        this.transportAlive = false
        this.transportMissedProbes = 0
        this.runDecisiveWakeProbe(ws, 'clock_jump')
        return
      }
      // Layer 1 (transport): RFC 6455 WS ping/pong with 3-miss tolerance for transient packet loss.
      if (this.transportAlive) {
        this.transportAlive = false
        this.transportMissedProbes = 0
      } else {
        this.transportMissedProbes += 1
        if (this.transportMissedProbes >= TRANSPORT_MISSED_PROBE_LIMIT) {
          this.log('warn', 'heartbeat lost', { missedProbes: this.transportMissedProbes, idleMs: now - this.lastRxAt, hb })
          ws.terminate()
          return
        }
      }
      try { ws.ping() } catch { /* closing */ }
      // Layer 2 (application): separate `core.ping` RPC heartbeat when protocol-silent so a proxy answering
      // WS pongs or a wedged hub runtime is detected and recycled.
      if (!this.appProbeInFlight && !this.wakeProbeInFlight && appIntervalMs > 0 && now - this.lastAppRxAt >= appIntervalMs) {
        this.startAppHeartbeatProbe(ws, now, appTimeoutMs)
      }
    }, hb)
    this.hbTimer.unref()
    void this.announceSettled(ws)
    void this.flush()
  }

  private onClose(ws: WebSocket): void {
    if (ws !== this.ws) return
    this.ws = undefined
    clearInterval(this.hbTimer)
    this.hbTimer = undefined
    clearTimeout(this.stableResetTimer)
    this.stableResetTimer = undefined
    this.clearWakeProbe()
    this.appProbeInFlight = false
    clearTimeout(this.flushRetryTimer)
    this.flushRetryTimer = undefined
    this.sessionStalledSince.clear()
    this.failPending(new ProtocolError('E_OUTCOME_UNKNOWN', 'connection lost; outcome must be verified'))
    if (this.stopped || this.st === 'revoked') return
    this.scheduleReconnect()
  }

  private scheduleReconnect(): void {
    if (this.stopped) return
    this.setState('backoff')
    const d = backoffDelay(this.attempt++, { baseMs: 250, capMs: 15_000, ...this.o.backoff, ...(this.o.random ? { random: this.o.random } : {}) })
    clearTimeout(this.reconnectTimer)
    this.reconnectTimer = setTimeout(() => { void this.connectOnce() }, d)
    this.reconnectTimer.unref()
  }

  private revoke(): void {
    this.o.store.clear()
    this.setState('revoked')
    this.stopped = true
    this.o.onRevoked?.()
  }

  // ── requests (device -> hub) ─────────────────────────────────────────────────────────────────────────────────────
  private rawRequest(ws: WebSocket, method: MethodName, params: unknown, idempotencyKey?: string, timeoutMs?: number): Promise<unknown> {
    if (ws.readyState !== WebSocket.OPEN) return Promise.reject(new ProtocolError('E_DEVICE_OFFLINE', 'socket is not open'))
    const id = `n${String(++this.nextId)}`
    return new Promise((resolve, reject) => {
      const sideEffects = METHODS[method].sideEffects
      const timer = setTimeout(() => { this.pending.delete(id); reject(new ProtocolError(sideEffects ? 'E_OUTCOME_UNKNOWN' : 'E_TIMEOUT', `${method} timed out`)) }, timeoutMs ?? this.o.requestTimeoutMs ?? 30_000)
      timer.unref()
      this.pending.set(id, { method, ws, resolve, reject, timer, sideEffects })
      try {
        ws.send(encodeFrame({ type: 'request', id, method, params: params as never, ...(idempotencyKey ? { idempotencyKey } : {}) }))
      } catch (e) { clearTimeout(timer); this.pending.delete(id); reject(e) }
    })
  }

  /** Call a hub method on the live connection. Rejects with E_DEVICE_OFFLINE when not connected, E_OUTCOME_UNKNOWN for side effects lost mid-flight. */
  request(method: MethodName, params: unknown, opts: { timeoutMs?: number; idempotencyKey?: string } = {}): Promise<unknown> {
    const ws = this.ws
    if (ws === undefined || ws.readyState !== WebSocket.OPEN || this.st !== 'online') return Promise.reject(new ProtocolError('E_DEVICE_OFFLINE', 'not connected to the hub'))
    return this.rawRequest(ws, method, params, opts.idempotencyKey, opts.timeoutMs)
  }

  private failPending(err: ProtocolError): void {
    for (const [id, p] of [...this.pending]) {
      clearTimeout(p.timer)
      this.pending.delete(id)
      p.reject(p.sideEffects ? new ProtocolError('E_OUTCOME_UNKNOWN', `${p.method}: connection lost; outcome must be verified, not retried`) : err)
    }
  }

  /** Fire-and-forget notification to the hub; silently dropped while offline (state notifications are re-sent in full on reconnect). */
  notify(method: string, params: unknown): boolean {
    const ws = this.ws
    if (ws === undefined || ws.readyState !== WebSocket.OPEN || this.st !== 'online') return false
    try { ws.send(encodeFrame({ type: 'notification', method, params: params as never })); return true } catch { return false }
  }

  // ── events ───────────────────────────────────────────────────────────────────────────────────────────────────────
  /** Queue an event for the hub. Durable on disk (when the outbox has a file) before this returns. */
  emit(draft: SessionEventDraft): void {
    if (this.st !== 'online') this.backlogSessions.add(draft.sessionId)
    this.outbox.add(sanitizeSessionEventDraft(draft))
    void this.flush()
  }

  private scheduleFlushRetry(): void {
    if (this.stopped || this.st !== 'online' || this.flushRetryTimer !== undefined || this.outbox.size() === 0) return
    const delay = backoffDelay(this.flushAttempt++, {
      baseMs: 250,
      capMs: 10_000,
      minMs: 100,
      ...(this.o.random ? { random: this.o.random } : {}),
    })
    this.flushRetryTimer = setTimeout(() => {
      this.flushRetryTimer = undefined
      void this.flush()
    }, delay)
    this.flushRetryTimer.unref()
  }

  /** Re-run the outbox against the hub (also called after hello). Concurrent callers await the in-flight pass. */
  async flush(): Promise<void> {
    if (this.flushPromise !== undefined) return this.flushPromise
    if (this.st !== 'online') return
    const p = this.runFlush().finally(() => {
      if (this.flushPromise === p) this.flushPromise = undefined
      if (!this.stopped && this.st === 'online' && this.outbox.size() > 0 && this.flushRetryTimer === undefined) {
        void this.flush()
      }
    })
    this.flushPromise = p
    return p
  }

  /** Milliseconds a session's outbox flush has been stalled while online (0 when healthy/draining). */
  outboxStalledMs(sessionId: string, now = Date.now()): number {
    if (this.st !== 'online' || !this.outbox.hasSession(sessionId)) return 0
    const since = this.sessionStalledSince.get(sessionId)
    return since === undefined ? 0 : Math.max(0, now - since)
  }

  private markSessionStalled(sessionId: string, now: number): void {
    if (!this.sessionStalledSince.has(sessionId)) this.sessionStalledSince.set(sessionId, now)
  }

  private async runFlush(): Promise<void> {
    if (this.st !== 'online') return
    clearTimeout(this.flushRetryTimer)
    this.flushRetryTimer = undefined
    let batchMax: number = LIMITS.maxBatchEvents
    let batchBytes: number = OUTBOX_BATCH_MAX_BYTES
    let retryNeeded = false
    const drainedSessions = new Set<string>()
    const deferredSessions = new Set<string>()
    try {
      for (;;) {
        const rawBatch = this.outbox.nextBatch(batchMax, batchBytes, deferredSessions)
        if (rawBatch === undefined) {
          if (!retryNeeded) this.flushAttempt = 0
          break
        }
        // If the head draft already failed individually with E_INTERNAL, probe it alone first rather than re-bisecting.
        const headDraft = rawBatch.drafts[0]!
        const batch = rawBatch.drafts.length > 1 && this.singleInternalErrors.has(outboxEventKey(headDraft))
          ? { sessionId: rawBatch.sessionId, drafts: [headDraft] }
          : rawBatch
        try {
          await this.request('core.events.append', { sessionId: batch.sessionId, events: batch.drafts })
          this.outbox.ack(batch.drafts)
          this.appendAckSeq += 1
          this.notFoundAttempts.delete(batch.sessionId)
          this.internalErrors.delete(batch.sessionId)
          this.sessionStalledSince.delete(batch.sessionId)
          for (const d of batch.drafts) this.singleInternalErrors.delete(outboxEventKey(d))
          drainedSessions.add(batch.sessionId)
          this.flushAttempt = 0
          batchMax = LIMITS.maxBatchEvents
          batchBytes = OUTBOX_BATCH_MAX_BYTES
        } catch (e) {
          if (e instanceof ProtocolError && e.code === 'E_FORBIDDEN') {
            // Permanent per-session authorization rejection: drop only this session's drafts so sibling sessions flush.
            const removed = this.outbox.dropSession(batch.sessionId)
            this.notFoundAttempts.delete(batch.sessionId)
            this.internalErrors.delete(batch.sessionId)
            this.sessionStalledSince.delete(batch.sessionId)
            this.backlogSessions.delete(batch.sessionId)
            this.log('error', 'hub permanently rejected outbox session; dropped to unblock outbox', {
              sessionId: batch.sessionId,
              code: e.code,
              dropped: removed,
              message: e.message,
            })
            batchMax = LIMITS.maxBatchEvents
            batchBytes = OUTBOX_BATCH_MAX_BYTES
            continue
          }
          if (e instanceof ProtocolError && e.code === 'E_SESSION_NOT_FOUND') {
            // A brand-new session can emit early adapter events (e.g. `commands_updated`/`mode_changed`) milliseconds
            // BEFORE Hub finishes `store.upsertSession` after `node.session.open`. Defer this session within the
            // current pass (so sibling sessions STILL flush immediately with ZERO head-of-line blocking!), retry over
            // a short grace window, and only drop once repeated attempts confirm the session is truly gone.
            const now = Date.now()
            const prev = this.notFoundAttempts.get(batch.sessionId) ?? { count: 0, firstAt: now }
            const next = { count: prev.count + 1, firstAt: prev.firstAt }
            this.notFoundAttempts.set(batch.sessionId, next)
            if ((next.count >= 4 && now - next.firstAt >= 3_000) || next.count >= 6) {
              const removed = this.outbox.dropSession(batch.sessionId)
              this.notFoundAttempts.delete(batch.sessionId)
              this.internalErrors.delete(batch.sessionId)
              this.sessionStalledSince.delete(batch.sessionId)
              this.backlogSessions.delete(batch.sessionId)
              this.log('error', 'hub permanently rejected missing outbox session; dropped to unblock outbox', {
                sessionId: batch.sessionId,
                code: e.code,
                attempts: next.count,
                dropped: removed,
                message: e.message,
              })
            } else {
              this.markSessionStalled(batch.sessionId, now)
              deferredSessions.add(batch.sessionId)
              retryNeeded = true
            }
            batchMax = LIMITS.maxBatchEvents
            batchBytes = OUTBOX_BATCH_MAX_BYTES
            continue
          }
          if (e instanceof ProtocolError && e.code === 'E_VALIDATION') {
            // Never drop valid sibling events (e.g. tool_call_input / app_request) when one draft in the batch is invalid:
            // bisect down to the single offending draft so only that record is dropped and logged with full diagnostics.
            if (batch.drafts.length > 1) {
              batchMax = Math.max(1, Math.floor(batch.drafts.length / 2))
              continue
            }
            const bad = batch.drafts[0]
            this.log('error', 'hub rejected an outbox event; dropped', {
              sessionId: batch.sessionId,
              kind: bad?.kind,
              source: bad?.source,
              message: e.message,
              ...(e.details !== undefined ? { details: e.details } : {}),
            })
            this.outbox.ack(batch.drafts)
            if (bad) this.singleInternalErrors.delete(outboxEventKey(bad))
            this.internalErrors.delete(batch.sessionId)
            this.sessionStalledSince.delete(batch.sessionId)
            drainedSessions.add(batch.sessionId)
            batchMax = LIMITS.maxBatchEvents
            batchBytes = OUTBOX_BATCH_MAX_BYTES
            continue
          }
          const payloadTooLarge =
            (e instanceof RangeError && e.message === 'E_PAYLOAD_TOO_LARGE') ||
            (e instanceof ProtocolError && e.code === 'E_PAYLOAD_TOO_LARGE')
          if (payloadTooLarge) {
            if (batch.drafts.length > 1) {
              batchBytes = Math.max(1, Math.floor(batchBytes / 2))
              batchMax = Math.max(1, Math.floor(batch.drafts.length / 2))
              continue
            }
            const bad = batch.drafts[0]
            this.log('error', 'oversized outbox event exceeds maxFrameBytes; dropped', {
              sessionId: batch.sessionId,
              kind: bad?.kind,
            })
            this.outbox.ack(batch.drafts)
            if (bad) this.singleInternalErrors.delete(outboxEventKey(bad))
            this.internalErrors.delete(batch.sessionId)
            this.sessionStalledSince.delete(batch.sessionId)
            drainedSessions.add(batch.sessionId)
            batchMax = LIMITS.maxBatchEvents
            batchBytes = OUTBOX_BATCH_MAX_BYTES
            continue
          }
          if (e instanceof ProtocolError && e.code === 'E_INTERNAL' && this.st === 'online') {
            // Isolate per-session E_INTERNAL failures so one poisoned event/session can never head-of-line block
            // sibling sessions on the same device. Never drop during a hub-wide DB outage: only quarantine a single
            // isolated event after repeated failures when another append succeeded strictly after it started failing.
            const now = Date.now()
            const prev = this.internalErrors.get(batch.sessionId) ?? { count: 0, firstAt: now, ackSeq: this.appendAckSeq, probedBisect: false }
            const next = { count: prev.count + 1, firstAt: prev.firstAt, ackSeq: prev.ackSeq, probedBisect: prev.probedBisect }
            this.internalErrors.set(batch.sessionId, next)
            this.markSessionStalled(batch.sessionId, now)
            const hubHealthySinceFail = this.appendAckSeq > next.ackSeq

            if (batch.drafts.length > 1 && (hubHealthySinceFail || (next.count >= 2 && !next.probedBisect))) {
              batchMax = Math.max(1, Math.floor(batch.drafts.length / 2))
              continue
            }

            if (batch.drafts.length === 1) {
              next.probedBisect = true
              const bad = batch.drafts[0]!
              const badKey = outboxEventKey(bad)
              const prevSingle = this.singleInternalErrors.get(badKey) ?? { count: 0, firstAt: now, ackSeq: this.appendAckSeq, provenHealthy: false }
              const provenHealthy = prevSingle.provenHealthy
                || this.appendAckSeq > prevSingle.ackSeq
                || this.appendAckSeq > next.ackSeq
              const nextSingle = { count: prevSingle.count + 1, firstAt: prevSingle.firstAt, ackSeq: prevSingle.ackSeq, provenHealthy }
              this.singleInternalErrors.set(badKey, nextSingle)
              if (nextSingle.provenHealthy && nextSingle.count >= 3) {
                this.outbox.quarantine(batch.drafts, {
                  reason: 'repeated_internal_error_while_hub_healthy',
                  code: e.code,
                  message: e.message,
                })
                this.singleInternalErrors.delete(badKey)
                this.internalErrors.delete(batch.sessionId)
                this.sessionStalledSince.delete(batch.sessionId)
                drainedSessions.add(batch.sessionId)
                this.log('error', 'hub repeatedly failed with E_INTERNAL on single outbox event while healthy; quarantined to unblock outbox', {
                  sessionId: batch.sessionId,
                  kind: bad.kind,
                  source: bad.source,
                  attempts: nextSingle.count,
                  message: e.message,
                })
                batchMax = LIMITS.maxBatchEvents
                batchBytes = OUTBOX_BATCH_MAX_BYTES
                continue
              }
            }

            if (next.count === 1 || next.count % 5 === 0) {
              this.log('warn', 'hub returned E_INTERNAL for outbox batch; deferring session to avoid blocking siblings', {
                sessionId: batch.sessionId,
                attempts: next.count,
                batchSize: batch.drafts.length,
                firstKind: batch.drafts[0]?.kind,
                firstSource: batch.drafts[0]?.source,
                message: e.message,
              })
            }
            deferredSessions.add(batch.sessionId)
            retryNeeded = true
            batchMax = LIMITS.maxBatchEvents
            batchBytes = OUTBOX_BATCH_MAX_BYTES
            continue
          }
          // Transient error (e.g. E_TIMEOUT while link is still online): keep events in outbox and retry with backoff.
          if (this.st === 'online') {
            this.markSessionStalled(batch.sessionId, Date.now())
            if (this.flushAttempt === 0 || this.flushAttempt % 5 === 0) {
              this.log('warn', 'outbox append failed; will retry', {
                sessionId: batch.sessionId,
                code: e instanceof ProtocolError ? e.code : 'UNKNOWN',
                message: e instanceof Error ? e.message : String(e),
                batchSize: batch.drafts.length,
                firstKind: batch.drafts[0]?.kind,
                firstSource: batch.drafts[0]?.source,
              })
            }
          }
          retryNeeded = true
          break
        }
      }
    } finally {
      if (this.st === 'online' && drainedSessions.size > 0) {
        // Only signal `core.outbox.drained` for sessions that actually held pre-connect/offline backlog;
        // normal online live streaming flushes must not trigger repeated mid-turn Hub reconciliation probes.
        const fullyDrained = [...drainedSessions].filter(
          (sid) => this.backlogSessions.has(sid) && !this.outbox.hasSession(sid),
        )
        if (fullyDrained.length > 0) {
          for (const sid of fullyDrained) this.backlogSessions.delete(sid)
          try { this.o.onOutboxDrained?.(fullyDrained) } catch { /* ignore */ }
        }
      }
      if (retryNeeded && this.st === 'online' && this.outbox.size() > 0) {
        this.scheduleFlushRetry()
      }
    }
  }

  // ── requests (hub -> device) ─────────────────────────────────────────────────────────────────────────────────────
  private onMessage(ws: WebSocket, text: string): void {
    const now = Date.now()
    if (ws === this.ws) {
      this.lastRxAt = now
      this.transportAlive = true
    }
    const d = decodeFrame(text)
    if (!d.ok) { this.log('warn', 'bad frame', { code: d.error.code }); return }
    if (ws === this.ws) {
      this.lastAppRxAt = now
      if (this.wakeProbeInFlight && now >= this.wakeProbeStartedAt) {
        this.clearWakeProbe()
      }
    }
    const f: Frame = d.value
    if (f.type === 'response') {
      const p = this.pending.get(f.id)
      if (p === undefined) return
      clearTimeout(p.timer); this.pending.delete(f.id)
      if (f.ok) p.resolve(f.result)
      else p.reject(new ProtocolError(f.error.code as never, f.error.message, f.error.details as never))
      return
    }
    if (f.type === 'notification') {
      if (f.method === 'node.auth.revoked') { this.log('warn', 'token revoked by hub'); this.revoke(); ws.close() }
      else if (f.method === 'node.hub.closing') { this.log('info', 'hub closing') }
      else {
        const nh = this.notifHandlers.get(f.method)
        if (nh) {
          try { nh(f.params) } catch (e) { this.log('warn', 'notification handler failed', { method: f.method, error: String((e as Error).message) }) }
        }
      }
      return
    }
    void this.handleRequest(ws, f)
  }

  private respond(ws: WebSocket, id: string, ok: true, result: unknown): void
  private respond(ws: WebSocket, id: string, ok: false, error: ErrorObject): void
  private respond(ws: WebSocket, id: string, ok: boolean, payload: unknown): void {
    if (ws.readyState !== WebSocket.OPEN) return
    try {
      ws.send(encodeFrame(ok ? { type: 'response', id, ok: true, result: payload as never } : { type: 'response', id, ok: false, error: payload as ErrorObject }))
    } catch (e) {
      const errMsg = String((e as Error).message)
      this.log('error', 'respond failed', { id, ok, error: errMsg })
      if (ok && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(encodeFrame({ type: 'response', id, ok: false, error: makeError('E_INTERNAL', `response encode failed: ${errMsg}`) }))
        } catch { /* ignore secondary failure */ }
      }
    }
  }

  private async handleRequest(ws: WebSocket, f: Extract<Frame, { type: 'request' }>): Promise<void> {
    const parsed = parseRequest(f, 'hub_to_device')
    if (!parsed.ok) { this.respond(ws, f.id, false, parsed.error); return }
    const method = parsed.value.method
    const handler = this.handlers.get(method)
    // Only registered handlers run. A catalogued but unregistered method is refused; nothing is ever executed generically.
    if (handler === undefined) { this.respond(ws, f.id, false, makeError('E_UNSUPPORTED_METHOD', 'not handled by this node', { method })); return }
    const params = parsed.value.params as { tool?: string }
    if (method === 'node.tool.call') {
      const declared = new Set(this.o.hello().tools.map((t) => t.name))
      if (typeof params.tool !== 'string' || !declared.has(params.tool)) { this.respond(ws, f.id, false, makeError('E_TOOL_NOT_DECLARED' as never, 'tool not declared in node.hello', { tool: String(params.tool) })); return }
    }
    // Request ids belong to one socket; explicit keys survive reconnection.
    const key = f.idempotencyKey !== undefined ? `idem:${f.idempotencyKey}` : (METHODS[method].sideEffects ? `req:${this.socketIds.get(ws)}:${f.id}` : undefined)
    if (key !== undefined && METHODS[method].sideEffects) {
      const done = this.ledger.get(key)
      if (done !== undefined) { done.ok ? this.respond(ws, f.id, true, done.result) : this.respond(ws, f.id, false, done.error!); return }
      if (this.inflight.has(key)) { this.respond(ws, f.id, false, makeError('E_CONFLICT', 'same call already in progress')); return }
      this.inflight.add(key)
    }
    let settled: Settled
    try {
      const result = await handler(params as never, { requestId: f.id, idempotencyKey: f.idempotencyKey })
      settled = { id: f.id, method, idempotencyKey: f.idempotencyKey, ok: true, result: result ?? {}, at: Date.now() }
    } catch (e) {
      const err = e instanceof ProtocolError ? e.toObject() : makeError('E_INTERNAL', e instanceof Error ? e.message : 'handler failed')
      settled = { id: f.id, method, idempotencyKey: f.idempotencyKey, ok: false, error: err, at: Date.now() }
    }
    if (key !== undefined && METHODS[method].sideEffects) {
      this.inflight.delete(key)
      this.ledger.set(key, settled)
      while (this.ledger.size > LEDGER_MAX) this.ledger.delete(this.ledger.keys().next().value as string)
    }
    if (ws.readyState === WebSocket.OPEN && ws === this.ws) { if (settled.ok) this.respond(ws, f.id, true, settled.result); else this.respond(ws, f.id, false, settled.error!) }
    else if (METHODS[method].sideEffects) { // connection died while we worked: report the REAL result on the (re)connected socket
      this.unsent.push(settled)
      while (this.unsent.length > LEDGER_MAX) this.unsent.shift()
      if (this.ws !== undefined && this.st === 'online') void this.announceSettled(this.ws)
    }
  }

  /** After a reconnect, tell the hub what actually happened to calls whose response could not be delivered. */
  private async announceSettled(ws: WebSocket): Promise<void> {
    if (this.unsent.length === 0 || ws.readyState !== WebSocket.OPEN) return
    const batch = this.unsent.splice(0)
    try {
      ws.send(encodeFrame({ type: 'notification', method: 'core.call.settled', params: { revision: this.helloRevision, calls: batch.map((s) => ({ requestId: s.id, method: s.method, idempotencyKey: s.idempotencyKey ?? null, ok: s.ok, ...(s.ok ? { result: s.result ?? null } : { error: s.error ?? null }), at: s.at })) } as never }))
    } catch { this.unsent.unshift(...batch) }
  }

  /** Test hook: how many settled-but-unannounced results are waiting. */
  unsentCount(): number { return this.unsent.length }
  describe(f: Frame): ReturnType<typeof describeFrame> { return describeFrame(f) }
  version(): string { return PROTOCOL_VERSION }
}
