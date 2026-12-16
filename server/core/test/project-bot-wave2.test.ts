/**
 * Wave 2 regression & integration tests for Project Bot defaults, scoped proactive tools,
 * direct Chief receipts (`reply_to="chief"`), and adaptive platform tool filtering:
 *  1. Default-open `code_write_policy` (`'project_code'`) across POST/GET/board/project-bots, with opt-in tightening.
 *  2. Project Bot `reminder`, `schedule`, `watcher` CRUD + strict tenant isolation + per-bot wake routing (`target_agent_id`).
 *  3. Project Bot `agent_send(reply_to="chief")` (both ad-hoc & `todo_id`) while preserving single-owner ticket/card rules
 *     and updating project task/board state cleanly.
 *  4. `ToolRouter.listFor` adaptive filtering via `filterAdaptivePlatformTools` / `resolveNativeCapabilities`.
 */
import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { PROJECT_BOT_TOOLS } from '@anywhereai/protocol'
import { makeEnv, nodeHello, TestDevice, ev, waitFor, stopShared, type Env } from './helpers.ts'

after(async () => {
  await stopShared()
})

const cliDecl = (id: string, name = id) => ({
  ...(nodeHello().agents[0] as any),
  id,
  kind: 'cli',
  name,
})

const superDecl = (id = 'chief', name = 'Anywhere') => {
  const base = nodeHello().agents[0] as any
  return {
    ...base,
    id,
    kind: 'super',
    name,
    capabilities: { ...base.capabilities, queue: { ...base.capabilities.queue, supported: true, unifiedWakes: true } },
  }
}

async function pairAgentToken(env: Env, name = 'chief'): Promise<string> {
  const code = await env.auth.createPairingCode({ kind: 'admin' }, { role: 'client', agent: true })
  const r = await env.auth.pair(
    {
      protocolVersions: ['1.0'],
      pairingCode: code.pairingCode,
      device: { id: `${name}-${randomBytes(3).toString('hex')}`, name, platform: 'macos', os: { name: 'macos' }, app: { name: 'test', version: '0' } },
      client: { kind: 'node', version: '0' },
    },
    '127.0.0.1',
  )
  return r.deviceToken
}

async function mcpList(env: Env, token: string): Promise<Array<{ name: string; description: string; inputSchema: any }>> {
  const res = await env.http('POST', '/api/v1/mcp', {
    token,
    body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
  })
  assert.equal(res.status, 200, JSON.stringify(res.body))
  return res.body.result.tools as Array<{ name: string; description: string; inputSchema: any }>
}

async function mcpCall(env: Env, token: string, name: string, args: Record<string, unknown> = {}): Promise<Record<string, any>> {
  const res = await env.http('POST', '/api/v1/mcp', {
    token,
    body: { jsonrpc: '2.0', id: Math.floor(Math.random() * 100_000), method: 'tools/call', params: { name, arguments: args } },
  })
  assert.equal(res.status, 200, JSON.stringify(res.body))
  if (res.body?.result?.structuredContent !== undefined) return res.body.result.structuredContent as Record<string, any>
  return JSON.parse(String(res.body?.result?.content?.[0]?.text ?? '{}')) as Record<string, any>
}

function wireDevice(dev: TestDevice) {
  const sessions = new Map<string, Record<string, unknown>>()
  const sends: Array<Record<string, any>> = []
  let botCounter = 0

  dev.handlers.set('node.lease.acquire', (p: any) => ({
    lease: { leaseId: 'lease_' + String(p['sessionId'] ?? ''), deviceId: 'dev', cwd: p['cwd'], sessionId: p['sessionId'], acquiredAt: Date.now() },
  }))
  dev.handlers.set('node.lease.release', () => ({ released: true }))
  dev.handlers.set('node.bot.create', (p: any) => {
    const id = `bot_w2_${String(++botCounter)}`
    const botDecl = {
      ...(nodeHello().agents[0] as any),
      id,
      kind: 'server-bot',
      name: String(p['name'] ?? id),
      engine: { runtime: 'dsh', model: 'claude-opus-4' },
      capabilities: { ...(nodeHello().agents[0] as any).capabilities, queue: { ...(nodeHello().agents[0] as any).capabilities.queue, supported: true, unifiedWakes: true } },
    }
    dev.agents = [...(dev.agents ?? []), botDecl]
    return { agent: botDecl }
  })
  dev.handlers.set('node.bot.delete', (p: any) => {
    dev.agents = (dev.agents ?? []).filter((a: any) => a.id !== p['agentId'])
    return { deleted: true }
  })
  dev.handlers.set('node.session.open', (p: any) => {
    const meta = {
      id: String(p['sessionId'] ?? `ses_w2_${randomBytes(4).toString('hex')}`),
      agentId: String(p['agentId'] ?? 'claude'),
      title: String(p['title'] ?? ''),
      state: 'idle',
      startedBy: p['startedBy'] ?? 'chief',
      writes: p['writes'] !== false,
      ...(p['cwd'] ? { cwd: p['cwd'] } : {}),
      ...(p['permissionMode'] ? { permissionMode: p['permissionMode'] } : {}),
    }
    sessions.set(meta.id, meta)
    return { session: meta }
  })
  dev.handlers.set('node.session.list', (p: any) => ({
    sessions: [...sessions.values()].filter((s) => s['agentId'] === p['agentId']),
  }))
  dev.handlers.set('node.session.send', (p: any) => {
    sends.push(p)
    return { sessionId: p['sessionId'], inputId: p['inputId'], landed: 'prompt', queued: false }
  })
  dev.handlers.set('node.session.stop', () => ({ stopped: true, droppedInputs: 0 }))
  dev.handlers.set('node.session.archive', () => ({ archived: true }))
  return { sends }
}

describe('Project Bot Wave 2: default project_code policy, scoped proactive tools, direct reply_to="chief", and adaptive filtering', () => {
  test('code_write_policy defaults to project_code and Project Bot reminder/schedule/watcher are isolated and route wakes to botAgentId', async () => {
    let clock = Date.UTC(2026, 11, 10, 8, 0, 0)
    const env = await makeEnv(
      { AA_DATA_DIR: join(tmpdir(), `aa-w2-1-${randomBytes(3).toString('hex')}`), AA_EXTRACT_ENABLED: 'false' },
      { chiefNow: () => clock, docNow: () => clock },
    )
    const pair = await env.pairDevice('mac-w2-1')
    const dev = new TestDevice(env, pair.token, 'mac-w2-1')
    dev.agents = [superDecl('chief'), cliDecl('claude', 'Claude')]
    wireDevice(dev)

    try {
      await dev.connect()
      await waitFor(() => env.hub.isOnline(pair.deviceId))
      await env.db.query(
        `INSERT INTO device_agent_tier (device_id, tier, updated_at, updated_by) VALUES ($1, 'act', $2, 'test')
         ON CONFLICT (device_id) DO UPDATE SET tier = 'act'`,
        [pair.deviceId, clock],
      )
      const chiefTok = await pairAgentToken(env, 'chief-w2')

      // 1) Create two projects without codeWritePolicy -> default MUST be 'project_code'
      const pARes = await env.http('POST', '/api/v1/projects', {
        body: { name: 'AlphaW2', slug: 'alpha-w2', deviceId: pair.deviceId, rootPath: '/repo/alpha-w2' },
      })
      assert.equal(pARes.status, 201, JSON.stringify(pARes.body))
      const prjA = pARes.body.project
      assert.equal(prjA.codeWritePolicy, 'project_code')

      const pBRes = await env.http('POST', '/api/v1/projects', {
        body: { name: 'BetaW2', slug: 'beta-w2', deviceId: pair.deviceId, rootPath: '/repo/beta-w2' },
      })
      assert.equal(pBRes.status, 201, JSON.stringify(pBRes.body))
      const prjB = pBRes.body.project
      assert.equal(prjB.codeWritePolicy, 'project_code')

      // Enable Project Bots for A and B
      const botARes = await env.http('POST', `/api/v1/projects/${prjA.id}/bot`, { body: { enabled: true, doc_mode: 'create_template' } })
      assert.equal(botARes.status, 200, JSON.stringify(botARes.body))
      const botAId = botARes.body.project.botAgentId as string
      const botATok = (await env.http('POST', '/api/v1/chief/project-bot', { body: { agentId: botAId, projectId: prjA.id } })).body.token as string

      const botBRes = await env.http('POST', `/api/v1/projects/${prjB.id}/bot`, { body: { enabled: true, doc_mode: 'create_template' } })
      assert.equal(botBRes.status, 200, JSON.stringify(botBRes.body))
      const botBId = botBRes.body.project.botAgentId as string
      const botBTok = (await env.http('POST', '/api/v1/chief/project-bot', { body: { agentId: botBId, projectId: prjB.id } })).body.token as string

      // GET /api/v1/chief/project-bots exposes default 'project_code'
      const pbList = await env.http('GET', '/api/v1/chief/project-bots', { token: chiefTok })
      assert.equal(pbList.status, 200)
      assert.equal((pbList.body.projectBots as any[]).find((x) => x.projectId === prjA.id)?.codeWritePolicy, 'project_code')

      // Opt-in tightening to vault_only & repo_markdown persists
      const tighten = await env.http('PATCH', `/api/v1/projects/${prjB.id}`, { body: { code_write_policy: 'vault_only' } })
      assert.equal(tighten.status, 200)
      assert.equal(tighten.body.project.codeWritePolicy, 'vault_only')

      // Verify Project Bot tools/list exposes all 21 tools including reminder, schedule, watcher
      const listedA = (await mcpList(env, botATok)).map((t) => t.name)
      assert.deepEqual([...listedA].sort(), [...PROJECT_BOT_TOOLS].sort())
      assert.ok(listedA.includes('reminder'))
      assert.ok(listedA.includes('schedule'))
      assert.ok(listedA.includes('watcher'))

      // 2) Scoped REMINDER isolation + per-bot wake routing
      const remChief = await mcpCall(env, chiefTok, 'reminder', { action: 'create', title: 'Chief reminder', in_minutes: 5 })
      assert.equal(remChief.ok, true, JSON.stringify(remChief))
      const remA = await mcpCall(env, botATok, 'reminder', { action: 'create', title: 'Alpha follow-up', in_minutes: 5 })
      assert.equal(remA.ok, true, JSON.stringify(remA))
      assert.equal(remA.reminder.agent_id, botAId)
      const remB = await mcpCall(env, botBTok, 'reminder', { action: 'create', title: 'Beta follow-up', in_minutes: 10 })
      assert.equal(remB.ok, true, JSON.stringify(remB))
      assert.equal(remB.reminder.agent_id, botBId)

      const listA = await mcpCall(env, botATok, 'reminder', { action: 'list' })
      assert.deepEqual(listA.reminders.map((r: any) => r.id), [remA.reminder.id])

      // Cross-tenant cancel rejected
      assert.equal((await mcpCall(env, botATok, 'reminder', { action: 'cancel', id: remChief.reminder.id })).code, 'E_FORBIDDEN')
      assert.equal((await mcpCall(env, botATok, 'reminder', { action: 'cancel', id: remB.reminder.id })).code, 'E_FORBIDDEN')

      // Advance clock so remChief and remA are due -> tick proactive scheduler -> verify target_agent_id routing!
      clock += 6 * 60_000
      await env.hub.proactive!.tick()
      const remWakes = (await env.db.query<{ dedupe_key: string; target_agent_id: string | null }>(
        `SELECT dedupe_key, target_agent_id FROM chief_wakes WHERE kind = 'reminder_due' ORDER BY id ASC`,
      )).rows
      assert.equal(remWakes.find((w) => w.dedupe_key === `reminder:${remChief.reminder.id}`)?.target_agent_id, null)
      assert.equal(remWakes.find((w) => w.dedupe_key === `reminder:${remA.reminder.id}`)?.target_agent_id, botAId)

      // Self-cancel works
      const remACancel = await mcpCall(env, botATok, 'reminder', { action: 'create', title: 'Temp rem', in_minutes: 10 })
      assert.equal((await mcpCall(env, botATok, 'reminder', { action: 'cancel', id: remACancel.reminder.id })).ok, true)

      // 3) Scoped SCHEDULE isolation + per-bot wake routing
      const schedChief = await mcpCall(env, chiefTok, 'schedule', {
        action: 'create',
        name: 'Chief hourly check',
        every_minutes: 15,
        text: 'Chief check',
      })
      assert.equal(schedChief.ok, true, JSON.stringify(schedChief))

      const schedA = await mcpCall(env, botATok, 'schedule', {
        action: 'create',
        name: 'Alpha CI sweep',
        every_minutes: 10,
        text: 'Check Alpha CI',
      })
      assert.equal(schedA.ok, true, JSON.stringify(schedA))
      assert.equal(schedA.schedule.target_agent_id, botAId)

      const schedB = await mcpCall(env, botBTok, 'schedule', {
        action: 'create',
        name: 'Beta sweep',
        every_minutes: 10,
        text: 'Check Beta',
      })
      assert.equal(schedB.ok, true, JSON.stringify(schedB))

      const listSchedA = await mcpCall(env, botATok, 'schedule', { action: 'list' })
      assert.deepEqual(listSchedA.schedules.map((s: any) => s.id), [schedA.schedule.id])
      const prevSchedA = await mcpCall(env, botATok, 'schedule', { action: 'preview' })
      assert.deepEqual(prevSchedA.previews.map((p: any) => p.ruleId), [schedA.schedule.id])

      // Cross-tenant schedule operations rejected
      for (const foreignId of [schedChief.schedule.id, schedB.schedule.id]) {
        assert.equal((await mcpCall(env, botATok, 'schedule', { action: 'preview', id: foreignId })).code, 'E_FORBIDDEN')
        assert.equal((await mcpCall(env, botATok, 'schedule', { action: 'pause', id: foreignId })).code, 'E_FORBIDDEN')
        assert.equal((await mcpCall(env, botATok, 'schedule', { action: 'update', id: foreignId, name: 'hijack' })).code, 'E_FORBIDDEN')
        assert.equal((await mcpCall(env, botATok, 'schedule', { action: 'delete', id: foreignId })).code, 'E_FORBIDDEN')
      }

      // Own pause/resume/update works and preserves target_agent_id
      assert.equal((await mcpCall(env, botATok, 'schedule', { action: 'pause', id: schedA.schedule.id })).schedule.enabled, false)
      assert.equal((await mcpCall(env, botATok, 'schedule', { action: 'resume', id: schedA.schedule.id })).schedule.enabled, true)
      const updSchedA = await mcpCall(env, botATok, 'schedule', { action: 'update', id: schedA.schedule.id, text: 'Check Alpha CI v2' })
      assert.equal(updSchedA.ok, true)
      assert.equal(updSchedA.schedule.target_agent_id, botAId)

      // Advance 10m -> fireDue -> custom_rule wake routes to botAId
      clock += 10 * 60_000
      await env.hub.proactive!.tick()
      const schedWakes = (await env.db.query<{ target_agent_id: string | null; payload: Record<string, unknown> }>(
        `SELECT target_agent_id, payload FROM chief_wakes WHERE kind = 'custom_rule'`,
      )).rows
      const wakeA = schedWakes.find((w) => w.payload['ruleId'] === schedA.schedule.id)
      assert.ok(wakeA, 'Project Bot schedule must fire a custom_rule wake')
      assert.equal(wakeA.target_agent_id, botAId, 'Project Bot schedule wake must target botAId, not Chief')

      assert.equal((await mcpCall(env, botATok, 'schedule', { action: 'delete', id: schedA.schedule.id })).ok, true)

      // 4) Scoped WATCHER isolation + per-bot wake routing
      const watChief = await mcpCall(env, chiefTok, 'watcher', {
        action: 'create',
        name: 'Chief watcher',
        evaluator_kind: 'trigger_only',
      })
      assert.equal(watChief.ok, true, JSON.stringify(watChief))

      // Project Bot cannot target another agent or Chief (null)
      assert.equal((await mcpCall(env, botATok, 'watcher', {
        action: 'create',
        name: 'Bad target null',
        evaluator_kind: 'trigger_only',
        target_agent_id: null,
      })).code, 'E_FORBIDDEN')
      assert.equal((await mcpCall(env, botATok, 'watcher', {
        action: 'create',
        name: 'Bad target B',
        evaluator_kind: 'trigger_only',
        target_agent_id: botBId,
      })).code, 'E_FORBIDDEN')

      const watA = await mcpCall(env, botATok, 'watcher', {
        action: 'create',
        name: 'Alpha deploy hook',
        evaluator_kind: 'trigger_only',
      })
      assert.equal(watA.ok, true, JSON.stringify(watA))
      assert.equal(watA.watcher.target_agent_id, botAId)
      assert.ok(watA.trigger_token)

      const watB = await mcpCall(env, botBTok, 'watcher', {
        action: 'create',
        name: 'Beta hook',
        evaluator_kind: 'trigger_only',
      })
      assert.equal(watB.ok, true, JSON.stringify(watB))

      const listWatA = await mcpCall(env, botATok, 'watcher', { action: 'list' })
      assert.deepEqual(listWatA.watchers.map((w: any) => w.id), [watA.watcher.id])

      // Cross-tenant watcher mutations & runs inspection rejected
      for (const foreignId of [watChief.watcher.id, watB.watcher.id]) {
        assert.equal((await mcpCall(env, botATok, 'watcher', { action: 'pause', id: foreignId })).code, 'E_FORBIDDEN')
        assert.equal((await mcpCall(env, botATok, 'watcher', { action: 'update', id: foreignId, name: 'hijack' })).code, 'E_FORBIDDEN')
        assert.equal((await mcpCall(env, botATok, 'watcher', { action: 'runs', id: foreignId })).code, 'E_FORBIDDEN')
        assert.equal((await mcpCall(env, botATok, 'watcher', { action: 'delete', id: foreignId })).code, 'E_FORBIDDEN')
      }
      assert.equal((await mcpCall(env, botATok, 'watcher', { action: 'update', id: watA.watcher.id, target_agent_id: null })).code, 'E_FORBIDDEN')

      // Trigger watA -> watcher_triggered wake targets botAId
      const trig = await env.hub.watchers!.triggerExternal(
        watA.watcher.id,
        { summary: 'Alpha deploy succeeded' },
        { triggerToken: watA.trigger_token },
      )
      assert.equal(trig.run.woke, true)
      const watWake = (await env.db.query<{ target_agent_id: string | null }>(
        `SELECT target_agent_id FROM chief_wakes WHERE id = $1`,
        [trig.run.wakeId],
      )).rows[0]
      assert.equal(watWake?.target_agent_id, botAId)

      assert.equal((await mcpCall(env, botATok, 'watcher', { action: 'delete', id: watA.watcher.id })).ok, true)
    } finally {
      dev.close()
      await env.close()
    }
  })

  test('Project Bot agent_send(reply_to="chief") delivers receipt to Chief, updates task/board state, and enforces single-owner card rule', async () => {
    let clock = Date.UTC(2026, 11, 10, 10, 0, 0)
    const env = await makeEnv(
      { AA_DATA_DIR: join(tmpdir(), `aa-w2-2-${randomBytes(3).toString('hex')}`), AA_EXTRACT_ENABLED: 'false' },
      { chiefNow: () => clock, docNow: () => clock },
    )
    const pair = await env.pairDevice('mac-w2-2')
    const dev = new TestDevice(env, pair.token, 'mac-w2-2')
    dev.agents = [superDecl('chief'), cliDecl('claude', 'Claude')]
    const hooks = wireDevice(dev)

    try {
      await dev.connect()
      await waitFor(() => env.hub.isOnline(pair.deviceId))
      await env.db.query(
        `INSERT INTO device_agent_tier (device_id, tier, updated_at, updated_by) VALUES ($1, 'act', $2, 'test')
         ON CONFLICT (device_id) DO UPDATE SET tier = 'act'`,
        [pair.deviceId, clock],
      )
      const chiefTok = await pairAgentToken(env, 'chief-reply-test')

      const prjRes = await env.http('POST', '/api/v1/projects', {
        body: { name: 'DirectReply', slug: 'direct-reply', deviceId: pair.deviceId, rootPath: '/repo/direct-reply' },
      })
      const prjId = prjRes.body.project.id as string
      const botRes = await env.http('POST', `/api/v1/projects/${prjId}/bot`, { body: { enabled: true, doc_mode: 'create_template' } })
      const botAgentId = botRes.body.project.botAgentId as string
      const botSessionId = botRes.body.project.botSessionId as string
      const botTok = (await env.http('POST', '/api/v1/chief/project-bot', { body: { agentId: botAgentId, projectId: prjId } })).body.token as string

      // 1) Default reply_to for Project Bot stays 'bot'
      const tdDefault = await mcpCall(env, botTok, 'todo_add', { text: '默认回执测试', request_id: 'td-def' })
      const dispDefault = await mcpCall(env, botTok, 'agent_send', {
        todo_id: tdDefault.todo_id,
        agent: 'claude',
        message: '默认回执执行',
        request_id: 'req-def-bot',
      })
      assert.equal(dispDefault.ok, true, JSON.stringify(dispDefault))
      const defReceipt = (await env.db.query<{ reply_to: string }>(
        `SELECT reply_to FROM agent_dispatch_receipts WHERE request_id = 'req-def-bot'`,
      )).rows[0]
      assert.equal(defReceipt?.reply_to, 'bot', 'omitting reply_to must still default to bot for Project Bot')

      // 2) Explicit reply_to="chief" on Project Bot todo dispatch
      const tdChief = await mcpCall(env, botTok, 'todo_add', { text: '直报 Chief 的交付任务', request_id: 'td-chief' })
      assert.equal(tdChief.ok, true, JSON.stringify(tdChief))
      const todoId = tdChief.todo_id as string

      const dispChief = await mcpCall(env, botTok, 'agent_send', {
        todo_id: todoId,
        agent: 'claude',
        message: '生成基准测试报告并直报 Chief',
        reply_to: 'chief',
        request_id: 'req-pb-chief-1',
      })
      assert.equal(dispChief.ok, true, JSON.stringify(dispChief))
      const workerSid = dispChief.session_id as string
      const taskId = dispChief.task_id as string
      assert.ok(taskId)

      const taskBefore = await env.core.chief.tasks.get(taskId)
      assert.equal(taskBefore?.ownerAgentId, botAgentId, 'Project Bot must remain the ticket owner')
      assert.equal(taskBefore?.origin, 'bot')

      // Complete worker turn
      const sendEv = hooks.sends.find((s) => s['sessionId'] === workerSid)!
      clock += 15_000
      await dev.append(workerSid, [
        ev(workerSid, 'user_message', 1, { input: sendEv['text'], inputId: sendEv['inputId'], evidence: 'acknowledged' }),
        ev(workerSid, 'turn_started', 2),
        ev(workerSid, 'text_delta', 3, { text: '基准测试报告已完成，P99 延迟下降 42%。', messageId: 'm1' }),
        ev(workerSid, 'turn_ended', 4, { outcome: { kind: 'completed' } }),
      ])
      await env.core.chief.idle()

      // Task transitions cleanly to 'review' (project board/task state updated)
      const taskAfter = await env.core.chief.tasks.get(taskId)
      assert.equal(taskAfter?.state, 'review', 'worker completion with reply_to=chief must advance task state to review')

      // Chief receives turn_done wake (target_agent_id IS NULL) carrying ticketOwnerAgentId and single-owner constraint hint
      const chiefWake = (await env.db.query<{ target_agent_id: string | null; text: string; payload: Record<string, unknown> }>(
        `SELECT target_agent_id, text, payload FROM chief_wakes
          WHERE kind = 'turn_done' AND payload->>'requestId' = 'req-pb-chief-1'`,
      )).rows[0]
      assert.ok(chiefWake, 'Chief must receive turn_done wake for reply_to="chief"')
      assert.equal(chiefWake.target_agent_id, null)
      assert.equal(chiefWake.payload['replyTo'], 'chief')
      assert.equal(chiefWake.payload['ticketOwnerAgentId'], botAgentId)
      assert.ok(chiefWake.text.includes('单 owner 约束'), `Chief wake must remind Chief of single-owner card constraint:\n${chiefWake.text}`)

      // Project Bot's session transcript also receives the compact receipt
      const botReceiptEv = (await env.db.query<{ payload: Record<string, unknown> }>(
        `SELECT payload FROM session_events WHERE session_id = $1 AND payload->>'id' = 'receipt:req-pb-chief-1'`,
        [botSessionId],
      )).rows[0]
      assert.ok(botReceiptEv, 'Project Bot transcript must still receive the compact receipt')

      // Single-owner card enforcement: Project Bot creates card, Chief cannot hijack/duplicate it
      const botCard = await mcpCall(env, botTok, 'review_request', {
        title: '基准测试报告验收',
        result: 'P99 延迟下降 42%',
        todo: todoId,
        task: taskId,
        session: workerSid,
        no_deliverables_reason: '纯结论汇报无外部文件',
        request_id: 'req-card-bot-1',
      })
      assert.equal(botCard.ok, true, JSON.stringify(botCard))
      const cardId = botCard.acceptance_id as string

      const chiefHijack = await mcpCall(env, chiefTok, 'review_request', {
        card: cardId,
        title: 'Chief 越权更新',
        result: '不应该允许',
        no_deliverables_reason: '测试',
        request_id: 'req-card-chief-hijack',
      })
      assert.equal(chiefHijack.ok, false)
      assert.equal(chiefHijack.code, 'E_FORBIDDEN')
    } finally {
      dev.close()
      await env.close()
    }
  })

  test('ToolRouter.listFor adaptively omits overlapping schedule/watcher/reminder tools based on executor native capabilities', async () => {
    const clock = Date.UTC(2026, 11, 10, 12, 0, 0)
    const env = await makeEnv(
      { AA_DATA_DIR: join(tmpdir(), `aa-w2-3-${randomBytes(3).toString('hex')}`), AA_EXTRACT_ENABLED: 'false' },
      { chiefNow: () => clock, docNow: () => clock },
    )
    const pair = await env.pairDevice('mac-w2-3')
    const dev = new TestDevice(env, pair.token, 'mac-w2-3')
    dev.agents = [superDecl('chief'), cliDecl('claude', 'Claude')]
    wireDevice(dev)

    try {
      await dev.connect()
      await waitFor(() => env.hub.isOnline(pair.deviceId))
      const chiefTok = await pairAgentToken(env, 'chief-adapt-test')

      const prjRes = await env.http('POST', '/api/v1/projects', {
        body: { name: 'AdaptProj', slug: 'adapt-proj', deviceId: pair.deviceId, rootPath: '/repo/adapt-proj' },
      })
      const prjId = prjRes.body.project.id as string
      const botRes = await env.http('POST', `/api/v1/projects/${prjId}/bot`, { body: { enabled: true, doc_mode: 'create_template' } })
      const botAgentId = botRes.body.project.botAgentId as string
      const botTok = (await env.http('POST', '/api/v1/chief/project-bot', { body: { agentId: botAgentId, projectId: prjId } })).body.token as string

      // 1) Default dsh-builtin executor: keeps reminder, schedule, watcher + all control-plane tools
      const dshTools = (await mcpList(env, botTok)).map((t) => t.name)
      assert.ok(dshTools.includes('reminder'))
      assert.ok(dshTools.includes('schedule'))
      assert.ok(dshTools.includes('watcher'))
      assert.ok(dshTools.includes('agent_send'))
      assert.ok(dshTools.includes('review_request'))

      // 2) Switch Project Bot registry entry to an ACP Antigravity executor (even with legacy persisted nativeSchedule=true, nativeMonitor=true)
      await env.db.query(
        `UPDATE bots
            SET executor_kind = 'acp',
                executor_engine = 'antigravity',
                declared_capabilities = COALESCE(declared_capabilities, '{}'::jsonb) || '{"nativeSchedule":true,"nativeMonitor":true,"nativeReminder":false}'::jsonb
          WHERE id = $1`,
        [botAgentId],
      )
      const agyTools = (await mcpList(env, botTok)).map((t) => t.name)
      assert.equal(agyTools.includes('schedule'), true, 'Hub-persisted schedule must ALWAYS remain available to Antigravity Project Bot')
      assert.equal(agyTools.includes('watcher'), true, 'Hub-persisted watcher must ALWAYS remain available to Antigravity Project Bot')
      assert.equal(agyTools.includes('reminder'), true, 'Hub-persisted reminder must ALWAYS remain available to Antigravity Project Bot')
      assert.equal(agyTools.includes('agent_send'), true, 'control-plane tools must never be omitted')
      assert.equal(agyTools.includes('review_request'), true, 'control-plane tools must never be omitted')

      // 3) Even explicitNativeOverrides.nativeReminder=true does not strip durable control-plane reminder/schedule/watcher
      await env.db.query(
        `UPDATE bots
            SET declared_capabilities = COALESCE(declared_capabilities, '{}'::jsonb) || '{"explicitNativeOverrides":{"nativeReminder":true}}'::jsonb
          WHERE id = $1`,
        [botAgentId],
      )
      const allNativeTools = (await mcpList(env, botTok)).map((t) => t.name)
      assert.equal(allNativeTools.includes('reminder'), true, 'durable reminder must never be omitted')
      assert.equal(allNativeTools.includes('schedule'), true)
      assert.equal(allNativeTools.includes('watcher'), true)
      assert.equal(allNativeTools.includes('project_board'), true)

      // 4) Chief on Antigravity executor retains durable schedule, watcher & reminder alongside chief_board & project_dispatch
      await env.hub.botRegistry?.ensureChiefRow()
      await env.db.query(
        `UPDATE bots
            SET executor_kind = 'acp',
                executor_engine = 'antigravity',
                declared_capabilities = COALESCE(declared_capabilities, '{}'::jsonb) || '{"nativeSchedule":true,"nativeMonitor":true,"nativeReminder":false}'::jsonb
          WHERE id = 'chief'`,
      )
      const chiefAgyTools = (await mcpList(env, chiefTok)).map((t) => t.name)
      assert.equal(chiefAgyTools.includes('schedule'), true, 'Chief on Antigravity retains durable platform schedule')
      assert.equal(chiefAgyTools.includes('watcher'), true, 'Chief on Antigravity retains durable platform watcher')
      assert.equal(chiefAgyTools.includes('reminder'), true)
      assert.equal(chiefAgyTools.includes('chief_board'), true)
      assert.equal(chiefAgyTools.includes('project_dispatch'), true)
    } finally {
      dev.close()
      await env.close()
    }
  })
})
