import { memo, useCallback, useState } from 'react'
import {
  Activity,
  ChevronDown,
  ChevronRight,
  Clock,
  Eye,
  FilePen,
  Layers,
  ListChecks,
  Minus,
  Send,
  Terminal,
  Wrench,
} from 'lucide-react'
import type { Session } from '../../data/types'
import type { PageProps } from '../../App'
import type { FileOpenRequest } from '../inspector/model'
import { useT } from '../../lib/i18n'
import { cx } from '../../ui'
import { HubRow } from './OrcaMessageRow'
import { ProcessGroup } from './OrcaToolRun'
import {
  formatSilentActionLabel,
  formatSilentRunSummary,
  type SilentActionKind,
  type SilentRunBlock,
  type SilentTurnItem,
} from './silentTurns'

export interface OrcaSilentDividerProps {
  run: SilentRunBlock
  groupIndex: number
  sessions?: Session[]
  go: PageProps['go']
  onBeforeExpand?: () => void
  onOpenFile?: (target: FileOpenRequest) => void
  onOpenSubagent?: (id: string) => void
  onOpenDiff?: (path?: string) => void
  onOpenTerminal?: () => void
  onOpenUrl?: (url: string) => void
  onOpenWorkSession?: (sessionId: string) => void
  onOpenAcceptance?: (acceptanceId?: string) => void
}

function formatClock(at: number | undefined): string {
  if (at === undefined || !Number.isFinite(at) || at <= 0) return ''
  const d = new Date(at)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return `${hh}:${mm}`
}

function formatDurationShort(sec: number | undefined, t: ReturnType<typeof useT>): string {
  if (sec === undefined || sec <= 0) return ''
  if (sec >= 60) return t('cx.turn.duration.minutes', { m: Math.floor(sec / 60), s: sec % 60 })
  return t('cx.turn.duration.seconds', { s: sec })
}

function SilentKindIcon({ kind }: { kind: SilentActionKind }) {
  const cls = cx('orca-silent-ic', `is-${kind}`)
  switch (kind) {
    case 'doc':
      return <span className={cls} aria-hidden><FilePen size={12} /></span>
    case 'dispatch':
      return <span className={cls} aria-hidden><Send size={12} /></span>
    case 'task':
      return <span className={cls} aria-hidden><ListChecks size={12} /></span>
    case 'status':
      return <span className={cls} aria-hidden><Activity size={12} /></span>
    case 'schedule':
      return <span className={cls} aria-hidden><Clock size={12} /></span>
    case 'escalate':
      return <span className={cls} aria-hidden><Send size={12} /></span>
    case 'command':
      return <span className={cls} aria-hidden><Terminal size={12} /></span>
    case 'check':
      return <span className={cls} aria-hidden><Eye size={12} /></span>
    case 'noop':
      return <span className={cls} aria-hidden><Minus size={12} /></span>
    default:
      return <span className={cls} aria-hidden><Wrench size={12} /></span>
  }
}

function SilentItemDetail({
  item,
  sessions,
  go,
  onOpenFile,
  onOpenSubagent,
  onOpenDiff,
  onOpenTerminal,
  onOpenUrl,
  onOpenWorkSession,
  onOpenAcceptance,
}: {
  item: SilentTurnItem
  sessions?: Session[]
  go: PageProps['go']
  onOpenFile?: (target: FileOpenRequest) => void
  onOpenSubagent?: (id: string) => void
  onOpenDiff?: (path?: string) => void
  onOpenTerminal?: () => void
  onOpenUrl?: (url: string) => void
  onOpenWorkSession?: (sessionId: string) => void
  onOpenAcceptance?: (acceptanceId?: string) => void
}) {
  const t = useT()
  return (
    <div className="orca-silent-detail">
      {item.hub && (
        <HubRow
          n={item.hub}
          sessions={sessions}
          go={go}
          onOpenWorkSession={onOpenWorkSession}
          onOpenAcceptance={onOpenAcceptance}
        />
      )}
      {item.procNodes.length > 0 ? (
        <ProcessGroup
          nodes={item.procNodes}
          live={false}
          flatBotTimeline
          onOpenFile={onOpenFile}
          onOpenSubagent={onOpenSubagent}
          onOpenDiff={onOpenDiff}
          onOpenTerminal={onOpenTerminal}
          onOpenUrl={onOpenUrl}
          onOpenWorkSession={onOpenWorkSession}
          onOpenAcceptance={onOpenAcceptance}
        />
      ) : (
        <div className="orca-silent-noop">{t('cx.silent.noTools')}</div>
      )}
    </div>
  )
}

export const OrcaSilentDivider = memo(function OrcaSilentDivider({
  run,
  groupIndex,
  sessions,
  go,
  onBeforeExpand,
  onOpenFile,
  onOpenSubagent,
  onOpenDiff,
  onOpenTerminal,
  onOpenUrl,
  onOpenWorkSession,
  onOpenAcceptance,
}: OrcaSilentDividerProps) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const [openRows, setOpenRows] = useState<Set<string>>(() => new Set())

  const toggleMain = useCallback(() => {
    setOpen((prev) => {
      if (!prev) onBeforeExpand?.()
      return !prev
    })
  }, [onBeforeExpand])

  const toggleRow = useCallback((key: string) => {
    setOpenRows((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else {
        onBeforeExpand?.()
        next.add(key)
      }
      return next
    })
  }, [onBeforeExpand])

  const items = run.items
  if (items.length === 0) return null

  const isSingle = items.length === 1
  const single = isSingle ? items[0]! : undefined
  const summary = formatSilentRunSummary(items, t)
  const singleClock = single ? formatClock(single.at) : ''

  return (
    <div
      className={cx('orca-silent-run', open && 'is-open')}
      data-silent-run={items.length}
      data-orca-key={run.key}
      data-orca-gidx={groupIndex}
    >
      <div className="orca-silent-line">
        <span className="orca-silent-rule" aria-hidden />
        <button
          type="button"
          className="orca-silent-pill"
          aria-expanded={open}
          onClick={toggleMain}
        >
          {isSingle && single ? (
            <SilentKindIcon kind={single.primaryKind} />
          ) : (
            <span className="orca-silent-ic is-group" aria-hidden><Layers size={12} /></span>
          )}
          <span className="orca-silent-label">
            {isSingle ? t('cx.silent.single') : t('cx.silent.group', { n: items.length })}
          </span>
          {summary && <span className="orca-silent-summary">{summary}</span>}
          {singleClock && <span className="orca-silent-time">{singleClock}</span>}
          <span className="orca-silent-chev" aria-hidden>
            {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          </span>
        </button>
        <span className="orca-silent-rule" aria-hidden />
      </div>

      {open && isSingle && single && (
        <div className="orca-silent-panel">
          <SilentItemDetail
            item={single}
            sessions={sessions}
            go={go}
            onOpenFile={onOpenFile}
            onOpenSubagent={onOpenSubagent}
            onOpenDiff={onOpenDiff}
            onOpenTerminal={onOpenTerminal}
            onOpenUrl={onOpenUrl}
            onOpenWorkSession={onOpenWorkSession}
            onOpenAcceptance={onOpenAcceptance}
          />
        </div>
      )}

      {open && !isSingle && (
        <div className="orca-silent-panel is-list">
          {items.map((item) => {
            const rowOpen = openRows.has(item.key)
            const clock = formatClock(item.at)
            const action = formatSilentActionLabel(item.stats, t)
            const dur = formatDurationShort(item.durationSec, t)
            const stepLabel = item.stats.stepCount > 0
              ? t('cx.silent.steps', { n: item.stats.stepCount })
              : t('cx.silent.stepsZero')
            return (
              <div key={item.key} className={cx('orca-silent-row', rowOpen && 'is-open')}>
                <button
                  type="button"
                  className="orca-silent-row-head"
                  aria-expanded={rowOpen}
                  onClick={() => toggleRow(item.key)}
                >
                  <span className="orca-silent-row-left">
                    <SilentKindIcon kind={item.primaryKind} />
                    {clock && <span className="orca-silent-time">{clock}</span>}
                    <span className="orca-silent-row-action">{action}</span>
                  </span>
                  <span className="orca-silent-row-right">
                    <span className="orca-silent-row-meta">{stepLabel}</span>
                    {dur && <span className="orca-silent-row-meta is-dur">{dur}</span>}
                    <span className="orca-silent-chev" aria-hidden>
                      {rowOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                    </span>
                  </span>
                </button>
                {rowOpen && (
                  <div className="orca-silent-row-body">
                    <SilentItemDetail
                      item={item}
                      sessions={sessions}
                      go={go}
                      onOpenFile={onOpenFile}
                      onOpenSubagent={onOpenSubagent}
                      onOpenDiff={onOpenDiff}
                      onOpenTerminal={onOpenTerminal}
                      onOpenUrl={onOpenUrl}
                      onOpenWorkSession={onOpenWorkSession}
                      onOpenAcceptance={onOpenAcceptance}
                    />
                  </div>
                )}
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
})
