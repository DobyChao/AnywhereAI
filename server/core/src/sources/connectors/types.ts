/**
 * Shared cloud-connector runtime contracts and safe helper utilities. Own work.
 * Secrets are passed in-memory only and must never appear in logs, error messages, or persisted state.
 */
import { ProtocolError } from '@anywhereai/protocol'
import type { EventInput, SourceMonitoring, SourceSubject, ConnectorState } from '../types.ts'
import type { z } from 'zod'

export type NormalizedEvent = z.output<typeof EventInput>

export interface ConnectorTestResult {
  ok: boolean
  accountLabel?: string
  subjects: SourceSubject[]
  errorCode?: string
  detail?: string
}

export interface ConnectorSyncResult {
  subjects: SourceSubject[]
  events: NormalizedEvent[]
  statePatch?: Partial<ConnectorState>
}

export interface ConnectorRuntimeCtx {
  readonly sourceId: string
  readonly kind: string
  readonly provider: string
  readonly config: Record<string, unknown>
  readonly secret: Record<string, unknown>
  readonly monitoring: SourceMonitoring
  readonly state: ConnectorState
  readonly signal: AbortSignal
  readonly fetchFn: typeof fetch
  /** Ingest a batch of normalized events into Core (applies dedupe and monitoring scope). */
  ingest(events: NormalizedEvent[]): Promise<{ accepted: number; duplicates: number; filtered: number }>
  /** Publish discovered subjects into `source_subject_catalog`. */
  publishCatalog(subjects: SourceSubject[]): Promise<void>
  /** Report connector health / heartbeat back to `information_sources`. */
  heartbeat(status: 'ok' | 'error', errorCode?: string, message?: string | null): Promise<void>
  /** Persist updated connector state (cursors, accountLabel, lastSyncAt, etc.) atomically. */
  saveState(patch: Partial<ConnectorState>): Promise<ConnectorState>
  /** Merge refreshed OAuth tokens or rotated secrets into encrypted DB storage (never plaintext). */
  updateSecret(patch: Record<string, unknown>): Promise<void>
  /** Reload the latest encrypted secret from DB into `ctx.secret` (syncs tokens rotated by concurrent syncs). */
  reloadSecret?(): Promise<Record<string, unknown>>
  /** Serialize concurrent OAuth token refreshes for this source so single-use refresh tokens are never double-spent. */
  withSecretLock?<T>(fn: () => Promise<T>): Promise<T>
  /** Update in-memory + DB status badge. */
  setStatus(status: NonNullable<ConnectorState['status']>, message?: string | null): Promise<void>
  /** Reload latest monitoring scope / config from DB (so target toggles apply without restart). */
  reload(): Promise<{ monitoring: SourceMonitoring; config: Record<string, unknown>; state: ConnectorState; paused: boolean }>
  log: {
    info(obj: Record<string, unknown>, msg: string): void
    warn(obj: Record<string, unknown>, msg: string): void
    error(obj: Record<string, unknown>, msg: string): void
  }
}

export interface CloudConnector {
  readonly provider: string
  /** Verify credentials and discover initial subject catalog without persisting anything (persists rotated OAuth tokens if `onRefresh` is supplied). */
  test(
    config: Record<string, unknown>,
    secret: Record<string, unknown>,
    fetchFn?: typeof fetch,
    onRefresh?: (patch: Record<string, unknown>) => Promise<void>,
  ): Promise<ConnectorTestResult>
  /** Pull an on-demand catalog + incremental sync pass. */
  syncOnce(ctx: ConnectorRuntimeCtx): Promise<ConnectorSyncResult>
  /** Long-running background monitor loop until `ctx.signal` is aborted. */
  run(ctx: ConnectorRuntimeCtx): Promise<void>
}

export async function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return
  await new Promise<void>((resolve) => {
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    t.unref?.()
    const onAbort = () => {
      clearTimeout(t)
      resolve()
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export function str(v: unknown, fallback = ''): string {
  return typeof v === 'string' ? v.trim() : fallback
}

export function num(v: unknown, fallback: number): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN
  return Number.isFinite(n) ? n : fallback
}

export function toIsoMs(ms: number | undefined | null): string {
  const n = typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? ms : Date.now()
  return new Date(n).toISOString()
}

export function clampText(s: string, max = 90_000): string {
  const t = s.trim()
  if (t.length <= max) return t
  return t.slice(0, max - 1) + '…'
}

/** Combine a caller AbortSignal with a per-request timeout. */
export function fetchSignal(parent: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs)
  if (!parent) return timeout
  return AbortSignal.any([parent, timeout])
}

/** Parse HTTP Retry-After header (seconds or HTTP-date) or JSON retry_after seconds, clamped to [0, maxMs]. */
export function parseRetryAfterMs(
  headers: Headers | null | undefined,
  bodyRetryAfterSec?: number,
  maxMs = 60_000,
): number | null {
  if (typeof bodyRetryAfterSec === 'number' && Number.isFinite(bodyRetryAfterSec) && bodyRetryAfterSec >= 0) {
    return Math.min(Math.round(bodyRetryAfterSec * 1000), maxMs)
  }
  const raw = headers?.get('retry-after')?.trim()
  if (!raw) return null
  const asNum = Number(raw)
  if (Number.isFinite(asNum) && asNum >= 0) {
    return Math.min(Math.round(asNum * 1000), maxMs)
  }
  const parsedDate = Date.parse(raw)
  if (Number.isFinite(parsedDate)) {
    return Math.min(Math.max(0, parsedDate - Date.now()), maxMs)
  }
  return null
}

/** Extract `retryAfterMs` hint from a ProtocolError if present. */
export function retryAfterOf(err: unknown): number | null {
  if (!(err instanceof ProtocolError)) return null
  const d = err.details as { retryAfterMs?: unknown } | undefined
  return typeof d?.retryAfterMs === 'number' && Number.isFinite(d.retryAfterMs) && d.retryAfterMs >= 0
    ? d.retryAfterMs
    : null
}

export function isRetryableHttpStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599)
}

/** Sleep for an in-call transient retry if delay fits within maxImmediateMs; returns false if caller should surface error. */
export async function waitTransientRetry(
  attempt: number,
  retryAfterMs: number | null,
  signal: AbortSignal | undefined,
  maxImmediateMs = 5_000,
): Promise<boolean> {
  if (signal?.aborted) return false
  const waitMs = retryAfterMs !== null ? retryAfterMs : Math.min(200 * 2 ** attempt, 2_000)
  if (waitMs > maxImmediateMs) return false
  if (waitMs > 0) {
    if (signal) {
      await sleepAbortable(waitMs, signal)
    } else {
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, waitMs)
        t.unref?.()
      })
    }
  }
  return !signal?.aborted
}

/** Strip anything resembling a bearer/bot/OAuth/query token from error text before returning to UI. */
export function safeErrMsg(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? 'unknown error')
  return raw
    .replace(/\b(Bearer|Bot|Basic)\s+\S+/gi, '$1 [redacted]')
    .replace(/\bbot[0-9]{5,}:[A-Za-z0-9_-]{10,}/g, 'bot[redacted]')
    .replace(/\bxox[a-z]+-[A-Za-z0-9-]+/gi, '[redacted]')
    .replace(/\bxapp-[A-Za-z0-9-]+/gi, '[redacted]')
    .replace(/\bya29\.[A-Za-z0-9._-]+/g, '[redacted]')
    .replace(/([?&](?:access_token|refresh_token|client_secret|token|password|key)=)[^&\s]+/gi, '$1[redacted]')
    .slice(0, 300)
}
