/**
 * Cross-device notification read-receipt store & active viewed-target registry.
 *
 * - Merges local optimistic read receipts (`localStorage`) with durable Hub receipts
 *   (`GET/POST /api/v1/reminders/reads`), syncing over `inbox_changed` SSE so reading an
 *   approval, acceptance, session, or doc on one device immediately clears the notification
 *   on Phone and Desktop Menu Bar alike.
 * - Tracks which session / inbox card / doc the user is actively viewing right now so
 *   `useReminderCenter` automatically marks matching unread notifications as read.
 */
import { useEffect, useState, useSyncExternalStore } from 'react'
import { hubClient, useHub } from '../../lib/api'
import { isApiError } from '../../lib/api/client'
import { clientStream } from '../../lib/api/clientStream'
import {
  mergeReadMaps,
  pruneTimestampMap,
  READ_RECEIPT_KEEP_MS,
  READ_RECEIPT_MAX_MAP,
  REMINDER_READ_KEY,
  type ReadTimestampMap,
  type ViewedTarget,
} from './reminderCenterModel'

const READ_POLL_MS = 30_000
const PUSH_DEBOUNCE_MS = 150
const MAX_READ_SYNC_CHUNK = 200

/** Split deduplicated read keys into <=200 chunks matching `POST /api/v1/reminders/reads` batch limits. */
export function chunkReadKeys(keys: readonly string[], chunkSize = MAX_READ_SYNC_CHUNK): string[][] {
  const size = Math.max(1, chunkSize)
  const out: string[][] = []
  for (let i = 0; i < keys.length; i += size) out.push(keys.slice(i, i + size))
  return out
}

function loadLocalMap(): ReadTimestampMap {
  try {
    if (typeof localStorage === 'undefined') return {}
    const raw = localStorage.getItem(REMINDER_READ_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object') return {}
    const out: ReadTimestampMap = {}
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isFinite(v)) out[k] = v
    }
    return pruneTimestampMap(out, Date.now(), READ_RECEIPT_KEEP_MS, READ_RECEIPT_MAX_MAP)
  } catch {
    return {}
  }
}

function saveLocalMap(map: ReadTimestampMap): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(REMINDER_READ_KEY, JSON.stringify(map))
  } catch { /* best effort */ }
}

function sameReadMap(a: Readonly<ReadTimestampMap>, b: Readonly<ReadTimestampMap>): boolean {
  const ak = Object.keys(a)
  const bk = Object.keys(b)
  if (ak.length !== bk.length) return false
  for (const k of ak) if (a[k] !== b[k]) return false
  return true
}

export interface ReminderReadState {
  reads: ReadTimestampMap
  /** True when no live hub is active OR initial `/api/v1/reminders/reads` has settled (200 or legacy 404/405/501). */
  hydrated: boolean
}

function isLegacyMissingReadsEndpoint(err: unknown): boolean {
  if (!isApiError(err)) return false
  return err.status === 404 || err.status === 405 || err.status === 501 || err.code === 'E_NOT_FOUND' || err.code === 'E_UNSUPPORTED_METHOD'
}

interface ReminderReadInternalSnapshot extends ReminderReadState {
  hubKey: string
}

class ReminderReadStore {
  private localMap: ReadTimestampMap = loadLocalMap()
  private serverMap: ReadTimestampMap = {}
  private hydrated = false
  private snap: ReminderReadInternalSnapshot = { reads: this.localMap, hydrated: false, hubKey: '' }
  private readonly subs = new Set<() => void>()
  private refs = 0
  private hubKey = ''
  private teardown: (() => void) | null = null
  private inflight: Promise<void> | null = null
  private again = false
  private pushTimer: number | null = null
  private lastAt = 0

  getSnapshot = (): ReadTimestampMap => this.snap.reads
  getStateSnapshot = (): ReminderReadInternalSnapshot => this.snap
  subscribe = (fn: () => void): (() => void) => {
    this.subs.add(fn)
    return () => { this.subs.delete(fn) }
  }

  private recompute(): void {
    const nextReads = mergeReadMaps(this.localMap, this.serverMap, Date.now())
    const readsSame = sameReadMap(this.snap.reads, nextReads)
    const hydratedSame = this.snap.hydrated === this.hydrated && this.snap.hubKey === this.hubKey
    if (readsSame && hydratedSame) return
    this.snap = { reads: readsSame ? this.snap.reads : nextReads, hydrated: this.hydrated, hubKey: this.hubKey }
    for (const fn of [...this.subs]) fn()
  }

  acquire(hubKey: string): () => void {
    this.refs++
    if (this.hubKey !== hubKey) {
      this.stop()
      this.hubKey = hubKey
      this.start()
    } else if (this.teardown === null) {
      this.start()
    }
    return () => {
      this.refs--
      if (this.refs <= 0) {
        this.refs = 0
        this.stop()
        this.hubKey = ''
      }
    }
  }

  private start(): void {
    this.serverMap = {}
    this.hydrated = false
    this.recompute()
    void this.load()
    const poll = window.setInterval(() => { void this.load() }, READ_POLL_MS)
    const onVis = () => {
      if (document.visibilityState !== 'hidden' && Date.now() - this.lastAt > READ_POLL_MS / 2) this.schedule()
    }
    document.addEventListener('visibilitychange', onVis)
    const stream = clientStream()
    let last = stream.state
    const offInbox = stream.subscribeInbox(() => this.schedule())
    const offReset = stream.subscribeReset(() => this.schedule(1_500))
    const offState = stream.onState((st) => {
      if (st === 'live' && last !== 'live' && stream.shouldReconcileRest()) this.schedule(1_500)
      last = st
    })
    this.teardown = () => {
      window.clearInterval(poll)
      document.removeEventListener('visibilitychange', onVis)
      offInbox()
      offReset()
      offState()
      if (this.pushTimer !== null) {
        window.clearTimeout(this.pushTimer)
        this.pushTimer = null
      }
    }
  }

  private stop(): void {
    this.teardown?.()
    this.teardown = null
    this.inflight = null
    this.again = false
    this.serverMap = {}
    this.hydrated = false
    this.hubKey = ''
    this.recompute()
  }

  private schedule(delayMs = PUSH_DEBOUNCE_MS): void {
    if (this.pushTimer !== null) return
    this.pushTimer = window.setTimeout(() => {
      this.pushTimer = null
      void this.load()
    }, delayMs)
  }

  load = async (): Promise<void> => {
    if (this.hubKey === '') return
    if (this.inflight) {
      this.again = true
      return this.inflight
    }
    const key = this.hubKey
    const run = (async () => {
      try {
        const res = await hubClient.get<{ reads?: Record<string, unknown> }>('/api/v1/reminders/reads')
        if (this.hubKey !== key) return
        const next: ReadTimestampMap = {}
        if (res?.reads && typeof res.reads === 'object') {
          for (const [k, v] of Object.entries(res.reads)) {
            if (typeof v === 'number' && Number.isFinite(v)) next[k] = v
          }
        }
        // Trust server-authoritative read receipts verbatim (never client-prune old pending receipts at 7 days).
        this.serverMap = next
        this.hydrated = true
        this.lastAt = Date.now()
        this.recompute()
      } catch (err) {
        if (this.hubKey !== key) return
        // Older hubs without `/api/v1/reminders/reads` (404/405/501) degrade cleanly to local receipts.
        // Transient network / 502 errors keep `hydrated = false` so notification hooks wait for recovery.
        if (isLegacyMissingReadsEndpoint(err)) {
          this.hydrated = true
          this.recompute()
        }
      }
    })()
    this.inflight = run
    await run
    this.inflight = null
    if (this.again) {
      this.again = false
      await this.load()
    }
  }

  markKeysRead(keys: readonly string[], opts: { syncServer?: boolean } = {}): void {
    const clean = [...new Set(keys.map((k) => k.trim()).filter((k) => k.length > 0))]
    if (clean.length === 0) return
    const now = Date.now()
    const cleanSet = new Set(clean)
    const nextLocal: ReadTimestampMap = { ...this.localMap }
    for (const k of clean) nextLocal[k] = Math.max(nextLocal[k] ?? 0, now)
    this.localMap = pruneTimestampMap(nextLocal, now, READ_RECEIPT_KEEP_MS, READ_RECEIPT_MAX_MAP, cleanSet)
    saveLocalMap(this.localMap)

    if (opts.syncServer !== false && this.hubKey !== '') {
      const nextServer: ReadTimestampMap = { ...this.serverMap }
      for (const k of clean) nextServer[k] = Math.max(nextServer[k] ?? 0, now)
      this.serverMap = nextServer
      for (const batch of chunkReadKeys(clean, MAX_READ_SYNC_CHUNK)) {
        void hubClient.post('/api/v1/reminders/reads', { keys: batch }).catch(() => undefined)
      }
    }
    this.recompute()
  }

  isRead(key: string): boolean {
    return this.snap.reads[key] !== undefined
  }
}

const reminderReadStore = new ReminderReadStore()

export function useReminderReadState(): ReminderReadState {
  const hub = useHub()
  const key = hub ? `${hub.url}\u0000${hub.token}` : ''
  useEffect(() => (key ? reminderReadStore.acquire(key) : undefined), [key])
  const snap = useSyncExternalStore(reminderReadStore.subscribe, reminderReadStore.getStateSnapshot)
  return {
    reads: snap.reads,
    hydrated: key === '' ? true : (snap.hydrated && snap.hubKey === key),
  }
}

export function useReminderReadMap(): ReadTimestampMap {
  return useReminderReadState().reads
}

export function markReminderKeysRead(keys: readonly string[], opts?: { syncServer?: boolean }): void {
  reminderReadStore.markKeysRead(keys, opts)
}

export function refreshReminderReads(): Promise<void> {
  return reminderReadStore.load()
}

export function isReminderKeyRead(key: string): boolean {
  return reminderReadStore.isRead(key)
}

/* ---------------- Active viewed-target registry ---------------- */
const activeTargets = new Map<string, ViewedTarget>()
let targetSnapshot: ViewedTarget[] = []
const targetSubs = new Set<() => void>()
const subscribeTargets = (fn: () => void) => {
  targetSubs.add(fn)
  return () => { targetSubs.delete(fn) }
}

function sameViewedTarget(a: ViewedTarget | undefined, b: ViewedTarget | null): boolean {
  if (!a && !b) return true
  if (!a || !b || a.kind !== b.kind) return false
  if (a.kind === 'today' && b.kind === 'today') return true
  if (a.kind === 'calendar' && b.kind === 'calendar') return true
  if (a.kind === 'session' && b.kind === 'session') {
    return a.sessionId === b.sessionId && Boolean(a.isChief) === Boolean(b.isChief) && Boolean(a.isBotSession) === Boolean(b.isBotSession)
  }
  if (a.kind === 'doc' && b.kind === 'doc') return a.docPath === b.docPath
  if (a.kind === 'inbox' && b.kind === 'inbox') {
    return JSON.stringify(a.entries) === JSON.stringify(b.entries)
  }
  return false
}

export function setViewedTarget(slot: string, target: ViewedTarget | null): void {
  const prev = activeTargets.get(slot)
  if (sameViewedTarget(prev, target)) return
  if (target === null) activeTargets.delete(slot)
  else activeTargets.set(slot, target)
  targetSnapshot = [...activeTargets.values()]
  for (const fn of [...targetSubs]) fn()
}

export function getViewedTargets(): readonly ViewedTarget[] {
  return targetSnapshot
}

export function useViewedTargets(): readonly ViewedTarget[] {
  return useSyncExternalStore(subscribeTargets, () => targetSnapshot)
}

/* ---------------- Cross-hook OS notification dedupe window ---------------- */
const recentOsNotifAt = new Map<string, number>()

/**
 * Claim a short dedupe slot across all frontend OS notification hooks (`useNotificationPush`,
 * `usePendingNotifications`, `useReminderAlerts`) so one underlying event (e.g. a due reminder,
 * session confirmation, or calendar conflict) never pops two OS notifications.
 */
export function claimOsNotificationSlot(key: string, windowMs = 60_000, now = Date.now()): boolean {
  const clean = key.trim()
  if (!clean) return true
  const prev = recentOsNotifAt.get(clean)
  if (prev !== undefined && now - prev < windowMs) return false
  recentOsNotifAt.set(clean, now)
  if (recentOsNotifAt.size > 300) {
    for (const [k, ts] of recentOsNotifAt) {
      if (now - ts >= windowMs) recentOsNotifAt.delete(k)
    }
  }
  return true
}

export function useReportViewedTarget(slot: string, target: ViewedTarget | null): void {
  const sig = target ? JSON.stringify(target) : ''
  useEffect(() => {
    setViewedTarget(slot, target)
    return () => setViewedTarget(slot, null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slot, sig])
}

/**
 * True when this page is active and the user is genuinely looking at the app window:
 * - On mobile (`phone === true`), foreground visibility (`visibilityState !== 'hidden'`) is authoritative.
 * - On desktop/web, requires both foreground visibility and window focus so an unfocused window sitting
 *   behind another app does not prematurely swallow incoming notifications before the user looks at it.
 */
export function useDocActiveViewing(activePage: boolean, phone: boolean): boolean {
  const [visible, setVisible] = useState(() => (typeof document === 'undefined' ? true : document.visibilityState !== 'hidden'))
  const [focused, setFocused] = useState(() => (typeof document === 'undefined' ? true : document.hasFocus()))

  useEffect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') return
    const onVis = () => {
      const v = document.visibilityState !== 'hidden'
      setVisible(v)
      if (v) setFocused(document.hasFocus())
    }
    const onFocus = () => setFocused(true)
    const onBlur = () => setFocused(false)
    document.addEventListener('visibilitychange', onVis)
    window.addEventListener('focus', onFocus)
    window.addEventListener('blur', onBlur)
    window.addEventListener('pointerdown', onFocus, { capture: true, passive: true })
    window.addEventListener('keydown', onFocus, { capture: true, passive: true })
    return () => {
      document.removeEventListener('visibilitychange', onVis)
      window.removeEventListener('focus', onFocus)
      window.removeEventListener('blur', onBlur)
      window.removeEventListener('pointerdown', onFocus, { capture: true })
      window.removeEventListener('keydown', onFocus, { capture: true })
    }
  }, [])

  return activePage && visible && (phone || focused)
}
