/** Durable user-facing notifications (P0-4). */
import type { Db } from '../db/pool.ts'
import type { Log } from '../util/logger.ts'
import type { PushService, WebPushKind } from '../push/service.ts'
import { inboxBus } from '../extract/inbox-bus.ts'

export interface NotificationView { id: number; kind: string; title: string; body: string; ref: string | null; priority: number; agentId: string | null; createdAt: number; readAt: number | null }
export interface CreateNotification { kind: string; title: string; body: string; ref?: string; priority?: number; agentId?: string; expiresAt?: number; dedupeKey?: string; bypassQuiet?: boolean }

const PUSH_NOTIFICATION_KINDS = new Set([
  'task_review', 'acceptance_stale', 'reminder_due', 'task_failed', 'calendar_soon', 'todo_due',
  'approval_waiting', 'agent_stuck', 'task_stall', 'project_escalation', 'calendar_conflict', 'watcher_failed',
  'morning_brief', 'evening_brief', 'daily_digest', 'weekly_review', 'monthly_review', 'report_handoff', 'quiet_digest',
])

const REPORT_NOTIFICATION_KINDS = new Set([
  'report_handoff', 'daily_digest', 'morning_brief', 'evening_brief', 'weekly_review', 'monthly_review', 'quiet_digest',
])

const REMINDER_READ_LIST_MAX_AGE_MS = 180 * 86_400_000
const REMINDER_READ_PRUNE_AGE_MS = 90 * 86_400_000
const REMINDER_READ_DEFAULT_LIMIT = 2_000
const REMINDER_READ_MAX_LIMIT = 5_000

const encodeDocHash = (path: string): string => `#/docs/${encodeURIComponent(path).replace(/%2F/g, '/')}`

export function mapPushNotification(n: Pick<CreateNotification, 'kind' | 'ref'>): { kind: WebPushKind; url: string } {
  const ref = n.ref?.trim() ?? ''
  if (ref.startsWith('#/')) {
    return {
      kind: n.kind === 'task_review' || n.kind === 'acceptance_stale'
        ? 'task_review'
        : n.kind === 'reminder_due'
          ? 'reminder_due'
          : n.kind === 'approval_waiting'
            ? 'waiting_user'
            : 'notice',
      url: ref,
    }
  }
  const docUrl = ref.startsWith('doc:') && ref.length > 4 ? encodeDocHash(ref.slice(4)) : undefined
  const chatUrl = ref === 'se_chief' || ref.startsWith('ses_') ? `#/chat/${encodeURIComponent(ref)}` : undefined
  if (n.kind === 'task_review') return { kind: 'task_review', url: chatUrl ?? '#/inbox' }
  if (n.kind === 'acceptance_stale') return { kind: 'task_review', url: '#/inbox' }
  if (n.kind === 'reminder_due') return { kind: 'reminder_due', url: docUrl ?? chatUrl ?? '#/today' }
  if (n.kind === 'calendar_soon' || n.kind === 'todo_due') return { kind: 'notice', url: docUrl ?? '#/today' }
  if (n.kind === 'calendar_conflict') return { kind: 'notice', url: '#/inbox' }
  if (n.kind === 'project_escalation') return { kind: 'notice', url: chatUrl ?? '#/chat/se_chief' }
  if (n.kind === 'watcher_failed') return { kind: 'notice', url: chatUrl ?? '#/settings/notifications' }
  if (n.kind === 'approval_waiting') return { kind: 'waiting_user', url: chatUrl ?? '#/inbox' }
  if (REPORT_NOTIFICATION_KINDS.has(n.kind)) return { kind: 'notice', url: docUrl ?? chatUrl ?? '#/chat/se_chief' }
  return { kind: 'notice', url: docUrl ?? chatUrl ?? '#/today' }
}

export class Notifications {
  private readonly db: Db
  private readonly log: Log
  private readonly now: () => number
  private push: PushService | undefined
  constructor(db: Db, log: Log, now: () => number = Date.now, push?: PushService) { this.db = db; this.log = log; this.now = now; this.push = push }

  setPush(push: PushService | undefined): void { this.push = push }

  async create(n: CreateNotification): Promise<number> {
    const now = this.now()
    const r = await this.db.query<{ id: number }>(
      `INSERT INTO user_notifications(kind,title,body,ref,priority,agent_id,created_at,expires_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [n.kind, n.title.slice(0, 500), n.body.slice(0, 4_000), n.ref ?? null, n.priority ?? 50, n.agentId ?? null, now, n.expiresAt ?? null])
    const id = Number(r.rows[0]?.id)
    // Wake connected Web / Desktop / Mobile shells over global SSE immediately instead of waiting for the 30 s poll.
    inboxBus.emit()
    if (this.push && PUSH_NOTIFICATION_KINDS.has(n.kind)) {
      const mapped = mapPushNotification(n)
      const priority = n.priority ?? 50
      this.push.dispatchAsync({
        payload: {
          title: n.title.slice(0, 120),
          body: n.body.slice(0, 240),
          kind: mapped.kind,
          tag: `notif:${String(id)}`,
          url: mapped.url,
          priority,
          ts: now,
        },
        sourceKind: n.kind,
        dedupeKey: n.dedupeKey ?? `push:notif:${String(id)}`,
        urgency: priority >= 80 ? 'high' : 'normal',
        ...(n.kind === 'quiet_digest' || n.bypassQuiet === true ? { bypassQuiet: true } : {}),
      })
    }
    // P2-5: optional external channel (generic webhook). Fire-and-forget; a broken hook must never fail the durable row.
    const hook = process.env.AA_NOTIFY_WEBHOOK?.trim()
    if (hook !== undefined && hook !== '') {
      void fetch(hook, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, kind: n.kind, title: n.title, body: n.body, ref: n.ref ?? null, createdAt: this.now() }) })
        .then((res) => { if (!res.ok) this.log.warn({ status: res.status }, 'notification webhook returned non-2xx') })
        .catch((err: unknown) => this.log.warn({ err: (err as Error).message }, 'notification webhook failed'))
    }
    return id
  }

  async list(o: { unreadOnly?: boolean; limit?: number } = {}): Promise<{ notifications: NotificationView[]; unread: number }> {
    const now = this.now()
    const lim = Math.min(Math.max(1, o.limit ?? 50), 200)
    const where = `dismissed_at IS NULL AND (expires_at IS NULL OR expires_at > $1)${o.unreadOnly ? ' AND read_at IS NULL' : ''}`
    const rows = (await this.db.query(`SELECT id,kind,title,body,ref,priority,agent_id,created_at,read_at FROM user_notifications WHERE ${where} ORDER BY created_at DESC LIMIT $2`, [now, lim])).rows
    const unread = (await this.db.query<{ n: string }>(`SELECT count(*)::text AS n FROM user_notifications WHERE dismissed_at IS NULL AND read_at IS NULL AND (expires_at IS NULL OR expires_at > $1)`, [now])).rows[0]
    return {
      unread: Number(unread?.n ?? 0),
      notifications: rows.map((r) => ({
        id: Number(r['id']), kind: String(r['kind']), title: String(r['title']), body: String(r['body']), ref: r['ref'] === null ? null : String(r['ref']),
        priority: Number(r['priority']), agentId: r['agent_id'] === null ? null : String(r['agent_id']), createdAt: Number(r['created_at']),
        readAt: r['read_at'] === null ? null : Number(r['read_at']),
      })),
    }
  }

  async read(id: number): Promise<boolean> {
    const r = await this.db.query(
      `UPDATE user_notifications SET read_at=$1 WHERE id=$2 AND dismissed_at IS NULL AND read_at IS NULL`,
      [this.now(), id],
    )
    if ((r.rowCount ?? 0) > 0) {
      inboxBus.emit()
      return true
    }
    const existing = await this.db.query(`SELECT 1 FROM user_notifications WHERE id=$1 AND dismissed_at IS NULL`, [id])
    return (existing.rowCount ?? 0) > 0
  }
  async dismiss(id: number): Promise<boolean> {
    const r = await this.db.query(
      `UPDATE user_notifications SET dismissed_at=$1, read_at=COALESCE(read_at,$1) WHERE id=$2 AND dismissed_at IS NULL`,
      [this.now(), id],
    )
    if ((r.rowCount ?? 0) > 0) {
      inboxBus.emit()
      return true
    }
    const existing = await this.db.query(`SELECT 1 FROM user_notifications WHERE id=$1`, [id])
    return (existing.rowCount ?? 0) > 0
  }
  async readAll(): Promise<number> {
    const r = await this.db.query(`UPDATE user_notifications SET read_at=$1 WHERE read_at IS NULL AND dismissed_at IS NULL`, [this.now()])
    const count = r.rowCount ?? 0
    if (count > 0) inboxBus.emit()
    return count
  }
  async markReadByRef(ref: string, kinds?: readonly string[]): Promise<number> {
    return this.markReadByRefs([ref], kinds)
  }

  async markReadByRefs(refs: readonly string[], kinds?: readonly string[]): Promise<number> {
    const clean = [...new Set(refs.map((r) => r.trim()).filter((r) => r.length > 0))]
    if (clean.length === 0) return 0
    const r = kinds && kinds.length > 0
      ? await this.db.query(
          `UPDATE user_notifications SET read_at = $1 WHERE ref = ANY($2::text[]) AND kind = ANY($3::text[]) AND read_at IS NULL AND dismissed_at IS NULL`,
          [this.now(), clean, [...kinds]],
        )
      : await this.db.query(
          `UPDATE user_notifications SET read_at = $1 WHERE ref = ANY($2::text[]) AND read_at IS NULL AND dismissed_at IS NULL`,
          [this.now(), clean],
        )
    const count = r.rowCount ?? 0
    if (count > 0) inboxBus.emit()
    return count
  }

  async dismissByRef(ref: string, kinds?: readonly string[]): Promise<number> {
    const clean = ref.trim()
    if (!clean) return 0
    const now = this.now()
    const r = kinds && kinds.length > 0
      ? await this.db.query(
          `UPDATE user_notifications SET dismissed_at = $1, read_at = COALESCE(read_at, $1) WHERE ref = $2 AND kind = ANY($3::text[]) AND dismissed_at IS NULL`,
          [now, clean, [...kinds]],
        )
      : await this.db.query(
          `UPDATE user_notifications SET dismissed_at = $1, read_at = COALESCE(read_at, $1) WHERE ref = $2 AND dismissed_at IS NULL`,
          [now, clean],
        )
    const count = r.rowCount ?? 0
    if (count > 0) inboxBus.emit()
    return count
  }

  /**
   * Collect `reminder_reads.item_key` entries corresponding to items that are STILL active/pending
   * across Inbox / Extraction / Calendar Sync / fired Reminders.
   * Used so active pending items NEVER lose their read receipts to age-based pruning or row caps.
   */
  private async collectActiveReminderKeys(): Promise<{ keys: Set<string>; complete: boolean }> {
    const keys = new Set<string>()
    let complete = true
    const safeQuery = async <T extends Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> => {
      try {
        return (await this.db.query<T>(sql, params)).rows
      } catch {
        complete = false
        return []
      }
    }

    const [sessRows, propRows, candRows, confRows, calRows, remRows] = await Promise.all([
      safeQuery<{ id: string; pending_requests: unknown }>(
        `SELECT id, pending_requests FROM sessions
          WHERE kind = 'normal' AND worker = false AND state <> 'archived'
            AND jsonb_array_length(COALESCE(pending_requests, '[]'::jsonb)) > 0`,
      ),
      safeQuery<{ id: string }>(`SELECT id FROM proposals WHERE status IN ('pending', 'awaiting_acceptance')`),
      safeQuery<{ id: string }>(`SELECT id FROM candidates WHERE status IN ('pending', 'needs_review')`),
      safeQuery<{ id: string }>(`SELECT id FROM session_action_confirmations WHERE status = 'pending'`),
      safeQuery<{ id: string }>(`SELECT id FROM calendar_sync_conflicts WHERE status = 'pending'`),
      safeQuery<{ id: string }>(
        `SELECT id FROM reminders WHERE status = 'fired' ORDER BY COALESCE(fired_at, due_at, created_at) DESC LIMIT 200`,
      ),
    ])

    for (const s of sessRows) {
      if (!s.id || !Array.isArray(s.pending_requests)) continue
      for (const reqId of s.pending_requests) {
        if (typeof reqId === 'string' && reqId.trim() !== '') keys.add(`inbox:${s.id}:${reqId.trim()}`)
      }
    }
    for (const p of propRows) if (p.id) keys.add(`ext:prop:${p.id}`)
    for (const c of candRows) if (c.id) keys.add(`ext:cand:${c.id}`)
    for (const c of confRows) if (c.id) keys.add(`ext:conf:${c.id}`)
    for (const c of calRows) if (c.id) keys.add(`calsync:${c.id}`)
    for (const r of remRows) if (r.id) keys.add(`rem:${r.id}`)

    return { keys, complete }
  }

  private async pruneInactiveReminderReads(cutoff: number): Promise<void> {
    const { keys, complete } = await this.collectActiveReminderKeys()
    // Never risk deleting active receipts if any source table query failed transiently.
    if (!complete) return
    if (keys.size > 0) {
      await this.db.query(
        `DELETE FROM reminder_reads WHERE read_at < $1 AND NOT (item_key = ANY($2::text[]))`,
        [cutoff, [...keys]],
      )
    } else {
      await this.db.query(`DELETE FROM reminder_reads WHERE read_at < $1`, [cutoff])
    }
  }

  async listReminderReads(o: { limit?: number; maxAgeMs?: number } = {}): Promise<Record<string, number>> {
    const now = this.now()
    const limit = Math.min(Math.max(1, o.limit ?? REMINDER_READ_DEFAULT_LIMIT), REMINDER_READ_MAX_LIMIT)
    const maxAgeMs = Math.max(60_000, o.maxAgeMs ?? REMINDER_READ_LIST_MAX_AGE_MS)
    const cutoff = now - maxAgeMs
    const [recentRes, active] = await Promise.all([
      this.db.query<{ item_key: string; read_at: string | number }>(
        `SELECT item_key, read_at FROM reminder_reads WHERE read_at > $1 ORDER BY read_at DESC LIMIT $2`,
        [cutoff, limit],
      ),
      this.collectActiveReminderKeys(),
    ])
    const out: Record<string, number> = {}
    for (const r of recentRes.rows) {
      const ts = Number(r.read_at)
      if (r.item_key && Number.isFinite(ts)) out[r.item_key] = ts
    }
    if (active.keys.size > 0) {
      const missingActive = [...active.keys].filter((k) => out[k] === undefined)
      if (missingActive.length > 0) {
        const activeRows = (await this.db.query<{ item_key: string; read_at: string | number }>(
          `SELECT item_key, read_at FROM reminder_reads WHERE item_key = ANY($1::text[])`,
          [missingActive],
        )).rows
        for (const r of activeRows) {
          const ts = Number(r.read_at)
          if (r.item_key && Number.isFinite(ts)) out[r.item_key] = ts
        }
      }
    }
    return out
  }

  async markReminderReads(keys: readonly string[], opts: { emit?: boolean } = {}): Promise<number> {
    const clean = [...new Set(keys.map((k) => k.trim()).filter((k) => k.length > 0 && k.length <= 240))].slice(0, 200)
    if (clean.length === 0) return 0
    const now = this.now()
    const r = await this.db.query(
      `INSERT INTO reminder_reads(item_key, read_at)
       SELECT k, $2::bigint FROM unnest($1::text[]) AS t(k)
       ON CONFLICT (item_key) DO UPDATE SET read_at = GREATEST(reminder_reads.read_at, EXCLUDED.read_at)`,
      [clean, now],
    )
    // Opportunistic pruning of old receipts (>90 days) ONLY for items that are no longer active/pending.
    void this.pruneInactiveReminderReads(now - REMINDER_READ_PRUNE_AGE_MS).catch(() => undefined)
    const count = r.rowCount ?? 0
    if (count > 0 && opts.emit !== false) inboxBus.emit()
    return count
  }

  /**
   * Mark every notification/reminder tied to a viewed session as read across devices.
   * Underlying inbox cards (approvals, acceptances, confirmations) remain pending in Inbox
   * until the user decides whether to take the next step — only their notification state clears.
   */
  async markSessionViewed(sessionId: string, opts: { agentId?: string | null } = {}): Promise<{ notifications: number; reminderReads: number; acceptances: number }> {
    const sid = sessionId.trim()
    if (!sid) return { notifications: 0, reminderReads: 0, acceptances: 0 }
    const now = this.now()
    const isChief = opts.agentId === 'chief'

    const refs: string[] = [sid, `#/chat/${sid}`]
    if (isChief) refs.push('se_chief', '#/chat/se_chief')
    const reminderKeys: string[] = []

    const sessRow = (await this.db.query<{ pending_requests: unknown; task_id: string | null }>(
      `SELECT pending_requests, task_id FROM sessions WHERE id = $1 LIMIT 1`,
      [sid],
    )).rows[0]
    if (Array.isArray(sessRow?.pending_requests)) {
      for (const reqId of sessRow.pending_requests) {
        if (typeof reqId === 'string' && reqId.trim() !== '') reminderKeys.push(`inbox:${sid}:${reqId.trim()}`)
      }
    }
    if (sessRow?.task_id) refs.push(sessRow.task_id)

    const taskRows = (await this.db.query<{ id: string }>(
      `SELECT id FROM tasks WHERE session_ids ? $1`,
      [sid],
    )).rows
    for (const t of taskRows) refs.push(t.id)

    const confRows = (await this.db.query<{ id: string }>(
      `SELECT id FROM session_action_confirmations WHERE session_id = $1 AND status = 'pending'`,
      [sid],
    )).rows
    for (const c of confRows) {
      refs.push(c.id)
      reminderKeys.push(`ext:conf:${c.id}`)
    }

    const remRows = (await this.db.query<{ id: string }>(
      `SELECT id FROM reminders WHERE session_id = $1 AND status = 'fired'`,
      [sid],
    )).rows
    for (const r of remRows) reminderKeys.push(`rem:${r.id}`)

    // Mark pending acceptance cards tied to a dedicated execution session as read (skip Chief & Project Bot main sessions).
    let acceptances = 0
    if (!isChief) {
      const botProj = (await this.db.query<{ id: string }>(
        `SELECT id FROM projects WHERE bot_session_id = $1 LIMIT 1`,
        [sid],
      )).rows[0]
      if (!botProj) {
        const accRows = (await this.db.query<{ id: string }>(
          `UPDATE acceptances
              SET last_read_at = GREATEST(COALESCE(last_read_at, 0), COALESCE(updated_at, 0), COALESCE(created_at, 0), $2)
            WHERE session_id = $1 AND status = 'pending'
              AND (last_read_at IS NULL OR last_read_at < COALESCE(updated_at, created_at))
            RETURNING id`,
          [sid, now],
        )).rows
        acceptances = accRows.length
        for (const a of accRows) refs.push(`#/inbox/${a.id}`)
      }
    }

    const notifications = await this.markReadByRefs(refs)
    const reminderReads = await this.markReminderReads(reminderKeys, { emit: false })
    if ((reminderReads > 0 || acceptances > 0) && notifications === 0) inboxBus.emit()
    return { notifications, reminderReads, acceptances }
  }
}
