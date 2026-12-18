/**
 * Settings > Agents:
 *  - Real model API config (desktop)
 *  - Connected live agents & Bot management (disconnect works for Claude, Codex, and ANY ACP / custom ACP agent)
 *  - Local CLI & ACP scan (22+ built-in ACP agents, collapsible uninstalled list with install/login hints, + Custom ACP modal)
 *  - Session interoperability controls (auto-sync toggle + Codex Desktop ~/.codex mirror toggle with live path diagnostics)
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Cloud, Cpu, Download, MoreHorizontal, PlugZap, Plus, Power, RefreshCw, Server, Settings2, Trash2, Terminal, ArrowLeftRight, ChevronDown } from 'lucide-react'
import { Plug } from '../../ui/icons'
import type { PageProps } from '../../App'
import type { Agent } from '../../data/types'
import { AgentTile, AutoGrowTextarea, BrandIcon, Button, Card, ConfirmDialog, ContextMenu, Overlay, Pill, Segmented, SelectField, StatusLabel, brandOfAgent, cx, type ContextMenuAnchor, type ContextMenuEntry } from '../../ui'
import { Advanced } from './shared'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { parseRouteQuery } from '../../lib/router'
import {
  setupValue,
  type CustomAcpAgentConfig,
  type InteropPrefs,
  type ScanAgent,
  type SetupResult,
  type SshRelayStatus,
} from '../../lib/setup'
import { getHub, useLiveMode, hubClient, useHub, hubKey, stableHubKey } from '../../lib/api'
import { isApiError } from '../../lib/api/client'
import { mcpWireAgentId } from '../../lib/api/mappers'
import {
  deviceSupportsCliScan,
  scanRemoteDeviceAgents,
  setRemoteDeviceEnabledAgents,
} from '../../lib/api/deviceAgents'
import { isMcpEligibleBot } from '../../lib/api/mcp'
import { useMonitor } from '../../lib/api/monitor'
import { collectProjectBotIds, isBot, isBuiltinWorkerBot, isMonitorAgent, isProjectBotAgent, isReporterAgent } from '../../features/chat/botUi'
import { projectsApi } from '../../lib/api/projects'
import { BuiltinBotRulesCard, BuiltinBotRulesModal, BuiltinBotRuleTriggerButton } from '../../features/bots/BuiltinBotRules'
import { BotCircuitBreakerBanner } from '../../features/bots/BotCircuitBreakerBanner'
import { BotExecutorModal } from '../../features/bots/BotExecutorModal'
import { BotSettingsModal, type BotSettingsTab } from '../../features/bots/BotSettingsModal'
import { BotCreate } from '../../features/chat/BotCreate'
import {
  botRegistryIdOf,
  executorEngineDisplayName,
  isBotCircuitOpen,
  listBotRegistry,
  type BotRegistryRecordView,
} from '../../lib/api/botExecutors'
import { clientStream } from '../../lib/api/clientStream'
import type { BuiltinBotKey } from '../../lib/api/builtinBotRules'
import { AgentLoginModal } from '../../features/chat/AgentLoginModal'
import { ImportSessionModal, type ImportSessionLaunchOpts } from '../../features/chat/ImportSession'
import { SshRelayModal } from '../../features/chat/SshRelayForm'
import { recheckAgentAuth, removeCachedBotAgent, useLiveAgents, useLiveDevices, useLiveProjects, useLiveSessions } from '../../features/live/useLive'
import { ensureSnapshot } from '../../features/live/sessionStore'
import { deleteChatScrollPositions } from '../../features/orca-chat/chatScrollMemory'
import { errText } from '../../features/live/errors'
import { useMcpEligibleAgents, useMcpStore } from '../../features/mcp/mcpStore'
import { BotMcpBindingPicker } from '../../components/mcp/BotMcpBindingPicker'
import { ModelConfiguration } from './ModelConfiguration'
import { DigestMemoryCard } from './DigestMemoryCard'
import { PermissionModeTable } from './PermissionModeTable'

function dropBotScrollMemoryForSettings(agentId: string, sessions: readonly { id: string; agentId: string; botId?: string | null }[], agents: readonly { id: string; botId?: string | null; primarySessionId?: string | null }[]): void {
  const curHub = getHub()
  if (!curHub) return
  const sids = sessions.filter((s) => s.botId === agentId || s.agentId === agentId || s.agentId.endsWith(`:${agentId}`)).map((s) => s.id)
  for (const a of agents) if (a.primarySessionId && (a.botId === agentId || a.id === agentId || a.id.endsWith(`:${agentId}`))) sids.push(a.primarySessionId)
  deleteChatScrollPositions(stableHubKey(curHub), sids)
}

export type AgentManageRowInfo =
  | { kindKey: string; action?: undefined }
  | { kindKey: string; action: 'delete' }
  | { kindKey: string; action: 'projectKeeper'; projectId?: string }
  | { kindKey: string; action: 'disconnect'; scope: 'local'; engine: string }
  | { kindKey: string; action: 'disconnect'; scope: 'remote'; engine: string; relayId: string; relayName: string }
  | { kindKey: string; action: 'disconnect'; scope: 'device'; engine: string; deviceId: string; deviceName: string }

export function classifyAgentManageRow(
  a: Pick<Agent, 'id' | 'kind' | 'name' | 'deviceId'> & { role?: string; projectId?: string; deviceName?: string },
  ctx: {
    localDeviceId?: string
    monitorAgentId?: string | null
    projectBotIds?: ReadonlySet<string>
    projectId?: string
    relays?: readonly Pick<SshRelayStatus, 'id' | 'deviceId' | 'displayName'>[]
    rawDeviceMeta?: { transport?: string; capabilities?: unknown } | null
  },
): AgentManageRowInfo {
  if (a.kind === 'super') return { kindKey: 'settings.agents.kind.super' }
  if (a.kind === 'server-bot') {
    if (isBuiltinWorkerBot(a, ctx.monitorAgentId)) return { kindKey: 'settings.agents.kind.serverBot' }
    if (isProjectBotAgent({ ...a, role: a.role ?? '' }, ctx.projectBotIds)) {
      return { kindKey: 'settings.agents.kind.serverBot', action: 'projectKeeper', projectId: ctx.projectId ?? a.projectId }
    }
    return { kindKey: 'settings.agents.kind.serverBot', action: 'delete' }
  }
  const engine = mcpWireAgentId(a)
  const relay = a.deviceId ? ctx.relays?.find((r) => r.deviceId === a.deviceId) : undefined
  const isSshRelay = Boolean(relay || ctx.rawDeviceMeta?.transport === 'ssh-relay')
  if (relay && (a.kind === 'cli' || a.kind === 'device-bot')) {
    return {
      kindKey: 'settings.agents.kind.remoteCli',
      action: 'disconnect',
      scope: 'remote',
      engine,
      relayId: relay.id,
      relayName: relay.displayName,
    }
  }
  const isLocalCli = (a.kind === 'cli' || a.kind === 'device-bot') && !!ctx.localDeviceId && a.deviceId === ctx.localDeviceId && engine !== 'dsh'
  const kindKey = isSshRelay ? 'settings.agents.kind.remoteCli' : `settings.agents.kind.${a.kind}`
  if (isLocalCli) {
    return { kindKey, action: 'disconnect', scope: 'local', engine }
  }
  const canRemoteCliDisconnect =
    (a.kind === 'cli' || a.kind === 'device-bot')
    && Boolean(a.deviceId)
    && engine !== 'dsh'
    && engine !== 'chief'
    && Array.isArray(ctx.rawDeviceMeta?.capabilities)
    && ctx.rawDeviceMeta.capabilities.includes('cli-agent-host')
  if (canRemoteCliDisconnect && a.deviceId) {
    return { kindKey, action: 'disconnect', scope: 'device', engine, deviceId: a.deviceId, deviceName: a.deviceName || a.deviceId }
  }
  return { kindKey }
}

export function isAgentManageRowMcpEligible(
  a: Pick<Agent, 'id' | 'kind' | 'name' | 'deviceId'>,
  eligibleIdSet: ReadonlySet<string>,
  monitorAgentId?: string | null,
): boolean {
  const rawId = mcpWireAgentId(a)
  return (
    isMcpEligibleBot({ id: rawId, kind: a.kind, name: a.name }, { monitorId: monitorAgentId ?? undefined }) &&
    !isBuiltinWorkerBot(a, monitorAgentId) &&
    eligibleIdSet.has(rawId)
  )
}

export function Agents({ go, query }: { go?: PageProps['go']; query?: string }) {
  const t = useT()
  const { toast } = useStore()
  const liveOn = useLiveMode()
  const hub = useHub()
  const liveAgents = useLiveAgents()
  const liveDevices = useLiveDevices()
  const liveProjects = useLiveProjects({ status: 'all', includeStats: false })
  const liveSessions = useLiveSessions()
  const projectBotIds = useMemo(() => collectProjectBotIds(liveProjects.data), [liveProjects.data])
  const projectByBotAgent = useMemo(() => {
    const map = new Map<string, (typeof liveProjects.data)[number]>()
    for (const p of liveProjects.data) {
      if (p.botAgentId) {
        map.set(p.botAgentId, p)
        if (p.botDeviceId) map.set(`${p.botDeviceId}:${p.botAgentId}`, p)
      }
    }
    return map
  }, [liveProjects.data])
  const monitorAgentId = useMonitor().data?.agentId ?? null
  const { agents: eligibleMcpAgents, refresh: refreshEligibleMcp } = useMcpEligibleAgents(monitorAgentId, liveOn)
  const botBindingsByAgent = useMcpStore((s) => s.botBindingsByAgent)
  const eligibleIdSet = useMemo(() => new Set(eligibleMcpAgents.map((x) => x.id)), [eligibleMcpAgents])

  const [mcpTarget, setMcpTarget] = useState<{ id: string; name: string } | null>(null)
  const [execTarget, setExecTarget] = useState<{ id: string; name: string } | null>(null)
  const [editBotTarget, setEditBotTarget] = useState<{ agent: Agent; initialTab: BotSettingsTab; project?: { id: string; name: string } | null } | null>(null)
  const [botCreateOpen, setBotCreateOpen] = useState(false)
  const [botRegistryMap, setBotRegistryMap] = useState<Record<string, BotRegistryRecordView>>({})
  const [ruleModalBot, setRuleModalBot] = useState<BuiltinBotKey | null>(null)
  const [loginTargetId, setLoginTargetId] = useState<string | null>(null)
  const [recheckBusyId, setRecheckBusyId] = useState<string | null>(null)
  const [importOpen, setImportOpen] = useState(false)
  const [importLaunch, setImportLaunch] = useState<ImportSessionLaunchOpts>({})
  const [remoteOpen, setRemoteOpen] = useState(false)
  const [savedSelectedIds, setSavedSelectedIds] = useState<string[]>([])

  const [scan, setScan] = useState<ScanAgent[]>([])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [manageBusy, setManageBusy] = useState(false)
  const [botDeleteTarget, setBotDeleteTarget] = useState<{ id: string; name: string; deviceId?: string; agentId: string; hostAgentId?: string | null } | null>(null)
  const [disableKeeperTarget, setDisableKeeperTarget] = useState<{ projectId: string; name: string } | null>(null)
  const [disconnectTarget, setDisconnectTarget] = useState<
    | { scope: 'local'; name: string; engine: string }
    | { scope: 'remote'; name: string; engine: string; relayId: string; relayName: string }
    | { scope: 'device'; name: string; engine: string; deviceId: string; deviceName: string }
    | null
  >(null)
  const [relays, setRelays] = useState<SshRelayStatus[]>([])
  const [localDeviceId, setLocalDeviceId] = useState<string | undefined>(undefined)
  const [scanDeviceKey, setScanDeviceKey] = useState<string>(() => (typeof window !== 'undefined' && window.aaSetup ? '__local__' : ''))
  const [scanCliHome, setScanCliHome] = useState<string | undefined>(undefined)
  const [showAbsent, setShowAbsent] = useState(false)

  // Custom ACP modal state
  const [customOpen, setCustomOpen] = useState(false)
  const [customForm, setCustomForm] = useState({ id: '', name: '', command: '', args: 'acp', envText: '', loginHint: '' })
  const [customErr, setCustomErr] = useState('')
  const [customBusy, setCustomBusy] = useState(false)
  const [customDeleteId, setCustomDeleteId] = useState<string | null>(null)

  // Session interop preferences state
  const [interop, setInterop] = useState<InteropPrefs | null>(null)
  const [interopBusy, setInteropBusy] = useState(false)
  const [rowMenu, setRowMenu] = useState<{ title: string; anchor: ContextMenuAnchor | null; items: ContextMenuEntry[] } | null>(null)
  const [digestSyncTick, setDigestSyncTick] = useState(0)

  const scanTargets = useMemo(() => {
    const out: Array<{ key: string; kind: 'local' | 'remote'; deviceId?: string; label: string }> = []
    if (typeof window !== 'undefined' && window.aaSetup) {
      out.push({ key: '__local__', kind: 'local', ...(localDeviceId ? { deviceId: localDeviceId } : {}), label: t('settings.dev.thisDevice') })
    }
    if (liveOn) {
      for (const d of liveDevices.raw) {
        if (!d.online || d.revoked) continue
        if (localDeviceId && d.id === localDeviceId) continue
        if (!deviceSupportsCliScan(d)) continue
        out.push({ key: `remote:${d.id}`, kind: 'remote', deviceId: d.id, label: d.name || d.id })
      }
    }
    return out
  }, [liveOn, liveDevices.raw, localDeviceId, t])

  const activeScanTarget = useMemo(
    () => scanTargets.find((x) => x.key === scanDeviceKey) ?? scanTargets[0],
    [scanTargets, scanDeviceKey],
  )

  const refresh = useCallback(async (force = false) => {
    const target = activeScanTarget
    if (!target) return
    setError('')
    setScanCliHome(undefined)
    try {
      if (target.kind === 'local') {
        if (!window.aaSetup) return
        const setupExt = window.aaSetup as typeof window.aaSetup & {
          scanAgents: (input?: { force?: boolean }) => Promise<SetupResult<ScanAgent[]>>
        }
        const list = await setupValue(force ? setupExt.scanAgents({ force: true }) : window.aaSetup.scanAgents())
        setScan(list)
        setSavedSelectedIds(list.filter((a) => a.selected).map((a) => a.id))
      } else if (target.deviceId) {
        const res = await scanRemoteDeviceAgents(target.deviceId, { force, includeMissing: true })
        const list = res.agents ?? []
        setScan(list)
        setSavedSelectedIds(list.filter((a) => a.selected).map((a) => a.id))
        if (res.cliHomeDir) setScanCliHome(res.cliHomeDir)
      }
    } catch (e) {
      setError(isApiError(e) ? errText(t, e.code, e.details, e.message) : t('chat.init.failed'))
    }
  }, [activeScanTarget, t])
  const refreshInterop = async () => {
    if (!window.aaSetup?.getInteropPrefs) return
    try {
      setInterop(await setupValue(window.aaSetup.getInteropPrefs()))
    } catch { /* ignore */ }
  }

  const refreshRelays = useCallback(async () => {
    if (!window.aaRemote) return
    try {
      setRelays(await setupValue(window.aaRemote.list()))
    } catch { /* ignore */ }
  }, [])

  const refreshBotRegistry = useCallback(async () => {
    if (!liveOn) {
      setBotRegistryMap({})
      return
    }
    try {
      const res = await listBotRegistry()
      const next: Record<string, BotRegistryRecordView> = {}
      for (const b of res.bots ?? []) next[b.id] = b
      setBotRegistryMap(next)
    } catch { /* older hub without bot registry */ }
  }, [liveOn])

  useEffect(() => {
    void refreshBotRegistry()
    if (!liveOn) return
    return clientStream().subscribeBots(() => {
      void refreshBotRegistry()
    })
  }, [liveOn, refreshBotRegistry])

  useEffect(() => {
    void refresh()
    void refreshInterop()
    void refreshRelays()
  }, [refresh, refreshRelays])

  const devicesSig = useMemo(
    () => liveDevices.raw.map((d) => `${d.id}:${d.revoked ? 'r' : 'a'}:${d.online ? '1' : '0'}`).join(','),
    [liveDevices.raw],
  )
  useEffect(() => {
    void refreshRelays()
  }, [devicesSig, refreshRelays])

  useEffect(() => {
    if (!window.aaSetup) return
    let alive = true
    const setupExt = window.aaSetup as typeof window.aaSetup & {
      onAgentsUpdated?: (cb: (evt: { agents?: ScanAgent[]; scannedAt?: number | null; scanning?: boolean }) => void) => () => void
    }
    const unsub = setupExt.onAgentsUpdated?.((evt) => {
      if (!alive || !Array.isArray(evt?.agents)) return
      if (activeScanTarget?.kind !== 'local') return
      setScan(evt.agents)
      setSavedSelectedIds(evt.agents.filter((a) => a.selected).map((a) => a.id))
    })
    void window.aaSetup.status().then((r) => {
      if (!alive || !r.ok) return
      if (r.value.deviceId) setLocalDeviceId(r.value.deviceId)
      if (activeScanTarget?.kind === 'local' && Array.isArray(r.value.agents) && r.value.agents.length > 0) {
        setScan((prev) => (prev.length > 0 ? prev : r.value.agents!))
        setSavedSelectedIds((prev) => (prev.length > 0 ? prev : r.value.agents!.filter((a) => a.selected).map((a) => a.id)))
      }
    }).catch(() => undefined)
    return () => { alive = false; unsub?.() }
  }, [activeScanTarget?.kind])

  const installedScan = useMemo(() => scan.filter((a) => a.installed || a.custom), [scan])
  const absentScan = useMemo(() => scan.filter((a) => !a.installed && !a.custom), [scan])

  const enable = async () => {
    const target = activeScanTarget
    if (!target || busy) return
    setBusy(true); setError('')
    try {
      const prevSet = new Set(savedSelectedIds)
      const ids = scan.filter((a) => a.installed && a.selected).map((a) => a.id)
      const newlyAdded = ids.filter((id) => !prevSet.has(id))
      if (target.kind === 'local') {
        if (!window.aaSetup) return
        await setupValue(window.aaSetup.enableAgents({ ids }))
      } else if (target.deviceId) {
        await setRemoteDeviceEnabledAgents(target.deviceId, { ids })
      }
      await refresh(true)
      await Promise.all([liveDevices.refresh().catch(() => undefined), liveAgents.refresh().catch(() => undefined)])
      toast(t('first.agents.connected', { n: ids.length }), { tone: 'ok' })
      if (liveOn && newlyAdded.length > 0) {
        const devId = target.kind === 'local' ? localDeviceId : target.deviceId
        setImportLaunch({
          ...(devId ? { deviceId: devId } : {}),
          ...(newlyAdded.length === 1 ? { agentId: newlyAdded[0] } : {}),
          afterAgentConnect: true,
        })
        setImportOpen(true)
      }
    } catch (e) {
      setError(isApiError(e) ? errText(t, e.code, e.details, e.message) : t('chat.init.failed'))
    } finally {
      setBusy(false)
    }
  }

  const confirmDeleteBot = async () => {
    const target = botDeleteTarget
    if (!target || manageBusy) return
    setManageBusy(true)
    try {
      const sendDeviceId = Boolean(target.deviceId) && (!target.hostAgentId || target.hostAgentId === target.agentId)
      await hubClient.delete(`/api/v1/bots/${encodeURIComponent(target.agentId)}`, {
        query: sendDeviceId && target.deviceId ? { deviceId: target.deviceId } : undefined,
        timeoutMs: 45_000,
      })
      toast(t('chat.bot.deleted'))
      setBotDeleteTarget(null)
      removeCachedBotAgent(target.agentId, target.deviceId)
      dropBotScrollMemoryForSettings(target.agentId, liveSessions.data, liveAgents.data)
      await Promise.all([liveAgents.refresh(), liveSessions.refresh()])
      void refreshEligibleMcp()
    } catch (e) {
      toast(isApiError(e) ? errText(t, e.code, e.details, e.message) : errText(t, 'E_INTERNAL'), { tone: 'danger' })
    } finally {
      setManageBusy(false)
    }
  }

  const confirmDisconnect = async () => {
    const target = disconnectTarget
    if (!target || manageBusy) return
    setManageBusy(true)
    try {
      if (target.scope === 'remote') {
        if (!window.aaRemote) { toast(t('chat.agent.disconnect.unavailable'), { tone: 'danger' }); return }
        let res: SshRelayStatus | undefined
        if (window.aaRemote.disconnectAgent) {
          res = await setupValue(window.aaRemote.disconnectAgent({ id: target.relayId, agentId: target.engine }))
        } else {
          const cur = relays.find((r) => r.id === target.relayId)
          const nextAgents = (cur?.agents ?? []).filter((id) => id !== target.engine)
          res = await setupValue(window.aaRemote.update({ id: target.relayId, patch: { agents: nextAgents } }))
          if (cur && (cur.state === 'online' || cur.state === 'connecting')) {
            res = await setupValue(window.aaRemote.connect({ id: target.relayId }))
          }
        }
        toast(
          res?.state === 'online'
            ? t('chat.agent.disconnected')
            : t('settings.relay.agentRemovedOffline', { name: target.name, host: target.relayName }),
        )
        setDisconnectTarget(null)
        await Promise.all([refreshRelays(), liveAgents.refresh(), liveDevices.refresh()])
      } else if (target.scope === 'device') {
        await setRemoteDeviceEnabledAgents(target.deviceId, { remove: [target.engine] })
        toast(t('chat.agent.disconnected'))
        setDisconnectTarget(null)
        await Promise.all([refresh(true), liveAgents.refresh(), liveDevices.refresh()])
      } else {
        if (!window.aaSetup) { toast(t('chat.agent.disconnect.unavailable'), { tone: 'danger' }); return }
        await setupValue(window.aaSetup.disconnectAgent({ id: target.engine }))
        toast(t('chat.agent.disconnected'))
        setDisconnectTarget(null)
        await refresh()
        await liveAgents.refresh()
      }
    } catch (e) {
      toast(isApiError(e) ? errText(t, e.code, e.details, e.message) : errText(t, e instanceof Error && /^E_/.test(e.message) ? e.message : 'E_INTERNAL'), { tone: 'danger' })
    } finally {
      setManageBusy(false)
    }
  }

  const saveCustomAcp = async () => {
    if (!window.aaSetup?.saveCustomAcp || customBusy) return
    setCustomBusy(true)
    setCustomErr('')
    try {
      const env: Record<string, string> = {}
      for (const rawLine of customForm.envText.split(/\r?\n/)) {
        const line = rawLine.trim()
        if (!line) continue
        const eq = line.indexOf('=')
        if (eq <= 0) { setCustomErr(t('settings.acp.custom.envInvalid')); setCustomBusy(false); return }
        env[line.slice(0, eq).trim()] = line.slice(eq + 1)
      }
      const args = customForm.args.trim() ? customForm.args.trim().split(/\s+/) : []
      const payload: CustomAcpAgentConfig = {
        id: customForm.id.trim().toLowerCase(),
        name: customForm.name.trim(),
        command: customForm.command.trim(),
        args,
        ...(Object.keys(env).length > 0 ? { env } : {}),
        ...(customForm.loginHint.trim() ? { loginHint: customForm.loginHint.trim() } : {}),
      }
      const res = await setupValue(window.aaSetup.saveCustomAcp(payload))
      setScan(res.agents)
      setCustomOpen(false)
      setCustomForm({ id: '', name: '', command: '', args: 'acp', envText: '', loginHint: '' })
      toast(t('settings.acp.custom.saved'), { tone: 'ok' })
    } catch (e) {
      setCustomErr(e instanceof Error ? e.message : t('chat.init.failed'))
    } finally {
      setCustomBusy(false)
    }
  }

  const confirmDeleteCustom = async () => {
    if (!customDeleteId || !window.aaSetup?.deleteCustomAcp) return
    try {
      const res = await setupValue(window.aaSetup.deleteCustomAcp({ id: customDeleteId }))
      setScan(res.agents)
      setCustomDeleteId(null)
      await liveAgents.refresh()
      toast(t('settings.acp.custom.deleted'), { tone: 'ok' })
    } catch (e) {
      toast(e instanceof Error ? e.message : t('chat.init.failed'), { tone: 'danger' })
    }
  }

  const updateInterop = async (patch: { autoSync?: boolean; mirrorCodexToDesktop?: boolean }) => {
    if (!window.aaSetup?.setInteropPrefs || interopBusy) return
    setInteropBusy(true)
    try {
      const next = await setupValue(window.aaSetup.setInteropPrefs(patch))
      setInterop(next)
      toast(t('settings.saved'), { tone: 'ok' })
    } catch (e) {
      toast(e instanceof Error ? e.message : t('chat.init.failed'), { tone: 'danger' })
    } finally {
      setInteropBusy(false)
    }
  }

  const loginTargetAgent = useMemo(
    () => (loginTargetId ? liveAgents.data.find((x) => x.id === loginTargetId) ?? null : null),
    [liveAgents.data, loginTargetId],
  )
  const loginTargetDeviceOnline = useMemo(() => {
    if (!loginTargetAgent) return false
    const dev = loginTargetAgent.deviceId ? liveDevices.data.find((d) => d.id === loginTargetAgent.deviceId) : undefined
    return dev ? dev.state !== 'offline' : loginTargetAgent.state !== 'offline'
  }, [liveDevices.data, loginTargetAgent])

  const handleRecheckConnectedAgent = useCallback(async (a: Agent) => {
    if (!a.deviceId || recheckBusyId) return
    setRecheckBusyId(a.id)
    try {
      const res = await recheckAgentAuth(a.id, a.deviceId)
      await liveAgents.refresh().catch(() => undefined)
      if (res.agent?.state === 'ready') {
        toast(t('cx.login.ready', { name: a.name }), { tone: 'ok' })
      } else {
        toast(t('cx.login.stillNeeded', { name: a.name }))
      }
    } catch (err) {
      toast(isApiError(err) ? errText(t, err.code, undefined, err.message) : errText(t, 'E_NETWORK'), { tone: 'danger' })
    } finally {
      setRecheckBusyId(null)
    }
  }, [liveAgents, recheckBusyId, t, toast])

  const rawDeviceById = useMemo(() => new Map(liveDevices.raw.map((d) => [d.id, d])), [liveDevices.raw])

  const confirmDisableKeeper = async () => {
    const target = disableKeeperTarget
    if (!target || manageBusy) return
    setManageBusy(true)
    try {
      await projectsApi.configureBot(target.projectId, { enabled: false })
      toast(t('chat.ctx.disableKeeperDone'), { tone: 'ok' })
      setDisableKeeperTarget(null)
      await Promise.all([liveProjects.refresh(), liveAgents.refresh(), liveSessions.refresh()])
    } catch (e) {
      toast(isApiError(e) ? errText(t, e.code, e.details, e.message) : errText(t, 'E_INTERNAL'), { tone: 'danger' })
    } finally {
      setManageBusy(false)
    }
  }

  const manageRow = (a: (typeof liveAgents.data)[number]) => {
    const rawId = mcpWireAgentId(a)
    const ownerProject = (a.projectId ? liveProjects.data.find((p) => p.id === a.projectId) : undefined)
      ?? projectByBotAgent.get(a.id)
      ?? projectByBotAgent.get(rawId)
    return classifyAgentManageRow(a, {
      localDeviceId,
      monitorAgentId,
      projectBotIds,
      projectId: ownerProject?.id,
      relays,
      rawDeviceMeta: a.deviceId ? rawDeviceById.get(a.deviceId)?.meta : undefined,
    })
  }

  const hasLocalSetup = Boolean(window.aaSetup)
  const hasCliScanTab = hasLocalSetup || scanTargets.length > 0
  const initialQueryTab = (() => {
    const tab = parseRouteQuery(query).get('tab')
    if (tab === 'model' || tab === 'connected' || (tab === 'local' && hasCliScanTab)) return tab
    return null
  })()
  const [subTab, setSubTab] = useState<'connected' | 'model' | 'local'>(() => initialQueryTab ?? (liveOn ? 'connected' : 'model'))
  useEffect(() => {
    const tab = parseRouteQuery(query).get('tab')
    if (tab === 'model' || tab === 'connected') setSubTab(tab)
    else if (tab === 'local' && hasCliScanTab) setSubTab('local')
  }, [query, hasCliScanTab])
  const activeSubTab = !hasCliScanTab && subTab === 'local' ? 'connected' : subTab
  const subTabOptions: { value: 'connected' | 'model' | 'local'; label: string }[] = [
    {
      value: 'connected',
      label: liveOn && liveAgents.data.length > 0
        ? t('settings.agents.tab.connected', { n: liveAgents.data.length })
        : t('settings.agents.tab.connectedPlain'),
    },
    { value: 'model', label: t('settings.agents.tab.model') },
    ...(hasCliScanTab ? [{ value: 'local' as const, label: t('settings.agents.tab.local') }] : []),
  ]

  return (
    <div className="settings-stack">
      <div className="settings-subtabs">
        <Segmented<'connected' | 'model' | 'local'>
          label={t('settings.agents.tabs')}
          value={activeSubTab}
          onChange={setSubTab}
          options={subTabOptions}
        />
      </div>

      {activeSubTab === 'model' && (
        <>
          <ModelConfiguration go={go} onConfigured={() => setDigestSyncTick((v) => v + 1)} />
          {liveOn && (
            <Card className="settings-card">
              <Advanced title={t('settings.digest.advFold')}>
                <DigestMemoryCard refreshKey={digestSyncTick} />
              </Advanced>
            </Card>
          )}
        </>
      )}

      {activeSubTab === 'connected' && (liveOn ? (() => {
        const userBots = liveAgents.data.filter((a) => isBot(a) && a.botStatus !== 'deleted' && !isBuiltinWorkerBot(a, monitorAgentId))
        const workEngines = liveAgents.data.filter((a) => !isBot(a))
        const systemBots = liveAgents.data.filter((a) => isBot(a) && isBuiltinWorkerBot(a, monitorAgentId))

        const openBotConfig = (a: Agent) => {
          const rawId = mcpWireAgentId(a)
          const ownerProject = (a.projectId ? liveProjects.data.find((p) => p.id === a.projectId) : undefined)
            ?? projectByBotAgent.get(a.id)
            ?? projectByBotAgent.get(rawId)
          setEditBotTarget({
            agent: a,
            initialTab: 'runtime',
            project: ownerProject ? { id: ownerProject.id, name: ownerProject.name } : null,
          })
        }

        const openBotOverflow = (a: Agent, anchor: ContextMenuAnchor) => {
          const row = manageRow(a)
          const rawId = mcpWireAgentId(a)
          const items: ContextMenuEntry[] = []
          if (row.action === 'projectKeeper') {
            if (go && row.projectId) {
              items.push({
                id: 'project-settings',
                label: t('projects.menu.settings'),
                icon: <Settings2 size={14} aria-hidden />,
                onSelect: () => go('chat', `prj~${row.projectId}`),
              })
            }
            if (row.projectId) {
              items.push({
                id: 'disable-keeper',
                label: t('chat.ctx.disableKeeper'),
                icon: <Power size={14} aria-hidden />,
                danger: true,
                onSelect: () => setDisableKeeperTarget({ projectId: row.projectId!, name: a.name }),
              })
            }
          }
          if (row.action === 'delete') {
            items.push({
              id: 'delete-bot',
              label: t('chat.bot.delete'),
              icon: <Trash2 size={14} aria-hidden />,
              danger: true,
              onSelect: () => setBotDeleteTarget({ id: a.id, name: a.name, ...(a.deviceId ? { deviceId: a.deviceId } : {}), agentId: a.botId || rawId, ...(a.hostAgentId !== undefined ? { hostAgentId: a.hostAgentId } : {}) }),
            })
          }
          if (items.length > 0) {
            setRowMenu({ title: a.name, anchor, items })
          }
        }

        return (
        <>
        <Card className="settings-card">
          <div className="row between gap-3 wrap">
            <div className="row gap-2">
              <h3>{t('settings.agents.section.bots')}</h3>
              {liveAgents.loading && <span className="settings-hint">{t('common.loading')}</span>}
            </div>
            {go && (
              <Button size="sm" variant="primary" icon={Plus} onClick={() => setBotCreateOpen(true)}>
                {t('chat.bots.createBotTitle')}
              </Button>
            )}
          </div>
          {!liveAgents.loading && userBots.length === 0 && <p className="settings-hint">{t('settings.agents.manage.empty')}</p>}
          {userBots.map((a) => {
            const row = manageRow(a)
            const rawId = mcpWireAgentId(a)
            const botRegId = a.kind === 'super' ? 'chief' : rawId
            const botReg = botRegistryMap[botRegId]
            const breakerOpen = isBotCircuitOpen(botReg)
            const hostText = a.deviceName || (botReg?.executionMode === 'local' ? t('settings.botExec.mode.localShort') : t('settings.botExec.mode.serverShort'))
            const engineText = botReg
              ? (botReg.executorKind === 'dsh-builtin'
                ? t('botExecPicker.builtinEngine')
                : executorEngineDisplayName(botReg.executorEngine, botReg.executorKind))
              : ''
            const hasOverflow = row.action === 'delete' || (row.action === 'projectKeeper' && Boolean(row.projectId))
            return (
              <div key={a.id} className="stack gap-2">
                <div className="settings-agent-manage">
                  <AgentTile agent={a} />
                  <span className="grow stack gap-1" style={{ minWidth: 0 }}>
                    <span className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                      <span className="clamp-1">{a.name}</span>
                      {(botReg?.status === 'disabled' || a.botStatus === 'disabled') && (
                        <Pill tone="warn">{t('botSettings.badge.disabled')}</Pill>
                      )}
                      {breakerOpen && <Pill tone="danger">{t('settings.botExec.badge.breakerOpen')}</Pill>}
                      {a.awaitingModel && <Pill tone="warn">{t('status.agent.awaitingModel')}</Pill>}
                    </span>
                    <span className="settings-meta-chips">
                      {hostText && <span className="settings-meta-chip">{hostText}</span>}
                      {engineText && <span className="settings-meta-chip">{engineText}</span>}
                    </span>
                  </span>
                  <div className="row gap-1" style={{ flexShrink: 0 }}>
                    <Button
                      variant="secondary"
                      size="sm"
                      data-testid={`settings-bot-edit-btn-${botRegId}`}
                      onClick={() => openBotConfig(a)}
                    >
                      {t('wb.info.configureBtn')}
                    </Button>
                    {hasOverflow && (
                      <Button
                        variant="ghost"
                        size="sm"
                        icon={MoreHorizontal}
                        aria-label={t('common.more')}
                        disabled={manageBusy}
                        onClick={(ev) => {
                          const rect = ev.currentTarget.getBoundingClientRect()
                          openBotOverflow(a, { kind: 'point', x: rect.right, y: rect.bottom + 4 })
                        }}
                      />
                    )}
                  </div>
                </div>
                {breakerOpen && botReg && (
                  <BotCircuitBreakerBanner
                    bot={botReg}
                    compact
                    onFallbackDone={() => {
                      void refreshBotRegistry()
                      void liveAgents.refresh()
                    }}
                    onOpenExecutors={() => setExecTarget({ id: botRegId, name: a.name })}
                  />
                )}
              </div>
            )
          })}
          {systemBots.length > 0 && (
            <div className="stack gap-2" style={{ marginTop: 12, paddingTop: 12, borderTop: '1px solid var(--line)' }}>
              <span className="settings-hint">{t('settings.agents.section.systemBots')}</span>
              {systemBots.map((a) => {
                const botRegId = botRegistryIdOf(a)
                const botReg = botRegistryMap[botRegId]
                const breakerOpen = isBotCircuitOpen(botReg)
                const followsChief = botReg?.followChiefConfig ?? a.followChiefConfig === true
                const hostText = a.deviceName || (botReg?.executionMode === 'local' ? t('settings.botExec.mode.localShort') : t('settings.botExec.mode.serverShort'))
                const engineKind = botReg?.executorKind ?? a.executorKind
                const engineVal = botReg?.executorEngine ?? a.executorEngine
                const engineText = engineKind
                  ? (engineKind === 'dsh-builtin'
                    ? t('botExecPicker.builtinEngine')
                    : executorEngineDisplayName(engineVal, engineKind))
                  : ''
                const modelText = (botReg?.model || a.preferences?.model || '').trim()
                const builtinRuleKey: BuiltinBotKey | null = isMonitorAgent(a, monitorAgentId)
                  ? 'monitor'
                  : isReporterAgent(a)
                    ? 'reporter'
                    : null
                return (
                  <div key={a.id} className="stack gap-2">
                    <div className="settings-agent-manage">
                      <AgentTile agent={a} />
                      <span className="grow stack gap-1" style={{ minWidth: 0 }}>
                        <span className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                          <span className="clamp-1">{a.name}</span>
                          {followsChief && <Pill>{t('settings.botExec.followChief.badge')}</Pill>}
                          {breakerOpen && <Pill tone="danger">{t('settings.botExec.badge.breakerOpen')}</Pill>}
                        </span>
                        <span className="settings-meta-chips">
                          {hostText && <span className="settings-meta-chip">{hostText}</span>}
                          {engineText && <span className="settings-meta-chip">{engineText}</span>}
                          {modelText && modelText !== 'dsh-default' && <span className="settings-meta-chip">{modelText}</span>}
                        </span>
                      </span>
                      <div className="row gap-1" style={{ flexShrink: 0 }}>
                        {builtinRuleKey && (
                          <BuiltinBotRuleTriggerButton
                            botKey={builtinRuleKey}
                            onClick={() => setRuleModalBot(builtinRuleKey)}
                          />
                        )}
                        <Button
                          variant="secondary"
                          size="sm"
                          data-testid={`settings-bot-executor-btn-${botRegId}`}
                          onClick={() => openBotConfig(a)}
                        >
                          {t('wb.info.configureBtn')}
                        </Button>
                      </div>
                    </div>
                    {breakerOpen && botReg && (
                      <BotCircuitBreakerBanner
                        bot={botReg}
                        compact
                        onFallbackDone={() => {
                          void refreshBotRegistry()
                          void liveAgents.refresh()
                        }}
                        onOpenExecutors={() => setExecTarget({ id: botRegId, name: a.name })}
                      />
                    )}
                  </div>
                )
              })}
            </div>
          )}
        </Card>

        <Card className="settings-card">
          <div className="row between gap-3 wrap">
            <h3>{t('settings.agents.section.engines')}</h3>
            <div className="row gap-2 wrap">
              {window.aaRemote && (
                <Button size="sm" variant="secondary" icon={Server} onClick={() => setRemoteOpen(true)}>
                  {t('settings.agents.addRemote')}
                </Button>
              )}
            </div>
          </div>
          {workEngines.length === 0 ? (
            <p className="settings-hint">{t('settings.agents.manage.empty')}</p>
          ) : workEngines.map((a) => {
            const row = manageRow(a)
            const rawId = mcpWireAgentId(a)
            const mcpEligible = isAgentManageRowMcpEligible(a, eligibleIdSet, monitorAgentId)
            const boundCount = botBindingsByAgent[rawId]?.filter((b) => b.enabled).length ?? 0
            const dev = a.deviceId ? liveDevices.data.find((d) => d.id === a.deviceId) : undefined
            const deviceState = dev ? dev.state : (a.state === 'offline' ? 'offline' : 'online')
            return (
              <div key={a.id} className="settings-agent-manage">
                <AgentTile agent={a} />
                <span className="grow stack gap-1" style={{ minWidth: 0 }}>
                  <span className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                    <span className="clamp-1">{a.name}</span>
                    {a.needsLogin ? (
                      <Pill tone="warn">{t('status.agent.needsLogin')}</Pill>
                    ) : (
                      <StatusLabel state={a.state === 'offline' ? 'offline' : deviceState} kind="device" />
                    )}
                  </span>
                  {(a.deviceName ?? a.deviceId) && (
                    <span className="settings-meta-chips">
                      <span className="settings-meta-chip">{a.deviceName ?? a.deviceId}</span>
                    </span>
                  )}
                </span>
                <div className="row gap-1 wrap" style={{ flexShrink: 0 }}>
                  {a.needsLogin && a.deviceId && deviceState !== 'offline' && (
                    <>
                      <Button variant="primary" size="sm" icon={Terminal} onClick={() => setLoginTargetId(a.id)}>
                        {t('cx.login.openTerminal')}
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        icon={RefreshCw}
                        disabled={recheckBusyId === a.id}
                        onClick={() => void handleRecheckConnectedAgent(a)}
                      >
                        {recheckBusyId === a.id ? t('cx.login.rechecking') : t('cx.login.recheck')}
                      </Button>
                    </>
                  )}
                  {mcpEligible && (
                    <Button variant="ghost" size="sm" icon={Plug} onClick={() => setMcpTarget({ id: rawId, name: a.name })}>
                      {boundCount > 0 ? t('settings.agents.mcpCount', { n: boundCount }) : t('settings.agents.mcp')}
                    </Button>
                  )}
                  {row.action === 'disconnect' && (
                    <Button variant="ghost" size="sm" icon={PlugZap} disabled={manageBusy}
                      onClick={() => setDisconnectTarget(
                        row.scope === 'remote'
                          ? { scope: 'remote', name: a.name, engine: row.engine, relayId: row.relayId, relayName: row.relayName }
                          : row.scope === 'device'
                            ? { scope: 'device', name: a.name, engine: row.engine, deviceId: row.deviceId, deviceName: row.deviceName }
                            : { scope: 'local', name: a.name, engine: row.engine },
                      )}>
                      {t('chat.agent.disconnect')}
                    </Button>
                  )}
                </div>
              </div>
            )
          })}
        </Card>

        <Card className="settings-card">
          <Advanced title={t('settings.agents.advFold')}>
            <div className="stack gap-4">
              <div className="row gap-2 wrap">
                <Button size="sm" variant="secondary" icon={Download} onClick={() => setImportOpen(true)}>
                  {t('settings.agents.importSessions')}
                </Button>
              </div>
              <BuiltinBotRulesCard />
              {!hasLocalSetup && <PermissionModeTable />}
            </div>
          </Advanced>
        </Card>
        </>
        )
      })() : (
        <div className="settings-banner">
          <div className="grow stack gap-1">
            <strong>{t('settings.agents.offline.title')}</strong>
            <p className="settings-hint">{t('settings.agents.offline.body')}</p>
          </div>
          {go && <Button size="sm" icon={Cloud} onClick={() => go('settings', 'server')}>{t('settings.notif.offline.action')}</Button>}
        </div>
      ))}

      {activeSubTab === 'local' && activeScanTarget && (
        <>
        <Card className="settings-card">
          <div className="row between gap-3 wrap">
            <h3>{t('chat.init.title')}</h3>
            <div className="row gap-2 wrap">
              {activeScanTarget.kind === 'local' && window.aaSetup?.saveCustomAcp && (
                <Button size="sm" variant="ghost" icon={Plus} disabled={busy} onClick={() => { setCustomErr(''); setCustomOpen(true) }}>
                  {t('settings.acp.custom.add')}
                </Button>
              )}
              <Button size="sm" variant="ghost" icon={RefreshCw} disabled={busy} onClick={() => void refresh(true)}>
                {t('first.agents.scan')}
              </Button>
            </div>
          </div>
          {scanTargets.length > 1 && (
            <div className="stack gap-1" style={{ maxWidth: 340 }}>
              <span className="field-label">{t('chat.bot.addAgent.targetDevice')}</span>
              <SelectField
                id="settings-agent-scan-target"
                value={activeScanTarget.key}
                disabled={busy}
                ariaLabel={t('chat.bot.addAgent.targetDevice')}
                sheetTitle={t('chat.bot.addAgent.targetDevice')}
                options={scanTargets.map((item) => ({ value: item.key, label: item.label }))}
                onChange={(v) => setScanDeviceKey(v)}
              />
            </div>
          )}
          <p className="settings-hint">
            {activeScanTarget.kind === 'remote' && installedScan.length === 0 && scanCliHome
              ? t('devicesModal.remoteEmptyHint', { home: scanCliHome })
              : t('chat.init.hint')}
          </p>

          <div className="settings-cli-list">
            {installedScan.map((a) => {
              const dshLocked = a.id === 'dsh' && a.configured && !!a.selected
              const brand = brandOfAgent({ id: a.id, name: a.name, kind: 'cli' })
              return (
                <div key={a.id} className={cx('settings-cli-row', !a.installed && 'is-absent')} style={{ gap: 10 }}>
                  <label className="row grow gap-2" style={{ alignItems: 'center', minWidth: 0, cursor: a.installed ? 'pointer' : 'default' }}>
                    <input
                      type="checkbox"
                      checked={!!a.selected}
                      disabled={!a.installed || busy || dshLocked}
                      onChange={(e) => setScan((s) => s.map((x) => x.id === a.id ? { ...x, selected: e.target.checked } : x))}
                    />
                    <span className="row" style={{ width: 18, height: 18, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }} aria-hidden>
                      {brand ? <BrandIcon brand={brand} size={16} /> : <Terminal size={15} />}
                    </span>
                    <span className="grow stack" style={{ minWidth: 0 }}>
                      <span className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                        <span className="clamp-1">{a.name}{a.version ? ` ${a.version}` : ''}</span>
                        {a.transport === 'acp' && <Pill>ACP</Pill>}
                        {a.custom && <Pill tone="accent">{t('settings.acp.custom.badge')}</Pill>}
                      </span>
                      {a.loginHint && a.readiness === 'needs_login' && (
                        <span className="settings-hint" style={{ fontSize: 12 }}>{a.loginHint}</span>
                      )}
                    </span>
                  </label>
                  <span className="settings-hint">
                    {t(!a.installed ? 'chat.init.absent' : a.readiness === 'needs_login' ? 'chat.init.login' : a.selected ? 'chat.init.selected' : 'chat.init.available')}
                  </span>
                  {a.custom && window.aaSetup?.deleteCustomAcp && (
                    <Button size="sm" variant="ghost" icon={Trash2} onClick={() => setCustomDeleteId(a.id)}>
                      {t('common.delete')}
                    </Button>
                  )}
                </div>
              )
            })}
          </div>

          {absentScan.length > 0 && (
            <div className="settings-collapse" style={{ marginTop: 8 }}>
              <button
                type="button"
                className="settings-collapse-head"
                aria-expanded={showAbsent}
                onClick={() => setShowAbsent((v) => !v)}
              >
                <span className="settings-panel-icon" aria-hidden><Terminal size={15} /></span>
                <span className="grow stack gap-1">
                  <b>{t('settings.acp.more.title', { n: absentScan.length })}</b>
                  <span className="settings-hint">{t('settings.acp.more.hint')}</span>
                </span>
                <ChevronDown size={16} aria-hidden className={cx('settings-chev', showAbsent && 'is-open')} />
              </button>
              {showAbsent && (
                <div className="settings-collapse-body stack gap-2">
                  {absentScan.map((a) => {
                    const brand = brandOfAgent({ id: a.id, name: a.name, kind: 'cli' })
                    return (
                      <div key={a.id} className="row between gap-3" style={{ padding: '6px 4px', alignItems: 'flex-start' }}>
                        <div className="grow stack gap-1" style={{ minWidth: 0 }}>
                          <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                            <span className="row" style={{ width: 16, height: 16, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }} aria-hidden>
                              {brand ? <BrandIcon brand={brand} size={15} /> : <Terminal size={14} />}
                            </span>
                            <span style={{ fontWeight: 500 }}>{a.name}</span>
                            {a.transport === 'acp' && <Pill>ACP</Pill>}
                            {a.command && <code className="settings-hint" style={{ fontSize: 12 }}>{a.command}</code>}
                          </div>
                          {a.installHint && <span className="settings-hint" style={{ fontSize: 12 }}>{a.installHint}</span>}
                        </div>
                        <span className="settings-hint">{t('chat.init.absent')}</span>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>
          )}

          {error && <p className="settings-err" role="alert">{error}</p>}
          <div><Button variant="primary" disabled={busy} onClick={() => void enable()}>{t('chat.init.connect')}</Button></div>
        </Card>

        {window.aaSetup?.getInteropPrefs && interop && (
          <Card className="settings-card">
            <div className="row between gap-3 wrap">
              <div className="row gap-2" style={{ alignItems: 'center' }}>
                <ArrowLeftRight size={17} aria-hidden />
                <h3>{t('settings.interop.title')}</h3>
              </div>
              {liveOn && (
                <Button size="sm" variant="secondary" icon={Download} onClick={() => setImportOpen(true)}>
                  {t('chat.import.open')}
                </Button>
              )}
            </div>
            <p className="settings-hint">{t('settings.interop.hint')}</p>

            <label className="row between gap-3" style={{ alignItems: 'center', cursor: 'pointer' }}>
              <span className="grow stack gap-1">
                <span style={{ fontWeight: 500 }}>{t('settings.interop.codexMirror.title')}</span>
                <span className="settings-hint">{t('settings.interop.codexMirror.hint')}</span>
              </span>
              <input
                type="checkbox"
                checked={interop.mirrorCodexToDesktop}
                disabled={interopBusy}
                onChange={(e) => void updateInterop({ mirrorCodexToDesktop: e.target.checked })}
              />
            </label>

            <label className="row between gap-3" style={{ alignItems: 'center', cursor: 'pointer' }}>
              <span className="grow stack gap-1">
                <span style={{ fontWeight: 500 }}>{t('settings.interop.autoSync.title')}</span>
                <span className="settings-hint">{t('settings.interop.autoSync.hint')}</span>
              </span>
              <input
                type="checkbox"
                checked={interop.autoSync}
                disabled={interopBusy}
                onChange={(e) => void updateInterop({ autoSync: e.target.checked })}
              />
            </label>

            <div className="stack gap-1 settings-hint" style={{ fontSize: 12, paddingTop: 4 }}>
              <span>Claude: <code>{interop.paths.claudeRoot}</code></span>
              <span>Codex CLI: <code>{interop.paths.codexCliHome}</code></span>
              {interop.paths.dualCodexHome && (
                <span>Codex Desktop: <code>{interop.paths.codexDesktopHome}</code> ({t('settings.interop.dualCodex')})</span>
              )}
              {interop.paths.antigravityDesktopExists && interop.paths.antigravityDesktopHome && (
                <span>Antigravity Desktop: <code>{interop.paths.antigravityDesktopHome}</code></span>
              )}
            </div>
          </Card>
        )}

        <Advanced title={t('settings.agents.permTableFold')}>
          <PermissionModeTable />
        </Advanced>
        </>
      )}

      <Overlay open={customOpen} onClose={() => !customBusy && setCustomOpen(false)} title={t('settings.acp.custom.title')}>
        <div className="stack gap-4">
          <p className="settings-hint">{t('settings.acp.custom.hint')}</p>
          <div className="modal-grid-2">
            <label className="stack">
              <span className="field-label">{t('settings.acp.custom.id')}</span>
              <input className="input" value={customForm.id} onChange={(e) => setCustomForm((f) => ({ ...f, id: e.target.value }))} placeholder="my-agent" />
            </label>
            <label className="stack">
              <span className="field-label">{t('settings.acp.custom.name')}</span>
              <input className="input" value={customForm.name} onChange={(e) => setCustomForm((f) => ({ ...f, name: e.target.value }))} placeholder="My ACP Agent" />
            </label>
          </div>
          <div className="modal-grid-2">
            <label className="stack">
              <span className="field-label">{t('settings.acp.custom.command')}</span>
              <input className="input" value={customForm.command} onChange={(e) => setCustomForm((f) => ({ ...f, command: e.target.value }))} placeholder="my-agent-cli" />
            </label>
            <label className="stack">
              <span className="field-label">{t('settings.acp.custom.args')}</span>
              <input className="input" value={customForm.args} onChange={(e) => setCustomForm((f) => ({ ...f, args: e.target.value }))} placeholder="acp" />
            </label>
          </div>
          <label className="stack">
            <span className="field-label">{t('settings.acp.custom.env')}</span>
            <AutoGrowTextarea className="textarea" minRows={2} value={customForm.envText} onChange={(e) => setCustomForm((f) => ({ ...f, envText: e.target.value }))} placeholder="KEY=VALUE" />
          </label>
          <label className="stack">
            <span className="field-label">{t('settings.acp.custom.loginHint')}</span>
            <input className="input" value={customForm.loginHint} onChange={(e) => setCustomForm((f) => ({ ...f, loginHint: e.target.value }))} placeholder="my-agent login" />
          </label>
          {customErr && <p className="settings-err" role="alert">{customErr}</p>}
          <div className="row gap-2" style={{ justifyContent: 'flex-end' }}>
            <Button variant="ghost" disabled={customBusy} onClick={() => setCustomOpen(false)}>{t('common.cancel')}</Button>
            <Button variant="primary" disabled={customBusy || !customForm.id.trim() || !customForm.name.trim() || !customForm.command.trim()} onClick={() => void saveCustomAcp()}>
              {t('settings.acp.custom.save')}
            </Button>
          </div>
        </div>
      </Overlay>

      <Overlay open={mcpTarget !== null} onClose={() => setMcpTarget(null)} title={t('mcp.botModal.title', { name: mcpTarget?.name ?? '' })} wide>
        <div className="stack gap-3">
          <p className="settings-hint">{t('mcp.botModal.sub')}</p>
          {mcpTarget && <BotMcpBindingPicker mode="live" agentId={mcpTarget.id} />}
          <div className="row gap-2" style={{ justifyContent: 'flex-end' }}>
            <Button variant="primary" onClick={() => setMcpTarget(null)}>{t('common.done')}</Button>
          </div>
        </div>
      </Overlay>

      <BuiltinBotRulesModal botKey={ruleModalBot} onClose={() => setRuleModalBot(null)} />

      <ConfirmDialog open={botDeleteTarget !== null} danger title={t('chat.bot.delete.title')}
        body={t('chat.bot.delete.body', { name: botDeleteTarget?.name ?? '' })} confirmLabel={manageBusy ? t('chat.bot.deleting') : t('chat.bot.delete')}
        onConfirm={() => { if (!manageBusy) void confirmDeleteBot() }} onClose={() => { if (!manageBusy) setBotDeleteTarget(null) }} />
      <ConfirmDialog
        open={disconnectTarget !== null}
        danger
        title={t(disconnectTarget?.scope === 'remote' || disconnectTarget?.scope === 'device' ? 'chat.agent.disconnectRemote.title' : 'chat.agent.disconnect.title')}
        body={disconnectTarget?.scope === 'remote'
          ? t('chat.agent.disconnectRemote.body', { name: disconnectTarget.name, host: disconnectTarget.relayName })
          : disconnectTarget?.scope === 'device'
            ? t('chat.agent.disconnectRemote.body', { name: disconnectTarget.name, host: disconnectTarget.deviceName })
            : t('chat.agent.disconnect.body', { name: disconnectTarget?.name ?? '' })}
        confirmLabel={manageBusy ? t('chat.agent.disconnecting') : t('chat.agent.disconnect')}
        onConfirm={() => { if (!manageBusy) void confirmDisconnect() }}
        onClose={() => { if (!manageBusy) setDisconnectTarget(null) }}
      />
      <ConfirmDialog open={customDeleteId !== null} danger title={t('settings.acp.custom.deleteTitle')}
        body={t('settings.acp.custom.deleteBody', { id: customDeleteId ?? '' })} confirmLabel={t('common.delete')}
        onConfirm={() => void confirmDeleteCustom()} onClose={() => setCustomDeleteId(null)} />

      {liveOn && (
        <ImportSessionModal
          open={importOpen}
          initialDeviceId={importLaunch.deviceId}
          initialAgentId={importLaunch.agentId}
          afterAgentConnect={importLaunch.afterAgentConnect}
          onClose={() => { setImportOpen(false); setImportLaunch({}) }}
          onImported={(sid) => {
            void liveSessions.refresh().then(async () => {
              if (hub) await ensureSnapshot(hubKey(hub), sid).catch(() => undefined)
              go?.('chat', sid)
            })
          }}
          onBatchImported={(sids) => {
            void liveSessions.refresh().then(async () => {
              if (hub && sids[0]) await ensureSnapshot(hubKey(hub), sids[0]).catch(() => undefined)
              if (sids[0]) go?.('chat', sids[0])
            })
          }}
        />
      )}

      {window.aaRemote && (
        <SshRelayModal
          open={remoteOpen}
          onClose={() => setRemoteOpen(false)}
          onConnected={async (info) => {
            await Promise.all([refreshRelays(), liveDevices.refresh(), liveAgents.refresh()]).catch(() => undefined)
            if (liveOn && info && info.newlyAddedAgents.length > 0) {
              setImportLaunch({
                ...(info.deviceId ? { deviceId: info.deviceId } : {}),
                ...(info.newlyAddedAgents.length === 1 ? { agentId: info.newlyAddedAgents[0] } : {}),
                afterAgentConnect: true,
              })
              setImportOpen(true)
            }
          }}
        />
      )}
      <ConfirmDialog
        open={Boolean(disableKeeperTarget)}
        danger
        title={t('chat.ctx.disableKeeperTitle', { name: disableKeeperTarget?.name ?? '' })}
        body={t('chat.ctx.disableKeeperBody')}
        confirmLabel={t('chat.ctx.disableKeeper')}
        onConfirm={() => void confirmDisableKeeper()}
        onClose={() => { if (!manageBusy) setDisableKeeperTarget(null) }}
      />
      <AgentLoginModal
        open={Boolean(loginTargetAgent)}
        agent={loginTargetAgent}
        deviceOnline={loginTargetDeviceOnline}
        onClose={() => setLoginTargetId(null)}
        onAuthenticated={async () => {
          await liveAgents.refresh().catch(() => undefined)
        }}
      />
      {liveOn && (
        <BotExecutorModal
          open={Boolean(execTarget)}
          botId={execTarget?.id ?? null}
          botName={execTarget?.name ?? ''}
          onClose={() => setExecTarget(null)}
          onUpdated={() => {
            void refreshBotRegistry()
            void liveAgents.refresh()
            void liveSessions.refresh()
          }}
        />
      )}
      {liveOn && (
        <BotSettingsModal
          open={Boolean(editBotTarget)}
          agent={editBotTarget?.agent ?? null}
          initialTab={editBotTarget?.initialTab ?? 'general'}
          live={liveOn}
          allAgents={liveAgents.data}
          project={editBotTarget?.project ?? null}
          onOpenProjectSettings={go ? (pid) => go('chat', `prj~${pid}`) : undefined}
          onOpenMcpSettings={go ? () => go('settings', 'mcp') : undefined}
          onClose={() => setEditBotTarget(null)}
          onUpdated={async () => {
            await Promise.all([
              refreshBotRegistry(),
              liveAgents.refresh(),
              liveSessions.refresh(),
              liveProjects.refresh(),
            ]).catch(() => undefined)
          }}
        />
      )}
      {liveOn && go && (
        <BotCreate
          open={botCreateOpen}
          onClose={() => setBotCreateOpen(false)}
          go={go}
          onCreated={async () => {
            await Promise.all([
              refreshBotRegistry(),
              liveAgents.refresh(),
              liveSessions.refresh(),
            ]).catch(() => undefined)
          }}
        />
      )}
      <ContextMenu
        open={rowMenu !== null}
        title={rowMenu?.title}
        anchor={rowMenu?.anchor ?? null}
        items={rowMenu?.items ?? []}
        onClose={() => setRowMenu(null)}
      />
    </div>
  )
}
