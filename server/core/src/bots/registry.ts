/**
 * Server-Side Bot Registry Service (`bots` table — Single Source of Truth, Outcome 1 & 2). Own work.
 *
 * Unifies Bot identity, permissions, memory ownership, org hierarchy, execution placement (`server` default | `local`),
 * executor binding, and capability parity on Core PostgreSQL while maintaining dual-run mirror compatibility
 * with legacy DS-Bot `state.json` (`devices.node_hello`) and Vault `bots/org.md`.
 *
 * Coexistence with Batch 1 security gates:
 * - Never weakens cryptographic `device_tokens.bot_kind` enforcement on `/api/v1/mcp` or `/api/v1/chief/*`.
 * - `canEditOrg` is ALWAYS `true` strictly for `kind === 'chief'` and `false` for every other Bot kind.
 * - `monitor` and `reporter` ALWAYS have `canAccessMcpRelay: false` and strict read-only / journal-only write scopes.
 * - Legacy `node_hello` mirroring NEVER resurrects deleted bots and NEVER overwrites server-authoritative
 *   `reports_to`, `execution_mode`, or `permission_profile`.
 */
import {
  CHIEF_BOT_ID,
  CHIEF_BOT_NAME,
  CHIEF_MEMORY_PATH,
  botDirSegment,
  botMemoryPath,
  botProfilePath,
  projectConfigDocPath,
  projectDirOf,
  type BotOrgKind,
} from '@anywhereai/docs'
import {
  BATCH3_ENABLED_CLI_EXECUTORS,
  CHIEF_TOOL_NAMES,
  CUSTOM_BOT_DEFAULT_TOOL_NAMES,
  DEFAULT_BOT_EXECUTION_MODE,
  DEFAULT_BOT_PERMISSION_MODE,
  defaultExecutionStanceForKind,
  ENABLED_ACP_BOT_EXECUTORS,
  EXTERNAL_BOT_ALLOWED_ROLES,
  PROJECT_BOT_TOOLS,
  ProtocolError,
  isBuiltinMonitorBotName,
  isBuiltinReporterBotName,
  isEnabledAcpBotExecutor,
  isExternalBotRoleAllowed,
  nativeModeForTier,
  resolveTierForNativeMode,
  type AgentDecl,
  type BotCircuitBreakerState,
  type BotExecutionMode,
  type BotExecutionStance,
  type BotExecutorAuthSummary,
  type BotExecutorEngine,
  type BotExecutorKind,
  type BotKind,
  type BotMemoryScope,
  type BotPermissionMode,
  type BotPermissionProfile,
  type BotRegistryRecord,
  type BotRuntimeHealthStatus,
  type BotStatus,
  type BotVaultWriteScope,
  type CapabilityParityReport,
  type CapabilityParityStatus,
  type ExecutorCapabilityDeclaration,
  type NodeHello,
} from '@anywhereai/protocol'
import type { Db, Tx } from '../db/pool.ts'
import type { Config } from '../config.ts'
import type { Log } from '../util/logger.ts'
import { KeyedQueue } from '../util/sync.ts'
import type { DeferredSessionConfig, Hub } from '../hub/hub.ts'
import type { DocWriter } from '../docs/paths.ts'
import { SecretVault } from '../sources/secrets.ts'
import { MONITOR_BOT_NAME, MONITOR_BOT_TOOLS } from '../extract/worker.ts'
import { REPORTER_BOT_NAME, REPORTER_BOT_TOOLS } from '../reports/runner.ts'
import {
  evaluateCapabilityParity,
  filterAdaptivePlatformTools,
  resolveAcpDialectId,
  resolveExecutorCapabilities,
  resolveExecutorEngine,
  sanitizeProbedNativeTools,
} from './capabilities.ts'
import type { BotOrgSnapshot } from './org.ts'

export interface DecryptedBotExecutorAuth {
  engine: 'claude' | 'codex' | 'antigravity'
  mode: 'api_key' | 'gateway' | 'isolated_auth'
  apiKey?: string | undefined
  authToken?: string | undefined
  baseUrl?: string | undefined
  model?: string | undefined
}

export interface SetBotExecutorAuthInput {
  engine: 'claude' | 'codex' | 'antigravity'
  mode?: 'api_key' | 'gateway' | 'isolated_auth' | undefined
  apiKey?: string | undefined
  authToken?: string | undefined
  baseUrl?: string | null | undefined
  model?: string | null | undefined
}

export interface BotExecutorCandidate {
  key: string
  executionMode: BotExecutionMode
  executorKind: BotExecutorKind
  executorEngine: BotExecutorEngine
  enabledInPhase: boolean
  selectable: boolean
  installed: boolean
  online: boolean
  authReady: boolean
  offlineCapable: boolean
  isolatedRuntime: boolean
  deviceId: string | null
  deviceName: string | null
  agentId: string | null
  label: string
  agentState?: string | undefined
  loginHint?: string | undefined
  capabilityParity: CapabilityParityReport
  isCurrent: boolean
}

export interface BotRegistryDeps {
  db: Db
  hub: Hub
  cfg: Config
  log: Log
  vault?: SecretVault | undefined
  now?: (() => number) | undefined
}

interface BotRow {
  id: string
  kind: BotKind
  name: string
  role: string | null
  instructions: string | null
  color: string | null
  status: BotStatus
  permission_profile: BotPermissionProfile | Record<string, unknown>
  memory_path: string
  profile_path: string | null
  memory_scope: BotMemoryScope
  reports_to: string | null
  project_id: string | null
  execution_mode: BotExecutionMode
  executor_kind: BotExecutorKind
  executor_engine: BotExecutorEngine | null
  host_device_id: string | null
  host_agent_id: string | null
  primary_session_id: string | null
  model: string | null
  effort: string | null
  follow_chief_config: boolean | null
  permission_mode: BotPermissionMode | null
  permission_mode_id: string | null
  execution_stance: BotExecutionStance | null
  declared_capabilities: Partial<ExecutorCapabilityDeclaration> | null
  capability_status: CapabilityParityStatus
  capability_report: CapabilityParityReport | null
  runtime_health: BotRuntimeHealthStatus | null
  circuit_breaker: BotCircuitBreakerState | null
  executor_auth_meta: BotExecutorAuthSummary | null
  legacy_mirror_source: string | null
  legacy_mirror_at: number | null
  version: number
  created_at: number
  updated_at: number
  deleted_at: number | null
}

export interface UpsertBotInput {
  id: string
  kind: BotKind
  name: string
  role?: string | null | undefined
  instructions?: string | null | undefined
  color?: string | null | undefined
  status?: BotStatus | undefined
  reportsTo?: string | null | undefined
  projectId?: string | null | undefined
  executionMode?: BotExecutionMode | undefined
  executorKind?: BotExecutorKind | undefined
  executorEngine?: BotExecutorEngine | undefined
  hostDeviceId?: string | null | undefined
  hostAgentId?: string | null | undefined
  primarySessionId?: string | null | undefined
  model?: string | null | undefined
  effort?: string | null | undefined
  followChiefConfig?: boolean | undefined
  permissionMode?: BotPermissionMode | undefined
  permissionModeId?: string | null | undefined
  executionStance?: BotExecutionStance | undefined
  declaredCapabilities?: Partial<ExecutorCapabilityDeclaration> | undefined
  legacyMirrorSource?: string | null | undefined
}

export interface UpdateBotPatch {
  name?: string | undefined
  role?: string | null | undefined
  instructions?: string | null | undefined
  color?: string | null | undefined
  model?: string | null | undefined
  effort?: string | null | undefined
  followChiefConfig?: boolean | undefined
  permissionMode?: BotPermissionMode | undefined
  permissionModeId?: string | null | undefined
  executionStance?: BotExecutionStance | undefined
  reportsTo?: string | null | undefined
  status?: Exclude<BotStatus, 'deleted'> | undefined
}

export interface HostBotExportItem {
  id: string
  kind: BotKind
  name: string
  role: string | null
  instructions: string | null
  color: string | null
  status: BotStatus
  memoryPath: string
  profilePath: string | null
  memoryScope: BotMemoryScope
  reportsTo: string | null
  supervisorName: string | null
  subordinates: Array<{ id: string; name: string; kind: BotKind; profilePath: string | null }>
  projectId: string | null
  executionMode: BotExecutionMode
  executorKind: BotExecutorKind
  hostDeviceId: string | null
  hostAgentId: string | null
  primarySessionId: string | null
  model: string | null
  effort: string | null
  followChiefConfig?: boolean
  inheritedFromChief?: boolean
  permissionMode: BotPermissionMode
  permissionModeId: string | null
  executionStance: BotExecutionStance
  permissionProfile: BotPermissionProfile
  capabilityStatus: CapabilityParityStatus
  version: number
}

export interface HostBotRegistryExport {
  defaultExecutionMode: BotExecutionMode
  generatedAt: number
  bots: HostBotExportItem[]
}

const BOT_COLS = `id, kind, name, role, instructions, color, status, permission_profile, memory_path, profile_path, memory_scope,
  reports_to, project_id, execution_mode, executor_kind, executor_engine, host_device_id, host_agent_id, primary_session_id,
  model, effort, follow_chief_config, permission_mode, permission_mode_id, execution_stance, declared_capabilities, capability_status, capability_report, runtime_health, circuit_breaker, executor_auth_meta,
  legacy_mirror_source, legacy_mirror_at, version, created_at, updated_at, deleted_at`

function maskSecretHint(secret: string): string {
  const s = secret.trim()
  if (s.length <= 8) return '****'
  return `${s.slice(0, 4)}...${s.slice(-4)}`
}

export function botKindToOrgKind(kind: BotKind): BotOrgKind | null {
  switch (kind) {
    case 'chief': return null
    case 'project': return 'project-bot'
    case 'monitor': return 'monitor'
    case 'reporter': return 'reporter'
    case 'custom':
    case 'external':
    default: return 'custom'
  }
}

export function orgKindToBotKind(kind: BotOrgKind): Exclude<BotKind, 'chief'> {
  switch (kind) {
    case 'project-bot': return 'project'
    case 'monitor': return 'monitor'
    case 'reporter': return 'reporter'
    case 'custom':
    default: return 'custom'
  }
}

export function defaultMemoryScopeForKind(kind: BotKind): BotMemoryScope {
  switch (kind) {
    case 'chief': return 'chief_full'
    case 'project': return 'project_and_shared'
    case 'monitor': return 'read_only'
    case 'reporter':
    case 'custom':
    case 'external':
    default: return 'own_and_shared'
  }
}

export function defaultPermissionModeForKind(kind: BotKind): BotPermissionMode {
  switch (kind) {
    case 'monitor': return 'read'
    case 'reporter': return 'write'
    case 'chief':
    case 'project':
    case 'custom':
    case 'external':
    default: return DEFAULT_BOT_PERMISSION_MODE
  }
}

export function inferExecutionModeFromDeviceHello(hello: NodeHello | null | undefined): BotExecutionMode {
  const rawCaps = (hello?.meta as Record<string, unknown> | undefined)?.['capabilities']
  const caps = new Set(Array.isArray(rawCaps) ? rawCaps.filter((x): x is string => typeof x === 'string') : [])
  if (caps.has('server-bot-host')) return 'server'
  if (caps.has('local-bot-host')) return 'local'
  return DEFAULT_BOT_EXECUTION_MODE
}

/** A super declaration proves host support but only the Chief can run as that agent. */
export function resolveDshAgent(
  bot: BotRegistryRecord, deviceId: string, agents: AgentDecl[], bindings: Map<string, string>,
): AgentDecl | undefined {
  if (bot.kind === 'chief') return agents.find(a => a.kind === 'super')
  const active = bot.executorKind === 'dsh-builtin' && bot.hostDeviceId === deviceId ? bot.hostAgentId : null
  for (const id of [active, bindings.get(deviceId), bot.id]) {
    const agent = id && agents.find(a => a.kind === 'server-bot' && a.id === id)
    if (agent) return agent
  }
  // Older DSH hosts can advertise the built-in workers under host-specific IDs.
  if (bot.kind === 'monitor') return agents.find(a => a.kind === 'server-bot' && isBuiltinMonitorBotName(a.name))
  if (bot.kind === 'reporter') return agents.find(a => a.kind === 'server-bot' && isBuiltinReporterBotName(a.name))
  return undefined
}

export function inferExecutorKindForAgent(agent: AgentDecl | undefined): BotExecutorKind {
  if (!agent) return 'dsh-builtin'
  if (agent.kind === 'super' || agent.kind === 'server-bot') return 'dsh-builtin'
  if (agent.capabilities?.transport === 'acp' || agent.engine?.runtime?.startsWith('acp:')) return 'acp'
  return 'local-cli'
}

function rowToRecord(r: BotRow): BotRegistryRecord {
  const rawPerm = (r.permission_profile ?? {}) as Partial<BotPermissionProfile>
  const seg = botDirSegment(r.id)
  const fallbackScope: BotVaultWriteScope = {
    mode: r.kind === 'chief'
      ? 'all_non_locked'
      : r.kind === 'project'
        ? 'project_scoped'
        : r.kind === 'reporter'
          ? 'journal_and_self'
          : r.kind === 'monitor'
            ? 'none'
            : 'self_only',
    ownPrefix: `bots/${seg}/`,
    canEditOrg: r.kind === 'chief',
  }
  const permissionProfile: BotPermissionProfile = {
    role: rawPerm.role ?? r.kind,
    allowedTools: Array.isArray(rawPerm.allowedTools) ? rawPerm.allowedTools : [],
    ...(Array.isArray(rawPerm.dynamicTools) ? { dynamicTools: rawPerm.dynamicTools } : {}),
    vaultWriteScope: rawPerm.vaultWriteScope ?? fallbackScope,
    canEditOrg: r.kind === 'chief',
    canAccessMcpRelay: r.kind !== 'monitor' && r.kind !== 'reporter',
    readOnly: r.kind === 'monitor',
  }
  return {
    id: r.id,
    kind: r.kind,
    name: r.name,
    role: r.role,
    instructions: r.instructions,
    color: r.color,
    status: r.status,
    permissionProfile,
    memoryPath: r.memory_path,
    profilePath: r.profile_path,
    memoryScope: r.memory_scope,
    reportsTo: r.reports_to,
    projectId: r.project_id,
    executionMode: r.execution_mode,
    executorKind: r.executor_kind,
    executorEngine: r.executor_engine ?? resolveExecutorEngine({ executorKind: r.executor_kind, targetAgentId: r.host_agent_id }),
    hostDeviceId: r.host_device_id,
    hostAgentId: r.host_agent_id,
    primarySessionId: r.primary_session_id,
    model: r.model,
    effort: r.effort,
    ...(r.kind === 'monitor' || r.kind === 'reporter' ? { followChiefConfig: Boolean(r.follow_chief_config) } : {}),
    permissionMode: r.kind === 'monitor'
      ? 'read'
      : r.kind === 'reporter'
        ? 'write'
        : (r.permission_mode ?? defaultPermissionModeForKind(r.kind)),
    permissionModeId: r.kind === 'monitor' || r.kind === 'reporter'
      ? null
      : (r.permission_mode_id ?? null),
    executionStance: r.kind === 'monitor'
      ? 'readonly_mcp'
      : r.kind === 'reporter'
        ? 'vault_mcp_only'
        : (r.execution_stance ?? defaultExecutionStanceForKind(r.kind)),
    declaredCapabilities: r.declared_capabilities ?? {},
    capabilityStatus: r.capability_status,
    capabilityReport: r.capability_report,
    runtimeHealth: r.runtime_health ?? 'healthy',
    circuitBreaker: r.circuit_breaker ?? null,
    executorAuth: r.executor_auth_meta ?? null,
    legacyMirrorSource: r.legacy_mirror_source,
    legacyMirrorAt: r.legacy_mirror_at !== null ? Number(r.legacy_mirror_at) : null,
    version: Number(r.version),
    createdAt: Number(r.created_at),
    updatedAt: Number(r.updated_at),
    deletedAt: r.deleted_at !== null ? Number(r.deleted_at) : null,
  }
}

export class BotRegistryService {
  private readonly db: Db
  private readonly hub: Hub
  private readonly cfg: Config
  private readonly log: Log
  private readonly vault: SecretVault
  private readonly now: () => number
  private readonly dshCreates = new KeyedQueue()

  constructor(deps: BotRegistryDeps) {
    this.db = deps.db
    this.hub = deps.hub
    this.cfg = deps.cfg
    this.log = deps.log
    this.vault = deps.vault ?? SecretVault.fromDataDir(deps.cfg.AA_DATA_DIR, deps.cfg.AA_SOURCE_SECRET_KEY)
    this.now = deps.now ?? Date.now
  }

  async dshBindings(botId: string): Promise<Map<string, string>> {
    const rows = await this.db.query<{ device_id: string; agent_id: string }>(
      `SELECT device_id, agent_id FROM bot_dsh_bindings WHERE bot_id = $1`, [botId],
    )
    const bindings = new Map<string, string>(rows.rows.map(r => [r.device_id, r.agent_id]))
    // Older installs can have switched off DSH before 0091 could backfill the active binding.
    // The same Bot's recorded switch is identity evidence; a shared Bot name is not.
    const historical = await this.db.query<{ device_id: string; agent_id: string }>(
      `SELECT DISTINCT ON (h.device_id) h.device_id, h.agent_id
         FROM (
           SELECT from_device_id AS device_id, from_agent_id AS agent_id, switched_at, id, 0 AS side
             FROM bot_execution_switches WHERE bot_id = $1 AND from_executor_kind = 'dsh-builtin'
           UNION ALL
           SELECT to_device_id, to_agent_id, switched_at, id, 1 AS side
             FROM bot_execution_switches WHERE bot_id = $1 AND to_executor_kind = 'dsh-builtin'
         ) h
        WHERE h.device_id IS NOT NULL AND h.agent_id IS NOT NULL
          AND h.agent_id NOT IN ('chief', 'dsh')
        ORDER BY h.device_id, h.switched_at DESC, h.id DESC, h.side DESC`,
      [botId],
    )
    for (const row of historical.rows) {
      if (!bindings.has(row.device_id)) bindings.set(row.device_id, row.agent_id)
    }
    return bindings
  }

  /**
   * Runtime aliases have a device-scoped canonical owner, even before an older installation
   * has backfilled bot_dsh_bindings. Never treat a display name as evidence of ownership.
   */
  private async readDshOwners(deviceId: string): Promise<Map<string, string>> {
    const rows = await this.db.query<{ bot_id: string; agent_id: string }>(
      `WITH history AS (
         SELECT DISTINCT ON (h.bot_id) h.bot_id, h.agent_id
           FROM (
             SELECT bot_id, from_agent_id AS agent_id, switched_at, id, 0 AS side
               FROM bot_execution_switches WHERE from_device_id = $1 AND from_executor_kind = 'dsh-builtin'
             UNION ALL
             SELECT bot_id, to_agent_id, switched_at, id, 1 AS side
               FROM bot_execution_switches WHERE to_device_id = $1 AND to_executor_kind = 'dsh-builtin'
           ) h
          WHERE h.agent_id IS NOT NULL AND h.agent_id NOT IN ('chief', 'dsh')
          ORDER BY h.bot_id, h.switched_at DESC, h.id DESC, h.side DESC
       ), claims AS (
         SELECT bot_id, agent_id, 0 AS rank FROM bot_dsh_bindings WHERE device_id = $1
         UNION ALL
         SELECT id, host_agent_id, 1 FROM bots
          WHERE host_device_id = $1 AND executor_kind = 'dsh-builtin' AND kind = 'project'
         UNION ALL
         SELECT h.bot_id, h.agent_id, 2 FROM history h JOIN bots b ON b.id = h.bot_id
          WHERE b.kind = 'project'
       ), preferred AS (
         SELECT DISTINCT ON (bot_id) bot_id, agent_id, rank FROM claims
          WHERE agent_id IS NOT NULL AND agent_id <> bot_id AND agent_id NOT IN ('chief','dsh')
          ORDER BY bot_id, rank
       )
       SELECT min(p.bot_id) AS bot_id, p.agent_id FROM preferred p
        LEFT JOIN bots alias ON alias.id = p.agent_id
        WHERE alias.id IS NULL OR (
          alias.kind = 'custom' AND alias.legacy_mirror_source = 'node_hello'
          AND alias.host_device_id = $1 AND alias.host_agent_id = alias.id
          AND alias.project_id IS NULL AND alias.primary_session_id IS NULL
          AND alias.status = 'active' AND alias.executor_kind = 'dsh-builtin'
          AND NOT EXISTS (SELECT 1 FROM sessions s WHERE s.agent_id = alias.id AND s.device_id = $1 AND s.bot_id IS DISTINCT FROM p.bot_id)
          AND NOT EXISTS (SELECT 1 FROM bots child WHERE child.reports_to = alias.id)
          AND NOT EXISTS (SELECT 1 FROM bot_execution_switches sw WHERE sw.bot_id = alias.id)
          AND NOT EXISTS (SELECT 1 FROM device_tokens t WHERE t.agent_id = alias.id AND t.revoked_at IS NULL)
        )
        GROUP BY p.agent_id HAVING count(*) = 1`, [deviceId],
    )
    return new Map(rows.rows.map(r => [r.agent_id, r.bot_id]))
  }

  /** DeviceNode publishes hello before answering create. Wait for ownership before mirroring runtime IDs. */
  async dshOwners(deviceId: string): Promise<Map<string, string>> {
    return this.dshCreates.run(deviceId, () => this.readDshOwners(deviceId))
  }

  async rememberDshBinding(botId: string, deviceId: string, agentId: string): Promise<void> {
    await this.dshCreates.run(deviceId, async () => {
      await this.db.query(
        `INSERT INTO bot_dsh_bindings (bot_id, device_id, agent_id) VALUES ($1, $2, $3)
         ON CONFLICT DO NOTHING`,
        [botId, deviceId, agentId],
      )
      const row = (await this.db.query<{ agent_id: string }>(
        'SELECT agent_id FROM bot_dsh_bindings WHERE bot_id = $1 AND device_id = $2', [botId, deviceId],
      )).rows[0]
      if (row?.agent_id !== agentId) throw new ProtocolError('E_CONFLICT', 'DSH ownership does not match the selected Bot', {
        reason: 'dsh_bot_binding_unavailable', deviceId, agentId,
      })
    })
  }

  async provisionDshAgent(bot: BotRegistryRecord, deviceId: string, agents: AgentDecl[]): Promise<AgentDecl> {
    return this.dshCreates.run(deviceId, async () => {
      const project = bot.kind === 'project' && bot.projectId
        ? (await this.db.query<{ name: string; slug: string }>(
            'SELECT name, slug FROM projects WHERE id = $1', [bot.projectId],
          )).rows[0]
        : undefined
      const { agent } = await this.hub.callDevice(deviceId, 'node.bot.create', {
        name: bot.name,
        ...(bot.role ? { role: bot.role } : {}),
        ...(bot.instructions ? { instructions: bot.instructions } : {}),
        ...(bot.color ? { color: bot.color } : {}),
        ...(project && bot.projectId ? { projectMeta: { projectId: bot.projectId, name: project.name, slug: project.slug } } : {}),
      })
      if (agent.kind !== 'server-bot' || agents.some(a => a.id === agent.id)
          || (agent.id !== bot.id && await this.getBot(agent.id))) {
        throw new ProtocolError('E_CONFLICT', 'DSH host did not create a dedicated Bot agent')
      }
      await this.db.query(
        `INSERT INTO bot_dsh_bindings (bot_id, device_id, agent_id) VALUES ($1, $2, $3)
         ON CONFLICT (bot_id, device_id) DO UPDATE SET agent_id = EXCLUDED.agent_id`,
        [bot.id, deviceId, agent.id],
      )
      await this.hub.rememberBotAgent(deviceId, agent)
      return agent
    })
  }

  /** Boot reconciliation: ensure Chief & built-in worker bots exist and mirror existing devices/projects/org into `bots`. */
  async start(): Promise<void> {
    await this.ensureChiefRow()
    await this.reconcileFromExistingState().catch((err: unknown) => {
      this.log.warn({ err: err instanceof Error ? err.message : String(err) }, 'initial bot registry reconciliation failed')
    })
    await this.ensureBuiltinWorkerBots().catch((err: unknown) => {
      this.log.warn({ err: err instanceof Error ? err.message : String(err) }, 'built-in worker bot seeding failed')
    })
  }

  async getDefaultExecutionMode(): Promise<BotExecutionMode> {
    const row = (await this.db.query<{ default_execution_mode: BotExecutionMode }>(
      `SELECT default_execution_mode FROM bot_hosting_config WHERE id = 1`,
    )).rows[0]
    return row?.default_execution_mode === 'local' ? 'local' : DEFAULT_BOT_EXECUTION_MODE
  }

  async setDefaultExecutionMode(mode: BotExecutionMode, updatedBy?: string | null): Promise<BotExecutionMode> {
    const t = this.now()
    await this.db.query(
      `INSERT INTO bot_hosting_config(id, default_execution_mode, updated_at, updated_by)
       VALUES (1, $1, $2, $3)
       ON CONFLICT (id) DO UPDATE SET default_execution_mode = EXCLUDED.default_execution_mode, updated_at = EXCLUDED.updated_at, updated_by = EXCLUDED.updated_by`,
      [mode, t, updatedBy ?? null],
    )
    return mode
  }

  /** Compute server-authoritative permission profile for a Bot kind (strictly aligned with Batch 1 security gates). */
  async computePermissionProfile(opts: {
    id: string
    kind: BotKind
    projectId?: string | null | undefined
  }): Promise<BotPermissionProfile> {
    const seg = botDirSegment(opts.id)
    const ownPrefix = `bots/${seg}/`
    let projectDocPath: string | null = null
    let projectDocDir: string | null = null
    let projectConfigDocPathVal: string | null = null

    if (opts.kind === 'project' && opts.projectId) {
      const proj = (await this.db.query<{ slug: string; doc_path: string | null }>(
        `SELECT slug, doc_path FROM projects WHERE id = $1 LIMIT 1`,
        [opts.projectId],
      )).rows[0]
      if (proj) {
        projectDocPath = proj.doc_path
        projectDocDir = proj.doc_path ? (projectDirOf(proj.doc_path) ?? `projects/${proj.slug}`) : `projects/${proj.slug}`
        projectConfigDocPathVal = projectConfigDocPath(proj.doc_path, proj.slug)
      }
    }

    let allowedTools: string[] = []
    let dynamicTools: string[] = []
    let mode: BotVaultWriteScope['mode'] = 'self_only'

    switch (opts.kind) {
      case 'chief':
        allowedTools = [...CHIEF_TOOL_NAMES]
        mode = 'all_non_locked'
        break
      case 'project':
        allowedTools = [...PROJECT_BOT_TOOLS]
        mode = 'project_scoped'
        break
      case 'monitor':
        allowedTools = [...MONITOR_BOT_TOOLS]
        mode = 'none'
        break
      case 'reporter':
        allowedTools = [...REPORTER_BOT_TOOLS]
        mode = 'journal_and_self'
        break
      case 'custom':
      case 'external': {
        allowedTools = [...CUSTOM_BOT_DEFAULT_TOOL_NAMES]
        const supervised = await this.hub.botOrg?.supervisedProjectBotIds(opts.id).catch(() => []) ?? []
        if (supervised.length > 0) {
          dynamicTools = ['project_dispatch']
          allowedTools.push('project_dispatch')
        }
        mode = 'self_only'
        break
      }
    }

    return {
      role: opts.kind,
      allowedTools,
      ...(dynamicTools.length > 0 ? { dynamicTools } : {}),
      vaultWriteScope: {
        mode,
        ownPrefix,
        ...(projectDocPath !== null ? { projectDocPath } : {}),
        ...(projectDocDir !== null ? { projectDocDir } : {}),
        ...(projectConfigDocPathVal !== null ? { projectConfigDocPath: projectConfigDocPathVal } : {}),
        canEditOrg: opts.kind === 'chief',
      },
      canEditOrg: opts.kind === 'chief',
      canAccessMcpRelay: opts.kind !== 'monitor' && opts.kind !== 'reporter',
      readOnly: opts.kind === 'monitor',
    }
  }

  /** Build exact `DocWriter` for Core's single `commit()` pipeline (Batch 1 Gate 2b compliant). */
  async resolveDocWriter(botId: string): Promise<DocWriter | undefined> {
    const bot = await this.getBot(botId)
    if (!bot || bot.status === 'deleted') return undefined
    switch (bot.kind) {
      case 'chief':
        return { role: 'chief', agentId: bot.id }
      case 'monitor':
        return { role: 'monitor', agentId: bot.id }
      case 'reporter':
        return { role: 'reporter', agentId: bot.id }
      case 'project': {
        const s = bot.permissionProfile.vaultWriteScope
        return {
          role: 'project_bot',
          agentId: bot.id,
          ...(s.projectDocPath ? { projectDocPath: s.projectDocPath } : {}),
          ...(s.projectDocDir ? { projectDocDir: s.projectDocDir } : {}),
          ...(s.projectConfigDocPath ? { projectConfigDocPath: s.projectConfigDocPath } : {}),
        }
      }
      case 'custom':
      case 'external':
        return { role: 'custom_bot', agentId: bot.id }
    }
  }

  async ensureChiefRow(): Promise<BotRegistryRecord> {
    const existing = await this.getBot(CHIEF_BOT_ID)
    if (existing) return existing
    const perm = await this.computePermissionProfile({ id: CHIEF_BOT_ID, kind: 'chief' })
    const defaultMode = await this.getDefaultExecutionMode()
    const declared = resolveExecutorCapabilities({
      executionMode: defaultMode,
      executorKind: 'dsh-builtin',
      botKind: 'chief',
      hasLocalVaultMirror: Boolean(this.cfg.AA_VAULT),
    })
    const parity = evaluateCapabilityParity({
      botKind: 'chief',
      executionMode: defaultMode,
      executorKind: 'dsh-builtin',
      declared,
      allowedTools: filterAdaptivePlatformTools(perm.allowedTools, declared),
      vaultWriteScope: perm.vaultWriteScope,
      now: this.now(),
    })
    const t = this.now()
    const res = await this.db.query<BotRow>(
      `INSERT INTO bots(
         id, kind, name, role, status, permission_profile, memory_path, profile_path, memory_scope,
         reports_to, execution_mode, executor_kind, permission_mode, declared_capabilities, capability_status, capability_report,
         version, created_at, updated_at
       ) VALUES ($1,'chief',$2,'内置总管','active',$3::jsonb,$4,NULL,'chief_full',NULL,$5,'dsh-builtin','full',$6::jsonb,$7,$8::jsonb,1,$9,$9)
       ON CONFLICT (id) DO UPDATE SET updated_at = bots.updated_at
       RETURNING ${BOT_COLS}`,
      [
        CHIEF_BOT_ID,
        CHIEF_BOT_NAME,
        JSON.stringify(perm),
        CHIEF_MEMORY_PATH,
        defaultMode,
        JSON.stringify(declared),
        parity.status,
        JSON.stringify(parity),
        t,
      ],
    )
    return rowToRecord(res.rows[0]!)
  }

  /** Resolve effective executor & model/effort for built-in worker bots (`monitor` / `reporter`) following Chief. */
  private resolveEffectiveRecord(rec: BotRegistryRecord, chief?: BotRegistryRecord): BotRegistryRecord {
    if (rec.kind !== 'monitor' && rec.kind !== 'reporter') return rec
    const followChief = rec.followChiefConfig === true
    if (!followChief) {
      return { ...rec, followChiefConfig: false, inheritedFromChief: false }
    }
    if (!chief || chief.status === 'deleted' || chief.executorKind === 'external-mcp') {
      return { ...rec, followChiefConfig: true, inheritedFromChief: false }
    }
    const isDsh = chief.executorKind === 'dsh-builtin'
    const effectiveHostDeviceId = chief.hostDeviceId ?? rec.hostDeviceId ?? null
    const effectiveHostAgentId = isDsh ? (rec.hostAgentId || rec.id) : (chief.hostAgentId ?? null)
    const effectiveExecutorEngine = chief.executorEngine
      ?? resolveExecutorEngine({ executorKind: chief.executorKind, targetAgentId: effectiveHostAgentId })
    return {
      ...rec,
      executionMode: chief.executionMode,
      executorKind: chief.executorKind,
      executorEngine: effectiveExecutorEngine,
      hostDeviceId: effectiveHostDeviceId,
      hostAgentId: effectiveHostAgentId,
      model: chief.model ?? null,
      effort: chief.effort ?? null,
      ...(rec.executorAuth?.configured
        ? {}
        : chief.executorAuth?.configured
          ? { executorAuth: chief.executorAuth }
          : {}),
      followChiefConfig: true,
      inheritedFromChief: true,
    }
  }

  private async getRawBot(id: string, q?: Tx): Promise<BotRegistryRecord | undefined> {
    const res = q
      ? await q.query<BotRow>(`SELECT ${BOT_COLS} FROM bots WHERE id = $1`, [id])
      : await this.db.query<BotRow>(`SELECT ${BOT_COLS} FROM bots WHERE id = $1`, [id])
    const row = res.rows[0]
    return row ? rowToRecord(row) : undefined
  }

  private async findRawBuiltinWorkerBot(kind: 'monitor' | 'reporter', q?: Tx): Promise<BotRegistryRecord | undefined> {
    const sql = `SELECT ${BOT_COLS} FROM bots
      WHERE kind = $1 AND status <> 'deleted'
      ORDER BY (COALESCE(legacy_mirror_source, '') <> 'builtin_seed') DESC,
               (follow_chief_config = FALSE) DESC,
               created_at ASC, id ASC
      LIMIT 1`
    const res = q ? await q.query<BotRow>(sql, [kind]) : await this.db.query<BotRow>(sql, [kind])
    const row = res.rows[0]
    return row ? rowToRecord(row) : undefined
  }

  /** Seed mandatory `agent_tool_policies` rows for a built-in worker bot so isolated CLI/ACP MCP probes always succeed. */
  async ensureBuiltinWorkerToolPolicies(botId: string, kind: 'monitor' | 'reporter', q?: Tx): Promise<void> {
    const existingRes = q
      ? await q.query<{ c: string }>(`SELECT COUNT(*)::text AS c FROM agent_tool_policies WHERE agent_id = $1`, [botId])
      : await this.db.query<{ c: string }>(`SELECT COUNT(*)::text AS c FROM agent_tool_policies WHERE agent_id = $1`, [botId])
    if (Number(existingRes.rows[0]?.c ?? 0) > 0) return
    const tools = kind === 'monitor' ? MONITOR_BOT_TOOLS : REPORTER_BOT_TOOLS
    const now = this.now()
    for (const tool of tools) {
      if (q) {
        await q.query(
          `INSERT INTO agent_tool_policies(agent_id, tool, allowed, updated_at)
           VALUES ($1, $2, true, $3)
           ON CONFLICT (agent_id, tool) DO NOTHING`,
          [botId, tool, now],
        )
      } else {
        await this.db.query(
          `INSERT INTO agent_tool_policies(agent_id, tool, allowed, updated_at)
           VALUES ($1, $2, true, $3)
           ON CONFLICT (agent_id, tool) DO NOTHING`,
          [botId, tool, now],
        )
      }
    }
  }

  /** Ensure canonical `monitor` (信息源Bot) and `reporter` (简报Bot) rows exist and follow Chief by default. */
  async ensureBuiltinWorkerBots(): Promise<void> {
    const specs: Array<{ id: string; kind: 'monitor' | 'reporter'; name: string; role: string }> = [
      { id: 'ag_monitor', kind: 'monitor', name: MONITOR_BOT_NAME, role: '信息源整理 Bot' },
      { id: 'ag_reporter', kind: 'reporter', name: REPORTER_BOT_NAME, role: '定期简报 Bot' },
    ]
    for (const spec of specs) {
      let existing = await this.findRawBuiltinWorkerBot(spec.kind)
      if (!existing) {
        const byId = await this.getRawBot(spec.id)
        if (byId?.status === 'deleted') continue
        existing = await this.upsertBot({
          id: spec.id,
          kind: spec.kind,
          name: spec.name,
          role: spec.role,
          followChiefConfig: true,
          legacyMirrorSource: 'builtin_seed',
        })
      }
      if (existing) {
        await this.ensureBuiltinWorkerToolPolicies(existing.id, spec.kind).catch(() => undefined)
      }
    }
  }

  /** Resolve the active built-in system worker bot (`monitor` or `reporter`), hydrated with Chief config when following Chief. */
  async findBuiltinWorkerBot(kind: 'monitor' | 'reporter', q?: Tx): Promise<BotRegistryRecord | undefined> {
    const raw = await this.findRawBuiltinWorkerBot(kind, q)
    if (!raw) return undefined
    const chief = raw.followChiefConfig ? await this.getRawBot(CHIEF_BOT_ID, q) : undefined
    return this.resolveEffectiveRecord(raw, chief)
  }

  /** Resolve a Bot by exact id, or map canonical `'ag_monitor'`/`'ag_reporter'` to the active built-in worker row. */
  async resolveBotIdOrAlias(id: string, q?: Tx): Promise<BotRegistryRecord | undefined> {
    const direct = await this.getBot(id, q)
    if (direct && direct.status !== 'deleted') return direct
    if (id === 'ag_monitor') return this.findBuiltinWorkerBot('monitor', q)
    if (id === 'ag_reporter') return this.findBuiltinWorkerBot('reporter', q)
    return direct
  }

  /** Canonical lock key for human-authenticated executor switch/fallback only, not bot token authorization. */
  async resolveSwitchBotId(id: string): Promise<string> {
    const row = await this.resolveBotIdOrAlias(id)
    if (row?.kind === 'custom' && row.legacyMirrorSource === 'node_hello' && row.hostDeviceId) {
      const owner = (await this.dshOwners(row.hostDeviceId)).get(id)
      if (owner) return owner
    }
    return row?.id ?? id
  }

  /** Notify built-in worker bots that follow Chief whenever Chief's executor or model/effort changes. */
  async notifyChiefFollowers(opts: { revokeStaleTokens?: boolean; retireReporterWorkers?: boolean } = {}): Promise<void> {
    const rows = (await this.db.query<BotRow>(
      `SELECT ${BOT_COLS} FROM bots
        WHERE kind IN ('monitor', 'reporter')
          AND status <> 'deleted'
          AND follow_chief_config = TRUE`,
    )).rows
    if (rows.length === 0) return
    const chief = await this.getRawBot(CHIEF_BOT_ID)
    const now = this.now()
    for (const r of rows) {
      const eff = this.resolveEffectiveRecord(rowToRecord(r), chief)
      if (opts.revokeStaleTokens) {
        await this.hub.revokeExecutorBotToken(eff.id, 'chief_executor_switched').catch(() => undefined)
      } else {
        this.hub.clearHydratedBotSessionsForBot(eff.id)
      }
      if (opts.retireReporterWorkers && eff.kind === 'reporter') {
        await this.retireActiveReportWorkerSessions().catch(() => undefined)
      }
      this.hub.fanout.publishGlobal({
        type: 'bot_registry_updated',
        botId: eff.id,
        executionMode: eff.executionMode,
        executorKind: eff.executorKind,
        ...(eff.executorEngine ? { executorEngine: eff.executorEngine } : {}),
        hostDeviceId: eff.hostDeviceId ?? null,
        at: now,
      })
    }
  }

  /** Archive active `report_worker_sessions` so the next periodic report opens on Reporter's newly configured executor/model. */
  async retireActiveReportWorkerSessions(): Promise<void> {
    const rows = (await this.db.query<{ scope_key: string; session_id: string }>(
      `SELECT scope_key, session_id FROM report_worker_sessions WHERE state = 'active'`,
    ).catch(() => ({ rows: [] as Array<{ scope_key: string; session_id: string }> }))).rows
    const now = this.now()
    for (const row of rows) {
      await this.hub.archiveSession(row.session_id).catch(() => undefined)
      await this.db.query(
        `UPDATE report_worker_sessions SET state = 'archived', archived_at = $2, updated_at = $2 WHERE scope_key = $1 AND session_id = $3`,
        [row.scope_key, now, row.session_id],
      ).catch(() => undefined)
    }
  }

  async getBot(id: string, q?: Tx): Promise<BotRegistryRecord | undefined> {
    const raw = await this.getRawBot(id, q)
    if (!raw) return undefined
    const chief = (raw.kind === 'monitor' || raw.kind === 'reporter') && raw.followChiefConfig
      ? await this.getRawBot(CHIEF_BOT_ID, q)
      : undefined
    const rec = this.resolveEffectiveRecord(raw, chief)
    if (!q && this.hub.externalBots) {
      const conn = await this.hub.externalBots.getConnectorView(rec.id).catch(() => null)
      if (conn) rec.externalConnector = conn
    }
    return rec
  }

  async listBots(filter: { includeDeleted?: boolean; executionMode?: BotExecutionMode; kind?: BotKind } = {}): Promise<BotRegistryRecord[]> {
    const clauses: string[] = []
    const params: unknown[] = []
    if (filter.includeDeleted !== true) {
      clauses.push(`status <> 'deleted'`)
    }
    if (filter.kind) {
      params.push(filter.kind)
      clauses.push(`kind = $${params.length}`)
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = (await this.db.query<BotRow>(
      `SELECT ${BOT_COLS} FROM bots ${where} ORDER BY (id = 'chief') DESC, created_at ASC, id ASC`,
      params,
    )).rows
    const possibleMirrors = rows.filter(r => r.kind === 'custom' && r.legacy_mirror_source === 'node_hello' && r.host_device_id)
    const mirroredDevices = [...new Set(possibleMirrors.map(r => r.host_device_id!))]
    const owners = new Map(await Promise.all(mirroredDevices.map(async deviceId => [deviceId, await this.dshOwners(deviceId)] as const)))
    const mirrorIds = new Set(possibleMirrors.map(r => r.id))
    const rawRecords = rows.filter(r => !mirrorIds.has(r.id) || !owners.get(r.host_device_id!)?.has(r.id)).map(rowToRecord)
    const needsChief = rawRecords.some((r) => (r.kind === 'monitor' || r.kind === 'reporter') && r.followChiefConfig)
    const chief = needsChief
      ? (rawRecords.find((r) => r.id === CHIEF_BOT_ID) ?? await this.getRawBot(CHIEF_BOT_ID))
      : undefined
    let records = rawRecords.map((r) => this.resolveEffectiveRecord(r, chief))
    if (filter.executionMode) {
      records = records.filter((r) => r.executionMode === filter.executionMode)
    }
    if (records.length > 0 && this.hub.externalBots) {
      const connMap = await this.hub.externalBots.getConnectorViewsForBots(records.map((r) => r.id)).catch(() => new Map())
      for (const rec of records) {
        const conn = connMap.get(rec.id)
        if (conn) rec.externalConnector = conn
      }
    }
    return records
  }

  /** Fast lookup of soft-deleted Bot IDs so stale `node_hello` frames never resurrect or expose deleted Bots. */
  async listDeletedBotIds(): Promise<Set<string>> {
    const rows = (await this.db.query<{ id: string }>(`SELECT id FROM bots WHERE status = 'deleted'`)).rows
    return new Set(rows.map((r) => r.id))
  }

  /** Recompute & persist capability parity after external connector configuration, verification, or revocation. */
  async refreshExternalCapabilityState(
    botId: string,
    overrides: Partial<ExecutorCapabilityDeclaration>,
  ): Promise<BotRegistryRecord | undefined> {
    const bot = await this.getBot(botId)
    if (!bot || bot.status === 'deleted') return undefined
    const declared = resolveExecutorCapabilities({
      executionMode: bot.executionMode,
      executorKind: bot.executorKind,
      botKind: bot.kind,
      targetAgentId: bot.hostAgentId ?? bot.id,
      persistedCapabilities: bot.declaredCapabilities,
      overrides,
    })
    const parity = evaluateCapabilityParity({
      botKind: bot.kind,
      executionMode: bot.executionMode,
      executorKind: bot.executorKind,
      declared,
      allowedTools: filterAdaptivePlatformTools(bot.permissionProfile.allowedTools, declared),
      vaultWriteScope: bot.permissionProfile.vaultWriteScope,
      now: this.now(),
    })
    const now = this.now()
    await this.db.query(
      `UPDATE bots
          SET declared_capabilities = $2::jsonb,
              capability_status = $3,
              capability_report = $4::jsonb,
              version = version + 1,
              updated_at = $5
        WHERE id = $1`,
      [botId, JSON.stringify(declared), parity.status, JSON.stringify(parity), now],
    )
    this.hub.fanout.publishGlobal({
      type: 'bot_registry_updated',
      botId,
      executionMode: bot.executionMode,
      executorKind: bot.executorKind,
      ...(bot.executorEngine ? { executorEngine: bot.executorEngine } : {}),
      hostDeviceId: bot.hostDeviceId ?? null,
      at: now,
    })
    return this.getBot(botId)
  }

  /**
   * Persist dynamically probed native executor tools observed at runtime (from `injectionAck.probedNativeTools`
   * or live adapter introspection) into `bots.declared_capabilities` without clobbering explicit overrides.
   * Returns `true` iff newly discovered native tools updated the persisted record.
   */
  async recordProbedNativeTools(botId: string, probedNativeTools: readonly string[]): Promise<boolean> {
    const incoming = sanitizeProbedNativeTools(probedNativeTools)
    if (incoming.length === 0) return false
    const bot = await this.getBot(botId)
    if (!bot || bot.status === 'deleted') return false
    const existingProbed = sanitizeProbedNativeTools(bot.declaredCapabilities?.probedNativeTools)
    const merged = sanitizeProbedNativeTools([...existingProbed, ...incoming])
    if (merged.length === existingProbed.length && merged.every((t, idx) => t === existingProbed[idx])) {
      return false
    }
    let agentDecl: AgentDecl | undefined
    let deviceCaps: readonly string[] | undefined
    let deviceTransport: string | undefined
    if (bot.hostDeviceId) {
      const dev = await this.hub.auth.getDevice(bot.hostDeviceId)
      const hello = dev?.node_hello as NodeHello | null | undefined
      agentDecl = hello?.agents?.find((a) => a.id === (bot.hostAgentId ?? bot.id))
      const metaObj = hello?.meta as Record<string, unknown> | undefined
      const rawCaps = metaObj?.['capabilities']
      deviceCaps = Array.isArray(rawCaps) ? rawCaps.filter((x): x is string => typeof x === 'string') : undefined
      if (typeof metaObj?.['transport'] === 'string') deviceTransport = metaObj['transport']
    }
    const declared = resolveExecutorCapabilities({
      executionMode: bot.executionMode,
      executorKind: bot.executorKind,
      botKind: bot.kind,
      agentDecl,
      targetAgentId: bot.hostAgentId ?? bot.id,
      deviceCapabilities: deviceCaps,
      deviceTransport,
      hasLocalVaultMirror: bot.executionMode === 'server' ? Boolean(this.cfg.AA_VAULT) : undefined,
      persistedCapabilities: bot.declaredCapabilities,
      probedNativeTools: merged,
    })
    const now = this.now()
    await this.db.query(
      `UPDATE bots
          SET declared_capabilities = $2::jsonb,
              version = version + 1,
              updated_at = $3
        WHERE id = $1`,
      [botId, JSON.stringify(declared), now],
    )
    this.hub.fanout.publishGlobal({
      type: 'bot_registry_updated',
      botId,
      executionMode: bot.executionMode,
      executorKind: bot.executorKind,
      ...(bot.executorEngine ? { executorEngine: bot.executorEngine } : {}),
      hostDeviceId: bot.hostDeviceId ?? null,
      at: now,
    })
    return true
  }

  /**
   * Authoritatively create or update a Bot in the server registry.
   * Default `executionMode` falls back to `getDefaultExecutionMode()` (`'server'`).
   */
  async upsertBot(input: UpsertBotInput): Promise<BotRegistryRecord> {
    const id = input.id.trim()
    if (!id) throw new ProtocolError('E_VALIDATION', 'bot id is required')
    const existing = await this.getRawBot(id)
    const isSystemWorker = input.kind === 'monitor' || input.kind === 'reporter'
    // If DSH provisions a non-canonical monitor/reporter id (e.g. `bot_*`) while only our unattached `builtin_seed`
    // placeholder row exists, replace the empty placeholder cleanly so there is never a duplicate system worker row.
    if (isSystemWorker && !existing && input.legacyMirrorSource !== 'builtin_seed') {
      const seedRow = await this.findRawBuiltinWorkerBot(input.kind as 'monitor' | 'reporter')
      if (
        seedRow
        && seedRow.id !== id
        && seedRow.legacyMirrorSource === 'builtin_seed'
        && seedRow.followChiefConfig === true
        && seedRow.executorKind === 'dsh-builtin'
        && !seedRow.hostDeviceId
      ) {
        const refs = (await this.db.query<{ c: string }>(
          `SELECT (
             (SELECT COUNT(*) FROM sessions WHERE bot_id = $1) +
             (SELECT COUNT(*) FROM bot_execution_switches WHERE bot_id = $1)
           )::text AS c`,
          [seedRow.id],
        ).catch(() => ({ rows: [{ c: '1' }] }))).rows[0]
        if (Number(refs?.c ?? 1) === 0) {
          await this.db.query(`DELETE FROM bots WHERE id = $1`, [seedRow.id]).catch(() => undefined)
        }
      }
    }
    const defaultMode = await this.getDefaultExecutionMode()
    const executionMode = input.executionMode ?? existing?.executionMode ?? defaultMode
    const executorKind = input.executorKind ?? existing?.executorKind ?? (input.kind === 'external' ? 'external-mcp' : 'dsh-builtin')
    const followChiefConfig = isSystemWorker
      ? (input.followChiefConfig !== undefined
          ? input.followChiefConfig
          : (existing ? Boolean(existing.followChiefConfig) : executorKind === 'dsh-builtin'))
      : false
    const projectId = input.projectId !== undefined ? input.projectId : (existing?.projectId ?? null)
    const perm = await this.computePermissionProfile({ id, kind: input.kind, projectId })
    const memoryPath = id === CHIEF_BOT_ID ? CHIEF_MEMORY_PATH : botMemoryPath(id)
    const profilePath = id === CHIEF_BOT_ID ? null : (botProfilePath(id) ?? `bots/${botDirSegment(id)}/profile`)
    const memoryScope = defaultMemoryScopeForKind(input.kind)

    let reportsTo: string | null = id === CHIEF_BOT_ID
      ? null
      : (input.reportsTo !== undefined ? input.reportsTo : (existing?.reportsTo ?? CHIEF_BOT_ID))
    if (reportsTo !== null) {
      if (reportsTo === id) reportsTo = CHIEF_BOT_ID
      const sup = await this.getBot(reportsTo)
      if (!sup || sup.status === 'deleted') reportsTo = CHIEF_BOT_ID
    }

    const hostDeviceId = input.hostDeviceId !== undefined ? input.hostDeviceId : (existing?.hostDeviceId ?? null)
    const hostAgentId = input.hostAgentId !== undefined ? input.hostAgentId : (existing?.hostAgentId ?? id)
    const primarySessionId = input.primarySessionId !== undefined ? input.primarySessionId : (existing?.primarySessionId ?? null)

    let agentDecl: AgentDecl | undefined
    let deviceCaps: readonly string[] | undefined
    let deviceTransport: string | undefined
    if (hostDeviceId) {
      const dev = await this.hub.auth.getDevice(hostDeviceId)
      const hello = dev?.node_hello as NodeHello | null | undefined
      agentDecl = hello?.agents?.find((a) => a.id === hostAgentId)
      const metaObj = hello?.meta as Record<string, unknown> | undefined
      const rawCaps = metaObj?.['capabilities']
      deviceCaps = Array.isArray(rawCaps) ? rawCaps.filter((x): x is string => typeof x === 'string') : undefined
      if (typeof metaObj?.['transport'] === 'string') deviceTransport = metaObj['transport']
    }

    const sameExecutor = Boolean(
      existing
      && existing.executorKind === executorKind
      && (existing.hostAgentId ?? null) === (hostAgentId ?? null),
    )
    const declared = resolveExecutorCapabilities({
      executionMode,
      executorKind,
      botKind: input.kind,
      agentDecl,
      targetAgentId: hostAgentId,
      deviceCapabilities: deviceCaps,
      deviceTransport,
      hasLocalVaultMirror: executionMode === 'server' ? Boolean(this.cfg.AA_VAULT) : undefined,
      persistedCapabilities: sameExecutor ? existing?.declaredCapabilities : undefined,
      overrides: input.declaredCapabilities,
    })
    const executorEngine = input.executorEngine ?? declared.executorEngine ?? resolveExecutorEngine({ executorKind, agentDecl, targetAgentId: hostAgentId })
    const parity = evaluateCapabilityParity({
      botKind: input.kind,
      executionMode,
      executorKind,
      declared,
      allowedTools: filterAdaptivePlatformTools(perm.allowedTools, declared),
      vaultWriteScope: perm.vaultWriteScope,
      now: this.now(),
    })
    const t = this.now()
    const status = input.status ?? (existing?.status === 'deleted' ? 'active' : existing?.status ?? 'active')
    const permEngine = executorKind === 'dsh-builtin' ? 'dsh' : (executorEngine ?? 'dsh')
    const rawUpsertModeId = input.permissionModeId === undefined
      ? undefined
      : (input.permissionModeId === null ? null : (input.permissionModeId.trim() || null))
    const permissionMode: BotPermissionMode = input.kind === 'monitor'
      ? 'read'
      : input.kind === 'reporter'
        ? 'write'
        : (input.permissionMode
          ?? (rawUpsertModeId ? resolveTierForNativeMode(permEngine, rawUpsertModeId) : undefined)
          ?? existing?.permissionMode
          ?? defaultPermissionModeForKind(input.kind))
    const permissionModeId: string | null = input.kind === 'monitor' || input.kind === 'reporter'
      ? null
      : rawUpsertModeId !== undefined
        ? rawUpsertModeId
        : (input.permissionMode !== undefined
          ? (nativeModeForTier(permEngine, permissionMode) ?? null)
          : (existing?.permissionModeId ?? null))
    const executionStance: BotExecutionStance = input.kind === 'monitor'
      ? 'readonly_mcp'
      : input.kind === 'reporter'
        ? 'vault_mcp_only'
        : (input.executionStance
          ?? existing?.executionStance
          ?? defaultExecutionStanceForKind(input.kind))

    const res = await this.db.query<BotRow>(
      `INSERT INTO bots(
         id, kind, name, role, instructions, color, status, permission_profile, memory_path, profile_path, memory_scope,
         reports_to, project_id, execution_mode, executor_kind, executor_engine, host_device_id, host_agent_id, primary_session_id,
         model, effort, follow_chief_config, permission_mode, permission_mode_id, execution_stance, declared_capabilities, capability_status, capability_report,
         legacy_mirror_source, legacy_mirror_at, version, created_at, updated_at, deleted_at
       ) VALUES (
         $1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,
         $12,$13,$14,$15,$16,$17,$18,$19,
         $20,$21,$30,$28,$29,$31,$22::jsonb,$23,$24::jsonb,
         $25,$26,1,$27,$27,NULL
       )
       ON CONFLICT (id) DO UPDATE SET
         kind = CASE
           WHEN EXCLUDED.legacy_mirror_source = 'node_hello' AND bots.kind = 'project' AND EXCLUDED.kind = 'custom'
             THEN bots.kind
           ELSE EXCLUDED.kind
         END,
         name = EXCLUDED.name,
         role = COALESCE(EXCLUDED.role, bots.role),
         instructions = COALESCE(EXCLUDED.instructions, bots.instructions),
         color = COALESCE(EXCLUDED.color, bots.color),
         status = EXCLUDED.status,
         permission_profile = CASE
           WHEN EXCLUDED.legacy_mirror_source = 'node_hello' AND bots.kind = 'project' AND EXCLUDED.kind = 'custom'
             THEN bots.permission_profile
           ELSE EXCLUDED.permission_profile
         END,
         memory_path = EXCLUDED.memory_path,
         profile_path = EXCLUDED.profile_path,
         memory_scope = CASE
           WHEN EXCLUDED.legacy_mirror_source = 'node_hello' AND bots.kind = 'project' AND EXCLUDED.kind = 'custom'
             THEN bots.memory_scope
           ELSE EXCLUDED.memory_scope
         END,
         reports_to = EXCLUDED.reports_to,
         project_id = CASE
           WHEN EXCLUDED.legacy_mirror_source = 'node_hello' AND bots.project_id IS NOT NULL AND EXCLUDED.project_id IS NULL
             THEN bots.project_id
           ELSE EXCLUDED.project_id
         END,
         execution_mode = EXCLUDED.execution_mode,
         executor_kind = EXCLUDED.executor_kind,
         executor_engine = EXCLUDED.executor_engine,
         host_device_id = EXCLUDED.host_device_id,
         host_agent_id = EXCLUDED.host_agent_id,
         primary_session_id = COALESCE(EXCLUDED.primary_session_id, bots.primary_session_id),
         model = CASE
           WHEN bots.follow_chief_config = TRUE AND EXCLUDED.follow_chief_config = TRUE THEN NULL
           WHEN EXCLUDED.legacy_mirror_source = 'node_hello' THEN COALESCE(bots.model, EXCLUDED.model)
           ELSE COALESCE(EXCLUDED.model, bots.model)
         END,
         effort = CASE
           WHEN bots.follow_chief_config = TRUE AND EXCLUDED.follow_chief_config = TRUE THEN NULL
           WHEN EXCLUDED.legacy_mirror_source = 'node_hello' THEN COALESCE(bots.effort, EXCLUDED.effort)
           ELSE COALESCE(EXCLUDED.effort, bots.effort)
         END,
         follow_chief_config = CASE
           WHEN EXCLUDED.legacy_mirror_source IN ('node_hello', 'provision') THEN bots.follow_chief_config
           ELSE EXCLUDED.follow_chief_config
         END,
         permission_mode = CASE
           WHEN EXCLUDED.legacy_mirror_source = 'node_hello' THEN bots.permission_mode
           ELSE EXCLUDED.permission_mode
         END,
         permission_mode_id = CASE
           WHEN EXCLUDED.legacy_mirror_source = 'node_hello' THEN bots.permission_mode_id
           ELSE EXCLUDED.permission_mode_id
         END,
         execution_stance = CASE
           WHEN EXCLUDED.legacy_mirror_source = 'node_hello' THEN COALESCE(bots.execution_stance, EXCLUDED.execution_stance)
           ELSE EXCLUDED.execution_stance
         END,
         declared_capabilities = EXCLUDED.declared_capabilities,
         capability_status = CASE
           WHEN EXCLUDED.legacy_mirror_source = 'node_hello' AND bots.kind = 'project' AND EXCLUDED.kind = 'custom'
             THEN bots.capability_status
           ELSE EXCLUDED.capability_status
         END,
         capability_report = CASE
           WHEN EXCLUDED.legacy_mirror_source = 'node_hello' AND bots.kind = 'project' AND EXCLUDED.kind = 'custom'
             THEN bots.capability_report
           ELSE EXCLUDED.capability_report
         END,
         legacy_mirror_source = CASE
           WHEN EXCLUDED.legacy_mirror_source = 'node_hello' AND bots.legacy_mirror_source IN ('server_api', 'node.bot.create')
             THEN bots.legacy_mirror_source
           ELSE COALESCE(EXCLUDED.legacy_mirror_source, bots.legacy_mirror_source)
         END,
         legacy_mirror_at = COALESCE(EXCLUDED.legacy_mirror_at, bots.legacy_mirror_at),
         version = bots.version + 1,
         updated_at = EXCLUDED.updated_at,
         deleted_at = CASE WHEN EXCLUDED.status = 'deleted' THEN EXCLUDED.updated_at ELSE NULL END
       RETURNING ${BOT_COLS}`,
      [
        id,
        input.kind,
        input.name.trim() || id,
        input.role !== undefined ? input.role : (existing?.role ?? null),
        input.instructions !== undefined ? input.instructions : (existing?.instructions ?? null),
        input.color !== undefined ? input.color : (existing?.color ?? null),
        status,
        JSON.stringify(perm),
        memoryPath,
        profilePath,
        memoryScope,
        reportsTo,
        projectId,
        executionMode,
        executorKind,
        executorEngine,
        hostDeviceId,
        hostAgentId,
        primarySessionId,
        followChiefConfig ? null : (input.model !== undefined ? input.model : (existing?.model ?? null)),
        followChiefConfig ? null : (input.effort !== undefined ? input.effort : (existing?.effort ?? null)),
        JSON.stringify(declared),
        parity.status,
        JSON.stringify(parity),
        input.legacyMirrorSource ?? null,
        input.legacyMirrorSource ? t : null,
        t,
        permissionMode,
        permissionModeId,
        followChiefConfig,
        executionStance,
      ],
    )
    const rawSaved = rowToRecord(res.rows[0]!)
    if (isSystemWorker) {
      await this.ensureBuiltinWorkerToolPolicies(rawSaved.id, input.kind as 'monitor' | 'reporter').catch(() => undefined)
    }
    const saved = this.resolveEffectiveRecord(
      rawSaved,
      isSystemWorker && rawSaved.followChiefConfig ? await this.getRawBot(CHIEF_BOT_ID) : undefined,
    )
    if (saved.primarySessionId) {
      await this.db.query(
        `UPDATE sessions SET bot_id = $2, execution_mode = $3, executor_kind = $4 WHERE id = $1`,
        [saved.primarySessionId, saved.id, saved.executionMode, saved.executorKind],
      ).catch(() => undefined)
    }
    return saved
  }

  /** Store only applied fields. Omission preserves the other field and explicit null clears it. */
  async saveModelDefaults(id: string, patch: Pick<UpdateBotPatch, 'model' | 'effort'>, at: number): Promise<BotRegistryRecord | undefined> {
    const result = await this.db.query<BotRow>(
      `UPDATE bots
          SET model = CASE WHEN $2 THEN $3 ELSE model END,
              effort = CASE WHEN $4 THEN $5 ELSE effort END,
              updated_at = $6
        WHERE id = $1 AND status <> 'deleted'
        RETURNING ${BOT_COLS}`,
      [id, patch.model !== undefined, patch.model ?? null, patch.effort !== undefined, patch.effort ?? null, at],
    )
    return result.rows[0] ? rowToRecord(result.rows[0]) : undefined
  }

  async updateBot(id: string, patch: UpdateBotPatch): Promise<BotRegistryRecord> {
    return (await this.updateBotWithResult(id, patch)).bot
  }

  /** Return the queue decision from the serialized configure call, even if the turn ends during this request. */
  async updateBotWithResult(id: string, patch: UpdateBotPatch): Promise<{
    bot: BotRegistryRecord
    pendingConfig?: DeferredSessionConfig
  }> {
    let existing = await this.resolveBotIdOrAlias(id)
    if (!existing && id === CHIEF_BOT_ID) {
      existing = await this.ensureChiefRow()
    }
    if (!existing || existing.status === 'deleted') {
      throw new ProtocolError('E_NOT_FOUND', 'bot not found', { botId: id })
    }
    const targetId = existing.id
    const rawExisting = (await this.getRawBot(targetId)) ?? existing
    if (targetId === CHIEF_BOT_ID && patch.reportsTo !== undefined && patch.reportsTo !== null) {
      throw new ProtocolError('E_VALIDATION', 'chief cannot report to another bot')
    }
    if (targetId === CHIEF_BOT_ID && patch.status === 'disabled') {
      throw new ProtocolError('E_CONFLICT', 'the built-in chief cannot be disabled')
    }
    const isSystemWorker = existing.kind === 'monitor' || existing.kind === 'reporter'
    if (patch.followChiefConfig !== undefined && !isSystemWorker) {
      throw new ProtocolError('E_VALIDATION', 'followChiefConfig is only supported for built-in system worker bots', { botId: targetId, kind: existing.kind })
    }
    if ((patch.permissionMode !== undefined || patch.permissionModeId !== undefined || patch.executionStance !== undefined) && isSystemWorker) {
      throw new ProtocolError('E_FORBIDDEN', 'built-in worker bot permission mode or execution stance is locked', { botId: targetId, kind: existing.kind })
    }
    if (patch.executionStance !== undefined && !isSystemWorker && patch.executionStance !== 'delegate_only' && patch.executionStance !== 'hands_on') {
      throw new ProtocolError('E_VALIDATION', 'interactive bots only support executionStance delegate_only or hands_on', { botId: targetId, executionStance: patch.executionStance })
    }
    let nextReportsTo = existing.reportsTo
    if (patch.reportsTo !== undefined && targetId !== CHIEF_BOT_ID) {
      const targetSup = patch.reportsTo === null || patch.reportsTo.trim() === '' ? CHIEF_BOT_ID : patch.reportsTo.trim()
      if (targetSup === targetId) throw new ProtocolError('E_VALIDATION', 'bot cannot report to itself')
      const supRow = await this.getBot(targetSup)
      if (!supRow || supRow.status === 'deleted') {
        throw new ProtocolError('E_NOT_FOUND', 'supervisor bot not found', { reportsTo: targetSup })
      }
      // Prevent org hierarchy cycles
      let cursor: string | null = supRow.reportsTo
      const seen = new Set<string>([targetId, targetSup])
      while (cursor && cursor !== CHIEF_BOT_ID) {
        if (seen.has(cursor)) {
          throw new ProtocolError('E_VALIDATION', 'org reporting hierarchy cycle detected', { botId: targetId, reportsTo: targetSup })
        }
        seen.add(cursor)
        const cur = await this.getBot(cursor)
        cursor = cur?.reportsTo ?? null
      }
      nextReportsTo = targetSup
    }

    const nextName = patch.name !== undefined ? (patch.name.trim() || existing.name) : existing.name
    const permEngine = existing.executorKind === 'dsh-builtin' ? 'dsh' : (existing.executorEngine ?? 'dsh')
    const rawPatchModeId = patch.permissionModeId === undefined
      ? undefined
      : (patch.permissionModeId === null ? null : (patch.permissionModeId.trim() || null))
    const nextPermissionMode: BotPermissionMode = existing.kind === 'monitor'
      ? 'read'
      : existing.kind === 'reporter'
        ? 'write'
        : (patch.permissionMode
          ?? (rawPatchModeId ? resolveTierForNativeMode(permEngine, rawPatchModeId) : undefined)
          ?? existing.permissionMode
          ?? defaultPermissionModeForKind(existing.kind))
    const nextPermissionModeId: string | null = isSystemWorker
      ? null
      : rawPatchModeId !== undefined
        ? rawPatchModeId
        : (patch.permissionMode !== undefined
          ? (nativeModeForTier(permEngine, nextPermissionMode) ?? null)
          : (existing.permissionModeId ?? null))
    const nextExecutionStance: BotExecutionStance = existing.kind === 'monitor'
      ? 'readonly_mcp'
      : existing.kind === 'reporter'
        ? 'vault_mcp_only'
        : (patch.executionStance ?? existing.executionStance ?? defaultExecutionStanceForKind(existing.kind))

    // Built-in system worker bots (`monitor` / `reporter`): handle follow-Chief toggle & model/effort override cleanly.
    const explicitModelOrEffortOverride = isSystemWorker && (
      (patch.model !== undefined && patch.model !== null && patch.model.trim() !== '')
      || (patch.effort !== undefined && patch.effort !== null && patch.effort.trim() !== '')
    )
    let nextFollowChief = isSystemWorker ? Boolean(rawExisting.followChiefConfig) : false
    let nextExecutionMode = rawExisting.executionMode
    let nextExecutorKind = rawExisting.executorKind
    let nextExecutorEngine = rawExisting.executorEngine ?? null
    let nextHostDeviceId = rawExisting.hostDeviceId ?? null
    let nextHostAgentId = rawExisting.hostAgentId ?? null
    let nextModel = patch.model !== undefined ? patch.model : (rawExisting.model ?? null)
    let nextEffort = patch.effort !== undefined ? patch.effort : (rawExisting.effort ?? null)
    let clearBreakerOnFollowReset = false

    if (isSystemWorker) {
      if (patch.followChiefConfig === true) {
        nextFollowChief = true
        nextModel = null
        nextEffort = null
        clearBreakerOnFollowReset = rawExisting.followChiefConfig !== true
      } else if (patch.followChiefConfig === false || (rawExisting.followChiefConfig === true && explicitModelOrEffortOverride)) {
        // Leaving follow-Chief mode snapshots Chief's current effective executor into this bot row
        // so explicit model/effort overrides stay paired with the matching engine/device.
        nextFollowChief = false
        nextExecutionMode = existing.executionMode
        nextExecutorKind = existing.executorKind
        nextExecutorEngine = existing.executorEngine ?? null
        nextHostDeviceId = existing.hostDeviceId ?? null
        nextHostAgentId = existing.hostAgentId ?? null
        if (patch.model === undefined) nextModel = existing.model ?? null
        if (patch.effort === undefined) nextEffort = existing.effort ?? null
      }
    }

    const t = this.now()
    const res = await this.db.query<BotRow>(
      `UPDATE bots
          SET name = $2,
              role = $3,
              instructions = $4,
              color = $5,
              model = CASE WHEN kind IN ('monitor', 'reporter') THEN $6 ELSE model END,
              effort = CASE WHEN kind IN ('monitor', 'reporter') THEN $7 ELSE effort END,
              follow_chief_config = $13,
              execution_mode = $14,
              executor_kind = $15,
              executor_engine = $16,
              host_device_id = $17,
              host_agent_id = $18,
              runtime_health = CASE WHEN $19::boolean THEN 'healthy' ELSE runtime_health END,
              circuit_breaker = CASE WHEN $19::boolean THEN NULL ELSE circuit_breaker END,
              permission_mode = $11,
              permission_mode_id = $12,
              execution_stance = $20,
              reports_to = $8,
              status = $9,
              legacy_mirror_source = 'server_api',
              version = version + 1,
              updated_at = $10
        WHERE id = $1
       RETURNING ${BOT_COLS}`,
      [
        targetId,
        nextName,
        patch.role !== undefined ? patch.role : (existing.role ?? null),
        patch.instructions !== undefined ? patch.instructions : (existing.instructions ?? null),
        patch.color !== undefined ? patch.color : (existing.color ?? null),
        nextModel,
        nextEffort,
        nextReportsTo,
        patch.status ?? existing.status,
        t,
        nextPermissionMode,
        nextPermissionModeId,
        nextFollowChief,
        nextExecutionMode,
        nextExecutorKind,
        nextExecutorEngine,
        nextHostDeviceId,
        nextHostAgentId,
        clearBreakerOnFollowReset,
        nextExecutionStance,
      ],
    )
    const rawUpdated = rowToRecord(res.rows[0]!)
    let updated = this.resolveEffectiveRecord(
      rawUpdated,
      isSystemWorker && rawUpdated.followChiefConfig ? await this.getRawBot(CHIEF_BOT_ID) : undefined,
    )
    if (isSystemWorker) {
      if (clearBreakerOnFollowReset) {
        await this.hub.revokeExecutorBotToken(updated.id, 'follow_chief_reset').catch(() => undefined)
      } else if (patch.model !== undefined || patch.effort !== undefined || patch.followChiefConfig !== undefined) {
        this.hub.clearHydratedBotSessionsForBot(updated.id)
      }
      if (updated.kind === 'reporter' && (patch.model !== undefined || patch.effort !== undefined || patch.followChiefConfig !== undefined)) {
        await this.retireActiveReportWorkerSessions().catch(() => undefined)
      }
    }
    // Worker settings apply to future runs. Interactive Bots commit model defaults only after device acknowledgement.
    let pendingConfig: DeferredSessionConfig | undefined
    let modelSyncErr: unknown
    const changesNonModel = patch.name !== undefined
      || patch.role !== undefined
      || patch.instructions !== undefined
      || patch.color !== undefined
      || patch.permissionMode !== undefined
      || patch.permissionModeId !== undefined
      || patch.executionStance !== undefined
      || patch.reportsTo !== undefined
      || patch.status !== undefined
    if (!isSystemWorker) {
      const changesModel = patch.model !== undefined || patch.effort !== undefined
      try {
        pendingConfig = await this.hub.syncBotRuntimeAfterUpdate(updated, patch)
      } catch (err) {
        this.log.warn({ botId: updated.id, err: err instanceof Error ? err.message : String(err) }, 'syncBotRuntimeAfterUpdate failed')
        if (changesModel) {
          if (!changesNonModel) throw err
          modelSyncErr = err
        }
      }
      if (changesModel && !pendingConfig && modelSyncErr === undefined) updated = (await this.getBot(targetId)) ?? updated
    }
    // Mirror name / role / reporting relationship into Vault `bots/org.md` when updated via server API
    if ((patch.name !== undefined || patch.role !== undefined || patch.reportsTo !== undefined) && this.hub.botOrg && targetId !== CHIEF_BOT_ID) {
      const orgKind = botKindToOrgKind(updated.kind)
      if (orgKind) {
        let projectSlug: string | undefined
        let projectName: string | undefined
        if (updated.projectId) {
          const pr = (await this.db.query<{ slug: string; name: string }>(
            `SELECT slug, name FROM projects WHERE id = $1 LIMIT 1`,
            [updated.projectId],
          )).rows[0]
          projectSlug = pr?.slug
          projectName = pr?.name
        }
        await this.hub.botOrg.ensureBot({
          id: updated.id,
          name: updated.name,
          kind: orgKind,
          ...(updated.role ? { role: updated.role } : {}),
          ...(projectSlug ? { projectSlug } : {}),
          ...(projectName ? { projectName } : {}),
          defaultReportsTo: nextReportsTo ?? CHIEF_BOT_ID,
          ...(patch.reportsTo !== undefined ? { forceReportsTo: true } : {}),
        }).catch(() => undefined)
      }
    }
    this.hub.fanout.publishGlobal({
      type: 'bot_registry_updated',
      botId: updated.id,
      executionMode: updated.executionMode,
      executorKind: updated.executorKind,
      ...(updated.executorEngine ? { executorEngine: updated.executorEngine } : {}),
      hostDeviceId: updated.hostDeviceId,
      at: t,
    })
    if (modelSyncErr !== undefined) throw modelSyncErr
    return { bot: updated, ...(pendingConfig ? { pendingConfig } : {}) }
  }

  /** Soft-delete a Bot in the registry and reparent any direct subordinates back to `chief`. */
  async markDeleted(id: string): Promise<void> {
    if (id === CHIEF_BOT_ID) throw new ProtocolError('E_CONFLICT', 'the built-in chief cannot be deleted')
    const t = this.now()
    await this.db.tx(async (c) => {
      await c.query(
        `UPDATE bots SET reports_to = $2, version = version + 1, updated_at = $3 WHERE reports_to = $1 AND status <> 'deleted'`,
        [id, CHIEF_BOT_ID, t],
      )
      await c.query(
        `UPDATE bots SET status = 'deleted', deleted_at = $2, updated_at = $2, version = version + 1 WHERE id = $1`,
        [id, t],
      )
    })
    this.hub.fanout.publishGlobal({
      type: 'bot_registry_updated',
      botId: id,
      at: t,
    })
  }

  /** Attach or update a Bot's primary permanent session id (survives future device/executor rebinding). */
  async bindPrimarySession(botId: string, sessionId: string, hostDeviceId?: string, hostAgentId?: string): Promise<void> {
    const bot = await this.getBot(botId)
    if (!bot) return
    // Defense-in-depth: never let a legacy DSH single-session open (`agentId: 'chief'`) overwrite `host_device_id`
    // or `host_agent_id` of a Bot that is actively bound to a non-DSH executor (`acp` / `local-cli` / `external-mcp`).
    const preserveBoundHost = bot.executorKind !== 'dsh-builtin' && Boolean(bot.hostAgentId)
    const nextHostDeviceId = preserveBoundHost ? bot.hostDeviceId : (hostDeviceId ?? null)
    const nextHostAgentId = preserveBoundHost ? bot.hostAgentId : (hostAgentId ?? null)
    const t = this.now()
    await this.db.query(
      `UPDATE bots
          SET primary_session_id = $2,
              host_device_id = COALESCE($3, host_device_id),
              host_agent_id = COALESCE($4, host_agent_id),
              updated_at = $5
        WHERE id = $1`,
      [botId, sessionId, nextHostDeviceId ?? null, nextHostAgentId ?? null, t],
    )
    await this.db.query(
      `UPDATE sessions SET bot_id = $2, execution_mode = $3, executor_kind = $4 WHERE id = $1`,
      [sessionId, botId, bot.executionMode, bot.executorKind],
    ).catch(() => undefined)
  }

  /**
   * Dual-run mirror from legacy DS-Bot `node.hello` declarations into the server `bots` table.
   * - Never resurrects a deleted bot (`status === 'deleted'`).
   * - Never overwrites server-authoritative `execution_mode`, `reports_to`, or `permission_profile` on an existing row
   *   that was already explicitly configured or switched to another device.
   */
  async mirrorFromNodeHello(deviceId: string, hello: NodeHello): Promise<void> {
    const agents = hello.agents ?? []
    const botAgents = agents.filter((a) => a.kind === 'super' || a.kind === 'server-bot')
    if (botAgents.length === 0) return

    const aliases = await this.dshOwners(deviceId)
    const inferredMode = inferExecutionModeFromDeviceHello(hello)
    const projRows = (await this.db.query<{ id: string; slug: string; name: string; bot_agent_id: string; bot_session_id: string | null }>(
      `SELECT id, slug, name, bot_agent_id, bot_session_id FROM projects WHERE status <> 'archived' AND bot_agent_id IS NOT NULL`,
    )).rows
    const projByBot = new Map(projRows.map((p) => [p.bot_agent_id, p]))

    const sessRows = (await this.db.query<{ id: string; agent_id: string }>(
      `SELECT DISTINCT ON (agent_id) id, agent_id
         FROM sessions
        WHERE device_id = $1 AND kind = 'normal' AND worker = false AND state <> 'archived'
        ORDER BY agent_id, created_at ASC, id ASC`,
      [deviceId],
    )).rows
    const sessByAgent = new Map(sessRows.map((s) => [s.agent_id, s.id]))

    for (const ag of botAgents) {
      if (ag.kind === 'server-bot' && aliases.has(ag.id)) continue
      const botId = ag.kind === 'super' ? CHIEF_BOT_ID : ag.id.trim()
      if (!botId) continue
      const existing = await this.getRawBot(botId)
      if (existing?.status === 'deleted') continue

      const proj = projByBot.get(botId)
      const isMonitor = botId === 'ag_monitor'
        || (this.cfg.AA_MONITOR_AGENT_ID !== 'auto' && botId === this.cfg.AA_MONITOR_AGENT_ID)
        || isBuiltinMonitorBotName(ag.name)
      const isReporter = botId === 'ag_reporter'
        || (this.cfg.AA_REPORTER_AGENT_ID !== 'auto' && botId === this.cfg.AA_REPORTER_AGENT_ID)
        || isBuiltinReporterBotName(ag.name)

      const kind: BotKind = botId === CHIEF_BOT_ID
        ? 'chief'
        : proj
          ? 'project'
          : isMonitor
            ? 'monitor'
            : isReporter
              ? 'reporter'
              : (existing?.kind ?? 'custom')

      // Never create a duplicate `monitor` / `reporter` row if an active row of that kind already exists under
      // a different id (unless it's only our unattached `builtin_seed` placeholder, which `upsertBot` cleanly replaces).
      if ((kind === 'monitor' || kind === 'reporter') && !existing) {
        const existingByKind = await this.findRawBuiltinWorkerBot(kind)
        if (
          existingByKind
          && existingByKind.id !== botId
          && !(
            existingByKind.legacyMirrorSource === 'builtin_seed'
            && existingByKind.followChiefConfig === true
            && existingByKind.executorKind === 'dsh-builtin'
            && !existingByKind.hostDeviceId
          )
        ) {
          continue
        }
      }

      // Do not hijack a bot already explicitly switched to a DIFFERENT online host/execution mode OR
      // switched away from `dsh-builtin` to `acp` / `local-cli` / `external-mcp` on the same device!
      const alreadyBoundElsewhere = Boolean(
        existing?.hostDeviceId
        && existing.hostDeviceId !== deviceId
        && (existing.executionMode !== inferredMode || this.hub.isOnline(existing.hostDeviceId)),
      )
      if (alreadyBoundElsewhere) continue
      const switchedOffDsh = Boolean(
        existing
        && existing.executorKind !== 'dsh-builtin'
        && (ag.kind === 'super' || ag.kind === 'server-bot'),
      )
      if (switchedOffDsh) continue

      let activeExistingPrimary: string | null = null
      if (existing?.primarySessionId) {
        const alive = (await this.db.query<{ id: string }>(
          `SELECT id FROM sessions WHERE id = $1 AND state <> 'archived' LIMIT 1`,
          [existing.primarySessionId],
        )).rows[0]
        if (alive) activeExistingPrimary = alive.id
      }
      const primarySessionId = proj?.bot_session_id ?? activeExistingPrimary ?? sessByAgent.get(ag.id) ?? null
      const preserveServerMeta = existing?.legacyMirrorSource === 'server_api'
      const followChiefForWorker = (kind === 'monitor' || kind === 'reporter')
        ? (existing ? Boolean(existing.followChiefConfig) : true)
        : undefined
      await this.upsertBot({
        id: botId,
        kind,
        // Never overwrite server-authoritative edits (`legacy_mirror_source === 'server_api'`) or Chief's name on device reconnect.
        name: (preserveServerMeta || botId === CHIEF_BOT_ID) && existing?.name
          ? existing.name
          : (existing?.name && existing.name.trim() !== '' && existing.name !== botId
              ? existing.name
              : (ag.name || (isMonitor ? MONITOR_BOT_NAME : isReporter ? REPORTER_BOT_NAME : botId))),
        role: existing?.role !== undefined && existing.role !== null
          ? existing.role
          : (typeof ag.role === 'string' && ag.role.trim() !== '' ? ag.role.trim() : null),
        instructions: existing?.instructions ?? null,
        color: existing?.color ?? null,
        projectId: proj?.id ?? existing?.projectId ?? null,
        executionMode: existing?.executionMode ?? inferredMode,
        executorKind: existing?.executorKind ?? inferExecutorKindForAgent(ag),
        hostDeviceId: existing?.hostDeviceId ?? deviceId,
        hostAgentId: existing?.hostAgentId ?? ag.id,
        primarySessionId,
        ...(followChiefForWorker !== undefined ? { followChiefConfig: followChiefForWorker } : {}),
        model: followChiefForWorker
          ? null
          : preserveServerMeta
            ? (existing?.model ?? null)
            : (existing?.model ?? ag.engine?.model ?? null),
        effort: followChiefForWorker ? null : (existing?.effort ?? null),
        legacyMirrorSource: 'node_hello',
      })
    }
  }

  /** Sync org reporting hierarchy from Vault `bots/org.md` snapshot into `bots.reports_to` (dual-run compatibility). */
  async mirrorFromBotOrg(snapshot: BotOrgSnapshot): Promise<void> {
    const t = this.now()
    for (const m of snapshot.members) {
      const existing = await this.getBot(m.id)
      if (!existing) {
        const kind = orgKindToBotKind(m.kind)
        await this.upsertBot({
          id: m.id,
          kind,
          name: m.name,
          reportsTo: m.reportsTo || CHIEF_BOT_ID,
          legacyMirrorSource: 'bots/org',
        }).catch(() => undefined)
        continue
      }
      if (existing.status === 'deleted') continue
      const targetSup = m.reportsTo || CHIEF_BOT_ID
      if (existing.reportsTo !== targetSup && targetSup !== m.id) {
        const supExists = await this.getBot(targetSup)
        if (supExists && supExists.status !== 'deleted') {
          const perm = await this.computePermissionProfile({ id: existing.id, kind: existing.kind, projectId: existing.projectId })
          await this.db.query(
            `UPDATE bots SET reports_to = $2, permission_profile = $3::jsonb, version = version + 1, updated_at = $4 WHERE id = $1`,
            [existing.id, targetSup, JSON.stringify(perm), t],
          )
        }
      }
    }
    // Refresh dynamic `project_dispatch` permission on any custom bots whose subordinates changed
    const customs = await this.listBots({ kind: 'custom' })
    for (const b of customs) {
      const perm = await this.computePermissionProfile({ id: b.id, kind: b.kind, projectId: b.projectId })
      if (JSON.stringify(perm.allowedTools) !== JSON.stringify(b.permissionProfile.allowedTools)) {
        await this.db.query(
          `UPDATE bots SET permission_profile = $2::jsonb, version = version + 1, updated_at = $3 WHERE id = $1`,
          [b.id, JSON.stringify(perm), t],
        )
      }
    }
  }

  /** Reconcile existing devices, projects, and `bots/org` into `bots` on boot. */
  async reconcileFromExistingState(): Promise<void> {
    await this.ensureChiefRow()
    const devs = (await this.db.query<{ id: string; node_hello: NodeHello | null }>(
      `SELECT id, node_hello FROM devices WHERE revoked_at IS NULL AND node_hello IS NOT NULL ORDER BY created_at ASC, id ASC`,
    )).rows
    for (const d of devs) {
      if (d.node_hello) await this.mirrorFromNodeHello(d.id, d.node_hello)
    }
    // Also ensure active Managed Project Bots exist even if host hasn't reconnected yet
    const projs = (await this.db.query<{
      id: string; name: string; slug: string; bot_agent_id: string; bot_device_id: string | null; bot_session_id: string | null
    }>(
      `SELECT id, name, slug, bot_agent_id, bot_device_id, bot_session_id FROM projects WHERE status <> 'archived' AND bot_agent_id IS NOT NULL`,
    )).rows
    for (const p of projs) {
      const existing = await this.getBot(p.bot_agent_id)
      if (!existing || existing.status === 'deleted') {
        await this.upsertBot({
          id: p.bot_agent_id,
          kind: 'project',
          name: `${p.name} 管家`,
          role: '项目管家',
          projectId: p.id,
          hostDeviceId: p.bot_device_id,
          hostAgentId: p.bot_agent_id,
          primarySessionId: p.bot_session_id,
          legacyMirrorSource: 'projects',
        })
      }
    }
    if (this.hub.botOrg) {
      const snap = await this.hub.botOrg.getOrgSnapshot().catch(() => undefined)
      if (snap) await this.mirrorFromBotOrg(snap)
    }
  }

  /**
   * Export canonical server Bot Registry for built-in hosts (`GET /api/v1/chief/bot-registry`) and external runtimes.
   */
  async exportForHost(): Promise<HostBotRegistryExport> {
    const [defaultExecutionMode, bots] = await Promise.all([
      this.getDefaultExecutionMode(),
      this.listBots({ includeDeleted: false }),
    ])
    const nameById = new Map<string, string>(bots.map((b) => [b.id, b.name]))
    const subsBySupervisor = new Map<string, Array<{ id: string; name: string; kind: BotKind; profilePath: string | null }>>()
    for (const b of bots) {
      if (!b.reportsTo || b.kind === 'monitor' || b.kind === 'reporter') continue
      const list = subsBySupervisor.get(b.reportsTo) ?? []
      list.push({ id: b.id, name: b.name, kind: b.kind, profilePath: b.profilePath })
      subsBySupervisor.set(b.reportsTo, list)
    }
    return {
      defaultExecutionMode,
      generatedAt: this.now(),
      bots: bots.map((b) => ({
        id: b.id,
        kind: b.kind,
        name: b.name,
        role: b.role ?? null,
        instructions: b.instructions ?? null,
        color: b.color ?? null,
        status: b.status,
        memoryPath: b.memoryPath,
        profilePath: b.profilePath,
        memoryScope: b.memoryScope,
        reportsTo: b.reportsTo,
        supervisorName: b.reportsTo ? (nameById.get(b.reportsTo) ?? b.reportsTo) : null,
        subordinates: subsBySupervisor.get(b.id) ?? [],
        projectId: b.projectId ?? null,
        executionMode: b.executionMode,
        executorKind: b.executorKind,
        hostDeviceId: b.hostDeviceId ?? null,
        hostAgentId: b.hostAgentId ?? null,
        primarySessionId: b.primarySessionId ?? null,
        model: b.model ?? null,
        effort: b.effort ?? null,
        ...(b.followChiefConfig !== undefined ? { followChiefConfig: b.followChiefConfig } : {}),
        ...(b.inheritedFromChief !== undefined ? { inheritedFromChief: b.inheritedFromChief } : {}),
        permissionMode: b.permissionMode ?? defaultPermissionModeForKind(b.kind),
        permissionModeId: b.permissionModeId ?? null,
        executionStance: b.executionStance ?? defaultExecutionStanceForKind(b.kind),
        permissionProfile: b.permissionProfile,
        capabilityStatus: b.capabilityStatus,
        version: b.version,
      })),
    }
  }

  /** List recent execution mode switches for a Bot (most recent first). */
  async listSwitches(botId: string, limit = 20): Promise<Array<Record<string, unknown>>> {
    const rows = (await this.db.query<Record<string, unknown>>(
      `SELECT id, bot_id, session_id, from_mode, to_mode, from_executor_kind, to_executor_kind,
              from_device_id, to_device_id, from_agent_id, to_agent_id, from_engine_ref, to_engine_ref,
              preserved_seq, preserved_queue_count, preserved_acceptances_count, capability_status,
              reason, switched_by, switched_at,
              handoff_doc_path, handoff_mode, handoff_summary, handoff_acked_at
         FROM bot_execution_switches
        WHERE bot_id = $1
        ORDER BY switched_at DESC
        LIMIT $2`,
      [botId, Math.max(1, Math.min(100, limit))],
    )).rows
    return rows.map((r) => ({
      id: r['id'],
      botId: r['bot_id'],
      sessionId: r['session_id'],
      fromMode: r['from_mode'],
      toMode: r['to_mode'],
      fromExecutorKind: r['from_executor_kind'],
      toExecutorKind: r['to_executor_kind'],
      fromDeviceId: r['from_device_id'],
      toDeviceId: r['to_device_id'],
      fromAgentId: r['from_agent_id'],
      toAgentId: r['to_agent_id'],
      fromEngineRef: r['from_engine_ref'],
      toEngineRef: r['to_engine_ref'],
      preservedSeq: Number(r['preserved_seq'] ?? 0),
      preservedQueueCount: Number(r['preserved_queue_count'] ?? 0),
      preservedAcceptancesCount: Number(r['preserved_acceptances_count'] ?? 0),
      capabilityStatus: r['capability_status'],
      reason: r['reason'],
      switchedBy: r['switched_by'],
      switchedAt: Number(r['switched_at'] ?? 0),
      handoffDocPath: r['handoff_doc_path'] ?? null,
      handoffMode: r['handoff_mode'] ?? null,
      handoffSummary: r['handoff_summary'] ?? null,
      handoffAckedAt: r['handoff_acked_at'] !== null && r['handoff_acked_at'] !== undefined ? Number(r['handoff_acked_at']) : null,
    }))
  }

  /** Inspect available server and local hosting devices on the Hub. */
  async listHostingTargets(): Promise<{
    defaultExecutionMode: BotExecutionMode
    hosts: {
      server: Array<{ deviceId: string; name: string; online: boolean; agents: Array<{ id: string; name?: string; kind: string; executorKind: BotExecutorKind }> }>
      local: Array<{ deviceId: string; name: string; online: boolean; agents: Array<{ id: string; name?: string; kind: string; executorKind: BotExecutorKind }> }>
    }
  }> {
    const [defaultExecutionMode, devRows] = await Promise.all([
      this.getDefaultExecutionMode(),
      this.db.query<{ id: string; name: string; platform: string; node_hello: NodeHello | null }>(
        `SELECT id, name, platform, node_hello FROM devices WHERE revoked_at IS NULL ORDER BY created_at ASC, id ASC`,
      ),
    ])
    const server: Array<{ deviceId: string; name: string; online: boolean; agents: Array<{ id: string; name?: string; kind: string; executorKind: BotExecutorKind }> }> = []
    const local: Array<{ deviceId: string; name: string; online: boolean; agents: Array<{ id: string; name?: string; kind: string; executorKind: BotExecutorKind }> }> = []
    for (const d of devRows.rows) {
      const hello = d.node_hello
      if (!hello) continue
      const rawCaps = (hello.meta as Record<string, unknown> | undefined)?.['capabilities']
      const caps = new Set(Array.isArray(rawCaps) ? rawCaps.filter((x): x is string => typeof x === 'string') : [])
      const agents = (hello.agents ?? []).map((a) => ({
        id: a.id,
        ...(a.name ? { name: a.name } : {}),
        kind: a.kind,
        executorKind: inferExecutorKindForAgent(a),
      }))
      const hasSuper = agents.some((a) => a.kind === 'super')
      const entry = { deviceId: d.id, name: d.name, online: this.hub.isOnline(d.id), agents }
      if (caps.has('server-bot-host') || (hasSuper && !caps.has('local-bot-host') && d.platform === 'linux')) {
        server.push(entry)
      } else {
        local.push(entry)
      }
    }
    return { defaultExecutionMode, hosts: { server, local } }
  }

  // ── Batch 3: Per-Bot Isolated Provider Credentials, Circuit Breaker, & Executor Catalog ─────────────────────

  /** Store encrypted isolated provider credentials for a Bot (`claude` / `codex`). Never returned in plaintext. */
  async setExecutorAuth(botId: string, input: SetBotExecutorAuthInput): Promise<BotExecutorAuthSummary> {
    const bot = await this.getBot(botId)
    if (!bot || bot.status === 'deleted') {
      throw new ProtocolError('E_NOT_FOUND', 'bot not found', { botId })
    }
    const existing = await this.getDecryptedExecutorAuth(botId).catch(() => undefined)
    const apiKey = input.apiKey !== undefined ? input.apiKey.trim() : existing?.apiKey
    const authToken = input.authToken !== undefined ? input.authToken.trim() : existing?.authToken
    const baseUrl = input.baseUrl === null ? undefined : (input.baseUrl !== undefined ? input.baseUrl.trim() : existing?.baseUrl)
    const model = input.model === null ? undefined : (input.model !== undefined ? input.model.trim() : existing?.model)
    if (!apiKey && !authToken) {
      throw new ProtocolError('E_VALIDATION', 'apiKey or authToken is required to configure isolated Bot executor credentials')
    }
    const mode = input.mode ?? (baseUrl ? 'gateway' : 'api_key')
    const now = this.now()
    const secretPayload: DecryptedBotExecutorAuth = {
      engine: input.engine,
      mode,
      ...(apiKey ? { apiKey } : {}),
      ...(authToken ? { authToken } : {}),
      ...(baseUrl ? { baseUrl } : {}),
      ...(model ? { model } : {}),
    }
    const enc = this.vault.encryptJson(secretPayload as unknown as Record<string, unknown>)
    const summary: BotExecutorAuthSummary = {
      configured: true,
      engine: input.engine,
      mode,
      baseUrl: baseUrl ?? null,
      keyHint: maskSecretHint(apiKey ?? authToken ?? ''),
      updatedAt: now,
    }
    await this.db.query(
      `UPDATE bots SET executor_auth_enc = $2, executor_auth_meta = $3::jsonb, version = version + 1, updated_at = $4 WHERE id = $1`,
      [botId, enc, JSON.stringify(summary), now],
    )
    this.hub.fanout.publishGlobal({ type: 'bot_registry_updated', botId, at: now })
    return summary
  }

  /** Clear stored isolated provider credentials for a Bot. */
  async clearExecutorAuth(botId: string): Promise<void> {
    const bot = await this.getBot(botId)
    if (!bot || bot.status === 'deleted') {
      throw new ProtocolError('E_NOT_FOUND', 'bot not found', { botId })
    }
    const now = this.now()
    await this.db.query(
      `UPDATE bots SET executor_auth_enc = NULL, executor_auth_meta = NULL, version = version + 1, updated_at = $2 WHERE id = $1`,
      [botId, now],
    )
    this.hub.fanout.publishGlobal({ type: 'bot_registry_updated', botId, at: now })
  }

  /** Internal Hub-only decryption of a Bot's isolated provider credentials (for `node.session.open.botRuntime`). */
  async getDecryptedExecutorAuth(botId: string): Promise<DecryptedBotExecutorAuth | undefined> {
    const row = (await this.db.query<{ executor_auth_enc: string | null; kind: BotKind; follow_chief_config: boolean | null }>(
      `SELECT executor_auth_enc, kind, follow_chief_config FROM bots WHERE id = $1 AND status <> 'deleted'`,
      [botId],
    )).rows[0]
    if (!row) return undefined
    if (!row.executor_auth_enc) {
      if ((row.kind === 'monitor' || row.kind === 'reporter') && row.follow_chief_config === true && botId !== CHIEF_BOT_ID) {
        return this.getDecryptedExecutorAuth(CHIEF_BOT_ID)
      }
      return undefined
    }
    try {
      const parsed = this.vault.decryptJson(row.executor_auth_enc) as unknown as DecryptedBotExecutorAuth
      if (!parsed || typeof parsed !== 'object') return undefined
      return parsed
    } catch (err) {
      this.log.warn({ botId, err: err instanceof Error ? err.message : String(err) }, 'failed to decrypt bot executor auth')
      return undefined
    }
  }

  /** Trip a Bot's runtime circuit breaker immediately when capability loss or fatal injection drift occurs. */
  async tripCircuitBreaker(
    botId: string,
    state: {
      code: string
      causeCode?: string | undefined
      reason: string
      receiptId?: string | undefined
      missingTools?: string[] | undefined
      missingMemoryTools?: string[] | undefined
      unauthorizedExtraTools?: string[] | undefined
      missingSections?: string[] | undefined
      mcpServerErrors?: string[] | undefined
      triggeredAt?: number | undefined
      fallbackAvailable?: boolean | undefined
    },
  ): Promise<BotCircuitBreakerState> {
    const now = state.triggeredAt ?? this.now()
    const targets = await this.listHostingTargets().catch(() => undefined)
    const fallbackAvailable = state.fallbackAvailable ?? Boolean(targets?.hosts.server.some((h) => h.online))
    const fullState: BotCircuitBreakerState = {
      open: true,
      code: state.code,
      ...(state.causeCode ? { causeCode: state.causeCode } : {}),
      reason: state.reason,
      triggeredAt: now,
      ...(state.receiptId ? { receiptId: state.receiptId } : {}),
      ...(state.missingTools && state.missingTools.length > 0 ? { missingTools: state.missingTools } : {}),
      ...(state.missingMemoryTools && state.missingMemoryTools.length > 0 ? { missingMemoryTools: state.missingMemoryTools } : {}),
      ...(state.unauthorizedExtraTools && state.unauthorizedExtraTools.length > 0 ? { unauthorizedExtraTools: state.unauthorizedExtraTools } : {}),
      ...(state.missingSections && state.missingSections.length > 0 ? { missingSections: state.missingSections } : {}),
      ...(state.mcpServerErrors && state.mcpServerErrors.length > 0 ? { mcpServerErrors: state.mcpServerErrors } : {}),
      fallbackAvailable,
    }
    await this.db.query(
      `UPDATE bots SET runtime_health = 'circuit_open', circuit_breaker = $2::jsonb, version = version + 1, updated_at = $3 WHERE id = $1`,
      [botId, JSON.stringify(fullState), now],
    )
    this.hub.fanout.publishGlobal({
      type: 'bot_circuit_breaker',
      botId,
      open: true,
      code: fullState.code,
      reason: fullState.reason,
      ...(fullState.receiptId ? { receiptId: fullState.receiptId } : {}),
      at: now,
    })
    this.hub.fanout.publishGlobal({ type: 'bot_registry_updated', botId, at: now })
    return fullState
  }

  /** Clear a Bot's open circuit breaker (called on one-click fallback, executor switch, or explicit operator reset). */
  async clearCircuitBreaker(botId: string): Promise<void> {
    const now = this.now()
    await this.db.query(
      `UPDATE bots SET runtime_health = 'healthy', circuit_breaker = NULL, version = version + 1, updated_at = $2 WHERE id = $1`,
      [botId, now],
    )
    this.hub.fanout.publishGlobal({ type: 'bot_circuit_breaker', botId, open: false, at: now })
    this.hub.fanout.publishGlobal({ type: 'bot_registry_updated', botId, at: now })
  }

  /**
   * Build the truthful executor candidate catalog for `botId` across server & local hosts.
   * Built-in `dsh-builtin`, verified CLI executors (`claude`, `codex`), empirically verified ACP dialects
   * (`antigravity`), and role-gated `external-mcp` can be selectable ONLY when online, authenticated, and at
   * full capability parity. Unverified or isolation-failing ACP dialects (e.g. `cursor`, `gemini`, `*-acp`)
   * are surfaced explicitly as `enabledInPhase: false, selectable: false` with exact readable rejection reasons.
   */
  async listExecutorCandidates(botId: string): Promise<{
    bot: BotRegistryRecord
    defaultExecutionMode: BotExecutionMode
    enabledCliExecutors: readonly string[]
    enabledAcpExecutors: readonly string[]
    externalBotAllowedRoles: readonly string[]
    fallbackServerAvailable: boolean
    chiefSummary?: {
      executionMode: BotExecutionMode
      executorKind: BotExecutorKind
      executorEngine?: BotExecutorEngine | undefined
      deviceId: string | null
      deviceName: string | null
      agentId: string | null
      model: string | null
      effort: string | null
    }
    candidates: BotExecutorCandidate[]
  }> {
    let bot = await this.resolveBotIdOrAlias(botId)
    if (!bot && botId === 'chief') bot = await this.ensureChiefRow()
    if (!bot || bot.status === 'deleted') {
      throw new ProtocolError('E_NOT_FOUND', 'bot not found', { botId })
    }
    const [defaultExecutionMode, devRows, chiefRecord] = await Promise.all([
      this.getDefaultExecutionMode(),
      this.db.query<{ id: string; name: string; platform: string; node_hello: NodeHello | null }>(
        `SELECT id, name, platform, node_hello FROM devices WHERE revoked_at IS NULL ORDER BY created_at ASC, id ASC`,
      ),
      bot.kind === 'monitor' || bot.kind === 'reporter' ? this.getRawBot(CHIEF_BOT_ID) : Promise.resolve(undefined),
    ])

    const bindings = await this.dshBindings(bot.id)
    const candidates: BotExecutorCandidate[] = []
    let fallbackServerAvailable = false
    const seenCliEngines = new Set<string>()
    const enabledSet = new Set<string>(BATCH3_ENABLED_CLI_EXECUTORS)

    for (const d of devRows.rows) {
      const hello = d.node_hello
      if (!hello) continue
      const online = this.hub.isOnline(d.id)
      const metaObj = hello.meta as Record<string, unknown> | undefined
      const rawCaps = metaObj?.['capabilities']
      const deviceTransport = typeof metaObj?.['transport'] === 'string' ? metaObj['transport'] : undefined
      const caps = Array.isArray(rawCaps) ? rawCaps.filter((x): x is string => typeof x === 'string') : []
      const capSet = new Set(caps)
      const agents = hello.agents ?? []
      const hasSuper = agents.some((a) => a.kind === 'super')
      const isServerHost = capSet.has('server-bot-host') || (hasSuper && !capSet.has('local-bot-host') && d.platform === 'linux')
      const mode: BotExecutionMode = isServerHost ? 'server' : 'local'

      // 1. Server / Local built-in DSH host candidate
      const runtime = resolveDshAgent(bot, d.id, agents, bindings)
      const worker = bot.kind === 'monitor' || bot.kind === 'reporter'
      const dshAgent = runtime ?? (worker ? undefined : agents.find(a => a.kind === 'super'))
      if (dshAgent) {
        if (isServerHost && online) fallbackServerAvailable = true
        const configuredHere = bot.executorKind === 'dsh-builtin' && bot.executionMode === mode && bot.hostDeviceId === d.id
        const targetAgentId = runtime?.id ?? (configuredHere ? bot.hostAgentId : null) ?? bindings.get(d.id) ?? bot.id
        const declared = resolveExecutorCapabilities({
          executionMode: mode,
          executorKind: 'dsh-builtin',
          botKind: bot.kind,
          agentDecl: dshAgent,
          targetAgentId,
          deviceCapabilities: caps,
          deviceTransport,
          hasLocalVaultMirror: isServerHost ? Boolean(this.cfg.AA_VAULT) : true,
        })
        const parity = evaluateCapabilityParity({
          botKind: bot.kind,
          executionMode: mode,
          executorKind: 'dsh-builtin',
          declared,
          allowedTools: filterAdaptivePlatformTools(bot.permissionProfile.allowedTools, declared),
          vaultWriteScope: bot.permissionProfile.vaultWriteScope,
          now: this.now(),
        })
        const isCurrent = configuredHere && (bot.hostAgentId ?? bot.id) === targetAgentId
        candidates.push({
          key: `${mode}:dsh:${d.id}:${targetAgentId}`,
          executionMode: mode,
          executorKind: 'dsh-builtin',
          executorEngine: 'dsh',
          enabledInPhase: true,
          selectable: online && parity.status !== 'rejected',
          installed: true,
          online,
          authReady: declared.authReady !== false,
          offlineCapable: declared.offlineCapable,
          isolatedRuntime: true,
          deviceId: d.id,
          deviceName: d.name,
          agentId: targetAgentId,
          label: isServerHost ? `服务端默认执行器 (DSH · ${d.name})` : `本机内置执行器 (DSH · ${d.name})`,
          agentState: dshAgent.state,
          capabilityParity: parity,
          isCurrent,
        })
      }

      // 2. CLI & ACP agents declared on this device (opens `claude`/`codex` CLI + verified ACP dialects like `antigravity`; unverified/failed ACP dialects stay explicitly locked!)
      for (const ag of agents) {
        if (ag.kind === 'super' || ag.kind === 'server-bot') continue
        const execKind = inferExecutorKindForAgent(ag)
        const engine = resolveExecutorEngine({ executorKind: execKind, agentDecl: ag, targetAgentId: ag.id })
        const dialectId = execKind === 'acp' ? resolveAcpDialectId(ag, ag.id) : undefined
        const isEnabledCli = execKind === 'local-cli' && enabledSet.has(engine)
        const isEnabledAcp = execKind === 'acp' && isEnabledAcpBotExecutor(engine)
        const isEnabledExec = isEnabledCli || isEnabledAcp
        if (isEnabledCli) seenCliEngines.add(`${mode}:${engine}`)
        // Isolated Bot provider auth configured on Core makes a `needs_login` personal CLI ready in isolated mode!
        const hasIsolatedBotAuth = Boolean(bot.executorAuth?.configured && bot.executorAuth.engine === engine)
        const declared = resolveExecutorCapabilities({
          executionMode: mode,
          executorKind: execKind,
          botKind: bot.kind,
          agentDecl: ag,
          targetAgentId: ag.id,
          deviceCapabilities: caps,
          deviceTransport,
          hasLocalVaultMirror: false,
          overrides: hasIsolatedBotAuth ? { authReady: true } : undefined,
        })
        const parity = evaluateCapabilityParity({
          botKind: bot.kind,
          executionMode: mode,
          executorKind: execKind,
          declared,
          ...(dialectId ? { dialectId } : {}),
          allowedTools: filterAdaptivePlatformTools(bot.permissionProfile.allowedTools, declared),
          vaultWriteScope: bot.permissionProfile.vaultWriteScope,
          now: this.now(),
        })
        const isCurrent = bot.executorKind === execKind
          && bot.executionMode === mode
          && bot.hostDeviceId === d.id
          && bot.hostAgentId === ag.id
        candidates.push({
          key: `${mode}:${engine}:${d.id}:${ag.id}`,
          executionMode: mode,
          executorKind: execKind,
          executorEngine: engine,
          enabledInPhase: isEnabledExec,
          selectable: isEnabledExec && online && parity.status === 'full',
          installed: true,
          online,
          authReady: declared.authReady !== false,
          offlineCapable: declared.offlineCapable,
          isolatedRuntime: declared.isolatedRuntime === true,
          deviceId: d.id,
          deviceName: d.name,
          agentId: ag.id,
          label: `${ag.name || ag.id} (${mode === 'server' ? '服务端' : '本机'} · ${d.name})`,
          agentState: ag.state,
          ...(ag.loginHint ? { loginHint: ag.loginHint } : {}),
          capabilityParity: parity,
          isCurrent,
        })
      }
    }

    // Add explicit non-selectable placeholders if `claude` or `codex` is not detected on any device
    for (const engine of BATCH3_ENABLED_CLI_EXECUTORS) {
      if (!seenCliEngines.has(`server:${engine}`) && !seenCliEngines.has(`local:${engine}`)) {
        const declared = resolveExecutorCapabilities({
          executionMode: 'local',
          executorKind: 'local-cli',
          botKind: bot.kind,
          targetAgentId: engine,
          overrides: {
            executorEngine: engine,
            mcpClient: false,
            memoryMcpClient: false,
            serverDocsApi: false,
            localVaultMirror: false,
            authReady: false,
            isolatedRuntime: true,
          },
        })
        const parity = evaluateCapabilityParity({
          botKind: bot.kind,
          executionMode: 'local',
          executorKind: 'local-cli',
          declared,
          allowedTools: filterAdaptivePlatformTools(bot.permissionProfile.allowedTools, declared),
          vaultWriteScope: bot.permissionProfile.vaultWriteScope,
          now: this.now(),
        })
        parity.rejectedReasons.unshift(`executor_not_installed: no online server or local device advertises "${engine}"`)
        candidates.push({
          key: `absent:${engine}`,
          executionMode: 'local',
          executorKind: 'local-cli',
          executorEngine: engine,
          enabledInPhase: true,
          selectable: false,
          installed: false,
          online: false,
          authReady: false,
          offlineCapable: false,
          isolatedRuntime: true,
          deviceId: null,
          deviceName: null,
          agentId: engine,
          label: engine === 'claude' ? 'Claude Code（未检测到设备）' : 'Codex（未检测到设备）',
          capabilityParity: parity,
          isCurrent: false,
        })
      }
    }

    // 3. External Bot (Routine Webhook Wakeup + Remote MCP Callback) candidate
    // Role-gated: ONLY custom/external, chief, and project manager roles are open in Batch 3;
    // monitor and reporter remain explicitly locked with transparent reason.
    const externalRoleAllowed = isExternalBotRoleAllowed(bot.kind)
    const extConn = this.hub.externalBots
      ? await this.hub.externalBots.getConnectorView(bot.id).catch(() => null)
      : null
    const extConfigured = Boolean(extConn && extConn.triggerUrl)
    const extTokenActive = Boolean(extConn?.mcpToken?.active)
    const extDeclared = resolveExecutorCapabilities({
      executionMode: 'server',
      executorKind: 'external-mcp',
      botKind: bot.kind,
      targetAgentId: bot.id,
      overrides: {
        executorEngine: 'external',
        mcpClient: true,
        memoryMcpClient: true,
        serverDocsApi: true,
        wakeTransport: 'routine_webhook',
        webhookConfigured: extConfigured,
        callbackReachable: true,
        callbackVerified: Boolean(extConn?.verifiedAt),
        authReady: extTokenActive,
        isolatedRuntime: true,
        offlineCapable: extConfigured && extTokenActive,
      },
    })
    const extParity = evaluateCapabilityParity({
      botKind: bot.kind,
      executionMode: 'server',
      executorKind: 'external-mcp',
      declared: extDeclared,
      allowedTools: filterAdaptivePlatformTools(bot.permissionProfile.allowedTools, extDeclared),
      vaultWriteScope: bot.permissionProfile.vaultWriteScope,
      now: this.now(),
    })
    const extProviderLabel = extConn?.provider === 'grok_bot'
      ? 'Grok Bot'
      : extConn?.provider === 'generic_mcp'
        ? 'Generic Remote MCP'
        : 'Routine Webhook + Remote MCP'
    candidates.push({
      key: `server:external:${bot.id}`,
      executionMode: 'server',
      executorKind: 'external-mcp',
      executorEngine: 'external',
      enabledInPhase: externalRoleAllowed,
      selectable: externalRoleAllowed && extConfigured && extTokenActive && extParity.status === 'full',
      installed: extConfigured,
      online: extConfigured && extTokenActive && extConn?.lastWakeState !== 'revoked',
      authReady: extTokenActive,
      offlineCapable: extConfigured && extTokenActive,
      isolatedRuntime: true,
      deviceId: null,
      deviceName: '平台服务端唤醒 · 远程 MCP 回连',
      agentId: bot.id,
      label: externalRoleAllowed
        ? (extConfigured ? `外部 Bot (${extProviderLabel})` : '外部 Bot（未配置 Routine Webhook 与独立凭据）')
        : '外部 Bot（本批未开放监控/日报角色）',
      agentState: !externalRoleAllowed
        ? 'locked'
        : !extConfigured
          ? 'unconfigured'
          : !extTokenActive
            ? 'needs_login'
            : (extConn?.lastWakeState ?? 'ready'),
      capabilityParity: extParity,
      isCurrent: bot.executorKind === 'external-mcp',
    })

    const chiefSummary = chiefRecord
      ? {
          executionMode: chiefRecord.executionMode,
          executorKind: chiefRecord.executorKind,
          executorEngine: chiefRecord.executorEngine,
          deviceId: chiefRecord.hostDeviceId ?? null,
          deviceName: chiefRecord.hostDeviceId
            ? (devRows.rows.find((d) => d.id === chiefRecord.hostDeviceId)?.name ?? null)
            : null,
          agentId: chiefRecord.hostAgentId ?? null,
          model: chiefRecord.model ?? null,
          effort: chiefRecord.effort ?? null,
        }
      : undefined

    return {
      bot,
      defaultExecutionMode,
      enabledCliExecutors: BATCH3_ENABLED_CLI_EXECUTORS,
      enabledAcpExecutors: ENABLED_ACP_BOT_EXECUTORS,
      externalBotAllowedRoles: EXTERNAL_BOT_ALLOWED_ROLES,
      fallbackServerAvailable,
      ...(chiefSummary ? { chiefSummary } : {}),
      candidates,
    }
  }
}
