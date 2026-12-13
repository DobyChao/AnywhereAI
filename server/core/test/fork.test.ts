/** User-facing native session fork route (owner feedback 2026-11-22). TestDevice + derived session rows. Own work. */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, TestDevice, ev, type Env } from './helpers.ts'

let env: Env, dev: TestDevice
let forkCalls: any[] = []
let opens: any[] = []
let forkReply: unknown = { forkRef: 'native-fork-1' }
let forkError: { code: string } | undefined

before(async () => {
  env = await makeEnv()
  const p = await env.pairDevice('fk')
  dev = new TestDevice(env, p.token, 'fk')
  dev.agents = [
    { id: 'codex', kind: 'cli', name: 'Codex', state: 'ready', engine: { runtime: 'codex', model: 'x' }, capabilities: { fork: 'native', ask: ['fork', 'snapshot'], steer: true, queue: { supported: true, durable: false }, withdraw: false, discover: true, resume: true } },
    { id: 'plain', kind: 'cli', name: 'No-fork CLI', state: 'ready', engine: { runtime: 'plain', model: 'x' }, capabilities: { fork: 'none', ask: [], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: true, resume: true } },
  ]
  dev.handlers.set('node.session.fork', (params: any) => { forkCalls.push(params); if (forkError) throw Object.assign(new Error('cannot fork'), forkError); return forkReply })
  dev.handlers.set('node.session.open', (p: any) => {
    opens.push(p)
    return { session: { id: p.sessionId, agentId: p.agentId, title: p.title ?? '', state: 'idle', startedBy: p.startedBy ?? 'you', writes: p.writes, ...(p.cwd ? { cwd: p.cwd } : {}), ...(p.permissionMode ? { permissionMode: p.permissionMode } : {}) } }
  })
  await dev.connect()
})
after(async () => { dev.close(); await env.close() })

const reset = (): void => { forkCalls = []; opens = []; forkReply = { forkRef: 'native-fork-1' }; forkError = undefined }

test('POST /sessions/:id/fork forks on the device and opens a NEW read-only session bound to the fork', async () => {
  reset()
  await dev.upsertSession('src1', { agentId: 'codex', title: 'Auth work' })
  const r = await env.http('POST', '/api/v1/sessions/src1/fork', { body: {} })
  assert.equal(r.status, 201, JSON.stringify(r.body))
  const session = r.body.session
  assert.notEqual(session.id, 'src1')
  assert.equal(session.agentId, 'codex')
  assert.equal(session.title, 'Auth work (fork)')
  assert.equal(session.engineRef, 'native-fork-1')
  assert.equal(session.writes, false, 'a fork never steals the source cwd write lease')
  assert.equal(session.permissionMode, 'read')
  assert.deepEqual(forkCalls, [{ sessionId: 'src1', boundary: 'last_turn_end', writes: false }])
  assert.equal(opens.length, 1)
  assert.equal(opens[0].engineRef, 'native-fork-1')
  assert.equal(opens[0].sessionId, session.id)
  assert.equal(opens[0].lazy, true, 'fork openSession should request lazy registration on device')
})

test('fork: an agent whose capability is `none` is 422 E_FORK_UNSUPPORTED with a hint (no device call)', async () => {
  reset()
  await dev.upsertSession('src2', { agentId: 'plain', title: 'Plain' })
  const r = await env.http('POST', '/api/v1/sessions/src2/fork', { body: {} })
  assert.equal(r.status, 422, JSON.stringify(r.body))
  assert.equal(r.body.error.code, 'E_FORK_UNSUPPORTED')
  assert.equal(forkCalls.length, 0)
})

test('fork: device-host errors and unknown sessions surface as real errors', async () => {
  reset()
  await dev.upsertSession('src3', { agentId: 'codex', title: 'Err' })
  forkError = { code: 'E_CONFLICT' }
  const conflict = await env.http('POST', '/api/v1/sessions/src3/fork', { body: {} })
  assert.equal(conflict.status, 409, JSON.stringify(conflict.body))
  assert.equal(conflict.body.error.code, 'E_CONFLICT')
  const missing = await env.http('POST', '/api/v1/sessions/nope/fork', { body: {} })
  assert.equal(missing.status, 404)
  assert.equal(missing.body.error.code, 'E_SESSION_NOT_FOUND')
})

test('fork clones the visible source timeline into the new session', async () => {
  reset()
  await dev.upsertSession('src4', { agentId: 'codex', title: 'History fork' })
  await dev.append('src4', [ev('src4', 'user_message', 1, { input: 'hello fork', evidence: 'conversation' })])
  const r = await env.http('POST', '/api/v1/sessions/src4/fork', { body: {} })
  assert.equal(r.status, 201, JSON.stringify(r.body))
  const snap = await env.http('GET', `/api/v1/sessions/${r.body.session.id}/snapshot`, {})
  assert.equal(snap.status, 200)
  assert.ok(snap.body.events.some((e: { kind: string }) => e.kind === 'user_message'), 'fork must render the source messages')
  assert.equal(r.body.session.lastSeq, 1)
})

test('message-level fork includes the enclosing turn end (not a permanent working state)', async () => {
  reset()
  await dev.upsertSession('src5', { agentId: 'codex', title: 'Mid-turn fork' })
  await dev.append('src5', [
    { ...ev('src5', 'user_message', 1, { input: 'hello', evidence: 'conversation' }), receivedAt: 1000 },
    { ...ev('src5', 'turn_started', 2), receivedAt: 2000 },
    { ...ev('src5', 'text_delta', 3, { text: 'answer' }), receivedAt: 3000 },
    { ...ev('src5', 'turn_ended', 4), receivedAt: 4000 },
  ])
  const r = await env.http('POST', '/api/v1/sessions/src5/fork', { body: { upToAt: 3000 } })
  assert.equal(r.status, 201, JSON.stringify(r.body))
  const snap = await env.http('GET', `/api/v1/sessions/${r.body.session.id}/snapshot`)
  assert.equal(snap.body.session.state, 'idle')
  assert.ok(snap.body.events.some((e: { kind: string }) => e.kind === 'turn_ended'), 'fork must close the copied turn')
  assert.equal(r.body.session.turnCount, 1)
  assert.equal(forkCalls[0].upToAt, 3000, 'hub must forward upToAt to node.session.fork')
})

test('fork survives early resume events on target session without seq collision and inherits model/effort/parentSessionId', async () => {
  reset()
  await dev.upsertSession('src6', { agentId: 'codex', title: 'Race fork', model: 'claude-opus-4-6', effort: 'high', engineRef: 'eng-src6' })
  await dev.append('src6', [
    { ...ev('src6', 'user_message', 1, { input: 'turn 1', evidence: 'conversation' }), receivedAt: 1000 },
    { ...ev('src6', 'turn_started', 2), receivedAt: 1100 },
    { ...ev('src6', 'text_delta', 3, { text: 'reply 1' }), receivedAt: 1200 },
    { ...ev('src6', 'turn_ended', 4), receivedAt: 1300 },
  ])
  // Simulate device forgetting src6 once (triggers ensureDeviceSession recovery) AND emitting commands_updated/mode_changed
  // right after the new forked session is persisted, before copyForkTimeline runs.
  let missedOnce = true
  const origForkHandler = dev.handlers.get('node.session.fork')!
  const origOpenHandler = dev.handlers.get('node.session.open')!
  dev.handlers.set('node.session.fork', (params: any) => {
    forkCalls.push(params)
    if (missedOnce) {
      missedOnce = false
      throw Object.assign(new Error('unknown session'), { code: 'E_SESSION_NOT_FOUND' })
    }
    return forkReply
  })
  const origUpsert = env.hub.store.upsertSession.bind(env.hub.store)
  let injectedEarly = false
  env.hub.store.upsertSession = (async (...args: Parameters<typeof origUpsert>) => {
    const saved = await origUpsert(...args)
    if (!injectedEarly && saved.engineRef === 'native-fork-1') {
      injectedEarly = true
      await env.hub.store.append(saved.deviceId ?? null, saved.id, [
        { ...ev(saved.id, 'commands_updated', 1, { commands: [{ name: 'plan' }] }) },
        { ...ev(saved.id, 'mode_changed', 2, { planMode: true, modeId: 'plan' }) },
      ])
    }
    return saved
  }) as typeof origUpsert
  try {
    const r = await env.http('POST', '/api/v1/sessions/src6/fork', { body: {} })
    assert.equal(r.status, 201, JSON.stringify(r.body))
    assert.equal(injectedEarly, true, 'early resume events must have been injected before copyForkTimeline')
    assert.equal(r.body.session.model, 'claude-opus-4-6')
    assert.equal(r.body.session.effort, 'high')
    assert.equal(r.body.session.parentSessionId, 'src6')
    assert.equal(r.body.session.lastSeq, 6, '4 copied history events + 2 shifted resume events')
    const snap = await env.http('GET', `/api/v1/sessions/${r.body.session.id}/snapshot`)
    const kinds = snap.body.events.map((e: { kind: string; seq: number }) => `${e.seq}:${e.kind}`)
    assert.deepEqual(kinds, [
      '1:user_message',
      '2:turn_started',
      '3:text_delta',
      '4:turn_ended',
      '5:commands_updated',
      '6:mode_changed',
    ])
  } finally {
    env.hub.store.upsertSession = origUpsert
    dev.handlers.set('node.session.fork', origForkHandler)
    dev.handlers.set('node.session.open', origOpenHandler)
  }
})

test('ANW-KI-01: copyForkTimeline respects root turn balance at exact turn_ended boundary and truncates unclosed running root turns', async () => {
  reset()
  // Source with 2 completed root turns (plus a subagent turn inside turn 1)
  await dev.upsertSession('src_ki01_two', { agentId: 'codex', title: 'Two turns' })
  await dev.append('src_ki01_two', [
    { ...ev('src_ki01_two', 'user_message', 1, { input: 'q1', evidence: 'conversation' }), receivedAt: 1000 },
    { ...ev('src_ki01_two', 'turn_started', 2), receivedAt: 1100 },
    { ...ev('src_ki01_two', 'turn_started', 3), agentPath: ['sub1'], receivedAt: 1150 },
    { ...ev('src_ki01_two', 'text_delta', 4, { text: 'sub work' }), agentPath: ['sub1'], receivedAt: 1160 },
    { ...ev('src_ki01_two', 'turn_ended', 5), agentPath: ['sub1'], receivedAt: 1170 },
    { ...ev('src_ki01_two', 'text_delta', 6, { text: 'answer 1' }), receivedAt: 1200 },
    { ...ev('src_ki01_two', 'turn_ended', 7), receivedAt: 1300 },
    { ...ev('src_ki01_two', 'user_message', 8, { input: 'q2', evidence: 'conversation' }), receivedAt: 2000 },
    { ...ev('src_ki01_two', 'turn_started', 9), receivedAt: 2100 },
    { ...ev('src_ki01_two', 'text_delta', 10, { text: 'answer 2' }), receivedAt: 2200 },
    { ...ev('src_ki01_two', 'turn_ended', 11), receivedAt: 2300 },
  ])

  // 1. upToAt === turn 1's exact turn_ended (1300) MUST NOT swallow turn 2
  const rExact = await env.http('POST', '/api/v1/sessions/src_ki01_two/fork', { body: { upToAt: 1300 } })
  assert.equal(rExact.status, 201, JSON.stringify(rExact.body))
  const snapExact = await env.http('GET', `/api/v1/sessions/${rExact.body.session.id}/snapshot`)
  assert.equal(snapExact.body.session.turnCount, 1)
  assert.equal(snapExact.body.events.length, 7, 'exact turn_ended boundary must copy only turn 1')
  assert.ok(!snapExact.body.events.some((e: { text?: string; input?: string }) => e.text === 'answer 2' || e.input === 'q2'))

  // 2. upToAt inside turn 1 (1200) closes turn 1 at 1300 and still excludes turn 2
  const rMid = await env.http('POST', '/api/v1/sessions/src_ki01_two/fork', { body: { upToAt: 1200 } })
  assert.equal(rMid.status, 201, JSON.stringify(rMid.body))
  const snapMid = await env.http('GET', `/api/v1/sessions/${rMid.body.session.id}/snapshot`)
  assert.equal(snapMid.body.session.turnCount, 1)
  assert.equal(snapMid.body.events.length, 7, 'mid-turn cut must close turn 1 without swallowing turn 2')
  assert.ok(!snapMid.body.events.some((e: { text?: string; input?: string }) => e.text === 'answer 2' || e.input === 'q2'))

  // 3. Direct copyForkTimeline(src, tgt) with upToAt === undefined truncates a trailing unclosed running root turn to last completed turn_ended
  await dev.upsertSession('src_ki01_run2', { agentId: 'codex', title: 'Running turn 2' })
  await dev.append('src_ki01_run2', [
    { ...ev('src_ki01_run2', 'user_message', 1, { input: 'done q1', evidence: 'conversation' }), receivedAt: 3000 },
    { ...ev('src_ki01_run2', 'turn_started', 2), receivedAt: 3100 },
    { ...ev('src_ki01_run2', 'text_delta', 3, { text: 'done a1' }), receivedAt: 3200 },
    { ...ev('src_ki01_run2', 'turn_ended', 4), receivedAt: 3300 },
    { ...ev('src_ki01_run2', 'user_message', 5, { input: 'inflight q2', evidence: 'conversation' }), receivedAt: 4000 },
    { ...ev('src_ki01_run2', 'turn_started', 6), receivedAt: 4100 },
    { ...ev('src_ki01_run2', 'text_delta', 7, { text: 'streaming partial' }), receivedAt: 4200 },
  ])
  await dev.upsertSession('tgt_ki01_run2', { agentId: 'codex', title: 'Target 2' })
  await env.store.copyForkTimeline('src_ki01_run2', 'tgt_ki01_run2')
  const tlRun2 = await env.store.eventsAfter('tgt_ki01_run2', 0, 100)
  assert.equal(tlRun2.events.length, 4, 'unclosed turn 2 must be truncated at turn 1 turn_ended')
  assert.equal(tlRun2.events.at(-1)?.kind, 'turn_ended')
  assert.equal((await env.store.getMeta('tgt_ki01_run2'))?.turnCount, 1)

  // 4. Direct copyForkTimeline(src, tgt) with upToAt === undefined when NO turn has completed yet truncates before unclosed turn_started
  await dev.upsertSession('src_ki01_run1', { agentId: 'codex', title: 'Running turn 1' })
  await dev.append('src_ki01_run1', [
    { ...ev('src_ki01_run1', 'user_message', 1, { input: 'first q', evidence: 'conversation' }), receivedAt: 5000 },
    { ...ev('src_ki01_run1', 'turn_started', 2), receivedAt: 5100 },
    { ...ev('src_ki01_run1', 'text_delta', 3, { text: 'partial' }), receivedAt: 5200 },
  ])
  await dev.upsertSession('tgt_ki01_run1', { agentId: 'codex', title: 'Target 1' })
  await env.store.copyForkTimeline('src_ki01_run1', 'tgt_ki01_run1')
  const tlRun1 = await env.store.eventsAfter('tgt_ki01_run1', 0, 100)
  assert.deepEqual(tlRun1.events.map((e) => e.kind), ['user_message'], 'unclosed first turn must truncate before turn_started')
  assert.equal((await env.store.getMeta('tgt_ki01_run1'))?.turnCount, 0)
})

test('middle-node fork forwards upToTurn/totalCompletedTurns/historicalCut, isolates same-ms turns via upToSeq, strips open cards, and builds truncated digest/preview', async () => {
  reset()
  await dev.upsertSession('src_mid_3', { agentId: 'codex', title: 'Three turns' })
  await dev.append('src_mid_3', [
    // Turn 1 & Turn 2 deliberately share the SAME millisecond receivedAt (1000) to prove upToSeq disambiguates them!
    { ...ev('src_mid_3', 'user_message', 1, { input: 'secret alpha', evidence: 'conversation' }), receivedAt: 1000 },
    { ...ev('src_mid_3', 'turn_started', 2), receivedAt: 1000 },
    { ...ev('src_mid_3', 'text_delta', 3, { text: 'reply alpha' }), receivedAt: 1000 },
    { ...ev('src_mid_3', 'turn_ended', 4, { outcome: { kind: 'completed' } }), receivedAt: 1000 },
    { ...ev('src_mid_3', 'user_message', 5, { input: 'secret beta', evidence: 'conversation' }), receivedAt: 1000 },
    { ...ev('src_mid_3', 'turn_started', 6), receivedAt: 1000 },
    { ...ev('src_mid_3', 'text_delta', 7, { text: 'reply beta' }), receivedAt: 1000 },
    { ...ev('src_mid_3', 'turn_ended', 8, { outcome: { kind: 'completed' } }), receivedAt: 1000 },
    { ...ev('src_mid_3', 'user_message', 9, { input: 'secret gamma', evidence: 'conversation' }), receivedAt: 2000 },
    { ...ev('src_mid_3', 'turn_started', 10), receivedAt: 2000 },
    { ...ev('src_mid_3', 'text_delta', 11, { text: 'reply gamma' }), receivedAt: 2000 },
    { ...ev('src_mid_3', 'turn_ended', 12, { outcome: { kind: 'completed' } }), receivedAt: 2000 },
    { ...ev('src_mid_3', 'app_request', 13, { requestId: 'req-open-1', type: 'approval', action: 'rm -rf /tmp/x' }), receivedAt: 2100 },
  ])

  // 1) Fork from Turn 1 (middle node) with upToSeq=4 & upToAt=1000 -> strictly stops at Turn 1!
  const rTurn1 = await env.http('POST', '/api/v1/sessions/src_mid_3/fork', { body: { upToAt: 1000, upToSeq: 4 } })
  assert.equal(rTurn1.status, 201, JSON.stringify(rTurn1.body))
  assert.equal(forkCalls.length, 1)
  assert.deepEqual(forkCalls[0], {
    sessionId: 'src_mid_3',
    boundary: 'last_turn_end',
    writes: false,
    upToAt: 1000,
    upToTurn: 1,
    totalCompletedTurns: 3,
    historicalCut: true,
  })
  const fork1Id = rTurn1.body.session.id as string
  const snap1 = await env.http('GET', `/api/v1/sessions/${fork1Id}/snapshot`)
  assert.equal(snap1.body.session.turnCount, 1)
  assert.equal(snap1.body.session.state, 'idle')
  assert.equal(snap1.body.session.lastPreview, 'reply alpha', 'lastPreview must reflect Turn 1, not later turns')
  assert.equal(snap1.body.session.lastTurnReason, 'done')
  assert.deepEqual(snap1.body.session.pendingRequests ?? [], [])
  const payloadText1 = JSON.stringify(snap1.body.events)
  assert.match(payloadText1, /reply alpha/)
  assert.doesNotMatch(payloadText1, /beta|gamma|req-open-1/, 'Turn 2, Turn 3, and open approval cards must never leak into Turn 1 fork')

  // Verify derived digest entries & rolling summary strictly reflect Turn 1 (no beta/gamma leakage)
  const digestEntries = (await env.db.query<{ turn: number; query_text: string | null; reply_text: string }>(
    `SELECT turn, query_text, reply_text FROM session_digest_entry WHERE session_id=$1 ORDER BY turn ASC`,
    [fork1Id],
  )).rows
  assert.equal(digestEntries.length, 1, 'fork digest must contain only Turn 1 entry')
  assert.match(digestEntries[0]!.reply_text, /reply alpha/)
  assert.doesNotMatch(JSON.stringify(digestEntries), /beta|gamma/)
  const digestHead = (await env.db.query<{ rolling_summary: string | null; turn_count: number }>(
    `SELECT rolling_summary, turn_count FROM session_digest_head WHERE session_id=$1`,
    [fork1Id],
  )).rows[0]
  assert.equal(digestHead?.turn_count, 1)
  assert.doesNotMatch(digestHead?.rolling_summary ?? '', /beta|gamma/)

  // 2) Fork from Turn 3 (latest completed turn, idle) -> marks historicalCut: false
  reset()
  await dev.upsertSession('src_mid_idle', { agentId: 'codex', title: 'Idle two turns' })
  await dev.append('src_mid_idle', [
    { ...ev('src_mid_idle', 'user_message', 1, { input: 'one', evidence: 'conversation' }), receivedAt: 1000 },
    { ...ev('src_mid_idle', 'turn_started', 2), receivedAt: 1010 },
    { ...ev('src_mid_idle', 'text_delta', 3, { text: 'ans one' }), receivedAt: 1020 },
    { ...ev('src_mid_idle', 'turn_ended', 4, { outcome: { kind: 'completed' } }), receivedAt: 1030 },
    { ...ev('src_mid_idle', 'user_message', 5, { input: 'two', evidence: 'conversation' }), receivedAt: 2000 },
    { ...ev('src_mid_idle', 'turn_started', 6), receivedAt: 2010 },
    { ...ev('src_mid_idle', 'text_delta', 7, { text: 'ans two' }), receivedAt: 2020 },
    { ...ev('src_mid_idle', 'turn_ended', 8, { outcome: { kind: 'completed' } }), receivedAt: 2030 },
  ])
  const rLatest = await env.http('POST', '/api/v1/sessions/src_mid_idle/fork', { body: { upToAt: 2030, upToSeq: 8 } })
  assert.equal(rLatest.status, 201, JSON.stringify(rLatest.body))
  assert.equal(forkCalls[0].historicalCut, false, 'selecting the latest completed turn of an idle session is not a historical cut')
  assert.equal(forkCalls[0].upToTurn, 2)
  assert.equal(forkCalls[0].totalCompletedTurns, 2)

  // 3) Invalid upToSeq rejected cleanly
  const badSeq = await env.http('POST', '/api/v1/sessions/src_mid_idle/fork', { body: { upToSeq: 0 } })
  assert.equal(badSeq.status, 400)
})

test('server-side SQL copyForkTimeline preserves lastPreview across silent [NO_REPLY] turns and fast-clones digest entries', async () => {
  reset()
  await dev.upsertSession('src_sql_fast', { agentId: 'codex', title: 'SQL fork fast path' })
  await dev.append('src_sql_fast', [
    { ...ev('src_sql_fast', 'user_message', 1, { input: 'turn 1 question', evidence: 'conversation' }), receivedAt: 1000 },
    { ...ev('src_sql_fast', 'turn_started', 2), receivedAt: 1010 },
    { ...ev('src_sql_fast', 'text_delta', 3, { text: 'visible answer 1' }), receivedAt: 1020 },
    { ...ev('src_sql_fast', 'turn_ended', 4, { outcome: { kind: 'completed' } }), receivedAt: 1030 },
    { ...ev('src_sql_fast', 'turn_started', 5), receivedAt: 2000 },
    { ...ev('src_sql_fast', 'text_delta', 6, { text: '[NO_REPLY]' }), receivedAt: 2010 },
    { ...ev('src_sql_fast', 'turn_ended', 7, { outcome: { kind: 'completed' } }), receivedAt: 2020 },
  ])
  // Seed pre-existing source digest entries so copyForkDigest fast-path executes cleanly
  await env.core.chief.digest.extractImportedSession('src_sql_fast', { truncated: false })
  const r = await env.http('POST', '/api/v1/sessions/src_sql_fast/fork', { body: {} })
  assert.equal(r.status, 201, JSON.stringify(r.body))
  const forkId = r.body.session.id as string
  assert.equal(r.body.session.turnCount, 2)
  assert.equal(r.body.session.lastPreview, 'visible answer 1', 'lastPreview must skip trailing silent [NO_REPLY] turn')
  assert.equal(r.body.session.lastTurnReason, 'done')

  const entries = (await env.db.query<{ turn: number; reply_text: string }>(
    `SELECT turn, reply_text FROM session_digest_entry WHERE session_id=$1 ORDER BY turn ASC`,
    [forkId],
  )).rows
  assert.equal(entries.length, 2, 'copyForkDigest must clone all completed source digest entries')
  assert.match(entries[0]!.reply_text, /visible answer 1/)

  // Verify device-pushed digest entries (`source = 'push'` with device-ledger toSeq=1) are NOT blindly cloned
  // when forking a historical cut — copyForkDigest must reject them and fall back to extractImportedSession.
  await dev.upsertSession('src_push_fallback', { agentId: 'codex', title: 'Push digest fallback' })
  await dev.append('src_push_fallback', [
    { ...ev('src_push_fallback', 'user_message', 1, { input: 'turn 1 real', evidence: 'conversation' }), receivedAt: 1000 },
    { ...ev('src_push_fallback', 'turn_started', 2), receivedAt: 1010 },
    { ...ev('src_push_fallback', 'text_delta', 3, { text: 'real answer 1' }), receivedAt: 1020 },
    { ...ev('src_push_fallback', 'turn_ended', 4, { outcome: { kind: 'completed' } }), receivedAt: 1030 },
  ])
  await env.db.query(
    `INSERT INTO session_digest_entry (session_id, turn, turn_ref, query_text, query_summary, reply_text, reply_summary, reply_len, outcome, source)
     VALUES ('src_push_fallback', 0, '{"fromSeq":1,"toSeq":1}'::jsonb, 'bogus post-cut', 'bogus', 'BOGUS_PUSH_REPLY', 'BOGUS_PUSH_REPLY', 16, 'done', 'push')
     ON CONFLICT (session_id, turn) DO UPDATE SET source='push', reply_text='BOGUS_PUSH_REPLY', turn_ref='{"fromSeq":1,"toSeq":1}'::jsonb`,
  )
  const rPush = await env.http('POST', '/api/v1/sessions/src_push_fallback/fork', { body: {} })
  assert.equal(rPush.status, 201, JSON.stringify(rPush.body))
  const pushForkId = rPush.body.session.id as string
  const pushEntries = (await env.db.query<{ turn: number; reply_text: string }>(
    `SELECT turn, reply_text FROM session_digest_entry WHERE session_id=$1 ORDER BY turn ASC`,
    [pushForkId],
  )).rows
  assert.equal(pushEntries.length, 1)
  assert.match(pushEntries[0]!.reply_text, /real answer 1/, 'copyForkDigest must reject source=push entries and fall back to exact event extraction')
  assert.doesNotMatch(pushEntries[0]!.reply_text, /BOGUS_PUSH_REPLY/)
})
