/**
 * Input delivery / queue types. Semantics: OAR `Session.deliver(input,{when,origin})` (oar docs/spec/conversation.md,
 * Apache-2.0) and the server-owned queue state of Agents-Anywhere (docs/api/session-message-queue.md, Apache-2.0:
 * full-state `revision`, idempotent `clientMessageId`, cap 20). Re-declared in Zod; no copied code.
 */
import { z } from 'zod'
import { looseObject, Id, Uuid, LongText, Seq, EpochMs } from './common.ts'
import { InputOriginSchema } from './events.ts'
import { AskModeSchema, type AgentCapabilities, type AskMode } from './node-hello.ts'
export { ATTACHMENT_LIMITS } from './limits.ts'

/** Canonical user/caller-facing delivery semantics for a session: interrupt | queue | ask. */
export const DeliveryModeSchema = z.enum(['interrupt', 'queue', 'ask'])
export type DeliveryMode = z.infer<typeof DeliveryModeSchema>

/** Explicit fallback paths returned when mid-turn interrupt is unsupported (`E_INTERRUPT_UNSUPPORTED`). */
export const InterruptFallbackActionSchema = z.enum(['queue', 'ask', 'stop_and_send'])
export type InterruptFallbackAction = z.infer<typeof InterruptFallbackActionSchema>

/** Derived per-agent delivery capability summary shared by Core, MCP, REST, and Web UI. */
export const AgentDeliveryCapabilitiesSchema = looseObject({
  /** Delivery modes supported for a running session of this agent. */
  modes: z.array(DeliveryModeSchema).max(3),
  /** True when the runtime supports real mid-turn interrupt/steer without cancelling the turn. */
  interrupt: z.boolean(),
  /** True when queuing (`after_turn` / `when_idle`) is supported. */
  queue: z.boolean(),
  /** True when read-only side-channel `ask` is supported (Hub `digest` is always available). */
  ask: z.boolean(),
  /** True when read-only side-channel `ask` can query a live model (`fork` / `snapshot` / `readonly_resume`), not digest-only. */
  askLive: z.boolean().optional(),
  /** Ordered `ask` backends available for this agent (`fork`, `snapshot`, `digest`, ...). */
  askModes: z.array(AskModeSchema).max(8),
  /** True when `interrupt` is unsupported natively (`steer=false`) and callers may explicitly request stop-then-send. */
  stopAndSend: z.boolean(),
})
export type AgentDeliveryCapabilities = z.infer<typeof AgentDeliveryCapabilitiesSchema>

/** Derive canonical delivery capabilities from `AgentCapabilities` (single source of truth across hub, MCP, and UI). */
export function deliveryCapabilitiesOf(caps?: Partial<AgentCapabilities> | null): AgentDeliveryCapabilities {
  const interrupt = caps?.steer === true
  const queue = caps?.queue?.supported !== false
  const askModes: AskMode[] = []
  for (const m of caps?.ask ?? []) {
    if (!askModes.includes(m)) askModes.push(m)
  }
  if (!askModes.includes('digest')) askModes.push('digest')
  const askLive = askModes.some((m) => m !== 'digest')
  const modes: DeliveryMode[] = [
    ...(interrupt ? (['interrupt'] as const) : []),
    ...(queue ? (['queue'] as const) : []),
    'ask',
  ]
  return {
    modes,
    interrupt,
    queue,
    ask: true,
    askLive,
    askModes,
    stopAndSend: !interrupt,
  }
}

/**
 * Wire timing:
 * - `interrupt`: idle→prompt; running+steer→real steer; running+no-steer→reject (`E_INTERRUPT_UNSUPPORTED`) unless `stopAndSend=true` (explicit cancel+send).
 * - `after_turn` / `when_idle`: explicit queue mode (idle→prompt, running→queue, never interrupts).
 * - `now`: legacy default for internal pipelines (idle→prompt, running+steer→steer, running+no-steer→queue).
 */
export const DeliverWhenSchema = z.enum(['now', 'after_turn', 'when_idle', 'interrupt'])
export type DeliverWhen = z.infer<typeof DeliverWhenSchema>

export const InputAttachmentSchema = looseObject({
  id: Id, name: z.string().max(500), kind: z.enum(['image', 'file', 'paste']),
  mediaType: z.string().max(100).optional(), size: z.number().min(0).optional(),
  /** Hub-side blob reference; the node fetches it. Inline data is not allowed on the wire. */
  ref: z.string().max(2_000).optional(),
})
export type InputAttachment = z.infer<typeof InputAttachmentSchema>

export const DeliverParamsSchema = looseObject({
  sessionId: Id,
  /** UUID; retries of one logical input MUST reuse it (OAR rule). */
  inputId: Uuid,
  text: LongText,
  attachments: z.array(InputAttachmentSchema).max(50).optional(),
  when: DeliverWhenSchema.default('now'),
  /** Explicit opt-in for `steer=false` runtimes when `when='interrupt'`: cancel the current turn first, then send. */
  stopAndSend: z.boolean().optional(),
  /** Recorded in the request only (not sent to the runtime); UI uses it to tell typed from injected input. */
  origin: InputOriginSchema.optional(),
  /** Optional concise queue preview for automatic/system messages so UI shows a human summary instead of raw prompts. */
  preview: z.string().max(400).optional(),
  /** True when the prompt itself is an internal automation trigger (e.g. daily report/brief) hidden from user bubbles once sent. */
  hidden: z.boolean().optional(),
  /** Idempotency of the outer call (same key + same params => one delivery). */
  clientMessageId: Id.optional(),
  /** Optional server-computed pre-turn context envelope for non-DSH executors (local CLI/ACP/external) without polluting user-visible transcript. */
  contextEnvelope: looseObject({
    receiptId: Id,
    botId: Id,
    bundleHash: z.string().min(1).max(128),
    contractHash: z.string().min(1).max(128),
    sections: z.array(looseObject({
      kind: z.string().min(1).max(64),
      sourceKind: z.string().min(1).max(80),
      text: z.string().max(40_000),
    })).max(16),
    expectedTools: z.array(z.string().min(1).max(120)).max(200).optional(),
    expectedMemoryTools: z.array(z.string().min(1).max(120)).max(50).optional(),
  }).optional(),
})
export type DeliverParams = z.infer<typeof DeliverParamsSchema>

/** True iff a queued input was manually sent by the human user (eligible for inline text editing). */
export function isUserQueueOrigin(origin?: { kind?: string } | null): boolean {
  return origin === undefined || origin === null || origin.kind === 'user'
}

export const QUEUE_LIMIT = 20

export const QueueItemSchema = looseObject({
  inputId: Uuid,
  clientMessageId: Id.optional(),
  status: z.enum(['queued', 'sending', 'failed']),
  position: z.number().int().min(0),
  when: DeliverWhenSchema.optional(),
  origin: InputOriginSchema.optional(),
  /** True when the user may cancel or force-send this queued input (defaults to true for both user and system items). */
  cancellable: z.boolean().optional(),
  interruptRequested: z.boolean().optional(),
  /** First chars only; full text lives in the event log (or optional `text` for long editable user inputs). */
  preview: z.string().max(400).optional(),
  /** Optional full user-authored text when >=200 and <=40,000 chars so inline queue editing does not truncate the message. */
  text: z.string().max(40_000).optional(),
  /** True when full user text exceeds the inline `text` cap (>40,000 chars) so UI never silently overwrites it with a 200-char preview. */
  textTruncated: z.boolean().optional(),
  enqueuedAt: EpochMs.optional(),
  /** `queue_dispatch_unknown`: crashed while sending; never auto-resent (dev-standards §4.7). */
  failure: z.string().max(100).optional(),
})
/** Whole queue, pushed in full; clients keep the highest `revision` (no separate seq, resent on recovery). */
export const SessionQueueStateSchema = looseObject({ sessionId: Id, revision: Seq, items: z.array(QueueItemSchema).max(QUEUE_LIMIT) })
export type SessionQueueState = z.infer<typeof SessionQueueStateSchema>

/** Where the input landed. `rejected` carries OAR/platform code/reason; the caller still owns the input. */
export const DeliverResultSchema = looseObject({
  sessionId: Id,
  inputId: Uuid,
  landed: z.enum(['prompt', 'steer', 'queue', 'rejected']),
  queued: z.boolean(),
  /** Canonical delivery mode applied (`interrupt` | `queue`). */
  mode: DeliveryModeSchema.optional(),
  /** True when a running turn was actually steered or cancelled via explicit `stopAndSend`. */
  interrupted: z.boolean().optional(),
  /** True when explicit `stopAndSend` cancelled a running turn on a `steer=false` runtime before sending. */
  stopAndSent: z.boolean().optional(),
  /** Supported delivery modes of the target agent (included on rejection and delivery receipts). */
  supportedModes: z.array(DeliveryModeSchema).max(3).optional(),
  /** Explicit fallback actions available when `interrupt` was rejected. */
  fallbackActions: z.array(InterruptFallbackActionSchema).max(3).optional(),
  /** Rejection code (`E_INTERRUPT_UNSUPPORTED`, `busy`, `unsupported`, `runtime_exited`, ...), only when landed = rejected. */
  code: z.string().max(60).optional(),
  reason: z.string().max(4_000).optional(),
  ledgerId: Id.optional(),
  /** Optional updated queue state returned inline so callers update UI without waiting for a separate SSE queue frame. */
  queue: SessionQueueStateSchema.optional(),
  /** Optional executor acknowledgement of an attached `contextEnvelope` for injection drift verification. */
  injectionAck: looseObject({
    receiptId: Id,
    appliedBundleHash: z.string().min(1).max(128),
    appliedContractHash: z.string().min(1).max(128),
    appliedSections: z.array(z.string().max(64)).max(32),
    mountedTools: z.array(z.string().max(120)).max(300),
    mountedMemoryTools: z.array(z.string().max(120)).max(50).optional(),
    mcpServerStatuses: z.array(looseObject({
      name: z.string().min(1).max(120),
      status: z.string().min(1).max(64),
      error: z.string().max(1_000).optional(),
      toolCount: z.number().int().min(0).optional(),
    })).max(32).optional(),
    isolated: z.boolean().optional(),
    liveVerified: z.boolean().optional(),
  }).optional(),
})
export type DeliverResult = z.infer<typeof DeliverResultSchema>

/** Withdraw a held input (OAR `withdraw`): accepted only if not yet sent. */
export const WithdrawParamsSchema = looseObject({ sessionId: Id, inputId: Uuid })
export const WithdrawResultSchema = looseObject({
  withdrawn: z.boolean(),
  code: z.string().max(60).optional(),
  queue: SessionQueueStateSchema.optional(),
})

/** Edit a still-queued input's text (`node.session.queue_edit`): accepted only while still queued. */
export const QueueEditParamsSchema = looseObject({
  sessionId: Id,
  inputId: Uuid,
  text: LongText.min(1).refine((s) => s.trim().length > 0, 'text must not be blank'),
})
export type QueueEditParams = z.infer<typeof QueueEditParamsSchema>
export const QueueEditResultSchema = looseObject({
  updated: z.boolean(),
  code: z.string().max(60).optional(),
  queue: SessionQueueStateSchema.optional(),
})
export type QueueEditResult = z.infer<typeof QueueEditResultSchema>

/** Immediately promote a still-queued input (`node.session.queue_steer`): prompt if idle, steer if supported, or cancel+send when `stopIfUnsupported` is true. */
export const QueueSteerParamsSchema = looseObject({
  sessionId: Id,
  inputId: Uuid,
  /** Explicit user interrupt click: when runtime cannot steer mid-turn (steer=false or steer rejected), cancel current turn and send this queued item next. */
  stopIfUnsupported: z.boolean().optional(),
  /** Optional updated user text to apply atomically before promoting/steering (prevents edit-then-steer races and saves a round-trip). */
  text: LongText.min(1).refine((s) => s.trim().length > 0, 'text must not be blank').optional(),
})
export type QueueSteerParams = z.infer<typeof QueueSteerParamsSchema>
export const QueueSteerResultSchema = looseObject({
  steered: z.boolean(),
  landed: z.enum(['prompt', 'steer', 'stop_and_send']).optional(),
  interrupted: z.boolean().optional(),
  stopAndSent: z.boolean().optional(),
  code: z.string().max(60).optional(),
  queue: SessionQueueStateSchema.optional(),
})
export type QueueSteerResult = z.infer<typeof QueueSteerResultSchema>
