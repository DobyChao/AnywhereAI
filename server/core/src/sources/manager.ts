/**
 * Dual-placement source connector manager:
 * - Cloud connectors (`placement='cloud'`): managed 24/7 inside Core with clean AbortController lifecycles.
 * - Local-device connectors (`placement='local_device'`): coordinated over the authenticated Device WebSocket
 *   (`node.source.probe`, `node.source.sync`, `node.source.watch`, `core.source.push`) with automatic catch-up on reconnect.
 * - WeChat ClawBot QR login sessions: credentials never leave the server (one-time opaque claim token for creation).
 */
import { randomBytes } from 'node:crypto'
import {
  ProtocolError,
  type CoreSourcePushParams,
  type CoreSourcePushResult,
  type JsonValue,
  type LocalSourceProvider,
  type LocalSourceWatchSpec,
} from '@anywhereai/protocol'
import type { Hub } from '../hub/hub.ts'
import type { Log } from '../util/logger.ts'
import { SourcesService } from './service.ts'
import { SecretVault } from './secrets.ts'
import {
  OAuthAppConfigStore,
  OAUTH_SPECS,
  buildAuthorizeUrl,
  createOAuthSessionMeta,
  exchangeOAuthCode,
  renderOAuthCallbackHtml,
  type OAuthProviderId,
  type PendingOAuthClaim,
  type PendingOAuthSession,
  type ResolvedOAuthAppConfig,
} from './oauth.ts'
import {
  ClawbotLoginStore,
  getCloudConnector,
  isCloudConnectorProvider,
  safeErrMsg,
  type ConnectorRuntimeCtx,
  type ConnectorTestResult,
} from './connectors/index.ts'
import type { ConnectorState, SourceRow, SourceSubject } from './types.ts'

interface RunnerEntry {
  controller: AbortController
  promise: Promise<void>
  status: NonNullable<ConnectorState['status']>
  message: string | null
  exited: boolean
}

interface PendingClawbotClaim {
  credentials: { botToken: string; baseUrl: string; botId: string; userId: string }
  accountLabel: string
  expiresAt: number
}

interface ActiveSyncEntry {
  controller: AbortController
  promise: Promise<{
    discovered: number
    accepted: number
    duplicates: number
    filtered: number
    subjects: SourceSubject[]
  }>
}

const LOCAL_PROVIDERS = new Set<string>(['wechat_weflow', 'local_file'])

export class SourceConnectorManager {
  readonly service: SourcesService
  readonly oauthApps: OAuthAppConfigStore
  private readonly hub: Hub
  private readonly log: Log
  private readonly fetchFn: typeof fetch
  private readonly autostart: boolean
  private readonly runners = new Map<string, RunnerEntry>()
  private readonly activeSyncs = new Map<string, ActiveSyncEntry>()
  private readonly reconcileGen = new Map<string, number>()
  private readonly secretLocks = new Map<string, Promise<unknown>>()
  private readonly clawbotLogins = new ClawbotLoginStore()
  private readonly clawbotClaims = new Map<string, PendingClawbotClaim>()
  private readonly oauthSessions = new Map<string, PendingOAuthSession>()
  private readonly oauthByState = new Map<string, string>()
  private readonly oauthClaims = new Map<string, PendingOAuthClaim>()
  private unsubscribeOnline?: () => void
  private stopped = false

  constructor(opts: {
    hub: Hub
    log: Log
    vault?: SecretVault
    fetchFn?: typeof fetch
    autostart?: boolean
  }) {
    this.hub = opts.hub
    this.log = opts.log
    this.fetchFn = opts.fetchFn ?? fetch
    this.autostart = opts.autostart ?? opts.hub.cfg.AA_CONNECTORS_AUTOSTART
    const vault =
      opts.vault ??
      SecretVault.fromDataDir(opts.hub.cfg.AA_DATA_DIR, opts.hub.cfg.AA_SOURCE_SECRET_KEY)
    this.oauthApps = new OAuthAppConfigStore(opts.hub.db, opts.hub.cfg, vault)

    this.service = new SourcesService(opts.hub.db, {
      vault,
      viewCtx: {
        isDeviceOnline: (deviceId) => this.hub.isOnline(deviceId),
        runtimeStatus: (sourceId) => {
          const r = this.runners.get(sourceId)
          return r ? { status: r.status, message: r.message } : undefined
        },
      },
    })
  }

  async start(): Promise<void> {
    this.stopped = false
    this.unsubscribeOnline = this.hub.onOnlineChange((deviceId, online) => {
      if (online) {
        void this.pushDeviceWatches(deviceId, { skipIfEmpty: true }).catch((err) => {
          this.log.warn({ deviceId, err: safeErrMsg(err) }, 'failed to push local source watches on device online')
        })
      }
    })

    if (this.autostart) {
      const cloudRows = await this.service.listActiveCloud()
      for (const row of cloudRows) {
        this.startCloudRunner(row)
      }
      // Push watches to any devices already online at startup.
      for (const devId of this.hub.onlineDevices) {
        void this.pushDeviceWatches(devId, { skipIfEmpty: true }).catch(() => {})
      }
    }
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.unsubscribeOnline?.()
    this.unsubscribeOnline = undefined
    const tasks: Promise<unknown>[] = []
    for (const [id, entry] of this.runners) {
      entry.controller.abort()
      tasks.push(entry.promise.catch(() => {}))
      this.runners.delete(id)
    }
    for (const [id, sync] of this.activeSyncs) {
      sync.controller.abort()
      tasks.push(sync.promise.catch(() => {}))
      this.activeSyncs.delete(id)
    }
    if (tasks.length > 0) {
      await Promise.race([
        Promise.allSettled(tasks),
        new Promise<void>((resolve) => setTimeout(resolve, 3_000).unref?.()),
      ])
    }
  }

  /** Serialize concurrent OAuth token refreshes for a single source so single-use refresh tokens are never double-spent. */
  private async withSecretLock<T>(sourceId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.secretLocks.get(sourceId) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const tail = prev.catch(() => {}).then(() => gate)
    this.secretLocks.set(sourceId, tail)
    await prev.catch(() => {})
    try {
      return await fn()
    } finally {
      release()
      if (this.secretLocks.get(sourceId) === tail) {
        this.secretLocks.delete(sourceId)
      }
    }
  }

  // ── Cloud connector runner lifecycle ────────────────────────────────────────────────────────────
  private buildCtx(row: SourceRow, signal: AbortSignal): ConnectorRuntimeCtx {
    const secret = this.service.decryptSecret(row)
    const syncSecretFromRow = (fresh: SourceRow): Record<string, unknown> => {
      const freshSecret = this.service.decryptSecret(fresh)
      for (const k of Object.keys(secret)) delete secret[k]
      Object.assign(secret, freshSecret)
      return secret
    }
    let latestState: ConnectorState =
      row.connector_state && typeof row.connector_state === 'object' ? { ...row.connector_state } : {}
    return {
      sourceId: row.id,
      kind: row.kind,
      provider: row.provider ?? '',
      config: row.connector_config && typeof row.connector_config === 'object' ? { ...row.connector_config } : {},
      secret,
      monitoring: row.monitoring,
      get state() {
        return latestState
      },
      signal,
      fetchFn: this.fetchFn,
      ingest: async (events) => {
        if (!events.length) return { accepted: 0, duplicates: 0, filtered: 0 }
        // Chunk by 500 per EventBatch limit; managed connectors update edited/renamed events in-place instead of failing on E_CONFLICT.
        let accepted = 0
        let duplicates = 0
        let filtered = 0
        for (let i = 0; i < events.length; i += 500) {
          const r = await this.service.ingest(row.id, { events: events.slice(i, i + 500) }, { onConflict: 'update' })
          accepted += r.accepted
          duplicates += r.duplicates
          filtered += r.filtered
        }
        return { accepted, duplicates, filtered }
      },
      publishCatalog: async (subjects) => {
        if (!subjects.length) return
        // Deduplicate subject ids before publishing
        const unique = [...new Map(subjects.map((s) => [s.id, s])).values()]
        await this.service.publishCatalog(row.id, { subjects: unique })
      },
      heartbeat: async (status, errorCode, message) => {
        try {
          await this.service.heartbeat(row.id, {
            status,
            ...(errorCode ? { errorCode } : {}),
          })
          if (message !== undefined) {
            latestState = await this.service.updateConnectorState(row.id, { message })
          }
        } catch {
          // Source may have been paused or deleted concurrently.
        }
      },
      saveState: async (patch) => {
        latestState = await this.service.updateConnectorState(row.id, patch)
        return latestState
      },
      updateSecret: async (patch) => {
        Object.assign(secret, patch)
        try {
          await this.service.patch(row.id, { connectorSecret: patch })
        } catch {
          /* source deleted concurrently */
        }
      },
      reloadSecret: async () => {
        const fresh = await this.service.getRow(row.id)
        return syncSecretFromRow(fresh)
      },
      withSecretLock: <T>(fn: () => Promise<T>) => this.withSecretLock(row.id, fn),
      setStatus: async (status, message = null) => {
        const entry = this.runners.get(row.id)
        if (entry) {
          entry.status = status
          entry.message = message
        }
        try {
          latestState = await this.service.updateConnectorState(row.id, { status, message })
        } catch { /* source deleted */ }
      },
      reload: async () => {
        const fresh = await this.service.getRow(row.id)
        syncSecretFromRow(fresh)
        latestState =
          fresh.connector_state && typeof fresh.connector_state === 'object' ? { ...fresh.connector_state } : {}
        return {
          monitoring: fresh.monitoring,
          config: fresh.connector_config && typeof fresh.connector_config === 'object' ? fresh.connector_config : {},
          state: latestState,
          paused: fresh.paused,
        }
      },
      log: {
        info: (obj, msg) => this.log.info(obj, msg),
        warn: (obj, msg) => this.log.warn(obj, msg),
        error: (obj, msg) => this.log.error(obj, msg),
      },
    }
  }

  private async stopCloudRunner(sourceId: string): Promise<void> {
    const activeSync = this.activeSyncs.get(sourceId)
    if (activeSync) {
      activeSync.controller.abort()
      this.activeSyncs.delete(sourceId)
    }
    const prev = this.runners.get(sourceId)
    if (!prev) return
    prev.controller.abort()
    this.runners.delete(sourceId)
    await Promise.race([
      prev.promise.catch(() => {}),
      new Promise<void>((resolve) => setTimeout(resolve, 2_000).unref?.()),
    ])
  }

  private startCloudRunner(row: SourceRow, initialStatus: NonNullable<ConnectorState['status']> = 'connecting'): void {
    if (this.stopped) return
    const provider = row.provider ?? ''
    const connector = getCloudConnector(provider)
    if (!connector) return
    const prev = this.runners.get(row.id)
    if (prev) {
      prev.controller.abort()
      this.runners.delete(row.id)
    }
    const controller = new AbortController()
    const ctx = this.buildCtx(row, controller.signal)
    const entry: RunnerEntry = {
      controller,
      status: initialStatus,
      message: null,
      promise: Promise.resolve(),
      exited: false,
    }
    this.runners.set(row.id, entry)
    entry.promise = connector
      .run(ctx)
      .catch((err) => {
        if (!controller.signal.aborted) {
          const msg = safeErrMsg(err)
          entry.status = 'error'
          entry.message = msg
          this.log.error({ sourceId: row.id, provider, err: msg }, 'cloud connector crashed')
          void this.service.updateConnectorState(row.id, { status: 'error', message: msg }, { errorCode: 'E_CONNECTOR_UNAVAILABLE' }).catch(() => {})
        }
      })
      .finally(() => {
        entry.exited = true
        if (this.runners.get(row.id) === entry) {
          // Keep terminal auth_required/error status visible until user acts; only clear if aborted cleanly.
          if (controller.signal.aborted) this.runners.delete(row.id)
        }
      })
  }

  /** Reconcile runtime connector or local device watch after a create/patch/delete mutation. */
  async reconcile(sourceId: string, previousDeviceId?: string | null): Promise<void> {
    const gen = (this.reconcileGen.get(sourceId) ?? 0) + 1
    this.reconcileGen.set(sourceId, gen)
    await this.stopCloudRunner(sourceId)
    if (this.reconcileGen.get(sourceId) !== gen) return

    let row: SourceRow | null = null
    try {
      row = await this.service.getRow(sourceId)
    } catch {
      row = null
    }
    if (this.reconcileGen.get(sourceId) !== gen) return

    if (row && !row.paused && row.placement === 'cloud' && this.autostart && !this.stopped) {
      this.startCloudRunner(row)
    }

    const devicesToSync = new Set<string>()
    if (previousDeviceId) devicesToSync.add(previousDeviceId)
    if (row?.placement === 'local_device' && row.device_id) devicesToSync.add(row.device_id)
    for (const devId of devicesToSync) {
      if (this.hub.isOnline(devId)) {
        await this.pushDeviceWatches(devId).catch((err) => {
          this.log.warn({ deviceId: devId, err: safeErrMsg(err) }, 'pushDeviceWatches failed')
        })
      }
    }
  }

  // ── WeChat ClawBot QR interactive login (credentials stay server-side) ──────────────────────────
  async startClawbotQr(baseUrl?: string) {
    const s = await this.clawbotLogins.start(baseUrl, this.fetchFn)
    return {
      loginId: s.loginId,
      qrcodeImgContent: s.qrcodeImgContent,
      expiresAt: s.expiresAt,
    }
  }

  async pollClawbotQr(loginId: string, attachSourceId?: string) {
    this.gcClaims()
    const res = await this.clawbotLogins.poll(loginId, this.fetchFn)
    if (res.status !== 'confirmed' || !res.credentials) {
      return { loginId: res.loginId, status: res.status }
    }
    const creds = res.credentials
    // The openid / bot id are opaque to the user: show the channel name, not the identifier.
    const accountLabel = '微信 ClawBot'

    if (attachSourceId) {
      // Re-authenticate an existing WeChat ClawBot source without exposing token to the browser.
      await this.service.patch(attachSourceId, {
        connectorConfig: {
          baseUrl: creds.baseUrl,
          botId: creds.botId,
          userId: creds.userId,
          accountLabel,
        },
        connectorSecret: {
          botToken: creds.botToken,
          baseUrl: creds.baseUrl,
          botId: creds.botId,
          userId: creds.userId,
        },
      })
      await this.service.updateConnectorState(
        attachSourceId,
        { status: 'connecting', message: null, accountLabel, getUpdatesBuf: null },
        { errorCode: null },
      )
      await this.reconcile(attachSourceId)
      return {
        loginId: res.loginId,
        status: 'confirmed' as const,
        reconnected: true,
        accountLabel,
        suggestedTarget: res.suggestedTarget,
      }
    }

    const claimToken = 'cbclaim_' + randomBytes(18).toString('base64url')
    this.clawbotClaims.set(claimToken, {
      credentials: creds,
      accountLabel,
      expiresAt: Date.now() + 5 * 60_000,
    })
    return {
      loginId: res.loginId,
      status: 'confirmed' as const,
      claimToken,
      accountLabel,
      suggestedTarget: res.suggestedTarget,
    }
  }

  private gcClaims(now = Date.now()): void {
    for (const [k, v] of this.clawbotClaims) {
      if (v.expiresAt <= now) this.clawbotClaims.delete(k)
    }
    for (const [k, v] of this.oauthClaims) {
      if (v.expiresAt <= now) this.oauthClaims.delete(k)
    }
    for (const [k, v] of this.oauthSessions) {
      if (v.expiresAt <= now) {
        this.oauthSessions.delete(k)
        this.oauthByState.delete(v.state)
      }
    }
  }

  private async resolveOAuthApp(
    provider: OAuthProviderId,
    sourceId?: string,
  ): Promise<ResolvedOAuthAppConfig | null> {
    const globalApp = await this.oauthApps.resolve(provider)
    if (globalApp) return globalApp
    if (!sourceId) return null
    try {
      const existing = await this.service.getRow(sourceId)
      const sec = this.service.decryptSecret(existing)
      const clientId = typeof sec.oauthClientId === 'string' ? sec.oauthClientId.trim() : ''
      const clientSecret = typeof sec.oauthClientSecret === 'string' ? sec.oauthClientSecret.trim() : ''
      const botToken = typeof sec.botToken === 'string' ? sec.botToken.trim() : undefined
      if (!clientId || !clientSecret) return null
      if (OAUTH_SPECS[provider].needsBotToken && !botToken) return null
      const cfg = (existing.connector_config && typeof existing.connector_config === 'object')
        ? existing.connector_config as Record<string, unknown>
        : {}
      const extraConfig: Record<string, unknown> = {}
      for (const k of ['authorizeUrl', 'tokenUrl', 'userinfoUrl', 'apiBase'] as const) {
        if (typeof cfg[k] === 'string' && cfg[k].trim()) extraConfig[k] = cfg[k].trim()
      }
      return {
        provider,
        clientId,
        clientSecret,
        ...(botToken ? { botToken } : {}),
        extraConfig,
        source: 'db',
      }
    } catch {
      return null
    }
  }

  // ── Unified OAuth2 popup authorization flow (Gmail, Outlook, Slack, Feishu/Lark, Discord) ──────
  async startOAuth(
    provider: OAuthProviderId,
    opts: { origin: string; sourceId?: string; scopes?: 'im' | 'calendar' | 'all' | undefined },
  ): Promise<{ sessionId: string; authorizeUrl: string; expiresAt: number }> {
    this.gcClaims()
    const app = await this.resolveOAuthApp(provider, opts.sourceId)
    if (!app) {
      throw new ProtocolError(
        'E_CONNECTOR_CONFIG',
        `OAuth app for ${provider} is not configured on this hub yet`,
      )
    }
    const redirectUri = this.oauthApps.redirectUri(provider, opts.origin)
    const { session, codeChallenge } = createOAuthSessionMeta({
      provider,
      redirectUri,
      sourceId: opts.sourceId,
    })
    this.oauthSessions.set(session.sessionId, session)
    this.oauthByState.set(session.state, session.sessionId)
    const authorizeUrl = buildAuthorizeUrl({
      provider,
      app,
      redirectUri,
      state: session.state,
      codeChallenge,
      scopes: opts.scopes,
    })
    return {
      sessionId: session.sessionId,
      authorizeUrl,
      expiresAt: session.expiresAt,
    }
  }

  async handleOAuthCallback(
    provider: OAuthProviderId,
    query: { code?: string; state?: string; error?: string; error_description?: string; guild_id?: string },
  ): Promise<{ status: number; html: string }> {
    this.gcClaims()
    const state = query.state || ''
    const sessionId = this.oauthByState.get(state)
    const session = sessionId ? this.oauthSessions.get(sessionId) : undefined
    if (!session || session.provider !== provider) {
      return {
        status: 400,
        html: renderOAuthCallbackHtml({
          ok: false,
          sessionId: '',
          provider,
          errorMessage: 'OAuth state is invalid or expired',
        }),
      }
    }
    // Single-use state: consume immediately so replay is impossible.
    this.oauthByState.delete(state)

    if (query.error) {
      const msg = query.error_description || query.error
      session.status = 'error'
      session.errorCode = 'E_CONNECTOR_AUTH'
      session.errorMessage = safeErrMsg(msg)
      return {
        status: 200,
        html: renderOAuthCallbackHtml({
          ok: false,
          sessionId: session.sessionId,
          provider,
          errorMessage: msg,
        }),
      }
    }

    if (!query.code) {
      session.status = 'error'
      session.errorCode = 'E_CONNECTOR_AUTH'
      session.errorMessage = 'Missing authorization code'
      return {
        status: 400,
        html: renderOAuthCallbackHtml({
          ok: false,
          sessionId: session.sessionId,
          provider,
          errorMessage: 'Missing authorization code',
        }),
      }
    }

    const app = await this.resolveOAuthApp(provider, session.sourceId)
    if (!app) {
      session.status = 'error'
      session.errorCode = 'E_CONNECTOR_CONFIG'
      session.errorMessage = `OAuth app for ${provider} is no longer configured`
      return {
        status: 500,
        html: renderOAuthCallbackHtml({
          ok: false,
          sessionId: session.sessionId,
          provider,
          errorMessage: session.errorMessage,
        }),
      }
    }

    try {
      const exchanged = await exchangeOAuthCode({
        provider,
        app,
        code: query.code,
        redirectUri: session.redirectUri,
        codeVerifier: session.codeVerifier,
        guildId: query.guild_id,
        fetchFn: this.fetchFn,
      })
      const spec = OAUTH_SPECS[provider]
      const connector = getCloudConnector(spec.sourceProvider)
      let discoveredSubjects: SourceSubject[] = []
      let accountLabel = exchanged.accountLabel
      if (connector) {
        const tested = await connector.test(
          { ...exchanged.config, ...(accountLabel ? { accountLabel } : {}) },
          exchanged.secret,
          this.fetchFn,
        )
        if (tested.ok) {
          discoveredSubjects = tested.subjects
          if (tested.accountLabel && tested.accountLabel !== 'Feishu User OAuth') {
            accountLabel = tested.accountLabel
          }
        }
      }
      if (provider === 'google' && discoveredSubjects.length === 0) {
        discoveredSubjects = [{ id: 'gmail:label:INBOX', kind: 'mailbox', label: 'INBOX' }]
      }

      if (session.sourceId) {
        // Re-authenticate an existing source directly without sending raw tokens to the browser.
        const existing = await this.service.getRow(session.sourceId)
        await this.service.patch(session.sourceId, {
          connectorConfig: {
            ...(existing.connector_config ?? {}),
            ...exchanged.config,
            accountLabel,
          },
          connectorSecret: exchanged.secret,
        })
        if (discoveredSubjects.length > 0 && !existing.paused) {
          await this.service.publishCatalog(session.sourceId, { subjects: discoveredSubjects }).catch(() => {})
        }
        await this.service.updateConnectorState(
          session.sourceId,
          { status: existing.paused ? 'paused' : 'connecting', message: null, accountLabel },
          { errorCode: null },
        )
        await this.reconcile(session.sourceId)
        session.status = 'completed'
        session.reconnected = true
        session.accountLabel = accountLabel
        session.subjects = discoveredSubjects
      } else {
        const claimToken = 'oaclaim_' + randomBytes(18).toString('base64url')
        this.oauthClaims.set(claimToken, {
          provider,
          sourceProvider: spec.sourceProvider,
          config: { ...exchanged.config, accountLabel },
          secret: exchanged.secret,
          accountLabel,
          expiresAt: Date.now() + 10 * 60_000,
        })
        session.status = 'completed'
        session.claimToken = claimToken
        session.accountLabel = accountLabel
        session.subjects = discoveredSubjects
        session.suggestedConfig = { ...exchanged.config, accountLabel }
      }

      return {
        status: 200,
        html: renderOAuthCallbackHtml({
          ok: true,
          sessionId: session.sessionId,
          provider,
          accountLabel,
        }),
      }
    } catch (err) {
      const msg = safeErrMsg(err)
      session.status = 'error'
      session.errorCode = err instanceof ProtocolError ? err.code : 'E_CONNECTOR_AUTH'
      session.errorMessage = msg
      return {
        status: 200,
        html: renderOAuthCallbackHtml({
          ok: false,
          sessionId: session.sessionId,
          provider,
          errorMessage: msg,
        }),
      }
    }
  }

  pollOAuthSession(sessionId: string) {
    this.gcClaims()
    const s = this.oauthSessions.get(sessionId)
    if (!s) {
      return { sessionId, status: 'expired' as const }
    }
    return {
      sessionId: s.sessionId,
      provider: s.provider,
      status: s.status,
      ...(s.claimToken ? { claimToken: s.claimToken } : {}),
      ...(s.reconnected ? { reconnected: true } : {}),
      ...(s.accountLabel ? { accountLabel: s.accountLabel } : {}),
      ...(s.subjects ? { subjects: s.subjects } : {}),
      ...(s.suggestedConfig ? { suggestedConfig: s.suggestedConfig } : {}),
      ...(s.errorCode ? { errorCode: s.errorCode } : {}),
      ...(s.errorMessage ? { errorMessage: s.errorMessage } : {}),
    }
  }

  redeemOAuthClaim(claimToken: string): {
    provider: OAuthProviderId
    config: Record<string, unknown>
    secret: Record<string, unknown>
  } {
    this.gcClaims()
    const claim = this.oauthClaims.get(claimToken)
    if (!claim) {
      throw new ProtocolError('E_CONNECTOR_AUTH', 'OAuth login session expired; please sign in again')
    }
    this.oauthClaims.delete(claimToken)
    return {
      provider: claim.provider,
      config: { ...claim.config },
      secret: { ...claim.secret },
    }
  }

  /** Replace opaque `clawbotClaimToken` or `oauthClaimToken` in `connectorSecret` with server-held credentials. */
  resolveCreateOrPatchPayload(raw: unknown): unknown {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw
    const body = { ...(raw as Record<string, unknown>) }
    const sec = body.connectorSecret
    if (sec && typeof sec === 'object' && !Array.isArray(sec)) {
      const sObj = sec as Record<string, unknown>
      if (typeof sObj.clawbotClaimToken === 'string') {
        this.gcClaims()
        const claim = this.clawbotClaims.get(sObj.clawbotClaimToken)
        if (!claim) {
          throw new ProtocolError('E_CONNECTOR_AUTH', 'ClawBot login claim expired; scan the QR code again')
        }
        this.clawbotClaims.delete(sObj.clawbotClaimToken)
        body.connectorSecret = {
          botToken: claim.credentials.botToken,
          baseUrl: claim.credentials.baseUrl,
          botId: claim.credentials.botId,
          userId: claim.credentials.userId,
        }
        const cfg = body.connectorConfig && typeof body.connectorConfig === 'object'
          ? { ...(body.connectorConfig as Record<string, unknown>) }
          : {}
        cfg.baseUrl = claim.credentials.baseUrl
        cfg.botId = claim.credentials.botId
        cfg.userId = claim.credentials.userId
        cfg.accountLabel = claim.accountLabel
        body.connectorConfig = cfg
      } else if (typeof sObj.oauthClaimToken === 'string') {
        this.gcClaims()
        const claim = this.oauthClaims.get(sObj.oauthClaimToken)
        if (!claim) {
          throw new ProtocolError('E_CONNECTOR_AUTH', 'OAuth login session expired; please sign in again')
        }
        this.oauthClaims.delete(sObj.oauthClaimToken)
        body.connectorSecret = { ...claim.secret }
        const cfg = body.connectorConfig && typeof body.connectorConfig === 'object'
          ? { ...(body.connectorConfig as Record<string, unknown>) }
          : {}
        body.connectorConfig = { ...cfg, ...claim.config }
      }
    }
    return body
  }

  // ── On-demand test, discovery & sync (cloud + local_device) ─────────────────────────────────────
  async testConnection(input: {
    provider: string
    deviceId?: string
    config: Record<string, unknown>
    secret?: Record<string, unknown>
  }): Promise<ConnectorTestResult> {
    if (LOCAL_PROVIDERS.has(input.provider)) {
      if (!input.deviceId) {
        return {
          ok: false,
          subjects: [],
          errorCode: 'E_CONNECTOR_CONFIG',
          detail: 'Select an online desktop device to probe this local source.',
        }
      }
      if (!this.hub.isOnline(input.deviceId)) {
        return {
          ok: false,
          subjects: [],
          errorCode: 'E_DEVICE_OFFLINE',
          detail: 'The selected device is currently offline.',
        }
      }
      const probe = await this.hub.callDevice(input.deviceId, 'node.source.probe', {
        provider: input.provider as LocalSourceProvider,
        config: (input.config ?? {}) as Record<string, JsonValue>,
        ...(input.secret ? { secret: input.secret as Record<string, JsonValue> } : {}),
      })
      return {
        ok: probe.reachable,
        accountLabel: probe.accountLabel ?? probe.version,
        subjects: probe.subjects as SourceSubject[],
        ...(probe.errorCode ? { errorCode: probe.errorCode } : {}),
        ...(probe.detail ? { detail: probe.detail } : {}),
      }
    }

    const connector = getCloudConnector(input.provider)
    if (!connector) {
      return {
        ok: false,
        subjects: [],
        errorCode: 'E_CONNECTOR_CONFIG',
        detail: `Provider ${input.provider} does not support direct test`,
      }
    }
    return connector.test(input.config ?? {}, input.secret ?? {}, this.fetchFn)
  }

  /** Test an existing saved source using its stored encrypted secret (merged with any unsaved overrides). */
  async testSavedSource(
    sourceId: string,
    overrides?: {
      deviceId?: string
      config?: Record<string, unknown>
      secret?: Record<string, unknown>
    },
  ): Promise<ConnectorTestResult> {
    const row = await this.service.getRow(sourceId)
    const provider = row.provider
    if (!provider) {
      return {
        ok: false,
        subjects: [],
        errorCode: 'E_CONNECTOR_CONFIG',
        detail: 'This source does not use a testable connector.',
      }
    }
    const storedConfig = (row.connector_config && typeof row.connector_config === 'object')
      ? row.connector_config as Record<string, unknown>
      : {}
    const storedSecret = this.service.decryptSecret(row)
    const overrideSecret: Record<string, unknown> = {}
    if (overrides?.secret) {
      for (const [k, v] of Object.entries(overrides.secret)) {
        if (v === undefined || v === null) continue
        if (typeof v === 'string' && v.trim() === '') continue
        overrideSecret[k] = v
      }
    }
    const mergedConfig = overrides?.config ? { ...storedConfig, ...overrides.config } : storedConfig
    const deviceId = overrides?.deviceId ?? row.device_id ?? undefined
    if (!LOCAL_PROVIDERS.has(provider) && Object.keys(overrideSecret).length === 0) {
      const connector = getCloudConnector(provider)
      if (!connector) {
        return {
          ok: false,
          subjects: [],
          errorCode: 'E_CONNECTOR_CONFIG',
          detail: `Provider ${provider} does not support direct test`,
        }
      }
      // Serialize with any concurrent sync and persist rotated OAuth refresh tokens so testing never burns a single-use token.
      return this.withSecretLock(sourceId, async () => {
        const freshRow = await this.service.getRow(sourceId)
        const freshSecret = this.service.decryptSecret(freshRow)
        const onRefresh = async (patch: Record<string, unknown>) => {
          try {
            await this.service.patch(sourceId, { connectorSecret: patch })
          } catch {
            /* source deleted concurrently */
          }
        }
        return connector.test(mergedConfig, freshSecret, this.fetchFn, onRefresh)
      })
    }
    const mergedSecret = { ...storedSecret, ...overrideSecret }
    return this.testConnection({
      provider,
      ...(deviceId ? { deviceId } : {}),
      config: mergedConfig,
      secret: mergedSecret,
    })
  }

  async syncNow(sourceId: string): Promise<{
    discovered: number
    accepted: number
    duplicates: number
    filtered: number
    subjects: SourceSubject[]
  }> {
    // Single-flight overlap guard: coalesce concurrent syncNow calls for the same source.
    const existing = this.activeSyncs.get(sourceId)
    if (existing) return existing.promise

    const controller = new AbortController()
    const run = this.executeSyncNow(sourceId, controller.signal).finally(() => {
      if (this.activeSyncs.get(sourceId)?.controller === controller) {
        this.activeSyncs.delete(sourceId)
      }
    })
    this.activeSyncs.set(sourceId, { controller, promise: run })
    return run
  }

  private async executeSyncNow(sourceId: string, signal: AbortSignal): Promise<{
    discovered: number
    accepted: number
    duplicates: number
    filtered: number
    subjects: SourceSubject[]
  }> {
    const row = await this.service.getRow(sourceId)
    if (row.paused) throw new ProtocolError('E_FORBIDDEN', 'source is paused')

    if (row.placement === 'local_device') {
      if (!row.device_id) throw new ProtocolError('E_CONNECTOR_CONFIG', 'No device bound to this local source')
      if (!this.hub.isOnline(row.device_id)) {
        throw new ProtocolError('E_DEVICE_OFFLINE', 'Bound device is offline; sync will resume automatically when online')
      }
      const secret = this.service.decryptSecret(row)
      const state = row.connector_state ?? {}
      const res = await this.hub.callDevice(row.device_id, 'node.source.sync', {
        sourceId: row.id,
        provider: (row.provider === 'local_file' ? 'local_file' : 'wechat_weflow') as LocalSourceProvider,
        config: (row.connector_config ?? {}) as Record<string, JsonValue>,
        ...(Object.keys(secret).length > 0 ? { secret: secret as Record<string, JsonValue> } : {}),
        monitoring: row.monitoring,
        ...(state.cursors ? { cursors: state.cursors } : {}),
        maxPerTarget: 100,
      }, 45_000)

      let discovered = 0
      if (res.subjects.length > 0) {
        const pub = await this.service.publishCatalog(row.id, { subjects: res.subjects })
        discovered = pub.discovered
      }
      let accepted = 0
      let duplicates = 0
      let filtered = 0
      if (res.events.length > 0) {
        const ing = await this.service.ingest(row.id, { events: res.events }, { onConflict: 'update' })
        accepted = ing.accepted
        duplicates = ing.duplicates
        filtered = ing.filtered
      }
      await this.service.updateConnectorState(
        row.id,
        {
          ...(Object.keys(res.cursors).length > 0 ? { cursors: res.cursors } : {}),
          lastSyncAt: Date.now(),
          status: res.errorCode ? 'error' : 'connected',
          message: res.errorCode ?? null,
        },
        { touchHeartbeat: true, errorCode: res.errorCode ?? null },
      )
      return { discovered, accepted, duplicates, filtered, subjects: res.subjects as SourceSubject[] }
    }

    const connector = getCloudConnector(row.provider ?? '')
    if (!connector) {
      throw new ProtocolError('E_CONNECTOR_CONFIG', 'This source does not have an active cloud connector')
    }
    const ctx = this.buildCtx(row, signal)
    let res: Awaited<ReturnType<typeof connector.syncOnce>>
    try {
      res = await connector.syncOnce(ctx)
    } catch (err) {
      if (signal.aborted || this.stopped) {
        throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', 'sync cancelled')
      }
      if (err instanceof ProtocolError && err.code === 'E_CONNECTOR_AUTH') {
        const live = this.runners.get(row.id)
        if (live) {
          live.status = 'auth_required'
          live.message = err.message
        }
        await this.service.updateConnectorState(
          row.id,
          { status: 'auth_required', message: err.message },
          { errorCode: 'E_CONNECTOR_AUTH' },
        )
      }
      throw err
    }
    if (signal.aborted || this.stopped) {
      throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', 'sync cancelled')
    }
    let discovered = 0
    if (res.subjects.length > 0) {
      const pub = await this.service.publishCatalog(row.id, { subjects: res.subjects })
      discovered = pub.discovered
    }
    let accepted = 0
    let duplicates = 0
    let filtered = 0
    if (res.events.length > 0) {
      const ing = await ctx.ingest(res.events)
      accepted = ing.accepted
      duplicates = ing.duplicates
      filtered = ing.filtered
    }
    if (signal.aborted || this.stopped) {
      return { discovered, accepted, duplicates, filtered, subjects: res.subjects }
    }
    const live = this.runners.get(row.id)
    if (live) {
      live.status = 'connected'
      live.message = null
    }
    await this.service.updateConnectorState(
      row.id,
      {
        ...(res.statePatch ?? {}),
        lastSyncAt: Date.now(),
        status: 'connected',
        message: null,
      },
      { touchHeartbeat: true, errorCode: null },
    )
    if (this.autostart && !this.stopped) {
      const liveNow = this.runners.get(row.id)
      if (!liveNow || liveNow.exited) {
        const latestRow = await this.service.getRow(row.id).catch(() => null)
        if (latestRow && !latestRow.paused && latestRow.placement === 'cloud') {
          this.startCloudRunner(latestRow, 'connected')
        }
      }
    }
    return { discovered, accepted, duplicates, filtered, subjects: res.subjects }
  }

  // ── Device-bound local source coordination ──────────────────────────────────────────────────────
  async pushDeviceWatches(deviceId: string, opts?: { skipIfEmpty?: boolean }): Promise<number> {
    if (!this.hub.isOnline(deviceId)) return 0
    const rows = await this.service.listByDevice(deviceId)
    if (opts?.skipIfEmpty && rows.length === 0) return 0
    const specs: LocalSourceWatchSpec[] = rows.map((row) => {
      const secret = this.service.decryptSecret(row)
      const state = row.connector_state ?? {}
      return {
        sourceId: row.id,
        provider: (row.provider === 'local_file' ? 'local_file' : 'wechat_weflow') as LocalSourceProvider,
        config: (row.connector_config ?? {}) as Record<string, JsonValue>,
        ...(Object.keys(secret).length > 0 ? { secret: secret as Record<string, JsonValue> } : {}),
        monitoring: row.monitoring,
        ...(state.cursors ? { cursors: state.cursors } : {}),
        paused: row.paused,
      }
    })
    const res = await this.hub.callDevice(deviceId, 'node.source.watch', { sources: specs })
    return res.watching
  }

  /** Handle `core.source.push` sent by an authenticated DeviceNode over WSS. */
  async handleDevicePush(deviceId: string, params: CoreSourcePushParams): Promise<CoreSourcePushResult> {
    const row = await this.service.getRow(params.sourceId)
    if (row.placement !== 'local_device' || row.device_id !== deviceId) {
      throw new ProtocolError('E_FORBIDDEN', 'device is not bound to this source')
    }
    if (row.paused) {
      return { accepted: 0, duplicates: 0, filtered: 0, discovered: 0 }
    }

    let discovered = 0
    if (params.subjects && params.subjects.length > 0) {
      const unique = [...new Map(params.subjects.map((s) => [s.id, s])).values()]
      const pub = await this.service.publishCatalog(row.id, { subjects: unique })
      discovered = pub.discovered
    }

    let accepted = 0
    let duplicates = 0
    let filtered = 0
    if (params.events && params.events.length > 0) {
      const ing = await this.service.ingest(row.id, { events: params.events }, { onConflict: 'update' })
      accepted = ing.accepted
      duplicates = ing.duplicates
      filtered = ing.filtered
    }

    const hb = params.heartbeat
    if (hb) {
      await this.service.updateConnectorState(
        row.id,
        {
          ...(params.cursors ? { cursors: params.cursors } : {}),
          lastSyncAt: Date.now(),
          status: hb.status === 'error' ? 'error' : 'connected',
          message: hb.status === 'error' ? (hb.errorCode ?? 'E_CONNECTOR_UNAVAILABLE') : null,
        },
        {
          touchHeartbeat: true,
          errorCode: hb.status === 'error' ? (hb.errorCode ?? 'E_CONNECTOR_UNAVAILABLE') : null,
        },
      )
    } else if (params.cursors || accepted > 0) {
      await this.service.updateConnectorState(
        row.id,
        {
          ...(params.cursors ? { cursors: params.cursors } : {}),
          lastSyncAt: Date.now(),
          status: 'connected',
          message: null,
        },
        { touchHeartbeat: true, errorCode: null },
      )
    }

    return { accepted, duplicates, filtered, discovered }
  }
}

export { isCloudConnectorProvider }
