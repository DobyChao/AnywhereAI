/**
 * Orca Subagents panel for the Right Sidebar.
 *
 * Adapted from Orca (MIT, Lovecast Inc.):
 * - Roster view: right-sidebar/ai-vault/session-list/AiVaultSessionSubagents (SubagentSessionLine cards,
 *   AgentStateDot, outlined role/mode pill, message count, depth nesting)
 * - Detail view: native-chat/subagents/NativeChatSubagentSheetHeader + NativeChatSubagentViewBar
 *   (back button, interactive subagent switcher dropdown with depth indent + live status dot, compact Orca transcript,
 *   and sleek continuable composer or read-only explanation)
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { Send } from 'lucide-react'
import { Bot, Check, ChevronDown, ChevronLeft, ChevronRight, Lock, RefreshCw } from '../../ui/icons'
import type { PageProps } from '../../App'
import type { AgentEvent } from '../../lib/agentEvents'
import { useT } from '../../lib/i18n'
import { browserAvailable } from '../../lib/browserNative'
import { useStore } from '../../lib/store'
import { hubClient } from '../../lib/api'
import { isApiError } from '../../lib/api/client'
import { AutoGrowTextarea, cx, Skeleton } from '../../ui'
import { errText } from '../live/errors'
import { Transcript } from '../chat/Transcript'
import { deriveSubagents, entryStatus, shortId, subagentLaneTranscript, subagentToolFallback, type SubagentEntry } from './model'
import type { InspectorStore } from './useInspector'

const noop = () => {}

/** Orca AgentStateDot: running pulses emerald, inactive is muted slate, failed is rose. */
export function StatusDot({ status, label }: { status: 'running' | 'inactive' | 'failed'; label: string }) {
  return <span className={cx('cx-sub-dot orca-agent-dot', `is-${status}`)} role="img" aria-label={label} title={label} />
}

function ModeBadge({ mode }: { mode: SubagentEntry['mode'] }) {
  const t = useT()
  return <span className={cx('cx-sub-mode orca-sub-badge', `is-${mode}`)}>{t(`insp.sub.mode.${mode}`)}</span>
}

function laneSummary(events: AgentEvent[], agentId: string): { msgCount: number; preview: string } {
  let msgCount = 0
  let preview = ''
  for (const ev of events) {
    const path = ev.agentPath
    if (!path?.length || path[path.length - 1] !== agentId) continue
    if (ev.t === 'user' || ev.t === 'tool.start' || ev.t === 'text.end') msgCount++
    if (ev.t === 'text.delta' && ev.text) {
      preview = (preview + ev.text).slice(-140)
    } else if ((ev.t === 'user' || ev.t === 'message') && ev.text.trim() && !preview) {
      preview = ev.text.slice(0, 140)
    }
  }
  if (!preview) {
    const fb = subagentToolFallback(events, agentId)
    preview = fb.summary ?? fb.prompt ?? fb.output ?? ''
  }
  const clean = preview.replace(/\s+/g, ' ').trim()
  return { msgCount, preview: clean.length > 88 ? `${clean.slice(0, 88)}…` : clean }
}

export function SubagentsTab({ store, sessionId, cwd, events, go, onOpenFile, onOpenDiff }: {
  store: InspectorStore
  sessionId: string
  cwd?: string
  events: AgentEvent[]
  go: PageProps['go']
  onOpenFile?: InspectorStore['openFile']
  onOpenDiff?: InspectorStore['openDiff']
}) {
  const t = useT()
  const freshDerived = useMemo(() => deriveSubagents(events), [events])
  const entries = useMemo(() => {
    if (store.subagents.length === 0) return freshDerived
    const seen = new Set(store.subagents.map((e) => e.id))
    const extra = freshDerived.filter((e) => !seen.has(e.id))
    return extra.length > 0 ? [...store.subagents, ...extra] : store.subagents
  }, [store.subagents, freshDerived])
  const selected = useMemo<SubagentEntry | undefined>(() => {
    if (!store.selectedId) return undefined
    const existing = entries.find((entry) => entry.id === store.selectedId)
    if (existing) return existing
    const fb = subagentToolFallback(events, store.selectedId)
    if (fb.prompt || fb.output || fb.summary || fb.role || fb.toolName) {
      const status = fb.status === 'running' ? 'running' : fb.status === 'failed' ? 'failed' : 'inactive'
      return {
        id: store.selectedId,
        ...(fb.role ?? fb.prompt ? { name: fb.role ?? fb.prompt } : {}),
        mode: 'one-shot',
        activity: status === 'running' ? 'running' : 'inactive',
        status,
        depth: 1,
      }
    }
    return undefined
  }, [store.selectedId, entries, events])
  if (selected) {
    return (
      <SubagentDetail
        key={selected.id}
        entry={selected}
        entries={entries}
        store={store}
        sessionId={sessionId}
        cwd={cwd}
        events={events}
        go={go}
        onOpenFile={onOpenFile}
        onOpenDiff={onOpenDiff}
      />
    )
  }

  const runningCount = entries.filter((entry) => entryStatus(entry) === 'running').length

  return (
    <div className="orca-sub-panel" data-testid="inspector-subagents">
      {/* Orca 32px Panel Toolbar */}
      <div className="orca-pane-toolbar">
        <span className="orca-pane-title">
          <Bot size={13} strokeWidth={1.8} aria-hidden />
          <span>{t('insp.tab.subagents')}</span>
          {entries.length > 0 && <span className="orca-pane-count">{entries.length}</span>}
          {runningCount > 0 && (
            <span className="orca-sub-live-pill">
              <span className="orca-agent-dot is-running" aria-hidden />
              <span>{runningCount}</span>
            </span>
          )}
        </span>
        <div className="orca-pane-actions">
          <button
            type="button"
            className="orca-icon-btn"
            title={t('insp.sub.refresh')}
            aria-label={t('insp.sub.refresh')}
            onClick={() => { void store.refresh() }}
          >
            <RefreshCw size={13} className={cx(store.loading && 'cx-spin')} aria-hidden />
          </button>
        </div>
      </div>

      {/* Subagent Roster (Orca AiVaultSessionSubagents card rows) */}
      <div className="orca-sub-scroll">
        {entries.length === 0 ? (
          store.loading ? (
            <div className="orca-sub-skeletons">
              <Skeleton w="100%" h={48} />
              <Skeleton w="100%" h={48} />
            </div>
          ) : (
            <div className="orca-pane-empty">
              <Bot size={20} strokeWidth={1.5} aria-hidden />
              <p>{t('insp.sub.empty')}</p>
            </div>
          )
        ) : (
          <ul className="cx-sub-rows orca-sub-cards" role="list">
            {entries.map((entry) => {
              const status = entryStatus(entry)
              const name = entry.name || entry.label || t('insp.sub.nameFallback', { id: shortId(entry.id) })
              const depth = Math.max(1, entry.depth ?? 1)
              const summary = laneSummary(events, entry.id)
              return (
                <li key={entry.id} className={cx('orca-sub-card-item', depth > 1 && 'is-nested')}>
                  <button
                    type="button"
                    className="cx-sub-row orca-sub-card"
                    aria-label={t('insp.sub.openAria', { name })}
                    title={entry.id}
                    style={{ paddingLeft: 10 + (depth - 1) * 14 }}
                    onClick={() => store.selectSubagent(entry.id)}
                  >
                    <div className="orca-sub-card-top">
                      <StatusDot status={status} label={t(`insp.sub.status.${status}`)} />
                      <span className="cx-sub-name orca-sub-card-title">{name}</span>
                      <ChevronRight size={13} className="orca-sub-card-chev" aria-hidden />
                    </div>
                    <div className="orca-sub-card-meta">
                      <ModeBadge mode={entry.mode} />
                      <span className="orca-sub-card-stat">
                        {t(`insp.sub.status.${status}`)}
                      </span>
                      {summary.msgCount > 0 && (
                        <span className="orca-sub-card-stat">
                          {t('wb.sub.msgs', { n: summary.msgCount })}
                        </span>
                      )}
                    </div>
                    {summary.preview && (
                      <p className="orca-sub-card-preview">{summary.preview}</p>
                    )}
                  </button>
                </li>
              )
            })}
          </ul>
        )}

        {(store.supported === false || (store.supported === null && store.error !== null)) && (
          <div className="orca-sub-footnotes">
            {store.supported === false && entries.length === 0 && (
              <p className="orca-sub-note">{t('insp.sub.unsupported')}</p>
            )}
            {store.supported === false && entries.length > 0 && (
              <p className="orca-sub-note">{t('insp.sub.fallback')}</p>
            )}
            {store.supported === null && store.error !== null && (
              <p className="orca-sub-note is-error">{errText(t, store.error)}</p>
            )}
          </div>
        )}
      </div>
    </div>
  )
}

function SubagentDetail({ entry, entries, store, sessionId, cwd, events, go, onOpenFile, onOpenDiff }: {
  entry: SubagentEntry
  entries: SubagentEntry[]
  store: InspectorStore
  sessionId: string
  cwd?: string
  events: AgentEvent[]
  go: PageProps['go']
  onOpenFile?: InspectorStore['openFile']
  onOpenDiff?: InspectorStore['openDiff']
}) {
  const t = useT()
  const status = entryStatus(entry)
  const transcript = useMemo(() => subagentLaneTranscript(events, entry.id), [events, entry.id])
  const fallback = useMemo(() => subagentToolFallback(events, entry.id), [events, entry.id])
  const name = entry.name || entry.label || fallback.role || t('insp.sub.nameFallback', { id: shortId(entry.id) })
  const canContinue = store.supported === true && entry.mode === 'continuable'
  const [switcherOpen, setSwitcherOpen] = useState(false)
  const switcherRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    setSwitcherOpen(false)
  }, [sessionId])

  useEffect(() => {
    if (!switcherOpen) return
    const onPointerDown = (e: MouseEvent) => {
      if (!switcherRef.current?.contains(e.target as Node)) setSwitcherOpen(false)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSwitcherOpen(false)
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [switcherOpen])

  const parentEntry = entry.parentId ? entries.find((s) => s.id === entry.parentId) : undefined
  const parentName = parentEntry ? (parentEntry.name || parentEntry.label || shortId(parentEntry.id)) : null
  const showBrief = Boolean(
    fallback.role
    || fallback.model
    || fallback.effort
    || (fallback.prompt && fallback.prompt.trim() !== name.trim()),
  )
  const fallbackBody = fallback.summary || fallback.output

  return (
    <div className="cx-sub-detail orca-sub-detail" data-testid="inspector-subagent-detail" data-subagent-id={entry.id}>
      {/* Orca NativeChatSubagentSheetHeader + Switcher */}
      <header className="cx-sub-detail-head orca-sub-sheet-head">
        <button
          type="button"
          className="orca-icon-btn orca-sub-back-btn"
          aria-label={t('insp.sub.back')}
          title={t('insp.sub.back')}
          onClick={() => store.selectSubagent(null)}
        >
          <ChevronLeft size={15} aria-hidden />
        </button>

        <div className="orca-sub-switcher" ref={switcherRef}>
          <button
            type="button"
            className="orca-sub-switcher-trigger"
            aria-haspopup="menu"
            aria-expanded={switcherOpen}
            title={entry.id}
            onClick={() => setSwitcherOpen((v) => !v)}
          >
            <StatusDot status={status} label={t(`insp.sub.status.${status}`)} />
            <span className="cx-sub-detail-name orca-sub-switcher-name">{name}</span>
            {entries.length > 1 && <ChevronDown size={13} className="orca-sub-switcher-chev" aria-hidden />}
          </button>

          {switcherOpen && entries.length > 1 && (
            <div className="orca-sub-switcher-menu" role="menu" aria-label={t('wb.sub.switch')}>
              <button
                type="button"
                role="menuitem"
                className="orca-sub-switcher-item is-root"
                onClick={() => { setSwitcherOpen(false); store.selectSubagent(null) }}
              >
                <ChevronLeft size={12} aria-hidden />
                <span>{t('wb.sub.allSubagents')}</span>
              </button>
              <div className="orca-sub-switcher-sep" role="separator" />
              {entries.map((item) => {
                const itemStatus = entryStatus(item)
                const itemName = item.name || item.label || t('insp.sub.nameFallback', { id: shortId(item.id) })
                const depth = Math.max(1, item.depth ?? 1)
                const isCurrent = item.id === entry.id
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={isCurrent}
                    className={cx('orca-sub-switcher-item', isCurrent && 'is-current')}
                    style={{ paddingLeft: `${10 + (depth - 1) * 14}px` }}
                    onClick={() => { setSwitcherOpen(false); store.selectSubagent(item.id) }}
                  >
                    <StatusDot status={itemStatus} label={t(`insp.sub.status.${itemStatus}`)} />
                    <span className="orca-sub-switcher-item-name">{itemName}</span>
                    {isCurrent && <Check size={12} className="orca-sub-switcher-check" aria-hidden />}
                  </button>
                )
              })}
            </div>
          )}
        </div>

        <ModeBadge mode={entry.mode} />
      </header>

      {parentEntry && parentName && (
        <div className="orca-sub-crumb">
          <button type="button" className="orca-sub-crumb-btn" onClick={() => store.selectSubagent(parentEntry.id)}>
            <ChevronLeft size={11} aria-hidden />
            <span>{parentName}</span>
          </button>
          <span aria-hidden className="orca-sub-crumb-sep">/</span>
          <span className="orca-sub-crumb-cur">{name}</span>
        </div>
      )}

      {showBrief && (
        <section className="orca-sub-brief" aria-label={t('insp.sub.taskPrompt')}>
          <div className="orca-sub-brief-meta">
            <span className="orca-sub-brief-label">{t('insp.sub.taskPrompt')}</span>
            {fallback.role && <span className="orca-sub-brief-pill">{fallback.role}</span>}
            {fallback.model && <span className="orca-sub-brief-pill">{fallback.model}</span>}
            {fallback.effort && <span className="orca-sub-brief-pill">{fallback.effort}</span>}
          </div>
          {fallback.prompt && <p className="orca-sub-brief-prompt">{fallback.prompt}</p>}
        </section>
      )}

      <div className="cx-sub-transcript orca-sub-transcript">
        <Transcript
          nodes={transcript.nodes}
          turns={transcript.turns}
          running={status === 'running'}
          chiefSession={false}
          canResult={false}
          onResult={noop}
          go={go}
          cwd={fallback.cwd ?? cwd}
          onOpenFile={onOpenFile ?? store.openFile}
          onOpenSubagent={store.openSubagent}
          onOpenDiff={onOpenDiff ?? store.openDiff}
          onOpenTerminal={store.openTerminal}
          onOpenUrl={browserAvailable() ? store.openUrl : undefined}
          empty={fallbackBody ? (
            <div className="orca-sub-fallback-output">
              <div className="orca-sub-brief-label">{t('insp.sub.result')}</div>
              <pre className="orca-sub-fallback-pre">{fallbackBody}</pre>
            </div>
          ) : (
            <div className="orca-pane-empty">
              {status === 'running' ? t('insp.sub.detail.running') : t('insp.sub.detail.empty')}
            </div>
          )}
          loading={null}
        />
      </div>

      {canContinue ? (
        <SubagentComposer key={`${sessionId}\u0000${entry.id}`} entry={entry} sessionId={sessionId} store={store} />
      ) : (
        <div className="cx-inspector-readonly orca-sub-readonly" role="status">
          <Lock size={12} aria-hidden />
          <span>
            {entry.mode === 'one-shot'
              ? t('insp.sub.readonly.oneShot')
              : entry.mode === 'external'
                ? t('insp.sub.readonly.external')
                : t('insp.sub.readonly.unknown')}
          </span>
        </div>
      )}
    </div>
  )
}

function SubagentComposer({ entry, sessionId, store }: { entry: SubagentEntry; sessionId: string; store: InspectorStore }) {
  const t = useT()
  const { toast } = useStore()
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const mountedRef = useRef(true)
  useEffect(() => () => { mountedRef.current = false }, [])
  const send = () => {
    const value = text.trim()
    if (!value || sending) return
    setSending(true)
    setError(null)
    void hubClient.post(`/api/v1/sessions/${encodeURIComponent(sessionId)}/subagents/${encodeURIComponent(entry.id)}/messages`, { text: value })
      .then(() => {
        if (mountedRef.current) setText('')
        toast(t('insp.sub.sent'))
        void store.refresh()
      })
      .catch((e: unknown) => {
        if (!mountedRef.current) return
        const code = isApiError(e) ? e.code : 'E_NETWORK'
        setError(code === 'E_SUBAGENT_NOT_RESUMABLE'
          ? t('insp.sub.err.notResumable')
          : code === 'E_DEVICE_OFFLINE'
            ? t('insp.sub.err.offline')
            : code === 'E_SUBAGENT_UNAVAILABLE'
              ? t('insp.sub.err.unavailable')
              : t('insp.sub.err.code', { code }))
      })
      .finally(() => { if (mountedRef.current) setSending(false) })
  }
  return (
    <div className="cx-sub-composer orca-sub-composer">
      {error !== null && <div className="cx-sub-composer-error" role="alert">{error}</div>}
      <div className="orca-sub-composer-box">
        <AutoGrowTextarea
          className="cx-sub-input orca-sub-input"
          minRows={2}
          value={text}
          aria-label={t('insp.sub.composer.label')}
          placeholder={t('insp.sub.composer.ph')}
          disabled={sending}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return
            if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send() }
          }}
        />
        <div className="orca-sub-composer-bar">
          <span className="orca-sub-composer-hint">{t('insp.sub.composer.hint')}</span>
          <button
            type="button"
            className="cx-sub-send orca-sub-send"
            disabled={sending || !text.trim()}
            onClick={send}
          >
            {sending ? <RefreshCw size={12} className="cx-spin" aria-hidden /> : <Send size={12} aria-hidden />}
            <span>{sending ? t('insp.sub.sending') : t('insp.sub.send')}</span>
          </button>
        </div>
      </div>
    </div>
  )
}
