/**
 * Document history storage (migration 0073). Own work.
 *
 * Revisions: the newest revision of a path is stored in full. `packDocumentHistory` rewrites older revisions as a
 * reverse delta against the next newer revision, so reading revision r walks forward to the nearest full row and
 * applies the deltas backwards. Every reconstruction is checked against `body_hash` (always the hash of the full text);
 * a mismatch throws instead of returning wrong text. Chains are capped at `MAX_CHAIN` deltas.
 *
 * Delta format (JSON, version 1): `[1, p, s, middle]` means
 *   older = newer.slice(0, p) + middle + newer.slice(newer.length - s)
 * i.e. the common prefix and suffix are shared and only the changed middle is stored. LiveDoc autosaves (one local edit
 * every ~800 ms) shrink to a few bytes. Edits spread across a document gain little, so a revision is only stored as a
 * delta when that saves at least `MIN_SAVING` of its size; otherwise it stays full (`body_kind='base'`).
 *
 * Undo data (`changeset_docs`): `prev_rev` / `next_rev` point at the revision that holds the text instead of copying it.
 * `readChangesetDocs` resolves both forms, so rows written before 0073 keep working.
 */
import type { Db } from '../db/pool.ts'
import { sha256hex } from '../util/ids.ts'
import type { DocQ } from './types.ts'

/** Longest delta chain a reader may have to walk. */
export const MAX_CHAIN = 32
/** Revisions shorter than this stay full: the JSON envelope would eat the saving. */
const MIN_DELTA_BODY = 256
/** A delta must be at most this fraction of the full text to be stored. */
const MIN_SAVING = 0.6
/** Advisory lock key for the background pass (distinct from the commit lock 727003). */
const PACK_LOCK = 727_104

export class HistoryCorruptError extends Error {
  constructor(path: string, revision: number, why: string) {
    super(`document history ${path}@${String(revision)} cannot be reconstructed: ${why}`)
    this.name = 'HistoryCorruptError'
  }
}

const isHigh = (c: number): boolean => c >= 0xd800 && c <= 0xdbff
const isLow = (c: number): boolean => c >= 0xdc00 && c <= 0xdfff

/** Reverse delta that rebuilds `older` from `newer`. */
export function encodeReverseDelta(older: string, newer: string): string {
  const max = Math.min(older.length, newer.length)
  let p = 0
  while (p < max && older.charCodeAt(p) === newer.charCodeAt(p)) p++
  let s = 0
  while (s < max - p && older.charCodeAt(older.length - 1 - s) === newer.charCodeAt(newer.length - 1 - s)) s++
  // Keep surrogate pairs whole so the stored middle is always well-formed text.
  if (p > 0 && isHigh(older.charCodeAt(p - 1))) p--
  if (s > 0 && isLow(older.charCodeAt(older.length - s))) s--
  return JSON.stringify([1, p, s, older.slice(p, older.length - s)])
}

export function applyReverseDelta(newer: string, delta: string): string {
  const d: unknown = JSON.parse(delta)
  if (!Array.isArray(d) || d[0] !== 1 || typeof d[1] !== 'number' || typeof d[2] !== 'number' || typeof d[3] !== 'string') {
    throw new Error('unknown delta format')
  }
  const p = d[1]
  const s = d[2]
  if (p < 0 || s < 0 || p + s > newer.length) throw new Error('delta does not fit its base')
  return newer.slice(0, p) + d[3] + newer.slice(newer.length - s)
}

interface ChainRow { revision: string | number; body_kind: string; body: string; body_hash: string; depth: number }

/**
 * Full text of one revision plus the number of deltas applied to get it. `undefined` when the revision does not exist.
 * One recursive query reads the whole chain, so the result is consistent with a single snapshot.
 */
export async function readRevisionBody(q: DocQ, path: string, revision: number): Promise<{ body: string; depth: number } | undefined> {
  const rows = (await q.query<ChainRow>(
    `WITH RECURSIVE chain(revision, body_kind, body, body_hash, delta_base, depth) AS (
       SELECT revision, body_kind, body, body_hash, delta_base, 0 FROM document_revisions WHERE path = $1 AND revision = $2
       UNION ALL
       SELECT r.revision, r.body_kind, r.body, r.body_hash, r.delta_base, c.depth + 1
         FROM chain c JOIN document_revisions r ON r.path = $1 AND r.revision = c.delta_base
        WHERE c.body_kind = 'rdelta' AND c.depth < ${String(MAX_CHAIN * 4)}
     )
     SELECT revision, body_kind, body, body_hash, depth FROM chain ORDER BY depth DESC`,
    [path, revision],
  )).rows
  if (rows.length === 0) return undefined
  const deepest = rows[0]!
  if (deepest.body_kind === 'rdelta') throw new HistoryCorruptError(path, revision, 'delta chain does not end in a full revision')
  let text = deepest.body
  try {
    for (let i = 1; i < rows.length; i++) text = applyReverseDelta(text, rows[i]!.body)
  } catch (e) {
    throw new HistoryCorruptError(path, revision, (e as Error).message)
  }
  const target = rows[rows.length - 1]!
  if (rows.length > 1 && sha256hex(text) !== target.body_hash) throw new HistoryCorruptError(path, revision, 'hash mismatch')
  return { body: text, depth: rows.length - 1 }
}

/**
 * Full text for rows already fetched from document_revisions (`revision`, `body_kind`, `body`, `delta_base`), in any order.
 * Rows whose base is in the same set are rebuilt from it without another query.
 */
export async function resolveRevisionRows<T extends { revision: number | string; body?: string; body_kind?: string; delta_base?: number | string | null }>(
  q: DocQ, path: string, rows: T[],
): Promise<Map<number, string>> {
  const out = new Map<number, string>()
  const sorted = [...rows].sort((a, b) => Number(b.revision) - Number(a.revision))
  for (const r of sorted) {
    const rev = Number(r.revision)
    if (r.body_kind !== 'rdelta') { out.set(rev, r.body ?? ''); continue }
    const base = r.delta_base === null || r.delta_base === undefined ? undefined : out.get(Number(r.delta_base))
    if (base !== undefined) {
      try { out.set(rev, applyReverseDelta(base, r.body ?? '')); continue } catch { /* fall back to the verified reader */ }
    }
    const full = await readRevisionBody(q, path, rev)
    if (full) out.set(rev, full.body)
  }
  return out
}

export interface ChangesetDocBodies { path: string; prev_body: string | null; next_body: string | null; prev_agent_access?: 'open' | 'read' | 'none' | null | undefined }

/** Undo data of a changeset with references resolved to text. Same shape as the pre-0073 `changeset_docs` rows. */
export async function readChangesetDocs(q: DocQ, changesetId: string): Promise<ChangesetDocBodies[]> {
  const rows = (await q.query<{ path: string; prev_body: string | null; next_body: string | null; prev_rev: string | null; next_rev: string | null; prev_agent_access: 'open' | 'read' | 'none' | null }>(
    'SELECT path, prev_body, next_body, prev_rev, next_rev, prev_agent_access FROM changeset_docs WHERE changeset_id = $1 ORDER BY path',
    [changesetId],
  )).rows
  const out: ChangesetDocBodies[] = []
  for (const r of rows) {
    out.push({
      path: r.path,
      prev_body: await resolveRef(q, r.path, r.prev_body, r.prev_rev),
      next_body: await resolveRef(q, r.path, r.next_body, r.next_rev),
      prev_agent_access: r.prev_agent_access,
    })
  }
  return out
}

async function resolveRef(q: DocQ, path: string, body: string | null, rev: string | null): Promise<string | null> {
  if (rev === null) return body
  const full = await readRevisionBody(q, path, Number(rev))
  if (!full) throw new HistoryCorruptError(path, Number(rev), 'referenced revision is missing')
  return full.body
}

export interface PackResult { revisions: number; changesetDocs: number }

/**
 * Background pass: converts older full revisions to reverse deltas and replaces copied undo bodies with references.
 * Works in bounded batches; returns how many rows it rewrote or marked. Safe to run concurrently with commits: it only
 * changes how an immutable revision's text is stored, never the text, and verifies each rewrite before saving it.
 */
export async function packDocumentHistory(db: Db, opts: { maxRevisions?: number; maxChangesetDocs?: number } = {}): Promise<PackResult> {
  const revisions = await packRevisions(db, opts.maxRevisions ?? 5_000)
  const changesetDocs = await packChangesetDocs(db, opts.maxChangesetDocs ?? 5_000)
  return { revisions, changesetDocs }
}

async function packRevisions(db: Db, budget: number): Promise<number> {
  let done = 0
  while (done < budget) {
    // Full revisions that already have a newer revision (the newest one per path always stays full).
    const cand = (await db.query<{ path: string; revision: string }>(
      `SELECT r.path, r.revision FROM document_revisions r
        WHERE r.body_kind = 'full'
          AND EXISTS (SELECT 1 FROM document_revisions n WHERE n.path = r.path AND n.revision > r.revision)
        ORDER BY r.path DESC, r.revision DESC
        LIMIT 200`,
    )).rows
    if (cand.length === 0) break
    const byPath = new Map<string, number[]>()
    for (const c of cand) {
      const list = byPath.get(c.path) ?? []
      list.push(Number(c.revision))
      byPath.set(c.path, list)
    }
    let progressed = 0
    for (const [path, revs] of byPath) {
      progressed += await packPath(db, path, revs)
    }
    done += progressed
    if (progressed === 0) break
  }
  return done
}

/** Packs the given full revisions of one path (descending order) in one transaction. */
async function packPath(db: Db, path: string, revs: number[]): Promise<number> {
  return db.tx(async (c) => {
    const locked = (await c.query<{ ok: boolean }>('SELECT pg_try_advisory_xact_lock($1) AS ok', [PACK_LOCK])).rows[0]?.ok
    if (!locked) return 0
    const minRev = Math.min(...revs)
    // Revision numbers above the lowest candidate, to find each candidate's next newer neighbour.
    const meta = (await c.query<{ revision: string; body_kind: string }>(
      'SELECT revision, body_kind FROM document_revisions WHERE path = $1 AND revision >= $2 ORDER BY revision',
      [path, minRev],
    )).rows.map((r) => ({ revision: Number(r.revision), kind: r.body_kind }))
    const nextOf = new Map<number, number>()
    for (let i = 0; i + 1 < meta.length; i++) nextOf.set(meta[i]!.revision, meta[i + 1]!.revision)
    const bodies = (await c.query<{ revision: string; body: string; body_hash: string }>(
      `SELECT revision, body, body_hash FROM document_revisions WHERE path = $1 AND revision = ANY($2::bigint[]) AND body_kind = 'full'`,
      [path, revs],
    )).rows
    const own = new Map(bodies.map((b) => [Number(b.revision), b]))
    // Full text and chain depth of revisions already known in this pass.
    const known = new Map<number, { body: string; depth: number }>()
    let n = 0
    for (const rev of [...revs].sort((a, b) => b - a)) {
      const row = own.get(rev)
      own.delete(rev)
      const base = nextOf.get(rev)
      if (!row || base === undefined) continue
      let baseFull = known.get(base)
      if (!baseFull) {
        const kind = meta.find((m) => m.revision === base)?.kind
        baseFull = kind === 'rdelta' || !own.has(base) ? await readRevisionBody(c, path, base) : { body: own.get(base)!.body, depth: 0 }
        if (!baseFull) continue
      }
      // Once `rev` finishes using `base`, keep only a small sliding window in `known` so packing long histories
      // doesn't retain every reconstructed document body in RAM simultaneously.
      const keepKnown = (r: number, val: { body: string; depth: number }): void => {
        known.set(r, val)
        if (known.size > 4) {
          for (const k of known.keys()) {
            if (k !== r && k !== base) { known.delete(k); if (known.size <= 4) break }
          }
        }
      }
      const markBase = async (): Promise<void> => {
        await c.query(`UPDATE document_revisions SET body_kind = 'base' WHERE path = $1 AND revision = $2 AND body_kind = 'full'`, [path, rev])
        keepKnown(rev, { body: row.body, depth: 0 })
        n++
      }
      // Never touch a row whose stored text does not match its own hash: leave it exactly as it is.
      if (sha256hex(row.body) !== row.body_hash) { await markBase(); continue }
      if (row.body.length < MIN_DELTA_BODY || baseFull.depth + 1 > MAX_CHAIN) { await markBase(); continue }
      const delta = encodeReverseDelta(row.body, baseFull.body)
      if (delta.length > row.body.length * MIN_SAVING || applyReverseDelta(baseFull.body, delta) !== row.body) { await markBase(); continue }
      await c.query(
        `UPDATE document_revisions SET body_kind = 'rdelta', body = $3, delta_base = $4
          WHERE path = $1 AND revision = $2 AND body_kind = 'full'`,
        [path, rev, delta, base],
      )
      keepKnown(rev, { body: row.body, depth: baseFull.depth + 1 })
      n++
    }
    return n
  })
}

interface UnpackedDoc {
  changeset_id: string
  path: string
  prev_body: string | null
  next_body: string | null
  prev_cand: string | null
  prev_hash: string | null
  next_cand: string | null
  next_hash: string | null
}

/** Replaces copied undo bodies (rows written before 0073, or by move/revert) with references when the hashes match. */
async function packChangesetDocs(db: Db, budget: number): Promise<number> {
  let done = 0
  while (done < budget) {
    const rows = (await db.query<UnpackedDoc>(
      `SELECT cd.changeset_id, cd.path, cd.prev_body, cd.next_body,
              f.prev_revision::text AS prev_cand, ph.body_hash AS prev_hash,
              l.revision::text AS next_cand, l.body_hash AS next_hash
         FROM (SELECT changeset_id, path, prev_body, next_body FROM changeset_docs WHERE NOT packed LIMIT 50) cd
         LEFT JOIN LATERAL (SELECT prev_revision FROM document_revisions r
                             WHERE r.changeset_id = cd.changeset_id AND r.path = cd.path ORDER BY r.revision ASC LIMIT 1) f ON true
         LEFT JOIN document_revisions ph ON ph.path = cd.path AND ph.revision = f.prev_revision
         LEFT JOIN LATERAL (SELECT revision, body_hash FROM document_revisions r
                             WHERE r.changeset_id = cd.changeset_id AND r.path = cd.path ORDER BY r.revision DESC LIMIT 1) l ON true`,
    )).rows
    if (rows.length === 0) break
    const ids: string[] = []
    const paths: string[] = []
    const prevRefs: (string | null)[] = []
    const nextRefs: (string | null)[] = []
    for (const r of rows) {
      ids.push(r.changeset_id)
      paths.push(r.path)
      prevRefs.push(r.prev_body !== null && r.prev_cand !== null && r.prev_hash === sha256hex(r.prev_body) ? r.prev_cand : null)
      nextRefs.push(r.next_body !== null && r.next_cand !== null && r.next_hash === sha256hex(r.next_body) ? r.next_cand : null)
    }
    await db.query(
      `UPDATE changeset_docs cd
          SET prev_rev = COALESCE(t.prev_ref, cd.prev_rev),
              prev_body = CASE WHEN t.prev_ref IS NULL THEN cd.prev_body END,
              next_rev = COALESCE(t.next_ref, cd.next_rev),
              next_body = CASE WHEN t.next_ref IS NULL THEN cd.next_body END,
              packed = true
         FROM unnest($1::text[], $2::text[], $3::bigint[], $4::bigint[]) AS t(changeset_id, path, prev_ref, next_ref)
        WHERE cd.changeset_id = t.changeset_id AND cd.path = t.path AND NOT cd.packed`,
      [ids, paths, prevRefs, nextRefs],
    )
    done += rows.length
    if (rows.length < 500) break
  }
  return done
}
