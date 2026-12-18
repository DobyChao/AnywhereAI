// Shared domain types. Mirrors the platform design (v1.3): devices, agents, tasks, proposals, documents.
import type { AgentDeliveryCapabilities, AgentModeDecl, AskMode, BackgroundTaskSummary, SlashCommandDecl, WorkingMode } from '../lib/api/protocol'

export type Platform = 'macos' | 'windows' | 'linux' | 'android' | 'ios' | 'web'
export type DeviceState = 'online' | 'intermittent' | 'offline'
export type AgentState = 'idle' | 'working' | 'waiting_user' | 'blocked' | 'offline'
export type Tier = 'read' | 'act' | 'control' | 'never'

export interface Device {
  id: string
  name: string
  platform: Platform
  state: DeviceState
  active: boolean            // the device the owner is using right now
  battery?: number           // 0..1
  lastSeen: string           // ISO
  focusApp?: string
  tools: { name: string; tier: Tier }[]
}

export interface AgentPreferences {
  permissionMode?: 'read' | 'write' | 'full'
  modeId?: string
  model?: string
  effort?: string
  updatedAt?: number
}

export interface Agent {
  id: string
  name: string
  role: string
  kind: 'super' | 'server-bot' | 'device-bot' | 'cli' | 'external'
  deviceId: string | null    // null = server
  deviceName?: string        // the computer this agent runs on (device agents only)
  projectId?: string         // non-empty for Managed Project Bots
  state: AgentState
  defaultPermission?: 'read' | 'write' | 'full'
  /** Durable per-agent preferences saved on the hub (permission / native mode / model / effort). */
  preferences?: AgentPreferences
  /** Engine runtime id from `node.hello` (`claude`, `codex`, `dsh`, `antigravity`, …); keys the native permission-mode table. */
  runtime?: string
  taskId?: string
  doing?: string             // one-line "what it is doing now"
  model: string
  tokensToday: number
  docScope: { read: string; write: string }
  /** Native fork support reported by the device (`none` = the fork menu entry explains why it is unavailable). */
  fork?: 'native' | 'snapshot' | 'none'
  /** Runtime capabilities declared in `node.hello` (`compact` / `steer` / `commands` / `skills` / `planMode`). */
  compact?: boolean
  steer?: boolean
  askModes?: AskMode[]
  /** Derived delivery capabilities (`interrupt` / `queue` / `ask`, `askModes`, `stopAndSend`). */
  delivery?: AgentDeliveryCapabilities
  commands?: boolean
  skills?: boolean
  planMode?: boolean
  /** True when the device declared `state === 'needs_login'` (and the device is online). */
  needsLogin?: boolean
  /** Non-secret sign-in instruction reported by the device CLI (e.g. `Run cursor-agent login in terminal`). */
  loginHint?: string
  /** Optional terminal command to initiate interactive CLI sign-in (from agent spec / `agent-profiles.json`). */
  loginCommand?: string
  /** Optional terminal command template to resume a session (`{{sessionId}}` placeholder). */
  resumeCommand?: string
  /** True when the built-in Super Agent is active in standby mode waiting for a Model API gateway & model. */
  awaitingModel?: boolean
  /** Authoritative server Bot Registry metadata (present for super / server-bot agents). */
  botId?: string
  botStatus?: 'active' | 'disabled' | 'deleted'
  permissionMode?: 'read' | 'write' | 'full'
  permissionModeId?: string
  executionStance?: 'delegate_only' | 'hands_on' | 'readonly_mcp' | 'vault_mcp_only'
  instructions?: string
  color?: string
  executionMode?: 'server' | 'local'
  executorKind?: 'dsh-builtin' | 'local-cli' | 'acp' | 'external-mcp'
  executorEngine?: 'dsh' | 'claude' | 'codex' | 'antigravity' | 'external' | 'other'
  hostDeviceId?: string | null
  hostAgentId?: string | null
  primarySessionId?: string | null
  runtimeHealth?: 'healthy' | 'degraded' | 'circuit_open'
  followChiefConfig?: boolean
  inheritedFromChief?: boolean
}

export type TaskState = 'queued' | 'running' | 'paused' | 'manual' | 'waiting_user' | 'waiting_device' | 'review' | 'done' | 'failed' | 'cancelled'
export interface Task {
  id: string
  title: string
  goal: string
  state: TaskState
  agentId: string
  deviceId?: string
  proposalId?: string
  progress?: number          // 0..1
  startedAt: string
  doneWhen: string[]
  result?: string
}

export type Confidence = 'sure' | 'likely' | 'unsure'


export type InboxKind = 'proposal' | 'confirm' | 'suggestion' | 'conflict' | 'question'
export interface InboxItem {
  id: string
  kind: InboxKind
  urgency: 'blocking' | 'pending'
  title: string              // plain-language headline of the action
  why: string                // one-line reason
  impact: string[]           // what changes / who executes / reversible / external
  external: boolean          // has outside side-effects → never auto-approve
  reversible: boolean
  confidence: Confidence
  source: SourceRef
  createdAt: string
  agentId: string
  plan?: string[]
  tokenEstimate?: string
  attachedEvents?: string[]  // ids of calendar events created as pending with this
  diff?: { before?: string; after: string; doc: string }
  options?: string[]         // for question kind
}




export interface Settled {
  id: string
  kind?: 'capture' | 'approval'
  text: string
  docTitle: string
  docPath: string
  at: string
  by: string                 // agent name
  undone?: boolean
}


export interface Source {
  id: string
  name: string
  kind: 'bridge' | 'protocol' | 'manual' | 'official'
  state: 'ok' | 'quiet' | 'error' | 'off'
  last: string
  perDay: number
  note?: string
  screening: boolean
}

/**
 * A conversation thread inside one agent. Device CLIs (Claude Code, Codex, dsh…) are natively multi-session:
 * each session = engine session id + working dir. Chief keeps a default long-lived session and supports new threads.
 */
export type SessionState = 'running' | 'waiting_user' | 'idle' | 'queued' | 'archived'
export interface Session {
  id: string
  agentId: string
  title: string
  noProject?: boolean
  projectId?: string | null
  projectPin?: 'auto' | 'manual' | 'detached'
  cwd?: string                      // working directory on the device (CLI agents)
  engineRef?: string                // the CLI's own session id, used to resume (e.g. claude --resume <id>)
  state: SessionState
  startedBy: 'you' | 'chief' | 'device'   // 'device' = opened directly on the device, discovered & synced
  writes: boolean                   // holds the write lease for its cwd (max one writer per directory)
  permissionMode?: 'read' | 'write' | 'full'
  /** Reason of the latest finished turn: the list renders cancelled/error as interrupted. */
  lastTurnReason?: 'done' | 'cancelled' | 'error' | 'overflow'
  /** Visibility/privacy level from the hub (normal | private | sensitive). */
  privacy?: 'normal' | 'private' | 'sensitive'
  /** Latest non-empty message preview (privacy='normal' only). */
  lastPreview?: string
  taskId?: string
  /** Owning server Bot id when this session belongs to a Bot (survives device/executor rebinding). */
  botId?: string | null
  executionMode?: 'server' | 'local'
  executorKind?: 'dsh-builtin' | 'local-cli' | 'acp' | 'external-mcp' | 'custom'
  lastAt: string
  /** Cross-device read watermark from hub (epoch ms); synced across desktop & mobile clients. */
  lastReadAt?: number
  /** Authoritative timestamp (epoch ms) of the latest user-facing unread-worthy reply/completion (0 = none yet). */
  lastUnreadAt?: number
  queued?: number                   // messages waiting for the current turn to finish
  todoIds?: string[]                // todos this session works on (a todo has many sessions over time; a session ≥ 0 todos)
  /** Model / reasoning effort the session runs with (device catalogue; absent = engine default). */
  model?: string
  effort?: string
  /** Who chose the title: default = placeholder, auto = first user message, engine = the CLI's own name, user = renamed by hand. */
  titleSource?: 'default' | 'auto' | 'user' | 'engine'
  /** Open approvals / questions this session is waiting on (badge in lists). */
  pendingCount?: number
  /** Active plan mode / engine mode / discovered slash commands. */
  planMode?: boolean
  modeId?: string
  availableModes?: AgentModeDecl[]
  commands?: SlashCommandDecl[]
  /** Sub-mode while running (or with persistent background monitors): foreground yielded to background tasks. */
  workingMode?: WorkingMode
  /** Currently live background tasks (monitors, background shells, workflows, background subagents). */
  backgroundTasks?: BackgroundTaskSummary[]
}

export interface ChatMsg {
  id: string
  role: 'user' | 'agent'
  sessionId?: string
  from?: 'you' | 'chief' | 'project_bot' // who sent a 'user'-role message into this session (Chief / Project Bot can message sessions)
  agentId?: string
  text: string
  at: string
  todoId?: string                   // the todo whose launch produced this message (first prompt)
  result?: boolean                  // marked as the session's "result" — written back to the todo
  executedOn?: { deviceId: string; summary: string }
  card?: { type: 'proposal'; inboxId: string } | { type: 'steps'; steps: { label: string; state: 'done' | 'running' | 'pending' }[] } | { type: 'write'; docTitle: string; docPath: string; summary: string }
}

export type ThemePref = 'system' | 'light' | 'dark'
export type AccentId = 'ink' | 'terracotta' | 'sage' | 'cobalt' | 'iris'

// Document-domain types live in @anywhereai/docs (packages/docs); re-exported so every existing import keeps working.
export type { SourceRef, CalEvent, TodoItem, TodoState, TodoApproval, TodoLaunchMode, TodoLaunchConfig, DocNode, Lang } from '../../../packages/docs/src/types.ts'
import type { SourceRef, TodoItem, CalEvent } from '../../../packages/docs/src/types.ts'

// MCP domain types (type-only re-export from protocol bridge — zero zod in main bundle).
export type {
  McpTransport, McpAuthType, McpOAuthMode, McpAuthStatus, McpConnectionStatus,
  McpSecretRowView, McpSecretRowInput, McpSingleSecretInput, McpServerCredentialsInput, McpServerCredentialsView,
  McpCachedTool, McpServerInfo, McpAuthConfig, McpServerView, McpServerSummary,
  McpServerCreate, McpServerPatch, McpParsedCandidate, McpParseResponse,
  McpAgentBinding, McpAgentBindingPut,
} from '../lib/api/protocol'

// Project domain types (type-only re-export from protocol bridge — zero zod in main bundle).
export type {
  Project, ProjectView, ProjectBoard, ProjectStats, ProjectStatus, ProjectPermission,
  ProjectAutonomyMode, ProjectPin, ProjectDocMode, ProjectStatusMeta,
  CreateProjectInput, PatchProjectInput, ProjectBotAction,
  CollectProjectSessionsInput, PatchSessionProjectInput,
} from '../lib/api/protocol'

export interface McpEligibleAgent {
  /** Raw wire agent ID required by MCP binding endpoints (e.g. 'chief' or 'ag_...'). */
  id: string
  /** UI-scoped agent ID (`${deviceId}:${id}` when deviceId is present). */
  uiId: string
  name: string
  kind: 'super' | 'server-bot'
  deviceId: string | null
  deviceName?: string
  online: boolean
  role?: string
  projectId?: string
  sessionId?: string
}
