/**
 * Feishu / Lark official Open Platform cloud connector (zero external dependencies).
 * Supports:
 * - Tenant app token (`app_id` + `app_secret`) with Feishu (`open.feishu.cn`) and Lark (`open.larksuite.com`)
 * - Chat catalog discovery (`GET /open-apis/im/v1/chats`)
 * - Incremental message pull (`GET /open-apis/im/v1/messages`) per enabled chat
 * - Real-time official WebSocket long-connection (`/callback/ws/endpoint`) with minimal protobuf Frame codec
 * - Optional `userAccessToken` for reading personal chats when user OAuth is supplied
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

// ── Minimal protobuf Frame codec for Feishu WebSocket long-connection (larksuite/oapi-sdk-go v3) ────
export interface FeishuWsFrame {
  seqId: bigint
  logId: bigint
  service: number
  method: number // 0 = control (ping/pong), 1 = data (event/card)
  headers: Array<[string, string]>
  payloadEncoding?: string
  payloadType?: string
  payload: Uint8Array
  logIdNew?: string
}

function writeVarint(out: number[], value: bigint): void {
  let v = value < 0n ? BigInt.asUintN(64, value) : value
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n))
    v >>= 7n
  }
  out.push(Number(v))
}

function readVarint(buf: Uint8Array, pos: { i: number }): bigint | null {
  let res = 0n
  let shift = 0n
  while (pos.i < buf.length && shift <= 63n) {
    const b = buf[pos.i++]!
    res |= BigInt(b & 0x7f) << shift
    if ((b & 0x80) === 0) return res
    shift += 7n
  }
  return null
}

function writeTag(out: number[], field: number, wire: number): void {
  writeVarint(out, BigInt((field << 3) | wire))
}

function writeLenDelim(out: number[], bytes: Uint8Array): void {
  writeVarint(out, BigInt(bytes.length))
  for (let i = 0; i < bytes.length; i++) out.push(bytes[i]!)
}

function encodeHeader(key: string, value: string): Uint8Array {
  const out: number[] = []
  const k = Buffer.from(key, 'utf8')
  const v = Buffer.from(value, 'utf8')
  writeTag(out, 1, 2)
  writeLenDelim(out, k)
  writeTag(out, 2, 2)
  writeLenDelim(out, v)
  return new Uint8Array(out)
}

function decodeHeader(buf: Uint8Array): [string, string] {
  let key = ''
  let value = ''
  const pos = { i: 0 }
  while (pos.i < buf.length) {
    const tag = readVarint(buf, pos)
    if (tag === null) break
    const field = Number(tag >> 3n)
    const wire = Number(tag & 7n)
    if (wire !== 2) break
    const len = Number(readVarint(buf, pos) ?? 0n)
    if (pos.i + len > buf.length) break
    const slice = buf.subarray(pos.i, pos.i + len)
    pos.i += len
    if (field === 1) key = Buffer.from(slice).toString('utf8')
    else if (field === 2) value = Buffer.from(slice).toString('utf8')
  }
  return [key, value]
}

export function encodeFeishuFrame(f: FeishuWsFrame): Uint8Array {
  const out: number[] = []
  writeTag(out, 1, 0)
  writeVarint(out, f.seqId)
  writeTag(out, 2, 0)
  writeVarint(out, f.logId)
  writeTag(out, 3, 0)
  writeVarint(out, BigInt(f.service))
  writeTag(out, 4, 0)
  writeVarint(out, BigInt(f.method))
  for (const [k, v] of f.headers) {
    writeTag(out, 5, 2)
    writeLenDelim(out, encodeHeader(k, v))
  }
  if (f.payloadEncoding) {
    writeTag(out, 6, 2)
    writeLenDelim(out, Buffer.from(f.payloadEncoding, 'utf8'))
  }
  if (f.payloadType) {
    writeTag(out, 7, 2)
    writeLenDelim(out, Buffer.from(f.payloadType, 'utf8'))
  }
  if (f.payload.length > 0) {
    writeTag(out, 8, 2)
    writeLenDelim(out, f.payload)
  }
  if (f.logIdNew) {
    writeTag(out, 9, 2)
    writeLenDelim(out, Buffer.from(f.logIdNew, 'utf8'))
  }
  return new Uint8Array(out)
}

export function decodeFeishuFrame(buf: Uint8Array): FeishuWsFrame {
  const frame: FeishuWsFrame = {
    seqId: 0n,
    logId: 0n,
    service: 0,
    method: 0,
    headers: [],
    payload: new Uint8Array(0),
  }
  const pos = { i: 0 }
  while (pos.i < buf.length) {
    const tag = readVarint(buf, pos)
    if (tag === null) break
    const field = Number(tag >> 3n)
    const wire = Number(tag & 7n)
    if (wire === 0) {
      const val = readVarint(buf, pos)
      if (val === null) break
      if (field === 1) frame.seqId = val
      else if (field === 2) frame.logId = val
      else if (field === 3) frame.service = Number(BigInt.asIntN(32, val))
      else if (field === 4) frame.method = Number(BigInt.asIntN(32, val))
    } else if (wire === 2) {
      const len = Number(readVarint(buf, pos) ?? 0n)
      if (pos.i + len > buf.length) break
      const slice = buf.subarray(pos.i, pos.i + len)
      pos.i += len
      if (field === 5) frame.headers.push(decodeHeader(slice))
      else if (field === 6) frame.payloadEncoding = Buffer.from(slice).toString('utf8')
      else if (field === 7) frame.payloadType = Buffer.from(slice).toString('utf8')
      else if (field === 8) frame.payload = slice
      else if (field === 9) frame.logIdNew = Buffer.from(slice).toString('utf8')
    } else if (wire === 1) {
      pos.i += 8
    } else if (wire === 5) {
      pos.i += 4
    } else {
      break
    }
  }
  return frame
}

function headerOf(f: FeishuWsFrame, key: string): string | undefined {
  return f.headers.find(([k]) => k === key)?.[1]
}

// ── Feishu REST API & message formatting ────────────────────────────────────────────────────────────
export function baseUrlOf(config: Record<string, unknown>): string {
  const custom = str(config.apiBase) || str(config.baseUrl)
  if (custom) return custom.replace(/\/+$/, '')
  const region = str(config.region, 'feishu')
  return region === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn'
}

interface TokenCache {
  token: string
  expiresAt: number
}

async function getTenantToken(
  baseUrl: string,
  appId: string,
  appSecret: string,
  signal: AbortSignal | undefined,
  fetchFn: typeof fetch,
): Promise<TokenCache> {
  const res = await fetchFn(`${baseUrl}/open-apis/auth/v3/tenant_access_token/internal`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
    signal: fetchSignal(signal, 12_000),
  })
  if (!res.ok) {
    throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', `Feishu auth HTTP ${res.status}`)
  }
  const data = (await res.json()) as {
    code?: number
    msg?: string
    tenant_access_token?: string
    expire?: number
  }
  if (data.code !== 0 || !data.tenant_access_token) {
    const authErr = data.code === 10003 || data.code === 10014 || data.code === 99991663 || data.code === 20001
    throw new ProtocolError(authErr ? 'E_CONNECTOR_AUTH' : 'E_CONNECTOR_UNAVAILABLE', data.msg || `Feishu auth error ${data.code}`)
  }
  return {
    token: data.tenant_access_token,
    expiresAt: Date.now() + Math.max((data.expire ?? 7200) - 300, 60) * 1000,
  }
}

interface FeishuChatItem {
  chat_id: string
  name?: string
  description?: string
  chat_mode?: string
}

const FEISHU_AUTH_CODES = new Set([
  10003, 10014, 20001, 20003, 20004, 20026, 20037, 20038, 20064, 20065, 20073,
  99991663, 99991668, 99991677,
])

function isFeishuAuthCode(code: number | undefined): boolean {
  return typeof code === 'number' && FEISHU_AUTH_CODES.has(code)
}

async function listFeishuChats(
  baseUrl: string,
  token: string,
  signal: AbortSignal | undefined,
  fetchFn: typeof fetch,
): Promise<SourceSubject[]> {
  const subjects: SourceSubject[] = []
  let pageToken = ''
  for (let page = 0; page < 10; page++) {
    const q = new URLSearchParams({ page_size: '100' })
    if (pageToken) q.set('page_token', pageToken)
    let data: {
      code?: number
      msg?: string
      data?: { items?: FeishuChatItem[]; has_more?: boolean; page_token?: string }
    } | null = null
    for (let attempt = 0; ; attempt++) {
      const res = await fetchFn(`${baseUrl}/open-apis/im/v1/chats?${q}`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: fetchSignal(signal, 12_000),
      })
      if (res.status === 401 || res.status === 403) {
        throw new ProtocolError('E_CONNECTOR_AUTH', 'Feishu token lacks im:chat permission or expired')
      }
      if (isRetryableHttpStatus(res.status)) {
        const retryAfterMs = parseRetryAfterMs(res.headers)
        if (attempt < 2 && (await waitTransientRetry(attempt, retryAfterMs, signal))) continue
        throw new ProtocolError(
          'E_CONNECTOR_UNAVAILABLE',
          `Feishu list chats HTTP ${res.status}`,
          retryAfterMs !== null ? { retryAfterMs } : undefined,
        )
      }
      if (!res.ok) throw await feishuApiFailure(res, 'list chats')
      data = (await res.json()) as {
        code?: number
        msg?: string
        data?: { items?: FeishuChatItem[]; has_more?: boolean; page_token?: string }
      }
      if (data.code === 99991400) {
        const retryAfterMs = parseRetryAfterMs(res.headers)
        if (attempt < 2 && (await waitTransientRetry(attempt, retryAfterMs, signal))) continue
        throw new ProtocolError(
          'E_CONNECTOR_UNAVAILABLE',
          data.msg || 'Feishu rate limited (99991400)',
          retryAfterMs !== null ? { retryAfterMs } : undefined,
        )
      }
      break
    }
    if (!data || data.code !== 0) {
      if (isFeishuAuthCode(data?.code)) {
        throw new ProtocolError('E_CONNECTOR_AUTH', data?.msg || `Feishu auth error ${data?.code}`)
      }
      throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', data?.msg || `Feishu chats error ${data?.code}`)
    }
    for (const c of data.data?.items ?? []) {
      if (!c.chat_id) continue
      const kind: SourceSubject['kind'] = c.chat_mode === 'p2p' ? 'person' : 'group'
      subjects.push({
        id: `feishu:chat:${c.chat_id}`,
        kind,
        label: (str(c.name) || c.chat_id).slice(0, 200),
      })
    }
    if (!data.data?.has_more || !data.data?.page_token) break
    pageToken = data.data.page_token
  }
  return subjects
}

export function extractFeishuMessageText(msgType: string | undefined, rawContent: string | undefined): string {
  if (!rawContent) return ''
  let parsed: Record<string, unknown> | null = null
  try {
    const v = JSON.parse(rawContent)
    if (v && typeof v === 'object' && !Array.isArray(v)) parsed = v as Record<string, unknown>
  } catch {
    return clampText(rawContent)
  }
  if (!parsed) return clampText(rawContent)
  switch (msgType) {
    case 'text':
      return clampText(str(parsed.text))
    case 'post': {
      let root = (parsed.zh_cn || parsed.en_us || (Array.isArray(parsed.content) || typeof parsed.title === 'string' ? parsed : null)) as
        | { title?: string; content?: unknown[][] }
        | null
      if (!root) {
        for (const v of Object.values(parsed)) {
          if (v && typeof v === 'object' && !Array.isArray(v)) {
            const cand = v as { title?: string; content?: unknown[][] }
            if (Array.isArray(cand.content) || typeof cand.title === 'string') {
              root = cand
              break
            }
          }
        }
      }
      root = root ?? (parsed as { title?: string; content?: unknown[][] })
      const lines: string[] = []
      if (typeof root.title === 'string' && root.title.trim()) lines.push(root.title.trim())
      if (Array.isArray(root.content)) {
        for (const para of root.content) {
          if (!Array.isArray(para)) continue
          const segs = para
            .map((node) => {
              if (!node || typeof node !== 'object') return ''
              const n = node as { tag?: string; text?: string; user_name?: string; href?: string }
              if (n.tag === 'at' && n.user_name) return `@${n.user_name}`
              if (n.tag === 'a' && n.text) return n.href ? `${n.text} (${n.href})` : n.text
              return str(n.text)
            })
            .filter(Boolean)
          if (segs.length) lines.push(segs.join(''))
        }
      }
      return clampText(lines.join('\n'))
    }
    case 'interactive': {
      const title = str((parsed.header as { title?: { content?: string } } | undefined)?.title?.content) || str(parsed.title)
      const elems = Array.isArray(parsed.elements) ? parsed.elements : []
      const bits: string[] = title ? [title] : []
      const walk = (x: unknown) => {
        if (!x || typeof x !== 'object') return
        if (Array.isArray(x)) { x.forEach(walk); return }
        const o = x as Record<string, unknown>
        if (typeof o.text === 'string' && o.text.trim()) bits.push(o.text.trim())
        if (typeof o.content === 'string' && o.content.trim()) bits.push(o.content.trim())
        for (const v of Object.values(o)) {
          if (v && typeof v === 'object') walk(v)
        }
      }
      walk(elems)
      return clampText(bits.join('\n') || '[卡片消息]')
    }
    case 'file':
      return `[文件] ${str(parsed.file_name, 'attachment')}`
    case 'image':
      return '[图片]'
    case 'audio':
      return '[语音]'
    case 'media':
      return `[视频] ${str(parsed.file_name)}`.trim()
    case 'merge_forward':
      return '[合并转发消息]'
    default:
      return clampText(str(parsed.text) || rawContent)
  }
}

interface FeishuMsgItem {
  message_id: string
  msg_type?: string
  create_time?: string
  update_time?: string
  updated?: boolean
  chat_id?: string
  deleted?: boolean
  sender?: { id?: string; sender_type?: string }
  body?: { content?: string }
}

function parseFeishuTsMs(raw: string | undefined): number {
  if (!raw) return 0
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return 0
  return n < 1e12 ? Math.floor(n * 1000) : Math.floor(n)
}

function chatIdFromSubjectId(subjectId: string): string | null {
  if (subjectId.startsWith('feishu:chat:')) return subjectId.slice('feishu:chat:'.length)
  if (subjectId.startsWith('oc_')) return subjectId
  return null
}

/** Turn a Feishu API failure into an actionable connector error (permission / bot-ability hints included). */
async function feishuApiFailure(res: { status: number; json(): Promise<unknown> }, what: string): Promise<ProtocolError> {
  let code: number | undefined
  let msg = ''
  try {
    const body = (await res.json()) as { code?: number; msg?: string }
    if (typeof body?.code === 'number') code = body.code
    if (typeof body?.msg === 'string') msg = body.msg
  } catch { /* non-JSON body */ }
  if (code === 230006) {
    return new ProtocolError('E_CONNECTOR_CONFIG', '飞书应用没有开启机器人能力：请在开放平台 → 应用能力 添加「机器人」，创建版本并发布后再试')
  }
  if (code === 230027) {
    return new ProtocolError('E_CONNECTOR_CONFIG', '飞书缺少读取群聊消息的权限：请在开放平台 → 权限管理开通「获取群组中所有消息」(im:message.group_msg) 与 im:chat:readonly，创建版本并发布后再试')
  }
  if (code === 230002) {
    return new ProtocolError('E_CONNECTOR_CONFIG', '应用机器人不在目标群里：请先把该飞书应用机器人拉进目标群聊后再同步')
  }
  if (isFeishuAuthCode(code)) {
    return new ProtocolError('E_CONNECTOR_AUTH', `Feishu ${what} auth error (${code}${msg ? `: ${msg}` : ''})`)
  }
  if (res.status === 401 || res.status === 403) {
    return new ProtocolError('E_CONNECTOR_AUTH', `Feishu ${what} unauthorized (HTTP ${res.status}${code ? ` / ${code}` : ''})`)
  }
  const detail = [code ? `code ${code}` : '', msg].filter(Boolean).join(': ')
  return new ProtocolError('E_CONNECTOR_UNAVAILABLE', `Feishu ${what} HTTP ${res.status}${detail ? ` (${detail})` : ''}`)
}

async function pullChatMessages(
  baseUrl: string,
  token: string,
  subject: SourceSubject,
  startSec: string | undefined,
  prevMs: number,
  prevLastIds: Set<string>,
  signal: AbortSignal | undefined,
  fetchFn: typeof fetch,
): Promise<{
  events: NormalizedEvent[]
  maxSec: string | undefined
  maxMs: number
  lastIds: string[]
}> {
  const chatId = chatIdFromSubjectId(subject.id)
  if (!chatId) return { events: [], maxSec: startSec, maxMs: prevMs, lastIds: [...prevLastIds] }
  const byId = new Map<string, FeishuMsgItem>()
  let pageToken = ''
  for (let page = 0; page < 5; page++) {
    const q = new URLSearchParams({
      container_id_type: 'chat',
      container_id: chatId,
      page_size: '50',
      sort_type: 'ByCreateTimeAsc',
    })
    if (startSec) q.set('start_time', startSec)
    // The history API expects a bounded window; without end_time some tenants reject the ascending query.
    q.set('end_time', String(Math.floor(Date.now() / 1000) + 60))
    if (pageToken) q.set('page_token', pageToken)
    let data: {
      code?: number
      msg?: string
      data?: { items?: FeishuMsgItem[]; has_more?: boolean; page_token?: string }
    } | null = null
    for (let attempt = 0; ; attempt++) {
      const res = await fetchFn(`${baseUrl}/open-apis/im/v1/messages?${q}`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: fetchSignal(signal, 15_000),
      })
      if (res.status === 401 || res.status === 403) {
        throw await feishuApiFailure(res, 'message read')
      }
      if (isRetryableHttpStatus(res.status)) {
        const retryAfterMs = parseRetryAfterMs(res.headers)
        if (attempt < 2 && (await waitTransientRetry(attempt, retryAfterMs, signal))) continue
        throw new ProtocolError(
          'E_CONNECTOR_UNAVAILABLE',
          `Feishu messages HTTP ${res.status}`,
          retryAfterMs !== null ? { retryAfterMs } : undefined,
        )
      }
      if (!res.ok) {
        throw await feishuApiFailure(res, 'messages')
      }
      data = (await res.json()) as {
        code?: number
        msg?: string
        data?: { items?: FeishuMsgItem[]; has_more?: boolean; page_token?: string }
      }
      if (data.code === 99991400) {
        const retryAfterMs = parseRetryAfterMs(res.headers)
        if (attempt < 2 && (await waitTransientRetry(attempt, retryAfterMs, signal))) continue
        throw new ProtocolError(
          'E_CONNECTOR_UNAVAILABLE',
          data.msg || 'Feishu messages rate limited (99991400)',
          retryAfterMs !== null ? { retryAfterMs } : undefined,
        )
      }
      break
    }
    if (!data || data.code !== 0) {
      if (isFeishuAuthCode(data?.code)) {
        throw new ProtocolError('E_CONNECTOR_AUTH', data?.msg || `Feishu messages auth error ${data?.code}`)
      }
      throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', data?.msg || `Feishu messages error ${data?.code}`)
    }
    for (const m of data.data?.items ?? []) {
      if (!m?.message_id || m.deleted) continue
      byId.set(m.message_id, m)
    }
    if (!data.data?.has_more || !data.data.page_token) break
    pageToken = data.data.page_token
  }

  const events: NormalizedEvent[] = []
  let maxMs = prevMs > 0 ? prevMs : 0
  let maxIds = new Set<string>(prevMs > 0 ? prevLastIds : [])
  const fallbackMs =
    startSec && Number.isFinite(Number(startSec)) && Number(startSec) > 0
      ? Math.floor(Number(startSec) * 1000)
      : Date.now()

  for (const m of byId.values()) {
    const ms = parseFeishuTsMs(m.create_time)
    const updateMs = parseFeishuTsMs(m.update_time)
    if (ms > maxMs) {
      maxMs = ms
      maxIds = new Set([m.message_id])
    } else if (ms > 0 && ms === maxMs) {
      maxIds.add(m.message_id)
    }
    const updatedAfterCursor =
      updateMs > 0 && prevMs > 0 ? updateMs > prevMs : Boolean(m.updated)
    if (
      prevMs > 0 &&
      ms > 0 &&
      !updatedAfterCursor &&
      (ms < prevMs || (ms === prevMs && prevLastIds.has(m.message_id)))
    ) {
      continue
    }
    const text = extractFeishuMessageText(m.msg_type, m.body?.content)
    if (!text) continue
    const ts = ms > 0 ? ms : fallbackMs
    events.push({
      externalId: `feishu:${m.message_id}`,
      occurredAt: toIsoMs(ts),
      kind: 'message',
      actor: str(m.sender?.id) || str(m.sender?.sender_type, 'member'),
      conversation: subject.label,
      title: '',
      text,
      subject,
    })
  }
  const nextSec = maxMs > 0 ? String(Math.floor(maxMs / 1000)) : startSec
  return { events, maxSec: nextSec, maxMs, lastIds: [...maxIds].slice(-30) }
}

interface FeishuWsEndpointResp {
  code?: number
  msg?: string
  data?: {
    URL?: string
    ClientConfig?: {
      PingInterval?: number
      ReconnectInterval?: number
    }
  }
}

async function fetchWsEndpoint(
  baseUrl: string,
  appId: string,
  appSecret: string,
  signal: AbortSignal | undefined,
  fetchFn: typeof fetch,
): Promise<{ url: string; pingIntervalSec: number }> {
  const res = await fetchFn(`${baseUrl}/callback/ws/endpoint`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', locale: 'zh' },
    body: JSON.stringify({ AppID: appId, AppSecret: appSecret }),
    signal: fetchSignal(signal, 12_000),
  })
  if (!res.ok) throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', `Feishu WS endpoint HTTP ${res.status}`)
  const body = (await res.json()) as FeishuWsEndpointResp
  if (body.code !== 0 || !body.data?.URL) {
    throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', body.msg || `Feishu WS endpoint error ${body.code}`)
  }
  return {
    url: body.data.URL,
    pingIntervalSec: Math.max(body.data.ClientConfig?.PingInterval ?? 120, 15),
  }
}

function parseFeishuWsEvent(
  payload: Uint8Array,
  labelLookup: Map<string, SourceSubject>,
): { event: NormalizedEvent; subject: SourceSubject } | null {
  let obj: {
    header?: { event_type?: string }
    event?: {
      sender?: { sender_id?: { open_id?: string; user_id?: string }; sender_type?: string }
      message?: {
        message_id?: string
        chat_id?: string
        chat_type?: string
        message_type?: string
        create_time?: string
        content?: string
      }
    }
  }
  try {
    obj = JSON.parse(Buffer.from(payload).toString('utf8'))
  } catch {
    return null
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null
  if (obj.header?.event_type !== 'im.message.receive_v1') return null
  const msg = obj.event?.message
  if (!msg?.message_id || !msg?.chat_id) return null
  const text = extractFeishuMessageText(msg.message_type, msg.content)
  if (!text) return null
  const subjectId = `feishu:chat:${msg.chat_id}`
  const existing = labelLookup.get(subjectId)
  const subject: SourceSubject = existing ?? {
    id: subjectId,
    kind: msg.chat_type === 'p2p' ? 'person' : 'group',
    label: msg.chat_id,
  }
  const ts = Number(msg.create_time)
  const actor =
    str(obj.event?.sender?.sender_id?.open_id) ||
    str(obj.event?.sender?.sender_id?.user_id) ||
    str(obj.event?.sender?.sender_type, 'member')
  return {
    subject,
    event: {
      externalId: `feishu:${msg.message_id}`,
      occurredAt: toIsoMs(Number.isFinite(ts) && ts > 0 ? ts : Date.now()),
      kind: 'message',
      actor,
      conversation: subject.label,
      title: '',
      text,
      subject,
    },
  }
}

export async function resolveFeishuToken(
  config: Record<string, unknown>,
  secret: Record<string, unknown>,
  signal: AbortSignal | undefined,
  fetchFn: typeof fetch,
  onRefresh?: (patch: Record<string, unknown>) => Promise<void>,
  opts?: {
    forceRefresh?: boolean
    failedToken?: string
    lock?: <T>(fn: () => Promise<T>) => Promise<T>
    reloadSecret?: () => Promise<Record<string, unknown>>
  },
): Promise<string> {
  const baseUrl = baseUrlOf(config)
  const appId = str(config.appId) || str(secret.appId)
  const appSecret = str(secret.appSecret)
  const userToken = str(secret.userAccessToken)
  const refreshToken = str(secret.refreshToken)
  const expiresAt = typeof secret.expiresAt === 'number' ? secret.expiresAt : 0

  if (userToken || refreshToken) {
    const refreshBufferMs = onRefresh ? 120_000 : 0
    const needsRefresh =
      Boolean(opts?.forceRefresh) ||
      !userToken ||
      (expiresAt > 0 && Date.now() >= expiresAt - refreshBufferMs)
    if (!needsRefresh && userToken) return userToken

    const runLocked = async (): Promise<string> => {
      if (opts?.reloadSecret) {
        await opts.reloadSecret()
      }
      const curUserToken = str(secret.userAccessToken)
      const curRefreshToken = str(secret.refreshToken)
      const curExpiresAt = typeof secret.expiresAt === 'number' ? secret.expiresAt : 0
      const curClientId = str(secret.oauthClientId)
      const curClientSecret = str(secret.oauthClientSecret)

      // Another concurrent sync or reconnect may have already rotated this single-use refresh token.
      if (opts?.forceRefresh) {
        if (opts.failedToken && curUserToken && curUserToken !== opts.failedToken) {
          return curUserToken
        }
      } else if (
        curUserToken &&
        !(curExpiresAt > 0 && Date.now() >= curExpiresAt - refreshBufferMs)
      ) {
        return curUserToken
      }

      if (curRefreshToken && curClientId && curClientSecret) {
        const provider = str(config.region) === 'lark' || str(config.oauthProvider) === 'lark' ? 'lark' : 'feishu'
        const refreshed = await refreshOAuthToken({
          provider,
          refreshToken: curRefreshToken,
          clientId: curClientId,
          clientSecret: curClientSecret,
          tokenUrl: str(config.tokenUrl) || undefined,
          fetchFn,
          signal,
        })
        secret.userAccessToken = refreshed.accessToken
        if (refreshed.refreshToken) secret.refreshToken = refreshed.refreshToken
        if (refreshed.expiresAt) secret.expiresAt = refreshed.expiresAt
        if (onRefresh) {
          await onRefresh({
            userAccessToken: refreshed.accessToken,
            ...(refreshed.refreshToken ? { refreshToken: refreshed.refreshToken } : {}),
            ...(refreshed.expiresAt ? { expiresAt: refreshed.expiresAt } : {}),
          })
        }
        return refreshed.accessToken
      }
      if (!opts?.forceRefresh && curUserToken) return curUserToken
      throw new ProtocolError('E_CONNECTOR_AUTH', 'Feishu OAuth token expired')
    }

    return opts?.lock ? opts.lock(runLocked) : runLocked()
  }

  if (!appId || !appSecret) throw new ProtocolError('E_CONNECTOR_CONFIG', 'Feishu App ID and App Secret required')
  return (await getTenantToken(baseUrl, appId, appSecret, signal, fetchFn)).token
}

async function runFeishuRestSync(ctx: ConnectorRuntimeCtx): Promise<ConnectorSyncResult> {
  // Reload latest monitoring/config/state AND latest rotated OAuth secrets before calling Feishu.
  const fresh = await ctx.reload()
  const cfg = fresh.config
  const baseUrl = baseUrlOf(cfg)
  const onRefresh = (patch: Record<string, unknown>) => ctx.updateSecret(patch)
  const refreshOpts = {
    lock: ctx.withSecretLock,
    reloadSecret: ctx.reloadSecret,
  }
  let token = await resolveFeishuToken(cfg, ctx.secret, ctx.signal, ctx.fetchFn, onRefresh, refreshOpts)
  let subjects: SourceSubject[]
  try {
    subjects = await listFeishuChats(baseUrl, token, ctx.signal, ctx.fetchFn)
  } catch (err) {
    if (err instanceof ProtocolError && err.code === 'E_CONNECTOR_AUTH' && str(ctx.secret.refreshToken)) {
      token = await resolveFeishuToken(cfg, ctx.secret, ctx.signal, ctx.fetchFn, onRefresh, {
        ...refreshOpts,
        forceRefresh: true,
        failedToken: token,
      })
      subjects = await listFeishuChats(baseUrl, token, ctx.signal, ctx.fetchFn)
    } else {
      throw err
    }
  }
  const enabledTargets: SourceSubject[] =
    fresh.monitoring.mode === 'all'
      ? subjects
      : fresh.monitoring.targets.filter((t) => t.enabled).map(({ id, kind, label }) => ({ id, kind, label }))

  const cursors: Record<string, string> = { ...(fresh.state.cursors ?? {}) }
  const defaultStartSec = String(Math.floor((Date.now() - 24 * 3600_000) / 1000))
  const allEvents: NormalizedEvent[] = []
  const failures: unknown[] = []

  for (const target of enabledTargets) {
    if (ctx.signal.aborted) break
    const startSec = cursors[target.id] ?? defaultStartSec
    const prevMs = Number(cursors[`ms:${target.id}`] || '0')
    const prevLastIds = new Set((cursors[`lastIds:${target.id}`] || '').split(',').filter(Boolean))
    try {
      let pulled: { events: NormalizedEvent[]; maxSec: string | undefined; maxMs: number; lastIds: string[] }
      try {
        pulled = await pullChatMessages(baseUrl, token, target, startSec, prevMs, prevLastIds, ctx.signal, ctx.fetchFn)
      } catch (err) {
        if (err instanceof ProtocolError && err.code === 'E_CONNECTOR_AUTH' && str(ctx.secret.refreshToken)) {
          token = await resolveFeishuToken(cfg, ctx.secret, ctx.signal, ctx.fetchFn, onRefresh, {
            ...refreshOpts,
            forceRefresh: true,
            failedToken: token,
          })
          pulled = await pullChatMessages(baseUrl, token, target, startSec, prevMs, prevLastIds, ctx.signal, ctx.fetchFn)
        } else {
          throw err
        }
      }
      allEvents.push(...pulled.events)
      if (pulled.maxSec) cursors[target.id] = pulled.maxSec
      if (pulled.maxMs > 0) cursors[`ms:${target.id}`] = String(pulled.maxMs)
      if (pulled.lastIds.length > 0) cursors[`lastIds:${target.id}`] = pulled.lastIds.join(',')
    } catch (err) {
      if (err instanceof ProtocolError && err.code === 'E_CONNECTOR_AUTH') throw err
      failures.push(err)
      ctx.log.warn({ sourceId: ctx.sourceId, subjectId: target.id, err: safeErrMsg(err) }, 'feishu chat pull skipped')
    }
  }
  // Every chat failed (typically missing group-message permission or no bot in the chat): report it instead of
  // silently staying "connected" with zero messages.
  if (enabledTargets.length > 0 && failures.length === enabledTargets.length) {
    const first = failures[0]
    if (first instanceof ProtocolError) throw first
    throw new ProtocolError('E_CONNECTOR_UNAVAILABLE', safeErrMsg(first))
  }

  return {
    subjects,
    events: allEvents,
    statePatch: { cursors, lastSyncAt: Date.now() },
  }
}

export const feishuConnector: CloudConnector = {
  provider: 'feishu_app',

  async test(config, secret, fetchFn = fetch, onRefresh): Promise<ConnectorTestResult> {
    const baseUrl = baseUrlOf(config)
    const appId = str(config.appId) || str(secret.appId)
    const appSecret = str(secret.appSecret)
    const userToken = str(secret.userAccessToken)
    const refreshToken = str(secret.refreshToken)
    if (!userToken && !refreshToken && (!appId || !appSecret)) {
      return {
        ok: false,
        subjects: [],
        errorCode: 'E_CONNECTOR_CONFIG',
        detail: 'Enter App ID and App Secret (or User Access Token).',
      }
    }
    try {
      const workingSecret = { ...secret }
      let token = await resolveFeishuToken(config, workingSecret, undefined, fetchFn, onRefresh)
      let subjects: SourceSubject[]
      try {
        subjects = await listFeishuChats(baseUrl, token, undefined, fetchFn)
      } catch (err) {
        if (err instanceof ProtocolError && err.code === 'E_CONNECTOR_AUTH' && str(workingSecret.refreshToken)) {
          token = await resolveFeishuToken(config, workingSecret, undefined, fetchFn, onRefresh, {
            forceRefresh: true,
            failedToken: token,
          })
          subjects = await listFeishuChats(baseUrl, token, undefined, fetchFn)
        } else {
          throw err
        }
      }
      return {
        ok: true,
        accountLabel: appId ? `Feishu App (${appId.slice(0, 12)})` : (str(config.accountLabel) || 'Feishu User OAuth'),
        subjects,
      }
    } catch (err) {
      if (err instanceof ProtocolError) {
        return { ok: false, subjects: [], errorCode: err.code, detail: err.message }
      }
      return { ok: false, subjects: [], errorCode: 'E_CONNECTOR_UNAVAILABLE', detail: safeErrMsg(err) }
    }
  },

  async syncOnce(ctx): Promise<ConnectorSyncResult> {
    return runFeishuRestSync(ctx)
  },

  async run(ctx): Promise<void> {
    const baseUrl = baseUrlOf(ctx.config)
    const appId = str(ctx.config.appId) || str(ctx.secret.appId)
    const appSecret = str(ctx.secret.appSecret)
    const userToken = str(ctx.secret.userAccessToken)
    const refreshToken = str(ctx.secret.refreshToken)
    const preferWs = ctx.config.syncMode !== 'poll' && Boolean(appId && appSecret) && !userToken && !refreshToken
    const pollIntervalMs = Math.max(num(ctx.config.pollIntervalMs, 60_000), 2_000)

    if (!userToken && !refreshToken && (!appId || !appSecret)) {
      await ctx.heartbeat('error', 'E_CONNECTOR_CONFIG', 'Missing Feishu credentials')
      await ctx.setStatus('auth_required', 'Missing Feishu credentials')
      return
    }

    if (ctx.state.status !== 'connected') {
      await ctx.setStatus('connecting', null)
    }
    const labelLookup = new Map<string, SourceSubject>()
    let backoffMs = 2_000

    // Initial catalog + catch-up pull before entering live WS or poll loop.
    const doSyncPass = async () => {
      const res = await runFeishuRestSync(ctx)
      for (const s of res.subjects) labelLookup.set(s.id, s)
      if (res.subjects.length > 0) await ctx.publishCatalog(res.subjects)
      if (res.events.length > 0) await ctx.ingest(res.events)
      if (res.statePatch) await ctx.saveState({ ...res.statePatch, status: 'connected', message: null })
      await ctx.heartbeat('ok')
      await ctx.setStatus('connected', null)
    }

    while (!ctx.signal.aborted) {
      try {
        await doSyncPass()
        backoffMs = 2_000
      } catch (err) {
        if (ctx.signal.aborted) return
        if (err instanceof ProtocolError && err.code === 'E_CONNECTOR_AUTH') {
          await ctx.heartbeat('error', 'E_CONNECTOR_AUTH', err.message)
          await ctx.setStatus('auth_required', err.message)
          return
        }
        const msg = safeErrMsg(err)
        const code = err instanceof ProtocolError ? err.code : 'E_CONNECTOR_UNAVAILABLE'
        await ctx.heartbeat('error', code, msg)
        await ctx.setStatus('error', msg)
        await sleepAbortable(Math.max(backoffMs, retryAfterOf(err) ?? 0), ctx.signal)
        backoffMs = Math.min(backoffMs * 2, 30_000)
        continue
      }

      if (!preferWs) {
        await sleepAbortable(pollIntervalMs, ctx.signal)
        continue
      }

      // Attempt Feishu official WebSocket long-connection; fallback cleanly to polling if disabled on app.
      let endpoint: { url: string; pingIntervalSec: number }
      try {
        endpoint = await fetchWsEndpoint(baseUrl, appId, appSecret, ctx.signal, ctx.fetchFn)
      } catch (err) {
        ctx.log.info({ sourceId: ctx.sourceId, err: safeErrMsg(err) }, 'feishu WS endpoint unavailable, continuing REST polling')
        await sleepAbortable(pollIntervalMs, ctx.signal)
        continue
      }

      try {
        await new Promise<void>((resolve, reject) => {
          const parsedUrl = new URL(endpoint.url)
          const serviceId = Number(parsedUrl.searchParams.get('service_id') || 0)
          const ws = new WebSocket(endpoint.url)
          ws.binaryType = 'arraybuffer'
          let seq = 1n
          const fragments = new Map<string, { sum: number; parts: Map<number, Uint8Array>; createdAt: number }>()
          let pingTimer: ReturnType<typeof setInterval> | undefined

          const cleanup = () => {
            if (pingTimer) clearInterval(pingTimer)
            ctx.signal.removeEventListener('abort', onAbort)
            try { ws.close() } catch { /* ignore */ }
          }
          const onAbort = () => {
            cleanup()
            resolve()
          }
          ctx.signal.addEventListener('abort', onAbort, { once: true })

          ws.addEventListener('open', () => {
            void ctx.heartbeat('ok')
            void ctx.setStatus('connected', null)
            pingTimer = setInterval(() => {
              if (ws.readyState !== WebSocket.OPEN) return
              const ping = encodeFeishuFrame({
                seqId: seq++,
                logId: 0n,
                service: serviceId,
                method: 0,
                headers: [['type', 'ping']],
                payload: new Uint8Array(0),
              })
              ws.send(ping)
              void ctx.heartbeat('ok')
            }, endpoint.pingIntervalSec * 1000)
            pingTimer.unref?.()
          })

          ws.addEventListener('message', (ev) => {
            void (async () => {
              try {
                const start = Date.now()
                const raw = ev.data instanceof ArrayBuffer
                  ? new Uint8Array(ev.data)
                  : ev.data instanceof Uint8Array
                    ? ev.data
                    : null
                if (!raw) return
                const frame = decodeFeishuFrame(raw)
                if (frame.method === 0) return // control pong

                const msgType = headerOf(frame, 'type')
                if (msgType !== 'event') return

                // Reassemble multi-part frames when sum > 1 (evict stale incomplete fragments > 60s)
                const msgId = headerOf(frame, 'message_id') || String(frame.seqId)
                const sum = Math.max(Number(headerOf(frame, 'sum') || 1), 1)
                const partSeq = Math.max(Number(headerOf(frame, 'seq') || 0), 0)
                let payload = frame.payload
                if (sum > 1) {
                  for (const [k, v] of fragments) {
                    if (start - v.createdAt > 60_000) fragments.delete(k)
                  }
                  let entry = fragments.get(msgId)
                  if (!entry) {
                    entry = { sum, parts: new Map(), createdAt: start }
                    fragments.set(msgId, entry)
                  }
                  entry.parts.set(partSeq, frame.payload)
                  if (entry.parts.size < sum) return
                  const chunks: Uint8Array[] = []
                  for (let i = 0; i < sum; i++) chunks.push(entry.parts.get(i) ?? new Uint8Array(0))
                  payload = Buffer.concat(chunks)
                  fragments.delete(msgId)
                }

                // Always acknowledge within 3s per Feishu protocol
                const ack = encodeFeishuFrame({
                  seqId: frame.seqId,
                  logId: frame.logId,
                  service: frame.service,
                  method: frame.method,
                  headers: [...frame.headers, ['biz_rt', String(Date.now() - start)]],
                  payload: Buffer.from(JSON.stringify({ code: 200, headers: null, data: null }), 'utf8'),
                })
                if (ws.readyState === WebSocket.OPEN) ws.send(ack)

                const parsed = parseFeishuWsEvent(payload, labelLookup)
                if (parsed) {
                  labelLookup.set(parsed.subject.id, parsed.subject)
                  await ctx.publishCatalog([parsed.subject]).catch(() => {})
                  await ctx.ingest([parsed.event]).catch((e) => {
                    ctx.log.warn({ sourceId: ctx.sourceId, err: safeErrMsg(e) }, 'feishu ws ingest error')
                  })
                  const evSec = Math.floor(Date.parse(parsed.event.occurredAt) / 1000)
                  const prevSec = Number(ctx.state.cursors?.[parsed.subject.id] || '0')
                  const cursorsPatch = Number.isFinite(evSec) && evSec > prevSec
                    ? { [parsed.subject.id]: String(evSec) }
                    : undefined
                  await ctx.saveState({
                    ...(cursorsPatch ? { cursors: cursorsPatch } : {}),
                    lastSyncAt: Date.now(),
                    status: 'connected',
                    message: null,
                  }).catch(() => {})
                }
              } catch (err) {
                ctx.log.warn({ sourceId: ctx.sourceId, err: safeErrMsg(err) }, 'feishu ws frame handling error')
              }
            })()
          })

          ws.addEventListener('close', () => {
            cleanup()
            resolve()
          })
          ws.addEventListener('error', () => {
            cleanup()
            reject(new Error('Feishu WebSocket error'))
          })
        })
      } catch (err) {
        if (ctx.signal.aborted) return
        ctx.log.warn({ sourceId: ctx.sourceId, err: safeErrMsg(err) }, 'feishu WS closed, reconnecting')
        await sleepAbortable(backoffMs, ctx.signal)
        backoffMs = Math.min(backoffMs * 2, 30_000)
      }
    }
  },
}
