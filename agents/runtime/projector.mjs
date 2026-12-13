// Own protocol projection from DSH 0.2.2 AssistantStreamFrame/session/event contracts.
// Live deltas are append-only; durable snapshots reconcile only a matching suffix.
import { nativeQuestionReply, canonicalizeToolStart, deriveDiffs, boundText } from '@anywhereai/protocol'
/** session/event types this projector maps; everything else becomes a visible `notice`, never a silent drop. */
const KNOWN_EVENT_TYPES = new Set([
  'user/message', 'turn/start', 'assistant/message', 'assistant/attempt', 'tool/ptc-dispatch-start', 'tool/ptc-dispatch',
  'compaction/start', 'compaction/end', 'tool/call', 'tool/result', 'turn/end',
  'command/run', 'command/done', 'plan/mode', 'request/context',
])
/**
 * DSH core + plugin events that are runtime bookkeeping, not conversation:
 * step/request lifecycle, prompt/context assembly, approval policies, sandbox and
 * preset selection, inbox splicing, titles, retries, team/job/feedback records.
 * Their user-visible effects reach us as the mapped events above or as native
 * requests; rendering each one as a row (the old fallback) spammed the transcript.
 */
const QUIET_EVENT_TYPES = new Set([
  'step/start', 'step/end', 'request/header', 'system/message', 'developer/message',
  'session/end-seed', 'agent/inbox/spliced', 'model/selection', 'sandbox/mode', 'agent-preset/selected',
  'job/registered', 'job/settled', 'image/offload',
  'session/title', 'session/title-llm-request', 'todo/write', 'working-directory/change',
  'approval/asked', 'approval/decided', 'approval/policy', 'permission/preset',
  'subagent/descriptor', 'subagent/catalog', 'subagent/model-selection-policy',
  'compaction/summary', 'compaction/prune', 'feedback/record', 'feedback/message-put', 'feedback/message-delete',
  'llm/retry', 'llm/retry-started', 'team/member', 'team/task', 'team/message/queued', 'team/message/delivered',
  'goal/change', 'schedule/change', 'session-log-deepseek/delivery-accepted', 'workspace/changes',
  'usage', 'model/settings', 'turn/step', 'stream/start', 'stream/end',
])
const VALID_ATTACHMENT_KINDS = new Set(['image', 'file', 'paste'])
function normalizeWireAttachments(attachments) {
  if (!Array.isArray(attachments) || attachments.length === 0) return []
  const out = []
  for (const a of attachments) {
    if (!a || typeof a !== 'object') continue
    const id = typeof a.id === 'string' && a.id !== '' ? a.id.slice(0, 200) : undefined
    const name = typeof a.name === 'string' ? a.name.slice(0, 500) : undefined
    if (!id || name === undefined) continue
    const kind = VALID_ATTACHMENT_KINDS.has(a.kind) ? a.kind : 'file'
    out.push({
      id,
      name,
      kind,
      ...(typeof a.mediaType === 'string' && a.mediaType !== '' ? { mediaType: a.mediaType.slice(0, 100) } : {}),
      ...(typeof a.size === 'number' && Number.isFinite(a.size) && a.size >= 0 ? { size: a.size } : {}),
      ...(typeof a.ref === 'string' && a.ref !== '' ? { ref: a.ref.slice(0, 2_000) } : {}),
    })
    if (out.length >= 50) break
  }
  return out
}
export function attachmentsOf(content) {
  if (!Array.isArray(content)) return []
  const out = []
  for (const b of content) {
    if (!b || typeof b !== 'object') continue
    if (b.type === 'image') {
      if (b.attachment && typeof b.attachment === 'object') {
        const att = b.attachment
        const id = String(att.attachmentId ?? att.id ?? `img-${out.length + 1}`).slice(0, 200)
        const name = String(att.name || 'image').slice(0, 500)
        const size = typeof att.bytes === 'number' && att.bytes >= 0 ? att.bytes : (typeof att.size === 'number' && att.size >= 0 ? att.size : undefined)
        out.push({
          id,
          name,
          kind: 'image',
          ...(typeof att.mediaType === 'string' && att.mediaType !== '' ? { mediaType: att.mediaType.slice(0, 100) } : {}),
          ...(size !== undefined ? { size } : {}),
        })
      } else if (typeof b.data === 'string' || typeof b.mediaType === 'string' || typeof b.url === 'string') {
        const id = String(b.id ?? `img-${out.length + 1}`).slice(0, 200)
        const name = String(b.name || 'image').slice(0, 500)
        out.push({
          id,
          name,
          kind: 'image',
          ...(typeof b.mediaType === 'string' && b.mediaType !== '' ? { mediaType: b.mediaType.slice(0, 100) } : {}),
        })
      }
    } else if (b.type === 'file' && b.attachment && typeof b.attachment === 'object') {
      const att = b.attachment
      const id = String(att.attachmentId ?? att.id ?? `file-${out.length + 1}`).slice(0, 200)
      const name = String(att.name || 'file').slice(0, 500)
      const size = typeof att.bytes === 'number' && att.bytes >= 0 ? att.bytes : (typeof att.size === 'number' && att.size >= 0 ? att.size : undefined)
      out.push({
        id,
        name,
        kind: 'file',
        ...(size !== undefined ? { size } : {}),
      })
    }
    if (out.length >= 50) break
  }
  return out
}
const HOST_INJECTED_ATTACHMENT_RE = /^\[Attached (image|file): (.+?)(?: \(([^)]+)\))?(?: at (.+))?\]$/
function parseHostInjectedAttachmentLine(rawLine) {
  if (typeof rawLine !== 'string') return undefined
  const line = rawLine.trim()
  const m = HOST_INJECTED_ATTACHMENT_RE.exec(line)
  if (!m) return undefined
  const kind = m[1] === 'image' ? 'image' : 'file'
  const name = m[2].trim()
  const meta = m[3] ?? ''
  const pathPart = m[4] ?? ''
  const hasAttachmentId = /(?:^|,\s*)attachment_id=([^\s,)]+)/.exec(meta)
  const hasUnavailable = /(?:^|,\s*)unavailable on host$/.test(meta)
  // Guard against stripping arbitrary user prose that happens to start with "[Attached file: ...]":
  // only match lines with our structured markers (`attachment_id=...`, `unavailable on host`, or ` at <path>`).
  if (!hasAttachmentId && !hasUnavailable && pathPart === '') return undefined
  const id = hasAttachmentId ? hasAttachmentId[1].trim() : undefined
  const firstMeta = meta.split(',')[0]?.trim() ?? ''
  const mediaType = firstMeta && !firstMeta.startsWith('attachment_id=') && firstMeta !== 'unavailable on host' && firstMeta.includes('/')
    ? firstMeta
    : undefined
  return {
    kind,
    name: name.slice(0, 500),
    ...(id ? { id: id.slice(0, 200) } : {}),
    ...(mediaType ? { mediaType: mediaType.slice(0, 100) } : {}),
  }
}

function extractCleanedUserTextAndRefs(content, maxStripCount = 50) {
  const recovered = []
  if (typeof content === 'string') {
    const parsed = maxStripCount > 0 ? parseHostInjectedAttachmentLine(content) : undefined
    if (parsed) {
      recovered.push(parsed)
      return { text: '', recovered }
    }
    return { text: content, recovered }
  }
  if (!Array.isArray(content)) return { text: '', recovered }
  const skip = new Set()
  let stripped = 0
  for (let i = content.length - 1; i >= 0 && stripped < maxStripCount; i--) {
    const b = content[i]
    if (!b || typeof b !== 'object' || b.type !== 'text') continue
    const parsed = parseHostInjectedAttachmentLine(b.text)
    if (parsed) {
      skip.add(i)
      recovered.unshift(parsed)
      stripped += 1
    } else {
      break
    }
  }
  let out = ''
  for (let i = 0; i < content.length; i++) {
    const b = content[i]
    if (!skip.has(i) && b?.type === 'text') out += b.text ?? ''
  }
  return { text: out, recovered }
}
const commonPrefix=(a,b)=>{let i=0;while(i<a.length&&i<b.length&&a[i]===b[i])i++;return i}
const finiteNonNeg=(v)=>{const n=Number(v);return Number.isFinite(n)&&n>=0?n:0}
const finitePos=(v)=>{const n=Number(v);return Number.isFinite(n)&&n>0?Math.round(n):undefined}
function extractAssistantUsage(d){
  if(d?.usage&&typeof d.usage==='object')return d.usage
  if(Array.isArray(d?.stream)){
    for(let i=d.stream.length-1;i>=0;i--){
      const chunk=d.stream[i]
      if(chunk?.type==='usage'&&chunk.usage&&typeof chunk.usage==='object')return chunk.usage
    }
  }
  return undefined
}
const SILENT_REPLY_TOKENS = ['[NO_REPLY]', '[PASS]']
export function isSilentNoReplyText(text) {
  if (typeof text !== 'string') return false
  const clean = text.trim().replace(/^`+|`+$/g, '').trim()
  return /^\[(?:NO_REPLY|PASS)\](?:[^\s\p{P}\p{S}]?[\s\p{P}\p{S}]*)$/iu.test(clean)
}
function isPotentialSilentReplyPrefix(buf) {
  if (typeof buf !== 'string') return false
  const trimmedStart = buf.trimStart().replace(/^`+/, '')
  if (trimmedStart === '') return buf.length <= 5
  if (trimmedStart.length > 16) return false
  const upper = trimmedStart.toUpperCase()
  return SILENT_REPLY_TOKENS.some((tok) => tok.startsWith(upper) || (upper.startsWith(tok) && upper.slice(tok.length).replace(/`+$/g, '').trim() === ''))
}
export function isSilentBotRelayMessage(message) {
  if (!message || typeof message !== 'object') return false
  if (message.source?.kind !== 'bot' || message.source?.roomId) return false
  const raw = textOf(message.content).trim()
  if (raw === '') return false
  const isReplyRole = message.source?.role === 'reply'
  const isRelayReply = message.source?.form === 'relay' && raw.startsWith('[Reply from ')
  if (!isReplyRole && !isRelayReply) return false
  const nl = raw.indexOf('\n')
  const body = nl >= 0 && raw.startsWith('[Reply from ') ? raw.slice(nl + 1).trim() : raw
  return isSilentNoReplyText(body)
}

export class DshProjector {
  constructor(emit) {
    this.emit = emit; this.attempt = undefined; this.text = ''; this.silentPrefixBuf = ''; this.reasoning = ''
    this.messageId = ''; this.turnRunning = false; this.compacting = false; this.lastSeq = -1; this.lastChunk = -1
    this.tools = new Set()
    /** Track started DSH tool calls so tool/result can attach derived diffs & exitCode consistently with Claude/Codex/ACP. */
    this.toolMeta = new Map()
    /** Track active DSH command/run entries by commandId so command/done correlates name/args/planMode. */
    this.pendingCommands = new Map()
    /** Track projected commandIds so adapter does not emit duplicate command_result drafts. */
    this.projectedCommandIds = new Set()
    /** Track commandIds whose command_result is emitted by DeviceNode from executeCommand() return value. */
    this.suppressedCommandIds = new Set()
    /** Last projected planMode from `plan/mode` events. */
    this.lastPlanMode = undefined
    /** Latest context window size from `request/context` or host session seed. */
    this.contextWindow = undefined
    /** Current DSH turn (from `turn/start`); used to keep native attempt ids unique across turns. */
    this.turn = 0
    /** Unknown event types already reported for this session: one row per kind, never one per occurrence. */
    this.unknown = new Set()
  }
  get running() {
    return this.turnRunning || this.compacting
  }
  set running(v) {
    const next = Boolean(v)
    this.turnRunning = next
    if (!next) this.compacting = false
  }
  expectInput(inputId, text, origin, attachments) {
    const cleanAtts = normalizeWireAttachments(attachments)
    this.expectedInput = {
      inputId,
      text: typeof text === 'string' ? text : '',
      ...(origin ? { origin } : {}),
      ...(cleanAtts.length > 0 ? { attachments: cleanAtts } : {}),
    }
  }
  clearExpectedInput(inputId) {
    if (!inputId || this.expectedInput?.inputId === inputId) this.expectedInput = undefined
  }
  hasCommandResult(commandId) {
    return typeof commandId === 'string' && commandId !== '' && this.projectedCommandIds.has(commandId)
  }
  suppressCommandResult(commandId) {
    if (typeof commandId !== 'string' || commandId === '') return
    if (this.suppressedCommandIds.size >= 500) {
      const oldest = this.suppressedCommandIds.values().next().value
      if (oldest !== undefined) this.suppressedCommandIds.delete(oldest)
    }
    this.suppressedCommandIds.add(commandId)
  }
  syncPlanMode(planMode) {
    if (typeof planMode === 'boolean') this.lastPlanMode = planMode
  }
  syncContextWindow(contextWindow) {
    const cw = finitePos(contextWindow)
    if (cw !== undefined) this.contextWindow = cw
  }
  notice(code, details) { this.emit({ kind: 'notice', tone: 'error', code, ...(details ? { details } : {}) }) }
  stream(frame) {
    if (frame?.type === 'start') {
      this.turnRunning = true
      if (frame.attemptId === this.attempt) return
      this.attempt = frame.attemptId; this.text = ''; this.silentPrefixBuf = ''; this.reasoning = ''
      // DSH attempt ids (`session-…:N`) restart their counter per turn, so the raw id repeats across turns. Prefix the turn:
      // the UI keys text/thought nodes by this id, and a repeat would append a later answer to an older message.
      this.messageId = String(this.turn) + ':' + String(frame.attemptId); this.lastChunk = -1
      return
    }
    if (frame?.type === 'chunk' && typeof frame.attemptId === 'string' && frame.attemptId !== '') {
      // Even when `turn/start` and stream `start` were missed (e.g. newly created Bot kickoff before observer bind),
      // receiving live stream chunks proves a turn is actively running until `turn/end` settles it.
      this.turnRunning = true
    }
    if (frame?.attemptId !== this.attempt) return
    if (frame.type === 'end') {
      if (frame.outcome?.kind === 'abandoned') { this.notice('E_DSH_ATTEMPT_ABANDONED'); this.attempt = undefined; this.silentPrefixBuf = '' }
      return
    }
    if (frame.type !== 'chunk') return
    if (Number.isSafeInteger(frame.index)) {
      if (frame.index <= this.lastChunk) return
      if (frame.index !== this.lastChunk + 1) this.notice('E_DSH_STREAM_GAP')
      this.lastChunk = frame.index
    }
    const c = frame.chunk
    if (c?.type === 'text-delta' && typeof c.text === 'string') {
      if (this.text === '') {
        const cand = this.silentPrefixBuf + c.text
        if (isPotentialSilentReplyPrefix(cand)) {
          this.silentPrefixBuf = cand
        } else {
          this.silentPrefixBuf = ''
          this.text = cand
          this.emit({ kind: 'text_delta', messageId: this.messageId, text: cand })
        }
      } else {
        this.text += c.text
        this.emit({ kind: 'text_delta', messageId: this.messageId, text: c.text })
      }
    }
    if (c?.type === 'reasoning-delta' && typeof c.text === 'string') { this.reasoning += c.text; this.emit({ kind: 'reasoning', messageId: this.messageId, content: { kind: 'text', text: c.text } }) }
  }
  reconcile(full, previous, kind, messageId) {
    if (!full.startsWith(previous)) {
      // Reasoning is folded process text, and providers (OpenAI Responses reasoning summaries) persist it with different
      // separators than they stream: never a user-facing error. Answer text only fails when something is really missing;
      // a stream that carries extra trailing whitespace over the persisted message loses nothing.
      if (kind === 'reasoning') return
      if (previous.startsWith(full) && previous.slice(full.length).trim() === '') return
      this.notice('E_DSH_STREAM_MISMATCH', { part: kind, streamed: previous.length, persisted: full.length, common: commonPrefix(full, previous) }); return
    }
    const suffix = full.slice(previous.length)
    if (!suffix) return
    this.emit(kind === 'text_delta' ? { kind, messageId, text: suffix } : { kind, messageId, content: { kind: 'text', text: suffix } })
  }
  event(event) {
    if (!event || typeof event !== 'object') return
    // session/event is a durable sequence. A replayed closer or tool result
    // must not become another digest turn after a transport recovery.
    if (Number.isSafeInteger(event.seq)) { if (event.seq <= this.lastSeq) return; this.lastSeq = event.seq }
    const d = event.data ?? {}
    if (event.type === 'user/message') {
      // DSH's user data IS the UserMessage; assistant/tool data wraps message.
      const message = d.message ?? d
      const source = message.source?.kind
      const anywhereKind = typeof message.source?.anywhereKind === 'string' ? message.source.anywhereKind : undefined
      // Hidden Anywhere context/digest/kickoff/update/handoff injections (even when carried as `source.kind === 'bot'` for ds-bot part-switch safety)
      // must never appear as user prompts in the transcript.
      if (anywhereKind === 'anywhere-daily-digest' || anywhereKind === 'anywhere-vault-feedback' || anywhereKind === 'anywhere-digest' || anywhereKind === 'anywhere-vault' || anywhereKind === 'anywhere-memory' || anywhereKind === 'anywhere-time' || anywhereKind === 'anywhere-bot-kickoff' || anywhereKind === 'anywhere-bot-update') return
      if (source === 'bot' && (message.source?.role === 'kickoff' || message.source?.role === 'update' || message.source?.role === 'handoff' || message.source?.handoff === true)) return
      if (isSilentBotRelayMessage(message)) return
      // Board/time/guide injections are context, never another human prompt.
      if (source !== undefined && source !== 'user' && source !== 'anywhere-event' && source !== 'user-question-reply' && source !== 'bot' && source !== 'agent-message' && source !== 'subagent-settled') return
      const rawInput = textOf(message.content)
      const nativeAtts = attachmentsOf(message.content)
      const reply = nativeQuestionReply(rawInput)
      const safeNativeId = message.id ? String(message.id).slice(0, 200) : undefined
      if (reply) {
        this.emit({
          kind: 'user_message',
          input: boundText(rawInput, 1_000_000, { mode: 'head-tail' }).text,
          evidence: 'conversation',
          ...(safeNativeId ? { nativeMessageId: safeNativeId } : {}),
        })
        return
      }
      const pendingExpected = source === undefined || source === 'user' || anywhereKind === 'anywhere-event' ? this.expectedInput : undefined
      const cleaned = extractCleanedUserTextAndRefs(message.content, pendingExpected?.attachments?.length || 50)
      if (rawInput !== '' || nativeAtts.length > 0 || cleaned.recovered.length > 0 || (pendingExpected?.attachments?.length ?? 0) > 0) {
        const expected = pendingExpected
        if (expected) this.expectedInput = undefined
        let matched = expected !== undefined && (expected.text === rawInput || expected.text.trim() === rawInput.trim())
        let resolvedInput = rawInput
        if (!matched && expected !== undefined && (expected.attachments?.length ?? 0) > 0) {
          if (expected.text === cleaned.text || expected.text.trim() === cleaned.text.trim()) {
            matched = true
            resolvedInput = expected.text === cleaned.text ? cleaned.text : expected.text
          }
        } else if (expected === undefined && cleaned.recovered.length > 0) {
          resolvedInput = cleaned.text
        }
        const recoveredAtts = cleaned.recovered.map((r, idx) => ({
          id: r.id ?? `att-ref-${idx + 1}`,
          name: r.name,
          kind: r.kind,
          ...(r.mediaType ? { mediaType: r.mediaType } : {}),
          ...(r.id && /^att_[A-Za-z0-9_-]+$/.test(r.id) ? { ref: `/api/v1/attachments/${r.id}` } : {}),
        }))
        const fallbackAtts = nativeAtts.length > 0
          ? nativeAtts.map((na, idx) => {
              const rec = recoveredAtts[idx]
              if (!na.ref && rec?.ref && (rec.name === na.name || recoveredAtts.length === nativeAtts.length)) {
                return { ...na, id: rec.id, ref: rec.ref, ...(rec.mediaType && !na.mediaType ? { mediaType: rec.mediaType } : {}) }
              }
              return na
            })
          : recoveredAtts
        const attachments = matched && expected?.attachments?.length ? expected.attachments : fallbackAtts
        // Delivery provenance wins (a Chief-sent message carries {kind:'automation',source:'chief'}); otherwise derive it
        // from the engine's own source so hub wake batches and agent-to-agent messages keep their identity.
        const rawAnywhereOrigin = message.source?.anywhereOrigin
        const anywhereOrigin = rawAnywhereOrigin && typeof rawAnywhereOrigin === 'object' && typeof rawAnywhereOrigin.kind === 'string'
          ? {
              kind: rawAnywhereOrigin.kind,
              ...(typeof rawAnywhereOrigin.source === 'string' && rawAnywhereOrigin.source !== '' ? { source: rawAnywhereOrigin.source.slice(0, 200) } : {}),
            }
          : undefined
        const origin = matched && expected?.origin !== undefined ? expected.origin
          : anywhereOrigin !== undefined ? anywhereOrigin
          : (anywhereKind === 'anywhere-event' || source === 'anywhere-event') ? { kind: 'automation', source: 'chief-events' }
          : ['bot', 'agent-message', 'subagent-settled'].includes(source) ? { kind: 'automation', source: 'agent:' + String(message.source?.senderName ?? message.source?.senderSessionId ?? source).slice(0, 150) }
          : { kind: 'user' }
        const safeInputId = matched && typeof expected.inputId === 'string' && expected.inputId !== ''
          ? expected.inputId.slice(0, 200)
          : (typeof message.source?.anywhereInputId === 'string' && message.source.anywhereInputId !== '' ? message.source.anywhereInputId.slice(0, 200) : undefined)
        this.emit({
          kind: 'user_message',
          input: boundText(resolvedInput, 1_000_000, { mode: 'head-tail' }).text,
          ...(safeInputId ? { inputId: safeInputId } : {}),
          ...(safeNativeId ? { nativeMessageId: safeNativeId } : {}),
          ...(attachments.length > 0 ? { attachments } : {}),
          evidence: matched ? 'acknowledged' : 'conversation',
          origin,
        })
      }
    }
    if (event.type === 'request/context') {
      this.syncContextWindow(d.contextWindow)
      return
    }
    if (event.type === 'step/start') { this.turnRunning = true; return }
    if (event.type === 'turn/start') { this.turnRunning = true; this.turn = Number.isSafeInteger(d.turn) ? d.turn : this.turn + 1; this.emit({ kind: 'turn_started' }) }
    if (event.type === 'assistant/message') {
      this.turnRunning = true
      const id = this.messageId || String(this.turn) + ':' + String(d.message?.id ?? `dsh-${event.seq ?? this.lastSeq}`)
      const fullText = textOf(d.message?.content)
      if (this.silentPrefixBuf !== '' && this.text === '') {
        this.silentPrefixBuf = ''
      }
      if (isSilentNoReplyText(fullText)) {
        // Emit the finalized silent token once (no streaming flicker) so transcript/UI hides the bubble cleanly.
        if (this.text === '') {
          this.emit({ kind: 'text_delta', messageId: id, text: fullText.trim() })
        }
      } else {
        this.reconcile(fullText, this.text, 'text_delta', id)
      }
      this.reconcile(textOf(d.message?.content, 'reasoning'), this.reasoning, 'reasoning', id)
      this.text = ''; this.silentPrefixBuf = ''; this.reasoning = ''; this.attempt = undefined; this.messageId = ''
      const u = extractAssistantUsage(d)
      if (u) {
        const input = finiteNonNeg(u.inputTokens)
        const output = finiteNonNeg(u.outputTokens)
        const cacheRead = finiteNonNeg(u.cacheReadTokens)
        const cacheWrite = finiteNonNeg(u.cacheWriteTokens)
        const reasoning = finiteNonNeg(u.reasoningTokens)
        // DSH TokenUsage counts are disjoint: inputTokens excludes cached reads/writes,
        // so prompt occupancy matches DSH token-meter's `inputTokens + cacheReadTokens + cacheWriteTokens`.
        const contextTokens = input + cacheRead + cacheWrite
        const cw = finitePos(d.contextWindow) ?? finitePos(this.contextWindow)
        const percent = cw !== undefined && contextTokens > 0
          ? Math.min(100, Math.round((contextTokens / cw) * 1000) / 10)
          : null
        if (contextTokens > 0 || output > 0) {
          this.emit({
            kind: 'usage',
            usage: {
              ...(contextTokens > 0 ? { context: { tokens: contextTokens, contextWindow: cw ?? null, percent } } : {}),
              tokens: {
                input,
                output,
                ...(reasoning > 0 ? { reasoning } : {}),
                ...(cacheRead > 0 ? { cacheRead } : {}),
                ...(cacheWrite > 0 ? { cacheWrite } : {}),
              },
            },
          })
        }
      }
    }
    if (event.type === 'assistant/attempt' && this.attempt !== undefined) { this.notice('E_DSH_ATTEMPT_FAILED'); this.attempt = undefined; this.text = ''; this.silentPrefixBuf = ''; this.reasoning = '' }
    const emitToolStart = (rawId, rawName, rawArgs) => {
      const callId = String(rawId)
      const tool = String(rawName ?? 'tool')
      const hasArgs = rawArgs !== undefined && rawArgs !== null
      const inputStr = !hasArgs ? undefined : typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs)
      const canon = canonicalizeToolStart(tool, hasArgs ? rawArgs : undefined)
      this.tools.add(callId)
      this.toolMeta.set(callId, { tool, args: hasArgs ? rawArgs : undefined })
      this.emit({
        kind: 'tool_call_started',
        callId,
        tool,
        toolKind: canon.toolKind,
        ...(canon.server ? { server: canon.server, toolName: canon.toolName } : {}),
        ...(canon.title ? { title: canon.title } : {}),
        ...(canon.locations ? { locations: canon.locations } : {}),
        ...(inputStr !== undefined ? { input: inputStr } : {}),
      })
    }
    const emitToolEnd = (rawId, isError, rawContent, rawExitCode) => {
      const callId = String(rawId)
      this.tools.delete(callId)
      const meta = this.toolMeta.get(callId)
      this.toolMeta.delete(callId)
      const rawText = textOf(rawContent)
      const bounded = boundText(rawText, 131_072, { mode: 'head-tail' })
      const diffs = meta ? deriveDiffs(meta.tool, meta.args) : []
      this.emit({
        kind: 'tool_call_ended',
        callId,
        result: isError ? 'failed' : 'ok',
        content: [{ type: 'text', text: bounded.text }],
        ...(diffs.length > 0 ? { diff: diffs } : {}),
        ...(typeof rawExitCode === 'number' ? { exitCode: rawExitCode } : {}),
      })
    }
    if (event.type === 'tool/ptc-dispatch-start' && d.subCallId) { this.turnRunning = true; emitToolStart(d.subCallId, d.name, d.arguments) }
    if (event.type === 'tool/ptc-dispatch' && d.subCallId) { this.turnRunning = true; emitToolEnd(d.subCallId, Boolean(d.isError), d.content, d.exitCode) }
    if (event.type === 'compaction/start') { this.compacting = true; this.emit({ kind: 'compaction_started' }) }
    if (event.type === 'compaction/end') { this.compacting = false; this.emit({ kind: 'compaction_ended', outcome: d.error ? 'failed' : 'completed' }) }
    if (event.type === 'tool/call' && d.callId !== undefined) { this.turnRunning = true; emitToolStart(d.callId, d.name, d.arguments) }
    if (event.type === 'tool/result') {
      this.turnRunning = true
      const id = d.callId ?? d.message?.toolCallId
      if (id !== undefined) emitToolEnd(id, Boolean(d.error || d.message?.isError === true), d.message?.content, d.exitCode ?? d.message?.exitCode)
    }
    if (event.type === 'command/run') {
      const commandId = typeof d.commandId === 'string' && d.commandId !== '' ? d.commandId : undefined
      const rawCmd = typeof d.name === 'string' ? d.name.trim().replace(/^\/+/, '').trim().slice(0, 200) : ''
      const command = rawCmd !== '' ? rawCmd : 'command'
      const rawArgs = typeof d.args === 'string' ? d.args.trim() : ''
      const args = rawArgs !== '' ? rawArgs.slice(0, 100_000) : undefined
      if (commandId) {
        if (this.pendingCommands.size >= 200) {
          const oldest = this.pendingCommands.keys().next().value
          if (oldest !== undefined) this.pendingCommands.delete(oldest)
        }
        this.pendingCommands.set(commandId, { command, ...(args !== undefined ? { args } : {}) })
      }
      return
    }
    if (event.type === 'plan/mode') {
      const planMode = Boolean(d.active)
      const modeId = planMode ? 'plan' : 'default'
      // Tag the latest pending `plan` command (if one is executing) so command_result also reflects the transition.
      let lastPlanEntry
      for (const entry of this.pendingCommands.values()) {
        if (entry.command === 'plan') lastPlanEntry = entry
      }
      if (lastPlanEntry) {
        lastPlanEntry.planMode = planMode
        lastPlanEntry.modeId = modeId
      }
      if (this.lastPlanMode !== planMode) {
        this.lastPlanMode = planMode
        const reason = typeof d.reason === 'string' && d.reason.trim() !== '' ? d.reason.trim().slice(0, 2_000) : undefined
        this.emit({ kind: 'mode_changed', planMode, modeId, ...(reason !== undefined ? { reason } : {}) })
      }
      return
    }
    if (event.type === 'command/done') {
      const commandId = typeof d.commandId === 'string' && d.commandId !== '' ? d.commandId : undefined
      const pending = commandId ? this.pendingCommands.get(commandId) : undefined
      if (commandId) {
        this.pendingCommands.delete(commandId)
        if (this.projectedCommandIds.size >= 500) {
          const oldest = this.projectedCommandIds.values().next().value
          if (oldest !== undefined) this.projectedCommandIds.delete(oldest)
        }
        this.projectedCommandIds.add(commandId)
        if (this.suppressedCommandIds.has(commandId)) {
          this.suppressedCommandIds.delete(commandId)
          return
        }
      }
      const rawCmd = typeof d.name === 'string' ? d.name.trim().replace(/^\/+/, '').trim().slice(0, 200) : ''
      const command = pending?.command ?? (rawCmd !== '' ? rawCmd : 'command')
      const ok = d.kind !== 'error'
      const rawText = typeof d.text === 'string' ? d.text : undefined
      const modeId = typeof pending?.modeId === 'string' && pending.modeId.trim() !== '' ? pending.modeId.trim().slice(0, 120) : undefined
      this.emit({
        kind: 'command_result',
        command,
        ...(pending?.args !== undefined ? { args: pending.args } : {}),
        ok,
        ...(ok && rawText !== undefined ? { output: boundText(rawText, 1_000_000, { mode: 'head-tail' }).text } : {}),
        ...(!ok ? { error: (rawText && rawText.trim() !== '' ? rawText : 'Command failed').slice(0, 2_000) } : {}),
        ...(pending?.planMode !== undefined ? { planMode: pending.planMode } : {}),
        ...(modeId !== undefined ? { modeId } : {}),
      })
      return
    }
    if (event.type === 'turn/end') { this.turnRunning = false; this.compacting = false; this.tools.clear(); this.toolMeta.clear(); this.attempt = undefined; this.emit({ kind: 'turn_ended', outcome: outcomeOf(d.reason) }); return }
    // Runtime bookkeeping stays out of the transcript entirely (its user-visible effects are mapped above).
    // DSH's session-title service names the conversation (auto LLM title or an explicit rename in its UI): forward it as a
    // title event so the node can adopt the ENGINE's name instead of the platform inventing one.
    if (event.type === 'session/title' && typeof d.title === 'string' && d.title.trim() !== '') {
      this.emit({ kind: 'session_title', title: d.title.trim().slice(0, 500), source: 'dsh' })
      return
    }
    if (typeof event.type === 'string' && QUIET_EVENT_TYPES.has(event.type)) return
    // A genuinely unknown type is reported once per session (not once per occurrence) so a future plugin event is debuggable
    // without flooding the conversation; the transcript hides this code (see QUIET_RUNTIME_NOTICE_CODES in the web fold).
    if (typeof event.type === 'string' && !KNOWN_EVENT_TYPES.has(event.type) && !this.unknown.has(event.type)) {
      this.unknown.add(event.type)
      this.emit({ kind: 'notice', tone: 'info', code: 'E_DSH_UNKNOWN_EVENT', text: event.type.slice(0, 200) })
    }
  }
}
export function textOf(content, type = 'text') { return typeof content === 'string' ? type === 'text' ? content : '' : Array.isArray(content) ? content.filter(b => b?.type === type).map(b => b.text ?? '').join('') : '' }
export function outcomeOf(reason) {
  if (reason?.kind === 'completed') return { kind: 'completed' }
  if (reason?.kind === 'aborted' || reason?.kind === 'interrupted' || reason?.kind === 'forked') return { kind: 'aborted' }
  // A blocked/max-tokens/unknown result must never be advertised as completed.
  const error = reason?.error ?? {}
  const code = String(error.code ?? '').toLowerCase()
  const failure = code.includes('auth') ? 'auth' : code.includes('quota') ? 'quota' : code.includes('model') ? 'model_unavailable' : reason?.kind === 'max-tokens' ? 'limit_reached' : 'provider'
  return { kind: 'failed', failure, reason: reason?.kind === 'error' ? 'E_CHIEF_MODEL_FAILED' : reason?.kind === 'blocked' ? 'E_CHIEF_BLOCKED' : reason?.kind === 'max-tokens' ? 'E_CHIEF_OUTPUT_LIMIT' : 'E_CHIEF_UNKNOWN_OUTCOME', ...(Number.isInteger(error.status) ? { status: error.status } : {}) }
}
