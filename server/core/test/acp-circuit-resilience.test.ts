/**
 * Regression suite for tiered Bot executor circuit breaker resilience and offline auto-recovery:
 *  1. Pre-turn `E_DEVICE_OFFLINE` does NOT trip circuit_open (WakeDispatcher defers cleanly).
 *  2. Transient cold-start `E_AGENT_UNAVAILABLE` tolerates 2 failures (reset on success) and trips on 3rd consecutive failure.
 *  3. Hard `E_UNAUTHENTICATED` trips circuit_open IMMEDIATELY on failure #1 and does NOT auto-clear on reconnect.
 *  4. Mid-run disconnect trips `circuit_open` with `causeCode: 'E_DEVICE_OFFLINE'`, and host reconnect with
 *     executor `state: 'ready'` automatically clears the breaker and replays held wakes!
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, stopShared, TestDevice, ev, waitFor } from './helpers.ts'

after(async () => {
  await stopShared()
})

const ACP_AGENT_DECL = {
  id: 'antigravity',
  kind: 'cli',
  name: 'Antigravity',
  engine: { runtime: 'antigravity' },
  state: 'ready',
  capabilities: {
    fork: 'native',
    ask: ['fork'],
    steer: false,
    queue: { supported: true, durable: false },
    withdraw: false,
    discover: false,
    mcpServers: true,
    transport: 'acp',
  },
}

async function setupAcpProjectBot(env: Awaited<ReturnType<typeof makeEnv>>, dev: TestDevice, deviceId: string, botId: string, sessId: string) {
  const projId = `proj_${botId}`
  const now = Date.now()
  await dev.upsertSession(sessId, { agentId: 'antigravity', title: 'ACP 韧性测试管家', cwd: '/tmp/w' })
  await env.db.query(
    `INSERT INTO projects(id, name, slug, status, device_id, root_path, bot_agent_id, bot_device_id, bot_session_id, created_at, updated_at)
     VALUES ($1, 'ResilienceProj', $2, 'active', $3, '/tmp/w', $4, $3, $5, $6, $6)`,
    [projId, `res-${botId}`, deviceId, botId, sessId, now],
  )
  await env.hub.botRegistry!.upsertBot({
    id: botId,
    kind: 'project',
    name: 'ACP 韧性测试管家',
    projectId: projId,
    executionMode: 'server',
    executorKind: 'acp',
    executorEngine: 'antigravity',
    hostDeviceId: deviceId,
    hostAgentId: 'antigravity',
    primarySessionId: sessId,
  })
  await env.db.query(
    `UPDATE sessions
        SET bot_id = $2, execution_mode = 'server', executor_kind = 'acp', started_by = 'chief', writes = true, permission_mode = 'full'
      WHERE id = $1`,
    [sessId, botId],
  )
}

test('Tiered circuit breaker: pre-turn offline stays healthy, transient E_AGENT_UNAVAILABLE trips on 3rd failure, auth trips immediately', async () => {
  const env = await makeEnv({ AA_DEVICE_OFFLINE_GRACE_MS: '0' })
  const pair = await env.pairDevice('srv-resilience-1')
  const dev = new TestDevice(env, pair.token, 'srv-resilience-1')
  dev.agents = [ACP_AGENT_DECL]
  dev.meta = { role: 'server', executionMode: 'server' }

  let sendBehavior: 'ok' | 'offline' | 'unavailable' | 'unauth' = 'ok'
  dev.handlers.set('node.session.open', (p) => ({
    session: {
      id: p.sessionId, agentId: p.agentId, title: 'ACP 韧性测试管家', cwd: '/tmp/w',
      state: 'idle', startedBy: 'chief', writes: true, queued: 0, privacy: 'normal', kind: 'normal',
      createdAt: Date.now(), lastAt: Date.now(), lastSeq: 0, turnCount: 0,
    },
    engineRef: 'ref_res_1',
  }))
  dev.handlers.set('node.session.list', () => ({ sessions: [] }))
  dev.handlers.set('node.session.send', (p) => {
    if (sendBehavior === 'offline') throw Object.assign(new Error('link dropped pre-send'), { code: 'E_DEVICE_OFFLINE' })
    if (sendBehavior === 'unavailable') throw Object.assign(new Error('cold start timeout'), { code: 'E_AGENT_UNAVAILABLE' })
    if (sendBehavior === 'unauth') throw Object.assign(new Error('token expired'), { code: 'E_UNAUTHENTICATED' })
    return { sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false }
  })

  try {
    await dev.connect()
    const botId = 'session-res-1'
    const sessId = 'ses_res_1'
    await setupAcpProjectBot(env, dev, pair.deviceId, botId, sessId)

    // 1. Pre-turn `E_DEVICE_OFFLINE` must NOT open circuit breaker
    sendBehavior = 'offline'
    await assert.rejects(
      () => env.hub.deliver(sessId, { text: 'pre-turn-offline', when: 'now', origin: { kind: 'automation', source: 'wake:turn_done' } }),
      (e: any) => e?.code === 'E_DEVICE_OFFLINE',
    )
    let bot = await env.hub.botRegistry!.getBot(botId)
    assert.equal(bot?.runtimeHealth, 'healthy', 'pre-turn E_DEVICE_OFFLINE must not trip circuit breaker')

    // 2. Transient `E_AGENT_UNAVAILABLE`: failures #1 and #2 keep breaker closed; success resets counter!
    sendBehavior = 'unavailable'
    for (let i = 1; i <= 2; i++) {
      await assert.rejects(
        () => env.hub.deliver(sessId, { text: `transient-${i}`, when: 'now', origin: { kind: 'automation', source: 'wake:turn_done' } }),
        (e: any) => e?.code === 'E_AGENT_UNAVAILABLE',
      )
      bot = await env.hub.botRegistry!.getBot(botId)
      assert.equal(bot?.runtimeHealth, 'healthy', `transient E_AGENT_UNAVAILABLE #${i} must keep breaker closed`)
    }

    // One successful delivery resets the transient failure streak
    sendBehavior = 'ok'
    const okRes = await env.hub.deliver(sessId, { text: 'recovered-turn', when: 'now', origin: { kind: 'automation', source: 'wake:turn_done' } })
    assert.equal(okRes.landed, 'prompt')

    // Now 2 more failures still stay healthy, and the 3rd consecutive failure trips `circuit_open`!
    sendBehavior = 'unavailable'
    for (let i = 1; i <= 2; i++) {
      await assert.rejects(
        () => env.hub.deliver(sessId, { text: `streak-${i}`, when: 'now', origin: { kind: 'automation', source: 'wake:turn_done' } }),
        (e: any) => e?.code === 'E_AGENT_UNAVAILABLE',
      )
      bot = await env.hub.botRegistry!.getBot(botId)
      assert.equal(bot?.runtimeHealth, 'healthy', `after reset, failure #${i} must still stay healthy`)
    }
    await assert.rejects(
      () => env.hub.deliver(sessId, { text: 'streak-3', when: 'now', origin: { kind: 'automation', source: 'wake:turn_done' } }),
      (e: any) => e?.code === 'E_AGENT_UNAVAILABLE',
    )
    bot = await env.hub.botRegistry!.getBot(botId)
    assert.equal(bot?.runtimeHealth, 'circuit_open', '3rd consecutive transient failure must trip circuit_open')
    assert.equal(bot?.circuitBreaker?.causeCode, 'E_AGENT_UNAVAILABLE')

    // Clear and verify hard `E_UNAUTHENTICATED` still trips IMMEDIATELY on failure #1
    await env.hub.botRegistry!.clearCircuitBreaker(botId)
    sendBehavior = 'unauth'
    await assert.rejects(
      () => env.hub.deliver(sessId, { text: 'auth-fail', when: 'now', origin: { kind: 'user' } }),
      (e: any) => e?.code === 'E_UNAUTHENTICATED',
    )
    bot = await env.hub.botRegistry!.getBot(botId)
    assert.equal(bot?.runtimeHealth, 'circuit_open', 'E_UNAUTHENTICATED must trip immediately on failure #1')
    assert.equal(bot?.circuitBreaker?.causeCode, 'E_UNAUTHENTICATED')

    // Reconnecting the host device MUST NOT auto-clear an `E_UNAUTHENTICATED` circuit breaker!
    const autoCleared = await env.hub.recoverOfflineCircuitBreakersForDevice(pair.deviceId)
    assert.equal(autoCleared, 0)
    bot = await env.hub.botRegistry!.getBot(botId)
    assert.equal(bot?.runtimeHealth, 'circuit_open', 'auth circuit breaker must remain open after reconnect')
  } finally {
    dev.close()
    await env.close()
  }
})

test('Mid-run disconnect E_DEVICE_OFFLINE circuit breaker auto-recovers on host reconnect and replays held wakes', async () => {
  const env = await makeEnv({ AA_DEVICE_OFFLINE_GRACE_MS: '50' })
  const pair = await env.pairDevice('srv-resilience-2')
  const sends: Array<{ sessionId: string; text: string }> = []

  const makeDevice = () => {
    const d = new TestDevice(env, pair.token, 'srv-resilience-2')
    d.agents = [ACP_AGENT_DECL]
    d.meta = { role: 'server', executionMode: 'server' }
    d.handlers.set('node.session.open', (p) => ({
      session: {
        id: p.sessionId, agentId: p.agentId, title: 'ACP 韧性测试管家', cwd: '/tmp/w',
        state: 'idle', startedBy: 'chief', writes: true, queued: 0, privacy: 'normal', kind: 'normal',
        createdAt: Date.now(), lastAt: Date.now(), lastSeq: 0, turnCount: 0,
      },
      engineRef: 'ref_res_2',
    }))
    d.handlers.set('node.session.list', () => ({ sessions: [] }))
    d.handlers.set('node.session.send', (p) => {
      sends.push({ sessionId: p.sessionId, text: p.text })
      return { sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false }
    })
    return d
  }

  let dev1: TestDevice | undefined = makeDevice()
  let dev2: TestDevice | undefined

  try {
    await dev1.connect()
    const botId = 'session-res-offline-2'
    const sessId = 'ses_res_offline_2'
    await setupAcpProjectBot(env, dev1, pair.deviceId, botId, sessId)

    // Put session into `running` state, then drop host link mid-turn
    await dev1.append(sessId, [ev(sessId, 'turn_started', 1)])
    await waitFor(async () => (await env.store.getRow(sessId))?.state === 'running', 3_000)

    dev1.terminate()
    dev1 = undefined

    // Wait for offline grace -> Hub trips breaker with `causeCode: 'E_DEVICE_OFFLINE'`
    await waitFor(async () => {
      const b = await env.hub.botRegistry!.getBot(botId)
      return b?.runtimeHealth === 'circuit_open' && b.circuitBreaker?.causeCode === 'E_DEVICE_OFFLINE'
    }, 5_000)

    // Enqueue a wake while offline & circuit_open -> stays pending
    await env.core.chief.wakes.enqueue({
      kind: 'turn_done',
      text: 'HELD_WAKE_REPLAYED_ON_RECONNECT',
      priority: 80,
      targetAgentId: botId,
      dedupeKey: 'res_offline_held_wake',
    })
    await new Promise((r) => setTimeout(r, 150))
    const held = (await env.db.query<{ status: string }>(`SELECT status FROM chief_wakes WHERE dedupe_key = 'res_offline_held_wake'`)).rows[0]
    assert.equal(held?.status, 'pending')

    // Reconnect the SAME host device with `antigravity` ready -> breaker auto-clears & held wake flushes!
    dev2 = makeDevice()
    await dev2.connect()

    await waitFor(async () => {
      const b = await env.hub.botRegistry!.getBot(botId)
      return b?.runtimeHealth === 'healthy' && !b.circuitBreaker
    }, 5_000)

    await waitFor(
      () => sends.some((s) => s.sessionId === sessId && s.text.includes('HELD_WAKE_REPLAYED_ON_RECONNECT')),
      6_000,
    )

    const snap = await env.http('GET', `/api/v1/sessions/${encodeURIComponent(sessId)}/snapshot`)
    const evs = (snap.body?.events ?? []) as Array<{ kind?: string; code?: string }>
    assert.ok(evs.some((e) => e.kind === 'notice' && e.code === 'E_BOT_EXECUTOR_RECOVERED'), 'Expected recovery notice in timeline')
  } finally {
    dev1?.close()
    dev2?.close()
    await env.close()
  }
})
