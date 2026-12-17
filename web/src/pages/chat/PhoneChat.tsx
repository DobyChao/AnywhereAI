/**
 * Phone (iOS-first) chat chrome — 「我想找哪个助手/项目说话，或直接进入该项目里的哪个会话？」
 *  - PhoneChatList: Messages-style list — large title (+ FolderPlus & SquarePen), search, top Agent/Bot avatar rail
 *    (global Bots, separated Project Keepers with project tags & overflow folding, device CLIs), 3-way segmented filter
 *    (`全部 / 项目 / 其他`), Managed & Plain Project rows, standalone sessions.
 *  - PhoneProjectDetail: Level 2 pushed Project Detail (`< 对话` | `<Project> · <Device>` | `⋯` ActionSheet),
 *    pinned Keeper card (managed) or quiet plain caption, child sessions, sticky bottom dock (<=1 primary button).
 *  - PhonePush / PhoneConvBar / PhoneActionSheet: full-screen slide-in + edge-swipe back.
 * Desktop/tablet never render these.
 */
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { Archive, ChevronRight, Cpu, Files, Folder, FolderPlus, Loader2, Pin, PinOff } from 'lucide-react'
import { Bot, ChevronLeft, Ellipsis, Plus, Search, Server, SquarePen, Terminal, X } from '../../ui/icons'
import type { Agent, ProjectView, Session } from '../../data/types'
import type { WorkingMode } from '../../lib/api/protocol'
import { useLang, useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { relTime } from '../../lib/format'
import { BotAvatar, BrandIcon, Button, Skeleton, brandOfAgent, cx, isQuietCatAgent, resolveBotAvatar, useListLongPress } from '../../ui'
import { isInsideHScroll, SwipeBackLayer } from '../../ui/SwipeBackLayer'
import { SwipeActionRow, type SwipeAction } from '../../ui/SwipeActionRow'
import { isBot, isProjectBotAgent } from '../../features/chat/botUi'
import { collectProjectKeepers, PHONE_KEEPER_PREVIEW_LIMIT, sliceProjectKeepers, type ProjectKeeperEntry } from '../../features/chat/projectSidebar'
import { agentDeviceLabel, buildPhoneProjectActions, collectPhoneRunningSessions, computePhoneChatListModel, sortPhoneRailAgents, type PhoneFilterMode } from '../../features/chat/phoneProjects'
import { isNonNormalPrivacy } from '../../features/chat/sessionPreview'
import { sessionTitle } from '../../features/chat/sessionTitle'
import { uiAgentId, wireAgentId } from '../../lib/api/mappers'
import { createPortal } from 'react-dom'
import './phone-chat.css'

/* ---------- agent identity ---------- */
export function agentTone(agent?: Partial<Pick<Agent, 'id' | 'name' | 'kind' | 'role'>>): string {
  if (!agent) return 'tone-slate'
  if (agent.kind === 'super') return 'tone-chief'
  const id = ((agent.id ?? '') + ' ' + (agent.name ?? '')).toLowerCase()
  if (/\bcursor\b|cursor-agent/.test(id)) return 'tone-cursor'
  if (id.includes('antigravity') || /\bagy\b/.test(id) || id.includes('gemini')) return 'tone-google'
  if (id.includes('codebuddy')) return 'tone-codebuddy'
  if (id.includes('claude')) return 'tone-claude'
  if (id.includes('codex')) return 'tone-codex'
  if (id.includes('dsh')) return 'tone-dsh'
  if (id.includes('qwen') || id.includes('kimi') || id.includes('copilot')) return 'tone-teal'
  if (isQuietCatAgent(agent)) return `tone-cat-${resolveBotAvatar(agent).tone}`
  if (agent.kind === 'server-bot') return 'tone-teal'
  if (agent.kind === 'device-bot') return 'tone-green'
  return 'tone-slate'
}
function AgentGlyph({ agent, size }: { agent?: Agent; size: number }) {
  // Chief and platform Bots use the Quiet Cat Clan silhouettes; vendor CLIs keep their vendor marks.
  if (isQuietCatAgent(agent)) return <BotAvatar agent={agent} size={Math.round(size * 1.12)} />
  const brand = brandOfAgent(agent)
  if (brand) return <BrandIcon brand={brand} variant="mono" size={Math.round(size * 1.05)} />
  const Icon = agent?.kind === 'cli' ? Terminal : agent?.kind === 'external' ? Cpu : agent?.kind === 'server-bot' ? Server : Bot
  return <Icon size={size} strokeWidth={1.9} aria-hidden />
}

/* ---------- list ---------- */
export const PhoneChatList = memo(function PhoneChatList({
  agents,
  sessions,
  allSessions,
  unread,
  previews,
  liveOn,
  noDeviceAgent,
  onDismissNoDevice,
  onConnectDevices,
  onConnectServer,
  onPick,
  onPickAgent,
  onAddBot,
  onNew,
  newDisabled,
  projects = [],
  allAgents,
  projectBotIds,
  loading,
  projectsError,
  onRetryProjects,
  sessionsError,
  onRetrySessions,
  online = true,
  onCreateProject,
  onPickProject,
  onPickProjectKeeper,
  onPrefetchSession,
  onPrefetchAgent,
  initialKeepersExpanded,
}: {
  agents: Agent[]; sessions: Session[]; allSessions?: readonly Session[]; unread: Record<string, boolean>; previews: Record<string, string>
  liveOn?: boolean; noDeviceAgent?: Agent | null; onDismissNoDevice?: () => void
  onConnectDevices?: () => void; onConnectServer?: () => void
  onPick: (id: string) => void; onPickAgent: (agent: Agent) => void; onAddBot: () => void
  /** "New conversation" on the large-title row (iOS Messages): there is no separate bar above the title. */
  onNew?: () => void; newDisabled?: boolean
  projects?: readonly ProjectView[]
  allAgents?: readonly Agent[]
  projectBotIds?: ReadonlySet<string>
  loading?: boolean
  projectsError?: string | null
  onRetryProjects?: () => void
  sessionsError?: string | null
  onRetrySessions?: () => void
  online?: boolean
  onCreateProject?: () => void
  onPickProject?: (projectId: string) => void
  onPickProjectKeeper?: (entry: ProjectKeeperEntry) => void
  onPrefetchSession?: (sessionId: string) => void
  onPrefetchAgent?: (agent: Agent) => void
  initialKeepersExpanded?: boolean
}) {
  const t = useT(); const lang = useLang(); const { devices } = useStore()
  const [q, setQ] = useState('')
  const [searchOpen, setSearchOpen] = useState(false)
  const searchRef = useRef<HTMLInputElement>(null)
  const [filter, setFilter] = useState<PhoneFilterMode>('all')
  const [keepersExpanded, setKeepersExpanded] = useState(() => initialKeepersExpanded ?? false)
  const active = useMemo(() => sessions.filter((s) => s.state !== 'archived'), [sessions])
  const allActive = useMemo(() => (allSessions ?? sessions).filter((s) => s.state !== 'archived'), [allSessions, sessions])
  const railAgents = useMemo(() => sortPhoneRailAgents(agents.filter((a) => !isProjectBotAgent(a, projectBotIds))), [agents, projectBotIds])
  const railBots = useMemo(() => railAgents.filter((a) => isBot(a)), [railAgents])
  const railDeviceAgents = useMemo(() => railAgents.filter((a) => !isBot(a)), [railAgents])
  const lookupAgents = allAgents ?? agents
  const projectKeepers = useMemo(
    () => collectProjectKeepers({ projects, agents: lookupAgents, sessions: allActive }),
    [projects, lookupAgents, allActive],
  )
  const keeperSlice = useMemo(
    () => sliceProjectKeepers(projectKeepers, { limit: PHONE_KEEPER_PREVIEW_LIMIT, expanded: keepersExpanded }),
    [projectKeepers, keepersExpanded],
  )
  const model = useMemo(
    () =>
      computePhoneChatListModel({
        projects,
        sessions: active,
        allSessions: allActive,
        agents: lookupAgents,
        devices,
        filter,
        query: q,
        previews,
        projectBotIds,
        translateTitle: (raw) => sessionTitle(raw, t),
      }),
    [projects, active, allActive, lookupAgents, devices, filter, q, previews, projectBotIds, t],
  )
  const runningItems = useMemo(
    () =>
      collectPhoneRunningSessions({
        sessions: allActive,
        projects,
        agents: lookupAgents,
        devices,
        translateTitle: (raw) => sessionTitle(raw, t),
      }),
    [allActive, projects, lookupAgents, devices, t],
  )
  const waitingAgent = (a: Agent) => allActive.some((s) => s.agentId === a.id && (s.state === 'waiting_user' || (s.pendingCount ?? 0) > 0))
  const runningAgent = (a: Agent) => (isBot(a) && a.state === 'working') || allActive.some((s) => s.agentId === a.id && s.state === 'running')
  const deviceOf = (a?: Agent) => (a?.deviceId ? devices.find((d) => d.id === a.deviceId) : undefined) ?? (a ? devices.find((d) => a.id.startsWith(d.id + ':')) : undefined)
  const showSegmented = projects.length > 0 || Boolean(onCreateProject)
  const showSectionHeaders = filter === 'all' && model.projectRows.length > 0 && model.standaloneRows.length > 0 && (model.projectRows.length + model.standaloneRows.length) > 7
  const renderRailAgent = (a: Agent) => {
    const dev = deviceOf(a)
    const devState = dev ? dev.state : (a.state === 'offline' ? 'offline' : 'online')
    const offline = a.state === 'offline' || devState === 'offline'
    const bot = isBot(a)
    const devLabel = agentDeviceLabel(a, devices)
    const shortName = a.name.split(' · ').pop() || a.name
    const isRunning = !offline && runningAgent(a)
    const isWaiting = !offline && (waitingAgent(a) || Boolean(a.awaitingModel))
    return (
      <button key={a.id} type="button" role="listitem" className="ph-agent" data-running={isRunning ? 'true' : undefined} onPointerDown={() => onPrefetchAgent?.(a)} onClick={() => onPickAgent(a)}
        aria-label={`${a.name}${devLabel ? ' · ' + devLabel : ''}${!bot ? ' · ' + t(`status.device.${devState}`) : ''}${a.awaitingModel ? ' · ' + t('status.agent.awaitingModel') : ''}${isRunning ? ' · ' + t('chat.s.running') : ''}${isWaiting && !a.awaitingModel ? ' · ' + t('chat.s.waiting') : ''}`}>
        <span className={cx('ph-avatar', agentTone(a), isRunning && 'is-running', isWaiting && !isRunning && 'is-waiting')}>
          <AgentGlyph agent={a} size={24} />
          <span className={cx('ph-presence', offline ? 'is-off' : isRunning ? (bot ? 'is-busy is-running' : 'is-running') : isWaiting ? 'is-busy' : 'is-on')} />
        </span>
        <span className="ph-agent-name">{shortName}</span>
        {isRunning
          ? <span className="ph-agent-live">{t('chat.s.running')}</span>
          : devLabel && <span className="ph-agent-device">{devLabel}</span>}
      </button>
    )
  }

  return (
    <nav className="ph-chat-list" aria-label={t('chat.list.label')}>
      <div className="ph-list-head">
        <h1 className="phone-large-title">{t('nav.chat')}</h1>
        <div className="ph-list-head-acts">
          <button
            type="button"
            className={cx('ph-icon-btn ph-list-search-btn', (searchOpen || q !== '') && 'is-active')}
            aria-label={t('chat.ph.search')}
            aria-expanded={searchOpen || q !== ''}
            onClick={() => {
              if (searchOpen || q !== '') {
                setQ('')
                setSearchOpen(false)
              } else {
                setSearchOpen(true)
                requestAnimationFrame(() => searchRef.current?.focus())
              }
            }}
          >
            <Search size={19} strokeWidth={2} aria-hidden />
          </button>
          {onCreateProject && (
            <button type="button" className="ph-icon-btn ph-list-create-proj" onClick={onCreateProject} aria-label={t('projects.sidebar.create')} title={t('projects.sidebar.create')}>
              <FolderPlus size={20} strokeWidth={1.85} aria-hidden />
            </button>
          )}
          {onNew && (
            <button type="button" className="ph-icon-btn ph-list-new" onClick={onNew} disabled={newDisabled} aria-label={t('chat.new.button')}>
              <SquarePen size={22} strokeWidth={2} aria-hidden />
            </button>
          )}
        </div>
      </div>
      {(searchOpen || q !== '') && (
        <label className="ph-search">
          <Search size={16} strokeWidth={2} aria-hidden />
          <input ref={searchRef} type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('chat.ph.search')} aria-label={t('chat.ph.search')} enterKeyHint="search" />
          <button type="button" className="ph-search-clear" aria-label={t('common.close')} onClick={() => { setQ(''); setSearchOpen(false) }}><X size={14} strokeWidth={2.4} /></button>
        </label>
      )}
      {!q && <div className="ph-agents" role="list" aria-label={t('chat.agents')}>
        {railBots.map(renderRailAgent)}
        {projectKeepers.length > 0 && railBots.length > 0 && <span className="ph-agents-sep" aria-hidden />}
        {keeperSlice.visible.map((entry) => {
          const { project, botAgent, displayState, sessionId } = entry
          const keeperLabel = entry.keeperName || `${project.name} ${t('projects.modal.keeperSuffix')}`
          const offline = displayState === 'offline'
          const isRunning = !offline && displayState === 'working'
          const isWaiting = !offline && displayState === 'waiting_user'
          const avatarAgent = botAgent ?? { id: project.botAgentId ?? project.id, kind: 'server-bot' as const, name: keeperLabel, role: '项目管家' }
          return (
            <button
              key={`keeper:${project.id}`}
              type="button"
              role="listitem"
              className="ph-agent ph-agent-keeper"
              data-project-keeper={project.id}
              data-running={isRunning ? 'true' : undefined}
              onPointerDown={() => { if (sessionId) onPrefetchSession?.(sessionId); else if (botAgent) onPrefetchAgent?.(botAgent) }}
              onClick={() => {
                if (onPickProjectKeeper) onPickProjectKeeper(entry)
                else if (sessionId) onPick(sessionId)
                else if (botAgent) onPickAgent(botAgent)
                else onPickProject?.(project.id)
              }}
              aria-label={`${keeperLabel} · ${t('projects.sidebar.projectOwner', { name: project.name })}${isRunning ? ' · ' + t('chat.s.running') : ''}${isWaiting ? ' · ' + t('chat.s.waiting') : ''}${offline ? ' · ' + t('status.agent.offline') : ''}`}
            >
              <span className={cx('ph-avatar is-keeper', agentTone(avatarAgent), isRunning && 'is-running', isWaiting && !isRunning && 'is-waiting')}>
                <BotAvatar agent={avatarAgent} size={24} />
                <span className={cx('ph-presence', offline ? 'is-off' : isRunning ? 'is-busy is-running' : isWaiting ? 'is-busy' : 'is-on')} />
              </span>
              <span className="ph-agent-name">{keeperLabel}</span>
              <span className={cx('ph-agent-project', isRunning && 'is-running')}>
                {isRunning
                  ? <Loader2 size={9} className="ph-spin-ok" aria-hidden />
                  : <Folder size={9} strokeWidth={1.9} aria-hidden />}
                <span>{project.name}</span>
              </span>
            </button>
          )
        })}
        {keeperSlice.hiddenCount > 0 && (
          <button
            type="button"
            role="listitem"
            className="ph-agent ph-agent-keeper-toggle"
            aria-expanded={false}
            aria-label={t('projects.sidebar.keepersShowMore', { n: keeperSlice.hiddenCount })}
            onClick={() => setKeepersExpanded(true)}
          >
            <span className="ph-avatar is-keeper tone-keeper-more">
              <span className="ph-keeper-more-n">+{keeperSlice.hiddenCount}</span>
            </span>
            <span className="ph-agent-name">{t('projects.sidebar.keepersMoreShort')}</span>
            <span className="ph-agent-device">{t('projects.sidebar.keepersGroup')}</span>
          </button>
        )}
        {keepersExpanded && keeperSlice.canFold && (
          <button
            type="button"
            role="listitem"
            className="ph-agent ph-agent-keeper-toggle"
            aria-expanded={true}
            aria-label={t('projects.sidebar.keepersShowLess')}
            onClick={() => setKeepersExpanded(false)}
          >
            <span className="ph-avatar is-keeper tone-keeper-more">
              <ChevronLeft size={18} strokeWidth={1.9} aria-hidden />
            </span>
            <span className="ph-agent-name">{t('projects.sidebar.keepersShowLessShort')}</span>
            <span className="ph-agent-device">{t('projects.sidebar.keepersGroup')}</span>
          </button>
        )}
        {projectKeepers.length > 0 && railDeviceAgents.length > 0 && <span className="ph-agents-sep" aria-hidden />}
        {railDeviceAgents.map(renderRailAgent)}
        <button type="button" role="listitem" className="ph-agent" onClick={onAddBot} aria-label={t('chat.bot.add')}>
          <span className="ph-avatar tone-add"><Plus size={24} strokeWidth={1.9} aria-hidden /></span>
          <span className="ph-agent-name">{t('chat.ph.new')}</span>
        </button>
      </div>}
      {!q && runningItems.length > 0 && (
        <div className="ph-running-bar" role="region" aria-label={t('chat.ph.runningCount', { n: runningItems.length })}>
          <div className="ph-running-scroll">
            {runningItems.map((item) => {
              const sub = [
                item.monitoring ? t('chat.s.monitoring') : t('chat.s.running'),
                item.isProjectBot
                  ? item.projectName
                  : [item.agent?.name.split(' · ').pop(), item.projectName || item.deviceLabel].filter(Boolean).join(' · '),
              ].filter(Boolean).join(' · ')
              return (
                <button
                  key={item.sessionId}
                  type="button"
                  className={cx('ph-running-chip', item.monitoring && 'is-monitoring')}
                  data-running-session={item.sessionId}
                  onPointerDown={() => onPrefetchSession?.(item.sessionId)}
                  onClick={() => onPick(item.sessionId)}
                >
                  <span className={cx('ph-running-chip-ic', agentTone(item.agent))} aria-hidden>
                    <AgentGlyph agent={item.agent} size={15} />
                    <span className={item.monitoring ? 'orca-monitoring-dot' : 'ph-running-chip-dot'} />
                  </span>
                  <span className="ph-running-chip-copy">
                    <b className="clamp-1">{item.title}</b>
                    <span className="clamp-1">
                      {item.monitoring
                        ? <span className="orca-monitoring-dot" aria-hidden />
                        : <Loader2 size={10} className="ph-spin-ok" aria-hidden />}
                      {sub}
                    </span>
                  </span>
                </button>
              )
            })}
          </div>
        </div>
      )}
      {showSegmented && (
        <div className="ph-seg" role="tablist" aria-label={t('projects.sidebar.title')}>
          {([
            ['all', t('projects.phone.filterAll')],
            ['projects', t('projects.phone.filterProjects', { n: model.totalProjectsCount })],
            ['standalone', t('projects.phone.filterOther')],
          ] as const).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={filter === key}
              className={cx('ph-seg-btn', filter === key && 'is-active')}
              onClick={() => setFilter(key)}
            >
              <span>{label}</span>
            </button>
          ))}
        </div>
      )}
      {noDeviceAgent && (
        <div className="stack gap-2" role="status" style={{ padding: '12px 16px', margin: '0 16px 8px', borderRadius: 12, background: 'var(--bg-2)', border: '1px solid var(--line)' }}>
          <div className="row between gap-2" style={{ alignItems: 'center' }}>
            <strong style={{ fontSize: 13.5 }}>{t('live.chat.needDevice.title')}</strong>
            {onDismissNoDevice && (
              <button type="button" className="icon-btn" aria-label={t('common.close')} onClick={onDismissNoDevice}><X size={14} aria-hidden /></button>
            )}
          </div>
          <p className="settings-hint" style={{ margin: 0 }}>{t('live.chat.needDevice.body', { name: noDeviceAgent.name })}</p>
          <div>
            <Button size="sm" variant="primary" onClick={() => { if (onConnectDevices) onConnectDevices(); else window.location.hash = '#/settings/devices' }}>
              {t('live.chat.empty.connectDevice')}
            </Button>
          </div>
        </div>
      )}
      {(sessionsError || (liveOn && !online)) && (
        <div className="ph-list-conn" role="status" aria-live="polite">
          <span className="ph-list-conn-copy">
            <span className="ph-status-dot" />
            <span>{sessionsError || t('live.conn.offline.hint')}</span>
          </span>
          {onRetrySessions && (
            <Button size="sm" variant="ghost" onClick={onRetrySessions}>{t('live.conn.retry')}</Button>
          )}
        </div>
      )}
      {projectsError && !sessionsError && (
        <div className="ph-proj-err" role="alert">
          <span>{projectsError}</span>
          {onRetryProjects && (
            <Button size="sm" variant="ghost" onClick={onRetryProjects}>{t('common.retry')}</Button>
          )}
        </div>
      )}
      {loading && model.projectRows.length === 0 && model.standaloneRows.length === 0 && (
        <div className="ph-proj-skel" role="status" aria-label={t('common.loading')}>
          <Skeleton h={52} />
          <Skeleton h={52} />
        </div>
      )}
      {model.projectRows.length > 0 && (
        <>
          {showSectionHeaders && <div className="ph-section-h">{t('projects.sidebar.title')}</div>}
          <ul className="ph-sessions ph-projects" aria-label={t('projects.sidebar.title')}>
            {model.projectRows.map((row) => {
              const p = row.project
              const hasRunning = row.activeRunningCount > 0
              const summaryText = p.hasBot
                ? (p.statusSummary.trim()
                    ? t('projects.phone.managedSub', { n: row.childCount, summary: p.statusSummary.trim() })
                    : t('projects.phone.managedSubEmpty', { n: row.childCount, root: p.rootPath }))
                : t('projects.phone.plainSub', { detail: row.latestTitle || p.rootPath })
              return (
                <li key={p.id}>
                  <button
                    type="button"
                    className={cx('ph-project-row', hasRunning && 'is-running')}
                    data-project={p.id}
                    onClick={() => onPickProject?.(p.id)}
                  >
                    <span className={cx('ph-proj-tile', p.hasBot && row.botAgent && agentTone(row.botAgent), hasRunning && 'is-running')}>
                      {p.hasBot
                        ? <BotAvatar agent={row.botAgent ?? { kind: 'server-bot', name: p.name }} size={22} />
                        : <Folder size={20} strokeWidth={1.75} aria-hidden />}
                      {row.pendingApprovals > 0 && (
                        <span className="ph-proj-badge" aria-label={t('projects.today.pendingBadge', { n: row.pendingApprovals })}>
                          {row.pendingApprovals > 9 ? '9+' : row.pendingApprovals}
                        </span>
                      )}
                      {hasRunning && <span className="ph-live-corner" aria-hidden />}
                    </span>
                    <span className="ph-proj-copy">
                      <span className="ph-proj-l1">
                        <b>{p.name}</b>
                        {hasRunning ? (
                          <span className="ph-live-pill is-running">
                            <Loader2 size={10} className="ph-spin-ok" aria-hidden />
                            {row.activeRunningCount > 1 ? t('chat.ph.runningCount', { n: row.activeRunningCount }) : t('chat.s.running')}
                          </span>
                        ) : row.monitoringCount > 0 ? (
                          <span className="ph-live-pill is-monitoring">
                            <span className="orca-monitoring-dot" aria-hidden />
                            {t('chat.s.monitoring')}
                          </span>
                        ) : null}
                        <span className="ph-proj-dev">
                          {p.deviceOnline === false
                            ? <span className="ph-proj-off-dot" aria-hidden />
                            : p.deviceOnline === true
                              ? <span className="ph-proj-on-dot" aria-hidden />
                              : null}
                          {row.deviceShortName}
                        </span>
                      </span>
                      <span className="ph-proj-l2 clamp-1">{summaryText}</span>
                    </span>
                    <ChevronRight size={16} className="ph-proj-chev" aria-hidden />
                  </button>
                </li>
              )
            })}
          </ul>
        </>
      )}
      {showSectionHeaders && <div className="ph-section-h">{t('projects.sidebar.otherSessions')}</div>}
      <ul className="ph-sessions">
        {model.standaloneRows.map((s) => {
          const a = lookupAgents.find((x) => x.id === s.agentId)
          const devLabel = a ? agentDeviceLabel(a, devices) : ''
          const agentShort = a ? (a.name.split(' · ').pop() || a.name) : ''
          const metaLabel = [agentShort, devLabel].filter(Boolean).join(' · ')
          const waiting = s.state === 'waiting_user' || (s.pendingCount ?? 0) > 0
          const monitoring = s.workingMode === 'monitoring'
          const running = s.state === 'running' && !monitoring
          const status = waiting ? t('chat.s.waiting') : running ? t('chat.s.running') : monitoring ? t('chat.s.monitoring') : ''
          const privateRow = isNonNormalPrivacy(s.privacy)
          const subLine = privateRow
            ? [metaLabel, t('inbox.extract.confirm.privateTitle')].filter(Boolean).join(' · ')
            : metaLabel
          return (
            <li key={s.id}>
              <button type="button" className={cx('ph-session chat-session-item', running && 'is-running', waiting && !running && 'is-waiting')} data-session={s.id} onPointerDown={() => onPrefetchSession?.(s.id)} onClick={() => onPick(s.id)}>
                <span className={cx('ph-session-icon', agentTone(a), running && 'is-running')}>
                  <AgentGlyph agent={a} size={18} />
                  {running && <span className="ph-live-corner" aria-hidden />}
                </span>
                <span className="ph-session-copy">
                  <span className="ph-session-l1">
                    <b className={cx(unread[s.id] && 'is-unread')}>{sessionTitle(s.title, t)}</b>
                    {status && (
                      <span className={cx('ph-live-pill', waiting ? 'is-waiting' : monitoring ? 'is-monitoring' : 'is-running')}>
                        {waiting
                          ? <span className="ph-dot-terra" aria-hidden />
                          : monitoring
                            ? <span className="orca-monitoring-dot" aria-hidden />
                            : <Loader2 size={10} className="ph-spin-ok" aria-hidden />}
                        {status}
                      </span>
                    )}
                    <time dateTime={s.lastAt}>{relTime(s.lastAt, lang).replace(/ ?(ago|前)$/, '')}</time>
                    {unread[s.id] && <span className="ph-unread" role="img" aria-label={t('cx.unread')} />}
                  </span>
                  {subLine && <span className="ph-session-meta">{subLine}</span>}
                </span>
              </button>
            </li>
          )
        })}
        {model.projectRows.length === 0 && model.standaloneRows.length === 0 && !loading && (
          <li className="ph-none">
            {q ? t('chat.ph.noMatch') : filter === 'projects' && model.totalProjectsCount === 0 ? (
              <div className="ph-proj-empty">
                <strong>{t('projects.phone.emptyProjectsTitle')}</strong>
                <span className="settings-hint">{t('projects.phone.emptyProjectsBody')}</span>
                {onCreateProject && (
                  <Button size="sm" variant="primary" onClick={onCreateProject}>{t('projects.sidebar.create')}</Button>
                )}
              </div>
            ) : agents.length === 0 ? (
              <div className="stack gap-2" style={{ alignItems: 'center' }}>
                <strong style={{ color: 'var(--text)' }}>{t('live.chat.empty.noAgents.title')}</strong>
                <span className="settings-hint">{t('live.chat.empty.noAgents.body')}</span>
                <div className="row gap-2 wrap" style={{ justifyContent: 'center', marginTop: 4 }}>
                  <Button size="sm" variant="primary" onClick={() => {
                    if (liveOn) { if (onConnectDevices) onConnectDevices(); else window.location.hash = '#/settings/devices' }
                    else { if (onConnectServer) onConnectServer(); else window.location.hash = '#/settings/server' }
                  }}>
                    {t(liveOn ? 'live.chat.empty.connectDevice' : 'live.chat.empty.connectServer')}
                  </Button>
                </div>
              </div>
            ) : t('chat.list.none')}
          </li>
        )}
      </ul>
    </nav>
  )
})

/* ---------- pushed Level 2 project detail (<720px) ---------- */
export function PhoneProjectDetail({
  project,
  botAgent,
  botSession,
  sessions,
  agents,
  unread,
  previews,
  deviceOnline,
  onBack,
  onPickSession,
  onLongPressSession,
  onPrefetchSession,
  pinnedIds,
  onTogglePinSession,
  onArchiveSession,
  onOpenBot,
  onNewSession,
  onEditProject,
  onOpenDoc,
  onArchiveProject,
  onDeleteProject,
}: {
  project: ProjectView
  botAgent?: Agent
  botSession?: Session
  sessions: readonly Session[]
  agents: readonly Agent[]
  unread: Record<string, boolean>
  previews: Record<string, string>
  deviceOnline: boolean
  onBack: () => void
  onPickSession: (sessionId: string) => void
  onLongPressSession?: (session: Session) => void
  onPrefetchSession?: (sessionId: string) => void
  pinnedIds?: ReadonlySet<string>
  onTogglePinSession?: (sessionId: string) => void
  onArchiveSession?: (session: Session) => void
  onOpenBot: () => void
  onNewSession: () => void
  onEditProject: () => void
  onOpenDoc?: (docPath: string) => void
  onArchiveProject: () => void
  onDeleteProject?: () => void
}) {
  const t = useT()
  const lang = useLang()
  const [sheet, setSheet] = useState(false)
  const sessLP = useListLongPress<Session>((s) => onLongPressSession?.(s), { disabled: !onLongPressSession })
  const botRunning = botSession?.state === 'running' || botAgent?.state === 'working'
  const botWaiting = !botRunning && (botSession?.state === 'waiting_user' || (botSession?.pendingCount ?? 0) > 0)

  const resolveAgent = (agentId: string) => {
    const dev = project.deviceId
    const uiKey = dev ? uiAgentId(dev, agentId) : agentId
    return agents.find((a) => a.id === agentId || a.id === uiKey || (a.deviceId ? wireAgentId(a.deviceId, a.id) === agentId : false))
  }

  const sheetActions = useMemo(
    () =>
      buildPhoneProjectActions(project, t).map((act) => ({
        label: act.label,
        danger: act.danger,
        onClick: () => {
          if (act.id === 'newSession') onNewSession()
          else if (act.id === 'settings') onEditProject()
          else if (act.id === 'openDoc' && project.docPath) onOpenDoc?.(project.docPath)
          else if (act.id === 'archive') onArchiveProject()
          else if (act.id === 'delete') onDeleteProject?.()
        },
      })),
    [project, t, onNewSession, onEditProject, onOpenDoc, onArchiveProject, onDeleteProject],
  )

  return (
    <section className="ph-proj-detail" aria-label={project.name}>
      <header className="ph-conv-bar ph-proj-bar">
        <button type="button" className="phone-back" onClick={onBack} aria-label={t('chat.back')}>
          <ChevronLeft size={26} strokeWidth={2.2} aria-hidden />
          <span>{t('nav.chat')}</span>
        </button>
        <div className="ph-conv-title">
          <b className="clamp-1">{project.name}</b>
          <span className="clamp-1">
            <span className={cx('ph-status-dot', deviceOnline && 'is-on')} />
            {project.deviceName ?? project.deviceId}
            {!deviceOnline ? ` · ${t('projects.phone.deviceOffline')}` : ''}
          </span>
        </div>
        <div className="ph-conv-end">
          <button type="button" className="ph-icon-btn" aria-label={t('chat.ph.actions')} onClick={() => setSheet(true)}>
            <Ellipsis size={24} strokeWidth={2} aria-hidden />
          </button>
        </div>
        <PhoneActionSheet open={sheet} onClose={() => setSheet(false)} title={project.name} actions={sheetActions} />
      </header>

      <div className="ph-proj-body">
        {project.hasBot ? (
          <div className={cx('ph-proj-bot-card', botRunning && 'is-running')} aria-label={t('projects.sidebar.keeper')} onPointerDown={() => { if (botSession?.id) onPrefetchSession?.(botSession.id) }} onClick={onOpenBot}>
            <div className="ph-proj-bot-head">
              <div className="ph-proj-bot-who">
                <BotAvatar agent={botAgent ?? { kind: 'server-bot', name: project.name }} size={22} />
                <strong>{botAgent?.name ?? `${project.name} ${t('projects.modal.keeperSuffix')}`}</strong>
              </div>
              {botRunning ? (
                <span className="ph-live-pill is-running">
                  <Loader2 size={10} className="ph-spin-ok" aria-hidden />
                  {t('chat.s.running')}
                </span>
              ) : botWaiting ? (
                <span className="ph-live-pill is-waiting">
                  <span className="ph-dot-terra" aria-hidden />
                  {t('chat.s.waiting')}
                </span>
              ) : (
                <span className="ph-proj-cap-tag">
                  {t(project.docPath ? 'projects.phone.capDocWrite' : 'projects.phone.capTodoOnly')}
                </span>
              )}
            </div>
            <p className="ph-proj-bot-sum">{project.statusSummary.trim() || t('projects.inspector.noSummary')}</p>
          </div>
        ) : (
          <p className="ph-proj-plain-cap">{t('projects.phone.plainCaption')}</p>
        )}

        {sessions.length > 0 ? (
          <ul className="ph-sessions ph-proj-sess-list" aria-label={t('projects.inspector.tabSessions', { n: sessions.length })}>
            {sessions.map((s) => {
              const a = resolveAgent(s.agentId)
              const waiting = s.state === 'waiting_user' || (s.pendingCount ?? 0) > 0
              const monitoring = s.workingMode === 'monitoring'
              const running = s.state === 'running' && !monitoring
              const statusText = waiting ? t('chat.s.waiting') : running ? t('chat.s.running') : monitoring ? t('chat.s.monitoring') : ''
              const subLine = isNonNormalPrivacy(s.privacy)
                ? [a?.name, t('inbox.extract.confirm.privateTitle')].filter(Boolean).join(' · ')
                : (a?.name || '')
              const lp = sessLP.bind(s)
              const isPinned = pinnedIds?.has(s.id) ?? false
              const swipeActs: SwipeAction[] = []
              if (onTogglePinSession) {
                swipeActs.push({
                  id: 'pin',
                  label: t(isPinned ? 'swipe.unpin' : 'swipe.pin'),
                  icon: isPinned ? <PinOff size={15} aria-hidden /> : <Pin size={15} aria-hidden />,
                  tone: 'accent',
                  onSelect: () => onTogglePinSession(s.id),
                })
              }
              if (onArchiveSession && s.state !== 'archived') {
                swipeActs.push({
                  id: 'archive',
                  label: t('swipe.archive'),
                  icon: <Archive size={15} aria-hidden />,
                  tone: 'danger',
                  onSelect: () => onArchiveSession(s),
                })
              }
              return (
                <li key={s.id}>
                  <SwipeActionRow enabled={swipeActs.length > 0} actions={swipeActs}>
                  <button
                    type="button"
                    className={cx('ph-proj-sess-row', running && 'is-running')}
                    data-session={s.id}
                    onPointerDown={(e) => { onPrefetchSession?.(s.id); lp.onPointerDown(e) }}
                    onPointerMove={lp.onPointerMove}
                    onPointerUp={lp.onPointerUp}
                    onPointerCancel={lp.onPointerCancel}
                    onClickCapture={lp.onClickCapture}
                    onContextMenu={onLongPressSession ? (e) => { e.preventDefault(); e.stopPropagation(); onLongPressSession(s) } : undefined}
                    onClick={() => onPickSession(s.id)}
                  >
                    <span className="ph-proj-sess-dot" aria-hidden>
                      {waiting
                        ? <span className="ph-dot-terra" />
                        : running
                          ? <Loader2 size={13} className="ph-spin-ok" />
                          : monitoring
                            ? <span className="orca-monitoring-dot" />
                            : <span className="ph-dot-idle" />}
                    </span>
                    <span className="ph-session-copy">
                      <span className="ph-session-l1">
                        <b className={cx(unread[s.id] && 'is-unread')}>{sessionTitle(s.title, t)}</b>
                        {statusText && (
                          <span className={cx('ph-live-pill', waiting ? 'is-waiting' : monitoring ? 'is-monitoring' : 'is-running')}>
                            {statusText}
                          </span>
                        )}
                        <time dateTime={s.lastAt}>{relTime(s.lastAt, lang).replace(/ ?(ago|前)$/, '')}</time>
                        {unread[s.id] && <span className="ph-unread" role="img" aria-label={t('cx.unread')} />}
                      </span>
                      {subLine && <span className="ph-session-meta">{subLine}</span>}
                    </span>
                  </button>
                  </SwipeActionRow>
                </li>
              )
            })}
          </ul>
        ) : (
          <div className="ph-proj-sess-empty">{t('projects.phone.emptySessions')}</div>
        )}
      </div>

      <footer className={cx('ph-proj-dock', project.hasBot && 'is-split')}>
        {project.hasBot ? (
          <>
            <Button variant="primary" className="ph-proj-dock-btn" onClick={onOpenBot}>
              {t('projects.phone.askKeeper')}
            </Button>
            <Button variant="secondary" className="ph-proj-dock-btn" onClick={onNewSession}>
              {t('projects.phone.newSessionHere')}
            </Button>
          </>
        ) : (
          <Button variant="primary" block className="ph-proj-dock-btn" onClick={onNewSession}>
            {t('projects.phone.newSessionHere')}
          </Button>
        )}
      </footer>
    </section>
  )
}

/* ---------- pushed conversation layer with edge-swipe back (delegates to shared SwipeBackLayer) ---------- */
export function PhonePush({ children, onBack, pushKey }: { children: ReactNode; onBack: () => void; pushKey: string }) {
  return (
    <SwipeBackLayer mode="push" pushKey={pushKey} onBack={onBack} shouldYield={isInsideHScroll}>
      {children}
    </SwipeBackLayer>
  )
}

/* ---------- conversation navigation bar ---------- */
export function PhoneConvBar({ title, agent, sessionState, workingMode, onBack, backLabel, keeperSubtitle, onOpenProfile, openFilesCount = 0, onOpenFiles, ownershipPill, actions }: {
  title: string; agent?: Agent; sessionState?: 'running' | 'waiting_user' | 'idle'; workingMode?: WorkingMode; onBack: () => void
  backLabel?: string
  keeperSubtitle?: string
  onOpenProfile?: () => void
  openFilesCount?: number; onOpenFiles?: () => void
  ownershipPill?: { label: string; urgent?: boolean; onClick: () => void }
  actions?: { label: string; onClick: () => void; danger?: boolean }[]
}) {
  const t = useT(); const { devices, online } = useStore()
  const [sheet, setSheet] = useState(false)
  const device = agent ? (agent.deviceId ? devices.find((d) => d.id === agent.deviceId) : undefined) ?? devices.find((d) => agent.id.startsWith(d.id + ':')) : undefined
  const offline = !online || agent?.state === 'offline' || device?.state === 'offline'
  const isWaiting = !offline && sessionState === 'waiting_user'
  const isMonitoring = !offline && !isWaiting && workingMode === 'monitoring'
  const isRunning = !offline && !isWaiting && !isMonitoring && sessionState === 'running'
  const sub = keeperSubtitle ?? (agent ? [agent.name, isBot(agent) ? t('chat.bot.badge') : device?.name ?? agent.deviceName].filter(Boolean).join(' · ') : '')
  const titleBody = (
    <>
      <b className="clamp-1">{title}</b>
      {isRunning ? (
        <span className="ph-conv-live is-running clamp-1" role="status">
          <Loader2 size={11} className="ph-spin-ok" aria-hidden />
          <em>{t('chat.s.running')}</em>
          {sub && <span className="ph-conv-live-sub"> · {sub}</span>}
        </span>
      ) : isWaiting ? (
        <span className="ph-conv-live is-waiting clamp-1" role="status">
          <span className="ph-dot-terra" aria-hidden />
          <em>{t('chat.s.waiting')}</em>
          {sub && <span className="ph-conv-live-sub"> · {sub}</span>}
        </span>
      ) : isMonitoring ? (
        <span className="ph-conv-live is-monitoring clamp-1" role="status">
          <span className="orca-monitoring-dot" aria-hidden />
          <em>{t('chat.s.monitoring')}</em>
          {sub && <span className="ph-conv-live-sub"> · {sub}</span>}
        </span>
      ) : sub ? (
        <span className="clamp-1"><span className={cx('ph-status-dot', !offline && 'is-on')} />{sub}</span>
      ) : null}
    </>
  )
  return (
    <header className={cx('ph-conv-bar', isRunning && 'is-running')}>
      <button type="button" className="phone-back" onClick={onBack} aria-label={t('chat.back')}><ChevronLeft size={26} strokeWidth={2.2} aria-hidden /><span>{backLabel ?? t('nav.chat')}</span></button>
      {onOpenProfile ? (
        <button type="button" className="ph-conv-title-btn" onClick={onOpenProfile} aria-label={t('chat.ph.keeperCardTitle')}>
          {titleBody}
        </button>
      ) : (
        <div className="ph-conv-title">{titleBody}</div>
      )}
      <div className="ph-conv-end">
        {ownershipPill && (
          <button
            type="button"
            className={cx('ph-lease-micro-pill', ownershipPill.urgent && 'is-urgent')}
            data-testid="phone-ownership-pill"
            onClick={ownershipPill.onClick}
          >
            {ownershipPill.label}
          </button>
        )}
        {openFilesCount > 0 && onOpenFiles && (
          <button
            type="button"
            className="ph-icon-btn ph-files-btn"
            data-testid="phone-open-files"
            aria-label={t('insp.files.list')}
            title={t('insp.files.list')}
            onClick={onOpenFiles}
          >
            <Files size={19} strokeWidth={1.85} aria-hidden />
            <span className="ph-files-badge" aria-hidden>{openFilesCount > 99 ? '99+' : openFilesCount}</span>
          </button>
        )}
        {onOpenProfile ? (
          <button type="button" className="ph-icon-btn" aria-label={t('chat.ph.keeperCardTitle')} onClick={onOpenProfile}><Ellipsis size={24} strokeWidth={2} aria-hidden /></button>
        ) : actions && actions.length > 0 ? (
          <button type="button" className="ph-icon-btn" aria-label={t('chat.ph.actions')} onClick={() => setSheet(true)}><Ellipsis size={24} strokeWidth={2} aria-hidden /></button>
        ) : null}
      </div>
      {isRunning && <span className="ph-conv-progress" aria-hidden />}
      {!onOpenProfile && actions && <PhoneActionSheet open={sheet} onClose={() => setSheet(false)} title={title} actions={actions} />}
    </header>
  )
}

/* ---------- iOS action sheet ---------- */
export function PhoneActionSheet({ open, onClose, title, actions }: {
  open: boolean; onClose: () => void; title?: string
  actions: { label: string; onClick: () => void; danger?: boolean }[]
}) {
  const t = useT()
  useEffect(() => {
    if (!open) return
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose() }
    window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k)
  }, [open, onClose])
  if (!open) return null
  return createPortal(
    <div className="ph-action-layer" role="presentation" onClick={onClose}>
      <div className="ph-action-sheet" role="dialog" aria-modal="true" aria-label={title} onClick={(e) => e.stopPropagation()}>
        <div className="ph-action-group">
          {title && <div className="ph-action-title clamp-1">{title}</div>}
          {actions.map((a) => <button key={a.label} type="button" className={cx('ph-action', a.danger && 'is-danger')} onClick={() => { onClose(); a.onClick() }}>{a.label}</button>)}
        </div>
        <button type="button" className="ph-action ph-action-cancel" onClick={onClose}>{t('common.cancel')}</button>
      </div>
    </div>, document.body)
}
