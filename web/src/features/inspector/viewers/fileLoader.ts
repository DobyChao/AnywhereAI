/**
 * Authenticated session file loader for Orca multi-format previews (stat, raw streaming, HTTP Range reads, download).
 *
 * Bearer tokens stay strictly in `Authorization` headers and never enter DOM URLs (`blob:` URLs are managed and
 * revoked on tab close / session switch). Gracefully degrades to legacy `GET /files` on older device nodes or stubs.
 */
import { hubClient } from '../../../lib/api'
import { ApiError, isApiError } from '../../../lib/api/client'
import { isUnsupportedRouteError } from '../../live/errors'
import { hasNativeDownload, kind as nativeKind, onNativeDownloadProgress } from '../../../lib/native'
import { baseName } from '../model'
import { classifyFileKind, isBinaryBytes, type ViewerKind } from './fileKind'

export interface SessionFileStat {
  path: string
  kind: 'file' | 'dir' | 'symlink' | 'other'
  size: number
  mtimeMs: number
  ctimeMs?: number
  mimeType?: string
}

/** Target for read-only file APIs: either a session (default string shorthand) or a specific paired device. */
export type FileApiTarget =
  | string
  | { kind: 'session'; sessionId: string }
  | { kind: 'device'; deviceId: string }

export function fileApiBase(target: FileApiTarget): string {
  if (typeof target === 'string') return `/api/v1/sessions/${encodeURIComponent(target)}/files`
  if (target.kind === 'device') return `/api/v1/devices/${encodeURIComponent(target.deviceId)}/files`
  return `/api/v1/sessions/${encodeURIComponent(target.sessionId)}/files`
}

/** 50 MiB whole-file inline preview ceiling (matches server `FILE_RAW_MAX_BYTES` and Orca's paged preview cap). */
export const MAX_PREVIEW_BINARY_BYTES = 52_428_800
/** 100 MiB explicit file download ceiling (matches server `FILE_DOWNLOAD_MAX_BYTES` and `ATTACHMENT_LIMITS.maxBytes`). */
export const MAX_DOWNLOAD_BYTES = 104_857_600
/** 10 MiB text/notebook/CSV preview ceiling. */
export const MAX_PREVIEW_TEXT_BYTES = 10_485_760
/** PDFs above 2 MiB use incremental HTTP Range loading so page 1 renders immediately. */
export const PDF_RANGE_THRESHOLD_BYTES = 2 * 1024 * 1024

export interface DownloadTicketResponse {
  ticket: string
  expiresInMs: number
  url: string
  name: string
  size: number
  mimeType: string
  sha256?: string
}

export interface DownloadProgress {
  id: string
  received: number
  total?: number
  percent?: number
}

export type DownloadResult =
  | { ok: true; name: string; savedPath?: string; size?: number; sha256?: string; method: 'electron' | 'ticket' | 'blob' }
  | { ok: false; code: string; message?: string; details?: Record<string, unknown> }

export async function statSessionFile(
  target: FileApiTarget,
  path: string,
  signal?: AbortSignal,
): Promise<
  | { supported: true; stat: SessionFileStat }
  | { supported: false }
  | { supported: true; error: string; errorDetails?: Record<string, unknown>; errorMessage?: string }
> {
  try {
    const stat = await hubClient.get<SessionFileStat>(
      `${fileApiBase(target)}/stat`,
      { query: { path }, signal, retries: 0 },
    )
    if (!stat || typeof stat.kind !== 'string' || typeof stat.size !== 'number') {
      return { supported: false }
    }
    return { supported: true, stat }
  } catch (e) {
    if (isApiError(e)) {
      if (e.status === 404 && e.code !== 'E_NOT_FOUND' && e.code !== 'E_SESSION_NOT_FOUND') {
        return { supported: false }
      }
      if (e.code === 'E_UNSUPPORTED_METHOD' || e.status === 405 || e.status === 501) {
        return { supported: false }
      }
      const det = e.details && typeof e.details === 'object' ? (e.details as Record<string, unknown>) : undefined
      return {
        supported: true,
        error: e.code,
        ...(det ? { errorDetails: det } : {}),
        ...(e.message ? { errorMessage: e.message } : {}),
      }
    }
    return { supported: true, error: 'E_NETWORK' }
  }
}

function rawFileUrl(target: FileApiTarget, path: string, download = false): { url: string; token: string } {
  const { token } = hubClient.connection()
  const url = hubClient.urlOf(
    `${fileApiBase(target)}/raw`,
    { path, ...(download ? { download: '1' } : {}) },
  )
  return { url, token }
}

async function parseErrorPayload(res: Response): Promise<{ code: string; message?: string; details?: Record<string, unknown> }> {
  try {
    const data = await res.json() as { error?: { code?: string; message?: string; details?: Record<string, unknown> } }
    if (typeof data?.error?.code === 'string') {
      return {
        code: data.error.code,
        ...(typeof data.error.message === 'string' ? { message: data.error.message } : {}),
        ...(data.error.details && typeof data.error.details === 'object' ? { details: data.error.details } : {}),
      }
    }
  } catch { /* ignore */ }
  const code = res.status === 404 ? 'E_NOT_FOUND'
    : res.status === 403 ? 'E_FORBIDDEN'
      : res.status === 413 ? 'E_PAYLOAD_TOO_LARGE'
        : res.status === 503 ? 'E_DEVICE_OFFLINE'
          : 'E_INTERNAL'
  return { code, message: `HTTP ${res.status}` }
}

async function parseErrorCode(res: Response): Promise<string> {
  return (await parseErrorPayload(res)).code
}

export const FILE_CONTENT_CACHE_MAX_ENTRIES = 64
export const FILE_CONTENT_CACHE_MAX_BYTES = 16 * 1024 * 1024
export const FILE_PREFETCH_MAX_BYTES = 256 * 1024

export interface CachedFileContent {
  path: string
  resolvedPath?: string
  text: string
  mimeType: string
  viewerKind: ViewerKind
  byteSize: number
  mtimeMs?: number
  etag?: string
  truncated: boolean
  isBinary?: boolean
  cachedAt: number
}

interface RawFileBytesResult {
  bytes: Uint8Array
  mimeType: string
  size: number
  mtimeMs?: number
  etag?: string
  resolvedPath?: string
  notModified?: boolean
}

const fileContentCache = new Map<string, CachedFileContent>()
let fileContentCacheBytes = 0
const inflightRawRequests = new Map<string, Promise<RawFileBytesResult>>()

function fileCacheKeyOf(target: FileApiTarget, path: string): string {
  let hubUrl = 'disconnected'
  try { hubUrl = hubClient.connection().url } catch { /* disconnected */ }
  return `${hubUrl}\u0000${fileApiBase(target)}\u0000${path}`
}

function entryByteCost(entry: CachedFileContent): number {
  return entry.text.length * 2 + 128
}

export function getCachedFileContent(target: FileApiTarget, path: string): CachedFileContent | undefined {
  const key = fileCacheKeyOf(target, path)
  const hit = fileContentCache.get(key)
  if (!hit) return undefined
  // Refresh LRU recency.
  fileContentCache.delete(key)
  fileContentCache.set(key, hit)
  return hit
}

export function putCachedFileContent(target: FileApiTarget, path: string, entry: CachedFileContent): void {
  const cost = entryByteCost(entry)
  if (cost > FILE_CONTENT_CACHE_MAX_BYTES / 2) return
  const key = fileCacheKeyOf(target, path)
  const prev = fileContentCache.get(key)
  if (prev) {
    fileContentCacheBytes -= entryByteCost(prev)
    fileContentCache.delete(key)
  }
  fileContentCache.set(key, entry)
  fileContentCacheBytes += cost
  while (fileContentCache.size > FILE_CONTENT_CACHE_MAX_ENTRIES || fileContentCacheBytes > FILE_CONTENT_CACHE_MAX_BYTES) {
    const oldestKey = fileContentCache.keys().next().value
    if (oldestKey === undefined) break
    const oldest = fileContentCache.get(oldestKey)
    fileContentCache.delete(oldestKey)
    if (oldest) fileContentCacheBytes = Math.max(0, fileContentCacheBytes - entryByteCost(oldest))
  }
}

export function invalidateCachedFileContent(target: FileApiTarget, path: string): void {
  const key = fileCacheKeyOf(target, path)
  const prev = fileContentCache.get(key)
  if (prev) {
    fileContentCacheBytes = Math.max(0, fileContentCacheBytes - entryByteCost(prev))
    fileContentCache.delete(key)
  }
}

export function clearFileContentCache(): void {
  fileContentCache.clear()
  fileContentCacheBytes = 0
  inflightRawRequests.clear()
}

function parseRawResponseMeta(res: Response): { mtimeMs?: number; etag?: string; resolvedPath?: string; headerSize?: number } {
  const rawMtime = res.headers.get('x-file-mtime')
  const parsedMtime = rawMtime ? Number.parseInt(rawMtime, 10) : Number.NaN
  const rawSize = res.headers.get('x-file-size')
  const parsedSize = rawSize ? Number.parseInt(rawSize, 10) : Number.NaN
  const etag = res.headers.get('etag')?.trim() || undefined
  const rawPath = res.headers.get('x-file-path')
  let resolvedPath: string | undefined
  if (rawPath) {
    try { resolvedPath = decodeURIComponent(rawPath) } catch { resolvedPath = rawPath }
  }
  return {
    ...(Number.isFinite(parsedMtime) && parsedMtime > 0 ? { mtimeMs: parsedMtime } : {}),
    ...(Number.isFinite(parsedSize) && parsedSize >= 0 ? { headerSize: parsedSize } : {}),
    ...(etag ? { etag } : {}),
    ...(resolvedPath ? { resolvedPath } : {}),
  }
}

/** Fetch full raw file bytes over authenticated HTTP (`/files/raw`), with optional ETag revalidation and in-flight deduplication. */
export async function fetchSessionFileBytes(
  target: FileApiTarget,
  path: string,
  signal?: AbortSignal,
  opts?: { ifNoneMatch?: string; deduplicate?: boolean },
): Promise<RawFileBytesResult> {
  const canDedupe = opts?.deduplicate !== false && !opts?.ifNoneMatch
  const dedupeKey = canDedupe ? fileCacheKeyOf(target, path) : ''
  if (canDedupe) {
    const existing = inflightRawRequests.get(dedupeKey)
    if (existing) {
      if (!signal) return existing
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError')
      return new Promise<RawFileBytesResult>((resolve, reject) => {
        const onAbort = () => reject(new DOMException('Aborted', 'AbortError'))
        signal.addEventListener('abort', onAbort, { once: true })
        existing.then(
          (val) => { signal.removeEventListener('abort', onAbort); resolve(val) },
          (err) => { signal.removeEventListener('abort', onAbort); reject(err) },
        )
      })
    }
  }

  const run = (async (): Promise<RawFileBytesResult> => {
    const { url, token } = rawFileUrl(target, path, false)
    const headers: Record<string, string> = { authorization: `Bearer ${token}` }
    if (opts?.ifNoneMatch) headers['if-none-match'] = opts.ifNoneMatch
    const res = await fetch(url, {
      method: 'GET',
      headers,
      // Shared deduped fetches intentionally stay uncancellable by a single hover-out so an overlapping click inherits them.
      signal: canDedupe ? undefined : signal,
      cache: 'no-store',
    })
    const meta = parseRawResponseMeta(res)
    if (res.status === 304) {
      return {
        bytes: new Uint8Array(0),
        mimeType: res.headers.get('content-type')?.split(';')[0]?.trim() || 'application/octet-stream',
        size: meta.headerSize ?? 0,
        ...(meta.mtimeMs !== undefined ? { mtimeMs: meta.mtimeMs } : {}),
        ...(meta.etag ? { etag: meta.etag } : {}),
        ...(meta.resolvedPath ? { resolvedPath: meta.resolvedPath } : {}),
        notModified: true,
      }
    }
    if (!res.ok) {
      const err = await parseErrorPayload(res)
      throw new ApiError(err.code, err.message ?? `file raw fetch failed (${res.status})`, res.status, err.details)
    }
    const buf = await res.arrayBuffer()
    const bytes = new Uint8Array(buf)
    const mimeType = res.headers.get('content-type')?.split(';')[0]?.trim() || 'application/octet-stream'
    return {
      bytes,
      mimeType,
      size: bytes.byteLength,
      ...(meta.mtimeMs !== undefined ? { mtimeMs: meta.mtimeMs } : {}),
      ...(meta.etag ? { etag: meta.etag } : {}),
      ...(meta.resolvedPath ? { resolvedPath: meta.resolvedPath } : {}),
    }
  })()

  if (!canDedupe) return run

  inflightRawRequests.set(dedupeKey, run)
  void run.finally(() => {
    if (inflightRawRequests.get(dedupeKey) === run) inflightRawRequests.delete(dedupeKey)
  }).catch(() => undefined)
  if (!signal) return run
  if (signal.aborted) throw new DOMException('Aborted', 'AbortError')
  return new Promise<RawFileBytesResult>((resolve, reject) => {
    const onAbort = () => reject(new DOMException('Aborted', 'AbortError'))
    signal.addEventListener('abort', onAbort, { once: true })
    run.then(
      (val) => { signal.removeEventListener('abort', onAbort); resolve(val) },
      (err) => { signal.removeEventListener('abort', onAbort); reject(err) },
    )
  })
}

const PREFETCHABLE_TEXT_KINDS = new Set<ViewerKind>(['code', 'text', 'markdown', 'json', 'html', 'svg', 'csv', 'ipynb', 'mermaid'])

/** Silently prefetch a small text/code file on hover into `fileContentCache` (deduplicated with real opens). */
export async function prefetchSessionFile(
  target: FileApiTarget,
  path: string,
  meta?: { byteSize?: number; mtimeMs?: number; kind?: string },
): Promise<void> {
  if (meta?.kind && meta.kind !== 'file') return
  if (meta?.byteSize !== undefined && meta.byteSize > FILE_PREFETCH_MAX_BYTES) return
  const classified = classifyFileKind(path)
  if (!PREFETCHABLE_TEXT_KINDS.has(classified.kind)) return
  const cached = getCachedFileContent(target, path)
  if (cached) {
    if (meta?.mtimeMs !== undefined && cached.mtimeMs === meta.mtimeMs) return
    if (meta?.mtimeMs === undefined && Date.now() - cached.cachedAt < 15_000) return
  }
  try {
    const raw = await fetchSessionFileBytes(target, path, undefined, { deduplicate: true })
    if (raw.notModified) return
    if (raw.size > FILE_PREFETCH_MAX_BYTES) return
    if (isBinaryBytes(raw.bytes)) {
      putCachedFileContent(target, path, {
        path,
        ...(raw.resolvedPath ? { resolvedPath: raw.resolvedPath } : {}),
        text: '',
        mimeType: raw.mimeType || classified.mimeType,
        viewerKind: 'binary',
        byteSize: raw.size,
        ...(raw.mtimeMs !== undefined ? { mtimeMs: raw.mtimeMs } : meta?.mtimeMs !== undefined ? { mtimeMs: meta.mtimeMs } : {}),
        ...(raw.etag ? { etag: raw.etag } : {}),
        truncated: false,
        isBinary: true,
        cachedAt: Date.now(),
      })
      return
    }
    const decoded = new TextDecoder('utf-8', { ignoreBOM: false }).decode(raw.bytes)
    putCachedFileContent(target, path, {
      path,
      ...(raw.resolvedPath ? { resolvedPath: raw.resolvedPath } : {}),
      text: decoded,
      mimeType: classified.mimeType || raw.mimeType,
      viewerKind: classified.kind,
      byteSize: raw.size,
      ...(raw.mtimeMs !== undefined ? { mtimeMs: raw.mtimeMs } : meta?.mtimeMs !== undefined ? { mtimeMs: meta.mtimeMs } : {}),
      ...(raw.etag ? { etag: raw.etag } : {}),
      truncated: false,
      cachedAt: Date.now(),
    })
  } catch {
    /* hover prefetch is strictly best-effort */
  }
}

/** Fetch one inclusive byte range `[begin, endExclusive)` over authenticated HTTP `Range` (`206 Partial Content`). */
export async function fetchSessionFileRange(
  target: FileApiTarget,
  path: string,
  begin: number,
  endExclusive: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const { url, token } = rawFileUrl(target, path, false)
  const inclusiveEnd = Math.max(begin, endExclusive - 1)
  const res = await fetch(url, {
    method: 'GET',
    headers: {
      authorization: `Bearer ${token}`,
      range: `bytes=${String(begin)}-${String(inclusiveEnd)}`,
    },
    signal,
    cache: 'no-store',
  })
  if (!res.ok) {
    throw new ApiError(await parseErrorCode(res), `file range fetch failed (${res.status})`, res.status)
  }
  const buf = await res.arrayBuffer()
  return new Uint8Array(buf)
}

/** Create an authenticated object URL (`blob:...`) for binary image/audio/video previews. Caller must revoke it. */
export async function fetchSessionFileBlobUrl(
  target: FileApiTarget,
  path: string,
  fallbackMime: string,
  signal?: AbortSignal,
): Promise<{ blobUrl: string; mimeType: string; size: number }> {
  const { bytes, mimeType, size } = await fetchSessionFileBytes(target, path, signal)
  const effectiveMime = mimeType && mimeType !== 'application/octet-stream' ? mimeType : fallbackMime
  const blob = new Blob([bytes.buffer as ArrayBuffer], { type: effectiveMime })
  const blobUrl = URL.createObjectURL(blob)
  return { blobUrl, mimeType: effectiveMime, size }
}

const DEVICE_IMAGE_LRU_MAX = 64
const deviceImageCache = new Map<string, string>()
const deviceImageInflight = new Map<string, Promise<string>>()

/** Fetch a read-only device image over `/api/v1/devices/:id/files/raw` into a cached `blob:` URL (zero token in DOM). */
export async function fetchDeviceImageBlobUrl(
  deviceId: string,
  path: string,
  fallbackMime = 'image/png',
): Promise<string> {
  const { url: hubUrl } = hubClient.connection()
  const key = `${hubUrl}\u0000${deviceId}\u0000${path}`
  const hit = deviceImageCache.get(key)
  if (hit) {
    deviceImageCache.delete(key)
    deviceImageCache.set(key, hit)
    return hit
  }
  const inflight = deviceImageInflight.get(key)
  if (inflight) return inflight
  const req = fetchSessionFileBlobUrl({ kind: 'device', deviceId }, path, fallbackMime)
    .then(({ blobUrl }) => {
      deviceImageCache.set(key, blobUrl)
      while (deviceImageCache.size > DEVICE_IMAGE_LRU_MAX) {
        const oldest = deviceImageCache.keys().next().value
        if (oldest === undefined) break
        const oldUrl = deviceImageCache.get(oldest)
        deviceImageCache.delete(oldest)
        if (oldUrl && typeof URL.revokeObjectURL === 'function') {
          try { URL.revokeObjectURL(oldUrl) } catch { /* ignore */ }
        }
      }
      return blobUrl
    })
    .finally(() => {
      deviceImageInflight.delete(key)
    })
  deviceImageInflight.set(key, req)
  return req
}

function triggerAnchorDownload(href: string, filename: string, openExternalOnCapacitor = false): void {
  if (openExternalOnCapacitor && nativeKind() === 'capacitor') {
    const opened = window.open(href, '_blank', 'noopener')
    if (opened) return
  }
  const link = document.createElement('a')
  link.href = href
  link.download = filename
  link.rel = 'noopener noreferrer'
  document.body.appendChild(link)
  link.click()
  link.remove()
}

type DownloadTicketRequest =
  | { kind: 'device'; deviceId: string; path: string }
  | { kind: 'session'; sessionId: string; path: string }
  | { kind: 'attachment'; attachmentId: string }

/** Request a short-lived, resource-bound download ticket (pre-flights online status, permissions, and 100 MiB cap). */
export async function requestDownloadTicket(req: DownloadTicketRequest): Promise<DownloadTicketResponse> {
  return hubClient.post<DownloadTicketResponse>('/api/v1/files/download-ticket', req)
}

async function executeTicketDownload(
  ticket: DownloadTicketResponse,
  fallbackName: string,
  opts?: { onProgress?: (p: DownloadProgress) => void },
): Promise<DownloadResult> {
  const filename = ticket.name || fallbackName || 'download'
  const absUrl = hubClient.urlOf(ticket.url)
  if (hasNativeDownload() && window.aaNative?.downloadFile) {
    const id = `dl_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
    const off = onNativeDownloadProgress((ev) => {
      if (ev.id === id) opts?.onProgress?.(ev)
    })
    try {
      const res = await window.aaNative.downloadFile({
        id,
        url: absUrl,
        filename,
        expectedSize: ticket.size,
        ...(ticket.sha256 ? { expectedSha256: ticket.sha256 } : {}),
      })
      if (res.ok) {
        return {
          ok: true,
          name: res.value.name,
          savedPath: res.value.path,
          size: res.value.size,
          sha256: res.value.sha256,
          method: 'electron',
        }
      }
      return {
        ok: false,
        code: res.error?.code || 'E_INTERNAL',
        ...(res.error?.message ? { message: res.error.message } : {}),
        ...(res.error?.details ? { details: res.error.details } : {}),
      }
    } finally {
      off()
    }
  }
  // Browser / Mobile Capacitor: hand the short-lived streaming HTTP URL directly to the browser/OS download manager
  // (avoids buffering 100 MiB in JS heap and avoids Android WebView blob: download failures).
  triggerAnchorDownload(absUrl, filename, true)
  return {
    ok: true,
    name: filename,
    size: ticket.size,
    ...(ticket.sha256 ? { sha256: ticket.sha256 } : {}),
    method: 'ticket',
  }
}

/**
 * Download a Hub-hosted attachment (`att_*`) via streaming download ticket (up to 100 MiB) with structured errors.
 */
export async function downloadAttachmentFile(
  attachmentId: string,
  fallbackName = 'attachment',
  opts?: { onProgress?: (p: DownloadProgress) => void },
): Promise<DownloadResult> {
  try {
    const ticket = await requestDownloadTicket({ kind: 'attachment', attachmentId })
    return await executeTicketDownload(ticket, fallbackName, opts)
  } catch (e) {
    if (isApiError(e) && !isUnsupportedRouteError(e)) {
      return {
        ok: false,
        code: e.code,
        message: e.message,
        ...(e.details && typeof e.details === 'object' ? { details: e.details as Record<string, unknown> } : {}),
      }
    }
    // Older Hub fallback without `/api/v1/files/download-ticket`: authenticated fetch with explicit error propagation.
    try {
      const { token } = hubClient.connection()
      const url = hubClient.urlOf(`/api/v1/attachments/${encodeURIComponent(attachmentId)}`, { download: '1' })
      const res = await fetch(url, { headers: { authorization: `Bearer ${token}` }, cache: 'no-store' })
      if (!res.ok) {
        const err = await parseErrorPayload(res)
        return { ok: false, ...err }
      }
      const blob = await res.blob()
      const objUrl = URL.createObjectURL(blob)
      triggerAnchorDownload(objUrl, fallbackName, false)
      window.setTimeout(() => URL.revokeObjectURL(objUrl), 30_000)
      return { ok: true, name: fallbackName, size: blob.size, method: 'blob' }
    } catch (err) {
      return { ok: false, code: 'E_NETWORK', message: err instanceof Error ? err.message : 'download failed' }
    }
  }
}

/**
 * Trigger a local desktop/browser/mobile download for a session or device file (streaming up to 100 MiB).
 * Always returns a structured `DownloadResult` so UI surfaces clear reasons instead of silent failures.
 */
export async function downloadSessionFile(
  target: FileApiTarget | undefined,
  path: string,
  fallbackText?: string,
  fallbackMime = 'application/octet-stream',
  opts?: { onProgress?: (p: DownloadProgress) => void; filename?: string },
): Promise<DownloadResult> {
  const name = opts?.filename || baseName(path) || 'download'
  if (!target) {
    if (fallbackText !== undefined) {
      const blob = new Blob([fallbackText], { type: fallbackMime })
      const objUrl = URL.createObjectURL(blob)
      triggerAnchorDownload(objUrl, name, false)
      window.setTimeout(() => URL.revokeObjectURL(objUrl), 30_000)
      return { ok: true, name, size: blob.size, method: 'blob' }
    }
    return { ok: false, code: 'E_DEVICE_OFFLINE', message: 'device is not connected' }
  }

  const ticketReq: DownloadTicketRequest = typeof target === 'string'
    ? { kind: 'session', sessionId: target, path }
    : target.kind === 'device'
      ? { kind: 'device', deviceId: target.deviceId, path }
      : { kind: 'session', sessionId: target.sessionId, path }

  try {
    const ticket = await requestDownloadTicket(ticketReq)
    return await executeTicketDownload(ticket, name, opts)
  } catch (e) {
    if (isApiError(e) && !isUnsupportedRouteError(e)) {
      return {
        ok: false,
        code: e.code,
        message: e.message,
        ...(e.details && typeof e.details === 'object' ? { details: e.details as Record<string, unknown> } : {}),
      }
    }
    if (!isApiError(e)) {
      return { ok: false, code: 'E_NETWORK', message: e instanceof Error ? e.message : 'download failed' }
    }
    // Older Hub fallback without `/api/v1/files/download-ticket`
    try {
      const { url, token } = rawFileUrl(target, path, true)
      const res = await fetch(url, {
        method: 'GET',
        headers: { authorization: `Bearer ${token}` },
        cache: 'no-store',
      })
      if (!res.ok) {
        const err = await parseErrorPayload(res)
        return { ok: false, ...err }
      }
      const blob = await res.blob()
      const objUrl = URL.createObjectURL(blob)
      triggerAnchorDownload(objUrl, name, false)
      window.setTimeout(() => URL.revokeObjectURL(objUrl), 30_000)
      return { ok: true, name, size: blob.size, method: 'blob' }
    } catch (err) {
      if (fallbackText !== undefined) {
        const blob = new Blob([fallbackText], { type: fallbackMime })
        const objUrl = URL.createObjectURL(blob)
        triggerAnchorDownload(objUrl, name, false)
        window.setTimeout(() => URL.revokeObjectURL(objUrl), 30_000)
        return { ok: true, name, size: blob.size, method: 'blob' }
      }
      return { ok: false, code: 'E_NETWORK', message: err instanceof Error ? err.message : 'download failed' }
    }
  }
}
