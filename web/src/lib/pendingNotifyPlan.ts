/**
 * Pure planning helpers for "an agent is waiting on you" notifications (no React, no DOM, no i18n import at runtime).
 * Own work; unit-tested by scripts/live-api.mjs.
 */
import type { TFn } from './i18n'
import { inboxItemKey, type InboxPending } from './api/inbox'
import { candidateCardsOf, isAcceptanceActiveForUser, isAcceptanceStaleNoReply, type ExtractionInboxData } from './api/extraction'

export const SEEN_KEY = 'aa.pending.seen'
export type SeenMap = Record<string, number>
export const STALE_INITIAL_NOTIFY_MS = 24 * 60 * 60 * 1000
export const EMPTY_SEEN_INITIAL_NOTIFY_MS = 2 * 60 * 1000

/**
 * Drop entries older than `keepMs`, cap the map (oldest out) so storage cannot grow without bound,
 * while NEVER evicting keys in `activeKeys` (still-pending items must never re-notify after 7 days).
 */
export function pruneSeen(
  seen: SeenMap,
  now: number,
  keepMs = 7 * 24 * 60 * 60 * 1000,
  max = 500,
  activeKeys?: ReadonlySet<string>,
): SeenMap {
  const pinned: [string, number][] = []
  const rest: [string, number][] = []
  for (const [k, at] of Object.entries(seen)) {
    if (!Number.isFinite(at)) continue
    if (activeKeys?.has(k)) pinned.push([k, at])
    else if (now - at < keepMs) rest.push([k, at])
  }
  rest.sort((a, b) => b[1] - a[1])
  const remainingCap = Math.max(0, max - pinned.length)
  return Object.fromEntries([...pinned, ...rest.slice(0, remainingCap)])
}

/** Collect all currently active seen-map keys across live Inbox, Extraction, and Calendar Sync stores. */
export function collectActivePendingSeenKeys(input: {
  inbox?: readonly InboxPending[]
  extraction?: ExtractionInboxData
  calendarConflicts?: readonly { id: string }[]
}): Set<string> {
  const keys = new Set<string>()
  for (const i of input.inbox ?? []) keys.add(inboxItemKey(i))
  if (input.extraction) {
    for (const p of input.extraction.proposals) keys.add(`ext:prop:${p.id}`)
    for (const a of input.extraction.acceptances) {
      keys.add(`ext:acc:${a.id}`)
      const lastAgentReply = a.replies && a.replies.length > 0
        ? [...a.replies].reverse().find((r) => r.by === 'agent')
        : undefined
      if (lastAgentReply) keys.add(`ext:acc:${a.id}:rep:${lastAgentReply.id}`)
    }
    for (const c of candidateCardsOf(input.extraction)) {
      if (c.kind === 'todo') keys.add(`ext:cand:${c.id}`)
    }
    for (const c of input.extraction.confirmations ?? []) keys.add(`ext:conf:${c.id}`)
  }
  for (const c of input.calendarConflicts ?? []) keys.add(`calsync:${c.id}`)
  return keys
}

/**
 * Prune `seen` without ever evicting:
 *  1) any key currently active in `activeKeys`, OR
 *  2) any key belonging to a store that has not finished loading cleanly yet.
 */
export function pruneSeenSafely(
  seen: SeenMap,
  now: number,
  opts: {
    inboxLoaded: boolean
    extLoaded: boolean
    calSyncLoaded: boolean
    activeKeys: ReadonlySet<string>
    keepMs?: number
    max?: number
  },
): SeenMap {
  const protectedKeys = new Set<string>(opts.activeKeys)
  for (const k of Object.keys(seen)) {
    if (k.startsWith('ext:')) {
      if (!opts.extLoaded) protectedKeys.add(k)
    } else if (k.startsWith('calsync:')) {
      if (!opts.calSyncLoaded) protectedKeys.add(k)
    } else if (!opts.inboxLoaded) {
      protectedKeys.add(k)
    }
  }
  return pruneSeen(seen, now, opts.keepMs ?? 7 * 24 * 60 * 60 * 1000, opts.max ?? 500, protectedKeys)
}

/** True when an item discovered during initial store hydration is too old to blast an OS popup. */
export function isStaleForInitialNotify(
  createdAt: number | undefined,
  now: number,
  opts: { initialHydration: boolean; seenWasEmpty: boolean; staleMs?: number; emptySeenMs?: number },
): boolean {
  if (!opts.initialHydration) return false
  if (typeof createdAt !== 'number' || !Number.isFinite(createdAt) || createdAt <= 0) return false
  const threshold = opts.seenWasEmpty
    ? (opts.emptySeenMs ?? EMPTY_SEEN_INITIAL_NOTIFY_MS)
    : (opts.staleMs ?? STALE_INITIAL_NOTIFY_MS)
  return now - createdAt > threshold
}

/** Requests the user has never been told about (identity = session + request id). */
export function newPendingItems(seen: SeenMap, items: readonly InboxPending[]): InboxPending[] {
  return items.filter((i) => seen[inboxItemKey(i)] === undefined)
}

/** One notification for the whole batch: the session title plus what is being asked (or how many are waiting). */
export function notificationFor(t: TFn, items: readonly InboxPending[]): { title: string; body: string } {
  const first = items[0]
  const title = t('inbox.notify.title')
  if (!first) return { title, body: '' }
  const who = first.title?.trim() || t('inbox.live.untitled')
  const asks = (first.action ?? first.detail ?? '').replace(/\s+/g, ' ').trim()
  const body = items.length > 1
    ? t('inbox.notify.more', { n: items.length, first: who })
    : t('inbox.notify.body', { title: who, asks: asks.slice(0, 180) })
  return { title, body }
}

/** One thing in the extraction queue that is waiting on the user (proposal / blocker / delivery acceptance / reply / todo candidate). */
export interface ExtNotice { key: string; kind: 'proposal' | 'acceptance' | 'blocker' | 'reply' | 'candidate'; title: string; entityId?: string; urgent?: boolean; createdAt?: number }

function localYmd(ms: number): string {
  const d = new Date(ms)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${String(y)}-${m}-${day}`
}

/** True when a pending `todo` candidate is high-priority or due today / overdue. */
export function isUrgentTodoPayload(payload: unknown, now = Date.now()): boolean {
  if (!payload || typeof payload !== 'object') return false
  const line = (payload as { line?: unknown }).line
  if (!line || typeof line !== 'object') return false
  const prio = typeof (line as { prio?: unknown }).prio === 'string' ? String((line as { prio?: unknown }).prio).trim().toLowerCase() : ''
  if (prio === 'high') return true
  const due = typeof (line as { due?: unknown }).due === 'string' ? String((line as { due?: unknown }).due).trim() : ''
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(due)
  if (m && m[1]! <= localYmd(now)) return true
  return false
}

/**
 * Extraction items the user has never been told about.
 * - Task candidates wait on Anywhere (excluded).
 * - Document patch candidates (`doc_patch`) stay silent L3 in Inbox (excluded from OS push noise).
 * - Todo candidates (`todo`) DO notify so urgent or time-sensitive todos are never missed.
 */
export function newExtractionItems(seen: SeenMap, data: ExtractionInboxData, now = Date.now()): ExtNotice[] {
  const out: ExtNotice[] = []
  for (const p of data.proposals) out.push({ key: `ext:prop:${p.id}`, kind: 'proposal', title: p.title, entityId: p.id, urgent: p.risk === 'high', createdAt: p.updatedAt || p.createdAt || 0 })
  for (const a of data.acceptances) {
    // Waiting-on-assistant cards are inactive; stale cards notify via the dedicated server `acceptance_stale` row.
    if (!isAcceptanceActiveForUser(a) || isAcceptanceStaleNoReply(a)) continue
    const baseKey = `ext:acc:${a.id}`
    const isBlocker = a.cardKind === 'blocker'
    const baseTitle = (a.title ?? a.actionNeeded ?? a.summary ?? '').replace(/\s+/g, ' ').trim().slice(0, 80)
    const lastAgentReply = a.replies && a.replies.length > 0
      ? [...a.replies].reverse().find((r) => r.by === 'agent')
      : undefined
    const activeAt = lastAgentReply
      ? (lastAgentReply.createdAt || a.updatedAt || a.createdAt || 0)
      : (a.updatedAt || a.createdAt || 0)
    // Skip items already marked read on this or another device.
    if (a.readAt !== undefined && a.readAt >= activeAt) continue
    if (lastAgentReply) {
      const repKey = `ext:acc:${a.id}:rep:${lastAgentReply.id}`
      if (seen[repKey] === undefined) {
        const owner = a.ownerName?.trim() || 'Anywhere'
        const preview = lastAgentReply.text.replace(/\s+/g, ' ').trim().slice(0, 60)
        out.push({ key: repKey, kind: 'reply', title: preview ? `${owner}：${preview}` : baseTitle, entityId: a.id, urgent: true, createdAt: activeAt })
      }
    } else if (seen[baseKey] === undefined) {
      out.push({ key: baseKey, kind: isBlocker ? 'blocker' : 'acceptance', title: baseTitle, entityId: a.id, urgent: isBlocker, createdAt: activeAt })
    }
  }
  for (const c of candidateCardsOf(data)) {
    if (c.kind !== 'todo') continue
    out.push({ key: `ext:cand:${c.id}`, kind: 'candidate', title: c.title, entityId: c.id, urgent: isUrgentTodoPayload(c.payload, now), createdAt: c.createdAt || 0 })
  }
  return out.filter((n) => seen[n.key] === undefined)
}

export function extNotification(t: TFn, items: readonly ExtNotice[]): { title: string; body: string } {
  const first = items[0]
  const title = t('inbox.notify.ext.title')
  if (!first) return { title, body: '' }
  const label = t(`inbox.notify.ext.${first.kind}`)
  const body = items.length > 1
    ? t('inbox.notify.ext.more', { n: items.length, first: first.title || label })
    : t('inbox.notify.ext.body', { kind: label, title: first.title })
  return { title, body }
}
