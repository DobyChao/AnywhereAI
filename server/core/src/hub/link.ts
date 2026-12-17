/**
 * Device WebSocket link: ONE socket per device, bidirectional RPC over the protocol frame envelope. Own work.
 *  - device -> hub: `core.*` requests (hello, pair, append, after, session upsert/sync, node.update, pairing.create, ping, digest.push) + notifications.
 *  - hub -> device: `node.*` requests via `call()`; timeouts and disconnects map to E_TIMEOUT / E_DEVICE_OFFLINE for read-only methods and to
 *    E_OUTCOME_UNKNOWN for side-effecting ones (never auto-retried: protocol METHODS[m].sideEffects).
 *  - requests start in arrival order (all validation up to the store call is synchronous after hello), so per-session append order == frame order.
 *  - hard limits: ws `maxPayload` = 2 x maxFrameBytes (close 1009), decodeFrame answers E_PAYLOAD_TOO_LARGE between the two; outbound buffer cap closes
 *    the socket (1013) so a stuck peer cannot grow memory; unauthenticated sockets get a hello deadline and a frame budget.
 */
import type WebSocket from 'ws'
import { createHash, randomBytes } from 'node:crypto'
import {
  decodeFrame, encodeFrame, parseRequest, parseNotification, describeFrame, parseCursor, parseResult, issuesOf, ProtocolError, LIMITS, METHODS,
  SUPPORTED_PROTOCOL_VERSIONS, FEATURES, negotiateVersion, negotiateFeatures,
  type Frame, type RequestFrame, type ResponseFrame, type NotificationFrame, type MethodName, type ParamsOf, type ResultOf, type SessionEventDraft, type SessionMeta, type JsonValue, type ErrorObject,
} from '@anywhereai/protocol'
import type { Hub } from './hub.ts'
import { requireScope } from '../auth/service.ts'
import type { TokenScope } from '@anywhereai/protocol'
import type { Log } from '../util/logger.ts'
import { leases } from '../store/leases.ts'

interface Pending { method: string; sideEffects: boolean; resolve(v: unknown): void; reject(e: unknown): void; timer: ReturnType<typeof setTimeout> }
const hashParams = (p: unknown): string => createHash('sha256').update(JSON.stringify(p ?? null)).digest('hex')
const SECRET_METHODS = new Set(['core.pairing.create'])
const PRE_AUTH_FRAMES = 8
const HEARTBEAT_MISSED_PROBE_LIMIT = 3
export const CLOSE = { revoked: 4401, replaced: 4409, slow: 1013, shutdown: 1001, helloTimeout: 4408, heartbeat: 4410 } as const

export class DeviceLink {
  readonly connectionId: string = 'conn_' + randomBytes(8).toString('hex')
  deviceId: string | undefined
  /** set by hello from the verified token */
  tokenId = ''
  scope: TokenScope = 'read'
  readonly connectedAt: number = Date.now()
  lastRxAt: number = Date.now()
  /** Timestamp of the most recent valid protocol frame from the device (WS ping/pong alone never advances this). */
  lastAppRxAt: number = Date.now()
  nodeRevision = 0
  private negotiatedFeatures = new Set<string>()
  private readonly pending = new Map<string, Pending>()
  private seq = 1
  private closed = false
  private closing = false
  private closeCode: number | undefined
  private frames = 0
  private heartbeat: ReturnType<typeof setInterval> | undefined
  private helloTimer: ReturnType<typeof setTimeout> | undefined
  private closeTimer: ReturnType<typeof setTimeout> | undefined
  private transportAlive = true
  private transportMissedProbes = 0
  private lastBeatTickAt = 0
  private appProbeInFlight = false
  private readonly log: Log
  private readonly ws: WebSocket
  private readonly hub: Hub
  private readonly ip: string
  readonly upgradeOrigin: string | undefined

  constructor(ws: WebSocket, hub: Hub, ip: string, upgradeOrigin?: string) {
    this.ws = ws; this.hub = hub; this.ip = ip; this.upgradeOrigin = upgradeOrigin
    this.log = hub.log.child({ connId: this.connectionId })
  }

  start(): void {
    const sock = (this.ws as unknown as { _socket?: { setNoDelay?: (v: boolean) => void; setKeepAlive?: (enable: boolean, delay?: number) => void } })._socket
    sock?.setNoDelay?.(true)
    sock?.setKeepAlive?.(true, 15_000)
    this.ws.on('message', (data: WebSocket.RawData, isBinary: boolean) => this.onMessage(data, isBinary))
    this.ws.on('ping', () => { this.lastRxAt = Date.now(); this.transportAlive = true })
    this.ws.on('pong', () => { this.lastRxAt = Date.now(); this.transportAlive = true })
    this.ws.on('close', () => this.onClose())
    this.ws.on('error', (e: Error) => { this.log.warn({ err: e.message }, 'ws error') })
    this.helloTimer = setTimeout(() => { if (!this.deviceId) this.close(CLOSE.helloTimeout, 'hello timeout') }, this.hub.cfg.AA_HELLO_TIMEOUT_MS)
    this.helloTimer.unref()
  }

  get isOpen(): boolean { return !this.closed }
  hasFeature(feature: string): boolean { return this.negotiatedFeatures.has(feature) }

  /**
   * Mark this link as revoked before sending `node.auth.revoked` so if the device closes its WS
   * immediately upon receiving the notification (before the fallback `close()` timer fires), `onClose()`
   * still treats the disconnect as immediate and bypasses `AA_DEVICE_OFFLINE_GRACE_MS`.
   */
  markRevoked(): void {
    this.closeCode = CLOSE.revoked
  }

  close(code: number, reason: string): void {
    if (this.closed) return
    this.closeCode = code
    if (this.closing) return
    this.closing = true
    this.log.info({ code, reason }, 'closing link')
    try { this.ws.close(code, reason.slice(0, 120)) } catch { /* already closing */ }
    // make sure pending calls settle even if the peer never completes the close handshake
    this.closeTimer = setTimeout(() => {
      this.closeTimer = undefined
      try { this.ws.terminate() } catch { /* gone */ }
      this.onClose()
    }, 1_000)
    this.closeTimer.unref()
  }

  private onClose(): void {
    if (this.closed) return
    this.closed = true
    if (this.heartbeat) { clearInterval(this.heartbeat); this.heartbeat = undefined }
    if (this.helloTimer) { clearTimeout(this.helloTimer); this.helloTimer = undefined }
    if (this.closeTimer) { clearTimeout(this.closeTimer); this.closeTimer = undefined }
    for (const [, p] of this.pending) {
      clearTimeout(p.timer)
      p.reject(p.sideEffects
        ? new ProtocolError('E_OUTCOME_UNKNOWN', 'connection lost while the call was in flight; verify its effect before retrying', { method: p.method, cause: 'disconnect' })
        : new ProtocolError('E_DEVICE_OFFLINE', 'connection lost', { method: p.method }))
    }
    this.pending.clear()
    const immediate = this.closeCode === CLOSE.revoked || this.closeCode === CLOSE.replaced || this.closeCode === CLOSE.shutdown
    this.hub.detach(this, { immediate })
  }

  // ── inbound ──────────────────────────────────────────────────────────────────────────────────────────────
  private onMessage(data: WebSocket.RawData, isBinary: boolean): void {
    const now = Date.now()
    this.lastRxAt = now
    this.transportAlive = true
    if (!this.deviceId && ++this.frames > PRE_AUTH_FRAMES) { this.close(1008, 'too many frames before hello'); return }
    if (isBinary) { this.sendError('?', { code: 'E_VALIDATION', message: 'binary frames are not supported' }); return }
    const text = Buffer.isBuffer(data) ? data.toString('utf8') : Buffer.concat(data as Buffer[]).toString('utf8')
    const dec = decodeFrame(text, this.hub.cfg.AA_MAX_FRAME_BYTES)
    if (!dec.ok) {
      const id = /"id"\s*:\s*"([^"\\]{1,200})"/.exec(text.slice(0, 512))?.[1] ?? '?'
      this.sendError(id, dec.error)
      return
    }
    this.lastAppRxAt = now
    const f = dec.value
    this.log.trace({ frame: describeFrame(f) }, 'rx')
    if (f.type === 'response') this.onResponse(f)
    else if (f.type === 'notification') this.onNotification(f)
    else void this.onRequest(f)
  }

  private onResponse(f: ResponseFrame): void {
    const p = this.pending.get(f.id)
    if (!p) { this.log.debug({ id: f.id }, 'late/unsolicited response ignored'); return }
    clearTimeout(p.timer); this.pending.delete(f.id)
    if (f.ok) p.resolve(f.result)
    else p.reject(new ProtocolError(f.error.code as ProtocolError['code'], f.error.message, f.error.details))
  }

  private pendingConnectReconcile: {
    deviceId: string
    bootChanged: boolean
    activeSessions?: ParamsOf<'core.hello'>['node']['activeSessions']
    pendingOutboxSessions?: ParamsOf<'core.hello'>['node']['pendingOutboxSessions']
  } | undefined

  private onNotification(f: NotificationFrame): void {
    if (!this.deviceId) return
    const n = parseNotification(f, 'device_to_hub')
    if (n === null || !n.ok) return
    const did = this.deviceId
    if (n.value.method === 'core.queue.update') {
      this.hub.store.setQueue(did, n.value.params as Parameters<typeof this.hub.store.setQueue>[1]).catch((e: Error) => this.log.warn({ err: e.message }, 'queue.update rejected'))
    } else if (n.value.method === 'core.presence.update') {
      this.hub.setPresence(did, (n.value.params as { presence: unknown }).presence)
    } else if (n.value.method === 'core.outbox.drained') {
      const p = n.value.params as { sessionIds?: string[] }
      void this.hub.handleOutboxDrained(did, p.sessionIds).catch(() => 0)
    }
  }

  private async onRequest(f: RequestFrame): Promise<void> {
    try {
      if (!this.deviceId && f.method !== 'core.pair' && f.method !== 'core.hello') throw new ProtocolError('E_UNAUTHENTICATED', 'send core.hello first')
      const parsed = parseRequest(f, 'device_to_hub')
      if (!parsed.ok) { this.sendError(f.id, parsed.error); return }
      const did = this.deviceId
      if (f.idempotencyKey !== undefined && did !== undefined) {
        const replay = await this.replay(did, f.idempotencyKey, f.method, f.params)
        if (replay.hit) { this.sendOk(f.id, replay.response); return }
      }
      const result = await this.dispatch(parsed.value.method, parsed.value.params)
      if (f.idempotencyKey !== undefined && did !== undefined) await this.remember(did, f.idempotencyKey, f.method, f.params, result)
      this.sendOk(f.id, result)
      if (parsed.value.method === 'core.hello' && this.deviceId && !this.closed) {
        this.hub.emitDeviceOnline(this, this.deviceId)
        const recon = this.pendingConnectReconcile
        this.pendingConnectReconcile = undefined
        if (recon) {
          void this.hub.reconcileDeviceSessionsOnConnect(recon.deviceId, {
            bootChanged: recon.bootChanged,
            activeSessions: recon.activeSessions,
            pendingOutboxSessions: recon.pendingOutboxSessions,
          })
        }
      }
    } catch (e) {
      const pgCode = e && typeof e === 'object' && typeof (e as { code?: unknown }).code === 'string'
        ? (e as { code: string }).code
        : undefined
      const isPgEncodingError = pgCode === '22P05' || pgCode === '22021' || pgCode === '22P02'
      const pe = e instanceof ProtocolError
        ? e
        : isPgEncodingError
          ? new ProtocolError('E_VALIDATION', 'payload contains characters unsupported by storage encoding', { pgCode })
          : new ProtocolError('E_INTERNAL', 'internal error')
      if (!(e instanceof ProtocolError)) {
        this.log.error({ err: (e as Error).stack, method: f.method, ...(pgCode ? { pgCode } : {}) }, 'unhandled request error')
      } else {
        this.log.debug({ method: f.method, code: pe.code }, 'request failed')
      }
      this.sendError(f.id, pe.toObject())
    }
  }

  private async dispatch(method: MethodName, params: unknown): Promise<unknown> {
    const hub = this.hub
    switch (method) {
      case 'core.pair': return hub.auth.pair(params as ParamsOf<'core.pair'>, this.ip)
      case 'core.hello': return this.hello(params as ParamsOf<'core.hello'>)
      case 'core.ping': { const p = params as ParamsOf<'core.ping'>; return { ...(p.t !== undefined ? { t: p.t } : {}), serverTime: Date.now() } }
      case 'core.pairing.create': {
        const p = params as ParamsOf<'core.pairing.create'>
        const by = { kind: 'token' as const, role: 'device' as const, deviceId: this.dev(), tokenId: this.tokenId, scope: this.scope }
        requireScope(by, 'full', 'core.pairing.create')
        return hub.auth.createPairingCode(by, { label: p.label, ttlSeconds: p.ttlSeconds, role: 'device', scope: p.scope })
      }
      case 'core.node.update': {
        const p = params as ParamsOf<'core.node.update'>
        return { revision: await hub.saveNodeHello(this.dev(), p.node) }
      }
      case 'core.events.append': {
        const p = params as ParamsOf<'core.events.append'>
        return hub.store.append(this.dev(), p.sessionId, p.events as SessionEventDraft[])
      }
      case 'core.events.after': {
        const p = params as ParamsOf<'core.events.after'>
        await hub.store.requireOwned(this.dev(), p.sessionId)
        return hub.store.eventsAfter(p.sessionId, parseCursor(p.after), p.limit)
      }
      case 'core.session.upsert': {
        const p = params as ParamsOf<'core.session.upsert'>
        if (hub.isRecentlyDeletedSession(p.session.id)) {
          return { session: { ...p.session, state: 'archived' as const } }
        }
        return { session: await hub.store.upsertSession(this.dev(), p.session, leases) }
      }
      case 'core.sessions.sync': {
        const p = params as ParamsOf<'core.sessions.sync'>
        const deviceId = this.dev()
        let count = 0
        const touchedProjects = new Set<string>()
        const autoImportIds: string[] = []
        // One query for every previous row; an id repeated in the batch is re-read after its first upsert.
        const prevRows = await hub.store.getRows(p.sessions.map((s) => s.id))
        const synced = new Set<string>()
        for (const s of p.sessions) {
          const prev = synced.has(s.id) ? await hub.store.getRow(s.id) : prevRows.get(s.id)
          synced.add(s.id)
          // Strict manual-import-only policy: `core.sessions.sync` MUST NEVER create new sessions
          // or resurrect archived sessions. External sessions enter the Hub ONLY when the user
          // explicitly imports them via `POST /api/v1/sessions/import`.
          if (!prev || prev.device_id !== deviceId || prev.state === 'archived') {
            continue
          }
          let saved: SessionMeta
          try {
            saved = await hub.store.upsertSession(deviceId, s, leases)
          }
          catch (e) {
            if (e instanceof ProtocolError && e.code === 'E_WRITE_LEASE_TAKEN') {
              saved = await hub.store.upsertSession(deviceId, { ...s, writes: false }, leases)
            } else throw e
          }
          if (saved.projectId) touchedProjects.add(saved.projectId)
          count++
          if (
            saved.startedBy === 'device'
            && saved.engineRef
            && saved.state !== 'archived'
            && s.state !== 'archived'
            && (
              p.complete === false
              || prev.last_seq === 0
              || prev.state === 'running'
              || prev.state === 'waiting_user'
              || s.state === 'running'
              || s.state === 'waiting_user'
              || hub.isWedgedExternalImportRow(prev)
              || (s.lastAt !== undefined && s.lastAt > prev.last_at)
            )
          ) {
            autoImportIds.push(saved.id)
          }
        }
        if (touchedProjects.size > 0) {
          const at = Date.now()
          for (const projectId of touchedProjects) {
            hub.fanout.publishGlobal({ type: 'project_updated', projectId, at })
          }
        }
        for (const sid of autoImportIds) {
          hub.enqueueExternalAutoImport(sid, deviceId)
        }
        return { count }
      }
      case 'core.vault.observe': { requireScope({kind:'token',role:'device',deviceId:this.dev(),tokenId:this.tokenId,scope:this.scope},'write','vault writes'); if(!hub.vault)throw new ProtocolError('E_UNSUPPORTED_METHOD','Markdown workspace is not configured');return hub.vault.observe(this.dev(),params) }
      case 'core.source.push': {
        requireScope({ kind: 'token', role: 'device', deviceId: this.dev(), tokenId: this.tokenId, scope: this.scope }, 'write', 'source push')
        if (!hub.sources) throw new ProtocolError('E_UNSUPPORTED_METHOD', 'source connector manager is not configured')
        return hub.sources.handleDevicePush(this.dev(), params as ParamsOf<'core.source.push'>)
      }
      case 'core.digest.push': return { accepted: hub.digest ? await hub.digest.push(this.dev(), params as ParamsOf<'core.digest.push'>) : 0 }
      default: throw new ProtocolError('E_UNSUPPORTED_METHOD', 'method not handled by the hub', { method })
    }
  }

  private dev(): string { if (!this.deviceId) throw new ProtocolError('E_UNAUTHENTICATED', 'not authenticated'); return this.deviceId }

  private assertOpenDuringHello(): void {
    if (this.closed || this.ws.readyState !== 1) {
      throw new ProtocolError('E_DEVICE_OFFLINE', 'connection closed during hello')
    }
  }

  private async hello(p: ParamsOf<'core.hello'>): Promise<ResultOf<'core.hello'>> {
    if (this.deviceId) throw new ProtocolError('E_CONFLICT', 'already authenticated on this connection')
    this.assertOpenDuringHello()
    const who = await this.hub.auth.authenticate(p.deviceToken, this.ip)
    this.assertOpenDuringHello()
    if (who.kind !== 'token' || who.role !== 'device') throw new ProtocolError('E_FORBIDDEN', 'a device token is required on the device link')
    // Read the PREVIOUS declaration before it is overwritten: `meta.bootId` identifies the device runtime process.
    const prevRow = (await this.hub.db.query<{ node_hello: unknown }>(`SELECT node_hello FROM devices WHERE id=$1`, [who.deviceId])).rows[0]
    this.assertOpenDuringHello()
    const selected = negotiateVersion(p.protocolVersions)
    if (selected === null) throw new ProtocolError('E_UNSUPPORTED_VERSION', 'no common protocol version', { supported: [...SUPPORTED_PROTOCOL_VERSIONS] })
    // A fresh connection's hello is authoritative: a restarted node starts its revision counter over.
    // Presence is emitted by `emitDeviceOnline` after `attach()` + `sendOk`, not here (before attach, the device isn't online yet).
    this.nodeRevision = await this.hub.saveNodeHello(who.deviceId, p.node, { force: true, skipMcpSync: true, emitPresence: false })
    this.assertOpenDuringHello()
    await this.hub.adoptSupersededDevices(who.deviceId, p.node)
    this.assertOpenDuringHello()
    this.deviceId = who.deviceId; this.tokenId = who.tokenId; this.scope = who.scope
    if (this.helloTimer) { clearTimeout(this.helloTimer); this.helloTimer = undefined }
    this.hub.attach(this, who.deviceId, { emitOnline: false })
    // A device that reconnects with a DIFFERENT runtime boot cannot still be running an old in-flight live turn
    // (even if the previous socket had not yet timed out and `wasOnline` was still true!).
    // For older nodes lacking `activeSessions` / `node.sessions.status`, finalize immediately here; for modern nodes,
    // `reconcileDeviceSessionsOnConnect` runs right after `sendOk` so we can distinguish normal completion (recovered
    // from outbox / digest / native transcript) from abnormal crash/restart interruption.
    const prevBoot = (prevRow?.node_hello as { meta?: Record<string, unknown> } | null | undefined)?.meta?.['bootId']
    const nextBoot = (p.node as { meta?: Record<string, unknown> }).meta?.['bootId']
    const bootChanged = prevRow !== undefined && typeof nextBoot === 'string' && prevBoot !== nextBoot
    const pendingOutboxSet = new Set(p.node.pendingOutboxSessions ?? [])
    if (bootChanged && p.node.activeSessions === undefined) {
      const n = await this.hub.finalizeInterruptedSessions(who.deviceId, 'runtime_restarted', { skipSessionIds: pendingOutboxSet })
      if (n > 0) this.log.info({ deviceId: who.deviceId, sessions: n }, 'finalized interrupted turns after device runtime restart')
      this.assertOpenDuringHello()
    }
    const cursors = await this.hub.store.cursorsFor(who.deviceId)
    this.assertOpenDuringHello()
    const hbStartedAt = Date.now()
    this.transportAlive = true
    this.transportMissedProbes = 0
    this.lastRxAt = hbStartedAt
    this.lastAppRxAt = hbStartedAt
    this.lastBeatTickAt = hbStartedAt
    this.heartbeat = setInterval(() => this.beat(), this.hub.cfg.AA_HEARTBEAT_MS)
    this.heartbeat.unref()
    this.pendingConnectReconcile = {
      deviceId: who.deviceId,
      bootChanged,
      activeSessions: p.node.activeSessions,
      pendingOutboxSessions: p.node.pendingOutboxSessions,
    }
    const negotiated = negotiateFeatures(Object.values(FEATURES), p.features)
    this.negotiatedFeatures = new Set(negotiated)
    this.log.info({ deviceId: who.deviceId, node: p.client.name, sessions: cursors.length }, 'device hello')
    return {
      selectedVersion: selected, serverVersion: this.hub.serverVersion, features: negotiated, deviceId: who.deviceId,
      connectionId: this.connectionId, serverTime: Date.now(), heartbeatMs: this.hub.cfg.AA_HEARTBEAT_MS,
      limits: { maxFrameBytes: this.hub.cfg.AA_MAX_FRAME_BYTES, maxBatchEvents: LIMITS.maxBatchEvents }, cursors,
      nodeRevision: this.nodeRevision,
    }
  }

  private beat(): void {
    if (this.closed) return
    const now = Date.now()
    const hb = this.hub.cfg.AA_HEARTBEAT_MS
    const elapsedMs = now - this.lastBeatTickAt
    this.lastBeatTickAt = now
    // Guard against OS sleep / event-loop stall: never charge a peer for probes it could not receive,
    // while preserving banked misses so a dead socket cannot hide behind stalls.
    const stalledTick = elapsedMs < 0 || elapsedMs > hb * 1.5
    if (this.transportAlive) {
      this.transportAlive = false
      this.transportMissedProbes = 0
    } else if (!stalledTick) {
      this.transportMissedProbes += 1
      if (this.transportMissedProbes >= HEARTBEAT_MISSED_PROBE_LIMIT) {
        this.close(CLOSE.heartbeat, 'heartbeat timeout')
        return
      }
    }
    try { this.ws.ping() } catch { /* closing */ }
    if (stalledTick) {
      this.lastAppRxAt = now
      return
    }
    // Layer 2 (application heartbeat): RFC 6455 pong only proves the nearest hop/socket layer.
    // When a link has been protocol-silent for 1.5x heartbeat (30s at default 20s), send one lightweight `node.ping`
    // so a wedged device runtime or proxy answering WS pongs is still detected and recycled.
    const appIntervalMs = Math.round(hb * 1.5)
    if (!this.appProbeInFlight && now - this.lastAppRxAt >= appIntervalMs) {
      this.startAppHeartbeatProbe(now, appIntervalMs)
    }
  }

  private startAppHeartbeatProbe(startedAt: number, timeoutMs: number): void {
    this.appProbeInFlight = true
    void this.call('node.ping', { t: startedAt }, timeoutMs).then(
      () => {
        // Response frame already updated lastAppRxAt in onMessage.
      },
      (err: unknown) => {
        if (this.closed) return
        // Only E_TIMEOUT proves an unresponsive app loop; E_UNSUPPORTED_METHOD or any other protocol reply
        // already passed through onMessage and proved the remote runtime is alive.
        const code = err instanceof ProtocolError ? err.code : undefined
        if (code !== 'E_TIMEOUT') return
        if (this.lastAppRxAt >= startedAt) return
        // If our own process slept/stalled across the timeout window, do not misblame the peer.
        if (Date.now() - startedAt > timeoutMs * 1.75) return
        this.log.warn({ silentAppMs: Date.now() - this.lastAppRxAt, timeoutMs }, 'device app heartbeat timed out')
        this.close(CLOSE.heartbeat, 'app heartbeat timeout')
      },
    ).finally(() => {
      this.appProbeInFlight = false
    })
  }

  // ── idempotency ──────────────────────────────────────────────────────────────────────────────────────────
  private async replay(deviceId: string, key: string, method: string, params: unknown): Promise<{ hit: false } | { hit: true; response: unknown }> {
    const r = await this.hub.db.query<{ method: string; params_hash: string; response: unknown }>(`SELECT method, params_hash, response FROM idempotency_keys WHERE device_id=$1 AND key=$2`, [deviceId, key])
    const row = r.rows[0]
    if (!row) return { hit: false }
    if (row.method !== method || row.params_hash !== hashParams(params)) throw new ProtocolError('E_CONFLICT', 'idempotency key reused with different parameters')
    if (row.response === null) throw new ProtocolError('E_CONFLICT', 'already executed; this method does not retain its response')
    return { hit: true, response: row.response }
  }
  private async remember(deviceId: string, key: string, method: string, params: unknown, result: unknown): Promise<void> {
    const body = SECRET_METHODS.has(method) ? null : JSON.stringify(result ?? {})
    await this.hub.db.query(`INSERT INTO idempotency_keys(device_id, key, method, params_hash, response, created_at) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING`, [deviceId, key, method, hashParams(params), body, Date.now()])
  }

  // ── outbound ─────────────────────────────────────────────────────────────────────────────────────────────
  /** Hub -> device RPC. Params are validated (and defaulted) against the method catalogue before they leave the hub. */
  call<M extends MethodName>(method: M, params: ParamsOf<M>, timeoutMs: number = this.hub.cfg.AA_RPC_TIMEOUT_MS): Promise<ResultOf<M>> {
    const spec = METHODS[method]
    if (spec.direction !== 'hub_to_device') return Promise.reject(new ProtocolError('E_UNSUPPORTED_METHOD', 'not a node method'))
    const v = spec.params.safeParse(params)
    if (!v.success) {
      return Promise.reject(new ProtocolError('E_VALIDATION', 'invalid params for ' + method, {
        method,
        issues: issuesOf(v.error) as unknown as JsonValue,
      }))
    }
    if (this.closed) return Promise.reject(new ProtocolError('E_DEVICE_OFFLINE', 'device is not connected'))
    const id = `h${String(this.seq++)}`
    return new Promise<ResultOf<M>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(spec.sideEffects
          ? new ProtocolError('E_OUTCOME_UNKNOWN', 'device did not answer in time; the call may or may not have taken effect', { method, cause: 'timeout', timeoutMs })
          : new ProtocolError('E_TIMEOUT', 'device did not answer in time', { method, timeoutMs }))
      }, timeoutMs)
      timer.unref()
      this.pending.set(id, {
        method, sideEffects: spec.sideEffects, timer, reject,
        resolve: (raw) => {
          const r = parseResult(method, raw)
          if (r.ok) resolve(r.value as ResultOf<M>)
          else reject(new ProtocolError('E_INTERNAL', 'device returned a malformed result', { method }))
        },
      })
      if (!this.send({ type: 'request', id, method, params: v.data as JsonValue })) {
        clearTimeout(timer); this.pending.delete(id)
        reject(spec.sideEffects ? new ProtocolError('E_DEVICE_OFFLINE', 'send failed before the request left the hub (not executed)') : new ProtocolError('E_DEVICE_OFFLINE', 'send failed'))
      }
    })
  }

  notify(method: 'node.auth.revoked' | 'node.hub.closing' | 'node.session.title_sync', params: JsonValue): void { this.send({ type: 'notification', method, params }) }

  /** false = nothing was written (closed, over buffer cap, or encode failure). */
  private send(frame: Frame): boolean {
    if (this.closed || this.ws.readyState !== 1) return false
    if (this.ws.bufferedAmount > this.hub.cfg.AA_SOCKET_MAX_BUFFER) {
      this.hub.metrics.slowDeviceSockets++
      this.close(CLOSE.slow, 'slow consumer')
      return false
    }
    let text: string
    try { text = encodeFrame(frame, this.hub.cfg.AA_MAX_FRAME_BYTES) } catch (e) { this.log.error({ err: (e as Error).message }, 'encode failed'); return false }
    this.ws.send(text, (err) => { if (err) this.log.debug({ err: err.message }, 'send error') })
    return true
  }
  private sendOk(id: string, result: unknown): void { this.send({ type: 'response', id, ok: true, result: (result ?? {}) as JsonValue }) }
  private sendError(id: string, error: ErrorObject): void { this.send({ type: 'response', id, ok: false, error }) }
}
