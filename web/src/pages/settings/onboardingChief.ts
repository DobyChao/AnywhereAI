/**
 * Pure domain logic & orchestration for Scheme A desktop onboarding and Chief local-agent activation.
 *
 * Product rules (aligned with backend Capability Parity & Bot Executor Isolation gates):
 *  - Only canonical `claude` (`local-cli`), `codex` (`local-cli`), and `antigravity` (`acp`)
 *    have passed isolation + capability parity gates and may serve as Chief (`ag_chief` / `'chief'`).
 *  - Other local tools (Cursor, Gemini CLI, OpenCode, custom profiles, etc.) remain Work Agents only.
 *  - When at least one eligible local agent is installed and `readiness === 'ready'` (and no Model API
 *    is configured yet in Local Edition), Scheme A defaults to that local agent so users start with zero API key.
 *  - When no eligible local agent is ready (or in remote server mode / already configured Model API),
 *    Scheme A smoothly defaults to the built-in DSH Model API form.
 */
import type { Agent, Device } from '../../data/types'
import { HubClient } from '../../lib/api/client'
import type { HubConfig } from '../../lib/api/hub'
import type { HubAgent, HubDevice } from '../../lib/api/mappers'
import type { BotExecutionMode, BotSwitchResultView } from '../../lib/api/botExecutorHelpers'
import { setupValue, type ScanAgent, type SetupBridge } from '../../lib/setup'

export const CHIEF_ELIGIBLE_LOCAL_ORDER = ['claude', 'codex', 'antigravity'] as const
export type ChiefEligibleLocalId = (typeof CHIEF_ELIGIBLE_LOCAL_ORDER)[number]
export type ChiefLocalExecutorKind = 'local-cli' | 'acp'

export type ChiefBrainChoice =
  | { kind: 'local'; agentId: ChiefEligibleLocalId; executorKind: ChiefLocalExecutorKind }
  | { kind: 'api' }

export interface OnboardingAgentPartition {
  /** Installed agents eligible to drive Chief (`claude`, `codex`, `antigravity`), ready first then canonical order. */
  chiefCandidates: ScanAgent[]
  /** Ready subset of `chiefCandidates` (can start Chief immediately without an API key). */
  readyChiefCandidates: ScanAgent[]
  /** Installed chief-eligible agents that need interactive CLI sign-in first. */
  needsLoginChiefCandidates: ScanAgent[]
  /** All installed local agents. */
  installedAgents: ScanAgent[]
  /** All uninstalled local agents. */
  missingAgents: ScanAgent[]
}

export interface ReadyChiefLocalOption {
  key: string
  agentId: ChiefEligibleLocalId
  uiAgentId?: string
  name: string
  deviceId: string | null
  deviceName?: string
  executionMode: BotExecutionMode
  executorKind: ChiefLocalExecutorKind
  /** True when detected via local Desktop scan but not yet registered in the live Hub device list. */
  needsEnable: boolean
}

function canonicalOrderIndex(id: string): number {
  const idx = CHIEF_ELIGIBLE_LOCAL_ORDER.indexOf(id as ChiefEligibleLocalId)
  return idx >= 0 ? idx : CHIEF_ELIGIBLE_LOCAL_ORDER.length
}

/** Return the Chief executor kind if this scanned local agent can run as Chief, or `null` for Work-Agent-only tools. */
export function executorKindForChiefScanAgent(
  agent: Pick<ScanAgent, 'id' | 'transport' | 'custom'>,
): ChiefLocalExecutorKind | null {
  if (agent.custom) return null
  const id = agent.id.trim().toLowerCase()
  if ((id === 'claude' || id === 'codex') && agent.transport !== 'acp') return 'local-cli'
  if (id === 'antigravity') return 'acp'
  return null
}

/** Partition scanned desktop agents into Chief-eligible candidates, installed tools, and missing tools. */
export function partitionOnboardingAgents(agents: readonly ScanAgent[]): OnboardingAgentPartition {
  const installedAgents = agents.filter((a) => a.installed)
  const missingAgents = agents.filter((a) => !a.installed)
  const chiefCandidates = installedAgents
    .filter((a) => executorKindForChiefScanAgent(a) !== null)
    .sort((a, b) => {
      const aReady = a.readiness === 'ready' ? 0 : a.readiness === 'needs_login' ? 1 : 2
      const bReady = b.readiness === 'ready' ? 0 : b.readiness === 'needs_login' ? 1 : 2
      if (aReady !== bReady) return aReady - bReady
      return canonicalOrderIndex(a.id.toLowerCase()) - canonicalOrderIndex(b.id.toLowerCase())
    })
  const readyChiefCandidates = chiefCandidates.filter((a) => a.readiness === 'ready')
  const needsLoginChiefCandidates = chiefCandidates.filter((a) => a.readiness === 'needs_login')
  return {
    chiefCandidates,
    readyChiefCandidates,
    needsLoginChiefCandidates,
    installedAgents,
    missingAgents,
  }
}

/** Pick the adaptive default Chief brain choice for Scheme A Step 1. */
export function pickDefaultChiefBrainChoice(
  agents: readonly ScanAgent[],
  opts: {
    mode?: 'local' | 'remote'
    modelConfigured?: boolean
    currentChoice?: ChiefBrainChoice | null
    userTouched?: boolean
  } = {},
): ChiefBrainChoice {
  const { readyChiefCandidates } = partitionOnboardingAgents(agents)
  if (opts.userTouched && opts.currentChoice) {
    const cur = opts.currentChoice
    if (cur.kind === 'api') return cur
    const stillReady = readyChiefCandidates.find((a) => a.id.toLowerCase() === cur.agentId)
    if (stillReady) return cur
  }
  if (opts.modelConfigured || opts.mode === 'remote') {
    return { kind: 'api' }
  }
  const firstReady = readyChiefCandidates[0]
  if (firstReady) {
    const kind = executorKindForChiefScanAgent(firstReady)
    if (kind) {
      return {
        kind: 'local',
        agentId: firstReady.id.toLowerCase() as ChiefEligibleLocalId,
        executorKind: kind,
      }
    }
  }
  return { kind: 'api' }
}

/** Remaining installed local tools shown in Step 2 (excludes the selected local Chief so it cannot be accidentally disabled). */
export function otherInstalledAgentsForStep2(
  agents: readonly ScanAgent[],
  choice: ChiefBrainChoice,
): ScanAgent[] {
  const installed = agents.filter((a) => a.installed)
  if (choice.kind === 'local') {
    return installed.filter((a) => a.id.toLowerCase() !== choice.agentId)
  }
  return installed
}

/** Whether Step 2 ("Work Agents") has remaining installed local tools to review. */
export function shouldShowStep2WorkAgents(
  agents: readonly ScanAgent[],
  choice: ChiefBrainChoice,
): boolean {
  return otherInstalledAgentsForStep2(agents, choice).length > 0
}

function bareAgentIdOf(agent: Pick<Agent, 'id' | 'deviceId'>): string {
  if (agent.deviceId && agent.id.startsWith(`${agent.deviceId}:`)) {
    return agent.id.slice(agent.deviceId.length + 1)
  }
  const idx = agent.id.indexOf(':')
  return idx >= 0 ? agent.id.slice(idx + 1) : agent.id
}

function chiefEligibleInfoFromLiveAgent(
  agent: Pick<Agent, 'id' | 'deviceId' | 'kind' | 'runtime' | 'executorKind' | 'executorEngine'>,
): { agentId: ChiefEligibleLocalId; executorKind: ChiefLocalExecutorKind } | null {
  if (agent.kind === 'super' || agent.kind === 'server-bot' || agent.kind === 'external') return null
  const bare = bareAgentIdOf(agent).trim().toLowerCase()
  const runtime = (agent.runtime ?? '').trim().toLowerCase()
  const isAcp = agent.executorKind === 'acp' || runtime.startsWith('acp:') || bare.endsWith('-acp')
  if (bare === 'antigravity' || runtime === 'acp:antigravity' || agent.executorEngine === 'antigravity') {
    return { agentId: 'antigravity', executorKind: 'acp' }
  }
  if (!isAcp && (bare === 'claude' || bare === 'claude-code' || agent.executorEngine === 'claude')) {
    return { agentId: 'claude', executorKind: 'local-cli' }
  }
  if (!isAcp && (bare === 'codex' || agent.executorEngine === 'codex')) {
    return { agentId: 'codex', executorKind: 'local-cli' }
  }
  return null
}

/**
 * Find ready local/paired agents (`claude` / `codex` / `antigravity`) that can immediately activate Chief
 * from the Chat standby card.
 * - Filters out offline devices, `ssh-relay` devices (unsupported as isolated Bot executors), and `needsLogin`/`blocked` agents.
 * - Optionally merges ready agents from Desktop `scanAgents()` that are installed locally but not yet enabled on the node.
 */
export function findReadyChiefLocalOptions(input: {
  agents: readonly Agent[]
  devices: readonly Device[]
  rawDevices?: readonly HubDevice[]
  scannedLocalAgents?: readonly ScanAgent[]
  localDeviceId?: string | null
  localDeviceName?: string
}): ReadyChiefLocalOption[] {
  const { agents, devices, rawDevices, scannedLocalAgents, localDeviceId, localDeviceName } = input
  const devById = new Map(devices.map((d) => [d.id, d]))
  const rawById = new Map((rawDevices ?? []).map((d) => [d.id, d]))

  const out: ReadyChiefLocalOption[] = []
  const seenKeys = new Set<string>()
  const registeredLocalAgentIds = new Set<string>()

  for (const ag of agents) {
    const info = chiefEligibleInfoFromLiveAgent(ag)
    if (!info || !ag.deviceId) continue
    if (ag.needsLogin || ag.state === 'blocked' || ag.state === 'offline') continue
    const dev = devById.get(ag.deviceId)
    const rawDev = rawById.get(ag.deviceId)
    if (rawDev?.revoked) continue
    const devOnline = rawDev ? rawDev.online : (dev ? dev.state !== 'offline' : true)
    if (!devOnline) continue
    if (rawDev?.meta?.transport === 'ssh-relay') continue

    const rawCaps = Array.isArray(rawDev?.meta?.capabilities) ? rawDev!.meta!.capabilities : []
    const isServer = rawCaps.includes('server-bot-host')
    const executionMode: BotExecutionMode = isServer ? 'server' : 'local'
    const key = `${ag.deviceId}:${info.agentId}`
    if (seenKeys.has(key)) continue
    seenKeys.add(key)
    if (!localDeviceId || ag.deviceId === localDeviceId) {
      registeredLocalAgentIds.add(info.agentId)
    }

    out.push({
      key,
      agentId: info.agentId,
      uiAgentId: ag.id,
      name: ag.name || (info.agentId === 'claude' ? 'Claude Code' : info.agentId === 'codex' ? 'Codex' : 'Antigravity'),
      deviceId: ag.deviceId,
      deviceName: ag.deviceName || rawDev?.name || dev?.name,
      executionMode,
      executorKind: info.executorKind,
      needsEnable: false,
    })
  }

  // Merge locally installed & ready agents discovered by Desktop scan that haven't been enabled yet
  if (scannedLocalAgents && scannedLocalAgents.length > 0) {
    const { readyChiefCandidates } = partitionOnboardingAgents(scannedLocalAgents)
    for (const s of readyChiefCandidates) {
      const kind = executorKindForChiefScanAgent(s)
      if (!kind) continue
      const aid = s.id.toLowerCase() as ChiefEligibleLocalId
      if (registeredLocalAgentIds.has(aid)) continue
      const key = `local-scan:${aid}`
      if (seenKeys.has(key)) continue
      seenKeys.add(key)
      out.push({
        key,
        agentId: aid,
        name: s.name,
        deviceId: localDeviceId ?? null,
        deviceName: localDeviceName,
        executionMode: 'local',
        executorKind: kind,
        needsEnable: true,
      })
    }
  }

  out.sort((a, b) => {
    // Prefer already-registered live agents over needsEnable, then canonical order
    if (a.needsEnable !== b.needsEnable) return Number(a.needsEnable) - Number(b.needsEnable)
    return canonicalOrderIndex(a.agentId) - canonicalOrderIndex(b.agentId)
  })

  return out
}

export interface BindChiefLocalAgentInput {
  hub: HubConfig
  bridge: Pick<SetupBridge, 'enableAgents' | 'status'>
  targetAgentId: ChiefEligibleLocalId
  executorKind: ChiefLocalExecutorKind
  /** Additional installed Work Agent IDs to enable alongside `targetAgentId`. */
  selectedAgentIds?: readonly string[]
  /** Optional known deviceId (otherwise resolved from `bridge.status()` / Hub `/api/v1/agents`). */
  deviceId?: string | null
  reason?: string
  /** Test seam for injecting a custom HubClient or polling cadence. */
  client?: Pick<HubClient, 'get' | 'post'>
  pollIntervalMs?: number
  maxWaitMs?: number
}

export interface BindChiefLocalAgentResult {
  deviceId: string
  targetAgentId: ChiefEligibleLocalId
  executorKind: ChiefLocalExecutorKind
  enabledIds: string[]
  switchResult: BotSwitchResultView
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/**
 * Enable the chosen local agent (plus any selected Work Agents) on the desktop node, wait until
 * Core observes that agent online on the local device, and bind Chief (`chief`) to it via
 * `POST /api/v1/bots/chief/switch-mode`.
 */
export async function bindChiefToLocalAgent(input: BindChiefLocalAgentInput): Promise<BindChiefLocalAgentResult> {
  const {
    hub,
    bridge,
    targetAgentId,
    executorKind,
    selectedAgentIds = [],
    reason = 'onboarding_local_chief',
    pollIntervalMs = 250,
    maxWaitMs = 8_000,
  } = input

  const enabledIds = [...new Set([targetAgentId, ...selectedAgentIds.filter((id) => Boolean(id && id.trim()))])]
  await setupValue(bridge.enableAgents({ ids: enabledIds }))

  let deviceId = input.deviceId?.trim() || ''
  if (!deviceId) {
    try {
      const st = await setupValue(bridge.status())
      if (st.deviceId) deviceId = st.deviceId
    } catch {
      /* fall through to Hub agent discovery */
    }
  }

  const client = input.client ?? new HubClient({ hub: () => hub, retries: 0 })

  // Wait briefly until Core's `/api/v1/agents` reflects the newly enabled local agent on the device.
  const deadline = Date.now() + Math.max(pollIntervalMs, maxWaitMs)
  let observedOnline = false
  while (Date.now() <= deadline) {
    try {
      const res = await client.get<{ agents?: HubAgent[] }>('/api/v1/agents', { timeoutMs: 8_000 })
      const list = Array.isArray(res?.agents) ? res.agents : []
      const match = list.find((a) => {
        const bare = a.id.includes(':') ? a.id.split(':').pop() : a.id
        if ((bare ?? '').toLowerCase() !== targetAgentId) return false
        if (deviceId && a.deviceId !== deviceId) return false
        if (a.deviceMeta?.transport === 'ssh-relay') return false
        return a.deviceOnline !== false
      })
      if (match) {
        if (!deviceId && match.deviceId) deviceId = match.deviceId
        if (match.state === 'needs_login') {
          throw Object.assign(new Error('E_AGENT_NEEDS_LOGIN'), { code: 'E_AGENT_NEEDS_LOGIN' })
        }
        if (match.state !== 'offline' && match.state !== 'unavailable') {
          observedOnline = true
          break
        }
      }
    } catch (err) {
      if (err instanceof Error && err.message === 'E_AGENT_NEEDS_LOGIN') throw err
      /* transient poll failure — keep waiting until deadline */
    }
    if (Date.now() + pollIntervalMs > deadline) break
    await sleep(pollIntervalMs)
  }

  if (!deviceId) {
    throw Object.assign(new Error('E_DEVICE_OFFLINE'), { code: 'E_DEVICE_OFFLINE' })
  }
  if (!observedOnline) {
    // Attempt switch-mode anyway in case the Hub already accepted hello on a slightly different shape;
    // Core's parity gate will return an authoritative error if the agent isn't ready.
  }

  const switchResult = await client.post<BotSwitchResultView>(
    '/api/v1/bots/chief/switch-mode',
    {
      executionMode: 'local',
      executorKind,
      targetDeviceId: deviceId,
      targetAgentId,
      gracefulHandoff: false,
      notifyNewExecutor: false,
      reason,
    },
    { timeoutMs: 30_000 },
  )

  return {
    deviceId,
    targetAgentId,
    executorKind,
    enabledIds,
    switchResult,
  }
}
