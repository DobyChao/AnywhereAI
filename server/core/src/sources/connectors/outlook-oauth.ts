/**
 * Outlook / Microsoft 365 official Graph API OAuth2 connector (zero external dependencies, strictly read-only).
 * Uses `Mail.Read offline_access` with `Prefer: outlook.body-content-type="text"` and never toggles `isRead`.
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
  waitTransientRetry,
} from './types.ts'

const DEFAULT_GRAPH_API = 'https://graph.microsoft.com/v1.0/me'

interface GraphFolder {
  id: string
  displayName: string
  wellKnownName?: string
}

interface GraphMessage {
  id: string
  subject?: string
  receivedDateTime?: string
  bodyPreview?: string
  body?: { content?: string; contentType?: string }
  from?: { emailAddress?: { name?: string; address?: string } }
  conversationId?: string
}

function apiBaseOf(config: Record<string, unknown>): string {
  return (str(config.apiBase) || DEFAULT_GRAPH_API).replace(/\/+$/, '')
}

async function ensureFreshToken(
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
    throw new ProtocolError('E_CONNECTOR_AUTH', 'Outlook OAuth token expired and no refresh token is available')
  }
  const refreshed = await refreshOAuthToken({
    provider: 'microsoft',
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
    .replace(/&quot;/gi, '"')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** Validate full OData pagination links match apiBase origin so Bearer tokens can never leak cross-origin. */
function sameOriginGraphLink(apiBase: string, link: string | undefined): string | null {
  if (!link) return null
  try {
    const base = new URL(apiBase)
    const target = new URL(link)
    if ((target.protocol !== 'http:' && target.protocol !== 'https:') || target.origin !== base.origin) {
      return null
    }
    return target.toString()
  } catch {
    return null
  }
}

async function graphApi<T>(
  apiBase: string,
  token: string,
  pathOrUrl: string,
  signal: AbortSignal | undefined,
  fetchFn: typeof fetch,
): Promise<T> {
  const url = /^https?:\/\//i.test(pathOrUrl) ? pathOrUrl : `${apiBase}${pathOrUrl}`
  for (let attempt = 0; ; attempt++) {
    const res = await fetchFn(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Prefer: 'outlook.body-content-type="text"',
      },
      signal: fetchSignal(signal, 20_000),
    })
    if (res.status === 401 || res.status === 403) {
      throw new ProtocolError('E_CONNECTOR_AUTH', `Microsoft Graph rejected credentials (HTTP ${res.status})`, { status: res.status })
    }
    if (isRetryableHttpStatus(res.status)) {
      const retryAfterMs = parseRetryAfterMs(res.headers)
      if (attempt < 2 && (await waitTransientRetry(attempt, retryAfterMs, signal))) {
        continue
      }
      throw new ProtocolError(
        'E_CONNECTOR_UNAVAILABLE',
        `Microsoft Graph ${pathOrUrl} HTTP ${res.status}`,
        { status: res.status, ...(retryAfterMs !== null ? { retryAfterMs } : {}) },
      )
    }
    if (!res.ok) {
      throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', `Microsoft Graph ${pathOrUrl} HTTP ${res.status}`, { status: res.status })
    }
    return (await res.json()) as T
  }
}

async function graphWithRefresh<T>(
  config: Record<string, unknown>,
  secret: Record<string, unknown>,
  path: string,
  signal: AbortSignal | undefined,
  fetchFn: typeof fetch,
  onRefresh?: (patch: Record<string, unknown>) => Promise<void>,
): Promise<T> {
  const apiBase = apiBaseOf(config)
  let token = await ensureFreshToken(config, secret, fetchFn, signal, onRefresh)
  try {
    return await graphApi<T>(apiBase, token, path, signal, fetchFn)
  } catch (err) {
    if (err instanceof ProtocolError && err.code === 'E_CONNECTOR_AUTH' && str(secret.refreshToken)) {
      secret.expiresAt = 1
      token = await ensureFreshToken(config, secret, fetchFn, signal, onRefresh)
      return graphApi<T>(apiBase, token, path, signal, fetchFn)
    }
    throw err
  }
}

async function discoverOutlookFolders(
  config: Record<string, unknown>,
  secret: Record<string, unknown>,
  signal: AbortSignal | undefined,
  fetchFn: typeof fetch,
  onRefresh?: (patch: Record<string, unknown>) => Promise<void>,
): Promise<{ email: string; subjects: SourceSubject[] }> {
  const me = await graphWithRefresh<{ mail?: string; userPrincipalName?: string; displayName?: string }>(
    config,
    secret,
    '?$select=mail,userPrincipalName,displayName',
    signal,
    fetchFn,
    onRefresh,
  )
  const apiBase = apiBaseOf(config)
  const allFolders: GraphFolder[] = []
  let nextPath: string | null = '/mailFolders?$top=50'
  for (let page = 0; page < 5 && nextPath; page++) {
    const foldersRes: { value?: GraphFolder[]; '@odata.nextLink'?: string } = await graphWithRefresh(
      config,
      secret,
      nextPath,
      signal,
      fetchFn,
      onRefresh,
    )
    allFolders.push(...(foldersRes.value ?? []))
    nextPath = sameOriginGraphLink(apiBase, foldersRes['@odata.nextLink'])
  }
  const skip = new Set(['deleteditems', 'junkemail', 'drafts', 'outbox'])
  const valid = allFolders.filter(
    (f) => !skip.has((f.wellKnownName || f.displayName || '').toLowerCase()),
  )
  // Keep Inbox first so default mode:'all' always picks Inbox reliably.
  valid.sort((a, b) => {
    const aInbox = (a.wellKnownName || a.displayName || '').toLowerCase() === 'inbox' ? 0 : 1
    const bInbox = (b.wellKnownName || b.displayName || '').toLowerCase() === 'inbox' ? 0 : 1
    return aInbox - bInbox
  })
  const subjects: SourceSubject[] = valid.map((f) => ({
    id: `outlook:folder:${f.id}`,
    kind: 'mailbox',
    label: f.displayName || f.wellKnownName || f.id,
  }))
  return {
    email: me.mail || me.userPrincipalName || me.displayName || str(config.email) || 'Outlook',
    subjects,
  }
}

function folderIdFromSubjectId(subjectId: string): string {
  return subjectId.startsWith('outlook:folder:') ? subjectId.slice('outlook:folder:'.length) : subjectId
}

export const outlookOAuthConnector: CloudConnector = {
  provider: 'outlook_oauth',

  async test(config, secret, fetchFn = fetch, onRefresh): Promise<ConnectorTestResult> {
    try {
      const { email, subjects } = await discoverOutlookFolders(config, { ...secret }, undefined, fetchFn, onRefresh)
      return { ok: true, accountLabel: email, subjects }
    } catch (err) {
      const code = err instanceof ProtocolError ? err.code : 'E_CONNECTOR_UNAVAILABLE'
      return { ok: false, subjects: [], errorCode: code, detail: safeErrMsg(err) }
    }
  },

  async syncOnce(ctx: ConnectorRuntimeCtx): Promise<ConnectorSyncResult> {
    const onRefresh = (patch: Record<string, unknown>) => ctx.updateSecret(patch)
    const { email, subjects } = await discoverOutlookFolders(
      ctx.config,
      ctx.secret,
      ctx.signal,
      ctx.fetchFn,
      onRefresh,
    )
    const inbox = subjects.find((s) => s.label.toLowerCase() === 'inbox') ?? subjects[0]
    const enabled =
      ctx.monitoring.mode === 'all'
        ? (inbox ? [inbox] : [])
        : ctx.monitoring.targets.filter((t) => t.enabled && (t.id.startsWith('outlook:folder:') || !t.id.includes(':')))

    const cursors: Record<string, string> = { ...(ctx.state.cursors ?? {}) }
    const events: NormalizedEvent[] = []
    const apiBase = apiBaseOf(ctx.config)
    const top = Math.min(50, Math.max(5, num(ctx.config.maxMessagesPerSync, 25)))
    const maxPages = Math.min(20, Math.max(1, num(ctx.config.maxPagesPerSync, 10)))

    for (const target of enabled) {
      if (ctx.signal.aborted) break
      const folderId = folderIdFromSubjectId(target.id)
      const prevIso = cursors[folderId] || ''
      const prevMs = prevIso ? Date.parse(prevIso) : 0
      const prevLastIds = new Set((cursors[`lastIds:${folderId}`] || '').split(',').filter(Boolean))
      const deltaKey = `delta:${folderId}`
      const savedDelta = sameOriginGraphLink(apiBase, cursors[deltaKey])

      const collected: GraphMessage[] = []
      let newDeltaLink: string | null = null
      let usedDelta = false

      const fetchPaginated = async (initialPathOrUrl: string): Promise<void> => {
        let nextUrl: string | null = initialPathOrUrl
        for (let page = 0; page < maxPages && nextUrl; page++) {
          if (ctx.signal.aborted) break
          const pageRes: {
            value?: GraphMessage[]
            '@odata.nextLink'?: string
            '@odata.deltaLink'?: string
          } = await graphWithRefresh(
            ctx.config,
            ctx.secret,
            nextUrl,
            ctx.signal,
            ctx.fetchFn,
            onRefresh,
          )
          collected.push(...(pageRes.value ?? []))
          const safeDelta = sameOriginGraphLink(apiBase, pageRes['@odata.deltaLink'])
          if (safeDelta) newDeltaLink = safeDelta
          nextUrl = sameOriginGraphLink(apiBase, pageRes['@odata.nextLink'])
        }
      }

      if (savedDelta) {
        try {
          await fetchPaginated(savedDelta)
          usedDelta = true
        } catch (err) {
          const status = err instanceof ProtocolError ? (err.details as { status?: number } | undefined)?.status : undefined
          if (status === 410 || status === 404) {
            delete cursors[deltaKey]
            collected.length = 0
          } else {
            throw err
          }
        }
      }

      if (!usedDelta) {
        const params = new URLSearchParams({
          $top: String(top),
          $orderby: 'receivedDateTime desc',
          $select: 'id,subject,receivedDateTime,bodyPreview,body,from,conversationId',
        })
        if (prevIso) {
          params.set('$filter', `receivedDateTime ge ${prevIso}`)
        }
        await fetchPaginated(`/mailFolders/${encodeURIComponent(folderId)}/messages?${params.toString()}`)
      }

      // Deduplicate and order chronologically by parsed numeric timestamp (never lexicographical string compare!)
      const byId = new Map<string, GraphMessage>()
      for (const m of collected) {
        if (m && m.id) byId.set(m.id, m)
      }
      const msgs = [...byId.values()].sort((a, b) => {
        const ta = Date.parse(a.receivedDateTime || '') || 0
        const tb = Date.parse(b.receivedDateTime || '') || 0
        return ta - tb
      })

      let maxMs = Number.isFinite(prevMs) ? prevMs : 0
      let maxIds = new Set<string>(prevLastIds)

      for (const m of msgs) {
        const parsedMs = m.receivedDateTime ? Date.parse(m.receivedDateTime) : NaN
        const ms = Number.isFinite(parsedMs) ? parsedMs : Date.now()
        const occurredAt = new Date(ms).toISOString()
        if (!usedDelta && Number.isFinite(prevMs) && prevMs > 0) {
          if (ms < prevMs) continue
          if (ms === prevMs && prevLastIds.has(m.id)) continue
        }
        const subjectLine = m.subject?.trim() || '(No Subject)'
        const rawContent = m.body?.content || ''
        const isHtml = (m.body?.contentType || '').toLowerCase() === 'html'
        const rawBody = (rawContent ? (isHtml ? stripHtml(rawContent) : rawContent) : m.bodyPreview || '').trim()
        const actor = m.from?.emailAddress?.name
          ? `${m.from.emailAddress.name} <${m.from.emailAddress.address || ''}>`
          : m.from?.emailAddress?.address
        events.push({
          externalId: `outlook:${m.id}`,
          occurredAt,
          kind: 'email',
          subject: { id: target.id, kind: 'mailbox', label: target.label },
          actor: (actor || '').slice(0, 300),
          conversation: target.label.slice(0, 300),
          title: subjectLine.slice(0, 500),
          text: clampText(rawBody ? `${subjectLine}\n\n${rawBody}` : subjectLine),
        })
        if (ms > maxMs) {
          maxMs = ms
          maxIds = new Set([m.id])
        } else if (ms === maxMs) {
          maxIds.add(m.id)
        }
      }
      if (maxMs > 0) {
        cursors[folderId] = new Date(maxMs).toISOString()
        if (maxIds.size > 0) {
          cursors[`lastIds:${folderId}`] = [...maxIds].slice(-20).join(',')
        }
      }
      if (newDeltaLink) {
        cursors[deltaKey] = newDeltaLink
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
