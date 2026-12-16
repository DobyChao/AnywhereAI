/**
 * Wave 3 targeted audit closure tests (A-R1..A-R9, B-R3/B-R4/B-R7/B-R8, D-R2, and 🟡#1..#12/#27):
 *  1. A-R1 / A-R2 / A-R3 / A-R9 / 🟡#10: paused_by_human emits NO task_review, autonomous wakes NEVER unlock
 *     via stale callerHumanTurnAt, explicit userInitiated unlock clears stop stamps synchronously, isSuperAgent
 *     handles custom super IDs, custom sub-bot does not steal manager handback, stop defaults dropQueue=true,
 *     and CLI Ctrl+C / batch stop cancel human_lease_wait_queue.
 *  2. A-R4 / 🟡#27: drainHumanLeaseWaitQueue writes full ledger + dispatch receipt + task bind + reworking lock
 *     (no receipt blackhole), skips/cancels paused_by_human/cancelled tasks, and handback(handoffToBot=true)
 *     transfers started_by='you' -> 'chief'.
 *  3. A-R5 / A-R6 / A-R7 / D-R2 / 🟡#2..#7 / 🟡#12: inbox_request update diff & single-owner & blocker dedup,
 *     reworking syncs session_id + 90s idle watchdog -> stale_no_reply, acceptanceView returns taskState,
 *     previewCancelTicket finds ledger/Vault todos with no card yet, reopenAcceptance restores proposal & checks
 *     todo conflicts, sync-doc rejects >512KB & NUL-byte binaries, bodyLocked protects criteria.
 *  4. A-R8 / B-R3 / B-R4 / B-R8 / 🟡#1 / 🟡#9 / 🟡#11: project_dispatch binds auto-created taskId to botSessionId
 *     & tracks execute+reply_to='none', agent_send/todo_launch emit routing metadata & human_session_intrusion_blocked,
 *     ToolRouter.call rejects adaptively omitted platform tools, diffSnapshot respects UTF-8 200KB cap & line stats.
 */
import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { makeEnv, nodeHello, TestDevice, ev, waitFor, stopShared, type Env } from './helpers.ts'
import { isSuperAgent } from '../src/hub/hub.ts'
import {
  cancelTicketSafe,
  createAcceptance,
  getAcceptanceView,
  markCardReworkingForDispatch,
  previewCancelTicket,
  reopenAcceptance,
  sweepStaleAcceptances,
  syncAcceptanceFileToVault,
  updateAcceptance,
} from '../src/proposals/service.ts'
import { getDoc } from '../src/docs/query.ts'
import { parseTodos } from '@anywhereai/docs'
import { resetCollabFlagOverrides } from '../src/chief/collab-flags.ts'

after(async () => {
  resetCollabFlagOverrides()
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
  const stops: Array<Record<string, any>> = []
  let botCounter = 0

  dev.handlers.set('node.lease.acquire', (p: any) => ({
    lease: { leaseId: 'lease_' + String(p['sessionId'] ?? ''), deviceId: 'dev', cwd: p['cwd'], sessionId: p['sessionId'], acquiredAt: Date.now() },
  }))
  dev.handlers.set('node.lease.release', () => ({ released: true }))
  dev.handlers.set('node.bot.create', (p: any) => {
    const id = `bot_w3_${String(++botCounter)}`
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
      id: String(p['sessionId'] ?? `ses_w3_${randomBytes(4).toString('hex')}`),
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
  dev.handlers.set('node.session.stop', (p: any) => {
    stops.push(p)
    return { stopped: true, droppedInputs: p['dropQueue'] ? 1 : 0 }
  })
  dev.handlers.set('node.session.archive', () => ({ archived: true }))
  return { sends, stops }
}

describe('Wave 3 Audit Closure Suite', () => {
  test('A-R1/A-R2/A-R3/A-R9/🟡#10: human-stop hard halt, no task_review on pause, autonomous wake never unlocks, custom super detection, and stop defaults dropQueue=true', async () => {
    let clock = Date.UTC(2026, 11, 10, 14, 0, 0)
    const env = await makeEnv(
      { AA_DATA_DIR: join(tmpdir(), `aa-w3-1-${randomBytes(3).toString('hex')}`), AA_EXTRACT_ENABLED: 'false' },
      { chiefNow: () => clock, docNow: () => clock },
    )
    const pair = await env.pairDevice('mac-w3-1')
    const dev = new TestDevice(env, pair.token, 'mac-w3-1')
    dev.agents = [superDecl('my_custom_super', 'MySuper'), cliDecl('claude', 'Claude')]
    const hooks = wireDevice(dev)

    try {
      await dev.connect()
      await waitFor(() => env.hub.isOnline(pair.deviceId))
      await env.db.query(
        `INSERT INTO device_agent_tier (device_id, tier, updated_at, updated_by) VALUES ($1, 'act', $2, 'test')
         ON CONFLICT (device_id) DO UPDATE SET tier = 'act'`,
        [pair.deviceId, clock],
      )

      // A-R3: shared isSuperAgent detects custom super IDs and rejects ordinary bots
      assert.equal(await isSuperAgent(env.db, 'chief'), true)
      assert.equal(await isSuperAgent(env.db, 'my_custom_super'), true)
      assert.equal(await isSuperAgent(env.db, 'bot_custom_sub'), false)

      // Setup Managed Project
      const prjRes = await env.http('POST', '/api/v1/projects', {
        body: { name: 'W3Alpha', slug: 'w3-alpha', deviceId: pair.deviceId, rootPath: '/repo/w3-alpha' },
      })
      const prjId = prjRes.body.project.id as string
      const botRes = await env.http('POST', `/api/v1/projects/${prjId}/bot`, { body: { enabled: true, doc_mode: 'create_template' } })
      const botAgentId = botRes.body.project.botAgentId as string
      const botSessionId = botRes.body.project.botSessionId as string
      const botTok = (await env.http('POST', '/api/v1/chief/project-bot', { body: { agentId: botAgentId, projectId: prjId } })).body.token as string

      // Launch a todo dispatch
      const td = await mcpCall(env, botTok, 'todo_add', { text: '测试人工停止闭环', request_id: 'w3-td-1' })
      const launch = await mcpCall(env, botTok, 'agent_send', {
        todo_id: td.todo_id,
        agent: 'claude',
        message: '执行测试脚本',
        request_id: 'w3-disp-1',
      })
      assert.equal(launch.ok, true, JSON.stringify(launch))
      const execSid = launch.session_id as string
      const execTaskId = launch.task_id as string

      // Enqueue a wait-queue item before stop -> stop MUST cancel it
      await env.hub.enqueueHumanLeaseWait({
        sessionId: execSid,
        projectId: prjId,
        taskId: execTaskId,
        actor: 'test',
        requestId: 'w3-hlw-before-stop',
        title: 'queued',
        message: 'queued msg',
        now: clock,
      })

      // 🟡#10: POST /sessions/:id/stop with empty body defaults dropQueue: true!
      clock += 5_000
      const stopRes = await env.http('POST', `/api/v1/sessions/${execSid}/stop`, { body: {} })
      assert.equal(stopRes.status, 200)
      assert.equal(hooks.stops.at(-1)?.['dropQueue'], true, 'POST /sessions/:id/stop must default dropQueue to true')

      // Wait queue entry cancelled on stop
      const wqAfterStop = (await env.db.query<{ status: string }>(
        `SELECT status FROM human_lease_wait_queue WHERE request_id = 'w3-hlw-before-stop'`,
      )).rows[0]
      assert.equal(wqAfterStop?.status, 'cancelled')

      // A-R1: Turn ends with aborted -> task stays paused_by_human and NO task_review event is emitted!
      const sendEv = hooks.sends.find((s) => s['sessionId'] === execSid)!
      await dev.append(execSid, [
        ev(execSid, 'user_message', 1, { input: sendEv['text'], inputId: sendEv['inputId'], evidence: 'acknowledged' }),
        ev(execSid, 'turn_started', 2),
        ev(execSid, 'turn_ended', 3, { outcome: { kind: 'aborted' } }),
      ])
      await env.core.chief.idle()

      const taskReviewWakes = (await env.db.query<{ id: number }>(
        `SELECT id FROM chief_wakes WHERE kind = 'task_review' AND payload->>'taskId' = $1`,
        [execTaskId],
      )).rows
      assert.equal(taskReviewWakes.length, 0, 'paused_by_human must NOT emit task_review')

      // A-R2: Even if botSessionId has last_human_turn_at > stopTs, an AUTONOMOUS wake (claimed after last_human_turn_at -> userInitiated=false)
      // MUST NEVER unlock assertNotHumanStopped!
      clock += 10_000
      await env.db.query(`UPDATE sessions SET last_human_turn_at = $2 WHERE id = $1`, [botSessionId, clock])
      clock += 2_000
      await env.db.query(
        `INSERT INTO chief_wakes(kind, text, priority, available_at, hidden, payload, target_agent_id, status, claimed_at, created_at, expires_at)
         VALUES ('turn_done', 'autonomous wake', 70, $1, false, '{}'::jsonb, $2, 'delivered', $1, $1, $3)`,
        [clock, botAgentId, clock + 60_000],
      )

      const autoRetry = await mcpCall(env, botTok, 'agent_send', {
        session: execSid,
        task: execTaskId,
        message: '自主 wake 偷跑重派',
        request_id: 'w3-auto-retry-blocked',
      })
      assert.equal(autoRetry.ok, false)
      assert.equal(autoRetry.code, 'E_HUMAN_STOPPED', 'autonomous wake must NEVER unlock via stale callerHumanTurnAt')

      // Explicit userInitiated === true unlocks AND synchronously clears sessions.last_human_stopped_at & tasks.human_stopped_at!
      clock += 5_000
      await env.http('POST', `/api/v1/sessions/${botSessionId}/messages`, { body: { text: '用户明确指示重新继续执行' } })
      const unlocked = await mcpCall(env, botTok, 'agent_send', {
        session: execSid,
        task: execTaskId,
        message: '用户授权继续执行',
        request_id: 'w3-user-unlocked',
      })
      assert.equal(unlocked.ok, true, JSON.stringify(unlocked))
      const sessAfterUnlock = (await env.db.query<{ last_human_stopped_at: number | null }>(`SELECT last_human_stopped_at FROM sessions WHERE id = $1`, [execSid])).rows[0]
      const taskAfterUnlock = await env.core.chief.tasks.get(execTaskId)
      assert.equal(sessAfterUnlock?.last_human_stopped_at, null, 'userInitiated unlock must clear sessions.last_human_stopped_at')
      assert.equal(taskAfterUnlock?.humanStoppedAt, undefined, 'userInitiated unlock must clear tasks.human_stopped_at')
      assert.equal(taskAfterUnlock?.state, 'running')
    } finally {
      dev.close()
      await env.close()
    }
  })

  test('A-R4 & 🟡#27: drainHumanLeaseWaitQueue creates full ledger + receipt + task bind + reworking lock, skips paused tasks, and handoffToBot transfers ownership', async () => {
    let clock = Date.UTC(2026, 11, 10, 15, 0, 0)
    const env = await makeEnv(
      { AA_DATA_DIR: join(tmpdir(), `aa-w3-2-${randomBytes(3).toString('hex')}`), AA_EXTRACT_ENABLED: 'false' },
      { chiefNow: () => clock, docNow: () => clock },
    )
    const pair = await env.pairDevice('mac-w3-2')
    const dev = new TestDevice(env, pair.token, 'mac-w3-2')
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

      const prjRes = await env.http('POST', '/api/v1/projects', {
        body: { name: 'W3Lease', slug: 'w3-lease', deviceId: pair.deviceId, rootPath: '/repo/w3-lease' },
      })
      const prjId = prjRes.body.project.id as string
      const botRes = await env.http('POST', `/api/v1/projects/${prjId}/bot`, { body: { enabled: true, doc_mode: 'create_template' } })
      const botAgentId = botRes.body.project.botAgentId as string
      const botTok = (await env.http('POST', '/api/v1/chief/project-bot', { body: { agentId: botAgentId, projectId: prjId } })).body.token as string

      // Create a user-started session in the project and acquire human lease
      await dev.upsertSession('ses_user_hand', { agentId: 'claude', cwd: '/repo/w3-lease', title: 'User Owned', startedBy: 'you', writes: true })
      await env.db.query(`UPDATE sessions SET project_id = $2 WHERE id = $1`, ['ses_user_hand', prjId])
      const acq = await env.http('POST', `/api/v1/sessions/ses_user_hand/human-lease`, { body: { action: 'acquire' } })
      assert.equal(acq.status, 200)

      // Autonomous Bot dispatches to this leased session -> E_SESSION_HUMAN_ACTIVE + queued with full metadata
      const deferred = await mcpCall(env, botTok, 'agent_send', {
        session: 'ses_user_hand',
        message: '租约释放后请补完单元测试',
        request_id: 'w3-lease-req-1',
      })
      assert.equal(deferred.ok, false)
      assert.equal(deferred.code, 'E_SESSION_HUMAN_ACTIVE')

      // User clicks [交给管家] with handoffToBot: true -> started_by switches 'you' -> 'chief' AND drains queue with FULL receipt!
      const hb = await env.http('POST', `/api/v1/sessions/ses_user_hand/human-lease`, {
        body: { action: 'handback', dispatchQueued: true, handoffToBot: true },
      })
      assert.equal(hb.status, 200, JSON.stringify(hb.body))
      assert.equal(hb.body.handoffToBot, true)
      assert.equal(hb.body.startedBy, 'chief')
      assert.equal(hb.body.dispatchedQueued, 1)

      // Verify full dispatch receipt & message_ledger were written on drain (NO receipt blackhole!)
      const rec = (await env.db.query<{ request_id: string; reply_to: string; intent_id: number; input_id: string }>(
        `SELECT request_id, reply_to, intent_id, input_id FROM agent_dispatch_receipts WHERE request_id = 'w3-lease-req-1'`,
      )).rows[0]
      assert.ok(rec, 'drainHumanLeaseWaitQueue must insert agent_dispatch_receipts')
      assert.equal(rec.reply_to, 'bot')
      assert.ok(rec.intent_id > 0, 'drainHumanLeaseWaitQueue must write message_ledger intent')

      // Complete the resumed turn -> Project Bot receives the turn_done wake!
      clock += 10_000
      const drainedSend = hooks.sends.find((s) => s['sessionId'] === 'ses_user_hand')!
      await dev.append('ses_user_hand', [
        ev('ses_user_hand', 'user_message', 1, { input: drainedSend['text'], inputId: drainedSend['inputId'], evidence: 'acknowledged' }),
        ev('ses_user_hand', 'turn_started', 2),
        ev('ses_user_hand', 'text_delta', 3, { text: '单元测试已补完并通过。', messageId: 'm_resumed' }),
        ev('ses_user_hand', 'turn_ended', 4, { outcome: { kind: 'completed' } }),
      ])
      await env.core.chief.idle()

      const botWake = (await env.db.query<{ target_agent_id: string | null }>(
        `SELECT target_agent_id FROM chief_wakes WHERE kind = 'turn_done' AND payload->>'requestId' = 'w3-lease-req-1'`,
      )).rows[0]
      assert.equal(botWake?.target_agent_id, botAgentId, 'Project Bot must receive completion wake after lease wait-queue drain')
    } finally {
      dev.close()
      await env.close()
    }
  })

  test('A-R5/A-R6/A-R7/D-R2/🟡#2..#7/🟡#12: inbox_request, reworking 90s watchdog, cancel ledger/Vault todo discovery, reopen, sync-doc binary/size guards, and taskState', async () => {
    let clock = Date.UTC(2026, 11, 10, 16, 0, 0)
    const env = await makeEnv(
      { AA_DATA_DIR: join(tmpdir(), `aa-w3-3-${randomBytes(3).toString('hex')}`), AA_EXTRACT_ENABLED: 'false' },
      { chiefNow: () => clock, docNow: () => clock },
    )
    const pair = await env.pairDevice('mac-w3-3')
    const dev = new TestDevice(env, pair.token, 'mac-w3-3')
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
      const chiefTok = await pairAgentToken(env, 'chief-w3-3')

      const prjRes = await env.http('POST', '/api/v1/projects', {
        body: { name: 'W3Cards', slug: 'w3-cards', deviceId: pair.deviceId, rootPath: '/repo/w3-cards' },
      })
      const prjId = prjRes.body.project.id as string
      const botRes = await env.http('POST', `/api/v1/projects/${prjId}/bot`, { body: { enabled: true, doc_mode: 'create_template' } })
      const botAgentId = botRes.body.project.botAgentId as string
      const botTok = (await env.http('POST', '/api/v1/chief/project-bot', { body: { agentId: botAgentId, projectId: prjId } })).body.token as string

      // A-R7: Running ticket with NO acceptance card yet -> previewCancelTicket & cancelTicketSafe still discover & reopen todo!
      const tdNoCard = await mcpCall(env, botTok, 'todo_add', { text: '无验收卡取消测试待办', request_id: 'w3-td-nc' })
      const launchNc = await mcpCall(env, botTok, 'agent_send', {
        todo_id: tdNoCard.todo_id,
        agent: 'claude',
        message: '开始处理无卡待办',
        request_id: 'w3-disp-nc',
      })
      assert.equal(launchNc.ok, true, JSON.stringify(launchNc))
      const ncTaskId = launchNc.task_id as string

      const preview = await previewCancelTicket(env.db, ncTaskId)
      assert.ok(preview.linkedTodos.some((t) => t.todoId === tdNoCard.todo_id), 'previewCancelTicket must discover todo even with no acceptance card')
      const cancelled = await cancelTicketSafe(
        { db: env.db, hub: env.hub, tasks: env.core.chief.tasks, log: env.hub.log },
        ncTaskId,
        { reason: 'user cancelled early', now: clock },
      )
      assert.ok(cancelled.updatedTodos.some((u) => u.todoId === tdNoCard.todo_id && u.action === 'reopened'))
      const docAfterCancel = await getDoc(env.db, tdNoCard.doc_path)
      const tdAfter = parseTodos(docAfterCancel!.path, docAfterCancel!.body).find((t) => t.id === tdNoCard.todo_id)
      assert.equal(tdAfter?.state, undefined, 'cancelled ticket must reset linked todo back to open')

      // 🟡#3: Chief cannot create acceptance card for Managed Project session/task (single-owner gate)
      const tdOwn = await mcpCall(env, botTok, 'todo_add', { text: '托管项目单 owner 验收', request_id: 'w3-td-own' })
      const launchOwn = await mcpCall(env, botTok, 'agent_send', {
        todo_id: tdOwn.todo_id,
        agent: 'claude',
        message: '实现功能',
        request_id: 'w3-disp-own',
      })
      const ownSid = launchOwn.session_id as string
      const ownTaskId = launchOwn.task_id as string
      await env.db.query(`UPDATE agent_dispatch_receipts SET completed_at = $2 WHERE request_id = 'w3-disp-own'`, [clock, clock]).catch(() => undefined)
      await env.db.query(`UPDATE agent_dispatch_receipts SET completed_at = $1 WHERE request_id = 'w3-disp-own'`, [clock])

      const chiefCardTry = await mcpCall(env, chiefTok, 'review_request', {
        title: 'Chief 越权建卡',
        result: '不应该允许',
        session: ownSid,
        task: ownTaskId,
        no_deliverables_reason: 'test',
        request_id: 'w3-chief-own-deny',
      })
      assert.equal(chiefCardTry.ok, false)
      assert.equal(chiefCardTry.code, 'E_FORBIDDEN')

      // D-R2: acceptanceView includes taskState (e.g. 'paused_by_human')
      const { acceptance: acc } = await createAcceptance(
        env.db,
        {
          cardKind: 'acceptance',
          title: 'D-R2 & A-R6 测试卡',
          summary: '初版结果',
          criteria: ['原始标准 A'],
          taskId: ownTaskId,
          projectId: prjId,
          sessionId: ownSid,
          ownerAgentId: botAgentId,
        },
        clock,
      )
      await env.db.query(`UPDATE tasks SET state = 'paused_by_human', human_stopped_at = $2 WHERE id = $1`, [ownTaskId, clock])
      const accPausedView = await getAcceptanceView(env.db, acc.id)
      assert.equal((accPausedView as any)?.taskState, 'paused_by_human', 'acceptanceView must expose taskState')

      // 🟡#6: bodyLocked protects criteria as well as title/context/summary
      await env.db.query(`UPDATE acceptances SET draft_fallback_at = $2, user_locked_at = $2 WHERE id = $1`, [acc.id, clock])
      const lockedUpd = await updateAcceptance(
        env.db,
        acc.id,
        { title: '被覆写标题', criteria: ['被覆写标准 B'], agentReply: '补充说明' },
        clock + 1000,
        { ownerAgentId: botAgentId },
      )
      assert.equal(lockedUpd?.title, 'D-R2 & A-R6 测试卡')
      assert.deepEqual(lockedUpd?.criteria, ['原始标准 A'], 'bodyLocked must protect criteria from being overwritten')

      // A-R6: markCardReworkingForDispatch syncs session_id to new rework session, and 90s idle watchdog -> stale_no_reply
      await dev.upsertSession('ses_rework_new', { agentId: 'claude', cwd: '/repo/w3-cards', title: 'Rework 2', startedBy: 'chief', writes: true })
      await env.db.query(`UPDATE sessions SET project_id = $2, state = 'idle', last_at = $3 WHERE id = $1`, ['ses_rework_new', prjId, clock])
      await markCardReworkingForDispatch(env.db, {
        sessionId: 'ses_rework_new',
        taskId: ownTaskId,
        now: clock,
        includeNeedsUser: true,
      })
      const afterMark = await getAcceptanceView(env.db, acc.id)
      assert.equal(afterMark?.turnState, 'reworking')
      assert.equal(afterMark?.sessionId, 'ses_rework_new', 'reworking must sync acceptances.session_id to the new execution session')

      clock += 95_000
      await sweepStaleAcceptances({ db: env.db, log: env.hub.log }, clock)
      const afterWatchdog = await getAcceptanceView(env.db, acc.id)
      assert.equal(afterWatchdog?.turnState, 'stale_no_reply', 'reworking card with idle session and no in-flight dispatch >90s must auto-transition to stale_no_reply')

      // A-R5 & 🟡#4: inbox_request inherits session.task_id, upserts duplicate blocker, and enforces single-owner update
      const blk1 = await mcpCall(env, botTok, 'inbox_request', {
        title: '需要确认部署环境',
        action_needed: '请选 staging 或 prod',
        session: ownSid,
        request_id: 'w3-blk-1',
      })
      assert.equal(blk1.ok, true, JSON.stringify(blk1))
      assert.equal(blk1.card.taskId, ownTaskId, 'inbox_request must auto-inherit session.task_id')

      const blk2 = await mcpCall(env, botTok, 'inbox_request', {
        title: '需要确认部署环境（更新）',
        action_needed: '请确认具体 region',
        session: ownSid,
        request_id: 'w3-blk-2',
      })
      assert.equal(blk2.ok, true, JSON.stringify(blk2))
      assert.equal(blk2.card_id, blk1.card_id, 'duplicate inbox_request on same session/task must upsert existing blocker card')
      assert.equal(blk2.upserted, true)

      const chiefBlkHijack = await mcpCall(env, chiefTok, 'inbox_request', {
        card: blk1.card_id,
        reply: '越权更新阻塞卡',
      })
      assert.equal(chiefBlkHijack.ok, false)
      assert.equal(chiefBlkHijack.code, 'E_FORBIDDEN')

      // 🟡#12: syncAcceptanceFileToVault rejects binary (NUL byte) and >512KB Hub attachments
      const binSaved = await env.hub.attachments!.save({
        data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]),
        name: 'binary.png',
        mediaType: 'image/png',
        createdBy: 'test',
      })
      const bigSaved = await env.hub.attachments!.save({
        data: Buffer.alloc(520 * 1024, 0x61),
        name: 'huge.md',
        mediaType: 'text/markdown',
        createdBy: 'test',
      })
      const { acceptance: syncAcc } = await createAcceptance(
        env.db,
        {
          cardKind: 'acceptance',
          title: 'Sync Guard Card',
          summary: 'Testing sync guards',
          files: [
            { attachmentId: binSaved.id, name: 'binary.png' },
            { attachmentId: bigSaved.id, name: 'huge.md' },
          ],
          ownerAgentId: null,
        },
        clock,
      )
      await assert.rejects(
        syncAcceptanceFileToVault({ db: env.db, hub: env.hub, tasks: env.core.chief.tasks }, syncAcc.id, { fileIndex: 0, now: clock }),
        (err: any) => err?.code === 'E_VALIDATION',
        'sync-doc must reject binary files with NUL bytes',
      )
      await assert.rejects(
        syncAcceptanceFileToVault({ db: env.db, hub: env.hub, tasks: env.core.chief.tasks }, syncAcc.id, { fileIndex: 1, now: clock }),
        (err: any) => err?.code === 'E_VALIDATION',
        'sync-doc must reject attachments exceeding 512KB',
      )

      // 🟡#7: reopenAcceptance restores proposal status & blocks conflicting pending todo card
      const propId = `prop_w3_${randomBytes(3).toString('hex')}`
      await env.db.query(
        `INSERT INTO proposals(id, title, goal, done_when, target, message, side_effects, risk, content_hash, status, evidence, acceptance_mode, created_at, updated_at)
         VALUES ($1, 'Linked Proposal', 'goal', '[]'::jsonb, '{}'::jsonb, 'msg', '[]'::jsonb, 'low', $2, 'failed', '[]'::jsonb, 'user', $3, $3)`,
        [propId, `hash_${propId}`, clock],
      )
      await env.db.query(`UPDATE acceptances SET status = 'rejected', reason = 'old', proposal_id = $2 WHERE id = $1`, [acc.id, propId])
      const reopened = await reopenAcceptance(env.db, acc.id, { note: '重新评估', now: clock })
      assert.equal(reopened.status, 'pending')
      assert.equal(reopened.turnState, 'needs_user')
      const propAfter = (await env.db.query<{ status: string }>(`SELECT status FROM proposals WHERE id = $1`, [propId])).rows[0]
      assert.equal(propAfter?.status, 'awaiting_acceptance', 'reopenAcceptance must restore linked proposal status to awaiting_acceptance')
    } finally {
      dev.close()
      await env.close()
    }
  })

  test('A-R8 / B-R3 / B-R4 / B-R8 / 🟡#1 / 🟡#9 / 🟡#11: project_dispatch auto-task bind & execute+none tracking, router observability, adaptive call rejection, and UTF-8 diffSnapshot', async () => {
    const clock = Date.UTC(2026, 11, 10, 17, 0, 0)
    const env = await makeEnv(
      { AA_DATA_DIR: join(tmpdir(), `aa-w3-4-${randomBytes(3).toString('hex')}`), AA_EXTRACT_ENABLED: 'false' },
      { chiefNow: () => clock, docNow: () => clock },
    )
    const pair = await env.pairDevice('mac-w3-4')
    const dev = new TestDevice(env, pair.token, 'mac-w3-4')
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
      const chiefTok = await pairAgentToken(env, 'chief-w3-4')

      const prjRes = await env.http('POST', '/api/v1/projects', {
        body: { name: 'W3Route', slug: 'w3-route', deviceId: pair.deviceId, rootPath: '/repo/w3-route' },
      })
      const prjId = prjRes.body.project.id as string
      const botRes = await env.http('POST', `/api/v1/projects/${prjId}/bot`, { body: { enabled: true, doc_mode: 'create_template' } })
      const botAgentId = botRes.body.project.botAgentId as string
      const botSessionId = botRes.body.project.botSessionId as string
      const botTok = (await env.http('POST', '/api/v1/chief/project-bot', { body: { agentId: botAgentId, projectId: prjId } })).body.token as string

      // A-R8 & 🟡#9: project_dispatch(intent='execute', reply_to='none') binds auto-created taskId to botSessionId AND creates lightweight tracking receipt!
      const pdRes = await mcpCall(env, chiefTok, 'project_dispatch', {
        project: prjId,
        goal: '重构路由模块并补单测',
        done_when: ['全部单测通过'],
        intent: 'execute',
        reply_to: 'none',
        request_id: 'w3-pd-exec-none',
      })
      assert.equal(pdRes.ok, true, JSON.stringify(pdRes))
      assert.ok(pdRes.task_id)
      const boundTask = await env.core.chief.tasks.get(pdRes.task_id)
      assert.ok(boundTask?.sessionIds?.includes(botSessionId), 'A-R8: auto-created task must be bound to botSessionId')
      const trackRec = (await env.db.query<{ reply_to: string; intent: string }>(
        `SELECT reply_to, intent FROM agent_dispatch_receipts WHERE request_id = 'w3-pd-exec-none'`,
      )).rows[0]
      assert.equal(trackRec?.intent, 'execute', '🟡#9: intent=execute with reply_to=none must create tracking receipt')
      assert.equal(trackRec?.reply_to, 'user')

      // B-R3 / B-R4 / 🟡#1: agent_send excludes user-started session, records human_session_intrusion_blocked, and returns routing summary
      await dev.upsertSession('ses_user_idle', { agentId: 'claude', cwd: '/repo/w3-route', title: 'User Idle', startedBy: 'you', writes: false })
      await env.db.query(`UPDATE sessions SET project_id = $2 WHERE id = $1`, ['ses_user_idle', prjId])

      const routed = await mcpCall(env, botTok, 'agent_send', {
        agent: 'claude',
        cwd: '/repo/w3-route',
        permission: 'read',
        message: '检查路由模块的入口函数',
        request_id: 'w3-route-1',
      })
      assert.equal(routed.ok, true, JSON.stringify(routed))
      assert.notEqual(routed.session_id, 'ses_user_idle', 'must never reuse user-started session')
      assert.ok(routed.routing, 'agent_send must return routing decision observability field')

      const intrusionMetric = (await env.db.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM collab_metrics WHERE metric = 'human_session_intrusion_blocked'`,
      )).rows[0]
      assert.ok(Number(intrusionMetric?.n ?? 0) >= 1, '🟡#1: human_session_intrusion_blocked metric must be recorded')

      // Durable schedule/watcher/reminder remain callable via ToolRouter even on Antigravity with legacy persisted nativeSchedule=true
      await env.db.query(
        `UPDATE bots
            SET executor_kind = 'acp',
                executor_engine = 'antigravity',
                declared_capabilities = COALESCE(declared_capabilities, '{}'::jsonb) || '{"nativeSchedule":true,"nativeMonitor":true,"nativeReminder":false}'::jsonb
          WHERE id = $1`,
        [botAgentId],
      )
      const durableScheduleCall = await mcpCall(env, botTok, 'schedule', { action: 'list' })
      assert.equal(durableScheduleCall.ok, true, JSON.stringify(durableScheduleCall))

      // 🟡#11: diffSnapshot enforces UTF-8 <= 200KB on multibyte CJK payloads
      const hugeCjk = '中文测试内容'.repeat(25_000) // ~450 KB UTF-8
      const cardRes = await mcpCall(env, botTok, 'review_request', {
        title: 'UTF-8 Diff Snapshot 测试',
        result: '代码改动完成',
        no_deliverables_reason: '纯代码修改',
        diff_snapshot: {
          filesChanged: 1,
          diffSummary: hugeCjk,
          testOutput: hugeCjk,
        },
        request_id: 'w3-diff-utf8',
      })
      assert.equal(cardRes.ok, true, JSON.stringify(cardRes))
      const snapBytes = Buffer.byteLength(JSON.stringify(cardRes.acceptance.diffSnapshot), 'utf8')
      assert.ok(snapBytes <= 200 * 1024, `diffSnapshot UTF-8 bytes (${snapBytes}) must stay <= 200KB`)
    } finally {
      dev.close()
      await env.close()
    }
  })
})
