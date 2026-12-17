/**
 * Right-sidebar Markdown file preview with authenticated local / SSH remote image resolution.
 *
 * - Reuses the existing device/session `/files/raw` channel (`fetchSessionFileBytes`) so relative,
 *   parent-relative, absolute, URL-encoded, and Chinese-named images work identically over SSH,
 *   local devices, and paired devices.
 * - Supports `![alt](src)`, titles, reference-style `[id]: src`, and inline HTML `<img src="...">`
 *   while strictly skipping fenced code blocks (` ``` ` / `~~~`) and inline code spans.
 * - Shows a loading placeholder while fetching, a readable error badge (with path + reason, click to retry)
 *   on failure, click-to-open `ImageViewer` zoom on loaded local images, and full cache invalidation on
 *   preview toolbar Refresh (`reloadVersion`).
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type SyntheticEvent } from 'react'
import { MarkdownDelegateProvider, MarkdownText, type MarkdownLabels, type MarkdownPathImages } from '@deepseek-ai/dsh-client-ui-primitives'
import { useT } from '../../../lib/i18n'
import { hubClient } from '../../../lib/api'
import { errorFromResponse, isApiError } from '../../../lib/api/client'
import { dirnameOfPath, normalizeMarkdownFileLinks, resolveChatFilePath } from '../../chat/fileLinks'
import { normalizeMarkdownBareUrls } from '../../chat/urlLinks'
import { docPathFromHref, encodeInternalMarkdownLinks, linkifyDocRefs, workerSessionFromHref } from '../../chat/wikilinks'
import { openWorkerDrawer } from '../../../lib/api/reports'
import { fetchSessionFileBytes, fileApiBase, type FileApiTarget } from './fileLoader'
import {
  extractMarkdownLocalImages,
  LOCAL_IMG_ERROR_SCHEME,
  LOCAL_IMG_LOADING_SCHEME,
  rewriteMarkdownWithLocalImages,
  type LocalImageLoadState,
  type MarkdownLocalImageRef,
} from './markdownLocalImages'
import {
  acquireMarkdownLocalImage,
  invalidateMarkdownLocalImages,
  LocalImageLoadError,
  peekCachedMarkdownImage,
  type AcquiredLocalImage,
  type LoadedImageBytes,
} from './markdownImageCache'

const MAX_CODE_PREVIEW = 300_000

export interface MarkdownViewerProps {
  path: string
  text: string
  eof: boolean
  truncated?: boolean
  labels: MarkdownLabels
  reloadVersion?: number
  /** Session or device file API target (covers SSH remote, local device, and paired devices). */
  imageTarget?: FileApiTarget
  /** Stable cache namespace (`${hubUrl}\0${fileApiBase(target)}`) for LRU isolation and refresh invalidation. */
  imageScopeKey?: string
  /** Optional custom byte fetcher override (primarily for tests / mock hosts). */
  fetchLocalImageBytes?: (ref: MarkdownLocalImageRef, signal?: AbortSignal) => Promise<LoadedImageBytes>
  onOpenLinkedFile?: (req: { path: string; line?: number }) => void
  onOpenExternalUrl?: (url: string) => void
}

function formatImageErrorReason(
  t: (k: string, vars?: Record<string, string | number>) => string,
  err: unknown,
): string {
  if (err instanceof LocalImageLoadError) {
    if (err.code === 'too_large') return t('wb.preview.mdImgTooLarge')
    if (err.code === 'unsupported_type') return t('wb.preview.mdImgUnsupported')
  }
  if (isApiError(err)) {
    if (err.code === 'E_NOT_FOUND') return t('wb.preview.mdImgNotFound')
    if (err.code === 'E_DEVICE_OFFLINE') return t('wb.preview.mdImgOffline')
    if (err.code === 'E_FORBIDDEN') return t('wb.preview.mdImgForbidden')
    if (err.code === 'E_PAYLOAD_TOO_LARGE') return t('wb.preview.mdImgTooLarge')
    return err.code
  }
  return t('wb.preview.mdImgFailedReason')
}

export const MarkdownViewer = memo(function MarkdownViewer({
  path,
  text,
  eof,
  truncated = false,
  labels,
  reloadVersion = 0,
  imageTarget,
  imageScopeKey,
  fetchLocalImageBytes,
  onOpenLinkedFile,
  onOpenExternalUrl,
}: MarkdownViewerProps) {
  const t = useT()
  const clipped = truncated || text.length > MAX_CODE_PREVIEW
  const rawShown = useMemo(() => (text.length > MAX_CODE_PREVIEW ? text.slice(0, MAX_CODE_PREVIEW) : text), [text])
  const parsed = useMemo(() => extractMarkdownLocalImages(rawShown, path), [rawShown, path])
  const localRefSig = useMemo(() => parsed.localRefs.map((r) => r.key).join('\u0000'), [parsed.localRefs])
  const scopeKey = imageScopeKey || 'default'
  const imageTargetKey = imageTarget ? fileApiBase(imageTarget) : ''
  const imageTargetRef = useRef(imageTarget)
  imageTargetRef.current = imageTarget

  const [retryMap, setRetryMap] = useState<Readonly<Record<string, number>>>({})
  const [imageStates, setImageStates] = useState<ReadonlyMap<string, LocalImageLoadState>>(() => new Map())
  const handlesRef = useRef<Map<string, AcquiredLocalImage>>(new Map())
  const prevReloadRef = useRef<{ path: string; scopeKey: string; reloadVersion: number }>({ path, scopeKey, reloadVersion })
  const prevRetryRef = useRef<Readonly<Record<string, number>>>({})

  // Reset per-image retry counters when switching files or scopes (no-op when already empty on initial mount).
  useEffect(() => {
    prevRetryRef.current = {}
    setRetryMap((prev) => (Object.keys(prev).length === 0 ? prev : {}))
  }, [path, scopeKey])

  const releaseAllHandles = useCallback(() => {
    for (const h of handlesRef.current.values()) h.release()
    handlesRef.current.clear()
  }, [])

  useEffect(() => () => {
    releaseAllHandles()
  }, [releaseAllHandles])

  // Fetch all discovered local / SSH remote images with bounded concurrency, LRU cache, and refresh invalidation.
  useEffect(() => {
    const refs = parsed.localRefs
    const prevMeta = prevReloadRef.current
    const isForcedReload = prevMeta.path === path && prevMeta.scopeKey === scopeKey && reloadVersion > prevMeta.reloadVersion
    prevReloadRef.current = { path, scopeKey, reloadVersion }
    const prevRetries = prevRetryRef.current
    prevRetryRef.current = retryMap

    if (refs.length === 0) {
      releaseAllHandles()
      setImageStates((prev) => (prev.size === 0 ? prev : new Map()))
      return
    }

    if (isForcedReload) {
      invalidateMarkdownLocalImages(scopeKey, refs.map((r) => r.key))
    }

    const ctl = new AbortController()
    const nextHandles = new Map<string, AcquiredLocalImage>()
    const initial = new Map<string, LocalImageLoadState>()
    const toFetch: Array<{ ref: MarkdownLocalImageRef; bypass: boolean }> = []

    for (const ref of refs) {
      const isRetried = (retryMap[ref.key] ?? 0) > (prevRetries[ref.key] ?? 0)
      const bypass = isForcedReload || isRetried
      const hit = !bypass ? peekCachedMarkdownImage(scopeKey, ref.key) : undefined
      if (hit) {
        nextHandles.set(ref.key, hit)
        initial.set(ref.key, {
          status: 'ready',
          blobUrl: hit.blobUrl,
          displayPath: ref.displayPath,
          ...(ref.openablePath ? { openablePath: ref.openablePath } : {}),
          mimeType: hit.mimeType,
          size: hit.size,
        })
      } else {
        initial.set(ref.key, { status: 'loading', displayPath: ref.displayPath })
        toFetch.push({ ref, bypass })
      }
    }

    // Swap pinned handles cleanly (old handles release AFTER new handles pin shared entries).
    const prevHandles = handlesRef.current
    handlesRef.current = nextHandles
    for (const h of prevHandles.values()) h.release()

    setImageStates(initial)

    if (toFetch.length === 0) return

    const targetSnapshot = imageTargetRef.current
    const canFetchDevice = Boolean(fetchLocalImageBytes || targetSnapshot)

    const loadOne = async ({ ref, bypass }: { ref: MarkdownLocalImageRef; bypass: boolean }) => {
      const byteLoader = async (signal?: AbortSignal): Promise<LoadedImageBytes> => {
        if (fetchLocalImageBytes) {
          return fetchLocalImageBytes(ref, signal)
        }
        if (ref.kind === 'hub-asset') {
          const { token } = hubClient.connection()
          const url = hubClient.urlOf(ref.fetchPath)
          const res = await fetch(url, {
            method: 'GET',
            headers: { authorization: `Bearer ${token}` },
            signal,
            cache: 'no-store',
          })
          if (!res.ok) {
            const json = await res.json().catch(() => null)
            throw errorFromResponse(res.status, json)
          }
          const buf = await res.arrayBuffer()
          const mimeType = res.headers.get('content-type')?.split(';')[0]?.trim() || 'application/octet-stream'
          return { bytes: new Uint8Array(buf), mimeType, size: buf.byteLength }
        }
        if (!targetSnapshot) {
          throw new LocalImageLoadError('fetch_failed', 'device offline', 'E_DEVICE_OFFLINE')
        }
        const raw = await fetchSessionFileBytes(
          targetSnapshot,
          ref.fetchPath,
          signal,
          bypass ? { deduplicate: false } : { deduplicate: true },
        )
        return { bytes: raw.bytes, mimeType: raw.mimeType, size: raw.size }
      }

      if (ref.kind === 'local' && !canFetchDevice) {
        if (ctl.signal.aborted) return
        setImageStates((prev) => {
          const next = new Map(prev)
          next.set(ref.key, {
            status: 'error',
            displayPath: ref.displayPath,
            reason: t('wb.preview.mdImgOffline'),
          })
          return next
        })
        return
      }

      try {
        const acquired = await acquireMarkdownLocalImage(
          scopeKey,
          ref.key,
          ref.fetchPath,
          byteLoader,
          { bypassCache: bypass, signal: ctl.signal },
        )
        if (ctl.signal.aborted) {
          acquired.release()
          return
        }
        const prevHandle = handlesRef.current.get(ref.key)
        handlesRef.current.set(ref.key, acquired)
        prevHandle?.release()

        setImageStates((prev) => {
          const next = new Map(prev)
          next.set(ref.key, {
            status: 'ready',
            blobUrl: acquired.blobUrl,
            displayPath: ref.displayPath,
            ...(ref.openablePath ? { openablePath: ref.openablePath } : {}),
            mimeType: acquired.mimeType,
            size: acquired.size,
          })
          return next
        })
      } catch (err) {
        if (ctl.signal.aborted) return
        setImageStates((prev) => {
          const next = new Map(prev)
          next.set(ref.key, {
            status: 'error',
            displayPath: ref.displayPath,
            reason: formatImageErrorReason(t, err),
          })
          return next
        })
      }
    }

    for (const item of toFetch) {
      void loadOne(item)
    }

    return () => {
      ctl.abort()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, localRefSig, scopeKey, imageTargetKey, reloadVersion, retryMap, fetchLocalImageBytes])

  const imageLabels = useMemo(() => ({
    loading: (displayPath: string, alt: string) =>
      alt ? t('wb.preview.mdImgLoadingAlt', { alt, path: displayPath }) : t('wb.preview.mdImgLoading', { path: displayPath }),
    failed: (displayPath: string, alt: string, reason: string) =>
      alt
        ? t('wb.preview.mdImgFailedAlt', { alt, path: displayPath, reason })
        : t('wb.preview.mdImgFailed', { path: displayPath, reason }),
  }), [t])

  const rewritten = useMemo(
    () => rewriteMarkdownWithLocalImages(rawShown, parsed, imageStates, imageLabels),
    [rawShown, parsed, imageStates, imageLabels],
  )

  const shown = useMemo(
    () => normalizeMarkdownBareUrls(normalizeMarkdownFileLinks(encodeInternalMarkdownLinks(linkifyDocRefs(rewritten.markdown)))),
    [rewritten.markdown],
  )

  const pathImages = useMemo<MarkdownPathImages | undefined>(() => {
    if (rewritten.readyBlobByDestination.size === 0) return undefined
    const map = rewritten.readyBlobByDestination
    return {
      resolve(value: string) {
        return map.get(value)
      },
    }
  }, [rewritten.readyBlobByDestination])

  const baseDir = useMemo(() => dirnameOfPath(path), [path])

  const handleMdOpenFile = useMemo(
    () =>
      onOpenLinkedFile
        ? (targetPath: string, options?: { line?: number }) => {
            const resolved = resolveChatFilePath(targetPath, { baseDir })
            onOpenLinkedFile({
              path: resolved.path,
              ...(options?.line ?? resolved.line ? { line: options?.line ?? resolved.line } : {}),
            })
          }
        : undefined,
    [onOpenLinkedFile, baseDir],
  )

  const handleMdClick = useCallback((e: ReactMouseEvent<HTMLDivElement>) => {
    if (e.defaultPrevented) return
    const targetEl = e.target as HTMLElement | null

    // 1) Click on a loaded local image -> open in sidebar `ImageViewer` (unless wrapped inside a hyperlink).
    const imgEl = targetEl?.closest?.('img') as HTMLImageElement | null
    if (imgEl && !imgEl.closest('a')) {
      const src = imgEl.getAttribute('src') ?? ''
      const openPath = rewritten.openablePathByBlobUrl.get(src)
      if (openPath && onOpenLinkedFile) {
        e.preventDefault()
        e.stopPropagation()
        onOpenLinkedFile({ path: openPath })
        return
      }
    }

    const anchor = targetEl?.closest?.('a') as HTMLAnchorElement | null
    const href = anchor?.getAttribute('href') ?? null
    if (!href) return

    // 2) Loading placeholder pill: no-op
    if (href.startsWith(LOCAL_IMG_LOADING_SCHEME)) {
      e.preventDefault()
      return
    }

    // 3) Error fallback pill: click retries fetching that specific image with cache bypass
    if (href.startsWith(LOCAL_IMG_ERROR_SCHEME)) {
      e.preventDefault()
      let key = href.slice(LOCAL_IMG_ERROR_SCHEME.length)
      try { key = decodeURIComponent(key) } catch { /* keep raw */ }
      if (key) {
        invalidateMarkdownLocalImages(scopeKey, [key])
        setRetryMap((prev) => ({ ...prev, [key]: (prev[key] ?? 0) + 1 }))
      }
      return
    }

    // 4) Existing worker trace / Vault doc link navigation
    const workerId = workerSessionFromHref(href)
    if (workerId !== undefined) {
      e.preventDefault()
      openWorkerDrawer(workerId, { title: anchor?.textContent?.trim() || undefined })
      return
    }
    const docPath = docPathFromHref(href)
    if (docPath !== undefined) {
      e.preventDefault()
      const encoded = docPath.split('/').map((s) => encodeURIComponent(s)).join('/')
      window.location.hash = `#/docs/${encoded}`
    }
  }, [rewritten.openablePathByBlobUrl, onOpenLinkedFile, scopeKey])

  // Catch browser-level image decode errors (e.g., corrupted PNG bytes) and transition to readable error fallback.
  const handleErrorCapture = useCallback((e: SyntheticEvent<HTMLDivElement>) => {
    const el = e.target as HTMLElement | null
    if (!el || el.tagName !== 'IMG') return
    const src = el.getAttribute('src') ?? ''
    if (!src.startsWith('blob:')) return
    let matchedKey: string | undefined
    for (const [k, st] of imageStates.entries()) {
      if (st.status === 'ready' && st.blobUrl === src) {
        matchedKey = k
        break
      }
    }
    if (!matchedKey) return
    const failedKey = matchedKey
    invalidateMarkdownLocalImages(scopeKey, [failedKey])
    setImageStates((prev) => {
      const cur = prev.get(failedKey)
      if (!cur || cur.status === 'error') return prev
      const next = new Map(prev)
      next.set(failedKey, {
        status: 'error',
        displayPath: cur.displayPath,
        reason: t('wb.preview.mdImgDecodeFailed'),
      })
      return next
    })
  }, [imageStates, scopeKey, t])

  return (
    <div
      className="cx-file-md orca-fe-md"
      data-preview="markdown"
      onClick={handleMdClick}
      onErrorCapture={handleErrorCapture}
    >
      <MarkdownDelegateProvider openFile={handleMdOpenFile} openExternalLink={onOpenExternalUrl}>
        <MarkdownText text={shown} streaming={!eof} labels={labels} pathImages={pathImages} />
      </MarkdownDelegateProvider>
      {clipped && <p className="orca-fe-notice">{t('insp.files.previewTruncated')}</p>}
    </div>
  )
})
