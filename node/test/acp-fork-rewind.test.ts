/**
 * Unit and end-to-end tests for ACP historical middle-node forking:
 *  - Pure store rewinders & orphan cleanup (`acp-fork-rewind.ts`) across Antigravity, OpenCode (SQLite + JSON),
 *    Claude-compat JSONL (Qwen/CodeBuddy/Qoder/Claude-ACP), Kimi, Oh My Pi, Goose, Gemini CLI, and Hermes.
 *  - End-to-end ACP adapter orchestration (`acp.ts`) covering all 4 strategies:
 *    1. Standard ACP `cursor_update` + `session/fork { cursorId }` (live, mid-turn, and resumed)
 *    2a. JetBrains AIR `_meta.jetbrains.air.fork` (Antigravity >= 1.5.28, claude-acp, codex-acp)
 *    2b. Mistral Vibe `session/fork { messageId }`
 *    2c. Goose `_meta.conversationBefore` + SQLite fallback on same-second tie
 *    3. ACP protocol `session/fork` -> `session/load` -> `session/rewind` (and `_session/rewind` fallback + fail-closed cleanup)
 *    4. Isolated helper `session/fork` + atomic store rewind (Antigravity <= 1.5.27 cache isolation, OpenCode, Qwen Code, fail-closed cleanup)
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import type { SessionEventDraft } from '@anywhereai/protocol'
import { createAcpAdapter } from '../src/adapters/acp.ts'
import { getAcpAgentSpec } from '../src/adapters/acp-dialects.ts'
import {
  cleanupAcpForkedSession,
  resolveHistoricalTurnCutIndex,
  rewindAntigravityLocalDb,
  rewindClaudeCompatJsonlFile,
  rewindGeminiSessionFile,
  rewindGooseLocalDb,
  rewindHermesLocalDb,
  rewindKimiSessionDir,
  rewindOmpSessionFile,
  rewindOpenCodeLocalStore,
} from '../src/adapters/acp-fork-rewind.ts'

const require = createRequire(import.meta.url)

function openSqlite(path: string): any {
  const mod = require('node:sqlite') as { DatabaseSync: new (p: string) => any }
  return new mod.DatabaseSync(path)
}

function waitFor(cond: () => boolean, timeoutMs = 10_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs
    const tick = () => {
      if (cond()) resolve()
      else if (Date.now() > deadline) reject(new Error('timeout waiting for condition'))
      else setTimeout(tick, 15)
    }
    tick()
  })
}

// ── Pure Store Rewinder Unit Tests ───────────────────────────────────────────

test('resolveHistoricalTurnCutIndex handles exact ordinals, timestamps, and fail-closed bounds', () => {
  const turns = [
    { startedAtMs: 1_700_000_000_000 },
    { startedAtMs: 1_700_000_010_000 },
    { startedAtMs: 1_700_000_020_000 },
  ]
  assert.equal(resolveHistoricalTurnCutIndex(turns, { targetTurn: 1, totalCompletedTurns: 3 }), 1)
  assert.equal(resolveHistoricalTurnCutIndex(turns, { targetTurn: 2, totalCompletedTurns: 3 }), 2)
  // Cutting at latest turn is not a historical drop (nothing after Turn 3)
  assert.equal(resolveHistoricalTurnCutIndex(turns, { targetTurn: 3, totalCompletedTurns: 3 }), undefined)
  // Timestamp matching when totalCompletedTurns omitted
  assert.equal(resolveHistoricalTurnCutIndex(turns, { upToAt: 1_700_000_005_000 }), 1)
  assert.equal(resolveHistoricalTurnCutIndex(turns, { upToAt: 1_700_000_015_000 }), 2)
  // Out-of-bounds fails closed
  assert.equal(resolveHistoricalTurnCutIndex(turns, { targetTurn: 0, totalCompletedTurns: 3 }), undefined)
  assert.equal(resolveHistoricalTurnCutIndex(turns, { targetTurn: 5, totalCompletedTurns: 5 }), undefined)
})

test('rewindAntigravityLocalDb truncates steps, executor_metadata, gen_metadata, aux tables, summaries, and transcript (collapsing mid-turn steers)', async () => {
  const storeDir = realpathSync(mkdtempSync(join(tmpdir(), 'aa-agy-rewind-')))
  try {
    mkdirSync(join(storeDir, 'conversations'), { recursive: true })
    const forkId = 'fork-agy-1'
    const dbPath = join(storeDir, 'conversations', `${forkId}.db`)
    const sumPath = join(storeDir, 'conversation_summaries.db')
    const brainDir = join(storeDir, 'brain', forkId, '.system_generated', 'logs')
    mkdirSync(brainDir, { recursive: true })

    const inv1 = '11111111-1111-4111-8111-111111111111'
    const inv2 = '22222222-2222-4222-8222-222222222222'
    const inv3 = '33333333-3333-4333-8333-333333333333'

    const db = openSqlite(dbPath)
    db.exec(`
      CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB);
      CREATE TABLE executor_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);
      CREATE TABLE parent_references (idx INTEGER PRIMARY KEY, ref TEXT);
      CREATE TABLE battle_mode_infos (idx INTEGER PRIMARY KEY, info TEXT);
    `)
    const insStep = db.prepare(`INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)`)
    // Turn 1: user input (0), planner response (1), tool step (2), mid-turn steer sharing inv1 (3), planner response (4)
    insStep.run(0, 14, 3, Buffer.from(`user-turn-1 ${inv1}`))
    insStep.run(1, 15, 3, Buffer.from(`planner-1a ${inv1}`))
    insStep.run(2, 21, 3, Buffer.from(`tool-1 ${inv1}`))
    insStep.run(3, 14, 3, Buffer.from(`steer-in-turn-1 ${inv1}`))
    insStep.run(4, 15, 3, Buffer.from(`planner-1b ${inv1}`))
    // Turn 2: user input (5), planner response (6)
    insStep.run(5, 14, 3, Buffer.from(`user-turn-2 ${inv2}`))
    insStep.run(6, 15, 3, Buffer.from(`planner-2 ${inv2}`))
    // Turn 3: user input (7), planner response (8)
    insStep.run(7, 14, 3, Buffer.from(`user-turn-3 ${inv3}`))
    insStep.run(8, 15, 3, Buffer.from(`planner-3 ${inv3}`))

    const insExec = db.prepare(`INSERT INTO executor_metadata (idx, data) VALUES (?, ?)`)
    insExec.run(0, Buffer.from(`exec-${inv1}`))
    insExec.run(1, Buffer.from(`exec-${inv2}`))
    insExec.run(2, Buffer.from(`exec-${inv3}`))

    const insGen = db.prepare(`INSERT INTO gen_metadata (idx, data) VALUES (?, ?)`)
    insGen.run(0, Buffer.from(`gen-1a ${inv1}`))
    insGen.run(1, Buffer.from(`gen-1b ${inv1}`))
    insGen.run(2, Buffer.from(`gen-2 ${inv2}`))
    insGen.run(3, Buffer.from(`gen-3 ${inv3}`))

    db.prepare(`INSERT INTO parent_references (idx, ref) VALUES (?, ?)`).run(2, 'p1')
    db.prepare(`INSERT INTO parent_references (idx, ref) VALUES (?, ?)`).run(6, 'p2')
    db.prepare(`INSERT INTO battle_mode_infos (idx, info) VALUES (?, ?)`).run(1, 'b1')
    db.prepare(`INSERT INTO battle_mode_infos (idx, info) VALUES (?, ?)`).run(7, 'b3')
    db.close()

    const sumDb = openSqlite(sumPath)
    sumDb.exec(`CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, step_count INTEGER)`)
    sumDb.prepare(`INSERT INTO conversation_summaries (conversation_id, step_count) VALUES (?, ?)`).run(forkId, 9)
    sumDb.close()

    writeFileSync(join(brainDir, 'transcript.jsonl'), [
      JSON.stringify({ stepIndex: 0, type: 'USER_INPUT', timestamp: '2026-12-01T10:00:00Z' }),
      JSON.stringify({ stepIndex: 4, type: 'PLANNER_RESPONSE', timestamp: '2026-12-01T10:00:02Z' }),
      JSON.stringify({ stepIndex: 5, type: 'USER_INPUT', timestamp: '2026-12-01T10:00:10Z' }),
      JSON.stringify({ stepIndex: 7, type: 'USER_INPUT', timestamp: '2026-12-01T10:00:20Z' }),
    ].join('\n') + '\n', 'utf8')

    // Rewind to Turn 1 (keep steps 0..4, drop 5..8)
    const res = rewindAntigravityLocalDb({
      storeDir,
      forkRef: forkId,
      targetTurn: 1,
      totalCompletedTurns: 3,
    })
    assert.equal(res.rewound, true)
    assert.equal(res.keptTurns, 1)
    assert.equal(res.droppedTurns, 2)

    const checkDb = openSqlite(dbPath)
    const stepIds = checkDb.prepare(`SELECT idx FROM steps ORDER BY idx ASC`).all().map((r: any) => Number(r.idx))
    assert.deepEqual(stepIds, [0, 1, 2, 3, 4], 'mid-turn steer (idx 3) and second planner (idx 4) stay in Turn 1')
    const execIds = checkDb.prepare(`SELECT idx FROM executor_metadata ORDER BY idx ASC`).all().map((r: any) => Number(r.idx))
    assert.deepEqual(execIds, [0])
    const genIds = checkDb.prepare(`SELECT idx FROM gen_metadata ORDER BY idx ASC`).all().map((r: any) => Number(r.idx))
    assert.deepEqual(genIds, [0, 1], 'both Turn 1 gen_metadata rows preserved, Turn 2/3 removed')
    assert.equal(checkDb.prepare(`SELECT COUNT(*) AS c FROM parent_references`).get().c, 1)
    assert.equal(checkDb.prepare(`SELECT COUNT(*) AS c FROM battle_mode_infos`).get().c, 1)
    checkDb.close()

    const checkSum = openSqlite(sumPath)
    assert.equal(checkSum.prepare(`SELECT step_count FROM conversation_summaries WHERE conversation_id = ?`).get(forkId).step_count, 5)
    checkSum.close()

    const keptLines = readFileSync(join(brainDir, 'transcript.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    assert.deepEqual(keptLines.map((l: any) => l.stepIndex), [0, 4])

    // Cleanup removes DB, brain dir, and summary row
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'aa-agy-clean-')))
    try {
      const appDir = join(home, '.gemini', 'antigravity-test')
      mkdirSync(join(appDir, 'conversations'), { recursive: true })
      mkdirSync(join(appDir, 'brain', 'orphan-1'), { recursive: true })
      writeFileSync(join(appDir, 'conversations', 'orphan-1.db'), 'x')
      const sdb = openSqlite(join(appDir, 'conversation_summaries.db'))
      sdb.exec(`CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, step_count INTEGER)`)
      sdb.prepare(`INSERT INTO conversation_summaries VALUES ('orphan-1', 2), ('keep-1', 4)`).run()
      sdb.close()

      await cleanupAcpForkedSession({
        dialectId: 'antigravity',
        forkRef: 'orphan-1',
        homeDir: home,
        env: { HOME: home },
        antigravityAppDataDir: 'antigravity-test',
      })
      assert.equal(existsSync(join(appDir, 'conversations', 'orphan-1.db')), false)
      assert.equal(existsSync(join(appDir, 'brain', 'orphan-1')), false)
      const verify = openSqlite(join(appDir, 'conversation_summaries.db'))
      const rows = verify.prepare(`SELECT conversation_id FROM conversation_summaries`).all().map((r: any) => r.conversation_id)
      verify.close()
      assert.deepEqual(rows, ['keep-1'])
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  } finally {
    rmSync(storeDir, { recursive: true, force: true })
  }
})

test('rewindOpenCodeLocalStore truncates both SQLite (opencode.db) and legacy JSON stores without affecting other sessions', () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'aa-opencode-rewind-')))
  try {
    // 1) SQLite store
    const dataDir = join(home, '.local', 'share', 'opencode')
    mkdirSync(dataDir, { recursive: true })
    const dbPath = join(dataDir, 'opencode.db')
    const db = openSqlite(dbPath)
    db.exec(`
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
      CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, data TEXT);
    `)
    const insM = db.prepare(`INSERT INTO message VALUES (?, ?, ?, ?)`)
    const insP = db.prepare(`INSERT INTO part VALUES (?, ?, ?)`)
    insM.run('m1', 'ses-fork', 1000, JSON.stringify({ role: 'user' }))
    insM.run('m2', 'ses-fork', 1001, JSON.stringify({ role: 'assistant' }))
    insM.run('m3', 'ses-fork', 2000, JSON.stringify({ role: 'user' }))
    insM.run('m4', 'ses-fork', 2001, JSON.stringify({ role: 'assistant' }))
    insM.run('m5', 'ses-fork', 3000, JSON.stringify({ role: 'user' }))
    insM.run('m6', 'ses-fork', 3001, JSON.stringify({ role: 'assistant' }))
    insM.run('other-1', 'ses-other', 1000, JSON.stringify({ role: 'user' }))
    for (const id of ['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'other-1']) {
      insP.run(`p-${id}`, id, JSON.stringify({ text: id }))
    }
    db.close()

    const r1 = rewindOpenCodeLocalStore({
      shareDir: dataDir,
      forkRef: 'ses-fork',
      targetTurn: 1,
      totalCompletedTurns: 3,
    })
    assert.equal(r1.rewound, true)
    assert.equal(r1.store, 'opencode-sqlite')
    const check = openSqlite(dbPath)
    assert.deepEqual(
      check.prepare(`SELECT id FROM message WHERE session_id = 'ses-fork' ORDER BY time_created ASC`).all().map((r: any) => r.id),
      ['m1', 'm2'],
    )
    assert.deepEqual(
      check.prepare(`SELECT id FROM part ORDER BY id ASC`).all().map((r: any) => r.id),
      ['p-m1', 'p-m2', 'p-other-1'],
    )
    check.close()

    // 2) Legacy JSON store (e.g. kilo without sqlite)
    const kiloMsgDir = join(home, '.local', 'share', 'kilo', 'storage', 'message', 'ses-json')
    const kiloPartDir = join(home, '.local', 'share', 'kilo', 'storage', 'part')
    mkdirSync(kiloMsgDir, { recursive: true })
    for (const [id, role, created] of [
      ['jm1', 'user', 1000],
      ['jm2', 'assistant', 1001],
      ['jm3', 'user', 2000],
      ['jm4', 'assistant', 2001],
    ] as const) {
      writeFileSync(join(kiloMsgDir, `${id}.json`), JSON.stringify({ id, role, time: { created } }))
      mkdirSync(join(kiloPartDir, id), { recursive: true })
      writeFileSync(join(kiloPartDir, id, 'p.json'), JSON.stringify({ text: id }))
    }
    const r2 = rewindOpenCodeLocalStore({
      shareDir: join(home, '.local', 'share', 'kilo'),
      forkRef: 'ses-json',
      targetTurn: 1,
      totalCompletedTurns: 2,
    })
    assert.equal(r2.rewound, true)
    assert.equal(r2.store, 'opencode-json')
    assert.equal(existsSync(join(kiloMsgDir, 'jm1.json')), true)
    assert.equal(existsSync(join(kiloMsgDir, 'jm2.json')), true)
    assert.equal(existsSync(join(kiloMsgDir, 'jm3.json')), false)
    assert.equal(existsSync(join(kiloPartDir, 'jm3')), false)
    assert.equal(existsSync(join(kiloPartDir, 'jm1')), true)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('Claude-compat JSONL, Kimi, Oh My Pi, Goose, Gemini CLI, and Hermes local rewinders truncate cleanly', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aa-dialects-rewind-')))
  try {
    // 1) Claude-compat JSONL (qwen-code / codebuddy / qoder / claude-acp)
    const qwenFile = join(dir, 'qwen.jsonl')
    writeFileSync(qwenFile, [
      JSON.stringify({ type: 'summary', summary: 'Should be stripped' }),
      JSON.stringify({ type: 'user', uuid: 'u1', timestamp: '2026-12-01T10:00:00Z', message: { role: 'user', content: 'ALPHA' } }),
      JSON.stringify({ type: 'assistant', uuid: 'a1', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tc1' }] } }),
      JSON.stringify({ type: 'user', uuid: 'tr1', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tc1', content: 'ok' }] } }),
      JSON.stringify({ type: 'assistant', uuid: 'a1b', message: { role: 'assistant', content: [{ type: 'text', text: 'Done 1' }] } }),
      JSON.stringify({ type: 'user', uuid: 'u2', timestamp: '2026-12-01T10:01:00Z', message: { role: 'user', content: 'BETA' } }),
      JSON.stringify({ type: 'assistant', uuid: 'a2', message: { role: 'assistant', content: [{ type: 'text', text: 'Done 2' }] } }),
      JSON.stringify({ type: 'last-prompt', lastPrompt: 'BETA' }),
    ].join('\n') + '\n')
    const rq = rewindClaudeCompatJsonlFile(qwenFile, 'qwen-fork', { targetTurn: 1, totalCompletedTurns: 2 })
    assert.equal(rq.rewound, true)
    const qBody = readFileSync(qwenFile, 'utf8')
    assert.match(qBody, /Done 1/)
    assert.doesNotMatch(qBody, /BETA|summary|last-prompt/)

    // 2) Kimi session dir (context.jsonl + wire.jsonl)
    const kimiDir = join(dir, 'kimi-ses')
    mkdirSync(kimiDir, { recursive: true })
    writeFileSync(join(kimiDir, 'context.jsonl'), [
      JSON.stringify({ role: 'system', content: 'sys' }),
      JSON.stringify({ role: 'user', content: 'Turn 1 ALPHA' }),
      JSON.stringify({ role: 'assistant', content: 'Reply 1' }),
      JSON.stringify({ role: 'user', content: 'Turn 2 BETA' }),
      JSON.stringify({ role: 'assistant', content: 'Reply 2' }),
    ].join('\n') + '\n')
    writeFileSync(join(kimiDir, 'wire.jsonl'), [
      JSON.stringify({ type: 'metadata', protocol_version: '1.3' }),
      JSON.stringify({ timestamp: 1700000000, message: { type: 'TurnBegin', payload: { user_input: 'Turn 1' } } }),
      JSON.stringify({ timestamp: 1700000001, message: { type: 'TurnEnd', payload: {} } }),
      JSON.stringify({ timestamp: 1700000010, message: { type: 'TurnBegin', payload: { user_input: 'Turn 2' } } }),
      JSON.stringify({ timestamp: 1700000011, message: { type: 'TurnEnd', payload: {} } }),
    ].join('\n') + '\n')
    const rk = rewindKimiSessionDir(kimiDir, { targetTurn: 1, totalCompletedTurns: 2 })
    assert.equal(rk.rewound, true)
    assert.doesNotMatch(readFileSync(join(kimiDir, 'context.jsonl'), 'utf8'), /BETA|Reply 2/)
    assert.match(readFileSync(join(kimiDir, 'context.jsonl'), 'utf8'), /Reply 1/)
    assert.doesNotMatch(readFileSync(join(kimiDir, 'wire.jsonl'), 'utf8'), /Turn 2/)
    assert.match(readFileSync(join(kimiDir, 'wire.jsonl'), 'utf8'), /metadata/)

    // 3) Oh My Pi JSONL (prunes dangling labels)
    const ompFile = join(dir, 'omp.jsonl')
    writeFileSync(ompFile, [
      JSON.stringify({ type: 'session', version: 3, id: 'omp-1' }),
      JSON.stringify({ type: 'message', id: 'm1', timestamp: '2026-12-01T10:00:00Z', message: { role: 'user', content: 'ALPHA' } }),
      JSON.stringify({ type: 'message', id: 'm2', parentId: 'm1', message: { role: 'assistant', content: 'R1' } }),
      JSON.stringify({ type: 'label', targetId: 'm2', label: 'keep-me' }),
      JSON.stringify({ type: 'label', targetId: 'm4', label: 'dangling-drop-me' }),
      JSON.stringify({ type: 'message', id: 'm3', parentId: 'm2', timestamp: '2026-12-01T10:01:00Z', message: { role: 'user', content: 'BETA' } }),
      JSON.stringify({ type: 'message', id: 'm4', parentId: 'm3', message: { role: 'assistant', content: 'R2' } }),
      JSON.stringify({ type: 'label', targetId: 'm4', label: 'drop-me' }),
    ].join('\n') + '\n')
    const ro = rewindOmpSessionFile(ompFile, { targetTurn: 1, totalCompletedTurns: 2 })
    assert.equal(ro.rewound, true)
    const oBody = readFileSync(ompFile, 'utf8')
    assert.match(oBody, /keep-me/)
    assert.doesNotMatch(oBody, /BETA|drop-me|dangling-drop-me/)

    // 4) Goose SQLite
    const gooseDb = join(dir, 'goose.db')
    const gdb = openSqlite(gooseDb)
    gdb.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, message_count INTEGER);
      CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, created_timestamp INTEGER, content_json TEXT);
    `)
    gdb.prepare(`INSERT INTO sessions VALUES ('g-fork', 4), ('g-other', 2)`).run()
    const insG = gdb.prepare(`INSERT INTO messages (session_id, role, created_timestamp, content_json) VALUES (?, ?, ?, ?)`)
    insG.run('g-fork', 'user', 1700000000, '"ALPHA"')
    insG.run('g-fork', 'assistant', 1700000001, '"R1"')
    insG.run('g-fork', 'user', 1700000010, '"BETA"')
    insG.run('g-fork', 'assistant', 1700000011, '"R2"')
    insG.run('g-other', 'user', 1700000000, '"OTHER"')
    gdb.close()
    const rg = rewindGooseLocalDb(gooseDb, 'g-fork', { targetTurn: 1, totalCompletedTurns: 2 })
    assert.equal(rg.rewound, true)
    const gdb2 = openSqlite(gooseDb)
    assert.equal(gdb2.prepare(`SELECT COUNT(*) AS c FROM messages WHERE session_id = 'g-fork'`).get().c, 2)
    assert.equal(gdb2.prepare(`SELECT message_count FROM sessions WHERE id = 'g-fork'`).get().message_count, 2)
    assert.equal(gdb2.prepare(`SELECT COUNT(*) AS c FROM messages WHERE session_id = 'g-other'`).get().c, 1)
    gdb2.close()

    // 5) Gemini CLI JSON
    const geminiFile = join(dir, 'session-gem.json')
    writeFileSync(geminiFile, JSON.stringify({
      sessionId: 'gem-1',
      messages: [
        { type: 'user', content: 'ALPHA', timestamp: '2026-12-01T10:00:00Z' },
        { type: 'gemini', content: 'R1' },
        { type: 'user', content: 'BETA', timestamp: '2026-12-01T10:01:00Z' },
        { type: 'gemini', content: 'R2' },
      ],
    }))
    const rgem = rewindGeminiSessionFile(geminiFile, { targetTurn: 1, totalCompletedTurns: 2 })
    assert.equal(rgem.rewound, true)
    const gemParsed = JSON.parse(readFileSync(geminiFile, 'utf8'))
    assert.equal(gemParsed.messages.length, 2)
    assert.equal(gemParsed.messages[0].content, 'ALPHA')

    // 6) Hermes SQLite
    const hermesDb = join(dir, 'hermes.db')
    const hdb = openSqlite(hermesDb)
    hdb.exec(`CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, timestamp INTEGER, content TEXT)`)
    const insH = hdb.prepare(`INSERT INTO messages (session_id, role, timestamp, content) VALUES (?, ?, ?, ?)`)
    insH.run('h-fork', 'user', 1700000000, 'ALPHA')
    insH.run('h-fork', 'assistant', 1700000001, 'R1')
    insH.run('h-fork', 'user', 1700000010, 'BETA')
    insH.run('h-fork', 'assistant', 1700000011, 'R2')
    hdb.close()
    const rh = rewindHermesLocalDb(hermesDb, 'h-fork', { targetTurn: 1, totalCompletedTurns: 2 })
    assert.equal(rh.rewound, true)
    const hdb2 = openSqlite(hermesDb)
    assert.deepEqual(
      hdb2.prepare(`SELECT content FROM messages WHERE session_id = 'h-fork' ORDER BY id ASC`).all().map((r: any) => r.content),
      ['ALPHA', 'R1'],
    )
    hdb2.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ── End-to-End ACP Adapter Integration Tests ─────────────────────────────────

test('ACP Strategy 1: standard ACP cursor_update -> session/fork { cursorId } works live, mid-turn, and after session/load resume', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aa-acp-s1-')))
  const fakeScript = join(dir, 'fake-acp-cursors.mjs')
  writeFileSync(fakeScript, `
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
const write = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const notify = (sessionId, update) => write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } })

const sessions = new Map()
let seq = 0
let forkSeq = 0

rl.on('line', (line) => {
  let m; try { m = JSON.parse(line) } catch { return }
  const respond = (r) => write({ jsonrpc: '2.0', id: m.id, result: r })
  if (m.method === 'initialize') {
    respond({ protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { fork: {}, load: {} } } })
    return
  }
  if (m.method === 'session/new') {
    const id = 'cur-ses-' + (++seq)
    sessions.set(id, { turns: [] })
    respond({ sessionId: id })
    return
  }
  if (m.method === 'session/load') {
    const sid = m.params.sessionId
    const st = sessions.get(sid)
    if (!st) { write({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'not found' } }); return }
    for (const t of st.turns) {
      notify(sid, { sessionUpdate: 'user_message_chunk', messageId: t.uId, content: { type: 'text', text: t.user } })
      notify(sid, { sessionUpdate: 'agent_message_chunk', messageId: t.aId, content: { type: 'text', text: t.reply } })
      notify(sid, {
        sessionUpdate: 'cursor_update',
        cursorId: t.cursorId,
        anchor: { position: 'after', entity: { type: 'agent_message', id: t.aId } },
        capabilities: { fork: {} },
      })
    }
    respond({ sessionId: sid })
    return
  }
  if (m.method === 'session/prompt') {
    const sid = m.params.sessionId
    const st = sessions.get(sid)
    const promptText = m.params.prompt.map((b) => b.text || '').join('')
    if (promptText === 'RECALL') {
      const summary = st.turns.map((t) => t.user).join('|')
      notify(sid, { sessionUpdate: 'agent_message_chunk', messageId: 'recall-' + (++seq), content: { type: 'text', text: 'MEM=' + summary } })
      respond({ stopReason: 'end_turn' })
      return
    }
    const idx = st.turns.length + 1
    const uId = 'u-' + sid + '-' + idx
    const aId = 'a-' + sid + '-' + idx
    const cursorId = 'cur-' + sid + '-' + idx
    if (promptText.startsWith('SLOW:')) {
      // Emit user_message_chunk + before-user cursor while turn stays running for 250ms
      notify(sid, { sessionUpdate: 'user_message_chunk', messageId: uId, content: { type: 'text', text: promptText } })
      notify(sid, {
        sessionUpdate: 'cursor_update',
        cursorId: 'before-' + uId,
        anchor: { position: 'before', entity: { type: 'user_message', id: uId } },
        capabilities: { fork: {} },
      })
      setTimeout(() => {
        st.turns.push({ uId, aId, cursorId, user: promptText, reply: 'OK:' + promptText })
        notify(sid, { sessionUpdate: 'agent_message_chunk', messageId: aId, content: { type: 'text', text: 'OK:' + promptText } })
        respond({ stopReason: 'end_turn' })
      }, 250)
      return
    }
    st.turns.push({ uId, aId, cursorId, user: promptText, reply: 'OK:' + promptText })
    notify(sid, { sessionUpdate: 'user_message_chunk', messageId: uId, content: { type: 'text', text: promptText } })
    notify(sid, { sessionUpdate: 'agent_message_chunk', messageId: aId, content: { type: 'text', text: 'OK:' + promptText } })
    notify(sid, {
      sessionUpdate: 'cursor_update',
      cursorId,
      anchor: { position: 'after', entity: { type: 'agent_message', id: aId } },
      capabilities: { fork: {} },
    })
    respond({ stopReason: 'end_turn' })
    return
  }
  if (m.method === 'session/fork') {
    const src = sessions.get(m.params.sessionId)
    const cid = m.params.cursorId
    let sliced = [...src.turns]
    if (cid) {
      if (cid.startsWith('before-')) {
        // Keep all already-completed turns before the in-flight user message
        sliced = [...src.turns]
      } else {
        const idx = sliced.findIndex((t) => t.cursorId === cid)
        if (idx < 0) { write({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'bad cursor' } }); return }
        sliced = sliced.slice(0, idx + 1)
      }
    }
    const id = 'cur-fork-' + (++forkSeq)
    sessions.set(id, { turns: sliced })
    respond({ sessionId: id })
    return
  }
  respond({})
})
`, 'utf8')

  const adapter = createAcpAdapter({ command: process.execPath, args: [fakeScript] })
  try {
    const s = await adapter.open({ sessionId: 's1', cwd: dir, mode: 'write' })
    const evs: SessionEventDraft[] = []
    s.onEvent((e) => evs.push(e))

    await s.prompt('i1', 'ALPHA')
    await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length >= 1)
    await s.prompt('i2', 'BETA')
    await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length >= 2)
    await s.prompt('i3', 'GAMMA')
    await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length >= 3)

    // 1) Live historical fork at Turn 1 via cursorId
    const f1 = await s.fork!('last_turn_end', { upToTurn: 1, totalCompletedTurns: 3, historicalCut: true })
    const sF1 = await adapter.open({ sessionId: 's1-f1', cwd: dir, mode: 'write', engineRef: f1.forkRef })
    const f1Evs: SessionEventDraft[] = []
    sF1.onEvent((e) => f1Evs.push(e))
    await sF1.prompt('r1', 'RECALL')
    await waitFor(() => f1Evs.some((e) => e.kind === 'turn_ended'))
    assert.equal(f1Evs.filter((e) => e.kind === 'text_delta').map((e: any) => e.text).join(''), 'MEM=ALPHA')

    // 2) Fork at Turn 2 after re-opening via session/load replay
    const resumed = await adapter.open({ sessionId: 's1-res', cwd: dir, mode: 'write', engineRef: s.engineRef() })
    const f2 = await resumed.fork!('last_turn_end', { upToTurn: 2, totalCompletedTurns: 3, historicalCut: true })
    const sF2 = await adapter.open({ sessionId: 's1-f2', cwd: dir, mode: 'write', engineRef: f2.forkRef })
    const f2Evs: SessionEventDraft[] = []
    sF2.onEvent((e) => f2Evs.push(e))
    await sF2.prompt('r2', 'RECALL')
    await waitFor(() => f2Evs.some((e) => e.kind === 'turn_ended'))
    assert.equal(f2Evs.filter((e) => e.kind === 'text_delta').map((e: any) => e.text).join(''), 'MEM=ALPHA|BETA')

    // 3) Fork at Turn 3 while Turn 4 is actively running (via before-user_message cursor)
    void s.prompt('i4', 'SLOW:DELTA')
    await new Promise((r) => setTimeout(r, 80))
    const f3 = await s.fork!('last_turn_end', { upToTurn: 3, totalCompletedTurns: 3, historicalCut: true })
    assert.ok(f3.forkRef.startsWith('cur-fork-'))
    await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length >= 4)
  } finally {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ACP Strategy 2a/2b/2c: native JetBrains AIR fork (agy >= 1.5.28), Mistral Vibe messageId, and Goose conversationBefore + SQLite fallback', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aa-acp-s2-')))
  const logFile = join(dir, 'forks.jsonl')
  const fakeScript = join(dir, 'fake-acp-native.mjs')
  writeFileSync(fakeScript, `
import { createInterface } from 'node:readline'
import { appendFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const mode = process.env.FAKE_MODE || 'agy-1528'
const logPath = process.env.FAKE_LOG
const home = process.env.HOME
const rl = createInterface({ input: process.stdin })
const write = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const notify = (sessionId, update) => write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } })

let seq = 0
rl.on('line', (line) => {
  let m; try { m = JSON.parse(line) } catch { return }
  const respond = (r) => write({ jsonrpc: '2.0', id: m.id, result: r })
  if (m.method === 'initialize') {
    const version = mode === 'agy-1528' ? '1.5.28' : '1.0.0'
    respond({ protocolVersion: 1, agentInfo: { name: mode, version }, agentCapabilities: { sessionCapabilities: { fork: {}, close: {}, load: {} } } })
    return
  }
  if (m.method === 'session/new') { respond({ sessionId: 'ses-1' }); return }
  if (m.method === 'session/prompt') {
    const idx = ++seq
    const txt = m.params.prompt.map((b) => b.text || '').join('')
    notify(m.params.sessionId, { sessionUpdate: 'agent_message_chunk', messageId: 'msg-' + idx, content: { type: 'text', text: 'ANS:' + txt } })
    respond({ stopReason: 'end_turn' })
    return
  }
  if (m.method === 'session/fork') {
    appendFileSync(logPath, JSON.stringify({ mode, params: m.params }) + '\\n')
    const forkId = 'native-fork-' + (++seq)
    if (mode === 'goose-tie' && !m.params?._meta?.conversationBefore) {
      // Simulate Goose persisting a copied SQLite session for Strategy 4 fallback
      const gDir = join(home, '.local', 'share', 'goose', 'sessions')
      mkdirSync(gDir, { recursive: true })
      const db = new DatabaseSync(join(gDir, 'sessions.db'))
      db.exec('CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, message_count INTEGER); CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, role TEXT, created_timestamp INTEGER, content_json TEXT);')
      db.prepare('INSERT OR REPLACE INTO sessions VALUES (?, 4)').run(forkId)
      const ins = db.prepare('INSERT INTO messages (session_id, role, created_timestamp, content_json) VALUES (?, ?, ?, ?)')
      ins.run(forkId, 'user', 1700000000, '"G1"')
      ins.run(forkId, 'assistant', 1700000000, '"R1"')
      ins.run(forkId, 'user', 1700000000, '"G2"')
      ins.run(forkId, 'assistant', 1700000000, '"R2"')
      db.close()
    }
    respond({ sessionId: forkId })
    return
  }
  respond({})
})
`, 'utf8')

  try {
    // 2a) Antigravity 1.5.28 -> _meta.jetbrains.air.fork
    const agyAdapter = createAcpAdapter(
      { command: process.execPath, args: [fakeScript], env: { FAKE_MODE: 'agy-1528', FAKE_LOG: logFile } },
      { dialectId: 'antigravity', dialect: getAcpAgentSpec('antigravity')?.dialect },
    )
    try {
      const s = await agyAdapter.open({ sessionId: 's-agy', cwd: dir, mode: 'write' })
      const evs: SessionEventDraft[] = []
      s.onEvent((e) => evs.push(e))
      await s.prompt('i1', 'FIRST')
      await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length >= 1)
      await s.prompt('i2', 'SECOND')
      await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length >= 2)
      const f = await s.fork!('last_turn_end', { upToTurn: 1, totalCompletedTurns: 2, historicalCut: true })
      assert.ok(f.forkRef.startsWith('native-fork-'))
    } finally {
      await agyAdapter.dispose()
    }

    // 2b) Mistral Vibe -> messageId
    const vibeAdapter = createAcpAdapter(
      { command: process.execPath, args: [fakeScript], env: { FAKE_MODE: 'vibe', FAKE_LOG: logFile } },
      { dialectId: 'mistral-vibe', dialect: getAcpAgentSpec('mistral-vibe')?.dialect },
    )
    try {
      const s = await vibeAdapter.open({ sessionId: 's-vibe', cwd: dir, mode: 'write' })
      const evs: SessionEventDraft[] = []
      s.onEvent((e) => evs.push(e))
      await s.prompt('i1', 'V1')
      await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length >= 1)
      await s.prompt('i2', 'V2')
      await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length >= 2)
      await s.fork!('last_turn_end', { upToTurn: 1, totalCompletedTurns: 2, historicalCut: true })
    } finally {
      await vibeAdapter.dispose()
    }

    // 2c-1) Goose with >1s gap -> _meta.conversationBefore
    const gooseAdapter = createAcpAdapter(
      { command: process.execPath, args: [fakeScript], env: { FAKE_MODE: 'goose-gap', FAKE_LOG: logFile } },
      { dialectId: 'goose', dialect: getAcpAgentSpec('goose')?.dialect },
    )
    try {
      const s = await gooseAdapter.open({ sessionId: 's-goose-1', cwd: dir, mode: 'write' })
      const evs: SessionEventDraft[] = []
      s.onEvent((e) => evs.push(e))
      await s.prompt('i1', 'G1')
      await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length >= 1)
      await new Promise((r) => setTimeout(r, 1100))
      await s.prompt('i2', 'G2')
      await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length >= 2)
      await s.fork!('last_turn_end', { upToTurn: 1, totalCompletedTurns: 2, historicalCut: true })
    } finally {
      await gooseAdapter.dispose()
    }

    // 2c-2) Goose same-second tie -> falls back to isolated helper + Goose SQLite rewind
    const gooseHome = join(dir, 'goose-home')
    mkdirSync(gooseHome, { recursive: true })
    const gooseTie = createAcpAdapter(
      { command: process.execPath, args: [fakeScript], env: { HOME: gooseHome, FAKE_MODE: 'goose-tie', FAKE_LOG: logFile } },
      { dialectId: 'goose', dialect: getAcpAgentSpec('goose')?.dialect },
    )
    try {
      const s = await gooseTie.open({ sessionId: 's-goose-2', cwd: dir, mode: 'write' })
      const evs: SessionEventDraft[] = []
      s.onEvent((e) => evs.push(e))
      // Run back-to-back within same second (if crossing a second boundary, strategy 2c still handles cleanly)
      await s.prompt('i1', 'G1')
      await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length >= 1)
      await s.prompt('i2', 'G2')
      await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length >= 2)
      const f = await s.fork!('last_turn_end', { upToTurn: 1, totalCompletedTurns: 2, historicalCut: true })
      assert.ok(f.forkRef.startsWith('native-fork-'))
      const dbFile = join(gooseHome, '.local', 'share', 'goose', 'sessions', 'sessions.db')
      if (existsSync(dbFile)) {
        const db = openSqlite(dbFile)
        assert.equal(db.prepare(`SELECT COUNT(*) AS c FROM messages WHERE session_id = ?`).get(f.forkRef).c, 2)
        db.close()
      }
    } finally {
      await gooseTie.dispose()
    }

    const logged = readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    const agyCall = logged.find((x: any) => x.mode === 'agy-1528')
    assert.equal(agyCall.params._meta.jetbrains.air.fork.version, 1)
    assert.equal(agyCall.params._meta.jetbrains.air.fork.messageId, 'msg-1')
    assert.equal(typeof agyCall.params._meta.jetbrains.air.fork.messageFingerprint, 'string')
    assert.equal(agyCall.params._meta.jetbrains.air.fork.messageOccurrence, 1)

    const vibeCall = logged.find((x: any) => x.mode === 'vibe')
    assert.equal(vibeCall.params.messageId, 'msg-1')

    const gooseGapCall = logged.find((x: any) => x.mode === 'goose-gap')
    assert.equal(typeof gooseGapCall.params._meta.conversationBefore, 'number')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ACP Strategy 3: protocol session/fork + session/load + session/rewind (plus _session/rewind fallback and fail-closed delete)', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aa-acp-s3-')))
  const fakeScript = join(dir, 'fake-acp-rewind.mjs')
  writeFileSync(fakeScript, `
import { createInterface } from 'node:readline'
const mode = process.env.REWIND_MODE || 'standard'
const rl = createInterface({ input: process.stdin })
const write = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const notify = (sessionId, update) => write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } })

const sessions = new Map()
const deleted = []
let seq = 0
let forkSeq = 0

rl.on('line', (line) => {
  let m; try { m = JSON.parse(line) } catch { return }
  const respond = (r) => write({ jsonrpc: '2.0', id: m.id, result: r })
  const refuse = (code, message) => write({ jsonrpc: '2.0', id: m.id, error: { code, message } })
  if (m.method === 'initialize') {
    respond({ protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { fork: {}, load: {}, close: {}, delete: {} } } })
    return
  }
  if (m.method === 'session/new') {
    const id = 'rw-ses-' + (++seq)
    sessions.set(id, { turns: [] })
    respond({ sessionId: id })
    return
  }
  if (m.method === 'session/prompt') {
    const sid = m.params.sessionId
    const st = sessions.get(sid)
    const text = m.params.prompt.map((b) => b.text || '').join('')
    if (text === 'RECALL') {
      notify(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'MEM=' + st.turns.map((t) => t.user).join('|') + ';DEL=' + deleted.length } })
      respond({ stopReason: 'end_turn' })
      return
    }
    const idx = st.turns.length + 1
    const uId = 'u-' + idx
    const aId = 'a-' + idx
    const rwCur = 'rw-' + sid + '-' + idx
    st.turns.push({ uId, aId, rwCur, user: text })
    notify(sid, { sessionUpdate: 'user_message_chunk', messageId: uId, content: { type: 'text', text } })
    notify(sid, { sessionUpdate: 'agent_message_chunk', messageId: aId, content: { type: 'text', text: 'OK' } })
    // Advertise rewind capability ONLY (no fork capability on cursor!)
    notify(sid, {
      sessionUpdate: 'cursor_update',
      cursorId: rwCur,
      anchor: { position: 'after', entity: { type: 'agent_message', id: aId } },
      capabilities: { rewind: {} },
    })
    respond({ stopReason: 'end_turn' })
    return
  }
  if (m.method === 'session/fork') {
    const src = sessions.get(m.params.sessionId)
    const fid = 'rw-fork-' + (++forkSeq)
    // Copy turns with new fork-scoped rewind cursor IDs
    sessions.set(fid, {
      turns: src.turns.map((t, i) => ({ ...t, rwCur: 'rw-' + fid + '-' + (i + 1) })),
    })
    respond({ sessionId: fid })
    return
  }
  if (m.method === 'session/load') {
    const sid = m.params.sessionId
    const st = sessions.get(sid)
    for (const t of st.turns) {
      notify(sid, { sessionUpdate: 'user_message_chunk', messageId: t.uId, content: { type: 'text', text: t.user } })
      notify(sid, { sessionUpdate: 'agent_message_chunk', messageId: t.aId, content: { type: 'text', text: 'OK' } })
      notify(sid, {
        sessionUpdate: 'cursor_update',
        cursorId: t.rwCur,
        anchor: { position: 'after', entity: { type: 'agent_message', id: t.aId } },
        capabilities: { rewind: {} },
      })
    }
    respond({ sessionId: sid })
    return
  }
  if (m.method === 'session/rewind' || m.method === '_session/rewind') {
    if (mode === 'fail') { refuse(-32000, 'rewind failed'); return }
    if (mode === 'underscore' && m.method === 'session/rewind') { refuse(-32601, 'not found'); return }
    const st = sessions.get(m.params.sessionId)
    const idx = st.turns.findIndex((t) => t.rwCur === m.params.cursorId)
    if (idx < 0) { refuse(-32602, 'unknown cursor'); return }
    st.turns = st.turns.slice(0, idx + 1)
    respond({})
    return
  }
  if (m.method === 'session/delete') {
    deleted.push(m.params.sessionId)
    sessions.delete(m.params.sessionId)
    respond({})
    return
  }
  respond({})
})
`, 'utf8')

  try {
    // 1) Standard session/rewind
    const a1 = createAcpAdapter({ command: process.execPath, args: [fakeScript], env: { REWIND_MODE: 'standard' } })
    try {
      const s = await a1.open({ sessionId: 's-rw-1', cwd: dir, mode: 'write' })
      const evs: SessionEventDraft[] = []
      s.onEvent((e) => evs.push(e))
      await s.prompt('i1', 'T1')
      await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length >= 1)
      await s.prompt('i2', 'T2')
      await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length >= 2)
      const f = await s.fork!('last_turn_end', { upToTurn: 1, totalCompletedTurns: 2, historicalCut: true })
      const sf = await a1.open({ sessionId: 's-rw-1-f', cwd: dir, mode: 'write', engineRef: f.forkRef })
      const fevs: SessionEventDraft[] = []
      sf.onEvent((e) => fevs.push(e))
      await sf.prompt('r1', 'RECALL')
      await waitFor(() => fevs.some((e) => e.kind === 'turn_ended'))
      assert.equal(fevs.filter((e) => e.kind === 'text_delta').map((e: any) => e.text).join(''), 'MEM=T1;DEL=0')
    } finally {
      await a1.dispose()
    }

    // 2) Underscore `_session/rewind` fallback on -32601
    const a2 = createAcpAdapter({ command: process.execPath, args: [fakeScript], env: { REWIND_MODE: 'underscore' } })
    try {
      const s = await a2.open({ sessionId: 's-rw-2', cwd: dir, mode: 'write' })
      const evs: SessionEventDraft[] = []
      s.onEvent((e) => evs.push(e))
      await s.prompt('i1', 'U1')
      await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length >= 1)
      await s.prompt('i2', 'U2')
      await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length >= 2)
      const f = await s.fork!('last_turn_end', { upToTurn: 1, totalCompletedTurns: 2, historicalCut: true })
      const sf = await a2.open({ sessionId: 's-rw-2-f', cwd: dir, mode: 'write', engineRef: f.forkRef })
      const fevs: SessionEventDraft[] = []
      sf.onEvent((e) => fevs.push(e))
      await sf.prompt('r1', 'RECALL')
      await waitFor(() => fevs.some((e) => e.kind === 'turn_ended'))
      assert.equal(fevs.filter((e) => e.kind === 'text_delta').map((e: any) => e.text).join(''), 'MEM=U1;DEL=0')
    } finally {
      await a2.dispose()
    }

    // 3) Rewind fails -> deletes orphan fork and refuses with E_FORK_UNSUPPORTED
    const a3 = createAcpAdapter({ command: process.execPath, args: [fakeScript], env: { REWIND_MODE: 'fail' } })
    try {
      const s = await a3.open({ sessionId: 's-rw-3', cwd: dir, mode: 'write' })
      const evs: SessionEventDraft[] = []
      s.onEvent((e) => evs.push(e))
      await s.prompt('i1', 'F1')
      await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length >= 1)
      await s.prompt('i2', 'F2')
      await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length >= 2)
      await assert.rejects(
        s.fork!('last_turn_end', { upToTurn: 1, totalCompletedTurns: 2, historicalCut: true }),
        (e: any) => e.code === 'E_FORK_UNSUPPORTED',
      )
      // Verify the orphan fork was deleted on the server
      const prevLen = evs.length
      await s.prompt('r1', 'RECALL')
      await waitFor(() => evs.slice(prevLen).some((e) => e.kind === 'turn_ended'))
      const text = evs.slice(prevLen).filter((e) => e.kind === 'text_delta').map((e: any) => e.text).join('')
      assert.equal(text, 'MEM=F1|F2;DEL=1')
    } finally {
      await a3.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ACP Strategy 4 (Antigravity <= 1.5.27): isolated helper fork + SQLite rewind bypasses in-process cache and fails closed on missing DB', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aa-acp-s4-agy-')))
  const fakeHome = join(dir, 'home')
  const appDataName = 'antigravity-test'
  const forkPidLog = join(dir, 'fork-pids.log')
  const mainPidLog = join(dir, 'main-pids.log')
  mkdirSync(join(fakeHome, '.gemini', appDataName, 'conversations'), { recursive: true })

  const fakeAgy = join(dir, 'fake-agy.mjs')
  writeFileSync(fakeAgy, `
import { createInterface } from 'node:readline'
import { appendFileSync, copyFileSync, existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'

const appDir = join(process.env.HOME, '.gemini', ${JSON.stringify(appDataName)})
const convDir = join(appDir, 'conversations')
mkdirSync(convDir, { recursive: true })
const sumPath = join(appDir, 'conversation_summaries.db')
const skipCopy = process.env.FAKE_SKIP_DB_COPY === '1'

// Intentionally cache loaded/forked sessions in-process memory (mirroring real agy 1.5.26!)
// If the main process called session/fork directly, loading forkId on the same process would serve stale turns!
const memCache = new Map()

function readTurnsFromDb(sid) {
  const p = join(convDir, sid + '.db')
  if (!existsSync(p)) return []
  const db = new DatabaseSync(p)
  const rows = db.prepare('SELECT idx, step_type, metadata FROM steps ORDER BY idx ASC').all()
  db.close()
  return rows.filter((r) => Number(r.step_type) === 14).map((r) => Buffer.from(r.metadata).toString('utf8').split('|')[0])
}

function appendTurnToDb(sid, text) {
  const p = join(convDir, sid + '.db')
  const db = new DatabaseSync(p)
  db.exec('CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB); CREATE TABLE IF NOT EXISTS executor_metadata (idx INTEGER PRIMARY KEY, data BLOB); CREATE TABLE IF NOT EXISTS gen_metadata (idx INTEGER PRIMARY KEY, data BLOB);')
  const maxStep = Number(db.prepare('SELECT COALESCE(MAX(idx), -1) AS m FROM steps').get().m)
  const maxExec = Number(db.prepare('SELECT COALESCE(MAX(idx), -1) AS m FROM executor_metadata').get().m)
  const maxGen = Number(db.prepare('SELECT COALESCE(MAX(idx), -1) AS m FROM gen_metadata').get().m)
  const inv = randomUUID()
  db.prepare('INSERT INTO steps VALUES (?, 14, 3, ?)').run(maxStep + 1, Buffer.from(text + '|' + inv))
  db.prepare('INSERT INTO steps VALUES (?, 15, 3, ?)').run(maxStep + 2, Buffer.from('ANS:' + text + '|' + inv))
  db.prepare('INSERT INTO executor_metadata VALUES (?, ?)').run(maxExec + 1, Buffer.from(inv))
  db.prepare('INSERT INTO gen_metadata VALUES (?, ?)').run(maxGen + 1, Buffer.from(inv))
  const totalSteps = Number(db.prepare('SELECT COUNT(*) AS c FROM steps').get().c)
  db.close()
  const sdb = new DatabaseSync(sumPath)
  sdb.exec('CREATE TABLE IF NOT EXISTS conversation_summaries (cascade_id TEXT PRIMARY KEY, step_count INTEGER)')
  sdb.prepare('INSERT OR REPLACE INTO conversation_summaries VALUES (?, ?)').run(sid, totalSteps)
  sdb.close()
}

const rl = createInterface({ input: process.stdin })
const write = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const notify = (sessionId, update) => write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } })

rl.on('line', (line) => {
  let m; try { m = JSON.parse(line) } catch { return }
  const respond = (r) => write({ jsonrpc: '2.0', id: m.id, result: r })
  if (m.method === 'initialize') {
    respond({
      protocolVersion: 1,
      agentInfo: { name: 'antigravity', version: '1.5.26' },
      agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, load: {}, close: {}, fork: {} } },
    })
    return
  }
  if (m.method === 'session/new') {
    appendFileSync(${JSON.stringify(mainPidLog)}, String(process.pid) + '\\n')
    const id = 'agy-' + randomUUID()
    memCache.set(id, [])
    respond({ sessionId: id })
    return
  }
  if (m.method === 'session/resume' || m.method === 'session/load') {
    const sid = m.params.sessionId
    if (!memCache.has(sid)) {
      memCache.set(sid, readTurnsFromDb(sid))
    }
    respond({ sessionId: sid })
    return
  }
  if (m.method === 'session/prompt') {
    const sid = m.params.sessionId
    const txt = m.params.prompt.map((b) => b.text || '').join('')
    if (!memCache.has(sid)) memCache.set(sid, readTurnsFromDb(sid))
    if (txt === 'RECALL') {
      notify(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'MEM=' + memCache.get(sid).join('|') } })
      respond({ stopReason: 'end_turn' })
      return
    }
    appendTurnToDb(sid, txt)
    memCache.get(sid).push(txt)
    notify(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK:' + txt } })
    respond({ stopReason: 'end_turn' })
    return
  }
  if (m.method === 'session/fork') {
    appendFileSync(${JSON.stringify(forkPidLog)}, String(process.pid) + '\\n')
    const srcId = m.params.sessionId
    const forkId = 'agy-fork-' + randomUUID()
    const turns = readTurnsFromDb(srcId)
    memCache.set(forkId, [...turns])
    if (!skipCopy && existsSync(join(convDir, srcId + '.db'))) {
      copyFileSync(join(convDir, srcId + '.db'), join(convDir, forkId + '.db'))
    }
    respond({ sessionId: forkId })
    return
  }
  if (m.method === 'session/close') {
    // Deliberately keep memCache entry like real agy 1.5.26!
    respond({})
    return
  }
  respond({})
})
`, 'utf8')

  const adapter = createAcpAdapter(
    {
      command: process.execPath,
      args: [fakeAgy, 'acp', '--app-data-dir', appDataName],
      env: { HOME: fakeHome },
    },
    { dialectId: 'antigravity', dialect: getAcpAgentSpec('antigravity')?.dialect },
  )
  try {
    const s = await adapter.open({ sessionId: 's-agy-live', cwd: dir, mode: 'write' })
    const evs: SessionEventDraft[] = []
    s.onEvent((e) => evs.push(e))

    await s.prompt('i1', 'ZEBRA')
    await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length >= 1)
    await s.prompt('i2', 'TIGER')
    await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length >= 2)
    await s.prompt('i3', 'EAGLE')
    await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length >= 3)

    // Historical fork at Turn 1
    const { forkRef } = await s.fork!('last_turn_end', { upToTurn: 1, totalCompletedTurns: 3, historicalCut: true })

    // Verify fork ran in a separate helper PID, NOT the main host PID!
    const mainPid = readFileSync(mainPidLog, 'utf8').trim()
    const forkPid = readFileSync(forkPidLog, 'utf8').trim()
    assert.ok(mainPid && forkPid && mainPid !== forkPid, `expected helper PID (${forkPid}) !== main PID (${mainPid})`)

    // Open forked session on the SAME main adapter -> must see ONLY Turn 1 (ZEBRA), no stale cache!
    const forked = await adapter.open({ sessionId: 's-agy-forked', cwd: dir, mode: 'write', engineRef: forkRef })
    const fevs: SessionEventDraft[] = []
    forked.onEvent((e) => fevs.push(e))
    await forked.prompt('r1', 'RECALL')
    await waitFor(() => fevs.some((e) => e.kind === 'turn_ended'))
    assert.equal(fevs.filter((e) => e.kind === 'text_delta').map((e: any) => e.text).join(''), 'MEM=ZEBRA')

    // Original session must still have all 3 turns intact
    const prevLen = evs.length
    await s.prompt('r2', 'RECALL')
    await waitFor(() => evs.slice(prevLen).some((e) => e.kind === 'turn_ended'))
    assert.equal(evs.slice(prevLen).filter((e) => e.kind === 'text_delta').map((e: any) => e.text).join(''), 'MEM=ZEBRA|TIGER|EAGLE')
  } finally {
    await adapter.dispose()
  }

  // Fail-closed test when helper fork produces no DB on disk
  const failAdapter = createAcpAdapter(
    {
      command: process.execPath,
      args: [fakeAgy, 'acp', '--app-data-dir', appDataName],
      env: { HOME: fakeHome, FAKE_SKIP_DB_COPY: '1' },
    },
    { dialectId: 'antigravity', dialect: getAcpAgentSpec('antigravity')?.dialect },
  )
  try {
    const s = await failAdapter.open({ sessionId: 's-agy-fail', cwd: dir, mode: 'write' })
    const evs: SessionEventDraft[] = []
    s.onEvent((e) => evs.push(e))
    await s.prompt('i1', 'A')
    await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length >= 1)
    await s.prompt('i2', 'B')
    await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length >= 2)
    await assert.rejects(
      s.fork!('last_turn_end', { upToTurn: 1, totalCompletedTurns: 2, historicalCut: true }),
      (e: any) => e.code === 'E_FORK_UNSUPPORTED' && e.details?.rewindReason === 'db_not_found',
    )
  } finally {
    await failAdapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ACP Strategy 4 (OpenCode SQLite & Qwen Code JSONL): isolated helper fork + store rewind works end-to-end', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aa-acp-s4-multi-')))
  const fakeHome = join(dir, 'home')
  mkdirSync(fakeHome, { recursive: true })
  const fakeBin = join(dir, 'fake-dialect-acp.mjs')
  writeFileSync(fakeBin, `
import { createInterface } from 'node:readline'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'

const kind = process.env.KIND
const home = process.env.HOME
const rl = createInterface({ input: process.stdin })
const write = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const notify = (sessionId, update) => write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } })

function ocDbPath() {
  const d = join(home, '.local', 'share', 'opencode')
  mkdirSync(d, { recursive: true })
  return join(d, 'opencode.db')
}
function qwenFile(sid) {
  const d = join(home, '.qwen', 'projects', 'demo')
  mkdirSync(d, { recursive: true })
  return join(d, sid + '.jsonl')
}

rl.on('line', (line) => {
  let m; try { m = JSON.parse(line) } catch { return }
  const respond = (r) => write({ jsonrpc: '2.0', id: m.id, result: r })
  if (m.method === 'initialize') {
    respond({ protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { fork: {}, load: {}, close: {} } } })
    return
  }
  if (m.method === 'session/new') { respond({ sessionId: kind + '-' + randomUUID() }); return }
  if (m.method === 'session/load') { respond({ sessionId: m.params.sessionId }); return }
  if (m.method === 'session/prompt') {
    const sid = m.params.sessionId
    const txt = m.params.prompt.map((b) => b.text || '').join('')
    if (kind === 'opencode') {
      const db = new DatabaseSync(ocDbPath())
      db.exec('CREATE TABLE IF NOT EXISTS message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT); CREATE TABLE IF NOT EXISTS part (id TEXT PRIMARY KEY, message_id TEXT, data TEXT);')
      if (txt === 'RECALL') {
        const rows = db.prepare('SELECT data FROM message WHERE session_id = ? ORDER BY time_created ASC').all(sid)
        db.close()
        const users = rows.map((r) => JSON.parse(r.data)).filter((d) => d.role === 'user').map((d) => d.text)
        notify(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OC=' + users.join('|') } })
        respond({ stopReason: 'end_turn' })
        return
      }
      const now = Date.now()
      const uid = 'm-' + randomUUID()
      const aid = 'm-' + randomUUID()
      db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run(uid, sid, now, JSON.stringify({ role: 'user', text: txt }))
      db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run(aid, sid, now + 1, JSON.stringify({ role: 'assistant', text: 'R:' + txt }))
      db.prepare('INSERT INTO part VALUES (?, ?, ?)').run('p-' + uid, uid, '{}')
      db.prepare('INSERT INTO part VALUES (?, ?, ?)').run('p-' + aid, aid, '{}')
      db.close()
    } else {
      const fp = qwenFile(sid)
      if (txt === 'RECALL') {
        const lines = existsSync(fp) ? readFileSync(fp, 'utf8').trim().split('\\n').map((l) => JSON.parse(l)) : []
        const users = lines.filter((r) => r.type === 'user').map((r) => r.message.content)
        notify(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'QW=' + users.join('|') } })
        respond({ stopReason: 'end_turn' })
        return
      }
      const prev = existsSync(fp) ? readFileSync(fp, 'utf8') : ''
      const chunk = [
        JSON.stringify({ type: 'user', uuid: randomUUID(), timestamp: new Date().toISOString(), message: { role: 'user', content: txt } }),
        JSON.stringify({ type: 'assistant', uuid: randomUUID(), message: { role: 'assistant', content: [{ type: 'text', text: 'R:' + txt }] } }),
      ].join('\\n') + '\\n'
      writeFileSync(fp, prev + chunk)
    }
    notify(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OK' } })
    respond({ stopReason: 'end_turn' })
    return
  }
  if (m.method === 'session/fork') {
    const src = m.params.sessionId
    const fid = kind + '-fork-' + randomUUID()
    if (kind === 'opencode') {
      const db = new DatabaseSync(ocDbPath())
      const rows = db.prepare('SELECT id, time_created, data FROM message WHERE session_id = ? ORDER BY time_created ASC').all(src)
      for (const r of rows) {
        const nid = 'm-' + randomUUID()
        db.prepare('INSERT INTO message VALUES (?, ?, ?, ?)').run(nid, fid, r.time_created, r.data)
        db.prepare('INSERT INTO part VALUES (?, ?, ?)').run('p-' + nid, nid, '{}')
      }
      db.close()
    } else {
      copyFileSync(qwenFile(src), qwenFile(fid))
    }
    respond({ sessionId: fid })
    return
  }
  respond({})
})
`, 'utf8')

  try {
    // 1) OpenCode
    const oc = createAcpAdapter(
      { command: process.execPath, args: [fakeBin], env: { HOME: fakeHome, KIND: 'opencode' } },
      { dialectId: 'opencode', dialect: getAcpAgentSpec('opencode')?.dialect },
    )
    try {
      const s = await oc.open({ sessionId: 's-oc', cwd: dir, mode: 'write' })
      const evs: SessionEventDraft[] = []
      s.onEvent((e) => evs.push(e))
      await s.prompt('i1', 'OC1')
      await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length >= 1)
      await new Promise((r) => setTimeout(r, 15))
      await s.prompt('i2', 'OC2')
      await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length >= 2)
      const f = await s.fork!('last_turn_end', { upToTurn: 1, totalCompletedTurns: 2, historicalCut: true })
      const sf = await oc.open({ sessionId: 's-oc-f', cwd: dir, mode: 'write', engineRef: f.forkRef })
      const fevs: SessionEventDraft[] = []
      sf.onEvent((e) => fevs.push(e))
      await sf.prompt('r1', 'RECALL')
      await waitFor(() => fevs.some((e) => e.kind === 'turn_ended'))
      assert.equal(fevs.filter((e) => e.kind === 'text_delta').map((e: any) => e.text).join(''), 'OC=OC1')
    } finally {
      await oc.dispose()
    }

    // 2) Qwen Code
    const qw = createAcpAdapter(
      { command: process.execPath, args: [fakeBin], env: { HOME: fakeHome, KIND: 'qwen' } },
      { dialectId: 'qwen-code', dialect: getAcpAgentSpec('qwen-code')?.dialect },
    )
    try {
      const s = await qw.open({ sessionId: 's-qw', cwd: dir, mode: 'write' })
      const evs: SessionEventDraft[] = []
      s.onEvent((e) => evs.push(e))
      await s.prompt('i1', 'QW1')
      await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length >= 1)
      await s.prompt('i2', 'QW2')
      await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length >= 2)
      const f = await s.fork!('last_turn_end', { upToTurn: 1, totalCompletedTurns: 2, historicalCut: true })
      const sf = await qw.open({ sessionId: 's-qw-f', cwd: dir, mode: 'write', engineRef: f.forkRef })
      const fevs: SessionEventDraft[] = []
      sf.onEvent((e) => fevs.push(e))
      await sf.prompt('r1', 'RECALL')
      await waitFor(() => fevs.some((e) => e.kind === 'turn_ended'))
      assert.equal(fevs.filter((e) => e.kind === 'text_delta').map((e: any) => e.text).join(''), 'QW=QW1')
    } finally {
      await qw.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
