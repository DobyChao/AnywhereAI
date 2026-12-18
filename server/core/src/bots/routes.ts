/**
 * HTTP Routes for Server-Side Bot Registry, Hosting Mode, Capability Parity,
 * Lossless Mode Switching, Unified Pre-Turn Injection Layer, and Diskless Bot Docs/Memory API.
 * Own work. Coexists strictly with all Batch 1 security gates (0076, 0077).
 */
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { CHIEF_BOT_ID, isGuidePath } from '@anywhereai/docs'
import {
  BotExecutionModeSchema,
  BotExecutionStanceSchema,
  BotExecutorKindSchema,
  BotKindSchema,
  BotPermissionModeSchema,
  BotSwitchModeRequestSchema,
  ExecutorCapabilityDeclarationSchema,
  ExternalBotProviderSchema,
  ExternalTriggerPayloadModeSchema,
  Id,
  InjectionAckSchema,
  PreTurnInjectionRequestSchema,
  ProtocolError,
  isExternalBotRoleAllowed,
  issuesOf,
  type BotRegistryRecord,
  type JsonValue,
} from '@anywhereai/protocol'
import type { Hub } from '../hub/hub.ts'
import type { Principal } from '../auth/service.ts'
import { requireScope } from '../auth/service.ts'
import type { RateLimiter } from '../util/ratelimit.ts'
import { newId } from '../util/ids.ts'
import { commit, type DocDeps } from '../docs/commit.ts'
import { markGuideRead } from '../docs/guides.ts'
import { buildBotMemoryContext } from '../docs/memory.ts'
import { getDoc, listDocs, searchDocs } from '../docs/query.ts'
import { isSealedPath } from '../docs/paths.ts'
import { DocPath, Lang, MAX_BODY_CHARS, type CommitFail } from '../docs/types.ts'
import { timelineSink } from '../docs/timeline.ts'
import { evaluateCapabilityParity, resolveAcpDialectId, resolveExecutorCapabilities, resolveExecutorEngine } from './capabilities.ts'
import { BotMemoryMcpServer } from './memory-mcp.ts'
import type { BotRegistryService } from './registry.ts'
import type { BotInjectionService } from './injection.ts'
import type { ExternalBotService } from './external.ts'

const FAIL_STATUS: Record<CommitFail['code'], number> = {
  E_CONFLICT: 409,
  E_GUIDE_UNREAD: 428,
  E_CORE_LOCKED: 403,
  E_AGENT_ACCESS: 403,
  E_SHARD_PATH: 422,
  E_DOC_INVALID: 422,
  E_APPROVAL_REQUIRED: 428,
  E_DOC_NOT_FOUND: 404,
}

const AgentIdParam = z.object({ agentId: Id })
const AgentJobParam = z.object({ agentId: Id, jobId: Id })

const ExternalConnectorPutBody = z.object({
  provider: ExternalBotProviderSchema.optional(),
  triggerUrl: z.string().min(1).max(2_000),
  triggerPayloadMode: ExternalTriggerPayloadModeSchema.optional(),
  triggerCustomPayload: z.record(z.string(), z.unknown()).nullable().optional(),
  triggerAuth: z.object({
    scheme: z.enum(['none', 'bearer', 'header']),
    headerName: z.string().max(120).nullable().optional(),
    secret: z.string().max(2_000).optional(),
    clearSecret: z.boolean().optional(),
  }).strict().optional(),
  mcpCallbackUrl: z.string().max(2_000).nullable().optional(),
  wakeTimeoutMs: z.number().int().min(1_000).max(60_000).optional(),
  callbackTimeoutMs: z.number().int().min(2_000).max(600_000).optional(),
  executionTimeoutMs: z.number().int().min(3_000).max(1_800_000).optional(),
  maxRetries: z.number().int().min(0).max(10).optional(),
  baseBackoffMs: z.number().int().min(200).max(60_000).optional(),
  issueCallbackToken: z.boolean().optional(),
  activateExecutor: z.boolean().optional(),
  force: z.boolean().optional(),
  reason: z.string().max(500).optional(),
}).strict()

const ExternalWakePostBody = z.object({
  prompt: z.string().min(1).max(24_000),
  sessionId: Id.optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
}).strict()

const ExternalJobCancelBody = z.object({
  reason: z.string().max(500).optional(),
}).strict()

const HostingPatchBody = z.object({
  defaultExecutionMode: BotExecutionModeSchema,
}).strict()

const BotRegistryCreateBody = z.object({
  id: Id.optional(),
  kind: z.enum(['custom', 'external']).default('custom'),
  name: z.string().min(1).max(120),
  role: z.string().max(300).optional(),
  instructions: z.string().max(20_000).optional(),
  color: z.string().max(40).optional(),
  reportsTo: Id.optional(),
  executionMode: BotExecutionModeSchema.optional(),
  executorKind: BotExecutorKindSchema.optional(),
  hostDeviceId: Id.nullable().optional(),
  hostAgentId: Id.nullable().optional(),
  model: z.string().max(200).optional(),
  effort: z.string().max(100).optional(),
  permissionMode: BotPermissionModeSchema.optional(),
  permissionModeId: z.string().min(1).max(80).nullable().optional(),
  executionStance: BotExecutionStanceSchema.optional(),
  declaredCapabilities: ExecutorCapabilityDeclarationSchema.partial().optional(),
  /** Issue an independent revocable bot token immediately (e.g. for external executors). */
  issueToken: z.boolean().optional(),
  /** Optional Routine Webhook + Remote MCP external connector configuration applied immediately on creation. */
  externalConnector: ExternalConnectorPutBody.optional(),
  /** Also provision on an online bot host if available (defaults to false for `external`, true for `custom` when online). */
  provisionOnHost: z.boolean().optional(),
}).strict()

const BotRegistryPatchBody = z.object({
  name: z.string().min(1).max(120).optional(),
  role: z.string().max(300).nullable().optional(),
  instructions: z.string().max(20_000).nullable().optional(),
  color: z.string().max(40).nullable().optional(),
  model: z.string().max(200).nullable().optional(),
  effort: z.string().max(100).nullable().optional(),
  followChiefConfig: z.boolean().optional(),
  permissionMode: BotPermissionModeSchema.optional(),
  permissionModeId: z.string().min(1).max(80).nullable().optional(),
  executionStance: BotExecutionStanceSchema.optional(),
  reportsTo: Id.nullable().optional(),
  status: z.enum(['active', 'disabled']).optional(),
}).strict()

const BotCapabilitiesQuery = z.object({
  executionMode: BotExecutionModeSchema.optional(),
  executorKind: BotExecutorKindSchema.optional(),
  deviceId: Id.optional(),
  agentId: Id.optional(),
})

const BotDocsListQuery = z.object({
  prefix: z.string().max(200).optional(),
  q: z.string().min(1).max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
})

const BotDocReadQuery = z.object({
  path: DocPath,
  sessionId: Id.optional(),
})

const BotMemoryPutBody = z.object({
  body: z.string().max(MAX_BODY_CHARS),
  base_revision: z.number().int().min(0).optional(),
  lang: Lang.default('zh'),
  description: z.string().max(500).optional(),
  sessionId: Id.optional(),
  /** Target either the bot's own memory (`self`, default) or shared root `memory` (Chief only). */
  target: z.enum(['self', 'shared']).default('self'),
}).strict()

const BotDocsCommitBody = z.object({
  sessionId: Id.optional(),
  lang: Lang.default('zh'),
  description: z.string().max(500).default('bot server-side document commit'),
  writes: z.array(z.object({
    path: DocPath,
    body: z.string().max(MAX_BODY_CHARS),
    base_revision: z.number().int().min(0).optional(),
  })).min(1).max(20),
}).strict()

const BotExecutorAuthPutBody = z.object({
  engine: z.enum(['claude', 'codex', 'antigravity']),
  mode: z.enum(['api_key', 'gateway', 'isolated_auth']).optional(),
  apiKey: z.string().min(1).max(2_000).optional(),
  authToken: z.string().min(1).max(2_000).optional(),
  baseUrl: z.string().max(500).nullable().optional(),
  model: z.string().max(200).nullable().optional(),
}).strict()

const BotFallbackBody = z.object({
  reason: z.string().max(500).optional(),
}).strict()

export interface BotRoutesDeps {
  hub: Hub
  registry: BotRegistryService
  injection: BotInjectionService
  externalBots?: ExternalBotService | undefined
  rest: RateLimiter
  tokenize?: ((text: string) => string) | undefined
  docNow?: (() => number) | undefined
}

export async function registerBotRoutes(app: FastifyInstance, d: BotRoutesDeps): Promise<void> {
  const { hub, registry, injection, externalBots, rest } = d

  const bearer = (req: FastifyRequest): string | undefined => {
    const h = req.headers.authorization
    return typeof h === 'string' && h.toLowerCase().startsWith('bearer ') ? h.slice(7).trim() : undefined
  }
  const parse = <T extends z.ZodType>(schema: T, data: unknown): z.infer<T> => {
    const r = schema.safeParse(data)
    if (!r.success) throw new ProtocolError('E_VALIDATION', 'invalid request', { issues: issuesOf(r.error) as unknown as JsonValue })
    return r.data
  }
  const userAuth = async (req: FastifyRequest, need: 'read' | 'write' | 'full' = 'read'): Promise<Principal> => {
    rest.hit(req.ip)
    const p = await hub.auth.authenticate(bearer(req), req.ip)
    if (p.kind === 'token' && p.role !== 'client') throw new ProtocolError('E_FORBIDDEN', 'a client or admin token is required')
    if (need !== 'read') requireScope(p, need, 'this operation')
    return p
  }
  const chiefRuntimeAuth = async (req: FastifyRequest): Promise<Principal> => {
    rest.hit(req.ip)
    const p = await hub.auth.authenticate(bearer(req), req.ip, { allowAgent: true })
    if (p.kind === 'token' && !(p.agent === true && p.role === 'client')) {
      throw new ProtocolError('E_FORBIDDEN', 'an agent-scope (or admin) token is required')
    }
    if (p.kind === 'token' && (p.projectId !== undefined || p.agentId !== undefined || (p.botKind !== undefined && p.botKind !== 'chief'))) {
      throw new ProtocolError('E_FORBIDDEN', 'sub-bot token cannot access chief/bot-registry')
    }
    return p
  }
  const botScopedAuth = async (
    req: FastifyRequest,
    botId: string,
    opts: { allowHostDelegate?: boolean; allowHumanClientRead?: boolean } = {},
  ): Promise<Principal> => {
    rest.hit(req.ip)
    const p = await hub.auth.authenticate(bearer(req), req.ip, { allowAgent: true })
    // Batch 1 Gate 1: never allow self-declared identity headers to override bearer token identity.
    const rawBotHeader = req.headers['x-anywhere-bot-id']
    if (rawBotHeader !== undefined) {
      const hdr = (Array.isArray(rawBotHeader) ? rawBotHeader[0] : rawBotHeader)?.trim() ?? ''
      const expected = p.kind === 'token' && p.agentId !== undefined ? p.agentId : CHIEF_BOT_ID
      if (hdr !== '' && hdr !== expected) {
        throw new ProtocolError('E_FORBIDDEN', 'x-anywhere-bot-id header cannot override token-bound bot identity')
      }
    }
    if (p.kind === 'admin') return p
    if (opts.allowHumanClientRead === true && p.role === 'client' && p.agent !== true) return p
    injection.assertCallerAuthorized(botId, p, { allowHostDelegate: opts.allowHostDelegate === true })
    return p
  }

  const docDeps = (): DocDeps => ({
    db: hub.db,
    log: hub.log,
    emit: timelineSink(hub.store),
    ...(d.tokenize ? { tokenize: d.tokenize } : {}),
    ...(d.docNow ? { now: d.docNow } : {}),
  })

  const memoryMcp = new BotMemoryMcpServer({
    db: hub.db,
    hub,
    log: hub.log,
    registry,
    ...(d.tokenize ? { tokenize: d.tokenize } : {}),
    ...(d.docNow ? { docNow: d.docNow } : {}),
  })

  // ── 1. Platform Default Hosting Mode (default: 'server') ──────────────────────────────────────────
  app.get('/api/v1/bots/hosting', async (req) => {
    await userAuth(req)
    return registry.listHostingTargets()
  })
  app.put('/api/v1/bots/hosting', async (req) => {
    const p = await userAuth(req, 'write')
    const b = parse(HostingPatchBody, req.body ?? {})
    const actor = p.kind === 'token' ? p.tokenId : 'admin'
    const mode = await registry.setDefaultExecutionMode(b.defaultExecutionMode, actor)
    await hub.auth.audit(p, 'bots.hosting.update', 'bot_hosting_config', '1', { defaultExecutionMode: mode })
    return { defaultExecutionMode: mode }
  })

  // ── 2. Built-in Host Registry Sync (Chief runtime / admin only) ───────────────────────────────────
  app.get('/api/v1/chief/bot-registry', async (req) => {
    await chiefRuntimeAuth(req)
    return registry.exportForHost()
  })

  // ── 3. Server-Side Bot Registry CRUD ──────────────────────────────────────────────────────────────
  app.get('/api/v1/bots/registry', async (req) => {
    await userAuth(req)
    const rawQ = (req.query ?? {}) as Record<string, unknown>
    const q = parse(z.object({
      includeDeleted: z.enum(['true', 'false']).optional(),
      executionMode: BotExecutionModeSchema.optional(),
      kind: BotKindSchema.optional(),
    }), rawQ)
    const [defaultExecutionMode, bots] = await Promise.all([
      registry.getDefaultExecutionMode(),
      registry.listBots({
        includeDeleted: q.includeDeleted === 'true',
        ...(q.executionMode ? { executionMode: q.executionMode } : {}),
        ...(q.kind ? { kind: q.kind } : {}),
      }),
    ])
    return { defaultExecutionMode, bots }
  })

  app.post('/api/v1/bots/registry', async (req, reply) => {
    const p = await userAuth(req, 'write')
    const b = parse(BotRegistryCreateBody, req.body ?? {})
    const defaultMode = await registry.getDefaultExecutionMode()
    const executionMode = b.executionMode ?? defaultMode
    const executorKind = b.executorKind ?? (b.kind === 'external' ? 'external-mcp' : 'dsh-builtin')

    const botId = b.id ?? (b.kind === 'external' ? newId('ext') : newId('bot'))
    if (botId === CHIEF_BOT_ID || botId === 'ag_monitor' || botId === 'ag_reporter' || botId === 'dsh') {
      throw new ProtocolError('E_FORBIDDEN', 'reserved system bot id cannot be created via registry API', { botId })
    }
    const existing = await registry.getBot(botId)
    if (existing && existing.status !== 'deleted') {
      throw new ProtocolError('E_CONFLICT', 'bot id already exists in registry', { botId })
    }

    // Verify capability parity before committing the new Bot record!
    const perm = await registry.computePermissionProfile({ id: botId, kind: b.kind })
    let createAgentDecl: import('@anywhereai/protocol').AgentDecl | undefined
    let createDeviceCaps: readonly string[] | undefined
    let createDeviceTransport: string | undefined
    const targetAgentId = b.hostAgentId ?? botId
    if (b.hostDeviceId) {
      const dev = await hub.auth.getDevice(b.hostDeviceId)
      const hello = dev?.node_hello as import('@anywhereai/protocol').NodeHello | null | undefined
      createAgentDecl = hello?.agents?.find((a) => a.id === targetAgentId)
      const metaObj = hello?.meta as Record<string, unknown> | undefined
      const rawCaps = metaObj?.['capabilities']
      createDeviceCaps = Array.isArray(rawCaps) ? rawCaps.filter((x): x is string => typeof x === 'string') : undefined
      if (typeof metaObj?.['transport'] === 'string') createDeviceTransport = metaObj['transport']
    }
    if (b.externalConnector && externalBots) {
      // Pre-validate Routine Webhook URL before committing the Bot row so invalid/SSRF URLs never leave half-created Bots!
      externalBots.validateTriggerUrl(b.externalConnector.triggerUrl)
    }

    const declared = resolveExecutorCapabilities({
      executionMode,
      executorKind,
      agentDecl: createAgentDecl,
      targetAgentId,
      deviceCapabilities: createDeviceCaps,
      deviceTransport: createDeviceTransport,
      hasLocalVaultMirror: executionMode === 'server' && executorKind === 'dsh-builtin' ? Boolean(hub.cfg.AA_VAULT) : false,
      overrides: {
        ...(b.externalConnector
          ? {
              wakeTransport: 'routine_webhook' as const,
              webhookConfigured: true,
              callbackReachable: true,
              authReady: true,
              isolatedRuntime: true,
              offlineCapable: true,
            }
          : {}),
        ...(b.declaredCapabilities ?? {}),
      },
    })
    const parity = evaluateCapabilityParity({
      botKind: b.kind,
      executionMode,
      executorKind,
      declared,
      ...(executorKind === 'acp' ? { dialectId: resolveAcpDialectId(createAgentDecl, targetAgentId) } : {}),
      allowedTools: perm.allowedTools,
      vaultWriteScope: perm.vaultWriteScope,
    })
    if (parity.status === 'rejected') {
      throw new ProtocolError('E_CAPABILITY_UNSUPPORTED', `executor (${executorKind}/${executionMode}) cannot run this ${b.kind} bot`, {
        botId,
        capabilityParity: parity as unknown as JsonValue,
      })
    }

    const bot = await registry.upsertBot({
      id: botId,
      kind: b.kind,
      name: b.name,
      role: b.role ?? null,
      instructions: b.instructions ?? null,
      color: b.color ?? null,
      reportsTo: b.reportsTo ?? CHIEF_BOT_ID,
      executionMode,
      executorKind,
      executorEngine: declared.executorEngine ?? resolveExecutorEngine({ executorKind, agentDecl: createAgentDecl, targetAgentId }),
      hostDeviceId: b.hostDeviceId ?? null,
      hostAgentId: targetAgentId,
      model: b.model ?? null,
      effort: b.effort ?? null,
      ...(b.permissionMode ? { permissionMode: b.permissionMode } : {}),
      ...(b.permissionModeId !== undefined ? { permissionModeId: b.permissionModeId } : {}),
      ...(b.executionStance !== undefined ? { executionStance: b.executionStance } : {}),
      declaredCapabilities: declared,
      legacyMirrorSource: 'server_api',
    })

    // Ensure Vault profile, memory, and bots/org entry exist (works even with zero devices online!)
    await hub.botOrg?.ensureBot({
      id: bot.id,
      name: bot.name,
      kind: 'custom',
      ...(bot.role ? { role: bot.role } : {}),
      defaultReportsTo: bot.reportsTo ?? CHIEF_BOT_ID,
    }).catch(() => undefined)

    // Ensure a durable server-side primary session exists for external / hostless bots so timeline,
    // acceptances, and wakes have an anchor immediately even when no laptop is online.
    let sessionId = bot.primarySessionId ?? undefined
    if (!sessionId) {
      sessionId = newId('ses')
      const now = Date.now()
      const initPerm = bot.executorKind === 'external-mcp' ? 'read' : (bot.permissionMode ?? 'full')
      const initModeId = bot.executorKind === 'external-mcp' ? null : (bot.permissionModeId ?? null)
      const initPlanMode = initModeId === 'plan'
      const initWrites = initPerm !== 'read'
      await hub.db.query(
        `INSERT INTO sessions(
           id, agent_id, device_id, title, title_source, state, started_by, writes, permission_mode, mode_id, plan_mode, privacy, kind,
           worker, created_at, last_at, last_read_at, bot_id, execution_mode, executor_kind
         ) VALUES ($1,$2,$3,$4,'user','idle','you',$9,$10,$11,$12,'normal','normal',false,$5,$5,$5,$6,$7,$8)`,
        [sessionId, bot.hostAgentId ?? bot.id, bot.hostDeviceId ?? null, bot.name, now, bot.id, bot.executionMode, bot.executorKind, initWrites, initPerm, initModeId, initPlanMode],
      )
      await registry.bindPrimarySession(bot.id, sessionId, bot.hostDeviceId ?? undefined, bot.hostAgentId ?? bot.id)
    }

    let issuedToken: string | undefined
    let externalSetup: { connector: unknown; callbackToken?: string; mcpSetupSnippet?: Record<string, unknown> } | undefined
    if (b.externalConnector && externalBots) {
      const cfgRes = await externalBots.configureConnector(
        bot.id,
        {
          ...b.externalConnector,
          issueCallbackToken: b.externalConnector.issueCallbackToken ?? true,
          activateExecutor: false,
        },
        p,
      )
      externalSetup = {
        connector: cfgRes.connector,
        ...(cfgRes.callbackToken ? { callbackToken: cfgRes.callbackToken } : {}),
        mcpSetupSnippet: cfgRes.mcpSetupSnippet,
      }
      if (cfgRes.callbackToken) issuedToken = cfgRes.callbackToken
    } else if (b.issueToken === true) {
      const issued = b.kind === 'external'
        ? await hub.auth.issueExternalBotToken(p, { agentId: bot.id, ...(bot.hostDeviceId ? { deviceId: bot.hostDeviceId } : {}) })
        : await hub.auth.issueCustomBotToken(p, { agentId: bot.id, ...(bot.hostDeviceId ? { deviceId: bot.hostDeviceId } : {}) })
      issuedToken = issued.token
    }

    const finalBot = (await registry.getBot(bot.id)) ?? bot
    await hub.auth.audit(p, 'bot.registry.create', 'bot', bot.id, {
      kind: bot.kind,
      executionMode: bot.executionMode,
      executorKind: bot.executorKind,
      sessionId,
      tokenIssued: issuedToken !== undefined,
      externalConnectorConfigured: externalSetup !== undefined,
    })
    void reply.status(201)
    return {
      bot: finalBot,
      sessionId,
      ...(issuedToken !== undefined ? { token: issuedToken } : {}),
      ...(externalSetup ? { externalConnector: externalSetup.connector, mcpSetupSnippet: externalSetup.mcpSetupSnippet } : {}),
    }
  })

  app.get('/api/v1/bots/:agentId', async (req) => {
    await userAuth(req)
    const { agentId } = parse(AgentIdParam, req.params)
    const bot = await registry.resolveBotIdOrAlias(agentId)
    if (!bot || bot.status === 'deleted') {
      throw new ProtocolError('E_NOT_FOUND', 'bot not found', { agentId })
    }
    const [switches, receipts] = await Promise.all([
      registry.listSwitches(bot.id, 10),
      injection.listReceipts(bot.id, 10),
    ])
    return { bot, switches, injectionReceipts: receipts }
  })

  app.patch('/api/v1/bots/:agentId', async (req) => {
    const p = await userAuth(req, 'write')
    const { agentId } = parse(AgentIdParam, req.params)
    const b = parse(BotRegistryPatchBody, req.body ?? {})
    const { bot, pendingConfig } = await registry.updateBotWithResult(agentId, b)
    await hub.auth.audit(p, 'bot.registry.update', 'bot', agentId, { fields: Object.keys(b) })
    return { bot, ...(pendingConfig ? { deferred: true, pendingConfig } : {}) }
  })

  // ── 4. Capability Parity Inspection / Dry-Run ─────────────────────────────────────────────────────
  app.get('/api/v1/bots/:agentId/capabilities', async (req) => {
    const { agentId } = parse(AgentIdParam, req.params)
    await botScopedAuth(req, agentId, { allowHumanClientRead: true })
    const q = parse(BotCapabilitiesQuery, req.query ?? {})
    const bot = await registry.getBot(agentId)
    if (!bot || bot.status === 'deleted') {
      throw new ProtocolError('E_NOT_FOUND', 'bot not found', { agentId })
    }
    const executionMode = q.executionMode ?? bot.executionMode
    const executorKind = q.executorKind ?? bot.executorKind
    const targetDeviceId = q.deviceId ?? bot.hostDeviceId ?? undefined
    const targetAgentId = q.agentId ?? bot.hostAgentId ?? bot.id
    let agentDecl
    let deviceCaps: readonly string[] | undefined
    let deviceTransport: string | undefined
    if (targetDeviceId) {
      const dev = await hub.auth.getDevice(targetDeviceId)
      const hello = dev?.node_hello as import('@anywhereai/protocol').NodeHello | null | undefined
      agentDecl = hello?.agents?.find((a) => a.id === targetAgentId)
      const metaObj = hello?.meta as Record<string, unknown> | undefined
      const rawCaps = metaObj?.['capabilities']
      deviceCaps = Array.isArray(rawCaps) ? rawCaps.filter((x): x is string => typeof x === 'string') : undefined
      if (typeof metaObj?.['transport'] === 'string') deviceTransport = metaObj['transport']
    }
    const declared = resolveExecutorCapabilities({
      executionMode,
      executorKind,
      agentDecl,
      targetAgentId,
      deviceCapabilities: deviceCaps,
      deviceTransport,
      hasLocalVaultMirror: executionMode === 'server' && executorKind === 'dsh-builtin' ? Boolean(hub.cfg.AA_VAULT) : undefined,
      overrides: q.executionMode || q.executorKind || q.deviceId ? undefined : bot.declaredCapabilities,
    })
    const parity = evaluateCapabilityParity({
      botKind: bot.kind,
      executionMode,
      executorKind,
      declared,
      ...(executorKind === 'acp' ? { dialectId: resolveAcpDialectId(agentDecl, targetAgentId) } : {}),
      allowedTools: bot.permissionProfile.allowedTools,
      vaultWriteScope: bot.permissionProfile.vaultWriteScope,
    })
    return { botId: bot.id, declaredCapabilities: declared, capabilityParity: parity }
  })

  // ── 4b. Batch 3 Executor Candidate Catalog, One-Click Fallback, Circuit Breaker Reset & Isolated Auth ──
  app.get('/api/v1/bots/:agentId/executors', async (req) => {
    await userAuth(req)
    const { agentId } = parse(AgentIdParam, req.params)
    return registry.listExecutorCandidates(agentId)
  })

  app.post('/api/v1/bots/:agentId/fallback-default', async (req) => {
    const p = await userAuth(req, 'write')
    const { agentId } = parse(AgentIdParam, req.params)
    const b = parse(BotFallbackBody, req.body ?? {})
    const actor = p.kind === 'token' ? p.tokenId : 'admin'
    const result = await hub.fallbackBotToDefault(agentId, actor, b.reason)
    await hub.auth.audit(p, 'bot.fallback_default', 'bot', agentId, {
      executionMode: result.bot.executionMode,
      executorKind: result.bot.executorKind,
      hostDeviceId: result.bot.hostDeviceId,
      sessionId: result.sessionId,
      preserved: result.preserved,
    })
    return result
  })

  app.post('/api/v1/bots/:agentId/circuit-breaker/reset', async (req) => {
    const p = await userAuth(req, 'write')
    const { agentId } = parse(AgentIdParam, req.params)
    const bot = await resolveBotOrThrow(agentId)
    await registry.clearCircuitBreaker(bot.id)
    // Evict any cached/hydrated revoked executor token so the next turn re-hydrates a fresh valid token cleanly.
    await hub.invalidateRevokedExecutorTokenCache(bot.id).catch(() => undefined)
    hub.clearHydratedBotSessionsForBot(bot.id)
    hub.onBotExecutorRecovered?.(bot.id)
    await hub.auth.audit(p, 'bot.circuit_breaker.reset', 'bot', bot.id, {})
    return { ok: true, bot: (await registry.getBot(bot.id))! }
  })

  app.get('/api/v1/bots/:agentId/executor-auth', async (req) => {
    await userAuth(req)
    const { agentId } = parse(AgentIdParam, req.params)
    const bot = await resolveBotOrThrow(agentId)
    return { botId: bot.id, executorAuth: bot.executorAuth ?? { configured: false } }
  })

  app.put('/api/v1/bots/:agentId/executor-auth', async (req) => {
    const p = await userAuth(req, 'write')
    const { agentId } = parse(AgentIdParam, req.params)
    const b = parse(BotExecutorAuthPutBody, req.body ?? {})
    const summary = await registry.setExecutorAuth(agentId, b)
    hub.clearHydratedBotSessionsForBot(agentId)
    await hub.auth.audit(p, 'bot.executor_auth.update', 'bot', agentId, {
      engine: summary.engine,
      mode: summary.mode,
      hasBaseUrl: Boolean(summary.baseUrl),
    })
    return { botId: agentId, executorAuth: summary }
  })

  app.delete('/api/v1/bots/:agentId/executor-auth', async (req) => {
    const p = await userAuth(req, 'write')
    const { agentId } = parse(AgentIdParam, req.params)
    await registry.clearExecutorAuth(agentId)
    hub.clearHydratedBotSessionsForBot(agentId)
    await hub.auth.audit(p, 'bot.executor_auth.clear', 'bot', agentId, {})
    return { botId: agentId, executorAuth: { configured: false } }
  })

  // ── 4c. Per-Bot Memory & Vault Document MCP Endpoint (`anywhere-memory`) ──────────────────────────
  app.get('/api/v1/bots/:agentId/mcp', async (req, reply) => {
    const { agentId } = parse(AgentIdParam, req.params)
    await botScopedAuth(req, agentId)
    return reply.status(405).header('allow', 'POST').send({ error: { code: 'E_UNSUPPORTED_METHOD', message: 'stateless Streamable HTTP MCP requires POST' } })
  })

  app.post('/api/v1/bots/:agentId/mcp', async (req, reply) => {
    const { agentId } = parse(AgentIdParam, req.params)
    await botScopedAuth(req, agentId)
    const bot = await resolveBotOrThrow(agentId)
    const out = await memoryMcp.handle(req.body, bot)
    void reply.status(out.status)
    return out.body === undefined ? reply.send() : out.body
  })

  // ── 4d. Batch 3 External Bot Integration (Routine Webhook Wakeup + Unified Remote MCP) ────────────
  const requireExternalService = (): ExternalBotService => {
    if (!externalBots) {
      throw new ProtocolError('E_UNSUPPORTED_METHOD', 'external bot service is not initialized')
    }
    return externalBots
  }

  app.get('/api/v1/bots/:agentId/external/connector', async (req) => {
    await userAuth(req)
    const { agentId } = parse(AgentIdParam, req.params)
    const bot = await resolveBotOrThrow(agentId)
    const svc = requireExternalService()
    const [connector, jobs] = await Promise.all([
      svc.getConnectorView(bot.id),
      svc.listJobs(bot.id, 20),
    ])
    return {
      botId: bot.id,
      botKind: bot.kind,
      roleAllowed: isExternalBotRoleAllowed(bot.kind),
      connector,
      jobs,
    }
  })

  app.put('/api/v1/bots/:agentId/external/connector', async (req) => {
    const p = await userAuth(req, 'write')
    const { agentId } = parse(AgentIdParam, req.params)
    const b = parse(ExternalConnectorPutBody, req.body ?? {})
    return requireExternalService().configureConnector(agentId, b, p)
  })

  app.post('/api/v1/bots/:agentId/external/token/rotate', async (req) => {
    const p = await userAuth(req, 'write')
    const { agentId } = parse(AgentIdParam, req.params)
    return requireExternalService().rotateToken(agentId, p)
  })

  app.post('/api/v1/bots/:agentId/external/token/revoke', async (req) => {
    const p = await userAuth(req, 'write')
    const { agentId } = parse(AgentIdParam, req.params)
    return requireExternalService().revokeToken(agentId, p, 'revoked_by_user')
  })

  app.post('/api/v1/bots/:agentId/external/wake', async (req) => {
    const p = await userAuth(req, 'write')
    const { agentId } = parse(AgentIdParam, req.params)
    const b = parse(ExternalWakePostBody, req.body ?? {})
    const res = await requireExternalService().triggerManualWake(agentId, b)
    await hub.auth.audit(p, 'bot.external.wake', 'bot', agentId, { jobId: res.job.id, status: res.job.status })
    return res
  })

  app.get('/api/v1/bots/:agentId/external/jobs', async (req) => {
    await userAuth(req)
    const { agentId } = parse(AgentIdParam, req.params)
    await resolveBotOrThrow(agentId)
    const q = parse(z.object({ limit: z.coerce.number().int().min(1).max(100).default(25) }), req.query ?? {})
    const jobs = await requireExternalService().listJobs(agentId, q.limit)
    return { botId: agentId, jobs }
  })

  app.post('/api/v1/bots/:agentId/external/jobs/:jobId/retry', async (req) => {
    const p = await userAuth(req, 'write')
    const { agentId, jobId } = parse(AgentJobParam, req.params)
    const res = await requireExternalService().retryJob(agentId, jobId)
    await hub.auth.audit(p, 'bot.external.job_retry', 'bot', agentId, { jobId, status: res.job.status })
    return res
  })

  app.post('/api/v1/bots/:agentId/external/jobs/:jobId/cancel', async (req) => {
    const p = await userAuth(req, 'write')
    const { agentId, jobId } = parse(AgentJobParam, req.params)
    const b = parse(ExternalJobCancelBody, req.body ?? {})
    const job = await requireExternalService().cancelJob(agentId, jobId, b.reason ?? 'cancelled_by_user')
    await hub.auth.audit(p, 'bot.external.job_cancel', 'bot', agentId, { jobId })
    return { job }
  })

  const externalMcpNoGet = async (req: FastifyRequest, reply: import('fastify').FastifyReply) => {
    const { agentId } = parse(AgentIdParam, req.params)
    await botScopedAuth(req, agentId)
    return reply.status(405).header('allow', 'POST').send({ error: { code: 'E_UNSUPPORTED_METHOD', message: 'stateless Streamable HTTP External Bot MCP requires POST' } })
  }
  app.get('/api/v1/bots/:agentId/external/mcp', externalMcpNoGet)
  app.delete('/api/v1/bots/:agentId/external/mcp', externalMcpNoGet)

  app.post('/api/v1/bots/:agentId/external/mcp', async (req, reply) => {
    const { agentId } = parse(AgentIdParam, req.params)
    const p = await botScopedAuth(req, agentId)
    const bot = await resolveBotOrThrow(agentId)
    const out = await requireExternalService().handleExternalMcp(req.body, bot, p)
    void reply.status(out.status)
    return out.body === undefined ? reply.send() : out.body
  })

  // ── 5. Lossless Execution Mode Switch (server <-> local / executor rebind) ────────────────────────
  app.post('/api/v1/bots/:agentId/switch-mode', async (req) => {
    const p = await userAuth(req, 'write')
    const { agentId } = parse(AgentIdParam, req.params)
    const b = parse(BotSwitchModeRequestSchema, req.body ?? {})
    const actor = p.kind === 'token' ? p.tokenId : 'admin'
    const result = await hub.switchBotExecutionMode(agentId, b, actor)
    await hub.auth.audit(p, 'bot.switch_mode', 'bot', agentId, {
      executionMode: result.bot.executionMode,
      executorKind: result.bot.executorKind,
      hostDeviceId: result.bot.hostDeviceId,
      sessionId: result.sessionId,
      preserved: result.preserved,
      capabilityStatus: result.capabilityParity.status,
    })
    return result
  })

  // ── 6. Unified Pre-Turn Capability Injection Layer (Prepare / Ack / Receipts) ─────────────────────
  app.post('/api/v1/bots/:agentId/injection/prepare', async (req) => {
    const { agentId } = parse(AgentIdParam, req.params)
    const rawBody = (req.body ?? {}) as Record<string, unknown>
    const hostDelegate = rawBody['hostDelegate'] === true
    const p = await botScopedAuth(req, agentId, { allowHostDelegate: hostDelegate })
    const b = parse(PreTurnInjectionRequestSchema, rawBody)
    return injection.prepare(agentId, b, p, { allowHostDelegate: hostDelegate })
  })

  app.post('/api/v1/bots/:agentId/injection/ack', async (req) => {
    const { agentId } = parse(AgentIdParam, req.params)
    const rawBody = (req.body ?? {}) as Record<string, unknown>
    const hostDelegate = rawBody['hostDelegate'] === true
    const p = await botScopedAuth(req, agentId, { allowHostDelegate: hostDelegate })
    const b = parse(InjectionAckSchema, rawBody)
    return injection.ack(agentId, b, p, { allowHostDelegate: hostDelegate })
  })

  app.get('/api/v1/bots/:agentId/injection/receipts', async (req) => {
    const { agentId } = parse(AgentIdParam, req.params)
    await botScopedAuth(req, agentId, { allowHumanClientRead: true })
    const q = parse(z.object({ limit: z.coerce.number().int().min(1).max(100).default(20) }), req.query ?? {})
    return injection.listReceipts(agentId, q.limit)
  })

  // ── 7. Diskless Server-Side Bot Memory & Document API (Solves local-disk dependency!) ─────────────
  const resolveBotOrThrow = async (agentId: string): Promise<BotRegistryRecord> => {
    let bot = await registry.resolveBotIdOrAlias(agentId)
    if (!bot && agentId === CHIEF_BOT_ID) bot = await registry.ensureChiefRow()
    if (!bot || bot.status === 'deleted') throw new ProtocolError('E_NOT_FOUND', 'bot not found', { agentId })
    return bot
  }

  const resolveBotSessionId = async (bot: BotRegistryRecord, requested?: string): Promise<string> => {
    if (!requested) return bot.primarySessionId ?? `bot:${bot.id}`
    if (requested === 'system' || requested === 'vault-files' || requested === 'vault-replica') {
      throw new ProtocolError('E_FORBIDDEN', 'reserved internal session id cannot be used by bot API')
    }
    if (requested === bot.primarySessionId || requested === `bot:${bot.id}`) return requested
    const row = (await hub.db.query<{ id: string; agent_id: string; bot_id: string | null }>(
      `SELECT id, agent_id, bot_id FROM sessions WHERE id = $1 LIMIT 1`,
      [requested],
    )).rows[0]
    if (!row || (row.bot_id !== bot.id && row.agent_id !== bot.id && row.agent_id !== bot.hostAgentId)) {
      throw new ProtocolError('E_FORBIDDEN', 'sessionId does not belong to this bot', { sessionId: requested, botId: bot.id })
    }
    return row.id
  }

  const getAgentVisibleDoc = async (path: string) => {
    if (isSealedPath(path)) return null
    const doc = await getDoc(hub.db, path)
    if (!doc || isSealedPath(doc.path) || doc.agent_access === 'none') return null
    return doc
  }

  app.get('/api/v1/bots/:agentId/memory', async (req, reply) => {
    const { agentId } = parse(AgentIdParam, req.params)
    await botScopedAuth(req, agentId)
    const bot = await resolveBotOrThrow(agentId)
    const [ctx, ownDoc, sharedDoc] = await Promise.all([
      buildBotMemoryContext(hub.db, { botId: bot.id, includeActiveProjects: bot.id !== CHIEF_BOT_ID }),
      getAgentVisibleDoc(bot.memoryPath),
      getAgentVisibleDoc('memory'),
    ])
    const etag = `"${ctx.hash}"`
    void reply.header('etag', etag)
    const inm = req.headers['if-none-match']
    if (typeof inm === 'string' && inm.split(',').map((s) => s.trim()).includes(etag)) {
      return reply.status(304).send()
    }
    return {
      botId: bot.id,
      memoryPath: bot.memoryPath,
      memoryScope: bot.memoryScope,
      hash: ctx.hash,
      combinedText: ctx.text,
      ownMemory: ownDoc ? { path: ownDoc.path, revision: ownDoc.revision, body: ownDoc.body, updatedAt: ownDoc.updated_at } : null,
      sharedMemory: sharedDoc ? { path: sharedDoc.path, revision: sharedDoc.revision, body: sharedDoc.body, updatedAt: sharedDoc.updated_at } : null,
    }
  })

  app.put('/api/v1/bots/:agentId/memory', async (req, reply) => {
    const { agentId } = parse(AgentIdParam, req.params)
    await botScopedAuth(req, agentId)
    const bot = await resolveBotOrThrow(agentId)
    const b = parse(BotMemoryPutBody, req.body ?? {})
    const targetPath = b.target === 'shared' ? 'memory' : bot.memoryPath
    const writer = await registry.resolveDocWriter(bot.id)
    if (!writer) throw new ProtocolError('E_FORBIDDEN', 'cannot resolve bot document writer scope')
    const sid = await resolveBotSessionId(bot, b.sessionId)
    const result = await commit(
      {
        session: sid,
        sessionId: sid,
        source: 'agent',
        lang: b.lang,
        description: b.description ?? `bot ${bot.id} memory update`,
        writes: [{ path: targetPath, body: b.body, ...(b.base_revision !== undefined ? { base_revision: b.base_revision } : {}) }],
        deletes: [],
        docScope: [],
      },
      docDeps(),
      { writer },
    )
    if (!result.ok) {
      void reply.status(FAIL_STATUS[result.code])
    }
    return result
  })

  app.get('/api/v1/bots/:agentId/docs', async (req) => {
    const { agentId } = parse(AgentIdParam, req.params)
    await botScopedAuth(req, agentId)
    await resolveBotOrThrow(agentId)
    const q = parse(BotDocsListQuery, req.query ?? {})
    if (q.q) {
      return searchDocs(hub.db, q.q, {
        ...(q.prefix ? { prefix: q.prefix } : {}),
        limit: q.limit,
        tokenize: d.tokenize,
        excludeSealed: true,
      })
    }
    return listDocs(hub.db, {
      ...(q.prefix ? { prefix: q.prefix } : {}),
      limit: q.limit,
      excludeSealed: true,
    })
  })

  app.get('/api/v1/bots/:agentId/docs/read', async (req) => {
    const { agentId } = parse(AgentIdParam, req.params)
    await botScopedAuth(req, agentId)
    const bot = await resolveBotOrThrow(agentId)
    const q = parse(BotDocReadQuery, req.query ?? {})
    if (isSealedPath(q.path)) {
      throw new ProtocolError('E_DOC_NOT_FOUND', 'document not found')
    }
    const doc = await getAgentVisibleDoc(q.path)
    if (!doc) throw new ProtocolError('E_DOC_NOT_FOUND', 'document not found')
    // Record guide read receipt automatically when a diskless bot reads an AGENTS.md guide
    let guideReceipt: { hash: string } | undefined
    if (isGuidePath(q.path)) {
      const sid = await resolveBotSessionId(bot, q.sessionId)
      guideReceipt = await markGuideRead(sid, sid, q.path, hub.db, undefined, { excludeSealed: true })
    }
    return { doc, ...(guideReceipt ? { guideReceipt } : {}) }
  })

  app.post('/api/v1/bots/:agentId/docs/commit', async (req, reply) => {
    const { agentId } = parse(AgentIdParam, req.params)
    await botScopedAuth(req, agentId)
    const bot = await resolveBotOrThrow(agentId)
    const b = parse(BotDocsCommitBody, req.body ?? {})
    const writer = await registry.resolveDocWriter(bot.id)
    if (!writer) throw new ProtocolError('E_FORBIDDEN', 'cannot resolve bot document writer scope')
    const sid = await resolveBotSessionId(bot, b.sessionId)
    const result = await commit(
      {
        session: sid,
        sessionId: sid,
        source: 'agent',
        lang: b.lang,
        description: b.description,
        writes: b.writes,
        deletes: [],
        docScope: [],
      },
      docDeps(),
      { writer },
    )
    if (!result.ok) {
      void reply.status(FAIL_STATUS[result.code])
    }
    return result
  })
}
