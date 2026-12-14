/**
 * OpenAI-compatible embeddings client, pgvector availability probe, and async post-commit indexer (`DocEmbedder`).
 * Own work. Zero external SDK dependencies: uses native `fetch` with `AbortController`.
 */
import { isHtmlDocPath, stripHtmlToText } from '@anywhereai/docs'
import type { Config } from '../config.ts'
import type { Db } from '../db/pool.ts'
import { isSealedPath } from './paths.ts'
import type { Log } from '../util/logger.ts'
import { KeyedQueue } from '../util/sync.ts'
import { onDocCommitted } from './commit.ts'
import type { DocQ } from './types.ts'

export interface EmbeddingClient {
  readonly configured: boolean
  readonly model: string
  embed(texts: string[]): Promise<number[][]>
}

export interface OpenAiEmbeddingOptions {
  baseUrl: string
  apiKey: string
  model: string
  timeoutMs?: number | undefined
  dims?: number | undefined
  fetch?: typeof fetch | undefined
}

/** Format a numeric embedding vector into a pgvector literal `[0.1,0.2,...]`. Rejects empty or non-finite values. */
export function vectorLiteral(v: readonly number[]): string {
  if (v.length === 0) throw new Error('embedding vector cannot be empty')
  const parts = new Array<string>(v.length)
  for (let i = 0; i < v.length; i++) {
    const n = v[i]!
    if (!Number.isFinite(n)) throw new Error(`embedding vector contains non-finite value at index ${String(i)}`)
    parts[i] = String(n)
  }
  return `[${parts.join(',')}]`
}

/** Probe whether the pgvector extension is active AND `documents.embedding` column exists. */
export async function detectPgvectorReady(q: DocQ): Promise<{ ready: boolean; reason?: 'pgvector_unavailable' }> {
  try {
    const ext = await q.query(`SELECT 1 FROM pg_extension WHERE extname = 'vector' LIMIT 1`)
    if ((ext.rowCount ?? 0) === 0) return { ready: false, reason: 'pgvector_unavailable' }
    const col = await q.query(
      `SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'documents' AND column_name = 'embedding' LIMIT 1`,
    )
    if ((col.rowCount ?? 0) === 0) return { ready: false, reason: 'pgvector_unavailable' }
    return { ready: true }
  } catch {
    return { ready: false, reason: 'pgvector_unavailable' }
  }
}

export class OpenAiEmbeddingClient implements EmbeddingClient {
  readonly configured: boolean
  readonly model: string
  private readonly baseUrl: string
  private readonly apiKey: string
  private readonly timeoutMs: number
  private readonly dims: number | undefined
  private readonly f: typeof fetch

  constructor(opts: OpenAiEmbeddingOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '')
    this.apiKey = opts.apiKey
    this.model = opts.model
    this.timeoutMs = opts.timeoutMs ?? 15_000
    this.dims = opts.dims
    this.f = opts.fetch ?? fetch
    this.configured = this.baseUrl !== '' && this.apiKey !== '' && this.model !== ''
  }

  async embed(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return []
    if (!this.configured) throw new Error('embedding provider is not configured')
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), this.timeoutMs)
    let res: Response
    try {
      res = await this.f(`${this.baseUrl}/embeddings`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify({
          model: this.model,
          input: texts,
          ...(this.dims !== undefined ? { dimensions: this.dims } : {}),
        }),
        signal: ac.signal,
      })
    } catch (e) {
      clearTimeout(timer)
      const aborted = (e as Error).name === 'AbortError'
      throw new Error(aborted ? 'embedding request timed out' : `embedding transport failed: ${(e as Error).message}`)
    }
    clearTimeout(timer)
    if (!res.ok) {
      const body = await res.text().catch(() => '')
      throw new Error(`embedding HTTP ${String(res.status)}${body ? ': ' + body.slice(0, 300) : ''}`)
    }
    const payload = (await res.json().catch(() => null)) as { data?: { embedding?: unknown; index?: unknown }[] } | null
    const items = payload?.data
    if (!Array.isArray(items) || items.length !== texts.length) {
      throw new Error(`embedding response count mismatch: expected ${String(texts.length)}, got ${String(Array.isArray(items) ? items.length : 'invalid')}`)
    }
    const sorted = [...items].sort((a, b) => (typeof a.index === 'number' ? a.index : 0) - (typeof b.index === 'number' ? b.index : 0))
    const out: number[][] = []
    let expectedDim: number | undefined
    for (const item of sorted) {
      const vec = item?.embedding
      if (!Array.isArray(vec) || vec.length === 0) throw new Error('embedding item is empty or not an array')
      for (const n of vec) {
        if (typeof n !== 'number' || !Number.isFinite(n)) throw new Error('embedding contains non-finite number')
      }
      if (expectedDim === undefined) expectedDim = vec.length
      else if (vec.length !== expectedDim) throw new Error('inconsistent embedding vector dimensions in batch')
      out.push(vec as number[])
    }
    return out
  }
}

export function embeddingClientFromConfig(cfg: Config, fetchImpl?: typeof fetch): OpenAiEmbeddingClient {
  return new OpenAiEmbeddingClient({
    baseUrl: cfg.AA_EMBED_URL ?? cfg.AA_LLM_BASE_URL ?? '',
    apiKey: cfg.AA_EMBED_API_KEY ?? cfg.AA_LLM_API_KEY ?? '',
    model: cfg.AA_EMBED_MODEL ?? 'text-embedding-3-small',
    timeoutMs: cfg.AA_EMBED_TIMEOUT_MS,
    dims: cfg.AA_EMBED_DIMS,
    fetch: fetchImpl,
  })
}

export function formatDocEmbeddingInput(path: string, body: string): string {
  const text = isHtmlDocPath(path) ? stripHtmlToText(body) : body
  return `${path}\n${text.slice(0, 16_000)}`
}

export interface DocEmbedderOpts {
  db: Db
  embedder: EmbeddingClient
  pgvectorEnabled: boolean
  log?: Log | undefined
  /** Quiet period per path before re-embedding (default 30 s); LiveDoc autosaves every ~800 ms while typing. */
  debounceMs?: number | undefined
}

/**
 * Post-commit asynchronous document embedding indexer. Runs outside `commit()`'s global advisory lock
 * via `onDocCommitted` + `KeyedQueue`. Skips `sealed/` and `agent_access = 'none'` documents.
 */
const MAX_CONCURRENT_EMBEDS = 3

export class DocEmbedder {
  private readonly db: Db
  private readonly embedder: EmbeddingClient
  private readonly pgvectorEnabled: boolean
  private readonly log: Log | undefined
  private readonly queue = new KeyedQueue()
  private readonly pending = new Set<Promise<void>>()
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly debounceMs: number
  private activeEmbeds = 0
  private readonly embedWaiters: Array<() => void> = []
  private off: (() => void) | undefined

  constructor(opts: DocEmbedderOpts) {
    this.db = opts.db
    this.embedder = opts.embedder
    this.pgvectorEnabled = opts.pgvectorEnabled
    this.log = opts.log
    this.debounceMs = Math.max(0, opts.debounceMs ?? 30_000)
  }

  start(): void {
    if (this.off) return
    this.off = onDocCommitted(this.db, (paths) => this.enqueue(paths))
  }

  stop(): void {
    this.off?.()
    this.off = undefined
  }

  enqueue(paths: string[]): void {
    if (!this.pgvectorEnabled || !this.embedder.configured) return
    for (const p of paths) {
      if (isSealedPath(p)) continue
      if (this.debounceMs === 0) { this.run(p); continue }
      const prev = this.timers.get(p)
      if (prev) clearTimeout(prev)
      const t = setTimeout(() => { this.timers.delete(p); this.run(p) }, this.debounceMs)
      t.unref()
      this.timers.set(p, t)
    }
  }

  private async withEmbedSlot<T>(fn: () => Promise<T>): Promise<T> {
    if (this.activeEmbeds >= MAX_CONCURRENT_EMBEDS) {
      await new Promise<void>((resolve) => this.embedWaiters.push(resolve))
    }
    this.activeEmbeds += 1
    try {
      return await fn()
    } finally {
      this.activeEmbeds -= 1
      const next = this.embedWaiters.shift()
      if (next) next()
    }
  }

  private run(p: string): void {
    const pTask = this.queue.run(p, async () => {
      await this.withEmbedSlot(() => this.embedDoc(p))
    })
    this.pending.add(pTask)
    void pTask.finally(() => this.pending.delete(pTask))
  }

  async embedDoc(path: string): Promise<boolean> {
    if (!this.pgvectorEnabled || !this.embedder.configured) return false
    if (isSealedPath(path)) return false
    try {
      const probe = await detectPgvectorReady(this.db)
      if (!probe.ready) return false
      const r = await this.db.query<{
        path: string
        body: string
        body_hash: string
        agent_access: string
        embedding_model: string | null
        embedding_hash: string | null
      }>(
        `SELECT path, body, body_hash, agent_access, embedding_model, embedding_hash FROM documents WHERE path = $1`,
        [path],
      )
      const row = r.rows[0]
      if (!row || row.agent_access === 'none' || isSealedPath(row.path)) return false
      if (row.embedding_hash === row.body_hash && row.embedding_model === this.embedder.model) return false
      const vecs = await this.embedder.embed([formatDocEmbeddingInput(row.path, row.body)])
      const vec = vecs[0]
      if (!vec) return false
      const lit = vectorLiteral(vec)
      await this.db.query(
        `UPDATE documents SET embedding = $2::vector, embedding_model = $3, embedding_hash = $4 WHERE path = $1 AND body_hash = $5`,
        [row.path, lit, this.embedder.model, row.body_hash, row.body_hash],
      )
      return true
    } catch (err) {
      this.log?.warn({ path, err: (err as Error).message }, 'document embedding failed')
      return false
    }
  }

  /** Runs every debounced path now, then waits for all in-flight embeddings. */
  async flush(): Promise<void> {
    for (const [p, t] of this.timers) { clearTimeout(t); this.run(p) }
    this.timers.clear()
    while (this.pending.size > 0) {
      await Promise.allSettled([...this.pending])
    }
  }
}
