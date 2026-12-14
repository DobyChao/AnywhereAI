/**
 * SSRF-guarded server-side LLM gateway discovery & connectivity verification for Chief Model configuration.
 * Enables Web and Mobile clients to list models, test API keys, and detect `wireApi` over HTTPS against the Hub
 * without depending on Electron's local `window.aaSetup` bridge.
 */
import { ProtocolError } from '@anywhereai/protocol'
import { createSsrfGuardedFetch, McpSsrfError } from '../mcp/ssrf.ts'
import {
  normalizeInputModalities,
  normalizeUrl,
  type ChiefModelInputModality,
  type ChiefModelProtocol,
  type ChiefWireApi,
} from './model-config.ts'

const ANTHROPIC_VERSION = '2023-06-01'
const DEFAULT_MAX_MODELS = 200
const MAX_PAGES = 6
const MAX_ERROR_BODY_BYTES = 8 * 1024
const MAX_ERROR_DETAIL_CHARS = 280
const PROBE_MAX_TOKENS = 64
const PROBE_RETRY_MAX_TOKENS = 1024
const QUOTA_ERROR_CODES = new Set(['1113', '1309', 'insufficient_quota', 'billing_not_active', 'quota_exceeded'])
const MODEL_NOT_ALLOWED_CODES = new Set(['1211', '1311', 'model_not_found'])

export interface GatewayModelItem {
  id: string
  name?: string
  input?: ChiefModelInputModality[]
}

export interface ListHubModelsResult {
  models: GatewayModelItem[]
  source: 'gateway'
  endpoint: string
}

export interface VerifyHubModelResult {
  ok: true
  latencyMs: number
  wireApi: ChiefWireApi
  effectiveUrl: string
}

function hasVersionedOrCompatPath(bareUrl: string): boolean {
  try {
    const pathname = new URL(bareUrl).pathname.replace(/\/+$/, '')
    return /\/v\d+(?:alpha\d*|beta\d*)?$/i.test(pathname) || /\/openai$/i.test(pathname)
  } catch {
    return false
  }
}

function buildModelListCandidates(rawUrl: string, protocol: ChiefModelProtocol): string[] {
  const bare = normalizeUrl(rawUrl, protocol)
  if (!bare) return []
  const out: string[] = []
  const push = (u: string) => {
    if (u && !out.includes(u)) out.push(u)
  }
  if (protocol === 'anthropic') {
    if (/\/v1$/i.test(bare)) {
      push(`${bare}/models`)
    } else if (hasVersionedOrCompatPath(bare)) {
      push(`${bare}/models`)
      push(`${bare}/v1/models`)
    } else {
      push(`${bare}/v1/models`)
      push(`${bare}/models`)
    }
    return out
  }
  if (hasVersionedOrCompatPath(bare)) {
    push(`${bare}/models`)
  } else {
    push(`${bare}/v1/models`)
    push(`${bare}/models`)
  }
  return out
}

function buildAuthHeaderVariants(protocol: ChiefModelProtocol, key: string): Record<string, string>[] {
  if (protocol === 'anthropic') {
    return [
      { accept: 'application/json', 'x-api-key': key, 'anthropic-version': ANTHROPIC_VERSION },
      { accept: 'application/json', authorization: `Bearer ${key}`, 'anthropic-version': ANTHROPIC_VERSION },
    ]
  }
  return [{ accept: 'application/json', authorization: `Bearer ${key}` }]
}

function extractGatewayInputModalities(rec: Record<string, unknown>): ChiefModelInputModality[] | undefined {
  const arch = rec['architecture'] && typeof rec['architecture'] === 'object' ? (rec['architecture'] as Record<string, unknown>) : undefined
  const caps = rec['capabilities'] && typeof rec['capabilities'] === 'object' ? (rec['capabilities'] as Record<string, unknown>) : undefined
  const modelInfo = rec['model_info'] && typeof rec['model_info'] === 'object' ? (rec['model_info'] as Record<string, unknown>) : undefined

  const arrayCandidates = [
    rec['input_modalities'],
    rec['inputModalities'],
    arch?.['input_modalities'],
    arch?.['inputModalities'],
    caps?.['input_modalities'],
    caps?.['inputModalities'],
    caps?.['modalities'],
    rec['modalities'],
    modelInfo?.['input_modalities'],
  ]
  for (const raw of arrayCandidates) {
    const parsed = normalizeInputModalities(raw)
    if (parsed) return parsed
  }

  // OpenRouter-style `architecture.modality: "text+image->text"`
  if (typeof arch?.['modality'] === 'string' && arch['modality'].trim() !== '') {
    const inputSide = arch['modality'].split('->')[0] ?? ''
    const tokens = inputSide.split(/[+,\s/]+/).map((s) => s.trim().toLowerCase()).filter(Boolean)
    const parsed = normalizeInputModalities(tokens)
    if (parsed) return parsed
  }

  const visionFlags = [
    caps?.['vision'],
    caps?.['image'],
    caps?.['images'],
    caps?.['image_input'],
    caps?.['multimodal'],
    rec['vision'],
    rec['supports_vision'],
    rec['supportsVision'],
    rec['supports_image_input'],
    rec['supportsImageInput'],
    rec['supports_images'],
    rec['multimodal'],
    modelInfo?.['supports_vision'],
    modelInfo?.['supports_image_input'],
  ]
  if (visionFlags.some((v) => v === true)) {
    return ['text', 'image']
  }
  return undefined
}

function parseGatewayModelRows(
  body: unknown,
  seen: Set<string>,
  out: GatewayModelItem[],
  maxModels: number,
): boolean {
  if (!body || typeof body !== 'object') return false
  const obj = body as Record<string, unknown>
  const rows = Array.isArray(obj['data'])
    ? obj['data']
    : Array.isArray(obj['models'])
      ? obj['models']
      : Array.isArray(body)
        ? body
        : null
  if (!rows) return false
  for (const row of rows) {
    if (out.length >= maxModels) break
    if (typeof row === 'string') {
      const id = row.trim()
      if (id && !seen.has(id)) {
        seen.add(id)
        out.push({ id })
      }
      continue
    }
    if (!row || typeof row !== 'object') continue
    const rec = row as Record<string, unknown>
    const rawId = typeof rec['id'] === 'string'
      ? rec['id']
      : typeof rec['name'] === 'string'
        ? rec['name'].replace(/^models\//, '')
        : ''
    const id = rawId.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    const displayName = typeof rec['display_name'] === 'string'
      ? rec['display_name'].trim()
      : typeof rec['displayName'] === 'string'
        ? rec['displayName'].trim()
        : undefined
    const input = extractGatewayInputModalities(rec)
    out.push({
      id,
      ...(displayName && displayName !== id ? { name: displayName } : {}),
      ...(input ? { input } : {}),
    })
  }
  return true
}

function resolveNextPageUrl(endpoint: string, body: unknown): string | null {
  if (!body || typeof body !== 'object') return null
  const obj = body as Record<string, unknown>
  let base: URL
  try {
    base = new URL(endpoint)
  } catch {
    return null
  }
  if (obj['has_more'] === true) {
    const cursor = typeof obj['last_id'] === 'string' && obj['last_id'].trim()
      ? obj['last_id'].trim()
      : typeof obj['next_cursor'] === 'string' && obj['next_cursor'].trim()
        ? obj['next_cursor'].trim()
        : null
    if (cursor) {
      const next = new URL(base.href)
      next.searchParams.set('after_id', cursor)
      return next.href
    }
  }
  if (typeof obj['nextPageToken'] === 'string' && obj['nextPageToken'].trim()) {
    const next = new URL(base.href)
    next.searchParams.set('pageToken', obj['nextPageToken'].trim())
    return next.href
  }
  if (typeof obj['next_page'] === 'string' && obj['next_page'].trim()) {
    try {
      const next = new URL(obj['next_page'].trim(), base)
      if (next.origin === base.origin) return next.href
    } catch {
      return null
    }
  }
  return null
}

function toGatewayFetch(opts?: {
  fetchFn?: typeof fetch
  timeoutMs?: number
  allowPrivateIp?: boolean
  allowInsecureHttp?: boolean
}): typeof fetch {
  if (opts?.fetchFn) return opts.fetchFn
  const allowPrivateIp = opts?.allowPrivateIp ?? process.env['AA_ALLOW_PRIVATE_MODEL_GATEWAY'] === '1'
  return createSsrfGuardedFetch({
    allowRedirects: false,
    allowPrivateIp,
    allowInsecureHttp: opts?.allowInsecureHttp === true,
    timeoutMs: opts?.timeoutMs ?? 12_000,
    maxBytes: 2 * 1024 * 1024,
  })
}

function rethrowIfSsrfRefused(err: unknown): void {
  if (err instanceof McpSsrfError) {
    if (err.code === 'insecure') {
      throw new ProtocolError('E_VALIDATION', `Model gateway URL blocked by security policy (${err.code})`, {
        reason: err.code,
        gatewayError: 'E_HTTPS_REQUIRED',
      })
    }
    if (err.code === 'private_endpoint' || err.code === 'embedded_credentials' || err.code === 'redirect_origin') {
      throw new ProtocolError('E_VALIDATION', `Model gateway URL blocked by security policy (${err.code})`, {
        reason: err.code,
      })
    }
  }
}

interface UpstreamErrorInfo {
  status: number
  upstreamCode: string
  upstreamMessage: string
  detail: string
}

function sanitizeErrorSnippet(raw: unknown, apiKey: string): string {
  let s = String(raw ?? '').replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim()
  if (!s) return ''
  if (apiKey && apiKey.length >= 6) {
    s = s.split(apiKey).join('[redacted]')
  }
  if (/^<!doctype\s+html|^<html\b/i.test(s)) return ''
  return s.length > MAX_ERROR_DETAIL_CHARS ? `${s.slice(0, MAX_ERROR_DETAIL_CHARS - 1)}…` : s
}

function isJsonAuthEnvelope(body: unknown): boolean {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false
  const rec = body as Record<string, unknown>
  const errRec = rec['error'] && typeof rec['error'] === 'object' ? (rec['error'] as Record<string, unknown>) : undefined
  const rawCode = rec['code'] ?? rec['status'] ?? errRec?.['code'] ?? errRec?.['status']
  const codeNum = typeof rawCode === 'number' ? rawCode : (typeof rawCode === 'string' ? Number(rawCode.trim()) : NaN)
  if (codeNum === 401 || codeNum === 403) return true
  if (
    rec['success'] === false
    && typeof rec['msg'] === 'string'
    && /(令牌|token|api.?key|unauthorized|auth|权限|过期|无效)/i.test(rec['msg'])
  ) {
    return true
  }
  return false
}

function extractEnvelopeDetail(body: unknown, status: number, apiKey: string): string {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return ''
  const rec = body as Record<string, unknown>
  const errRec = rec['error'] && typeof rec['error'] === 'object' ? (rec['error'] as Record<string, unknown>) : undefined
  const rawCode = errRec?.['code'] ?? rec['code'] ?? errRec?.['type'] ?? ''
  const upstreamCode = (typeof rawCode === 'string' || typeof rawCode === 'number') ? String(rawCode).trim() : ''
  const rawMsg =
    (typeof errRec?.['message'] === 'string' && errRec['message'])
    || (typeof rec['error'] === 'string' && rec['error'])
    || (typeof rec['message'] === 'string' && rec['message'])
    || (typeof rec['msg'] === 'string' && rec['msg'])
    || (typeof rec['detail'] === 'string' && rec['detail'])
    || ''
  const upstreamMessage = sanitizeErrorSnippet(rawMsg, apiKey)
  const codePart = upstreamCode && upstreamCode !== String(status) ? ` (${upstreamCode})` : ''
  if (upstreamMessage) return status ? `HTTP ${status}${codePart}: ${upstreamMessage}` : upstreamMessage
  return status ? `HTTP ${status}${codePart}` : ''
}

async function readUpstreamErrorInfo(res: Response, apiKey: string): Promise<UpstreamErrorInfo> {
  const status = typeof res.status === 'number' ? res.status : 0
  let text = ''
  try {
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader()
      const chunks: Uint8Array[] = []
      let total = 0
      try {
        while (total < MAX_ERROR_BODY_BYTES) {
          const { value, done } = await reader.read()
          if (done) break
          if (value) {
            const slice = total + value.byteLength > MAX_ERROR_BODY_BYTES
              ? value.subarray(0, MAX_ERROR_BODY_BYTES - total)
              : value
            chunks.push(slice)
            total += slice.byteLength
            if (total >= MAX_ERROR_BODY_BYTES) break
          }
        }
      } finally {
        await reader.cancel().catch(() => {})
      }
      if (chunks.length > 0) {
        text = Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString('utf8')
      }
    } else if (typeof res.text === 'function') {
      text = await res.text()
    } else {
      await res.body?.cancel?.().catch(() => {})
    }
  } catch {
    await res.body?.cancel?.().catch(() => {})
  }

  let upstreamCode = ''
  let upstreamMessage = ''
  const trimmed = text.trim()
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>
        const errRec = rec['error'] && typeof rec['error'] === 'object' ? (rec['error'] as Record<string, unknown>) : undefined
        const rawCode = errRec?.['code'] ?? rec['code'] ?? errRec?.['type'] ?? ''
        if (typeof rawCode === 'string' || typeof rawCode === 'number') {
          upstreamCode = String(rawCode).trim()
        }
        const rawMsg =
          (typeof errRec?.['message'] === 'string' && errRec['message'])
          || (typeof rec['error'] === 'string' && rec['error'])
          || (typeof rec['message'] === 'string' && rec['message'])
          || (typeof rec['msg'] === 'string' && rec['msg'])
          || (typeof rec['detail'] === 'string' && rec['detail'])
          || ''
        upstreamMessage = sanitizeErrorSnippet(rawMsg, apiKey)
      }
    } catch {
      upstreamMessage = sanitizeErrorSnippet(trimmed, apiKey)
    }
  } else {
    upstreamMessage = sanitizeErrorSnippet(trimmed, apiKey)
  }

  const codePart = upstreamCode && upstreamCode !== String(status) ? ` (${upstreamCode})` : ''
  const detail = upstreamMessage
    ? `HTTP ${status}${codePart}: ${upstreamMessage}`
    : (status ? `HTTP ${status}${codePart}` : '')

  return { status, upstreamCode, upstreamMessage, detail }
}

function classifyGatewayHttpError(info: UpstreamErrorInfo): string {
  const status = info.status || 0
  const codeLow = info.upstreamCode.trim().toLowerCase()
  const msg = info.upstreamMessage
  if (status === 401 || status === 403) return 'E_MODEL_AUTH'
  if (status === 402 || QUOTA_ERROR_CODES.has(codeLow)) return 'E_MODEL_QUOTA'
  if (/(余额不足|欠费|资源包|套餐已到期|额度已用完|insufficient[_\s-]*(?:balance|quota|credit)|exceeded your current quota|billing|credit balance is too low)/i.test(msg)) {
    return 'E_MODEL_QUOTA'
  }
  if (MODEL_NOT_ALLOWED_CODES.has(codeLow) || /(暂未开放.*权限|模型不存在|model[_\s-]*not[_\s-]*found|unsupported model|not supported for)/i.test(msg)) {
    return 'E_MODEL_REJECTED'
  }
  if (status === 429) return 'E_MODEL_RATE_LIMIT'
  if (status >= 500 && status <= 599) return 'E_MODEL_UPSTREAM'
  return 'E_MODEL_REJECTED'
}

function shouldRetryLargerMaxTokens(msg: string): boolean {
  if (!msg) return false
  if (/max_completion_tokens|unsupported[_\s-]*parameter/i.test(msg)) return false
  return /(max_tokens|thinking|budget|token|output)/i.test(msg)
}

function gatewayProtocolError(code: string, fallbackSummary: string, status?: number, upstreamDetail?: string): ProtocolError {
  const msg = upstreamDetail ? `${code}: ${upstreamDetail}` : `${code}: ${fallbackSummary}`
  return new ProtocolError('E_VALIDATION', msg, {
    gatewayError: code,
    ...(typeof status === 'number' && status > 0 ? { status } : {}),
    ...(upstreamDetail ? { upstreamDetail } : {}),
  })
}

export async function listHubGatewayModels(input: {
  protocol: ChiefModelProtocol
  baseUrl: string
  apiKey: string
  fetchFn?: typeof fetch
  timeoutMs?: number
  allowPrivateIp?: boolean
  allowInsecureHttp?: boolean
}): Promise<ListHubModelsResult> {
  const candidates = buildModelListCandidates(input.baseUrl, input.protocol)
  if (candidates.length === 0) {
    throw new ProtocolError('E_VALIDATION', 'Invalid model gateway URL')
  }
  const fetchImpl = toGatewayFetch({
    ...(input.fetchFn ? { fetchFn: input.fetchFn } : {}),
    ...(input.timeoutMs ? { timeoutMs: input.timeoutMs } : {}),
    ...(input.allowPrivateIp !== undefined ? { allowPrivateIp: input.allowPrivateIp } : {}),
    ...(input.allowInsecureHttp === true ? { allowInsecureHttp: true } : {}),
  })
  const headerVariants = buildAuthHeaderVariants(input.protocol, input.apiKey)
  let sawAuth = false
  let authDetail = ''
  let sawReachable = false

  for (const endpoint of candidates) {
    for (const headers of headerVariants) {
      let res: Response
      try {
        res = await fetchImpl(endpoint, { method: 'GET', headers, redirect: 'error' })
      } catch (err) {
        rethrowIfSsrfRefused(err)
        break
      }
      sawReachable = true
      if (res.status === 401 || res.status === 403) {
        sawAuth = true
        const info = await readUpstreamErrorInfo(res, input.apiKey)
        if (info.detail && !authDetail) authDetail = info.detail
        continue
      }
      if (!res.ok) {
        await res.body?.cancel?.().catch(() => {})
        break
      }
      let body: unknown
      try {
        body = await res.json()
      } catch {
        break
      }
      const seen = new Set<string>()
      const models: GatewayModelItem[] = []
      if (!parseGatewayModelRows(body, seen, models, DEFAULT_MAX_MODELS)) {
        if (isJsonAuthEnvelope(body)) {
          sawAuth = true
          const d = extractEnvelopeDetail(body, res.status, input.apiKey)
          if (d && !authDetail) authDetail = d
          continue
        }
        break
      }

      const visited = new Set<string>([endpoint])
      let page = 1
      let curBody = body
      while (page < MAX_PAGES && models.length < DEFAULT_MAX_MODELS) {
        const nextUrl = resolveNextPageUrl(endpoint, curBody)
        if (!nextUrl || visited.has(nextUrl)) break
        visited.add(nextUrl)
        page += 1
        let nextRes: Response
        try {
          nextRes = await fetchImpl(nextUrl, { method: 'GET', headers, redirect: 'error' })
        } catch (err) {
          rethrowIfSsrfRefused(err)
          break
        }
        if (!nextRes.ok) {
          await nextRes.body?.cancel?.().catch(() => {})
          break
        }
        let nextJson: unknown
        try {
          nextJson = await nextRes.json()
        } catch {
          break
        }
        const before = models.length
        if (!parseGatewayModelRows(nextJson, seen, models, DEFAULT_MAX_MODELS)) break
        if (models.length === before) break
        curBody = nextJson
      }

      if (models.length > 0) {
        return { models, source: 'gateway', endpoint }
      }
      break
    }
  }

  if (sawAuth) throw gatewayProtocolError('E_MODEL_AUTH', 'API key rejected by gateway', 401, authDetail || undefined)
  if (!sawReachable) throw new ProtocolError('E_VALIDATION', 'E_MODEL_UNREACHABLE: Could not reach model gateway', { gatewayError: 'E_MODEL_UNREACHABLE' })
  throw new ProtocolError('E_VALIDATION', 'E_MODELS_UNSUPPORTED: Gateway does not expose a model list endpoint', { gatewayError: 'E_MODELS_UNSUPPORTED' })
}

export async function verifyHubGatewayModel(input: {
  protocol: ChiefModelProtocol
  baseUrl: string
  apiKey: string
  model: string
  fetchFn?: typeof fetch
  timeoutMs?: number
  allowPrivateIp?: boolean
  allowInsecureHttp?: boolean
}): Promise<VerifyHubModelResult> {
  const bareUrl = normalizeUrl(input.baseUrl, input.protocol)
  const model = input.model.trim()
  if (!bareUrl || !model) {
    throw new ProtocolError('E_VALIDATION', 'baseUrl and model are required')
  }
  const fetchImpl = toGatewayFetch({
    ...(input.fetchFn ? { fetchFn: input.fetchFn } : {}),
    ...(input.timeoutMs ? { timeoutMs: input.timeoutMs } : {}),
    ...(input.allowPrivateIp !== undefined ? { allowPrivateIp: input.allowPrivateIp } : {}),
    ...(input.allowInsecureHttp === true ? { allowInsecureHttp: true } : {}),
  })
  const startedAt = Date.now()

  if (input.protocol === 'anthropic') {
    const endpointCandidates: { endpoint: string; effectiveUrl: string }[] = []
    if (/\/v1$/i.test(bareUrl)) {
      const canonical = bareUrl.replace(/\/v1$/i, '').replace(/\/+$/, '') || bareUrl
      endpointCandidates.push({ endpoint: `${bareUrl}/messages`, effectiveUrl: canonical })
    } else if (hasVersionedOrCompatPath(bareUrl)) {
      endpointCandidates.push(
        { endpoint: `${bareUrl}/messages`, effectiveUrl: bareUrl },
        { endpoint: `${bareUrl}/v1/messages`, effectiveUrl: bareUrl },
      )
    } else {
      endpointCandidates.push(
        { endpoint: `${bareUrl}/v1/messages`, effectiveUrl: bareUrl },
        { endpoint: `${bareUrl}/messages`, effectiveUrl: bareUrl },
      )
    }
    const headerVariants = [
      { 'content-type': 'application/json', 'x-api-key': input.apiKey, 'anthropic-version': ANTHROPIC_VERSION },
      { 'content-type': 'application/json', authorization: `Bearer ${input.apiKey}`, 'anthropic-version': ANTHROPIC_VERSION },
    ]
    let lastCode = 'E_MODEL_REJECTED'
    let lastDetail = ''
    let lastStatus = 0
    for (let cIdx = 0; cIdx < endpointCandidates.length; cIdx++) {
      const cand = endpointCandidates[cIdx]!
      let sawAuth = false
      let authDetail = ''
      let authStatus = 401
      let fallbackToNext = false
      for (const headers of headerVariants) {
        const bodiesToTry: Record<string, unknown>[] = [
          { model, max_tokens: PROBE_MAX_TOKENS, messages: [{ role: 'user', content: 'Reply OK' }] },
        ]
        let switchHeader = false
        for (let bIdx = 0; bIdx < bodiesToTry.length; bIdx++) {
          let res: Response
          try {
            res = await fetchImpl(cand.endpoint, {
              method: 'POST',
              headers,
              body: JSON.stringify(bodiesToTry[bIdx]),
              redirect: 'error',
            })
          } catch (err) {
            rethrowIfSsrfRefused(err)
            lastCode = 'E_MODEL_UNREACHABLE'
            fallbackToNext = true
            break
          }
          if (res.status === 401 || res.status === 403) {
            sawAuth = true
            const info = await readUpstreamErrorInfo(res, input.apiKey)
            if (info.detail && !authDetail) {
              authDetail = info.detail
              authStatus = info.status
            }
            switchHeader = true
            break
          }
          if (res.status === 404 || res.status === 405) {
            const info = await readUpstreamErrorInfo(res, input.apiKey)
            if (!lastDetail || res.status === 405) {
              lastCode = 'E_MODEL_REJECTED'
              lastDetail = info.detail
              lastStatus = info.status
            }
            fallbackToNext = true
            break
          }
          if (!res.ok) {
            const info = await readUpstreamErrorInfo(res, input.apiKey)
            if (res.status === 400 && bIdx === 0 && shouldRetryLargerMaxTokens(info.upstreamMessage)) {
              bodiesToTry.push({
                model,
                max_tokens: PROBE_RETRY_MAX_TOKENS,
                messages: [{ role: 'user', content: 'Reply OK' }],
              })
              continue
            }
            const code = classifyGatewayHttpError(info)
            throw gatewayProtocolError(code, 'Model rejected by gateway', info.status, info.detail || undefined)
          }
          let j: Record<string, unknown>
          try {
            j = (await res.json()) as Record<string, unknown>
          } catch {
            const ct = String(res.headers?.get?.('content-type') || '').toLowerCase()
            if (!ct.includes('json') && cIdx < endpointCandidates.length - 1) {
              lastCode = 'E_MODEL_RESPONSE'
              fallbackToNext = true
              break
            }
            throw gatewayProtocolError('E_MODEL_RESPONSE', 'Unexpected non-JSON response', res.status)
          }
          if (!Array.isArray(j?.['content'])) {
            if (isJsonAuthEnvelope(j)) {
              sawAuth = true
              const d = extractEnvelopeDetail(j, res.status, input.apiKey)
              if (d && !authDetail) authDetail = d
              switchHeader = true
              break
            }
            if (cIdx > 0 && lastStatus === 405 && lastDetail && j?.['success'] === false && /404|not.?found/i.test(String(j?.['msg'] ?? ''))) {
              throw gatewayProtocolError(lastCode, 'Failed to verify model', lastStatus, lastDetail)
            }
            throw gatewayProtocolError('E_MODEL_RESPONSE', 'Unexpected Anthropic payload', res.status, extractEnvelopeDetail(j, res.status, input.apiKey) || undefined)
          }
          return {
            ok: true,
            latencyMs: Math.max(1, Date.now() - startedAt),
            wireApi: 'anthropic-messages',
            effectiveUrl: cand.effectiveUrl,
          }
        }
        if (switchHeader) continue
        if (fallbackToNext) break
      }
      if (sawAuth) {
        throw gatewayProtocolError('E_MODEL_AUTH', 'API key rejected by gateway', authStatus, authDetail || undefined)
      }
      if (!fallbackToNext) break
    }
    throw gatewayProtocolError(lastCode, 'Failed to verify model', lastStatus || undefined, lastDetail || undefined)
  }

  // OpenAI & OpenAI-compatible gateways
  const preferResponses = /^https:\/\/api\.openai\.com(\/|$)/i.test(bareUrl)
  const baseCandidates = [bareUrl]
  if (!hasVersionedOrCompatPath(bareUrl)) {
    baseCandidates.push(`${bareUrl}/v1`)
  }
  interface Attempt {
    wireApi: ChiefWireApi
    path: string
    body: Record<string, unknown>
    retryOn400Body?: Record<string, unknown>
    retryLargerMaxTokensBody?: Record<string, unknown>
    ok: (j: Record<string, unknown>) => boolean
  }
  const chatAttempts: Attempt[] = [
    {
      wireApi: 'openai-completions',
      path: '/chat/completions',
      body: { model, max_tokens: PROBE_MAX_TOKENS, messages: [{ role: 'user', content: 'Reply OK' }] },
      retryOn400Body: { model, max_completion_tokens: PROBE_MAX_TOKENS, messages: [{ role: 'user', content: 'Reply OK' }] },
      retryLargerMaxTokensBody: { model, max_tokens: PROBE_RETRY_MAX_TOKENS, messages: [{ role: 'user', content: 'Reply OK' }] },
      ok: (j) => Array.isArray(j['choices']),
    },
  ]
  const responseAttempts: Attempt[] = [
    {
      wireApi: 'openai-responses',
      path: '/responses',
      body: { model, input: 'Reply OK', max_output_tokens: PROBE_MAX_TOKENS },
      ok: (j) => j['object'] === 'response' || Array.isArray(j['output']),
    },
  ]
  const protocolAttempts = preferResponses ? [...responseAttempts, ...chatAttempts] : [...chatAttempts, ...responseAttempts]

  let lastCode = 'E_MODEL_REJECTED'
  let lastDetail = ''
  let lastStatus = 0
  for (const baseCandidate of baseCandidates) {
    let anyEndpointExisted = false
    let realCode = ''
    let realDetail = ''
    let realStatus = 0
    for (const att of protocolAttempts) {
      const endpoint = `${baseCandidate}${att.path}`
      const bodies = [att.body]
      for (let bIdx = 0; bIdx < bodies.length; bIdx++) {
        let res: Response
        try {
          res = await fetchImpl(endpoint, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${input.apiKey}`,
            },
            body: JSON.stringify(bodies[bIdx]),
            redirect: 'error',
          })
        } catch (err) {
          rethrowIfSsrfRefused(err)
          lastCode = 'E_MODEL_UNREACHABLE'
          break
        }
        if (res.status === 401 || res.status === 403) {
          const info = await readUpstreamErrorInfo(res, input.apiKey)
          throw gatewayProtocolError('E_MODEL_AUTH', 'API key rejected by gateway', info.status, info.detail || undefined)
        }
        if (res.status === 400 && bIdx === 0 && (att.retryOn400Body || att.retryLargerMaxTokensBody)) {
          anyEndpointExisted = true
          const info = await readUpstreamErrorInfo(res, input.apiKey)
          const classified = classifyGatewayHttpError(info)
          const codeLow = info.upstreamCode.trim().toLowerCase()
          if (classified === 'E_MODEL_QUOTA' || MODEL_NOT_ALLOWED_CODES.has(codeLow)) {
            throw gatewayProtocolError(classified, 'Model rejected by gateway', info.status, info.detail || undefined)
          }
          if (!realCode) {
            realCode = classified
            realDetail = info.detail
            realStatus = info.status
          }
          if (att.retryLargerMaxTokensBody && shouldRetryLargerMaxTokens(info.upstreamMessage)) {
            bodies.push(att.retryLargerMaxTokensBody)
            if (att.retryOn400Body) bodies.push(att.retryOn400Body)
          } else if (att.retryOn400Body) {
            bodies.push(att.retryOn400Body)
          }
          continue
        }
        if (!res.ok) {
          const info = await readUpstreamErrorInfo(res, input.apiKey)
          const classified = classifyGatewayHttpError(info)
          if (res.status !== 404 && res.status !== 405) {
            anyEndpointExisted = true
            if (classified === 'E_MODEL_QUOTA' || classified === 'E_MODEL_RATE_LIMIT' || classified === 'E_MODEL_UPSTREAM') {
              throw gatewayProtocolError(classified, 'Model rejected by gateway', info.status, info.detail || undefined)
            }
            const prevWasParamHint = /max_tokens|max_completion_tokens|unsupported[_\s-]*parameter/i.test(realDetail)
            const curIsParamHint = /max_completion_tokens|unsupported[_\s-]*parameter/i.test(info.upstreamMessage)
            if (!realCode || realStatus === 404 || realStatus === 405 || !realDetail || (prevWasParamHint && !curIsParamHint && info.detail)) {
              realCode = classified
              realDetail = info.detail
              realStatus = info.status
            }
          }
          if (!realCode) {
            lastCode = classified
            if (info.detail && !lastDetail) {
              lastDetail = info.detail
              lastStatus = info.status
            }
          }
          break
        }
        let j: Record<string, unknown>
        try {
          j = (await res.json()) as Record<string, unknown>
        } catch {
          const ct = String(res.headers?.get?.('content-type') || '').toLowerCase()
          if (ct.includes('json')) anyEndpointExisted = true
          if (!realCode) lastCode = 'E_MODEL_RESPONSE'
          break
        }
        if (att.ok(j)) {
          return {
            ok: true,
            latencyMs: Math.max(1, Date.now() - startedAt),
            wireApi: att.wireApi,
            effectiveUrl: baseCandidate,
          }
        }
        anyEndpointExisted = true
        if (!realCode) {
          realCode = 'E_MODEL_RESPONSE'
          realDetail = extractEnvelopeDetail(j, res.status, input.apiKey)
          realStatus = res.status
        }
        break
      }
    }
    if (realCode) {
      lastCode = realCode
      lastDetail = realDetail
      lastStatus = realStatus
    }
    if (anyEndpointExisted) break
  }

  throw gatewayProtocolError(lastCode, 'Failed to verify model', lastStatus || undefined, lastDetail || undefined)
}
