/**
 * Wires the single mux (`lib/api/clientStream.ts`) into the session cache (`sessionStore.ts`).
 *
 * Started once by a live-mode page: from then on every cached session is kept current by one connection, and the
 * chat page's "new chat" / streaming / approvals all arrive without per-session subscriptions. A credentials change
 * drops the old cache (it belongs to another hub/account); a reconnect realigns the sessions that are currently open
 * because the mux has no replay and forwards no `reset` frames.
 */
import { clientStream, type ClientFrame, type ClientStreamState } from '../../lib/api/clientStream'
import { getHub, hubKey, onHubChange, stableHubKey } from '../../lib/api/hub'
import type { SessionEvent, SessionMeta } from '../../lib/api/protocol'
import { refreshOpenSessions, storeApplyEventBatch, storeApplyFrame, storeClear, storeDropSession, storeMarkAllStale } from './sessionStore'
import { patchCachedSessionLifecycle, patchCachedSessionMeta, removeCachedSession } from './useLive'
import { docSync } from './docSync'

let installed = false
let lastState: ClientStreamState = 'idle'
let unsubs: (() => void)[] = []

/** Per-session event batch coalesced across a single microtask/tick (eliminates N array copies during SSE replay bursts). */
const pendingEvents = new Map<string, { hk: string; sid: string; events: SessionEvent[] }>()
let eventFlushScheduled = false

/** Coalesce noisy session-list meta updates (120ms) so high-frequency bursts don't re-render the sidebar on every frame. */
const pendingMeta = new Map<string, { hk: string; meta: SessionMeta }>()
const pendingLifecycle = new Map<string, { hk: string; event: SessionEvent }>()
let listPatchTimer: ReturnType<typeof setTimeout> | null = null

function flushSessionEvents(key: string): void {
  const bucket = pendingEvents.get(key)
  if (!bucket) return
  pendingEvents.delete(key)
  storeApplyEventBatch(bucket.hk, bucket.sid, bucket.events)
}

function flushAllEvents(): void {
  eventFlushScheduled = false
  if (pendingEvents.size === 0) return
  const entries = [...pendingEvents.values()]
  pendingEvents.clear()
  for (const bucket of entries) {
    storeApplyEventBatch(bucket.hk, bucket.sid, bucket.events)
  }
}

function flushListPatches(): void {
  if (listPatchTimer !== null) {
    clearTimeout(listPatchTimer)
    listPatchTimer = null
  }
  if (pendingMeta.size > 0) {
    const metas = [...pendingMeta.values()]
    pendingMeta.clear()
    for (const item of metas) patchCachedSessionMeta(item.hk, item.meta)
  }
  if (pendingLifecycle.size > 0) {
    const events = [...pendingLifecycle.values()]
    pendingLifecycle.clear()
    for (const item of events) patchCachedSessionLifecycle(item.hk, item.event)
  }
}

function scheduleListPatchFlush(): void {
  if (listPatchTimer !== null) return
  listPatchTimer = setTimeout(flushListPatches, 120)
  ;(listPatchTimer as unknown as { unref?: () => void }).unref?.()
}

function clearPendingBuffers(): void {
  pendingEvents.clear()
  eventFlushScheduled = false
  pendingMeta.clear()
  pendingLifecycle.clear()
  if (listPatchTimer !== null) {
    clearTimeout(listPatchTimer)
    listPatchTimer = null
  }
}

function onFrame(frame: ClientFrame): void {
  const hub = getHub()
  if (!hub) return
  const hk = hubKey(hub)
  const { sessionId, msg } = frame
  const bucketKey = `${hk}\u0000${sessionId}`
  if (msg.type === 'event') {
    if (msg.event.kind === 'doc_written') {
      // Document receipts are useful for every session, not just the one on screen (kept from the per-session stream).
      const e = msg.event
      void docSync.receiveWrite(e.path, e.revision, e.changesetId)
    }
    let bucket = pendingEvents.get(bucketKey)
    if (!bucket) {
      bucket = { hk, sid: sessionId, events: [] }
      pendingEvents.set(bucketKey, bucket)
    }
    bucket.events.push(msg.event)
    if (!eventFlushScheduled) {
      eventFlushScheduled = true
      queueMicrotask(flushAllEvents)
    }
    const k = msg.event.kind
    if (k === 'turn_started' || k === 'turn_ended' || k === 'exited' || k === 'app_request' || k === 'app_resolved') {
      pendingLifecycle.set(bucketKey, { hk, event: msg.event })
      scheduleListPatchFlush()
    }
    return
  }
  if (msg.type === 'session_deleted') {
    pendingEvents.delete(bucketKey)
    pendingMeta.delete(bucketKey)
    pendingLifecycle.delete(bucketKey)
    storeDropSession(hk, msg.sessionId)
    removeCachedSession(hk, msg.sessionId, `live:${stableHubKey(hub)}:sessions`)
    return
  }
  // Barrier frame (`meta` / `queue` / `reset`): flush any queued events for this session first to preserve strict ordering.
  flushSessionEvents(bucketKey)
  storeApplyFrame(hk, sessionId, msg)
  if (msg.type === 'meta') {
    pendingMeta.set(bucketKey, { hk, meta: msg.session })
    scheduleListPatchFlush()
  }
}

/** Idempotent: installs the frame/state subscription and starts the mux. No-op without a hub. */
export function installLiveIngest(): void {
  if (installed) return
  installed = true
  const stream = clientStream()
  unsubs = [
    stream.subscribe(onFrame),
    stream.onState((state) => {
      const hub = getHub()
      if (hub && state === 'live' && lastState !== 'live') {
        const hk = hubKey(hub)
        // When SSE reconnected with a valid replay cursor (`?after=`), Postgres replay streams all missed frames
        // directly to `onFrame`; only mark stale & refetch snapshots on cursor-less connects or explicit `reset`.
        if (!stream.lastConnectUsedCursor) {
          storeMarkAllStale(hk)
          refreshOpenSessions(hk)
        }
      }
      lastState = state
    }),
    stream.subscribeReset(() => {
      flushAllEvents()
      flushListPatches()
      const hub = getHub()
      if (!hub) return
      const hk = hubKey(hub)
      storeMarkAllStale(hk)
      refreshOpenSessions(hk)
    }),
    onHubChange(() => {
      clearPendingBuffers()
      storeClear()                 // never paint another account's sessions
      lastState = 'idle'
    }),
  ]
  if (getHub()) stream.start()
}

/** Test/teardown seam: detach the wiring and forget the cache (the mux itself is a separate singleton). */
export function uninstallLiveIngest(): void {
  for (const off of unsubs) off()
  unsubs = []
  installed = false
  lastState = 'idle'
  clearPendingBuffers()
  storeClear()
}
