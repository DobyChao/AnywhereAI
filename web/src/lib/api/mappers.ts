/**
 * Hub wire shapes -> the UI types in data/types.ts. Pure functions (no React, no zod), unit-tested by scripts/live-api.mjs.
 * Hub shapes: GET /devices, /agents, /sessions (server/core/src/http/server.ts); SessionMeta in packages/protocol/src/session.ts.
 */
import type {
  Agent, AgentPreferences, AgentState, Device, DeviceState, InboxItem, McpEligibleAgent, Platform,
  ProjectAutonomyMode, ProjectBoard, ProjectPermission, ProjectPin, ProjectStats, ProjectStatus, ProjectStatusMeta, ProjectView,
  Session, Task, TaskState, Tier,
} from '../../data/types'
import type {
  AgentDeliveryCapabilities, AgentModeDecl, AskMode, BackgroundTaskSummary, DeliveryMode,
  HumanPresenceMode, ProjectCodeWritePolicy, SessionMeta, SlashCommandDecl, TaskIntent, WorkingMode,
} from './protocol'
import { inboxItemKey, type InboxPending } from './inbox'
import { candidateCardsOf, failedTaskCandidatesOf, isAcceptanceActiveForUser, isAcceptanceStaleNoReply, type ExtractionInboxData } from './extraction'
import { filterEligibleMcpBots, type HubBotEntry } from './mcp'

const PLATFORMS: readonly Platform[] = ['macos', 'windows', 'linux', 'android', 'ios', 'web']
/** Tool tiers a device may declare in `node.hello`; anything else is dropped instead of being shown as a guess. */
const TIERS: readonly Tier[] = ['read', 'act', 'control', 'never']
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined)
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
const iso = (ms: number | undefined): string => new Date(ms ?? 0).toISOString()

export interface HubDeviceMeta {
  transport?: string
  sshHost?: string
  sshUser?: string
  relayedBy?: string
  remoteHostname?: string
  remoteHome?: string
  [k: string]: unknown
}
export interface HubAgent { id: string; deviceId: string; deviceName: string; deviceOnline: boolean; deviceMeta?: HubDeviceMeta; kind: string; name?: string; role?: string; instructions?: string | null; color?: string | null; botId?: string; botStatus?: 'active' | 'disabled' | 'deleted'; permissionMode?: 'read' | 'write' | 'full'; permissionModeId?: string | null; executionStance?: 'delegate_only' | 'hands_on' | 'readonly_mcp' | 'vault_mcp_only'; executionMode?: 'server' | 'local'; executorKind?: 'dsh-builtin' | 'local-cli' | 'acp' | 'external-mcp'; executorEngine?: 'dsh' | 'claude' | 'codex' | 'antigravity' | 'external' | 'other'; hostDeviceId?: string | null; hostAgentId?: string | null; primarySessionId?: string | null; runtimeHealth?: 'healthy' | 'degraded' | 'circuit_open'; followChiefConfig?: boolean; inheritedFromChief?: boolean; projectId?: string; state: string; loginHint?: string; loginCommand?: string; resumeCommand?: string; defaultModes?: AgentModeDecl[]; defaultPermission?: 'read' | 'write' | 'full'; preferences?: AgentPreferences; engine?: { runtime?: string; version?: string; model?: string }; capabilities?: { fork?: 'native' | 'snapshot' | 'none'; ask?: AskMode[]; compact?: boolean; steer?: boolean; queue?: { supported?: boolean; durable?: boolean }; commands?: boolean; skills?: boolean; planMode?: boolean; awaitingModel?: boolean }; delivery?: AgentDeliveryCapabilities }
/** `presence` / `tools` / `meta` are what the device declared in `node.hello` (GET /devices passes them through). */
export interface HubDevice { id: string; name: string; platform: string; createdAt: number; revoked: boolean; online: boolean; role?: 'device' | 'client'; clientKind?: string; appVersion?: string; lastUsedAt?: number; presence?: { state?: string; lastActivityAt?: number; focusApp?: string; battery?: number; active?: boolean } | null; tools?: { name?: string; tier?: string; description?: string }[]; agents: unknown[]; meta?: HubDeviceMeta }

/** Session fields the hub owns that are not part of the demo `Session` shape (data/types.ts belongs to the chat track). */
export type SessionTitleSource = 'default' | 'auto' | 'user' | 'engine'
export interface SessionExtras {
  model?: string
  effort?: string
  titleSource?: SessionTitleSource
  pendingCount?: number
  lastReadAt?: number
  lastUnreadAt?: number
  lastTurnReason?: 'done' | 'cancelled' | 'error' | 'overflow'
  planMode?: boolean
  modeId?: string
  availableModes?: AgentModeDecl[]
  commands?: SlashCommandDecl[]
  projectId?: string | null
  projectPin?: ProjectPin
  workingMode?: WorkingMode
  backgroundTasks?: BackgroundTaskSummary[]
  lastHumanTurnAt?: number | null
  humanLeaseUntil?: number | null
  humanPresenceMode?: HumanPresenceMode | null
  lastHumanStoppedAt?: number | null
}
export type MappedSession = Session & SessionExtras

/** Declared tools as the UI `Device` can hold them (`{name, tier}`); unknown/blank entries are dropped. */
export function mapTools(raw: unknown): { name: string; tier: Tier }[] {
  if (!Array.isArray(raw)) return []
  const out: { name: string; tier: Tier }[] = []
  for (const t of raw) {
    if (!isObj(t)) continue
    const name = str(t.name), tier = str(t.tier)
    if (!name || !tier || !(TIERS as readonly string[]).includes(tier)) continue
    out.push({ name, tier: tier as Tier })
  }
  return out
}

/** A revoked device is gone from the UI list (Settings keeps it out; the hub keeps it for audit). */
export function mapDevice(d: HubDevice): Device {
  const p = isObj(d.presence) ? d.presence : {}
  const presenceState = str(p.state)
  const state: DeviceState = !d.online ? 'offline' : presenceState === 'intermittent' ? 'intermittent' : 'online'
  const platform = (PLATFORMS as readonly string[]).includes(d.platform) ? (d.platform as Platform) : 'linux'
  return {
    id: d.id, name: d.name, platform, state, active: d.online && p.active === true,
    ...(num(p.battery) !== undefined ? { battery: num(p.battery)! } : {}),
    lastSeen: iso(num(p.lastActivityAt) ?? d.createdAt),    // the hub keeps no `last seen`; presence activity, else the pairing time
    ...(str(p.focusApp) ? { focusApp: str(p.focusApp)! } : {}),
    tools: mapTools(d.tools),                                 // declared in node.hello; [] = the device declared none
  }
}

const READINESS: Record<string, AgentState> = { ready: 'idle', busy: 'working', offline: 'offline', needs_login: 'blocked', unavailable: 'offline' }
/** Agent identifiers in the protocol are unique within a device. UI identifiers span devices. */
export const uiAgentId = (deviceId: string | null | undefined, agentId: string): string => deviceId ? `${deviceId}:${agentId}` : agentId
export const wireAgentId = (deviceId: string, uiId: string): string => uiId.startsWith(deviceId + ':') ? uiId.slice(deviceId.length + 1) : uiId
/** Resolve raw wire agent ID for MCP binding endpoints (never send `deviceId:agentId`). */
export const mcpWireAgentId = (agent: { id: string; deviceId?: string | null }): string =>
  agent.deviceId ? wireAgentId(agent.deviceId, agent.id) : agent.id

export type { HubBotEntry }
export function mapMcpEligibleAgents(bots: readonly HubBotEntry[], monitorAgentId?: string | null): McpEligibleAgent[] {
  return filterEligibleMcpBots(bots, monitorAgentId)
}
function parseAgentPreferences(raw: unknown): AgentPreferences | undefined {
  if (!isObj(raw)) return undefined
  const permRaw = str(raw.permissionMode)
  const permissionMode = permRaw === 'read' || permRaw === 'write' || permRaw === 'full' ? permRaw : undefined
  const modeId = str(raw.modeId)
  const model = str(raw.model)
  const effort = str(raw.effort)
  const updatedAt = num(raw.updatedAt)
  if (!permissionMode && !modeId && !model && !effort) return undefined
  return {
    ...(permissionMode ? { permissionMode } : {}),
    ...(modeId ? { modeId } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  }
}

export function deriveAgentDelivery(a: Pick<HubAgent, 'capabilities' | 'delivery'>): AgentDeliveryCapabilities {
  if (a.delivery && Array.isArray(a.delivery.modes)) {
    const askLive = a.delivery.askLive ?? (a.delivery.askModes ?? []).some((m) => m !== 'digest')
    return { ...a.delivery, askLive }
  }
  const interrupt = a.capabilities?.steer === true
  const queue = a.capabilities?.queue?.supported !== false
  const askModes: AskMode[] = []
  for (const m of a.capabilities?.ask ?? []) {
    if (!askModes.includes(m)) askModes.push(m)
  }
  if (!askModes.includes('digest')) askModes.push('digest')
  const askLive = askModes.some((m) => m !== 'digest')
  const modes: DeliveryMode[] = [
    ...(interrupt ? (['interrupt'] as const) : []),
    ...(queue ? (['queue'] as const) : []),
    'ask',
  ]
  return { modes, interrupt, queue, ask: true, askModes, askLive, stopAndSend: !interrupt }
}

export function mapAgent(a: HubAgent): Agent {
  const rt = a.engine?.runtime ?? 'agent'
  const kind: Agent['kind'] = a.kind === 'device-bot' ? 'device-bot' : a.kind === 'external' ? 'external' : a.kind === 'server-bot' ? 'server-bot' : a.kind === 'super' ? 'super' : 'cli'
  // Bots show their genuine duty/role (never a synthesized `<deviceName> <runtime> <version>` string).
  const isBotKind = kind === 'super' || kind === 'server-bot'
  const fallbackRole = isBotKind ? '' : [a.deviceName, rt, a.engine?.version].filter(Boolean).join(' ')
  const preferences = parseAgentPreferences(a.preferences)
  const permissionMode = a.permissionMode === 'read' || a.permissionMode === 'write' || a.permissionMode === 'full' ? a.permissionMode : undefined
  const defaultPermission = preferences?.permissionMode ?? permissionMode ?? a.defaultPermission
  const delivery = (a.delivery || a.capabilities) ? deriveAgentDelivery(a) : undefined
  return {
    id: uiAgentId(a.deviceId, a.id), name: a.name ?? rt, role: a.role ?? fallbackRole, kind, deviceId: a.deviceId, ...(a.deviceName ? { deviceName: a.deviceName } : {}),
    ...(a.projectId ? { projectId: a.projectId } : {}),
    // Older/partial `/agents` payloads omit deviceOnline; only an explicit false means offline.
    state: a.deviceOnline === false ? 'offline' : (READINESS[a.state] ?? 'idle'),
    ...(a.deviceOnline !== false && a.state === 'needs_login' ? { needsLogin: true } : {}),
    ...(str(a.loginHint) ? { loginHint: str(a.loginHint)! } : {}),
    ...(str(a.loginCommand) ? { loginCommand: str(a.loginCommand)! } : {}),
    ...(str(a.resumeCommand) ? { resumeCommand: str(a.resumeCommand)! } : {}),
    ...(defaultPermission ? { defaultPermission } : {}),
    ...(preferences ? { preferences } : {}),
    // Engine id (`claude`, `codex`, `dsh`, `antigravity`, …): the key into the native permission-mode table.
    ...(a.engine?.runtime ? { runtime: a.engine.runtime } : {}),
    // Display-only: the model the device says the agent currently runs. The *switchable* choices come from
    // `useAgentCatalog` (GET /agents/:id/catalog), never from this field.
    model: a.engine?.model ?? rt, tokensToday: 0, docScope: { read: '*', write: '' },
    ...(a.capabilities?.fork ? { fork: a.capabilities.fork } : {}),
    ...(a.capabilities?.compact !== undefined ? { compact: a.capabilities.compact } : {}),
    ...(a.capabilities?.steer !== undefined ? { steer: a.capabilities.steer } : {}),
    ...(delivery ? { askModes: delivery.askModes, delivery } : {}),
    ...(a.capabilities?.commands !== undefined ? { commands: a.capabilities.commands } : {}),
    ...(a.capabilities?.skills !== undefined ? { skills: a.capabilities.skills } : {}),
    ...(a.capabilities?.planMode !== undefined ? { planMode: a.capabilities.planMode } : {}),
    ...(a.capabilities?.awaitingModel === true ? { awaitingModel: true } : {}),
    ...(str(a.botId) ? { botId: str(a.botId)! } : {}),
    ...(a.botStatus ? { botStatus: a.botStatus } : {}),
    ...(permissionMode ? { permissionMode } : {}),
    ...(str(a.permissionModeId) ? { permissionModeId: str(a.permissionModeId)! } : {}),
    ...(a.executionStance === 'delegate_only' || a.executionStance === 'hands_on' || a.executionStance === 'readonly_mcp' || a.executionStance === 'vault_mcp_only'
      ? { executionStance: a.executionStance }
      : {}),
    ...(str(a.instructions) ? { instructions: str(a.instructions)! } : {}),
    ...(str(a.color) ? { color: str(a.color)! } : {}),
    ...(a.executionMode ? { executionMode: a.executionMode } : {}),
    ...(a.executorKind ? { executorKind: a.executorKind } : {}),
    ...(a.executorEngine ? { executorEngine: a.executorEngine } : {}),
    ...(a.hostDeviceId !== undefined ? { hostDeviceId: a.hostDeviceId } : {}),
    ...(a.hostAgentId !== undefined ? { hostAgentId: a.hostAgentId } : {}),
    ...(a.primarySessionId !== undefined ? { primarySessionId: a.primarySessionId } : {}),
    ...(a.runtimeHealth ? { runtimeHealth: a.runtimeHealth } : {}),
    ...(a.followChiefConfig !== undefined ? { followChiefConfig: a.followChiefConfig } : {}),
    ...(a.inheritedFromChief !== undefined ? { inheritedFromChief: a.inheritedFromChief } : {}),
  }
}

/** Hub session -> UI session. An untitled hub session maps to '' (the UI decides how to name it); new hub fields ride along. */
export function mapSession(s: SessionMeta): MappedSession {
  return {
    id: s.id, agentId: uiAgentId(s.deviceId, s.agentId), title: s.title ?? '', ...(s.cwd ? { cwd: s.cwd } : {}), ...(s.engineRef ? { engineRef: s.engineRef } : {}),
    noProject: s.noProject ?? false,
    ...(s.projectId !== undefined ? { projectId: s.projectId } : {}),
    ...(s.projectPin ? { projectPin: s.projectPin } : {}),
    state: s.state, startedBy: s.startedBy, writes: s.writes, permissionMode: s.permissionMode ?? (s.writes ? 'write' : 'read'), ...(s.taskId ? { taskId: s.taskId } : {}),
    ...(s.botId !== undefined ? { botId: s.botId } : {}),
    ...(s.executionMode ? { executionMode: s.executionMode } : {}),
    ...(s.executorKind ? { executorKind: s.executorKind } : {}),
    lastAt: iso(s.lastAt ?? s.createdAt),
    ...(typeof s.lastReadAt === 'number' && s.lastReadAt > 0 ? { lastReadAt: s.lastReadAt } : {}),
    ...(typeof s.lastUnreadAt === 'number' && Number.isFinite(s.lastUnreadAt) && s.lastUnreadAt >= 0 ? { lastUnreadAt: s.lastUnreadAt } : {}),
    ...(s.queued ? { queued: s.queued } : {}),
    ...(s.model ? { model: s.model } : {}), ...(s.effort ? { effort: s.effort } : {}),
    ...(s.titleSource ? { titleSource: s.titleSource } : {}), ...(typeof s.pendingCount === 'number' ? { pendingCount: s.pendingCount } : {}), ...(s.lastTurnReason ? { lastTurnReason: s.lastTurnReason } : {}),
    ...(s.privacy ? { privacy: s.privacy } : {}),
    ...(s.lastPreview && (!s.privacy || s.privacy === 'normal') ? { lastPreview: s.lastPreview } : {}),
    ...(s.planMode !== undefined ? { planMode: s.planMode } : {}),
    ...(s.modeId ? { modeId: s.modeId } : {}),
    ...(Array.isArray(s.availableModes) ? { availableModes: s.availableModes } : {}),
    ...(Array.isArray(s.commands) ? { commands: s.commands } : {}),
    ...(s.workingMode ? { workingMode: s.workingMode } : {}),
    ...(Array.isArray(s.backgroundTasks) && s.backgroundTasks.length > 0 ? { backgroundTasks: s.backgroundTasks } : {}),
    ...(s.lastHumanTurnAt !== undefined ? { lastHumanTurnAt: s.lastHumanTurnAt } : {}),
    ...(s.humanLeaseUntil !== undefined ? { humanLeaseUntil: s.humanLeaseUntil } : {}),
    ...(s.humanPresenceMode !== undefined ? { humanPresenceMode: s.humanPresenceMode } : {}),
    ...(s.lastHumanStoppedAt !== undefined ? { lastHumanStoppedAt: s.lastHumanStoppedAt } : {}),
  }
}

/** List filters: hub-internal fork and background worker sessions never reach the UI. */
export const visibleSession = (s: SessionMeta): boolean => s.kind !== 'ask-fork' && s.worker !== true

const TASK_STATES: readonly string[] = ['queued', 'running', 'paused', 'paused_by_human', 'manual', 'waiting_user', 'waiting_device', 'review', 'done', 'failed', 'cancelled']
const ACTIVE_SESSION_STATES = new Set<Session['state']>(['running', 'waiting_user', 'queued'])
const ACTIVE_TASK_STATES = new Set<TaskState>(['queued', 'running', 'waiting_user', 'waiting_device'])

export type MappedTask = Omit<Task, 'state'> & {
  state: TaskState | 'paused_by_human'
  sessionIds?: string[]
  ownerAgentId?: string
  parentTaskId?: string
  originSessionId?: string
  intent?: TaskIntent
  projectId?: string
  humanStoppedAt?: number
}

/** Core `Task` (GET /api/v1/tasks) -> UI `Task`. Malformed rows are dropped. */
export function mapTask(raw: unknown): MappedTask | null {
  if (!isObj(raw)) return null
  const id = str(raw.id), title = str(raw.title)
  if (!id || !title) return null
  const state = str(raw.state)
  if (!state || !TASK_STATES.includes(state)) return null
  const deviceId = str(raw.deviceId)
  const rawAgentId = typeof raw.agentId === 'string' ? raw.agentId : ''
  const agentId = deviceId && rawAgentId && !rawAgentId.startsWith(deviceId + ':') ? uiAgentId(deviceId, rawAgentId) : rawAgentId
  const startedAt = typeof raw.startedAt === 'string' && raw.startedAt
    ? raw.startedAt
    : iso(num(raw.startedAt))
  const doneWhen = Array.isArray(raw.doneWhen) ? raw.doneWhen.filter((x): x is string => typeof x === 'string' && x.length > 0) : []
  const sessionIds = Array.isArray(raw.sessionIds) ? raw.sessionIds.filter((x): x is string => typeof x === 'string' && x.length > 0) : undefined
  const intentRaw = str(raw.intent)
  const intent: TaskIntent | undefined = intentRaw === 'execute' || intentRaw === 'query' || intentRaw === 'sync' ? intentRaw : undefined
  return {
    id,
    title,
    goal: typeof raw.goal === 'string' ? raw.goal : '',
    state: state as MappedTask['state'],
    agentId,
    ...(deviceId ? { deviceId } : {}),
    ...(str(raw.proposalId) ? { proposalId: str(raw.proposalId)! } : {}),
    ...(num(raw.progress) !== undefined ? { progress: Math.max(0, Math.min(1, num(raw.progress)!)) } : {}),
    startedAt,
    doneWhen,
    ...(typeof raw.result === 'string' && raw.result ? { result: raw.result } : {}),
    ...(sessionIds?.length ? { sessionIds } : {}),
    ...(str(raw.ownerAgentId) ? { ownerAgentId: str(raw.ownerAgentId)! } : {}),
    ...(str(raw.parentTaskId) ? { parentTaskId: str(raw.parentTaskId)! } : {}),
    ...(str(raw.originSessionId) ? { originSessionId: str(raw.originSessionId)! } : {}),
    ...(intent ? { intent } : {}),
    ...(str(raw.projectId) ? { projectId: str(raw.projectId)! } : {}),
    ...(num(raw.humanStoppedAt) !== undefined ? { humanStoppedAt: num(raw.humanStoppedAt)! } : {}),
  }
}

export function parseTasks(raw: unknown): MappedTask[] {
  const list = Array.isArray(raw) ? raw : isObj(raw) && Array.isArray(raw.tasks) ? raw.tasks : null
  if (!list) return []
  const out: MappedTask[] = []
  for (const item of list) {
    const t = mapTask(item)
    if (t) out.push(t)
  }
  return out
}

/** Merge Core tasks with active non-archived live sessions so WidgetRunning & Console reflect all live work. */
export function mergeLiveTasks(tasks: readonly MappedTask[], sessions: readonly Session[], agents: readonly Agent[]): Task[] {
  const coveredSessions = new Set<string>()
  const coveredTaskIds = new Set<string>()
  for (const tk of tasks) {
    if (tk.state !== 'paused_by_human' && ACTIVE_TASK_STATES.has(tk.state)) {
      coveredTaskIds.add(tk.id)
      for (const sid of tk.sessionIds ?? []) coveredSessions.add(sid)
    }
  }
  const out: Task[] = tasks.map((tk) => (tk.state === 'paused_by_human' ? { ...tk, state: 'paused' } : tk as Task))
  for (const s of sessions) {
    if (s.state === 'archived' || !ACTIVE_SESSION_STATES.has(s.state)) continue
    if (coveredSessions.has(s.id) || (s.taskId && coveredTaskIds.has(s.taskId))) continue
    const agent = agents.find((a) => a.id === s.agentId)
    out.push({
      id: s.id,
      title: s.title?.trim() || agent?.name || s.id,
      goal: s.cwd ?? '',
      state: s.state === 'waiting_user' ? 'waiting_user' : s.state === 'queued' ? 'queued' : 'running',
      agentId: s.agentId,
      ...(agent?.deviceId ? { deviceId: agent.deviceId } : {}),
      startedAt: s.lastAt,
      doneWhen: [],
    })
  }
  return out
}

/** Derive live `agent.state` (`working` / `waiting_user` / `idle`) and `agent.doing` from active sessions & tasks. */
export function deriveLiveAgents(agents: readonly Agent[], sessions: readonly Session[], tasks: readonly Task[]): Agent[] {
  return agents.map((a) => {
    if (a.state === 'offline') return a
    const isBotAgent = a.kind === 'super' || a.kind === 'server-bot' || Boolean(a.botId)
    const botKey = a.botId ?? (a.kind === 'super' ? 'chief' : (a.deviceId ? wireAgentId(a.deviceId, a.id) : a.id))
    const agentSessions = sessions.filter((s) => {
      if (s.state === 'archived') return false
      if (isBotAgent) {
        return (Boolean(a.primarySessionId) && s.id === a.primarySessionId)
          || (Boolean(s.botId) && (s.botId === botKey || (a.kind === 'super' && s.botId === 'chief')))
          || s.agentId === a.id
      }
      return !s.botId && s.agentId === a.id
    })
    const agentTasks = tasks.filter((t) => {
      if (!ACTIVE_TASK_STATES.has(t.state)) return false
      if (t.agentId === a.id) return true
      if (isBotAgent) return t.agentId === botKey || (a.kind === 'super' && t.agentId === 'chief')
      return false
    })
    const waitSess = agentSessions.find((s) => s.state === 'waiting_user' || (s.pendingCount ?? 0) > 0)
    const waitTask = agentTasks.find((t) => t.state === 'waiting_user')
    if (waitSess || waitTask) {
      const doing = waitTask?.title || waitSess?.title?.trim() || a.doing
      return { ...a, state: 'waiting_user', ...(doing ? { doing } : {}) }
    }
    const workSess = agentSessions.find((s) => s.state === 'running' || s.state === 'queued')
    const workTask = agentTasks.find((t) => t.state === 'running' || t.state === 'queued' || t.state === 'waiting_device')
    if (workSess || workTask) {
      const doing = workTask?.title || workSess?.title?.trim() || a.doing
      return { ...a, state: 'working', ...(doing ? { doing } : {}) }
    }
    if (a.state === 'blocked') return a
    return { ...a, state: 'idle', doing: undefined }
  })
}

/** Combine live inbox pending approvals/questions + extraction proposals/candidates/acceptances into Home/Badge InboxItems. */
export function mapLiveInbox(pending: readonly InboxPending[], ext: ExtractionInboxData): InboxItem[] {
  const out: InboxItem[] = []
  for (const p of pending) {
    const at = iso(p.askedAt || 0)
    const agentId = p.deviceId && p.agentId ? uiAgentId(p.deviceId, p.agentId) : p.agentId
    out.push({
      id: `dec:${inboxItemKey(p)}`,
      kind: p.kind === 'question' ? 'question' : 'confirm',
      urgency: 'blocking',
      title: p.title?.trim() || p.action || p.detail || p.requestId,
      why: p.action ?? p.detail ?? '',
      impact: [],
      external: false,
      reversible: true,
      confidence: 'sure',
      source: { source: p.title?.trim() || p.agentId || 'session', at, quote: p.action ?? p.detail ?? '' },
      createdAt: at,
      agentId,
    })
  }
  for (const a of ext.acceptances.filter((x) => x.cardKind === 'blocker' && isAcceptanceActiveForUser(x))) {
    const at = iso(a.createdAt || 0)
    out.push({
      id: `acc:${a.id}`,
      kind: 'question',
      urgency: 'blocking',
      title: a.title?.trim() || a.actionNeeded?.trim() || a.context?.trim() || a.id,
      why: a.actionNeeded?.trim() || a.context?.trim() || '',
      impact: [],
      external: false,
      reversible: true,
      confidence: 'sure',
      source: { source: a.ownerName ?? a.projectName ?? 'Anywhere', at, quote: a.actionNeeded ?? a.context ?? '' },
      createdAt: at,
      agentId: a.ownerAgentId ?? '',
    })
  }
  for (const pr of ext.proposals) {
    const at = iso(pr.createdAt || 0)
    const agentId = pr.target.deviceId && pr.target.agentId ? uiAgentId(pr.target.deviceId, pr.target.agentId) : (pr.target.agentId ?? '')
    out.push({
      id: `prop:${pr.id}`,
      kind: 'proposal',
      urgency: pr.risk === 'high' ? 'blocking' : 'pending',
      title: pr.title,
      why: pr.goal || '',
      impact: pr.sideEffects.map((s) => s.detail).filter(Boolean),
      external: pr.sideEffects.some((s) => s.kind === 'external_send' || s.kind === 'spend' || s.kind === 'delete'),
      reversible: !pr.sideEffects.some((s) => s.kind === 'external_send' || s.kind === 'delete'),
      confidence: 'likely',
      source: { source: pr.target.agentId ?? 'anywhere', at, quote: pr.goal || '' },
      createdAt: at,
      agentId,
    })
  }
  for (const c of [...candidateCardsOf(ext), ...failedTaskCandidatesOf(ext)]) {
    const at = iso(c.createdAt || 0)
    out.push({
      id: `cand:${c.id}`,
      kind: 'suggestion',
      urgency: c.status === 'needs_review' ? 'blocking' : 'pending',
      title: c.title,
      why: c.decisionReason ?? c.evidence[0]?.quote ?? '',
      impact: [],
      external: false,
      reversible: true,
      confidence: c.confidence >= 0.8 ? 'sure' : c.confidence >= 0.5 ? 'likely' : 'unsure',
      source: { source: c.sourceId, at, quote: c.evidence[0]?.quote ?? '' },
      createdAt: at,
      agentId: '',
    })
  }
  for (const a of ext.acceptances.filter((x) => x.cardKind !== 'blocker' && isAcceptanceActiveForUser(x))) {
    const at = iso(a.createdAt || 0)
    out.push({
      id: `acc:${a.id}`,
      kind: 'confirm',
      urgency: isAcceptanceStaleNoReply(a) ? 'blocking' : 'pending',
      title: a.title?.trim() || a.summary?.trim() || a.proposalId || a.id,
      why: a.context?.trim() || a.summary?.trim() || '',
      impact: a.criteria ?? [],
      external: false,
      reversible: true,
      confidence: 'sure',
      source: { source: a.ownerName ?? a.projectName ?? a.proposalId ?? 'Anywhere', at, quote: a.summary ?? '' },
      createdAt: at,
      agentId: a.ownerAgentId ?? '',
    })
  }
  return out
}

const PROJECT_STATUSES: readonly ProjectStatus[] = ['active', 'paused', 'archived']
const PROJECT_PERMS: readonly ProjectPermission[] = ['read', 'write', 'full']
const PROJECT_AUTONOMY: readonly ProjectAutonomyMode[] = ['ask_all', 'auto_low_risk', 'auto_all']
const PROJECT_CODE_WRITE_POLICIES: readonly ProjectCodeWritePolicy[] = ['vault_only', 'repo_markdown', 'project_code']
const PROJECT_PINS: readonly ProjectPin[] = ['auto', 'manual', 'detached']
const PROJECT_TIERS = new Set(['none', 'read', 'act'])

function mapProjectStats(raw: unknown): ProjectStats | undefined {
  if (!isObj(raw)) return undefined
  return {
    totalSessions: Math.max(0, Math.trunc(num(raw.totalSessions) ?? 0)),
    runningSessions: Math.max(0, Math.trunc(num(raw.runningSessions) ?? 0)),
    waitingSessions: Math.max(0, Math.trunc(num(raw.waitingSessions) ?? 0)),
    pendingApprovals: Math.max(0, Math.trunc(num(raw.pendingApprovals) ?? 0)),
  }
}

function mapStatusMeta(raw: unknown): ProjectStatusMeta {
  if (!isObj(raw)) return {}
  const out: ProjectStatusMeta = {}
  if (typeof raw.focus === 'string') out.focus = raw.focus
  if (Array.isArray(raw.blockers)) out.blockers = raw.blockers.filter((x): x is string => typeof x === 'string')
  if (Array.isArray(raw.nextSteps)) out.nextSteps = raw.nextSteps.filter((x): x is string => typeof x === 'string')
  if (typeof raw.updatedBy === 'string') out.updatedBy = raw.updatedBy
  if (num(raw.updatedAt) !== undefined) out.updatedAt = num(raw.updatedAt)!
  return out
}

/** Defensive ProjectView mapper from Hub HTTP JSON. Drops malformed records cleanly. */
export function mapProjectView(raw: unknown): ProjectView | null {
  if (!isObj(raw)) return null
  const id = str(raw.id), name = str(raw.name), slug = str(raw.slug), deviceId = str(raw.deviceId), rootPath = str(raw.rootPath)
  if (!id || !name || !slug || !deviceId || !rootPath) return null
  const statusRaw = str(raw.status)
  const status: ProjectStatus = statusRaw && (PROJECT_STATUSES as readonly string[]).includes(statusRaw) ? (statusRaw as ProjectStatus) : 'active'
  const permRaw = str(raw.defaultPermission)
  const defaultPermission: ProjectPermission = permRaw && (PROJECT_PERMS as readonly string[]).includes(permRaw) ? (permRaw as ProjectPermission) : 'full'
  const autoRaw = str(raw.autonomyMode)
  const autonomyMode: ProjectAutonomyMode = autoRaw && (PROJECT_AUTONOMY as readonly string[]).includes(autoRaw) ? (autoRaw as ProjectAutonomyMode) : 'auto_low_risk'
  const cwpRaw = str(raw.codeWritePolicy) ?? str(raw.code_write_policy)
  const codeWritePolicy: ProjectCodeWritePolicy =
    cwpRaw && (PROJECT_CODE_WRITE_POLICIES as readonly string[]).includes(cwpRaw)
      ? (cwpRaw as ProjectCodeWritePolicy)
      : 'project_code'
  const botAgentId = str(raw.botAgentId) ?? null
  const stats = mapProjectStats(raw.stats)
  return {
    id,
    name,
    slug,
    description: typeof raw.description === 'string' ? raw.description : '',
    status,
    deviceId,
    rootPath,
    docPath: str(raw.docPath) ?? null,
    configDocPath: str(raw.configDocPath) ?? null,
    botAgentId,
    botDeviceId: str(raw.botDeviceId) ?? null,
    botSessionId: str(raw.botSessionId) ?? null,
    defaultAgentId: str(raw.defaultAgentId) ?? null,
    defaultPermission,
    defaultModeId: str(raw.defaultModeId) ?? null,
    defaultModel: str(raw.defaultModel) ?? null,
    defaultEffort: str(raw.defaultEffort) ?? null,
    routingHint: typeof raw.routingHint === 'string' ? raw.routingHint : '',
    autonomyMode,
    codeWritePolicy,
    statusSummary: typeof raw.statusSummary === 'string' ? raw.statusSummary : '',
    statusMeta: mapStatusMeta(raw.statusMeta),
    createdAt: num(raw.createdAt) ?? 0,
    updatedAt: num(raw.updatedAt) ?? 0,
    archivedAt: num(raw.archivedAt) ?? null,
    ...(str(raw.deviceName) ? { deviceName: str(raw.deviceName)! } : {}),
    ...(typeof raw.deviceOnline === 'boolean' ? { deviceOnline: raw.deviceOnline } : {}),
    hasBot: typeof raw.hasBot === 'boolean' ? raw.hasBot : Boolean(botAgentId),
    ...(stats ? { stats } : {}),
  }
}

export function parseProjectsResponse(raw: unknown): ProjectView[] {
  const list = Array.isArray(raw) ? raw : isObj(raw) && Array.isArray(raw.projects) ? raw.projects : null
  if (!list) return []
  const out: ProjectView[] = []
  for (const item of list) {
    const p = mapProjectView(item)
    if (p) out.push(p)
  }
  return out
}

export function mapProjectBoard(raw: unknown): ProjectBoard | null {
  if (!isObj(raw)) return null
  const project = mapProjectView(raw.project)
  if (!project) return null
  const tierRaw = str(raw.effectiveTier)
  const effectiveTier = (tierRaw && PROJECT_TIERS.has(tierRaw) ? tierRaw : 'none') as ProjectBoard['effectiveTier']
  const agents = Array.isArray(raw.agents)
    ? raw.agents.flatMap((a) => {
        if (!isObj(a)) return []
        const id = str(a.id), kind = str(a.kind)
        if (!id || !kind) return []
        return [{ id, kind, ...(str(a.name) ? { name: str(a.name)! } : {}), ...(str(a.state) ? { state: str(a.state)! } : {}) }]
      })
    : []
  const sessions = Array.isArray(raw.sessions)
    ? raw.sessions.flatMap((s) => {
        if (!isObj(s)) return []
        const id = str(s.id), agentId = str(s.agentId)
        if (!id || !agentId) return []
        const pinRaw = str(s.projectPin)
        const projectPin: ProjectPin = pinRaw && (PROJECT_PINS as readonly string[]).includes(pinRaw) ? (pinRaw as ProjectPin) : 'auto'
        return [{
          id,
          agentId,
          title: typeof s.title === 'string' ? s.title : '',
          cwd: str(s.cwd) ?? null,
          state: str(s.state) ?? 'idle',
          writes: s.writes === true,
          lastAt: num(s.lastAt) ?? 0,
          pendingCount: Math.max(0, Math.trunc(num(s.pendingCount) ?? 0)),
          projectPin,
        }]
      })
    : []
  const waitingApprovals = Array.isArray(raw.waitingApprovals)
    ? raw.waitingApprovals.flatMap((w) => {
        if (!isObj(w)) return []
        const sessionId = str(w.sessionId), requestId = str(w.requestId), kind = str(w.kind)
        if (!sessionId || !requestId || !kind) return []
        return [{
          sessionId,
          requestId,
          kind,
          ...(str(w.title) ? { title: str(w.title)! } : {}),
          ...(str(w.action) ? { action: str(w.action)! } : {}),
          ...(str(w.detail) ? { detail: str(w.detail)! } : {}),
          askedAt: num(w.askedAt) ?? 0,
        }]
      })
    : []
  const docRaw = isObj(raw.docOverview) ? raw.docOverview : {}
  return {
    project,
    deviceOnline: raw.deviceOnline === true,
    effectiveTier,
    agents,
    sessions,
    waitingApprovals,
    docOverview: {
      path: str(docRaw.path) ?? null,
      exists: docRaw.exists === true,
      ...(num(docRaw.revision) !== undefined ? { revision: num(docRaw.revision)! } : {}),
      ...(typeof docRaw.summary === 'string' ? { summary: docRaw.summary } : {}),
      ...(num(docRaw.openTodos) !== undefined ? { openTodos: num(docRaw.openTodos)! } : {}),
      ...(typeof docRaw.redacted === 'boolean' ? { redacted: docRaw.redacted } : {}),
    },
  }
}
