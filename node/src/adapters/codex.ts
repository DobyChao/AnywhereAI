/**
 * Codex approval-capable adapter via `codex app-server --listen stdio://` (JSON-RPC, one process multiplexing threads).
 * Server-initiated approval requests (`item/commandExecution/requestApproval`, `item/fileChange/requestApproval`,
 * `execCommandApproval`, `patchApproval`) become protocol `app_request`s with the runtime's real `availableDecisions`,
 * and the answer is returned as the JSON-RPC response `{decision}`.
 *
 * Ported (TypeScript) from DS-Bot ds-bot/src/host/local-agents/codex.js — Apache-2.0, Copyright DS-Bot contributors;
 * see NOTICE. Changes: protocol draft events with `source`, per-session platform id, decision mapping to
 * allow_once / allow_always / deny, `thread/list` for discovery, typed. The DS-Bot MCP bridge parts are dropped.
 */
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { boundText, canonicalizeToolStart, classifyFailure, DEFAULT_TOOL_OUTPUT_MAX_BYTES, deriveDiffs, tierForNativeMode, type AgentCapabilities, type AgentModeDecl, type CommandScope, type InputOrigin, type SessionEventDraft, type SlashCommandDecl } from '@anywhereai/protocol'
import { findExecutable, probeVersion } from './env.ts'
import { DraftEmitter } from './emitter.ts'
import { clampChars } from '../link/sanitize.ts'
import { CodexStreamProjection } from './codex-stream.ts'
import type { JsonRpcPeer } from './jsonrpc.ts'
import { CodexSharedServerPool, type PooledCodexServer } from './codex-pool.ts'
import type { ProviderOwnershipJournal } from '../runtime/ownership-journal.ts'
import type { AgentAdapter, OpenOptions, AnswerInput, AdapterSession, DetectResult, ModelInfo, LaunchSpec, LiveCapabilitySnapshot, EngineSessionMeta, SideAskOptions, SideAskResult, CatalogInfo, SubagentListOutcome, RemoteSpawnTransport, LocalAttachment, CommandListResult, ConfigureSessionOptions, ExecuteCommandOptions, ExecuteCommandResult, ForkOptions } from './types.ts'
import { evaluateBotToolPermission, extractNonMcpNativeTools, resolveBotWorkingDir, type ResolvedBotRuntime } from '../bot-executor-isolation.ts'
import { stripLocalAttachments } from '../attachments.ts'

export interface CodexSkillEntry {
  name: string
  description: string
  shortDescription?: string | undefined
  interface?: { displayName?: string | undefined; shortDescription?: string | undefined } | undefined
  path: string
  scope?: string | undefined
  pluginId?: string | null | undefined
}

export const CODEX_NATIVE_COMMANDS: readonly SlashCommandDecl[] = [
  { name: 'plan', description: 'Toggle or enter Codex plan collaboration mode', argumentHint: '[on|off|<task>]', source: 'native', scope: 'builtin', modeAction: 'plan' },
  { name: 'compact', description: 'Compact thread context history', source: 'native', scope: 'builtin', modeAction: 'compact' },
  { name: 'review', description: 'Review changes in this repository', argumentHint: '[--base <branch> | --commit <sha> | <instructions>]', source: 'native', scope: 'builtin', modeAction: 'review' },
  { name: 'model', description: 'Switch or inspect the active Codex model', argumentHint: '[<model>]', source: 'native', scope: 'builtin' },
  { name: 'effort', description: 'Set reasoning effort level', argumentHint: '<low|medium|high|xhigh|max>', source: 'native', scope: 'builtin' },
  { name: 'rename', description: 'Rename the current session', argumentHint: '<title>', source: 'native', scope: 'builtin' },
  { name: 'mcp', description: 'Inspect configured MCP servers', source: 'native', scope: 'builtin' },
  { name: 'status', description: 'Show current session model, mode, and usage', source: 'native', scope: 'builtin', aliases: ['usage'] },
]

function mapCodexScope(rawScope: unknown, pluginId: unknown): CommandScope | undefined {
  if (typeof pluginId === 'string' && pluginId !== '') return 'plugin'
  if (rawScope === 'repo' || rawScope === 'project') return 'project'
  if (rawScope === 'user') return 'user'
  if (rawScope === 'system' || rawScope === 'admin' || rawScope === 'builtin') return 'builtin'
  return undefined
}

export function buildCodexUserInputs(
  text: string,
  attachments?: readonly LocalAttachment[],
  skills?: readonly CodexSkillEntry[],
): Array<Record<string, unknown>> {
  let enriched = text
  const skillInputs: Array<Record<string, unknown>> = []
  if (skills && skills.length > 0) {
    const trimmed = text.trimStart()
    const match = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(trimmed)
    if (match) {
      const cmdName = match[1]!
      const rest = (match[2] ?? '').trim()
      const skill = skills.find((s) => s.name === cmdName && s.path)
      if (skill) {
        skillInputs.push({ type: 'skill', name: skill.name, path: skill.path })
        enriched = rest || `Use the $${skill.name} skill.`
      }
    }
  }
  const images: Array<Record<string, unknown>> = []
  for (const att of attachments ?? []) {
    const isImg = att.kind === 'image' || att.mediaType?.toLowerCase().startsWith('image/') === true
    if (isImg && att.localPath) {
      images.push({ type: 'localImage', path: att.localPath })
      const note = `[Attached image: ${att.name} at ${att.localPath}]`
      enriched = enriched ? `${enriched}\n${note}` : note
    } else {
      const note = att.localPath ? `[Attached file: ${att.name} at ${att.localPath}]` : `[Attached file: ${att.name}]`
      enriched = enriched ? `${enriched}\n${note}` : note
    }
  }
  const input: Array<Record<string, unknown>> = [...skillInputs]
  if (enriched !== '' || (images.length === 0 && skillInputs.length === 0)) {
    input.push({ type: 'text', text: enriched, text_elements: [] })
  }
  input.push(...images)
  return input
}

const SANDBOX = { read: 'read-only', write: 'workspace-write', full: 'danger-full-access' } as const

type CodexPermissionModeId = 'read-only' | 'workspace-write' | 'danger-full-access'

const CODEX_PERMISSION_PROFILES: Record<CodexPermissionModeId, {
  sandbox: CodexPermissionModeId
  approvalPolicy: 'on-request' | 'never'
  label: string
  description: string
}> = {
  'read-only': {
    sandbox: 'read-only',
    approvalPolicy: 'on-request',
    label: 'Read Only',
    description: 'Read-only sandbox; file edits and shell mutations are blocked',
  },
  'workspace-write': {
    sandbox: 'workspace-write',
    approvalPolicy: 'on-request',
    label: 'Workspace Write',
    description: 'Write inside the workspace; wider actions require approval',
  },
  'danger-full-access': {
    sandbox: 'danger-full-access',
    approvalPolicy: 'never',
    label: 'Full Access',
    description: 'Full file access without approval prompts',
  },
}

const CODEX_PERMISSION_ORDER: readonly CodexPermissionModeId[] = ['read-only', 'workspace-write', 'danger-full-access']

function mapCodexPermissionProfileId(raw: unknown): CodexPermissionModeId | undefined {
  if (typeof raw !== 'string') return undefined
  const clean = raw.trim().replace(/^:+/, '')
  if (clean === 'read-only') return 'read-only'
  if (clean === 'workspace' || clean === 'workspace-write') return 'workspace-write'
  if (clean === 'danger-full-access') return 'danger-full-access'
  return undefined
}

function isCodexPermissionModeId(raw: unknown): raw is CodexPermissionModeId {
  return raw === 'read-only' || raw === 'workspace-write' || raw === 'danger-full-access'
}

/**
 * The argument object a tool item carries, verbatim. The real item types keep their arguments in different fields
 * (`item/started` commandExecution carries `command`/`cwd`; mcpToolCall carries `arguments`); the whole item is NEVER
 * used as the input (that produced `{id,type,...}` in the UI). Undefined = the runtime has not published arguments yet.
 */
export function toolItemInput(item: Record<string, unknown>): string | undefined {
  const args = item.arguments
  if (args !== undefined && args !== null) {
    let raw: string
    if (typeof args === 'string') {
      raw = args
    } else {
      try { raw = JSON.stringify(args) ?? '' } catch { raw = String(args) }
    }
    if (!raw || raw === '{}' || raw === 'null') return undefined
    return boundText(raw, DEFAULT_TOOL_OUTPUT_MAX_BYTES, { mode: 'head' }).text
  }
  const picked: Record<string, unknown> = {}
  for (const key of ['command', 'cmd', 'cwd', 'path', 'file_path', 'grantRoot', 'query', 'pattern', 'url', 'server', 'tool']) {
    if (item[key] !== undefined && item[key] !== null) picked[key] = item[key]
  }
  if (Object.keys(picked).length === 0) return undefined
  let raw: string
  try { raw = JSON.stringify(picked) } catch { raw = String(picked) }
  return boundText(raw, DEFAULT_TOOL_OUTPUT_MAX_BYTES, { mode: 'head' }).text
}

/**
 * Server requests verified against the real `codex app-server generate-ts` (codex-cli 0.167.0-alpha.3.2, see test/fixtures/codex-real):
 *  - `item/commandExecution/requestApproval`, `item/fileChange/requestApproval`: answer `{decision}` with accept | acceptForSession | decline | cancel;
 *  - legacy `execCommandApproval`, `applyPatchApproval` (NOT `patchApproval`): answer `{decision}` of ReviewDecision (approved | approved_for_session | denied{rejection} | abort);
 *  - `item/permissions/requestApproval`: answer `{permissions, scope}`; `item/tool/requestUserInput`: answer `{answers:{id:{answers:[..]}}}`.
 *  - `mcpServer/elicitation/request` (codex 0.171+, MCP server asks the client): answer `{action, content:null, _meta:null}`.
 * The real params carry NO `availableDecisions`; options are therefore synthesised from the method's documented decision enum.
 */
const NEW_APPROVALS = new Set(['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'])
const LEGACY_APPROVALS = new Set(['execCommandApproval', 'applyPatchApproval', 'patchApproval'])
const PERMISSIONS = 'item/permissions/requestApproval'
const USER_INPUT = 'item/tool/requestUserInput'
const ELICITATION = 'mcpServer/elicitation/request'
const DYNAMIC_TOOL = 'item/tool/call'

/**
 * Codex only exposes the native `request_user_input` tool when this feature flag is on (`codex features list`:
 * `default_mode_request_user_input`, under development / off by default). Codex's own app enables it; without it a
 * question never reaches `item/tool/requestUserInput`, so the platform can only render the model's prose. Same flag on
 * every app-server we spawn; a caller may still override it in `spec.args`.
 */
const CODEX_FEATURE_ARGS = ['-c', 'features.default_mode_request_user_input=true']

function kindOfDecision(d: string): 'allow_once' | 'allow_always' | 'deny' {
  if (d === 'accept' || d === 'approved' || d === 'acceptOnce') return 'allow_once'
  if (d === 'acceptForSession' || d === 'approved_for_session' || d === 'acceptAlways') return 'allow_always'
  return 'deny'
}

/** The wire value of a ReviewDecision/CommandExecutionApprovalDecision id (`denied` needs its `{rejection}` payload). */
function nativeDecision(id: string, reason?: string): unknown { return id === 'denied' ? { denied: { rejection: reason?.trim() ? `Denied by the user: ${reason.trim()}` : 'Denied by the user from AnywhereAI' } } : id }

/** Deny/empty answer for a server request nobody can answer (side thread, closed session): never leaves Codex waiting. */
function refusalFor(method: string): unknown {
  if (NEW_APPROVALS.has(method)) return { decision: 'decline' }
  if (LEGACY_APPROVALS.has(method)) return { decision: 'abort' }
  if (method === PERMISSIONS) return { permissions: {}, scope: 'turn' }
  if (method === USER_INPUT) return { answers: {} }
  return undefined
}

const SIDE_RULES = 'This is a read-only side question about the conversation so far. Answer ONLY from the conversation history/snapshot. Do NOT call any tool, run any command or edit any file. Reply with plain text only.'

const MAX_UNROUTED_FRAMES = 512
const UNROUTED_TTL_MS = 30_000
const MAX_RETIRED_THREADS = 2_048

const nonEmptyStr = (v: unknown): string | undefined => typeof v === 'string' && v.trim() !== '' ? v : undefined
const recOf = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined

/** Codex may report root thread activity as `subAgentActivity` with `agentPath: '/root'`; never treat root as a child. */
export function isCodexRootAgentPath(agentPath: unknown): boolean {
  if (typeof agentPath !== 'string') return false
  const segs = agentPath.split('/').map((s) => s.trim()).filter(Boolean)
  return segs.length === 1 && segs[0] === 'root'
}

export interface CodexSubagentThreadMeta {
  parentThreadId: string
  name?: string
}

/**
 * Authoritative subagent identification from a Codex `Thread` payload (`thread/started` or `thread/list`).
 * Follows the real `codex app-server` v2 schema (`Thread.ts` / `SubAgentSource.ts`) and Orca's shared-server router:
 *  - Only threads with an explicit parent (`source.subAgent.thread_spawn.parent_thread_id` or `parentThreadId`) are subagents.
 *  - Internal Codex threads (`compact`, `review`, `memory_consolidation`, `other`, `internal`), `ephemeral: true` side threads
 *    (e.g. `suggestTitle` / `askSide`), regular `appServer` root threads, and forked roots (`forkedFromId`) are NEVER subagents.
 */
export function codexSubagentMetaFromThread(th: Record<string, unknown>): CodexSubagentThreadMeta | undefined {
  // Ephemeral side threads (`suggestTitle`/`askSide`) and forked conversations are root/side threads, never subagents.
  if (th.ephemeral === true) return undefined
  if (nonEmptyStr(th.forkedFromId) !== undefined) return undefined
  const src = recOf(th.source)
  if (src !== undefined) {
    if ('internal' in src) return undefined
    const sub = src.subAgent ?? src.subagent
    if (sub !== undefined) {
      const subObj = recOf(sub)
      const spawn = recOf(subObj?.thread_spawn) ?? recOf(subObj?.threadSpawn)
      if (spawn === undefined) return undefined // compact / review / memory_consolidation / other
      const parentThreadId = nonEmptyStr(spawn.parent_thread_id) ?? nonEmptyStr(spawn.parentThreadId) ?? nonEmptyStr(th.parentThreadId) ?? nonEmptyStr(th.parent_thread_id)
      if (parentThreadId === undefined) return undefined
      const name =
        nonEmptyStr(spawn.agent_path) ?? nonEmptyStr(spawn.agentPath)
        ?? nonEmptyStr(spawn.agent_nickname) ?? nonEmptyStr(spawn.agentNickname)
        ?? nonEmptyStr(th.agentNickname) ?? nonEmptyStr(th.agent_nickname)
        ?? nonEmptyStr(spawn.agent_role) ?? nonEmptyStr(spawn.agentRole)
        ?? nonEmptyStr(th.agentRole) ?? nonEmptyStr(th.agent_role)
      return { parentThreadId, ...(name !== undefined ? { name } : {}) }
    }
  }
  const parentThreadId = nonEmptyStr(th.parentThreadId)
  if (parentThreadId === undefined) return undefined
  const name = nonEmptyStr(th.agentNickname) ?? nonEmptyStr(th.agentRole)
  return { parentThreadId, ...(name !== undefined ? { name } : {}) }
}

interface Thread { session: CodexSession; threadId: string | undefined }

interface ChildCatalogEntry {
  name?: string
  parentId: string
  depth: number
  status: 'running' | 'done' | 'failed' | 'stopped'
}

export interface CodexCompletedTurn {
  id: string
  startedAtMs?: number | undefined
  completedAtMs?: number | undefined
  status?: string | undefined
}

const UUIDV7_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

/** Extract the 48-bit Unix epoch ms embedded in a Codex UUIDv7 turn id, when present. */
export function parseCodexUuidV7Ms(id: string): number | undefined {
  if (!UUIDV7_RE.test(id)) return undefined
  const ms = Number.parseInt(id.slice(0, 8) + id.slice(9, 13), 16)
  return Number.isSafeInteger(ms) && ms > 0 ? ms : undefined
}

function normalizeCodexEpochMs(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return undefined
  return raw < 1e12 ? Math.trunc(raw * 1000) : Math.trunc(raw)
}

/**
 * Resolve the inclusive Codex `lastTurnId` for a node-level fork from chronologically ordered completed turns.
 * Prefers exact 1-based ordinal match when Hub completed-turn count matches Codex's completed turns (immune to
 * clock skew and 1-second timestamp granularity), falling back to enclosing-turn timestamp matching.
 */
export function resolveCodexForkTurnId(
  completedTurns: readonly CodexCompletedTurn[],
  opts?: ForkOptions,
): string | undefined {
  if (completedTurns.length === 0 || !opts) return undefined
  if (
    opts.upToTurn !== undefined
    && opts.totalCompletedTurns !== undefined
    && opts.totalCompletedTurns === completedTurns.length
    && opts.upToTurn >= 1
    && opts.upToTurn <= completedTurns.length
  ) {
    return completedTurns[opts.upToTurn - 1]!.id
  }
  if (opts.upToAt !== undefined) {
    let selected = -1
    let tiedCount = 0
    for (let i = 0; i < completedTurns.length; i++) {
      const turn = completedTurns[i]!
      const startMs = turn.startedAtMs ?? parseCodexUuidV7Ms(turn.id)
      const endMs = turn.completedAtMs
      if (startMs !== undefined && startMs <= opts.upToAt) {
        if (selected >= 0 && completedTurns[selected]!.startedAtMs === startMs) tiedCount += 1
        else tiedCount = 0
        selected = i
      } else if (startMs === undefined && endMs !== undefined && endMs <= opts.upToAt) {
        selected = i
        tiedCount = 0
      }
    }
    if (tiedCount > 0 && opts.upToTurn !== undefined && opts.upToTurn >= 1 && opts.upToTurn <= completedTurns.length) {
      return completedTurns[opts.upToTurn - 1]!.id
    }
    if (selected >= 0) return completedTurns[selected]!.id
  }
  if (opts.upToTurn !== undefined && opts.upToTurn >= 1 && opts.upToTurn <= completedTurns.length) {
    return completedTurns[opts.upToTurn - 1]!.id
  }
  return undefined
}

class CodexSession implements AdapterSession {
  /** Pending legacy approvals whose `denied` answer carries a `rejection` text (the user's reply goes there). */
  readonly rejectWithReason = new Set<string>()
  takesAnswerMessage(requestId: string, denied: boolean): boolean { return denied && this.rejectWithReason.has(requestId) }
  readonly sessionId: string
  readonly emitter: DraftEmitter
  threadId: string | undefined
  /** Working directory of this thread (children inherit it for the sub-agent card). */
  cwd: string | undefined
  turnId: string | undefined
  notifiedTurnId: string | undefined
  lastCompletedTurnId: string | undefined
  turnStartedAtMs: number | undefined
  /** Chronological completed turns observed in this live process (exact local clock timestamps for middle-node fork). */
  readonly completedTurns: CodexCompletedTurn[] = []
  dead = false
  readonly pending = new Map<string, (input: AnswerInput | undefined) => void>()
  /** Live background subagent child thread IDs owned by this root session. */
  readonly tasks = new Set<string>()
  /** In-flight foreground tool item IDs for the current turn (cleared on `turn/completed`). */
  readonly activeCalls = new Set<string>()
  /** Tool calls already announced by `tool_call_started` (a late subscriber that only sees `item/completed` still gets one). */
  readonly announced = new Set<string>()
  /** Async `request_user_input_async` prompts already surfaced as a platform question (Codex puts them on the agentMessage item). */
  readonly asyncAsked = new Set<string>()
  readonly content = new CodexStreamProjection()
  /** Children ever seen for this thread tree (survives child completion): the read-only catalog behind `node.subagent.list`. */
  readonly childCatalog = new Map<string, ChildCatalogEntry>()
  model: string | undefined
  effort: string | undefined
  planMode = false
  modeId: string | undefined
  lastPermissionModeId: CodexPermissionModeId | undefined
  pendingSettingsUpdates = 0
  /** Sub-agent lane: this session shares its parent's emitter and tags every event with its nested `agentPath`. */
  readonly childOf: CodexSession | undefined
  /** The synthetic parent-side "spawn subagent" tool row that owns this child lane. */
  spawnCallId: string | undefined
  spawnEnded = false
  taskEnded = false
  readonly agentPath: readonly string[]
  server: PooledCodexServer | undefined
  /** Isolated per-Bot runtime configuration: dedicated CODEX_HOME, strict MCP allowlist, and sensitive-path guards on approvals. */
  botRuntime: ResolvedBotRuntime | undefined
  private readonly host: CodexHost
  private readonly idWaiters: Array<(id: string | undefined) => void> = []
  private idleTimer: NodeJS.Timeout | undefined
  private readonly idleMs: number
  private promptInFlight = false
  private cancelPendingStart = false

  constructor(sessionId: string, host: CodexHost, idleMs: number, opts: { emitter?: DraftEmitter; path?: readonly string[]; childOf?: CodexSession } = {}) {
    this.sessionId = sessionId
    this.emitter = opts.emitter ?? new DraftEmitter(sessionId, Date.now, { bufferEarly: true })
    this.agentPath = opts.path ?? []
    this.childOf = opts.childOf
    this.host = host
    this.idleMs = idleMs
  }
  rootSession(): CodexSession {
    let cur: CodexSession = this
    while (cur.childOf !== undefined) cur = cur.childOf
    return cur
  }
  /** Emit into this lane (the root lane has an empty path; a child lane carries its full nested thread path). */
  emit(body: { kind: string; [k: string]: unknown }): SessionEventDraft { return this.emitter.emit(body, this.agentPath) }
  engineRef(): string | undefined { return this.threadId }
  lastTurnId(): string | undefined { return this.lastCompletedTurnId }
  whenEngineRef(): Promise<string | undefined> {
    if (this.threadId !== undefined) return Promise.resolve(this.threadId)
    if (this.dead) return Promise.resolve(undefined)
    return new Promise((r) => { this.idWaiters.push(r) })
  }
  setThread(id: string): void { this.threadId = id; for (const r of this.idWaiters.splice(0)) r(id) }
  state(): 'idle' | 'running' | 'closed' { return this.dead ? 'closed' : (this.turnId !== undefined || this.promptInFlight) ? 'running' : 'idle' }
  canSteer(): boolean { return this.turnId !== undefined && !this.dead }
  activeTasks(): number { return this.tasks.size }
  pendingRequests(): number { return this.pending.size }
  onEvent(cb: (d: SessionEventDraft) => void): () => void { return this.emitter.onEvent(cb) }

  async prompt(inputId: string, text: string, origin?: InputOrigin, attachments?: readonly LocalAttachment[]): Promise<void> {
    if (this.dead) throw new Error('Codex session is closed')
    clearTimeout(this.idleTimer)
    const trimmed = text.trim()
    const planMatch = /^\/plan(?:\s+([\s\S]+))?$/i.exec(trimmed)
    let promptText = text
    this.promptInFlight = true
    this.cancelPendingStart = false
    let interruptTurnId: string | undefined
    try {
      if (planMatch) {
        const arg = (planMatch[1] ?? '').trim()
        if (!arg || /^(on|off|enter|exit|true|false)$/i.test(arg)) {
          const nextPlan = !arg ? !this.planMode : /^(on|enter|true)$/i.test(arg)
          const wireAtts = stripLocalAttachments(attachments)
          this.emit({ kind: 'user_message', input: text, inputId, evidence: 'acknowledged', ...(origin ? { origin } : {}), ...(wireAtts ? { attachments: wireAtts } : {}) })
          this.emit({ kind: 'turn_started' })
          await this.host.applyCollaborationMode(this, nextPlan ? 'plan' : 'default')
          this.emit({ kind: 'text_delta', text: nextPlan ? 'Plan mode enabled.' : 'Plan mode disabled.' })
          this.emit({ kind: 'turn_ended', outcome: { kind: 'completed' } })
          this.scheduleIdle()
          return
        }
        await this.host.applyCollaborationMode(this, 'plan')
        if (this.cancelPendingStart) {
          this.cancelPendingStart = false
          this.scheduleIdle()
          return
        }
        promptText = arg
      }
      if (this.model !== undefined) this.emit({ kind: 'model', model: this.model })
      const wireAtts = stripLocalAttachments(attachments)
      this.emit({ kind: 'user_message', input: text, inputId, evidence: 'acknowledged', ...(origin ? { origin } : {}), ...(wireAtts ? { attachments: wireAtts } : {}) })
      const skills = promptText.trimStart().startsWith('/') ? await this.host.listSkills(this.cwd) : undefined
      const collab = this.planMode || this.modeId !== undefined
        ? await this.host.buildCollaborationMode(this, this.planMode ? 'plan' : 'default')
        : undefined
      if (this.cancelPendingStart) {
        this.cancelPendingStart = false
        this.emit({ kind: 'turn_started' })
        this.emit({ kind: 'turn_ended', outcome: { kind: 'aborted' } })
        this.scheduleIdle()
        return
      }
      const reply = (await this.host.peer(this).request('turn/start', {
        threadId: this.threadId, input: buildCodexUserInputs(promptText, attachments, skills),
        // Effort is a per-turn override in the real TurnStartParams; the model is fixed by the thread.
        ...(this.effort !== undefined ? { effort: this.effort } : {}),
        ...(collab !== undefined ? { collaborationMode: collab } : {}),
      }, { timeout: 0 })) as { turn?: { id?: string }; id?: string } | undefined
      const id = reply?.turn?.id ?? reply?.id
      if (id !== undefined && !this.host.completed.has(id)) {
        // Assign `turnId` before `finally` clears `promptInFlight` so `state()` never dips to 'idle' mid-turn.
        this.turnId = id
        if (this.cancelPendingStart) {
          this.cancelPendingStart = false
          interruptTurnId = id
        }
      } else {
        this.cancelPendingStart = false
      }
    } finally {
      this.promptInFlight = false
    }
    if (interruptTurnId !== undefined) {
      await this.host.peer(this).request('turn/interrupt', { threadId: this.threadId, turnId: interruptTurnId }, { timeout: 5_000 }).catch(() => undefined)
    }
  }
  async steer(inputId: string, text: string, origin?: InputOrigin, attachments?: readonly LocalAttachment[]): Promise<boolean> {
    if (this.turnId === undefined) return false
    try {
      const skills = text.trimStart().startsWith('/') ? await this.host.listSkills(this.cwd) : undefined
      await this.host.peer(this).request('turn/steer', { threadId: this.threadId, expectedTurnId: this.turnId, input: buildCodexUserInputs(text, attachments, skills) }, { timeout: 15_000 })
      const wireAtts = stripLocalAttachments(attachments)
      this.emit({ kind: 'user_message', input: text, inputId, evidence: 'acknowledged', ...(origin ? { origin } : {}), ...(wireAtts ? { attachments: wireAtts } : {}) })
      return true
    } catch { return false }
  }
  async listCommands(): Promise<CommandListResult> {
    const res = await this.host.listCommandsForCwd(this.cwd)
    const effectiveModeId = this.modeId
      ?? (this.planMode
        ? 'plan'
        : (this.lastPermissionModeId && res.modes.some((m) => m.id === this.lastPermissionModeId)
          ? this.lastPermissionModeId
          : undefined))
    return {
      ...res,
      planMode: this.planMode,
      ...(effectiveModeId ? { modeId: effectiveModeId } : {}),
      source: 'runtime',
    }
  }
  async executeCommand(opts: ExecuteCommandOptions): Promise<ExecuteCommandResult> {
    if (this.dead) return { ok: false, error: 'Codex session is closed' }
    const cmd = opts.command.trim().replace(/^\/+/, '')
    const cleanArgs = opts.args?.trim() ?? ''
    if (!cmd) return { ok: false, error: 'Command must not be empty' }

    if (cmd === 'plan') {
      const isFlag = !cleanArgs || /^(on|off|enter|exit|true|false)$/i.test(cleanArgs)
      const nextPlan = !cleanArgs ? !this.planMode : isFlag ? /^(on|enter|true)$/i.test(cleanArgs) : true
      await this.host.applyCollaborationMode(this, nextPlan ? 'plan' : 'default')
      if (!isFlag && cleanArgs) {
        await this.prompt(randomUUID(), cleanArgs, { kind: 'user' }, opts.attachments)
      }
      return {
        ok: true,
        handled: true,
        planMode: this.planMode,
        ...(this.modeId ? { modeId: this.modeId } : {}),
        output: this.planMode ? 'Plan mode enabled' : 'Plan mode disabled',
      }
    }

    if (cmd === 'compact') {
      if (this.turnId !== undefined) {
        return { ok: false, error: 'Finish the active turn before running /compact' }
      }
      try {
        await this.host.peer().request('thread/compact/start', { threadId: this.threadId }, { timeout: 30_000 })
        return { ok: true, handled: true }
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        return { ok: false, handled: false, error: msg.slice(0, 2_000) }
      }
    }

    if (cmd === 'review') {
      if (this.turnId !== undefined) {
        return { ok: false, error: 'Finish the active turn before running /review' }
      }
      let target: Record<string, unknown>
      const baseMatch = /^--base\s+(\S+)$/.exec(cleanArgs)
      const commitMatch = /^--commit\s+(\S+)$/.exec(cleanArgs)
      if (!cleanArgs) {
        target = { type: 'uncommittedChanges' }
      } else if (baseMatch) {
        target = { type: 'baseBranch', branch: baseMatch[1]! }
      } else if (commitMatch) {
        target = { type: 'commit', sha: commitMatch[1]!, title: null }
      } else {
        target = { type: 'custom', instructions: cleanArgs }
      }
      try {
        const r = (await this.host.peer().request('review/start', { threadId: this.threadId, target, delivery: 'inline' }, { timeout: 60_000 })) as { turn?: { id?: string } } | undefined
        if (r?.turn?.id && !this.host.completed.has(r.turn.id)) {
          this.turnId = r.turn.id
        }
        return { ok: true, handled: true }
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        return { ok: false, handled: false, error: msg.slice(0, 2_000) }
      }
    }

    if (cmd === 'model') {
      if (!cleanArgs) {
        let available: string[] = []
        try {
          const r = (await this.host.peer().request('model/list', {}, { timeout: 10_000 })) as { data?: Array<Record<string, unknown>>; models?: Array<Record<string, unknown>> } | undefined
          available = (r?.data ?? r?.models ?? [])
            .map((m) => (typeof m.model === 'string' ? m.model : typeof m.id === 'string' ? m.id : ''))
            .filter(Boolean)
            .slice(0, 12)
        } catch { /* best effort */ }
        const cur = this.model ?? 'default'
        const suffix = available.length > 0 ? ` (available: ${available.join(', ')})` : ''
        return { ok: true, handled: true, output: `Current model: ${cur}${suffix}` }
      }
      const nextModel = cleanArgs.toLowerCase() === 'default' ? undefined : cleanArgs.slice(0, 120)
      this.model = nextModel
      if (this.threadId) {
        try {
          await this.host.peer().request('thread/settings/update', { threadId: this.threadId, model: nextModel ?? null }, { timeout: 15_000 })
        } catch {
          // Graceful fallback on older Codex CLI builds; turn/start carries overrides
        }
      }
      if (nextModel) this.emit({ kind: 'model', model: nextModel })
      return { ok: true, handled: true, output: `Model set to ${nextModel ?? 'default'}` }
    }

    if (cmd === 'effort') {
      if (!cleanArgs) {
        return { ok: true, handled: true, output: `Current reasoning effort: ${this.effort ?? 'default'}` }
      }
      const lower = cleanArgs.toLowerCase()
      if (!/^(minimal|low|medium|high|xhigh|max|none|default)$/.test(lower)) {
        return { ok: false, handled: true, error: 'Usage: /effort <low|medium|high|xhigh|max|default>' }
      }
      const nextEffort = lower === 'default' ? undefined : lower
      this.effort = nextEffort
      if (this.threadId) {
        try {
          await this.host.peer().request('thread/settings/update', { threadId: this.threadId, effort: nextEffort ?? null }, { timeout: 15_000 })
        } catch {
          // Graceful fallback on older Codex CLI builds; turn/start carries overrides
        }
      }
      if (nextEffort) this.emit({ kind: 'effort', effort: nextEffort })
      return { ok: true, handled: true, output: `Reasoning effort set to ${nextEffort ?? 'default'}` }
    }

    if (cmd === 'rename') {
      const title = cleanArgs.replace(/\s+/g, ' ').trim().slice(0, 200)
      if (!title) return { ok: false, handled: true, error: 'Usage: /rename <title>' }
      if (!this.threadId) return { ok: false, handled: true, error: 'Codex thread is not active yet' }
      try {
        await this.host.peer().request('thread/name/set', { threadId: this.threadId, name: title }, { timeout: 10_000 })
        this.emit({ kind: 'session_title', title, source: 'codex' })
        return { ok: true, handled: true, output: `Session renamed to "${title}"` }
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        return { ok: false, handled: true, error: msg.slice(0, 2_000) }
      }
    }

    if (cmd === 'mcp') {
      try {
        const r = (await this.host.peer().request('mcpServerStatus/list', {}, { timeout: 10_000 })) as { data?: Array<Record<string, unknown>> } | undefined
        const servers = Array.isArray(r?.data) ? r.data : []
        if (servers.length === 0) {
          return { ok: true, handled: true, output: 'No Codex MCP servers configured.' }
        }
        const summary = servers.map((srv) => {
          const name = typeof srv.name === 'string' ? srv.name : 'unknown'
          const auth = typeof srv.authStatus === 'string' ? srv.authStatus : undefined
          const tools = srv.tools && typeof srv.tools === 'object' ? Object.keys(srv.tools as Record<string, unknown>).length : undefined
          const parts = [auth, tools !== undefined ? `${tools} tools` : undefined].filter(Boolean)
          return parts.length > 0 ? `${name} (${parts.join(', ')})` : name
        }).join('; ')
        return { ok: true, handled: true, output: `MCP servers (${servers.length}): ${summary}` }
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        return { ok: false, handled: true, error: msg.slice(0, 2_000) }
      }
    }

    if (cmd === 'status' || cmd === 'usage') {
      const parts = [
        `model=${this.model ?? 'default'}`,
        ...(this.effort ? [`effort=${this.effort}`] : []),
        `mode=${this.modeId ?? (this.planMode ? 'plan' : 'default')}`,
        ...(this.cwd ? [`cwd=${this.cwd}`] : []),
      ]
      try {
        const limits = (await this.host.peer().request('account/rateLimits/read', {}, { timeout: 5_000 })) as { rateLimits?: { primary?: { usedPercent?: unknown }; secondary?: { usedPercent?: unknown } } } | undefined
        const p = limits?.rateLimits?.primary?.usedPercent
        const s = limits?.rateLimits?.secondary?.usedPercent
        if (typeof p === 'number') parts.push(`primary=${p}%`)
        if (typeof s === 'number') parts.push(`secondary=${s}%`)
      } catch { /* gateway auth may not expose rate limits */ }
      return { ok: true, handled: true, output: `Codex status: ${parts.join(' · ')}` }
    }

    const skills = await this.host.listSkills(this.cwd)
    const skill = skills.find((s) => s.name === cmd)
    if (skill) {
      const msg = cleanArgs ? `/${cmd} ${cleanArgs}` : `/${cmd}`
      await this.prompt(randomUUID(), msg, { kind: 'user' }, opts.attachments)
      return { ok: true, handled: true }
    }

    return { ok: false, error: `Unknown Codex command: /${cmd}` }
  }
  async cancel(): Promise<void> {
    // Immediately unblock any pending approval/question prompt before sending `turn/interrupt` so Codex
    // does not wait on user input before honoring cancellation.
    if (this.pending.size > 0) {
      for (const [reqId, fn] of [...this.pending]) {
        this.pending.delete(reqId)
        this.emit({ kind: 'app_request_cancelled', requestId: reqId })
        if (!reqId.startsWith('async-')) fn(undefined)
      }
    }
    if (this.turnId === undefined) {
      if (this.promptInFlight) this.cancelPendingStart = true
      return
    }
    await this.host.peer(this).request('turn/interrupt', { threadId: this.threadId, turnId: this.turnId }, { timeout: 5_000 }).catch(() => undefined)
  }

  async stopTask(taskId: string): Promise<boolean> {
    if (this.dead) return false
    const ok = await this.host.stopChildThread(taskId, this.rootSession())
    if (ok) this.tasks.delete(taskId)
    return ok
  }

  private parsePersistedTurn(raw: unknown): CodexCompletedTurn | undefined {
    const rec = recOf(raw)
    const id = typeof rec?.id === 'string' && rec.id !== '' ? rec.id : undefined
    if (!id) return undefined
    const status = typeof rec?.status === 'string' ? rec.status : undefined
    if (status === 'inProgress') return undefined
    const uuidMs = parseCodexUuidV7Ms(id)
    const rawStarted = rec?.startedAt
    let startedAtMs = normalizeCodexEpochMs(rawStarted)
    if (startedAtMs !== undefined && typeof rawStarted === 'number' && rawStarted < 1e12 && uuidMs !== undefined && uuidMs >= startedAtMs && uuidMs < startedAtMs + 1000) {
      startedAtMs = uuidMs
    } else if (startedAtMs === undefined && uuidMs !== undefined) {
      startedAtMs = uuidMs
    }
    const rawCompleted = rec?.completedAt
    let completedAtMs = normalizeCodexEpochMs(rawCompleted)
    const durationMs = typeof rec?.durationMs === 'number' && Number.isFinite(rec.durationMs) && rec.durationMs >= 0 ? rec.durationMs : undefined
    if (startedAtMs !== undefined && durationMs !== undefined && (completedAtMs === undefined || (typeof rawCompleted === 'number' && rawCompleted < 1e12))) {
      completedAtMs = Math.trunc(startedAtMs + durationMs)
    }
    return { id, ...(startedAtMs !== undefined ? { startedAtMs } : {}), ...(completedAtMs !== undefined ? { completedAtMs } : {}), ...(status ? { status } : {}) }
  }

  /** Fetch completed turns from Codex app-server (`thread/turns/list` with `thread/read` fallback) for resumed/historical forks. */
  private async listPersistedCompletedTurns(threadId: string): Promise<CodexCompletedTurn[]> {
    const rpc = this.host.peer(this)
    const out: CodexCompletedTurn[] = []
    let listed = false
    try {
      let cursor: string | null | undefined = undefined
      for (let page = 0; page < 50; page++) {
        const res = (await rpc.request('thread/turns/list', {
          threadId,
          sortDirection: 'asc',
          itemsView: 'notLoaded',
          limit: 100,
          ...(cursor ? { cursor } : {}),
        }, { timeout: 15_000 })) as { data?: unknown[]; nextCursor?: string | null } | undefined
        if (Array.isArray(res?.data)) {
          listed = true
          for (const item of res.data) {
            const parsed = this.parsePersistedTurn(item)
            if (parsed) out.push(parsed)
          }
        }
        if (typeof res?.nextCursor !== 'string' || res.nextCursor === '') break
        cursor = res.nextCursor
      }
    } catch {
      listed = false
    }
    if (!listed) {
      try {
        const res = (await rpc.request('thread/read', { threadId, includeTurns: true }, { timeout: 15_000 })) as { thread?: { turns?: unknown[] } } | undefined
        if (Array.isArray(res?.thread?.turns)) {
          for (const item of res.thread.turns) {
            const parsed = this.parsePersistedTurn(item)
            if (parsed) out.push(parsed)
          }
        }
      } catch { /* older app-server without thread/read */ }
    }
    // Merge exact in-memory millisecond timestamps (same clock as DraftEmitter) onto persisted turns.
    const liveById = new Map(this.completedTurns.map((t) => [t.id, t]))
    const merged: CodexCompletedTurn[] = []
    const seen = new Set<string>()
    for (const item of out) {
      const live = liveById.get(item.id)
      merged.push(live ?? item)
      seen.add(item.id)
    }
    for (const live of this.completedTurns) {
      if (!seen.has(live.id)) merged.push(live)
    }
    return merged
  }

  async fork(boundary: 'last_turn_end' | 'now', opts?: ForkOptions): Promise<{ forkRef: string }> {
    const threadId = this.threadId
    if (threadId === undefined) throw Object.assign(new Error('fork needs an engine session'), { code: 'NO_ENGINE_REF' })

    const hasNodeCut = opts?.upToAt !== undefined || opts?.upToTurn !== undefined
    let targetLastTurnId: string | undefined
    let completed: readonly CodexCompletedTurn[] = this.completedTurns

    if (hasNodeCut) {
      const needRemote =
        this.completedTurns.length === 0
        || (opts?.totalCompletedTurns !== undefined && this.completedTurns.length < opts.totalCompletedTurns)
        || (opts?.upToTurn !== undefined && this.completedTurns.length < opts.upToTurn)
        || (opts?.upToAt !== undefined && this.completedTurns[0]?.startedAtMs !== undefined && opts.upToAt < this.completedTurns[0].startedAtMs)
      completed = needRemote ? await this.listPersistedCompletedTurns(threadId) : this.completedTurns
      targetLastTurnId = resolveCodexForkTurnId(completed, opts)
      if (targetLastTurnId === undefined) {
        if (opts?.historicalCut === false && this.turnId === undefined) {
          targetLastTurnId = this.lastCompletedTurnId
        } else {
          throw Object.assign(
            new Error('Could not resolve the selected turn in Codex thread history; refusing to fork from the latest turn'),
            { code: 'E_FORK_UNSUPPORTED', details: { reason: 'fork_point_unresolved' } },
          )
        }
      }
    } else if (boundary === 'last_turn_end') {
      if (this.lastCompletedTurnId !== undefined) {
        targetLastTurnId = this.lastCompletedTurnId
      } else if (this.turnId !== undefined) {
        completed = await this.listPersistedCompletedTurns(threadId)
        targetLastTurnId = completed.at(-1)?.id
        if (targetLastTurnId === undefined) {
          throw Object.assign(
            new Error('Codex is still running the first turn; wait for it to finish before forking'),
            { code: 'E_CONFLICT', details: { reason: 'fork_busy' } },
          )
        }
      }
    }

    const targetIdx = targetLastTurnId !== undefined ? completed.findIndex((t) => t.id === targetLastTurnId) : -1
    const nextTurnId = targetIdx >= 0 && targetIdx + 1 < completed.length ? completed[targetIdx + 1]!.id : undefined
    const peer = this.host.peer(this)

    const rewindForkedThread = async (forkRef: string): Promise<boolean> => {
      if (nextTurnId !== undefined) {
        try {
          await peer.request('thread/revert', { threadId: forkRef, beforeTurnId: nextTurnId }, { timeout: 30_000 })
          return true
        } catch { /* thread/revert unsupported or refused */ }
      }
      return false
    }

    const cleanupUnrewoundFork = async (forkRef: string): Promise<void> => {
      this.host.retireThread(forkRef)
      await peer.request('thread/delete', { threadId: forkRef }, { timeout: 10_000 }).catch(async () => {
        await peer.request('thread/archive', { threadId: forkRef }, { timeout: 10_000 }).catch(() => undefined)
      })
    }

    type ForkReply = { thread?: { id?: string; turns?: Array<{ id?: unknown }> } } | undefined
    let r: ForkReply
    let needsRewind = false
    try {
      r = (await peer.request('thread/fork', {
        threadId,
        excludeTurns: false,
        ...(targetLastTurnId !== undefined ? { lastTurnId: targetLastTurnId } : {}),
      }, { timeout: 30_000 })) as ForkReply
    } catch (err) {
      // Older Codex app-server builds reject `lastTurnId` with invalid params (-32602); fall back to fork + revert/rollback.
      const code = (err as { code?: unknown } | undefined)?.code
      const msg = err instanceof Error ? err.message : String(err)
      const rejectedLastTurn = targetLastTurnId !== undefined && nextTurnId !== undefined && (
        code === -32602 || /unknown field|invalid param|lastTurnId|last_turn_id/i.test(msg)
      )
      if (!rejectedLastTurn) throw err
      r = (await peer.request('thread/fork', {
        threadId,
        excludeTurns: false,
      }, { timeout: 30_000 })) as ForkReply
      needsRewind = true
    }

    const forkRef = r?.thread?.id
    if (typeof forkRef !== 'string' || forkRef === '') throw new Error('thread/fork returned no thread id')

    // Detect servers that silently ignored `lastTurnId` and returned later turns in the fork response.
    if (!needsRewind && nextTurnId !== undefined && Array.isArray(r?.thread?.turns) && r.thread.turns.length > 0) {
      const leakedLaterTurn = r.thread.turns.some((t) => typeof t?.id === 'string' && t.id === nextTurnId)
      if (leakedLaterTurn) needsRewind = true
    }

    if (needsRewind) {
      const ok = await rewindForkedThread(forkRef)
      if (!ok) {
        await cleanupUnrewoundFork(forkRef)
        throw Object.assign(
          new Error('Codex app-server does not support historical turn forking or thread/revert; refusing to fork from the latest turn'),
          { code: 'E_FORK_UNSUPPORTED', details: { reason: 'historical_fork_unsupported' } },
        )
      }
    }

    // A forked thread is a separate root conversation (opened later by the hub), never a child of this thread.
    this.host.retireThread(forkRef)
    return { forkRef }
  }
  /**
   * A Codex async question is answered by a normal user message, not by a JSON-RPC response: publish the platform question
   * event and remember how to turn the human's answer into the next user message in this thread.
   */
  announceAsyncQuestions(itemId: string, raw: Array<Record<string, unknown>>): void {
    if (itemId === '' || this.asyncAsked.has(itemId)) return
    this.asyncAsked.add(itemId)
    const questions = raw.map((q, i) => {
      const options = Array.isArray(q['options']) ? (q['options'] as unknown[]).filter((x): x is string => typeof x === 'string') : []
      return { id: `q${String(i)}`, text: String(q['title'] ?? '').slice(0, 10_000), options: options.map((label) => ({ id: label, label })), allowOther: true }
    }).filter((q) => q.text !== '')
    if (questions.length === 0) return
    const requestId = `async-${itemId}`
    this.pending.set(requestId, (input) => { void this.sendAsyncAnswer(questions, input) })
    this.emit({
      // Async questions outlive the turn that asks them (Codex ends the turn right after the message), so the platform must
      // keep the card alive: `persistent` stops the transcript fold from expiring it at turn end.
      kind: 'app_request', requestId, type: 'request_user_input_async', requestKind: 'question', persistent: true,
      action: String(raw[0]?.['title'] ?? 'The agent asks a question').slice(0, 2_000), questions,
    })
  }

  /** Turn the answered question(s) into a normal user message (steer while a turn runs, otherwise start a new turn). */
  private async sendAsyncAnswer(questions: Array<{ id: string; text: string; options: Array<{ id: string; label: string }> }>, input: AnswerInput | undefined): Promise<void> {
    const answers = input?.answers ?? {}
    const parts: string[] = []
    for (const q of questions) {
      const value = answers[q.id]
      if (value === undefined || value === '') continue
      const label = q.options.find((o) => o.id === value)?.label ?? value
      parts.push(questions.length === 1 ? label : `${q.text}: ${label}`)
    }
    if (parts.length === 0) return
    const text = parts.join('\n')
    try {
      const liveTurn = this.turnId !== undefined && !this.host.completed.has(this.turnId)
      const steered = liveTurn ? await this.steer(randomUUID(), text) : false
      if (!steered) await this.prompt(randomUUID(), text)
    } catch { /* delivery failures surface through the node's own error path */ }
  }

  answer(requestId: string, input: AnswerInput): Promise<boolean> {
    const fn = this.pending.get(requestId)
    if (fn === undefined) return Promise.resolve(false)
    this.pending.delete(requestId)
    fn(input)
    return Promise.resolve(true)
  }
  scheduleIdle(): void {
    clearTimeout(this.idleTimer)
    if (this.idleMs <= 0 || this.dead || this.childOf !== undefined) return
    this.idleTimer = setTimeout(() => {
      if (this.dead) return
      if (this.turnId !== undefined || this.tasks.size > 0 || this.pending.size > 0) { this.scheduleIdle(); return }
      void this.close()
    }, this.idleMs)
    this.idleTimer.unref()
  }
  /** Read-only child catalog (inspector panel). Local facts only: never opens or disturbs a child session. */
  async listSubagents(): Promise<SubagentListOutcome> {
    const root = this.rootSession()
    const parentsWithKids = new Set<string>()
    for (const r of root.childCatalog.values()) parentsWithKids.add(r.parentId)
    const rows = [...root.childCatalog.entries()].map(([id, r]) => ({
      id,
      ...(r.name !== undefined ? { name: r.name } : {}),
      mode: 'one-shot' as const,
      activity: (r.status === 'running' ? 'running' : 'inactive') as 'running' | 'inactive',
      parentId: r.parentId,
      depth: r.depth,
      hasChildren: parentsWithKids.has(id),
    }))
    return { supported: rows.length > 0, subagents: rows }
  }

  /** Live MCP server & tool introspection via `codex app-server` `mcpServerStatus/list`. */
  async inspectCapabilities(): Promise<LiveCapabilitySnapshot> {
    if (this.dead) {
      return {
        liveVerified: true,
        isolated: Boolean(this.botRuntime),
        mountedTools: [],
        mountedMemoryTools: [],
        mcpServerStatuses: [{ name: 'anywhere', status: 'disconnected', error: 'codex session closed', toolCount: 0 }],
      }
    }
    try {
      const rpc = this.host.peer(this)
      const res = (await rpc.request('mcpServerStatus/list', {}, { timeout: 15_000 })) as {
        data?: Array<{
          name?: unknown
          runtimeStatus?: unknown
          tools?: Record<string, unknown> | null
          toolsError?: unknown
        }>
      } | undefined
      const rows = Array.isArray(res?.data) ? res.data : []
      const mountedTools: string[] = []
      const mountedMemoryTools: string[] = []
      const mcpServerStatuses: Array<{ name: string; status: string; error?: string; toolCount?: number }> = []
      const seenServers = new Set<string>()
      for (const entry of rows) {
        const name = typeof entry?.name === 'string' ? entry.name : ''
        if (!name) continue
        seenServers.add(name)
        const toolsObj = entry.tools && typeof entry.tools === 'object' ? Object.keys(entry.tools) : []
        const toolsErr = typeof entry.toolsError === 'string' && entry.toolsError.trim() !== '' ? entry.toolsError.trim() : undefined
        const rt = entry.runtimeStatus
        const rtStatus = typeof rt === 'string'
          ? rt
          : (rt && typeof rt === 'object' && typeof (rt as Record<string, unknown>)['status'] === 'string'
            ? String((rt as Record<string, unknown>)['status'])
            : undefined)
        const status = toolsErr
          ? 'failed'
          : (rtStatus ?? (toolsObj.length > 0 ? 'connected' : 'disconnected'))
        mcpServerStatuses.push({ name, status, ...(toolsErr ? { error: toolsErr } : {}), toolCount: toolsObj.length })
        if (name === 'anywhere') {
          for (const tn of toolsObj) mountedTools.push(tn.startsWith('mcp__anywhere__') ? tn : `mcp__anywhere__${tn}`)
        } else if (name === 'anywhere-memory') {
          for (const tn of toolsObj) mountedMemoryTools.push(tn.startsWith('mcp__anywhere-memory__') ? tn : `mcp__anywhere-memory__${tn}`)
        }
      }
      if (this.botRuntime) {
        for (const reqName of ['anywhere', 'anywhere-memory']) {
          if (!seenServers.has(reqName)) {
            mcpServerStatuses.push({ name: reqName, status: 'missing', error: `required MCP server "${reqName}" not registered in codex app-server`, toolCount: 0 })
          }
        }
      }
      const probedNativeTools = this.host.getProbedNativeTools()
      return {
        liveVerified: true,
        isolated: Boolean(this.botRuntime),
        mountedTools,
        mountedMemoryTools,
        ...(probedNativeTools.length > 0 ? { probedNativeTools } : {}),
        mcpServerStatuses,
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return {
        liveVerified: true,
        isolated: Boolean(this.botRuntime),
        mountedTools: [],
        mountedMemoryTools: [],
        mcpServerStatuses: [{ name: 'anywhere', status: 'failed', error: msg.slice(0, 400), toolCount: 0 }],
      }
    }
  }

  close(): Promise<void> {
    clearTimeout(this.idleTimer)
    const wasRunning = this.turnId !== undefined
    this.dead = true
    this.turnId = undefined
    for (const r of this.idWaiters.splice(0)) r(undefined)
    for (const [reqId, fn] of this.pending) {
      this.emit({ kind: 'app_request_cancelled', requestId: reqId })
      fn(undefined)
    }
    this.pending.clear()
    if (wasRunning) {
      this.emit({ kind: 'turn_ended', outcome: { kind: 'aborted' } })
    }
    this.content.clear()
    this.host.forget(this)
    return Promise.resolve()
  }
}

/** Shared `codex app-server` host backed by Orca-style refcounted `CodexSharedServerPool`. */
class CodexHost {
  private server: PooledCodexServer | undefined
  private starting: Promise<JsonRpcPeer> | undefined
  readonly threads = new Set<CodexSession>()
  private readonly leases = new Map<CodexSession, () => void>()
  /** Native sub-agent threads, keyed by thread id: lanes on their parent's emitter (never a second platform session). */
  readonly children = new Map<string, CodexSession>()
  readonly completed = new Set<string>()
  /** Ephemeral side threads (ask / suggestTitle): their notifications never reach a platform session. */
  readonly side = new Map<string, { texts: string[]; done: (status: string, error?: string) => void }>()
  /** Short-lived hold buffer for unclaimed thread frames (e.g. thread/name/updated before thread/start resolves). */
  private readonly unrouted = new Map<string, Array<{ method: string; params: Record<string, unknown>; at: number }>>()
  private unroutedCount = 0
  private unroutedSweep: NodeJS.Timeout | undefined
  /** Closed / unsubscribed / forked thread ids whose late notifications must be dropped without creating lanes. */
  private readonly retired = new Set<string>()
  private readonly skillsCache = new Map<string, { skills: CodexSkillEntry[]; fetchedAt: number }>()
  private modesCache: AgentModeDecl[] | undefined
  private permissionProfilesSupported = false
  private defaultModelCache: string | undefined
  private readonly observedNativeTools = new Set<string>()
  private readonly capListeners = new Set<() => void>()
  private readonly spec: LaunchSpec
  private readonly pool: CodexSharedServerPool
  constructor(spec: LaunchSpec, pool: CodexSharedServerPool) {
    this.spec = spec
    this.pool = pool
  }

  onCapabilitiesChanged(cb: () => void): () => void {
    this.capListeners.add(cb)
    return () => { this.capListeners.delete(cb) }
  }

  private notifyCapabilitiesChanged(): void {
    for (const cb of [...this.capListeners]) {
      try { cb() } catch { /* listener errors must not disrupt CodexHost */ }
    }
  }

  recordObservedNativeTools(tools: readonly string[]): void {
    const filtered = extractNonMcpNativeTools(tools)
    let changed = false
    for (const tn of filtered) {
      if (!this.observedNativeTools.has(tn)) {
        this.observedNativeTools.add(tn)
        changed = true
      }
    }
    if (changed) this.notifyCapabilitiesChanged()
  }

  getProbedNativeTools(): string[] {
    return [...this.observedNativeTools]
  }

  hasPermissionProfiles(): boolean {
    return this.permissionProfilesSupported
  }

  async listSkills(cwd?: string, forceReload = false): Promise<CodexSkillEntry[]> {
    const key = cwd ?? ''
    const cached = this.skillsCache.get(key)
    if (!forceReload && cached !== undefined && Date.now() - cached.fetchedAt < 60_000) {
      return cached.skills
    }
    try {
      const rpc = await this.ensure()
      const r = (await rpc.request('skills/list', {
        ...(cwd ? { cwds: [cwd] } : {}),
        ...(forceReload ? { forceReload: true } : {}),
      }, { timeout: 15_000 })) as {
        data?: Array<{ cwd?: unknown; skills?: unknown[] }>
        skills?: unknown[]
      } | undefined
      const rawSkills = Array.isArray(r?.data)
        ? r.data.flatMap((d) => (Array.isArray(d?.skills) ? d.skills : []))
        : Array.isArray(r?.skills)
          ? r.skills
          : []
      const parsed: CodexSkillEntry[] = []
      const seen = new Set<string>()
      for (const raw of rawSkills) {
        const s = recOf(raw)
        if (!s || s.enabled === false) continue
        const name = nonEmptyStr(s.name)?.replace(/^\/+/, '').slice(0, 120)
        if (!name || seen.has(name)) continue
        seen.add(name)
        const iface = recOf(s.interface)
        const desc = nonEmptyStr(s.shortDescription) ?? nonEmptyStr(iface?.shortDescription) ?? (typeof s.description === 'string' ? s.description : '')
        parsed.push({
          name,
          description: desc.slice(0, 2_000),
          ...(nonEmptyStr(s.shortDescription) ? { shortDescription: nonEmptyStr(s.shortDescription) } : {}),
          ...(iface ? { interface: { ...(nonEmptyStr(iface.displayName) ? { displayName: nonEmptyStr(iface.displayName) } : {}), ...(nonEmptyStr(iface.shortDescription) ? { shortDescription: nonEmptyStr(iface.shortDescription) } : {}) } } : {}),
          path: typeof s.path === 'string' ? s.path : '',
          ...(typeof s.scope === 'string' ? { scope: s.scope } : {}),
          ...(typeof s.pluginId === 'string' || s.pluginId === null ? { pluginId: s.pluginId } : {}),
        })
      }
      this.skillsCache.set(key, { skills: parsed, fetchedAt: Date.now() })
      return parsed
    } catch {
      return []
    }
  }

  private async listPermissionProfiles(): Promise<CodexPermissionModeId[]> {
    try {
      const rpc = await this.ensure()
      const r = (await rpc.request('permissionProfile/list', {}, { timeout: 10_000 })) as {
        data?: unknown[]
        profiles?: unknown[]
      } | undefined
      const rawProfiles = Array.isArray(r?.data) ? r.data : Array.isArray(r?.profiles) ? r.profiles : []
      const allowed = new Set<CodexPermissionModeId>()
      for (const raw of rawProfiles) {
        const p = recOf(raw)
        if (!p || p.allowed === false) continue
        const mapped = mapCodexPermissionProfileId(p.id)
        if (mapped) allowed.add(mapped)
      }
      return CODEX_PERMISSION_ORDER.filter((id) => allowed.has(id))
    } catch {
      return []
    }
  }

  async listCollaborationModes(): Promise<AgentModeDecl[]> {
    if (this.modesCache !== undefined) return this.modesCache
    const fallback: AgentModeDecl[] = [
      { id: 'default', label: 'Default' },
      { id: 'plan', label: 'Plan' },
    ]
    try {
      const rpc = await this.ensure()
      const [r, profiles] = await Promise.all([
        (rpc.request('collaborationMode/list', {}, { timeout: 10_000 }) as Promise<{ data?: unknown[]; modes?: unknown[] } | undefined>).catch(() => undefined),
        this.listPermissionProfiles(),
      ])
      const rawModes = Array.isArray(r?.data) ? r.data : Array.isArray(r?.modes) ? r.modes : []
      const collabOut: AgentModeDecl[] = []
      const seen = new Set<string>()
      for (const raw of rawModes) {
        const m = recOf(raw)
        if (!m) continue
        const id = nonEmptyStr(m.mode) ?? nonEmptyStr(m.id)
        if (!id || seen.has(id)) continue
        seen.add(id)
        const label = nonEmptyStr(m.name) ?? nonEmptyStr(m.label) ?? id
        const desc = nonEmptyStr(m.description)
        collabOut.push({ id: id.slice(0, 120), label: label.slice(0, 200), ...(desc ? { description: desc.slice(0, 2_000) } : {}) })
      }
      if (profiles.length > 0) {
        this.permissionProfilesSupported = true
        const unified: AgentModeDecl[] = profiles.map((id) => ({
          id,
          label: CODEX_PERMISSION_PROFILES[id].label,
          description: CODEX_PERMISSION_PROFILES[id].description,
        }))
        const planDecl = collabOut.find((m) => m.id === 'plan')
          ?? { id: 'plan', label: 'Plan', description: 'Read-only exploration and planning mode' }
        unified.push(planDecl)
        this.modesCache = unified
        return this.modesCache
      }
      this.modesCache = collabOut.length > 0 ? collabOut : fallback
      return this.modesCache
    } catch {
      return fallback
    }
  }

  async listCommandsForCwd(cwd?: string, forceReload = false): Promise<{ commands: SlashCommandDecl[]; modes: AgentModeDecl[] }> {
    const [skills, modes] = await Promise.all([
      this.listSkills(cwd, forceReload),
      this.listCollaborationModes(),
    ])
    const commands: SlashCommandDecl[] = [...CODEX_NATIVE_COMMANDS]
    const seen = new Set(commands.map((c) => c.name))
    for (const s of skills) {
      if (seen.has(s.name)) continue
      seen.add(s.name)
      const scope = mapCodexScope(s.scope, s.pluginId)
      commands.push({
        name: s.name,
        description: s.description,
        source: 'skill',
        ...(scope ? { scope } : {}),
      })
    }
    return { commands, modes }
  }

  private async broadcastCommandsUpdated(): Promise<void> {
    const byCwd = new Map<string, CodexSession[]>()
    for (const t of this.threads) {
      if (t.dead || t.childOf !== undefined) continue
      const key = t.cwd ?? ''
      const list = byCwd.get(key)
      if (list) list.push(t)
      else byCwd.set(key, [t])
    }
    for (const [cwd, sessions] of byCwd) {
      const { commands, modes } = await this.listCommandsForCwd(cwd || undefined, true)
      for (const s of sessions) {
        if (!s.dead) s.emit({ kind: 'commands_updated', commands, modes })
      }
    }
  }

  private async resolveDefaultModel(): Promise<string | undefined> {
    if (this.defaultModelCache) return this.defaultModelCache
    try {
      const cat = await readCodexModels(this)
      const resolved = cat.model ?? cat.models[0]?.id
      if (resolved) this.defaultModelCache = resolved
      return resolved
    } catch {
      return undefined
    }
  }

  async buildCollaborationMode(s: CodexSession, mode: 'plan' | 'default'): Promise<{
    mode: 'plan' | 'default'
    settings: { model: string; reasoning_effort: string | null; developer_instructions: string | null }
  }> {
    const model = s.model ?? (await this.resolveDefaultModel()) ?? 'default'
    return {
      mode,
      settings: {
        model,
        reasoning_effort: s.effort ?? null,
        developer_instructions: s.botRuntime?.systemContract ?? null,
      },
    }
  }

  async applyCollaborationMode(s: CodexSession, mode: 'plan' | 'default'): Promise<void> {
    const prevPlan = s.planMode
    const prevModeId = s.modeId
    const nextModeId = mode === 'plan'
      ? 'plan'
      : (s.lastPermissionModeId && this.permissionProfilesSupported ? s.lastPermissionModeId : 'default')
    s.planMode = mode === 'plan'
    s.modeId = nextModeId
    if (s.threadId) {
      s.pendingSettingsUpdates += 1
      try {
        const rpc = await this.ensure()
        await rpc.request('thread/settings/update', {
          threadId: s.threadId,
          collaborationMode: await this.buildCollaborationMode(s, mode),
        }, { timeout: 15_000 })
      } catch {
        // Older Codex CLIs may not implement thread/settings/update; turn/start still passes collaborationMode
      } finally {
        s.pendingSettingsUpdates = Math.max(0, s.pendingSettingsUpdates - 1)
      }
    }
    if (prevPlan !== s.planMode || prevModeId !== nextModeId) {
      s.emit({ kind: 'mode_changed', planMode: s.planMode, modeId: nextModeId })
    }
  }

  peer(s?: CodexSession): JsonRpcPeer {
    const srv = s?.rootSession().server ?? this.server
    if (srv === undefined || srv.exited) throw new Error('codex app-server is not running')
    return srv.rpc
  }

  ensure(opts?: { allowDraining?: boolean }): Promise<JsonRpcPeer> {
    const allowDraining = opts?.allowDraining !== false
    if (this.server !== undefined && !this.server.exited && (allowDraining || !this.server.draining)) {
      return Promise.resolve(this.server.rpc)
    }
    this.starting ??= this.start().finally(() => { this.starting = undefined })
    return this.starting
  }

  private async start(): Promise<JsonRpcPeer> {
    const srv = await this.pool.acquire(this.spec, {
      onNotification: (m, p) => this.onNotice(m, p),
      onRequest: (m, p) => this.onRequest(m, p) ?? Promise.resolve({}),
      onExit: (err) => {
        const isCurrent = this.server === srv
        if (isCurrent) this.server = undefined
        const affected = [...this.threads].filter((t) => t.server === srv || t.server === undefined)
        for (const t of affected) {
          const rel = this.leases.get(t)
          if (rel) { this.leases.delete(t); rel() }
        }
        if (this.server === undefined) {
          this.clearUnrouted()
          this.retired.clear()
          this.completed.clear()
          for (const s of this.side.values()) s.done('failed', err.message)
          this.side.clear()
        }
        const affectedChildren = [...this.children.values()].filter((c) => affected.includes(c.rootSession()))
        for (const t of [...affected, ...affectedChildren]) {
          const wasRunning = t.turnId !== undefined
          t.dead = true
          t.turnId = undefined
          for (const [reqId, fn] of t.pending) {
            t.emit({ kind: 'app_request_cancelled', requestId: reqId })
            fn(undefined)
          }
          t.pending.clear()
          if (wasRunning) {
            t.emit({ kind: 'turn_ended', outcome: { kind: 'failed', failure: 'runtime_exited', reason: err.message } })
          }
          t.emit({ kind: 'exited', code: null, reason: err.message })
        }
        for (const t of affected) this.threads.delete(t)
        for (const c of affectedChildren) {
          if (c.threadId) this.children.delete(c.threadId)
        }
      },
    })
    this.server = srv
    this.recordObservedNativeTools(['shell', 'apply_patch', 'web_search'])
    return srv.rpc
  }

  trackThread(t: CodexSession): void {
    this.threads.add(t)
    const srv = this.server
    if (srv && !srv.exited && !this.leases.has(t)) {
      t.server = srv
      this.leases.set(t, srv.acquireLease(t.sessionId))
    }
  }

  private byThreadId(id: unknown): CodexSession | undefined {
    if (typeof id !== 'string' || id === '') return undefined
    for (const t of this.threads) if (!t.dead && t.threadId === id) return t
    const child = this.children.get(id)
    return child && !child.dead ? child : undefined
  }

  private holdUnrouted(threadId: string, method: string, params: Record<string, unknown>): void {
    if (this.retired.has(threadId)) return
    let bucket = this.unrouted.get(threadId)
    if (bucket === undefined) { bucket = []; this.unrouted.set(threadId, bucket) }
    bucket.push({ method, params, at: Date.now() })
    this.unroutedCount += 1
    while (this.unroutedCount > MAX_UNROUTED_FRAMES) {
      const oldestKey = this.unrouted.keys().next().value as string | undefined
      if (oldestKey === undefined) { this.unroutedCount = 0; break }
      const dropped = this.unrouted.get(oldestKey)
      this.unrouted.delete(oldestKey)
      this.unroutedCount -= dropped?.length ?? 0
    }
    if (this.unroutedSweep === undefined) {
      this.unroutedSweep = setTimeout(() => this.sweepUnrouted(), UNROUTED_TTL_MS)
      this.unroutedSweep.unref?.()
    }
  }

  private takeUnrouted(threadId: string): Array<{ method: string; params: Record<string, unknown> }> {
    const bucket = this.unrouted.get(threadId)
    if (bucket === undefined) return []
    this.unrouted.delete(threadId)
    this.unroutedCount = Math.max(0, this.unroutedCount - bucket.length)
    return bucket
  }

  private sweepUnrouted(): void {
    this.unroutedSweep = undefined
    const cutoff = Date.now() - UNROUTED_TTL_MS
    for (const [id, bucket] of this.unrouted) {
      if ((bucket[0]?.at ?? 0) <= cutoff) {
        this.unrouted.delete(id)
        this.unroutedCount = Math.max(0, this.unroutedCount - bucket.length)
      }
    }
    if (this.unrouted.size > 0) {
      this.unroutedSweep = setTimeout(() => this.sweepUnrouted(), UNROUTED_TTL_MS)
      this.unroutedSweep.unref?.()
    }
  }

  private clearUnrouted(): void {
    if (this.unroutedSweep !== undefined) { clearTimeout(this.unroutedSweep); this.unroutedSweep = undefined }
    this.unrouted.clear()
    this.unroutedCount = 0
  }

  /** Mark a thread id as retired (closed, unsubscribed side thread, or forked root) so late frames are ignored. */
  retireThread(threadId: string): void {
    this.takeUnrouted(threadId)
    this.retired.add(threadId)
    while (this.retired.size > MAX_RETIRED_THREADS) {
      const oldest = this.retired.values().next().value as string | undefined
      if (oldest === undefined) break
      this.retired.delete(oldest)
    }
  }

  /** Claim a root conversation thread opened via `thread/start` or `thread/resume` and replay any early buffered frames. */
  claimRootThread(s: CodexSession, threadId: string): void {
    this.retired.delete(threadId)
    s.setThread(threadId)
    const buffered = this.takeUnrouted(threadId).filter((f) => f.method !== 'thread/started')
    if (buffered.length > 0) {
      // Defer replay one turn so callers of `await adapter.open(...)` attach `s.onEvent(...)` first.
      setImmediate(() => {
        if (s.dead) return
        for (const f of buffered) this.onNotice(f.method, f.params)
      })
    }
  }

  /** Claim an ephemeral side thread (`askSide` / `suggestTitle`) and drain any early buffered frames into the side collector. */
  claimSideThread(threadId: string, entry: { texts: string[]; done: (status: string, error?: string) => void }): void {
    this.retired.delete(threadId)
    this.side.set(threadId, entry)
    for (const f of this.takeUnrouted(threadId)) {
      if (f.method !== 'thread/started') this.onSideNotice(f.method, f.params)
    }
  }

  /**
   * Register a verified Codex sub-agent child thread under an EXPLICIT owning parent session.
   * Never guesses a parent from unrelated sessions on the shared app-server.
   */
  private ensureChild(threadId: string, parent: CodexSession, meta?: { name?: string }): CodexSession | undefined {
    if (threadId === '' || threadId === parent.threadId) return undefined
    if (this.side.has(threadId)) return undefined
    for (const root of this.threads) if (root.threadId === threadId) return undefined
    const existing = this.children.get(threadId)
    if (existing !== undefined) {
      if (meta?.name !== undefined) {
        const root = existing.rootSession()
        const rec = root.childCatalog.get(threadId)
        if (rec !== undefined && rec.name === undefined) rec.name = meta.name
      }
      return existing
    }
    this.retired.delete(threadId)
    const path = [...parent.agentPath, threadId]
    const child = new CodexSession(parent.sessionId, this, 0, { emitter: parent.emitter, path, childOf: parent })
    child.threadId = threadId
    child.cwd = parent.cwd
    const root = parent.rootSession()
    const parentId = parent.threadId ?? parent.sessionId
    const existingRec = root.childCatalog.get(threadId)
    root.childCatalog.set(threadId, {
      ...(meta?.name !== undefined ? { name: meta.name } : existingRec?.name !== undefined ? { name: existingRec.name } : {}),
      parentId,
      depth: path.length,
      status: 'running',
    })
    child.spawnCallId = `spawn:${threadId}`
    this.children.set(threadId, child)
    const parentOwnerId = parent.childOf !== undefined ? (parent.threadId ?? parent.sessionId) : parent.sessionId
    // Display/navigation row for native sub-agent spawn (locale-neutral title; UI handles localization).
    // Emit spawn tool, session_linked, and task_started on `parent`'s path so `web-bridge` prefixes
    // `task_started.toolCallId` identically to `tool_call_started.callId` (`parentCallId` matches cleanly at every depth).
    parent.emit({ kind: 'tool_call_started', callId: child.spawnCallId, tool: 'subagent.spawn', toolKind: 'other', title: 'Subagent', input: JSON.stringify({ child: threadId, receivers: [threadId] }) })
    parent.emit({ kind: 'session_linked', parent: parentOwnerId, child: threadId, via: 'tool_call' })
    parent.emit({
      kind: 'task_started', taskId: threadId, taskType: 'agent', childSessionId: threadId, background: true, stoppable: true, toolCallId: child.spawnCallId,
      ...(meta?.name !== undefined ? { description: meta.name.slice(0, 200) } : {}),
      ...(parent.model ? { model: parent.model } : {}),
      ...(parent.effort ? { effort: parent.effort } : {}),
      ...(parent.cwd ? { cwd: parent.cwd } : {}),
    })
    root.tasks.add(threadId)
    // Replay any child frames that raced ahead of the explicit parent announcement.
    for (const f of this.takeUnrouted(threadId)) {
      if (f.method !== 'thread/started') this.onNotice(f.method, f.params)
    }
    return child
  }

  private endChild(threadId: string, status: 'completed' | 'failed' | 'stopped', remove = false): void {
    const child = this.children.get(threadId)
    if (child === undefined) return
    const root = child.rootSession()
    root.tasks.delete(threadId)
    const rec = root.childCatalog.get(threadId)
    if (rec !== undefined) rec.status = status === 'completed' ? 'done' : status
    const owner = child.childOf ?? child
    if (!child.taskEnded) {
      child.taskEnded = true
      owner.emit({ kind: 'task_updated', taskId: threadId, status })
      owner.emit({ kind: 'task_ended', taskId: threadId, status })
    }
    this.endSpawnTool(child, status)
    if (remove) {
      child.dead = true
      this.children.delete(threadId)
      this.retireThread(threadId)
    }
  }

  /** Stop one live Codex subagent child thread via `turn/interrupt` and mark its task stopped. */
  async stopChildThread(threadId: string, ownerRoot?: CodexSession): Promise<boolean> {
    const child = this.children.get(threadId)
    if (child === undefined || child.dead || child.taskEnded) return false
    if (ownerRoot !== undefined && child.rootSession() !== ownerRoot) return false
    if (this.server === undefined || this.server.exited) return false
    await this.peer().request('turn/interrupt', {
      threadId,
      ...(child.turnId !== undefined ? { turnId: child.turnId } : {}),
    }, { timeout: 10_000 }).catch(() => undefined)
    this.endChild(threadId, 'stopped')
    return true
  }

  /** Close the synthetic parent tool row once; turn/end, subAgentActivity, and thread/close can all report the child. */
  private endSpawnTool(child: CodexSession, status: 'completed' | 'failed' | 'stopped'): void {
    if (child.spawnEnded || child.spawnCallId === undefined || child.childOf === undefined) return
    child.spawnEnded = true
    child.childOf.emit({ kind: 'tool_call_ended', callId: child.spawnCallId, result: status === 'completed' ? 'ok' : 'failed', content: status === 'failed' ? [{ type: 'text', text: 'subagent failed' }] : [] })
  }

  private onSideNotice(method: string, p: Record<string, unknown>): boolean {
    const tid = nonEmptyStr(p.threadId) ?? nonEmptyStr(recOf(p.thread)?.id)
    const side = tid !== undefined ? this.side.get(tid) : undefined
    if (side === undefined) return false
    if (method === 'item/completed') {
      const item = (p.item ?? {}) as Record<string, unknown>
      if ((item.type === 'agentMessage' || item.type === 'agent_message') && typeof item.text === 'string') side.texts.push(item.text)
    } else if (method === 'turn/completed') {
      const turn = (p.turn ?? {}) as { status?: string; error?: { message?: string } }
      side.done(turn.status ?? 'completed', turn.error?.message)
    }
    return true
  }

  private onNotice(method: string, p: Record<string, unknown> | undefined): void {
    if (p === undefined) return
    if (this.onSideNotice(method, p)) return
    if (method === 'thread/started') {
      const th = recOf(p.thread) ?? {}
      const id = nonEmptyStr(th.id) ?? nonEmptyStr(p.threadId)
      if (id === undefined || this.byThreadId(id) !== undefined || this.side.has(id) || this.retired.has(id)) return
      // ONLY register a child when the Thread payload explicitly declares an owned parent subagent lineage.
      // Root opens, forks, ephemeral side threads (suggestTitle / askSide), and compact/review threads are NEVER children.
      const sub = codexSubagentMetaFromThread(th)
      if (sub === undefined) return
      const parent = this.byThreadId(sub.parentThreadId)
      if (parent !== undefined) this.ensureChild(id, parent, sub.name !== undefined ? { name: sub.name } : undefined)
      return
    }
    if (method === 'thread/closed' || method === 'thread/archived') {
      const id = nonEmptyStr(p.threadId) ?? nonEmptyStr(recOf(p.thread)?.id)
      if (id !== undefined) {
        if (this.children.has(id)) this.endChild(id, method === 'thread/closed' ? 'completed' : 'stopped', true)
        else this.takeUnrouted(id)
      }
      return
    }
    if (method === 'skills/changed') {
      this.skillsCache.clear()
      void this.broadcastCommandsUpdated()
      return
    }
    const tid = nonEmptyStr(p.threadId) ?? nonEmptyStr(recOf(p.thread)?.id)
    const t = tid !== undefined ? this.byThreadId(tid) : undefined
    if (t === undefined) {
      // Never promote an unknown thread on the shared app-server to a subagent; buffer briefly until claimed.
      if (tid !== undefined && !this.retired.has(tid)) this.holdUnrouted(tid, method, p)
      return
    }
    // A late item from a completed/replaced turn must not append to the next
    // turn or change its state. Token-usage notices may not name a turn.
    if (typeof p.turnId === 'string' && this.completed.has(p.turnId)) return
    if (typeof p.turnId === 'string' && t.turnId !== undefined && p.turnId !== t.turnId) return
    const item = (p.item ?? {}) as Record<string, unknown>
    switch (method) {
      case 'turn/started': {
        const id = (p.turn as { id?: unknown } | undefined)?.id
        if (typeof id !== 'string' || this.completed.has(id) || t.notifiedTurnId === id) break
        t.turnId = id; t.notifiedTurnId = id; t.content.begin(id)
        if (t.childOf !== undefined && t.threadId !== undefined) {
          t.taskEnded = false
          const rec = t.rootSession().childCatalog.get(t.threadId)
          if (rec !== undefined) rec.status = 'running'
        }
        const startedDraft = t.emit({ kind: 'turn_started' })
        if (t.childOf === undefined) t.turnStartedAtMs = startedDraft.receivedAt
        break
      }
      case 'item/agentMessage/delta':
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta':
        for (const body of t.content.delta(method, p)) t.emit(body)
        break
      case 'item/commandExecution/outputDelta':
      case 'item/fileChange/outputDelta':
        if (typeof p.itemId === 'string' && t.activeCalls.has(p.itemId) && typeof p.delta === 'string') {
          t.emit({
            kind: 'tool_call_progress',
            callId: p.itemId,
            outputDelta: boundText(p.delta, DEFAULT_TOOL_OUTPUT_MAX_BYTES, { mode: 'head-tail' }).text,
          })
        }
        break
      case 'turn/plan/updated':
        if (Array.isArray(p.plan)) t.emit({ kind: 'plan', entries: p.plan.slice(0, 200).map((step: unknown) => {
          const entry = step as { step?: unknown; status?: unknown }
          return { text: typeof entry?.step === 'string' ? entry.step.slice(0, 2000) : '', status: entry?.status === 'completed' ? 'done' : entry?.status === 'inProgress' ? 'running' : 'pending' }
        }) })
        break
      case 'item/started':
      case 'item/completed': {
        const type = String(item.type ?? '')
        const done = method === 'item/completed'
        const id = String(item.id ?? p.itemId ?? '')
        if (type === 'agentMessage' || type === 'agent_message' || type === 'reasoning') {
          if (done) for (const body of t.content.complete(item)) t.emit(body)
          // `request_user_input_async` (the tool stronger models pick) is NOT an app-server request: Codex attaches the
          // questions to the agentMessage item (`questions:[{title,options}]`, `delivery:"async"`) and the user answers with a
          // normal next message. Surface it as the platform's own question event so the same card renders as every other agent.
          const raw = Array.isArray(item.questions) ? (item.questions as Array<Record<string, unknown>>) : []
          if (raw.length > 0) t.announceAsyncQuestions(id, raw)
        }
        else if (type.replace(/[_-]/g, '').toLowerCase() === 'collabagenttoolcall' || type.replace(/[_-]/g, '').toLowerCase() === 'collabtoolcall') {
          // Native Codex collaboration/sub-agent tool item (app-server names it collabAgentToolCall; older/codex exec emits
          // collab_tool_call). Display/navigation only: the app-server still performs spawn/wait itself. Keeping the item
          // here preserves the task prompt and child thread mapping that would otherwise disappear from the UI.
          const callId = String(item.id ?? p.itemId ?? id)
          const tool = String(item.tool ?? 'collab')
          const statesObj = (recOf(item.agents_states) ?? recOf(item.agentsStates) ?? {})
          const receiverList = (v: unknown): string[] => Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x !== '') : []
          const singleReceiver = (v: unknown): string[] => typeof v === 'string' && v.trim() !== '' ? [v.trim()] : []
          const explicitReceivers = [...new Set([
            ...receiverList(item.receiver_thread_ids), ...receiverList(item.receiverThreadIds),
            ...receiverList(item.new_thread_ids), ...receiverList(item.newThreadIds),
            ...singleReceiver(item.receiver_thread_id), ...singleReceiver(item.receiverThreadId),
            ...singleReceiver(item.new_thread_id), ...singleReceiver(item.newThreadId),
            ...singleReceiver(item.agent_id), ...singleReceiver(item.agentId),
            ...singleReceiver(item.thread_id), ...singleReceiver(item.threadId),
            ...Object.keys(statesObj),
          ])].filter((rid) => {
            if (rid === t.threadId) return false
            const st = recOf(statesObj[rid])
            return st?.status !== 'notFound'
          })
          // Codex often sends `wait` with no receivers (it waits on "any"): attribute it to this thread's live children so the
          // row names the sub-agents it is actually waiting for instead of showing an unlinked wait.
          const liveChildren = [...this.children.entries()].filter(([, c]) => c.childOf === t && !c.taskEnded).map(([cid]) => cid)
          const receivers = explicitReceivers.length === 0 && /wait/i.test(tool) ? liveChildren : explicitReceivers
          const prompt = typeof item.prompt === 'string' ? item.prompt : typeof item.task === 'string' ? item.task : undefined
          const cModel = typeof item.model === 'string' && item.model !== '' ? item.model : undefined
          const cEffort = typeof item.reasoningEffort === 'string' && item.reasoningEffort !== '' ? item.reasoningEffort : typeof item.reasoning_effort === 'string' ? item.reasoning_effort : undefined
          const input = boundText(
            JSON.stringify({ tool, ...(prompt !== undefined ? { prompt } : {}), ...(cModel ? { model: cModel } : {}), ...(cEffort ? { effort: cEffort } : {}), receivers }),
            DEFAULT_TOOL_OUTPUT_MAX_BYTES,
            { mode: 'head' },
          ).text
          const isCloseTool = /close|kill|stop|terminate/i.test(tool)
          const isResumeOrSend = /resume|send|interact/i.test(tool)
          const itemFailed = item.status === 'failed' || item.status === 'interrupted'
          if (!done) {
            if (!t.announced.has(callId)) {
              t.announced.add(callId)
              t.emit({ kind: 'tool_call_started', callId, tool: `collab.${tool}`, toolKind: 'other', input })
            }
            if (!isCloseTool) {
              for (const child of receivers) {
                if (!this.retired.has(child) || isResumeOrSend) this.ensureChild(child, t)
              }
            }
          } else {
            if (!t.announced.has(callId)) {
              t.announced.add(callId)
              t.emit({ kind: 'tool_call_started', callId, tool: `collab.${tool}`, toolKind: 'other', input })
            } else {
              // Emit updated input so receivers / prompt / model populated only at completion reach the UI.
              t.emit({ kind: 'tool_call_input', callId, input })
            }
            t.announced.delete(callId)
            const collabOut = item.agents_states !== undefined || item.agentsStates !== undefined
              ? boundText(JSON.stringify(item.agents_states ?? item.agentsStates), DEFAULT_TOOL_OUTPUT_MAX_BYTES, { mode: 'head-tail' }).text
              : undefined
            t.emit({ kind: 'tool_call_ended', callId, result: itemFailed ? 'failed' : 'ok', content: collabOut !== undefined ? [{ type: 'text', text: collabOut }] : [] })
            if (isCloseTool) {
              // Never revive closed/retired children; settle any still-tracked active child to stopped.
              if (!itemFailed) {
                for (const child of receivers) {
                  if (this.children.has(child)) this.endChild(child, 'stopped', false)
                }
              }
            } else if (!itemFailed) {
              // A completed spawn can name receivers for the first time at completion: register them explicitly,
              // without resurrecting already-retired children on `wait`.
              for (const child of receivers) {
                if (!this.retired.has(child) || isResumeOrSend) {
                  this.ensureChild(child, t)
                  const stRaw = String(recOf(statesObj[child])?.status ?? '').toLowerCase()
                  if (stRaw === 'completed' || stRaw === 'done') this.endChild(child, 'completed', false)
                  else if (stRaw === 'failed' || stRaw === 'errored' || stRaw === 'error') this.endChild(child, 'failed', false)
                  else if (stRaw === 'shutdown' || stRaw === 'stopped' || stRaw === 'cancelled' || stRaw === 'interrupted') this.endChild(child, 'stopped', false)
                }
              }
              // The spawn item carries the task prompt; attach it to the child lane so the UI can show what was delegated.
              if (prompt !== undefined || cModel !== undefined) for (const child of receivers) t.emit({ kind: 'task_updated', taskId: child, ...(prompt !== undefined ? { description: prompt.slice(0, 500) } : {}), ...(cModel ? { model: cModel } : {}), ...(cEffort ? { effort: cEffort } : {}), ...(t.cwd ? { cwd: t.cwd } : {}) })
            }
          }
        }
        else if (type === 'subAgentActivity') {
          // Newer app-servers report child activity as its own item (started | interacted | interrupted | completed) instead of
          // a spawnAgent collab call. Ignore root-self announcements (`agentPath: '/root'` or `agentThreadId === t.threadId`).
          const child = nonEmptyStr(item.agentThreadId)
          const name = nonEmptyStr(item.agentPath)
          if (child !== undefined && child !== t.threadId && !isCodexRootAgentPath(name)) {
            this.ensureChild(child, t, name !== undefined ? { name } : undefined)
            const m = typeof item.model === 'string' && item.model !== '' ? item.model : undefined
            const e = typeof item.reasoningEffort === 'string' && item.reasoningEffort !== '' ? item.reasoningEffort : undefined
            if (name !== undefined) {
              const owner = t.rootSession()
              const rec = owner.childCatalog.get(child)
              if (rec !== undefined) rec.name = name
            }
            if (m !== undefined || e !== undefined || name !== undefined) t.emit({ kind: 'task_updated', taskId: child, ...(name ? { description: name.slice(0, 200) } : {}), ...(m ? { model: m } : {}), ...(e ? { effort: e } : {}), ...(t.cwd ? { cwd: t.cwd } : {}) })
            if (done && item.kind === 'completed') this.endChild(child, 'completed', false)
            else if (done && item.kind === 'interrupted') this.endChild(child, 'stopped', false)
          }
        }
        else if (type === 'commandExecution' || type === 'fileChange' || type === 'mcpToolCall' || type === 'webSearch') {
          if (type === 'commandExecution') this.recordObservedNativeTools(['shell'])
          else if (type === 'fileChange') this.recordObservedNativeTools(['apply_patch'])
          else if (type === 'webSearch') this.recordObservedNativeTools(['web_search'])
          // fileChange carries its payload in `changes: [{path,kind,diff}]`, not in command/path/arguments. Without this
          // the UI showed an edit with no path, no args and no output (the file was written but invisible).
          const changes = type === 'fileChange' && Array.isArray(item.changes)
            ? (item.changes as Array<{ path?: unknown; kind?: unknown; diff?: unknown }>) : []
          const kindOf = (v: unknown): string => typeof v === 'string' ? v : v && typeof v === 'object' ? (Object.keys(v as Record<string, unknown>)[0] ?? 'update') : String(v ?? 'update')
          const input = changes.length > 0
            ? boundText(JSON.stringify({ changes: changes.map((c) => ({ path: String(c.path ?? ''), kind: kindOf(c.kind), diff: String(c.diff ?? '') })) }), DEFAULT_TOOL_OUTPUT_MAX_BYTES, { mode: 'head' }).text
            : toolItemInput(item)
          const locations = changes.map((c) => ({ path: String(c.path ?? '') })).filter((x) => x.path !== '')
          const toolKind = type === 'commandExecution' ? 'shell' : type === 'webSearch' ? 'web_search' : type
          // mcpToolCall names the real server/tool in `server`/`tool`; keep them so the UI shows "MCP · server" and the tool.
          const mcpServer = type === 'mcpToolCall' && typeof item.server === 'string' && item.server !== '' ? item.server : undefined
          const mcpTool = type === 'mcpToolCall' && typeof item.tool === 'string' && item.tool !== '' ? item.tool : undefined
          const rawKindHint = type === 'commandExecution' ? 'run' : type === 'fileChange' ? 'edit' : type === 'webSearch' ? 'web' : undefined
          const canon = canonicalizeToolStart(mcpTool ?? toolKind, input, { server: mcpServer, hintKind: rawKindHint }, locations)
          // Only real arguments: the complete `item` (id/type/timestamps) is never the input.
          const started = {
            kind: 'tool_call_started' as const,
            callId: id,
            tool: mcpTool ?? (type === 'webSearch' ? 'search' : toolKind),
            ...(canon.server !== undefined ? { server: canon.server } : {}),
            ...(canon.toolName !== undefined ? { toolName: canon.toolName } : {}),
            toolKind: type === 'webSearch' ? 'web' as const : type === 'commandExecution' ? 'run' as const : type === 'fileChange' ? 'edit' as const : canon.toolKind,
            ...(canon.title !== undefined ? { title: canon.title } : {}),
            ...(input !== undefined ? { input } : {}),
            ...(canon.locations && canon.locations.length > 0 ? { locations: canon.locations } : {}),
          }
          if (!done) {
            t.activeCalls.add(id)
            if (!t.announced.has(id)) { t.announced.add(id); t.emit(started) }
          } else {
            t.activeCalls.delete(id)
            // A late subscriber may only see `item/completed`: still give the UI a start line carrying the input.
            if (!t.announced.has(id)) { t.announced.add(id); t.emit(started) }
            t.announced.delete(id)
            const derivedDiffs = changes.length > 0
              ? deriveDiffs('fileChange', { changes: changes.map((c) => ({ path: String(c.path ?? ''), kind: kindOf(c.kind), diff: String(c.diff ?? '') })) })
              : []
            const rawOut = item.aggregatedOutput !== undefined
              ? String(item.aggregatedOutput)
              : changes.length > 0
                ? changes.map((c) => String(c.diff ?? '')).filter(Boolean).join('\n')
                : undefined
            const boundedOut = rawOut !== undefined && rawOut !== '' ? boundText(rawOut, DEFAULT_TOOL_OUTPUT_MAX_BYTES, { mode: 'head-tail' }).text : rawOut
            t.emit({
              kind: 'tool_call_ended',
              callId: id,
              result: item.status === 'failed' || item.status === 'declined' ? 'failed' : 'ok',
              exitCode: typeof item.exitCode === 'number' ? item.exitCode : null,
              content: boundedOut !== undefined ? [{ type: 'text', text: boundedOut }] : [],
              ...(derivedDiffs.length > 0 ? { diff: derivedDiffs } : {}),
            })
          }
        } else if (type === 'contextCompaction') t.emit(done ? { kind: 'compaction_ended', outcome: 'completed' } : { kind: 'compaction_started' })
        break
      }
      case 'turn/completed': {
        const turn = (p.turn ?? {}) as { id?: string; status?: string; error?: { message?: string } }
        if (turn.id !== undefined && this.completed.has(turn.id)) break
        if (turn.id !== undefined) this.completed.add(turn.id)
        if (this.completed.size > 2000) this.completed.delete(this.completed.values().next().value as string)
        if (turn.id !== undefined && t.turnId !== undefined && t.turnId !== turn.id) break
        if (turn.id !== undefined && turn.status !== 'inProgress') t.lastCompletedTurnId = turn.id
        if (turn.id === undefined || t.turnId === turn.id) t.turnId = undefined
        const status = turn.status === 'failed' ? 'failed' : turn.status === 'interrupted' ? 'interrupted' : 'completed'
        const errMsg = turn.error?.message ?? 'the turn failed'
        const endedDraft = t.emit({ kind: 'turn_ended', outcome: status === 'failed' ? { kind: 'failed', failure: classifyFailure(errMsg), reason: errMsg } : status === 'interrupted' ? { kind: 'aborted' } : { kind: 'completed' } })
        if (t.childOf === undefined && turn.id !== undefined && turn.status !== 'inProgress') {
          const completedAtMs = endedDraft.receivedAt
          const startedAtMs = t.turnStartedAtMs ?? completedAtMs
          if (!t.completedTurns.some((x) => x.id === turn.id)) {
            t.completedTurns.push({ id: turn.id, startedAtMs, completedAtMs, status })
            if (t.completedTurns.length > 2_000) t.completedTurns.shift()
          }
        }
        t.turnStartedAtMs = undefined
        if (t.childOf !== undefined && t.threadId !== undefined) {
          const taskStatus = status === 'completed' ? 'completed' : status === 'interrupted' ? 'stopped' : 'failed'
          // Codex does not emit thread/closed for sub-agent threads; settle catalog + task_ended + spawn tool idempotently.
          this.endChild(t.threadId, taskStatus, false)
        }
        t.scheduleIdle()
        t.content.clear()
        t.announced.clear()
        t.activeCalls.clear()
        break
      }
      case 'thread/name/updated': {
        // Codex names the thread on its own (threadName; older builds may use name). Reuse it as the conversation title.
        const name = typeof p.threadName === 'string' ? p.threadName : typeof p.name === 'string' ? p.name : undefined
        if (name !== undefined && name.trim() !== '') t.emit({ kind: 'session_title', title: name.trim().slice(0, 500), source: 'codex' })
        break
      }
      case 'thread/settings/updated': {
        // The engine's own read-back of the model/effort/collaborationMode in effect (not an echo of our request).
        if (t.pendingSettingsUpdates > 0) break
        const settings = (p.threadSettings ?? p.settings ?? {}) as Record<string, unknown>
        const model = typeof settings.model === 'string' ? settings.model : typeof p.model === 'string' ? p.model : undefined
        const effort = typeof settings.effort === 'string' ? settings.effort : typeof p.effort === 'string' ? p.effort : undefined
        if (model !== undefined) { t.model = model; t.emit({ kind: 'model', model }) }
        if (effort !== undefined) { t.effort = effort; t.emit({ kind: 'effort', effort }) }
        const rawSandbox = settings.sandbox ?? p.sandbox
        const sandboxMode = mapCodexPermissionProfileId(rawSandbox)
        if (sandboxMode !== undefined) t.lastPermissionModeId = sandboxMode
        const rawMode = settings.collaborationMode ?? p.collaborationMode
        const collabModeId = typeof rawMode === 'string'
          ? rawMode
          : typeof recOf(rawMode)?.mode === 'string'
            ? String(recOf(rawMode)!.mode)
            : undefined
        if (collabModeId !== undefined) {
          const nextPlan = collabModeId === 'plan'
          const nextModeId = nextPlan
            ? 'plan'
            : (collabModeId === 'default' && t.lastPermissionModeId && (this.permissionProfilesSupported || isCodexPermissionModeId(t.modeId))
              ? t.lastPermissionModeId
              : collabModeId)
          if (nextModeId !== t.modeId || nextPlan !== t.planMode) {
            t.modeId = nextModeId
            t.planMode = nextPlan
            t.emit({ kind: 'mode_changed', planMode: t.planMode, modeId: nextModeId })
          }
        } else if (sandboxMode !== undefined && !t.planMode && sandboxMode !== t.modeId && this.permissionProfilesSupported) {
          t.modeId = sandboxMode
          t.emit({ kind: 'mode_changed', planMode: false, modeId: sandboxMode })
        }
        break
      }
      case 'thread/tokenUsage/updated': {
        const tu = p.tokenUsage as {
          last?: {
            inputTokens?: number
            outputTokens?: number
            cachedInputTokens?: number
            reasoningOutputTokens?: number
            totalTokens?: number
          }
          modelContextWindow?: number
        } | undefined
        const last = tu?.last
        if (last !== undefined) {
          const cacheRead = typeof last.cachedInputTokens === 'number' && last.cachedInputTokens > 0 ? last.cachedInputTokens : undefined
          const reasoning = typeof last.reasoningOutputTokens === 'number' && last.reasoningOutputTokens > 0 ? last.reasoningOutputTokens : undefined
          t.emit({
            kind: 'usage',
            usage: {
              tokens: {
                input: last.inputTokens ?? 0,
                output: last.outputTokens ?? 0,
                ...(cacheRead !== undefined ? { cacheRead } : {}),
                ...(reasoning !== undefined ? { reasoning } : {}),
              },
              context: { tokens: last.totalTokens ?? null, contextWindow: tu?.modelContextWindow ?? null, percent: null },
            },
          })
        }
        break
      }
      default: break
    }
  }

  private onRequest(method: string, p: Record<string, unknown> | undefined): Promise<unknown> | undefined {
    const known = NEW_APPROVALS.has(method) || LEGACY_APPROVALS.has(method) || method === PERMISSIONS || method === USER_INPUT || method === ELICITATION || method === DYNAMIC_TOOL
    if (!known) return Promise.reject({ code: -32601, message: `method not found: ${method}` })
    const tid = p?.threadId ?? p?.conversationId
    if (typeof tid === 'string' && this.side.has(tid)) return Promise.resolve(refusalFor(method)) // side questions never get tools or approvals
    const t = this.byThreadId(tid)
    if (t === undefined) return Promise.resolve(refusalFor(method))
    const requestId = String(p?.approvalId ?? p?.itemId ?? p?.callId ?? `perm-${String(Date.now())}-${String(t.pending.size)}`)
    const callId = typeof p?.itemId === 'string' ? p.itemId : typeof p?.callId === 'string' ? p.callId : undefined

    if (method === USER_INPUT) {
      const qs = (Array.isArray(p?.questions) ? p.questions : []) as Array<{ id?: string; header?: string; question?: string; isOther?: boolean; isSecret?: boolean; options?: Array<{ label?: string; description?: string }> | null }>
      return new Promise((resolve) => {
        t.pending.set(requestId, (input) => {
          const out: Record<string, { answers: string[] }> = {}
          for (const [k, v] of Object.entries(input?.answers ?? {})) out[k] = { answers: [v] }
          resolve({ answers: out })
        })
        t.emit({
          kind: 'app_request', requestId, type: method, requestKind: 'question', ...(callId ? { callId } : {}),
          action: String(qs[0]?.question ?? 'The agent asks a question').slice(0, 2_000),
          questions: qs.map((q, i) => ({
            id: String(q.id ?? `q${String(i)}`), text: String(q.question ?? '').slice(0, 10_000), ...(q.header ? { header: String(q.header).slice(0, 500) } : {}),
            options: (q.options ?? []).map((o, j) => ({ id: String(o.label ?? `o${String(j)}`).slice(0, 200), label: String(o.label ?? '').slice(0, 2_000), ...(o.description ? { hint: String(o.description).slice(0, 2_000) } : {}) })),
            allowOther: q.isOther === true, ...(q.isSecret ? { secret: true } : {}),
          })),
        })
      })
    }

    if (method === ELICITATION) {
      // Batch 3 isolated Bot mode: Codex 0.173 gates MCP tool calls behind `mcpServer/elicitation/request`
      // (`_meta.codex_approval_kind === 'mcp_tool_call'`) when `approval_policy = "on-request"`.
      // Auto-accept ONLY for THIS Bot's explicitly authorized Hub/Memory/bound MCP servers (Core Hub enforces
      // all role whitelists and Batch 1 security gates); decline everything else and all user-session elicitations!
      const botRt = t.rootSession().botRuntime
      const srvName = typeof p?.serverName === 'string' ? p.serverName : ''
      const metaObj = p?._meta && typeof p._meta === 'object' ? (p._meta as Record<string, unknown>) : undefined
      const isToolApproval = metaObj?.['codex_approval_kind'] === 'mcp_tool_call' || p?.['requestedSchema'] === undefined
      if (botRt && srvName !== '' && botRt.allowedMcpServerNames.includes(srvName) && isToolApproval) {
        return Promise.resolve({ action: 'accept', content: {}, _meta: null })
      }
      // An MCP server asks the client for input/auth. The platform cannot answer a third-party elicitation form, and a
      // silent accept would let a server collect data the user never saw: decline explicitly so Codex reports it back.
      return Promise.resolve({ action: 'decline', content: null, _meta: null })
    }
    if (method === DYNAMIC_TOOL) {
      // Client-provided dynamic tools are not registered by this node; answer the call as a failed tool instead of
      // leaving Codex waiting on a protocol error.
      return Promise.resolve({ contentItems: [{ type: 'inputText', text: 'AnywhereAI does not provide dynamic tools to Codex.' }], success: false })
    }
    const activeBotRt = t.rootSession().botRuntime
    if (activeBotRt && (NEW_APPROVALS.has(method) || LEGACY_APPROVALS.has(method) || method === PERMISSIONS)) {
      // Native-tool-first Bot security boundary: allow native shell/file operations per Bot permissionMode
      // while strictly blocking sensitive host credential/config/rc/system paths in ALL modes.
      const toolLabel = method === PERMISSIONS
        ? 'permissions'
        : method.includes('file') || method === 'patchApproval'
          ? 'apply_patch'
          : 'commandExecution'
      const decision = evaluateBotToolPermission(toolLabel, p, {
        allowedMcpServerNames: activeBotRt.allowedMcpServerNames,
        cwd: t.cwd ?? activeBotRt.workspaceDir,
        hostHomeDir: activeBotRt.hostHomeDir,
        botHomeDir: activeBotRt.homeDir,
        botWorkspaceDir: activeBotRt.workspaceDir,
        botKind: activeBotRt.botKind,
        engine: 'codex',
        permissionMode: t.planMode ? 'read' : (tierForNativeMode('codex', t.modeId) ?? activeBotRt.permissionMode),
        permissionModeId: t.planMode ? 'plan' : (t.modeId ?? activeBotRt.permissionModeId),
        ...(activeBotRt.executionStance ? { executionStance: activeBotRt.executionStance } : {}),
      })
      if (decision.action === 'deny') {
        return Promise.resolve(refusalFor(method))
      }
      if (decision.action === 'allow') {
        if (method === PERMISSIONS) {
          const reqPerms = (p?.permissions ?? {}) as Record<string, unknown>
          const grantedPerms = Object.fromEntries(Object.entries(reqPerms).filter(([, v]) => v !== null && v !== undefined))
          return Promise.resolve({ permissions: grantedPerms, scope: 'turn' })
        }
        return Promise.resolve({ decision: LEGACY_APPROVALS.has(method) ? 'approved' : 'accept' })
      }
    }

    // approvals: the real decision enum of the method (no availableDecisions in the real schema; tolerated if a build adds it)
    const legacy = LEGACY_APPROVALS.has(method)
    // Codex may send enum strings or tagged objects ({ decline: {...} }); String(object) produced "[object Object]" ids.
    const decisionId = (d: unknown): string => typeof d === 'string' ? d : d && typeof d === 'object' ? (Object.keys(d as Record<string, unknown>)[0] ?? 'decline') : String(d)
    const declared = Array.isArray(p?.availableDecisions) ? (p.availableDecisions as unknown[]).map(decisionId) : undefined
    const natives = declared ?? (method === PERMISSIONS ? ['accept', 'acceptForSession', 'decline'] : legacy ? ['approved', 'approved_for_session', 'denied'] : ['accept', 'acceptForSession', 'decline'])
    const pick = (input: AnswerInput | undefined): string => {
      if (input === undefined) return legacy ? 'abort' : 'decline'
      if (input.optionId !== undefined && natives.includes(input.optionId)) return input.optionId
      const kind = input.decision ?? 'deny'
      return natives.find((n) => kindOfDecision(n) === kind) ?? (legacy ? 'abort' : 'decline')
    }
    const requested = (p?.permissions ?? {}) as Record<string, unknown>
    const granted = Object.fromEntries(Object.entries(requested).filter(([, v]) => v !== null && v !== undefined))
    const kind = typeof p?.kind === 'string' && p.kind !== 'command' ? ` (${p.kind})` : ''
    const command = Array.isArray(p?.command) ? (p.command as unknown[]).map(String).join(' ') : p?.command
    return new Promise((resolve) => {
      t.pending.set(requestId, (input) => {
        const d = pick(input)
        if (method === PERMISSIONS) resolve(kindOfDecision(d) === 'deny' ? { permissions: {}, scope: 'turn' } : { permissions: granted, scope: kindOfDecision(d) === 'allow_always' ? 'session' : 'turn' })
        else resolve({ decision: nativeDecision(d, input?.message) })
        t.rejectWithReason.delete(requestId)
      })
      if (natives.includes('denied')) t.rejectWithReason.add(requestId)
      t.emit({
        kind: 'app_request', requestId, type: method, requestKind: 'approval',
        action: clampChars(String(p?.reason ?? command ?? p?.grantRoot ?? `The agent asks for approval${kind}`), 2_000),
        detail: clampChars([command, p?.cwd, p?.reason, p?.grantRoot, method === PERMISSIONS ? JSON.stringify(requested) : undefined, JSON.stringify(p?.changes ?? p?.patch ?? '')].filter((x) => Boolean(x) && x !== '""').join('\n'), 2_000),
        ...(callId ? { callId: callId.slice(0, 200) } : {}),
        options: natives.map((d) => ({ id: d, kind: kindOfDecision(d), name: d, nativeKind: d })),
        optionsSource: declared !== undefined ? 'native' : 'synthesized',
      })
    })
  }

  /** One side question on an EPHEMERAL thread (fork of the target, or a fresh thread fed with a snapshot). Never touches a platform session. */
  async askSide(o: SideAskOptions): Promise<SideAskResult> {
    const rpc = await this.ensure()
    const releaseSideLease = this.server?.acquireLease(`side:${randomUUID()}`)
    const common = { cwd: o.cwd, approvalPolicy: 'never', sandbox: 'read-only', developerInstructions: SIDE_RULES }
    let threadId: string | undefined
    try {
      if (o.mode === 'fork') {
        if (o.engineRef === undefined) throw Object.assign(new Error('fork needs an engine session'), { code: 'NO_ENGINE_REF' })
        const r = (await rpc.request('thread/fork', { threadId: o.engineRef, ephemeral: true, excludeTurns: true, ...(o.lastTurnId ? { lastTurnId: o.lastTurnId } : {}), ...common }, { timeout: 30_000 })) as { thread?: { id?: string } } | undefined
        threadId = r?.thread?.id
      } else {
        const r = (await rpc.request('thread/start', { ephemeral: true, ...common }, { timeout: 30_000 })) as { thread?: { id?: string } } | undefined
        threadId = r?.thread?.id
      }
      if (threadId === undefined) throw new Error('thread/fork|start returned no thread id')
      const id = threadId
      const texts: string[] = []
      const finished = new Promise<{ status: string; error?: string | undefined }>((resolve) => {
        this.claimSideThread(id, { texts, done: (status, error) => { resolve({ status, error }) } })
      })
      const prompt = [o.mode === 'snapshot' && o.snapshot ? `Conversation snapshot (oldest first):\n${o.snapshot}\n` : '', `Question: ${o.question}`, `(Keep the reply under ${String(o.maxReplyChars)} characters.)`].filter(Boolean).join('\n')
      await rpc.request('turn/start', { threadId: id, input: [{ type: 'text', text: prompt, text_elements: [] }] }, { timeout: o.timeoutMs })
      let timer: NodeJS.Timeout | undefined
      const r = await Promise.race([finished, new Promise<'timeout'>((res) => { timer = setTimeout(() => { res('timeout') }, o.timeoutMs); timer.unref?.() })])
      clearTimeout(timer)
      if (r === 'timeout') { await rpc.request('turn/interrupt', { threadId: id }, { timeout: 5_000 }).catch(() => undefined); throw Object.assign(new Error('side question timed out'), { code: 'TIMEOUT' }) }
      if (r.status !== 'completed' && r.status !== 'success') throw new Error(`side turn ${r.status}${r.error ? `: ${r.error}` : ''}`)
      const text = texts.join('\n\n').trim()
      return { text: text.slice(0, o.maxReplyChars), ...(o.mode === 'fork' ? { forkRef: id } : {}) }
    } finally {
      if (threadId !== undefined) {
        this.side.delete(threadId)
        this.retireThread(threadId)
        await rpc.request('thread/unsubscribe', { threadId }, { timeout: 5_000 }).catch(() => undefined)
      }
      releaseSideLease?.()
    }
  }

  forget(t: CodexSession): void {
    this.threads.delete(t)
    const release = this.leases.get(t)
    if (release) {
      this.leases.delete(t)
      release()
    }
    if (t.threadId !== undefined) this.retireThread(t.threadId)
    for (const [id, c] of [...this.children.entries()]) {
      if (c === t || c.rootSession() === t) {
        c.dead = true
        this.children.delete(id)
        this.retireThread(id)
      }
    }
  }

  async close(): Promise<void> {
    this.server = undefined
    this.clearUnrouted()
    this.retired.clear()
    for (const release of this.leases.values()) release()
    this.leases.clear()
    for (const t of [...this.threads, ...this.children.values()]) { t.dead = true }
    this.threads.clear()
    this.children.clear()
    await this.pool.disposeAll()
  }
}

/**
 * Real `model/list` (the engine's own picker): `supportedReasoningEfforts` and `defaultReasoningEffort` are runtime
 * truth, never invented. An engine that cannot list models is a failed catalogue, not an empty static one.
 */
async function readCodexModels(host: CodexHost): Promise<CatalogInfo> {
  const rpc = await host.ensure()
  const r = (await rpc.request('model/list', {}, { timeout: 30_000 })) as { data?: Array<Record<string, unknown>>; models?: Array<Record<string, unknown>> } | undefined
  const models: ModelInfo[] = []
  let current: string | undefined
  for (const e of r?.data ?? r?.models ?? []) {
    const id = typeof e.model === 'string' ? e.model : typeof e.id === 'string' ? e.id : undefined
    if (id === undefined || e.hidden === true) continue
    const efforts = Array.isArray(e.supportedReasoningEfforts)
      ? e.supportedReasoningEfforts.map((o: unknown) => String((o as { reasoningEffort?: unknown })?.reasoningEffort ?? o)).filter((x) => x !== '' && x !== 'undefined')
      : undefined
    models.push({
      id, name: String(e.displayName ?? e.name ?? id),
      ...(efforts !== undefined && efforts.length > 0 ? { efforts } : {}),
      ...(typeof e.defaultReasoningEffort === 'string' ? { defaultEffort: e.defaultReasoningEffort } : {}),
    })
    if (e.isDefault === true && current === undefined) current = id
  }
  // The engine's own effective settings win for "what model/effort am I on": `config/read` returns exactly what the real
  // `codex` CLI would use (its CODEX_HOME config: gateway, model, reasoning effort). Older engines answer with an error here;
  // then the `isDefault` catalogue entry remains the best available answer.
  let configuredModel: string | undefined
  let configuredEffort: string | undefined
  try {
    const cfg = (await rpc.request('config/read', {}, { timeout: 10_000 })) as { config?: { model?: unknown; model_reasoning_effort?: unknown } } | undefined
    if (typeof cfg?.config?.model === 'string' && cfg.config.model.trim()) configuredModel = cfg.config.model.trim()
    if (typeof cfg?.config?.model_reasoning_effort === 'string' && cfg.config.model_reasoning_effort.trim()) configuredEffort = cfg.config.model_reasoning_effort.trim()
  } catch { /* engine predates config/read */ }
  // A config default missing from `model/list` (stale catalogue) is still a real, selectable model.
  if (configuredModel !== undefined && !models.some((m) => m.id === configuredModel)) models.unshift({ id: configuredModel, name: configuredModel })
  const model = configuredModel ?? current
  return {
    models,
    ...(model !== undefined ? { model } : {}),
    ...(configuredEffort !== undefined ? { effort: configuredEffort } : {}),
    canSwitch: true, source: 'runtime',
  }
}

export interface CodexAdapterOptions {
  idleReclaimMs?: number
  serverIdleStopMs?: number
  rssCeilingKb?: number
  ownership?: ProviderOwnershipJournal
  pool?: CodexSharedServerPool
  /** Optional remote transport (e.g. SSH stdio relay) to run `codex app-server` on a remote host. */
  remote?: RemoteSpawnTransport
}

export function createCodexAdapter(spec: LaunchSpec, options: CodexAdapterOptions = {}): AgentAdapter {
  const pool = options.pool ?? new CodexSharedServerPool({
    featureArgs: CODEX_FEATURE_ARGS,
    ...(options.serverIdleStopMs !== undefined ? { idleStopMs: options.serverIdleStopMs } : {}),
    ...(options.rssCeilingKb !== undefined ? { rssCeilingKb: options.rssCeilingKb } : {}),
    ...(options.ownership ? { ownership: options.ownership } : {}),
    ...(options.remote ? { remote: options.remote } : {}),
  })
  const host = new CodexHost(spec, pool)
  /** Isolated per-Bot CodexHost instances (each keyed by isolated CODEX_HOME + token fingerprint; zero sharing across Bots or user ~/.codex). */
  const botHosts = new Map<string, CodexHost>()
  const adapterCapListeners = new Set<() => void>()
  const notifyAdapterCapChanged = (): void => {
    for (const cb of [...adapterCapListeners]) {
      try { cb() } catch { /* listener errors must not disrupt adapter */ }
    }
  }
  host.onCapabilitiesChanged(notifyAdapterCapChanged)
  const idleMs = options.idleReclaimMs ?? 600_000
  let lastSessionCwd: string | undefined
  const allCodexHosts = (): CodexHost[] => [host, ...botHosts.values()]
  return {
    kind: 'codex',
    async detect(): Promise<DetectResult> {
      if (options.remote) {
        const path = await options.remote.which(spec.command)
        if (!path) return { found: false, signedIn: 'unknown' }
        const res = await options.remote.exec({ command: path, args: ['--version'], timeoutMs: 10_000 }).catch(() => ({ code: 1, stdout: '', stderr: '' }))
        const version = `${res.stdout}${res.stderr}`.split('\n').map((l) => l.trim()).find(Boolean)
        return { found: true, path, signedIn: 'unknown', ...(version ? { version: version.slice(0, 200) } : {}) }
      }
      const path = findExecutable(spec.command)
      if (path === undefined) return { found: false, signedIn: 'unknown' }
      const { version } = await probeVersion(path)
      return { found: true, path, signedIn: 'unknown', ...(version ? { version } : {}) }
    },
    async listModels(): Promise<ModelInfo[]> { return (await readCodexModels(host)).models },
    async catalog(): Promise<CatalogInfo> { return readCodexModels(host) },
    defaultModel(): string | undefined { return undefined },
    onCapabilitiesChanged(cb: () => void): () => void {
      adapterCapListeners.add(cb)
      return () => { adapterCapListeners.delete(cb) }
    },
    capabilities(): AgentCapabilities {
      const liveNative = new Set<string>()
      for (const h of allCodexHosts()) {
        for (const tn of h.getProbedNativeTools()) liveNative.add(tn)
      }
      const probedNativeTools = [...liveNative]
      const lowerProbed = new Set(probedNativeTools.map((t) => t.toLowerCase()))
      const probedHasBrowser = [...lowerProbed].some((t) => t === 'browser_subagent' || t === 'browser_use' || t.startsWith('browser_') || t.startsWith('playwright_'))
      const probedHasSchedule = lowerProbed.has('schedule') || lowerProbed.has('cron') || lowerProbed.has('cron_create') || lowerProbed.has('schedule_task')
      const probedHasReminder = lowerProbed.has('reminder') || lowerProbed.has('create_reminder')
      const probedHasMonitor = lowerProbed.has('watcher') || lowerProbed.has('monitor') || lowerProbed.has('create_watcher')
      return {
        fork: 'native', ask: ['fork', 'snapshot'], steer: true,
        queue: { supported: true, durable: false }, withdraw: false, discover: true, resume: true,
        forkProbe: 'schema_confirmed_turn_unverified',
        transport: 'app-server', contextUsage: true, mcpServers: true, subagents: true,
        terminalHandoff: true, approvalEnforcement: true,
        commands: true, skills: true, planMode: true, compact: true,
        nativeFs: true,
        nativeExec: true,
        nativeWeb: true,
        nativeBrowser: probedHasBrowser,
        nativeSchedule: probedHasSchedule,
        nativeReminder: probedHasReminder,
        nativeMonitor: probedHasMonitor,
        ...(probedNativeTools.length > 0 ? { probedNativeTools } : {}),
      }
    },
    async listCommands(opts?: { cwd?: string | undefined; sessionId?: string | undefined }): Promise<CommandListResult> {
      if (opts?.sessionId) {
        for (const h of [host, ...botHosts.values()]) {
          const s = [...h.threads].find((t) => t.sessionId === opts.sessionId && !t.dead)
          if (s) return s.listCommands()
        }
      }
      await host.ensure()
      const res = await host.listCommandsForCwd(opts?.cwd)
      return { ...res, source: 'runtime' }
    },
    async configure(opts: ConfigureSessionOptions): Promise<unknown> {
      if (opts.permissionMode !== undefined) return { hotSwitched: false }
      let s: CodexSession | undefined
      let targetHost: CodexHost = host
      for (const h of [host, ...botHosts.values()]) {
        const hit = [...h.threads].find((t) => t.sessionId === opts.sessionId && !t.dead && t.threadId !== undefined)
        if (hit) { s = hit; targetHost = h; break }
      }
      if (!s || !s.threadId) return { hotSwitched: false }
      const rpc = await targetHost.ensure()
      const updateParams: Record<string, unknown> = { threadId: s.threadId }
      if (opts.model !== undefined) {
        const nextModel = opts.model && opts.model !== 'default' ? opts.model : undefined
        if (nextModel !== s.model) {
          s.model = nextModel
          updateParams.model = nextModel ?? null
          if (nextModel) s.emit({ kind: 'model', model: nextModel })
        }
      }
      if (opts.effort !== undefined) {
        const nextEffort = opts.effort ?? undefined
        if (nextEffort !== s.effort) {
          s.effort = nextEffort
          updateParams.effort = nextEffort ?? null
          if (nextEffort) s.emit({ kind: 'effort', effort: nextEffort })
        }
      }
      let modeChanged = false
      if (opts.planMode !== undefined || opts.modeId !== undefined) {
        if (isCodexPermissionModeId(opts.modeId)) {
          const prof = CODEX_PERMISSION_PROFILES[opts.modeId]
          if (s.planMode !== false || s.modeId !== opts.modeId) {
            s.planMode = false
            s.modeId = opts.modeId
            s.lastPermissionModeId = opts.modeId
            modeChanged = true
          }
          updateParams.sandbox = prof.sandbox
          updateParams.approvalPolicy = s.botRuntime ? 'on-request' : prof.approvalPolicy
          updateParams.collaborationMode = await targetHost.buildCollaborationMode(s, 'default')
        } else {
          const targetCollab: 'plan' | 'default' = opts.planMode === true || opts.modeId === 'plan' ? 'plan' : 'default'
          const nextModeId = targetCollab === 'plan'
            ? 'plan'
            : (opts.modeId === 'default'
              ? 'default'
              : (s.lastPermissionModeId && targetHost.hasPermissionProfiles() ? s.lastPermissionModeId : 'default'))
          if (s.planMode !== (targetCollab === 'plan') || s.modeId !== nextModeId) {
            s.planMode = targetCollab === 'plan'
            s.modeId = nextModeId
            modeChanged = true
          }
          updateParams.collaborationMode = await targetHost.buildCollaborationMode(s, targetCollab)
        }
      }
      if (Object.keys(updateParams).length > 1) {
        s.pendingSettingsUpdates += 1
        try {
          await rpc.request('thread/settings/update', updateParams, { timeout: 15_000 })
        } catch {
          // Graceful fallback on older Codex CLI builds; turn/start carries overrides
        } finally {
          s.pendingSettingsUpdates = Math.max(0, s.pendingSettingsUpdates - 1)
        }
      }
      if (modeChanged && s.modeId) {
        const tier = isCodexPermissionModeId(s.modeId) ? tierForNativeMode('codex', s.modeId) : undefined
        s.emit({ kind: 'mode_changed', planMode: s.planMode, modeId: s.modeId, ...(tier !== undefined ? { permissionMode: tier } : {}) })
      }
      return {
        hotSwitched: true,
        planMode: s.planMode,
        ...(s.modeId ? { modeId: s.modeId } : {}),
      }
    },
    async listSessions(cwd?: string): Promise<EngineSessionMeta[]> {
      const rpc = await host.ensure()
      const out: EngineSessionMeta[] = []
      let cursor: string | null = null
      for (let page = 0; page < 10; page++) { // real schema: {data, nextCursor}; timestamps are epoch SECONDS
        const r = (await rpc.request('thread/list', { limit: 100, sortKey: 'updated_at', ...(cwd ? { cwd } : {}), ...(cursor ? { cursor } : {}) }, { timeout: 30_000 })) as { data?: Array<Record<string, unknown>>; threads?: Array<Record<string, unknown>>; nextCursor?: string | null } | undefined
        for (const t of r?.data ?? r?.threads ?? []) {
          if (t.ephemeral === true) continue
          const subMeta = codexSubagentMetaFromThread(t)
          const parentRef = subMeta?.parentThreadId ?? nonEmptyStr(t.parentThreadId)
          out.push({
            engineRef: String(t.id), cwd: typeof t.cwd === 'string' ? t.cwd : undefined,
            // Engine NAME only: `preview` is the first user message, and the platform must not turn owner text into a title.
            title: (typeof t.name === 'string' ? t.name : '').replace(/\s+/g, ' ').trim().slice(0, 200),
            lastAt: typeof t.updatedAt === 'number' ? t.updatedAt * (t.updatedAt < 1e12 ? 1000 : 1) : undefined,
            createdAt: typeof t.createdAt === 'number' ? t.createdAt * (t.createdAt < 1e12 ? 1000 : 1) : undefined,
            startedBy: 'device' as const, engine: 'codex',
            ...(parentRef !== undefined ? { parentEngineRef: parentRef } : {}),
          })
        }
        cursor = r?.nextCursor ?? null
        if (cursor === null) break
      }
      return out
    },
    askSide(o: SideAskOptions): Promise<SideAskResult> { return host.askSide(o) },
    /** Engine-model title fallback: one ephemeral snapshot thread, a tiny prompt, no platform session touched. */
    async suggestTitle(snapshot: string): Promise<string | undefined> {
      const r = await host.askSide({
        mode: 'snapshot', cwd: lastSessionCwd ?? tmpdir(), snapshot,
        question: 'Give this conversation a short title (2-6 words, same language as the conversation). Reply with only the title.',
        timeoutMs: 30_000, maxReplyChars: 80,
      })
      return r.text
    },
    async syncTitle(engineRef: string, title: string): Promise<boolean> {
      const clean = title.trim().slice(0, 200)
      if (!engineRef || !clean) return false
      try {
        const rpc = await host.ensure()
        await rpc.request('thread/name/set', { threadId: engineRef, name: clean }, { timeout: 10_000 })
        return true
      } catch {
        return false
      }
    },
    async open(opts: OpenOptions): Promise<AdapterSession> {
      let targetHost = host
      if (opts.botRuntime) {
        // Isolated Bot runtime: dedicated CodexHost with isolated CODEX_HOME, HOME, config.toml, and AA_BOT_MCP_TOKEN!
        const isolatedSpec: LaunchSpec = {
          command: spec.command,
          ...(spec.args ? { args: [...spec.args] } : {}),
          env: { ...opts.botRuntime.isolatedEnv },
        }
        const hostKey = `${opts.botRuntime.botId}\u0000${opts.botRuntime.configDir}\u0000${opts.botRuntime.botToken.slice(-8)}\u0000${opts.botRuntime.permissionMode}\u0000${opts.botRuntime.permissionModeId ?? ''}\u0000${opts.botRuntime.executionStance ?? ''}`
        let existingBotHost = botHosts.get(hostKey)
        if (!existingBotHost) {
          // Close any superseded host for this same botId (e.g. rotated token / config change)
          for (const [k, oldHost] of botHosts) {
            if (k.startsWith(`${opts.botRuntime.botId}\u0000`) && k !== hostKey) {
              botHosts.delete(k)
              void oldHost.close().catch(() => undefined)
            }
          }
          existingBotHost = new CodexHost(isolatedSpec, pool)
          existingBotHost.onCapabilitiesChanged(notifyAdapterCapChanged)
          botHosts.set(hostKey, existingBotHost)
        }
        targetHost = existingBotHost
      }
      const rpc = await targetHost.ensure({ allowDraining: false })
      const s = new CodexSession(opts.sessionId, targetHost, idleMs)
      s.botRuntime = opts.botRuntime
      targetHost.trackThread(s)
      const effectiveCwd = opts.botRuntime ? resolveBotWorkingDir(opts.botRuntime, opts.cwd) : opts.cwd
      if (!opts.botRuntime) lastSessionCwd = opts.cwd
      const requestedBotModeId = opts.botRuntime?.permissionModeId ?? opts.modeId
      const explicitProf = isCodexPermissionModeId(requestedBotModeId) ? CODEX_PERMISSION_PROFILES[requestedBotModeId] : undefined
      const botPermissionTier = opts.botRuntime?.permissionMode ?? 'full'
      const effectiveTier = opts.botRuntime ? botPermissionTier : (opts.mode ?? 'full')
      const botPlanOpen = Boolean(opts.botRuntime && (requestedBotModeId === 'plan' || opts.planMode === true))
      const isDelegateOnly = opts.botRuntime?.executionStance === 'delegate_only'
      const botSandbox = isDelegateOnly ? 'read-only' : (botPlanOpen ? 'read-only' : (explicitProf ? explicitProf.sandbox : SANDBOX[botPermissionTier]))
      const effectiveModel = opts.model && opts.model !== 'default' ? opts.model : opts.botRuntime?.providerAuth?.model
      const effectiveInstructions = opts.botRuntime ? opts.botRuntime.systemContract : opts.system
      const params = {
        cwd: effectiveCwd,
        ...(effectiveInstructions ? { developerInstructions: effectiveInstructions } : {}),
        ...(effectiveModel && effectiveModel !== 'default' ? { model: effectiveModel } : {}),
        ...(opts.botRuntime
          ? { sandbox: botSandbox, approvalPolicy: 'on-request' }
          : explicitProf
            ? { sandbox: explicitProf.sandbox, approvalPolicy: explicitProf.approvalPolicy }
            : { sandbox: SANDBOX[effectiveTier], approvalPolicy: effectiveTier === 'full' ? 'never' : 'on-request' }),
      }
      s.model = effectiveModel && effectiveModel !== 'default' ? effectiveModel : undefined
      s.effort = opts.effort
      s.cwd = effectiveCwd
      s.lastPermissionModeId = opts.botRuntime ? botSandbox : (explicitProf ? explicitProf.sandbox : SANDBOX[effectiveTier])
      if (opts.botRuntime) {
        s.planMode = botPlanOpen
        s.modeId = botPlanOpen ? 'plan' : botSandbox
      } else {
        if (opts.planMode === true || opts.modeId === 'plan') {
          s.planMode = true
          s.modeId = 'plan'
        } else if (explicitProf) {
          s.planMode = false
          s.modeId = explicitProf.sandbox
        } else if (opts.modeId === 'default' || opts.planMode === false) {
          s.planMode = false
          s.modeId = 'default'
        }
      }
      if (opts.engineRef !== undefined) {
        s.threadId = opts.engineRef
        try {
          const resumed = (await rpc.request('thread/resume', { threadId: opts.engineRef, ...params }, { timeout: 30_000 })) as { collaborationMode?: unknown } | undefined
          if (!opts.botRuntime && opts.planMode === undefined && opts.modeId === undefined && resumed?.collaborationMode !== undefined) {
            const rawMode = resumed.collaborationMode
            const modeId = typeof rawMode === 'string'
              ? rawMode
              : typeof recOf(rawMode)?.mode === 'string'
                ? String(recOf(rawMode)!.mode)
                : undefined
            if (modeId) {
              s.modeId = modeId
              s.planMode = modeId === 'plan'
            }
          }
          targetHost.claimRootThread(s, opts.engineRef)
          if (s.planMode) await targetHost.applyCollaborationMode(s, 'plan')
          return s
        } catch (err) {
          s.threadId = undefined
          const detail = err instanceof Error ? err.message : String(err)
          s.emit({ kind: 'notice', tone: 'warn', code: 'E_CODEX_RESUME_FALLBACK', text: `Could not resume thread ${opts.engineRef}; started a fresh thread (${detail.slice(0, 160)})` })
        }
      }
      // Mark `threadSource: 'user'` so Codex Desktop recognizes sessions created here as normal user threads;
      // fall back cleanly if an older `codex app-server` rejects the newer parameter.
      let r: { thread?: { id?: string }; threadId?: string; model?: string } | undefined
      try {
        r = (await rpc.request('thread/start', { ...params, threadSource: 'user' }, { timeout: 60_000 })) as { thread?: { id?: string }; threadId?: string; model?: string } | undefined
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (/unknown field|invalid params|-32602|threadSource/i.test(msg)) {
          r = (await rpc.request('thread/start', params, { timeout: 60_000 })) as { thread?: { id?: string }; threadId?: string; model?: string } | undefined
        } else {
          targetHost.forget(s)
          throw err
        }
      }
      if (typeof r?.model === 'string') s.model = r.model
      const id = r?.thread?.id ?? r?.threadId
      if (id === undefined) { targetHost.forget(s); throw new Error('thread/start returned no id') }
      targetHost.claimRootThread(s, id)
      if (s.planMode) await targetHost.applyCollaborationMode(s, 'plan')
      if (opts.title && opts.title.trim()) {
        void rpc.request('thread/name/set', { threadId: id, name: opts.title.trim().slice(0, 200) }, { timeout: 10_000 }).catch(() => undefined)
      }
      return s
    },
    async dispose(): Promise<void> {
      await Promise.all(allCodexHosts().map((h) => h.close().catch(() => undefined)))
      botHosts.clear()
    },
  }
}

export type { Thread }
