/** Durable Chief wake queue (P0): events/schedulers enqueue here; the bridge claims, delivers and acks. */
import type { Db } from '../db/pool.ts'
import type { Log } from '../util/logger.ts'
import { QUEUE_LIMIT, type ChiefEvent } from '@anywhereai/protocol'
import type { ProactivityData, ProactivitySettings, QuietCategory } from './proactivity.ts'
import { localParts } from '../digest/daily.ts'
import { isRawExecutorAgentId, RAW_EXECUTOR_AGENT_IDS, sessionIsChiefSql, sessionMatchesBotSql } from '../bots/session-identity.ts'

export interface WakeRow {
  id: number
  kind: string
  text: string
  priority: number
  hidden: boolean
  payload: Record<string, unknown>
  targetAgentId: string | null
  attempts: number
  createdAt: number
}

/** P2-4 observability types (do not change the existing stats()/recent() shapes). */
export type WakeStatus = 'pending' | 'delivered' | 'acked' | 'failed' | 'dropped'
const WAKE_STATUSES: readonly WakeStatus[] = ['pending', 'delivered', 'acked', 'failed', 'dropped']
const isWakeStatus = (s: string): s is WakeStatus => (WAKE_STATUSES as readonly string[]).includes(s)
export interface WakeStatusCounts { pending: number; delivered: number; acked: number; failed: number; dropped: number; total: number }
export interface WakeDetailedRow {
  id: number
  kind: string
  text: string
  priority: number
  hidden: boolean
  status: WakeStatus
  attempts: number
  lastError: string | null
  claimedAt: number | null
  ackedAt: number | null
  availableAt: number
  expiresAt: number | null
  createdAt: number
}
export interface WakeStatsDetailed { total: number; byStatus: WakeStatusCounts; byKind: Record<string, WakeStatusCounts>; recent: WakeDetailedRow[] }
const emptyWakeCounts = (): WakeStatusCounts => ({ pending: 0, delivered: 0, acked: 0, failed: 0, dropped: 0, total: 0 })
const WAKE_TEXT_PREVIEW = 280

export interface EnqueueInput {
  kind: string
  text: string
  priority?: number
  dedupeKey?: string
  availableAt?: number
  hidden?: boolean
  payload?: Record<string, unknown>
  targetAgentId?: string | null
  expiresAt?: number
}

const WAKE_KINDS: Record<string, { priority: number; wake: boolean }> = {
  turn_done: { priority: 80, wake: true },
  user_turn_report: { priority: 76, wake: true },
  // Below quiet/busy threshold (80) so background source handoffs respect quiet hours and wait for an active Chief turn
  // (preventing duplicate wakes when the active turn's `candidates_pending` already resolves a newly-arrived candidate).
  task_candidate: { priority: 70, wake: true },
  task_review: { priority: 75, wake: true },
  task_failed: { priority: 75, wake: true },
  approval_waiting: { priority: 60, wake: true },
  agent_stuck: { priority: 40, wake: true },
  task_stall: { priority: 55, wake: true },
  morning_brief: { priority: 65, wake: true },
  evening_brief: { priority: 65, wake: true },
  weekly_review: { priority: 65, wake: true },
  monthly_review: { priority: 65, wake: true },
  report_handoff: { priority: 68, wake: true },
  quiet_digest: { priority: 68, wake: true },
  custom_rule: { priority: 60, wake: true },
  watcher_triggered: { priority: 82, wake: true },
  watcher_failed: { priority: 70, wake: true },
  task_done: { priority: 50, wake: false },
  acceptance_decided: { priority: 90, wake: true },
  project_escalation: { priority: 70, wake: true },
  bot_notice: { priority: 70, wake: true },
  reminder_due: { priority: 80, wake: true },
  todo_due: { priority: 75, wake: true },
  calendar_soon: { priority: 70, wake: true },
  daily_digest: { priority: 60, wake: true },
  migration_handoff: { priority: 78, wake: true },
  executor_handoff: { priority: 82, wake: true },
}

/** Which emitted Chief event becomes a durable wake. Unknown kinds stay board-only. */
export function wakeForEvent(ev: ChiefEvent): EnqueueInput | undefined {
  const spec = WAKE_KINDS[ev.kind]
  if (!spec?.wake) return undefined
  const details = (ev.details ?? {}) as Record<string, unknown>
  // A turn_done becomes a wake only for an explicitly routed dispatch receipt; ordinary session completions stay board/digest material.
  let targetAgentId: string | null | undefined
  if (ev.kind === 'turn_done') {
    if (details['receipt'] !== true) return undefined
    if (details['replyTo'] === 'chief') {
      targetAgentId = null
    } else if (details['replyTo'] === 'bot') {
      if (typeof details['targetAgentId'] !== 'string' || details['targetAgentId'].length === 0) return undefined
      targetAgentId = details['targetAgentId']
    } else {
      return undefined
    }
  } else if (typeof details['targetAgentId'] === 'string' && details['targetAgentId'].length > 0) {
    // Folded Managed Project events (e.g. `agent_stuck`) route directly to the owning Project Bot.
    targetAgentId = details['targetAgentId']
  }
  // Approval waiting is an inbox card first; only the 10-minute timeout sweep wakes the Chief.
  if (ev.kind === 'approval_waiting') return undefined
  // Only tasks issued by the built-in Super Agent trigger acceptance/failure wakes; user/bot tasks stay quiet.
  if (ev.kind === 'task_review' || ev.kind === 'task_failed') {
    if (details['origin'] !== 'chief') return undefined
  }
  let priority = spec.priority
  if (ev.kind === 'task_candidate') {
    const urgency = details['urgency']
    if (urgency === 'critical') priority = 90
    else if (urgency === 'urgent') priority = 82
    else priority = 70
  }
  const dedupeKey = typeof details['handoffDedupeKey'] === 'string' && details['handoffDedupeKey'].length > 0
    ? details['handoffDedupeKey']
    : typeof details['candidateId'] === 'string'
      ? `task_candidate:${details['candidateId']}`
      : typeof details['requestId'] === 'string'
        ? `${ev.kind}:request:${details['requestId']}`
        : `${ev.kind}:${ev.sessionId ?? 'unknown'}:${ev.id}`
  const reply = typeof ev.replySummary === 'string' ? `｜${ev.replySummary}` : ''
  const stoppedByHuman = details['stoppedBy'] === 'human' || (ev.kind === 'turn_done' && details['outcome'] === 'stopped')
  const declaredDeliverables = Array.isArray(details['declaredDeliverables'])
    ? (details['declaredDeliverables'] as unknown[]).filter((x): x is string => typeof x === 'string' && x.trim() !== '').slice(0, 10)
    : []
  const otherNonSourceCandidates = Array.isArray(details['otherNonSourceCandidates'])
    ? (details['otherNonSourceCandidates'] as unknown[]).filter((x): x is string => typeof x === 'string' && x.trim() !== '').slice(0, 10)
    : []
  const htmlDeliverables = Array.isArray(details['htmlDeliverables'])
    ? (details['htmlDeliverables'] as unknown[]).filter((x): x is string => typeof x === 'string' && x.trim() !== '').slice(0, 6)
    : []
  const deliverableFiles = Array.isArray(details['deliverableFiles'])
    ? (details['deliverableFiles'] as unknown[]).filter((x): x is string => typeof x === 'string' && x.trim() !== '').slice(0, 8)
    : []
  const candidateCols: string[] = []
  if (!stoppedByHuman) {
    if (declaredDeliverables.length > 0) {
      candidateCols.push(`- 下层显式声明的交付物：${declaredDeliverables.join('、')}`)
    }
    if (otherNonSourceCandidates.length > 0) {
      candidateCols.push(`- 本轮其他非源码改动候选（仅供参考，绝不自动挂载）：${otherNonSourceCandidates.join('、')}`)
    } else if (declaredDeliverables.length === 0 && deliverableFiles.length > 0) {
      candidateCols.push(`- 本轮其他非源码改动候选（仅供参考，绝不自动挂载）：${deliverableFiles.join('、')}`)
    }
  }
  const deliverableNote = candidateCols.length > 0
    ? `\n\n[产物候选透传（由你筛选后通过 review_request 显式提交，系统不会自动塞入）]\n${candidateCols.join('\n')}${htmlDeliverables.length > 0 ? `\n[可交互 HTML 交付物] 候选含 ${htmlDeliverables.join('、')}：若需用户验收，请在 review_request(files=[...]) 中显式附带，严禁用静态截图（images）代替可交互 HTML（系统不会自动塞入）。` : ''}`
    : ''
  let reviewHint = ''
  if (stoppedByHuman) {
    reviewHint = '\n\n[人工手动终止 · 严禁自动重派] 用户已手动中止本次执行派单，关联工单已进入 paused_by_human 硬锁状态。严禁自行重派（原会话或新开会话均会被服务端 E_HUMAN_STOPPED 拦截），请默认输出 `[NO_REPLY]` 静默等待用户指示；若用户稍后发来新指令再按新指令推进。'
  } else if (ev.kind === 'task_review') {
    const existingCardId = typeof details['pendingCardId'] === 'string' && details['pendingCardId'].trim() !== ''
      ? details['pendingCardId'].trim()
      : undefined
    const boundTodoId = typeof details['todoId'] === 'string' && details['todoId'].trim() !== ''
      ? details['todoId'].trim()
      : undefined
    reviewHint = existingCardId
      ? ` 请核对结果后直接调用 review_request(card="${existingCardId}", reply="...", result="...") 在原验收卡上原地更新（若有可交互 .html 原型/报告须附在 files，勿仅发截图替代），严禁另开第二张验收卡；不要让用户直接看到内部摘要。`
      : ` 请核对结果：确认交付物或结论达到验收条件后，再用 review_request(${boundTodoId ? `todo="${boundTodoId}", ` : ''}...) 给用户收件箱发验收卡（若有可交互 .html 原型/报告须原样附在 files，勿用截图代替；若已有未结卡请传原 card="acc_xxx" 原地更新，严禁另开新卡）；不要让用户直接看到内部摘要。`
  } else if (
    ev.kind === 'turn_done'
    && details['outcome'] === 'done'
    && details['dispatchTool'] !== 'project_dispatch'
    && details['isProposal'] !== true
  ) {
    const boundTodoId = typeof details['todoId'] === 'string' && details['todoId'].trim() !== ''
      ? details['todoId'].trim()
      : undefined
    const pendingCardId = typeof details['pendingCardId'] === 'string' && details['pendingCardId'].trim() !== ''
      ? details['pendingCardId'].trim()
      : undefined
    const pendingCardTitle = typeof details['pendingCardTitle'] === 'string' && details['pendingCardTitle'].trim() !== ''
      ? details['pendingCardTitle'].trim()
      : undefined
    const pendingCardKind = typeof details['pendingCardKind'] === 'string' ? details['pendingCardKind'] : 'acceptance'
    const ticketOwnerAgentId = typeof details['ticketOwnerAgentId'] === 'string' && details['ticketOwnerAgentId'].trim() !== ''
      ? details['ticketOwnerAgentId'].trim()
      : undefined
    const foreignBotOwnedForChief = details['replyTo'] === 'chief' && ticketOwnerAgentId !== undefined && ticketOwnerAgentId !== 'chief'
    if (foreignBotOwnedForChief) {
      const cardTag = pendingCardId ? `（已有未结卡 card="${pendingCardId}"${pendingCardTitle ? `：${pendingCardTitle}` : ''}）` : ''
      const todoTag = boundTodoId ? `（关联待办 ${boundTodoId}）` : ''
      reviewHint = `\n\n[收口提醒 · 单 owner 约束] 本次执行回执由项目管家（${ticketOwnerAgentId}）以 reply_to="chief" 直接送达给你，但工单与验收卡归属权仍属于该项目管家${cardTag}${todoTag}。请勿直接替其另开重复验收卡；可直接基于本次结果向用户汇报或继续协调，如需签发或更新项目验收卡，请通过 project_dispatch 交由该项目管家收口。`
    } else if (pendingCardId) {
      const titleTag = pendingCardTitle ? `（${pendingCardTitle}）` : ''
      const todoTag = boundTodoId ? `，关联待办 ${boundTodoId}` : ''
      reviewHint = pendingCardKind === 'blocker'
        ? `\n\n[收口提醒] 本次派单关联未结阻塞卡 card="${pendingCardId}"${titleTag}。核对执行结果无误后，请直接调用 inbox_request(card="${pendingCardId}", reply="...", ...) 在原卡上回复更新，严禁另开新卡；若仍需继续执行则直接推进，严禁向原卡发纯进度占位回复。`
        : `\n\n[收口提醒] 本次派单关联已有未结验收卡 card="${pendingCardId}"${titleTag}${todoTag}。核对执行结果无误后，若已达到交付/返工要求，请**直接调用 review_request(card="${pendingCardId}", reply="...", result="...", ...) 在原卡上回复并更新交付物（可交互 .html 原型/报告须原样附在 files，勿用截图替代），严禁另开第二张验收卡**，也严禁仅在聊天里口头交付或直接勾选待办；若仍需继续派单执行，则直接继续推进，严禁向原卡发「处理中/已派单」类进度占位回复。`
    } else if (boundTodoId) {
      reviewHint = `\n\n[收口提醒] 本次派单关联待办 ${boundTodoId}。核对执行结果无误后，若已产出交付物或达到验收条件，请立即调用 review_request(todo="${boundTodoId}", ...) 向收件箱发验收卡（附报告/文档/非源码文件；若产出可交互 .html 原型/演示/报告必须直接附在 files，勿仅发截图替代；若看板上该待办已有未结验收卡则传原 card="acc_xxx" 原地更新，严禁另开新卡），严禁仅在聊天里口头交付或直接勾选待办；若仅是中间排查步骤尚未完工，请继续推进、不要提前发验收卡。`
    } else {
      reviewHint = '\n\n[收口提醒] 请核对本次执行结果：若已产出报告、文档、可交互 HTML 原型、代码改动或明确结论达到交付条件，必须调用 review_request 向收件箱发验收卡（可交互 .html 须直接附在 files，勿用截图替代；先核对看板上是否已有未结原卡，若有必须传 card="acc_xxx" 原地更新、严禁另开新卡；新卡请附交付物并绑定对应待办 todo="td_xxx"，有 todo_add 权限且漏建待办时可先补登记再绑定），严禁仅在聊天里口头交付；若仅为中间排查、未完工步骤或纯只读查询，请不要提前发验收卡，按需继续推进或简短汇报。'
    }
  }
  return {
    kind: ev.kind, priority, dedupeKey,
    text: `${ev.summary}${reply}${deliverableNote}${reviewHint}`.slice(0, 24_000),
    payload: { eventId: ev.id, sessionId: ev.sessionId ?? null, deviceId: ev.deviceId ?? null, taskId: ev.taskId ?? null, ...details },
    ...(targetAgentId !== undefined ? { targetAgentId } : {}),
  }
}

export type WakeSkipReason = 'proactivity_disabled' | 'kind_disabled' | 'daily_cap' | 'cooldown' | 'duplicate' | 'invalid_executor_target'
export interface EnqueueResult {
  id?: number | undefined
  skippedReason?: WakeSkipReason | undefined
  quietDeferred?: boolean | undefined
  quietReleaseAt?: number | undefined
  quietCategory?: QuietCategory | undefined
}

export interface QuietFlushResult {
  digested: number
  dropped: number
  passedThrough: number
  digestWakeId?: number | undefined
}

export const QUIET_KIND_LABELS: Record<string, string> = {
  report_handoff: '定期报告转告',
  daily_digest: '每日日报',
  morning_brief: '早间简报',
  evening_brief: '晚间收尾',
  weekly_review: '周复盘',
  monthly_review: '月复盘',
  todo_due: '待办提醒',
  task_candidate: '任务候选',
  task_review: '任务待验收',
  task_failed: '任务失败',
  approval_waiting: '待你确认',
  agent_stuck: 'Agent 卡住',
  migration_handoff: '本机版迁移交接',
  executor_handoff: '执行器切换交接',
  task_stall: '任务无进展',
  project_escalation: '项目管家上抛',
  reminder_due: '定时提醒',
  calendar_soon: '日程提醒',
  custom_rule: '定时任务',
  watcher_triggered: '条件监控',
  watcher_failed: '监控异常',
  turn_done: '任务回执',
  user_turn_report: '用户会话汇报',
  acceptance_decided: '验收结果',
  bot_notice: '管家通知',
  quiet_digest: '静默期汇总',
}

export function wakeOriginSource(wake: Pick<WakeRow, 'kind' | 'payload'>): string {
  const p = wake.payload ?? {}
  if (wake.kind === 'report_handoff') {
    const rk = typeof p['reportKind'] === 'string' && p['reportKind'].trim() !== '' ? p['reportKind'].trim() : ''
    return rk ? `report_handoff:${rk}` : 'report_handoff'
  }
  if (wake.kind === 'daily_digest') return 'daily_digest'
  return `wake:${wake.kind}`
}

function cleanWakeFallbackLine(text: string): string {
  const stripped = text
    .replace(/^\[Anywhere daily digest\]\s*/i, '')
    .replace(/（内部编号[^）]*）/g, '')
    .replace(/（reminder\s+[^）]*）/g, '')
    .replace(/\[收口提醒\][\s\S]*$/g, '')
    .replace(/请用原生[\s\S]*$/g, '')
    .replace(/请核对结果后[\s\S]*$/g, '')
    .replace(/请用自然[\s\S]*$/g, '')
    .split('\n')
    .map((line) => line.replace(/^#+\s*/, '').trim())
    .find((line) => line.length > 0)
  return (stripped ?? '').replace(/\s+/g, ' ').trim().slice(0, 160)
}

/** Concise, human-readable queue preview for an automatic wake (never leaks raw internal prompt templates). */
export function formatWakeQueuePreview(wake: Pick<WakeRow, 'kind' | 'text' | 'payload'>): string {
  const p = wake.payload ?? {}
  const str = (k: string): string | undefined => (typeof p[k] === 'string' && (p[k] as string).trim() !== '' ? (p[k] as string).trim() : undefined)
  const num = (k: string): number | undefined => (typeof p[k] === 'number' ? (p[k] as number) : undefined)
  const label = QUIET_KIND_LABELS[wake.kind] ?? wake.kind
  switch (wake.kind) {
    case 'report_handoff': {
      const rLabel = str('reportLabel') ?? '定期报告'
      const period = str('periodKey')
      const headline = str('headline')
      const head = period ? `${rLabel} · ${period}` : rLabel
      return (headline ? `${head}：${headline}` : head).slice(0, 180)
    }
    case 'daily_digest': {
      const date = str('date')
      return date ? `每日日报 · ${date}` : '每日日报'
    }
    case 'morning_brief': {
      const date = str('date')
      return date ? `早间简报 · ${date}` : '早间简报'
    }
    case 'evening_brief': {
      const date = str('date')
      return date ? `晚间收尾 · ${date}` : '晚间收尾'
    }
    case 'weekly_review': {
      const period = str('periodKey') ?? str('date')
      return period ? `周复盘 · ${period}` : '周复盘'
    }
    case 'monthly_review': {
      const period = str('periodKey') ?? str('date')
      return period ? `月复盘 · ${period}` : '月复盘'
    }
    case 'quiet_digest': {
      const count = num('mergedCount') ?? (Array.isArray(p['items']) ? p['items'].length : 0)
      return count > 0 ? `静默期汇总（${count} 条）` : '静默期汇总'
    }
    case 'reminder_due': {
      const joined = [str('title'), str('body')].filter(Boolean).join(' · ')
      return (joined || cleanWakeFallbackLine(wake.text) || label).slice(0, 180)
    }
    case 'custom_rule': {
      const name = str('ruleName')
      const cleaned = cleanWakeFallbackLine(wake.text)
      return ([name, cleaned && cleaned !== name ? cleaned : ''].filter(Boolean).join(' · ') || label).slice(0, 180)
    }
    case 'watcher_triggered': {
      const title = str('title') ?? str('watcherName')
      const summary = str('summary')
      return ([title, summary && summary !== title ? summary : ''].filter(Boolean).join('：') || cleanWakeFallbackLine(wake.text) || label).slice(0, 180)
    }
    case 'watcher_failed': {
      const name = str('watcherName')
      const err = str('errorMessage')
      return ([name ? `监控异常「${name}」` : '监控异常', err].filter(Boolean).join('：') || label).slice(0, 180)
    }
    case 'calendar_soon': {
      const evTitle = str('title') ?? '日程提醒'
      const start = str('start')?.slice(11, 16)
      return (start ? `${evTitle}（${start}）` : evTitle).slice(0, 180)
    }
    case 'todo_due': {
      const overdue = num('overdueCount') ?? 0
      const todayN = num('dueTodayCount') ?? 0
      const upcoming = num('upcomingCount') ?? 0
      const parts = [overdue > 0 ? `${overdue} 项逾期` : '', todayN > 0 ? `${todayN} 项今天到期` : '', upcoming > 0 ? `${upcoming} 项即将到期` : ''].filter(Boolean)
      return (parts.length > 0 ? `待办提醒：${parts.join('、')}` : (cleanWakeFallbackLine(wake.text) || label)).slice(0, 180)
    }
    case 'project_escalation': {
      const proj = str('projectName')
      const subj = str('subject')
      return ([proj ? `[${proj}]` : '', subj ?? cleanWakeFallbackLine(wake.text)].filter(Boolean).join(' ') || label).slice(0, 180)
    }
    case 'approval_waiting': {
      const title = str('title')
      return (title ? `会话「${title}」等待确认` : '会话等待确认').slice(0, 180)
    }
    case 'task_stall': {
      const title = str('title')
      return (title ? `任务「${title}」长时间无进展` : (cleanWakeFallbackLine(wake.text) || label)).slice(0, 180)
    }
    case 'executor_handoff': {
      const docPath = str('handoffDocPath')
      const fromLabel = str('fromLabel')
      const toLabel = str('toLabel')
      if (fromLabel && toLabel) {
        return `执行器切换交接：${fromLabel} → ${toLabel}${docPath ? `（${docPath}）` : ''}`.slice(0, 180)
      }
      return (docPath ? `执行器切换交接（${docPath}）` : '执行器切换交接').slice(0, 180)
    }
    case 'turn_done': {
      const outcome = str('outcome')
      const outcomeTag = outcome === 'done' ? '完成'
        : outcome === 'failed' ? '失败'
          : outcome === 'interrupted' ? '中断'
            : outcome === 'stopped' ? '已停止'
              : undefined
      const head = outcomeTag ? `任务回执（${outcomeTag}）` : '任务回执'
      const sepIdx = wake.text.indexOf('｜')
      const detail = sepIdx >= 0
        ? cleanWakeFallbackLine(wake.text.slice(sepIdx + 1))
        : cleanWakeFallbackLine(wake.text.replace(/^Delivery\s+\S+\s+completed\s*\([^)]*\)\s*/i, ''))
      return (detail ? `${head}：${detail}` : head).slice(0, 180)
    }
    case 'user_turn_report': {
      const proj = str('projectName')
      const title = str('sessionTitle') ?? str('title')
      return ([proj ? `[${proj}]` : '', title ?? cleanWakeFallbackLine(wake.text)].filter(Boolean).join(' ') || label).slice(0, 180)
    }
    default: {
      const title = str('title') ?? str('subject')
      return (title || cleanWakeFallbackLine(wake.text) || label).slice(0, 180)
    }
  }
}

export interface WakeClaimOptions {
  targetAgentId?: string | null | undefined
  includeAnyTarget?: boolean | undefined
  /** When routing into a live DeviceNode SessionQueue, allow claiming while the target session is busy (up to QUEUE_LIMIT). */
  allowSessionBusy?: boolean | undefined
  /** Candidate ordering: `'priority'` (default legacy poll) or `'fifo'` (strict chronological arrival order). */
  orderBy?: 'priority' | 'fifo' | undefined
  /** Optional whitelist of wake kinds to claim (used by WakeDispatcher coalescing). */
  onlyKinds?: readonly string[] | undefined
  /** Exclude targets already owned by the Hub's direct WakeDispatcher so legacy `/wakes/next` polls never steal or race them. */
  excludeTargets?: {
    excludeGlobal?: boolean | undefined
    excludeAgentIds?: readonly string[] | undefined
  } | undefined
}

function quietItemLabel(kind: string, payload: Record<string, unknown>): string {
  if (kind === 'report_handoff') {
    const rLabel = typeof payload['reportLabel'] === 'string' && payload['reportLabel'].trim() !== '' ? payload['reportLabel'].trim() : '定期报告'
    const period = typeof payload['periodKey'] === 'string' && payload['periodKey'].trim() !== '' ? payload['periodKey'].trim() : ''
    return period ? `${rLabel} · ${period}` : rLabel
  }
  return QUIET_KIND_LABELS[kind] ?? kind
}

function quietItemSummary(kind: string, text: string, payload: Record<string, unknown>): string {
  if (kind === 'report_handoff' && typeof payload['headline'] === 'string' && payload['headline'].trim() !== '') {
    return payload['headline'].trim().slice(0, 140)
  }
  if (typeof payload['title'] === 'string' && payload['title'].trim() !== '') {
    return payload['title'].trim().slice(0, 140)
  }
  if (typeof payload['subject'] === 'string' && payload['subject'].trim() !== '') {
    return payload['subject'].trim().slice(0, 140)
  }
  return text.replace(/\s+/g, ' ').trim().slice(0, 140)
}

function extractWorkerChips(text: string): string[] {
  return [...text.matchAll(/\[\[worker:[^\]]+\]\]/g)].map((m) => m[0])
}

function buildQuietDigestWakeText(
  rows: Array<{ id: number; kind: string; text: string; payload: Record<string, unknown>; createdAt: number }>,
  settings: ProactivityData,
): string {
  const tz = settings.quietHours.timezone || settings.timezone || 'Asia/Shanghai'
  const header = [
    `[静默期汇总补发（共 ${String(rows.length)} 条）]`,
    `静默时段（${settings.quietHours.start}–${settings.quietHours.end}，${tz}）期间收到以下 ${String(rows.length)} 条排队消息，现静默已结束。请按主线清晰、简洁地向用户汇总转告每条核心内容（保留项目链接 [[路径|标题]] 与报告浮窗入口 [[worker:...]]，不要输出内部编号或系统提示词）：`,
  ].join('\n')
  const budgetPerItem = Math.max(400, Math.floor((22_500 - header.length) / Math.max(1, rows.length)))
  const sections = rows.map((r, idx) => {
    const queuedAt = typeof r.payload['quietQueuedAt'] === 'number' ? Number(r.payload['quietQueuedAt']) : r.createdAt
    const lp = localParts(queuedAt, tz)
    const label = quietItemLabel(r.kind, r.payload)
    let body = r.text.trim()
    if (body.length > budgetPerItem) {
      const chips = extractWorkerChips(body)
      const head = body.slice(0, Math.max(120, budgetPerItem - 140)).trimEnd() + '…'
      const missingChips = chips.filter((c) => !head.includes(c))
      body = missingChips.length > 0 ? `${head}\n${missingChips.join(' ')}` : head
    }
    return `### ${String(idx + 1)}. 【${label} · ${lp.time}】\n${body}`
  })
  return `${header}\n\n${sections.join('\n\n')}`.slice(0, 24_000)
}

export class ChiefWakes {
  private readonly db: Db
  private readonly log: Log
  private readonly now: () => number
  private readonly settings: ProactivitySettings | undefined
  private onEnqueuedCb: (() => void) | undefined
  constructor(db: Db, log: Log, now: () => number = Date.now, settings?: ProactivitySettings) { this.db = db; this.log = log; this.now = now; this.settings = settings }

  setOnEnqueued(cb: (() => void) | undefined): void {
    this.onEnqueuedCb = cb
  }

  /** Current clock timestamp used by this wake queue (honors injected test clocks). */
  nowMs(): number {
    return this.now()
  }

  /** Trigger the wake dispatcher immediately (e.g., after flushing debounced wakes). */
  kick(): void {
    this.notifyEnqueued()
  }

  private notifyEnqueued(): void {
    try { this.onEnqueuedCb?.() } catch { /* ignore listener errors */ }
  }

  async enqueue(input: EnqueueInput): Promise<number | undefined> {
    return (await this.enqueueWithResult(input)).id
  }

  private async checkRawExecutorTarget(
    rawTarget: string,
    payload: Record<string, unknown>,
  ): Promise<{ kind: 'valid' } | { kind: 'repaired'; target: string | null } | { kind: 'invalid' }> {
    const existingBot = (await this.db.query<{ id: string }>(
      `SELECT id FROM bots WHERE id = $1 AND status <> 'deleted' LIMIT 1`,
      [rawTarget],
    ).catch(() => ({ rows: [] as Array<{ id: string }> }))).rows[0]
    if (existingBot) return { kind: 'valid' }

    const sessionHint = (typeof payload['recipientSessionId'] === 'string' && payload['recipientSessionId'].trim() !== '')
      ? payload['recipientSessionId'].trim()
      : (typeof payload['ownerSessionId'] === 'string' && payload['ownerSessionId'].trim() !== '')
        ? payload['ownerSessionId'].trim()
        : undefined
    if (sessionHint) {
      const sRow = (await this.db.query<{ bot_id: string | null; state: string }>(
        `SELECT bot_id, state FROM sessions WHERE id = $1 LIMIT 1`,
        [sessionHint],
      ).catch(() => ({ rows: [] as Array<{ bot_id: string | null; state: string }> }))).rows[0]
      if (sRow && sRow.state !== 'archived' && sRow.bot_id && sRow.bot_id.trim() !== '') {
        const resolved = sRow.bot_id.trim()
        return { kind: 'repaired', target: resolved === 'chief' ? null : resolved }
      }
    }

    const projectHint = typeof payload['projectId'] === 'string' && payload['projectId'].trim() !== ''
      ? payload['projectId'].trim()
      : undefined
    if (projectHint) {
      const pRow = (await this.db.query<{ bot_agent_id: string | null; status: string }>(
        `SELECT bot_agent_id, status FROM projects WHERE id = $1 LIMIT 1`,
        [projectHint],
      ).catch(() => ({ rows: [] as Array<{ bot_agent_id: string | null; status: string }> }))).rows[0]
      if (pRow && pRow.status !== 'archived' && pRow.bot_agent_id && pRow.bot_agent_id.trim() !== '') {
        return { kind: 'repaired', target: pRow.bot_agent_id.trim() }
      }
    }

    return { kind: 'invalid' }
  }

  /**
   * Startup self-healing for legacy/misrouted pending wakes whose `target_agent_id` was recorded as a bare
   * runtime executor ID (`antigravity` / `claude` / `codex` / `codex-acp`) instead of the logical Bot ID.
   *
   * - Wakes created within `maxAgeMs` (default 2 h) are repaired to their authoritative logical Bot ID and kicked.
   * - Older stranded wakes (or wakes whose target Bot cannot be uniquely resolved) are marked `dropped` so they
   *   do not replay stale receipts that the user has already handled manually.
   */
  async repairMisroutedExecutorWakes(opts: { maxAgeMs?: number } = {}): Promise<{ repaired: number; dropped: number }> {
    const now = this.now()
    const maxAgeMs = Math.max(0, opts.maxAgeMs ?? 2 * 3_600_000)
    const rows = (await this.db.query<{
      id: number
      kind: string
      target_agent_id: string
      payload: Record<string, unknown> | null
      created_at: number | string
    }>(
      `SELECT id, kind, target_agent_id, payload, created_at
         FROM chief_wakes
        WHERE status = 'pending'
          AND target_agent_id = ANY($1::text[])
          AND (expires_at IS NULL OR expires_at > $2::bigint)
        ORDER BY id ASC
        LIMIT 200`,
      [[...RAW_EXECUTOR_AGENT_IDS], now],
    )).rows
    if (rows.length === 0) return { repaired: 0, dropped: 0 }

    let repaired = 0
    let dropped = 0
    for (const row of rows) {
      const id = Number(row.id)
      const createdAt = Number(row.created_at)
      const payload = (row.payload ?? {}) as Record<string, unknown>
      const existingBot = (await this.db.query<{ id: string }>(
        `SELECT id FROM bots WHERE id = $1 AND status <> 'deleted' LIMIT 1`,
        [row.target_agent_id],
      ).catch(() => ({ rows: [] as Array<{ id: string }> }))).rows[0]
      if (existingBot) continue

      if (now - createdAt > maxAgeMs) {
        const res = await this.db.query(
          `UPDATE chief_wakes
              SET status = 'dropped',
                  last_error = 'expired_misrouted_executor_target',
                  lease_until = NULL
            WHERE id = $1::bigint AND status = 'pending'`,
          [id],
        )
        if ((res.rowCount ?? 0) > 0) dropped++
        continue
      }

      const checked = await this.checkRawExecutorTarget(row.target_agent_id, payload)
      if (checked.kind === 'repaired') {
        const res = await this.db.query(
          `UPDATE chief_wakes
              SET target_agent_id = $2,
                  available_at = LEAST(available_at, $3::bigint),
                  payload = COALESCE(payload, '{}'::jsonb) || jsonb_build_object('repairedFromExecutorTarget', $4::text)
            WHERE id = $1::bigint AND status = 'pending'`,
          [id, checked.target, now, row.target_agent_id],
        )
        if ((res.rowCount ?? 0) > 0) repaired++
      } else if (checked.kind === 'invalid') {
        const res = await this.db.query(
          `UPDATE chief_wakes
              SET status = 'dropped',
                  last_error = 'unresolvable_misrouted_executor_target',
                  lease_until = NULL
            WHERE id = $1::bigint AND status = 'pending'`,
          [id],
        )
        if ((res.rowCount ?? 0) > 0) dropped++
      }
    }

    if (repaired > 0 || dropped > 0) {
      this.log.warn({ repaired, dropped, maxAgeMs }, 'repaired/cleaned misrouted executor-target wakes on startup')
    }
    if (repaired > 0) this.notifyEnqueued()
    return { repaired, dropped }
  }

  async enqueueWithResult(input: EnqueueInput): Promise<EnqueueResult> {
    const now = this.now()
    let availableAt = input.availableAt ?? now
    let expiresAt = input.expiresAt ?? now + 86_400_000
    const priority = input.priority ?? 50
    let payload: Record<string, unknown> = { ...(input.payload ?? {}) }
    let effectiveTargetAgentId: string | null = input.targetAgentId ?? null
    if (typeof effectiveTargetAgentId === 'string' && isRawExecutorAgentId(effectiveTargetAgentId)) {
      const checked = await this.checkRawExecutorTarget(effectiveTargetAgentId, payload)
      if (checked.kind === 'invalid') {
        this.log.warn(
          { kind: input.kind, rawTarget: effectiveTargetAgentId },
          'wake rejected: targetAgentId is a bare executor ID with no resolvable logical bot',
        )
        return { skippedReason: 'invalid_executor_target' }
      }
      if (checked.kind === 'repaired') {
        this.log.warn(
          { kind: input.kind, rawTarget: effectiveTargetAgentId, repairedTarget: checked.target },
          'wake targetAgentId repaired from bare executor ID to logical bot ID',
        )
        payload = { ...payload, repairedFromExecutorTarget: effectiveTargetAgentId }
        effectiveTargetAgentId = checked.target
      }
    }
    const isTargeted = typeof effectiveTargetAgentId === 'string' && effectiveTargetAgentId.length > 0
    const isReportHandoff = input.kind === 'report_handoff'
    const isQuietDigest = input.kind === 'quiet_digest'
    const forceRetry = input.payload?.['forceRetry'] === true
    const isUserInboxAction = input.kind === 'acceptance_decided'
    const isExecutorHandoff = input.kind === 'executor_handoff'
    const isCoordination = isTargeted || input.kind === 'project_escalation' || input.kind === 'turn_done' || input.kind === 'user_turn_report' || isUserInboxAction || isExecutorHandoff
    let quietDeferred = false
    let quietReleaseAt: number | undefined
    let quietCategory: QuietCategory | undefined
    if (this.settings && !forceRetry && !isUserInboxAction && !isExecutorHandoff) {
      const s = await this.settings.get()
      if (!s.enabled && !isTargeted) {
        this.log.info({ kind: input.kind }, 'wake skipped: proactivity disabled')
        return { skippedReason: 'proactivity_disabled' }
      }
      if (!isTargeted && this.settings.kindRule(s, input.kind).enabled === false) {
        this.log.info({ kind: input.kind }, 'wake skipped: kind disabled')
        return { skippedReason: 'kind_disabled' }
      }
      const bypassCap = isCoordination || isReportHandoff || isQuietDigest || priority >= 80
      if (!bypassCap && await this.settings.wakesToday(s) >= s.maxWakesPerDay) {
        this.log.warn({ kind: input.kind, maxWakesPerDay: s.maxWakesPerDay }, 'wake skipped: daily cap')
        return { skippedReason: 'daily_cap' }
      }
      const cooldown = this.settings.kindRule(s, input.kind).cooldownSec ?? 0
      if (cooldown > 0 && priority < 80) {
        const since = now - cooldown * 1_000
        const entity = (['projectId', 'sessionId', 'taskId', 'reminderId', 'ruleId'] as const)
          .map((k) => (typeof payload[k] === 'string' ? [k, payload[k] as string] as const : undefined))
          .find((pair) => pair !== undefined)
        const targetVal = effectiveTargetAgentId
        const r = await this.db.query<{ n: string }>(
          entity
            ? `SELECT count(*)::text AS n FROM chief_wakes WHERE kind=$1 AND status <> 'dropped' AND created_at >= $2 AND payload->>'${entity[0]}'=$3 AND target_agent_id IS NOT DISTINCT FROM $4`
            : `SELECT count(*)::text AS n FROM chief_wakes WHERE kind=$1 AND status <> 'dropped' AND created_at >= $2 AND target_agent_id IS NOT DISTINCT FROM $3`,
          entity ? [input.kind, since, entity[1], targetVal] : [input.kind, since, targetVal],
        )
        if (Number(r.rows[0]?.n ?? 0) > 0) {
          this.log.info({ kind: input.kind, entity: entity?.[0] }, 'wake skipped: cooldown')
          return { skippedReason: 'cooldown' }
        }
      }
      const bypassQuiet = (input.kind === 'custom_rule' && payload['quiet'] === true)
        || (input.kind === 'turn_done' && isTargeted)
        || input.kind === 'user_turn_report'
        || isQuietDigest
        || payload['bypassQuiet'] === true
      const urgency = typeof payload['urgency'] === 'string' ? payload['urgency'] : undefined
      const decision = this.settings.evaluateQuiet(s, availableAt, { kind: input.kind, priority, urgency, bypassQuiet })
      if (decision.silenced) {
        availableAt = decision.releaseAt
        expiresAt = Math.max(expiresAt, decision.releaseAt + 6 * 3_600_000)
        quietDeferred = true
        quietReleaseAt = decision.releaseAt
        quietCategory = decision.category
        payload = {
          ...payload,
          quietDeferred: true,
          quietCategory: decision.category,
          quietQueuedAt: now,
          quietReleaseAt: decision.releaseAt,
        }
        this.log.info({ kind: input.kind, category: decision.category, releaseAt: decision.releaseAt, onEnd: decision.onEnd }, 'wake queued for quiet hours')
      }
    }
    const r = await this.db.query<{ id: number }>(
      `INSERT INTO chief_wakes(kind,dedupe_key,text,priority,available_at,hidden,payload,target_agent_id,created_at,expires_at)
       VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10)
       ON CONFLICT (dedupe_key) DO NOTHING RETURNING id`,
      [input.kind, input.dedupeKey ?? null, input.text.slice(0, 24_000), priority, availableAt, input.hidden === true, JSON.stringify(payload), effectiveTargetAgentId, now, expiresAt])
    const id = r.rows[0]?.id
    if (id === undefined) return { skippedReason: 'duplicate' }
    if (!quietDeferred && availableAt <= now) this.notifyEnqueued()
    return {
      id,
      ...(quietDeferred ? { quietDeferred: true, quietReleaseAt, quietCategory } : {}),
    }
  }

  /**
   * Re-evaluate pending quiet-queued wakes after quiet-hours settings change (e.g. toggled off,
   * category exempted, or quiet window shifted earlier/later).
   */
  async reconcileQuietQueue(settings?: ProactivityData): Promise<number> {
    if (!this.settings) return 0
    const s = settings ?? await this.settings.get()
    const now = this.now()
    const rows = (await this.db.query<{ id: number; kind: string; priority: number; payload: Record<string, unknown> | null }>(
      `SELECT id, kind, priority, payload
         FROM chief_wakes
        WHERE status = 'pending'
          AND target_agent_id IS NULL
          AND COALESCE(payload->>'quietDeferred', 'false') = 'true'
          AND COALESCE(payload->>'forceRetry', 'false') <> 'true'`,
    )).rows
    let updated = 0
    const windowDisabled = !s.quietHours.enabled || s.quietHours.start === s.quietHours.end
    for (const row of rows) {
      const payload = (row.payload ?? {}) as Record<string, unknown>
      const urgency = typeof payload['urgency'] === 'string' ? payload['urgency'] : undefined
      const bypassQuiet = (row.kind === 'custom_rule' && payload['quiet'] === true) || payload['bypassQuiet'] === true
      const decision = this.settings.evaluateQuiet(s, now, { kind: row.kind, priority: Number(row.priority), urgency, bypassQuiet })
      if (!decision.silenced) {
        const categoryExempt = windowDisabled || !s.quietHours.categories[decision.category]
        if (categoryExempt) {
          // Quiet hours disabled or this category exempted: release immediately without dropping.
          await this.db.query(
            `UPDATE chief_wakes
                SET available_at = $1::bigint,
                    expires_at = GREATEST(COALESCE(expires_at, 0::bigint), $1::bigint + 6 * 3600000),
                    payload = COALESCE(payload, '{}'::jsonb) || jsonb_build_object('quietDeferred', false, 'quietReleaseAt', $1::bigint, 'quietReleasedByConfig', true)
              WHERE id = $2::bigint AND status = 'pending'`,
            [now, Number(row.id)],
          )
        } else {
          // Window shifted so `now` is past the quiet window: mark due now so flushQuietQueue applies onEnd (digest/drop).
          await this.db.query(
            `UPDATE chief_wakes
                SET available_at = $1::bigint,
                    payload = COALESCE(payload, '{}'::jsonb) || jsonb_build_object('quietReleaseAt', $1::bigint)
              WHERE id = $2::bigint AND status = 'pending'`,
            [now, Number(row.id)],
          )
        }
        updated++
      } else {
        await this.db.query(
          `UPDATE chief_wakes
              SET available_at = $1::bigint,
                  expires_at = GREATEST(COALESCE(expires_at, 0::bigint), $2::bigint),
                  payload = COALESCE(payload, '{}'::jsonb) || jsonb_build_object('quietReleaseAt', $1::bigint, 'quietCategory', $3::text)
            WHERE id = $4::bigint AND status = 'pending'`,
          [decision.releaseAt, decision.releaseAt + 6 * 3_600_000, decision.category, Number(row.id)],
        )
        updated++
      }
    }
    if (updated > 0) this.notifyEnqueued()
    return updated
  }

  /**
   * Flush due quiet-queued Chief wakes once quiet hours ends:
   * - `onEnd === 'drop'`: mark due quiet-queued wakes as `dropped` (`quiet_hours_dropped`).
   * - `onEnd === 'digest'` (default): single queued wake passes through intact; 2+ queued wakes coalesce
   *   into one `quiet_digest` summary wake (acking the digest also acks every merged source wake).
   */
  async flushQuietQueue(now = this.now()): Promise<QuietFlushResult> {
    if (!this.settings) return { digested: 0, dropped: 0, passedThrough: 0 }
    const settings = await this.settings.get()
    return this.db.tx(async (c) => {
      const due = (await c.query<Record<string, unknown>>(
        `SELECT id, kind, text, priority, hidden, payload, created_at, available_at, expires_at
           FROM chief_wakes
          WHERE status = 'pending'
            AND target_agent_id IS NULL
            AND COALESCE(payload->>'quietDeferred', 'false') = 'true'
            AND COALESCE(payload->>'forceRetry', 'false') <> 'true'
            AND available_at <= $1
            AND (expires_at IS NULL OR expires_at > $1)
          ORDER BY id ASC
          LIMIT 50
          FOR UPDATE SKIP LOCKED`,
        [now],
      )).rows
      if (due.length === 0) return { digested: 0, dropped: 0, passedThrough: 0 }

      const ready: Array<{ id: number; kind: string; text: string; priority: number; payload: Record<string, unknown>; createdAt: number }> = []
      for (const row of due) {
        const id = Number(row['id'])
        const kind = String(row['kind'])
        const priority = Number(row['priority'])
        const payload = (row['payload'] ?? {}) as Record<string, unknown>
        const urgency = typeof payload['urgency'] === 'string' ? payload['urgency'] : undefined
        const bypassQuiet = (kind === 'custom_rule' && payload['quiet'] === true) || payload['bypassQuiet'] === true
        const decision = this.settings!.evaluateQuiet(settings, now, { kind, priority, urgency, bypassQuiet })
        if (decision.silenced) {
          // Quiet window was extended past the old release time; keep waiting.
          await c.query(
            `UPDATE chief_wakes
                SET available_at = $1::bigint,
                    expires_at = GREATEST(COALESCE(expires_at, 0::bigint), $2::bigint),
                    payload = COALESCE(payload, '{}'::jsonb) || jsonb_build_object('quietReleaseAt', $1::bigint)
              WHERE id = $3::bigint`,
            [decision.releaseAt, decision.releaseAt + 6 * 3_600_000, id],
          )
          continue
        }
        ready.push({ id, kind, text: String(row['text']), priority, payload, createdAt: Number(row['created_at']) })
      }
      if (ready.length === 0) return { digested: 0, dropped: 0, passedThrough: 0 }

      if (settings.quietHours.onEnd === 'drop') {
        const ids = ready.map((r) => r.id)
        await c.query(
          `UPDATE chief_wakes
              SET status = 'dropped',
                  last_error = 'quiet_hours_dropped',
                  lease_until = NULL,
                  payload = COALESCE(payload, '{}'::jsonb) || jsonb_build_object('quietDeferred', false, 'quietDroppedAt', $2::bigint)
            WHERE id = ANY($1::bigint[])`,
          [ids, now],
        )
        this.log.info({ count: ids.length }, 'quiet hours ended: dropped queued wakes per policy')
        return { digested: 0, dropped: ids.length, passedThrough: 0 }
      }

      // onEnd === 'digest': 1 wake passes through intact (preserving report_handoff full payload & worker chip)
      if (ready.length === 1) {
        const only = ready[0]!
        await c.query(
          `UPDATE chief_wakes
              SET available_at = $1::bigint,
                  payload = COALESCE(payload, '{}'::jsonb) || jsonb_build_object('quietDeferred', false, 'quietFlushedAt', $1::bigint)
            WHERE id = $2::bigint`,
          [now, only.id],
        )
        return { digested: 0, dropped: 0, passedThrough: 1 }
      }

      // 2+ queued wakes: coalesce into a single `quiet_digest` summary wake
      const mergedIds = ready.map((r) => r.id)
      const items = ready.map((r) => {
        let docRef: string | undefined
        if (r.kind === 'report_handoff') {
          if (Array.isArray(r.payload['docsUpdated'])) {
            const firstDoc = (r.payload['docsUpdated'] as Array<Record<string, unknown>>)[0]
            if (typeof firstDoc?.['path'] === 'string' && firstDoc['path'].trim() !== '') {
              docRef = `doc:${firstDoc['path'].trim()}`
            }
          }
          if (!docRef && typeof r.payload['primaryDocPath'] === 'string' && r.payload['primaryDocPath'].trim() !== '') {
            docRef = `doc:${r.payload['primaryDocPath'].trim()}`
          }
        }
        return {
          id: r.id,
          kind: r.kind,
          label: quietItemLabel(r.kind, r.payload),
          summary: quietItemSummary(r.kind, r.text, r.payload),
          queuedAt: typeof r.payload['quietQueuedAt'] === 'number' ? Number(r.payload['quietQueuedAt']) : r.createdAt,
          ...(docRef ? { ref: docRef } : {}),
        }
      })
      const digestText = buildQuietDigestWakeText(ready, settings)
      const digestPriority = Math.max(68, ...ready.map((r) => r.priority))
      const digestPayload = {
        quietDigest: true,
        mergedWakeIds: mergedIds,
        mergedCount: ready.length,
        quietStart: settings.quietHours.start,
        quietEnd: settings.quietHours.end,
        timezone: settings.quietHours.timezone,
        items,
      }
      const ins = await c.query<{ id: number }>(
        `INSERT INTO chief_wakes(kind, dedupe_key, text, priority, available_at, hidden, payload, target_agent_id, created_at, expires_at)
         VALUES ('quiet_digest', $1, $2, $3, $4, true, $5::jsonb, NULL, $4, $6)
         RETURNING id`,
        [
          `quiet_digest:${String(now)}:${mergedIds.join(',')}`.slice(0, 200),
          digestText,
          digestPriority,
          now,
          JSON.stringify(digestPayload),
          now + 12 * 3_600_000,
        ],
      )
      const digestWakeId = Number(ins.rows[0]!.id)
      await c.query(
        `UPDATE chief_wakes
            SET status = 'delivered',
                lease_until = NULL,
                payload = COALESCE(payload, '{}'::jsonb) || jsonb_build_object('quietDeferred', false, 'coalescedIntoWakeId', $2::bigint, 'quietFlushedAt', $3::bigint)
          WHERE id = ANY($1::bigint[])`,
        [mergedIds, digestWakeId, now],
      )
      this.log.info({ digestWakeId, mergedCount: mergedIds.length }, 'quiet hours ended: coalesced queued wakes into quiet_digest')
      return { digested: mergedIds.length, dropped: 0, passedThrough: 0, digestWakeId }
    })
  }

  /** Cheap index-only probe: is any wake due (pending and available, or a delivered lease that expired)? Lets the
   * dispatcher skip resolving targets and running `claim()` on idle ticks. */
  async hasDue(): Promise<boolean> {
    const now = this.now()
    const r = await this.db.query<{ n: number }>(
      `SELECT 1 AS n FROM chief_wakes WHERE status='pending' AND available_at <= $1
       UNION ALL
       SELECT 1 AS n FROM chief_wakes WHERE status='delivered' AND lease_until IS NOT NULL AND lease_until < $1
       LIMIT 1`, [now])
    return r.rows.length > 0
  }

  /** Atomically claim the next due pending wake, flushing post-quiet queued items, skipping stale items, and respecting quiet hours or active user chat. */
  async claim(opts: WakeClaimOptions = {}): Promise<WakeRow | undefined> {
    const settings = this.settings ? await this.settings.get() : undefined
    const chiefDisabled = settings !== undefined && !settings.enabled
    const targetingBotOnly = typeof opts.targetAgentId === 'string' && opts.targetAgentId.length > 0
    const allowSessionBusy = opts.allowSessionBusy === true
    if (!targetingBotOnly && settings !== undefined && this.settings !== undefined) {
      await this.flushQuietQueue(this.now())
    }
    const chiefTurnsOverCap = !targetingBotOnly && settings !== undefined && this.settings !== undefined
      && settings.maxModelTurnsPerDay > 0
      && await this.settings.modelTurnsToday(settings) >= settings.maxModelTurnsPerDay
    return this.db.tx(async (c) => {
      const now = this.now()
      // Detect if the user is actively conversing with the Super Agent (Chief) right now:
      // 1) In legacy poll mode (`allowSessionBusy=false`), whenever Super Agent is mid-session (`running`, `waiting_user`,
      //    or has user messages queued), EVERY incoming system wake stays deferred in Postgres.
      // 2) In unified session-queue mode (`allowSessionBusy=true`), wakes are claimed immediately and routed into
      //    DeviceNode's SessionQueue (up to QUEUE_LIMIT) so user + automatic messages share one FIFO queue & UI.
      // 3) When idle shortly after a human user message (90s window), defer low-priority background nudges.
      const chiefActiveRow = (await c.query<{ id: string; state: string; queued_count: number; last_at: number }>(
        `SELECT s.id, s.state, COALESCE(s.queued_count, 0) AS queued_count, s.last_at
           FROM sessions s
           LEFT JOIN devices d ON d.id = s.device_id
          WHERE ${sessionIsChiefSql('s', 'd')}
            AND s.kind = 'normal' AND s.worker = false
            AND s.state IN ('running', 'idle', 'waiting_user')
          ORDER BY CASE WHEN s.state IN ('running', 'waiting_user') OR COALESCE(s.queued_count, 0) > 0 THEN 0 ELSE 1 END, s.last_at DESC
          LIMIT 1`,
      )).rows[0]
      const chiefQueuedCount = Number(chiefActiveRow?.queued_count ?? 0)
      const chiefInSession = chiefActiveRow !== undefined
        && (chiefActiveRow.state === 'running' || chiefActiveRow.state === 'waiting_user' || chiefQueuedCount > 0)
      let chiefBusy = chiefInSession
      if (!chiefBusy && chiefActiveRow !== undefined) {
        // Only treat an idle Chief session as "actively chatting" when a human user message (not a background receipt/notice)
        // happened within the last 90s; fall back to `last_at` when a synthetic test session has no event rows.
        const userEv = (await c.query<{ received_at: number }>(
          `SELECT received_at FROM session_events
            WHERE session_id=$1 AND kind='user_message' AND COALESCE(payload->'origin'->>'kind', 'user') <> 'automation'
            ORDER BY seq DESC LIMIT 1`,
          [chiefActiveRow.id],
        )).rows[0]
        if (userEv !== undefined) {
          chiefBusy = (now - Number(userEv.received_at)) < 90_000
        } else {
          const anyEv = (await c.query<{ n: string }>(`SELECT 1::text AS n FROM session_events WHERE session_id=$1 LIMIT 1`, [chiefActiveRow.id])).rows[0]
          chiefBusy = anyEv === undefined && (now - Number(chiefActiveRow.last_at)) < 90_000
        }
      }

      const args: unknown[] = [now]
      const extraFilters: string[] = []
      if (opts.includeAnyTarget === true) {
        // no target filter
      } else if (typeof opts.targetAgentId === 'string' && opts.targetAgentId.length > 0) {
        args.push(opts.targetAgentId)
        extraFilters.push(`AND target_agent_id = $${String(args.length)}`)
      } else {
        extraFilters.push('AND target_agent_id IS NULL')
      }
      if (opts.excludeTargets?.excludeGlobal === true) {
        extraFilters.push('AND target_agent_id IS NOT NULL')
      }
      const excludedAgents = (opts.excludeTargets?.excludeAgentIds ?? []).filter((id) => typeof id === 'string' && id.length > 0)
      if (excludedAgents.length > 0) {
        args.push(excludedAgents)
        extraFilters.push(`AND (target_agent_id IS NULL OR NOT (target_agent_id = ANY($${String(args.length)}::text[])))`)
      }
      const allowedKinds = (opts.onlyKinds ?? []).filter((k) => typeof k === 'string' && k.length > 0)
      if (allowedKinds.length > 0) {
        args.push(allowedKinds)
        extraFilters.push(`AND kind = ANY($${String(args.length)}::text[])`)
      }
      const orderClause = opts.orderBy === 'fifo' ? 'created_at ASC, id ASC' : 'priority DESC, id ASC'

      const candidates = (await c.query<Record<string, unknown>>(
        `SELECT id,kind,text,priority,hidden,payload,target_agent_id,attempts,created_at FROM chief_wakes
          WHERE ((status='pending' AND available_at <= $1) OR (status='delivered' AND lease_until IS NOT NULL AND lease_until < $1))
            AND (expires_at IS NULL OR expires_at > $1)
            ${extraFilters.join(' ')}
          ORDER BY ${orderClause} LIMIT 24 FOR UPDATE SKIP LOCKED`, args)).rows

      let loggedCapSkip = false
      for (const row of candidates) {
        const id = Number(row['id'])
        const kind = String(row['kind'])
        const priority = Number(row['priority'])
        const payload = (row['payload'] ?? {}) as Record<string, unknown>

        const rowTarget = row['target_agent_id'] === null || row['target_agent_id'] === undefined ? null : String(row['target_agent_id'])
        const forceRetry = payload['forceRetry'] === true
        const isUserInboxAction = kind === 'acceptance_decided'
        if (rowTarget === null) {
          if (chiefDisabled && !forceRetry && !isUserInboxAction) continue
          // Daily model-turn cap throttles routine proactive nudges only; never starve urgent wakes,
          // scheduled report handoffs, quiet digests, explicit Project Bot escalations, user inbox actions, dispatch receipts, or manual retries.
          if (chiefTurnsOverCap && !forceRetry && !isUserInboxAction && priority < 80 && kind !== 'project_escalation' && kind !== 'turn_done' && kind !== 'user_turn_report' && kind !== 'report_handoff' && kind !== 'quiet_digest') {
            if (!loggedCapSkip) {
              this.log.warn({ kind, priority, maxModelTurnsPerDay: settings?.maxModelTurnsPerDay }, 'chief wake skipped: daily model turn cap reached')
              loggedCapSkip = true
            }
            continue
          }
        }
        // Re-check quiet hours at delivery time (handles quiet-window changes or retries crossing into quiet hours).
        const bypassQuiet = (kind === 'custom_rule' && payload['quiet'] === true)
          || (kind === 'turn_done' && rowTarget !== null)
          || kind === 'user_turn_report'
          || kind === 'quiet_digest'
          || isUserInboxAction
          || payload['bypassQuiet'] === true
          || forceRetry
        if (settings && this.settings && !bypassQuiet) {
          const urgency = typeof payload['urgency'] === 'string' ? payload['urgency'] : undefined
          const decision = this.settings.evaluateQuiet(settings, now, { kind, priority, urgency })
          if (decision.silenced) {
            await c.query(
              `UPDATE chief_wakes
                  SET status = 'pending',
                      available_at = $1::bigint,
                      expires_at = GREATEST(COALESCE(expires_at, 0::bigint), $2::bigint),
                      lease_until = NULL,
                      payload = COALESCE(payload, '{}'::jsonb) || jsonb_build_object('quietDeferred', true, 'quietCategory', $3::text, 'quietReleaseAt', $1::bigint)
                WHERE id = $4::bigint`,
              [decision.releaseAt, decision.releaseAt + 6 * 3_600_000, decision.category, id],
            )
            continue
          }
        }

        // Drop stale state-dependent wakes before waking the model.
        if (kind === 'approval_waiting' && typeof payload['sessionId'] === 'string') {
          const s = (await c.query<{ state: string }>(`SELECT state FROM sessions WHERE id=$1`, [payload['sessionId']])).rows[0]
          if (!s || s.state !== 'waiting_user') {
            await c.query(`UPDATE chief_wakes SET status='dropped', last_error='session no longer waiting_user', lease_until=NULL WHERE id=$1`, [id])
            continue
          }
        }
        if (kind === 'agent_stuck' && typeof payload['sessionId'] === 'string') {
          const s = (await c.query<{ state: string }>(`SELECT state FROM sessions WHERE id=$1`, [payload['sessionId']])).rows[0]
          if (!s || s.state !== 'running') {
            await c.query(`UPDATE chief_wakes SET status='dropped', last_error='session no longer running', lease_until=NULL WHERE id=$1`, [id])
            continue
          }
        }
        if (kind === 'task_stall' && typeof payload['taskId'] === 'string') {
          const t = (await c.query<{ state: string }>(`SELECT state FROM tasks WHERE id=$1`, [payload['taskId']])).rows[0]
          if (!t || !['running', 'waiting_user', 'waiting_device'].includes(t.state)) {
            await c.query(`UPDATE chief_wakes SET status='dropped', last_error='task no longer stalled', lease_until=NULL WHERE id=$1`, [id])
            continue
          }
        }
        if (kind === 'task_candidate') {
          const candIds = Array.isArray(payload['candidateIds'])
            ? (payload['candidateIds'] as unknown[]).filter((x): x is string => typeof x === 'string' && x.length > 0)
            : typeof payload['candidateId'] === 'string' && payload['candidateId'].length > 0
              ? [payload['candidateId']]
              : []
          if (candIds.length > 0) {
            const pending = (await c.query<{ id: string }>(
              `SELECT id FROM candidates WHERE id = ANY($1::text[]) AND status = 'pending' LIMIT 1`,
              [candIds],
            )).rows[0]
            if (!pending) {
              await c.query(`UPDATE chief_wakes SET status='dropped', last_error='candidate no longer pending', lease_until=NULL WHERE id=$1`, [id])
              continue
            }
          }
        }

        // Queue ALL system messages while the Super Agent (or targeted Bot) is in an active session (`running`,
        // `waiting_user`, or draining queued user inputs):
        // - In legacy poll mode (`allowSessionBusy=false`), hold wakes in Postgres until idle (`releaseBusyDeferred()`).
        // - In unified session-queue mode (`allowSessionBusy=true`), claim immediately so WakeDispatcher pushes them
        //   into DeviceNode's SessionQueue in FIFO order (only deferring here if the session queue is already at capacity).
        if (rowTarget === null) {
          const mustDeferChief = chiefInSession && (!allowSessionBusy || chiefQueuedCount >= QUEUE_LIMIT)
          if (mustDeferChief) {
            await c.query(
              `UPDATE chief_wakes
                  SET status='pending',
                      available_at=$1,
                      lease_until=NULL,
                      payload = COALESCE(payload, '{}'::jsonb) || jsonb_build_object('sessionBusyDeferred', true)
                WHERE id=$2`,
              [now + 5_000, id],
            )
            continue
          }
          const exemptFromIdleGrace = priority >= 80
            || forceRetry
            || kind === 'turn_done'
            || kind === 'user_turn_report'
            || kind === 'project_escalation'
            || kind === 'report_handoff'
            || kind === 'quiet_digest'
            || kind === 'daily_digest'
            || kind === 'morning_brief'
            || kind === 'evening_brief'
            || kind === 'weekly_review'
            || kind === 'monthly_review'
          if (!chiefInSession && !exemptFromIdleGrace && chiefBusy) {
            await c.query(`UPDATE chief_wakes SET status='pending', available_at=$1, lease_until=NULL WHERE id=$2`, [now + 90_000, id])
            continue
          }
        }
        if (rowTarget !== null) {
          const botRow = (await c.query<{ id: string; state: string; queued_count: number }>(
            `SELECT s.id, s.state, COALESCE(s.queued_count, 0) AS queued_count
               FROM sessions s
              WHERE ${sessionMatchesBotSql('$1', 's')} AND s.kind='normal' AND s.worker=false AND s.state<>'archived'
              ORDER BY
                CASE WHEN EXISTS (SELECT 1 FROM projects p WHERE p.bot_session_id = s.id AND p.status <> 'archived') THEN 0 ELSE 1 END,
                CASE WHEN s.state IN ('running', 'waiting_user') OR COALESCE(s.queued_count, 0) > 0 THEN 0 ELSE 1 END,
                s.last_at DESC
              LIMIT 1`,
            [rowTarget],
          )).rows[0]
          const botQueuedCount = Number(botRow?.queued_count ?? 0)
          const botInSession = botRow !== undefined
            && (botRow.state === 'running' || botRow.state === 'waiting_user' || botQueuedCount > 0)
          const mustDeferBot = botInSession && (!allowSessionBusy || botQueuedCount >= QUEUE_LIMIT)
          if (mustDeferBot) {
            await c.query(
              `UPDATE chief_wakes
                  SET status='pending',
                      available_at=$1,
                      lease_until=NULL,
                      payload = COALESCE(payload, '{}'::jsonb) || jsonb_build_object('sessionBusyDeferred', true)
                WHERE id=$2`,
              [now + 5_000, id],
            )
            continue
          }
          // Legacy poll mode grace window after a human user message to a Project Bot; not needed when routing through DeviceNode SessionQueue.
          if (!allowSessionBusy && botRow !== undefined && (kind === 'turn_done' || kind === 'user_turn_report')) {
            const recentHuman = (await c.query<{ received_at: number }>(
              `SELECT received_at FROM session_events
                WHERE session_id=$1 AND kind='user_message' AND COALESCE(payload->'origin'->>'kind', 'user') <> 'automation'
                ORDER BY seq DESC LIMIT 1`,
              [botRow.id],
            )).rows[0]
            if (recentHuman !== undefined && (now - Number(recentHuman.received_at)) < 10_000) {
              await c.query(`UPDATE chief_wakes SET status='pending', available_at=$1, lease_until=NULL WHERE id=$2`, [now + 10_000, id])
              continue
            }
          }
        }

        await c.query(
          `UPDATE chief_wakes
              SET status='delivered',
                  attempts=attempts+1,
                  claimed_at=$1,
                  lease_until=$2,
                  payload = COALESCE(payload, '{}'::jsonb) - 'sessionBusyDeferred'
            WHERE id=$3`,
          [now, now + 60_000, id],
        )
        const cleanPayload = { ...payload }
        delete cleanPayload['sessionBusyDeferred']
        return {
          id, kind, text: String(row['text']), priority,
          hidden: Boolean(row['hidden']), payload: cleanPayload, targetAgentId: rowTarget, attempts: Number(row['attempts']) + 1,
          createdAt: Number(row['created_at']),
        }
      }
      return undefined
    })
  }

  /**
   * Re-queue a just-claimed wake without counting an attempt when the runtime reports the target session
   * became busy mid-flight (split-second race before Hub DB reflected `running`).
   */
  async deferBusy(id: number, deferMs = 5_000): Promise<void> {
    const now = this.now()
    await this.db.query(
      `UPDATE chief_wakes
          SET status='pending',
              attempts=GREATEST(attempts - 1, 0),
              available_at=$1,
              lease_until=NULL,
              payload = COALESCE(payload, '{}'::jsonb) || jsonb_build_object('sessionBusyDeferred', true)
        WHERE id=$2 AND status='delivered'`,
      [now + Math.max(500, deferMs), id],
    )
  }

  /**
   * Re-queue a delivered wake with a short bounded backoff while PRESERVING `attempts` count
   * (used for transient cold-start `E_AGENT_UNAVAILABLE` retries before circuit breaker trips).
   */
  async deferRetry(id: number, deferMs = 5_000, error?: string): Promise<void> {
    const now = this.now()
    await this.db.query(
      `UPDATE chief_wakes
          SET status='pending',
              available_at=$1,
              last_error=$2,
              lease_until=NULL
        WHERE id=$3 AND status='delivered'`,
      [now + Math.max(500, deferMs), (error ?? '').slice(0, 1_000), id],
    )
  }

  /**
   * Immediately release pending wakes that were deferred solely because the target agent was mid-session.
   * Never releases quiet-hours deferred wakes (`quietDeferred=true`).
   */
  async releaseBusyDeferred(targetAgentId: string | null, opts?: { alsoGlobal?: boolean }): Promise<number> {
    const now = this.now()
    let isSuper = targetAgentId === null || targetAgentId === 'chief' || opts?.alsoGlobal === true
    if (!isSuper && targetAgentId) {
      const sup = (await this.db.query<{ n: string }>(
        `SELECT 1::text AS n FROM devices d
          WHERE EXISTS (
            SELECT 1 FROM jsonb_array_elements(COALESCE(d.node_hello->'agents', '[]'::jsonb)) ag
             WHERE ag->>'id' = $1 AND ag->>'kind' = 'super'
          ) LIMIT 1`,
        [targetAgentId],
      )).rows[0]
      if (sup !== undefined) isSuper = true
    }
    if (isSuper && targetAgentId && targetAgentId !== 'chief') {
      const r = await this.db.query(
        `UPDATE chief_wakes
            SET available_at = LEAST(available_at, $1::bigint),
                payload = COALESCE(payload, '{}'::jsonb) - 'sessionBusyDeferred'
          WHERE status = 'pending'
            AND (target_agent_id IS NULL OR target_agent_id = $2)
            AND COALESCE(payload->>'sessionBusyDeferred', 'false') = 'true'
            AND COALESCE(payload->>'quietDeferred', 'false') <> 'true'`,
        [now, targetAgentId],
      )
      return r.rowCount ?? 0
    }
    if (isSuper) {
      const r = await this.db.query(
        `UPDATE chief_wakes
            SET available_at = LEAST(available_at, $1::bigint),
                payload = COALESCE(payload, '{}'::jsonb) - 'sessionBusyDeferred'
          WHERE status = 'pending'
            AND target_agent_id IS NULL
            AND COALESCE(payload->>'sessionBusyDeferred', 'false') = 'true'
            AND COALESCE(payload->>'quietDeferred', 'false') <> 'true'`,
        [now],
      )
      return r.rowCount ?? 0
    }
    const r = await this.db.query(
      `UPDATE chief_wakes
          SET available_at = LEAST(available_at, $1::bigint),
              payload = COALESCE(payload, '{}'::jsonb) - 'sessionBusyDeferred'
        WHERE status = 'pending'
          AND target_agent_id = $2
          AND COALESCE(payload->>'sessionBusyDeferred', 'false') = 'true'
          AND COALESCE(payload->>'quietDeferred', 'false') <> 'true'`,
      [now, targetAgentId],
    )
    return r.rowCount ?? 0
  }

  async ack(id: number, ok: boolean, error?: string): Promise<WakeRow | undefined> {
    const now = this.now()
    if (ok) {
      const r = await this.db.query(`UPDATE chief_wakes SET status='acked', acked_at=$1, last_error=NULL, lease_until=NULL WHERE id=$2 RETURNING *`, [now, id])
      const row = r.rows[0]
      if (row === undefined) return undefined
      const payload = (row['payload'] ?? {}) as Record<string, unknown>
      if (String(row['kind']) === 'quiet_digest' && Array.isArray(payload['mergedWakeIds'])) {
        const mergedIds = (payload['mergedWakeIds'] as unknown[]).map(Number).filter((n) => Number.isInteger(n) && n > 0)
        if (mergedIds.length > 0) {
          await this.db.query(
            `UPDATE chief_wakes SET status='acked', acked_at=$1, last_error=NULL, lease_until=NULL WHERE id = ANY($2::bigint[])`,
            [now, mergedIds],
          )
        }
      }
      return {
        id: Number(row['id']), kind: String(row['kind']), text: String(row['text']), priority: Number(row['priority']),
        hidden: Boolean(row['hidden']), payload,
        targetAgentId: row['target_agent_id'] === null || row['target_agent_id'] === undefined ? null : String(row['target_agent_id']),
        attempts: Number(row['attempts']), createdAt: Number(row['created_at']),
      }
    }
    // Retry with exponential backoff (10s -> 30s -> 90s -> 270s) up to 5 attempts per retry cycle, otherwise leave failed for observability/UI.
    await this.db.query(
      `UPDATE chief_wakes SET status=CASE WHEN (attempts - COALESCE((payload->>'retryBaseAttempts')::int, 0)) >= 5 THEN 'failed' ELSE 'pending' END,
              available_at=$1 + (10000 * POWER(3, LEAST(GREATEST((attempts - COALESCE((payload->>'retryBaseAttempts')::int, 0)) - 1, 0), 3)))::bigint,
              last_error=$2, lease_until=NULL
        WHERE id=$3`, [now, (error ?? '').slice(0, 1_000), id])
    return undefined
  }

  async stats(): Promise<{ pending: number; failed: number; acked: number }> {
    const r = await this.db.query<{ status: string; n: string }>(`SELECT status, count(*)::text AS n FROM chief_wakes GROUP BY status`)
    const m = new Map(r.rows.map((x) => [x.status, Number(x.n)]))
    return { pending: m.get('pending') ?? 0, failed: m.get('failed') ?? 0, acked: m.get('acked') ?? 0 }
  }

  async recent(limit = 50): Promise<WakeRow[]> {
    const r = await this.db.query<Record<string, unknown>>(`SELECT * FROM chief_wakes ORDER BY id DESC LIMIT $1`, [Math.min(Math.max(1, limit), 200)])
    return r.rows.map((row) => ({
      id: Number(row['id']), kind: String(row['kind']), text: String(row['text']), priority: Number(row['priority']),
      hidden: Boolean(row['hidden']), payload: (row['payload'] ?? {}) as Record<string, unknown>,
      targetAgentId: row['target_agent_id'] === null || row['target_agent_id'] === undefined ? null : String(row['target_agent_id']),
      attempts: Number(row['attempts']),
      createdAt: Number(row['created_at']),
    }))
  }

  /** P2-4: per-kind/status delivery aggregates for the settings observability panel; recent rows carry attempts/errors/timestamps. */
  async statsDetailed(): Promise<WakeStatsDetailed> {
    const r = await this.db.query<{ kind: string; status: string; n: string }>(`SELECT kind, status, count(*)::text AS n FROM chief_wakes GROUP BY kind, status`)
    const byStatus = emptyWakeCounts()
    const byKind: Record<string, WakeStatusCounts> = {}
    let total = 0
    for (const row of r.rows) {
      const n = Number(row.n)
      total += n
      byStatus.total += n
      const counts = (byKind[row.kind] ??= emptyWakeCounts())
      counts.total += n
      if (isWakeStatus(row.status)) { byStatus[row.status] += n; counts[row.status] += n }
    }
    return { total, byStatus, byKind, recent: await this.recentDetailed(50) }
  }

  /** P2-4: recent wakes with delivery diagnostics; `text` is truncated so the settings panel stays small. */
  async recentDetailed(limit = 50): Promise<WakeDetailedRow[]> {
    const r = await this.db.query<Record<string, unknown>>(
      `SELECT id,kind,text,priority,hidden,status,attempts,last_error,claimed_at,acked_at,available_at,expires_at,created_at
         FROM chief_wakes ORDER BY id DESC LIMIT $1`, [Math.min(Math.max(1, limit), 200)])
    return r.rows.map((row) => this.toDetailed(row))
  }

  /**
   * P2-4: put a failed/dropped, expired, or quiet-deferred wake back in the queue immediately.
   * `attempts` and `last_error` are kept for diagnosis while `retryBaseAttempts` grants a fresh 5-attempt budget,
   * `expires_at` is extended by at least 12h, and `bypassQuiet`/`forceRetry` ensure immediate delivery.
   */
  async retry(id: number, opts: { allowDeferredOrExpired?: boolean; allowDeferred?: boolean } = {}): Promise<WakeDetailedRow | undefined> {
    const now = this.now()
    const freshExpiry = now + 12 * 3_600_000
    const deferThreshold = now + 60_000
    const allowDeferred = opts.allowDeferred === true || opts.allowDeferredOrExpired === true
    const statusCond = opts.allowDeferredOrExpired === false
      ? `status='failed'`
      : allowDeferred
        ? `(status IN ('failed', 'dropped') OR (status='pending' AND (available_at > $4::bigint OR (expires_at IS NOT NULL AND expires_at <= $1::bigint))))`
        : `(status IN ('failed', 'dropped') OR (status='pending' AND expires_at IS NOT NULL AND expires_at <= $1::bigint))`
    const params: unknown[] = allowDeferred
      ? [now, id, freshExpiry, deferThreshold]
      : [now, id, freshExpiry]
    const r = await this.db.query<Record<string, unknown>>(
      `UPDATE chief_wakes
          SET status='pending',
              available_at=$1::bigint,
              expires_at=GREATEST(COALESCE(expires_at, 0::bigint), $3::bigint),
              lease_until=NULL,
              payload=COALESCE(payload, '{}'::jsonb) || jsonb_build_object('bypassQuiet', true, 'forceRetry', true, 'quietDeferred', false, 'retryBaseAttempts', attempts, 'retriedAt', $1::bigint)
        WHERE id=$2::bigint AND ${statusCond}
        RETURNING id,kind,text,priority,hidden,status,attempts,last_error,claimed_at,acked_at,available_at,expires_at,created_at`,
      params,
    )
    const row = r.rows[0]
    if (row !== undefined) this.notifyEnqueued()
    return row === undefined ? undefined : this.toDetailed(row)
  }

  private toDetailed(row: Record<string, unknown>): WakeDetailedRow {
    const text = String(row['text'] ?? '')
    const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v))
    return {
      id: Number(row['id']), kind: String(row['kind']), text: text.length > WAKE_TEXT_PREVIEW ? `${text.slice(0, WAKE_TEXT_PREVIEW)}…` : text,
      priority: Number(row['priority']), hidden: Boolean(row['hidden']), status: isWakeStatus(String(row['status'])) ? String(row['status']) as WakeStatus : 'pending',
      attempts: Number(row['attempts']), lastError: row['last_error'] === null || row['last_error'] === undefined ? null : String(row['last_error']),
      claimedAt: num(row['claimed_at']), ackedAt: num(row['acked_at']), availableAt: num(row['available_at']) ?? Number(row['created_at']), expiresAt: num(row['expires_at']),
      createdAt: Number(row['created_at']),
    }
  }
}
