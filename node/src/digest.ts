/**
 * Device-side digest ledger (super-agent-tools §3.5): the FINAL reply of each turn, captured on the device whether or not the
 * hub is reachable, kept on disk (`digest.jsonl`, 0600, atomic compaction) until bounded out. It is separate from the event
 * outbox on purpose: the outbox drops entries once the hub acks them, the ledger must still be able to answer
 * `node.session.digest_pull` / `node.session.transcript` / snapshot asks after that. Own work.
 *
 * `seq` is a NODE-LOCAL monotonic counter (not the hub's event seq, which the device never sees). `digest_pull.sinceSeq`
 * is therefore "the last `throughSeq` this node returned" (0 = from the start); it is also copied to `turnRef.fromSeq/toSeq`.
 * Idempotency key for the hub is still (sessionId, turn).
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { DigestEntrySchema, LIMITS, type DigestEntry } from '@anywhereai/protocol'
import { writeFileAtomic } from './fsutil.ts'

export type LedgerEntry = DigestEntry & { seq: number }
export interface DigestLedgerOptions { file?: string | undefined; maxEntries?: number }

const L = LIMITS.digest
const clip = (s: string, n: number): string => (s.length <= n ? s : `${s.slice(0, n - 1)}…`)

export interface TurnRecord {
  sessionId: string
  query: string
  reply: string
  outcome: DigestEntry['outcome']
  queryOrigin?: string | undefined
  startedAt?: number | undefined
  endedAt?: number | undefined
  engineTurnId?: string | undefined
}

const DEFAULT_DIGEST_MAX_ENTRIES = (() => {
  const parsed = Number.parseInt(process.env.AA_DIGEST_MAX_ENTRIES || '', 10)
  return Number.isFinite(parsed) && parsed >= 100 ? Math.min(parsed, 20_000) : 2_000
})()
const MAX_TRACKED_TURN_SESSIONS = 5_000

export class DigestLedger {
  private entries: LedgerEntry[] = []
  private nextSeq = 1
  private readonly turns = new Map<string, number>()
  private readonly file: string | undefined
  private readonly maxEntries: number

  constructor(opts: DigestLedgerOptions = {}) {
    this.file = opts.file
    this.maxEntries = opts.maxEntries ?? DEFAULT_DIGEST_MAX_ENTRIES
    if (this.file !== undefined && existsSync(this.file)) this.load(this.file)
  }

  private load(file: string): void {
    let text = ''
    try { text = readFileSync(file, 'utf8') } catch { return }
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue
      try {
        const raw = JSON.parse(line) as { seq?: unknown }
        const p = DigestEntrySchema.safeParse(raw)
        if (p.success && typeof raw.seq === 'number') this.index({ ...p.data, seq: raw.seq })
      } catch { /* a torn last line after a crash is dropped */ }
    }
  }

  private setTurn(sessionId: string, turn: number): void {
    this.turns.delete(sessionId)
    this.turns.set(sessionId, turn)
    while (this.turns.size > MAX_TRACKED_TURN_SESSIONS) {
      const oldest = this.turns.keys().next().value
      if (oldest === undefined) break
      this.turns.delete(oldest)
    }
  }

  private index(e: LedgerEntry): void {
    this.entries.push(e)
    this.nextSeq = Math.max(this.nextSeq, e.seq + 1)
    this.setTurn(e.sessionId, Math.max(this.turns.get(e.sessionId) ?? -1, e.turn))
  }

  /** Record one finished turn. Idempotent per (sessionId, turn) is the hub's job; the node numbers turns itself. */
  record(t: TurnRecord): LedgerEntry {
    const turn = (this.turns.get(t.sessionId) ?? -1) + 1
    const seq = this.nextSeq
    const reply = t.reply.trim()
    const entry: LedgerEntry = {
      sessionId: t.sessionId, turn, seq, turnRef: { fromSeq: seq, toSeq: seq, ...(t.engineTurnId ? { engineTurnId: t.engineTurnId } : {}) },
      ...(t.queryOrigin ? { queryOrigin: t.queryOrigin } : {}),
      queryText: clip(t.query, L.queryText), replyText: clip(reply, L.replyText), replyLen: reply.length, replyTruncated: reply.length > L.replyText,
      outcome: t.outcome, ...(t.startedAt !== undefined ? { startedAt: t.startedAt } : {}), endedAt: t.endedAt ?? Date.now(),
    }
    this.index(entry)
    if (this.file !== undefined) {
      mkdirSync(dirname(this.file), { recursive: true })
      appendFileSync(this.file, `${JSON.stringify(entry)}\n`, { mode: 0o600 })
    }
    if (this.entries.length > this.maxEntries) this.compact()
    return entry
  }

  /** Drop the oldest entries beyond the cap (turn counters survive: they are derived from the max seen). Trims ~20%
   * below the cap so a full ledger rewrites its file once per ~maxEntries/5 turns, not on every turn. */
  private compact(): void {
    const keep = this.maxEntries - Math.floor(this.maxEntries / 5)
    this.entries = this.entries.slice(this.entries.length - keep)
    if (this.file !== undefined) writeFileAtomic(this.file, this.entries.map((e) => JSON.stringify(e)).join('\n') + '\n')
  }

  forSession(sessionId: string): LedgerEntry[] { return this.entries.filter((e) => e.sessionId === sessionId) }
  turnCount(sessionId: string): number { return (this.turns.get(sessionId) ?? -1) + 1 }
  /**
   * Monotonically seed the minimum next turn ordinal for `sessionId` (e.g. from Hub hello cursors,
   * `node.session.open`, or history import) so a reconnected/re-paired node with an empty or lagging
   * local `digest.jsonl` never resets `turn_ended.turn` back to `0`.
   */
  seedTurnCount(sessionId: string, turnCount: number): void {
    if (!Number.isFinite(turnCount) || turnCount <= 0) return
    const minLastTurn = Math.trunc(turnCount) - 1
    const cur = this.turns.get(sessionId) ?? -1
    if (minLastTurn > cur) this.setTurn(sessionId, minLastTurn)
  }
  lastSeq(): number { return this.nextSeq - 1 }

  /** Entries with `seq > sinceSeq`, oldest first. `throughSeq` is the cursor to send next time (unchanged when nothing is new). */
  pull(sinceSeq: number, opts: { sessionId?: string | undefined; limit?: number | undefined } = {}): { entries: LedgerEntry[]; throughSeq: number; hasMore: boolean } {
    const limit = opts.limit ?? 100
    const all = this.entries.filter((e) => e.seq > sinceSeq && (opts.sessionId === undefined || e.sessionId === opts.sessionId))
    const entries = all.slice(0, limit)
    return { entries, throughSeq: entries.length > 0 ? entries[entries.length - 1]!.seq : sinceSeq, hasMore: all.length > entries.length }
  }
}
