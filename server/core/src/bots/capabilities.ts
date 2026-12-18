/**
 * Server-side Bot Capability Parity Evaluator (Outcome 4). Own work.
 *
 * Evaluates whether a target `(executionMode, executorKind, declaredCapabilities)` can truthfully deliver
 * all required capabilities for a Bot's role across:
 *   1) session_inspect (看会话)
 *   2) memory_read_write (记忆读写 — works diskless via server Bot Memory/Docs API or via local Vault mirror)
 *   3) task_dispatch (派活)
 *   4) inbox_cards (发卡)
 *   5) wake_delivery (唤醒)
 *   6) pre_turn_injection (每轮上下文增量注入)
 *   7) tool_surface_enforcement (按角色工具面下发与强校验)
 *   8) no_reply_suppression ([NO_REPLY] 静默约定)
 *
 * Rules:
 * - Never pretends a broken executor works: missing mandatory capabilities produce `status: 'rejected'`
 *   (`E_CAPABILITY_UNSUPPORTED`), with explicit `rejectedReasons`.
 * - Non-fatal gaps produce `status: 'degraded'` with explicit `degradedReasons`.
 * - Prompt-compensated conventions (e.g. `prompt_envelope` pre-turn context or `[NO_REPLY]` prompt rule)
 *   are explicitly listed in `promptCompensatedBehaviors` so injection receipts & drift detection audit them.
 */
import {
  BATCH3_ENABLED_CLI_EXECUTORS,
  BOT_MEMORY_ALL_TOOLS,
  BOT_MEMORY_READ_TOOLS,
  ENABLED_ACP_BOT_EXECUTORS,
  EXTERNAL_BOT_LIFECYCLE_TOOLS,
  isEnabledAcpBotExecutor,
  isExternalBotRoleAllowed,
  type AgentDecl,
  type BotExecutionMode,
  type BotExecutorEngine,
  type BotExecutorKind,
  type BotKind,
  type BotVaultWriteScope,
  type CapabilityParityItem,
  type CapabilityParityReport,
  type ExecutorCapabilityDeclaration,
  type ExecutorNativeCapabilities,
} from '@anywhereai/protocol'

const ENABLED_CLI_ENGINE_SET = new Set<string>(BATCH3_ENABLED_CLI_EXECUTORS)

/** Extract canonical lowercase ACP dialect id (e.g. `antigravity`, `cursor`, `gemini`, `codex-acp`) from an AgentDecl / agentId. */
export function resolveAcpDialectId(agentDecl?: AgentDecl | undefined, targetAgentId?: string | null | undefined): string {
  const caps = (agentDecl?.capabilities ?? {}) as Record<string, unknown>
  if (typeof caps['dialect'] === 'string' && caps['dialect'].trim()) {
    return caps['dialect'].trim().toLowerCase()
  }
  const runtime = typeof agentDecl?.engine?.runtime === 'string' ? agentDecl.engine.runtime.trim().toLowerCase() : ''
  if (runtime.startsWith('acp:')) {
    return runtime.slice('acp:'.length).trim()
  }
  const rawId = (agentDecl?.id ?? targetAgentId ?? '').trim().toLowerCase()
  return rawId.replace(/^acp[-_:]/, '')
}

/**
 * Determine the canonical executor engine (`dsh` | `claude` | `codex` | `antigravity` | `external` | `other`)
 * from `executorKind`, `AgentDecl`, and `targetAgentId`. Never confuses ACP dialects (`claude-acp`,
 * `codex-acp`, `cursor`, etc.) with native `claude` / `codex` CLI executors.
 */
export function resolveExecutorEngine(input: {
  executorKind: BotExecutorKind
  agentDecl?: AgentDecl | undefined
  targetAgentId?: string | null | undefined
}): BotExecutorEngine {
  const { executorKind, agentDecl, targetAgentId } = input
  if (executorKind === 'dsh-builtin') return 'dsh'
  if (executorKind === 'external-mcp') return 'external'
  const transport = (agentDecl?.capabilities as Record<string, unknown> | undefined)?.['transport']
  const runtime = typeof agentDecl?.engine?.runtime === 'string' ? agentDecl.engine.runtime.trim().toLowerCase() : ''
  const isAcp = executorKind === 'acp' || transport === 'acp' || runtime.startsWith('acp:')
  const idLower = (agentDecl?.id ?? targetAgentId ?? '').trim().toLowerCase()
  if (isAcp) {
    const dialect = resolveAcpDialectId(agentDecl, targetAgentId)
    if (isEnabledAcpBotExecutor(dialect)) return dialect
    return 'other'
  }
  if (runtime === 'claude' || runtime.startsWith('claude-') || runtime === 'claude-code') return 'claude'
  if (runtime === 'codex' || runtime.startsWith('codex-')) return 'codex'
  if (idLower === 'claude' || idLower === 'claude-code' || (idLower.startsWith('claude-') && !idLower.includes('acp'))) return 'claude'
  if (idLower === 'codex' || (idLower.startsWith('codex-') && !idLower.includes('acp'))) return 'codex'
  return 'other'
}

export interface ResolvedNativeCapabilities {
  nativeFs: boolean
  nativeExec: boolean
  nativeWeb: boolean
  nativeBrowser: boolean
  nativeSchedule: boolean
  nativeReminder: boolean
  nativeMonitor: boolean
  probedNativeTools?: string[] | undefined
}

export const NATIVE_CAPABILITY_FLAG_KEYS = [
  'nativeFs',
  'nativeExec',
  'nativeWeb',
  'nativeBrowser',
  'nativeSchedule',
  'nativeReminder',
  'nativeMonitor',
] as const
export type NativeCapabilityFlagKey = (typeof NATIVE_CAPABILITY_FLAG_KEYS)[number]

export interface ResolveNativeCapabilitiesInput {
  executorKind: BotExecutorKind
  executorEngine?: BotExecutorEngine | undefined
  agentDecl?: AgentDecl | undefined
  targetAgentId?: string | null | undefined
  /** Auto-persisted `bots.declared_capabilities` snapshot (baseline `false` flags do NOT shadow live probing). */
  persistedDeclared?: Partial<ExecutorCapabilityDeclaration> | undefined
  /** Explicit caller/operator capability declaration or override. */
  declared?: Partial<ExecutorCapabilityDeclaration> | undefined
  probedNativeTools?: readonly string[] | undefined
  botKind?: BotKind | undefined
}

/**
 * Platform-unique control-plane MCP tools that are ALWAYS retained regardless of executor native tools:
 * session dispatch/inspect, tickets/inbox cards, projects, Vault memory, devices, sources, and
 * Hub-persisted scheduling/monitoring/reminders (`schedule`, `watcher`, `reminder` — backed by DB &
 * `ProactiveScheduler`, surviving cancel/idle-reclaim/restart/executor-switch, never replaceable by
 * ephemeral in-process session timers such as Antigravity `schedule` or CLI `cron`).
 */
export const PLATFORM_CONTROL_PLANE_TOOLS: ReadonlySet<string> = new Set([
  'chief_board',
  'project_board',
  'agent_list',
  'session_list',
  'session_outline',
  'session_read',
  'session_grep',
  'agent_ask',
  'agent_send',
  'agent_stop',
  'task_cancel',
  'session_archive',
  'project_dispatch',
  'review_request',
  'inbox_request',
  'todo_add',
  'proposal_create',
  'device_list',
  'device_call',
  'project_status_update',
  'project_escalate',
  'notify_anywhere',
  'report_deliver',
  'sources_list',
  'source_query',
  'custom_source',
  'candidates_pending',
  'candidate_resolve',
  'source_windows_list',
  'source_window_get',
  'candidate_write',
  'window_skip',
  'pack',
  'schedule',
  'watcher',
  'reminder',
  ...BOT_MEMORY_ALL_TOOLS,
  ...EXTERNAL_BOT_LIFECYCLE_TOOLS,
])

/**
 * Overlapping platform MCP tools that may be adaptively omitted when an executor natively provides
 * a fully equivalent durable capability.
 * NOTE: `schedule`, `watcher`, and `reminder` are intentionally NOT in this map — executor-native
 * timers/crons (e.g. Antigravity `schedule`) live only inside one ephemeral session process and are
 * wiped on cancel, idle reclaim, restart, or executor switch, so Hub-persisted platform MCP tools
 * must always remain available.
 */
export const ADAPTIVE_OVERLAP_TOOL_CAPABILITY_MAP: Readonly<Record<string, keyof Omit<ResolvedNativeCapabilities, 'probedNativeTools'>>> = {}

const NATIVE_FS_TOOL_NAMES = new Set([
  'read', 'write', 'edit', 'multi_edit', 'multiedit', 'read_file', 'write_file', 'edit_file',
  'view_file', 'replace_file_content', 'multi_replace_file_content', 'apply_patch', 'patch',
  'glob', 'grep', 'grep_search', 'find_by_name', 'list_dir', 'ls', 'list', 'find', 'search',
  'notebook_edit', 'notebookedit', 'read_image', 'file_read', 'file_write', 'file_edit', 'fs_read', 'fs_write',
])
const NATIVE_EXEC_TOOL_NAMES = new Set([
  'bash', 'pwsh', 'powershell', 'shell', 'exec', 'exec_command', 'run_command', 'run_shell_command',
  'terminal', 'command_execution', 'commandexecution', 'local_shell', 'job_output', 'job_list', 'job_kill',
])
const NATIVE_WEB_TOOL_NAMES = new Set([
  'web_search', 'websearch', 'web_fetch', 'webfetch', 'search_web', 'read_url_content',
  'fetch_url', 'internet_search', 'google_web_search',
])
const NATIVE_BROWSER_TOOL_NAMES = new Set([
  'browser_task', 'browser_script', 'browser_refs', 'browser_subagent', 'browser_use',
  'browser_navigate', 'browser_open', 'open_browser_url', 'playwright',
])
const NATIVE_SCHEDULE_TOOL_NAMES = new Set([
  'schedule', 'cron', 'cron_create', 'schedule_task', 'schedule_create', 'schedule_job',
  'create_schedule', 'recurring_task', 'timer_schedule',
])
const NATIVE_REMINDER_TOOL_NAMES = new Set([
  'reminder', 'reminders', 'create_reminder', 'set_reminder', 'schedule_reminder',
])
const NATIVE_MONITOR_TOOL_NAMES = new Set([
  'watcher', 'monitor', 'create_watcher', 'create_monitor', 'monitor_watch', 'native_monitor',
])
const MCP_DISPATCHER_TOOL_NAMES = new Set([
  'call_mcp_tool', 'list_resources', 'read_resource', 'list_mcp_resources', 'read_mcp_resource',
  'listmcpresources', 'readmcpresource',
])

function isMcpToolName(name: string): boolean {
  const clean = name.trim()
  if (!clean) return true
  const lower = clean.toLowerCase()
  if (lower.startsWith('mcp__') || lower.startsWith('mcp_')) return true
  return MCP_DISPATCHER_TOOL_NAMES.has(lower)
}

/** Sanitize a list of runtime-reported tools to unique non-MCP native tool names. */
export function sanitizeProbedNativeTools(tools?: readonly string[] | null | undefined): string[] {
  if (!Array.isArray(tools) || tools.length === 0) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of tools) {
    if (typeof raw !== 'string') continue
    const clean = raw.trim()
    if (!clean || isMcpToolName(clean) || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
    if (out.length >= 256) break
  }
  return out
}

/** Infer native capability booleans from a dynamically probed list of native executor tool names. */
export function inferNativeCapabilitiesFromTools(tools?: readonly string[] | null | undefined): Partial<ExecutorNativeCapabilities> {
  const probed = sanitizeProbedNativeTools(tools)
  if (probed.length === 0) return {}
  const out: Partial<ExecutorNativeCapabilities> = { probedNativeTools: probed }
  for (const raw of probed) {
    const lower = raw.toLowerCase()
    if (NATIVE_FS_TOOL_NAMES.has(lower)) out.nativeFs = true
    if (NATIVE_EXEC_TOOL_NAMES.has(lower)) out.nativeExec = true
    if (NATIVE_WEB_TOOL_NAMES.has(lower)) out.nativeWeb = true
    if (NATIVE_BROWSER_TOOL_NAMES.has(lower) || lower.startsWith('browser_') || lower.startsWith('playwright_')) out.nativeBrowser = true
    if (NATIVE_SCHEDULE_TOOL_NAMES.has(lower)) out.nativeSchedule = true
    if (NATIVE_REMINDER_TOOL_NAMES.has(lower)) out.nativeReminder = true
    if (NATIVE_MONITOR_TOOL_NAMES.has(lower)) out.nativeMonitor = true
  }
  return out
}

/**
 * Audited baseline native capabilities for each supported Bot executor:
 * - `dsh-builtin`: native fs/exec/web (Chief/Project/Custom); native browser strictly for Chief & Project Bot (`host.mjs` does not enable browser plugin for Custom/Monitor/Reporter); NO native schedule/reminder/monitor (uses platform MCP).
 * - `claude` CLI: native fs (`Read`/`Write`/`Edit`/`Glob`/`Grep`), exec (`Bash`), web (`WebSearch`/`WebFetch`); NO native browser/schedule/reminder/monitor.
 * - `codex` CLI: native fs (`apply_patch`), exec (`shell`), web (`web_search`); NO native browser/schedule/reminder/monitor.
 * - `antigravity` (ACP `agy`): native fs (`read_file`/`write_file`/`edit_file`), exec (`run_command`), web (`search_web`); NO native browser in headless ACP and NO durable cross-restart schedule/monitor/reminder (in-session `schedule` is ephemeral, so Hub-persisted MCP tools are always retained).
 * - Other ACP dialects: conservative fs/exec baseline unless advertised/probed.
 * - `external-mcp` / `custom`: conservative false baseline unless explicitly declared or probed.
 */
function baselineNativeCapabilities(
  executorKind: BotExecutorKind,
  executorEngine: BotExecutorEngine,
  botKind?: BotKind | undefined,
): ResolvedNativeCapabilities {
  if (executorKind === 'dsh-builtin') {
    const isRestrictedWorker = botKind === 'monitor' || botKind === 'reporter'
    return {
      nativeFs: true,
      nativeExec: !isRestrictedWorker,
      nativeWeb: !isRestrictedWorker,
      nativeBrowser: botKind === 'chief' || botKind === 'project',
      nativeSchedule: false,
      nativeReminder: false,
      nativeMonitor: false,
    }
  }
  if (executorKind === 'local-cli') {
    if (executorEngine === 'claude' || executorEngine === 'codex') {
      return {
        nativeFs: true,
        nativeExec: true,
        nativeWeb: true,
        nativeBrowser: false,
        nativeSchedule: false,
        nativeReminder: false,
        nativeMonitor: false,
      }
    }
    return {
      nativeFs: true,
      nativeExec: true,
      nativeWeb: false,
      nativeBrowser: false,
      nativeSchedule: false,
      nativeReminder: false,
      nativeMonitor: false,
    }
  }
  if (executorKind === 'acp') {
    if (executorEngine === 'antigravity') {
      return {
        nativeFs: true,
        nativeExec: true,
        nativeWeb: true,
        nativeBrowser: false,
        nativeSchedule: false,
        nativeReminder: false,
        nativeMonitor: false,
      }
    }
    return {
      nativeFs: true,
      nativeExec: true,
      nativeWeb: false,
      nativeBrowser: false,
      nativeSchedule: false,
      nativeReminder: false,
      nativeMonitor: false,
    }
  }
  // `external-mcp` and `custom`: never assume native capabilities unless explicitly declared or probed.
  return {
    nativeFs: false,
    nativeExec: false,
    nativeWeb: false,
    nativeBrowser: false,
    nativeSchedule: false,
    nativeReminder: false,
    nativeMonitor: false,
  }
}

function isPersistedBaselineSnapshot(
  decl?: Partial<ExecutorCapabilityDeclaration> | null | undefined,
): boolean {
  if (!decl) return false
  if (decl.nativeBaselineSnapshot === true) return true
  // Legacy pre-Wave-3 DB snapshots persisted full ExecutorCapabilityDeclaration (`mcpClient` + `preTurnHook`)
  // without `explicitNativeOverrides`; treat their auto-computed baseline `false` flags as non-blocking defaults.
  return typeof decl.mcpClient === 'boolean' && typeof decl.preTurnHook === 'string' && decl.explicitNativeOverrides === undefined
}

/**
 * Extract only genuine explicit operator/caller overrides for `native*` flags,
 * ignoring auto-computed baseline booleans stored in persisted DB snapshots.
 */
export function extractExplicitNativeOverrides(
  decl?: Partial<ExecutorCapabilityDeclaration> | null | undefined,
): Partial<Record<NativeCapabilityFlagKey, boolean>> {
  if (!decl) return {}
  const out: Partial<Record<NativeCapabilityFlagKey, boolean>> = {}
  const nested = decl.explicitNativeOverrides
  if (nested && typeof nested === 'object') {
    for (const key of NATIVE_CAPABILITY_FLAG_KEYS) {
      if (typeof nested[key] === 'boolean') out[key] = nested[key]
    }
  }
  if (!isPersistedBaselineSnapshot(decl)) {
    for (const key of NATIVE_CAPABILITY_FLAG_KEYS) {
      if (typeof decl[key] === 'boolean') out[key] = decl[key]
    }
  }
  return out
}

/**
 * Resolve truthful native tool capabilities for a Bot executor by layering:
 *   1) audited baseline per `(executorKind, executorEngine, botKind)`,
 *   2) `agentDecl.capabilities` native flags advertised live by DeviceNode adapters,
 *   3) dynamic capability inference from `probedNativeTools` (upgrading to `true` when observed),
 *   4) genuine explicit overrides (`explicitNativeOverrides` or direct non-snapshot `declared` overrides — highest precedence).
 * Auto-persisted baseline `false` flags in `bots.declared_capabilities` NEVER shadow live probing or `agentDecl`.
 */
export function resolveNativeCapabilities(input: ResolveNativeCapabilitiesInput): ResolvedNativeCapabilities {
  const resolvedEngine = resolveExecutorEngine({
    executorKind: input.executorKind,
    agentDecl: input.agentDecl,
    targetAgentId: input.targetAgentId,
  })
  const explicitDeclaredEngine = !isPersistedBaselineSnapshot(input.declared)
    ? input.declared?.executorEngine
    : undefined
  const fallbackSnapshotEngine = input.declared?.executorEngine ?? input.persistedDeclared?.executorEngine
  const executorEngine = input.executorEngine
    ?? explicitDeclaredEngine
    ?? (resolvedEngine !== 'other' ? resolvedEngine : (fallbackSnapshotEngine ?? resolvedEngine))
  const base = baselineNativeCapabilities(input.executorKind, executorEngine, input.botKind)
  const declCaps = (input.agentDecl?.capabilities ?? {}) as Record<string, unknown>
  const agentProbed = Array.isArray(declCaps['probedNativeTools'])
    ? (declCaps['probedNativeTools'] as unknown[]).filter((x): x is string => typeof x === 'string')
    : []
  const combinedProbed = sanitizeProbedNativeTools([
    ...agentProbed,
    ...(input.persistedDeclared?.probedNativeTools ?? []),
    ...(input.declared?.probedNativeTools ?? []),
    ...(input.probedNativeTools ?? []),
  ])
  const inferred = inferNativeCapabilitiesFromTools(combinedProbed)
  const explicitOverrides: Partial<Record<NativeCapabilityFlagKey, boolean>> = {
    ...extractExplicitNativeOverrides(input.persistedDeclared),
    ...extractExplicitNativeOverrides(input.declared),
  }
  const allowLegacyPersistedTrue = input.executorKind === 'external-mcp' || input.executorKind === 'custom'

  const pickBool = (key: NativeCapabilityFlagKey): boolean => {
    const explicit = explicitOverrides[key]
    if (typeof explicit === 'boolean') return explicit
    if (inferred[key] === true) return true
    const fromAgent = declCaps[key]
    if (typeof fromAgent === 'boolean') return fromAgent
    if (allowLegacyPersistedTrue) {
      if (input.persistedDeclared?.[key] === true) return true
      if (isPersistedBaselineSnapshot(input.declared) && input.declared?.[key] === true) return true
    }
    return base[key]
  }

  return {
    nativeFs: pickBool('nativeFs'),
    nativeExec: pickBool('nativeExec'),
    nativeWeb: pickBool('nativeWeb'),
    nativeBrowser: pickBool('nativeBrowser'),
    nativeSchedule: pickBool('nativeSchedule'),
    nativeReminder: pickBool('nativeReminder'),
    nativeMonitor: pickBool('nativeMonitor'),
    ...(combinedProbed.length > 0 ? { probedNativeTools: combinedProbed } : {}),
  }
}

/** Extract the native-capability subset from an `ExecutorCapabilityDeclaration`. */
export function extractNativeCapabilities(
  declared?: Partial<ResolvedNativeCapabilities> | Partial<ExecutorCapabilityDeclaration> | null | undefined,
): ExecutorNativeCapabilities {
  if (!declared) return {}
  return {
    ...(typeof declared.nativeFs === 'boolean' ? { nativeFs: declared.nativeFs } : {}),
    ...(typeof declared.nativeExec === 'boolean' ? { nativeExec: declared.nativeExec } : {}),
    ...(typeof declared.nativeWeb === 'boolean' ? { nativeWeb: declared.nativeWeb } : {}),
    ...(typeof declared.nativeBrowser === 'boolean' ? { nativeBrowser: declared.nativeBrowser } : {}),
    ...(typeof declared.nativeSchedule === 'boolean' ? { nativeSchedule: declared.nativeSchedule } : {}),
    ...(typeof declared.nativeReminder === 'boolean' ? { nativeReminder: declared.nativeReminder } : {}),
    ...(typeof declared.nativeMonitor === 'boolean' ? { nativeMonitor: declared.nativeMonitor } : {}),
    ...(Array.isArray(declared.probedNativeTools) && declared.probedNativeTools.length > 0
      ? { probedNativeTools: sanitizeProbedNativeTools(declared.probedNativeTools) }
      : {}),
  }
}

function normalizePlatformToolName(rawName: string): string {
  const clean = rawName.trim()
  if (clean.startsWith('mcp__anywhere__')) return clean.slice('mcp__anywhere__'.length)
  if (clean.startsWith('mcp_anywhere_')) return clean.slice('mcp_anywhere_'.length)
  if (clean.startsWith('mcp__anywhere-memory__')) return clean.slice('mcp__anywhere-memory__'.length)
  if (clean.startsWith('mcp_anywhere_memory_')) return clean.slice('mcp_anywhere_memory_'.length)
  return clean
}

/**
 * Return true iff `toolName` is an overlapping platform tool that should be adaptively omitted
 * because the executor natively provides that capability (`nativeSchedule`, `nativeMonitor`, `nativeReminder`).
 * Platform-unique control-plane tools (`PLATFORM_CONTROL_PLANE_TOOLS`) NEVER return true.
 */
export function isPlatformToolOmittedByNativeCapabilities(
  toolName: string,
  nativeCaps?: Partial<ResolvedNativeCapabilities> | null | undefined,
): boolean {
  if (!nativeCaps) return false
  const norm = normalizePlatformToolName(toolName)
  if (PLATFORM_CONTROL_PLANE_TOOLS.has(norm)) return false
  const capKey = ADAPTIVE_OVERLAP_TOOL_CAPABILITY_MAP[norm]
  if (!capKey) return false
  return nativeCaps[capKey] === true
}

/**
 * Adaptively filter platform MCP tools given an executor's resolved native capabilities.
 * - ALWAYS keeps platform control-plane tools (`agent_send`, `agent_ask`, `agent_stop`,
 *   `session_*`, `project_*`, `chief_board`, `todo_add`, `review_request`, `inbox_request`,
 *   `proposal_create`, `task_cancel`, `device_list`, `device_call`, `schedule`, `watcher`,
 *   `reminder`, `anywhere-memory`, etc.).
 * Accepts either tool-name strings (`string[]`) or descriptor objects (`Array<{ name: string }>`).
 */
export function filterAdaptivePlatformTools<T extends string | { readonly name: string }>(
  baseTools: readonly T[],
  nativeCaps?: Partial<ResolvedNativeCapabilities> | null | undefined,
): T[] {
  if (!nativeCaps) return [...baseTools]
  return baseTools.filter((item) => {
    const name = typeof item === 'string' ? item : item.name
    return !isPlatformToolOmittedByNativeCapabilities(name, nativeCaps)
  })
}

/** Return the canonical names of overlapping platform tools omitted by `filterAdaptivePlatformTools`. */
export function listOmittedAdaptivePlatformTools(
  baseTools: readonly (string | { readonly name: string })[],
  nativeCaps?: Partial<ResolvedNativeCapabilities> | null | undefined,
): string[] {
  if (!nativeCaps) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of baseTools) {
    const raw = typeof item === 'string' ? item : item.name
    if (!isPlatformToolOmittedByNativeCapabilities(raw, nativeCaps)) continue
    const norm = normalizePlatformToolName(raw)
    if (!seen.has(norm)) {
      seen.add(norm)
      out.push(norm)
    }
  }
  return out
}

export interface ResolveBotEffectiveToolsInput<T extends string | { readonly name: string }> extends ResolveNativeCapabilitiesInput {
  baseTools: readonly T[]
}

export interface BotEffectiveToolsResolution<T extends string | { readonly name: string }> {
  readonly nativeCapabilities: ResolvedNativeCapabilities
  readonly tools: T[]
  readonly omittedAdaptiveTools: string[]
}

/**
 * Single authoritative effective-tool resolver shared by `BotInjectionService`, `ToolRouter`, `BotRegistryService`,
 * and `Hub` so pre-turn tool surfaces, MCP `tools/list`, and runtime enforcement always agree 1:1.
 */
export function resolveBotEffectiveTools<T extends string | { readonly name: string }>(
  input: ResolveBotEffectiveToolsInput<T>,
): BotEffectiveToolsResolution<T> {
  const nativeCapabilities = resolveNativeCapabilities(input)
  const tools = filterAdaptivePlatformTools(input.baseTools, nativeCapabilities)
  const omittedAdaptiveTools = listOmittedAdaptivePlatformTools(input.baseTools, nativeCapabilities)
  return { nativeCapabilities, tools, omittedAdaptiveTools }
}

export interface InferCapabilitiesInput {
  executionMode: BotExecutionMode
  executorKind: BotExecutorKind
  botKind?: BotKind | undefined
  agentDecl?: AgentDecl | undefined
  targetAgentId?: string | null | undefined
  deviceCapabilities?: readonly string[] | undefined
  deviceTransport?: string | null | undefined
  hasLocalVaultMirror?: boolean | undefined
  probedNativeTools?: readonly string[] | undefined
  /** Auto-persisted DB `bots.declared_capabilities` snapshot (kept separate from explicit request overrides). */
  persistedCapabilities?: Partial<ExecutorCapabilityDeclaration> | undefined
  overrides?: Partial<ExecutorCapabilityDeclaration> | undefined
}

/**
 * Derive truthful executor capabilities from runtime declarations (`AgentDecl` + `NodeHello.meta.capabilities`),
 * overlaid with any explicit executor-declared capabilities. Never optimistically assumes `mcpClient: true`
 * for a bare local CLI/ACP agent that did not declare MCP support.
 */
export function resolveExecutorCapabilities(input: InferCapabilitiesInput): ExecutorCapabilityDeclaration {
  const { executionMode, executorKind, agentDecl, targetAgentId, deviceCapabilities, deviceTransport, hasLocalVaultMirror, persistedCapabilities } = input
  const explicitOverrides = input.overrides
  const caps = (agentDecl?.capabilities ?? {}) as Record<string, unknown>
  const devCaps = new Set(deviceCapabilities ?? [])
  const isSshRelay = explicitOverrides?.sshRelayTransport ?? (deviceTransport === 'ssh-relay')
  const resolvedEngine = resolveExecutorEngine({ executorKind, agentDecl, targetAgentId })
  const executorEngine = explicitOverrides?.executorEngine
    ?? (resolvedEngine !== 'other' ? resolvedEngine : (persistedCapabilities?.executorEngine ?? resolvedEngine))
  const agentAuthReady = agentDecl === undefined
    ? true
    : (agentDecl.state !== 'needs_login' && agentDecl.state !== 'unavailable')
  const offlineCapable = explicitOverrides?.offlineCapable
    ?? (executionMode === 'server' && (devCaps.has('server-bot-host') || executorKind === 'external-mcp' || executorKind === 'dsh-builtin'))

  let base: ExecutorCapabilityDeclaration
  switch (executorKind) {
    case 'dsh-builtin':
      base = {
        mcpClient: true,
        serverDocsApi: true,
        localVaultMirror: hasLocalVaultMirror ?? true,
        preTurnHook: 'native_hook',
        wakeTransport: 'unified_queue',
        noReplySuppression: 'native',
        interactiveAsk: 'native',
        offlineCapable: executionMode === 'server',
        executorEngine: 'dsh',
        memoryMcpClient: false,
        isolatedRuntime: true,
        authReady: agentAuthReady,
      }
      break
    case 'local-cli':
    case 'acp': {
      // Truthful probe: only claim MCP support when the agent actually declares `mcpServers` (or caller explicitly wired it).
      const hasMcp = Boolean(caps['mcpServers'])
      const queueSupported = (caps['queue'] as { supported?: boolean } | undefined)?.supported !== false
      const hasNativeAsk = Array.isArray(caps['ask']) && (caps['ask'] as unknown[]).length > 0
      const isEnabledCli = executorKind === 'local-cli' && ENABLED_CLI_ENGINE_SET.has(executorEngine)
      const isEnabledAcp = executorKind === 'acp' && isEnabledAcpBotExecutor(executorEngine)
      const isEnabledIsolated = isEnabledCli || isEnabledAcp
      base = {
        mcpClient: hasMcp,
        serverDocsApi: hasMcp || Boolean(caps['serverDocsApi']),
        localVaultMirror: hasLocalVaultMirror ?? false,
        preTurnHook: 'prompt_envelope',
        wakeTransport: queueSupported ? 'unified_queue' : 'none',
        noReplySuppression: 'hub_filter',
        interactiveAsk: hasMcp ? 'inbox_card' : (hasNativeAsk ? 'native' : 'none'),
        offlineCapable: executionMode === 'server' && devCaps.has('server-bot-host'),
        executorEngine,
        memoryMcpClient: isEnabledIsolated && hasMcp,
        isolatedRuntime: isEnabledIsolated && !isSshRelay,
        authReady: agentAuthReady,
        ...(isSshRelay ? { sshRelayTransport: true } : {}),
      }
      break
    }
    case 'external-mcp': {
      const extWebhookConfigured = explicitOverrides?.webhookConfigured ?? persistedCapabilities?.webhookConfigured
      const extCallbackReachable = explicitOverrides?.callbackReachable ?? persistedCapabilities?.callbackReachable
      const extCallbackVerified = explicitOverrides?.callbackVerified ?? persistedCapabilities?.callbackVerified
      const wakeTransport = explicitOverrides?.wakeTransport
        ?? persistedCapabilities?.wakeTransport
        ?? (extWebhookConfigured !== undefined ? 'routine_webhook' : 'wake_poll')
      const usesWebhook = wakeTransport === 'routine_webhook'
      base = {
        mcpClient: true,
        serverDocsApi: true,
        localVaultMirror: false,
        preTurnHook: 'prompt_envelope',
        wakeTransport,
        webhookConfigured: extWebhookConfigured,
        callbackReachable: extCallbackReachable ?? true,
        callbackVerified: extCallbackVerified,
        noReplySuppression: usesWebhook ? 'hub_filter' : 'prompt_only',
        interactiveAsk: 'inbox_card',
        offlineCapable: executionMode === 'server' && (usesWebhook ? extWebhookConfigured !== false : true),
        executorEngine: 'external',
        memoryMcpClient: true,
        isolatedRuntime: true,
        authReady: true,
      }
      break
    }
    case 'custom':
    default:
      base = {
        mcpClient: Boolean(caps['mcpServers']),
        serverDocsApi: Boolean(caps['serverDocsApi']),
        localVaultMirror: hasLocalVaultMirror ?? false,
        preTurnHook: 'none',
        wakeTransport: 'none',
        noReplySuppression: 'none',
        interactiveAsk: 'none',
        offlineCapable: false,
        executorEngine: 'other',
        memoryMcpClient: false,
        isolatedRuntime: false,
        authReady: agentAuthReady,
      }
      break
  }

  const nativeCaps = resolveNativeCapabilities({
    executorKind,
    executorEngine,
    agentDecl,
    targetAgentId,
    persistedDeclared: persistedCapabilities,
    declared: explicitOverrides,
    probedNativeTools: input.probedNativeTools,
    botKind: input.botKind,
  })
  const explicitNativeOverrides: Partial<Record<NativeCapabilityFlagKey, boolean>> = {
    ...extractExplicitNativeOverrides(persistedCapabilities),
    ...extractExplicitNativeOverrides(explicitOverrides),
  }
  const verifiedTools = explicitOverrides?.verifiedTools ?? persistedCapabilities?.verifiedTools
  const verifiedMemoryTools = explicitOverrides?.verifiedMemoryTools ?? persistedCapabilities?.verifiedMemoryTools
  const webhookConfigured = explicitOverrides?.webhookConfigured ?? base.webhookConfigured
  const callbackReachable = explicitOverrides?.callbackReachable ?? base.callbackReachable
  const callbackVerified = explicitOverrides?.callbackVerified ?? base.callbackVerified

  return {
    mcpClient: explicitOverrides?.mcpClient ?? base.mcpClient,
    serverDocsApi: explicitOverrides?.serverDocsApi ?? base.serverDocsApi,
    localVaultMirror: explicitOverrides?.localVaultMirror ?? base.localVaultMirror,
    preTurnHook: explicitOverrides?.preTurnHook ?? base.preTurnHook,
    wakeTransport: explicitOverrides?.wakeTransport ?? base.wakeTransport,
    ...(webhookConfigured !== undefined ? { webhookConfigured } : {}),
    ...(callbackReachable !== undefined ? { callbackReachable } : {}),
    ...(callbackVerified !== undefined ? { callbackVerified } : {}),
    noReplySuppression: explicitOverrides?.noReplySuppression ?? base.noReplySuppression,
    interactiveAsk: explicitOverrides?.interactiveAsk ?? base.interactiveAsk,
    offlineCapable: explicitOverrides?.offlineCapable ?? offlineCapable,
    executorEngine,
    memoryMcpClient: explicitOverrides?.memoryMcpClient ?? base.memoryMcpClient,
    isolatedRuntime: explicitOverrides?.isolatedRuntime ?? base.isolatedRuntime,
    authReady: explicitOverrides?.authReady ?? base.authReady,
    ...(isSshRelay ? { sshRelayTransport: true } : {}),
    ...(verifiedTools ? { verifiedTools: [...verifiedTools] } : {}),
    ...(verifiedMemoryTools ? { verifiedMemoryTools: [...verifiedMemoryTools] } : {}),
    nativeFs: nativeCaps.nativeFs,
    nativeExec: nativeCaps.nativeExec,
    nativeWeb: nativeCaps.nativeWeb,
    nativeBrowser: nativeCaps.nativeBrowser,
    nativeSchedule: nativeCaps.nativeSchedule,
    nativeReminder: nativeCaps.nativeReminder,
    nativeMonitor: nativeCaps.nativeMonitor,
    ...(nativeCaps.probedNativeTools && nativeCaps.probedNativeTools.length > 0
      ? { probedNativeTools: [...nativeCaps.probedNativeTools] }
      : {}),
    ...(Object.keys(explicitNativeOverrides).length > 0 ? { explicitNativeOverrides } : {}),
    nativeBaselineSnapshot: true,
  }
}

export interface EvaluateParityInput {
  botKind: BotKind
  executionMode: BotExecutionMode
  executorKind: BotExecutorKind
  declared: ExecutorCapabilityDeclaration
  dialectId?: string | undefined
  allowedTools?: readonly string[] | undefined
  vaultWriteScope?: BotVaultWriteScope | undefined
  now?: number | undefined
}

const isInteractiveBotKind = (k: BotKind): boolean =>
  k === 'chief' || k === 'project' || k === 'custom' || k === 'external'

const requiresTaskDispatch = (k: BotKind): boolean =>
  k === 'chief' || k === 'project' || k === 'custom' || k === 'external'

const requiresInboxCards = (k: BotKind): boolean =>
  k === 'chief' || k === 'project' || k === 'custom' || k === 'external'

/**
 * Evaluate server-vs-local capability parity for one Bot + Executor binding.
 * Guarantees no silent "looks available, actually broken" state.
 */
export function evaluateCapabilityParity(input: EvaluateParityInput): CapabilityParityReport {
  const { botKind, executionMode, executorKind, declared } = input
  const executorEngine: BotExecutorEngine = declared.executorEngine
    ?? (executorKind === 'dsh-builtin' ? 'dsh' : executorKind === 'external-mcp' ? 'external' : 'other')
  const items: CapabilityParityItem[] = []
  const rejectedReasons: string[] = []
  const degradedReasons: string[] = []
  const promptCompensatedBehaviors: string[] = []

  // Strict per-executor allowlist & External Bot role gates (no silent unlocks, no silent degradation):
  // - Built-in `dsh-builtin`, verified CLI (`claude`, `codex`), verified ACP dialects (`antigravity`), and role-gated `external-mcp`.
  // - All unverified or isolation-failing ACP dialects (`cursor`, `gemini`, `opencode`, `*-acp`, etc.) are HARD REJECTED with exact reasons.
  if (executorKind === 'acp') {
    if (botKind === 'chief' || botKind === 'project') {
      promptCompensatedBehaviors.push('native_readonly_delegation')
    }
    if (!isEnabledAcpBotExecutor(executorEngine)) {
      const rawDialect = (input.dialectId ?? '').trim().toLowerCase()
      if (rawDialect === 'cursor' || rawDialect === 'cursor-agent') {
        rejectedReasons.push(
          'executor_not_enabled: Cursor Agent (ACP) 暂不解锁——实测即使开启 --sandbox enabled 仍会在无权限回调下静默读取工作区外宿主机文件，且缺少独立数据目录与个人配置隔离参数（未通过宿主机与配置隔离门禁）',
        )
      } else {
        const dialectLabel = rawDialect || executorEngine
        rejectedReasons.push(
          `executor_not_enabled: ACP 方言「${dialectLabel}」尚未通过能力对等、宿主机隔离与认证矩阵实测核验，暂不解锁（当前已解锁 ACP 执行器：${ENABLED_ACP_BOT_EXECUTORS.join(', ')}）`,
        )
      }
    }
  } else if (executorKind === 'local-cli' && !ENABLED_CLI_ENGINE_SET.has(executorEngine)) {
    rejectedReasons.push(`executor_not_enabled: only claude and codex CLI executors are enabled (got "${executorEngine}")`)
  } else if (executorKind === 'external-mcp') {
    if (!isExternalBotRoleAllowed(botKind)) {
      const roleLabel = botKind === 'monitor' ? '监控' : '日报'
      rejectedReasons.push(
        `external_role_locked: 外部 Bot 首批仅开放自建 Bot、总管、项目管家三类角色；「${roleLabel}」类暂未开放，须待多并发无状态隔离与终态工具执行率实测达标后解锁`,
      )
    }
    if (executionMode !== 'server') {
      rejectedReasons.push(
        'external_execution_mode_invalid: 外部 Bot 仅作为被唤醒的外部执行者，不承担托管平台，必须运行于平台服务端协调模式（server）',
      )
    }
    if (declared.callbackReachable === false) {
      rejectedReasons.push(
        'callback_unreachable: 外部 Bot 当执行者或主管时必须通过平台服务端或可达中继回连远程 MCP',
      )
    }
  }
  if (declared.authReady === false) {
    rejectedReasons.push(
      executorKind === 'external-mcp'
        ? 'executor_not_authenticated: 外部 Bot 独立回调凭据未签发或已吊销，请先签发/轮换独立凭据'
        : 'executor_not_authenticated: executor reports needs_login or unavailable; configure isolated credentials or sign in first',
    )
  }
  if ((executorKind === 'local-cli' || executorKind === 'acp') && declared.sshRelayTransport === true) {
    rejectedReasons.push(
      'ssh_relay_unsupported: SSH 中继远程机器暂不支持作为隔离 Bot/总管执行器（本地隔离沙箱与远端主机路径不互通），请在该机器安装并配对原生 DeviceNode 后再选用',
    )
  }
  if ((executorKind === 'local-cli' || executorKind === 'acp' || executorKind === 'external-mcp') && declared.isolatedRuntime === false && declared.sshRelayTransport !== true) {
    rejectedReasons.push('isolation_required: Bot executor must run with isolated config, history, and credentials (zero personal config inheritance)')
  }

  const verifiedSet = declared.verifiedTools
    ? new Set(declared.verifiedTools.map((t) => t.replace(/^mcp__anywhere__/, '')))
    : undefined
  const verifiedMemorySet = declared.verifiedMemoryTools
    ? new Set(declared.verifiedMemoryTools.map((t) => t.replace(/^mcp__anywhere-memory__/, '')))
    : undefined

  const hasTool = (name: string): boolean => {
    if (!declared.mcpClient) return false
    if (!verifiedSet) return true
    return verifiedSet.has(name)
  }

  // 1. session_inspect (看会话)
  const canInspectSessions = hasTool('session_list') && hasTool('session_read')
  items.push({
    capability: 'session_inspect',
    level: canInspectSessions ? 'native' : 'unsupported',
    available: canInspectSessions,
    required: true,
    via: canInspectSessions ? 'mcp:/api/v1/mcp (session_list/outline/read/grep)' : 'none',
    ...(canInspectSessions ? {} : { reason: 'executor cannot invoke Hub MCP session inspection tools' }),
  })
  if (!canInspectSessions) {
    rejectedReasons.push('session_inspect: executor lacks Hub MCP client access to session_list/session_read')
  }

  // 2. memory_read_write (记忆读写 — works diskless via per-Bot Memory MCP / server API OR via local Vault mirror)
  const memoryReadOnly = botKind === 'monitor'
  const requiredMemTools = memoryReadOnly ? BOT_MEMORY_READ_TOOLS : BOT_MEMORY_ALL_TOOLS
  const missingMemTools = verifiedMemorySet
    ? requiredMemTools.filter((t) => !verifiedMemorySet.has(t))
    : []
  const hasMemoryTransport = Boolean(declared.memoryMcpClient || declared.serverDocsApi || declared.localVaultMirror)
  const canMemory = hasMemoryTransport && missingMemTools.length === 0
  const memoryVia = declared.memoryMcpClient
    ? 'mcp:/api/v1/bots/:id/mcp (memory_read/memory_write/doc_list/doc_read/doc_write)'
    : declared.serverDocsApi && declared.localVaultMirror
      ? 'server_api:/api/v1/bots/:id/memory + local_vault_mirror'
      : declared.serverDocsApi
        ? 'server_api:/api/v1/bots/:id/memory (diskless)'
        : declared.localVaultMirror
          ? 'local_vault_mirror'
          : 'none'
  items.push({
    capability: 'memory_read_write',
    level: !canMemory ? 'unsupported' : 'native',
    available: canMemory,
    required: true,
    via: memoryReadOnly && canMemory ? `${memoryVia} (read-only)` : memoryVia,
    ...(!hasMemoryTransport
      ? { reason: 'neither per-Bot Memory MCP, server Bot Memory/Docs API, nor local Vault mirror is available' }
      : missingMemTools.length > 0
        ? { reason: `missing required Bot Memory MCP tools: ${missingMemTools.join(', ')}` }
        : {}),
  })
  if (!canMemory) {
    rejectedReasons.push(
      missingMemTools.length > 0
        ? `memory_read_write: missing required memory MCP tools (${missingMemTools.join(', ')})`
        : 'memory_read_write: no Bot Memory MCP, server docs/memory API, or local Vault mirror configured',
    )
  }

  // 3. task_dispatch (派活与停止)
  const needDispatch = requiresTaskDispatch(botKind)
  const needStop = botKind === 'chief' || botKind === 'project'
  const canDispatch = needDispatch
    ? (hasTool('agent_send') && hasTool('proposal_create') && (!needStop || hasTool('agent_stop')))
    : true
  items.push({
    capability: 'task_dispatch',
    level: !needDispatch ? 'native' : canDispatch ? 'native' : 'unsupported',
    available: canDispatch,
    required: needDispatch,
    via: !needDispatch
      ? 'not_applicable_for_worker_role'
      : canDispatch
        ? (needStop ? 'mcp:/api/v1/mcp (agent_send/agent_stop/proposal_create/project_dispatch)' : 'mcp:/api/v1/mcp (agent_send/proposal_create)')
        : 'none',
    ...(needDispatch && !canDispatch
      ? { reason: needStop ? 'executor cannot invoke Hub MCP dispatch/stop tools (agent_send/agent_stop/proposal_create)' : 'executor cannot invoke Hub MCP dispatch tools (agent_send/proposal_create)' }
      : {}),
  })
  if (needDispatch && !canDispatch) {
    rejectedReasons.push(
      needStop
        ? 'task_dispatch: executor lacks Hub MCP access to agent_send/agent_stop/proposal_create'
        : 'task_dispatch: executor lacks Hub MCP access to agent_send/proposal_create',
    )
  }

  // 4. inbox_cards (发卡与提问)
  const needCards = requiresInboxCards(botKind)
  const askBlocked = executorKind === 'external-mcp' && declared.interactiveAsk === 'none'
  const canCards = needCards
    ? (hasTool('review_request') && hasTool('inbox_request') && !askBlocked)
    : true
  items.push({
    capability: 'inbox_cards',
    level: !needCards ? 'native' : canCards ? 'native' : 'unsupported',
    available: canCards,
    required: needCards,
    via: !needCards
      ? 'not_applicable_for_worker_role'
      : canCards
        ? (declared.interactiveAsk === 'native'
            ? 'mcp:/api/v1/mcp (review_request/inbox_request) + native ask_user'
            : 'mcp:/api/v1/mcp (review_request/inbox_request)')
        : 'none',
    ...(needCards && !canCards
      ? {
          reason: askBlocked
            ? 'external executor lacks inbox_request interactive questioning support'
            : 'executor cannot invoke Hub MCP card tools (review_request/inbox_request)',
        }
      : {}),
  })
  if (needCards && !canCards) {
    rejectedReasons.push(
      askBlocked
        ? 'inbox_cards: external executor lacks inbox_request interactive questioning support'
        : 'inbox_cards: executor lacks Hub MCP access to review_request/inbox_request',
    )
  }

  // 5. wake_delivery (被唤醒)
  const webhookMissing = declared.wakeTransport === 'routine_webhook' && declared.webhookConfigured === false
  const wakeOk = !webhookMissing && (
    declared.wakeTransport === 'unified_queue'
    || declared.wakeTransport === 'routine_webhook'
    || declared.wakeTransport === 'wake_poll'
  )
  const wakeLevel = declared.wakeTransport === 'unified_queue'
    ? 'native'
    : declared.wakeTransport === 'routine_webhook'
      ? (webhookMissing ? 'unsupported' : 'native')
      : declared.wakeTransport === 'wake_poll'
        ? 'degraded'
        : 'unsupported'
  items.push({
    capability: 'wake_delivery',
    level: wakeLevel,
    available: wakeOk,
    required: true,
    via: declared.wakeTransport === 'unified_queue'
      ? 'hub_wake_dispatcher -> session_queue'
      : declared.wakeTransport === 'routine_webhook'
        ? (webhookMissing ? 'none' : 'routine_webhook -> remote_mcp_callback')
        : declared.wakeTransport === 'wake_poll'
          ? 'polling:/api/v1/chief/wakes/next'
          : 'none',
    ...(declared.wakeTransport === 'routine_webhook' && !webhookMissing
      ? { reason: 'cold-wakeup via Routine Webhook POST + Remote MCP callback (bounded retries & deadlines)' }
      : {}),
    ...(wakeLevel === 'degraded' ? { reason: 'pull-based wake polling introduces polling latency instead of push SessionQueue delivery (cannot cold-wake sleeping external bots)' } : {}),
    ...(webhookMissing ? { reason: 'Routine Webhook trigger URL is not configured (sleeping external bot cannot be cold-woken)' } : {}),
    ...(!wakeOk && !webhookMissing ? { reason: 'executor cannot receive wakes (neither unified SessionQueue, Routine Webhook, nor wake polling)' } : {}),
  })
  if (!wakeOk) {
    rejectedReasons.push(
      webhookMissing
        ? 'wake_delivery: 未配置 Routine Webhook 唤醒地址，休眠外部 Bot 无法被冷唤醒'
        : 'wake_delivery: executor supports neither unified SessionQueue, Routine Webhook, nor /api/v1/chief/wakes/next',
    )
  } else if (wakeLevel === 'degraded') {
    degradedReasons.push('wake_delivery: pull-only wake polling (higher latency than unified SessionQueue; cannot cold-wake sleeping external bots)')
  }

  // 6. pre_turn_injection (每轮上下文增量注入)
  const needPreTurn = isInteractiveBotKind(botKind)
  const preTurnOk = declared.preTurnHook === 'native_hook' || declared.preTurnHook === 'prompt_envelope'
  const preTurnLevel = declared.preTurnHook === 'native_hook'
    ? 'native'
    : declared.preTurnHook === 'prompt_envelope'
      ? 'prompt_compensated'
      : 'unsupported'
  items.push({
    capability: 'pre_turn_injection',
    level: !needPreTurn && !preTurnOk ? 'degraded' : preTurnLevel,
    available: preTurnOk,
    required: needPreTurn,
    via: declared.preTurnHook === 'native_hook'
      ? 'native_pre_step_hook -> /api/v1/bots/:id/injection/prepare'
      : declared.preTurnHook === 'prompt_envelope'
        ? 'hub_prompt_envelope -> /api/v1/bots/:id/injection/prepare'
        : 'none',
    ...(preTurnLevel === 'prompt_compensated'
      ? {
          promptCompensated: true,
          reason: 'pre-turn context deltas injected via structured prompt envelope with server receipt verification',
        }
      : {}),
    ...(needPreTurn && !preTurnOk ? { reason: 'executor does not support pre-turn context injection hooks or envelopes' } : {}),
  })
  if (needPreTurn && !preTurnOk) {
    rejectedReasons.push('pre_turn_injection: executor supports neither native pre-step hook nor prompt envelope')
  } else if (preTurnLevel === 'prompt_compensated') {
    promptCompensatedBehaviors.push('pre_turn_context_envelope')
  }

  // 7. tool_surface_enforcement (工具面下发与角色白名单强校验)
  let missingVerified: string[] = []
  if (verifiedSet && input.allowedTools && input.allowedTools.length > 0) {
    missingVerified = input.allowedTools.filter((t) => !verifiedSet.has(t))
  }
  const strictCliSurface = (executorKind === 'local-cli' && ENABLED_CLI_ENGINE_SET.has(executorEngine))
    || (executorKind === 'acp' && isEnabledAcpBotExecutor(executorEngine))
    || (executorKind === 'external-mcp' && declared.wakeTransport === 'routine_webhook')
  const toolSurfaceOk = declared.mcpClient && missingVerified.length === 0
  items.push({
    capability: 'tool_surface_enforcement',
    level: !declared.mcpClient ? 'unsupported' : missingVerified.length > 0 ? (strictCliSurface ? 'unsupported' : 'degraded') : 'native',
    available: strictCliSurface ? toolSurfaceOk : declared.mcpClient,
    required: true,
    via: declared.mcpClient ? 'token_bound_mcp:/api/v1/mcp' : 'none',
    ...(!declared.mcpClient
      ? { reason: 'executor cannot connect to token-bound /api/v1/mcp' }
      : missingVerified.length > 0
        ? { reason: `executor omitted expected tools: ${missingVerified.slice(0, 6).join(', ')}` }
        : {}),
  })
  if (!declared.mcpClient) {
    rejectedReasons.push('tool_surface_enforcement: executor lacks token-bound /api/v1/mcp transport')
  } else if (missingVerified.length > 0) {
    if (strictCliSurface) {
      rejectedReasons.push(`tool_surface_enforcement: missing required verified tools (${missingVerified.slice(0, 6).join(', ')})`)
    } else {
      degradedReasons.push(`tool_surface_enforcement: missing verified tools (${missingVerified.slice(0, 6).join(', ')})`)
    }
  }

  // 8. no_reply_suppression ([NO_REPLY] 静默约定)
  const noReplyRequired = isInteractiveBotKind(botKind)
  const noReplyLevel = declared.noReplySuppression === 'native'
    ? 'native'
    : (declared.noReplySuppression === 'hub_filter' || declared.noReplySuppression === 'prompt_only')
      ? 'prompt_compensated'
      : 'degraded'
  items.push({
    capability: 'no_reply_suppression',
    level: noReplyLevel,
    available: declared.noReplySuppression !== 'none',
    required: false,
    via: declared.noReplySuppression === 'native'
      ? 'native_stream_buffer'
      : declared.noReplySuppression === 'hub_filter'
        ? 'prompt_convention + hub_silent_filter'
        : declared.noReplySuppression === 'prompt_only'
          ? 'prompt_convention_only'
          : 'none',
    ...(noReplyLevel === 'prompt_compensated'
      ? {
          promptCompensated: true,
          reason: '[NO_REPLY] convention enforced via injected contract & receipt-checked prompt rules',
        }
      : {}),
    ...(noReplyRequired && declared.noReplySuppression === 'none'
      ? { reason: 'executor lacks [NO_REPLY] silent-turn suppression' }
      : {}),
  })
  if (noReplyLevel === 'prompt_compensated') {
    promptCompensatedBehaviors.push('no_reply_convention_prompt')
  } else if (noReplyRequired && declared.noReplySuppression === 'none') {
    degradedReasons.push('no_reply_suppression: executor does not handle [NO_REPLY] silent completions')
  }

  // Interactive ask fallback visibility (when an interactive bot has no native ask_user and no inbox_card fallback)
  if (isInteractiveBotKind(botKind) && declared.interactiveAsk === 'none') {
    degradedReasons.push('interactive_ask: executor has neither native ask_user nor inbox_request fallback')
  }

  const requiredMet = rejectedReasons.length === 0
  const status: CapabilityParityReport['status'] = !requiredMet
    ? 'rejected'
    : degradedReasons.length > 0
      ? 'degraded'
      : 'full'

  const availabilityNote = executionMode === 'server'
    ? (executorKind === 'external-mcp' && declared.wakeTransport === 'routine_webhook' && declared.webhookConfigured !== false
        ? 'server_external_wakeup: platform stays resident and cold-wakes the external executor via Routine Webhook; executor connects back via Remote MCP with independent revocable credentials'
        : declared.offlineCapable
          ? 'server_always_on: continues receiving wakes, running work, sending receipts, and issuing cards while user computer is offline or closed'
          : 'server_mode_external: availability depends on external executor liveness')
    : 'local_mode: runs on bound user machine; pauses while that machine is offline, sleeping, or closed'

  return {
    status,
    botKind,
    executionMode,
    executorKind,
    executorEngine,
    requiredMet,
    offlineCapable: declared.offlineCapable,
    availabilityNote,
    items,
    rejectedReasons,
    degradedReasons,
    promptCompensatedBehaviors,
    evaluatedAt: input.now ?? Date.now(),
  }
}
