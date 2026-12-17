/**
 * Frontend Project API client & pure path/doc-binding helpers (zero React, zero zod).
 * Path semantics mirror `server/core/src/projects/paths.ts` (POSIX + Windows drive + UNC) so
 * auto-attribution previews, locked workspace filtering, and doc matching agree 100% with Core.
 */
import type {
  CollectProjectSessionsInput,
  CreateProjectInput,
  PatchProjectInput,
  PatchSessionProjectInput,
  ProjectBoard,
  ProjectBotAction,
  ProjectDocMode,
  ProjectStatus,
  ProjectView,
} from '../../data/types'
import type { HubClient } from './client'
import { hubClient } from './index'
import { mapProjectBoard, mapProjectView, parseProjectsResponse } from './mappers'
import type { SessionMeta } from './protocol'

const WIN_DRIVE_RE = /^[A-Za-z]:[\\/]/
const WIN_DRIVE_NORM_RE = /^[A-Za-z]:\//
const WIN_DRIVE_ROOT_RE = /^[A-Za-z]:\/$/

/**
 * Normalize an absolute project/session path without resolving symlinks.
 * Throws on empty, NUL, relative, or `.`/`..` segment paths.
 */
export function normalizeProjectPath(raw: string): string {
  if (typeof raw !== 'string') throw new Error('path must be a string')
  if (raw.includes('\0')) throw new Error('NUL in path')
  const trimmed = raw.trim()
  if (trimmed.length === 0) throw new Error('path must not be empty')

  const isUnc = trimmed.startsWith('\\\\') || (trimmed.startsWith('//') && /^\/\/[^/\\]+[\\/][^/\\]+/.test(trimmed))
  const isWinDrive = WIN_DRIVE_RE.test(trimmed)

  if (isUnc) {
    const rest = trimmed.slice(2).replace(/\\/g, '/').replace(/\/{2,}/g, '/')
    const rawParts = rest.split('/')
    const parts = rawParts.filter((s, i) => !(i === rawParts.length - 1 && s === ''))
    if (parts.length < 2 || !parts[0] || !parts[1]) {
      throw new Error('UNC path must include server and share')
    }
    if (parts.includes('..') || parts.includes('.')) {
      throw new Error('path must not contain "." or ".." segments')
    }
    return '//' + parts.join('/')
  }

  if (isWinDrive) {
    let p = trimmed.replace(/\\/g, '/').replace(/\/{2,}/g, '/')
    p = p.replace(/^([a-z]):/, (_m, d: string) => d.toUpperCase() + ':')
    while (p.length > 3 && p.endsWith('/')) p = p.slice(0, -1)
    const segs = p.slice(3).split('/').filter(Boolean)
    if (segs.includes('..') || segs.includes('.')) {
      throw new Error('path must not contain "." or ".." segments')
    }
    return WIN_DRIVE_ROOT_RE.test(p) ? p : `${p.slice(0, 2)}/${segs.join('/')}`
  }

  if (!trimmed.startsWith('/')) {
    throw new Error('path must be an absolute path')
  }

  let p = trimmed.replace(/\/{2,}/g, '/')
  while (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1)
  const segs = p.split('/')
  if (segs.includes('..') || segs.includes('.')) {
    throw new Error('path must not contain "." or ".." segments')
  }
  return p
}

export function tryNormalizeProjectPath(raw: string | undefined | null): string | null {
  if (!raw) return null
  try {
    return normalizeProjectPath(raw)
  } catch {
    return null
  }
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

export function pathsEqual(aRaw: string, bRaw: string): boolean {
  const a = tryNormalizeProjectPath(aRaw)
  const b = tryNormalizeProjectPath(bRaw)
  if (!a || !b) return false
  const winA = isWindowsProjectPath(a)
  const winB = isWindowsProjectPath(b)
  if (winA !== winB) return false
  return winA ? a.toLowerCase() === b.toLowerCase() : a === b
}

/** True when two non-empty path strings are identical OR normalize to the same POSIX/Windows/UNC project path. */
export function sameWorkspacePath(a: string | undefined | null, b: string | undefined | null): boolean {
  if (!a || !b) return false
  return a === b || pathsEqual(a, b)
}

export function basenameOfPath(rawPath: string): string {
  const norm = tryNormalizeProjectPath(rawPath) ?? rawPath.trim()
  if (!norm) return 'project'
  if (norm === '/') return 'root'
  if (WIN_DRIVE_ROOT_RE.test(norm)) return norm.slice(0, 1)
  const clean = norm.replace(/[\\/]+$/, '')
  const cut = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'))
  const base = cut >= 0 ? clean.slice(cut + 1) : clean
  return base || 'project'
}

/** Browser-safe slugifier matching Core ASCII behavior with deterministic FNV-1a fallback for non-ASCII names. */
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
  let h = 0x811c9dc5
  for (let i = 0; i < name.length; i++) {
    h ^= name.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return `project-${(h >>> 0).toString(16).padStart(8, '0')}`
}

/** Given non-archived projects on the same `deviceId`, return the one with the longest boundary-matching `rootPath`. */
export function pickDeepestProject<T extends { id: string; rootPath: string }>(
  projects: readonly T[],
  cwdRaw: string,
): T | undefined {
  const normCwd = tryNormalizeProjectPath(cwdRaw)
  if (!normCwd) return undefined
  let best: { project: T; len: number } | undefined
  for (const project of projects) {
    const normRoot = tryNormalizeProjectPath(project.rootPath)
    if (!normRoot || !isPathWithinRoot(normCwd, normRoot)) continue
    const len = normRoot.length
    if (!best || len > best.len || (len === best.len && project.id < best.project.id)) {
      best = { project, len }
    }
  }
  return best?.project
}

export function normalizeProjectDocPath(raw: string): string {
  return raw.trim().replace(/^\/+|\/+$/g, '').replace(/\.md$/i, '')
}

/** Resolve the 3-state Vault document default when enabling/creating a Managed Project. */
export function resolveProjectDocDefault(opts: {
  existingDocPath?: string | null
  slug: string
  availableDocs: readonly string[]
}): { mode: ProjectDocMode; matchedPath: string | null; targetPath: string } {
  const normalizedDocs = new Set(opts.availableDocs.map(normalizeProjectDocPath).filter(Boolean))
  const safeSlug = opts.slug || 'project'
  const folderTarget = `projects/${safeSlug}/index`
  const legacyTarget = `projects/${safeSlug}`
  const explicit = opts.existingDocPath ? normalizeProjectDocPath(opts.existingDocPath) : ''
  if (explicit && normalizedDocs.has(explicit)) {
    return { mode: 'existing', matchedPath: explicit, targetPath: explicit }
  }
  if (normalizedDocs.has(folderTarget)) {
    return { mode: 'existing', matchedPath: folderTarget, targetPath: folderTarget }
  }
  if (normalizedDocs.has(legacyTarget)) {
    return { mode: 'existing', matchedPath: legacyTarget, targetPath: legacyTarget }
  }
  return { mode: 'create_template', matchedPath: null, targetPath: explicit || folderTarget }
}

/** Compute next `docPath` when the user switches 3-state Vault doc mode in `ProjectModal`. */
export function resolveDocPathOnModeSelect(opts: {
  nextMode: ProjectDocMode
  currentDocPath: string
  effectiveSlug: string
  matchedDocPath: string | null
  availableDocs: readonly string[]
}): string {
  if (opts.nextMode === 'none') return ''
  if (opts.nextMode === 'existing') {
    const normalizedDocs = new Set(opts.availableDocs.map(normalizeProjectDocPath).filter(Boolean))
    const matched = opts.matchedDocPath ? normalizeProjectDocPath(opts.matchedDocPath) : ''
    if (matched && normalizedDocs.has(matched)) {
      return matched
    }
    const current = opts.currentDocPath ? normalizeProjectDocPath(opts.currentDocPath) : ''
    if (current && normalizedDocs.has(current)) {
      return current
    }
    return normalizedDocs.values().next().value ?? ''
  }
  return `projects/${opts.effectiveSlug || 'project'}/index`
}

export interface ProjectDetailResponse {
  project: ProjectView
  sessions: SessionMeta[]
  deviceOnline: boolean
  availableAgents: Array<{ id: string; name?: string; kind: string; state?: string; deviceId: string }>
}

export interface CreateProjectResponse {
  project: ProjectView
  collectedSessions: number
  collectedSessionIds: string[]
}

export interface DeleteProjectResponse {
  deleted: true
  alreadyDeleted?: boolean
  projectId: string
  deletedSessionIds: string[]
  detachedSessionIds: string[]
}

/** Creating/configuring/archiving a project with a Project Bot invokes device bot RPCs + doc commits; exceed the 15 s default. */
export const PROJECT_BOT_MUTATION_TIMEOUT_MS = 60_000

export function createProjectsApi(client: HubClient) {
  return {
    async list(query?: { status?: ProjectStatus | 'all'; deviceId?: string; includeStats?: boolean }): Promise<ProjectView[]> {
      const q: Record<string, string | undefined> = {}
      if (query?.status) q.status = query.status
      if (query?.deviceId) q.deviceId = query.deviceId
      if (query?.includeStats !== undefined) q.includeStats = String(query.includeStats)
      const res = await client.get<{ projects?: unknown[] }>('/api/v1/projects', Object.keys(q).length ? { query: q } : undefined)
      return parseProjectsResponse(res)
    },

    async get(id: string): Promise<ProjectDetailResponse> {
      const res = await client.get<{
        project: unknown
        sessions?: SessionMeta[]
        deviceOnline?: boolean
        availableAgents?: Array<{ id: string; name?: string; kind: string; state?: string; deviceId: string }>
      }>(`/api/v1/projects/${encodeURIComponent(id)}`)
      const project = mapProjectView(res.project)
      if (!project) throw new Error(`Invalid project payload for ${id}`)
      return {
        project,
        sessions: Array.isArray(res.sessions) ? res.sessions : [],
        deviceOnline: res.deviceOnline === true,
        availableAgents: Array.isArray(res.availableAgents) ? res.availableAgents : [],
      }
    },

    async create(input: CreateProjectInput): Promise<CreateProjectResponse> {
      const res = await client.post<{ project: unknown; collectedSessions?: number; collectedSessionIds?: string[] }>(
        '/api/v1/projects',
        input,
        { timeoutMs: PROJECT_BOT_MUTATION_TIMEOUT_MS },
      )
      const project = mapProjectView(res.project)
      if (!project) throw new Error('Invalid project payload from create')
      return {
        project,
        collectedSessions: typeof res.collectedSessions === 'number' ? res.collectedSessions : 0,
        collectedSessionIds: Array.isArray(res.collectedSessionIds) ? res.collectedSessionIds : [],
      }
    },

    async patch(id: string, input: PatchProjectInput): Promise<ProjectView> {
      const res = await client.patch<{ project: unknown }>(`/api/v1/projects/${encodeURIComponent(id)}`, input)
      const project = mapProjectView(res.project)
      if (!project) throw new Error(`Invalid project payload from patch ${id}`)
      return project
    },

    async archive(id: string): Promise<ProjectView> {
      const res = await client.delete<{ project: unknown }>(`/api/v1/projects/${encodeURIComponent(id)}`, {
        timeoutMs: PROJECT_BOT_MUTATION_TIMEOUT_MS,
      })
      const project = mapProjectView(res.project)
      if (!project) throw new Error(`Invalid project payload from archive ${id}`)
      return project
    },

    async remove(id: string, opts?: { deleteSessions?: boolean }): Promise<DeleteProjectResponse> {
      const query: Record<string, string> = { permanent: 'true' }
      if (opts?.deleteSessions === true) query.deleteSessions = 'true'
      const res = await client.delete<Partial<DeleteProjectResponse>>(`/api/v1/projects/${encodeURIComponent(id)}`, {
        query,
        timeoutMs: PROJECT_BOT_MUTATION_TIMEOUT_MS,
      })
      return {
        deleted: true,
        ...(res?.alreadyDeleted ? { alreadyDeleted: true } : {}),
        projectId: typeof res?.projectId === 'string' ? res.projectId : id,
        deletedSessionIds: Array.isArray(res?.deletedSessionIds)
          ? res.deletedSessionIds.filter((x): x is string => typeof x === 'string')
          : [],
        detachedSessionIds: Array.isArray(res?.detachedSessionIds)
          ? res.detachedSessionIds.filter((x): x is string => typeof x === 'string')
          : [],
      }
    },

    async configureBot(id: string, action: ProjectBotAction): Promise<ProjectView> {
      const res = await client.post<{ project: unknown }>(
        `/api/v1/projects/${encodeURIComponent(id)}/bot`,
        action,
        { timeoutMs: PROJECT_BOT_MUTATION_TIMEOUT_MS },
      )
      const project = mapProjectView(res.project)
      if (!project) throw new Error(`Invalid project payload from configureBot ${id}`)
      return project
    },

    async collectSessions(id: string, input?: CollectProjectSessionsInput): Promise<{ collected: number; sessionIds: string[] }> {
      return client.post<{ collected: number; sessionIds: string[] }>(
        `/api/v1/projects/${encodeURIComponent(id)}/sessions/collect`,
        input ?? {},
      )
    },

    async setSessionProject(sessionId: string, input: PatchSessionProjectInput): Promise<SessionMeta> {
      const res = await client.patch<{ session: SessionMeta }>(`/api/v1/sessions/${encodeURIComponent(sessionId)}/project`, input)
      return res.session
    },

    async getBoard(id: string): Promise<ProjectBoard | null> {
      const res = await client.get<unknown>(`/api/v1/projects/${encodeURIComponent(id)}/board`)
      return mapProjectBoard(res)
    },
  }
}

export const projectsApi = createProjectsApi(hubClient)

/** Resolve the i18n key for a project's governance boundary note across the 3 `codeWritePolicy` tiers. */
export function projectBoundaryDenyKey(
  codeWritePolicy?: 'project_code' | 'repo_markdown' | 'vault_only' | null,
): 'projects.inspector.boundaryDeny.project_code' | 'projects.inspector.boundaryDeny.repo_markdown' | 'projects.inspector.boundaryDeny.vault_only' {
  if (codeWritePolicy === 'vault_only') return 'projects.inspector.boundaryDeny.vault_only'
  if (codeWritePolicy === 'repo_markdown') return 'projects.inspector.boundaryDeny.repo_markdown'
  return 'projects.inspector.boundaryDeny.project_code'
}
