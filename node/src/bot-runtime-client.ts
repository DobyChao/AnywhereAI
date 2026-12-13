/**
 * Standalone, runtime-agnostic client for AnywhereAI's Unified Capability Injection Layer,
 * diskless Bot Memory & Document APIs, Wake Queue, and role-scoped MCP endpoint.
 *
 * Zero DSH / DS-Bot coupling: usable by local CLI/ACP executors, external MCP bots,
 * custom sidecars, or headless workers using strictly each Bot's own revocable bearer token.
 */
import type {
  CapabilityParityReport,
  DeliverParams,
  ExecutorCapabilityDeclaration,
  InjectionAck,
  InjectionDriftReport,
  PreTurnInjectionBundle,
  PreTurnInjectionRequest,
} from '@anywhereai/protocol'

export class BotRuntimeHttpError extends Error {
  readonly status: number
  readonly code: string
  readonly details?: Record<string, unknown>

  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = 'BotRuntimeHttpError'
    this.status = status
    this.code = code
    if (details !== undefined) this.details = details
  }
}

export interface ContextEnvelopeLike {
  readonly receiptId: string
  readonly botId: string
  readonly bundleHash: string
  readonly contractHash: string
  readonly sections: readonly { readonly kind: string; readonly sourceKind: string; readonly text: string }[]
  readonly expectedTools?: readonly string[]
  readonly expectedMemoryTools?: readonly string[]
}

/**
 * Format a Hub-computed pre-turn context envelope (from `node.session.send.contextEnvelope` or
 * `PreTurnInjectionBundle`) into a concise bounded prefix for non-DSH executors (local CLI/ACP/external).
 */
export function formatContextEnvelope(envelope: ContextEnvelopeLike | PreTurnInjectionBundle): string {
  const blocks: string[] = []
  if ('sections' in envelope && Array.isArray(envelope.sections)) {
    for (const s of envelope.sections) {
      const text = s.text.trim()
      if (text !== '') blocks.push(text)
    }
  } else {
    const bundle = envelope as PreTurnInjectionBundle
    if (bundle.contract.changed && bundle.contract.text.trim() !== '') {
      blocks.push(bundle.contract.text.trim())
    }
    for (const d of bundle.contextDeltas) {
      const text = d.text.trim()
      if (text !== '') blocks.push(text)
    }
  }
  if (blocks.length === 0) return ''
  return `[Anywhere Pre-Turn Context]\n${blocks.join('\n\n')}\n[/Anywhere Pre-Turn Context]`
}

const PRE_TURN_CONTEXT_RE = /^\[Anywhere Pre-Turn Context\]\r?\n[\s\S]*?\r?\n\[\/Anywhere Pre-Turn Context\](?:\r?\n)*/

/** Strip any leading `[Anywhere Pre-Turn Context]...[/Anywhere Pre-Turn Context]` envelope from display/digest text. */
export function stripContextEnvelopePrefix(text: string): string {
  if (!text.startsWith('[Anywhere Pre-Turn Context]')) return text
  return text.replace(PRE_TURN_CONTEXT_RE, '')
}

/** Split leading `[Anywhere Pre-Turn Context]...[/Anywhere Pre-Turn Context]` prefix from clean user body text. */
export function splitContextEnvelopePrefix(text: string): { prefix: string; body: string } {
  if (!text.startsWith('[Anywhere Pre-Turn Context]')) return { prefix: '', body: text }
  const match = PRE_TURN_CONTEXT_RE.exec(text)
  if (!match) return { prefix: '', body: text }
  return {
    prefix: match[0].trimEnd(),
    body: text.slice(match[0].length),
  }
}

export interface BotRuntimeClientOptions {
  /** Core Hub base URL, e.g. `http://127.0.0.1:4310`. */
  hubUrl: string
  /** Bot's own ID (matching its independently issued bearer token). */
  botId: string
  /** Per-Bot revocable bearer token (never Chief's token for a subordinate Bot). */
  token: string
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

export interface BotMemoryReadResult {
  status: 'ok' | 'not_modified'
  etag?: string
  botId?: string
  memoryPath?: string
  memoryScope?: string
  hash?: string
  combinedText?: string
  ownMemory?: { path: string; revision: number; body: string; updatedAt: number } | null
  sharedMemory?: { path: string; revision: number; body: string; updatedAt: number } | null
}

export interface BotDocCommitResult {
  ok: boolean
  code?: string
  message?: string
  changeset_id?: string
  revisions?: Record<string, number>
  [key: string]: unknown
}

export interface ClaimedWake {
  id: number | string
  kind: string
  text: string
  priority?: number
  hidden?: boolean
  payload?: unknown
  targetAgentId?: string | null
  [key: string]: unknown
}

export class BotRuntimeClient {
  private readonly baseUrl: string
  private readonly botId: string
  private readonly token: string
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number
  private rpcSeq = 1

  constructor(opts: BotRuntimeClientOptions) {
    this.baseUrl = opts.hubUrl.replace(/\/+$/, '')
    this.botId = opts.botId
    this.token = opts.token
    this.fetchImpl = opts.fetchImpl ?? fetch
    this.timeoutMs = opts.timeoutMs ?? 15_000
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    return {
      authorization: `Bearer ${this.token}`,
      ...extra,
    }
  }

  private async requestJson<T>(method: string, path: string, body?: unknown, extraHeaders?: Record<string, string>): Promise<T> {
    const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
      method,
      headers: this.headers({
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...extraHeaders,
      }),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(this.timeoutMs),
    })
    const text = await res.text()
    let parsed: unknown = null
    if (text.trim() !== '') {
      try {
        parsed = JSON.parse(text)
      } catch {
        parsed = text
      }
    }
    if (!res.ok) {
      const obj = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : undefined
      const errObj = obj?.['error'] && typeof obj['error'] === 'object' ? (obj['error'] as Record<string, unknown>) : obj
      const code = typeof errObj?.['code'] === 'string' ? errObj['code'] : `HTTP_${res.status}`
      const msg = typeof errObj?.['message'] === 'string' ? errObj['message'] : `HTTP ${res.status} on ${method} ${path}`
      const details = errObj?.['details'] && typeof errObj['details'] === 'object'
        ? (errObj['details'] as Record<string, unknown>)
        : undefined
      throw new BotRuntimeHttpError(res.status, code, msg, details)
    }
    return parsed as T
  }

  /** Step 1 of the unified pre-turn injection protocol: fetch incremental deltas, role-scoped tool surface, and receiptId. */
  prepareInjection(req: PreTurnInjectionRequest = {}): Promise<PreTurnInjectionBundle> {
    return this.requestJson<PreTurnInjectionBundle>(
      'POST',
      `/api/v1/bots/${encodeURIComponent(this.botId)}/injection/prepare`,
      req,
    )
  }

  /** Step 2 of the unified pre-turn injection protocol: submit applied hashes/sections/tools for drift verification. */
  ackInjection(ack: InjectionAck): Promise<InjectionDriftReport> {
    return this.requestJson<InjectionDriftReport>(
      'POST',
      `/api/v1/bots/${encodeURIComponent(this.botId)}/injection/ack`,
      ack,
    )
  }

  /** Inspect recent injection receipts and drift audit results for this Bot. */
  listInjectionReceipts(limit = 20): Promise<{ receipts: unknown[] }> {
    return this.requestJson<{ receipts: unknown[] }>(
      'GET',
      `/api/v1/bots/${encodeURIComponent(this.botId)}/injection/receipts?limit=${encodeURIComponent(String(limit))}`,
    )
  }

  /** Query this Bot's declared executor capabilities and server-evaluated capability parity report. */
  getCapabilities(): Promise<{
    botId: string
    declaredCapabilities: ExecutorCapabilityDeclaration
    capabilityParity: CapabilityParityReport
  }> {
    return this.requestJson(
      'GET',
      `/api/v1/bots/${encodeURIComponent(this.botId)}/capabilities`,
    )
  }

  /** Diskless memory read (`GET /api/v1/bots/:agentId/memory`), supporting conditional ETag caching. */
  async readMemory(etag?: string): Promise<BotMemoryReadResult> {
    const res = await this.fetchImpl(`${this.baseUrl}/api/v1/bots/${encodeURIComponent(this.botId)}/memory`, {
      method: 'GET',
      headers: this.headers(etag ? { 'if-none-match': etag } : undefined),
      signal: AbortSignal.timeout(this.timeoutMs),
    })
    const respEtag = res.headers.get('etag') ?? undefined
    if (res.status === 304) {
      return { status: 'not_modified', ...(respEtag ? { etag: respEtag } : {}) }
    }
    const data = await res.json().catch(() => null) as Record<string, unknown> | null
    if (!res.ok) {
      const errObj = (data?.['error'] && typeof data['error'] === 'object' ? data['error'] : data) as Record<string, unknown> | null
      throw new BotRuntimeHttpError(
        res.status,
        typeof errObj?.['code'] === 'string' ? errObj['code'] : `HTTP_${res.status}`,
        typeof errObj?.['message'] === 'string' ? errObj['message'] : `HTTP ${res.status} on GET memory`,
        errObj?.['details'] && typeof errObj['details'] === 'object' ? (errObj['details'] as Record<string, unknown>) : undefined,
      )
    }
    return {
      status: 'ok',
      ...(respEtag ? { etag: respEtag } : {}),
      ...(data ?? {}),
    } as BotMemoryReadResult
  }

  /** Diskless memory write (`PUT /api/v1/bots/:agentId/memory`), validated by Core's single `commit()` pipeline. */
  writeMemory(input: {
    body: string
    base_revision?: number
    lang?: 'zh' | 'en'
    description?: string
    sessionId?: string
    target?: 'self' | 'shared'
  }): Promise<BotDocCommitResult> {
    return this.requestJson<BotDocCommitResult>(
      'PUT',
      `/api/v1/bots/${encodeURIComponent(this.botId)}/memory`,
      input,
    )
  }

  /** Diskless Vault document list/search (`GET /api/v1/bots/:agentId/docs`), automatically excluding sealed docs. */
  listDocs(opts: { prefix?: string; q?: string; limit?: number } = {}): Promise<unknown> {
    const qs = new URLSearchParams()
    if (opts.prefix) qs.set('prefix', opts.prefix)
    if (opts.q) qs.set('q', opts.q)
    if (opts.limit !== undefined) qs.set('limit', String(opts.limit))
    const suffix = qs.toString() ? `?${qs.toString()}` : ''
    return this.requestJson('GET', `/api/v1/bots/${encodeURIComponent(this.botId)}/docs${suffix}`)
  }

  /** Diskless Vault document read (`GET /api/v1/bots/:agentId/docs/read`). Auto-records `AGENTS.md` guide receipts. */
  readDoc(path: string, sessionId?: string): Promise<{ doc: { path: string; revision: number; body: string; [key: string]: unknown }; guideReceipt?: { hash: string } }> {
    const qs = new URLSearchParams({ path })
    if (sessionId) qs.set('sessionId', sessionId)
    return this.requestJson('GET', `/api/v1/bots/${encodeURIComponent(this.botId)}/docs/read?${qs.toString()}`)
  }

  /** Diskless Vault document commit (`POST /api/v1/bots/:agentId/docs/commit`) enforcing Batch 1 `DocWriter` scope. */
  commitDocs(input: {
    writes: Array<{ path: string; body: string; base_revision?: number }>
    sessionId?: string
    lang?: 'zh' | 'en'
    description?: string
  }): Promise<BotDocCommitResult> {
    return this.requestJson<BotDocCommitResult>(
      'POST',
      `/api/v1/bots/${encodeURIComponent(this.botId)}/docs/commit`,
      input,
    )
  }

  /** Poll & atomically claim the next wake event targeted at this Bot (`GET /api/v1/chief/wakes/next`). */
  async claimNextWake(): Promise<ClaimedWake | null> {
    const out = await this.requestJson<{ wake: ClaimedWake | null }>('GET', '/api/v1/chief/wakes/next')
    return out?.wake ?? null
  }

  /** Acknowledge completion or failure of a claimed wake (`POST /api/v1/chief/wakes/:id/ack`). */
  ackWake(wakeId: string, ok: boolean, opts: { error?: string; deferBusy?: boolean } = {}): Promise<unknown> {
    return this.requestJson(
      'POST',
      `/api/v1/chief/wakes/${encodeURIComponent(wakeId)}/ack`,
      { ok, ...(opts.error ? { error: opts.error } : {}), ...(opts.deferBusy ? { deferBusy: true } : {}) },
    )
  }

  /** List the exact role-scoped Hub MCP tools exposed to this Bot's token (`POST /api/v1/mcp`, `tools/list`). */
  async mcpListTools(): Promise<Array<{ name: string; description?: string; inputSchema?: unknown }>> {
    const out = await this.requestJson<{ result?: { tools?: Array<{ name: string; description?: string; inputSchema?: unknown }> }; error?: { code?: number; message?: string } }>(
      'POST',
      '/api/v1/mcp',
      { jsonrpc: '2.0', id: this.rpcSeq++, method: 'tools/list', params: {} },
    )
    if (out.error) {
      throw new BotRuntimeHttpError(400, String(out.error.code ?? 'E_MCP'), out.error.message ?? 'mcp tools/list failed')
    }
    return out.result?.tools ?? []
  }

  /** Invoke one role-scoped Hub MCP tool (`POST /api/v1/mcp`, `tools/call`). */
  async mcpCallTool<T = unknown>(name: string, args: Record<string, unknown> = {}): Promise<{ raw: unknown; parsed?: T; isError?: boolean }> {
    const out = await this.requestJson<{
      result?: { content?: Array<{ type?: string; text?: string }>; isError?: boolean; structuredContent?: T }
      error?: { code?: number; message?: string }
    }>(
      'POST',
      '/api/v1/mcp',
      { jsonrpc: '2.0', id: this.rpcSeq++, method: 'tools/call', params: { name, arguments: args } },
    )
    if (out.error) {
      throw new BotRuntimeHttpError(400, String(out.error.code ?? 'E_MCP'), out.error.message ?? `mcp tools/call ${name} failed`)
    }
    const textBlock = out.result?.content?.find((c) => c.type === 'text' && typeof c.text === 'string')?.text
    let parsed: T | undefined = out.result?.structuredContent
    if (parsed === undefined && typeof textBlock === 'string') {
      try {
        parsed = JSON.parse(textBlock) as T
      } catch {
        /* plain text output */
      }
    }
    return {
      raw: out.result,
      ...(parsed !== undefined ? { parsed } : {}),
      ...(out.result?.isError !== undefined ? { isError: out.result.isError } : {}),
    }
  }
}

/** Build a truthful `DeliverResult.injectionAck` for a DeviceNode executor given live MCP verification or declared capability. */
export function buildNodeInjectionAck(
  envelope: NonNullable<DeliverParams['contextEnvelope']>,
  opts: {
    mcpServersSupported: boolean
    mountedTools?: readonly string[] | undefined
    mountedMemoryTools?: readonly string[] | undefined
    probedNativeTools?: readonly string[] | undefined
    mcpServerStatuses?: readonly { name: string; status: string; error?: string | undefined; toolCount?: number | undefined }[] | undefined
    isolated?: boolean | undefined
    liveVerified?: boolean | undefined
  },
): NonNullable<import('@anywhereai/protocol').DeliverResult['injectionAck']> {
  const appliedSections = envelope.sections
    .map((s) => s.kind)
    .filter((k) => k !== 'contract')
  const mountedTools = opts.mountedTools !== undefined
    ? [...opts.mountedTools]
    : (opts.mcpServersSupported && Array.isArray(envelope.expectedTools) ? [...envelope.expectedTools] : [])
  const probedNativeTools = Array.isArray(opts.probedNativeTools)
    ? [...new Set(opts.probedNativeTools.map((t) => t.trim()).filter(Boolean))]
    : undefined
  return {
    receiptId: envelope.receiptId,
    appliedBundleHash: envelope.bundleHash,
    appliedContractHash: envelope.contractHash,
    appliedSections,
    mountedTools,
    ...(opts.mountedMemoryTools !== undefined ? { mountedMemoryTools: [...opts.mountedMemoryTools] } : {}),
    ...(probedNativeTools && probedNativeTools.length > 0 ? { probedNativeTools } : {}),
    ...(opts.mcpServerStatuses !== undefined
      ? {
          mcpServerStatuses: opts.mcpServerStatuses.map((s) => ({
            name: s.name,
            status: s.status,
            ...(s.error ? { error: s.error } : {}),
            ...(s.toolCount !== undefined ? { toolCount: s.toolCount } : {}),
          })),
        }
      : {}),
    ...(opts.isolated !== undefined ? { isolated: opts.isolated } : {}),
    ...(opts.liveVerified !== undefined ? { liveVerified: opts.liveVerified } : {}),
  }
}
