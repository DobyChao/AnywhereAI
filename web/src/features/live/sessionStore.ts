/**
 * Module-level cache of live sessions — the client half of the single-mux design.
 *
 * Switching a session is a 0ms LOCAL operation: the cache holds the incrementally folded, reference-stable
 * `Transcript` (`TranscriptFolder`) + `Timeline` + meta/queue/pending synchronously (no skeleton, no full-list
 * re-fold on every 33ms delta), while the single mux in lib/api/clientStream.ts pushes live tail deltas in O(1).
 *
 * History loading is strictly non-disruptive:
 *  - Cold open paints the newest `TURNS_PER_BLOCK` (5) completed turns; if the first snapshot has fewer (e.g., a
 *    single long Chief task turn), `fillWindowToBlock` pulls up to 4 pages so the opening prompt is visible.
 *  - ONE older block is prefetched silently into `entry.chunk` OUTSIDE the rendered window so scrolling up reveals
 *    it instantly with zero network wait and zero unexpected background viewport jumps.
 *  - Every revealed/live window is persisted to the device local cache (Desktop JSONL / Web IndexedDB).
 */
import { getHub, hubClient, stableHubKey } from '../../lib/api'
import { cacheDrop, cacheLoad, cacheSave, type CachedSession } from '../../lib/sessionCache'
import { ApiError, isApiError } from '../../lib/api/client'
import { loadProtocol, type Protocol, type SessionEvent, type SessionMeta, type SessionQueueState, type SnapshotResponse, type StreamMsg } from '../../lib/api/protocol'
import { Timeline, projectAll } from '../../lib/api/timeline'
import type { PendingRequestSummary } from '../../../../packages/protocol/src/recovery.ts'
import { EMPTY_TRANSCRIPT, TranscriptFolder, type AgentEvent, type Transcript } from '../../lib/agentEvents'
import { deleteChatScrollPosition, makeChatScrollMemoryKey } from '../orca-chat/chatScrollMemory'

interface QueueOverlay {
  id: number
  apply: (
    items: SessionQueueState['items'],
    ctx: { serverRev: number; serverItems: SessionQueueState['items'] },
  ) => SessionQueueState['items']
}

export interface SessionEntry {
  hub: string
  id: string
  /** Durable events, ascending seq, unique — everything currently in the rendered window. */
  events: SessionEvent[]
  /** Projected web AgentEvents (kept in step incrementally through `tl`). */
  web: AgentEvent[]
  tl: Timeline | null
  /** Incrementally folded, reference-stable display transcript (O(1) tail updates). */
  folder: TranscriptFolder | null
  transcript: Transcript
  meta: SessionMeta | null
  /** Partial command/mode patches received before the first full `SessionMeta` arrives (never fabricates `state: 'idle'`). */
  pendingMeta: Partial<SessionMeta> | null
  queue: SessionQueueState | null
  /** Last authoritative server queue received via SSE, snapshot, or RPC reply. */
  serverQueue: SessionQueueState | null
  /** Active in-flight optimistic queue overlays applied deterministically on top of `serverQueue`. */
  queueOverlays: QueueOverlay[]
  pending: PendingRequestSummary[]
  lastSeq: number
  /** When the last snapshot succeeded (0 = never: views show a skeleton and fetch it). */
  fetchedAt: number
  /** When the last live mux frame arrived for this session (0 = none yet). */
  lastFrameAt: number
  lastError: ApiError | null
  /** Older events exist on the hub beyond the merged window (the chat view loads them on demand, one chunk at a time). */
  hasMoreBefore: boolean
  /** Oldest seq we hold; the cursor for paging further back. */
  beforeSeq: number | null
  /** One prefetched older chunk, held OUT of the rendered window so scrolling up reveals it instantly. */
  chunk: SessionEvent[] | null
  /** Older events that came with the chunk fetch but belong to later blocks (kept so they are never re-fetched). */
  chunkRest: SessionEvent[]
  chunkHasMore: boolean
  chunkCursor: number | null
  /** Older events already fetched from the hub/snapshot but not shown yet (consumed by the next block). */
  carry: SessionEvent[]
  /** The hub has more events before `carry[0]` / `beforeSeq`. */
  carryHasMore: boolean
  /** A chunk fetch is in flight (the view shows a spinner at the top instead of freezing). */
  loadingOlder: boolean
  /** A reveal is already running: two triggers from the same scroll/click pair must not reveal two blocks. */
  revealing: boolean
  /** Events were restored from the local cache (the hub only contributes a tail delta after that). */
  hydrated: boolean
  /** Marked stale on SSE reconnect / global reset so next switch revalidates in background without flashing a skeleton. */
  stale?: boolean
  /** Incrementally maintained flag: true iff `events` contains any internal seq hole (keeps `schedulePersist` O(1)). */
  hasSeqGap: boolean
  /** Stable on-disk cache namespace (hub origin, token-free; survives reloads). */
  space: string
}

/** Recently opened sessions kept in memory (LRU). */
export const STORE_LRU = 48
/** Prefetch a session's snapshot when older than this (opening it then paints instantly). */
export const PREFETCH_TTL_MS = 60_000

const entries = new Map<string, SessionEntry>()
const keyOf = (hub: string, sid: string): string => `${hub}\u0000${sid}`
/** Sessions some view currently has open: they are pinned against LRU eviction and realigned after a reconnect. */
const open = new Map<string, Set<string>>()
const listeners = new Map<string, Set<(sid: string) => void>>()
const notifyQueue = new Map<string, { hub: string; sid: string }>()
let notifyFrame: number | null = null
let proto: Protocol | null = null
let protoPromise: Promise<Protocol> | null = null

const raf = (fn: () => void): number => (
  typeof requestAnimationFrame === 'function'
    ? requestAnimationFrame(fn)
    : (setTimeout(fn, 0) as unknown as number)
)

async function protocol(): Promise<Protocol> {
  if (proto) return proto
  protoPromise ??= loadProtocol()
  proto = await protoPromise
  return proto
}

/* ---------------- pure merge (O(1) tail fast path, coalesced-range aware, unit-tested) ---------------- */

/** First durable seq covered by an event (`coalescedFromSeq` when a stream coalesced `[from..seq]`, otherwise `seq`). */
export function eventStartSeq(e: SessionEvent): number {
  const from = (e as { coalescedFromSeq?: unknown }).coalescedFromSeq
  return typeof from === 'number' && Number.isInteger(from) && from >= 0 && from < e.seq ? from : e.seq
}

const isCoalescedEvent = (e: SessionEvent): boolean => eventStartSeq(e) < e.seq

function reconcileEventMaps(
  rawBySeq: Map<number, SessionEvent>,
  coalescedList: SessionEvent[],
): SessionEvent[] {
  if (coalescedList.length === 0) {
    return [...rawBySeq.values()].sort((a, b) => a.seq - b.seq)
  }
  const uniqCoalesced = new Map<string, SessionEvent>()
  for (let i = 0; i < coalescedList.length; i++) {
    const c = coalescedList[i]!
    const k = `${eventStartSeq(c)}:${c.seq}`
    if (!uniqCoalesced.has(k)) uniqCoalesced.set(k, c)
  }
  // Prefer wider spans first so nested partial ranges collapse cleanly without duplication.
  const ordered = [...uniqCoalesced.values()].sort((a, b) => {
    const spanDiff = (b.seq - eventStartSeq(b)) - (a.seq - eventStartSeq(a))
    return spanDiff !== 0 ? spanDiff : eventStartSeq(a) - eventStartSeq(b)
  })
  const accepted: Array<{ start: number; end: number; event: SessionEvent }> = []
  for (let i = 0; i < ordered.length; i++) {
    const c = ordered[i]!
    const start = eventStartSeq(c)
    const end = c.seq
    const span = end - start + 1
    // When authoritative raw events cover every seq in [start..end], they completely supersede the coalesced event.
    let fullyCoveredByRaw = rawBySeq.size >= span
    if (fullyCoveredByRaw) {
      for (let s = start; s <= end; s++) {
        if (!rawBySeq.has(s)) { fullyCoveredByRaw = false; break }
      }
    }
    if (fullyCoveredByRaw) continue
    let overlapsAccepted = false
    for (let j = 0; j < accepted.length; j++) {
      const a = accepted[j]!
      if (start <= a.end && end >= a.start) { overlapsAccepted = true; break }
    }
    if (overlapsAccepted) continue
    accepted.push({ start, end, event: c })
    // Drop any raw events already contained inside `[start..end]` so they never duplicate the coalesced payload.
    if (rawBySeq.size < span) {
      for (const s of [...rawBySeq.keys()]) {
        if (s >= start && s <= end) rawBySeq.delete(s)
      }
    } else {
      for (let s = start; s <= end; s++) rawBySeq.delete(s)
    }
  }
  const combined: SessionEvent[] = [...rawBySeq.values()]
  for (let i = 0; i < accepted.length; i++) combined.push(accepted[i]!.event)
  return combined.sort((a, b) => a.seq - b.seq)
}

/**
 * Deduplicate and sanitize a single session's event list (including self-healing any overlapping raw +
 * `coalescedFromSeq` ranges that may have been persisted by older builds). Returns `events` itself when already clean.
 */
export function normalizeSessionEvents(events: readonly SessionEvent[]): SessionEvent[] {
  if (events.length <= 1) return events as SessionEvent[]
  const sid = events[0]!.sessionId
  let prev = -1
  let clean = true
  for (let i = 0; i < events.length; i++) {
    const e = events[i]!
    if (e.sessionId !== sid || eventStartSeq(e) <= prev) { clean = false; break }
    prev = e.seq
  }
  if (clean) return events as SessionEvent[]
  const rawBySeq = new Map<number, SessionEvent>()
  const coalesced: SessionEvent[] = []
  for (let i = 0; i < events.length; i++) {
    const e = events[i]!
    if (e.sessionId !== sid) continue
    if (isCoalescedEvent(e)) {
      coalesced.push(e)
    } else if (!rawBySeq.has(e.seq)) {
      rawBySeq.set(e.seq, e)
    }
  }
  return reconcileEventMaps(rawBySeq, coalesced)
}

function mergeSessionEventsInternal(
  cached: readonly SessionEvent[],
  incoming: readonly SessionEvent[],
): { events: SessionEvent[]; tailOnly: boolean } {
  if (!incoming.length) return { events: cached as SessionEvent[], tailOnly: false }
  const sid = cached[0]?.sessionId ?? incoming[0]?.sessionId
  if (!sid) return { events: cached as SessionEvent[], tailOnly: false }

  // O(1) tail-append fast path for live streaming deltas
  if (cached.length > 0) {
    let lastSeq = cached[cached.length - 1]!.seq
    let allStrictTail = true
    let anyMatch = false
    for (let i = 0; i < incoming.length; i++) {
      const e = incoming[i]!
      if (e.sessionId !== sid) { allStrictTail = false; break }
      anyMatch = true
      if (eventStartSeq(e) <= lastSeq) { allStrictTail = false; break }
      lastSeq = e.seq
    }
    if (allStrictTail && anyMatch) return { events: [...cached, ...incoming], tailOnly: true }
    // Single-item duplicate / foreign-session fast no-op (only when neither side is coalesced)
    if (incoming.length === 1) {
      const e = incoming[0]!
      if (e.sessionId !== sid) return { events: cached as SessionEvent[], tailOnly: false }
      const tail = cached[cached.length - 1]!
      const head = cached[0]!
      if (
        e.kind !== 'usage'
        && !isCoalescedEvent(e)
        && ((e.seq === tail.seq && !isCoalescedEvent(tail)) || (e.seq === head.seq && !isCoalescedEvent(head)))
      ) {
        return { events: cached as SessionEvent[], tailOnly: false }
      }
    }
  } else {
    // Empty cache fast path when incoming is already strictly ascending & non-overlapping for one session
    let prev = -1
    let strictAsc = true
    for (let i = 0; i < incoming.length; i++) {
      const e = incoming[i]!
      if (e.sessionId !== sid || eventStartSeq(e) <= prev) { strictAsc = false; break }
      prev = e.seq
    }
    if (strictAsc) return { events: incoming.slice(), tailOnly: false }
  }

  const rawBySeq = new Map<number, SessionEvent>()
  const coalesced: SessionEvent[] = []
  const ingest = (list: readonly SessionEvent[], allowUpgrade: boolean): void => {
    for (let i = 0; i < list.length; i++) {
      const e = list[i]!
      if (e.sessionId !== sid) continue
      if (isCoalescedEvent(e)) {
        coalesced.push(e)
        continue
      }
      const prev = rawBySeq.get(e.seq)
      if (!prev) {
        rawBySeq.set(e.seq, e)
      } else if (
        allowUpgrade
        && e.kind === 'usage' && prev.kind === 'usage'
        && prev.usage?.context?.tokens == null && e.usage?.context?.tokens != null
      ) {
        // Upgrade locally cached pre-backfill usage rows when server snapshot returns backfilled context.tokens.
        rawBySeq.set(e.seq, e)
      }
    }
  }
  ingest(cached, false)
  ingest(incoming, true)

  const result = reconcileEventMaps(rawBySeq, coalesced)
  if (result.length === cached.length) {
    let identical = true
    for (let i = 0; i < result.length; i++) {
      if (result[i] !== cached[i]) { identical = false; break }
    }
    if (identical) return { events: cached as SessionEvent[], tailOnly: false }
  }
  let tailOnly = cached.length > 0 && result.length > cached.length
  if (tailOnly) {
    for (let i = 0; i < cached.length; i++) {
      if (result[i] !== cached[i]) { tailOnly = false; break }
    }
  }
  return { events: result, tailOnly }
}

/**
 * Merge `incoming` into `cached` for ONE session: dedupe by durable `seq` (and `coalescedFromSeq` spans so
 * coalesced deltas never duplicate raw DB events on snapshot/history merge), ignore events of another session,
 * keep ascending order. Returns `cached` itself when nothing changed.
 * Fast path: when `incoming` strictly extends `cached`'s tail (99.9% of live frames), skips Map + sort completely.
 */
export function mergeSessionEvents(cached: readonly SessionEvent[], incoming: readonly SessionEvent[]): SessionEvent[] {
  return mergeSessionEventsInternal(cached, incoming).events
}

export interface SeqGap {
  fromExclusive: number
  toExclusive: number
}

/** Detect any internal `seq` holes in an ascending event list (respecting coalesced `[coalescedFromSeq..seq]` spans). */
export function findSeqGaps(events: readonly SessionEvent[]): SeqGap[] {
  const gaps: SeqGap[] = []
  for (let i = 1; i < events.length; i++) {
    const prev = events[i - 1]!.seq
    const curStart = eventStartSeq(events[i]!)
    if (curStart > prev + 1) gaps.push({ fromExclusive: prev, toExclusive: curStart })
  }
  return gaps
}

const ROOT_TURN_OPENER_KINDS = new Set(['user_message', 'turn_started', 'turn_active'])
const ROOT_MID_TURN_KINDS = new Set([
  'text_delta', 'text_end', 'reasoning', 'tool_call_started', 'tool_call_input_delta',
  'tool_call_input', 'tool_call_progress', 'tool_call_ended', 'turn_yielded', 'turn_ended',
])

/** True when a window begins in the middle of a root turn (before its `turn_started` / `user_message`) or holds only subagent events. */
export function startsMidTurn(events: readonly SessionEvent[]): boolean {
  let sawSubagent = false
  for (let i = 0; i < events.length; i++) {
    const e = events[i]!
    if ((e.agentPath?.length ?? 0) > 0) { sawSubagent = true; continue }
    if (ROOT_TURN_OPENER_KINDS.has(e.kind)) return false
    if (ROOT_MID_TURN_KINDS.has(e.kind)) return true
  }
  return sawSubagent
}

/** True when the earliest root event in `events` is a `user_message` (the opening query of that turn is present). */
function startsWithRootUserMessage(events: readonly SessionEvent[]): boolean {
  for (let i = 0; i < events.length; i++) {
    const e = events[i]!
    if ((e.agentPath?.length ?? 0) > 0) continue
    if (e.kind === 'user_message') return true
    if (e.kind === 'turn_started' || e.kind === 'turn_active' || ROOT_MID_TURN_KINDS.has(e.kind)) return false
  }
  return false
}

/** Pending requests minus those a later event settled (approval answered / question answered / request cancelled). */
export function settledPending(pending: readonly PendingRequestSummary[], events: readonly SessionEvent[]): PendingRequestSummary[] {
  if (!pending.length) return pending as PendingRequestSummary[]
  const settled = new Set<string>()
  for (let i = 0; i < events.length; i++) {
    const e = events[i]!
    if (e.kind === 'app_resolved' || e.kind === 'app_answered' || e.kind === 'app_request_cancelled') settled.add(e.requestId)
  }
  return settled.size ? pending.filter((p) => !settled.has(p.id)) : (pending as PendingRequestSummary[])
}

/* ---------------- notifications: one paint per frame ---------------- */

function notify(hub: string, sid: string): void {
  notifyQueue.set(keyOf(hub, sid), { hub, sid })
  if (notifyFrame !== null) return
  notifyFrame = raf(() => {
    notifyFrame = null
    const batch = [...notifyQueue.values()]
    notifyQueue.clear()
    for (const { hub, sid } of batch) {
      const set = listeners.get(hub)
      if (!set) continue
      for (const fn of set) { try { fn(sid) } catch { /* a bad listener must not break the cache */ } }
    }
  })
}

/**
 * Subscribe to changes of one session. `fn(sid)` is called at most once per animation frame for a burst of frames.
 * Calling this marks the session "open": pinned against LRU eviction and realigned after a mux reconnect.
 */
export function subscribeSession(hub: string, sid: string, fn: (sid: string) => void): () => void {
  let set = listeners.get(hub)
  if (!set) { set = new Set(); listeners.set(hub, set) }
  set.add(fn)
  let ids = open.get(hub)
  if (!ids) { ids = new Set(); open.set(hub, ids) }
  ids.add(sid)
  return () => {
    set?.delete(fn)
    if (set && set.size === 0) listeners.delete(hub)
    ids?.delete(sid)
    if (ids && ids.size === 0) open.delete(hub)
  }
}

export function openSessions(hub: string): string[] { return [...(open.get(hub) ?? [])] }

/* ---------------- projection + incremental fold ---------------- */

function project(entry: SessionEntry): void {
  entry.hasSeqGap = findSeqGaps(entry.events).length > 0
  if (!proto) { void protocol().then(() => { project(entry); notify(entry.hub, entry.id) }); return }
  entry.tl = projectAll(proto, entry.events)
  entry.web = entry.tl.events
  const folder = new TranscriptFolder()
  folder.pushAll(entry.web)
  entry.folder = folder
  entry.transcript = folder.snapshot()
}

/**
 * Apply events to an entry:
 *  - Tail extension (live streaming / gap tail): O(1) pushDelta into `tl` AND O(1) incremental push into `folder`!
 *    Untouched `TNode`s retain strict `===` references so `React.memo` skips re-rendering prior messages.
 *  - History prepend / rewind: single O(N) rebuild (no O(N²) array copying).
 */
function applyEvents(entry: SessionEntry, incoming: readonly SessionEvent[]): boolean {
  const before = entry.events
  const { events: merged, tailOnly } = mergeSessionEventsInternal(before, incoming)
  if (merged === before) return false
  const prevLen = before.length
  entry.events = merged
  entry.lastSeq = merged.length ? merged[merged.length - 1]!.seq : entry.lastSeq
  entry.beforeSeq = merged.length ? eventStartSeq(merged[0]!) : entry.beforeSeq
  entry.pending = settledPending(entry.pending, incoming)
  if (!proto) { project(entry); schedulePersist(entry); return true }
  if (!tailOnly || !entry.tl || !entry.folder) {
    project(entry)
  } else {
    // Incrementally maintain `hasSeqGap` in O(incoming.length) so live deltas never scan the full history.
    if (!entry.hasSeqGap) {
      for (let i = prevLen; i < merged.length; i++) {
        if (eventStartSeq(merged[i]!) > merged[i - 1]!.seq + 1) { entry.hasSeqGap = true; break }
      }
    }
    // Pure O(1) tail extension: project & fold ONLY the appended suffix
    for (let i = prevLen; i < merged.length; i++) {
      const deltas = entry.tl.pushDelta(merged[i]!)
      for (let j = 0; j < deltas.length; j++) entry.folder.push(deltas[j]!)
    }
    entry.web = entry.tl.events
    entry.transcript = entry.folder.snapshot()
  }
  schedulePersist(entry)
  return true
}

/* ---------------- durable local cache (Desktop JSONL / IndexedDB) ---------------- */

/** Build a contiguous cache record containing BOTH the revealed window and any already-fetched older carry/chunk events. */
function buildCacheRecord(entry: SessionEntry): CachedSession | null {
  if (entry.hasSeqGap) return null
  const windowStartSeq = entry.events[0] ? eventStartSeq(entry.events[0]) : null
  let all = entry.events
  let olderHasMore = entry.hasMoreBefore
  if (entry.chunk !== null && entry.chunk.length > 0) {
    const combined = mergeSessionEvents(mergeSessionEvents(entry.chunkRest, entry.chunk), entry.events)
    if (findSeqGaps(combined).length === 0) {
      all = combined
      olderHasMore = entry.chunkHasMore
    }
  } else if (entry.carry.length > 0) {
    const combined = mergeSessionEvents(entry.carry, entry.events)
    if (findSeqGaps(combined).length === 0) {
      all = combined
      olderHasMore = entry.carryHasMore
    }
  }
  return {
    hub: entry.space,
    id: entry.id,
    events: all,
    lastSeq: entry.lastSeq,
    beforeSeq: all[0] ? eventStartSeq(all[0]) : entry.beforeSeq,
    windowStartSeq,
    hasMoreBefore: olderHasMore,
    updatedAt: Date.now(),
  }
}

const persistTimers = new Map<string, ReturnType<typeof setTimeout>>()
function flushPersist(): void {
  for (const [key, entry] of entries) {
    if (!persistTimers.has(key)) continue
    clearTimeout(persistTimers.get(key)!)
    persistTimers.delete(key)
    const rec = buildCacheRecord(entry)
    if (rec) void cacheSave(rec)
  }
}
if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', flushPersist)
  window.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushPersist() })
}

function schedulePersist(entry: SessionEntry): void {
  // Never bake an internal seq hole into durable local storage: wait until `healInternalGaps` closes or trims it.
  if (entry.hasSeqGap) return
  const key = keyOf(entry.hub, entry.id)
  const prev = persistTimers.get(key)
  if (prev !== undefined) clearTimeout(prev)
  persistTimers.set(key, setTimeout(() => {
    persistTimers.delete(key)
    const rec = buildCacheRecord(entry)
    if (rec) void cacheSave(rec)
  }, 800))
}

function flushEntry(hub: string, sid: string): void {
  const entry = entries.get(keyOf(hub, sid))
  if (!entry) return
  const key = keyOf(hub, sid)
  const t = persistTimers.get(key)
  if (t !== undefined) { clearTimeout(t); persistTimers.delete(key) }
  const rec = buildCacheRecord(entry)
  if (rec) void cacheSave(rec)
}

const hydration = new Map<string, Promise<void>>()
/** Restore the device copy of this session's loaded window (paint from cache, then only fetch the tail delta). */
export async function hydrateFromCache(hub: string, sid: string): Promise<void> {
  const entry = storeEnsure(hub, sid)
  if (entry.hydrated) return
  const key = keyOf(hub, sid)
  let p = hydration.get(key)
  if (p === undefined) {
    p = (async () => {
      try {
        const rec = await cacheLoad(entry.space, sid)
        if (rec !== undefined && rec.events.length > 0) {
          const cleanCached = normalizeSessionEvents(rec.events)
          const cacheHadOverlap = cleanCached.length !== rec.events.length
          const hasCoalesced = cleanCached.some(isCoalescedEvent)
          const oldestCached = cleanCached[0] ? eventStartSeq(cleanCached[0]) : rec.events[0]!.seq
          const newestCached = cleanCached[cleanCached.length - 1]?.seq ?? rec.events[rec.events.length - 1]!.seq
          const winStart = typeof rec.windowStartSeq === 'number'
            && rec.windowStartSeq > oldestCached
            && rec.windowStartSeq <= newestCached
            ? rec.windowStartSeq
            : null
          const visibleCached = winStart !== null ? cleanCached.filter((e) => e.seq >= winStart) : cleanCached
          const carryCached = winStart !== null ? cleanCached.filter((e) => e.seq < winStart) : []
          const merged = mergeSessionEvents(visibleCached, entry.events)
          entry.events = merged
          if (carryCached.length > 0) entry.carry = mergeSessionEvents(carryCached, entry.carry)
          entry.lastSeq = merged.length ? merged[merged.length - 1]!.seq : rec.lastSeq
          entry.beforeSeq = merged.length ? eventStartSeq(merged[0]!) : rec.beforeSeq
          entry.carryHasMore = rec.hasMoreBefore
          entry.hasMoreBefore = entry.carry.length > 0 || rec.hasMoreBefore
          entry.fetchedAt = entry.fetchedAt > 0 ? Math.max(entry.fetchedAt, rec.updatedAt) : rec.updatedAt
          if (cacheHadOverlap || hasCoalesced) {
            // Revalidate against Hub snapshot so any coalesced/corrupted cached spans upgrade to raw DB events.
            entry.stale = true
          }
          project(entry)
          notify(hub, sid)
          if (cacheHadOverlap) {
            void cacheDrop(entry.space, sid).then(() => flushEntry(hub, sid)).catch(() => undefined)
          }
        }
      } catch { /* cache is best-effort */ }
      entry.hydrated = true
    })()
    hydration.set(key, p)
  }
  return p
}

/* ---------------- LRU ---------------- */

function trim(): void {
  if (entries.size <= STORE_LRU) return
  for (const [key, entry] of entries) {
    if (entries.size <= STORE_LRU) break
    if (open.get(entry.hub)?.has(entry.id)) continue      // pinned: a mounted view must not be evicted
    // Persist any pending debounced writes before eviction, and clear `hydration` so re-entering this session
    // re-hydrates its full persisted history from Desktop JSONL / IndexedDB instead of skipping cacheLoad!
    if (persistTimers.has(key)) flushEntry(entry.hub, entry.id)
    entries.delete(key)
    hydration.delete(key)
    prefetching.delete(key)
    gapHealing.delete(key)
  }
}

function touch(key: string, entry: SessionEntry): void {
  entries.delete(key)
  entries.set(key, entry)
}

/** Get-or-create the cache entry (views call this when they open a session). */
export function storeEnsure(hub: string, sid: string): SessionEntry {
  const key = keyOf(hub, sid)
  let entry = entries.get(key)
  if (!entry) {
    entry = {
      hub, id: sid, events: [], web: [], tl: null, folder: null, transcript: EMPTY_TRANSCRIPT,
      meta: null, pendingMeta: null, queue: null, serverQueue: null, queueOverlays: [], pending: [], lastSeq: 0, fetchedAt: 0, lastFrameAt: 0, lastError: null,
      hasMoreBefore: false, beforeSeq: null, chunk: null, chunkRest: [], chunkHasMore: false, chunkCursor: null,
      carry: [], carryHasMore: false, loadingOlder: false, revealing: false, hydrated: false, stale: false,
      hasSeqGap: false,
      space: stableHubKey(getHub()),
    }
    entries.set(key, entry)
    trim()
  } else touch(key, entry)
  return entry
}

export function storeGet(hub: string, sid: string): SessionEntry | undefined {
  const entry = entries.get(keyOf(hub, sid))
  if (entry) touch(keyOf(hub, sid), entry)
  return entry
}

/** What a view renders. `ready=false` means "no snapshot yet": only then may a view show a skeleton. */
export interface SessionView {
  events: AgentEvent[]
  /** Pre-folded, reference-stable Transcript (0ms switch, zero O(N) re-fold per streaming delta). */
  transcript: Transcript
  meta: SessionMeta | null
  /** Partial command/mode patches received before the first full `SessionMeta` arrives (never fabricates `state: 'idle'`). */
  pendingMeta: Partial<SessionMeta> | null
  queue: SessionQueueState | null
  pending: PendingRequestSummary[]
  lastSeq: number
  fetchedAt: number
  ready: boolean
  error: ApiError | null
  /** More (older) history can be revealed — a cached chunk is ready or the hub still has pages. */
  hasMoreBefore: boolean
  /** An older chunk is being fetched right now (top-of-scroll spinner). */
  loadingOlder: boolean
  /** An older chunk is prefetched and can be revealed without a network wait. */
  chunkReady: boolean
}

export function storeView(hub: string, sid: string): SessionView | undefined {
  const entry = storeGet(hub, sid)
  if (!entry) return undefined
  return {
    events: entry.web,
    transcript: entry.transcript,
    meta: entry.meta,
    pendingMeta: entry.pendingMeta,
    queue: entry.queue,
    pending: entry.pending,
    lastSeq: entry.lastSeq,
    fetchedAt: entry.fetchedAt,
    ready: entry.fetchedAt > 0,
    error: entry.lastError,
    hasMoreBefore: entry.hasMoreBefore,
    loadingOlder: entry.loadingOlder,
    chunkReady: (entry.chunk?.length ?? 0) > 0,
  }
}

function applyMetaPatch(
  entry: SessionEntry,
  patch: Partial<SessionMeta>,
  opts: { clearPlanModeId?: boolean } = {},
): void {
  const target: Partial<SessionMeta> = entry.meta ?? entry.pendingMeta ?? {}
  const next: Partial<SessionMeta> = { ...target, ...patch }
  if (opts.clearPlanModeId && patch.planMode === false && !('modeId' in patch) && target.modeId === 'plan') {
    delete next.modeId
  }
  if ('modeId' in patch && patch.modeId === undefined) {
    delete next.modeId
  }
  if (entry.meta) {
    entry.meta = next as SessionMeta
  } else {
    entry.pendingMeta = next
  }
}

function mergePendingMeta(base: SessionMeta, pending: Partial<SessionMeta>): SessionMeta {
  const merged: SessionMeta = { ...base, ...pending }
  if (pending.planMode === false && !('modeId' in pending) && merged.modeId === 'plan') {
    delete merged.modeId
  }
  return merged
}

export function resolveEffectiveModeId(
  effectiveMeta: Partial<SessionMeta> | null | undefined,
  sessionCmdsModeId: string | undefined,
  sessionModeId: string | undefined,
): string | undefined {
  const rawModeId = effectiveMeta?.modeId ?? sessionCmdsModeId ?? sessionModeId
  if (effectiveMeta?.planMode === false && effectiveMeta.modeId === undefined && rawModeId === 'plan') {
    return undefined
  }
  return rawModeId
}

export function storeSetMeta(hub: string, sid: string, meta: SessionMeta): void {
  const entry = storeEnsure(hub, sid)
  const pending = entry.meta === null ? entry.pendingMeta : null
  entry.meta = pending ? mergePendingMeta(meta, pending) : meta
  entry.pendingMeta = null
  notify(hub, sid)
}

export function storePatchMeta(hub: string, sid: string, patch: Partial<SessionMeta>): void {
  const entry = storeEnsure(hub, sid)
  applyMetaPatch(entry, patch, { clearPlanModeId: true })
  notify(hub, sid)
}

let nextQueueOverlayId = 1

function recomputeQueue(entry: SessionEntry): void {
  if (entry.queueOverlays.length === 0) {
    entry.queue = entry.serverQueue
    return
  }
  const serverItems = entry.serverQueue?.items ?? []
  const serverRev = entry.serverQueue?.revision ?? -1
  let items = serverItems
  for (let i = 0; i < entry.queueOverlays.length; i++) {
    items = entry.queueOverlays[i]!.apply(items, { serverRev, serverItems })
  }
  entry.queue = {
    sessionId: entry.id,
    revision: entry.serverQueue?.revision ?? 0,
    items,
  }
}

function sameQueueState(a: SessionQueueState | null, b: SessionQueueState | null): boolean {
  if (a === b) return true
  if (!a || !b) return false
  if (a.revision !== b.revision || a.items.length !== b.items.length) return false
  for (let i = 0; i < a.items.length; i++) {
    const x = a.items[i]!, y = b.items[i]!
    if (
      x.inputId !== y.inputId
      || x.status !== y.status
      || x.position !== y.position
      || x.preview !== y.preview
      || x.text !== y.text
      || x.textTruncated !== y.textTruncated
      || x.interruptRequested !== y.interruptRequested
      || x.cancellable !== y.cancellable
    ) {
      return false
    }
  }
  return true
}

function applyServerQueue(entry: SessionEntry, queue: SessionQueueState | null, authoritative = false): boolean {
  if (!queue) {
    if (!authoritative) return false
    if (entry.serverQueue === null && entry.queue === null && entry.queueOverlays.length === 0) return false
    entry.serverQueue = null
    entry.queueOverlays = []
    entry.queue = null
    return true
  }
  if (!authoritative && entry.serverQueue) {
    if (queue.revision < entry.serverQueue.revision) return false
    if (queue.revision === entry.serverQueue.revision && sameQueueState(entry.serverQueue, queue)) return false
  }
  entry.serverQueue = queue
  if (authoritative) {
    entry.queueOverlays = []
  }
  recomputeQueue(entry)
  return true
}

export function storeSetQueue(hub: string, sid: string, queue: SessionQueueState): void {
  const entry = storeEnsure(hub, sid)
  if (!applyServerQueue(entry, queue, false)) return
  notify(hub, sid)
}

export interface OptimisticQueueHandle {
  /** Finalize the optimistic mutation, removing its overlay and applying the authoritative server queue if provided. */
  commit: (serverQueue?: SessionQueueState) => void
  /** Remove this optimistic overlay so the view recomputes cleanly from authoritative `serverQueue` + any other active overlays. */
  rollback: () => void
}

/**
 * Push a composable optimistic queue overlay on top of `entry.serverQueue`.
 * Because overlays recompute from `serverQueue` rather than mutating it in place:
 *  - Stale SSE echoes never clobber in-flight edits/sends/removals.
 *  - Concurrent optimistic mutations (e.g. two queued sends) never flicker each other out when the first returns.
 *  - Rollback always restores the exact authoritative server item (never a failed intermediate optimistic state).
 */
export function storeOptimisticQueue(
  hub: string,
  sid: string,
  updater: (
    items: SessionQueueState['items'],
    ctx: { serverRev: number; serverItems: SessionQueueState['items'] },
  ) => SessionQueueState['items'],
): OptimisticQueueHandle {
  const key = keyOf(hub, sid)
  const entry = storeEnsure(hub, sid)
  const overlayId = nextQueueOverlayId++
  entry.queueOverlays.push({ id: overlayId, apply: updater })
  recomputeQueue(entry)
  notify(hub, sid)
  let settled = false
  const removeOverlay = (): boolean => {
    const idx = entry.queueOverlays.findIndex((o) => o.id === overlayId)
    if (idx < 0) return false
    entry.queueOverlays.splice(idx, 1)
    return true
  }
  return {
    commit(serverQueue?: SessionQueueState) {
      if (settled) return
      settled = true
      removeOverlay()
      // If `entry` was evicted by LRU while the RPC was in flight, forward `serverQueue` to the live store entry.
      if (entries.get(key) !== entry) {
        if (serverQueue) storeSetQueue(hub, sid, serverQueue)
        return
      }
      if (serverQueue) {
        applyServerQueue(entry, serverQueue, false)
      } else {
        recomputeQueue(entry)
      }
      notify(hub, sid)
    },
    rollback() {
      if (settled) return
      settled = true
      if (!removeOverlay()) return
      if (entries.get(key) !== entry) return
      recomputeQueue(entry)
      notify(hub, sid)
    },
  }
}

export function storeSetPending(hub: string, sid: string, pending: PendingRequestSummary[]): void {
  const entry = storeEnsure(hub, sid)
  entry.pending = pending
  notify(hub, sid)
}

export function storeMarkFetched(hub: string, sid: string, at = Date.now()): void {
  const entry = storeEnsure(hub, sid)
  entry.fetchedAt = at
  entry.lastError = null
  notify(hub, sid)
}

export function storeError(hub: string, sid: string, error: ApiError | null): void {
  const entry = storeEnsure(hub, sid)
  entry.lastError = error
  notify(hub, sid)
}

/* ---------------- mux frames ---------------- */

function applyEventMetaPatches(entry: SessionEntry, event: SessionEvent): boolean {
  if ((event.agentPath?.length ?? 0) !== 0) return false
  const curMeta = entry.meta ?? entry.pendingMeta
  if (event.kind === 'commands_updated') {
    applyMetaPatch(entry, {
      commands: event.commands,
      ...(event.modes !== undefined ? { availableModes: event.modes } : {}),
    })
    return true
  }
  if (event.kind === 'mode_changed') {
    const nextPlan = event.planMode !== undefined
      ? event.planMode
      : (event.modeId !== undefined ? event.modeId === 'plan' : curMeta?.planMode)
    applyMetaPatch(
      entry,
      {
        ...(nextPlan !== undefined ? { planMode: nextPlan } : {}),
        ...(event.modeId !== undefined ? { modeId: event.modeId } : {}),
        ...(event.permissionMode !== undefined ? { permissionMode: event.permissionMode } : {}),
      },
      { clearPlanModeId: true },
    )
    return true
  }
  if (event.kind === 'command_result' && (event.planMode !== undefined || event.modeId !== undefined)) {
    const nextPlan = event.planMode !== undefined
      ? event.planMode
      : (event.modeId !== undefined ? event.modeId === 'plan' : curMeta?.planMode)
    applyMetaPatch(
      entry,
      {
        ...(nextPlan !== undefined ? { planMode: nextPlan } : {}),
        ...(event.modeId !== undefined ? { modeId: event.modeId } : {}),
      },
      { clearPlanModeId: true },
    )
    return true
  }
  return false
}

/** Apply a batch of consecutive events for ONE session in a single array merge + projection pass. */
export function storeApplyEventBatch(hub: string, sid: string, events: readonly SessionEvent[]): boolean {
  if (events.length === 0) return false
  const entry = storeGet(hub, sid)
  if (!entry) return false
  entry.lastFrameAt = Date.now()
  const prevTailSeq = entry.events.length ? entry.events[entry.events.length - 1]!.seq : 0
  const changed = applyEvents(entry, events)
  const firstIncomingStart = eventStartSeq(events[0]!)
  if (changed && ((prevTailSeq > 0 && firstIncomingStart > prevTailSeq + 1) || entry.hasSeqGap)) {
    void healInternalGaps(hub, sid).catch(() => undefined)
  }
  let metaChanged = false
  for (let i = 0; i < events.length; i++) {
    if (applyEventMetaPatches(entry, events[i]!)) metaChanged = true
  }
  if (changed || metaChanged) notify(hub, sid)
  return changed || metaChanged
}

/** Apply one frame from the whole-shell mux to the cache (sessions we have never seen are ignored: the snapshot covers them). */
export function storeApplyFrame(hub: string, sid: string, msg: StreamMsg): boolean {
  const entry = storeGet(hub, sid)
  if (!entry) return false
  entry.lastFrameAt = Date.now()
  switch (msg.type) {
    case 'event': {
      return storeApplyEventBatch(hub, sid, [msg.event])
    }
    case 'meta': storeSetMeta(hub, sid, msg.session); return true
    case 'queue': storeSetQueue(hub, sid, msg.queue); return true
    case 'reset': {
      entry.events = []
      entry.web = []
      entry.tl = null
      entry.folder = null
      entry.transcript = EMPTY_TRANSCRIPT
      entry.hasSeqGap = false
      if (entry.meta) {
        const nextMeta = { ...entry.meta }
        delete nextMeta.workingMode
        delete nextMeta.backgroundTasks
        entry.meta = nextMeta
      }
      entry.lastSeq = 0
      entry.beforeSeq = null
      entry.hasMoreBefore = false
      entry.pending = []
      entry.chunk = null
      entry.chunkRest = []
      entry.chunkHasMore = false
      entry.chunkCursor = null
      entry.carry = []
      entry.carryHasMore = false
      entry.hydrated = false
      entry.stale = true
      hydration.delete(keyOf(hub, sid))
      prefetching.delete(keyOf(hub, sid))
      schedulePersist(entry)
      notify(hub, sid)
      void ensureSnapshot(hub, sid, { history: false, authoritative: true }).catch(() => undefined)
      return true
    }
    default: return false
  }
}

/* ---------------- snapshot / chunked non-disruptive history ---------------- */

const inflight = new Map<string, Promise<void>>()
const gapHealing = new Map<string, Promise<void>>()
const prefetching = new Map<string, Promise<void>>()
function asErr(e: unknown): ApiError { return isApiError(e) ? e : new ApiError('E_NETWORK', 'hub unreachable') }

/** One history page. Events come back ascending, all older than `before`. */
const BLOCK_PAGE = 500
/** Snapshot tail size: fetch up to a full page so active/recent turns are not sliced mid-sentence. */
const SNAPSHOT_LIMIT = 500
/** One revealed history block = 5 completed root turns (bounded by turns, not a low raw-event cap). */
export const TURNS_PER_BLOCK = 5
/** Parallel page fan-out per RTT when pulling a multi-thousand-event turn block backwards. */
const PARALLEL_BATCH_PAGES = 4
/** Generous safety cap once >= 1 complete root turn has been fetched (50 * 500 = 25,000 events). */
const MAX_BLOCK_EVENTS = 25_000
/** Higher safety cap while still searching backward for the opening `user_message` of a single huge turn (40,000 events). */
const MAX_SINGLE_TURN_EVENTS = 40_000
const MAX_BLOCK_PAGES = 80
/** Max backward history pages fetched to close an internal seq gap (24 * 500 = 12,000 events). */
const MAX_GAP_PAGES = 24

const isRootEvent = (e: SessionEvent): boolean => (e.agentPath?.length ?? 0) === 0
const isRootTurnStart = (e: SessionEvent): boolean =>
  isRootEvent(e) && (e.kind === 'turn_started' || e.kind === 'turn_active')
const isRootTurnEnd = (e: SessionEvent): boolean => e.kind === 'turn_ended' && isRootEvent(e)

/** How many completed root turns an event list ends with (used to cut blocks at clean root turn boundaries). */
export function blockStartIndex(events: readonly SessionEvent[], turns: number): number {
  let ends = 0
  for (let i = events.length - 1; i >= 0; i--) {
    if (isRootTurnEnd(events[i]!)) {
      ends++
      if (ends === turns) {
        let j = i
        while (j > 0 && !isRootTurnStart(events[j]!)) {
          // Never cross into an earlier completed root turn if this turn had an orphaned `turn_ended`.
          if (j < i && isRootTurnEnd(events[j]!)) { j++; break }
          j--
        }
        // Include the root `user_message` immediately preceding that root turn start (skipping bookkeeping / meta /
        // subagent events, stopping as soon as we hit an earlier root turn boundary or mid-turn content event).
        let k = j - 1
        let hops = 0
        while (k >= 0 && hops < 24) {
          const prev = events[k]!
          if (isRootEvent(prev)) {
            if (prev.kind === 'user_message') { j = k; break }
            if (prev.kind === 'turn_ended' || prev.kind === 'turn_started' || prev.kind === 'turn_active' || ROOT_MID_TURN_KINDS.has(prev.kind)) {
              break
            }
          }
          k--
          hops++
        }
        return j
      }
    }
  }
  return 0
}

/** Keep the initial cold window at one clean block (`TURNS_PER_BLOCK` completed turns); put earlier snapshot turns into `carry`. */
function seedWindow(entry: SessionEntry): void {
  const events = entry.events
  if (events.length === 0) return
  const cut = blockStartIndex(events, TURNS_PER_BLOCK)
  if (cut <= 0) return
  entry.carry = events.slice(0, cut)
  entry.events = events.slice(cut)
  entry.beforeSeq = entry.events[0] ? eventStartSeq(entry.events[0]) : entry.beforeSeq
  entry.hasMoreBefore = true
  project(entry)
}

/** Completed root turns in an event list (the unit of a rendered block). */
const rootTurnEnds = (events: readonly SessionEvent[]): number => {
  let n = 0
  for (let i = 0; i < events.length; i++) if (isRootTurnEnd(events[i]!)) n++
  return n
}

/**
 * True when `events` already holds a clean `targetTurns`-turn block without missing the opening `user_message`
 * of the oldest turn in that block (or when no older history exists on the hub).
 */
export function hasCleanTurnBlock(events: readonly SessionEvent[], targetTurns: number, hasMore: boolean): boolean {
  if (!hasMore) return true
  const ends = rootTurnEnds(events)
  if (ends < targetTurns) return false
  const cut = blockStartIndex(events, targetTurns)
  if (cut > 0) return true
  return startsWithRootUserMessage(events)
}

/** Cut `events` on a clean root-turn boundary (target `targetTurns` turns; never emit a jagged partial turn if >= 1 full turn exists). */
function cutCleanTurnBlock(
  events: SessionEvent[],
  targetTurns: number,
  hasMore: boolean,
): { chunk: SessionEvent[]; rest: SessionEvent[]; hasMore: boolean } {
  if (events.length === 0) return { chunk: [], rest: [], hasMore: false }
  const ends = rootTurnEnds(events)
  if (ends >= targetTurns) {
    const cut = blockStartIndex(events, targetTurns)
    return { chunk: events.slice(cut), rest: events.slice(0, cut), hasMore: cut > 0 ? true : hasMore }
  }
  if (ends >= 1 && hasMore) {
    let cut = blockStartIndex(events, ends)
    if (cut === 0 && !startsWithRootUserMessage(events) && ends > 1) {
      cut = blockStartIndex(events, ends - 1)
    }
    return { chunk: events.slice(cut), rest: events.slice(0, cut), hasMore: true }
  }
  return { chunk: events, rest: [], hasMore }
}

/**
 * Pull `/history` pages backward (4 parallel pages per RTT when dense, seamless sequential fallback on sparse seqs)
 * strictly by TURN COUNT (`targetTurns` complete root turns including the opening `user_message`), rather than
 * stopping prematurely at a small raw-event count like 1,600 events.
 */
async function fetchBackwardUntilTurns(
  sid: string,
  initialEvents: SessionEvent[],
  initialCursor: number | null,
  initialHasMore: boolean,
  targetTurns: number,
): Promise<{ events: SessionEvent[]; hasMore: boolean }> {
  let events = initialEvents.slice()
  let cursor = initialCursor
  let hasMore = initialHasMore
  let pagesFetched = 0
  let useSequential = false

  while (hasMore && cursor !== null && pagesFetched < MAX_BLOCK_PAGES && !hasCleanTurnBlock(events, targetTurns, hasMore)) {
    const ends = rootTurnEnds(events)
    const hasOneCleanTurn = ends >= 1 && (blockStartIndex(events, 1) > 0 || startsWithRootUserMessage(events))
    const ceiling = hasOneCleanTurn ? MAX_BLOCK_EVENTS : MAX_SINGLE_TURN_EVENTS
    if (events.length >= ceiling) break

    // Only need 1 probe page when we already have `targetTurns` turns and just want to capture a leading `user_message`
    // sitting right before `turn_started` (or confirm an earlier `turn_ended`).
    const remainingBudget = MAX_BLOCK_PAGES - pagesFetched
    const batchSize = (useSequential || ends >= targetTurns || cursor <= BLOCK_PAGE)
      ? 1
      : Math.min(PARALLEL_BATCH_PAGES, remainingBudget)

    const cursors: number[] = []
    for (let b = 0; b < batchSize; b++) {
      const c = cursor - b * BLOCK_PAGE
      if (c > 0) cursors.push(c)
    }
    if (cursors.length === 0) { hasMore = false; break }

    if (cursors.length === 1) {
      const page = await fetchPage(sid, cursors[0]!)
      pagesFetched++
      if (page.events.length === 0) { hasMore = false; break }
      events = mergeSessionEvents(page.events, events)
      cursor = events[0] ? eventStartSeq(events[0]) : null
      hasMore = page.hasMore
      continue
    }

    let pages: Awaited<ReturnType<typeof fetchPage>>[] | null = null
    try {
      pages = await Promise.all(cursors.map((c) => fetchPage(sid, c)))
      pagesFetched += cursors.length
    } catch {
      useSequential = true
      continue
    }

    // `pages[0]` was requested at the exact current `cursor`, so it is ALWAYS valid; attach subsequent speculative
    // parallel pages as long as each connects contiguously to the previous page's oldest seq.
    const first = pages[0]!
    if (first.events.length === 0) { hasMore = false; break }
    events = mergeSessionEvents(first.events, events)
    cursor = first.events[0]!.seq
    hasMore = first.hasMore

    for (let pi = 1; pi < pages.length && hasMore; pi++) {
      const next = pages[pi]!
      if (next.events.length === 0) { hasMore = false; break }
      const newestInNext = next.events[next.events.length - 1]!.seq
      if (newestInNext === cursor - 1) {
        events = mergeSessionEvents(next.events, events)
        cursor = next.events[0]!.seq
        hasMore = next.hasMore
      } else {
        // Sparse / non-contiguous seqs detected: keep everything attached so far and finish sequentially.
        useSequential = true
        break
      }
    }
  }

  return { events, hasMore }
}

export function applySnapshot(entry: SessionEntry, snap: SnapshotResponse, opts: { authoritative?: boolean } = {}): void {
  const hadSnapshot = entry.fetchedAt > 0
  const hadWindow = entry.events.length > 0
  const windowStart = hadSnapshot && hadWindow ? entry.beforeSeq : null
  const prevLastSeq = entry.events.length ? entry.events[entry.events.length - 1]!.seq : entry.lastSeq
  const snapIsBehind = !opts.authoritative && prevLastSeq > snap.asOfSeq

  if (!snapIsBehind || entry.meta === null) {
    entry.meta = entry.pendingMeta ? mergePendingMeta(snap.session, entry.pendingMeta) : snap.session
    entry.pendingMeta = null
  }
  if (!snapIsBehind || entry.serverQueue === null) {
    applyServerQueue(entry, snap.queue ?? null, opts.authoritative === true)
  }
  const snapPending = snap.pendingRequestDetails ?? (snap.pendingRequests ?? []).map((rid) => ({ id: rid, kind: 'unknown' as const }))
  applyEvents(entry, snap.events)
  // Authoritative asOfSeq watermark ONLY on explicit reset/rewind; never truncate live SSE events that arrived
  // while a routine snapshot/watchdog HTTP round-trip was in flight.
  if (opts.authoritative && entry.events.length && entry.events[entry.events.length - 1]!.seq > snap.asOfSeq) {
    entry.events = entry.events.filter((e) => e.seq <= snap.asOfSeq)
    entry.lastSeq = entry.events.length ? entry.events[entry.events.length - 1]!.seq : snap.asOfSeq
    project(entry)
  }
  entry.pending = settledPending(snapPending, entry.events)
  entry.lastSeq = Math.max(entry.lastSeq, snap.asOfSeq, entry.events[entry.events.length - 1]?.seq ?? 0)
  entry.fetchedAt = Date.now()
  entry.lastError = null
  entry.loadingOlder = false
  entry.stale = false
  const snapOldest = snap.events[0]?.seq ?? snap.oldestOrderSeq
  if (windowStart !== null) {
    const older = entry.events.filter((e) => e.seq < windowStart)
    if (older.length > 0) {
      entry.events = entry.events.filter((e) => e.seq >= windowStart)
      entry.carry = mergeSessionEvents(older, entry.carry)
      entry.hasMoreBefore = true
      entry.beforeSeq = entry.events[0] ? eventStartSeq(entry.events[0]) : windowStart
      entry.chunk = null
      entry.chunkRest = []
      entry.chunkHasMore = false
      entry.chunkCursor = null
      project(entry)
    } else {
      entry.beforeSeq = entry.events[0] ? eventStartSeq(entry.events[0]) : windowStart
    }
    const localOldest = (entry.carry[0] ? eventStartSeq(entry.carry[0]) : null)
      ?? (entry.events[0] ? eventStartSeq(entry.events[0]) : null)
      ?? windowStart
    const snapCoversLocalOldest = snapOldest !== null && localOldest !== null && snapOldest <= localOldest
    if (snapCoversLocalOldest) {
      entry.carryHasMore = snap.hasMoreBefore
      entry.hasMoreBefore = entry.carry.length > 0 || snap.hasMoreBefore
    } else {
      // Local cache already extends strictly older than the snapshot window: preserve our own older watermark
      // so reaching seq 1 on a cached session never falsely flips `hasMoreBefore` back to true!
      entry.hasMoreBefore = entry.carry.length > 0 || entry.carryHasMore || entry.hasMoreBefore
    }
  } else {
    entry.hasMoreBefore = snap.hasMoreBefore
    entry.carryHasMore = snap.hasMoreBefore
    entry.beforeSeq = entry.events[0] ? eventStartSeq(entry.events[0]) : snap.oldestOrderSeq
    entry.chunk = null
    entry.chunkRest = []
    entry.chunkHasMore = false
    entry.chunkCursor = null
    entry.carry = []
    seedWindow(entry)
  }
  flushEntry(entry.hub, entry.id)
}

async function fetchPage(sid: string, before: number, limit = BLOCK_PAGE): Promise<{ events: SessionEvent[]; hasMore: boolean; nextBefore: number | null }> {
  const p2 = await protocol()
  const raw = await hubClient.get<unknown>(`/api/v1/sessions/${encodeURIComponent(sid)}/history`, { query: { beforeOrderSeq: before, limit } })
  const parsed = p2.HistoryResponseSchema.safeParse(raw)
  if (!parsed.success) throw new ApiError('E_VALIDATION', 'history response is invalid')
  const page = parsed.data
  if (page.sessionId !== sid) throw new ApiError('E_VALIDATION', 'history response belongs to another session')
  return { events: page.events as SessionEvent[], hasMore: page.hasMore, nextBefore: page.nextBeforeOrderSeq }
}

/** True when an opened session's visible window still needs older events to show a complete opening block (including the latest turn's query). */
function needsOpeningFill(entry: SessionEntry): boolean {
  if (!entry.hasMoreBefore || entry.beforeSeq === null) return false
  if (entry.carry.length > 0 && !startsMidTurn(entry.events) && rootTurnEnds(entry.events) >= TURNS_PER_BLOCK) return false
  const remoteHasMore = entry.carry.length > 0 ? entry.carryHasMore : entry.hasMoreBefore
  return !hasCleanTurnBlock(entry.events, TURNS_PER_BLOCK, entry.carry.length > 0 || remoteHasMore)
}

/**
 * Ensure a newly opened session holds a complete opening block (`TURNS_PER_BLOCK` completed turns, or at least the
 * entire latest turn all the way back to its opening `user_message` query). Uses parallel 4-page batches so even
 * multi-thousand-event coding/reasoning turns open cleanly with their query visible.
 */
async function fillWindowToBlock(hub: string, sid: string): Promise<void> {
  const entry = storeEnsure(hub, sid)
  if (entry.loadingOlder || !needsOpeningFill(entry)) return
  const preserveCachedWindow = entry.events.length > 0 && rootTurnEnds(entry.events) >= TURNS_PER_BLOCK
  entry.loadingOlder = true
  notify(hub, sid)
  try {
    const seed = entry.carry.length > 0 ? mergeSessionEvents(entry.carry, entry.events) : entry.events
    const startCursor = seed[0] ? eventStartSeq(seed[0]) : entry.beforeSeq
    const startHasMore = entry.carry.length > 0 ? entry.carryHasMore : entry.hasMoreBefore
    const fetched = await fetchBackwardUntilTurns(sid, seed, startCursor, startHasMore, TURNS_PER_BLOCK)
    if (fetched.events.length === 0) {
      entry.hasMoreBefore = false
      entry.carryHasMore = false
      return
    }
    if (preserveCachedWindow) {
      // Keep the user's already-expanded cached window intact; only prepend newly fetched events needed to close
      // its opening turn cleanly (putting any excess older turns in `carry`).
      const targetEnds = rootTurnEnds(entry.events)
      const cut = targetEnds > 0 ? blockStartIndex(fetched.events, targetEnds) : 0
      entry.events = fetched.events.slice(cut)
      entry.carry = fetched.events.slice(0, cut)
      entry.carryHasMore = fetched.hasMore
      entry.hasMoreBefore = entry.carry.length > 0 || fetched.hasMore
    } else {
      const sliced = cutCleanTurnBlock(fetched.events, TURNS_PER_BLOCK, fetched.hasMore)
      entry.events = sliced.chunk
      entry.carry = sliced.rest
      entry.carryHasMore = fetched.hasMore
      entry.hasMoreBefore = sliced.hasMore
    }
    entry.beforeSeq = entry.events[0] ? eventStartSeq(entry.events[0]) : entry.beforeSeq
    entry.lastSeq = Math.max(entry.lastSeq, entry.events[entry.events.length - 1]?.seq ?? 0)
    entry.chunk = null
    entry.chunkRest = []
    entry.chunkHasMore = false
    entry.chunkCursor = null
    project(entry)
    notify(hub, sid)
    schedulePersist(entry)
  } catch { /* tail stays usable; next open retries */ } finally {
    entry.loadingOlder = false
    notify(hub, sid)
  }
}

/**
 * Guarantee an opened session has at least one complete block (e.g. a long turn whose opening query sits beyond one
 * snapshot page, or a session whose opening visible event sits mid-turn). No-op when we already hold a clean block.
 */
export async function ensureOpeningBlock(hub: string, sid: string): Promise<void> {
  const entry = storeGet(hub, sid)
  if (!entry) return
  if (findSeqGaps(entry.events).length > 0) {
    await healInternalGaps(hub, sid)
  }
  if (needsOpeningFill(entry)) {
    await fillWindowToBlock(hub, sid)
  }
}

const externalSyncTriedAt = new Map<string, number>()

/** Load (or refresh) one session's snapshot. Concurrent calls for the same key share one request (upgrading prefetch -> full open). */
export async function ensureSnapshot(hub: string, sid: string, o: { history?: boolean; prefetch?: boolean; authoritative?: boolean } = {}): Promise<void> {
  const key = keyOf(hub, sid)
  const running = inflight.get(key)
  if (running) {
    await running
    if (o.prefetch) return
    const cur = entries.get(key)
    if (cur && cur.events.length > 0 && findSeqGaps(cur.events).length === 0) return
  }
  const p = (async () => {
    const entry = storeEnsure(hub, sid)
    try {
      const p2 = await protocol()
      await hydrateFromCache(hub, sid)
      let raw = await hubClient.get<unknown>(
        `/api/v1/sessions/${encodeURIComponent(sid)}/snapshot`,
        { query: o.prefetch ? { limit: SNAPSHOT_LIMIT, prefetch: '1' } : { limit: SNAPSHOT_LIMIT } },
      )
      let parsed = p2.SnapshotResponseSchema.safeParse(raw)
      if (!parsed.success) throw new ApiError('E_VALIDATION', 'snapshot failed validation')
      let snap = parsed.data as SnapshotResponse
      // Compatibility fallback for older remote Hubs without lazy `/snapshot` catch-up:
      // if an opened external session still has 0 events, trigger `POST /sync-external` once and re-read `/snapshot`.
      if (
        !o.prefetch
        && snap.events.length === 0
        && snap.session.startedBy === 'device'
        && Boolean(snap.session.engineRef)
        && Date.now() - (externalSyncTriedAt.get(key) ?? 0) > 15_000
      ) {
        externalSyncTriedAt.set(key, Date.now())
        await hubClient.post(`/api/v1/sessions/${encodeURIComponent(sid)}/sync-external`, {}).catch(() => undefined)
        raw = await hubClient.get<unknown>(`/api/v1/sessions/${encodeURIComponent(sid)}/snapshot`, { query: { limit: SNAPSHOT_LIMIT } })
        parsed = p2.SnapshotResponseSchema.safeParse(raw)
        if (parsed.success) snap = parsed.data as SnapshotResponse
      }
      applySnapshot(entry, snap, { authoritative: o.authoritative })
      notify(hub, sid)
      // Heal ANY internal seq hole (whether between old local cache and fresh snapshot, from live SSE frames
      // that raced hydrateFromCache, or from a previously-corrupted disk cache).
      if (findSeqGaps(entry.events).length > 0) {
        if (o.prefetch) {
          void healInternalGaps(hub, sid).catch(() => undefined)
        } else {
          await healInternalGaps(hub, sid)
        }
      }
      // Background sidebar prefetch ONLY warms the snapshot tail — never issue /history calls for unopened sessions!
      if (o.prefetch) return
      // Guarantee opening block has full `TURNS_PER_BLOCK` turns (or full latest turn back to its opening query)
      if (needsOpeningFill(entry)) {
        await fillWindowToBlock(hub, sid)
      }
      // Silently prefetch ONE older block into `entry.chunk` (outside rendered DOM) so top-scroll reveal is instant!
      // When `history: false`, only cut locally from `carry` if it already holds a clean block (0 extra /history requests on cached reopen).
      if (o.history !== false || (entry.carry.length > 0 && hasCleanTurnBlock(entry.carry, TURNS_PER_BLOCK, entry.carryHasMore))) {
        void prefetchOlder(hub, sid).catch(() => undefined)
      }
    } catch (e) {
      const err = asErr(e)
      entry.lastError = err
      notify(hub, sid)
      throw err
    } finally {
      inflight.delete(key)
    }
  })()
  inflight.set(key, p)
  return p
}

async function collectBlock(sid: string, entry: SessionEntry): Promise<{ chunk: SessionEvent[]; rest: SessionEvent[]; hasMore: boolean; carryHasMore: boolean }> {
  const initialEvents = entry.carry.slice()
  const initialCursor: number | null = initialEvents[0]?.seq ?? entry.beforeSeq
  const initialHasMore = initialEvents.length > 0 ? entry.carryHasMore : entry.hasMoreBefore

  // Fast local path: if `carry` already holds a clean `TURNS_PER_BLOCK` block (or all remaining history), zero network!
  if (hasCleanTurnBlock(initialEvents, TURNS_PER_BLOCK, initialHasMore)) {
    const sliced = cutCleanTurnBlock(initialEvents, TURNS_PER_BLOCK, initialHasMore)
    return { ...sliced, carryHasMore: initialHasMore }
  }

  const fetched = await fetchBackwardUntilTurns(sid, initialEvents, initialCursor, initialHasMore, TURNS_PER_BLOCK)
  const sliced = cutCleanTurnBlock(fetched.events, TURNS_PER_BLOCK, fetched.hasMore)
  return { ...sliced, carryHasMore: fetched.hasMore }
}

/** Fetch one older block into `entry.chunk` WITHOUT merging it, so the rendered window stays untouched. */
export async function prefetchOlder(hub: string, sid: string): Promise<void> {
  const key = keyOf(hub, sid)
  const existing = prefetching.get(key)
  if (existing) return existing
  const entry = storeEnsure(hub, sid)
  if (entry.loadingOlder || entry.chunk !== null || !entry.hasMoreBefore || entry.beforeSeq === null) return
  const baseBeforeSeq = entry.beforeSeq
  const baseCarryLen = entry.carry.length
  let p!: Promise<void>
  p = (async () => {
    try {
      const block = await collectBlock(sid, entry)
      // Discard stale result if `revealOlder`, `reset`, or another load moved the cursor while we were in flight.
      if (entry.beforeSeq !== baseBeforeSeq || entry.carry.length !== baseCarryLen || entry.chunk !== null) return
      if (block.chunk.length === 0) { entry.hasMoreBefore = false; entry.carryHasMore = false; notify(hub, sid); return }
      entry.chunk = block.chunk
      entry.chunkRest = block.rest
      entry.chunkHasMore = block.carryHasMore
      entry.chunkCursor = block.chunk[0]?.seq ?? null
      schedulePersist(entry)
      notify(hub, sid)
    } catch { /* keep tail usable; next scroll retries */ } finally {
      if (prefetching.get(key) === p) prefetching.delete(key)
    }
  })()
  prefetching.set(key, p)
  return p
}

/**
 * Reveal the next block (0ms instant when prefetched/carried, otherwise fetches with top spinner), then silently
 * prefetches the next block. Called when the reader reaches the top of the transcript.
 */
export async function revealOlder(hub: string, sid: string): Promise<'revealed' | 'loading' | 'empty' | 'error'> {
  const key = keyOf(hub, sid)
  const entry = storeEnsure(hub, sid)
  if (entry.loadingOlder || entry.revealing) return 'loading'
  entry.revealing = true
  let spinnerOn = false
  const consumeChunk = (): 'revealed' => {
    const block = entry.chunk!
    entry.carry = entry.chunkRest
    entry.carryHasMore = entry.chunkHasMore
    entry.chunk = null
    entry.chunkRest = []
    entry.chunkHasMore = false
    entry.chunkCursor = null
    entry.hasMoreBefore = entry.carry.length > 0 || entry.carryHasMore
    applyEvents(entry, block)
    if (entry.events.length) entry.beforeSeq = entry.events[0] ? eventStartSeq(entry.events[0]) : entry.beforeSeq
    if (spinnerOn) { entry.loadingOlder = false; spinnerOn = false }
    notify(hub, sid)
    flushEntry(hub, sid)
    if (entry.hasMoreBefore) void prefetchOlder(hub, sid).catch(() => undefined)
    return 'revealed'
  }
  try {
    if (entry.chunk !== null && entry.chunk.length > 0) {
      return consumeChunk()
    }
    // If a background `prefetchOlder` for this exact cursor is already in flight, await it instead of issuing a
    // duplicate `/history` batch that races with it.
    const inFlightPrefetch = prefetching.get(key)
    if (inFlightPrefetch) {
      entry.loadingOlder = true
      spinnerOn = true
      notify(hub, sid)
      try { await inFlightPrefetch } catch { /* fall through to direct fetch */ }
      if (entry.chunk !== null && entry.chunk.length > 0) {
        return consumeChunk()
      }
    }
    if (!entry.hasMoreBefore || entry.beforeSeq === null) return 'empty'
    if (!spinnerOn) {
      entry.loadingOlder = true
      spinnerOn = true
      notify(hub, sid)
    }
    try {
      const block = await collectBlock(sid, entry)
      if (block.chunk.length > 0) {
        entry.carry = block.rest
        entry.carryHasMore = block.carryHasMore
        entry.hasMoreBefore = entry.carry.length > 0 || entry.carryHasMore
        applyEvents(entry, block.chunk)
        if (entry.events.length) entry.beforeSeq = entry.events[0] ? eventStartSeq(entry.events[0]) : entry.beforeSeq
        flushEntry(hub, sid)
      } else {
        entry.hasMoreBefore = false
        entry.carryHasMore = false
      }
      entry.loadingOlder = false
      spinnerOn = false
      notify(hub, sid)
      return block.chunk.length > 0 ? 'revealed' : 'empty'
    } catch (e) {
      entry.lastError = asErr(e)
      entry.loadingOlder = false
      spinnerOn = false
      notify(hub, sid)
      return 'error'
    } finally {
      if (spinnerOn) {
        entry.loadingOlder = false
        spinnerOn = false
        notify(hub, sid)
      }
      if (entry.hasMoreBefore && entry.chunk === null) {
        void prefetchOlder(hub, sid).catch(() => undefined)
      }
    }
  } finally {
    if (spinnerOn) {
      entry.loadingOlder = false
      notify(hub, sid)
    }
    entry.revealing = false
  }
}

/**
 * Detect and heal every internal `seq` gap in `entry.events` by paging `/history` backwards from the right edge of
 * each gap (newest gap first, up to `MAX_GAP_PAGES * BLOCK_PAGE` = 12,000 events).
 *
 * Invariant: if a gap exceeds the heal budget or cannot be fetched (network/pruned), we NEVER leave two disconnected
 * time periods glued together in `entry.events` — we trim the stale pre-gap prefix, preserve the contiguous post-gap
 * tail, mark `hasMoreBefore = true`, and replace the local cache so scrolling up cleanly loads older history.
 */
export async function healInternalGaps(hub: string, sid: string): Promise<void> {
  const key = keyOf(hub, sid)
  const existing = gapHealing.get(key)
  if (existing) return existing
  const run = (async () => {
    const entry = storeGet(hub, sid)
    if (!entry) return
    const gaps = findSeqGaps(entry.events)
    if (gaps.length === 0) return

    let trimmedToSeq: number | null = null
    let pagesUsed = 0

    // Heal from the newest gap backwards so the most recent turns are always restored first.
    for (let gi = gaps.length - 1; gi >= 0; gi--) {
      const gap = gaps[gi]!
      let cursor = gap.toExclusive
      let closed = false
      let transientError = false
      try {
        while (cursor > gap.fromExclusive + 1 && pagesUsed < MAX_GAP_PAGES) {
          const page = await fetchPage(sid, cursor, BLOCK_PAGE)
          pagesUsed++
          if (page.events.length === 0) break
          const inGap = page.events.filter((e) => e.seq > gap.fromExclusive && e.seq < gap.toExclusive)
          if (inGap.length > 0) applyEvents(entry, inGap)
          const oldestSeq = page.events[0]!.seq
          if (oldestSeq >= cursor) break
          cursor = oldestSeq
          if (cursor <= gap.fromExclusive + 1) {
            closed = true
            break
          }
          if (!page.hasMore) break
        }
      } catch {
        transientError = true
      }
      if (!closed && !transientError && cursor > gap.fromExclusive + 1) {
        // Confirmed unbridgeable (gap > 12,000 events or pruned on Hub): trim the disconnected stale prefix
        // so we never keep or persist two disjoint time periods glued together.
        trimmedToSeq = cursor
        break
      }
    }

    if (trimmedToSeq !== null) {
      const contiguousTail = entry.events.filter((e) => e.seq >= trimmedToSeq)
      entry.events = contiguousTail
      entry.beforeSeq = contiguousTail[0] ? eventStartSeq(contiguousTail[0]) : trimmedToSeq
      entry.lastSeq = contiguousTail.length ? contiguousTail[contiguousTail.length - 1]!.seq : entry.lastSeq
      entry.hasMoreBefore = true
      entry.carry = []
      entry.carryHasMore = true
      entry.chunk = null
      entry.chunkRest = []
      entry.chunkHasMore = false
      entry.chunkCursor = null
      project(entry)
      notify(hub, sid)
      await cacheDrop(entry.space, sid)
      flushEntry(hub, sid)
      return
    }

    notify(hub, sid)
    if (findSeqGaps(entry.events).length === 0) {
      flushEntry(hub, sid)
    }
  })().finally(() => {
    if (gapHealing.get(key) === run) gapHealing.delete(key)
  })
  gapHealing.set(key, run)
  return run
}

function isSaveDataNetwork(): boolean {
  if (typeof navigator === 'undefined') return false
  const conn = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection
  if (!conn) return false
  return conn.saveData === true || conn.effectiveType === '2g' || conn.effectiveType === 'slow-2g'
}

/**
 * Zero-network local cache pre-hydration for visible session lists (especially mobile):
 * populates in-memory `entries` from IndexedDB / JSONL so tapping any previously visited session paints in 0ms.
 * Strictly deduped per session via `entry.hydrated` + `hydration` map; never hits the network.
 */
export function prehydrateCachedSessions(hub: string, sids: readonly string[]): void {
  if (!hub || sids.length === 0) return
  const seen = new Set<string>()
  for (const sid of sids) {
    if (!sid || seen.has(sid)) continue
    seen.add(sid)
    const entry = entries.get(keyOf(hub, sid))
    if (entry && (entry.hydrated || entry.fetchedAt > 0)) continue
    void hydrateFromCache(hub, sid).catch(() => undefined)
  }
}

/** Background warm-up: make opening this session a local 0ms paint. Safe to call repeatedly (TTL + in-flight dedupe). */
export function prefetchSession(hub: string, sid: string, maxAgeMs = PREFETCH_TTL_MS): void {
  if (!hub || !sid) return
  const key = keyOf(hub, sid)
  const entry = entries.get(key)
  if (!entry || (!entry.hydrated && entry.fetchedAt === 0)) {
    void hydrateFromCache(hub, sid).catch(() => undefined)
  }
  if (isSaveDataNetwork()) return
  if (inflight.has(key)) return
  if (entry && entry.fetchedAt > 0 && !entry.stale && Date.now() - entry.fetchedAt < maxAgeMs) return
  void ensureSnapshot(hub, sid, { history: false, prefetch: true }).catch(() => { /* prefetch failures stay silent; opening retries */ })
}

/**
 * Bounded-concurrency, deduplicated batch prefetch for session lists (desktop & mobile).
 *  1. Immediately pre-hydrates local IndexedDB cache for all candidate IDs (0 network bytes).
 *  2. Respects `Save-Data` / `2g` (skips speculative network fetches while keeping local cache instant).
 *  3. Runs at most `concurrency` (default 2) `/snapshot?prefetch=1` requests at once so mobile bandwidth is never saturated.
 */
export function prefetchSessions(
  hub: string,
  sids: readonly string[],
  opts: { concurrency?: number; maxAgeMs?: number } = {},
): void {
  if (!hub || sids.length === 0) return
  const maxAgeMs = opts.maxAgeMs ?? PREFETCH_TTL_MS
  const concurrency = Math.max(1, Math.min(4, opts.concurrency ?? 2))
  const queue: string[] = []
  const seen = new Set<string>()
  for (const sid of sids) {
    if (!sid || seen.has(sid)) continue
    seen.add(sid)
    const key = keyOf(hub, sid)
    const entry = entries.get(key)
    if (!entry || (!entry.hydrated && entry.fetchedAt === 0)) {
      void hydrateFromCache(hub, sid).catch(() => undefined)
    }
    if (inflight.has(key)) continue
    if (entry && entry.fetchedAt > 0 && !entry.stale && Date.now() - entry.fetchedAt < maxAgeMs) continue
    queue.push(sid)
  }
  if (queue.length === 0 || isSaveDataNetwork()) return
  let cursor = 0
  const worker = async (): Promise<void> => {
    while (cursor < queue.length) {
      const sid = queue[cursor++]!
      const key = keyOf(hub, sid)
      const cur = entries.get(key)
      if (inflight.has(key)) continue
      if (cur && cur.fetchedAt > 0 && !cur.stale && Date.now() - cur.fetchedAt < maxAgeMs) continue
      await ensureSnapshot(hub, sid, { history: false, prefetch: true }).catch(() => undefined)
    }
  }
  const n = Math.min(concurrency, queue.length)
  for (let i = 0; i < n; i++) void worker()
}

/** Mark all cached sessions for `hub` as stale without wiping `events`/`fetchedAt` (0ms warm paint, background revalidate). */
export function storeMarkAllStale(hub: string): void {
  for (const entry of entries.values()) {
    if (entry.hub === hub) entry.stale = true
  }
}

/** Re-align every open session after a mux reconnect or global reset. */
export function refreshOpenSessions(hub: string): void {
  for (const sid of openSessions(hub)) void ensureSnapshot(hub, sid, { history: false }).catch(() => { /* shown via conn badge */ })
}

/* ---------------- housekeeping / tests ---------------- */

/** Drop one permanently deleted session from memory and persistent device cache. */
export function storeDropSession(hub: string, sid: string): void {
  const key = keyOf(hub, sid)
  const entry = entries.get(key)
  const space = entry !== undefined
    ? entry.space
    : (() => { const curHub = getHub(); return curHub ? stableHubKey(curHub) : undefined })()
  entries.delete(key)
  hydration.delete(key)
  prefetching.delete(key)
  gapHealing.delete(key)
  inflight.delete(key)
  externalSyncTriedAt.delete(key)
  open.get(hub)?.delete(sid)
  if (space !== undefined) {
    if (space) void cacheDrop(space, sid).catch(() => undefined)
    deleteChatScrollPosition(makeChatScrollMemoryKey(space, sid))
  }
  notify(hub, sid)
}

export function storeClear(hub?: string): void {
  if (hub === undefined) {
    entries.clear(); open.clear(); hydration.clear(); prefetching.clear(); gapHealing.clear()
    return
  }
  for (const [key, entry] of entries) {
    if (entry.hub === hub) {
      entries.delete(key); hydration.delete(key); prefetching.delete(key); gapHealing.delete(key)
    }
  }
  open.delete(hub)
}

export function storeSize(hub?: string): number {
  if (hub === undefined) return entries.size
  let n = 0
  for (const entry of entries.values()) if (entry.hub === hub) n++
  return n
}

/** Test seam: drop everything (including the lazily loaded protocol). */
export function __resetStore(): void {
  entries.clear(); open.clear(); listeners.clear(); notifyQueue.clear(); hydration.clear(); inflight.clear(); gapHealing.clear(); prefetching.clear(); externalSyncTriedAt.clear()
  if (notifyFrame !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(notifyFrame)
  notifyFrame = null
  proto = null; protoPromise = null
}
