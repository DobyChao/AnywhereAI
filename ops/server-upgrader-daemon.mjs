#!/usr/bin/env node
/**
 * AnywhereAI Privilege-Separated Server Self-Upgrader Daemon.
 *
 * Runs as root (systemd `anywhereai-upgrader.service` or container supervisor `upgrader`)
 * and listens ONLY on a restricted local Unix Domain Socket (`0660 root:anywhereai`).
 *
 * Security invariants:
 * - Zero network TCP listeners; ONLY local Unix socket accessible to `root` and `anywhereai` (Core).
 *   `anywhereai-chief` (agents) is NOT in group `anywhereai` and cannot connect.
 * - Fixed 4-endpoint allow-list: GET /status, POST /stage, POST /apply, POST /cancel.
 * - Independent root-side release authentication: NEVER trusts IPC-supplied `bundleUrl` or `bundleSha256`!
 *   Independently resolves `(version, bundleUrl, bundleSha256)` from official GitHub TLS or an
 *   Ed25519-signed release manifest verified against root's pinned public key (`AA_RELEASE_PUBLIC_KEY`).
 * - Strict SSRF/IP filtering on optional `mirrorPrefix`; downloaded tarballs MUST match the
 *   root-authenticated SHA-256 checksum.
 * - Zero shell string interpolation: executes `upgrade-server.sh` via `spawn('bash', [...args])`
 *   from a root-only `0700` `O_EXCL` temporary copy inside a detached process group.
 * - Never aborts an in-flight `apply` once backup/switch begins (protects DB atomicity even on SIGTERM).
 */
import { createServer } from 'node:http'
import { spawn, execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'

const DEFAULT_GITHUB_REPO = 'Fanzy27/AnywhereAI'
const DEFAULT_INSTALL_ROOT = '/opt/anywhereai'
const DEFAULT_STATE_DIR = '/etc/anywhereai'
const DEFAULT_DATA_DIR = '/var/lib/anywhereai/data'
const DEFAULT_BACKUP_DIR = '/var/lib/anywhereai/backups'
const DEFAULT_RUN_DIR = '/var/lib/anywhereai/run'
const DEFAULT_LOG_DIR = '/var/log/anywhereai'
const DEFAULT_MIRROR_FALLBACKS = ['https://ghfast.top/', 'https://gh-proxy.com/']
const PINNED_RELEASE_PUBLIC_KEY_PEM = ''
const MAX_BODY_BYTES = 64 * 1024 // 64 KB cap for IPC requests
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024 // 2 MB cap
const MAX_REDIRECT_HOPS = 5
const MANIFEST_TIMEOUT_MS = 15_000

export function parseSemver(raw) {
  const s = String(raw ?? '').trim().replace(/^v/i, '')
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(s)
  if (!m) return null
  const prerelease = m[4]
    ? m[4].split('.').map((part) => (/^\d+$/.test(part) ? Number(part) : part))
    : []
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    prerelease,
    raw: `${Number(m[1])}.${Number(m[2])}.${Number(m[3])}${m[4] ? '-' + m[4] : ''}`,
  }
}

export function compareSemver(aRaw, bRaw) {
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

export function isLoopbackHostname(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (h === '127.0.0.1' || h === 'localhost' || h === '::1') return true
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true
  if (/^(?:0{1,4}:){7}0{0,3}1$/.test(h)) return true
  return false
}

export function isPrivateOrLocalHostname(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (!h || h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return true
  if (isLoopbackHostname(h)) return true
  if (h.includes(':')) {
    if (
      h === '::' ||
      /^(?:0{1,4}:){7}0{1,4}$/.test(h) ||
      /^fe[89ab][0-9a-f]:/.test(h) ||
      h.startsWith('fc') ||
      h.startsWith('fd') ||
      h.startsWith('ff') ||
      h.startsWith('::ffff:')
    ) {
      return true
    }
  }
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h)
  if (m) {
    const a = Number(m[1])
    const b = Number(m[2])
    if (a === 0 || a === 10 || a === 127) return true
    if (a === 169 && b === 254) return true // cloud metadata link-local
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 100 && b >= 64 && b <= 127) return true // CGNAT
    if (a >= 224) return true // multicast / reserved
  }
  if (/^(?:0x[0-9a-f]+|0[0-7]+|\d+)$/i.test(h)) return true
  return false
}

export function isLoopbackFeedUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim())
    return u.protocol === 'http:' && isLoopbackHostname(u.hostname)
  } catch {
    return false
  }
}

export function isAllowedBundleUrl(rawUrl, { repo = DEFAULT_GITHUB_REPO, allowLoopbackHttp = false } = {}) {
  if (typeof rawUrl !== 'string') return false
  const trimmed = rawUrl.trim()
  if (!trimmed || trimmed.length > 2048 || /[\x00-\x1f\x7f\s]/.test(trimmed)) return false
  let u
  try {
    u = new URL(trimmed)
  } catch {
    return false
  }
  if (u.username || u.password) return false
  if (allowLoopbackHttp && u.protocol === 'http:') {
    return isLoopbackHostname(u.hostname)
  }
  if (u.protocol !== 'https:') return false
  const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (h !== 'github.com') return false
  const safeRepo = String(repo || DEFAULT_GITHUB_REPO).trim().replace(/^\/+|\/+$/g, '')
  if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(safeRepo)) return false
  const expectedPrefix = `/${safeRepo}/releases/`.toLowerCase()
  return u.pathname.toLowerCase().startsWith(expectedPrefix) && !u.pathname.includes('..')
}

export function isSafePublicHttpsUrl(rawUrl, allowLoopbackHttp = false) {
  if (typeof rawUrl !== 'string') return false
  const trimmed = rawUrl.trim()
  if (!trimmed || trimmed.length > 2048 || /[\x00-\x1f\x7f\s]/.test(trimmed)) return false
  let u
  try {
    u = new URL(trimmed)
  } catch {
    return false
  }
  if (u.username || u.password || !u.hostname) return false
  if (allowLoopbackHttp && u.protocol === 'http:') return isLoopbackHostname(u.hostname)
  if (u.protocol !== 'https:') return false
  return !isPrivateOrLocalHostname(u.hostname)
}

export function normalizeMirrorPrefix(raw) {
  const s = String(raw ?? '').trim()
  if (!s || s.length < 8 || s.length > 512 || /[\x00-\x1f\x7f\s]/.test(s)) return ''
  if (!isSafePublicHttpsUrl(s, false)) return ''
  return s.endsWith('/') ? s : `${s}/`
}

export function canonicalUpdateManifestPayload(manifest) {
  const sortDeep = (val) => {
    if (Array.isArray(val)) return val.map(sortDeep)
    if (val && typeof val === 'object') {
      const out = {}
      for (const k of Object.keys(val).sort()) {
        if (k === 'signature' || k === 'signatureAlg') continue
        out[k] = sortDeep(val[k])
      }
      return out
    }
    return val
  }
  return JSON.stringify(sortDeep(manifest))
}

export function verifyManifestSignature(raw, publicKeyPem) {
  if (!publicKeyPem) return { checked: false, valid: false }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { checked: true, valid: false }
  if (raw.signatureAlg !== 'ed25519' || typeof raw.signature !== 'string' || !raw.signature.trim()) {
    return { checked: true, valid: false }
  }
  try {
    const payload = Buffer.from(canonicalUpdateManifestPayload(raw), 'utf8')
    const ok = crypto.verify(null, payload, publicKeyPem, Buffer.from(raw.signature, 'base64'))
    return { checked: true, valid: Boolean(ok) }
  } catch {
    return { checked: true, valid: false }
  }
}

function isDirectGithubHostUrl(rawUrl, allowLoopbackHttp = false) {
  try {
    const u = new URL(String(rawUrl || '').trim())
    const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '')
    if (u.protocol === 'https:') {
      return (
        h === 'github.com' ||
        h === 'api.github.com' ||
        h === 'raw.githubusercontent.com' ||
        h === 'objects.githubusercontent.com' ||
        h === 'release-assets.githubusercontent.com'
      )
    }
    if (allowLoopbackHttp && u.protocol === 'http:') {
      return isLoopbackHostname(h)
    }
    return false
  } catch {
    return false
  }
}

export function scrubSecrets(text) {
  return String(text || '')
    .replace(/(AA_ADMIN_TOKEN|ANYWHERE_AGENT_TOKEN|AA_PAIR_CODE|DATABASE_URL)=[^\s'"]+/g, '$1=[REDACTED]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{10,}/gi, '$1[REDACTED]')
    .replace(/(postgres(?:ql)?:\/\/[^:\s]+:)[^@\s]+@/gi, '$1[REDACTED]@')
}

function parseUpgradeProgressLine(line) {
  const m = /^AA_UPGRADE_PROGRESS\s+phase=([a-z0-9_-]+)\s+pct=(\d+)\s+msg=(.*)$/.exec(String(line || '').trim())
  if (!m) return null
  return {
    phase: m[1],
    percent: Math.max(0, Math.min(100, Number(m[2]) || 0)),
    message: m[3].trim(),
  }
}

function parseUpgradeResultJson(stdout) {
  const lines = String(stdout || '').trim().split(/\r?\n/).reverse()
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) continue
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed && typeof parsed.ok === 'boolean') return parsed
    } catch {
      /* continue */
    }
  }
  return null
}

function readInstalledVersion(installRoot) {
  const cur = path.join(installRoot, 'current')
  for (const rel of ['RELEASE_MANIFEST.json', path.join('packages', 'core', 'package.json')]) {
    try {
      const p = path.join(cur, rel)
      if (fs.existsSync(p)) {
        const parsed = JSON.parse(fs.readFileSync(p, 'utf8'))
        if (typeof parsed?.version === 'string' && parseSemver(parsed.version)) {
          return parseSemver(parsed.version).raw
        }
      }
    } catch {
      /* ignore */
    }
  }
  return null
}

function resolveGroupId(groupName) {
  if (!groupName || process.getuid?.() !== 0) return null
  try {
    const out = execFileSync('getent', ['group', groupName], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    const parts = out.trim().split(':')
    const gid = Number(parts[2])
    return Number.isInteger(gid) && gid >= 0 ? gid : null
  } catch {
    return null
  }
}

function resolveUpgradeScript(installRoot, explicitScriptPath) {
  const candidates = [
    explicitScriptPath,
    path.join(installRoot, 'current', 'ops', 'upgrade-server.sh'),
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'upgrade-server.sh'),
  ].filter(Boolean)
  for (const cand of candidates) {
    if (fs.existsSync(cand)) return cand
  }
  return null
}

function sha256FileSafe(filePath) {
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex')
  } catch {
    return null
  }
}

function inspectStagedEntry(installRoot, staged) {
  if (!staged || typeof staged !== 'object' || typeof staged.stagedDir !== 'string') return null
  try {
    const releasesRoot = fs.realpathSync(path.join(installRoot, 'releases'))
    const realDir = fs.realpathSync(staged.stagedDir)
    if (!realDir.startsWith(releasesRoot + path.sep)) return null
    const markerPath = path.join(realDir, '.staged.json')
    const mainJs = path.join(realDir, 'packages', 'core', 'dist', 'main.js')
    if (!fs.existsSync(markerPath) || !fs.existsSync(mainJs)) return null
    const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'))
    if (!marker || typeof marker.version !== 'string' || !parseSemver(marker.version)) return null
    return {
      version: parseSemver(marker.version).raw,
      sha256: typeof marker.sha256 === 'string' ? marker.sha256.toLowerCase() : null,
      stagedDir: realDir,
      hasMigrations: Boolean(marker.hasMigrations),
      newMigrationsCount: Number(marker.newMigrationsCount) || 0,
      stagedAt: marker.stagedAt || staged.stagedAt || null,
    }
  } catch {
    return null
  }
}

function discoverExistingStaged(installRoot) {
  try {
    const releasesDir = path.join(installRoot, 'releases')
    if (!fs.existsSync(releasesDir)) return null
    const entries = fs.readdirSync(releasesDir)
      .filter((name) => name.startsWith('staged-'))
      .sort()
      .reverse()
    for (const name of entries) {
      const full = path.join(releasesDir, name)
      const valid = inspectStagedEntry(installRoot, { stagedDir: full })
      if (valid) return valid
    }
  } catch {
    /* ignore */
  }
  return null
}

async function readBoundedText(res, maxBytes = MAX_MANIFEST_BYTES) {
  if (!res?.body) {
    const txt = await res.text()
    if (Buffer.byteLength(txt, 'utf8') > maxBytes) {
      throw new Error('Manifest exceeds maximum allowed size')
    }
    return txt
  }
  const stream = typeof res.body.getReader === 'function' ? Readable.fromWeb(res.body) : res.body
  const chunks = []
  let total = 0
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buf.length
    if (total > maxBytes) {
      try { stream.destroy() } catch { /* ignore */ }
      throw new Error('Manifest exceeds maximum allowed size')
    }
    chunks.push(buf)
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function fetchJsonWithSafeRedirects(fetchImpl, startUrl, { allowLoopbackHttp = false, timeoutMs = MANIFEST_TIMEOUT_MS } = {}) {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), timeoutMs)
  timer.unref?.()
  try {
    let currentUrl = startUrl
    for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
      if (!isSafePublicHttpsUrl(currentUrl, allowLoopbackHttp)) {
        throw Object.assign(new Error('Unsafe manifest URL or redirect blocked'), { code: 'E_SERVER_URL_INVALID' })
      }
      const res = await fetchImpl(currentUrl, {
        method: 'GET',
        headers: { 'user-agent': 'AnywhereAI-Upgrader/1', accept: 'application/json' },
        redirect: 'manual',
        signal: ctl.signal,
      })
      const st = Number(res?.status) || 0
      if (st === 301 || st === 302 || st === 303 || st === 307 || st === 308) {
        const loc = res?.headers?.get?.('location')
        try { res?.body?.cancel?.() } catch { /* ignore */ }
        if (!loc) throw new Error('Redirect missing Location header')
        currentUrl = new URL(loc.trim(), currentUrl).toString()
        continue
      }
      if (!res.ok) throw Object.assign(new Error(`HTTP ${st}`), { status: st })
      return JSON.parse(await readBoundedText(res, MAX_MANIFEST_BYTES))
    }
    throw new Error('Too many HTTP redirects')
  } finally {
    clearTimeout(timer)
  }
}

export function createUpgraderDaemon(opts = {}) {
  const env = opts.env ?? process.env
  const installRoot = path.resolve(opts.installRoot || env.AA_INSTALL_ROOT || DEFAULT_INSTALL_ROOT)
  const stateDir = path.resolve(opts.stateDir || env.AA_STATE_DIR || DEFAULT_STATE_DIR)
  const dataDir = path.resolve(opts.dataDir || env.AA_DATA_DIR || DEFAULT_DATA_DIR)
  const backupDir = path.resolve(opts.backupDir || env.AA_BACKUP_DIR || DEFAULT_BACKUP_DIR)
  const runDir = path.resolve(opts.runDir || env.AA_RUN_DIR || DEFAULT_RUN_DIR)
  const logDir = path.resolve(opts.logDir || env.AA_LOG_DIR || DEFAULT_LOG_DIR)
  const socketPath = path.resolve(opts.socketPath || env.AA_UPGRADER_SOCKET || path.join(runDir, 'upgrader', 'upgrader.sock'))
  const stateFilePath = path.resolve(opts.stateFilePath || path.join(path.dirname(socketPath), 'state.json'))
  const serviceGroup = opts.serviceGroup ?? env.AA_SERVICE_USER ?? 'anywhereai'
  const githubRepo = (opts.githubRepo || env.AA_GITHUB_REPO || DEFAULT_GITHUB_REPO).trim()
  const customFeedUrl = (opts.manifestUrl ?? env.AA_UPDATE_FEED_URL ?? '').trim()
  const allowLoopbackHttp = opts.allowLoopbackHttp ?? isLoopbackFeedUrl(customFeedUrl)
  const publicKeyPem = String(opts.publicKeyPem ?? env.AA_RELEASE_PUBLIC_KEY ?? PINNED_RELEASE_PUBLIC_KEY_PEM ?? '').trim()
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch
  const serverArch = opts.serverArch || (process.arch === 'arm64' ? 'linux-arm64' : 'linux-x64')
  const upgradeScriptPath = opts.upgradeScriptPath || ''
  const serviceCtlHook = opts.serviceCtlHook ?? env.AA_SERVICE_CTL_HOOK ?? ''
  const skipNativeCheck = opts.skipNativeCheck ?? (env.AA_UPGRADER_SKIP_NATIVE_CHECK === '1')
  const healthTimeoutSeconds = Number(opts.healthTimeoutSeconds || env.AA_HEALTH_TIMEOUT_SECONDS || 60) || 60
  const allowSelfRestart = opts.allowSelfRestart === true

  const sockDir = path.dirname(socketPath)
  const privateTmpDir = path.join(sockDir, '.tmp')
  const serviceGid = resolveGroupId(serviceGroup)
  const selfScriptPath = fileURLToPath(import.meta.url)
  const bootedDaemonHash = sha256FileSafe(selfScriptPath)

  const readPersistedState = () => {
    try {
      const raw = JSON.parse(fs.readFileSync(stateFilePath, 'utf8'))
      return raw && typeof raw === 'object' ? raw : null
    } catch {
      return null
    }
  }

  const writePersistedState = (snap) => {
    try {
      fs.mkdirSync(sockDir, { recursive: true, mode: 0o750 })
      const tmp = `${stateFilePath}.${process.pid}.${Date.now()}.tmp`
      fs.writeFileSync(tmp, JSON.stringify(snap, null, 2) + '\n', { mode: 0o640 })
      if (serviceGid !== null) {
        try { fs.chownSync(tmp, 0, serviceGid) } catch { /* ignore */ }
      }
      fs.renameSync(tmp, stateFilePath)
    } catch {
      /* best-effort persistence */
    }
  }

  const persisted = readPersistedState()
  const initialStaged = inspectStagedEntry(installRoot, persisted?.staged) || discoverExistingStaged(installRoot)
  const currentAtBoot = readInstalledVersion(installRoot)
  const persistedTarget = typeof persisted?.targetVersion === 'string' && parseSemver(persisted.targetVersion)
    ? parseSemver(persisted.targetVersion).raw
    : null
  const bootSatisfiedPersistedTarget = Boolean(
    currentAtBoot && persistedTarget && compareSemver(currentAtBoot, persistedTarget) >= 0,
  )

  let initialPhase = 'idle'
  let initialLastResult = persisted?.lastResult || null
  let initialError = null
  if (persisted?.phase === 'done') {
    initialPhase = 'done'
  } else if (persisted?.phase === 'applying' && bootSatisfiedPersistedTarget) {
    initialPhase = 'done'
    initialLastResult = persisted?.lastResult?.ok === true
      ? persisted.lastResult
      : { ok: true, toVersion: currentAtBoot }
  } else if (persisted?.phase === 'error' && !bootSatisfiedPersistedTarget) {
    initialPhase = 'error'
    initialError = persisted?.error || null
  } else if (initialStaged && (!currentAtBoot || compareSemver(initialStaged.version, currentAtBoot) > 0)) {
    initialPhase = 'staged'
  }

  const runtime = {
    phase: initialPhase, // idle | staging | staged | applying | done | error
    activeJobId: null,
    activeJobKind: null, // 'stage' | 'apply' | null
    targetVersion: persistedTarget || initialStaged?.version || null,
    staged: initialStaged && (!currentAtBoot || compareSemver(initialStaged.version, currentAtBoot) > 0) ? initialStaged : null,
    progress: initialPhase === 'done' && currentAtBoot ? { phase: 'done', percent: 100, message: `Upgraded server to v${currentAtBoot}` } : null,
    lastResult: initialLastResult,
    error: initialError,
    updatedAt: persisted?.updatedAt || Date.now(),
  }

  let activeChild = null
  let activeChildDonePromise = null
  let activeCancelable = false
  let activeTempScript = null
  let pendingApplyParams = null // queued /apply when a matching /stage is currently in flight

  function getSnapshot() {
    const curVer = readInstalledVersion(installRoot)
    if (runtime.staged) {
      const verified = inspectStagedEntry(installRoot, runtime.staged)
      if (!verified || (curVer && compareSemver(verified.version, curVer) <= 0)) {
        runtime.staged = null
        if (runtime.phase === 'staged') runtime.phase = 'idle'
      } else {
        runtime.staged = verified
      }
    }
    const curSatisfiesTarget = Boolean(
      curVer
      && runtime.targetVersion
      && parseSemver(curVer)
      && parseSemver(runtime.targetVersion)
      && compareSemver(curVer, runtime.targetVersion) >= 0,
    )
    if (!activeChild && !runtime.activeJobId && !pendingApplyParams) {
      if (runtime.phase === 'applying') {
        if (curSatisfiesTarget) {
          runtime.phase = 'done'
          runtime.staged = null
          runtime.error = null
          runtime.progress = { phase: 'done', percent: 100, message: `Upgraded server to v${curVer}` }
          runtime.lastResult = runtime.lastResult?.ok === true ? runtime.lastResult : { ok: true, toVersion: curVer }
        } else {
          runtime.phase = runtime.staged ? 'staged' : 'idle'
          runtime.progress = null
        }
      } else if (runtime.phase === 'staging') {
        runtime.phase = runtime.staged ? 'staged' : 'idle'
        runtime.progress = null
      } else if (runtime.phase === 'error' && curSatisfiesTarget) {
        runtime.phase = 'idle'
        runtime.error = null
        runtime.progress = null
      }
    }
    return {
      ok: true,
      available: true,
      phase: runtime.phase,
      currentVersion: curVer,
      targetVersion: runtime.targetVersion,
      staged: runtime.staged ? { ...runtime.staged } : null,
      progress: runtime.progress ? { ...runtime.progress } : null,
      lastResult: runtime.lastResult ? { ...runtime.lastResult } : null,
      error: runtime.error ? { ...runtime.error } : null,
      activeJobId: runtime.activeJobId,
      updatedAt: runtime.updatedAt,
    }
  }

  function persist() {
    runtime.updatedAt = Date.now()
    writePersistedState(getSnapshot())
  }

  /**
   * Independently fetch and authenticate the target server release from official GitHub TLS
   * or an Ed25519-signed manifest (NEVER trusting caller-supplied bundleUrl / bundleSha256!).
   */
  async function resolveAuthenticatedRelease({ mirrorPrefix = '' } = {}) {
    const baseManifestUrl = customFeedUrl || `https://github.com/${githubRepo}/releases/latest/download/update-manifest.json`
    const candidates = [baseManifestUrl]
    if (!customFeedUrl && publicKeyPem) {
      // Mirrors are ONLY tried for manifest fetching when Ed25519 signature pinning is active!
      const extraMirrors = [
        ...(mirrorPrefix ? [mirrorPrefix] : []),
        ...DEFAULT_MIRROR_FALLBACKS,
      ]
      for (const m of extraMirrors) {
        const norm = normalizeMirrorPrefix(m)
        if (norm) candidates.push(`${norm}${baseManifestUrl}`)
      }
    }

    let lastErr = null
    let sigErr = null
    for (const url of candidates) {
      try {
        const raw = await fetchJsonWithSafeRedirects(fetchImpl, url, { allowLoopbackHttp })
        const sigCheck = verifyManifestSignature(raw, publicKeyPem)
        if (sigCheck.checked && !sigCheck.valid) {
          sigErr = Object.assign(new Error('Release manifest Ed25519 signature verification failed'), { code: 'E_UPDATE_SIGNATURE_INVALID' })
          continue
        }
        const trusted = sigCheck.valid || isDirectGithubHostUrl(url, allowLoopbackHttp)
        if (!trusted) continue

        if (!raw || typeof raw !== 'object' || raw.schemaVersion !== 1 || typeof raw.version !== 'string') {
          continue
        }
        const parsedVer = parseSemver(raw.version)
        if (!parsedVer) continue
        const srvBlock = raw.server && typeof raw.server === 'object' ? raw.server : null
        const asset = srvBlock?.[serverArch] && typeof srvBlock[serverArch] === 'object' ? srvBlock[serverArch] : null
        const bundleUrl = typeof asset?.url === 'string' ? asset.url.trim() : ''
        const bundleSha256 = typeof asset?.sha256 === 'string' ? asset.sha256.trim().toLowerCase() : ''
        if (!isAllowedBundleUrl(bundleUrl, { repo: githubRepo, allowLoopbackHttp })) {
          return { ok: false, code: 'E_SERVER_URL_INVALID', message: 'Manifest server bundle URL is not on the allowed release origin' }
        }
        if (!/^[0-9a-f]{64}$/.test(bundleSha256)) {
          return { ok: false, code: 'E_SERVER_ASSET_MISSING', message: `Manifest missing verified SHA-256 for ${serverArch}` }
        }
        return {
          ok: true,
          version: parsedVer.raw,
          bundleUrl,
          bundleSha256,
        }
      } catch (err) {
        lastErr = err
      }
    }

    const err = sigErr || lastErr
    return {
      ok: false,
      code: err?.code || 'E_UPDATE_CHECK_FAILED',
      message: scrubSecrets(err?.message || 'Unable to authenticate latest server release manifest').slice(0, 300),
    }
  }

  function validateCallerOptions(body) {
    if (body !== undefined && (typeof body !== 'object' || body === null || Array.isArray(body))) {
      return { ok: false, code: 'E_VALIDATION', message: 'Invalid request body' }
    }
    const rawMirror = typeof body?.mirrorPrefix === 'string' ? body.mirrorPrefix.trim() : ''
    const mirrorPrefix = rawMirror ? normalizeMirrorPrefix(rawMirror) : ''
    if (rawMirror && !mirrorPrefix) {
      return { ok: false, code: 'E_UPDATE_MIRROR_INVALID', message: 'Invalid or disallowed HTTPS mirror prefix' }
    }
    const requestedVersion = typeof body?.version === 'string' && body.version.trim()
      ? parseSemver(body.version)?.raw ?? null
      : null
    if (typeof body?.version === 'string' && body.version.trim() && !requestedVersion) {
      return { ok: false, code: 'E_VALIDATION', message: 'Invalid semver version hint' }
    }
    return {
      ok: true,
      requestedVersion,
      mirrorPrefix,
      force: body?.force === true,
    }
  }

  function killChildGroup(child) {
    if (!child || !child.pid) return
    try {
      process.kill(-child.pid, 'SIGTERM')
    } catch {
      try { child.kill('SIGTERM') } catch { /* ignore */ }
    }
    const killer = setTimeout(() => {
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {
        try { child.kill('SIGKILL') } catch { /* ignore */ }
      }
    }, 2_000)
    killer.unref?.()
  }

  function spawnUpgradeJob(kind, params) {
    const scriptSrc = resolveUpgradeScript(installRoot, upgradeScriptPath)
    if (!scriptSrc) {
      return { ok: false, status: 500, code: 'E_UPGRADE_SCRIPT_MISSING', message: 'Bundled ops/upgrade-server.sh not found' }
    }

    fs.mkdirSync(privateTmpDir, { recursive: true, mode: 0o700 })
    try { fs.chmodSync(privateTmpDir, 0o700) } catch { /* ignore */ }

    const jobId = `${kind}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`
    const tmpScript = path.join(privateTmpDir, `aa-upgrader-${jobId}.sh`)
    const scriptBuf = fs.readFileSync(scriptSrc)
    fs.writeFileSync(tmpScript, scriptBuf, { mode: 0o700, flag: 'wx' })
    activeTempScript = tmpScript

    const args = [
      tmpScript,
      '--print-json',
      '--root', installRoot,
      '--state-dir', stateDir,
      '--data-dir', dataDir,
      '--backup-dir', backupDir,
      '--log-dir', logDir,
      '--health-timeout', String(healthTimeoutSeconds),
      '--version', params.version,
      '--sha256', params.bundleSha256,
    ]

    if (kind === 'stage') {
      args.push('--stage-only', '--bundle', params.bundleUrl)
    } else {
      const validStaged =
        runtime.staged &&
        runtime.staged.version === params.version &&
        runtime.staged.sha256 === params.bundleSha256
          ? inspectStagedEntry(installRoot, runtime.staged)
          : null
      if (validStaged) {
        args.push('--staged-dir', validStaged.stagedDir)
      } else {
        args.push('--bundle', params.bundleUrl)
      }
      if (params.force) args.push('--force')
    }

    if (params.mirrorPrefix) {
      args.push('--mirror', params.mirrorPrefix)
    }
    if (skipNativeCheck) {
      args.push('--skip-native-check')
    }

    const childEnv = {
      ...env,
      AA_INSTALL_ROOT: installRoot,
      AA_STATE_DIR: stateDir,
      AA_DATA_DIR: dataDir,
      AA_BACKUP_DIR: backupDir,
      AA_RUN_DIR: runDir,
      AA_LOG_DIR: logDir,
      AA_GITHUB_REPO: githubRepo,
      ...(serviceCtlHook ? { AA_SERVICE_CTL_HOOK: serviceCtlHook } : {}),
    }

    runtime.phase = kind === 'stage' ? 'staging' : 'applying'
    runtime.activeJobId = jobId
    runtime.activeJobKind = kind
    runtime.targetVersion = params.version
    runtime.error = null
    if (kind === 'apply') runtime.lastResult = null
    runtime.progress = {
      phase: 'preflight',
      percent: 5,
      message: kind === 'stage' ? `Pre-staging server v${params.version}...` : `Applying server upgrade to v${params.version}...`,
    }
    activeCancelable = true
    persist()

    const child = spawn('bash', args, {
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: childEnv,
    })
    activeChild = child

    let stdoutBuf = ''
    let stderrLineBuf = ''
    let stderrTail = ''
    let canceledByUser = false
    child.__markCanceled = () => { canceledByUser = true }

    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk.toString('utf8')
      if (stdoutBuf.length > 256 * 1024) stdoutBuf = stdoutBuf.slice(-128 * 1024)
    })

    child.stderr.on('data', (chunk) => {
      const txt = chunk.toString('utf8')
      stderrTail = (stderrTail + txt).slice(-4096)
      stderrLineBuf += txt
      let nl
      while ((nl = stderrLineBuf.indexOf('\n')) >= 0) {
        const line = stderrLineBuf.slice(0, nl)
        stderrLineBuf = stderrLineBuf.slice(nl + 1)
        const prog = parseUpgradeProgressLine(line)
        if (prog) {
          if (kind === 'apply' && (prog.phase === 'backup' || prog.phase === 'switch' || prog.phase === 'verify' || prog.phase === 'rollback')) {
            activeCancelable = false
          }
          runtime.progress = prog
          persist()
        }
      }
    })

    let resolveDone
    activeChildDonePromise = new Promise((r) => { resolveDone = r })
    let settled = false
    let exitFallbackTimer = null

    const finalize = () => {
      if (exitFallbackTimer) {
        clearTimeout(exitFallbackTimer)
        exitFallbackTimer = null
      }
      if (activeChild === child) {
        activeChild = null
        activeCancelable = false
        activeChildDonePromise = null
      }
      if (activeTempScript === tmpScript) activeTempScript = null
      try { fs.unlinkSync(tmpScript) } catch { /* ignore */ }
      resolveDone()
    }

    const handleChildComplete = (code) => {
      if (settled) return
      settled = true
      finalize()
      const parsed = parseUpgradeResultJson(stdoutBuf)

      if (canceledByUser && !pendingApplyParams) {
        runtime.activeJobId = null
        runtime.activeJobKind = null
        runtime.progress = null
        runtime.error = null
        runtime.targetVersion = runtime.staged?.version || null
        runtime.phase = runtime.staged ? 'staged' : 'idle'
        persist()
        return
      }

      runtime.activeJobId = null
      runtime.activeJobKind = null

      if (kind === 'stage') {
        if (parsed?.ok && parsed.staged && typeof parsed.stagedDir === 'string') {
          const verified = inspectStagedEntry(installRoot, { stagedDir: parsed.stagedDir })
          if (verified) {
            runtime.staged = verified
            runtime.phase = 'staged'
            runtime.targetVersion = verified.version
            runtime.progress = { phase: 'done', percent: 100, message: `Staged v${verified.version}` }
            runtime.error = null
            persist()
            // Seamless C1 promotion: if /apply arrived while we were staging, immediately run apply using freshly staged dir!
            if (pendingApplyParams) {
              const nextApply = pendingApplyParams
              pendingApplyParams = null
              spawnUpgradeJob('apply', nextApply)
            }
            return
          }
        }
        // If /apply was queued while staging failed/canceled, still proceed directly into apply!
        if (pendingApplyParams) {
          const nextApply = pendingApplyParams
          pendingApplyParams = null
          spawnUpgradeJob('apply', nextApply)
          return
        }
        const failCode = parsed?.code || 'E_SERVER_STAGE_FAILED'
        runtime.phase = runtime.staged ? 'staged' : 'error'
        runtime.targetVersion = runtime.staged ? runtime.staged.version : params.version
        runtime.progress = null
        runtime.error = {
          code: failCode,
          message: scrubSecrets(parsed?.message || `Pre-staging failed (exit ${code ?? 1})`).slice(0, 300),
          detail: scrubSecrets(parsed?.detail || stderrTail.slice(-600)).slice(0, 600),
        }
        persist()
        return
      }

      // kind === 'apply'
      const installedAfter = readInstalledVersion(installRoot)
      const implicitSuccess = Boolean(
        !parsed
        && code === 0
        && installedAfter
        && parseSemver(installedAfter)
        && parseSemver(params.version)
        && compareSemver(installedAfter, params.version) >= 0,
      )
      if (parsed?.ok || implicitSuccess) {
        const finalVer = parsed?.toVersion || installedAfter || params.version
        runtime.staged = null
        runtime.phase = 'done'
        runtime.targetVersion = finalVer
        runtime.progress = { phase: 'done', percent: 100, message: `Upgraded server to v${finalVer}` }
        runtime.lastResult = parsed?.ok ? parsed : { ok: true, toVersion: finalVer }
        runtime.error = null
        persist()

        // If the newly activated release ships a newer daemon script, exit cleanly so systemd/supervisor restarts us!
        if (allowSelfRestart) {
          const nextHash = sha256FileSafe(path.join(installRoot, 'current', 'ops', 'server-upgrader-daemon.mjs'))
          if (nextHash && bootedDaemonHash && nextHash !== bootedDaemonHash) {
            const t = setTimeout(() => { process.exit(0) }, 1_500)
            t.unref?.()
          }
        }
        return
      }

      const failCode = parsed?.code || 'E_SERVER_UPGRADE_FAILED'
      const failResult = parsed || {
        ok: false,
        code: failCode,
        message: `Server upgrade exited with code ${code ?? 1}`,
        detail: scrubSecrets(stderrTail.slice(-800)),
        rolledBack: false,
        rollbackHealthy: false,
      }
      const keepStaged = failCode === 'E_SERVER_ACTIVE_SESSIONS' ? inspectStagedEntry(installRoot, runtime.staged) : null
      runtime.staged = keepStaged
      runtime.phase = 'error'
      runtime.progress = null
      runtime.lastResult = failResult
      runtime.error = {
        code: failCode,
        message: scrubSecrets(failResult.message || failCode).slice(0, 300),
        ...(failResult.detail ? { detail: scrubSecrets(failResult.detail).slice(0, 600) } : {}),
      }
      persist()
    }

    // Guard against leaked stdout/stderr pipe FDs from grandchildren holding `close` open after `upgrade-server.sh` exits.
    child.on('exit', (code) => {
      if (settled || exitFallbackTimer) return
      exitFallbackTimer = setTimeout(() => {
        exitFallbackTimer = null
        if (settled) return
        try { child.stdout?.destroy() } catch { /* ignore */ }
        try { child.stderr?.destroy() } catch { /* ignore */ }
        handleChildComplete(code)
      }, 1_500)
      exitFallbackTimer.unref?.()
    })

    child.on('close', (code) => {
      handleChildComplete(code)
    })

    child.on('error', (err) => {
      if (settled) return
      settled = true
      finalize()
      pendingApplyParams = null
      runtime.activeJobId = null
      runtime.activeJobKind = null
      runtime.phase = 'error'
      runtime.progress = null
      runtime.error = {
        code: 'E_SERVER_UPGRADE_FAILED',
        message: scrubSecrets(err?.message || 'Failed to launch upgrade script').slice(0, 300),
      }
      persist()
    })

    return { ok: true, status: 202, jobId, state: getSnapshot() }
  }

  function readJsonBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = []
      let total = 0
      req.on('data', (chunk) => {
        total += chunk.length
        if (total > MAX_BODY_BYTES) {
          reject(Object.assign(new Error('Request body too large'), { status: 413, code: 'E_PAYLOAD_TOO_LARGE' }))
          req.destroy()
          return
        }
        chunks.push(chunk)
      })
      req.on('end', () => {
        if (chunks.length === 0) return resolve({})
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
        } catch {
          reject(Object.assign(new Error('Invalid JSON'), { status: 400, code: 'E_VALIDATION' }))
        }
      })
      req.on('error', reject)
    })
  }

  function sendJson(res, status, payload) {
    const body = JSON.stringify(payload)
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(body),
    })
    res.end(body)
  }

  const server = createServer(async (req, res) => {
    try {
      const urlPath = (req.url || '/').split('?')[0]
      if (req.method === 'GET' && urlPath === '/status') {
        sendJson(res, 200, getSnapshot())
        return
      }

      if (req.method === 'POST' && (urlPath === '/stage' || urlPath === '/apply')) {
        const body = await readJsonBody(req)
        const callerOpts = validateCallerOptions(body)
        if (!callerOpts.ok) {
          sendJson(res, 400, { ok: false, code: callerOpts.code, message: callerOpts.message, state: getSnapshot() })
          return
        }

        const resolved = await resolveAuthenticatedRelease({ mirrorPrefix: callerOpts.mirrorPrefix })
        if (!resolved.ok) {
          sendJson(res, 400, { ok: false, code: resolved.code, message: resolved.message, state: getSnapshot() })
          return
        }

        const v = {
          version: resolved.version,
          bundleUrl: resolved.bundleUrl,
          bundleSha256: resolved.bundleSha256,
          mirrorPrefix: callerOpts.mirrorPrefix,
          force: callerOpts.force,
        }

        const curVer = readInstalledVersion(installRoot)
        if (curVer && compareSemver(v.version, curVer) <= 0) {
          sendJson(res, 200, {
            ok: true,
            alreadyUpToDate: true,
            currentVersion: curVer,
            state: getSnapshot(),
          })
          return
        }

        if (activeChild) {
          if (urlPath === '/stage' && runtime.activeJobKind === 'stage' && runtime.targetVersion === v.version) {
            sendJson(res, 202, { ok: true, accepted: true, inProgress: true, jobId: runtime.activeJobId, state: getSnapshot() })
            return
          }
          if (urlPath === '/apply' && runtime.activeJobKind === 'apply' && runtime.targetVersion === v.version) {
            sendJson(res, 202, { ok: true, accepted: true, inProgress: true, jobId: runtime.activeJobId, state: getSnapshot() })
            return
          }
          // Seamless C1 promotion: /apply arriving while /stage is running promotes directly to apply!
          if (urlPath === '/apply' && runtime.activeJobKind === 'stage') {
            const prevTarget = runtime.targetVersion
            pendingApplyParams = v
            runtime.phase = 'applying'
            runtime.targetVersion = v.version
            persist()
            if (prevTarget !== v.version) {
              activeChild.__markCanceled?.()
              killChildGroup(activeChild)
            }
            sendJson(res, 202, {
              ok: true,
              accepted: true,
              promotedFromStage: true,
              jobId: runtime.activeJobId,
              state: getSnapshot(),
            })
            return
          }
          sendJson(res, 409, {
            ok: false,
            code: 'E_SERVER_UPGRADE_IN_PROGRESS',
            message: 'Another server upgrade or staging operation is already running',
            state: getSnapshot(),
          })
          return
        }

        if (urlPath === '/stage') {
          const existing =
            runtime.staged &&
            runtime.staged.version === v.version &&
            runtime.staged.sha256 === v.bundleSha256
              ? inspectStagedEntry(installRoot, runtime.staged)
              : null
          if (existing) {
            runtime.staged = existing
            runtime.phase = 'staged'
            runtime.targetVersion = existing.version
            runtime.error = null
            persist()
            sendJson(res, 200, { ok: true, alreadyStaged: true, staged: existing, state: getSnapshot() })
            return
          }
          const started = spawnUpgradeJob('stage', v)
          sendJson(res, started.status || 202, started.ok
            ? { ok: true, accepted: true, jobId: started.jobId, state: started.state }
            : { ok: false, code: started.code, message: started.message, state: getSnapshot() })
          return
        }

        const started = spawnUpgradeJob('apply', v)
        sendJson(res, started.status || 202, started.ok
          ? { ok: true, accepted: true, jobId: started.jobId, state: started.state }
          : { ok: false, code: started.code, message: started.message, state: getSnapshot() })
        return
      }

      if (req.method === 'POST' && urlPath === '/cancel') {
        if (!activeChild) {
          sendJson(res, 200, { ok: true, canceled: false, state: getSnapshot() })
          return
        }
        if (!activeCancelable) {
          sendJson(res, 409, {
            ok: false,
            canceled: false,
            code: 'E_SERVER_UPGRADE_CRITICAL_SECTION',
            message: 'Server upgrade is in backup/switch phase and cannot be aborted safely',
            state: getSnapshot(),
          })
          return
        }
        pendingApplyParams = null
        activeChild.__markCanceled?.()
        killChildGroup(activeChild)
        sendJson(res, 200, { ok: true, canceled: true, state: getSnapshot() })
        return
      }

      sendJson(res, 404, { ok: false, code: 'E_NOT_FOUND', message: 'Not found', state: getSnapshot() })
    } catch (err) {
      const status = Number(err?.status) || 500
      sendJson(res, status, {
        ok: false,
        code: err?.code || 'E_INTERNAL',
        message: scrubSecrets(err?.message || 'Internal error').slice(0, 300),
        state: getSnapshot(),
      })
    }
  })

  return {
    socketPath,
    stateFilePath,
    getSnapshot,
    async start() {
      // Ensure parent runDir is traversable (0755) while upgrader subdir is locked to 0750 root:anywhereai!
      const parentRunDir = path.dirname(sockDir)
      fs.mkdirSync(parentRunDir, { recursive: true, mode: 0o755 })
      if (process.getuid?.() === 0) {
        try {
          fs.chownSync(parentRunDir, 0, 0)
          fs.chmodSync(parentRunDir, 0o755)
        } catch { /* ignore */ }
      }
      fs.mkdirSync(sockDir, { recursive: true, mode: 0o750 })
      if (serviceGid !== null) {
        try {
          fs.chownSync(sockDir, 0, serviceGid)
          fs.chmodSync(sockDir, 0o750)
        } catch {
          /* ignore when non-root in tests */
        }
      }
      fs.mkdirSync(privateTmpDir, { recursive: true, mode: 0o700 })
      try { fs.chmodSync(privateTmpDir, 0o700) } catch { /* ignore */ }

      try {
        if (fs.existsSync(socketPath)) fs.unlinkSync(socketPath)
      } catch {
        /* ignore */
      }
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(socketPath, () => {
          server.removeListener('error', reject)
          resolve()
        })
      })
      try {
        fs.chmodSync(socketPath, 0o660)
        if (serviceGid !== null) fs.chownSync(socketPath, 0, serviceGid)
      } catch {
        /* ignore when non-root in tests */
      }
      persist()
      return socketPath
    },
    async stop() {
      pendingApplyParams = null
      if (activeChild && activeCancelable) {
        activeChild.__markCanceled?.()
        killChildGroup(activeChild)
      } else if (activeChild && !activeCancelable && activeChildDonePromise) {
        // Never abort an active backup/switch/rollback critical section!
        await activeChildDonePromise
      }
      if (activeTempScript) {
        try { fs.unlinkSync(activeTempScript) } catch { /* ignore */ }
        activeTempScript = null
      }
      server.closeIdleConnections?.()
      await new Promise((resolve) => server.close(() => resolve()))
      try {
        if (fs.existsSync(socketPath)) fs.unlinkSync(socketPath)
      } catch {
        /* ignore */
      }
    },
  }
}

function canonicalPath(p) {
  try {
    return fs.realpathSync(p)
  } catch {
    return path.resolve(p)
  }
}

const isDirectRun =
  process.argv[1] &&
  canonicalPath(process.argv[1]) === canonicalPath(fileURLToPath(import.meta.url))

if (isDirectRun) {
  const daemon = createUpgraderDaemon({ allowSelfRestart: true })
  const shutdown = async () => {
    try { await daemon.stop() } catch { /* ignore */ }
    process.exit(0)
  }
  process.on('SIGTERM', () => { void shutdown() })
  process.on('SIGINT', () => { void shutdown() })
  daemon.start()
    .then((sock) => {
      console.error(`[anywhereai-upgrader] listening on ${sock}`)
    })
    .catch((err) => {
      console.error(`[anywhereai-upgrader] fatal: ${err?.message || err}`)
      process.exit(1)
    })
}
