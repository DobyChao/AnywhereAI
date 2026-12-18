/**
 * Claude Code approval-capable adapter. One process per session, started with
 * `--print --input-format stream-json --output-format stream-json --verbose --permission-prompt-tool stdio`;
 * `control_request can_use_tool` becomes a protocol `app_request` (real options) and the answer goes back as `control_response`.
 *
 * Ported (TypeScript) from DS-Bot ds-bot/src/host/local-agents/claude.js — Apache-2.0, Copyright DS-Bot contributors;
 * see NOTICE. Changes: protocol SessionEventDraft output with `source` envelope instead of DS-Bot's internal events;
 * per-session platform sessionId; idle reclaim (default 600 s, never while tasks/requests are pending); sub-agent
 * (`parent_tool_use_id`) events keep an agentPath; tool results mapped to `tool_call_ended`; typed.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import type * as ClaudeSdkModule from '@anthropic-ai/claude-agent-sdk'
import { boundText, classifyFailure, classifyTool, DEFAULT_TOOL_OUTPUT_MAX_BYTES, isNativePermissionMode, subagentCallOf, tierForNativeMode, type AgentCapabilities, type InputOrigin, type SessionEventDraft, type SlashCommandDecl } from '@anywhereai/protocol'
import { cleanEnv, findExecutable, probeVersion } from './env.ts'
import { DraftEmitter } from './emitter.ts'
import { clampChars } from '../link/sanitize.ts'
import { ClaudeStreamProjection } from './claude-stream.ts'
import { claudeQuestions, claudeQuestionInput } from './claude-questions.ts'
import { CLAUDE_MODES, discoverClaudeFilesystemCommands, mergeClaudeCommands, type RawClaudeSdkCommand } from './claude-commands.ts'
import { buildClaudeUserContent, claudeConfigDirFor, ClaudeSdkSession, classifyClaudeTaskFrame, forkClaudeSessionTranscript } from './claude-sdk.ts'
import { spawnSupervisedProcess, type SupervisedProcess } from '../runtime/supervisor.ts'
import type { OwnershipHandle, ProviderOwnershipJournal } from '../runtime/ownership-journal.ts'
import { writeClaudeCustomTitle } from '../discovery/native-sync.ts'
import type { AgentAdapter, OpenOptions, AnswerInput, AdapterSession, DetectResult, ModelInfo, LaunchSpec, CatalogInfo, SubagentListOutcome, RemoteSpawnTransport, LocalAttachment, CommandListResult, ConfigureSessionOptions, ExecuteCommandOptions, ExecuteCommandResult, ForkOptions, LiveCapabilitySnapshot, PermissionTier, SideAskOptions, SideAskResult } from './types.ts'
import { CLAUDE_STEWARD_DISALLOWED_TOOLS, evaluateBotToolPermission, extractNonMcpNativeTools, resolveBotWorkingDir, type ResolvedBotRuntime } from '../bot-executor-isolation.ts'
import { stripLocalAttachments } from '../attachments.ts'
import { extractToolCallDescription } from './background-helpers.ts'
import { lineSplitter } from './jsonrpc.ts'

/** Claude Code tools that only read; everything else may change files or run something. */
export const READ_TOOLS: ReadonlySet<string> = new Set(['Read', 'Glob', 'Grep', 'LS', 'WebFetch', 'WebSearch', 'TodoWrite', 'NotebookRead'])
/** Semantic kind of a permission-prompted call (replaces the read/other split; `READ_TOOLS` stays exported for callers). */
const approvalKind = (tool: string, input: unknown): 'read' | 'edit' | 'run' | 'search' | 'web' | 'other' => classifyTool(tool, input).kind

/**
 * The CLI accepts model aliases (`--model`) and reasoning levels (`--effort`). No binary was available to run the
 * stream-json `list_models` control request, so this catalogue is the adapter's STATIC fallback (source:'static').
 * Effort levels are the ones the CLI documents (low/medium/high/max) and mirror DS-Bot's local-agents pass-through.
 */
export const CLAUDE_EFFORTS: readonly string[] = ['low', 'medium', 'high', 'max']
const CLAUDE_MODELS: readonly ModelInfo[] = ['default', 'opus', 'sonnet', 'haiku'].map((id) => ({
  id, name: id === 'default' ? 'CLI default' : id[0]!.toUpperCase() + id.slice(1), efforts: [...CLAUDE_EFFORTS],
}))

/** Raw model entries from the CLI's own list_models control response (aliases resolved to concrete model ids). */
interface ClaudeModelEntry { value?: unknown; resolvedModel?: unknown; displayName?: unknown; supportedEffortLevels?: unknown; supportsEffort?: unknown }

/** Friendly, version-bearing labels: the user must see WHICH Opus/Sonnet this option actually runs. */
function mapClaudeModels(raw: readonly ClaudeModelEntry[]): ModelInfo[] {
  const out: ModelInfo[] = []
  const seen = new Set<string>()
  /** A second alias for the same concrete model (e.g. haiku -> sonnet) keeps its row but is labelled with the alias so the
   *  two options are distinguishable; existing sessions that stored the alias still resolve to a visible option. */
  const byResolved = new Map<string, string>()
  for (const m of raw) {
    const id = typeof m.value === 'string' ? m.value : undefined
    if (!id || seen.has(id)) continue
    seen.add(id)
    const resolved = typeof m.resolvedModel === 'string' && m.resolvedModel ? m.resolvedModel : undefined
    const label = typeof m.displayName === 'string' && m.displayName ? m.displayName : id
    const duplicated = resolved !== undefined && id !== 'default' && byResolved.has(resolved)
    if (resolved && id !== 'default' && !byResolved.has(resolved)) byResolved.set(resolved, label)
    const base = duplicated ? `${label} (${id})` : label
    const name = resolved && resolved !== id && !base.toLowerCase().includes(resolved.toLowerCase()) ? `${base} · ${resolved}` : base
    const efforts = m.supportsEffort === false ? undefined : Array.isArray(m.supportedEffortLevels)
      ? m.supportedEffortLevels.filter((x): x is string => typeof x === 'string')
      : undefined
    out.push({ id, name, ...(efforts && efforts.length > 0 ? { efforts } : {}), ...(id === 'default' ? { default: true } : {}) })
  }
  return out
}

const MODEL_CACHE_MS = 5 * 60_000
const modelCache = new Map<string, { at: number; value: ModelInfo[] }>()
const commandCache = new Map<string, { at: number; value: RawClaudeSdkCommand[] }>()

function probeCommands(bin: string, spec: LaunchSpec): Promise<RawClaudeSdkCommand[] | undefined> {
  const key = `${bin}\u0000${JSON.stringify(spec.env ?? {})}`
  const hit = commandCache.get(key)
  if (hit && Date.now() - hit.at < MODEL_CACHE_MS) return Promise.resolve(hit.value)
  return new Promise((resolve) => {
    let done = false
    let buf = ''
    let timer: NodeJS.Timeout
    let kickTimer: NodeJS.Timeout | undefined
    const child = spawn(bin, [...(spec.args ?? []), '--print', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'plan', '--permission-prompt-tool', 'stdio'], {
      env: cleanEnv(process.env, spec.env ?? {}), stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
    })
    const finish = (value: RawClaudeSdkCommand[] | undefined): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (kickTimer) clearTimeout(kickTimer)
      try { child.stdin?.end() } catch { /* already closed */ }
      try { child.kill('SIGTERM') } catch { /* already gone */ }
      if (value !== undefined) commandCache.set(key, { at: Date.now(), value })
      resolve(value)
    }
    timer = setTimeout(() => finish(undefined), 10_000)
    timer.unref()
    child.on('error', () => finish(undefined))
    child.on('exit', () => finish(undefined))
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      buf += chunk
      for (;;) {
        const i = buf.indexOf('\n')
        if (i < 0) break
        const line = buf.slice(0, i).trim()
        buf = buf.slice(i + 1)
        if (!line) continue
        let msg: { type?: unknown; response?: { subtype?: unknown; response?: { commands?: unknown } } }
        try { msg = JSON.parse(line) } catch { continue }
        if (msg.type !== 'control_response') continue
        if (msg.response?.subtype !== 'success') { finish(undefined); return }
        const commands = msg.response?.response?.commands
        if (!Array.isArray(commands)) { finish(undefined); return }
        finish(commands as RawClaudeSdkCommand[])
        return
      }
    })
    kickTimer = setTimeout(() => {
      try { child.stdin?.write(JSON.stringify({ type: 'control_request', request_id: 'anywhere-init-cmds', request: { subtype: 'initialize' } }) + '\n') } catch { finish(undefined) }
    }, 400)
    kickTimer.unref?.()
  })
}

/**
 * Ask the real CLI for its model catalogue (`list_models` control request, 2.1.x). This is what makes the picker show
 * "Opus 5.5 · claude-opus-5.5" instead of a bare alias, and it honours whatever gateway/config the user's CLI uses.
 * One short-lived `--print` process; failures fall back to the static alias list.
 */
function probeModels(bin: string, spec: LaunchSpec): Promise<ModelInfo[] | undefined> {
  const key = `${bin}\u0000${JSON.stringify(spec.env ?? {})}`
  const hit = modelCache.get(key)
  if (hit && Date.now() - hit.at < MODEL_CACHE_MS) return Promise.resolve(hit.value)
  return new Promise((resolve) => {
    let done = false
    let buf = ''
    let timer: NodeJS.Timeout
    let kickTimer: NodeJS.Timeout | undefined
    const child = spawn(bin, [...(spec.args ?? []), '--print', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'plan', '--permission-prompt-tool', 'stdio'], {
      env: cleanEnv(process.env, spec.env ?? {}), stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
    })
    const finish = (value: ModelInfo[] | undefined): void => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (kickTimer) clearTimeout(kickTimer)
      try { child.stdin?.end() } catch { /* already closed */ }
      try { child.kill('SIGTERM') } catch { /* already gone */ }
      if (value !== undefined) modelCache.set(key, { at: Date.now(), value })
      resolve(value)
    }
    timer = setTimeout(() => finish(undefined), 12_000)
    timer.unref?.()
    child.on('error', () => finish(undefined))
    child.on('exit', () => finish(undefined))
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      buf += chunk
      for (;;) {
        const i = buf.indexOf('\n')
        if (i < 0) break
        const line = buf.slice(0, i).trim()
        buf = buf.slice(i + 1)
        if (!line) continue
        let msg: { type?: unknown; response?: { subtype?: unknown; response?: { models?: unknown } } }
        try { msg = JSON.parse(line) } catch { continue }
        if (msg.type !== 'control_response') continue
        if (msg.response?.subtype !== 'success') { finish(undefined); return }
        const models = msg.response?.response?.models
        if (!Array.isArray(models)) { finish(undefined); return }
        const mapped = mapClaudeModels(models as ClaudeModelEntry[])
        finish(mapped.length > 0 ? mapped : undefined)
        return
      }
    })
    kickTimer = setTimeout(() => {
      try { child.stdin?.write(JSON.stringify({ type: 'control_request', request_id: 'anywhere-list-models', request: { subtype: 'list_models' } }) + '\n') } catch { finish(undefined) }
    }, 600)
    kickTimer.unref?.()
  })
}

/** Dynamic catalogue if the CLI answers; otherwise the static alias fallback. */
async function claudeModels(spec: LaunchSpec): Promise<{ models: ModelInfo[]; live: boolean }> {
  const bin = findExecutable(spec.command)
  if (bin !== undefined) {
    const live = await probeModels(bin, spec)
    if (live !== undefined && live.length > 0) return { models: live, live: true }
  }
  return { models: CLAUDE_MODELS.map((m) => ({ ...m, efforts: [...(m.efforts ?? [])] })), live: false }
}

const MODE_FLAG = { read: 'plan', write: 'acceptEdits', full: 'bypassPermissions' } as const
/** Claude CLI permission modes beyond the catalog that the CLI still accepts (`dontAsk`, `auto`). */
const EXTRA_CLAUDE_MODES = new Set(['dontAsk', 'auto'])
const isClaudeMode = (id: string): boolean => isNativePermissionMode('claude', id) || EXTRA_CLAUDE_MODES.has(id)
/** Platform tier implied by a native Claude mode (`bypassPermissions` -> full, `plan` -> read, …). */
const tierOfClaudeMode = (id: string): PermissionTier | undefined => tierForNativeMode('claude', id)

function totals(u: Record<string, number>): { input: number; output: number; cacheRead?: number; cacheWrite?: number } {
  const input = (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0)
  return {
    input, output: u.output_tokens ?? 0,
    ...(u.cache_read_input_tokens ? { cacheRead: u.cache_read_input_tokens } : {}),
    ...(u.cache_creation_input_tokens ? { cacheWrite: u.cache_creation_input_tokens } : {}),
  }
}

type AnswerFn = (allow: boolean, always: boolean, input?: AnswerInput) => void

class ClaudeSession implements AdapterSession {
  readonly sessionId: string
  /** Claude's permission response takes a reason on deny: the user's reply goes to the model with the decision. */
  takesAnswerMessage(requestId: string, denied: boolean): boolean { return denied && this.pending.has(requestId) }
  private readonly emitter: DraftEmitter
  private readonly spec: LaunchSpec
  private readonly idleMs: number
  private readonly ownership: ProviderOwnershipJournal | undefined
  private readonly remote: RemoteSpawnTransport | undefined
  private readonly claudeRoot: string | undefined
  private supervised: SupervisedProcess | undefined
  private ownershipHandle: OwnershipHandle | undefined
  private child: ChildProcess | undefined
  private cliSessionId: string | undefined
  private idWaiters: Array<(id: string | undefined) => void> = []
  private dead = false
  private running = false
  private steeredPending = false
  private awaitingLateSteerTurn = false
  private cancelRequested = false
  /** Active foreground tool calls (separated from background `tasks` so `activeTasks()` tracks real tasks). */
  private readonly activeCalls = new Set<string>()
  private readonly tasks = new Set<string>()
  private readonly fgTasks = new Set<string>()
  /** Display-only fallback descriptions keyed by tool_use_id (attached only when an authoritative `system:task_started` omits description). */
  private readonly toolCallDescriptions = new Map<string, string>()
  private readonly streamedToolInput = new Map<string, string>()
  private readonly pendingStopRequests = new Map<string, (ok: boolean) => void>()
  private readonly pendingSideQuestions = new Map<string, { resolve: (text: string) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }>()
  private pending = new Map<string, AnswerFn>()
  private readonly pendingPaths = new Map<string, readonly string[]>()
  private idleTimer: NodeJS.Timeout | undefined
  private started: Promise<void> | undefined
  private exitEmitted = false
  private readonly content = new ClaudeStreamProjection()
  private readonly toolParents = new Map<string, string[]>()
  private readonly excludedTaskIds = new Set<string>()
  private readonly subagentCatalog = new Map<string, { taskId: string; name?: string; parentId: string; depth: number; status: 'running' | 'done' | 'failed' | 'stopped' }>()
  private readonly taskToChildId = new Map<string, string>()
  private readonly linkedSubagentIds = new Set<string>()
  private idleWaiters: Array<() => void> = []
  private mode: PermissionTier = 'full'
  private planMode = false
  private modeId = 'acceptEdits'
  private lastNonPlanModeId = 'acceptEdits'
  private effort: string | undefined
  private cwd = ''
  private initSlashCommands: string[] = []
  private initSkills: string[] = []
  private fsCommands: SlashCommandDecl[] = []
  private discoveredCommands: SlashCommandDecl[] = []
  private lastCommandsKey = ''
  /** In-flight `set_permission_mode` requests: request id -> the mode to fall back to if the CLI refuses. */
  private readonly pendingModeRequests = new Map<string, { target: string; previous: string }>()
  /** Latest known model context window reported by `result.modelUsage` or `get_context_usage`. */
  private contextWindow: number | undefined
  /** Latest per-call context token count reported by `assistant`/`stream_event` in the current turn. */
  private turnContextTokens: number | undefined
  /** In-flight `get_context_usage` control requests awaiting `control_response`. */
  private readonly pendingContextRequests = new Set<string>()
  /** Isolated per-Bot runtime configuration (Batch 3). Keeps native tools enabled while enforcing sensitive-path & MCP allowlist guards. */
  private botRuntime: ResolvedBotRuntime | undefined
  private readonly onToolsUpdated: ((tools: readonly string[]) => void) | undefined
  /** Live MCP server statuses and tool list observed from `system/init` or `mcp_status` control responses. */
  private initTools: string[] = []
  private initMcpServers: Array<{ name: string; status: string; error?: string }> = []
  private controlInitialized = false
  private readonly pendingInitRequests = new Map<string, () => void>()
  private readonly pendingMcpStatusRequests = new Map<string, (servers: Array<Record<string, unknown>>) => void>()

  /** Best-effort query of real context window & usage after a turn settles (parity with `ClaudeSdkSession.refreshContextUsage`). */
  private requestContextUsage(): void {
    if (this.dead) return
    const requestId = `ctx-${randomUUID()}`
    this.pendingContextRequests.add(requestId)
    if (this.pendingContextRequests.size > 16) this.pendingContextRequests.delete(this.pendingContextRequests.values().next().value!)
    this.send({ type: 'control_request', request_id: requestId, request: { subtype: 'get_context_usage' } })
  }

  /** Extract `modelUsage[].contextWindow` and turn `usage` from a `result` frame (parity with `ClaudeSdkSession.emitResultUsage`). */
  private emitResultUsage(ev: Record<string, unknown>): void {
    let sawModelWindow = false
    const modelUsage = ev['modelUsage'] as Record<string, Record<string, unknown>> | undefined
    if (modelUsage && typeof modelUsage === 'object') {
      for (const entry of Object.values(modelUsage)) {
        if (typeof entry?.['contextWindow'] === 'number' && Number.isFinite(entry['contextWindow']) && entry['contextWindow'] > 0) {
          this.contextWindow = Math.round(entry['contextWindow'])
          sawModelWindow = true
          break
        }
      }
    }
    const rawUsage = ev['usage'] as Record<string, number> | undefined
    const t = rawUsage && typeof rawUsage === 'object' ? totals(rawUsage) : undefined
    const alreadyReportedStepTokens = this.turnContextTokens !== undefined
    const ctxTokens = this.turnContextTokens ?? (t && t.input > 0 ? t.input : null)
    const win = this.contextWindow ?? null
    // Avoid emitting a redundant duplicate usage event when `assistant` already reported per-call context tokens
    // and `result` carries no `modelUsage.contextWindow` update.
    if (!sawModelWindow && alreadyReportedStepTokens) return
    if (ctxTokens === null && win === null && (!t || (t.input <= 0 && t.output <= 0))) return
    const pct = ctxTokens !== null && win !== null && win > 0 ? Math.round((ctxTokens / win) * 1000) / 10 : null
    // When `assistant` already emitted per-step `tokens`, emit only `context` here so cumulative `result.usage`
    // does not double-count turn token spend.
    const includeTokens = !alreadyReportedStepTokens && t !== undefined
    this.emitter.emit({
      kind: 'usage',
      usage: {
        ...(ctxTokens !== null || win !== null ? { context: { tokens: ctxTokens, contextWindow: win, percent: pct } } : {}),
        ...(includeTokens ? { tokens: t } : {}),
      },
    })
  }

  /** Ask the CLI to switch permission mode; a refusal is reconciled in `onLine` (see control_response handling). */
  private requestPermissionMode(target: string, previous: string): void {
    if (this.dead) return
    const requestId = `cfg-${randomUUID()}`
    this.pendingModeRequests.set(requestId, { target, previous })
    if (this.pendingModeRequests.size > 32) this.pendingModeRequests.delete(this.pendingModeRequests.keys().next().value!)
    this.send({ type: 'control_request', request_id: requestId, request: { subtype: 'set_permission_mode', mode: target } })
  }

  constructor(
    sessionId: string,
    spec: LaunchSpec,
    idleMs: number,
    ownership?: ProviderOwnershipJournal,
    remote?: RemoteSpawnTransport,
    claudeRoot?: string,
    onToolsUpdated?: (tools: readonly string[]) => void,
  ) {
    this.sessionId = sessionId
    this.emitter = new DraftEmitter(sessionId)
    this.spec = spec
    this.idleMs = idleMs
    this.ownership = ownership
    this.remote = remote
    this.claudeRoot = claudeRoot
    this.onToolsUpdated = onToolsUpdated
  }

  isPlanMode(): boolean { return this.planMode }
  currentModeId(): string { return this.modeId }

  engineRef(): string | undefined { return this.cliSessionId }
  whenEngineRef(): Promise<string | undefined> {
    if (this.cliSessionId !== undefined) return Promise.resolve(this.cliSessionId)
    if (this.dead) return Promise.resolve(undefined)
    return new Promise((r) => { this.idWaiters.push(r) })
  }
  state(): 'idle' | 'running' | 'closed' { return this.dead ? 'closed' : this.running ? 'running' : 'idle' }
  canSteer(): boolean { return this.running && !this.dead }
  activeTasks(): number { return this.tasks.size + this.fgTasks.size }
  pendingRequests(): number { return this.pending.size }
  onEvent(cb: (d: SessionEventDraft) => void): () => void { return this.emitter.onEvent(cb) }

  async listSubagents(): Promise<SubagentListOutcome> {
    const parentsWithKids = new Set<string>()
    for (const r of this.subagentCatalog.values()) parentsWithKids.add(r.parentId)
    const rows = [...this.subagentCatalog.entries()].map(([id, r]) => ({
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

  /** Collect active subagent callIds and every ancestor along their paths so bounded eviction never breaks nested routing. */
  private protectedToolParentIds(): Set<string> {
    const keep = new Set<string>()
    for (const [childId, rec] of this.subagentCatalog) {
      if (rec.status !== 'running' && !this.tasks.has(rec.taskId)) continue
      keep.add(childId)
      const ancestors = this.toolParents.get(childId)
      if (ancestors) for (const a of ancestors) keep.add(a)
    }
    return keep
  }

  private recordToolParent(callId: string, path: readonly string[]): void {
    this.toolParents.set(callId, [...path])
    if (this.toolParents.size > 512) {
      this.pruneToolParents(512)
    }
  }

  private pruneToolParents(maxSize: number): void {
    if (!this.running && this.tasks.size === 0) {
      this.toolParents.clear()
      return
    }
    if (this.toolParents.size <= maxSize) return
    const keep = this.protectedToolParentIds()
    for (const key of this.toolParents.keys()) {
      if (this.toolParents.size <= maxSize) break
      if (!keep.has(key)) this.toolParents.delete(key)
    }
  }

  private settleSubagentTask(taskId: string, status: 'done' | 'failed' | 'stopped'): void {
    const childId = this.taskToChildId.get(taskId) ?? (this.subagentCatalog.has(taskId) ? taskId : undefined)
    if (childId !== undefined) {
      const rec = this.subagentCatalog.get(childId)
      if (rec !== undefined) rec.status = status
    }
    if (!this.running && this.tasks.size === 0) {
      this.toolParents.clear()
    }
  }

  private settleForegroundSubagents(status: 'done' | 'failed' | 'stopped'): void {
    for (const rec of this.subagentCatalog.values()) {
      if (rec.status === 'running' && !this.tasks.has(rec.taskId)) {
        rec.status = status
      }
    }
  }

  private settleAllRunningSubagents(status: 'done' | 'failed' | 'stopped'): void {
    for (const rec of this.subagentCatalog.values()) {
      if (rec.status === 'running') rec.status = status
    }
    this.toolParents.clear()
  }

  private ensureSubagentCatalogEntry(childId: string, parentPath: readonly string[], opts: { taskId?: string; name?: string } = {}): void {
    const parentOwnerId = parentPath.length > 0 ? parentPath[parentPath.length - 1]! : this.sessionId
    const existing = this.subagentCatalog.get(childId)
    const taskId = opts.taskId ?? existing?.taskId ?? childId
    const name = opts.name ?? existing?.name ?? this.toolCallDescriptions.get(childId)
    this.taskToChildId.set(taskId, childId)
    this.subagentCatalog.set(childId, {
      taskId,
      ...(name !== undefined ? { name } : {}),
      parentId: existing?.parentId ?? parentOwnerId,
      depth: existing?.depth ?? (parentPath.length + 1),
      status: existing?.status ?? 'running',
    })
    if (!this.linkedSubagentIds.has(childId)) {
      this.linkedSubagentIds.add(childId)
      this.emitter.emit({ kind: 'session_linked', parent: parentOwnerId, child: childId, via: 'tool_call' }, parentPath)
    }
  }

  start(opts: OpenOptions): Promise<void> {
    this.started ??= this.doStart(opts)
    return this.started
  }

  private resolveIds(id: string | undefined): void { for (const r of this.idWaiters.splice(0)) r(id) }
  private resumeLateSteerTurnIfNeeded(path: readonly string[]): void {
    if (path.length > 0 || this.running || !this.awaitingLateSteerTurn) return
    this.awaitingLateSteerTurn = false
    clearTimeout(this.idleTimer)
    this.running = true
    this.emitter.emit({ kind: 'turn_started' })
  }
  private send(msg: unknown): void {
    try { this.child?.stdin?.write(`${JSON.stringify(msg)}\n`) } catch { this.dead = true }
  }
  private pathOf(ev: Record<string, unknown>): string[] {
    const p = ev.parent_tool_use_id
    return typeof p === 'string' && p !== '' ? [...(this.toolParents.get(p) ?? []), p] : []
  }

  private async doStart(opts: OpenOptions): Promise<void> {
    this.botRuntime = opts.botRuntime
    this.mode = opts.botRuntime ? (opts.botRuntime.permissionMode ?? 'full') : (opts.mode ?? 'full')
    this.cwd = opts.botRuntime ? resolveBotWorkingDir(opts.botRuntime, opts.cwd) : opts.cwd
    this.effort = opts.effort
    this.planMode = opts.botRuntime ? false : (opts.planMode === true || opts.modeId === 'plan' || this.mode === 'read')
    // Fixture scripts ride in spec.args ahead of the real CLI flags. The stream-json formats only exist in print mode.
    const args = [...(this.spec.args ?? []), '--print', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages']
    // A resumed CLI does not emit system/init until its first user message. The platform's engineRef is already the
    // authoritative id, so publish it immediately; waiting for init made `fork` (and any whenEngineRef caller) time out.
    if (opts.engineRef !== undefined) { this.cliSessionId = opts.engineRef; args.push('--resume', opts.engineRef) }
    if (opts.botRuntime) {
      // Isolated Bot mode: zero personal settings/hooks/CLAUDE.md and strict MCP server allowlist;
      // keep Claude Code native tools enabled and enforce sensitive-path & MCP boundaries via `can_use_tool`.
      args.push('--setting-sources', '')
      args.push('--strict-mcp-config')
      args.push('--mcp-config', opts.botRuntime.mcpConfigPath)
      if (opts.botRuntime.executionStance === 'delegate_only') {
        args.push('--disallowedTools', CLAUDE_STEWARD_DISALLOWED_TOOLS.join(','))
      }
      if (opts.botRuntime.systemContract) args.push('--append-system-prompt', opts.botRuntime.systemContract)
      const requestedBotModeId = opts.botRuntime.permissionModeId ?? opts.modeId
      const logicalModeId = requestedBotModeId && isClaudeMode(requestedBotModeId)
        ? requestedBotModeId
        : MODE_FLAG[this.mode]
      this.planMode = logicalModeId === 'plan' || opts.planMode === true
      this.modeId = this.planMode ? 'plan' : logicalModeId
      const impliedTier = tierOfClaudeMode(this.modeId)
      if (impliedTier !== undefined) this.mode = impliedTier
      this.lastNonPlanModeId = logicalModeId !== 'plan' ? logicalModeId : MODE_FLAG[this.mode === 'read' ? 'full' : this.mode]
      args.push('--permission-mode', 'default')
    } else {
      if (opts.system !== undefined) args.push('--append-system-prompt', opts.system)
      if (this.planMode) {
        this.modeId = 'plan'
        this.lastNonPlanModeId = this.mode === 'read' ? 'default' : MODE_FLAG[this.mode]
        args.push('--permission-mode', 'plan')
      } else if (opts.modeId && isClaudeMode(opts.modeId)) {
        this.modeId = opts.modeId
        this.lastNonPlanModeId = opts.modeId
        this.mode = tierOfClaudeMode(opts.modeId) ?? this.mode
        args.push('--permission-mode', opts.modeId)
      } else if (opts.mode !== undefined) {
        if (opts.modeId) this.emitter.emit({ kind: 'notice', tone: 'warn', code: 'E_CLAUDE_MODE_UNKNOWN', text: `Claude Code has no permission mode "${opts.modeId}"; starting in ${MODE_FLAG[opts.mode]} (the "${opts.mode}" tier) instead.` })
        this.modeId = MODE_FLAG[opts.mode]
        this.lastNonPlanModeId = this.mode === 'read' ? 'default' : MODE_FLAG[opts.mode]
        args.push('--permission-mode', MODE_FLAG[opts.mode])
      } else {
        if (opts.modeId) this.emitter.emit({ kind: 'notice', tone: 'warn', code: 'E_CLAUDE_MODE_UNKNOWN', text: `Claude Code has no permission mode "${opts.modeId}"; starting in ${MODE_FLAG[this.mode]} (the "${this.mode}" tier) instead.` })
        this.modeId = MODE_FLAG[this.mode]
        this.lastNonPlanModeId = MODE_FLAG[this.mode]
        args.push('--permission-mode', MODE_FLAG[this.mode])
      }
    }
    const effectiveModel = opts.model && opts.model !== 'default' ? opts.model : opts.botRuntime?.providerAuth?.model
    if (effectiveModel !== undefined && effectiveModel !== 'default') args.push('--model', effectiveModel)
    if (opts.effort !== undefined) args.push('--effort', opts.effort)
    // Enable bypassPermissions as a selectable mode (does NOT activate it on its own) so live
    // `set_permission_mode: 'bypassPermissions'` works even if the session started in `acceptEdits` or `plan`.
    args.push('--allow-dangerously-skip-permissions')
    // Print mode has no one to ask: `stdio` sends a permission need to us as a control_request.
    args.push('--permission-prompt-tool', 'stdio')

    const effectiveEnv = opts.botRuntime
      ? { ...opts.botRuntime.isolatedEnv }
      : cleanEnv(process.env, this.spec.env ?? {})

    let proc: SupervisedProcess
    if (this.remote) {
      const bin = await this.remote.which(this.spec.command)
      if (!bin) throw Object.assign(new Error(`${this.spec.command}: not found on ${this.remote.label}`), { code: 'NOT_FOUND' })
      proc = this.remote.spawn({
        command: bin,
        args,
        cwd: this.cwd,
        env: opts.botRuntime ? effectiveEnv : { ...(this.spec.env ?? {}) },
        persistent: true,
      })
    } else {
      const bin = findExecutable(this.spec.command)
      if (bin === undefined) throw Object.assign(new Error(`${this.spec.command}: not found`), { code: 'NOT_FOUND' })
      proc = spawnSupervisedProcess({
        command: bin,
        args,
        cwd: this.cwd,
        env: effectiveEnv,
        lifetime: 'session',
        closeRequest: 'stdin-end-and-sigterm',
      })
    }
    this.supervised = proc
    const child = proc.child
    this.child = child
    if (this.ownership) {
      void proc.pgid.then((pgid) => {
        if (pgid && !this.dead) {
          this.ownershipHandle = this.ownership!.register({ pgid, agentId: 'claude', sessionId: this.sessionId })
        }
      })
    }
    let stderr = ''
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (c: string) => { stderr = `${stderr}${c}`.slice(-4_000) })
    const exited = (code: number | null, reason?: string): void => {
      if (this.exitEmitted) return
      this.exitEmitted = true
      this.dead = true
      clearTimeout(this.idleTimer)
      this.resolveIds(undefined)
      for (const [reqId, fn] of this.pending) {
        this.emitter.emit({ kind: 'app_request_cancelled', requestId: reqId }, this.pendingPaths.get(reqId))
        fn(false, false)
      }
      this.pending.clear()
      this.pendingPaths.clear()
      for (const side of this.pendingSideQuestions.values()) {
        clearTimeout(side.timer)
        side.reject(Object.assign(new Error('Claude session exited before side question completed'), { code: 'E_AGENT_UNAVAILABLE' }))
      }
      this.pendingSideQuestions.clear()
      for (const resolveInit of this.pendingInitRequests.values()) resolveInit()
      this.pendingInitRequests.clear()
      for (const resolveMcp of this.pendingMcpStatusRequests.values()) resolveMcp([])
      this.pendingMcpStatusRequests.clear()
      this.tasks.clear()
      this.fgTasks.clear()
      this.settleAllRunningSubagents(code === 0 ? 'done' : 'failed')
      this.ownershipHandle?.remove()
      this.ownershipHandle = undefined
      const tail = stderr.trim().split('\n').slice(-3).join(' ')
      const combined = [reason, tail].filter(Boolean).join(': ')
      if (this.running) {
        this.running = false
        const fallbackReason = this.remote && code === 255
          ? `SSH connection to ${this.remote.label} dropped (exit 255)`
          : `Claude exited (${String(code)})`
        this.emitter.emit({
          kind: 'turn_ended',
          outcome: code === 0
            ? { kind: 'completed' }
            : { kind: 'failed', failure: 'runtime_exited', reason: clampChars(combined || fallbackReason, 8_000) },
        })
      }
      this.emitter.emit({ kind: 'exited', code, ...(combined ? { reason: clampChars(combined, 2_000) } : {}) })
    }
    child.stdin?.on('error', () => { this.dead = true })
    child.on('exit', (code, sig) => { exited(code, sig ? `signal ${sig}` : undefined) })
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', lineSplitter((line) => this.onLine(line)))
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', () => { resolve() })
      child.once('error', (e) => { this.dead = true; reject(new Error(`${this.spec.command} could not start: ${e.message}`)) })
    })
  }

  private onLine(line: string): void {
    let ev: Record<string, unknown>
    try {
      const p: unknown = JSON.parse(line)
      if (p === null || typeof p !== 'object' || Array.isArray(p)) return
      ev = p as Record<string, unknown>
    } catch { return }
    const path = this.pathOf(ev)
    // A refused `set_permission_mode` (e.g. bypass_not_launched on an older CLI) must not leave the UI showing a mode
    // the CLI is not running: roll the reported mode back to the last one the CLI confirmed and say why.
    if (ev.type === 'control_response') {
      const r = ev.response as { subtype?: unknown; request_id?: unknown; response?: Record<string, unknown>; error?: unknown; error_code?: unknown } | undefined
      const rid = typeof r?.request_id === 'string' ? r.request_id : ''
      const initResolver = this.pendingInitRequests.get(rid)
      if (initResolver !== undefined) {
        this.pendingInitRequests.delete(rid)
        this.controlInitialized = true
        initResolver()
        return
      }
      const mcpResolver = this.pendingMcpStatusRequests.get(rid)
      if (mcpResolver !== undefined) {
        this.pendingMcpStatusRequests.delete(rid)
        const rawServers = Array.isArray(r?.response?.['mcpServers'])
          ? (r!.response!['mcpServers'] as Array<Record<string, unknown>>)
          : []
        mcpResolver(rawServers)
        return
      }
      const stopResolver = this.pendingStopRequests.get(rid)
      if (stopResolver !== undefined) {
        this.pendingStopRequests.delete(rid)
        stopResolver(r?.subtype !== 'error')
        return
      }
      const sidePending = this.pendingSideQuestions.get(rid)
      if (sidePending !== undefined) {
        this.pendingSideQuestions.delete(rid)
        clearTimeout(sidePending.timer)
        if (r?.subtype === 'error') {
          sidePending.reject(Object.assign(new Error(String(r.error ?? r.error_code ?? 'Claude side question failed').slice(0, 500)), { code: 'E_AGENT_UNAVAILABLE' }))
        } else {
          const rawResp = r?.response?.['response']
          const synthetic = r?.response?.['synthetic'] === true
          if (typeof rawResp !== 'string') {
            sidePending.reject(Object.assign(new Error('Claude side question returned no answer'), { code: 'E_FORK_UNSUPPORTED' }))
          } else {
            const text = rawResp.trim()
            if (text === '' || (synthetic && text.startsWith('(API error:'))) {
              sidePending.reject(Object.assign(new Error(text || 'Claude side question returned an empty answer'), { code: 'E_AGENT_UNAVAILABLE' }))
            } else {
              sidePending.resolve(text)
            }
          }
        }
        return
      }
      if (this.pendingContextRequests.delete(rid)) {
        if (r?.subtype === 'success' && r.response && typeof r.response === 'object') {
          const total = typeof r.response['totalTokens'] === 'number' && Number.isFinite(r.response['totalTokens']) ? Math.round(r.response['totalTokens']) : undefined
          const max = typeof r.response['maxTokens'] === 'number' && Number.isFinite(r.response['maxTokens']) ? Math.round(r.response['maxTokens']) : undefined
          const pct = typeof r.response['percentage'] === 'number' && Number.isFinite(r.response['percentage']) ? r.response['percentage'] : undefined
          if (max !== undefined && max > 0) this.contextWindow = max
          if (total !== undefined && max !== undefined && max > 0) {
            this.emitter.emit({
              kind: 'usage',
              usage: {
                context: { tokens: total, contextWindow: max, percent: pct ?? Math.round((total / max) * 1000) / 10 },
              },
            })
          }
        }
        return
      }
      const pending = this.pendingModeRequests.get(rid)
      if (pending !== undefined) {
        this.pendingModeRequests.delete(rid)
        if (r?.subtype === 'error') {
          this.modeId = pending.previous
          this.planMode = pending.previous === 'plan'
          if (!this.planMode) this.lastNonPlanModeId = pending.previous
          const tier = this.planMode ? undefined : tierOfClaudeMode(pending.previous)
          if (tier !== undefined) this.mode = tier
          this.emitter.emit({ kind: 'notice', tone: 'warn', code: 'E_CLAUDE_MODE_REJECTED', text: `Claude Code refused permission mode "${pending.target}": ${String(r.error ?? r.error_code ?? 'unknown error').slice(0, 300)}. Still running ${pending.previous}.` })
          this.emitter.emit({ kind: 'mode_changed', planMode: this.planMode, modeId: pending.previous, ...(tier !== undefined ? { permissionMode: tier } : {}) })
        }
        return
      }
    }
    switch (ev.type) {
      case 'system':
        if (ev.subtype === 'init') {
          if (typeof ev.session_id === 'string' && ev.session_id !== '') {
            this.cliSessionId = ev.session_id
          }
          if (this.cliSessionId) this.resolveIds(this.cliSessionId)
          if (typeof ev.model === 'string') this.emitter.emit({ kind: 'model', model: ev.model })
          const hasSlash = Array.isArray(ev.slash_commands)
          const hasSkills = Array.isArray(ev.skills)
          if (hasSlash) {
            this.initSlashCommands = (ev.slash_commands as unknown[]).filter((x): x is string => typeof x === 'string')
          }
          if (hasSkills) {
            this.initSkills = (ev.skills as unknown[]).filter((x): x is string => typeof x === 'string')
          }
          if (hasSlash || hasSkills) {
            this.rebuildCommands(true)
          }
          if (Array.isArray(ev.tools)) {
            this.initTools = (ev.tools as unknown[]).filter((x): x is string => typeof x === 'string')
            this.onToolsUpdated?.(this.initTools)
          }
          if (Array.isArray(ev.mcp_servers)) {
            this.initMcpServers = (ev.mcp_servers as unknown[])
              .filter((x): x is Record<string, unknown> => x !== null && typeof x === 'object')
              .map((s) => ({
                name: String(s['name'] ?? ''),
                status: String(s['status'] ?? 'unknown'),
                ...(typeof s['error'] === 'string' && s['error'] ? { error: s['error'] } : {}),
              }))
              .filter((s) => s.name !== '')
          }
          if (!this.botRuntime && typeof ev.permissionMode === 'string' && ev.permissionMode !== '') {
            const perm = ev.permissionMode
            const nextPlan = perm === 'plan'
            if (!nextPlan) this.lastNonPlanModeId = perm
            if (perm !== this.modeId || nextPlan !== this.planMode) {
              this.modeId = perm
              this.planMode = nextPlan
              const tier = nextPlan ? undefined : tierOfClaudeMode(perm)
              if (tier !== undefined) this.mode = tier
              this.emitter.emit({ kind: 'mode_changed', planMode: nextPlan, modeId: perm, ...(tier !== undefined ? { permissionMode: tier } : {}) })
            }
          }
        } else if (ev.subtype === 'compact_boundary') this.emitter.emit({ kind: 'compaction_ended', outcome: 'completed' })
        else if (ev.subtype === 'status') {
          if (ev.status === 'requesting') this.resumeLateSteerTurnIfNeeded(path)
          if (ev.status === 'compacting') this.emitter.emit({ kind: 'compaction_started' })
          if (!this.botRuntime && typeof ev.permissionMode === 'string' && ev.permissionMode !== '') {
            const perm = ev.permissionMode
            const nextPlan = perm === 'plan'
            if (!nextPlan) this.lastNonPlanModeId = perm
            if (perm !== this.modeId || nextPlan !== this.planMode) {
              this.modeId = perm
              this.planMode = nextPlan
              const tier = nextPlan ? undefined : tierOfClaudeMode(perm)
              if (tier !== undefined) this.mode = tier
              this.emitter.emit({ kind: 'mode_changed', planMode: nextPlan, modeId: perm, ...(tier !== undefined ? { permissionMode: tier } : {}) })
            }
          }
        } else if (ev.subtype === 'local_command_output') {
          if (typeof ev.content === 'string' && ev.content !== '') {
            if (this.running) this.emitter.emit({ kind: 'text_delta', text: ev.content })
            else this.emitter.emit({ kind: 'notice', tone: 'info', text: ev.content.slice(0, 2_000) })
          }
        } else if (ev.subtype === 'task_started' && typeof ev.task_id === 'string') {
          const taskId = ev.task_id
          const classified = classifyClaudeTaskFrame(ev)
          if (classified.suppressed) { this.excludedTaskIds.add(taskId); break }
          const toolUseId = typeof ev.tool_use_id === 'string' && ev.tool_use_id !== '' ? ev.tool_use_id : undefined
          const fallbackDesc = toolUseId ? this.toolCallDescriptions.get(toolUseId) : undefined
          const rawDescription = typeof ev.description === 'string' && ev.description.trim() !== '' ? ev.description.trim() : undefined
          const description = (rawDescription !== undefined ? clampChars(rawDescription, 2_000) : undefined) ?? fallbackDesc
          const childId = classified.isSubagent ? (toolUseId ?? taskId) : undefined
          if (classified.isSubagent && childId !== undefined) {
            this.ensureSubagentCatalogEntry(childId, path, {
              taskId,
              ...(description !== undefined ? { name: description } : {}),
            })
            const rec = this.subagentCatalog.get(childId)
            if (rec) rec.status = 'running'
          }
          const isBg =
            ev.background === true
            || ev.is_backgrounded === true
            || classified.nativeType === 'monitor'
            || classified.taskType === 'workflow'
          if (isBg) {
            this.fgTasks.delete(taskId)
            this.tasks.add(taskId)
          } else {
            this.fgTasks.add(taskId)
          }
          const persistent = ev.persistent === true
          this.emitter.emit({
            kind: 'task_started',
            taskId,
            taskType: classified.taskType,
            ...(classified.nativeType !== undefined ? { nativeType: clampChars(classified.nativeType, 100) } : {}),
            ...(description !== undefined ? { description } : {}),
            ...(toolUseId !== undefined ? { toolCallId: toolUseId } : {}),
            ...(childId !== undefined ? { childSessionId: childId } : {}),
            background: isBg,
            ...(persistent ? { persistent: true } : {}),
            stoppable: true,
          }, path)
        } else if (ev.subtype === 'task_progress' && typeof ev.task_id === 'string') {
          const taskId = ev.task_id
          if (this.excludedTaskIds.has(taskId)) break
          const rawDescription = typeof ev.description === 'string' && ev.description.trim() !== '' ? ev.description.trim() : undefined
          const description = rawDescription !== undefined ? clampChars(rawDescription, 2_000) : undefined
          this.emitter.emit({
            kind: 'task_updated',
            taskId,
            status: 'running',
            ...(description !== undefined ? { description } : {}),
          }, path)
        } else if (ev.subtype === 'task_updated' && typeof ev.task_id === 'string') {
          const taskId = ev.task_id
          if (this.excludedTaskIds.has(taskId)) break
          const patch = (ev.patch && typeof ev.patch === 'object' && !Array.isArray(ev.patch) ? ev.patch : ev) as Record<string, unknown>
          const rawStatus = typeof patch['status'] === 'string' ? patch['status'].toLowerCase() : undefined
          const isBg = patch['is_backgrounded'] === true || patch['background'] === true
          const description = typeof patch['description'] === 'string' && patch['description'].trim() !== '' ? clampChars(patch['description'].trim(), 2_000) : undefined
          if (rawStatus === 'completed' || rawStatus === 'failed' || rawStatus === 'stopped' || rawStatus === 'killed' || rawStatus === 'cancelled' || rawStatus === 'canceled' || rawStatus === 'done' || rawStatus === 'error') {
            this.tasks.delete(taskId)
            this.fgTasks.delete(taskId)
            const finalStatus = rawStatus === 'completed' || rawStatus === 'done' ? 'completed' : rawStatus === 'failed' || rawStatus === 'error' ? 'failed' : 'stopped'
            const childId = this.taskToChildId.get(taskId)
            if (childId !== undefined) {
              const rec = this.subagentCatalog.get(childId)
              if (rec !== undefined) rec.status = finalStatus === 'completed' ? 'done' : finalStatus
            }
            this.emitter.emit({
              kind: 'task_ended',
              taskId,
              status: finalStatus,
              ...(typeof patch['error'] === 'string' ? { summary: patch['error'] } : {}),
            }, path)
          } else {
            if (isBg) {
              this.fgTasks.delete(taskId)
              this.tasks.add(taskId)
            }
            this.emitter.emit({
              kind: 'task_updated',
              taskId,
              ...(rawStatus === 'running' || rawStatus === 'pending' || rawStatus === 'paused' ? { status: rawStatus } : {}),
              ...(isBg ? { background: true, stoppable: true } : {}),
              ...(description !== undefined ? { description } : {}),
            }, path)
          }
        } else if (ev.subtype === 'background_tasks_changed') {
          const rawList = Array.isArray(ev.tasks) ? ev.tasks : []
          const seenLive = new Set<string>()
          for (const rawItem of rawList) {
            if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) continue
            const item = rawItem as Record<string, unknown>
            const taskId = typeof item['task_id'] === 'string' ? item['task_id'] : typeof item['id'] === 'string' ? item['id'] : undefined
            if (!taskId || this.excludedTaskIds.has(taskId)) continue
            const rawStatus = typeof item['status'] === 'string' ? item['status'].toLowerCase() : 'running'
            if (rawStatus === 'completed' || rawStatus === 'failed' || rawStatus === 'stopped' || rawStatus === 'killed' || rawStatus === 'cancelled' || rawStatus === 'canceled') {
              if (this.tasks.delete(taskId)) {
                const finalStatus = rawStatus === 'completed' ? 'completed' : rawStatus === 'failed' ? 'failed' : 'stopped'
                this.settleSubagentTask(taskId, finalStatus === 'completed' ? 'done' : finalStatus)
                this.emitter.emit({ kind: 'task_ended', taskId, status: finalStatus }, path)
              }
              continue
            }
            seenLive.add(taskId)
            if (!this.tasks.has(taskId)) {
              this.fgTasks.delete(taskId)
              this.tasks.add(taskId)
              const classified = classifyClaudeTaskFrame(item)
              const desc = typeof item['description'] === 'string' && item['description'].trim() !== '' ? clampChars(item['description'].trim(), 2_000) : undefined
              this.emitter.emit({
                kind: 'task_started',
                taskId,
                taskType: classified.taskType,
                ...(classified.nativeType ? { nativeType: clampChars(classified.nativeType, 100) } : {}),
                ...(desc ? { description: desc } : {}),
                background: true,
                ...(item['persistent'] === true ? { persistent: true } : {}),
                stoppable: true,
              }, path)
            }
          }
          for (const prevId of [...this.tasks]) {
            if (!seenLive.has(prevId)) {
              this.tasks.delete(prevId)
              this.settleSubagentTask(prevId, 'done')
              this.emitter.emit({ kind: 'task_ended', taskId: prevId, status: 'completed' }, path)
            }
          }
        } else if (ev.subtype === 'task_notification' && typeof ev.task_id === 'string') {
          const taskId = ev.task_id
          const rawSt = typeof ev.status === 'string' ? ev.status.toLowerCase() : ''
          if (this.excludedTaskIds.has(taskId)) {
            if (rawSt !== 'running' && rawSt !== 'in_progress' && rawSt !== 'event' && rawSt !== 'update') {
              this.excludedTaskIds.delete(taskId)
            }
            break
          }
          if (rawSt === 'running' || rawSt === 'in_progress' || rawSt === 'event' || rawSt === 'update') {
            this.emitter.emit({
              kind: 'task_updated',
              taskId,
              status: 'running',
              ...(typeof ev.summary === 'string' && ev.summary.trim() !== '' ? { description: clampChars(ev.summary.trim(), 2_000) } : {}),
            }, path)
            break
          }
          this.tasks.delete(taskId)
          this.fgTasks.delete(taskId)
          const finalStatus = rawSt === 'completed' || rawSt === 'done' ? 'completed' : rawSt === 'stopped' || rawSt === 'killed' || rawSt === 'cancelled' || rawSt === 'canceled' ? 'stopped' : 'failed'
          this.settleSubagentTask(taskId, finalStatus === 'completed' ? 'done' : finalStatus)
          this.emitter.emit({
            kind: 'task_ended',
            taskId,
            status: finalStatus,
            ...(typeof ev.summary === 'string' ? { summary: ev.summary } : {}),
          }, path)
        }
        break
      case 'stream_event':
      case 'assistant': {
        this.resumeLateSteerTurnIfNeeded(path)
        const directMsg = ev.message as { usage?: Record<string, number>; content?: unknown[] } | undefined
        const streamEvent = ev.event as { type?: string; message?: { usage?: Record<string, number> } } | undefined
        const isStreamPrelude = directMsg?.usage === undefined && streamEvent?.type === 'message_start'
        const msgUsage = directMsg?.usage ?? (isStreamPrelude ? streamEvent?.message?.usage : undefined)
        if (msgUsage !== undefined && path.length === 0) {
          const t = totals(msgUsage)
          if (t.input > 0) this.turnContextTokens = t.input
          if (t.input > 0 || t.output > 0) {
            const win = this.contextWindow ?? null
            const pct = t.input > 0 && win !== null && win > 0 ? Math.round((t.input / win) * 1000) / 10 : null
            // `message_start` carries prelude context occupancy (output=0); emit `tokens` only on the finalized
            // `assistant` frame so every model call is counted exactly once in daily token totals.
            this.emitter.emit({
              kind: 'usage',
              usage: {
                ...(t.input > 0 ? { context: { tokens: t.input, contextWindow: win, percent: pct } } : {}),
                ...(!isStreamPrelude ? { tokens: t } : {}),
              },
            })
          }
        }
        const parentId = typeof ev.parent_tool_use_id === 'string' && ev.parent_tool_use_id !== '' ? ev.parent_tool_use_id : undefined
        if (parentId !== undefined && !this.excludedTaskIds.has(parentId) && !this.subagentCatalog.has(parentId)) {
          this.ensureSubagentCatalogEntry(parentId, path.slice(0, -1))
        }
        for (const body of this.content.project(ev, path)) {
          if (body.kind === 'tool_call_started' && typeof body.callId === 'string') {
            this.activeCalls.add(body.callId)
            this.recordToolParent(body.callId, path)
            const desc = extractToolCallDescription(body.input)
            if (desc) {
              if (this.toolCallDescriptions.size >= 256) this.toolCallDescriptions.delete(this.toolCallDescriptions.keys().next().value!)
              this.toolCallDescriptions.set(body.callId, desc)
            }
            const subCall = typeof body.tool === 'string' ? subagentCallOf(body.tool, body.input) : undefined
            if (subCall?.action === 'spawn') {
              this.ensureSubagentCatalogEntry(body.callId, path, { ...(desc ?? subCall.role ?? subCall.prompt ? { name: desc ?? subCall.role ?? subCall.prompt } : {}) })
            }
          } else if (body.kind === 'tool_call_input_delta' && typeof body.callId === 'string' && typeof body.delta === 'string') {
            const prevBuf = this.streamedToolInput.get(body.callId) ?? ''
            if (prevBuf.length < 65_536) {
              const nextBuf = prevBuf + body.delta
              this.streamedToolInput.set(body.callId, nextBuf)
              const trimmed = nextBuf.trim()
              if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
                const desc = extractToolCallDescription(trimmed)
                if (desc) {
                  if (this.toolCallDescriptions.size >= 256) this.toolCallDescriptions.delete(this.toolCallDescriptions.keys().next().value!)
                  this.toolCallDescriptions.set(body.callId, desc)
                }
                const subRec = this.subagentCatalog.get(body.callId)
                if (subRec && !subRec.name) {
                  const subFallback = desc ?? subagentCallOf('Agent', trimmed)?.role ?? subagentCallOf('Agent', trimmed)?.prompt
                  if (subFallback) subRec.name = subFallback
                }
              }
            }
          } else if (body.kind === 'tool_call_input' && typeof body.callId === 'string') {
            this.streamedToolInput.delete(body.callId)
            const desc = extractToolCallDescription(body.input)
            if (desc) {
              if (this.toolCallDescriptions.size >= 256) this.toolCallDescriptions.delete(this.toolCallDescriptions.keys().next().value!)
              this.toolCallDescriptions.set(body.callId, desc)
            }
            const subRec = this.subagentCatalog.get(body.callId)
            if (subRec && !subRec.name) {
              const subFallback = desc ?? subagentCallOf('Agent', body.input)?.role ?? subagentCallOf('Agent', body.input)?.prompt
              if (subFallback) subRec.name = subFallback
            }
          }
          this.emitter.emit(body, path)
        }
        break
      }
      case 'user': {
        const parentId = typeof ev.parent_tool_use_id === 'string' && ev.parent_tool_use_id !== '' ? ev.parent_tool_use_id : undefined
        if (parentId !== undefined && !this.excludedTaskIds.has(parentId) && !this.subagentCatalog.has(parentId)) {
          this.ensureSubagentCatalogEntry(parentId, path.slice(0, -1))
        }
        const rawContent = (ev.message as { content?: unknown } | undefined)?.content
        const content = Array.isArray(rawContent) ? rawContent : []
        for (const raw of content) {
          if (!raw || typeof raw !== 'object') continue
          const b = raw as Record<string, unknown>
          if (b.type !== 'tool_result') continue
          const callId = String(b.tool_use_id ?? '')
          this.activeCalls.delete(callId)
          this.streamedToolInput.delete(callId)
          const subRec = this.subagentCatalog.get(callId)
          if (subRec && subRec.status === 'running' && !this.tasks.has(subRec.taskId)) {
            subRec.status = b.is_error === true ? 'failed' : 'done'
          }
          if (!subRec || (subRec.status !== 'running' && !this.tasks.has(subRec.taskId))) {
            this.toolParents.delete(callId)
          }
          const c = b.content
          const rawText = typeof c === 'string' ? c : JSON.stringify(c ?? '')
          const bounded = boundText(rawText, DEFAULT_TOOL_OUTPUT_MAX_BYTES)
          this.emitter.emit({ kind: 'tool_call_ended', callId, content: [{ type: 'text', text: bounded.text }], result: b.is_error === true ? 'failed' : 'ok' }, path)
        }
        break
      }
      case 'control_cancel_request': {
        const req = (ev.request ?? {}) as Record<string, unknown>
        const requestId = typeof ev.request_id === 'string' && ev.request_id !== ''
          ? ev.request_id
          : typeof req.request_id === 'string' ? req.request_id : ''
        if (requestId !== '' && this.pending.delete(requestId)) {
          this.pendingPaths.delete(requestId)
          this.emitter.emit({ kind: 'app_request_cancelled', requestId }, path)
        }
        break
      }
      case 'control_request': {
        const req = (ev.request ?? {}) as Record<string, unknown>
        const requestId = String(ev.request_id ?? '')
        if (req.subtype !== 'can_use_tool' || requestId === '') break
        const tool = String(req.tool_name ?? 'tool')
        const callId = typeof req.tool_use_id === 'string' && req.tool_use_id !== '' ? req.tool_use_id.slice(0, 200) : undefined
        const isHeadlessWorkerBot = this.botRuntime?.botKind === 'monitor' || this.botRuntime?.botKind === 'reporter'
        if (this.botRuntime && (tool !== 'AskUserQuestion' || isHeadlessWorkerBot)) {
          // Native-tool-first Bot security boundary: allow authorized MCP servers and native tools per Bot permissionMode;
          // block unapproved personal MCP servers and sensitive host credential/config/system paths in ALL modes.
          const decision = evaluateBotToolPermission(tool, req.input, {
            allowedMcpServerNames: this.botRuntime.allowedMcpServerNames,
            cwd: this.cwd,
            hostHomeDir: this.botRuntime.hostHomeDir,
            botHomeDir: this.botRuntime.homeDir,
            botWorkspaceDir: this.botRuntime.workspaceDir,
            botKind: this.botRuntime.botKind,
            engine: 'claude',
            permissionMode: this.planMode ? 'read' : this.mode,
            permissionModeId: this.planMode ? 'plan' : this.modeId,
            ...(this.botRuntime.executionStance ? { executionStance: this.botRuntime.executionStance } : {}),
          })
          if (decision.action !== 'ask') {
            this.send({
              type: 'control_response',
              response: {
                subtype: 'success',
                request_id: requestId,
                response: decision.allowed
                  ? { behavior: 'allow', updatedInput: req.input ?? {} }
                  : { behavior: 'deny', message: decision.reason ?? `Bot security boundary blocked tool "${tool}".` },
              },
            })
            break
          }
        }
        if (tool === 'AskUserQuestion') {
          let questions
          try { questions=claudeQuestions(req.input).questions } catch { this.emitter.emit({kind:'notice',tone:'error',code:'E_CLAUDE_QUESTION_SCHEMA'}); break }
          this.pendingPaths.set(requestId, path)
          this.pending.set(requestId,(allow,_always,input)=>{
            const updatedInput=allow?claudeQuestionInput(req.input,input?.answers):undefined
            const reason=input?.message?.trim()
            this.send({type:'control_response',response:{subtype:'success',request_id:requestId,response:allow?{behavior:'allow',updatedInput}:{behavior:'deny',message:reason?`The user declined the question: ${reason}`:'The user declined to answer the question.'}}})
          })
          this.emitter.emit({kind:'app_request',requestId,type:'claude/AskUserQuestion',requestKind:'question',action:clampChars(questions[0]!.text, 2_000),questions,...(callId !== undefined ? { callId } : {})},path)
          break
        }
        this.pendingPaths.set(requestId, path)
        this.pending.set(requestId, (allow, _always, input) => {
          const reason = input?.message?.trim()
          this.send({
            type: 'control_response',
            response: { subtype: 'success', request_id: requestId, response: allow ? { behavior: 'allow', updatedInput: req.input ?? {} } : { behavior: 'deny', message: reason ? `The user denied this action: ${reason}` : 'The user denied this action.' } },
          })
        })
        this.emitter.emit({
          kind: 'app_request', requestId, type: 'can_use_tool', requestKind: 'approval',
          action: clampChars(`Run ${tool}`, 2_000),
          detail: clampChars(JSON.stringify(req.input ?? {}), 2_000),
          ...(callId !== undefined ? { callId } : {}),
          // Claude's stream names exactly allow / deny; we do not invent "always" for it.
          options: [{ id: 'allow', kind: 'allow_once', name: 'Allow', nativeKind: 'allow' }, { id: 'deny', kind: 'deny', name: 'Deny', nativeKind: 'deny' }],
          optionsSource: 'synthesized',
          toolKind: approvalKind(tool, req.input),
        }, path)
        break
      }
      case 'result': {
        this.emitResultUsage(ev)
        this.turnContextTokens = undefined
        this.content.reset()
        this.toolCallDescriptions.clear()
        this.streamedToolInput.clear()
        this.fgTasks.clear()
        const isErr = ev.is_error === true || (ev.subtype !== undefined && ev.subtype !== 'success')
        const sub = typeof ev.subtype === 'string' ? ev.subtype : ''
        const errText = clampChars(String(ev.result ?? 'the agent failed'), 8_000)
        const terminalReason = typeof ev['terminal_reason'] === 'string' ? ev['terminal_reason'] : ''
        const aborted = /^aborted(?:_|$)/i.test(terminalReason)
          || (sub === 'error_during_execution' && /interrupt|abort|cancel/i.test(errText))
        const hasExplicitStopReason = Object.prototype.hasOwnProperty.call(ev, 'stop_reason')
        const stopReason = hasExplicitStopReason ? ev['stop_reason'] : undefined
        const isPreemptedSteerResult = this.steeredPending
          && !this.cancelRequested
          && (
            (!isErr && hasExplicitStopReason && (stopReason === null || stopReason === 'tool_use'))
            || aborted
          )
        if (isPreemptedSteerResult) {
          this.pruneToolParents(512)
          this.steeredPending = false
          break
        }
        this.settleForegroundSubagents(!isErr ? 'done' : aborted ? 'stopped' : 'failed')
        if (this.tasks.size === 0) {
          this.toolParents.clear()
        } else {
          this.pruneToolParents(512)
        }
        const hadSteeredPending = this.steeredPending
        this.steeredPending = false
        this.cancelRequested = false
        this.awaitingLateSteerTurn = hadSteeredPending && !isErr && !aborted
        this.running = false
        for (const r of this.idleWaiters.splice(0)) r()
        const outcome = !isErr
          ? { kind: 'completed' as const }
          : aborted
            ? { kind: 'aborted' as const }
            : { kind: 'failed' as const, failure: classifyFailure(errText), reason: errText }
        this.emitter.emit({ kind: 'turn_ended', outcome })
        this.requestContextUsage()
        this.scheduleIdle()
        break
      }
      default: break
    }
  }

  /** Idle reclaim: free the process after `idleMs` without a turn, never while background tasks or requests are active. */
  private scheduleIdle(): void {
    clearTimeout(this.idleTimer)
    if (this.idleMs <= 0 || this.dead) return
    this.idleTimer = setTimeout(() => {
      if (this.dead) return
      if (this.running || this.tasks.size > 0 || this.pending.size > 0) { this.scheduleIdle(); return }
      void this.close()
    }, this.idleMs)
    this.idleTimer.unref()
  }

  async prompt(inputId: string, text: string, origin?: InputOrigin, attachments?: readonly LocalAttachment[]): Promise<void> {
    if (this.dead) throw new Error('Claude session is closed')
    clearTimeout(this.idleTimer)
    const trimmed = text.trim()
    const planMatch = /^\/plan(?:\s+([\s\S]+))?$/i.exec(trimmed)
    if (planMatch) {
      const arg = (planMatch[1] ?? '').trim()
      const wireAtts = stripLocalAttachments(attachments)
      if (!arg || /^(on|off|enter|exit|true|false)$/i.test(arg)) {
        const nextPlan = !arg ? !this.planMode : /^(on|enter|true)$/i.test(arg)
        this.emitter.emit({ kind: 'user_message', input: text, inputId, evidence: 'acknowledged', ...(origin ? { origin } : {}), ...(wireAtts ? { attachments: wireAtts } : {}) })
        this.emitter.emit({ kind: 'turn_started' })
        await this.setPlanMode(nextPlan)
        this.emitter.emit({ kind: 'text_delta', text: nextPlan ? 'Plan mode enabled.' : 'Plan mode disabled.' })
        this.emitter.emit({ kind: 'turn_ended', outcome: { kind: 'completed' } })
        this.scheduleIdle()
        return
      }
      await this.setPlanMode(true)
      this.steeredPending = false
      this.awaitingLateSteerTurn = false
      this.cancelRequested = false
      this.running = true
      this.emitter.emit({ kind: 'user_message', input: text, inputId, evidence: 'acknowledged', ...(origin ? { origin } : {}), ...(wireAtts ? { attachments: wireAtts } : {}) })
      this.emitter.emit({ kind: 'turn_started' })
      this.send({ type: 'user', message: { role: 'user', content: buildClaudeUserContent(arg, attachments) } })
      return
    }
    this.steeredPending = false
    this.awaitingLateSteerTurn = false
    this.cancelRequested = false
    this.running = true
    const wireAtts = stripLocalAttachments(attachments)
    this.emitter.emit({ kind: 'user_message', input: text, inputId, evidence: 'acknowledged', ...(origin ? { origin } : {}), ...(wireAtts ? { attachments: wireAtts } : {}) })
    // The turn boundary is a fact of the engine (print mode starts one per user message).
    this.emitter.emit({ kind: 'turn_started' })
    this.send({ type: 'user', message: { role: 'user', content: buildClaudeUserContent(text, attachments) } })
  }

  async setModel(model: string | null | undefined): Promise<void> {
    if (this.dead) return
    this.send({ type: 'control_request', request_id: `cfg-${randomUUID()}`, request: { subtype: 'set_model', model: model && model !== 'default' ? model : null } })
    if (model) this.emitter.emit({ kind: 'model', model })
  }

  async setPermissionTier(tier: PermissionTier): Promise<void> {
    if (this.botRuntime) {
      // Isolated Bot sessions keep wire `--permission-mode default` so `can_use_tool` always inspects sensitive paths.
      this.mode = tier
      this.planMode = false
      const target = MODE_FLAG[tier]
      this.modeId = target
      this.lastNonPlanModeId = target
      this.emitter.emit({ kind: 'mode_changed', planMode: false, modeId: target, permissionMode: tier })
      return
    }
    const prevMode = this.mode
    this.mode = tier
    if (tier !== 'read') this.lastNonPlanModeId = MODE_FLAG[tier]
    if (tier === 'read') {
      await this.setPlanMode(true)
      return
    }
    if (this.planMode && prevMode !== 'read') return
    this.planMode = false
    const target = MODE_FLAG[tier]
    const previous = this.modeId
    this.modeId = target
    this.requestPermissionMode(target, previous)
    this.emitter.emit({ kind: 'mode_changed', planMode: false, modeId: target, permissionMode: tier })
  }

  async setPlanMode(enabled: boolean): Promise<void> {
    if (this.botRuntime) {
      // Keep wire `--permission-mode default` so `can_use_tool` always enforces sensitive-path & MCP boundaries.
      this.planMode = enabled
      const target = enabled ? 'plan' : (this.lastNonPlanModeId || MODE_FLAG[this.mode])
      this.modeId = target
      const tier = enabled ? undefined : tierOfClaudeMode(target)
      if (tier !== undefined) this.mode = tier
      this.emitter.emit({ kind: 'mode_changed', planMode: enabled, modeId: target, ...(enabled ? {} : { permissionMode: this.mode }) })
      return
    }
    this.planMode = enabled
    const target = enabled ? 'plan' : this.lastNonPlanModeId
    const previousForPlan = this.modeId
    this.modeId = target
    const tier = enabled ? undefined : tierOfClaudeMode(target)
    if (tier !== undefined) this.mode = tier
    this.requestPermissionMode(target, previousForPlan)
    this.emitter.emit({ kind: 'mode_changed', planMode: enabled, modeId: target, ...(tier !== undefined ? { permissionMode: tier } : {}) })
  }

  async setModeId(modeId: string | null): Promise<void> {
    if (this.botRuntime) {
      if (modeId === 'plan') {
        await this.setPlanMode(true)
        return
      }
      if (modeId === null) {
        await this.setPlanMode(false)
        return
      }
      if (!isClaudeMode(modeId)) {
        this.emitter.emit({ kind: 'notice', tone: 'warn', code: 'E_CLAUDE_MODE_UNKNOWN', text: `Claude Code has no permission mode "${modeId}"; keeping ${this.modeId}.` })
        return
      }
      this.planMode = false
      this.modeId = modeId
      this.lastNonPlanModeId = modeId
      const tier = tierOfClaudeMode(modeId) ?? (modeId === 'auto' || modeId === 'dontAsk' ? 'write' : this.mode)
      this.mode = tier
      this.emitter.emit({ kind: 'mode_changed', planMode: false, modeId, permissionMode: tier })
      return
    }
    if (modeId === 'plan') {
      await this.setPlanMode(true)
      return
    }
    if (modeId === null) {
      await this.setPlanMode(false)
      return
    }
    if (!isClaudeMode(modeId)) {
      // An unknown id would be rejected by the CLI while the UI showed a mode that is not running: refuse with a notice.
      this.emitter.emit({ kind: 'notice', tone: 'warn', code: 'E_CLAUDE_MODE_UNKNOWN', text: `Claude Code has no permission mode "${modeId}"; keeping ${this.modeId}.` })
      return
    }
    const previous = this.modeId
    this.planMode = false
    this.modeId = modeId
    this.lastNonPlanModeId = modeId
    const tier = tierOfClaudeMode(modeId)
    if (tier !== undefined) this.mode = tier
    this.requestPermissionMode(modeId, previous)
    this.emitter.emit({ kind: 'mode_changed', planMode: false, modeId, ...(tier !== undefined ? { permissionMode: tier } : {}) })
  }

  async setEffort(effort: string | null | undefined): Promise<void> {
    this.effort = effort ?? undefined
    if (!this.dead) {
      this.send({ type: 'control_request', request_id: `cfg-${randomUUID()}`, request: { subtype: 'apply_flag_settings', settings: { effortLevel: effort ?? null } } })
    }
    if (effort) this.emitter.emit({ kind: 'effort', effort })
  }

  private rebuildCommands(emitIfChanged: boolean): void {
    const merged = mergeClaudeCommands({
      initSlashCommands: this.initSlashCommands,
      initSkills: this.initSkills,
      fsCommands: this.fsCommands,
    })
    this.discoveredCommands = merged
    if (!emitIfChanged) return
    const hasRuntimeDiscovery = this.fsCommands.length > 0 || this.initSlashCommands.length > 0 || this.initSkills.length > 0
    if (!hasRuntimeDiscovery) return
    const key = JSON.stringify(merged.map((c) => [c.name, c.source, c.scope, c.description]))
    if (key !== this.lastCommandsKey) {
      this.lastCommandsKey = key
      this.emitter.emit({ kind: 'commands_updated', commands: merged, modes: [...CLAUDE_MODES] })
    }
  }

  async listCommands(): Promise<CommandListResult> {
    const configDir = this.remote
      ? this.spec.env?.['CLAUDE_CONFIG_DIR']
      : claudeConfigDirFor(this.spec, this.claudeRoot)
    this.fsCommands = await discoverClaudeFilesystemCommands({
      claudeConfigDir: configDir,
      cwd: this.cwd,
      remote: this.remote,
      env: this.spec.env,
    }).catch(() => [] as SlashCommandDecl[])
    this.rebuildCommands(false)
    return {
      commands: this.discoveredCommands,
      modes: [...CLAUDE_MODES],
      planMode: this.planMode,
      modeId: this.modeId,
      source: 'runtime',
    }
  }

  async executeCommand(opts: ExecuteCommandOptions): Promise<ExecuteCommandResult> {
    if (this.dead) return { ok: false, error: 'Claude session is closed' }
    const cmd = opts.command.trim().replace(/^\/+/, '')
    const cleanArgs = opts.args?.trim() ?? ''
    if (!cmd) return { ok: false, error: 'Command must not be empty' }

    if (cmd === 'plan') {
      if (!cleanArgs) {
        await this.setPlanMode(!this.planMode)
      } else if (/^(on|enter|true)$/i.test(cleanArgs)) {
        await this.setPlanMode(true)
      } else if (/^(off|exit|false)$/i.test(cleanArgs)) {
        await this.setPlanMode(false)
      } else {
        await this.setPlanMode(true)
        if (this.running) {
          const steered = await this.steer(randomUUID(), cleanArgs, { kind: 'user' }, opts.attachments)
          if (!steered) {
            await this.prompt(randomUUID(), cleanArgs, { kind: 'user' }, opts.attachments)
          }
        } else {
          await this.prompt(randomUUID(), cleanArgs, { kind: 'user' }, opts.attachments)
        }
      }
      return {
        ok: true,
        handled: true,
        planMode: this.planMode,
        modeId: this.modeId,
        output: this.planMode ? 'Plan mode enabled' : 'Plan mode disabled',
      }
    }

    if (cmd === 'compact' && this.running) {
      return { ok: false, error: 'Finish the active turn before running /compact' }
    }

    if (cmd === 'model' && cleanArgs !== '') {
      await this.setModel(cleanArgs)
      return { ok: true, handled: true, output: `Switched model to ${cleanArgs}` }
    }

    if (cmd === 'effort' && cleanArgs !== '') {
      await this.setEffort(cleanArgs)
      return { ok: true, handled: true, output: `Effort set to ${cleanArgs}` }
    }

    const slashText = cleanArgs ? `/${cmd} ${cleanArgs}` : `/${cmd}`
    if (this.running) {
      const steered = await this.steer(randomUUID(), slashText, { kind: 'user' }, opts.attachments)
      if (!steered) {
        await this.prompt(randomUUID(), slashText, { kind: 'user' }, opts.attachments)
      }
    } else {
      await this.prompt(randomUUID(), slashText, { kind: 'user' }, opts.attachments)
    }
    return { ok: true, handled: true }
  }

  steer(inputId: string, text: string, origin?: InputOrigin, attachments?: readonly LocalAttachment[]): Promise<boolean> {
    if (!this.running || this.dead) return Promise.resolve(false)
    if (/^\/compact(?:\s|$)/i.test(text.trim())) return Promise.resolve(false)
    this.steeredPending = true
    this.cancelRequested = false
    const wireAtts = stripLocalAttachments(attachments)
    this.emitter.emit({ kind: 'user_message', input: text, inputId, evidence: 'acknowledged', ...(origin ? { origin } : {}), ...(wireAtts ? { attachments: wireAtts } : {}) })
    this.send({ type: 'user', priority: 'now', message: { role: 'user', content: buildClaudeUserContent(text, attachments) } })
    return Promise.resolve(true)
  }

  cancel(): Promise<void> {
    this.cancelRequested = true
    this.steeredPending = false
    this.awaitingLateSteerTurn = false
    if (this.pending.size > 0) {
      for (const [reqId, fn] of [...this.pending]) {
        const path = this.pendingPaths.get(reqId)
        this.pending.delete(reqId)
        this.pendingPaths.delete(reqId)
        this.emitter.emit({ kind: 'app_request_cancelled', requestId: reqId }, path)
        fn(false, false)
      }
    }
    this.send({ type: 'control_request', request_id: `int-${String(Date.now())}`, request: { subtype: 'interrupt' } })
    return Promise.resolve()
  }

  /** Stop one live background task (monitor, background bash, background agent) via Claude CLI stream-json `stop_task`. */
  async stopTask(taskId: string): Promise<boolean> {
    if (this.dead || !this.child?.stdin?.writable) return false
    const reqId = `stop-${randomUUID()}`
    const ok = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        if (this.pendingStopRequests.delete(reqId)) resolve(false)
      }, 5_000)
      timer.unref()
      this.pendingStopRequests.set(reqId, (accepted) => {
        clearTimeout(timer)
        resolve(accepted)
      })
      this.send({ type: 'control_request', request_id: reqId, request: { subtype: 'stop_task', task_id: taskId } })
    })
    if (ok && (this.tasks.delete(taskId) || this.fgTasks.delete(taskId))) {
      this.settleSubagentTask(taskId, 'stopped')
      this.emitter.emit({ kind: 'task_ended', taskId, status: 'stopped' })
    } else if (ok) {
      this.settleSubagentTask(taskId, 'stopped')
    }
    return ok
  }

  /**
   * Native Claude Code stream-json `side_question` control_request (same channel as CLI `/btw`).
   * Runs concurrently without interrupting the active turn, without tools, and without transcript writes.
   */
  async askSideQuestion(question: string, timeoutMs: number): Promise<string> {
    if (this.dead || !this.child?.stdin?.writable) {
      throw Object.assign(new Error('Claude session is not active'), { code: 'E_FORK_UNSUPPORTED' })
    }
    const reqId = `side-${randomUUID()}`
    const budget = Math.max(1_000, timeoutMs)
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingSideQuestions.delete(reqId)) {
          reject(Object.assign(new Error('Claude side question timed out'), { code: 'TIMEOUT' }))
        }
      }, budget)
      timer.unref()
      this.pendingSideQuestions.set(reqId, { resolve, reject, timer })
      this.send({ type: 'control_request', request_id: reqId, request: { subtype: 'side_question', question } })
    })
  }

  async answer(requestId: string, input: AnswerInput): Promise<boolean> {
    const fn = this.pending.get(requestId)
    if (fn === undefined) return Promise.resolve(false)
    const allow = input.answers !== undefined || (input.optionId !== undefined ? input.optionId === 'allow' : input.decision === 'allow_once' || input.decision === 'allow_always')
    fn(allow, input.decision === 'allow_always', input)
    this.pending.delete(requestId)
    this.pendingPaths.delete(requestId)
    return Promise.resolve(true)
  }

  /**
   * Native fork: Claude's on-disk transcript is the engine conversation. Copy it to a fresh session id (remapping message
   * UUIDs and optionally slicing to the completed turn enclosing `upToAt`) and let the hub open a new session with
   * `engineRef = forkRef`; works for both local and SSH-remote Claude sessions without disturbing an active turn.
   */
  async fork(boundary: 'last_turn_end' | 'now', opts?: ForkOptions): Promise<{ forkRef: string }> {
    return forkClaudeSessionTranscript({
      spec: this.spec,
      claudeRoot: this.claudeRoot,
      remote: this.remote,
      isDead: () => this.dead,
      isRunning: () => this.running,
      currentEngineRef: () => this.cliSessionId,
      whenEngineRef: () => this.whenEngineRef(),
      waitIdle: (ms) => this.waitIdle(ms),
      boundary,
      opts,
    })
  }

  private waitIdle(ms: number): Promise<void> {
    if (!this.running) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const done = (): void => { clearTimeout(timer); this.idleWaiters = this.idleWaiters.filter((x) => x !== onIdle) }
      const onIdle = (): void => { done(); resolve() }
      const timer = setTimeout(() => {
        done()
        reject(Object.assign(new Error('Claude is still working; wait for the current turn to finish and retry'), {
          code: 'E_CONFLICT',
          details: { reason: 'fork_busy' },
        }))
      }, ms)
      timer.unref()
      this.idleWaiters.push(onIdle)
    })
  }

  /** Live MCP server & tool introspection via Claude CLI `control_request` (`initialize` + `mcp_status`). */
  async inspectCapabilities(): Promise<LiveCapabilitySnapshot> {
    if (this.dead) {
      return {
        liveVerified: true,
        isolated: Boolean(this.botRuntime),
        mountedTools: [],
        mountedMemoryTools: [],
        mcpServerStatuses: [{ name: 'anywhere', status: 'disconnected', error: 'claude session closed', toolCount: 0 }],
      }
    }
    const queryControlInit = (): Promise<void> => new Promise((resolve) => {
      if (this.controlInitialized || this.dead) { resolve(); return }
      const rid = `bot-init-${randomUUID()}`
      const timer = setTimeout(() => { this.pendingInitRequests.delete(rid); resolve() }, 8_000)
      timer.unref?.()
      this.pendingInitRequests.set(rid, () => { clearTimeout(timer); resolve() })
      this.send({ type: 'control_request', request_id: rid, request: { subtype: 'initialize' } })
    })
    const queryMcpOnce = (): Promise<Array<Record<string, unknown>>> => new Promise((resolve) => {
      if (this.dead) { resolve([]); return }
      const rid = `bot-mcp-${randomUUID()}`
      const timer = setTimeout(() => { this.pendingMcpStatusRequests.delete(rid); resolve([]) }, 5_000)
      timer.unref?.()
      this.pendingMcpStatusRequests.set(rid, (servers) => { clearTimeout(timer); resolve(servers) })
      this.send({ type: 'control_request', request_id: rid, request: { subtype: 'mcp_status' } })
    })

    await queryControlInit()
    let rawServers: Array<Record<string, unknown>> = []
    const deadline = Date.now() + 12_000
    while (!this.dead && Date.now() < deadline) {
      rawServers = await queryMcpOnce()
      const anyPending = rawServers.some((s) => String(s['status'] ?? '').toLowerCase() === 'pending')
      if (rawServers.length > 0 && !anyPending) break
      await new Promise((r) => setTimeout(r, 200))
    }

    const mountedTools: string[] = []
    const mountedMemoryTools: string[] = []
    const mcpServerStatuses: Array<{ name: string; status: string; error?: string; toolCount?: number }> = []
    const seenServers = new Set<string>()

    for (const srv of rawServers) {
      const name = typeof srv['name'] === 'string' ? srv['name'] : ''
      if (!name) continue
      seenServers.add(name)
      const status = typeof srv['status'] === 'string' ? srv['status'] : 'unknown'
      const errText = typeof srv['error'] === 'string' && srv['error'] ? srv['error'] : undefined
      const rawTools = Array.isArray(srv['tools']) ? (srv['tools'] as Array<Record<string, unknown> | string>) : []
      const names = rawTools
        .map((t) => (typeof t === 'string' ? t : (typeof t?.['name'] === 'string' ? t['name'] : '')))
        .filter(Boolean)
      mcpServerStatuses.push({ name, status, ...(errText ? { error: errText } : {}), toolCount: names.length })
      if (name === 'anywhere') {
        for (const tn of names) mountedTools.push(tn.startsWith('mcp__anywhere__') ? tn : `mcp__anywhere__${tn}`)
      } else if (name === 'anywhere-memory') {
        for (const tn of names) mountedMemoryTools.push(tn.startsWith('mcp__anywhere-memory__') ? tn : `mcp__anywhere-memory__${tn}`)
      }
    }

    // Fall back to `system/init` tools if a fixture/older CLI did not implement `mcp_status`
    if (rawServers.length === 0 && (this.initTools.length > 0 || this.initMcpServers.length > 0)) {
      for (const t of this.initTools) {
        if (t.startsWith('mcp__anywhere__')) mountedTools.push(t)
        else if (t.startsWith('mcp__anywhere-memory__')) mountedMemoryTools.push(t)
      }
      for (const s of this.initMcpServers) {
        seenServers.add(s.name)
        mcpServerStatuses.push(s)
      }
    }

    if (this.botRuntime) {
      for (const reqName of ['anywhere', 'anywhere-memory']) {
        if (!seenServers.has(reqName)) {
          mcpServerStatuses.push({ name: reqName, status: 'missing', error: `required MCP server "${reqName}" not mounted in Claude session`, toolCount: 0 })
        }
      }
    }

    const probedNativeTools = extractNonMcpNativeTools(this.initTools)
    return {
      liveVerified: true,
      isolated: Boolean(this.botRuntime),
      mountedTools,
      mountedMemoryTools,
      ...(probedNativeTools.length > 0 ? { probedNativeTools } : {}),
      mcpServerStatuses,
    }
  }

  probedNativeTools(): string[] {
    return extractNonMcpNativeTools(this.initTools)
  }

  async close(): Promise<void> {
    clearTimeout(this.idleTimer)
    const wasRunning = this.running
    this.dead = true
    this.running = false
    this.resolveIds(undefined)
    for (const r of this.idleWaiters.splice(0)) r()
    for (const [reqId, fn] of this.pending) {
      this.emitter.emit({ kind: 'app_request_cancelled', requestId: reqId }, this.pendingPaths.get(reqId))
      fn(false, false)
    }
    for (const resolveStop of this.pendingStopRequests.values()) resolveStop(false)
    this.pendingStopRequests.clear()
    for (const side of this.pendingSideQuestions.values()) {
      clearTimeout(side.timer)
      side.reject(Object.assign(new Error('Claude session closed'), { code: 'E_AGENT_UNAVAILABLE' }))
    }
    this.pendingSideQuestions.clear()
    this.pending.clear()
    this.pendingPaths.clear()
    this.tasks.clear()
    this.fgTasks.clear()
    this.toolCallDescriptions.clear()
    this.streamedToolInput.clear()
    this.settleAllRunningSubagents('stopped')
    if (wasRunning) {
      this.emitter.emit({ kind: 'turn_ended', outcome: { kind: 'aborted' } })
    }
    this.child = undefined
    const sup = this.supervised
    this.supervised = undefined
    if (sup) await sup.stop().catch(() => undefined)
    this.ownershipHandle?.remove()
    this.ownershipHandle = undefined
  }
}

export interface ClaudeAdapterOptions {
  idleReclaimMs?: number
  /** Transport selection: `'auto'` uses `@anthropic-ai/claude-agent-sdk` for real CLIs and supervised stream-json for scripted test shims. */
  transport?: 'auto' | 'sdk' | 'stream-json'
  ownership?: ProviderOwnershipJournal
  queryImpl?: typeof ClaudeSdkModule.query
  /** Optional remote transport (e.g. SSH stdio relay) — forces `stream-json` over remote stdio. */
  remote?: RemoteSpawnTransport
  /** Explicit Claude config dir for native `custom-title` writeback (defaults to `spec.env.CLAUDE_CONFIG_DIR` or `~/.claude`). */
  claudeRoot?: string
}

async function runColdClaudeSideQuestion(opts: {
  spec: LaunchSpec
  remote?: RemoteSpawnTransport
  cwd: string
  engineRef: string
  question: string
  timeoutMs: number
}): Promise<string> {
  const args = [
    ...(opts.spec.args ?? []),
    '--print',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    '--no-session-persistence',
    '--resume', opts.engineRef,
    '--permission-mode', 'plan',
    '--permission-prompt-tool', 'stdio',
  ]
  let proc: SupervisedProcess
  if (opts.remote) {
    const bin = await opts.remote.which(opts.spec.command)
    if (!bin) throw Object.assign(new Error(`${opts.spec.command}: not found on ${opts.remote.label}`), { code: 'E_AGENT_UNAVAILABLE' })
    proc = opts.remote.spawn({ command: bin, args, cwd: opts.cwd, env: { ...(opts.spec.env ?? {}) } })
  } else {
    const bin = findExecutable(opts.spec.command)
    if (bin === undefined) throw Object.assign(new Error(`${opts.spec.command}: not found`), { code: 'E_AGENT_UNAVAILABLE' })
    proc = spawnSupervisedProcess({
      command: bin,
      args,
      cwd: opts.cwd,
      env: cleanEnv(process.env, opts.spec.env ?? {}),
      lifetime: 'session',
      closeRequest: 'stdin-end-and-sigterm',
    })
  }
  const child = proc.child
  const initId = `init-${randomUUID()}`
  const sideId = `side-${randomUUID()}`
  const budget = Math.max(1_000, opts.timeoutMs)
  return new Promise<string>((resolve, reject) => {
    let settled = false
    let sideSent = false
    let buf = ''
    let stderr = ''
    let fallbackTimer: NodeJS.Timeout | undefined
    const finish = (err?: Error, text?: string): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (fallbackTimer !== undefined) clearTimeout(fallbackTimer)
      void proc.stop().catch(() => undefined)
      if (err) reject(err)
      else resolve(text ?? '')
    }
    const sendSide = (): void => {
      if (settled || sideSent) return
      sideSent = true
      if (fallbackTimer !== undefined) { clearTimeout(fallbackTimer); fallbackTimer = undefined }
      try {
        child.stdin?.write(`${JSON.stringify({ type: 'control_request', request_id: sideId, request: { subtype: 'side_question', question: opts.question } })}\n`)
      } catch (e) {
        finish(Object.assign(e instanceof Error ? e : new Error(String(e)), { code: 'E_AGENT_UNAVAILABLE' }))
      }
    }
    const timer = setTimeout(() => {
      finish(Object.assign(new Error('Claude side question timed out'), { code: 'TIMEOUT' }))
    }, budget)
    timer.unref()

    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (c: string) => { stderr = `${stderr}${c}`.slice(-2_000) })
    child.stdin?.on('error', () => { /* handled via exit */ })
    child.on('error', (e) => finish(Object.assign(new Error(`Claude side question failed to start: ${e.message}`), { code: 'E_AGENT_UNAVAILABLE' })))
    child.on('exit', (code) => {
      const tail = stderr.trim().split('\n').slice(-2).join(' ')
      finish(Object.assign(new Error(tail || `Claude side question process exited (${String(code)})`), { code: 'E_AGENT_UNAVAILABLE' }))
    })
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      buf += chunk
      for (;;) {
        const at = buf.indexOf('\n')
        if (at < 0) break
        const line = buf.slice(0, at).trim()
        buf = buf.slice(at + 1)
        if (!line) continue
        let msg: { type?: unknown; response?: { subtype?: unknown; request_id?: unknown; response?: Record<string, unknown>; error?: unknown; error_code?: unknown } }
        try { msg = JSON.parse(line) } catch { continue }
        if (msg.type !== 'control_response') continue
        const r = msg.response
        const rid = typeof r?.request_id === 'string' ? r.request_id : ''
        if (rid === initId) {
          sendSide()
          continue
        }
        if (rid !== sideId) continue
        if (r?.subtype === 'error') {
          finish(Object.assign(new Error(String(r.error ?? r.error_code ?? 'Claude side question failed').slice(0, 500)), { code: 'E_AGENT_UNAVAILABLE' }))
          return
        }
        const rawResp = r?.response?.['response']
        const synthetic = r?.response?.['synthetic'] === true
        if (typeof rawResp !== 'string') {
          finish(Object.assign(new Error('Claude side question returned no answer'), { code: 'E_FORK_UNSUPPORTED' }))
          return
        }
        const text = rawResp.trim()
        if (text === '' || (synthetic && text.startsWith('(API error:'))) {
          finish(Object.assign(new Error(text || 'Claude side question returned an empty answer'), { code: 'E_AGENT_UNAVAILABLE' }))
          return
        }
        finish(undefined, text)
        return
      }
    })
    child.once('spawn', () => {
      try {
        child.stdin?.write(`${JSON.stringify({ type: 'control_request', request_id: initId, request: { subtype: 'initialize' } })}\n`)
      } catch (e) {
        finish(Object.assign(e instanceof Error ? e : new Error(String(e)), { code: 'E_AGENT_UNAVAILABLE' }))
        return
      }
      fallbackTimer = setTimeout(sendSide, 400)
      fallbackTimer.unref()
    })
  })
}

let cachedClaudeSdkAvailable: boolean | undefined
function isClaudeSdkPackageAvailable(): boolean {
  if (cachedClaudeSdkAvailable !== undefined) return cachedClaudeSdkAvailable
  try {
    createRequire(import.meta.url).resolve('@anthropic-ai/claude-agent-sdk')
    cachedClaudeSdkAvailable = true
  } catch {
    cachedClaudeSdkAvailable = false
  }
  return cachedClaudeSdkAvailable
}

export function createClaudeAdapter(spec: LaunchSpec, options: ClaudeAdapterOptions = {}): AgentAdapter {
  const envIdleMs = Number.parseInt(process.env.AA_CLI_IDLE_RECLAIM_MS || '', 10)
  const defaultIdleMs = Number.isFinite(envIdleMs) && envIdleMs >= 10_000 ? envIdleMs : 300_000
  const idleMs = options.idleReclaimMs ?? defaultIdleMs
  const useSdk = !options.remote && (
    options.transport === 'sdk'
    || options.queryImpl !== undefined
    || (options.transport !== 'stream-json' && (!spec.args || spec.args.length === 0) && isClaudeSdkPackageAvailable())
  )
  const sessions = new Map<string, ClaudeSession | ClaudeSdkSession>()
  const claudeRoot = claudeConfigDirFor(spec, options.claudeRoot)
  const capListeners = new Set<() => void>()
  const rememberedNativeTools = new Set<string>()
  const notifyCapChanged = (): void => {
    for (const cb of [...capListeners]) {
      try { cb() } catch { /* listener errors must not disrupt adapter */ }
    }
  }
  const onSessionToolsUpdated = (tools: readonly string[]): void => {
    const filtered = extractNonMcpNativeTools(tools)
    let changed = false
    for (const tn of filtered) {
      if (!rememberedNativeTools.has(tn)) {
        rememberedNativeTools.add(tn)
        changed = true
      }
    }
    if (changed) notifyCapChanged()
  }
  return {
    kind: 'claude',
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
    async listModels(): Promise<ModelInfo[]> {
      for (const s of sessions.values()) {
        if (s instanceof ClaudeSdkSession && s.state() !== 'closed') {
          const live = await s.supportedModels()
          if (live && live.length > 0) return live
        }
      }
      if (options.remote) return CLAUDE_MODELS.map((m) => ({ ...m, efforts: [...(m.efforts ?? [])] }))
      return (await claudeModels(spec)).models
    },
    async catalog(): Promise<CatalogInfo> {
      for (const s of sessions.values()) {
        if (s instanceof ClaudeSdkSession && s.state() !== 'closed') {
          const live = await s.supportedModels()
          if (live && live.length > 0) return { models: live, canSwitch: true, source: 'runtime' }
        }
      }
      if (options.remote) return { models: CLAUDE_MODELS.map((m) => ({ ...m, efforts: [...(m.efforts ?? [])] })), canSwitch: true, source: 'static' }
      const { models, live } = await claudeModels(spec)
      return { models, canSwitch: true, source: live ? 'runtime' : 'static' }
    },
    defaultModel(): string | undefined { return 'default' },
    onCapabilitiesChanged(cb: () => void): () => void {
      capListeners.add(cb)
      return () => { capListeners.delete(cb) }
    },
    capabilities(): AgentCapabilities {
      const liveNative = new Set<string>(rememberedNativeTools)
      for (const s of sessions.values()) {
        if (s.state() === 'closed') continue
        for (const tn of s.probedNativeTools()) liveNative.add(tn)
      }
      const probedNativeTools = [...liveNative]
      const lowerProbed = new Set(probedNativeTools.map((t) => t.toLowerCase()))
      const probedHasBrowser = [...lowerProbed].some((t) => t === 'browser_subagent' || t === 'browser_use' || t.startsWith('browser_') || t.startsWith('playwright_'))
      const probedHasSchedule = lowerProbed.has('schedule') || lowerProbed.has('cron') || lowerProbed.has('cron_create') || lowerProbed.has('schedule_task')
      const probedHasReminder = lowerProbed.has('reminder') || lowerProbed.has('create_reminder')
      const probedHasMonitor = lowerProbed.has('watcher') || lowerProbed.has('monitor') || lowerProbed.has('create_watcher')
      return {
        fork: 'native', ask: ['snapshot'], forkProbe: 'verified', steer: true,
        queue: { supported: true, durable: false }, withdraw: false, discover: true, resume: true,
        transport: useSdk ? 'sdk' : 'cli',
        compact: true, contextUsage: true, mcpServers: true, subagents: true,
        terminalHandoff: true, approvalEnforcement: true,
        commands: true, skills: true, planMode: true,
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
    async askSide(opts: SideAskOptions): Promise<SideAskResult> {
      if (opts.mode !== 'snapshot') {
        throw Object.assign(new Error(`Claude Code side-ask uses native snapshot channel, not '${opts.mode}'`), { code: 'E_FORK_UNSUPPORTED' })
      }
      const live = (opts.sessionId ? sessions.get(opts.sessionId) : undefined)
        ?? [...sessions.values()].find((s) => s.state() !== 'closed' && opts.engineRef !== undefined && s.engineRef() === opts.engineRef)
      if (live && live.state() !== 'closed') {
        const wasRunning = live.state() === 'running'
        try {
          const text = await live.askSideQuestion(opts.question, opts.timeoutMs)
          return { text: text.slice(0, opts.maxReplyChars), includesInflight: wasRunning }
        } catch (err) {
          const code = (err as { code?: unknown } | null)?.code
          const fallbackRef = opts.engineRef ?? live.engineRef()
          if (code !== 'E_FORK_UNSUPPORTED' || wasRunning || !fallbackRef) throw err
          const text = await runColdClaudeSideQuestion({
            spec,
            ...(options.remote ? { remote: options.remote } : {}),
            cwd: opts.cwd,
            engineRef: fallbackRef,
            question: opts.question,
            timeoutMs: opts.timeoutMs,
          })
          return { text: text.slice(0, opts.maxReplyChars), includesInflight: false }
        }
      }
      if (!opts.engineRef) {
        throw Object.assign(new Error('Claude session is not active and has no engine ref to resume'), { code: 'E_NO_ENGINE_REF' })
      }
      const text = await runColdClaudeSideQuestion({
        spec,
        ...(options.remote ? { remote: options.remote } : {}),
        cwd: opts.cwd,
        engineRef: opts.engineRef,
        question: opts.question,
        timeoutMs: opts.timeoutMs,
      })
      return { text: text.slice(0, opts.maxReplyChars), includesInflight: false }
    },
    async listCommands(opts?: { cwd?: string | undefined; sessionId?: string | undefined }): Promise<CommandListResult> {
      if (opts?.sessionId) {
        const active = sessions.get(opts.sessionId)
        if (active && active.state() !== 'closed') {
          return active.listCommands()
        }
      }
      for (const s of sessions.values()) {
        if (s.state() !== 'closed' && !opts?.cwd) {
          return s.listCommands()
        }
      }
      let sdkCmds: RawClaudeSdkCommand[] | undefined
      if (!options.remote && (!spec.args || spec.args.length === 0)) {
        const bin = findExecutable(spec.command)
        if (bin) sdkCmds = await probeCommands(bin, spec)
      }
      const fsCommands = await discoverClaudeFilesystemCommands({
        claudeConfigDir: options.remote ? spec.env?.['CLAUDE_CONFIG_DIR'] : claudeRoot,
        cwd: opts?.cwd,
        remote: options.remote,
        env: spec.env,
      }).catch(() => [] as SlashCommandDecl[])
      const commands = mergeClaudeCommands({ sdkCommands: sdkCmds, fsCommands })
      return {
        commands,
        modes: [...CLAUDE_MODES],
        source: sdkCmds || fsCommands.length > 0 ? 'runtime' : 'static',
      }
    },
    async configure(opts: ConfigureSessionOptions): Promise<unknown> {
      const s = sessions.get(opts.sessionId)
      if (!s || s.state() === 'closed') return { hotSwitched: false }
      if (opts.permissionMode !== undefined) await s.setPermissionTier(opts.permissionMode)
      if (opts.modeId !== undefined) await s.setModeId(opts.modeId)
      else if (opts.planMode !== undefined) await s.setPlanMode(opts.planMode === true)
      if (opts.model !== undefined) await s.setModel(opts.model)
      if (opts.effort !== undefined) await s.setEffort(opts.effort)
      return {
        hotSwitched: true,
        planMode: s.isPlanMode(),
        modeId: s.currentModeId(),
      }
    },
    async syncTitle(engineRef: string, title: string): Promise<boolean> {
      if (options.remote) return false
      return writeClaudeCustomTitle(claudeRoot, engineRef, title)
    },
    suggestTitle(snapshot: string): Promise<string | undefined> {
      if (options.remote) return Promise.resolve(undefined)
      return new Promise((resolve) => {
        const bin = findExecutable(spec.command)
        if (bin === undefined) { resolve(undefined); return }
        const prompt = `Give this conversation a short title (2-6 words, same language as the conversation). Reply with only the title.\n\n${snapshot.slice(0, 4_000)}`
        let done = false
        const child = spawn(bin, [...(spec.args ?? []), '--print', prompt], { env: cleanEnv(process.env, spec.env ?? {}), stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
        let out = ''
        const finish = (value: string | undefined): void => { if (done) return; done = true; clearTimeout(timer); child.kill(); resolve(value) }
        const timer = setTimeout(() => finish(undefined), 25_000)
        timer.unref?.()
        child.stdout?.setEncoding('utf8')
        child.stdout?.on('data', (chunk: string) => { out = (out + chunk).slice(-4_000) })
        child.on('error', () => finish(undefined))
        child.on('exit', (code) => finish(code === 0 ? out : undefined))
      })
    },
    async forkOffline(engineRef: string, boundary: 'last_turn_end' | 'now', opts?: ForkOptions & { claudeRoot?: string | undefined }): Promise<{ forkRef: string }> {
      return forkClaudeSessionTranscript({
        spec,
        claudeRoot: opts?.claudeRoot ?? claudeRoot,
        remote: options.remote,
        isDead: () => false,
        isRunning: () => false,
        currentEngineRef: () => engineRef,
        whenEngineRef: () => Promise.resolve(engineRef),
        waitIdle: () => Promise.resolve(),
        boundary,
        opts,
      })
    },
    async open(opts: OpenOptions): Promise<AdapterSession> {
      // Prune previously closed sessions so `sessions` Map never grows unboundedly over long server uptime.
      for (const [sid, existing] of sessions) {
        if (sid !== opts.sessionId && existing.state() === 'closed') sessions.delete(sid)
      }
      let s = sessions.get(opts.sessionId)
      if (s === undefined || s.state() === 'closed') {
        const useSdkForOpen = opts.botRuntime ? Boolean(options.queryImpl) : useSdk
        s = useSdkForOpen
          ? new ClaudeSdkSession(opts.sessionId, {
              spec,
              idleReclaimMs: idleMs,
              claudeRoot: opts.botRuntime ? opts.botRuntime.configDir : claudeRoot,
              ...(options.ownership ? { ownership: options.ownership } : {}),
              ...(options.queryImpl ? { queryImpl: options.queryImpl } : {}),
              onToolsUpdated: onSessionToolsUpdated,
            })
          : new ClaudeSession(opts.sessionId, spec, idleMs, options.ownership, options.remote, opts.botRuntime ? opts.botRuntime.configDir : claudeRoot, onSessionToolsUpdated)
        const created = s
        const origClose = created.close.bind(created)
        created.close = async () => {
          try { await origClose() } finally {
            if (sessions.get(opts.sessionId) === created) sessions.delete(opts.sessionId)
          }
        }
        sessions.set(opts.sessionId, created)
        await created.start(opts)
      }
      return s
    },
    async dispose(): Promise<void> {
      await Promise.all([...sessions.values()].map((s) => s.close()))
      sessions.clear()
    },
  }
}
