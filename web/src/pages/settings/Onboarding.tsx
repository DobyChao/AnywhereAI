/**
 * First-run onboarding wizard:
 * - Desktop (`Boolean(window.aaSetup)`): Auto-Local Scheme A · 静猫素纸 (Adaptive Chief-First Flow):
 *   - Automatically boots Local Edition (`bridge.startLocal()` -> `checkServer` -> `setHub` -> scan local agents)
 *     when no remote hub is connected yet.
 *   - Page 1 (`model` / Chief engine): Automatically highlights detected Chief-eligible local agents
 *     (`Claude Code` / `Codex` / `Antigravity`, zero API key via isolated `host_oauth`) alongside the
 *     built-in DSH Model API option (`ModelApiForm minimal`). Smoothly defaults to Model API when no
 *     eligible local agent is ready or when connected to a remote server.
 *   - Page 2 (`agents` / Work Agents): Shown when additional installed local tools exist besides the
 *     selected local Chief; otherwise Page 1 finishes directly into Chat in one click.
 *   - Quiet bottom footer ("连接服务端 · 部署 7×24 服务器") opens the existing connect/deploy sheets.
 *   - Finishing binds Chief to the chosen local agent (if selected), enables selected Work Agents,
 *     initializes starter docs (if empty), sets `onboardingDone: true, guideDone: false`, and enters `'chat'`.
 * - Web (non-desktop): Preserves the Airy Quiet-Cat Landing (`connect`) -> Appearance (`look`) -> Daily & Starter Workspace (`workspace`).
 */
import { Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowLeft,
  ArrowRight,
  CalendarClock,
  ClipboardPaste,
  Cloud,
  HelpCircle,
  Info,
  KeyRound,
  Link2,
  Loader2,
  MessageSquare,
  Palette,
  Power,
  ServerCog,
  SlidersHorizontal,
  Terminal,
  WifiOff,
} from 'lucide-react'
import { AiMark, Check, ChevronDown, Copy, Laptop, Plug, RefreshCw, X } from '../../ui/icons'
import { BrandIcon, brandOfAgent } from '../../ui/brands'
import { AutoGrowTextarea, Button, Overlay, Pill, ScanCodeButton, Switch, TimeField, cx } from '../../ui'
import { useBreakpoint, type PageId } from '../../lib/router'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { PACKS, packFolders } from '../../lib/presets'
import { getPrefs, setPrefs, usePrefs } from './prefs'
import { getHub, setHub, HubClient, isApiError, type HubConfig } from '../../lib/api'
import {
  checkServer,
  initializeDocuments,
  resolveDesktopModelConfigured,
  setupValue,
  subscribeDesktopModelConfigured,
  type BootstrapAgentMode,
  type ScanAgent,
  type SetupResult,
} from '../../lib/setup'
import {
  parseConnectionCode,
  exchangeConnectionCode,
  consumePendingConnectCode,
  subscribePendingConnectCode,
  isLoopbackUrl,
} from '../../lib/api/join'
import { getAppVersion } from '../../lib/appVersion'
import { errText } from '../../features/live/errors'
import { docSync } from '../../features/live/docSync'
import { copyText, readClipboardText } from '../../lib/clipboard'
import { AgentSetupChat, buildExternalAgentPrompt } from './AgentSetupChat'
import { formatMigrationReportToast } from '../../lib/migration'
import { isSameHubConfig } from '../../lib/migrationHydrate'
import { MigrationConflictModal } from '../../features/devices/MigrationConflictModal'
import { useDesktopRemoteMigration } from '../../features/devices/useDesktopRemoteMigration'
import { ServerSetupGuide } from './ServerSetupGuide'
import { ModelApiForm } from './ModelConfiguration'
import { QuickApiModal } from './QuickApiModal'
import { SetupAgentModal } from './SetupAgentModal'
import { AgentLoginModal } from '../../features/chat/AgentLoginModal'
import type { Agent } from '../../data/types'
import {
  bindChiefToLocalAgent,
  executorKindForChiefScanAgent,
  otherInstalledAgentsForStep2,
  partitionOnboardingAgents,
  pickDefaultChiefBrainChoice,
  type ChiefBrainChoice,
  type ChiefEligibleLocalId,
} from './onboardingChief'
import { AccentSwatchPicker, DAILY_TIME_PRESETS, LangQuickSwitch, MobileLayoutPreview, MobileLayoutStylePicker, ThemeModePicker } from './lookControls'
import './settings.css'

const AssistantChat = lazy(() => import('../chat'))

const INSTALL_ONE_LINER = 'curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh | sudo bash'

export type OnboardingScenario = 'install' | 'connect' | 'local'
type ConnectMethod = 'code' | 'manual'
type ActiveSheet = null | 'look' | 'deploy' | 'deploy-ssh' | 'cli' | 'connect' | 'local' | 'guide'
type SetupStepId = 'model' | 'agents' | 'look' | 'workspace'

const errorCode = (e: unknown) => isApiError(e) ? e.code : e instanceof Error && /^E_[A-Z_]+$/.test(e.message) ? e.message : 'E_SETUP_FAILED'
const resolveConnectFallbackUrl = (
  candidateUrl?: string,
  origin?: string,
  protocol?: string,
  desktop = false,
): string | undefined => {
  const trimmed = candidateUrl?.trim() ?? ''
  if (trimmed && trimmed !== '/' && (!desktop || !isLoopbackUrl(trimmed))) return trimmed
  if (desktop) return undefined
  if (protocol && protocol.startsWith('http') && origin && !isLoopbackUrl(origin)) return origin
  return undefined
}
const localTimeZone = () => {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai' } catch { return 'Asia/Shanghai' }
}
const hostLabel = (rawUrl: string): string => {
  try { return new URL(rawUrl).host || rawUrl } catch { return rawUrl }
}
const defaultDeviceName = (lang: 'zh' | 'en') => {
  if (typeof navigator !== 'undefined') {
    if (/iPhone|iPad|iPod|Android/i.test(navigator.userAgent)) return ''
    if (/Mac/i.test(navigator.userAgent)) return 'Mac'
  }
  return lang === 'zh' ? '我的电脑' : 'My computer'
}

export default function Onboarding({
  go,
  onPause,
  initialDesktopStep = 0,
  initialAgents,
}: {
  go: (p: PageId, param?: string) => void
  onPause?: () => void
  /** Optional initial step index for desktop 2-page onboarding (0 = Chief engine, 1 = Work Agents). */
  initialDesktopStep?: 0 | 1
  /** Optional pre-populated scanned agents (used by deterministic SSR/unit tests). */
  initialAgents?: ScanAgent[]
}) {
  const t = useT()
  const { toast, lang, setLang, theme, setTheme, accent, setAccent } = useStore()
  const p = usePrefs()
  const bp = useBreakpoint()
  const bridge = window.aaSetup
  const desktop = Boolean(bridge)
  const showMobileLayoutInSetup = !desktop || bp === 'phone'

  const setupSteps: SetupStepId[] = useMemo(
    () => (desktop ? ['model', 'agents'] : ['look', 'workspace']),
    [desktop],
  )
  const [stage, setStage] = useState<'connect' | 'setup'>(() => (desktop ? 'setup' : 'connect'))
  const [setupIdx, setSetupIdx] = useState<number>(() => (desktop ? initialDesktopStep : 0))
  const safeSetupIdx = Math.min(setupIdx, setupSteps.length - 1)
  const setupStepId: SetupStepId = setupSteps[safeSetupIdx] ?? setupSteps[0]
  const [sheet, setSheet] = useState<ActiveSheet>(null)

  const [mode, setMode] = useState<'local' | 'remote'>(desktop ? (getHub() ? p.setup.mode : 'local') : 'remote')
  const [localBootState, setLocalBootState] = useState<'idle' | 'starting' | 'ready' | 'error'>(
    () => (desktop && !getHub() ? 'starting' : 'idle'),
  )
  const [localBootError, setLocalBootError] = useState('')
  const autoLocalPromiseRef = useRef<Promise<{ hub: HubConfig; devices: number; documents: number; latencyMs?: number }> | null>(null)
  const [connectMethod, setConnectMethod] = useState<ConnectMethod>('code')
  const [allowInsecureHttp, setAllowInsecureHttp] = useState(false)
  const initialRemoteUrl = (() => {
    const saved = p.setup.serverUrl?.trim() ?? ''
    if (saved && saved !== '/' && (!desktop || !isLoopbackUrl(saved))) return saved
    const hubUrl = getHub()?.url?.trim() ?? ''
    if (hubUrl && hubUrl !== '/' && (!desktop || !isLoopbackUrl(hubUrl))) return hubUrl
    if (!desktop && typeof window !== 'undefined' && window.location.protocol.startsWith('http')) return '/'
    return ''
  })()
  const [serverUrl, setServerUrl] = useState(initialRemoteUrl)
  const [remoteServerUrl, setRemoteServerUrl] = useState(
    initialRemoteUrl && initialRemoteUrl !== '/' && !isLoopbackUrl(initialRemoteUrl) ? initialRemoteUrl : '',
  )
  const [token, setToken] = useState('')
  const [code, setCode] = useState('')
  const [joinInput, setJoinInput] = useState('')
  const [deviceName, setDeviceName] = useState(() => defaultDeviceName(lang))
  const [connection, setConnection] = useState<{ hub: HubConfig; devices: number; documents: number; latencyMs?: number } | null>(null)

  const [modelSummary, setModelSummary] = useState('')
  const [modelSaved, setModelSaved] = useState(false)
  const [modelResult, setModelResult] = useState<number | null>(null)

  const [agents, setAgents] = useState<ScanAgent[]>(() => (Array.isArray(initialAgents) ? initialAgents : []))
  const [scanningAgents, setScanningAgents] = useState(false)
  const [agentsEnabled, setAgentsEnabled] = useState(false)
  const [missingAgentsOpen, setMissingAgentsOpen] = useState(false)
  const [localDeviceId, setLocalDeviceId] = useState<string | null>(null)
  const [chiefChoice, setChiefChoice] = useState<ChiefBrainChoice>(() =>
    pickDefaultChiefBrainChoice(Array.isArray(initialAgents) ? initialAgents : [], { mode }),
  )
  const chiefChoiceTouchedRef = useRef(false)
  const [chiefDeferred, setChiefDeferred] = useState(false)
  const [loginScanAgent, setLoginScanAgent] = useState<ScanAgent | null>(null)

  const [dailyEnabled, setDailyEnabled] = useState(p.setup.dailyEnabled)
  const [dailyTime, setDailyTime] = useState(p.setup.dailyTime || '22:30')
  const [dailyTz, setDailyTz] = useState(localTimeZone)
  const dailyTouchedRef = useRef(false)

  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [paused, setPaused] = useState(false)
  const [assistantSession, setAssistantSession] = useState<string | null>(null)

  // Shared Quick API & Bootstrap Setup Agent modal state (launched from Deploy or Local overlay)
  const [quickApiOpen, setQuickApiOpen] = useState(false)
  const [setupAgentOpen, setSetupAgentOpen] = useState(false)
  const setupAgentOpenRef = useRef(false)
  setupAgentOpenRef.current = setupAgentOpen
  const [setupAgentMode, setSetupAgentMode] = useState<BootstrapAgentMode>('install-remote')
  const [setupAgentEngine, setSetupAgentEngine] = useState<'api' | 'cli'>('api')
  const [setupAgentReturnSheet, setSetupAgentReturnSheet] = useState<ActiveSheet>(null)
  const [setupAgentCliId, setSetupAgentCliId] = useState<'claude' | 'codex'>('claude')
  const pendingSetupTargetRef = useRef<{
    mode: 'local' | 'remote'
    checked: { hub: HubConfig; devices: number; documents: number; latencyMs?: number }
    remoteUrl?: string
  } | null>(null)

  const root = useRef<HTMLDivElement>(null)
  const head = useRef<HTMLHeadingElement>(null)
  const joinInputRef = useRef<HTMLTextAreaElement>(null)
  const deepLinkConnectRef = useRef(false)

  const patch = (v: Partial<typeof p.setup>) => setPrefs({ setup: { ...getPrefs().setup, ...v } })
  const act = async (fn: () => Promise<void>) => {
    setBusy(true); setError('')
    try { await fn() } catch (e) { setError(errorCode(e)) } finally { setBusy(false) }
  }

  const enterSetupStage = (
    nextMode: 'local' | 'remote',
    checked: { hub: HubConfig; devices: number; documents: number; latencyMs?: number },
    nextRemoteUrl?: string,
  ) => {
    const cleanRemote = nextMode === 'remote'
      ? (nextRemoteUrl && !isLoopbackUrl(nextRemoteUrl)
          ? nextRemoteUrl
          : (remoteServerUrl && !isLoopbackUrl(remoteServerUrl)
              ? remoteServerUrl
              : (!isLoopbackUrl(checked.hub.url) ? (checked.hub.url || '') : '')))
      : ''
    setMode(nextMode)
    setConnection(checked)
    setRemoteServerUrl(cleanRemote)
    if (cleanRemote) setServerUrl(cleanRemote)
    setSheet(null)
    setPaused(false)
    setError('')
    setStage('setup')
    setSetupIdx(0)
    patch({
      version: 4,
      step: 3,
      mode: nextMode,
      serverUrl: nextMode === 'local' ? '' : (cleanRemote || (desktop ? '' : '/')),
    })
  }

  // Consume deep-link / `?connect=` code on cold start -> open Connect overlay prefilled
  useEffect(() => {
    const applyPendingCode = (nextCode: string) => {
      deepLinkConnectRef.current = true
      setPaused(false)
      setStage('connect')
      setMode('remote')
      setConnectMethod('code')
      setJoinInput(nextCode)
      setError('')
      setSheet('connect')
    }
    const initial = consumePendingConnectCode()
    if (initial) applyPendingCode(initial)
    return subscribePendingConnectCode(applyPendingCode)
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { head.current?.focus() }, [stage, setupIdx, paused])

  // Load existing connection & model status on mount; on desktop cold start, automatically boot Local Edition
  const startAutoLocal = async (): Promise<{ hub: HubConfig; devices: number; documents: number; latencyMs?: number }> => {
    if (!bridge) throw new Error('E_DESKTOP_REQUIRED')
    if (autoLocalPromiseRef.current) return autoLocalPromiseRef.current
    setLocalBootState('starting')
    setLocalBootError('')
    const run = (async () => {
      const started = await setupValue(bridge.startLocal())
      if (started.deviceId) setLocalDeviceId(started.deviceId)
      const checked = await checkServer(started.hub)
      docSync.reset()
      setHub(checked.hub)
      setMode('local')
      setConnection(checked)
      setLocalBootState('ready')
      patch({ version: 4, step: 3, mode: 'local', serverUrl: '' })
      return checked
    })()
    autoLocalPromiseRef.current = run
    try {
      return await run
    } catch (e) {
      setLocalBootState('error')
      setLocalBootError(errorCode(e))
      throw e
    } finally {
      if (autoLocalPromiseRef.current === run) autoLocalPromiseRef.current = null
    }
  }

  useEffect(() => {
    let live = true
    const setupExt = bridge as (NonNullable<typeof bridge> & {
      onAgentsUpdated?: (cb: (evt: { agents?: ScanAgent[]; scannedAt?: number | null; scanning?: boolean }) => void) => () => void
    }) | undefined
    const unsubAgents = setupExt?.onAgentsUpdated?.((evt) => {
      if (!live || !Array.isArray(evt?.agents)) return
      setAgents(evt.agents)
      setScanningAgents(false)
      if (!getPrefs().setup.selectedAgents.length) {
        patch({ selectedAgents: evt.agents.filter((a) => a.installed).map((a) => a.id) })
      }
    })
    const load = async () => {
      if (bridge) {
        const status = await setupValue(bridge.status())
        if (!live) return
        if (status.deviceId) setLocalDeviceId(status.deviceId)
        if (Array.isArray(status.agents) && status.agents.length > 0) {
          setAgents((prev) => (prev.length > 0 ? prev : status.agents!))
          if (!getPrefs().setup.selectedAgents.length) {
            patch({ selectedAgents: status.agents.filter((a) => a.installed).map((a) => a.id) })
          }
        }
        if (status.model?.configured) {
          const list = status.model.models?.length ? status.model.models : [status.model.model]
          setModelSummary(list.length > 1 ? `${status.model.model} (+${list.length - 1})` : status.model.model)
          setModelSaved(true)
        }
        if (status.serverUrl && !isLoopbackUrl(status.serverUrl)) {
          setRemoteServerUrl(status.serverUrl)
          setServerUrl(status.serverUrl)
        }
        if (deepLinkConnectRef.current) {
          setLocalBootState('idle')
          return
        }
        if (status.hub) {
          const checked = await checkServer(status.hub)
          if (live) {
            const resolvedMode = status.mode ?? (isLoopbackUrl(checked.hub.url) ? 'local' : 'remote')
            setMode(resolvedMode)
            patch({ mode: resolvedMode })
            setHub(checked.hub)
            setConnection(checked)
            setLocalBootState('ready')
          }
        } else {
          // Desktop cold first-run without an existing remote hub: auto-start Local Edition immediately
          await startAutoLocal()
          if (live) void scan()
        }
      } else if (getHub()) {
        const checked = await checkServer(getHub()!)
        if (live) setConnection(checked)
      }
    }
    void load().catch(() => undefined)
    return () => { live = false; unsubAgents?.() }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // Sync server daily-digest schedule once connected (unless user edited it here)
  useEffect(() => {
    if (!connection) return
    let live = true
    void new HubClient({ hub: () => connection.hub, retries: 0 })
      .request<{ enabled: boolean; localTime: string; timezone: string }>('GET', '/api/v1/daily-digest')
      .then((res) => {
        if (!live || dailyTouchedRef.current) return
        if (typeof res.timezone === 'string' && res.timezone) setDailyTz(res.timezone)
        if (connection.documents > 0 || res.enabled) {
          setDailyEnabled(Boolean(res.enabled))
          if (typeof res.localTime === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(res.localTime)) {
            setDailyTime(res.localTime)
          }
        }
      })
      .catch(() => undefined)
    return () => { live = false }
  }, [connection?.hub.url, connection?.hub.token, connection?.documents])

  const scan = async (force = false) => {
    if (!bridge) return
    setScanningAgents(true)
    setError('')
    try {
      const setupExt = bridge as NonNullable<typeof bridge> & {
        scanAgents: (input?: { force?: boolean }) => Promise<SetupResult<ScanAgent[]>>
      }
      const list = await setupValue(force ? setupExt.scanAgents({ force: true }) : bridge.scanAgents())
      setAgents(list)
      if (!getPrefs().setup.selectedAgents.length) {
        patch({ selectedAgents: list.filter((a) => a.installed).map((a) => a.id) })
      }
    } catch (e) {
      setError(errorCode(e))
    } finally {
      setScanningAgents(false)
    }
  }
  useEffect(() => {
    if (stage === 'setup' && desktop && (setupStepId === 'model' || setupStepId === 'agents')) void scan()
  }, [stage, setupStepId, desktop]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    setChiefChoice((cur) => pickDefaultChiefBrainChoice(agents, {
      mode,
      modelConfigured: modelSaved,
      currentChoice: cur,
      userTouched: chiefChoiceTouchedRef.current,
    }))
  }, [agents, mode, modelSaved])

  useEffect(() => {
    return subscribeDesktopModelConfigured((info) => {
      if (info.configured) {
        setModelSaved(true)
        if (info.model) {
          const list = info.models?.length ? info.models : [info.model]
          setModelSummary(list.length > 1 ? `${info.model} (+${list.length - 1})` : info.model)
        }
      }
    })
  }, [])

  const launchAiAssistant = async (nextAgentMode: BootstrapAgentMode, fromSheet?: ActiveSheet) => {
    setSetupAgentReturnSheet(fromSheet !== undefined ? fromSheet : sheet)
    setSetupAgentMode(nextAgentMode)
    pendingSetupTargetRef.current = null
    setSheet(null)
    const ready = await resolveDesktopModelConfigured(bridge, modelSaved)
    if (ready) {
      setModelSaved(true)
      setSetupAgentEngine('api')
      setSetupAgentOpen(true)
    } else {
      setQuickApiOpen(true)
    }
  }

  const pasteJoinCode = async () => {
    if (busy) return
    const res = await readClipboardText()
    if (res.ok) {
      setJoinInput(res.text)
      setError('')
      joinInputRef.current?.focus()
      return
    }
    toast(t(res.reason === 'empty' ? 'scan.pasteEmpty' : 'scan.pasteDenied'))
    joinInputRef.current?.focus()
  }

  const migration = useDesktopRemoteMigration({
    bridge,
    onCompleted: async (res) => {
      const checked = await checkServer(res.hub)
      if (!res.hydrated || !isSameHubConfig(getHub(), checked.hub)) {
        docSync.reset()
        setHub(checked.hub)
      }
      setToken(''); setCode(''); setJoinInput('')
      toast(formatMigrationReportToast(t, res.report), { tone: 'ok' })
      enterSetupStage('remote', checked, res.url)
    },
  })

  const connectExisting = () => act(async () => {
    let hub: HubConfig
    let nextRemoteUrl = ''
    if (connectMethod === 'code') {
      if (joinInput.trim() === '') throw new Error('E_CONNECTION_CODE')
      const fallbackUrl = resolveConnectFallbackUrl(
        remoteServerUrl || serverUrl,
        typeof window !== 'undefined' ? window.location.origin : undefined,
        typeof window !== 'undefined' ? window.location.protocol : undefined,
        desktop,
      )
      const parsed = parseConnectionCode(joinInput, fallbackUrl)
      if (parsed === null) throw new Error('E_CONNECTION_CODE')
      nextRemoteUrl = parsed.url
      if (bridge) {
        await migration.startRemoteConnect({
          url: parsed.url,
          code: parsed.code,
          deviceName: deviceName.trim() || undefined,
          ...(allowInsecureHttp ? { allowInsecureHttp: true } : {}),
        })
        return
      } else {
        const joined = await exchangeConnectionCode(parsed, { deviceName: deviceName.trim() || undefined, appVersion: getAppVersion() })
        hub = { url: parsed.url, token: joined.clientToken ?? joined.deviceToken }
      }
    } else {
      const candidate = { url: serverUrl.trim(), token: (token || getHub()?.token || '').trim() }
      if (!candidate.url || !candidate.token) throw new Error('E_VALIDATION')
      nextRemoteUrl = candidate.url
      if (bridge) {
        await migration.startRemoteConnect({
          url: candidate.url,
          clientToken: candidate.token,
          ...(code.trim() ? { pairingCode: code.trim() } : {}),
          ...(allowInsecureHttp ? { allowInsecureHttp: true } : {}),
        })
        return
      } else {
        hub = candidate
      }
    }
    const checked = await checkServer(hub)
    docSync.reset()
    setHub(checked.hub)
    setToken(''); setCode(''); setJoinInput('')
    enterSetupStage('remote', checked, nextRemoteUrl)
  })

  const startLocalEdition = () => act(async () => {
    if (!bridge) throw new Error('E_DESKTOP_REQUIRED')
    const started = await setupValue(bridge.startLocal())
    if (started.deviceId) setLocalDeviceId(started.deviceId)
    const checked = await checkServer(started.hub)
    docSync.reset()
    setHub(checked.hub)
    enterSetupStage('local', checked)
  })

  const {
    chiefCandidates,
    readyChiefCandidates,
    installedAgents,
    missingAgents,
  } = useMemo(() => partitionOnboardingAgents(agents), [agents])

  const effectiveChiefChoice: ChiefBrainChoice = chiefDeferred ? { kind: 'api' } : chiefChoice
  const selectedLocalChiefAgent = useMemo(
    () => (effectiveChiefChoice.kind === 'local'
      ? chiefCandidates.find((a) => a.id.toLowerCase() === effectiveChiefChoice.agentId) ?? null
      : null),
    [chiefCandidates, effectiveChiefChoice],
  )
  const step2WorkAgents = useMemo(
    () => otherInstalledAgentsForStep2(agents, effectiveChiefChoice),
    [agents, effectiveChiefChoice],
  )
  const hasStep2WorkAgents = step2WorkAgents.length > 0
  const showDesktopStepper = hasStep2WorkAgents || setupStepId === 'agents' || chiefCandidates.length === 0

  const selectedInstalledIds = useMemo(
    () => installedAgents.filter((a) => p.setup.selectedAgents.includes(a.id)).map((a) => a.id),
    [installedAgents, p.setup.selectedAgents],
  )
  const hasExistingDocs = Boolean(connection && connection.documents > 0)

  const handleModelConfigured = async (info: { latencyMs: number; model: string; models: string[] }) => {
    setModelResult(info.latencyMs)
    setModelSaved(true)
    setModelSummary(info.models.length > 1 ? `${info.model} (+${info.models.length - 1})` : info.model)
    setChiefDeferred(false)
    chiefChoiceTouchedRef.current = true
    setChiefChoice({ kind: 'api' })
    patch({ modelDeferred: false })
    if (desktop) {
      if (installedAgents.length > 0) {
        setSetupIdx(1)
        setError('')
      } else {
        void finishAndEnter({ fromModelConfigured: true })
      }
    }
    if (!bridge) return
    try {
      const status = await setupValue(bridge.status())
      if (status.deviceId) setLocalDeviceId(status.deviceId)
      if (status.mode) { setMode(status.mode); patch({ mode: status.mode }) }
      if (status.hub) {
        const checked = await checkServer(status.hub)
        setHub(checked.hub)
        setConnection(checked)
      }
    } catch { /* non-fatal */ }
  }

  const saveDailySchedule = async (hub: HubConfig) => {
    try {
      const tz = localTimeZone()
      await new HubClient({ hub: () => hub, retries: 0 }).request('PATCH', '/api/v1/daily-digest', {
        body: { enabled: dailyEnabled, localTime: dailyTime, timezone: tz },
      })
      setDailyTz(tz)
    } catch { /* Older hubs or offline digest service should never block onboarding completion. */ }
  }

  const finishAndEnter = (opts?: {
    deferModel?: boolean
    fromModelConfigured?: boolean
    skipChiefLocalBind?: boolean
    localChief?: Extract<ChiefBrainChoice, { kind: 'local' }>
  }) => act(async () => {
    let activeConn = connection
    if (!activeConn && desktop && bridge && mode === 'local') {
      activeConn = await startAutoLocal()
    }
    if (!activeConn) throw new Error('E_CONNECTION_REQUIRED')
    if (desktop && bridge) {
      const activeLocalChief = (opts?.skipChiefLocalBind || opts?.fromModelConfigured || chiefDeferred)
        ? null
        : (opts?.localChief ?? (chiefChoice.kind === 'local' ? chiefChoice : null))

      if (activeLocalChief) {
        const workIds = step2WorkAgents
          .filter((a) => p.setup.selectedAgents.includes(a.id))
          .map((a) => a.id)
        const bound = await bindChiefToLocalAgent({
          hub: activeConn.hub,
          bridge,
          targetAgentId: activeLocalChief.agentId,
          executorKind: activeLocalChief.executorKind,
          selectedAgentIds: workIds,
          deviceId: localDeviceId,
          reason: 'onboarding_local_chief',
        })
        setLocalDeviceId(bound.deviceId)
        setAgentsEnabled(true)
        patch({
          selectedAgents: bound.enabledIds,
          agentsDeferred: false,
          modelDeferred: false,
        })
      } else {
        if (selectedInstalledIds.length > 0 && !agentsEnabled) {
          await setupValue(bridge.enableAgents({ ids: selectedInstalledIds }))
          setAgentsEnabled(true)
          patch({ agentsDeferred: false })
        } else if (!selectedInstalledIds.length) {
          patch({ agentsDeferred: true })
        }
        if (opts?.deferModel || (!opts?.fromModelConfigured && !modelSaved && modelResult === null)) {
          patch({ modelDeferred: true })
        }
      }
    }
    const checked = await checkServer(activeConn.hub)
    patch({ dailyEnabled, dailyTime })
    if (checked.documents === 0 || dailyTouchedRef.current) await saveDailySchedule(checked.hub)
    if (checked.documents === 0) {
      const r = await initializeDocuments(checked.hub, p.pack, lang, p.setup.documentTypes)
      docSync.acceptCommitted(r.documents)
    }
    const cur = getPrefs()
    setPrefs({
      packApplied: true,
      onboardingDone: true,
      guideDone: cur.onboardingDone ? cur.guideDone : false,
      setup: { ...cur.setup, version: 4, step: 1, mode, dailyEnabled, dailyTime },
    })
    toast(t('first.done'), { tone: 'ok' })
    go(bp === 'phone' && cur.mobileLayoutStyle === 'roster' ? 'today' : 'chat')
  })

  const skipModelStep = () => {
    setChiefDeferred(true)
    if (!modelSaved && modelResult === null) patch({ modelDeferred: true })
    setSetupIdx(1)
    setError('')
  }

  const selectLocalChiefOption = (a: ScanAgent) => {
    const kind = executorKindForChiefScanAgent(a)
    if (!kind || a.readiness !== 'ready' || busy) return
    chiefChoiceTouchedRef.current = true
    setChiefDeferred(false)
    setError('')
    setChiefChoice({ kind: 'local', agentId: a.id.toLowerCase() as ChiefEligibleLocalId, executorKind: kind })
  }

  const selectApiChiefOption = () => {
    if (busy) return
    chiefChoiceTouchedRef.current = true
    setChiefDeferred(false)
    setError('')
    setChiefChoice({ kind: 'api' })
  }

  const continueWithLocalChief = () => {
    if (busy || chiefChoice.kind !== 'local') return
    setChiefDeferred(false)
    setError('')
    if (hasStep2WorkAgents) {
      setSetupIdx(1)
    } else {
      void finishAndEnter({ localChief: chiefChoice })
    }
  }

  const humanError = (codeStr: string) => {
    if (codeStr === 'E_SECURE_STORAGE_UNAVAILABLE') return t('first.error.keychain')
    if (codeStr === 'E_CONNECTION_CODE') return t('first.join.invalid')
    if (codeStr === 'E_AGENT_NEEDS_LOGIN') return t('first.minimal.errNeedsLogin')
    return t('first.error', { code: errText(t, codeStr) })
  }

  const handleCloseOrPause = () => {
    setToken(''); setCode(''); setSheet(null)
    if (onPause) onPause()
    else setPaused(true)
  }

  const updateDailyEnabled = (v: boolean) => {
    dailyTouchedRef.current = true
    setDailyEnabled(v)
    patch({ dailyEnabled: v })
  }
  const updateDailyTime = (v: string) => {
    if (!v) return
    dailyTouchedRef.current = true
    setDailyTime(v)
    if (!dailyEnabled) setDailyEnabled(true)
    patch({ dailyTime: v, dailyEnabled: true })
  }

  const copyInstallCmd = async () => {
    const ok = await copyText(INSTALL_ONE_LINER)
    toast(t(ok ? 'serverSetup.copied' : 'sources.copyFailed'), { tone: ok ? 'ok' : 'danger' })
  }
  const copyExternalPrompt = async () => {
    const prompt = buildExternalAgentPrompt(lang, { host: '', user: 'root', port: '22', keyPath: '', domain: '' })
    const ok = await copyText(prompt)
    toast(t(ok ? 'serverSetup.agentHero.copiedPrompt' : 'sources.copyFailed'), { tone: ok ? 'ok' : 'danger' })
  }

  const connectionBadgeLabel = connection
    ? (mode === 'local'
      ? t('first.landing.localConnected')
      : hostLabel(
          (remoteServerUrl && !isLoopbackUrl(remoteServerUrl) ? remoteServerUrl : '')
          || (connection.hub.url && (!desktop || !isLoopbackUrl(connection.hub.url)) ? connection.hub.url : '')
          || (!desktop && typeof window !== 'undefined' ? window.location.origin : 'server'),
        ))
    : ''

  const setupStepMeta: Record<SetupStepId, { label: string; title: string; sub: string }> = {
    model: {
      label: 'first.minimal.stepModel',
      title: 'first.minimal.modelTitle',
      sub: '',
    },
    agents: {
      label: 'first.minimal.stepAgents',
      title: 'first.minimal.agentsTitle',
      sub: '',
    },
    look: {
      label: 'first.step.look',
      title: 'first.look.title',
      sub: 'first.look.sub',
    },
    workspace: {
      label: 'first.step.personalize',
      title: hasExistingDocs ? 'first.personalize.readyTitle' : 'first.personalize.title',
      sub: hasExistingDocs ? 'first.personalize.readySub' : 'first.personalize.sub',
    },
  }

  const isDesktopMinimal = !paused && stage === 'setup' && desktop

  return (
    <div className={cx('onb', stage === 'connect' && !paused && 'is-landing', isDesktopMinimal && 'is-desktop-minimal')} ref={root} role="dialog" aria-modal="true" aria-label={t('onboarding.title')}>
      {/* ================= PAUSED STATE ================= */}
      {paused && (
        <main className="onb-main">
          <div className="onb-surface">
            <div className="onb-card">
              <section className="stack gap-4" aria-labelledby="onb-h">
                <div className="onb-head is-hero">
                  <span className="onb-hero-mark" aria-hidden><AiMark size={24} strokeWidth={1.85} /></span>
                  <div className="stack gap-1">
                    <h1 id="onb-h" ref={head} tabIndex={-1}>{t('first.paused')}</h1>
                    <p className="muted onb-sub">{t('first.paused.sub')}</p>
                  </div>
                </div>
              </section>
            </div>
            <footer className="onb-foot">
              <Button variant="primary" size="lg" block onClick={() => setPaused(false)}>{t('first.continue')}</Button>
            </footer>
          </div>
        </main>
      )}

      {/* ================= STAGE 1: SCHEME 1 AIRY QUIET-CAT LANDING ================= */}
      {!paused && stage === 'connect' && (
        <div className="desktop-onb-shell">
          <header className="desktop-onb-top">
            <div className="mobile-top-actions">
              <LangQuickSwitch value={lang} onChange={setLang} disabled={busy} variant="pill" />
              <button
                type="button"
                className="mobile-util-pill"
                onClick={() => setSheet('look')}
                aria-label={t('mobileSetup.lookTitle')}
              >
                <Palette size={15} strokeWidth={1.9} aria-hidden />
                <span>{t('mobileSetup.look')}</span>
              </button>
              <button
                type="button"
                className="mobile-util-icon"
                onClick={() => setSheet('guide')}
                aria-label={t('first.landing.helpAria')}
              >
                <HelpCircle size={17} strokeWidth={1.85} aria-hidden />
              </button>
              <button
                type="button"
                className="mobile-util-pill"
                disabled={busy}
                onClick={handleCloseOrPause}
              >
                {p.onboardingDone && <X size={14} strokeWidth={2} aria-hidden />}
                <span>{t(p.onboardingDone ? 'first.close' : 'first.pause')}</span>
              </button>
            </div>
          </header>

          <div className="desktop-onb-center">
            <section className="desktop-onb-hero" aria-labelledby="onb-h">
              <div className="mobile-hero-mark-wrap" aria-hidden>
                <span className="mobile-hero-halo" />
                <span className="mobile-hero-emblem">
                  <AiMark size={38} strokeWidth={1.85} />
                </span>
              </div>
              <span className="mobile-hero-brand">ANYWHEREAI</span>
              <h1 id="onb-h" ref={head} tabIndex={-1} className="desktop-onb-title">
                {t('first.landing.title')}
              </h1>
              <p className="desktop-onb-sub">{t('first.landing.sub')}</p>

              {connection && (
                <div className="desktop-onb-resume">
                  <div className="mobile-existing-copy">
                    <span className="mobile-existing-dot" aria-hidden />
                    <span className="mobile-existing-url">
                      {t('first.landing.connectedSummary', { target: connectionBadgeLabel })}
                    </span>
                  </div>
                  <Button
                    size="sm"
                    variant="ghost"
                    icon={ArrowRight}
                    onClick={() => { setStage('setup'); setSetupIdx(0); setError('') }}
                  >
                    {t('first.landing.continueSetup')}
                  </Button>
                </div>
              )}

              {error && !sheet && (
                <p className="mobile-err-banner" style={{ maxWidth: 420 }} role="alert">{humanError(error)}</p>
              )}
            </section>

            <footer className="desktop-onb-dock">
              {desktop ? (
                <>
                  <Button
                    variant="primary"
                    size="lg"
                    block
                    icon={ServerCog}
                    disabled={busy}
                    className="mobile-primary-cta"
                    onClick={() => { setError(''); setSheet('deploy') }}
                  >
                    {t('first.landing.deployPrimary')}
                  </Button>
                  <div className="mobile-dock-sub">
                    <button
                      type="button"
                      className="mobile-soft-cta"
                      disabled={busy}
                      onClick={() => { setError(''); setSheet('connect') }}
                    >
                      <Link2 size={16} strokeWidth={1.9} aria-hidden />
                      <span>{t('first.landing.connectExisting')}</span>
                    </button>
                    <button
                      type="button"
                      className="mobile-soft-cta"
                      disabled={busy}
                      onClick={() => { setError(''); setSheet('local') }}
                    >
                      <Laptop size={16} strokeWidth={1.9} aria-hidden />
                      <span>{t('first.landing.localEdition')}</span>
                    </button>
                  </div>
                </>
              ) : (
                <>
                  <Button
                    variant="primary"
                    size="lg"
                    block
                    icon={Link2}
                    disabled={busy}
                    className="mobile-primary-cta"
                    onClick={() => { setError(''); setSheet('connect') }}
                  >
                    {t('first.landing.connectExisting')}
                  </Button>
                  <div className="mobile-dock-sub is-single">
                    <button
                      type="button"
                      className="mobile-soft-cta"
                      disabled={busy}
                      onClick={() => { setError(''); setSheet('deploy') }}
                    >
                      <ServerCog size={16} strokeWidth={1.9} aria-hidden />
                      <span>{t('first.landing.deployPrimary')}</span>
                    </button>
                  </div>
                </>
              )}

              <button
                type="button"
                className="mobile-guide-link"
                onClick={() => { setError(''); setSheet('cli') }}
              >
                {t('first.landing.cliLink')}
              </button>
            </footer>
          </div>
        </div>
      )}

      {/* ================= STAGE 2A: DESKTOP MINIMAL 2-PAGE SETUP (SCHEME A) ================= */}
      {!paused && stage === 'setup' && desktop && (
        <div className="onb-min-shell" data-testid="desktop-quick-setup">
          <header className="onb-min-top">
            <div className="onb-min-top-left">
              {connection ? (
                <span className="onb-min-status">
                  <span className="dot dot-ok" aria-hidden />
                  <span>{mode === 'local' ? t('first.minimal.localBadge') : connectionBadgeLabel}</span>
                </span>
              ) : localBootState === 'starting' ? (
                <span className="onb-min-status">
                  <Loader2 size={12} className="spin" aria-hidden />
                  <span>{t('first.minimal.localStarting')}</span>
                </span>
              ) : localBootState === 'error' ? (
                <span className="onb-min-status is-err">
                  <span className="dot dot-danger" aria-hidden />
                  <span>{t('first.minimal.localError')}</span>
                </span>
              ) : (
                <span className="onb-min-status">
                  <span className="dot dot-ok" aria-hidden />
                  <span>{t('first.minimal.localBadge')}</span>
                </span>
              )}
            </div>

            {showDesktopStepper ? (
              <nav className="onb-min-steps" aria-label={t('onboarding.step', { n: safeSetupIdx + 1, m: setupSteps.length })}>
                <button
                  type="button"
                  disabled={busy}
                  className={cx(
                    'onb-min-step',
                    setupStepId === 'model' && 'is-active',
                    setupStepId === 'agents' && (modelSaved || Boolean(selectedLocalChiefAgent)) && 'is-done',
                  )}
                  onClick={() => { setSetupIdx(0); setError('') }}
                >
                  <span className="onb-min-step-num">
                    {setupStepId === 'agents' && (modelSaved || Boolean(selectedLocalChiefAgent))
                      ? <Check size={10} strokeWidth={2.8} aria-hidden />
                      : '1'}
                  </span>
                  <span>{t(chiefCandidates.length > 0 ? 'first.minimal.stepChief' : 'first.minimal.stepModel')}</span>
                </button>
                <span className="onb-min-step-line" aria-hidden />
                <button
                  type="button"
                  disabled={busy}
                  className={cx('onb-min-step', setupStepId === 'agents' && 'is-active')}
                  onClick={() => { setSetupIdx(1); setError('') }}
                >
                  <span className="onb-min-step-num">2</span>
                  <span>{t('first.minimal.stepAgents')}</span>
                </button>
              </nav>
            ) : (
              <span className="onb-min-single-step" aria-hidden>{t('first.minimal.stepChief')}</span>
            )}

            <div className="onb-min-top-right">
              <LangQuickSwitch value={lang} onChange={setLang} disabled={busy} variant="minimal" />
              <button
                type="button"
                className="onb-min-top-btn is-icon"
                disabled={busy}
                aria-label={t('mobileSetup.lookTitle')}
                title={t('mobileSetup.look')}
                onClick={() => setSheet('look')}
              >
                <Palette size={14} strokeWidth={1.85} aria-hidden />
              </button>
              <button
                type="button"
                className="onb-min-top-btn"
                disabled={busy}
                onClick={handleCloseOrPause}
              >
                {p.onboardingDone && <X size={13} strokeWidth={2} aria-hidden />}
                <span>{t(p.onboardingDone ? 'first.close' : 'first.minimal.later')}</span>
              </button>
            </div>
          </header>

          <main className="onb-min-main">
            <div className="onb-min-col">
              {localBootState === 'error' && !connection && (
                <div className="onb-min-alert" role="alert">
                  <span>{humanError(localBootError || 'E_SETUP_FAILED')}</span>
                  <Button size="sm" variant="secondary" disabled={busy} onClick={() => void startAutoLocal().catch(() => undefined)}>
                    {t('first.quickSetup.retryLocal')}
                  </Button>
                </div>
              )}

              {/* ---------- Page 1: Chief Brain (Local Agent or Model API) ---------- */}
              {setupStepId === 'model' && (
                <section className="onb-min-page" aria-labelledby="onb-h" data-testid="onb-model-api-card">
                  <div className="onb-min-hero">
                    <div className="onb-min-cat" aria-hidden>
                      <span className="onb-min-cat-halo" />
                      <AiMark size={27} />
                    </div>
                    <h1 id="onb-h" ref={head} tabIndex={-1} className="onb-min-title">
                      {t(chiefCandidates.length > 0 ? 'first.minimal.chiefTitle' : 'first.minimal.modelTitle')}
                    </h1>
                    {chiefCandidates.length > 0 && (
                      <p className="onb-min-sub">
                        {t(readyChiefCandidates.length > 0 ? 'first.minimal.chiefSubLocalReady' : 'first.minimal.chiefSubNeedsLogin')}
                      </p>
                    )}
                    {chiefCandidates.length === 0 && scanningAgents && (
                      <span className="onb-min-scanning" role="status">
                        <Loader2 size={12} className="spin" aria-hidden />
                        <span>{t('first.minimal.scanningLocal')}</span>
                      </span>
                    )}
                  </div>

                  {chiefCandidates.length > 0 ? (
                    <div className="onb-min-brain-wrap">
                      <div className="onb-min-brain-list" role="radiogroup" aria-label={t('first.minimal.chiefTitle')}>
                        {chiefCandidates.map((a) => {
                          const isReady = a.readiness === 'ready'
                          const isNeedsLogin = a.readiness === 'needs_login'
                          const selected = chiefChoice.kind === 'local' && chiefChoice.agentId === a.id.toLowerCase() && !chiefDeferred
                          const brand = brandOfAgent(a)
                          return (
                            <div
                              key={a.id}
                              data-testid={`onb-chief-local-option-${a.id}`}
                              role="radio"
                              aria-checked={selected}
                              aria-disabled={!isReady || busy}
                              tabIndex={isReady && !busy ? 0 : -1}
                              className={cx('onb-min-brain-opt', selected && 'is-on', !isReady && 'is-disabled')}
                              onClick={() => { if (isReady) selectLocalChiefOption(a) }}
                              onKeyDown={(e) => {
                                if ((e.key === 'Enter' || e.key === ' ') && isReady) {
                                  e.preventDefault()
                                  selectLocalChiefOption(a)
                                }
                              }}
                            >
                              <div className="onb-min-brain-row">
                                <span className={cx('onb-min-brain-radio', selected && 'is-on')} aria-hidden>
                                  {selected && <span className="onb-min-brain-radio-dot" />}
                                </span>
                                <span className="onb-min-agent-ic" aria-hidden>
                                  {brand ? <BrandIcon brand={brand} variant="mono" size={16} /> : <Terminal size={15} />}
                                </span>
                                <div className="onb-min-brain-meta">
                                  <div className="onb-min-brain-head">
                                    <span className="onb-min-agent-name">{a.name}</span>
                                    {a.version && <span className="onb-min-agent-ver">{a.version}</span>}
                                    {isReady ? (
                                      <span className="onb-min-brain-tag is-ok">{t('first.minimal.localReadyTag')}</span>
                                    ) : isNeedsLogin ? (
                                      <span className="onb-min-brain-tag is-warn">{t('first.minimal.localNeedsLoginTag')}</span>
                                    ) : null}
                                  </div>
                                  <span className="onb-min-brain-sub">{t('first.minimal.localChiefSub')}</span>
                                </div>
                                {isNeedsLogin && (
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="secondary"
                                    data-testid={`onb-chief-login-${a.id}`}
                                    disabled={busy}
                                    onClick={(e) => {
                                      e.stopPropagation()
                                      setLoginScanAgent(a)
                                    }}
                                  >
                                    {t('first.minimal.localSignInBtn')}
                                  </Button>
                                )}
                              </div>
                            </div>
                          )
                        })}

                        {/* Built-in DSH Engine (Model API) peer option */}
                        <div
                          data-testid="onb-chief-api-option"
                          className={cx('onb-min-brain-opt is-api', chiefChoice.kind === 'api' && 'is-on')}
                        >
                          <div
                            role="radio"
                            aria-checked={chiefChoice.kind === 'api'}
                            tabIndex={busy ? -1 : 0}
                            className="onb-min-brain-row is-clickable"
                            onClick={selectApiChiefOption}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault()
                                selectApiChiefOption()
                              }
                            }}
                          >
                            <span className={cx('onb-min-brain-radio', chiefChoice.kind === 'api' && 'is-on')} aria-hidden>
                              {chiefChoice.kind === 'api' && <span className="onb-min-brain-radio-dot" />}
                            </span>
                            <span className="onb-min-agent-ic" aria-hidden>
                              <KeyRound size={15} strokeWidth={1.85} />
                            </span>
                            <div className="onb-min-brain-meta">
                              <div className="onb-min-brain-head">
                                <span className="onb-min-agent-name">{t('first.minimal.apiChiefTitle')}</span>
                                {(mode === 'remote' || readyChiefCandidates.length === 0) && (
                                  <span className="onb-min-brain-tag is-rec">{t('onboarding.recommended')}</span>
                                )}
                                {modelSaved && modelSummary && (
                                  <span className="onb-min-brain-tag is-ok">{modelSummary}</span>
                                )}
                              </div>
                              <span className="onb-min-brain-sub">{t('first.minimal.apiChiefSub')}</span>
                            </div>
                          </div>

                          {chiefChoice.kind === 'api' && (
                            <div className="onb-min-api-inline">
                              <ModelApiForm
                                minimal
                                idPrefix="setup-api"
                                disabled={busy}
                                submitLabel={hasStep2WorkAgents ? t('first.minimal.verifyNext') : t('first.minimal.verifyEnter')}
                                onStatusLoaded={(s) => {
                                  if (s.configured) {
                                    setModelSaved(true)
                                    setModelSummary(s.models.length > 1 ? `${s.model} (+${s.models.length - 1})` : s.model)
                                  }
                                }}
                                onConfigured={handleModelConfigured}
                                onSkip={skipModelStep}
                              />
                            </div>
                          )}
                        </div>
                      </div>

                      {chiefChoice.kind === 'local' && selectedLocalChiefAgent && (
                        <>
                          <p className="onb-min-brain-note" role="note">
                            {t('first.minimal.localChiefNote')}
                          </p>
                          {error && <p className="onb-result is-bad model-min-err" role="alert">{humanError(error)}</p>}
                          <div className="model-min-actions">
                            <Button
                              variant="primary"
                              size="lg"
                              block
                              className="model-min-submit"
                              data-testid="onb-chief-local-cta"
                              disabled={busy}
                              onClick={continueWithLocalChief}
                            >
                              {busy ? (
                                <>
                                  <Loader2 size={15} className="spin" aria-hidden />
                                  <span>{t('first.busy')}</span>
                                </>
                              ) : (
                                <>
                                  <span>
                                    {t(
                                      hasStep2WorkAgents ? 'first.minimal.useLocalNext' : 'first.minimal.useLocalEnter',
                                      { name: selectedLocalChiefAgent.name },
                                    )}
                                  </span>
                                  <ArrowRight size={15} aria-hidden />
                                </>
                              )}
                            </Button>
                            <button
                              type="button"
                              className="model-min-skip"
                              disabled={busy}
                              onClick={() => {
                                if (hasStep2WorkAgents) {
                                  skipModelStep()
                                } else {
                                  void finishAndEnter({ deferModel: true, skipChiefLocalBind: true })
                                }
                              }}
                            >
                              {t('first.minimal.skip')}
                            </button>
                          </div>
                        </>
                      )}
                    </div>
                  ) : (
                    <ModelApiForm
                      minimal
                      idPrefix="setup-api"
                      disabled={busy}
                      onStatusLoaded={(s) => {
                        if (s.configured) {
                          setModelSaved(true)
                          setModelSummary(s.models.length > 1 ? `${s.model} (+${s.models.length - 1})` : s.model)
                        }
                      }}
                      onConfigured={handleModelConfigured}
                      onSkip={skipModelStep}
                    />
                  )}
                </section>
              )}

              {/* ---------- Page 2: Local Work Agents ---------- */}
              {setupStepId === 'agents' && (
                <section className="onb-min-page" aria-labelledby="onb-h" data-testid="onb-local-agents-card">
                  <div className="onb-min-hero">
                    {selectedLocalChiefAgent ? (
                      <button
                        type="button"
                        className="onb-min-model-pill"
                        onClick={() => { setSetupIdx(0); setError('') }}
                      >
                        <Check size={12} aria-hidden />
                        <span>{t('first.minimal.chiefPickedPill', { name: selectedLocalChiefAgent.name })}</span>
                      </button>
                    ) : modelSaved && modelSummary ? (
                      <button
                        type="button"
                        className="onb-min-model-pill"
                        onClick={() => { setSetupIdx(0); setError('') }}
                      >
                        <Check size={12} aria-hidden />
                        <code>{modelSummary}</code>
                      </button>
                    ) : (
                      <div className="onb-min-cat" aria-hidden>
                        <span className="onb-min-cat-halo" />
                        <AiMark size={27} />
                      </div>
                    )}
                    <h1 id="onb-h" ref={head} tabIndex={-1} className="onb-min-title">
                      {t('first.minimal.agentsTitle')}
                    </h1>
                    {selectedLocalChiefAgent && (
                      <p className="onb-min-sub">{t('first.minimal.agentsSubWithLocalChief')}</p>
                    )}
                  </div>

                  <div className="onb-min-agents-wrap">
                    <div className="onb-min-agents-list">
                      {scanningAgents && agents.length === 0 ? (
                        <div className="onb-min-agents-empty" role="status">
                          <span className="onb-min-scanning">
                            <Loader2 size={13} className="spin" aria-hidden />
                            <span>{t('first.minimal.scanning')}</span>
                          </span>
                        </div>
                      ) : step2WorkAgents.length > 0 ? (
                        step2WorkAgents.map((a) => {
                          const checked = p.setup.selectedAgents.includes(a.id)
                          const brand = brandOfAgent(a)
                          return (
                            <div key={a.id} className="onb-min-agent-row">
                              <div className="onb-min-agent-left">
                                <span className="onb-min-agent-ic" aria-hidden>
                                  {brand ? <BrandIcon brand={brand} variant="mono" size={16} /> : <Terminal size={15} />}
                                </span>
                                <div className="onb-min-agent-meta">
                                  <span className="onb-min-agent-name">{a.name}</span>
                                  {a.version && <span className="onb-min-agent-ver">{a.version}</span>}
                                </div>
                              </div>
                              <Switch
                                checked={checked}
                                label={a.name}
                                onChange={(next) => {
                                  if (busy) return
                                  setAgentsEnabled(false)
                                  patch({
                                    selectedAgents: next
                                      ? [...new Set([...p.setup.selectedAgents, a.id])]
                                      : p.setup.selectedAgents.filter((id) => id !== a.id),
                                  })
                                }}
                              />
                            </div>
                          )
                        })
                      ) : selectedLocalChiefAgent ? (
                        <div className="onb-min-agents-empty">
                          <span>{t('first.minimal.noOtherAgents', { name: selectedLocalChiefAgent.name })}</span>
                          <button
                            type="button"
                            className="model-min-link is-strong"
                            disabled={busy || scanningAgents}
                            onClick={() => void scan(true)}
                          >
                            {scanningAgents ? <Loader2 size={12} className="spin" aria-hidden /> : <RefreshCw size={12} aria-hidden />}
                            <span>{t('first.agents.scan')}</span>
                          </button>
                        </div>
                      ) : (
                        <div className="onb-min-agents-empty">
                          <span>{t('first.minimal.noAgents')}</span>
                          <button
                            type="button"
                            className="model-min-link is-strong"
                            disabled={busy || scanningAgents}
                            onClick={() => void scan(true)}
                          >
                            {scanningAgents ? <Loader2 size={12} className="spin" aria-hidden /> : <RefreshCw size={12} aria-hidden />}
                            <span>{t('first.agents.scan')}</span>
                          </button>
                        </div>
                      )}
                    </div>

                    {(missingAgents.length > 0 || installedAgents.length > 0) && (
                      <div className="onb-min-agents-util">
                        {missingAgents.length > 0 ? (
                          <button
                            type="button"
                            className="model-min-link"
                            aria-expanded={missingAgentsOpen}
                            onClick={() => setMissingAgentsOpen((v) => !v)}
                          >
                            <span>{t('first.minimal.notInstalledCount', { n: missingAgents.length })}</span>
                            <ChevronDown size={11.5} className={cx('model-min-chev', missingAgentsOpen && 'is-open')} aria-hidden />
                          </button>
                        ) : <span />}

                        {installedAgents.length > 0 && (
                          <button
                            type="button"
                            className="model-min-link"
                            disabled={busy || scanningAgents}
                            onClick={() => void scan(true)}
                          >
                            {scanningAgents ? <Loader2 size={12} className="spin" aria-hidden /> : <RefreshCw size={12} aria-hidden />}
                            <span>{t('first.agents.scan')}</span>
                          </button>
                        )}
                      </div>
                    )}

                    {missingAgentsOpen && missingAgents.length > 0 && (
                      <div className="onb-min-missing">
                        {missingAgents.map((a) => {
                          const brand = brandOfAgent(a)
                          return (
                            <span key={a.id} className="onb-min-missing-chip">
                              {brand ? <BrandIcon brand={brand} variant="mono" size={12} /> : <Terminal size={12} aria-hidden />}
                              <span>{a.name}</span>
                            </span>
                          )
                        })}
                      </div>
                    )}
                  </div>

                  {error && <p className="onb-result is-bad model-min-err" role="alert">{humanError(error)}</p>}

                  <div className="onb-min-agent-actions">
                    <Button
                      variant="secondary"
                      size="lg"
                      icon={ArrowLeft}
                      className="onb-min-back-btn"
                      disabled={busy}
                      onClick={() => { setSetupIdx(0); setError('') }}
                    >
                      {t('onboarding.back')}
                    </Button>
                    <Button
                      variant="primary"
                      size="lg"
                      className="model-min-submit grow"
                      data-testid="onb-enter-chat"
                      disabled={busy}
                      onClick={() => void finishAndEnter()}
                    >
                      {busy ? (
                        <>
                          <Loader2 size={15} className="spin" aria-hidden />
                          <span>{t('first.busy')}</span>
                        </>
                      ) : (
                        <>
                          <span>{t('first.minimal.enterChat')}</span>
                          <ArrowRight size={15} aria-hidden />
                        </>
                      )}
                    </Button>
                  </div>
                </section>
              )}
            </div>
          </main>

          <footer className="onb-min-foot" data-testid="onb-remote-footer">
            <button
              type="button"
              className="model-min-link"
              disabled={busy}
              onClick={() => { setError(''); setSheet('connect') }}
            >
              {t('first.minimal.connectLink')}
            </button>
            <span className="onb-min-foot-dot" aria-hidden>·</span>
            <button
              type="button"
              className="model-min-link"
              disabled={busy}
              onClick={() => { setError(''); setSheet('deploy') }}
            >
              {t('first.minimal.deployLink')}
            </button>
          </footer>
        </div>
      )}

      {/* ================= STAGE 2B: WEB MULTI-STEP POST-CONNECT SETUP ================= */}
      {!paused && stage === 'setup' && !desktop && (
        <>
          <div className="onb-top-bar">
            <header className="onb-top">
              <div className="row gap-2" style={{ alignItems: 'center' }}>
                <span className="onb-brand-mark" aria-hidden><AiMark size={15} strokeWidth={2} /></span>
                <strong className="onb-brand">AnywhereAI</strong>
                {connection && (
                  <Pill tone="ok">{mode === 'local' ? t('first.quickSetup.localReady') : connectionBadgeLabel}</Pill>
                )}
              </div>

              {setupSteps.length > 1 && (
                <nav className="onb-stepper" aria-label={t('onboarding.step', { n: safeSetupIdx + 1, m: setupSteps.length })}>
                  {setupSteps.map((s, idx) => {
                    const clickable = !busy && idx !== safeSetupIdx
                    const isDone = idx < safeSetupIdx
                    return (
                      <button
                        key={s}
                        type="button"
                        disabled={!clickable}
                        className={cx('onb-step-pill', idx === safeSetupIdx && 'is-active', isDone && 'is-done', clickable && 'is-clickable')}
                        onClick={() => { if (clickable) { setSetupIdx(idx); setError('') } }}
                      >
                        <span className="onb-step-num">{isDone ? <Check size={11} strokeWidth={2.6} aria-hidden /> : idx + 1}</span>
                        <span>{t(setupStepMeta[s].label)}</span>
                      </button>
                    )
                  })}
                </nav>
              )}

              <div className="row gap-2" style={{ alignItems: 'center' }}>
                {!showMobileLayoutInSetup && (
                  <Button variant="ghost" size="sm" icon={Palette} disabled={busy} onClick={() => setSheet('look')}>
                    {t('mobileSetup.look')}
                  </Button>
                )}
                <Button variant="ghost" size="sm" disabled={busy} onClick={() => { setStage('connect'); setError('') }}>
                  {t('first.setup.switchServer')}
                </Button>
                <Button variant="ghost" size="sm" icon={p.onboardingDone ? X : undefined} disabled={busy} onClick={handleCloseOrPause}>
                  {t(p.onboardingDone ? 'first.close' : 'first.pause')}
                </Button>
              </div>
            </header>
          </div>

          <main className="onb-main">
            <div className="onb-surface">
              <div className="onb-card">
                <section className="stack gap-5" aria-labelledby="onb-h">
                  <div className="onb-head">
                    <div className="stack gap-1">
                      <h1 id="onb-h" ref={head} tabIndex={-1}>{t(setupStepMeta[setupStepId].title)}</h1>
                      <p className="muted onb-sub">{t(setupStepMeta[setupStepId].sub)}</p>
                    </div>
                  </div>

                  {/* ---------- Setup Step 2: Appearance & Language ---------- */}
                  {setupStepId === 'look' && (
                    <div className="stack gap-4">
                      <div className="stack gap-2">
                        <span className="onb-sec-label">{t('first.welcome.langLabel')}</span>
                        <div className="onb-lang-grid" role="radiogroup" aria-label={t('onboarding.s1.lang')}>
                          {([
                            { id: 'zh', name: '简体中文', sub: '中文界面、文档模板与汇报' },
                            { id: 'en', name: 'English', sub: 'English UI, templates & reports' },
                          ] as const).map((opt) => {
                            const active = lang === opt.id
                            return (
                              <button
                                key={opt.id}
                                type="button"
                                role="radio"
                                aria-checked={active}
                                className={cx('onb-choice-card', active && 'is-on')}
                                onClick={() => setLang(opt.id)}
                              >
                                <div className="row between gap-2" style={{ width: '100%' }}>
                                  <strong>{opt.name}</strong>
                                  <span className={cx('onb-radio-dot', active && 'is-on')} aria-hidden>
                                    {active && <Check size={11} strokeWidth={2.8} />}
                                  </span>
                                </div>
                                <span className="settings-hint">{opt.sub}</span>
                              </button>
                            )
                          })}
                        </div>
                      </div>

                      <div className="onb-look-panel">
                        <div className="onb-look-row">
                          <div className="stack gap-1">
                            <span className="onb-sec-label">{t('settings.look.theme')}</span>
                            <span className="settings-hint">{t('first.welcome.themeHint')}</span>
                          </div>
                          <ThemeModePicker label={t('settings.look.theme')} value={theme} onChange={setTheme} />
                        </div>

                        <div className="onb-look-divider" />

                        <div className="stack gap-3">
                          <div className="row between gap-2 wrap" style={{ alignItems: 'baseline' }}>
                            <span className="onb-sec-label">{t('settings.look.accent')}</span>
                            <span className="settings-hint">{t('first.welcome.accentHint')}</span>
                          </div>
                          <AccentSwatchPicker label={t('settings.look.accent')} value={accent} onChange={setAccent} />
                        </div>

                        {showMobileLayoutInSetup && (
                          <>
                            <div className="onb-look-divider" />
                            <div className="stack gap-2">
                              <div className="row between gap-2 wrap" style={{ alignItems: 'baseline' }}>
                                <span className="onb-sec-label">{t('settings.look.mobileLayoutStyle')}</span>
                                <span className="settings-hint">{t('mobileSetup.layoutSectionHint')}</span>
                              </div>
                              <MobileLayoutPreview value={p.mobileLayoutStyle} compact />
                              <MobileLayoutStylePicker
                                variant="segmented"
                                label={t('settings.look.mobileLayoutStyle')}
                                value={p.mobileLayoutStyle}
                                onChange={(v) => setPrefs({ mobileLayoutStyle: v })}
                              />
                            </div>
                          </>
                        )}

                        <div className="onb-look-preview" aria-hidden>
                          <div className="onb-pv-bar">
                            <span className="onb-pv-dot" />
                            <span className="onb-pv-title">{t('first.welcome.previewTitle')}</span>
                            <span className="onb-pv-pill">{t('first.welcome.previewBadge', { time: dailyTime })}</span>
                          </div>
                          <div className="onb-pv-row">
                            <span className="onb-pv-check"><Check size={10} strokeWidth={3} /></span>
                            <span className="onb-pv-task">{t('first.welcome.previewTask')}</span>
                            <span className="onb-pv-cta">{t('first.welcome.previewCta')}</span>
                          </div>
                        </div>
                      </div>
                    </div>
                  )}

                  {/* ---------- Final Setup Step: Daily Digest & Starter Workspace ---------- */}
                  {setupStepId === 'workspace' && (
                    <div className="stack gap-4">
                      {/* Compact Daily Digest */}
                      <div className="onb-digest-card is-compact">
                        <div className="onb-digest-head">
                          <span className="onb-digest-icon" aria-hidden>
                            <CalendarClock size={18} strokeWidth={1.85} />
                          </span>
                          <div className="grow stack gap-1">
                            <strong>{t('first.daily.title')}</strong>
                            <p className="settings-hint">{t('first.daily.lead')}</p>
                          </div>
                          <Switch checked={dailyEnabled} onChange={updateDailyEnabled} label={t('first.daily.title')} />
                        </div>

                        {dailyEnabled && (
                          <div className="onb-digest-picker">
                            <span className="onb-sec-label">{t('first.daily.pickTime')}</span>
                            <div className="onb-time-row">
                              <div className="onb-time-presets" role="radiogroup" aria-label={t('first.daily.pickTime')}>
                                {DAILY_TIME_PRESETS.map((pr) => {
                                  const active = dailyTime === pr.time
                                  return (
                                    <button
                                      key={pr.time}
                                      type="button"
                                      role="radio"
                                      aria-checked={active}
                                      className={cx('onb-time-chip', active && 'is-on')}
                                      onClick={() => updateDailyTime(pr.time)}
                                    >
                                      <strong className="num">{pr.time}</strong>
                                      <span>{t(pr.labelKey)}</span>
                                    </button>
                                  )
                                })}
                              </div>
                              <div className="onb-time-custom">
                                <TimeField
                                  id="setup-daily-time"
                                  value={dailyTime}
                                  ariaLabel={t('settings.daily.time')}
                                  sheetTitle={t('settings.daily.time')}
                                  onChange={updateDailyTime}
                                />
                                <span className="settings-hint">{dailyTz}</span>
                              </div>
                            </div>
                          </div>
                        )}
                      </div>

                      {/* Starter Workspace Templates OR existing docs notice */}
                      {hasExistingDocs ? (
                        <div className="onb-connected-bar" role="status">
                          <Check size={16} aria-hidden />
                          <span>{t('first.docs.existing', { n: connection!.documents })}</span>
                        </div>
                      ) : (
                        <div className="stack gap-2">
                          <div className="stack gap-1">
                            <span className="onb-sec-label">{t('first.workspace.packTitle')}</span>
                            <span className="settings-hint">{t('first.workspace.packSub')}</span>
                          </div>
                          <div className="onb-pack-grid" role="radiogroup" aria-label={t('onboarding.s1.pack')}>
                            {PACKS.map((pack) => (
                              <label key={pack.id} className={cx('onb-pack', p.pack === pack.id && 'is-on')}>
                                <input type="radio" name="setup-pack" checked={p.pack === pack.id} onChange={() => setPrefs({ pack: pack.id })} />
                                <div className="row between gap-2" style={{ alignItems: 'center' }}>
                                  <strong>{pack.name[lang]}</strong>
                                  {pack.id === 'general' && <Pill tone="accent">{t('onboarding.recommended')}</Pill>}
                                </div>
                                <span className="settings-hint">{pack.description[lang]}</span>
                                <span className="onb-tree">{packFolders(pack).slice(0, 4).map((d) => <code key={d}>{d}/</code>)}</span>
                              </label>
                            ))}
                          </div>
                        </div>
                      )}

                      <p className="settings-hint" style={{ margin: 0 }}>{t('first.personalize.moreInSettings')}</p>
                    </div>
                  )}

                  {error && <p className="onb-result is-bad" role="alert">{humanError(error)}</p>}
                </section>
              </div>

              <footer className="onb-foot">
                <Button
                  key={setupStepId}
                  variant="primary"
                  size="lg"
                  className="onb-main-btn"
                  disabled={busy || (setupStepId === 'workspace' && !connection)}
                  onClick={() => {
                    if (setupStepId === 'workspace') { void finishAndEnter(); return }
                    setSetupIdx(Math.min(safeSetupIdx + 1, setupSteps.length - 1))
                    setError('')
                  }}
                >
                  {t(
                    busy
                      ? 'first.busy'
                      : setupStepId === 'workspace'
                        ? 'first.personalize.saveEnter'
                        : 'onboarding.next',
                  )}
                </Button>
                <div className="onb-sec">
                  {safeSetupIdx > 0 ? (
                    <Button variant="ghost" size="lg" icon={ArrowLeft} disabled={busy} onClick={() => { setSetupIdx(Math.max(0, safeSetupIdx - 1)); setError('') }}>
                      {t('onboarding.back')}
                    </Button>
                  ) : (
                    <Button variant="ghost" size="lg" icon={ArrowLeft} disabled={busy} onClick={() => { setStage('connect'); setError('') }}>
                      {t('first.setup.backConnect')}
                    </Button>
                  )}
                </div>
              </footer>
            </div>
          </main>
        </>
      )}

      {/* ================= OVERLAY: QUICK APPEARANCE & LANGUAGE ================= */}
      <Overlay open={sheet === 'look'} onClose={() => setSheet(null)} title={t('mobileSetup.lookTitle')} compact>
        <div className="mobile-sheet-stack">
          <div className="mobile-sheet-sec">
            <span className="mobile-sheet-label">{t('first.welcome.langLabel')}</span>
            <div className="mobile-lang-seg" role="radiogroup" aria-label={t('onboarding.s1.lang')}>
              <button type="button" role="radio" aria-checked={lang === 'zh'} className={cx(lang === 'zh' && 'is-on')} onClick={() => setLang('zh')}>
                简体中文
              </button>
              <button type="button" role="radio" aria-checked={lang === 'en'} className={cx(lang === 'en' && 'is-on')} onClick={() => setLang('en')}>
                English
              </button>
            </div>
          </div>
          <div className="mobile-sheet-sec">
            <span className="mobile-sheet-label">{t('settings.look.theme')}</span>
            <ThemeModePicker label={t('settings.look.theme')} value={theme} onChange={setTheme} />
          </div>
          <div className="mobile-sheet-sec">
            <span className="mobile-sheet-label">{t('settings.look.accent')}</span>
            <AccentSwatchPicker label={t('settings.look.accent')} value={accent} onChange={setAccent} />
          </div>
          {showMobileLayoutInSetup && (
            <div className="mobile-sheet-sec">
              <span className="mobile-sheet-label">{t('settings.look.mobileLayoutStyle')}</span>
              <MobileLayoutStylePicker
                label={t('settings.look.mobileLayoutStyle')}
                value={p.mobileLayoutStyle}
                onChange={(v) => setPrefs({ mobileLayoutStyle: v })}
              />
            </div>
          )}
          <Button variant="primary" size="lg" block onClick={() => setSheet(null)}>
            {t('common.done')}
          </Button>
        </div>
      </Overlay>

      {/* ================= OVERLAY: DEPLOY 24/7 PERSONAL SERVER (3 METHODS) ================= */}
      <Overlay open={sheet === 'deploy'} onClose={() => setSheet(null)} title={t('first.deploy.title')}>
        <div className="stack gap-3">
          <p className="settings-hint" style={{ margin: 0 }}>{t('first.deploy.lead')}</p>

          {desktop && (
            <button
              type="button"
              className="onb-option-card is-featured"
              onClick={() => launchAiAssistant('install-remote', 'deploy')}
            >
              <span className="onb-option-icon is-accent" aria-hidden><MessageSquare size={18} /></span>
              <div className="stack gap-1 grow">
                <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                  <strong>{t('first.deploy.agent.title')}</strong>
                  <Pill tone="accent">{t('live.server.recommended')}</Pill>
                </div>
                <span className="settings-hint">{t('first.deploy.agent.sub')}</span>
              </div>
              <ArrowRight size={16} className="faint" aria-hidden />
            </button>
          )}

          {desktop && (
            <button
              type="button"
              className="onb-option-card"
              onClick={() => { setError(''); setSheet('deploy-ssh') }}
            >
              <span className="onb-option-icon" aria-hidden><ServerCog size={18} /></span>
              <div className="stack gap-1 grow">
                <strong>{t('first.deploy.ssh.title')}</strong>
                <span className="settings-hint">{t('first.deploy.ssh.sub')}</span>
              </div>
              <ArrowRight size={16} className="faint" aria-hidden />
            </button>
          )}

          <button
            type="button"
            className="onb-option-card"
            onClick={() => { setError(''); setSheet('cli') }}
          >
            <span className="onb-option-icon" aria-hidden><Terminal size={18} /></span>
            <div className="stack gap-1 grow">
              <strong>{t('first.deploy.cli.title')}</strong>
              <span className="settings-hint">{t('first.deploy.cli.sub')}</span>
            </div>
            <ArrowRight size={16} className="faint" aria-hidden />
          </button>

          <p className="settings-hint" style={{ margin: '4px 0 0' }}>{t('first.deploy.compatNote')}</p>
        </div>
      </Overlay>

      {/* ================= OVERLAY: GUIDED STEP-BY-STEP SSH INSTALLER ================= */}
      <Overlay
        open={sheet === 'deploy-ssh'}
        onClose={() => setSheet(null)}
        title={t('first.deploy.ssh.title')}
        wide
        headerActions={(
          <Button size="sm" variant="ghost" icon={ArrowLeft} onClick={() => setSheet('deploy')}>
            {t('onboarding.back')}
          </Button>
        )}
      >
        <AgentSetupChat
          view="ssh"
          go={go}
          onOpenAssistant={(sid) => { setSheet(null); setAssistantSession(sid) }}
          onConnected={async (nextHub, verified, nextRemoteUrl) => {
            try {
              const checked = verified ? { hub: nextHub, ...verified } : await checkServer(nextHub)
              docSync.reset()
              setHub(checked.hub)
              enterSetupStage('remote', checked, nextRemoteUrl)
            } catch (e) {
              setError(errorCode(e))
            }
          }}
        />
      </Overlay>

      {/* ================= OVERLAY: CLI ONE-LINER & EXTERNAL AGENT ================= */}
      <Overlay
        open={sheet === 'cli'}
        onClose={() => setSheet(null)}
        title={t('first.cliSheet.title')}
        headerActions={(
          <Button size="sm" variant="ghost" icon={ArrowLeft} onClick={() => setSheet('deploy')} data-testid="onb-cli-back-btn">
            {t('common.back')}
          </Button>
        )}
      >
        <div className="stack gap-4">
          <div className="stack gap-2">
            <span className="onb-sec-label">{t('first.cliSheet.oneLinerLabel')}</span>
            <p className="settings-hint" style={{ margin: 0 }}>{t('first.cliSheet.oneLinerSub')}</p>
            <div className="onb-cmd-box">
              <code>{INSTALL_ONE_LINER}</code>
              <Button size="sm" variant="secondary" icon={Copy} onClick={() => void copyInstallCmd()}>
                {t('common.copy')}
              </Button>
            </div>
          </div>

          <div className="stack gap-2">
            <span className="onb-sec-label">{t('first.cliSheet.externalAgentLabel')}</span>
            <p className="settings-hint" style={{ margin: 0 }}>{t('first.cliSheet.externalAgentSub')}</p>
            <div>
              <Button size="sm" variant="secondary" icon={Copy} onClick={() => void copyExternalPrompt()}>
                {t('serverSetup.agentHero.copyPrompt')}
              </Button>
            </div>
          </div>

          <div className="onb-info-callout">
            <Info size={15} aria-hidden />
            <div className="stack gap-1">
              <strong>{t('first.cliSheet.codeTipTitle')}</strong>
              <span className="settings-hint">{t('first.cliSheet.codeTipBody')}</span>
            </div>
          </div>

          <div className="row between gap-2 wrap" style={{ alignItems: 'center' }}>
            <Button variant="ghost" icon={ArrowLeft} onClick={() => setSheet('deploy')}>
              {t('first.cliSheet.otherMethods')}
            </Button>
            <Button variant="primary" icon={Link2} onClick={() => { setError(''); setSheet('connect') }}>
              {t('first.cliSheet.goConnect')}
            </Button>
          </div>
        </div>
      </Overlay>

      {/* ================= OVERLAY: CONNECT EXISTING SERVER ================= */}
      <Overlay open={sheet === 'connect'} onClose={() => { if (!busy) setSheet(null) }} title={t('first.landing.connectExisting')}>
        <div className="stack gap-3">
          <div className="ssh-auth-tabs" role="tablist" aria-label={t('first.connect.methodLabel')}>
            <button
              type="button"
              role="tab"
              aria-selected={connectMethod === 'code'}
              className={cx('ssh-auth-tab', connectMethod === 'code' && 'is-on')}
              onClick={() => { setConnectMethod('code'); setError('') }}
            >
              <Link2 size={13} aria-hidden />
              <span>{t('first.connect.methodCode')}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={connectMethod === 'manual'}
              className={cx('ssh-auth-tab', connectMethod === 'manual' && 'is-on')}
              onClick={() => { setConnectMethod('manual'); setError('') }}
            >
              <SlidersHorizontal size={13} aria-hidden />
              <span>{t('first.connect.methodManual')}</span>
            </button>
          </div>

          {connectMethod === 'code' ? (
            <>
              <div className="row between gap-2 wrap" style={{ alignItems: 'center' }}>
                <label className="field-label" htmlFor="setup-join" style={{ margin: 0 }}>{t('first.join.label')}</label>
                <div className="row gap-1">
                  <ScanCodeButton disabled={busy} onResult={(value) => { setJoinInput(value); setError('') }} />
                  <Button type="button" variant="ghost" size="sm" icon={ClipboardPaste} disabled={busy} onClick={() => void pasteJoinCode()}>
                    {t('mobileSetup.pasteShort')}
                  </Button>
                </div>
              </div>
              <AutoGrowTextarea
                ref={joinInputRef}
                className="textarea"
                id="setup-join"
                minRows={2}
                value={joinInput}
                readOnly={busy}
                aria-busy={busy || undefined}
                placeholder={t('first.join.placeholder')}
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                onChange={(e) => { if (busy) return; setJoinInput(e.target.value); setError('') }}
              />
              <div>
                <label className="field-label" htmlFor="setup-device-name">{t('first.join.deviceName')}</label>
                <input
                  className="input"
                  id="setup-device-name"
                  value={deviceName}
                  readOnly={busy}
                  placeholder={t('first.join.deviceNamePh')}
                  onChange={(e) => { if (busy) return; setDeviceName(e.target.value) }}
                />
              </div>
            </>
          ) : (
            <div className="stack gap-2">
              <div>
                <label className="field-label" htmlFor="setup-url">{t('first.server.url')}</label>
                <input
                  className="input"
                  id="setup-url"
                  value={serverUrl}
                  readOnly={busy}
                  onChange={(e) => { if (busy) return; setServerUrl(e.target.value); setError('') }}
                  inputMode="url"
                  placeholder="https://hub.example.com"
                />
                <p className="settings-hint">{t('first.server.urlHint')}</p>
              </div>
              <div>
                <label className="field-label" htmlFor="setup-token">{t('first.server.token')}</label>
                <input
                  className="input"
                  id="setup-token"
                  type="password"
                  autoComplete="off"
                  value={token}
                  readOnly={busy}
                  onChange={(e) => { if (busy) return; setToken(e.target.value); setError('') }}
                />
                <p className="settings-hint">{t('first.server.token.hint')}</p>
              </div>
              {desktop && (
                <div>
                  <label className="field-label" htmlFor="setup-code">{t('first.server.code')}</label>
                  <input
                    className="input"
                    id="setup-code"
                    type="password"
                    autoComplete="off"
                    value={code}
                    readOnly={busy}
                    onChange={(e) => { if (busy) return; setCode(e.target.value) }}
                  />
                  <p className="settings-hint">{t('first.server.codeHint')}</p>
                </div>
              )}
            </div>
          )}

          <div className="onb-info-callout">
            <Terminal size={14} aria-hidden />
            <span className="settings-hint">{t('first.connect.codeCmdTip')}</span>
          </div>

          {desktop && (error === 'E_HTTPS_REQUIRED' || allowInsecureHttp) && (
            <label className="server-confirm-check">
              <input
                type="checkbox"
                checked={allowInsecureHttp}
                onChange={(e) => { setAllowInsecureHttp(e.target.checked); setError('') }}
              />
              <span>{t('first.server.allowHttpConfirm')}</span>
            </label>
          )}

          {error && <p className="onb-result is-bad" role="alert">{humanError(error)}</p>}

          <div className="row between gap-2 wrap" style={{ alignItems: 'center' }}>
            <Button variant="ghost" size="sm" onClick={() => { setError(''); setSheet('deploy') }}>
              {t('first.connect.needDeploy')}
            </Button>
            <Button variant="primary" icon={Plug} disabled={busy} onClick={() => void connectExisting()}>
              {t(busy ? 'first.busy' : 'first.server.connect')}
            </Button>
          </div>
        </div>
      </Overlay>

      {/* ================= OVERLAY: LOCAL EDITION (HONEST DISCLOSURE — NOT A "TRIAL") ================= */}
      <Overlay open={sheet === 'local'} onClose={() => { if (!busy) setSheet(null) }} title={t('first.localSheet.title')}>
        <div className="stack gap-4">
          <p className="settings-hint" style={{ margin: 0 }}>{t('first.localSheet.lead')}</p>

          <ul className="onb-disclosure-list">
            <li>
              <span className="onb-disclosure-icon is-ok" aria-hidden><Laptop size={15} /></span>
              <div className="stack">
                <strong>{t('first.localSheet.point1Title')}</strong>
                <span className="settings-hint">{t('first.localSheet.point1Body')}</span>
              </div>
            </li>
            <li>
              <span className="onb-disclosure-icon is-warn" aria-hidden><WifiOff size={15} /></span>
              <div className="stack">
                <strong>{t('first.localSheet.point2Title')}</strong>
                <span className="settings-hint">{t('first.localSheet.point2Body')}</span>
              </div>
            </li>
            <li>
              <span className="onb-disclosure-icon is-warn" aria-hidden><Power size={15} /></span>
              <div className="stack">
                <strong>{t('first.localSheet.point3Title')}</strong>
                <span className="settings-hint">{t('first.localSheet.point3Body')}</span>
              </div>
            </li>
          </ul>

          {error && <p className="onb-result is-bad" role="alert">{humanError(error)}</p>}

          <div className="row between gap-2 wrap" style={{ alignItems: 'center' }}>
            <Button
              variant="secondary"
              icon={AiMark}
              disabled={busy}
              onClick={() => launchAiAssistant('setup-local', 'local')}
            >
              {t('first.local.agentBtn')}
            </Button>
            <Button
              variant="primary"
              disabled={busy}
              onClick={() => void startLocalEdition()}
            >
              {t(busy ? 'first.busy' : 'first.localSheet.startBtn')}
            </Button>
          </div>
        </div>
      </Overlay>

      {/* ================= OVERLAY: HELP & MODE COMPARISON ================= */}
      <Overlay open={sheet === 'guide'} onClose={() => setSheet(null)} title={t('first.guideSheet.title')} wide>
        <div className="stack gap-4">
          <div className="mobile-guide-cards">
            <div className="mobile-guide-step">
              <span className="mobile-guide-icon" aria-hidden><ServerCog size={16} /></span>
              <div className="stack gap-1">
                <strong>{t('first.landing.deployPrimary')}</strong>
                <p>{t('first.guideSheet.deployDesc')}</p>
              </div>
            </div>
            <div className="mobile-guide-step">
              <span className="mobile-guide-icon" aria-hidden><Cloud size={16} /></span>
              <div className="stack gap-1">
                <strong>{t('first.landing.connectExisting')}</strong>
                <p>{t('first.guideSheet.connectDesc')}</p>
              </div>
            </div>
            <div className="mobile-guide-step">
              <span className="mobile-guide-icon" aria-hidden><Laptop size={16} /></span>
              <div className="stack gap-1">
                <strong>{t('first.landing.localEdition')}</strong>
                <p>{t('first.guideSheet.localDesc')}</p>
              </div>
            </div>
          </div>
          <ServerSetupGuide defaultOpen defaultTab="installed" />
        </div>
      </Overlay>

      {/* ================= ROOT-LEVEL QUICK API & BOOTSTRAP AI AGENT MODALS ================= */}
      <QuickApiModal
        open={quickApiOpen}
        onBack={() => {
          setQuickApiOpen(false)
          if (setupAgentReturnSheet) setSheet(setupAgentReturnSheet)
        }}
        onClose={() => {
          setQuickApiOpen(false)
          setSetupAgentReturnSheet(null)
        }}
        onReadyApi={(info) => {
          setModelSaved(true)
          setModelSummary(info.models.length > 1 ? `${info.model} (+${info.models.length - 1})` : info.model)
          setQuickApiOpen(false)
          setSetupAgentEngine('api')
          setSetupAgentOpen(true)
        }}
        onUseLocalCli={(cliId) => {
          setQuickApiOpen(false)
          setSetupAgentEngine('cli')
          setSetupAgentCliId(cliId)
          setSetupAgentOpen(true)
        }}
      />
      <SetupAgentModal
        open={setupAgentOpen}
        mode={setupAgentMode}
        engine={setupAgentEngine}
        cliId={setupAgentCliId}
        onBack={() => {
          setupAgentOpenRef.current = false
          setSetupAgentOpen(false)
          const pending = pendingSetupTargetRef.current
          if (pending) {
            pendingSetupTargetRef.current = null
            setSetupAgentReturnSheet(null)
            enterSetupStage(pending.mode, pending.checked, pending.remoteUrl)
            return
          }
          if (setupAgentReturnSheet) setSheet(setupAgentReturnSheet)
        }}
        onClose={() => {
          setupAgentOpenRef.current = false
          setSetupAgentOpen(false)
          setSetupAgentReturnSheet(null)
          const pending = pendingSetupTargetRef.current
          if (pending) {
            pendingSetupTargetRef.current = null
            enterSetupStage(pending.mode, pending.checked, pending.remoteUrl)
          }
        }}
        onConnected={async (nextHub, nextMode, nextRemoteUrl) => {
          try {
            const checked = await checkServer(nextHub)
            if (!isSameHubConfig(getHub(), checked.hub)) {
              docSync.reset()
              setHub(checked.hub)
            }
            setMode(nextMode)
            setConnection(checked)
            const persistedUrl = nextMode === 'local'
              ? ''
              : (nextRemoteUrl && !isLoopbackUrl(nextRemoteUrl)
                  ? nextRemoteUrl
                  : (isLoopbackUrl(checked.hub.url) ? '' : (checked.hub.url || (desktop ? '' : '/'))))
            if (persistedUrl && persistedUrl !== '/') {
              setRemoteServerUrl(persistedUrl)
              setServerUrl(persistedUrl)
            }
            patch({ version: 4, step: 3, mode: nextMode, serverUrl: persistedUrl })
            if (!setupAgentOpenRef.current) {
              pendingSetupTargetRef.current = null
              enterSetupStage(nextMode, checked, persistedUrl)
            } else {
              pendingSetupTargetRef.current = { mode: nextMode, checked, remoteUrl: persistedUrl }
            }
          } catch (e) {
            setError(errorCode(e))
          }
        }}
      />

      {assistantSession && (
        <section className="onb-assistant" role="dialog" aria-modal="true" aria-label={t('first.assistant.title')}>
          <header>
            <h2>{t('first.assistant.title')}</h2>
            <Button size="sm" onClick={() => setAssistantSession(null)}>{t('first.assistant.back')}</Button>
          </header>
          <Suspense fallback={<p className="settings-hint" style={{ padding: 20 }}>{t('first.busy')}</p>}>
            <AssistantChat param={assistantSession} go={(_p, id) => { if (id) setAssistantSession(id) }} />
          </Suspense>
        </section>
      )}
      <MigrationConflictModal
        open={migration.open}
        inspection={migration.inspection}
        busy={migration.busy}
        progress={migration.progress}
        error={migration.error}
        onConfirm={migration.confirmPlan}
        onCancel={migration.cancel}
      />
      {loginScanAgent && (
        <AgentLoginModal
          open={true}
          agent={{
            id: loginScanAgent.id,
            name: loginScanAgent.name,
            role: 'CLI',
            kind: 'cli',
            deviceId: localDeviceId,
            deviceName: defaultDeviceName(lang),
            state: 'blocked',
            needsLogin: true,
            runtime: loginScanAgent.transport === 'acp' ? `acp:${loginScanAgent.id}` : loginScanAgent.id,
            loginHint: loginScanAgent.loginHint,
            loginCommand: (loginScanAgent as ScanAgent & { loginCommand?: string }).loginCommand,
            model: loginScanAgent.id,
            tokensToday: 0,
            docScope: { read: '*', write: '*' },
          } as Agent}
          deviceOnline={true}
          onClose={() => setLoginScanAgent(null)}
          onRecheck={async () => {
            if (!bridge) return false
            const setupExt = bridge as typeof bridge & {
              scanAgents: (input?: { force?: boolean }) => Promise<SetupResult<ScanAgent[]>>
            }
            const list = await setupValue(setupExt.scanAgents({ force: true }))
            setAgents(list)
            const refreshed = list.find((item) => item.id === loginScanAgent.id)
            if (refreshed?.readiness === 'ready') {
              const kind = executorKindForChiefScanAgent(refreshed)
              if (kind) {
                chiefChoiceTouchedRef.current = true
                setChiefDeferred(false)
                setChiefChoice({ kind: 'local', agentId: refreshed.id.toLowerCase() as ChiefEligibleLocalId, executorKind: kind })
              }
              return true
            }
            return false
          }}
        />
      )}
    </div>
  )
}
