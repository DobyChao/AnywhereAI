/**
 * "An Agent is waiting on you" notifications + app badge — driven by the live inbox (bugfix round 2026-11-22, follow-up).
 *
 * Why a global hook: a pending question/approval is raised in a session the user may not be looking at. The inbox page
 * cannot be the only voice, so the shell mounts this hook on every page (and even when the app is in the background).
 *
 * Rules that keep it non-annoying:
 *  - one notification per request id, ever (a `seen` map in localStorage survives reloads/restarts);
 *  - a request that was already pending before this install does notify once (that is exactly the "no reminder" gap),
 *    then never again;
 *  - answered/vanished requests leave the list; the `seen` entry is pruned after 7 days (max 500 entries);
 *  - notification text is the session title + what the agent asks; never invented content;
 *  - the badge mirrors the current count (desktop dock / PWA app badge).
 *
 * The pure planning rules live in `pendingNotifyPlan.ts` (no React/DOM) and are unit-tested by scripts/live-api.mjs.
 */
import { useEffect, useRef } from 'react'
import { useT } from './i18n'
import { notifyNow, setBadge } from './native'
import { useHub, useLiveMode } from './api'

declare global { interface Window { aaPendingSeen?: { get(): string | null; set(value: string): boolean } } }
import { inboxItemKey, useLiveInbox } from './api/inbox'
import { installLiveIngest } from '../features/live/liveIngest'
import { useExtractionInbox } from './api/extraction'
import { syncProviderName, useCalendarSync } from './api/calendarSync'
import { useNotificationState } from './notificationsPush'
import { claimOsNotificationSlot, getViewedTargets, isReminderKeyRead, useReminderReadState } from '../features/notifications/reminderReadStore'
import {
  isExtractionItemViewedByTargets,
  isPendingItemViewedByTargets,
  normalizeDocPathKey,
} from '../features/notifications/reminderCenterModel'
import {
  collectActivePendingSeenKeys,
  extNotification,
  isStaleForInitialNotify,
  newExtractionItems,
  newPendingItems,
  notificationFor,
  pruneSeenSafely,
  SEEN_KEY,
  type SeenMap,
} from './pendingNotifyPlan'

export { SEEN_KEY, newPendingItems, notificationFor, pruneSeen } from './pendingNotifyPlan'
export type { SeenMap } from './pendingNotifyPlan'
function loadSeen(): SeenMap {
  try {
    // Desktop shell: userData file, because the UI origin is a random loopback port (localStorage would reset each launch).
    const raw = window.aaPendingSeen ? window.aaPendingSeen.get() : localStorage.getItem(SEEN_KEY)
    const v = raw ? (JSON.parse(raw) as unknown) : null
    if (!v || typeof v !== 'object') return {}
    const out: SeenMap = {}
    for (const [k, at] of Object.entries(v as Record<string, unknown>)) if (typeof at === 'number') out[k] = at
    return out
  } catch { return {} }
}
function saveSeen(seen: SeenMap): void {
  try {
    const text = JSON.stringify(seen)
    if (window.aaPendingSeen) { window.aaPendingSeen.set(text); return }
    localStorage.setItem(SEEN_KEY, text)
  } catch { /* storage full: notifications just repeat */ }
}

/**
 * Mount once in the shell. Returns the current live pending count (0 in demo mode) so the nav badge and the dock badge
 * can share one source of truth with the notifications.
 */
export function usePendingNotifications(opts: { manageBadge?: boolean } = {}): number {
  const { manageBadge = true } = opts
  const hub = useHub()
  const live = useLiveMode()
  const inbox = useLiveInbox()
  // Proposals / acceptances / candidates share one store with the inbox page: one push-driven fetch feeds the badge, the toast and the list.
  const ext = useExtractionInbox()
  const calSync = useCalendarSync()
  const { hydrated: readsHydrated } = useReminderReadState()
  const notifState = useNotificationState()
  const t = useT()
  const seen = useRef<SeenMap | null>(null)
  const seenWasEmptyRef = useRef<boolean | null>(null)
  const initialHydratedRef = useRef({ inbox: false, ext: false, calsync: false })
  const latestStoresRef = useRef({ inbox, ext, calSync, notifState })
  latestStoresRef.current = { inbox, ext, calSync, notifState }

  const hubScope = live && hub ? `${hub.url}\u0000${hub.token}` : ''
  const prevHubScopeRef = useRef(hubScope)
  if (prevHubScopeRef.current !== hubScope) {
    prevHubScopeRef.current = hubScope
    initialHydratedRef.current = { inbox: false, ext: false, calsync: false }
  }

  const ensureSeen = (): SeenMap => {
    if (seen.current === null) {
      const loaded = loadSeen()
      seen.current = loaded
      seenWasEmptyRef.current = Object.keys(loaded).length === 0
    }
    return seen.current
  }

  const pruneAndSaveSeen = (next: SeenMap, now: number): void => {
    const cur = latestStoresRef.current
    const activeKeys = collectActivePendingSeenKeys({
      inbox: cur.inbox.data,
      extraction: cur.ext.data,
      calendarConflicts: cur.calSync.conflicts,
    })
    seen.current = pruneSeenSafely(next, now, {
      inboxLoaded: cur.inbox.hydrated && !cur.inbox.error,
      extLoaded: cur.ext.hydrated && !cur.ext.error,
      calSyncLoaded: cur.calSync.hydrated && !cur.calSync.error,
      activeKeys,
    })
    saveSeen(seen.current)
  }

  // The badge and the "an agent is waiting" notification must work on every page, not only where a chat view mounted the
  // mux: install the global frame ingest here (idempotent, no-op without a hub).
  useEffect(() => {
    if (live) installLiveIngest()
  }, [live])

  useEffect(() => {
    if (!live || !readsHydrated || !inbox.hydrated || inbox.loading || inbox.error) return
    const now = Date.now()
    const currentSeen = ensureSeen()
    const isInitial = !initialHydratedRef.current.inbox
    initialHydratedRef.current.inbox = true
    const seenWasEmpty = seenWasEmptyRef.current === true
    const fresh = newPendingItems(currentSeen, inbox.data)
    const viewed = getViewedTargets()
    const unreadFresh = fresh.filter(
      (i) =>
        !isReminderKeyRead(`inbox:${inboxItemKey(i)}`)
        && !isPendingItemViewedByTargets(i, viewed)
        && !isStaleForInitialNotify(i.askedAt, now, { initialHydration: isInitial, seenWasEmpty }),
    )
    if (unreadFresh.length > 0) {
      const { title, body } = notificationFor(t, unreadFresh)
      const first = unreadFresh[0]!
      const sameSession = unreadFresh.every((i) => i.sessionId === first.sessionId)
      const firstKey = sameSession ? `inbox:session:${first.sessionId}` : `inbox:${inboxItemKey(first)}`
      const tags = unreadFresh.flatMap((i) => [`inbox:${inboxItemKey(i)}`, `req:${i.requestId}`, `inbox:session:${i.sessionId}`])
      void notifyNow(title, body, {
        hash: `#/inbox/${encodeURIComponent(inboxItemKey(first))}`,
        key: firstKey,
        tags,
        category: 'approval',
      })
    }
    // Record all newly observed requests so already-read / stale items are also marked seen locally.
    if (fresh.length > 0) {
      const next = { ...currentSeen, ...Object.fromEntries(fresh.map((i) => [inboxItemKey(i), now])) }
      pruneAndSaveSeen(next, now)
    }
  }, [live, readsHydrated, inbox.hydrated, inbox.loading, inbox.error, inbox.data, t])

  useEffect(() => {
    if (!live || !readsHydrated || !ext.hydrated || ext.loading || ext.error) return
    const now = Date.now()
    const currentSeen = ensureSeen()
    const isInitial = !initialHydratedRef.current.ext
    initialHydratedRef.current.ext = true
    const seenWasEmpty = seenWasEmptyRef.current === true
    const fresh = newExtractionItems(currentSeen, ext.data, now)
    const freshConfs = (ext.data.confirmations ?? [])
      .filter((c) => currentSeen[`ext:conf:${c.id}`] === undefined)
      .map((c) => ({
        id: c.id,
        key: `ext:conf:${c.id}`,
        createdAt: c.createdAt,
        title: c.privacy === 'normal' ? (c.sessionTitle.trim() || t('inbox.live.untitled')) : t('inbox.extract.confirm.privateTitle'),
        label: t(c.action === 'agent_stop' ? 'inbox.extract.confirm.agentStop' : 'inbox.extract.confirm.sessionArchive'),
      }))
    if (fresh.length === 0 && freshConfs.length === 0) return
    const viewed = getViewedTargets()
    const readConfIds = new Set<string>()
    for (const n of latestStoresRef.current.notifState.items) {
      if (n.readAt != null && (n.kind ?? '').trim() === 'approval_waiting' && typeof n.ref === 'string' && n.ref.trim() !== '') {
        readConfIds.add(n.ref.trim())
      }
    }
    const unreadFresh = fresh.filter(
      (n) =>
        !isReminderKeyRead(n.key)
        && !isExtractionItemViewedByTargets(n, viewed)
        && !isStaleForInitialNotify(n.createdAt, now, { initialHydration: isInitial, seenWasEmpty }),
    )
    const unreadConfs = freshConfs.filter((c) => {
      if (isReminderKeyRead(c.key) || readConfIds.has(c.id)) return false
      if (viewed.some((vt) => vt.kind === 'inbox' && vt.entries.some((e) => e.type === 'confirmation' && e.id === c.id))) return false
      if (isStaleForInitialNotify(c.createdAt, now, { initialHydration: isInitial, seenWasEmpty })) return false
      return claimOsNotificationSlot(`conf:${c.id}`)
    })
    if (unreadFresh.length > 0) {
      const { title, body } = extNotification(t, unreadFresh)
      const first = unreadFresh[0]!
      const tags = unreadFresh.flatMap((n) => {
        const list = [n.key]
        if (n.entityId) {
          if (n.kind === 'proposal') list.push(`prop:${n.entityId}`)
          else if (n.kind === 'candidate') list.push(`cand:${n.entityId}`)
          else list.push(`acc:${n.entityId}`, `ext:acc:${n.entityId}`)
        }
        return list
      })
      void notifyNow(title, body, {
        hash: first.entityId ? `#/inbox/${encodeURIComponent(first.entityId)}` : '#/inbox',
        key: first.key,
        tags,
        category: 'proactive',
      })
    }
    if (unreadConfs.length > 0) {
      const first = unreadConfs[0]!
      const total = unreadConfs.length
      const title = t('inbox.notify.ext.title')
      const body = total > 1
        ? t('inbox.notify.ext.more', { n: total, first: first.title || first.label })
        : t('inbox.notify.ext.body', { kind: first.label, title: first.title })
      void notifyNow(title, body, {
        hash: `#/inbox/${encodeURIComponent(first.id)}`,
        key: first.key,
        tags: unreadConfs.flatMap((c) => [c.key, `conf:${c.id}`]),
        category: 'approval',
      })
    }
    const keys = [...fresh.map((n) => n.key), ...freshConfs.map((n) => n.key)]
    pruneAndSaveSeen({ ...currentSeen, ...Object.fromEntries(keys.map((k) => [k, now])) }, now)
  }, [live, readsHydrated, ext.hydrated, ext.loading, ext.error, ext.data, t])

  useEffect(() => {
    if (!live || !readsHydrated || !calSync.hydrated || calSync.loading || calSync.error) return
    const now = Date.now()
    const currentSeen = ensureSeen()
    const isInitial = !initialHydratedRef.current.calsync
    initialHydratedRef.current.calsync = true
    const seenWasEmpty = seenWasEmptyRef.current === true
    const unseen = calSync.conflicts.filter((c) => currentSeen[`calsync:${c.id}`] === undefined)
    if (unseen.length === 0) return
    const viewed = getViewedTargets()
    const readCalDocs = new Set<string>()
    for (const n of latestStoresRef.current.notifState.items) {
      if (n.readAt != null && (n.kind ?? '').trim() === 'calendar_conflict' && typeof n.ref === 'string' && n.ref.trim().startsWith('doc:')) {
        const norm = normalizeDocPathKey(n.ref.trim().slice(4))
        if (norm) readCalDocs.add(norm)
      }
    }
    const unreadUnseen = unseen.filter((c) => {
      if (isReminderKeyRead(`calsync:${c.id}`)) return false
      if (viewed.some((vt) => vt.kind === 'inbox' && vt.entries.some((e) => e.type === 'calsync' && e.id === c.id))) return false
      const normDoc = normalizeDocPathKey(c.docPath)
      if (normDoc && readCalDocs.has(normDoc)) return false
      if (isStaleForInitialNotify(c.createdAt, now, { initialHydration: isInitial, seenWasEmpty })) return false
      return !normDoc || claimOsNotificationSlot(`calconf:${normDoc}`)
    })
    if (unreadUnseen.length > 0) {
      const first = unreadUnseen[0]!
      const firstTitle = first.remote.title || first.local.title || t('inbox.sync.kind')
      const provider = first.connectionName || syncProviderName(first.provider, t)
      const title = t('inbox.notify.sync.title')
      const body = unreadUnseen.length > 1
        ? t('inbox.notify.sync.more', { n: unreadUnseen.length, first: firstTitle })
        : t('inbox.notify.sync.body', { title: firstTitle, provider })
      void notifyNow(title, body, {
        hash: `#/inbox/${encodeURIComponent(first.id)}`,
        key: `calsync:${first.id}`,
        tags: unreadUnseen.map((c) => `calsync:${c.id}`),
        category: 'approval',
      })
    }
    pruneAndSaveSeen({ ...currentSeen, ...Object.fromEntries(unseen.map((c) => [`calsync:${c.id}`, now])) }, now)
  }, [live, readsHydrated, calSync.hydrated, calSync.loading, calSync.error, calSync.conflicts, t])

  const count = live ? inbox.count + ext.count + calSync.count : 0
  useEffect(() => { if (live && manageBadge) setBadge(count) }, [live, manageBadge, count])
  return count
}
