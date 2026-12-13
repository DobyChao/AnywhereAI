/**
 * Composer-slot furniture around chat: queued messages, the read-only notice, the todo strip — plus the
 * legacy dock names. `QuestionDock` / `ApprovalDock` / `GenericPendingDock` are thin aliases over the ONE
 * decision implementation in `decisionCards.tsx` (kept for the presentation script and older callers);
 * there is no second visual/interaction path here anymore.
 */
import { useEffect, useRef, useState } from 'react'
import { ArrowRight, Unlink } from 'lucide-react'
import { Check, ChevronDown, Lock, Pencil, Trash2 } from '../../ui/icons'
import type { TodoItem } from '../../data/types'
import type { PageProps } from '../../App'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import type { ApprovalDecision, ApprovalNode, QuestionNode } from '../../lib/agentEvents'
import { deriveTodoState, useTodoLaunch } from '../../lib/todoSessions'
import { TodoDetailSheet, TodoSessionChip } from '../todo-launch'
import { Button, cx } from '../../ui'
import type { QueuedMsg } from './useChatRuns'
import { DecisionPanel, type DecisionHandlers, type DockUi } from './decisionCards'
import './chat-ext.css'

export type { DockUi } from './decisionCards'

/** Takes over the composer slot while the agent waits for a decision. Alias → `DecisionPanel` (surface `dock`). */
export function ApprovalDock({ node, onDecide, disabledReason, ui }: {
  node: ApprovalNode
  onDecide: (decision: ApprovalDecision, optionId?: string, message?: string) => void
  disabledReason?: string
  ui?: DockUi
}) {
  const handlers: DecisionHandlers = { decide: (_node, decision, optionId, message) => onDecide(decision, optionId, message), ui: () => ui }
  return <DecisionPanel item={{ kind: 'approval', id: node.id, at: node.at, node }} surface="dock" handlers={handlers} disabledReason={disabledReason} />
}

/** `onAnswer(labels, ids)`: `labels` maps question id -> chosen option label (or free text); `ids` -> chosen option id (or free text). Demo uses labels, live mode ids. */
export function QuestionDock({ node, onAnswer, onDecline, disabledReason, ui }: {
  node: QuestionNode
  onAnswer: (labels: Record<string, string>, ids: Record<string, string>) => void
  onDecline?: () => void
  disabledReason?: string
  ui?: DockUi
}) {
  const handlers: DecisionHandlers = {
    answer: (_node, labels, ids) => onAnswer(labels, ids),
    ...(onDecline ? { declineQuestion: () => onDecline() } : {}),
    ui: () => ui,
  }
  return <DecisionPanel item={{ kind: 'question', id: node.id, at: node.at, node }} surface="dock" handlers={handlers} disabledReason={disabledReason} />
}

/** A pending request this client cannot answer: the same panel, pointing at the device. */
export function GenericPendingDock({ id, ui }: { id: string; ui?: DockUi }) {
  return <DecisionPanel item={{ kind: 'unknown', id }} surface="dock" handlers={{ ui: () => ui }} />
}

/** True when this queued item may be cancelled or force-sent (both human user and automatic/system items). */
export function isQueuedItemCancellable(item: Pick<QueuedMsg, 'cancellable' | 'origin'>): boolean {
  if (item.cancellable !== undefined) return item.cancellable
  return true
}

/** True iff the human user authored this queued item and its full untruncated text is available for inline editing. */
export function isQueuedItemEditable(item: Pick<QueuedMsg, 'cancellable' | 'origin' | 'textTruncated'>): boolean {
  return isQueuedItemCancellable(item) && (item.origin === undefined || item.origin.kind === 'user') && item.textTruncated !== true
}

/** Optional short source-badge i18n key for non-user automatic queued items. */
export function queuedItemBadgeKey(origin?: QueuedMsg['origin']): string | undefined {
  if (!origin || origin.kind === 'user') return undefined
  const src = origin.source ?? ''
  if (src === 'daily_digest' || src === 'report_handoff:daily_digest') return 'cx.queue.src.daily'
  if (src === 'report_handoff:morning_brief' || src === 'wake:morning_brief') return 'cx.queue.src.morning'
  if (src === 'report_handoff:evening_brief' || src === 'wake:evening_brief') return 'cx.queue.src.evening'
  if (src === 'report_handoff:weekly_review' || src === 'wake:weekly_review') return 'cx.queue.src.weekly'
  if (src === 'report_handoff:monthly_review' || src === 'wake:monthly_review') return 'cx.queue.src.monthly'
  if (src.startsWith('report_handoff')) return 'cx.queue.src.report'
  if (src === 'wake:reminder_due' || src === 'wake:todo_due' || src === 'wake:calendar_soon' || src === 'wake:custom_rule') return 'cx.queue.src.reminder'
  if (src === 'wake:watcher_triggered' || src === 'wake:watcher_failed') return 'cx.queue.src.watcher'
  if (src === 'wake:turn_done' || src === 'wake:user_turn_report') return 'cx.queue.src.receipt'
  if (src === 'wake:project_escalation' || src === 'wake:bot_notice' || src === 'chief' || src === 'project_bot' || src === 'bot') return 'cx.queue.src.bot'
  return 'cx.queue.src.auto'
}

/** Queued messages card (Cursor-style): stacked above the composer; defaults to sending after the active turn. Both user-sent and automatic/system items offer force-send (`→`) and remove (`🗑`); user-sent items also offer inline edit (`✎`). */
export function QueueDock({ items, canSteer, busy = true, supportsDirectSteer = true, onEdit, onRemove, onSteer }: {
  items: QueuedMsg[]
  canSteer: boolean
  /** Whether a foreground turn is currently running (controls force-send vs send-now wording). */
  busy?: boolean
  supportsDirectSteer?: boolean
  onEdit: (id: string, text: string) => void
  onRemove: (id: string) => void
  onSteer: (id: string, editedText?: string) => void
}) {
  const t = useT()
  const [editing, setEditing] = useState<string | null>(null)
  const [val, setVal] = useState('')
  const [collapsed, setCollapsed] = useState(false)
  const editHandledRef = useRef(false)
  useEffect(() => {
    if (editing !== null && !items.some((q) => q.id === editing)) {
      editHandledRef.current = true
      setEditing(null)
    }
  }, [editing, items])
  if (!items.length) return null
  const editableTextOf = (q: QueuedMsg): string => q.fullText ?? q.text
  const commitEdit = (q: QueuedMsg): void => {
    const next = val.trim()
    const baseline = editableTextOf(q).trim()
    if (next && next !== baseline) onEdit(q.id, next)
  }
  const interruptLabel = busy ? t('cx.queue.interruptNow') : t('cx.queue.sendNow')
  const interruptHint = !busy
    ? t('cx.queue.sendNowHint')
    : (supportsDirectSteer ? t('cx.queue.interruptNowHint') : t('cx.queue.stopAndSendHint'))
  return (
    <div className="cx-queue-wrap">
      <section className={cx('cx-queue-card', collapsed && 'is-collapsed')} aria-label={t('cx.queue.label', { n: items.length })} data-queue-card="true">
        <button
          type="button"
          className="cx-queue-head"
          aria-expanded={!collapsed}
          aria-label={collapsed ? t('cx.queue.expand') : t('cx.queue.collapse')}
          onClick={() => setCollapsed((v) => !v)}
        >
          <span className="cx-queue-title">{t('cx.queue.title')}</span>
          <span className="cx-queue-count" aria-hidden>{items.length}</span>
          <span className="cx-queue-sub clamp-1">{t('cx.queue.subtitle')}</span>
          <span className="grow" />
          <ChevronDown size={15} strokeWidth={1.8} aria-hidden className={cx('cx-queue-chev', collapsed && 'is-collapsed')} />
        </button>
        {!collapsed && (
          <ul className="cx-queue-list">
            {items.map((q) => {
              const canCancel = isQueuedItemCancellable(q)
              const canEdit = isQueuedItemEditable(q)
              const isAuto = q.origin !== undefined && q.origin.kind !== 'user'
              const badgeKey = queuedItemBadgeKey(q.origin)
              const isEditingRow = editing === q.id && canEdit
              return (
                <li
                  key={q.id}
                  className={cx('cx-queue-row', isAuto && 'is-auto')}
                  data-queue-item={q.id}
                  data-queue-origin={q.origin?.kind ?? 'user'}
                  data-queue-cancellable={canCancel ? 'true' : 'false'}
                >
                  {badgeKey && (
                    <span className="cx-queue-badge" data-queue-badge={q.origin?.source ?? q.origin?.kind}>
                      {t(badgeKey)}
                    </span>
                  )}
                  {isEditingRow
                    ? <textarea
                        className="input cx-queue-edit"
                        autoFocus
                        rows={val.includes('\n') ? Math.min(6, val.split('\n').length) : 1}
                        value={val}
                        aria-label={t('cx.queue.edit')}
                        onChange={(e) => setVal(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.nativeEvent.isComposing || e.keyCode === 229) return
                          if (e.key === 'Enter' && !e.shiftKey) {
                            e.preventDefault()
                            editHandledRef.current = true
                            commitEdit(q)
                            setEditing(null)
                          } else if (e.key === 'Escape') {
                            e.preventDefault()
                            editHandledRef.current = true
                            setEditing(null)
                          }
                        }}
                        onBlur={() => {
                          if (editHandledRef.current) return
                          editHandledRef.current = true
                          commitEdit(q)
                          setEditing(null)
                        }} />
                    : <span className="cx-queue-text clamp-1 grow" title={editableTextOf(q)}>{q.text}</span>}
                  {canCancel && (
                    <div className="cx-queue-actions">
                      {canSteer && (
                        <button
                          type="button"
                          className="cx-queue-act is-interrupt"
                          data-queue-action="interrupt"
                          aria-label={interruptLabel}
                          title={interruptHint}
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => {
                            if (isEditingRow) {
                              editHandledRef.current = true
                              const next = val.trim()
                              const baseline = editableTextOf(q).trim()
                              setEditing(null)
                              if (next && next !== baseline) {
                                onSteer(q.id, next)
                              } else {
                                onSteer(q.id)
                              }
                              return
                            }
                            if (editing !== null) {
                              const prev = items.find((x) => x.id === editing)
                              editHandledRef.current = true
                              if (prev && isQueuedItemEditable(prev)) commitEdit(prev)
                              setEditing(null)
                            }
                            onSteer(q.id)
                          }}
                        >
                          <ArrowRight size={15} strokeWidth={1.8} aria-hidden />
                        </button>
                      )}
                      {canEdit && (
                        isEditingRow
                          ? (
                            <button
                              type="button"
                              className="cx-queue-act"
                              data-queue-action="save"
                              aria-label={t('common.save')}
                              title={t('common.save')}
                              onMouseDown={(e) => e.preventDefault()}
                              onClick={() => {
                                editHandledRef.current = true
                                commitEdit(q)
                                setEditing(null)
                              }}
                            >
                              <Check size={14} strokeWidth={1.9} aria-hidden />
                            </button>
                          )
                          : (
                            <button
                              type="button"
                              className="cx-queue-act"
                              data-queue-action="edit"
                              aria-label={t('cx.queue.edit')}
                              title={t('cx.queue.edit')}
                              onMouseDown={(e) => e.preventDefault()}
                              onClick={() => {
                                if (editing !== null && editing !== q.id) {
                                  const prev = items.find((x) => x.id === editing)
                                  if (prev && isQueuedItemEditable(prev)) commitEdit(prev)
                                }
                                editHandledRef.current = false
                                setEditing(q.id)
                                setVal(editableTextOf(q))
                              }}
                            >
                              <Pencil size={14} strokeWidth={1.7} aria-hidden />
                            </button>
                          )
                      )}
                      <button
                        type="button"
                        className="cx-queue-act is-remove"
                        data-queue-action="remove"
                        aria-label={t('cx.queue.remove')}
                        title={t('cx.queue.remove')}
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => {
                          if (editing === q.id) { editHandledRef.current = true; setEditing(null) }
                          onRemove(q.id)
                        }}
                      >
                        <Trash2 size={14} strokeWidth={1.7} aria-hidden />
                      </button>
                    </div>
                  )}
                </li>
              )
            })}
          </ul>
        )}
      </section>
    </div>
  )
}

/** Replaces the composer for sessions that cannot take a normal message right now. */
export function ReadOnlyDock({ reason, actionLabel, onAction }: { reason: string; actionLabel?: string; onAction?: () => void }) {
  return (
    <div className="cx-readonly" role="status">
      <Lock size={14} aria-hidden />
      <span className="grow">{reason}</span>
      {actionLabel && onAction && <Button size="sm" onClick={onAction}>{actionLabel}</Button>}
    </div>
  )
}

/** The todo(s) this session works on, with live-derived state, detail inspection, and actions that close the loop. */
export function TodoStrip({ todos, sessionId, onOpenTodo, go }: { todos: TodoItem[]; sessionId?: string; onOpenTodo: () => void; go?: PageProps['go'] }) {
  const t = useT()
  const tl = useTodoLaunch()
  const { sessions } = useStore()
  const [open, setOpen] = useState(false)
  const [detailTodoId, setDetailTodoId] = useState<string | null>(null)
  if (!todos.length) return null
  const shown = open ? todos : todos.slice(0, 1)
  const detailTodo = detailTodoId ? todos.find((x) => x.id === detailTodoId) ?? null : null
  const session = sessionId ? sessions.find((s) => s.id === sessionId) : undefined
  return (
    <div className="cx-todos" aria-label={t('cx.todo.label')}>
      {shown.map((td) => {
        const base = tl.stateOf(td)
        const bound = session ?? (td.activeSessionId ? sessions.find((s) => s.id === td.activeSessionId) : undefined)
        const st = !bound
          ? base
          : bound.state === 'idle' && base === 'launching' && !bound.lastTurnReason
            ? base
            : deriveTodoState(bound.state, base)
        const canDone = st === 'launching' || st === 'running' || st === 'waiting_user' || st === 'review' || st === 'blocked' || st === 'ready'
        const canReview = st === 'launching' || st === 'running' || st === 'waiting_user' || st === 'ready'
        return <div key={td.id} className="cx-todo">
          <button
            type="button"
            className="cx-todo-text clamp-1"
            onClick={() => { if (go) setDetailTodoId(td.id); else onOpenTodo() }}
            title={td.text}
          >
            {td.text}
          </button>
          <TodoSessionChip todo={td} />
          {canDone && <button type="button" className="cx-queue-btn" onClick={() => tl.markDone(td.id)}><Check size={13} aria-hidden />{t('cx.todo.done')}</button>}
          {canReview && <button type="button" className="cx-queue-btn" onClick={() => tl.askReview(td.id)}>{t('cx.todo.review')}</button>}
          {sessionId && (
            <button
              type="button"
              className="cx-queue-btn"
              onClick={() => tl.unbind(td.id, sessionId)}
              title={t('todoLaunch.strip.unbind')}
              aria-label={t('todoLaunch.strip.unbind')}
            >
              <Unlink size={12} aria-hidden />
            </button>
          )}
        </div>
      })}
      {todos.length > 1 && <button type="button" className="cx-queue-btn" onClick={() => setOpen(!open)}>{open ? t('cx.fold.less') : t('cx.todo.more', { n: todos.length - 1 })}</button>}
      {detailTodo && go && (
        <TodoDetailSheet
          open={true}
          todo={detailTodo}
          onClose={() => setDetailTodoId(null)}
          onOpenDoc={(path) => { setDetailTodoId(null); go('docs', path) }}
        />
      )}
    </div>
  )
}
