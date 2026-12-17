/**
 * End-to-end verification of Chief/Bot executor switching across machines & the Platform Handoff Document mechanism:
 *  1. Vault Handoff Document creation (`bots/chief/handoffs/...`) readable via `anywhere-memory` MCP `doc_read`,
 *     combining `session_digest_entry` + unsummarized tail `session_events` (`user_message.input`, `text_delta`),
 *     without bumping `preserved.lastSeq`.
 *  2. Fixed `buildPostRebindHandoffSnapshot` + durable one-time consumption (`handoff_acked_at`) surviving Core restart.
 *  3. Graceful outgoing handover (`gracefulHandoff: true`) capturing outgoing agent's handover memo + timeout fallback.
 *  4. Silent incoming takeover wake (`notifyNewExecutor: true`) enqueueing `executor_handoff` wake & delivering cleanly.
 *  5. Cold-start Chief switch auto-creating a durable primary session (`writes=true`, `permission_mode='full'`).
 *  6. SSH Relay device hard rejection (`422 E_CAPABILITY_UNSUPPORTED`, `ssh_relay_unsupported`).
 *  7. DB-backed isolated executor token revocation surviving empty in-memory cache (Core restart).
 *  8. Truthful `GET /api/v1/agents` capabilities/state overlay for switched Chief (local CLI & external MCP).
 *  9. Stale model/effort clearing on engine change + forwarding explicit model/effort on isolated reopen.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { makeEnv, TestDevice, nodeHello, ev, waitFor, type Env } from './helpers.ts'
import { buildNodeInjectionAck, formatContextEnvelope } from '../../../node/src/bot-runtime-client.ts'

const decl = (id: string, kind: string, name?: string, extra: Record<string, unknown> = {}) => ({
  ...(nodeHello().agents[0] as Record<string, unknown>),
  id,
  kind,
  ...(name ? { name } : {}),
  ...extra,
})

async function setupServerHost(env: Env, name = 'cloud-server') {
  const pair = await env.pairDevice(name)
  const device = new TestDevice(env, pair.token, name)
  device.meta = { capabilities: ['chief', 'dsh-host', 'server-bot-host'] }
  device.agents = [
    decl('chief', 'super', 'Anywhere', {
      engine: { runtime: 'dsh', model: 'dsh-default' },
      capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false, unifiedWakes: true }, withdraw: true, discover: false, mcpServers: true },
    }),
  ]
  const sends: any[] = []
  const opens: any[] = []
  let handoverReplyText: string | null = null
  let handoverDelayMs = 0

  device.handlers.set('node.lease.acquire', (p: any) => ({ granted: true, lease: { leaseId: `ls_${p.sessionId}`, deviceId: pair.deviceId, cwd: p.cwd ?? '/tmp', sessionId: p.sessionId, acquiredAt: Date.now() } }))
  device.handlers.set('node.lease.release', () => ({ released: true }))
  device.handlers.set('node.session.open', (p: any) => {
    opens.push(p)
    return {
      session: {
        id: p.sessionId,
        agentId: p.agentId,
        title: p.title ?? 'Anywhere',
        state: 'idle',
        startedBy: 'you',
        writes: p.writes ?? true,
        engineRef: `dsh_eng_${p.sessionId}`,
      },
      engineRef: `dsh_eng_${p.sessionId}`,
    }
  })
  device.handlers.set('node.session.list', () => ({ sessions: [] }))
  device.handlers.set('node.session.stop', () => ({ stopped: true }))
  device.handlers.set('node.session.send', (p: any) => {
    sends.push(p)
    if (handoverReplyText !== null && p.origin?.source === 'executor_handoff_request') {
      const reply = handoverReplyText
      const run = () => {
        const ts = Date.now()
        void device.append(p.sessionId, [
          ev(p.sessionId, 'text_delta', 9001, { text: reply }),
          ev(p.sessionId, 'turn_ended', 9002, { outcome: { kind: 'completed' }, receivedAt: ts }),
        ]).catch(() => undefined)
      }
      if (handoverDelayMs > 0) setTimeout(run, handoverDelayMs)
      else setTimeout(run, 25)
    }
    return { sessionId: p.sessionId, landed: 'prompt', queued: false, inputId: p.inputId }
  })

  await device.connect()
  return {
    device,
    deviceId: pair.deviceId,
    sends,
    opens,
    setHandoverReply: (text: string | null, delayMs = 0) => {
      handoverReplyText = text
      handoverDelayMs = delayMs
    },
  }
}

async function setupLocalCliHost(env: Env, name = 'macbook-pro', opts: { transport?: string; steer?: boolean } = {}) {
  const pair = await env.pairDevice(name)
  const device = new TestDevice(env, pair.token, name)
  device.meta = {
    capabilities: ['local-bot-host', 'bot-runtime-isolation'],
    ...(opts.transport ? { transport: opts.transport } : {}),
  }
  device.agents = [
    decl('claude', 'cli', 'Claude Code', {
      state: 'ready',
      engine: { runtime: 'claude', model: 'claude-sonnet-4-6' },
      capabilities: {
        fork: 'none',
        ask: ['digest'],
        steer: opts.steer ?? false,
        queue: { supported: true, durable: false },
        withdraw: true,
        discover: false,
        mcpServers: true,
      },
    }),
  ]
  const sends: Array<{ params: any; effectivePrompt: string }> = []
  const opens: any[] = []
  let autoCompleteSeq = 100

  device.handlers.set('node.lease.acquire', (p: any) => ({ granted: true, lease: { leaseId: `ls_${p.sessionId}`, deviceId: pair.deviceId, cwd: p.cwd ?? '/tmp', sessionId: p.sessionId, acquiredAt: Date.now() } }))
  device.handlers.set('node.lease.release', () => ({ released: true }))
  device.handlers.set('node.session.open', (p: any) => {
    opens.push(p)
    return {
      session: {
        id: p.sessionId,
        agentId: p.agentId,
        title: p.title ?? 'Anywhere',
        state: 'idle',
        startedBy: 'you',
        writes: p.writes ?? true,
        engineRef: `claude_eng_${p.sessionId}`,
      },
      engineRef: `claude_eng_${p.sessionId}`,
    }
  })
  device.handlers.set('node.session.list', () => ({ sessions: [] }))
  device.handlers.set('node.session.stop', () => ({ stopped: true }))
  device.handlers.set('node.session.send', (p: any) => {
    const prefix = p.contextEnvelope ? formatContextEnvelope(p.contextEnvelope) : ''
    const effectivePrompt = prefix ? `${prefix}\n\n${p.text}` : p.text
    sends.push({ params: p, effectivePrompt })
    const injectionAck = p.contextEnvelope
      ? buildNodeInjectionAck(p.contextEnvelope, {
          mcpServersSupported: true,
          liveVerified: true,
          isolated: true,
          mountedTools: p.contextEnvelope.expectedTools ?? [],
          mountedMemoryTools: p.contextEnvelope.expectedMemoryTools ?? [],
          mcpServerStatuses: [
            { name: 'anywhere', status: 'connected' },
            { name: 'anywhere-memory', status: 'connected' },
          ],
        })
      : undefined
    const s1 = ++autoCompleteSeq
    const s2 = ++autoCompleteSeq
    setTimeout(() => {
      void device.append(p.sessionId, [
        ev(p.sessionId, 'text_delta', s1, { text: '[NO_REPLY]' }),
        ev(p.sessionId, 'turn_ended', s2, { outcome: { kind: 'completed' } }),
      ]).catch(() => undefined)
    }, 15)
    return {
      sessionId: p.sessionId,
      landed: 'prompt',
      queued: false,
      inputId: p.inputId,
      ...(injectionAck ? { injectionAck } : {}),
    }
  })

  await device.connect()
  return { device, deviceId: pair.deviceId, sends, opens }
}

test('Chief switch generates Vault handoff doc, captures graceful handover memo, delivers silent takeover wake, and consumes handoff exactly once across restarts', async () => {
  const env = await makeEnv({})
  try {
    const srv = await setupServerHost(env, 'cloud-dsh')
    const mac = await setupLocalCliHost(env, 'dev-macbook', { steer: false })

    // Open Chief's primary session on server DSH
    const openRes = await env.http('POST', '/api/v1/sessions', {
      body: { deviceId: srv.deviceId, agentId: 'chief', title: 'Anywhere 总管' },
    })
    assert.equal(openRes.status, 201)
    const sesId = openRes.body.session.id as string
    await env.core.botRegistry.bindPrimarySession('chief', sesId, srv.deviceId, 'chief')
    // Set a DSH model on chief so we verify engine change clears stale model/effort!
    await env.http('PATCH', '/api/v1/bots/chief', { body: { model: 'dsh-default', effort: 'high' } })

    // Seed BOTH a compacted digest entry (seq 1..2) AND unsummarized tail events (seq 3..5)
    await srv.device.append(sesId, [
      ev(sesId, 'user_message', 1, { input: '第一轮：帮我整理本周发布清单', evidence: 'acknowledged' }),
      ev(sesId, 'text_delta', 2, { text: '已整理发布清单，共 3 项待确认。' }),
      ev(sesId, 'turn_ended', 3, { outcome: { kind: 'completed' } }),
    ])
    await env.db.query(
      `INSERT INTO session_digest_entry (session_id, turn, started_at, ended_at, query_summary, reply_summary, outcome, turn_ref)
       VALUES ($1, 1, $2, $3, $4, $5, 'done', $6::jsonb)`,
      [sesId, Date.now() - 60_000, Date.now() - 55_000, '帮我整理本周发布清单', '已整理发布清单，共 3 项待确认。', JSON.stringify({ fromSeq: 1, toSeq: 3 })],
    )
    // Newer unsummarized tail turn (no digest row yet!) — tests our fix of `user_message.input` + `text_delta`!
    await srv.device.append(sesId, [
      ev(sesId, 'user_message', 4, { input: '[Anywhere Pre-Turn Context]\nOLD_NOISE\n[/Anywhere Pre-Turn Context]\n\n把灰度比例改成 25%，明天上午发验收卡', evidence: 'acknowledged' }),
      ev(sesId, 'text_delta', 5, { text: '好的，已记录灰度比例 25%，明天上午准备发验收卡。' }),
      ev(sesId, 'turn_ended', 6, { outcome: { kind: 'completed' } }),
    ])

    // Seed an open acceptance card & an active chief task
    const now = Date.now()
    await env.db.query(
      `INSERT INTO acceptances (id, card_kind, title, status, owner_session_id, created_at, updated_at)
       VALUES ('acc_handoff_1', 'acceptance', '灰度 25% 上线前核对', 'pending', $1, $2, $2)`,
      [sesId, now],
    )
    await env.db.query(
      `INSERT INTO tasks (id, title, goal, state, agent_id, origin, created_by, started_at, updated_at)
       VALUES ('tsk_handoff_1', '监控灰度错误率', '保持 5xx < 0.1%', 'running', 'chief', 'chief', 'chief', $1, $1)`,
      [now],
    )

    // Configure outgoing server DSH to reply to graceful handover request!
    srv.setHandoverReply('### 交接备忘\n- 灰度比例已定为 **25%**，待明天上午发验收卡 `acc_handoff_1`。\n- 正在运行监控任务 `tsk_handoff_1`，请继续跟进。')

    // Pause wakeDispatcher briefly so we inspect the enqueued wake cleanly before delivery
    await env.core.chief.wakeDispatcher.stop()

    // Execute switch: server/dsh -> local/claude with gracefulHandoff + notifyNewExecutor!
    const sw = await env.http('POST', '/api/v1/bots/chief/switch-mode', {
      body: {
        executionMode: 'local',
        executorKind: 'local-cli',
        targetDeviceId: mac.deviceId,
        targetAgentId: 'claude',
        reason: '切到本机 Claude 担任总管',
        gracefulHandoff: true,
        handoffTimeoutMs: 5000,
        notifyNewExecutor: true,
      },
    })
    assert.equal(sw.status, 200, JSON.stringify(sw.body))
    assert.equal(sw.body.sessionRebound, true)
    assert.equal(sw.body.handoff.mode, 'graceful')
    assert.equal(sw.body.handoff.outgoingSummaryCaptured, true)
    assert.equal(sw.body.handoff.wakeEnqueued, true)
    assert.ok(typeof sw.body.handoff.wakeId === 'number')
    const docPath = sw.body.handoff.docPath as string
    assert.match(docPath, /^bots\/chief\/handoffs\/\d{4}-\d{2}-\d{2}-sw_/)

    // 1. Verify stale DSH model & effort were cleared on engine change!
    assert.equal(sw.body.bot.model, null)
    assert.equal(sw.body.bot.effort, null)
    assert.equal(mac.opens[0]?.model, undefined, 'must NOT forward stale dsh-default model to Claude')

    // 2. Verify Vault handoff document exists, contains outgoing memo + BOTH digested & unsummarized turns + card + task, and strips [Anywhere Pre-Turn Context]!
    const docRes = await env.http('GET', `/api/v1/docs/${docPath.split('/').map(encodeURIComponent).join('/')}`)
    assert.equal(docRes.status, 200, JSON.stringify(docRes.body))
    const docBody = (docRes.body.doc?.body ?? docRes.body.body) as string
    assert.ok(docBody.includes('灰度比例已定为 **25%**'), 'Vault doc includes outgoing agent handover memo')
    assert.ok(docBody.includes('帮我整理本周发布清单'), 'Vault doc includes digested turn')
    assert.ok(docBody.includes('把灰度比例改成 25%，明天上午发验收卡'), 'Vault doc includes unsummarized tail user_message.input')
    assert.ok(docBody.includes('好的，已记录灰度比例 25%'), 'Vault doc includes unsummarized tail text_delta')
    assert.ok(!docBody.includes('OLD_NOISE'), 'Vault doc strips [Anywhere Pre-Turn Context]')
    assert.ok(docBody.includes('acc_handoff_1'), 'Vault doc includes open acceptance card')
    assert.ok(docBody.includes('tsk_handoff_1'), 'Vault doc includes active task')
    assert.ok(docBody.includes('[[bots/chief/memory]]'), 'Vault doc links Bot memory')

    // 3. Verify incoming executor's isolated Bot token can read the handoff doc via `anywhere-memory` MCP `doc_read`!
    const botToken = await env.core.hub.ensureExecutorBotToken('chief', mac.deviceId, 'claude')
    const mcpRead = await env.http('POST', '/api/v1/bots/chief/mcp', {
      token: botToken,
      body: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'doc_read', arguments: { path: docPath } },
      },
    })
    assert.equal(mcpRead.status, 200, JSON.stringify(mcpRead.body))
    assert.ok(JSON.stringify(mcpRead.body).includes('灰度比例已定为 **25%**'), 'incoming executor can doc_read handoff doc via anywhere-memory MCP')

    // 4. Verify GET /api/v1/agents reports truthful switched capabilities (steer=false from local claude, NOT stale DSH steer=true)!
    const agentsRes = await env.http('GET', '/api/v1/agents')
    assert.equal(agentsRes.status, 200)
    const chiefAgent = (agentsRes.body.agents as any[]).find((a) => a.kind === 'super')
    assert.ok(chiefAgent, 'Chief agent listed in GET /api/v1/agents')
    assert.equal(chiefAgent.deviceId, mac.deviceId)
    assert.equal(chiefAgent.executorKind, 'local-cli')
    assert.equal(chiefAgent.capabilities.steer, false, 'Chief capabilities reflect switched Claude steer=false')
    assert.equal(chiefAgent.delivery.interrupt, false, 'Chief delivery.interrupt reflects switched Claude')

    // 5. Verify silent takeover wake delivers to local Claude WITH the handoff section in contextEnvelope, and marks handoff_acked_at!
    env.core.chief.wakeDispatcher.start()
    await waitFor(() => mac.sends.length >= 1, 5000)
    const firstSend = mac.sends[0]!
    assert.equal(firstSend.params.hidden, true, 'takeover wake delivered with hidden=true')
    assert.ok(firstSend.effectivePrompt.includes(docPath), 'takeover wake references Vault handoff doc path')
    assert.ok(firstSend.effectivePrompt.includes('doc_read'), 'takeover wake instructs incoming executor to doc_read handoff doc')
    assert.ok(firstSend.effectivePrompt.includes('不要输出 `[NO_REPLY]`'), 'takeover wake asks incoming executor for concise visible confirmation')
    assert.ok(firstSend.effectivePrompt.includes('沙盒隔离边界'), 'isolated CLI/ACP role contract includes sandbox boundary clause')
    const handoffSection = firstSend.params.contextEnvelope.sections.find((s: any) => s.kind === 'handoff')
    assert.ok(handoffSection, 'first turn after switch injects handoff section')
    assert.ok(handoffSection.text.includes(docPath), 'handoff section links Vault handoff doc')
    assert.ok(handoffSection.text.includes('把灰度比例改成 25%'), 'handoff section includes unsummarized tail turn')
    assert.ok(handoffSection.text.includes('灰度比例已定为 **25%**'), 'handoff section includes outgoing memo')

    // Check DB: wait for `hub.deliver` to process the returned `injectionAck` and record `handoff_acked_at`!
    await waitFor(async () => {
      const r = await env.db.query<{ handoff_acked_at: string | null }>(
        `SELECT handoff_acked_at FROM bot_execution_switches WHERE id = $1`,
        [sw.body.switchId],
      )
      return r.rows[0]?.handoff_acked_at !== null
    }, 4000)
    const swRow = (await env.db.query<{ handoff_acked_at: string | null; handoff_doc_path: string | null }>(
      `SELECT handoff_acked_at, handoff_doc_path FROM bot_execution_switches WHERE id = $1`,
      [sw.body.switchId],
    )).rows[0]
    assert.equal(swRow?.handoff_doc_path, docPath)
    assert.ok(swRow?.handoff_acked_at !== null, 'handoff_acked_at durably recorded after clean injectionAck')

    // 6. Simulate Core restart (`clearSessionInjectionState`) -> next turn MUST NOT re-inject the already-consumed handoff!
    env.core.hub.clearSessionInjectionState(sesId)
    const msgRes = await env.http('POST', `/api/v1/sessions/${encodeURIComponent(sesId)}/messages`, {
      body: { text: '你好，继续推进灰度吧', when: 'now', clientMessageId: randomUUID() },
    })
    assert.equal(msgRes.status, 202)
    assert.equal(mac.sends.length, 2)
    const secondSections = mac.sends[1]!.params.contextEnvelope.sections as Array<{ kind: string }>
    assert.equal(secondSections.some((s) => s.kind === 'handoff'), false, 'consumed handoff must NOT re-inject after Core restart')

    // 7. Verify DB-backed executor token revocation survives empty in-memory cache (Core restart)!
    await waitFor(async () => (await env.core.store.getRow(sesId))?.state === 'idle', 3000)
    ;(env.core.hub as unknown as { executorBotTokens: Map<string, unknown> }).executorBotTokens.clear()
    const swBack = await env.http('POST', '/api/v1/bots/chief/switch-mode', {
      body: {
        executionMode: 'server',
        executorKind: 'dsh-builtin',
        targetDeviceId: srv.deviceId,
        targetAgentId: 'chief',
        reason: '切回服务端默认执行器',
      },
    })
    assert.equal(swBack.status, 200)
    const revokedCheck = await env.http('POST', '/api/v1/bots/chief/mcp', {
      token: botToken,
      body: { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    })
    assert.equal(revokedCheck.status, 401, 'old isolated executor token MUST be revoked even after Core restart cleared in-memory cache')
  } finally {
    await env.close()
  }
})

test('Cold-start Chief switch auto-creates primary session, SSH Relay devices are hard-rejected, and model/effort propagate after switch', async () => {
  const env = await makeEnv({})
  try {
    const mac = await setupLocalCliHost(env, 'native-mac', { steer: false })
    const sshRelay = await setupLocalCliHost(env, 'ssh-devbox', { transport: 'ssh-relay', steer: false })

    // 1. SSH Relay device MUST be rejected in both candidate listing and direct switch-mode!
    const execs = await env.http('GET', '/api/v1/bots/chief/executors')
    assert.equal(execs.status, 200)
    const sshCand = (execs.body.candidates as any[]).find((c) => c.deviceId === sshRelay.deviceId)
    assert.ok(sshCand, 'SSH relay candidate is visible so user sees explicit reason')
    assert.equal(sshCand.selectable, false)
    assert.ok(
      sshCand.capabilityParity.rejectedReasons.some((r: string) => r.includes('ssh_relay_unsupported')),
      `expected ssh_relay_unsupported, got ${JSON.stringify(sshCand.capabilityParity.rejectedReasons)}`,
    )

    const sshSw = await env.http('POST', '/api/v1/bots/chief/switch-mode', {
      body: {
        executionMode: 'local',
        executorKind: 'local-cli',
        targetDeviceId: sshRelay.deviceId,
        targetAgentId: 'claude',
      },
    })
    assert.equal(sshSw.status, 422, `SSH relay switch must be rejected with 422, got ${sshSw.status}`)
    assert.equal(sshSw.body.error.code, 'E_CAPABILITY_UNSUPPORTED')

    // 2. Cold-start Chief switch (no prior primary session exists!) auto-creates durable primary session!
    const chiefBefore = await env.core.botRegistry.getBot('chief')
    assert.equal(chiefBefore?.primarySessionId ?? null, null)

    const coldSw = await env.http('POST', '/api/v1/bots/chief/switch-mode', {
      body: {
        executionMode: 'local',
        executorKind: 'local-cli',
        targetDeviceId: mac.deviceId,
        targetAgentId: 'claude',
        gracefulHandoff: true, // cold start has 0 turns -> cleanly falls back to platform_snapshot!
      },
    })
    assert.equal(coldSw.status, 200, JSON.stringify(coldSw.body))
    assert.ok(typeof coldSw.body.sessionId === 'string' && coldSw.body.sessionId.startsWith('ses_'), 'cold-start switch auto-creates primary session')
    assert.equal(coldSw.body.bot.primarySessionId, coldSw.body.sessionId)
    assert.equal(coldSw.body.handoff.mode, 'platform_snapshot')
    assert.equal(coldSw.body.handoff.outgoingSummaryCaptured, false)
    assert.ok(coldSw.body.handoff.docPath, 'handoff doc still archived on cold-start switch')

    const createdSess = await env.core.store.getRow(coldSw.body.sessionId)
    assert.equal(createdSess?.writes, true)
    assert.equal(createdSess?.permission_mode, 'full')
    assert.equal(createdSess?.bot_id, 'chief')

    // 3. After switching to Claude, explicitly setting Claude model & effort propagates to `node.session.open`!
    mac.device.handlers.set('node.session.configure', (p: any) => ({
      session: { id: p.sessionId, agentId: 'claude', title: 'Anywhere', state: 'idle', startedBy: 'you', writes: true, model: p.model, effort: p.effort },
    }))
    const patched = await env.http('PATCH', '/api/v1/bots/chief', {
      body: { model: 'claude-opus-4-6', effort: 'max' },
    })
    assert.equal(patched.status, 200, JSON.stringify(patched.body))
    mac.opens.length = 0
    await env.core.hub.ensureDeviceSession(coldSw.body.sessionId, { forceOpen: true })
    assert.equal(mac.opens.length, 1)
    assert.equal(mac.opens[0]?.model, 'claude-opus-4-6', 'explicit Claude model forwarded to isolated node.session.open')
    assert.equal(mac.opens[0]?.effort, 'max', 'explicit effort forwarded to isolated node.session.open')
  } finally {
    await env.close()
  }
})

test('Hub proactively re-hydrates botRuntime via node.session.open after DeviceNode reconnect even when node.session.list still contains the persisted session', async () => {
  const env = await makeEnv({})
  let link1: { device: TestDevice; opens: any[]; sends: any[] } | undefined
  let link2: { device: TestDevice; opens: any[]; sends: any[] } | undefined
  try {
    const pair = await env.pairDevice('mac-restart-host')

    const attachRestartableDevice = async (opts: { listIncludesSessionId?: string }) => {
      const device = new TestDevice(env, pair.token, 'mac-restart-host')
      device.meta = { capabilities: ['local-bot-host', 'bot-runtime-isolation'] }
      device.agents = [
        decl('claude', 'cli', 'Claude Code', {
          state: 'ready',
          engine: { runtime: 'claude', model: 'claude-sonnet-4-6' },
          capabilities: {
            fork: 'none',
            ask: ['digest'],
            steer: false,
            queue: { supported: true, durable: false },
            withdraw: true,
            discover: false,
            mcpServers: true,
          },
        }),
      ]
      const opens: any[] = []
      const sends: any[] = []
      const hydrated = new Set<string>()
      let seq = 100

      device.handlers.set('node.lease.acquire', (p: any) => ({
        granted: true,
        lease: { leaseId: `ls_${p.sessionId}`, deviceId: pair.deviceId, cwd: p.cwd ?? '/tmp', sessionId: p.sessionId, acquiredAt: Date.now() },
      }))
      device.handlers.set('node.lease.release', () => ({ released: true }))
      device.handlers.set('node.session.stop', () => ({ stopped: true }))
      device.handlers.set('node.session.list', () => ({
        sessions: opts.listIncludesSessionId
          ? [{ id: opts.listIncludesSessionId, agentId: 'claude', title: 'Anywhere', state: 'idle', startedBy: 'you', writes: true, engineRef: `claude_eng_${opts.listIncludesSessionId}` }]
          : [],
      }))
      device.handlers.set('node.session.open', (p: any) => {
        opens.push(p)
        if (p.botRuntime?.botId) hydrated.add(p.sessionId)
        return {
          session: {
            id: p.sessionId,
            agentId: p.agentId,
            title: p.title ?? 'Anywhere',
            state: 'idle',
            startedBy: 'you',
            writes: p.writes ?? true,
            engineRef: p.engineRef ?? `claude_eng_${p.sessionId}`,
          },
          engineRef: p.engineRef ?? `claude_eng_${p.sessionId}`,
        }
      })
      device.handlers.set('node.session.send', (p: any) => {
        if (!hydrated.has(p.sessionId)) {
          const err: any = new Error('isolated bot session requires reopen with botRuntime')
          err.code = 'E_SESSION_NOT_FOUND'
          err.details = { sessionId: p.sessionId, reason: 'bot_runtime_missing' }
          throw err
        }
        sends.push(p)
        const s1 = ++seq
        const s2 = ++seq
        setTimeout(() => {
          void device.append(p.sessionId, [
            ev(p.sessionId, 'text_delta', s1, { text: 'HYDRATED_OK' }),
            ev(p.sessionId, 'turn_ended', s2, { outcome: { kind: 'completed' }, receivedAt: Date.now() }),
          ]).catch(() => undefined)
        }, 10)
        return {
          sessionId: p.sessionId,
          landed: 'prompt',
          queued: false,
          inputId: p.inputId,
          ...(p.contextEnvelope
            ? {
                injectionAck: buildNodeInjectionAck(p.contextEnvelope, {
                  mcpServersSupported: true,
                  liveVerified: true,
                  isolated: true,
                  mountedTools: p.contextEnvelope.expectedTools ?? [],
                  mountedMemoryTools: p.contextEnvelope.expectedMemoryTools ?? [],
                  mcpServerStatuses: [
                    { name: 'anywhere', status: 'connected' },
                    { name: 'anywhere-memory', status: 'connected' },
                  ],
                }),
              }
            : {}),
        }
      })
      await device.connect()
      return { device, opens, sends }
    }

    // 1. Switch Chief to local-cli Claude and verify initial open + turn
    link1 = await attachRestartableDevice({})
    const sw = await env.http('POST', '/api/v1/bots/chief/switch-mode', {
      body: {
        executionMode: 'local',
        executorKind: 'local-cli',
        targetDeviceId: pair.deviceId,
        targetAgentId: 'claude',
      },
    })
    assert.equal(sw.status, 200, JSON.stringify(sw.body))
    const sessionId = sw.body.sessionId as string
    assert.ok(sessionId)

    const m1 = await env.http('POST', `/api/v1/sessions/${sessionId}/messages`, {
      body: { inputId: randomUUID(), text: 'first turn on link 1', when: 'now' },
    })
    assert.equal(m1.status, 202, JSON.stringify(m1.body))
    await waitFor(() => (link1?.sends.length ?? 0) === 1, 5000)
    assert.equal(link1!.opens.length, 1, 'initial turn opens session once with botRuntime')
    assert.equal(link1!.opens[0]?.botRuntime?.botId, 'chief')

    // A second turn on the SAME link reuses the hydrated session without redundant node.session.open
    const m2 = await env.http('POST', `/api/v1/sessions/${sessionId}/messages`, {
      body: { inputId: randomUUID(), text: 'second turn on link 1', when: 'now' },
    })
    assert.equal(m2.status, 202, JSON.stringify(m2.body))
    await waitFor(() => (link1?.sends.length ?? 0) === 2, 5000)
    assert.equal(link1!.opens.length, 1, 'same link must NOT redundantly re-open hydrated Bot session')

    // 2. Simulate DeviceNode restart: close link1 and reconnect link2 whose node.session.list STILL lists sessionId
    await link1!.device.close()
    link1 = undefined
    link2 = await attachRestartableDevice({ listIncludesSessionId: sessionId })

    // Even non-force ensureDeviceSession MUST re-open with botRuntime on the new link!
    const m3 = await env.http('POST', `/api/v1/sessions/${sessionId}/messages`, {
      body: { inputId: randomUUID(), text: 'turn after device restart', when: 'now' },
    })
    assert.equal(m3.status, 202, JSON.stringify(m3.body))
    await waitFor(() => (link2?.sends.length ?? 0) === 1, 5000)
    assert.equal(link2!.opens.length, 1, 'Hub MUST proactively call node.session.open with botRuntime on new link BEFORE node.session.send')
    assert.equal(link2!.opens[0]?.botRuntime?.botId, 'chief')
    assert.equal(link2!.opens[0]?.mode, 'resume', 'reopen preserves resume mode and engineRef')
    assert.equal(link2!.opens[0]?.engineRef, `claude_eng_${sessionId}`)

    // 3. Updating per-Bot executor auth invalidates hydration cache so next turn pushes fresh credentials via node.session.open
    const putAuth = await env.http('PUT', '/api/v1/bots/chief/executor-auth', {
      body: { engine: 'claude', apiKey: 'sk-ant-updated-bot-key' },
    })
    assert.equal(putAuth.status, 200, JSON.stringify(putAuth.body))
    const m4 = await env.http('POST', `/api/v1/sessions/${sessionId}/messages`, {
      body: { inputId: randomUUID(), text: 'turn after executor-auth update', when: 'now' },
    })
    assert.equal(m4.status, 202, JSON.stringify(m4.body))
    await waitFor(() => (link2?.sends.length ?? 0) === 2, 5000)
    assert.equal(link2!.opens.length, 2, 'executor-auth update clears hydration cache and forces reopen with new credentials')
    assert.equal(link2!.opens[1]?.botRuntime?.providerAuth?.apiKey, 'sk-ant-updated-bot-key')
  } finally {
    try { await link1?.device.close() } catch { /* ignore */ }
    try { await link2?.device.close() } catch { /* ignore */ }
    await env.close()
  }
})

test('Chief & custom bots default to full permissionMode, PATCH persists & syncs to DSH/local-cli, and monitor/reporter stay locked', async () => {
  const env = await makeEnv({})
  try {
    const srv = await setupServerHost(env)
    const mac = await setupLocalCliHost(env, 'perm-mac', { steer: false })
    const configures: any[] = []
    srv.device.handlers.set('node.session.configure', (p: any) => {
      configures.push(p)
      return { ok: true, permissionMode: p.permissionMode, modeId: p.modeId, planMode: false, hotSwitched: true }
    })

    // 1. Chief defaults to 'full' across registry, host export, and GET /api/v1/agents
    const chiefDetail = await env.http('GET', '/api/v1/bots/chief')
    assert.equal(chiefDetail.status, 200)
    assert.equal(chiefDetail.body.bot.permissionMode, 'full')

    const agents0 = await env.http('GET', '/api/v1/agents')
    assert.equal(agents0.status, 200)
    const chiefAgent0 = (agents0.body.agents as any[]).find((a) => a.id === 'chief' || a.kind === 'super')
    assert.equal(chiefAgent0?.permissionMode, 'full')
    assert.equal(chiefAgent0?.defaultPermission, 'full')

    // Ensure Chief has a primary DSH session bound to server host
    const createdPrimary = await env.core.store.createBotPrimarySession({
      botId: 'chief',
      deviceId: srv.deviceId,
      agentId: 'chief',
      executionMode: 'server',
      executorKind: 'dsh-builtin',
      title: 'Chief',
    })
    await env.core.botRegistry.bindPrimarySession('chief', createdPrimary.id, srv.deviceId, 'chief')

    // 2. PATCH /api/v1/bots/chief -> 'write' persists, updates session, exports to DSH host, and pushes node.session.configure
    const patchWrite = await env.http('PATCH', '/api/v1/bots/chief', {
      body: { permissionMode: 'write' },
    })
    assert.equal(patchWrite.status, 200, JSON.stringify(patchWrite.body))
    assert.equal(patchWrite.body.bot.permissionMode, 'write')
    assert.equal(configures.length, 1, 'DSH session should receive live node.session.configure on permission change')
    assert.equal(configures[0]?.permissionMode, undefined, 'DSH configure must send native modeId (not CLI permissionMode) so Super Agent node guard accepts it')
    assert.equal(configures[0]?.modeId, 'workspace-write')
    assert.equal(configures[0]?.planMode, false)

    const sessAfterWrite = await env.core.store.getRow(createdPrimary.id)
    assert.equal(sessAfterWrite?.permission_mode, 'write')
    assert.equal(sessAfterWrite?.writes, true)

    const hostExport = await env.core.botRegistry.exportForHost()
    assert.equal(hostExport.bots.find((b) => b.id === 'chief')?.permissionMode, 'write')

    // 3. PATCH /api/v1/bots/chief -> 'read' sets writes=false and modeId='read-only'
    const patchRead = await env.http('PATCH', '/api/v1/bots/chief', {
      body: { permissionMode: 'read' },
    })
    assert.equal(patchRead.status, 200)
    assert.equal(patchRead.body.bot.permissionMode, 'read')
    const sessAfterRead = await env.core.store.getRow(createdPrimary.id)
    assert.equal(sessAfterRead?.permission_mode, 'read')
    assert.equal(sessAfterRead?.writes, false)
    assert.equal(configures.at(-1)?.modeId, 'read-only')

    // 4. Switch Chief to local-cli Claude -> engine change resets stale DSH modeId to Claude native mode,
    //    and PATCH with native permissionModeId ('default' vs 'bypassPermissions') persists & re-hydrates botRuntime!
    const sw = await env.http('POST', '/api/v1/bots/chief/switch-mode', {
      body: {
        executionMode: 'local',
        executorKind: 'local-cli',
        targetDeviceId: mac.deviceId,
        targetAgentId: 'claude',
      },
    })
    assert.equal(sw.status, 200, JSON.stringify(sw.body))
    assert.equal(sw.body.bot.permissionModeId, 'plan', 'switching engine maps existing read tier to Claude native plan mode')
    mac.opens.length = 0
    const patchDefault = await env.http('PATCH', '/api/v1/bots/chief', {
      body: { permissionModeId: 'default' },
    })
    assert.equal(patchDefault.status, 200)
    assert.equal(patchDefault.body.bot.permissionMode, 'write')
    assert.equal(patchDefault.body.bot.permissionModeId, 'default')
    assert.equal(mac.opens.length, 1, 'local-cli bot session re-opens with updated native permissionModeId')
    assert.equal(mac.opens[0]?.modeId, 'default')
    assert.equal(mac.opens[0]?.botRuntime?.permissionModeId, 'default')

    mac.opens.length = 0
    const patchFull = await env.http('PATCH', '/api/v1/bots/chief', {
      body: { permissionMode: 'full', permissionModeId: 'bypassPermissions' },
    })
    assert.equal(patchFull.status, 200)
    assert.equal(patchFull.body.bot.permissionMode, 'full')
    assert.equal(patchFull.body.bot.permissionModeId, 'bypassPermissions')
    assert.equal(mac.opens.length, 1, 'local-cli bot session re-opens with updated botRuntime.permissionMode')
    assert.equal(mac.opens[0]?.permissionMode, 'full')
    assert.equal(mac.opens[0]?.botRuntime?.permissionMode, 'full')
    assert.equal(mac.opens[0]?.botRuntime?.permissionModeId, 'bypassPermissions')

    // 5. Built-in monitor & reporter bots stay policy-locked (reject permissionMode PATCH with 403 E_FORBIDDEN)
    await env.core.botRegistry.upsertBot({
      id: 'bot_monitor_lock',
      kind: 'monitor',
      name: 'Monitor',
      executionMode: 'server',
      executorKind: 'dsh-builtin',
    })
    await env.core.botRegistry.upsertBot({
      id: 'bot_reporter_lock',
      kind: 'reporter',
      name: 'Reporter',
      executionMode: 'server',
      executorKind: 'dsh-builtin',
    })
    assert.equal((await env.core.botRegistry.getBot('bot_monitor_lock'))?.permissionMode, 'read')
    assert.equal((await env.core.botRegistry.getBot('bot_reporter_lock'))?.permissionMode, 'write')

    const monPatch = await env.http('PATCH', '/api/v1/bots/bot_monitor_lock', {
      body: { permissionMode: 'full' },
    })
    assert.equal(monPatch.status, 403)
    assert.equal(monPatch.body.error.code, 'E_FORBIDDEN')

    const repPatch = await env.http('PATCH', '/api/v1/bots/bot_reporter_lock', {
      body: { permissionMode: 'full' },
    })
    assert.equal(repPatch.status, 403)
    assert.equal(repPatch.body.error.code, 'E_FORBIDDEN')

    // 6. Built-in DSH custom & project bots default to 'full' permissionMode in Bot Registry
    await env.core.botRegistry.upsertBot({
      id: 'bot_custom_default_full',
      kind: 'custom',
      name: 'Research Bot',
      executionMode: 'server',
      executorKind: 'dsh-builtin',
    })
    await env.core.botRegistry.upsertBot({
      id: 'bot_project_default_full',
      kind: 'project',
      name: 'Project Keeper',
      executionMode: 'server',
      executorKind: 'dsh-builtin',
    })
    assert.equal((await env.core.botRegistry.getBot('bot_custom_default_full'))?.permissionMode, 'full')
    assert.equal((await env.core.botRegistry.getBot('bot_project_default_full'))?.permissionMode, 'full')
  } finally {
    await env.close()
  }
})

test('Rebound Chief (server/acp antigravity) is never hijacked by legacy POST /api/v1/sessions (agentId=chief) or node.hello mirror, and GET /api/v1/sessions omits heavy commands', async () => {
  const env = await makeEnv({})
  try {
    const pair = await env.pairDevice('cloud-acp-host')
    const srv = new TestDevice(env, pair.token, 'cloud-acp-host')
    srv.meta = { capabilities: ['chief', 'dsh-host', 'server-bot-host', 'cli-agent-host'] }
    // Realistic production AgentDecl: DSH `chief` does NOT declare `mcpServers: true`, while ACP `antigravity` DOES.
    srv.agents = [
      decl('chief', 'super', 'Anywhere', {
        engine: { runtime: 'dsh', model: 'deepseek-flash' },
        capabilities: { fork: 'none', ask: ['snapshot', 'digest'], steer: false, queue: { supported: true, durable: false, unifiedWakes: true }, withdraw: true, discover: false },
      }),
      decl('antigravity', 'cli', 'Antigravity', {
        engine: { runtime: 'acp:antigravity', version: '1.5.28' },
        capabilities: { fork: 'none', ask: [], steer: false, withdraw: false, discover: false, dialect: 'antigravity', transport: 'acp', mcpServers: true, queue: { supported: true, durable: false }, nativeFs: true, nativeExec: true, nativeWeb: true, nativeSchedule: true, nativeMonitor: true },
      }),
    ]
    srv.handlers.set('node.lease.acquire', (p: any) => ({ granted: true, lease: { leaseId: `ls_${p.sessionId}`, deviceId: pair.deviceId, cwd: p.cwd ?? '/tmp', sessionId: p.sessionId, acquiredAt: Date.now() } }))
    srv.handlers.set('node.lease.release', () => ({ released: true }))
    srv.handlers.set('node.session.open', (p: any) => ({
      session: { id: p.sessionId, agentId: p.agentId, title: p.title ?? 'Anywhere', state: 'idle', startedBy: 'you', writes: p.writes ?? true, engineRef: `eng_${p.agentId}_${p.sessionId}` },
      engineRef: `eng_${p.agentId}_${p.sessionId}`,
    }))
    srv.handlers.set('node.session.list', () => ({ sessions: [] }))
    srv.handlers.set('node.session.stop', () => ({ stopped: true }))
    srv.handlers.set('node.session.send', (p: any) => ({ sessionId: p.sessionId, landed: 'prompt', queued: false, inputId: p.inputId }))
    await srv.connect()

    // 1. Open Chief on DSH first, then switch Chief to server/acp antigravity.
    const open0 = await env.http('POST', '/api/v1/sessions', {
      body: { deviceId: pair.deviceId, agentId: 'chief', mode: 'new', title: 'Super Agent · 日常使用' },
    })
    assert.equal(open0.status, 201, JSON.stringify(open0.body))
    const primarySid = open0.body.session.id as string

    const sw = await env.http('POST', '/api/v1/bots/chief/switch-mode', {
      body: {
        executionMode: 'server',
        executorKind: 'acp',
        targetDeviceId: pair.deviceId,
        targetAgentId: 'antigravity',
      },
    })
    assert.equal(sw.status, 200, JSON.stringify(sw.body))
    assert.equal(sw.body.sessionId, primarySid)

    // 2. Simulate an older/mobile client calling POST /api/v1/sessions with agentId='chief'.
    //    MUST reuse primarySid without creating a duplicate DSH session or clobbering host_agent_id='antigravity'!
    const reopenChief = await env.http('POST', '/api/v1/sessions', {
      body: { deviceId: pair.deviceId, agentId: 'chief', mode: 'new' },
    })
    assert.equal(reopenChief.status, 201, JSON.stringify(reopenChief.body))
    assert.equal(reopenChief.body.session.id, primarySid, 'must reuse Chief primary session instead of creating a duplicate DSH session')

    const chiefAfterOpen = await env.core.botRegistry.getBot('chief')
    assert.equal(chiefAfterOpen?.hostAgentId, 'antigravity', 'host_agent_id must remain antigravity')
    assert.equal(chiefAfterOpen?.primarySessionId, primarySid, 'primary_session_id must remain unchanged')
    assert.equal(chiefAfterOpen?.executorKind, 'acp')

    // 3. Re-running mirrorFromNodeHello (e.g. after server chief device reconnects) must also leave Chief untouched.
    const devRow = await env.core.auth.getDevice(pair.deviceId)
    await env.core.botRegistry.mirrorFromNodeHello(pair.deviceId, devRow!.node_hello as any)
    const chiefAfterMirror = await env.core.botRegistry.getBot('chief')
    assert.equal(chiefAfterMirror?.hostAgentId, 'antigravity')
    assert.equal(chiefAfterMirror?.primarySessionId, primarySid)
    assert.equal(chiefAfterMirror?.executorKind, 'acp')

    // 4. Subsequent pre-turn injection prepare MUST pass (NOT fail with E_CAPABILITY_UNSUPPORTED)!
    const prep = await env.http('POST', '/api/v1/bots/chief/injection/prepare', {
      body: { sessionId: primarySid, turn: 1 },
    })
    assert.equal(prep.status, 200, JSON.stringify(prep.body))
    assert.equal(prep.body.capabilityParity?.status, 'full')

    // 5. Verify GET /api/v1/sessions omits heavy `commands` while single-session GET keeps `commands`.
    await env.core.store.updateCommandsAndModes(primarySid, {
      commands: [{ name: 'compact', description: 'Compact history', source: 'native' }],
    })
    const single = await env.http('GET', `/api/v1/sessions/${primarySid}`)
    assert.equal(single.status, 200)
    assert.equal(single.body.session.commands?.length, 1, 'single-session GET preserves commands')

    const list = await env.http('GET', '/api/v1/sessions?limit=50')
    assert.equal(list.status, 200)
    const listedRow = (list.body.sessions as any[]).find((s) => s.id === primarySid)
    assert.ok(listedRow, 'primary session appears in list')
    assert.equal(listedRow.commands, undefined, 'GET /api/v1/sessions list omits heavy commands catalog')
  } finally {
    await env.close()
  }
})

test('isolated Bot model changes hydrate before configure, defer while busy and propagate rejection', async () => {
  const env = await makeEnv({})
  const pair = await env.pairDevice('acp-test')
  const device = new TestDevice(env, pair.token, 'acp-test')
  device.meta = { capabilities: ['local-bot-host', 'bot-runtime-isolation'] }
  device.agents = [decl('antigravity', 'cli', 'Antigravity', {
    state: 'ready',
    engine: { runtime: 'acp:antigravity' },
    capabilities: { fork: 'none', ask: ['digest'], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false, transport: 'acp', mcpServers: true },
  })]
  const calls: string[] = []
  const meta = (id: string) => ({ id, agentId: 'antigravity', title: 'Chief', state: 'idle', startedBy: 'you', writes: true })
  device.handlers.set('node.session.open', (p: any) => {
    calls.push('open:' + p.botRuntime?.botId)
    return { session: meta(p.sessionId), engineRef: 'test-ref' }
  })
  device.handlers.set('node.session.configure', (p: any) => {
    calls.push('configure:' + p.model + ':' + p.effort)
    if (p.model === 'rejected') throw Object.assign(new Error('unsupported model'), { code: 'E_VALIDATION' })
    return { session: { ...meta(p.sessionId), model: p.model, effort: p.effort } }
  })
  try {
    await device.connect()
    const sw = await env.http('POST', '/api/v1/bots/chief/switch-mode', {
      body: { executionMode: 'local', executorKind: 'acp', targetDeviceId: pair.deviceId, targetAgentId: 'antigravity' },
    })
    assert.equal(sw.status, 200, JSON.stringify(sw.body))
    const sid = sw.body.sessionId as string
    const patch = (body: object) => env.http('PATCH', '/api/v1/bots/chief', { body })
    env.hub.clearHydratedBotSessionsForBot('chief')
    calls.length = 0
    const first = await patch({ model: 'gemini-4-hydrogen', effort: 'high' })
    assert.equal(first.status, 200, JSON.stringify(first.body))
    assert.deepEqual(calls, ['open:chief', 'configure:gemini-4-hydrogen:high'])
    const settings = (value: { model?: string | null; effort?: string | null } | undefined | null) =>
      [value?.model, value?.effort]
    const assertApplied = async (model: string, effort: string) => {
      const expected = [model, effort]
      assert.deepEqual(settings(await env.store.require(sid)), expected)
      assert.deepEqual(settings(await env.core.botRegistry.getBot('chief')), expected)
      assert.deepEqual(settings(await env.hub.agentPreferences.get(pair.deviceId, 'chief')), expected)
      for (const worker of ['ag_monitor', 'ag_reporter']) {
        const follower = await env.core.botRegistry.resolveBotIdOrAlias(worker)
        assert.equal(follower?.inheritedFromChief, true)
        assert.deepEqual(settings(follower), expected, 'workers must inherit only acknowledged settings')
      }
    }
    assert.deepEqual(settings(first.body.bot), ['gemini-4-hydrogen', 'high'])

    await device.append(sid, [ev(sid, 'turn_started', 101)])
    await waitFor(async () => (await env.store.require(sid)).state === 'running')
    const queued = await patch({ model: 'next' })
    assert.equal(queued.status, 200)
    assert.equal(queued.body.deferred, true)
    assert.deepEqual(queued.body.pendingConfig, { model: 'next' })
    assert.equal((await patch({ effort: 'low' })).status, 200)
    assert.deepEqual(env.hub.getPendingSessionConfig(sid), { model: 'next', effort: 'low' })
    await assertApplied('gemini-4-hydrogen', 'high')
    assert.deepEqual(settings(queued.body.bot), ['gemini-4-hydrogen', 'high'])
    assert.equal(calls.length, 2)
    await device.append(sid, [ev(sid, 'turn_ended', 102)])
    await waitFor(async () => (await env.core.botRegistry.getBot('chief'))?.model === 'next')
    await assertApplied('next', 'low')
    assert.equal(calls.at(-1), 'configure:next:low')

    await device.append(sid, [ev(sid, 'turn_started', 103)])
    await waitFor(async () => (await env.store.require(sid)).state === 'running')
    const pending = await patch({ model: 'rejected', effort: 'high', role: 'Coordinator' })
    assert.equal(pending.body.deferred, true)
    assert.deepEqual(pending.body.pendingConfig, { model: 'rejected', effort: 'high' })
    assert.deepEqual(settings(pending.body.bot), ['next', 'low'])
    await assertApplied('next', 'low')
    await device.append(sid, [ev(sid, 'turn_ended', 104)])
    await waitFor(async () => (await env.store.snapshot(sid)).events.some(e =>
      e.kind === 'notice' && e.code === 'E_DEFERRED_CONFIG_FAILED'))
    assert.equal(calls.at(-1), 'configure:rejected:high')
    assert.equal(env.hub.getPendingSessionConfig(sid), undefined)
    await assertApplied('next', 'low')
    const detail = await env.http('GET', '/api/v1/bots/chief')
    assert.deepEqual(settings(detail.body.bot), ['next', 'low'])
    assert.equal(detail.body.bot.role, 'Coordinator')

    const override = await env.http('PATCH', '/api/v1/bots/ag_monitor', { body: { model: 'independent' } })
    assert.equal(override.status, 200)
    assert.equal(override.body.bot.followChiefConfig, false)
    assert.deepEqual(settings(override.body.bot), ['independent', 'low'])
    assert.equal(override.body.bot.permissionMode, 'read')
    const reset = await env.http('PATCH', '/api/v1/bots/ag_monitor', { body: { followChiefConfig: true } })
    assert.equal(reset.status, 200)
    assert.equal(reset.body.bot.inheritedFromChief, true)
    await assertApplied('next', 'low')
    assert.equal(calls.at(-1), 'configure:rejected:high', 'worker settings must not reconfigure the Chief')

    const chat = await env.http('PATCH', '/api/v1/sessions/' + sid, { body: { model: 'from-chat', effort: 'medium' } })
    assert.equal(chat.status, 200)
    const bot = await env.core.botRegistry.getBot('chief')
    assert.equal(bot?.model, 'from-chat')
    assert.equal(bot?.effort, 'medium')
    assert.equal(await env.hub.agentPreferences.get(pair.deviceId, 'antigravity'), null)
    const rejected = await patch({ model: 'rejected' })
    assert.equal(rejected.body.error?.code, 'E_VALIDATION', JSON.stringify(rejected.body))
    assert.equal((await env.store.require(sid)).model, 'from-chat')
    assert.equal((await env.core.botRegistry.getBot('chief'))?.model, 'from-chat')

    // Mixed PATCH: when the device rejects a model change, committed non-model changes
    // (permissionMode / role) must still sync to the session/runtime and broadcast registry updates.
    const broadcastEvents: string[] = []
    const detach = env.hub.fanout.attachAll((_sid, msg) => {
      if (msg.type === 'bot_registry_updated' && msg.botId === 'chief') broadcastEvents.push(msg.type)
    })
    const callsBeforeMixed = calls.length
    try {
      const mixedRejected = await patch({ model: 'rejected', permissionMode: 'read', role: 'Updated Role' })
      assert.equal(mixedRejected.body.error?.code, 'E_VALIDATION', JSON.stringify(mixedRejected.body))
    } finally {
      detach()
    }
    const chiefAfterMixed = await env.core.botRegistry.getBot('chief')
    const sessionAfterMixed = await env.store.require(sid)
    assert.equal(chiefAfterMixed?.model, 'from-chat', 'rejected model must remain unchanged')
    assert.equal(sessionAfterMixed.model, 'from-chat', 'session model must remain unchanged')
    assert.equal(chiefAfterMixed?.permissionMode, 'read', 'committed permissionMode must persist')
    assert.equal(sessionAfterMixed.permission_mode, 'read', 'committed permissionMode must sync to session')
    assert.equal(chiefAfterMixed?.role, 'Updated Role', 'committed role must persist')
    assert.ok(calls.slice(callsBeforeMixed).includes('open:chief'), 'ACP permission change must re-open session before model rejection')
    assert.equal(broadcastEvents.length, 1, 'committed non-model fields must still broadcast bot_registry_updated')
  } finally {
    await device.close()
    await env.close()
  }
})

test('deferred Bot model changes reach the cached DSH declaration only after acceptance', async () => {
  const env = await makeEnv({})
  const { device, deviceId } = await setupServerHost(env)
  try {
    const { id } = await env.store.createBotPrimarySession({
      botId: 'chief', deviceId, agentId: 'chief', title: 'Chief', executionMode: 'server', executorKind: 'dsh-builtin',
    })
    await env.core.botRegistry.bindPrimarySession('chief', id, deviceId, 'chief')
    const declaredModel = async () => {
      const deviceRow = await env.core.auth.getDevice(deviceId)
      const hello = deviceRow?.node_hello as ReturnType<typeof nodeHello>
      return hello.agents.find(a => a.kind === 'super')?.engine?.model
    }
    device.handlers.set('node.session.configure', p => ({
      session: { id, agentId: 'chief', title: 'Chief', state: 'idle', startedBy: 'you', writes: true, model: p.model },
    }))
    await device.append(id, [ev(id, 'turn_started', 1)])
    await waitFor(async () => (await env.store.require(id)).state === 'running')
    const queued = await env.http('PATCH', '/api/v1/bots/chief', { body: { model: 'accepted' } })
    assert.equal(queued.body.deferred, true)
    assert.equal(await declaredModel(), 'dsh-default')
    await device.append(id, [ev(id, 'turn_ended', 2)])
    await waitFor(async () => (await declaredModel()) === 'accepted')
    assert.equal((await env.core.botRegistry.getBot('chief'))?.model, 'accepted')
  } finally {
    await device.close()
    await env.close()
  }
})

test('a Bot without a device can still save partial defaults and explicitly clear them', async () => {
  const env = await makeEnv({})
  try {
    const id = randomUUID()
    await env.core.botRegistry.upsertBot({ id, kind: 'custom', name: 'Offline draft', model: 'initial', effort: 'low' })
    const patch = (body: object) => env.http('PATCH', '/api/v1/bots/' + id, { body })
    const changed = await patch({ effort: 'high' })
    assert.equal(changed.status, 200)
    assert.equal(changed.body.deferred, undefined)
    assert.equal(changed.body.bot.model, 'initial')
    assert.equal(changed.body.bot.effort, 'high')
    const cleared = await patch({ model: null, effort: null })
    assert.equal(cleared.body.bot.model, null)
    assert.equal(cleared.body.bot.effort, null)
  } finally {
    await env.close()
  }
})
