/**
 * Method catalogue: which request/notification methods exist, their direction, auth need and param/result schemas.
 * Own design. Method set follows sessions.md §5 and super-agent-tools.md §6.3.
 * `core.*` = device → hub, `node.*` = hub → device. A node only executes tools it declared in `NodeHello.tools` and
 * never runs a hub-supplied command line (dev-standards §2).
 */
import { z } from 'zod'
import { looseObject, Id, Seq, EpochMs, Json, JsonObject, LongText } from './common.ts'
import { NodeHelloSchema } from './node-hello.ts'
import { SessionMetaSchema } from './session.ts'
import { WorkingModeSchema } from './background-tasks.ts'
import { SessionEventDraftSchema } from './events.ts'
import {
  SessionQueueStateSchema, DeliverParamsSchema, DeliverResultSchema, WithdrawParamsSchema, WithdrawResultSchema,
  QueueEditParamsSchema, QueueEditResultSchema, QueueSteerParamsSchema, QueueSteerResultSchema,
  InputAttachmentSchema,
} from './deliver.ts'
import { LeaseAcquireParamsSchema, LeaseAcquireResultSchema, LeaseReleaseParamsSchema, LeaseReleaseResultSchema } from './lease.ts'
import { DigestPullParamsSchema, DigestPullResultSchema, DigestPushParamsSchema } from './digest.ts'
import { SubagentListParamsSchema, SubagentListResultSchema, SubagentPromptParamsSchema, SubagentPromptResultSchema } from './subagent.ts'
import {
  FileListParamsSchema, FileListResultSchema,
  FileReadParamsSchema, FileReadResultSchema,
  FileStatParamsSchema, FileStatResultSchema,
  FileReadChunkParamsSchema, FileReadChunkResultSchema,
} from './files.ts'
import { TerminalOpenParamsSchema, TerminalInfoSchema, TerminalInputParamsSchema, TerminalResizeParamsSchema, TerminalReadParamsSchema, TerminalReadResultSchema, TerminalCloseParamsSchema, TerminalOkSchema, TerminalCloseResultSchema } from './terminal.ts'
import { NodeSourceProbeParamsSchema, NodeSourceProbeResultSchema, NodeSourceSyncParamsSchema, NodeSourceSyncResultSchema, NodeSourceWatchParamsSchema, NodeSourceWatchResultSchema, CoreSourcePushParamsSchema, CoreSourcePushResultSchema } from './sources.ts'
import { NodeMcpTestParamsSchema, NodeMcpTestResultSchema, NodeMcpSyncParamsSchema, NodeMcpSyncResultSchema } from './mcp.ts'
import { PairParamsSchema, PairResultSchema, HelloParamsSchema, HelloResultSchema, PairingCreateParamsSchema, PairingCreateResultSchema, AuthRevokedParamsSchema } from './handshake.ts'
import { PresenceSchema, AskModeSchema, AgentDeclSchema } from './node-hello.ts'
import { AgentCatalogSchema } from './agent-model.ts'
import {
  AgentCommandsParamsSchema, AgentCommandsResultSchema,
  SessionCommandsParamsSchema, SessionCommandsResultSchema, SessionCommandResultSchema,
} from './commands.ts'
import { LIMITS } from './limits.ts'
import { EventsAfterRequestSchema, EventsAfterResponseSchema } from './recovery.ts'
import { BotExecutionStanceSchema, BotKindSchema } from './bot-registry.ts'

// ── event ingestion ────────────────────────────────────────────────────────────────────────────────────────────────
/** Every appended draft MUST carry `source` so replays after a reconnect are de-duplicated by (streamId, source.seq, source.index). */
const AppendDraft = SessionEventDraftSchema.refine((e) => e.source !== undefined, { message: 'source is required for appended events', path: ['source'] })
export const EventsAppendParamsSchema = looseObject({ sessionId: Id, events: z.array(AppendDraft).min(1).max(LIMITS.maxBatchEvents) })
export const EventsAppendResultSchema = looseObject({
  /** Highest durable seq after this batch. */
  lastSeq: Seq,
  accepted: z.number().int().min(0),
  /** Already stored (idempotent replay), skipped. */
  duplicates: z.number().int().min(0),
})

// ── session operations (hub → device) ────────────────────────────────────────────────────────────────────────────
export const SessionListParamsSchema = looseObject({ agentId: Id, cwd: z.string().max(4_096).optional(), cursor: z.string().max(500).optional(), limit: z.number().int().min(1).max(200).default(50) })
export const SessionListResultSchema = looseObject({ sessions: z.array(SessionMetaSchema).max(200), nextCursor: z.string().max(500).optional() })

export const SessionOpenParamsSchema = looseObject({
  agentId: Id, noProject: z.boolean().optional(), mode: z.enum(['new', 'resume', 'attach']), cwd: z.string().max(4_096).optional(), title: z.string().max(500).optional(),
  writes: z.boolean().default(false), permissionMode: z.enum(['read', 'write', 'full']).optional(), taskId: Id.optional(), engineRef: z.string().max(500).optional(), sessionId: Id.optional(),
  startedBy: z.enum(['you', 'chief', 'device']).optional(),
  /** From `node.agent.catalog`; absent = the engine default. */
  model: z.string().max(200).optional(), effort: z.string().max(100).optional(),
  /** Open one extra worker conversation for a `server-bot` agent (its own engine context, not the Bot's permanent one). */
  worker: z.boolean().optional(),
  /** Initial plan mode / agent mode selection. */
  planMode: z.boolean().optional(),
  modeId: z.string().min(1).max(120).optional(),
  /** Known completed turn count on the hub when reopening/resuming an existing session (seeds device turn ordinals). */
  turnCount: z.number().int().min(0).optional(),
  /** Register session metadata and lineage lazily without blocking on spawning the engine process (e.g. forked sessions open on first send). */
  lazy: z.boolean().optional(),
  /** Isolated per-Bot executor runtime binding for non-DSH (`claude` / `codex` / verified ACP dialects) Bot sessions. Never persisted in session_events. */
  botRuntime: looseObject({
    botId: Id,
    botKind: BotKindSchema,
    executionMode: z.enum(['server', 'local']).optional(),
    executorEngine: z.enum(['claude', 'codex', 'antigravity']),
    botToken: z.string().min(1).max(512),
    mcpPath: z.string().min(1).max(500).default('/api/v1/mcp'),
    memoryMcpPath: z.string().min(1).max(500),
    externalMcpServers: z.array(looseObject({
      slug: z.string().min(1).max(100),
      relayPath: z.string().min(1).max(500),
    })).max(50).optional(),
    expectedTools: z.array(z.string().min(1).max(120)).max(200),
    expectedMemoryTools: z.array(z.string().min(1).max(120)).max(50),
    isolated: z.literal(true).default(true),
    strictMcp: z.literal(true).default(true),
    permissionMode: z.enum(['read', 'write', 'full']).optional(),
    permissionModeId: z.string().min(1).max(80).optional(),
    executionStance: BotExecutionStanceSchema.optional(),
    codeWritePolicy: z.enum(['vault_only', 'repo_markdown', 'project_code']).optional(),
    systemContract: z.string().max(40_000).optional(),
    providerAuth: looseObject({
      apiKey: z.string().min(1).max(2_000).optional(),
      authToken: z.string().min(1).max(2_000).optional(),
      baseUrl: z.string().min(1).max(500).optional(),
      model: z.string().min(1).max(200).optional(),
    }).optional(),
  }).optional(),
})
export const SessionOpenResultSchema = looseObject({ session: SessionMetaSchema, engineRef: z.string().max(500).optional() })

/** Mutable session attributes. `null` clears a value back to the engine default; absent leaves it unchanged. */
export const SessionConfigureParamsSchema = looseObject({
  sessionId: Id,
  permissionMode: z.enum(['read', 'write', 'full']).optional(),
  model: z.string().max(200).nullable().optional(),
  effort: z.string().max(100).nullable().optional(),
  /** Switch the working directory / project without opening a new session. `null` = device default directory. */
  cwd: z.string().max(4_096).nullable().optional(),
  noProject: z.boolean().optional(),
  /** Sync a renamed title back to the native engine / desktop app store when supported. */
  title: z.string().min(1).max(500).optional(),
  /** Toggle plan mode or switch active mode id (`null` clears back to engine default). */
  planMode: z.boolean().nullable().optional(),
  modeId: z.string().min(1).max(120).nullable().optional(),
})
/** `null` means "leave unchanged"; the hub fills it before forwarding, so devices see a plain value. */
export type SessionConfigureParams = z.infer<typeof SessionConfigureParamsSchema>

export const SessionCommandParamsSchema = looseObject({
  sessionId: Id,
  command: z.string().min(1).max(200),
  args: z.string().max(100_000).optional(),
  attachments: z.array(InputAttachmentSchema).max(50).optional(),
})
export type SessionCommandParams = z.infer<typeof SessionCommandParamsSchema>

// ── external session discovery & full-history import (session interoperability) ──────────────────────────────────
export const ExternalSessionItemSchema = looseObject({
  agentId: Id,
  engine: z.string().min(1).max(60),
  engineRef: z.string().min(1).max(500),
  title: z.string().max(500),
  cwd: z.string().max(4_096).optional(),
  model: z.string().max(200).optional(),
  createdAt: EpochMs.optional(),
  lastAt: EpochMs.optional(),
  messageCount: z.number().int().min(0).optional(),
  /** Native storage source identifier, e.g. 'claude-code', 'codex-desktop', 'codex-cli', 'opencode', 'acp-rpc'. */
  sourceStore: z.string().max(100).optional(),
  /** Human-friendly source label, e.g. 'Codex Desktop (~/.codex)'. */
  sourceLabel: z.string().max(200).optional(),
  /** Platform sessionId if this engineRef is already imported/linked on this device. */
  importedSessionId: Id.optional(),
  /** Non-archived project ID on this device matching the session's cwd (or the imported session's project). */
  matchedProjectId: Id.optional(),
  /** Human-readable name of the matched project on this device. */
  matchedProjectName: z.string().max(200).optional(),
  /** Whether full history import is available (false = metadata attach only). */
  canImportHistory: z.boolean().optional(),
  /** Live external run state observed from the native store/transcript. */
  externalState: z.enum(['idle', 'running', 'waiting_user']).optional(),
  /** Non-agent background monitoring sub-mode observed from the native transcript. */
  workingMode: WorkingModeSchema.optional(),
  /** True when identified as a background plugin observer session (e.g. claude-mem). */
  isBackgroundPlugin: z.boolean().optional(),
  /** Short identifier of the background plugin that created this session (e.g. 'claude-mem', 'observer'). */
  backgroundPlugin: z.string().max(100).optional(),
})
export type ExternalSessionItem = z.infer<typeof ExternalSessionItemSchema>

export const SessionDiscoverParamsSchema = looseObject({
  agentId: Id.optional(),
  cwd: z.string().max(4_096).optional(),
  query: z.string().max(500).optional(),
  limit: z.number().int().min(1).max(500).default(50),
  /** When true, include background plugin observer sessions (e.g. claude-mem) hidden by default. */
  includeBackgroundPlugins: z.boolean().optional(),
})
export const SessionDiscoverResultSchema = looseObject({
  sessions: z.array(ExternalSessionItemSchema).max(500),
  total: z.number().int().min(0).optional(),
  /** Count of matching background plugin observer sessions hidden because `includeBackgroundPlugins` was false. */
  hiddenBackgroundCount: z.number().int().min(0).optional(),
})

export const SessionImportHistoryParamsSchema = looseObject({
  agentId: Id,
  engineRef: z.string().min(1).max(500),
  sessionId: Id,
  cwd: z.string().max(4_096).optional(),
  sourceStore: z.string().max(100).optional(),
  /** Incremental catch-up: only return events whose source.seq > afterSourceSeq. */
  afterSourceSeq: z.number().int().min(0).optional(),
  maxEvents: z.number().int().min(1).max(LIMITS.maxBatchEvents).default(300),
  /** Soft UTF-8 byte budget per page so the response stays comfortably below LIMITS.maxFrameBytes. */
  maxBytes: z.number().int().min(16_384).max(800_000).default(550_000),
})
export const SessionImportHistoryResultSchema = looseObject({
  title: z.string().max(500).optional(),
  cwd: z.string().max(4_096).optional(),
  model: z.string().max(200).optional(),
  createdAt: EpochMs.optional(),
  lastAt: EpochMs.optional(),
  events: z.array(AppendDraft).max(LIMITS.maxBatchEvents),
  /** Highest source.seq returned in this page (or afterSourceSeq when empty). */
  nextSourceSeq: z.number().int().min(0),
  hasMore: z.boolean(),
  truncated: z.boolean(),
  totalMessages: z.number().int().min(0).optional(),
  /** True if the device mirrored the thread into the CLI's active store so native resume works immediately. */
  mirroredForResume: z.boolean().optional(),
  /** True when the external session currently has an active in-progress turn in its native app/CLI. */
  inProgress: z.boolean().optional(),
  /** Live external run state observed from the native store/transcript. */
  externalState: z.enum(['idle', 'running', 'waiting_user']).optional(),
  /** Non-agent background monitoring sub-mode observed from the native transcript. */
  workingMode: WorkingModeSchema.optional(),
})

export const SessionStopParamsSchema = looseObject({
  sessionId: Id,
  dropQueue: z.boolean().default(false),
  stopBackgroundTasks: z.boolean().optional(),
  reason: z.string().max(500).optional(),
  /** Release this session's directory write lease inline so the hub does not need a second RPC round-trip. */
  releaseLease: z.boolean().optional(),
})
export const SessionStopResultSchema = looseObject({
  stopped: z.boolean(),
  droppedInputs: z.number().int().min(0),
  leaseReleased: z.boolean().optional(),
})

/** Stop one live background task (monitor, shell, subagent, workflow) inside a running/monitoring session. */
export const SessionStopTaskParamsSchema = looseObject({ sessionId: Id, taskId: Id })
export const SessionStopTaskResultSchema = looseObject({ stopped: z.boolean(), supported: z.boolean().optional() })

export const SessionArchiveParamsSchema = looseObject({ sessionId: Id })
export const SessionArchiveResultSchema = looseObject({ archived: z.boolean() })

/** Answer a pending `app_request`. Whether the runtime can receive a human answer is an adapter capability; otherwise E_UNSUPPORTED_METHOD-like details. */
export const SessionAnswerParamsSchema = looseObject({
  sessionId: Id, requestId: Id, by: z.enum(['user', 'chief']),
  decision: z.enum(['allow_once', 'allow_always', 'deny']).optional(), optionId: Id.optional(), answers: z.record(z.string(), z.string()).optional(),
  /** The user's written reply to an approval ("deny: use the staging DB instead"). Engines that take a reason with the
   *  decision get it natively; otherwise the hub sends it as the next user message of the session. */
  message: z.string().min(1).max(8_000).optional(),
})
/** `messageDelivered`: the adapter handed `message` to the engine with the decision itself (no follow-up message needed). */
export const SessionAnswerResultSchema = looseObject({ accepted: z.boolean(), messageDelivered: z.boolean().optional() })

export const SessionForkParamsSchema = looseObject({
  sessionId: Id,
  boundary: z.enum(['last_turn_end', 'now']).default('last_turn_end'),
  writes: z.literal(false).default(false),
  upToAt: EpochMs.optional(),
  /** 1-based ordinal of the selected completed root turn when cutting at a specific node. */
  upToTurn: z.number().int().min(1).optional(),
  /** Total completed root turns in the source session at fork time. */
  totalCompletedTurns: z.number().int().min(0).optional(),
  /** True when the requested fork point precedes subsequent completed turns or an in-flight turn. */
  historicalCut: z.boolean().optional(),
})
export const SessionForkResultSchema = looseObject({ forkRef: Id })
export const BasedOnSchema = looseObject({ turn: z.number().int().min(0), asOf: EpochMs, includesInflight: z.boolean() })
export const SessionAskParamsSchema = looseObject({
  sessionId: Id, forkRef: Id.optional(), question: z.string().min(1).max(20_000), mode: AskModeSchema,
  timeoutMs: z.number().int().min(1_000).max(600_000).default(90_000), maxReplyChars: z.number().int().min(1).max(20_000).default(2_000), allowTools: z.boolean().default(false),
})
export const SessionAskResultSchema = looseObject({ answer: LongText, modeUsed: AskModeSchema, basedOn: BasedOnSchema, forkRef: Id.optional() })

export const SessionTranscriptParamsSchema = looseObject({
  sessionId: Id, tail: z.number().int().min(1).max(500).optional(), fromSeq: Seq.optional(), toSeq: Seq.optional(),
  includeTools: z.boolean().default(false), maxChars: z.number().int().min(100).max(200_000).default(6_000),
})
export const SessionTranscriptResultSchema = looseObject({ events: z.array(z.json()).max(LIMITS.maxPageEvents), truncated: z.boolean() })

/** Read-only Hub -> Device reconciliation query (`node.sessions.status`) for verifying whether running/waiting sessions are still alive. */
export const SessionStatusQueryItemSchema = looseObject({
  sessionId: Id,
  agentId: Id.optional(),
  engineRef: z.string().max(500).optional(),
  cwd: z.string().max(4_096).optional(),
  startedBy: z.enum(['you', 'chief', 'device']).optional(),
  turnCount: z.number().int().min(0).optional(),
  lastAt: EpochMs.optional(),
})
export type SessionStatusQueryItem = z.infer<typeof SessionStatusQueryItemSchema>

export const SessionsStatusParamsSchema = looseObject({
  sessions: z.array(SessionStatusQueryItemSchema).max(200),
})

export const SessionStatusReportSchema = looseObject({
  sessionId: Id,
  /** Authoritative device-side state; `flushing` means events for this session are still draining from the persistent outbox. */
  state: z.enum(['running', 'waiting_user', 'idle', 'flushing', 'missing']),
  source: z.enum(['runtime', 'outbox', 'digest', 'transcript', 'external', 'none']),
  /** Distinguished terminal outcome when the session is no longer running. */
  outcome: z.enum(['completed', 'aborted', 'failed', 'unknown']).optional(),
  reason: z.string().max(2_000).optional(),
  endedAt: EpochMs.optional(),
  /** Final assistant reply recovered from device digest ledger or native transcript when the live timeline missed it. */
  replyText: z.string().max(32_000).optional(),
  /** Completed turn count observed on device (digest ledger or transcript), when known. */
  digestTurnCount: z.number().int().min(0).optional(),
  outboxPending: z.number().int().min(0).optional(),
  pendingRequests: z.number().int().min(0).optional(),
  engineRef: z.string().max(500).optional(),
  /** True when the on-disk native transcript exists and may carry newer events to pull via `node.session.import_history`. */
  hasExternalTranscript: z.boolean().optional(),
  /** Active monitoring sub-mode (`monitoring` when waiting on non-agent background tasks). */
  workingMode: WorkingModeSchema.optional(),
  /** Number of live background tasks currently held by the runtime or adapter. */
  activeTasks: z.number().int().min(0).optional(),
})
export type SessionStatusReport = z.infer<typeof SessionStatusReportSchema>

export const SessionsStatusResultSchema = looseObject({
  statuses: z.array(SessionStatusReportSchema).max(200),
})

// ── device workspaces (2026-11-22 workspace round) ───────────────────────────────────────────────────────────────
/** Virtual root sentinel for enumerating available drive letters on Windows devices (never a valid filesystem path). */
export const WORKSPACE_DRIVES_ROOT = '__drives__'
/** Read-only listing of one device directory; `path` absent = the device's default workspace. */
export const WorkspaceBrowseParamsSchema = looseObject({ path: z.string().max(4_096).optional(), showHidden: z.boolean().optional() })
export const WorkspaceEntrySchema = looseObject({
  name: z.string().min(1).max(500),
  path: z.string().min(1).max(4_096),
  hidden: z.boolean().optional(),
  kind: z.enum(['dir', 'drive']).optional(),
})
export const WorkspaceBrowseResultSchema = looseObject({
  path: z.string().max(4_096),
  /** Listing view mode: `'dir'` (default) for a directory or `'drives'` for the Windows drive-letter root. */
  kind: z.enum(['dir', 'drives']).optional(),
  /** Virtual drives-root sentinel advertised by Windows devices so clients can jump to drive selection. */
  drivesRoot: z.string().max(4_096).optional(),
  /** The device account's home directory (browsing starts from the device's own workspace). */
  home: z.string().max(4_096).optional(),
  /** Parent directory (or `WORKSPACE_DRIVES_ROOT` at a Windows drive root), absent at POSIX `/` and drives root. */
  parent: z.string().max(4_096).optional(),
  /** Breadcrumb chain from the anchor (home when inside it) to `path`. */
  crumbs: z.array(looseObject({ name: z.string().max(500), path: z.string().max(4_096) })).max(100),
  /** Directories (or Windows drives when `kind === 'drives'`). */
  entries: z.array(WorkspaceEntrySchema).max(2_000),
})
/** `parent` absent = the legacy project root (`<workspace>/projects/<name>`); present = inside the browsed folder. */
export const WorkspaceCreateParamsSchema = looseObject({ name: z.string().min(1).max(120).regex(/^[^\/\\\x00]+$/), parent: z.string().max(4_096).optional() })

// ── bots (2026-11-22 bot round) ──────────────────────────────────────────────────────────────────────────────────
/**
 * Create one Bot on a device (`node.bot.create`, hub → device). The DEVICE owns the runtime object (its own state keeps
 * the Bot across restarts); the hub only names it and opens its one permanent conversation. A Bot is an ordinary
 * `AgentDecl` with `kind:'server-bot'` (`super` = the built-in chief), so every per-agent route keeps working unchanged.
 */
/** Optional project metadata passed during `node.bot.create` so a Project Bot has its exact contract before kickoff. */
export const BotCreateProjectMetaSchema = looseObject({
  projectId: Id,
  name: z.string().min(1).max(200),
  slug: z.string().min(1).max(160).optional(),
  description: z.string().max(2_000).optional(),
  deviceId: Id.optional(),
  deviceName: z.string().max(200).optional(),
  rootPath: z.string().max(4_096).optional(),
  docPath: z.string().max(400).nullable().optional(),
  configDocPath: z.string().max(400).nullable().optional(),
  autonomyMode: z.string().max(60).optional(),
  routingHint: z.string().max(2_000).optional(),
  defaultAgentId: Id.nullable().optional(),
  defaultAgentName: z.string().max(200).nullable().optional(),
  defaultPermission: z.enum(['read', 'write', 'full']).optional(),
  defaultModeId: z.string().max(120).nullable().optional(),
  defaultModel: z.string().max(200).nullable().optional(),
  defaultEffort: z.string().max(100).nullable().optional(),
})
export type BotCreateProjectMeta = z.infer<typeof BotCreateProjectMetaSchema>

export const AgentRecheckParamsSchema = looseObject({
  /** When set, re-probe this single agent; when omitted, re-probe agents currently in `needs_login` / `unavailable`. */
  agentId: Id.optional(),
})
export const AgentRecheckResultSchema = looseObject({
  agents: z.array(AgentDeclSchema).max(100),
  changed: z.boolean(),
})

/** One scanned CLI / ACP agent reported by a device node (`node.agent.scan`). Matches desktop `ScanAgent`. */
export const ScannedDeviceAgentSchema = looseObject({
  id: Id,
  name: z.string().min(1).max(200),
  command: z.string().max(400).optional(),
  args: z.array(z.string().max(400)).max(40).optional(),
  installed: z.boolean(),
  path: z.string().max(4_096).optional(),
  version: z.string().max(200).optional(),
  selected: z.boolean().default(false),
  readiness: z.enum(['ready', 'needs_login', 'unavailable']).optional(),
  configured: z.boolean().optional(),
  signedIn: z.enum(['yes', 'no', 'unknown']).optional(),
  transport: z.enum(['acp']).optional(),
  custom: z.boolean().optional(),
  extends: z.string().max(120).optional(),
  loginHint: z.string().max(500).optional(),
  loginCommand: z.string().max(300).optional(),
  resumeCommand: z.string().max(300).optional(),
  installHint: z.string().max(500).optional(),
  error: z.string().max(200).optional(),
})
export type ScannedDeviceAgent = z.infer<typeof ScannedDeviceAgentSchema>

export const AgentScanParamsSchema = looseObject({
  /** Bypass short-lived scan cache on the device and re-probe binaries/auth live. */
  force: z.boolean().optional(),
  /** Include known-but-uninstalled CLI/ACP entries alongside installed ones (default true). */
  includeMissing: z.boolean().optional(),
})
export type AgentScanParams = z.infer<typeof AgentScanParamsSchema>

export const AgentScanResultSchema = looseObject({
  agents: z.array(ScannedDeviceAgentSchema).max(120),
  enabledIds: z.array(Id).max(100),
  /** Effective home directory used by the device node for CLI discovery and credentials (non-secret diagnostic). */
  cliHomeDir: z.string().max(4_096).optional(),
  scannedAt: EpochMs,
})
export type AgentScanResult = z.infer<typeof AgentScanResultSchema>

export const AgentSetEnabledParamsSchema = looseObject({
  /** Replace the full set of enabled CLI/ACP agent IDs on this device (mutually optional with add/remove). */
  ids: z.array(Id).max(100).optional(),
  /** Incrementally enable/connect these installed CLI/ACP agent IDs on this device without disturbing others. */
  add: z.array(Id).max(100).optional(),
  /** Incrementally disable/disconnect these CLI/ACP agent IDs on this device without disturbing Chief/Bots. */
  remove: z.array(Id).max(100).optional(),
})
export type AgentSetEnabledParams = z.infer<typeof AgentSetEnabledParamsSchema>

export const AgentSetEnabledResultSchema = looseObject({
  enabledIds: z.array(Id).max(100),
  addedIds: z.array(Id).max(100),
  removedIds: z.array(Id).max(100),
  agents: z.array(ScannedDeviceAgentSchema).max(120),
  /** Updated live declarations after hot-attaching/detaching CLI adapters. */
  declaredAgents: z.array(AgentDeclSchema).max(100).optional(),
})
export type AgentSetEnabledResult = z.infer<typeof AgentSetEnabledResultSchema>

export const BotCreateParamsSchema = looseObject({
  name: z.string().min(1).max(80),
  /** One-line role/duty written into the Bot's role. */
  role: z.string().min(1).max(200).optional(),
  /** Extra guidance appended to the platform's shared instructions. */
  instructions: LongText.optional(),
  model: z.string().max(200).optional(),
  effort: z.string().max(100).optional(),
  color: z.string().max(40).optional(),
  /** Project binding metadata for Managed Project Bots (`role: '项目管家'`). */
  projectMeta: BotCreateProjectMetaSchema.optional(),
})
/** The declaration as it appears in the device's next `node.hello` (the device, not the hub, mints the id). */
export const BotCreateResultSchema = looseObject({ agent: AgentDeclSchema })
/**
 * Delete one Bot on the device's runtime (`node.bot.delete`, hub → device). The runtime object is removed there (its
 * conversation history stays in the platform's timeline; the hub archives that conversation). The device answers only
 * after it has dropped the `server-bot` agent from its declaration, so a successful reply means the id is unroutable.
 */
export const BotDeleteParamsSchema = looseObject({ agentId: Id })
export const BotDeleteResultSchema = looseObject({ deleted: z.boolean() })

export const ToolCallParamsSchema = looseObject({ tool: z.string().min(1).max(100), args: JsonObject, requestId: Id })
export const ToolCallResultSchema = looseObject({ result: Json.optional() })

// ── misc ──────────────────────────────────────────────────────────────────────────────────────────────────────────
export const PingParamsSchema = looseObject({ t: EpochMs.optional() })
export const PingResultSchema = looseObject({ t: EpochMs.optional(), serverTime: EpochMs })
export const NodeUpdateParamsSchema = looseObject({ node: NodeHelloSchema })
export const NodeUpdateResultSchema = looseObject({ revision: Seq })
export const SessionUpsertParamsSchema = looseObject({ session: SessionMetaSchema })
export const SessionUpsertResultSchema = looseObject({ session: SessionMetaSchema })
export const SessionsSyncParamsSchema = looseObject({ agentId: Id, sessions: z.array(SessionMetaSchema).max(500), complete: z.boolean().default(false) })
export const SessionsSyncResultSchema = looseObject({ count: z.number().int().min(0) })
export const DigestPushResultSchema = looseObject({ accepted: z.number().int().min(0) })
export const HubClosingParamsSchema = looseObject({ reason: z.string().max(200), reconnectAfterMs: z.number().int().min(0).optional() })

export type Direction = 'device_to_hub' | 'hub_to_device'
export interface MethodSpec {
  readonly direction: Direction
  readonly params: z.ZodType
  readonly result: z.ZodType
  /** Needs an authenticated connection (everything except pairing and the first hello). */
  readonly auth: 'none' | 'device'
  /** Has external side effects: after a disconnect the outcome is "unverified" (E_OUTCOME_UNKNOWN), never auto-retried. */
  readonly sideEffects: boolean
}
const m = <P extends z.ZodType, R extends z.ZodType>(direction: Direction, params: P, result: R, auth: MethodSpec['auth'], sideEffects: boolean) => ({ direction, params, result, auth, sideEffects })

export const METHODS = {
  // device → hub
  'core.pair': m('device_to_hub', PairParamsSchema, PairResultSchema, 'none', false),
  'core.hello': m('device_to_hub', HelloParamsSchema, HelloResultSchema, 'none', false),
  'core.ping': m('device_to_hub', PingParamsSchema, PingResultSchema, 'device', false),
  'core.pairing.create': m('device_to_hub', PairingCreateParamsSchema, PairingCreateResultSchema, 'device', true),
  'core.node.update': m('device_to_hub', NodeUpdateParamsSchema, NodeUpdateResultSchema, 'device', false),
  'core.events.append': m('device_to_hub', EventsAppendParamsSchema, EventsAppendResultSchema, 'device', false),
  'core.events.after': m('device_to_hub', EventsAfterRequestSchema, EventsAfterResponseSchema, 'device', false),
  'core.session.upsert': m('device_to_hub', SessionUpsertParamsSchema, SessionUpsertResultSchema, 'device', false),
  'core.sessions.sync': m('device_to_hub', SessionsSyncParamsSchema, SessionsSyncResultSchema, 'device', false),
  'core.digest.push': m('device_to_hub', DigestPushParamsSchema, DigestPushResultSchema, 'device', false),
  'core.vault.observe': m('device_to_hub', z.object({sessionId:Id,reads:z.array(z.object({path:z.string().min(1).max(512),body:LongText})).max(100).default([]),writes:z.array(z.object({path:z.string().min(1).max(512),body:LongText,base_revision:z.number().int().min(0).optional(),base_body_hash:z.string().regex(/^[0-9a-f]{64}$/i).optional(),base_body:LongText.optional()})).max(100).default([])}),z.object({accepted:z.number().int(),results:z.array(Json)}),'device',true),
  'core.source.push': m('device_to_hub', CoreSourcePushParamsSchema, CoreSourcePushResultSchema, 'device', false),
  // hub → device
  'node.workspace.list': m('hub_to_device', z.object({}), z.object({
    defaultCwd: z.string().max(4_096),
    permissionMode: z.enum(['read', 'write', 'full']),
    /** Device-local known workspaces, most recently used first. */
    recentProjects: z.array(z.string().max(4_096)).max(50),
    home: z.string().max(4_096).optional(),
  }), 'device', false),
  /** Read-only directory browser over the DEVICE's own filesystem (the device is the authority; the hub never reads local paths). */
  'node.workspace.browse': m('hub_to_device', WorkspaceBrowseParamsSchema, WorkspaceBrowseResultSchema, 'device', false),
  /** Create one directory on the device: under `parent` (the folder the browser shows) or the device's default workspace root. */
  'node.workspace.create': m('hub_to_device', WorkspaceCreateParamsSchema, z.object({ cwd: z.string().max(4_096) }), 'device', true),
  'node.agent.catalog': m('hub_to_device', looseObject({ agentId: Id }), AgentCatalogSchema, 'device', false),
  'node.agent.commands': m('hub_to_device', AgentCommandsParamsSchema, AgentCommandsResultSchema, 'device', false),
  /** Re-probe agent readiness / CLI sign-in status on the device (and push `core.node.update` if changed). */
  'node.agent.recheck': m('hub_to_device', AgentRecheckParamsSchema, AgentRecheckResultSchema, 'device', false),
  /** Scan installed CLI/ACP agents on a device node (e.g. Linux server running anywhereai-chief). */
  'node.agent.scan': m('hub_to_device', AgentScanParamsSchema, AgentScanResultSchema, 'device', false),
  /** Hot-enable or disable installed CLI/ACP agents on a device node without interrupting Chief/Bots. */
  'node.agent.set_enabled': m('hub_to_device', AgentSetEnabledParamsSchema, AgentSetEnabledResultSchema, 'device', true),
  /** Create one Bot on the device's runtime (a side effect: never auto-retried after a disconnect). */
  'node.bot.create': m('hub_to_device', BotCreateParamsSchema, BotCreateResultSchema, 'device', true),
  /** Delete one Bot runtime object (a side effect: never auto-retried after a disconnect). */
  'node.bot.delete': m('hub_to_device', BotDeleteParamsSchema, BotDeleteResultSchema, 'device', true),
  'node.session.configure': m('hub_to_device', SessionConfigureParamsSchema, SessionOpenResultSchema, 'device', true),
  'node.session.commands': m('hub_to_device', SessionCommandsParamsSchema, SessionCommandsResultSchema, 'device', false),
  'node.session.command': m('hub_to_device', SessionCommandParamsSchema, SessionCommandResultSchema, 'device', true),
  'node.ping': m('hub_to_device', PingParamsSchema, PingResultSchema, 'device', false),
  'node.session.list': m('hub_to_device', SessionListParamsSchema, SessionListResultSchema, 'device', false),
  'node.sessions.status': m('hub_to_device', SessionsStatusParamsSchema, SessionsStatusResultSchema, 'device', false),
  'node.session.discover': m('hub_to_device', SessionDiscoverParamsSchema, SessionDiscoverResultSchema, 'device', false),
  'node.session.import_history': m('hub_to_device', SessionImportHistoryParamsSchema, SessionImportHistoryResultSchema, 'device', false),
  'node.session.open': m('hub_to_device', SessionOpenParamsSchema, SessionOpenResultSchema, 'device', true),
  'node.session.send': m('hub_to_device', DeliverParamsSchema, DeliverResultSchema, 'device', true),
  'node.session.withdraw': m('hub_to_device', WithdrawParamsSchema, WithdrawResultSchema, 'device', true),
  'node.session.queue_edit': m('hub_to_device', QueueEditParamsSchema, QueueEditResultSchema, 'device', true),
  'node.session.queue_steer': m('hub_to_device', QueueSteerParamsSchema, QueueSteerResultSchema, 'device', true),
  'node.session.answer': m('hub_to_device', SessionAnswerParamsSchema, SessionAnswerResultSchema, 'device', true),
  'node.session.stop': m('hub_to_device', SessionStopParamsSchema, SessionStopResultSchema, 'device', true),
  'node.session.stop_task': m('hub_to_device', SessionStopTaskParamsSchema, SessionStopTaskResultSchema, 'device', true),
  'node.session.archive': m('hub_to_device', SessionArchiveParamsSchema, SessionArchiveResultSchema, 'device', true),
  'node.session.fork': m('hub_to_device', SessionForkParamsSchema, SessionForkResultSchema, 'device', true),
  'node.session.ask': m('hub_to_device', SessionAskParamsSchema, SessionAskResultSchema, 'device', false),
  'node.session.transcript': m('hub_to_device', SessionTranscriptParamsSchema, SessionTranscriptResultSchema, 'device', false),
  'node.session.digest_pull': m('hub_to_device', DigestPullParamsSchema, DigestPullResultSchema, 'device', false),
  // ── subagents (right-hand inspector panel, 2026-11-22 contract §1) ─────────────────────────────────────────────
  /** Read-only child-session catalog of one platform session; `supported:false` = engine has no subagent API. */
  /** Read-only file access for the inspector panel (device scopes apply). */
  'node.file.read': m('hub_to_device', FileReadParamsSchema, FileReadResultSchema, 'device', false),
  'node.file.stat': m('hub_to_device', FileStatParamsSchema, FileStatResultSchema, 'device', false),
  'node.file.read_chunk': m('hub_to_device', FileReadChunkParamsSchema, FileReadChunkResultSchema, 'device', false),
  'node.file.list': m('hub_to_device', FileListParamsSchema, FileListResultSchema, 'device', false),
  'node.terminal.open': m('hub_to_device', TerminalOpenParamsSchema, TerminalInfoSchema, 'device', true),
  'node.terminal.input': m('hub_to_device', TerminalInputParamsSchema, TerminalOkSchema, 'device', true),
  'node.terminal.resize': m('hub_to_device', TerminalResizeParamsSchema, TerminalOkSchema, 'device', false),
  'node.terminal.read': m('hub_to_device', TerminalReadParamsSchema, TerminalReadResultSchema, 'device', false),
  'node.terminal.close': m('hub_to_device', TerminalCloseParamsSchema, TerminalCloseResultSchema, 'device', true),
  'node.subagent.list': m('hub_to_device', SubagentListParamsSchema, SubagentListResultSchema, 'device', false),
  /** Continue one `continuable` child (a side effect: never auto-retried after a disconnect). */
  'node.subagent.prompt': m('hub_to_device', SubagentPromptParamsSchema, SubagentPromptResultSchema, 'device', true),
  'node.lease.acquire': m('hub_to_device', LeaseAcquireParamsSchema, LeaseAcquireResultSchema, 'device', true),
  'node.lease.release': m('hub_to_device', LeaseReleaseParamsSchema, LeaseReleaseResultSchema, 'device', true),
  'node.tool.call': m('hub_to_device', ToolCallParamsSchema, ToolCallResultSchema, 'device', true),
  // ── local-device information sources (e.g. WeFlow local API / local files) ────────────────────────────────────
  'node.source.probe': m('hub_to_device', NodeSourceProbeParamsSchema, NodeSourceProbeResultSchema, 'device', false),
  'node.source.sync': m('hub_to_device', NodeSourceSyncParamsSchema, NodeSourceSyncResultSchema, 'device', false),
  'node.source.watch': m('hub_to_device', NodeSourceWatchParamsSchema, NodeSourceWatchResultSchema, 'device', false),
  // ── MCP servers (probe stdio on host, push effective mounts per Super Agent) ────────────────────────────────
  'node.mcp.test': m('hub_to_device', NodeMcpTestParamsSchema, NodeMcpTestResultSchema, 'device', false),
  'node.mcp.sync': m('hub_to_device', NodeMcpSyncParamsSchema, NodeMcpSyncResultSchema, 'device', false),
} as const satisfies Record<string, MethodSpec>
export type MethodName = keyof typeof METHODS
export const METHOD_NAMES = Object.keys(METHODS) as MethodName[]
export type ParamsOf<M extends MethodName> = z.infer<(typeof METHODS)[M]['params']>
export type ResultOf<M extends MethodName> = z.infer<(typeof METHODS)[M]['result']>
export function isKnownMethod(name: string): name is MethodName { return Object.hasOwn(METHODS, name) }

export const NOTIFICATIONS = {
  'core.presence.update': { direction: 'device_to_hub', params: looseObject({ presence: PresenceSchema }) },
  'core.queue.update': { direction: 'device_to_hub', params: SessionQueueStateSchema },
  'core.outbox.drained': { direction: 'device_to_hub', params: looseObject({ sessionIds: z.array(Id).max(500).optional(), at: EpochMs.optional() }) },
  'node.auth.revoked': { direction: 'hub_to_device', params: AuthRevokedParamsSchema },
  'node.hub.closing': { direction: 'hub_to_device', params: HubClosingParamsSchema },
  'node.session.title_sync': { direction: 'hub_to_device', params: looseObject({ sessionId: Id, title: z.string().min(1).max(500) }) },
} as const satisfies Record<string, { direction: Direction; params: z.ZodType }>
export type NotificationName = keyof typeof NOTIFICATIONS
export function isKnownNotification(name: string): name is NotificationName { return Object.hasOwn(NOTIFICATIONS, name) }
