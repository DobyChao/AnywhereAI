/**
 * Platform-orchestrated store rewind for ACP agents whose `session/fork` only forks at the latest turn.
 *
 * When an ACP runtime supports `session/fork` (latest turn only) without ACP cursors (`cursorId`),
 * per-message fork metadata, or an ACP `session/rewind` RPC, the platform executes:
 *   1. Isolated helper-process `session/fork` (creating a brand-new `forkRef`, never touching the source session
 *      and never populating the main host's in-memory session cache with the un-truncated copy).
 *   2. Atomic store-level rewind of ONLY `forkRef` back to the requested completed root turn `targetTurn`.
 *   3. Fail-closed cleanup: if the target boundary cannot be resolved unambiguously or rewind fails,
 *      the un-truncated `forkRef` is removed so later turns NEVER silently leak.
 */
import { createRequire } from 'node:module'
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync, type Dirent } from 'node:fs'
import { basename, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { RemoteSpawnTransport } from './types.ts'
import { resolveAntigravityAppDataDir } from './acp-dialects.ts'
import { rewriteClaudeTranscriptForFork } from './claude-sdk.ts'

export interface AcpStoreRewindContext {
  readonly dialectId: string
  readonly forkRef: string
  readonly sourceRef: string
  readonly cwd?: string | undefined
  readonly homeDir: string
  readonly env: Record<string, string>
  /** 1-based completed root turn to retain (inclusive). */
  readonly targetTurn?: number | undefined
  /** Total completed root turns in the source session at fork time (when known from Hub). */
  readonly totalCompletedTurns?: number | undefined
  /** Epoch ms cutoff fallback when turn counts are unavailable or mismatched. */
  readonly upToAt?: number | undefined
  /** Explicit Antigravity `--app-data-dir` override (e.g. isolated Bot `aa-bot-<id>`). */
  readonly antigravityAppDataDir?: string | undefined
  /** Optional SSH transport when the ACP agent runs on a remote host. */
  readonly remote?: RemoteSpawnTransport | undefined
}

export interface AcpStoreRewindResult {
  readonly rewound: boolean
  readonly store?: string | undefined
  readonly keptTurns?: number | undefined
  readonly droppedTurns?: number | undefined
  readonly reason?: string | undefined
}

/** Built-in ACP dialects with verified platform store-level rewind implementations. */
export const ACP_STORE_REWIND_DIALECTS: ReadonlySet<string> = new Set([
  'antigravity',
  'opencode',
  'opencode2',
  'kilo',
  'mimo',
  'qwen-code',
  'codebuddy',
  'qoder',
  'claude-acp',
  'kimi',
  'omp',
  'goose',
  'gemini',
  'hermes',
])

export function supportsAcpStoreRewind(dialectId: string | undefined): boolean {
  return typeof dialectId === 'string' && ACP_STORE_REWIND_DIALECTS.has(dialectId)
}

interface SyncSqliteStatement {
  all(...params: unknown[]): Array<Record<string, unknown>>
  get(...params: unknown[]): Record<string, unknown> | undefined
  run(...params: unknown[]): unknown
}
interface SyncSqliteDb {
  exec(sql: string): void
  prepare(sql: string): SyncSqliteStatement
  close(): void
}
type SyncSqliteCtor = new (path: string, opts?: { readOnly?: boolean }) => SyncSqliteDb

let cachedSyncSqlite: SyncSqliteCtor | null | undefined

function getSyncSqlite(): SyncSqliteCtor | null {
  if (cachedSyncSqlite !== undefined) return cachedSyncSqlite
  try {
    const req = createRequire(import.meta.url)
    const mod = req('node:sqlite') as { DatabaseSync?: SyncSqliteCtor }
    cachedSyncSqlite = typeof mod.DatabaseSync === 'function' ? mod.DatabaseSync : null
  } catch {
    cachedSyncSqlite = null
  }
  return cachedSyncSqlite
}

function sqliteHasTable(db: SyncSqliteDb, table: string): boolean {
  try {
    return Boolean(db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name=?`).get(table))
  } catch {
    return false
  }
}

function sqliteColumns(db: SyncSqliteDb, table: string): Set<string> {
  try {
    const rows = db.prepare(`PRAGMA table_info("${table.replace(/"/g, '""')}")`).all()
    return new Set(rows.map((r) => String(r['name'] ?? '')).filter(Boolean))
  } catch {
    return new Set()
  }
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v)

const str = (v: unknown): string | undefined =>
  typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined

const SAFE_REF_RE = /^[A-Za-z0-9._:@-]{1,200}$/u
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi
const AGY_DB_SUFFIXES = ['.db', '.db-wal', '.db-shm', '.db-journal'] as const

function isSafeSessionRef(ref: string): boolean {
  return SAFE_REF_RE.test(ref) && ref !== '.' && ref !== '..' && !ref.includes('..')
}

function parseTimestampMs(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
    return v > 1e12 ? Math.trunc(v) : Math.trunc(v * 1000)
  }
  if (typeof v === 'string' && v.trim()) {
    const num = Number(v)
    if (Number.isFinite(num) && num > 0) return num > 1e12 ? Math.trunc(num) : Math.trunc(num * 1000)
    const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(v) ? v.replace(' ', 'T') : v
    const parsed = Date.parse(normalized)
    if (!Number.isNaN(parsed)) return parsed
  }
  return undefined
}

function writeFileAtomicSync(targetPath: string, content: string): void {
  const tmp = `${targetPath}.rewind-${randomUUID()}.tmp`
  try {
    writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, targetPath)
  } catch (e) {
    try { unlinkSync(tmp) } catch { /* ignore */ }
    throw e
  }
}

/**
 * Resolve the 0-based index of the FIRST turn to drop (i.e. keep turns `0..cutTurnIdx-1`).
 * Returns `undefined` if the cut point cannot be resolved unambiguously or would not drop any turn.
 */
export function resolveHistoricalTurnCutIndex(
  turns: readonly { startedAtMs?: number | undefined }[],
  opts: {
    targetTurn?: number | undefined
    totalCompletedTurns?: number | undefined
    upToAt?: number | undefined
  },
): number | undefined {
  const n = turns.length
  if (n < 2) return undefined
  const targetTurn = opts.targetTurn
  const total = opts.totalCompletedTurns

  // 1. Exact 1-based ordinal when Hub completed-turn count matches native turn count
  if (
    targetTurn !== undefined
    && Number.isSafeInteger(targetTurn)
    && targetTurn >= 1
    && total !== undefined
    && total === n
    && targetTurn < n
  ) {
    return targetTurn
  }

  // 2. Timestamp enclosing-turn match (immune to non-user prefix / extra system turns when timestamps exist)
  if (opts.upToAt !== undefined && Number.isFinite(opts.upToAt)) {
    const anyTs = turns.some((t) => t.startedAtMs !== undefined)
    if (anyTs) {
      let selected = -1
      let tied = 0
      for (let i = 0; i < n; i++) {
        const ts = turns[i]!.startedAtMs
        if (ts !== undefined && ts <= opts.upToAt) {
          if (selected >= 0 && turns[selected]!.startedAtMs === ts) tied += 1
          else tied = 0
          selected = i
        }
      }
      if (tied > 0 && targetTurn !== undefined && targetTurn >= 1 && targetTurn < n) {
        return targetTurn
      }
      if (selected >= 0 && selected + 1 < n) {
        return selected + 1
      }
    }
  }

  // 3. Direct 1-based ordinal fallback when strictly within `1..n-1`
  if (
    targetTurn !== undefined
    && Number.isSafeInteger(targetTurn)
    && targetTurn >= 1
    && targetTurn < n
  ) {
    return targetTurn
  }

  return undefined
}

function extractUuidsFromBlob(blob: unknown): string[] {
  if (!(blob instanceof Uint8Array) || blob.length === 0) return []
  const text = Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength).toString('utf8')
  const matches = text.match(UUID_RE)
  if (!matches) return []
  return [...new Set(matches.map((m) => m.toLowerCase()))]
}

// ── 1. Antigravity (`agy`) SQLite + Transcript Rewind ────────────────────────────────────────────────────────────

function resolveAntigravityStoreDirs(ctx: {
  homeDir: string
  env: Record<string, string>
  antigravityAppDataDir?: string | undefined
}): string[] {
  const candidates: string[] = []
  const push = (name: string | undefined): void => {
    const clean = name?.trim()
    if (!clean || clean === '.' || clean === '..' || !/^[A-Za-z0-9._-]+$/u.test(clean)) return
    const full = join(ctx.homeDir, '.gemini', clean)
    if (!candidates.includes(full)) candidates.push(full)
  }
  push(ctx.antigravityAppDataDir)
  push(resolveAntigravityAppDataDir({ homeDir: ctx.homeDir, env: ctx.env }))
  push('antigravity')
  push('antigravity-cli')
  return candidates
}

function readAntigravityTranscriptUserTurns(
  storeDir: string,
  convId: string,
): Array<{ stepIdx: number; startedAtMs?: number | undefined }> {
  const logsDir = join(storeDir, 'brain', convId, '.system_generated', 'logs')
  const tf = existsSync(join(logsDir, 'transcript_full.jsonl'))
    ? join(logsDir, 'transcript_full.jsonl')
    : existsSync(join(logsDir, 'transcript.jsonl'))
      ? join(logsDir, 'transcript.jsonl')
      : undefined
  if (!tf) return []
  const out: Array<{ stepIdx: number; startedAtMs?: number | undefined }> = []
  try {
    const lines = readFileSync(tf, 'utf8').split(/\r?\n/u)
    for (const line of lines) {
      const trimmed = line.trim()
      if (!trimmed) continue
      let rec: unknown
      try { rec = JSON.parse(trimmed) } catch { continue }
      if (!isObj(rec)) continue
      const src = str(rec['source'])
      const typ = str(rec['type'])
      if ((src === 'USER_EXPLICIT' || src === 'USER') && (typ === 'USER_INPUT' || typ === 'REQUEST')) {
        const rawStep = rec['step_index'] ?? rec['stepIndex'] ?? rec['step']
        if (typeof rawStep === 'number' && Number.isSafeInteger(rawStep) && rawStep >= 0) {
          out.push({ stepIdx: rawStep, startedAtMs: parseTimestampMs(rec['created_at']) })
        }
      }
    }
  } catch { /* ignore unreadable transcript */ }
  return out
}

function truncateAntigravityTranscriptLogs(storeDir: string, forkRef: string, cutStepIdx: number): void {
  const logsDir = join(storeDir, 'brain', forkRef, '.system_generated', 'logs')
  for (const name of ['transcript.jsonl', 'transcript_full.jsonl']) {
    const file = join(logsDir, name)
    if (!existsSync(file)) continue
    try {
      const rawLines = readFileSync(file, 'utf8').split(/\r?\n/u).filter((l) => l.trim().length > 0)
      const kept: string[] = []
      for (const line of rawLines) {
        let rec: unknown
        try { rec = JSON.parse(line) } catch { kept.push(line); continue }
        if (!isObj(rec)) { kept.push(line); continue }
        const rawStep = rec['step_index'] ?? rec['stepIndex'] ?? rec['step']
        if (typeof rawStep === 'number' && Number.isSafeInteger(rawStep) && rawStep >= cutStepIdx) {
          continue
        }
        kept.push(line)
      }
      writeFileAtomicSync(file, kept.length > 0 ? `${kept.join('\n')}\n` : '')
    } catch { /* best-effort transcript log sync */ }
  }
}

export function rewindAntigravityLocalDb(opts: {
  storeDir: string
  forkRef: string
  sourceRef?: string | undefined
  targetTurn?: number | undefined
  totalCompletedTurns?: number | undefined
  upToAt?: number | undefined
}): AcpStoreRewindResult {
  const DbCtor = getSyncSqlite()
  if (!DbCtor) return { rewound: false, reason: 'sqlite_unavailable' }
  const dbPath = join(opts.storeDir, 'conversations', `${opts.forkRef}.db`)
  if (!existsSync(dbPath)) return { rewound: false, reason: 'db_not_found' }

  let db: SyncSqliteDb | undefined
  try {
    db = new DbCtor(dbPath)
    db.exec('PRAGMA busy_timeout = 5000')
    if (!sqliteHasTable(db, 'steps')) return { rewound: false, reason: 'missing_steps_table' }

    const stepRows = db.prepare(`SELECT idx, step_type, status, metadata FROM steps ORDER BY idx ASC`).all()
    if (stepRows.length === 0) return { rewound: false, reason: 'empty_steps' }

    const hasExec = sqliteHasTable(db, 'executor_metadata')
    const hasGen = sqliteHasTable(db, 'gen_metadata')
    const execRows = hasExec ? db.prepare(`SELECT idx, data FROM executor_metadata ORDER BY idx ASC`).all() : []
    const genRows = hasGen ? db.prepare(`SELECT idx, data FROM gen_metadata ORDER BY idx ASC`).all() : []

    const execUuids = new Set<string>()
    const execRowFirstUuid = new Map<number, string>()
    for (const r of execRows) {
      const idx = Number(r['idx'])
      const uuids = extractUuidsFromBlob(r['data'])
      if (uuids[0]) {
        execUuids.add(uuids[0])
        execRowFirstUuid.set(idx, uuids[0])
      }
    }

    const stepIdxSet = new Set<number>(stepRows.map((r) => Number(r['idx'])))

    // Build root turn boundaries from `steps` (`step_type === 14` = USER_INPUT), collapsing mid-turn steers
    // that share the same invocation UUID in `executor_metadata`.
    interface AgyTurnBoundary {
      stepIdx: number
      invocationUuid?: string | undefined
      startedAtMs?: number | undefined
    }
    const dbTurns: AgyTurnBoundary[] = []
    for (const r of stepRows) {
      if (Number(r['step_type']) !== 14) continue
      const idx = Number(r['idx'])
      const uuids = extractUuidsFromBlob(r['metadata'])
      const invUuid = uuids.find((u) => execUuids.has(u)) ?? uuids[0]
      if (invUuid && dbTurns.length > 0 && dbTurns[dbTurns.length - 1]!.invocationUuid === invUuid) {
        continue
      }
      dbTurns.push({ stepIdx: idx, ...(invUuid ? { invocationUuid: invUuid } : {}) })
    }

    // Cross-check with transcript logs (from forkRef or sourceRef) to get timestamps and disambiguate any
    // non-explicit USER_INPUT rows when counts diverge from Hub's `totalCompletedTurns`.
    const transcriptTurns =
      readAntigravityTranscriptUserTurns(opts.storeDir, opts.forkRef)
        .filter((t) => stepIdxSet.has(t.stepIdx))
    const sourceTranscriptTurns = transcriptTurns.length > 0
      ? transcriptTurns
      : (opts.sourceRef
          ? readAntigravityTranscriptUserTurns(opts.storeDir, opts.sourceRef).filter((t) => stepIdxSet.has(t.stepIdx))
          : [])

    let turns: AgyTurnBoundary[] = dbTurns
    if (
      sourceTranscriptTurns.length >= 2
      && (
        (opts.totalCompletedTurns !== undefined && sourceTranscriptTurns.length === opts.totalCompletedTurns && dbTurns.length !== opts.totalCompletedTurns)
        || dbTurns.length < 2
      )
    ) {
      const byStep = new Map(dbTurns.map((t) => [t.stepIdx, t]))
      turns = sourceTranscriptTurns.map((t) => ({
        stepIdx: t.stepIdx,
        invocationUuid: byStep.get(t.stepIdx)?.invocationUuid,
        startedAtMs: t.startedAtMs,
      }))
    } else if (sourceTranscriptTurns.length > 0) {
      const tsByStep = new Map(sourceTranscriptTurns.map((t) => [t.stepIdx, t.startedAtMs]))
      turns = dbTurns.map((t) => ({
        ...t,
        startedAtMs: tsByStep.get(t.stepIdx),
      }))
    }

    const cutTurnIdx = resolveHistoricalTurnCutIndex(turns, {
      targetTurn: opts.targetTurn,
      totalCompletedTurns: opts.totalCompletedTurns,
      upToAt: opts.upToAt,
    })
    if (cutTurnIdx === undefined) {
      return { rewound: false, reason: 'fork_point_unresolved' }
    }
    const cutStepIdx = turns[cutTurnIdx]!.stepIdx
    if (!Number.isSafeInteger(cutStepIdx) || cutStepIdx <= 0) {
      return { rewound: false, reason: 'invalid_cut_step' }
    }

    // Collect invocation UUIDs of dropped turns to cut `executor_metadata` & `gen_metadata` accurately.
    const droppedTurnUuids = new Set<string>()
    for (let i = cutTurnIdx; i < turns.length; i++) {
      const u = turns[i]!.invocationUuid
      if (u) droppedTurnUuids.add(u)
    }

    // Determine `executor_metadata` cut index
    let cutExecIdx: number | undefined
    if (hasExec && execRows.length > 0) {
      for (const r of execRows) {
        const idx = Number(r['idx'])
        const u = execRowFirstUuid.get(idx)
        if (u && droppedTurnUuids.has(u)) {
          cutExecIdx = idx
          break
        }
      }
      if (cutExecIdx === undefined && execRows.length === turns.length) {
        cutExecIdx = Number(execRows[cutTurnIdx]!['idx'])
      }
    }

    // Determine `gen_metadata` cut index (1 row per PLANNER_RESPONSE step_type=15, also tagged with turn invocationUuid)
    let cutGenIdx: number | undefined
    if (hasGen && genRows.length > 0) {
      for (const r of genRows) {
        const idx = Number(r['idx'])
        const uuids = extractUuidsFromBlob(r['data'])
        if (uuids[0] && droppedTurnUuids.has(uuids[0])) {
          cutGenIdx = idx
          break
        }
      }
      if (cutGenIdx === undefined) {
        const totalPlanner = stepRows.filter((r) => Number(r['step_type']) === 15).length
        const keptPlanner = stepRows.filter((r) => Number(r['idx']) < cutStepIdx && Number(r['step_type']) === 15).length
        if (genRows.length === totalPlanner && keptPlanner < genRows.length) {
          cutGenIdx = Number(genRows[keptPlanner]!['idx'])
        }
      }
    }

    const keptStepCount = stepRows.filter((r) => Number(r['idx']) < cutStepIdx).length

    db.exec('BEGIN IMMEDIATE')
    try {
      db.prepare(`DELETE FROM steps WHERE idx >= ?`).run(cutStepIdx)
      if (hasExec && cutExecIdx !== undefined) {
        db.prepare(`DELETE FROM executor_metadata WHERE idx >= ?`).run(cutExecIdx)
      }
      if (hasGen && cutGenIdx !== undefined) {
        db.prepare(`DELETE FROM gen_metadata WHERE idx >= ?`).run(cutGenIdx)
      }
      if (sqliteHasTable(db, 'parent_references')) {
        const prCols = sqliteColumns(db, 'parent_references')
        const prIdx = prCols.has('idx') ? 'idx' : prCols.has('step_idx') ? 'step_idx' : undefined
        if (prIdx) db.prepare(`DELETE FROM parent_references WHERE ${prIdx} >= ?`).run(cutStepIdx)
      }
      if (sqliteHasTable(db, 'battle_mode_infos')) {
        const bmCols = sqliteColumns(db, 'battle_mode_infos')
        const bmIdx = bmCols.has('idx') ? 'idx' : bmCols.has('step_idx') ? 'step_idx' : undefined
        if (bmIdx) db.prepare(`DELETE FROM battle_mode_infos WHERE ${bmIdx} >= ?`).run(cutStepIdx)
      }
      db.exec('COMMIT')
    } catch (txErr) {
      try { db.exec('ROLLBACK') } catch { /* ignore */ }
      throw txErr
    }
    db.close()
    db = undefined

    // Sync `conversation_summaries.db` step_count (best-effort)
    const sumPath = join(opts.storeDir, 'conversation_summaries.db')
    if (existsSync(sumPath)) {
      let sdb: SyncSqliteDb | undefined
      try {
        sdb = new DbCtor(sumPath)
        sdb.exec('PRAGMA busy_timeout = 3000')
        if (sqliteHasTable(sdb, 'conversation_summaries')) {
          const cols = sqliteColumns(sdb, 'conversation_summaries')
          const idCol = cols.has('conversation_id') ? 'conversation_id' : cols.has('cascade_id') ? 'cascade_id' : undefined
          if (idCol && cols.has('step_count')) {
            sdb.prepare(`UPDATE conversation_summaries SET step_count = ? WHERE ${idCol} = ?`).run(keptStepCount, opts.forkRef)
          }
        }
      } catch { /* best-effort summary sync */ } finally {
        try { sdb?.close() } catch { /* ignore */ }
      }
    }

    truncateAntigravityTranscriptLogs(opts.storeDir, opts.forkRef, cutStepIdx)

    return {
      rewound: true,
      store: 'antigravity-sqlite',
      keptTurns: cutTurnIdx,
      droppedTurns: turns.length - cutTurnIdx,
    }
  } catch (err) {
    return { rewound: false, reason: err instanceof Error ? err.message : String(err) }
  } finally {
    try { db?.close() } catch { /* ignore */ }
  }
}

const REMOTE_AGY_REWIND_PY = `
import json, os, re, sqlite3, sys

fork_ref = sys.argv[1]
source_ref = sys.argv[2]
target_turn = int(sys.argv[3]) if sys.argv[3] else None
total_turns = int(sys.argv[4]) if sys.argv[4] else None
up_to_at = int(sys.argv[5]) if sys.argv[5] else None
preferred_dir = sys.argv[6]

home = os.path.expanduser("~")
cands = []
for name in [preferred_dir, os.environ.get("AGY_APP_DATA_DIR", ""), "antigravity", "antigravity-cli"]:
    name = (name or "").strip()
    if name and name not in (".", "..") and re.match(r"^[A-Za-z0-9._-]+$", name):
        p = os.path.join(home, ".gemini", name)
        if p not in cands:
            cands.append(p)

store_dir = None
db_path = None
for d in cands:
    p = os.path.join(d, "conversations", fork_ref + ".db")
    if os.path.exists(p):
        store_dir = d
        db_path = p
        break

if not db_path:
    print(json.dumps({"rewound": False, "reason": "db_not_found"}))
    sys.exit(0)

uuid_re = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", re.I)
def uuids_of(blob):
    if not blob:
        return []
    txt = bytes(blob).decode("utf-8", errors="ignore")
    out = []
    seen = set()
    for m in uuid_re.findall(txt):
        ml = m.lower()
        if ml not in seen:
            seen.add(ml)
            out.append(ml)
    return out

conn = sqlite3.connect(db_path, timeout=5.0)
try:
    cur = conn.cursor()
    tables = {r[0] for r in cur.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    if "steps" not in tables:
        print(json.dumps({"rewound": False, "reason": "missing_steps_table"}))
        sys.exit(0)
    steps = cur.execute("SELECT idx, step_type, status, metadata FROM steps ORDER BY idx ASC").fetchall()
    exec_rows = cur.execute("SELECT idx, data FROM executor_metadata ORDER BY idx ASC").fetchall() if "executor_metadata" in tables else []
    gen_rows = cur.execute("SELECT idx, data FROM gen_metadata ORDER BY idx ASC").fetchall() if "gen_metadata" in tables else []
    exec_uuids = set()
    exec_first = {}
    for idx, data in exec_rows:
        us = uuids_of(data)
        if us:
            exec_uuids.add(us[0])
            exec_first[idx] = us[0]
    turns = []
    for idx, st, _status, meta in steps:
        if st != 14:
            continue
        us = uuids_of(meta)
        inv = next((u for u in us if u in exec_uuids), us[0] if us else None)
        if inv and turns and turns[-1]["inv"] == inv:
            continue
        turns.append({"stepIdx": idx, "inv": inv})
    n = len(turns)
    if n < 2 or target_turn is None or target_turn < 1 or target_turn >= n:
        print(json.dumps({"rewound": False, "reason": "fork_point_unresolved"}))
        sys.exit(0)
    cut_turn = target_turn
    cut_step = turns[cut_turn]["stepIdx"]
    dropped_invs = {t["inv"] for t in turns[cut_turn:] if t["inv"]}
    cut_exec = None
    for idx, _ in exec_rows:
        if exec_first.get(idx) in dropped_invs:
            cut_exec = idx
            break
    if cut_exec is None and len(exec_rows) == n:
        cut_exec = exec_rows[cut_turn][0]
    cut_gen = None
    for idx, data in gen_rows:
        us = uuids_of(data)
        if us and us[0] in dropped_invs:
            cut_gen = idx
            break
    if cut_gen is None:
        total_p = sum(1 for r in steps if r[1] == 15)
        kept_p = sum(1 for r in steps if r[0] < cut_step and r[1] == 15)
        if len(gen_rows) == total_p and kept_p < len(gen_rows):
            cut_gen = gen_rows[kept_p][0]
    cur.execute("BEGIN IMMEDIATE")
    cur.execute("DELETE FROM steps WHERE idx >= ?", (cut_step,))
    if "executor_metadata" in tables and cut_exec is not None:
        cur.execute("DELETE FROM executor_metadata WHERE idx >= ?", (cut_exec,))
    if "gen_metadata" in tables and cut_gen is not None:
        cur.execute("DELETE FROM gen_metadata WHERE idx >= ?", (cut_gen,))
    if "parent_references" in tables:
        cur.execute("DELETE FROM parent_references WHERE idx >= ?", (cut_step,))
    if "battle_mode_infos" in tables:
        cur.execute("DELETE FROM battle_mode_infos WHERE idx >= ?", (cut_step,))
    conn.commit()
finally:
    conn.close()

sum_path = os.path.join(store_dir, "conversation_summaries.db")
if os.path.exists(sum_path):
    try:
        sc = sqlite3.connect(sum_path, timeout=3.0)
        sc.execute("UPDATE conversation_summaries SET step_count = ? WHERE conversation_id = ?", (cut_step, fork_ref))
        sc.commit()
        sc.close()
    except Exception:
        pass

logs_dir = os.path.join(store_dir, "brain", fork_ref, ".system_generated", "logs")
for fname in ("transcript.jsonl", "transcript_full.jsonl"):
    fp = os.path.join(logs_dir, fname)
    if os.path.exists(fp):
        try:
            with open(fp, "r", encoding="utf-8") as f:
                kept = []
                for line in f:
                    s = line.strip()
                    if not s:
                        continue
                    try:
                        obj = json.loads(s)
                        st = obj.get("step_index", obj.get("stepIndex", obj.get("step")))
                        if isinstance(st, int) and st >= cut_step:
                            continue
                    except Exception:
                        pass
                    kept.append(s)
            tmp = fp + ".rewind.tmp"
            with open(tmp, "w", encoding="utf-8") as f:
                f.write(("\\n".join(kept) + "\\n") if kept else "")
            os.replace(tmp, fp)
        except Exception:
            pass

print(json.dumps({"rewound": True, "store": "antigravity-sqlite", "keptTurns": cut_turn, "droppedTurns": n - cut_turn}))
`

async function rewindAntigravitySession(ctx: AcpStoreRewindContext): Promise<AcpStoreRewindResult> {
  if (ctx.remote) {
    const preferredDir = ctx.antigravityAppDataDir ?? ctx.env['AGY_APP_DATA_DIR']?.trim() ?? ''
    const res = await ctx.remote.exec({
      command: 'python3',
      args: [
        '-c',
        REMOTE_AGY_REWIND_PY,
        ctx.forkRef,
        ctx.sourceRef,
        ctx.targetTurn !== undefined ? String(ctx.targetTurn) : '',
        ctx.totalCompletedTurns !== undefined ? String(ctx.totalCompletedTurns) : '',
        ctx.upToAt !== undefined ? String(ctx.upToAt) : '',
        preferredDir,
      ],
      env: ctx.env,
      timeoutMs: 15_000,
    })
    if (res.code !== 0) return { rewound: false, reason: res.stderr.trim() || `remote_exit_${String(res.code)}` }
    try {
      const parsed = JSON.parse(res.stdout.trim()) as AcpStoreRewindResult
      return parsed
    } catch {
      return { rewound: false, reason: 'remote_parse_error' }
    }
  }
  for (const storeDir of resolveAntigravityStoreDirs(ctx)) {
    if (!existsSync(join(storeDir, 'conversations', `${ctx.forkRef}.db`))) continue
    return rewindAntigravityLocalDb({
      storeDir,
      forkRef: ctx.forkRef,
      sourceRef: ctx.sourceRef,
      targetTurn: ctx.targetTurn,
      totalCompletedTurns: ctx.totalCompletedTurns,
      upToAt: ctx.upToAt,
    })
  }
  return { rewound: false, reason: 'db_not_found' }
}

// ── 2. OpenCode Family (`opencode`, `opencode2`, `kilo`, `mimo`) SQLite + JSON Store Rewind ──────────────────────

function resolveOpenCodeShareDir(dialectId: string, homeDir: string, env: Record<string, string>): string {
  const xdgData = env['XDG_DATA_HOME']?.trim() || join(homeDir, '.local', 'share')
  if (dialectId === 'kilo') return join(xdgData, 'kilo')
  if (dialectId === 'mimo') return join(xdgData, 'mimocode')
  return join(xdgData, 'opencode')
}

export function rewindOpenCodeLocalStore(opts: {
  shareDir: string
  forkRef: string
  targetTurn?: number | undefined
  totalCompletedTurns?: number | undefined
  upToAt?: number | undefined
}): AcpStoreRewindResult {
  // 1) Try SQLite store (`opencode.db` / `kilo.db`)
  const DbCtor = getSyncSqlite()
  for (const dbName of ['opencode.db', 'kilo.db']) {
    const dbPath = join(opts.shareDir, dbName)
    if (!DbCtor || !existsSync(dbPath)) continue
    let db: SyncSqliteDb | undefined
    try {
      db = new DbCtor(dbPath)
      db.exec('PRAGMA busy_timeout = 5000')
      if (!sqliteHasTable(db, 'message')) continue
      const msgRows = db
        .prepare(`SELECT id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created ASC, id ASC`)
        .all(opts.forkRef)
      if (msgRows.length === 0) continue

      const turnStarts: Array<{ msgIndex: number; startedAtMs?: number | undefined }> = []
      for (let i = 0; i < msgRows.length; i++) {
        const mr = msgRows[i]!
        let role: string | undefined
        try {
          const parsed = JSON.parse(String(mr['data'] ?? '{}')) as unknown
          if (isObj(parsed)) role = str(parsed['role'])
        } catch { /* ignore */ }
        if (role === 'user') {
          turnStarts.push({ msgIndex: i, startedAtMs: parseTimestampMs(mr['time_created']) })
        }
      }
      const cutTurnIdx = resolveHistoricalTurnCutIndex(turnStarts, opts)
      if (cutTurnIdx === undefined) return { rewound: false, reason: 'fork_point_unresolved' }
      const cutMsgIndex = turnStarts[cutTurnIdx]!.msgIndex
      const dropIds = msgRows.slice(cutMsgIndex).map((r) => str(r['id'])).filter((x): x is string => x !== undefined)
      if (dropIds.length === 0) return { rewound: false, reason: 'nothing_to_drop' }

      const hasPart = sqliteHasTable(db, 'part')

      db.exec('BEGIN IMMEDIATE')
      try {
        if (hasPart) {
          const delPart = db.prepare(`DELETE FROM part WHERE message_id = ?`)
          for (const id of dropIds) delPart.run(id)
        }
        const delMsg = db.prepare(`DELETE FROM message WHERE session_id = ? AND id = ?`)
        for (const id of dropIds) delMsg.run(opts.forkRef, id)
        db.exec('COMMIT')
      } catch (txErr) {
        try { db.exec('ROLLBACK') } catch { /* ignore */ }
        throw txErr
      }
      return {
        rewound: true,
        store: 'opencode-sqlite',
        keptTurns: cutTurnIdx,
        droppedTurns: turnStarts.length - cutTurnIdx,
      }
    } catch (err) {
      return { rewound: false, reason: err instanceof Error ? err.message : String(err) }
    } finally {
      try { db?.close() } catch { /* ignore */ }
    }
  }

  // 2) Try legacy v1 JSON store (`storage/message/<forkRef>/*.json` + `storage/part/<msgId>/`)
  const msgDir = join(opts.shareDir, 'storage', 'message', opts.forkRef)
  if (!existsSync(msgDir)) return { rewound: false, reason: 'opencode_store_not_found' }
  let files: string[]
  try { files = readdirSync(msgDir).filter((f) => f.endsWith('.json')) } catch { return { rewound: false, reason: 'opencode_read_failed' } }
  const msgs: Array<{ file: string; id: string; role?: string | undefined; createdAt?: number | undefined }> = []
  for (const f of files) {
    try {
      const raw = JSON.parse(readFileSync(join(msgDir, f), 'utf8')) as unknown
      if (!isObj(raw)) continue
      const time = isObj(raw['time']) ? raw['time'] : undefined
      msgs.push({
        file: join(msgDir, f),
        id: str(raw['id']) ?? basename(f, '.json'),
        role: str(raw['role']),
        createdAt: parseTimestampMs(time?.['created'] ?? raw['createdAt']),
      })
    } catch { /* skip unreadable */ }
  }
  msgs.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0) || a.id.localeCompare(b.id))
  const turnStarts: Array<{ msgIndex: number; startedAtMs?: number | undefined }> = []
  for (let i = 0; i < msgs.length; i++) {
    if (msgs[i]!.role === 'user') {
      turnStarts.push({ msgIndex: i, startedAtMs: msgs[i]!.createdAt })
    }
  }
  const cutTurnIdx = resolveHistoricalTurnCutIndex(turnStarts, opts)
  if (cutTurnIdx === undefined) return { rewound: false, reason: 'fork_point_unresolved' }
  const cutMsgIndex = turnStarts[cutTurnIdx]!.msgIndex
  const toDrop = msgs.slice(cutMsgIndex)
  for (const m of toDrop) {
    try { rmSync(m.file, { force: true }) } catch { /* ignore */ }
    try { rmSync(join(opts.shareDir, 'storage', 'part', m.id), { recursive: true, force: true }) } catch { /* ignore */ }
  }
  return {
    rewound: true,
    store: 'opencode-json',
    keptTurns: cutTurnIdx,
    droppedTurns: turnStarts.length - cutTurnIdx,
  }
}

const REMOTE_OPENCODE_REWIND_PY = `
import json, os, shutil, sqlite3, sys

dialect = sys.argv[1]
fork_ref = sys.argv[2]
target_turn = int(sys.argv[3]) if sys.argv[3] else None
total_turns = int(sys.argv[4]) if sys.argv[4] else None

xdg = os.environ.get("XDG_DATA_HOME") or os.path.join(os.path.expanduser("~"), ".local", "share")
sub = "kilo" if dialect == "kilo" else ("mimocode" if dialect == "mimo" else "opencode")
share_dir = os.path.join(xdg, sub)

for db_name in ("opencode.db", "kilo.db"):
    db_path = os.path.join(share_dir, db_name)
    if not os.path.exists(db_path):
        continue
    conn = sqlite3.connect(db_path, timeout=5.0)
    try:
        cur = conn.cursor()
        tables = {r[0] for r in cur.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        if "message" not in tables:
            continue
        rows = cur.execute("SELECT id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created ASC, id ASC", (fork_ref,)).fetchall()
        if not rows:
            continue
        turns = []
        for i, (mid, tc, data) in enumerate(rows):
            try:
                obj = json.loads(data or "{}")
            except Exception:
                obj = {}
            if isinstance(obj, dict) and obj.get("role") == "user":
                turns.append(i)
        n = len(turns)
        if n < 2 or target_turn is None or target_turn < 1 or target_turn >= n:
            print(json.dumps({"rewound": False, "reason": "fork_point_unresolved"}))
            sys.exit(0)
        drop_ids = [r[0] for r in rows[turns[target_turn]:]]
        cur.execute("BEGIN IMMEDIATE")
        if "part" in tables:
            cur.executemany("DELETE FROM part WHERE message_id = ?", [(x,) for x in drop_ids])
        cur.executemany("DELETE FROM message WHERE session_id = ? AND id = ?", [(fork_ref, x) for x in drop_ids])
        conn.commit()
        print(json.dumps({"rewound": True, "store": "opencode-sqlite", "keptTurns": target_turn, "droppedTurns": n - target_turn}))
        sys.exit(0)
    finally:
        conn.close()

msg_dir = os.path.join(share_dir, "storage", "message", fork_ref)
if not os.path.isdir(msg_dir):
    print(json.dumps({"rewound": False, "reason": "opencode_store_not_found"}))
    sys.exit(0)

msgs = []
for f in os.listdir(msg_dir):
    if not f.endswith(".json"):
        continue
    fp = os.path.join(msg_dir, f)
    try:
        with open(fp, "r", encoding="utf-8") as fh:
            raw = json.load(fh)
        t = raw.get("time") if isinstance(raw.get("time"), dict) else {}
        tc = t.get("created") or raw.get("createdAt") or 0
        msgs.append((tc, raw.get("id") or f[:-5], raw.get("role"), fp))
    except Exception:
        pass
msgs.sort(key=lambda x: (x[0], x[1]))
turns = [i for i, m in enumerate(msgs) if m[2] == "user"]
n = len(turns)
if n < 2 or target_turn is None or target_turn < 1 or target_turn >= n:
    print(json.dumps({"rewound": False, "reason": "fork_point_unresolved"}))
    sys.exit(0)
for _, mid, _, fp in msgs[turns[target_turn]:]:
    try: os.remove(fp)
    except Exception: pass
    shutil.rmtree(os.path.join(share_dir, "storage", "part", mid), ignore_errors=True)
print(json.dumps({"rewound": True, "store": "opencode-json", "keptTurns": target_turn, "droppedTurns": n - target_turn}))
`

async function rewindOpenCodeSession(ctx: AcpStoreRewindContext): Promise<AcpStoreRewindResult> {
  if (ctx.remote) {
    const res = await ctx.remote.exec({
      command: 'python3',
      args: [
        '-c',
        REMOTE_OPENCODE_REWIND_PY,
        ctx.dialectId,
        ctx.forkRef,
        ctx.targetTurn !== undefined ? String(ctx.targetTurn) : '',
        ctx.totalCompletedTurns !== undefined ? String(ctx.totalCompletedTurns) : '',
      ],
      env: ctx.env,
      timeoutMs: 15_000,
    })
    if (res.code !== 0) return { rewound: false, reason: res.stderr.trim() || `remote_exit_${String(res.code)}` }
    try { return JSON.parse(res.stdout.trim()) as AcpStoreRewindResult } catch { return { rewound: false, reason: 'remote_parse_error' } }
  }
  const shareDir = resolveOpenCodeShareDir(ctx.dialectId, ctx.homeDir, ctx.env)
  return rewindOpenCodeLocalStore({
    shareDir,
    forkRef: ctx.forkRef,
    targetTurn: ctx.targetTurn,
    totalCompletedTurns: ctx.totalCompletedTurns,
    upToAt: ctx.upToAt,
  })
}

// ── 3. Claude-Compatible JSONL Stores (`qwen-code`, `codebuddy`, `qoder`, `claude-acp`) ──────────────────────────

function resolveClaudeCompatRoot(dialectId: string, homeDir: string, env: Record<string, string>): string | undefined {
  if (dialectId === 'qwen-code') return join(homeDir, '.qwen')
  if (dialectId === 'codebuddy') return join(homeDir, '.codebuddy')
  if (dialectId === 'qoder') return join(homeDir, '.qoder')
  if (dialectId === 'claude-acp') return env['CLAUDE_CONFIG_DIR']?.trim() || join(homeDir, '.claude')
  return undefined
}

function findJsonlBySessionId(projectsDir: string, sessionId: string): string | undefined {
  if (!existsSync(projectsDir)) return undefined
  let dirs: Dirent[]
  try { dirs = readdirSync(projectsDir, { withFileTypes: true }) } catch { return undefined }
  for (const d of dirs) {
    if (!d.isDirectory()) continue
    const candidate = join(projectsDir, d.name, `${sessionId}.jsonl`)
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

export function sliceClaudeCompatJsonlContent(
  body: string,
  forkRef: string,
  opts: {
    targetTurn?: number | undefined
    totalCompletedTurns?: number | undefined
    upToAt?: number | undefined
  },
): { rewritten: string; keptTurns: number; droppedTurns: number } | undefined {
  const lines = body.split(/\r?\n/u).filter((l) => l.trim().length > 0)
  if (lines.length === 0) return undefined

  let detectedSourceId: string | undefined
  const turnStarts: Array<{ lineIdx: number; startedAtMs?: number | undefined }> = []
  for (let i = 0; i < lines.length; i++) {
    let obj: unknown
    try { obj = JSON.parse(lines[i]!) } catch { continue }
    if (!isObj(obj)) continue
    const sid = str(obj['sessionId']) ?? str(obj['session_id'])
    if (sid && !detectedSourceId) detectedSourceId = sid
    if (obj['type'] === 'user' && obj['isMeta'] !== true && obj['isCompactSummary'] !== true && obj['isSidechain'] !== true) {
      const msg = isObj(obj['message']) ? obj['message'] : undefined
      const content = msg?.['content']
      const isToolResultOnly = Array.isArray(content) && content.length > 0 && content.every((b) => isObj(b) && b['type'] === 'tool_result')
      if (!isToolResultOnly) {
        turnStarts.push({ lineIdx: i, startedAtMs: parseTimestampMs(obj['timestamp']) })
      }
    }
  }
  if (turnStarts.length < 2) return undefined

  const cutTurnIdx = resolveHistoricalTurnCutIndex(turnStarts, opts)
  if (cutTurnIdx === undefined) return undefined

  // When lines carry a native Claude `sessionId`, prefer `rewriteClaudeTranscriptForFork` so parentUuid/metadata rules stay 100% aligned.
  if (detectedSourceId) {
    try {
      const res = rewriteClaudeTranscriptForFork(body, detectedSourceId, {
        forkRef,
        upToTurn: cutTurnIdx,
        totalCompletedTurns: turnStarts.length,
        ...(opts.upToAt !== undefined ? { upToAt: opts.upToAt } : {}),
        historicalCut: true,
        onlyCompletedTurns: true,
      })
      if (res.sliced && res.rewritten.trim()) {
        const keptLines = res.rewritten.trim().split('\n').length
        if (keptLines < lines.length) {
          return {
            rewritten: res.rewritten,
            keptTurns: cutTurnIdx,
            droppedTurns: turnStarts.length - cutTurnIdx,
          }
        }
      }
    } catch { /* fall through to direct Claude-compat JSONL slicer */ }
  }

  // Direct Claude-compat JSONL slicer (handles Qwen Code / CodeBuddy / Qoder files without per-line `sessionId`).
  const cutLineIdx = turnStarts[cutTurnIdx]!.lineIdx
  const kept: string[] = []
  for (let i = 0; i < cutLineIdx; i++) {
    const raw = lines[i]!
    try {
      const obj = JSON.parse(raw) as unknown
      if (isObj(obj)) {
        if (obj['type'] === 'summary' || obj['type'] === 'last-prompt') continue
        if (detectedSourceId && obj['sessionId'] === detectedSourceId) {
          kept.push(JSON.stringify({ ...obj, sessionId: forkRef }))
          continue
        }
      }
    } catch { /* preserve unparseable non-metadata lines before cut */ }
    kept.push(raw)
  }
  if (kept.length === 0 || kept.length >= lines.length) return undefined
  return {
    rewritten: `${kept.join('\n')}\n`,
    keptTurns: cutTurnIdx,
    droppedTurns: turnStarts.length - cutTurnIdx,
  }
}

export function rewindClaudeCompatJsonlFile(
  filePath: string,
  forkRef: string,
  opts: {
    targetTurn?: number | undefined
    totalCompletedTurns?: number | undefined
    upToAt?: number | undefined
  },
): AcpStoreRewindResult {
  if (!existsSync(filePath)) return { rewound: false, reason: 'jsonl_not_found' }
  try {
    const body = readFileSync(filePath, 'utf8')
    const sliced = sliceClaudeCompatJsonlContent(body, forkRef, opts)
    if (!sliced) return { rewound: false, reason: 'fork_point_unresolved' }
    writeFileAtomicSync(filePath, sliced.rewritten)
    return {
      rewound: true,
      store: 'claude-compat-jsonl',
      keptTurns: sliced.keptTurns,
      droppedTurns: sliced.droppedTurns,
    }
  } catch (err) {
    return { rewound: false, reason: err instanceof Error ? err.message : String(err) }
  }
}

async function rewindClaudeCompatSession(ctx: AcpStoreRewindContext): Promise<AcpStoreRewindResult> {
  if (ctx.remote) {
    const folder = ctx.dialectId === 'qwen-code'
      ? '.qwen'
      : ctx.dialectId === 'codebuddy'
        ? '.codebuddy'
        : ctx.dialectId === 'qoder'
          ? '.qoder'
          : '.claude'
    const readRes = await ctx.remote.exec({
      command: 'sh',
      args: [
        '-c',
        `root="$HOME/$1/projects"; found=$(find "$root" -maxdepth 2 -type f -name "$2.jsonl" 2>/dev/null | head -n 1); if [ -z "$found" ]; then exit 44; fi; printf '__AA_PATH__:%s\\n' "$found"; cat "$found"`,
        'aa-acp-rewind',
        folder,
        ctx.forkRef,
      ],
      env: ctx.env,
      timeoutMs: 15_000,
    })
    if (readRes.code === 44) return { rewound: false, reason: 'jsonl_not_found' }
    if (readRes.code !== 0) return { rewound: false, reason: readRes.stderr.trim() || `remote_exit_${String(readRes.code)}` }
    const nl = readRes.stdout.indexOf('\n')
    const head = nl >= 0 ? readRes.stdout.slice(0, nl).trim() : ''
    if (!head.startsWith('__AA_PATH__:')) return { rewound: false, reason: 'jsonl_not_found' }
    const remotePath = head.slice('__AA_PATH__:'.length).trim()
    const body = nl >= 0 ? readRes.stdout.slice(nl + 1) : ''
    const sliced = sliceClaudeCompatJsonlContent(body, ctx.forkRef, {
      targetTurn: ctx.targetTurn,
      totalCompletedTurns: ctx.totalCompletedTurns,
      upToAt: ctx.upToAt,
    })
    if (!sliced) return { rewound: false, reason: 'fork_point_unresolved' }
    const writeRes = await ctx.remote.exec({
      command: 'sh',
      args: [
        '-c',
        'umask 077; tmp="$1.rewind.tmp"; if cat > "$tmp" && chmod 600 "$tmp" && mv -f "$tmp" "$1"; then exit 0; else rm -f "$tmp"; exit 1; fi',
        'aa-acp-rewind-write',
        remotePath,
      ],
      env: ctx.env,
      stdin: sliced.rewritten,
      timeoutMs: 15_000,
    })
    if (writeRes.code !== 0) return { rewound: false, reason: writeRes.stderr.trim() || 'remote_write_failed' }
    return { rewound: true, store: 'claude-compat-jsonl', keptTurns: sliced.keptTurns, droppedTurns: sliced.droppedTurns }
  }
  const root = resolveClaudeCompatRoot(ctx.dialectId, ctx.homeDir, ctx.env)
  if (!root) return { rewound: false, reason: 'unsupported_dialect' }
  const filePath = findJsonlBySessionId(join(root, 'projects'), ctx.forkRef)
  if (!filePath) return { rewound: false, reason: 'jsonl_not_found' }
  return rewindClaudeCompatJsonlFile(filePath, ctx.forkRef, {
    targetTurn: ctx.targetTurn,
    totalCompletedTurns: ctx.totalCompletedTurns,
    upToAt: ctx.upToAt,
  })
}

// ── 4. Kimi Code (`kimi`) Session Directory (`context.jsonl` + `wire.jsonl`) Rewind ──────────────────────────────

function findKimiSessionDir(homeDir: string, forkRef: string): string | undefined {
  for (const root of [join(homeDir, '.kimi-code', 'sessions'), join(homeDir, '.kimi', 'sessions')]) {
    if (!existsSync(root)) continue
    const direct = join(root, forkRef)
    if (existsSync(direct)) return direct
    let entries: Dirent[]
    try { entries = readdirSync(root, { withFileTypes: true }) } catch { continue }
    for (const d of entries) {
      if (!d.isDirectory()) continue
      const nested = join(root, d.name, forkRef)
      if (existsSync(nested)) return nested
    }
  }
  return undefined
}

export function sliceRoleJsonlByTurns(
  body: string,
  opts: {
    targetTurn?: number | undefined
    totalCompletedTurns?: number | undefined
    upToAt?: number | undefined
    isTurnStart: (rec: Record<string, unknown>) => boolean
  },
): { rewritten: string; keptTurns: number; droppedTurns: number } | undefined {
  const rawLines = body.split(/\r?\n/u).filter((l) => l.trim().length > 0)
  const turnStarts: Array<{ lineIdx: number; startedAtMs?: number | undefined }> = []
  for (let i = 0; i < rawLines.length; i++) {
    let rec: unknown
    try { rec = JSON.parse(rawLines[i]!) } catch { continue }
    if (!isObj(rec)) continue
    if (opts.isTurnStart(rec)) {
      turnStarts.push({
        lineIdx: i,
        startedAtMs: parseTimestampMs(rec['timestamp'] ?? rec['created_at'] ?? rec['createdAt'] ?? rec['time']),
      })
    }
  }
  const cutTurnIdx = resolveHistoricalTurnCutIndex(turnStarts, opts)
  if (cutTurnIdx === undefined) return undefined
  const cutLine = turnStarts[cutTurnIdx]!.lineIdx
  const kept = rawLines.slice(0, cutLine)
  if (kept.length === 0) return undefined
  return {
    rewritten: `${kept.join('\n')}\n`,
    keptTurns: cutTurnIdx,
    droppedTurns: turnStarts.length - cutTurnIdx,
  }
}

function isKimiContextTurnStart(rec: Record<string, unknown>): boolean {
  const msg = isObj(rec['message']) ? rec['message'] : rec
  return str(msg['role']) === 'user'
}

function isKimiWireTurnStart(rec: Record<string, unknown>): boolean {
  const typ = str(rec['type']) ?? (isObj(rec['message']) ? str(rec['message']['type']) : undefined)
  if (typ === 'TurnBegin' || typ === 'turn_begin') return true
  return isKimiContextTurnStart(rec)
}

export function rewindKimiSessionDir(
  sessionDir: string,
  opts: {
    targetTurn?: number | undefined
    totalCompletedTurns?: number | undefined
    upToAt?: number | undefined
  },
): AcpStoreRewindResult {
  const ctxFile = join(sessionDir, 'context.jsonl')
  const wireFile = join(sessionDir, 'wire.jsonl')
  let rewoundAny: { keptTurns: number; droppedTurns: number } | undefined

  if (existsSync(ctxFile)) {
    const sliced = sliceRoleJsonlByTurns(readFileSync(ctxFile, 'utf8'), {
      ...opts,
      isTurnStart: isKimiContextTurnStart,
    })
    if (!sliced) return { rewound: false, reason: 'fork_point_unresolved' }
    writeFileAtomicSync(ctxFile, sliced.rewritten)
    rewoundAny = { keptTurns: sliced.keptTurns, droppedTurns: sliced.droppedTurns }
  }
  if (existsSync(wireFile)) {
    const sliced = sliceRoleJsonlByTurns(readFileSync(wireFile, 'utf8'), {
      ...opts,
      isTurnStart: isKimiWireTurnStart,
    })
    if (sliced) {
      writeFileAtomicSync(wireFile, sliced.rewritten)
      rewoundAny ??= { keptTurns: sliced.keptTurns, droppedTurns: sliced.droppedTurns }
    } else if (!rewoundAny) {
      return { rewound: false, reason: 'fork_point_unresolved' }
    }
  }
  if (!rewoundAny) return { rewound: false, reason: 'kimi_store_not_found' }
  return {
    rewound: true,
    store: 'kimi-jsonl',
    keptTurns: rewoundAny.keptTurns,
    droppedTurns: rewoundAny.droppedTurns,
  }
}

async function rewindKimiSession(ctx: AcpStoreRewindContext): Promise<AcpStoreRewindResult> {
  if (ctx.remote) return { rewound: false, reason: 'remote_kimi_unsupported' }
  const dir = findKimiSessionDir(ctx.homeDir, ctx.forkRef)
  if (!dir) return { rewound: false, reason: 'kimi_store_not_found' }
  return rewindKimiSessionDir(dir, {
    targetTurn: ctx.targetTurn,
    totalCompletedTurns: ctx.totalCompletedTurns,
    upToAt: ctx.upToAt,
  })
}

// ── 5. Oh My Pi (`omp`) Session Tree JSONL Rewind ────────────────────────────────────────────────────────────────

function findOmpSessionFile(homeDir: string, forkRef: string): string | undefined {
  const roots = [join(homeDir, '.omp', 'agent', 'sessions'), join(homeDir, '.pi', 'agent', 'sessions')]
  for (const root of roots) {
    if (!existsSync(root)) continue
    const stack: Array<{ dir: string; depth: number }> = [{ dir: root, depth: 0 }]
    while (stack.length > 0) {
      const cur = stack.pop()!
      if (cur.depth > 4) continue
      let entries: Dirent[]
      try { entries = readdirSync(cur.dir, { withFileTypes: true }) } catch { continue }
      for (const e of entries) {
        const full = join(cur.dir, e.name)
        if (e.isDirectory()) {
          stack.push({ dir: full, depth: cur.depth + 1 })
        } else if (e.isFile() && e.name.endsWith('.jsonl')) {
          if (e.name === `${forkRef}.jsonl` || e.name.endsWith(`_${forkRef}.jsonl`)) return full
        }
      }
    }
  }
  return undefined
}

export function rewindOmpSessionFile(
  filePath: string,
  opts: {
    targetTurn?: number | undefined
    totalCompletedTurns?: number | undefined
    upToAt?: number | undefined
  },
): AcpStoreRewindResult {
  if (!existsSync(filePath)) return { rewound: false, reason: 'omp_store_not_found' }
  try {
    const rawLines = readFileSync(filePath, 'utf8').split(/\r?\n/u).filter((l) => l.trim().length > 0)
    const parsed = rawLines.map((raw) => {
      try { const v = JSON.parse(raw) as unknown; return { raw, obj: isObj(v) ? v : null } } catch { return { raw, obj: null } }
    })
    const turnStarts: Array<{ lineIdx: number; startedAtMs?: number | undefined }> = []
    for (let i = 0; i < parsed.length; i++) {
      const obj = parsed[i]!.obj
      if (!obj) continue
      const msg = obj['type'] === 'message' && isObj(obj['message']) ? obj['message'] : obj
      if (str(msg['role']) === 'user') {
        turnStarts.push({
          lineIdx: i,
          startedAtMs: parseTimestampMs(obj['timestamp'] ?? msg['timestamp']),
        })
      }
    }
    const cutTurnIdx = resolveHistoricalTurnCutIndex(turnStarts, opts)
    if (cutTurnIdx === undefined) return { rewound: false, reason: 'fork_point_unresolved' }
    const cutLine = turnStarts[cutTurnIdx]!.lineIdx
    const keptSlice = parsed.slice(0, cutLine)
    const keptIds = new Set<string>()
    for (const item of keptSlice) {
      const id = item.obj ? str(item.obj['id']) : undefined
      if (id) keptIds.add(id)
    }
    const finalLines = keptSlice
      .filter((item) => {
        if (!item.obj || item.obj['type'] !== 'label') return true
        const targetId = str(item.obj['targetId'])
        return !targetId || keptIds.has(targetId)
      })
      .map((item) => item.raw)
    if (finalLines.length === 0) return { rewound: false, reason: 'empty_after_cut' }
    writeFileAtomicSync(filePath, `${finalLines.join('\n')}\n`)
    return {
      rewound: true,
      store: 'omp-jsonl',
      keptTurns: cutTurnIdx,
      droppedTurns: turnStarts.length - cutTurnIdx,
    }
  } catch (err) {
    return { rewound: false, reason: err instanceof Error ? err.message : String(err) }
  }
}

async function rewindOmpSession(ctx: AcpStoreRewindContext): Promise<AcpStoreRewindResult> {
  if (ctx.remote) return { rewound: false, reason: 'remote_omp_unsupported' }
  const file = findOmpSessionFile(ctx.homeDir, ctx.forkRef)
  if (!file) return { rewound: false, reason: 'omp_store_not_found' }
  return rewindOmpSessionFile(file, {
    targetTurn: ctx.targetTurn,
    totalCompletedTurns: ctx.totalCompletedTurns,
    upToAt: ctx.upToAt,
  })
}

// ── 6. Goose (`goose`) SQLite Store Rewind ───────────────────────────────────────────────────────────────────────

export function rewindGooseLocalDb(
  dbPath: string,
  forkRef: string,
  opts: {
    targetTurn?: number | undefined
    totalCompletedTurns?: number | undefined
    upToAt?: number | undefined
  },
): AcpStoreRewindResult {
  const DbCtor = getSyncSqlite()
  if (!DbCtor || !existsSync(dbPath)) return { rewound: false, reason: 'goose_db_not_found' }
  let db: SyncSqliteDb | undefined
  try {
    db = new DbCtor(dbPath)
    db.exec('PRAGMA busy_timeout = 5000')
    if (!sqliteHasTable(db, 'messages')) return { rewound: false, reason: 'missing_messages_table' }
    const cols = sqliteColumns(db, 'messages')
    const tsCol = cols.has('created_timestamp') ? 'created_timestamp' : cols.has('timestamp') ? 'timestamp' : undefined
    const orderBy = tsCol ? `${tsCol} ASC, id ASC` : 'id ASC'
    const rows = db
      .prepare(`SELECT id, role${tsCol ? `, ${tsCol} AS ts` : ''} FROM messages WHERE session_id = ? ORDER BY ${orderBy}`)
      .all(forkRef)
    if (rows.length === 0) return { rewound: false, reason: 'empty_messages' }
    const turnStarts: Array<{ rowId: number; startedAtMs?: number | undefined }> = []
    for (const r of rows) {
      if (String(r['role'] ?? '').toLowerCase() === 'user') {
        turnStarts.push({ rowId: Number(r['id']), startedAtMs: parseTimestampMs(r['ts']) })
      }
    }
    const cutTurnIdx = resolveHistoricalTurnCutIndex(turnStarts, opts)
    if (cutTurnIdx === undefined) return { rewound: false, reason: 'fork_point_unresolved' }
    const cutRowId = turnStarts[cutTurnIdx]!.rowId

    db.exec('BEGIN IMMEDIATE')
    try {
      db.prepare(`DELETE FROM messages WHERE session_id = ? AND id >= ?`).run(forkRef, cutRowId)
      if (sqliteHasTable(db, 'sessions')) {
        const sCols = sqliteColumns(db, 'sessions')
        if (sCols.has('message_count')) {
          const remaining = db.prepare(`SELECT COUNT(*) AS c FROM messages WHERE session_id = ?`).get(forkRef)
          db.prepare(`UPDATE sessions SET message_count = ? WHERE id = ?`).run(Number(remaining?.['c'] ?? 0), forkRef)
        }
      }
      db.exec('COMMIT')
    } catch (txErr) {
      try { db.exec('ROLLBACK') } catch { /* ignore */ }
      throw txErr
    }
    return {
      rewound: true,
      store: 'goose-sqlite',
      keptTurns: cutTurnIdx,
      droppedTurns: turnStarts.length - cutTurnIdx,
    }
  } catch (err) {
    return { rewound: false, reason: err instanceof Error ? err.message : String(err) }
  } finally {
    try { db?.close() } catch { /* ignore */ }
  }
}

async function rewindGooseSession(ctx: AcpStoreRewindContext): Promise<AcpStoreRewindResult> {
  if (ctx.remote) return { rewound: false, reason: 'remote_goose_unsupported' }
  const dbPath = join(ctx.homeDir, '.local', 'share', 'goose', 'sessions', 'sessions.db')
  return rewindGooseLocalDb(dbPath, ctx.forkRef, {
    targetTurn: ctx.targetTurn,
    totalCompletedTurns: ctx.totalCompletedTurns,
    upToAt: ctx.upToAt,
  })
}

// ── 7. Gemini CLI (`gemini`) JSON Store Rewind ───────────────────────────────────────────────────────────────────

function findGeminiSessionFile(homeDir: string, forkRef: string): string | undefined {
  const root = join(homeDir, '.gemini', 'tmp')
  if (!existsSync(root)) return undefined
  let projDirs: Dirent[]
  try { projDirs = readdirSync(root, { withFileTypes: true }) } catch { return undefined }
  for (const proj of projDirs) {
    if (!proj.isDirectory()) continue
    const chatsDir = join(root, proj.name, 'chats')
    if (!existsSync(chatsDir)) continue
    let files: string[]
    try { files = readdirSync(chatsDir).filter((f) => f.startsWith('session-') && f.endsWith('.json')) } catch { continue }
    for (const f of files) {
      const full = join(chatsDir, f)
      if (f === `session-${forkRef}.json`) return full
      try {
        const raw = JSON.parse(readFileSync(full, 'utf8')) as unknown
        if (isObj(raw) && str(raw['sessionId']) === forkRef) return full
      } catch { /* skip */ }
    }
  }
  return undefined
}

export function rewindGeminiSessionFile(
  filePath: string,
  opts: {
    targetTurn?: number | undefined
    totalCompletedTurns?: number | undefined
    upToAt?: number | undefined
  },
): AcpStoreRewindResult {
  if (!existsSync(filePath)) return { rewound: false, reason: 'gemini_store_not_found' }
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as unknown
    if (!isObj(raw) || !Array.isArray(raw['messages'])) return { rewound: false, reason: 'invalid_gemini_json' }
    const messages = raw['messages'] as unknown[]
    const turnStarts: Array<{ msgIdx: number; startedAtMs?: number | undefined }> = []
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i]
      if (!isObj(m)) continue
      if (m['type'] === 'user' || m['role'] === 'user') {
        turnStarts.push({ msgIdx: i, startedAtMs: parseTimestampMs(m['timestamp'] ?? m['createdAt']) })
      }
    }
    const cutTurnIdx = resolveHistoricalTurnCutIndex(turnStarts, opts)
    if (cutTurnIdx === undefined) return { rewound: false, reason: 'fork_point_unresolved' }
    const cutMsgIdx = turnStarts[cutTurnIdx]!.msgIdx
    const next = { ...raw, messages: messages.slice(0, cutMsgIdx) }
    writeFileAtomicSync(filePath, `${JSON.stringify(next, null, 2)}\n`)
    return {
      rewound: true,
      store: 'gemini-json',
      keptTurns: cutTurnIdx,
      droppedTurns: turnStarts.length - cutTurnIdx,
    }
  } catch (err) {
    return { rewound: false, reason: err instanceof Error ? err.message : String(err) }
  }
}

async function rewindGeminiSession(ctx: AcpStoreRewindContext): Promise<AcpStoreRewindResult> {
  if (ctx.remote) return { rewound: false, reason: 'remote_gemini_unsupported' }
  const file = findGeminiSessionFile(ctx.homeDir, ctx.forkRef)
  if (!file) return { rewound: false, reason: 'gemini_store_not_found' }
  return rewindGeminiSessionFile(file, {
    targetTurn: ctx.targetTurn,
    totalCompletedTurns: ctx.totalCompletedTurns,
    upToAt: ctx.upToAt,
  })
}

// ── 8. Hermes (`hermes`) SQLite Store Rewind ─────────────────────────────────────────────────────────────────────

export function rewindHermesLocalDb(
  dbPath: string,
  forkRef: string,
  opts: {
    targetTurn?: number | undefined
    totalCompletedTurns?: number | undefined
    upToAt?: number | undefined
  },
): AcpStoreRewindResult {
  const DbCtor = getSyncSqlite()
  if (!DbCtor || !existsSync(dbPath)) return { rewound: false, reason: 'hermes_db_not_found' }
  let db: SyncSqliteDb | undefined
  try {
    db = new DbCtor(dbPath)
    db.exec('PRAGMA busy_timeout = 5000')
    if (!sqliteHasTable(db, 'messages')) return { rewound: false, reason: 'missing_messages_table' }
    const cols = sqliteColumns(db, 'messages')
    const idCol = cols.has('id') ? 'id' : 'rowid'
    const tsCol = cols.has('timestamp') ? 'timestamp' : cols.has('created_at') ? 'created_at' : undefined
    const rows = db
      .prepare(`SELECT ${idCol} AS rid, role${tsCol ? `, ${tsCol} AS ts` : ''} FROM messages WHERE session_id = ? ORDER BY ${idCol} ASC`)
      .all(forkRef)
    if (rows.length === 0) return { rewound: false, reason: 'empty_messages' }
    const turnStarts: Array<{ rowId: number; startedAtMs?: number | undefined }> = []
    for (const r of rows) {
      if (String(r['role'] ?? '').toLowerCase() === 'user') {
        turnStarts.push({ rowId: Number(r['rid']), startedAtMs: parseTimestampMs(r['ts']) })
      }
    }
    const cutTurnIdx = resolveHistoricalTurnCutIndex(turnStarts, opts)
    if (cutTurnIdx === undefined) return { rewound: false, reason: 'fork_point_unresolved' }
    const cutRowId = turnStarts[cutTurnIdx]!.rowId

    db.exec('BEGIN IMMEDIATE')
    try {
      db.prepare(`DELETE FROM messages WHERE session_id = ? AND ${idCol} >= ?`).run(forkRef, cutRowId)
      db.exec('COMMIT')
    } catch (txErr) {
      try { db.exec('ROLLBACK') } catch { /* ignore */ }
      throw txErr
    }
    return {
      rewound: true,
      store: 'hermes-sqlite',
      keptTurns: cutTurnIdx,
      droppedTurns: turnStarts.length - cutTurnIdx,
    }
  } catch (err) {
    return { rewound: false, reason: err instanceof Error ? err.message : String(err) }
  } finally {
    try { db?.close() } catch { /* ignore */ }
  }
}

async function rewindHermesSession(ctx: AcpStoreRewindContext): Promise<AcpStoreRewindResult> {
  if (ctx.remote) return { rewound: false, reason: 'remote_hermes_unsupported' }
  const hermesHome = ctx.env['HERMES_HOME']?.trim() || join(ctx.homeDir, '.hermes')
  return rewindHermesLocalDb(join(hermesHome, 'state.db'), ctx.forkRef, {
    targetTurn: ctx.targetTurn,
    totalCompletedTurns: ctx.totalCompletedTurns,
    upToAt: ctx.upToAt,
  })
}

// ── Top-Level Dispatcher & Fail-Closed Orphan Cleanup ────────────────────────────────────────────────────────────

export async function rewindAcpForkedSession(ctx: AcpStoreRewindContext): Promise<AcpStoreRewindResult> {
  if (!isSafeSessionRef(ctx.forkRef)) {
    return { rewound: false, reason: 'invalid_fork_ref' }
  }
  switch (ctx.dialectId) {
    case 'antigravity':
      return rewindAntigravitySession(ctx)
    case 'opencode':
    case 'opencode2':
    case 'kilo':
    case 'mimo':
      return rewindOpenCodeSession(ctx)
    case 'qwen-code':
    case 'codebuddy':
    case 'qoder':
    case 'claude-acp':
      return rewindClaudeCompatSession(ctx)
    case 'kimi':
      return rewindKimiSession(ctx)
    case 'omp':
      return rewindOmpSession(ctx)
    case 'goose':
      return rewindGooseSession(ctx)
    case 'gemini':
      return rewindGeminiSession(ctx)
    case 'hermes':
      return rewindHermesSession(ctx)
    default:
      return { rewound: false, reason: 'unsupported_dialect' }
  }
}

/**
 * Best-effort cleanup of an orphan un-truncated fork created during a failed historical fork+rewind attempt.
 * Never touches `sourceRef`.
 */
export async function cleanupAcpForkedSession(
  ctx: Pick<AcpStoreRewindContext, 'dialectId' | 'forkRef' | 'homeDir' | 'env' | 'antigravityAppDataDir' | 'remote'>,
): Promise<void> {
  if (!isSafeSessionRef(ctx.forkRef)) return
  if (ctx.remote) {
    if (ctx.dialectId === 'antigravity') {
      const dir = ctx.antigravityAppDataDir ?? ctx.env['AGY_APP_DATA_DIR']?.trim() ?? ''
      const dirs = [...new Set([dir, 'antigravity', 'antigravity-cli'].filter((d) => d && /^[A-Za-z0-9._-]+$/u.test(d)))]
      const cmds = dirs.map((d) => {
        const base = `"$HOME/.gemini/${d}"`
        const files = AGY_DB_SUFFIXES.map((s) => `${base}/conversations/${ctx.forkRef}${s}`).join(' ')
        return `rm -rf ${files} ${base}/brain/${ctx.forkRef} ${base}/annotations/${ctx.forkRef}.pbtxt`
      })
      if (cmds.length > 0) {
        await ctx.remote.exec({ command: 'sh', args: ['-c', cmds.join('; ')], env: ctx.env, timeoutMs: 10_000 }).catch(() => undefined)
      }
    }
    return
  }

  try {
    if (ctx.dialectId === 'antigravity') {
      const DbCtor = getSyncSqlite()
      for (const storeDir of resolveAntigravityStoreDirs(ctx)) {
        const base = join(storeDir, 'conversations', ctx.forkRef)
        if (!existsSync(`${base}.db`)) continue
        for (const suf of AGY_DB_SUFFIXES) {
          try { rmSync(`${base}${suf}`, { force: true }) } catch { /* ignore */ }
        }
        try { rmSync(join(storeDir, 'brain', ctx.forkRef), { recursive: true, force: true }) } catch { /* ignore */ }
        try { rmSync(join(storeDir, 'annotations', `${ctx.forkRef}.pbtxt`), { force: true }) } catch { /* ignore */ }
        const sumPath = join(storeDir, 'conversation_summaries.db')
        if (DbCtor && existsSync(sumPath)) {
          let sdb: SyncSqliteDb | undefined
          try {
            sdb = new DbCtor(sumPath)
            sdb.exec('PRAGMA busy_timeout = 3000')
            if (sqliteHasTable(sdb, 'conversation_summaries')) {
              sdb.prepare(`DELETE FROM conversation_summaries WHERE conversation_id = ?`).run(ctx.forkRef)
            }
          } catch { /* ignore */ } finally {
            try { sdb?.close() } catch { /* ignore */ }
          }
        }
      }
      return
    }
    if (ctx.dialectId === 'qwen-code' || ctx.dialectId === 'codebuddy' || ctx.dialectId === 'qoder' || ctx.dialectId === 'claude-acp') {
      const root = resolveClaudeCompatRoot(ctx.dialectId, ctx.homeDir, ctx.env)
      const fp = root ? findJsonlBySessionId(join(root, 'projects'), ctx.forkRef) : undefined
      if (fp) rmSync(fp, { force: true })
      return
    }
    if (ctx.dialectId === 'kimi') {
      const dir = findKimiSessionDir(ctx.homeDir, ctx.forkRef)
      if (dir) rmSync(dir, { recursive: true, force: true })
      return
    }
    if (ctx.dialectId === 'omp') {
      const fp = findOmpSessionFile(ctx.homeDir, ctx.forkRef)
      if (fp) rmSync(fp, { force: true })
      return
    }
    if (ctx.dialectId === 'gemini') {
      const fp = findGeminiSessionFile(ctx.homeDir, ctx.forkRef)
      if (fp) rmSync(fp, { force: true })
      return
    }
    if (ctx.dialectId === 'opencode' || ctx.dialectId === 'opencode2' || ctx.dialectId === 'kilo' || ctx.dialectId === 'mimo') {
      const shareDir = resolveOpenCodeShareDir(ctx.dialectId, ctx.homeDir, ctx.env)
      const DbCtor = getSyncSqlite()
      for (const dbName of ['opencode.db', 'kilo.db']) {
        const dbPath = join(shareDir, dbName)
        if (!DbCtor || !existsSync(dbPath)) continue
        let db: SyncSqliteDb | undefined
        try {
          db = new DbCtor(dbPath)
          db.exec('PRAGMA busy_timeout = 3000')
          if (sqliteHasTable(db, 'part')) db.prepare(`DELETE FROM part WHERE session_id = ?`).run(ctx.forkRef)
          if (sqliteHasTable(db, 'message')) db.prepare(`DELETE FROM message WHERE session_id = ?`).run(ctx.forkRef)
          for (const t of ['session_v2', 'session']) {
            if (sqliteHasTable(db, t)) db.prepare(`DELETE FROM ${t} WHERE id = ?`).run(ctx.forkRef)
          }
        } catch { /* ignore */ } finally {
          try { db?.close() } catch { /* ignore */ }
        }
      }
      rmSync(join(shareDir, 'storage', 'message', ctx.forkRef), { recursive: true, force: true })
      return
    }
    if (ctx.dialectId === 'goose') {
      const dbPath = join(ctx.homeDir, '.local', 'share', 'goose', 'sessions', 'sessions.db')
      const DbCtor = getSyncSqlite()
      if (DbCtor && existsSync(dbPath)) {
        let db: SyncSqliteDb | undefined
        try {
          db = new DbCtor(dbPath)
          db.exec('PRAGMA busy_timeout = 3000')
          if (sqliteHasTable(db, 'messages')) db.prepare(`DELETE FROM messages WHERE session_id = ?`).run(ctx.forkRef)
          if (sqliteHasTable(db, 'sessions')) db.prepare(`DELETE FROM sessions WHERE id = ?`).run(ctx.forkRef)
        } catch { /* ignore */ } finally {
          try { db?.close() } catch { /* ignore */ }
        }
      }
      return
    }
    if (ctx.dialectId === 'hermes') {
      const hermesHome = ctx.env['HERMES_HOME']?.trim() || join(ctx.homeDir, '.hermes')
      const dbPath = join(hermesHome, 'state.db')
      const DbCtor = getSyncSqlite()
      if (DbCtor && existsSync(dbPath)) {
        let db: SyncSqliteDb | undefined
        try {
          db = new DbCtor(dbPath)
          db.exec('PRAGMA busy_timeout = 3000')
          if (sqliteHasTable(db, 'messages')) db.prepare(`DELETE FROM messages WHERE session_id = ?`).run(ctx.forkRef)
          if (sqliteHasTable(db, 'sessions')) db.prepare(`DELETE FROM sessions WHERE id = ?`).run(ctx.forkRef)
        } catch { /* ignore */ } finally {
          try { db?.close() } catch { /* ignore */ }
        }
      }
    }
  } catch { /* best-effort cleanup */ }
}
