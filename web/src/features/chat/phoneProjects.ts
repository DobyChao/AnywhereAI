/**
 * Pure helpers for mobile (<720px) chat list, 3-way filter, project rows, running-agent strip & push-nav Level 2 Project Detail (Feature 23).
 * Zero React dependencies — unit-tested directly by `web/test/projects-m5.test.ts`.
 */
import type { Agent, Device, ProjectView, Session } from '../../data/types'
import { computeProjectSidebarModel, findProjectBotAgent } from './projectSidebar'
import { isNonNormalPrivacy } from './sessionPreview'

export type PhoneFilterMode = 'all' | 'projects' | 'standalone'

export interface PhoneProjectRow {
  project: ProjectView
  sessions: Session[]
  childCount: number
  runningCount: number
  monitoringCount: number
  /** True when the project's managed Keeper Bot session/agent is currently running. */
  botRunning: boolean
  /** True when the project's managed Keeper Bot session is waiting on the user. */
  botWaiting: boolean
  /** Total running sessions inside this project including the Keeper Bot session. */
  activeRunningCount: number
  pendingApprovals: number
  latestSession?: Session
  latestTitle?: string
  botAgent?: Agent
  deviceShortName: string
}

export interface PhoneRunningItem {
  sessionId: string
  title: string
  agent?: Agent
  projectName?: string
  deviceLabel?: string
  isProjectBot: boolean
  monitoring?: boolean
}

export interface PhoneChatListModel {
  projectRows: PhoneProjectRow[]
  standaloneRows: Session[]
  totalProjectsCount: number
  totalStandaloneCount: number
}

export interface PhoneProjectAction {
  id: 'newSession' | 'settings' | 'openDoc' | 'archive' | 'delete'
  label: string
  danger?: boolean
}

/** Sort avatar rail agents: `super` (Anywhere) first, then global `server-bot`s, then device agents grouped by device. */
export function sortPhoneRailAgents<T extends Pick<Agent, 'kind' | 'name'> & { deviceId?: string | null; deviceName?: string | null }>(agents: readonly T[]): T[] {
  const rank = (kind: Agent['kind']): number =>
    kind === 'super' ? 0 : kind === 'server-bot' ? 1 : kind === 'device-bot' ? 2 : 3
  return [...agents].sort((a, b) => {
    const r = rank(a.kind) - rank(b.kind)
    if (r !== 0) return r
    const da = (a.deviceName ?? a.deviceId ?? '').trim()
    const db = (b.deviceName ?? b.deviceId ?? '').trim()
    if (da !== db) return da.localeCompare(db)
    return 0
  })
}

/** Human-readable device label for a device-bound agent (empty for global Chief / server-bots). */
export function agentDeviceLabel(
  agent: Pick<Agent, 'id' | 'kind' | 'deviceId' | 'deviceName'>,
  devices: readonly Pick<Device, 'id' | 'name'>[],
): string {
  if (agent.kind === 'super' || agent.kind === 'server-bot') return ''
  const dev = (agent.deviceId ? devices.find((d) => d.id === agent.deviceId) : undefined)
    ?? devices.find((d) => agent.id.startsWith(d.id + ':'))
  const raw = (dev?.name ?? agent.deviceName ?? (agent.deviceId ? agent.deviceId.replace(/^dev_/, '') : '')).trim()
  return raw
}

const findBotAgent = (project: ProjectView, agents: readonly Agent[]): Agent | undefined =>
  findProjectBotAgent(project, agents)

export function shortDeviceName(project: Pick<ProjectView, 'deviceName' | 'deviceId'>): string {
  const raw = (project.deviceName ?? project.deviceId ?? '').trim()
  if (!raw) return ''
  return raw.split(/\s+/)[0] || raw
}

/** Collect every currently running non-archived session (standalone, child, and Project Bot) ordered by recency. */
export function collectPhoneRunningSessions(opts: {
  sessions: readonly Session[]
  projects: readonly ProjectView[]
  agents: readonly Agent[]
  devices?: readonly Pick<Device, 'id' | 'name'>[]
  translateTitle: (rawTitle: string) => string
}): PhoneRunningItem[] {
  const { sessions, projects, agents, devices = [], translateTitle } = opts
  const activeProjects = projects.filter((p) => p.status !== 'archived')
  const projectById = new Map(activeProjects.map((p) => [p.id, p]))
  const botProjectBySessionId = new Map<string, ProjectView>()
  for (const p of activeProjects) {
    if (p.botSessionId) botProjectBySessionId.set(p.botSessionId, p)
  }

  const running = sessions
    .filter((s) => s.state === 'running' || s.workingMode === 'monitoring')
    .slice()
    .sort((a, b) => b.lastAt.localeCompare(a.lastAt))

  const seen = new Set<string>()
  const out: PhoneRunningItem[] = []
  for (const s of running) {
    if (seen.has(s.id)) continue
    seen.add(s.id)
    const botProj = botProjectBySessionId.get(s.id)
    const ownerProj = botProj ?? (s.projectId ? projectById.get(s.projectId) : undefined)
    const agent = botProj
      ? (findBotAgent(botProj, agents) ?? agents.find((a) => a.id === s.agentId))
      : agents.find((a) => a.id === s.agentId)
    const deviceLabel = agent ? agentDeviceLabel(agent, devices) : ''
    const title = botProj
      ? (agent?.name || botProj.name)
      : isNonNormalPrivacy(s.privacy)
        ? (agent?.name || translateTitle(''))
        : translateTitle(s.title)
    out.push({
      sessionId: s.id,
      title,
      agent,
      projectName: ownerProj?.name,
      deviceLabel: deviceLabel || undefined,
      isProjectBot: Boolean(botProj),
      ...(s.workingMode === 'monitoring' ? { monitoring: true } : {}),
    })
  }
  return out
}

export function computePhoneChatListModel(opts: {
  projects: readonly ProjectView[]
  sessions: readonly Session[]
  /** Full un-filtered sessions (including project bot sessions) so Project Bot running/waiting states surface on project rows. */
  allSessions?: readonly Session[]
  agents: readonly Agent[]
  devices?: readonly Pick<Device, 'id' | 'name'>[]
  filter: PhoneFilterMode
  query: string
  previews: Record<string, string>
  projectBotIds?: ReadonlySet<string>
  translateTitle: (rawTitle: string) => string
}): PhoneChatListModel {
  const { projects, sessions, allSessions, agents, devices = [], filter, query, previews, projectBotIds, translateTitle } = opts
  const needle = query.trim().toLowerCase()
  const lookupSessions = allSessions ?? sessions
  const sessionById = new Map(lookupSessions.map((s) => [s.id, s]))

  const model = computeProjectSidebarModel({
    projects,
    sessions,
    agents,
    pinned: new Set<string>(),
    filterMode: 'active',
    projectBotIds,
  })

  const allProjectRows: PhoneProjectRow[] = model.projectGroups.map((g) => {
    const latestSession = g.sessions[0]
    const latestTitle = latestSession
      ? (isNonNormalPrivacy(latestSession.privacy) ? '' : translateTitle(latestSession.title))
      : undefined
    const botAgent = findBotAgent(g.project, agents)
    const botSession = g.project.botSessionId ? sessionById.get(g.project.botSessionId) : undefined
    const botRunning = botSession?.state === 'running' || botAgent?.state === 'working'
    const botWaiting = botSession?.state === 'waiting_user' || (botSession?.pendingCount ?? 0) > 0
    const botPending = botSession?.pendingCount ? botSession.pendingCount : (botWaiting ? 1 : 0)
    const activeRunningCount = g.runningCount + (botRunning ? 1 : 0)
    return {
      project: g.project,
      sessions: g.sessions,
      childCount: g.totalCount,
      runningCount: g.runningCount,
      monitoringCount: g.monitoringCount,
      botRunning,
      botWaiting,
      activeRunningCount,
      pendingApprovals: g.pendingApprovals + botPending,
      latestSession,
      latestTitle,
      botAgent,
      deviceShortName: shortDeviceName(g.project),
    }
  })

  const projectRows = needle
    ? allProjectRows.filter((row) => {
        const fields = [
          row.project.name,
          row.project.slug,
          row.project.statusSummary,
          row.project.deviceName,
          row.project.rootPath,
          ...row.sessions.flatMap((s) =>
            isNonNormalPrivacy(s.privacy) ? [] : [translateTitle(s.title), previews[s.id] ?? ''],
          ),
        ]
        return fields.some((f) => typeof f === 'string' && f.toLowerCase().includes(needle))
      })
    : allProjectRows

  const allStandalone = model.unassignedSessions
  const standaloneRows = needle
    ? allStandalone.filter((s) => {
        const title = translateTitle(s.title).toLowerCase()
        const prev = isNonNormalPrivacy(s.privacy) ? '' : (previews[s.id] ?? '').toLowerCase()
        const agent = agents.find((a) => a.id === s.agentId)
        const agentName = (agent?.name ?? '').toLowerCase()
        const devLabel = agent ? agentDeviceLabel(agent, devices).toLowerCase() : ''
        return title.includes(needle) || prev.includes(needle) || agentName.includes(needle) || devLabel.includes(needle)
      })
    : allStandalone

  return {
    projectRows: filter === 'standalone' ? [] : projectRows,
    standaloneRows: filter === 'projects' ? [] : standaloneRows,
    totalProjectsCount: allProjectRows.length,
    totalStandaloneCount: allStandalone.length,
  }
}

export function buildPhoneProjectActions(
  project: Pick<ProjectView, 'hasBot' | 'docPath'>,
  t: (key: string, params?: Record<string, string | number>) => string,
): PhoneProjectAction[] {
  const actions: PhoneProjectAction[] = [
    { id: 'newSession', label: t('projects.menu.newSession') },
    { id: 'settings', label: t(project.hasBot ? 'projects.menu.settings' : 'projects.menu.enableBot') },
  ]
  if (project.docPath) {
    actions.push({ id: 'openDoc', label: t('projects.menu.openDoc') })
  }
  actions.push({ id: 'archive', label: t('projects.menu.archive') })
  actions.push({ id: 'delete', label: t('projects.menu.delete'), danger: true })
  return actions
}
