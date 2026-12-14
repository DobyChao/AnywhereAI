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
  compareSemver,
  deriveCombinedUpdateStatus,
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
  type JustUpdatedNotice,
  type ReminderPrefs,
  type RemoteServerUpdateSummary,
  type ServerAutoUpgradeOutcome,
  type ServerAutoUpgradeState,
  type ServerSelfUpgradeInfo,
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
const PENDING_SERVER_SYNC_KEY = 'aa.update.pendingServerSync.v1'
const PENDING_SERVER_SYNC_TTL_MS = 5 * 60 * 1000 // 5 minutes
const MOBILE_INITIAL_DELAY_MS = 8_000
const MOBILE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000 // 6h
const RESUME_MIN_GAP_MS = 30 * 60 * 1000 // 30m

function writePendingServerSync(notice: JustUpdatedNotice): void {
  if (typeof window === 'undefined') return
  try {
    window.sessionStorage.setItem(PENDING_SERVER_SYNC_KEY, JSON.stringify({ ...notice, savedAt: Date.now() }))
  } catch { /* ignore storage errors */ }
}

function consumePendingServerSync(): JustUpdatedNotice | null {
  if (typeof window === 'undefined') return null
  try {
    const raw = window.sessionStorage.getItem(PENDING_SERVER_SYNC_KEY)
    if (!raw) return null
    window.sessionStorage.removeItem(PENDING_SERVER_SYNC_KEY)
    const parsed = JSON.parse(raw) as (JustUpdatedNotice & { savedAt?: number }) | null
    if (!parsed || typeof parsed !== 'object' || !parsed.serverUpgrade?.triggered) return null
    const savedAt = typeof parsed.savedAt === 'number' ? parsed.savedAt : parsed.completedAt
    if (!Number.isFinite(savedAt) || Date.now() - savedAt > PENDING_SERVER_SYNC_TTL_MS) return null
    return {
      fromVersion: String(parsed.fromVersion || ''),
      toVersion: String(parsed.toVersion || ''),
      completedAt: Number(parsed.completedAt) || Date.now(),
      serverUpgrade: {
        triggered: true,
        fromVersion: parsed.serverUpgrade.fromVersion ?? null,
        toVersion: parsed.serverUpgrade.toVersion ?? null,
      },
    }
  } catch {
    return null
  }
}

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
    selfUpgrade: null,
    autoState: makeIdleServerAutoState(),
  }
}

export interface PostRestartServerSyncState {
  status: 'waiting' | 'done' | 'rolled_back' | 'failed'
  clientVersion: string
  fromServerVersion: string | null
  toServerVersion: string | null
  restoredVersion?: string | null
  detail?: string
}

let state: UpdaterState = makeInitialState()
let serverSummary: RemoteServerUpdateSummary = makeInitialServerSummary()
let includeServerUpgrade = true
let pendingHotReloadAfterServer = false
let pendingRestartAfterDownload = false
let pendingRestartIncludeServer = true
let pendingRestartAfterSshServer = false
let postRestartSync: PostRestartServerSyncState | null = null
let postRestartWatcherActive = false
let serverSelfPollSeq = 0
let lastAutoStageKey: string | null = null
let initialized = false
let waitForIdle = false
let bannerDismissedThisSession = false
let lastMobileCheckAt = 0
let mobileCheckInFlight: Promise<UpdaterState> | null = null
let serverAutoInFlight: Promise<ServerAutoUpgradeOutcome> | null = null
let serverAutoRunSeq = 0
let serverRefreshSeq = 0
let lastServerDoneToastKey: string | null = null
let lastJustUpdatedToastKey: string | null = null
let dismissedSelfErrorAt: number | null = null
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

export function markJustUpdatedToastShown(key: string): boolean {
  if (!key || lastJustUpdatedToastKey === key) return false
  lastJustUpdatedToastKey = key
  return true
}

export function dismissSelfUpgradeError(): void {
  dismissedSelfErrorAt = serverSummary.selfUpgrade?.updatedAt ?? Date.now()
  emit()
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

async function fetchLiveServerInfo(): Promise<{ version: string | null; selfUpgrade: ServerSelfUpgradeInfo | null }> {
  if (!getHub()?.url) return { version: null, selfUpgrade: null }
  try {
    const res = await hubClient.get<{ version?: string; selfUpgrade?: ServerSelfUpgradeInfo | null }>('/api/v1/server/version', { retries: 0 })
    const ver = typeof res?.version === 'string' && parseSemver(res.version.trim()) ? res.version.trim() : null
    const selfUpgrade = res?.selfUpgrade && typeof res.selfUpgrade === 'object' ? res.selfUpgrade : null
    if (ver || selfUpgrade) return { version: ver, selfUpgrade }
  } catch { /* fallback to /api/v1/healthz below */ }
  try {
    const res = await hubClient.get<{ version?: string }>('/api/v1/healthz', { retries: 0 })
    const ver = typeof res?.version === 'string' && parseSemver(res.version.trim()) ? res.version.trim() : null
    return { version: ver, selfUpgrade: null }
  } catch { /* ignore */ }
  return { version: null, selfUpgrade: null }
}

function maybeNudgeServerBackgroundStage(summary: RemoteServerUpdateSummary) {
  if (typeof window === 'undefined') return
  if (state.autoDownloadEnabled === false) return
  if (summary.mode !== 'remote' || !summary.connected) return
  const su = summary.selfUpgrade
  if (!su?.supported) return
  if (su.phase === 'staging' || su.phase === 'applying') return
  const target = summary.latestVersion || state.serverManifest?.version || state.latestVersion
  if (!target || !summary.currentVersion || !isNewerVersion(target, summary.currentVersion)) return
  if (
    su.phase === 'staged'
    && su.stagedVersion
    && parseSemver(su.stagedVersion)
    && compareSemver(su.stagedVersion, target) >= 0
  ) {
    return
  }
  const key = `${summary.serverUrl || ''}:${target}`
  if (lastAutoStageKey === key) return
  lastAutoStageKey = key
  const expectedServerUrl = summary.serverUrl
  const mirror = (state.mirrorPrefix || '').trim()
  void hubClient
    .post<{ ok?: boolean; status?: ServerSelfUpgradeInfo }>('/api/v1/server/upgrade/stage', {
      ...(mirror ? { mirrorPrefix: mirror } : {}),
    })
    .then((res) => {
      if (serverSummary.serverUrl !== expectedServerUrl) return
      if (res?.status && typeof res.status === 'object') {
        serverSummary = { ...serverSummary, selfUpgrade: res.status }
        emit()
      }
    })
    .catch(() => { /* best-effort background pre-stage */ })
}

export async function refreshServerUpdateInfo(): Promise<RemoteServerUpdateSummary> {
  if (typeof window === 'undefined') return serverSummary
  const seq = ++serverRefreshSeq
  const bridge = window.aaUpdater
  const [ctxRes, liveInfo] = await Promise.all([
    bridge?.getServerContext
      ? bridge.getServerContext().catch(() => null)
      : Promise.resolve(null),
    fetchLiveServerInfo().catch(() => ({ version: null, selfUpgrade: null })),
  ])
  if (seq !== serverRefreshSeq) return serverSummary

  const ctx = ctxRes && ctxRes.ok ? ctxRes.value : null
  const hubUrl = getHub()?.url ?? null
  const mode = ctx ? ctx.mode : (hubUrl ? 'remote' : serverSummary.mode)
  const connected = ctx ? Boolean(ctx.connected || hubUrl) : Boolean(hubUrl)
  const nextServerUrl = mode === 'remote' ? (ctx?.serverUrl ?? hubUrl ?? null) : (ctx?.serverUrl ?? hubUrl ?? null)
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
    pendingRestartAfterSshServer = false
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
    currentVersion: liveInfo.version ?? (shouldResetAuto ? null : serverSummary.currentVersion),
    latestVersion,
    canAutoSsh: mode === 'remote' && connected ? canAutoSsh : false,
    autoSshLabel: mode === 'remote' && connected ? autoSshLabel : null,
    autoSshReason: mode === 'remote' && connected ? autoSshReason : null,
    selfUpgrade: mode === 'remote' && connected ? (liveInfo.selfUpgrade ?? (shouldResetAuto ? null : serverSummary.selfUpgrade ?? null)) : null,
    autoState: nextAutoState,
  }
  setServerSummary(next)
  maybeNudgeServerBackgroundStage(next)
  return next
}

function initOnce() {
  if (initialized || typeof window === 'undefined') return
  initialized = true

  // Resume watching any parallel remote server upgrade that survived a Web hot-reload or Web/PWA page reload.
  const pendingServerSync = consumePendingServerSync()
  if (pendingServerSync) {
    startPostRestartServerWatcher(pendingServerSync)
  }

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

  onHubChange(() => {
    void refreshServerUpdateInfo()
  })
  void refreshServerUpdateInfo()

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
  pendingRestartAfterDownload = false
  emit()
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

export async function installAndRestartUpdate(opts?: {
  serverUpgrade?: {
    triggered: boolean
    fromVersion?: string | null
    toVersion?: string | null
  }
}): Promise<boolean> {
  waitForIdle = false
  pendingRestartAfterDownload = false
  pendingRestartAfterSshServer = false
  emit()
  if (typeof window !== 'undefined' && window.aaUpdater) {
    const res = await window.aaUpdater.installAndRestart(opts)
    if (res.ok && res.value) {
      setState(res.value)
      return true
    }
    if (!res.ok) {
      setState({
        ...state,
        phase: 'error',
        error: { code: res.error.code, message: res.error.message, detail: res.error.detail },
      })
    }
    return false
  }
  const androidUpdater = getAndroidUpdaterPlugin()
  if (androidUpdater) {
    try {
      const res = await androidUpdater.installDownloaded()
      setState({
        ...state,
        needsInstallPermission: Boolean(res?.needsInstallPermission),
      })
      return !res?.needsInstallPermission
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
      return false
    }
  }
  return false
}

export async function setAutoDownloadUpdates(enabled: boolean): Promise<void> {
  if (typeof window !== 'undefined' && window.aaUpdater?.setAutoDownload) {
    const res = await window.aaUpdater.setAutoDownload(enabled).catch(() => null)
    if (res && res.ok && res.value) setState(res.value)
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

export interface ServerSelfApplyOutcome {
  ok: boolean
  accepted?: boolean
  alreadyUpToDate?: boolean
  needsForce?: boolean
  activeSessionsCount?: number
  fromVersion?: string | null
  toVersion?: string | null
  code?: string
  message?: string
  status?: ServerSelfUpgradeInfo | null
}

/**
 * Trigger SSH-free server self-upgrade via Core's privilege-separated `anywhereai-upgrader` daemon.
 * Returns in <300ms with `accepted: true` while the server performs backup + atomic swap independently.
 */
export async function triggerServerSelfUpgradeApply(opts?: {
  force?: boolean
  pollUntilSettled?: boolean
}): Promise<ServerSelfApplyOutcome> {
  if (!getHub()?.url) {
    return { ok: false, code: 'E_SERVER_SELF_UPGRADE_UNAVAILABLE', message: 'Not connected to remote server' }
  }
  const mirror = (state.mirrorPrefix || '').trim()
  const payload = {
    ...(opts?.force === true ? { force: true } : {}),
    ...(mirror ? { mirrorPrefix: mirror } : {}),
  }
  try {
    let res = await hubClient.post<ServerSelfApplyOutcome>('/api/v1/server/upgrade/apply', payload)
    // Belt-and-suspenders: if an older daemon rejected /apply while background /stage was still running,
    // cancel the stage cleanly and retry /apply once.
    if (!res?.ok && res?.code === 'E_SERVER_UPGRADE_IN_PROGRESS' && res.status?.phase === 'staging') {
      await hubClient.post('/api/v1/server/upgrade/cancel', {}).catch(() => undefined)
      res = await hubClient.post<ServerSelfApplyOutcome>('/api/v1/server/upgrade/apply', payload)
    }
    if (res?.status && typeof res.status === 'object') {
      serverSummary = { ...serverSummary, selfUpgrade: res.status }
    }
    if (res?.ok && res.alreadyUpToDate) {
      const ver = res.toVersion || serverSummary.currentVersion || serverSummary.latestVersion || null
      setServerAutoState({
        ...makeIdleServerAutoState(),
        phase: 'done',
        fromVersion: ver,
        toVersion: ver,
        alreadyUpToDate: true,
        progress: { phase: 'done', percent: 100, message: '' },
        updatedAt: Date.now(),
      })
      void refreshServerUpdateInfo()
      return res
    }
    if (res?.ok && res.accepted) {
      const targetVer = res.toVersion || serverSummary.latestVersion || state.serverManifest?.version || state.latestVersion || null
      dismissedSelfErrorAt = null
      if (serverSummary.selfUpgrade) {
        serverSummary = {
          ...serverSummary,
          selfUpgrade: {
            ...serverSummary.selfUpgrade,
            phase: 'applying',
            targetVersion: targetVer,
            error: null,
          },
        }
      }
      setServerAutoState({
        ...makeIdleServerAutoState(),
        phase: 'idle',
        fromVersion: res.fromVersion || serverSummary.currentVersion,
        toVersion: targetVer,
        updatedAt: Date.now(),
      })
      if (opts?.pollUntilSettled) {
        void pollServerSelfUpgradeUntilSettled(targetVer)
      }
      return res
    }
    if (res?.needsForce) {
      const cnt = Math.max(1, Number(res.activeSessionsCount) || 1)
      setServerAutoState({
        ...makeIdleServerAutoState(),
        phase: 'needs_force',
        fromVersion: serverSummary.currentVersion,
        toVersion: serverSummary.latestVersion,
        activeSessionsCount: cnt,
        error: { code: 'E_SERVER_ACTIVE_SESSIONS', message: res.message || 'Active sessions running on server' },
        updatedAt: Date.now(),
      })
      return res
    }
    const code = res?.code || 'E_SERVER_UPGRADE_FAILED'
    setServerAutoState({
      ...makeIdleServerAutoState(),
      phase: 'error',
      fromVersion: serverSummary.currentVersion,
      toVersion: serverSummary.latestVersion,
      error: { code, message: res?.message || code },
      updatedAt: Date.now(),
    })
    return { ok: false, code, message: res?.message || code, status: res?.status }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err || 'Server self-upgrade request failed')
    setServerAutoState({
      ...makeIdleServerAutoState(),
      phase: 'error',
      fromVersion: serverSummary.currentVersion,
      toVersion: serverSummary.latestVersion,
      error: { code: 'E_SERVER_UPGRADE_FAILED', message },
      updatedAt: Date.now(),
    })
    return { ok: false, code: 'E_SERVER_UPGRADE_FAILED', message }
  }
}

function isSelfUpgradeDoneForTarget(
  liveVersion: string | null,
  su: ServerSelfUpgradeInfo | null,
  targetVersion: string | null,
): boolean {
  if (
    liveVersion
    && targetVersion
    && parseSemver(liveVersion)
    && parseSemver(targetVersion)
    && compareSemver(liveVersion, targetVersion) >= 0
  ) {
    return true
  }
  if (
    su?.phase === 'done'
    && su.lastResult?.ok === true
    && su.lastResult.toVersion
    && targetVersion
    && parseSemver(su.lastResult.toVersion)
    && parseSemver(targetVersion)
    && compareSemver(su.lastResult.toVersion, targetVersion) >= 0
  ) {
    return true
  }
  return false
}

async function pollServerSelfUpgradeUntilSettled(targetVersion: string | null): Promise<boolean> {
  const seq = ++serverSelfPollSeq
  const deadline = Date.now() + 180_000
  while (Date.now() < deadline) {
    if (seq !== serverSelfPollSeq) return false
    await new Promise((r) => window.setTimeout(r, 2_000))
    if (seq !== serverSelfPollSeq) return false
    const info = await fetchLiveServerInfo().catch(() => ({ version: null, selfUpgrade: null }))
    if (seq !== serverSelfPollSeq) return false
    if (!info.version && !info.selfUpgrade) {
      // Server is mid-restart (brief 5-15s outage) — keep polling calmly!
      continue
    }
    const su = info.selfUpgrade
    if (isSelfUpgradeDoneForTarget(info.version, su, targetVersion)) {
      const ver = info.version || su?.lastResult?.toVersion || targetVersion
      serverSummary = {
        ...serverSummary,
        currentVersion: ver,
        selfUpgrade: su ? { ...su, phase: 'done' } : serverSummary.selfUpgrade,
        autoState: {
          ...makeIdleServerAutoState(),
          phase: 'done',
          fromVersion: su?.lastResult?.fromVersion || serverSummary.currentVersion,
          toVersion: ver,
          progress: { phase: 'done', percent: 100, message: '' },
          result: su?.lastResult || { ok: true, toVersion: ver || undefined },
          updatedAt: Date.now(),
        },
      }
      emit()
      void refreshServerUpdateInfo()
      return true
    }
    if (su?.phase === 'error') {
      const code = su.error?.code || su.lastResult?.code || 'E_SERVER_UPGRADE_FAILED'
      serverSummary = {
        ...serverSummary,
        currentVersion: info.version ?? serverSummary.currentVersion,
        selfUpgrade: su,
        autoState: {
          ...makeIdleServerAutoState(),
          phase: code === 'E_SERVER_ACTIVE_SESSIONS' ? 'needs_force' : 'error',
          fromVersion: info.version ?? serverSummary.currentVersion,
          toVersion: targetVersion,
          activeSessionsCount: code === 'E_SERVER_ACTIVE_SESSIONS' ? Math.max(1, su.activeSessionsCount || 1) : 0,
          result: su.lastResult || null,
          error: su.error || { code, message: su.lastResult?.message || code },
          updatedAt: Date.now(),
        },
      }
      emit()
      return false
    }
    if (su) {
      serverSummary = {
        ...serverSummary,
        currentVersion: info.version ?? serverSummary.currentVersion,
        selfUpgrade: su,
      }
      emit()
    }
  }
  // Timed out waiting for server to settle -> surface clean timeout error instead of leaving UI stuck in 'applying'.
  if (seq === serverSelfPollSeq) {
    serverSummary = {
      ...serverSummary,
      selfUpgrade: serverSummary.selfUpgrade?.phase === 'applying'
        ? { ...serverSummary.selfUpgrade, phase: 'idle' }
        : serverSummary.selfUpgrade,
      autoState: {
        ...makeIdleServerAutoState(),
        phase: 'error',
        fromVersion: serverSummary.currentVersion,
        toVersion: targetVersion,
        error: { code: 'E_SERVER_HEALTH_TIMEOUT', message: 'Timed out waiting for server upgrade to finish' },
        updatedAt: Date.now(),
      },
    }
    emit()
    void refreshServerUpdateInfo()
  }
  return false
}

/**
 * Watch a parallel remote server upgrade that was triggered right before the Desktop client restarted
 * or the Web UI hot-reloaded.
 */
export function startPostRestartServerWatcher(notice: JustUpdatedNotice): void {
  if (postRestartWatcherActive || !notice.serverUpgrade?.triggered) return
  postRestartWatcherActive = true
  const fromServer = notice.serverUpgrade.fromVersion ?? null
  const toServer = notice.serverUpgrade.toVersion ?? notice.toVersion
  postRestartSync = {
    status: 'waiting',
    clientVersion: notice.toVersion,
    fromServerVersion: fromServer,
    toServerVersion: toServer,
  }
  emit()

  void (async () => {
    const deadline = Date.now() + 180_000
    while (Date.now() < deadline) {
      const info = await fetchLiveServerInfo().catch(() => ({ version: null, selfUpgrade: null }))
      const su = info.selfUpgrade
      if (isSelfUpgradeDoneForTarget(info.version, su, toServer)) {
        postRestartSync = {
          status: 'done',
          clientVersion: notice.toVersion,
          fromServerVersion: fromServer,
          toServerVersion: info.version || toServer,
        }
        emit()
        void refreshServerUpdateInfo()
        postRestartWatcherActive = false
        return
      }
      if (su?.phase === 'error') {
        const rolledBack = Boolean(su.lastResult?.rolledBack)
        postRestartSync = {
          status: rolledBack ? 'rolled_back' : 'failed',
          clientVersion: notice.toVersion,
          fromServerVersion: fromServer,
          toServerVersion: toServer,
          restoredVersion: su.lastResult?.restoredVersion || info.version || fromServer,
          detail: su.error?.message || su.lastResult?.message,
        }
        emit()
        void refreshServerUpdateInfo()
        postRestartWatcherActive = false
        return
      }
      await new Promise((r) => window.setTimeout(r, 2_000))
    }
    postRestartSync = {
      status: 'failed',
      clientVersion: notice.toVersion,
      fromServerVersion: fromServer,
      toServerVersion: toServer,
      detail: 'Timed out waiting for remote server upgrade to finish',
    }
    postRestartWatcherActive = false
    emit()
    void refreshServerUpdateInfo()
  })()
}

export function clearPostRestartSync(): void {
  postRestartSync = null
  emit()
}

export interface UnifiedUpgradeActionResult {
  ok: boolean
  needsSshModal?: boolean
  needsForce?: boolean
  activeSessionsCount?: number
  restarting?: boolean
}

/**
 * Single unified 1-click Plan B upgrade orchestrator:
 * - Local Edition: restarts immediately (or downloads & auto-restarts) — embedded server upgrades automatically.
 * - Remote Edition + Self-Upgrader (~99%): triggers server apply (<300ms) + immediate parallel Desktop restart!
 * - Remote Edition + Legacy Auto-SSH: upgrades server via SSH (installing self-upgrader) and auto-restarts Desktop!
 * - Remote Edition + Legacy no-SSH: signals caller to open SSH confirm modal cleanly.
 */
export async function restartAndUpgradeUnified(opts?: {
  includeServer?: boolean
  force?: boolean
}): Promise<UnifiedUpgradeActionResult> {
  const wantServer = opts?.includeServer ?? includeServerUpgrade
  const force = opts?.force === true
  const combined = deriveCombinedUpdateStatus(state, serverSummary)
  const isElectronEnv = typeof window !== 'undefined' && Boolean(window.aaUpdater)
  const isRemoteDesktop = Boolean(isElectronEnv && serverSummary.mode === 'remote' && serverSummary.connected)
  const isWebPwa = !isElectronEnv && (state.platform === 'web' || state.inAppUnavailableReason === 'web')
  const shouldUpgradeServer = Boolean(
    wantServer &&
    serverSummary.mode === 'remote' &&
    serverSummary.connected &&
    (combined.serverOfferLinked || combined.serverOnlyUpdate || combined.serverOutdated) &&
    !combined.serverDone,
  )

  // 1. Server-only update OR Web/PWA connected to a self-upgradable server (upgrading the server upgrades the Web UI!)
  if (combined.serverOnlyUpdate || (isWebPwa && shouldUpgradeServer && combined.serverSelfUpgradeSupported)) {
    if (combined.serverSelfUpgradeSupported) {
      const res = await triggerServerSelfUpgradeApply({ force, pollUntilSettled: false })
      if (res.needsForce) return { ok: false, needsForce: true, activeSessionsCount: res.activeSessionsCount }
      if (!res.ok) return { ok: false }
      if (res.alreadyUpToDate) {
        if (isWebPwa) window.location.reload()
        return { ok: true }
      }
      const targetVer = res.toVersion || combined.latestServerVersion || state.latestVersion
      if (isWebPwa) {
        writePendingServerSync({
          fromVersion: state.currentVersion,
          toVersion: targetVer || state.currentVersion,
          completedAt: Date.now(),
          serverUpgrade: {
            triggered: true,
            fromVersion: res.fromVersion || serverSummary.currentVersion,
            toVersion: targetVer,
          },
        })
        const ok = await pollServerSelfUpgradeUntilSettled(targetVer)
        if (ok) {
          window.location.reload()
        }
        return { ok }
      }
      void pollServerSelfUpgradeUntilSettled(targetVer)
      return { ok: true }
    }
    if (isRemoteDesktop && serverSummary.canAutoSsh) {
      const res = await runAutoServerUpgrade({ force })
      if (res.needsAuth) return { ok: false, needsSshModal: true }
      if (res.needsForce) return { ok: false, needsForce: true, activeSessionsCount: res.activeSessionsCount }
      return { ok: res.ok }
    }
    if (isRemoteDesktop) return { ok: false, needsSshModal: true }
    return { ok: false }
  }

  // 2. Web-only hot update path (pure webOnly release or remind-only Desktop with compatible hot bundle)
  if (combined.preferHotPath) {
    if (shouldUpgradeServer && combined.serverSelfUpgradeSupported) {
      const res = await triggerServerSelfUpgradeApply({ force, pollUntilSettled: false })
      if (res.needsForce) return { ok: false, needsForce: true, activeSessionsCount: res.activeSessionsCount }
      if (!res.ok) return { ok: false }
      const targetVer = res.toVersion || combined.latestServerVersion
      if (!res.alreadyUpToDate) {
        writePendingServerSync({
          fromVersion: state.webHotUpdate?.activeWebVersion || state.currentVersion,
          toVersion: state.webHotUpdate?.stagedVersion || state.webHotUpdate?.availableVersion || state.latestVersion || state.currentVersion,
          completedAt: Date.now(),
          serverUpgrade: {
            triggered: true,
            fromVersion: res.fromVersion || serverSummary.currentVersion,
            toVersion: targetVer,
          },
        })
      }
      if (combined.hotStaged) {
        await reloadStagedWebBundle()
      } else {
        const hotRes = await applyWebHotUpdate()
        if (!hotRes.ok && !res.alreadyUpToDate) {
          consumePendingServerSync()
          void pollServerSelfUpgradeUntilSettled(targetVer)
          return { ok: false }
        }
      }
      return { ok: true, restarting: true }
    }
    if (shouldUpgradeServer && isRemoteDesktop && !serverSummary.canAutoSsh) {
      pendingHotReloadAfterServer = true
      emit()
      return { ok: false, needsSshModal: true }
    }
    if (combined.hotStaged && !shouldUpgradeServer) {
      await reloadStagedWebBundle()
      return { ok: true, restarting: true }
    }
    await applyWebHotUpdateWithServer({ includeServer: shouldUpgradeServer })
    return { ok: true }
  }

  // 3. Full native Desktop / Android update — ALREADY downloaded & staged (99% golden path!)
  if (state.phase === 'downloaded') {
    if (!shouldUpgradeServer) {
      const ok = await installAndRestartUpdate()
      return { ok, restarting: ok }
    }
    // 3a. Server has privilege-separated self-upgrader -> fire apply (<300ms) + PARALLEL restart!
    if (combined.serverSelfUpgradeSupported) {
      const isAndroidApk = state.installKind === 'apk'
      const res = await triggerServerSelfUpgradeApply({ force, pollUntilSettled: isAndroidApk })
      if (res.needsForce) return { ok: false, needsForce: true, activeSessionsCount: res.activeSessionsCount }
      if (!res.ok) return { ok: false }
      const targetVer = res.toVersion || combined.latestServerVersion
      const started = await installAndRestartUpdate({
        serverUpgrade: {
          triggered: !res.alreadyUpToDate,
          fromVersion: res.fromVersion || serverSummary.currentVersion,
          toVersion: targetVer,
        },
      })
      if (!started && !res.alreadyUpToDate && !isAndroidApk) {
        void pollServerSelfUpgradeUntilSettled(targetVer)
      }
      return { ok: started, restarting: started }
    }
    // 3b. Legacy remote server with passwordless auto-SSH -> upgrade via SSH then auto-restart (1 click!)
    if (isRemoteDesktop && serverSummary.canAutoSsh) {
      pendingRestartAfterSshServer = true
      emit()
      try {
        const res = await runAutoServerUpgrade({ force })
        if (res.ok && pendingRestartAfterSshServer) {
          pendingRestartAfterSshServer = false
          emit()
          if (state.phase === 'downloaded') {
            const started = await installAndRestartUpdate()
            return { ok: started, restarting: started }
          }
          return { ok: true }
        }
        if (res.needsAuth) {
          return { ok: false, needsSshModal: true }
        }
        if (res.needsForce) return { ok: false, needsForce: true, activeSessionsCount: res.activeSessionsCount }
        return { ok: false }
      } finally {
        if (pendingRestartAfterSshServer) {
          pendingRestartAfterSshServer = false
          emit()
        }
      }
    }
    // 3c. Legacy remote server without SSH -> guide user to one-time SSH confirmation
    if (isRemoteDesktop) {
      pendingRestartAfterSshServer = true
      emit()
      return { ok: false, needsSshModal: true }
    }
    const ok = await installAndRestartUpdate()
    return { ok, restarting: ok }
  }

  // 4. Native update not downloaded yet (or silent background download active) -> download & auto-continue!
  if (
    state.canInstallInApp
    && (state.phase === 'available' || state.phase === 'error' || state.phase === 'downloading' || state.phase === 'verifying')
  ) {
    pendingRestartAfterDownload = true
    pendingRestartIncludeServer = shouldUpgradeServer
    emit()
    try {
      if (shouldUpgradeServer && combined.serverSelfUpgradeSupported && !combined.serverStaged && !combined.serverStaging) {
        void hubClient.post('/api/v1/server/upgrade/stage', {
          ...(state.mirrorPrefix ? { mirrorPrefix: state.mirrorPrefix } : {}),
        }).catch(() => undefined)
      }
      const after = await downloadAppUpdate()
      if (after.phase === 'downloaded' && pendingRestartAfterDownload) {
        const wantSrv = pendingRestartIncludeServer
        pendingRestartAfterDownload = false
        emit()
        // Re-check live running sessions before auto-restarting after a slow download so active work isn't interrupted!
        if (!force && getHub()?.url) {
          const running = await fetchRunningSessionsCount(true)
          if (running !== null && running > 0) {
            return { ok: true, needsForce: true, activeSessionsCount: running }
          }
        }
        return await restartAndUpgradeUnified({ includeServer: wantSrv, force })
      }
      return { ok: after.phase === 'downloaded' }
    } finally {
      if (pendingRestartAfterDownload) {
        pendingRestartAfterDownload = false
        emit()
      }
    }
  }

  return { ok: false }
}

export function cancelPendingUnifiedRestart(): void {
  pendingRestartAfterDownload = false
  pendingRestartAfterSshServer = false
  emit()
}

export async function retryOrForceAutoServerUpgrade(opts?: { force?: boolean }): Promise<ServerAutoUpgradeOutcome> {
  if (serverSummary.selfUpgrade?.supported) {
    const res = await triggerServerSelfUpgradeApply({ force: opts?.force, pollUntilSettled: true })
    if (res.ok && pendingHotReloadAfterServer) {
      await reloadStagedWebBundle()
    }
    return {
      ok: res.ok,
      alreadyUpToDate: res.alreadyUpToDate,
      needsForce: res.needsForce,
      activeSessionsCount: res.activeSessionsCount,
      fromVersion: res.fromVersion,
      toVersion: res.toVersion,
      code: res.code,
    }
  }
  const res = await runAutoServerUpgrade(opts)
  if (res.ok && pendingHotReloadAfterServer) {
    await reloadStagedWebBundle()
  }
  return res
}

export async function onManualServerUpgradeCompleted(toVersion?: string | null): Promise<void> {
  // Suppress a duplicate toast in TopBarUpdateBadge after ServerUpgradeModal already displayed its completion toast.
  const ver = (toVersion && parseSemver(toVersion)) ? toVersion : (serverSummary.latestVersion || state.latestVersion || null)
  const now = Date.now()
  if (ver) {
    markServerDoneToastShown(`${ver}:${serverSummary.autoState.updatedAt || now}`)
  }
  // On legacy Electron shells without main-process autoState, clear any prior needs_auth/error immediately
  // so the top-bar badge doesn't get permanently stuck.
  if (typeof window !== 'undefined' && window.aaUpdater && !window.aaUpdater.onServerAutoState) {
    setServerAutoState({
      ...makeIdleServerAutoState(),
      phase: 'done',
      fromVersion: serverSummary.currentVersion,
      toVersion: ver,
      progress: { phase: 'done', percent: 100, message: '' },
      result: { ok: true, fromVersion: serverSummary.currentVersion || undefined, toVersion: ver || undefined },
      updatedAt: now,
    })
  }
  // Do NOT reload the window immediately while ServerUpgradeModal is still open showing success & backup path!
  // Instead, ServerUpgradeModal offers an explicit Reload / Restart button and completes pending hot-reload on close.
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
  pendingRestartAfterSshServer = false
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

/** Query live count of running hub sessions; returns `null` when offline or unreachable (never spoofs 0!). */
export async function fetchRunningSessionsCount(live: boolean): Promise<number | null> {
  if (!live) return null
  try {
    const res = await hubClient.get<{ sessions?: Array<{ id?: string; state?: string }> }>(
      '/api/v1/sessions?state=running&limit=50',
      { retries: 0 },
    )
    return Array.isArray(res?.sessions) ? res.sessions.length : 0
  } catch {
    return null
  }
}

export interface AppUpdateSnapshot {
  state: UpdaterState
  serverSummary: RemoteServerUpdateSummary
  includeServerUpgrade: boolean
  pendingHotReloadAfterServer: boolean
  pendingRestartAfterDownload: boolean
  pendingRestartAfterSshServer: boolean
  postRestartSync: PostRestartServerSyncState | null
  dismissedSelfErrorAt: number | null
  waitForIdle: boolean
  bannerDismissedThisSession: boolean
  isElectron: boolean
}

let cachedSnap: AppUpdateSnapshot = {
  state,
  serverSummary,
  includeServerUpgrade,
  pendingHotReloadAfterServer,
  pendingRestartAfterDownload,
  pendingRestartAfterSshServer,
  postRestartSync,
  dismissedSelfErrorAt,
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
    && cachedSnap.pendingRestartAfterDownload === pendingRestartAfterDownload
    && cachedSnap.pendingRestartAfterSshServer === pendingRestartAfterSshServer
    && cachedSnap.postRestartSync === postRestartSync
    && cachedSnap.dismissedSelfErrorAt === dismissedSelfErrorAt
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
    pendingRestartAfterDownload,
    pendingRestartAfterSshServer,
    postRestartSync,
    dismissedSelfErrorAt,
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
