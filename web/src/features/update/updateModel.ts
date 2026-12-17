/**
 * Pure cross-platform update model, semver comparator, paced reminder cadence state machine,
 * release-notes parser, and Electron `window.aaUpdater` bridge types.
 * Zero React dependencies so Node tests can verify every branch deterministically.
 */

export type UpdatePhase =
  | 'idle'
  | 'checking'
  | 'up-to-date'
  | 'available'
  | 'downloading'
  | 'verifying'
  | 'downloaded'
  | 'installing'
  | 'error'

export type UpdateMode = 'in-app' | 'remind'
export type UpdateInstallKind = 'swap' | 'installer' | 'apk' | null

export type WebHotUpdatePhase =
  | 'idle'
  | 'available'
  | 'downloading'
  | 'verifying'
  | 'staged'
  | 'applying'
  | 'applied'
  | 'rolled-back'
  | 'error'

export interface WebHotUpdateState {
  phase: WebHotUpdatePhase
  nativeVersion: string
  activeWebVersion: string
  stagedVersion?: string | null
  usingHotBundle: boolean
  pendingConfirm: boolean
  pendingReload?: boolean
  backgroundDownloading?: boolean
  webOnly?: boolean
  available: boolean
  availableVersion: string | null
  minNativeVersion: string | null
  downloadSize: number
  unavailableReason: string | null
  progress: UpdateProgress | null
  error: UpdateError | null
  lastAppliedAt: number | null
  lastRollbackReason: string | null
}

export interface UpdateProgress {
  percent: number
  receivedBytes: number
  totalBytes: number
  bytesPerSecond: number
  source?: string
}

export interface UpdateError {
  code: string
  message: string
  detail?: string
}

export interface JustUpdatedNotice {
  fromVersion: string
  toVersion: string
  completedAt: number
  serverUpgrade?: {
    triggered: boolean
    fromVersion: string | null
    toVersion: string | null
  } | null
}

export interface ReminderState {
  skippedVersion: string | null
  snoozeUntil: number
  snoozeCount: number
  shouldPrompt: boolean
  isSkipped?: boolean
}

export interface ServerAssetRef {
  filename: string
  url: string
  size?: number
  sha256?: string | null
}

export interface ServerReleaseManifest {
  version: string
  tag: string
  releaseNotes?: string
  releaseUrl?: string
  migrationCount?: number | null
  latestMigration?: string | null
  assets?: Partial<Record<'linux-x64' | 'linux-arm64', ServerAssetRef>>
  upgradeScript?: ServerAssetRef | null
}

export interface UpdaterState {
  phase: UpdatePhase
  currentVersion: string
  platform: string
  arch: string
  platformKey: string
  mode: UpdateMode
  canInstallInApp: boolean
  installKind?: UpdateInstallKind
  inAppUnavailableReason: string | null
  backgroundDownloading?: boolean
  autoDownloadEnabled?: boolean
  needsInstallPermission?: boolean
  mirrorPrefix?: string
  latestVersion: string | null
  tag: string | null
  publishedAt: string | null
  releaseNotes: string
  releaseUrl: string
  downloadUrl: string | null
  downloadFilename: string | null
  downloadSize: number
  downloadSha256: string | null
  checkedAt: number | null
  progress: UpdateProgress | null
  error: UpdateError | null
  justUpdated: JustUpdatedNotice | null
  reminder: ReminderState
  serverManifest: ServerReleaseManifest | null
  webHotUpdate?: WebHotUpdateState | null
}

export type ServerAutoUpgradePhase =
  | 'idle'
  | 'inspecting'
  | 'upgrading'
  | 'done'
  | 'needs_auth'
  | 'needs_force'
  | 'error'

export interface ServerAutoUpgradeState {
  phase: ServerAutoUpgradePhase
  fromVersion: string | null
  toVersion: string | null
  target: string | null
  progress: ServerUpgradeProgressEvent | null
  result: ServerUpgradeResult | null
  error: UpdateError | null
  activeSessionsCount: number
  alreadyUpToDate: boolean
  updatedAt: number | null
}

export interface ServerAutoUpgradeOutcome {
  ok: boolean
  skipped?: boolean
  reason?: string
  canceled?: boolean
  inProgress?: boolean
  alreadyUpToDate?: boolean
  needsAuth?: boolean
  needsForce?: boolean
  activeSessionsCount?: number
  fromVersion?: string | null
  toVersion?: string | null
  code?: string
  result?: ServerUpgradeResult | null
  state?: ServerAutoUpgradeState
}

export type ServerSelfUpgradePhase = 'idle' | 'staging' | 'staged' | 'applying' | 'done' | 'error'

export interface ServerSelfUpgradeInfo {
  supported: boolean
  phase: ServerSelfUpgradePhase
  currentVersion: string
  targetVersion: string | null
  stagedVersion: string | null
  staged: {
    version: string
    sha256: string | null
    hasMigrations: boolean
    newMigrationsCount: number
    stagedAt: string | null
  } | null
  progress: {
    phase: string
    percent: number
    message: string
  } | null
  lastResult: ServerUpgradeResult | null
  error: UpdateError | null
  activeSessionsCount: number
  updatedAt: number | null
}

export interface RemoteServerUpdateSummary {
  mode: 'local' | 'remote' | null
  connected: boolean
  serverUrl: string | null
  currentVersion: string | null
  latestVersion: string | null
  canAutoSsh: boolean
  autoSshLabel: string | null
  autoSshReason: string | null
  selfUpgrade?: ServerSelfUpgradeInfo | null
  autoState: ServerAutoUpgradeState
}

export interface ServerUpgradeContext {
  mode: 'local' | 'remote' | null
  connected: boolean
  serverUrl: string | null
  managedServer: {
    authMode?: 'alias' | 'keyFile' | 'keyPaste' | 'password'
    sshAlias?: string
    host?: string
    user?: string
    port?: number
    keyPath?: string
    url?: string
  } | null
  sshHosts: Array<{ alias: string; hostName: string; user?: string; port?: number; identityFile?: string }>
  sshKeys: string[]
  latestServerRelease: ServerReleaseManifest | null
  latestVersion: string | null
  upgrading: boolean
  canAutoSsh?: boolean
  autoSshLabel?: string | null
  autoSshReason?: string | null
  autoState?: ServerAutoUpgradeState | null
}

export interface ServerInspectResult {
  ok: true
  target: string
  installed: boolean
  os: string
  arch: string
  serverArch: 'linux-x64' | 'linux-arm64'
  serviceManager: 'systemd' | 'supervisor'
  currentVersion: string | null
  latestVersion: string | null
  tag: string | null
  releaseNotes: string
  releaseUrl: string
  updateAvailable: boolean
  alreadyUpToDate: boolean
  dbMode: 'embedded' | 'external' | 'none'
  diskFreeMb: number
  pgDataMb: number
  activeSessionsCount: number
  backupCount: number
  coreStatus: string
  chiefStatus: string
  hasChief: boolean
  healthOk: boolean
  currentMigrations: number
  targetMigrationCount: number | null
  hasNewMigrations: boolean
  bundleAsset: ServerAssetRef | null
}

export interface ServerUpgradeProgressEvent {
  phase: 'preflight' | 'download' | 'backup' | 'switch' | 'verify' | 'rollback' | 'done' | 'error' | 'log'
  percent: number
  message: string
}

export interface ServerUpgradeResult {
  ok: boolean
  fromVersion?: string
  toVersion?: string
  backedUp?: boolean
  backupPath?: string
  dbMode?: string
  hasMigrations?: boolean
  newMigrationsCount?: number
  serviceManager?: string
  chiefStatus?: string
  code?: string
  message?: string
  detail?: string
  rolledBack?: boolean
  rollbackHealthy?: boolean
  restoredVersion?: string
  logTail?: string
}

export type UpdaterIpcResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: { code: string; message: string; detail?: string } }

export interface ElectronUpdaterBridge {
  getState(): Promise<UpdaterIpcResult<UpdaterState>>
  check(opts?: { silent?: boolean; mirrorPrefix?: string }): Promise<UpdaterIpcResult<UpdaterState>>
  download(opts?: { mirrorPrefix?: string }): Promise<UpdaterIpcResult<UpdaterState>>
  cancelDownload(): Promise<UpdaterIpcResult<UpdaterState>>
  installAndRestart(opts?: {
    serverUpgrade?: {
      triggered: boolean
      fromVersion?: string | null
      toVersion?: string | null
    }
  }): Promise<UpdaterIpcResult<UpdaterState>>
  setMirrorPrefix?(mirrorPrefix: string): Promise<UpdaterIpcResult<UpdaterState>>
  setAutoDownload?(enabled: boolean): Promise<UpdaterIpcResult<UpdaterState>>
  applyWebHotUpdate?(opts?: { mirrorPrefix?: string; deferReload?: boolean }): Promise<UpdaterIpcResult<UpdaterState>>
  reloadWebBundle?(): Promise<UpdaterIpcResult<UpdaterState>>
  cancelWebHotUpdate?(): Promise<UpdaterIpcResult<UpdaterState>>
  confirmWebBundle?(): Promise<UpdaterIpcResult<UpdaterState>>
  rollbackWebHotUpdate?(): Promise<UpdaterIpcResult<UpdaterState>>
  dismissReminder(opts?: { action?: 'later' | 'skip' }): Promise<UpdaterIpcResult<UpdaterState>>
  clearJustUpdated(): Promise<UpdaterIpcResult<UpdaterState>>
  openDownload(opts?: { preferReleasePage?: boolean }): Promise<UpdaterIpcResult<{ opened: boolean; url: string | null }>>
  onState(cb: (state: UpdaterState) => void): () => void
  getServerContext(): Promise<UpdaterIpcResult<ServerUpgradeContext>>
  inspectServer(input?: Record<string, unknown>): Promise<UpdaterIpcResult<ServerInspectResult>>
  upgradeServer(input: Record<string, unknown>): Promise<UpdaterIpcResult<ServerUpgradeResult>>
  autoUpgradeServer?(input?: { force?: boolean; mirrorPrefix?: string }): Promise<UpdaterIpcResult<ServerAutoUpgradeOutcome>>
  getServerAutoState?(): Promise<UpdaterIpcResult<ServerAutoUpgradeState>>
  resetServerAutoState?(): Promise<UpdaterIpcResult<ServerAutoUpgradeState>>
  cancelServerUpgrade(): Promise<UpdaterIpcResult<{ canceled: boolean }>>
  onServerProgress(cb: (ev: ServerUpgradeProgressEvent) => void): () => void
  onServerAutoState?(cb: (state: ServerAutoUpgradeState) => void): () => void
}

declare global {
  interface Window {
    aaUpdater?: ElectronUpdaterBridge
  }
}

export const GITHUB_REPO = 'Fanzy27/AnywhereAI'
export const DEFAULT_RELEASES_PAGE_URL = `https://github.com/${GITHUB_REPO}/releases/latest`
export const DEFAULT_MANIFEST_URL = `https://github.com/${GITHUB_REPO}/releases/latest/download/update-manifest.json`
export const DEFAULT_GH_API_URL = `https://api.github.com/repos/${GITHUB_REPO}/releases/latest`
export const DEFAULT_MIRROR_FALLBACKS = ['https://ghfast.top/', 'https://gh-proxy.com/'] as const
export const DEFAULT_SERVER_UPGRADE_CMD = `curl -fsSL https://github.com/${GITHUB_REPO}/releases/latest/download/upgrade-server.sh | sudo bash`

/** Rhythmic, non-nagging backoff cadence for remind-only platforms: 24h → 72h → 7d. */
export const REMINDER_BACKOFF_MS = [
  24 * 60 * 60 * 1000,
  72 * 60 * 60 * 1000,
  7 * 24 * 60 * 60 * 1000,
] as const

export interface ReminderPrefs {
  skippedVersion?: string | null
  snoozeUntil?: number
  snoozeCount?: number
  lastSnoozedVersion?: string | null
}

export interface ParsedSemver {
  major: number
  minor: number
  patch: number
  prerelease: Array<number | string>
  raw: string
}

export function parseSemver(raw: string | null | undefined): ParsedSemver | null {
  const s = String(raw ?? '').trim().replace(/^v/i, '')
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(s)
  if (!m) return null
  const prerelease = m[4]
    ? m[4].split('.').map((p) => (/^\d+$/.test(p) ? Number(p) : p))
    : []
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease,
    raw: `${Number(m[1])}.${Number(m[2])}.${Number(m[3])}${m[4] ? '-' + m[4] : ''}`,
  }
}

export function compareSemver(aRaw: string | null | undefined, bRaw: string | null | undefined): number {
  const a = parseSemver(aRaw)
  const b = parseSemver(bRaw)
  if (!a || !b) return 0
  if (a.major !== b.major) return a.major > b.major ? 1 : -1
  if (a.minor !== b.minor) return a.minor > b.minor ? 1 : -1
  if (a.patch !== b.patch) return a.patch > b.patch ? 1 : -1
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0
  if (a.prerelease.length === 0) return 1
  if (b.prerelease.length === 0) return -1
  const len = Math.max(a.prerelease.length, b.prerelease.length)
  for (let i = 0; i < len; i++) {
    const ai = a.prerelease[i]
    const bi = b.prerelease[i]
    if (ai === undefined) return -1
    if (bi === undefined) return 1
    if (ai === bi) continue
    const aNum = typeof ai === 'number'
    const bNum = typeof bi === 'number'
    if (aNum && bNum) return ai > bi ? 1 : -1
    if (aNum !== bNum) return aNum ? -1 : 1
    return String(ai).localeCompare(String(bi)) > 0 ? 1 : -1
  }
  return 0
}

export function isNewerVersion(candidate: string | null | undefined, current: string | null | undefined): boolean {
  const c = parseSemver(candidate)
  const cur = parseSemver(current)
  if (!c || !cur) return false
  return compareSemver(c.raw, cur.raw) > 0
}

export function isSafeHttpsUrl(rawUrl: unknown): boolean {
  if (typeof rawUrl !== 'string') return false
  const trimmed = rawUrl.trim()
  if (!trimmed || trimmed.length > 2048 || /[\s\r\n\0-\x1f\x7f]/.test(trimmed)) return false
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'https:') return false
    if (parsed.username || parsed.password) return false
    return Boolean(parsed.hostname)
  } catch {
    return false
  }
}

/**
 * Safely POSIX-single-quote an HTTPS download URL for copyable shell commands (e.g. `.deb`).
 * Returns `null` if the URL fails HTTPS validation or contains unsafe control characters.
 */
export function quotePosixShellUrl(rawUrl: unknown): string | null {
  if (!isSafeHttpsUrl(rawUrl)) return null
  const trimmed = String(rawUrl).trim()
  return `'${trimmed.replace(/'/g, "'\\''")}'`
}

export function evaluateReminderCadence(
  prefs: ReminderPrefs | null | undefined,
  latestVersion: string | null | undefined,
  currentVersion: string | null | undefined,
  nowMs = Date.now(),
): ReminderState {
  const skippedVersion = typeof prefs?.skippedVersion === 'string' && prefs.skippedVersion ? prefs.skippedVersion : null
  const snoozeUntil = typeof prefs?.snoozeUntil === 'number' && Number.isFinite(prefs.snoozeUntil) ? prefs.snoozeUntil : 0
  const snoozeCount = typeof prefs?.snoozeCount === 'number' && Number.isFinite(prefs.snoozeCount) ? Math.max(0, Math.floor(prefs.snoozeCount)) : 0
  const lastSnoozedVersion = typeof prefs?.lastSnoozedVersion === 'string' && prefs.lastSnoozedVersion ? prefs.lastSnoozedVersion : null

  if (!latestVersion || !isNewerVersion(latestVersion, currentVersion)) {
    return { skippedVersion, snoozeUntil: 0, snoozeCount: 0, shouldPrompt: false, isSkipped: false }
  }
  const parsedSkipped = skippedVersion ? parseSemver(skippedVersion) : null
  const isSkipped = Boolean(parsedSkipped && compareSemver(latestVersion, parsedSkipped.raw) <= 0)
  if (isSkipped) {
    return { skippedVersion, snoozeUntil, snoozeCount, shouldPrompt: false, isSkipped: true }
  }
  // Scope active snooze window to the version that was snoozed so a newer release prompts promptly.
  const snoozeApplies = !lastSnoozedVersion || lastSnoozedVersion === latestVersion
  return {
    skippedVersion,
    snoozeUntil: snoozeApplies ? snoozeUntil : 0,
    snoozeCount: snoozeApplies ? snoozeCount : 0,
    shouldPrompt: !snoozeApplies || snoozeUntil <= nowMs,
    isSkipped: false,
  }
}

export function nextSnoozePrefs(
  prev: ReminderPrefs | null | undefined,
  action: 'later' | 'skip',
  latestVersion: string | null | undefined,
  nowMs = Date.now(),
): ReminderPrefs {
  const base = prev ?? {}
  if (action === 'skip' && latestVersion) {
    return { ...base, skippedVersion: latestVersion, snoozeUntil: 0 }
  }
  const sameVersion = base.lastSnoozedVersion === latestVersion
  const count = sameVersion ? (Number(base.snoozeCount) || 0) + 1 : 1
  const idx = Math.min(count - 1, REMINDER_BACKOFF_MS.length - 1)
  return {
    ...base,
    snoozeCount: count,
    snoozeUntil: nowMs + REMINDER_BACKOFF_MS[idx]!,
    lastSnoozedVersion: latestVersion ?? base.lastSnoozedVersion ?? null,
  }
}

export interface NormalizedClientRelease {
  version: string
  tag: string
  publishedAt: string | null
  releaseNotes: string
  releaseUrl: string
  downloadUrl: string
  downloadFilename: string | null
  downloadSize: number
  downloadSha256: string | null
  strategy: UpdateMode
  installKind: UpdateInstallKind
}

export function extractReleaseNotes(markdown: string, maxChars = 8_000): string {
  const raw = String(markdown || '').replace(/\r\n/g, '\n').trim()
  if (!raw) return ''
  const cutRe = /\n---\s*\n+###\s+(?:Downloads|安装包下载|1-Line)/i
  const m = cutRe.exec(raw)
  const trimmed = (m ? raw.slice(0, m.index) : raw).trim()
  return trimmed.length > maxChars ? `${trimmed.slice(0, maxChars).trimEnd()}\n…` : trimmed
}

export function normalizeClientRelease(raw: unknown, platformKey: string): NormalizedClientRelease | null {
  if (!raw || typeof raw !== 'object') return null
  const obj = raw as Record<string, unknown>

  // Format 1: update-manifest.json
  if (obj.schemaVersion === 1 && typeof obj.version === 'string' && obj.platforms && typeof obj.platforms === 'object' && !Array.isArray(obj.platforms)) {
    const parsed = parseSemver(obj.version)
    if (!parsed) return null
    const platforms = obj.platforms as Record<string, Record<string, unknown> | undefined>
    const asset = platforms[platformKey]
    const releaseUrl = isSafeHttpsUrl(obj.releaseUrl) ? String(obj.releaseUrl).trim() : DEFAULT_RELEASES_PAGE_URL
    const downloadUrl = isSafeHttpsUrl(asset?.url) ? String(asset?.url).trim() : releaseUrl
    const sha256 = typeof asset?.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(asset.sha256)
      ? asset.sha256.toLowerCase()
      : null
    const strategy: UpdateMode = asset?.strategy === 'in-app' ? 'in-app' : 'remind'
    const rawKind = asset?.installKind
    const installKind: UpdateInstallKind =
      rawKind === 'swap' || rawKind === 'installer' || rawKind === 'apk' ? rawKind : null
    return {
      version: parsed.raw,
      tag: typeof obj.tag === 'string' && obj.tag ? obj.tag : `v${parsed.raw}`,
      publishedAt: typeof obj.publishedAt === 'string' ? obj.publishedAt : null,
      releaseNotes: extractReleaseNotes(typeof obj.releaseNotes === 'string' ? obj.releaseNotes : ''),
      releaseUrl,
      downloadUrl,
      downloadFilename: typeof asset?.filename === 'string' ? asset.filename : null,
      downloadSize: typeof asset?.size === 'number' ? asset.size : 0,
      downloadSha256: sha256,
      strategy,
      installKind,
    }
  }

  // Format 2: GitHub Releases API JSON
  if (typeof obj.tag_name === 'string' && Array.isArray(obj.assets)) {
    const parsed = parseSemver(obj.tag_name)
    if (!parsed) return null
    const releaseUrl = isSafeHttpsUrl(obj.html_url) ? String(obj.html_url).trim() : DEFAULT_RELEASES_PAGE_URL
    const assets = obj.assets as Array<{ name?: string; browser_download_url?: string; size?: number }>
    const wantedName =
      platformKey === 'android'
        ? 'AnywhereAI-android.apk'
        : platformKey === 'win32-x64'
          ? 'AnywhereAI-win-x64.exe'
          : platformKey === 'linux-x64-deb'
            ? 'AnywhereAI-linux-x64.deb'
            : null
    const matched = wantedName ? assets.find((a) => a?.name === wantedName && isSafeHttpsUrl(a.browser_download_url)) : undefined
    return {
      version: parsed.raw,
      tag: obj.tag_name,
      publishedAt: typeof obj.published_at === 'string' ? obj.published_at : null,
      releaseNotes: extractReleaseNotes(typeof obj.body === 'string' ? obj.body : ''),
      releaseUrl,
      downloadUrl: matched?.browser_download_url?.trim() || releaseUrl,
      downloadFilename: matched?.name || null,
      downloadSize: typeof matched?.size === 'number' ? matched.size : 0,
      downloadSha256: null,
      strategy: 'remind',
      installKind: null,
    }
  }

  return null
}

export type ReleaseNoteBlock =
  | { kind: 'heading'; text: string }
  | { kind: 'bullet'; lead?: string; text: string }
  | { kind: 'paragraph'; text: string }

/** Safe, dependency-free release-notes markdown parser (zero HTML injection). */
export function parseReleaseNotesBlocks(markdown: string): ReleaseNoteBlock[] {
  const lines = String(markdown || '').replace(/\r\n/g, '\n').split('\n')
  const blocks: ReleaseNoteBlock[] = []
  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line || /^---+$/.test(line)) continue
    // Strip markdown links `[label](url)` -> `label` cleanly
    const cleanText = (s: string) =>
      s
        .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '$1')
        .replace(/`([^`]+)`/g, '$1')
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .trim()
    const h = /^#{1,4}\s+(.+)$/.exec(line)
    if (h) {
      const txt = cleanText(h[1]!)
      if (txt) blocks.push({ kind: 'heading', text: txt })
      continue
    }
    const b = /^[-*]\s+(.+)$/.exec(line)
    if (b) {
      const rawItem = b[1]!.trim()
      const boldLead = /^\*\*([^*]+)\*\*\s*[:：—-]*\s*(.*)$/.exec(rawItem)
      if (boldLead && boldLead[1]) {
        blocks.push({ kind: 'bullet', lead: cleanText(boldLead[1]), text: cleanText(boldLead[2] || '') })
      } else {
        blocks.push({ kind: 'bullet', text: cleanText(rawItem) })
      }
      continue
    }
    const p = cleanText(line)
    if (p) blocks.push({ kind: 'paragraph', text: p })
  }
  return blocks
}

export function extractCompactReleaseHighlights(
  blocks: ReleaseNoteBlock[],
  maxItems = 3,
): { highlights: Array<{ lead?: string; text: string }>; totalCount: number; hasMore: boolean } {
  const items: Array<{ lead?: string; text: string }> = []
  for (const b of blocks) {
    if (b.kind === 'bullet') {
      items.push({ lead: b.lead, text: b.text })
    } else if (b.kind === 'paragraph' && b.text) {
      items.push({ text: b.text })
    }
  }
  return {
    highlights: items.slice(0, maxItems),
    totalCount: items.length,
    hasMore: items.length > maxItems || blocks.some((b) => b.kind === 'heading'),
  }
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function formatSpeed(bytesPerSecond: number): string {
  if (!Number.isFinite(bytesPerSecond) || bytesPerSecond <= 0) return ''
  return `${formatBytes(bytesPerSecond)}/s`
}

export function makeIdleServerAutoState(): ServerAutoUpgradeState {
  return {
    phase: 'idle',
    fromVersion: null,
    toVersion: null,
    target: null,
    progress: null,
    result: null,
    error: null,
    activeSessionsCount: 0,
    alreadyUpToDate: false,
    updatedAt: null,
  }
}

const NEEDS_AUTH_SERVER_ERROR_CODES = new Set([
  'E_SSH_AUTH',
  'E_SSH_SUDO',
  'E_SSH_CONFIG_REQUIRED',
  'E_SSH_KEY_MISSING',
  'E_SSH_KEY_PERMS',
  'E_SSH_KEY_FORMAT',
  'E_SSH_KEY_UNREADABLE',
  'E_SSH_PASSWORD_REQUIRED',
])

export function isNeedsAuthServerErrorCode(code: string | null | undefined): boolean {
  return typeof code === 'string' && NEEDS_AUTH_SERVER_ERROR_CODES.has(code)
}

export function isLoopbackHostname(host: string | null | undefined): boolean {
  const h = String(host ?? '').trim().replace(/^\[|\]$/g, '').toLowerCase()
  return h === '127.0.0.1' || h === 'localhost' || h === '::1'
}

export function extractHostnameSafe(raw: string | null | undefined): string | null {
  const s = String(raw ?? '').trim()
  if (!s) return null
  try {
    let candidate = s
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) {
      if (!candidate.startsWith('[') && (candidate.match(/:/g) || []).length >= 2 && !candidate.includes('/')) {
        candidate = `https://[${candidate}]`
      } else {
        candidate = `https://${candidate}`
      }
    }
    const h = new URL(candidate).hostname.replace(/^\[|\]$/g, '').trim().toLowerCase()
    return h || null
  } catch {
    return null
  }
}

export function managedServerMatchesUrl(
  ms: ServerUpgradeContext['managedServer'],
  serverUrl: string | null | undefined,
  sshHosts: ServerUpgradeContext['sshHosts'] = [],
): boolean {
  const activeHost = extractHostnameSafe(serverUrl)
  if (!ms || !activeHost || isLoopbackHostname(activeHost)) return false
  const managedUrlHost = extractHostnameSafe(ms.url)
  const managedHost = extractHostnameSafe(ms.host)
  if (managedUrlHost && !isLoopbackHostname(managedUrlHost)) {
    return managedUrlHost === activeHost
  }
  if (managedHost && !isLoopbackHostname(managedHost)) {
    return managedHost === activeHost
  }
  if (ms.authMode === 'alias' && ms.sshAlias?.trim()) {
    const aliasName = ms.sshAlias.trim().toLowerCase()
    const entry = (Array.isArray(sshHosts) ? sshHosts : []).find(
      (h) => h.alias.trim().toLowerCase() === aliasName,
    )
    return Boolean(entry && extractHostnameSafe(entry.hostName) === activeHost)
  }
  return false
}

export interface AutoSshCandidate {
  ready: boolean
  source: 'managed' | 'ssh-config' | null
  reason: 'password_required' | 'no_ssh_config' | null
  input: Record<string, unknown> | null
  label: string | null
}

/**
 * Pure mirror of main-process SSH target resolution (used as fallback when running
 * a hot-updated Web UI inside an older native Electron shell that lacks `autoUpgradeServer`).
 */
export function resolveClientAutoSshCandidate(ctx: Pick<ServerUpgradeContext, 'managedServer' | 'serverUrl' | 'sshHosts'> | null | undefined): AutoSshCandidate {
  const activeHost = extractHostnameSafe(ctx?.serverUrl)
  if (!activeHost || isLoopbackHostname(activeHost)) {
    return { ready: false, source: null, reason: 'no_ssh_config', input: null, label: null }
  }
  const hostsList = Array.isArray(ctx?.sshHosts) ? ctx.sshHosts : []
  const ms = ctx?.managedServer || null

  const findSshConfigMatch = (targetHost: string | null) => {
    if (!targetHost) return null
    const want = targetHost.trim().toLowerCase()
    return (
      hostsList.find((h) => extractHostnameSafe(h?.hostName) === want) ||
      hostsList.find((h) => typeof h?.alias === 'string' && h.alias.trim().toLowerCase() === want) ||
      null
    )
  }

  const managedMatchesActive = managedServerMatchesUrl(ms, ctx?.serverUrl, hostsList)

  if (managedMatchesActive && ms) {
    if (ms.authMode === 'alias' && ms.sshAlias?.trim()) {
      const alias = ms.sshAlias.trim()
      return { ready: true, source: 'managed', reason: null, input: { authMode: 'alias', sshAlias: alias }, label: alias }
    }
    if ((ms.authMode === 'keyFile' || (!ms.authMode && ms.keyPath)) && ms.host?.trim() && ms.keyPath?.trim()) {
      const host = ms.host.trim()
      const user = ms.user?.trim() || 'root'
      const port = ms.port && ms.port > 0 ? Math.floor(ms.port) : 22
      return {
        ready: true,
        source: 'managed',
        reason: null,
        input: { authMode: 'keyFile', host, user, port, keyPath: ms.keyPath.trim() },
        label: `${user}@${host}`,
      }
    }
    const fallbackMatch = findSshConfigMatch(activeHost || extractHostnameSafe(ms.host))
    if (fallbackMatch?.alias) {
      const alias = fallbackMatch.alias.trim()
      return { ready: true, source: 'ssh-config', reason: null, input: { authMode: 'alias', sshAlias: alias }, label: alias }
    }
    return {
      ready: false,
      source: 'managed',
      reason: ms.authMode === 'password' ? 'password_required' : 'no_ssh_config',
      input: null,
      label: ms.host ? `${ms.user || 'root'}@${ms.host}` : activeHost,
    }
  }

  const configMatch = findSshConfigMatch(activeHost)
  if (configMatch?.alias) {
    const alias = configMatch.alias.trim()
    return { ready: true, source: 'ssh-config', reason: null, input: { authMode: 'alias', sshAlias: alias }, label: alias }
  }

  return { ready: false, source: null, reason: 'no_ssh_config', input: null, label: activeHost }
}

export function isServerUpgradeBusy(autoState: ServerAutoUpgradeState | null | undefined): boolean {
  return autoState?.phase === 'inspecting' || autoState?.phase === 'upgrading'
}

export function resolveEffectiveServerVersion(server: RemoteServerUpdateSummary | null | undefined): string | null {
  if (!server) return null
  const isRemoteConnected = server.mode === 'remote' && server.connected
  const doneVer = isRemoteConnected && server.autoState?.phase === 'done' ? server.autoState.toVersion : null
  const liveVer = server.currentVersion && parseSemver(server.currentVersion)
    ? server.currentVersion
    : (server.selfUpgrade?.currentVersion && parseSemver(server.selfUpgrade.currentVersion) ? server.selfUpgrade.currentVersion : null)
  if (doneVer && parseSemver(doneVer)) {
    if (!liveVer) return doneVer
    return compareSemver(doneVer, liveVer) >= 0 ? doneVer : liveVer
  }
  return liveVer
}

export function reconcileServerSelfUpgrade(
  liveVersion: string | null | undefined,
  liveSelfUpgrade: ServerSelfUpgradeInfo | null | undefined,
  prevSelfUpgrade: ServerSelfUpgradeInfo | null | undefined,
  reset = false,
  latestReleaseVersion?: string | null,
): ServerSelfUpgradeInfo | null {
  if (reset) return null
  const base = liveSelfUpgrade ?? prevSelfUpgrade ?? null
  if (!base) return null
  const parsedLive = liveVersion ? parseSemver(liveVersion) : null
  const parsedBaseCur = base.currentVersion ? parseSemver(base.currentVersion) : null
  const effectiveVer = parsedLive?.raw ?? parsedBaseCur?.raw ?? null
  if (!effectiveVer) return base

  const rawTarget = base.targetVersion || latestReleaseVersion || null
  const parsedTarget = rawTarget ? parseSemver(rawTarget) : null
  const rawStaged = base.stagedVersion || base.staged?.version || null
  const parsedStaged = rawStaged ? parseSemver(rawStaged) : null
  const targetSatisfied = Boolean(parsedTarget && compareSemver(effectiveVer, parsedTarget.raw) >= 0)
  const stagedSatisfied = Boolean(parsedStaged && compareSemver(effectiveVer, parsedStaged.raw) >= 0)

  if (base.phase === 'applying' && targetSatisfied) {
    return {
      ...base,
      currentVersion: effectiveVer,
      phase: 'done',
      stagedVersion: null,
      staged: null,
      error: null,
      progress: { phase: 'done', percent: 100, message: '' },
      lastResult: base.lastResult?.ok === true ? base.lastResult : { ok: true, toVersion: effectiveVer },
    }
  }
  if ((base.phase === 'staged' || base.phase === 'staging') && (stagedSatisfied || (!parsedStaged && targetSatisfied))) {
    return {
      ...base,
      currentVersion: effectiveVer,
      phase: 'idle',
      stagedVersion: null,
      staged: null,
      progress: null,
    }
  }
  if (base.phase === 'error' && targetSatisfied) {
    return {
      ...base,
      currentVersion: effectiveVer,
      phase: 'idle',
      error: null,
      progress: null,
    }
  }
  if (parsedLive && base.currentVersion !== parsedLive.raw) {
    return { ...base, currentVersion: parsedLive.raw }
  }
  return base
}

export function isSelfUpgradeApplyingActive(
  server: RemoteServerUpdateSummary | null | undefined,
  latestReleaseVersion?: string | null,
): boolean {
  if (!server || server.mode !== 'remote' || !server.connected) return false
  const su = server.selfUpgrade
  if (!su?.supported || su.phase !== 'applying') return false
  const target = su.targetVersion || server.latestVersion || latestReleaseVersion || null
  const current = resolveEffectiveServerVersion(server)
  if (current && target && parseSemver(current) && parseSemver(target) && compareSemver(current, target) >= 0) {
    return false
  }
  return true
}

export function isSelfUpgradeDoneForTarget(
  liveVersion: string | null | undefined,
  su: ServerSelfUpgradeInfo | null | undefined,
  targetVersion: string | null | undefined,
  fromVersion?: string | null,
): boolean {
  const parsedLive = liveVersion ? parseSemver(liveVersion) : null
  const parsedTarget = targetVersion ? parseSemver(targetVersion) : null
  if (parsedLive && parsedTarget && compareSemver(parsedLive.raw, parsedTarget.raw) >= 0) {
    return true
  }
  if (su?.phase === 'done' && su.lastResult?.ok === true) {
    const parsedDone = su.lastResult.toVersion ? parseSemver(su.lastResult.toVersion) : null
    if (!parsedTarget) return true
    if (parsedDone && compareSemver(parsedDone.raw, parsedTarget.raw) >= 0) {
      return true
    }
  }
  if (!parsedTarget && parsedLive && fromVersion && parseSemver(fromVersion)) {
    return compareSemver(parsedLive.raw, fromVersion) > 0
  }
  return false
}

export function isRemoteServerOutdated(
  server: RemoteServerUpdateSummary | null | undefined,
  latestReleaseVersion?: string | null,
): boolean {
  if (!server || server.mode !== 'remote' || !server.connected) return false
  const target = server.latestVersion || latestReleaseVersion || null
  const current = resolveEffectiveServerVersion(server)
  if (!target || !current) return false
  return isNewerVersion(target, current)
}

export function shouldOfferLinkedServerUpgrade(
  server: RemoteServerUpdateSummary | null | undefined,
  latestReleaseVersion?: string | null,
): boolean {
  if (!server || server.mode !== 'remote' || !server.connected) return false
  const target = server.latestVersion || latestReleaseVersion || null
  if (!target || !parseSemver(target)) return false
  const effectiveCurrent = resolveEffectiveServerVersion(server)
  if (effectiveCurrent) {
    return isNewerVersion(target, effectiveCurrent)
  }
  // Connected remote server did not report a semver version (e.g. older server release): still offer linked SSH upgrade
  // unless we already confirmed it's done in this session.
  return server.autoState?.phase !== 'done'
}

export interface CombinedUpdateStatus {
  webOnlySatisfied: boolean
  nativeHasNewer: boolean
  hotAvailable: boolean
  hotStaged: boolean
  hotBusy: boolean
  preferHotPath: boolean
  clientReady: boolean
  latestServerVersion: string | null
  effectiveServerVersion: string | null
  serverOutdated: boolean
  serverUpToDate: boolean
  serverOfferLinked: boolean
  serverSelfUpgradeSupported: boolean
  serverStaged: boolean
  serverStaging: boolean
  serverApplying: boolean
  serverSelfError: boolean
  serverError: boolean
  canAutoUpgradeServer: boolean
  serverBusy: boolean
  serverNeedsAction: boolean
  serverDone: boolean
  serverOnlyUpdate: boolean
  restartBlockedByServer: boolean
}

export function deriveCombinedUpdateStatus(
  st: Pick<UpdaterState, 'phase' | 'latestVersion' | 'currentVersion' | 'webHotUpdate'> & {
    canInstallInApp?: boolean
    serverManifest?: UpdaterState['serverManifest']
  },
  server?: RemoteServerUpdateSummary | null,
): CombinedUpdateStatus {
  const webHot = st.webHotUpdate || null
  const webOnlySatisfied = Boolean(
    webHot?.webOnly &&
      st.latestVersion &&
      webHot.activeWebVersion &&
      parseSemver(webHot.activeWebVersion) &&
      compareSemver(webHot.activeWebVersion, st.latestVersion) >= 0,
  )
  const nativeHasNewer = !webOnlySatisfied && Boolean(st.latestVersion && isNewerVersion(st.latestVersion, st.currentVersion))
  const hotAvailable = Boolean(webHot?.available)
  const hotStaged = webHot?.phase === 'staged' || Boolean(webHot?.pendingReload)
  const hotBusy = webHot?.phase === 'downloading' || webHot?.phase === 'verifying' || webHot?.phase === 'applying'
  // Avoid competing dual-CTA UX: prefer Web Hot-Update ONLY for web-only releases or when full in-app swap is unavailable.
  const preferHotPath = Boolean((hotAvailable || hotStaged || hotBusy) && (webHot?.webOnly === true || st.canInstallInApp === false))
  const clientReady = st.phase === 'downloaded' || (preferHotPath && hotStaged)

  const isRemoteConnected = Boolean(server?.mode === 'remote' && server?.connected)
  const latestServerVersion = server?.latestVersion || st.serverManifest?.version || st.latestVersion || null
  const effectiveServerVersion = resolveEffectiveServerVersion(server)
  const serverOutdated = isRemoteServerOutdated(server, latestServerVersion)
  const serverUpToDate = Boolean(
    isRemoteConnected &&
      latestServerVersion &&
      effectiveServerVersion &&
      !isNewerVersion(latestServerVersion, effectiveServerVersion),
  )
  const serverOfferLinked = shouldOfferLinkedServerUpgrade(server, latestServerVersion)
  const autoPhase = isRemoteConnected ? (server?.autoState?.phase ?? 'idle') : 'idle'
  const selfUpg = isRemoteConnected ? (server?.selfUpgrade ?? null) : null
  const serverSelfUpgradeSupported = Boolean(selfUpg?.supported)
  const serverStaged = Boolean(
    serverSelfUpgradeSupported &&
      selfUpg?.phase === 'staged' &&
      selfUpg?.stagedVersion &&
      parseSemver(selfUpg.stagedVersion) &&
      (!latestServerVersion || compareSemver(selfUpg.stagedVersion, latestServerVersion) >= 0) &&
      (!effectiveServerVersion || isNewerVersion(selfUpg.stagedVersion, effectiveServerVersion)),
  )
  const stagingTarget = selfUpg?.targetVersion || latestServerVersion || null
  const serverStaging = Boolean(
    serverSelfUpgradeSupported &&
      selfUpg?.phase === 'staging' &&
      !(effectiveServerVersion && stagingTarget && parseSemver(stagingTarget) && compareSemver(effectiveServerVersion, stagingTarget) >= 0),
  )
  const serverApplying = isSelfUpgradeApplyingActive(server, latestServerVersion)
  const serverSelfError = Boolean(serverSelfUpgradeSupported && selfUpg?.phase === 'error' && serverOutdated)
  const canAutoUpgradeServer = Boolean(isRemoteConnected && (serverSelfUpgradeSupported || server?.canAutoSsh))
  const sshServerBusy = isRemoteConnected && (autoPhase === 'inspecting' || autoPhase === 'upgrading')
  const serverBusy = sshServerBusy || serverApplying
  const serverError = isRemoteConnected && (autoPhase === 'error' || serverSelfError)
  const serverNeedsAction = isRemoteConnected && (autoPhase === 'needs_auth' || autoPhase === 'needs_force' || serverError)
  const serverDone = isRemoteConnected && autoPhase === 'done' && !serverOutdated && !serverApplying
  const serverOnlyUpdate = !nativeHasNewer && !hotAvailable && !hotStaged && !hotBusy && (serverOutdated || serverBusy || serverNeedsAction)

  return {
    webOnlySatisfied,
    nativeHasNewer,
    hotAvailable,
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
    serverError,
    canAutoUpgradeServer,
    serverBusy,
    serverNeedsAction,
    serverDone,
    serverOnlyUpdate,
    // Only local Desktop SSH upgrades block Desktop restart (quitting would kill SSH).
    // Remote self-upgrader daemon runs independently on the server and supports parallel restart!
    restartBlockedByServer: sshServerBusy,
  }
}

export function hasVisibleUpdateBadge(
  st: Pick<UpdaterState, 'phase' | 'latestVersion' | 'currentVersion' | 'webHotUpdate'> & {
    backgroundDownloading?: boolean
    serverManifest?: UpdaterState['serverManifest']
  },
  server?: RemoteServerUpdateSummary | null,
): boolean {
  const isSilentBg = Boolean(st.backgroundDownloading) && (st.phase === 'downloading' || st.phase === 'verifying')
  if (!isSilentBg && (st.phase === 'downloading' || st.phase === 'verifying' || st.phase === 'downloaded' || st.phase === 'installing')) {
    return true
  }
  const webHot = st.webHotUpdate || null
  const isSilentHotBg = Boolean(webHot?.backgroundDownloading) && (webHot?.phase === 'downloading' || webHot?.phase === 'verifying')
  if (
    (!isSilentBg && !isSilentHotBg && webHot?.available) ||
    (!isSilentHotBg && (webHot?.phase === 'downloading' || webHot?.phase === 'verifying')) ||
    webHot?.phase === 'staged' ||
    webHot?.phase === 'applying' ||
    webHot?.pendingReload
  ) {
    return true
  }
  const webOnlySatisfied = Boolean(
    webHot?.webOnly &&
      st.latestVersion &&
      webHot.activeWebVersion &&
      parseSemver(webHot.activeWebVersion) &&
      compareSemver(webHot.activeWebVersion, st.latestVersion) >= 0,
  )
  if (!webOnlySatisfied && (st.phase === 'available' || st.phase === 'error')) {
    if (Boolean(st.latestVersion && isNewerVersion(st.latestVersion, st.currentVersion))) {
      return true
    }
  }
  if (server && server.mode === 'remote' && server.connected) {
    const autoPhase = server.autoState?.phase ?? 'idle'
    if (
      autoPhase === 'inspecting' ||
      autoPhase === 'upgrading' ||
      autoPhase === 'needs_auth' ||
      autoPhase === 'needs_force' ||
      autoPhase === 'error'
    ) {
      return true
    }
    const latestServerVer = server.latestVersion || st.serverManifest?.version || st.latestVersion || null
    const srvOutdated = isRemoteServerOutdated(server, latestServerVer)
    const srvApplying = isSelfUpgradeApplyingActive(server, latestServerVer)
    if (
      server.selfUpgrade?.supported &&
      (srvApplying || (server.selfUpgrade.phase === 'error' && srvOutdated))
    ) {
      return true
    }
    if (!isSilentBg && !isSilentHotBg && srvOutdated) {
      return true
    }
  }
  return false
}
