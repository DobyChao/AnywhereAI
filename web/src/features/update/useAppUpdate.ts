/**
 * Shared singleton update store across the entire UI (TopBarUpdateBadge, Settings > About,
 * Settings > Devices, Settings > Server).
 *
 * - On Electron: backed by `window.aaUpdater` (real in-app download/verify/atomic-swap/restart on
 *   macOS & Linux AppImage; SHA-256 verified NSIS installer handoff on Windows; lightweight Web UI
 *   hot-updates with automatic rollback; paced reminders on Linux .deb or read-only macOS DMG).
 * - On Mobile (Capacitor iOS/Android) & Web/PWA: checks Hub `/api/v1/update/manifest` proxy (with
 *   direct GitHub & mirror fallback) plus native Android in-app APK download/verify/installer handoff.
 */
import { useEffect, useSyncExternalStore } from 'react'
import { getAppVersion, subscribeAppVersion } from '../../lib/appVersion'
import { kind, nativePlatform, onNativeAppState, openExternal } from '../../lib/native'
import { getHub, hubClient, onHubChange } from '../../lib/api'
import {
  DEFAULT_GH_API_URL,
  DEFAULT_MANIFEST_URL,
  DEFAULT_MIRROR_FALLBACKS,
  DEFAULT_RELEASES_PAGE_URL,
  evaluateReminderCadence,
  isNeedsAuthServerErrorCode,
  isNewerVersion,
  isSafeHttpsUrl,
  isServerUpgradeBusy,
  makeIdleServerAutoState,
  nextSnoozePrefs,
  normalizeClientRelease,
  parseSemver,
  resolveClientAutoSshCandidate,
  shouldOfferLinkedServerUpgrade,
  type ReminderPrefs,
  type RemoteServerUpdateSummary,
  type ServerAutoUpgradeOutcome,
  type ServerAutoUpgradeState,
  type UpdateError,
  type UpdaterState,
} from './updateModel'

interface AndroidUpdaterPluginBridge {
  getCapabilities(): Promise<{
    supported?: boolean
    canRequestPackageInstalls?: boolean
    hasStagedApk?: boolean
    stagedVersion?: string
    versionName?: string
    versionCode?: number
  }>
  openInstallPermissionSettings(): Promise<{ opened?: boolean; alreadyGranted?: boolean }>
  downloadAndInstall(opts: {
    url?: string
    urls?: string[]
    sha256: string
    version?: string
    filename?: string
    mirrorPrefix?: string
  }): Promise<{ ok?: boolean; canceled?: boolean; launchedInstaller?: boolean; needsInstallPermission?: boolean }>
  installDownloaded(): Promise<{ ok?: boolean; launchedInstaller?: boolean; needsInstallPermission?: boolean }>
  cancelDownload(): Promise<{ canceled?: boolean }>
  addListener?(
    eventName: 'downloadProgress',
    cb: (ev: {
      phase?: string
      percent?: number
      receivedBytes?: number
      totalBytes?: number
      bytesPerSecond?: number
      source?: string
    }) => void,
  ): Promise<{ remove: () => void }> | { remove: () => void }
}

function getAndroidUpdaterPlugin(): AndroidUpdaterPluginBridge | null {
  if (typeof window === 'undefined') return null
  if (nativePlatform() !== 'android') return null
  const plugin = window.Capacitor?.Plugins?.AnywhereUpdater as AndroidUpdaterPluginBridge | undefined
  if (!plugin || typeof plugin.downloadAndInstall !== 'function') return null
  return plugin
}

const REMINDER_STORAGE_KEY = 'aa.update.reminder.v1'
const MOBILE_INITIAL_DELAY_MS = 8_000
const MOBILE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000 // 6h
const RESUME_MIN_GAP_MS = 30 * 60 * 1000 // 30m

function readLocalReminderPrefs(): ReminderPrefs {
  if (typeof window === 'undefined') return {}
  try {
    const raw = window.localStorage.getItem(REMINDER_STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as ReminderPrefs
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function writeLocalReminderPrefs(next: ReminderPrefs): void {
  if (typeof window === 'undefined') return
  try {
    window.localStorage.setItem(REMINDER_STORAGE_KEY, JSON.stringify(next))
  } catch { /* ignore storage quota errors */ }
}

function resolveWebPlatformKey(): string {
  const plat = nativePlatform()
  if (plat === 'ios') return 'ios'
  if (plat === 'android') return 'android'
  if (plat === 'windows') return 'win32-x64'
  if (plat === 'linux') return 'linux-x64-deb'
  if (plat === 'macos') return 'darwin-arm64'
  return 'web'
}

function makeInitialState(): UpdaterState {
  const ver = getAppVersion()
  const plat = nativePlatform()
  const platformKey = resolveWebPlatformKey()
  const prefs = readLocalReminderPrefs()
  return {
    phase: 'idle',
    currentVersion: ver,
    platform: plat,
    arch: 'unknown',
    platformKey,
    mode: 'remind',
    canInstallInApp: false,
    installKind: null,
    inAppUnavailableReason: plat === 'ios' ? 'ios' : plat === 'android' ? 'android' : plat === 'web' ? 'web' : null,
    needsInstallPermission: false,
    mirrorPrefix: '',
    latestVersion: null,
    tag: null,
    publishedAt: null,
    releaseNotes: '',
    releaseUrl: DEFAULT_RELEASES_PAGE_URL,
    downloadUrl: null,
    downloadFilename: null,
    downloadSize: 0,
    downloadSha256: null,
    checkedAt: null,
    progress: null,
    error: null,
    justUpdated: null,
    reminder: evaluateReminderCadence(prefs, null, ver),
    serverManifest: null,
    webHotUpdate: null,
  }
}

function makeInitialServerSummary(): RemoteServerUpdateSummary {
  return {
    mode: null,
    connected: false,
    serverUrl: null,
    currentVersion: null,
    latestVersion: null,
    canAutoSsh: false,
    autoSshLabel: null,
    autoSshReason: null,
    autoState: makeIdleServerAutoState(),
  }
}

let state: UpdaterState = makeInitialState()
let serverSummary: RemoteServerUpdateSummary = makeInitialServerSummary()
let includeServerUpgrade = true
let pendingHotReloadAfterServer = false
let initialized = false
let waitForIdle = false
let bannerDismissedThisSession = false
let lastMobileCheckAt = 0
let mobileCheckInFlight: Promise<UpdaterState> | null = null
let serverAutoInFlight: Promise<ServerAutoUpgradeOutcome> | null = null
let serverAutoRunSeq = 0
let serverRefreshSeq = 0
let lastServerDoneToastKey: string | null = null
let androidDownloadInFlight = false
let androidDownloadSeq = 0
const listeners = new Set<() => void>()

function emit() {
  for (const fn of listeners) {
    try { fn() } catch { /* ignore */ }
  }
}

export function markServerDoneToastShown(key: string): boolean {
  if (!key || lastServerDoneToastKey === key) return false
  lastServerDoneToastKey = key
  return true
}

function setState(next: UpdaterState) {
  const prevVer = state.latestVersion
  const prevServerVer = state.serverManifest?.version ?? null
  state = next

  // If a newer release arrived after an earlier server upgrade completed, clear stale `done` state immediately.
  const nextLatestServer = next.serverManifest?.version ?? next.latestVersion ?? null
  if (
    nextLatestServer
    && !isServerUpgradeBusy(serverSummary.autoState)
    && serverSummary.autoState.phase === 'done'
    && serverSummary.autoState.toVersion
    && isNewerVersion(nextLatestServer, serverSummary.autoState.toVersion)
  ) {
    serverSummary = {
      ...serverSummary,
      latestVersion: nextLatestServer,
      autoState: makeIdleServerAutoState(),
    }
    if (typeof window !== 'undefined') {
      void window.aaUpdater?.resetServerAutoState?.().catch(() => undefined)
    }
  }

  emit()
  if (
    typeof window !== 'undefined'
    && window.aaUpdater
    && (next.latestVersion !== prevVer || (next.serverManifest?.version ?? null) !== prevServerVer)
  ) {
    void refreshServerUpdateInfo()
  }
}

function setServerSummary(next: RemoteServerUpdateSummary) {
  serverSummary = next
  emit()
}

function setServerAutoState(nextAuto: ServerAutoUpgradeState) {
  serverSummary = { ...serverSummary, autoState: nextAuto }
  emit()
}

async function fetchLiveServerVersion(): Promise<string | null> {
  if (!getHub()?.url) return null
  try {
    const res = await hubClient.get<{ version?: string }>('/api/v1/server/version', { retries: 0 })
    const ver = typeof res?.version === 'string' ? res.version.trim() : ''
    if (ver && parseSemver(ver)) return ver
  } catch { /* fallback to /api/v1/healthz below */ }
  try {
    const res = await hubClient.get<{ version?: string }>('/api/v1/healthz', { retries: 0 })
    const ver = typeof res?.version === 'string' ? res.version.trim() : ''
    if (ver && parseSemver(ver)) return ver
  } catch { /* ignore */ }
  return null
}

export async function refreshServerUpdateInfo(): Promise<RemoteServerUpdateSummary> {
  if (typeof window === 'undefined') return serverSummary
  const seq = ++serverRefreshSeq
  const bridge = window.aaUpdater
  const [ctxRes, liveVer] = await Promise.all([
    bridge?.getServerContext
      ? bridge.getServerContext().catch(() => null)
      : Promise.resolve(null),
    fetchLiveServerVersion().catch(() => null),
  ])
  if (seq !== serverRefreshSeq) return serverSummary

  const ctx = ctxRes && ctxRes.ok ? ctxRes.value : null
  const hubUrl = getHub()?.url ?? null
  const mode = ctx ? ctx.mode : serverSummary.mode
  const connected = ctx ? Boolean(ctx.connected || hubUrl) : Boolean(hubUrl)
  const nextServerUrl = mode === 'remote' ? (ctx?.serverUrl ?? null) : (ctx?.serverUrl ?? hubUrl ?? null)
  const serverChanged = Boolean(serverSummary.serverUrl && nextServerUrl && serverSummary.serverUrl !== nextServerUrl)
  const shouldResetAuto = serverChanged || !connected || mode !== 'remote'

  const fallbackCand = ctx && mode === 'remote' && connected
    ? resolveClientAutoSshCandidate(ctx)
    : null
  const canAutoSsh = typeof ctx?.canAutoSsh === 'boolean'
    ? ctx.canAutoSsh
    : Boolean(fallbackCand?.ready)
  const autoSshLabel = ctx?.autoSshLabel !== undefined
    ? ctx.autoSshLabel
    : (fallbackCand?.label ?? null)
  const autoSshReason = ctx?.autoSshReason !== undefined
    ? ctx.autoSshReason
    : (fallbackCand && !fallbackCand.ready ? fallbackCand.reason : null)

  const latestVersion =
    ctx?.latestServerRelease?.version
    ?? ctx?.latestVersion
    ?? state.serverManifest?.version
    ?? state.latestVersion
    ?? null

  let nextAutoState: ServerAutoUpgradeState
  if (shouldResetAuto) {
    nextAutoState = makeIdleServerAutoState()
    pendingHotReloadAfterServer = false
    if (bridge?.resetServerAutoState && !isServerUpgradeBusy(serverSummary.autoState)) {
      void bridge.resetServerAutoState().catch(() => undefined)
    }
  } else if (ctx?.autoState) {
    // Anti-clobber guard: never overwrite fresher live state or an in-flight auto-upgrade with an older snapshot
    const curAuto = serverSummary.autoState
    const curBusy = Boolean(serverAutoInFlight || isServerUpgradeBusy(curAuto))
    const ctxStaleIdle = curBusy && ctx.autoState.phase === 'idle'
    const ctxOlder = (ctx.autoState.updatedAt ?? 0) < (curAuto.updatedAt ?? 0) && !isServerUpgradeBusy(ctx.autoState)
    if (ctxStaleIdle || ctxOlder) {
      nextAutoState = curAuto
    } else if (
      ctx.autoState.phase === 'done'
      && latestVersion
      && ctx.autoState.toVersion
      && isNewerVersion(latestVersion, ctx.autoState.toVersion)
    ) {
      nextAutoState = makeIdleServerAutoState()
      void bridge?.resetServerAutoState?.().catch(() => undefined)
    } else {
      nextAutoState = ctx.autoState
    }
  } else {
    nextAutoState = serverSummary.autoState
    if (
      nextAutoState.phase === 'done'
      && latestVersion
      && nextAutoState.toVersion
      && isNewerVersion(latestVersion, nextAutoState.toVersion)
    ) {
      nextAutoState = makeIdleServerAutoState()
    }
  }

  const next: RemoteServerUpdateSummary = {
    mode,
    connected,
    serverUrl: nextServerUrl,
    currentVersion: liveVer ?? (shouldResetAuto ? null : serverSummary.currentVersion),
    latestVersion,
    canAutoSsh: mode === 'remote' && connected ? canAutoSsh : false,
    autoSshLabel: mode === 'remote' && connected ? autoSshLabel : null,
    autoSshReason: mode === 'remote' && connected ? autoSshReason : null,
    autoState: nextAutoState,
  }
  setServerSummary(next)
  return next
}

function initOnce() {
  if (initialized || typeof window === 'undefined') return
  initialized = true

  subscribeAppVersion(() => {
    const nextVer = getAppVersion()
    if (nextVer !== state.currentVersion && !window.aaUpdater) {
      const prefs = readLocalReminderPrefs()
      const stillNewer = isNewerVersion(state.latestVersion, nextVer)
      const preserveBusy =
        androidDownloadInFlight
        || state.phase === 'downloading'
        || state.phase === 'verifying'
        || state.phase === 'downloaded'
        || state.phase === 'installing'
      setState({
        ...state,
        currentVersion: nextVer,
        phase: preserveBusy ? state.phase : (state.latestVersion ? (stillNewer ? 'available' : 'up-to-date') : state.phase),
        reminder: evaluateReminderCadence(prefs, state.latestVersion, nextVer),
      })
    }
  })

  if (window.aaUpdater) {
    // Confirm clean UI mount so any freshly applied Web UI hot-update cancels its rollback watchdog.
    void window.aaUpdater.confirmWebBundle?.().catch(() => undefined)
    void window.aaUpdater.getState().then((res) => {
      if (res.ok && res.value) setState(res.value)
    }).catch(() => undefined)
    window.aaUpdater.onState((next) => {
      if (next) setState(next)
    })
    void window.aaUpdater.getServerAutoState?.().then((res) => {
      if (res.ok && res.value) setServerAutoState(res.value)
    }).catch(() => undefined)
    window.aaUpdater.onServerAutoState?.((next) => {
      if (!next) return
      setServerAutoState(next)
      if (next.phase === 'done') {
        void refreshServerUpdateInfo()
      }
    })
    window.aaUpdater.onServerProgress?.((ev) => {
      if (!ev || ev.phase === 'log') return
      // Keep progress responsive even on older native shells without onServerAutoState
      if (!window.aaUpdater?.onServerAutoState) {
        setServerAutoState({
          ...serverSummary.autoState,
          progress: ev,
          updatedAt: Date.now(),
        })
      }
    })
    onHubChange(() => {
      void refreshServerUpdateInfo()
    })
    void refreshServerUpdateInfo()
    return
  }

  const androidUpdater = getAndroidUpdaterPlugin()
  if (androidUpdater) {
    // Restore any verified APK staged before Android restarted our process on install-permission toggle.
    void androidUpdater.getCapabilities().then((caps) => {
      if (!caps?.hasStagedApk) return
      const curVer = getAppVersion()
      if (caps.stagedVersion && !isNewerVersion(caps.stagedVersion, curVer)) return
      if (state.phase === 'downloading' || state.phase === 'verifying' || state.phase === 'installing') return
      setState({
        ...state,
        phase: 'downloaded',
        mode: 'in-app',
        canInstallInApp: true,
        installKind: 'apk',
        inAppUnavailableReason: null,
        latestVersion: caps.stagedVersion || state.latestVersion,
        needsInstallPermission: !caps.canRequestPackageInstalls,
      })
    }).catch(() => undefined)
  }
  if (androidUpdater?.addListener) {
    void Promise.resolve(androidUpdater.addListener('downloadProgress', (ev) => {
      if (!ev || !androidDownloadInFlight) return
      setState({
        ...state,
        phase: ev.phase === 'verifying' ? 'verifying' : 'downloading',
        progress: {
          percent: Number(ev.percent) || 0,
          receivedBytes: Number(ev.receivedBytes) || 0,
          totalBytes: Number(ev.totalBytes) || state.downloadSize || 0,
          bytesPerSecond: Number(ev.bytesPerSecond) || 0,
          source: typeof ev.source === 'string' ? ev.source : '',
        },
      })
    })).catch(() => undefined)
  }

  // Mobile (Capacitor) & Web/PWA periodic silent update check
  const initTimer = window.setTimeout(() => {
    void checkForUpdates({ silent: true })
  }, MOBILE_INITIAL_DELAY_MS)
  const intervalTimer = window.setInterval(() => {
    void checkForUpdates({ silent: true })
  }, MOBILE_CHECK_INTERVAL_MS)
  onNativeAppState((active) => {
    if (!active) return
    // If Android user just returned from "Allow unknown sources" settings with a verified APK staged,
    // refresh permission state and immediately hand off to the installer.
    if (state.needsInstallPermission && androidUpdater) {
      void androidUpdater.getCapabilities().then((caps) => {
        if (caps?.canRequestPackageInstalls && caps?.hasStagedApk) {
          setState({ ...state, needsInstallPermission: false })
          void installAndRestartUpdate()
        }
      }).catch(() => undefined)
    }
    if (Date.now() - lastMobileCheckAt >= RESUME_MIN_GAP_MS) {
      void checkForUpdates({ silent: true })
    }
  })
  void initTimer
  void intervalTimer
}

async function fetchJson(url: string, timeoutMs = 12_000): Promise<unknown> {
  const ctl = new AbortController()
  const t = window.setTimeout(() => ctl.abort(), timeoutMs)
  try {
    const res = await fetch(url, { method: 'GET', headers: { accept: 'application/json' }, signal: ctl.signal })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return await res.json()
  } finally {
    window.clearTimeout(t)
  }
}

async function checkMobileOrWeb(silent: boolean): Promise<UpdaterState> {
  if (mobileCheckInFlight) return mobileCheckInFlight
  if (
    androidDownloadInFlight
    || state.phase === 'downloading'
    || state.phase === 'verifying'
    || state.phase === 'downloaded'
    || state.phase === 'installing'
  ) {
    return state
  }
  const prevPhase = state.phase
  if (!silent) {
    setState({ ...state, phase: 'checking', error: null })
  }
  const platformKey = resolveWebPlatformKey()
  const currentVersion = getAppVersion()

  mobileCheckInFlight = (async () => {
    try {
      let release = null
      let lastErr: unknown = null

      // 1. Prefer the connected Hub's server-side cached manifest proxy (zero CORS, direct-GitHub first, no API rate limit).
      if (getHub()?.url) {
        try {
          const path = silent ? '/api/v1/update/manifest' : '/api/v1/update/manifest?refresh=1'
          const raw = await hubClient.get<unknown>(path, { retries: 0 })
          const parsed = normalizeClientRelease(raw, platformKey)
          if (parsed) release = parsed
        } catch (e) {
          lastErr = e
        }
      }

      // 2. Fallback to direct GitHub TLS endpoints FIRST, then CORS-friendly mirrors when Hub is unavailable.
      if (!release) {
        const candidates = [
          DEFAULT_MANIFEST_URL,
          DEFAULT_GH_API_URL,
          'https://gh-proxy.com/' + DEFAULT_MANIFEST_URL,
          ...DEFAULT_MIRROR_FALLBACKS.map((m) => `${m}${DEFAULT_MANIFEST_URL}`).filter((u) => !u.startsWith('https://gh-proxy.com/')),
        ]
        for (const url of candidates) {
          try {
            const raw = await fetchJson(url, 12_000)
            const parsed = normalizeClientRelease(raw, platformKey)
            if (parsed) {
              release = parsed
              break
            }
          } catch (e) {
            lastErr = e
          }
        }
      }
      if (!release) throw lastErr ?? new Error('Unable to load update manifest')

      // Do not clobber an active/staged download that started while this check was in flight.
      if (
        androidDownloadInFlight
        || state.phase === 'downloading'
        || state.phase === 'verifying'
        || state.phase === 'downloaded'
        || state.phase === 'installing'
      ) {
        return state
      }

      lastMobileCheckAt = Date.now()
      const prefs = readLocalReminderPrefs()
      const newer = isNewerVersion(release.version, currentVersion)
      const androidUpdater = getAndroidUpdaterPlugin()
      const androidCanInApp = Boolean(
        androidUpdater &&
        platformKey === 'android' &&
        release.downloadUrl &&
        release.downloadSha256 &&
        /^[0-9a-f]{64}$/i.test(release.downloadSha256),
      )

      const next: UpdaterState = {
        ...state,
        currentVersion,
        platformKey,
        mode: androidCanInApp ? 'in-app' : 'remind',
        canInstallInApp: androidCanInApp,
        installKind: androidCanInApp ? 'apk' : null,
        inAppUnavailableReason: androidCanInApp
          ? null
          : nativePlatform() === 'ios'
            ? 'ios'
            : nativePlatform() === 'android'
              ? (androidUpdater ? 'missing_checksum' : 'android')
              : 'web',
        phase: newer ? 'available' : 'up-to-date',
        latestVersion: release.version,
        tag: release.tag,
        publishedAt: release.publishedAt,
        releaseNotes: release.releaseNotes,
        releaseUrl: release.releaseUrl,
        downloadUrl: release.downloadUrl,
        downloadFilename: release.downloadFilename,
        downloadSize: release.downloadSize,
        downloadSha256: release.downloadSha256,
        checkedAt: lastMobileCheckAt,
        error: null,
        reminder: evaluateReminderCadence(prefs, release.version, currentVersion, lastMobileCheckAt),
      }
      setState(next)
      return next
    } catch (e) {
      const next: UpdaterState = {
        ...state,
        phase: silent && (prevPhase === 'idle' || prevPhase === 'up-to-date') ? prevPhase : 'error',
        error: silent && (prevPhase === 'idle' || prevPhase === 'up-to-date')
          ? null
          : { code: 'E_UPDATE_CHECK_FAILED', message: e instanceof Error ? e.message : 'Check failed' },
      }
      setState(next)
      return next
    } finally {
      mobileCheckInFlight = null
    }
  })()
  return mobileCheckInFlight
}

export async function checkForUpdates(opts?: { silent?: boolean }): Promise<UpdaterState> {
  if (typeof window !== 'undefined' && window.aaUpdater) {
    const res = await window.aaUpdater.check({ silent: opts?.silent })
    void refreshServerUpdateInfo()
    if (res.ok && res.value) {
      setState(res.value)
      return res.value
    }
    return state
  }
  return checkMobileOrWeb(Boolean(opts?.silent))
}

export async function downloadAppUpdate(): Promise<UpdaterState> {
  if (typeof window !== 'undefined' && window.aaUpdater) {
    const res = await window.aaUpdater.download()
    if (res.ok && res.value) {
      setState(res.value)
      return res.value
    }
    return state
  }

  const androidUpdater = getAndroidUpdaterPlugin()
  if (androidUpdater && state.canInstallInApp && state.downloadUrl && state.downloadSha256) {
    if (androidDownloadInFlight) return state
    androidDownloadInFlight = true
    const seq = ++androidDownloadSeq
    setState({
      ...state,
      phase: 'downloading',
      error: null,
      needsInstallPermission: false,
      progress: {
        percent: 0,
        receivedBytes: 0,
        totalBytes: state.downloadSize || 0,
        bytesPerSecond: 0,
        source: '',
      },
    })
    try {
      const res = await androidUpdater.downloadAndInstall({
        url: state.downloadUrl,
        sha256: state.downloadSha256,
        version: state.latestVersion || undefined,
        filename: state.downloadFilename || 'AnywhereAI-android.apk',
      })
      if (seq !== androidDownloadSeq) return state
      if (res?.canceled) {
        const next: UpdaterState = { ...state, phase: 'available', progress: null, error: null }
        setState(next)
        return next
      }
      const next: UpdaterState = {
        ...state,
        phase: 'downloaded',
        progress: null,
        error: null,
        needsInstallPermission: Boolean(res?.needsInstallPermission),
      }
      setState(next)
      return next
    } catch (err: unknown) {
      if (seq !== androidDownloadSeq) return state
      const e = err as { code?: string; message?: string }
      const code = typeof e?.code === 'string' && /^E_/.test(e.code) ? e.code : 'E_UPDATE_DOWNLOAD_FAILED'
      const next: UpdaterState = {
        ...state,
        phase: 'error',
        progress: null,
        error: { code, message: String(e?.message || 'APK download failed') },
      }
      setState(next)
      return next
    } finally {
      if (seq === androidDownloadSeq) {
        androidDownloadInFlight = false
      }
    }
  }
  return state
}

export async function cancelAppUpdateDownload(): Promise<UpdaterState> {
  if (typeof window !== 'undefined' && window.aaUpdater) {
    const res = await window.aaUpdater.cancelDownload()
    if (res.ok && res.value) {
      setState(res.value)
      return res.value
    }
    return state
  }
  const androidUpdater = getAndroidUpdaterPlugin()
  if (androidUpdater) {
    androidDownloadInFlight = false
    androidDownloadSeq++
    await androidUpdater.cancelDownload().catch(() => undefined)
    const next: UpdaterState = { ...state, phase: 'available', progress: null, error: null }
    setState(next)
    return next
  }
  return state
}

export async function installAndRestartUpdate(): Promise<void> {
  waitForIdle = false
  emit()
  if (typeof window !== 'undefined' && window.aaUpdater) {
    const res = await window.aaUpdater.installAndRestart()
    if (res.ok && res.value) setState(res.value)
    else if (!res.ok) {
      setState({
        ...state,
        phase: 'error',
        error: { code: res.error.code, message: res.error.message, detail: res.error.detail },
      })
    }
    return
  }
  const androidUpdater = getAndroidUpdaterPlugin()
  if (androidUpdater) {
    try {
      const res = await androidUpdater.installDownloaded()
      setState({
        ...state,
        needsInstallPermission: Boolean(res?.needsInstallPermission),
      })
    } catch (err: unknown) {
      const e = err as { code?: string; message?: string }
      setState({
        ...state,
        phase: 'error',
        error: {
          code: typeof e?.code === 'string' && /^E_/.test(e.code) ? e.code : 'E_UPDATE_DOWNLOAD_FAILED',
          message: String(e?.message || 'Failed to launch installer'),
        },
      })
    }
  }
}

export async function openAndroidInstallPermission(): Promise<void> {
  const androidUpdater = getAndroidUpdaterPlugin()
  if (!androidUpdater) return
  await androidUpdater.openInstallPermissionSettings().catch(() => undefined)
}

export async function setUpdateMirrorPrefix(
  mirrorPrefix: string,
): Promise<{ ok: boolean; state: UpdaterState; error?: UpdateError }> {
  if (typeof window !== 'undefined' && window.aaUpdater?.setMirrorPrefix) {
    const res = await window.aaUpdater.setMirrorPrefix(mirrorPrefix)
    if (res.ok && res.value) {
      setState(res.value)
      return { ok: true, state: res.value }
    }
    if (!res.ok) {
      return { ok: false, state, error: res.error }
    }
  }
  return { ok: false, state, error: { code: 'E_UPDATE_UNAVAILABLE', message: 'Updater bridge unavailable' } }
}

export async function applyWebHotUpdate(opts?: { deferReload?: boolean }): Promise<{ ok: boolean; state: UpdaterState; error?: UpdateError }> {
  if (typeof window !== 'undefined' && window.aaUpdater?.applyWebHotUpdate) {
    const res = await window.aaUpdater.applyWebHotUpdate(opts?.deferReload ? { deferReload: true } : undefined)
    if (res.ok && res.value) {
      setState(res.value)
      return { ok: true, state: res.value }
    }
    if (!res.ok) {
      if (state.webHotUpdate) {
        setState({
          ...state,
          webHotUpdate: { ...state.webHotUpdate, phase: 'error', progress: null, error: res.error },
        })
      }
      return { ok: false, state, error: res.error }
    }
  }
  return { ok: false, state }
}

export async function reloadStagedWebBundle(): Promise<void> {
  pendingHotReloadAfterServer = false
  emit()
  if (typeof window === 'undefined' || !window.aaUpdater) return
  if (window.aaUpdater.reloadWebBundle && (state.webHotUpdate?.phase === 'staged' || state.webHotUpdate?.pendingReload)) {
    const res = await window.aaUpdater.reloadWebBundle().catch(() => null)
    if (res && res.ok && res.value) setState(res.value)
    return
  }
  await applyWebHotUpdate()
}

export async function runAutoServerUpgrade(opts?: { force?: boolean; mirrorPrefix?: string }): Promise<ServerAutoUpgradeOutcome> {
  if (serverAutoInFlight) return serverAutoInFlight
  if (typeof window === 'undefined' || !window.aaUpdater) {
    return { ok: true, skipped: true, reason: 'not_electron' }
  }
  const bridge = window.aaUpdater
  const runSeq = ++serverAutoRunSeq

  serverAutoInFlight = (async (): Promise<ServerAutoUpgradeOutcome> => {
    try {
      // Path 1: Modern Electron main process with durable `autoUpgradeServer`
      if (bridge.autoUpgradeServer) {
        const res = await bridge.autoUpgradeServer({
          ...(opts?.force === true ? { force: true } : {}),
          ...(opts?.mirrorPrefix ? { mirrorPrefix: opts.mirrorPrefix } : {}),
        })
        if (runSeq !== serverAutoRunSeq) {
          return { ok: false, canceled: true, code: 'E_SERVER_UPGRADE_CANCELED', state: serverSummary.autoState }
        }
        if (res.ok) {
          if (res.value.state) setServerAutoState(res.value.state)
          if (res.value.ok && !res.value.skipped) {
            void refreshServerUpdateInfo()
            window.setTimeout(() => { void refreshServerUpdateInfo() }, 2_500)
          }
          return res.value
        }
        const errState: ServerAutoUpgradeState = {
          ...serverSummary.autoState,
          phase: isNeedsAuthServerErrorCode(res.error.code) ? 'needs_auth' : 'error',
          progress: null,
          error: res.error,
          updatedAt: Date.now(),
        }
        setServerAutoState(errState)
        return { ok: false, code: res.error.code, state: errState }
      }

      // Path 2: Backwards-compatible fallback for older native Electron builds (v0.1.2-v0.1.4)
      const ctxRes = await bridge.getServerContext().catch(() => null)
      if (runSeq !== serverAutoRunSeq) {
        return { ok: false, canceled: true, code: 'E_SERVER_UPGRADE_CANCELED' }
      }
      if (!ctxRes || !ctxRes.ok) {
        const next: ServerAutoUpgradeState = {
          ...makeIdleServerAutoState(),
          phase: 'error',
          error: { code: 'E_SERVER_CONTEXT_FAILED', message: 'Failed to inspect server context' },
          updatedAt: Date.now(),
        }
        setServerAutoState(next)
        return { ok: false, code: 'E_SERVER_CONTEXT_FAILED', state: next }
      }
      const ctx = ctxRes.value
      if (ctx.mode !== 'remote' || !ctx.connected) {
        return { ok: true, skipped: true, reason: ctx.mode === 'local' ? 'local_mode' : 'disconnected' }
      }
      const cand = resolveClientAutoSshCandidate(ctx)
      if (!cand.ready || !cand.input) {
        const code = cand.reason === 'password_required' ? 'E_SSH_AUTH' : 'E_SSH_CONFIG_REQUIRED'
        const next: ServerAutoUpgradeState = {
          ...makeIdleServerAutoState(),
          phase: 'needs_auth',
          target: cand.label,
          error: { code, message: code },
          updatedAt: Date.now(),
        }
        setServerAutoState(next)
        return { ok: false, needsAuth: true, code, state: next }
      }

      const mirror = (opts?.mirrorPrefix || state.mirrorPrefix || '').trim()
      setServerAutoState({
        ...makeIdleServerAutoState(),
        phase: 'inspecting',
        target: cand.label,
        toVersion: ctx.latestVersion || state.latestVersion || null,
        progress: { phase: 'preflight', percent: 5, message: 'Inspecting remote server over SSH...' },
        updatedAt: Date.now(),
      })

      const inspRes = await bridge.inspectServer({ ...cand.input, ...(mirror ? { mirror } : {}) })
      if (runSeq !== serverAutoRunSeq) {
        setServerAutoState(makeIdleServerAutoState())
        return { ok: false, canceled: true, code: 'E_SERVER_UPGRADE_CANCELED' }
      }
      if (!inspRes.ok) {
        const code = inspRes.error.code || 'E_SSH_UNREACHABLE'
        const needsAuth = isNeedsAuthServerErrorCode(code)
        const next: ServerAutoUpgradeState = {
          ...makeIdleServerAutoState(),
          phase: needsAuth ? 'needs_auth' : 'error',
          target: cand.label,
          error: inspRes.error,
          updatedAt: Date.now(),
        }
        setServerAutoState(next)
        return { ok: false, needsAuth, code, state: next }
      }

      const insp = inspRes.value
      if (!insp.installed) {
        const next: ServerAutoUpgradeState = {
          ...makeIdleServerAutoState(),
          phase: 'error',
          target: insp.target || cand.label,
          error: { code: 'E_SERVER_NOT_INSTALLED', message: 'No AnywhereAI server found on remote host' },
          updatedAt: Date.now(),
        }
        setServerAutoState(next)
        return { ok: false, code: 'E_SERVER_NOT_INSTALLED', state: next }
      }
      if (!insp.latestVersion) {
        const next: ServerAutoUpgradeState = {
          ...makeIdleServerAutoState(),
          phase: 'error',
          fromVersion: insp.currentVersion,
          target: insp.target || cand.label,
          error: { code: 'E_UPDATE_CHECK_FAILED', message: 'Could not resolve latest server release manifest' },
          updatedAt: Date.now(),
        }
        setServerAutoState(next)
        return { ok: false, code: 'E_UPDATE_CHECK_FAILED', state: next }
      }
      if (insp.alreadyUpToDate || !insp.updateAvailable) {
        const ver = insp.currentVersion || insp.latestVersion
        const next: ServerAutoUpgradeState = {
          ...makeIdleServerAutoState(),
          phase: 'done',
          fromVersion: ver,
          toVersion: ver,
          target: insp.target || cand.label,
          alreadyUpToDate: true,
          progress: { phase: 'done', percent: 100, message: '' },
          result: { ok: true, fromVersion: ver || undefined, toVersion: ver || undefined },
          updatedAt: Date.now(),
        }
        setServerAutoState(next)
        void refreshServerUpdateInfo()
        return { ok: true, alreadyUpToDate: true, fromVersion: ver, toVersion: ver, state: next }
      }
      if (!insp.bundleAsset?.url || !insp.bundleAsset?.sha256) {
        const next: ServerAutoUpgradeState = {
          ...makeIdleServerAutoState(),
          phase: 'error',
          fromVersion: insp.currentVersion,
          toVersion: insp.latestVersion,
          target: insp.target || cand.label,
          error: { code: 'E_SERVER_ASSET_MISSING', message: `Server bundle missing for ${insp.serverArch}` },
          updatedAt: Date.now(),
        }
        setServerAutoState(next)
        return { ok: false, code: 'E_SERVER_ASSET_MISSING', state: next }
      }
      if (insp.activeSessionsCount > 0 && opts?.force !== true) {
        const next: ServerAutoUpgradeState = {
          ...makeIdleServerAutoState(),
          phase: 'needs_force',
          fromVersion: insp.currentVersion,
          toVersion: insp.latestVersion,
          target: insp.target || cand.label,
          activeSessionsCount: insp.activeSessionsCount,
          error: { code: 'E_SERVER_ACTIVE_SESSIONS', message: 'Active sessions running on server' },
          updatedAt: Date.now(),
        }
        setServerAutoState(next)
        return { ok: false, needsForce: true, activeSessionsCount: insp.activeSessionsCount, code: 'E_SERVER_ACTIVE_SESSIONS', state: next }
      }

      setServerAutoState({
        ...makeIdleServerAutoState(),
        phase: 'upgrading',
        fromVersion: insp.currentVersion,
        toVersion: insp.latestVersion,
        target: insp.target || cand.label,
        progress: { phase: 'preflight', percent: 10, message: '' },
        updatedAt: Date.now(),
      })

      const upgRes = await bridge.upgradeServer({
        ...cand.input,
        confirmed: true,
        serverArch: insp.serverArch,
        targetVersion: insp.latestVersion,
        bundleUrl: insp.bundleAsset.url,
        bundleSha256: insp.bundleAsset.sha256,
        ...(mirror ? { mirror } : {}),
        force: opts?.force === true,
      })
      if (runSeq !== serverAutoRunSeq) {
        setServerAutoState(makeIdleServerAutoState())
        return { ok: false, canceled: true, code: 'E_SERVER_UPGRADE_CANCELED' }
      }

      if (upgRes.ok && upgRes.value.ok) {
        const toVer = upgRes.value.toVersion || insp.latestVersion
        const fromVer = upgRes.value.fromVersion || insp.currentVersion
        const next: ServerAutoUpgradeState = {
          ...makeIdleServerAutoState(),
          phase: 'done',
          fromVersion: fromVer,
          toVersion: toVer,
          target: insp.target || cand.label,
          progress: { phase: 'done', percent: 100, message: '' },
          result: upgRes.value,
          updatedAt: Date.now(),
        }
        setServerAutoState(next)
        void refreshServerUpdateInfo()
        window.setTimeout(() => { void refreshServerUpdateInfo() }, 2_500)
        return { ok: true, fromVersion: fromVer, toVersion: toVer, result: upgRes.value, state: next }
      }

      const failCode = upgRes.ok ? (upgRes.value.code || 'E_SERVER_UPGRADE_FAILED') : upgRes.error.code
      if (failCode === 'E_SERVER_UPGRADE_CANCELED' || (upgRes.ok && (upgRes.value as { canceled?: boolean }).canceled)) {
        setServerAutoState(makeIdleServerAutoState())
        return { ok: false, canceled: true, code: 'E_SERVER_UPGRADE_CANCELED' }
      }
      const needsAuth = isNeedsAuthServerErrorCode(failCode)
      const needsForce = failCode === 'E_SERVER_ACTIVE_SESSIONS'
      const next: ServerAutoUpgradeState = {
        ...makeIdleServerAutoState(),
        phase: needsForce ? 'needs_force' : needsAuth ? 'needs_auth' : 'error',
        fromVersion: insp.currentVersion,
        toVersion: insp.latestVersion,
        target: insp.target || cand.label,
        result: upgRes.ok ? upgRes.value : null,
        error: upgRes.ok
          ? { code: failCode, message: upgRes.value.message || failCode, detail: upgRes.value.detail }
          : upgRes.error,
        updatedAt: Date.now(),
      }
      setServerAutoState(next)
      return { ok: false, code: failCode, needsAuth, needsForce, result: next.result, state: next }
    } catch (err) {
      if (runSeq !== serverAutoRunSeq) {
        setServerAutoState(makeIdleServerAutoState())
        return { ok: false, canceled: true, code: 'E_SERVER_UPGRADE_CANCELED' }
      }
      const message = err instanceof Error ? err.message : String(err || 'Server upgrade failed')
      const next: ServerAutoUpgradeState = {
        ...makeIdleServerAutoState(),
        phase: 'error',
        error: { code: 'E_SERVER_UPGRADE_FAILED', message },
        updatedAt: Date.now(),
      }
      setServerAutoState(next)
      return { ok: false, code: 'E_SERVER_UPGRADE_FAILED', state: next }
    }
  })().finally(() => {
    serverAutoInFlight = null
  })

  return serverAutoInFlight
}

export async function applyWebHotUpdateWithServer(opts?: { includeServer?: boolean }): Promise<void> {
  const wantServer = opts?.includeServer ?? includeServerUpgrade
  const latestServerVer = serverSummary.latestVersion || state.serverManifest?.version || state.latestVersion
  const needServer = Boolean(
    typeof window !== 'undefined'
    && window.aaUpdater
    && wantServer
    && shouldOfferLinkedServerUpgrade(serverSummary, latestServerVer),
  )

  if (!needServer) {
    pendingHotReloadAfterServer = false
    emit()
    await applyWebHotUpdate()
    return
  }

  const bridge = window.aaUpdater!
  if (bridge.reloadWebBundle && bridge.autoUpgradeServer) {
    pendingHotReloadAfterServer = true
    emit()
    const [webRes, serverRes] = await Promise.all([
      applyWebHotUpdate({ deferReload: true }),
      runAutoServerUpgrade(),
    ])
    const webReadyToReload = Boolean(
      webRes.ok && (state.webHotUpdate?.phase === 'staged' || state.webHotUpdate?.pendingReload),
    )
    if (serverRes.ok && webReadyToReload) {
      await reloadStagedWebBundle()
    } else if (!webReadyToReload) {
      pendingHotReloadAfterServer = false
      emit()
    }
    return
  }

  // Older native Electron fallback: arm pendingHotReloadAfterServer so retry/force/modal can finish hot-update cleanly.
  pendingHotReloadAfterServer = true
  emit()
  const serverRes = await runAutoServerUpgrade()
  if (serverRes.ok) {
    pendingHotReloadAfterServer = false
    emit()
    await applyWebHotUpdate()
  } else if (serverRes.canceled) {
    pendingHotReloadAfterServer = false
    emit()
  }
}

export async function downloadAppUpdateWithServer(opts?: { includeServer?: boolean }): Promise<UpdaterState> {
  const wantServer = opts?.includeServer ?? includeServerUpgrade
  const latestServerVer = serverSummary.latestVersion || state.serverManifest?.version || state.latestVersion
  const autoPhase = serverSummary.autoState.phase
  const serverPausedOnAction = autoPhase === 'needs_auth' || autoPhase === 'needs_force' || autoPhase === 'error'
  const needServer = Boolean(
    typeof window !== 'undefined'
    && window.aaUpdater
    && wantServer
    && shouldOfferLinkedServerUpgrade(serverSummary, latestServerVer)
    && !isServerUpgradeBusy(serverSummary.autoState)
    && !serverPausedOnAction,
  )

  const downloadPromise = downloadAppUpdate()
  if (needServer) {
    void runAutoServerUpgrade().catch(() => undefined)
  }
  return downloadPromise
}

export async function retryOrForceAutoServerUpgrade(opts?: { force?: boolean }): Promise<ServerAutoUpgradeOutcome> {
  const res = await runAutoServerUpgrade(opts)
  if (res.ok && pendingHotReloadAfterServer) {
    await reloadStagedWebBundle()
  }
  return res
}

export async function onManualServerUpgradeCompleted(toVersion?: string | null): Promise<void> {
  // On legacy Electron shells without main-process autoState, clear any prior needs_auth/error immediately
  // so the top-bar badge doesn't get permanently stuck.
  if (typeof window !== 'undefined' && window.aaUpdater && !window.aaUpdater.onServerAutoState) {
    const ver = (toVersion && parseSemver(toVersion)) ? toVersion : (serverSummary.latestVersion || state.latestVersion || null)
    setServerAutoState({
      ...makeIdleServerAutoState(),
      phase: 'done',
      fromVersion: serverSummary.currentVersion,
      toVersion: ver,
      progress: { phase: 'done', percent: 100, message: '' },
      result: { ok: true, fromVersion: serverSummary.currentVersion || undefined, toVersion: ver || undefined },
      updatedAt: Date.now(),
    })
  }
  // Do NOT reload the window immediately while ServerUpgradeModal is still open showing success & backup path!
  // Instead, ServerUpgradeModal offers an explicit Reload button and completes pending reload on close.
  await refreshServerUpdateInfo()
}

export async function completePendingHotReloadIfArmed(): Promise<void> {
  if (!pendingHotReloadAfterServer) return
  await reloadStagedWebBundle()
}

export async function dismissServerAutoError(opts?: { uncheckServer?: boolean }): Promise<void> {
  if (opts?.uncheckServer) {
    includeServerUpgrade = false
  }
  pendingHotReloadAfterServer = false
  if (typeof window !== 'undefined' && window.aaUpdater?.resetServerAutoState) {
    const res = await window.aaUpdater.resetServerAutoState().catch(() => null)
    if (res && res.ok && res.value) {
      setServerAutoState(res.value)
      return
    }
  }
  setServerAutoState(makeIdleServerAutoState())
}

export async function cancelAutoServerUpgrade(): Promise<void> {
  serverAutoRunSeq += 1
  pendingHotReloadAfterServer = false
  if (typeof window !== 'undefined' && window.aaUpdater) {
    await window.aaUpdater.cancelServerUpgrade().catch(() => undefined)
    if (!window.aaUpdater.onServerAutoState) {
      setServerAutoState(makeIdleServerAutoState())
      return
    }
  }
  emit()
}

export function setIncludeServerUpgrade(enabled: boolean): void {
  includeServerUpgrade = enabled
  emit()
}

export async function cancelWebHotUpdate(): Promise<UpdaterState> {
  if (typeof window !== 'undefined' && window.aaUpdater?.cancelWebHotUpdate) {
    const res = await window.aaUpdater.cancelWebHotUpdate()
    if (res.ok && res.value) {
      setState(res.value)
      return res.value
    }
  }
  return state
}

export async function rollbackWebHotUpdate(): Promise<{ ok: boolean; state: UpdaterState; error?: UpdateError }> {
  if (typeof window !== 'undefined' && window.aaUpdater?.rollbackWebHotUpdate) {
    const res = await window.aaUpdater.rollbackWebHotUpdate()
    if (res.ok && res.value) {
      setState(res.value)
      return { ok: true, state: res.value }
    }
    if (!res.ok) {
      return { ok: false, state, error: res.error }
    }
  }
  return { ok: false, state }
}

export function setInstallWhenIdle(enabled: boolean): void {
  waitForIdle = enabled
  emit()
}

export async function dismissUpdateReminder(action: 'later' | 'skip' = 'later'): Promise<void> {
  bannerDismissedThisSession = true
  if (typeof window !== 'undefined' && window.aaUpdater) {
    const res = await window.aaUpdater.dismissReminder({ action })
    if (res.ok && res.value) setState(res.value)
    return
  }
  const prev = readLocalReminderPrefs()
  const nextPrefs = nextSnoozePrefs(prev, action, state.latestVersion)
  writeLocalReminderPrefs(nextPrefs)
  setState({
    ...state,
    reminder: evaluateReminderCadence(nextPrefs, state.latestVersion, state.currentVersion),
  })
}

export function dismissBannerForSession(): void {
  bannerDismissedThisSession = true
  emit()
}

export function openUpdateDownload(preferReleasePage = false): void {
  if (typeof window !== 'undefined' && window.aaUpdater) {
    void window.aaUpdater.openDownload({ preferReleasePage })
    return
  }
  const raw = (preferReleasePage ? state.releaseUrl : state.downloadUrl) || state.releaseUrl || DEFAULT_RELEASES_PAGE_URL
  const target = isSafeHttpsUrl(raw) ? raw.trim() : DEFAULT_RELEASES_PAGE_URL
  openExternal(target)
}

export async function clearJustUpdatedNotice(): Promise<void> {
  if (typeof window !== 'undefined' && window.aaUpdater) {
    const res = await window.aaUpdater.clearJustUpdated()
    if (res.ok && res.value) setState(res.value)
    return
  }
  if (state.justUpdated) {
    setState({ ...state, justUpdated: null })
  }
}

/** Query live count of running hub sessions (best-effort; falls back to 0 when offline). */
export async function fetchRunningSessionsCount(live: boolean): Promise<number> {
  if (!live) return 0
  try {
    const res = await hubClient.get<{ sessions?: Array<{ id?: string; state?: string }> }>(
      '/api/v1/sessions?state=running&limit=50',
      { retries: 0 },
    )
    return Array.isArray(res?.sessions) ? res.sessions.length : 0
  } catch {
    return 0
  }
}

export interface AppUpdateSnapshot {
  state: UpdaterState
  serverSummary: RemoteServerUpdateSummary
  includeServerUpgrade: boolean
  pendingHotReloadAfterServer: boolean
  waitForIdle: boolean
  bannerDismissedThisSession: boolean
  isElectron: boolean
}

let cachedSnap: AppUpdateSnapshot = {
  state,
  serverSummary,
  includeServerUpgrade,
  pendingHotReloadAfterServer,
  waitForIdle,
  bannerDismissedThisSession,
  isElectron: false,
}

function getSnapshot(): AppUpdateSnapshot {
  const isElectron = typeof window !== 'undefined' && (Boolean(window.aaUpdater) || kind() === 'electron')
  if (
    cachedSnap.state === state
    && cachedSnap.serverSummary === serverSummary
    && cachedSnap.includeServerUpgrade === includeServerUpgrade
    && cachedSnap.pendingHotReloadAfterServer === pendingHotReloadAfterServer
    && cachedSnap.waitForIdle === waitForIdle
    && cachedSnap.bannerDismissedThisSession === bannerDismissedThisSession
    && cachedSnap.isElectron === isElectron
  ) {
    return cachedSnap
  }
  cachedSnap = {
    state,
    serverSummary,
    includeServerUpgrade,
    pendingHotReloadAfterServer,
    waitForIdle,
    bannerDismissedThisSession,
    isElectron,
  }
  return cachedSnap
}

function subscribe(cb: () => void): () => void {
  initOnce()
  listeners.add(cb)
  return () => { listeners.delete(cb) }
}

export function useAppUpdate(): AppUpdateSnapshot {
  const snap = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  useEffect(() => {
    initOnce()
  }, [])
  return snap
}
