/**
 * Core-side client & background pre-stager for the privilege-separated `anywhereai-upgrader` daemon.
 *
 * Security invariants:
 * - Talks ONLY over the root-owned local Unix Domain Socket (`AA_UPGRADER_SOCKET`, default
 *   `/var/lib/anywhereai/run/upgrader/upgrader.sock`).
 * - NEVER accepts untrusted bundle URLs or SHA-256 checksums from HTTP callers; ALWAYS resolves
 *   `(version, bundleUrl, bundleSha256)` strictly from Core's own trusted `updateManifestProxy`
 *   (requiring `trust === 'signed' || trust === 'direct-github'`).
 * - Checks active running sessions before applying an upgrade unless `force === true`.
 */
import http from 'node:http'
import fs from 'node:fs'
import { normalizeMirrorPrefix, type ManifestTrust } from './updateManifest.ts'

const DEFAULT_UPGRADER_SOCKET = '/var/lib/anywhereai/run/upgrader/upgrader.sock'
const DEFAULT_SOCKET_TIMEOUT_MS = 5_000
const DEFAULT_INITIAL_STAGE_DELAY_MS = 90_000
const DEFAULT_STAGE_INTERVAL_MS = 30 * 60 * 1000 // 30 minutes (backed by updateManifestProxy 10m cache)

export type ServerSelfUpgradePhase = 'idle' | 'staging' | 'staged' | 'applying' | 'done' | 'error'

export interface ServerSelfUpgradeProgress {
  phase: string
  percent: number
  message: string
}

export interface ServerSelfUpgradeStagedInfo {
  version: string
  sha256: string | null
  hasMigrations: boolean
  newMigrationsCount: number
  stagedAt: string | null
}

export interface ServerSelfUpgradeResult {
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

export interface ServerSelfUpgradeStatus {
  supported: boolean
  phase: ServerSelfUpgradePhase
  currentVersion: string
  targetVersion: string | null
  stagedVersion: string | null
  staged: ServerSelfUpgradeStagedInfo | null
  progress: ServerSelfUpgradeProgress | null
  lastResult: ServerSelfUpgradeResult | null
  error: { code: string; message: string; detail?: string } | null
  activeSessionsCount: number
  updatedAt: number | null
}

export interface ServerUpgraderOptions {
  currentVersion: string
  getManifest: (opts?: { refresh?: boolean }) => Promise<{
    manifest: Record<string, unknown>
    cached: boolean
    fetchedAt: number
    trust: ManifestTrust
  }>
  countActiveSessions: () => Promise<number>
  env?: NodeJS.ProcessEnv
  socketPath?: string
  serverArch?: 'linux-x64' | 'linux-arm64'
  socketTimeoutMs?: number
  initialStageDelayMs?: number
  stageIntervalMs?: number
}

function parseSemver(raw: string | null | undefined) {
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

function compareSemver(aRaw: string | null | undefined, bRaw: string | null | undefined): number {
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

function isNewerVersion(candidate: string | null | undefined, current: string | null | undefined): boolean {
  const c = parseSemver(candidate)
  const cur = parseSemver(current)
  if (!c || !cur) return false
  return compareSemver(c.raw, cur.raw) > 0
}

function resolveServerArch(override?: 'linux-x64' | 'linux-arm64'): 'linux-x64' | 'linux-arm64' {
  if (override) return override
  return process.arch === 'arm64' ? 'linux-arm64' : 'linux-x64'
}

function socketRequest(
  socketPath: string,
  method: 'GET' | 'POST',
  reqPath: string,
  body: Record<string, unknown> | undefined,
  timeoutMs: number,
): Promise<{ status: number; data: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = body !== undefined ? JSON.stringify(body) : null
    const req = http.request(
      {
        socketPath,
        method,
        path: reqPath,
        timeout: timeoutMs,
        headers: payload !== null
          ? {
              'content-type': 'application/json; charset=utf-8',
              'content-length': Buffer.byteLength(payload),
            }
          : {},
      },
      (res) => {
        const chunks: Buffer[] = []
        let total = 0
        res.on('data', (chunk: Buffer) => {
          total += chunk.length
          if (total <= 512 * 1024) chunks.push(chunk)
        })
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          try {
            const parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {}
            resolve({ status: res.statusCode ?? 500, data: parsed })
          } catch {
            resolve({ status: res.statusCode ?? 500, data: { ok: false, code: 'E_UPGRADER_INVALID_RESPONSE', message: text.slice(0, 200) } })
          }
        })
      },
    )
    req.on('timeout', () => {
      req.destroy(Object.assign(new Error('Upgrader socket timeout'), { code: 'E_UPGRADER_TIMEOUT' }))
    })
    req.on('error', reject)
    if (payload !== null) req.write(payload)
    req.end()
  })
}

export function createServerUpgrader(opts: ServerUpgraderOptions) {
  const env = opts.env ?? process.env
  const socketPath = (opts.socketPath ?? env['AA_UPGRADER_SOCKET'] ?? DEFAULT_UPGRADER_SOCKET).trim()
  const serverArch = resolveServerArch(opts.serverArch)
  const socketTimeoutMs = opts.socketTimeoutMs ?? DEFAULT_SOCKET_TIMEOUT_MS
  const initialStageDelayMs = opts.initialStageDelayMs ?? DEFAULT_INITIAL_STAGE_DELAY_MS
  const stageIntervalMs = opts.stageIntervalMs ?? DEFAULT_STAGE_INTERVAL_MS

  let initialTimer: ReturnType<typeof setTimeout> | null = null
  let periodicTimer: ReturnType<typeof setInterval> | null = null

  function makeUnsupportedStatus(activeSessionsCount = 0): ServerSelfUpgradeStatus {
    return {
      supported: false,
      phase: 'idle',
      currentVersion: opts.currentVersion,
      targetVersion: null,
      stagedVersion: null,
      staged: null,
      progress: null,
      lastResult: null,
      error: null,
      activeSessionsCount,
      updatedAt: null,
    }
  }

  function sanitizeLastResult(raw: unknown, includeDiagnostics: boolean): ServerSelfUpgradeResult | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    const src = raw as Record<string, unknown>
    const out: ServerSelfUpgradeResult = { ok: src['ok'] === true }
    if (typeof src['fromVersion'] === 'string') out.fromVersion = src['fromVersion']
    if (typeof src['toVersion'] === 'string') out.toVersion = src['toVersion']
    if (typeof src['backedUp'] === 'boolean') out.backedUp = src['backedUp']
    if (typeof src['dbMode'] === 'string') out.dbMode = src['dbMode']
    if (typeof src['hasMigrations'] === 'boolean') out.hasMigrations = src['hasMigrations']
    if (typeof src['newMigrationsCount'] === 'number') out.newMigrationsCount = src['newMigrationsCount']
    if (typeof src['serviceManager'] === 'string') out.serviceManager = src['serviceManager']
    if (typeof src['chiefStatus'] === 'string') out.chiefStatus = src['chiefStatus']
    if (typeof src['code'] === 'string') out.code = src['code']
    if (typeof src['message'] === 'string') out.message = src['message']
    if (typeof src['rolledBack'] === 'boolean') out.rolledBack = src['rolledBack']
    if (typeof src['rollbackHealthy'] === 'boolean') out.rollbackHealthy = src['rollbackHealthy']
    if (typeof src['restoredVersion'] === 'string') out.restoredVersion = src['restoredVersion']
    if (includeDiagnostics) {
      if (typeof src['backupPath'] === 'string') out.backupPath = src['backupPath']
      if (typeof src['detail'] === 'string') out.detail = src['detail']
      if (typeof src['logTail'] === 'string') out.logTail = src['logTail']
    }
    return out
  }

  function mapDaemonState(
    raw: Record<string, unknown> | undefined,
    activeSessionsCount: number,
    includeDiagnostics = true,
  ): ServerSelfUpgradeStatus {
    if (!raw || raw['available'] !== true) return makeUnsupportedStatus(activeSessionsCount)
    const rawPhase = String(raw['phase'] || 'idle')
    let phase: ServerSelfUpgradePhase =
      rawPhase === 'staging' || rawPhase === 'staged' || rawPhase === 'applying' || rawPhase === 'done' || rawPhase === 'error'
        ? rawPhase
        : 'idle'
    const rawStaged = raw['staged'] && typeof raw['staged'] === 'object' ? (raw['staged'] as Record<string, unknown>) : null
    let staged: ServerSelfUpgradeStagedInfo | null = rawStaged && typeof rawStaged['version'] === 'string'
      ? {
          version: rawStaged['version'],
          sha256: typeof rawStaged['sha256'] === 'string' ? rawStaged['sha256'] : null,
          hasMigrations: Boolean(rawStaged['hasMigrations']),
          newMigrationsCount: Number(rawStaged['newMigrationsCount']) || 0,
          stagedAt: typeof rawStaged['stagedAt'] === 'string' ? rawStaged['stagedAt'] : null,
        }
      : null
    const rawProg = raw['progress'] && typeof raw['progress'] === 'object' ? (raw['progress'] as Record<string, unknown>) : null
    let progress: ServerSelfUpgradeProgress | null = rawProg && typeof rawProg['phase'] === 'string'
      ? {
          phase: rawProg['phase'],
          percent: Number(rawProg['percent']) || 0,
          message: typeof rawProg['message'] === 'string' ? rawProg['message'] : '',
        }
      : null
    const rawErr = raw['error'] && typeof raw['error'] === 'object' ? (raw['error'] as Record<string, unknown>) : null
    let error = rawErr && typeof rawErr['code'] === 'string'
      ? {
          code: rawErr['code'],
          message: typeof rawErr['message'] === 'string' ? rawErr['message'] : rawErr['code'],
          ...(includeDiagnostics && typeof rawErr['detail'] === 'string' && rawErr['detail'] ? { detail: rawErr['detail'] } : {}),
        }
      : null
    let lastResult = sanitizeLastResult(raw['lastResult'], includeDiagnostics)
    const targetVersion = typeof raw['targetVersion'] === 'string' ? raw['targetVersion'] : null

    const curParsed = parseSemver(opts.currentVersion)
    const targetSatisfied = Boolean(
      curParsed && targetVersion && parseSemver(targetVersion) && compareSemver(curParsed.raw, targetVersion) >= 0,
    )
    const stagedSatisfied = Boolean(
      curParsed && staged?.version && parseSemver(staged.version) && compareSemver(curParsed.raw, staged.version) >= 0,
    )
    if (phase === 'applying' && targetSatisfied) {
      phase = 'done'
      staged = null
      error = null
      progress = { phase: 'done', percent: 100, message: `Upgraded server to v${opts.currentVersion}` }
      if (!lastResult || !lastResult.ok) {
        lastResult = { ok: true, toVersion: opts.currentVersion }
      }
    } else if ((phase === 'staged' || phase === 'staging') && (stagedSatisfied || (!staged && targetSatisfied))) {
      phase = 'idle'
      staged = null
      progress = null
    } else if (phase === 'error' && targetSatisfied) {
      phase = 'idle'
      error = null
      progress = null
    }

    return {
      supported: true,
      phase,
      currentVersion: opts.currentVersion,
      targetVersion,
      stagedVersion: staged?.version ?? null,
      staged,
      progress,
      lastResult,
      error,
      activeSessionsCount,
      updatedAt: typeof raw['updatedAt'] === 'number' ? raw['updatedAt'] : null,
    }
  }

  async function safeCountActive(): Promise<number> {
    try {
      return Math.max(0, Number(await opts.countActiveSessions()) || 0)
    } catch {
      return 0
    }
  }

  async function isSocketReachable(): Promise<boolean> {
    if (!socketPath) return false
    try {
      fs.accessSync(socketPath, fs.constants.R_OK | fs.constants.W_OK)
      return true
    } catch {
      return false
    }
  }

  async function getStatus(
    includeActiveSessions = true,
    statusOpts: { includeDiagnostics?: boolean } = {},
  ): Promise<ServerSelfUpgradeStatus> {
    const active = includeActiveSessions ? await safeCountActive() : 0
    const includeDiagnostics = statusOpts.includeDiagnostics !== false
    if (!(await isSocketReachable())) {
      return makeUnsupportedStatus(active)
    }
    try {
      const res = await socketRequest(socketPath, 'GET', '/status', undefined, socketTimeoutMs)
      if (res.status === 200 && res.data['ok'] === true) {
        return mapDaemonState(res.data, active, includeDiagnostics)
      }
      return makeUnsupportedStatus(active)
    } catch {
      return makeUnsupportedStatus(active)
    }
  }

  async function resolveStatusFromDaemonReply(
    rawState: unknown,
    activeSessionsCount: number,
  ): Promise<ServerSelfUpgradeStatus> {
    if (rawState && typeof rawState === 'object' && !Array.isArray(rawState) && (rawState as Record<string, unknown>)['available'] === true) {
      return mapDaemonState(rawState as Record<string, unknown>, activeSessionsCount, true)
    }
    return await getStatus(true, { includeDiagnostics: true })
  }

  async function resolveTrustedTarget(refresh = false): Promise<
    | { ok: true; alreadyUpToDate: true; currentVersion: string; latestVersion: string }
    | { ok: true; alreadyUpToDate: false; version: string; bundleUrl: string; bundleSha256: string }
    | { ok: false; code: string; message: string }
  > {
    let fetched
    try {
      fetched = await opts.getManifest({ refresh })
      // If a transient cached entry came from an unsigned mirror, force one fresh attempt before refusing.
      if (fetched.trust === 'mirror-unsigned' && !refresh) {
        fetched = await opts.getManifest({ refresh: true })
      }
    } catch (err) {
      return {
        ok: false,
        code: 'E_UPDATE_CHECK_FAILED',
        message: err instanceof Error ? err.message : 'Unable to load update manifest',
      }
    }
    if (fetched.trust === 'mirror-unsigned') {
      return {
        ok: false,
        code: 'E_UPDATE_CHECK_FAILED',
        message: 'Refusing unsigned third-party mirror manifest for server self-upgrade',
      }
    }
    const manifest = fetched.manifest
    const version = typeof manifest['version'] === 'string' ? manifest['version'].trim() : ''
    if (!parseSemver(version)) {
      return { ok: false, code: 'E_UPDATE_CHECK_FAILED', message: 'Manifest missing valid semver version' }
    }
    if (!isNewerVersion(version, opts.currentVersion)) {
      return { ok: true, alreadyUpToDate: true, currentVersion: opts.currentVersion, latestVersion: version }
    }
    const serverBlock = manifest['server'] && typeof manifest['server'] === 'object'
      ? (manifest['server'] as Record<string, unknown>)
      : null
    const asset = serverBlock?.[serverArch] && typeof serverBlock[serverArch] === 'object'
      ? (serverBlock[serverArch] as Record<string, unknown>)
      : null
    const bundleUrl = typeof asset?.['url'] === 'string' ? asset['url'].trim() : ''
    const bundleSha256 = typeof asset?.['sha256'] === 'string' ? asset['sha256'].trim().toLowerCase() : ''
    if (!bundleUrl || !/^[0-9a-f]{64}$/.test(bundleSha256)) {
      return {
        ok: false,
        code: 'E_SERVER_ASSET_MISSING',
        message: `Verified server bundle for ${serverArch} is missing in v${version}`,
      }
    }
    return { ok: true, alreadyUpToDate: false, version, bundleUrl, bundleSha256 }
  }

  async function stageLatest(input: { mirrorPrefix?: string; refresh?: boolean } = {}) {
    const active = await safeCountActive()
    if (!(await isSocketReachable())) {
      return {
        ok: false as const,
        code: 'E_SERVER_SELF_UPGRADE_UNAVAILABLE',
        message: 'Server self-upgrader daemon is not installed on this host',
        status: makeUnsupportedStatus(active),
      }
    }
    const rawMirror = typeof input.mirrorPrefix === 'string' ? input.mirrorPrefix.trim() : ''
    const safeMirror = rawMirror ? normalizeMirrorPrefix(rawMirror) : ''
    if (rawMirror && !safeMirror) {
      return {
        ok: false as const,
        code: 'E_UPDATE_MIRROR_INVALID',
        message: 'Invalid HTTPS mirror prefix',
        status: await getStatus(false),
      }
    }

    const target = await resolveTrustedTarget(Boolean(input.refresh))
    if (!target.ok) {
      return { ok: false as const, code: target.code, message: target.message, status: await getStatus(false) }
    }
    if (target.alreadyUpToDate) {
      return {
        ok: true as const,
        alreadyUpToDate: true,
        currentVersion: target.currentVersion,
        latestVersion: target.latestVersion,
        status: await getStatus(false),
      }
    }

    try {
      const res = await socketRequest(
        socketPath,
        'POST',
        '/stage',
        {
          version: target.version,
          ...(safeMirror ? { mirrorPrefix: safeMirror } : {}),
        },
        socketTimeoutMs,
      )
      const status = await resolveStatusFromDaemonReply(res.data['state'], active)
      if (res.data['ok'] === true) {
        return {
          ok: true as const,
          accepted: Boolean(res.data['accepted']),
          alreadyStaged: Boolean(res.data['alreadyStaged']),
          alreadyUpToDate: Boolean(res.data['alreadyUpToDate']),
          jobId: typeof res.data['jobId'] === 'string' ? res.data['jobId'] : undefined,
          targetVersion: target.version,
          status,
        }
      }
      return {
        ok: false as const,
        code: typeof res.data['code'] === 'string' ? res.data['code'] : 'E_SERVER_STAGE_FAILED',
        message: typeof res.data['message'] === 'string' ? res.data['message'] : 'Failed to stage server update',
        status,
      }
    } catch (err) {
      return {
        ok: false as const,
        code: 'E_SERVER_SELF_UPGRADE_UNAVAILABLE',
        message: err instanceof Error ? err.message : 'Upgrader daemon unreachable',
        status: makeUnsupportedStatus(active),
      }
    }
  }

  async function applyLatest(input: { force?: boolean; mirrorPrefix?: string; refresh?: boolean } = {}) {
    const active = await safeCountActive()
    if (!(await isSocketReachable())) {
      return {
        ok: false as const,
        code: 'E_SERVER_SELF_UPGRADE_UNAVAILABLE',
        message: 'Server self-upgrader daemon is not installed on this host',
        status: makeUnsupportedStatus(active),
      }
    }
    const rawMirror = typeof input.mirrorPrefix === 'string' ? input.mirrorPrefix.trim() : ''
    const safeMirror = rawMirror ? normalizeMirrorPrefix(rawMirror) : ''
    if (rawMirror && !safeMirror) {
      return {
        ok: false as const,
        code: 'E_UPDATE_MIRROR_INVALID',
        message: 'Invalid HTTPS mirror prefix',
        status: await getStatus(true),
      }
    }

    const target = await resolveTrustedTarget(Boolean(input.refresh))
    if (!target.ok) {
      return { ok: false as const, code: target.code, message: target.message, status: await getStatus(true) }
    }
    if (target.alreadyUpToDate) {
      return {
        ok: true as const,
        alreadyUpToDate: true,
        currentVersion: target.currentVersion,
        latestVersion: target.latestVersion,
        status: await getStatus(true),
      }
    }

    if (active > 0 && input.force !== true) {
      return {
        ok: false as const,
        needsForce: true,
        activeSessionsCount: active,
        code: 'E_SERVER_ACTIVE_SESSIONS',
        message: `Server has ${active} active running session(s)`,
        status: await getStatus(true),
      }
    }

    try {
      const res = await socketRequest(
        socketPath,
        'POST',
        '/apply',
        {
          version: target.version,
          force: input.force === true,
          ...(safeMirror ? { mirrorPrefix: safeMirror } : {}),
        },
        socketTimeoutMs,
      )
      const status = await resolveStatusFromDaemonReply(res.data['state'], active)
      if (res.data['ok'] === true) {
        return {
          ok: true as const,
          accepted: Boolean(res.data['accepted']),
          alreadyUpToDate: Boolean(res.data['alreadyUpToDate']),
          jobId: typeof res.data['jobId'] === 'string' ? res.data['jobId'] : undefined,
          fromVersion: opts.currentVersion,
          toVersion: target.version,
          status,
        }
      }
      return {
        ok: false as const,
        code: typeof res.data['code'] === 'string' ? res.data['code'] : 'E_SERVER_UPGRADE_FAILED',
        message: typeof res.data['message'] === 'string' ? res.data['message'] : 'Failed to start server upgrade',
        status,
      }
    } catch (err) {
      return {
        ok: false as const,
        code: 'E_SERVER_SELF_UPGRADE_UNAVAILABLE',
        message: err instanceof Error ? err.message : 'Upgrader daemon unreachable',
        status: makeUnsupportedStatus(active),
      }
    }
  }

  async function cancelStage() {
    const active = await safeCountActive()
    if (!(await isSocketReachable())) {
      return { ok: true as const, canceled: false, status: makeUnsupportedStatus(active) }
    }
    try {
      const res = await socketRequest(socketPath, 'POST', '/cancel', {}, socketTimeoutMs)
      const status = await resolveStatusFromDaemonReply(res.data['state'], active)
      return {
        ok: res.data['ok'] === true,
        canceled: Boolean(res.data['canceled']),
        ...(typeof res.data['code'] === 'string' ? { code: res.data['code'] } : {}),
        ...(typeof res.data['message'] === 'string' ? { message: res.data['message'] } : {}),
        status,
      }
    } catch {
      return { ok: false as const, canceled: false, code: 'E_SERVER_SELF_UPGRADE_UNAVAILABLE', status: makeUnsupportedStatus(active) }
    }
  }

  function startAutoStage() {
    if (env['AA_DISABLE_AUTO_SERVER_STAGE'] === '1') return
    stop()
    const runTick = () => {
      void stageLatest({ refresh: false }).catch(() => undefined)
    }
    initialTimer = setTimeout(runTick, initialStageDelayMs)
    initialTimer.unref?.()
    periodicTimer = setInterval(runTick, stageIntervalMs)
    periodicTimer.unref?.()
  }

  function stop() {
    if (initialTimer) {
      clearTimeout(initialTimer)
      initialTimer = null
    }
    if (periodicTimer) {
      clearInterval(periodicTimer)
      periodicTimer = null
    }
  }

  return {
    getStatus,
    stageLatest,
    applyLatest,
    cancelStage,
    startAutoStage,
    stop,
  }
}
