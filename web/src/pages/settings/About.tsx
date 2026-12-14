/** Settings > About: real runtime version, software update checker/installer, hub URL, device ID, and open-source notices. */
import { useEffect, useState } from 'react'
import { AlertTriangle, ArrowUpCircle, CheckCircle2, Copy, Download, ExternalLink, FolderOpen, RefreshCw, RotateCcw, ServerCog, ShieldCheck, Sparkles, Terminal, Trash2 } from 'lucide-react'
import { Button, Card, Pill, Switch } from '../../ui'
import { useLang, useT } from '../../lib/i18n'
import { useHub } from '../../lib/api'
import { useStore } from '../../lib/store'
import { relTime } from '../../lib/format'
import { copyText } from '../../lib/clipboard'
import {
  buildAgentDiagnosticReport,
  clearClientErrors,
  getRecentClientErrors,
  subscribeClientDiagnostics,
  type DesktopDiagnosticsInfo,
} from '../../lib/diagnostics'
import { LICENSES } from './data'
import {
  cancelAppUpdateDownload,
  cancelAutoServerUpgrade,
  cancelWebHotUpdate,
  checkForUpdates,
  dismissSelfUpgradeError,
  dismissServerAutoError,
  openAndroidInstallPermission,
  openUpdateDownload,
  restartAndUpgradeUnified,
  retryOrForceAutoServerUpgrade,
  rollbackWebHotUpdate,
  setAutoDownloadUpdates,
  setUpdateMirrorPrefix,
  useAppUpdate,
} from '../../features/update/useAppUpdate'
import { ServerUpgradeModal } from '../../features/update/ServerUpgradeModal'
import { DEFAULT_SERVER_UPGRADE_CMD, deriveCombinedUpdateStatus, formatBytes, formatSpeed } from '../../features/update/updateModel'

export function About() {
  const t = useT()
  const lang = useLang()
  const hub = useHub()
  const { toast } = useStore()
  const { state, serverSummary, dismissedSelfErrorAt, isElectron } = useAppUpdate()
  const [deviceId, setDeviceId] = useState<string | null>(null)
  const [mode, setMode] = useState<'local' | 'remote' | null>(null)
  const [serverUrl, setServerUrl] = useState<string | null>(null)
  const [mirrorInput, setMirrorInput] = useState(state.mirrorPrefix || '')
  const [diagInfo, setDiagInfo] = useState<DesktopDiagnosticsInfo | null>(null)
  const [clientErrorCount, setClientErrorCount] = useState(() => getRecentClientErrors().length)
  const [copyingDiag, setCopyingDiag] = useState(false)
  const [togglingVerbose, setTogglingVerbose] = useState(false)
  const [serverModalOpen, setServerModalOpen] = useState(false)
  const [actionBusy, setActionBusy] = useState(false)

  useEffect(() => {
    setMirrorInput(state.mirrorPrefix || '')
  }, [state.mirrorPrefix])

  useEffect(() => {
    setClientErrorCount(getRecentClientErrors().length)
    return subscribeClientDiagnostics(() => {
      setClientErrorCount(getRecentClientErrors().length)
    })
  }, [])

  const refreshDiagInfo = () => {
    if (!window.aaDiagnostics) return
    void window.aaDiagnostics.getInfo().then((r) => {
      if (r.ok) setDiagInfo(r.value)
    }).catch(() => undefined)
  }

  useEffect(() => {
    refreshDiagInfo()
  }, [])

  useEffect(() => {
    if (!window.aaSetup) return
    let alive = true
    void window.aaSetup.status().then((r) => {
      if (!alive || !r.ok) return
      if (r.value.deviceId) setDeviceId(r.value.deviceId)
      if (r.value.mode) setMode(r.value.mode)
      setServerUrl(r.value.serverUrl ?? null)
    }).catch(() => undefined)
    return () => { alive = false }
  }, [hub?.url])

  const runtimeLabel = window.aaSetup
    ? (mode === 'local' ? t('settings.about.runtime.local') : t('settings.about.runtime.desktop'))
    : t('settings.about.runtime.web')
  const hubAddress = hub ? (serverUrl || hub.url || window.location.origin) : null

  const combined = deriveCombinedUpdateStatus(state, serverSummary)
  const checking = state.phase === 'checking'
  const downloading = state.phase === 'downloading'
  const verifying = state.phase === 'verifying'
  const downloaded = state.phase === 'downloaded'
  const installing = state.phase === 'installing'
  const webHot = state.webHotUpdate || null
  const {
    webOnlySatisfied,
    hotAvailable,
    hotStaged,
    hotBusy,
    preferHotPath,
    clientReady,
    nativeHasNewer,
    restartBlockedByServer,
    serverOutdated,
    serverOfferLinked,
    serverSelfUpgradeSupported,
    serverStaged,
    serverApplying,
    serverSelfError,
    canAutoUpgradeServer,
    serverBusy,
    serverNeedsAction,
    serverDone,
    serverOnlyUpdate,
    effectiveServerVersion,
    latestServerVersion,
  } = combined
  const clientUpdateAvailable = nativeHasNewer || (preferHotPath && (hotAvailable || hotStaged))
  const isRemoteDesktop = Boolean(isElectron && serverSummary.mode === 'remote' && serverSummary.connected)
  const isRemoteConnected = Boolean(serverSummary.mode === 'remote' && serverSummary.connected)
  const serverLinkedNeeded = Boolean(isRemoteConnected && (serverOfferLinked || serverOutdated) && !serverDone)
  const legacyNeedsSsh = Boolean(isElectron && serverLinkedNeeded && !canAutoUpgradeServer && !serverBusy)
  const isWebPwa = !isElectron && (state.platform === 'web' || state.inAppUnavailableReason === 'web')
  const isWebServerSelfUpgrade = Boolean(isWebPwa && isRemoteConnected && serverSelfUpgradeSupported && (serverOutdated || serverOfferLinked) && !serverDone)
  const isLegacyNonDesktopServerOnly = Boolean(serverOnlyUpdate && !isElectron && !serverSelfUpgradeSupported)
  const serverAuto = serverSummary.autoState
  const selfUpg = serverSummary.selfUpgrade || null
  const selfErrVisible = Boolean(serverSelfError && (selfUpg?.updatedAt == null || dismissedSelfErrorAt !== selfUpg.updatedAt))
  const serverErrVisible = serverAuto.phase === 'error' || selfErrVisible
  const serverErrCode = serverAuto.phase === 'error'
    ? (serverAuto.error?.code || serverAuto.result?.code)
    : (selfUpg?.error?.code || selfUpg?.lastResult?.code)
  const serverErrResult = serverAuto.phase === 'error' ? serverAuto.result : selfUpg?.lastResult
  const hotError = webHot?.phase === 'error' ? webHot.error : null
  const badgeTargetVersion = nativeHasNewer
    ? state.latestVersion
    : (preferHotPath ? (webHot?.stagedVersion ?? webHot?.availableVersion ?? null) : null)
  const runUnifiedFromAbout = async (opts?: { includeServer?: boolean; force?: boolean }) => {
    if (actionBusy) return
    setActionBusy(true)
    try {
      const res = await restartAndUpgradeUnified(opts)
      if (res.needsSshModal) setServerModalOpen(true)
    } finally {
      setActionBusy(false)
    }
  }
  const onCopyServerCmd = async () => {
    const ok = await copyText(DEFAULT_SERVER_UPGRADE_CMD)
    if (ok) toast(t('update.action.copiedCmd'), { tone: 'ok' })
  }
  const formatServerErr = (code?: string): string => {
    if (!code) return t('serverUpgrade.err.generic')
    const key = `serverUpgrade.err.${code}`
    const translated = t(key)
    return translated === key ? t('serverUpgrade.err.generic') : translated
  }
  const readyLabel = state.installKind === 'installer'
    ? t('update.action.launchInstaller')
    : state.installKind === 'apk'
      ? t('update.action.installApk')
      : t('update.action.restartNow')
  const showClientOnlyButton = Boolean(
    !serverOnlyUpdate
    && !isWebServerSelfUpgrade
    && serverLinkedNeeded
    && (clientReady || state.canInstallInApp || preferHotPath)
    && !downloading
    && !verifying
    && !installing
    && !hotBusy
    && !restartBlockedByServer,
  )

  const saveMirror = async () => {
    const res = await setUpdateMirrorPrefix(mirrorInput.trim())
    if (res.ok) {
      toast(t('update.mirror.saved'), { tone: 'ok' })
    } else {
      const code = res.error?.code || 'E_UPDATE_MIRROR_INVALID'
      const key = `update.err.${code}`
      const msg = t(key) === key ? t('update.err.E_UPDATE_MIRROR_INVALID') : t(key)
      toast(msg, { tone: 'danger' })
    }
  }

  const isMacDesktop = diagInfo?.platform === 'darwin' || window.aaNative?.platform === 'darwin'
  const devToolsShortcut = isMacDesktop ? '⌘⌥I' : 'Ctrl+Shift+I'

  const handleToggleDevTools = async () => {
    if (!window.aaDiagnostics) return
    const res = await window.aaDiagnostics.toggleDevTools().catch(() => ({ ok: false as const }))
    if (!res.ok) {
      toast(t('settings.diag.devToolsFailed'), { tone: 'danger' })
      return
    }
    refreshDiagInfo()
  }

  const handleOpenLogDir = async () => {
    if (!window.aaDiagnostics) return
    const res = await window.aaDiagnostics.openLogDir().catch(() => ({ ok: false as const }))
    if (!res.ok) {
      toast(t('settings.diag.openLogsFailed'), { tone: 'danger' })
      return
    }
    refreshDiagInfo()
  }

  const handleToggleVerbose = async (next: boolean) => {
    if (!window.aaDiagnostics || togglingVerbose) return
    setTogglingVerbose(true)
    try {
      const res = await window.aaDiagnostics.setVerbose(next)
      if (res.ok) {
        setDiagInfo((prev) => (prev ? { ...prev, verbose: res.value.verbose } : prev))
        toast(t(res.value.verbose ? 'settings.diag.verboseOn' : 'settings.diag.verboseOff'), { tone: 'ok' })
      }
    } finally {
      setTogglingVerbose(false)
      refreshDiagInfo()
    }
  }

  const handleClearLogs = async () => {
    clearClientErrors()
    if (window.aaDiagnostics) {
      await window.aaDiagnostics.clearLogs().catch(() => undefined)
      refreshDiagInfo()
    }
    toast(t('settings.diag.cleared'), { tone: 'ok' })
  }

  const handleCopyDiagnostics = async () => {
    if (copyingDiag) return
    setCopyingDiag(true)
    try {
      let freshInfo = diagInfo
      let recentDesktopLogs = null
      if (window.aaDiagnostics) {
        const [infoRes, logsRes] = await Promise.all([
          window.aaDiagnostics.getInfo().catch(() => null),
          window.aaDiagnostics.getRecentLogs({ maxLines: 40, maxBytesPerChannel: 8000 }).catch(() => null),
        ])
        if (infoRes?.ok) {
          freshInfo = infoRes.value
          setDiagInfo(infoRes.value)
        }
        if (logsRes?.ok) recentDesktopLogs = logsRes.value
      }
      const report = buildAgentDiagnosticReport({
        appVersion: state.currentVersion,
        activeWebVersion: webHot?.activeWebVersion ?? null,
        usingHotBundle: Boolean(webHot?.usingHotBundle),
        runtimeLabel,
        mode,
        hubUrl: hubAddress,
        deviceId,
        desktopInfo: freshInfo,
        recentDesktopLogs,
      })
      const ok = await copyText(report)
      toast(t(ok ? 'settings.diag.copied' : 'settings.diag.copyFailed'), { tone: ok ? 'ok' : 'danger' })
    } finally {
      setCopyingDiag(false)
    }
  }

  return (
    <div className="settings-stack">
      <Card className="settings-card">
        <dl className="settings-kv">
          <dt>{t('settings.about.version')}</dt>
          <dd className="num">
            <code>v{state.currentVersion}</code>
            {' '}
            {webHot?.usingHotBundle && (
              <>
                <Pill tone="accent">{t('update.hot.activeBadge', { version: webHot.activeWebVersion })}</Pill>
                {' '}
              </>
            )}
            {clientUpdateAvailable && badgeTargetVersion
              ? <Pill tone={downloaded ? 'ok' : 'accent'}>{t('update.availableHint', { version: badgeTargetVersion })}</Pill>
              : (state.phase === 'up-to-date' || webOnlySatisfied) && !clientUpdateAvailable && !hotAvailable && !hotStaged
                ? <Pill tone="ok">{t('update.devices.upToDate')}</Pill>
                : null}
          </dd>
          <dt>{t('settings.about.runtime')}</dt><dd>{runtimeLabel}</dd>
          {deviceId && <><dt>{t('settings.about.deviceId')}</dt><dd><code>{deviceId}</code></dd></>}
          <dt>{t('settings.about.hub')}</dt>
          <dd>{hubAddress ? <code>{hubAddress}</code> : <span className="muted">{t('settings.about.hub.none')}</span>}</dd>
        </dl>
      </Card>

      {/* Software Update Card */}
      <Card className="settings-card" data-testid="about-update-card">
        <div className="row between gap-3 wrap" style={{ alignItems: 'center' }}>
          <div className="stack gap-1">
            <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
              <ArrowUpCircle size={16} aria-hidden />
              <h3 style={{ margin: 0 }}>{t('update.sectionTitle')}</h3>
            </div>
            <span className="settings-hint">
              {t(state.canInstallInApp ? 'update.channel.inApp' : 'update.channel.remind')}
            </span>
          </div>
          <div className="row gap-2 wrap">
            {!downloading && !verifying && !installing && (
              <Button
                size="sm"
                variant="secondary"
                icon={RefreshCw}
                disabled={checking}
                data-testid="about-check-update-btn"
                onClick={() => void checkForUpdates({ silent: false })}
              >
                {checking ? t('update.action.checking') : t('update.action.checkNow')}
              </Button>
            )}
            {downloading && (
              <Button size="sm" variant="secondary" onClick={() => void cancelAppUpdateDownload()}>
                {t('update.action.cancel')}
              </Button>
            )}
            {hotBusy && webHot?.phase === 'downloading' && (
              <Button size="sm" variant="secondary" onClick={() => void cancelWebHotUpdate()}>
                {t('update.action.cancel')}
              </Button>
            )}
            {downloaded && state.installKind === 'apk' && state.needsInstallPermission && (
              <Button size="sm" variant="primary" icon={ExternalLink} onClick={() => void openAndroidInstallPermission()}>
                {t('update.action.grantInstallPerm')}
              </Button>
            )}
            {downloaded && !(state.installKind === 'apk' && state.needsInstallPermission) && (
              <Button
                size="sm"
                variant="primary"
                icon={RotateCcw}
                disabled={restartBlockedByServer || actionBusy}
                onClick={() => void runUnifiedFromAbout({ includeServer: true })}
              >
                {restartBlockedByServer
                  ? t('update.action.waitingServer')
                  : state.installKind === 'installer'
                    ? (serverLinkedNeeded && legacyNeedsSsh ? t('update.action.verifySshAndUpgrade') : readyLabel)
                    : state.installKind === 'apk'
                      ? readyLabel
                      : serverLinkedNeeded
                        ? (legacyNeedsSsh ? t('update.action.verifySshAndUpgrade') : t('update.action.restartWithServer'))
                        : readyLabel}
              </Button>
            )}
            {!downloaded && preferHotPath && !hotBusy && !downloading && !verifying && !installing && (
              <Button size="sm" variant="primary" icon={Sparkles} disabled={restartBlockedByServer || actionBusy} onClick={() => void runUnifiedFromAbout({ includeServer: true })}>
                {serverLinkedNeeded
                  ? (legacyNeedsSsh ? t('update.action.verifySshAndUpgrade') : t('update.action.reloadWithServer'))
                  : t('update.action.reloadNow')}
              </Button>
            )}
            {!downloaded && !preferHotPath && state.canInstallInApp && !hotBusy && (state.phase === 'available' || state.phase === 'error') && (
              <Button
                size="sm"
                variant="primary"
                icon={state.phase === 'error' ? RefreshCw : Download}
                disabled={actionBusy}
                onClick={() => {
                  if (state.phase === 'error' && state.error?.code === 'E_UPDATE_CHECK_FAILED') {
                    void checkForUpdates({ silent: false })
                    return
                  }
                  void runUnifiedFromAbout({ includeServer: true })
                }}
              >
                {t(
                  state.phase === 'error'
                    ? 'update.action.retry'
                    : serverLinkedNeeded && canAutoUpgradeServer
                      ? 'update.action.downloadWithServer'
                      : 'update.action.downloadInstall',
                )}
              </Button>
            )}
            {(serverOnlyUpdate || isWebServerSelfUpgrade) && !isLegacyNonDesktopServerOnly && !serverBusy && !serverNeedsAction && (
              <Button size="sm" variant="primary" icon={ServerCog} disabled={actionBusy} onClick={() => void runUnifiedFromAbout({ includeServer: true })}>
                {legacyNeedsSsh ? t('update.action.configureSshUpgrade') : t('update.action.upgradeServerNow')}
              </Button>
            )}
            {isLegacyNonDesktopServerOnly && (
              <Button size="sm" variant="primary" icon={Copy} onClick={() => void onCopyServerCmd()}>
                {t('update.action.copyServerCmd')}
              </Button>
            )}
            {!state.canInstallInApp && clientUpdateAvailable && !preferHotPath && !isWebServerSelfUpgrade && (
              <Button size="sm" variant="primary" icon={ExternalLink} onClick={() => openUpdateDownload(false)}>
                {t('update.action.openDownload')}
              </Button>
            )}
            {showClientOnlyButton && (
              <Button
                size="sm"
                variant="ghost"
                disabled={actionBusy}
                onClick={() => void runUnifiedFromAbout({ includeServer: false })}
              >
                {t(clientReady ? 'update.action.restartClientOnly' : 'update.action.skipServerNow')}
              </Button>
            )}
            {webHot?.usingHotBundle && !hotBusy && (
              <Button size="sm" variant="ghost" onClick={() => void rollbackWebHotUpdate()}>
                {t('update.action.hotRollback')}
              </Button>
            )}
          </div>
        </div>

        {(downloading || verifying || installing) && (
          <div className="aa-upd-progress-card" style={{ marginTop: 10 }}>
            <div className="aa-upd-progress-top">
              <span>
                {downloading && state.backgroundDownloading
                  ? t('update.bgPreparing', { version: state.latestVersion ?? '', pct: state.progress?.percent ?? 0 })
                  : downloading
                    ? t('update.progress.downloading', { version: state.latestVersion ?? '', pct: state.progress?.percent ?? 0 })
                    : verifying
                      ? t('update.progress.verifying')
                      : t('update.progress.installing', { version: state.latestVersion ?? '' })}
              </span>
              {downloading && state.progress && state.progress.bytesPerSecond > 0 && (
                <span>{formatSpeed(state.progress.bytesPerSecond)}</span>
              )}
            </div>
            <div
              className="aa-upd-bar-track"
              role="progressbar"
              aria-valuenow={downloading ? (state.progress?.percent ?? 0) : undefined}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <div
                className={downloading ? 'aa-upd-bar-fill' : 'aa-upd-bar-fill is-indeterminate'}
                style={downloading ? { width: `${Math.max(3, state.progress?.percent ?? 0)}%` } : undefined}
              />
            </div>
            {downloading && state.progress && state.progress.totalBytes > 0 && (
              <span className="settings-hint">
                {t('update.progress.detail', {
                  received: formatBytes(state.progress.receivedBytes),
                  total: formatBytes(state.progress.totalBytes),
                })}
              </span>
            )}
          </div>
        )}

        {hotBusy && webHot && (
          <div className="aa-upd-progress-card" style={{ marginTop: 10 }}>
            <div className="aa-upd-progress-top">
              <span>
                {webHot.phase === 'downloading'
                  ? t('update.progress.downloading', { version: webHot.availableVersion ?? '', pct: webHot.progress?.percent ?? 0 })
                  : webHot.phase === 'verifying'
                    ? t('update.progress.verifying')
                    : t('update.hot.applying')}
              </span>
            </div>
            <div
              className="aa-upd-bar-track"
              role="progressbar"
              aria-valuenow={webHot.phase === 'downloading' ? (webHot.progress?.percent ?? 0) : undefined}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <div
                className={webHot.phase === 'downloading' ? 'aa-upd-bar-fill' : 'aa-upd-bar-fill is-indeterminate'}
                style={webHot.phase === 'downloading' ? { width: `${Math.max(3, webHot.progress?.percent ?? 0)}%` } : undefined}
              />
            </div>
          </div>
        )}

        {state.phase === 'up-to-date' && !clientUpdateAvailable && !serverOutdated && !serverBusy && (
          <p className="settings-hint" style={{ margin: '8px 0 0', display: 'flex', alignItems: 'center', gap: 6 }}>
            <CheckCircle2 size={14} aria-hidden />
            <span>{t('update.upToDate', { version: state.currentVersion })}</span>
          </p>
        )}

        {isRemoteConnected && (serverBusy || serverNeedsAction || serverDone || serverOutdated || serverOfferLinked) && (
          <div style={{ marginTop: 10 }}>
            {serverBusy && (
              <div className="aa-upd-progress-card">
                <div className="aa-upd-progress-top">
                  <span>
                    {serverAuto.phase === 'inspecting'
                      ? t('update.server.inspecting')
                      : serverApplying
                        ? t('update.pill.serverRestarting')
                        : t('update.server.upgrading', {
                            step: serverAuto.progress?.phase
                              ? (t(`serverUpgrade.step.${serverAuto.progress.phase}`) === `serverUpgrade.step.${serverAuto.progress.phase}`
                                  ? serverAuto.progress.message
                                  : t(`serverUpgrade.step.${serverAuto.progress.phase}`))
                              : t('serverUpgrade.step.preflight'),
                          })}
                  </span>
                  {!serverApplying && (
                    <div className="row gap-2" style={{ alignItems: 'center', flexShrink: 0 }}>
                      {serverAuto.progress && serverAuto.progress.percent > 0 && <span>{serverAuto.progress.percent}%</span>}
                      <Button size="sm" variant="ghost" onClick={() => void cancelAutoServerUpgrade()}>
                        {t('serverUpgrade.action.cancel')}
                      </Button>
                    </div>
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
                    className={!serverApplying && serverAuto.phase === 'upgrading' && serverAuto.progress && serverAuto.progress.percent > 0 ? 'aa-upd-bar-fill' : 'aa-upd-bar-fill is-indeterminate'}
                    style={!serverApplying && serverAuto.phase === 'upgrading' && serverAuto.progress && serverAuto.progress.percent > 0
                      ? { width: `${Math.max(4, serverAuto.progress.percent)}%` }
                      : undefined}
                  />
                </div>
              </div>
            )}

            {serverDone && (
              <div className="aa-upd-callout is-safe">
                <ShieldCheck size={15} className="aa-upd-callout-ic" aria-hidden />
                <span>
                  {serverAuto.alreadyUpToDate
                    ? t('update.server.alreadyUpToDate', { version: serverAuto.toVersion || effectiveServerVersion || latestServerVersion || '' })
                    : t('update.server.upgradedInline', { to: serverAuto.toVersion || latestServerVersion || '' })}
                </span>
              </div>
            )}

            {serverAuto.phase === 'needs_auth' && isRemoteDesktop && (
              <div className="aa-upd-callout is-warn">
                <AlertTriangle size={15} className="aa-upd-callout-ic" aria-hidden />
                <div className="stack gap-1" style={{ flex: 1 }}>
                  <span>{t('update.server.needsAuthBanner')}</span>
                  <div className="aa-upd-inline-actions">
                    <Button size="sm" variant="primary" icon={ServerCog} onClick={() => setServerModalOpen(true)}>
                      {t('update.action.configureSshUpgrade')}
                    </Button>
                    {!serverOnlyUpdate && (clientReady || state.canInstallInApp || preferHotPath) && (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={actionBusy}
                        onClick={() => {
                          void dismissServerAutoError({ uncheckServer: false })
                          void runUnifiedFromAbout({ includeServer: false })
                        }}
                      >
                        {t('update.action.skipServerNow')}
                      </Button>
                    )}
                  </div>
                </div>
              </div>
            )}

            {serverAuto.phase === 'needs_force' && (
              <div className="aa-upd-callout is-warn">
                <AlertTriangle size={15} className="aa-upd-callout-ic" aria-hidden />
                <div className="stack gap-1" style={{ flex: 1 }}>
                  <span>{t('update.server.needsForceBanner', { n: serverAuto.activeSessionsCount || 1 })}</span>
                  <div className="aa-upd-inline-actions">
                    <Button
                      size="sm"
                      variant="primary"
                      icon={ServerCog}
                      disabled={actionBusy}
                      onClick={() => {
                        if (downloaded || preferHotPath) {
                          void runUnifiedFromAbout({ includeServer: true, force: true })
                        } else {
                          void retryOrForceAutoServerUpgrade({ force: true })
                        }
                      }}
                    >
                      {t('update.action.forceServerUpgrade')}
                    </Button>
                    {isRemoteDesktop && (
                      <Button size="sm" variant="ghost" onClick={() => setServerModalOpen(true)}>
                        {t('update.action.openServerDetails')}
                      </Button>
                    )}
                  </div>
                </div>
              </div>
            )}

            {serverErrVisible && (
              <div className="aa-upd-callout is-err" role="alert">
                <AlertTriangle size={15} className="aa-upd-callout-ic" aria-hidden />
                <div className="stack gap-1" style={{ flex: 1 }}>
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
                    {isRemoteDesktop && (
                      <Button size="sm" variant="ghost" onClick={() => setServerModalOpen(true)}>
                        {t('update.action.openServerDetails')}
                      </Button>
                    )}
                    {!serverOnlyUpdate && (clientReady || state.canInstallInApp || preferHotPath) && (
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={actionBusy}
                        onClick={() => {
                          dismissSelfUpgradeError()
                          void dismissServerAutoError({ uncheckServer: false })
                          void runUnifiedFromAbout({ includeServer: false })
                        }}
                      >
                        {t('update.action.skipServerNow')}
                      </Button>
                    )}
                  </div>
                </div>
              </div>
            )}

            {isLegacyNonDesktopServerOnly && (
              <div className="stack gap-2">
                <div className="aa-upd-callout">
                  <AlertTriangle size={15} className="aa-upd-callout-ic" aria-hidden />
                  <span>{t('update.reason.serverLegacyCli')}</span>
                </div>
                <div className="aa-upd-cmd-row">
                  <code>{DEFAULT_SERVER_UPGRADE_CMD}</code>
                  <Button size="sm" variant="ghost" icon={Copy} onClick={() => void onCopyServerCmd()}>
                    {t('common.copy')}
                  </Button>
                </div>
              </div>
            )}

            {!serverBusy && !serverNeedsAction && !serverDone && !isLegacyNonDesktopServerOnly && serverOutdated && effectiveServerVersion && latestServerVersion && (
              <div className="aa-upd-callout">
                <ServerCog size={15} className="aa-upd-callout-ic" aria-hidden />
                <span>
                  {serverStaged
                    ? t(serverOnlyUpdate || isWebServerSelfUpgrade ? 'update.status.serverStagedOnly' : 'update.status.serverStaged', { version: latestServerVersion })
                    : serverSelfUpgradeSupported
                      ? t(serverOnlyUpdate || isWebServerSelfUpgrade ? 'update.status.serverSelfReadyOnly' : 'update.status.serverSelfReady')
                      : t('update.server.onlySummary', { from: effectiveServerVersion, to: latestServerVersion })}
                </span>
              </div>
            )}
          </div>
        )}

        {state.phase === 'error' && state.error && (
          <p className="settings-err" role="alert" style={{ margin: '8px 0 0' }}>
            {t(`update.err.${state.error.code}`) === `update.err.${state.error.code}`
              ? t('update.err.generic')
              : t(`update.err.${state.error.code}`)}
          </p>
        )}

        {hotError && (
          <p className="settings-err" role="alert" style={{ margin: '8px 0 0' }}>
            {t(`update.err.${hotError.code}`) === `update.err.${hotError.code}`
              ? t('update.err.generic')
              : t(`update.err.${hotError.code}`)}
          </p>
        )}

        {isElectron && window.aaUpdater?.setAutoDownload && state.canInstallInApp && (
          <div className="row between gap-3 wrap" style={{ marginTop: 12, alignItems: 'center' }}>
            <div className="stack gap-1" style={{ flex: '1 1 240px' }}>
              <span style={{ fontWeight: 500, fontSize: 'var(--fs-ui)' }}>{t('update.action.autoDownloadLabel')}</span>
              <span className="settings-hint">{t('update.action.autoDownloadHint')}</span>
            </div>
            <Switch
              checked={state.autoDownloadEnabled !== false}
              label={t('update.action.autoDownloadLabel')}
              onChange={(next) => void setAutoDownloadUpdates(next)}
            />
          </div>
        )}

        {isElectron && window.aaUpdater?.setMirrorPrefix && (
          <details className="aa-upd-advanced">
            <summary>{t('update.action.advancedMirror')}</summary>
            <div className="row gap-2 wrap" style={{ marginTop: 10, alignItems: 'flex-end' }}>
              <label className="agent-setup-field grow" style={{ minWidth: 220 }}>
                <span className="field-label">{t('update.mirror.label')}</span>
                <input
                  className="input"
                  value={mirrorInput}
                  placeholder={t('update.mirror.placeholder')}
                  onChange={(e) => setMirrorInput(e.target.value)}
                />
              </label>
              <Button size="sm" variant="secondary" onClick={() => void saveMirror()}>
                {t('update.mirror.save')}
              </Button>
            </div>
          </details>
        )}

        {state.checkedAt && (
          <p className="settings-hint" style={{ margin: '6px 0 0' }}>
            {t('update.lastChecked', { time: relTime(new Date(state.checkedAt).toISOString(), lang, new Date()) })}
          </p>
        )}
      </Card>

      {/* Developer Tools & Diagnostics Card */}
      <Card className="settings-card" data-testid="about-diagnostics-card">
        <div className="row between gap-3 wrap" style={{ alignItems: 'center' }}>
          <div className="stack gap-1">
            <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
              <Terminal size={16} aria-hidden />
              <h3 style={{ margin: 0 }}>{t('settings.diag.title')}</h3>
              {diagInfo?.remoteDebuggingPort ? (
                <Pill tone="warn">CDP :{diagInfo.remoteDebuggingPort}</Pill>
              ) : null}
            </div>
            <span className="settings-hint">{t('settings.diag.sub')}</span>
          </div>
          <div className="row gap-2 wrap">
            {isElectron && window.aaDiagnostics && (
              <Button
                size="sm"
                variant="secondary"
                icon={Terminal}
                data-testid="about-open-devtools-btn"
                onClick={() => void handleToggleDevTools()}
              >
                {t('settings.diag.openDevTools')}
              </Button>
            )}
            {isElectron && window.aaDiagnostics && (
              <Button
                size="sm"
                variant="secondary"
                icon={FolderOpen}
                data-testid="about-open-logs-btn"
                onClick={() => void handleOpenLogDir()}
              >
                {t('settings.diag.openLogs')}
              </Button>
            )}
            <Button
              size="sm"
              variant="primary"
              icon={Copy}
              disabled={copyingDiag}
              data-testid="about-copy-diagnostics-btn"
              onClick={() => void handleCopyDiagnostics()}
            >
              {copyingDiag ? t('settings.diag.copying') : t('settings.diag.copyReport')}
            </Button>
          </div>
        </div>

        <dl className="settings-kv" style={{ marginTop: 12 }}>
          <dt>{t('settings.diag.clientErrors')}</dt>
          <dd>
            {clientErrorCount === 0
              ? <span className="muted">{t('settings.diag.clientErrorsNone')}</span>
              : <Pill tone="warn">{t('settings.diag.clientErrorsCount', { n: clientErrorCount })}</Pill>}
          </dd>
          {diagInfo?.logDir && (
            <>
              <dt>{t('settings.diag.logDir')}</dt>
              <dd><code style={{ wordBreak: 'break-all' }}>{diagInfo.logDir}</code></dd>
              <dt>{t('settings.diag.logFiles')}</dt>
              <dd className="num">
                {diagInfo.files.map((f) => `${f.name} (${formatBytes(f.sizeBytes)})`).join(' · ')}
              </dd>
            </>
          )}
        </dl>

        {isElectron && window.aaDiagnostics && (
          <div className="row between gap-3 wrap" style={{ marginTop: 12, alignItems: 'center' }}>
            <div className="stack gap-1" style={{ flex: '1 1 260px' }}>
              <span style={{ fontWeight: 500 }}>{t('settings.diag.verboseLabel')}</span>
              <span className="settings-hint">{t('settings.diag.verboseHint')}</span>
            </div>
            <div className="row gap-2" style={{ alignItems: 'center' }}>
              <Switch
                checked={Boolean(diagInfo?.verbose)}
                disabled={togglingVerbose}
                label={t('settings.diag.verboseLabel')}
                onChange={(next) => void handleToggleVerbose(next)}
              />
              <Button
                size="sm"
                variant="ghost"
                icon={Trash2}
                data-testid="about-clear-logs-btn"
                onClick={() => void handleClearLogs()}
              >
                {t('settings.diag.clearLogs')}
              </Button>
            </div>
          </div>
        )}

        {isElectron && window.aaDiagnostics && (
          <p className="settings-hint" style={{ margin: '10px 0 0' }}>
            {t('settings.diag.shortcutHint', { shortcut: devToolsShortcut })}
          </p>
        )}

        {diagInfo?.remoteDebuggingPort && (
          <p className="settings-hint" style={{ margin: '6px 0 0' }}>
            {t('settings.diag.cdpActive', { port: diagInfo.remoteDebuggingPort })}
          </p>
        )}
      </Card>

      <Card className="settings-card">
        <h3>{t('settings.about.licenses')}</h3>
        <ul className="settings-licenses">{LICENSES.map((l) => <li key={l}>{l}</li>)}</ul>
      </Card>

      {isElectron && window.aaUpdater && (
        <ServerUpgradeModal
          open={serverModalOpen}
          onClose={() => setServerModalOpen(false)}
        />
      )}
    </div>
  )
}
