/**
 * Path normalization, boundary-safe prefix matching, deepest-project resolution, and slug helpers. Own work.
 */
import { createHash } from 'node:crypto'
import { ProtocolError } from '@anywhereai/protocol'

const WIN_DRIVE_RE = /^[A-Za-z]:[\\/]/
const WIN_DRIVE_NORM_RE = /^[A-Za-z]:\//
const WIN_DRIVE_ROOT_RE = /^[A-Za-z]:\/$/

/**
 * Normalize an absolute project/session path without resolving symlinks:
 * - Rejects NUL bytes, empty strings, relative paths, and `..` segments (`E_VALIDATION`)
 * - Preserves Windows UNC `//server/share` prefix while converting `\` -> `/`
 * - Upper-cases Windows drive letters (`c:\foo` -> `C:/foo`)
 * - Collapses duplicate internal `/` and strips trailing `/` (except `/` and `C:/`)
 */
export function normalizeProjectPath(raw: string): string {
  if (typeof raw !== 'string') throw new ProtocolError('E_VALIDATION', 'path must be a string')
  if (raw.includes('\0')) throw new ProtocolError('E_VALIDATION', 'NUL in path')
  const trimmed = raw.trim()
  if (trimmed.length === 0) throw new ProtocolError('E_VALIDATION', 'path must not be empty')

  const isUnc = trimmed.startsWith('\\\\') || (trimmed.startsWith('//') && /^\/\/[^/\\]+[\\/][^/\\]+/.test(trimmed))
  const isWinDrive = WIN_DRIVE_RE.test(trimmed)

  if (isUnc) {
    const rest = trimmed.slice(2).replace(/\\/g, '/').replace(/\/{2,}/g, '/')
    const parts = rest.split('/').filter((s, i) => !(i === rest.split('/').length - 1 && s === ''))
    if (parts.length < 2 || !parts[0] || !parts[1]) {
      throw new ProtocolError('E_VALIDATION', 'UNC path must include server and share')
    }
    if (parts.includes('..') || parts.includes('.')) {
      throw new ProtocolError('E_VALIDATION', 'path must not contain "." or ".." segments')
    }
    return '//' + parts.join('/')
  }

  if (isWinDrive) {
    let p = trimmed.replace(/\\/g, '/').replace(/\/{2,}/g, '/')
    p = p.replace(/^([a-z]):/, (_m, d: string) => d.toUpperCase() + ':')
    while (p.length > 3 && p.endsWith('/')) p = p.slice(0, -1)
    const segs = p.slice(3).split('/').filter(Boolean)
    if (segs.includes('..') || segs.includes('.')) {
      throw new ProtocolError('E_VALIDATION', 'path must not contain "." or ".." segments')
    }
    return WIN_DRIVE_ROOT_RE.test(p) ? p : `${p.slice(0, 2)}/${segs.join('/')}`
  }

  if (!trimmed.startsWith('/')) {
    throw new ProtocolError('E_VALIDATION', 'path must be an absolute path')
  }

  let p = trimmed.replace(/\/{2,}/g, '/')
  while (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1)
  const segs = p.split('/')
  if (segs.includes('..') || segs.includes('.')) {
    throw new ProtocolError('E_VALIDATION', 'path must not contain "." or ".." segments')
  }
  return p
}

export function isWindowsProjectPath(normalized: string): boolean {
  return WIN_DRIVE_NORM_RE.test(normalized) || normalized.startsWith('//')
}

/**
 * Boundary-safe containment check:
 * - `/work/app/sub` is within `/work/app`
 * - `/work/app2` is NOT within `/work/app`
 * - Windows drive and UNC paths are compared case-insensitively
 */
export function isPathWithinRoot(targetRaw: string, rootRaw: string): boolean {
  let target: string
  let root: string
  try {
    target = normalizeProjectPath(targetRaw)
    root = normalizeProjectPath(rootRaw)
  } catch {
    return false
  }
  const winTarget = isWindowsProjectPath(target)
  const winRoot = isWindowsProjectPath(root)
  if (winTarget !== winRoot) return false

  const t = winTarget ? target.toLowerCase() : target
  const r = winRoot ? root.toLowerCase() : root
  if (t === r) return true
  const prefix = r === '/' || WIN_DRIVE_ROOT_RE.test(r) ? r : r + '/'
  return t.startsWith(prefix)
}

/**
 * Given non-archived projects on the same `device_id`, return the one with the longest
 * boundary-matching `root_path` (or fallback `legacy_root_paths`) containing `cwdRaw`
 * (or any optional alias path such as `git_common_dir` for git worktrees).
 * Active `root_path` matches strictly outrank `legacy_root_paths` matches.
 */
export function pickDeepestProject<T extends { id: string; root_path: string; legacy_root_paths?: unknown }>(
  projects: readonly T[],
  cwdRaw: string,
  extraCwds?: readonly (string | null | undefined)[],
): T | undefined {
  const candidates: string[] = []
  const pushNorm = (raw: string | null | undefined): void => {
    if (typeof raw !== 'string' || raw.trim() === '') return
    try {
      const norm = normalizeProjectPath(raw)
      if (!candidates.includes(norm)) candidates.push(norm)
    } catch { /* ignore malformed candidate path */ }
  }
  pushNorm(cwdRaw)
  if (extraCwds) {
    for (const extra of extraCwds) pushNorm(extra)
  }
  if (candidates.length === 0) return undefined

  let bestPrimary: { project: T; len: number; candIdx: number } | undefined
  let bestLegacy: { project: T; len: number; candIdx: number } | undefined

  const tryMatch = (
    project: T,
    rootRaw: string,
    isLegacy: boolean,
  ): void => {
    let normRoot: string
    try {
      normRoot = normalizeProjectPath(rootRaw)
    } catch {
      return
    }
    const len = normRoot.length
    for (let candIdx = 0; candIdx < candidates.length; candIdx++) {
      const normCwd = candidates[candIdx]!
      if (!isPathWithinRoot(normCwd, normRoot)) continue
      const current = isLegacy ? bestLegacy : bestPrimary
      const better = !current
        || candIdx < current.candIdx
        || (candIdx === current.candIdx && len > current.len)
        || (candIdx === current.candIdx && len === current.len && project.id < current.project.id)
      if (better) {
        if (isLegacy) bestLegacy = { project, len, candIdx }
        else bestPrimary = { project, len, candIdx }
      }
      break
    }
  }

  for (const project of projects) {
    tryMatch(project, project.root_path, false)
    if (Array.isArray(project.legacy_root_paths)) {
      for (const leg of project.legacy_root_paths) {
        if (typeof leg === 'string' && leg.trim() !== '') {
          tryMatch(project, leg, true)
        }
      }
    }
  }
  return bestPrimary?.project ?? bestLegacy?.project
}

export function basenameOfPath(normPath: string): string {
  if (normPath === '/') return 'root'
  if (WIN_DRIVE_ROOT_RE.test(normPath)) return normPath.slice(0, 1)
  const clean = normPath.replace(/\/+$/, '')
  const idx = clean.lastIndexOf('/')
  const base = idx >= 0 ? clean.slice(idx + 1) : clean
  return base || 'project'
}

export function slugifyProjectName(name: string): string {
  const ascii = name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120)
    .replace(/-+$/g, '')
  if (ascii.length > 0) return ascii
  const h = createHash('sha256').update(name, 'utf8').digest('hex').slice(0, 8)
  return `project-${h}`
}
