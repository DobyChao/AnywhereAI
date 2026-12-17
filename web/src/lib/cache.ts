// Data cache for pages: instant revisit (stale-while-revalidate) + a small persistent snapshot store.
//
// Why: every page in this app gets its data from the store (mock data today, the backend later). Pages that fetch
// asynchronously currently show a skeleton on every visit, so switching back to a page you just looked at "flashes".
// Two tools here:
//
//   useCached(key, fetcher, { ttl })  — returns the last value immediately (no skeleton), refreshes in the background.
//   snapshot(key) / persist(key, v)   — tiny JSON in localStorage so the last value survives a reload.
//
// Nothing here is page-specific; pages opt in by wrapping their async load. The keep-alive host in App.tsx already
// preserves component state for visited pages, so this layer only matters for (a) the first render of a page,
// (b) pages evicted from the keep-alive LRU, and (c) a reload / relaunch.
import { useCallback, useEffect, useRef, useState } from 'react'

/* ---------------- memory + persisted snapshot ---------------- */

interface Entry { value: unknown; at: number }
interface InFlightEntry { promise: Promise<unknown>; gen: number }
const mem = new Map<string, Entry>()
const inFlight = new Map<string, InFlightEntry>()
const fetchGen = new Map<string, number>()
const keyListeners = new Map<string, Set<() => void>>()
const LS_PREFIX = 'aa.cache.'
const LS_MAX_BYTES = 512_000   // snapshots larger than this spill to IndexedDB overflow instead of being silently dropped
const LS_PERSIST_DEBOUNCE_MS = 500
let lsBudget = 3_072_000       // total across all localStorage snapshots; trimmed oldest-first when exceeded
let lsIndexLoaded = false
const lsIndex = new Map<string, { size: number; at: number }>()
const pendingPersist = new Map<string, string>() // memKey -> storageKey
let persistTimer: ReturnType<typeof setTimeout> | null = null
let persistFlushBound = false

const IDB_NAME = 'aa-snapshot-cache'
const IDB_VERSION = 1
const IDB_STORE = 'snapshots'
let idbPromise: Promise<IDBDatabase | null> | null = null

function openOverflowDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined' || indexedDB === null) return Promise.resolve(null)
  idbPromise ??= new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, IDB_VERSION)
      req.onupgradeneeded = () => {
        const db = req.result
        if (!db.objectStoreNames.contains(IDB_STORE)) db.createObjectStore(IDB_STORE)
      }
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => resolve(null)
      req.onblocked = () => resolve(null)
    } catch { resolve(null) }
  })
  return idbPromise
}

async function readOverflow(storageKey: string): Promise<Entry | null> {
  const db = await openOverflowDb()
  if (!db) return null
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readonly')
      const req = tx.objectStore(IDB_STORE).get(storageKey)
      req.onsuccess = () => {
        const e = req.result as Entry | undefined
        resolve(e && typeof e.at === 'number' ? e : null)
      }
      req.onerror = () => resolve(null)
    } catch { resolve(null) }
  })
}

async function writeOverflow(storageKey: string, entry: Entry): Promise<boolean> {
  const db = await openOverflowDb()
  if (!db) return false
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite')
      tx.objectStore(IDB_STORE).put(entry, storageKey)
      tx.oncomplete = () => resolve(true)
      tx.onerror = () => resolve(false)
      tx.onabort = () => resolve(false)
    } catch { resolve(false) }
  })
}

async function deleteOverflow(storageKey: string): Promise<void> {
  const db = await openOverflowDb()
  if (!db) return
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite')
      tx.objectStore(IDB_STORE).delete(storageKey)
      tx.oncomplete = () => resolve()
      tx.onerror = () => resolve()
      tx.onabort = () => resolve()
    } catch { resolve() }
  })
}

async function deleteOverflowPrefix(prefix: string): Promise<void> {
  const db = await openOverflowDb()
  if (!db) return
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, 'readwrite')
      const store = tx.objectStore(IDB_STORE)
      const req = store.openCursor()
      req.onsuccess = () => {
        const cursor = req.result
        if (!cursor) return
        if (typeof cursor.key === 'string' && cursor.key.startsWith(prefix)) {
          cursor.delete()
        }
        cursor.continue()
      }
      tx.oncomplete = () => resolve()
      tx.onerror = () => resolve()
      tx.onabort = () => resolve()
    } catch { resolve() }
  })
}

/** Async hydration from IndexedDB overflow when synchronous localStorage snapshot missed (e.g. >512 KB list). */
export async function hydratePersisted<T>(key: string, persistKey?: string): Promise<{ value: T; at: number } | null> {
  const memHit = mem.get(key)
  if (memHit) return { value: memHit.value as T, at: memHit.at }
  const storageKey = persistKey ?? key
  const lsHit = readLS(storageKey)
  if (lsHit) {
    mem.set(key, lsHit)
    return { value: lsHit.value as T, at: lsHit.at }
  }
  const genBefore = fetchGen.get(key) ?? 0
  const idbHit = await readOverflow(storageKey)
  if (!idbHit) return null
  if ((fetchGen.get(key) ?? 0) !== genBefore) return null
  const cur = mem.get(key)
  if (cur && cur.at >= idbHit.at) return { value: cur.value as T, at: cur.at }
  mem.set(key, idbHit)
  notifyKey(key)
  return { value: idbHit.value as T, at: idbHit.at }
}

function subscribeKey(key: string, fn: () => void): () => void {
  let set = keyListeners.get(key)
  if (!set) { set = new Set(); keyListeners.set(key, set) }
  set.add(fn)
  return () => {
    set!.delete(fn)
    if (set!.size === 0) keyListeners.delete(key)
  }
}
function notifyKey(key: string): void {
  const set = keyListeners.get(key)
  if (!set) return
  for (const fn of set) { try { fn() } catch { /* isolate subscriber */ } }
}

const readLS = (key: string): Entry | null => {
  try {
    const raw = localStorage.getItem(LS_PREFIX + key)
    if (!raw) return null
    const e = JSON.parse(raw) as Entry
    return typeof e?.at === 'number' ? e : null
  } catch { return null }
}

function ensureLsIndex(force = false) {
  if (lsIndexLoaded && !force) return
  lsIndexLoaded = true
  lsIndex.clear()
  try {
    for (const k of Object.keys(localStorage)) {
      if (!k.startsWith(LS_PREFIX)) continue
      const raw = localStorage.getItem(k) || ''
      let at = 0
      try { at = Number((JSON.parse(raw) as Entry)?.at) || 0 } catch { /* ignore */ }
      lsIndex.set(k, { size: raw.length, at })
    }
  } catch { /* private mode / quota */ }
}

function trimLS(forceRescan = false) {
  try {
    ensureLsIndex(forceRescan)
    let total = 0
    for (const r of lsIndex.values()) total += r.size
    if (total <= lsBudget) return
    const rows = [...lsIndex.entries()].map(([k, v]) => ({ k, size: v.size, at: v.at })).sort((a, b) => a.at - b.at)
    for (const r of rows) {
      if (total <= lsBudget) break
      localStorage.removeItem(r.k)
      lsIndex.delete(r.k)
      total -= r.size
    }
  } catch { /* private mode / quota: snapshots are optional */ }
}

function flushPersist() {
  if (persistTimer !== null) {
    clearTimeout(persistTimer)
    persistTimer = null
  }
  if (pendingPersist.size === 0) return
  const pairs = [...pendingPersist.entries()]
  pendingPersist.clear()
  let wrote = false
  for (const [memKey, storageKey] of pairs) {
    const entry = mem.get(memKey)
    if (!entry) continue
    const fullKey = LS_PREFIX + storageKey
    let persistedToLs = false
    try {
      const raw = JSON.stringify(entry)
      if (raw.length <= LS_MAX_BYTES) {
        localStorage.setItem(fullKey, raw)
        if (lsIndexLoaded) lsIndex.set(fullKey, { size: raw.length, at: entry.at })
        wrote = true
        persistedToLs = true
        void deleteOverflow(storageKey)
      }
    } catch { /* quota / private mode: fall through to IndexedDB overflow */ }
    if (!persistedToLs) {
      // Never silently discard large snapshots (e.g. session lists): spill to IndexedDB overflow and only remove
      // an older localStorage entry after IDB commits so restarts always keep durable data.
      void writeOverflow(storageKey, entry).then((ok) => {
        if (!ok) return
        try {
          localStorage.removeItem(fullKey)
          lsIndex.delete(fullKey)
        } catch { /* ignore */ }
      })
    }
  }
  if (wrote) trimLS()
}

function bindPersistFlush() {
  if (persistFlushBound || typeof window === 'undefined') return
  persistFlushBound = true
  window.addEventListener?.('pagehide', flushPersist)
  window.addEventListener?.('beforeunload', flushPersist)
  if (typeof document !== 'undefined') {
    document.addEventListener?.('visibilitychange', () => {
      if (document.visibilityState === 'hidden') flushPersist()
    })
  }
}

/** Last value for `key`, from memory or the persisted snapshot (`persistKey` overrides the localStorage key). Cheap enough to call during render. */
export function snapshot<T>(key: string, persistKey?: string): { value: T; at: number } | null {
  const e = mem.get(key) ?? readLS(persistKey ?? key)
  if (!e) return null
  mem.set(key, e)
  return { value: e.value as T, at: e.at }
}

/** Structural equality for JSON-like data (plain objects, arrays, primitives). Exits on the first difference. */
export function sameJsonValue(a: unknown, b: unknown, depth = 0): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null || depth > 32) return false
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) if (!sameJsonValue(a[i], b[i], depth + 1)) return false
    return true
  }
  if (Array.isArray(b)) return false
  const pa = Object.getPrototypeOf(a), pb = Object.getPrototypeOf(b)
  if ((pa !== Object.prototype && pa !== null) || (pb !== Object.prototype && pb !== null)) return false
  const ka = Object.keys(a as object), kb = Object.keys(b as object)
  if (ka.length !== kb.length) return false
  for (const k of ka) {
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false
    if (!sameJsonValue((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], depth + 1)) return false
  }
  return true
}

/** Store `value` for `key`. Pass `true` (uses `key`) or a stable `persistKey` string to coalesce localStorage writes across reloads. */
export function put<T>(key: string, value: T, persist: boolean | string = false) {
  const at = Date.now()
  // A refetch that returns the same data keeps the previous reference, so memoized consumers (and the store context
  // value built from it) do not re-render for a poll that changed nothing.
  const prev = mem.get(key)
  const stable = prev !== undefined && prev.value !== value && sameJsonValue(prev.value, value) ? prev.value as T : value
  mem.set(key, { value: stable, at })
  notifyKey(key)
  if (!persist) return
  const storageKey = typeof persist === 'string' ? persist : key
  pendingPersist.set(key, storageKey)
  bindPersistFlush()
  if (persistTimer === null) {
    persistTimer = setTimeout(flushPersist, LS_PERSIST_DEBOUNCE_MS)
    ;(persistTimer as unknown as { unref?: () => void }).unref?.()
  }
}

/** List in-memory cache keys starting with `prefix` (for optimistic removals across query variants). */
export function keysByPrefix(prefix: string): string[] {
  const out: string[] = []
  for (const k of mem.keys()) {
    if (k.startsWith(prefix)) out.push(k)
  }
  return out
}

/** Drop a cached value (after a destructive change that makes the snapshot wrong). */
export function invalidate(key: string, persistKey?: string) {
  fetchGen.set(key, (fetchGen.get(key) ?? 0) + 1)
  inFlight.delete(key)
  mem.delete(key)
  pendingPersist.delete(key)
  const storageKey = persistKey ?? key
  lsIndex.delete(LS_PREFIX + storageKey)
  try { localStorage.removeItem(LS_PREFIX + storageKey) } catch { /* ignore */ }
  void deleteOverflow(storageKey)
}

/** Drop all persisted snapshots whose storage key starts with `prefix` (e.g. when clearing/switching hubs). */
export function clearPersistedPrefix(prefix: string) {
  const fullPrefix = LS_PREFIX + prefix
  for (const [mk, sk] of pendingPersist.entries()) {
    if (sk.startsWith(prefix)) pendingPersist.delete(mk)
  }
  try {
    for (const k of Object.keys(localStorage)) {
      if (!k.startsWith(fullPrefix)) continue
      localStorage.removeItem(k)
      lsIndex.delete(k)
    }
  } catch { /* storage blocked */ }
  void deleteOverflowPrefix(prefix)
}

/** Test/QA hook: pretend the browser is short on space. */
export function __setSnapshotBudget(bytes: number) { lsBudget = bytes; flushPersist(); trimLS(true) }

/* ---------------- stale-while-revalidate ---------------- */

export interface Cached<T> {
  /** Last known value — undefined only on a genuinely cold first visit. */
  data: T | undefined
  /** True while a background refresh is in flight (page can show a thin progress line instead of a skeleton). */
  refreshing: boolean
  /** True when `data` is older than `ttl`. */
  stale: boolean
  /** Rejections from the fetcher (kept; the page decides what to show). */
  error: unknown
  /** Force a refresh now (pull-to-refresh, retry button). Optional `coalesceMs` skips redundant refreshes if updated recently. */
  refresh: (opts?: { coalesceMs?: number }) => Promise<void>
}

export interface CachedOptions {
  /** Milliseconds before data counts as stale. Default 30s. */
  ttl?: number
  /** Also persist to localStorage so a reload shows the last data instantly. Default false. */
  persist?: boolean
  /** Stable localStorage key (decoupled from in-memory `key` when the latter uses a per-connection nonce). */
  persistKey?: string
  /** Skip the fetch entirely (e.g. no id yet). */
  enabled?: boolean
}

/**
 * Stale-while-revalidate over any async read.
 *
 *   const { data, refreshing, stale, refresh } = useCached(`inbox:${lang}`, () => api.inbox(), { ttl: 30_000 })
 *   if (!data) return <Skeleton/>          // cold only
 *   return <List dim={stale} items={data}/>
 *
 * The returned value never goes back to undefined while `key` stays the same, so a revisit renders content on the
 * very first frame — which is what removes the skeleton flash.
 */
export function useCached<T>(key: string, fetcher: () => Promise<T> | T, opts: CachedOptions = {}): Cached<T> {
  const { ttl = 30_000, persist = false, persistKey, enabled = true } = opts
  const storageKey = persist ? (persistKey ?? key) : undefined
  const [state, setState] = useState<{ key: string; data: T | undefined; at: number; error: unknown; refreshing: boolean }>(() => {
    const hit = snapshot<T>(key, storageKey)
    return { key, data: hit?.value, at: hit?.at ?? 0, error: null, refreshing: false }
  })
  const fetchRef = useRef(fetcher); fetchRef.current = fetcher
  const seq = useRef(0)
  const activeKey = useRef(key)
  if (activeKey.current !== key) { activeKey.current = key; seq.current++ }
  const hit = state.key === key ? null : snapshot<T>(key, storageKey)
  const current = state.key === key ? state : { key, data: hit?.value, at: hit?.at ?? 0, error: null, refreshing: false }

  const run = useCallback(async (force = false, coalesceMs = 0) => {
    if (activeKey.current !== key) return
    const hit = snapshot<T>(key, storageKey)
    const now = Date.now()
    const fresh = hit && !force && now - hit.at < ttl
    const coalesced = hit && force && coalesceMs > 0 && now - hit.at < coalesceMs
    // Adopt anything newer that another component already fetched for this key.
    setState((s) => s.key !== key ? { key, data: hit?.value, at: hit?.at ?? 0, error: null, refreshing: false } : (hit && hit.at > s.at ? { ...s, data: hit.value, at: hit.at, error: null } : s))
    if (fresh || coalesced) return
    const mine = ++seq.current
    setState((s) => ({ ...s, refreshing: true }))
    try {
      const existing = inFlight.get(key)
      // An explicit forced refresh (`force && coalesceMs === 0`, e.g. right after DELETE/POST/PATCH) must NEVER join
      // an older in-flight poll that started before the mutation committed, or stale pre-mutation rows snap back.
      const reuseExisting = Boolean(existing) && !(force && coalesceMs === 0)
      let pending: Promise<T>
      let pendingGen: number
      if (reuseExisting && existing) {
        pending = existing.promise as Promise<T>
        pendingGen = existing.gen
      } else {
        const gen = (fetchGen.get(key) ?? 0) + 1
        fetchGen.set(key, gen)
        pendingGen = gen
        const nextPromise = Promise.resolve(fetchRef.current()).then((value) => {
          if (fetchGen.get(key) === gen) {
            put(key, value, storageKey ?? false)
          }
          return value
        })
        const entry: InFlightEntry = { promise: nextPromise, gen }
        inFlight.set(key, entry)
        void nextPromise.finally(() => { if (inFlight.get(key) === entry) inFlight.delete(key) }).catch(() => {})
        pending = nextPromise
      }
      const fetched = await pending
      if (mine !== seq.current) return
      const updated = snapshot<T>(key, storageKey)
      if (fetchGen.get(key) !== pendingGen && !updated) {
        setState((s) => (s.refreshing ? { ...s, refreshing: false } : s))
        return
      }
      // `put` may have kept the previous (structurally equal) reference; prefer it so `data` identity stays stable.
      const value = updated && (fetchGen.get(key) !== pendingGen || sameJsonValue(updated.value, fetched))
        ? updated.value
        : fetched
      setState((s) => (s.key === key && s.data === value && !s.error && !s.refreshing && s.at === (updated?.at ?? s.at)
        ? s
        : { key, data: value, at: updated?.at ?? Date.now(), error: null, refreshing: false }))
    } catch (error) {
      if (mine !== seq.current) return
      setState((s) => ({ ...s, error, refreshing: false }))
    }
  }, [key, ttl, storageKey])

  useEffect(() => {
    if (!enabled) return
    const off = subscribeKey(key, () => {
      const hit = snapshot<T>(key, storageKey)
      if (!hit) return
      setState((s) => {
        if (s.key === key && hit.at < s.at) return s
        // Every `put` notifies every instance; when the data reference is unchanged (structurally equal refetch) only
        // re-render if this instance would otherwise flip from stale to fresh or clear an error/refreshing flag.
        if (s.key === key && s.data === hit.value && !s.error && !s.refreshing && Date.now() - s.at <= ttl) return s
        return { key, data: hit.value, at: hit.at, error: null, refreshing: false }
      })
    })
    if (storageKey && !snapshot<T>(key, storageKey)) {
      void hydratePersisted<T>(key, storageKey)
    }
    void run()
    return () => { off(); seq.current++ }
  }, [enabled, key, storageKey, run, ttl])

  const refresh = useCallback((opts?: { coalesceMs?: number }) => run(true, opts?.coalesceMs ?? 0), [run])
  const age = Date.now() - current.at
  return { data: current.data, refreshing: current.refreshing, stale: current.at === 0 || age > ttl, error: current.error, refresh }
}

/* ---------------- helpers ---------------- */

/** Run work when the browser is idle (chunk prefetch, warm-up). Falls back to a timeout in old WebViews. */
export function onIdle(fn: () => void, timeout = 1500): () => void {
  // globalThis, not window: callers such as the docSync library flush also run where `window` is a partial stand-in
  // (Node integration harnesses, workers). In a browser both are the same functions.
  const g = globalThis as any
  const ric = g.requestIdleCallback as undefined | ((cb: () => void, o?: { timeout: number }) => number)
  if (typeof ric === 'function') { const id = ric(fn, { timeout }); return () => g.cancelIdleCallback?.(id) }
  const t = setTimeout(fn, Math.min(timeout, 300))
  return () => clearTimeout(t)
}
