/**
 * Cross-platform workspace directory browsing helpers (Windows drive enumeration, parent/crumb
 * resolution, canonical path normalization, and symlink/NTFS-junction deduplication).
 * Parameterized by `isWin` so every Windows path rule is deterministically unit-testable on POSIX hosts.
 */
import { stat } from 'node:fs/promises'
import { posix, win32 } from 'node:path'
import { WORKSPACE_DRIVES_ROOT } from '@anywhereai/protocol'

export { WORKSPACE_DRIVES_ROOT }

export const WINDOWS_DRIVE_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('')
const WIN_BARE_DRIVE_RE = /^[A-Za-z]:$/
const WIN_DRIVE_ROOT_RE = /^[A-Za-z]:[\\/]$/

export interface RawWorkspaceDirEntry {
  name: string
  path: string
  hidden?: true
  isSymlink: boolean
}

export interface WorkspaceDirEntry {
  name: string
  path: string
  hidden?: true
}

export interface WorkspaceDriveEntry {
  name: string
  path: string
  kind: 'drive'
}

export interface ListWindowsDrivesOptions {
  statFn?: (drivePath: string) => Promise<{ isDirectory(): boolean }>
  timeoutMs?: number
}

/** Normalize bare Windows drive input (`D:` -> `D:\`) and uppercase leading drive letter on Windows. */
export function normalizeWinDriveInput(candidate: string, isWin: boolean): string {
  if (!isWin) return candidate
  if (WIN_BARE_DRIVE_RE.test(candidate)) return `${candidate[0]!.toUpperCase()}:\\`
  if (/^[a-z]:[\\/]/.test(candidate)) return `${candidate[0]!.toUpperCase()}${candidate.slice(1)}`
  return candidate
}

/** Uppercase the leading drive letter and strip redundant trailing separators on non-drive Windows roots (e.g. UNC). */
export function normalizeWinDriveLetter(target: string, isWin: boolean): string {
  if (!isWin) return target
  let out = /^[a-z]:/.test(target) ? `${target[0]!.toUpperCase()}${target.slice(1)}` : target
  while (out.length > 3 && out.endsWith('\\') && !WIN_DRIVE_ROOT_RE.test(out)) {
    out = out.slice(0, -1)
  }
  return out
}

/** Canonical comparison key for deduplicating paths pointing to the same directory. */
export function canonicalWorkspacePathKey(target: string, isWin: boolean): string {
  if (isWin) {
    const norm = normalizeWinDriveLetter(win32.normalize(normalizeWinDriveInput(target, true)), true)
    return norm.toLowerCase()
  }
  let norm = posix.normalize(target)
  while (norm.length > 1 && norm.endsWith('/')) norm = norm.slice(0, -1)
  return norm
}

/**
 * Parent directory one level up:
 *  - On Windows: a drive root (`C:\`, `D:\`) or UNC share root (`\\server\share`) steps up to `WORKSPACE_DRIVES_ROOT`
 *    so the user can switch drives without typing a drive letter manually.
 *  - On POSIX: `/` has no parent (`undefined`).
 */
export function workspaceParentFor(target: string, isWin: boolean): string | undefined {
  const pathOps = isWin ? win32 : posix
  const clean = normalizeWinDriveLetter(target, isWin)
  const up = normalizeWinDriveLetter(pathOps.dirname(clean), isWin)
  if (up === clean) return isWin ? WORKSPACE_DRIVES_ROOT : undefined
  return up
}

/** Breadcrumb chain from the filesystem root (`/` or Windows drive/UNC root) down to `target`. */
export function workspaceCrumbsFor(
  target: string,
  isWin: boolean,
  limit: number,
): Array<{ name: string; path: string }> {
  const pathOps = isWin ? win32 : posix
  const crumbs: Array<{ name: string; path: string }> = []
  let at = normalizeWinDriveLetter(target, isWin)
  for (;;) {
    const up = normalizeWinDriveLetter(pathOps.dirname(at), isWin)
    const name = up === at ? at : (pathOps.basename(at) || at)
    crumbs.unshift({ name, path: at })
    if (up === at) break
    at = up
  }
  return crumbs.slice(-limit)
}

function entryMatchesTargetBasename(entry: RawWorkspaceDirEntry, isWin: boolean): boolean {
  const pathOps = isWin ? win32 : posix
  const base = pathOps.basename(entry.path)
  if (!base) return false
  return isWin ? base.toLowerCase() === entry.name.toLowerCase() : base === entry.name
}

function compareEntryNames(a: string, b: string): number {
  const al = a.toLowerCase()
  const bl = b.toLowerCase()
  if (al !== bl) return al < bl ? -1 : 1
  return a < b ? -1 : a > b ? 1 : 0
}

function isPreferredDirEntry(
  candidate: RawWorkspaceDirEntry,
  existing: RawWorkspaceDirEntry,
  isWin: boolean,
): boolean {
  // Real directories always beat symlinks/NTFS junctions pointing to the same canonical target
  // (e.g. `Users` over `Documents and Settings`, `Default` over `Default User`, `Documents` over `My Documents`).
  if (!candidate.isSymlink && existing.isSymlink) return true
  if (candidate.isSymlink && !existing.isSymlink) return false
  // Non-hidden entries beat hidden entries.
  if (!candidate.hidden && existing.hidden) return true
  if (candidate.hidden && !existing.hidden) return false
  // Matching target basename beats an alias name.
  const candBase = entryMatchesTargetBasename(candidate, isWin)
  const existBase = entryMatchesTargetBasename(existing, isWin)
  if (candBase && !existBase) return true
  if (!candBase && existBase) return false
  // Deterministic alphabetical tie-break.
  return compareEntryNames(candidate.name, existing.name) < 0
}

/**
 * Deduplicate directory entries that resolve to the same canonical target path (eliminating duplicate
 * Windows NTFS legacy junctions and duplicate POSIX symlink aliases), sort case-insensitively, and cap to `limit`.
 */
export function dedupeWorkspaceDirEntries(
  rawEntries: readonly RawWorkspaceDirEntry[],
  isWin: boolean,
  limit: number,
): WorkspaceDirEntry[] {
  const byTarget = new Map<string, RawWorkspaceDirEntry>()
  for (const raw of rawEntries) {
    const normalizedPath = normalizeWinDriveLetter(raw.path, isWin)
    const entry: RawWorkspaceDirEntry = normalizedPath === raw.path ? raw : { ...raw, path: normalizedPath }
    const key = canonicalWorkspacePathKey(entry.path, isWin)
    const existing = byTarget.get(key)
    if (!existing || isPreferredDirEntry(entry, existing, isWin)) {
      byTarget.set(key, entry)
    }
  }
  const dirs: WorkspaceDirEntry[] = []
  for (const entry of byTarget.values()) {
    dirs.push({
      name: entry.name,
      path: entry.path,
      ...(entry.hidden ? { hidden: true as const } : {}),
    })
  }
  dirs.sort((a, b) => compareEntryNames(a.name, b.name))
  return dirs.slice(0, limit)
}

/**
 * Enumerate real accessible Windows drive roots (`C:\`, `D:\`, `E:\`, ...) by probing `A:\`..`Z:\` in parallel
 * with a bounded deadline so a disconnected/stale mapped network drive never stalls the picker.
 */
export async function listWindowsDrives(
  opts: ListWindowsDrivesOptions = {},
): Promise<WorkspaceDriveEntry[]> {
  const statFn = opts.statFn ?? ((p: string) => stat(p))
  const timeoutMs = opts.timeoutMs ?? 1_500
  const found = new Set<string>()
  let done = false

  const probes = WINDOWS_DRIVE_LETTERS.map(async (letter) => {
    const root = `${letter}:\\`
    try {
      const st = await statFn(root)
      if (!done && st.isDirectory()) found.add(root)
    } catch {
      // Drive absent, empty removable/optical media slot, or inaccessible.
    }
  })

  let timer: ReturnType<typeof setTimeout> | undefined
  const allProbes = Promise.all(probes)
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
  })

  try {
    await Promise.race([allProbes, deadline])
  } finally {
    done = true
    if (timer !== undefined) clearTimeout(timer)
  }

  return WINDOWS_DRIVE_LETTERS
    .map((letter) => `${letter}:\\`)
    .filter((root) => found.has(root))
    .map((root) => ({ name: root, path: root, kind: 'drive' as const }))
}
