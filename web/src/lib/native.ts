// One bridge for the three runtimes: Electron desktop shell, Capacitor mobile shell, plain browser/PWA.
// Pages never check the platform themselves; they call these functions and get the best available behaviour.
// Contract with the shells:
//   Electron preload exposes   window.aaNative = { platform, version, titleBar, isFullscreen, onFullscreen,
//                                toggleMaximize, setTitleBarOverlay, notify, setBadge, onCapture, onNavigate, openExternal }
//   Capacitor injects          window.Capacitor + plugins (LocalNotifications, Badge via app plugin) — loaded lazily by name.

import { shouldSilenceInQuietHours, type QuietCategory, type QuietHoursConfig } from '../pages/settings/quietHours'

type Kind = 'electron' | 'capacitor' | 'web'
export interface TitleBarInfo {
  /** 'hiddenInset' = macOS traffic lights drawn inside the content; 'overlay' = Windows/Linux caption buttons on top. */
  style: 'hiddenInset' | 'overlay'
  /** px the UI must leave empty on the left (traffic lights). 0 in full screen. */
  insetLeft: number
  /** px the UI must leave empty on the right (Windows/Linux caption buttons). 0 in full screen. */
  insetRight: number
  /** height of the OS window-control area — the web top strip should be at least this tall. */
  height: number
}
interface ElectronBridge {
  platform: 'darwin' | 'win32' | 'linux'
  version: string
  titleBar?: TitleBarInfo
  isFullscreen?: () => boolean
  onFullscreen?: (cb: (on: boolean) => void) => () => void
  toggleMaximize?: () => void
  setTitleBarOverlay?: (opts: { color: string; symbolColor: string; height?: number }) => void
  notify(title: string, body: string, opts?: { hash?: string; key?: string; tags?: readonly string[] }): Promise<boolean>
  setBadge(n: number): void
  onCapture(cb: () => void): () => void
  onNavigate(cb: (hash: string) => void): () => void
  onDeepLink?(cb: (url: string) => void): () => void
  onSystemResume?(cb: () => void): () => void
  consumeDeepLink?(): Promise<string | null>
  openExternal(url: string): void
  writeClipboard?(text: string): void
  downloadFile?(input: { id: string; url: string; filename: string; expectedSize?: number; expectedSha256?: string }): Promise<
    | { ok: true; value: { path: string; name: string; size: number; sha256: string } }
    | { ok: false; error: { code: string; message?: string; details?: Record<string, unknown> } }
  >
  cancelDownload?(id: string): Promise<{ ok: boolean }>
  onDownloadProgress?(cb: (ev: { id: string; received: number; total?: number; percent?: number }) => void): () => void
  revealDownloadedFile?(savedPath: string): Promise<{ ok: boolean; error?: { code: string; message?: string } }>
  openDownloadedFile?(savedPath: string): Promise<{ ok: boolean; error?: { code: string; message?: string } }>
}
interface CapacitorGlobal {
  isNativePlatform?: () => boolean
  getPlatform?: () => 'ios' | 'android' | 'web'
  Plugins?: Record<string, any>
}
interface TerminalBridge {
  canDirect?(input: { deviceId?: string }): Promise<
    | { ok: true; value: { direct: boolean; kind: 'local' | 'ssh-relay' | 'none'; host?: string } }
    | { ok: false; error: { code: string } }
  >
  open(input: { id: string; cols: number; rows: number; cwd?: string; deviceId?: string }): Promise<
    | { ok: true; value: { terminalId: string; pid: number; shell: string; cwd: string; transport?: 'local' | 'ssh-relay' } }
    | { ok: false; error: { code: string } }
  >
  input(input: { id: string; data: string }): Promise<{ ok: boolean }>
  resize(input: { id: string; cols: number; rows: number }): Promise<{ ok: boolean }>
  close(input: { id: string }): Promise<{ ok: boolean }>
  onData(cb: (event: { id: string; data: string }) => void): () => void
  onExit(cb: (event: { id: string; exitCode: number; signal?: number }) => void): () => void
}
interface DeviceBridge { status(): Promise<{ ok: true; value: { deviceId?: string; state?: string } } | { ok: false; error: { code: string } }> }
export type SpeechDownloadSource = 'auto' | 'huggingface' | 'hf-mirror'
export type SpeechLanguage = 'auto' | 'zh' | 'en' | 'yue' | 'ja' | 'ko'
export type LocalSpeechPhase =
  | 'unavailable'
  | 'unprepared'
  | 'checking'
  | 'downloading'
  | 'verifying'
  | 'standby'
  | 'waking'
  | 'ready'
  | 'failed'
export interface LocalSpeechProgress {
  resource: string
  completedBytes: number
  totalBytes: number
  pct: number
  source?: SpeechDownloadSource
}
export interface SpeechDirValidation {
  ok: boolean
  path: string
  exists: boolean
  writable: boolean
  freeBytes: number | null
  requiredBytes: number
  recommendedBytes: number
  enoughSpace: boolean
  alreadyInstalled: boolean
  errorCode?: string
  message?: string
}
export interface LocalSpeechError {
  code: string
  message: string
  source?: SpeechDownloadSource
  resource?: string
  host?: string
  httpStatus?: number
}
export interface SpeechConfigPatch {
  enabled?: boolean
  modelDir?: string
  downloadSource?: SpeechDownloadSource
  language?: SpeechLanguage | string
  inputDeviceId?: string
  autoPromptDownload?: boolean
}
export interface ElectronSpeechStatus {
  available: boolean
  enabled?: boolean
  workerRunning?: boolean
  service?: 'sensevoice-int8'
  phase: LocalSpeechPhase
  language?: SpeechLanguage | string
  downloadSource?: SpeechDownloadSource
  inputDeviceId?: string
  autoPromptDownload?: boolean
  modelDir?: string
  defaultModelDir?: string
  customModelDir?: string
  installed?: boolean
  installedBytes?: number
  freeBytes?: number | null
  modelSizeMb: number
  recommendedDiskMb?: number
  estimatedRamMb?: number
  maxAudioBytes: number
  maxDurationSeconds: number
  micPermission: 'not-determined' | 'granted' | 'denied' | 'restricted' | 'unknown'
  progress?: LocalSpeechProgress
  error?: LocalSpeechError
}
export type SpeechIpcResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: { code: string; message?: string } }
export interface ElectronSpeechBridge {
  status(): Promise<SpeechIpcResult<ElectronSpeechStatus>>
  configure?(patch: SpeechConfigPatch): Promise<SpeechIpcResult<ElectronSpeechStatus>>
  validateDir?(dirPath: string): Promise<SpeechIpcResult<SpeechDirValidation>>
  pickDir?(): Promise<SpeechIpcResult<{ cancelled: boolean; validation?: SpeechDirValidation }>>
  revealDir?(): Promise<SpeechIpcResult<{ revealed: boolean; path: string }>>
  deleteModels?(): Promise<SpeechIpcResult<ElectronSpeechStatus>>
  unload?(): Promise<SpeechIpcResult<ElectronSpeechStatus>>
  requestMicPermission(): Promise<SpeechIpcResult<{ granted: boolean; status: string }>>
  prepare(opts?: { downloadSource?: SpeechDownloadSource; modelDir?: string }): Promise<SpeechIpcResult<ElectronSpeechStatus>>
  cancelPrepare(): Promise<SpeechIpcResult<ElectronSpeechStatus>>
  transcribe(input: { audioBase64: string; language?: string }): Promise<SpeechIpcResult<{ text: string; audioSeconds: number; inferenceSeconds: number }>>
  cancelTranscribe(): Promise<SpeechIpcResult<{ ok: boolean }>>
  onStatus(cb: (status: ElectronSpeechStatus) => void): () => void
}
export interface CapacitorSpeechCapabilities {
  platform: string
  hasMicrophone: boolean
  onDeviceAvailable: boolean
  micPermission: string
  speechPermission?: string
}
export interface CapacitorSpeechPlugin {
  getCapabilities(opts?: { language?: string }): Promise<CapacitorSpeechCapabilities>
  requestMicrophonePermission(): Promise<{ granted: boolean; status: string }>
  start(opts?: { language?: string }): Promise<{ onDevice?: boolean }>
  stop(): Promise<void>
  cancel(): Promise<void>
  addListener(
    eventName: string,
    listenerFunc: (data: any) => void,
  ): Promise<{ remove: () => void | Promise<void> }> | { remove: () => void | Promise<void> }
}
declare global { interface Window { aaNative?: ElectronBridge; aaTerminal?: TerminalBridge; aaDevice?: DeviceBridge; aaSpeech?: ElectronSpeechBridge; Capacitor?: CapacitorGlobal } }

export const kind = (): Kind => (window.aaNative ? 'electron' : window.Capacitor?.isNativePlatform?.() ? 'capacitor' : 'web')
export const isNativeApp = () => kind() !== 'web'
export const nativePlatform = (): 'macos' | 'windows' | 'linux' | 'android' | 'ios' | 'web' => {
  if (window.aaNative) return ({ darwin: 'macos', win32: 'windows', linux: 'linux' } as const)[window.aaNative.platform]
  const p = window.Capacitor?.getPlatform?.()
  return p === 'ios' || p === 'android' ? p : 'web'
}

const cap = (name: string) => (typeof window === 'undefined' ? undefined : window.Capacitor?.Plugins?.[name])
export const electronSpeech = (): ElectronSpeechBridge | undefined =>
  (typeof window === 'undefined' ? undefined : window.aaSpeech)
export const capacitorSpeech = (): CapacitorSpeechPlugin | undefined =>
  cap('AnywhereSpeech') as CapacitorSpeechPlugin | undefined

/** Deterministic positive 31-bit integer ID in [100_000, 2_000_000_000] (never collides with reminder IDs 1000..1059). */
export function stableNotificationId(key: string): number {
  let h = 2166136261 >>> 0
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i)
    h = Math.imul(h, 16777619) >>> 0
  }
  return 100_000 + (h % 1_900_000_000)
}

interface TrackedWebNotification {
  n: Notification
  key?: string
  hash?: string
  tags: string[]
}
const activeWebNotifications = new Set<TrackedWebNotification>()

const SAFE_NOTIFICATION_HASH_RE = /^#\/(?!\/)[^\s\x00-\x1f\x7f\\]{0,480}$/
const REMINDER_ID_MIN = 1000
const REMINDER_ID_MAX = 1060

let activeQuietHoursConfig: QuietHoursConfig | null = null

/** NOTIF-01: Keep active quiet-hours policy synced across Desktop, Web, and Mobile local notifications. */
export function setActiveQuietHours(cfg: QuietHoursConfig | null): void {
  activeQuietHoursConfig = cfg
}

export function getActiveQuietHours(): QuietHoursConfig | null {
  return activeQuietHoursConfig
}

/** SHELL-06: Trigger a subtle native haptic tick on Capacitor mobile (no-op on web/desktop). */
export function triggerHaptic(style: 'light' | 'medium' = 'light'): void {
  const h = cap('Haptics')
  if (!h) return
  try {
    if (typeof h.impact === 'function') {
      void Promise.resolve(h.impact({ style: style === 'medium' ? 'MEDIUM' : 'LIGHT' })).catch(() => undefined)
    } else if (typeof h.selectionChanged === 'function') {
      void Promise.resolve(h.selectionChanged()).catch(() => undefined)
    }
  } catch { /* ignore unsupported haptics */ }
}

/** Validate a notification click target hash (only safe in-app `#/...` routes). */
export function sanitizeNativeNotificationHash(raw: unknown): string | undefined {
  return typeof raw === 'string' && SAFE_NOTIFICATION_HASH_RE.test(raw) ? raw : undefined
}

/** Show a notification now. Returns false if silenced by quiet hours or if nothing could be shown. */
export async function notifyNow(
  title: string,
  body: string,
  opts?: { hash?: string; key?: string; tags?: readonly string[]; category?: QuietCategory; bypassQuietHours?: boolean; nowMs?: number },
): Promise<boolean> {
  if (!opts?.bypassQuietHours && activeQuietHoursConfig) {
    const category: QuietCategory = opts?.category ?? 'proactive'
    if (shouldSilenceInQuietHours(activeQuietHoursConfig, category, opts?.nowMs ?? Date.now())) {
      return false
    }
  }
  const safeHash = sanitizeNativeNotificationHash(opts?.hash)
  const cleanKey = typeof opts?.key === 'string' && opts.key.trim() ? opts.key.trim().slice(0, 180) : undefined
  const cleanTags = Array.isArray(opts?.tags)
    ? [...new Set(opts.tags.map((t) => String(t).trim().slice(0, 180)).filter(Boolean))].slice(0, 12)
    : []
  try {
    if (window.aaNative) {
      return await window.aaNative.notify(
        title,
        body,
        safeHash || cleanKey || cleanTags.length > 0
          ? {
              ...(safeHash ? { hash: safeHash } : {}),
              ...(cleanKey ? { key: cleanKey } : {}),
              ...(cleanTags.length > 0 ? { tags: cleanTags } : {}),
            }
          : undefined,
      )
    }
    const ln = cap('LocalNotifications')
    if (ln) {
      const perm = await ln.requestPermissions()
      if (perm.display !== 'granted') return false
      const extra: Record<string, unknown> = {}
      if (safeHash) extra.hash = safeHash
      if (cleanKey) extra.key = cleanKey
      if (cleanTags.length > 0) extra.tags = cleanTags
      await ln.schedule({
        notifications: [{
          id: cleanKey ? stableNotificationId(cleanKey) : Math.floor(100_000 + Math.random() * 1_900_000_000),
          title,
          body,
          ...(Object.keys(extra).length > 0 ? { extra } : {}),
          schedule: { at: new Date(Date.now() + 800) },
        }],
      })
      return true
    }
    if ('Notification' in window) {
      if (Notification.permission === 'default') await Notification.requestPermission()
      if (Notification.permission === 'granted') {
        const n = new Notification(title, { body, icon: '/icon.svg', ...(cleanKey ? { tag: cleanKey } : {}) })
        const entry: TrackedWebNotification = { n, ...(cleanKey ? { key: cleanKey } : {}), ...(safeHash ? { hash: safeHash } : {}), tags: cleanTags }
        activeWebNotifications.add(entry)
        n.onclose = () => { activeWebNotifications.delete(entry) }
        n.onclick = () => {
          try { window.focus() } catch { /* ignore */ }
          if (safeHash) window.location.hash = safeHash
          try { n.close() } catch { /* ignore */ }
          activeWebNotifications.delete(entry)
        }
        return true
      }
    }
  } catch { /* fall through */ }
  return false
}

/**
 * Dismiss delivered/pending OS system notifications once the user has viewed the item.
 * Works across Capacitor (Android/iOS notification shade), PWA Service Worker Web Push,
 * browser Notification API, and Electron desktop. Best-effort; never throws.
 */
export async function dismissNativeNotifications(match: {
  keys?: readonly string[]
  hashes?: readonly string[]
  all?: boolean
}): Promise<void> {
  const all = match.all === true
  const keys = all ? [] : [...new Set((match.keys ?? []).map((k) => k.trim()).filter(Boolean))]
  const hashes = all ? [] : [...new Set((match.hashes ?? []).map((h) => h.trim()).filter(Boolean))]
  if (!all && keys.length === 0 && hashes.length === 0) return

  const keySet = new Set(keys)
  const hashSet = new Set(hashes)
  const idSet = new Set(keys.map(stableNotificationId))

  // 1. Electron desktop active OS notifications (routed via aaTray to preserve aaNative allow-list)
  try {
    const trayBridge = (typeof window !== 'undefined' ? (window as unknown as { aaTray?: { dismissOsNotifications?: (m: { keys: string[]; hashes: string[]; all: boolean }) => void } }).aaTray : undefined)
    trayBridge?.dismissOsNotifications?.({ keys, hashes, all })
  } catch { /* best effort */ }

  // 2. Capacitor mobile OS notification shade (Android/iOS)
  try {
    const ln = cap('LocalNotifications')
    if (ln) {
      if (all) {
        if (typeof ln.removeAllDeliveredNotifications === 'function') {
          await ln.removeAllDeliveredNotifications()
        }
      } else {
        const matchesCapNotif = (d: { id?: number; extra?: { key?: unknown; hash?: unknown; tags?: unknown } }): boolean => {
          if (typeof d.id === 'number' && idSet.has(d.id)) return true
          const extra = d.extra
          if (!extra || typeof extra !== 'object') return false
          if (typeof extra.key === 'string' && keySet.has(extra.key)) return true
          if (typeof extra.hash === 'string' && hashSet.has(extra.hash)) return true
          if (Array.isArray(extra.tags) && extra.tags.some((t) => typeof t === 'string' && keySet.has(t))) return true
          return false
        }
        if (typeof ln.getDeliveredNotifications === 'function' && typeof ln.removeDeliveredNotifications === 'function') {
          const delivered = await ln.getDeliveredNotifications()
          const matched = (delivered?.notifications ?? []).filter(matchesCapNotif)
          if (matched.length > 0) await ln.removeDeliveredNotifications({ notifications: matched })
        }
        if (typeof ln.getPending === 'function' && typeof ln.cancel === 'function') {
          const pending = await ln.getPending()
          const matchedPending = (pending?.notifications ?? []).filter(matchesCapNotif)
          if (matchedPending.length > 0) await ln.cancel({ notifications: matchedPending })
        }
      }
    }
  } catch { /* best effort */ }

  // 3. Browser/PWA Service Worker Web Push notifications
  try {
    const sw = typeof navigator !== 'undefined' ? navigator.serviceWorker : undefined
    if (sw?.getRegistration) {
      const reg = await sw.getRegistration()
      if (reg && typeof reg.getNotifications === 'function') {
        const list = await reg.getNotifications()
        for (const n of list) {
          const dataUrl = typeof (n.data as { url?: unknown } | undefined)?.url === 'string' ? (n.data as { url: string }).url : ''
          if (all || (n.tag && keySet.has(n.tag)) || (dataUrl && hashSet.has(dataUrl))) {
            try { n.close() } catch { /* ignore */ }
          }
        }
      }
    }
  } catch { /* best effort */ }

  // 4. In-page Web Notifications
  for (const entry of [...activeWebNotifications]) {
    if (
      all
      || (entry.key && keySet.has(entry.key))
      || (entry.hash && hashSet.has(entry.hash))
      || entry.tags.some((t) => keySet.has(t))
    ) {
      try { entry.n.close() } catch { /* ignore */ }
      activeWebNotifications.delete(entry)
    }
  }
}

/** Mobile (Capacitor): handle taps on scheduled local notifications carrying `extra.hash`. */
export function onNativeNotificationClick(cb: (hash: string) => void): () => void {
  const ln = cap('LocalNotifications')
  if (!ln?.addListener) return () => {}
  let handle: Promise<{ remove: () => void }> | undefined
  try {
    handle = Promise.resolve(ln.addListener('localNotificationActionPerformed', (ev: { notification?: { extra?: { hash?: unknown } } }) => {
      const h = sanitizeNativeNotificationHash(ev?.notification?.extra?.hash)
      if (h) cb(h)
    }))
  } catch { return () => {} }
  return () => { void handle?.then((h) => h?.remove?.()).catch(() => {}) }
}

export function setBadge(n: number) {
  try {
    if (window.aaNative) window.aaNative.setBadge(n)
    else if ('setAppBadge' in navigator) (n > 0 ? (navigator as any).setAppBadge(n) : (navigator as any).clearAppBadge()).catch?.(() => {})
  } catch { /* badge is best-effort */ }
}

export interface Reminder { id: string; at: Date; title: string; body?: string; hash?: string }

/**
 * iOS/Android only: pre-schedule the next reminders as local notifications so time-based alerts
 * work with no push infrastructure (design v1.3 §3.4). iOS keeps at most 64 pending, so we send the soonest 60.
 * Idempotent: cancels only previously scheduled reminder IDs (1000..1059) so immediate `notifyNow()` IDs
 * (100_000..2_000_000_000) are never cancelled, then schedules the new list with validated `extra.hash`.
 */
export async function scheduleReminders(list: Reminder[]): Promise<number> {
  const ln = cap('LocalNotifications')
  if (!ln) return 0
  try {
    const perm = await ln.checkPermissions()
    if (perm.display !== 'granted') { const r = await ln.requestPermissions(); if (r.display !== 'granted') return 0 }
    const pending = await ln.getPending()
    const reminderPending = (pending?.notifications ?? []).filter(
      (n: { id?: unknown }) => typeof n?.id === 'number' && n.id >= REMINDER_ID_MIN && n.id < REMINDER_ID_MAX,
    )
    if (reminderPending.length) await ln.cancel({ notifications: reminderPending })
    const now = Date.now()
    const next = list.filter((r) => r.at.getTime() > now + 5000).sort((a, b) => a.at.getTime() - b.at.getTime()).slice(0, REMINDER_ID_MAX - REMINDER_ID_MIN)
    if (!next.length) return 0
    await ln.schedule({
      notifications: next.map((r, i) => {
        const safeHash = sanitizeNativeNotificationHash(r.hash)
        return {
          id: REMINDER_ID_MIN + i,
          title: r.title,
          body: r.body ?? '',
          ...(safeHash ? { extra: { hash: safeHash } } : {}),
          schedule: { at: r.at, allowWhileIdle: true },
        }
      }),
    })
    return next.length
  } catch { return 0 }
}

/** Desktop: global shortcut in the shell → open Quick capture. Returns an unsubscribe. */
export const onNativeCapture = (cb: () => void) => window.aaNative?.onCapture(cb) ?? (() => {})
export const onNativeNavigate = (cb: (hash: string) => void) => window.aaNative?.onNavigate(cb) ?? (() => {})
/** @deprecated Use `getNativeLaunchUrl()` — unified cold-start deep link reader for Electron and Capacitor. */
export const consumeNativeDeepLink = (): Promise<string | null> => getNativeLaunchUrl()
export function openExternal(url: string) { if (window.aaNative) window.aaNative.openExternal(url); else window.open(url, '_blank', 'noopener') }

/** Copy text through the shell bridge when present (the renderer clipboard API can be unavailable). */
export function writeClipboard(text: string): boolean {
  try { if (window.aaNative?.writeClipboard) { window.aaNative.writeClipboard(text); return true } } catch { /* fall through */ }
  return false
}

export const hasNativeDownload = (): boolean => typeof window !== 'undefined' && typeof window.aaNative?.downloadFile === 'function'
export const onNativeDownloadProgress = (cb: (ev: { id: string; received: number; total?: number; percent?: number }) => void) =>
  window.aaNative?.onDownloadProgress?.(cb) ?? (() => {})
export const revealDownloadedFile = async (savedPath: string): Promise<boolean> => {
  try { return (await window.aaNative?.revealDownloadedFile?.(savedPath))?.ok === true } catch { return false }
}
export const openDownloadedFile = async (savedPath: string): Promise<boolean> => {
  try { return (await window.aaNative?.openDownloadedFile?.(savedPath))?.ok === true } catch { return false }
}

/** Mobile: status-bar text colour follows the theme (dark UI → light icons). */
/**
 * Mobile app keyboard (Capacitor Keyboard plugin, `resize: none` in mobile/capacitor.config.json). With the app's
 * `scrollEnabled: false` the plugin pins the web view's scroll offset at 0, so iOS no longer scrolls the whole page to
 * reveal the field (that scroll made the app slide out and snap back). The plugin's own `native` resize lands only after
 * the keyboard animation (+0.2s), so the shell resizes itself from `keyboardWillShow`'s height instead, in step with the
 * keyboard. Hides iOS's ↑↓✓ form bar. Calls `cb(height)` (0 = hidden); returns an unsubscribe, or null without the
 * plugin (browser, older app builds) so the caller keeps its visualViewport fallback.
 */
export function onNativeKeyboard(cb: (height: number) => void): (() => void) | null {
  const kb = cap('Keyboard')
  if (!kb?.addListener) return null
  try { if (nativePlatform() === 'ios') void kb.setAccessoryBarVisible?.({ isVisible: false }) } catch { /* best effort */ }
  const subs: Promise<{ remove: () => void }>[] = []
  const onShow = (e: { keyboardHeight?: number }) => cb(Math.max(0, Math.round(e?.keyboardHeight ?? 0)))
  const onHide = () => cb(0)
  try {
    subs.push(Promise.resolve(kb.addListener('keyboardWillShow', onShow)))
    subs.push(Promise.resolve(kb.addListener('keyboardDidShow', onShow)))
    subs.push(Promise.resolve(kb.addListener('keyboardWillHide', onHide)))
    subs.push(Promise.resolve(kb.addListener('keyboardDidHide', onHide)))
  } catch { return null }
  return () => { for (const s of subs) void s.then((h) => h?.remove?.()).catch(() => {}) }
}

function normalizeHexColor(raw: string | undefined): string | null {
  const s = (raw ?? '').trim()
  if (/^#[0-9a-fA-F]{6}$/.test(s)) return s.toLowerCase()
  if (/^#[0-9a-fA-F]{3}$/.test(s)) {
    return `#${s[1]}${s[1]}${s[2]}${s[2]}${s[3]}${s[3]}`.toLowerCase()
  }
  const rgb = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*[\d.]+)?\s*\)$/i.exec(s)
  if (rgb) {
    const parts = [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])]
    if (parts.every((n) => Number.isFinite(n) && n >= 0 && n <= 255)) {
      return `#${parts.map((n) => n.toString(16).padStart(2, '0')).join('')}`
    }
  }
  return null
}

/** Read computed `--surface` (dark phone) or `--bg` hex color from `:root` for status bar / theme-color sync across all 5 accent palettes. */
export function readThemeChromeColor(dark: boolean, isPhone?: boolean): string {
  const phone = isPhone ?? (typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(max-width: 719px)').matches
    : true)
  const fallback = dark ? (phone ? '#070708' : '#111115') : '#ededed'
  if (typeof document === 'undefined' || typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') {
    return fallback
  }
  try {
    const cs = window.getComputedStyle(document.documentElement)
    const raw = dark && phone
      ? cs.getPropertyValue('--surface').trim()
      : cs.getPropertyValue('--bg').trim()
    return normalizeHexColor(raw) ?? fallback
  } catch {
    return fallback
  }
}

export function setStatusBarDark(dark: boolean, color?: string) {
  try {
    const sb = cap('StatusBar')
    void sb?.setStyle?.({ style: dark ? 'DARK' : 'LIGHT' })
    if (nativePlatform() === 'android') {
      const resolved = normalizeHexColor(color) ?? readThemeChromeColor(dark)
      void sb?.setBackgroundColor?.({ color: resolved })
    }
  } catch { /* best effort */ }
}

/* ---------------- window chrome (desktop title bar) ----------------
 * The desktop shell hides the OS title bar; the web UI draws one continuous strip at the top that is the drag region.
 * The shell reports where the OS still paints its own buttons (macOS traffic lights on the left, Windows/Linux caption
 * buttons on the right) so CSS can pad around them instead of overlapping. In a browser/PWA there is nothing to pad.
 * Pure web/PWA keeps working: `env(titlebar-area-*)` (Window Controls Overlay) is honoured in CSS on top of this.
 */
const ZERO_CHROME: TitleBarInfo = { style: 'overlay', insetLeft: 0, insetRight: 0, height: 44 }
const MAC_DEFAULT_CHROME: TitleBarInfo = { style: 'hiddenInset', insetLeft: 80, insetRight: 8, height: 38 }
const DESKTOP_OVERLAY_CHROME: TitleBarInfo = { style: 'overlay', insetLeft: 8, insetRight: 146, height: 38 }

export function windowChrome(fullscreenOverride?: boolean): TitleBarInfo {
  const native = typeof window !== 'undefined' ? window.aaNative : undefined
  if (!native) return ZERO_CHROME
  const raw = native.titleBar
  const fallback = native.platform === 'darwin'
    ? MAC_DEFAULT_CHROME
    : (native.platform === 'win32' || native.platform === 'linux')
      ? DESKTOP_OVERLAY_CHROME
      : ZERO_CHROME
  const tb: TitleBarInfo = raw
    ? {
        style: raw.style === 'hiddenInset' || raw.style === 'overlay' ? raw.style : fallback.style,
        insetLeft: typeof raw.insetLeft === 'number' && Number.isFinite(raw.insetLeft) && raw.insetLeft >= 0 ? raw.insetLeft : fallback.insetLeft,
        insetRight: typeof raw.insetRight === 'number' && Number.isFinite(raw.insetRight) && raw.insetRight >= 0 ? raw.insetRight : fallback.insetRight,
        height: typeof raw.height === 'number' && Number.isFinite(raw.height) && raw.height > 0 ? raw.height : fallback.height,
      }
    : fallback
  const fullscreen = typeof fullscreenOverride === 'boolean' ? fullscreenOverride : isFullscreen()
  // Full screen: the OS hides its buttons, so the insets collapse and the strip may use the whole width.
  return fullscreen ? { ...tb, insetLeft: 0, insetRight: 0 } : tb
}
export const isFullscreen = (): boolean => { try { return window.aaNative?.isFullscreen?.() === true } catch { return false } }
export const onFullscreenChange = (cb: (on: boolean) => void) => window.aaNative?.onFullscreen?.(cb) ?? (() => {})
/** Desktop OS wake-from-sleep notification (Electron `powerMonitor.on('resume')`). No-op on web/mobile. */
export const onSystemResume = (cb: () => void): (() => void) => {
  try { return (typeof window !== 'undefined' ? window.aaNative?.onSystemResume?.(cb) : undefined) ?? (() => {}) }
  catch { return () => {} }
}
/** Double-clicking the drag strip maximises the window. macOS does this natively; Windows/Linux need the IPC hop. */
export const toggleMaximize = () => { try { window.aaNative?.toggleMaximize?.() } catch { /* browser */ } }
/** Sync desktop window backing color (all platforms) and caption buttons (Windows/Linux) with current theme. */
export function syncTitleBarOverlay(theme: 'light' | 'dark') {
  const b = window.aaNative
  if (!b?.setTitleBarOverlay || !b.titleBar) return
  const css = getComputedStyle(document.documentElement)
  const read = (name: string, fallback: string) => css.getPropertyValue(name).trim() || fallback
  b.setTitleBarOverlay({
    color: read('--bg', theme === 'dark' ? '#111115' : '#ededed'),
    symbolColor: read('--text', theme === 'dark' ? '#f8f8fa' : '#141414'),
    height: b.titleBar.height,
  })
}

/**
 * Apply the chrome to the document once (idempotent): sets `data-chrome` on <html>, publishes the insets as
 * custom properties, keeps them in sync with full screen and with the light/dark theme. Returns a teardown.
 * Call it before render (main.tsx) so the first paint already has the right padding — no shift under the mouse.
 */
export function installChrome(): () => void {
  const root = document.documentElement
  // Native mobile shell: an app does not zoom. Lock the viewport scale (double-tap and pinch); a plain mobile browser keeps
  // pinch-to-zoom for accessibility and only loses double-tap zoom (touch-action: manipulation, phone.css).
  if (kind() === 'capacitor') {
    const meta = document.querySelector<HTMLMetaElement>('meta[name="viewport"]')
    if (meta && !/user-scalable=no/.test(meta.content)) meta.content = `${meta.content}, maximum-scale=1, user-scalable=no`
  }
  const apply = (fsOverride?: boolean) => {
    const fs = typeof fsOverride === 'boolean' ? fsOverride : isFullscreen()
    const c = windowChrome(fs)
    root.dataset.chrome = window.aaNative ? c.style : 'web'
    root.style.setProperty('--strip-inset-left', `${c.insetLeft}px`)
    root.style.setProperty('--strip-inset-right', `${c.insetRight}px`)
    root.style.setProperty('--strip-h', `${c.height}px`)
    root.dataset.fullscreen = fs ? 'on' : 'off'
  }
  apply()
  const offFs = onFullscreenChange((on) => apply(Boolean(on)))
  // Theme switches (data-theme on <html>) and system dark mode both change the caption-button colours.
  const darkMq = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: dark)')
    : null
  const syncOverlay = () => {
    const dark = root.dataset.theme === 'dark' || (root.dataset.theme !== 'light' && Boolean(darkMq?.matches))
    syncTitleBarOverlay(dark ? 'dark' : 'light')
  }
  const mo = new MutationObserver(syncOverlay)
  mo.observe(root, { attributes: true, attributeFilter: ['data-theme', 'data-accent'] })
  darkMq?.addEventListener?.('change', syncOverlay)
  syncOverlay()
  return () => { offFs(); mo.disconnect(); darkMq?.removeEventListener?.('change', syncOverlay) }
}

const backHandlers: Array<() => boolean> = []

/**
 * Register a LIFO handler for Android hardware/gesture Back (e.g. phone chat conversation returning to session list).
 * Return `true` when handled to stop fallback navigation.
 */
export function registerBackHandler(handler: () => boolean): () => void {
  backHandlers.push(handler)
  return () => {
    const idx = backHandlers.lastIndexOf(handler)
    if (idx >= 0) backHandlers.splice(idx, 1)
  }
}

let phoneDirectChatRootActive = false

/** SHELL-03: Inform Android Back routing when phone Scheme A (`direct`) is at its top-level keeper chat root. */
export function setPhoneDirectChatRoot(active: boolean): void {
  phoneDirectChatRootActive = active
}

/**
 * Pure structural Back target for phone routes (`null` means we are at the Home/root and should minimize the app).
 * Prevents Android hardware/gesture Back from bouncing back into closed conversations or stale draft URLs via
 * raw `window.history.back()`.
 */
export function resolvePhoneBackHash(hash: string, opts?: { directChatRoot?: boolean }): string | null {
  const pathOnly = (hash || '').replace(/^#/, '').split('?')[0] ?? ''
  const segs = pathOnly.split('/').filter(Boolean)
  const page = segs[0] ?? 'today'
  const hasSub = segs.length > 1
  if (page === 'chat') {
    if (opts?.directChatRoot) return null
    return hasSub ? '#/chat' : '#/today'
  }
  if (page === 'settings') return hasSub ? '#/settings' : '#/today'
  if (page === 'calendar' || page === 'sources' || page === 'console') return '#/settings'
  if (page === 'docs') return hasSub ? '#/docs' : '#/settings'
  if (page === 'inbox') return hasSub ? '#/inbox' : '#/today'
  if (page === 'today') return null
  return '#/today'
}

/** Execute one Android hardware/gesture Back press (dialog -> active screen handler -> structural phone route -> minimize). */
export function dispatchBackAction(minimize?: () => void): boolean {
  if (typeof document !== 'undefined' && document.querySelector('[role="dialog"]')) {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    return true
  }
  for (let i = backHandlers.length - 1; i >= 0; i--) {
    try {
      if (backHandlers[i]!()) return true
    } catch { /* isolate handler */ }
  }
  if (typeof window !== 'undefined') {
    const target = resolvePhoneBackHash(window.location.hash, { directChatRoot: phoneDirectChatRootActive })
    if (target !== null) {
      window.location.replace(target)
      return true
    }
  }
  minimize?.()
  return false
}

/**
 * Android hardware/gesture Back: close an open sheet/dialog first, then run the active screen's back action
 * (e.g. chat conversation -> session list), then structural parent route, and only from Today minimize the app.
 */
export function installBackButton() {
  const app = cap('App')
  if (!app?.addListener) return
  void app.addListener('backButton', () => {
    dispatchBackAction(() => { void app.minimizeApp?.() })
  })
}

/** Desktop (Electron) & Mobile (Capacitor): listen for incoming `anywhereai://` deep links. */
export function onNativeDeepLink(cb: (url: string) => void): () => void {
  if (window.aaNative?.onDeepLink) {
    return window.aaNative.onDeepLink((url) => {
      if (typeof url === 'string' && url.trim()) cb(url.trim())
    })
  }
  const app = cap('App')
  if (!app?.addListener) return () => {}
  let sub: Promise<{ remove: () => void }> | undefined
  try {
    sub = Promise.resolve(app.addListener('appUrlOpen', (e: { url?: string }) => {
      if (typeof e?.url === 'string' && e.url.trim()) cb(e.url.trim())
    }))
  } catch { return () => {} }
  return () => { void sub?.then((h) => h?.remove?.()).catch(() => {}) }
}

/** Desktop (Electron) & Mobile (Capacitor): read the URL that cold-launched the app, if any. */
export async function getNativeLaunchUrl(): Promise<string | null> {
  if (window.aaNative?.consumeDeepLink) {
    try {
      const u = await window.aaNative.consumeDeepLink()
      return typeof u === 'string' && u.trim() ? u.trim() : null
    } catch { return null }
  }
  const app = cap('App')
  if (!app?.getLaunchUrl) return null
  try {
    const r = await app.getLaunchUrl()
    return typeof r?.url === 'string' && r.url.trim() ? r.url.trim() : null
  } catch { return null }
}

/** Mobile (Capacitor): listen for app foreground/background state changes (`appStateChange`). */
export function onNativeAppState(cb: (active: boolean) => void): () => void {
  const app = cap('App')
  if (!app?.addListener) return () => {}
  let sub: Promise<{ remove: () => void }> | undefined
  try {
    sub = Promise.resolve(app.addListener('appStateChange', (e: { isActive?: boolean }) => {
      if (typeof e?.isActive === 'boolean') cb(e.isActive)
    }))
  } catch { return () => {} }
  return () => { void sub?.then((h) => h?.remove?.()).catch(() => {}) }
}

/** Mobile (Capacitor): optional native network transition listener (`@capacitor/network` when bundled). */
export function onNativeNetworkChange(cb: (status: { connected: boolean; connectionType?: string }) => void): () => void {
  const net = cap('Network')
  if (!net?.addListener) return () => {}
  let sub: Promise<{ remove: () => void }> | undefined
  try {
    sub = Promise.resolve(net.addListener('networkStatusChange', (e: { connected?: boolean; connectionType?: string }) => {
      if (typeof e?.connected === 'boolean') {
        cb({
          connected: e.connected,
          ...(typeof e.connectionType === 'string' && e.connectionType ? { connectionType: e.connectionType } : {}),
        })
      }
    }))
  } catch { return () => {} }
  return () => { void sub?.then((h) => h?.remove?.()).catch(() => {}) }
}
