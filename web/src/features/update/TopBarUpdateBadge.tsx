import './top-bar-update.css'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import {
  AlertTriangle,
  ArrowUpCircle,
  ChevronDown,
  ChevronRight,
  Clock,
  Copy,
  Download,
  ExternalLink,
  RefreshCw,
  RotateCcw,
  ServerCog,
  ShieldCheck,
  Sparkles,
  X,
} from 'lucide-react'
import { Button, cx } from '../../ui'
import { useLang, useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { useLiveMode } from '../../lib/api'
import { nativePlatform } from '../../lib/native'
import { copyText } from '../../lib/clipboard'
import {
  DEFAULT_SERVER_UPGRADE_CMD,
  deriveCombinedUpdateStatus,
  extractCompactReleaseHighlights,
  formatBytes,
  formatSpeed,
  hasVisibleUpdateBadge,
  parseReleaseNotesBlocks,
  quotePosixShellUrl,
  type ReleaseNoteBlock,
} from './updateModel'
import {
  cancelAppUpdateDownload,
  cancelAutoServerUpgrade,
  cancelWebHotUpdate,
  clearJustUpdatedNotice,
  clearPostRestartSync,
  dismissBannerForSession,
  dismissSelfUpgradeError,
  dismissServerAutoError,
  dismissUpdateReminder,
  fetchRunningSessionsCount,
  markJustUpdatedToastShown,
  markServerDoneToastShown,
  openAndroidInstallPermission,
  openUpdateDownload,
  refreshServerUpdateInfo,
  restartAndUpgradeUnified,
  retryOrForceAutoServerUpgrade,
  setInstallWhenIdle,
  startPostRestartServerWatcher,
  triggerServerSelfUpgradeApply,
  useAppUpdate,
  wakeServerWatchers,
} from './useAppUpdate'
import { ServerUpgradeModal } from './ServerUpgradeModal'

const POPOVER_WIDTH = 360
const REMIND_WIDTH = 336

interface AnchorGeometry {
  top: number
  left: number
  width: number
  arrowLeft: number
}

function measureAnchor(el: HTMLElement | null, desiredWidth: number): AnchorGeometry | null {
  if (!el || typeof window === 'undefined') return null
  const rect = el.getBoundingClientRect()
  if (rect.width === 0 && rect.height === 0) return null
  const vw = window.innerWidth
  const width = Math.min(desiredWidth, Math.max(264, vw - 24))
  const idealLeft = rect.right - width + 10
  const left = Math.max(12, Math.min(vw - width - 12, Math.round(idealLeft)))
  const center = rect.left + rect.width / 2
  const arrowLeft = Math.max(20, Math.min(width - 20, Math.round(center - left)))
  return { top: Math.round(rect.bottom + 8), left, width, arrowLeft }
}

function useAnchorGeometry(
  ref: React.RefObject<HTMLButtonElement | null>,
  active: boolean,
  desiredWidth: number,
  layoutDeps: unknown[],
): AnchorGeometry | null {
  const [geo, setGeo] = useState<AnchorGeometry | null>(null)
  useLayoutEffect(() => {
    if (!active) { setGeo(null); return }
    const update = () => setGeo(measureAnchor(ref.current, desiredWidth))
    update()
    const strip = ref.current?.closest('.topstrip')
    const ro = typeof ResizeObserver !== 'undefined' && strip ? new ResizeObserver(update) : null
    if (ro && strip) ro.observe(strip)
    window.addEventListener('resize', update)
    return () => {
      ro?.disconnect()
      window.removeEventListener('resize', update)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ref, active, desiredWidth, ...layoutDeps])
  return geo
}

function renderReleaseNotes(blocks: ReleaseNoteBlock[], emptyLabel: string, colon: string) {
  if (blocks.length === 0) {
    return <p style={{ margin: 0 }}>{emptyLabel}</p>
  }
  const elements: React.ReactNode[] = []
  let bullets: Array<{ lead?: string; text: string }> = []
  const flushBullets = (keyPrefix: string) => {
    if (bullets.length === 0) return
    elements.push(
      <ul key={`ul-${keyPrefix}`} className="aa-upd-notes-ul">
        {bullets.map((b, i) => (
          <li key={i}>
            {b.lead ? <><span className="aa-upd-notes-lead">{b.lead}</span>{b.text ? `${colon}${b.text}` : ''}</> : b.text}
          </li>
        ))}
      </ul>,
    )
    bullets = []
  }
  blocks.forEach((b, idx) => {
    if (b.kind === 'bullet') {
      bullets.push({ lead: b.lead, text: b.text })
    } else {
      flushBullets(String(idx))
      if (b.kind === 'heading') {
        elements.push(<div key={`h-${idx}`} className="aa-upd-notes-h">{b.text}</div>)
      } else {
        elements.push(<p key={`p-${idx}`} style={{ margin: 0 }}>{b.text}</p>)
      }
    }
  })
  flushBullets('end')
  return elements
}

export interface TopBarUpdateBadgeProps {
  panelWidth: number
  phone?: boolean
  externalOverlayOpen?: boolean
}

export function TopBarUpdateBadge({
  panelWidth,
  phone = false,
  externalOverlayOpen = false,
}: TopBarUpdateBadgeProps) {
  const t = useT()
  const lang = useLang()
  const noteColon = lang === 'zh' ? '：' : ': '
  const live = useLiveMode()
  const { agents, toast } = useStore()
  const {
    state,
    serverSummary,
    postRestartSync,
    dismissedSelfErrorAt,
    waitForIdle,
    bannerDismissedThisSession,
    isElectron,
  } = useAppUpdate()

  const triggerRef = useRef<HTMLButtonElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)
  const closeBtnRef = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  const [notesExpanded, setNotesExpanded] = useState(false)
  const [serverModalOpen, setServerModalOpen] = useState(false)
  const [liveRunningSessions, setLiveRunningSessions] = useState<number | null>(null)
  const [actionBusy, setActionBusy] = useState(false)

  const badgeVisible = hasVisibleUpdateBadge(state, serverSummary)
  const postRestartWaiting = postRestartSync?.status === 'waiting'
  const visible = badgeVisible || postRestartWaiting
  const combined = useMemo(() => deriveCombinedUpdateStatus(state, serverSummary), [state, serverSummary])
  const localWorkingAgents = useMemo(
    () => agents.filter((a) => a.state === 'working').length,
    [agents],
  )
  const needsForceCount = serverSummary.autoState.phase === 'needs_force'
    ? Math.max(1, serverSummary.autoState.activeSessionsCount || 1)
    : 0
  const cachedServerActive = Math.max(serverSummary.selfUpgrade?.activeSessionsCount ?? 0, needsForceCount)
  const authoritativeServerActive = liveRunningSessions !== null ? liveRunningSessions : cachedServerActive
  const activeTaskCount = Math.max(authoritativeServerActive, localWorkingAgents, needsForceCount)

  // Post-restart notification: either start parallel server watcher or show immediate single toast (StrictMode-safe).
  useEffect(() => {
    if (!state.justUpdated) return
    if (state.justUpdated.serverUpgrade?.triggered) {
      startPostRestartServerWatcher(state.justUpdated)
      void clearJustUpdatedNotice()
      return
    }
    const toastKey = `${state.justUpdated.toVersion}:${state.justUpdated.completedAt}`
    if (markJustUpdatedToastShown(toastKey)) {
      toast(t('update.justUpdatedToast', { version: state.justUpdated.toVersion }), { tone: 'ok' })
    }
    void clearJustUpdatedNotice()
  }, [state.justUpdated, toast, t])

  // Settle post-restart parallel server sync with a single unified toast.
  useEffect(() => {
    if (!postRestartSync || postRestartSync.status === 'waiting') return
    if (postRestartSync.status === 'done') {
      toast(t('update.toast.bothUpgraded', { version: postRestartSync.toServerVersion || postRestartSync.clientVersion }), { tone: 'ok' })
    } else if (postRestartSync.status === 'rolled_back') {
      toast(
        t('update.toast.clientOkServerRolledBack', {
          clientVersion: postRestartSync.clientVersion,
          restoredVersion: postRestartSync.restoredVersion || postRestartSync.fromServerVersion || '?',
        }),
        { tone: 'danger' },
      )
    } else if (postRestartSync.status === 'failed') {
      toast(t('update.toast.clientOkServerFailed', { clientVersion: postRestartSync.clientVersion }), { tone: 'danger' })
    }
    clearPostRestartSync()
  }, [postRestartSync, toast, t])

  // One-time confirmation toast right after a standalone/auto remote server upgrade finishes.
  useEffect(() => {
    if (serverModalOpen || postRestartSync) return
    const auto = serverSummary.autoState
    if (auto.phase !== 'done' || auto.alreadyUpToDate || !auto.updatedAt) return
    const ver = auto.toVersion || combined.latestServerVersion || ''
    if (!ver) return
    if (!markServerDoneToastShown(`${ver}:${auto.updatedAt}`)) return
    toast(t('update.server.upgradedToast', { version: ver }), { tone: 'ok' })
  }, [serverSummary.autoState, combined.latestServerVersion, serverModalOpen, postRestartSync, toast, t])

  // Refresh server status and move keyboard focus into dialog when popover opens.
  useEffect(() => {
    if (!open) return
    wakeServerWatchers()
    void refreshServerUpdateInfo()
    const id = window.requestAnimationFrame(() => {
      closeBtnRef.current?.focus()
    })
    return () => window.cancelAnimationFrame(id)
  }, [open])

  // Collapse full release notes when popover closes.
  useEffect(() => {
    if (!open) setNotesExpanded(false)
  }, [open])

  // Close popover when shell overlays open.
  useEffect(() => {
    if (externalOverlayOpen && open) setOpen(false)
  }, [externalOverlayOpen, open])

  // Close popover on outside click or Escape key (restoring focus to trigger on Escape).
  useEffect(() => {
    if (!open) return
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null
      if (!target) return
      if (popoverRef.current?.contains(target) || triggerRef.current?.contains(target)) return
      setOpen(false)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || e.keyCode === 229) return
      e.preventDefault()
      e.stopPropagation()
      setOpen(false)
      window.requestAnimationFrame(() => triggerRef.current?.focus())
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  // Watch live running sessions while popover is open or queued for idle.
  const shouldWatchTasks = open || waitForIdle
  useEffect(() => {
    if (!shouldWatchTasks) return
    let alive = true
    const poll = () => {
      void fetchRunningSessionsCount(live).then((n) => {
        if (alive) setLiveRunningSessions(n)
      })
    }
    poll()
    const timer = window.setInterval(poll, 3_000)
    return () => {
      alive = false
      window.clearInterval(timer)
    }
  }, [shouldWatchTasks, live])

  // Auto-trigger unified upgrade (app + server!) ONLY once live server sessions AND local agents are verified idle.
  const autoRestartFiredRef = useRef(false)
  useEffect(() => {
    if (!waitForIdle || (!combined.clientReady && !combined.serverOnlyUpdate)) {
      autoRestartFiredRef.current = false
      return
    }
    const serverConfirmedIdle = !live || liveRunningSessions === 0
    if (serverConfirmedIdle && localWorkingAgents === 0 && !combined.restartBlockedByServer && !autoRestartFiredRef.current) {
      autoRestartFiredRef.current = true
      setInstallWhenIdle(false)
      void restartAndUpgradeUnified({ includeServer: true }).then((res) => {
        if (res.needsSshModal) setServerModalOpen(true)
      })
    }
  }, [waitForIdle, combined.clientReady, combined.serverOnlyUpdate, live, liveRunningSessions, localWorkingAgents, combined.restartBlockedByServer])

  const isWebPwa = !isElectron && (state.platform === 'web' || state.inAppUnavailableReason === 'web')
  const isRemoteConnectedPre = Boolean(serverSummary.mode === 'remote' && serverSummary.connected)
  const isWebServerSelfUpgradePre = Boolean(
    isWebPwa
    && isRemoteConnectedPre
    && combined.serverSelfUpgradeSupported
    && (combined.serverOutdated || combined.serverOfferLinked)
    && !combined.serverDone,
  )

  const showPacedReminder = Boolean(
    badgeVisible
    && !combined.serverOnlyUpdate
    && !combined.preferHotPath
    && !isWebServerSelfUpgradePre
    && state.mode === 'remind'
    && state.phase === 'available'
    && state.reminder.shouldPrompt
    && !bannerDismissedThisSession
    && !open
    && !serverModalOpen
    && !externalOverlayOpen,
  )

  const popoverGeo = useAnchorGeometry(triggerRef, badgeVisible && open, POPOVER_WIDTH, [
    panelWidth,
    state.phase,
    state.progress?.percent,
    serverSummary.autoState.phase,
    serverSummary.selfUpgrade?.phase,
    notesExpanded,
  ])
  const remindGeo = useAnchorGeometry(triggerRef, showPacedReminder, REMIND_WIDTH, [panelWidth, state.latestVersion])

  const notesBlocks = useMemo(() => parseReleaseNotesBlocks(state.releaseNotes), [state.releaseNotes])
  const compactNotes = useMemo(() => extractCompactReleaseHighlights(notesBlocks, 3), [notesBlocks])

  const debCurlCmd = useMemo(() => {
    const quoted = quotePosixShellUrl(state.downloadUrl)
    return quoted ? `curl -fsSL ${quoted} -o /tmp/AnywhereAI.deb && sudo dpkg -i /tmp/AnywhereAI.deb` : null
  }, [state.downloadUrl])

  const onCopyDebCommand = useCallback(async () => {
    if (!debCurlCmd) return
    const ok = await copyText(debCurlCmd)
    if (ok) toast(t('update.action.copiedCmd'), { tone: 'ok' })
  }, [debCurlCmd, toast, t])

  const onCopyServerUpgradeCmd = useCallback(async () => {
    const ok = await copyText(DEFAULT_SERVER_UPGRADE_CMD)
    if (ok) toast(t('update.action.copiedCmd'), { tone: 'ok' })
  }, [toast, t])

  const openServerSshModal = useCallback(() => {
    setOpen(false)
    setServerModalOpen(true)
  }, [])

  const runUnifiedPrimary = useCallback(async (opts?: { includeServer?: boolean; force?: boolean }) => {
    if (actionBusy) return
    setActionBusy(true)
    try {
      const res = await restartAndUpgradeUnified(opts)
      if (res.needsSshModal) {
        setOpen(false)
        setServerModalOpen(true)
      }
    } finally {
      setActionBusy(false)
    }
  }, [actionBusy])

  const runSelfServerOnly = useCallback(async (force = false) => {
    if (actionBusy) return
    setActionBusy(true)
    try {
      const res = await triggerServerSelfUpgradeApply({ force, pollUntilSettled: true })
      if (res.ok && res.accepted) {
        toast(t('update.pill.serverRestarting'))
      }
    } finally {
      setActionBusy(false)
    }
  }, [actionBusy, toast, t])

  if (!visible && !serverModalOpen) return null

  const plat = nativePlatform()
  const webHot = state.webHotUpdate || null
  const {
    hotStaged,
    hotBusy,
    preferHotPath,
    clientReady,
    latestServerVersion,
    effectiveServerVersion,
    serverOutdated,
    serverUpToDate,
    serverOfferLinked,
    serverSelfUpgradeSupported,
    serverStaged,
    serverStaging,
    serverApplying,
    serverSelfError,
    canAutoUpgradeServer,
    serverBusy,
    serverDone,
    serverOnlyUpdate,
    restartBlockedByServer,
  } = combined

  const serverAuto = serverSummary.autoState
  const selfUpg = serverSummary.selfUpgrade || null
  const selfErrVisible = Boolean(
    serverSelfError && (selfUpg?.updatedAt == null || dismissedSelfErrorAt !== selfUpg.updatedAt),
  )
  const serverErrVisible = serverAuto.phase === 'error' || selfErrVisible
  const serverErrCode = serverAuto.phase === 'error'
    ? (serverAuto.error?.code || serverAuto.result?.code)
    : (selfUpg?.error?.code || selfUpg?.lastResult?.code)
  const serverErrResult = serverAuto.phase === 'error' ? serverAuto.result : selfUpg?.lastResult
  const isRemoteConnected = Boolean(serverSummary.mode === 'remote' && serverSummary.connected)
  const isLocalDesktop = Boolean(isElectron && serverSummary.mode === 'local')
  const isReady = state.phase === 'downloaded'
  const isDownloading = state.phase === 'downloading'
  const isVerifying = state.phase === 'verifying'
  const isInstalling = state.phase === 'installing'
  const isError = state.phase === 'error'
  const hotError = webHot?.phase === 'error' ? webHot.error : null
  const isWindowsInstaller = state.installKind === 'installer'
  const isAndroidApk = state.installKind === 'apk'
  const serverLinkedNeeded = Boolean(isRemoteConnected && (serverOfferLinked || serverOutdated) && !serverDone)
  const legacyNeedsSsh = Boolean(isElectron && serverLinkedNeeded && !canAutoUpgradeServer && !serverBusy)
  const isWebServerSelfUpgrade = isWebServerSelfUpgradePre
  const isRemindOnlyWithSelfServer = Boolean(
    !isWebPwa
    && !state.canInstallInApp
    && !preferHotPath
    && !serverOnlyUpdate
    && isRemoteConnected
    && serverSelfUpgradeSupported
    && (serverOutdated || serverOfferLinked)
    && !serverDone,
  )
  const isLegacyNonDesktopServerOnly = Boolean(serverOnlyUpdate && !isElectron && !serverSelfUpgradeSupported)

  const displayFromVersion = serverOnlyUpdate || isWebServerSelfUpgrade
    ? (effectiveServerVersion ?? state.currentVersion)
    : preferHotPath && webHot?.activeWebVersion
      ? webHot.activeWebVersion
      : state.currentVersion
  const displayTargetVersion = serverOnlyUpdate || isWebServerSelfUpgrade
    ? (latestServerVersion ?? state.latestVersion ?? state.currentVersion)
    : preferHotPath
      ? (webHot?.stagedVersion ?? webHot?.availableVersion ?? state.latestVersion ?? state.currentVersion)
      : (state.latestVersion ?? latestServerVersion ?? state.currentVersion)

  // Calm Top-Bar Pill copy
  let pillLabel = t(
    serverOnlyUpdate || isWebServerSelfUpgrade
      ? (phone ? 'update.pill.availableShort' : 'update.pill.serverAvailable')
      : (phone ? 'update.pill.availableShort' : 'update.pill.available'),
  )
  let pillToneReady = false
  let pillToneErr = false
  let pillSpin = false

  if (postRestartWaiting) {
    pillLabel = t('update.pill.serverRestarting')
    pillSpin = true
  } else if (isInstalling || webHot?.phase === 'applying') {
    pillLabel = t('update.pill.installing')
    pillSpin = true
  } else if (isDownloading) {
    pillLabel = t('update.pill.downloading', { pct: state.progress?.percent ?? 0 })
  } else if (hotBusy && webHot?.phase === 'downloading') {
    pillLabel = t('update.pill.downloading', { pct: webHot.progress?.percent ?? 0 })
  } else if (isVerifying || webHot?.phase === 'verifying') {
    pillLabel = t('update.pill.verifying')
  } else if (serverApplying) {
    pillLabel = t('update.pill.serverRestarting')
    pillSpin = true
  } else if (serverBusy) {
    const spct = serverAuto.progress?.percent ?? 0
    pillLabel = spct > 0 && !phone
      ? t('update.pill.serverUpgrading', { pct: spct })
      : t('update.pill.serverUpgradingShort')
    pillSpin = true
  } else if (waitForIdle) {
    pillLabel = t('update.pill.waitingIdle')
  } else if (isError || hotError || serverErrVisible) {
    pillLabel = t('update.pill.error')
    pillToneErr = true
  } else if (isReady) {
    pillLabel = t('update.pill.restartUpgrade')
    pillToneReady = true
  } else if (preferHotPath && hotStaged) {
    pillLabel = t('update.pill.reloadUpgrade')
    pillToneReady = true
  } else if ((serverOnlyUpdate || isWebServerSelfUpgrade) && serverStaged) {
    pillLabel = phone ? t('update.pill.availableShort') : t('update.pill.serverAvailable')
    pillToneReady = true
  }

  // Compact header subtitle
  let subtitle = t('update.pop.subtitleAvailable')
  if (serverOnlyUpdate) {
    subtitle = t('update.pop.subtitleServerOnly')
  } else if (isWebServerSelfUpgrade) {
    subtitle = t('update.pop.subtitleWebServer')
  } else if (clientReady && serverLinkedNeeded && canAutoUpgradeServer) {
    subtitle = t('update.pop.subtitleReadyBoth')
  } else if (clientReady && isLocalDesktop) {
    subtitle = t('update.pop.subtitleReadyLocal')
  } else if (preferHotPath && hotStaged) {
    subtitle = t('update.pop.subtitleReadyReload')
  } else if (clientReady) {
    subtitle = t('update.pop.subtitleReadyApp')
  }

  // Client status row text & dot
  let clientDot: 'is-ready' | 'is-busy' | 'is-warn' | '' = ''
  let clientStatusText = t('update.status.pendingDownload', { version: displayTargetVersion })
  if (serverOnlyUpdate) {
    clientDot = 'is-ready'
    clientStatusText = t('update.status.upToDate', { version: state.currentVersion })
  } else if (isReady) {
    clientDot = 'is-ready'
    clientStatusText = t('update.status.ready', { version: state.latestVersion ?? displayTargetVersion })
  } else if (preferHotPath && hotStaged) {
    clientDot = 'is-ready'
    clientStatusText = t('update.status.readyReload', { version: displayTargetVersion })
  } else if (isDownloading) {
    clientDot = 'is-busy'
    clientStatusText = t('update.status.downloading', { pct: state.progress?.percent ?? 0 })
  } else if (isVerifying || isInstalling || hotBusy) {
    clientDot = 'is-busy'
    clientStatusText = t('update.status.verifying')
  } else if (isError || hotError) {
    clientDot = 'is-warn'
    clientStatusText = t('update.pill.error')
  }

  // Remote server status row text & dot
  let serverDot: 'is-ready' | 'is-busy' | 'is-warn' | '' = ''
  let serverStatusText = ''
  const targetSrvVer = latestServerVersion ?? displayTargetVersion
  if (isRemoteConnected) {
    if (serverDone || serverUpToDate) {
      serverDot = 'is-ready'
      serverStatusText = t('update.status.upToDate', { version: effectiveServerVersion || targetSrvVer })
    } else if (serverApplying || serverBusy) {
      serverDot = 'is-busy'
      serverStatusText = t('update.status.serverApplying', { version: targetSrvVer })
    } else if (serverAuto.phase === 'needs_force') {
      serverDot = 'is-warn'
      serverStatusText = t('update.status.serverNeedsForce')
    } else if (serverAuto.phase === 'needs_auth') {
      serverDot = 'is-warn'
      serverStatusText = t('update.status.serverNeedSsh')
    } else if (serverErrVisible) {
      serverDot = 'is-warn'
      serverStatusText = serverErrResult?.rolledBack
        ? t('update.status.serverRolledBack')
        : t('update.pill.error')
    } else if (serverStaged) {
      serverDot = 'is-ready'
      serverStatusText = serverOnlyUpdate || isWebServerSelfUpgrade
        ? t('update.status.serverStagedOnly', { version: targetSrvVer })
        : isRemindOnlyWithSelfServer
          ? t('update.status.serverSelfManual')
          : t('update.status.serverStaged', { version: targetSrvVer })
    } else if (serverStaging) {
      serverDot = 'is-busy'
      serverStatusText = t('update.status.serverStaging', { version: targetSrvVer })
    } else if (serverSelfUpgradeSupported) {
      serverDot = 'is-ready'
      serverStatusText = serverOnlyUpdate || isWebServerSelfUpgrade
        ? t('update.status.serverSelfReadyOnly')
        : isRemindOnlyWithSelfServer
          ? t('update.status.serverSelfManual')
          : t('update.status.serverSelfReady')
    } else if (serverSummary.canAutoSsh) {
      serverDot = 'is-ready'
      serverStatusText = t('update.status.serverAutoSsh')
    } else {
      serverDot = 'is-warn'
      serverStatusText = t('update.status.serverNeedSsh')
    }
  }

  const formatServerErr = (code?: string): string => {
    if (!code) return t('serverUpgrade.err.generic')
    const key = `serverUpgrade.err.${code}`
    const translated = t(key)
    return translated === key ? t('serverUpgrade.err.generic') : translated
  }

  const serverStepLabel = serverAuto.progress?.phase
    ? (() => {
        const key = `serverUpgrade.step.${serverAuto.progress.phase}`
        const tr = t(key)
        return tr === key ? serverAuto.progress.message : tr
      })()
    : serverSummary.selfUpgrade?.progress?.phase
      ? (() => {
          const key = `serverUpgrade.step.${serverSummary.selfUpgrade.progress.phase}`
          const tr = t(key)
          return tr === key ? serverSummary.selfUpgrade.progress.message : tr
        })()
      : t('serverUpgrade.step.switch')

  const errKey = state.error?.code ? `update.err.${state.error.code}` : 'update.err.generic'
  const errTranslated = t(errKey)
  const errDisplay = errTranslated === errKey ? t('update.err.generic') : errTranslated

  const hotErrKey = hotError?.code ? `update.err.${hotError.code}` : 'update.err.generic'
  const hotErrTranslated = t(hotErrKey)
  const hotErrDisplay = hotErrTranslated === hotErrKey ? t('update.err.generic') : hotErrTranslated

  const unavailableReasonKey = state.inAppUnavailableReason
    ? `update.reason.${state.inAppUnavailableReason}`
    : (plat === 'ios' ? 'update.reason.ios' : plat === 'android' ? 'update.reason.android' : plat === 'web' ? 'update.reason.web' : '')
  const unavailableReasonText = unavailableReasonKey ? t(unavailableReasonKey) : ''
  const hasUnavailableReason = Boolean(unavailableReasonText && unavailableReasonText !== unavailableReasonKey)

  const downloadActionLabel = plat === 'ios'
    ? t('update.action.openTestFlight')
    : plat === 'android'
      ? t('update.action.downloadApk')
      : t('update.action.openDownload')

  // Parallel Desktop restart stays enabled while remote server self-upgrade is already applying!
  const isBusyBlockingCta =
    isDownloading
    || isVerifying
    || isInstalling
    || hotBusy
    || restartBlockedByServer
    || (serverApplying && !clientReady)
    || actionBusy
  const isBusyAny = isBusyBlockingCta || serverBusy
  const hasActiveTasks = !isAndroidApk && (activeTaskCount > 0 || serverAuto.phase === 'needs_force')
  const showClientOnlyEscape = Boolean(
    !serverOnlyUpdate &&
    !isWebServerSelfUpgrade &&
    serverLinkedNeeded &&
    (clientReady || state.canInstallInApp || preferHotPath) &&
    !isDownloading &&
    !isVerifying &&
    !isInstalling &&
    !hotBusy &&
    !restartBlockedByServer &&
    !actionBusy,
  )
  const pillOnlyPostRestart = postRestartWaiting && !badgeVisible
  const pillAriaLabel = pillOnlyPostRestart
    ? t('update.pill.ariaRestarting')
    : t('update.pill.aria', { version: displayTargetVersion })

  return (
    <>
      {visible && (
        <button
          ref={triggerRef}
          type="button"
          className={cx(
            'strip-action strip-update no-drag',
            pillToneReady && 'is-ready',
            pillToneErr && 'is-error',
            open && 'is-open',
          )}
          onClick={() => {
            if (pillOnlyPostRestart) {
              wakeServerWatchers()
              void refreshServerUpdateInfo()
              return
            }
            setOpen((v) => !v)
          }}
          aria-label={pillAriaLabel}
          title={pillAriaLabel}
          aria-expanded={pillOnlyPostRestart ? undefined : open}
          aria-haspopup={pillOnlyPostRestart ? undefined : 'dialog'}
          aria-controls={!pillOnlyPostRestart && open ? 'aa-upd-popover-dialog' : undefined}
          data-testid="topbar-update-pill"
          data-phase={postRestartWaiting || serverApplying ? 'server-restarting' : serverBusy ? 'server-upgrading' : state.phase}
          data-version={displayTargetVersion}
        >
          <span className={cx('strip-update-ic', pillSpin && 'is-spin')} aria-hidden>
            {pillSpin
              ? <RefreshCw size={12} strokeWidth={2} />
              : pillToneReady
                ? <RotateCcw size={12} strokeWidth={2} />
                : isDownloading || isVerifying || hotBusy
                  ? <Download size={12} strokeWidth={2} />
                  : serverOnlyUpdate
                    ? <ServerCog size={12} strokeWidth={2} />
                    : <ArrowUpCircle size={13} strokeWidth={1.9} />}
          </span>
          <span>{pillLabel}</span>
        </button>
      )}

      {/* Non-intrusive paced reminder banner for remind-only platforms */}
      {showPacedReminder && remindGeo && createPortal(
        <div
          className="aa-upd-remind"
          role="status"
          aria-live="polite"
          data-testid="update-paced-reminder"
          style={{
            top: `${remindGeo.top}px`,
            left: `${remindGeo.left}px`,
            width: `${remindGeo.width}px`,
            '--aa-upd-arrow-x': `${remindGeo.arrowLeft}px`,
          } as CSSProperties}
        >
          <span className="aa-upd-caret" aria-hidden />
          <div className="aa-upd-remind-head">
            <ArrowUpCircle size={15} strokeWidth={1.9} aria-hidden />
            <span className="aa-upd-remind-title">{t('update.remind.bannerTitle', { version: state.latestVersion ?? '' })}</span>
            <button
              type="button"
              className="aa-upd-close"
              aria-label={t('update.action.later')}
              onClick={() => dismissBannerForSession()}
            >
              <X size={13} strokeWidth={1.9} aria-hidden />
            </button>
          </div>
          <div className="aa-upd-remind-sub">
            {t('update.remind.bannerSub', { current: state.currentVersion })}
          </div>
          <div className="aa-upd-remind-actions">
            <Button size="sm" variant="primary" icon={ExternalLink} onClick={() => openUpdateDownload(false)}>
              {downloadActionLabel}
            </Button>
            <Button size="sm" variant="secondary" onClick={() => setOpen(true)}>
              {t('update.remind.viewDetails')}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => void dismissUpdateReminder('later')}>
              {t('update.action.snoozeDay')}
            </Button>
          </div>
        </div>,
        document.body,
      )}

      {/* Calm Minimal Plan-B Popover */}
      {badgeVisible && open && popoverGeo && createPortal(
        <div
          id="aa-upd-popover-dialog"
          ref={popoverRef}
          className="aa-upd-popover"
          role="dialog"
          aria-label={t(serverOnlyUpdate || isWebServerSelfUpgrade ? 'update.pop.serverTitle' : 'update.pop.title')}
          data-testid="topbar-update-popover"
          style={{
            top: `${popoverGeo.top}px`,
            left: `${popoverGeo.left}px`,
            width: `${popoverGeo.width}px`,
            '--aa-upd-arrow-x': `${popoverGeo.arrowLeft}px`,
          } as CSSProperties}
        >
          <span className="aa-upd-caret" aria-hidden />

          {/* 1. Clean Header */}
          <div className="aa-upd-head">
            <div className="aa-upd-head-copy">
              <h3 className="aa-upd-title">
                {t('update.pop.appTitle', { version: displayTargetVersion })}
              </h3>
              <div className="aa-upd-subtitle">
                <span className="aa-upd-ver">
                  {t('update.pop.versionArrow', { from: displayFromVersion, to: displayTargetVersion })}
                </span>
                <span>· {subtitle}</span>
              </div>
            </div>
            <button
              ref={closeBtnRef}
              type="button"
              className="aa-upd-close"
              aria-label={t('common.close')}
              onClick={() => {
                setOpen(false)
                window.requestAnimationFrame(() => triggerRef.current?.focus())
              }}
            >
              <X size={14} strokeWidth={1.9} aria-hidden />
            </button>
          </div>

          <div className="aa-upd-body">
            {/* 2. Concise Release Highlights (collapsed by default, expandable) */}
            <div className="aa-upd-highlights" data-testid="update-release-notes">
              {!notesExpanded ? (
                compactNotes.highlights.length > 0 ? (
                  <ul className="aa-upd-notes-ul">
                    {compactNotes.highlights.map((b, i) => (
                      <li key={i}>
                        {b.lead ? <><span className="aa-upd-notes-lead">{b.lead}</span>{b.text ? `${noteColon}${b.text}` : ''}</> : b.text}
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p style={{ margin: 0, fontSize: '12.5px', color: 'var(--text-2)' }}>{t('update.pop.notesEmpty')}</p>
                )
              ) : (
                <div className="aa-upd-notes-full">
                  {renderReleaseNotes(notesBlocks, t('update.pop.notesEmpty'), noteColon)}
                </div>
              )}
              {compactNotes.hasMore && (
                <button
                  type="button"
                  className="aa-upd-text-link"
                  onClick={() => setNotesExpanded((v) => !v)}
                >
                  {notesExpanded ? <ChevronDown size={13} aria-hidden /> : <ChevronRight size={13} aria-hidden />}
                  <span>{t(notesExpanded ? 'update.pop.notesToggleLess' : 'update.pop.notesToggleMore')}</span>
                </button>
              )}
            </div>

            {/* 3. Unified Compact Status Card */}
            {(isRemoteConnected || isLocalDesktop) && (
              <div className="aa-upd-status-box" data-testid="update-unified-status">
                {isRemoteConnected ? (
                  <>
                    <div className="aa-upd-status-row">
                      <span className="aa-upd-status-left">
                        <span className={cx('aa-upd-status-dot', clientDot)} aria-hidden />
                        <span className="aa-upd-status-name">{t('update.status.clientLabel')}</span>
                      </span>
                      <span className="aa-upd-status-val">{clientStatusText}</span>
                    </div>
                    <div className="aa-upd-status-row">
                      <span className="aa-upd-status-left">
                        <span className={cx('aa-upd-status-dot', serverDot)} aria-hidden />
                        <span className="aa-upd-status-name">{t('update.status.serverLabel')}</span>
                      </span>
                      <span className="aa-upd-status-val">
                        {serverStatusText}
                        {legacyNeedsSsh && (
                          <>
                            {' · '}
                            <button type="button" className="aa-upd-inline-link" onClick={openServerSshModal}>
                              {t('update.action.configureSshShort')}
                            </button>
                          </>
                        )}
                      </span>
                    </div>
                  </>
                ) : (
                  <div className="aa-upd-status-note">
                    <ShieldCheck size={14} className="aa-upd-callout-ic" style={{ color: 'var(--ok)' }} aria-hidden />
                    <span>{t('update.status.localBundleNote', { version: displayTargetVersion })}</span>
                  </div>
                )}
              </div>
            )}

            {/* 4. Slim Live Progress (only shown during foreground download/verify/install/server switch) */}
            {(isDownloading || isVerifying || isInstalling) && (
              <div className="aa-upd-progress-card" data-testid="update-progress-card">
                <div className="aa-upd-progress-top">
                  <span>
                    {isDownloading
                      ? t('update.progress.downloading', { version: state.latestVersion ?? '', pct: state.progress?.percent ?? 0 })
                      : isVerifying
                        ? t('update.progress.verifying')
                        : t('update.progress.installing', { version: state.latestVersion ?? '' })}
                  </span>
                  {isDownloading && state.progress && state.progress.bytesPerSecond > 0 && (
                    <span>{formatSpeed(state.progress.bytesPerSecond)}</span>
                  )}
                </div>
                <div className="aa-upd-bar-track" role="progressbar" aria-valuenow={state.progress?.percent ?? 0} aria-valuemin={0} aria-valuemax={100}>
                  <div
                    className={cx('aa-upd-bar-fill', (isVerifying || isInstalling) && 'is-indeterminate')}
                    style={isDownloading ? { width: `${Math.max(3, state.progress?.percent ?? 0)}%` } : undefined}
                  />
                </div>
                {isDownloading && (
                  <div className="aa-upd-progress-top">
                    <span>
                      {state.progress && state.progress.totalBytes > 0
                        ? t('update.progress.detail', {
                            received: formatBytes(state.progress.receivedBytes),
                            total: formatBytes(state.progress.totalBytes),
                          })
                        : ''}
                    </span>
                    <button type="button" className="aa-upd-text-link" onClick={() => void cancelAppUpdateDownload()}>
                      {t('update.action.cancel')}
                    </button>
                  </div>
                )}
              </div>
            )}

            {hotBusy && webHot && (
              <div className="aa-upd-progress-card" data-testid="update-hot-progress-card">
                <div className="aa-upd-progress-top">
                  <span>
                    {webHot.phase === 'downloading'
                      ? t('update.progress.downloading', { version: webHot.availableVersion ?? '', pct: webHot.progress?.percent ?? 0 })
                      : webHot.phase === 'verifying'
                        ? t('update.progress.verifying')
                        : t('update.hot.applying')}
                  </span>
                  {webHot.phase === 'downloading' && (
                    <button type="button" className="aa-upd-text-link" onClick={() => void cancelWebHotUpdate()}>
                      {t('update.action.cancel')}
                    </button>
                  )}
                </div>
                <div
                  className="aa-upd-bar-track"
                  role="progressbar"
                  aria-valuenow={webHot.phase === 'downloading' ? (webHot.progress?.percent ?? 0) : undefined}
                  aria-valuemin={0}
                  aria-valuemax={100}
                >
                  <div
                    className={cx('aa-upd-bar-fill', webHot.phase !== 'downloading' && 'is-indeterminate')}
                    style={webHot.phase === 'downloading' ? { width: `${Math.max(3, webHot.progress?.percent ?? 0)}%` } : undefined}
                  />
                </div>
              </div>
            )}

            {serverBusy && (
              <div className="aa-upd-progress-card" data-testid="update-server-progress-card">
                <div className="aa-upd-progress-top">
                  <span>
                    {serverAuto.phase === 'inspecting'
                      ? t('update.server.inspecting')
                      : t('update.server.upgrading', { step: serverStepLabel })}
                  </span>
                  {!serverApplying && (
                    <button type="button" className="aa-upd-text-link" onClick={() => void cancelAutoServerUpgrade()}>
                      {t('serverUpgrade.action.cancel')}
                    </button>
                  )}
                </div>
                <div
                  className="aa-upd-bar-track"
                  role="progressbar"
                  aria-valuenow={!serverApplying && serverAuto.phase === 'upgrading' && serverAuto.progress && serverAuto.progress.percent > 0 ? serverAuto.progress.percent : undefined}
                  aria-valuemin={0}
                  aria-valuemax={100}
                >
                  <div
                    className={cx(
                      'aa-upd-bar-fill',
                      (serverAuto.phase === 'inspecting' || serverApplying || !serverAuto.progress || serverAuto.progress.percent <= 0) && 'is-indeterminate',
                    )}
                    style={!serverApplying && serverAuto.phase === 'upgrading' && serverAuto.progress && serverAuto.progress.percent > 0
                      ? { width: `${Math.max(4, serverAuto.progress.percent)}%` }
                      : undefined}
                  />
                </div>
              </div>
            )}

            {/* 5. Contextual Notices (Active tasks / Android perm / Legacy CLI / Remind-only / Errors) */}
            {hasActiveTasks && !isBusyBlockingCta && !isLegacyNonDesktopServerOnly && (clientReady || serverOnlyUpdate || isWebServerSelfUpgrade || state.canInstallInApp) && (
              <div className="aa-upd-callout is-warn" data-testid="update-active-tasks-warn">
                <Clock size={14} className="aa-upd-callout-ic" aria-hidden />
                <span>
                  {waitForIdle
                    ? t('update.handoff.waitingIdleBanner', { n: Math.max(1, activeTaskCount) })
                    : t(
                        serverLinkedNeeded || serverOnlyUpdate || isWebServerSelfUpgrade
                          ? 'update.handoff.activeTasksWarnServer'
                          : 'update.handoff.activeTasksWarn',
                        { n: Math.max(1, activeTaskCount) },
                      )}
                </span>
              </div>
            )}

            {isReady && isAndroidApk && state.needsInstallPermission && (
              <div className="aa-upd-callout is-warn" data-testid="update-android-perm-callout">
                <AlertTriangle size={14} className="aa-upd-callout-ic" aria-hidden />
                <span>{t('update.android.needPerm')}</span>
              </div>
            )}

            {isLegacyNonDesktopServerOnly && (
              <>
                <div className="aa-upd-callout" data-testid="update-legacy-server-cli">
                  <AlertTriangle size={14} className="aa-upd-callout-ic" aria-hidden />
                  <span>{t('update.reason.serverLegacyCli')}</span>
                </div>
                <div className="aa-upd-cmd-row">
                  <code>{DEFAULT_SERVER_UPGRADE_CMD}</code>
                  <Button size="sm" variant="ghost" icon={Copy} onClick={() => void onCopyServerUpgradeCmd()}>
                    {t('common.copy')}
                  </Button>
                </div>
              </>
            )}

            {!state.canInstallInApp && !preferHotPath && !serverOnlyUpdate && !isWebServerSelfUpgrade && !isError && hasUnavailableReason && (
              <div className="aa-upd-callout">
                <AlertTriangle size={14} className="aa-upd-callout-ic" aria-hidden />
                <span>{unavailableReasonText}</span>
              </div>
            )}

            {!state.canInstallInApp && !preferHotPath && !serverOnlyUpdate && !isWebServerSelfUpgrade && state.platformKey === 'linux-x64-deb' && debCurlCmd && (
              <div className="aa-upd-cmd-row">
                <code>{debCurlCmd}</code>
                <Button size="sm" variant="ghost" icon={Copy} onClick={() => void onCopyDebCommand()}>
                  {t('common.copy')}
                </Button>
              </div>
            )}

            {webHot?.phase === 'rolled-back' && (
              <div className="aa-upd-callout is-warn">
                <AlertTriangle size={14} className="aa-upd-callout-ic" aria-hidden />
                <span>{t('update.hot.rolledBack')}</span>
              </div>
            )}

            {isError && (
              <div className="aa-upd-callout is-err" role="alert" data-testid="update-error-banner">
                <AlertTriangle size={14} className="aa-upd-callout-ic" aria-hidden />
                <div className="stack gap-1">
                  <span>{errDisplay}</span>
                  {state.error?.detail && (
                    <span style={{ opacity: 0.8, wordBreak: 'break-word' }}>{state.error.detail}</span>
                  )}
                </div>
              </div>
            )}

            {hotError && (
              <div className="aa-upd-callout is-err" role="alert" data-testid="update-hot-error-banner">
                <AlertTriangle size={14} className="aa-upd-callout-ic" aria-hidden />
                <span>{hotErrDisplay}</span>
              </div>
            )}

            {serverErrVisible && (
              <div className="aa-upd-callout is-err" role="alert" data-testid="update-server-error-banner">
                <AlertTriangle size={14} className="aa-upd-callout-ic" aria-hidden />
                <div className="stack gap-1" style={{ flex: 1, minWidth: 0 }}>
                  <span>{formatServerErr(serverErrCode)}</span>
                  {serverErrResult?.rolledBack && serverErrResult?.rollbackHealthy && (
                    <span>
                      {t('serverUpgrade.result.rolledBackOk', {
                        version: serverErrResult.restoredVersion || effectiveServerVersion || '?',
                      })}
                    </span>
                  )}
                  <div className="aa-upd-inline-actions">
                    <Button size="sm" variant="secondary" icon={RefreshCw} disabled={actionBusy} onClick={() => void retryOrForceAutoServerUpgrade()}>
                      {t('update.action.retryServerUpgrade')}
                    </Button>
                    {isElectron && (
                      <Button size="sm" variant="ghost" onClick={openServerSshModal}>
                        {t('update.action.openServerDetails')}
                      </Button>
                    )}
                    {!serverOnlyUpdate && (
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          dismissSelfUpgradeError()
                          void dismissServerAutoError({ uncheckServer: false })
                        }}
                      >
                        {t('common.close')}
                      </Button>
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* 6. Single Dominant Primary Action + Quiet Secondary Links */}
          <div className="aa-upd-foot">
            {/* Primary CTA */}
            {restartBlockedByServer ? (
              <Button size="sm" variant="primary" icon={Clock} disabled className="aa-upd-primary-cta" data-testid="update-waiting-server-btn">
                {t('update.action.waitingServer')}
              </Button>
            ) : isBusyBlockingCta ? (
              <Button size="sm" variant="primary" icon={RefreshCw} disabled className="aa-upd-primary-cta">
                {isDownloading
                  ? t('update.pill.downloading', { pct: state.progress?.percent ?? 0 })
                  : isVerifying || webHot?.phase === 'verifying'
                    ? t('update.pill.verifying')
                    : serverApplying
                      ? t('update.pill.serverRestarting')
                      : t('update.pill.installing')}
              </Button>
            ) : isLegacyNonDesktopServerOnly ? (
              <Button
                size="sm"
                variant="primary"
                icon={Copy}
                className="aa-upd-primary-cta"
                data-testid="update-copy-server-cmd-btn"
                onClick={() => void onCopyServerUpgradeCmd()}
              >
                {t('update.action.copyServerCmd')}
              </Button>
            ) : isReady && isAndroidApk && state.needsInstallPermission ? (
              <Button
                size="sm"
                variant="primary"
                icon={ExternalLink}
                className="aa-upd-primary-cta"
                data-testid="update-android-perm-btn"
                onClick={() => void openAndroidInstallPermission()}
              >
                {t('update.action.grantInstallPerm')}
              </Button>
            ) : waitForIdle ? (
              <Button
                size="sm"
                variant="secondary"
                className="aa-upd-primary-cta"
                onClick={() => setInstallWhenIdle(false)}
              >
                {t('update.action.cancelWait')}
              </Button>
            ) : hasActiveTasks && (clientReady || serverOnlyUpdate || isWebServerSelfUpgrade) && !legacyNeedsSsh ? (
              <Button
                size="sm"
                variant="primary"
                icon={Clock}
                className="aa-upd-primary-cta"
                data-testid="update-wait-idle-btn"
                onClick={() => setInstallWhenIdle(true)}
              >
                {t('update.action.waitTasksUpgrade')}
              </Button>
            ) : serverOnlyUpdate || isWebServerSelfUpgrade ? (
              <Button
                size="sm"
                variant="primary"
                icon={ServerCog}
                className="aa-upd-primary-cta"
                data-testid="update-server-only-btn"
                onClick={() => void runUnifiedPrimary({ includeServer: true })}
              >
                {legacyNeedsSsh ? t('update.action.configureSshUpgrade') : t('update.action.upgradeServerNow')}
              </Button>
            ) : preferHotPath ? (
              <Button
                size="sm"
                variant="primary"
                icon={Sparkles}
                className="aa-upd-primary-cta"
                data-testid="update-hot-reload-btn"
                onClick={() => void runUnifiedPrimary({ includeServer: true })}
              >
                {serverLinkedNeeded
                  ? (legacyNeedsSsh ? t('update.action.verifySshAndUpgrade') : t('update.action.reloadWithServer'))
                  : t('update.action.reloadNow')}
              </Button>
            ) : isReady ? (
              <Button
                size="sm"
                variant="primary"
                icon={RotateCcw}
                className="aa-upd-primary-cta"
                data-testid="update-install-restart-btn"
                onClick={() => void runUnifiedPrimary({ includeServer: true })}
              >
                {isWindowsInstaller
                  ? (serverLinkedNeeded && legacyNeedsSsh ? t('update.action.verifySshAndUpgrade') : t('update.action.launchInstaller'))
                  : isAndroidApk
                    ? t('update.action.installApk')
                    : serverLinkedNeeded
                      ? (legacyNeedsSsh ? t('update.action.verifySshAndUpgrade') : t('update.action.restartWithServer'))
                      : t('update.action.restartNow')}
              </Button>
            ) : state.canInstallInApp && (state.phase === 'available' || isError) ? (
              <Button
                size="sm"
                variant="primary"
                icon={isError ? RefreshCw : Download}
                className="aa-upd-primary-cta"
                data-testid="update-download-btn"
                onClick={() => void runUnifiedPrimary({ includeServer: true })}
              >
                {isError
                  ? t('update.action.retry')
                  : serverLinkedNeeded && canAutoUpgradeServer
                    ? t('update.action.downloadWithServer')
                    : t('update.action.downloadInstall')}
              </Button>
            ) : (
              <Button
                size="sm"
                variant="primary"
                icon={ExternalLink}
                className="aa-upd-primary-cta"
                data-testid="update-open-download-btn"
                onClick={() => openUpdateDownload(false)}
              >
                {downloadActionLabel}
              </Button>
            )}

            {/* Quiet Secondary Links Row */}
            <div className="aa-upd-secondary-row">
              <div className="aa-upd-secondary-group">
                {hasActiveTasks && !waitForIdle && !isBusyBlockingCta && !isLegacyNonDesktopServerOnly && (clientReady || serverOnlyUpdate || isWebServerSelfUpgrade) && !legacyNeedsSsh && (
                  <button
                    type="button"
                    className="aa-upd-text-link"
                    data-testid="update-force-restart-link"
                    onClick={() => void runUnifiedPrimary({ includeServer: true, force: true })}
                  >
                    {t('update.action.forceRestartNow')}
                  </button>
                )}
                {showClientOnlyEscape && (
                  <button
                    type="button"
                    className="aa-upd-text-link"
                    data-testid="update-client-only-link"
                    disabled={actionBusy}
                    onClick={() => void runUnifiedPrimary({ includeServer: false })}
                  >
                    {t(clientReady ? 'update.action.restartClientOnly' : 'update.action.skipServerNow')}
                  </button>
                )}
                {isRemindOnlyWithSelfServer && !serverBusy && !actionBusy && (
                  <button
                    type="button"
                    className="aa-upd-text-link"
                    data-testid="update-remind-server-upgrade-link"
                    onClick={() => void runSelfServerOnly(false)}
                  >
                    {t('update.action.upgradeServerNow')}
                  </button>
                )}
                {!showClientOnlyEscape && !isRemindOnlyWithSelfServer && !(hasActiveTasks && !waitForIdle) && (
                  <button
                    type="button"
                    className="aa-upd-text-link"
                    onClick={() => openUpdateDownload(true)}
                  >
                    {t('update.action.openReleases')}
                  </button>
                )}
              </div>

              <div className="aa-upd-secondary-group">
                {!serverOnlyUpdate && !isWebServerSelfUpgrade && !isBusyAny && !clientReady && (
                  <button
                    type="button"
                    className="aa-upd-text-link"
                    onClick={() => {
                      void dismissUpdateReminder('skip')
                      setOpen(false)
                    }}
                  >
                    {t('update.action.skipVersion')}
                  </button>
                )}
                {!isBusyBlockingCta && (
                  <button
                    type="button"
                    className="aa-upd-text-link"
                    onClick={() => {
                      if (!serverOnlyUpdate && !isWebServerSelfUpgrade && !clientReady) void dismissUpdateReminder('later')
                      setOpen(false)
                    }}
                  >
                    {t('update.action.later')}
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>,
        document.body,
      )}

      {isElectron && window.aaUpdater && (
        <ServerUpgradeModal
          open={serverModalOpen}
          onClose={() => setServerModalOpen(false)}
        />
      )}
    </>
  )
}
