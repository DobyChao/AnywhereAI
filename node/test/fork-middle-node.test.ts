/**
 * Regression tests for middle-node session forking across all Node adapters:
 *  - Codex (live multi-turn, resumed via thread/turns/list, thread/read fallback, fail-closed when unresolved)
 *  - Claude (summary/last-prompt stripping, compact summary boundary, clock-skew immunity via upToTurn)
 *  - ACP (fail-closed E_FORK_UNSUPPORTED on historical middle-node cut; allows latest completed turn when idle)
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { SessionEventDraft } from '@anywhereai/protocol'
import { createCodexAdapter, parseCodexUuidV7Ms, resolveCodexForkTurnId } from '../src/adapters/codex.ts'
import { createAcpAdapter } from '../src/adapters/acp.ts'
import { rewriteClaudeTranscriptForFork } from '../src/adapters/claude-sdk.ts'

const FAKE_CODEX = fileURLToPath(new URL('./fake/fake-codex.mjs', import.meta.url))

function waitFor(cond: () => boolean, timeoutMs = 8_000): Promise<void> {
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

test('Codex live session: middle-node fork sends Turn 1 lastTurnId (never latest Turn 3)', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aa-codex-mid-live-')))
  const log = join(dir, 'codex.log')
  const adapter = createCodexAdapter({ command: process.execPath, args: [FAKE_CODEX], env: { FAKE_CODEX_LOG: log } })
  try {
    const s = await adapter.open({ sessionId: 'ses-codex-mid', cwd: dir })
    const evs: SessionEventDraft[] = []
    s.onEvent((e) => evs.push(e))

    await s.prompt('in-1', 'Turn 1 ALPHA')
    await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length >= 1)
    const turn1Id = s.lastTurnId!()!
    const turn1EndAt = evs.filter((e) => e.kind === 'turn_ended')[0]!.receivedAt
    await new Promise((r) => setTimeout(r, 25))

    await s.prompt('in-2', 'Turn 2 BETA')
    await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length >= 2)
    const turn2Id = s.lastTurnId!()!
    const turn2EndAt = evs.filter((e) => e.kind === 'turn_ended')[1]!.receivedAt
    await new Promise((r) => setTimeout(r, 25))

    await s.prompt('in-3', 'Turn 3 GAMMA')
    await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length >= 3)
    const turn3Id = s.lastTurnId!()!
    assert.notEqual(turn1Id, turn2Id)
    assert.notEqual(turn2Id, turn3Id)

    // 1) Middle-node fork at Turn 1 with full Hub cutoff hints
    await s.fork!('last_turn_end', { upToAt: turn1EndAt, upToTurn: 1, totalCompletedTurns: 3, historicalCut: true })
    // 2) Middle-node fork at Turn 2 with ONLY upToAt (backward-compatible timestamp matching)
    await s.fork!('last_turn_end', { upToAt: turn2EndAt })

    const calls = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { method: string; params?: any })
    const forks = calls.filter((c) => c.method === 'thread/fork')
    assert.equal(forks.length, 2)
    assert.equal(forks[0]!.params.lastTurnId, turn1Id, 'fork at Turn 1 must pass Turn 1 id, not Turn 3')
    assert.equal(forks[1]!.params.lastTurnId, turn2Id, 'fork at Turn 2 with upToAt must pass Turn 2 id, not Turn 3')
  } finally {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Codex resumed session: middle-node fork resolves Turn 1 via thread/turns/list & thread/read fallback, trims native context, and fails closed when unresolved', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aa-codex-mid-resume-')))
  const fakeScript = join(dir, 'fake-codex-history.mjs')
  writeFileSync(fakeScript, `
import { createInterface } from 'node:readline'
const mode = process.env.FAKE_CODEX_HISTORY_MODE || 'turns-list'
const rl = createInterface({ input: process.stdin })
const write = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const notify = (method, params) => write({ jsonrpc: '2.0', method, params })
const threads = new Map([
  ['thr-resumed', {
    turns: [
      { id: '01937c8b-4a20-7000-8000-000000000001', status: 'completed', startedAt: 1733000000, completedAt: 1733000001, durationMs: 1000, text: 'ALPHA' },
      { id: '01937c8b-5b30-7000-8000-000000000002', status: 'completed', startedAt: 1733000010, completedAt: 1733000011, durationMs: 1000, text: 'BETA' },
      { id: '01937c8b-6c40-7000-8000-000000000003', status: 'completed', startedAt: 1733000020, completedAt: 1733000021, durationMs: 1000, text: 'GAMMA' },
    ],
  }],
])
let seq = 0
rl.on('line', (line) => {
  let m; try { m = JSON.parse(line) } catch { return }
  const respond = (r) => write({ jsonrpc: '2.0', id: m.id, result: r })
  const refuse = (c, msg) => write({ jsonrpc: '2.0', id: m.id, error: { code: c, message: msg } })
  if (m.method === 'initialize') { respond({ userAgent: 'fake/1' }); return }
  if (m.method === 'initialized') return
  if (m.method === 'thread/resume') { respond({}); return }
  if (m.method === 'thread/turns/list') {
    if (mode !== 'turns-list') { refuse(-32601, 'unsupported'); return }
    const t = threads.get(m.params?.threadId)
    respond({ data: t ? t.turns : [], nextCursor: null, backwardsCursor: null }); return
  }
  if (m.method === 'thread/read') {
    if (mode === 'none') { refuse(-32601, 'unsupported'); return }
    const t = threads.get(m.params?.threadId)
    respond({ thread: { id: m.params?.threadId, turns: t ? t.turns : [] } }); return
  }
  if (m.method === 'thread/fork') {
    const src = threads.get(m.params?.threadId)
    const lastId = m.params?.lastTurnId
    let sliced = src ? [...src.turns] : []
    if (typeof lastId === 'string') {
      const idx = sliced.findIndex((x) => x.id === lastId)
      if (idx >= 0) sliced = sliced.slice(0, idx + 1)
    }
    const id = 'fork-' + (++seq)
    threads.set(id, { turns: sliced })
    notify('thread/started', { thread: { id, forkedFromId: m.params?.threadId, cwd: '/w', source: 'appServer', status: { type: 'idle' } } })
    respond({ thread: { id, forkedFromId: m.params?.threadId, turns: [] } }); return
  }
  if (m.method === 'turn/start') {
    const tid = m.params?.threadId
    const t = threads.get(tid)
    const contextSummary = (t?.turns ?? []).map((x) => x.text).join(',')
    const turnId = 'turn-next-' + (++seq)
    respond({ turn: { id: turnId } })
    notify('turn/started', { threadId: tid, turn: { id: turnId } })
    notify('item/completed', { threadId: tid, item: { type: 'agentMessage', id: 'am-' + seq, text: 'CONTEXT=' + contextSummary } })
    notify('turn/completed', { threadId: tid, turn: { id: turnId, status: 'completed' } })
    return
  }
  if (m.method === 'thread/unsubscribe') { respond({}); return }
  refuse(-32601, 'unknown: ' + m.method)
})
`, 'utf8')

  // Case A: resumed session using thread/turns/list
  const a1 = createCodexAdapter({ command: process.execPath, args: [fakeScript], env: { FAKE_CODEX_HISTORY_MODE: 'turns-list' } })
  try {
    const s = await a1.open({ sessionId: 'ses-resumed-1', cwd: dir, engineRef: 'thr-resumed' })
    const { forkRef } = await s.fork!('last_turn_end', { upToAt: 1733000001000, upToTurn: 1, totalCompletedTurns: 3, historicalCut: true })
    // Resume the forked thread and prompt it: native engine context MUST contain ONLY ALPHA (no BETA/GAMMA)!
    const forked = await a1.open({ sessionId: 'ses-forked-1', cwd: dir, engineRef: forkRef })
    const evs: SessionEventDraft[] = []
    forked.onEvent((e) => evs.push(e))
    await forked.prompt('in-check', 'What do you remember?')
    await waitFor(() => evs.some((e) => e.kind === 'turn_ended'))
    const reply = evs.filter((e) => e.kind === 'text_delta').map((e) => (e as { text: string }).text).join('')
    assert.equal(reply, 'CONTEXT=ALPHA', 'forked Codex thread must only retain context up to Turn 1')
  } finally {
    await a1.dispose()
  }

  // Case B: resumed session falling back to thread/read when thread/turns/list is absent
  const a2 = createCodexAdapter({ command: process.execPath, args: [fakeScript], env: { FAKE_CODEX_HISTORY_MODE: 'thread-read' } })
  try {
    const s = await a2.open({ sessionId: 'ses-resumed-2', cwd: dir, engineRef: 'thr-resumed' })
    const { forkRef } = await s.fork!('last_turn_end', { upToAt: 1733000011000, upToTurn: 2, totalCompletedTurns: 3, historicalCut: true })
    const forked = await a2.open({ sessionId: 'ses-forked-2', cwd: dir, engineRef: forkRef })
    const evs: SessionEventDraft[] = []
    forked.onEvent((e) => evs.push(e))
    await forked.prompt('in-check-2', 'What do you remember?')
    await waitFor(() => evs.some((e) => e.kind === 'turn_ended'))
    const reply = evs.filter((e) => e.kind === 'text_delta').map((e) => (e as { text: string }).text).join('')
    assert.equal(reply, 'CONTEXT=ALPHA,BETA', 'thread/read fallback must truncate strictly at Turn 2')
  } finally {
    await a2.dispose()
  }

  // Case C: fail-closed when older Codex lacks both thread/turns/list & thread/read and historicalCut=true
  const a3 = createCodexAdapter({ command: process.execPath, args: [fakeScript], env: { FAKE_CODEX_HISTORY_MODE: 'none' } })
  try {
    const s = await a3.open({ sessionId: 'ses-resumed-3', cwd: dir, engineRef: 'thr-resumed' })
    await assert.rejects(
      s.fork!('last_turn_end', { upToAt: 1733000001000, upToTurn: 1, totalCompletedTurns: 3, historicalCut: true }),
      (e: any) => e.code === 'E_FORK_UNSUPPORTED' && e.details?.reason === 'fork_point_unresolved',
    )
    // Selecting latest completed turn of an idle session (historicalCut: false) still succeeds cleanly
    const latest = await s.fork!('last_turn_end', { upToAt: 1733000021000, upToTurn: 3, totalCompletedTurns: 3, historicalCut: false })
    assert.ok(latest.forkRef.startsWith('fork-'))
  } finally {
    await a3.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Codex UUIDv7 helper & turn resolver handle same-second ties and exact ordinals', () => {
  const t1Id = '01937c8b-4a20-7000-8000-000000000001'
  const t2Id = '01937c8b-4b00-7000-8000-000000000002'
  assert.ok((parseCodexUuidV7Ms(t1Id) ?? 0) < (parseCodexUuidV7Ms(t2Id) ?? 0))
  const turns = [
    { id: t1Id, startedAtMs: 1733000000000, completedAtMs: 1733000000400 },
    { id: t2Id, startedAtMs: 1733000000000, completedAtMs: 1733000000900 },
  ]
  assert.equal(resolveCodexForkTurnId(turns, { upToAt: 1733000000400, upToTurn: 1, totalCompletedTurns: 2 }), t1Id)
  assert.equal(resolveCodexForkTurnId(turns, { upToAt: 1733000000900, upToTurn: 2, totalCompletedTurns: 2 }), t2Id)
})

test('Claude middle-node fork strips post-cut summary/last-prompt metadata and resists clock skew via upToTurn', () => {
  const srcId = '99999999-9999-4999-8999-999999999999'
  const body = [
    JSON.stringify({ type: 'summary', summary: 'Summary mentioning Turn 2 BETA and Turn 3 GAMMA', leafUuid: 'a3' }),
    JSON.stringify({ type: 'last-prompt', lastPrompt: 'Turn 3 GAMMA' }),
    JSON.stringify({ type: 'user', uuid: 'u1', parentUuid: null, timestamp: '2026-12-01T10:00:00.000Z', sessionId: srcId, message: { role: 'user', content: 'Turn 1 ALPHA' } }),
    JSON.stringify({ type: 'assistant', uuid: 'a1', parentUuid: 'u1', timestamp: '2026-12-01T10:00:02.000Z', sessionId: srcId, message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Reply 1 ALPHA' }] } }),
    JSON.stringify({ type: 'user', uuid: 'c1', parentUuid: 'a1', timestamp: '2026-12-01T10:00:05.000Z', sessionId: srcId, isCompactSummary: true, message: { role: 'user', content: 'Compacted summary of ALPHA' } }),
    JSON.stringify({ type: 'user', uuid: 'u2', parentUuid: 'c1', timestamp: '2026-12-01T10:00:10.000Z', sessionId: srcId, message: { role: 'user', content: 'Turn 2 BETA' } }),
    JSON.stringify({ type: 'assistant', uuid: 'a2', parentUuid: 'u2', timestamp: '2026-12-01T10:00:12.000Z', sessionId: srcId, message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Reply 2 BETA' }] } }),
    JSON.stringify({ type: 'user', uuid: 'u3', parentUuid: 'a2', timestamp: '2026-12-01T10:00:20.000Z', sessionId: srcId, message: { role: 'user', content: 'Turn 3 GAMMA' } }),
    JSON.stringify({ type: 'assistant', uuid: 'a3', parentUuid: 'u3', timestamp: '2026-12-01T10:00:22.000Z', sessionId: srcId, message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Reply 3 GAMMA' }] } }),
  ].join('\n') + '\n'

  // Simulate 30-second remote SSH clock skew where Hub's upToAt is 10:00:32Z (later than Turn 3's remote timestamp!),
  // while Hub passes exact upToTurn=1, totalCompletedTurns=3.
  const sliced = rewriteClaudeTranscriptForFork(body, srcId, {
    upToAt: Date.parse('2026-12-01T10:00:32.000Z'),
    upToTurn: 1,
    totalCompletedTurns: 3,
    historicalCut: true,
  })
  assert.equal(sliced.sliced, true)
  assert.match(sliced.rewritten, /Reply 1 ALPHA/)
  assert.doesNotMatch(sliced.rewritten, /BETA|GAMMA/, 'Turn 2, Turn 3, summary, and last-prompt must never leak')
  const rows = sliced.rewritten.trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>)
  assert.equal(rows.some((r) => r['type'] === 'summary' || r['type'] === 'last-prompt'), false)
})

test('ACP session/fork refuses historical middle-node cuts (never silently leaks later turns) while allowing latest completed turn', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aa-acp-mid-')))
  const fakeAcp = join(dir, 'fake-acp-fork.mjs')
  const forkLog = join(dir, 'acp-forks.log')
  writeFileSync(fakeAcp, `
import { createInterface } from 'node:readline'
import { appendFileSync } from 'node:fs'
const rl = createInterface({ input: process.stdin })
const write = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
let seq = 0
rl.on('line', (line) => {
  let m; try { m = JSON.parse(line) } catch { return }
  const respond = (r) => write({ jsonrpc: '2.0', id: m.id, result: r })
  if (m.method === 'initialize') {
    respond({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { fork: {} } } })
    return
  }
  if (m.method === 'session/new') { respond({ sessionId: 'acp-1' }); return }
  if (m.method === 'session/prompt') {
    write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: m.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } })
    respond({ stopReason: 'end_turn' })
    return
  }
  if (m.method === 'session/fork') {
    appendFileSync(${JSON.stringify(forkLog)}, JSON.stringify(m.params) + '\\n')
    respond({ sessionId: 'acp-fork-' + (++seq) })
    return
  }
  respond({})
})
`, 'utf8')

  const adapter = createAcpAdapter({ command: process.execPath, args: [fakeAcp] })
  try {
    const s = await adapter.open({ sessionId: 'ses-acp-mid', cwd: dir, mode: 'write' })
    const evs: SessionEventDraft[] = []
    s.onEvent((e) => evs.push(e))

    await s.prompt('in-1', 'Turn 1')
    await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length >= 1)
    const turn1EndAt = evs.filter((e) => e.kind === 'turn_ended')[0]!.receivedAt
    await new Promise((r) => setTimeout(r, 25))

    await s.prompt('in-2', 'Turn 2')
    await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length >= 2)
    const turn2EndAt = evs.filter((e) => e.kind === 'turn_ended')[1]!.receivedAt

    // 1) Historical cut at Turn 1 MUST be refused (never silently call session/fork!)
    await assert.rejects(
      s.fork!('last_turn_end', { upToAt: turn1EndAt, upToTurn: 1, totalCompletedTurns: 2, historicalCut: true }),
      (e: any) => e.code === 'E_FORK_UNSUPPORTED' && e.details?.reason === 'historical_fork_unsupported',
    )
    // Even without historicalCut flag, live turn tracking catches Turn 1 < Turn 2
    await assert.rejects(
      s.fork!('last_turn_end', { upToAt: turn1EndAt }),
      (e: any) => e.code === 'E_FORK_UNSUPPORTED' && e.details?.reason === 'historical_fork_unsupported',
    )

    // 2) Forking at the latest completed turn (Turn 2, idle) succeeds cleanly
    const res = await s.fork!('last_turn_end', { upToAt: turn2EndAt, upToTurn: 2, totalCompletedTurns: 2, historicalCut: false })
    assert.equal(res.forkRef, 'acp-fork-1')
    const logged = readFileSync(forkLog, 'utf8').trim().split('\n')
    assert.equal(logged.length, 1, 'session/fork must only have been called for the allowed latest-turn fork')
  } finally {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Codex middle-node fork falls back to thread/fork + thread/revert when lastTurnId is rejected or ignored and fails closed with cleanup when revert is unsupported', async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'aa-codex-revert-fb-')))
  const fakeScript = join(dir, 'fake-codex-revert.mjs')
  writeFileSync(fakeScript, `
import { createInterface } from 'node:readline'
const mode = process.env.FALLBACK_MODE || 'reject-revert'
const rl = createInterface({ input: process.stdin })
const write = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const notify = (method, params) => write({ jsonrpc: '2.0', method, params })
const threads = new Map([
  ['thr-src', {
    turns: [
      { id: '01937c8b-4a20-7000-8000-000000000001', status: 'completed', startedAt: 1733000000, completedAt: 1733000001, text: 'ALPHA' },
      { id: '01937c8b-5b30-7000-8000-000000000002', status: 'completed', startedAt: 1733000010, completedAt: 1733000011, text: 'BETA' },
      { id: '01937c8b-6c40-7000-8000-000000000003', status: 'completed', startedAt: 1733000020, completedAt: 1733000021, text: 'GAMMA' },
    ],
  }],
])
const deleted = []
let seq = 0
rl.on('line', (line) => {
  let m; try { m = JSON.parse(line) } catch { return }
  const respond = (r) => write({ jsonrpc: '2.0', id: m.id, result: r })
  const refuse = (c, msg) => write({ jsonrpc: '2.0', id: m.id, error: { code: c, message: msg } })
  if (m.method === 'initialize') { respond({ userAgent: 'fake/1' }); return }
  if (m.method === 'initialized') return
  if (m.method === 'thread/resume') { respond({}); return }
  if (m.method === 'thread/turns/list') {
    const t = threads.get(m.params?.threadId)
    respond({ data: t ? t.turns : [], nextCursor: null, backwardsCursor: null }); return
  }
  if (m.method === 'thread/fork') {
    if (m.params?.lastTurnId && (mode === 'reject-revert' || mode === 'reject-none')) {
      refuse(-32602, 'unknown field lastTurnId')
      return
    }
    const src = threads.get(m.params?.threadId)
    const id = 'fork-' + (++seq)
    // Silently ignore lastTurnId in 'ignore-revert' mode and return un-trimmed turns
    const copied = src ? src.turns.map((t) => ({ ...t })) : []
    threads.set(id, { turns: copied })
    notify('thread/started', { thread: { id, forkedFromId: m.params?.threadId, cwd: '/w', source: 'appServer', status: { type: 'idle' } } })
    respond({ thread: { id, forkedFromId: m.params?.threadId, turns: copied } })
    return
  }
  if (m.method === 'thread/revert') {
    if (mode !== 'reject-revert' && mode !== 'ignore-revert') { refuse(-32601, 'unsupported'); return }
    const t = threads.get(m.params?.threadId)
    const idx = t.turns.findIndex((x) => x.id === m.params?.beforeTurnId)
    if (idx < 0) { refuse(-32602, 'unknown turn'); return }
    t.turns = t.turns.slice(0, idx)
    respond({}); return
  }
  if (m.method === 'thread/delete') {
    deleted.push(m.params?.threadId)
    threads.delete(m.params?.threadId)
    respond({}); return
  }
  if (m.method === 'turn/start') {
    const tid = m.params?.threadId
    const t = threads.get(tid)
    const turnId = 'turn-next-' + (++seq)
    respond({ turn: { id: turnId } })
    notify('turn/started', { threadId: tid, turn: { id: turnId } })
    notify('item/completed', { threadId: tid, item: { type: 'agentMessage', id: 'am-' + seq, text: 'CTX=' + (t?.turns ?? []).map((x) => x.text).join(',') + ';DEL=' + deleted.length } })
    notify('turn/completed', { threadId: tid, turn: { id: turnId, status: 'completed' } })
    return
  }
  if (m.method === 'thread/unsubscribe') { respond({}); return }
  refuse(-32601, 'unknown: ' + m.method)
})
`, 'utf8')

  try {
    // 1) Server rejects lastTurnId with -32602 -> bare thread/fork + thread/revert { beforeTurnId }
    const a1 = createCodexAdapter({ command: process.execPath, args: [fakeScript], env: { FALLBACK_MODE: 'reject-revert' } })
    try {
      const s = await a1.open({ sessionId: 'ses-fb-1', cwd: dir, engineRef: 'thr-src' })
      const { forkRef } = await s.fork!('last_turn_end', { upToTurn: 1, totalCompletedTurns: 3, historicalCut: true })
      const f = await a1.open({ sessionId: 'ses-fb-1-child', cwd: dir, engineRef: forkRef })
      const evs: SessionEventDraft[] = []
      f.onEvent((e) => evs.push(e))
      await f.prompt('p1', 'check')
      await waitFor(() => evs.some((e) => e.kind === 'turn_ended'))
      assert.equal(evs.filter((e) => e.kind === 'text_delta').map((e: any) => e.text).join(''), 'CTX=ALPHA;DEL=0')
    } finally {
      await a1.dispose()
    }

    // 2) Server silently ignores lastTurnId & returns un-trimmed turns -> calls thread/revert { beforeTurnId }
    const a2 = createCodexAdapter({ command: process.execPath, args: [fakeScript], env: { FALLBACK_MODE: 'ignore-revert' } })
    try {
      const s = await a2.open({ sessionId: 'ses-fb-2', cwd: dir, engineRef: 'thr-src' })
      const { forkRef } = await s.fork!('last_turn_end', { upToTurn: 1, totalCompletedTurns: 3, historicalCut: true })
      const f = await a2.open({ sessionId: 'ses-fb-2-child', cwd: dir, engineRef: forkRef })
      const evs: SessionEventDraft[] = []
      f.onEvent((e) => evs.push(e))
      await f.prompt('p1', 'check')
      await waitFor(() => evs.some((e) => e.kind === 'turn_ended'))
      assert.equal(evs.filter((e) => e.kind === 'text_delta').map((e: any) => e.text).join(''), 'CTX=ALPHA;DEL=0')
    } finally {
      await a2.dispose()
    }

    // 3) Neither lastTurnId nor thread/revert supported -> deletes orphan fork & fails closed
    const a3 = createCodexAdapter({ command: process.execPath, args: [fakeScript], env: { FALLBACK_MODE: 'reject-none' } })
    try {
      const s = await a3.open({ sessionId: 'ses-fb-3', cwd: dir, engineRef: 'thr-src' })
      await assert.rejects(
        s.fork!('last_turn_end', { upToTurn: 1, totalCompletedTurns: 3, historicalCut: true }),
        (e: any) => e.code === 'E_FORK_UNSUPPORTED' && e.details?.reason === 'historical_fork_unsupported',
      )
      const evs: SessionEventDraft[] = []
      s.onEvent((e) => evs.push(e))
      await s.prompt('p1', 'check')
      await waitFor(() => evs.some((e) => e.kind === 'turn_ended'))
      assert.match(evs.filter((e) => e.kind === 'text_delta').map((e: any) => e.text).join(''), /;DEL=1$/)
    } finally {
      await a3.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
