/**
 * Pure types and gating/diagnostic helpers for Bot Executor Selection, Capability Parity,
 * and Runtime Circuit Breaker UI. Zero runtime side-effects or Vite-only imports so both
 * browser bundles and direct `node --test` suites can import cleanly.
 */

export type BotExecutionMode = 'server' | 'local'
export type BotExecutorKind = 'dsh-builtin' | 'local-cli' | 'acp' | 'external-mcp'
export type BotExecutorEngine = 'dsh' | 'claude' | 'codex' | 'antigravity' | 'external' | 'other'
export type BotPermissionMode = 'read' | 'write' | 'full'
export type BotExecutionStance = 'delegate_only' | 'hands_on' | 'readonly_mcp' | 'vault_mcp_only'
export type InteractiveBotStance = 'delegate_only' | 'hands_on'

export function defaultInteractiveBotStance(kind: 'chief' | 'project' | 'custom' | string | undefined): InteractiveBotStance {
  return kind === 'custom' ? 'hands_on' : 'delegate_only'
}

export function normalizeInteractiveBotStance(
  raw: unknown,
  fallback: InteractiveBotStance = 'delegate_only',
): InteractiveBotStance {
  if (raw === 'delegate_only' || raw === 'hands_on') return raw
  return fallback
}
export type CapabilityStatus = 'full' | 'degraded' | 'rejected'
export type CapabilityItemStatus = 'supported' | 'prompt_compensated' | 'degraded' | 'unsupported'
export type CapabilityItemLevel = 'native' | 'prompt_compensated' | 'degraded' | 'unsupported'
export type ExternalBotProvider = 'routine_webhook' | 'grok_bot' | 'generic_mcp'
export type ExternalWakeState =
  | 'idle'
  | 'waking'
  | 'accepted_awaiting_callback'
  | 'claimed_running'
  | 'completed'
  | 'wake_timeout'
  | 'rate_limited'
  | 'wake_failed'
  | 'callback_timeout'
  | 'execution_interrupted'
  | 'revoked'
export type ExternalBotJobStatus =
  | 'queued'
  | 'waking'
  | 'accepted_awaiting_callback'
  | 'claimed_running'
  | 'completed'
  | 'wake_timeout'
  | 'rate_limited'
  | 'wake_failed'
  | 'callback_timeout'
  | 'execution_interrupted'
  | 'cancelled'

export interface CapabilityCheckItem {
  capability: string
  required: boolean
  status?: CapabilityItemStatus
  level?: CapabilityItemLevel
  available?: boolean
  mechanism?: string
  via?: string
  note?: string
  reason?: string
}

export interface ExternalBotConnectorView {
  botId: string
  provider: ExternalBotProvider
  triggerUrl: string
  triggerMethod: 'POST'
  triggerPayloadMode: 'anywhere_wake_v1' | 'minimal_prompt' | 'custom_json'
  triggerAuth: {
    configured: boolean
    scheme: 'none' | 'bearer' | 'header'
    headerName?: string | null
    keyHint?: string | null
    updatedAt?: number | null
  }
  mcpCallbackUrl?: string | null
  mcpEndpoints: {
    externalMcpUrl: string
    hubMcpUrl: string
    memoryMcpUrl: string
  }
  mcpToken: {
    active: boolean
    tokenId?: string | null
    prefix?: string | null
    issuedAt?: number | null
    revokedAt?: number | null
  }
  wakeTimeoutMs: number
  callbackTimeoutMs: number
  executionTimeoutMs: number
  maxRetries: number
  baseBackoffMs: number
  rateLimitCooldownUntil?: number | null
  consecutiveFailures: number
  lastWakeState: ExternalWakeState
  lastWakeError?: string | null
  lastWakeAt?: number | null
  lastCallbackAt?: number | null
  lastCompletedAt?: number | null
  verifiedAt?: number | null
  createdAt: number
  updatedAt: number
}

export interface ExternalBotJobView {
  id: string
  botId: string
  sessionId?: string | null
  wakeId?: number | null
  clientMessageId?: string | null
  sourceKind: 'user_message' | 'wake' | 'manual_wake'
  promptPreview: string
  status: ExternalBotJobStatus
  attempts: number
  maxAttempts: number
  nextRetryAt?: number | null
  lastHttpStatus?: number | null
  lastErrorCode?: string | null
  lastError?: string | null
  webhookAcceptedAt?: number | null
  callbackDeadlineAt?: number | null
  claimedAt?: number | null
  heartbeatAt?: number | null
  executionDeadlineAt?: number | null
  injectionReceiptId?: string | null
  resultSummary?: string | null
  acceptanceCardId?: string | null
  createdAt: number
  updatedAt: number
  finishedAt?: number | null
}

export interface CapabilityParityReport {
  botKind: string
  executionMode: BotExecutionMode
  executorKind: BotExecutorKind
  executorEngine?: BotExecutorEngine
  status: CapabilityStatus
  items: CapabilityCheckItem[]
  degradedReasons: string[]
  rejectedReasons: string[]
  promptCompensatedBehaviors: string[]
  evaluatedAt: number
}

export interface BotCircuitBreakerState {
  open: boolean
  code: string
  reason: string
  triggeredAt: number
  receiptId?: string
  missingTools?: string[]
  missingMemoryTools?: string[]
  unauthorizedExtraTools?: string[]
  missingSections?: string[]
  mcpServerErrors?: string[]
  fallbackAvailable?: boolean
}

export interface BotExecutorAuthSummary {
  configured: boolean
  engine?: 'claude' | 'codex' | 'antigravity'
  provider?: string
  keyHint?: string
  baseUrl?: string
  model?: string
  updatedAt?: number
}

export interface BotRegistryRecordView {
  id: string
  kind: 'chief' | 'project' | 'custom' | 'monitor' | 'reporter' | 'external'
  name: string
  role?: string | null
  instructions?: string | null
  color?: string | null
  model?: string | null
  effort?: string | null
  followChiefConfig?: boolean
  inheritedFromChief?: boolean
  permissionMode?: BotPermissionMode
  permissionModeId?: string | null
  executionStance?: BotExecutionStance
  reportsTo?: string | null
  projectId?: string | null
  executionMode: BotExecutionMode
  executorKind: BotExecutorKind
  executorEngine?: BotExecutorEngine
  hostDeviceId?: string | null
  hostAgentId?: string | null
  primarySessionId?: string | null
  capabilityStatus: CapabilityStatus
  capabilityReport?: CapabilityParityReport | null
  runtimeHealth?: 'healthy' | 'degraded' | 'circuit_open'
  circuitBreaker?: BotCircuitBreakerState | null
  executorAuth?: BotExecutorAuthSummary | null
  externalConnector?: ExternalBotConnectorView | null
  memoryPath?: string
  profilePath?: string | null
  status?: 'active' | 'disabled' | 'deleted' | string
  updatedAt?: number
}

export interface BotUpdatePatch {
  name?: string
  role?: string | null
  instructions?: string | null
  color?: string | null
  model?: string | null
  effort?: string | null
  followChiefConfig?: boolean
  permissionMode?: BotPermissionMode
  permissionModeId?: string | null
  executionStance?: BotExecutionStance
  reportsTo?: string | null
  status?: 'active' | 'disabled'
}

export interface BotHostSummaryView {
  deviceId: string
  deviceName: string
  platform: string
  online: boolean
  mode: BotExecutionMode
  isServerHost: boolean
  isLocalHost: boolean
  executors: Array<{
    agentId: string
    name: string
    executorKind: BotExecutorKind
    state: string
  }>
}

/** Resolve canonical server Bot Registry ID (`chief` for Super Agent, else `botId` or bare wire agent ID). */
export function botRegistryIdOf(agent: {
  id: string
  kind?: string
  deviceId?: string | null
  botId?: string | null
}): string {
  if (agent.botId) return agent.botId
  if (agent.kind === 'super') return 'chief'
  const raw = agent.deviceId && agent.id.startsWith(`${agent.deviceId}:`)
    ? agent.id.slice(agent.deviceId.length + 1)
    : (agent.id.includes(':') ? agent.id.slice(agent.id.indexOf(':') + 1) : agent.id)
  if (raw === 'ag_chief' || raw === 'chief') return 'chief'
  return raw
}

export interface BotExecutorCandidateView {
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
  agentState?: string
  loginHint?: string
  capabilityParity: CapabilityParityReport
  isCurrent: boolean
}

export interface BotExecutorsChiefSummaryView {
  executionMode: BotExecutionMode
  executorKind: BotExecutorKind
  executorEngine?: BotExecutorEngine
  deviceId: string | null
  deviceName: string | null
  agentId: string | null
  model: string | null
  effort: string | null
}

export interface BotExecutorsResponse {
  bot: BotRegistryRecordView
  defaultExecutionMode: BotExecutionMode
  enabledCliExecutors: readonly ('claude' | 'codex')[]
  enabledAcpExecutors?: readonly ('antigravity')[]
  externalBotAllowedRoles?: readonly string[]
  fallbackServerAvailable: boolean
  chiefSummary?: BotExecutorsChiefSummaryView
  candidates: BotExecutorCandidateView[]
}

export interface BotInjectionReceiptView {
  receiptId: string
  botId: string
  sessionId?: string | null
  turn: number
  executorKind?: string | null
  executionMode?: string | null
  bundleHash: string
  contractHash: string
  driftDetected: boolean
  liveVerified?: boolean
  missingTools?: string[]
  missingMemoryTools?: string[]
  mcpServerErrors?: string[]
  summary?: string
  issuedAt: number
  ackedAt?: number | null
}

export type BotSwitchHandoffMode = 'graceful' | 'platform_snapshot' | 'skipped'

export interface BotSwitchHandoffSummaryView {
  mode: BotSwitchHandoffMode
  docPath?: string
  outgoingSummaryCaptured: boolean
  wakeEnqueued: boolean
  wakeId?: number
}

export interface BotSwitchAuditEntryView {
  id: string
  botId: string
  sessionId?: string | null
  fromMode: string
  toMode: string
  fromExecutorKind: string
  toExecutorKind: string
  fromDeviceId?: string | null
  toDeviceId?: string | null
  fromAgentId?: string | null
  toAgentId?: string | null
  preservedSeq: number
  preservedQueueCount: number
  preservedAcceptancesCount: number
  capabilityStatus: string
  reason?: string | null
  switchedBy?: string | null
  switchedAt: number
  handoffDocPath?: string | null
  handoffMode?: BotSwitchHandoffMode | null
  handoffSummary?: string | null
  handoffAckedAt?: number | null
}

export interface BotSwitchResultView {
  switchId: string
  bot: BotRegistryRecordView
  sessionId: string | null
  sessionRebound: boolean
  preserved: {
    lastSeq: number
    turnCount: number
    queueCount: number
    openAcceptancesCount: number
    pendingWakesCount: number
    memoryPath: string
  }
  queueReplayed: number
  queuePendingOffline: number
  capabilityParity: CapabilityParityReport
  handoff?: BotSwitchHandoffSummaryView
}

export function isBotCircuitOpen(bot: Pick<BotRegistryRecordView, 'runtimeHealth' | 'circuitBreaker'> | null | undefined): boolean {
  if (!bot) return false
  return bot.runtimeHealth === 'circuit_open' || bot.circuitBreaker?.open === true
}

export function normalizeCapabilityItemStatus(item: CapabilityCheckItem): CapabilityItemStatus {
  if (item.status) return item.status
  if (item.level === 'native') return 'supported'
  if (item.level === 'prompt_compensated') return 'prompt_compensated'
  if (item.level === 'degraded') return 'degraded'
  return 'unsupported'
}

export function capabilityItemNote(item: CapabilityCheckItem): string | undefined {
  return item.note ?? item.reason ?? (item.via && item.via !== 'none' ? item.via : undefined)
}

export function isExternalBotRoleAllowedInUi(kind?: string | null): boolean {
  return kind === 'chief' || kind === 'project' || kind === 'custom' || kind === 'external'
}

export function externalWakeStateTone(state: ExternalWakeState | ExternalBotJobStatus): 'ok' | 'warn' | 'danger' | undefined {
  if (state === 'completed') return 'ok'
  if (state === 'waking' || state === 'accepted_awaiting_callback' || state === 'claimed_running' || state === 'queued' || state === 'rate_limited') return 'warn'
  if (state === 'wake_timeout' || state === 'wake_failed' || state === 'callback_timeout' || state === 'execution_interrupted' || state === 'revoked' || state === 'cancelled') return 'danger'
  return undefined
}

export function canSubmitExecutorCandidate(candidate: BotExecutorCandidateView | null | undefined): boolean {
  if (!candidate) return false
  if (candidate.isCurrent) return false
  if (!candidate.enabledInPhase) return false
  if (!candidate.selectable) return false
  if (candidate.capabilityParity.status === 'rejected') return false
  if ((candidate.executorKind === 'local-cli' || candidate.executorKind === 'acp' || candidate.executorKind === 'external-mcp') && candidate.capabilityParity.status !== 'full') return false
  return true
}

export function executorEngineDisplayName(engine?: BotExecutorEngine | null, executorKind?: BotExecutorKind | null): string {
  if (engine === 'claude') return 'Claude Code'
  if (engine === 'codex') return 'Codex'
  if (engine === 'antigravity') return 'Antigravity (ACP)'
  if (engine === 'dsh' || executorKind === 'dsh-builtin') return 'DSH'
  if (engine === 'external' || executorKind === 'external-mcp') return 'External Bot (MCP)'
  return engine || executorKind || 'DSH'
}

export function collectCandidateBlockingReasons(candidate: BotExecutorCandidateView): string[] {
  const out: string[] = []
  const hasSpecificLockReason = candidate.capabilityParity.rejectedReasons.some(
    (r) => r.startsWith('acp_dialect_') || r.startsWith('executor_not_enabled'),
  )
  if (!candidate.enabledInPhase) {
    if (candidate.executorKind === 'external-mcp') {
      out.push('外部 Bot 首批仅开放自建 Bot、总管、项目管家三类角色；监控与日报类暂未开放（须待多并发无状态隔离与终态工具执行率实测达标后解锁）。')
    } else if (!hasSpecificLockReason) {
      out.push('该执行器尚未通过能力对等与宿主机隔离实测验收，暂未解锁（当前开放：DSH / Claude Code / Codex / Antigravity (ACP)）。')
    }
  }
  if (candidate.executorKind === 'external-mcp') {
    if (candidate.enabledInPhase && !candidate.installed) {
      out.push('尚未配置 Routine Webhook 唤醒地址（请在下方完成外部 Bot 配置）。')
    }
    if (candidate.enabledInPhase && !candidate.authReady) {
      out.push('外部 Bot 独立远程 MCP 回调凭据未签发或已吊销（请签发/轮换独立凭据）。')
    }
  } else {
    if (!candidate.installed) {
      out.push('当前没有任何已配对设备检测到该执行器 CLI。')
    } else if (!candidate.online) {
      out.push('目标宿主设备当前离线，无法切换。')
    }
    if (!candidate.authReady) {
      out.push(
        candidate.loginHint
          ? `执行器未完成鉴权（${candidate.loginHint}；或在下方配置独立凭据）。`
          : '执行器未完成鉴权（可先在下方配置独立凭据或在对应设备完成登录）。',
      )
    }
  }
  for (const r of candidate.capabilityParity.rejectedReasons) {
    if (!out.includes(r)) out.push(r)
  }
  return out
}

export function collectBreakerIssues(breaker: BotCircuitBreakerState | null | undefined): string[] {
  if (!breaker) return []
  const items: string[] = []
  if (breaker.missingTools?.length) {
    items.push(`缺失中枢工具 (${breaker.missingTools.length}): ${breaker.missingTools.slice(0, 6).join(', ')}${breaker.missingTools.length > 6 ? '…' : ''}`)
  }
  if (breaker.missingMemoryTools?.length) {
    items.push(`缺失记忆/文档工具: ${breaker.missingMemoryTools.join(', ')}`)
  }
  if (breaker.mcpServerErrors?.length) {
    items.push(`MCP 连接异常: ${breaker.mcpServerErrors.join('; ')}`)
  }
  return items
}

export interface ParsedCircuitBreakerDiagnostics {
  /** High-level cause bucket for crisp, localized primary headlines. */
  cause: 'token_revoked' | 'mcp_error' | 'missing_tools' | 'generic'
  missingTools: string[]
  missingMemoryTools: string[]
  unauthorizedExtraTools: string[]
  missingSections: string[]
  mcpServerErrors: string[]
  /** Concise non-structured reason fallback when no drift tokens were present. */
  plainReason: string | null
  /** Full raw diagnostic string (drift/MCP details) for expandable disclosure. */
  rawDetail: string | null
  /** Whether expandable technical diagnostics exist. */
  hasDetails: boolean
}

function splitCleanCsv(raw: string): string[] {
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

function uniqueStrings(list: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const item of list) {
    const clean = item.trim()
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
  }
  return out
}

/**
 * Parse structured `BotCircuitBreakerState` and/or raw circuit-breaker drift strings
 * (such as `执行器能力缺失已触发熔断：drift detected: missing_tools:a,b,c; mcp_server_errors:...`)
 * into clean, wrappable, collapsible UI diagnostics so unbroken comma lists never overflow viewports.
 */
export function parseCircuitBreakerDiagnostics(input: {
  breaker?: BotCircuitBreakerState | null
  reason?: string | null
}): ParsedCircuitBreakerDiagnostics {
  const breaker = input.breaker ?? null
  const rawInput = (input.reason ?? breaker?.reason ?? '').trim()

  // Strip the Chinese wrapper prefix/suffix emitted in timeline notice events so the drift body parses cleanly.
  let inner = rawInput
  const prefixMatch = /^执行器能力缺失已触发熔断[:：]\s*/.exec(inner)
  if (prefixMatch) {
    inner = inner.slice(prefixMatch[0].length)
  }
  inner = inner.replace(/[。.]?\s*已停止本次执行以防降级为普通聊天[^]*$/, '').trim()

  const missingTools: string[] = [...(breaker?.missingTools ?? [])]
  const missingMemoryTools: string[] = [...(breaker?.missingMemoryTools ?? [])]
  const unauthorizedExtraTools: string[] = [...(breaker?.unauthorizedExtraTools ?? [])]
  const missingSections: string[] = [...(breaker?.missingSections ?? [])]
  const mcpServerErrors: string[] = [...(breaker?.mcpServerErrors ?? [])]

  const driftMatch = /drift detected:\s*(.+)$/i.exec(inner)
  const driftBody = driftMatch ? driftMatch[1]!.trim() : inner
  const hasDriftTokens = /(?:missing_tools|missing_memory_tools|unauthorized_extra_tools|missing_sections|mcp_server_errors):/i.test(driftBody)

  if (hasDriftTokens) {
    const segments = driftBody.split(/;\s*/)
    let activeSection: 'missing_tools' | 'missing_memory_tools' | 'unauthorized_extra_tools' | 'missing_sections' | 'mcp_server_errors' | null = null
    for (const seg of segments) {
      const s = seg.trim()
      if (!s) continue
      if (s.startsWith('missing_tools:')) {
        activeSection = 'missing_tools'
        missingTools.push(...splitCleanCsv(s.slice('missing_tools:'.length)))
      } else if (s.startsWith('missing_memory_tools:')) {
        activeSection = 'missing_memory_tools'
        missingMemoryTools.push(...splitCleanCsv(s.slice('missing_memory_tools:'.length)))
      } else if (s.startsWith('unauthorized_extra_tools:')) {
        activeSection = 'unauthorized_extra_tools'
        unauthorizedExtraTools.push(...splitCleanCsv(s.slice('unauthorized_extra_tools:'.length)))
      } else if (s.startsWith('missing_sections:')) {
        activeSection = 'missing_sections'
        missingSections.push(...splitCleanCsv(s.slice('missing_sections:'.length)))
      } else if (s.startsWith('mcp_server_errors:')) {
        activeSection = 'mcp_server_errors'
        const val = s.slice('mcp_server_errors:'.length).trim()
        if (val) mcpServerErrors.push(val)
      } else if (activeSection === 'mcp_server_errors') {
        mcpServerErrors.push(s)
      }
    }
  }

  const uMissingTools = uniqueStrings(missingTools)
  const uMissingMem = uniqueStrings(missingMemoryTools)
  const uExtraTools = uniqueStrings(unauthorizedExtraTools)
  const uMissingSections = uniqueStrings(missingSections)
  const uMcpErrors = uniqueStrings(mcpServerErrors)

  const combinedErrText = [inner, ...uMcpErrors].join(' ')
  const hasTokenRevoked = /E_TOKEN_REVOKED|token was revoked|HTTP 401/i.test(combinedErrText)
  const cause: ParsedCircuitBreakerDiagnostics['cause'] = hasTokenRevoked
    ? 'token_revoked'
    : uMcpErrors.length > 0
      ? 'mcp_error'
      : (uMissingTools.length + uMissingMem.length) > 0
        ? 'missing_tools'
        : 'generic'

  const hasStructured =
    uMissingTools.length > 0
    || uMissingMem.length > 0
    || uExtraTools.length > 0
    || uMissingSections.length > 0
    || uMcpErrors.length > 0

  const plainReason = !hasDriftTokens && inner ? inner : null
  const rawDetail = hasStructured || inner.length > 140 ? (inner || rawInput || null) : null

  return {
    cause,
    missingTools: uMissingTools,
    missingMemoryTools: uMissingMem,
    unauthorizedExtraTools: uExtraTools,
    missingSections: uMissingSections,
    mcpServerErrors: uMcpErrors,
    plainReason,
    rawDetail,
    hasDetails: hasStructured || Boolean(rawDetail && plainReason === null),
  }
}
