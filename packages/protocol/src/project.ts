/** Project Mechanism DTOs, schemas & Project Bot tool contract (v2.1). Own work. */
import { z } from 'zod'
import { EpochMs, Id, looseObject } from './common.ts'
import { AskModeSchema } from './node-hello.ts'

export const ProjectStatusSchema = z.enum(['active', 'paused', 'archived'])
export type ProjectStatus = z.infer<typeof ProjectStatusSchema>

export const ProjectPermissionSchema = z.enum(['read', 'write', 'full'])
export type ProjectPermission = z.infer<typeof ProjectPermissionSchema>

export const ProjectAutonomyModeSchema = z.enum(['ask_all', 'auto_low_risk', 'auto_all'])
export type ProjectAutonomyMode = z.infer<typeof ProjectAutonomyModeSchema>

export const ProjectCodeWritePolicySchema = z.enum(['vault_only', 'repo_markdown', 'project_code'])
export type ProjectCodeWritePolicy = z.infer<typeof ProjectCodeWritePolicySchema>
export const DEFAULT_PROJECT_CODE_WRITE_POLICY: ProjectCodeWritePolicy = 'project_code'

export const ProjectPinSchema = z.enum(['auto', 'manual', 'detached'])
export type ProjectPin = z.infer<typeof ProjectPinSchema>

export const ProjectDocModeSchema = z.enum(['existing', 'create_template', 'none'])
export type ProjectDocMode = z.infer<typeof ProjectDocModeSchema>

/** Exact 21 canonical MCP tool names granted to a Managed Project's Project Bot (hard-bound to projectId & deviceId). */
export const PROJECT_BOT_TOOLS = [
  'project_board',
  'device_list',
  'device_call',
  'agent_list',
  'session_list',
  'session_outline',
  'session_read',
  'session_grep',
  'agent_ask',
  'agent_send',
  'agent_stop',
  'task_cancel',
  'proposal_create',
  'review_request',
  'inbox_request',
  'todo_add',
  'reminder',
  'schedule',
  'watcher',
  'project_status_update',
  'project_escalate',
] as const
export type ProjectBotToolName = (typeof PROJECT_BOT_TOOLS)[number]
export const PROJECT_BOT_MCP_TOOLS: readonly string[] = PROJECT_BOT_TOOLS.map((t) => `mcp__anywhere__${t}`)

export const ProjectStatusMetaSchema = looseObject({
  focus: z.string().max(500).optional(),
  blockers: z.array(z.string().max(500)).max(20).optional(),
  nextSteps: z.array(z.string().max(500)).max(20).optional(),
  updatedBy: z.string().max(200).optional(),
  updatedAt: EpochMs.optional(),
})
export type ProjectStatusMeta = z.infer<typeof ProjectStatusMetaSchema>

export const ProjectStatsSchema = looseObject({
  totalSessions: z.number().int().min(0),
  runningSessions: z.number().int().min(0),
  waitingSessions: z.number().int().min(0),
  pendingApprovals: z.number().int().min(0),
})
export type ProjectStats = z.infer<typeof ProjectStatsSchema>

export const ProjectSchema = looseObject({
  id: Id,
  name: z.string().min(1).max(200),
  slug: z.string().min(1).max(160),
  description: z.string().max(2_000),
  status: ProjectStatusSchema,
  deviceId: Id,
  rootPath: z.string().min(1).max(4_096),
  /** Previous root paths preserved when the project moves/migrates, keeping historical sessions linked. */
  legacyRootPaths: z.array(z.string().min(1).max(4_096)).max(32).optional(),
  docPath: z.string().max(400).nullable(),
  botAgentId: Id.nullable(),
  botDeviceId: Id.nullable(),
  botSessionId: Id.nullable(),
  defaultAgentId: Id.nullable(),
  defaultPermission: ProjectPermissionSchema,
  defaultModeId: z.string().max(120).nullable().optional(),
  defaultModel: z.string().max(200).nullable(),
  defaultEffort: z.string().max(100).nullable(),
  routingHint: z.string().max(2_000),
  autonomyMode: ProjectAutonomyModeSchema,
  codeWritePolicy: ProjectCodeWritePolicySchema.optional(),
  statusSummary: z.string().max(2_000),
  statusMeta: ProjectStatusMetaSchema,
  createdAt: EpochMs,
  updatedAt: EpochMs,
  archivedAt: EpochMs.nullable(),
})
export type Project = z.infer<typeof ProjectSchema>

export const ProjectViewSchema = ProjectSchema.extend({
  deviceName: z.string().max(200).optional(),
  deviceOnline: z.boolean().optional(),
  hasBot: z.boolean(),
  configDocPath: z.string().max(400).nullable().optional(),
  stats: ProjectStatsSchema.optional(),
})
export type ProjectView = z.infer<typeof ProjectViewSchema>

export const CreateProjectInputSchema = looseObject({
  name: z.string().trim().min(1).max(200).optional(),
  slug: z.string().trim().min(1).max(160).optional(),
  description: z.string().max(2_000).optional(),
  deviceId: Id,
  rootPath: z.string().trim().min(1).max(4_096),
  docPath: z.string().trim().min(1).max(400).nullable().optional(),
  docMode: ProjectDocModeSchema.optional(),
  defaultAgentId: Id.nullable().optional(),
  defaultPermission: ProjectPermissionSchema.default('full'),
  defaultModeId: z.string().trim().min(1).max(120).nullable().optional(),
  defaultModel: z.string().max(200).nullable().optional(),
  defaultEffort: z.string().max(100).nullable().optional(),
  routingHint: z.string().max(2_000).optional(),
  autonomyMode: ProjectAutonomyModeSchema.default('auto_low_risk'),
  codeWritePolicy: ProjectCodeWritePolicySchema.optional(),
  enableBot: z.boolean().default(false),
  botName: z.string().trim().min(1).max(120).optional(),
  botColor: z.string().max(40).optional(),
  collectExisting: z.boolean().default(true),
})
export type CreateProjectInput = z.infer<typeof CreateProjectInputSchema>

export const PatchProjectInputSchema = looseObject({
  name: z.string().trim().min(1).max(200).optional(),
  description: z.string().max(2_000).optional(),
  status: ProjectStatusSchema.optional(),
  /**
   * The project's CODE directory on its device (sessions are confined to it). Independent of `docPath`, which binds
   * the Vault document. Patchable so a project created with the wrong directory (e.g. the doc folder) can be repaired.
   */
  rootPath: z.string().trim().min(1).max(4_096).optional(),
  docPath: z.string().trim().min(1).max(400).nullable().optional(),
  defaultAgentId: Id.nullable().optional(),
  defaultPermission: ProjectPermissionSchema.optional(),
  defaultModeId: z.string().trim().min(1).max(120).nullable().optional(),
  defaultModel: z.string().max(200).nullable().optional(),
  defaultEffort: z.string().max(100).nullable().optional(),
  routingHint: z.string().max(2_000).optional(),
  autonomyMode: ProjectAutonomyModeSchema.optional(),
  codeWritePolicy: ProjectCodeWritePolicySchema.optional(),
  statusSummary: z.string().max(2_000).optional(),
  statusMeta: ProjectStatusMetaSchema.optional(),
})
export type PatchProjectInput = z.infer<typeof PatchProjectInputSchema>

export const ProjectBotActionSchema = looseObject({
  enabled: z.boolean(),
  docMode: ProjectDocModeSchema.optional(),
  docPath: z.string().trim().min(1).max(400).nullable().optional(),
  botName: z.string().trim().min(1).max(120).optional(),
  botColor: z.string().max(40).optional(),
  defaultAgentId: Id.nullable().optional(),
  defaultPermission: ProjectPermissionSchema.optional(),
  defaultModeId: z.string().trim().min(1).max(120).nullable().optional(),
  defaultModel: z.string().max(200).nullable().optional(),
  defaultEffort: z.string().max(100).nullable().optional(),
  autonomyMode: ProjectAutonomyModeSchema.optional(),
  codeWritePolicy: ProjectCodeWritePolicySchema.optional(),
  routingHint: z.string().max(2_000).optional(),
})
export type ProjectBotAction = z.infer<typeof ProjectBotActionSchema>

export const CollectProjectSessionsInputSchema = looseObject({
  sessionId: Id.optional(),
  action: z.enum(['attach', 'detach']).optional(),
})
export type CollectProjectSessionsInput = z.infer<typeof CollectProjectSessionsInputSchema>

export const PatchSessionProjectInputSchema = looseObject({
  projectId: Id.nullable(),
  pin: ProjectPinSchema.optional(),
})
export type PatchSessionProjectInput = z.infer<typeof PatchSessionProjectInputSchema>

export const ProvisionProjectBotInputSchema = looseObject({
  agentId: Id,
  projectId: Id,
})
export type ProvisionProjectBotInput = z.infer<typeof ProvisionProjectBotInputSchema>

export const ProvisionProjectBotResultSchema = looseObject({
  agentId: Id,
  projectId: Id,
  token: z.string().min(1),
  tools: z.array(z.string()),
})
export type ProvisionProjectBotResult = z.infer<typeof ProvisionProjectBotResultSchema>

export const ProjectBoardSchema = looseObject({
  project: ProjectViewSchema,
  deviceOnline: z.boolean(),
  effectiveTier: z.enum(['none', 'read', 'act']),
  agents: z.array(looseObject({
    id: Id,
    name: z.string().optional(),
    kind: z.string(),
    state: z.string().optional(),
    steer: z.boolean().optional(),
    /** Inline enum to avoid circular ESM import (`session -> project -> deliver -> events -> session`). */
    deliveryModes: z.array(z.enum(['interrupt', 'queue', 'ask'])).max(3).optional(),
    askModes: z.array(AskModeSchema).max(8).optional(),
    stopAndSend: z.boolean().optional(),
  })),
  sessions: z.array(looseObject({
    id: Id,
    agentId: Id,
    title: z.string(),
    cwd: z.string().nullable(),
    state: z.string(),
    writes: z.boolean(),
    lastAt: EpochMs,
    pendingCount: z.number().int().min(0),
    projectPin: ProjectPinSchema,
    taskId: Id.nullable().optional(),
    startedBy: z.enum(['you', 'chief', 'device']).optional(),
    permissionMode: ProjectPermissionSchema.optional(),
    modeId: z.string().nullable().optional(),
    turnCount: z.number().int().min(0).optional(),
    rollingSummary: z.string().optional(),
    filesTouched: z.array(z.string()).max(10).optional(),
  })),
  waitingApprovals: z.array(looseObject({
    sessionId: Id,
    requestId: z.string(),
    kind: z.string(),
    title: z.string().optional(),
    action: z.string().optional(),
    detail: z.string().optional(),
    askedAt: EpochMs,
  })),
  pendingAcceptances: z.array(looseObject({
    id: Id,
    cardKind: z.enum(['acceptance', 'blocker']),
    turnState: z.enum(['drafting', 'needs_user', 'waiting_agent', 'reworking', 'stale_no_reply']),
    title: z.string(),
    sessionId: Id.nullable().optional(),
    taskId: Id.nullable().optional(),
    todoIds: z.array(z.string()).optional(),
  })).optional(),
  docOverview: looseObject({
    path: z.string().nullable(),
    exists: z.boolean(),
    revision: z.number().int().min(0).optional(),
    summary: z.string().optional(),
    openTodos: z.number().int().min(0).optional(),
    redacted: z.boolean().optional(),
  }),
})
export type ProjectBoard = z.infer<typeof ProjectBoardSchema>
