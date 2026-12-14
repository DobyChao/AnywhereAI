/**
 * Pure domain model & state-machine helpers for the Desktop / Web Top-Bar Reminder Center.
 * Zero React or DOM dependencies so every routing, merging, deduplication, arrival-detection,
 * and read-map pruning rule is unit-tested directly under `node --test`.
 */
import type { PageId } from '../../lib/router'
import type { InboxItem } from '../../data/types'
import type { TFn } from '../../lib/i18n'
import type { InboxPending } from '../../lib/api/inbox'
import type { Acceptance, ExtractionInboxData } from '../../lib/api/extraction'

const isAcceptanceWaitingAgent = (a: Pick<Acceptance, 'status' | 'turnState'>): boolean =>
  a.status === 'pending' && a.turnState === 'waiting_agent'
const isAcceptanceStaleNoReply = (a: Pick<Acceptance, 'status' | 'turnState'>): boolean =>
  a.status === 'pending' && a.turnState === 'stale_no_reply'
import type { CalendarSyncConflict } from '../../lib/api/calendarSync'
import type { UserNotification } from '../../lib/notificationsPush'
import type { TriggeredReminder } from '../../lib/reminders'
import { formatReminderPlainText, formatReminderSummary } from './reminderSummary.ts'

const pendingKeyOf = (p: Pick<InboxPending, 'sessionId' | 'requestId'>): string => `${p.sessionId}:${p.requestId}`

export type ReminderSource = 'notification' | 'reminder' | 'inbox' | 'extraction' | 'calsync' | 'demo' | 'local'

export type ReminderCategory =
  | 'reminder'
  | 'approval'
  | 'question'
  | 'blocker'
  | 'acceptance'
  | 'reply'
  | 'proposal'
  | 'candidate'
  | 'calendar'
  | 'notice'

export interface ReminderTarget {
  page: PageId
  param?: string
}

export interface ReminderFeedItem {
  /** Stable unique identity across refreshes (used for read state, arrival detection & React keys). */
  id: string
  source: ReminderSource
  category: ReminderCategory
  title: string
  body: string
  /** Optional Markdown-cleaned title preserving clickable `[[path|title]]` wikilinks when present. */
  richTitle?: string
  /** Optional Markdown-cleaned summary preserving clickable `[[path|title]]` wikilinks when present. */
  richBody?: string
  /** Epoch ms; used for recency sorting & relative timestamps. */
  createdAt: number
  /** Visual urgency emphasis (terracotta accent bar & dot). */
  urgent: boolean
  /** Whether the user has read / acknowledged this reminder. */
  read: boolean
  /** In-app navigation target when clicked. */
  target: ReminderTarget
  /** Optional server `user_notifications.id` (for `POST /api/v1/notifications/:id/read`). */
  notificationId?: number
  /** Server notification `kind` when `source === 'notification'`. */
  notificationKind?: string
  /** Raw server `user_notifications.ref` when `source === 'notification'`. */
  notificationRef?: string
  /** Optional server `reminders.id`. */
  reminderId?: string
  /** Optional server `acceptances.id` (for `POST /api/v1/acceptances/:id/read` cross-device sync). */
  acceptanceId?: string
  /** Optional associated session ID (used for auto-read when viewing that session in Chat & OS notification dismissal). */
  sessionId?: string
  /** Optional pending `app_request` request ID (matches Web Push `req:<requestId>` tags). */
  requestId?: string
  /** Optional normalized Vault document path (used for auto-read when viewing that document in Docs). */
  docPath?: string
  /** Optional compact secondary context (agent / session / calendar provider). */
  meta?: string
}

export type ViewedInboxEntry =
  | { type: 'pending'; sessionId: string; requestId: string }
  | { type: 'acceptance'; id: string }
  | { type: 'proposal'; id: string }
  | { type: 'candidate'; id: string }
  | { type: 'confirmation'; id: string }
  | { type: 'calsync'; id: string; docPath?: string }
  | { type: 'review'; notificationId: number }
  | { type: 'demo'; id: string }

export type ViewedTarget =
  | { kind: 'session'; sessionId: string; isChief?: boolean; isBotSession?: boolean }
  | { kind: 'inbox'; entries: readonly ViewedInboxEntry[] }
  | { kind: 'doc'; docPath: string }
  | { kind: 'today' }
  | { kind: 'calendar' }

function localYmd(ms: number): string {
  const d = new Date(ms)
  return `${String(d.getFullYear())}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** True when a `todo` candidate is high-priority or due today / overdue (L1 urgent). */
export function isUrgentTodoCandidate(
  c: { kind: string; payload?: unknown },
  now = Date.now(),
): boolean {
  if (c.kind !== 'todo') return false
  const line = (c.payload && typeof c.payload === 'object' ? (c.payload as { line?: unknown }).line : undefined)
  if (!line || typeof line !== 'object') return false
  const prio = typeof (line as { prio?: unknown }).prio === 'string' ? String((line as { prio?: unknown }).prio).trim().toLowerCase() : ''
  if (prio === 'high') return true
  const due = typeof (line as { due?: unknown }).due === 'string' ? String((line as { due?: unknown }).due).trim() : ''
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(due)
  return Boolean(m && m[1]! <= localYmd(now))
}

export function normalizeDocPathKey(raw: string | undefined | null): string {
  if (!raw) return ''
  return raw.trim().replace(/^\/+/, '').replace(/\.md$/i, '')
}

export interface LocalReminderNotice {
  id: string
  category?: ReminderCategory
  title: string
  body: string
  createdAt: number
  urgent?: boolean
  target?: ReminderTarget
  meta?: string
}

export type ReadTimestampMap = Record<string, number>

export const REMINDER_READ_KEY = 'aa.reminderCenter.read.v1'
export const REMINDER_ANNOUNCED_KEY = 'aa.reminderCenter.announced.v1'
export const DEFAULT_KEEP_MS = 7 * 24 * 60 * 60 * 1000
export const DEFAULT_MAX_MAP = 500
/** Durable retention for local reminder read receipts (prevents 7-day-old pending items from resurrecting as unread). */
export const READ_RECEIPT_KEEP_MS = 180 * 24 * 60 * 60 * 1000
export const READ_RECEIPT_MAX_MAP = 2_000
/** Retention for local announced arrival-banner dedupe entries. */
export const ANNOUNCED_KEEP_MS = 30 * 24 * 60 * 60 * 1000
export const ANNOUNCED_MAX_MAP = 1_000
/** Fresh window for unannounced items arriving right before a reload (2 minutes). */
export const FRESH_WINDOW_MS = 2 * 60 * 1000
/** Catch-up window for unannounced unread periodic reports (24 hours: e.g. last night's 23:03 report opened next morning). */
export const REPORT_CATCHUP_WINDOW_MS = 24 * 60 * 60 * 1000

const VALID_PAGES: ReadonlySet<string> = new Set<PageId>(['today', 'inbox', 'chat', 'calendar', 'docs', 'console', 'sources', 'settings'])

export const REPORT_NOTIFICATION_KINDS: ReadonlySet<string> = new Set([
  'report_handoff',
  'daily_digest',
  'morning_brief',
  'evening_brief',
  'weekly_review',
  'monthly_review',
])

export function isReportNotificationKind(kind?: string | null): boolean {
  return typeof kind === 'string' && REPORT_NOTIFICATION_KINDS.has(kind.trim())
}

const URGENT_NOTIFICATION_KINDS = new Set([
  'reminder_due',
  'calendar_soon',
  'todo_due',
  'approval_waiting',
  'task_failed',
  'agent_stuck',
  'task_stall',
  'task_review',
  'acceptance_stale',
  ...REPORT_NOTIFICATION_KINDS,
])

const cleanText = (v: string | undefined | null, max = 240): string =>
  formatReminderPlainText(v, max)

function summaryFields(
  rawTitle: string | undefined | null,
  fallbackTitle: string,
  rawBody: string | undefined | null,
  fallbackBody = '',
): Pick<ReminderFeedItem, 'title' | 'body' | 'richTitle' | 'richBody'> {
  const titleFmt = formatReminderSummary(rawTitle, 160)
  const bodyFmt = formatReminderSummary(rawBody, 280)
  return {
    title: titleFmt.plain || fallbackTitle,
    body: bodyFmt.plain || fallbackBody,
    ...(titleFmt.rich ? { richTitle: titleFmt.rich } : {}),
    ...(bodyFmt.rich ? { richBody: bodyFmt.rich } : {}),
  }
}

/** Convert an in-app `ReminderTarget` to the canonical hash URL matching `lib/router.tsx`. */
export function targetToHash(target: ReminderTarget): string {
  return `#/${target.page}${target.param ? '/' + encodeURIComponent(target.param).replace(/%2F/g, '/') : ''}`
}

/** Parse an internal hash like `#/docs/projects/a` or `#/chat/ses_123` into a safe `ReminderTarget`. */
export function parseHashTarget(hash: string): ReminderTarget | null {
  const trimmed = hash.trim()
  if (!trimmed.startsWith('#/')) return null
  const pathOnly = trimmed.slice(2).split('?')[0] ?? ''
  const [page, ...rest] = pathOnly.split('/')
  if (!page || !VALID_PAGES.has(page)) return null
  const param = rest.length ? decodeURIComponent(rest.join('/')) : undefined
  return param ? { page: page as PageId, param } : { page: page as PageId }
}

/**
 * Resolve where clicking a server `user_notification` should navigate.
 * Mirrors backend `mapPushNotification` (`server/core/src/notifications/service.ts`) plus exact inbox card deep links.
 */
export function resolveNotificationTarget(n: Pick<UserNotification, 'id' | 'kind' | 'ref'>): ReminderTarget {
  const ref = typeof n.ref === 'string' ? n.ref.trim() : ''
  const kind = (n.kind ?? '').trim()

  if (ref.startsWith('#/')) {
    const parsed = parseHashTarget(ref)
    if (parsed) return parsed
  }

  const docTarget: ReminderTarget | undefined = ref.startsWith('doc:') && ref.length > 4
    ? { page: 'docs', param: ref.slice(4) }
    : undefined
  const sessionTarget: ReminderTarget | undefined = ref === 'se_chief' || ref.startsWith('ses_')
    ? { page: 'chat', param: ref }
    : undefined

  if (kind === 'task_review') return sessionTarget ?? { page: 'inbox', param: `rev:${n.id}` }
  if (kind === 'acceptance_stale') return { page: 'inbox' }
  if (kind === 'reminder_due') return docTarget ?? sessionTarget ?? { page: 'today' }
  if (kind === 'calendar_soon') return { page: 'calendar' }
  if (kind === 'calendar_conflict') return { page: 'inbox' }
  if (kind === 'project_escalation') return sessionTarget ?? { page: 'chat', param: 'se_chief' }
  if (kind === 'watcher_failed') return sessionTarget ?? { page: 'settings', param: 'notifications' }
  if (kind === 'todo_due') return { page: 'today', param: 'board' }
  if (kind === 'approval_waiting') return sessionTarget ?? { page: 'inbox' }
  if (kind === 'agent_stuck' || kind === 'task_failed' || kind === 'task_stall') {
    return sessionTarget ?? docTarget ?? { page: 'inbox' }
  }
  if (kind === 'quiet_digest') {
    return docTarget ?? sessionTarget ?? { page: 'chat', param: 'se_chief' }
  }
  if (isReportNotificationKind(kind)) {
    return docTarget ?? sessionTarget ?? { page: 'chat', param: 'se_chief' }
  }
  return docTarget ?? sessionTarget ?? { page: 'today' }
}

/** Resolve the exact hash URL for OS / browser / mobile notification click routing. */
export function notificationTargetHash(n: Pick<UserNotification, 'id' | 'kind' | 'ref'>): string {
  return targetToHash(resolveNotificationTarget(n))
}

/** Map a server notification `kind` to a user-facing ReminderCategory. */
export function categoryOfNotification(kind?: string): ReminderCategory {
  switch ((kind ?? '').trim()) {
    case 'reminder_due':
    case 'todo_due':
      return 'reminder'
    case 'calendar_soon':
      return 'calendar'
    case 'task_review':
      return 'acceptance'
    case 'approval_waiting':
      return 'approval'
    case 'agent_stuck':
    case 'task_failed':
    case 'task_stall':
    case 'acceptance_stale':
      return 'blocker'
    default:
      return 'notice'
  }
}

/** Drop entries older than `keepMs` and cap the map (oldest out) while NEVER evicting `pinnedKeys`. */
export function pruneTimestampMap(
  map: ReadTimestampMap,
  now: number,
  keepMs = DEFAULT_KEEP_MS,
  max = DEFAULT_MAX_MAP,
  pinnedKeys?: ReadonlySet<string>,
): ReadTimestampMap {
  const pinned: [string, number][] = []
  const rest: [string, number][] = []
  for (const [k, at] of Object.entries(map)) {
    if (!Number.isFinite(at)) continue
    if (pinnedKeys?.has(k)) pinned.push([k, at])
    else if (now - at < keepMs) rest.push([k, at])
  }
  rest.sort((a, b) => b[1] - a[1])
  const remainingCap = Math.max(0, max - pinned.length)
  return Object.fromEntries([...pinned, ...rest.slice(0, remainingCap)])
}

export interface BuildLiveFeedInput {
  notifications: readonly UserNotification[]
  triggeredReminders: readonly TriggeredReminder[]
  liveInbox: readonly InboxPending[]
  extraction: ExtractionInboxData
  calendarConflicts: readonly CalendarSyncConflict[]
  localNotices: readonly LocalReminderNotice[]
  readMap: ReadTimestampMap
  t: TFn
  providerLabel?: (provider: CalendarSyncConflict['provider']) => string
}

/**
 * Merge all live-mode reminder/notification sources into a single sorted, deduplicated feed.
 * Order: unread first (newest first), then read (newest first).
 */
export function buildLiveReminderFeed(input: BuildLiveFeedInput): ReminderFeedItem[] {
  const {
    notifications,
    triggeredReminders,
    liveInbox,
    extraction,
    calendarConflicts,
    localNotices,
    readMap,
    t,
    providerLabel,
  } = input
  const items: ReminderFeedItem[] = []
  const seenIds = new Set<string>()
  const push = (item: ReminderFeedItem) => {
    if (seenIds.has(item.id)) return
    seenIds.add(item.id)
    items.push(item)
  }

  // 1. Local / explicit in-app alerts (e.g. Settings "Test notification")
  for (const loc of localNotices) {
    const id = `local:${loc.id}`
    push({
      id,
      source: 'local',
      category: loc.category ?? 'reminder',
      ...summaryFields(loc.title, t('reminders.notify.title'), loc.body),
      createdAt: loc.createdAt,
      urgent: loc.urgent ?? true,
      read: readMap[id] !== undefined,
      target: loc.target ?? { page: 'settings', param: 'notifications' },
      ...(loc.meta ? { meta: loc.meta } : {}),
    })
  }

  // Pre-index confirmation & calendar conflict notifications so each underlying item renders ONCE (zero duplicates)
  // while still carrying `notificationId` so reading clears both the server `user_notifications` row and `reminder_reads`.
  const confNotifByRef = new Map<string, UserNotification>()
  const calConflictNotifByDoc = new Map<string, UserNotification>()
  const mergedNotifIds = new Set<number>()
  const confIdSet = new Set((extraction.confirmations ?? []).map((c) => c.id))
  const calDocSet = new Set(calendarConflicts.map((c) => normalizeDocPathKey(c.docPath)).filter(Boolean))

  for (const n of notifications) {
    const kind = (n.kind ?? '').trim()
    const ref = typeof n.ref === 'string' ? n.ref.trim() : ''
    if (kind === 'approval_waiting' && ref && confIdSet.has(ref) && !confNotifByRef.has(ref)) {
      confNotifByRef.set(ref, n)
      mergedNotifIds.add(n.id)
      continue
    }
    if (kind === 'calendar_conflict' && ref.startsWith('doc:')) {
      const norm = normalizeDocPathKey(ref.slice(4))
      if (norm && calDocSet.has(norm) && !calConflictNotifByDoc.has(norm)) {
        calConflictNotifByDoc.set(norm, n)
        mergedNotifIds.add(n.id)
      }
    }
  }

  // 2. Due server reminders captured by `useReminderAlerts`
  for (const r of triggeredReminders) {
    const id = `rem:${r.id}`
    push({
      id,
      source: 'reminder',
      category: 'reminder',
      ...summaryFields(r.title, t('reminders.notify.title'), r.body),
      createdAt: r.triggeredAt || r.dueAt || r.createdAt || 0,
      urgent: true,
      read: readMap[id] !== undefined,
      target: r.sessionId ? { page: 'chat', param: r.sessionId } : { page: 'today' },
      reminderId: r.id,
      ...(r.sessionId ? { sessionId: r.sessionId } : {}),
    })
  }

  // 3. Durable server `user_notifications`
  for (const n of notifications) {
    if (mergedNotifIds.has(n.id)) continue
    const id = `notif:${n.id}`
    const kind = (n.kind ?? '').trim()
    const ref = typeof n.ref === 'string' ? n.ref.trim() : ''
    const isRead = n.readAt != null || readMap[id] !== undefined
    const target = resolveNotificationTarget(n)
    const sessionId = target.page === 'chat' && target.param
      ? target.param
      : (ref === 'se_chief' || ref.startsWith('ses_') ? ref : undefined)
    const docPath = target.page === 'docs' && target.param
      ? normalizeDocPathKey(target.param)
      : (ref.startsWith('doc:') && ref.length > 4 ? normalizeDocPathKey(ref.slice(4)) : undefined)
    push({
      id,
      source: 'notification',
      category: categoryOfNotification(kind),
      ...summaryFields(n.title, t('notifCenter.fallbackTitle'), n.body),
      createdAt: typeof n.createdAt === 'number' && Number.isFinite(n.createdAt) ? n.createdAt : 0,
      urgent: (typeof n.priority === 'number' && n.priority >= 80) || URGENT_NOTIFICATION_KINDS.has(kind),
      read: isRead,
      target,
      notificationId: n.id,
      notificationKind: kind || undefined,
      ...(ref ? { notificationRef: ref } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(docPath ? { docPath } : {}),
    })
  }

  // 4. Live pending agent approvals & questions (`GET /api/v1/inbox`)
  for (const p of liveInbox) {
    const key = pendingKeyOf(p)
    const id = `inbox:${key}`
    const firstQ = p.questions?.[0]?.text
    push({
      id,
      source: 'inbox',
      category: p.kind === 'question' ? 'question' : 'approval',
      ...summaryFields(
        p.title,
        t('inbox.live.untitled'),
        p.action ?? p.detail ?? firstQ,
        t(p.kind === 'question' ? 'inbox.live.kind.question' : 'inbox.live.kind.approval'),
      ),
      createdAt: p.askedAt || 0,
      urgent: true,
      read: readMap[id] !== undefined,
      target: { page: 'inbox', param: key },
      sessionId: p.sessionId,
      requestId: p.requestId,
      ...(p.agentId ? { meta: p.agentId } : {}),
    })
  }

  // 5. Extraction queue: proposals, acceptances / blockers / agent replies, candidates, session confirmations
  for (const p of extraction.proposals) {
    const id = `ext:prop:${p.id}`
    push({
      id,
      source: 'extraction',
      category: 'proposal',
      ...summaryFields(p.title, t('inbox.notify.ext.proposal'), p.goal || p.message),
      createdAt: p.updatedAt || p.createdAt || 0,
      urgent: p.risk === 'high',
      read: readMap[id] !== undefined,
      target: { page: 'inbox', param: p.id },
    })
  }

  for (const a of extraction.acceptances) {
    // Waiting-on-assistant cards are inactive (must not nag user or count in unread badges).
    // Stale no-reply cards surface via their single durable server `acceptance_stale` notification
    // (avoiding duplicates and preserving server-authoritative cross-device read state).
    if (isAcceptanceWaitingAgent(a) || isAcceptanceStaleNoReply(a)) continue
    const isBlocker = a.cardKind === 'blocker'
    const lastAgentReply = a.replies && a.replies.length > 0
      ? [...a.replies].reverse().find((r) => r.by === 'agent')
      : undefined
    const rawBaseTitle = a.title ?? a.actionNeeded ?? a.summary
    const fallbackTitle = t(isBlocker ? 'inbox.notify.ext.blocker' : 'inbox.notify.ext.acceptance')
    if (lastAgentReply) {
      const id = `ext:acc:${a.id}:rep:${lastAgentReply.id}`
      const owner = cleanText(a.ownerName, 40) || 'Anywhere'
      const activeAt = lastAgentReply.createdAt || a.updatedAt || a.createdAt || 0
      const serverRead = a.readAt !== undefined && a.readAt >= activeAt
      push({
        id,
        source: 'extraction',
        category: 'reply',
        ...summaryFields(rawBaseTitle, fallbackTitle, `${owner}：${lastAgentReply.text}`),
        createdAt: activeAt,
        urgent: true,
        read: serverRead || readMap[id] !== undefined,
        target: { page: 'inbox', param: a.id },
        acceptanceId: a.id,
        ...(a.sessionId ? { sessionId: a.sessionId } : {}),
        ...(a.projectName ? { meta: a.projectName } : {}),
      })
    } else {
      const id = `ext:acc:${a.id}`
      const rawBody = isBlocker ? (a.actionNeeded || a.context || a.summary) : (a.summary || a.context)
      const activeAt = a.updatedAt || a.createdAt || 0
      const serverRead = a.readAt !== undefined && a.readAt >= activeAt
      push({
        id,
        source: 'extraction',
        category: isBlocker ? 'blocker' : 'acceptance',
        ...summaryFields(rawBaseTitle, fallbackTitle, rawBody),
        createdAt: activeAt,
        urgent: isBlocker,
        read: serverRead || readMap[id] !== undefined,
        target: { page: 'inbox', param: a.id },
        acceptanceId: a.id,
        ...(a.sessionId ? { sessionId: a.sessionId } : {}),
        ...(a.projectName ? { meta: a.projectName } : a.ownerName ? { meta: a.ownerName } : {}),
      })
    }
  }

  for (const c of extraction.confirmations ?? []) {
    const id = `ext:conf:${c.id}`
    const linked = confNotifByRef.get(c.id)
    const title = c.privacy === 'normal'
      ? (cleanText(c.sessionTitle, 160) || t('inbox.live.untitled'))
      : t('inbox.extract.confirm.privateTitle')
    const actionLabel = t(c.action === 'agent_stop' ? 'inbox.extract.confirm.agentStop' : 'inbox.extract.confirm.sessionArchive')
    push({
      id,
      source: 'extraction',
      category: 'approval',
      title,
      body: actionLabel,
      createdAt: c.createdAt || 0,
      urgent: true,
      read: (linked?.readAt != null) || readMap[id] !== undefined,
      target: { page: 'inbox', param: c.id },
      ...(linked ? { notificationId: linked.id, notificationKind: linked.kind, notificationRef: c.id } : {}),
      ...(c.sessionId ? { sessionId: c.sessionId } : {}),
    })
  }

  // Only `todo` candidates enter notifications (high-prio / due-today = L1 urgent, normal = L2);
  // `doc_patch` candidates stay silent L3 in Inbox and `task` candidates wait on Anywhere.
  for (const c of extraction.candidates.filter((x) => x.kind === 'todo')) {
    const id = `ext:cand:${c.id}`
    const urgent = isUrgentTodoCandidate(c)
    push({
      id,
      source: 'extraction',
      category: 'candidate',
      ...summaryFields(c.title, t('inbox.notify.ext.candidate'), c.evidence?.[0]?.quote),
      createdAt: c.createdAt || 0,
      urgent,
      read: readMap[id] !== undefined,
      target: { page: 'inbox', param: c.id },
    })
  }

  // 6. Calendar sync conflicts
  for (const c of calendarConflicts) {
    const id = `calsync:${c.id}`
    const title = cleanText(c.remote.title || c.local.title, 160) || t('inbox.sync.kind')
    const provider = c.connectionName || (providerLabel ? providerLabel(c.provider) : c.provider)
    const docPath = normalizeDocPathKey(c.docPath)
    const linked = docPath ? calConflictNotifByDoc.get(docPath) : undefined
    push({
      id,
      source: 'calsync',
      category: 'calendar',
      title,
      body: t('inbox.notify.sync.body', { title, provider }),
      createdAt: c.createdAt || 0,
      urgent: true,
      read: (linked?.readAt != null) || readMap[id] !== undefined,
      target: { page: 'inbox', param: c.id },
      ...(linked ? { notificationId: linked.id, notificationKind: linked.kind } : {}),
      ...(docPath ? { docPath } : {}),
      meta: provider,
    })
  }

  return sortFeed(items)
}

export interface BuildDemoFeedInput {
  demoInbox: readonly InboxItem[]
  localNotices: readonly LocalReminderNotice[]
  readMap: ReadTimestampMap
  t: TFn
}

export function buildDemoReminderFeed(input: BuildDemoFeedInput): ReminderFeedItem[] {
  const { demoInbox, localNotices, readMap, t } = input
  const items: ReminderFeedItem[] = []
  const seenIds = new Set<string>()
  const push = (item: ReminderFeedItem) => {
    if (seenIds.has(item.id)) return
    seenIds.add(item.id)
    items.push(item)
  }

  for (const loc of localNotices) {
    const id = `local:${loc.id}`
    push({
      id,
      source: 'local',
      category: loc.category ?? 'reminder',
      ...summaryFields(loc.title, t('reminders.notify.title'), loc.body),
      createdAt: loc.createdAt,
      urgent: loc.urgent ?? true,
      read: readMap[id] !== undefined,
      target: loc.target ?? { page: 'inbox' },
      ...(loc.meta ? { meta: loc.meta } : {}),
    })
  }

  for (const item of demoInbox) {
    const id = `demo:${item.id}`
    const ts = Date.parse(item.createdAt)
    const category: ReminderCategory =
      item.kind === 'question' ? 'question'
      : item.kind === 'conflict' ? 'calendar'
      : item.kind === 'proposal' ? 'proposal'
      : item.kind === 'confirm' ? 'approval'
      : 'candidate'
    push({
      id,
      source: 'demo',
      category,
      ...summaryFields(item.title, '', item.why || item.source?.quote),
      createdAt: Number.isFinite(ts) ? ts : 0,
      urgent: item.urgency === 'blocking',
      read: readMap[id] !== undefined,
      target: { page: 'inbox', param: item.id },
      ...(item.source?.source ? { meta: item.source.source } : {}),
    })
  }

  return sortFeed(items)
}

function sortFeed(items: ReminderFeedItem[]): ReminderFeedItem[] {
  return [...items].sort((a, b) => {
    if (a.read !== b.read) return a.read ? 1 : -1
    if (a.createdAt !== b.createdAt) return b.createdAt - a.createdAt
    if (a.urgent !== b.urgent) return a.urgent ? -1 : 1
    return a.id.localeCompare(b.id)
  })
}

export interface ArrivalComputation {
  /** Newly arrived unread items that should pop the Top-Bar Notification Box right now. */
  arrivals: ReminderFeedItem[]
  /** Next in-memory known IDs set (contains every item seen in hydrated sources). */
  nextKnownIds: Set<string>
  /** Next persisted announced map (only updated when `arrivals.length > 0`). */
  nextAnnouncedMap: ReadTimestampMap
  announcedChanged: boolean
}

/**
 * Pure arrival detector:
 * - While a source is still hydrating its initial snapshot, its existing items are seeded silently into `knownIds`
 *   so cold-booting with old unread reminders lights up the top-bar badge without blasting a popup.
 *   Exception: an unannounced item created very recently (`now - createdAt <= freshWindowMs`) or explicitly pushed
 *   via the `local` / freshly-triggered `reminder` channel still surfaces once.
 * - Once a source has seeded, ANY new unread item ID not yet in `knownIds` pops the Top-Bar Notification Box!
 */
export function computeArrivalBatch(opts: {
  items: readonly ReminderFeedItem[]
  knownIds: ReadonlySet<string>
  announcedMap: ReadTimestampMap
  seededSources: ReadonlySet<ReminderSource>
  now: number
  mountTime: number
  freshWindowMs?: number
}): ArrivalComputation {
  const { items, knownIds, announcedMap, seededSources, now, mountTime, freshWindowMs = FRESH_WINDOW_MS } = opts
  const nextKnownIds = new Set(knownIds)
  const arrivals: ReminderFeedItem[] = []
  let announcedChanged = false
  let nextAnnouncedMap = announcedMap

  for (const item of items) {
    const alreadyKnown = knownIds.has(item.id)
    nextKnownIds.add(item.id)
    const alreadyAnnounced = announcedMap[item.id] !== undefined
    if (alreadyKnown || item.read || alreadyAnnounced) continue

    const isSeeded = seededSources.has(item.source)
    const isFreshRecent = item.createdAt > 0 && now - item.createdAt >= -30_000 && now - item.createdAt <= freshWindowMs
    // Unannounced unread periodic reports (or quiet-digest summaries pointing to a report doc) generated while the user
    // was away (e.g. 23:03 / 07:30) still surface ONCE on app open within 24 hours so users never miss their daily report.
    const isUnannouncedReport =
      item.source === 'notification'
      && (isReportNotificationKind(item.notificationKind) || (item.notificationKind === 'quiet_digest' && item.target.page === 'docs'))
      && item.createdAt > 0
      && now - item.createdAt >= -30_000
      && now - item.createdAt <= REPORT_CATCHUP_WINDOW_MS
    const isImmediateChannel =
      item.source === 'local'
      || (item.source === 'reminder' && item.createdAt >= mountTime)

    if (isSeeded || isImmediateChannel || isFreshRecent || isUnannouncedReport) {
      arrivals.push(item)
      if (!announcedChanged) nextAnnouncedMap = { ...announcedMap }
      nextAnnouncedMap[item.id] = now
      announcedChanged = true
    }
  }

  if (announcedChanged) {
    const activeIds = new Set(items.map((x) => x.id))
    nextAnnouncedMap = pruneTimestampMap(nextAnnouncedMap, now, ANNOUNCED_KEEP_MS, ANNOUNCED_MAX_MAP, activeIds)
  }

  return { arrivals, nextKnownIds, nextAnnouncedMap, announcedChanged }
}

/**
 * Merge local and server-authoritative read receipt maps, keeping the newest timestamp per key.
 * Server-authoritative keys (`remote`) and `pinnedKeys` are NEVER evicted by client-side age pruning.
 */
export function mergeReadMaps(
  local: Readonly<ReadTimestampMap>,
  remote: Readonly<ReadTimestampMap>,
  now = Date.now(),
  pinnedKeys?: ReadonlySet<string>,
): ReadTimestampMap {
  const merged: ReadTimestampMap = {}
  const protectedKeys = new Set<string>(pinnedKeys ?? [])
  for (const [k, ts] of Object.entries(local)) {
    if (typeof ts === 'number' && Number.isFinite(ts)) merged[k] = ts
  }
  for (const [k, ts] of Object.entries(remote)) {
    if (typeof ts !== 'number' || !Number.isFinite(ts)) continue
    protectedKeys.add(k)
    if (merged[k] === undefined || ts > merged[k]!) merged[k] = ts
  }
  return pruneTimestampMap(merged, now, READ_RECEIPT_KEEP_MS, READ_RECEIPT_MAX_MAP, protectedKeys)
}

/**
 * Pure matcher returning every currently-unread reminder item whose underlying content
 * the user is actively viewing right now (Chat session, Inbox card, or Document).
 * Viewing marks the notification read immediately across devices; deciding the next action stays in Inbox.
 */
export function matchingUnreadForViewedTarget(
  items: readonly ReminderFeedItem[],
  target: ViewedTarget | null | undefined,
): ReminderFeedItem[] {
  if (!target) return []
  const matched: ReminderFeedItem[] = []
  const seen = new Set<string>()
  const add = (item: ReminderFeedItem) => {
    if (item.read || seen.has(item.id)) return
    seen.add(item.id)
    matched.push(item)
  }

  if (target.kind === 'session') {
    const sid = target.sessionId.trim()
    if (!sid) return []
    const isChief = target.isChief === true
    const isSharedBotSession = isChief || target.isBotSession === true
    for (const item of items) {
      if (item.read) continue
      if (
        item.target.page === 'chat'
        && (item.target.param === sid || (isChief && item.target.param === 'se_chief'))
      ) {
        add(item)
        continue
      }
      if (item.sessionId === sid) {
        if (item.source === 'extraction' && item.acceptanceId && isSharedBotSession) continue
        add(item)
        continue
      }
      if (isChief && item.sessionId === 'se_chief') {
        add(item)
      }
    }
    return matched
  }

  if (target.kind === 'doc') {
    const norm = normalizeDocPathKey(target.docPath)
    if (!norm) return []
    for (const item of items) {
      if (item.read) continue
      if (item.target.page === 'docs' && normalizeDocPathKey(item.target.param) === norm) {
        add(item)
        continue
      }
      if (item.source === 'notification' && item.docPath === norm) {
        add(item)
      }
    }
    return matched
  }

  if (target.kind === 'inbox') {
    if (target.entries.length === 0) return []
    for (const entry of target.entries) {
      for (const item of items) {
        if (item.read) continue
        switch (entry.type) {
          case 'pending': {
            if (
              item.id === `inbox:${entry.sessionId}:${entry.requestId}`
              || (item.source === 'notification' && item.notificationKind === 'approval_waiting' && item.sessionId === entry.sessionId)
            ) add(item)
            break
          }
          case 'acceptance': {
            if (
              item.acceptanceId === entry.id
              || (item.source === 'notification' && item.target.page === 'inbox' && item.target.param === entry.id)
            ) add(item)
            break
          }
          case 'proposal': {
            if (item.id === `ext:prop:${entry.id}`) add(item)
            break
          }
          case 'candidate': {
            if (item.id === `ext:cand:${entry.id}`) add(item)
            break
          }
          case 'confirmation': {
            if (
              item.id === `ext:conf:${entry.id}`
              || (item.source === 'notification' && item.notificationRef === entry.id)
            ) add(item)
            break
          }
          case 'calsync': {
            const normDoc = normalizeDocPathKey(entry.docPath)
            if (
              item.id === `calsync:${entry.id}`
              || (item.source === 'notification' && item.notificationKind === 'calendar_conflict' && normDoc !== '' && item.docPath === normDoc)
            ) add(item)
            break
          }
          case 'review': {
            if (item.source === 'notification' && item.notificationId === entry.notificationId) add(item)
            break
          }
          case 'demo': {
            if (item.id === `demo:${entry.id}`) add(item)
            break
          }
        }
      }
    }
    return matched
  }

  if (target.kind === 'today') {
    for (const item of items) {
      if (item.read) continue
      if (
        item.source === 'notification'
        && (item.notificationKind === 'todo_due' || (item.notificationKind === 'reminder_due' && item.target.page === 'today'))
      ) {
        add(item)
        continue
      }
      if (item.source === 'reminder' && item.target.page === 'today') {
        add(item)
      }
    }
    return matched
  }

  if (target.kind === 'calendar') {
    for (const item of items) {
      if (item.read) continue
      if (item.source === 'notification' && (item.notificationKind === 'calendar_soon' || item.target.page === 'calendar')) {
        add(item)
      }
    }
    return matched
  }

  return matched
}

/** True when an incoming server notification's target is currently focused in the foreground window (suppress OS toast). */
export function isNotificationViewedByTargets(
  n: Pick<UserNotification, 'id' | 'kind' | 'ref'>,
  targets: readonly ViewedTarget[],
): boolean {
  if (targets.length === 0) return false
  const kind = (n.kind ?? '').trim()
  const ref = typeof n.ref === 'string' ? n.ref.trim() : ''
  const resolved = resolveNotificationTarget(n)
  const docPath = resolved.page === 'docs' && resolved.param
    ? normalizeDocPathKey(resolved.param)
    : (ref.startsWith('doc:') && ref.length > 4 ? normalizeDocPathKey(ref.slice(4)) : '')
  const sessionId = resolved.page === 'chat' && resolved.param
    ? resolved.param
    : (ref === 'se_chief' || ref.startsWith('ses_') ? ref : '')

  for (const vt of targets) {
    if (vt.kind === 'session') {
      if (sessionId && (sessionId === vt.sessionId || (vt.isChief && sessionId === 'se_chief'))) return true
    } else if (vt.kind === 'doc') {
      if (docPath && normalizeDocPathKey(vt.docPath) === docPath) return true
    } else if (vt.kind === 'today') {
      if (kind === 'todo_due' || (kind === 'reminder_due' && resolved.page === 'today')) return true
    } else if (vt.kind === 'calendar') {
      if (kind === 'calendar_soon' || resolved.page === 'calendar') return true
    } else if (vt.kind === 'inbox') {
      for (const e of vt.entries) {
        if (e.type === 'confirmation' && ref === e.id) return true
        if (e.type === 'acceptance' && resolved.page === 'inbox' && resolved.param === e.id) return true
        if (e.type === 'review' && e.notificationId === n.id) return true
        if (e.type === 'pending' && kind === 'approval_waiting' && sessionId === e.sessionId) return true
        if (e.type === 'calsync' && kind === 'calendar_conflict' && docPath && normalizeDocPathKey(e.docPath) === docPath) return true
      }
    }
  }
  return false
}

/** True when a pending `app_request` is currently focused in Chat or Inbox (suppress redundant OS toast). */
export function isPendingItemViewedByTargets(
  p: Pick<InboxPending, 'sessionId' | 'requestId'>,
  targets: readonly ViewedTarget[],
): boolean {
  for (const vt of targets) {
    if (vt.kind === 'session' && vt.sessionId === p.sessionId) return true
    if (vt.kind === 'inbox' && vt.entries.some((e) => e.type === 'pending' && e.sessionId === p.sessionId && e.requestId === p.requestId)) {
      return true
    }
  }
  return false
}

/** True when an extraction item (proposal / acceptance / blocker / todo candidate) is currently open in Inbox. */
export function isExtractionItemViewedByTargets(
  item: { key?: string; kind: 'proposal' | 'acceptance' | 'blocker' | 'reply' | 'candidate'; entityId?: string },
  targets: readonly ViewedTarget[],
): boolean {
  const derivedId = item.entityId
    ?? (item.key?.startsWith('ext:prop:') ? item.key.slice('ext:prop:'.length)
      : item.key?.startsWith('ext:cand:') ? item.key.slice('ext:cand:'.length)
      : item.key?.startsWith('ext:acc:') ? item.key.slice('ext:acc:'.length).split(':rep:')[0]
      : undefined)
  if (!derivedId) return false
  for (const vt of targets) {
    if (vt.kind !== 'inbox') continue
    for (const e of vt.entries) {
      if (item.kind === 'proposal' && e.type === 'proposal' && e.id === derivedId) return true
      if (item.kind === 'candidate' && e.type === 'candidate' && e.id === derivedId) return true
      if ((item.kind === 'acceptance' || item.kind === 'blocker' || item.kind === 'reply') && e.type === 'acceptance' && e.id === derivedId) return true
    }
  }
  return false
}

export interface NotificationDismissSpec {
  keys: string[]
  hashes: string[]
}

/** Build the exact tag/key + hash list needed to clear matching OS / Capacitor / SW / Electron notifications. */
export function notificationDismissSpec(items: readonly ReminderFeedItem[]): NotificationDismissSpec {
  const keys = new Set<string>()
  const hashes = new Set<string>()
  for (const item of items) {
    keys.add(item.id)
    if (item.notificationId !== undefined) keys.add(`notif:${item.notificationId}`)
    if (item.requestId) keys.add(`req:${item.requestId}`)
    if (item.acceptanceId) {
      keys.add(`acc:${item.acceptanceId}`)
      keys.add(`ext:acc:${item.acceptanceId}`)
    }
    if (item.id.startsWith('ext:prop:')) keys.add(`prop:${item.id.slice('ext:prop:'.length)}`)
    if (item.id.startsWith('ext:cand:')) keys.add(`cand:${item.id.slice('ext:cand:'.length)}`)
    if (item.id.startsWith('ext:conf:')) keys.add(`conf:${item.id.slice('ext:conf:'.length)}`)
    if (item.reminderId) keys.add(`rem:${item.reminderId}`)
    if (item.notificationKind === 'acceptance_stale' && item.target.page === 'inbox' && item.target.param) {
      keys.add(`acc:${item.target.param}`)
    }
    hashes.add(targetToHash(item.target))
    if (item.sessionId && (item.source === 'inbox' || item.source === 'notification' || item.source === 'reminder')) {
      hashes.add(`#/chat/${encodeURIComponent(item.sessionId)}`)
    }
  }
  return { keys: [...keys], hashes: [...hashes] }
}

export interface DesktopArrivalCoordination {
  /** Suppress the in-app arrival card below the top-right bell while the OS menu bar alert box owns arrival popups. */
  suppressInAppArrival: boolean
  /** Clear the renderer arrivalBanner after handing it off to the active OS menu bar alert host. */
  dismissAfterTrayHandoff: boolean
}

/**
 * Coordinate arrival popups between the in-app top-right notification bell and the Electron OS menu bar tray.
 * The top-right bell trigger, badge, pulse, and popover always remain visible on Desktop; only the auto-popping
 * arrival card yields to the menu bar alert box while menu bar alerts are active so the two never double-pop.
 */
export function resolveDesktopArrivalCoordination(input: {
  hasBridge: boolean
  trayStateLoaded: boolean
  trayActive: boolean
}): DesktopArrivalCoordination {
  if (!input.hasBridge) {
    return { suppressInAppArrival: false, dismissAfterTrayHandoff: false }
  }
  if (!input.trayStateLoaded) {
    return { suppressInAppArrival: true, dismissAfterTrayHandoff: false }
  }
  return {
    suppressInAppArrival: input.trayActive,
    dismissAfterTrayHandoff: input.trayActive,
  }
}
