import './top-bar-update.css'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import { AlertTriangle, ArrowUpCircle, CheckCircle2, Clock, Copy, Download, ExternalLink, RefreshCw, RotateCcw, ServerCog, ShieldCheck, Sparkles, X } from 'lucide-react'
import { Button, Pill, cx } from '../../ui'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { useLiveMode } from '../../lib/api'
import { nativePlatform } from '../../lib/native'
import { copyText } from '../../lib/clipboard'
import {
  deriveCombinedUpdateStatus,
  formatBytes,
  formatSpeed,
  hasVisibleUpdateBadge,
  parseReleaseNotesBlocks,
  quotePosixShellUrl,
  type ReleaseNoteBlock,
} from './updateModel'
import {
  applyWebHotUpdate,
  applyWebHotUpdateWithServer,
  cancelAppUpdateDownload,
  cancelAutoServerUpgrade,
  cancelWebHotUpdate,
  clearJustUpdatedNotice,
  dismissBannerForSession,
  dismissServerAutoError,
  dismissUpdateReminder,
  downloadAppUpdateWithServer,
  fetchRunningSessionsCount,
  installAndRestartUpdate,
  markServerDoneToastShown,
  openAndroidInstallPermission,
  openUpdateDownload,
  refreshServerUpdateInfo,
  reloadStagedWebBundle,
  retryOrForceAutoServerUpgrade,
  runAutoServerUpgrade,
  setIncludeServerUpgrade,
  setInstallWhenIdle,
  useAppUpdate,
} from './useAppUpdate'
import { ServerUpgradeModal } from './ServerUpgradeModal'

const POPOVER_WIDTH = 412
const REMIND_WIDTH = 340
const SERVER_UPGRADE_STEPS = ['preflight', 'download', 'backup', 'switch', 'verify'] as const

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

function formatPublishedDate(iso: string | null): string {
  if (!iso) return ''
  const d = new Date(iso)
  if (!Number.isFinite(d.getTime())) return ''
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function renderReleaseNotes(blocks: ReleaseNoteBlock[], emptyLabel: string) {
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
            {b.lead ? <><span className="aa-upd-notes-lead">{b.lead}</span>{b.text ? `：${b.text}` : ''}</> : b.text}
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
  const live = useLiveMode()
  const { agents, toast } = useStore()
  const { state, serverSummary, includeServerUpgrade, waitForIdle, bannerDismissedThisSession, isElectron } = useAppUpdate()
  const triggerRef = useRef<HTMLButtonElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)
  const [open, setOpen] = useState(false)
  const [serverModalOpen, setServerModalOpen] = useState(false)
  const [liveRunningSessions, setLiveRunningSessions] = useState(0)

  const visible = hasVisibleUpdateBadge(state, serverSummary)
  const combined = useMemo(() => deriveCombinedUpdateStatus(state, serverSummary), [state, serverSummary])
  const localWorkingAgents = useMemo(
    () => agents.filter((a) => a.state === 'working').length,
    [agents],
  )
  const activeTaskCount = Math.max(liveRunningSessions, localWorkingAgents)

  // One-time confirmation toast right after an in-app restart lands on the new version.
  useEffect(() => {
    if (!state.justUpdated) return
    toast(t('update.justUpdatedToast', { version: state.justUpdated.toVersion }), { tone: 'ok' })
    void clearJustUpdatedNotice()
  }, [state.justUpdated, toast, t])

  // One-time confirmation toast right after an automatic remote server upgrade succeeds.
  // Suppressed while ServerUpgradeModal is open (it displays its own toast & result card).
  useEffect(() => {
    if (serverModalOpen) return
    const auto = serverSummary.autoState
    if (auto.phase !== 'done' || auto.alreadyUpToDate || !auto.updatedAt) return
    const ver = auto.toVersion || combined.latestServerVersion || ''
    if (!ver) return
    if (!markServerDoneToastShown(`${ver}:${auto.updatedAt}`)) return
    toast(t('update.server.upgradedToast', { version: ver }), { tone: 'ok' })
  }, [serverSummary.autoState, combined.latestServerVersion, serverModalOpen, toast, t])

  // Refresh remote server version & SSH readiness whenever the update popover opens.
  useEffect(() => {
    if (!open || !isElectron) return
    void refreshServerUpdateInfo()
  }, [open, isElectron])

  // Close popover when shell overlays (Cmd+K / Quick Capture / Guide) open.
  useEffect(() => {
    if (externalOverlayOpen && open) setOpen(false)
  }, [externalOverlayOpen, open])

  // Close popover on outside click or Escape key.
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
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  // Poll live running sessions while the popover is open (pre-warmed before download completes!) OR while waiting for tasks to finish.
  const shouldWatchTasks = open || (waitForIdle && state.phase === 'downloaded')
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

  // Auto-trigger install & restart once all active tasks AND any in-flight server upgrade complete.
  // Pauses if server upgrade requires user intervention (`needs_auth` / `needs_force` / `error`).
  const autoRestartFiredRef = useRef(false)
  useEffect(() => {
    if (!waitForIdle || state.phase !== 'downloaded') {
      autoRestartFiredRef.current = false
      return
    }
    if (activeTaskCount === 0 && !combined.restartBlockedByServer && !combined.serverNeedsAction && !autoRestartFiredRef.current) {
      autoRestartFiredRef.current = true
      void installAndRestartUpdate()
    }
  }, [waitForIdle, state.phase, activeTaskCount, combined.restartBlockedByServer, combined.serverNeedsAction])

  const showPacedReminder = Boolean(
    visible
    && !combined.serverOnlyUpdate
    && state.mode === 'remind'
    && state.phase === 'available'
    && state.reminder.shouldPrompt
    && !bannerDismissedThisSession
    && !open
    && !serverModalOpen
    && !externalOverlayOpen,
  )

  const popoverGeo = useAnchorGeometry(triggerRef, visible && open, POPOVER_WIDTH, [
    panelWidth,
    state.phase,
    state.progress?.percent,
    serverSummary.autoState.phase,
    serverSummary.autoState.progress?.percent,
  ])
  const remindGeo = useAnchorGeometry(triggerRef, showPacedReminder, REMIND_WIDTH, [panelWidth, state.latestVersion])

  const notesBlocks = useMemo(() => parseReleaseNotesBlocks(state.releaseNotes), [state.releaseNotes])

  const debCurlCmd = useMemo(() => {
    const quoted = quotePosixShellUrl(state.downloadUrl)
    return quoted ? `curl -fsSL ${quoted} -o /tmp/AnywhereAI.deb && sudo dpkg -i /tmp/AnywhereAI.deb` : null
  }, [state.downloadUrl])

  const onCopyDebCommand = useCallback(async () => {
    if (!debCurlCmd) return
    const ok = await copyText(debCurlCmd)
    if (ok) toast(t('update.action.copiedCmd'), { tone: 'ok' })
  }, [debCurlCmd, toast, t])

  const openServerSshModal = useCallback(() => {
    setOpen(false)
    setServerModalOpen(true)
  }, [])

  if (!visible && !serverModalOpen) return null

  const plat = nativePlatform()
  const webHot = state.webHotUpdate || null
  const {
    nativeHasNewer,
    hotAvailable,
    hotStaged,
    hotBusy,
    latestServerVersion,
    effectiveServerVersion,
    serverOutdated,
    serverUpToDate,
    serverOfferLinked,
    serverBusy,
    serverNeedsAction,
    serverDone,
    serverOnlyUpdate,
    restartBlockedByServer,
  } = combined
  const hotError = webHot?.phase === 'error' ? webHot.error : null
  const hotOnlyUpdate = (hotAvailable || hotStaged) && !nativeHasNewer
  const stagedHotVersion = webHot?.stagedVersion || webHot?.activeWebVersion || state.latestVersion || state.currentVersion
  const serverAuto = serverSummary.autoState
  const isRemoteDesktop = Boolean(isElectron && serverSummary.mode === 'remote' && serverSummary.connected)
  const isLocalDesktop = Boolean(isElectron && serverSummary.mode === 'local')
  const hasInAppClientAction = Boolean(state.canInstallInApp || hotAvailable)
  const willUpgradeServerWithAction = Boolean(
    isRemoteDesktop && includeServerUpgrade && serverOfferLinked && !serverBusy && !serverDone && !serverNeedsAction,
  )
  const displayFromVersion = serverOnlyUpdate
    ? (effectiveServerVersion ?? state.currentVersion)
    : hotOnlyUpdate && webHot?.activeWebVersion
      ? webHot.activeWebVersion
      : state.currentVersion
  const displayTargetVersion = serverOnlyUpdate
    ? (latestServerVersion ?? state.latestVersion ?? state.currentVersion)
    : hotOnlyUpdate
      ? (hotStaged ? stagedHotVersion : (webHot?.availableVersion ?? state.latestVersion ?? state.currentVersion))
      : (state.latestVersion ?? webHot?.availableVersion ?? latestServerVersion ?? state.currentVersion)
  const isReady = state.phase === 'downloaded'
  const isDownloading = state.phase === 'downloading'
  const isVerifying = state.phase === 'verifying'
  const isInstalling = state.phase === 'installing'
  const isError = state.phase === 'error'
  const isWindowsInstaller = state.installKind === 'installer'
  const isAndroidApk = state.installKind === 'apk'

  let pillLabel = t(
    serverOnlyUpdate
      ? (phone ? 'update.pill.availableShort' : 'update.pill.serverAvailable')
      : (phone ? 'update.pill.availableShort' : 'update.pill.available'),
  )
  if (isDownloading) pillLabel = t('update.pill.downloading', { pct: state.progress?.percent ?? 0 })
  else if (hotBusy && webHot?.phase === 'downloading') pillLabel = t('update.pill.downloading', { pct: webHot.progress?.percent ?? 0 })
  else if (isVerifying || webHot?.phase === 'verifying') pillLabel = t('update.pill.verifying')
  else if (isInstalling || webHot?.phase === 'applying') pillLabel = t('update.pill.installing')
  else if (serverBusy) {
    const spct = serverAuto.progress?.percent ?? 0
    pillLabel = spct > 0 && !phone
      ? t('update.pill.serverUpgrading', { pct: spct })
      : t('update.pill.serverUpgradingShort')
  }
  else if (serverAuto.phase === 'needs_auth' || serverAuto.phase === 'needs_force') pillLabel = t('update.pill.serverNeedsAction')
  else if (isError || serverAuto.phase === 'error') pillLabel = t('update.pill.error')
  else if (isReady) pillLabel = t(waitForIdle ? 'update.pill.waitingIdle' : 'update.pill.ready')
  else if (hotStaged) pillLabel = t('update.pill.reloadHot')

  const strategyLabel = serverOnlyUpdate
    ? t('update.pop.strategy.server')
    : (hotAvailable || hotStaged) && !state.canInstallInApp
      ? t('update.pop.strategy.hotReload')
      : state.canInstallInApp
        ? t('update.pop.strategy.inApp')
        : plat === 'ios'
          ? t('update.pop.strategy.testflight')
          : t('update.pop.strategy.remind')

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
    : t('serverUpgrade.step.preflight')
  const serverActiveStepIdx = serverAuto.progress
    ? SERVER_UPGRADE_STEPS.indexOf(serverAuto.progress.phase as (typeof SERVER_UPGRADE_STEPS)[number])
    : -1
  const showRemoteServerSection = Boolean(
    isRemoteDesktop && (serverOfferLinked || serverBusy || serverNeedsAction || serverDone || serverUpToDate),
  )

  const downloadActionLabel = plat === 'ios'
    ? t('update.action.openTestFlight')
    : plat === 'android'
      ? t('update.action.downloadApk')
      : t('update.action.openDownload')

  const readyActionLabel = isWindowsInstaller
    ? t('update.action.launchInstaller')
    : isAndroidApk
      ? t('update.action.installApk')
      : t('update.action.restartNow')

  const unavailableReasonKey = state.inAppUnavailableReason
    ? `update.reason.${state.inAppUnavailableReason}`
    : (plat === 'ios' ? 'update.reason.ios' : plat === 'android' ? 'update.reason.android' : plat === 'web' ? 'update.reason.web' : '')
  const unavailableReasonText = unavailableReasonKey ? t(unavailableReasonKey) : ''
  const hasUnavailableReason = Boolean(unavailableReasonText && unavailableReasonText !== unavailableReasonKey)

  const errKey = state.error?.code ? `update.err.${state.error.code}` : 'update.err.generic'
  const errTranslated = t(errKey)
  const errDisplay = errTranslated === errKey ? t('update.err.generic') : errTranslated

  const hotErrKey = hotError?.code ? `update.err.${hotError.code}` : 'update.err.generic'
  const hotErrTranslated = t(hotErrKey)
  const hotErrDisplay = hotErrTranslated === hotErrKey ? t('update.err.generic') : hotErrTranslated

  const publishedDate = formatPublishedDate(state.publishedAt)

  return (
    <>
      {visible && (
        <button
          ref={triggerRef}
          type="button"
          className={cx(
            'strip-action strip-update no-drag',
            (isReady && !restartBlockedByServer && !serverNeedsAction) && 'is-ready',
            (isError || serverAuto.phase === 'error') && 'is-error',
            open && 'is-open',
          )}
          onClick={() => setOpen((v) => !v)}
          aria-label={t('update.pill.aria', { version: displayTargetVersion })}
          title={t('update.pill.aria', { version: displayTargetVersion })}
          aria-expanded={open}
          aria-haspopup="dialog"
          data-testid="topbar-update-pill"
          data-phase={serverBusy ? 'server-upgrading' : state.phase}
          data-version={displayTargetVersion}
        >
          <span className="strip-update-ic" aria-hidden>
            {isReady && !restartBlockedByServer
              ? <RotateCcw size={12} strokeWidth={2} />
              : isDownloading || isVerifying || hotBusy || serverBusy
                ? <Download size={12} strokeWidth={2} />
                : serverOnlyUpdate
                  ? <ServerCog size={12} strokeWidth={2} />
                  : <ArrowUpCircle size={13} strokeWidth={1.9} />}
          </span>
          <span>{pillLabel}</span>
        </button>
      )}

      {/* Non-intrusive paced reminder banner for remind-only platforms (Linux .deb, Windows unsigned, iOS, Android) */}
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

      {/* Full Update Popover: version delta, release notes, download progress, linked server upgrade & actions */}
      {visible && open && popoverGeo && createPortal(
        <div
          ref={popoverRef}
          className="aa-upd-popover"
          role="dialog"
          aria-label={t(serverOnlyUpdate ? 'update.pop.serverTitle' : 'update.pop.title')}
          data-testid="topbar-update-popover"
          style={{
            top: `${popoverGeo.top}px`,
            left: `${popoverGeo.left}px`,
            width: `${popoverGeo.width}px`,
            '--aa-upd-arrow-x': `${popoverGeo.arrowLeft}px`,
          } as CSSProperties}
        >
          <span className="aa-upd-caret" aria-hidden />

          <div className="aa-upd-head">
            <div className="aa-upd-head-copy">
              <div className="aa-upd-title-row">
                <h3 className="aa-upd-title">
                  {t(
                    isInstalling
                      ? 'update.pop.installingTitle'
                      : isReady && !restartBlockedByServer
                        ? 'update.pop.readyTitle'
                        : serverOnlyUpdate
                          ? 'update.pop.serverTitle'
                          : 'update.pop.title',
                  )}
                </h3>
                <Pill tone={isReady && !restartBlockedByServer ? 'ok' : 'accent'}>{strategyLabel}</Pill>
              </div>
              <div className="aa-upd-meta-row">
                <span className="aa-upd-ver">
                  {t('update.pop.versionArrow', { from: displayFromVersion, to: displayTargetVersion })}
                </span>
                {publishedDate && <span>· {t('update.pop.publishedAt', { date: publishedDate })}</span>}
                {!serverOnlyUpdate && !hotOnlyUpdate && state.downloadSize > 0 && <span>· {formatBytes(state.downloadSize)}</span>}
                {!serverOnlyUpdate && hotOnlyUpdate && (webHot?.downloadSize || 0) > 0 && <span>· {formatBytes(webHot?.downloadSize || 0)}</span>}
              </div>
            </div>
            <button
              type="button"
              className="aa-upd-close"
              aria-label={t('common.close')}
              onClick={() => setOpen(false)}
            >
              <X size={14} strokeWidth={1.9} aria-hidden />
            </button>
          </div>

          <div className="aa-upd-body">
            {/* Release notes */}
            <div className="aa-upd-notes-label">{t('update.pop.notesHeading')}</div>
            <div className="aa-upd-notes" data-testid="update-release-notes">
              {renderReleaseNotes(notesBlocks, t('update.pop.notesEmpty'))}
            </div>

            {/* Clarify when Web UI is already hot-updated while native shell still has an update */}
            {webHot?.usingHotBundle && nativeHasNewer && !hotAvailable && !hotStaged && !isReady && (
              <div className="aa-upd-callout" data-testid="update-hot-already-active-hint">
                <Sparkles size={14} className="aa-upd-callout-ic" aria-hidden />
                <span>{t('update.hot.alreadyActiveHint', { webVersion: webHot.activeWebVersion })}</span>
              </div>
            )}

            {/* Download / Verify / Install progress */}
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
                {isDownloading && state.progress && state.progress.totalBytes > 0 && (
                  <div className="aa-upd-progress-top">
                    <span>
                      {t('update.progress.detail', {
                        received: formatBytes(state.progress.receivedBytes),
                        total: formatBytes(state.progress.totalBytes),
                      })}
                    </span>
                    {state.progress.source && <span>{t('update.progress.via', { source: state.progress.source })}</span>}
                  </div>
                )}
              </div>
            )}

            {/* Linked Remote Server Auto-Upgrade Section (Electron remote mode) */}
            {showRemoteServerSection && (
              <>
                {serverBusy && (
                  <div className="aa-upd-progress-card" data-testid="update-server-progress-card">
                    <div className="aa-upd-progress-top">
                      <span>
                        {serverAuto.phase === 'inspecting'
                          ? t('update.server.inspecting')
                          : t('update.server.upgrading', { step: serverStepLabel })}
                      </span>
                      <div className="row gap-2" style={{ alignItems: 'center', flexShrink: 0 }}>
                        {serverAuto.progress && serverAuto.progress.percent > 0 && (
                          <span>{serverAuto.progress.percent}%</span>
                        )}
                        <Button size="sm" variant="ghost" onClick={() => void cancelAutoServerUpgrade()}>
                          {t('serverUpgrade.action.cancel')}
                        </Button>
                      </div>
                    </div>
                    <div
                      className="aa-upd-bar-track"
                      role="progressbar"
                      aria-valuenow={serverAuto.progress?.percent ?? 0}
                      aria-valuemin={0}
                      aria-valuemax={100}
                    >
                      <div
                        className={cx('aa-upd-bar-fill', (serverAuto.phase === 'inspecting' || !serverAuto.progress || serverAuto.progress.percent <= 0) && 'is-indeterminate')}
                        style={serverAuto.phase === 'upgrading' && serverAuto.progress && serverAuto.progress.percent > 0
                          ? { width: `${Math.max(4, serverAuto.progress.percent)}%` }
                          : undefined}
                      />
                    </div>
                    {serverAuto.phase === 'upgrading' && (
                      <div className="aa-upd-server-steps">
                        {SERVER_UPGRADE_STEPS.map((st, idx) => {
                          const done = serverActiveStepIdx > idx
                          const active = serverAuto.progress?.phase === st
                          return (
                            <Pill key={st} tone={done ? 'ok' : active ? 'accent' : undefined}>
                              {t(`serverUpgrade.step.${st}`)}
                            </Pill>
                          )
                        })}
                      </div>
                    )}
                  </div>
                )}

                {serverDone && (
                  <div className="aa-upd-callout is-safe" data-testid="update-server-done-banner">
                    <ShieldCheck size={15} className="aa-upd-callout-ic" aria-hidden />
                    <span>
                      {serverAuto.alreadyUpToDate
                        ? t('update.server.alreadyUpToDate', { version: serverAuto.toVersion || effectiveServerVersion || latestServerVersion || '' })
                        : t('update.server.upgradedInline', { to: serverAuto.toVersion || latestServerVersion || '' })}
                    </span>
                  </div>
                )}

                {serverAuto.phase === 'needs_auth' && (
                  <div className="aa-upd-callout is-warn" data-testid="update-server-needs-auth-banner">
                    <AlertTriangle size={15} className="aa-upd-callout-ic" aria-hidden />
                    <div className="stack gap-1" style={{ flex: 1, minWidth: 0 }}>
                      <span>{t('update.server.needsAuthBanner')}</span>
                      <div className="aa-upd-inline-actions">
                        <Button size="sm" variant="primary" icon={ServerCog} data-testid="update-open-ssh-modal-btn" onClick={openServerSshModal}>
                          {t('update.action.configureSshUpgrade')}
                        </Button>
                        {hotAvailable && !hotStaged && !hotBusy && (
                          <Button size="sm" variant="ghost" onClick={() => void applyWebHotUpdate()}>
                            {t('update.action.hotReloadOnly')}
                          </Button>
                        )}
                        {!serverOnlyUpdate && (nativeHasNewer || isReady) && (
                          <Button size="sm" variant="ghost" onClick={() => void dismissServerAutoError({ uncheckServer: true })}>
                            {t('update.action.skipServerNow')}
                          </Button>
                        )}
                      </div>
                    </div>
                  </div>
                )}

                {serverAuto.phase === 'needs_force' && (
                  <div className="aa-upd-callout is-warn" data-testid="update-server-needs-force-banner">
                    <AlertTriangle size={15} className="aa-upd-callout-ic" aria-hidden />
                    <div className="stack gap-1" style={{ flex: 1, minWidth: 0 }}>
                      <span>{t('update.server.needsForceBanner', { n: serverAuto.activeSessionsCount || 1 })}</span>
                      <div className="aa-upd-inline-actions">
                        <Button
                          size="sm"
                          variant="primary"
                          icon={ServerCog}
                          data-testid="update-force-server-btn"
                          onClick={() => void retryOrForceAutoServerUpgrade({ force: true })}
                        >
                          {t('update.action.forceServerUpgrade')}
                        </Button>
                        <Button size="sm" variant="ghost" onClick={openServerSshModal}>
                          {t('update.action.openServerDetails')}
                        </Button>
                      </div>
                    </div>
                  </div>
                )}

                {serverAuto.phase === 'error' && (
                  <div className="aa-upd-callout is-err" role="alert" data-testid="update-server-error-banner">
                    <AlertTriangle size={15} className="aa-upd-callout-ic" aria-hidden />
                    <div className="stack gap-1" style={{ flex: 1, minWidth: 0 }}>
                      <span>{formatServerErr(serverAuto.error?.code || serverAuto.result?.code)}</span>
                      {serverAuto.result?.rolledBack && serverAuto.result?.rollbackHealthy && (
                        <span>
                          {t('serverUpgrade.result.rolledBackOk', {
                            version: serverAuto.result.restoredVersion || effectiveServerVersion || '?',
                          })}
                        </span>
                      )}
                      {serverAuto.error?.detail && (
                        <span style={{ opacity: 0.85, wordBreak: 'break-word' }}>{serverAuto.error.detail}</span>
                      )}
                      <div className="aa-upd-inline-actions">
                        <Button
                          size="sm"
                          variant="secondary"
                          icon={RefreshCw}
                          data-testid="update-retry-server-btn"
                          onClick={() => void retryOrForceAutoServerUpgrade()}
                        >
                          {t('update.action.retryServerUpgrade')}
                        </Button>
                        <Button size="sm" variant="ghost" onClick={openServerSshModal}>
                          {t('update.action.openServerDetails')}
                        </Button>
                        {!serverOnlyUpdate && (nativeHasNewer || hotAvailable || isReady) && (
                          <Button size="sm" variant="ghost" onClick={() => void dismissServerAutoError({ uncheckServer: true })}>
                            {t('update.action.skipServerNow')}
                          </Button>
                        )}
                      </div>
                    </div>
                  </div>
                )}

                {!serverBusy && !serverNeedsAction && !serverDone && serverOfferLinked && !serverOnlyUpdate && (
                  <div className="aa-upd-server-card" data-testid="update-linked-server-card">
                    <div className="aa-upd-server-head">
                      {hasInAppClientAction ? (
                        <label className="aa-upd-server-check">
                          <input
                            type="checkbox"
                            checked={includeServerUpgrade}
                            disabled={isDownloading || isVerifying || isInstalling || hotBusy}
                            data-testid="update-include-server-checkbox"
                            onChange={(e) => setIncludeServerUpgrade(e.target.checked)}
                          />
                          <span>
                            {effectiveServerVersion && latestServerVersion
                              ? t('update.server.linkedToggle', { from: effectiveServerVersion, to: latestServerVersion })
                              : t('update.server.linkedToggleUnknown', { to: latestServerVersion || displayTargetVersion })}
                          </span>
                        </label>
                      ) : (
                        <span style={{ fontWeight: 500, color: 'var(--text)' }}>
                          {effectiveServerVersion && latestServerVersion
                            ? t('update.server.onlySummary', { from: effectiveServerVersion, to: latestServerVersion })
                            : t('update.server.linkedToggleUnknown', { to: latestServerVersion || displayTargetVersion })}
                        </span>
                      )}
                      <Button size="sm" variant="ghost" onClick={openServerSshModal}>
                        {t('update.action.configureSshShort')}
                      </Button>
                    </div>
                    <span className="aa-upd-server-sub">
                      {serverSummary.canAutoSsh && serverSummary.autoSshLabel
                        ? t('update.server.autoSshHint', { target: serverSummary.autoSshLabel })
                        : t('update.server.needSshHint')}
                    </span>
                    {((!hasInAppClientAction && !hotStaged) || (webHot?.usingHotBundle && nativeHasNewer)) && !isDownloading && !isVerifying && !isInstalling && !isReady && (
                      <div className="aa-upd-inline-actions">
                        <Button
                          size="sm"
                          variant={hasInAppClientAction ? 'secondary' : 'primary'}
                          icon={ServerCog}
                          data-testid="update-upgrade-server-only-btn"
                          onClick={() => {
                            if (serverSummary.canAutoSsh) void runAutoServerUpgrade()
                            else openServerSshModal()
                          }}
                        >
                          {t(hasInAppClientAction ? 'update.action.upgradeServerOnly' : 'update.action.upgradeServerNow')}
                        </Button>
                      </div>
                    )}
                  </div>
                )}

                {!serverBusy && !serverNeedsAction && !serverDone && serverOnlyUpdate && serverOutdated && (
                  <div className="aa-upd-server-card" data-testid="update-server-only-card">
                    <div className="aa-upd-server-head">
                      <span style={{ fontWeight: 500, color: 'var(--text)' }}>
                        {t('update.server.onlySummary', {
                          from: effectiveServerVersion || '?',
                          to: latestServerVersion || displayTargetVersion,
                        })}
                      </span>
                      <Button size="sm" variant="ghost" onClick={openServerSshModal}>
                        {t('update.action.configureSshShort')}
                      </Button>
                    </div>
                    <span className="aa-upd-server-sub">
                      {serverSummary.canAutoSsh && serverSummary.autoSshLabel
                        ? t('update.server.autoSshHint', { target: serverSummary.autoSshLabel })
                        : t('update.server.needSshHint')}
                    </span>
                  </div>
                )}

                {serverAuto.phase === 'idle' && serverUpToDate && !serverOfferLinked && (
                  <div className="aa-upd-callout is-safe" data-testid="update-server-up-to-date">
                    <CheckCircle2 size={14} className="aa-upd-callout-ic" aria-hidden />
                    <span>{t('update.server.alreadyUpToDate', { version: effectiveServerVersion || latestServerVersion || '' })}</span>
                  </div>
                )}
              </>
            )}

            {/* Local Edition embedded server auto-update note */}
            {isLocalDesktop && nativeHasNewer && !isReady && !isInstalling && (
              <div className="aa-upd-callout" data-testid="update-local-server-note">
                <ServerCog size={14} className="aa-upd-callout-ic" aria-hidden />
                <span>{t('update.server.localAutoNote', { version: state.latestVersion ?? displayTargetVersion })}</span>
              </div>
            )}

            {/* Lightweight Web UI Hot-Update fast-path (when compatible with running native shell) */}
            {hotAvailable && !hotBusy && !hotStaged && !isDownloading && !isVerifying && !isInstalling && !isReady && (
              <div className="aa-upd-callout is-safe" data-testid="update-hot-reload-banner">
                <Sparkles size={15} className="aa-upd-callout-ic" aria-hidden />
                <div className="stack gap-2" style={{ flex: 1 }}>
                  <span>
                    {t(
                      willUpgradeServerWithAction
                        ? 'update.hot.bannerWithServer'
                        : isLocalDesktop
                          ? 'update.hot.bannerLocalNote'
                          : 'update.hot.banner',
                      {
                        version: webHot?.availableVersion ?? state.latestVersion ?? '',
                        size: formatBytes(webHot?.downloadSize || 0),
                      },
                    )}
                  </span>
                  <div>
                    <Button
                      size="sm"
                      variant="primary"
                      icon={Sparkles}
                      disabled={serverBusy}
                      data-testid="update-hot-reload-btn"
                      onClick={() => void applyWebHotUpdateWithServer({ includeServer: includeServerUpgrade })}
                    >
                      {willUpgradeServerWithAction
                        ? t('update.action.hotReloadWithServer')
                        : t('update.action.hotReload', { size: formatBytes(webHot?.downloadSize || 0) })}
                    </Button>
                  </div>
                </div>
              </div>
            )}

            {/* Staged Web UI Hot-Update waiting for server upgrade or user reload */}
            {hotStaged && !hotBusy && (
              <div className="aa-upd-callout is-safe" data-testid="update-hot-staged-banner">
                <Sparkles size={15} className="aa-upd-callout-ic" aria-hidden />
                <div className="stack gap-2" style={{ flex: 1 }}>
                  <span>
                    {t(
                      serverBusy ? 'update.hot.stagedWaitingServer' : 'update.hot.stagedReady',
                      { version: stagedHotVersion },
                    )}
                  </span>
                  {!serverBusy && (
                    <div>
                      <Button
                        size="sm"
                        variant="secondary"
                        icon={RotateCcw}
                        data-testid="update-hot-reload-now-btn"
                        onClick={() => void reloadStagedWebBundle()}
                      >
                        {t('update.action.hotReloadOnly')}
                      </Button>
                    </div>
                  )}
                </div>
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
                  {webHot.phase === 'downloading' && webHot.progress && webHot.progress.bytesPerSecond > 0 && (
                    <span>{formatSpeed(webHot.progress.bytesPerSecond)}</span>
                  )}
                </div>
                <div className="aa-upd-bar-track" role="progressbar" aria-valuenow={webHot.progress?.percent ?? 0} aria-valuemin={0} aria-valuemax={100}>
                  <div
                    className={cx('aa-upd-bar-fill', webHot.phase !== 'downloading' && 'is-indeterminate')}
                    style={webHot.phase === 'downloading' ? { width: `${Math.max(3, webHot.progress?.percent ?? 0)}%` } : undefined}
                  />
                </div>
              </div>
            )}

            {webHot?.phase === 'rolled-back' && (
              <div className="aa-upd-callout is-warn">
                <AlertTriangle size={15} className="aa-upd-callout-ic" aria-hidden />
                <span>{t('update.hot.rolledBack')}</span>
              </div>
            )}

            {hotError && (
              <div className="aa-upd-callout is-err" role="alert" data-testid="update-hot-error-banner">
                <AlertTriangle size={15} className="aa-upd-callout-ic" aria-hidden />
                <div className="stack gap-1">
                  <span>{hotErrDisplay}</span>
                  {hotError.detail && (
                    <span style={{ opacity: 0.8, wordBreak: 'break-word' }}>{hotError.detail}</span>
                  )}
                </div>
              </div>
            )}

            {/* Pre-restart handoff checks when update is downloaded & verified */}
            {isReady && (
              <>
                {restartBlockedByServer ? (
                  <div className="aa-upd-callout is-warn" data-testid="update-waiting-server-banner">
                    <ServerCog size={15} className="aa-upd-callout-ic" aria-hidden />
                    <span>{t('update.server.waitBeforeRestart')}</span>
                  </div>
                ) : isAndroidApk && state.needsInstallPermission ? (
                  <div className="aa-upd-callout is-warn" data-testid="update-android-perm-callout">
                    <AlertTriangle size={15} className="aa-upd-callout-ic" aria-hidden />
                    <span>{t('update.android.needPerm')}</span>
                  </div>
                ) : (
                  <div className="aa-upd-callout is-safe">
                    <ShieldCheck size={15} className="aa-upd-callout-ic" aria-hidden />
                    <span>{t('update.handoff.safe')}</span>
                  </div>
                )}
                {!isAndroidApk && !restartBlockedByServer && activeTaskCount > 0 && (
                  <div className="aa-upd-callout is-warn" data-testid="update-active-tasks-warn">
                    <AlertTriangle size={15} className="aa-upd-callout-ic" aria-hidden />
                    <span>
                      {waitForIdle
                        ? t('update.handoff.waitingIdleBanner', { n: activeTaskCount })
                        : t('update.handoff.activeTasksWarn', { n: activeTaskCount })}
                    </span>
                  </div>
                )}
              </>
            )}

            {/* Remind-only explanation & optional .deb helper */}
            {!state.canInstallInApp && !hotOnlyUpdate && !serverOnlyUpdate && !isError && hasUnavailableReason && (
              <div className="aa-upd-callout">
                <CheckCircle2 size={14} className="aa-upd-callout-ic" aria-hidden />
                <span>{unavailableReasonText}</span>
              </div>
            )}

            {!state.canInstallInApp && !hotOnlyUpdate && !serverOnlyUpdate && state.platformKey === 'linux-x64-deb' && debCurlCmd && (
              <div className="aa-upd-cmd-row">
                <code>{debCurlCmd}</code>
                <Button size="sm" variant="ghost" icon={Copy} onClick={() => void onCopyDebCommand()}>
                  {t('common.copy')}
                </Button>
              </div>
            )}

            {/* Error state with clear cause + recovery path */}
            {isError && (
              <div className="aa-upd-callout is-err" role="alert" data-testid="update-error-banner">
                <AlertTriangle size={15} className="aa-upd-callout-ic" aria-hidden />
                <div className="stack gap-1">
                  <span>{errDisplay}</span>
                  {state.error?.detail && (
                    <span style={{ opacity: 0.8, wordBreak: 'break-word' }}>{state.error.detail}</span>
                  )}
                </div>
              </div>
            )}
          </div>

          {/* Footer actions */}
          <div className="aa-upd-foot">
            <div className="aa-upd-foot-links">
              <Button size="sm" variant="ghost" onClick={() => openUpdateDownload(true)}>
                {t('update.action.openReleases')}
              </Button>
              {!serverOnlyUpdate && !isDownloading && !isVerifying && !isInstalling && !isReady && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    void dismissUpdateReminder('skip')
                    setOpen(false)
                  }}
                >
                  {t('update.action.skipVersion')}
                </Button>
              )}
            </div>

            <div className="aa-upd-foot-actions">
              {hotBusy && webHot?.phase === 'downloading' && (
                <Button size="sm" variant="secondary" onClick={() => void cancelWebHotUpdate()}>
                  {t('update.action.cancel')}
                </Button>
              )}

              {isDownloading && (
                <Button size="sm" variant="secondary" onClick={() => void cancelAppUpdateDownload()}>
                  {t('update.action.cancel')}
                </Button>
              )}

              {isReady && restartBlockedByServer && (
                <Button size="sm" variant="primary" icon={Clock} disabled data-testid="update-waiting-server-btn">
                  {t('update.action.waitingServer')}
                </Button>
              )}

              {isReady && !restartBlockedByServer && isAndroidApk && state.needsInstallPermission && (
                <Button
                  size="sm"
                  variant="primary"
                  icon={ExternalLink}
                  data-testid="update-android-perm-btn"
                  onClick={() => void openAndroidInstallPermission()}
                >
                  {t('update.action.grantInstallPerm')}
                </Button>
              )}

              {isReady && !restartBlockedByServer && !isAndroidApk && activeTaskCount > 0 && !waitForIdle && (
                <>
                  <Button
                    size="sm"
                    variant="secondary"
                    icon={Clock}
                    data-testid="update-wait-idle-btn"
                    onClick={() => setInstallWhenIdle(true)}
                  >
                    {t('update.action.waitAndRestart')}
                  </Button>
                  <Button
                    size="sm"
                    variant="primary"
                    icon={RotateCcw}
                    data-testid="update-install-restart-btn"
                    onClick={() => void installAndRestartUpdate()}
                  >
                    {t('update.action.restartForce')}
                  </Button>
                </>
              )}

              {isReady && !restartBlockedByServer && !isAndroidApk && activeTaskCount > 0 && waitForIdle && (
                <Button size="sm" variant="secondary" onClick={() => setInstallWhenIdle(false)}>
                  {t('update.action.cancelWait')}
                </Button>
              )}

              {isReady && !restartBlockedByServer && ((isAndroidApk && !state.needsInstallPermission) || (!isAndroidApk && activeTaskCount === 0)) && (
                <Button
                  size="sm"
                  variant="primary"
                  icon={RotateCcw}
                  data-testid="update-install-restart-btn"
                  onClick={() => void installAndRestartUpdate()}
                >
                  {readyActionLabel}
                </Button>
              )}

              {state.canInstallInApp && !hotBusy && !serverOnlyUpdate && (state.phase === 'available' || isError) && (
                <>
                  {!isError && (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        void dismissUpdateReminder('later')
                        setOpen(false)
                      }}
                    >
                      {t('update.action.later')}
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="primary"
                    icon={isError ? RefreshCw : Download}
                    data-testid="update-download-btn"
                    onClick={() => void downloadAppUpdateWithServer({ includeServer: includeServerUpgrade })}
                  >
                    {t(
                      isError
                        ? 'update.action.retry'
                        : willUpgradeServerWithAction
                          ? 'update.action.downloadInstallWithServer'
                          : 'update.action.downloadInstall',
                    )}
                  </Button>
                </>
              )}

              {serverOnlyUpdate && !serverBusy && !serverNeedsAction && !isDownloading && !isVerifying && !isInstalling && (
                <Button
                  size="sm"
                  variant="primary"
                  icon={ServerCog}
                  data-testid="update-server-only-btn"
                  onClick={() => {
                    if (!serverSummary.canAutoSsh) {
                      openServerSshModal()
                    } else {
                      void runAutoServerUpgrade()
                    }
                  }}
                >
                  {t('update.action.upgradeServerNow')}
                </Button>
              )}

              {!state.canInstallInApp && !hotOnlyUpdate && !serverOnlyUpdate && !hotBusy && !isDownloading && !isVerifying && !isInstalling && (
                <>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      void dismissUpdateReminder('later')
                      setOpen(false)
                    }}
                  >
                    {t('update.action.snoozeDay')}
                  </Button>
                  <Button
                    size="sm"
                    variant="primary"
                    icon={ExternalLink}
                    data-testid="update-open-download-btn"
                    onClick={() => openUpdateDownload(false)}
                  >
                    {downloadActionLabel}
                  </Button>
                </>
              )}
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
