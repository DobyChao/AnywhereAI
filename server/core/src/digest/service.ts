/**
 * Session digest store (super-agent-tools §3). Own work.
 *  capture : on a root `turn_ended` (and only then) exactly one entry per (session, turn) is written from the stored timeline: the turn's query, the LAST
 *            assistant text (never intermediate trace), outcome, tool counts, touched files, timestamps. Idempotent (UNIQUE(session,turn) + ON CONFLICT DO NOTHING),
 *            runs after commit on a per-session lane so it never slows the append path.
 *  privacy : private / sensitive sessions keep metadata only (no query/reply text, no summaries, no paths); secrets are scrubbed from everything else.
 *  push    : `core.digest.push` (device -> hub, for turns captured on the device) goes through the same sanitiser and dedupes by (session, turn).
 *  read    : head + entries with filters, FTS over query/reply text (application-layer tokenizer hook, substring fallback), freshness (fresh/stale/degraded).
 * No network calls: summarisation is a pluggable `Summarizer` (default truncation).
 */
import { ProtocolError, LIMITS, nativeQuestionReply, sanitizePgText, sanitizePgValue, type ParamsOf, type ResultOf, type DigestEntry } from '@anywhereai/protocol'
import type { Config } from '../config.ts'
import type { Db } from '../db/pool.ts'
import type { Log } from '../util/logger.ts'
import type { SessionStore, CommitInfo } from '../store/sessions.ts'
import type { Tokenizer } from '../docs/tokenize.ts'
import type { EmbeddingClient } from '../docs/embeddings.ts'
import type { SecretVault } from '../sources/secrets.ts'
import { KeyedQueue } from '../util/sync.ts'
import { TurnFold, type TurnEvent } from './capture.ts'
import { SummaryWorker, compressText, headTail, truncateText, type Summarizer } from './summarize.ts'
import { boundMarkdownText } from './markdown-bound.ts'
import { scrubText } from './scrub.ts'
import type { SessionRow } from '../store/rows.ts'
import { SUPER_AGENT_BRIEF_MAX_CHARS } from '../chief/board.ts'
import { extractSearchKeywords } from '../projects/related-sessions.ts'
import {
  DigestAiSettingsStore,
  GatewaySummaryClient,
  createEmbeddingClientFromConfig,
  fuseRrf,
  indexSessionEmbeddings,
  searchDigestVectors,
  type DigestLlmProtocol,
  type DigestSettingsPatch,
  type GatewaySyncInput,
  type PublicDigestAiSettings,
  type ResolvedDigestAiConfig,
} from './memory-ai.ts'
import { recordSystemTokenUsage } from '../analytics/token-usage.ts'

const L = LIMITS.digest
/** Maximum number of individual turn entries kept in `session_digest_entry` before compacting older turns. */
export const DIGEST_MAX_TURN_ENTRIES = 100
/** Number of earliest turn entries compressed into one front summary paragraph each time the cap is exceeded. */
export const DIGEST_COMPACT_BATCH_TURNS = 80
const DB_QUERY_TEXT_MAX = 1_600
const CJK = /[\u2e80-\u9fff\uf900-\ufaff\u3400-\u4dbf\u{20000}-\u{2fa1f}]+/gu
/**
 * Mixed-language segmentation for the FTS hook: CJK runs go through the segmenter (jieba segments ASCII into single letters, which would ruin English
 * matching), everything else is split into lower-case words and left to the 'simple' tsvector.
 */
export function segmentMixed(tokenize: Tokenizer, text: string): string {
  const out: string[] = []
  let last = 0
  for (const m of text.matchAll(CJK)) {
    const i = m.index ?? 0
    out.push(...text.slice(last, i).toLowerCase().split(/[^\p{L}\p{N}_]+/u).filter(Boolean))
    const seg = tokenize(m[0]).trim()
    if (seg !== '') out.push(...seg.split(/\s+/))
    last = i + m[0].length
  }
  out.push(...text.slice(last).toLowerCase().split(/[^\p{L}\p{N}_]+/u).filter(Boolean))
  return [...new Set(out)].join(' ')
}
const likeEscape = (s: string): string => s.replace(/[\\%_]/g, (m) => '\\' + m)

export type Freshness = { state: 'fresh' | 'stale' | 'degraded'; reason?: string; asOf: number | null; live: { query: string | null; sinceMs: number } | null }

export interface CompactedTurnInfo {
  fromTurn: number
  toTurn: number
  turnsCompacted: number
}

export interface CompressedPrefixView extends CompactedTurnInfo {
  summary: string
}

function parseCompactedTurnRef(raw: unknown): CompactedTurnInfo | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const r = raw as Record<string, unknown>
  if (r['compacted'] !== true) return undefined
  const fromTurn = typeof r['fromTurn'] === 'number' && Number.isFinite(r['fromTurn']) ? Math.max(0, Math.floor(r['fromTurn'])) : undefined
  const toTurn = typeof r['toTurn'] === 'number' && Number.isFinite(r['toTurn']) ? Math.max(0, Math.floor(r['toTurn'])) : undefined
  const turnsCompacted = typeof r['turnsCompacted'] === 'number' && Number.isFinite(r['turnsCompacted']) ? Math.max(1, Math.floor(r['turnsCompacted'])) : undefined
  if (fromTurn === undefined || toTurn === undefined || turnsCompacted === undefined) return undefined
  return { fromTurn, toTurn, turnsCompacted }
}

export interface EntryView {
  id: number; sessionId: string; turn: number; queryOrigin: string | null; querySummary: string | null; replySummary: string | null
  outcome: string; startedAt: number | null; endedAt: number | null; filesTouched: { paths: string[]; total: number; readHot?: string[] } | null; toolsUsed: Record<string, number> | null
  redacted: boolean; source: string
  /** Present on the front compacted-history entry when a session exceeded 100 turns and earlier turns were folded into one paragraph. */
  compacted?: CompactedTurnInfo
  /** detail 'full' only */
  queryText?: string | null; replyText?: string | null; replyLen?: number; replyTruncated?: boolean
  /** search only */
  snippet?: string; rank?: number
}
export interface HeadView {
  sessionId: string; agentId: string; deviceId: string | null; engineRef: string | null; cwd: string | null; title: string | null; startedBy: string | null; taskId: string | null; projectId: string | null
  privacy: 'normal' | 'private' | 'sensitive'; state: string | null; turnCount: number; briefSummary?: string | null; rollingSummary: string | null; summaryModel?: string | null; topics: string[] | null
  /** Present when the session exceeded 100 turns and its earliest 80-turn batch(es) were compressed into one paragraph at the front. */
  compressedPrefix?: CompressedPrefixView
  lastTurnAt: number | null; lastEventSeq: number; digestState: 'fresh' | 'stale' | 'degraded'; freshness: Freshness
}
export interface DigestItem { head: HeadView; entries: EntryView[]; /** private session: only the head is readable */ private: boolean }
export interface DigestQuery {
  session?: string | undefined; agent?: string | undefined; device?: string | undefined; cwd?: string | undefined; task?: string | undefined; project?: string | undefined; excludeProjects?: string[] | undefined; excludeSessions?: string[] | undefined; q?: string | undefined
  state?: string | undefined; includeArchived?: boolean | undefined; since?: number | undefined; limit: number; detail: 'head' | 'entries' | 'full'; entriesPerSession?: number | undefined
}
export interface DigestResult { items: DigestItem[]; asOf: number; stale: string[]; mode?: 'fts' | 'substring' | 'hybrid' }

/** Emitted after a NEW live entry was committed (not for pushed/backfilled ones). Drives the Chief wake-up events. */
export interface EntryEvent {
  sessionId: string; turn: number; outcome: string; querySummary: string | null; replySummary: string | null; endedAt: number
  agentId: string; deviceId: string | null; startedBy: string; taskId: string | null; privacy: string; fromSeq?: number; toSeq?: number
  queryOrigin?: string | null; hasUserQuery?: boolean; outcomeDetail?: string | null
  /** Number of files the turn touched (0/absent = none). Lets a failed-turn receipt say "work may be on disk". */
  filesTouched?: number
  /** Up to 20 distinct file paths created/edited during this turn (normal-privacy sessions only). */
  filesTouchedPaths?: string[]
  /** Up to 10 most-read / key files explored in this turn (normal-privacy sessions only). */
  filesReadHot?: string[]
}

export interface DigestDeps {
  db: Db; log: Log; store: SessionStore
  tokenize?: Tokenizer | undefined
  summarizer?: Summarizer | undefined
  now?: (() => number) | undefined
  /** epoch ms since which the device is offline (undefined = online) */
  offlineSince?: ((deviceId: string) => number | undefined) | undefined
  offlineDegradedMs?: number | undefined
  onEntry?: ((e: EntryEvent) => void) | undefined
  callDevice?: ((deviceId: string, params: ParamsOf<'node.session.digest_pull'>) => Promise<ResultOf<'node.session.digest_pull'>>) | undefined
  /** Runtime AI summarization & hybrid vector search dependencies (all optional, fail-open). */
  aiSettings?: DigestAiSettingsStore | undefined
  embedder?: EmbeddingClient | undefined
  pgvectorEnabled?: boolean | undefined
  llmFetch?: typeof fetch | undefined
  cfg?: Partial<Config> | undefined
  vault?: SecretVault | undefined
}

interface HeadRow {
  session_id: string; agent_id: string; device_id: string | null; engine_ref: string | null; cwd: string | null; title: string | null; started_by: string | null; task_id: string | null; project_id: string | null
  privacy: 'normal' | 'private' | 'sensitive'; state: string | null; turn_count: number; brief_summary: string | null; rolling_summary: string | null; summary_model: string | null; topics: string[] | null; last_turn_at: number | null
  last_event_seq: number; digest_state: 'fresh' | 'stale' | 'degraded'; live_query: string | null; live_since: number | null; s_state: string; turn_active: boolean; s_last_at: number
}
interface EntryRow {
  id: number; session_id: string; turn: number; turn_ref?: unknown; query_origin: string | null; query_text: string | null; query_summary: string | null; reply_text: string | null; reply_summary: string | null
  reply_len: number; reply_truncated: boolean; outcome: string; files_touched: { paths: string[]; total: number; readHot?: string[] } | null; tools_used: Record<string, number> | null
  started_at: number | null; ended_at: number | null; redacted: boolean; source: string; snippet?: string; rank?: number
}
const ENTRY_COLS = `e.id, e.session_id, e.turn, e.turn_ref, e.query_origin, e.query_text, e.query_summary, e.reply_text, e.reply_summary, e.reply_len, e.reply_truncated, e.outcome,
  e.files_touched, e.tools_used, e.started_at, e.ended_at, e.redacted, e.source`

interface BuiltEntry {
  turn: number; source: 'live' | 'push' | 'pull'; queryOrigin: string | null; queryText: string | null; querySummary: string | null; replyText: string | null; replySummary: string | null
  replyLen: number; replyTruncated: boolean; outcome: DigestEntry['outcome']; filesTouched: { paths: string[]; total: number; readHot?: string[] } | null; toolsUsed: Record<string, number> | null
  startedAt: number | null; endedAt: number | null; tokens: { in: number; out: number } | null; turnRef: unknown; redacted: boolean; ftsTokens: string; degraded: boolean
}
interface RawEntry {
  turn: number; source: BuiltEntry['source']; queryOrigin?: string | undefined; queryText?: string | undefined; querySummary?: string | undefined; replyText?: string | undefined; replySummary?: string | undefined
  replyLen?: number | undefined; replyTruncated?: boolean | undefined; outcome: DigestEntry['outcome']; filesTouched?: { paths: string[]; total: number; readHot?: string[] | undefined } | undefined; toolsUsed?: Record<string, number> | undefined
  startedAt?: number | undefined; endedAt?: number | undefined; tokens?: { in: number; out: number } | undefined; turnRef?: unknown
}

const MAX_CONCURRENT_DIGEST = 4

export class DigestService {
  private readonly lane = new KeyedQueue()
  private readonly aiLane = new KeyedQueue()
  private readonly pulls = new KeyedQueue()
  private readonly worker: SummaryWorker
  private readonly d: DigestDeps
  private readonly now: () => number
  readonly aiSettings: DigestAiSettingsStore
  private pending = 0
  private activeDigest = 0
  private readonly digestWaiters: Array<() => void> = []
  private idleWaiters: (() => void)[] = []
  private aiPending = 0
  private aiIdleWaiters: (() => void)[] = []
  private readonly queuedAiSessions = new Set<string>()
  readonly stats = { captured: 0, duplicates: 0, skipped: 0, degraded: 0, failures: 0, aiSummarized: 0, aiEmbedded: 0, aiFailures: 0 }

  constructor(d: DigestDeps) {
    this.d = d
    this.now = d.now ?? Date.now
    this.worker = new SummaryWorker(d.summarizer)
    this.aiSettings = d.aiSettings ?? new DigestAiSettingsStore({
      db: d.db,
      vault: d.vault,
      cfg: d.cfg,
      pgvectorEnabled: d.pgvectorEnabled,
      now: this.now,
    })
  }

  /** Subscribe to the session store (post-commit): turn capture + head mirror. Returns the unsubscribe function. */
  attach(): () => void {
    return this.d.store.addListener({
      onEvents: (c) => this.onCommit(c),
      onMeta: (m) => { if (m.kind !== 'ask-fork' && m.worker !== true) this.enqueue(m.id, async () => { await this.mirrorHead(m.id, m.privacy ?? 'normal', m.state) }) },
    })
  }

  /** Resolves when every queued capture / mirror task has finished (tests, graceful shutdown). */
  async idle(): Promise<void> {
    if (this.pending === 0) return
    await new Promise<void>((r) => this.idleWaiters.push(r))
  }

  /** Resolves when every queued background AI summary / embedding job has finished (tests, graceful shutdown). */
  async flushAi(): Promise<void> {
    await this.idle()
    while (this.aiPending > 0) {
      await new Promise<void>((r) => this.aiIdleWaiters.push(r))
    }
  }

  private async withDigestSlot<T>(fn: () => Promise<T>): Promise<T> {
    if (this.activeDigest >= MAX_CONCURRENT_DIGEST) {
      await new Promise<void>((resolve) => this.digestWaiters.push(resolve))
    }
    this.activeDigest += 1
    try {
      return await fn()
    } finally {
      this.activeDigest -= 1
      const next = this.digestWaiters.shift()
      if (next) next()
    }
  }

  private enqueue(sessionId: string, fn: () => Promise<void>): void {
    this.pending++
    void this.lane.run(sessionId, () => this.withDigestSlot(fn))
      .catch((e: Error) => { this.stats.failures++; this.d.log.error({ err: e.message, sessionId }, 'digest task failed') })
      .finally(() => { this.pending--; if (this.pending === 0) { const w = this.idleWaiters; this.idleWaiters = []; for (const r of w) r() } })
  }

  // ── Runtime AI summarization & hybrid vector settings API ────────────────────────────────────────────────
  async getAiSettings(): Promise<PublicDigestAiSettings> {
    return this.aiSettings.getPublic(Boolean(this.d.embedder?.configured))
  }

  async updateAiSettings(patch: DigestSettingsPatch): Promise<PublicDigestAiSettings> {
    return this.aiSettings.update(patch, Boolean(this.d.embedder?.configured))
  }

  async syncGatewaySettings(input: GatewaySyncInput): Promise<PublicDigestAiSettings> {
    return this.aiSettings.syncFromGateway(input, Boolean(this.d.embedder?.configured))
  }

  async testAiSummarizer(override: {
    protocol?: DigestLlmProtocol | undefined
    baseUrl?: string | undefined
    apiKey?: string | undefined
    model?: string | undefined
  } = {}): Promise<{ ok: true; latencyMs: number; model: string; sample: string }> {
    const cfg = await this.aiSettings.resolve()
    const client = new GatewaySummaryClient({
      protocol: override.protocol ?? cfg.llmProtocol,
      baseUrl: (override.baseUrl ?? cfg.llmBaseUrl).trim(),
      apiKey: (override.apiKey ?? cfg.llmApiKey).trim(),
      model: (override.model ?? cfg.llmModel).trim(),
      fetch: this.d.llmFetch,
    })
    if (!client.configured) {
      throw new ProtocolError('E_VALIDATION', 'summary model gateway URL, API key, and model ID must be configured first')
    }
    try {
      return await client.testConnection()
    } catch (err) {
      throw new ProtocolError('E_ANALYSIS_UNAVAILABLE', (err as Error).message)
    }
  }

  private resolveEmbedder(cfg: ResolvedDigestAiConfig): EmbeddingClient | undefined {
    if (!cfg.embeddingEnabled) return undefined
    if (cfg.embeddingBaseUrl && cfg.embeddingApiKey && cfg.embeddingModel) {
      if (this.d.embedder?.configured && !this.d.cfg?.AA_EMBED_URL && cfg.embeddingBaseUrl === (this.d.cfg?.AA_LLM_BASE_URL ?? '')) {
        return this.d.embedder
      }
      return createEmbeddingClientFromConfig(cfg, this.d.llmFetch)
    }
    if (this.d.embedder?.configured) return this.d.embedder
    return undefined
  }

  /** Non-blocking background refresh: runs LLM rolling summarizer and/or vector embedding indexer outside the capture lane. */
  private scheduleAiRefresh(sessionId: string): void {
    if (this.queuedAiSessions.has(sessionId)) return
    this.queuedAiSessions.add(sessionId)
    this.aiPending++
    void this.aiLane.run(sessionId, async () => {
      this.queuedAiSessions.delete(sessionId)
      await this.runAiRefresh(sessionId)
    })
      .catch((e: Error) => {
        this.stats.aiFailures++
        this.d.log.warn({ err: e.message, sessionId }, 'digest async AI refresh failed (fail-open)')
      })
      .finally(() => {
        this.aiPending--
        if (this.aiPending === 0) {
          const w = this.aiIdleWaiters
          this.aiIdleWaiters = []
          for (const r of w) r()
        }
      })
  }

  private async runAiRefresh(sessionId: string): Promise<void> {
    const cfg = await this.aiSettings.resolve()
    const wantLlm = cfg.llmEnabled && Boolean(cfg.llmBaseUrl && cfg.llmApiKey && cfg.llmModel)
    const embedder = this.resolveEmbedder(cfg)
    if (!wantLlm && !embedder) return

    const head = (await this.d.db.query<{
      privacy: string
      state: string
      title: string | null
      rolling_summary: string | null
      turn_count: number
    }>(
      `SELECT h.privacy, s.state, h.title, h.rolling_summary, h.turn_count
         FROM session_digest_head h JOIN sessions s ON s.id = h.session_id
        WHERE h.session_id = $1`,
      [sessionId],
    )).rows[0]
    if (!head || head.privacy !== 'normal' || head.state === 'archived') return

    if (wantLlm) {
      try {
        const entries = (await this.d.db.query<{
          turn: number
          turn_ref: unknown
          query_summary: string | null
          reply_summary: string | null
          outcome: string
          files_touched: { paths?: string[] } | null
        }>(
          `SELECT turn, turn_ref, query_summary, reply_summary, outcome, files_touched
             FROM session_digest_entry
            WHERE session_id = $1
            ORDER BY turn ASC
            LIMIT 200`,
          [sessionId],
        )).rows
        if (entries.length > 0) {
          const first = entries[0]!
          const comp = first.turn === 0 ? parseCompactedTurnRef(first.turn_ref) : undefined
          const recentRows = comp ? entries.slice(1).slice(-8) : entries.slice(-8)
          const totalTurns = Math.max(
            Number(head.turn_count) || 0,
            comp ? comp.turnsCompacted + (entries.length - 1) : entries.length,
          )
          const client = new GatewaySummaryClient({
            protocol: cfg.llmProtocol,
            baseUrl: cfg.llmBaseUrl,
            apiKey: cfg.llmApiKey,
            model: cfg.llmModel,
            fetch: this.d.llmFetch,
            onUsage: (u) => recordSystemTokenUsage(this.d.db, {
              occurredAt: this.now(),
              source: 'digest',
              model: u.model,
              tokensIn: u.tokensIn,
              tokensOut: u.tokensOut,
              cacheRead: u.cacheRead,
              cacheWrite: u.cacheWrite,
              reasoning: u.reasoning,
              sessionId,
            }),
          })
          const summary = await client.summarizeSession({
            title: head.title,
            existingRollingSummary: head.rolling_summary,
            compressedPrefix: comp ? (first.reply_summary ?? null) : null,
            recentTurns: recentRows.map((r) => ({
              turn: r.turn,
              querySummary: r.query_summary,
              replySummary: r.reply_summary,
              outcome: r.outcome,
              files: Array.isArray(r.files_touched?.paths) ? r.files_touched!.paths : undefined,
            })),
            totalTurns,
          })
          // Privacy re-check inside UPDATE WHERE clause guards against concurrent private flip mid-flight.
          await this.d.db.query(
            `UPDATE session_digest_head
                SET brief_summary = $2, rolling_summary = $3, summary_model = $4, summary_updated_at = $5
              WHERE session_id = $1 AND privacy = 'normal'`,
            [sessionId, summary.briefSummary, summary.rollingSummary, summary.model, this.now()],
          )
          this.stats.aiSummarized++
        }
      } catch (err) {
        this.stats.aiFailures++
        this.d.log.warn({ err: (err as Error).message, sessionId, model: cfg.llmModel }, 'digest LLM summarization failed (keeping deterministic summary)')
      }
    }

    if (embedder) {
      try {
        const pgReady = await this.aiSettings.isPgvectorReady()
        const written = await indexSessionEmbeddings(sessionId, {
          db: this.d.db,
          embedder,
          pgvectorReady: pgReady,
          log: this.d.log,
        })
        if (written > 0) this.stats.aiEmbedded += written
      } catch (err) {
        this.stats.aiFailures++
        this.d.log.warn({ err: (err as Error).message, sessionId }, 'digest vector indexing failed (fail-open)')
      }
    }
  }

  private onCommit(c: CommitInfo): void {
    let hasImportTurnEnd = false
    for (const ev of c.events) {
      if (ev.agentPath.length > 0) continue
      const e = ev as unknown as { seq: number; kind: string; input?: unknown; receivedAt: number; source?: { streamId?: string } }
      if (typeof e.source?.streamId === 'string' && e.source.streamId.startsWith('import:')) {
        if (e.kind === 'turn_ended') hasImportTurnEnd = true
        continue
      }
      if (e.kind === 'turn_ended') this.enqueue(c.sessionId, () => this.capture(c.sessionId, e.seq))
      else if (e.kind === 'exited') this.enqueue(c.sessionId, () => this.onRootExited(c.sessionId, e.seq))
      else if (e.kind === 'turn_started') this.enqueue(c.sessionId, () => this.setLive(c.sessionId, e.receivedAt, typeof e.input === 'string' ? e.input : undefined, true))
      else if (e.kind === 'user_message' && typeof e.input === 'string' && !nativeQuestionReply(e.input)) this.enqueue(c.sessionId, () => this.setLive(c.sessionId, e.receivedAt, e.input as string, false))
    }
    if (hasImportTurnEnd) {
      this.enqueue(c.sessionId, async () => { await this.extractImportedSessionInLane(c.sessionId, { allowUnclosed: false }) })
    }
  }

  // ── head ──────────────────────────────────────────────────────────────────────────────────────────────────
  /** Create / refresh the head from the sessions row (the hub's session row is authoritative for every mirrored field). */
  private async upsertHead(sessionId: string, rawPatch: { lastTurnAt?: number | undefined; lastEventSeq?: number | undefined; turnCount?: number | undefined; digestState?: 'fresh' | 'stale' | 'degraded' | undefined; brief?: string | undefined; rolling?: string | undefined; topics?: string[] | undefined; clearLive?: boolean | undefined } = {}): Promise<void> {
    const patch = sanitizePgValue(rawPatch)
    await this.d.db.query(
      `INSERT INTO session_digest_head AS h (session_id, agent_id, device_id, engine_ref, cwd, title, started_by, task_id, project_id, privacy, state, turn_count, last_turn_at, last_event_seq, digest_state, brief_summary, rolling_summary, topics)
       SELECT s.id, s.agent_id, s.device_id, s.engine_ref, s.cwd, s.title, s.started_by, s.task_id, s.project_id, s.privacy, s.state, GREATEST(s.turn_count, COALESCE($8::int, 0)), $2::bigint, COALESCE($3::bigint, 0), COALESCE($4::text, 'fresh'), $9::text, $5::text, $6::jsonb
         FROM sessions s WHERE s.id = $1 FOR SHARE
       ON CONFLICT (session_id) DO UPDATE SET
         agent_id = EXCLUDED.agent_id, device_id = EXCLUDED.device_id, engine_ref = EXCLUDED.engine_ref, cwd = EXCLUDED.cwd, title = EXCLUDED.title, started_by = EXCLUDED.started_by,
         task_id = EXCLUDED.task_id, project_id = EXCLUDED.project_id, privacy = EXCLUDED.privacy, state = EXCLUDED.state, turn_count = GREATEST(h.turn_count, EXCLUDED.turn_count),
         last_turn_at = CASE WHEN $2::bigint IS NULL THEN h.last_turn_at ELSE GREATEST(COALESCE(h.last_turn_at, 0), $2::bigint) END,
         last_event_seq = CASE WHEN $3::bigint IS NULL THEN h.last_event_seq ELSE GREATEST(h.last_event_seq, $3::bigint) END,
         digest_state = COALESCE($4::text, h.digest_state), brief_summary = COALESCE($9::text, h.brief_summary), rolling_summary = COALESCE($5::text, h.rolling_summary), topics = COALESCE($6::jsonb, h.topics),
         live_query = CASE WHEN $7::boolean THEN NULL ELSE h.live_query END, live_since = CASE WHEN $7::boolean THEN NULL ELSE h.live_since END`,
      [sessionId, patch.lastTurnAt ?? null, patch.lastEventSeq ?? null, patch.digestState ?? null, patch.rolling ?? null, patch.topics ? JSON.stringify(patch.topics) : null, patch.clearLive === true, patch.turnCount ?? null, patch.brief ?? null])
  }

  /** Head follows the session row; a session turning private/sensitive loses the text it already had in the digest. */
  private async mirrorHead(sessionId: string, privacy: string, state?: string): Promise<void> {
    if (privacy !== 'normal') await this.stripText(sessionId)
    if (state === 'archived') {
      await this.d.db.query(
        `UPDATE session_digest_head SET state='archived', live_query=NULL, live_since=NULL WHERE session_id=$1`,
        [sessionId],
      )
      return
    }
    await this.upsertHead(sessionId)
  }
  private async stripText(sessionId: string): Promise<void> {
    const pgReady = await this.aiSettings.isPgvectorReady()
    if (pgReady) {
      await this.d.db.query(
        `UPDATE session_digest_entry
            SET query_text=NULL, query_summary=NULL, reply_text='', reply_summary=NULL, reply_len=0, files_touched=NULL, fts_tokens='', redacted=false,
                embedding=NULL, embedding_vec=NULL, embedding_model=NULL, embedding_hash=NULL
          WHERE session_id=$1`, [sessionId])
    } else {
      await this.d.db.query(
        `UPDATE session_digest_entry
            SET query_text=NULL, query_summary=NULL, reply_text='', reply_summary=NULL, reply_len=0, files_touched=NULL, fts_tokens='', redacted=false,
                embedding_vec=NULL, embedding_model=NULL, embedding_hash=NULL
          WHERE session_id=$1`, [sessionId])
    }
    await this.d.db.query(
      `UPDATE session_digest_head
          SET live_query=NULL, brief_summary=NULL, rolling_summary=NULL, summary_model=NULL, summary_updated_at=NULL,
              topics=NULL, embedding_vec=NULL, embedding_model=NULL, embedding_hash=NULL
        WHERE session_id=$1`, [sessionId])
  }

  private async setLive(sessionId: string, since: number, query: string | undefined, resetSince: boolean): Promise<void> {
    const s = await this.d.store.getRow(sessionId)
    if (!s || s.kind === 'ask-fork' || s.worker === true) return
    await this.upsertHead(sessionId)
    const q = query === undefined ? null : sanitizePgText(truncateText(scrubText(query).text, L.querySummary))
    await this.d.db.query(
      `UPDATE session_digest_head h SET live_since = CASE WHEN $4::boolean THEN $2::bigint ELSE COALESCE(h.live_since, $2::bigint) END,
              live_query = CASE WHEN s.privacy = 'normal' THEN COALESCE($3::text, h.live_query) ELSE NULL END
         FROM sessions s WHERE h.session_id = $1 AND s.id = h.session_id`, [sessionId, since, q, resetSince])
  }

  /** Heads for sessions that predate the digest feature (boot). Excludes archived sessions. */
  async backfillHeads(): Promise<number> {
    const r = await this.d.db.query(
      `INSERT INTO session_digest_head (session_id, agent_id, device_id, engine_ref, cwd, title, started_by, task_id, project_id, privacy, state, turn_count)
       SELECT s.id, s.agent_id, s.device_id, s.engine_ref, s.cwd, s.title, s.started_by, s.task_id, s.project_id, s.privacy, s.state, s.turn_count
         FROM sessions s
        WHERE s.kind = 'normal' AND s.worker = false AND s.state <> 'archived'
       ON CONFLICT DO NOTHING`)
    await this.d.db.query(
      `UPDATE session_digest_head h SET project_id = s.project_id, state = s.state FROM sessions s
        WHERE h.session_id = s.id AND (h.project_id IS DISTINCT FROM s.project_id OR h.state IS DISTINCT FROM s.state)`)
    return r.rowCount ?? 0
  }

  // ── building entries (shared by capture / push / pull) ────────────────────────────────────────────────────
  private async build(privacy: string, raw: RawEntry): Promise<BuiltEntry> {
    const base: BuiltEntry = {
      turn: raw.turn, source: raw.source, queryOrigin: raw.queryOrigin ? sanitizePgText(raw.queryOrigin).slice(0, 200) : null, queryText: null, querySummary: null, replyText: '', replySummary: null,
      replyLen: 0, replyTruncated: false, outcome: raw.outcome, filesTouched: null, toolsUsed: raw.toolsUsed ? sanitizePgValue(raw.toolsUsed) : null, startedAt: raw.startedAt ?? null, endedAt: raw.endedAt ?? null,
      tokens: raw.tokens ? sanitizePgValue(raw.tokens) : null, turnRef: raw.turnRef ? sanitizePgValue(raw.turnRef) : null, redacted: false, ftsTokens: '', degraded: false,
    }
    if (privacy !== 'normal') return base                       // metadata only: outcome, times, tool counts
    let redacted = false
    const clean = (s: string): string => { const r = scrubText(sanitizePgText(s)); if (r.changed) redacted = true; return r.text }
    const q = clean(raw.queryText ?? '')
    const rt = clean(raw.replyText ?? '')
    const qCap = headTail(q, Math.min(L.queryText, DB_QUERY_TEXT_MAX), 0.3)
    const rCap = rt.length <= L.replyText
      ? { text: rt, truncated: false }
      : { text: boundMarkdownText(rt, L.replyText, { tailShare: 0.2 }), truncated: true }
    const qs = raw.querySummary !== undefined ? { text: truncateText(clean(raw.querySummary), L.querySummary), degraded: false } : await this.worker.run(q, L.querySummary)
    const rs = raw.replySummary !== undefined ? { text: truncateText(clean(raw.replySummary), L.replySummary), degraded: false }
      : rt === '' ? { text: raw.filesTouched && raw.filesTouched.total > 0 ? `(no text reply; touched ${String(raw.filesTouched.total)} file(s))` : '(no text reply)', degraded: false } : await this.worker.run(rt, L.replySummary)
    base.queryText = q === '' ? null : qCap.text
    base.querySummary = qs.text === '' ? null : qs.text
    base.replyText = rCap.text
    base.replySummary = rs.text
    base.replyLen = Math.max(raw.replyLen ?? rt.length, rt.length)
    base.replyTruncated = (raw.replyTruncated ?? false) || rCap.truncated || base.replyLen > rCap.text.length
    const cleanReadHot = Array.isArray(raw.filesTouched?.readHot)
      ? raw.filesTouched.readHot.filter((p): p is string => typeof p === 'string' && p.trim() !== '').slice(0, 10).map((p) => clean(p).slice(0, 4_096))
      : []
    base.filesTouched = raw.filesTouched
      ? {
          paths: raw.filesTouched.paths.slice(0, 20).map((p) => clean(p).slice(0, 4_096)),
          total: raw.filesTouched.total,
          ...(cleanReadHot.length > 0 ? { readHot: cleanReadHot } : {}),
        }
      : null
    base.redacted = redacted
    base.degraded = qs.degraded || rs.degraded
    const ftsFiles = [...(base.filesTouched?.paths ?? []), ...(base.filesTouched?.readHot ?? [])]
    const filesText = ftsFiles.length > 0 ? `\n${ftsFiles.join(' ')}` : ''
    base.ftsTokens = this.d.tokenize ? segmentMixed(this.d.tokenize, `${base.queryText ?? ''}\n${base.replyText}${filesText}`) : ''
    return base
  }

  private async nextAvailableTurn(sessionId: string): Promise<number> {
    const r = (await this.d.db.query<{ next_turn: number | null }>(
      `SELECT MAX(
                GREATEST(
                  turn,
                  CASE WHEN turn = 0 AND (turn_ref->>'compacted') = 'true'
                       THEN COALESCE((turn_ref->>'toTurn')::int, 0)
                       ELSE turn END
                )
              ) + 1 AS next_turn
         FROM session_digest_entry
        WHERE session_id=$1`,
      [sessionId],
    )).rows[0]
    return r?.next_turn ?? 0
  }

  private async insertEntry(sessionId: string, e: BuiltEntry): Promise<boolean> {
    const r = await this.d.db.query(
      `INSERT INTO session_digest_entry (session_id, turn, turn_ref, query_origin, query_text, query_summary, reply_text, reply_summary, reply_len, reply_truncated, outcome,
                                         files_touched, tools_used, started_at, ended_at, tokens, redacted, source, fts_tokens)
       VALUES ($1,$2,$3::jsonb,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::jsonb,$14,$15,$16::jsonb,$17,$18,$19) ON CONFLICT (session_id, turn) DO NOTHING`,
      [sessionId, e.turn, e.turnRef === null ? null : JSON.stringify(e.turnRef), e.queryOrigin, e.queryText, e.querySummary, e.replyText, e.replySummary, e.replyLen, e.replyTruncated, e.outcome,
        e.filesTouched ? JSON.stringify(e.filesTouched) : null, e.toolsUsed ? JSON.stringify(e.toolsUsed) : null, e.startedAt, e.endedAt, e.tokens ? JSON.stringify(e.tokens) : null, e.redacted, e.source, e.ftsTokens])
    return (r.rowCount ?? 0) > 0
  }

  /** When a root `exited` arrives without a preceding `turn_ended`, capture any unclosed open turn and clear live status. */
  private async onRootExited(sessionId: string, exitSeq: number): Promise<void> {
    const s = await this.d.store.getRow(sessionId)
    if (!s || s.kind === 'ask-fork' || s.worker === true) return
    const prev = (await this.d.db.query<{ seq: number | null }>(
      `SELECT max(seq) AS seq FROM session_events WHERE session_id=$1 AND seq < $2 AND kind='turn_ended' AND agent_path='[]'::jsonb`, [sessionId, exitSeq])).rows[0]?.seq ?? 0
    const fold = new TurnFold()
    let exitCode: unknown
    let after = prev
    for (;;) {
      const page = (await this.d.db.query<{ seq: number; kind: string; payload: Record<string, unknown>; agent_path: unknown; received_at: number }>(
        `SELECT seq, kind, payload, agent_path, received_at FROM session_events WHERE session_id=$1 AND seq > $2 AND seq <= $3 ORDER BY seq ASC LIMIT 2000`, [sessionId, after, exitSeq])).rows
      for (const r of page) {
        const agentPath = Array.isArray(r.agent_path) ? r.agent_path.filter((x): x is string => typeof x === 'string') : []
        if (r.kind === 'exited' && agentPath.length === 0) exitCode = r.payload['code']
        fold.feed({ seq: r.seq, kind: r.kind, payload: r.payload, agentPath, receivedAt: r.received_at } satisfies TurnEvent)
      }
      if (page.length < 2000) break
      after = page[page.length - 1]?.seq ?? exitSeq
    }
    const f = fold.result(undefined, { allowUnclosed: true })
    if (!f || !f.hasContent) {
      await this.upsertHead(sessionId, { clearLive: true })
      return
    }
    const ordinal = await this.nextAvailableTurn(sessionId)
    const filesPayload = f.files.total > 0 || f.filesReadHot.length > 0
      ? { ...f.files, ...(f.filesReadHot.length > 0 ? { readHot: f.filesReadHot } : {}) }
      : undefined
    const entry = await this.build(s.privacy, {
      turn: ordinal,
      source: 'live',
      queryOrigin: f.queryOrigin,
      queryText: f.queryText,
      replyText: f.reply?.text ?? '',
      replyLen: f.reply?.len ?? 0,
      replyTruncated: f.reply?.truncated ?? false,
      outcome: exitCode === 0 ? 'done' : 'interrupted',
      filesTouched: filesPayload,
      toolsUsed: Object.keys(f.toolsUsed).length > 0 ? f.toolsUsed : undefined,
      startedAt: f.startedAt,
      endedAt: f.endedAt ?? this.now(),
      turnRef: Object.fromEntries(Object.entries(f.turnRef).filter(([, v]) => v !== undefined)),
    })
    const inserted = await this.insertEntry(sessionId, entry)
    if (inserted) await this.compactSessionEntries(sessionId, s.privacy)
    const summaries = s.privacy === 'normal' ? await this.computeRollingAndBrief(sessionId) : {}
    await this.upsertHead(sessionId, {
      lastTurnAt: entry.endedAt ?? this.now(),
      lastEventSeq: exitSeq,
      ...(summaries.brief !== undefined ? { brief: summaries.brief } : {}),
      ...(summaries.rolling !== undefined ? { rolling: summaries.rolling } : {}),
      clearLive: true,
    })
    if (inserted) {
      this.stats.captured++
      this.emitEntry(s, entry, {
        hasUserQuery: f.hasUserQuery,
        ...(s.privacy === 'normal' && exitCode !== 0 && exitCode !== undefined ? { outcomeDetail: `exit_code=${String(exitCode)}` } : {}),
      })
    }
  }

  // ── capture (turn_ended) ──────────────────────────────────────────────────────────────────────────────────
  private async capture(sessionId: string, endSeq: number): Promise<void> {
    const s = await this.d.store.getRow(sessionId)
    if (!s || s.kind === 'ask-fork' || s.worker === true) return
    const prev = (await this.d.db.query<{ seq: number | null }>(
      `SELECT max(seq) AS seq FROM session_events WHERE session_id=$1 AND seq < $2 AND kind='turn_ended' AND agent_path='[]'::jsonb`, [sessionId, endSeq])).rows[0]?.seq ?? 0
    const fold = new TurnFold()
    let after = prev
    for (;;) {
      const page = (await this.d.db.query<{ seq: number; kind: string; payload: Record<string, unknown>; agent_path: unknown; received_at: number }>(
        `SELECT seq, kind, payload, agent_path, received_at FROM session_events WHERE session_id=$1 AND seq > $2 AND seq <= $3 ORDER BY seq ASC LIMIT 2000`, [sessionId, after, endSeq])).rows
      for (const r of page) {
        const agentPath = Array.isArray(r.agent_path) ? r.agent_path.filter((x): x is string => typeof x === 'string') : []
        fold.feed({ seq: r.seq, kind: r.kind, payload: r.payload, agentPath, receivedAt: r.received_at } satisfies TurnEvent)
      }
      if (page.length < 2000) break
      after = page[page.length - 1]?.seq ?? endSeq
    }
    const f = fold.result()
    if (!f || !f.hasContent) { this.stats.skipped++; await this.upsertHead(sessionId, { clearLive: true }); return }
    // Idempotency guard: if this exact live `turn_ended` event (`endSeq`) was already captured, treat as duplicate.
    const alreadyCaptured = (await this.d.db.query<{ turn: number }>(
      `SELECT turn FROM session_digest_entry WHERE session_id=$1 AND source='live' AND (turn_ref->>'toSeq')=$2::text LIMIT 1`,
      [sessionId, String(endSeq)],
    )).rows[0]
    if (alreadyCaptured) {
      this.stats.duplicates++
      await this.upsertHead(sessionId, { lastTurnAt: f.endedAt ?? this.now(), lastEventSeq: endSeq, clearLive: true })
      return
    }
    const prefixRow = (await this.d.db.query<{ turn_ref: unknown }>(
      `SELECT turn_ref FROM session_digest_entry WHERE session_id=$1 AND turn=0`,
      [sessionId],
    )).rows[0]
    const compactedThroughTurn = parseCompactedTurnRef(prefixRow?.turn_ref)?.toTurn ?? -1
    let ordinal: number
    let skipAsDuplicate = false
    if (f.explicitTurn !== undefined) {
      ordinal = f.explicitTurn
      if (ordinal <= compactedThroughTurn) {
        if (f.hasUserQuery) {
          const prevExplicit = ordinal
          ordinal = await this.nextAvailableTurn(sessionId)
          this.d.log.warn({ sessionId, explicitTurn: prevExplicit, allocatedTurn: ordinal, compactedThroughTurn }, 'reallocated explicit turn colliding with compacted prefix')
        } else {
          skipAsDuplicate = true
        }
      } else {
        const existing = (await this.d.db.query<{ source: string; turn_ref: unknown; query_text: string | null; ended_at: number | null }>(
          `SELECT source, turn_ref, query_text, ended_at FROM session_digest_entry WHERE session_id=$1 AND turn=$2`,
          [sessionId, ordinal],
        )).rows[0]
        if (existing) {
          if (!f.hasUserQuery) {
            // Replay of a turn without a fresh user query preserves first-capture-wins deduplication.
            skipAsDuplicate = true
          } else {
            const isCompacted = ordinal === 0 && parseCompactedTurnRef(existing.turn_ref) !== undefined
            const samePushOrPull = !isCompacted
              && (existing.source === 'push' || existing.source === 'pull')
              && (s.privacy !== 'normal' || (existing.query_text ?? '').trim() === (f.queryText ?? '').trim())
              && (existing.ended_at === null || f.endedAt === undefined || Math.abs(Number(existing.ended_at) - f.endedAt) < 60_000)
            if (samePushOrPull) {
              skipAsDuplicate = true
            } else {
              // Stale explicit turn (e.g. reconnected/adopted device with fresh local digest.jsonl):
              // reallocate monotonically instead of dropping the genuine turn and its dispatch receipts.
              const prevExplicit = ordinal
              ordinal = await this.nextAvailableTurn(sessionId)
              this.d.log.warn({ sessionId, explicitTurn: prevExplicit, allocatedTurn: ordinal, existingSource: existing.source }, 'reallocated colliding explicit turn ordinal')
            }
          }
        }
      }
    } else {
      ordinal = await this.nextAvailableTurn(sessionId)
    }
    const filesPayload = f.files.total > 0 || f.filesReadHot.length > 0
      ? { ...f.files, ...(f.filesReadHot.length > 0 ? { readHot: f.filesReadHot } : {}) }
      : undefined
    const entry = await this.build(s.privacy, {
      turn: ordinal, source: 'live', queryOrigin: f.queryOrigin, queryText: f.queryText, replyText: f.reply?.text ?? '', replyLen: f.reply?.len ?? 0, replyTruncated: f.reply?.truncated ?? false,
      outcome: f.outcome, filesTouched: filesPayload, toolsUsed: Object.keys(f.toolsUsed).length > 0 ? f.toolsUsed : undefined,
      startedAt: f.startedAt, endedAt: f.endedAt, turnRef: Object.fromEntries(Object.entries(f.turnRef).filter(([, v]) => v !== undefined)),
    })
    const inserted = skipAsDuplicate ? false : await this.insertEntry(sessionId, entry)
    if (entry.degraded) this.stats.degraded++
    if (inserted) await this.compactSessionEntries(sessionId, s.privacy)
    const summaries = s.privacy === 'normal' ? await this.computeRollingAndBrief(sessionId) : {}
    await this.upsertHead(sessionId, {
      lastTurnAt: f.endedAt ?? this.now(),
      lastEventSeq: endSeq,
      ...(summaries.brief !== undefined ? { brief: summaries.brief } : {}),
      ...(summaries.rolling !== undefined ? { rolling: summaries.rolling } : {}),
      ...(entry.degraded ? { digestState: 'degraded' as const } : {}),
      clearLive: true,
    })
    if (!inserted) { this.stats.duplicates++; return }
    this.stats.captured++
    this.emitEntry(s, entry, {
      hasUserQuery: f.hasUserQuery,
      ...(s.privacy === 'normal' && f.outcomeDetail ? { outcomeDetail: scrubText(sanitizePgText(f.outcomeDetail)).text.slice(0, 240) } : {}),
    })
    if (s.privacy === 'normal' && s.state !== 'archived') this.scheduleAiRefresh(sessionId)
  }

  /**
   * Enforce the per-session digest turn cap (`DIGEST_MAX_TURN_ENTRIES = 100`):
   * whenever individual turn entries exceed 100, compress the earliest 80 turns (merging with any
   * previously compacted prefix) into ONE cohesive paragraph stored at `turn = 0` (placed at the front).
   */
  private async compactSessionEntries(sessionId: string, privacy: string): Promise<boolean> {
    type CompactRow = {
      id: number
      turn: number
      turn_ref: unknown
      query_summary: string | null
      reply_summary: string | null
      reply_text: string | null
      outcome: string
      files_touched: { paths?: string[]; total?: number } | null
      tools_used: Record<string, number> | null
      started_at: number | null
      ended_at: number | null
      redacted: boolean
    }
    const all = (await this.d.db.query<CompactRow>(
      `SELECT id, turn, turn_ref, query_summary, reply_summary, reply_text, outcome, files_touched, tools_used, started_at, ended_at, redacted
         FROM session_digest_entry
        WHERE session_id=$1
        ORDER BY turn ASC`,
      [sessionId],
    )).rows
    if (all.length <= DIGEST_MAX_TURN_ENTRIES) return false

    const firstMeta = all[0]?.turn === 0 ? parseCompactedTurnRef(all[0].turn_ref) : undefined
    const existingPrefix = firstMeta ? { row: all[0]!, meta: firstMeta } : undefined
    const detailRows = existingPrefix ? all.slice(1) : all.slice()
    if (detailRows.length <= DIGEST_MAX_TURN_ENTRIES) return false

    let prefixMeta: CompactedTurnInfo | undefined = existingPrefix?.meta
    let prefixText = privacy === 'normal'
      ? (existingPrefix?.row.reply_text?.trim() || existingPrefix?.row.reply_summary?.trim() || '')
      : ''
    const fileSet = new Set<string>()
    let extraFilesTotal = 0
    if (existingPrefix?.row.files_touched) {
      const ps = existingPrefix.row.files_touched.paths ?? []
      for (const p of ps) if (typeof p === 'string' && p.trim()) fileSet.add(p.trim())
      extraFilesTotal = Math.max(0, (existingPrefix.row.files_touched.total ?? ps.length) - ps.length)
    }
    const toolCounts: Record<string, number> = {}
    if (existingPrefix?.row.tools_used) {
      for (const [k, v] of Object.entries(existingPrefix.row.tools_used)) {
        if (typeof v === 'number' && Number.isFinite(v)) toolCounts[k] = (toolCounts[k] ?? 0) + v
      }
    }
    let startedAt: number | null = existingPrefix?.row.started_at !== undefined && existingPrefix.row.started_at !== null ? Number(existingPrefix.row.started_at) : null
    let endedAt: number | null = existingPrefix?.row.ended_at !== undefined && existingPrefix.row.ended_at !== null ? Number(existingPrefix.row.ended_at) : null
    let redacted = existingPrefix?.row.redacted === true
    let degraded = false
    const deleteIds: number[] = []
    if (existingPrefix) deleteIds.push(Number(existingPrefix.row.id))

    while (detailRows.length > DIGEST_MAX_TURN_ENTRIES) {
      const batch = detailRows.splice(0, DIGEST_COMPACT_BATCH_TURNS)
      if (batch.length === 0) break
      const batchFiles = new Set<string>()
      let batchFails = 0
      for (const row of batch) {
        deleteIds.push(Number(row.id))
        if (row.redacted) redacted = true
        if (row.outcome === 'failed' || row.outcome === 'stopped' || row.outcome === 'interrupted') batchFails++
        if (row.started_at !== null) {
          const st = Number(row.started_at)
          startedAt = startedAt === null ? st : Math.min(startedAt, st)
        }
        if (row.ended_at !== null) {
          const en = Number(row.ended_at)
          endedAt = endedAt === null ? en : Math.max(endedAt, en)
        }
        if (privacy === 'normal' && Array.isArray(row.files_touched?.paths)) {
          for (const p of row.files_touched!.paths!) {
            if (typeof p === 'string' && p.trim()) {
              fileSet.add(p.trim())
              batchFiles.add(p.trim())
            }
          }
        }
        if (row.tools_used) {
          for (const [k, v] of Object.entries(row.tools_used)) {
            if (typeof v === 'number' && Number.isFinite(v)) toolCounts[k] = (toolCounts[k] ?? 0) + v
          }
        }
      }

      const fromTurn = prefixMeta ? prefixMeta.fromTurn : batch[0]!.turn
      const toTurn = batch[batch.length - 1]!.turn
      const turnsCompacted = (prefixMeta?.turnsCompacted ?? 0) + batch.length

      if (privacy === 'normal') {
        const segments: string[] = []
        if (prefixText) {
          const prevClean = prefixText.replace(/^前\s*\d+\s*轮（第\s*\d+[–-]\d+\s*轮）历史压缩摘要[：:]\s*/, '').trim()
          if (prevClean) segments.push(compressText(prevClean, 360, 0.4))
        } else {
          const firstQuery = batch.find((r) => r.query_summary?.trim())?.query_summary?.trim()
          if (firstQuery) segments.push(`初始围绕「${compressText(firstQuery, 120, 0.35)}」展开`)
        }

        // Sample up to 3 representative milestone turns inside this 80-turn batch
        const sampleIndices = new Set<number>()
        const milestones = batch
          .map((r, i) => ({ r, i }))
          .filter(({ r, i }) => i > 0 && i < batch.length - 1 && ((r.files_touched?.paths?.length ?? 0) > 0 || r.outcome === 'failed'))
        if (milestones.length > 0) {
          sampleIndices.add(milestones[0]!.i)
          if (milestones.length > 2) sampleIndices.add(milestones[Math.floor(milestones.length / 2)]!.i)
          sampleIndices.add(milestones[milestones.length - 1]!.i)
        } else if (batch.length >= 4) {
          sampleIndices.add(Math.floor(batch.length * 0.33))
          sampleIndices.add(Math.floor(batch.length * 0.66))
        }
        const milestoneParts: string[] = []
        for (const idx of [...sampleIndices].sort((a, b) => a - b).slice(0, 3)) {
          const row = batch[idx]!
          const q = row.query_summary?.trim()
          const r = row.reply_summary?.trim()
          const snippet = q && r
            ? `第${String(row.turn + 1)}轮「${compressText(q, 55, 0.3)}」→${compressText(r, 75, 0.45)}`
            : (r ? `第${String(row.turn + 1)}轮：${compressText(r, 90, 0.45)}` : (q ? `第${String(row.turn + 1)}轮「${compressText(q, 90, 0.35)}」` : ''))
          if (snippet) milestoneParts.push(snippet)
        }
        if (milestoneParts.length > 0) segments.push(`期间推进：${milestoneParts.join('；')}`)

        const lastReply = [...batch].reverse().find((r) => r.reply_summary?.trim())?.reply_summary?.trim()
        if (lastReply) segments.push(`至第${String(toTurn + 1)}轮阶段结果：${compressText(lastReply, 180, 0.45)}`)
        if (batchFiles.size > 0) {
          const fl = [...batchFiles]
          segments.push(`涉及文件${String(fl.length)}个（${fl.slice(0, 5).join('、')}${fl.length > 5 ? ' 等' : ''}）`)
        }
        if (batchFails > 0) segments.push(`含${String(batchFails)}轮异常/中断`)

        const header = `前 ${String(turnsCompacted)} 轮（第 ${String(fromTurn + 1)}–${String(toTurn + 1)} 轮）历史压缩摘要：`
        const bodyRaw = segments.join('；').replace(/\s+/g, ' ').trim()
        const scrubbed = scrubText(bodyRaw)
        if (scrubbed.changed) redacted = true
        const summarized = this.d.summarizer
          ? await this.worker.run(scrubbed.text, Math.max(200, L.replySummary - header.length))
          : { text: compressText(scrubbed.text, Math.max(200, L.replySummary - header.length), 0.45), degraded: false }
        if (summarized.degraded) degraded = true
        prefixText = `${header}${summarized.text.replace(/\s+/g, ' ').trim()}`
      }
      prefixMeta = { fromTurn, toTurn, turnsCompacted }
    }

    if (!prefixMeta) return false
    const finalParagraph = privacy === 'normal' ? truncateText(prefixText, L.replySummary) : ''
    const querySummary = privacy === 'normal'
      ? truncateText(`前 ${String(prefixMeta.turnsCompacted)} 轮历史压缩摘要（第 ${String(prefixMeta.fromTurn + 1)}–${String(prefixMeta.toTurn + 1)} 轮）`, L.querySummary)
      : null
    const filesArr = [...fileSet]
    const filesTouched = privacy === 'normal' && filesArr.length > 0
      ? { paths: filesArr.slice(0, 20).map((p) => p.slice(0, 4_096)), total: filesArr.length + extraFilesTotal }
      : null
    const toolsUsed = Object.keys(toolCounts).length > 0 ? toolCounts : null
    const compactedFilesText = filesTouched?.paths?.length ? `\n${filesTouched.paths.join(' ')}` : ''
    const ftsTokens = privacy === 'normal' && this.d.tokenize
      ? segmentMixed(this.d.tokenize, `${querySummary ?? ''}\n${finalParagraph}${compactedFilesText}`)
      : ''
    const turnRef = { compacted: true, fromTurn: prefixMeta.fromTurn, toTurn: prefixMeta.toTurn, turnsCompacted: prefixMeta.turnsCompacted }

    await this.d.db.tx(async (c) => {
      if (deleteIds.length > 0) {
        await c.query(`DELETE FROM session_digest_entry WHERE session_id=$1 AND id = ANY($2::bigint[])`, [sessionId, deleteIds])
      }
      await c.query(
        `INSERT INTO session_digest_entry (session_id, turn, turn_ref, query_origin, query_text, query_summary, reply_text, reply_summary, reply_len, reply_truncated, outcome,
                                           files_touched, tools_used, started_at, ended_at, tokens, redacted, source, fts_tokens)
         VALUES ($1, 0, $2::jsonb, 'system', NULL, $3, $4, $5, $6, false, 'done', $7::jsonb, $8::jsonb, $9, $10, NULL, $11, 'pull', $12)
         ON CONFLICT (session_id, turn) DO UPDATE SET
           turn_ref = EXCLUDED.turn_ref, query_origin = EXCLUDED.query_origin, query_text = EXCLUDED.query_text,
           query_summary = EXCLUDED.query_summary, reply_text = EXCLUDED.reply_text, reply_summary = EXCLUDED.reply_summary,
           reply_len = EXCLUDED.reply_len, reply_truncated = EXCLUDED.reply_truncated, outcome = EXCLUDED.outcome,
           files_touched = EXCLUDED.files_touched, tools_used = EXCLUDED.tools_used, started_at = EXCLUDED.started_at,
           ended_at = EXCLUDED.ended_at, redacted = EXCLUDED.redacted, source = EXCLUDED.source, fts_tokens = EXCLUDED.fts_tokens`,
        [
          sessionId,
          JSON.stringify(turnRef),
          querySummary,
          finalParagraph,
          privacy === 'normal' ? finalParagraph : null,
          finalParagraph.length,
          filesTouched ? JSON.stringify(filesTouched) : null,
          toolsUsed ? JSON.stringify(toolsUsed) : null,
          startedAt,
          endedAt,
          redacted,
          ftsTokens,
        ],
      )
    })
    if (degraded) this.stats.degraded++
    return true
  }

  /**
   * Deterministic zero-cost rolling summary (`rolling_summary`) AND 1-line L1 brief summary (`brief_summary`, <=150 chars):
   * compacted earlier-turns prefix (when >100 turns) or initial goal + touched files + error count + latest outcome/conclusion,
   * bounded by `LIMITS.digest.rollingSummary` and `SUPER_AGENT_BRIEF_MAX_CHARS`.
   */
  private async computeRollingAndBrief(sessionId: string): Promise<{ rolling?: string; brief?: string }> {
    const rows = (await this.d.db.query<{ turn: number; turn_ref: unknown; query_summary: string | null; reply_summary: string | null; outcome: string; files_touched: { paths?: string[] } | null }>(
      `SELECT turn, turn_ref, query_summary, reply_summary, outcome, files_touched FROM session_digest_entry WHERE session_id=$1 ORDER BY turn ASC LIMIT 200`,
      [sessionId],
    )).rows
    if (rows.length === 0) return {}
    const first = rows[0]!
    const compactedPrefix = first.turn === 0 ? parseCompactedTurnRef(first.turn_ref) : undefined
    const totalTurns = compactedPrefix ? compactedPrefix.turnsCompacted + (rows.length - 1) : rows.length
    const last = rows[rows.length - 1]!
    const files = new Set<string>()
    let failed = 0
    for (const r of rows) {
      if (r.outcome === 'failed' || r.outcome === 'stopped' || r.outcome === 'interrupted') failed++
      const ps = r.files_touched?.paths
      if (Array.isArray(ps)) for (const p of ps) if (typeof p === 'string' && p.trim() !== '') files.add(p.trim())
    }
    const parts: string[] = []
    if (compactedPrefix && first.reply_summary) {
      parts.push(compressText(first.reply_summary, 700, 0.45))
    } else if (first.query_summary) {
      parts.push(`初始目标：${compressText(first.query_summary, 260)}`)
    }
    if (rows.length > 1 && last.query_summary && last.query_summary !== first.query_summary) {
      parts.push(`最近轮次（第 ${String(totalTurns)} 轮）请求：${compressText(last.query_summary, 220)}`)
    }
    if (last.reply_summary && (!compactedPrefix || rows.length > 1)) {
      parts.push(`最新结果（${last.outcome}）：${compressText(last.reply_summary, 420)}`)
    }
    if (files.size > 0) {
      const list = [...files]
      parts.push(`改动文件（${String(list.length)}）：${list.slice(0, 8).join('、')}${list.length > 8 ? ` 等共 ${String(list.length)} 个` : ''}`)
    }
    if (failed > 0) parts.push(`含 ${String(failed)} 轮异常/中断`)
    const rolling = parts.length > 0 ? compressText(parts.join('｜'), L.rollingSummary, 0.5) : undefined

    // L1 single-line brief summary (<= SUPER_AGENT_BRIEF_MAX_CHARS = 150 chars)
    const cleanOneLine = (s: string | null | undefined): string => (s ?? '').replace(/\s+/g, ' ').trim()
    const goalPart = cleanOneLine(compactedPrefix ? (last.query_summary || first.query_summary) : first.query_summary)
    const outcomePart = cleanOneLine(last.reply_summary)
    const briefRaw = goalPart && outcomePart && goalPart !== outcomePart
      ? `${truncateText(goalPart, 62)} → ${truncateText(outcomePart, 82)}`
      : (outcomePart || goalPart || (rolling ? cleanOneLine(rolling) : ''))
    const brief = briefRaw ? truncateText(briefRaw, SUPER_AGENT_BRIEF_MAX_CHARS) : undefined
    return { ...(rolling !== undefined ? { rolling } : {}), ...(brief !== undefined ? { brief } : {}) }
  }

  /** Derive up to 6 concise, scrubbed topic tags (edited files + session title) for `session_digest_head.topics`. */
  private async computeTopics(sessionId: string, title: string | null): Promise<string[] | undefined> {
    const rows = (await this.d.db.query<{ files_touched: { paths?: string[] } | null }>(
      `SELECT files_touched FROM session_digest_entry WHERE session_id=$1 AND files_touched IS NOT NULL ORDER BY turn ASC LIMIT 200`,
      [sessionId],
    )).rows
    const genericNames = new Set(['index.ts', 'index.tsx', 'index.js', 'index.jsx', 'main.ts', 'main.py', 'app.ts', 'app.tsx', 'mod.rs', 'readme.md', 'package.json', '__init__.py'])
    const seen = new Set<string>()
    const out: string[] = []
    const push = (raw: string): void => {
      const clean = truncateText(scrubText(raw).text, 80)
      if (!clean) return
      const key = clean.toLowerCase()
      if (seen.has(key)) return
      seen.add(key)
      out.push(clean)
    }
    for (const r of rows) {
      const ps = r.files_touched?.paths
      if (!Array.isArray(ps)) continue
      for (const p of ps) {
        if (typeof p !== 'string' || p.trim() === '') continue
        const segs = p.replace(/\\/g, '/').split('/').filter(Boolean)
        const base = segs[segs.length - 1]
        if (!base) continue
        const label = genericNames.has(base.toLowerCase()) && segs.length >= 2 ? `${segs[segs.length - 2]}/${base}` : base
        push(label)
        if (out.length >= 4) break
      }
      if (out.length >= 4) break
    }
    const cleanTitle = (title ?? '').trim()
    if (cleanTitle && cleanTitle !== '(untitled)' && cleanTitle !== 'New session' && cleanTitle !== '未命名会话') {
      push(truncateText(cleanTitle, 48))
    }
    return out.length > 0 ? out.slice(0, 6) : undefined
  }

  /**
   * Fast SQL digest clone for forked sessions when the source session's digest entries already cover the exact
   * completed-turn prefix `[0, cutCompletedTurns)` without compaction overlap. Returns `true` when cloned cleanly
   * (avoiding a full 50k-event rescan in JS) or `false` when the caller should fall back to `extractImportedSession`.
   */
  async copyForkDigest(
    sourceId: string,
    targetId: string,
    opts: {
      cutCompletedTurns: number
      lastEventSeq?: number | undefined
      lastTurnEndSeq?: number | undefined
      seqPreserved?: boolean | undefined
    },
  ): Promise<boolean> {
    return this.lane.run(targetId, async () => {
      const target = await this.d.store.getRow(targetId)
      if (!target || target.kind === 'ask-fork' || target.worker === true) return true
      const effectiveLastSeq = opts.lastEventSeq ?? target.last_seq
      const cutTurns = Math.max(0, Math.trunc(opts.cutCompletedTurns))
      if (cutTurns === 0) {
        await this.upsertHead(targetId, {
          ...(effectiveLastSeq > 0 ? { lastEventSeq: effectiveLastSeq } : {}),
          turnCount: 0,
          digestState: 'fresh',
          clearLive: true,
        })
        return true
      }
      if (opts.seqPreserved !== true) return false
      const source = await this.d.store.getRow(sourceId)
      if (!source || source.privacy !== target.privacy) return false
      // Execute validation SELECT and INSERT ... SELECT inside a single REPEATABLE READ transaction so concurrent
      // compaction on `sourceId` can never mutate entries between validation and cloning.
      const cloned = await this.d.db.tx(async (c) => {
        const stats = (await c.query<{
          matched_count: string
          has_compacted: boolean
          max_ended_at: string | null
          max_to_seq: string | null
        }>(
          `SELECT
              COUNT(*) FILTER (
                WHERE turn >= 0 AND turn < $2
                  AND source IN ('live', 'import')
                  AND (turn_ref->>'toSeq') ~ '^[0-9]+$'
              )::text AS matched_count,
              BOOL_OR(turn = 0 AND (turn_ref->>'compacted') = 'true') AS has_compacted,
              MAX(ended_at) FILTER (WHERE turn >= 0 AND turn < $2)::text AS max_ended_at,
              MAX(CASE WHEN (turn_ref->>'toSeq') ~ '^[0-9]+$' THEN (turn_ref->>'toSeq')::bigint ELSE NULL END)
                FILTER (WHERE turn >= 0 AND turn < $2)::text AS max_to_seq
             FROM session_digest_entry
            WHERE session_id = $1`,
          [sourceId, cutTurns],
        )).rows[0]
        if (!stats || stats.has_compacted === true || Number(stats.matched_count) !== cutTurns) {
          return null
        }
        if (stats.max_to_seq === null) return null
        const maxToSeq = Number(stats.max_to_seq)
        if (maxToSeq > effectiveLastSeq) return null
        if (opts.lastTurnEndSeq !== undefined && maxToSeq !== opts.lastTurnEndSeq) return null
        const ins = await c.query(
          `INSERT INTO session_digest_entry (
              session_id, turn, turn_ref, query_origin, query_text, query_summary, reply_text, reply_summary,
              reply_len, reply_truncated, outcome, files_touched, tools_used, started_at, ended_at, tokens,
              redacted, source, fts_tokens
           )
           SELECT
              $2, turn, turn_ref, query_origin, query_text, query_summary, reply_text, reply_summary,
              reply_len, reply_truncated, outcome, files_touched, tools_used, started_at, ended_at, tokens,
              redacted, source, fts_tokens
             FROM session_digest_entry
            WHERE session_id = $1
              AND turn >= 0 AND turn < $3
              AND source IN ('live', 'import')
              AND NOT (turn = 0 AND (turn_ref->>'compacted') = 'true')
           ON CONFLICT (session_id, turn) DO NOTHING`,
          [sourceId, targetId, cutTurns],
        )
        if ((ins.rowCount ?? 0) !== cutTurns) {
          await c.query(`DELETE FROM session_digest_entry WHERE session_id = $1`, [targetId])
          return null
        }
        return { maxEndedAt: stats.max_ended_at }
      }, { isolation: 'REPEATABLE READ' })
      if (!cloned) return false
      const [summaries, topics] = target.privacy === 'normal'
        ? await Promise.all([
            this.computeRollingAndBrief(targetId),
            this.computeTopics(targetId, target.title),
          ])
        : [{}, undefined]
      const lastTurnAt = cloned.maxEndedAt !== null ? Number(cloned.maxEndedAt) : undefined
      await this.upsertHead(targetId, {
        ...(lastTurnAt !== undefined && Number.isFinite(lastTurnAt) ? { lastTurnAt } : {}),
        ...(effectiveLastSeq > 0 ? { lastEventSeq: effectiveLastSeq } : {}),
        turnCount: cutTurns,
        ...(summaries.brief !== undefined ? { brief: summaries.brief } : {}),
        ...(summaries.rolling !== undefined ? { rolling: summaries.rolling } : {}),
        ...(topics !== undefined ? { topics } : {}),
        digestState: 'fresh',
        clearLive: true,
      })
      return true
    })
  }

  /**
   * Synchronously (awaited) extract per-turn digests, `rolling_summary`, `topics`, and head metadata (including `project_id`)
   * from stored `session_events` for an imported or externally-synced session so the Super Agent, Project Board, and FTS search
   * see complete summaries immediately without emitting fake live `turn_done` wakes for historical turns.
   */
  async extractImportedSession(
    sessionId: string,
    opts: { truncated?: boolean } = {},
  ): Promise<{ entries: number; newEntries: number; rollingSummary: string | null; topics: string[] | null }> {
    return this.lane.run(sessionId, () => this.extractImportedSessionInLane(sessionId, { allowUnclosed: opts.truncated !== true }))
  }

  private async extractImportedSessionInLane(
    sessionId: string,
    opts: { allowUnclosed: boolean },
  ): Promise<{ entries: number; newEntries: number; rollingSummary: string | null; topics: string[] | null }> {
    const s = await this.d.store.getRow(sessionId)
    if (!s || s.kind === 'ask-fork' || s.worker === true) {
      return { entries: 0, newEntries: 0, rollingSummary: null, topics: null }
    }
    const existingRows = (await this.d.db.query<{ turn: number; turn_ref: unknown; ended_at: number | null }>(
      `SELECT turn, turn_ref, ended_at FROM session_digest_entry WHERE session_id=$1`,
      [sessionId],
    )).rows
    const existingTurns = new Set<number>()
    let compactedThroughTurn = -1
    let compactedTurnCount = 0
    let lastTurnAt: number | undefined
    for (const r of existingRows) {
      if (r.ended_at !== null) lastTurnAt = Math.max(lastTurnAt ?? 0, Number(r.ended_at))
      const comp = r.turn === 0 ? parseCompactedTurnRef(r.turn_ref) : undefined
      if (comp) {
        compactedThroughTurn = Math.max(compactedThroughTurn, comp.toTurn)
        compactedTurnCount = comp.turnsCompacted
      } else {
        existingTurns.add(r.turn)
      }
    }

    let fold = new TurnFold()
    let completedTurns = 0
    let lastAssignedOrdinal = -1
    let afterSeq = 0
    let lastSeq = 0
    let scanned = 0
    let newEntries = 0
    let anyDegraded = false

    const persistTurn = async (ordinal: number, f: NonNullable<ReturnType<TurnFold['result']>>): Promise<void> => {
      if (f.endedAt !== undefined) lastTurnAt = Math.max(lastTurnAt ?? 0, f.endedAt)
      if (ordinal <= compactedThroughTurn || existingTurns.has(ordinal)) return
      const filesPayload = f.files.total > 0 || f.filesReadHot.length > 0
        ? { ...f.files, ...(f.filesReadHot.length > 0 ? { readHot: f.filesReadHot } : {}) }
        : undefined
      const entry = await this.build(s.privacy, {
        turn: ordinal,
        source: 'pull',
        queryOrigin: f.queryOrigin,
        queryText: f.queryText,
        replyText: f.reply?.text ?? '',
        replyLen: f.reply?.len ?? 0,
        replyTruncated: f.reply?.truncated ?? false,
        outcome: f.outcome,
        filesTouched: filesPayload,
        toolsUsed: Object.keys(f.toolsUsed).length > 0 ? f.toolsUsed : undefined,
        startedAt: f.startedAt,
        endedAt: f.endedAt,
        turnRef: Object.fromEntries(Object.entries(f.turnRef).filter(([, v]) => v !== undefined)),
      })
      const inserted = await this.insertEntry(sessionId, entry)
      if (entry.degraded) { anyDegraded = true; this.stats.degraded++ }
      if (inserted) {
        existingTurns.add(ordinal)
        newEntries++
        this.stats.captured++
      } else {
        existingTurns.add(ordinal)
        this.stats.duplicates++
      }
    }

    for (;;) {
      const page = (await this.d.db.query<{ seq: number; kind: string; payload: Record<string, unknown>; agent_path: unknown; received_at: number }>(
        `SELECT seq, kind, payload, agent_path, received_at FROM session_events WHERE session_id=$1 AND seq > $2 ORDER BY seq ASC LIMIT 2000`,
        [sessionId, afterSeq],
      )).rows
      if (page.length === 0) break
      for (const r of page) {
        const seq = Number(r.seq)
        const receivedAt = Number(r.received_at)
        const agentPath = Array.isArray(r.agent_path) ? r.agent_path.filter((x): x is string => typeof x === 'string') : []
        lastSeq = seq
        fold.feed({ seq, kind: r.kind, payload: r.payload, agentPath, receivedAt } satisfies TurnEvent)
        if (r.kind === 'turn_ended' && agentPath.length === 0) {
          const f = fold.result()
          fold = new TurnFold()
          const minOrdinal = lastAssignedOrdinal + 1
          const ordinal = f?.explicitTurn !== undefined && f.explicitTurn >= minOrdinal
            ? f.explicitTurn
            : Math.max(completedTurns, minOrdinal)
          lastAssignedOrdinal = ordinal
          completedTurns++
          if (f && f.hasContent) await persistTurn(ordinal, f)
        }
      }
      scanned += page.length
      afterSeq = Number(page[page.length - 1]!.seq)
      if (page.length < 2000 || scanned >= 50_000) break
    }

    if (completedTurns === 0 && opts.allowUnclosed) {
      const f = fold.result(undefined, { allowUnclosed: true })
      if (f && f.hasContent) await persistTurn(0, f)
    }

    const totalTurnCount = compactedTurnCount + existingTurns.size
    await this.compactSessionEntries(sessionId, s.privacy)

    const summaries = s.privacy === 'normal' ? await this.computeRollingAndBrief(sessionId) : {}
    const topics = s.privacy === 'normal' ? await this.computeTopics(sessionId, s.title) : undefined
    await this.upsertHead(sessionId, {
      ...(lastTurnAt !== undefined ? { lastTurnAt } : {}),
      ...(lastSeq > 0 ? { lastEventSeq: lastSeq } : {}),
      ...(totalTurnCount > 0 ? { turnCount: totalTurnCount } : {}),
      ...(summaries.brief !== undefined ? { brief: summaries.brief } : {}),
      ...(summaries.rolling !== undefined ? { rolling: summaries.rolling } : {}),
      ...(topics !== undefined ? { topics } : {}),
      digestState: anyDegraded ? 'degraded' : 'fresh',
      clearLive: true,
    })
    if (s.privacy === 'normal' && s.state !== 'archived' && newEntries > 0) this.scheduleAiRefresh(sessionId)

    return {
      entries: totalTurnCount,
      newEntries,
      rollingSummary: s.privacy === 'normal' ? (summaries.rolling ?? null) : null,
      topics: s.privacy === 'normal' ? (topics ?? null) : null,
    }
  }

  private emitEntry(
    s: SessionRow,
    e: BuiltEntry,
    meta?: { hasUserQuery?: boolean | undefined; outcomeDetail?: string | undefined },
  ): void {
    try {
      this.d.onEntry?.({
        sessionId: s.id, turn: e.turn, outcome: e.outcome, querySummary: e.querySummary, replySummary: e.replySummary,
        endedAt: e.endedAt ?? this.now(), agentId: s.agent_id, deviceId: s.device_id, startedBy: s.started_by,
        taskId: s.task_id, privacy: s.privacy,
        queryOrigin: e.queryOrigin,
        ...(meta?.hasUserQuery !== undefined ? { hasUserQuery: meta.hasUserQuery } : {}),
        ...(meta?.outcomeDetail ? { outcomeDetail: meta.outcomeDetail } : {}),
        ...(e.filesTouched && e.filesTouched.total > 0 ? { filesTouched: e.filesTouched.total } : {}),
        ...(s.privacy === 'normal' && e.filesTouched && e.filesTouched.paths.length > 0 ? { filesTouchedPaths: e.filesTouched.paths.slice(0, 20) } : {}),
        ...(s.privacy === 'normal' && e.filesTouched?.readHot && e.filesTouched.readHot.length > 0 ? { filesReadHot: e.filesTouched.readHot.slice(0, 10) } : {}),
        ...(e.turnRef && typeof e.turnRef === 'object' ? { fromSeq: (e.turnRef as {fromSeq?:number}).fromSeq, toSeq: (e.turnRef as {toSeq?:number}).toSeq } : {}),
      })
    } catch (err) { this.d.log.error({ err: (err as Error).message }, 'digest onEntry listener failed') }
  }

  // ── push / pull (device -> hub) ───────────────────────────────────────────────────────────────────────────
  /** `core.digest.push`: only the device's own sessions; the hub's session row decides privacy; duplicates (session, turn) are ignored. Returns the number of NEW entries. */
  async push(deviceId: string, p: ParamsOf<'core.digest.push'>): Promise<number> {
    const bySession = new Map<string, DigestEntry[]>()
    for (const e of p.entries) { const l = bySession.get(e.sessionId) ?? []; l.push(e); bySession.set(e.sessionId, l) }
    if (p.head && !bySession.has(p.head.sessionId)) bySession.set(p.head.sessionId, [])
    let accepted = 0
    for (const [sessionId, entries] of bySession) {
      await this.d.store.requireOwned(deviceId, sessionId)
      accepted += await this.lane.run(sessionId, async () => {
        const s = await this.d.store.require(sessionId)
        const n = await this.ingest(s, entries, 'push')
        const compacted = n.inserted > 0 ? await this.compactSessionEntries(sessionId, s.privacy) : false
        const h = p.head?.sessionId === sessionId ? p.head : undefined
        const maxSeq = Math.max(h?.lastEventSeq ?? 0, ...entries.map((e) => (e.turnRef as { toSeq?: number } | undefined)?.toSeq ?? 0))
        const maxEnd = Math.max(0, ...entries.map((e) => e.endedAt ?? 0))
        const computed = (n.inserted > 0 || compacted) && s.privacy === 'normal' ? await this.computeRollingAndBrief(sessionId) : {}
        const rolling = h?.rollingSummary !== undefined && s.privacy === 'normal'
          ? truncateText(scrubText(h.rollingSummary).text, L.rollingSummary)
          : computed.rolling
        const brief = computed.brief ?? (rolling ? truncateText(rolling.replace(/\s+/g, ' ').trim(), SUPER_AGENT_BRIEF_MAX_CHARS) : undefined)
        await this.upsertHead(sessionId, {
          ...(maxSeq > 0 ? { lastEventSeq: maxSeq } : {}), ...(maxEnd > 0 ? { lastTurnAt: maxEnd } : {}),
          digestState: h?.digestState ?? (n.inserted > 0 ? 'degraded' : undefined),
          ...(brief !== undefined ? { brief } : {}),
          ...(rolling !== undefined ? { rolling } : {}),
          ...(h?.topics !== undefined && s.privacy === 'normal' ? { topics: h.topics.map((t) => scrubText(t).text.slice(0, 100)).slice(0, 8) } : {}),
        })
        if (n.inserted > 0 && s.privacy === 'normal' && s.state !== 'archived') this.scheduleAiRefresh(sessionId)
        return n.inserted
      })
    }
    return accepted
  }

  private async ingest(s: SessionRow, entries: DigestEntry[], source: 'push' | 'pull'): Promise<{ inserted: number }> {
    const prefixRow = (await this.d.db.query<{ turn_ref: unknown }>(
      `SELECT turn_ref FROM session_digest_entry WHERE session_id=$1 AND turn=0`,
      [s.id],
    )).rows[0]
    const compactedThroughTurn = parseCompactedTurnRef(prefixRow?.turn_ref)?.toTurn ?? -1
    let inserted = 0
    for (const e of entries) {
      if (e.turn <= compactedThroughTurn) {
        this.stats.duplicates++
        continue
      }
      const built = await this.build(s.privacy, {
        turn: e.turn, source, queryOrigin: e.queryOrigin, queryText: e.queryText, querySummary: e.querySummary, replyText: e.replyText, replySummary: e.replySummary, replyLen: e.replyLen,
        replyTruncated: e.replyTruncated, outcome: e.outcome, filesTouched: e.filesTouched, toolsUsed: e.toolsUsed, startedAt: e.startedAt, endedAt: e.endedAt, tokens: e.tokens, turnRef: e.turnRef,
      })
      if (await this.insertEntry(s.id, built)) inserted++
      else this.stats.duplicates++
    }
    return { inserted }
  }

  /** Hub-initiated back-fill (`node.session.digest_pull`): degraded while pulling, fresh once the device reports `hasMore:false`. Returns the number of new entries. */
  async pullFromDevice(sessionId: string): Promise<number> {
    return this.pulls.run(sessionId, () => this.pullPages(sessionId))
  }

  private async pullPages(sessionId: string): Promise<number> {
    const call = this.d.callDevice
    if (!call) throw new ProtocolError('E_UNSUPPORTED_METHOD', 'digest pull is not wired')
    const s = await this.d.store.require(sessionId)
    if (!s.device_id) throw new ProtocolError('E_DEVICE_OFFLINE', 'session has no device')
    await this.lane.run(sessionId, () => this.upsertHead(sessionId, { digestState: 'degraded' }))
    let total = 0
    for (let guard = 0; guard < 100; guard++) {
      const since = (await this.d.db.query<{ device_digest_seq: number }>('SELECT device_digest_seq FROM session_digest_head WHERE session_id=$1', [sessionId])).rows[0]?.device_digest_seq ?? 0
      const r = await call(s.device_id, { sessionId, sinceSeq: since, limit: 200 })
      const wrong = r.entries.find((e) => e.sessionId !== sessionId)
      if (wrong) throw new ProtocolError('E_VALIDATION', 'digest_pull returned an entry for another session')
      if (r.entries.length === 0 && r.throughSeq === since && !r.hasMore) {
        // Nothing new on the device (the common case on reconnect): only clear the back-fill flag.
        await this.lane.run(sessionId, () => this.upsertHead(sessionId, { digestState: 'fresh' }))
        break
      }
      total += await this.lane.run(sessionId, async () => {
        const cur = await this.d.store.require(sessionId)
        const n = await this.ingest(cur, r.entries, 'pull')
        const compacted = n.inserted > 0 ? await this.compactSessionEntries(sessionId, cur.privacy) : false
        const maxEnd = Math.max(0, ...r.entries.map((e) => e.endedAt ?? 0))
        if (r.throughSeq < since || (r.hasMore && r.throughSeq <= since)) throw new ProtocolError('E_VALIDATION', 'digest_pull cursor did not advance')
        // Advance only after ingest; a crash before this write safely repeats the page.
        await this.d.db.query('UPDATE session_digest_head SET device_digest_seq=$2 WHERE session_id=$1', [sessionId, r.throughSeq])
        const computed = (n.inserted > 0 || compacted) && cur.privacy === 'normal' ? await this.computeRollingAndBrief(sessionId) : {}
        await this.upsertHead(sessionId, {
          ...(maxEnd > 0 ? { lastTurnAt: maxEnd } : {}),
          ...(computed.brief !== undefined ? { brief: computed.brief } : {}),
          ...(computed.rolling !== undefined ? { rolling: computed.rolling } : {}),
          ...(r.hasMore ? {} : { digestState: 'fresh' as const }),
        })
        if (n.inserted > 0 && cur.privacy === 'normal' && cur.state !== 'archived' && !r.hasMore) this.scheduleAiRefresh(sessionId)
        return n.inserted
      })
      if (!r.hasMore || r.throughSeq <= since) break
    }
    return total
  }

  /** "Forget this session's digest" (design §3.4): physically deletes entries and head. */
  async forget(sessionId: string): Promise<{ entries: number }> {
    return this.lane.run(sessionId, async () => {
      const e = await this.d.db.query(`DELETE FROM session_digest_entry WHERE session_id=$1`, [sessionId])
      await this.d.db.query(`DELETE FROM session_digest_head WHERE session_id=$1`, [sessionId])
      return { entries: e.rowCount ?? 0 }
    })
  }

  // ── reads ─────────────────────────────────────────────────────────────────────────────────────────────────
  private freshness(h: HeadRow): Freshness {
    const now = this.now()
    const asOf = h.last_turn_at
    const live = h.s_state === 'running' || h.turn_active
    const off = h.device_id ? this.d.offlineSince?.(h.device_id) : undefined
    const thr = this.d.offlineDegradedMs ?? 600_000
    const liveInfo = live ? { query: h.live_query, sinceMs: h.live_since !== null ? Math.max(0, now - h.live_since) : 0 } : null
    if (off !== undefined && now - off >= thr) return { state: 'degraded', reason: 'device_offline', asOf, live: liveInfo }
    if (h.digest_state === 'degraded') return { state: 'degraded', reason: 'backfill_or_summary', asOf, live: liveInfo }
    if (live) return { state: 'stale', reason: 'turn_running', asOf, live: liveInfo }
    return { state: 'fresh', asOf, live: null }
  }

  private async loadCompressedPrefixes(sessionIds: readonly string[]): Promise<Map<string, CompressedPrefixView>> {
    const out = new Map<string, CompressedPrefixView>()
    if (sessionIds.length === 0) return out
    const rows = (await this.d.db.query<{ session_id: string; turn_ref: unknown; reply_summary: string | null; reply_text: string | null }>(
      `SELECT session_id, turn_ref, reply_summary, reply_text
         FROM session_digest_entry
        WHERE session_id = ANY($1::text[]) AND turn = 0 AND turn_ref->>'compacted' = 'true'`,
      [sessionIds],
    )).rows
    for (const r of rows) {
      const comp = parseCompactedTurnRef(r.turn_ref)
      if (!comp) continue
      const summary = (r.reply_summary ?? r.reply_text ?? '').trim()
      if (!summary) continue
      out.set(r.session_id, { ...comp, summary })
    }
    return out
  }

  private headView(h: HeadRow, compressedPrefix?: CompressedPrefixView): HeadView {
    const priv = h.privacy !== 'normal'
    return {
      sessionId: h.session_id, agentId: h.agent_id, deviceId: h.device_id, engineRef: h.engine_ref, cwd: h.cwd, title: h.title, startedBy: h.started_by, taskId: h.task_id, projectId: h.project_id,
      privacy: h.privacy, state: h.s_state, turnCount: h.turn_count,
      briefSummary: priv ? null : h.brief_summary,
      rollingSummary: priv ? null : h.rolling_summary,
      ...(priv ? {} : (h.summary_model ? { summaryModel: h.summary_model } : {})),
      topics: priv ? null : h.topics,
      ...(!priv && compressedPrefix ? { compressedPrefix } : {}),
      lastTurnAt: h.last_turn_at,
      lastEventSeq: h.last_event_seq, digestState: h.digest_state, freshness: this.freshness(priv ? { ...h, live_query: null } : h),
    }
  }

  private entryView(r: EntryRow, detail: 'entries' | 'full'): EntryView {
    const compacted = r.turn === 0 ? parseCompactedTurnRef(r.turn_ref) : undefined
    const v: EntryView = {
      id: r.id, sessionId: r.session_id, turn: r.turn, queryOrigin: r.query_origin, querySummary: r.query_summary, replySummary: r.reply_summary, outcome: r.outcome,
      startedAt: r.started_at, endedAt: r.ended_at, filesTouched: r.files_touched, toolsUsed: r.tools_used, redacted: r.redacted, source: r.source,
      ...(compacted ? { compacted } : {}),
    }
    if (detail === 'full') { v.queryText = r.query_text; v.replyText = r.reply_text; v.replyLen = r.reply_len; v.replyTruncated = r.reply_truncated }
    if (r.snippet !== undefined) v.snippet = r.snippet
    if (r.rank !== undefined) v.rank = r.rank
    return v
  }

  private headSql(q: DigestQuery, args: unknown[]): string {
    const w: string[] = [q.session ? `s.kind = 'normal'` : `s.kind = 'normal' AND s.worker = false`]
    const add = (sql: string, v: unknown): void => { args.push(v); w.push(sql.replace('?', `$${String(args.length)}`)) }
    if (q.session) add('h.session_id = ?', q.session)
    if (q.agent) add('h.agent_id = ?', q.agent)
    if (q.device) add('h.device_id = ?', q.device)
    if (q.task) add('h.task_id = ?', q.task)
    if (q.project) add('h.project_id = ?', q.project)
    if (q.excludeProjects && q.excludeProjects.length > 0) {
      args.push(q.excludeProjects)
      w.push(`(h.project_id IS NULL OR NOT (h.project_id = ANY($${String(args.length)}::text[])))`)
    }
    if (q.excludeSessions && q.excludeSessions.length > 0) {
      args.push(q.excludeSessions)
      w.push(`NOT (h.session_id = ANY($${String(args.length)}::text[]))`)
    }
    if (q.cwd) add(`h.cwd LIKE ? ESCAPE '\\'`, likeEscape(q.cwd) + '%')
    if (q.state) add('s.state = ?', q.state)
    else if (!q.session && q.includeArchived !== true) w.push(`s.state <> 'archived'`)
    return w.join(' AND ')
  }
  private static readonly HEAD_COLS = `h.session_id, h.agent_id, h.device_id, h.engine_ref, h.cwd, h.title, h.started_by, h.task_id, h.project_id, h.privacy, h.state, h.turn_count, h.brief_summary, h.rolling_summary, h.summary_model, h.topics,
    h.last_turn_at, h.last_event_seq, h.digest_state, h.live_query, h.live_since, s.state AS s_state, s.turn_active, s.last_at AS s_last_at`

  /** Heads (+ entries) by filters; with `q` it runs FTS or hybrid (FTS + vector RRF) search over entries (private sessions never match). */
  async query(q: DigestQuery): Promise<DigestResult> {
    const limit = Math.min(Math.max(1, q.limit), 50)
    const per = q.detail === 'head' ? 0 : Math.min(Math.max(0, q.entriesPerSession ?? (q.detail === 'full' ? 5 : 3)), 20)
    const searchPer = Math.max(1, per)
    let heads: HeadRow[]
    let entries = new Map<string, EntryRow[]>()
    let mode: 'fts' | 'substring' | 'hybrid' | undefined
    if (q.q !== undefined && q.q.trim() !== '') {
      const hits = await this.search(q, limit)
      mode = hits.mode
      const order: string[] = []
      for (const r of hits.rows) { const l = entries.get(r.session_id); if (!l) { if (order.length >= limit) continue; order.push(r.session_id); entries.set(r.session_id, [r]) } else if (l.length < searchPer) l.push(r) }
      if (order.length === 0) return { items: [], asOf: this.now(), stale: [], mode }
      const args: unknown[] = []
      // `this.search(q, limit)` already applied `q.state` / archived filtering; hydrate exact matched session IDs.
      const where = this.headSql({ ...q, session: undefined, agent: undefined, device: undefined, task: undefined, cwd: undefined, state: undefined, includeArchived: true }, args)
      args.push(order)
      const rows = (await this.d.db.query<HeadRow>(`SELECT ${DigestService.HEAD_COLS} FROM session_digest_head h JOIN sessions s ON s.id = h.session_id WHERE ${where} AND h.session_id = ANY($${String(args.length)}::text[])`, args)).rows
      const byId = new Map(rows.map((r) => [r.session_id, r]))
      heads = order.map((id) => byId.get(id)).filter((x): x is HeadRow => x !== undefined)
    } else {
      const args: unknown[] = []
      let where = this.headSql(q, args)
      if (q.since !== undefined) { args.push(q.since); where += ` AND COALESCE(h.last_turn_at, s.last_at) >= $${String(args.length)}` }
      args.push(limit)
      heads = (await this.d.db.query<HeadRow>(
        `SELECT ${DigestService.HEAD_COLS} FROM session_digest_head h JOIN sessions s ON s.id = h.session_id WHERE ${where} ORDER BY COALESCE(h.last_turn_at, s.last_at) DESC, h.session_id LIMIT $${String(args.length)}`, args)).rows
      if (q.detail !== 'head' && per > 0 && heads.length > 0) {
        const ids = heads.filter((h) => h.privacy !== 'private').map((h) => h.session_id)
        const rows = ids.length === 0 ? [] : (await this.d.db.query<EntryRow>(
          `SELECT * FROM (SELECT ${ENTRY_COLS}, row_number() OVER (PARTITION BY e.session_id ORDER BY e.turn DESC) AS rn FROM session_digest_entry e WHERE e.session_id = ANY($1::text[])) t WHERE rn <= $2 ORDER BY session_id, turn DESC`,
          [ids, per])).rows
        entries = new Map()
        for (const r of rows) { const l = entries.get(r.session_id) ?? []; l.push(r); entries.set(r.session_id, l) }
      }
    }
    const detail: 'entries' | 'full' = q.detail === 'full' ? 'full' : 'entries'
    const prefixes = await this.loadCompressedPrefixes(heads.filter((h) => h.privacy === 'normal').map((h) => h.session_id))
    const items: DigestItem[] = heads.map((h) => ({
      head: this.headView(h, prefixes.get(h.session_id)), private: h.privacy === 'private',
      entries: q.detail === 'head' || per === 0 || h.privacy === 'private' ? [] : (entries.get(h.session_id) ?? []).map((r) => this.entryView(r, detail)),
    }))
    return { items, asOf: this.now(), stale: items.filter((i) => i.head.freshness.state !== 'fresh').map((i) => i.head.sessionId), ...(mode ? { mode } : {}) }
  }

  private async search(q: DigestQuery, limit: number): Promise<{ rows: EntryRow[]; mode: 'fts' | 'substring' | 'hybrid' }> {
    const text = (q.q ?? '').trim()
    const words = this.d.tokenize ? segmentMixed(this.d.tokenize, text).trim() : ''
    const args: unknown[] = [words !== '' ? words : text]
    const where = this.headSql(q, args) + ` AND h.privacy = 'normal'`
    let extra = ''
    if (q.since !== undefined) { args.push(q.since); extra = ` AND COALESCE(e.ended_at, 0) >= $${String(args.length)}` }
    args.push(limit * 20)
    const fts = (await this.d.db.query<EntryRow>(
      `SELECT ${ENTRY_COLS}, ts_rank(e.fts, query)::float8 AS rank, ts_headline('simple', coalesce(e.reply_text, ''), query, 'MaxWords=24, MinWords=8, ShortWord=0') AS snippet
         FROM session_digest_entry e JOIN session_digest_head h ON h.session_id = e.session_id JOIN sessions s ON s.id = e.session_id, plainto_tsquery('simple', $1) AS query
        WHERE e.fts @@ query AND ${where}${extra} ORDER BY rank DESC, e.ended_at DESC NULLS LAST LIMIT $${String(args.length)}`, args)).rows

    // Optional hybrid vector retrieval (FTS + vector cosine via RRF), strictly fail-open.
    const aiCfg = await this.aiSettings.resolve()
    const embedder = this.resolveEmbedder(aiCfg)
    if (embedder) {
      try {
        const vArgs: unknown[] = []
        const vWhere = this.headSql(q, vArgs) + ` AND h.privacy = 'normal'`
        const pgReady = await this.aiSettings.isPgvectorReady()
        const vecHits = await searchDigestVectors({
          db: this.d.db,
          embedder,
          pgvectorReady: pgReady,
          queryText: text,
          entryCols: ENTRY_COLS,
          whereSql: vWhere,
          whereArgs: vArgs,
          since: q.since,
          limit,
        })
        if (vecHits.length > 0) {
          const ftsMap = new Map(fts.map((r) => [String(r.id), r]))
          const fused = fuseRrf<EntryRow>([
            fts.map((r) => ({ key: String(r.id), item: r })),
            vecHits.map((h) => ({
              key: String(h.row.id),
              item: ftsMap.get(String(h.row.id)) ?? {
                ...h.row,
                snippet: truncateText((h.row.reply_summary ?? h.row.reply_text ?? h.row.query_summary ?? '').replace(/\s+/g, ' ').trim(), 140),
              },
            })),
          ])
          return {
            rows: fused.slice(0, limit * 20).map((f) => ({ ...f.item, rank: f.score })),
            mode: 'hybrid',
          }
        }
      } catch (err) {
        this.d.log.warn({ err: (err as Error).message }, 'digest hybrid vector search failed (falling back to FTS)')
      }
    }

    if (fts.length > 0) return { rows: fts, mode: 'fts' }

    // Multi-token OR FTS + per-token ILIKE across title, rolling_summary, brief_summary, files_touched, and turn text.
    const tokens = extractSearchKeywords({ query: text }).slice(0, 10)
    const cleanTokens = tokens.length > 0 ? tokens : [text]
    const ftsOrTerms = cleanTokens
      .map((t) => t.replace(/[':&|!()<>\\*]+/g, ' ').trim())
      .filter((t) => t.length >= 2)
      .flatMap((t) => t.split(/\s+/).filter(Boolean))
    if (ftsOrTerms.length >= 2) {
      const orArgs: unknown[] = [[...new Set(ftsOrTerms)].slice(0, 12).join(' | ')]
      const orWhere = this.headSql(q, orArgs) + ` AND h.privacy = 'normal'`
      let orExtra = ''
      if (q.since !== undefined) { orArgs.push(q.since); orExtra = ` AND COALESCE(e.ended_at, 0) >= $${String(orArgs.length)}` }
      orArgs.push(limit * 20)
      const orFts = (await this.d.db.query<EntryRow>(
        `SELECT ${ENTRY_COLS}, ts_rank(e.fts, query)::float8 AS rank, ts_headline('simple', coalesce(e.reply_text, ''), query, 'MaxWords=24, MinWords=8, ShortWord=0') AS snippet
           FROM session_digest_entry e JOIN session_digest_head h ON h.session_id = e.session_id JOIN sessions s ON s.id = e.session_id, to_tsquery('simple', $1) AS query
          WHERE e.fts @@ query AND ${orWhere}${orExtra} ORDER BY rank DESC, e.ended_at DESC NULLS LAST LIMIT $${String(orArgs.length)}`,
        orArgs,
      ).catch(() => ({ rows: [] as EntryRow[] }))).rows
      if (orFts.length > 0) return { rows: orFts, mode: 'fts' }
    }

    // Substring fallback: match ANY extracted token across entry text, files_touched, session title, and head summary,
    // then rank by session-level token coverage + recency instead of requiring an exact unsplit whole-phrase substring.
    const patterns = [...new Set([text, ...cleanTokens])].slice(0, 10).map((t) => '%' + likeEscape(t) + '%')
    const sargs: unknown[] = [patterns]
    const swhere = this.headSql(q, sargs) + ` AND h.privacy = 'normal'`
    let sextra = ''
    if (q.since !== undefined) { sargs.push(q.since); sextra = ` AND COALESCE(e.ended_at, 0) >= $${String(sargs.length)}` }
    sargs.push(limit * 25)
    const sub = (await this.d.db.query<EntryRow & { s_title?: string | null; h_rolling?: string | null; h_brief?: string | null }>(
      `SELECT ${ENTRY_COLS}, s.title AS s_title, h.rolling_summary AS h_rolling, h.brief_summary AS h_brief
         FROM session_digest_entry e JOIN session_digest_head h ON h.session_id = e.session_id JOIN sessions s ON s.id = e.session_id
        WHERE (
          e.reply_text ILIKE ANY($1::text[])
          OR e.query_text ILIKE ANY($1::text[])
          OR e.reply_summary ILIKE ANY($1::text[])
          OR e.query_summary ILIKE ANY($1::text[])
          OR COALESCE(e.files_touched::text, '') ILIKE ANY($1::text[])
          OR s.title ILIKE ANY($1::text[])
          OR COALESCE(h.rolling_summary, '') ILIKE ANY($1::text[])
          OR COALESCE(h.brief_summary, '') ILIKE ANY($1::text[])
        ) AND ${swhere}${sextra}
        ORDER BY e.ended_at DESC NULLS LAST LIMIT $${String(sargs.length)}`,
      sargs,
    )).rows
    const lowerTerms = cleanTokens.map((t) => t.toLowerCase())
    const sessionHits = new Map<string, Set<string>>()
    for (const r of sub) {
      const hay = `${r.s_title ?? ''}\n${r.h_rolling ?? ''}\n${r.h_brief ?? ''}\n${r.query_summary ?? ''}\n${r.query_text ?? ''}\n${r.reply_summary ?? ''}\n${r.reply_text ?? ''}\n${JSON.stringify(r.files_touched ?? '')}`.toLowerCase()
      let set = sessionHits.get(r.session_id)
      if (!set) { set = new Set(); sessionHits.set(r.session_id, set) }
      for (const term of lowerTerms) {
        if (hay.includes(term)) set.add(term)
      }
    }
    sub.sort((a, b) => {
      const covDiff = (sessionHits.get(b.session_id)?.size ?? 0) - (sessionHits.get(a.session_id)?.size ?? 0)
      if (covDiff !== 0) return covDiff
      return Number(b.ended_at ?? 0) - Number(a.ended_at ?? 0)
    })
    const primaryNeedle = lowerTerms[0] ?? text.toLowerCase()
    return {
      rows: sub.map((r) => ({ ...r, rank: sessionHits.get(r.session_id)?.size ?? 1, snippet: snippetOf(r.reply_text ?? r.reply_summary ?? r.h_rolling ?? '', primaryNeedle) })),
      mode: 'substring',
    }
  }

  /** One session: head + its entries (newest first, paged by `beforeTurn`). Full text; private sessions have none stored. */
  async forSession(sessionId: string, o: { limit?: number; beforeTurn?: number } = {}): Promise<{ head: HeadView; entries: EntryView[]; nextBeforeTurn: number | null; private: boolean }> {
    await this.d.store.require(sessionId)
    await this.lane.run(sessionId, () => this.upsertHead(sessionId))
    const hr = (await this.d.db.query<HeadRow>(`SELECT ${DigestService.HEAD_COLS} FROM session_digest_head h JOIN sessions s ON s.id = h.session_id WHERE h.session_id = $1`, [sessionId])).rows[0]
    if (!hr) throw new ProtocolError('E_SESSION_NOT_FOUND', 'session not found')
    const limit = Math.min(Math.max(1, o.limit ?? 20), 101)
    const isPrivate = hr.privacy === 'private'
    const rows = isPrivate ? [] : (await this.d.db.query<EntryRow>(
      `SELECT ${ENTRY_COLS} FROM session_digest_entry e WHERE e.session_id = $1 AND ($2::int IS NULL OR e.turn < $2::int) ORDER BY e.turn DESC LIMIT $3`, [sessionId, o.beforeTurn ?? null, limit + 1])).rows
    const page = rows.slice(0, limit)
    const prefixes = hr.privacy === 'normal' ? await this.loadCompressedPrefixes([sessionId]) : new Map<string, CompressedPrefixView>()
    return { head: this.headView(hr, prefixes.get(sessionId)), entries: page.map((r) => this.entryView(r, 'full')), nextBeforeTurn: rows.length > limit ? (page[page.length - 1]?.turn ?? null) : null, private: isPrivate }
  }
}

function snippetOf(text: string, lowerNeedle: string): string {
  const i = text.toLowerCase().indexOf(lowerNeedle)
  if (i < 0) return text.slice(0, 120)
  return text.slice(Math.max(0, i - 40), i + lowerNeedle.length + 80)
}
