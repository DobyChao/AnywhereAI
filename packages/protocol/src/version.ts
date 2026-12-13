/**
 * Protocol version and negotiation. Own work; the "client lists versions, server selects one" shape is adapted from
 * Agents-Anywhere contracts/protocol/1.1 handshake-request/response (Apache-2.0, see NOTICE).
 *
 * Compatibility rules (normative; tested in test/version.test.ts):
 *  1. Versions are `<major>.<minor>`. A peer speaks every version it lists. Negotiation picks the highest common version.
 *  2. Within one major, changes are ADD-ONLY: new optional fields, new methods, new event kinds, new enum values, new error codes.
 *     Fields are never removed, renamed, retyped or made required; a breaking change bumps the major.
 *  3. Receivers MUST ignore unknown object fields (and keep them when forwarding) and MUST ignore unknown event kinds
 *     and notification methods (store/forward, never fail). An unknown *request* method is answered with E_UNSUPPORTED_METHOD.
 *  4. Unknown enum values in open vocabularies (error codes, failure classes, app-request types) are tolerated; in closed
 *     state machines (session state, frame type) they are rejected as E_VALIDATION.
 *  5. Optional `features` strings gate behaviour inside a version; only the intersection of both sides' features may be used.
 */
export const PROTOCOL_VERSION = '1.0'
export const SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = ['1.0']

const VERSION_RE = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/

export interface ParsedVersion { major: number; minor: number }

export function parseVersion(v: string): ParsedVersion | null {
  const m = VERSION_RE.exec(v)
  if (!m || m[1] === undefined || m[2] === undefined) return null
  return { major: Number(m[1]), minor: Number(m[2]) }
}

export function compareVersions(a: string, b: string): number {
  const pa = parseVersion(a), pb = parseVersion(b)
  if (!pa || !pb) throw new RangeError('invalid version')
  return pa.major - pb.major || pa.minor - pb.minor
}

/** Highest version both sides list; `null` when none (=> E_UNSUPPORTED_VERSION). Malformed entries are ignored. */
export function negotiateVersion(
  client: readonly string[],
  server: readonly string[] = SUPPORTED_PROTOCOL_VERSIONS,
): string | null {
  const common = client.filter((v) => parseVersion(v) !== null && server.includes(v))
  if (common.length === 0) return null
  return common.reduce((best, v) => (compareVersions(v, best) > 0 ? v : best))
}

/** Features both sides support (order of `ours`). */
export function negotiateFeatures(ours: readonly string[], theirs: readonly string[] | undefined): string[] {
  const t = new Set(theirs ?? [])
  return [...new Set(ours)].filter((f) => t.has(f))
}

/** Feature flags defined for protocol 1.x. */
export const FEATURES = {
  eventsAfter: 'events.after',
  snapshot: 'snapshot',
  history: 'history.before',
  lease: 'lease',
  deliver: 'deliver',
  fork: 'fork',
  ask: 'ask',
  digestPull: 'digest.pull',
  idempotency: 'idempotency',
  queueSteerText: 'queue.steer_text',
} as const
