/**
 * Slack official cloud connector (zero external dependencies).
 * Supports both Bot Token (`xoxb-`) and User Token (`xoxp-`) for channel/DM discovery and
 * `conversations.history` incremental catch-up, plus optional Socket Mode (`xapp-`) WebSocket
 * for real-time event delivery with immediate `envelope_id` acknowledgment.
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

const DEFAULT_SLACK_API = 'https://slack.com/api'

function apiBaseOf(config: Record<string, unknown>): string {
  return (str(config.apiBase) || DEFAULT_SLACK_API).replace(/\/+$/, '')
}

async function slackApi<T extends { ok?: boolean; error?: string }>(
  apiBase: string,
  token: string,
  method: string,
  params: Record<string, string> | undefined,
  httpMethod: 'GET' | 'POST',
  signal: AbortSignal | undefined,
  fetchFn: typeof fetch,
): Promise<T> {
  const url =
    httpMethod === 'GET' && params
      ? `${apiBase}/${method}?${new URLSearchParams(params)}`
      : `${apiBase}/${method}`
  for (let attempt = 0; ; attempt++) {
    const res = await fetchFn(url, {
      method: httpMethod,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(httpMethod === 'POST' ? { 'Content-Type': 'application/json; charset=utf-8' } : {}),
      },
      ...(httpMethod === 'POST' && params ? { body: JSON.stringify(params) } : {}),
      signal: fetchSignal(signal, 15_000),
    })
    if (res.status === 401) {
      throw new ProtocolError('E_CONNECTOR_AUTH', 'Slack token rejected (HTTP 401)')
    }
    if (isRetryableHttpStatus(res.status)) {
      const retryAfterMs = parseRetryAfterMs(res.headers)
      if (attempt < 2 && (await waitTransientRetry(attempt, retryAfterMs, signal))) continue
      throw new ProtocolError(
        'E_CONNECTOR_UNAVAILABLE',
        `Slack ${method} HTTP ${res.status}`,
        retryAfterMs !== null ? { retryAfterMs } : undefined,
      )
    }
    if (!res.ok) {
      throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', `Slack ${method} HTTP ${res.status}`)
    }
    const data = (await res.json()) as T
    if (!data.ok) {
      const code = data.error || 'slack_error'
      if (code === 'ratelimited') {
        const retryAfterMs = parseRetryAfterMs(res.headers)
        if (attempt < 2 && (await waitTransientRetry(attempt, retryAfterMs, signal))) continue
        throw new ProtocolError(
          'E_CONNECTOR_UNAVAILABLE',
          `Slack ${method} failed: ratelimited`,
          retryAfterMs !== null ? { retryAfterMs } : undefined,
        )
      }
      if (['invalid_auth', 'not_authed', 'token_revoked', 'token_expired', 'account_inactive'].includes(code)) {
        throw new ProtocolError('E_CONNECTOR_AUTH', `Slack auth error: ${code}`)
      }
      throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', `Slack ${method} failed: ${code}`)
    }
    return data
  }
}

interface SlackChannel {
  id: string
  name?: string
  is_channel?: boolean
  is_group?: boolean
  is_im?: boolean
  is_mpim?: boolean
  user?: string
}

interface SlackUser {
  id: string
  name?: string
  real_name?: string
  profile?: { display_name?: string; real_name?: string }
}

async function fetchUserMap(
  apiBase: string,
  token: string,
  signal: AbortSignal | undefined,
  fetchFn: typeof fetch,
): Promise<Map<string, string>> {
  const map = new Map<string, string>()
  try {
    const data = await slackApi<{ ok?: boolean; error?: string; members?: SlackUser[] }>(
      apiBase,
      token,
      'users.list',
      { limit: '500' },
      'GET',
      signal,
      fetchFn,
    )
    for (const u of data.members ?? []) {
      const label = str(u.profile?.display_name) || str(u.profile?.real_name) || str(u.real_name) || str(u.name) || u.id
      map.set(u.id, label)
    }
  } catch {
    // Missing users:read scope is non-fatal; fall back to user IDs.
  }
  return map
}

async function listSlackSubjects(
  apiBase: string,
  token: string,
  users: Map<string, string>,
  signal: AbortSignal | undefined,
  fetchFn: typeof fetch,
): Promise<SourceSubject[]> {
  const subjects: SourceSubject[] = []
  let cursor = ''
  for (let page = 0; page < 5; page++) {
    const params: Record<string, string> = {
      types: 'public_channel,private_channel,im,mpim',
      exclude_archived: 'true',
      limit: '200',
    }
    if (cursor) params.cursor = cursor
    const data = await slackApi<{
      ok?: boolean
      error?: string
      channels?: SlackChannel[]
      response_metadata?: { next_cursor?: string }
    }>(apiBase, token, 'conversations.list', params, 'GET', signal, fetchFn)

    for (const c of data.channels ?? []) {
      if (!c.id) continue
      const kind: SourceSubject['kind'] = c.is_im ? 'person' : c.is_mpim ? 'group' : 'channel'
      const label = c.is_im
        ? (c.user ? (users.get(c.user) || `DM ${c.user}`) : c.id)
        : (c.name ? `#${c.name}` : c.id)
      subjects.push({
        id: `slack:${kind}:${c.id}`,
        kind,
        label: label.slice(0, 200),
      })
    }
    cursor = str(data.response_metadata?.next_cursor)
    if (!cursor) break
  }
  return subjects
}

function channelIdOf(subjectId: string): string {
  const parts = subjectId.split(':')
  return parts.length >= 3 ? parts.slice(2).join(':') : subjectId
}

interface SlackAttachment {
  author_name?: string
  pretext?: string
  title?: string
  text?: string
  fallback?: string
}

interface SlackMessage {
  ts?: string
  thread_ts?: string
  user?: string
  bot_id?: string
  username?: string
  subtype?: string
  text?: string
  files?: Array<{ name?: string; title?: string }>
  attachments?: SlackAttachment[]
}

/** Exact microsecond comparison of Slack ts strings (e.g. "1764151300.123456") with zero float precision loss. */
function parseSlackTsMicros(ts: string | undefined): bigint | null {
  if (!ts) return null
  const m = ts.trim().match(/^(\d+)(?:\.(\d+))?$/)
  if (!m) return null
  const sec = BigInt(m[1]!)
  const frac = (m[2] || '').slice(0, 6).padEnd(6, '0')
  return sec * 1_000_000n + BigInt(frac)
}

function compareSlackTs(a: string | undefined, b: string | undefined): number {
  const pa = parseSlackTsMicros(a)
  const pb = parseSlackTsMicros(b)
  if (pa !== null && pb !== null) return pa < pb ? -1 : pa > pb ? 1 : 0
  return (a || '').localeCompare(b || '')
}

function slackTsToIso(ts: string | undefined): string {
  if (!ts) return new Date().toISOString()
  const sec = Number(ts)
  return toIsoMs(Number.isFinite(sec) ? Math.floor(sec * 1000) : Date.now())
}

function formatSlackEvent(
  channelId: string,
  msg: SlackMessage,
  subject: SourceSubject,
  users: Map<string, string>,
): NormalizedEvent | null {
  if (!msg.ts) return null
  if (msg.subtype && ['channel_join', 'channel_leave', 'message_deleted'].includes(msg.subtype)) {
    return null
  }
  const bits: string[] = []
  if (msg.text && msg.text.trim()) bits.push(msg.text.trim())
  if (Array.isArray(msg.attachments)) {
    for (const att of msg.attachments) {
      if (!att || typeof att !== 'object') continue
      const content = str(att.text) || str(att.fallback) || str(att.title)
      const pretext = str(att.pretext)
      const author = str(att.author_name)
      const line = [pretext, author ? `${author}: ${content}` : content].filter(Boolean).join('\n').trim()
      if (line) bits.push(`> ${line}`)
    }
  }
  if (Array.isArray(msg.files)) {
    for (const f of msg.files) {
      const name = str(f.title) || str(f.name)
      if (name) bits.push(`[文件] ${name}`)
    }
  }
  const text = clampText(bits.join('\n'))
  if (!text) return null
  const actor = (msg.user ? users.get(msg.user) || msg.user : str(msg.username) || str(msg.bot_id) || 'slack').slice(0, 300)
  return {
    externalId: `slack:${channelId}:${msg.ts}`,
    occurredAt: slackTsToIso(msg.ts),
    kind: 'message',
    actor,
    conversation: subject.label,
    title: '',
    text,
    subject,
  }
}

async function resolveSlackToken(
  config: Record<string, unknown>,
  secret: Record<string, unknown>,
  signal: AbortSignal | undefined,
  fetchFn: typeof fetch,
  onRefresh?: (patch: Record<string, unknown>) => Promise<void>,
): Promise<string> {
  const token = str(secret.botToken) || str(secret.userToken)
  const refreshToken = str(secret.refreshToken)
  const expiresAt = typeof secret.expiresAt === 'number' ? secret.expiresAt : 0
  const clientId = str(secret.oauthClientId)
  const clientSecret = str(secret.oauthClientSecret)

  const refreshBufferMs = onRefresh ? 120_000 : 0
  const needsRefresh = !token || (expiresAt > 0 && Date.now() >= expiresAt - refreshBufferMs)
  if (!needsRefresh && token) return token
  if (refreshToken && clientId && clientSecret) {
    const refreshed = await refreshOAuthToken({
      provider: 'slack',
      refreshToken,
      clientId,
      clientSecret,
      tokenUrl: str(config.tokenUrl) || undefined,
      fetchFn,
      signal,
    })
    secret.botToken = refreshed.accessToken
    if (refreshed.refreshToken) secret.refreshToken = refreshed.refreshToken
    if (refreshed.expiresAt) secret.expiresAt = refreshed.expiresAt
    if (onRefresh) {
      await onRefresh({
        botToken: refreshed.accessToken,
        ...(refreshed.refreshToken ? { refreshToken: refreshed.refreshToken } : {}),
        ...(refreshed.expiresAt ? { expiresAt: refreshed.expiresAt } : {}),
      })
    }
    return refreshed.accessToken
  }
  if (token) return token
  throw new ProtocolError('E_CONNECTOR_AUTH', 'Slack token is required')
}

async function syncSlackRest(
  ctx: ConnectorRuntimeCtx,
  users: Map<string, string>,
): Promise<ConnectorSyncResult> {
  const apiBase = apiBaseOf(ctx.config)
  const onRefresh = (patch: Record<string, unknown>) => ctx.updateSecret(patch)
  let token = await resolveSlackToken(ctx.config, ctx.secret, ctx.signal, ctx.fetchFn, onRefresh)

  if (users.size === 0) {
    const freshUsers = await fetchUserMap(apiBase, token, ctx.signal, ctx.fetchFn)
    for (const [k, v] of freshUsers) users.set(k, v)
  }

  let subjects: SourceSubject[]
  try {
    subjects = await listSlackSubjects(apiBase, token, users, ctx.signal, ctx.fetchFn)
  } catch (err) {
    if (err instanceof ProtocolError && err.code === 'E_CONNECTOR_AUTH' && str(ctx.secret.refreshToken)) {
      ctx.secret.expiresAt = 1
      token = await resolveSlackToken(ctx.config, ctx.secret, ctx.signal, ctx.fetchFn, onRefresh)
      subjects = await listSlackSubjects(apiBase, token, users, ctx.signal, ctx.fetchFn)
    } else {
      throw err
    }
  }
  const fresh = await ctx.reload()
  const enabled: SourceSubject[] =
    fresh.monitoring.mode === 'all'
      ? subjects
      : fresh.monitoring.targets.filter((t) => t.enabled).map(({ id, kind, label }) => ({ id, kind, label }))

  const cursors: Record<string, string> = { ...(fresh.state.cursors ?? {}) }
  const defaultOldest = String(Math.floor((Date.now() - 24 * 3600_000) / 1000))
  const events: NormalizedEvent[] = []
  const failures: unknown[] = []

  const fetchHistoryPage = async (params: Record<string, string>) => {
    try {
      return await slackApi<{
        ok?: boolean
        error?: string
        messages?: SlackMessage[]
        has_more?: boolean
        response_metadata?: { next_cursor?: string }
      }>(apiBase, token, 'conversations.history', params, 'GET', ctx.signal, ctx.fetchFn)
    } catch (err) {
      if (err instanceof ProtocolError && err.code === 'E_CONNECTOR_AUTH' && str(ctx.secret.refreshToken)) {
        ctx.secret.expiresAt = 1
        token = await resolveSlackToken(ctx.config, ctx.secret, ctx.signal, ctx.fetchFn, onRefresh)
        return slackApi<{
          ok?: boolean
          error?: string
          messages?: SlackMessage[]
          has_more?: boolean
          response_metadata?: { next_cursor?: string }
        }>(apiBase, token, 'conversations.history', params, 'GET', ctx.signal, ctx.fetchFn)
      }
      throw err
    }
  }

  for (const target of enabled) {
    if (ctx.signal.aborted) break
    const chId = channelIdOf(target.id)
    const oldest = cursors[target.id] || defaultOldest
    try {
      // conversations.history returns newest-first and caps one page at 50 messages, so page backwards
      // via response_metadata.next_cursor (or `latest`) until has_more is false, then emit chronologically.
      const collected: SlackMessage[] = []
      let latest: string | undefined
      let nextCursor: string | undefined
      let truncated = false
      for (let page = 0; page < 10; page++) {
        const params: Record<string, string> = { channel: chId, oldest, limit: '50', inclusive: 'false' }
        if (nextCursor) params.cursor = nextCursor
        else if (latest) params.latest = latest
        const data = await fetchHistoryPage(params)
        const batch = data.messages ?? []
        collected.push(...batch)
        if (!data.has_more || batch.length === 0) break
        const metaCursor = str(data.response_metadata?.next_cursor)
        if (metaCursor) {
          nextCursor = metaCursor
        } else {
          let batchMinStr: string | undefined
          for (const m of batch) {
            if (!m.ts) continue
            if (!batchMinStr || compareSlackTs(m.ts, batchMinStr) < 0) batchMinStr = m.ts
          }
          if (!batchMinStr) break
          latest = batchMinStr
        }
        if (page === 9) truncated = true
      }
      const seen = new Set<string>()
      const msgs = collected
        .filter((m) => {
          if (!m?.ts) return false
          if (seen.has(m.ts)) return false
          seen.add(m.ts)
          return true
        })
        .sort((a, b) => compareSlackTs(a.ts, b.ts))
      let maxTsStr = cursors[target.id] || ''
      for (const m of msgs) {
        const ev = formatSlackEvent(chId, m, target, users)
        if (ev) events.push(ev)
        if (m.ts && (!maxTsStr || compareSlackTs(m.ts, maxTsStr) > 0)) {
          maxTsStr = m.ts
        }
      }
      if (truncated) {
        // Extremely busy channel: stop at the page cap and do NOT advance past the unread tail.
        ctx.log.warn({ sourceId: ctx.sourceId, subjectId: target.id, pages: 10, fetched: msgs.length }, 'slack history reached pagination cap')
      } else if (maxTsStr) {
        cursors[target.id] = maxTsStr
      }
    } catch (err) {
      if (err instanceof ProtocolError && err.code === 'E_CONNECTOR_AUTH') throw err
      failures.push(err)
      ctx.log.warn({ sourceId: ctx.sourceId, subjectId: target.id, err: safeErrMsg(err) }, 'slack history pull skipped')
    }
  }

  if (enabled.length > 0 && failures.length === enabled.length) {
    const first = failures[0]
    if (first instanceof ProtocolError) throw first
    throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', safeErrMsg(first))
  }

  return {
    subjects,
    events,
    statePatch: { cursors, lastSyncAt: Date.now() },
  }
}

export const slackConnector: CloudConnector = {
  provider: 'slack_socket',

  async test(config, secret, fetchFn = fetch, onRefresh): Promise<ConnectorTestResult> {
    const apiBase = apiBaseOf(config)
    const workingSecret = { ...secret }
    if (!str(workingSecret.botToken) && !str(workingSecret.userToken) && !str(workingSecret.refreshToken)) {
      return {
        ok: false,
        subjects: [],
        errorCode: 'E_CONNECTOR_CONFIG',
        detail: 'Bot Token (xoxb-) or User Token (xoxp-) is required.',
      }
    }
    try {
      let token = await resolveSlackToken(config, workingSecret, undefined, fetchFn, onRefresh)
      let auth: { ok?: boolean; error?: string; team?: string; user?: string }
      try {
        auth = await slackApi<{ ok?: boolean; error?: string; team?: string; user?: string }>(
          apiBase,
          token,
          'auth.test',
          undefined,
          'POST',
          undefined,
          fetchFn,
        )
      } catch (err) {
        if (err instanceof ProtocolError && err.code === 'E_CONNECTOR_AUTH' && str(workingSecret.refreshToken)) {
          workingSecret.expiresAt = 1
          token = await resolveSlackToken(config, workingSecret, undefined, fetchFn, onRefresh)
          auth = await slackApi<{ ok?: boolean; error?: string; team?: string; user?: string }>(
            apiBase,
            token,
            'auth.test',
            undefined,
            'POST',
            undefined,
            fetchFn,
          )
        } else {
          throw err
        }
      }
      const users = await fetchUserMap(apiBase, token, undefined, fetchFn)
      const subjects = await listSlackSubjects(apiBase, token, users, undefined, fetchFn)
      const label = [auth.team, auth.user].filter(Boolean).join(' / ') || 'Slack Workspace'
      return { ok: true, accountLabel: label, subjects }
    } catch (err) {
      if (err instanceof ProtocolError) {
        return { ok: false, subjects: [], errorCode: err.code, detail: err.message }
      }
      return { ok: false, subjects: [], errorCode: 'E_CONNECTOR_UNAVAILABLE', detail: safeErrMsg(err) }
    }
  },

  async syncOnce(ctx): Promise<ConnectorSyncResult> {
    return syncSlackRest(ctx, new Map())
  },

  async run(ctx): Promise<void> {
    const apiBase = apiBaseOf(ctx.config)
    const token = str(ctx.secret.botToken) || str(ctx.secret.userToken)
    const refreshToken = str(ctx.secret.refreshToken)
    const appToken = str(ctx.secret.appToken)
    const pollIntervalMs = Math.max(num(ctx.config.pollIntervalMs, 60_000), 2_000)

    if (!token && !refreshToken) {
      await ctx.heartbeat('error', 'E_CONNECTOR_AUTH', 'Missing Slack token')
      await ctx.setStatus('auth_required', 'Missing Slack token')
      return
    }

    const users = new Map<string, string>()
    const channelLookup = new Map<string, SourceSubject>()
    let backoffMs = 2_000
    await ctx.setStatus('connecting', null)

    const doRestSync = async () => {
      const res = await syncSlackRest(ctx, users)
      for (const s of res.subjects) channelLookup.set(channelIdOf(s.id), s)
      if (res.subjects.length > 0) await ctx.publishCatalog(res.subjects)
      if (res.events.length > 0) await ctx.ingest(res.events)
      if (res.statePatch) await ctx.saveState({ ...res.statePatch, status: 'connected', message: null })
      await ctx.heartbeat('ok')
      await ctx.setStatus('connected', null)
    }

    while (!ctx.signal.aborted) {
      try {
        await doRestSync()
        backoffMs = 2_000
      } catch (err) {
        if (ctx.signal.aborted) return
        if (err instanceof ProtocolError && err.code === 'E_CONNECTOR_AUTH') {
          await ctx.heartbeat('error', 'E_CONNECTOR_AUTH', err.message)
          await ctx.setStatus('auth_required', err.message)
          return
        }
        const msg = safeErrMsg(err)
        await ctx.heartbeat('error', 'E_CONNECTOR_UNAVAILABLE', msg)
        await ctx.setStatus('error', msg)
        await sleepAbortable(Math.max(backoffMs, retryAfterOf(err) ?? 0), ctx.signal)
        backoffMs = Math.min(backoffMs * 2, 30_000)
        continue
      }

      if (!appToken) {
        await sleepAbortable(pollIntervalMs, ctx.signal)
        continue
      }

      // Socket Mode real-time WebSocket when App-Level Token (`xapp-`) is present.
      try {
        const opened = await slackApi<{ ok?: boolean; error?: string; url?: string }>(
          apiBase,
          appToken,
          'apps.connections.open',
          undefined,
          'POST',
          ctx.signal,
          ctx.fetchFn,
        )
        if (!opened.url) throw new Error('apps.connections.open returned no url')

        await new Promise<void>((resolve, reject) => {
          const ws = new WebSocket(opened.url!)
          const cleanup = () => {
            ctx.signal.removeEventListener('abort', onAbort)
            try { ws.close() } catch { /* ignore */ }
          }
          const onAbort = () => { cleanup(); resolve() }
          ctx.signal.addEventListener('abort', onAbort, { once: true })

          ws.addEventListener('open', () => {
            void ctx.heartbeat('ok')
            void ctx.setStatus('connected', null)
          })

          ws.addEventListener('message', (ev) => {
            void (async () => {
              try {
                let envelope: {
                  envelope_id?: string
                  type?: string
                  payload?: {
                    event?: SlackMessage & { type?: string; channel?: string; channel_type?: string }
                  }
                }
                try {
                  envelope = JSON.parse(String(ev.data))
                } catch {
                  return
                }
                if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return
                if (envelope.envelope_id && ws.readyState === WebSocket.OPEN) {
                  ws.send(JSON.stringify({ envelope_id: envelope.envelope_id }))
                }
                if (envelope.type === 'disconnect') {
                  cleanup()
                  resolve()
                  return
                }
                if (envelope.type === 'hello') {
                  await ctx.heartbeat('ok').catch(() => {})
                  return
                }
                if (envelope.type === 'events_api' && envelope.payload?.event?.type === 'message') {
                  const msg = envelope.payload.event
                  const chId = str(msg.channel)
                  if (!chId) return
                  const known = channelLookup.get(chId)
                  const kind: SourceSubject['kind'] =
                    msg.channel_type === 'im' ? 'person' : msg.channel_type === 'mpim' ? 'group' : 'channel'
                  const subject: SourceSubject = known ?? {
                    id: `slack:${kind}:${chId}`,
                    kind,
                    label: chId,
                  }
                  const event = formatSlackEvent(chId, msg, subject, users)
                  if (event) {
                    await ctx.publishCatalog([subject]).catch(() => {})
                    await ctx.ingest([event]).catch((e) => {
                      ctx.log.warn({ sourceId: ctx.sourceId, err: safeErrMsg(e) }, 'slack socket ingest error')
                    })
                    const msgTs = str(msg.ts)
                    const prevTs = ctx.state.cursors?.[subject.id]
                    const cur = msgTs && (!prevTs || compareSlackTs(msgTs, prevTs) > 0)
                      ? { [subject.id]: msgTs }
                      : undefined
                    await ctx.saveState({
                      ...(cur ? { cursors: cur } : {}),
                      lastSyncAt: Date.now(),
                      status: 'connected',
                      message: null,
                    }).catch(() => {})
                  }
                }
              } catch (err) {
                ctx.log.warn({ sourceId: ctx.sourceId, err: safeErrMsg(err) }, 'slack socket message error')
              }
            })()
          })

          ws.addEventListener('close', () => { cleanup(); resolve() })
          ws.addEventListener('error', () => { cleanup(); reject(new Error('Slack Socket Mode error')) })
        })
      } catch (err) {
        if (ctx.signal.aborted) return
        if (err instanceof ProtocolError && err.code === 'E_CONNECTOR_AUTH') {
          await ctx.heartbeat('error', 'E_CONNECTOR_AUTH', err.message)
          await ctx.setStatus('auth_required', err.message)
          return
        }
        ctx.log.warn({ sourceId: ctx.sourceId, err: safeErrMsg(err) }, 'slack socket reconnect')
        await sleepAbortable(backoffMs, ctx.signal)
        backoffMs = Math.min(backoffMs * 2, 30_000)
      }
    }
  },
}
