/** Shared wiring for `main.ts` (production) and `dev.ts`: migrations, admin/setup, hub, HTTP server, maintenance timers, and one `stop()` that undoes all of it. Own work. */
import type { FastifyInstance } from 'fastify'
import { PROTOCOL_VERSION } from '@anywhereai/protocol'
import type { Config } from './config.ts'
import type { Log } from './util/logger.ts'
import { Db, runMigrations } from './db/pool.ts'
import { AuthService } from './auth/service.ts'
import { SessionStore } from './store/sessions.ts'
import { Fanout } from './hub/fanout.ts'
import { Hub } from './hub/hub.ts'
import { SseReplayStore } from './hub/sse-replay.ts'
import { buildServer } from './http/server.ts'
import { Maintenance } from './maint/timers.ts'
import { loadDefaultTokenizer, type Tokenizer } from './docs/tokenize.ts'
import { DocEmbedder, embeddingClientFromConfig, type EmbeddingClient } from './docs/embeddings.ts'
import { ChiefService } from './chief/service.ts'
import { MarkdownVault } from './docs/vault.ts'
import { DocAssetStore } from './docs/assets.ts'
import { MemoryAtlasMaintainer } from './docs/memory.ts'
import type { Summarizer } from './digest/summarize.ts'
import { ExtractionWorker, llmFromConfig } from './extract/worker.ts'
import { timelineSink } from './docs/timeline.ts'
import { Reminders } from './reminders/service.ts'
import { DailyDigest } from './digest/daily.ts'
import { NightlyMemoryDistiller } from './digest/memory-distill.ts'
import { ProactiveScheduler } from './chief/proactive.ts'
import { WatchersService, type SafeFetchImpl } from './chief/watchers.ts'
import { Notifications } from './notifications/service.ts'
import { SourceConnectorManager } from './sources/manager.ts'
import { SecretVault } from './sources/secrets.ts'
import { PeriodicReportRunner } from './reports/runner.ts'
import { PushService } from './push/service.ts'
import { AttachmentStore } from './attachments/store.ts'
import { CalendarSyncService } from './calendar-sync/service.ts'
import { AnalyticsService } from './analytics/service.ts'
import { McpRegistryService } from './mcp/store.ts'
import { McpOAuthService } from './mcp/oauth.ts'
import { McpProbeService } from './mcp/probe.ts'
import { McpRelayService } from './mcp/relay.ts'
import { McpSyncService } from './mcp/sync.ts'
import { ProjectsService } from './projects/service.ts'
import { BotOrgService } from './bots/org.ts'
import { BotRegistryService } from './bots/registry.ts'
import { BotInjectionService } from './bots/injection.ts'
import { ExternalBotService } from './bots/external.ts'
import { BuiltinBotRulesService } from './bots/builtin-rules.ts'
import { HubSpeechService } from './speech/service.ts'

export interface Core { db: Db; auth: AuthService; store: SessionStore; hub: Hub; chief: ChiefService; watchers: WatchersService; monitor: ExtractionWorker; reports: PeriodicReportRunner; sources: SourceConnectorManager; calendarSync: CalendarSyncService; analytics: AnalyticsService; mcp: McpRegistryService; mcpOAuth: McpOAuthService; mcpProbe: McpProbeService; mcpRelay: McpRelayService; mcpSync: McpSyncService; projects: ProjectsService; botOrg: BotOrgService; botRegistry: BotRegistryService; botInjection: BotInjectionService; externalBots: ExternalBotService; builtinBotRules: BuiltinBotRulesService; speech: HubSpeechService; app: FastifyInstance; maint: Maintenance; setupTokenPrinted: boolean; vault?: MarkdownVault; memoryAtlas?: MemoryAtlasMaintainer; memoryDistiller?: NightlyMemoryDistiller; docEmbedder?: DocEmbedder; stop(): Promise<void> }

/** Print the one-time setup token. Goes to the server log exactly once; nothing else ever logs it. */
export function printSetupToken(log: Log, raw: string): void {
  const line = `FIRST-RUN SETUP: no admin exists. One-time setup token (shown once, valid until used or the next restart): ${raw} -- POST /api/v1/setup {"setupToken":"<token>"} returns the admin token once.`
  if (log.isLevelEnabled('warn')) log.warn(line)
  else process.stderr.write(line + '\n')   // a quiet log level must not hide the only way to finish setup
}

/** `tokenizer`: undefined = try nodejieba (optional dependency); `false` = none (simple tsvector + substring only). `docNow` = clock of the document write limiter (tests). */
export async function bootCore(cfg: Config, log: Log, db: Db, opts: { listen?: boolean; tokenizer?: Tokenizer | false; docNow?: () => number; summarizer?: Summarizer; chiefNow?: () => number; embedder?: EmbeddingClient; llmFetch?: typeof fetch; watcherFetch?: SafeFetchImpl; allowLoopbackWatchers?: boolean; externalWebhookFetch?: typeof fetch; allowLoopbackExternalWebhooks?: boolean; externalSweepIntervalMs?: number } = {}): Promise<Core> {
  const mig = await runMigrations(db, { pgvector: cfg.AA_PGVECTOR })
  if (mig.deferred.length > 0) log.info({ deferred: mig.deferred }, 'conditional migrations not applied (AA_PGVECTOR is off)')
  const auth = new AuthService(db, log, { adminToken: cfg.AA_ADMIN_TOKEN, pairingCodeTtlSec: cfg.AA_PAIRING_TTL_SEC, serverVersion: PROTOCOL_VERSION, setupMaxFailures: cfg.AA_SETUP_MAX_FAILURES, setupLockSec: cfg.AA_SETUP_LOCK_SEC })
  await auth.loadAdmin()
  const setupTokenPrinted = await auth.ensureSetupToken((raw) => printSetupToken(log, raw))
  const store = new SessionStore(db, log, { catchupMaxEvents: cfg.AA_CATCHUP_MAX_EVENTS })
  const sseReplay = new SseReplayStore(db, log)
  await sseReplay.init()
  const fanout = new Fanout({ coalesceMs: cfg.AA_COALESCE_MS, maxBacklog: cfg.AA_STREAM_MAX_BACKLOG, maxBuffered: 5_000 }, sseReplay)
  const hub = new Hub({ db, log, cfg, auth, store, fanout, serverVersion: PROTOCOL_VERSION })
  hub.sseReplay = sseReplay
  const attachments = new AttachmentStore({ db, cfg, now: opts.chiefNow })
  hub.attachments = attachments
  const docAssets = new DocAssetStore({ db, dataDir: cfg.AA_DATA_DIR, log, now: opts.docNow })
  hub.docAssets = docAssets
  const push = new PushService({ db, log, cfg, now: opts.chiefNow })
  hub.push = push
  await push.init()
  // Durable presence: a restart must not look like every device just went offline (bugfix-contract §3.8).
  await hub.loadPresence()
  // Startup self-heal: reconcile historical stuck sessions whose device has already been offline past threshold (or has no device).
  await hub.reconcileStaleSessions({ startupOnlyOffline: true }).catch((err: unknown) => {
    log.warn({ err: err instanceof Error ? err.message : String(err) }, 'startup stale session reconciliation failed')
  })
  const maint = new Maintenance({ db, log, store, auth, tickets: hub.tickets, downloadTickets: hub.downloadTickets, reconcileSessions: () => hub.reconcileStaleSessions() }, {
    sources: true, dataDir: cfg.AA_DATA_DIR, intervalMs: cfg.AA_MAINT_INTERVAL_MS, ticketSweepMs: cfg.AA_TICKET_SWEEP_MS, rawRetentionDays: cfg.AA_RAW_RETENTION_DAYS,
    idempotencyTtlHours: cfg.AA_IDEMPOTENCY_TTL_HOURS, pairingRetentionHours: cfg.AA_PAIRING_RETENTION_HOURS, ledgerTtlDays: cfg.AA_LEDGER_TTL_DAYS,
    sseReplay: { retentionHours: cfg.AA_SSE_REPLAY_RETENTION_HOURS, maxRows: cfg.AA_SSE_REPLAY_MAX_ROWS },
    reconcileIntervalMs: Math.min(120_000, cfg.AA_MAINT_INTERVAL_MS),
  })
  await maint.runAll()
  maint.start()
  const tokenize = opts.tokenizer === false ? undefined : (opts.tokenizer ?? loadDefaultTokenizer(log))
  const embedder = opts.embedder ?? embeddingClientFromConfig(cfg)
  const docEmbedder = new DocEmbedder({ db, embedder, pgvectorEnabled: cfg.AA_PGVECTOR, log })
  docEmbedder.start()
  const secretVault = SecretVault.fromDataDir(cfg.AA_DATA_DIR, cfg.AA_SOURCE_SECRET_KEY)
  const chief = new ChiefService({ hub, cfg, log, tokenize, summarizer: opts.summarizer, embedder, vault: secretVault, llmFetch: opts.llmFetch, now: opts.chiefNow })
  hub.wakes = chief.wakes
  hub.proactivity = chief.proactivity
  push.setProactivity(chief.proactivity)
  hub.rules = chief.rules
  await chief.start()
  const vault=cfg.AA_VAULT?new MarkdownVault(db,cfg.AA_VAULT,log,store,tokenize,docAssets):undefined
  if(vault){await vault.start();hub.vault=vault
}
  const memoryAtlas = new MemoryAtlasMaintainer(
    { db, log, emit: timelineSink(store), tokenize, ...(opts.chiefNow ? { now: opts.chiefNow } : {}) },
    { autoCreate: vault !== undefined },
  )
  await memoryAtlas.start()
  hub.reminders=new Reminders(db,log,opts.chiefNow)
  hub.dailyDigest=new DailyDigest(db,log,opts.chiefNow)
  const memoryDistiller = new NightlyMemoryDistiller({
    db,
    cfg,
    log,
    emit: timelineSink(store),
    ...(tokenize ? { tokenize } : {}),
    vault: secretVault,
    ...(opts.llmFetch ? { llmFetch: opts.llmFetch } : {}),
    ...(opts.chiefNow ? { now: opts.chiefNow } : {}),
  })
  hub.memoryDistiller = memoryDistiller
  hub.notifications=new Notifications(db,log,opts.chiefNow,push)
  const reports = new PeriodicReportRunner({ db, hub, cfg, wakes: hub.wakes!, log, ...(hub.proactivity ? { policy: hub.proactivity } : {}), ...(hub.dailyDigest ? { daily: hub.dailyDigest } : {}), ...(opts.chiefNow ? { now: opts.chiefNow } : {}) })
  hub.reports = reports
  const watchers = new WatchersService({
    db,
    wakes: hub.wakes!,
    log,
    push,
    platformSecrets: [cfg.AA_ADMIN_TOKEN, cfg.AA_SOURCE_SECRET_KEY].filter((s): s is string => typeof s === 'string' && s.trim().length >= 8),
    ...(opts.chiefNow ? { now: opts.chiefNow } : {}),
    ...(opts.watcherFetch ? { fetchImpl: opts.watcherFetch } : {}),
    ...(opts.allowLoopbackWatchers === true ? { allowLoopbackForTest: true } : {}),
  })
  hub.watchers = watchers
  const proactive=new ProactiveScheduler({db,log,wakes:hub.wakes!, ...(hub.reminders?{reminders:hub.reminders}:{}), ...(hub.dailyDigest?{daily:hub.dailyDigest}:{}), ...(hub.proactivity?{policy:hub.proactivity}:{}), ...(hub.rules?{rules:hub.rules}:{}), watchers, reports, memoryDistiller, push, ...(hub.notifications?{notifications:hub.notifications}:{}), enqueueManagedDailyDigest: () => chief.wakeDispatcher.enqueueDueDailyDigestIfManaged(), drainExpiredHumanLeases: (now) => hub.drainExpiredHumanLeaseWaitQueues(now), ...(opts.chiefNow?{now:opts.chiefNow}:{})})
  hub.proactive=proactive
  const monitor = new ExtractionWorker({ db, log, cfg, hub, tasks: chief.tasks, tokenize, emit: timelineSink(store), llm: llmFromConfig(cfg), events: chief.events, ...(opts.chiefNow ? { now: opts.chiefNow } : {}) })
  const sources = new SourceConnectorManager({ hub, log })
  hub.sources = sources
  const calendarSync = new CalendarSyncService({
    db,
    cfg,
    log,
    hub,
    vault: sources.service.vault,
    docDeps: { db, log, emit: timelineSink(store), tokenize, now: opts.docNow },
    ...(opts.chiefNow ? { now: opts.chiefNow } : {}),
  })
  hub.calendarSync = calendarSync
  const analytics = new AnalyticsService({ db, cfg, log, store, ...(opts.chiefNow ? { now: opts.chiefNow } : {}) })
  hub.analytics = analytics
  const mcp = new McpRegistryService({ db, hub, cfg, log, vault: sources.service.vault })
  hub.mcp = mcp
  let app: FastifyInstance | undefined
  const getHubBaseUrl = (deviceId?: string): string => {
    if (cfg.AA_PUBLIC_URL) return cfg.AA_PUBLIC_URL.replace(/\/+$/, '')
    const linkOrigin = deviceId ? hub.linkOrigin(deviceId) : undefined
    if (linkOrigin) return linkOrigin.replace(/\/+$/, '')
    const addr = app?.server.address()
    const port = addr && typeof addr === 'object' ? addr.port : cfg.AA_PORT
    const host = cfg.AA_HOST === '0.0.0.0' || cfg.AA_HOST === '::' ? '127.0.0.1' : cfg.AA_HOST
    return `http://${host}:${port}`
  }
  const mcpSync = new McpSyncService({ db, hub, cfg, log, vault: sources.service.vault, getHubBaseUrl })
  const mcpOAuth = new McpOAuthService({
    db,
    hub,
    cfg,
    log,
    vault: sources.service.vault,
    onSyncNeeded: (agentIds) => mcpSync.syncForAgents(agentIds),
  })
  const mcpProbe = new McpProbeService({
    db,
    hub,
    cfg,
    log,
    vault: sources.service.vault,
    registry: mcp,
    oauth: mcpOAuth,
  })
  const mcpRelay = new McpRelayService({
    db,
    hub,
    cfg,
    log,
    vault: sources.service.vault,
    registry: mcp,
    oauth: mcpOAuth,
  })
  mcp.setHooks({
    onSyncNeeded: (agentIds) => mcpSync.syncForAgents(agentIds),
    onTokensCleared: (snapshot) => mcpOAuth.revokeTokensBestEffort(snapshot),
  })
  hub.mcpSync = mcpSync
  hub.mcpOAuth = mcpOAuth
  hub.mcpProbe = mcpProbe
  hub.mcpRelay = mcpRelay
  const offMcpOnline = hub.onOnlineChange((deviceId, online) => {
    if (online) void mcpSync.syncDevice(deviceId).catch(() => undefined)
  })
  const projects = new ProjectsService({ db, hub, cfg, log, tokenize })
  hub.projects = projects
  await projects.start()
  const botOrg = new BotOrgService(
    { db, hub, cfg, log, emit: timelineSink(store), tokenize, ...(opts.chiefNow ? { now: opts.chiefNow } : {}) },
    { autoCreate: vault !== undefined },
  )
  hub.botOrg = botOrg
  await botOrg.start()
  const botRegistry = new BotRegistryService({ db, hub, cfg, log, vault: secretVault, ...(opts.chiefNow ? { now: opts.chiefNow } : {}) })
  hub.botRegistry = botRegistry
  await botRegistry.start()
  // Startup self-heal: reconcile historical superseded device references (acceptances, proposals, bots, config.md).
  await hub.reconcileSupersededDevicesOnStartup().catch((err: unknown) => {
    log.warn({ err: err instanceof Error ? err.message : String(err) }, 'startup superseded device reconciliation failed')
  })
  const botInjection = new BotInjectionService({ db, hub, cfg, log, registry: botRegistry, router: chief.router, ...(opts.chiefNow ? { now: opts.chiefNow } : {}) })
  hub.botInjection = botInjection
  const externalBots = new ExternalBotService({
    db,
    hub,
    cfg,
    log,
    registry: botRegistry,
    injection: botInjection,
    router: chief.router,
    getHubBaseUrl: () => getHubBaseUrl(),
    vault: secretVault,
    ...(opts.chiefNow ? { now: opts.chiefNow } : {}),
    ...(opts.externalWebhookFetch ? { fetchFn: opts.externalWebhookFetch } : {}),
    ...(opts.allowLoopbackExternalWebhooks === true ? { allowLoopbackWebhooks: true } : {}),
    ...(opts.externalSweepIntervalMs !== undefined ? { sweepIntervalMs: opts.externalSweepIntervalMs } : {}),
    ...(tokenize ? { tokenize } : {}),
    ...(opts.docNow ? { docNow: opts.docNow } : {}),
  })
  hub.externalBots = externalBots
  hub.onBotExecutorRecovered = () => { chief.wakeDispatcher.kick(); externalBots.kick() }
  const builtinBotRules = new BuiltinBotRulesService({ db, ...(opts.chiefNow ? { now: opts.chiefNow } : {}) })
  hub.builtinBotRules = builtinBotRules
  if (vault) {
    vault.onAfterObserve = async (paths) => {
      await projects.syncFromConfigDocs(paths)
      await botOrg.syncFromObservedDocs(paths)
    }
  }
  const speech = new HubSpeechService({ dataDir: cfg.AA_DATA_DIR })
  app = await buildServer({ hub, log, cfg, tokenize, docNow: opts.docNow, chiefNow: opts.chiefNow, chief, monitor, tasks: chief.tasks, embedder, projects, speech })
  proactive.start()
  monitor.start()
  externalBots.start()
  await sources.start()
  calendarSync.start()
  analytics.start()
  if (opts.listen !== false) await app.listen({ host: cfg.AA_HOST, port: cfg.AA_PORT })
  let stopped = false
  const withStopBudget = async (task: Promise<unknown> | undefined, ms: number): Promise<void> => {
    if (!task) return
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        task.catch(() => undefined),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, ms)
          timer.unref?.()
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }
  return {
    db, auth, store, hub, chief, watchers, monitor, reports, sources, calendarSync, analytics, mcp, mcpOAuth, mcpProbe, mcpRelay, mcpSync, projects, botOrg, botRegistry, botInjection, externalBots, builtinBotRules, speech, app, maint, setupTokenPrinted, ...(vault?{vault}:{}), memoryAtlas, memoryDistiller, docEmbedder,
    async stop() {
      if (stopped) return
      stopped = true
      speech.stop()
      offMcpOnline()
      botOrg.stop()
      projects.stop()
      mcpSync.beginClose()
      hub.proactive?.stop()
      monitor.stop()
      maint.stop()
      docEmbedder.stop()
      await withStopBudget(externalBots.stop(), 2_000)
      await withStopBudget(mcpRelay.close(), 2_000)
      await withStopBudget(calendarSync.stop(), 2_500)
      await withStopBudget(sources.stop(), 3_500)
      await withStopBudget(docEmbedder.flush(), 2_500)
      await withStopBudget(memoryAtlas.stop(), 2_000)
      await withStopBudget(vault?.stop(), 2_000)
      await withStopBudget(chief.stop(), 3_500)
      await withStopBudget(hub.shutdown(), 2_000)
      await withStopBudget(app.close(), 2_500)
      await withStopBudget(mcpSync.close(), 2_000)
      await withStopBudget(analytics.stop(), 3_500)
      await withStopBudget(db.close(), 2_500)
    },
  }
}
