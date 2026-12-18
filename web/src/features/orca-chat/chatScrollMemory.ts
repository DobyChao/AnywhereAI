/**
 * Per-session chat transcript scroll/reading position memory.
 *
 * Design:
 *  - Keys each session by `(scope, sessionId)` where `scope` is the token-free hub origin (`stableHubKey`)
 *    in live mode or `'demo'` in demo mode — never persists auth tokens or message text.
 *  - Distinguishes tail-following (`atBottom: true`) from history reading (`atBottom: false`).
 *  - Captures up to 4 visible message anchors (`data-orca-key`, viewport `offsetY`, optional durable `seq`,
 *    and `groupIndex` hint) plus `scrollTop` & `scrollRatio` fallbacks so async Markdown/code/image reflows,
 *    virtualization, new tail messages, and desktop↔mobile width changes preserve the exact reading spot.
 *  - Bounded LRU cache (120 entries) backed by per-tab `sessionStorage` (primary, isolates concurrent tabs)
 *    and TTL-guarded `localStorage` mirror (fallback across Electron/Capacitor/browser restarts).
 */

export interface SavedScrollAnchor {
  /** Stable block/group key from `data-orca-key` (e.g. `assistant:m1#s42`, `user:u1`, `proc:tc1`). */
  key: string
  /** Vertical offset in px of the anchor's top edge relative to the scrollport's top (`rowTop - scrollerTop`). */
  offsetY: number
  /** Optional durable event seq extracted from the anchor group for cross-refold / pagination matching. */
  seq?: number
  /** Last known group index inside `renderGroups` (secondary hint only). */
  groupIndex?: number
}

export interface SavedScrollPosition {
  v: 1
  /** True when the reader was following the bottom tail (`stick === true` or within bottom threshold). */
  atBottom: boolean
  /** Fallback absolute `scrollTop` (px) when none of the saved anchors exist in the current transcript. */
  scrollTop: number
  /** Fallback normalized ratio in `[0, 1]` of `maxScroll`. */
  scrollRatio: number
  /** Up to 4 visible anchors ordered top-to-bottom within the scrollport (empty when `atBottom === true`). */
  anchors: SavedScrollAnchor[]
  /** Epoch ms when this position was recorded. */
  updatedAt: number
}

export interface ChatScrollTarget {
  /** Unique token identifying this explicit jump request (typically the raw query string). */
  token: string
  /** Explicit block key (`data-orca-key`) or node ID (`TNode.id`) to jump to. */
  anchorKey?: string
  /** Explicit durable event `seq` to jump to. */
  seq?: number
  /** Explicit search query to open the in-chat find bar and jump to the first match. */
  findQuery?: string
  /** Explicit jump straight to the bottom tail (overrides saved scroll memory). */
  toBottom?: boolean
}

export interface ScrollGroupDescriptor {
  /** Primary key (`group[0].key`) plus any secondary block keys / node IDs inside the group. */
  keys: readonly string[]
  /** Durable event seqs associated with nodes inside this group (if any). */
  seqs: readonly number[]
}

export type ResolvedScrollPlan =
  | { kind: 'bottom' }
  | { kind: 'anchor'; groupIndex: number; key: string; offsetY: number }
  | { kind: 'need_older'; targetSeq: number; fallbackScrollTop: number; fallbackScrollRatio: number }
  | { kind: 'offset'; scrollTop: number; scrollRatio: number }

export const CHAT_SCROLL_STORAGE_KEY = 'aa.chat.scroll.v1'
export const MAX_SCROLL_MEMORY_ENTRIES = 120
export const MAX_SCROLL_ANCHORS = 4
export const LOCAL_STORAGE_TTL_MS = 7 * 24 * 60 * 60 * 1000
const PERSIST_DEBOUNCE_MS = 250
const QUOTA_FALLBACK_ENTRIES = 24
const SCROLL_TARGET_QUERY_KEYS = ['anchor', 'key', 'msg', 'message', 'seq', 'find', 'q', 'bottom', 'tail'] as const

export interface ChatScrollDeletionEvent {
  /** Exact memory key deleted (when one session was removed). */
  key?: string
  /** Scope cleared (when a scope was cleared; both absent means every scope cleared). */
  scope?: string
}

const memory = new Map<string, SavedScrollPosition>()
const deletionListeners = new Set<(event: ChatScrollDeletionEvent) => void>()
let hydrated = false
let persistTimer: ReturnType<typeof setTimeout> | null = null
let dirty = false
let lifecycleCleanup: (() => void) | null = null

/** True when a deletion event covers `memoryKey` (single key, matching scope, or global clear). */
export function chatScrollKeyMatchesDeletion(memoryKey: string, event: ChatScrollDeletionEvent): boolean {
  if (!memoryKey) return false
  if (event.key !== undefined) return memoryKey === event.key
  if (event.scope === undefined) return true
  const prefix = `${event.scope.trim() || 'default'}::`
  return memoryKey.startsWith(prefix)
}

/** Subscribe to scroll-memory deletions so mounted transcripts never resurrect a deleted session on unmount. */
export function subscribeChatScrollDeletion(fn: (event: ChatScrollDeletionEvent) => void): () => void {
  deletionListeners.add(fn)
  return () => { deletionListeners.delete(fn) }
}

function emitDeletion(event: ChatScrollDeletionEvent): void {
  for (const fn of deletionListeners) {
    try { fn(event) } catch { /* listener error must not break deletion */ }
  }
}

/** Build a token-free memory key isolating sessions by server origin (or `'demo'`). */
export function makeChatScrollMemoryKey(scope: string, sessionId: string): string {
  const cleanScope = scope.trim() || 'default'
  const cleanSid = sessionId.trim()
  if (!cleanSid) return ''
  return `${cleanScope}::${cleanSid}`
}

/** Extract an explicit scroll jump target from route query params (`?msg=`, `?anchor=`, `?seq=`, `?find=`, `?q=`, `?bottom=1`). */
export function parseChatScrollTarget(query?: string): ChatScrollTarget | null {
  if (!query || !query.trim()) return null
  const sp = new URLSearchParams(query.replace(/^\?/, ''))
  const rawAnchor = (sp.get('anchor') ?? sp.get('key') ?? sp.get('msg') ?? sp.get('message') ?? '').trim()
  const rawSeq = (sp.get('seq') ?? '').trim()
  const parsedSeq = rawSeq && /^\d+$/.test(rawSeq) ? Number(rawSeq) : undefined
  const seq = parsedSeq !== undefined && Number.isSafeInteger(parsedSeq) && parsedSeq > 0 ? parsedSeq : undefined
  const findQuery = (sp.get('find') ?? sp.get('q') ?? '').trim()
  const rawBottom = (sp.get('bottom') ?? sp.get('tail') ?? '').trim().toLowerCase()
  const toBottom = rawBottom === '1' || rawBottom === 'true'
  if (!rawAnchor && seq === undefined && !findQuery && !toBottom) return null
  return {
    token: query.replace(/^\?/, ''),
    ...(rawAnchor ? { anchorKey: rawAnchor } : {}),
    ...(seq !== undefined ? { seq } : {}),
    ...(findQuery ? { findQuery } : {}),
    ...(toBottom ? { toBottom: true } : {}),
  }
}

/** Remove one-shot scroll-target query params while preserving any unrelated params in the hash URL. */
export function stripChatScrollTargetParams(query?: string): string {
  if (!query || !query.trim()) return ''
  const sp = new URLSearchParams(query.replace(/^\?/, ''))
  for (const k of SCROLL_TARGET_QUERY_KEYS) sp.delete(k)
  return sp.toString()
}

/**
 * Clamp a saved anchor's `offsetY` against the block's current rendered height and the scrollport height.
 *
 * Prevents overshooting past a block (and virtualizer unmount ping-pong) when a block shrank or collapsed
 * between save and restore (e.g., an expanded Bot turn drawer resetting to collapsed on remount), while
 * preserving exact sub-pixel restoration whenever the saved offset still intersects the block & viewport.
 */
export function clampRestoredAnchorOffsetY(offsetY: number, anchorHeight: number, viewportHeight: number): number {
  if (!Number.isFinite(offsetY)) return 0
  if (Number.isFinite(anchorHeight) && anchorHeight > 0) {
    const minVisibleOffset = -(anchorHeight - Math.min(16, anchorHeight))
    if (offsetY < minVisibleOffset) return 0
  }
  if (Number.isFinite(viewportHeight) && viewportHeight > 0) {
    const maxVisibleOffset = viewportHeight - Math.min(16, viewportHeight)
    if (offsetY > maxVisibleOffset) {
      const visibleSlice = Number.isFinite(anchorHeight) && anchorHeight > 0 ? Math.min(anchorHeight, 48) : 48
      return Math.max(0, viewportHeight - visibleSlice)
    }
  }
  return offsetY
}

function clampFinite(value: unknown, fallback: number, min = 0, max = Number.POSITIVE_INFINITY): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, value))
}

function sanitizeAnchor(raw: unknown): SavedScrollAnchor | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if (typeof r.key !== 'string' || !r.key.trim() || r.key.length > 256) return null
  if (typeof r.offsetY !== 'number' || !Number.isFinite(r.offsetY)) return null
  const offsetY = Math.round(clampFinite(r.offsetY, 0, -50_000, 50_000) * 10) / 10
  const seq = typeof r.seq === 'number' && Number.isSafeInteger(r.seq) && r.seq > 0 ? r.seq : undefined
  const groupIndex = typeof r.groupIndex === 'number' && Number.isInteger(r.groupIndex) && r.groupIndex >= 0
    ? r.groupIndex
    : undefined
  return {
    key: r.key,
    offsetY,
    ...(seq !== undefined ? { seq } : {}),
    ...(groupIndex !== undefined ? { groupIndex } : {}),
  }
}

function sanitizePosition(raw: unknown): SavedScrollPosition | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if (r.v !== 1 || typeof r.atBottom !== 'boolean') return null
  const updatedAt = typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) && r.updatedAt > 0
    ? Math.trunc(r.updatedAt)
    : Date.now()
  const scrollTop = Math.round(clampFinite(r.scrollTop, 0, 0, 10_000_000) * 10) / 10
  const scrollRatio = Math.round(clampFinite(r.scrollRatio, r.atBottom ? 1 : 0, 0, 1) * 10_000) / 10_000
  const rawAnchors = Array.isArray(r.anchors) ? r.anchors : []
  const anchors: SavedScrollAnchor[] = []
  if (!r.atBottom) {
    for (let i = 0; i < rawAnchors.length && anchors.length < MAX_SCROLL_ANCHORS; i++) {
      const a = sanitizeAnchor(rawAnchors[i])
      if (a) anchors.push(a)
    }
  }
  return {
    v: 1,
    atBottom: r.atBottom,
    scrollTop,
    scrollRatio,
    anchors,
    updatedAt,
  }
}

function readStorageMap(storage: Storage | undefined, minUpdatedAt = 0): Array<[string, SavedScrollPosition]> {
  if (!storage) return []
  try {
    const raw = storage.getItem(CHAT_SCROLL_STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return []
    const out: Array<[string, SavedScrollPosition]> = []
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (!k || k.length > 512) continue
      const clean = sanitizePosition(v)
      if (!clean) continue
      if (minUpdatedAt > 0 && clean.updatedAt < minUpdatedAt) continue
      out.push([k, clean])
    }
    // Preserve LRU order ascending by updatedAt so newest entries survive trimming.
    out.sort((a, b) => a[1].updatedAt - b[1].updatedAt)
    return out
  } catch {
    return []
  }
}

function trimLru(): void {
  while (memory.size > MAX_SCROLL_MEMORY_ENTRIES) {
    const oldestKey = memory.keys().next().value
    if (oldestKey === undefined) break
    memory.delete(oldestKey)
  }
}

function serializeMemory(limit?: number): string {
  const obj: Record<string, SavedScrollPosition> = {}
  if (limit !== undefined && memory.size > limit) {
    const entries = [...memory.entries()].slice(-limit)
    for (const [k, v] of entries) obj[k] = v
  } else {
    for (const [k, v] of memory) obj[k] = v
  }
  return JSON.stringify(obj)
}

function writeStorageItem(getStorage: () => Storage | undefined, payload: string, fallbackPayload: () => string): void {
  try {
    const storage = getStorage()
    if (!storage) return
    try {
      storage.setItem(CHAT_SCROLL_STORAGE_KEY, payload)
    } catch {
      // Retry once with only the hottest entries when quota is tight.
      if (memory.size > QUOTA_FALLBACK_ENTRIES) {
        storage.setItem(CHAT_SCROLL_STORAGE_KEY, fallbackPayload())
      }
    }
  } catch { /* quota / private mode / disabled storage */ }
}

function writeStorageNow(): void {
  dirty = false
  if (persistTimer !== null) {
    clearTimeout(persistTimer)
    persistTimer = null
  }
  if (typeof window === 'undefined') return
  const payload = serializeMemory()
  let trimmed: string | null = null
  const getTrimmed = () => {
    if (trimmed === null) trimmed = serializeMemory(QUOTA_FALLBACK_ENTRIES)
    return trimmed
  }
  writeStorageItem(() => window.sessionStorage, payload, getTrimmed)
  writeStorageItem(() => window.localStorage, payload, getTrimmed)
}

function schedulePersist(): void {
  dirty = true
  if (persistTimer !== null) return
  persistTimer = setTimeout(() => {
    persistTimer = null
    if (dirty) writeStorageNow()
  }, PERSIST_DEBOUNCE_MS)
}

function bindLifecycleOnce(): void {
  if (lifecycleCleanup !== null || typeof window === 'undefined') return
  const win = window
  const doc = typeof document !== 'undefined' ? document : undefined
  const onFlush = () => {
    if (dirty) writeStorageNow()
  }
  const onVis = () => {
    if (doc && doc.visibilityState === 'hidden') onFlush()
  }
  win.addEventListener('pagehide', onFlush)
  doc?.addEventListener('visibilitychange', onVis)
  lifecycleCleanup = () => {
    win.removeEventListener('pagehide', onFlush)
    doc?.removeEventListener('visibilitychange', onVis)
  }
}

function ensureHydrated(): void {
  if (hydrated) return
  hydrated = true
  bindLifecycleOnce()
  if (typeof window === 'undefined') return
  const now = Date.now()
  // Hydrate localStorage fallback first (TTL-guarded), then overlay per-tab sessionStorage so
  // concurrent browser tabs maintain independent reading positions without clobbering each other.
  let ls: Storage | undefined
  let ss: Storage | undefined
  try { ls = window.localStorage } catch { ls = undefined }
  try { ss = window.sessionStorage } catch { ss = undefined }
  for (const [k, v] of readStorageMap(ls, now - LOCAL_STORAGE_TTL_MS)) {
    memory.delete(k)
    memory.set(k, v)
  }
  for (const [k, v] of readStorageMap(ss, 0)) {
    memory.delete(k)
    memory.set(k, v)
  }
  trimLru()
}

/** Flush any debounced scroll-memory persistence immediately. */
export function flushChatScrollMemory(): void {
  ensureHydrated()
  if (dirty || persistTimer !== null) writeStorageNow()
}

/** Read the saved reading position for `key` (touches LRU order). */
export function loadChatScrollPosition(key: string): SavedScrollPosition | null {
  if (!key) return null
  ensureHydrated()
  const existing = memory.get(key)
  if (!existing) return null
  // Touch LRU recency without forcing a storage write.
  memory.delete(key)
  memory.set(key, existing)
  return existing
}

/** Save or update the reading position for `key` (in-memory LRU immediate; storage debounced unless `flush: true`). */
export function saveChatScrollPosition(
  key: string,
  pos: Omit<SavedScrollPosition, 'v' | 'updatedAt'> & { updatedAt?: number },
  opts?: { flush?: boolean },
): void {
  if (!key) return
  ensureHydrated()
  const clean = sanitizePosition({
    ...pos,
    v: 1,
    updatedAt: pos.updatedAt ?? Date.now(),
  })
  if (!clean) return
  memory.delete(key)
  memory.set(key, clean)
  trimLru()
  if (opts?.flush) writeStorageNow()
  else schedulePersist()
}

/** Remove one deleted/cleared session's saved scroll position immediately. */
export function deleteChatScrollPosition(key: string): void {
  if (!key) return
  ensureHydrated()
  emitDeletion({ key })
  if (!memory.delete(key)) return
  writeStorageNow()
}

/** Remove saved scroll positions for multiple deleted sessions under one scope. */
export function deleteChatScrollPositions(scope: string, sessionIds: Iterable<string>): void {
  ensureHydrated()
  let changed = false
  for (const sid of sessionIds) {
    const key = makeChatScrollMemoryKey(scope, sid)
    if (!key) continue
    emitDeletion({ key })
    if (memory.delete(key)) changed = true
  }
  if (changed) writeStorageNow()
}

/** Remove all saved scroll positions matching `scope` (or all scopes when omitted). */
export function clearChatScrollPositions(scope?: string): void {
  ensureHydrated()
  emitDeletion(scope === undefined ? {} : { scope })
  let changed = false
  if (scope === undefined) {
    changed = memory.size > 0
    memory.clear()
  } else {
    const prefix = `${scope.trim() || 'default'}::`
    for (const k of [...memory.keys()]) {
      if (k.startsWith(prefix)) {
        memory.delete(k)
        changed = true
      }
    }
  }
  if (changed) writeStorageNow()
}

/** Number of currently cached scroll positions (primarily for diagnostics & tests). */
export function chatScrollMemorySize(): number {
  ensureHydrated()
  return memory.size
}

/** Extract a durable event seq embedded in a TNode / block key when present (e.g. `msg#s42` or `notice_42`). */
export function extractSeqFromKey(key: string): number | undefined {
  const hashMatch = /#s(\d+)$/.exec(key)
  if (hashMatch) {
    const n = Number(hashMatch[1])
    if (Number.isSafeInteger(n) && n > 0) return n
  }
  const underMatch = /(?:^|:)(?:notice|retry|info|cmd|unknown|input|session|compaction)_(\d+)$/.exec(key)
  if (underMatch) {
    const n = Number(underMatch[1])
    if (Number.isSafeInteger(n) && n > 0) return n
  }
  return undefined
}

/**
 * Resolve a saved scroll position against the currently rendered groups:
 *  1) `atBottom === true` → jump/follow bottom.
 *  2) Exact key match across the saved multi-anchor list (top visible row first).
 *  3) Durable `seq` match (exact or nearest within loaded seq span); if `seq` is strictly older than the
 *     loaded window, signals `need_older` so the caller can opportunistically pull older history chunks.
 *  4) Graceful fallback to saved `scrollTop` / `scrollRatio`.
 */
export function resolveSavedScrollTarget(
  saved: SavedScrollPosition,
  groups: readonly ScrollGroupDescriptor[],
): ResolvedScrollPlan {
  if (saved.atBottom) return { kind: 'bottom' }
  if (groups.length === 0) {
    return { kind: 'offset', scrollTop: saved.scrollTop, scrollRatio: saved.scrollRatio }
  }

  // 1) Exact key match (checks both group[0].key and inner keys bundled in Bot turn cards).
  const keyToGroup = new Map<string, number>()
  let minLoadedSeq = Number.POSITIVE_INFINITY
  let maxLoadedSeq = Number.NEGATIVE_INFINITY
  for (let gi = 0; gi < groups.length; gi++) {
    const g = groups[gi]!
    for (let ki = 0; ki < g.keys.length; ki++) {
      const k = g.keys[ki]!
      if (!keyToGroup.has(k)) keyToGroup.set(k, gi)
    }
    for (let si = 0; si < g.seqs.length; si++) {
      const s = g.seqs[si]!
      if (s < minLoadedSeq) minLoadedSeq = s
      if (s > maxLoadedSeq) maxLoadedSeq = s
    }
  }

  const hasLoadedSeqs = Number.isFinite(minLoadedSeq) && Number.isFinite(maxLoadedSeq)
  for (let i = 0; i < saved.anchors.length; i++) {
    const a = saved.anchors[i]!
    const gi = keyToGroup.get(a.key)
    if (gi !== undefined) {
      return {
        kind: 'anchor',
        groupIndex: gi,
        key: groups[gi]!.keys[0] ?? a.key,
        offsetY: a.offsetY,
      }
    }
    // If an anchor missed because its durable seq is strictly older than the loaded window,
    // fetch older history first rather than aligning only a lower visible anchor with missing content above it.
    if (hasLoadedSeqs && a.seq !== undefined && a.seq < minLoadedSeq) {
      return {
        kind: 'need_older',
        targetSeq: a.seq,
        fallbackScrollTop: saved.scrollTop,
        fallbackScrollRatio: saved.scrollRatio,
      }
    }
  }

  // 2) Durable seq match: check `need_older` and exact seq across anchors BEFORE falling back to fuzzy nearest seq.
  if (hasLoadedSeqs) {
    for (let i = 0; i < saved.anchors.length; i++) {
      const a = saved.anchors[i]!
      if (a.seq === undefined) continue
      // Strictly older than the currently loaded window -> caller may load older history chunks
      if (a.seq < minLoadedSeq) {
        return {
          kind: 'need_older',
          targetSeq: a.seq,
          fallbackScrollTop: saved.scrollTop,
          fallbackScrollRatio: saved.scrollRatio,
        }
      }
      // Exact seq match
      for (let gi = 0; gi < groups.length; gi++) {
        if (groups[gi]!.seqs.includes(a.seq)) {
          return {
            kind: 'anchor',
            groupIndex: gi,
            key: groups[gi]!.keys[0] ?? a.key,
            offsetY: a.offsetY,
          }
        }
      }
    }
    for (let i = 0; i < saved.anchors.length; i++) {
      const a = saved.anchors[i]!
      if (a.seq === undefined) continue
      // Within loaded seq span (e.g., original block was merged/folded) -> pick nearest group
      if (a.seq <= maxLoadedSeq) {
        let bestGi = -1
        let bestDist = Number.POSITIVE_INFINITY
        for (let gi = 0; gi < groups.length; gi++) {
          for (const s of groups[gi]!.seqs) {
            const d = Math.abs(s - a.seq)
            if (d < bestDist) { bestDist = d; bestGi = gi }
          }
        }
        if (bestGi >= 0) {
          return {
            kind: 'anchor',
            groupIndex: bestGi,
            key: groups[bestGi]!.keys[0] ?? a.key,
            offsetY: a.offsetY,
          }
        }
      }
    }
  }

  // 3) Offset / ratio fallback
  return {
    kind: 'offset',
    scrollTop: saved.scrollTop,
    scrollRatio: saved.scrollRatio,
  }
}

/** Resolve an explicit external target (`?msg=` / `?anchor=` / `?seq=`) against rendered groups. */
export function resolveExplicitScrollTarget(
  target: ChatScrollTarget,
  groups: readonly ScrollGroupDescriptor[],
): { kind: 'match'; groupIndex: number; key: string } | { kind: 'need_older' } | { kind: 'miss' } {
  if (groups.length === 0) return { kind: 'miss' }
  if (target.anchorKey) {
    const needle = target.anchorKey
    for (let gi = 0; gi < groups.length; gi++) {
      const g = groups[gi]!
      if (g.keys.includes(needle)) {
        return { kind: 'match', groupIndex: gi, key: g.keys[0] ?? needle }
      }
    }
    // Also match suffix without kind prefix (e.g., `?msg=m1#s42` matching `assistant:m1#s42` or `user:u1`).
    for (let gi = 0; gi < groups.length; gi++) {
      const g = groups[gi]!
      for (const k of g.keys) {
        const colon = k.indexOf(':')
        if (colon >= 0 && k.slice(colon + 1) === needle) {
          return { kind: 'match', groupIndex: gi, key: g.keys[0] ?? k }
        }
      }
    }
  }
  const targetSeq = target.seq ?? (target.anchorKey ? extractSeqFromKey(target.anchorKey) : undefined)
  if (targetSeq !== undefined) {
    let minLoadedSeq = Number.POSITIVE_INFINITY
    for (let gi = 0; gi < groups.length; gi++) {
      const seqs = groups[gi]!.seqs
      for (const s of seqs) {
        if (s < minLoadedSeq) minLoadedSeq = s
        if (s === targetSeq) {
          return { kind: 'match', groupIndex: gi, key: groups[gi]!.keys[0] ?? '' }
        }
      }
    }
    if (Number.isFinite(minLoadedSeq) && targetSeq < minLoadedSeq) {
      return { kind: 'need_older' }
    }
  }
  return { kind: 'miss' }
}

/** Clamp a fallback scrollTop cleanly against current `maxScroll`, falling back to `scrollRatio` when needed. */
export function computeFallbackScrollTop(scrollTop: number, scrollRatio: number, maxScroll: number): number {
  if (maxScroll <= 0) return 0
  if (Number.isFinite(scrollTop) && scrollTop >= 0 && scrollTop <= maxScroll) {
    return scrollTop
  }
  if (Number.isFinite(scrollRatio) && scrollRatio >= 0 && scrollRatio <= 1) {
    return Math.round(scrollRatio * maxScroll)
  }
  return Math.max(0, Math.min(maxScroll, Number.isFinite(scrollTop) ? scrollTop : maxScroll))
}

/** Test seam: reset in-memory state and hydration flag (optionally clearing Web Storage keys). */
export function __resetChatScrollMemory(clearStorage = false): void {
  if (persistTimer !== null) {
    clearTimeout(persistTimer)
    persistTimer = null
  }
  if (lifecycleCleanup !== null) {
    lifecycleCleanup()
    lifecycleCleanup = null
  }
  dirty = false
  memory.clear()
  hydrated = false
  if (clearStorage && typeof window !== 'undefined') {
    try { window.sessionStorage?.removeItem(CHAT_SCROLL_STORAGE_KEY) } catch { /* ignore */ }
    try { window.localStorage?.removeItem(CHAT_SCROLL_STORAGE_KEY) } catch { /* ignore */ }
  }
}
