/**
 * Stable error-code registry. Own work. Codes are English constants and never change meaning (add-only).
 * Source of each group: REQUIRED = phase1-plan task A list; DESIGN = platform/docs/backend/super-agent-tools.md §8;
 * OWN = added here for transport/pairing needs.
 * User-visible text is NOT here: clients map `error.<code>` to their i18n catalogue (dev-standards §3).
 */
import { z } from 'zod'
import { looseObject, Json } from './common.ts'

export interface ErrorSpec {
  /** HTTP status to use on REST surfaces. */
  readonly http: number
  /** May the *same* request succeed if simply retried (possibly after backoff)? Side-effecting calls with an unknown outcome are never retryable. */
  readonly retryable: boolean
  /** Where the code comes from. */
  readonly origin: 'required' | 'design' | 'own'
  /** English description for logs / docs (not shown to users). */
  readonly description: string
}

const spec = (http: number, retryable: boolean, origin: ErrorSpec['origin'], description: string): ErrorSpec => ({ http, retryable, origin, description })

export const ERROR_REGISTRY = {
  // REQUIRED
  E_WRITE_LEASE_TAKEN: spec(409, false, 'required', 'Directory already has a writer; never pre-empt. Details: {holder:{sessionId}}.'),
  E_DEVICE_OFFLINE: spec(503, true, 'required', 'Target device is not connected.'),
  E_DEVICE_AMBIGUOUS: spec(409, false, 'required', 'Target device is ambiguous; ask the user which one.'),
  E_FORK_UNSUPPORTED: spec(422, false, 'required', 'Runtime cannot fork; details.hint lists fallback modes. Never silently downgraded.'),
  E_GUIDE_UNREAD: spec(428, false, 'required', 'Agent must read the AGENTS.md chain before writing.'),
  E_STALE_BASE: spec(409, false, 'required', 'Write based on an outdated revision; re-read and rebase.'),
  E_UNAUTHENTICATED: spec(401, false, 'required', 'Missing, invalid or expired credentials.'),
  E_RATE_LIMITED: spec(429, true, 'required', 'Too many requests; details.retryAfterMs when known.'),
  E_VALIDATION: spec(400, false, 'required', 'Malformed message or parameters; details.issues has structured reasons.'),
  E_NOT_FOUND: spec(404, false, 'required', 'Entity does not exist or is not visible to the caller.'),
  E_CONFLICT: spec(409, false, 'required', 'State conflict, e.g. same idempotency key with different parameters.'),
  E_UNSUPPORTED_VERSION: spec(426, false, 'required', 'No common protocol version; details.supported lists the server versions.'),
  E_PAYLOAD_TOO_LARGE: spec(413, false, 'required', 'Frame or field exceeds the size limit.'),
  // DESIGN (super-agent-tools §8)
  E_SESSION_NOT_FOUND: spec(404, false, 'design', 'Session does not exist.'),
  E_NO_AGENT: spec(404, false, 'design', 'Agent does not exist.'),
  E_AGENT_UNAVAILABLE: spec(503, true, 'design', 'Agent exists but cannot take work now.'),
  E_NO_ENGINE_REF: spec(409, false, 'design', 'Session has no engine session id, so it cannot be resumed.'),
  E_SESSION_BOUND_ELSEWHERE: spec(409, false, 'design', 'Engine session already controlled by another session.'),
  E_SESSION_ARCHIVED: spec(409, false, 'design', 'Session was archived (an ended worker conversation); it cannot receive more input. Never reroute to a permanent conversation.'),
  E_PRIVATE: spec(403, false, 'design', 'Target is private; only head metadata is readable.'),
  E_BUDGET: spec(429, false, 'design', 'Budget exhausted; ask the user or defer.'),
  E_WAITING_LOOP: spec(409, false, 'design', 'Target is waiting on this caller\'s result; do not message it.'),
  E_TODO_CLOSED: spec(409, false, 'design', 'Todo is done/cancelled.'),
  E_ASK_TIMEOUT: spec(504, true, 'design', 'Fork/snapshot question timed out; fork was reclaimed.'),
  E_INPUT_REJECTED: spec(409, false, 'design', 'Runtime refused the input; details {code,reason} carry OAR\'s rejection.'),
  E_INTERRUPT_UNSUPPORTED: spec(422, false, 'own', 'Agent does not support mid-turn interrupt (steer=false); use queue (after_turn/when_idle), side-channel ask, or explicit stopAndSend. Never silently queued.'),
  // OWN
  E_FORBIDDEN: spec(403, false, 'own', 'Authenticated but not allowed (permission tier / scope).'),
  E_INTERNAL: spec(500, true, 'own', 'Unexpected server fault.'),
  E_TIMEOUT: spec(504, true, 'own', 'Peer did not answer in time. For side-effecting calls use E_OUTCOME_UNKNOWN instead.'),
  E_OUTCOME_UNKNOWN: spec(502, false, 'own', 'Side-effecting call lost its connection; outcome must be verified, never auto-retried.'),
  E_UNSUPPORTED_METHOD: spec(501, false, 'own', 'Request method is not known to the receiver.'),
  E_PAIRING_INVALID: spec(401, false, 'own', 'Pairing code unknown, expired or already used.'),
  E_TOKEN_REVOKED: spec(401, false, 'own', 'Device token was revoked; re-pair the device.'),
  E_APPROVAL_REQUIRED: spec(428, true, 'own', 'Approval token required for this path'),
  E_CORE_LOCKED: spec(403, false, 'own', 'Path is a core-locked system document'),
  E_DOC_INVALID: spec(422, false, 'own', 'Document body failed validation'),
  E_DOC_NOT_FOUND: spec(404, false, 'own', 'Document path not found'),
  E_ALREADY_REVERTED: spec(409, false, 'own', 'Changeset has already been reverted'),
  E_AGENT_DELETE: spec(403, false, 'own', 'Agents may not delete documents'),
  E_HTML_INJECTION: spec(422, false, 'own', 'HTML injection detected in document body'),
  E_SHARD_PATH: spec(422, false, 'own', 'Path does not match the required shard pattern'),
  E_TOOL_NOT_DECLARED: spec(404, false, 'own', 'The device did not declare this tool in node.hello, so the hub must not call it.'),
  E_ANALYSIS_UNAVAILABLE: spec(503, true, 'own', 'Source analysis is disabled, paused or has no model configured.'),
  E_EXTRACT_BUDGET: spec(429, false, 'own', 'Daily extraction budget exhausted; windows stay queued.'),
  E_CANDIDATE_DECIDED: spec(409, false, 'own', 'Candidate already approved/rejected/applied.'),
  E_PROPOSAL_STATE: spec(409, false, 'own', 'Proposal is not in a state that allows this action.'),
  E_CANDIDATE_TARGET: spec(422, false, 'own', 'Candidate target is not allowed (zone, sealed, system or policy).'),
  E_SUBAGENT_NOT_RESUMABLE: spec(409, false, 'own', 'This subagent cannot take a continuation (one-shot/unknown mode).'),
  E_SUBAGENT_UNAVAILABLE: spec(503, false, 'own', 'The device runtime cannot list or message subagents.'),
  E_BROWSER_UNAVAILABLE: spec(503, false, 'own', 'The server-side headless browser is not available on this hub.'),
  E_CONNECTOR_UNAVAILABLE: spec(503, true, 'own', 'The external source platform or local third-party tool is unreachable.'),
  E_CONNECTOR_AUTH: spec(401, false, 'own', 'Source connector credentials are invalid or expired; re-authenticate.'),
  E_CONNECTOR_CONFIG: spec(400, false, 'own', 'Source connector configuration is missing or invalid.'),
  E_PACK_UNKNOWN: spec(404, false, 'own', 'Unknown starter pack id.'),
  E_PACK_SCOPE: spec(400, false, 'own', 'Invalid pack reset scope or pack switch outside all-pack-docs.'),
  E_TODO_NOT_FOUND: spec(404, false, 'own', 'Todo item not found in vault documents.'),
  E_ALREADY_LAUNCHED: spec(409, false, 'own', 'Todo already has an active bound session.'),
  E_CAPABILITY_UNSUPPORTED: spec(422, false, 'own', 'Target executor cannot satisfy mandatory Bot capabilities; refused instead of silently failing.'),
  E_CAPABILITY_DEGRADED: spec(409, false, 'own', 'Target executor runs with degraded capabilities; explicit allowDegraded acknowledgement is required.'),
  E_BOT_CIRCUIT_OPEN: spec(409, false, 'own', 'Bot executor circuit breaker is open after runtime capability loss or injection drift; switch back to the server default executor or repair and reset.'),
  E_EXECUTOR_NOT_ENABLED: spec(422, false, 'own', 'Target executor dialect is not enabled for Bots in this release phase.'),
  E_EXTERNAL_ROLE_LOCKED: spec(422, false, 'own', 'External Bot executor is locked for this Bot role in the current release batch (only custom, chief, and project manager roles are open).'),
  E_EXTERNAL_WAKE_FAILED: spec(502, true, 'own', 'External Bot Routine Webhook wakeup request failed.'),
  E_EXTERNAL_WAKE_TIMEOUT: spec(504, true, 'own', 'External Bot Routine Webhook wakeup timed out or the Bot did not call back via Remote MCP before the deadline.'),
  E_HUMAN_STOPPED: spec(409, false, 'own', 'Task, todo, or session was manually stopped by the user; autonomous Bot re-dispatch is blocked until a new user-initiated turn unlocks it.'),
  E_SESSION_HUMAN_ACTIVE: spec(409, true, 'own', 'Session is currently held by an active human lease; autonomous Bot write dispatches must wait or queue until the human lease releases.'),
  E_WARM_SESSION_EXISTS: spec(409, false, 'own', 'An idle reusable warm session already exists for this task/todo; continue it via session="ses_xxx" or provide an explicit new_session_reason to force a new session.'),
} as const satisfies Record<string, ErrorSpec>

export type ErrorCode = keyof typeof ERROR_REGISTRY
export const ERROR_CODES = Object.keys(ERROR_REGISTRY) as ErrorCode[]

export function isKnownErrorCode(code: string): code is ErrorCode {
  return Object.hasOwn(ERROR_REGISTRY, code)
}
/** Unknown codes (from a newer peer) are treated conservatively: HTTP 500, not retryable. */
export function httpStatusOf(code: string): number { return isKnownErrorCode(code) ? ERROR_REGISTRY[code].http : 500 }
export function isRetryable(code: string): boolean { return isKnownErrorCode(code) ? ERROR_REGISTRY[code].retryable : false }
export function errorI18nKey(code: string): string { return `error.${code}` }

/** Wire error object. `code` is an open string so that codes added in later 1.x versions still parse. */
export const ErrorObjectSchema = looseObject({
  code: z.string().min(1).max(64).regex(/^E_[A-Z0-9_]+$/),
  message: z.string().max(4_000),
  details: Json.optional(),
})
export type ErrorObject = z.infer<typeof ErrorObjectSchema>

export function makeError(code: ErrorCode, message: string, details?: z.infer<typeof Json>): ErrorObject {
  return details === undefined ? { code, message } : { code, message, details }
}

/** Throwable carrying a registry code (used by codecs and by servers/nodes to abort a handler). */
export class ProtocolError extends Error {
  readonly code: ErrorCode
  readonly details: z.infer<typeof Json> | undefined
  constructor(code: ErrorCode, message: string, details?: z.infer<typeof Json>) {
    super(message)
    this.name = 'ProtocolError'
    this.code = code
    this.details = details
  }
  toObject(): ErrorObject { return makeError(this.code, this.message, this.details) }
}
