/**
 * OAR → protocol event mapper. `fromOar()` is a PURE, total function: every OAR event becomes exactly one
 * `SessionEventDraft`; kinds this version does not know become `unknown_runtime_event` carrying the raw event, so nothing
 * is dropped (the old web oarBridge dropped sub-agent events, app_request options, seq, ...).
 *
 * Source / attribution: event kinds, field names and semantics come from OAR (botiverse/oar, Apache-2.0):
 *   docs/spec/record-stream.md, docs/spec/session-graph-and-cursor.md, packages/oar/src/contracts/{records,tasks,failure,input}.ts,
 *   and the request classification table of packages/oar/src/observe/app-requests.ts (`APP_REQUEST_KINDS` below is a
 *   re-declaration of that table; see NOTICE). OAR types are re-declared STRUCTURALLY here: there is no import of
 *   @botiverse/oar, at runtime or at type level.
 *
 * Fixes of fluidity-a-oar-aa.md §AnywhereAI缺口: agentPath/session_linked/task_* kept (1); tool_call_input/_delta/_progress kept (2);
 * app_request keeps real options / questions and `requestKind`, app_answered keeps the real decision, app_request_cancelled kept (3);
 * input_* lifecycle kept (4); OAR `seq` carried in `source` (5); failure class kept in turn_ended.outcome (7); reasoning
 * redacted/empty kept (8).
 */
import type { JsonValue } from './common.ts'
import type { SessionEventDraft, AppRequestKind, ApprovalOption, AppQuestion, DraftEnvelope } from './events.ts'

// ── OAR structural types (subset we read; extra fields are allowed and ignored) ──────────────────────────────────────
export interface OarEnvelope {
  readonly sessionId: string
  readonly agentPath: readonly string[]
  readonly spanId?: string
  readonly seq: number
  readonly receivedAt: number
  readonly elided?: true
}
/** An OAR `Event` (flat consumer face, `Session.events()`), as far as this mapper cares. */
export type OarEvent = OarEnvelope & { readonly kind: string; readonly [field: string]: unknown }

export interface OarFrameRecord extends OarEnvelope { readonly kind: 'frame'; readonly body: { readonly type: string; readonly native?: unknown; readonly events: readonly { readonly kind: string; readonly [f: string]: unknown }[]; readonly elided?: true } }
export interface OarRequestRecord extends OarEnvelope { readonly kind: 'request'; readonly id: string; readonly direction: 'toRuntime' | 'toApp'; readonly body: { readonly kind: string; readonly [f: string]: unknown } }
export interface OarResponseRecord extends OarEnvelope { readonly kind: 'response'; readonly requestId: string; readonly body: { readonly kind: string; readonly [f: string]: unknown } }
export type OarRecord = OarFrameRecord | OarRequestRecord | OarResponseRecord

export interface AppRequestInfo { readonly type: string; readonly native: unknown }
export interface FromOarContext {
  /** Identifies the OAR stream (a resumed session starts a new stream at seq 0). Goes to `source.streamId`. */
  readonly streamId?: string
  /** Position of this event inside its frame (several events of one frame share `seq`). */
  readonly index?: number
  /** requestId → type + native body of the `toApp` request record (needed to show real options/questions when mapping flat events). */
  readonly appRequests?: ReadonlyMap<string, AppRequestInfo>
  /** requestId → native reply OAR sent (the `answered` response body's `native`), to recover the real decision. */
  readonly appAnswers?: ReadonlyMap<string, unknown>
  /** requestId → control action name of the original request, used for control_rejected built from response records. */
  readonly requestActions?: ReadonlyMap<string, string>
}

// ── app-request classification (re-declared from OAR observe/app-requests.ts) ────────────────────────────────────────
const APP_REQUEST_KINDS: ReadonlyMap<string, AppRequestKind> = new Map<string, AppRequestKind>([
  ['session/request_permission', 'approval'], ['elicitation/create', 'question'],
  ['terminal/create', 'service'], ['terminal/output', 'service'], ['terminal/wait_for_exit', 'service'], ['terminal/kill', 'service'], ['terminal/release', 'service'],
  ['fs/read_text_file', 'service'], ['fs/write_text_file', 'service'],
  ['item/commandExecution/requestApproval', 'approval'], ['item/fileChange/requestApproval', 'approval'], ['item/permissions/requestApproval', 'approval'],
  ['item/tool/requestUserInput', 'question'], ['mcpServer/elicitation/request', 'question'],
  ['can_use_tool', 'approval'], ['elicitation', 'question'],
  ['approval', 'approval'],
])
export function appRequestKind(type: string): AppRequestKind { return APP_REQUEST_KINDS.get(type) ?? 'unknown' }

// ── helpers ───────────────────────────────────────────────────────────────────────────────────────────────────────
type Rec = Record<string, unknown>
const isRec = (v: unknown): v is Rec => v !== null && typeof v === 'object' && !Array.isArray(v)
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v : undefined)
const recs = (v: unknown): Rec[] => (Array.isArray(v) ? v.filter(isRec) : [])
const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s)

/** Remove `undefined` members (JSON-safe) without touching nested values. */
function compact<T extends Rec>(o: T): T {
  const out: Rec = {}
  for (const [k, v] of Object.entries(o)) if (v !== undefined) out[k] = v
  return out as T
}
function jsonSafe(v: unknown): JsonValue {
  try { return JSON.parse(JSON.stringify(v ?? null)) as JsonValue } catch { return null }
}

const DENY_KINDS = new Set(['reject_once', 'reject_always', 'deny', 'decline', 'cancel', 'abort'])
const synthesized = (): ApprovalOption[] => [
  { id: 'allow_once', kind: 'allow_once', name: 'Allow once' },
  { id: 'deny', kind: 'deny', name: 'Deny' },
]

export interface AppRequestDetails {
  action?: string; detail?: string; callId?: string
  options?: ApprovalOption[]; optionsSource?: 'native' | 'synthesized'
  questions?: AppQuestion[]
}

function choicesFromSchemaNode(node: unknown): { id: string; label: string; hint?: string }[] {
  if (!isRec(node)) return []
  const alts = Array.isArray(node.oneOf) ? node.oneOf : Array.isArray(node.anyOf) ? node.anyOf : null
  if (alts) {
    const opts = recs(alts).flatMap((a) => {
      const v = a.const !== undefined ? a.const : (Array.isArray(a.enum) && a.enum.length === 1 ? a.enum[0] : undefined)
      if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') return []
      const id = String(v)
      const label = str(a.title) ?? id
      const hint = str(a.description)
      return [compact({ id, label, hint: hint && hint !== label ? hint : undefined })]
    })
    if (opts.length) return opts
  }
  if (Array.isArray(node.enum)) {
    const names = Array.isArray(node.enumNames) ? node.enumNames : []
    return node.enum
      .filter((x): x is string | number | boolean => typeof x === 'string' || typeof x === 'number' || typeof x === 'boolean')
      .map((x, i) => ({ id: String(x), label: typeof names[i] === 'string' && names[i].trim() ? names[i] : String(x) }))
  }
  return []
}

function elicitationQuestion(message: string | undefined, schema: unknown): AppQuestion[] {
  if (!isRec(schema) || !isRec(schema.properties) || Object.keys(schema.properties).length === 0) {
    const q: AppQuestion = { id: 'q1', text: message ?? '', options: [], ...(schema !== undefined && schema !== null ? { schema: jsonSafe(schema) } : {}) }
    return [q]
  }
  const props = schema.properties
  const required = new Set(Array.isArray(schema.required) ? schema.required.filter((x): x is string => typeof x === 'string') : [])
  const parsed = Object.entries(props).map(([key, raw]) => {
    const prop = isRec(raw) ? raw : {}
    const multi = prop.type === 'array'
    const options = multi ? choicesFromSchemaNode(prop.items) : choicesFromSchemaNode(prop)
    return { key, prop, multi, options }
  })
  const companion = new Map<string, string>()
  const consumed = new Set<string>()
  for (const p of parsed) {
    if (p.options.length === 0) continue
    const otherKey = `${p.key}_other`
    const od = props[otherKey]
    if (
      Object.prototype.hasOwnProperty.call(props, otherKey)
      && !required.has(otherKey)
      && isRec(od)
      && (od.type === undefined || od.type === 'string')
      && !Array.isArray(od.enum) && !Array.isArray(od.oneOf) && !Array.isArray(od.anyOf) && !isRec(od.items)
    ) {
      companion.set(p.key, otherKey)
      consumed.add(otherKey)
    }
  }
  const kept = parsed.filter((p) => !consumed.has(p.key)).slice(0, 50)
  return kept.map((p, idx): AppQuestion => {
    const desc = str(p.prop.description)
    const title = str(p.prop.title)
    const fallbackText = kept.length === 1 && message ? message : p.key
    const text = desc ?? title ?? fallbackText
    const header = title && desc && title !== desc ? title : undefined
    const allowOther = companion.has(p.key) ? true : p.options.length === 0 ? true : undefined
    return compact({
      id: p.key,
      text,
      header,
      options: p.options,
      multi: p.multi ? true : undefined,
      allowOther,
      schema: idx === 0 ? jsonSafe(schema) : undefined,
    })
  })
}

/**
 * Read what a runtime→app request asks out of its native body. Shapes (per OAR observe/app-requests.ts docs and the
 * vendor schemas cited there; field names marked * were not re-verified against live traffic):
 *  - ACP `session/request_permission`: {toolCall:{toolCallId,title,rawInput}, options:[{optionId,name,kind}]}  → native options
 *  - claude `can_use_tool` (whole control_request frame): {request:{tool_name,input,tool_use_id,permission_suggestions}} → synthesized allow/deny (+always if suggestions)
 *  - claude `elicitation`: {request:{message, requested_schema}} → question
 *  - codex `item/commandExecution/requestApproval`: {itemId, command, availableDecisions*}; fileChange/permissions: {itemId, reason}
 *  - codex `item/tool/requestUserInput`: {questions:[{id,header,question,isOther,isSecret,options:[{label,description}]}]}*
 *  - codex `mcpServer/elicitation/request`, ACP `elicitation/create`: {message, requestedSchema} → question
 * Unknown types return `{}` (shown by type only, never guessed).
 */
export function describeAppRequest(type: string, native: unknown): AppRequestDetails {
  const b = isRec(native) ? native : {}
  const kind = appRequestKind(type)
  if (kind === 'service' || kind === 'unknown') return {}
  switch (type) {
    case 'session/request_permission': {
      const tc = isRec(b.toolCall) ? b.toolCall : {}
      const opts = recs(b.options).flatMap((o): ApprovalOption[] => {
        const id = str(o.optionId); if (!id) return []
        const nk = str(o.kind) ?? ''
        return [{ id, kind: DENY_KINDS.has(nk) ? 'deny' : nk === 'allow_always' ? 'allow_always' : 'allow_once', name: str(o.name) ?? id, ...(nk ? { nativeKind: nk } : {}) }]
      })
      return compact({ action: str(tc.title), callId: str(tc.toolCallId), options: opts.length ? opts : synthesized(), optionsSource: opts.length ? 'native' as const : 'synthesized' as const })
    }
    case 'can_use_tool': {
      const r = isRec(b.request) ? b.request : {}
      const options = synthesized()
      if (Array.isArray(r.permission_suggestions) && r.permission_suggestions.length > 0) options.splice(1, 0, { id: 'allow_always', kind: 'allow_always', name: 'Always allow' })
      const input = r.input !== undefined ? clip(JSON.stringify(r.input) ?? '', 500) : undefined
      return compact({ action: str(r.tool_name), detail: input, callId: str(r.tool_use_id), options, optionsSource: 'synthesized' as const })
    }
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval':
    case 'item/permissions/requestApproval': {
      const decisions = Array.isArray(b.availableDecisions) ? b.availableDecisions.filter((d): d is string => typeof d === 'string') : []
      const map = (d: string): ApprovalOption | null => d === 'accept' ? { id: d, kind: 'allow_once', name: 'Allow once', nativeKind: d }
        : d === 'acceptForSession' ? { id: d, kind: 'allow_always', name: 'Allow for session', nativeKind: d }
        : d === 'decline' || d === 'cancel' ? { id: d, kind: 'deny', name: d === 'cancel' ? 'Cancel' : 'Deny', nativeKind: d } : null
      const native2 = decisions.map(map).filter((o): o is ApprovalOption => o !== null)
      const action = type.startsWith('item/commandExecution') ? str(b.command) : type.startsWith('item/fileChange') ? 'file change' : 'permissions'
      return compact({ action, detail: str(b.reason), callId: str(b.itemId), options: native2.length ? native2 : synthesized(), optionsSource: native2.length ? 'native' as const : 'synthesized' as const })
    }
    case 'item/tool/requestUserInput': {
      const questions = recs(b.questions).map((q, i): AppQuestion => compact({
        id: str(q.id) ?? `q${String(i + 1)}`, text: str(q.question) ?? '', header: str(q.header),
        options: recs(q.options).flatMap((o) => { const l = str(o.label); return l ? [compact({ id: l, label: l, hint: str(o.description) })] : [] }),
        secret: q.isSecret === true ? true : undefined, allowOther: q.isOther === true ? true : undefined,
      }))
      return compact({ callId: str(b.itemId), questions })
    }
    case 'elicitation': { const r = isRec(b.request) ? b.request : {}; return { questions: elicitationQuestion(str(r.message), r.requested_schema ?? r.requestedSchema) } }
    case 'mcpServer/elicitation/request':
    case 'elicitation/create': return compact({ callId: str(b.toolCallId), questions: elicitationQuestion(str(b.message), b.requestedSchema) })
    default: return {}
  }
}

/** Recover the real decision from OAR's automatic answer (never invents one: `unknown` when unreadable). */
export function describeAppAnswer(native: unknown, options?: readonly ApprovalOption[]): { decision: 'allow_once' | 'allow_always' | 'deny' | 'cancelled' | 'unknown'; optionId?: string } {
  const b = isRec(native) ? native : {}
  const outcome = isRec(b.outcome) ? b.outcome : null // ACP RequestPermissionResponse
  if (outcome) {
    if (outcome.outcome === 'cancelled') return { decision: 'cancelled' }
    const optionId = str(outcome.optionId)
    if (optionId) {
      const o = options?.find((x) => x.id === optionId)
      return { decision: o ? o.kind : 'unknown', optionId }
    }
  }
  const resp = isRec(b.response) ? b.response : b
  const v = str(resp.behavior) ?? str(resp.decision)
  if (v === 'allow' || v === 'accept') return { decision: 'allow_once' }
  if (v === 'acceptForSession') return { decision: 'allow_always' }
  if (v === 'deny' || v === 'decline') return { decision: 'deny' }
  if (v === 'cancel') return { decision: 'cancelled' }
  return { decision: 'unknown' }
}

// ── the mapper ────────────────────────────────────────────────────────────────────────────────────────────────────
function envelopeOf(e: OarEnvelope, ctx?: FromOarContext): DraftEnvelope {
  return compact({
    sessionId: e.sessionId,
    agentPath: [...e.agentPath],
    spanId: e.spanId,
    receivedAt: e.receivedAt,
    source: compact({ streamId: ctx?.streamId, seq: e.seq, index: ctx?.index }),
    elided: e.elided === true ? true as const : undefined,
  })
}

/** Event kinds passed through unchanged (OAR field names == protocol field names). */
const PASS_THROUGH = new Set([
  'user_message', 'turn_active', 'turn_ended', 'input_queued', 'input_handled', 'input_dropped', 'input_withdrawn', 'control_rejected',
  'text_delta', 'reasoning', 'tool_call_started', 'tool_call_input', 'tool_call_input_delta', 'tool_call_progress', 'tool_call_ended',
  'session_linked', 'task_started', 'task_updated', 'task_ended', 'compaction_started', 'compaction_ended', 'retry', 'usage', 'model',
  'effort', 'service_tier', 'goal_changed', 'app_request_cancelled', 'released', 'exited', 'turn_started',
])

/**
 * Map one OAR flat event to one protocol draft. Pure; never throws for well-formed JSON-ish input.
 * Output always satisfies `SessionEventDraftSchema` for the kinds listed in PASS_THROUGH when the OAR event itself is valid.
 */
export function fromOar(e: OarEvent, ctx?: FromOarContext): SessionEventDraft {
  const { sessionId: _s, agentPath: _a, spanId: _sp, seq: _q, receivedAt: _r, elided: _el, ...body } = e
  const env = envelopeOf(e, ctx)
  const kind = e.kind
  if (kind === 'app_request') {
    const type = str(body.type) ?? 'unknown'
    const requestId = String(body.requestId)
    const d = describeAppRequest(type, ctx?.appRequests?.get(requestId)?.native)
    return { ...env, kind: 'app_request', requestId, type, requestKind: appRequestKind(type), ...d } as SessionEventDraft
  }
  if (kind === 'app_answered') {
    const requestId = String(body.requestId)
    const native = ctx?.appAnswers?.get(requestId)
    const info = ctx?.appRequests?.get(requestId)
    const opts = info ? describeAppRequest(info.type, info.native).options : undefined
    const a = native === undefined ? undefined : describeAppAnswer(native, opts)
    return { ...env, kind: 'app_answered', requestId, by: 'auto', ...(a ? { decision: a.decision, ...(a.optionId ? { optionId: a.optionId } : {}) } : {}) } as SessionEventDraft
  }
  if (PASS_THROUGH.has(kind)) return { ...compact(body), ...env } as SessionEventDraft
  return { ...env, kind: 'unknown_runtime_event', originalKind: kind, raw: jsonSafe(body) }
}

/**
 * Map one OAR record (what `Session.rawEvents()` delivers). Frames expand into one draft per read-out event (sharing `seq`,
 * ordered by `source.index`); `toApp` request records become full `app_request`s (the body is on the record, so options and
 * questions are exact); `answered` / `exited` / `released` / `rejected` responses become their events. Other records
 * (open/opened/accepted/cleanup, toRuntime requests other than prompt) produce nothing.
 * Feed EITHER events (`fromOar`) OR records (`fromOarRecord`) for a session, never both: `events()` already derives the same facts.
 */
export function fromOarRecord(r: OarRecord, ctx?: FromOarContext): SessionEventDraft[] {
  switch (r.kind) {
    case 'frame': return r.body.events.map((ev, index) => fromOar(
      { sessionId: r.sessionId, agentPath: r.agentPath, spanId: r.spanId, seq: r.seq, receivedAt: r.receivedAt, ...(r.body.elided ? { elided: true as const } : {}), ...ev },
      { ...ctx, index },
    ))
    case 'request': {
      if (r.direction === 'toApp' && r.body.kind === 'native') {
        const type = str(r.body.type) ?? 'unknown'
        const d = describeAppRequest(type, r.body.native)
        return [{ ...envelopeOf(r, ctx), kind: 'app_request', requestId: r.id, type, requestKind: appRequestKind(type), ...d } as SessionEventDraft]
      }
      if (r.direction === 'toRuntime' && r.body.kind === 'prompt') {
        return [{ ...envelopeOf(r, ctx), kind: 'turn_started', requestId: r.id, input: String(r.body.input ?? '') } as SessionEventDraft]
      }
      return []
    }
    case 'response': {
      const env = envelopeOf(r, ctx)
      switch (r.body.kind) {
        case 'answered': {
          const native = r.body.native
          const req = ctx?.appRequests?.get(r.requestId)
          const opts = req ? describeAppRequest(req.type, req.native).options : undefined
          const a = describeAppAnswer(native, opts)
          return [{ ...env, kind: 'app_answered', requestId: r.requestId, by: 'auto', decision: a.decision, ...(a.optionId ? { optionId: a.optionId } : {}) } as SessionEventDraft]
        }
        case 'exited': return [{ ...env, kind: 'exited', code: (r.body.code as number | null) ?? null, ...(str(r.body.reason) ? { reason: str(r.body.reason) } : {}) } as SessionEventDraft]
        case 'released': return [{ ...env, kind: 'released', reason: r.body.reason, nativeTurnMayContinue: true, workStartedAfterCleanupMayContinue: true } as SessionEventDraft]
        case 'rejected': return [{ ...env, kind: 'control_rejected', requestId: r.requestId, action: ctx?.requestActions?.get(r.requestId) ?? 'unknown', code: String(r.body.code), reason: String(r.body.reason ?? '') } as SessionEventDraft]
        default: return []
      }
    }
  }
}
