/**
 * Concurrency-limited, ref-counted LRU `blob:` URL cache for local / SSH remote images
 * rendered inside right-sidebar Markdown previews.
 *
 * Design guarantees:
 * - Zero auth tokens in DOM URLs (every fetched image is stored as an opaque `blob:` URL).
 * - Bounded concurrency (`MAX_MD_IMAGE_CONCURRENCY = 4`) so image-heavy reports never flood SSH / device channels.
 * - Strict per-image size ceiling (`MAX_MD_LOCAL_IMAGE_BYTES = 10 MiB`) & MIME validation (`sniffImageMime`).
 * - Ref-counted blob lifecycle: active viewers pin their `blob:` URLs so LRU eviction or Refresh invalidation
 *   never revokes an in-use URL early, and revokes it the instant the last consumer releases.
 */
import { MAX_MD_LOCAL_IMAGE_BYTES, sniffImageMime } from './markdownLocalImages.ts'

export const MAX_MD_IMAGE_CACHE = 64
export const MAX_MD_IMAGE_CONCURRENCY = 4

export interface LoadedImageBytes {
  bytes: Uint8Array
  mimeType?: string
  size?: number
}

export interface AcquiredLocalImage {
  blobUrl: string
  mimeType: string
  size: number
  release: () => void
}

export type LocalImageLoadErrorCode = 'too_large' | 'unsupported_type' | 'aborted' | 'fetch_failed'

export class LocalImageLoadError extends Error {
  readonly code: LocalImageLoadErrorCode
  readonly apiCode?: string
  constructor(code: LocalImageLoadErrorCode, message: string, apiCode?: string) {
    super(message)
    this.name = 'LocalImageLoadError'
    this.code = code
    if (apiCode) this.apiCode = apiCode
  }
}

interface CacheEntry {
  cacheKey: string
  scopeKey: string
  imageKey: string
  blobUrl: string
  mimeType: string
  size: number
  refs: number
  evicted: boolean
}

const cache = new Map<string, CacheEntry>()
const inflight = new Map<string, Promise<CacheEntry>>()

let activeSlots = 0
const slotWaiters: Array<() => void> = []

function acquireSlot(signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new LocalImageLoadError('aborted', 'aborted'))
  if (activeSlots < MAX_MD_IMAGE_CONCURRENCY) {
    activeSlots += 1
    return Promise.resolve()
  }
  return new Promise<void>((resolve, reject) => {
    const onSlot = () => {
      signal?.removeEventListener('abort', onAbort)
      activeSlots += 1
      resolve()
    }
    const onAbort = () => {
      const idx = slotWaiters.indexOf(onSlot)
      if (idx >= 0) slotWaiters.splice(idx, 1)
      reject(new LocalImageLoadError('aborted', 'aborted'))
    }
    slotWaiters.push(onSlot)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function releaseSlot(): void {
  activeSlots = Math.max(0, activeSlots - 1)
  const next = slotWaiters.shift()
  if (next) next()
}

function safeRevoke(blobUrl: string): void {
  if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    try { URL.revokeObjectURL(blobUrl) } catch { /* ignore */ }
  }
}

function makeCacheKey(scopeKey: string, imageKey: string): string {
  return `${scopeKey}\u0000${imageKey}`
}

function pinEntry(entry: CacheEntry): AcquiredLocalImage {
  entry.refs += 1
  let released = false
  return {
    blobUrl: entry.blobUrl,
    mimeType: entry.mimeType,
    size: entry.size,
    release: () => {
      if (released) return
      released = true
      entry.refs = Math.max(0, entry.refs - 1)
      if (entry.refs === 0 && entry.evicted) {
        safeRevoke(entry.blobUrl)
      }
    },
  }
}

function evictEntry(entry: CacheEntry): void {
  if (cache.get(entry.cacheKey) === entry) {
    cache.delete(entry.cacheKey)
  }
  entry.evicted = true
  if (entry.refs === 0) {
    safeRevoke(entry.blobUrl)
  }
}

function trimLru(): void {
  while (cache.size > MAX_MD_IMAGE_CACHE) {
    const oldestKey = cache.keys().next().value
    if (oldestKey === undefined) break
    const oldest = cache.get(oldestKey)
    cache.delete(oldestKey)
    if (oldest) {
      oldest.evicted = true
      if (oldest.refs === 0) safeRevoke(oldest.blobUrl)
    }
  }
}

/**
 * Synchronously check whether an image is already present in the LRU cache and pin it for immediate rendering.
 */
export function peekCachedMarkdownImage(scopeKey: string, imageKey: string): AcquiredLocalImage | undefined {
  const k = makeCacheKey(scopeKey, imageKey)
  const hit = cache.get(k)
  if (!hit || hit.evicted) return undefined
  // Refresh LRU recency
  cache.delete(k)
  cache.set(k, hit)
  return pinEntry(hit)
}

/**
 * Fetch (or reuse cached) local image bytes into an authenticated, ref-counted `blob:` URL.
 */
export async function acquireMarkdownLocalImage(
  scopeKey: string,
  imageKey: string,
  pathHint: string,
  loader: (signal?: AbortSignal) => Promise<LoadedImageBytes>,
  opts?: { bypassCache?: boolean; signal?: AbortSignal; maxBytes?: number },
): Promise<AcquiredLocalImage> {
  const bypassCache = opts?.bypassCache === true
  const maxBytes = opts?.maxBytes ?? MAX_MD_LOCAL_IMAGE_BYTES
  const cacheKey = makeCacheKey(scopeKey, imageKey)

  if (!bypassCache) {
    const cached = peekCachedMarkdownImage(scopeKey, imageKey)
    if (cached) return cached
  }

  if (opts?.signal?.aborted) {
    throw new LocalImageLoadError('aborted', 'aborted')
  }

  const dedupeKey = bypassCache ? '' : cacheKey
  let pending = dedupeKey ? inflight.get(dedupeKey) : undefined
  if (!pending) {
    const run = (async (): Promise<CacheEntry> => {
      // When deduplicated across multiple consumers, neither slot acquisition nor the shared fetch
      // may bind to the first caller's AbortSignal; each caller still aborts immediately via the outer race.
      await acquireSlot(dedupeKey ? undefined : opts?.signal)
      let raw: LoadedImageBytes
      try {
        raw = await loader(dedupeKey ? undefined : opts?.signal)
      } finally {
        releaseSlot()
      }
      const size = raw.size ?? raw.bytes.byteLength
      if (size <= 0 || size > maxBytes || raw.bytes.byteLength > maxBytes) {
        throw new LocalImageLoadError(
          'too_large',
          size <= 0 ? 'empty image file' : `image exceeds ${Math.round(maxBytes / (1024 * 1024))} MB limit`,
        )
      }
      const mimeType = sniffImageMime(raw.bytes, pathHint, raw.mimeType)
      if (!mimeType) {
        throw new LocalImageLoadError('unsupported_type', 'not a supported image format')
      }
      const copy = new Uint8Array(raw.bytes.byteLength)
      copy.set(raw.bytes)
      const blobUrl = URL.createObjectURL(new Blob([copy], { type: mimeType }))
      const entry: CacheEntry = {
        cacheKey,
        scopeKey,
        imageKey,
        blobUrl,
        mimeType,
        size: raw.bytes.byteLength,
        refs: 0,
        evicted: false,
      }
      const prev = cache.get(cacheKey)
      if (prev) evictEntry(prev)
      cache.set(cacheKey, entry)
      trimLru()
      return entry
    })()

    pending = run
    if (dedupeKey) {
      inflight.set(dedupeKey, run)
      void run.finally(() => {
        if (inflight.get(dedupeKey) === run) inflight.delete(dedupeKey)
      }).catch(() => undefined)
    }
  }

  let entry: CacheEntry
  if (opts?.signal) {
    entry = await new Promise<CacheEntry>((resolve, reject) => {
      const sig = opts.signal!
      if (sig.aborted) {
        reject(new LocalImageLoadError('aborted', 'aborted'))
        return
      }
      const onAbort = () => reject(new LocalImageLoadError('aborted', 'aborted'))
      sig.addEventListener('abort', onAbort, { once: true })
      pending!.then(
        (val) => { sig.removeEventListener('abort', onAbort); resolve(val) },
        (err) => { sig.removeEventListener('abort', onAbort); reject(err) },
      )
    })
  } else {
    entry = await pending
  }

  return pinEntry(entry)
}

/**
 * Invalidate cached local images for `scopeKey` (all images in scope, or only `imageKeys`).
 * Entries still pinned by a mounted viewer are marked evicted and revoked as soon as released.
 */
export function invalidateMarkdownLocalImages(scopeKey: string, imageKeys?: readonly string[]): number {
  let removed = 0
  if (imageKeys && imageKeys.length > 0) {
    for (const imageKey of imageKeys) {
      const k = makeCacheKey(scopeKey, imageKey)
      const entry = cache.get(k)
      if (entry) {
        evictEntry(entry)
        removed += 1
      }
      inflight.delete(k)
    }
    return removed
  }
  for (const [k, entry] of [...cache.entries()]) {
    if (entry.scopeKey === scopeKey) {
      evictEntry(entry)
      removed += 1
    }
    if (k.startsWith(`${scopeKey}\u0000`)) inflight.delete(k)
  }
  return removed
}

/** Clear all cached Markdown local images (used on disconnect or in unit tests). */
export function clearMarkdownImageCache(): void {
  for (const entry of cache.values()) {
    entry.evicted = true
    if (entry.refs === 0) safeRevoke(entry.blobUrl)
  }
  cache.clear()
  inflight.clear()
}

export function getMarkdownImageCacheStats(): { size: number; inflight: number; activeSlots: number } {
  return { size: cache.size, inflight: inflight.size, activeSlots }
}
