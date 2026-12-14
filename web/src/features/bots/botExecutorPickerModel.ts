/**
 * Equal-footed Device + Agent executor picker model (pure logic, zero React/DOM imports).
 *
 * Product rules enforced uniformly across Create Custom Bot, Create Project Keeper, and Bot Config:
 *  - Every paired device (server host or local/SSH device) and every available Agent on it are peers.
 *  - Chief (`isChief`) marks server hosts as "Recommended always-on", and shows a gentle non-blocking
 *    warning when selecting a non-server device (never forces server-only).
 *  - Devices with zero available Agents stay visible and selectable as a device tab so the UI renders
 *    an explicit empty state and disables create/submit cleanly.
 */
import type { Agent } from '../../data/types'
import type { HubDevice } from '../../lib/api/mappers'
import {
  executorEngineDisplayName,
  type BotExecutionMode,
  type BotExecutorCandidateView,
  type BotExecutorEngine,
  type BotExecutorKind,
} from '../../lib/api/botExecutorHelpers.ts'

export type ExecutorUnavailableReason = 'offline' | 'needs_login' | 'unverified' | 'blocked'

export interface ExecutorAgentOption {
  key: string
  deviceId: string
  deviceName: string
  agentId: string
  uiAgentId?: string
  label: string
  executionMode: BotExecutionMode
  executorKind: BotExecutorKind
  executorEngine: BotExecutorEngine
  modelHint?: string
  selectable: boolean
  isCurrent: boolean
  online: boolean
  unavailableReason?: ExecutorUnavailableReason
  loginHint?: string
  candidate?: BotExecutorCandidateView
}

export interface ExecutorDeviceGroup {
  deviceId: string
  name: string
  platform: string
  online: boolean
  isServer: boolean
  isProjectDevice: boolean
  agents: ExecutorAgentOption[]
  selectableCount: number
}

export interface ExecutorPickerModel {
  devices: ExecutorDeviceGroup[]
  externalCandidate?: BotExecutorCandidateView
  hasAnySelectable: boolean
  defaultDshDeviceId: string | null
}

const ENABLED_CREATE_ENGINES = new Set<BotExecutorEngine>(['dsh', 'claude', 'codex', 'antigravity'])

function capabilitiesOf(device: Pick<HubDevice, 'meta'> | undefined): Set<string> {
  const raw = device?.meta?.capabilities
  if (!Array.isArray(raw)) return new Set()
  return new Set(raw.filter((x): x is string => typeof x === 'string'))
}

function bareIdOf(agent: Pick<Agent, 'id' | 'deviceId'>): string {
  if (agent.deviceId && agent.id.startsWith(`${agent.deviceId}:`)) {
    return agent.id.slice(agent.deviceId.length + 1)
  }
  const idx = agent.id.indexOf(':')
  return idx >= 0 ? agent.id.slice(idx + 1) : agent.id
}

export function inferEngineForUiAgent(agent: Pick<Agent, 'id' | 'deviceId' | 'kind' | 'name' | 'executorKind' | 'executorEngine'>): {
  executorKind: BotExecutorKind
  executorEngine: BotExecutorEngine
} {
  if (agent.executorKind && agent.executorEngine) {
    return { executorKind: agent.executorKind, executorEngine: agent.executorEngine }
  }
  const bare = bareIdOf(agent).toLowerCase()
  if (agent.kind === 'super' || bare === 'dsh' || bare === 'chief' || bare === 'ag_chief') {
    return { executorKind: 'dsh-builtin', executorEngine: 'dsh' }
  }
  if (bare === 'claude' || bare.startsWith('claude-') || bare.includes('claude')) {
    return { executorKind: 'local-cli', executorEngine: 'claude' }
  }
  if (bare === 'codex' || bare.startsWith('codex-') || bare.includes('codex')) {
    return { executorKind: 'local-cli', executorEngine: 'codex' }
  }
  if (bare === 'antigravity' || bare.includes('antigravity') || bare === 'agy') {
    return { executorKind: 'acp', executorEngine: 'antigravity' }
  }
  if ((agent.kind as string) === 'acp' || bare.endsWith('-acp')) {
    return { executorKind: 'acp', executorEngine: 'other' }
  }
  return { executorKind: 'local-cli', executorEngine: 'other' }
}

/**
 * Determine if a paired device is a hostable machine (excludes pure phone/web client tokens that have no agents).
 * A freshly paired desktop/server machine with `role === 'device'` and 0 agents IS included so empty state works.
 */
export function isHostableDevice(device: Pick<HubDevice, 'revoked' | 'role' | 'agents'>): boolean {
  if (device.revoked) return false
  if (device.role === 'device') return true
  return Array.isArray(device.agents) && device.agents.length > 0
}

/**
 * Build flat, equal-footed device groups and their Agent options from live devices/agents
 * (and optionally authoritative `/api/v1/bots/:id/executors` candidates when editing an existing Bot).
 */
export function buildEqualExecutorGroups(input: {
  devices: readonly HubDevice[]
  agents: readonly Agent[]
  candidates?: readonly BotExecutorCandidateView[]
  projectDeviceId?: string | null
}): ExecutorPickerModel {
  const { devices, agents, candidates, projectDeviceId } = input
  const externalCandidate = candidates?.find((c) => c.executorKind === 'external-mcp')

  // Index devices
  const devMap = new Map<string, {
    deviceId: string
    name: string
    platform: string
    online: boolean
    isServer: boolean
    agents: ExecutorAgentOption[]
  }>()

  let defaultDshDeviceId: string | null = null

  for (const d of devices) {
    if (!isHostableDevice(d)) continue
    const caps = capabilitiesOf(d)
    const devAgents = agents.filter((a) => a.deviceId === d.id || a.id.startsWith(`${d.id}:`))
    const hasSuper = devAgents.some((a) => a.kind === 'super')
    const isServer = caps.has('server-bot-host') || (hasSuper && !caps.has('local-bot-host') && d.platform === 'linux')
    if (isServer && d.online && !defaultDshDeviceId && (hasSuper || caps.has('server-bot-host'))) {
      defaultDshDeviceId = d.id
    }
    devMap.set(d.id, {
      deviceId: d.id,
      name: d.name || d.id,
      platform: d.platform || 'linux',
      online: d.online,
      isServer,
      agents: [],
    })
  }

  // Fallback defaultDshDeviceId to any online device carrying super / local-bot-host
  if (!defaultDshDeviceId) {
    const superAgent = agents.find((a) => a.kind === 'super' && a.state !== 'offline' && a.deviceId)
    if (superAgent?.deviceId) defaultDshDeviceId = superAgent.deviceId
  }

  if (candidates && candidates.length > 0) {
    // Authoritative candidate mode (Bot Settings > Executor tab)
    for (const c of candidates) {
      if (c.executorKind === 'external-mcp') continue
      if (!c.deviceId) continue // Skip global "not detected on any device" placeholder rows
      let grp = devMap.get(c.deviceId)
      if (!grp) {
        grp = {
          deviceId: c.deviceId,
          name: c.deviceName || c.deviceId,
          platform: c.executionMode === 'server' ? 'linux' : 'macos',
          online: c.online,
          isServer: c.executionMode === 'server',
          agents: [],
        }
        devMap.set(c.deviceId, grp)
      } else if (c.executionMode === 'server') {
        grp.isServer = true
      }

      const matchedUiAgent = agents.find(
        (a) => a.deviceId === c.deviceId && (bareIdOf(a) === c.agentId || (c.executorKind === 'dsh-builtin' && a.kind === 'super')),
      )
      let unavailableReason: ExecutorUnavailableReason | undefined
      if (!c.online) unavailableReason = 'offline'
      else if (!c.enabledInPhase) unavailableReason = 'unverified'
      else if (!c.authReady) unavailableReason = 'needs_login'
      else if (!c.selectable) unavailableReason = 'blocked'

      const label = c.executorKind === 'dsh-builtin'
        ? 'DSH'
        : (matchedUiAgent?.name || executorEngineDisplayName(c.executorEngine, c.executorKind))

      grp.agents.push({
        key: c.key,
        deviceId: c.deviceId,
        deviceName: grp.name,
        agentId: c.agentId || c.executorEngine,
        ...(matchedUiAgent ? { uiAgentId: matchedUiAgent.id } : {}),
        label,
        executionMode: c.executionMode,
        executorKind: c.executorKind,
        executorEngine: c.executorEngine,
        ...(matchedUiAgent?.model ? { modelHint: matchedUiAgent.model } : {}),
        selectable: c.selectable && c.capabilityParity.status !== 'rejected'
          && (c.executorKind === 'dsh-builtin' || c.capabilityParity.status === 'full'),
        isCurrent: c.isCurrent,
        online: c.online,
        ...(unavailableReason ? { unavailableReason } : {}),
        ...(c.loginHint ? { loginHint: c.loginHint } : {}),
        candidate: c,
      })
    }
  } else {
    // Creation mode (BotCreate / ProjectModal): derive options directly from live devices + agents
    for (const grp of devMap.values()) {
      const rawDev = devices.find((d) => d.id === grp.deviceId)
      const caps = capabilitiesOf(rawDev)
      const devAgents = agents.filter((a) => a.deviceId === grp.deviceId || a.id.startsWith(`${grp.deviceId}:`))
      const mode: BotExecutionMode = grp.isServer ? 'server' : 'local'
      const seenKeys = new Set<string>()

      // 1. Built-in DSH if this device hosts super / bot-host / dsh
      const superOrDsh = devAgents.find((a) => a.kind === 'super' || bareIdOf(a) === 'dsh')
      if (superOrDsh || caps.has('server-bot-host') || caps.has('local-bot-host')) {
        const key = `${mode}:dsh:${grp.deviceId}:dsh`
        seenKeys.add(key)
        grp.agents.push({
          key,
          deviceId: grp.deviceId,
          deviceName: grp.name,
          agentId: superOrDsh ? bareIdOf(superOrDsh) : 'dsh',
          ...(superOrDsh ? { uiAgentId: superOrDsh.id } : {}),
          label: 'DSH',
          executionMode: mode,
          executorKind: 'dsh-builtin',
          executorEngine: 'dsh',
          ...(superOrDsh?.model ? { modelHint: superOrDsh.model } : {}),
          selectable: grp.online,
          isCurrent: false,
          online: grp.online,
          ...(!grp.online ? { unavailableReason: 'offline' as const } : {}),
        })
      }

      // 2. Every CLI / ACP execution agent on this device (exclude custom/project server-bots & super)
      for (const ag of devAgents) {
        if (ag.kind === 'super' || ag.kind === 'server-bot') continue
        const bare = bareIdOf(ag)
        if (bare === 'dsh') continue
        const { executorKind, executorEngine } = inferEngineForUiAgent(ag)
        const key = `${mode}:${executorEngine}:${grp.deviceId}:${bare}`
        if (seenKeys.has(key)) continue
        seenKeys.add(key)

        const enabled = ENABLED_CREATE_ENGINES.has(executorEngine)
        const needsLogin = ag.state === 'blocked'
        const agOffline = !grp.online || ag.state === 'offline'
        let unavailableReason: ExecutorUnavailableReason | undefined
        if (!grp.online || agOffline) unavailableReason = 'offline'
        else if (!enabled) unavailableReason = 'unverified'
        else if (needsLogin) unavailableReason = 'needs_login'

        grp.agents.push({
          key,
          deviceId: grp.deviceId,
          deviceName: grp.name,
          agentId: bare,
          uiAgentId: ag.id,
          label: ag.name || executorEngineDisplayName(executorEngine, executorKind),
          executionMode: mode,
          executorKind,
          executorEngine,
          ...(ag.model ? { modelHint: ag.model } : {}),
          selectable: grp.online && !agOffline && !needsLogin && enabled,
          isCurrent: false,
          online: grp.online && !agOffline,
          ...(unavailableReason ? { unavailableReason } : {}),
          ...(ag.loginHint ? { loginHint: ag.loginHint } : {}),
        })
      }
    }
  }

  const sortedDevices: ExecutorDeviceGroup[] = [...devMap.values()]
    .map((g) => ({
      deviceId: g.deviceId,
      name: g.name,
      platform: g.platform,
      online: g.online,
      isServer: g.isServer,
      isProjectDevice: Boolean(projectDeviceId && g.deviceId === projectDeviceId),
      agents: g.agents,
      selectableCount: g.agents.filter((a) => a.selectable || a.isCurrent).length,
    }))
    .sort((a, b) => {
      // Online devices with selectable agents first, server host prioritized, then project device, then offline/empty
      const aHasCur = a.agents.some((x) => x.isCurrent) ? 1 : 0
      const bHasCur = b.agents.some((x) => x.isCurrent) ? 1 : 0
      if (aHasCur !== bHasCur) return bHasCur - aHasCur
      const aReady = a.online && a.selectableCount > 0 ? 1 : 0
      const bReady = b.online && b.selectableCount > 0 ? 1 : 0
      if (aReady !== bReady) return bReady - aReady
      if (a.isServer !== b.isServer) return Number(b.isServer) - Number(a.isServer)
      if (a.isProjectDevice !== b.isProjectDevice) return Number(b.isProjectDevice) - Number(a.isProjectDevice)
      if (a.online !== b.online) return Number(b.online) - Number(a.online)
      return b.selectableCount - a.selectableCount
    })

  return {
    devices: sortedDevices,
    ...(externalCandidate ? { externalCandidate } : {}),
    hasAnySelectable: sortedDevices.some((d) => d.agents.some((a) => a.selectable)),
    defaultDshDeviceId,
  }
}

export interface ExecutorSelection {
  deviceId: string
  agentKey: string | null
}

/** Pick a sensible default selection (current > server DSH > any online selectable > first device empty). */
export function pickDefaultExecutorSelection(
  model: ExecutorPickerModel,
  opts?: { preferDeviceId?: string | null },
): ExecutorSelection {
  for (const dev of model.devices) {
    const cur = dev.agents.find((a) => a.isCurrent)
    if (cur) return { deviceId: dev.deviceId, agentKey: cur.key }
  }
  if (opts?.preferDeviceId) {
    const pref = model.devices.find((d) => d.deviceId === opts.preferDeviceId && d.online)
    const first = pref?.agents.find((a) => a.selectable)
    if (pref && first) return { deviceId: pref.deviceId, agentKey: first.key }
  }
  const serverDev = model.devices.find((d) => d.isServer && d.online && d.agents.some((a) => a.selectable))
  if (serverDev) {
    const dsh = serverDev.agents.find((a) => a.selectable && a.executorKind === 'dsh-builtin')
      ?? serverDev.agents.find((a) => a.selectable)
    if (dsh) return { deviceId: serverDev.deviceId, agentKey: dsh.key }
  }
  for (const dev of model.devices) {
    const first = dev.agents.find((a) => a.selectable)
    if (first) return { deviceId: dev.deviceId, agentKey: first.key }
  }
  return {
    deviceId: model.devices[0]?.deviceId ?? '',
    agentKey: null,
  }
}

/** Resolve the currently selected device & agent objects from a selection state. */
export function resolveExecutorSelection(
  model: ExecutorPickerModel,
  selection: ExecutorSelection,
): {
  device: ExecutorDeviceGroup | undefined
  agent: ExecutorAgentOption | undefined
  isValidForCreate: boolean
} {
  const device = model.devices.find((d) => d.deviceId === selection.deviceId) ?? model.devices[0]
  const agent = device && selection.agentKey
    ? device.agents.find((a) => a.key === selection.agentKey)
    : undefined
  const isValidForCreate = Boolean(device && agent && agent.selectable)
  return { device, agent, isValidForCreate }
}

/** Decide whether custom Bot creation uses legacy `POST /api/v1/bots` (default DSH host) or `POST /api/v1/bots/registry`. */
export function resolveCustomBotCreateStrategy(
  agent: ExecutorAgentOption | undefined,
  defaultDshDeviceId: string | null,
): 'legacy_dsh' | 'registry' {
  if (!agent) return 'legacy_dsh'
  if (agent.executorKind === 'dsh-builtin' && defaultDshDeviceId && agent.deviceId === defaultDshDeviceId) {
    return 'legacy_dsh'
  }
  return 'registry'
}

/** Whether a non-server device warning should be displayed for Chief (advisory only, never blocks). */
export function shouldShowChiefNonServerAdvisory(isChief: boolean, device: ExecutorDeviceGroup | undefined): boolean {
  return Boolean(isChief && device && !device.isServer)
}

/**
 * Filter agents for the compact Scheme A Engine dropdown:
 * hides unverified/locked future dialects (e.g. `Cursor Agent 暂未开放`) unless they are the only entries on that device
 * or currently active, keeping the picker free of non-actionable noise.
 */
export function visibleAgentsForEnginePicker(agents: readonly ExecutorAgentOption[]): ExecutorAgentOption[] {
  const actionable = agents.filter((a) => a.isCurrent || a.unavailableReason !== 'unverified')
  return actionable.length > 0 ? actionable : [...agents]
}

/**
 * Resolve which `(agentId, deviceId)` should be queried via `GET /api/v1/agents/:id/catalog`
 * so switching the draft executor immediately loads the target engine's real model & effort catalogue.
 */
export function resolveBotCatalogTarget(input: {
  draftExecutor: Pick<ExecutorAgentOption, 'deviceId' | 'agentId' | 'uiAgentId' | 'executorKind' | 'isCurrent'> | null
  savedDeviceId?: string | null
  savedAgentId?: string | null
  fallbackBotId?: string | null
  allAgents?: readonly Pick<Agent, 'id' | 'deviceId' | 'kind'>[]
}): { agentId: string | undefined; deviceId: string | null } {
  const { draftExecutor, savedDeviceId, savedAgentId, fallbackBotId, allAgents = [] } = input
  if (draftExecutor) {
    if (draftExecutor.executorKind === 'external-mcp') {
      return { agentId: undefined, deviceId: null }
    }
    if (draftExecutor.executorKind === 'dsh-builtin') {
      // Prefer an actual super/dsh runtime agent on the target device so previewing a switch back
      // from a local CLI to server DSH queries the server DSH catalog directly.
      const hostSuper = allAgents.find(
        (a) => a.kind === 'super' && (a.deviceId === draftExecutor.deviceId || a.id.startsWith(`${draftExecutor.deviceId}:`)),
      )
      const rawId = hostSuper ? bareIdOf(hostSuper) : (draftExecutor.uiAgentId ? bareIdOf({ id: draftExecutor.uiAgentId, deviceId: draftExecutor.deviceId }) : draftExecutor.agentId)
      return {
        agentId: rawId || fallbackBotId || undefined,
        deviceId: draftExecutor.deviceId || null,
      }
    }
    const wire = draftExecutor.uiAgentId
      ? bareIdOf({ id: draftExecutor.uiAgentId, deviceId: draftExecutor.deviceId })
      : draftExecutor.agentId
    return {
      agentId: wire || undefined,
      deviceId: draftExecutor.deviceId || null,
    }
  }
  return {
    agentId: savedAgentId ?? fallbackBotId ?? undefined,
    deviceId: savedDeviceId ?? null,
  }
}

/**
 * Fallback reasoning-effort IDs shown only when the live model catalogue is temporarily unavailable.
 * Matches each engine's real effort vocabulary (`xhigh` for Antigravity & Codex; `max` for Claude/DSH/default).
 */
export function fallbackEffortIdsForEngine(engine?: string | null): readonly string[] {
  const norm = (engine ?? '').trim().toLowerCase()
  if (norm === 'antigravity' || norm === 'codex') {
    return ['low', 'medium', 'high', 'xhigh']
  }
  return ['low', 'medium', 'high', 'max']
}
