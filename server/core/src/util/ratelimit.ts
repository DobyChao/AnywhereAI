/**
 * Failure-counting rate limiter with lock-out (pairing / auth attempts, dev-standards §4.4).
 * `check(key)` throws E_RATE_LIMITED while locked; `fail(key)` records a failure; `ok(key)` clears. Also a global ceiling across all keys,
 * because per-IP limits are bypassable behind shared/spoofed addresses.
 */
import { ProtocolError } from '@anywhereai/protocol'

export interface RateLimitOpts { maxFailures: number; windowMs: number; lockMs: number; globalMaxFailures: number; now?: () => number }
export interface FailureCheckOpts {
  /** Check only `key` and skip the global lockout check (used for credential-scoped fast-reject before verifying valid credentials). */
  skipGlobal?: boolean
}
export interface FailureRecordOpts {
  /** Whether to also count this failure toward the global failure ceiling (default: true). */
  countGlobal?: boolean
}
export interface UnlockOpts {
  /** Clear a single tracked key (e.g. `auth:127.0.0.1`, `pair:10.0.0.2`, `auth:cred:...`). */
  key?: string | undefined
  /** Clear every tracked key and reset the global failure window & lockout. */
  all?: boolean | undefined
}
export interface UnlockResult {
  clearedKeys: number
  clearedGlobal: boolean
}
export interface FailureLimiterSnapshot {
  lockedKeys: Array<{ key: string; retryAfterMs: number }>
  globalLocked: boolean
  globalRetryAfterMs: number
  globalFailuresInWindow: number
  trackedKeys: number
}
interface Entry { fails: number[]; lockedUntil: number }

export class FailureLimiter {
  private readonly entries = new Map<string, Entry>()
  private globalFails: number[] = []
  private globalLockedUntil = 0
  private readonly now: () => number
  private readonly opts: RateLimitOpts
  constructor(opts: RateLimitOpts) { this.opts = opts; this.now = opts.now ?? Date.now }

  check(key: string, opts?: FailureCheckOpts): void {
    const t = this.now()
    if (!opts?.skipGlobal && this.globalLockedUntil > t) {
      throw new ProtocolError('E_RATE_LIMITED', 'too many failed attempts', {
        retryAfterMs: this.globalLockedUntil - t,
        scope: 'global',
      })
    }
    const e = this.entries.get(key)
    if (e && e.lockedUntil > t) {
      throw new ProtocolError('E_RATE_LIMITED', 'too many failed attempts', {
        retryAfterMs: e.lockedUntil - t,
        scope: 'key',
        key,
      })
    }
  }
  fail(key: string, opts?: FailureRecordOpts): void {
    const t = this.now()
    const e = this.entries.get(key) ?? { fails: [], lockedUntil: 0 }
    e.fails = e.fails.filter((x) => x > t - this.opts.windowMs)
    e.fails.push(t)
    if (e.fails.length >= this.opts.maxFailures) { e.lockedUntil = t + this.opts.lockMs; e.fails = [] }
    this.entries.set(key, e)
    if (opts?.countGlobal !== false) {
      this.globalFails = this.globalFails.filter((x) => x > t - this.opts.windowMs)
      this.globalFails.push(t)
      if (this.globalFails.length >= this.opts.globalMaxFailures) { this.globalLockedUntil = t + this.opts.lockMs; this.globalFails = [] }
    }
    if (this.entries.size > 10_000) this.gc()
  }
  ok(key: string): void { this.entries.delete(key) }
  unlock(opts: UnlockOpts = { all: true }): UnlockResult {
    const t = this.now()
    this.gc()
    if (opts.all === true || (opts.key === undefined && opts.all !== false)) {
      const clearedKeys = this.entries.size
      this.entries.clear()
      const hadGlobal = this.globalLockedUntil > t || this.globalFails.some((x) => x > t - this.opts.windowMs)
      this.globalLockedUntil = 0
      this.globalFails = []
      return { clearedKeys, clearedGlobal: hadGlobal }
    }
    if (opts.key !== undefined) {
      const deleted = this.entries.delete(opts.key)
      return { clearedKeys: deleted ? 1 : 0, clearedGlobal: false }
    }
    return { clearedKeys: 0, clearedGlobal: false }
  }
  snapshot(): FailureLimiterSnapshot {
    const t = this.now()
    this.gc()
    const lockedKeys: Array<{ key: string; retryAfterMs: number }> = []
    for (const [key, e] of this.entries) {
      if (e.lockedUntil > t) lockedKeys.push({ key, retryAfterMs: e.lockedUntil - t })
    }
    const globalRetryAfterMs = this.globalLockedUntil > t ? this.globalLockedUntil - t : 0
    const globalFailuresInWindow = this.globalFails.filter((x) => x > t - this.opts.windowMs).length
    return {
      lockedKeys,
      globalLocked: globalRetryAfterMs > 0,
      globalRetryAfterMs,
      globalFailuresInWindow,
      trackedKeys: this.entries.size,
    }
  }
  private gc(): void {
    const t = this.now()
    for (const [k, e] of this.entries) if (e.lockedUntil <= t && e.fails.every((x) => x <= t - this.opts.windowMs)) this.entries.delete(k)
    // Hard LRU ceiling if active entries still exceed cap (e.g. distributed spoofed-IP flood).
    while (this.entries.size > 10_000) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.entries.delete(oldest)
    }
  }
}

/** Plain request-rate limiter (sliding window per key) for REST endpoints. */
export class RateLimiter {
  private readonly hits = new Map<string, number[]>()
  private readonly max: number
  private readonly windowMs: number
  private readonly now: () => number
  constructor(max: number, windowMs: number, now: () => number = () => Date.now()) { this.max = max; this.windowMs = windowMs; this.now = now }
  hit(key: string): void {
    const t = this.now()
    const arr = (this.hits.get(key) ?? []).filter((x) => x > t - this.windowMs)
    if (arr.length >= this.max) {
      this.hits.set(key, arr)
      throw new ProtocolError('E_RATE_LIMITED', 'rate limit exceeded', { retryAfterMs: Math.max(1, (arr[0] ?? t) + this.windowMs - t) })
    }
    arr.push(t)
    this.hits.set(key, arr)
    if (this.hits.size > 10_000) {
      for (const [k, v] of this.hits) if (v.every((x) => x <= t - this.windowMs)) this.hits.delete(k)
      while (this.hits.size > 10_000) {
        const oldest = this.hits.keys().next().value
        if (oldest === undefined) break
        this.hits.delete(oldest)
      }
    }
  }
}
