/**
 * Server-side Bot Registry, Execution Mode (`server` default | `local`), Capability Parity Verification,
 * Unified Pre-Turn Injection Layer (with receipt/drift detection), and Lossless Mode-Switch Protocol. Own work.
 *
 * Additive protocol module: zero breaking changes to existing 1.x frames or Batch 1 security constraints.
 */
import { z } from 'zod'
import { looseObject, Id, EpochMs, LongText } from './common.ts'

/** Canonical Bot kinds matching cryptographic `device_tokens.bot_kind` (Migration 0076). */
export const BotKindSchema = z.enum(['chief', 'monitor', 'reporter', 'project', 'custom', 'external'])
export type BotKind = z.infer<typeof BotKindSchema>

export const BotStatusSchema = z.enum(['active', 'disabled', 'deleted'])
export type BotStatus = z.infer<typeof BotStatusSchema>

/** Execution permission tier for a Bot ('read' | 'write' | 'full'); defaults to 'full' (highest permission mode). */
export const BotPermissionModeSchema = z.enum(['read', 'write', 'full'])
export type BotPermissionMode = z.infer<typeof BotPermissionModeSchema>

export const DEFAULT_BOT_PERMISSION_MODE: BotPermissionMode = 'full'

/**
 * Behavioral stance controlling whether a Bot orchestrates strictly via delegation or may execute work directly:
 * - `delegate_only`: Stewards (`chief`, `project` default) — plan, route, dispatch, follow up, accept, and maintain docs/memory; NEVER do project research, deep code reading, code edits, or shell execution directly.
 * - `hands_on`: Specialist/custom Bots (or explicitly opted-in stewards) — may use executor native tools within scope alongside platform MCP control plane.
 * - `readonly_mcp`: Headless read-only workers (`monitor`).
 * - `vault_mcp_only`: Headless report writers (`reporter`).
 */
export const BotExecutionStanceSchema = z.enum(['delegate_only', 'hands_on', 'readonly_mcp', 'vault_mcp_only'])
export type BotExecutionStance = z.infer<typeof BotExecutionStanceSchema>

export function defaultExecutionStanceForKind(kind: BotKind): BotExecutionStance {
  switch (kind) {
    case 'chief':
    case 'project':
      return 'delegate_only'
    case 'monitor':
      return 'readonly_mcp'
    case 'reporter':
      return 'vault_mcp_only'
    case 'custom':
    case 'external':
    default:
      return 'hands_on'
  }
}

/** Execution placement: `server` (default, 7x24 even while user laptop is offline/closed) or `local` (parallel option). */
export const BotExecutionModeSchema = z.enum(['server', 'local'])
export type BotExecutionMode = z.infer<typeof BotExecutionModeSchema>

export const DEFAULT_BOT_EXECUTION_MODE: BotExecutionMode = 'server'

/** Underlying runtime/executor kind bound to a Bot. */
export const BotExecutorKindSchema = z.enum(['dsh-builtin', 'local-cli', 'acp', 'external-mcp', 'custom'])
export type BotExecutorKind = z.infer<typeof BotExecutorKindSchema>

/** Concrete executor engine identity; built-in `dsh`, Batch 3 CLI (`claude`, `codex`), verified ACP dialects (`antigravity`), and `external`. */
export const BotExecutorEngineSchema = z.enum(['dsh', 'claude', 'codex', 'antigravity', 'external', 'other'])
export type BotExecutorEngine = z.infer<typeof BotExecutorEngineSchema>

/** Batch 3 allowlist of non-DSH CLI executors permitted to back a Bot when full capability parity is met. */
export const BATCH3_ENABLED_CLI_EXECUTORS = ['claude', 'codex'] as const
export type Batch3EnabledCliExecutor = (typeof BATCH3_ENABLED_CLI_EXECUTORS)[number]

/**
 * Empirically verified ACP dialect executors unlocked one-by-one for Bots after passing:
 *  - HTTP MCP transport (`anywhere` + `anywhere-memory` with revocable per-Bot bearer tokens)
 *  - Host & personal-config isolation (zero silent host file read / shell bypass / personal MCP inheritance)
 *  - Full turn verification (receive -> execute -> receipt -> card) and 4-case auth matrix.
 * All unverified or isolation-failing ACP dialects (e.g. `cursor`, `gemini`, `opencode`, `*-acp`, etc.) remain strictly locked.
 */
export const ENABLED_ACP_BOT_EXECUTORS = ['antigravity'] as const
export type EnabledAcpBotExecutor = (typeof ENABLED_ACP_BOT_EXECUTORS)[number]

export function isEnabledAcpBotExecutor(engine: string | null | undefined): engine is EnabledAcpBotExecutor {
  return typeof engine === 'string' && (ENABLED_ACP_BOT_EXECUTORS as readonly string[]).includes(engine)
}

/**
 * Batch 3 External Bot (`external-mcp`, Routine Webhook + Remote MCP) role allowlist:
 * ONLY self-built custom Bots (`custom` / `external`), Chief (`chief`), and Project Managers (`project`)
 * are enabled in the initial batch. Monitor (`monitor`) and Reporter/Digest (`reporter`) remain locked
 * until multi-concurrency stateless isolation and terminal tool execution rate are empirically verified.
 */
export const EXTERNAL_BOT_ALLOWED_ROLES = ['chief', 'project', 'custom', 'external'] as const
export type ExternalBotAllowedRole = (typeof EXTERNAL_BOT_ALLOWED_ROLES)[number]
export const EXTERNAL_BOT_LOCKED_ROLES = ['monitor', 'reporter'] as const
export type ExternalBotLockedRole = (typeof EXTERNAL_BOT_LOCKED_ROLES)[number]

export function isExternalBotRoleAllowed(kind: BotKind): kind is ExternalBotAllowedRole {
  return (EXTERNAL_BOT_ALLOWED_ROLES as readonly string[]).includes(kind)
}

/** External Bot wakeup/callback connector provider presets. */
export const ExternalBotProviderSchema = z.enum(['routine_webhook', 'grok_bot', 'generic_mcp'])
export type ExternalBotProvider = z.infer<typeof ExternalBotProviderSchema>

export const ExternalTriggerPayloadModeSchema = z.enum(['anywhere_wake_v1', 'minimal_prompt', 'custom_json'])
export type ExternalTriggerPayloadMode = z.infer<typeof ExternalTriggerPayloadModeSchema>

/** Readable live wakeup state for an External Bot connector (zero silent failures). */
export const ExternalWakeStateSchema = z.enum([
  'idle',
  'waking',
  'accepted_awaiting_callback',
  'claimed_running',
  'completed',
  'wake_timeout',
  'rate_limited',
  'wake_failed',
  'callback_timeout',
  'execution_interrupted',
  'revoked',
])
export type ExternalWakeState = z.infer<typeof ExternalWakeStateSchema>

/** Durable status of one External Bot wakeup/execution job (`bot_external_jobs`). */
export const ExternalBotJobStatusSchema = z.enum([
  'queued',
  'waking',
  'accepted_awaiting_callback',
  'claimed_running',
  'completed',
  'wake_timeout',
  'rate_limited',
  'wake_failed',
  'callback_timeout',
  'execution_interrupted',
  'cancelled',
])
export type ExternalBotJobStatus = z.infer<typeof ExternalBotJobStatusSchema>

/** Masked Routine Webhook outbound authentication summary (NEVER carries plaintext secret). */
export const ExternalTriggerAuthSummarySchema = looseObject({
  configured: z.boolean(),
  scheme: z.enum(['none', 'bearer', 'header']),
  headerName: z.string().max(120).nullable().optional(),
  keyHint: z.string().max(40).nullable().optional(),
  updatedAt: EpochMs.nullable().optional(),
})
export type ExternalTriggerAuthSummary = z.infer<typeof ExternalTriggerAuthSummarySchema>

/** Public masked External Bot connector record (Routine Webhook wakeup + Remote MCP callback). */
export const ExternalBotConnectorViewSchema = looseObject({
  botId: Id,
  provider: ExternalBotProviderSchema,
  triggerUrl: z.string().min(1).max(2_000),
  triggerMethod: z.literal('POST'),
  triggerPayloadMode: ExternalTriggerPayloadModeSchema,
  triggerAuth: ExternalTriggerAuthSummarySchema,
  mcpCallbackUrl: z.string().max(2_000).nullable().optional(),
  mcpEndpoints: looseObject({
    externalMcpUrl: z.string().min(1).max(2_000),
    hubMcpUrl: z.string().min(1).max(2_000),
    memoryMcpUrl: z.string().min(1).max(2_000),
  }),
  mcpToken: looseObject({
    active: z.boolean(),
    tokenId: Id.nullable().optional(),
    prefix: z.string().max(32).nullable().optional(),
    issuedAt: EpochMs.nullable().optional(),
    revokedAt: EpochMs.nullable().optional(),
  }),
  wakeTimeoutMs: z.number().int().min(1_000).max(60_000),
  callbackTimeoutMs: z.number().int().min(2_000).max(600_000),
  executionTimeoutMs: z.number().int().min(3_000).max(1_800_000),
  maxRetries: z.number().int().min(0).max(10),
  baseBackoffMs: z.number().int().min(200).max(60_000),
  rateLimitCooldownUntil: EpochMs.nullable().optional(),
  consecutiveFailures: z.number().int().min(0),
  lastWakeState: ExternalWakeStateSchema,
  lastWakeError: z.string().max(2_000).nullable().optional(),
  lastWakeAt: EpochMs.nullable().optional(),
  lastCallbackAt: EpochMs.nullable().optional(),
  lastCompletedAt: EpochMs.nullable().optional(),
  verifiedAt: EpochMs.nullable().optional(),
  createdAt: EpochMs,
  updatedAt: EpochMs,
})
export type ExternalBotConnectorView = z.infer<typeof ExternalBotConnectorViewSchema>

/** Durable External Bot wakeup/callback job view (`bot_external_jobs`). */
export const ExternalBotJobViewSchema = looseObject({
  id: Id,
  botId: Id,
  sessionId: Id.nullable().optional(),
  wakeId: z.number().int().nullable().optional(),
  clientMessageId: z.string().max(200).nullable().optional(),
  sourceKind: z.enum(['user_message', 'wake', 'manual_wake']),
  promptPreview: z.string().max(400),
  status: ExternalBotJobStatusSchema,
  attempts: z.number().int().min(0),
  maxAttempts: z.number().int().min(1),
  nextRetryAt: EpochMs.nullable().optional(),
  lastHttpStatus: z.number().int().nullable().optional(),
  lastErrorCode: z.string().max(80).nullable().optional(),
  lastError: z.string().max(2_000).nullable().optional(),
  webhookAcceptedAt: EpochMs.nullable().optional(),
  callbackDeadlineAt: EpochMs.nullable().optional(),
  claimedAt: EpochMs.nullable().optional(),
  heartbeatAt: EpochMs.nullable().optional(),
  executionDeadlineAt: EpochMs.nullable().optional(),
  injectionReceiptId: Id.nullable().optional(),
  resultSummary: z.string().max(2_000).nullable().optional(),
  acceptanceCardId: Id.nullable().optional(),
  createdAt: EpochMs,
  updatedAt: EpochMs,
  finishedAt: EpochMs.nullable().optional(),
})
export type ExternalBotJobView = z.infer<typeof ExternalBotJobViewSchema>

/** External Bot lifecycle tool names exposed on `/api/v1/bots/:agentId/external/mcp`. */
export const EXTERNAL_BOT_LIFECYCLE_TOOLS = [
  'external_task_claim',
  'external_task_heartbeat',
  'external_task_complete',
  'external_task_fail',
] as const
export type ExternalBotLifecycleToolName = (typeof EXTERNAL_BOT_LIFECYCLE_TOOLS)[number]

/** Canonical MCP tool names exposed on the per-Bot Memory & Docs MCP endpoint (`/api/v1/bots/:agentId/mcp`). */
export const BOT_MEMORY_READ_TOOLS = ['memory_read', 'doc_list', 'doc_read'] as const
export const BOT_MEMORY_WRITE_TOOLS = ['memory_write', 'doc_write'] as const
export const BOT_MEMORY_ALL_TOOLS = [...BOT_MEMORY_READ_TOOLS, ...BOT_MEMORY_WRITE_TOOLS] as const
export type BotMemoryToolName = (typeof BOT_MEMORY_ALL_TOOLS)[number]

/** Live runtime health status for a Bot's bound executor (`circuit_open` blocks execution until fallback/repair). */
export const BotRuntimeHealthStatusSchema = z.enum(['healthy', 'circuit_open', 'degraded'])
export type BotRuntimeHealthStatus = z.infer<typeof BotRuntimeHealthStatusSchema>

/** Persisted circuit-breaker state when runtime capability loss or fatal injection drift is detected. */
export const BotCircuitBreakerStateSchema = looseObject({
  open: z.boolean(),
  code: z.string().min(1).max(64),
  causeCode: z.string().min(1).max(64).optional(),
  reason: z.string().max(1_000),
  triggeredAt: EpochMs,
  receiptId: Id.optional(),
  missingTools: z.array(z.string().max(120)).max(200).optional(),
  missingMemoryTools: z.array(z.string().max(120)).max(50).optional(),
  unauthorizedExtraTools: z.array(z.string().max(120)).max(200).optional(),
  missingSections: z.array(z.string().max(64)).max(32).optional(),
  mcpServerErrors: z.array(z.string().max(400)).max(20).optional(),
  fallbackAvailable: z.boolean().default(true),
})
export type BotCircuitBreakerState = z.infer<typeof BotCircuitBreakerStateSchema>

/** Masked per-Bot isolated provider credential summary (NEVER contains plaintext API keys or tokens). */
export const BotExecutorAuthSummarySchema = looseObject({
  configured: z.boolean(),
  engine: z.enum(['claude', 'codex', 'antigravity']).optional(),
  mode: z.enum(['api_key', 'gateway', 'isolated_auth']).optional(),
  baseUrl: z.string().max(500).nullable().optional(),
  keyHint: z.string().max(40).nullable().optional(),
  updatedAt: EpochMs.nullable().optional(),
})
export type BotExecutorAuthSummary = z.infer<typeof BotExecutorAuthSummarySchema>

/** Live MCP server status entry reported by an executor during pre-turn / open verification. */
export const McpServerHealthEntrySchema = looseObject({
  name: z.string().min(1).max(120),
  status: z.string().min(1).max(64),
  error: z.string().max(1_000).optional(),
  toolCount: z.number().int().min(0).optional(),
})
export type McpServerHealthEntry = z.infer<typeof McpServerHealthEntrySchema>

export const BotMemoryScopeSchema = z.enum(['chief_full', 'own_and_shared', 'project_and_shared', 'read_only', 'none'])
export type BotMemoryScope = z.infer<typeof BotMemoryScopeSchema>

export const BotVaultWriteModeSchema = z.enum(['all_non_locked', 'project_scoped', 'journal_and_self', 'self_only', 'none'])
export type BotVaultWriteMode = z.infer<typeof BotVaultWriteModeSchema>

export const BotVaultWriteScopeSchema = looseObject({
  mode: BotVaultWriteModeSchema,
  ownPrefix: z.string().max(200),
  projectDocPath: z.string().max(400).nullable().optional(),
  projectDocDir: z.string().max(400).nullable().optional(),
  projectConfigDocPath: z.string().max(400).nullable().optional(),
  /** Only built-in Chief (and human users) may modify `bots/org.md` (Batch 1 Gate 2b invariant). */
  canEditOrg: z.boolean(),
})
export type BotVaultWriteScope = z.infer<typeof BotVaultWriteScopeSchema>

export const BotPermissionProfileSchema = looseObject({
  role: BotKindSchema,
  allowedTools: z.array(z.string().min(1).max(100)).max(200),
  dynamicTools: z.array(z.string().min(1).max(100)).max(50).optional(),
  vaultWriteScope: BotVaultWriteScopeSchema,
  canEditOrg: z.boolean(),
  canAccessMcpRelay: z.boolean(),
  readOnly: z.boolean(),
})
export type BotPermissionProfile = z.infer<typeof BotPermissionProfileSchema>

/** Canonical capability axes checked for server-mode vs local-mode parity. */
export const BotCapabilityKeySchema = z.enum([
  'session_inspect',
  'memory_read_write',
  'task_dispatch',
  'inbox_cards',
  'wake_delivery',
  'pre_turn_injection',
  'tool_surface_enforcement',
  'no_reply_suppression',
])
export type BotCapabilityKey = z.infer<typeof BotCapabilityKeySchema>

export const CapabilityLevelSchema = z.enum(['native', 'prompt_compensated', 'degraded', 'unsupported'])
export type CapabilityLevel = z.infer<typeof CapabilityLevelSchema>

export const CapabilityParityStatusSchema = z.enum(['full', 'degraded', 'rejected', 'unverified'])
export type CapabilityParityStatus = z.infer<typeof CapabilityParityStatusSchema>

/** Structured native tool capability booleans & dynamically probed native tools for an executor. */
export const ExecutorNativeCapabilitiesSchema = looseObject({
  /** Native filesystem read/write/search tools provided directly by the executor (e.g. Read/Write/Edit, read_file/write_file, apply_patch). */
  nativeFs: z.boolean().optional(),
  /** Native shell/terminal execution tools provided directly by the executor (e.g. Bash, run_command, shell). */
  nativeExec: z.boolean().optional(),
  /** Native web search/fetch tools provided directly by the executor (e.g. WebSearch/WebFetch, search_web, web_search). */
  nativeWeb: z.boolean().optional(),
  /** Native browser automation tools provided directly by the executor (e.g. DSH browser plugin, browser subagent). */
  nativeBrowser: z.boolean().optional(),
  /** Native timer / cron / recurring scheduling tools provided directly by the executor (e.g. Antigravity `schedule`). */
  nativeSchedule: z.boolean().optional(),
  /** Native user reminder tool provided directly by the executor. */
  nativeReminder: z.boolean().optional(),
  /** Native periodic watcher / monitor tool provided directly by the executor. */
  nativeMonitor: z.boolean().optional(),
  /** Dynamically probed native tool names reported by the runtime/CLI/ACP/external executor (excludes `mcp__*` / `mcp_*`). */
  probedNativeTools: z.array(z.string().min(1).max(120)).max(256).optional(),
})
export type ExecutorNativeCapabilities = z.infer<typeof ExecutorNativeCapabilitiesSchema>

/**
 * Truthful capability declaration of an executor. Never guessed optimistically:
 * an executor that cannot call `/api/v1/mcp` or receive pre-turn injections MUST declare so
 * and will be explicitly rejected or marked degraded rather than silently failing at runtime.
 */
export const ExecutorCapabilityDeclarationSchema = looseObject({
  /** Can connect to Core Streamable HTTP `/api/v1/mcp` with the Bot's own revocable bearer token. */
  mcpClient: z.boolean(),
  /** Can call Core server-side Bot Docs & Memory API (`/api/v1/bots/:id/docs/*`, `/api/v1/bots/:id/memory`) without local disk. */
  serverDocsApi: z.boolean().default(true),
  /** Has a synchronized local Vault filesystem mirror (`AA_VAULT` or `VaultReplica`). */
  localVaultMirror: z.boolean().default(false),
  /** How pre-turn incremental context (time, board, memory, conventions) is injected. */
  preTurnHook: z.enum(['native_hook', 'prompt_envelope', 'none']).default('prompt_envelope'),
  /** How wakes arrive (`unified_queue` via Hub->DeviceNode SessionQueue, `routine_webhook` via HTTP Routine Webhook + Remote MCP callback, `wake_poll` via `/api/v1/chief/wakes/next`, or `none`). */
  wakeTransport: z.enum(['unified_queue', 'routine_webhook', 'wake_poll', 'none']).default('unified_queue'),
  /** For `external-mcp`: true when a valid Routine Webhook trigger URL is configured on Core. */
  webhookConfigured: z.boolean().optional(),
  /** For `external-mcp`: true when the platform/relay Remote MCP callback URL is reachable by the external executor. */
  callbackReachable: z.boolean().optional(),
  /** For `external-mcp`: true after at least one live Remote MCP callback handshake succeeded. */
  callbackVerified: z.boolean().optional(),
  /** How `[NO_REPLY]` silent completion is handled. */
  noReplySuppression: z.enum(['native', 'hub_filter', 'prompt_only', 'none']).default('hub_filter'),
  /** How interactive questions to the user are surfaced. */
  interactiveAsk: z.enum(['native', 'inbox_card', 'none']).default('inbox_card'),
  /** True when execution continues while the user's laptop/client is offline, closed, or exited. */
  offlineCapable: z.boolean().default(false),
  /** Concrete engine identity (`dsh` | `claude` | `codex` | `antigravity` | `external` | `other`). */
  executorEngine: BotExecutorEngineSchema.optional(),
  /** True when executor can mount the per-Bot Memory & Docs MCP server (`/api/v1/bots/:id/mcp`). */
  memoryMcpClient: z.boolean().optional(),
  /** True when executor runs in a per-Bot isolated config/history/credential sandbox without inheriting personal configs. */
  isolatedRuntime: z.boolean().optional(),
  /** False when the executor reports `needs_login` or `unavailable` (missing/expired credentials). */
  authReady: z.boolean().optional(),
  /** True when the target device is a virtual SSH Relay device hosted inside a remote desktop client. */
  sshRelayTransport: z.boolean().optional(),
  /** Optional explicit list of Hub MCP tool names this executor verified it can invoke. */
  verifiedTools: z.array(z.string().min(1).max(100)).max(200).optional(),
  /** Optional explicit list of per-Bot Memory & Docs MCP tool names this executor verified it can invoke. */
  verifiedMemoryTools: z.array(z.string().min(1).max(100)).max(50).optional(),
  /** Native filesystem read/write/search tools provided directly by the executor. */
  nativeFs: z.boolean().optional(),
  /** Native shell/terminal execution tools provided directly by the executor. */
  nativeExec: z.boolean().optional(),
  /** Native web search/fetch tools provided directly by the executor. */
  nativeWeb: z.boolean().optional(),
  /** Native browser automation tools provided directly by the executor. */
  nativeBrowser: z.boolean().optional(),
  /** Native timer / cron / recurring scheduling tools provided directly by the executor. */
  nativeSchedule: z.boolean().optional(),
  /** Native user reminder tool provided directly by the executor. */
  nativeReminder: z.boolean().optional(),
  /** Native periodic watcher / monitor tool provided directly by the executor. */
  nativeMonitor: z.boolean().optional(),
  /** Dynamically probed native tool names reported by the runtime/CLI/ACP/external executor. */
  probedNativeTools: z.array(z.string().min(1).max(120)).max(256).optional(),
  /** Explicit user/operator overrides for `native*` flags (distinguished from auto-computed engine baselines so live probing is never shadowed). */
  explicitNativeOverrides: looseObject({
    nativeFs: z.boolean().optional(),
    nativeExec: z.boolean().optional(),
    nativeWeb: z.boolean().optional(),
    nativeBrowser: z.boolean().optional(),
    nativeSchedule: z.boolean().optional(),
    nativeReminder: z.boolean().optional(),
    nativeMonitor: z.boolean().optional(),
  }).optional(),
  /** Marker set on persisted auto-resolved capability snapshots so non-overridden baseline `false` flags never shadow later live probing. */
  nativeBaselineSnapshot: z.boolean().optional(),
})
export type ExecutorCapabilityDeclaration = z.infer<typeof ExecutorCapabilityDeclarationSchema>

export const CapabilityParityItemSchema = looseObject({
  capability: BotCapabilityKeySchema,
  level: CapabilityLevelSchema,
  available: z.boolean(),
  required: z.boolean(),
  via: z.string().max(200),
  reason: z.string().max(500).optional(),
  promptCompensated: z.boolean().optional(),
})
export type CapabilityParityItem = z.infer<typeof CapabilityParityItemSchema>

export const CapabilityParityReportSchema = looseObject({
  status: z.enum(['full', 'degraded', 'rejected']),
  botKind: BotKindSchema,
  executionMode: BotExecutionModeSchema,
  executorKind: BotExecutorKindSchema,
  executorEngine: BotExecutorEngineSchema.optional(),
  requiredMet: z.boolean(),
  offlineCapable: z.boolean(),
  availabilityNote: z.string().max(500).optional(),
  items: z.array(CapabilityParityItemSchema).max(32),
  rejectedReasons: z.array(z.string().max(500)).max(32),
  degradedReasons: z.array(z.string().max(500)).max(32),
  promptCompensatedBehaviors: z.array(z.string().max(200)).max(32),
  evaluatedAt: EpochMs,
})
export type CapabilityParityReport = z.infer<typeof CapabilityParityReportSchema>

/** Canonical Bot record stored in Core PostgreSQL (`bots` table — Single Source of Truth). */
export const BotRegistryRecordSchema = looseObject({
  id: Id,
  kind: BotKindSchema,
  name: z.string().min(1).max(120),
  role: z.string().max(300).nullable().optional(),
  instructions: LongText.nullable().optional(),
  color: z.string().max(40).nullable().optional(),
  status: BotStatusSchema,
  permissionProfile: BotPermissionProfileSchema,
  memoryPath: z.string().min(1).max(200),
  profilePath: z.string().max(200).nullable(),
  memoryScope: BotMemoryScopeSchema,
  reportsTo: Id.nullable(),
  projectId: Id.nullable().optional(),
  executionMode: BotExecutionModeSchema,
  executorKind: BotExecutorKindSchema,
  executorEngine: BotExecutorEngineSchema.optional(),
  hostDeviceId: Id.nullable().optional(),
  hostAgentId: Id.nullable().optional(),
  primarySessionId: Id.nullable().optional(),
  model: z.string().max(200).nullable().optional(),
  effort: z.string().max(100).nullable().optional(),
  /** Built-in system worker bots (`monitor` / `reporter`): when true, inherit Chief's active executor & model/effort unless overridden. */
  followChiefConfig: z.boolean().optional(),
  /** True when the effective executor & model/effort returned on this record are currently resolved from Chief. */
  inheritedFromChief: z.boolean().optional(),
  permissionMode: BotPermissionModeSchema.optional(),
  /** Engine-native permission mode id (e.g. Antigravity 'turbo'/'auto'/'accept-edits'/'default'/'plan', Claude 'bypassPermissions'/'acceptEdits'/'default'/'plan', Codex/DSH 'danger-full-access'/'workspace-write'/'read-only'). */
  permissionModeId: z.string().min(1).max(80).nullable().optional(),
  /** Role behavioral stance (`delegate_only` default for chief/project, `hands_on` for custom, `readonly_mcp` for monitor, `vault_mcp_only` for reporter). */
  executionStance: BotExecutionStanceSchema.optional(),
  declaredCapabilities: ExecutorCapabilityDeclarationSchema.partial().optional(),
  capabilityStatus: CapabilityParityStatusSchema,
  capabilityReport: CapabilityParityReportSchema.nullable().optional(),
  runtimeHealth: BotRuntimeHealthStatusSchema.optional(),
  circuitBreaker: BotCircuitBreakerStateSchema.nullable().optional(),
  executorAuth: BotExecutorAuthSummarySchema.nullable().optional(),
  externalConnector: ExternalBotConnectorViewSchema.nullable().optional(),
  legacyMirrorSource: z.string().max(80).nullable().optional(),
  legacyMirrorAt: EpochMs.nullable().optional(),
  version: z.number().int().min(1),
  createdAt: EpochMs,
  updatedAt: EpochMs,
  deletedAt: EpochMs.nullable().optional(),
})
export type BotRegistryRecord = z.infer<typeof BotRegistryRecordSchema>

// ── Unified Pre-Turn Capability Injection Layer ─────────────────────────────────────────────────────────────

export const InjectionSectionKindSchema = z.enum([
  'time',
  'steward_anchor',
  'board',
  'project_board',
  'vault_overview',
  'memory',
  'conventions',
  'org_delta',
  'handoff',
])
export type InjectionSectionKind = z.infer<typeof InjectionSectionKindSchema>

export const InjectionContextDeltaSchema = looseObject({
  kind: InjectionSectionKindSchema,
  sourceKind: z.string().min(1).max(80),
  text: z.string().max(40_000),
  hash: z.string().min(8).max(128),
  changed: z.boolean(),
  promptCompensated: z.boolean().default(false),
})
export type InjectionContextDelta = z.infer<typeof InjectionContextDeltaSchema>

export const ExternalMcpSurfaceItemSchema = looseObject({
  serverId: Id,
  slug: z.string().min(1).max(100),
  name: z.string().min(1).max(200),
  relayPath: z.string().min(1).max(400),
  allowedTools: z.array(z.string().min(1).max(120)).max(200).nullable().optional(),
})
export type ExternalMcpSurfaceItem = z.infer<typeof ExternalMcpSurfaceItemSchema>

export const InjectionToolSurfaceSchema = looseObject({
  hash: z.string().min(8).max(128),
  mcpEndpoint: z.string().min(1).max(400),
  memoryMcpEndpoint: z.string().min(1).max(400).optional(),
  memoryEndpoint: z.string().min(1).max(400),
  docsEndpoint: z.string().min(1).max(400),
  allowedTools: z.array(z.string().min(1).max(100)).max(200),
  expectedMemoryTools: z.array(z.string().min(1).max(100)).max(50).optional(),
  externalMcpServers: z.array(ExternalMcpSurfaceItemSchema).max(100),
  docWriteScope: BotVaultWriteScopeSchema,
  serverDocApiAvailable: z.boolean(),
  /** Resolved native tool capabilities of the executor driving adaptive platform tool injection. */
  nativeCapabilities: ExecutorNativeCapabilitiesSchema.optional(),
  /** Overlapping platform tools adaptively omitted because the executor natively provides them. */
  omittedAdaptiveTools: z.array(z.string().min(1).max(100)).max(50).optional(),
})
export type InjectionToolSurface = z.infer<typeof InjectionToolSurfaceSchema>

export const PreTurnInjectionRequestSchema = looseObject({
  sessionId: Id.optional(),
  turn: z.number().int().min(0).max(1_000_000).optional(),
  executorKind: BotExecutorKindSchema.optional(),
  executionMode: BotExecutionModeSchema.optional(),
  declaredCapabilities: ExecutorCapabilityDeclarationSchema.partial().optional(),
  allowDegraded: z.boolean().optional(),
  strictParity: z.boolean().optional(),
  clientState: looseObject({
    contractHash: z.string().max(128).optional(),
    sectionHashes: z.record(z.string().max(64), z.string().max(128)).optional(),
    reset: z.boolean().optional(),
    /** Count of consecutive native non-MCP execution/research tools observed on a `delegate_only` Bot. */
    nativeToolDriftCount: z.number().int().min(0).max(1_000).optional(),
    /** Recent non-MCP native tool names observed on a `delegate_only` Bot (drives automatic corrective nudge). */
    recentNativeTools: z.array(z.string().min(1).max(120)).max(32).optional(),
  }).optional(),
})
export type PreTurnInjectionRequest = z.infer<typeof PreTurnInjectionRequestSchema>

export const PreTurnInjectionBundleSchema = looseObject({
  receiptId: Id,
  botId: Id,
  botKind: BotKindSchema,
  sessionId: Id.nullable().optional(),
  turn: z.number().int().min(0),
  executionMode: BotExecutionModeSchema,
  executorKind: BotExecutorKindSchema,
  issuedAt: EpochMs,
  bundleHash: z.string().min(8).max(128),
  contract: looseObject({
    version: z.string().min(1).max(64),
    hash: z.string().min(8).max(128),
    text: z.string().max(40_000),
    changed: z.boolean(),
  }),
  contextDeltas: z.array(InjectionContextDeltaSchema).max(16),
  skippedSections: z.array(z.string().max(64)).max(16),
  toolSurface: InjectionToolSurfaceSchema,
  capabilityParity: CapabilityParityReportSchema,
  conventions: looseObject({
    noReplyToken: z.literal('[NO_REPLY]'),
    silentAbsorb: z.boolean(),
    cardRulesRequired: z.boolean(),
    memoryPath: z.string().min(1).max(200),
    orgDocReadOnly: z.boolean(),
  }),
})
export type PreTurnInjectionBundle = z.infer<typeof PreTurnInjectionBundleSchema>

export const InjectionAckSchema = looseObject({
  receiptId: Id,
  sessionId: Id.optional(),
  appliedBundleHash: z.string().min(1).max(128),
  appliedContractHash: z.string().min(1).max(128),
  appliedSections: z.array(z.string().max(64)).max(32),
  mountedTools: z.array(z.string().max(120)).max(300),
  mountedMemoryTools: z.array(z.string().max(120)).max(50).optional(),
  /** Dynamically probed non-MCP native executor tools observed during live runtime introspection. */
  probedNativeTools: z.array(z.string().min(1).max(120)).max(256).optional(),
  mcpServerStatuses: z.array(McpServerHealthEntrySchema).max(32).optional(),
  isolated: z.boolean().optional(),
  liveVerified: z.boolean().optional(),
  executorKind: BotExecutorKindSchema.optional(),
  executionMode: BotExecutionModeSchema.optional(),
  notes: z.string().max(1_000).optional(),
})
export type InjectionAck = z.infer<typeof InjectionAckSchema>

export const InjectionDriftReportSchema = looseObject({
  ok: z.literal(true),
  receiptId: Id,
  botId: Id,
  driftDetected: z.boolean(),
  contractDrift: z.boolean(),
  bundleDrift: z.boolean(),
  missingSections: z.array(z.string().max(64)).max(32),
  missingTools: z.array(z.string().max(120)).max(200),
  missingMemoryTools: z.array(z.string().max(120)).max(50).optional(),
  unauthorizedExtraTools: z.array(z.string().max(120)).max(200),
  mcpServerErrors: z.array(z.string().max(400)).max(20).optional(),
  circuitTripped: z.boolean().optional(),
  circuitBreaker: BotCircuitBreakerStateSchema.nullable().optional(),
  summary: z.string().max(1_000),
  ackedAt: EpochMs,
})
export type InjectionDriftReport = z.infer<typeof InjectionDriftReportSchema>

// ── Lossless Mode Switching Protocol ────────────────────────────────────────────────────────────────────────

export const BotSwitchHandoffModeSchema = z.enum(['graceful', 'platform_snapshot', 'skipped'])
export type BotSwitchHandoffMode = z.infer<typeof BotSwitchHandoffModeSchema>

export const BotSwitchHandoffSummarySchema = looseObject({
  mode: BotSwitchHandoffModeSchema,
  docPath: z.string().max(400).nullable().optional(),
  outgoingSummaryCaptured: z.boolean().optional(),
  wakeEnqueued: z.boolean().optional(),
  wakeId: z.number().int().nullable().optional(),
})
export type BotSwitchHandoffSummary = z.infer<typeof BotSwitchHandoffSummarySchema>

export const BotSwitchModeRequestSchema = looseObject({
  executionMode: BotExecutionModeSchema.optional(),
  executorKind: BotExecutorKindSchema.optional(),
  /** Built-in system worker bots (`monitor` / `reporter`): set true to reset executor & model/effort back to dynamically following Chief. */
  followChiefConfig: z.boolean().optional(),
  targetDeviceId: Id.nullable().optional(),
  targetAgentId: Id.nullable().optional(),
  declaredCapabilities: ExecutorCapabilityDeclarationSchema.partial().optional(),
  allowDegraded: z.boolean().optional(),
  force: z.boolean().optional(),
  reason: z.string().max(500).optional(),
  /** When true, request a bounded hidden handover summary from the outgoing online executor before rebinding. */
  gracefulHandoff: z.boolean().optional(),
  /** Timeout (ms) for the optional outgoing graceful handover turn before falling back to platform snapshot. */
  handoffTimeoutMs: z.number().int().min(1_000).max(45_000).optional(),
  /** When true, enqueue an idempotent `executor_handoff` wake so the incoming executor reads the handoff doc & memory. */
  notifyNewExecutor: z.boolean().optional(),
  /** Optional target Bot execution permission tier applied atomically with the executor switch. */
  permissionMode: BotPermissionModeSchema.optional(),
  /** Optional target engine-native permission mode id applied atomically with the executor switch. */
  permissionModeId: z.string().min(1).max(80).nullable().optional(),
  /** Optional target Bot behavioral stance (`delegate_only` | `hands_on` | `readonly_mcp` | `vault_mcp_only`). */
  executionStance: BotExecutionStanceSchema.optional(),
}).refine(
  (v) => v.followChiefConfig === true || v.executionMode !== undefined,
  { message: 'executionMode is required unless followChiefConfig is true' },
)
export type BotSwitchModeRequest = z.infer<typeof BotSwitchModeRequestSchema>

export const BotSwitchModeResultSchema = looseObject({
  bot: BotRegistryRecordSchema,
  switchId: Id,
  sessionRebound: z.boolean(),
  sessionId: Id.nullable().optional(),
  preserved: looseObject({
    lastSeq: z.number().int().min(0),
    turnCount: z.number().int().min(0),
    queueCount: z.number().int().min(0),
    openAcceptancesCount: z.number().int().min(0),
    pendingWakesCount: z.number().int().min(0),
    memoryPath: z.string().min(1).max(200),
  }),
  queueReplayed: z.number().int().min(0),
  queuePendingOffline: z.number().int().min(0),
  capabilityParity: CapabilityParityReportSchema,
  handoff: BotSwitchHandoffSummarySchema.optional(),
})
export type BotSwitchModeResult = z.infer<typeof BotSwitchModeResultSchema>
