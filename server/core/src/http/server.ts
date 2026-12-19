/**
 * Fastify server: client REST + SSE API under /api/v1, device WebSocket on /api/v1/link, /healthz. Own work.
 *  - every request body / query / param goes through Zod; errors are the protocol error object with the registry HTTP status
 *  - auth: `Authorization: Bearer <token>` (admin token or a device/client token). Roles: `client` and admin may use the client API; `device` tokens
 *    only the device link (a device token over REST gets E_FORBIDDEN). Pairing (POST /pair) is unauthenticated but rate limited / locked out.
 *  - SSE streams accept a one-shot short-lived ticket (`POST /stream-ticket`) because browsers' EventSource cannot set headers.
 *  - client IP = req.ip, which only honours X-Forwarded-For when AA_TRUST_PROXY=true.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import Fastify, { LogController, type FastifyBaseLogger, type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify'
import { createUpdateManifestProxy } from './updateManifest.ts'
import { createServerUpgrader } from './serverUpgrader.ts'
import fastifyWebsocket from '@fastify/websocket'
import { z } from 'zod'
import { terminalRoutes } from './terminals.ts'
import {
  ProtocolError, httpStatusOf, issuesOf, parseCursor, Cursor, Id, Seq, LIMITS, ATTACHMENT_LIMITS, ATTACHMENT_RETENTION_LIMITS, DeliverWhenSchema, DeliveryModeSchema, AskModeSchema, deliveryCapabilitiesOf, PairParamsSchema, TokenScopeSchema, DEFAULT_TOKEN_SCOPE, LongText, InputAttachmentSchema, InputOriginSchema, BotCreateParamsSchema, TaskStateSchema, SessionPrivacySchema,
  AgentScanParamsSchema, AgentSetEnabledParamsSchema,
  FILE_CHUNK_DEFAULT_BYTES, FILE_CHUNK_MAX_BYTES, FILE_RAW_MAX_BYTES, FILE_DOWNLOAD_MAX_BYTES, fileMimeTypeForPath,
  type AgentCapabilities, type ErrorObject, type JsonValue, type ResultOf, type StreamMsg,
} from '@anywhereai/protocol'
import type { Hub } from '../hub/hub.ts'
import type { AnswerInput } from '../hub/hub.ts'
import type { Config } from '../config.ts'
import type { Log } from '../util/logger.ts'
import type { Principal } from '../auth/service.ts'
import { DeviceLink } from '../hub/link.ts'
import { RateLimiter } from '../util/ratelimit.ts'
import { newId } from '../util/ids.ts'
import { registerDocRoutes } from '../docs/routes.ts'
import { timelineSink } from '../docs/timeline.ts'
import type { DocEventSink } from '../docs/types.ts'
import type { Tokenizer } from '../docs/tokenize.ts'
import type { EmbeddingClient } from '../docs/embeddings.ts'
import { requireScope } from '../auth/service.ts'
import type { ChiefService } from '../chief/service.ts'
import {
  ACCEPTANCE_REPLY_TIMEOUT_MAX_HOURS,
  ACCEPTANCE_REPLY_TIMEOUT_MIN_HOURS,
  HHMM_RE,
  isValidTimezone,
} from '../chief/proactivity.ts'
import { registerChiefRoutes } from '../chief/routes.ts'
import { registerSourceRoutes } from '../sources/routes.ts'
import { registerExtractRoutes } from '../extract/routes.ts'
import { inboxBus } from '../extract/inbox-bus.ts'
import { cancelTicketSafe, decideAcceptance, previewCancelTicket, sweepStaleAcceptances } from '../proposals/service.ts'
import { getCollabFlags, getCollabMetricsSummary } from '../chief/collab-flags.ts'
import type { ExtractionWorker } from '../extract/worker.ts'
import type { TaskService } from '../chief/tasks.ts'
import { registerPushRoutes } from '../push/routes.ts'
import { registerAttachmentRoutes } from '../attachments/routes.ts'
import { registerCalendarSyncRoutes } from '../calendar-sync/routes.ts'
import { registerMcpRoutes } from '../mcp/routes.ts'
import { registerProjectRoutes } from '../projects/routes.ts'
import { ProjectsService } from '../projects/service.ts'
import { registerSpeechRoutes } from '../speech/routes.ts'
import { HubSpeechService } from '../speech/service.ts'
import { MigrationService } from '../migration/service.ts'
import { registerMigrationRoutes } from '../migration/routes.ts'
import { GlobalSearchQuery, runGlobalSearch } from '../search/global.ts'
import { queryDailyTokenUsage } from '../analytics/token-usage.ts'
import { BuiltinBotKeySchema, BuiltinBotRulePatchSchema, BuiltinBotRulesService } from '../bots/builtin-rules.ts'
import { BotRegistryService } from '../bots/registry.ts'
import { BotInjectionService } from '../bots/injection.ts'
import { registerBotRoutes } from '../bots/routes.ts'

const CORE_VERSION: string = (() => {
  try {
    const pkg = JSON.parse(
      readFileSync(join(fileURLToPath(new URL('../../package.json', import.meta.url))), 'utf8'),
    ) as { version?: string }
    return typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version.trim() : '0.0.0'
  } catch {
    return '0.0.0'
  }
})()

const Limit = z.coerce.number().int().min(1).max(LIMITS.maxPageEvents)
const IdParam = z.object({ id: Id })
const DeleteBotQuery = z.object({ deviceId: Id.optional() })
const PairingBody = z.object({ label: z.string().max(200).optional(), ttlSeconds: z.number().int().min(30).max(3_600).optional(), role: z.enum(['device', 'client']).default('device'), scope: TokenScopeSchema.default(DEFAULT_TOKEN_SCOPE), /** Chief/Bot runtime token: client role, read scope, valid only on /mcp and /chief/* */ agent: z.boolean().default(false), /** bind the agent token to a specific server or external bot */ agentId: z.string().min(1).max(200).optional(), /** explicit bot kind for agent-scope tokens (chief/monitor/reporter/custom/external) */ botKind: z.enum(['chief', 'monitor', 'reporter', 'custom', 'external']).optional() })
const MessageBody = z.object({
  text: LongText,
  when: DeliverWhenSchema.optional(),
  mode: DeliveryModeSchema.optional(),
  stopAndSend: z.boolean().optional(),
  clientMessageId: Id.optional(),
  inputId: z.uuid().optional(),
  attachments: z.array(InputAttachmentSchema).max(ATTACHMENT_LIMITS.maxCount).optional(),
  origin: InputOriginSchema.optional(),
  keepHumanLease: z.boolean().optional(),
}).refine((v) => v.text.trim().length > 0 || (v.attachments?.length ?? 0) > 0, {
  message: 'text or attachments must be non-empty',
})
const HumanLeaseActionBody = z.object({
  action: z.enum(['observe', 'acquire', 'heartbeat', 'degrade', 'release', 'handback']),
  ttlMs: z.number().int().min(10_000).max(1_800_000).optional(),
  dispatchQueued: z.boolean().optional(),
  handoffToBot: z.boolean().optional(),
  handoff_to_bot: z.boolean().optional(),
})
const SessionAskBody = z.object({
  question: z.string().trim().min(1).max(20_000),
  mode: z.union([z.literal('auto'), AskModeSchema]).default('auto'),
  timeoutMs: z.number().int().min(1_000).max(600_000).optional(),
  maxReplyChars: z.number().int().min(100).max(20_000).optional(),
  forkPoint: z.enum(['last_turn_end', 'now']).default('last_turn_end'),
})
const StopBody = z.object({ dropQueue: z.boolean().default(true), stopBackgroundTasks: z.boolean().optional(), reason: z.string().max(500).optional() }).default({ dropQueue: true })
const TaskStopParam = z.object({ id: Id, taskId: Id })
const EmergencyStopBody = z.object({ dropQueue: z.boolean().default(true), reason: z.string().max(500).optional() }).default({ dropQueue: true })
const AgentStopQuery = z.object({ deviceId: Id.optional() })
const AgentStopBody = z.object({ deviceId: Id.optional(), dropQueue: z.boolean().default(true), reason: z.string().max(500).optional() }).default({ dropQueue: true })
const QueueItemParam = z.object({ id: Id, inputId: z.uuid() })
const NonBlankLongText = LongText.min(1).refine((s) => s.trim().length > 0, 'text must not be blank')
const QueueEditBody = z.object({ text: NonBlankLongText })
const QueueSteerBody = z.object({ stopIfUnsupported: z.boolean().optional(), text: NonBlankLongText.optional() }).default({})
const TasksQuery = z.object({
  state: TaskStateSchema.optional(),
  open: z.enum(['true', 'false']).optional(),
  parentTaskId: Id.optional(),
  projectId: Id.optional(),
  originSessionId: Id.optional(),
  ownerAgentId: Id.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
})
/** `POST /sessions/:id/subagents/:childId/messages` (inspector panel, 2026-11-22 contract §1): one human continuation. */
const SubagentMessageBody = z.object({ text: LongText.min(1), delivery: z.enum(['queue', 'steer']).default('queue'), clientMessageId: Id.optional() })
/** Client-minted identities are only used as the durable DSH `requestId` when they are real UUIDs; otherwise the device mints one. */
const UuidLike = z.uuid()
const AnswerBody = z.object({
  requestId: Id,
  by: z.enum(['user', 'chief']).default('user'),
  decision: z.enum(['allow_once', 'allow_always', 'deny']).optional(),
  optionId: Id.optional(),
  answers: z.record(z.string(), z.string().max(100_000)).optional(),
  /** Optional written reply to an approval (sent with the decision, or as the next user message). */
  message: z.string().trim().min(1).max(8_000).optional(),
  idempotencyKey: z.string().min(8).max(128).regex(/^[A-Za-z0-9._:\-]+$/).optional(),
})
const OpenBody = z.object({
  deviceId: Id.optional(), agentId: Id.optional(), projectId: Id.optional(), mode: z.enum(['new', 'resume', 'attach']).default('new'), cwd: z.string().min(1).max(4_096).optional(), title: z.string().max(500).optional(),
  noProject:z.boolean().optional(), writes: z.boolean().optional(), permissionMode:z.enum(['read','write','full']).optional(), taskId: Id.optional(), engineRef: z.string().max(500).optional(),
  /** Client-minted id (draft page): core validates the prefix/length so a client cannot pick an arbitrary row id. */
  sessionId: z.string().max(200).regex(/^ses_[A-Za-z0-9_-]{8,}$/).optional(),
  model: z.string().max(200).optional(), effort: z.string().max(100).optional(),
  planMode: z.boolean().optional(), modeId: z.string().min(1).max(120).optional(),
  privacy: SessionPrivacySchema.optional(),
}).refine((v) => Boolean(v.deviceId || v.projectId), {
  message: 'deviceId or projectId is required',
}).refine((v) => Boolean(v.agentId || v.projectId), {
  message: 'agentId or projectId is required',
})
/** `PATCH /sessions/:id` (bugfix-contract §3.2). `null` clears back to the engine default; an absent field is left alone. */
const PatchSessionBody = z.object({
  title: z.string().max(500).optional(),
  permissionMode: z.enum(['read', 'write', 'full']).optional(),
  model: z.string().max(200).nullable().optional(),
  effort: z.string().max(100).nullable().optional(),
  cwd: z.string().min(1).max(4_096).nullable().optional(),
  noProject: z.boolean().optional(),
  planMode: z.boolean().nullable().optional(),
  modeId: z.string().min(1).max(120).nullable().optional(),
  whenIdle: z.boolean().optional(),
})
/** `PATCH /agents/:id/preferences`: durable per-agent defaults (`null` clears back to platform/engine default). */
const PatchAgentPreferencesBody = z.object({
  permissionMode: z.enum(['read', 'write', 'full']).nullable().optional(),
  modeId: z.string().min(1).max(120).nullable().optional(),
  model: z.string().min(1).max(200).nullable().optional(),
  effort: z.string().min(1).max(100).nullable().optional(),
})
const CommandsQuery = z.object({ deviceId: Id.optional(), cwd: z.string().min(1).max(4_096).optional() })
const CommandExecBody = z.object({
  command: z.string().trim().min(1).max(200),
  args: z.string().max(100_000).optional(),
  attachments: z.array(InputAttachmentSchema).max(ATTACHMENT_LIMITS.maxCount).optional(),
})
const InboxQuery = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) })
const SetupBody = z.object({ setupToken: z.string().min(8).max(256) })
const AdminRateLimitUnlockBody = z.object({
  key: z.string().trim().min(1).max(256).optional(),
  all: z.boolean().optional(),
}).strict().refine((v) => v.key !== undefined || v.all !== false, {
  message: 'specify key or all: true',
})
/** 连接码兑换：一个短码换一台设备/客户端的 token。码由服务器/已登录设备生成，角色由码本身决定。 */
const JoinBody = z.object({
  code: z.string().min(4).max(64),
  deviceName: z.string().min(1).max(120).optional(),
  platform: z.enum(['macos', 'windows', 'linux', 'android', 'ios', 'web']).optional(),
  appVersion: z.string().max(40).optional(),
  protocolVersions: z.array(z.string().max(20)).min(1).max(20).optional(),
})
const TicketBody = z.object({ sessionId: Id })
const SessionsQuery = z.object({ deviceId: Id.optional(), agentId: Id.optional(), projectId: Id.optional(), state: z.enum(['running', 'waiting_user', 'idle', 'queued', 'archived']).optional(), limit: z.coerce.number().int().min(1).max(200).default(50), before: z.coerce.number().int().min(0).optional(), hidden: z.enum(['true', 'false']).optional() })
const SnapshotQuery = z.object({
  limit: Limit.default(LIMITS.defaultPageEvents),
  prefetch: z.enum(['0', '1', 'true', 'false']).optional(),
})
const AfterQuery = z.object({ after: Cursor, limit: Limit.default(LIMITS.defaultPageEvents) })
const HistoryQuery = z.object({ beforeOrderSeq: z.coerce.number().pipe(Seq), limit: Limit.default(LIMITS.defaultPageEvents) })
const StreamQuery = z.object({ after: Cursor.optional(), ticket: z.string().min(8).max(128).optional() })
const ClientEventsQuery = z.object({ after: z.union([Cursor, z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER)]).optional() })

export interface ServerDeps { hub: Hub; log: Log; cfg: Config; tokenize?: Tokenizer | undefined; /** clock for the document write limiter (tests) */ docNow?: (() => number) | undefined; /** clock for proactive / acceptance timers (tests) */ chiefNow?: (() => number) | undefined; /** digest + Chief surface; routes are not mounted when absent */ chief?: ChiefService | undefined;
  /** monitor worker (information-source extraction); the analysis endpoints answer E_ANALYSIS_UNAVAILABLE when absent */
  monitor?: ExtractionWorker | undefined; /** platform task store (proposals); derived from `chief` when absent */ tasks?: TaskService | undefined;
  embedder?: EmbeddingClient | undefined; projects?: ProjectsService | undefined; speech?: HubSpeechService | undefined }

export async function buildServer({ hub, log, cfg, tokenize, docNow, chiefNow, chief, monitor, tasks, embedder, projects, speech }: ServerDeps): Promise<FastifyInstance> {
  const nowFn = chiefNow ?? Date.now
  const app: FastifyInstance = Fastify({ loggerInstance: log as unknown as FastifyBaseLogger, ...(process.env.AA_HTTP_REQUEST_LOG !== '1' ? { logController: new LogController({ disableRequestLogging: true }) } : {}), trustProxy: cfg.AA_TRUST_PROXY, bodyLimit: 2_097_152, keepAliveTimeout: 65_000, requestTimeout: 0, forceCloseConnections: true, requestIdHeader: false, genReqId: () => newId('req').slice(0, 20) })
  await app.register(fastifyWebsocket, { options: { maxPayload: cfg.AA_MAX_FRAME_BYTES * 2 } })
  const rest = new RateLimiter(cfg.AA_REST_RATE_PER_MIN, 60_000)

  app.setErrorHandler((err: unknown, req, reply) => {
    const e = toError(err)
    if (e.code === 'E_INTERNAL') req.log.error({ err: (err as Error).stack }, 'unhandled error')
    void reply.status(httpStatusOf(e.code)).send({ error: e })
  })
  app.setNotFoundHandler((req, reply) => {
    const path = typeof req.url === 'string' ? (req.url.split('?')[0] ?? '') : ''
    void reply.status(404).send({
      error: {
        code: 'E_NOT_FOUND',
        message: 'no such route',
        details: { reason: 'no_such_route', method: req.method, path },
      },
    })
  })

  const principalOf = new WeakMap<FastifyRequest, Principal>()
  /** Authenticate + authorise as a client (client token or admin); `need` = the token scope the endpoint requires (default read). */
  const clientAuth = async (req: FastifyRequest, need: 'read' | 'write' | 'full' = 'read'): Promise<Principal> => {
    rest.hit(req.ip)
    const p = await hub.auth.authenticate(bearerOf(req), req.ip)
    if (p.kind === 'token' && p.role !== 'client') throw new ProtocolError('E_FORBIDDEN', 'a client or admin token is required')
    if (need !== 'read') requireScope(p, need, 'this operation')
    principalOf.set(req, p)
    return p
  }
  const anyAuth = async (req: FastifyRequest): Promise<Principal> => {
    rest.hit(req.ip)
    const p = await hub.auth.authenticate(bearerOf(req), req.ip)
    principalOf.set(req, p)
    return p
  }
  const adminAuth = async (req: FastifyRequest): Promise<Principal> => {
    rest.hit('admin:' + req.ip)
    const p = await hub.auth.authenticate(bearerOf(req), req.ip)
    if (p.kind !== 'admin') throw new ProtocolError('E_FORBIDDEN', 'an admin token is required')
    principalOf.set(req, p)
    return p
  }
  const clientOrChiefAuth = async (req: FastifyRequest, need: 'read' | 'write' = 'read'): Promise<Principal> => {
    rest.hit(req.ip)
    const p = await hub.auth.authenticate(bearerOf(req), req.ip, { allowAgent: true })
    if (p.kind === 'token') {
      if (p.role !== 'client') throw new ProtocolError('E_FORBIDDEN', 'a client, chief agent, or admin token is required')
      if (p.agent === true) {
        if (p.agentId !== undefined || p.projectId !== undefined || (p.botKind !== undefined && p.botKind !== 'chief')) {
          throw new ProtocolError('E_FORBIDDEN', 'subordinate or project bots cannot manage schedules or watchers')
        }
      } else if (need !== 'read') {
        requireScope(p, need, 'this operation')
      }
    }
    principalOf.set(req, p)
    return p
  }
  terminalRoutes(app, hub, clientAuth)
  const parse = <T extends z.ZodType>(schema: T, data: unknown): z.infer<T> => {
    const r = schema.safeParse(data)
    if (!r.success) throw new ProtocolError('E_VALIDATION', 'invalid request', { issues: issuesOf(r.error) as unknown as JsonValue })
    return r.data
  }

  const updateManifestProxy = createUpdateManifestProxy()
  const serverUpgrader = createServerUpgrader({
    currentVersion: CORE_VERSION,
    getManifest: (o) => updateManifestProxy.getManifest(o),
    countActiveSessions: async () => {
      const r = await hub.store.list({ state: 'running', limit: 50 })
      return Array.isArray(r?.sessions) ? r.sessions.length : 0
    },
  })
  serverUpgrader.startAutoStage()
  app.addHook('onClose', async () => { serverUpgrader.stop() })
  const CLIENT_VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,39}$/
  const ZERO_PLACEHOLDER_VERSION_RE = /^0+(?:\.0+)*(?:[-+].*)?$/
  const cleanDeviceVersion = (v: unknown): string | undefined => {
    if (typeof v !== 'string') return undefined
    const trimmed = v.trim().replace(/^v(?=\d)/i, '')
    if (!trimmed || ZERO_PLACEHOLDER_VERSION_RE.test(trimmed) || !CLIENT_VERSION_RE.test(trimmed)) return undefined
    return trimmed
  }
  const parseClientVersionParam = (v: unknown): string | undefined =>
    cleanDeviceVersion(Array.isArray(v) ? v[0] : v)
  const reportedClientVersions = new Map<string, string>()
  const maybeRecordClientVersion = async (p: Principal, req: FastifyRequest): Promise<void> => {
    if (p.kind !== 'token' || p.role !== 'client' || p.agent === true) return
    const q = (req.query as Record<string, unknown> | undefined) ?? {}
    const ver =
      parseClientVersionParam(q['clientVersion']) ??
      parseClientVersionParam(req.headers['x-aa-app-version'])
    if (!ver) return
    if (reportedClientVersions.get(p.deviceId) === ver) return
    try {
      const u = await hub.db.query(
        `UPDATE devices
            SET info = jsonb_set(
              jsonb_set(
                CASE WHEN jsonb_typeof(info) = 'object' THEN info ELSE '{}'::jsonb END,
                '{client}',
                (CASE WHEN jsonb_typeof(info->'client') = 'object' THEN info->'client' ELSE '{}'::jsonb END)
                  || jsonb_build_object('version', $2::text),
                true
              ),
              '{app}',
              (CASE WHEN jsonb_typeof(info->'app') = 'object' THEN info->'app' ELSE '{}'::jsonb END)
                || jsonb_build_object('version', $2::text),
              true
            )
          WHERE id = $1
            AND revoked_at IS NULL
            AND node_hello IS NULL
            AND (
              COALESCE(info->'client'->>'version', '') <> $2
              OR COALESCE(info->'app'->>'version', '') <> $2
            )`,
        [p.deviceId, ver],
      )
      if (reportedClientVersions.size >= 500 && !reportedClientVersions.has(p.deviceId)) {
        const oldest = reportedClientVersions.keys().next().value
        if (oldest !== undefined) reportedClientVersions.delete(oldest)
      }
      reportedClientVersions.set(p.deviceId, ver)
      if ((u.rowCount ?? 0) > 0) {
        hub.fanout.publishGlobal({
          type: 'device_presence',
          deviceId: p.deviceId,
          online: hub.isOnlineOrReconnecting(p.deviceId),
          at: Date.now(),
        })
      }
    } catch {
      /* non-fatal client version telemetry; never fail version or manifest endpoints */
    }
  }

  const canReadUpgradeDiagnostics = (p: Principal): boolean =>
    p.kind === 'admin' || (p.kind === 'token' && p.scope === 'full' && p.agent !== true)

  // ── health / metrics / version ────────────────────────────────────────────────────────────────────────
  app.get('/healthz', async () => ({ ok: true, version: CORE_VERSION }))
  app.get('/api/v1/healthz', async () => ({ ok: true, version: CORE_VERSION }))
  app.get('/api/v1/server/version', async (req) => {
    const p = await clientAuth(req)
    await maybeRecordClientVersion(p, req)
    let migrationCount = 0
    let latestMigration: string | null = null
    try {
      const mig = await hub.db.query<{ count: string; latest: string | null }>(
        `SELECT COUNT(*)::text AS count, MAX(name) AS latest FROM schema_migrations`,
      )
      migrationCount = Number(mig.rows[0]?.count ?? 0)
      latestMigration = mig.rows[0]?.latest ?? null
    } catch {
      /* schema_migrations may not exist in lightweight in-memory fixtures */
    }
    const selfUpgrade = await serverUpgrader
      .getStatus(true, { includeDiagnostics: canReadUpgradeDiagnostics(p) })
      .catch(() => null)
    return {
      version: CORE_VERSION,
      platform: process.platform,
      arch: process.arch,
      migrationCount,
      latestMigration,
      ...(selfUpgrade ? { selfUpgrade } : {}),
    }
  })

  const ServerUpgradeStageBody = z.object({
    mirrorPrefix: z.string().max(512).optional(),
    refresh: z.boolean().optional(),
  })
  const ServerUpgradeApplyBody = z.object({
    force: z.boolean().optional(),
    mirrorPrefix: z.string().max(512).optional(),
    refresh: z.boolean().optional(),
  })

  app.get('/api/v1/server/upgrade/status', async (req) => {
    const p = await clientAuth(req, 'read')
    return await serverUpgrader.getStatus(true, { includeDiagnostics: canReadUpgradeDiagnostics(p) })
  })
  app.post('/api/v1/server/upgrade/stage', async (req, reply) => {
    const p = await clientAuth(req, 'full')
    const b = parse(ServerUpgradeStageBody, req.body ?? {})
    const res = await serverUpgrader.stageLatest(b)
    await hub.auth.audit(p, 'server.upgrade.stage', 'server', null, {
      ok: res.ok,
      ...('targetVersion' in res && res.targetVersion ? { targetVersion: res.targetVersion } : {}),
      ...('alreadyUpToDate' in res && res.alreadyUpToDate ? { alreadyUpToDate: true } : {}),
      ...('alreadyStaged' in res && res.alreadyStaged ? { alreadyStaged: true } : {}),
      ...('code' in res && res.code ? { code: res.code } : {}),
    })
    if (res.ok && 'accepted' in res && res.accepted) {
      reply.code(202)
    }
    return res
  })
  app.post('/api/v1/server/upgrade/apply', async (req, reply) => {
    const p = await clientAuth(req, 'full')
    const b = parse(ServerUpgradeApplyBody, req.body ?? {})
    const res = await serverUpgrader.applyLatest(b)
    await hub.auth.audit(p, 'server.upgrade.apply', 'server', null, {
      ok: res.ok,
      force: Boolean(b.force),
      ...('fromVersion' in res && res.fromVersion ? { fromVersion: res.fromVersion } : {}),
      ...('toVersion' in res && res.toVersion ? { toVersion: res.toVersion } : {}),
      ...('needsForce' in res && res.needsForce ? { needsForce: true, activeSessionsCount: res.activeSessionsCount } : {}),
      ...('code' in res && res.code ? { code: res.code } : {}),
    })
    if (res.ok && 'accepted' in res && res.accepted) {
      reply.code(202)
    }
    return res
  })
  app.post('/api/v1/server/upgrade/cancel', async (req) => {
    const p = await clientAuth(req, 'full')
    const res = await serverUpgrader.cancelStage()
    await hub.auth.audit(p, 'server.upgrade.cancel', 'server', null, {
      ok: res.ok,
      canceled: res.canceled,
    })
    return res
  })

  app.get('/api/v1/update/manifest', async (req, reply) => {
    rest.hit(req.ip)
    const p = await clientAuth(req)
    await maybeRecordClientVersion(p, req)
    const refresh = (req.query as Record<string, string | undefined> | undefined)?.['refresh'] === '1'
    try {
      const { manifest, cached, fetchedAt, trust } = await updateManifestProxy.getManifest({ refresh })
      reply.header('x-aa-manifest-cached', cached ? '1' : '0')
      reply.header('x-aa-manifest-fetched-at', String(fetchedAt))
      reply.header('x-aa-manifest-trust', trust)
      return manifest
    } catch (err) {
      throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', err instanceof Error ? err.message : 'Unable to fetch update manifest')
    }
  })
  app.get('/api/v1/metrics', async (req) => {
    await clientAuth(req)
    const b = await hub.store.backlogStats()
    return {
      onlineDevices: hub.onlineDevices.length, sessions: b.sessions, eventsStored: b.events,
      eventBacklog: { appendLanes: hub.store.laneCount, appended: hub.store.stats.appended, duplicates: hub.store.stats.duplicates },
      slowConsumers: hub.fanout.stats.slowConsumers, slowDeviceSockets: hub.metrics.slowDeviceSockets, streamSubscribers: hub.fanout.subscribers,
      deviceConnects: hub.metrics.connects,
    }
  })

  // ── CORS (personal edition: the desktop/mobile app's WebView origin differs from the hub URL; the API is
  //    token-authenticated and never uses cookies, so a permissive origin is safe and required for a browser client) ──
  app.addHook('onRequest', async (req, reply) => {
    reply.header('access-control-allow-origin', '*')
    reply.header('access-control-allow-methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS')
    reply.header('access-control-allow-headers', 'authorization,content-type,accept,last-event-id,range,if-none-match,x-attachment-name,x-attachment-kind,x-session-id,x-asset-path,x-doc-path,x-asset-name,x-watcher-token,x-aa-app-version')
    reply.header('access-control-expose-headers', 'content-disposition,content-length,content-range,etag,x-content-sha256,x-file-size,x-file-mtime,x-file-path,x-aa-manifest-cached,x-aa-manifest-fetched-at,x-aa-manifest-trust')
    reply.header('access-control-max-age', '600')
  })
  // Explicit OPTIONS routes: Fastify runs request hooks only after a route matches, so the wildcard hook above
  // cannot answer a preflight for a path that has no OPTIONS route. Keep these before the normal API routes.
  const preflight = async (_req: FastifyRequest, reply: FastifyReply) => { await reply.status(204).send('') }
  app.options('/api/v1/*', preflight)
  app.options('/healthz', preflight)
  app.options('/*', preflight)

  // ── first-run setup (unauthenticated: guarded by the one-time token printed in the server log, rate limited + locked out) ──
  app.get('/api/v1/setup', async (req) => { rest.hit(req.ip); return { needsSetup: !hub.auth.hasAdmin } })
  app.post('/api/v1/setup', async (req) => {
    rest.hit(req.ip)
    const b = parse(SetupBody, req.body)
    return hub.auth.completeSetup(b.setupToken, req.ip)
  })

  // ── admin rate-limit recovery (admin token only; valid admin tokens bypass FailureLimiter) ──────────────
  app.post('/api/v1/admin/rate-limit/unlock', async (req) => {
    const p = await adminAuth(req)
    const b = parse(AdminRateLimitUnlockBody, req.body ?? {})
    const unlockAll = b.all === true || b.key === undefined
    const opts = unlockAll ? { all: true } : { key: b.key }
    const authRes = hub.auth.failures.unlock(opts)
    const setupRes = hub.auth.setupFailures.unlock(opts)
    const clearedKeys = authRes.clearedKeys + setupRes.clearedKeys
    const clearedGlobal = authRes.clearedGlobal || setupRes.clearedGlobal
    await hub.auth.audit(p, 'admin.rate_limit.unlock', 'rate_limit', unlockAll ? 'all' : (b.key ?? null), {
      all: unlockAll,
      ...(b.key !== undefined ? { key: b.key } : {}),
      clearedKeys,
      clearedGlobal,
    })
    return { ok: true, clearedKeys, clearedGlobal }
  })

  const isNonLoopbackOrigin = (raw: string | undefined): string | undefined => {
    const s = (raw ?? '').trim()
    if (!s) return undefined
    try {
      const u = new URL(s)
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined
      const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '')
      if (!host || host === 'localhost' || host === '::1' || host === '0.0.0.0' || host.startsWith('127.')) return undefined
      return (u.origin + u.pathname).replace(/\/+$/, '')
    } catch {
      return undefined
    }
  }
  const resolvePairingServerUrl = (req: FastifyRequest): string | undefined => {
    const configured = isNonLoopbackOrigin(cfg.AA_PUBLIC_URL) ?? isNonLoopbackOrigin(cfg.AA_ADVERTISE_URL)
    if (configured) return configured
    const rawProto = cfg.AA_TRUST_PROXY ? String(req.headers['x-forwarded-proto'] ?? '').split(',')[0]?.trim() : ''
    const proto = rawProto === 'https' || rawProto === 'http' ? rawProto : (req.protocol === 'https' ? 'https' : 'http')
    const rawHost = (cfg.AA_TRUST_PROXY ? String(req.headers['x-forwarded-host'] ?? '').split(',')[0]?.trim() : '') || String(req.headers.host ?? '').trim()
    if (!rawHost || /[\s/\\@]/.test(rawHost)) return undefined
    return isNonLoopbackOrigin(`${proto}://${rawHost}`)
  }

  // ── pairing ───────────────────────────────────────────────────────────────────────────────────────────
  app.post('/api/v1/pair', async (req) => {
    rest.hit(req.ip)
    const out = await hub.auth.pair(parse(PairParamsSchema, req.body), req.ip)
    hub.fanout.publishGlobal({
      type: 'device_presence',
      deviceId: out.deviceId,
      online: out.role === 'device' ? hub.isOnlineOrReconnecting(out.deviceId) : false,
      at: Date.now(),
    })
    return out
  })
  app.post('/api/v1/pairing', async (req) => {
    const p = await clientAuth(req, 'full')
    const b = parse(PairingBody, req.body ?? {})
    const out = await hub.auth.createPairingCode(p, b)
    const serverUrl = resolvePairingServerUrl(req)
    return serverUrl ? { ...out, serverUrl } : out
  })

  /**
   * `POST /api/v1/join` — 个人版「连接码」入口：客户端不需要理解 client token/配对码，
   * 只提交服务器 URL + 一个短码；服务器用码的 role（device/client）签发对应 token。
   * 与 `/pair` 共用同一张一次性码表（单次使用、过期失效、失败限流）。
   */
  app.post('/api/v1/join', async (req) => {
    rest.hit(req.ip)
    const b = parse(JoinBody, req.body ?? {})
    const platform = b.platform ?? 'web'
    const out = await hub.auth.pair({
      protocolVersions: b.protocolVersions ?? ['1.0'],
      pairingCode: b.code,
      device: { id: 'join-' + Date.now(), name: b.deviceName ?? 'AnywhereAI device', platform, os: { name: platform }, app: { name: 'AnywhereAI', version: b.appVersion ?? '0' } },
      client: { kind: platform === 'ios' || platform === 'android' ? 'mobile' : 'web', version: b.appVersion ?? '0' },
    }, req.ip)
    // A computer needs the device token for its node link and a client token for the UI; a phone only needs the latter.
    const emitPaired = () => hub.fanout.publishGlobal({
      type: 'device_presence',
      deviceId: out.deviceId,
      online: out.role === 'device' ? hub.isOnlineOrReconnecting(out.deviceId) : false,
      at: Date.now(),
    })
    if (out.role === 'device') {
      const client = await hub.auth.issueTokenForDevice(out.deviceId, 'client', out.scope)
      emitPaired()
      return { ...out, clientToken: client.token }
    }
    emitPaired()
    return out
  })

  app.get('/api/v1/devices/:id/workspaces',async req=>{
    await clientAuth(req)
    const id=parse(IdParam,req.params).id
    return hub.callDevice(id,'node.workspace.list',{})
  })
  // Device-local directory browser (the device reads its own filesystem; the hub never touches a device path).
  app.get('/api/v1/devices/:id/workspaces/browse', async req => {
    await clientAuth(req)
    const id = parse(IdParam, req.params).id
    const q = parse(z.object({ path: z.string().max(4_096).optional(), showHidden: z.string().optional() }), req.query ?? {})
    return hub.callDevice(id, 'node.workspace.browse', { ...(q.path !== undefined ? { path: q.path } : {}), ...(q.showHidden === '1' || q.showHidden === 'true' ? { showHidden: true } : {}) })
  })
  app.post('/api/v1/devices/:id/workspaces',async req=>{
    await clientAuth(req, 'write')
    const id=parse(IdParam,req.params).id
    // `parent` (browsed folder) creates a workspace anywhere the device allows; absent keeps the legacy `<workspace>/projects/<name>`.
    return hub.callDevice(id,'node.workspace.create',parse(z.object({ name: z.string().min(1).max(120).regex(/^[^\/\\\x00]+$/), parent: z.string().max(4_096).optional() }),req.body))
  })
  // ── devices / agents ──────────────────────────────────────────────────────────────────────────────────
  app.get('/api/v1/devices', async (req) => {
    const p = await clientAuth(req)
    await maybeRecordClientVersion(p, req)
    const includeInternal = (req.query as Record<string, string | undefined> | undefined)?.['includeInternal'] === '1'
    const [r, deletedBotIds] = await Promise.all([
      hub.db.query<{
      id: string; name: string; platform: string; created_at: number; revoked_at: number | null;
      info: { client?: { kind?: string; version?: string }; app?: { name?: string; version?: string }; internal?: boolean } | null;
      node_hello: {
        device?: { app?: { name?: string; version?: string } | null } | null;
        agents?: unknown[];
        tools?: { name: string; tier: string; description?: string }[];
        meta?: Record<string, unknown>;
      } | null;
      has_device_token: boolean; has_user_client_token: boolean; has_agent_token: boolean; last_used_at: number | null;
    }>(
      `SELECT d.id, d.name, d.platform, d.created_at, d.revoked_at, d.info, d.node_hello,
              COALESCE(BOOL_OR(t.role = 'device'), false) AS has_device_token,
              COALESCE(BOOL_OR(t.role = 'client' AND NOT COALESCE(t.agent_scope, false)), false) AS has_user_client_token,
              COALESCE(BOOL_OR(COALESCE(t.agent_scope, false)), false) AS has_agent_token,
              MAX(t.last_used_at) AS last_used_at
         FROM devices d
         LEFT JOIN device_tokens t ON t.device_id = d.id
        GROUP BY d.id
        ORDER BY d.created_at DESC
        LIMIT 500`),
      hub.botRegistry ? hub.botRegistry.listDeletedBotIds().catch(() => new Set<string>()) : Promise.resolve(new Set<string>()),
    ])
    const rows = includeInternal ? r.rows : r.rows.filter((d) => {
      if (d.info?.internal === true) return false
      // Synthetic rows created only to hold an internal Chief/Bot agent-scope token are not user devices.
      if (d.node_hello === null && !d.has_device_token && !d.has_user_client_token && d.has_agent_token) return false
      return true
    })
    return { devices: rows.map((d) => {
      const role: 'device' | 'client' = d.node_hello !== null || d.has_device_token ? 'device' : 'client'
      const clientKind = typeof d.info?.client?.kind === 'string' ? d.info.client.kind : undefined
      // Prefer the freshest live `node.hello` version (updated on reconnect after in-place upgrade)
      // before falling back to pairing-time `devices.info`.
      const appVersion =
        cleanDeviceVersion(d.node_hello?.device?.app?.version) ??
        cleanDeviceVersion(d.node_hello?.meta?.['appVersion']) ??
        cleanDeviceVersion(d.info?.app?.version) ??
        cleanDeviceVersion(d.info?.client?.version)
      const visibleAgents = deletedBotIds.size === 0
        ? (d.node_hello?.agents ?? [])
        : (d.node_hello?.agents ?? []).filter((a) => {
            if (!a || typeof a !== 'object') return true
            const rec = a as Record<string, unknown>
            return !(rec['kind'] === 'server-bot' && typeof rec['id'] === 'string' && deletedBotIds.has(rec['id']))
          })
      return {
        id: d.id, name: d.name, platform: d.platform, createdAt: d.created_at, revoked: d.revoked_at !== null, online: hub.isOnlineOrReconnecting(d.id),
        role,
        ...(clientKind ? { clientKind } : {}),
        ...(appVersion ? { appVersion } : {}),
        ...(typeof d.last_used_at === 'number' && Number.isFinite(d.last_used_at) ? { lastUsedAt: d.last_used_at } : {}),
        presence: hub.presenceOf(d.id),
        // tools = the node's own declaration (`node.hello`); tiers gate what the Chief may call (bugfix-contract §3.4).
        tools: (d.node_hello?.tools ?? []).map((t) => ({ name: t.name, tier: t.tier, ...(t.description ? { description: t.description } : {}) })),
        agents: visibleAgents,
        ...(d.node_hello?.meta ? { meta: d.node_hello.meta } : {}),
      }
    }) }
  })
  app.post('/api/v1/devices/:id/agents/scan', async (req) => {
    await clientAuth(req, 'read')
    const { id } = parse(IdParam, req.params)
    const b = parse(AgentScanParamsSchema, req.body ?? {})
    return hub.scanDeviceAgents(id, b)
  })
  app.get('/api/v1/devices/:id/agents/scan', async (req) => {
    await clientAuth(req, 'read')
    const { id } = parse(IdParam, req.params)
    const q = (req.query as Record<string, string | undefined> | undefined) ?? {}
    return hub.scanDeviceAgents(id, {
      ...(q['force'] === '1' || q['force'] === 'true' ? { force: true } : {}),
      ...(q['includeMissing'] === '0' || q['includeMissing'] === 'false' ? { includeMissing: false } : {}),
    })
  })
  app.post('/api/v1/devices/:id/agents/enable', async (req) => {
    await clientAuth(req, 'write')
    const { id } = parse(IdParam, req.params)
    const b = parse(AgentSetEnabledParamsSchema, req.body ?? {})
    if (b.ids === undefined && b.add === undefined && b.remove === undefined) {
      throw new ProtocolError('E_VALIDATION', 'specify at least one of ids, add, or remove')
    }
    return hub.setDeviceEnabledAgents(id, b)
  })
  app.get('/api/v1/devices/:id/external-sessions', async (req) => {
    await clientAuth(req)
    const { id } = parse(IdParam, req.params)
    const q = parse(z.object({
      agentId: Id.optional(),
      cwd: z.string().max(4_096).optional(),
      query: z.string().max(500).optional(),
      limit: z.coerce.number().int().min(1).max(500).optional(),
      includeBackgroundPlugins: z.string().optional(),
    }), req.query ?? {})
    return hub.discoverExternalSessions(id, {
      ...(q.agentId !== undefined ? { agentId: q.agentId } : {}),
      ...(q.cwd !== undefined ? { cwd: q.cwd } : {}),
      ...(q.query !== undefined ? { query: q.query } : {}),
      ...(q.limit !== undefined ? { limit: q.limit } : {}),
      ...(q.includeBackgroundPlugins === '1' || q.includeBackgroundPlugins === 'true' ? { includeBackgroundPlugins: true } : {}),
    })
  })
  app.patch('/api/v1/devices/:id', async (req) => {
    const p = await clientAuth(req, 'write')
    const { id } = parse(IdParam, req.params)
    const b = parse(z.object({ name: z.string().trim().min(1).max(120) }).strict(), req.body ?? {})
    const updated = await hub.auth.renameDevice(p, id, b.name)
    hub.fanout.publishGlobal({
      type: 'device_presence',
      deviceId: id,
      online: hub.isOnlineOrReconnecting(id),
      at: Date.now(),
    })
    return { device: updated }
  })
  app.post('/api/v1/devices/:id/revoke', async (req) => {
    const p = await clientAuth(req, 'full')
    const { id } = parse(IdParam, req.params)
    if (!(await hub.auth.getDevice(id))) throw new ProtocolError('E_NOT_FOUND', 'device not found')
    return { revoked: await hub.auth.revokeDevice(p, id) }
  })
  // ── user-defined proactive rules (P2-1 + recurring interval/daily schedules) ────────────────────────────
  app.get('/api/v1/proactive/rules', async (req) => {
    await clientOrChiefAuth(req, 'read')
    return { rules: (await hub.rules?.list()) ?? [] }
  })
  app.post('/api/v1/proactive/rules', async (req) => {
    const p = await clientOrChiefAuth(req, 'write')
    if (!hub.rules) throw new ProtocolError('E_UNSUPPORTED_METHOD', 'rules are not configured')
    const rule = await hub.rules.create((req.body ?? {}) as never)
    await hub.auth.audit(p, 'rule.create', 'rule', rule.id, { triggerKind: rule.triggerKind, name: rule.name })
    return { rule }
  })
  app.patch('/api/v1/proactive/rules/:id', async (req) => {
    const p = await clientOrChiefAuth(req, 'write')
    if (!hub.rules) throw new ProtocolError('E_UNSUPPORTED_METHOD', 'rules are not configured')
    const { id } = parse(z.object({ id: z.string().min(1) }), req.params)
    const rule = await hub.rules.update(id, (req.body ?? {}) as never)
    await hub.auth.audit(p, 'rule.update', 'rule', rule.id, { enabled: rule.enabled })
    return { rule }
  })
  app.delete('/api/v1/proactive/rules/:id', async (req) => {
    const p = await clientOrChiefAuth(req, 'write')
    if (!hub.rules) throw new ProtocolError('E_UNSUPPORTED_METHOD', 'rules are not configured')
    const { id } = parse(z.object({ id: z.string().min(1) }), req.params)
    const ok = await hub.rules.remove(id)
    if (ok) await hub.auth.audit(p, 'rule.delete', 'rule', id, {})
    return { ok }
  })
  app.get('/api/v1/proactive/rules/preview', async (req) => {
    await clientOrChiefAuth(req, 'read')
    const q = (req.query ?? {}) as Record<string, string | undefined>
    const tz = (await hub.proactivity?.get().catch(() => undefined))?.timezone ?? 'Asia/Shanghai'
    return { preview: (await hub.rules?.preview(q['id'], { timezone: tz })) ?? [] }
  })

  // ── server-managed conditional self-wake watchers (sandboxed read-only checkers + scoped trigger) ───────
  app.get('/api/v1/watchers', async (req) => {
    await clientOrChiefAuth(req, 'read')
    return { watchers: (await hub.watchers?.list()) ?? [] }
  })
  app.post('/api/v1/watchers', async (req) => {
    const p = await clientOrChiefAuth(req, 'write')
    if (!hub.watchers) throw new ProtocolError('E_UNSUPPORTED_METHOD', 'watchers are not configured')
    const createdBy = p.kind === 'token' && p.agent === true ? 'chief' : 'user'
    const res = await hub.watchers.create({ ...((req.body ?? {}) as Record<string, unknown>), createdBy } as never)
    await hub.auth.audit(p, 'watcher.create', 'watcher', res.watcher.id, {
      name: res.watcher.name,
      evaluatorKind: res.watcher.evaluatorKind,
      everyMinutes: res.watcher.everyMinutes,
    })
    return res
  })
  app.get('/api/v1/watchers/:id', async (req) => {
    await clientOrChiefAuth(req, 'read')
    if (!hub.watchers) throw new ProtocolError('E_UNSUPPORTED_METHOD', 'watchers are not configured')
    const { id } = parse(z.object({ id: z.string().min(1) }), req.params)
    const watcher = await hub.watchers.get(id)
    if (!watcher) throw new ProtocolError('E_NOT_FOUND', 'watcher not found')
    return { watcher, runs: await hub.watchers.listRuns(id, 20) }
  })
  app.patch('/api/v1/watchers/:id', async (req) => {
    const p = await clientOrChiefAuth(req, 'write')
    if (!hub.watchers) throw new ProtocolError('E_UNSUPPORTED_METHOD', 'watchers are not configured')
    const { id } = parse(z.object({ id: z.string().min(1) }), req.params)
    const res = await hub.watchers.update(id, (req.body ?? {}) as never)
    await hub.auth.audit(p, 'watcher.update', 'watcher', res.watcher.id, { enabled: res.watcher.enabled })
    return res
  })
  app.delete('/api/v1/watchers/:id', async (req) => {
    const p = await clientOrChiefAuth(req, 'write')
    if (!hub.watchers) throw new ProtocolError('E_UNSUPPORTED_METHOD', 'watchers are not configured')
    const { id } = parse(z.object({ id: z.string().min(1) }), req.params)
    const ok = await hub.watchers.remove(id)
    if (ok) await hub.auth.audit(p, 'watcher.delete', 'watcher', id, {})
    return { ok }
  })
  app.post('/api/v1/watchers/:id/run', async (req) => {
    const p = await clientOrChiefAuth(req, 'write')
    if (!hub.watchers) throw new ProtocolError('E_UNSUPPORTED_METHOD', 'watchers are not configured')
    const { id } = parse(z.object({ id: z.string().min(1) }), req.params)
    const b = parse(z.object({ dryRun: z.boolean().default(false) }), req.body ?? {})
    const res = await hub.watchers.runNow(id, { dryRun: b.dryRun })
    await hub.auth.audit(p, 'watcher.run', 'watcher', id, { dryRun: b.dryRun, outcome: res.run.outcome, woke: res.run.woke })
    return res
  })
  app.get('/api/v1/watchers/:id/runs', async (req) => {
    await clientOrChiefAuth(req, 'read')
    if (!hub.watchers) throw new ProtocolError('E_UNSUPPORTED_METHOD', 'watchers are not configured')
    const { id } = parse(z.object({ id: z.string().min(1) }), req.params)
    const q = parse(z.object({ limit: z.coerce.number().int().min(1).max(100).default(20) }), req.query ?? {})
    return { runs: await hub.watchers.listRuns(id, q.limit) }
  })
  /** Restricted self-wake trigger for a registered watcher (scoped `X-Watcher-Token` OR Chief/write token; zero extra privileges). */
  app.post('/api/v1/watchers/:id/trigger', async (req) => {
    rest.hit(req.ip)
    if (!hub.watchers) throw new ProtocolError('E_UNSUPPORTED_METHOD', 'watchers are not configured')
    const { id } = parse(z.object({ id: z.string().min(1) }), req.params)
    const watcherTok = typeof req.headers['x-watcher-token'] === 'string' ? req.headers['x-watcher-token'].trim() : undefined
    let privileged = false
    if (!watcherTok) {
      await clientOrChiefAuth(req, 'write')
      privileged = true
    }
    const b = parse(z.object({
      title: z.string().trim().min(1).max(200).optional(),
      summary: z.string().trim().min(1).max(2_000),
      dedupeKey: z.string().trim().min(1).max(200).optional(),
      data: z.record(z.string(), z.unknown()).optional(),
    }), req.body ?? {})
    return hub.watchers.triggerExternal(id, {
      ...(b.title !== undefined ? { title: b.title } : {}),
      summary: b.summary,
      ...(b.dedupeKey !== undefined ? { dedupeKey: b.dedupeKey } : {}),
      ...(b.data !== undefined ? { data: b.data } : {}),
    }, { triggerToken: watcherTok, privileged })
  })

  // ── proactive wake policy (P0-2/P0-3) ───────────────────────────────────────────────────────────────────
  app.get('/api/v1/proactivity', async (req) => {
    rest.hit(req.ip)
    const p = await hub.auth.authenticate(bearerOf(req), req.ip, { allowAgent: true })
    if (p.kind === 'token' && p.role !== 'client') throw new ProtocolError('E_FORBIDDEN', 'a client, agent, or admin token is required')
    principalOf.set(req, p)
    if (!hub.proactivity) return { settings: null }
    return { settings: await hub.proactivity.get() }
  })
  app.patch('/api/v1/proactivity', async (req) => {
    await clientAuth(req, 'write')
    if (!hub.proactivity) throw new ProtocolError('E_UNSUPPORTED_METHOD', 'proactivity is not configured')
    const b = parse(z.object({
      enabled: z.boolean().optional(),
      timezone: z.string().min(1).max(80).refine(isValidTimezone, 'invalid timezone').optional(),
      quietEnabled: z.boolean().optional(),
      quietStart: z.string().regex(HHMM_RE).optional(),
      quietEnd: z.string().regex(HHMM_RE).optional(),
      quietMinPriority: z.number().int().min(0).max(100).optional(),
      quietHours: z.object({
        enabled: z.boolean().optional(),
        start: z.string().regex(HHMM_RE).optional(),
        end: z.string().regex(HHMM_RE).optional(),
        timezone: z.string().min(1).max(80).refine(isValidTimezone, 'invalid timezone').optional(),
        categories: z.object({
          reports: z.boolean().optional(),
          proactive: z.boolean().optional(),
          approval: z.boolean().optional(),
          urgent: z.boolean().optional(),
        }).optional(),
        onEnd: z.enum(['digest', 'drop']).optional(),
      }).optional(),
      maxWakesPerDay: z.number().int().min(0).max(500).optional(),
      maxModelTurnsPerDay: z.number().int().min(0).max(500).optional(),
      acceptanceReplyTimeoutHours: z.number().int().min(ACCEPTANCE_REPLY_TIMEOUT_MIN_HOURS).max(ACCEPTANCE_REPLY_TIMEOUT_MAX_HOURS).optional(),
      kinds: z.record(z.string(), z.object({ enabled: z.boolean().optional(), cooldownSec: z.number().int().min(0).max(86_400).optional(), leadMin: z.number().int().min(0).max(10_080).optional() })).optional(),
      briefs: z.record(z.string(), z.object({ enabled: z.boolean().optional(), time: z.string().regex(HHMM_RE).optional(), weekday: z.number().int().min(0).max(6).optional(), dayOfMonth: z.union([z.literal('last'), z.number().int().min(1).max(28)]).optional() })).optional(),
    }), req.body ?? {})
    const { kinds, briefs, quietHours, ...rest } = b
    const s = await hub.proactivity.update({
      ...rest,
      ...(quietHours ? { quietHours } : {}),
      ...(kinds ? { kinds } : {}),
      ...(briefs ? { briefs } : {}),
    })
    if (b.acceptanceReplyTimeoutHours !== undefined) {
      await sweepStaleAcceptances(
        {
          db: hub.db,
          ...(hub.notifications ? { notifications: hub.notifications } : {}),
          proactivity: hub.proactivity,
          log,
        },
        nowFn(),
      )
    }
    return { settings: s }
  })

  // ── user notifications (P0-4) ──────────────────────────────────────────────────────────────────────────
  app.get('/api/v1/notifications', async (req) => {
    await clientAuth(req)
    if (!hub.notifications) return { notifications: [], unread: 0 }
    const q = (req.query ?? {}) as Record<string, string | undefined>
    return hub.notifications.list({ unreadOnly: q['status'] === 'unread', limit: Number(q['limit'] ?? 50) || 50 })
  })
  app.post('/api/v1/notifications/:id/read', async (req) => {
    await clientAuth(req, 'write')
    const { id } = parse(z.object({ id: z.coerce.number().int().positive() }), req.params)
    return { ok: !!(await hub.notifications?.read(id)) }
  })
  app.post('/api/v1/notifications/:id/dismiss', async (req) => {
    await clientAuth(req, 'write')
    const { id } = parse(z.object({ id: z.coerce.number().int().positive() }), req.params)
    return { ok: !!(await hub.notifications?.dismiss(id)) }
  })
  app.post('/api/v1/notifications/read-all', async (req) => {
    await clientAuth(req, 'write')
    return { read: (await hub.notifications?.readAll()) ?? 0 }
  })
  app.get('/api/v1/reminders/reads', async (req) => {
    await clientAuth(req)
    return { reads: (await hub.notifications?.listReminderReads()) ?? {} }
  })
  app.post('/api/v1/reminders/reads', async (req) => {
    await clientAuth(req, 'write')
    const b = parse(z.object({ keys: z.array(z.string().min(1).max(240)).min(1).max(200) }), req.body ?? {})
    const count = (await hub.notifications?.markReminderReads(b.keys)) ?? 0
    return { ok: true, count }
  })

  // ── reminders (2026-11-23): server-owned time-based alerts ───────────────────────────────────────────────
  app.get('/api/v1/reminders', async (req) => {
    await clientAuth(req)
    if (!hub.reminders) return { reminders: [] }
    const q = (req.query ?? {}) as Record<string, string | undefined>
    const limit = Math.min(Math.max(Number(q['limit'] ?? 50) || 50, 1), 200)
    if (q['due'] === '1' || q['due'] === 'true') return { reminders: await hub.reminders.due(limit), now: Date.now() }
    const status = q['status'] === 'pending' || q['status'] === 'fired' || q['status'] === 'cancelled' ? q['status'] : undefined
    return { reminders: await hub.reminders.list({ ...(status ? { status } : {}), limit }) }
  })
  app.post('/api/v1/reminders/:id/cancel', async (req) => {
    const p = await clientAuth(req, 'write')
    if (!hub.reminders) throw new ProtocolError('E_UNSUPPORTED_METHOD', 'reminders are not configured')
    const { id } = parse(z.object({ id: Id }), req.params)
    const reminder = await hub.reminders.cancel(id)
    if (!reminder) throw new ProtocolError('E_NOT_FOUND', 'reminder not found')
    await hub.auth.audit(p, 'reminder.cancel', 'reminder', id, { status: reminder.status })
    return { reminder }
  })
  app.post('/api/v1/reminders/:id/ack', async (req) => {
    const p = await clientAuth(req, 'write')
    if (!hub.reminders) throw new ProtocolError('E_UNSUPPORTED_METHOD', 'reminders are not configured')
    const { id } = parse(z.object({ id: Id }), req.params)
    const reminder = await hub.reminders.ack(id)
    if (!reminder) throw new ProtocolError('E_NOT_FOUND', 'reminder not found')
    await hub.auth.audit(p, 'reminder.ack', 'reminder', id, { status: reminder.status })
    return { reminder }
  })

  app.get('/api/v1/agents', async (req) => {
    await clientAuth(req)
    const [r, prefs, orgSnap, regBots, deletedBotIds] = await Promise.all([
      hub.db.query<{ id: string; name: string; node_hello: { agents?: Record<string, unknown>[]; meta?: Record<string, unknown> } | null }>(`SELECT id, name, node_hello FROM devices WHERE revoked_at IS NULL ORDER BY created_at, id`),
      hub.agentPreferences.listAll(),
      hub.botOrg ? hub.botOrg.getOrgSnapshot().catch(() => undefined) : Promise.resolve(undefined),
      hub.botRegistry ? hub.botRegistry.listBots({ includeDeleted: false }).catch(() => []) : Promise.resolve([]),
      hub.botRegistry ? hub.botRegistry.listDeletedBotIds().catch(() => new Set<string>()) : Promise.resolve(new Set<string>()),
    ])
    const prefByKey = new Map(prefs.map((p) => [`${p.deviceId}\u0000${p.agentId}`, p]))
    const devRowById = new Map(r.rows.map((d) => [d.id, d]))
    const regById = new Map(regBots.map((b) => [b.id, b]))
    const orgRoleById = new Map<string, string>()
    for (const m of orgSnap?.members ?? []) {
      const summary = m.summary?.trim() || m.roleLines?.[0]?.trim()
      if (summary) orgRoleById.set(m.id, summary)
    }
    const dshOwnerCandidates = new Set(regBots.filter(b => b.kind === 'project').map(b => b.id))
    const runtimeOwnersByDevice = new Map(await Promise.all(r.rows
      .filter(d => dshOwnerCandidates.size > 0 && d.node_hello?.agents?.some(a => a['kind'] === 'server-bot'))
      .map(async d => [d.id, await hub.botRegistry?.dshOwners(d.id).catch(() => undefined)] as const)))
    const seenBotIds = new Set<string>()
    const out: Record<string, unknown>[] = []
    for (const d of r.rows) {
      for (const a of d.node_hello?.agents ?? []) {
        const aid = typeof a['id'] === 'string' ? a['id'] : ''
        const kind = typeof a['kind'] === 'string' ? a['kind'] : ''
        if (kind === 'server-bot' && aid && deletedBotIds.has(aid)) continue
        const logicalOwner = kind === 'server-bot' ? runtimeOwnersByDevice.get(d.id)?.get(aid) : undefined
        if (logicalOwner && dshOwnerCandidates.has(logicalOwner)) continue
        const isBotKind = kind === 'super' || kind === 'server-bot'
        const regId = kind === 'super' ? 'chief' : aid
        const reg = isBotKind && regId ? regById.get(regId) : undefined
        if (isBotKind && regId) {
          if (seenBotIds.has(regId)) continue
          seenBotIds.add(regId)
        }
        const isExternal = reg?.executorKind === 'external-mcp'
        const effDeviceId = isExternal ? '' : (reg?.hostDeviceId ?? d.id)
        const effDeviceRow = effDeviceId ? (devRowById.get(effDeviceId) ?? d) : undefined
        const effPrefAgentId = reg?.hostAgentId ?? aid
        const pref = (effDeviceId && effPrefAgentId ? prefByKey.get(`${effDeviceId}\u0000${effPrefAgentId}`) : undefined)
          ?? (aid ? prefByKey.get(`${d.id}\u0000${aid}`) : undefined)
        const mergedModel = reg?.model ?? pref?.model
        const mergedEffort = reg?.effort ?? pref?.effort
        const hasPref = Boolean(pref?.permissionMode || pref?.modeId || mergedModel || mergedEffort)
        const baseCaps = a['capabilities'] && typeof a['capabilities'] === 'object' ? (a['capabilities'] as Partial<AgentCapabilities>) : undefined
        const effDecl = !isExternal && reg && reg.executorKind !== 'dsh-builtin'
          ? effDeviceRow?.node_hello?.agents?.find((x) => x['id'] === (reg.hostAgentId ?? aid))
          : undefined
        const effCaps: Partial<AgentCapabilities> | undefined = isExternal
          ? { fork: 'none', ask: ['digest'], steer: false, queue: { supported: true, durable: true }, withdraw: false, discover: false, mcpServers: true }
          : (effDecl?.['capabilities'] && typeof effDecl['capabilities'] === 'object'
              ? (effDecl['capabilities'] as Partial<AgentCapabilities>)
              : baseCaps)
        const extReady = isExternal
          && Boolean(reg?.externalConnector?.mcpToken?.active)
          && reg?.externalConnector?.lastWakeState !== 'revoked'
          && reg?.runtimeHealth !== 'circuit_open'
          && reg?.status === 'active'
        const effOnline = isExternal ? extReady : hub.isOnlineOrReconnecting(effDeviceId)
        const effDeclState = typeof effDecl?.['state'] === 'string' ? effDecl['state'] : undefined
        const baseState = typeof a['state'] === 'string' ? a['state'] : 'ready'
        const effState = reg?.status === 'disabled'
          ? 'offline'
          : (reg?.runtimeHealth === 'circuit_open' || reg?.circuitBreaker?.open === true)
            ? 'unavailable'
            : !effOnline
              ? 'offline'
              : effDeclState
                ? (effDeclState === 'needs_login' && reg?.executorAuth?.configured === true ? 'ready' : effDeclState)
                : (isExternal ? 'ready' : baseState)
        const declaredRole = typeof a['role'] === 'string' && a['role'].trim() ? a['role'].trim() : undefined
        const botRole = reg
          ? (reg.role !== null && reg.role !== undefined ? reg.role : (orgRoleById.get(aid) ?? declaredRole))
          : (kind === 'server-bot' && aid ? (orgRoleById.get(aid) ?? declaredRole) : declaredRole)
        const baseEngine = a['engine'] && typeof a['engine'] === 'object' ? (a['engine'] as Record<string, unknown>) : undefined
        const mergedEngine = reg
          ? {
              ...(baseEngine ?? {}),
              ...(reg.executorEngine ? { runtime: reg.executorEngine } : (isExternal ? { runtime: 'external' } : {})),
              ...(reg.model ? { model: reg.model } : {}),
            }
          : baseEngine
        out.push({
          ...a,
          ...(reg ? { name: reg.name } : {}),
          ...(botRole !== undefined ? { role: botRole } : {}),
          ...(reg?.instructions !== undefined && reg.instructions !== null ? { instructions: reg.instructions } : {}),
          ...(reg?.color ? { color: reg.color } : {}),
          ...(reg ? {
            botId: reg.id,
            botStatus: reg.status,
            executionMode: reg.executionMode,
            executorKind: reg.executorKind,
            executorEngine: reg.executorEngine,
            hostDeviceId: reg.hostDeviceId,
            hostAgentId: reg.hostAgentId,
            primarySessionId: reg.primarySessionId,
            permissionMode: reg.permissionMode ?? 'full',
            ...(reg.permissionModeId ? { permissionModeId: reg.permissionModeId } : {}),
            ...(reg.executionStance ? { executionStance: reg.executionStance } : {}),
            ...(reg.projectId ? { projectId: reg.projectId } : {}),
            ...(reg.runtimeHealth ? { runtimeHealth: reg.runtimeHealth } : {}),
            ...(reg.circuitBreaker ? { circuitBreaker: reg.circuitBreaker } : {}),
            ...(reg.followChiefConfig !== undefined ? { followChiefConfig: reg.followChiefConfig } : {}),
            ...(reg.inheritedFromChief !== undefined ? { inheritedFromChief: reg.inheritedFromChief } : {}),
          } : {}),
          ...(mergedEngine ? { engine: mergedEngine } : {}),
          ...(effCaps ? { capabilities: effCaps } : {}),
          ...(reg ? { state: effState } : {}),
          delivery: deliveryCapabilitiesOf(effCaps),
          ...(reg ? { defaultPermission: reg.permissionMode ?? 'full' } : (pref?.permissionMode ? { defaultPermission: pref.permissionMode } : {})),
          ...(hasPref ? {
            preferences: {
              ...(pref?.permissionMode ? { permissionMode: pref.permissionMode } : {}),
              ...(pref?.modeId ? { modeId: pref.modeId } : {}),
              ...(mergedModel ? { model: mergedModel } : {}),
              ...(mergedEffort ? { effort: mergedEffort } : {}),
              updatedAt: Math.max(pref?.updatedAt ?? 0, reg?.updatedAt ?? 0),
            },
          } : {}),
          deviceId: effDeviceId,
          deviceName: isExternal ? '外部 Bot (Routine Webhook)' : (effDeviceRow?.name ?? d.name),
          deviceOnline: effOnline,
          ...(!isExternal && effDeviceRow?.node_hello?.meta ? { deviceMeta: effDeviceRow.node_hello.meta } : {}),
        })
      }
    }
    // Include active server-registered non-external Bots whose declaration is not currently in any `node_hello`,
    // including built-in system worker bots (`monitor` / `reporter`) once a host device (e.g. Chief's or a custom CLI/ACP host) is bound.
    for (const reg of regBots) {
      const isSystemWorker = reg.kind === 'monitor' || reg.kind === 'reporter'
      if (seenBotIds.has(reg.id) || reg.kind === 'external') continue
      if (!reg.primarySessionId && !(isSystemWorker && Boolean(reg.hostDeviceId))) continue
      const isExternal = reg.executorKind === 'external-mcp'
      const effDeviceId = isExternal ? '' : (reg.hostDeviceId ?? '')
      const effDeviceRow = effDeviceId ? devRowById.get(effDeviceId) : undefined
      const extReady = isExternal
        && Boolean(reg.externalConnector?.mcpToken?.active)
        && reg.externalConnector?.lastWakeState !== 'revoked'
        && reg.runtimeHealth !== 'circuit_open'
        && reg.status === 'active'
      const effOnline = isExternal ? extReady : (effDeviceId ? hub.isOnlineOrReconnecting(effDeviceId) : false)
      const effDecl = !isExternal && (reg.executorKind !== 'dsh-builtin' || reg.kind === 'project')
        ? effDeviceRow?.node_hello?.agents?.find((x) => x['id'] === (reg.hostAgentId ?? reg.id))
        : undefined
      const effCaps: Partial<AgentCapabilities> = isExternal
        ? { fork: 'none', ask: ['digest'], steer: false, queue: { supported: true, durable: true }, withdraw: false, discover: false, mcpServers: true }
        : (effDecl?.['capabilities'] && typeof effDecl['capabilities'] === 'object'
            ? (effDecl['capabilities'] as Partial<AgentCapabilities>)
            : { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false } })
      const effDeclState = typeof effDecl?.['state'] === 'string' ? effDecl['state'] : undefined
      const effState = reg.status === 'disabled'
        ? 'offline'
        : (reg.runtimeHealth === 'circuit_open' || reg.circuitBreaker?.open === true)
          ? 'unavailable'
          : !effOnline
            ? 'offline'
            : (effDeclState === 'needs_login' && reg.executorAuth?.configured === true ? 'ready' : (effDeclState ?? 'ready'))
      const pref = effDeviceId ? prefByKey.get(`${effDeviceId}\u0000${reg.hostAgentId ?? reg.id}`) : undefined
      const mergedModel = reg.model ?? pref?.model
      const mergedEffort = reg.effort ?? pref?.effort
      const hasPref = Boolean(mergedModel || mergedEffort)
      out.push({
        id: reg.id,
        botId: reg.id,
        name: reg.name,
        kind: reg.kind === 'chief' ? 'super' : 'server-bot',
        ...(reg.role !== null && reg.role !== undefined ? { role: reg.role } : {}),
        ...(reg.instructions !== null && reg.instructions !== undefined ? { instructions: reg.instructions } : {}),
        ...(reg.color ? { color: reg.color } : {}),
        botStatus: reg.status,
        executionMode: reg.executionMode,
        executorKind: reg.executorKind,
        executorEngine: reg.executorEngine,
        hostDeviceId: reg.hostDeviceId,
        hostAgentId: reg.hostAgentId,
        primarySessionId: reg.primarySessionId,
        permissionMode: reg.permissionMode ?? 'full',
        ...(reg.permissionModeId ? { permissionModeId: reg.permissionModeId } : {}),
        ...(reg.executionStance ? { executionStance: reg.executionStance } : {}),
        defaultPermission: reg.permissionMode ?? 'full',
        ...(reg.projectId ? { projectId: reg.projectId } : {}),
        ...(reg.runtimeHealth ? { runtimeHealth: reg.runtimeHealth } : {}),
        ...(reg.circuitBreaker ? { circuitBreaker: reg.circuitBreaker } : {}),
        ...(reg.followChiefConfig !== undefined ? { followChiefConfig: reg.followChiefConfig } : {}),
        ...(reg.inheritedFromChief !== undefined ? { inheritedFromChief: reg.inheritedFromChief } : {}),
        state: effState,
        engine: { runtime: reg.executorEngine ?? (isExternal ? 'external' : 'dsh'), ...(mergedModel ? { model: mergedModel } : {}) },
        capabilities: effCaps,
        delivery: deliveryCapabilitiesOf(effCaps),
        ...(hasPref ? {
          preferences: {
            ...(mergedModel ? { model: mergedModel } : {}),
            ...(mergedEffort ? { effort: mergedEffort } : {}),
            updatedAt: reg.updatedAt,
          },
        } : {}),
        deviceId: effDeviceId,
        deviceName: isExternal ? '外部 Bot (Routine Webhook)' : (effDeviceRow?.name ?? (reg.executionMode === 'server' ? 'Server' : 'Local')),
        deviceOnline: effOnline,
        ...(!isExternal && effDeviceRow?.node_hello?.meta ? { deviceMeta: effDeviceRow.node_hello.meta } : {}),
      })
    }
    return { agents: out }
  })
/** `?deviceId=` disambiguates agent ids, which are device-local (`codex` exists on several devices). */
const CatalogQuery = z.object({ deviceId: Id.optional() })
  /** Durable per-agent preferences (permission / native mode / model / effort). */
  app.get('/api/v1/agents/:id/preferences', async (req) => {
    await clientAuth(req)
    const { id } = parse(IdParam, req.params)
    const q = parse(CatalogQuery, req.query)
    return { preferences: await hub.getAgentPreferences(id, q.deviceId) }
  })
  app.patch('/api/v1/agents/:id/preferences', async (req) => {
    const p = await clientAuth(req, 'write')
    const { id } = parse(IdParam, req.params)
    const q = parse(CatalogQuery, req.query)
    const b = parse(PatchAgentPreferencesBody, req.body ?? {})
    const preferences = await hub.patchAgentPreferences(id, b, q.deviceId)
    const fields = Object.keys(b).filter((k) => (b as Record<string, unknown>)[k] !== undefined)
    await hub.auth.audit(p, 'agent.preferences', 'agent', `${preferences.deviceId}:${preferences.agentId}`, { fields })
    return { preferences }
  })
  /** Real model/effort catalogue of one agent, read from its device and cached for 60 s (bugfix-contract §3.1). */
  app.get('/api/v1/agents/:id/catalog', async (req) => {
    await clientAuth(req)
    const { id } = parse(IdParam, req.params)
    const q = parse(CatalogQuery, req.query)
    return { catalog: await hub.agentCatalog(id, q.deviceId) }
  })
  /** Re-probe CLI sign-in / readiness on the agent's device and publish updated state immediately. */
  app.post('/api/v1/agents/:id/recheck', async (req) => {
    await clientAuth(req)
    const { id } = parse(IdParam, req.params)
    const q = parse(CatalogQuery, req.query)
    return hub.recheckAgent(id, q.deviceId)
  })
  /** Adaptive `/` commands and modes exposed by one agent (cached 60 s per device + agent + cwd). */
  app.get('/api/v1/agents/:id/commands', async (req) => {
    await clientAuth(req)
    const { id } = parse(IdParam, req.params)
    const q = parse(CommandsQuery, req.query)
    return hub.agentCommands(id, { ...(q.deviceId !== undefined ? { deviceId: q.deviceId } : {}), ...(q.cwd !== undefined ? { cwd: q.cwd } : {}) })
  })
  /** Cross-session approvals/questions, derived from durable state so it survives a restart (bugfix-contract §3.3). */
  app.get('/api/v1/inbox', async (req) => {
    await clientAuth(req)
    const q = parse(InboxQuery, req.query)
    return { items: await hub.store.inbox(q.limit) }
  })

  // ── bots (2026-11-22 bot round) ────────────────────────────────────────────────────────────────────────
  /**
   * Create one Bot on the single online Bot host and open its one permanent conversation. A creation is a side effect, so
   * the audit row is written even when opening the conversation fails afterwards (the runtime object already exists).
   */
  app.post('/api/v1/bots', async (req, reply) => {
    const p = await clientAuth(req, 'write')
    const b = parse(BotCreateParamsSchema, req.body ?? {})
    const r = await hub.createBot(b)
    await hub.auth.audit(p, 'bot.create', 'agent', r.agent.id, { name: b.name, sessionId: r.session.id, ...(b.model !== undefined ? { model: b.model } : {}) })
    void reply.status(201)
    return r
  })
  // ── Super Agent headless browser (2026-11-24) ─────────────────────────────────────────────────────────
  /** Login state of the persistent headless browser: cookie counts by domain only, never values. */
  app.get('/api/v1/browser/status', async (req) => {
    await clientAuth(req, 'full')
    if (!chief) throw new ProtocolError('E_UNSUPPORTED_METHOD', 'the Chief browser is not available')
    return chief.browser.loginStatus()
  })
  /**
   * Bootstrap/refresh the browser login by importing cookies exported from a signed-in desktop browser.
   * Values are written only into the server profile; the response reports the count.
   */
  app.post('/api/v1/browser/cookies', async (req) => {
    const p = await clientAuth(req, 'full')
    if (!chief) throw new ProtocolError('E_UNSUPPORTED_METHOD', 'the Chief browser is not available')
    const cookie = z.object({
      name: z.string().min(1).max(200), value: z.string().max(20_000), domain: z.string().min(1).max(300),
      path: z.string().max(500).optional(), expires: z.number().optional(), httpOnly: z.boolean().optional(),
      secure: z.boolean().optional(), sameSite: z.enum(['Strict', 'Lax', 'None']).optional(),
    })
    const body = parse(z.object({ cookies: z.array(cookie).min(1).max(500) }), req.body ?? {})
    const r = await chief.browser.importCookies(body.cookies)
    await hub.auth.audit(p, 'browser.cookies', 'browser', null, { count: r.imported })
    return r
  })

  /** The chief + every Bot with the id of its (single) unarchived conversation. */
  app.get('/api/v1/bots', async (req) => {
    await clientAuth(req)
    return { bots: await hub.listBots() }
  })

  /**
   * Delete one Bot (`DELETE /api/v1/bots/:agentId`, optional `?deviceId=`). Only `server-bot` agents may be deleted;
   * the runtime object is removed on the device and the Bot's conversation is archived. The built-in Chief is refused.
   */
  app.delete('/api/v1/bots/:agentId', async (req) => {
    const p = await clientAuth(req, 'write')
    const agentId = parse(z.object({ agentId: Id }), req.params).agentId
    const q = parse(DeleteBotQuery, req.query)
    const r = await hub.deleteBot({ agentId, ...(q.deviceId !== undefined ? { deviceId: q.deviceId } : {}) })
    await hub.auth.audit(p, 'bot.delete', 'agent', agentId, { deviceId: q.deviceId })
    return r
  })

  // ── built-in bot rules (信息源Bot / 简报Bot custom prompt configuration) ─────────────────────────────
  const getBuiltinBotRules = (): BuiltinBotRulesService => {
    if (!hub.builtinBotRules) hub.builtinBotRules = new BuiltinBotRulesService({ db: hub.db, ...(chiefNow ? { now: chiefNow } : {}) })
    return hub.builtinBotRules
  }
  app.get('/api/v1/builtin-bots/rules', async (req) => {
    await clientAuth(req)
    return { rules: await getBuiltinBotRules().getAll() }
  })
  app.put('/api/v1/builtin-bots/:bot/rules', async (req) => {
    const p = await clientAuth(req, 'write')
    const { bot } = parse(z.object({ bot: BuiltinBotKeySchema }), req.params)
    const body = parse(BuiltinBotRulePatchSchema, req.body ?? {})
    const actor = p.kind === 'token' ? p.tokenId : 'admin'
    const rule = await getBuiltinBotRules().update(bot, body, actor)
    await hub.auth.audit(p, 'builtin_bot.rules.update', 'builtin_bot', bot, {
      enabled: rule.enabled,
      promptChars: rule.prompt.length,
    })
    return { rule }
  })

  // ── daily token usage analytics (system vs work agents, separated & combined) ────────────────────────
  const TokenUsageQuery = z.object({
    days: z.coerce.number().int().min(1).max(90).default(14),
    tz: z.string().min(1).max(80).optional(),
  })
  app.get('/api/v1/analytics/tokens', async (req) => {
    await clientAuth(req)
    const q = parse(TokenUsageQuery, req.query ?? {})
    if (q.tz !== undefined && !isValidTimezone(q.tz)) {
      throw new ProtocolError('E_VALIDATION', `invalid timezone: ${q.tz}`)
    }
    return queryDailyTokenUsage(hub.db, hub.cfg, {
      days: q.days,
      ...(q.tz !== undefined ? { timezone: q.tz } : {}),
      ...(chiefNow ? { now: chiefNow() } : {}),
    })
  })

  // ── sessions ──────────────────────────────────────────────────────────────────────────────────────────
  app.get('/api/v1/sessions', async (req) => {
    await clientAuth(req)
    const rawQ = (req.query ?? {}) as Record<string, unknown>
    const q = parse(SessionsQuery, {
      ...rawQ,
      ...(rawQ['deviceId'] === undefined && rawQ['device_id'] !== undefined ? { deviceId: rawQ['device_id'] } : {}),
      ...(rawQ['agentId'] === undefined && rawQ['agent_id'] !== undefined ? { agentId: rawQ['agent_id'] } : {}),
      ...(rawQ['projectId'] === undefined && rawQ['project_id'] !== undefined ? { projectId: rawQ['project_id'] } : {}),
    })
    return hub.store.list({ deviceId: q.deviceId, agentId: q.agentId, projectId: q.projectId, state: q.state, limit: q.limit, before: q.before, includeHidden: q.hidden === 'true' })
  })
  app.get('/api/v1/sessions/:id', async (req) => { await clientAuth(req); return { session: await hub.store.require(parse(IdParam, req.params).id).then((r) => hub.store.getMeta(r.id)) } })
  /** Mark a session read across devices: persists `last_read_at`, fans out `meta` over SSE, and clears session notifications. */
  app.post('/api/v1/sessions/:id/read', async (req) => {
    await clientAuth(req, 'write')
    const { id } = parse(IdParam, req.params)
    const b = parse(z.object({ readAt: z.number().int().min(0).optional() }), req.body ?? {})
    const session = await hub.store.markRead(id, b.readAt)
    await hub.notifications?.markSessionViewed(id, { agentId: session.agentId })
    return { session }
  })
  /** Rename / switch model, effort, permission or project in place (bugfix-contract §3.2). */
  app.patch('/api/v1/sessions/:id', async (req) => {
    const p = await clientAuth(req, 'write')
    const { id } = parse(IdParam, req.params)
    const b = parse(PatchSessionBody, req.body ?? {})
    try {
      const out = await hub.patchSession(id, b)
      const changed = Object.keys(b).filter((k) => k !== 'whenIdle' && (b as Record<string, unknown>)[k] !== undefined)
      await hub.auth.audit(p, 'session.patch', 'session', id, {
        fields: changed,
        ...(out.deferred ? { deferred: true } : {}),
        ...(b.title !== undefined ? { titleChars: b.title.length } : {}),
      })
      return out
    } catch (e) {
      // the contract maps "the device cannot do this" to a conflict, not to a transport-level 501
      if (e instanceof ProtocolError && e.code === 'E_UNSUPPORTED_METHOD') throw new ProtocolError('E_CONFLICT', 'the device does not support this change', e.details)
      throw e
    }
  })
  app.post('/api/v1/sessions/:id/permissions', async req => {
    const p = await clientAuth(req, 'write')
    const { id } = parse(IdParam, req.params)
    const { permissionMode, whenIdle } = parse(
      z.object({
        permissionMode: z.enum(['read', 'write', 'full']),
        whenIdle: z.boolean().optional(),
      }),
      req.body,
    )
    try {
      const out = await hub.configureSession(id, permissionMode, { ...(whenIdle !== undefined ? { whenIdle } : {}) })
      await hub.auth.audit(p, 'session.patch', 'session', id, {
        fields: ['permissionMode'],
        ...(out.deferred ? { deferred: true } : {}),
      })
      return out
    } catch (e) {
      if (e instanceof ProtocolError && e.code === 'E_UNSUPPORTED_METHOD') throw new ProtocolError('E_CONFLICT', 'the device does not support this change', e.details)
      throw e
    }
  })
  app.get('/api/v1/sessions/:id/commands', async (req) => {
    await clientAuth(req)
    const { id } = parse(IdParam, req.params)
    return hub.sessionCommands(id)
  })
  app.post('/api/v1/sessions/:id/commands', async (req) => {
    const p = await clientAuth(req, 'write')
    const { id } = parse(IdParam, req.params)
    const b = parse(CommandExecBody, req.body ?? {})
    const r = await hub.executeSessionCommand(id, b)
    await hub.auth.audit(p, 'session.command', 'session', id, { command: b.command, ok: r.ok })
    return r
  })
  app.get('/api/v1/sessions/:id/snapshot', async (req) => {
    await clientAuth(req)
    const q = parse(SnapshotQuery, req.query)
    return hub.snapshotSession(parse(IdParam, req.params).id, q.limit, { prefetch: q.prefetch === '1' || q.prefetch === 'true' })
  })
  app.get('/api/v1/sessions/:id/events', async (req) => {
    await clientAuth(req)
    const q = parse(AfterQuery, req.query)
    return hub.store.eventsAfter(parse(IdParam, req.params).id, parseCursor(q.after), q.limit)
  })
  app.get('/api/v1/sessions/:id/history', async (req) => {
    await clientAuth(req)
    const q = parse(HistoryQuery, req.query)
    return hub.store.history(parse(IdParam, req.params).id, q.beforeOrderSeq, q.limit)
  })
  /** Native session fork (a side effect: never auto-retried); a NEW conversation bound to the device's fork. */
  app.post('/api/v1/sessions/:id/fork', async (req, reply) => {
    const p = await clientAuth(req, 'write')
    const { id } = parse(IdParam, req.params)
    const b = parse(z.object({ upToAt: z.number().int().min(0).optional(), upToSeq: z.number().int().min(1).optional() }), req.body ?? {})
    const r = await hub.forkSession(id, b.upToAt, b.upToSeq)
    await hub.auth.audit(p, 'session.fork', 'session', id, { forked: r.session.id })
    void reply.status(201)
    return r
  })
  /** Import an external desktop/CLI session with its full conversation history into AnywhereAI. */
  app.post('/api/v1/sessions/import', async (req, reply) => {
    const p = await clientAuth(req, 'write')
    const b = parse(z.object({
      deviceId: Id,
      agentId: Id,
      engineRef: z.string().min(1).max(500),
      cwd: z.string().max(4_096).optional(),
      title: z.string().max(500).optional(),
      permissionMode: z.enum(['read', 'write', 'full']).optional(),
      sourceStore: z.string().max(100).optional(),
    }), req.body ?? {})
    const r = await hub.importExternalSession(b)
    await hub.auth.audit(p, 'session.import', 'session', r.session.id, { deviceId: b.deviceId, agentId: b.agentId, importedEvents: r.importedEvents, projectId: r.session.projectId ?? null })
    void reply.status(r.alreadyImported ? 200 : 201)
    return r
  })
  /** Incrementally sync new turns written outside AnywhereAI (e.g. in Claude/Codex Desktop) into this session. */
  app.post('/api/v1/sessions/:id/sync-external', async (req) => {
    const p = await clientAuth(req, 'write')
    const { id } = parse(IdParam, req.params)
    const b = parse(z.object({ sourceStore: z.string().max(100).optional() }), req.body ?? {})
    const r = await hub.syncExternalSession(id, b)
    await hub.auth.audit(p, 'session.sync_external', 'session', id, { importedEvents: r.importedEvents, projectId: r.session.projectId ?? null })
    return r
  })

  // ── read-only file access for the inspector panel (session-scoped & device-scoped) ──────────────────────────
  const FileReadQuery = z.object({ path: z.string().min(1).max(4_000), maxBytes: z.coerce.number().int().min(1).max(1_048_576).optional() })
  const FilePathQuery = z.object({ path: z.string().min(1).max(4_000) })
  const FileChunkQuery = z.object({
    path: z.string().min(1).max(4_000),
    offset: z.coerce.number().int().min(0).default(0),
    length: z.coerce.number().int().min(1).max(FILE_CHUNK_MAX_BYTES).default(FILE_CHUNK_DEFAULT_BYTES),
  })
  const FileRawQuery = z.object({
    path: z.string().min(1).max(4_000),
    download: z.enum(['0', '1', 'true', 'false']).optional(),
    ticket: z.string().min(8).max(200).optional(),
  })
  const DownloadTicketBody = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('device'), deviceId: Id, path: z.string().min(1).max(4_000) }).strict(),
    z.object({ kind: z.literal('session'), sessionId: Id, path: z.string().min(1).max(4_000) }).strict(),
    z.object({ kind: z.literal('attachment'), attachmentId: Id }).strict(),
  ])

  const verifyDownloadTicket = async (req: FastifyRequest, ticket: string, resource: string): Promise<Principal> => {
    rest.hit(req.ip)
    const t = hub.downloadTickets.use(ticket, resource)
    if (!t) {
      hub.auth.recordTicketFailure(ticket, req.ip)
      throw new ProtocolError('E_UNAUTHENTICATED', 'invalid or expired download ticket')
    }
    if (t.principal.kind === 'token') {
      const valid = await hub.db.query(
        'SELECT 1 FROM device_tokens dt JOIN devices d ON d.id = dt.device_id WHERE dt.id = $1 AND dt.revoked_at IS NULL AND d.revoked_at IS NULL',
        [t.principal.tokenId],
      )
      if ((valid.rowCount ?? 0) === 0) {
        throw new ProtocolError('E_TOKEN_REVOKED', 'download ticket token has been revoked')
      }
    }
    principalOf.set(req, t.principal)
    return t.principal
  }

  /** Shared raw file streamer with HTTP Range (206), ETag/304, `nosniff`, and sandboxed CSP for both session & device routes. */
  const streamRawFile = async (
    req: FastifyRequest,
    reply: FastifyReply,
    q: z.output<typeof FileRawQuery>,
    ops: {
      stat: (path: string) => Promise<ResultOf<'node.file.stat'>>
      readChunk: (path: string, offset: number, length: number) => Promise<ResultOf<'node.file.read_chunk'>>
    },
  ) => {
    const isDownload = q.download === '1' || q.download === 'true'
    const disposition = isDownload ? 'attachment' : 'inline'
    const maxBytes = isDownload ? FILE_DOWNLOAD_MAX_BYTES : FILE_RAW_MAX_BYTES
    const rangeHeader = typeof req.headers.range === 'string' ? req.headers.range.trim() : ''

    // Size raw chunks to fit comfortably inside the configured WS `AA_MAX_FRAME_BYTES` (accounting for base64 + JSON framing).
    const maxRawForFrame = Math.max(4_096, Math.floor(((hub.cfg.AA_MAX_FRAME_BYTES - 4_096) * 3) / 4))
    const chunkCap = Math.min(FILE_CHUNK_MAX_BYTES, maxRawForFrame)

    let resolvedPath = q.path
    let totalSize = 0
    let mtimeMs = 0
    let mimeType = ''
    let start = 0
    let end = -1
    let partial = false
    let firstChunk: ResultOf<'node.file.read_chunk'> | undefined

    let needsPreStat = false
    let reqStart = 0
    let reqEnd: number | undefined
    let suffixBytes: number | undefined

    if (rangeHeader) {
      const m = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader)
      if (!m) {
        needsPreStat = true
      } else {
        const rawStart = m[1] ?? ''
        const rawEnd = m[2] ?? ''
        if (rawStart === '' && rawEnd === '') {
          needsPreStat = true
        } else if (rawStart === '') {
          const suffix = Number.parseInt(rawEnd, 10)
          if (!Number.isSafeInteger(suffix) || suffix <= 0) {
            needsPreStat = true
          } else {
            suffixBytes = suffix
            needsPreStat = true
          }
        } else {
          reqStart = Number.parseInt(rawStart, 10)
          reqEnd = rawEnd === '' ? undefined : Number.parseInt(rawEnd, 10)
          if (!Number.isSafeInteger(reqStart) || reqStart < 0 || (reqEnd !== undefined && (!Number.isSafeInteger(reqEnd) || reqEnd < reqStart))) {
            needsPreStat = true
          } else {
            partial = true
          }
        }
      }
    }

    if (needsPreStat) {
      const stat = await ops.stat(q.path)
      if (stat.kind !== 'file') {
        throw new ProtocolError('E_VALIDATION', 'path is not a regular file', { path: stat.path, kind: stat.kind })
      }
      resolvedPath = stat.path
      totalSize = stat.size
      mtimeMs = stat.mtimeMs
      mimeType = stat.mimeType || fileMimeTypeForPath(stat.path)
      if (suffixBytes === undefined || totalSize === 0) {
        return reply.status(416).header('content-range', `bytes */${String(totalSize)}`).send()
      }
      start = Math.max(0, totalSize - suffixBytes)
      end = totalSize - 1
      partial = true
    } else {
      // Single-RPC fast path: read the first chunk directly without a redundant pre-flight `node.file.stat` round-trip.
      // `node.file.read_chunk` already returns `path`, `size`, `mtimeMs`, and `eof` in one device/SSH call.
      const firstLen = reqEnd !== undefined ? Math.min(chunkCap, Math.max(1, reqEnd - reqStart + 1)) : chunkCap
      try {
        firstChunk = await ops.readChunk(q.path, reqStart, firstLen)
      } catch (err) {
        if (err instanceof ProtocolError && err.code === 'E_NOT_FOUND') {
          const st = await ops.stat(q.path).catch(() => undefined)
          if (st && st.kind !== 'file') {
            throw new ProtocolError('E_VALIDATION', 'path is not a regular file', { path: st.path, kind: st.kind })
          }
        }
        throw err
      }
      resolvedPath = firstChunk.path || q.path
      totalSize = firstChunk.size
      mtimeMs = firstChunk.mtimeMs
      mimeType = fileMimeTypeForPath(resolvedPath)
      if (partial) {
        if (totalSize === 0 || reqStart < 0 || reqStart >= totalSize) {
          return reply.status(416).header('content-range', `bytes */${String(totalSize)}`).send()
        }
        start = reqStart
        end = reqEnd === undefined ? totalSize - 1 : Math.min(totalSize - 1, reqEnd)
        if (end < start) {
          return reply.status(416).header('content-range', `bytes */${String(totalSize)}`).send()
        }
      } else {
        start = 0
        end = totalSize > 0 ? totalSize - 1 : -1
      }
    }

    const fileName = resolvedPath.split(/[\\/]/).filter(Boolean).pop() || 'file'
    const asciiName = fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'file'
    const etag = `"f-${String(totalSize)}-${String(mtimeMs)}"`
    const encodedPath = encodeURIComponent(resolvedPath)

    const spanLength = end >= start ? (end - start + 1) : 0
    if (spanLength > maxBytes) {
      throw new ProtocolError(
        'E_PAYLOAD_TOO_LARGE',
        isDownload ? 'file exceeds maximum download size limit' : 'requested file slice exceeds preview size limit',
        { size: totalSize, sizeBytes: totalSize, spanLength, maxBytes, reason: 'exceeds_max_bytes' },
      )
    }

    const ifNoneMatch = typeof req.headers['if-none-match'] === 'string' ? req.headers['if-none-match'].trim() : ''
    if (!partial && !isDownload && ifNoneMatch && ifNoneMatch === etag) {
      return reply
        .status(304)
        .header('etag', etag)
        .header('x-file-size', String(totalSize))
        .header('x-file-mtime', String(mtimeMs))
        .header('x-file-path', encodedPath)
        .header('cache-control', 'private, no-cache')
        .send()
    }

    if (spanLength === 0) {
      return reply
        .status(partial ? 206 : 200)
        .header('content-type', mimeType)
        .header('accept-ranges', 'bytes')
        .header('content-length', '0')
        .header('content-disposition', `${disposition}; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(fileName)}`)
        .header('etag', etag)
        .header('x-file-size', String(totalSize))
        .header('x-file-mtime', String(mtimeMs))
        .header('x-file-path', encodedPath)
        .header('cache-control', 'private, no-store')
        .header('x-content-type-options', 'nosniff')
        .header('content-security-policy', "default-src 'none'; sandbox")
        .send(Buffer.alloc(0))
    }

    // Pull the first chunk eagerly BEFORE setting binary headers so device/permission errors become clean JSON HTTP errors.
    if (!firstChunk) {
      const firstLen = Math.min(chunkCap, spanLength)
      firstChunk = await ops.readChunk(resolvedPath, start, firstLen)
    }
    const firstBuf = Buffer.from(firstChunk.contentBase64, 'base64')
    const firstSlice = firstBuf.length > spanLength ? firstBuf.subarray(0, spanLength) : firstBuf
    const singleReply = firstSlice.length >= spanLength || firstChunk.eof
    const responseLen = singleReply ? firstSlice.length : spanLength

    void reply
      .status(partial ? 206 : 200)
      .header('content-type', mimeType)
      .header('accept-ranges', 'bytes')
      .header('content-length', String(responseLen))
      .header('content-disposition', `${disposition}; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(fileName)}`)
      .header('etag', etag)
      .header('x-file-size', String(totalSize))
      .header('x-file-mtime', String(mtimeMs))
      .header('x-file-path', encodedPath)
      .header('cache-control', 'private, no-store')
      .header('x-content-type-options', 'nosniff')
      .header('content-security-policy', "default-src 'none'; sandbox")
    if (partial) {
      void reply.header('content-range', `bytes ${String(start)}-${String(end)}/${String(totalSize)}`)
    }
    if (singleReply) {
      return reply.send(firstSlice)
    }

    // Pipeline up to 3 chunk reads in flight while yielding strictly in offset order so 100 MiB downloads stay fast
    // over WAN links without buffering more than ~1.5 MiB in memory.
    const PIPELINE_DEPTH = 3
    const stream = Readable.from((async function* () {
      yield firstSlice
      let nextOffset = start + firstSlice.length
      let remaining = spanLength - firstSlice.length
      const queue: Array<{ expected: number; promise: Promise<ResultOf<'node.file.read_chunk'>> }> = []
      const enqueue = () => {
        while (remaining > 0 && queue.length < PIPELINE_DEPTH) {
          const len = Math.min(chunkCap, remaining)
          const off = nextOffset
          nextOffset += len
          remaining -= len
          const promise = ops.readChunk(resolvedPath, off, len)
          // Prevent unhandled rejection if an earlier chunk fails or downstream closes early.
          promise.catch(() => undefined)
          queue.push({ expected: len, promise })
        }
      }
      enqueue()
      while (queue.length > 0) {
        const next = queue.shift()!
        const chunk = await next.promise
        if (chunk.size !== totalSize || chunk.mtimeMs !== mtimeMs) {
          throw new ProtocolError('E_CONFLICT', 'file changed while reading', { path: resolvedPath })
        }
        const buf = Buffer.from(chunk.contentBase64, 'base64')
        const piece = buf.length > next.expected ? buf.subarray(0, next.expected) : buf
        if (piece.length === 0) break
        enqueue()
        yield piece
        if (chunk.eof) break
      }
    })())
    return reply.send(stream)
  }

  /** Read one file from the session's device for the right-hand reader. */
  app.get('/api/v1/sessions/:id/files', async (req) => {
    await clientAuth(req)
    const { id } = parse(IdParam, req.params)
    const q = parse(FileReadQuery, req.query)
    return hub.readFile(id, q.path, q.maxBytes)
  })
  /** Stat one file or directory on the session's device (size, mtime, kind, MIME). */
  app.get('/api/v1/sessions/:id/files/stat', async (req) => {
    await clientAuth(req)
    const { id } = parse(IdParam, req.params)
    const q = parse(FilePathQuery, req.query)
    return hub.statFile(id, q.path)
  })
  /** Read one binary range `[offset, offset+length)` from the session's device as base64 (Orca chunked preview). */
  app.get('/api/v1/sessions/:id/files/chunk', async (req) => {
    await clientAuth(req)
    const { id } = parse(IdParam, req.params)
    const q = parse(FileChunkQuery, req.query)
    return hub.readFileChunk(id, q.path, q.offset, q.length)
  })
  /** Issue a short-lived, resource-bound download ticket after pre-flight checking online status, permissions, and 100 MiB cap. */
  app.post('/api/v1/files/download-ticket', async (req, reply) => {
    const p = await clientAuth(req, 'read')
    const b = parse(DownloadTicketBody, req.body)
    void reply.header('cache-control', 'no-store')
    if (b.kind === 'attachment') {
      const store = hub.attachments
      if (!store) throw new ProtocolError('E_NOT_FOUND', 'attachment storage is not enabled')
      const row = await store.get(b.attachmentId)
      if (!row || !store.blobExists(row.sha256)) {
        throw new ProtocolError('E_NOT_FOUND', 'attachment not found', { attachmentId: b.attachmentId, reason: 'attachment_not_found' })
      }
      if (row.size_bytes > ATTACHMENT_LIMITS.maxBytes) {
        throw new ProtocolError('E_PAYLOAD_TOO_LARGE', 'file exceeds maximum download size limit', {
          size: row.size_bytes, sizeBytes: row.size_bytes, maxBytes: ATTACHMENT_LIMITS.maxBytes, reason: 'exceeds_max_bytes',
        })
      }
      const issued = hub.downloadTickets.issue(p, `attachment:${row.id}`)
      return {
        ...issued,
        url: `/api/v1/attachments/${encodeURIComponent(row.id)}?download=1&ticket=${encodeURIComponent(issued.ticket)}`,
        name: row.name,
        size: row.size_bytes,
        mimeType: row.media_type,
        sha256: row.sha256,
      }
    }
    const stat = b.kind === 'device'
      ? await hub.statDeviceFile(b.deviceId, b.path)
      : await hub.statFile(b.sessionId, b.path)
    if (stat.kind !== 'file') {
      throw new ProtocolError('E_VALIDATION', 'path is not a regular file', { path: stat.path })
    }
    if (stat.size > FILE_DOWNLOAD_MAX_BYTES) {
      throw new ProtocolError('E_PAYLOAD_TOO_LARGE', 'file exceeds maximum download size limit', {
        size: stat.size, sizeBytes: stat.size, maxBytes: FILE_DOWNLOAD_MAX_BYTES, reason: 'exceeds_max_bytes',
      })
    }
    const resource = b.kind === 'device'
      ? `device:${b.deviceId}:${b.path}`
      : `session:${b.sessionId}:${b.path}`
    const issued = hub.downloadTickets.issue(p, resource)
    const base = b.kind === 'device'
      ? `/api/v1/devices/${encodeURIComponent(b.deviceId)}/files/raw`
      : `/api/v1/sessions/${encodeURIComponent(b.sessionId)}/files/raw`
    const name = stat.path.split(/[\\/]/).filter(Boolean).pop() || 'file'
    return {
      ...issued,
      url: `${base}?path=${encodeURIComponent(b.path)}&download=1&ticket=${encodeURIComponent(issued.ticket)}`,
      name,
      size: stat.size,
      mimeType: stat.mimeType || fileMimeTypeForPath(stat.path),
    }
  })

  /** Stream raw file bytes with HTTP Range (206 Partial Content) support for PDF/image/audio/video/download previews. */
  app.get('/api/v1/sessions/:id/files/raw', async (req, reply) => {
    const { id } = parse(IdParam, req.params)
    const q = parse(FileRawQuery, req.query)
    if (q.ticket !== undefined) {
      await verifyDownloadTicket(req, q.ticket, `session:${id}:${q.path}`)
    } else {
      await clientAuth(req)
    }
    return streamRawFile(req, reply, q, {
      stat: (path) => hub.statFile(id, path),
      readChunk: (path, offset, length) => hub.readFileChunk(id, path, offset, length),
    })
  })
  /** List one directory so the owner can open a file in the panel. */
  app.get('/api/v1/sessions/:id/files/list', async (req) => {
    await clientAuth(req)
    const { id } = parse(IdParam, req.params)
    const q = parse(FilePathQuery, req.query)
    return hub.listFiles(id, q.path)
  })

  // ── device-level read-only file access (reused by acceptance cards & multi-device sidebar preview) ───────────
  /** Read one text file directly from a paired device (read-only, existing path permissions apply). */
  app.get('/api/v1/devices/:id/files', async (req) => {
    await clientAuth(req)
    const { id } = parse(IdParam, req.params)
    const q = parse(FileReadQuery, req.query)
    return hub.readDeviceFile(id, q.path, q.maxBytes)
  })
  /** Stat one file or directory directly on a paired device (read-only). */
  app.get('/api/v1/devices/:id/files/stat', async (req) => {
    await clientAuth(req)
    const { id } = parse(IdParam, req.params)
    const q = parse(FilePathQuery, req.query)
    return hub.statDeviceFile(id, q.path)
  })
  /** Read one binary chunk directly from a paired device (read-only). */
  app.get('/api/v1/devices/:id/files/chunk', async (req) => {
    await clientAuth(req)
    const { id } = parse(IdParam, req.params)
    const q = parse(FileChunkQuery, req.query)
    return hub.readDeviceFileChunk(id, q.path, q.offset, q.length)
  })
  /** Stream raw file bytes directly from a paired device with Range 206 + sandboxed CSP (read-only). */
  app.get('/api/v1/devices/:id/files/raw', async (req, reply) => {
    const { id } = parse(IdParam, req.params)
    const q = parse(FileRawQuery, req.query)
    if (q.ticket !== undefined) {
      await verifyDownloadTicket(req, q.ticket, `device:${id}:${q.path}`)
    } else {
      await clientAuth(req)
    }
    return streamRawFile(req, reply, q, {
      stat: (path) => hub.statDeviceFile(id, path),
      readChunk: (path, offset, length) => hub.readDeviceFileChunk(id, path, offset, length),
    })
  })
  /** List one directory directly on a paired device (read-only). */
  app.get('/api/v1/devices/:id/files/list', async (req) => {
    await clientAuth(req)
    const { id } = parse(IdParam, req.params)
    const q = parse(FilePathQuery, req.query)
    return hub.listDeviceFiles(id, q.path)
  })
  // ── subagents (right-hand inspector panel, 2026-11-22 contract §1) ───────────────────────────────────────────
  /** Read-only child-session catalog of one session; an engine that cannot list subagents is a 200 `{supported:false}`. */
  app.get('/api/v1/sessions/:id/subagents', async (req) => {
    await clientAuth(req)
    return hub.listSubagents(parse(IdParam, req.params).id)
  })
  /** Continue one `continuable` subagent: side effect (202, never auto-retried); the device's error code passes through. */
  app.post('/api/v1/sessions/:id/subagents/:childId/messages', async (req, reply) => {
    const p = await clientAuth(req, 'write')
    const { id, childId } = parse(z.object({ id: Id, childId: Id }), req.params)
    const b = parse(SubagentMessageBody, req.body)
    const identity = UuidLike.safeParse(b.clientMessageId)
    const r = await hub.promptSubagent(id, childId, { text: b.text, delivery: b.delivery, ...(identity.success ? { requestId: identity.data } : {}) })
    await hub.auth.audit(p, 'subagent.prompt', 'session', id, { childId, delivery: b.delivery, textChars: b.text.length })
    void reply.status(202)
    return r
  })
  app.post('/api/v1/sessions/:id/messages', async (req, reply) => {
    const p = await clientAuth(req, 'write')
    const b = parse(MessageBody, req.body)
    const { id } = parse(IdParam, req.params)
    if (b.mode === 'ask') {
      throw new ProtocolError('E_VALIDATION', 'mode="ask" is read-only side-channel; call POST /api/v1/sessions/:id/ask instead of posting to /messages', {
        field: 'mode',
        endpoint: `/api/v1/sessions/${id}/ask`,
      })
    }
    if (b.mode === 'interrupt' && (b.when === 'after_turn' || b.when === 'when_idle')) {
      throw new ProtocolError('E_VALIDATION', `conflicting delivery mode="interrupt" and when="${b.when}"`, { field: 'mode' })
    }
    if (b.mode === 'queue' && b.when === 'interrupt') {
      throw new ProtocolError('E_VALIDATION', 'conflicting delivery mode="queue" and when="interrupt"', { field: 'mode' })
    }
    const effectiveWhen = b.mode === 'interrupt'
      ? 'interrupt'
      : b.mode === 'queue'
        ? (b.when === 'when_idle' ? 'when_idle' : 'after_turn')
        : (b.when ?? 'after_turn')
    const r = await hub.deliver(id, {
      text: b.text,
      when: effectiveWhen,
      ...(b.stopAndSend === true ? { stopAndSend: true } : {}),
      ...(b.clientMessageId !== undefined ? { clientMessageId: b.clientMessageId } : {}),
      ...(b.inputId !== undefined ? { inputId: b.inputId } : {}),
      ...(b.attachments !== undefined ? { attachments: b.attachments } : {}),
      ...(b.keepHumanLease !== undefined ? { keepHumanLease: b.keepHumanLease } : {}),
      origin: b.origin ?? { kind: 'user' },
    })
    await hub.auth.audit(p, 'session.send', 'session', id, { when: effectiveWhen, ...(b.mode ? { mode: b.mode } : {}), ...(b.stopAndSend ? { stopAndSend: true } : {}), landed: r.landed })
    void reply.status(202)
    return r
  })
  /** Read-only side-channel question (`ask` mode): never enters the main timeline, never interrupts, never queues. */
  app.post('/api/v1/sessions/:id/ask', async (req) => {
    const p = await clientAuth(req, 'read')
    const { id } = parse(IdParam, req.params)
    const b = parse(SessionAskBody, req.body)
    const r = await hub.askSession(id, {
      question: b.question,
      mode: b.mode,
      ...(b.timeoutMs !== undefined ? { timeoutMs: b.timeoutMs } : {}),
      ...(b.maxReplyChars !== undefined ? { maxReplyChars: b.maxReplyChars } : {}),
      forkPoint: b.forkPoint,
    }, chief?.digest)
    await hub.auth.audit(p, 'session.ask', 'session', id, { requestedMode: b.mode, modeUsed: r.modeUsed })
    return r
  })
  app.delete('/api/v1/sessions/:id/queue/:inputId', async (req) => {
    const p = await clientAuth(req, 'write')
    const { id, inputId } = parse(QueueItemParam, req.params)
    const r = await hub.withdrawQueuedInput(id, inputId)
    await hub.auth.audit(p, 'session.queue_withdraw', 'session', id, { inputId })
    return r
  })
  app.patch('/api/v1/sessions/:id/queue/:inputId', async (req) => {
    const p = await clientAuth(req, 'write')
    const { id, inputId } = parse(QueueItemParam, req.params)
    const b = parse(QueueEditBody, req.body ?? {})
    const r = await hub.editQueuedInput(id, inputId, b.text)
    await hub.auth.audit(p, 'session.queue_edit', 'session', id, { inputId, textChars: b.text.length })
    return r
  })
  app.post('/api/v1/sessions/:id/queue/:inputId/steer', async (req) => {
    const p = await clientAuth(req, 'write')
    const { id, inputId } = parse(QueueItemParam, req.params)
    const b = parse(QueueSteerBody, req.body ?? {})
    const r = await hub.steerQueuedInput(id, inputId, {
      ...(b.stopIfUnsupported !== undefined ? { stopIfUnsupported: b.stopIfUnsupported } : {}),
      ...(b.text !== undefined ? { text: b.text } : {}),
    })
    await hub.auth.audit(p, 'session.queue_steer', 'session', id, { inputId, ...(b.text !== undefined ? { textChars: b.text.length } : {}), ...(r.landed ? { landed: r.landed } : {}), ...(r.stopAndSent ? { stopAndSent: true } : {}) })
    return r
  })
  app.post('/api/v1/sessions', async (req, reply) => {
    const p = await clientAuth(req, 'write')
    const raw = (req.body ?? {}) as Record<string, unknown>
    const normalized = {
      ...raw,
      ...(raw['deviceId'] === undefined && raw['device_id'] !== undefined ? { deviceId: raw['device_id'] } : {}),
      ...(raw['agentId'] === undefined && raw['agent_id'] !== undefined ? { agentId: raw['agent_id'] } : {}),
      ...(raw['projectId'] === undefined && raw['project_id'] !== undefined ? { projectId: raw['project_id'] } : {}),
      ...(raw['noProject'] === undefined && raw['no_project'] !== undefined ? { noProject: raw['no_project'] } : {}),
      ...(raw['permissionMode'] === undefined && raw['permission_mode'] !== undefined ? { permissionMode: raw['permission_mode'] } : {}),
    }
    const b = parse(OpenBody, normalized)
    const r = await hub.openSession({ ...b, startedBy: 'you', persistPreferences: true })
    await hub.auth.audit(p, 'session.open', 'session', r.session.id, { deviceId: r.session.deviceId, projectId: r.session.projectId ?? null, writes: b.writes })
    void reply.status(201)
    return r
  })
  app.post('/api/v1/sessions/stop-all', async (req) => {
    const p = await clientAuth(req, 'write')
    const b = parse(EmergencyStopBody, req.body ?? {})
    const r = await hub.stopAllSessions({ dropQueue: b.dropQueue, ...(b.reason !== undefined ? { reason: b.reason } : {}) })
    await hub.auth.audit(p, 'session.stop_all', 'session', null, { stoppedSessions: r.stoppedSessions, failed: r.failed.length, droppedInputs: r.droppedInputs, dropQueue: b.dropQueue, ...(b.reason !== undefined ? { reason: b.reason } : {}) })
    return r
  })
  app.post('/api/v1/agents/:id/stop', async (req) => {
    const p = await clientAuth(req, 'write')
    const { id } = parse(IdParam, req.params)
    const q = parse(AgentStopQuery, req.query ?? {})
    const b = parse(AgentStopBody, req.body ?? {})
    const deviceId = b.deviceId ?? q.deviceId
    const r = await hub.stopAgentSessions(id, { ...(deviceId !== undefined ? { deviceId } : {}), dropQueue: b.dropQueue, ...(b.reason !== undefined ? { reason: b.reason } : {}) })
    await hub.auth.audit(p, 'agent.stop', 'agent', id, { ...(deviceId !== undefined ? { deviceId } : {}), stoppedSessions: r.stoppedSessions, failed: r.failed.length, droppedInputs: r.droppedInputs, dropQueue: b.dropQueue, ...(b.reason !== undefined ? { reason: b.reason } : {}) })
    return r
  })
  app.post('/api/v1/sessions/:id/stop', async (req) => {
    const p = await clientAuth(req, 'write')
    const { id } = parse(IdParam, req.params)
    const b = parse(StopBody, req.body ?? {})
    const r = await hub.stopSession(id, b.dropQueue, b.reason, b.stopBackgroundTasks)
    await hub.auth.audit(p, 'session.stop', 'session', id, {})
    return r
  })
  app.post('/api/v1/sessions/:id/tasks/:taskId/stop', async (req) => {
    const p = await clientAuth(req, 'write')
    const { id, taskId } = parse(TaskStopParam, req.params)
    await hub.auth.audit(p, 'session.task.stop', 'session', id, { taskId })
    return hub.stopSessionTask(id, taskId)
  })
  app.post('/api/v1/sessions/:id/archive', async (req) => {
    const p = await clientAuth(req, 'write')
    const { id } = parse(IdParam, req.params)
    await hub.auth.audit(p, 'session.archive', 'session', id, {})
    return hub.archiveSession(id)
  })
  app.post('/api/v1/sessions/:id/unarchive', async (req) => {
    const p = await clientAuth(req, 'write')
    const { id } = parse(IdParam, req.params)
    await hub.auth.audit(p, 'session.unarchive', 'session', id, {})
    return hub.unarchiveSession(id)
  })
  app.delete('/api/v1/sessions/:id', async (req) => {
    const p = await clientAuth(req, 'write')
    const { id } = parse(IdParam, req.params)
    const res = await hub.deleteSession(id)
    await hub.auth.audit(p, 'session.delete', 'session', id, {
      alreadyDeleted: res.alreadyDeleted === true,
      projectId: res.projectId ?? null,
    })
    return res
  })
  app.get('/api/v1/sessions/:id/human-lease', async (req) => {
    await clientAuth(req)
    const { id } = parse(IdParam, req.params)
    return hub.getHumanLeaseStatus(id, nowFn())
  })
  app.post('/api/v1/sessions/:id/human-lease', async (req) => {
    const p = await clientAuth(req, 'write')
    const { id } = parse(IdParam, req.params)
    const b = parse(HumanLeaseActionBody, req.body ?? {})
    const handoffToBot = b.handoffToBot ?? b.handoff_to_bot
    const res = await hub.updateHumanLease(id, b.action, {
      ...(b.ttlMs !== undefined ? { ttlMs: b.ttlMs } : {}),
      ...(b.dispatchQueued !== undefined ? { dispatchQueued: b.dispatchQueued } : {}),
      ...(handoffToBot !== undefined ? { handoffToBot } : {}),
      now: nowFn(),
    })
    await hub.auth.audit(p, 'session.human_lease', 'session', id, { action: b.action, ...(handoffToBot ? { handoffToBot: true } : {}) })
    return res
  })
  app.get('/api/v1/sessions/:id/handback-status', async (req) => {
    await clientAuth(req)
    const { id } = parse(IdParam, req.params)
    return hub.getHandbackStatus(id, nowFn())
  })
  app.post('/api/v1/sessions/:id/answers', async (req, reply) => {
    const p = await clientAuth(req, 'write')
    const { id } = parse(IdParam, req.params)
    const b = parse(AnswerBody, req.body)
    const input: AnswerInput = {
      requestId: b.requestId, by: b.by,
      ...(b.decision ? { decision: b.decision } : {}),
      ...(b.optionId ? { optionId: b.optionId } : {}),
      ...(b.answers ? { answers: b.answers } : {}),
      ...(b.message ? { message: b.message } : {}),
      ...(b.idempotencyKey ? { idempotencyKey: b.idempotencyKey } : {}),
    }
    const r = await hub.answerRequest(id, input)
    // Audit: who answered what; never log the free-text answer content beyond the option id (privacy §3)
    await hub.auth.audit(p, 'session.answer', 'session', id, { requestId: b.requestId, by: b.by, ...(b.decision ? { decision: b.decision } : {}), ...(b.optionId ? { optionId: b.optionId } : {}), accepted: r.accepted, ...(r.reply ? { reply: r.reply, replyChars: b.message?.length ?? 0 } : {}) })
    void reply.status(202)
    return { accepted: r.accepted, ...(r.reply ? { reply: r.reply } : {}) }
  })

  // ── live stream (SSE) ─────────────────────────────────────────────────────────────────────────────────
  const isSocketGone = (req: FastifyRequest, raw: import('node:http').ServerResponse): boolean =>
    raw.destroyed || raw.writableEnded || raw.closed || (req.socket?.destroyed ?? false)
  const HARD_CLOSE_REASONS = new Set(['slow_consumer', 'client_gone', 'client_error', 'gone', 'sink_error'])
  const finishSseResponse = (raw: import('node:http').ServerResponse, reason: string): void => {
    if (HARD_CLOSE_REASONS.has(reason)) {
      try { raw.destroy() } catch { /* gone */ }
      return
    }
    try { raw.write(frameOf({ type: 'closing', reason })); raw.end() } catch { /* gone */ }
    if (!raw.destroyed) {
      const fallback = setTimeout(() => {
        if (!raw.destroyed) { try { raw.destroy() } catch { /* gone */ } }
      }, 250)
      fallback.unref?.()
      raw.once('close', () => clearTimeout(fallback))
    }
  }
  const sessionStreams = new Set<(reason: string) => void>()
  const clientStreams = new Set<(reason: string) => void>()
  const sseStreamsByDevice = new Map<string, Set<(reason: string) => void>>()
  const registerDeviceSseStream = (who: Principal, close: (reason: string) => void): (() => void) => {
    if (who.kind !== 'token') return () => {}
    let set = sseStreamsByDevice.get(who.deviceId)
    if (!set) { set = new Set(); sseStreamsByDevice.set(who.deviceId, set) }
    set.add(close)
    return () => {
      const cur = sseStreamsByDevice.get(who.deviceId)
      if (!cur) return
      cur.delete(close)
      if (cur.size === 0) sseStreamsByDevice.delete(who.deviceId)
    }
  }
  const offSseRevoked = hub.auth.onRevoked((deviceId) => {
    const set = sseStreamsByDevice.get(deviceId)
    if (!set) return
    for (const close of [...set]) close('revoked')
  })

  app.post('/api/v1/stream-ticket', async (req) => {
    const p = await clientAuth(req)
    const b = parse(TicketBody, req.body)
    await hub.store.require(b.sessionId)
    return hub.tickets.issue(p, b.sessionId)
  })

  app.get('/api/v1/sessions/:id/stream', async (req, reply) => {
    const { id } = parse(IdParam, req.params)
    const q = parse(StreamQuery, req.query)
    const lastEventId = req.headers['last-event-id']
    const afterCur = q.after ?? (typeof lastEventId === 'string' && /^[0-9]{1,16}$/.test(lastEventId) ? `seq:${lastEventId}` : undefined)
    let who: Principal
    if (q.ticket !== undefined) {
      rest.hit(req.ip)
      const t = hub.tickets.consume(q.ticket, id)
      if (!t) { hub.auth.recordTicketFailure(q.ticket, req.ip); throw new ProtocolError('E_UNAUTHENTICATED', 'invalid or expired stream ticket') }
      who = t.principal
    } else {
      who = await clientAuth(req)
    }
    const s = await hub.store.require(id)
    const raw = reply.raw
    const sock = req.socket
    if (isSocketGone(req, raw)) {
      reply.hijack()
      try { raw.destroy() } catch { /* gone */ }
      return
    }

    reply.hijack()
    sock?.setNoDelay?.(true)
    sock?.setTimeout?.(0)
    raw.setTimeout?.(0)
    raw.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-store, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no', 'access-control-allow-origin': '*' })
    raw.write(': ok\n\n')
    let offRevoke: (() => void) | undefined
    const onGone = (): void => { ch.close('client_gone') }
    const onErr = (): void => { ch.close('client_error') }
    const closeSession = (reason: string): void => { ch.close(reason) }
    const keepalive = setInterval(() => {
      if (isSocketGone(req, raw)) { ch.close('gone'); return }
      try { raw.write(': ka\n\n') } catch { ch.close('gone') }
    }, 15_000)
    keepalive.unref()
    const sink = {
      write: (m: StreamMsg) => { raw.write(frameOf(m)) },
      backlog: () => raw.writableLength,
      close: (reason: string) => {
        clearInterval(keepalive)
        offRevoke?.()
        offRevoke = undefined
        sessionStreams.delete(closeSession)
        raw.off('close', onGone)
        raw.off('error', onErr)
        sock?.off('close', onGone)
        finishSseResponse(raw, reason)
      },
    }
    // 1) attach first (buffering) so nothing committed from now on is missed; 2) replay the gap from the DB; 3) go live, dropping replayed duplicates.
    const ch = hub.fanout.attach(id, sink, { buffering: true })
    sessionStreams.add(closeSession)
    offRevoke = registerDeviceSseStream(who, closeSession)
    raw.on('close', onGone)
    raw.on('error', onErr)
    sock?.on('close', onGone)
    if (isSocketGone(req, raw)) {
      ch.close('client_gone')
      return
    }
    try {
      let cursor = afterCur !== undefined ? parseCursor(afterCur) : s.last_seq
      let asOf = cursor
      if (afterCur !== undefined) {
        for (;;) {
          if (ch.closed) return
          const page = await hub.store.eventsAfter(id, cursor, LIMITS.maxPageEvents)
          if (ch.closed) return
          asOf = page.asOfSeq
          if (page.snapshotRequired) { ch.direct({ type: 'snapshot_required', reason: page.snapshotRequiredReason ?? 'unstable_read', asOfSeq: page.asOfSeq }); ch.close('snapshot_required'); return }
          for (const e of page.events) {
            if (ch.closed) return
            ch.direct({ type: 'event', event: e })
            if (raw.writableNeedDrain) await drain(raw, ch)
          }
          cursor = page.events.length > 0 ? (page.events[page.events.length - 1]?.seq ?? cursor) : cursor
          if (!page.hasMore) break
        }
      }
      if (ch.closed) return
      const fresh = await hub.store.getRow(id)
      if (ch.closed) return
      if (fresh) { ch.direct({ type: 'queue', queue: hub.store.queueOf(fresh) }) }
      const meta = await hub.store.getMeta(id)
      if (ch.closed) return
      ch.direct({ type: 'subscribed', sessionId: id, asOfSeq: asOf })
      if (meta) ch.direct({ type: 'meta', session: meta })
      ch.goLive(cursor)
    } catch (e) {
      ch.direct({ type: 'closing', reason: toError(e).code })
      ch.close('error')
    }
  })

  /**
   * Whole-shell stream: ONE SSE connection carries every session's committed events/meta/queue, device presence, and inbox changes.
   * Backed by `SseReplayStore` (Postgres) so `?after=` / `Last-Event-ID` replays missed frames across Core restarts with zero gap,
   * or emits `event: reset` when the cursor was pruned or came from an incompatible DB.
   */
  // Candidates / proposals / acceptances / calendar conflicts are written outside any session timeline; this is how the shell hears about them at once.
  const clientStreamProbes = new Map<string, { ownerKey: string; probe: (nonce: string) => boolean }>()
  const streamOwnerKey = (who: Principal): string => (who.kind === 'admin' ? 'admin' : `tok:${who.tokenId}`)
  const ClientStreamProbeBody = z.object({ streamId: Id, nonce: z.string().min(1).max(64) })
  const offInbox = inboxBus.subscribe(() => hub.fanout.publishGlobal({ type: 'inbox_changed', at: Date.now() }))
  app.addHook('preClose', async () => {
    for (const close of [...clientStreams]) close('shutdown')
    clientStreams.clear()
    for (const close of [...sessionStreams]) close('shutdown')
    sessionStreams.clear()
    sseStreamsByDevice.clear()
    clientStreamProbes.clear()
  })
  app.addHook('onClose', async () => { offInbox(); offSseRevoked() })

  const handleClientEvents = async (req: FastifyRequest, reply: FastifyReply) => {
    const who = await clientAuth(req)
    const ownerKey = streamOwnerKey(who)
    const q = parse(ClientEventsQuery, req.query ?? {})
    const le = req.headers['last-event-id']
    const after = typeof q.after === 'string'
      ? parseCursor(q.after)
      : q.after !== undefined
        ? q.after
        : (typeof le === 'string' && /^(0|[1-9][0-9]{0,15})$/.test(le) ? Number(le) : undefined)

    const raw = reply.raw
    const sock = req.socket
    if (isSocketGone(req, raw)) {
      reply.hijack()
      try { raw.destroy() } catch { /* gone */ }
      return
    }

    reply.hijack()
    sock?.setNoDelay?.(true)
    sock?.setKeepAlive?.(true, 15_000)
    sock?.setTimeout?.(0)
    raw.setTimeout?.(0)
    const streamId = newId('sse')
    const initialCursor = hub.sseReplay ? hub.sseReplay.lastKnownSeq('client') : undefined
    raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-store, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      'access-control-allow-origin': '*',
      'x-sse-stream-id': streamId,
      ...(initialCursor !== undefined ? { 'x-sse-cursor': String(initialCursor) } : {}),
      'access-control-expose-headers': initialCursor !== undefined ? 'x-sse-cursor, x-sse-stream-id' : 'x-sse-stream-id',
    })
    raw.write(': ok\n\n')
    const maxBacklog = Math.max(262_144, cfg.AA_STREAM_MAX_BACKLOG)
    const maxQueuedFrames = 2_000
    const maxQueuedBytes = Math.max(4_194_304, maxBacklog * 4)
    const coalesceMs = cfg.AA_COALESCE_MS
    let closed = false
    let buffering = true
    let detach: (() => void) | undefined
    let offRevoke: (() => void) | undefined
    let abortDrain: (() => void) | undefined
    const held: Array<{ wire: StreamMsg; replayId?: number }> = []
    let heldBytes = 0
    const livePending: Array<{ wire: StreamMsg; replayId?: number }> = []
    let livePendingBytes = 0
    const approxWireBytes = (w: StreamMsg): number => {
      if (w.type === 'event') {
        const e = w.event as unknown as Record<string, unknown>
        if (typeof e['text'] === 'string') return e['text'].length * 2 + 128
        if (typeof e['output'] === 'string') return e['output'].length * 2 + 128
        try { return JSON.stringify(e).length } catch { return 512 }
      }
      return 256
    }
    let coalesceTimer: ReturnType<typeof setTimeout> | undefined
    const onGone = (): void => cleanup('client_gone')
    const onErr = (): void => cleanup('client_error')
    const cleanup = (reason: string): void => {
      if (closed) return
      closed = true
      buffering = false
      held.length = 0
      heldBytes = 0
      livePending.length = 0
      livePendingBytes = 0
      if (coalesceTimer !== undefined) { clearTimeout(coalesceTimer); coalesceTimer = undefined }
      if (reason === 'slow_consumer') hub.fanout.stats.slowConsumers++
      clientStreams.delete(cleanup)
      clientStreamProbes.delete(streamId)
      offRevoke?.()
      offRevoke = undefined
      clearInterval(keepalive)
      raw.off('close', onGone)
      raw.off('error', onErr)
      sock?.off('close', onGone)
      detach?.()
      abortDrain?.()
      abortDrain = undefined
      finishSseResponse(raw, reason)
    }
    clientStreams.add(cleanup)
    offRevoke = registerDeviceSseStream(who, cleanup)
    clientStreamProbes.set(streamId, {
      ownerKey,
      probe: (nonce: string): boolean => {
        if (closed || isSocketGone(req, raw)) { cleanup('gone'); return false }
        try {
          raw.write(`event: pong\ndata: ${JSON.stringify({ type: 'pong', nonce, serverTime: Date.now() })}\n\n`)
          return true
        } catch {
          cleanup('gone')
          return false
        }
      },
    })
    const keepalive = setInterval(() => {
      if (isSocketGone(req, raw)) { cleanup('gone'); return }
      try { raw.write(': ka\n\n') } catch { cleanup('gone') }
    }, 12_000)
    keepalive.unref()
    const drainClient = async (): Promise<void> => {
      if (closed || !raw.writableNeedDrain) return
      await new Promise<void>((resolve) => {
        let settled = false
        const done = (): void => {
          if (settled) return
          settled = true
          clearTimeout(t)
          if (abortDrain === done) abortDrain = undefined
          raw.off('drain', done)
          raw.off('close', done)
          raw.off('error', done)
          resolve()
        }
        const t = setTimeout(() => {
          cleanup('slow_consumer')
          done()
        }, 10_000)
        t.unref?.()
        abortDrain = done
        raw.once('drain', done)
        raw.once('close', done)
        raw.once('error', done)
      })
    }
    const writeClientFrame = (wire: StreamMsg, replayId?: number, opts: { checkBacklog?: boolean } = {}): void => {
      if (closed) return
      try {
        raw.write(clientFrameOf(wire, replayId))
        if (opts.checkBacklog !== false && raw.writableLength > maxBacklog) cleanup('slow_consumer')
      } catch { cleanup('gone') }
    }
    const flushLivePending = (): void => {
      if (closed || livePending.length === 0) return
      const batch = livePending.splice(0, livePending.length)
      livePendingBytes = 0
      // Preserve 1:1 durable `seq` fidelity per SessionEvent (never collapse multiple DB seqs into one synthetic
      // `coalescedFromSeq` event on the global mux, which breaks seq-based gap healing / snapshot merging on clients),
      // while still batching SSE wire frames into a single `raw.write()` syscall per `coalesceMs` window.
      let payload = ''
      for (const item of batch) payload += clientFrameOf(item.wire, item.replayId)
      try {
        raw.write(payload)
        if (raw.writableLength > maxBacklog) cleanup('slow_consumer')
      } catch { cleanup('gone') }
    }
    const armCoalesce = (): void => {
      if (coalesceTimer !== undefined || coalesceMs <= 0) return
      coalesceTimer = setTimeout(() => {
        coalesceTimer = undefined
        if (closed) return
        if (livePending.length > 0) {
          flushLivePending()
          if (!closed) armCoalesce()
        }
      }, coalesceMs)
      coalesceTimer.unref?.()
    }
    const enqueueLive = (wire: StreamMsg, replayId?: number): void => {
      if (coalesceMs <= 0) { writeClientFrame(wire, replayId); return }
      // Non-event frames act as ordering barriers: flush pending buffered frames first.
      if (wire.type !== 'event') {
        flushLivePending()
        writeClientFrame(wire, replayId)
        return
      }
      if (coalesceTimer === undefined) {
        // Leading edge: write immediately with 0ms latency, then batch wire writes within `coalesceMs`.
        writeClientFrame(wire, replayId)
        armCoalesce()
        return
      }
      livePending.push({ wire, ...(replayId !== undefined ? { replayId } : {}) })
      livePendingBytes += approxWireBytes(wire)
      if (livePending.length > maxQueuedFrames || livePendingBytes > maxQueuedBytes) cleanup('slow_consumer')
    }
    detach = hub.fanout.attachAll((sessionId, msg, replayId) => {
      if (closed) return
      const wire = msg.type === 'reset' && !msg.sessionId && sessionId ? { ...msg, sessionId } : msg
      if (buffering) {
        heldBytes += approxWireBytes(wire)
        if (held.length >= maxQueuedFrames || heldBytes > maxQueuedBytes) { cleanup('slow_consumer'); return }
        held.push({ wire, ...(replayId !== undefined ? { replayId } : {}) })
        return
      }
      enqueueLive(wire, replayId)
    })
    raw.on('close', onGone)
    raw.on('error', onErr)
    sock?.on('close', onGone)
    if (isSocketGone(req, raw)) {
      cleanup('client_gone')
      return
    }

    try {
      let cursor: number | undefined = after
      if (cursor !== undefined && hub.sseReplay) {
        let replayCursor: number = cursor
        let totalRawReplayed = 0
        const maxReplayFrames = cfg.AA_SSE_REPLAY_MAX_FRAMES
        for (;;) {
          if (closed) return
          const page = await hub.sseReplay.since<StreamMsg>('client', replayCursor, { limit: 500 })
          if (closed) return
          if (page.gap) {
            const resetMsg: StreamMsg = { type: 'reset', resetSeq: page.lastId, ...(page.gapReason ? { reason: page.gapReason } : {}) }
            writeClientFrame(resetMsg, page.lastId > 0 ? page.lastId : undefined)
            replayCursor = page.lastId
            break
          }
          if (page.events.length > 0 && totalRawReplayed + page.events.length > maxReplayFrames) {
            const latestSeq = Math.max(page.lastId, hub.sseReplay.lastKnownSeq('client') ?? page.lastId)
            const resetMsg: StreamMsg = { type: 'reset', resetSeq: latestSeq, reason: 'replay_cap' }
            writeClientFrame(resetMsg, latestSeq > 0 ? latestSeq : undefined)
            replayCursor = latestSeq
            break
          }
          for (const row of page.events) {
            if (closed) return
            writeClientFrame(row.payload, row.id, { checkBacklog: false })
            if (raw.writableNeedDrain) await drainClient()
          }
          if (page.events.length > 0) {
            replayCursor = page.events[page.events.length - 1]!.id
            totalRawReplayed += page.events.length
          }
          if (!page.hasMore) break
        }
        cursor = replayCursor
      }
      while (held.length > 0 && !closed) {
        const batch = held.splice(0, held.length)
        const filtered = batch.filter((item) => !(cursor !== undefined && item.replayId !== undefined && item.replayId <= cursor))
        for (const item of filtered) {
          if (closed) return
          writeClientFrame(item.wire, item.replayId, { checkBacklog: false })
          if (raw.writableNeedDrain) await drainClient()
          if (item.replayId !== undefined) cursor = Math.max(cursor ?? 0, item.replayId)
        }
      }
      buffering = false
    } catch (err) {
      cleanup(toError(err).code)
    }
  }
  app.get('/api/v1/client/events', handleClientEvents)
  app.get('/api/v1/stream', handleClientEvents)
  app.post('/api/v1/client/events/probe', async (req) => {
    const who = await clientAuth(req)
    const body = parse(ClientStreamProbeBody, req.body ?? {})
    const entry = clientStreamProbes.get(body.streamId)
    const delivered = Boolean(entry && entry.ownerKey === streamOwnerKey(who) && entry.probe(body.nonce))
    return { ok: true, delivered, serverTime: Date.now() }
  })

  // ── device link ───────────────────────────────────────────────────────────────────────────────────────
  await app.register(async (scope) => {
    scope.get('/api/v1/link', { websocket: true }, (socket, req) => {
      const xfProto = cfg.AA_TRUST_PROXY && typeof req.headers['x-forwarded-proto'] === 'string'
        ? req.headers['x-forwarded-proto'].split(',')[0]!.trim()
        : undefined
      const xfHost = cfg.AA_TRUST_PROXY && typeof req.headers['x-forwarded-host'] === 'string'
        ? req.headers['x-forwarded-host'].split(',')[0]!.trim()
        : undefined
      const proto = xfProto || req.protocol || 'http'
      const host = xfHost || req.headers.host
      const upgradeOrigin = host ? `${proto}://${host}` : undefined
      new DeviceLink(socket, hub, req.ip, upgradeOrigin).start()
    })
  })

  // document write pipeline (docs/): doc_written is appended to the writer session's timeline (durable seq, same path as every other event), so SSE
  // subscribers get it through the normal fan-out and a client that missed it catches up with events.after
  await registerDocRoutes(app, { hub, log, cfg, emit: timelineSink(hub.store), ...(tokenize ? { tokenize } : {}), ...(docNow ? { now: docNow } : {}), pgvectorEnabled: cfg.AA_PGVECTOR, ...(embedder ? { embedder } : {}) })

  app.get('/api/v1/search/global', async (req) => {
    await clientAuth(req, 'read')
    const q = parse(GlobalSearchQuery, req.query ?? {})
    return runGlobalSearch(
      { hub, cfg, tokenize, pgvectorEnabled: cfg.AA_PGVECTOR, embedder },
      q,
    )
  })

  await registerSourceRoutes(app, hub, hub.sources)
  const taskStore = tasks ?? chief?.tasks
  app.get('/api/v1/tasks', async (req) => {
    await clientAuth(req)
    const q = parse(TasksQuery, req.query ?? {})
    const list = taskStore
      ? await taskStore.list({
          ...(q.state !== undefined ? { state: q.state } : {}),
          ...(q.open !== undefined ? { open: q.open === 'true' } : {}),
          ...(q.parentTaskId !== undefined ? { parentTaskId: q.parentTaskId } : {}),
          ...(q.projectId !== undefined ? { projectId: q.projectId } : {}),
          ...(q.originSessionId !== undefined ? { originSessionId: q.originSessionId } : {}),
          ...(q.ownerAgentId !== undefined ? { ownerAgentId: q.ownerAgentId } : {}),
          limit: q.limit,
        })
      : []
    return { tasks: list }
  })
  app.get('/api/v1/tasks/:id/cancel-preview', async (req) => {
    await clientAuth(req)
    const { id } = parse(z.object({ id: Id }), req.params)
    return previewCancelTicket(hub.db, id)
  })
  app.post('/api/v1/tasks/:id/cancel', async (req) => {
    const p = await clientAuth(req, 'write')
    if (taskStore === undefined) throw new ProtocolError('E_UNSUPPORTED_METHOD', 'tasks are not configured')
    const { id } = parse(z.object({ id: Id }), req.params)
    const b = parse(z.object({ reason: z.string().max(1000).optional(), cancelTodos: z.boolean().default(false) }).default({ cancelTodos: false }), req.body ?? {})
    const res = await cancelTicketSafe(
      {
        db: hub.db,
        hub,
        tasks: taskStore,
        log,
        ...(chief !== undefined ? { events: chief.events } : {}),
        ...(tokenize !== undefined ? { tokenize } : {}),
        emit: timelineSink(hub.store),
      },
      id,
      { ...(b.reason !== undefined ? { reason: b.reason } : {}), cancelTodos: b.cancelTodos, now: nowFn() },
    )
    await hub.auth.audit(p, 'task.cancel', 'task', id, { cancelTodos: b.cancelTodos, stoppedSessions: res.stoppedSessions.length, closedAcceptances: res.closedAcceptances.length })
    return res
  })
  app.get('/api/v1/collab/metrics', async (req) => {
    await clientAuth(req)
    const q = parse(z.object({ hours: z.coerce.number().int().min(1).max(2160).default(24), projectId: Id.optional() }), req.query ?? {})
    const summary = await getCollabMetricsSummary(hub.db, {
      windowHours: q.hours,
      ...(q.projectId !== undefined ? { projectId: q.projectId } : {}),
      now: nowFn(),
    })
    return { flags: getCollabFlags(), summary }
  })
  // User decision on a Super-Agent acceptance card (legacy task-review endpoint; delegates pending acceptances to decideAcceptance).
  app.post('/api/v1/tasks/:id/review', async (req) => {
    await clientAuth(req, 'write')
    if (taskStore === undefined) throw new ProtocolError('E_UNSUPPORTED_METHOD', 'tasks are not configured')
    const { id } = parse(z.object({ id: z.string().min(1) }), req.params)
    const b = parse(z.object({ decision: z.enum(['accept', 'reject']), evidence: z.array(z.union([z.number().int(), z.string().max(2_000)])).max(50).optional(), result: z.string().max(20_000).optional(), notification_id: z.number().int().positive().optional() }), req.body ?? {})
    const now = nowFn()
    const pendingAcc = (await hub.db.query<{ id: string }>(
      `SELECT id FROM acceptances WHERE task_id = $1 AND proposal_id IS NULL AND status = 'pending' AND COALESCE(card_kind, 'acceptance') <> 'blocker' ORDER BY created_at DESC LIMIT 1`,
      [id],
    )).rows[0]
    const note = (b.result ?? '').trim().slice(0, 2_000)
    if (pendingAcc) {
      const r = await decideAcceptance(
        {
          db: hub.db,
          hub,
          tasks: taskStore,
          log,
          ...(chief !== undefined ? { events: chief.events } : {}),
          ...(tokenize !== undefined ? { tokenize } : {}),
          emit: timelineSink(hub.store),
        },
        pendingAcc.id,
        {
          action: b.decision,
          ...(note !== '' ? { note, ...(b.decision === 'reject' ? { reason: note } : {}) } : {}),
        },
        now,
      )
      if (!r.ok) {
        throw new ProtocolError((r.code ?? 'E_INTERNAL') as never, 'acceptance decision failed')
      }
      if (b.notification_id !== undefined) await hub.notifications?.dismiss(b.notification_id)
      await hub.notifications?.dismissByRef(id, ['task_review'])
      const task = await taskStore.require(id)
      return {
        task,
        decision: b.decision,
        ...(r.acceptance !== undefined ? { acceptance: r.acceptance } : {}),
        ...(r.completedTodos && r.completedTodos.length > 0 ? { completedTodos: r.completedTodos } : {}),
      }
    }
    if (b.decision === 'accept') {
      const { task } = await taskStore.accept(id, b.evidence ?? ['user accepted from inbox'], b.result)
      chief?.events.emit({ kind: 'task_done', taskId: task.id, summary: `task ${task.id} "${task.title}" accepted by user`, ...(task.result ? { replySummary: task.result.slice(0, 1_000) } : {}) })
      if (b.notification_id !== undefined) await hub.notifications?.dismiss(b.notification_id)
      await hub.notifications?.dismissByRef(id, ['task_review'])
      hub.analytics?.recordTaskReviewDecision({ taskId: task.id, title: task.title, decision: 'accept', note: b.result ?? null, notificationId: b.notification_id, sessionIds: task.sessionIds })
      return { task, decision: 'accept' }
    }
    const { task } = await taskStore.update(id, { state: 'running', ...(b.result !== undefined ? { result: b.result } : {}) })
    if (b.notification_id !== undefined) await hub.notifications?.dismiss(b.notification_id)
    await hub.notifications?.dismissByRef(id, ['task_review'])
    hub.analytics?.recordTaskReviewDecision({ taskId: task.id, title: task.title, decision: 'reject', note: b.result ?? null, notificationId: b.notification_id, sessionIds: task.sessionIds })
    return { task, decision: 'reject' }
  })
  if (taskStore !== undefined) {
    await registerExtractRoutes(app, { hub, log, tasks: taskStore, ...(monitor !== undefined ? { worker: monitor } : {}), ...(tokenize ? { tokenize } : {}), ...(chief !== undefined ? { events: chief.events } : {}), emit: timelineSink(hub.store), now: nowFn })
  }
  if (chief) {
    await registerChiefRoutes(app, { hub, chief, rest })
    const botReg = hub.botRegistry ?? new BotRegistryService({ db: hub.db, hub, cfg, log, ...(chiefNow ? { now: chiefNow } : {}) })
    hub.botRegistry = botReg
    const botInj = hub.botInjection ?? new BotInjectionService({ db: hub.db, hub, cfg, log, registry: botReg, router: chief.router, ...(chiefNow ? { now: chiefNow } : {}) })
    hub.botInjection = botInj
    await registerBotRoutes(app, { hub, registry: botReg, injection: botInj, externalBots: hub.externalBots, rest, ...(tokenize ? { tokenize } : {}), ...(docNow ? { docNow } : {}) })
  }
  if (hub.push) registerPushRoutes(app, { push: hub.push, clientAuth })
  if (hub.attachments) {
    app.get('/api/v1/attachments/settings', async (req) => {
      await clientAuth(req, 'read')
      return { settings: await hub.attachments!.getSettings({ includeStats: true }) }
    })
    app.patch('/api/v1/attachments/settings', async (req) => {
      const p = await clientAuth(req, 'write')
      const b = parse(z.object({
        retentionDays: z.number().int().min(ATTACHMENT_RETENTION_LIMITS.minDays).max(ATTACHMENT_RETENTION_LIMITS.maxDays).nullable(),
      }).strict(), req.body ?? {})
      const res = await hub.attachments!.updateRetention(b.retentionDays)
      await hub.auth.audit(p, 'attachments.retention.update', 'attachment_settings', 'default', {
        retentionDays: b.retentionDays,
        purged: res.purged,
      })
      return res
    })
    await registerAttachmentRoutes(app, { store: hub.attachments, clientAuth, anyAuth, verifyDownloadTicket })
  }
  if (hub.calendarSync) registerCalendarSyncRoutes(app, { service: hub.calendarSync, clientAuth })
  if (hub.mcp) {
    registerMcpRoutes(app, {
      service: hub.mcp,
      hub,
      clientAuth,
      ...(hub.mcpProbe ? { probe: hub.mcpProbe } : {}),
      ...(hub.mcpOAuth ? { oauth: hub.mcpOAuth } : {}),
      ...(hub.mcpRelay ? { relay: hub.mcpRelay } : {}),
    })
  }
  const projectSvc = projects ?? hub.projects ?? new ProjectsService({ db: hub.db, hub, cfg, log, tokenize })
  hub.projects = projectSvc
  registerProjectRoutes(app, { hub, projects: projectSvc, rest })
  const migrationSvc = new MigrationService({ db: hub.db, hub, cfg, log, ...(chief ? { chief } : {}), ...(tokenize ? { tokenize } : {}), now: nowFn })
  registerMigrationRoutes(app, { hub, service: migrationSvc, clientAuth })
  if (speech) await registerSpeechRoutes(app, { service: speech, clientAuth })

  // anyAuth is exported for future endpoints that accept device tokens too
  return app
}

/** Wait until the socket drains, giving up (slow consumer) if it does not within 10 s or closes. */
function drain(raw: import('node:http').ServerResponse, ch: { closed: boolean; close(r: string): void }): Promise<void> {
  return new Promise((resolve) => {
    if (ch.closed) return resolve()
    const t = setTimeout(() => { cleanup(); ch.close('slow_consumer'); resolve() }, 10_000)
    t.unref?.()
    const done = (): void => { cleanup(); resolve() }
    const cleanup = (): void => { clearTimeout(t); raw.off('drain', done); raw.off('close', done); raw.off('error', done) }
    raw.once('drain', done); raw.once('close', done); raw.once('error', done)
  })
}

function bearerOf(req: FastifyRequest): string | undefined {
  const h = req.headers.authorization
  if (typeof h === 'string' && h.toLowerCase().startsWith('bearer ')) return h.slice(7).trim()
  return undefined
}

function toError(e: unknown): ErrorObject {
  if (e instanceof ProtocolError) return e.toObject()
  const fe = e as { statusCode?: number; code?: string; message?: unknown }
  if (fe.statusCode === 413 || fe.code === 'FST_ERR_CTP_BODY_TOO_LARGE') return { code: 'E_PAYLOAD_TOO_LARGE', message: 'request body too large' }
  if (typeof fe.statusCode === 'number' && fe.statusCode >= 400 && fe.statusCode < 500) {
    const raw = typeof fe.message === 'string' ? fe.message.trim() : ''
    return { code: 'E_VALIDATION', message: raw ? raw.slice(0, 300) : 'bad request' }
  }
  return { code: 'E_INTERNAL', message: 'internal error' }
}

/** SSE frame: `id:` is the seq for events so `Last-Event-ID` resumes by cursor. */
function frameOf(m: StreamMsg): string {
  const id = m.type === 'event' ? `id: ${String(m.event.seq)}\n` : ''
  return `${id}event: ${m.type}\ndata: ${JSON.stringify(m)}\n\n`
}

function clientFrameOf(m: StreamMsg, replayId?: number): string {
  const id = replayId !== undefined ? `id: ${String(replayId)}\n` : (m.type === 'event' ? `id: ${String(m.event.seq)}\n` : '')
  return `${id}event: ${m.type}\ndata: ${JSON.stringify(m)}\n\n`
}

export type { FastifyReply }
