/**
 * Regression suite for:
 *  1. Built-in system worker Bots (`ag_monitor` / 信息源Bot & `ag_reporter` / 简报Bot)
 *     - Default to `followChiefConfig: true`, dynamically inheriting Chief's active executor,
 *       hostDeviceId, hostAgentId, model, and effort (via both `PATCH /bots/chief` and in-chat
 *       `PATCH /sessions/:id`), while keeping permissionMode strictly locked (`read` / `write`)
 *       and never inheriting `external-mcp`.
 *     - Switching `ag_monitor` / `ag_reporter` to a user's own CLI / ACP Agent (`claude` / `antigravity`):
 *       persists `followChiefConfig: false`, avoids creating fake interactive `primarySessionId`,
 *       seeds `agent_tool_policies`, dispatches isolated `worker: true` sessions with `botRuntime`
 *       for both extraction windows and periodic reports, and NEVER hides the user's own CLI agent
 *       from `GET /api/v1/agents` or `agent_list`.
 *     - Resetting back to Follow Chief (`switch-mode { followChiefConfig: true }`) restores dynamic
 *       inheritance cleanly.
 *  2. Bug 3 `HTTP 401 E_TOKEN_REVOKED` executor token lifecycle hardening:
 *     - Concurrent cold-cache `ensureExecutorBotToken` calls serialize single-flight without
 *       revoking each other.
 *     - DSH `issueBotToken` / `issueProjectBotToken` rotations NEVER revoke `bots.active_executor_token_id`.
 *     - Revoking a cached token in Postgres is immediately detected on next `ensureExecutorBotToken`
 *       and triggers fresh minting instead of returning a dead token.
 *     - `POST /api/v1/bots/:id/circuit-breaker/reset` evicts stale revoked tokens.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, TestDevice, nodeHello, type Env } from './helpers.ts'
import { openWindowSession } from '../src/extract/worker-session.ts'
import { MONITOR_BOT_TOOLS } from '../src/extract/worker.ts'
import { PeriodicReportRunner, REPORTER_BOT_NAME, REPORTER_BOT_TOOLS } from '../src/reports/runner.ts'
import { localDayStart } from '../src/digest/daily.ts'

const decl = (id: string, kind: string, name: string, extra: Record<string, unknown> = {}) => ({
  ...(nodeHello().agents[0] as Record<string, unknown>),
  id,
  kind,
  name,
  ...extra,
})

async function setupServerAndMac(env: Env) {
  const srvPair = await env.pairDevice('cloud-server')
  const srv = new TestDevice(env, srvPair.token, 'cloud-server')
  srv.meta = { capabilities: ['chief', 'dsh-host', 'server-bot-host'] }
  srv.agents = [
    decl('chief', 'super', 'Anywhere', {
      engine: { runtime: 'dsh', model: 'deepseek-chat' },
      capabilities: {
        fork: 'none',
        ask: ['digest'],
        steer: true,
        queue: { supported: true, durable: false, unifiedWakes: true },
        withdraw: true,
        discover: false,
        mcpServers: true,
      },
    }),
    decl('ag_monitor', 'server-bot', '信息源Bot', {
      engine: { runtime: 'dsh', model: 'deepseek-chat' },
    }),
    decl('ag_reporter', 'server-bot', REPORTER_BOT_NAME, {
      engine: { runtime: 'dsh', model: 'deepseek-chat' },
    }),
  ]
  const srvOpens: any[] = []
  const srvSends: any[] = []
  srv.handlers.set('node.lease.acquire', (p: any) => ({
    granted: true,
    lease: { leaseId: `ls_${p.sessionId}`, deviceId: srvPair.deviceId, cwd: p.cwd ?? '/tmp', sessionId: p.sessionId, acquiredAt: Date.now() },
  }))
  srv.handlers.set('node.lease.release', () => ({ released: true }))
  srv.handlers.set('node.session.open', (p: any) => {
    srvOpens.push(p)
    return {
      session: {
        id: p.sessionId,
        agentId: p.agentId,
        title: p.title ?? 'Session',
        state: 'idle',
        startedBy: p.startedBy ?? 'you',
        writes: p.writes ?? true,
        worker: p.worker === true,
        permissionMode: p.permissionMode ?? 'full',
        engineRef: `dsh_${p.sessionId}`,
      },
      engineRef: `dsh_${p.sessionId}`,
    }
  })
  srv.handlers.set('node.session.list', () => ({ sessions: [] }))
  srv.handlers.set('node.session.configure', (p: any) => ({
    session: {
      id: p.sessionId,
      agentId: 'chief',
      title: 'Anywhere',
      state: 'idle',
      startedBy: 'you',
      writes: true,
      model: p.model,
      effort: p.effort,
    },
  }))
  srv.handlers.set('node.session.send', (p: any) => {
    srvSends.push(p)
    return { sessionId: p.sessionId, landed: 'prompt', queued: false, inputId: p.inputId }
  })
  srv.handlers.set('node.session.archive', () => ({ archived: true }))
  await srv.connect()

  const macPair = await env.pairDevice('macbook-pro')
  const mac = new TestDevice(env, macPair.token, 'macbook-pro')
  mac.meta = { capabilities: ['local-bot-host', 'bot-runtime-isolation'] }
  mac.agents = [
    decl('claude', 'cli', 'Claude Code', {
      state: 'ready',
      engine: { runtime: 'claude', model: 'claude-sonnet-4-6' },
      capabilities: {
        fork: 'none',
        ask: ['digest'],
        steer: true,
        queue: { supported: true, durable: false },
        withdraw: true,
        discover: false,
        mcpServers: true,
      },
    }),
  ]
  const macOpens: any[] = []
  const macSends: any[] = []
  mac.handlers.set('node.lease.acquire', (p: any) => ({
    granted: true,
    lease: { leaseId: `ls_${p.sessionId}`, deviceId: macPair.deviceId, cwd: p.cwd ?? '/tmp', sessionId: p.sessionId, acquiredAt: Date.now() },
  }))
  mac.handlers.set('node.lease.release', () => ({ released: true }))
  mac.handlers.set('node.session.open', (p: any) => {
    macOpens.push(p)
    return {
      session: {
        id: p.sessionId,
        agentId: p.agentId,
        title: p.title ?? 'Claude',
        state: 'idle',
        startedBy: p.startedBy ?? 'chief',
        writes: p.writes ?? false,
        worker: p.worker === true,
        permissionMode: p.permissionMode ?? 'read',
        engineRef: `cli_${p.sessionId}`,
      },
      engineRef: `cli_${p.sessionId}`,
    }
  })
  mac.handlers.set('node.session.list', () => ({ sessions: [] }))
  mac.handlers.set('node.session.configure', (p: any) => ({
    session: {
      id: p.sessionId,
      agentId: 'claude',
      title: 'Claude',
      state: 'idle',
      startedBy: 'you',
      writes: true,
      model: p.model,
      effort: p.effort,
    },
  }))
  mac.handlers.set('node.session.send', (p: any) => {
    macSends.push(p)
    return { sessionId: p.sessionId, landed: 'prompt', queued: false, inputId: p.inputId }
  })
  mac.handlers.set('node.session.archive', () => ({ archived: true }))
  await mac.connect()

  return {
    srv,
    srvDeviceId: srvPair.deviceId,
    srvOpens,
    srvSends,
    mac,
    macDeviceId: macPair.deviceId,
    macOpens,
    macSends,
  }
}

test('Bug 1a: built-in monitor & reporter bots default to following Chief config across PATCH, in-chat model updates, and executor switches (excluding external-mcp)', async () => {
  const env = await makeEnv({})
  try {
    const { srv, mac, macDeviceId, srvDeviceId } = await setupServerAndMac(env)
    try {
      // 1) Seeded defaults: both monitor & reporter follow Chief
      const mon0 = await env.http('GET', '/api/v1/bots/ag_monitor')
      const rep0 = await env.http('GET', '/api/v1/bots/ag_reporter')
      assert.equal(mon0.status, 200, JSON.stringify(mon0.body))
      assert.equal(rep0.status, 200, JSON.stringify(rep0.body))
      assert.equal(mon0.body.bot.followChiefConfig, true)
      assert.equal(mon0.body.bot.inheritedFromChief, true)
      assert.equal(mon0.body.bot.permissionMode, 'read')
      assert.equal(rep0.body.bot.followChiefConfig, true)
      assert.equal(rep0.body.bot.inheritedFromChief, true)
      assert.equal(rep0.body.bot.permissionMode, 'write')

      // 2) Update Chief model & effort via PATCH /api/v1/bots/chief -> immediately reflected on monitor & reporter
      const patchChief = await env.http('PATCH', '/api/v1/bots/chief', {
        body: { model: 'deepseek-reasoner', effort: 'high' },
      })
      assert.equal(patchChief.status, 200, JSON.stringify(patchChief.body))

      const mon1 = await env.http('GET', '/api/v1/bots/ag_monitor')
      const rep1 = await env.http('GET', '/api/v1/bots/ag_reporter')
      assert.equal(mon1.body.bot.model, 'deepseek-reasoner')
      assert.equal(mon1.body.bot.effort, 'high')
      assert.equal(mon1.body.bot.inheritedFromChief, true)
      assert.equal(rep1.body.bot.model, 'deepseek-reasoner')
      assert.equal(rep1.body.bot.effort, 'high')
      assert.equal(rep1.body.bot.inheritedFromChief, true)

      // 3) Switch Chief to user's own local Claude CLI -> monitor & reporter follow executor/host while staying permission-locked
      const swChief = await env.http('POST', '/api/v1/bots/chief/switch-mode', {
        body: {
          executionMode: 'local',
          executorKind: 'local-cli',
          targetDeviceId: macDeviceId,
          targetAgentId: 'claude',
          gracefulHandoff: false,
          notifyNewExecutor: false,
        },
      })
      assert.equal(swChief.status, 200, JSON.stringify(swChief.body))

      const mon2 = await env.http('GET', '/api/v1/bots/ag_monitor')
      const rep2 = await env.http('GET', '/api/v1/bots/ag_reporter')
      assert.equal(mon2.body.bot.executionMode, 'local')
      assert.equal(mon2.body.bot.executorKind, 'local-cli')
      assert.equal(mon2.body.bot.executorEngine, 'claude')
      assert.equal(mon2.body.bot.hostDeviceId, macDeviceId)
      assert.equal(mon2.body.bot.hostAgentId, 'claude')
      assert.equal(mon2.body.bot.permissionMode, 'read', 'monitor permissionMode must remain strictly locked to read')
      assert.equal(mon2.body.bot.permissionProfile?.canAccessMcpRelay, false)
      assert.equal(rep2.body.bot.executionMode, 'local')
      assert.equal(rep2.body.bot.executorKind, 'local-cli')
      assert.equal(rep2.body.bot.hostDeviceId, macDeviceId)
      assert.equal(rep2.body.bot.hostAgentId, 'claude')
      assert.equal(rep2.body.bot.permissionMode, 'write', 'reporter permissionMode must remain strictly locked to write')

      // 4) In-chat Chief session PATCH /sessions/:id updates Chief's model/effort in bots table -> propagates to followers
      const chiefSessionId = swChief.body.bot.primarySessionId
      assert.ok(chiefSessionId)
      const patchSess = await env.http('PATCH', `/api/v1/sessions/${chiefSessionId}`, {
        body: { model: 'claude-opus-4-6', effort: 'max' },
      })
      assert.equal(patchSess.status, 200, JSON.stringify(patchSess.body))
      const mon3 = await env.http('GET', '/api/v1/bots/ag_monitor')
      const rep3 = await env.http('GET', '/api/v1/bots/ag_reporter')
      assert.equal(mon3.body.bot.model, 'claude-opus-4-6')
      assert.equal(mon3.body.bot.effort, 'max')
      assert.equal(rep3.body.bot.model, 'claude-opus-4-6')
      assert.equal(rep3.body.bot.effort, 'max')

      // 5) GET /api/v1/monitor exposes inherited user-agent executor metadata
      const monStatus = await env.http('GET', '/api/v1/monitor')
      assert.equal(monStatus.status, 200)
      assert.equal(monStatus.body.mode, 'bot')
      assert.equal(monStatus.body.bot.botId, 'ag_monitor')
      assert.equal(monStatus.body.bot.agentId, 'claude')
      assert.equal(monStatus.body.bot.executorKind, 'local-cli')
      assert.equal(monStatus.body.bot.followChiefConfig, true)
      assert.equal(monStatus.body.bot.inheritedFromChief, true)
      assert.equal(monStatus.body.bot.model, 'claude-opus-4-6')

      // 6) Safety gate: if Chief is ever bound to external-mcp, monitor/reporter must NOT inherit external-mcp
      await env.db.query(
        `UPDATE bots SET executor_kind = 'external-mcp', executor_engine = 'external', execution_mode = 'server' WHERE id = 'chief'`,
      )
      const monExt = await env.http('GET', '/api/v1/bots/ag_monitor')
      assert.notEqual(monExt.body.bot.executorKind, 'external-mcp', 'monitor must never inherit external-mcp')
      assert.equal(monExt.body.bot.inheritedFromChief, false)
      assert.equal(monExt.body.bot.hostDeviceId, srvDeviceId)
    } finally {
      srv.close()
      mac.close()
    }
  } finally {
    await env.close()
  }
})

test('Bug 1b: switching monitor & reporter to user CLI Agent dispatches isolated worker sessions, preserves user Agent visibility, and supports resetting to Follow Chief', async () => {
  const nowMs = localDayStart('2026-12-01', 'Asia/Shanghai') + 22 * 3_600_000 + 30 * 60_000
  const env = await makeEnv({}, { chiefNow: () => nowMs })
  env.hub.proactive?.stop()
  try {
    const { srv, mac, macDeviceId, macOpens, macSends, srvDeviceId } = await setupServerAndMac(env)
    try {
      // 1) Switch ag_monitor independently to user's macbook-pro:claude while Chief stays on DSH server
      const swMon = await env.http('POST', '/api/v1/bots/ag_monitor/switch-mode', {
        body: {
          executionMode: 'local',
          executorKind: 'local-cli',
          targetDeviceId: macDeviceId,
          targetAgentId: 'claude',
        },
      })
      assert.equal(swMon.status, 200, JSON.stringify(swMon.body))
      assert.equal(swMon.body.bot.followChiefConfig, false)
      assert.equal(swMon.body.bot.inheritedFromChief, false)
      assert.equal(swMon.body.bot.executorKind, 'local-cli')
      assert.equal(swMon.body.bot.hostDeviceId, macDeviceId)
      assert.equal(swMon.body.bot.hostAgentId, 'claude')
      assert.equal(swMon.body.bot.primarySessionId, null, 'system worker switch must not create fake interactive primarySessionId')
      assert.equal(swMon.body.bot.permissionMode, 'read')

      // Verify monitor tool policies were seeded automatically so live MCP probe has all MONITOR_BOT_TOOLS
      const monPolRows = (await env.db.query<{ tool: string }>(
        `SELECT tool FROM agent_tool_policies WHERE agent_id = 'ag_monitor' AND allowed = true`,
      )).rows.map((r) => r.tool)
      for (const tool of MONITOR_BOT_TOOLS) {
        assert.ok(monPolRows.includes(tool), `expected seeded monitor tool policy: ${tool}`)
      }

      // Verify user's own `claude` agent is NOT hidden from GET /api/v1/agents or Chief `agent_list`
      const agentsRes = await env.http('GET', '/api/v1/agents')
      assert.equal(agentsRes.status, 200)
      assert.ok(
        agentsRes.body.agents.some((a: any) => a.deviceId === macDeviceId && a.id === 'claude' && a.kind === 'cli'),
        'user CLI agent claude must stay visible in GET /api/v1/agents',
      )
      const agentListRes: any = await env.core.chief.router.call('agent_list', { include_models: false }, { kind: 'admin' })
      assert.ok(
        agentListRes.agents.some((a: any) => a.device?.id === macDeviceId && a.id === 'claude'),
        'user CLI agent claude must stay visible in Chief agent_list',
      )
      assert.ok(
        !agentListRes.agents.some((a: any) => a.id === 'ag_monitor' || a.botId === 'ag_monitor'),
        'ag_monitor itself remains excluded from Chief agent_list',
      )

      // 2) Open an extraction window worker session via openWindowSession -> must route to mac:claude with worker=true & botRuntime
      const srcId = 'src_test_mon_cli'
      const winId = 'win_test_mon_cli_1'
      await env.db.query(
        `INSERT INTO information_sources(id, kind, name, created_at, updated_at) VALUES ($1, 'wechat', 'Test Source', $2, $2)`,
        [srcId, nowMs],
      )
      await env.db.query(
        `INSERT INTO source_windows(id, source_id, from_event_id, to_event_id, event_count, closed_at, closed_reason, state)
         VALUES ($1, $2, 1, 2, 2, $3, 'idle', 'processing')`,
        [winId, srcId, nowMs],
      )
      const monOpenCountBefore = macOpens.length
      const winSessId = await openWindowSession(
        { db: env.db, hub: env.hub, log: env.hub.log, cfg: env.cfg },
        { id: winId },
        {
          deviceId: macDeviceId,
          agentId: 'claude',
          botId: 'ag_monitor',
          executorKind: 'local-cli',
          model: 'claude-sonnet-4-6',
        },
      )
      assert.ok(winSessId)
      assert.equal(macOpens.length, monOpenCountBefore + 1)
      const openedMon = macOpens.at(-1)
      assert.equal(openedMon.agentId, 'claude')
      assert.equal(openedMon.worker, true)
      assert.equal(openedMon.permissionMode, 'read')
      assert.ok(openedMon.botRuntime, 'isolated CLI monitor worker session must receive botRuntime')
      assert.equal(openedMon.botRuntime.botId, 'ag_monitor')
      assert.equal(openedMon.botRuntime.botKind, 'monitor')
      assert.match(String(openedMon.botRuntime.botToken), /^aat_/)

      // 3) Switch ag_reporter to user's macbook-pro:claude and run PeriodicReportRunner.dispatchReport
      const swRep = await env.http('POST', '/api/v1/bots/ag_reporter/switch-mode', {
        body: {
          executionMode: 'local',
          executorKind: 'local-cli',
          targetDeviceId: macDeviceId,
          targetAgentId: 'claude',
        },
      })
      assert.equal(swRep.status, 200, JSON.stringify(swRep.body))
      assert.equal(swRep.body.bot.followChiefConfig, false)
      assert.equal(swRep.body.bot.primarySessionId, null)
      assert.equal(swRep.body.bot.permissionMode, 'write')
      const repPolRows = (await env.db.query<{ tool: string }>(
        `SELECT tool FROM agent_tool_policies WHERE agent_id = 'ag_reporter' AND allowed = true`,
      )).rows.map((r) => r.tool)
      for (const tool of REPORTER_BOT_TOOLS) {
        assert.ok(repPolRows.includes(tool), `expected seeded reporter tool policy: ${tool}`)
      }

      const runner = new PeriodicReportRunner({
        db: env.db,
        hub: env.hub,
        cfg: env.cfg,
        wakes: env.core.chief.wakes,
        log: env.hub.log,
        policy: env.core.chief.proactivity,
        daily: env.hub.dailyDigest,
        now: () => nowMs,
      })
      env.hub.reports = runner
      const repOpenCountBefore = macOpens.length
      const dispatched = await runner.dispatchReport({ reportKind: 'daily_digest', date: '2026-12-01', timezone: 'Asia/Shanghai' })
      assert.equal(dispatched.dispatched, true, JSON.stringify(dispatched))
      assert.equal(macOpens.length, repOpenCountBefore + 1)
      const openedRep = macOpens.at(-1)
      assert.equal(openedRep.agentId, 'claude')
      assert.equal(openedRep.worker, true)
      assert.equal(openedRep.permissionMode, 'write')
      assert.equal(openedRep.botRuntime?.botId, 'ag_reporter')
      assert.equal(openedRep.botRuntime?.botKind, 'reporter')
      assert.ok(macSends.at(-1)?.text.includes('anywhere-memory'), 'CLI reporter worker prompt must instruct diskless anywhere-memory MCP usage')

      // 4) Reset ag_monitor back to Follow Chief -> restores Chief's server DSH executor
      const resetMon = await env.http('POST', '/api/v1/bots/ag_monitor/switch-mode', {
        body: { followChiefConfig: true, reason: 'test_reset_follow_chief' },
      })
      assert.equal(resetMon.status, 200, JSON.stringify(resetMon.body))
      assert.equal(resetMon.body.bot.followChiefConfig, true)
      assert.equal(resetMon.body.bot.inheritedFromChief, true)
      assert.equal(resetMon.body.bot.executionMode, 'server')
      assert.equal(resetMon.body.bot.executorKind, 'dsh-builtin')
      assert.equal(resetMon.body.bot.hostDeviceId, srvDeviceId)
    } finally {
      srv.close()
      mac.close()
    }
  } finally {
    await env.close()
  }
})

test('Bug 3 Token Lifecycle: single-flight cold-cache ensureExecutorBotToken, DSH rotation isolation, DB revocation self-heal, and breaker reset cache eviction', async () => {
  const env = await makeEnv({})
  try {
    const { srv, mac, macDeviceId, srvDeviceId } = await setupServerAndMac(env)
    try {
      // Switch Chief to local-cli so Chief owns an isolated executor token
      const sw = await env.http('POST', '/api/v1/bots/chief/switch-mode', {
        body: {
          executionMode: 'local',
          executorKind: 'local-cli',
          targetDeviceId: macDeviceId,
          targetAgentId: 'claude',
          gracefulHandoff: false,
          notifyNewExecutor: false,
        },
      })
      assert.equal(sw.status, 200, JSON.stringify(sw.body))

      // 1) Simulate Core restart (empty in-memory token cache) + 5 concurrent ensureExecutorBotToken calls
      ;(env.hub as any).executorBotTokens.clear()
      const concurrent = await Promise.all([
        env.hub.ensureExecutorBotToken('chief', macDeviceId, 'claude'),
        env.hub.ensureExecutorBotToken('chief', macDeviceId, 'claude'),
        env.hub.ensureExecutorBotToken('chief', macDeviceId, 'claude'),
        env.hub.ensureExecutorBotToken('chief', macDeviceId, 'claude'),
        env.hub.ensureExecutorBotToken('chief', macDeviceId, 'claude'),
      ])
      const uniqueTokens = new Set(concurrent)
      assert.equal(uniqueTokens.size, 1, 'concurrent cold-cache ensureExecutorBotToken calls must serialize single-flight and return ONE shared token')
      const activeTok = concurrent[0]!
      const mcpOk1 = await env.http('POST', '/api/v1/mcp', {
        token: activeTok,
        body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      })
      assert.equal(mcpOk1.status, 200, `active executor token must pass MCP auth: ${JSON.stringify(mcpOk1.body)}`)

      // 2) DSH broad issueBotToken rotation for same agentId ('chief') must NOT revoke bots.active_executor_token_id
      const dshTok = await env.auth.issueBotToken({ kind: 'admin' }, { agentId: 'chief', botKind: 'monitor', deviceId: srvDeviceId })
      assert.ok(dshTok.token.startsWith('aat_'))
      const mcpAfterDshRotate = await env.http('POST', '/api/v1/mcp', {
        token: activeTok,
        body: { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      })
      assert.equal(mcpAfterDshRotate.status, 200, 'DSH issueBotToken rotation must NEVER revoke active isolated executor token')

      // 3) If active executor token IS revoked in Postgres out-of-band, next ensureExecutorBotToken must detect & re-mint (never hand out dead cache)
      const tokIdRow = (await env.db.query<{ active_executor_token_id: string | null }>(
        `SELECT active_executor_token_id FROM bots WHERE id = 'chief'`,
      )).rows[0]
      assert.ok(tokIdRow?.active_executor_token_id)
      await env.db.query(
        `UPDATE device_tokens SET revoked_at = $1, revoked_reason = 'simulated_external_revoke' WHERE id = $2`,
        [Date.now(), tokIdRow.active_executor_token_id],
      )
      const healedTok = await env.hub.ensureExecutorBotToken('chief', macDeviceId, 'claude')
      assert.notEqual(healedTok, activeTok, 'revoked cached token must be evicted and replaced with a fresh token')
      const mcpAfterHeal = await env.http('POST', '/api/v1/mcp', {
        token: healedTok,
        body: { jsonrpc: '2.0', id: 3, method: 'tools/list' },
      })
      assert.equal(mcpAfterHeal.status, 200, 're-minted executor token must immediately authenticate on /api/v1/mcp')

      // 4) Circuit breaker reset endpoint evicts revoked cached tokens and clears breaker state
      await env.hub.botRegistry!.tripCircuitBreaker('chief', {
        code: 'E_BOT_CIRCUIT_OPEN',
        reason: 'drift detected: mcp_server_errors:anywhere: failed (HTTP 401 E_TOKEN_REVOKED)',
        mcpServerErrors: ['anywhere: failed (HTTP 401 E_TOKEN_REVOKED)'],
      })
      const healedIdRow = (await env.db.query<{ active_executor_token_id: string | null }>(
        `SELECT active_executor_token_id FROM bots WHERE id = 'chief'`,
      )).rows[0]
      await env.db.query(
        `UPDATE device_tokens SET revoked_at = $1, revoked_reason = 'breaker_test' WHERE id = $2`,
        [Date.now(), healedIdRow!.active_executor_token_id],
      )
      const resetRes = await env.http('POST', '/api/v1/bots/chief/circuit-breaker/reset', { body: {} })
      assert.equal(resetRes.status, 200, JSON.stringify(resetRes.body))
      assert.equal(resetRes.body.bot.circuitBreaker, null)
      assert.equal((env.hub as any).executorBotTokens.has('chief'), false, 'circuit-breaker/reset must evict revoked cached executor token')
    } finally {
      srv.close()
      mac.close()
    }
  } finally {
    await env.close()
  }
})
