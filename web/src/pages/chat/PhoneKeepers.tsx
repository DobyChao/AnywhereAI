/**
 * Keeper-centric mobile chat surfaces:
 *  - Scheme A ("direct", default): PhoneDirectHeader (top horizontal keeper switcher pills + quiet live worker pulse)
 *  - Scheme C ("roster"): PhoneKeeperRoster (clean pinned Chief + Project Keepers list + collapsed background terminals)
 *  - Shared sheets: PhoneKeeperProfileSheet (background runs, project doc, model options)
 *                   & PhoneWorkerPeekSheet (background CLI executions & device terminals).
 */
import { memo, useMemo, useRef, useState } from 'react'
import { Archive, ChevronDown, ChevronRight, Copy, Cpu, FileText, Files, Folder, FolderPlus, Loader2, RotateCcw, SlidersHorizontal, Trash2, Zap } from 'lucide-react'
import { Bot, Ellipsis, Plus, Search, Server, Terminal, X } from '../../ui/icons'
import type { Agent, ProjectView, Session } from '../../data/types'
import { useLang, useT } from '../../lib/i18n'
import { relTime } from '../../lib/format'
import { BotAvatar, BrandIcon, Button, Overlay, Skeleton, brandOfAgent, cx, isQuietCatAgent, useListLongPress } from '../../ui'
import { ShellNotificationBell } from '../../shell/ShellNotificationContext'
import { cleanBotDutyText } from '../../features/chat/botUi'
import type { BotSettingsTab } from '../../features/bots/BotSettingsModal'
import type { PhoneKeeperItem, PhoneKeepersModel, PhoneWorkerItem } from '../../features/chat/phoneKeepers'
import { agentTone } from './PhoneChat'

function KeeperGlyph({ agent, size }: { agent?: Agent; size: number }) {
  if (isQuietCatAgent(agent) || !agent) {
    return <BotAvatar agent={agent ?? { kind: 'super', name: 'Anywhere' }} size={size} />
  }
  const brand = brandOfAgent(agent)
  if (brand) return <BrandIcon brand={brand} variant="mono" size={size} />
  const Icon = agent.kind === 'cli' ? Terminal : agent.kind === 'external' ? Cpu : agent.kind === 'server-bot' ? Server : Bot
  return <Icon size={Math.round(size * 0.85)} strokeWidth={1.9} aria-hidden />
}

/* ============================================================================
 * Scheme A ("direct"): Top Horizontal Keeper Switcher + Quiet Live Worker Pulse
 * ============================================================================ */
export const PhoneDirectHeader = memo(function PhoneDirectHeader({
  keepers,
  activeKeeper,
  pulseWorker,
  openFilesCount = 0,
  onOpenFiles,
  onSelectKeeper,
  onPrefetchKeeper,
  onLongPressKeeper,
  onOpenProfile,
  onOpenWorkers,
  ownershipPill,
}: {
  keepers: readonly PhoneKeeperItem[]
  activeKeeper?: PhoneKeeperItem
  pulseWorker?: PhoneWorkerItem
  openFilesCount?: number
  onOpenFiles?: () => void
  onSelectKeeper: (keeper: PhoneKeeperItem) => void
  onPrefetchKeeper?: (keeper: PhoneKeeperItem) => void
  onLongPressKeeper?: (keeper: PhoneKeeperItem) => void
  onOpenProfile: () => void
  onOpenWorkers: () => void
  ownershipPill?: { label: string; urgent?: boolean; onClick: () => void }
}) {
  const t = useT()
  const keeperLP = useListLongPress<PhoneKeeperItem>((k) => onLongPressKeeper?.(k), { disabled: !onLongPressKeeper })
  return (
    <header className="ph-direct-head" data-testid="phone-direct-header">
      <div className="ph-direct-row">
        <div className="ph-direct-rail" role="tablist" aria-label={t('chat.ph.switcherLabel')}>
          {keepers.map((k) => {
            const active = activeKeeper?.id === k.id
            const showDot = k.waiting || k.running || k.unread
            const lp = keeperLP.bind(k)
            return (
              <button
                key={k.id}
                type="button"
                role="tab"
                aria-selected={active}
                data-keeper-pill={k.id}
                className={cx('ph-direct-pill', active && 'is-active', k.running && 'is-running', k.waiting && 'is-waiting')}
                onPointerDown={(e) => { onPrefetchKeeper?.(k); lp.onPointerDown(e) }}
                onPointerMove={lp.onPointerMove}
                onPointerUp={lp.onPointerUp}
                onPointerCancel={lp.onPointerCancel}
                onClickCapture={lp.onClickCapture}
                onContextMenu={onLongPressKeeper ? (e) => { e.preventDefault(); e.stopPropagation(); onLongPressKeeper(k) } : undefined}
                onClick={() => onSelectKeeper(k)}
              >
                <span className={cx('ph-direct-pill-av', agentTone(k.agent))}>
                  <KeeperGlyph agent={k.agent} size={16} />
                </span>
                <span className="ph-direct-pill-name">{k.shortName}</span>
                {showDot && (
                  <span
                    className={cx('ph-direct-pill-dot', k.waiting ? 'is-waiting' : k.running ? 'is-running' : 'is-unread')}
                    aria-hidden
                  />
                )}
              </button>
            )
          })}
        </div>
        <div className="ph-direct-end">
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
              onClick={onOpenFiles}
            >
              <Files size={19} strokeWidth={1.85} aria-hidden />
              <span className="ph-files-badge" aria-hidden>{openFilesCount > 99 ? '99+' : openFilesCount}</span>
            </button>
          )}
          <button
            type="button"
            className="ph-icon-btn ph-direct-more"
            data-testid="phone-keeper-profile-btn"
            aria-label={t('chat.ph.keeperCardTitle')}
            onClick={onOpenProfile}
          >
            <Ellipsis size={22} strokeWidth={2} aria-hidden />
          </button>
        </div>
      </div>

      {pulseWorker && (
        <button
          type="button"
          className={cx('ph-worker-pulse', pulseWorker.waiting && 'is-waiting')}
          data-testid="phone-worker-pulse"
          onClick={onOpenWorkers}
        >
          <span className="ph-worker-pulse-left">
            {pulseWorker.waiting ? (
              <span className="ph-dot-terra" aria-hidden />
            ) : (
              <Zap size={13} strokeWidth={2.2} className="ph-worker-pulse-ic" aria-hidden />
            )}
            <span className="ph-worker-pulse-copy clamp-1">
              {pulseWorker.agentShortName && <b>{pulseWorker.agentShortName}</b>}
              {pulseWorker.agentShortName ? ' · ' : ''}
              {pulseWorker.title}
            </span>
          </span>
          <span className="ph-worker-pulse-cta">
            {t('chat.ph.workerPulsePeek')}
            <ChevronRight size={13} strokeWidth={2.2} aria-hidden />
          </span>
        </button>
      )}
    </header>
  )
})

/* ============================================================================
 * Scheme C ("roster"): Clean WeChat-Style Permanent Keepers List
 * ============================================================================ */
export const PhoneKeeperRoster = memo(function PhoneKeeperRoster({
  model,
  archivedProjects = [],
  query,
  onQueryChange,
  loading,
  liveOn,
  online = true,
  sessionsError,
  onRetrySessions,
  onSelectKeeper,
  onPrefetchKeeper,
  onLongPressKeeper,
  onPickWorkerSession,
  onLongPressWorkerSession,
  onPrefetchSession,
  onPickPlainProject,
  onLongPressProject,
  onRestoreProject,
  onDeleteArchivedProject,
  onLongPressArchivedProject,
  onPickDeviceAgent,
  onLongPressDeviceAgent,
  onAddBot,
  onCreateProject,
  onConnectDevices,
  onConnectServer,
}: {
  model: PhoneKeepersModel
  archivedProjects?: readonly ProjectView[]
  query: string
  onQueryChange: (q: string) => void
  loading?: boolean
  liveOn?: boolean
  online?: boolean
  sessionsError?: string | null
  onRetrySessions?: () => void
  onSelectKeeper: (keeper: PhoneKeeperItem) => void
  onPrefetchKeeper?: (keeper: PhoneKeeperItem) => void
  onLongPressKeeper?: (keeper: PhoneKeeperItem) => void
  onPickWorkerSession: (sessionId: string) => void
  onLongPressWorkerSession?: (session: Session) => void
  onPrefetchSession?: (sessionId: string) => void
  onPickPlainProject?: (projectId: string) => void
  onLongPressProject?: (project: ProjectView) => void
  onRestoreProject?: (project: ProjectView) => void
  onDeleteArchivedProject?: (project: ProjectView) => void
  onLongPressArchivedProject?: (project: ProjectView) => void
  onPickDeviceAgent: (agent: Agent) => void
  onLongPressDeviceAgent?: (agent: Agent) => void
  onAddBot: () => void
  onCreateProject?: () => void
  onConnectDevices?: () => void
  onConnectServer?: () => void
}) {
  const t = useT()
  const lang = useLang()
  const [searchOpen, setSearchOpen] = useState(false)
  const [workersExpanded, setWorkersExpanded] = useState(false)
  const [archivedOpen, setArchivedOpen] = useState(false)
  const searchRef = useRef<HTMLInputElement>(null)
  const keeperLP = useListLongPress<PhoneKeeperItem>((k) => onLongPressKeeper?.(k), { disabled: !onLongPressKeeper })
  const workerLP = useListLongPress<Session>((s) => onLongPressWorkerSession?.(s), { disabled: !onLongPressWorkerSession })
  const projLP = useListLongPress<ProjectView>((p) => onLongPressProject?.(p), { disabled: !onLongPressProject })
  const archProjLP = useListLongPress<ProjectView>((p) => onLongPressArchivedProject?.(p), { disabled: !onLongPressArchivedProject })
  const agentLP = useListLongPress<Agent>((a) => onLongPressDeviceAgent?.(a), { disabled: !onLongPressDeviceAgent })

  const hasQuery = query.trim().length > 0
  const showWorkersBody = workersExpanded || (hasQuery && (model.allWorkers.length > 0 || model.plainProjects.length > 0 || archivedProjects.length > 0))
  const activeWorkerCount = model.activeWorkers.length
  const totalBackstageCount = model.allWorkers.length + model.plainProjects.length + archivedProjects.length

  const subtitleOf = (k: PhoneKeeperItem): string => {
    const statusPrefix = k.waiting
      ? t('chat.s.waiting')
      : k.runningWorkerCount > 0
        ? t('chat.ph.keeperWorkersRunning', { n: k.runningWorkerCount })
        : k.running
          ? t('chat.s.running')
          : ''
    const base = k.preview.trim()
      || (k.kind === 'chief'
        ? t('chat.ph.chiefRole')
        : k.kind === 'project' && k.deviceLabel
          ? t('chat.ph.projectKeeperRole', { device: k.deviceLabel })
          : t('chat.ph.botRole'))
    return statusPrefix ? `${statusPrefix} · ${base}` : base
  }

  return (
    <nav className="ph-chat-list ph-keeper-roster" aria-label={t('chat.ph.keepersTitle')} data-testid="phone-keeper-roster">
      <div className="ph-list-head ph-roster-head">
        <div className="ph-roster-head-copy">
          <h1 className="phone-large-title">{t('chat.ph.keepersTitle')}</h1>
        </div>
        <div className="ph-list-head-acts">
          <ShellNotificationBell className="ph-icon-btn" />
          <button
            type="button"
            className={cx('ph-icon-btn ph-list-search-btn', (searchOpen || hasQuery) && 'is-active')}
            aria-label={t('chat.ph.keepersSearchPh')}
            aria-expanded={searchOpen || hasQuery}
            onClick={() => {
              if (searchOpen || hasQuery) {
                onQueryChange('')
                setSearchOpen(false)
              } else {
                setSearchOpen(true)
                requestAnimationFrame(() => searchRef.current?.focus())
              }
            }}
          >
            <Search size={19} strokeWidth={2} aria-hidden />
          </button>
        </div>
      </div>

      {(searchOpen || hasQuery) && (
        <label className="ph-search">
          <Search size={16} strokeWidth={2} aria-hidden />
          <input
            ref={searchRef}
            type="search"
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            placeholder={t('chat.ph.keepersSearchPh')}
            aria-label={t('chat.ph.keepersSearchPh')}
            enterKeyHint="search"
          />
          <button
            type="button"
            className="ph-search-clear"
            aria-label={t('common.close')}
            onClick={() => { onQueryChange(''); setSearchOpen(false) }}
          >
            <X size={14} strokeWidth={2.4} />
          </button>
        </label>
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

      {loading && model.keepers.length === 0 && (
        <div className="ph-proj-skel" role="status" aria-label={t('common.loading')}>
          <Skeleton h={68} />
          <Skeleton h={56} />
          <Skeleton h={56} />
        </div>
      )}

      {/* Pinned Chief Hero Card */}
      {model.chief && (() => {
        const chief = model.chief!
        const lp = keeperLP.bind(chief)
        return (
          <button
            type="button"
            className={cx('ph-roster-chief', chief.running && 'is-running', chief.waiting && 'is-waiting')}
            data-roster-keeper={chief.id}
            onPointerDown={(e) => { onPrefetchKeeper?.(chief); lp.onPointerDown(e) }}
            onPointerMove={lp.onPointerMove}
            onPointerUp={lp.onPointerUp}
            onPointerCancel={lp.onPointerCancel}
            onClickCapture={lp.onClickCapture}
            onContextMenu={onLongPressKeeper ? (e) => { e.preventDefault(); e.stopPropagation(); onLongPressKeeper(chief) } : undefined}
            onClick={() => onSelectKeeper(chief)}
          >
            <span className={cx('ph-roster-av is-chief', agentTone(chief.agent), chief.running && 'is-running')}>
              <KeeperGlyph agent={chief.agent} size={26} />
              <span className={cx('ph-presence', chief.offline ? 'is-off' : chief.waiting ? 'is-busy' : chief.running ? 'is-running' : 'is-on')} />
            </span>
            <span className="ph-roster-copy">
              <span className="ph-roster-l1">
                <b className={cx(chief.unread && 'is-unread')}>{chief.name}</b>
                {chief.lastAt && (
                  <time dateTime={chief.lastAt}>{relTime(chief.lastAt, lang).replace(/ ?(ago|前)$/, '')}</time>
                )}
                {chief.unread && <span className="ph-unread" role="img" aria-label={t('cx.unread')} />}
              </span>
              <span className="ph-roster-l2 clamp-1">{subtitleOf(chief)}</span>
            </span>
          </button>
        )
      })()}

      {/* Clean Grouped Project & Personal Keepers */}
      {model.secondaryKeepers.length > 0 && (
        <>
          <div className="ph-section-h ph-roster-sec">
            <span>{t('chat.ph.keepersGroup')} ({model.secondaryKeepers.length})</span>
          </div>
          <ul className="ph-sessions ph-roster-list" aria-label={t('chat.ph.keepersGroup')}>
            {model.secondaryKeepers.map((k) => {
              const lp = keeperLP.bind(k)
              return (
              <li key={k.id}>
                <button
                  type="button"
                  className={cx('ph-roster-row', k.running && 'is-running', k.waiting && 'is-waiting')}
                  data-roster-keeper={k.id}
                  onPointerDown={(e) => { onPrefetchKeeper?.(k); lp.onPointerDown(e) }}
                  onPointerMove={lp.onPointerMove}
                  onPointerUp={lp.onPointerUp}
                  onPointerCancel={lp.onPointerCancel}
                  onClickCapture={lp.onClickCapture}
                  onContextMenu={onLongPressKeeper ? (e) => { e.preventDefault(); e.stopPropagation(); onLongPressKeeper(k) } : undefined}
                  onClick={() => onSelectKeeper(k)}
                >
                  <span className={cx('ph-roster-av', agentTone(k.agent), k.running && 'is-running')}>
                    <KeeperGlyph agent={k.agent} size={22} />
                    {k.pendingCount > 0 && (
                      <span className="ph-proj-badge" aria-label={t('projects.today.pendingBadge', { n: k.pendingCount })}>
                        {k.pendingCount > 9 ? '9+' : k.pendingCount}
                      </span>
                    )}
                    <span className={cx('ph-presence', k.offline ? 'is-off' : k.waiting ? 'is-busy' : k.running ? 'is-running' : 'is-on')} />
                  </span>
                  <span className="ph-roster-copy">
                    <span className="ph-roster-l1">
                      <b className={cx(k.unread && 'is-unread')}>{k.name}</b>
                      {k.waiting ? (
                        <span className="ph-live-pill is-waiting"><span className="ph-dot-terra" aria-hidden />{t('chat.s.waiting')}</span>
                      ) : k.running ? (
                        <span className="ph-live-pill is-running"><Loader2 size={10} className="ph-spin-ok" aria-hidden />{t('chat.s.running')}</span>
                      ) : null}
                      {k.lastAt && (
                        <time dateTime={k.lastAt}>{relTime(k.lastAt, lang).replace(/ ?(ago|前)$/, '')}</time>
                      )}
                      {k.unread && <span className="ph-unread" role="img" aria-label={t('cx.unread')} />}
                    </span>
                    <span className={cx('ph-roster-l2 clamp-1', (k.running || k.waiting) && 'is-active')}>
                      {subtitleOf(k)}
                    </span>
                  </span>
                </button>
              </li>
              )
            })}
          </ul>
        </>
      )}

      {/* Empty state when no keepers exist at all */}
      {!loading && model.keepers.length === 0 && (
        <div className="ph-none">
          {hasQuery ? t('chat.ph.noMatch') : (
            <div className="stack gap-2" style={{ alignItems: 'center' }}>
              <strong style={{ color: 'var(--text)' }}>{t('chat.ph.directEmptyTitle')}</strong>
              <span className="settings-hint">{t('chat.ph.directEmptyBody')}</span>
              <Button
                size="sm"
                variant="primary"
                onClick={() => {
                  if (liveOn) { onConnectDevices ? onConnectDevices() : (window.location.hash = '#/settings/devices') }
                  else { onConnectServer ? onConnectServer() : (window.location.hash = '#/settings/server') }
                }}
              >
                {t(liveOn ? 'live.chat.empty.connectDevice' : 'live.chat.empty.connectServer')}
              </Button>
            </div>
          )}
        </div>
      )}

      {/* Collapsed Backstage: Background Runs, Plain Projects & Device Terminals */}
      <div className="ph-roster-backstage">
        <button
          type="button"
          className="ph-roster-backstage-toggle"
          data-testid="phone-roster-backstage-toggle"
          aria-expanded={showWorkersBody}
          onClick={() => setWorkersExpanded((v) => !v)}
        >
          <span className="ph-roster-backstage-left">
            <Terminal size={15} strokeWidth={1.9} aria-hidden />
            <span>{t('chat.ph.workerDrawerTitle')}</span>
            {activeWorkerCount > 0 ? (
              <span className="ph-live-pill is-running">{t('chat.ph.workerDrawerRunning', { n: activeWorkerCount })}</span>
            ) : totalBackstageCount > 0 ? (
              <span className="ph-roster-backstage-count">{t('chat.ph.workerDrawerCount', { n: totalBackstageCount })}</span>
            ) : null}
          </span>
          <ChevronDown size={16} className={cx('ph-roster-backstage-chev', showWorkersBody && 'is-open')} aria-hidden />
        </button>

        {showWorkersBody && (
          <div className="ph-roster-backstage-body" data-testid="phone-roster-backstage-body">
            {model.allWorkers.length > 0 && (
              <ul className="ph-sessions ph-roster-workers-list">
                {model.allWorkers.slice(0, 12).map((w) => {
                  const lp = workerLP.bind(w.session)
                  return (
                  <li key={w.session.id}>
                    <button
                      type="button"
                      className="ph-session"
                      data-worker-session={w.session.id}
                      onPointerDown={(e) => { onPrefetchSession?.(w.session.id); lp.onPointerDown(e) }}
                      onPointerMove={lp.onPointerMove}
                      onPointerUp={lp.onPointerUp}
                      onPointerCancel={lp.onPointerCancel}
                      onClickCapture={lp.onClickCapture}
                      onContextMenu={onLongPressWorkerSession ? (e) => { e.preventDefault(); e.stopPropagation(); onLongPressWorkerSession(w.session) } : undefined}
                      onClick={() => onPickWorkerSession(w.session.id)}
                    >
                      <span className={cx('ph-session-icon', agentTone(w.agent), w.running && 'is-running')}>
                        <KeeperGlyph agent={w.agent} size={15} />
                      </span>
                      <span className="ph-session-copy">
                        <span className="ph-session-l1">
                          <b>{w.title}</b>
                          {w.waiting ? (
                            <span className="ph-live-pill is-waiting">{t('chat.s.waiting')}</span>
                          ) : w.running ? (
                            <span className="ph-live-pill is-running">{t('chat.s.running')}</span>
                          ) : w.monitoring ? (
                            <span className="ph-live-pill is-monitoring">{t('chat.s.monitoring')}</span>
                          ) : null}
                          <time dateTime={w.session.lastAt}>{relTime(w.session.lastAt, lang).replace(/ ?(ago|前)$/, '')}</time>
                        </span>
                        <span className="ph-session-meta">
                          {[w.agentShortName, w.project?.name || w.deviceLabel].filter(Boolean).join(' · ')}
                        </span>
                      </span>
                    </button>
                  </li>
                  )
                })}
              </ul>
            )}

            {model.plainProjects.length > 0 && onPickPlainProject && (
              <>
                <div className="ph-section-h">{t('chat.ph.workerPlainProjects')}</div>
                <ul className="ph-sessions">
                  {model.plainProjects.map((p) => {
                    const lp = projLP.bind(p)
                    return (
                    <li key={p.id}>
                      <button
                        type="button"
                        className="ph-session"
                        data-plain-project={p.id}
                        onPointerDown={lp.onPointerDown}
                        onPointerMove={lp.onPointerMove}
                        onPointerUp={lp.onPointerUp}
                        onPointerCancel={lp.onPointerCancel}
                        onClickCapture={lp.onClickCapture}
                        onContextMenu={onLongPressProject ? (e) => { e.preventDefault(); e.stopPropagation(); onLongPressProject(p) } : undefined}
                        onClick={() => onPickPlainProject(p.id)}
                      >
                        <span className="ph-session-icon tone-slate"><Folder size={15} strokeWidth={1.85} aria-hidden /></span>
                        <span className="ph-session-copy">
                          <span className="ph-session-l1"><b>{p.name}</b></span>
                          <span className="ph-session-meta">{p.deviceName || p.rootPath}</span>
                        </span>
                        <ChevronRight size={15} className="ph-chev" aria-hidden />
                      </button>
                    </li>
                    )
                  })}
                </ul>
              </>
            )}

            {archivedProjects.length > 0 && (
              <>
                <button
                  type="button"
                  className="ph-section-h ph-archived-toggle"
                  data-testid="phone-archived-projects-toggle"
                  aria-expanded={archivedOpen}
                  onClick={() => setArchivedOpen((v) => !v)}
                >
                  <span className="row gap-1">
                    <Archive size={13} aria-hidden />
                    <span>{t('projects.archived.heading', { n: archivedProjects.length })}</span>
                  </span>
                  <ChevronDown size={14} className={cx('ph-roster-backstage-chev', archivedOpen && 'is-open')} aria-hidden />
                </button>
                {archivedOpen && (
                  <ul className="ph-sessions" data-testid="phone-archived-projects-list">
                    {archivedProjects.map((p) => {
                      const lp = archProjLP.bind(p)
                      return (
                        <li key={p.id}>
                          <div
                            className="ph-session ph-archived-proj-row"
                            data-archived-project={p.id}
                            onPointerDown={lp.onPointerDown}
                            onPointerMove={lp.onPointerMove}
                            onPointerUp={lp.onPointerUp}
                            onPointerCancel={lp.onPointerCancel}
                            onClickCapture={lp.onClickCapture}
                            onContextMenu={onLongPressArchivedProject ? (e) => { e.preventDefault(); e.stopPropagation(); onLongPressArchivedProject(p) } : undefined}
                          >
                            <span className="ph-session-icon tone-slate"><Archive size={14} strokeWidth={1.85} aria-hidden /></span>
                            <span className="ph-session-copy">
                              <span className="ph-session-l1"><b>{p.name}</b></span>
                              <span className="ph-session-meta">{p.deviceName || p.rootPath}</span>
                            </span>
                            <div className="row gap-1">
                              {onRestoreProject && (
                                <Button
                                  size="sm"
                                  variant="secondary"
                                  icon={RotateCcw}
                                  data-testid={`phone-restore-project-${p.id}`}
                                  onClick={(e) => { e.stopPropagation(); onRestoreProject(p) }}
                                >
                                  {t('projects.archived.restore')}
                                </Button>
                              )}
                              {onDeleteArchivedProject && (
                                <Button
                                  size="sm"
                                  variant="danger"
                                  icon={Trash2}
                                  aria-label={t('projects.menu.delete')}
                                  data-testid={`phone-delete-archived-project-${p.id}`}
                                  onClick={(e) => { e.stopPropagation(); onDeleteArchivedProject(p) }}
                                />
                              )}
                            </div>
                          </div>
                        </li>
                      )
                    })}
                  </ul>
                )}
              </>
            )}

            {model.deviceAgents.length > 0 && (
              <>
                <div className="ph-section-h">{t('chat.ph.workerDeviceAgents')}</div>
                <div className="ph-roster-dev-chips">
                  {model.deviceAgents.map((a) => {
                    const lp = agentLP.bind(a)
                    return (
                    <button
                      key={a.id}
                      type="button"
                      className="ph-roster-dev-chip"
                      data-phone-work-agent={a.id}
                      onPointerDown={lp.onPointerDown}
                      onPointerMove={lp.onPointerMove}
                      onPointerUp={lp.onPointerUp}
                      onPointerCancel={lp.onPointerCancel}
                      onClickCapture={lp.onClickCapture}
                      onContextMenu={onLongPressDeviceAgent ? (e) => { e.preventDefault(); e.stopPropagation(); onLongPressDeviceAgent(a) } : undefined}
                      onClick={() => onPickDeviceAgent(a)}
                    >
                      <KeeperGlyph agent={a} size={14} />
                      <span>{a.name}</span>
                    </button>
                    )
                  })}
                </div>
              </>
            )}

            <div className="ph-roster-backstage-acts">
              <Button size="sm" variant="secondary" onClick={onAddBot}>
                <Plus size={14} aria-hidden /> {t('chat.bot.add')}
              </Button>
              {onCreateProject && (
                <Button size="sm" variant="secondary" onClick={onCreateProject}>
                  <FolderPlus size={14} aria-hidden /> {t('projects.sidebar.create')}
                </Button>
              )}
            </div>
          </div>
        )}
      </div>
    </nav>
  )
})

/* ============================================================================
 * Shared Bottom Sheet: Keeper Profile Card (replaces IDE clutter in composer/bar)
 * ============================================================================ */
export function PhoneKeeperProfileSheet({
  open,
  onClose,
  keeper,
  liveOn = false,
  allWorkersCount,
  activeWorkersCount,
  onOpenWorkers,
  onOpenDoc,
  onEditProject,
  onEditBot,
  onOpenModelOptions,
  onOpenFilesDrawer,
  onCopySessionLink,
  onAddBot,
  onCreateProject,
}: {
  open: boolean
  onClose: () => void
  keeper?: PhoneKeeperItem
  liveOn?: boolean
  allWorkersCount: number
  activeWorkersCount: number
  onOpenWorkers: () => void
  onOpenDoc?: (path: string) => void
  onEditProject?: (project: ProjectView) => void
  onEditBot?: (keeper: PhoneKeeperItem, tab: BotSettingsTab) => void
  onOpenModelOptions?: () => void
  onOpenFilesDrawer?: () => void
  onCopySessionLink?: () => void
  onAddBot?: () => void
  onCreateProject?: () => void
}) {
  const t = useT()
  if (!keeper) return null
  const isChief = keeper.kind === 'chief'
  const customDuty = !isChief && keeper.agent ? cleanBotDutyText(keeper.agent.role, keeper.agent) : ''
  const roleLine = isChief
    ? t('chat.ph.chiefRole')
    : keeper.kind === 'project'
      ? (keeper.project?.description?.trim()
        || customDuty
        || (keeper.deviceLabel ? t('chat.ph.projectKeeperRole', { device: keeper.deviceLabel }) : t('chat.ph.botRole')))
      : (customDuty || t('chat.ph.botRole'))
  const scopedRunningCount = isChief
    ? Math.max(keeper.runningWorkerCount, activeWorkersCount)
    : keeper.runningWorkerCount
  const scopedWorkersCount = isChief ? allWorkersCount : keeper.workers.length
  const workerSummary = scopedRunningCount > 0
    ? t('chat.ph.keeperWorkersRunning', { n: scopedRunningCount })
    : scopedWorkersCount > 0
      ? t('chat.ph.workerDrawerCount', { n: scopedWorkersCount })
      : t('chat.ph.keeperWorkersEmpty')
  const showCreateProject = isChief && Boolean(onCreateProject)
  const showAddBot = Boolean(onAddBot)

  return (
    <Overlay open={open} onClose={onClose} title={t('chat.ph.keeperCardTitle')}>
      <div className="ph-profile-sheet">
        <div className="ph-profile-hero">
          <span className={cx('ph-roster-av is-chief', agentTone(keeper.agent))}>
            <KeeperGlyph agent={keeper.agent} size={26} />
          </span>
          <div className="ph-profile-hero-copy">
            <strong>{keeper.name}</strong>
            <span>{roleLine}</span>
          </div>
        </div>

        <ul className="ph-group has-tiles">
          <li>
            <button type="button" className="ph-row" data-testid="phone-profile-workers" onClick={() => { onClose(); onOpenWorkers() }}>
              <span className="ph-tile t-green" aria-hidden><Terminal strokeWidth={2} /></span>
              <span className="ph-row-copy">
                <span className="ph-row-title">{t('chat.ph.keeperWorkers')}</span>
                <span className="ph-row-sub">{workerSummary}</span>
              </span>
              <ChevronRight size={18} className="ph-chev" aria-hidden />
            </button>
          </li>
          {onOpenFilesDrawer && (
            <li>
              <button type="button" className="ph-row" data-testid="phone-profile-files" onClick={() => { onClose(); onOpenFilesDrawer() }}>
                <span className="ph-tile t-teal" aria-hidden><Files strokeWidth={2} /></span>
                <span className="ph-row-copy">
                  <span className="ph-row-title">{t('wb.tabs.files')}</span>
                  <span className="ph-row-sub">{t('wb.tabs.changes')}</span>
                </span>
                <ChevronRight size={18} className="ph-chev" aria-hidden />
              </button>
            </li>
          )}
          {onCopySessionLink && (
            <li>
              <button type="button" className="ph-row" onClick={() => { onClose(); onCopySessionLink() }}>
                <span className="ph-tile t-gray" aria-hidden><Copy strokeWidth={2} /></span>
                <span className="ph-row-copy">
                  <span className="ph-row-title">{t('chat.menu.copyLink')}</span>
                </span>
                <ChevronRight size={18} className="ph-chev" aria-hidden />
              </button>
            </li>
          )}
          {keeper.project?.docPath && onOpenDoc && (
            <li>
              <button type="button" className="ph-row" onClick={() => { onClose(); onOpenDoc(keeper.project!.docPath!) }}>
                <span className="ph-tile t-blue" aria-hidden><FileText strokeWidth={2} /></span>
                <span className="ph-row-copy">
                  <span className="ph-row-title">{t('chat.ph.keeperDoc')}</span>
                  <span className="ph-row-sub">{keeper.project.docPath}</span>
                </span>
                <ChevronRight size={18} className="ph-chev" aria-hidden />
              </button>
            </li>
          )}
          {keeper.project && onEditProject && (
            <li>
              <button type="button" className="ph-row" onClick={() => { onClose(); onEditProject(keeper.project!) }}>
                <span className="ph-tile t-indigo" aria-hidden><Folder strokeWidth={2} /></span>
                <span className="ph-row-copy">
                  <span className="ph-row-title">{t('chat.ph.keeperProjectSettings')}</span>
                  <span className="ph-row-sub">{keeper.project.rootPath}</span>
                </span>
                <ChevronRight size={18} className="ph-chev" aria-hidden />
              </button>
            </li>
          )}
          {keeper.agent && onEditBot ? (
            <li>
              <button type="button" className="ph-row" data-testid="phone-profile-edit-bot" onClick={() => { onClose(); onEditBot(keeper, 'general') }}>
                <span className="ph-tile t-indigo" aria-hidden><SlidersHorizontal strokeWidth={2} /></span>
                <span className="ph-row-copy">
                  <span className="ph-row-title">
                    {t(isChief ? 'botSettings.configChiefBtn' : keeper.project ? 'botSettings.configKeeperBtn' : 'botSettings.configBtn')}
                  </span>
                  <span className="ph-row-sub">
                    {liveOn ? t('botSettings.unifiedShortHint') : t('botSettings.generalShortHint')}
                  </span>
                </span>
                <ChevronRight size={18} className="ph-chev" aria-hidden />
              </button>
            </li>
          ) : onOpenModelOptions ? (
            <li>
              <button type="button" className="ph-row" data-testid="phone-profile-model-opts" onClick={() => { onClose(); onOpenModelOptions() }}>
                <span className="ph-tile t-gray" aria-hidden><SlidersHorizontal strokeWidth={2} /></span>
                <span className="ph-row-copy">
                  <span className="ph-row-title">{t('chat.ph.keeperModelOptions')}</span>
                  <span className="ph-row-sub">{t('chat.ph.keeperModelOptionsHint')}</span>
                </span>
                <ChevronRight size={18} className="ph-chev" aria-hidden />
              </button>
            </li>
          ) : null}
        </ul>

        {(showCreateProject || showAddBot) && (
          <ul className="ph-group has-tiles">
            {showCreateProject && onCreateProject && (
              <li>
                <button type="button" className="ph-row" data-testid="phone-profile-create-project" onClick={() => { onClose(); onCreateProject() }}>
                  <span className="ph-tile t-teal" aria-hidden><FolderPlus strokeWidth={2} /></span>
                  <span className="ph-row-copy"><span className="ph-row-title">{t('projects.sidebar.create')}</span></span>
                  <ChevronRight size={18} className="ph-chev" aria-hidden />
                </button>
              </li>
            )}
            {showAddBot && onAddBot && (
              <li>
                <button type="button" className="ph-row" data-testid="phone-profile-add-bot" onClick={() => { onClose(); onAddBot() }}>
                  <span className="ph-tile t-orange" aria-hidden><Plus strokeWidth={2} /></span>
                  <span className="ph-row-copy"><span className="ph-row-title">{t('chat.bot.add')}</span></span>
                  <ChevronRight size={18} className="ph-chev" aria-hidden />
                </button>
              </li>
            )}
          </ul>
        )}
      </div>
    </Overlay>
  )
}

/* ============================================================================
 * Shared Bottom Sheet: Background Runs & Device Terminals (Backstage Escape Hatch)
 * ============================================================================ */
export function PhoneWorkerPeekSheet({
  open,
  onClose,
  title,
  workers,
  plainProjects,
  archivedProjects = [],
  deviceAgents,
  onPickWorkerSession,
  onLongPressWorkerSession,
  onPickPlainProject,
  onLongPressProject,
  onRestoreProject,
  onDeleteArchivedProject,
  onLongPressArchivedProject,
  onPickDeviceAgent,
  onLongPressDeviceAgent,
}: {
  open: boolean
  onClose: () => void
  title?: string
  workers: readonly PhoneWorkerItem[]
  plainProjects: readonly ProjectView[]
  archivedProjects?: readonly ProjectView[]
  deviceAgents: readonly Agent[]
  onPickWorkerSession: (sessionId: string) => void
  onLongPressWorkerSession?: (session: Session) => void
  onPickPlainProject?: (projectId: string) => void
  onLongPressProject?: (project: ProjectView) => void
  onRestoreProject?: (project: ProjectView) => void
  onDeleteArchivedProject?: (project: ProjectView) => void
  onLongPressArchivedProject?: (project: ProjectView) => void
  onPickDeviceAgent: (agent: Agent) => void
  onLongPressDeviceAgent?: (agent: Agent) => void
}) {
  const t = useT()
  const lang = useLang()
  const sorted = useMemo(() => workers.slice(0, 16), [workers])
  const workerLP = useListLongPress<Session>((s) => { onClose(); onLongPressWorkerSession?.(s) }, { disabled: !onLongPressWorkerSession })
  const projLP = useListLongPress<ProjectView>((p) => { onClose(); onLongPressProject?.(p) }, { disabled: !onLongPressProject })
  const archProjLP = useListLongPress<ProjectView>((p) => { onClose(); onLongPressArchivedProject?.(p) }, { disabled: !onLongPressArchivedProject })
  const agentLP = useListLongPress<Agent>((a) => { onClose(); onLongPressDeviceAgent?.(a) }, { disabled: !onLongPressDeviceAgent })

  return (
    <Overlay open={open} onClose={onClose} title={title ?? t('chat.ph.workerPeekTitle')}>
      <div className="ph-profile-sheet">
        <p className="ph-worker-peek-hint">{t('chat.ph.workerPeekHint')}</p>
        {sorted.length > 0 ? (
          <ul className="ph-group">
            {sorted.map((w) => {
              const lp = workerLP.bind(w.session)
              return (
              <li key={w.session.id}>
                <button
                  type="button"
                  className="ph-row"
                  onPointerDown={lp.onPointerDown}
                  onPointerMove={lp.onPointerMove}
                  onPointerUp={lp.onPointerUp}
                  onPointerCancel={lp.onPointerCancel}
                  onClickCapture={lp.onClickCapture}
                  onContextMenu={onLongPressWorkerSession ? (e) => { e.preventDefault(); e.stopPropagation(); onClose(); onLongPressWorkerSession(w.session) } : undefined}
                  onClick={() => { onClose(); onPickWorkerSession(w.session.id) }}
                >
                  <span className={cx('ph-session-icon', agentTone(w.agent), w.running && 'is-running')}>
                    <KeeperGlyph agent={w.agent} size={15} />
                  </span>
                  <span className="ph-row-copy">
                    <span className="ph-row-title">{w.title}</span>
                    <span className="ph-row-sub">
                      {[
                        w.waiting ? t('chat.s.waiting') : w.running ? t('chat.s.running') : w.monitoring ? t('chat.s.monitoring') : '',
                        w.agentShortName,
                        w.project?.name || w.deviceLabel,
                        relTime(w.session.lastAt, lang).replace(/ ?(ago|前)$/, ''),
                      ].filter(Boolean).join(' · ')}
                    </span>
                  </span>
                  <ChevronRight size={18} className="ph-chev" aria-hidden />
                </button>
              </li>
              )
            })}
          </ul>
        ) : (
          <p className="ph-worker-peek-empty">{t('chat.ph.workerEmpty')}</p>
        )}

        {plainProjects.length > 0 && onPickPlainProject && (
          <>
            <div className="ph-sec">{t('chat.ph.workerPlainProjects')}</div>
            <ul className="ph-group">
              {plainProjects.map((p) => {
                const lp = projLP.bind(p)
                return (
                <li key={p.id}>
                  <button
                    type="button"
                    className="ph-row"
                    onPointerDown={lp.onPointerDown}
                    onPointerMove={lp.onPointerMove}
                    onPointerUp={lp.onPointerUp}
                    onPointerCancel={lp.onPointerCancel}
                    onClickCapture={lp.onClickCapture}
                    onContextMenu={onLongPressProject ? (e) => { e.preventDefault(); e.stopPropagation(); onClose(); onLongPressProject(p) } : undefined}
                    onClick={() => { onClose(); onPickPlainProject(p.id) }}
                  >
                    <span className="ph-tile t-slate" aria-hidden><Folder strokeWidth={2} /></span>
                    <span className="ph-row-copy">
                      <span className="ph-row-title">{p.name}</span>
                      <span className="ph-row-sub">{p.deviceName || p.rootPath}</span>
                    </span>
                    <ChevronRight size={18} className="ph-chev" aria-hidden />
                  </button>
                </li>
                )
              })}
            </ul>
          </>
        )}

        {archivedProjects.length > 0 && (
          <>
            <div className="ph-sec">{t('projects.archived.heading', { n: archivedProjects.length })}</div>
            <ul className="ph-group">
              {archivedProjects.map((p) => {
                const lp = archProjLP.bind(p)
                return (
                <li key={p.id}>
                  <div
                    className="ph-row ph-archived-proj-row"
                    data-archived-project={p.id}
                    onPointerDown={lp.onPointerDown}
                    onPointerMove={lp.onPointerMove}
                    onPointerUp={lp.onPointerUp}
                    onPointerCancel={lp.onPointerCancel}
                    onClickCapture={lp.onClickCapture}
                    onContextMenu={onLongPressArchivedProject ? (e) => { e.preventDefault(); e.stopPropagation(); onClose(); onLongPressArchivedProject(p) } : undefined}
                  >
                    <span className="ph-tile t-slate" aria-hidden><Archive strokeWidth={2} /></span>
                    <span className="ph-row-copy">
                      <span className="ph-row-title">{p.name}</span>
                      <span className="ph-row-sub">{p.deviceName || p.rootPath}</span>
                    </span>
                    <div className="row gap-1">
                      {onRestoreProject && (
                        <Button size="sm" variant="secondary" icon={RotateCcw} onClick={() => { onClose(); onRestoreProject(p) }}>
                          {t('projects.archived.restore')}
                        </Button>
                      )}
                      {onDeleteArchivedProject && (
                        <Button
                          size="sm"
                          variant="danger"
                          icon={Trash2}
                          aria-label={t('projects.menu.delete')}
                          data-testid={`phone-peek-delete-archived-project-${p.id}`}
                          onClick={(e) => { e.stopPropagation(); onClose(); onDeleteArchivedProject(p) }}
                        />
                      )}
                    </div>
                  </div>
                </li>
                )
              })}
            </ul>
          </>
        )}

        {deviceAgents.length > 0 && (
          <>
            <div className="ph-sec">{t('chat.ph.workerDeviceAgents')}</div>
            <div className="ph-roster-dev-chips is-in-sheet">
              {deviceAgents.map((a) => {
                const lp = agentLP.bind(a)
                return (
                <button
                  key={a.id}
                  type="button"
                  className="ph-roster-dev-chip"
                  onPointerDown={lp.onPointerDown}
                  onPointerMove={lp.onPointerMove}
                  onPointerUp={lp.onPointerUp}
                  onPointerCancel={lp.onPointerCancel}
                  onClickCapture={lp.onClickCapture}
                  onContextMenu={onLongPressDeviceAgent ? (e) => { e.preventDefault(); e.stopPropagation(); onClose(); onLongPressDeviceAgent(a) } : undefined}
                  onClick={() => { onClose(); onPickDeviceAgent(a) }}
                >
                  <KeeperGlyph agent={a} size={14} />
                  <span>{a.name}</span>
                </button>
                )
              })}
            </div>
          </>
        )}
      </div>
    </Overlay>
  )
}
