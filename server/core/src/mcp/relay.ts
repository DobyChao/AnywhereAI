/**
 * Hub-side Streamable HTTP MCP Relay (`/api/v1/mcp/relay/:serverId`, `@anywhereai/core` Feature 20):
 * - Encapsulated Fastify scope with `bodyLimit: 16 MiB`
 * - `relayAuth` accepts Hub-minted `aar_...` HMAC tokens, `agent_scope` tokens (`{ allowAgent: true }`),
 *   and `anyAuth` tokens (with `X-Anywhere-Agent-Id` / `?agentId=`)
 * - Enforces `isAgentEligibleForMcp`, enabled server, and enabled `mcp_agent_bindings` (`403` for built-in workers)
 * - Bridges BOTH upstream `streamable-http` AND legacy `sse` transparently as Streamable HTTP
 * - Injects static credentials or OAuth2 token (proactive 60s + 1x 401-reactive refresh)
 * - Maps terminal OAuth failures to JSON-RPC `-32001` (`Sign in needed`), static 401 -> `403` (strips `www-authenticate`)
 * - Filters `tools/list` and blocks disallowed `tools/call` against `allowedTools`
 * - Tracks `Mcp-Session-Id` vs `sessionIdentity` (`404` on sign-out/change, preserved across silent refresh)
 * - Propagates client disconnect / timeout as `notifications/cancelled` upstream
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { ServerResponse } from 'node:http'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import {
  Id,
  ProtocolError,
  type McpAuthConfig,
  type McpAuthStatus,
  type McpAuthType,
  type McpTransport,
} from '@anywhereai/protocol'
import type { Config } from '../config.ts'
import type { Db } from '../db/pool.ts'
import type { Hub } from '../hub/hub.ts'
import { requireScope } from '../auth/service.ts'
import type { SecretVault } from '../sources/secrets.ts'
import type { Log } from '../util/logger.ts'
import {
  buildEffectiveAuthHeaders,
  decryptSecrets,
  type McpDecryptedOAuthTokens,
  type McpDecryptedSecrets,
} from './credentials.ts'
import type { McpOAuthService } from './oauth.ts'
import {
  McpSsrfError,
  createSsrfGuardedStreamFetch,
  type AddressLookup,
} from './ssrf.ts'
import type { McpRegistryService } from './store.ts'
import { MCP_RELAY_HMAC_PURPOSE, MCP_RELAY_TOKEN_PREFIX, type McpRelayTokenClaims } from './sync.ts'

export const RELAY_MAX_BODY_BYTES = 16 * 1024 * 1024
const MAX_TRACKED_SESSIONS = 1_000
const MAX_SSE_BRIDGES = 200
const DEFAULT_POST_HEADER_TIMEOUT_MS = 300_000
const DEFAULT_GET_HEADER_TIMEOUT_MS = 30_000
const SSE_ENDPOINT_WAIT_TIMEOUT_MS = 15_000
const SSE_BRIDGE_IDLE_TTL_MS = 30 * 60_000

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
  'expect',
  'accept-encoding',
  'authorization',
  'cookie',
])

const RelayServerParams = z.object({ serverId: Id })

interface RelayServerBindingRow {
  id: string
  slug: string
  enabled: boolean
  transport: McpTransport
  url: string | null
  auth_type: McpAuthType
  auth_config_json: McpAuthConfig | null
  auth_status: McpAuthStatus
  tool_call_timeout_ms: number | null
  secrets_enc: string | null
  grant_version: number
  binding_enabled: boolean | null
  allowed_tools_json: string[] | null
}

interface TrackedStreamableSession {
  sessionIdentity: string
  updatedAt: number
}

interface PendingSseRpc {
  resolve: (msg: Record<string, unknown>) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

interface SseBridge {
  sessionId: string
  agentId: string
  serverId: string
  sessionIdentity: string
  serverUrl: string
  authType: McpAuthType
  authConfig: McpAuthConfig
  secrets: McpDecryptedSecrets
  postEndpointUrl: string
  upstreamAbort: AbortController
  pendingById: Map<string, PendingSseRpc>
  downstreamStreams: Set<ServerResponse>
  keepalive: ReturnType<typeof setInterval>
  lastActivityAt: number
  closed: boolean
  usedAccessToken?: string | undefined
}

export interface McpRelayDeps {
  db: Db
  hub: Hub
  cfg: Config
  log: Log
  vault: SecretVault
  registry: McpRegistryService
  oauth: McpOAuthService
  fetchFn?: typeof fetch | undefined
  lookup?: AddressLookup | undefined
  allowPrivateIp?: boolean | undefined
}

function bearerOf(req: FastifyRequest): string | undefined {
  const h = req.headers.authorization
  if (typeof h === 'string' && h.toLowerCase().startsWith('bearer ')) return h.slice(7).trim()
  return undefined
}

function computeSessionIdentity(opts: {
  url: string
  authType: McpAuthType
  authConfig: McpAuthConfig
  grantVersion: number
  staticHeaders: Record<string, string>
}): string {
  const h = createHash('sha256')
  if (opts.authType === 'oauth2') {
    h.update(JSON.stringify(['oauth2', opts.url, opts.grantVersion]))
  } else {
    const sortedHeaders = Object.entries(opts.staticHeaders).sort(([a], [b]) => a.localeCompare(b))
    h.update(JSON.stringify([opts.url, opts.authType, opts.authConfig, sortedHeaders]))
  }
  return h.digest('hex')
}

function isJsonRpcMessage(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function jsonRpcError(
  id: unknown,
  code: number,
  message: string,
  data?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    jsonrpc: '2.0',
    id: id ?? null,
    error: {
      code,
      message,
      ...(data ? { data } : {}),
    },
  }
}

function filterToolsListPayload(
  payload: unknown,
  toolsListIds: Set<string>,
  allowedSet: Set<string>,
): unknown {
  if (Array.isArray(payload)) {
    return payload.map((item) => filterToolsListPayload(item, toolsListIds, allowedSet))
  }
  if (!isJsonRpcMessage(payload)) return payload
  const idKey = payload['id'] !== undefined && payload['id'] !== null ? String(payload['id']) : undefined
  if (idKey === undefined || !toolsListIds.has(idKey)) return payload
  const result = payload['result']
  if (!isJsonRpcMessage(result) || !Array.isArray(result['tools'])) return payload
  const filteredTools = (result['tools'] as unknown[]).filter((t) => {
    if (!isJsonRpcMessage(t)) return false
    return typeof t['name'] === 'string' && allowedSet.has(t['name'])
  })
  return {
    ...payload,
    result: {
      ...result,
      tools: filteredTools,
    },
  }
}

async function readBoundedUpstreamText(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return ''
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', `Upstream MCP response exceeded ${maxBytes} bytes`)
      }
      chunks.push(value)
    }
  } catch (err) {
    await reader.cancel().catch(() => undefined)
    throw err
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const c of chunks) {
    merged.set(c, offset)
    offset += c.byteLength
  }
  return new TextDecoder().decode(merged)
}

function filterSseBlockData(
  block: string,
  toolsListIds: Set<string>,
  allowedSet: Set<string>,
): string {
  const lines = block.split(/\r?\n/)
  const dataLines: string[] = []
  const otherLines: string[] = []
  for (const line of lines) {
    if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trimStart())
    } else if (line.length > 0) {
      otherLines.push(line)
    }
  }
  if (dataLines.length === 0) return block + '\n\n'
  const rawJson = dataLines.join('\n')
  try {
    const parsed = JSON.parse(rawJson) as unknown
    const filtered = filterToolsListPayload(parsed, toolsListIds, allowedSet)
    const nextLines = [...otherLines, `data: ${JSON.stringify(filtered)}`]
    return nextLines.join('\n') + '\n\n'
  } catch {
    return block + '\n\n'
  }
}

async function writeWithBackpressure(raw: ServerResponse, chunk: string | Uint8Array): Promise<void> {
  if (raw.destroyed || raw.writableEnded) return
  const ok = raw.write(chunk)
  if (ok) return
  await new Promise<void>((resolve) => {
    const done = () => {
      raw.off('drain', done)
      raw.off('close', done)
      raw.off('error', done)
      resolve()
    }
    raw.once('drain', done)
    raw.once('close', done)
    raw.once('error', done)
  })
}

export class McpRelayService {
  private readonly db: Db
  private readonly hub: Hub
  private readonly log: Log
  private readonly vault: SecretVault
  private readonly registry: McpRegistryService
  private readonly oauth: McpOAuthService
  private readonly fetchFn: typeof fetch | undefined
  private readonly lookup: AddressLookup | undefined
  private readonly allowPrivateIp: boolean | undefined

  private readonly trackedSessions = new Map<string, TrackedStreamableSession>()
  private readonly sseBridges = new Map<string, SseBridge>()

  constructor(deps: McpRelayDeps) {
    this.db = deps.db
    this.hub = deps.hub
    this.log = deps.log
    this.vault = deps.vault
    this.registry = deps.registry
    this.oauth = deps.oauth
    this.fetchFn = deps.fetchFn
    this.lookup = deps.lookup
    this.allowPrivateIp = deps.allowPrivateIp
  }

  async close(): Promise<void> {
    for (const bridge of [...this.sseBridges.values()]) {
      this.closeSseBridge(bridge, 'relay_shutdown')
    }
    this.sseBridges.clear()
    this.trackedSessions.clear()
  }

  private createStreamFetch(
    resourceUrl: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): typeof fetch {
    return createSsrfGuardedStreamFetch({
      resourceUrl,
      allowRedirects: false,
      blockCrossOriginRedirects: true,
      timeoutMs,
      ...(signal ? { signal } : {}),
      ...(this.fetchFn ? { fetchFn: this.fetchFn } : {}),
      ...(this.lookup ? { lookup: this.lookup } : {}),
      ...(this.allowPrivateIp !== undefined ? { allowPrivateIp: this.allowPrivateIp } : {}),
    })
  }

  private async verifyRelayAuth(req: FastifyRequest): Promise<{ agentId: string }> {
    const token = bearerOf(req)
    if (!token) {
      throw new ProtocolError('E_UNAUTHENTICATED', 'missing bearer token')
    }

    // 1) Hub-minted HMAC relay token (`aar_<payload>.<sig>`)
    if (token.startsWith(MCP_RELAY_TOKEN_PREFIX)) {
      const body = token.slice(MCP_RELAY_TOKEN_PREFIX.length)
      const dotIdx = body.indexOf('.')
      if (dotIdx <= 0) {
        throw new ProtocolError('E_UNAUTHENTICATED', 'malformed relay token')
      }
      const payloadB64 = body.slice(0, dotIdx)
      const sigB64 = body.slice(dotIdx + 1)
      const expectedSig = createHmac('sha256', this.vault.deriveKey(MCP_RELAY_HMAC_PURPOSE))
        .update(payloadB64)
        .digest('base64url')
      const a = Buffer.from(sigB64, 'utf8')
      const b = Buffer.from(expectedSig, 'utf8')
      if (a.length !== b.length || !timingSafeEqual(a, b)) {
        throw new ProtocolError('E_UNAUTHENTICATED', 'invalid relay token signature')
      }
      let claims: McpRelayTokenClaims
      try {
        claims = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as McpRelayTokenClaims
      } catch {
        throw new ProtocolError('E_UNAUTHENTICATED', 'invalid relay token payload')
      }
      if (claims.v !== 1 || typeof claims.aid !== 'string' || !claims.aid) {
        throw new ProtocolError('E_UNAUTHENTICATED', 'invalid relay token claims')
      }
      if (claims.did) {
        const dev = (
          await this.db.query<{ revoked_at: number | null; node_hello: { agents?: Array<{ id: string }> } | null }>(
            `SELECT revoked_at, node_hello FROM devices WHERE id = $1`,
            [claims.did],
          )
        ).rows[0]
        if (!dev || dev.revoked_at !== null) {
          throw new ProtocolError('E_TOKEN_REVOKED', 'device token was revoked')
        }
        if (
          claims.aid !== 'chief'
          && claims.aid !== 'dsh'
          && Array.isArray(dev.node_hello?.agents)
          && !dev.node_hello.agents.some((a) => a.id === claims.aid)
        ) {
          throw new ProtocolError('E_TOKEN_REVOKED', 'bot was removed from device')
        }
      }
      return { agentId: claims.aid }
    }

    // 2 & 3) Agent-scoped token (`allowAgent: true`) or client(write+)/admin token
    const p = await this.hub.auth.authenticate(token, req.ip, { allowAgent: true })
    const headerAgentId = req.headers['x-anywhere-agent-id']
    const queryAgentId = (req.query as Record<string, unknown> | undefined)?.['agentId']
    const explicit =
      typeof headerAgentId === 'string' && headerAgentId.trim().length > 0
        ? headerAgentId.trim()
        : typeof queryAgentId === 'string' && queryAgentId.trim().length > 0
          ? queryAgentId.trim()
          : undefined

    if (p.kind === 'token' && p.agent === true) {
      const boundAgentId = p.agentId ?? (p.botKind === undefined || p.botKind === 'chief' ? 'chief' : undefined)
      if (!boundAgentId) {
        throw new ProtocolError('E_FORBIDDEN', 'agent token is missing bound bot identity')
      }
      if (explicit !== undefined && explicit !== boundAgentId) {
        throw new ProtocolError('E_FORBIDDEN', 'X-Anywhere-Agent-Id cannot override token-bound bot identity')
      }
      return { agentId: boundAgentId }
    }

    if (p.kind === 'token') {
      if (p.role !== 'client') {
        throw new ProtocolError('E_FORBIDDEN', 'device tokens cannot invoke MCP relay with an arbitrary agent id')
      }
      requireScope(p, 'write', 'calling MCP relay')
    }

    if (!explicit) {
      throw new ProtocolError('E_VALIDATION', 'X-Anywhere-Agent-Id header or agentId query parameter is required')
    }
    return { agentId: explicit }
  }

  private async authorizeAndLoad(req: FastifyRequest, serverId: string): Promise<{
    agentId: string
    row: RelayServerBindingRow
    secrets: McpDecryptedSecrets
    allowedSet: Set<string> | null
  }> {
    const { agentId } = await this.verifyRelayAuth(req)

    const eligible = await this.registry.isAgentEligibleForMcp(agentId)
    if (!eligible) {
      throw new ProtocolError('E_FORBIDDEN', 'agent is not eligible for MCP access', { agentId })
    }

    const row = (
      await this.db.query<RelayServerBindingRow>(
        `SELECT s.id, s.slug, s.enabled, s.transport, s.url, s.auth_type, s.auth_config_json,
                s.auth_status, s.tool_call_timeout_ms,
                c.secrets_enc, COALESCE(c.grant_version, 1) AS grant_version,
                b.enabled AS binding_enabled, b.allowed_tools_json
         FROM mcp_servers s
         LEFT JOIN mcp_server_credentials c ON c.server_id = s.id
         LEFT JOIN mcp_agent_bindings b ON b.server_id = s.id AND b.agent_id = $2
         WHERE s.id = $1`,
        [serverId, agentId],
      )
    ).rows[0]

    if (!row) {
      throw new ProtocolError('E_NOT_FOUND', 'MCP server not found', { serverId })
    }
    if (!row.enabled || row.transport === 'stdio' || !row.url) {
      throw new ProtocolError('E_FORBIDDEN', 'MCP server is disabled or not a remote server', { serverId })
    }
    if (row.binding_enabled !== true) {
      throw new ProtocolError('E_FORBIDDEN', 'agent is not bound to this MCP server', { serverId, agentId })
    }

    const secrets = decryptSecrets(this.vault, row.secrets_enc)
    const allowedSet = Array.isArray(row.allowed_tools_json) ? new Set(row.allowed_tools_json) : null
    return { agentId, row, secrets, allowedSet }
  }

  private answerSignInNeeded(
    reply: FastifyReply,
    method: string,
    bodyValue: unknown,
    serverId: string,
    authStatus: McpAuthStatus,
  ) {
    if (method !== 'POST') {
      return reply
        .status(405)
        .header('allow', 'POST')
        .send({ error: { code: 'E_VALIDATION', message: 'OAuth sign-in required; send JSON-RPC POST' } })
    }
    const payload = { code: 'auth_required', serverId, authStatus }
    if (Array.isArray(bodyValue)) {
      const responses = bodyValue
        .filter((item) => isJsonRpcMessage(item) && item['id'] !== undefined && item['id'] !== null)
        .map((item) => jsonRpcError((item as Record<string, unknown>)['id'], -32001, 'Sign in needed', payload))
      if (responses.length === 0) {
        return reply.status(202).send('')
      }
      return reply.status(200).header('content-type', 'application/json').send(responses)
    }
    if (isJsonRpcMessage(bodyValue)) {
      if (bodyValue['id'] === undefined || bodyValue['id'] === null) {
        return reply.status(202).send('')
      }
      return reply
        .status(200)
        .header('content-type', 'application/json')
        .send(jsonRpcError(bodyValue['id'], -32001, 'Sign in needed', payload))
    }
    return reply
      .status(200)
      .header('content-type', 'application/json')
      .send(jsonRpcError(null, -32001, 'Sign in needed', payload))
  }

  private sessionKey(agentId: string, serverId: string, sessionId: string): string {
    return `${agentId}\0${serverId}\0${sessionId}`
  }

  private recordTrackedSession(agentId: string, serverId: string, sessionId: string, sessionIdentity: string): void {
    const key = this.sessionKey(agentId, serverId, sessionId)
    if (this.trackedSessions.has(key)) {
      this.trackedSessions.delete(key)
    } else if (this.trackedSessions.size >= MAX_TRACKED_SESSIONS) {
      const oldest = this.trackedSessions.keys().next().value
      if (oldest !== undefined) this.trackedSessions.delete(oldest)
    }
    this.trackedSessions.set(key, { sessionIdentity, updatedAt: Date.now() })
  }

  private isSessionStale(
    agentId: string,
    serverId: string,
    sessionId: string,
    sessionIdentity: string,
    authType: McpAuthType,
  ): boolean {
    const entry = this.trackedSessions.get(this.sessionKey(agentId, serverId, sessionId))
    if (!entry) {
      return authType === 'oauth2'
    }
    return entry.sessionIdentity !== sessionIdentity
  }

  private buildUpstreamHeaders(
    req: FastifyRequest,
    authHeaders: Record<string, string>,
  ): Headers {
    const out = new Headers()
    const authLower = new Set(Object.keys(authHeaders).map((k) => k.toLowerCase()))

    for (const [rawKey, rawVal] of Object.entries(req.headers)) {
      if (rawVal === undefined) continue
      const key = rawKey.toLowerCase()
      if (
        HOP_BY_HOP_HEADERS.has(key) ||
        key.startsWith('proxy-') ||
        key.startsWith('x-anywhere-') ||
        authLower.has(key)
      ) {
        continue
      }
      if (Array.isArray(rawVal)) {
        for (const v of rawVal) out.append(rawKey, v)
      } else {
        out.set(rawKey, rawVal)
      }
    }

    for (const [k, v] of Object.entries(authHeaders)) {
      out.set(k, v)
    }
    return out
  }

  private async resolveAuthForRelay(
    row: RelayServerBindingRow,
    secrets: McpDecryptedSecrets,
    signal?: AbortSignal,
  ): Promise<
    | { ok: true; tokens: McpDecryptedOAuthTokens; headers: Record<string, string> }
    | { ok: false; kind: 'auth_required' | 'unavailable'; error?: string }
  > {
    if (row.auth_type !== 'oauth2') {
      return {
        ok: true,
        tokens: {},
        headers: buildEffectiveAuthHeaders(row.auth_type, row.auth_config_json ?? {}, secrets, {}),
      }
    }

    let tokens: McpDecryptedOAuthTokens | null
    try {
      tokens = await this.oauth.getUsableAccessToken(row.id, { signal })
    } catch (err) {
      return {
        ok: false,
        kind: 'unavailable',
        error: err instanceof Error ? err.message : 'OAuth refresh unavailable',
      }
    }
    if (!tokens?.accessToken) {
      return { ok: false, kind: 'auth_required' }
    }
    return {
      ok: true,
      tokens,
      headers: buildEffectiveAuthHeaders('oauth2', row.auth_config_json ?? {}, secrets, tokens),
    }
  }

  private sendCancelledNotificationBestEffort(opts: {
    url: string
    authHeaders: Record<string, string>
    protocolVersion?: string | undefined
    requestIds: Array<string | number>
    sessionId?: string | undefined
  }): void {
    if (opts.requestIds.length === 0) return
    const streamFetch = this.createStreamFetch(opts.url, 3_000)
    for (const requestId of opts.requestIds) {
      const h = new Headers()
      for (const [k, v] of Object.entries(opts.authHeaders)) {
        h.set(k, v)
      }
      h.set('content-type', 'application/json')
      h.set('accept', 'application/json, text/event-stream')
      if (opts.sessionId) h.set('mcp-session-id', opts.sessionId)
      if (opts.protocolVersion) h.set('mcp-protocol-version', opts.protocolVersion)

      void streamFetch(opts.url, {
        method: 'POST',
        headers: h,
        body: JSON.stringify({
          jsonrpc: '2.0',
          method: 'notifications/cancelled',
          params: { requestId, reason: 'client_aborted' },
        }),
      })
        .then((r) => r.body?.cancel().catch(() => undefined))
        .catch(() => undefined)
    }
  }

  // ── Streamable HTTP Upstream Relay ──────────────────────────────────────────────────────────────

  private async handleStreamableUpstream(
    req: FastifyRequest,
    reply: FastifyReply,
    ctx: {
      agentId: string
      row: RelayServerBindingRow
      secrets: McpDecryptedSecrets
      allowedSet: Set<string> | null
      sessionIdentity: string
    },
  ) {
    const { agentId, row, secrets, allowedSet, sessionIdentity } = ctx
    const incomingSessionId = typeof req.headers['mcp-session-id'] === 'string'
      ? req.headers['mcp-session-id']
      : undefined

    if (
      incomingSessionId &&
      this.isSessionStale(agentId, row.id, incomingSessionId, sessionIdentity, row.auth_type)
    ) {
      return reply.status(404).send({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'Session ended' },
        id: null,
      })
    }

    const bodyValue = req.method === 'POST' ? req.body : undefined
    const toolsListIds = new Set<string>()
    const requestIdsForCancel: Array<string | number> = []

    // Pre-dispatch allowedTools guard on POST
    let forwardBody: unknown = bodyValue
    const disallowedErrors = new Map<number, Record<string, unknown>>()

    if (req.method === 'POST') {
      if (Array.isArray(bodyValue)) {
        const filteredItems: unknown[] = []
        bodyValue.forEach((item, idx) => {
          if (isJsonRpcMessage(item)) {
            if (item['id'] !== undefined && item['id'] !== null) {
              if (typeof item['id'] === 'string' || typeof item['id'] === 'number') {
                requestIdsForCancel.push(item['id'])
              }
              if (item['method'] === 'tools/list') {
                toolsListIds.add(String(item['id']))
              }
            }
            if (item['method'] === 'tools/call' && allowedSet !== null) {
              const params = isJsonRpcMessage(item['params']) ? item['params'] : undefined
              const toolName = params?.['name']
              if (typeof toolName !== 'string' || !allowedSet.has(toolName)) {
                if (item['id'] !== undefined && item['id'] !== null) {
                  disallowedErrors.set(
                    idx,
                    jsonRpcError(item['id'], -32003, `Tool "${String(toolName ?? '')}" is not permitted by agent binding`),
                  )
                }
                return
              }
            }
          }
          filteredItems.push(item)
        })

        if (filteredItems.length === 0) {
          if (disallowedErrors.size === 0) {
            return reply.status(202).send('')
          }
          return reply
            .status(200)
            .header('content-type', 'application/json')
            .send(Array.from(disallowedErrors.values()))
        }
        forwardBody = filteredItems
      } else if (isJsonRpcMessage(bodyValue)) {
        if (bodyValue['id'] !== undefined && bodyValue['id'] !== null) {
          if (typeof bodyValue['id'] === 'string' || typeof bodyValue['id'] === 'number') {
            requestIdsForCancel.push(bodyValue['id'])
          }
          if (bodyValue['method'] === 'tools/list') {
            toolsListIds.add(String(bodyValue['id']))
          }
        }
        if (bodyValue['method'] === 'tools/call' && allowedSet !== null) {
          const params = isJsonRpcMessage(bodyValue['params']) ? bodyValue['params'] : undefined
          const toolName = params?.['name']
          if (typeof toolName !== 'string' || !allowedSet.has(toolName)) {
            if (bodyValue['id'] === undefined || bodyValue['id'] === null) {
              return reply.status(202).send('')
            }
            return reply
              .status(200)
              .header('content-type', 'application/json')
              .send(
                jsonRpcError(
                  bodyValue['id'],
                  -32003,
                  `Tool "${String(toolName ?? '')}" is not permitted by agent binding`,
                ),
              )
          }
        }
      }
    }

    const abortController = new AbortController()
    let responseFinished = false
    let activeAuthHeaders: Record<string, string> | undefined
    let activeProtocolVersion: string | undefined
    const onClientClose = () => {
      if (responseFinished || reply.raw.writableFinished) return
      abortController.abort()
      if (req.method === 'POST' && requestIdsForCancel.length > 0 && activeAuthHeaders) {
        this.sendCancelledNotificationBestEffort({
          url: row.url!,
          authHeaders: activeAuthHeaders,
          protocolVersion: activeProtocolVersion,
          requestIds: requestIdsForCancel,
          sessionId: incomingSessionId,
        })
      }
    }
    reply.raw.on('close', onClientClose)

    try {
      const authRes = await this.resolveAuthForRelay(row, secrets, abortController.signal)
      if (!authRes.ok) {
        if (authRes.kind === 'unavailable') {
          return reply.status(502).send(jsonRpcError(null, -32000, authRes.error ?? 'OAuth service unavailable'))
        }
        return this.answerSignInNeeded(reply, req.method, bodyValue, row.id, row.auth_status)
      }

      const headerTimeoutMs =
        req.method === 'POST'
          ? Math.min(Math.max(row.tool_call_timeout_ms ?? DEFAULT_POST_HEADER_TIMEOUT_MS, 1_000), 600_000)
          : DEFAULT_GET_HEADER_TIMEOUT_MS

      const serializedBody =
        req.method === 'POST' && forwardBody !== undefined
          ? typeof forwardBody === 'string'
            ? forwardBody
            : JSON.stringify(forwardBody)
          : undefined

      const sendOnce = async (authHeaders: Record<string, string>): Promise<Response> => {
        const upstreamHeaders = this.buildUpstreamHeaders(req, authHeaders)
        activeAuthHeaders = authHeaders
        activeProtocolVersion = upstreamHeaders.get('mcp-protocol-version') ?? undefined
        if (req.method === 'POST' && !upstreamHeaders.has('content-type')) {
          upstreamHeaders.set('content-type', 'application/json')
        }
        const streamFetch = this.createStreamFetch(row.url!, headerTimeoutMs, abortController.signal)
        return streamFetch(row.url!, {
          method: req.method,
          headers: upstreamHeaders,
          ...(serializedBody !== undefined ? { body: serializedBody } : {}),
        })
      }

      let upstreamRes: Response
      try {
        upstreamRes = await sendOnce(authRes.headers)
      } catch (err) {
        if (err instanceof McpSsrfError) {
          return reply.status(502).send({ error: { code: 'E_CONNECTOR_UNAVAILABLE', message: err.message } })
        }
        return reply.status(502).send({
          error: {
            code: 'E_CONNECTOR_UNAVAILABLE',
            message: err instanceof Error ? err.message : 'upstream MCP connection failed',
          },
        })
      }

      // 1x 401-reactive OAuth refresh
      if (upstreamRes.status === 401) {
        await upstreamRes.body?.cancel().catch(() => undefined)
        if (row.auth_type === 'oauth2' && authRes.tokens.accessToken) {
          let refreshed: McpDecryptedOAuthTokens | null = null
          try {
            refreshed = await this.oauth.refreshOnUnauthorized(
              row.id,
              authRes.tokens.accessToken,
              abortController.signal,
            )
          } catch (err) {
            return reply.status(502).send(
              jsonRpcError(null, -32000, err instanceof Error ? err.message : 'OAuth refresh unavailable'),
            )
          }
          if (!refreshed?.accessToken) {
            return this.answerSignInNeeded(reply, req.method, bodyValue, row.id, 'needs_reauth')
          }
          const retryAuthHeaders = buildEffectiveAuthHeaders(
            'oauth2',
            row.auth_config_json ?? {},
            secrets,
            refreshed,
          )
          try {
            upstreamRes = await sendOnce(retryAuthHeaders)
          } catch (err) {
            return reply.status(502).send({
              error: {
                code: 'E_CONNECTOR_UNAVAILABLE',
                message: err instanceof Error ? err.message : 'upstream MCP connection failed',
              },
            })
          }
          if (upstreamRes.status === 401) {
            await upstreamRes.body?.cancel().catch(() => undefined)
            return this.answerSignInNeeded(reply, req.method, bodyValue, row.id, 'needs_reauth')
          }
        } else {
          // Static auth 401: map to 403 and never leak www-authenticate
          return reply.status(403).send({
            error: { code: 'E_FORBIDDEN', message: 'Upstream MCP server rejected configured credentials' },
          })
        }
      }

      if (upstreamRes.status >= 300 && upstreamRes.status < 400) {
        await upstreamRes.body?.cancel().catch(() => undefined)
        return reply.status(502).send({
          error: { code: 'E_CONNECTOR_UNAVAILABLE', message: 'Upstream MCP server returned unexpected redirect' },
        })
      }

      const returnedSessionId = upstreamRes.headers.get('mcp-session-id') ?? undefined
      if (req.method === 'DELETE' && upstreamRes.ok && incomingSessionId) {
        this.trackedSessions.delete(this.sessionKey(agentId, row.id, incomingSessionId))
      } else if (returnedSessionId) {
        this.recordTrackedSession(agentId, row.id, returnedSessionId, sessionIdentity)
      }

      const ct = (upstreamRes.headers.get('content-type') ?? '').toLowerCase()
      const needsToolsFilter =
        req.method === 'POST' &&
        allowedSet !== null &&
        toolsListIds.size > 0
      const needsBatchMerge = Array.isArray(bodyValue) && disallowedErrors.size > 0

      if (needsBatchMerge && (upstreamRes.status === 202 || upstreamRes.status === 204)) {
        await upstreamRes.body?.cancel().catch(() => undefined)
        const outHeaders: Record<string, string> = { 'content-type': 'application/json' }
        if (returnedSessionId) outHeaders['mcp-session-id'] = returnedSessionId
        responseFinished = true
        return reply.status(200).headers(outHeaders).send(Array.from(disallowedErrors.values()))
      }

      // Buffered JSON transformation when filtering tools/list or merging batch disallowed errors
      if (ct.includes('application/json') && (needsToolsFilter || needsBatchMerge)) {
        let text: string
        try {
          text = await readBoundedUpstreamText(upstreamRes, RELAY_MAX_BODY_BYTES)
        } catch (err) {
          responseFinished = true
          return reply.status(502).send({
            error: {
              code: 'E_CONNECTOR_UNAVAILABLE',
              message: err instanceof Error ? err.message : 'Upstream MCP response too large',
            },
          })
        }
        if (text.trim().length === 0 && needsBatchMerge) {
          const outHeaders: Record<string, string> = { 'content-type': 'application/json' }
          if (returnedSessionId) outHeaders['mcp-session-id'] = returnedSessionId
          responseFinished = true
          return reply.status(200).headers(outHeaders).send(Array.from(disallowedErrors.values()))
        }
        let parsed: unknown
        try {
          parsed = JSON.parse(text) as unknown
        } catch {
          responseFinished = true
          return reply.status(upstreamRes.status).header('content-type', 'application/json').send(text)
        }
        if (needsToolsFilter && allowedSet !== null) {
          parsed = filterToolsListPayload(parsed, toolsListIds, allowedSet)
        }
        if (needsBatchMerge && Array.isArray(bodyValue)) {
          const upstreamArr = Array.isArray(parsed) ? parsed : [parsed]
          const merged: unknown[] = []
          let uIdx = 0
          for (let i = 0; i < bodyValue.length; i++) {
            const errItem = disallowedErrors.get(i)
            if (errItem) {
              merged.push(errItem)
            } else {
              const item = bodyValue[i]
              if (isJsonRpcMessage(item) && item['id'] !== undefined && item['id'] !== null && uIdx < upstreamArr.length) {
                merged.push(upstreamArr[uIdx++])
              }
            }
          }
          parsed = merged
        }
        const outHeaders: Record<string, string> = {
          'content-type': 'application/json',
        }
        if (returnedSessionId) outHeaders['mcp-session-id'] = returnedSessionId
        responseFinished = true
        return reply.status(upstreamRes.status).headers(outHeaders).send(parsed)
      }

      // Stream response (JSON or SSE) via hijack with backpressure + optional SSE tools/list filtering
      reply.hijack()
      const raw = reply.raw
      const respHeaders: Record<string, string> = {
        'access-control-allow-origin': '*',
        'access-control-expose-headers': 'mcp-session-id',
        'cache-control': 'no-store',
      }
      for (const [k, v] of upstreamRes.headers.entries()) {
        const lk = k.toLowerCase()
        if (
          lk === 'transfer-encoding' ||
          lk === 'connection' ||
          lk === 'content-length' ||
          lk === 'content-encoding' ||
          lk === 'www-authenticate' ||
          lk === 'access-control-allow-origin'
        ) {
          continue
        }
        respHeaders[lk] = v
      }
      raw.writeHead(upstreamRes.status, respHeaders)

      if (ct.includes('text/event-stream') && needsBatchMerge && upstreamRes.ok) {
        for (const errItem of disallowedErrors.values()) {
          await writeWithBackpressure(raw, `event: message\ndata: ${JSON.stringify(errItem)}\n\n`)
        }
      }

      if (!upstreamRes.body) {
        responseFinished = true
        raw.end()
        return
      }

      const reader = upstreamRes.body.getReader()
      const dec = new TextDecoder()
      let sseBuf = ''

      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          if (!value) continue

          if (ct.includes('text/event-stream') && needsToolsFilter && allowedSet !== null) {
            sseBuf += dec.decode(value, { stream: true })
            if (sseBuf.length > RELAY_MAX_BODY_BYTES) {
              await reader.cancel().catch(() => undefined)
              break
            }
            let sepIdx: number
            while ((sepIdx = sseBuf.search(/\r?\n\r?\n/)) >= 0) {
              const sepMatch = /\r?\n\r?\n/.exec(sseBuf.slice(sepIdx))
              const sepLen = sepMatch ? sepMatch[0].length : 2
              const block = sseBuf.slice(0, sepIdx)
              sseBuf = sseBuf.slice(sepIdx + sepLen)
              const filtered = filterSseBlockData(block, toolsListIds, allowedSet)
              await writeWithBackpressure(raw, filtered)
            }
          } else {
            await writeWithBackpressure(raw, value)
          }
        }
        if (ct.includes('text/event-stream') && needsToolsFilter && allowedSet !== null) {
          sseBuf += dec.decode()
          if (sseBuf.length > 0 && sseBuf.length <= RELAY_MAX_BODY_BYTES) {
            await writeWithBackpressure(raw, filterSseBlockData(sseBuf, toolsListIds, allowedSet))
          }
        }
      } catch {
        await reader.cancel().catch(() => undefined)
      } finally {
        responseFinished = true
        if (!raw.destroyed && !raw.writableEnded) {
          raw.end()
        }
      }
    } finally {
      reply.raw.off('close', onClientClose)
    }
  }

  // ── Legacy SSE Upstream Bridge ──────────────────────────────────────────────────────────────────

  private closeSseBridge(bridge: SseBridge, reason: string): void {
    if (bridge.closed) return
    bridge.closed = true
    this.sseBridges.delete(bridge.sessionId)
    clearInterval(bridge.keepalive)
    bridge.upstreamAbort.abort(new Error(reason))
    for (const [id, p] of bridge.pendingById) {
      clearTimeout(p.timer)
      p.reject(new Error(`SSE bridge closed (${reason})`))
      bridge.pendingById.delete(id)
    }
    for (const raw of [...bridge.downstreamStreams]) {
      try {
        if (!raw.destroyed && !raw.writableEnded) raw.end()
      } catch { /* ignore */ }
    }
    bridge.downstreamStreams.clear()
  }

  private async openSseBridge(ctx: {
    agentId: string
    row: RelayServerBindingRow
    secrets: McpDecryptedSecrets
    sessionIdentity: string
  }): Promise<{ ok: true; bridge: SseBridge } | { ok: false; kind: 'auth_required' | 'unavailable'; status: number; message: string }> {
    const { agentId, row, secrets, sessionIdentity } = ctx
    const authRes = await this.resolveAuthForRelay(row, secrets)
    if (!authRes.ok) {
      return {
        ok: false,
        kind: authRes.kind,
        status: authRes.kind === 'unavailable' ? 502 : 401,
        message: authRes.error ?? 'Sign in needed',
      }
    }

    const upstreamAbort = new AbortController()
    const connectAttempt = async (authHeaders: Record<string, string>) => {
      const streamFetch = this.createStreamFetch(row.url!, SSE_ENDPOINT_WAIT_TIMEOUT_MS, upstreamAbort.signal)
      return streamFetch(row.url!, {
        method: 'GET',
        headers: {
          ...authHeaders,
          Accept: 'text/event-stream',
          'Cache-Control': 'no-cache',
        },
      })
    }

    let currentAccessToken = authRes.tokens.accessToken
    let res: Response
    try {
      res = await connectAttempt(authRes.headers)
    } catch (err) {
      return {
        ok: false,
        kind: 'unavailable',
        status: 502,
        message: err instanceof Error ? err.message : 'failed to open legacy SSE stream',
      }
    }

    if (res.status === 401) {
      await res.body?.cancel().catch(() => undefined)
      if (row.auth_type === 'oauth2' && currentAccessToken) {
        const refreshed = await this.oauth.refreshOnUnauthorized(row.id, currentAccessToken).catch(() => null)
        if (!refreshed?.accessToken) {
          return { ok: false, kind: 'auth_required', status: 401, message: 'Sign in needed' }
        }
        currentAccessToken = refreshed.accessToken
        const retryHeaders = buildEffectiveAuthHeaders('oauth2', row.auth_config_json ?? {}, secrets, refreshed)
        try {
          res = await connectAttempt(retryHeaders)
        } catch (err) {
          return {
            ok: false,
            kind: 'unavailable',
            status: 502,
            message: err instanceof Error ? err.message : 'failed to open legacy SSE stream',
          }
        }
        if (res.status === 401) {
          await res.body?.cancel().catch(() => undefined)
          return { ok: false, kind: 'auth_required', status: 401, message: 'Sign in needed' }
        }
      } else {
        return {
          ok: false,
          kind: 'unavailable',
          status: 403,
          message: 'Upstream MCP server rejected configured credentials',
        }
      }
    }

    if (!res.ok || !res.body) {
      await res.body?.cancel().catch(() => undefined)
      return { ok: false, kind: 'unavailable', status: 502, message: `Upstream SSE returned HTTP ${res.status}` }
    }

    const reader = res.body.getReader()
    const dec = new TextDecoder()
    let buf = ''
    let endpointResolved = false
    let postEndpointUrl = ''

    const parseBlock = (block: string): { event: string; data: string } => {
      let event = 'message'
      const dataLines: string[] = []
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith(':')) continue
        if (line.startsWith('event:')) event = line.slice(6).trim()
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
      }
      return { event, data: dataLines.join('\n') }
    }

    const sessionId = `mcs_${randomBytes(16).toString('hex')}`
    const bridge: SseBridge = {
      sessionId,
      agentId,
      serverId: row.id,
      sessionIdentity,
      serverUrl: row.url!,
      authType: row.auth_type,
      authConfig: row.auth_config_json ?? {},
      secrets,
      postEndpointUrl: '',
      upstreamAbort,
      pendingById: new Map(),
      downstreamStreams: new Set(),
      keepalive: setInterval(() => {
        if (Date.now() - bridge.lastActivityAt > SSE_BRIDGE_IDLE_TTL_MS && bridge.downstreamStreams.size === 0) {
          this.closeSseBridge(bridge, 'idle_timeout')
          return
        }
        for (const raw of [...bridge.downstreamStreams]) {
          try {
            if (!raw.destroyed && !raw.writableEnded) raw.write(': ka\n\n')
          } catch {
            bridge.downstreamStreams.delete(raw)
          }
        }
      }, 15_000),
      lastActivityAt: Date.now(),
      closed: false,
      usedAccessToken: currentAccessToken,
    }
    bridge.keepalive.unref?.()

    const dispatchSseMessage = (data: string) => {
      if (!data.trim()) return
      let parsed: unknown
      try {
        parsed = JSON.parse(data) as unknown
      } catch {
        return
      }
      if (isJsonRpcMessage(parsed) && parsed['id'] !== undefined && parsed['id'] !== null && (parsed['result'] !== undefined || parsed['error'] !== undefined)) {
        const key = String(parsed['id'])
        const pending = bridge.pendingById.get(key)
        if (pending) {
          bridge.pendingById.delete(key)
          clearTimeout(pending.timer)
          pending.resolve(parsed)
          return
        }
      }
      // Server-initiated notification or request: forward to any open GET SSE downstream streams
      const frame = `event: message\ndata: ${JSON.stringify(parsed)}\n\n`
      const MAX_DOWNSTREAM_BACKLOG = 2 * 1024 * 1024
      for (const raw of [...bridge.downstreamStreams]) {
        try {
          if (raw.destroyed || raw.writableEnded) {
            bridge.downstreamStreams.delete(raw)
            continue
          }
          if (raw.writableLength > MAX_DOWNSTREAM_BACKLOG) {
            bridge.downstreamStreams.delete(raw)
            try { raw.end() } catch { /* ignore */ }
            continue
          }
          raw.write(frame)
        } catch {
          bridge.downstreamStreams.delete(raw)
        }
      }
    }

    // Wait for initial `event: endpoint`
    const endpointTimer = setTimeout(() => {
      if (!endpointResolved) {
        upstreamAbort.abort(new Error('timed out waiting for SSE endpoint event'))
      }
    }, SSE_ENDPOINT_WAIT_TIMEOUT_MS)
    endpointTimer.unref?.()

    try {
      while (!endpointResolved) {
        const { done, value } = await reader.read()
        if (done) break
        if (!value) continue
        buf += dec.decode(value, { stream: true })
        if (buf.length > RELAY_MAX_BODY_BYTES) {
          clearTimeout(endpointTimer)
          await reader.cancel().catch(() => undefined)
          this.closeSseBridge(bridge, 'sse_buffer_overflow')
          return { ok: false, kind: 'unavailable', status: 502, message: 'SSE endpoint stream exceeded buffer limit' }
        }
        let sepIdx: number
        while ((sepIdx = buf.search(/\r?\n\r?\n/)) >= 0) {
          const sepMatch = /\r?\n\r?\n/.exec(buf.slice(sepIdx))
          const sepLen = sepMatch ? sepMatch[0].length : 2
          const block = buf.slice(0, sepIdx)
          buf = buf.slice(sepIdx + sepLen)
          const parsed = parseBlock(block)
          if (parsed.event === 'endpoint' && parsed.data) {
            const resolvedUrl = new URL(parsed.data.trim(), row.url!)
            if (
              resolvedUrl.username ||
              resolvedUrl.password ||
              resolvedUrl.origin !== new URL(row.url!).origin
            ) {
              clearTimeout(endpointTimer)
              await reader.cancel().catch(() => undefined)
              this.closeSseBridge(bridge, 'cross_origin_endpoint')
              return { ok: false, kind: 'unavailable', status: 502, message: 'SSE endpoint origin or credential mismatch' }
            }
            postEndpointUrl = resolvedUrl.href
            endpointResolved = true
            break
          }
        }
      }
    } catch (err) {
      clearTimeout(endpointTimer)
      await reader.cancel().catch(() => undefined)
      this.closeSseBridge(bridge, 'endpoint_wait_failed')
      return {
        ok: false,
        kind: 'unavailable',
        status: 502,
        message: err instanceof Error ? err.message : 'failed reading SSE endpoint',
      }
    }
    clearTimeout(endpointTimer)

    if (!endpointResolved || !postEndpointUrl) {
      await reader.cancel().catch(() => undefined)
      this.closeSseBridge(bridge, 'missing_endpoint')
      return { ok: false, kind: 'unavailable', status: 502, message: 'SSE server did not emit endpoint event' }
    }

    bridge.postEndpointUrl = postEndpointUrl

    if (this.sseBridges.size >= MAX_SSE_BRIDGES) {
      const oldest = this.sseBridges.values().next().value
      if (oldest) this.closeSseBridge(oldest, 'evicted')
    }
    this.sseBridges.set(sessionId, bridge)

    // Process any remaining buffered blocks already read after endpoint
    let remIdx: number
    while ((remIdx = buf.search(/\r?\n\r?\n/)) >= 0) {
      const sepMatch = /\r?\n\r?\n/.exec(buf.slice(remIdx))
      const sepLen = sepMatch ? sepMatch[0].length : 2
      const block = buf.slice(0, remIdx)
      buf = buf.slice(remIdx + sepLen)
      const parsed = parseBlock(block)
      if (parsed.event === 'message') dispatchSseMessage(parsed.data)
    }

    // Pump remaining SSE events in background
    void (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          if (!value) continue
          bridge.lastActivityAt = Date.now()
          buf += dec.decode(value, { stream: true })
          if (buf.length > RELAY_MAX_BODY_BYTES) {
            await reader.cancel().catch(() => undefined)
            break
          }
          let sepIdx: number
          while ((sepIdx = buf.search(/\r?\n\r?\n/)) >= 0) {
            const sepMatch = /\r?\n\r?\n/.exec(buf.slice(sepIdx))
            const sepLen = sepMatch ? sepMatch[0].length : 2
            const block = buf.slice(0, sepIdx)
            buf = buf.slice(sepIdx + sepLen)
            const parsed = parseBlock(block)
            if (parsed.event === 'message') dispatchSseMessage(parsed.data)
          }
        }
      } catch {
        /* stream closed */
      } finally {
        this.closeSseBridge(bridge, 'upstream_closed')
      }
    })()

    return { ok: true, bridge }
  }

  private async postThroughSseBridge(
    bridge: SseBridge,
    message: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<{ status: number; body?: unknown }> {
    bridge.lastActivityAt = Date.now()
    const hasId = message['id'] !== undefined && message['id'] !== null
    const idKey = hasId ? String(message['id']) : undefined

    const authRes = await this.resolveAuthForRelay(
      {
        id: bridge.serverId,
        slug: '',
        enabled: true,
        transport: 'sse',
        url: bridge.serverUrl,
        auth_type: bridge.authType,
        auth_config_json: bridge.authConfig,
        auth_status: 'authorized',
        tool_call_timeout_ms: null,
        secrets_enc: null,
        grant_version: 1,
        binding_enabled: true,
        allowed_tools_json: null,
      },
      bridge.secrets,
      signal,
    )
    if (!authRes.ok) {
      throw new ProtocolError(
        authRes.kind === 'unavailable' ? 'E_CONNECTOR_UNAVAILABLE' : 'E_UNAUTHENTICATED',
        authRes.error ?? 'Sign in needed',
      )
    }

    let pendingPromise: Promise<Record<string, unknown>> | undefined
    let pendingEntry: PendingSseRpc | undefined
    if (idKey !== undefined) {
      if (bridge.pendingById.has(idKey)) {
        throw new ProtocolError('E_CONFLICT', `Duplicate in-flight JSON-RPC request id "${idKey}" on SSE bridge`)
      }
      pendingPromise = new Promise<Record<string, unknown>>((resolve, reject) => {
        const entry: PendingSseRpc = {
          resolve,
          reject,
          timer: setTimeout(() => {
            if (bridge.pendingById.get(idKey) === entry) {
              bridge.pendingById.delete(idKey)
            }
            reject(new Error(`SSE bridge request timed out after ${timeoutMs}ms`))
          }, timeoutMs),
        }
        entry.timer.unref?.()
        pendingEntry = entry
        bridge.pendingById.set(idKey, entry)
      })
      // Attach no-op handler while doPost runs so early abort/close never triggers unhandledRejection before we await.
      pendingPromise.catch(() => undefined)
    }

    const cleanupPending = (rejectWith?: Error) => {
      if (idKey === undefined || !pendingEntry) return
      const entry = pendingEntry
      pendingEntry = undefined
      clearTimeout(entry.timer)
      if (bridge.pendingById.get(idKey) === entry) {
        bridge.pendingById.delete(idKey)
      }
      if (rejectWith) {
        entry.reject(rejectWith)
      }
    }

    const doPost = async (headersMap: Record<string, string>) => {
      const streamFetch = this.createStreamFetch(bridge.serverUrl, timeoutMs, signal)
      return streamFetch(bridge.postEndpointUrl, {
        method: 'POST',
        headers: {
          ...headersMap,
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify(message),
      })
    }

    let res: Response
    let activeAuthHeaders = authRes.headers
    try {
      res = await doPost(authRes.headers)
      if (res.status === 401 && bridge.authType === 'oauth2' && authRes.tokens.accessToken) {
        await res.body?.cancel().catch(() => undefined)
        const refreshed = await this.oauth.refreshOnUnauthorized(bridge.serverId, authRes.tokens.accessToken, signal)
        if (!refreshed?.accessToken) {
          cleanupPending()
          throw new ProtocolError('E_UNAUTHENTICATED', 'Sign in needed')
        }
        const nextHeaders = buildEffectiveAuthHeaders('oauth2', bridge.authConfig, bridge.secrets, refreshed)
        activeAuthHeaders = nextHeaders
        res = await doPost(nextHeaders)
      }
    } catch (err) {
      cleanupPending()
      throw err
    }

    if (res.status === 401) {
      await res.body?.cancel().catch(() => undefined)
      cleanupPending()
      throw new ProtocolError(
        bridge.authType === 'oauth2' ? 'E_UNAUTHENTICATED' : 'E_FORBIDDEN',
        bridge.authType === 'oauth2' ? 'Sign in needed' : 'Upstream MCP server rejected credentials',
      )
    }

    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined)
      cleanupPending()
      throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', `Upstream SSE POST returned HTTP ${res.status}`)
    }

    const ct = (res.headers.get('content-type') ?? '').toLowerCase()
    if (ct.includes('application/json')) {
      let text: string
      try {
        text = await readBoundedUpstreamText(res, RELAY_MAX_BODY_BYTES)
      } catch (err) {
        cleanupPending()
        throw err
      }
      if (text.trim().length > 0) {
        cleanupPending()
        return { status: 200, body: JSON.parse(text) as unknown }
      }
      // Empty 202/200 JSON body means response will arrive asynchronously over the SSE stream; keep pending waiter alive.
    } else {
      await res.body?.cancel().catch(() => undefined)
    }
    if (!hasId || !pendingPromise) {
      return { status: 202 }
    }

    const onAbort = () => {
      cleanupPending(new Error('SSE bridge request aborted by client'))
      // Best-effort cancellation notification to legacy SSE POST endpoint
      this.sendCancelledNotificationBestEffort({
        url: bridge.postEndpointUrl,
        authHeaders: activeAuthHeaders,
        requestIds: [message['id'] as string | number],
      })
    }
    if (signal?.aborted) {
      onAbort()
      throw new Error('SSE bridge request aborted by client')
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    try {
      const responseMsg = await pendingPromise
      return { status: 200, body: responseMsg }
    } finally {
      signal?.removeEventListener('abort', onAbort)
    }
  }

  private async handleSseUpstream(
    req: FastifyRequest,
    reply: FastifyReply,
    ctx: {
      agentId: string
      row: RelayServerBindingRow
      secrets: McpDecryptedSecrets
      allowedSet: Set<string> | null
      sessionIdentity: string
    },
  ) {
    const { agentId, row, secrets, allowedSet, sessionIdentity } = ctx
    const incomingSessionId = typeof req.headers['mcp-session-id'] === 'string'
      ? req.headers['mcp-session-id']
      : undefined

    if (req.method === 'DELETE') {
      if (!incomingSessionId) return reply.status(400).send({ error: { code: 'E_VALIDATION', message: 'Mcp-Session-Id required' } })
      const bridge = this.sseBridges.get(incomingSessionId)
      if (!bridge || bridge.agentId !== agentId || bridge.serverId !== row.id || bridge.sessionIdentity !== sessionIdentity) {
        if (bridge && bridge.agentId === agentId && bridge.serverId === row.id && bridge.sessionIdentity !== sessionIdentity) {
          this.closeSseBridge(bridge, 'session_identity_changed')
        }
        return reply.status(404).send({ error: { code: 'E_NOT_FOUND', message: 'Session ended' } })
      }
      this.closeSseBridge(bridge, 'client_delete')
      return reply.status(200).send({ ok: true })
    }

    if (req.method === 'GET') {
      if (!incomingSessionId) return reply.status(400).send({ error: { code: 'E_VALIDATION', message: 'Mcp-Session-Id required' } })
      const bridge = this.sseBridges.get(incomingSessionId)
      if (!bridge || bridge.agentId !== agentId || bridge.serverId !== row.id || bridge.sessionIdentity !== sessionIdentity || bridge.closed) {
        if (bridge && bridge.agentId === agentId && bridge.serverId === row.id && bridge.sessionIdentity !== sessionIdentity) {
          this.closeSseBridge(bridge, 'session_identity_changed')
        }
        return reply.status(404).send({ error: { code: 'E_NOT_FOUND', message: 'Session ended' } })
      }
      reply.hijack()
      const raw = reply.raw
      raw.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        connection: 'keep-alive',
        'access-control-allow-origin': '*',
        'mcp-session-id': bridge.sessionId,
      })
      raw.write(': ok\n\n')
      bridge.downstreamStreams.add(raw)
      raw.on('close', () => {
        bridge.downstreamStreams.delete(raw)
      })
      return
    }

    // POST
    const bodyValue = req.body
    const messages = Array.isArray(bodyValue) ? bodyValue : [bodyValue]
    const isInit = !incomingSessionId && messages.some((m) => isJsonRpcMessage(m) && m['method'] === 'initialize')

    let bridge: SseBridge | undefined
    if (incomingSessionId) {
      bridge = this.sseBridges.get(incomingSessionId)
      if (!bridge || bridge.agentId !== agentId || bridge.serverId !== row.id || bridge.sessionIdentity !== sessionIdentity || bridge.closed) {
        if (bridge && bridge.agentId === agentId && bridge.serverId === row.id && bridge.sessionIdentity !== sessionIdentity) {
          this.closeSseBridge(bridge, 'session_identity_changed')
        }
        return reply.status(404).send({
          jsonrpc: '2.0',
          error: { code: -32000, message: 'Session ended' },
          id: null,
        })
      }
    } else if (isInit) {
      const opened = await this.openSseBridge({ agentId, row, secrets, sessionIdentity })
      if (!opened.ok) {
        if (opened.kind === 'auth_required') {
          return this.answerSignInNeeded(reply, 'POST', bodyValue, row.id, row.auth_status)
        }
        return reply.status(opened.status).send({
          error: {
            code: opened.status === 403 ? 'E_FORBIDDEN' : 'E_CONNECTOR_UNAVAILABLE',
            message: opened.message,
          },
        })
      }
      bridge = opened.bridge
    } else {
      return reply.status(400).send({
        jsonrpc: '2.0',
        error: { code: -32600, message: 'Missing Mcp-Session-Id for non-initialize request' },
        id: null,
      })
    }

    const abortController = new AbortController()
    let ssePostFinished = false
    const onClientClose = () => {
      if (!ssePostFinished && !reply.raw.writableFinished) abortController.abort()
    }
    reply.raw.on('close', onClientClose)

    const timeoutMs = Math.min(Math.max(row.tool_call_timeout_ms ?? 30_000, 1_000), 600_000)

    try {
      const results: unknown[] = []
      let allNotifications = true

      for (const msg of messages) {
        if (!isJsonRpcMessage(msg)) continue
        const hasId = msg['id'] !== undefined && msg['id'] !== null
        if (hasId) allNotifications = false

        if (msg['method'] === 'tools/call' && allowedSet !== null) {
          const params = isJsonRpcMessage(msg['params']) ? msg['params'] : undefined
          const toolName = params?.['name']
          if (typeof toolName !== 'string' || !allowedSet.has(toolName)) {
            if (hasId) {
              results.push(
                jsonRpcError(msg['id'], -32003, `Tool "${String(toolName ?? '')}" is not permitted by agent binding`),
              )
            }
            continue
          }
        }

        const toolsListIds = new Set<string>()
        if (hasId && msg['method'] === 'tools/list') {
          toolsListIds.add(String(msg['id']))
        }

        const out = await this.postThroughSseBridge(bridge, msg, timeoutMs, abortController.signal)
        if (out.body !== undefined) {
          let payload: unknown = out.body
          if (allowedSet !== null && toolsListIds.size > 0) {
            payload = filterToolsListPayload(payload, toolsListIds, allowedSet)
          }
          results.push(payload)
        }
      }

      ssePostFinished = true
      const headers: Record<string, string> = {
        'mcp-session-id': bridge.sessionId,
      }
      if (allNotifications && results.length === 0) {
        return reply.status(202).headers(headers).send('')
      }
      return reply
        .status(200)
        .headers({ ...headers, 'content-type': 'application/json' })
        .send(Array.isArray(bodyValue) ? results : (results[0] ?? {}))
    } catch (err) {
      if (err instanceof ProtocolError && err.code === 'E_UNAUTHENTICATED') {
        return this.answerSignInNeeded(reply, 'POST', bodyValue, row.id, 'needs_reauth')
      }
      if (err instanceof ProtocolError && err.code === 'E_FORBIDDEN') {
        return reply.status(403).send({ error: { code: 'E_FORBIDDEN', message: err.message } })
      }
      return reply.status(502).send({
        error: {
          code: 'E_CONNECTOR_UNAVAILABLE',
          message: err instanceof Error ? err.message : 'SSE relay request failed',
        },
      })
    } finally {
      reply.raw.off('close', onClientClose)
    }
  }

  // ── Route Registration ──────────────────────────────────────────────────────────────────────────

  registerRoutes(app: FastifyInstance): void {
    void app.register(async (scoped) => {
      scoped.addContentTypeParser('application/json', { parseAs: 'string', bodyLimit: RELAY_MAX_BODY_BYTES }, (_req, body, done) => {
        try {
          const text = typeof body === 'string' ? body : body.toString('utf8')
          done(null, text.length === 0 ? undefined : JSON.parse(text))
        } catch (err) {
          done(err as Error, undefined)
        }
      })

      const handler = async (req: FastifyRequest, reply: FastifyReply) => {
        const parsed = RelayServerParams.safeParse(req.params)
        if (!parsed.success) {
          throw new ProtocolError('E_VALIDATION', 'invalid serverId')
        }
        const { serverId } = parsed.data
        const { agentId, row, secrets, allowedSet } = await this.authorizeAndLoad(req, serverId)
        const staticHeaders =
          row.auth_type === 'oauth2'
            ? {}
            : buildEffectiveAuthHeaders(row.auth_type, row.auth_config_json ?? {}, secrets, {})
        const sessionIdentity = computeSessionIdentity({
          url: row.url!,
          authType: row.auth_type,
          authConfig: row.auth_config_json ?? {},
          grantVersion: row.grant_version,
          staticHeaders,
        })

        if (row.transport === 'sse') {
          return this.handleSseUpstream(req, reply, { agentId, row, secrets, allowedSet, sessionIdentity })
        }
        return this.handleStreamableUpstream(req, reply, { agentId, row, secrets, allowedSet, sessionIdentity })
      }

      scoped.post('/api/v1/mcp/relay/:serverId', { bodyLimit: RELAY_MAX_BODY_BYTES }, handler)
      scoped.get('/api/v1/mcp/relay/:serverId', handler)
      scoped.delete('/api/v1/mcp/relay/:serverId', handler)
    })
  }
}
