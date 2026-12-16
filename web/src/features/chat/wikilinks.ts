/**
 * Pure presentation helpers for Super Agent chat readability:
 * 1. Turn `[[path|label]]` / `[[path]]` vault document references into clickable `#/docs/...` links
 *    without touching fenced or inline code blocks.
 * 2. Map internal runtime notice codes and hub event names to human-friendly i18n keys.
 */

import { splitTextUrls } from './urlLinks.ts'

const SAFE_DOC_PATH = /^[A-Za-z0-9_\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af][A-Za-z0-9_\-./ ()@+,&\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]{0,240}$/
const SAFE_WORKER_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{3,120}$/
const WIKILINK_RE = /\[\[([^\]|\uFF5C\n]+?)(?:\\?[|\uFF5C]([^\]\n]+?))?\]\]/g

function isSafeWorkerSessionId(id: string): boolean {
  return SAFE_WORKER_SESSION_ID.test(id) && !id.includes('..')
}

export function normalizeDocTarget(raw: string): string | undefined {
  const hashIdx = raw.indexOf('#')
  const withoutFrag = hashIdx > 0 ? raw.slice(0, hashIdx) : raw
  const trimmed = withoutFrag
    .trim()
    .replace(/\\+$/, '')
    .trim()
    .replace(/^(?:\.\/)+/, '')
    .replace(/^\/+/, '')
    .replace(/\/+$/, '')
  if (
    !trimmed
    || trimmed.includes('..')
    || trimmed.includes('://')
    || trimmed.includes('\\')
    || !SAFE_DOC_PATH.test(trimmed)
  ) {
    return undefined
  }
  if (trimmed === 'AGENTS.md' || trimmed.endsWith('/AGENTS.md')) return trimmed
  return trimmed.endsWith('.md') ? trimmed.slice(0, -3) : trimmed
}

export function normalizeWorkerTarget(raw: string): string | undefined {
  const trimmed = raw.trim().replace(/\\+$/, '').trim()
  const match = /^worker[:：](.*)$/.exec(trimmed)
  if (!match) return undefined
  const id = match[1]!.trim()
  return isSafeWorkerSessionId(id) ? id : undefined
}

export function normalizeSessionTarget(raw: string): string | undefined {
  const trimmed = raw.trim().replace(/\\+$/, '').trim()
  const match = /^session[:：](.*)$/.exec(trimmed)
  if (!match) return undefined
  const id = match[1]!.trim()
  return isSafeWorkerSessionId(id) ? id : undefined
}

function defaultDocLabel(path: string): string {
  const seg = path.split('/').filter(Boolean).pop() ?? path
  return seg.replace(/\.md$/i, '')
}

function encodeDocHash(path: string): string {
  return '#/docs/' + path.split('/').map((s) => encodeURIComponent(s)).join('/')
}

export function encodeDocHref(path: string): string {
  return 'aa-doc:' + path.split('/').map((s) => encodeURIComponent(s)).join('/')
}

function encodeWorkerHash(sessionId: string): string {
  return '#/worker-session/' + encodeURIComponent(sessionId)
}

export function encodeWorkerHref(sessionId: string): string {
  return 'aa-worker:' + encodeURIComponent(sessionId)
}

function encodeSessionHash(sessionId: string): string {
  return '#/session/' + encodeURIComponent(sessionId)
}

export function encodeSessionHref(sessionId: string): string {
  return 'aa-session:' + encodeURIComponent(sessionId)
}

/** Replace `[[path|title]]`, `[[path]]`, `[[worker:<sessionId>|label]]`, and `[[session:<sessionId>|label]]` outside code fences/spans with Markdown links. */
export function linkifyDocRefs(text: string): string {
  if (!text.includes('[[')) return text
  // Split on fenced code blocks first (``` ... ```), preserving them verbatim.
  const fenceParts = text.split(/(```[\s\S]*?```)/g)
  return fenceParts
    .map((part, idx) => {
      if (idx % 2 === 1) return part
      // Split on inline code spans (`...`), preserving them verbatim.
      const inlineParts = part.split(/(`[^`\n]+`)/g)
      return inlineParts
        .map((seg, i) => {
          if (i % 2 === 1 || !seg.includes('[[')) return seg
          return seg.replace(WIKILINK_RE, (full, rawTarget: string, rawLabel?: string) => {
            const workerId = normalizeWorkerTarget(rawTarget)
            if (workerId !== undefined) {
              const label = (rawLabel?.trim() || '查看工作过程').replace(/[[\]]/g, '')
              return `[${label}](${encodeWorkerHash(workerId)})`
            }
            const sessionId = normalizeSessionTarget(rawTarget)
            if (sessionId !== undefined) {
              const label = (rawLabel?.trim() || '查看执行会话').replace(/[[\]]/g, '')
              return `[${label}](${encodeSessionHash(sessionId)})`
            }
            const path = normalizeDocTarget(rawTarget)
            if (path === undefined) return full
            const label = (rawLabel?.trim() || defaultDocLabel(path)).replace(/[[\]]/g, '')
            return `[${label}](${encodeDocHash(path)})`
          })
        })
        .join('')
    })
    .join('')
}

export type PlainTextToken =
  | { kind: 'text'; value: string }
  | { kind: 'url'; href: string; label: string }
  | { kind: 'doc'; path: string; href: string; label: string }
  | { kind: 'worker'; sessionId: string; href: string; label: string }
  | { kind: 'session'; sessionId: string; href: string; label: string }

function pushTextWithUrls(out: PlainTextToken[], text: string): void {
  if (!text) return
  for (const seg of splitTextUrls(text)) {
    if (seg.kind === 'url') {
      out.push(seg)
    } else if (seg.value) {
      const prev = out[out.length - 1]
      if (prev && prev.kind === 'text') prev.value += seg.value
      else out.push({ kind: 'text', value: seg.value })
    }
  }
}

/**
 * Split plain text (user bubbles, automated hub events, acceptance user replies) into literal text runs,
 * clickable HTTP(S) URLs, `[[doc|label]]` vault links, and `[[worker:id|label]]` trace links while preserving
 * fenced and inline code spans verbatim.
 */
export function splitPlainTextTokens(text: string): PlainTextToken[] {
  if (!text) return [{ kind: 'text', value: '' }]
  const hasWiki = text.includes('[[')
  const hasUrl = /https?:\/\//i.test(text)
  if (!hasWiki && !hasUrl) return [{ kind: 'text', value: text }]

  const out: PlainTextToken[] = []
  const fenceParts = text.split(/(```[\s\S]*?```)/g)
  for (let fi = 0; fi < fenceParts.length; fi++) {
    const fpart = fenceParts[fi]!
    if (!fpart) continue
    if (fi % 2 === 1) {
      const prev = out[out.length - 1]
      if (prev && prev.kind === 'text') prev.value += fpart
      else out.push({ kind: 'text', value: fpart })
      continue
    }
    const inlineParts = fpart.split(/(`[^`\n]+`)/g)
    for (let ii = 0; ii < inlineParts.length; ii++) {
      const seg = inlineParts[ii]!
      if (!seg) continue
      if (ii % 2 === 1) {
        const prev = out[out.length - 1]
        if (prev && prev.kind === 'text') prev.value += seg
        else out.push({ kind: 'text', value: seg })
        continue
      }
      if (!seg.includes('[[')) {
        pushTextWithUrls(out, seg)
        continue
      }
      let last = 0
      WIKILINK_RE.lastIndex = 0
      let m: RegExpExecArray | null
      while ((m = WIKILINK_RE.exec(seg)) !== null) {
        const start = m.index
        const full = m[0]
        const rawTarget = m[1]!
        const rawLabel = m[2]
        const workerId = normalizeWorkerTarget(rawTarget)
        if (workerId !== undefined) {
          if (start > last) pushTextWithUrls(out, seg.slice(last, start))
          const label = (rawLabel?.trim() || '查看工作过程').replace(/[[\]]/g, '')
          out.push({ kind: 'worker', sessionId: workerId, href: encodeWorkerHref(workerId), label })
          last = start + full.length
          continue
        }
        const sessionId = normalizeSessionTarget(rawTarget)
        if (sessionId !== undefined) {
          if (start > last) pushTextWithUrls(out, seg.slice(last, start))
          const label = (rawLabel?.trim() || '查看执行会话').replace(/[[\]]/g, '')
          out.push({ kind: 'session', sessionId, href: encodeSessionHref(sessionId), label })
          last = start + full.length
          continue
        }
        const docPath = normalizeDocTarget(rawTarget)
        if (docPath !== undefined) {
          if (start > last) pushTextWithUrls(out, seg.slice(last, start))
          const label = (rawLabel?.trim() || defaultDocLabel(docPath)).replace(/[[\]]/g, '')
          out.push({ kind: 'doc', path: docPath, href: encodeDocHref(docPath), label })
          last = start + full.length
        }
      }
      if (last < seg.length) pushTextWithUrls(out, seg.slice(last))
    }
  }
  return out.length > 0 ? out : [{ kind: 'text', value: text }]
}

/** Replace `[[path|label]]`, `[[path]]`, `[[worker:id|label]]`, and `[[session:id|label]]` with clean human labels for single-line previews. */
export function stripWikilinksForPreview(text: string): string {
  if (!text.includes('[[')) return text
  return text.replace(WIKILINK_RE, (full, rawTarget: string, rawLabel?: string) => {
    const workerId = normalizeWorkerTarget(rawTarget)
    if (workerId !== undefined) return rawLabel?.trim() || '查看工作过程'
    const sessionId = normalizeSessionTarget(rawTarget)
    if (sessionId !== undefined) return rawLabel?.trim() || '查看执行会话'
    const docPath = normalizeDocTarget(rawTarget)
    if (docPath !== undefined) return rawLabel?.trim() || defaultDocLabel(docPath)
    return full
  })
}

/**
 * Rewrite internal `#/docs/...`, `#/worker-session/...`, and `#/session/...` Markdown link destinations outside code blocks
 * to explicit `aa-doc:` / `aa-worker:` / `aa-session:` URIs so `MarkdownText`'s `new URL()` sanitizer preserves them as
 * clickable same-window `<a>` elements instead of stripping hash-relative links to plain text.
 */
export function encodeInternalMarkdownLinks(text: string): string {
  if (
    !text.includes('#/docs/')
    && !text.includes('#/worker-session/')
    && !text.includes('#/session/')
    && !text.includes('](worker:')
    && !text.includes('](session:')
  ) return text
  const fenceParts = text.split(/(```[\s\S]*?```)/g)
  return fenceParts
    .map((part, idx) => {
      if (idx % 2 === 1) return part
      const inlineParts = part.split(/(`[^`\n]+`)/g)
      return inlineParts
        .map((seg, i) => {
          if (
            i % 2 === 1
            || (
              !seg.includes('#/docs/')
              && !seg.includes('#/worker-session/')
              && !seg.includes('#/session/')
              && !seg.includes('](worker:')
              && !seg.includes('](session:')
            )
          ) return seg
          return seg.replace(
            /\]\((#\/(?:docs|worker-session|session)\/[^)\s]+|(?:worker|session):[^)\s]+)((?:\s+(?:"[^"]*"|'[^']*'))?)\)/g,
            (full, dest: string, titlePart: string) => {
              if (dest.startsWith('#/docs/')) return `](aa-doc:${dest.slice('#/docs/'.length)}${titlePart})`
              if (dest.startsWith('#/worker-session/')) return `](aa-worker:${dest.slice('#/worker-session/'.length)}${titlePart})`
              if (dest.startsWith('#/session/')) return `](aa-session:${dest.slice('#/session/'.length)}${titlePart})`
              const wid = normalizeWorkerTarget(dest)
              if (wid !== undefined) return `](aa-worker:${encodeURIComponent(wid)}${titlePart})`
              const sid = normalizeSessionTarget(dest)
              return sid !== undefined ? `](aa-session:${encodeURIComponent(sid)}${titlePart})` : full
            },
          )
        })
        .join('')
    })
    .join('')
}

/** Extract a worker session id from an internal `#/worker-session/<id>` or `aa-worker:<id>` href, or undefined for other links. */
export function workerSessionFromHref(href: string | null): string | undefined {
  if (!href) return undefined
  let raw: string | undefined
  if (href.startsWith('aa-worker:')) {
    raw = href.slice('aa-worker:'.length).replace(/^\/+/, '')
  } else {
    const idx = href.indexOf('#/worker-session/')
    if (idx >= 0) raw = href.slice(idx + '#/worker-session/'.length)
  }
  if (!raw) return undefined
  try {
    const decoded = decodeURIComponent(raw).trim()
    return isSafeWorkerSessionId(decoded) ? decoded : undefined
  } catch {
    return undefined
  }
}

/** Extract a child execution session id from an internal `#/session/<id>` or `aa-session:<id>` href, or undefined for other links. */
export function sessionIdFromHref(href: string | null): string | undefined {
  if (!href) return undefined
  let raw: string | undefined
  if (href.startsWith('aa-session:')) {
    raw = href.slice('aa-session:'.length).replace(/^\/+/, '')
  } else {
    const idx = href.indexOf('#/session/')
    if (idx >= 0) raw = href.slice(idx + '#/session/'.length)
  }
  if (!raw) return undefined
  try {
    const decoded = decodeURIComponent(raw).trim()
    return isSafeWorkerSessionId(decoded) ? decoded : undefined
  } catch {
    return undefined
  }
}

/** Extract a clean doc path from an internal `#/docs/...` or `aa-doc:...` href, or undefined for ordinary links. */
export function docPathFromHref(href: string | null): string | undefined {
  if (!href) return undefined
  let raw: string | undefined
  if (href.startsWith('aa-doc:')) {
    raw = href.slice('aa-doc:'.length).replace(/^\/+/, '')
  } else {
    const idx = href.indexOf('#/docs/')
    if (idx >= 0) raw = href.slice(idx + '#/docs/'.length)
  }
  if (!raw) return undefined
  try {
    const decoded = raw.split('/').map((s) => decodeURIComponent(s)).join('/')
    return normalizeDocTarget(decoded)
  } catch {
    return undefined
  }
}

const HUB_EVENT_TYPES = new Set([
  'turn_done',
  'task_done',
  'task_review',
  'acceptance_decided',
  'task_failed',
  'task_candidate',
  'task_stall',
  'approval_waiting',
  'agent_stuck',
  'todo_due',
  'calendar_soon',
  'reminder_due',
  'morning_brief',
  'evening_brief',
  'weekly_review',
  'monthly_review',
  'daily_digest',
  'report_handoff',
  'custom_rule',
])

/** i18n key for a known hub event type, or undefined to fall back to the raw type name. */
export function hubEventLabelKey(type: string): string | undefined {
  return HUB_EVENT_TYPES.has(type) ? `cx.hub.type.${type}` : undefined
}

/** Map noisy runtime notice codes to friendly user-facing i18n keys. */
export function friendlyNoticeKey(code?: string, text?: string): string | undefined {
  if (code === 'E_DSH_DOC_VALIDATION') return 'cx.notice.docValidation'
  if (code === 'E_DSH_VAULT_SYNC') return 'cx.notice.vaultSync'
  if (code === 'E_DSH_PENDING_SYNC') return 'cx.notice.pendingSync'
  if (code === 'E_RUNTIME_RESTARTED') return 'cx.notice.restarted'
  if (code === 'E_RUNTIME_EXITED') return 'cx.notice.runtimeExited'
  if (code === 'E_SESSION_RECONCILED') return 'cx.notice.reconciled'
  if (code === 'E_DEVICE_OFFLINE') return 'cx.notice.deviceOffline'
  if (typeof text === 'string' && text.startsWith('Vault 同步失败')) return 'cx.notice.vaultSync'
  return undefined
}

const DISPATCH_TOOL_RE = /(?:^|__|\.|\/)(?:agent_send|session_open|dispatch|project_dispatch|task_dispatch|agent_dispatch|todo_launch)$/i
const ACCEPTANCE_TOOL_RE = /(?:^|__|\.|\/)(?:review_request|inbox_request|acceptance_create|acceptance_created|acceptance_update|acceptance_updated|acceptance_submit|create_acceptance|update_acceptance|submit_acceptance|deliver_acceptance|inbox_acceptance|task_deliver|blocker_create|request_user_input)$/i
const ACCEPTANCE_UPDATE_TOOL_RE = /(?:^|__|\.|\/)(?:acceptance_update|acceptance_updated|update_acceptance)$/i
const BLOCKER_TOOL_RE = /(?:^|__|\.|\/)(?:inbox_request|blocker_create|request_user_input)$/i
const SAFE_ACCEPTANCE_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{2,120}$/

function parseJsonRecord(raw: unknown): Record<string, unknown> | undefined {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>
  }
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : undefined
    } catch {
      return undefined
    }
  }
  const start = trimmed.indexOf('{')
  const end = trimmed.lastIndexOf('}')
  if (start >= 0 && end > start) {
    try {
      const parsed: unknown = JSON.parse(trimmed.slice(start, end + 1))
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : undefined
    } catch {
      return undefined
    }
  }
  return undefined
}

function nonEmptyStr(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined
}

function recOf(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
}

function validDispatchedId(v: unknown): string | undefined {
  const s = nonEmptyStr(v)
  if (!s || s.toLowerCase() === 'new') return undefined
  return isSafeWorkerSessionId(s) ? s : undefined
}

function validAcceptanceId(v: unknown): string | undefined {
  const s = nonEmptyStr(v)
  if (!s) return undefined
  return SAFE_ACCEPTANCE_ID.test(s) && !s.includes('..') ? s : undefined
}

export interface DispatchedSessionRef {
  sessionId: string
  agentName?: string
  title?: string
}

function unwrapMcpInputRecord(rawInObj: Record<string, unknown> | undefined): {
  inObj: Record<string, unknown> | undefined
  wrappedToolName?: string
} {
  if (!rawInObj) return { inObj: undefined }
  const wrappedToolName =
    nonEmptyStr(rawInObj.ToolName)
    ?? nonEmptyStr(rawInObj.toolName)
    ?? nonEmptyStr(rawInObj.tool_name)
  const nested = recOf(rawInObj.Arguments) ?? (typeof rawInObj.Arguments === 'string' ? parseJsonRecord(rawInObj.Arguments) : undefined)
  if (nested && (wrappedToolName || nonEmptyStr(rawInObj.ServerName) || nonEmptyStr(rawInObj.serverName))) {
    return { inObj: nested, ...(wrappedToolName ? { wrappedToolName } : {}) }
  }
  return { inObj: rawInObj, ...(wrappedToolName ? { wrappedToolName } : {}) }
}

/**
 * Inspect `agent_send` / `session_open` / `dispatch` tool calls & JSON outputs to find the
 * child Work Agent `sessionId` (along with optional `agentName` & `title`) for 1-click navigation.
 */
export function extractDispatchedSessionRef(
  toolName: string,
  input: unknown,
  output: unknown,
): DispatchedSessionRef | null {
  const rawInObj = parseJsonRecord(input)
  const { inObj, wrappedToolName } = unwrapMcpInputRecord(rawInObj)
  const cleanName = typeof toolName === 'string' ? toolName.trim() : ''
  const effectiveName = wrappedToolName && (!cleanName || !DISPATCH_TOOL_RE.test(cleanName)) ? wrappedToolName : cleanName
  if (!effectiveName || !DISPATCH_TOOL_RE.test(effectiveName)) return null

  const outObj = parseJsonRecord(output)
  const outNested = [outObj, recOf(outObj?.session), recOf(outObj?.data), recOf(outObj?.result)].filter(
    (r): r is Record<string, unknown> => Boolean(r),
  )

  let sessionId: string | undefined
  for (const r of outNested) {
    sessionId =
      validDispatchedId(r.session_id)
      ?? validDispatchedId(r.sessionId)
      ?? validDispatchedId(r.child_session_id)
      ?? validDispatchedId(r.childSessionId)
      ?? validDispatchedId(r.work_session_id)
      ?? validDispatchedId(r.workSessionId)
      ?? validDispatchedId(r.target_session_id)
      ?? validDispatchedId(r.targetSessionId)
      ?? (r !== outObj ? validDispatchedId(r.id) : undefined)
    if (sessionId) break
  }
  if (!sessionId && inObj) {
    sessionId =
      validDispatchedId(inObj.session_id)
      ?? validDispatchedId(inObj.sessionId)
      ?? validDispatchedId(inObj.session)
      ?? validDispatchedId(inObj.target_session_id)
      ?? validDispatchedId(inObj.targetSessionId)
  }
  if (!sessionId && typeof output === 'string') {
    const m = /(?:session_id|sessionId|child_session_id|work_session_id)["']?\s*[:=]\s*["']?([A-Za-z0-9][A-Za-z0-9_.-]{3,120})/.exec(output)
    if (m) sessionId = validDispatchedId(m[1])
  }
  if (!sessionId) return null

  const outAgentRec = recOf(outObj?.agent)
  const agentName =
    nonEmptyStr(outObj?.agent_name)
    ?? nonEmptyStr(outObj?.agentName)
    ?? nonEmptyStr(outAgentRec?.name)
    ?? nonEmptyStr(outObj?.agent)
    ?? nonEmptyStr(outObj?.agent_id)
    ?? nonEmptyStr(outObj?.agentId)
    ?? nonEmptyStr(inObj?.agent_name)
    ?? nonEmptyStr(inObj?.agentName)
    ?? nonEmptyStr(inObj?.agent)
    ?? nonEmptyStr(inObj?.agent_id)
    ?? nonEmptyStr(inObj?.agentId)

  const outSessionRec = recOf(outObj?.session)
  const title =
    nonEmptyStr(outObj?.title)
    ?? nonEmptyStr(outObj?.session_title)
    ?? nonEmptyStr(outObj?.sessionTitle)
    ?? nonEmptyStr(outSessionRec?.title)
    ?? nonEmptyStr(inObj?.title)
    ?? nonEmptyStr(inObj?.session_title)
    ?? nonEmptyStr(inObj?.sessionTitle)

  return {
    sessionId,
    ...(agentName ? { agentName } : {}),
    ...(title ? { title } : {}),
  }
}

export interface AcceptanceRef {
  acceptanceId: string
  title?: string
}

export interface AcceptanceRefDoc {
  path: string
  title?: string
}

export interface AcceptanceCallInfo extends AcceptanceRef {
  /** True when the tool itself is a card-issuing / card-updating tool (e.g. `review_request` / `inbox_request`). */
  isCardTool: boolean
  /** `'created'` for newly issued cards; `'reply'` when replying to / updating an existing card. */
  actionKind: 'created' | 'reply'
  cardKind?: 'acceptance' | 'blocker'
  replyText?: string
  summary?: string
  docs?: AcceptanceRefDoc[]
  filesCount?: number
}

function parseRefDocs(raw: unknown): AcceptanceRefDoc[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const out: AcceptanceRefDoc[] = []
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item === 'string') {
      const path = item.trim().replace(/^\/+/, '').replace(/\.md$/i, '')
      if (!path || seen.has(path)) continue
      seen.add(path)
      out.push({ path })
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const r = item as Record<string, unknown>
      const rawPath = nonEmptyStr(r.path) ?? nonEmptyStr(r.docPath)
      if (!rawPath) continue
      const path = rawPath.replace(/^\/+/, '').replace(/\.md$/i, '')
      if (!path || seen.has(path)) continue
      seen.add(path)
      const title = nonEmptyStr(r.title)
      out.push({ path, ...(title ? { title } : {}) })
    }
  }
  return out.length > 0 ? out : undefined
}

/**
 * Inspect acceptance-related tool calls (`review_request`, `inbox_request`, etc.) and extract rich metadata,
 * including whether the call issued a brand-new card (`created`) or replied/updated an existing card (`reply`).
 */
export function extractAcceptanceCall(
  toolName: string,
  input: unknown,
  output: unknown,
): AcceptanceCallInfo | null {
  const rawInObj = parseJsonRecord(input)
  const { inObj, wrappedToolName } = unwrapMcpInputRecord(rawInObj)
  const rawName = typeof toolName === 'string' ? toolName.trim() : ''
  const cleanName = wrappedToolName && (!rawName || !ACCEPTANCE_TOOL_RE.test(rawName)) ? wrappedToolName : rawName
  const isAccTool = Boolean(cleanName && ACCEPTANCE_TOOL_RE.test(cleanName))
  const outObj = parseJsonRecord(output)
  const accRec = recOf(outObj?.acceptance) ?? recOf(outObj?.card)
  const outNested = [outObj, accRec, recOf(outObj?.data), recOf(outObj?.result)].filter(
    (r): r is Record<string, unknown> => Boolean(r),
  )

  let acceptanceId: string | undefined
  for (const r of outNested) {
    acceptanceId =
      validAcceptanceId(r.acceptanceId)
      ?? validAcceptanceId(r.acceptance_id)
      ?? (isAccTool ? validAcceptanceId(r.card_id) ?? validAcceptanceId(r.cardId) : undefined)
      ?? (isAccTool || r === accRec ? validAcceptanceId(r.id) : undefined)
    if (acceptanceId) break
  }
  const inputTargetId = inObj
    ? (validAcceptanceId(inObj.card)
      ?? validAcceptanceId(inObj.acceptance)
      ?? validAcceptanceId(inObj.acceptanceId)
      ?? validAcceptanceId(inObj.acceptance_id)
      ?? (isAccTool ? validAcceptanceId(inObj.id) : undefined))
    : undefined
  if (!acceptanceId && inputTargetId) {
    acceptanceId = inputTargetId
  }
  if (!acceptanceId && typeof output === 'string') {
    const m = /(?:acceptanceId|acceptance_id|card_id)["']?\s*[:=]\s*["']?([A-Za-z0-9][A-Za-z0-9_.:-]{2,120})/.exec(output)
    if (m) acceptanceId = validAcceptanceId(m[1])
  }
  if (!acceptanceId) return null

  const title =
    nonEmptyStr(outObj?.title)
    ?? nonEmptyStr(accRec?.title)
    ?? nonEmptyStr(inObj?.title)
    ?? nonEmptyStr(accRec?.actionNeeded)
    ?? nonEmptyStr(inObj?.action_needed)

  const replyText =
    nonEmptyStr(inObj?.reply)
    ?? nonEmptyStr(outObj?.reply)

  const summary =
    nonEmptyStr(accRec?.summary)
    ?? nonEmptyStr(outObj?.summary)
    ?? nonEmptyStr(inObj?.result)
    ?? nonEmptyStr(inObj?.summary)
    ?? nonEmptyStr(accRec?.actionNeeded)
    ?? nonEmptyStr(inObj?.action_needed)

  const docs = parseRefDocs(accRec?.docs) ?? parseRefDocs(inObj?.docs)
  const rawFiles = Array.isArray(accRec?.files) ? accRec.files : Array.isArray(inObj?.files) ? inObj.files : undefined
  const filesCount = rawFiles ? rawFiles.length : undefined

  const isReply =
    outObj?.updated === true
    || (Boolean(cleanName) && ACCEPTANCE_UPDATE_TOOL_RE.test(cleanName))
    || (outObj?.created !== true && Boolean(inputTargetId || replyText))

  const rawCardKind = nonEmptyStr(accRec?.cardKind) ?? nonEmptyStr(accRec?.card_kind) ?? nonEmptyStr(outObj?.cardKind)
  const cardKind: 'acceptance' | 'blocker' | undefined =
    rawCardKind === 'blocker' || (Boolean(cleanName) && BLOCKER_TOOL_RE.test(cleanName))
      ? 'blocker'
      : rawCardKind === 'acceptance' || isAccTool
        ? 'acceptance'
        : undefined

  return {
    acceptanceId,
    isCardTool: isAccTool,
    actionKind: isReply ? 'reply' : 'created',
    ...(cardKind ? { cardKind } : {}),
    ...(title ? { title } : {}),
    ...(replyText ? { replyText } : {}),
    ...(summary ? { summary } : {}),
    ...(docs ? { docs } : {}),
    ...(filesCount !== undefined && filesCount > 0 ? { filesCount } : {}),
  }
}

/**
 * Inspect acceptance-related tool calls or outputs containing an `acceptanceId` / `acceptance_id`
 * so Transcript rows can render a 1-click inline `原地验收 →` action pill.
 */
export function extractAcceptanceRef(
  toolName: string,
  input: unknown,
  output: unknown,
): AcceptanceRef | null {
  const info = extractAcceptanceCall(toolName, input, output)
  if (!info) return null
  return {
    acceptanceId: info.acceptanceId,
    ...(info.title ? { title: info.title } : {}),
  }
}

/** Extract an acceptance ID from a hub notice or automation text line (if present). */
export function extractAcceptanceIdFromText(text: string): string | undefined {
  if (!text) return undefined
  const m = /(?:acceptanceId|acceptance_id)["']?\s*[:=]\s*["']?([A-Za-z0-9][A-Za-z0-9_.:-]{2,120})/.exec(text)
  return m ? validAcceptanceId(m[1]) : undefined
}
