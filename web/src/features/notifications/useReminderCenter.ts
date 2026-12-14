/**
 * React hook powering the Top-Bar Reminder Center, Arrival Notification Box, and Desktop Menu Bar.
 * Aggregates existing live/demo stores, syncs cross-device read receipts via the Hub,
 * automatically marks notifications read the moment the user views the underlying session/inbox card/doc,
 * and clears delivered OS notifications across devices.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { PageId } from '../../lib/router'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { useDemoMode, useHub, useLiveMode } from '../../lib/api'
import { useLiveInbox } from '../../lib/api/inbox'
import { activeAcceptancesOf, markAcceptanceRead, useExtractionInbox } from '../../lib/api/extraction'
import { syncProviderName, useCalendarSync } from '../../lib/api/calendarSync'
import { dismissNativeNotifications } from '../../lib/native'
import {
  markAllUserNotificationsRead,
  markUserNotificationRead,
  refreshUserNotifications,
  useNotificationState,
} from '../../lib/notificationsPush'
import { useTriggeredReminders } from '../../lib/reminders'
import { useLocalReminders } from './localReminderBus'
import {
  ANNOUNCED_KEEP_MS,
  ANNOUNCED_MAX_MAP,
  buildDemoReminderFeed,
  buildLiveReminderFeed,
  computeArrivalBatch,
  matchingUnreadForViewedTarget,
  notificationDismissSpec,
  pruneTimestampMap,
  REMINDER_ANNOUNCED_KEY,
  type ReadTimestampMap,
  type ReminderFeedItem,
  type ReminderSource,
} from './reminderCenterModel'
import {
  markReminderKeysRead,
  refreshReminderReads,
  useReminderReadState,
  useViewedTargets,
} from './reminderReadStore'

function loadAnnouncedMap(): ReadTimestampMap {
  try {
    if (typeof localStorage === 'undefined') return {}
    const raw = localStorage.getItem(REMINDER_ANNOUNCED_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object') return {}
    const out: ReadTimestampMap = {}
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isFinite(v)) out[k] = v
    }
    return pruneTimestampMap(out, Date.now(), ANNOUNCED_KEEP_MS, ANNOUNCED_MAX_MAP)
  } catch { return {} }
}

function saveAnnouncedMap(map: ReadTimestampMap): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(REMINDER_ANNOUNCED_KEY, JSON.stringify(map))
  } catch { /* best effort */ }
}

function needsServerReadKey(item: ReminderFeedItem): boolean {
  if (item.source === 'inbox' || item.source === 'calsync' || item.source === 'reminder') return true
  if (item.source === 'extraction' && !item.acceptanceId) return true
  return false
}

export interface ArrivalBannerState {
  items: ReminderFeedItem[]
  arrivedAt: number
  seq: number
}

export interface ReminderCenterController {
  items: ReminderFeedItem[]
  unreadItems: ReminderFeedItem[]
  unreadCount: number
  /** Server-unread count for user_notifications + triggered reminders (kept for backwards compatibility). */
  extraUnreadCount: number
  arrivalBanner: ArrivalBannerState | null
  pulseSeq: number
  markRead: (item: ReminderFeedItem, opts?: { localOnly?: boolean }) => void
  markAllRead: () => void
  openItem: (item: ReminderFeedItem, go: (page: PageId, param?: string) => void) => void
  dismissArrival: () => void
  refresh: () => void
}

export function useReminderCenter(opts: { enabled?: boolean } = {}): ReminderCenterController {
  const { enabled = true } = opts
  const hub = useHub()
  const live = useLiveMode()
  const demo = useDemoMode()
  const t = useT()
  const { inbox: demoInbox } = useStore()
  const notifState = useNotificationState()
  const triggeredReminders = useTriggeredReminders()
  const liveInbox = useLiveInbox()
  const ext = useExtractionInbox()
  const calSync = useCalendarSync()
  const localNotices = useLocalReminders()
  const { reads: readMap, hydrated: readsHydrated } = useReminderReadState()
  const viewedTargets = useViewedTargets()

  const [arrivalBanner, setArrivalBanner] = useState<ArrivalBannerState | null>(null)
  const [pulseSeq, setPulseSeq] = useState(0)

  const mountTimeRef = useRef(Date.now())
  const knownIdsRef = useRef<Set<string>>(new Set())
  const announcedMapRef = useRef<ReadTimestampMap | null>(null)
  const seededSourcesRef = useRef<Set<ReminderSource>>(new Set())
  const seqRef = useRef(0)
  const prevUnreadByIdRef = useRef<Map<string, ReminderFeedItem>>(new Map())

  // Reset hydration tracking when switching between Demo and Live mode or switching hubs.
  const scopeKey = live ? `live:${hub?.url ?? ''}\u0000${hub?.token ?? ''}` : (demo ? 'demo' : 'none')
  const prevScopeRef = useRef(scopeKey)
  useEffect(() => {
    if (prevScopeRef.current === scopeKey) return
    prevScopeRef.current = scopeKey
    mountTimeRef.current = Date.now()
    knownIdsRef.current = new Set()
    seededSourcesRef.current = new Set()
    prevUnreadByIdRef.current = new Map()
    setArrivalBanner(null)
  }, [scopeKey])

  const items = useMemo<ReminderFeedItem[]>(() => {
    if (live) {
      return buildLiveReminderFeed({
        notifications: notifState.items,
        triggeredReminders,
        liveInbox: liveInbox.data,
        extraction: ext.data,
        calendarConflicts: calSync.conflicts,
        localNotices,
        readMap,
        t,
        providerLabel: (p) => syncProviderName(p, t),
      })
    }
    if (!demo) {
      return []
    }
    return buildDemoReminderFeed({
      demoInbox,
      localNotices,
      readMap,
      t,
    })
  }, [
    live,
    demo,
    notifState.items,
    triggeredReminders,
    liveInbox.data,
    ext.data,
    calSync.conflicts,
    localNotices,
    demoInbox,
    readMap,
    t,
  ])

  const unreadItems = useMemo(() => items.filter((x) => !x.read), [items])
  const unreadCount = unreadItems.length
  const extraUnreadCount = useMemo(() => {
    const activeAccIds = new Set(activeAcceptancesOf(ext.data).map((a) => a.id))
    return unreadItems.filter((x) => {
      if (x.source === 'reminder' || x.source === 'local') return true
      if (x.source !== 'notification') return false
      if (x.notificationKind === 'acceptance_stale' && x.target.page === 'inbox' && x.target.param && activeAccIds.has(x.target.param)) {
        return false
      }
      return true
    }).length
  }, [unreadItems, ext.data])

  // Detect brand-new unread arrivals and surface the anchored Top-Bar Notification Box / Menu Bar Alert.
  useEffect(() => {
    if (!enabled) return
    // Wait until server-authoritative read receipts have loaded before seeding or popping live arrivals,
    // so items already read on another device or >7 days ago never flash as brand-new arrivals.
    if (live && !readsHydrated) return
    const now = Date.now()
    announcedMapRef.current ??= loadAnnouncedMap()

    const { arrivals, nextKnownIds, nextAnnouncedMap, announcedChanged } = computeArrivalBatch({
      items,
      knownIds: knownIdsRef.current,
      announcedMap: announcedMapRef.current,
      seededSources: seededSourcesRef.current,
      now,
      mountTime: mountTimeRef.current,
    })
    knownIdsRef.current = nextKnownIds
    if (announcedChanged) {
      announcedMapRef.current = nextAnnouncedMap
      saveAnnouncedMap(nextAnnouncedMap)
    }

    // Mark each live source as seeded ONLY after its first real fetch has succeeded (`hydrated === true`)
    // and its initial snapshot has been absorbed into `knownIdsRef` (never seed on a 502 / network failure!).
    if (live) {
      if (notifState.hydrated) seededSourcesRef.current.add('notification')
      if (liveInbox.hydrated) seededSourcesRef.current.add('inbox')
      if (ext.hydrated) seededSourcesRef.current.add('extraction')
      if (calSync.hydrated) seededSourcesRef.current.add('calsync')
      seededSourcesRef.current.add('reminder')
      seededSourcesRef.current.add('local')
    } else {
      seededSourcesRef.current.add('demo')
      seededSourcesRef.current.add('local')
    }

    if (arrivals.length > 0) {
      // Do not pop arrival banners for items the user is already actively looking at right now.
      const suppressedIds = new Set<string>()
      for (const vt of viewedTargets) {
        for (const m of matchingUnreadForViewedTarget(arrivals, vt)) suppressedIds.add(m.id)
      }
      const visibleArrivals = suppressedIds.size > 0 ? arrivals.filter((a) => !suppressedIds.has(a.id)) : arrivals
      if (visibleArrivals.length > 0) {
        seqRef.current += 1
        const seq = seqRef.current
        setPulseSeq(seq)
        setArrivalBanner((prev) => {
          const merged = [...visibleArrivals]
          if (prev) {
            const ids = new Set(merged.map((x) => x.id))
            for (const old of prev.items) {
              if (!ids.has(old.id)) merged.push(old)
            }
          }
          return { items: merged.slice(0, 5), arrivedAt: now, seq }
        })
      }
    }
  }, [
    enabled,
    live,
    readsHydrated,
    items,
    viewedTargets,
    notifState.hydrated,
    liveInbox.hydrated,
    ext.hydrated,
    calSync.hydrated,
  ])

  // Keep arrivalBanner synced if any item inside it gets resolved or marked read elsewhere.
  useEffect(() => {
    setArrivalBanner((prev) => {
      if (!prev) return null
      const unreadById = new Map(unreadItems.map((x) => [x.id, x]))
      const stillUnread = prev.items
        .map((x) => unreadById.get(x.id))
        .filter((x): x is ReminderFeedItem => x !== undefined)
      if (stillUnread.length === 0) return null
      if (stillUnread.length === prev.items.length && stillUnread.every((x, i) => x === prev.items[i])) return prev
      return { ...prev, items: stillUnread }
    })
  }, [unreadItems])

  // Cross-device OS notification cleanup: whenever an unread item transitions to read or disappears
  // (e.g., read on Desktop while Phone is idle), remove its delivered notification from this device's OS tray too.
  useEffect(() => {
    const currentById = new Map(unreadItems.map((x) => [x.id, x]))
    const prev = prevUnreadByIdRef.current
    const cleared: ReminderFeedItem[] = []
    for (const [id, oldItem] of prev.entries()) {
      if (!currentById.has(id)) cleared.push(oldItem)
    }
    prevUnreadByIdRef.current = currentById
    if (cleared.length > 0) {
      const spec = notificationDismissSpec(cleared)
      void dismissNativeNotifications(spec)
    }
  }, [unreadItems])

  const markItemsRead = useCallback((batch: readonly ReminderFeedItem[], callOpts?: { localOnly?: boolean }) => {
    if (batch.length === 0) return
    const localOnly = callOpts?.localOnly === true
    const serverReadKeys: string[] = []
    const localOnlyKeys: string[] = []
    const notifIds = new Set<number>()
    const accIds = new Set<string>()
    const batchIdSet = new Set<string>()

    for (const item of batch) {
      batchIdSet.add(item.id)
      if (!localOnly && live) {
        if (item.notificationId !== undefined) {
          notifIds.add(item.notificationId)
        }
        if (item.source === 'notification' && item.notificationId !== undefined) {
          if (item.notificationKind === 'acceptance_stale' && item.target.page === 'inbox' && item.target.param) {
            accIds.add(item.target.param)
          }
          localOnlyKeys.push(item.id)
        } else if (item.source === 'extraction' && item.acceptanceId) {
          accIds.add(item.acceptanceId)
          localOnlyKeys.push(item.id)
        } else if (needsServerReadKey(item)) {
          serverReadKeys.push(item.id)
        } else {
          localOnlyKeys.push(item.id)
        }
      } else {
        localOnlyKeys.push(item.id)
      }
    }

    for (const id of notifIds) void markUserNotificationRead(id)
    for (const accId of accIds) void markAcceptanceRead(accId)
    if (serverReadKeys.length > 0) markReminderKeysRead(serverReadKeys, { syncServer: true })
    if (localOnlyKeys.length > 0) markReminderKeysRead(localOnlyKeys, { syncServer: false })

    const spec = notificationDismissSpec(batch)
    void dismissNativeNotifications(spec)

    setArrivalBanner((prev) => {
      if (!prev) return null
      const rest = prev.items.filter((x) => !batchIdSet.has(x.id))
      return rest.length > 0 ? { ...prev, items: rest } : null
    })
  }, [live])

  // Auto-mark matching unread notifications read the instant the user views a Chat session, Inbox card, or Doc.
  useEffect(() => {
    if (!enabled || viewedTargets.length === 0 || unreadItems.length === 0) return
    const matched: ReminderFeedItem[] = []
    const seen = new Set<string>()
    for (const vt of viewedTargets) {
      for (const item of matchingUnreadForViewedTarget(unreadItems, vt)) {
        if (seen.has(item.id)) continue
        seen.add(item.id)
        matched.push(item)
      }
    }
    if (matched.length > 0) markItemsRead(matched)
  }, [enabled, viewedTargets, unreadItems, markItemsRead])

  const markRead = useCallback((item: ReminderFeedItem, callOpts?: { localOnly?: boolean }) => {
    markItemsRead([item], callOpts)
  }, [markItemsRead])

  const markAllRead = useCallback(() => {
    if (unreadItems.length === 0) {
      setArrivalBanner(null)
      void dismissNativeNotifications({ all: true })
      return
    }
    if (live) {
      if (unreadItems.some((x) => x.source === 'notification' || x.notificationId !== undefined)) {
        void markAllUserNotificationsRead()
      }
      const accIds = new Set<string>()
      const serverReadKeys: string[] = []
      const localOnlyKeys: string[] = []
      for (const x of unreadItems) {
        if (x.source === 'extraction' && x.acceptanceId) {
          accIds.add(x.acceptanceId)
          localOnlyKeys.push(x.id)
        } else if (x.source === 'notification') {
          if (x.notificationKind === 'acceptance_stale' && x.target.page === 'inbox' && x.target.param) {
            accIds.add(x.target.param)
          }
          localOnlyKeys.push(x.id)
        } else if (needsServerReadKey(x)) {
          serverReadKeys.push(x.id)
        } else {
          localOnlyKeys.push(x.id)
        }
      }
      for (const accId of accIds) void markAcceptanceRead(accId)
      if (serverReadKeys.length > 0) markReminderKeysRead(serverReadKeys, { syncServer: true })
      if (localOnlyKeys.length > 0) markReminderKeysRead(localOnlyKeys, { syncServer: false })
    } else {
      markReminderKeysRead(unreadItems.map((x) => x.id), { syncServer: false })
    }
    void dismissNativeNotifications({ all: true })
    setArrivalBanner(null)
  }, [live, unreadItems])

  const dismissArrival = useCallback(() => {
    setArrivalBanner(null)
  }, [])

  const openItem = useCallback((item: ReminderFeedItem, go: (page: PageId, param?: string) => void) => {
    markRead(item)
    setArrivalBanner(null)
    go(item.target.page, item.target.param)
  }, [markRead])

  const refresh = useCallback(() => {
    if (!live) return
    void refreshUserNotifications()
    void refreshReminderReads()
    void liveInbox.refresh()
    void ext.refresh()
    void calSync.refresh()
  }, [live, liveInbox, ext, calSync])

  return {
    items,
    unreadItems,
    unreadCount,
    extraUnreadCount,
    arrivalBanner,
    pulseSeq,
    markRead,
    markAllRead,
    openItem,
    dismissArrival,
    refresh,
  }
}
