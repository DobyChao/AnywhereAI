/**
 * Unsaved "new session" composer page (`#/chat/new~<agent>`).
 *
 * Plan A (Editorial Minimal): centered top Agent + Device capsule (with interactive agent switcher
 * when multiple execution agents are available), clean heading without system chatter, and an
 * unlocked workspace picker whose chosen directory automatically attributes the created session to
 * the real matching project (or temp/direct sessions when outside any project).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Check, ChevronDown, Copy, KeyRound, RefreshCw, Terminal } from 'lucide-react'
import type { Agent, Device, ProjectView } from '../../data/types'
import type { Effort } from '../../lib/agentAdapter'
import type { UserAttachment } from '../../lib/agentEvents'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { useLiveMode } from '../../lib/api'
import { isApiError } from '../../lib/api/client'
import { errText } from '../live/errors'
import { patchAgentPreferences, recheckAgentAuth, type AgentPreferencePatch } from '../live/useLive'
import { useAgentCatalog } from '../../lib/api/catalog'
import { useAgentCommands } from '../../lib/api/commands'
import type { AgentModeDecl } from '../../lib/api/protocol'
import { permissionCatalogFor } from '../../../../packages/protocol/src/permission-modes.ts'
import { AgentLoginModal } from './AgentLoginModal'
import { Composer } from './Composer'
import { findMatchingSlashCommand } from './slashCommands'
import { WorkspaceControl } from './WorkspaceControl'
import { deriveDraftPermissionTier, matchesProjectDefaultAgent, resolveDraftMatchedProject, resolveInitialDraftConfig } from './agentConfig'
import { permissionEngineOf, permissionLabel, permissionView } from './permissionLabel'
import { buildLoginTerminalCommand } from './terminalHandoff'
import { defaultPrefs, type Draft } from './useChatRuns'
import { BrandIcon, Button, Dot, brandOfAgent, cx, platformIcon } from '../../ui'
import { isBot } from './botUi'
import './chat-draft.css'
import './chat-ext.css'

/** What the user chose on the draft page; the chat page turns it into a real session in the background. */
export interface DraftStart { cwd?: string; projectId?: string; permissionMode: 'read' | 'write' | 'full'; model?: string; effort?: string; planMode?: boolean; modeId?: string }

/** Unsent draft state handed across an in-place agent switch on the draft page. */
export interface DraftAgentSwitchCarry {
  text: string
  attachments: UserAttachment[]
  cwd?: string
  matchedProjectId?: string
}

function presenceOf(agent: Agent, device: Device | undefined, online: boolean): 'online' | 'intermittent' | 'offline' {
  if (!online || device?.state === 'offline' || agent.state === 'offline') return 'offline'
  if (device?.state === 'intermittent') return 'intermittent'
  return 'online'
}

export function DraftSession({
  agent,
  availableAgents,
  projects,
  lockedProject,
  initialText,
  initialAttachments,
  initialCwd,
  initialPermissionMode,
  initialModel,
  initialEffort,
  initialPlanMode,
  initialModeId,
  onStart,
  onSelectAgent,
  onTargetProjectChange,
  onAgentsChanged,
}: {
  agent: Agent
  /** Selectable execution agents surfaced in the top Agent switcher capsule. */
  availableAgents?: readonly Agent[]
  /** Active projects used to populate unlocked workspace choices and auto-attribute the created session by `cwd`. */
  projects?: readonly ProjectView[]
  /** Initial seed project when opened from a project's `+` button (pre-fills `cwd` & defaults without locking workspace). */
  lockedProject?: ProjectView
  /** A first message whose session failed to open or carried across agent switch. */
  initialText?: string
  initialAttachments?: UserAttachment[]
  initialCwd?: string
  initialPermissionMode?: 'read' | 'write' | 'full'
  initialModel?: string
  initialEffort?: string
  initialPlanMode?: boolean
  initialModeId?: string
  /** Send pressed: the chat page enters the conversation at once, then creates the session and delivers the message. */
  onStart: (start: DraftStart, firstMessage: string, attachments?: UserAttachment[]) => void
  /** Switch to another execution agent while preserving unsent text, attachments, and same-device working directory. */
  onSelectAgent?: (nextAgent: Agent, carry: DraftAgentSwitchCarry) => void
  /** Notifies the chat page whenever the chosen working directory resolves to a different real project (or none). */
  onTargetProjectChange?: (projectId: string | null) => void
  /** Optional callback invoked when an agent's login state recovers after recheck / terminal sign-in. */
  onAgentsChanged?: () => void
}) {
  const t = useT()
  const liveOn = useLiveMode()
  const { devices, toast, online } = useStore()
  const device = devices.find((d) => d.id === agent.deviceId)
  const deviceOnline = online && device?.state !== 'offline' && agent.state !== 'offline'
  const catalog = useAgentCatalog(deviceOnline && agent.deviceId ? agent.id : undefined, agent.deviceId ?? undefined)
  const engine = useMemo(() => permissionEngineOf(agent), [agent])

  const draftStorageKey = `aa.draft-session.v1:${agent.id}:${lockedProject?.id ?? ''}`
  const [draft, setDraft] = useState<Draft>(() => {
    if (initialText || initialAttachments?.length) {
      return { text: initialText ?? '', attachments: initialAttachments ?? [] }
    }
    try {
      const savedText = typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(draftStorageKey) : null
      if (savedText) return { text: savedText, attachments: [] }
    } catch { /* storage blocked */ }
    return { text: '', attachments: [] }
  })
  const draftTextRef = useRef(draft.text)
  draftTextRef.current = draft.text
  const submittedRef = useRef(false)
  const switchedOutRef = useRef(false)
  const flushDraftSession = () => {
    if (submittedRef.current || switchedOutRef.current) return
    try {
      if (typeof sessionStorage === 'undefined') return
      const cur = draftTextRef.current
      if (cur.trim()) sessionStorage.setItem(draftStorageKey, cur)
      else sessionStorage.removeItem(draftStorageKey)
    } catch { /* storage blocked */ }
  }
  useEffect(() => {
    flushDraftSession()
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft.text, draftStorageKey])
  useEffect(() => {
    const onPageHide = () => flushDraftSession()
    window.addEventListener('pagehide', onPageHide)
    return () => {
      window.removeEventListener('pagehide', onPageHide)
      flushDraftSession()
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftStorageKey])
  const [cwd, setCwd] = useState<string | undefined>(initialCwd ?? lockedProject?.rootPath)

  const deviceProjects = useMemo(
    () => (projects ?? []).filter((p) => p.status !== 'archived' && (!agent.deviceId || p.deviceId === agent.deviceId)),
    [projects, agent.deviceId],
  )
  // Resolve the real project matching the user's chosen working directory (never forced to the seed project if changed).
  const matchedProject = useMemo(
    () => resolveDraftMatchedProject({ cwd, deviceProjects, lockedProject }),
    [cwd, deviceProjects, lockedProject],
  )

  useEffect(() => {
    onTargetProjectChange?.(matchedProject?.id ?? null)
  }, [matchedProject?.id, onTargetProjectChange])

  const isProjectDefaultAgent = Boolean(
    matchedProject && matchesProjectDefaultAgent(agent.id, matchedProject.defaultAgentId),
  )
  const initialResolved = useMemo(
    () =>
      resolveInitialDraftConfig({
        agent,
        lockedProject: matchedProject,
        retry: {
          permissionMode: initialPermissionMode,
          modeId: initialModeId,
          planMode: initialPlanMode,
          model: initialModel,
          effort: initialEffort,
        },
      }),
    [agent, matchedProject, initialPermissionMode, initialModeId, initialPlanMode, initialModel, initialEffort],
  )
  const [mode, setMode] = useState<'read' | 'write' | 'full'>(initialResolved.permissionMode)
  const [model, setModel] = useState<string | undefined>(initialResolved.model)
  const [effort, setEffort] = useState<string | undefined>(initialResolved.effort)
  const [planMode, setPlanMode] = useState(initialResolved.planMode)
  const [modeId, setModeId] = useState<string | undefined>(initialResolved.modeId)
  const dirtyRef = useRef<{ permission: boolean; model: boolean; effort: boolean }>({
    permission: initialPermissionMode !== undefined || initialModeId !== undefined || initialPlanMode !== undefined,
    model: initialModel !== undefined,
    effort: initialEffort !== undefined,
  })
  // If agent preferences arrive asynchronously (e.g. cold deep-link reload to `#/chat/new~...`),
  // sync untouched fields cleanly without overriding anything the user already picked in this draft.
  useEffect(() => {
    if (!dirtyRef.current.permission) {
      setMode(initialResolved.permissionMode)
      setModeId(initialResolved.modeId)
      setPlanMode(initialResolved.planMode)
    }
    if (!dirtyRef.current.model) setModel(initialResolved.model)
    if (!dirtyRef.current.effort) setEffort(initialResolved.effort)
  }, [
    initialResolved.permissionMode,
    initialResolved.modeId,
    initialResolved.planMode,
    initialResolved.model,
    initialResolved.effort,
  ])
  // Validate untouched model/effort against the live catalog once loaded so a switched or stale agent
  // never submits an incompatible model/effort left over from another engine or outdated preference.
  useEffect(() => {
    const models = catalog.data?.models
    if (!models || models.length === 0) return
    let activeModel = model
    if (!dirtyRef.current.model && model && !models.some((m) => m.id === model)) {
      activeModel = undefined
      setModel(undefined)
      if (!dirtyRef.current.effort && effort !== undefined) setEffort(undefined)
      return
    }
    if (!dirtyRef.current.effort && effort) {
      const resolvedModelId = activeModel ?? catalog.data?.model ?? models[0]?.id
      const target = resolvedModelId ? models.find((m) => m.id === resolvedModelId) : undefined
      if (target && (!target.efforts?.length || !target.efforts.some((e) => e.id === effort))) {
        setEffort(undefined)
      }
    }
  }, [catalog.data, model, effort])

  const persistPref = (patch: AgentPreferencePatch) => {
    if (!liveOn || !agent.deviceId) return
    const filtered: AgentPreferencePatch = {}
    if (patch.permissionMode !== undefined && !matchedProject) filtered.permissionMode = patch.permissionMode
    if (patch.modeId !== undefined && !matchedProject) filtered.modeId = patch.modeId
    if (patch.model !== undefined && !(isProjectDefaultAgent && matchedProject?.defaultModel)) filtered.model = patch.model
    if (patch.effort !== undefined && !(isProjectDefaultAgent && matchedProject?.defaultEffort)) filtered.effort = patch.effort
    if (Object.keys(filtered).length === 0) return
    void patchAgentPreferences(agent.id, agent.deviceId, filtered).catch(() => { /* best-effort: POST /sessions also persists on send */ })
  }
  const cmdState = useAgentCommands(
    deviceOnline && agent.deviceId ? agent.id : undefined,
    agent.deviceId ?? undefined,
    cwd && !cwd.startsWith('~') ? cwd : undefined,
  )

  const cli = agent.kind === 'cli' || agent.kind === 'device-bot'
  const agentBrand = brandOfAgent(agent)
  const DevIcon = device ? platformIcon[device.platform] : undefined
  const presence = device?.state === 'offline' || agent.state === 'offline'
    ? 'offline'
    : device?.state === 'intermittent'
      ? 'intermittent'
      : 'online'
  const presenceLabel = t(`status.device.${presence}`)
  const draftDeviceTitle = [
    device?.name ?? agent.deviceName ?? '',
    presenceLabel,
    ...(isBot(agent) || agent.state === 'blocked' ? [t(`status.agent.${agent.state}`)] : []),
  ].filter(Boolean).join(' · ')
  const rawAgentModel = agent.model && !/^acp(?::|$)/i.test(agent.model) ? agent.model : undefined
  const liveModel = model ?? catalog.data?.model ?? catalog.data?.models[0]?.id ?? rawAgentModel
  const commands = cmdState.data?.commands ?? []
  const modes = useMemo<AgentModeDecl[]>(() => {
    const live = cmdState.data?.modes
    if (live && live.length > 0) return live
    if (!cli) return []
    const staticCat = permissionCatalogFor(engine)
    return staticCat
      ? staticCat.modes.map((m) => ({
          id: m.id,
          label: m.label,
          ...(m.description ? { description: m.description } : {}),
        }))
      : []
  }, [cmdState.data?.modes, cli, engine])
  const supportsPlan = Boolean(
    planMode
    || agent.planMode === true
    || commands.some((c) => c.name === 'plan' || c.modeAction === 'plan')
    || modes.some((m) => m.id === 'plan'),
  )
  const includeDocsSkills = agent.kind === 'super' || agent.kind === 'server-bot'
  const prefs = useMemo(() => ({ ...defaultPrefs(mode !== 'read'), permission: mode, plan: planMode, ...(model ? { model } : {}), ...(effort ? { effort: effort as Effort } : {}) }), [mode, planMode, model, effort])

  // Switchable execution agents grouped cleanly by device (current device first).
  const switchableAgents = useMemo(() => {
    if (!availableAgents || availableAgents.length === 0) return [agent]
    const seen = new Set<string>()
    const list: Agent[] = []
    for (const candidate of availableAgents) {
      if (seen.has(candidate.id)) continue
      seen.add(candidate.id)
      list.push(candidate)
    }
    if (!seen.has(agent.id)) list.unshift(agent)
    return list
  }, [availableAgents, agent])

  const groupedAgents = useMemo(() => {
    const groups: Array<{ deviceId: string; device?: Device; deviceName: string; isProjectDevice: boolean; agents: Agent[] }> = []
    const byKey = new Map<string, { deviceId: string; device?: Device; deviceName: string; isProjectDevice: boolean; agents: Agent[] }>()
    for (const candidate of switchableAgents) {
      const key = candidate.deviceId ?? '__local__'
      let group = byKey.get(key)
      if (!group) {
        const d = candidate.deviceId ? devices.find((x) => x.id === candidate.deviceId) : undefined
        group = {
          deviceId: key,
          device: d,
          deviceName: d?.name ?? candidate.deviceName ?? '',
          isProjectDevice: Boolean(matchedProject && candidate.deviceId === matchedProject.deviceId),
          agents: [],
        }
        byKey.set(key, group)
        groups.push(group)
      }
      group.agents.push(candidate)
    }
    // Keep the matched project's device (or current agent's device) group at the top.
    const topDeviceId = matchedProject?.deviceId ?? agent.deviceId
    if (topDeviceId) {
      groups.sort((a, b) => Number(b.deviceId === topDeviceId) - Number(a.deviceId === topDeviceId))
    }
    return groups
  }, [switchableAgents, devices, agent.deviceId, matchedProject])

  const canSwitchAgent = Boolean(onSelectAgent && switchableAgents.length > 1)
  const [agentMenuOpen, setAgentMenuOpen] = useState(false)
  const agentMenuRootRef = useRef<HTMLDivElement>(null)
  const agentTriggerRef = useRef<HTMLButtonElement>(null)

  const closeAgentMenu = useCallback((focusTrigger = false) => {
    setAgentMenuOpen(false)
    if (focusTrigger) agentTriggerRef.current?.focus()
  }, [])

  useEffect(() => {
    if (!agentMenuOpen) return
    const onPointerDown = (e: PointerEvent) => {
      if (!agentMenuRootRef.current?.contains(e.target as Node)) closeAgentMenu()
    }
    document.addEventListener('pointerdown', onPointerDown)
    return () => document.removeEventListener('pointerdown', onPointerDown)
  }, [agentMenuOpen, closeAgentMenu])

  const handleChooseAgent = (candidate: Agent) => {
    closeAgentMenu(true)
    if (candidate.id === agent.id || !onSelectAgent) return
    switchedOutRef.current = true
    try { if (typeof sessionStorage !== 'undefined') sessionStorage.removeItem(draftStorageKey) } catch { /* ignore */ }
    const sameDevice = (!candidate.deviceId && !agent.deviceId) || Boolean(candidate.deviceId && agent.deviceId && candidate.deviceId === agent.deviceId)
    onSelectAgent(candidate, {
      text: draft.text,
      attachments: draft.attachments,
      ...(sameDevice && cwd ? { cwd } : {}),
      ...(sameDevice && matchedProject ? { matchedProjectId: matchedProject.id } : {}),
    })
  }

  const applyDraftMode = (nextModeId: string | undefined, nextPlan: boolean) => {
    dirtyRef.current.permission = true
    const nextTier = nextModeId ? deriveDraftPermissionTier(engine, nextModeId, mode) : mode
    setMode(nextTier)
    setModeId(nextModeId)
    setPlanMode(nextPlan)
    persistPref({ permissionMode: nextTier, modeId: nextModeId ?? null })
  }

  const togglePlan = (next: boolean) => {
    const nextModeId = next
      ? (modes.some((m) => m.id === 'plan') ? 'plan' : modeId)
      : (modeId === 'plan' ? undefined : modeId)
    applyDraftMode(nextModeId, next)
  }

  const executeDraftCommand = (command: string, args: string) => {
    const lower = command.replace(/^\/+/, '').trim().toLowerCase()
    const matched = findMatchingSlashCommand(commands, lower)
    const matchedLower = matched?.name.replace(/^\/+/, '').trim().toLowerCase()
    if (lower === 'plan' || matchedLower === 'plan' || matched?.modeAction === 'plan') {
      if (!deviceOnline) {
        toast(!online ? t('chat.netOffline', { name: agent.name }) : t('live.err.E_DEVICE_OFFLINE'), { tone: 'danger' })
        return
      }
      const argMode = args ? modes.find((m) => m.id.toLowerCase() === args.toLowerCase()) : undefined
      if (argMode) {
        applyDraftMode(argMode.id, argMode.id === 'plan')
      } else {
        togglePlan(!planMode)
      }
      return
    }
    toast(t('cx.cmd.needsSession', { command: '/' + command }), { tone: 'danger' })
  }

  const submit = (text: string, attachments: UserAttachment[]) => {
    const body = text.trim()
    if (!body && attachments.length === 0) return
    if (liveOn && !agent.deviceId) { toast(t('live.chat.noDevice'), { tone: 'danger' }); return }
    submittedRef.current = true
    try { if (typeof sessionStorage !== 'undefined') sessionStorage.removeItem(draftStorageKey) } catch { /* ignore */ }
    // No waiting here: the chat page opens the conversation immediately, so there is no intermediate "opening" screen.
    onStart(
      {
        ...(cwd && !cwd.startsWith('~') ? { cwd } : {}),
        ...(matchedProject ? { projectId: matchedProject.id } : {}),
        permissionMode: mode,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        ...(planMode ? { planMode: true } : {}),
        ...(modeId ? { modeId } : {}),
      },
      body,
      attachments.length ? attachments : undefined,
    )
  }

  const offlineReason = !online ? t('chat.netOffline', { name: agent.name }) : !deviceOnline ? t('live.chat.offline', { name: agent.name }) : undefined
  const loginNeeded = deviceOnline && (agent.needsLogin === true || agent.state === 'blocked')
  const [loginModalOpen, setLoginModalOpen] = useState(false)
  const [rechecking, setRechecking] = useState(false)
  const prevLoginNeededRef = useRef(loginNeeded)
  const loginSpec = useMemo(
    () => buildLoginTerminalCommand(agent.id, agent.runtime, agent.loginHint, agent.loginCommand),
    [agent.id, agent.runtime, agent.loginHint, agent.loginCommand],
  )
  const deviceLabel = device?.name ?? agent.deviceName ?? agent.deviceId ?? ''

  // As soon as background polling / SSE or manual recheck clears `needs_login`, reload models & commands automatically.
  useEffect(() => {
    const wasNeeded = prevLoginNeededRef.current
    prevLoginNeededRef.current = loginNeeded
    if (wasNeeded && !loginNeeded && deviceOnline) {
      void catalog.refresh()
      void cmdState.refresh()
    }
  }, [loginNeeded, deviceOnline, catalog, cmdState])

  const handleRecheck = useCallback(async () => {
    if (!liveOn || !agent.deviceId || rechecking) return
    setRechecking(true)
    try {
      const res = await recheckAgentAuth(agent.id, agent.deviceId)
      if (res.agent?.state === 'ready') {
        onAgentsChanged?.()
        await Promise.all([catalog.refresh(), cmdState.refresh()]).catch(() => undefined)
        toast(t('cx.login.ready', { name: agent.name }), { tone: 'ok' })
      } else {
        toast(t('cx.login.stillNeeded', { name: agent.name }))
      }
    } catch (err) {
      toast(isApiError(err) ? errText(t, err.code, err.details, err.message) : errText(t, 'E_NETWORK'), { tone: 'danger' })
    } finally {
      setRechecking(false)
    }
  }, [agent.deviceId, agent.id, agent.name, catalog, cmdState, liveOn, onAgentsChanged, rechecking, t, toast])

  const copyLoginCommand = useCallback(() => {
    const text = loginSpec.command ?? agent.loginHint
    if (!text) return
    void navigator.clipboard?.writeText(text).then(() => {
      toast(t('cx.login.copied'), { tone: 'ok' })
    }).catch(() => undefined)
  }, [agent.loginHint, loginSpec.command, t, toast])

  const notes = [
    ...(offlineReason ? [offlineReason] : []),
  ]

  const pillContent = (
    <>
      <span className="chat-draft-pill-brand" aria-hidden>
        {agentBrand ? <BrandIcon brand={agentBrand} variant="color" size={16} /> : <Terminal size={14} />}
      </span>
      <span className="chat-draft-pill-agent">{agent.name}</span>
      {(device || agent.deviceName) && (
        <>
          <span className="chat-draft-pill-sep" aria-hidden />
          <span className={cx('chat-draft-pill-device', presence === 'offline' && 'is-offline')} title={draftDeviceTitle}>
            <Dot state={presence} />
            {DevIcon && <DevIcon size={12} aria-hidden />}
            <span className="chat-draft-device-name">{device?.name ?? agent.deviceName}</span>
            <span className="chat-draft-device-state">· {presenceLabel}</span>
          </span>
        </>
      )}
      {canSwitchAgent && <ChevronDown size={12} strokeWidth={1.9} className={cx('chat-draft-pill-chev', agentMenuOpen && 'is-open')} aria-hidden />}
    </>
  )

  return (
    <section className="chat-draft" aria-label={t('chat.draft.label', { name: agent.name })}>
      <div className="chat-draft-body">
        <div className="chat-draft-hero">
          <div className={cx('chat-draft-agent-wrap', agentMenuOpen && 'is-open')} ref={agentMenuRootRef}>
            {canSwitchAgent ? (
              <button
                ref={agentTriggerRef}
                type="button"
                className={cx('chat-draft-agent-pill is-interactive', agentMenuOpen && 'is-open', presence === 'offline' && 'is-offline')}
                aria-expanded={agentMenuOpen}
                aria-haspopup="menu"
                aria-label={`${t('chat.draft.switchAgent')} · ${agent.name}`}
                title={t('chat.draft.switchAgent')}
                data-testid="draft-agent-switcher"
                onClick={() => setAgentMenuOpen((o) => !o)}
              >
                {pillContent}
              </button>
            ) : (
              <div className={cx('chat-draft-agent-pill', presence === 'offline' && 'is-offline')} data-testid="draft-agent-pill">
                {pillContent}
              </div>
            )}
            {canSwitchAgent && agentMenuOpen && (
              <div
                className="chat-draft-agent-menu"
                role="menu"
                aria-label={t('chat.draft.selectAgent')}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') { e.preventDefault(); closeAgentMenu(true); return }
                  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                    e.preventDefault()
                    const items = [...(agentMenuRootRef.current?.querySelectorAll<HTMLButtonElement>('[data-draft-agent-row]') ?? [])]
                    if (!items.length) return
                    const at = items.indexOf(document.activeElement as HTMLButtonElement)
                    items[(at + (e.key === 'ArrowDown' ? 1 : items.length - 1) + items.length) % items.length]?.focus()
                  }
                }}
              >
                {groupedAgents.map((group, gi) => {
                  const GroupDevIcon = group.device ? platformIcon[group.device.platform] : undefined
                  const groupPresence = group.device?.state === 'offline'
                    ? 'offline'
                    : group.device?.state === 'intermittent'
                      ? 'intermittent'
                      : 'online'
                  return (
                    <div key={group.deviceId} className={cx('chat-draft-agent-group', gi > 0 && 'has-sep')}>
                      <div className="chat-draft-agent-group-head">
                        <span>
                          {gi === 0
                            ? t('chat.draft.selectAgent')
                            : (matchedProject && !group.isProjectDevice ? t('chat.draft.leavesProject') : '')}
                        </span>
                        {group.deviceName && (
                          <span className="chat-draft-agent-group-dev">
                            <Dot state={groupPresence} />
                            {GroupDevIcon && <GroupDevIcon size={11} aria-hidden />}
                            <span>{group.deviceName}</span>
                          </span>
                        )}
                      </div>
                      {group.agents.map((candidate) => {
                        const active = candidate.id === agent.id
                        const isProjDefault = Boolean(matchedProject && group.isProjectDevice && matchesProjectDefaultAgent(candidate.id, matchedProject.defaultAgentId))
                        const candBrand = brandOfAgent(candidate)
                        const candPresence = presenceOf(candidate, group.device, online)
                        const candNeedsLogin = candPresence !== 'offline' && (candidate.needsLogin === true || candidate.state === 'blocked')
                        const candRawModel = candidate.model && !/^acp(?::|$)/i.test(candidate.model) ? candidate.model : undefined
                        const subText = candPresence === 'offline'
                          ? t('status.device.offline')
                          : candNeedsLogin
                            ? t('chat.draft.agentNeedsLogin')
                            : candRawModel
                        return (
                          <button
                            key={candidate.id}
                            type="button"
                            role="menuitemradio"
                            aria-checked={active}
                            data-draft-agent-row
                            data-agent-id={candidate.id}
                            className={cx('chat-draft-agent-row', active && 'is-active', candPresence === 'offline' && 'is-offline')}
                            onClick={() => handleChooseAgent(candidate)}
                          >
                            <span className="chat-draft-agent-row-ic" aria-hidden>
                              {candBrand ? <BrandIcon brand={candBrand} variant="color" size={15} /> : <Terminal size={13} />}
                            </span>
                            <span className="chat-draft-agent-row-copy">
                              <span className="chat-draft-agent-row-name">
                                <span>{candidate.name}</span>
                                {isProjDefault && <span className="chat-draft-agent-badge">{t('chat.draft.projectDefaultBadge')}</span>}
                                <Dot state={candPresence} />
                              </span>
                              {subText && <span className={cx('chat-draft-agent-row-sub', candNeedsLogin && 'is-warn')}>{subText}</span>}
                            </span>
                            {active && <Check size={14} className="chat-draft-agent-row-check" aria-hidden />}
                          </button>
                        )
                      })}
                    </div>
                  )
                })}
              </div>
            )}
          </div>
          <h1>{t('chat.draft.title')}</h1>
        </div>
        {loginNeeded && (
          <div className="agent-login-banner" role="status" data-testid="draft-login-banner">
            <div className="agent-login-banner-head">
              <KeyRound size={15} aria-hidden />
              <strong>{t('cx.login.title', { name: agent.name })}</strong>
            </div>
            <p className="agent-login-banner-desc">
              {deviceLabel ? t('cx.login.where', { device: deviceLabel }) : t('cx.login.whereGeneric')}
            </p>
            {(loginSpec.command || agent.loginHint) && (
              <div className="agent-login-cmd-inline">
                <span className="agent-login-cmd-label">{t('cx.login.cmdLabel')}</span>
                <code className="agent-login-cmd">{loginSpec.command ?? agent.loginHint}</code>
                {loginSpec.mode === 'slash_login' && loginSpec.followUp && (
                  <span className="agent-login-cmd-followup">→ <code>{loginSpec.followUp}</code></span>
                )}
              </div>
            )}
            <div className="row gap-2 wrap">
              {agent.deviceId && (
                <Button type="button" size="sm" variant="primary" icon={Terminal} onClick={() => setLoginModalOpen(true)}>
                  {t('cx.login.openTerminal')}
                </Button>
              )}
              {agent.deviceId && (
                <Button type="button" size="sm" variant="secondary" icon={RefreshCw} disabled={rechecking} onClick={() => void handleRecheck()}>
                  {rechecking ? t('cx.login.rechecking') : t('cx.login.recheck')}
                </Button>
              )}
              {(loginSpec.command || agent.loginHint) && (
                <Button type="button" size="sm" variant="ghost" icon={Copy} onClick={copyLoginCommand}>
                  {t('cx.login.copyCommand')}
                </Button>
              )}
            </div>
          </div>
        )}
        <Composer
          name={agent.name}
          agentLabel={agent.name}
          cli={cli}
          liveUpload={liveOn}
          draft={draft}
          onDraft={setDraft}
          prefs={prefs}
          onPrefs={() => undefined}
          busy={false}
          canSteer={false}
          disabled={!deviceOnline}
          disabledReason={offlineReason}
          notes={notes}
          onSend={submit}
          onStop={() => undefined}
          onCommand={() => undefined}
          catalog={catalog.data ? { ...catalog.data, model: liveModel ?? catalog.data.model, effort: effort ?? catalog.data.effort, loading: catalog.loading } : undefined}
          catalogNote={!deviceOnline ? t('pick.offline') : loginNeeded && !catalog.data?.models.length ? t('cx.model.needsLogin') : catalog.loading ? t('cx.model.loading') : catalog.error ? errText(t, catalog.error.code, catalog.error.details, catalog.error.message) : undefined}
          onConfigure={(patch) => {
            const toPersist: AgentPreferencePatch = {}
            if (patch.model !== undefined) {
              dirtyRef.current.model = true
              setModel(patch.model)
              toPersist.model = patch.model
              const target = catalog.data?.models.find((m) => m.id === patch.model)
              if (effort && (!target?.efforts?.length || !target.efforts.some((e) => e.id === effort))) {
                dirtyRef.current.effort = true
                setEffort(undefined)
                toPersist.effort = null
              }
            }
            if (patch.effort !== undefined) {
              dirtyRef.current.effort = true
              setEffort(patch.effort)
              toPersist.effort = patch.effort
            }
            if (patch.modeId !== undefined) {
              dirtyRef.current.permission = true
              const nextTier = deriveDraftPermissionTier(engine, patch.modeId, mode)
              setModeId(patch.modeId)
              setPlanMode(patch.modeId === 'plan')
              setMode(nextTier)
              toPersist.permissionMode = nextTier
              toPersist.modeId = patch.modeId
            }
            persistPref(toPersist)
          }}
          commands={commands}
          modes={modes}
          planMode={planMode}
          modeId={modeId}
          permissionTier={mode}
          permissionEngine={engine}
          supportsPlan={supportsPlan}
          includeDocsSkills={includeDocsSkills}
          onTogglePlan={togglePlan}
          onExecuteCommand={executeDraftCommand}
          runtime={{
            model: liveModel ?? '',
            permission: cli ? permissionLabel(permissionView({ engine, tier: mode, modeId, planMode }), t) : '',
            hint: t('cx.model.current'),
          }}
          footerControls={liveOn && agent.deviceId ? <WorkspaceControl deviceId={agent.deviceId} cwd={cwd} disabled={false} projects={deviceProjects} onChange={setCwd} /> : undefined}
          attachDisabled={offlineReason}
          allowNew={false}
        />
      </div>
      <AgentLoginModal
        open={loginModalOpen}
        agent={agent}
        deviceOnline={deviceOnline}
        onClose={() => setLoginModalOpen(false)}
        onAuthenticated={async () => {
          onAgentsChanged?.()
          await Promise.all([catalog.refresh(), cmdState.refresh()]).catch(() => undefined)
        }}
      />
    </section>
  )
}
