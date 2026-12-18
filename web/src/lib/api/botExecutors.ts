/**
 * REST client for Bot Executor Selection, Capability Parity Gating,
 * Isolated Executor Credentials, Injection Receipts / Drift Inspection, and Runtime Circuit Breaker Fallback.
 */
import { hubClient } from './index'
import type {
  BotExecutionMode,
  BotExecutionStance,
  BotExecutorAuthSummary,
  BotExecutorKind,
  BotExecutorsResponse,
  BotHostSummaryView,
  BotInjectionReceiptView,
  BotPermissionMode,
  BotRegistryRecordView,
  BotSwitchAuditEntryView,
  BotSwitchResultView,
  BotUpdatePatch,
  ExternalBotConnectorView,
  ExternalBotJobView,
  ExternalBotProvider,
} from './botExecutorHelpers'

export * from './botExecutorHelpers'

export async function listBotRegistry(): Promise<{
  bots: BotRegistryRecordView[]
  defaultExecutionMode: BotExecutionMode
}> {
  return hubClient.get('/api/v1/bots/registry', { timeoutMs: 15_000 })
}

export async function getBotRegistryDetail(botId: string): Promise<{
  bot: BotRegistryRecordView
  switches?: BotSwitchAuditEntryView[]
  injectionReceipts?: BotInjectionReceiptView[]
}> {
  return hubClient.get(`/api/v1/bots/${encodeURIComponent(botId)}`, { timeoutMs: 15_000 })
}

export async function createBotViaRegistry(input: {
  name: string
  role?: string
  instructions?: string
  color?: string
  executionMode: BotExecutionMode
  executorKind: BotExecutorKind
  hostDeviceId?: string | null
  hostAgentId?: string | null
  model?: string
  effort?: string
  permissionMode?: BotPermissionMode
  permissionModeId?: string | null
  executionStance?: BotExecutionStance
}): Promise<{ bot: BotRegistryRecordView; sessionId?: string }> {
  return hubClient.post('/api/v1/bots/registry', { kind: 'custom', ...input }, { timeoutMs: 60_000 })
}

export async function updateBotRegistry(
  botId: string,
  patch: BotUpdatePatch,
): Promise<{ bot: BotRegistryRecordView; deferred?: boolean }> {
  // Cold Bot model changes can require both a session reopen and a configure RPC.
  const timeoutMs = patch.model !== undefined || patch.effort !== undefined ? 65_000 : 20_000
  return hubClient.patch(`/api/v1/bots/${encodeURIComponent(botId)}`, patch, { timeoutMs })
}

export async function listBotHosting(): Promise<{
  defaultExecutionMode: BotExecutionMode
  hosts: BotHostSummaryView[]
}> {
  return hubClient.get('/api/v1/bots/hosting', { timeoutMs: 15_000 })
}

export async function listBotExecutors(botId: string): Promise<BotExecutorsResponse> {
  return hubClient.get(`/api/v1/bots/${encodeURIComponent(botId)}/executors`, { timeoutMs: 15_000 })
}

export async function switchBotExecutor(
  botId: string,
  req:
    | {
        followChiefConfig: true
        reason?: string
      }
    | {
        executionMode: BotExecutionMode
        executorKind: BotExecutorKind
        targetDeviceId?: string | null
        targetAgentId?: string | null
        force?: boolean
        reason?: string
        gracefulHandoff?: boolean
        handoffTimeoutMs?: number
        notifyNewExecutor?: boolean
        permissionMode?: BotPermissionMode
        permissionModeId?: string | null
        executionStance?: BotExecutionStance
      },
): Promise<BotSwitchResultView> {
  return hubClient.post(`/api/v1/bots/${encodeURIComponent(botId)}/switch-mode`, req, { timeoutMs: 60_000 })
}

export async function resetBotToFollowChief(botId: string, reason = 'ui_reset_follow_chief'): Promise<BotSwitchResultView> {
  return switchBotExecutor(botId, { followChiefConfig: true, reason })
}

export async function fallbackBotToDefault(botId: string, reason?: string): Promise<BotSwitchResultView> {
  return hubClient.post(
    `/api/v1/bots/${encodeURIComponent(botId)}/fallback-default`,
    reason ? { reason } : {},
    { timeoutMs: 45_000 },
  )
}

export async function resetBotCircuitBreaker(botId: string): Promise<{ bot: BotRegistryRecordView }> {
  return hubClient.post(`/api/v1/bots/${encodeURIComponent(botId)}/circuit-breaker/reset`, {}, { timeoutMs: 15_000 })
}

export async function setBotExecutorAuth(
  botId: string,
  input: {
    engine: 'claude' | 'codex' | 'antigravity'
    apiKey?: string
    authToken?: string
    baseUrl?: string
    model?: string
    provider?: string
  },
): Promise<{ botId: string; executorAuth: BotExecutorAuthSummary }> {
  return hubClient.put(`/api/v1/bots/${encodeURIComponent(botId)}/executor-auth`, input, { timeoutMs: 15_000 })
}

export async function clearBotExecutorAuth(botId: string): Promise<{ botId: string; cleared: boolean }> {
  return hubClient.delete(`/api/v1/bots/${encodeURIComponent(botId)}/executor-auth`, { timeoutMs: 15_000 })
}

export async function listBotInjectionReceipts(
  botId: string,
  limit = 10,
): Promise<{ receipts: BotInjectionReceiptView[] }> {
  return hubClient.get(`/api/v1/bots/${encodeURIComponent(botId)}/injection/receipts`, {
    query: { limit: String(limit) },
    timeoutMs: 15_000,
  })
}

export async function getExternalBotConnector(botId: string): Promise<{
  botId: string
  botKind: string
  roleAllowed: boolean
  connector: ExternalBotConnectorView | null
  jobs: ExternalBotJobView[]
}> {
  return hubClient.get(`/api/v1/bots/${encodeURIComponent(botId)}/external/connector`, { timeoutMs: 15_000 })
}

export async function configureExternalBotConnector(
  botId: string,
  input: {
    provider?: ExternalBotProvider
    triggerUrl: string
    triggerPayloadMode?: 'anywhere_wake_v1' | 'minimal_prompt' | 'custom_json'
    triggerAuth?: {
      scheme: 'none' | 'bearer' | 'header'
      headerName?: string | null
      secret?: string
      clearSecret?: boolean
    }
    mcpCallbackUrl?: string | null
    wakeTimeoutMs?: number
    callbackTimeoutMs?: number
    executionTimeoutMs?: number
    maxRetries?: number
    baseBackoffMs?: number
    issueCallbackToken?: boolean
    activateExecutor?: boolean
    force?: boolean
    reason?: string
  },
): Promise<{
  connector: ExternalBotConnectorView
  callbackToken?: string
  switchResult?: BotSwitchResultView
  mcpSetupSnippet: Record<string, unknown>
}> {
  return hubClient.put(`/api/v1/bots/${encodeURIComponent(botId)}/external/connector`, input, { timeoutMs: 30_000 })
}

export async function rotateExternalBotToken(botId: string): Promise<{
  connector: ExternalBotConnectorView
  callbackToken: string
}> {
  return hubClient.post(`/api/v1/bots/${encodeURIComponent(botId)}/external/token/rotate`, {}, { timeoutMs: 15_000 })
}

export async function revokeExternalBotToken(botId: string): Promise<{
  connector: ExternalBotConnectorView | null
  revoked: boolean
}> {
  return hubClient.post(`/api/v1/bots/${encodeURIComponent(botId)}/external/token/revoke`, {}, { timeoutMs: 15_000 })
}

export async function triggerExternalBotWake(
  botId: string,
  input: { prompt: string; sessionId?: string },
): Promise<{ job: ExternalBotJobView; connector: ExternalBotConnectorView }> {
  return hubClient.post(`/api/v1/bots/${encodeURIComponent(botId)}/external/wake`, input, { timeoutMs: 30_000 })
}

export async function retryExternalBotJob(
  botId: string,
  jobId: string,
): Promise<{ job: ExternalBotJobView; connector: ExternalBotConnectorView }> {
  return hubClient.post(
    `/api/v1/bots/${encodeURIComponent(botId)}/external/jobs/${encodeURIComponent(jobId)}/retry`,
    {},
    { timeoutMs: 30_000 },
  )
}

export async function cancelExternalBotJob(
  botId: string,
  jobId: string,
  reason?: string,
): Promise<{ job: ExternalBotJobView }> {
  return hubClient.post(
    `/api/v1/bots/${encodeURIComponent(botId)}/external/jobs/${encodeURIComponent(jobId)}/cancel`,
    reason ? { reason } : {},
    { timeoutMs: 15_000 },
  )
}
