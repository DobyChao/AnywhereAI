/** Core-side proactive scheduler (P0-3): scans reminders and due/overdue Markdown todos, enqueues durable wakes. */
import { isTemplatePlaceholderText, parseTodos, parseEvents, projectDirOf, type CalEvent } from '@anywhereai/docs'
import type { Db } from '../db/pool.ts'
import type { Log } from '../util/logger.ts'
import type { ChiefWakes } from './wakes.ts'
import type { Reminders } from '../reminders/service.ts'
import type { DailyDigest } from '../digest/daily.ts'
import type { NightlyMemoryDistiller } from '../digest/memory-distill.ts'
import type { ProactivitySettings } from './proactivity.ts'
import type { Rules } from './rules.ts'
import type { WatchersService } from './watchers.ts'
import type { PeriodicReportRunner } from '../reports/runner.ts'
import type { PushService } from '../push/service.ts'
import type { Notifications } from '../notifications/service.ts'
import { sweepStaleAcceptances } from '../proposals/service.ts'
import { isLastDayOfMonth, isoWeekKey, localParts, localDayStart, monthKey } from '../digest/daily.ts'
import { fmValue } from '../docs/module.ts'
import { AGENT_VISIBLE_DOC_SQL } from '../docs/query.ts'
import { sessionNotChiefSql } from '../bots/session-identity.ts'

export interface LinkedCalendarDoc {
  path: string
  kind: 'project' | 'person' | 'doc'
  title: string
  summary?: string
  nextStep?: string
  openTodos?: string[]
}

const stripFm = (body: string): string => {
  if (!body.startsWith('---')) return body
  const end = body.indexOf('\n---', 3)
  if (end < 0) return body
  const nl = body.indexOf('\n', end + 4)
  return nl < 0 ? '' : body.slice(nl + 1)
}

const cleanBrief = (raw: string, max = 120): string => {
  const s = raw
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
    .replace(/\[\[([^\]]+)\]\]/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
  return s.length <= max ? s : s.slice(0, max - 1) + '…'
}

const docTitle = (path: string, body: string): string => {
  const h1 = /^#\s+(.+)$/m.exec(body)?.[1]?.trim()
  if (h1) return cleanBrief(h1, 80)
  const fm = fmValue(body, 'title')
  if (fm) return cleanBrief(fm, 80)
  return path.split('/').pop() ?? path
}

const docSummary = (body: string): string | undefined => {
  for (const k of ['summary', 'description', 'goal', 'role', 'focus']) {
    const v = fmValue(body, k)
    if (v) {
      const c = cleanBrief(v, 120)
      if (c && !isTemplatePlaceholderText(c)) return c
    }
  }
  const content = stripFm(body)
  let inFence = false
  for (const raw of content.split(/\r?\n/)) {
    const t = raw.trim()
    if (/^`{3,}/.test(t)) { inFence = !inFence; continue }
    if (inFence || !t || t.startsWith('#') || t.startsWith('---') || t.startsWith('|') || t.startsWith('<!--') || t.startsWith('>')) continue
    if (/^[-*]\s+\[[ xX]\]\s+/.test(t)) continue
    const c = cleanBrief(t.replace(/^[-*]\s+/, ''), 120)
    if (c.length >= 4 && !isTemplatePlaceholderText(c)) return c
  }
  return undefined
}

const docNextStep = (body: string): string | undefined => {
  const content = stripFm(body)
  let inNext = false
  let inFence = false
  for (const raw of content.split(/\r?\n/)) {
    const t = raw.trim()
    if (/^`{3,}/.test(t)) { inFence = !inFence; continue }
    if (inFence) continue
    const hm = /^##\s+(.+)$/.exec(t)
    if (hm) {
      const h = cleanBrief(hm[1] ?? '', 40).toLowerCase()
      inNext = h === '下一步' || h === 'next steps' || h === '当前下一步'
      continue
    }
    if (!inNext || !t || t.startsWith('#') || t.startsWith('<!--') || t.startsWith('---') || t.startsWith('>')) continue
    const c = cleanBrief(t.replace(/^[-*+]\s*(\[[ xX]\]\s*)?/, '').replace(/^\d+[.)、]\s*/, ''), 120)
    if (c.length >= 2 && !isTemplatePlaceholderText(c)) return c
  }
  return undefined
}

function resolveCalendarLinkedDocs(ev: CalEvent, docs: Array<{ path: string; body: string }>): LinkedCalendarDoc[] {
  const matched = new Map<string, { path: string; body: string; kind: 'project' | 'person' | 'doc' }>()
  const addDoc = (d: { path: string; body: string }, kind: 'project' | 'person' | 'doc') => {
    if (matched.size >= 4 || matched.has(d.path)) return
    matched.set(d.path, { ...d, kind })
  }

  const wikilinks = [...ev.title.matchAll(/\[\[([^\]|#]+)(?:#[^\]|]+)?(?:\|[^\]]+)?\]\]/g)].map((m) => m[1]!.trim())

  if (ev.project) {
    const rawP = ev.project.trim()
    const needle = rawP.toLowerCase()
    const exact = docs.find((d) => d.path === `projects/${rawP}/index` || d.path === `projects/${rawP}` || d.path.toLowerCase() === needle)
    if (exact) addDoc(exact, 'project')
    else {
      const hit = docs.find((d) => {
        if (!d.path.startsWith('projects/')) return false
        const slug = (projectDirOf(d.path).split('/').pop() ?? '').toLowerCase()
        const t = docTitle(d.path, d.body).toLowerCase()
        const s = (fmValue(d.body, 'summary') ?? '').toLowerCase()
        return slug === needle || t === needle || t.includes(needle) || s.includes(needle)
      })
      if (hit) addDoc(hit, 'project')
    }
  }
  for (const wl of wikilinks) {
    if (wl.startsWith('projects/')) {
      const hit = docs.find((d) => d.path === wl)
      if (hit) addDoc(hit, 'project')
    }
  }

  for (const person of ev.people ?? []) {
    const needle = person.trim().toLowerCase()
    if (!needle) continue
    const exact = docs.find((d) => d.path === `people/${person.trim()}` || d.path.toLowerCase() === `people/${needle}`)
    if (exact) addDoc(exact, 'person')
    else {
      const hit = docs.find((d) => {
        if (!d.path.startsWith('people/')) return false
        const slug = (d.path.split('/').pop() ?? '').toLowerCase()
        const t = docTitle(d.path, d.body).toLowerCase()
        return slug === needle || t === needle || t.includes(needle)
      })
      if (hit) addDoc(hit, 'person')
    }
  }
  for (const wl of wikilinks) {
    if (wl.startsWith('people/')) {
      const hit = docs.find((d) => d.path === wl)
      if (hit) addDoc(hit, 'person')
    }
  }

  const out: LinkedCalendarDoc[] = []
  for (const m of matched.values()) {
    const title = docTitle(m.path, m.body)
    const summary = docSummary(m.body)
    const nextStep = m.kind === 'project' ? docNextStep(m.body) : undefined
    const openTodos = parseTodos(m.path, m.body).filter((t) => !t.done).slice(0, 3).map((t) => cleanBrief(t.text, 100))
    out.push({
      path: m.path,
      kind: m.kind,
      title,
      ...(summary ? { summary } : {}),
      ...(nextStep ? { nextStep } : {}),
      ...(openTodos.length > 0 ? { openTodos } : {}),
    })
  }
  return out
}

export class ProactiveScheduler {
  private timer: ReturnType<typeof setInterval> | undefined
  private busy = false
  private inflight: Promise<void> | undefined
  private pendingRerun = false
  private stopped = false
  private readonly db: Db
  private readonly log: Log
  private readonly wakes: ChiefWakes
  private readonly reminders: Reminders | undefined
  private readonly daily: DailyDigest | undefined
  private readonly policy: ProactivitySettings | undefined
  private readonly rules: Rules | undefined
  private readonly watchers: WatchersService | undefined
  private readonly reports: PeriodicReportRunner | undefined
  private readonly memoryDistiller: NightlyMemoryDistiller | undefined
  private readonly push: PushService | undefined
  private readonly notifications: Notifications | undefined
  private readonly enqueueManagedDailyDigest: (() => Promise<boolean>) | undefined
  private readonly drainExpiredHumanLeases: ((now: number) => Promise<number>) | undefined
  private readonly now: () => number
  private readonly calendarDocCache = new Map<string, { revision: number; events: CalEvent[] }>()
  private lastTodoDigestDay: string | undefined
  constructor(o: { db: Db; log: Log; wakes: ChiefWakes; reminders?: Reminders; daily?: DailyDigest; policy?: ProactivitySettings; rules?: Rules; watchers?: WatchersService; reports?: PeriodicReportRunner; memoryDistiller?: NightlyMemoryDistiller; push?: PushService; notifications?: Notifications; enqueueManagedDailyDigest?: () => Promise<boolean>; drainExpiredHumanLeases?: (now: number) => Promise<number>; now?: () => number }) {
    this.db = o.db; this.log = o.log; this.wakes = o.wakes; this.reminders = o.reminders; this.daily = o.daily; this.policy = o.policy; this.rules = o.rules; this.watchers = o.watchers; this.reports = o.reports; this.memoryDistiller = o.memoryDistiller; this.push = o.push; this.notifications = o.notifications; this.enqueueManagedDailyDigest = o.enqueueManagedDailyDigest; this.drainExpiredHumanLeases = o.drainExpiredHumanLeases; this.now = o.now ?? Date.now
  }

  start(): void {
    if (this.timer !== undefined) return
    this.stopped = false
    this.timer = setInterval(() => {
      if (this.busy) return
      void this.tick().catch((err: unknown) => this.log.warn({ err: (err as Error).message }, 'proactive tick failed'))
    }, 30_000)
    this.timer.unref?.()
    void this.tick().catch(() => undefined)
  }
  stop(): void { this.stopped = true; this.pendingRerun = false; if (this.timer !== undefined) { clearInterval(this.timer); this.timer = undefined } }

  /** Idempotent: dedupe keys make repeated ticks harmless; explicit calls while busy coalesce into one follow-up pass. */
  async tick(): Promise<void> {
    if (this.stopped) return
    if (this.inflight) {
      this.pendingRerun = true
      await this.inflight
      return
    }
    const loop = (async () => {
      this.busy = true
      try {
        do {
          this.pendingRerun = false
          await this.runOnce()
        } while (this.pendingRerun && !this.stopped)
      } finally {
        this.busy = false
        this.inflight = undefined
      }
    })()
    this.inflight = loop
    await loop
  }

  private async runOnce(): Promise<void> {
    if (this.stopped) return
    const settings = await this.policy?.get()
      if (this.stopped) return
      const tz = settings?.timezone ?? (await this.daily?.get())?.timezone ?? 'Asia/Shanghai'
      if (this.stopped) return
      const now = this.now()
      const today = localParts(now, tz).date
      await this.wakes.flushQuietQueue(now)
      await this.push?.flushQuietQueue(now)
      if (this.stopped) return
      await this.remindersTick()
      if (this.stopped) return
      await this.todosTick(today, tz, settings)
      if (this.stopped) return
      await this.calendarTick(tz, settings)
      if (this.stopped) return
      await this.approvalTick(settings)
      if (this.stopped) return
      await sweepStaleAcceptances(
        {
          db: this.db,
          ...(this.notifications ? { notifications: this.notifications } : {}),
          ...(this.push ? { push: this.push } : {}),
          ...(this.policy ? { proactivity: this.policy } : {}),
          log: this.log,
        },
        this.now(),
      )
      if (this.stopped) return
      if (this.drainExpiredHumanLeases) {
        await this.drainExpiredHumanLeases(this.now()).catch((err: unknown) => {
          this.log.warn({ err: (err as Error).message }, 'drainExpiredHumanLeases failed')
        })
      }
      if (this.stopped) return
      await this.taskStallTick(settings)
      if (this.stopped) return
      await this.rhythmsTick(today, tz, settings)
      if (this.stopped) return
      if (this.reports) await this.reports.sweep(this.now())
      if (this.stopped) return
      if (this.rules) {
        for (const a of await this.rules.fireDue(this.now(), tz, { lookbackMs: 120_000 })) {
          await this.wakes.enqueue({ ...a, hidden: true })
          if (a.payload.actionKind !== 'ignore' && !a.targetAgentId) {
            this.push?.dispatchAsync({
              payload: {
                title: `定时提醒：${a.payload.ruleName}`.slice(0, 120),
                body: a.text.slice(0, 180),
                kind: 'reminder_due',
                tag: `rule:${a.payload.ruleId}`,
                url: '#/chat',
                priority: a.priority,
                ts: this.now(),
              },
              dedupeKey: `push:${a.dedupeKey}`,
              urgency: a.priority >= 80 ? 'high' : 'normal',
            })
          }
        }
      }
      if (this.stopped) return
      if (this.watchers) {
        await this.watchers.tick().catch((err: unknown) => {
          this.log.warn({ err: err instanceof Error ? err.message : String(err) }, 'watchers tick failed')
        })
      }
  }

  private async remindersTick(): Promise<void> {
    if (!this.reminders) return
    const now = this.now()
    const batchSize = 50
    let cursorDueAt: number | undefined
    let cursorId: string | undefined
    for (let page = 0; page < 40 && !this.stopped; page++) {
      const rows = (
        cursorDueAt === undefined
          ? await this.db.query<{ id: string; title: string; body: string; due_at: string | number; agent_id: string | null }>(
              `SELECT r.id, r.title, r.body, r.due_at, r.agent_id
                 FROM reminders r
                WHERE r.status = 'pending' AND r.due_at <= $1
                  AND NOT EXISTS (SELECT 1 FROM chief_wakes w WHERE w.dedupe_key = 'reminder:' || r.id)
                ORDER BY r.due_at ASC, r.id ASC
                LIMIT $2`,
              [now, batchSize],
            )
          : await this.db.query<{ id: string; title: string; body: string; due_at: string | number; agent_id: string | null }>(
              `SELECT r.id, r.title, r.body, r.due_at, r.agent_id
                 FROM reminders r
                WHERE r.status = 'pending' AND r.due_at <= $1
                  AND (r.due_at > $2 OR (r.due_at = $2 AND r.id > $3))
                  AND NOT EXISTS (SELECT 1 FROM chief_wakes w WHERE w.dedupe_key = 'reminder:' || r.id)
                ORDER BY r.due_at ASC, r.id ASC
                LIMIT $4`,
              [now, cursorDueAt, cursorId, batchSize],
            )
      ).rows
      if (rows.length === 0) break
      for (const row of rows) {
        const dueAt = Number(row.due_at)
        const targetAgentId = row.agent_id && row.agent_id.trim() !== '' && row.agent_id !== 'chief' ? row.agent_id : null
        await this.wakes.enqueue({
          kind: 'reminder_due', priority: 85, dedupeKey: `reminder:${row.id}`, hidden: true,
          ...(targetAgentId ? { targetAgentId } : {}),
          expiresAt: Math.max(this.now(), dueAt) + 2 * 3_600_000,
          text: `提醒到期：${row.title}${row.body ? `｜${row.body}` : ''}。请用自然简洁的一两句话直接提醒用户，不要在回复中出现内部编号或系统说明。`,
          payload: { reminderId: row.id, title: row.title, body: row.body || null, dueAt, ...(targetAgentId ? { targetAgentId } : {}) },
        })
        if (!targetAgentId) {
          this.push?.dispatchAsync({
            payload: {
              title: `提醒到期：${row.title}`.slice(0, 120),
              body: (row.body || row.title).slice(0, 180),
              kind: 'reminder_due',
              tag: `rem:${row.id}`,
              url: '#/today',
              priority: 85,
              ts: this.now(),
            },
            dedupeKey: `push:rem:${row.id}`,
            urgency: 'high',
          })
        }
      }
      if (rows.length < batchSize) break
      const last = rows[rows.length - 1]!
      cursorDueAt = Number(last.due_at)
      cursorId = last.id
    }
  }

  /** P1-5: morning/daily/weekly/monthly periodic reports (worker sessions when enabled, else Chief wake fallback). */
  private async rhythmsTick(today: string, tz: string, settings?: import('./proactivity.ts').ProactivityData): Promise<void> {
    if (settings?.enabled === false) return
    const now = this.now()
    const p = localParts(now, tz)
    const mins = Number(p.time.slice(0, 2)) * 60 + Number(p.time.slice(3, 5))
    const briefs = settings?.briefs ?? {}
    const due = (time: string, window = 180): boolean => {
      const m = /^(\d{1,2}):(\d{2})$/.exec(time.trim())
      if (!m) return false
      const h = Number(m[1]), min = Number(m[2])
      if (h < 0 || h > 23 || min < 0 || min > 59) return false
      const at = h * 60 + min
      return mins >= at && mins <= at + window
    }
    const useWorkers = this.reports?.enabled === true

    const morning = briefs.morning
    if (morning?.enabled !== false && due(morning?.time ?? '08:30')) {
      if (useWorkers && this.reports) {
        await this.reports.dispatchReport({ reportKind: 'morning_brief', date: today, timezone: tz, dedupeKey: `morning_brief:${today}` })
      } else {
        await this.wakes.enqueue({ kind: 'morning_brief', priority: 65, hidden: true, dedupeKey: `brief:${today}:morning`, expiresAt: now + 4 * 3_600_000,
          text: `早间简报（系统定时任务，不是用户的话）：请用原生 read 读取 journal/AGENTS.md、今天和昨天的日记、inbox/tasks（如需要可顺手看一眼 life/health），然后给用户发一份今天（${today}）的早间消息（约 220–360 字）。请保持温润贴心、清爽得体的个人助理口吻：以“早上好。”自然开场，结合星期和昨天忙累情况轻声关心一句（句句有清楚的“你”和“我”，不要用过于随意的口语如“早呀”“活儿”，不要 AI 黑话、破折号、分号或鸡汤套话）。接着用 2–3 条简洁分点只讲今天最要紧的到期、逾期或日程事项，不急的事顺手说一句我帮你记着、今天先不用操心，最后温和实在地收尾。若今天没有到期任务或日程，用 130–210 字轻松交代并祝好好休息，不要硬凑提问。**不要修改任何文档，尤其不要写 journal/日记**。你的回复就是简报本身，用户会直接阅读，不要加“已完成早间简报”这类过程汇报，也不要在正文写内部路径或编号。`,
          payload: { date: today, timezone: tz } })
      }
    }

    // Daily digest: routed into the daily report worker session when enabled & available, else into Chief's unified wake queue.
    // (The legacy overlapping `evening_brief` schedule is retired; `daily_digest` is the sole evening summary.)
    if (this.daily) {
      const ds = await this.daily.get()
      if (ds.enabled) {
        const dLocal = localParts(now, ds.timezone)
        if (dLocal.date !== ds.lastRunDate && dLocal.time >= ds.localTime) {
          if (useWorkers && this.reports && await this.reports.isAvailable()) {
            const claimed = await this.daily.claimDueDate()
            if (claimed) {
              await this.reports.dispatchReport({
                reportKind: 'daily_digest',
                date: claimed.date,
                timezone: claimed.timezone,
                dedupeKey: `daily_digest:${claimed.date}`,
              })
            }
          } else if (this.enqueueManagedDailyDigest) {
            await this.enqueueManagedDailyDigest()
          }
        }
      }
    }

    // Nightly low-cost memory distillation & expiry cleanup (runs once per local day, 15 min after daily digest time).
    if (this.memoryDistiller) {
      const ds = this.daily ? await this.daily.get().catch(() => null) : null
      const mTz = ds?.timezone || tz
      const baseTime = ds?.localTime || '23:00'
      const m = /^(\d{2}):(\d{2})$/.exec(baseTime)
      const baseMins = m ? Number(m[1]) * 60 + Number(m[2]) : 23 * 60
      const targetMins = Math.min(23 * 60 + 55, baseMins + 15)
      const targetTime = `${String(Math.floor(targetMins / 60)).padStart(2, '0')}:${String(targetMins % 60).padStart(2, '0')}`
      const mLocal = localParts(now, mTz)
      if (mLocal.time >= targetTime) {
        const claimed = await this.memoryDistiller.claimDueDate(mLocal.date).catch(() => false)
        if (claimed) {
          await this.memoryDistiller.runForDate({ date: mLocal.date, timezone: mTz }).catch((err: unknown) => {
            this.log.warn({ err: err instanceof Error ? err.message : String(err), date: mLocal.date }, 'nightly memory distill failed')
          })
        }
      }
    }

    const weekly = briefs.weekly
    const weekday = weekly?.weekday ?? 0
    const dow = new Date(`${today}T00:00:00Z`).getUTCDay()
    if (weekly?.enabled !== false && dow === weekday && due(weekly?.time ?? '20:00')) {
      const wk = isoWeekKey(today)
      if (useWorkers && this.reports) {
        await this.reports.dispatchReport({ reportKind: 'weekly_review', date: today, timezone: tz, dedupeKey: `weekly_review:${wk}` })
      } else {
        await this.wakes.enqueue({ kind: 'weekly_review', priority: 65, hidden: true, dedupeKey: `brief:${today}:weekly`, expiresAt: now + 6 * 3_600_000,
          text: `周复盘（系统定时任务，不是用户的话）：请先用原生 read 完整读取根 AGENTS.md、journal/AGENTS.md、本周日记和任务文档，按指南生成一份本周复盘（type: review-week，含「本周推进 / 卡点与教训 / 下周主线」，保留用户原文）。完成后用三到五句结构清晰的话总结本周主线、关键进展和下周重点，引用复盘文档时可用 [[路径|文档标题]] 方便用户直达，不要写裸文件路径。`,
          payload: { date: today, timezone: tz, periodKey: wk } })
      }
    }

    const monthly = briefs.monthly
    const dom = monthly?.dayOfMonth ?? 'last'
    const dayNum = Number(today.slice(8, 10))
    const isMonthlyDay = dom === 'last' ? isLastDayOfMonth(today) : dayNum === dom
    if (monthly?.enabled !== false && isMonthlyDay && due(monthly?.time ?? '20:30')) {
      const ym = monthKey(today)
      if (useWorkers && this.reports) {
        await this.reports.dispatchReport({ reportKind: 'monthly_review', date: today, timezone: tz, dedupeKey: `monthly_review:${ym}` })
      } else {
        await this.wakes.enqueue({ kind: 'monthly_review', priority: 65, hidden: true, dedupeKey: `brief:${ym}:monthly`, expiresAt: now + 8 * 3_600_000,
          text: `月复盘（系统定时任务，不是用户的话）：请先用原生 read 读取根 AGENTS.md、journal/AGENTS.md、本月周复盘与关键项目文档，生成本月（${ym}）复盘文档（type: review-month），总结本月核心成果、项目演进、关键洞察与下月重点，完成后用简洁清晰的结构（约 400–800 字，一屏可读）向用户总结核心成果与下月重点，细节留在复盘文档中并用 [[路径|标题]] 链接。`,
          payload: { date: today, timezone: tz, periodKey: ym } })
      }
    }
  }

  /** P1-4: a session waiting for an answer for > 10 minutes gets one (cooldown-bounded) wake.
   * Human-blocking approvals intentionally stay on Chief (`targetAgentId: null`) so they always penetrate folding. */
  private async approvalTick(settings?: import('./proactivity.ts').ProactivityData): Promise<void> {
    if (settings?.enabled === false) return
    const now = this.now()
    const cutoff = now - 10 * 60_000
    const staleLimit = now - 7 * 86_400_000
    const rows = (await this.db.query<{ id: string; title: string | null; privacy: string; last_at: number; project_id: string | null; project_name: string | null }>(
      `SELECT s.id, s.title, s.privacy, s.last_at, s.project_id, p.name AS project_name
         FROM sessions s
         LEFT JOIN projects p ON p.id = s.project_id AND p.status <> 'archived'
        WHERE s.state='waiting_user' AND s.kind='normal' AND ${sessionNotChiefSql('s')} AND s.worker=false
          AND s.last_at < $1 AND s.last_at > $2
        LIMIT 20`, [cutoff, staleLimit])).rows
    for (const r of rows) {
      const projTag = r.privacy === 'normal' && r.project_name ? `（项目「${r.project_name}」）` : ''
      const label = r.privacy === 'normal' && r.title ? `「${r.title}」${projTag}` : '一个会话'
      await this.wakes.enqueue({
        kind: 'approval_waiting', priority: 60, hidden: true,
        dedupeKey: `approval-timeout:${r.id}:${Number(r.last_at)}`,
        expiresAt: now + 4 * 3_600_000,
        text: `会话${label}已等待用户回复超过 10 分钟，请简明扼要地提醒用户需要确认的事项，或询问是否取消；不要在回复中暴露内部会话编号。`,
        payload: {
          sessionId: r.id,
          title: r.privacy === 'normal' ? (r.title ?? null) : null,
          ...(r.project_id ? { projectId: r.project_id } : {}),
          ...(r.privacy === 'normal' && r.project_name ? { projectName: r.project_name } : {}),
          timeout: true,
          waitingSince: Number(r.last_at),
        },
      })
    }
  }

  /** P1-3: running tasks with no update for > 4h get a follow-up wake (one per hour bucket).
   * Managed Project tasks fold to the owning Project Bot unless the Project Bot's own session is stalled > 4h. */
  private async taskStallTick(settings?: import('./proactivity.ts').ProactivityData): Promise<void> {
    if (settings?.enabled === false) return
    const now = this.now()
    const cutoff = now - 4 * 3_600_000
    const rows = (await this.db.query<{ id: string; title: string; state: string; updated_at: number; session_ids: string[] | null }>(
      `SELECT id,title,state,updated_at,session_ids FROM tasks WHERE origin IN ('chief','bot') AND state IN ('running','waiting_user','waiting_device') AND updated_at < $1 LIMIT 20`, [cutoff])).rows
    for (const t of rows) {
      const bucket = Math.floor(Number(t.updated_at) / 3_600_000)
      let targetAgentId: string | undefined
      let projectId: string | undefined
      const sids = Array.isArray(t.session_ids) ? t.session_ids.filter((x): x is string => typeof x === 'string') : []
      if (sids.length > 0) {
        const projHit = (await this.db.query<{
          project_id: string; bot_agent_id: string | null; bot_session_id: string | null; bot_last_at: number | null; bot_state: string | null
        }>(
          `SELECT p.id AS project_id, p.bot_agent_id, p.bot_session_id, bs.last_at AS bot_last_at, bs.state AS bot_state
             FROM sessions s
             JOIN projects p ON p.id = s.project_id AND p.status <> 'archived' AND p.bot_agent_id IS NOT NULL
             LEFT JOIN sessions bs ON bs.id = p.bot_session_id
            WHERE s.id = ANY($1::text[]) AND s.id <> COALESCE(p.bot_session_id, '')
            ORDER BY s.last_at DESC LIMIT 1`,
          [sids],
        )).rows[0]
        if (projHit?.bot_agent_id) {
          projectId = projHit.project_id
          const botItselfStalled = projHit.bot_state === 'running' && projHit.bot_last_at !== null && Number(projHit.bot_last_at) < cutoff
          if (!botItselfStalled) targetAgentId = projHit.bot_agent_id
        }
      }
      await this.wakes.enqueue({
        kind: 'task_stall', priority: 55, hidden: true,
        dedupeKey: `task-stall:${t.id}:${bucket}`,
        expiresAt: now + 6 * 3_600_000,
        ...(targetAgentId ? { targetAgentId } : {}),
        text: `任务「${t.title}」（内部编号 ${t.id}，仅供工具查询，回复用户时勿提及）已超过 4 小时没有进展，请检查对应会话进展并决定是否追问执行 Agent 或提醒用户调整安排。`,
        payload: { taskId: t.id, title: t.title, state: t.state, updatedAt: Number(t.updated_at), ...(projectId ? { projectId } : {}) },
      })
    }
  }

  private async calendarTick(tz: string, settings?: import('./proactivity.ts').ProactivityData): Promise<void> {
    const now = this.now()
    // Fetch only lightweight (path, revision) headers every 30s; only read full bodies for docs whose revision changed.
    const metaRows = (await this.db.query<{ path: string; revision: number }>(
      `SELECT path, revision FROM documents WHERE (body LIKE '%<!-- event:%' OR body LIKE '%@event%' OR path LIKE 'calendar/%') AND ${AGENT_VISIBLE_DOC_SQL} ORDER BY updated_at DESC LIMIT 300`)).rows
    const livePaths = new Set<string>()
    const stalePaths: string[] = []
    for (const r of metaRows) {
      livePaths.add(r.path)
      const cached = this.calendarDocCache.get(r.path)
      if (!cached || cached.revision !== r.revision) stalePaths.push(r.path)
    }
    for (const k of this.calendarDocCache.keys()) {
      if (!livePaths.has(k)) this.calendarDocCache.delete(k)
    }
    if (stalePaths.length > 0) {
      const fresh = (await this.db.query<{ path: string; revision: number; body: string }>(
        `SELECT path, revision, body FROM documents WHERE path = ANY($1::text[]) AND ${AGENT_VISIBLE_DOC_SQL}`,
        [stalePaths],
      )).rows
      for (const d of fresh) {
        this.calendarDocCache.set(d.path, { revision: d.revision, events: parseEvents(d.path, d.body) })
      }
      while (this.calendarDocCache.size > 500) {
        const oldest = this.calendarDocCache.keys().next().value
        if (oldest === undefined) break
        this.calendarDocCache.delete(oldest)
      }
    }
    let contextDocs: Array<{ path: string; body: string }> | undefined
    for (const r of metaRows) {
      const events = this.calendarDocCache.get(r.path)?.events
      if (!events || events.length === 0) continue
      for (const ev of events) {
        if (ev.status === 'cancelled') continue
        if (ev.allDay) continue
        const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})/.exec(ev.start)
        if (m === null) continue
        const start = localDayStart(m[1]!, tz) + Number(m[2]) * 3_600_000 + Number(m[3]) * 60_000
        const minutes = Math.round((start - now) / 60_000)
        const lead = Math.max(1, settings?.kinds['calendar_soon']?.leadMin ?? 15)
        if (minutes < 0 || minutes > lead) continue
        if (contextDocs === undefined) {
          contextDocs = (await this.db.query<{ path: string; body: string }>(
            `SELECT path, body FROM documents WHERE (path LIKE 'projects/%' OR path LIKE 'people/%') AND ${AGENT_VISIBLE_DOC_SQL} ORDER BY updated_at DESC LIMIT 300`,
          )).rows
        }
        const linkedDocs = resolveCalendarLinkedDocs(ev, contextDocs)
        const peopleStr = ev.people && ev.people.length > 0 ? `｜参与人 ${ev.people.join('、')}` : ''
        const contextLines = linkedDocs.map((ld) =>
          `- [[${ld.path}|${ld.title}]]${ld.summary ? `：${ld.summary}` : ''}${ld.nextStep ? `｜下一步：${ld.nextStep}` : ''}${ld.openTodos?.length ? `｜待办：${ld.openTodos.join('；')}` : ''}`,
        )
        const contextBlock = contextLines.length > 0 ? `\n相关背景：\n${contextLines.join('\n')}` : ''
        await this.wakes.enqueue({
          kind: 'calendar_soon', priority: 82, hidden: true,
          dedupeKey: `calendar:${r.path}:${ev.id}:${ev.start}`,
          expiresAt: start + 5 * 60_000,
          text: `日程即将开始：${ev.title}｜时间 ${ev.start.slice(11, 16)}${ev.location ? `｜地点 ${ev.location}` : ''}${ev.project ? `｜相关项目 ${ev.project}` : ''}${peopleStr}（还有约 ${minutes} 分钟）。${contextBlock}\n请用简洁友好的一两句话提醒用户做好准备（可带出相关项目/人物重点与 [[路径|标题]] 链接），不要暴露裸文件路径或内部编号。`,
          payload: {
            path: r.path,
            eventId: ev.id,
            title: ev.title,
            start: ev.start,
            location: ev.location ?? null,
            minutes,
            timezone: tz,
            project: ev.project ?? null,
            people: ev.people ?? [],
            linkedDocs,
          },
        })
      }
    }
  }

  private async todosTick(today: string, tz: string, settings?: import('./proactivity.ts').ProactivityData): Promise<void> {
    if (settings?.enabled === false) return
    if (this.lastTodoDigestDay === today) return
    const now = this.now()
    const p = localParts(now, tz)
    const mins = Number(p.time.slice(0, 2)) * 60 + Number(p.time.slice(3, 5))
    // Avoid midnight bursts and double-notifying right before morning brief:
    // if morning brief is enabled, defer the consolidated todo check until after morning brief (+90m, or 10:00);
    // otherwise trigger from 09:00 local time.
    const morningEnabled = settings?.briefs?.morning?.enabled !== false
    const morningTime = settings?.briefs?.morning?.time ?? '08:30'
    const [mh, mm] = morningTime.split(':').map(Number)
    const morningAt = (mh ?? 8) * 60 + (mm ?? 30)
    const earliestMins = morningEnabled ? Math.max(morningAt + 90, 10 * 60) : 9 * 60
    if (mins < earliestMins) return

    const dedupeKey = `todo:digest:${today}`
    // Skip scanning 500 full document bodies every 30s once today's todo digest wake has already been enqueued.
    const alreadySent = await this.db.query(`SELECT 1 FROM chief_wakes WHERE dedupe_key = $1 LIMIT 1`, [dedupeKey])
    if ((alreadySent.rowCount ?? 0) > 0) {
      this.lastTodoDigestDay = today
      return
    }

    // Markdown is the source of truth; bound the scan to docs that carry a due tag and have changed recently.
    const rows = (await this.db.query<{ path: string; body: string }>(
      `SELECT path, body FROM documents WHERE body LIKE '%@due(%' AND ${AGENT_VISIBLE_DOC_SQL} ORDER BY updated_at DESC LIMIT 500`)).rows
    const leadDays = Math.max(0, Math.ceil((settings?.kinds['todo_due']?.leadMin ?? 1440) / 1440))
    const upcomingCutoff = new Date(Date.parse(today + 'T00:00:00Z') + leadDays * 86_400_000).toISOString().slice(0, 10)
    const overdue: Array<{ text: string; due: string; path: string; project?: string }> = []
    const dueToday: Array<{ text: string; due: string; path: string; project?: string }> = []
    const upcoming: Array<{ text: string; due: string; path: string; project?: string }> = []
    for (const d of rows) {
      for (const todo of parseTodos(d.path, d.body)) {
        if (todo.done || !todo.due) continue
        if (todo.due < today) overdue.push({ text: todo.text, due: todo.due, path: d.path, ...(todo.project ? { project: todo.project } : {}) })
        else if (todo.due === today) dueToday.push({ text: todo.text, due: todo.due, path: d.path, ...(todo.project ? { project: todo.project } : {}) })
        else if (leadDays > 0 && todo.due > today && todo.due <= upcomingCutoff) upcoming.push({ text: todo.text, due: todo.due, path: d.path, ...(todo.project ? { project: todo.project } : {}) })
      }
    }
    const total = overdue.length + dueToday.length + upcoming.length
    if (total === 0) return

    const fmt = (items: typeof overdue, limit = 6): string => items.slice(0, limit).map((t) => `- ${t.text}${t.project ? `（${t.project}）` : ''}（截止 ${t.due}）`).join('\n') + (items.length > limit ? `\n- ……另有 ${items.length - limit} 条` : '')
    const parts: string[] = []
    if (overdue.length > 0) parts.push(`已逾期（${overdue.length} 项）：\n${fmt(overdue)}`)
    if (dueToday.length > 0) parts.push(`今天到期（${dueToday.length} 项）：\n${fmt(dueToday)}`)
    if (upcoming.length > 0) parts.push(`即将到期（${upcoming.length} 项）：\n${fmt(upcoming)}`)

    const dayEnd = localDayStart(today, tz) + 24 * 3_600_000
    await this.wakes.enqueue({
      kind: 'todo_due', priority: 75, dedupeKey, hidden: true,
      expiresAt: Math.max(now + 3_600_000, dayEnd),
      text: `待办跟进提醒（今日 ${today} 汇总，共 ${total} 项未完成）：\n${parts.join('\n')}\n请用清晰简短的结构提醒用户优先处理最紧急的项（可用 [[inbox/tasks|待办清单]] 引导查看全部），避免逐条啰嗦，也不要输出内部编号或裸文件路径。`,
      payload: {
        today, timezone: tz, total,
        overdueCount: overdue.length, dueTodayCount: dueToday.length, upcomingCount: upcoming.length,
        topItems: [...overdue, ...dueToday, ...upcoming].slice(0, 3).map((i) => i.text),
      },
    })
    this.lastTodoDigestDay = today
  }
}
