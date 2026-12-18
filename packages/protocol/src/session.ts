/** Session metadata (platform/docs/sessions.md §2 + web `Session`). Own work. */
import { z } from 'zod'
import { looseObject, Id, EpochMs, Seq } from './common.ts'
import { SlashCommandDeclSchema, AgentModeDeclSchema } from './commands.ts'
import { ProjectPinSchema } from './project.ts'
import { WorkingModeSchema, BackgroundTaskSummarySchema } from './background-tasks.ts'

/** Closed state machine (version.ts rule 4): unknown values are rejected. */
export const SessionStateSchema = z.enum(['running', 'waiting_user', 'idle', 'queued', 'archived'])
export type SessionState = z.infer<typeof SessionStateSchema>
export const StartedBySchema = z.enum(['you', 'chief', 'device'])
export const SessionPrivacySchema = z.enum(['normal', 'private', 'sensitive'])
/** `ask-fork` sessions are hub-internal fork sessions for `agent_ask` and are hidden from user lists. */
export const SessionKindSchema = z.enum(['normal', 'ask-fork'])

export const SessionMetaSchema = looseObject({
  id: Id,
  agentId: Id,
  deviceId: Id.nullable().optional(),
  title: z.string().max(500),
  cwd: z.string().max(4_096).optional(),
  /** Resolved main repository root when `cwd` is a linked git worktree, so worktree sessions stay attributed to the project. */
  gitCommonDir: z.string().max(4_096).optional(),
  /** No named project selected; runtime still uses the device default directory. */
  noProject: z.boolean().optional(),
  /** The engine's own session id, used to resume. */
  engineRef: z.string().max(500).optional(),
  state: SessionStateSchema,
  startedBy: StartedBySchema,
  /** Holds the write lease for `cwd`. */
  writes: z.boolean(),
  permissionMode: z.enum(['read','write','full']).optional(),
  taskId: Id.optional(),
  /** Model / reasoning effort the session runs with (from the device catalogue; absent = engine default). */
  model: z.string().max(200).optional(),
  effort: z.string().max(100).optional(),
  /** Who chose the title: `default` = placeholder, `auto` = first user message, `engine` = the CLI's own name, `user` = renamed by hand. */
  titleSource: z.enum(['default', 'auto', 'user', 'engine']).optional(),
  /** Open approvals/questions this session is waiting on (for lists and the inbox badge). */
  pendingCount: z.number().int().min(0).optional(),
  /** Messages waiting for the current turn to finish. */
  queued: z.number().int().min(0).optional(),
  privacy: SessionPrivacySchema.optional(),
  kind: SessionKindSchema.optional(),
  parentSessionId: Id.optional(),
  /**
   * An EXTRA, non-permanent conversation of a single-session Bot (the monitor worker round): `true` = a worker
   * session opened in its own engine context. It is never the Bot's permanent conversation, is hidden from ordinary
   * session lists, and is the one single-session exception that may be archived.
   */
  worker: z.boolean().optional(),
  createdAt: EpochMs.optional(),
  /** Last activity (epoch ms); drives ordering. */
  lastAt: EpochMs.optional(),
  /** Cross-device read watermark (epoch ms); synced across desktop & mobile clients. */
  lastReadAt: EpochMs.optional(),
  /** Timestamp (epoch ms) of the latest user-facing reply/completion eligible to trigger an unread dot (0 = none yet). */
  lastUnreadAt: EpochMs.optional(),
  /** Highest durable event seq stored for this session. */
  lastSeq: Seq.optional(),
  /** Number of completed turns. */
  turnCount: z.number().int().min(0).optional(),
  /** Reason of the most recently finished turn (the session list renders `cancelled`/`error` as an interrupted marker). */
  lastTurnReason: z.enum(['done', 'cancelled', 'error', 'overflow']).optional(),
  /** Short collapsed preview of the latest visible message (populated only when privacy === 'normal'). */
  lastPreview: z.string().max(300).optional(),
  /** Whether plan mode is currently active on this session. */
  planMode: z.boolean().optional(),
  /** Current engine/agent mode id (e.g. 'plan', 'code', 'architect'). */
  modeId: z.string().min(1).max(120).optional(),
  /** Available modes declared by the runtime for this session. */
  availableModes: z.array(AgentModeDeclSchema).max(64).optional(),
  /** Discovered slash commands/skills available in this session. */
  commands: z.array(SlashCommandDeclSchema).max(500).optional(),
  /** Project ownership (`null` = unattributed / other sessions). */
  projectId: Id.nullable().optional(),
  /** How `projectId` is maintained (`auto` | `manual` | `detached`). */
  projectPin: ProjectPinSchema.optional(),
  /** Sub-mode while live background tasks keep a session active (`monitoring` = non-agent background tasks / monitors). */
  workingMode: WorkingModeSchema.optional(),
  /** Active background tasks (monitors, shells, subagents, workflows) currently tracked for this session. */
  backgroundTasks: z.array(BackgroundTaskSummarySchema).max(64).optional(),
  /** Owning server-registered Bot id when this session belongs to a Bot (survives device/executor rebinding). */
  botId: Id.nullable().optional(),
  /** Active execution placement (`server` default | `local`) for Bot sessions. */
  executionMode: z.enum(['server', 'local']).optional(),
  /** Bound executor runtime kind (`dsh-builtin` | `local-cli` | `acp` | `external-mcp` | `custom`). */
  executorKind: z.enum(['dsh-builtin', 'local-cli', 'acp', 'external-mcp', 'custom']).optional(),
  /** Timestamp of the most recent lossless execution-mode / executor rebind. */
  reboundAt: EpochMs.nullable().optional(),
  /** Last time a human directly sent a message in this session (epoch ms). */
  lastHumanTurnAt: EpochMs.nullable().optional(),
  /** Active human soft-lease expiry (epoch ms); blocks autonomous Bot write dispatches while > now. */
  humanLeaseUntil: EpochMs.nullable().optional(),
  /** Human presence mode: 'observer' (viewing only, no lease) or 'active' (typing/sent/taken over). */
  humanPresenceMode: z.enum(['observer', 'active']).nullable().optional(),
  /** Last time the user manually stopped/archived this session (epoch ms; enforces human-stop hard halt). */
  lastHumanStoppedAt: EpochMs.nullable().optional(),
})
export type SessionMeta = z.infer<typeof SessionMetaSchema>
