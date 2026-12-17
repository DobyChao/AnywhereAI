/**
 * Pure workspace helpers (no React, no network — unit-tested by scripts/live-api.mjs).
 *
 * A "workspace" is a directory that exists on ONE device: the UI only ever names paths that device
 * reported (`recentProjects`, browse results), and every request carries that device's id. These
 * helpers turn such paths into menu rows (folder name + grey parent suffix + one current check) and
 * decide when an agent's existing session is blank, so a new-chat click reuses it (DSH parity)
 * instead of opening a second empty session.
 */

import { isPathWithinRoot, sameWorkspacePath, tryNormalizeProjectPath } from '../../lib/api/projects'

/** One row of the workspace menu. */
export interface WorkspaceRow {
  /** The directory (row identity). */
  readonly path: string
  /** Last path segment — the row's title. */
  readonly name: string
  /** Directory part shown grey after the name; '' at a filesystem root. */
  readonly suffix: string
  /** The device's default workspace (always listed first). */
  readonly isDefault: boolean
  /** The session's effective working directory (trailing check). */
  readonly current: boolean
}

/** Path segments with empty segments dropped: `/a/b/` → ['a', 'b']. */
export function pathSegments(path: string): string[] {
  return path.split(/[\\/]+/).filter((segment) => segment.length > 0)
}

/** Last non-empty segment of a path (the whole path when it has none). */
export function basenameOf(path: string): string {
  return pathSegments(path).at(-1) ?? path
}

/** Directory part of a path without a trailing separator; '' when the parent is a filesystem root. */
export function parentPath(path: string): string {
  const trimmed = path.replace(/[\\/]+$/, '')
  if (/^(?:\\\\|\/\/)[^/\\]+[\\/][^/\\]+$/.test(trimmed)) return ''
  const cut = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  if (cut <= 0) return ''
  const parent = trimmed.slice(0, cut)
  return /^[A-Za-z]:$/.test(parent) ? `${parent}${trimmed[cut]}` : parent
}

/**
 * The menu rows: the device default first, then the recently used directories (deduped, order kept —
 * the device reports recents most-recent first). `currentCwd` is the session's working directory;
 * absent means "no explicit directory", i.e. the device default is effective. Exactly one row is
 * `current`.
 */
export function workspaceRows(
  defaultCwd: string | undefined,
  recentProjects: readonly string[],
  currentCwd: string | undefined,
): WorkspaceRow[] {
  const paths: string[] = []
  const add = (path: string | undefined): void => {
    if (path && !paths.some((existing) => sameWorkspacePath(existing, path))) paths.push(path)
  }
  add(defaultCwd)
  for (const path of recentProjects) add(path)
  const current = currentCwd ?? defaultCwd
  return paths.map((path) => ({
    path,
    name: basenameOf(path),
    suffix: parentPath(path),
    isDefault: sameWorkspacePath(path, defaultCwd),
    current: sameWorkspacePath(path, current),
  }))
}

/** The subset of a session the blank rule reads (the UI `Session` / a hub SessionMeta projection). */
export interface BlankSessionInput {
  readonly state: string
  readonly titleSource?: string
  readonly queued?: number
  readonly pendingCount?: number
}

/**
 * A session is blank when nothing ever happened in it: the placeholder title is untouched (the hub
 * names a session from its first message, so `titleSource` stays `default` exactly while there are
 * no events — the chat page only holds history for warm sessions), nothing is queued for a running
 * turn, and nothing waits on the user. Such a session is what `+` should enter instead of creating
 * another one.
 */
export function isBlankSession(session: BlankSessionInput): boolean {
  if (session.state === 'archived' || session.state === 'running' || session.state === 'waiting_user') return false
  if ((session.queued ?? 0) > 0 || (session.pendingCount ?? 0) > 0) return false
  return session.titleSource === 'default'
}

/** The first blank session of `agentId` (session lists are ordered by last activity). */
export function findBlankSession<T extends BlankSessionInput & { readonly agentId: string }>(
  sessions: readonly T[],
  agentId: string,
): T | undefined {
  return sessions.find((session) => session.agentId === agentId && isBlankSession(session))
}

/**
 * Where `+` should go for an agent.
 *
 * Reuse is only worth a click when it lands you somewhere ELSE: an untouched blank session of the same agent is entered
 * instead of opening yet another empty conversation (DSH behaviour). But when the blank one is the session you are
 * already looking at, "reuse" would be a no-op — the button would appear dead (user report: "新建会话窗口甚至都没变").
 * In that case the caller creates a fresh session (and retires the previous blank), so every press visibly opens a
 * new conversation window.
 */
export function resolveNewSessionTarget<T extends BlankSessionInput & { readonly id: string; readonly agentId: string }>(
  sessions: readonly T[],
  agentId: string,
  selectedId?: string,
): T | undefined {
  return sessions.find((session) => session.agentId === agentId && session.id !== selectedId && isBlankSession(session))
}

/** Filter workspace rows to remain strictly within `rootPath`, ensuring `rootPath` itself is always offered. */
export function filterLockedWorkspaces(
  rows: readonly WorkspaceRow[],
  rootPath: string,
  currentCwd?: string,
): WorkspaceRow[] {
  const clean = tryNormalizeProjectPath(rootPath) ?? rootPath
  const kept: WorkspaceRow[] = []
  for (const row of rows) {
    if (!isPathWithinRoot(row.path, rootPath)) continue
    const dupIdx = kept.findIndex((existing) => sameWorkspacePath(existing.path, row.path))
    if (dupIdx >= 0) {
      if (currentCwd === undefined && row.current && !kept[dupIdx]!.current) {
        kept[dupIdx] = { ...kept[dupIdx]!, current: true }
      }
      continue
    }
    kept.push(
      currentCwd !== undefined
        ? { ...row, current: sameWorkspacePath(row.path, currentCwd) }
        : row,
    )
  }
  if (!kept.some((row) => sameWorkspacePath(row.path, clean) || sameWorkspacePath(row.path, rootPath))) {
    kept.unshift({
      path: clean,
      name: basenameOf(clean),
      suffix: parentPath(clean),
      isDefault: false,
      current: currentCwd !== undefined && (sameWorkspacePath(currentCwd, clean) || sameWorkspacePath(currentCwd, rootPath)),
    })
  }
  return kept
}

/** Route prefix for the unsaved "new session" composer page: `#/chat/new~<agent ui id>[~prj~<projectId>]`. Nothing is created until the first message. */
export const DRAFT_PREFIX = 'new~'
const DRAFT_PROJ_SEP = '~prj~'
export function draftParamOf(agentId: string, projectId?: string): string {
  return projectId ? `${DRAFT_PREFIX}${agentId}${DRAFT_PROJ_SEP}${projectId}` : DRAFT_PREFIX + agentId
}
/** The agent id carried by a draft route param, or undefined for a real session/agent route. */
export function draftAgentOf(param: string | undefined): string | undefined {
  if (!param?.startsWith(DRAFT_PREFIX)) return undefined
  const body = param.slice(DRAFT_PREFIX.length)
  const sep = body.indexOf(DRAFT_PROJ_SEP)
  const id = sep >= 0 ? body.slice(0, sep) : body
  return id.length > 0 ? id : undefined
}
/** Optional project id carried by a draft route param. */
export function draftProjectOf(param: string | undefined): string | undefined {
  if (!param?.startsWith(DRAFT_PREFIX)) return undefined
  const body = param.slice(DRAFT_PREFIX.length)
  const sep = body.indexOf(DRAFT_PROJ_SEP)
  if (sep < 0) return undefined
  const pid = body.slice(sep + DRAFT_PROJ_SEP.length)
  return pid.length > 0 ? pid : undefined
}

export interface DraftCandidateAgent {
  readonly id: string
  readonly kind: string
  readonly deviceId?: string | null
  readonly state?: string
}

/**
 * Fallback agent to display the unsaved "Start a new session" (`DraftSession`) screen for when no
 * active session or explicit `new~<agent>` route is matched:
 *  - Explicit `#/chat/<agentId>` (from Console, archive, deep-link, or browser Back) for a non-Bot
 *    agent with no sessions -> show that agent's draft composer immediately (never a dead-end empty screen).
 *  - Bare desktop `#/chat` when zero sessions exist across all agents -> pick the first available
 *    non-Bot agent (preferring non-offline) so the user lands directly on an interactive composer.
 *  - Never overrides an active session, explicit `new~` draft, loading state, bare mobile root,
 *    single-session Bot, or unattached live agent lacking a `deviceId`.
 */
export function resolveImplicitDraftAgent<T extends DraftCandidateAgent>(opts: {
  param?: string
  hasSelected: boolean
  hasExplicitDraft: boolean
  loading: boolean
  phone: boolean
  liveOn: boolean
  agents: readonly T[]
  sidebarAgents?: readonly T[]
}): T | undefined {
  const { param, hasSelected, hasExplicitDraft, loading, phone, liveOn, agents, sidebarAgents } = opts
  if (hasSelected || hasExplicitDraft || loading) return undefined
  const isDraftEligible = (agent: T): boolean =>
    agent.kind !== 'super' && agent.kind !== 'server-bot' && (!liveOn || Boolean(agent.deviceId))

  if (param) {
    const matched = agents.find((agent) => agent.id === param)
    return matched && isDraftEligible(matched) ? matched : undefined
  }
  if (phone) return undefined
  const pool = sidebarAgents && sidebarAgents.length > 0 ? sidebarAgents : agents
  return (
    pool.find((agent) => isDraftEligible(agent) && agent.state !== 'offline')
    ?? pool.find((agent) => isDraftEligible(agent))
  )
}

/** Route prefix for mobile Level 2 pushed Project Detail: `#/chat/prj~<projectId>`. */
export const PROJECT_PARAM_PREFIX = 'prj~'
export function projectParamOf(projectId: string): string {
  return `${PROJECT_PARAM_PREFIX}${projectId}`
}
export function projectIdOfParam(param: string | undefined): string | undefined {
  if (!param) return undefined
  if (param.startsWith(PROJECT_PARAM_PREFIX)) {
    const id = param.slice(PROJECT_PARAM_PREFIX.length)
    return id.length > 0 ? id : undefined
  }
  return undefined
}
export function deepLinkProjectIdOf(param: string | undefined): string | undefined {
  if (!param) return undefined
  const byPrj = projectIdOfParam(param)
  if (byPrj) return byPrj
  if (param.startsWith('project:')) {
    const id = param.slice('project:'.length)
    return id.length > 0 ? id : undefined
  }
  return undefined
}
