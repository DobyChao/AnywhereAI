// Cross-device session unread sync: POST /api/v1/sessions/:id/read persists `last_read_at` and fans out `meta` over SSE.
import { test, after, before } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, TestDevice, openSse, waitFor, ev, type Env } from './helpers.ts'

let env: Env, dev: TestDevice, writeToken: string, readToken: string
before(async () => {
  env = await makeEnv()
  const d = await env.pairDevice('read-sync-dev', 'device')
  dev = new TestDevice(env, d.token, 'read-sync-dev')
  await dev.connect()
  writeToken = (await env.pairDevice('desktop-client', 'client', 'write')).token
  readToken = (await env.pairDevice('phone-client', 'client', 'read')).token
})
after(async () => { dev.close(); await env.close() })

test('POST /api/v1/sessions/:id/read persists lastReadAt monotonically and broadcasts meta to other clients', async () => {
  const sid = 'ses_read_sync_1'
  const phoneSse = await openSse(env.base + '/api/v1/client/events', readToken)
  try {
    assert.equal(phoneSse.status, 200)
    await dev.rpc('core.session.upsert', {
      session: { id: sid, agentId: 'agent-1', title: 'Sync test', state: 'idle', startedBy: 'you', writes: false },
    })
    // Simulate a finished turn advancing `lastAt` past creation time
    await new Promise((r) => setTimeout(r, 15))
    await dev.append(sid, [
      ev(sid, 'turn_started', 1, { turnId: 't1' }),
      ev(sid, 'text_delta', 2, { text: 'Task finished', messageId: 'm1' }),
      ev(sid, 'turn_ended', 3, { turnId: 't1', reason: 'done' }),
    ])

    const beforeRes = await env.http('GET', `/api/v1/sessions/${sid}`, { token: readToken })
    assert.equal(beforeRes.status, 200)
    const beforeMeta = (beforeRes.body as { session: { lastAt: number; lastReadAt?: number } }).session
    assert.ok(beforeMeta.lastAt > (beforeMeta.lastReadAt ?? 0), 'finished turn makes session unread before desktop reads it')

    // Desktop marks session read (also test that a wildly future client clock gets clamped)
    const skewedFuture = Date.now() + 60 * 60_000
    const markRes = await env.http('POST', `/api/v1/sessions/${sid}/read`, {
      token: writeToken,
      body: { readAt: skewedFuture },
    })
    assert.equal(markRes.status, 200)
    const marked = (markRes.body as { session: { lastAt: number; lastReadAt?: number } }).session
    assert.ok(typeof marked.lastReadAt === 'number' && marked.lastReadAt >= beforeMeta.lastAt, 'lastReadAt covers the finished turn')
    assert.ok(marked.lastReadAt! <= Date.now() + 5_000, 'skewed future client clock is clamped to server ceiling')

    // Phone SSE stream receives the updated `meta` frame with `lastReadAt`
    await waitFor(
      () => phoneSse.msgs.some((m) => m.type === 'meta' && m.session.id === sid && (m.session.lastReadAt ?? 0) >= beforeMeta.lastAt),
      5000,
    )

    // GET /api/v1/sessions list also returns persisted `lastReadAt` for offline/reloaded clients
    const listRes = await env.http('GET', '/api/v1/sessions?limit=20', { token: readToken })
    assert.equal(listRes.status, 200)
    const listed = (listRes.body as { sessions: Array<{ id: string; lastReadAt?: number }> }).sessions.find((s) => s.id === sid)
    assert.equal(listed?.lastReadAt, marked.lastReadAt)

    // Older readAt never moves watermark backwards
    const staleRes = await env.http('POST', `/api/v1/sessions/${sid}/read`, {
      token: writeToken,
      body: { readAt: 1000 },
    })
    assert.equal(staleRes.status, 200)
    const afterStale = (staleRes.body as { session: { lastReadAt?: number } }).session
    assert.equal(afterStale.lastReadAt, marked.lastReadAt)
  } finally {
    phoneSse.abort()
  }
})

test('lastUnreadAt ignores startup probes, silent [NO_REPLY] wakes, dispatch receipts, subagent chatter, and aborted restarts while firing on real completions', async () => {
  const botSid = 'ses_bot_unread_guard'
  const workSid = 'ses_work_chief_unread'
  const sse = await openSse(env.base + '/api/v1/client/events', readToken)
  try {
    // 1. Create a permanent Bot session (`agentId: 'chief'`) and a Chief-started execution session (`startedBy: 'chief'`)
    await dev.rpc('core.session.upsert', {
      session: { id: botSid, agentId: 'chief', title: 'Anywhere', state: 'idle', startedBy: 'you', writes: false },
    })
    await dev.rpc('core.session.upsert', {
      session: { id: workSid, agentId: 'claude', title: 'Dispatched task', state: 'idle', startedBy: 'chief', writes: true },
    })

    const getMeta = async (id: string) => {
      const r = await env.http('GET', `/api/v1/sessions/${id}`, { token: readToken })
      assert.equal(r.status, 200)
      return (r.body as { session: { lastAt: number; lastReadAt?: number; lastUnreadAt?: number; state: string } }).session
    }

    const botInit = await getMeta(botSid)
    assert.equal(botInit.lastUnreadAt, 0, 'fresh bot session starts with lastUnreadAt=0 (not unread)')

    // 2. Real bot reply advances lastUnreadAt and fans out meta over SSE
    await new Promise((r) => setTimeout(r, 15))
    await dev.append(botSid, [
      ev(botSid, 'turn_started', 1, { turnId: 'bt1' }),
      ev(botSid, 'text_delta', 2, { text: '你好，已为你整理今日安排。', messageId: 'bm1' }),
      ev(botSid, 'turn_ended', 3, { turnId: 'bt1', outcome: { kind: 'completed' } }),
    ])
    const botAfterReply = await getMeta(botSid)
    assert.ok((botAfterReply.lastUnreadAt ?? 0) > (botAfterReply.lastReadAt ?? 0), 'substantive bot reply advances lastUnreadAt past lastReadAt')

    // User reads the bot reply
    const readRes = await env.http('POST', `/api/v1/sessions/${botSid}/read`, {
      token: writeToken,
      body: { readAt: botAfterReply.lastUnreadAt },
    })
    assert.equal(readRes.status, 200)
    const botRead = (readRes.body as { session: { lastAt: number; lastReadAt?: number; lastUnreadAt?: number } }).session
    assert.ok((botRead.lastReadAt ?? 0) >= (botAfterReply.lastUnreadAt ?? 0))

    // 3. Simulated restart: eager-resume emits mode_changed, commands_updated, session_linked, state_changed
    await new Promise((r) => setTimeout(r, 15))
    await dev.append(botSid, [
      ev(botSid, 'mode_changed', 4, { planMode: false, modeId: 'default' }),
      ev(botSid, 'commands_updated', 5, { commands: [{ name: 'help', description: 'Help', source: 'native' }] }),
      ev(botSid, 'session_linked', 6, { parent: 'chief', child: 'bot_proj_1', via: 'tool_call' }),
      ev(botSid, 'state_changed', 7, { state: 'idle' }),
    ])
    const botAfterRestart = await getMeta(botSid)
    assert.equal(botAfterRestart.lastUnreadAt, botRead.lastUnreadAt, 'restart metadata probes must NOT advance lastUnreadAt')
    assert.equal(botAfterRestart.lastAt, botRead.lastAt, 'restart metadata probes while idle must NOT bump lastAt')

    // 4. Child bot / subagent chatter while parent bot is idle must NOT mark parent bot unread or bump lastAt
    await new Promise((r) => setTimeout(r, 15))
    await dev.append(botSid, [
      ev(botSid, 'task_started', 8, { taskId: 'child-run-1', taskType: 'agent', description: 'Project Keeper' }),
      { ...ev(botSid, 'turn_started', 9, {}), agentPath: ['bot_proj_1'] },
      { ...ev(botSid, 'text_delta', 10, { text: 'Child bot working', messageId: 'cm1' }), agentPath: ['bot_proj_1'] },
      { ...ev(botSid, 'turn_ended', 11, { outcome: { kind: 'completed' } }), agentPath: ['bot_proj_1'] },
      ev(botSid, 'task_ended', 12, { taskId: 'child-run-1', status: 'completed' }),
    ])
    const botAfterChild = await getMeta(botSid)
    assert.equal(botAfterChild.lastUnreadAt, botRead.lastUnreadAt, 'child/subagent events must NOT advance parent bot lastUnreadAt')
    assert.equal(botAfterChild.lastAt, botRead.lastAt, 'child/subagent events while parent idle must NOT bump lastAt')

    // 5. Dispatch receipt appended to bot session must NOT mark bot unread
    await new Promise((r) => setTimeout(r, 15))
    await env.store.append(null, botSid, [{
      sessionId: botSid,
      agentPath: [],
      kind: 'message',
      id: 'receipt:req-child-1',
      role: 'agent',
      agentId: 'claude',
      text: 'Child session finished.',
      receivedAt: Date.now(),
      source: { streamId: 'dispatch-receipts', seq: 1 },
    } as never])
    const botAfterReceipt = await getMeta(botSid)
    assert.equal(botAfterReceipt.lastUnreadAt, botRead.lastUnreadAt, 'dispatch receipt must NOT advance bot lastUnreadAt')

    // 6. Silent [NO_REPLY] wake (including split chunks, stray 1-char EOS artifact `[NO_REPLY]根`, and tool call + trailing [NO_REPLY]) must NOT mark bot unread
    await new Promise((r) => setTimeout(r, 15))
    await dev.append(botSid, [
      ev(botSid, 'user_message', 13, { input: '[user_turn_report] child turn finished', evidence: 'conversation', origin: { kind: 'automation', source: 'wake:user_turn_report' } }),
      ev(botSid, 'turn_started', 14, { turnId: 'bt2' }),
      ev(botSid, 'text_delta', 15, { text: '让我记录一下', messageId: 'bm2_pre' }),
      ev(botSid, 'tool_call_started', 16, { callId: 'tc1', tool: 'doc_write' }),
      ev(botSid, 'tool_call_ended', 17, { callId: 'tc1', result: 'ok' }),
      ev(botSid, 'text_delta', 18, { text: '[NO_', messageId: 'bm2_end' }),
      ev(botSid, 'text_delta', 19, { text: 'REPLY]根\n', messageId: 'bm2_end' }),
      ev(botSid, 'turn_ended', 20, { turnId: 'bt2', outcome: { kind: 'completed' } }),
    ])
    const botAfterSilent = await getMeta(botSid)
    assert.equal(botAfterSilent.lastUnreadAt, botRead.lastUnreadAt, 'silent [NO_REPLY] bot wake must NOT advance lastUnreadAt')

    // 7. Zero-text completed turn on a Bot (e.g. suppressed internal update / external silent completion) must NOT mark unread
    await new Promise((r) => setTimeout(r, 15))
    await dev.append(botSid, [
      ev(botSid, 'turn_started', 21, { turnId: 'bt3' }),
      ev(botSid, 'turn_ended', 22, { turnId: 'bt3', outcome: { kind: 'completed' } }),
    ])
    const botAfterEmpty = await getMeta(botSid)
    assert.equal(botAfterEmpty.lastUnreadAt, botRead.lastUnreadAt, 'zero-text bot turn must NOT advance lastUnreadAt')

    // 8. Aborted turn on restart reconciliation must NOT advance lastUnreadAt
    await new Promise((r) => setTimeout(r, 15))
    await dev.append(botSid, [ev(botSid, 'turn_started', 23, { turnId: 'bt4' })])
    await env.store.append(null, botSid, [
      { sessionId: botSid, agentPath: [], kind: 'turn_ended', outcome: { kind: 'aborted' }, receivedAt: Date.now() } as never,
      { sessionId: botSid, agentPath: [], kind: 'notice', tone: 'warn', code: 'E_RUNTIME_RESTARTED', receivedAt: Date.now() } as never,
    ])
    const botAfterAbort = await getMeta(botSid)
    assert.equal(botAfterAbort.lastUnreadAt, botRead.lastUnreadAt, 'aborted restart reconciliation must NOT advance lastUnreadAt')

    // 9. Single-batch completion on a Chief-started execution session DOES advance lastUnreadAt and broadcasts SSE meta!
    const beforeWork = await getMeta(workSid)
    assert.equal(beforeWork.lastUnreadAt, 0)
    await new Promise((r) => setTimeout(r, 15))
    await dev.append(workSid, [
      ev(workSid, 'turn_started', 1, { turnId: 'wt1' }),
      ev(workSid, 'text_delta', 2, { text: 'Implemented feature and verified tests.', messageId: 'wm1' }),
      ev(workSid, 'turn_ended', 3, { turnId: 'wt1', outcome: { kind: 'completed' } }),
    ])
    await waitFor(
      () => sse.msgs.some((m) => m.type === 'meta' && m.session.id === workSid && (m.session.lastUnreadAt ?? 0) > 0),
      5000,
    )
    const afterWork = await getMeta(workSid)
    assert.ok((afterWork.lastUnreadAt ?? 0) > (afterWork.lastReadAt ?? 0), 'single-batch completion on Chief-started session emits meta and advances lastUnreadAt')

    // 10. Non-Bot execution session completing a tool-only (zero-text) turn still advances lastUnreadAt
    await env.http('POST', `/api/v1/sessions/${workSid}/read`, { token: writeToken, body: { readAt: afterWork.lastUnreadAt } })
    const readWork = await getMeta(workSid)
    await new Promise((r) => setTimeout(r, 15))
    await dev.append(workSid, [
      ev(workSid, 'turn_started', 4, { turnId: 'wt2' }),
      ev(workSid, 'tool_call_started', 5, { callId: 'wtc1', tool: 'bash' }),
      ev(workSid, 'tool_call_ended', 6, { callId: 'wtc1', result: 'ok' }),
      ev(workSid, 'turn_ended', 7, { turnId: 'wt2', outcome: { kind: 'completed' } }),
    ])
    const afterWorkToolOnly = await getMeta(workSid)
    assert.ok((afterWorkToolOnly.lastUnreadAt ?? 0) > (readWork.lastReadAt ?? 0), 'non-bot execution session finishing a tool-only turn advances lastUnreadAt')

    // 11. Mid-turn Hub restart recovery: a fresh SessionStore instance inspects persisted events to suppress [NO_REPLY]
    //     and still detect visible text when `turn_ended` arrives after a restart.
    await env.http('POST', `/api/v1/sessions/${botSid}/read`, { token: writeToken, body: { readAt: Math.max(botAfterAbort.lastAt, botAfterAbort.lastUnreadAt ?? 0) } })
    const botBeforeRecovery = await getMeta(botSid)
    await new Promise((r) => setTimeout(r, 15))
    await dev.append(botSid, [
      ev(botSid, 'turn_started', 24, { turnId: 'bt5' }),
      ev(botSid, 'text_delta', 25, { text: '[NO_REPLY]', messageId: 'bm5' }),
    ])
    const { SessionStore } = await import('../src/store/sessions.ts')
    const freshStore = new SessionStore(env.db, env.store.log, env.store.cfg)
    await freshStore.append(null, botSid, [ev(botSid, 'turn_ended', 26, { turnId: 'bt5', outcome: { kind: 'completed' } })])
    const botAfterSilentRecovery = await getMeta(botSid)
    assert.equal(botAfterSilentRecovery.lastUnreadAt, botBeforeRecovery.lastUnreadAt, 'post-restart [NO_REPLY] turn_ended must NOT advance lastUnreadAt')

    await new Promise((r) => setTimeout(r, 15))
    await dev.append(botSid, [
      ev(botSid, 'turn_started', 27, { turnId: 'bt6' }),
      ev(botSid, 'text_delta', 28, { text: '重启后的正常回复', messageId: 'bm6' }),
    ])
    const freshStore2 = new SessionStore(env.db, env.store.log, env.store.cfg)
    await freshStore2.append(null, botSid, [ev(botSid, 'turn_ended', 29, { turnId: 'bt6', outcome: { kind: 'completed' } })])
    const botAfterVisibleRecovery = await getMeta(botSid)
    assert.ok((botAfterVisibleRecovery.lastUnreadAt ?? 0) > (botBeforeRecovery.lastReadAt ?? 0), 'post-restart visible reply turn_ended MUST advance lastUnreadAt')
  } finally {
    sse.abort()
  }
})
