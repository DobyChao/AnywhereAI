/**
 * Postgres pool + tx helpers + migration runner. Own work. All SQL parameterised (dev-standards §4.4).
 * int8 (bigint) columns are parsed to JS numbers: every bigint we store (seq, epoch ms) is < 2^53.
 */
import pg from 'pg'
import { readdir, readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Log } from '../util/logger.ts'

export type Queryable = Pick<pg.Pool, 'query'>
export type Tx = pg.PoolClient

const types = {
  getTypeParser: ((oid: number, format?: 'text' | 'binary') => (oid === 20 ? (v: string) => Number(v) : pg.types.getTypeParser(oid, format as 'text'))) as typeof pg.types.getTypeParser,
}

export class Db {
  readonly pool: pg.Pool
  readonly url: string
  readonly log: Log
  constructor(url: string, log: Log, max?: number) {
    this.url = url
    this.log = log
    const envMax = Number.parseInt(process.env.AA_DB_POOL_MAX || '', 10)
    const poolMax = max ?? (Number.isFinite(envMax) && envMax >= 2 && envMax <= 64 ? envMax : 8)
    this.pool = new pg.Pool({
      connectionString: url,
      max: poolMax,
      idleTimeoutMillis: 15_000,
      maxUses: 5_000,
      types: types as unknown as pg.CustomTypesConfig,
    })
    this.pool.on('error', (err) => log.error({ err: err.message }, 'idle pg client error'))
  }
  query<R extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, values?: unknown[]): Promise<pg.QueryResult<R>> {
    return this.pool.query<R>(sql, values)
  }
  /** Run `fn` in a transaction. `isolation` defaults to READ COMMITTED. */
  async tx<T>(fn: (c: Tx) => Promise<T>, opts: { isolation?: 'READ COMMITTED' | 'REPEATABLE READ' | 'SERIALIZABLE'; readOnly?: boolean } = {}): Promise<T> {
    const c = await this.pool.connect()
    try {
      await c.query(`BEGIN ISOLATION LEVEL ${opts.isolation ?? 'READ COMMITTED'}${opts.readOnly ? ' READ ONLY' : ''}`)
      const r = await fn(c)
      await c.query('COMMIT')
      return r
    } catch (err) {
      try { await c.query('ROLLBACK') } catch { /* connection already broken */ }
      throw err
    } finally {
      c.release()
    }
  }
  async close(): Promise<void> { await this.pool.end() }
}

export const MIGRATIONS_DIR = join(fileURLToPath(import.meta.url), '..', '..', '..', 'migrations')

export interface MigrationResult { applied: string[]; skipped: string[]; /** conditional steps not applied because their flag is off */ deferred: string[] }
export interface MigrationOpts { dir?: string; /** AA_PGVECTOR=1: also apply `*_pgvector.sql` steps (needs the pgvector extension on the server). */ pgvector?: boolean }

/** Plain-SQL migrations `migrations/NNNN_name.sql`, applied in order, each in its own tx, guarded by an advisory lock; checksum drift is an error. */
export async function runMigrations(db: Db, opts: MigrationOpts | string = {}): Promise<MigrationResult> {
  const o: MigrationOpts = typeof opts === 'string' ? { dir: opts } : opts
  const dir = o.dir ?? MIGRATIONS_DIR
  const files = (await readdir(dir)).filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f)).sort()
  const c = await db.pool.connect()
  const applied: string[] = []
  const skipped: string[] = []
  const deferred: string[] = []
  try {
    await c.query('SELECT pg_advisory_lock(727001)')
    await c.query(`CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())`)
    const done = new Map((await c.query<{ name: string; checksum: string }>('SELECT name, checksum FROM schema_migrations')).rows.map((r) => [r.name, r.checksum]))
    for (const f of files) {
      // conditional step: only when its feature flag is on (never recorded while off, so it can be enabled later)
      if (f.endsWith('_pgvector.sql') && o.pgvector !== true) { deferred.push(f); continue }
      const sql = await readFile(join(dir, f), 'utf8')
      const sum = createHash('sha256').update(sql).digest('hex')
      const prev = done.get(f)
      if (prev !== undefined) {
        if (prev !== sum) throw new Error(`migration ${f} was modified after being applied`)
        skipped.push(f)
        continue
      }
      await c.query('BEGIN')
      try {
        await c.query(sql)
        await c.query('INSERT INTO schema_migrations(name, checksum) VALUES ($1,$2)', [f, sum])
        await c.query('COMMIT')
      } catch (err) {
        await c.query('ROLLBACK')
        const hint = f.endsWith('_pgvector.sql') ? ' (AA_PGVECTOR=1 needs a Postgres with the pgvector extension, e.g. the pgvector/pgvector:pg16 image)' : ''
        throw new Error(`migration ${f} failed: ${(err as Error).message}${hint}`)
      }
      applied.push(f)
      db.log.info({ migration: f }, 'migration applied')
    }
  } finally {
    try { await c.query('SELECT pg_advisory_unlock(727001)') } finally { c.release() }
  }
  return { applied, skipped, deferred }
}
