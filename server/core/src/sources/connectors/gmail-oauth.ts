/**
 * Gmail official OAuth2 REST API v1 connector (zero external dependencies, strictly read-only).
 * Uses scope `https://www.googleapis.com/auth/gmail.readonly` so unread/read state is never modified.
 * Automatically refreshes expired access tokens using `refreshToken` and persists rotated tokens encrypted.
 */
import { ProtocolError } from '@anywhereai/protocol'
import type { SourceSubject } from '../types.ts'
import { refreshOAuthToken } from '../oauth.ts'
import {
  type CloudConnector,
  type ConnectorRuntimeCtx,
  type ConnectorSyncResult,
  type ConnectorTestResult,
  type NormalizedEvent,
  clampText,
  fetchSignal,
  isRetryableHttpStatus,
  num,
  parseRetryAfterMs,
  retryAfterOf,
  safeErrMsg,
  sleepAbortable,
  str,
  toIsoMs,
  waitTransientRetry,
} from './types.ts'

const DEFAULT_GMAIL_API = 'https://gmail.googleapis.com/gmail/v1/users/me'

interface GmailLabel {
  id: string
  name: string
  type?: 'system' | 'user'
}

interface GmailPart {
  mimeType?: string
  body?: { data?: string }
  parts?: GmailPart[]
}

interface GmailMessage {
  id: string
  threadId?: string
  labelIds?: string[]
  snippet?: string
  internalDate?: string
  payload?: {
    mimeType?: string
    headers?: Array<{ name?: string; value?: string }>
    body?: { data?: string }
    parts?: GmailPart[]
  }
}

const SKIP_SYSTEM_LABELS = new Set([
  'SPAM',
  'TRASH',
  'DRAFT',
  'CHAT',
  'UNREAD',
  'YELLOW_STAR',
  'CATEGORY_PROMOTIONS',
  'CATEGORY_SOCIAL',
])

function apiBaseOf(config: Record<string, unknown>): string {
  return (str(config.apiBase) || DEFAULT_GMAIL_API).replace(/\/+$/, '')
}

function decodeBase64Url(data: string | undefined): string {
  if (!data) return ''
  try {
    return Buffer.from(data.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')
  } catch {
    return ''
  }
}

function stripHtml(html: string): string {
  return html
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6])>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export function extractGmailBody(payload: GmailMessage['payload'], fallbackSnippet = ''): string {
  if (!payload) return fallbackSnippet.trim()
  let plain = ''
  let html = ''

  const walk = (part: GmailPart) => {
    const mime = (part.mimeType || '').toLowerCase()
    if (mime === 'text/plain' && part.body?.data && !plain) {
      plain = decodeBase64Url(part.body.data)
    } else if (mime === 'text/html' && part.body?.data && !html) {
      html = decodeBase64Url(part.body.data)
    }
    if (Array.isArray(part.parts)) {
      for (const child of part.parts) walk(child)
    }
  }
  walk(payload)

  const body = (plain || (html ? stripHtml(html) : '') || fallbackSnippet).trim()
  return clampText(body)
}

function headerOf(msg: GmailMessage, name: string): string {
  const lower = name.toLowerCase()
  const found = msg.payload?.headers?.find((h) => (h.name || '').toLowerCase() === lower)
  return found?.value?.trim() || ''
}

async function ensureFreshAccessToken(
  config: Record<string, unknown>,
  secret: Record<string, unknown>,
  fetchFn: typeof fetch,
  signal: AbortSignal | undefined,
  onRefresh?: (patch: Record<string, unknown>) => Promise<void>,
): Promise<string> {
  const accessToken = str(secret.accessToken)
  const refreshToken = str(secret.refreshToken)
  const expiresAt = typeof secret.expiresAt === 'number' ? secret.expiresAt : 0
  const clientId = str(secret.oauthClientId)
  const clientSecret = str(secret.oauthClientSecret)

  const refreshBufferMs = onRefresh ? 120_000 : 0
  const needsRefresh = !accessToken || (expiresAt > 0 && Date.now() >= expiresAt - refreshBufferMs)
  if (!needsRefresh && accessToken) return accessToken

  if (!refreshToken || !clientId || !clientSecret) {
    if (accessToken) return accessToken
    throw new ProtocolError('E_CONNECTOR_AUTH', 'Gmail OAuth access token expired and no refresh token is available')
  }

  const refreshed = await refreshOAuthToken({
    provider: 'google',
    refreshToken,
    clientId,
    clientSecret,
    tokenUrl: str(config.tokenUrl) || undefined,
    fetchFn,
    signal,
  })
  secret.accessToken = refreshed.accessToken
  if (refreshed.refreshToken) secret.refreshToken = refreshed.refreshToken
  if (refreshed.expiresAt) secret.expiresAt = refreshed.expiresAt
  if (onRefresh) {
    await onRefresh({
      accessToken: refreshed.accessToken,
      ...(refreshed.refreshToken ? { refreshToken: refreshed.refreshToken } : {}),
      ...(refreshed.expiresAt ? { expiresAt: refreshed.expiresAt } : {}),
    })
  }
  return refreshed.accessToken
}

const GMAIL_RATE_LIMIT_REASONS = new Set([
  'rateLimitExceeded',
  'userRateLimitExceeded',
  'dailyLimitExceeded',
  'quotaExceeded',
])

async function gmailApi<T>(
  apiBase: string,
  token: string,
  path: string,
  signal: AbortSignal | undefined,
  fetchFn: typeof fetch,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetchFn(`${apiBase}${path}`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
      signal: fetchSignal(signal, 20_000),
    })
    if (res.status === 401) {
      throw new ProtocolError('E_CONNECTOR_AUTH', `Gmail API rejected credentials (HTTP ${res.status})`, { status: 401 })
    }
    if (res.status === 403) {
      const errBody = (await res.json().catch(() => ({}))) as {
        error?: { message?: string; errors?: Array<{ reason?: string }> }
      }
      const reasons = (errBody.error?.errors ?? []).map((e) => e.reason || '')
      const isRateLimit = reasons.some((r) => GMAIL_RATE_LIMIT_REASONS.has(r))
      if (!isRateLimit) {
        throw new ProtocolError('E_CONNECTOR_AUTH', `Gmail API rejected credentials (HTTP 403)`, { status: 403 })
      }
      const retryAfterMs = parseRetryAfterMs(res.headers)
      if (attempt < 2 && (await waitTransientRetry(attempt, retryAfterMs, signal))) {
        continue
      }
      throw new ProtocolError(
        'E_CONNECTOR_UNAVAILABLE',
        `Gmail API rate limited (HTTP 403)`,
        { status: 403, ...(retryAfterMs !== null ? { retryAfterMs } : {}) },
      )
    }
    if (isRetryableHttpStatus(res.status)) {
      const retryAfterMs = parseRetryAfterMs(res.headers)
      if (attempt < 2 && (await waitTransientRetry(attempt, retryAfterMs, signal))) {
        continue
      }
      throw new ProtocolError(
        'E_CONNECTOR_UNAVAILABLE',
        `Gmail API ${path} HTTP ${res.status}`,
        { status: res.status, ...(retryAfterMs !== null ? { retryAfterMs } : {}) },
      )
    }
    if (!res.ok) {
      throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', `Gmail API ${path} HTTP ${res.status}`, { status: res.status })
    }
    return (await res.json()) as T
  }
}

async function gmailApiWithRefresh<T>(
  config: Record<string, unknown>,
  secret: Record<string, unknown>,
  path: string,
  signal: AbortSignal | undefined,
  fetchFn: typeof fetch,
  onRefresh?: (patch: Record<string, unknown>) => Promise<void>,
): Promise<T> {
  const apiBase = apiBaseOf(config)
  let token = await ensureFreshAccessToken(config, secret, fetchFn, signal, onRefresh)
  try {
    return await gmailApi<T>(apiBase, token, path, signal, fetchFn)
  } catch (err) {
    if (err instanceof ProtocolError && err.code === 'E_CONNECTOR_AUTH' && str(secret.refreshToken)) {
      // Force one refresh attempt on 401 before giving up.
      secret.expiresAt = 1
      token = await ensureFreshAccessToken(config, secret, fetchFn, signal, onRefresh)
      return gmailApi<T>(apiBase, token, path, signal, fetchFn)
    }
    throw err
  }
}

async function listGmailSubjects(
  config: Record<string, unknown>,
  secret: Record<string, unknown>,
  signal: AbortSignal | undefined,
  fetchFn: typeof fetch,
  onRefresh?: (patch: Record<string, unknown>) => Promise<void>,
): Promise<{ email: string; subjects: SourceSubject[]; historyId?: string }> {
  const profile = await gmailApiWithRefresh<{ emailAddress?: string; historyId?: string }>(
    config,
    secret,
    '/profile',
    signal,
    fetchFn,
    onRefresh,
  )
  const labelsRes = await gmailApiWithRefresh<{ labels?: GmailLabel[] }>(
    config,
    secret,
    '/labels',
    signal,
    fetchFn,
    onRefresh,
  )
  const labels = (labelsRes.labels ?? []).filter((l) => !SKIP_SYSTEM_LABELS.has(l.id))
  const subjects: SourceSubject[] = labels.map((l) => ({
    id: `gmail:label:${l.id}`,
    kind: 'mailbox',
    label: l.id === 'INBOX' ? 'INBOX' : l.name || l.id,
  }))
  if (!subjects.some((s) => s.id === 'gmail:label:INBOX')) {
    subjects.unshift({ id: 'gmail:label:INBOX', kind: 'mailbox', label: 'INBOX' })
  }
  return {
    email: profile.emailAddress || str(config.email) || 'Gmail',
    subjects,
    ...(profile.historyId ? { historyId: String(profile.historyId) } : {}),
  }
}

function labelIdFromSubjectId(subjectId: string): string {
  return subjectId.startsWith('gmail:label:') ? subjectId.slice('gmail:label:'.length) : subjectId
}

export const gmailOAuthConnector: CloudConnector = {
  provider: 'gmail_oauth',

  async test(config, secret, fetchFn = fetch, onRefresh): Promise<ConnectorTestResult> {
    try {
      const { email, subjects } = await listGmailSubjects(config, { ...secret }, undefined, fetchFn, onRefresh)
      return { ok: true, accountLabel: email, subjects }
    } catch (err) {
      const code = err instanceof ProtocolError ? err.code : 'E_CONNECTOR_UNAVAILABLE'
      return { ok: false, subjects: [], errorCode: code, detail: safeErrMsg(err) }
    }
  },

  async syncOnce(ctx: ConnectorRuntimeCtx): Promise<ConnectorSyncResult> {
    const onRefresh = (patch: Record<string, unknown>) => ctx.updateSecret(patch)
    const { email, subjects, historyId: profileHistoryId } = await listGmailSubjects(
      ctx.config,
      ctx.secret,
      ctx.signal,
      ctx.fetchFn,
      onRefresh,
    )
    const inbox = subjects.filter((s) => s.id === 'gmail:label:INBOX')
    const enabled =
      ctx.monitoring.mode === 'all'
        ? (inbox.length > 0 ? inbox : [{ id: 'gmail:label:INBOX', kind: 'mailbox' as const, label: 'INBOX' }])
        : ctx.monitoring.targets.filter((t) => t.enabled && (t.id.startsWith('gmail:label:') || !t.id.includes(':')))

    const cursors: Record<string, string> = { ...(ctx.state.cursors ?? {}) }
    const events: NormalizedEvent[] = []
    const maxPerLabel = Math.min(50, Math.max(5, num(ctx.config.maxMessagesPerSync, 25)))
    const maxPages = Math.min(20, Math.max(1, num(ctx.config.maxPagesPerSync, 10)))

    for (const target of enabled) {
      if (ctx.signal.aborted) break
      const labelId = labelIdFromSubjectId(target.id)
      const prevMs = Number(cursors[labelId] || '0')
      const prevLastIds = new Set((cursors[`lastIds:${labelId}`] || '').split(',').filter(Boolean))
      const histCursorKey = `history:${labelId}`
      const prevHistId = cursors[histCursorKey] || ''

      let ids: string[] = []
      let usedHistory = false
      let nextHistoryId = profileHistoryId || ''

      // 1) Incremental sync via Gmail historyId when available (with clean 404 fallback to /messages)
      if (prevHistId) {
        try {
          const addedIds: string[] = []
          const seenAdded = new Set<string>()
          let pageToken = ''
          for (let page = 0; page < maxPages; page++) {
            const hqs = new URLSearchParams({
              startHistoryId: prevHistId,
              labelId,
              historyTypes: 'messageAdded',
              maxResults: String(maxPerLabel),
            })
            if (pageToken) hqs.set('pageToken', pageToken)
            const hRes = await gmailApiWithRefresh<{
              historyId?: string
              nextPageToken?: string
              history?: Array<{
                messagesAdded?: Array<{ message?: { id?: string; labelIds?: string[] } }>
              }>
            }>(ctx.config, ctx.secret, `/history?${hqs.toString()}`, ctx.signal, ctx.fetchFn, onRefresh)
            if (hRes.historyId) nextHistoryId = String(hRes.historyId)
            for (const rec of hRes.history ?? []) {
              for (const added of rec.messagesAdded ?? []) {
                const mid = added.message?.id
                if (mid && !seenAdded.has(mid)) {
                  seenAdded.add(mid)
                  addedIds.push(mid)
                }
              }
            }
            if (!hRes.nextPageToken) break
            pageToken = hRes.nextPageToken
          }
          ids = addedIds
          usedHistory = true
        } catch (err) {
          const status = (err instanceof ProtocolError ? (err.details as { status?: number } | undefined)?.status : undefined)
          if (status === 404) {
            // Gmail returns 404 when startHistoryId has expired; clear and fall back to /messages.
            delete cursors[histCursorKey]
          } else {
            throw err
          }
        }
      }

      // 2) Full/time-bounded /messages sync following nextPageToken across pages
      if (!usedHistory) {
        const rawIds: string[] = []
        const seenRaw = new Set<string>()
        let pageToken = ''
        for (let page = 0; page < maxPages; page++) {
          const qs = new URLSearchParams({
            labelIds: labelId,
            maxResults: String(maxPerLabel),
          })
          if (prevMs > 0) {
            qs.set('q', `after:${Math.floor(prevMs / 1000) - 60}`)
          }
          if (pageToken) qs.set('pageToken', pageToken)
          const listRes = await gmailApiWithRefresh<{
            messages?: Array<{ id: string }>
            nextPageToken?: string
          }>(
            ctx.config,
            ctx.secret,
            `/messages?${qs.toString()}`,
            ctx.signal,
            ctx.fetchFn,
            onRefresh,
          )
          for (const m of listRes.messages ?? []) {
            if (m.id && !seenRaw.has(m.id)) {
              seenRaw.add(m.id)
              rawIds.push(m.id)
            }
          }
          if (!listRes.nextPageToken) break
          pageToken = listRes.nextPageToken
        }
        // Gmail returns newest-first across pages; reverse so we emit oldest-to-newest.
        ids = rawIds.reverse()
      }

      let maxSeenMs = prevMs
      let maxSeenIds = new Set<string>(prevLastIds)

      for (const id of ids) {
        if (ctx.signal.aborted) break
        const msg = await gmailApiWithRefresh<GmailMessage>(
          ctx.config,
          ctx.secret,
          `/messages/${encodeURIComponent(id)}?format=full`,
          ctx.signal,
          ctx.fetchFn,
          onRefresh,
        )
        const internalMs = Number(msg.internalDate || '0') || Date.now()
        if (!usedHistory && prevMs > 0) {
          if (internalMs < prevMs) continue
          if (internalMs === prevMs && prevLastIds.has(msg.id)) continue
        }
        const subjectLine = headerOf(msg, 'Subject') || '(No Subject)'
        const from = headerOf(msg, 'From')
        const body = extractGmailBody(msg.payload, msg.snippet || '')
        const text = clampText(body ? `${subjectLine}\n\n${body}` : subjectLine)
        events.push({
          externalId: `gmail:${msg.id}`,
          occurredAt: toIsoMs(internalMs),
          kind: 'email',
          subject: { id: target.id, kind: 'mailbox', label: target.label },
          actor: (from || '').slice(0, 300),
          conversation: target.label.slice(0, 300),
          title: subjectLine.slice(0, 500),
          text,
        })
        if (internalMs > maxSeenMs) {
          maxSeenMs = internalMs
          maxSeenIds = new Set([msg.id])
        } else if (internalMs === maxSeenMs) {
          maxSeenIds.add(msg.id)
        }
      }

      if (maxSeenMs > 0) {
        cursors[labelId] = String(maxSeenMs)
        if (maxSeenIds.size > 0) {
          cursors[`lastIds:${labelId}`] = [...maxSeenIds].slice(-20).join(',')
        }
      }
      if (nextHistoryId) {
        cursors[histCursorKey] = nextHistoryId
      }
    }

    return {
      subjects,
      events,
      statePatch: {
        accountLabel: email,
        cursors,
        lastSyncAt: Date.now(),
      },
    }
  },

  async run(ctx: ConnectorRuntimeCtx): Promise<void> {
    const pollMs = Math.max(30_000, num(ctx.config.pollIntervalMs, 90_000))
    let backoffMs = 5_000
    while (!ctx.signal.aborted) {
      let sleepMs = pollMs
      try {
        const latest = await ctx.reload()
        if (latest.paused) {
          await ctx.setStatus('paused', null)
          return
        }
        await ctx.setStatus('connecting', null)
        const res = await this.syncOnce({
          ...ctx,
          monitoring: latest.monitoring,
          config: latest.config,
          state: latest.state,
        })
        backoffMs = 5_000
        if (res.subjects.length) await ctx.publishCatalog(res.subjects)
        if (res.events.length) await ctx.ingest(res.events)
        if (res.statePatch) await ctx.saveState(res.statePatch)
        await ctx.setStatus('connected', null)
        await ctx.heartbeat('ok')
      } catch (err) {
        if (ctx.signal.aborted) return
        const msg = safeErrMsg(err)
        if (err instanceof ProtocolError && err.code === 'E_CONNECTOR_AUTH') {
          await ctx.setStatus('auth_required', msg)
          await ctx.heartbeat('error', 'E_CONNECTOR_AUTH', msg)
          return
        }
        await ctx.setStatus('error', msg)
        await ctx.heartbeat('error', 'E_CONNECTOR_UNAVAILABLE', msg)
        sleepMs = Math.max(backoffMs, retryAfterOf(err) ?? 0)
        backoffMs = Math.min(backoffMs * 2, pollMs)
      }
      await sleepAbortable(sleepMs, ctx.signal)
    }
  },
}
