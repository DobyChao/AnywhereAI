/**
 * Full-matrix regression suite for ACP / local-cli Bot wake routing, identity separation
 * (`sessions.bot_id` vs `sessions.agent_id`), enqueue guardrail, and startup self-healing.
 *
 * Directly reproduces and verifies the fix for the production regression where switching a
 * Project Bot / Chief / Custom Bot to Antigravity (`executor=acp`, `sessions.agent_id='antigravity'`)
 * stranded `agent_send(..., reply_to="bot")` completion wakes under `target_agent_id='antigravity'`,
 * broke busy-release / reminder / inbox card ownership / org supervisor routing, and leaked ACP Bots
 * into ordinary session boards.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, stopShared, TestDevice, ev, waitFor } from './helpers.ts'
import {
  effectiveSessionBotId,
  isChiefSessionIdentity,
  resolveReceiptBotWakeTarget,
} from '../src/bots/session-identity.ts'
import { buildChiefBoard } from '../src/chief/board.ts'
import { resolveUserTurnSupervisor } from '../src/chief/user-turn-report.ts'
import { getAcceptanceView } from '../src/proposals/service.ts'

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

const WORKER_CLAUDE_DECL = {
  id: 'claude',
  kind: 'cli',
  name: 'Claude Code',
  engine: { runtime: 'claude' },
  state: 'ready',
  capabilities: {
    fork: 'native',
    ask: ['digest'],
    steer: true,
    queue: { supported: true, durable: false },
    withdraw: true,
    discover: false,
    mcpServers: true,
  },
}

const DSH_CHIEF_DECL = {
  id: 'chief',
  kind: 'super',
  name: 'Anywhere',
  engine: { runtime: 'dsh' },
  state: 'ready',
  capabilities: {
    fork: 'none',
    ask: ['digest'],
    steer: true,
    queue: { supported: true, durable: false, unifiedWakes: true },
    withdraw: true,
    discover: false,
    mcpServers: true,
  },
}

function attachStubDeviceHandlers(
  dev: TestDevice,
  opts: {
    onSend?: (params: any) => unknown
    onOpen?: (params: any) => unknown
  } = {},
) {
  const sends: Array<{ sessionId: string; inputId: string; text: string; origin?: any }> = []
  dev.handlers.set('node.lease.acquire', (p) => ({
    lease: { leaseId: `lease_${p.sessionId}`, deviceId: 'dev', cwd: p.cwd ?? '/tmp/w', sessionId: p.sessionId, acquiredAt: Date.now() },
  }))
  dev.handlers.set('node.lease.release', () => ({ released: true }))
  dev.handlers.set('node.session.open', (p) => {
    if (opts.onOpen) return opts.onOpen(p)
    return {
      session: {
        id: p.sessionId,
        agentId: p.agentId,
        title: p.title ?? `t-${p.sessionId}`,
        cwd: p.cwd ?? '/tmp/w',
        state: 'idle',
        startedBy: p.startedBy ?? 'chief',
        writes: p.writes ?? true,
        queued: 0,
        privacy: 'normal',
        kind: 'normal',
        createdAt: Date.now(),
        lastAt: Date.now(),
        lastSeq: 0,
        turnCount: 0,
      },
      engineRef: p.engineRef ?? `ref_${p.sessionId}`,
    }
  })
  dev.handlers.set('node.session.list', () => ({ sessions: [] }))
  dev.handlers.set('node.session.send', (p) => {
    sends.push({ sessionId: p.sessionId, inputId: p.inputId, text: p.text, origin: p.origin })
    if (opts.onSend) return opts.onSend(p)
    return { sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false }
  })
  return { sends }
}

test('session-identity pure helpers resolve logical bot_id cleanly across ACP/CLI/DSH/archived cases', () => {
  assert.equal(effectiveSessionBotId({ bot_id: 'session-proj-1', agent_id: 'antigravity' }), 'session-proj-1')
  assert.equal(effectiveSessionBotId({ bot_id: null, agent_id: 'session-proj-1' }), 'session-proj-1')
  assert.equal(isChiefSessionIdentity({ bot_id: 'chief', agent_id: 'antigravity' }), true)
  assert.equal(isChiefSessionIdentity({ bot_id: 'session-proj-1', agent_id: 'chief' }), false)
  assert.equal(isChiefSessionIdentity({ bot_id: null, agent_id: 'chief' }), true)

  // 1. Project Bot switched to ACP (`agent_id='antigravity'`, `bot_id='session-47d9'`)
  assert.equal(
    resolveReceiptBotWakeTarget({
      fromSession: 'ses_proj_main',
      originSession: { id: 'ses_proj_main', agent_id: 'antigravity', bot_id: 'session-47d9', state: 'idle' },
      project: { bot_agent_id: 'session-47d9', bot_session_id: 'ses_proj_main', status: 'active' },
    }),
    'session-47d9',
  )

  // 2. Partial migration where `bot_id` was still NULL on ACP Project Bot session — MUST NOT leak `'antigravity'`
  assert.equal(
    resolveReceiptBotWakeTarget({
      fromSession: 'ses_proj_main',
      originSession: { id: 'ses_proj_main', agent_id: 'antigravity', bot_id: null, state: 'idle' },
      project: { bot_agent_id: 'session-47d9', bot_session_id: 'ses_proj_main', status: 'active' },
    }),
    'session-47d9',
  )

  // 3. Archived project does not wake project bot
  assert.equal(
    resolveReceiptBotWakeTarget({
      fromSession: 'ses_proj_main',
      originSession: { id: 'ses_proj_main', agent_id: 'antigravity', bot_id: 'session-47d9', state: 'idle' },
      project: { bot_agent_id: 'session-47d9', bot_session_id: 'ses_proj_main', status: 'archived' },
    }),
    undefined,
  )

  // 4. Custom subordinate Bot switched to ACP operating inside a Managed Project keeps its own bot_id
  assert.equal(
    resolveReceiptBotWakeTarget({
      fromSession: 'ses_custom_1',
      originSession: { id: 'ses_custom_1', agent_id: 'antigravity', bot_id: 'bot_custom_1', state: 'idle' },
      project: { bot_agent_id: 'session-47d9', bot_session_id: 'ses_proj_main', status: 'active' },
    }),
    'bot_custom_1',
  )

  // 5. Ordinary user ACP session (`bot_id=null`, `agent_id='antigravity'`) without project never leaks `'antigravity'`
  assert.equal(
    resolveReceiptBotWakeTarget({
      fromSession: 'ses_user_agy',
      originSession: { id: 'ses_user_agy', agent_id: 'antigravity', bot_id: null, state: 'idle' },
      project: null,
    }),
    undefined,
  )

  // 6. ACP Chief session (`bot_id='chief'`, `agent_id='antigravity'`) never leaks `'antigravity'`
  assert.equal(
    resolveReceiptBotWakeTarget({
      fromSession: 'ses_chief_acp',
      originSession: { id: 'ses_chief_acp', agent_id: 'antigravity', bot_id: 'chief', state: 'idle' },
      project: null,
    }),
    undefined,
  )
})

test('ACP Project Bot: agent_send(reply_to=bot), todo_launch, reminder, schedule, watcher & inbox reply ALL wake primary session', async () => {
  const env = await makeEnv({ AA_CHIEF_DEFAULT_TIER: 'act' })
  const pair = await env.pairDevice('srv-acp')
  const dev = new TestDevice(env, pair.token, 'srv-acp')
  dev.agents = [DSH_CHIEF_DECL, ACP_AGENT_DECL, WORKER_CLAUDE_DECL]
  dev.meta = { role: 'server', executionMode: 'server' }
  const { sends } = attachStubDeviceHandlers(dev)

  try {
    await dev.connect()

    const botId = 'session-47d9e0ac-538e-46d7-9fc3-e917804c284a'
    const projSessId = 'ses_4_sBhgg2dJcl2DAp'
    const projId = 'proj_acp_wake_test'
    const now = Date.now()

    // Create Project Bot primary session rebound to `executor=acp` (`agent_id='antigravity'`, `bot_id=botId`)
    await dev.upsertSession(projSessId, { agentId: 'antigravity', title: 'AnywhereAI 项目总管', cwd: '/tmp/w' })
    await env.db.query(
      `INSERT INTO projects(id, name, slug, status, device_id, root_path, bot_agent_id, bot_device_id, bot_session_id, default_agent_id, default_permission, created_at, updated_at)
       VALUES ($1, 'AnywhereAI', 'anywhereai', 'active', $2, '/tmp/w', $3, $2, $4, 'claude', 'full', $5, $5)`,
      [projId, pair.deviceId, botId, projSessId, now],
    )
    await env.hub.botRegistry!.upsertBot({
      id: botId,
      kind: 'project',
      name: 'AnywhereAI 项目总管',
      projectId: projId,
      executionMode: 'server',
      executorKind: 'acp',
      executorEngine: 'antigravity',
      hostDeviceId: pair.deviceId,
      hostAgentId: 'antigravity',
      primarySessionId: projSessId,
    })
    await env.db.query(
      `UPDATE sessions
          SET bot_id = $2, execution_mode = 'server', executor_kind = 'acp', started_by = 'chief', writes = true, permission_mode = 'full'
        WHERE id = $1`,
      [projSessId, botId],
    )
    await env.db.query(
      `INSERT INTO agent_tool_policies(agent_id, tool, allowed, updated_at) VALUES ($1, '*', true, $2)
       ON CONFLICT (agent_id, tool) DO UPDATE SET allowed = true`,
      [botId, now],
    )

    const projPrincipal = {
      kind: 'token' as const,
      tokenId: 'tok_proj_acp_1',
      deviceId: pair.deviceId,
      role: 'device' as const,
      scope: 'full' as const,
      agent: true,
      agentId: botId,
      botKind: 'project' as const,
      projectId: projId,
    }

    // 1. Exact incident scenario: ACP Project Bot dispatches child session via `agent_send(..., reply_to="bot")`
    const dispatchRes = await env.core.chief.router.call('agent_send', {
      agent: 'claude',
      message: 'Implement PR #42 and run unit tests',
      cwd: '/tmp/w',
      reply_to: 'bot',
      no_todo_reason: 'unit_test_dispatch',
      request_id: 'req-acp-pr42',
    }, projPrincipal)
    assert.equal(dispatchRes.ok, true, JSON.stringify(dispatchRes))
    const childSessionId = String((dispatchRes as any).session_id)
    const childInputId = String((dispatchRes as any).input_id)

    // Complete child session turn cleanly (`outcome: completed`)
    await dev.append(childSessionId, [
      ev(childSessionId, 'user_message', 1, { inputId: childInputId, input: 'Implement PR #42 and run unit tests', evidence: 'acknowledged' }),
      ev(childSessionId, 'turn_started', 2),
      ev(childSessionId, 'text_delta', 3, { text: 'PR #42 merged and verified cleanly.' }),
      ev(childSessionId, 'turn_ended', 4, { outcome: { kind: 'completed' } }),
    ])

    // Assert wake was enqueued under `botId` (NEVER `'antigravity'`) AND delivered directly to `projSessId`!
    await waitFor(
      () => sends.some((s) => s.sessionId === projSessId && s.text.includes('PR #42 merged')),
      6_000,
    )
    const turnDoneWake = (await env.db.query<{ target_agent_id: string | null; status: string }>(
      `SELECT target_agent_id, status FROM chief_wakes WHERE kind = 'turn_done' AND dedupe_key = 'turn_done:request:req-acp-pr42'`,
    )).rows[0]
    assert.equal(turnDoneWake?.target_agent_id, botId, 'turn_done wake MUST target logical botId, not bare antigravity')
    assert.equal(turnDoneWake?.status, 'acked', 'WakeDispatcher MUST claim and deliver wake to ACP Project Bot')

    // Verify ZERO wakes targeted at bare `'antigravity'`
    const badWakes = (await env.db.query<{ c: string }>(
      `SELECT count(*)::text AS c FROM chief_wakes WHERE target_agent_id = 'antigravity'`,
    )).rows[0]
    assert.equal(Number(badWakes?.c ?? 0), 0)

    // 1b. `todo_launch` by ACP Project Bot ALSO delivers `turn_done` wake back to `projSessId`
    const todoAddRes = await env.core.chief.router.call('todo_add', {
      title: 'Verify ACP todo_launch wake',
      doc_path: 'inbox/tasks',
      request_id: 'req-todo-add-acp-1',
    }, projPrincipal)
    assert.equal(todoAddRes.ok, true, JSON.stringify(todoAddRes))
    const todoId = String((todoAddRes as any).todo_id ?? (todoAddRes as any).todo?.id ?? (todoAddRes as any).id)
    const launchRes = await env.core.chief.router.call('agent_send', {
      todo_id: todoId,
      doc_path: 'inbox/tasks',
      agent: 'claude',
      message: 'Execute todo_launch task',
      request_id: 'req-todo-launch-acp-1',
    }, projPrincipal)
    assert.equal(launchRes.ok, true, JSON.stringify(launchRes))
    const launchSessId = String((launchRes as any).session_id)
    const launchInputId = sends.find((s) => s.sessionId === launchSessId)?.inputId
    assert.ok(launchInputId, 'expected TestDevice to receive todo_launch send with inputId')
    await dev.append(launchSessId, [
      ev(launchSessId, 'user_message', 1, { inputId: launchInputId, input: 'Execute todo_launch task', evidence: 'acknowledged' }),
      ev(launchSessId, 'turn_started', 2),
      ev(launchSessId, 'text_delta', 3, { text: 'Todo launch finished cleanly.' }),
      ev(launchSessId, 'turn_ended', 4, { outcome: { kind: 'completed' } }),
    ])
    await waitFor(
      () => sends.some((s) => s.sessionId === projSessId && s.text.includes('Todo launch finished cleanly.')),
      6_000,
    )

    // 2. `reminder` created by ACP Project Bot wakes `projSessId`
    const remRes = await env.core.chief.router.call('reminder', {
      action: 'create',
      title: 'Check PR #42 deploy',
      in_minutes: 0,
    }, projPrincipal)
    assert.equal(remRes.ok, true, JSON.stringify(remRes))
    assert.equal((remRes as any).reminder.agent_id, botId)
    await env.hub.proactive!.tick()
    await waitFor(() => sends.some((s) => s.sessionId === projSessId && s.text.includes('Check PR #42 deploy')), 6_000)

    // 3. `schedule` created by ACP Project Bot fires & wakes `projSessId`
    const schedRes = await env.core.chief.router.call('schedule', {
      action: 'create',
      name: 'ACP 项目巡检',
      every_minutes: 5,
      text: '执行项目巡检汇报',
    }, projPrincipal)
    assert.equal(schedRes.ok, true, JSON.stringify(schedRes))
    assert.equal((schedRes as any).schedule.target_agent_id, botId)
    const ruleId = String((schedRes as any).schedule.id)
    // Backdate `anchorAt` by 6 min so `fireDue` triggers immediately
    const rule = await env.hub.rules!.get(ruleId)
    assert.ok(rule)
    const actions = await env.hub.rules!.fireDue(Date.now() + 6 * 60_000, 'Asia/Shanghai')
    const matchedAction = actions.find((a) => a.payload.ruleId === ruleId)
    assert.ok(matchedAction, 'schedule rule should be due')
    assert.equal(matchedAction.targetAgentId, botId)
    await env.core.chief.wakes.enqueue({ ...matchedAction, hidden: true })
    await waitFor(() => sends.some((s) => s.sessionId === projSessId && s.text.includes('执行项目巡检汇报')), 6_000)

    // 4. `watcher` created by ACP Project Bot triggers & wakes `projSessId`
    const watchRes = await env.core.chief.router.call('watcher', {
      action: 'create',
      name: 'ACP Build Watcher',
      evaluator_kind: 'trigger_only',
      config: { wakePrompt: '构建完成请验收' },
    }, projPrincipal)
    assert.equal(watchRes.ok, true, JSON.stringify(watchRes))
    assert.equal((watchRes as any).watcher.target_agent_id, botId)
    const watcherId = String((watchRes as any).watcher.id)
    await env.hub.watchers!.triggerExternal(watcherId, { summary: 'CI green on PR #42' }, { privileged: true })
    await waitFor(() => sends.some((s) => s.sessionId === projSessId && s.text.includes('CI green on PR #42')), 6_000)

    // 5. `inbox` (`review_request`) + user reply wakes `projSessId`
    const revRes = await env.core.chief.router.call('review_request', {
      title: 'PR #42 验收',
      summary: '已完成并自测通过',
      files: ['/tmp/w/README.md'],
      request_id: 'req-rev-acp-42',
    }, projPrincipal)
    assert.equal(revRes.ok, true, JSON.stringify(revRes))
    const cardId = String((revRes as any).acceptance.id)
    const cardView = await getAcceptanceView(env.db, cardId)
    assert.equal(cardView?.ownerAgentId, botId)
    assert.equal(cardView?.ownerSessionId, projSessId)

    const replyRes = await env.http('POST', `/api/v1/acceptances/${encodeURIComponent(cardId)}/decide`, {
      body: { action: 'reply', note: '请补充一下压测数据' },
    })
    assert.equal(replyRes.status, 200, JSON.stringify(replyRes.body))
    await waitFor(() => sends.some((s) => s.sessionId === projSessId && s.text.includes('请补充一下压测数据')), 6_000)
  } finally {
    dev.close()
    await env.close()
  }
})

test('ACP Custom Subordinate Bot: agent_send, reminder, review_request inbox reply, and bots/org supervisor all route to botId (not Chief)', async () => {
  const env = await makeEnv({ AA_CHIEF_DEFAULT_TIER: 'act' })
  const pair = await env.pairDevice('srv-custom-acp')
  const dev = new TestDevice(env, pair.token, 'srv-custom-acp')
  dev.agents = [DSH_CHIEF_DECL, ACP_AGENT_DECL, WORKER_CLAUDE_DECL]
  dev.meta = { role: 'server', executionMode: 'server' }
  const { sends } = attachStubDeviceHandlers(dev)

  try {
    await dev.connect()

    const customBotId = 'bot_research_acp'
    const customSessId = 'ses_custom_acp_main'
    const chiefSessId = 'ses_chief_dsh_main'
    const now = Date.now()

    await dev.upsertSession(chiefSessId, { agentId: 'chief', title: 'Anywhere', cwd: '/tmp/w' })
    await env.db.query(`UPDATE sessions SET bot_id = 'chief' WHERE id = $1`, [chiefSessId])

    await dev.upsertSession(customSessId, { agentId: 'antigravity', title: '调研专家', cwd: '/tmp/w' })
    await env.hub.botRegistry!.upsertBot({
      id: customBotId,
      kind: 'custom',
      name: '调研专家',
      executionMode: 'server',
      executorKind: 'acp',
      executorEngine: 'antigravity',
      hostDeviceId: pair.deviceId,
      hostAgentId: 'antigravity',
      primarySessionId: customSessId,
    })
    await env.db.query(
      `UPDATE sessions SET bot_id = $2, execution_mode = 'server', executor_kind = 'acp', started_by = 'chief', writes = true WHERE id = $1`,
      [customSessId, customBotId],
    )

    const customPrincipal = {
      kind: 'token' as const,
      tokenId: 'tok_custom_acp_1',
      deviceId: pair.deviceId,
      role: 'device' as const,
      scope: 'full' as const,
      agent: true,
      agentId: customBotId,
      botKind: 'custom' as const,
    }

    // 1. `agent_send` with explicit `from_session = customSessId` must NOT throw E_FORBIDDEN, and receipt wakes `customSessId`
    const sendRes = await env.core.chief.router.call('agent_send', {
      agent: 'claude',
      message: 'Gather competitor benchmarks',
      cwd: '/tmp/w',
      reply_to: 'bot',
      from_session: customSessId,
      no_todo_reason: 'custom_bot_test',
      request_id: 'req-custom-acp-1',
    }, customPrincipal)
    assert.equal(sendRes.ok, true, JSON.stringify(sendRes))
    const childId = String((sendRes as any).session_id)
    const childInput = String((sendRes as any).input_id)

    await dev.append(childId, [
      ev(childId, 'user_message', 1, { inputId: childInput, input: 'Gather competitor benchmarks', evidence: 'acknowledged' }),
      ev(childId, 'turn_started', 2),
      ev(childId, 'text_delta', 3, { text: 'Benchmarks compiled.' }),
      ev(childId, 'turn_ended', 4, { outcome: { kind: 'completed' } }),
    ])
    await waitFor(() => sends.some((s) => s.sessionId === customSessId && s.text.includes('Benchmarks compiled.')), 6_000)

    // 2. Reminder owned by ACP Custom Bot routes to `customBotId` (NOT Chief!)
    await env.hub.reminders!.create({
      title: '调研复核提醒',
      body: '核查竞品价格',
      dueAt: now - 1_000,
      agentId: customBotId,
      sessionId: customSessId,
      deviceId: pair.deviceId,
    })
    await env.hub.proactive!.tick()
    await waitFor(() => sends.some((s) => s.sessionId === customSessId && s.text.includes('调研复核提醒')), 6_000)
    assert.equal(
      sends.some((s) => s.sessionId === chiefSessId && s.text.includes('调研复核提醒')),
      false,
      'Custom Bot reminder must never wake Chief',
    )

    // 3. `review_request` owned by ACP Custom Bot (NOT Chief!) -> inbox reply wakes `customSessId`
    const revRes = await env.core.chief.router.call('review_request', {
      title: '竞品调研结论验收',
      summary: '已完成三家对比',
      request_id: 'req-custom-rev-1',
    }, customPrincipal)
    assert.equal(revRes.ok, true, JSON.stringify(revRes))
    const cardId = String((revRes as any).acceptance.id)
    const view = await getAcceptanceView(env.db, cardId)
    assert.equal(view?.ownerAgentId, customBotId, 'ACP Custom Bot review card must belong to customBotId, not Chief')
    assert.equal(view?.ownerSessionId, customSessId)

    const rep = await env.http('POST', `/api/v1/acceptances/${encodeURIComponent(cardId)}/decide`, {
      body: { action: 'reply', note: '再补一列价格对比' },
    })
    assert.equal(rep.status, 200)
    await waitFor(() => sends.some((s) => s.sessionId === customSessId && s.text.includes('再补一列价格对比')), 6_000)
    assert.equal(
      sends.some((s) => s.sessionId === chiefSessId && s.text.includes('再补一列价格对比')),
      false,
      'Inbox reply on ACP Custom Bot card must not wake Chief',
    )

    // 4. `BotOrgService` recognizes ACP Custom Bot as a valid supervisor target
    const subBotId = 'bot_sub_of_custom'
    await env.hub.botOrg!.ensureBot({ id: customBotId, name: '调研专家', kind: 'custom' })
    await env.hub.botOrg!.ensureBot({ id: subBotId, name: '子助理', kind: 'custom', defaultReportsTo: customBotId, forceReportsTo: true })
    const supTarget = await env.hub.botOrg!.resolveSupervisorWakeTarget(subBotId)
    assert.equal(supTarget, customBotId, 'ACP Custom Bot supervisor must be resolved via botRegistry / bot_id')
    assert.ok(now > 0)
  } finally {
    dev.close()
    await env.close()
  }
})

test('ACP Chief: busy-release onMeta(botId), review_request ownerSessionId, scanStuck/approvalTick/userTurnReport/board isolation', async () => {
  const env = await makeEnv({ AA_CHIEF_DEFAULT_TIER: 'act', AA_CHIEF_STUCK_MIN: '1' })
  const pair = await env.pairDevice('srv-chief-acp')
  const dev = new TestDevice(env, pair.token, 'srv-chief-acp')
  dev.agents = [ACP_AGENT_DECL, WORKER_CLAUDE_DECL]
  dev.meta = { role: 'server', executionMode: 'server' }
  const { sends } = attachStubDeviceHandlers(dev)

  try {
    await dev.connect()

    const chiefSessId = 'ses_chief_acp_main'
    const monSessId = 'ses_monitor_acp_main'
    const projId = 'proj_plain_check'
    const now = Date.now()

    await dev.upsertSession(chiefSessId, { agentId: 'antigravity', title: 'Anywhere', cwd: '/tmp/w' })
    await env.db.query(
      `UPDATE sessions SET bot_id = 'chief', execution_mode = 'server', executor_kind = 'acp', started_by = 'chief', writes = true WHERE id = $1`,
      [chiefSessId],
    )
    await env.hub.botRegistry!.upsertBot({
      id: 'chief',
      kind: 'chief',
      name: 'Anywhere',
      executionMode: 'server',
      executorKind: 'acp',
      executorEngine: 'antigravity',
      hostDeviceId: pair.deviceId,
      hostAgentId: 'antigravity',
      primarySessionId: chiefSessId,
    })

    // Also create a Monitor Bot session running on ACP (`agent_id='antigravity'`, `bot_id='ag_monitor'`)
    await dev.upsertSession(monSessId, { agentId: 'antigravity', title: '信息源整理', cwd: '/tmp/w' })
    await env.hub.botRegistry!.upsertBot({
      id: 'ag_monitor',
      kind: 'monitor',
      name: '信息源整理',
      executionMode: 'server',
      executorKind: 'acp',
      executorEngine: 'antigravity',
      hostDeviceId: pair.deviceId,
      hostAgentId: 'antigravity',
      primarySessionId: monSessId,
    })
    await env.db.query(
      `UPDATE sessions SET bot_id = 'ag_monitor', execution_mode = 'server', executor_kind = 'acp' WHERE id = $1`,
      [monSessId],
    )

    // 1. `review_request` by ACP Chief resolves `ownerSessionId = chiefSessId` (not null)
    const revRes = await env.core.chief.router.call('review_request', {
      title: '总管交付验收',
      summary: '核心报告已完成',
      request_id: 'req-chief-acp-rev',
    }, { kind: 'admin' })
    assert.equal(revRes.ok, true, JSON.stringify(revRes))
    const cardView = await getAcceptanceView(env.db, String((revRes as any).acceptance.id))
    assert.equal(cardView?.ownerAgentId ?? null, null)
    assert.equal(cardView?.ownerSessionId, chiefSessId)

    // 2. `agent_send(..., reply_to="chief")` resolves ACP Chief's `from_session = chiefSessId`
    const sendRes = await env.core.chief.router.call('agent_send', {
      agent: 'claude',
      message: 'Check repo health',
      cwd: '/tmp/w',
      reply_to: 'chief',
      no_todo_reason: 'acp_chief_test',
      request_id: 'req-chief-acp-send',
    }, { kind: 'admin' })
    assert.equal(sendRes.ok, true, JSON.stringify(sendRes))
    const receiptRow = (await env.db.query<{ from_session: string | null }>(
      `SELECT from_session FROM agent_dispatch_receipts WHERE request_id = 'req-chief-acp-send'`,
    )).rows[0]
    assert.equal(receiptRow?.from_session, chiefSessId, 'ACP Chief agent_send must resolve chief from_session')

    // 3. `onMeta` with `m.botId = 'chief'` releases `sessionBusyDeferred` Chief wakes immediately on `running -> idle`
    await dev.append(chiefSessId, [ev(chiefSessId, 'turn_started', 1)])
    const deferredId = await env.core.chief.wakes.enqueue({
      kind: 'bot_notice',
      text: 'DEFERRED_ACP_CHIEF_WAKE',
      priority: 85,
      availableAt: now + 60_000,
      payload: { sessionBusyDeferred: true },
    })
    assert.ok(deferredId)
    await dev.append(chiefSessId, [ev(chiefSessId, 'turn_ended', 2, { outcome: { kind: 'completed' } })])
    await waitFor(() => sends.some((s) => s.sessionId === chiefSessId && s.text.includes('DEFERRED_ACP_CHIEF_WAKE')), 6_000)

    // 4. `scanStuck` and `approvalTick` MUST NOT fire alerts on ACP Chief's own session (`bot_id = 'chief'`)
    await env.db.query(`UPDATE sessions SET state = 'running', last_at = $2 WHERE id = $1`, [chiefSessId, now - 20 * 60_000])
    const stuckCount = await env.core.chief.scanStuck()
    assert.equal(stuckCount, 0, 'scanStuck must exclude ACP Chief session via bot_id')

    await env.db.query(`UPDATE sessions SET state = 'waiting_user', last_at = $2 WHERE id = $1`, [chiefSessId, now - 20 * 60_000])
    await env.hub.proactive!.tick()
    const approvalWakes = (await env.db.query<{ c: string }>(
      `SELECT count(*)::text AS c FROM chief_wakes WHERE kind = 'approval_waiting' AND payload->>'sessionId' = $1`,
      [chiefSessId],
    )).rows[0]
    assert.equal(Number(approvalWakes?.c ?? 0), 0, 'approvalTick must exclude ACP Chief session via bot_id')

    // 5. `resolveUserTurnSupervisor` returns `null` for ACP Chief / ACP Bot sessions even if `project_id` is set
    await env.db.query(
      `INSERT INTO projects(id, name, slug, status, device_id, root_path, created_at, updated_at)
       VALUES ($1, 'Plain', 'plain', 'active', $2, '/tmp/w', $3, $3)`,
      [projId, pair.deviceId, now],
    )
    const sup = await resolveUserTurnSupervisor(env.hub, {
      id: chiefSessId,
      agent_id: 'antigravity',
      bot_id: 'chief',
      device_id: pair.deviceId,
      title: 'Anywhere',
      kind: 'normal',
      worker: false,
      state: 'idle',
      privacy: 'normal',
      project_id: projId,
    })
    assert.equal(sup, null, 'ACP Chief session must never be treated as a reporting execution session')

    // 6. `buildChiefBoard` excludes ACP Monitor Bot session (`bot_id = 'ag_monitor'`, `agent_id = 'antigravity'`)
    const board = await buildChiefBoard(env.db, { now })
    assert.equal(board.text.includes(monSessId), false, 'ACP Monitor session must be excluded from Chief live board')
  } finally {
    dev.close()
    await env.close()
  }
})

test('ChiefWakes enqueue guardrail & startup repairMisroutedExecutorWakes (2h replay window vs drop stale)', async () => {
  const env = await makeEnv({ AA_CHIEF_DEFAULT_TIER: 'act' })
  const pair = await env.pairDevice('srv-repair')
  const dev = new TestDevice(env, pair.token, 'srv-repair')
  dev.agents = [ACP_AGENT_DECL]
  dev.meta = { role: 'server', executionMode: 'server' }
  const { sends } = attachStubDeviceHandlers(dev)

  try {
    await dev.connect()

    const botId = 'session-repair-bot-1'
    const botSessId = 'ses_repair_bot_1'
    const projId = 'proj_repair_1'
    const now = Date.now()

    await dev.upsertSession(botSessId, { agentId: 'antigravity', title: '修复测试管家', cwd: '/tmp/w' })
    await env.db.query(
      `INSERT INTO projects(id, name, slug, status, device_id, root_path, bot_agent_id, bot_device_id, bot_session_id, created_at, updated_at)
       VALUES ($1, 'RepairProj', 'repair-proj', 'active', $2, '/tmp/w', $3, $2, $4, $5, $5)`,
      [projId, pair.deviceId, botId, botSessId, now],
    )
    await env.hub.botRegistry!.upsertBot({
      id: botId,
      kind: 'project',
      name: '修复测试管家',
      projectId: projId,
      executionMode: 'server',
      executorKind: 'acp',
      executorEngine: 'antigravity',
      hostDeviceId: pair.deviceId,
      hostAgentId: 'antigravity',
      primarySessionId: botSessId,
    })
    await env.db.query(
      `UPDATE sessions SET bot_id = $2, execution_mode = 'server', executor_kind = 'acp' WHERE id = $1`,
      [botSessId, botId],
    )

    // 1. Enqueue guardrail: bare executor ID with NO resolution hints is rejected (no zombie row)
    const rejected = await env.core.chief.wakes.enqueueWithResult({
      kind: 'turn_done',
      text: 'ORPHAN_EXECUTOR_WAKE',
      targetAgentId: 'antigravity',
    })
    assert.equal(rejected.id, undefined)
    assert.equal(rejected.skippedReason, 'invalid_executor_target')

    // 2. Enqueue guardrail: bare executor ID WITH `recipientSessionId` auto-repairs to `botId`
    const autoRepaired = await env.core.chief.wakes.enqueueWithResult({
      kind: 'turn_done',
      text: 'AUTO_REPAIRED_WAKE',
      targetAgentId: 'antigravity',
      payload: { recipientSessionId: botSessId },
    })
    assert.ok(autoRepaired.id)
    await waitFor(() => sends.some((s) => s.sessionId === botSessId && s.text.includes('AUTO_REPAIRED_WAKE')), 6_000)

    // 3. Startup self-healing on pre-existing legacy rows in DB:
    //    - Recent (<2h) stranded wake -> repaired to `botId` and drained by WakeDispatcher
    //    - Stale (>2h) stranded wake -> dropped with `expired_misrouted_executor_target` (never replayed!)
    const recentIns = await env.db.query<{ id: number }>(
      `INSERT INTO chief_wakes(kind, dedupe_key, text, priority, available_at, hidden, payload, target_agent_id, created_at, expires_at)
       VALUES ('turn_done', 'legacy_recent_agy', 'LEGACY_RECENT_REPAIRED', 80, $1, false, $2::jsonb, 'antigravity', $1, $3)
       RETURNING id`,
      [now - 10 * 60_000, JSON.stringify({ projectId: projId }), now + 20 * 3_600_000],
    )
    const staleIns = await env.db.query<{ id: number }>(
      `INSERT INTO chief_wakes(kind, dedupe_key, text, priority, available_at, hidden, payload, target_agent_id, created_at, expires_at)
       VALUES ('turn_done', 'legacy_stale_agy', 'LEGACY_STALE_SHOULD_DROP', 80, $1, false, $2::jsonb, 'antigravity', $1, $3)
       RETURNING id`,
      [now - 5 * 3_600_000, JSON.stringify({ projectId: projId }), now + 18 * 3_600_000],
    )

    const summary = await env.core.chief.wakes.repairMisroutedExecutorWakes()
    assert.equal(summary.repaired, 1)
    assert.equal(summary.dropped, 1)

    await waitFor(() => sends.some((s) => s.sessionId === botSessId && s.text.includes('LEGACY_RECENT_REPAIRED')), 6_000)

    const recentRow = (await env.db.query<{ target_agent_id: string; status: string }>(
      `SELECT target_agent_id, status FROM chief_wakes WHERE id = $1`,
      [recentIns.rows[0]!.id],
    )).rows[0]
    assert.equal(recentRow?.target_agent_id, botId)
    assert.equal(recentRow?.status, 'acked')

    const staleRow = (await env.db.query<{ status: string; last_error: string | null }>(
      `SELECT status, last_error FROM chief_wakes WHERE id = $1`,
      [staleIns.rows[0]!.id],
    )).rows[0]
    assert.equal(staleRow?.status, 'dropped')
    assert.equal(staleRow?.last_error, 'expired_misrouted_executor_target')
    assert.equal(sends.some((s) => s.text.includes('LEGACY_STALE_SHOULD_DROP')), false)
  } finally {
    dev.close()
    await env.close()
  }
})
