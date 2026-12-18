/**
 * Unified Wake Dispatcher: routes durable Chief & Project Bot wakes (reports, daily digests, reminders,
 * dispatch receipts, escalations, etc.) directly through `Hub.deliver(..., { when: 'after_turn', origin: { kind: 'automation', ... } })`
 * into the target session's `DeviceNode` `SessionQueue`.
 *
 * Result:
 *  - User messages and automatic messages share ONE FIFO session queue and ONE Desktop/Mobile `QueueDock`.
 *  - Running turns are never interrupted or spliced into.
 *  - Both human user inputs and automatic/system inputs may be cancelled or force-sent from the queue; inline editing remains user-only.
 *  - Standalone/offline runtimes without an online `DeviceNode` fall back seamlessly to `/api/v1/chief/wakes/next`.
 */
import { createHash } from 'node:crypto'
import { ProtocolError, type NodeHello } from '@anywhereai/protocol'
import type { Hub } from '../hub/hub.ts'
import type { Log } from '../util/logger.ts'
import { journalDayPath, journalMonthPath, journalWeekPath } from '../digest/daily.ts'
import { formatWakeQueuePreview, QUIET_KIND_LABELS, wakeOriginSource, type ChiefWakes, type WakeRow } from './wakes.ts'

/** Chief-targeted internal coordination wakes eligible for multi-item batch coalescing & silent-absorption hints. */
export const COALESCABLE_CHIEF_WAKE_KINDS = new Set([
  'project_escalation',
  'turn_done',
  'task_review',
  'task_failed',
  'task_stall',
  'agent_stuck',
  'bot_notice',
  'user_turn_report',
])
const COALESCABLE_CHIEF_KINDS_ARRAY = [...COALESCABLE_CHIEF_WAKE_KINDS]
const MAX_COALESCED_CHIEF_WAKES = 5

const CHIEF_SILENT_ABSORB_HINT =
  '\n\n[防刷屏提示] 若上述内容仅属内部确认/重复回声/无实质进展变化且无需用户立刻知情或拍板，请完成内部处理后直接只输出 `[NO_REPLY]` 静默结束本轮，切勿向用户刷屏。'

const NOTIFY_KINDS = new Set([
  'reminder_due', 'todo_due', 'calendar_soon', 'task_review', 'task_failed', 'approval_waiting',
  'agent_stuck', 'task_stall', 'morning_brief', 'evening_brief', 'daily_digest', 'weekly_review',
  'monthly_review', 'report_handoff', 'quiet_digest', 'project_escalation',
  'custom_rule', 'watcher_triggered', 'watcher_failed',
])

const NOTIFY_LABELS: Record<string, string> = {
  reminder_due: '提醒到期',
  todo_due: '待办提醒',
  calendar_soon: '日程提醒',
  task_review: '任务待验收',
  task_failed: '任务失败',
  task_candidate: '任务候选',
  approval_waiting: '待你确认',
  agent_stuck: 'Agent 卡住',
  task_stall: '任务无进展',
  morning_brief: '早间简报',
  evening_brief: '晚间收尾',
  daily_digest: '每日日报',
  weekly_review: '周复盘',
  monthly_review: '月复盘',
  report_handoff: '定期报告',
  quiet_digest: '静默期汇总',
  project_escalation: '项目管家上抛',
  custom_rule: '定时提醒',
  watcher_triggered: '条件监控提醒',
  watcher_failed: '监控检查异常',
}

/** Deterministic RFC-4122 UUID derived from a durable wake id for idempotent `Hub.deliver`. */
export function wakeInputId(wakeId: number): string {
  const h = createHash('sha256').update(`chief-wake:${String(wakeId)}`).digest('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`
}

/** Deterministic RFC-4122 UUID for a coalesced batch of Chief wakes. */
export function wakeBatchInputId(wakeIds: readonly number[]): string {
  const key = `chief-wake-batch:${[...wakeIds].sort((a, b) => a - b).join(',')}`
  const h = createHash('sha256').update(key).digest('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`
}

/** Emit the matching user notification for an acknowledged global Chief wake (shared by WakeDispatcher and `/wakes/:id/ack`). */
export async function notifyForAckedWake(hub: Hub, wake: WakeRow): Promise<void> {
  // `task_candidate` is intentionally NOT pushed directly before Anywhere vets it.
  // Only global Chief wakes (`targetAgentId === null`) push user notifications; folded Project Bot wakes stay quiet.
  // Skip duplicate creation when `deliverReport` already emitted the immediate notification for this report run.
  const alreadyNotified = wake.kind === 'report_handoff' && typeof wake.payload['notificationId'] === 'number'
  if (wake.targetAgentId !== null || !hub.notifications || !NOTIFY_KINDS.has(wake.kind) || alreadyNotified) return

  const p = wake.payload
  const str = (k: string): string | undefined => (typeof p[k] === 'string' && (p[k] as string).trim() !== '' ? (p[k] as string).trim() : undefined)
  const num = (k: string): number | undefined => (typeof p[k] === 'number' ? (p[k] as number) : undefined)
  let title = NOTIFY_LABELS[wake.kind] ?? 'Anywhere 主动提醒'
  let body: string
  switch (wake.kind) {
    case 'project_escalation': {
      const projName = str('projectName')
      const subj = str('subject')
      title = projName ? `[${projName}] 项目管家上抛` : '项目管家上抛'
      body = subj ?? '项目管家上抛了一项需要你关注的事项，请查看。'
      break
    }
    case 'morning_brief': body = `今天（${str('date') ?? '今日'}）的早间简报已生成，点击查看今日重点与安排。`; break
    case 'evening_brief': body = `今天（${str('date') ?? '今日'}）的晚间收尾已完成，点击查看总结与明日跟进。`; break
    case 'daily_digest': body = `今天（${str('date') ?? '今日'}）的每日日报已生成，点击查看今日进展与记录。`; break
    case 'weekly_review': body = '本周复盘已整理完毕，点击查看主线进展与下周重点。'; break
    case 'monthly_review': body = `本月复盘（${str('periodKey') ?? ''}）已整理完毕，点击查看月度总结与下月重点。`; break
    case 'report_handoff': {
      const rLabel = str('reportLabel') ?? '定期报告'
      const period = str('periodKey')
      title = period ? `${rLabel} · ${period}` : rLabel
      body = str('headline') ?? `${rLabel}已整理交付，点击查看完整内容。`
      break
    }
    case 'quiet_digest': {
      const items = Array.isArray(p['items']) ? (p['items'] as Array<Record<string, unknown>>) : []
      const count = num('mergedCount') ?? items.length
      title = count > 0 ? `静默期汇总（${count} 条）` : '静默期汇总'
      const itemTitles = items
        .map((it) => (typeof it['label'] === 'string' && it['label'].trim() !== '' ? it['label'].trim() : ''))
        .filter(Boolean)
        .slice(0, 3)
      body = itemTitles.length > 0
        ? `${itemTitles.join('、')}${count > itemTitles.length ? ` 等 ${count} 条` : ''}静默期消息已汇总送达。`
        : `静默时段内排队的 ${count || 1} 条消息已汇总送达。`
      break
    }
    case 'reminder_due': body = [str('title'), str('body')].filter(Boolean).join(' · ') || '有一条定时提醒已到期。'; break
    case 'custom_rule': {
      const ruleName = str('ruleName')
      if (ruleName) title = `定时提醒：${ruleName}`
      body = wake.text
        .replace(/（内部编号[^）]*）/g, '')
        .replace(/请按规则意图处理[\s\S]*$/g, '')
        .trim() || (ruleName ? `周期定时任务「${ruleName}」已触发。` : '一条周期定时任务已触发。')
      break
    }
    case 'watcher_triggered': {
      const wTitle = str('title') ?? str('watcherName')
      if (wTitle) title = wTitle
      body = str('summary') ?? '条件监控已满足触发条件，请查看。'
      break
    }
    case 'watcher_failed': {
      const wName = str('watcherName')
      title = wName ? `监控异常：${wName}` : '监控检查异常'
      body = str('errorMessage') ?? '条件监控检查失败，请排查配置。'
      break
    }
    case 'calendar_soon': {
      const evTitle = str('title') ?? '日程'
      const start = str('start')?.slice(11, 16)
      const mins = num('minutes')
      const loc = str('location')
      const proj = str('project')
      const people = Array.isArray(p['people']) ? (p['people'] as unknown[]).filter((x): x is string => typeof x === 'string' && x.trim() !== '') : []
      const linked = Array.isArray(p['linkedDocs']) ? (p['linkedDocs'] as Array<Record<string, unknown>>) : []
      const primary = linked[0]
      const primaryTitle = primary && typeof primary['title'] === 'string' && primary['title'].trim() !== '' ? primary['title'].trim() : undefined
      const primarySummary = primary && typeof primary['summary'] === 'string' && primary['summary'].trim() !== '' ? primary['summary'].trim() : undefined
      const ctxParts = [
        proj ? `项目：${proj}` : '',
        people.length > 0 ? `参与：${people.join('、')}` : '',
        primarySummary ? `${primaryTitle ? primaryTitle + ' — ' : ''}${primarySummary}` : '',
      ].filter(Boolean)
      body = `${evTitle}${start ? `（${start}` + (mins !== undefined ? `，约 ${mins} 分钟后` : '') + '）' : ''}${loc ? ` · ${loc}` : ''}${ctxParts.length > 0 ? `｜${ctxParts.join(' · ')}` : ''}`
      break
    }
    case 'todo_due': {
      const overdue = num('overdueCount') ?? 0
      const todayN = num('dueTodayCount') ?? 0
      const upcoming = num('upcomingCount') ?? 0
      const parts = [overdue > 0 ? `${overdue} 项逾期` : '', todayN > 0 ? `${todayN} 项今天到期` : '', upcoming > 0 ? `${upcoming} 项即将到期` : ''].filter(Boolean)
      const top = Array.isArray(p['topItems']) ? (p['topItems'] as unknown[]).filter((x): x is string => typeof x === 'string').slice(0, 2) : []
      body = parts.length > 0 ? `${parts.join('、')}${top.length > 0 ? `：${top.join('；')}` : ''}` : '有到期或逾期待办需要关注。'
      break
    }
    case 'approval_waiting': body = str('title') ? `会话「${str('title')}」正在等待你的回复。` : '有一个会话正在等待你的回复。'; break
    case 'task_stall': body = str('title') ? `任务「${str('title')}」已较长时间没有新进展。` : '有一项任务长时间未更新，请查看。'; break
    default: {
      body = wake.text
        .replace(/（内部编号[^）]*）/g, '')
        .replace(/（reminder\s+[^）]*）/g, '')
        .replace(/\[收口提醒\][\s\S]*$/g, '')
        .replace(/请用原生[\s\S]*$/g, '')
        .replace(/请核对结果后[\s\S]*$/g, '')
        .replace(/请用自然[\s\S]*$/g, '')
        .trim() || (NOTIFY_LABELS[wake.kind] ?? 'Anywhere 主动提醒')
    }
  }

  const reminderId = wake.kind === 'reminder_due' && typeof wake.payload['reminderId'] === 'string' ? wake.payload['reminderId'] : undefined
  let notifRef: string | undefined = typeof wake.payload['sessionId'] === 'string' ? wake.payload['sessionId'] : undefined
  const resolveExistingDocRef = async (candidatePath: string | undefined): Promise<string | undefined> => {
    if (!candidatePath) return undefined
    const docRow = (await hub.db.query<{ path: string }>(`SELECT path FROM documents WHERE path=$1 LIMIT 1`, [candidatePath])).rows[0]
    return docRow ? `doc:${docRow.path}` : undefined
  }
  if (wake.kind === 'calendar_soon') {
    const linked = Array.isArray(wake.payload['linkedDocs']) ? (wake.payload['linkedDocs'] as Array<Record<string, unknown>>) : []
    const linkedPath = typeof linked[0]?.['path'] === 'string' ? linked[0]['path'] : undefined
    const evPath = typeof wake.payload['path'] === 'string' ? wake.payload['path'] : undefined
    if (linkedPath) notifRef = `doc:${linkedPath}`
    else if (evPath) notifRef = `doc:${evPath}`
  } else if (wake.kind === 'report_handoff') {
    const docs = Array.isArray(wake.payload['docsUpdated']) ? (wake.payload['docsUpdated'] as Array<Record<string, unknown>>) : []
    const primaryDoc =
      (typeof docs[0]?.['path'] === 'string' && (docs[0]['path'] as string).trim() !== '' ? (docs[0]['path'] as string).trim() : undefined)
      ?? str('primaryDocPath')
    if (primaryDoc) {
      notifRef = `doc:${primaryDoc}`
    } else {
      const rKind = str('reportKind')
      const period = str('periodKey')
      const candidatePath =
        rKind === 'morning_brief' ? undefined
          : rKind === 'weekly_review' && period && /^\d{4}-W\d{2}$/.test(period) ? journalWeekPath(period)
            : rKind === 'monthly_review' && period && /^\d{4}-\d{2}$/.test(period) ? journalMonthPath(period)
              : period && /^\d{4}-\d{2}-\d{2}$/.test(period) ? journalDayPath(period)
                : undefined
      notifRef = (await resolveExistingDocRef(candidatePath)) ?? 'se_chief'
    }
  } else if (wake.kind === 'morning_brief' || wake.kind === 'custom_rule' || wake.kind === 'watcher_triggered' || wake.kind === 'watcher_failed') {
    notifRef ??= 'se_chief'
  } else if (wake.kind === 'evening_brief' || wake.kind === 'daily_digest' || wake.kind === 'weekly_review' || wake.kind === 'monthly_review') {
    const dateStr = str('date')
    const periodStr = str('periodKey')
    const candidatePath =
      wake.kind === 'weekly_review' && periodStr && /^\d{4}-W\d{2}$/.test(periodStr) ? journalWeekPath(periodStr)
        : wake.kind === 'monthly_review' && periodStr && /^\d{4}-\d{2}$/.test(periodStr) ? journalMonthPath(periodStr)
          : dateStr && /^\d{4}-\d{2}-\d{2}$/.test(dateStr) ? journalDayPath(dateStr)
            : undefined
    notifRef = (await resolveExistingDocRef(candidatePath)) ?? notifRef ?? 'se_chief'
  } else if (wake.kind === 'quiet_digest') {
    const items = Array.isArray(wake.payload['items']) ? (wake.payload['items'] as Array<Record<string, unknown>>) : []
    const firstRef = items.find((it) => typeof it['ref'] === 'string' && (it['ref'] as string).trim() !== '')?.['ref']
    if (typeof firstRef === 'string') {
      notifRef = firstRef
    } else if (items.some((it) => typeof it['kind'] === 'string' && ['report_handoff', 'daily_digest', 'morning_brief', 'evening_brief', 'weekly_review', 'monthly_review'].includes(it['kind'] as string))) {
      notifRef = 'se_chief'
    }
  }

  const bypassQuietPush = wake.payload['bypassQuiet'] === true || wake.payload['forceRetry'] === true
  await hub.notifications.create({
    kind: wake.kind,
    title,
    body: body.slice(0, 240),
    ...(notifRef !== undefined ? { ref: notifRef } : {}),
    ...(reminderId !== undefined ? { dedupeKey: `push:rem:${reminderId}` } : {}),
    ...(bypassQuietPush ? { bypassQuiet: true } : {}),
    priority: wake.priority,
    agentId: 'chief',
  }).catch(() => undefined)
}

interface OnlineTargets {
  superTarget?: { deviceId: string; agentId: string; sessionId: string }
  botTargets: Array<{ deviceId: string; agentId: string; sessionId: string }>
}

export class WakeDispatcher {
  private readonly hub: Hub
  private readonly wakes: ChiefWakes
  private readonly log: Log
  private timer: ReturnType<typeof setInterval> | undefined
  private running: Promise<void> | null = null
  private dirty = false
  private stopped = false

  constructor(o: { hub: Hub; wakes: ChiefWakes; log: Log }) {
    this.hub = o.hub
    this.wakes = o.wakes
    this.log = o.log
  }

  start(): void {
    this.stopped = false
    if (this.timer) return
    this.timer = setInterval(() => { this.kick() }, 2_000)
    this.timer.unref?.()
    this.kick()
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = undefined
    }
    await this.idle()
  }

  async idle(): Promise<void> {
    while (this.running !== null) {
      const p = this.running
      await p.catch(() => undefined)
    }
  }

  /** Trigger a coalesced single-flight drain of due wakes into online DeviceNode session queues. */
  kick(): void {
    if (this.stopped) return
    if (this.running !== null) {
      this.dirty = true
      return
    }
    this.running = (async () => {
      try {
        do {
          this.dirty = false
          await this.drainOnce()
        } while (this.dirty && !this.stopped)
      } catch (err) {
        if (!this.stopped) {
          this.log.warn({ err: err instanceof Error ? err.message : String(err) }, 'wake dispatcher drain failed')
        }
      } finally {
        this.running = null
      }
    })()
  }

  /** Targets currently managed by direct Hub->DeviceNode delivery or Routine Webhook External Bot wakeup (excluded from legacy `/wakes/next` polls). */
  async managedTargets(): Promise<{ excludeGlobal: boolean; excludeAgentIds: string[] }> {
    const [targets, externalTargets] = await Promise.all([
      this.resolveOnlineTargets(),
      this.hub.externalBots ? this.hub.externalBots.listRoutineWebhookTargets().catch(() => []) : Promise.resolve([]),
    ])
    const externalChief = externalTargets.some((t) => t.botId === 'chief')
    const externalBotIds = externalTargets.filter((t) => t.botId !== 'chief').map((t) => t.botId)
    return {
      excludeGlobal: targets.superTarget !== undefined || externalChief,
      excludeAgentIds: [...new Set([...targets.botTargets.map((b) => b.agentId), ...externalBotIds])],
    }
  }

  /**
   * When legacy non-worker daily digest is due and Super Agent is managed via DeviceNode, enqueue it as a
   * `daily_digest` wake (hidden=true) so it enters the same unified session queue & QueueDock as all other messages.
   * Returns `true` when Super Agent is managed by Hub queue (caller should skip direct bridge followup).
   */
  async enqueueDueDailyDigestIfManaged(): Promise<boolean> {
    const targets = await this.resolveOnlineTargets()
    if (!targets.superTarget) return false
    if (!this.hub.dailyDigest) return true
    if (this.hub.reports?.enabled && await this.hub.reports.isAvailable()) return true
    const run = await this.hub.dailyDigest.prepareRun()
    if (run) {
      const ds = await this.hub.dailyDigest.get().catch(() => undefined)
      await this.wakes.enqueue({
        kind: 'daily_digest',
        priority: 60,
        hidden: true,
        dedupeKey: `daily_digest:${run.date}`,
        text: run.prompt,
        payload: { date: run.date, ...(ds?.timezone ? { timezone: ds.timezone } : {}) },
      })
      this.kick()
    }
    return true
  }

  private async resolveOnlineTargets(): Promise<OnlineTargets> {
    const devs = (await this.hub.db.query<{ id: string; node_hello: NodeHello | null }>(
      `SELECT id, node_hello FROM devices WHERE revoked_at IS NULL ORDER BY created_at, id`,
    )).rows
    const onlineDevs = devs.filter((d) => this.hub.isOnline(d.id))
    if (onlineDevs.length === 0) return { botTargets: [] }

    const superCandidates: Array<{ deviceId: string; agentId: string; requireBotId?: boolean }> = []
    const botCandidates: Array<{ deviceId: string; agentId: string; sessionId?: string; requireBotId?: boolean }> = []
    let registrySuperTarget: { deviceId: string; agentId: string; sessionId: string } | undefined

    // Server-side Bot Registry is the authoritative routing table when populated:
    // supports both server-hosted DSH bots and local-mode (DSH or CLI/ACP) bots seamlessly.
    const suppressedByRegistry = new Set<string>()
    if (this.hub.botRegistry) {
      const regBots = await this.hub.botRegistry.listBots({ includeDeleted: false }).catch(() => [])
      const onlineDevMap = new Map(onlineDevs.map((d) => [d.id, d.node_hello]))
      for (const b of regBots) {
        if (b.status !== 'active' || b.executorKind === 'external-mcp') {
          suppressedByRegistry.add(b.id)
          continue
        }
        // Hold wakes safely pending while this Bot's executor circuit breaker is open (replayed after fallback/reset!).
        if (b.runtimeHealth === 'circuit_open' || b.circuitBreaker?.open === true) {
          suppressedByRegistry.add(b.id)
          continue
        }
        if (b.hostDeviceId && !this.hub.isOnline(b.hostDeviceId)) {
          // Bot is explicitly bound to a currently offline device; do not misroute to another host!
          suppressedByRegistry.add(b.id)
          continue
        }
        if (!b.hostDeviceId || !this.hub.isOnline(b.hostDeviceId)) continue
        const hello = onlineDevMap.get(b.hostDeviceId)
        const targetAgent = b.hostAgentId ?? b.id
        const decl = hello?.agents?.find((a) => a.id === targetAgent)
        const hostUnifiedWakes = hello?.agents?.some((a) => a.kind === 'super' && a.capabilities?.queue?.unifiedWakes === true) === true
        const supportsPushQueue = b.executorKind === 'dsh-builtin'
          ? (decl ? decl.capabilities?.queue?.unifiedWakes === true : hostUnifiedWakes)
          : (decl?.capabilities?.queue?.supported !== false && b.declaredCapabilities?.wakeTransport !== 'wake_poll')
        if (!supportsPushQueue) {
          suppressedByRegistry.add(b.id)
          continue
        }
        if (b.id === 'chief') {
          if (b.primarySessionId) {
            registrySuperTarget = { deviceId: b.hostDeviceId, agentId: targetAgent, sessionId: b.primarySessionId }
          } else {
            superCandidates.push({ deviceId: b.hostDeviceId, agentId: targetAgent, requireBotId: b.executorKind !== 'dsh-builtin' })
          }
        } else {
          botCandidates.push({
            deviceId: b.hostDeviceId,
            agentId: b.id,
            ...(b.primarySessionId ? { sessionId: b.primarySessionId } : {}),
            requireBotId: b.executorKind !== 'dsh-builtin',
          })
        }
      }
    }

    for (const dev of onlineDevs) {
      for (const ag of dev.node_hello?.agents ?? []) {
        if (ag.capabilities?.queue?.unifiedWakes !== true) continue
        const regId = ag.kind === 'super' ? 'chief' : ag.id
        if (suppressedByRegistry.has(regId)) continue
        if (ag.kind === 'super') superCandidates.push({ deviceId: dev.id, agentId: ag.id })
        else if (ag.kind === 'server-bot') botCandidates.push({ deviceId: dev.id, agentId: ag.id })
      }
    }
    if (!registrySuperTarget && superCandidates.length === 0 && botCandidates.length === 0) return { botTargets: [] }

    const onlineDeviceIds = [...new Set(onlineDevs.map((d) => d.id))]
    const [sessionsRes, botSessionsRes, projectBotsRes] = await Promise.all([
      this.hub.db.query<{ id: string; device_id: string; agent_id: string }>(
        `SELECT DISTINCT ON (device_id, agent_id) id, device_id, agent_id
           FROM sessions
          WHERE device_id = ANY($1::text[])
            AND bot_id IS NULL
            AND kind = 'normal'
            AND worker = false
            AND state <> 'archived'
          ORDER BY device_id, agent_id, created_at ASC, id ASC`,
        [onlineDeviceIds],
      ),
      this.hub.db.query<{ id: string; device_id: string; bot_id: string }>(
        `SELECT DISTINCT ON (device_id, bot_id) id, device_id, bot_id
           FROM sessions
          WHERE device_id = ANY($1::text[])
            AND bot_id IS NOT NULL
            AND kind = 'normal'
            AND worker = false
            AND state <> 'archived'
          ORDER BY device_id, bot_id, created_at ASC, id ASC`,
        [onlineDeviceIds],
      ),
      this.hub.db.query<{ id: string; device_id: string; agent_id: string }>(
        `SELECT s.id, s.device_id, p.bot_agent_id AS agent_id
           FROM projects p
           JOIN sessions s ON s.id = p.bot_session_id
          WHERE p.status <> 'archived'
            AND p.bot_agent_id IS NOT NULL
            AND p.bot_session_id IS NOT NULL
            AND s.device_id = ANY($1::text[])
            AND s.kind = 'normal'
            AND s.worker = false
            AND s.state <> 'archived'
          ORDER BY p.created_at ASC, p.id ASC`,
        [onlineDeviceIds],
      ),
    ])
    const byKey = new Map<string, string>()
    for (const s of sessionsRes.rows) byKey.set(`${s.device_id}\u0000${s.agent_id}`, s.id)
    const byBotKey = new Map<string, string>()
    for (const s of botSessionsRes.rows) byBotKey.set(`${s.device_id}\u0000${s.bot_id}`, s.id)
    // Authoritative `projects.bot_session_id` takes precedence for every active Managed Project Bot so
    // automatic wakes always land on the exact session opened by Desktop/Mobile & `project_dispatch`.
    const projectBotByKey = new Map<string, string>()
    for (const pb of projectBotsRes.rows) {
      const k = `${pb.device_id}\u0000${pb.agent_id}`
      if (!projectBotByKey.has(k)) projectBotByKey.set(k, pb.id)
    }

    let superTarget: { deviceId: string; agentId: string; sessionId: string } | undefined = registrySuperTarget
    if (!superTarget) {
      for (const cand of superCandidates) {
        const sid = byBotKey.get(`${cand.deviceId}\u0000chief`)
          ?? (cand.requireBotId ? undefined : byKey.get(`${cand.deviceId}\u0000${cand.agentId}`))
        if (sid !== undefined) {
          superTarget = { deviceId: cand.deviceId, agentId: cand.agentId, sessionId: sid }
          break
        }
      }
    }

    const botTargets: Array<{ deviceId: string; agentId: string; sessionId: string }> = []
    const seenBotAgents = new Set<string>()
    for (const cand of botCandidates) {
      if (seenBotAgents.has(cand.agentId)) continue
      const k = `${cand.deviceId}\u0000${cand.agentId}`
      const sid = cand.sessionId
        ?? projectBotByKey.get(k)
        ?? byBotKey.get(k)
        ?? (cand.requireBotId ? undefined : byKey.get(k))
      if (sid !== undefined) {
        seenBotAgents.add(cand.agentId)
        botTargets.push({ deviceId: cand.deviceId, agentId: cand.agentId, sessionId: sid })
      }
    }

    return { ...(superTarget ? { superTarget } : {}), botTargets }
  }

  private async drainOnce(): Promise<void> {
    if (this.stopped) return
    // Idle fast path: the 2 s fallback tick must not resolve every online target (devices, sessions, hello JSON)
    // when nothing is due. Enqueues still kick the dispatcher directly.
    if (!(await this.wakes.hasDue())) return
    const [targets, externalTargets] = await Promise.all([
      this.resolveOnlineTargets(),
      this.hub.externalBots ? this.hub.externalBots.listRoutineWebhookTargets().catch(() => []) : Promise.resolve([]),
    ])
    if (!targets.superTarget && targets.botTargets.length === 0 && externalTargets.length === 0) return

    const MAX_PER_DRAIN = 24
    let dispatched = 0

    while (dispatched < MAX_PER_DRAIN && !this.stopped) {
      let progressed = false

      if (targets.superTarget && this.hub.isOnline(targets.superTarget.deviceId)) {
        const wake = await this.wakes.claim({ targetAgentId: null, allowSessionBusy: true, orderBy: 'fifo' })
        if (wake) {
          progressed = true
          dispatched++
          if (COALESCABLE_CHIEF_WAKE_KINDS.has(wake.kind)) {
            const batch: WakeRow[] = [wake]
            while (batch.length < MAX_COALESCED_CHIEF_WAKES && dispatched < MAX_PER_DRAIN && !this.stopped) {
              const more = await this.wakes.claim({
                targetAgentId: null,
                allowSessionBusy: true,
                orderBy: 'fifo',
                onlyKinds: COALESCABLE_CHIEF_KINDS_ARRAY,
              })
              if (!more) break
              batch.push(more)
              dispatched++
            }
            if (batch.length > 1) {
              await this.deliverCoalescedChiefWakes(batch, targets.superTarget.sessionId)
            } else {
              await this.deliverWake(wake, targets.superTarget.sessionId)
            }
          } else {
            await this.deliverWake(wake, targets.superTarget.sessionId)
          }
        }
      }

      for (const bot of targets.botTargets) {
        if (dispatched >= MAX_PER_DRAIN || this.stopped) break
        if (!this.hub.isOnline(bot.deviceId)) continue
        const wake = await this.wakes.claim({ targetAgentId: bot.agentId, allowSessionBusy: true, orderBy: 'fifo' })
        if (wake) {
          progressed = true
          dispatched++
          await this.deliverWake(wake, bot.sessionId)
        }
      }

      // External Bot (Routine Webhook + Remote MCP) wake routing: serialized per Bot so sleeping executors
      // are never concurrently hammered; wake is ONLY acked after Remote MCP `external_task_complete`.
      if (this.hub.externalBots) {
        for (const ext of externalTargets) {
          if (dispatched >= MAX_PER_DRAIN || this.stopped) break
          if (await this.hub.externalBots.hasActiveJob(ext.botId)) continue
          const targetAgentId = ext.botId === 'chief' ? null : ext.botId
          const wake = await this.wakes.claim({ targetAgentId, allowSessionBusy: true, orderBy: 'fifo' })
          if (wake) {
            progressed = true
            dispatched++
            const job = await this.hub.externalBots.enqueueForWake(ext.botId, ext.sessionId, wake)
            if (!job) {
              await this.wakes.deferBusy(wake.id, 5_000)
            }
          }
        }
      }

      if (!progressed) break
    }
  }

  private async deliverWake(wake: WakeRow, sessionId: string): Promise<void> {
    const inputId = wakeInputId(wake.id)
    const clientMessageId = `wake:${String(wake.id)}`
    const preview = formatWakeQueuePreview(wake)
    const origin = { kind: 'automation' as const, source: wakeOriginSource(wake) }
    const shouldAppendSilentHint = wake.targetAgentId === null
      && (wake.kind === 'project_escalation' || wake.kind === 'turn_done' || wake.kind === 'user_turn_report' || wake.kind === 'bot_notice')
      && !wake.text.includes('[NO_REPLY]')
      && !(wake.kind === 'turn_done' && wake.text.includes('[收口提醒]'))
    const text = shouldAppendSilentHint
      ? `${wake.text}${CHIEF_SILENT_ABSORB_HINT}`.slice(0, 24_000)
      : wake.text
    try {
      const res = await this.hub.deliver(sessionId, {
        text,
        when: 'after_turn',
        inputId,
        clientMessageId,
        origin,
        preview,
        ...(wake.hidden ? { hidden: true } : {}),
      })
      if (res.landed === 'prompt' || res.landed === 'queue') {
        const acked = await this.wakes.ack(wake.id, true)
        if (acked) await notifyForAckedWake(this.hub, acked)
        return
      }
      if (res.code === 'queue_full' || res.code === 'busy') {
        await this.wakes.deferBusy(wake.id, 5_000)
        return
      }
      await this.wakes.ack(wake.id, false, res.reason ?? res.code ?? 'delivery_rejected')
    } catch (err) {
      const code = err instanceof ProtocolError ? err.code : undefined
      const detailsCode = err instanceof ProtocolError && err.details && typeof err.details === 'object'
        ? (err.details as Record<string, unknown>)['code']
        : undefined
      if (code === 'E_DEVICE_OFFLINE' || code === 'E_BOT_CIRCUIT_OPEN' || detailsCode === 'queue_full') {
        await this.wakes.deferBusy(wake.id, 5_000)
        return
      }
      const reason = err instanceof Error ? err.message : String(err)
      if (code === 'E_AGENT_UNAVAILABLE' && wake.attempts <= 2) {
        const delayMs = wake.attempts <= 1 ? 5_000 : 15_000
        this.log.warn({ wakeId: wake.id, kind: wake.kind, sessionId, code, attempts: wake.attempts, delayMs, err: reason }, 'transient executor unavailable; deferring wake retry')
        await this.wakes.deferRetry(wake.id, delayMs, reason)
        return
      }
      this.log.warn({ wakeId: wake.id, kind: wake.kind, sessionId, code, err: reason }, 'wake delivery to session queue failed')
      await this.wakes.ack(wake.id, false, reason)
    }
  }

  private async deliverCoalescedChiefWakes(batch: WakeRow[], sessionId: string): Promise<void> {
    const ids = batch.map((w) => w.id)
    const inputId = wakeBatchInputId(ids)
    const clientMessageId = `wake-batch:${ids.join(',')}`.slice(0, 120)
    const distinctKinds = [...new Set(batch.map((w) => w.kind))]
    const originSource = distinctKinds.length === 1 ? wakeOriginSource(batch[0]!) : 'wake:coordination_batch'
    const origin = { kind: 'automation' as const, source: originSource }
    const header = `[后台协作汇总（共 ${String(batch.length)} 条）]\n以下 ${String(batch.length)} 条后台协作事件已合并送达，请一次性综合处理，切勿逐条重复回复用户：`
    const hasActionableReviewWake = batch.some(
      (w) => w.kind === 'task_review'
        || w.kind === 'acceptance_decided'
        || (w.kind === 'turn_done' && w.text.includes('[收口提醒]')),
    )
    const silentTail = hasActionableReviewWake ? '' : CHIEF_SILENT_ABSORB_HINT
    const budgetPerItem = Math.max(400, Math.floor((22_500 - header.length - silentTail.length) / batch.length))
    const sections = batch.map((w, idx) => {
      const label = QUIET_KIND_LABELS[w.kind] ?? w.kind
      const body = w.text.length > budgetPerItem ? `${w.text.slice(0, Math.max(120, budgetPerItem - 1)).trimEnd()}…` : w.text
      return `### ${String(idx + 1)}. 【${label}】\n${body}`
    })
    const text = `${header}\n\n${sections.join('\n\n')}${silentTail}`.slice(0, 24_000)
    const previews = batch.map((w) => formatWakeQueuePreview(w)).filter(Boolean)
    const preview = `后台协作汇总（${String(batch.length)} 条）：${previews.slice(0, 2).join('；')}`.slice(0, 180)
    const allHidden = batch.every((w) => w.hidden === true)

    try {
      const res = await this.hub.deliver(sessionId, {
        text,
        when: 'after_turn',
        inputId,
        clientMessageId,
        origin,
        preview,
        ...(allHidden ? { hidden: true } : {}),
      })
      if (res.landed === 'prompt' || res.landed === 'queue') {
        const ackedList: WakeRow[] = []
        for (const w of batch) {
          const acked = await this.wakes.ack(w.id, true)
          if (acked) ackedList.push(acked)
        }
        // Emit at most ONE consolidated notification for the whole coalesced batch (highest priority first).
        const notifiable = ackedList
          .filter((w) => w.targetAgentId === null && NOTIFY_KINDS.has(w.kind))
          .sort((a, b) => b.priority - a.priority || b.id - a.id)
        if (notifiable.length === 1) {
          await notifyForAckedWake(this.hub, notifiable[0]!)
        } else if (notifiable.length > 1 && this.hub.notifications) {
          const top = notifiable[0]!
          const summaryBody = notifiable.slice(0, 3).map((w) => formatWakeQueuePreview(w)).join('；')
          await this.hub.notifications.create({
            kind: top.kind,
            title: `后台协作汇总（${String(notifiable.length)} 条）`,
            body: summaryBody.slice(0, 240),
            ref: 'se_chief',
            priority: top.priority,
            agentId: 'chief',
          }).catch(() => undefined)
        }
        return
      }
      if (res.code === 'queue_full' || res.code === 'busy') {
        for (const w of batch) await this.wakes.deferBusy(w.id, 5_000)
        return
      }
      for (const w of batch) await this.wakes.ack(w.id, false, res.reason ?? res.code ?? 'delivery_rejected')
    } catch (err) {
      const code = err instanceof ProtocolError ? err.code : undefined
      const detailsCode = err instanceof ProtocolError && err.details && typeof err.details === 'object'
        ? (err.details as Record<string, unknown>)['code']
        : undefined
      if (code === 'E_DEVICE_OFFLINE' || code === 'E_BOT_CIRCUIT_OPEN' || detailsCode === 'queue_full') {
        for (const w of batch) await this.wakes.deferBusy(w.id, 5_000)
        return
      }
      const reason = err instanceof Error ? err.message : String(err)
      if (code === 'E_AGENT_UNAVAILABLE' && batch.every((w) => w.attempts <= 2)) {
        for (const w of batch) {
          await this.wakes.deferRetry(w.id, w.attempts <= 1 ? 5_000 : 15_000, reason)
        }
        return
      }
      this.log.warn({ wakeIds: ids, sessionId, code, err: reason }, 'coalesced wake delivery to session queue failed')
      for (const w of batch) await this.wakes.ack(w.id, false, reason)
    }
  }
}
