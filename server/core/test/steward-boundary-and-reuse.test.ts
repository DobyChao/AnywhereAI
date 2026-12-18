/**
 * P0 + P1 + P2 Regression Suite: Cross-Agent Steward Delegation Boundary + Session Routing & Reuse Optimization.
 *
 * Covers:
 *  1. Unified Role Contract + per-turn `steward_anchor` + `[漂移纠偏]` drift nudge across DSH, Claude, Codex, Antigravity (ACP), and external-mcp;
 *     `executionStance` default matrix (`delegate_only` for chief/project, `hands_on` for custom, locked for monitor/reporter) + PATCH/API exposure.
 *  2. Chinese & mixed CJK/ASCII keyword segmentation (`extractSearchKeywords`, `searchProjectRelatedSessions`, `DigestService.search`),
 *     late-prompt filename retention, `include_archived=true`, Chief cross-project `session_list(query=...)`, and `deviceId:` prefix stripping.
 *  3. Smart Router upgrades (`isPermissionCompatible`, `mode_id=null` compatibility, `rebound_at` penalty instead of permanent disqualify),
 *     `todoLaunchCall` Bot-session exclusion, `session="new"` soft guardrail (same-task & taskless high-overlap hard block -> `E_WARM_SESSION_EXISTS`
 *     with `new_session_reason` override + cross-task warning & forced merged handoff), and `buildContextTransferPacket` + exploration merge.
 *  4. P2 git worktree (`gitCommonDir`) auto-project attachment, `legacy_root_paths` retention on `rootPath` move, and enriched `project_board`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, TestDevice, nodeHello } from './helpers.ts'
import { extractSearchKeywords, searchProjectRelatedSessions } from '../src/projects/related-sessions.ts'
import { isPermissionCompatible, routeExecutionSession } from '../src/projects/session-router.ts'
import { buildUnifiedRoleContract, buildStewardPerTurnAnchor } from '../src/bots/contract.ts'
import { defaultExecutionStanceForKind } from '@anywhereai/protocol'

function makeAgentDecl(id: string, kind: string, name: string, extra: Record<string, unknown> = {}) {
  return {
    ...(nodeHello().agents[0] as any),
    id,
    kind,
    name,
    capabilities: {
      ...(nodeHello().agents[0] as any).capabilities,
      steer: id === 'claude' || id === 'codex',
      fork: id === 'claude' ? 'native' : 'none',
      ask: id === 'claude' ? ['fork', 'digest'] : ['digest'],
      mcpServers: true,
    },
    ...extra,
  }
}

test('1. Chinese & mixed CJK/ASCII keyword extraction preserves tech characters, segments compounds, and keeps late filenames', () => {
  const kws1 = extractSearchKeywords({ query: '排查用户会话复用并发性能问题' })
  assert.ok(kws1.some((k) => k.includes('复用')), `expected 复用 in ${JSON.stringify(kws1)}`)
  assert.ok(kws1.some((k) => k.includes('并发')), `expected 并发 in ${JSON.stringify(kws1)}`)
  assert.ok(kws1.some((k) => k.includes('性能')), `expected 性能 in ${JSON.stringify(kws1)}`)

  const kws2 = extractSearchKeywords({ query: '修复收件箱验收卡去重和按钮对齐问题' })
  assert.ok(kws2.some((k) => k.includes('收件箱') || k.includes('件箱')), `expected 收件箱 in ${JSON.stringify(kws2)}`)
  assert.ok(kws2.some((k) => k.includes('验收')), `expected 验收 in ${JSON.stringify(kws2)}`)
  assert.ok(kws2.some((k) => k.includes('去重')), `expected 去重 in ${JSON.stringify(kws2)}`)
  assert.ok(kws2.some((k) => k.includes('按钮')), `expected 按钮 in ${JSON.stringify(kws2)}`)
  assert.ok(kws2.some((k) => k.includes('对齐')), `expected 对齐 in ${JSON.stringify(kws2)}`)

  // Late-prompt filenames must never be truncated by earlier Chinese narrative
  const longNarrative = '请帮我深入检查为什么我们在多个不同设备上切换不同人工智能助手的时候会出现跨设备历史会话发现不准确以及各种中文词汇切分丢词和上下文没有自动续接的情况，核心涉及 server/core/src/projects/session-router.ts 和 related-sessions.ts'
  const kws3 = extractSearchKeywords({ query: longNarrative })
  assert.ok(kws3.includes('session-router.ts'), `late filename session-router.ts must survive truncation: ${JSON.stringify(kws3)}`)
  assert.ok(kws3.includes('related-sessions.ts'), `late filename related-sessions.ts must survive truncation: ${JSON.stringify(kws3)}`)
})

test('2. Unified Role Contract, executionStance defaults, per-turn steward_anchor & drift nudge across all 5 executor kinds', async () => {
  assert.equal(defaultExecutionStanceForKind('chief'), 'delegate_only')
  assert.equal(defaultExecutionStanceForKind('project'), 'delegate_only')
  assert.equal(defaultExecutionStanceForKind('custom'), 'hands_on')
  assert.equal(defaultExecutionStanceForKind('monitor'), 'readonly_mcp')
  assert.equal(defaultExecutionStanceForKind('reporter'), 'vault_mcp_only')

  // Pure unit check across all 5 executor kinds for Chief (`delegate_only`)
  for (const [executorKind, executorEngine] of [
    ['dsh-builtin', 'dsh'],
    ['local-cli', 'claude'],
    ['local-cli', 'codex'],
    ['acp', 'antigravity'],
    ['external-mcp', 'external'],
  ] as const) {
    const contract = buildUnifiedRoleContract({
      bot: {
        id: 'chief',
        kind: 'chief',
        name: 'Anywhere',
        role: '总管',
        instructions: null,
        memoryPath: 'bots/chief/memory.md',
        profilePath: null,
        projectId: null,
        executionMode: executorKind === 'dsh-builtin' ? 'server' : 'local',
        executorKind,
        executorEngine,
        executionStance: 'delegate_only',
      },
      diskless: executorKind !== 'dsh-builtin',
    })
    assert.ok(contract.includes('[管家调度边界与工具分工'), `${executorEngine} contract must carry steward boundary`)
    assert.ok(contract.includes('禁止自己下场干具体活'), `${executorEngine} contract must prohibit hands-on execution`)
    assert.ok(contract.includes('session_list(query='), `${executorEngine} contract must require pre-dispatch session_list`)
    assert.ok(!contract.includes('[原生工具优先]'), `${executorEngine} delegate_only contract must NOT carry [原生工具优先]`)
  }

  // Per-turn anchor + drift nudge when nativeToolDriftCount >= 2
  const cleanAnchor = buildStewardPerTurnAnchor({ botKind: 'chief', stance: 'delegate_only', nativeToolDriftCount: 0 })
  assert.ok(cleanAnchor && cleanAnchor.includes('严禁自己用原生工具/子代理直接做代码排查'))
  assert.ok(!cleanAnchor.includes('[漂移纠偏]'))
  const driftAnchor = buildStewardPerTurnAnchor({
    botKind: 'project',
    stance: 'delegate_only',
    nativeToolDriftCount: 2,
    recentNativeTools: ['read_file', 'search_web'],
  })
  assert.ok(driftAnchor && driftAnchor.includes('[漂移纠偏]'))
  assert.ok(driftAnchor.includes('read_file'))
  assert.ok(driftAnchor.includes('search_web'))

  // End-to-end DB + REST + injection/prepare verification
  const env = await makeEnv()
  const hostPair = await env.pairDevice('srv-host')
  const hostDev = new TestDevice(env, hostPair.token, 'srv-host')
  hostDev.agents = [
    makeAgentDecl('chief', 'super', 'Anywhere'),
    makeAgentDecl('ag_monitor', 'server-bot', '监控员'),
    makeAgentDecl('ag_reporter', 'server-bot', '报告员'),
  ]
  hostDev.handlers.set('node.session.open', (p: any) => ({
    session: { id: p.sessionId, agentId: p.agentId, title: p.title ?? '', state: 'idle', startedBy: p.startedBy ?? 'chief', writes: true },
    engineRef: `eng_${p.sessionId}`,
  }))
  hostDev.handlers.set('node.session.list', () => ({ sessions: [] }))
  hostDev.handlers.set('node.session.send', (p: any) => ({ sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false }))
  await hostDev.connect()

  try {
    // Chief defaults to delegate_only and exposes executionStance on GET /api/v1/agents
    const regRes = await env.http('GET', '/api/v1/bots/chief')
    assert.equal(regRes.status, 200, JSON.stringify(regRes.body))
    assert.equal(regRes.body.bot.executionStance, 'delegate_only')

    const agentsRes = await env.http('GET', '/api/v1/agents')
    assert.equal(agentsRes.status, 200)
    const chiefAgent = (agentsRes.body.agents as any[]).find((a) => a.botId === 'chief' || a.id === 'chief')
    assert.equal(chiefAgent?.executionStance, 'delegate_only', 'GET /api/v1/agents must expose executionStance')

    // Per-turn steward_anchor is emitted on BOTH turn 1 and turn 2 (never hash-skipped), and includes drift nudge
    const prep1 = await env.http('POST', '/api/v1/bots/chief/injection/prepare', { body: { turn: 1 } })
    assert.equal(prep1.status, 200)
    assert.ok(prep1.body.contextDeltas.some((d: any) => d.kind === 'steward_anchor'))

    const prep2 = await env.http('POST', '/api/v1/bots/chief/injection/prepare', {
      body: {
        turn: 2,
        clientState: {
          contractHash: prep1.body.contract.hash,
          sectionHashes: Object.fromEntries(prep1.body.contextDeltas.map((d: any) => [d.kind, d.hash])),
          nativeToolDriftCount: 3,
          recentNativeTools: ['read_file', 'grep_search'],
        },
      },
    })
    assert.equal(prep2.status, 200)
    const anchor2 = prep2.body.contextDeltas.find((d: any) => d.kind === 'steward_anchor')
    assert.ok(anchor2, 'steward_anchor must always be emitted per turn even when hashes match')
    assert.ok(anchor2.text.includes('[漂移纠偏]'), `expected drift nudge in steward_anchor: ${anchor2.text}`)
    assert.ok(anchor2.text.includes('read_file'))

    // System worker bots reject executionStance override
    const monPatch = await env.http('PATCH', '/api/v1/bots/ag_monitor', { body: { executionStance: 'hands_on' } })
    assert.equal(monPatch.status, 403)
  } finally {
    hostDev.close()
    await env.close()
  }
})

test('3. Routing, Chinese recall, session="new" soft guardrail, merged handoff, worktree gitCommonDir, legacy_root_paths & rich board', async () => {
  // Permission compatibility sanity check
  assert.equal(isPermissionCompatible('full', 'read'), true)
  assert.equal(isPermissionCompatible('write', 'read'), true)
  assert.equal(isPermissionCompatible('full', 'write'), true)
  assert.equal(isPermissionCompatible('read', 'write'), false)
  assert.equal(isPermissionCompatible('write', 'full'), false)

  const env = await makeEnv()
  const pair = await env.pairDevice('mac-dev')
  const dev = new TestDevice(env, pair.token, 'mac-dev')
  const delivered: Array<{ sessionId: string; text: string }> = []
  dev.agents = [
    makeAgentDecl('chief', 'super', 'Anywhere'),
    makeAgentDecl('pbot_app', 'server-bot', 'App 管家'),
    makeAgentDecl('claude', 'cli', 'Claude Code'),
    makeAgentDecl('codex', 'cli', 'Codex'),
  ]
  dev.handlers.set('node.lease.acquire', (p: any) => ({
    lease: { leaseId: 'lease_' + p.sessionId, deviceId: pair.deviceId, cwd: p.cwd, sessionId: p.sessionId, acquiredAt: Date.now() },
  }))
  dev.handlers.set('node.lease.release', () => ({ released: true }))
  dev.handlers.set('node.agent.catalog', (p: any) => ({
    catalog: { agentId: p.agentId, models: [], canSwitch: false, source: 'static' },
  }))
  dev.handlers.set('node.session.open', (p: any) => ({
    session: {
      id: p.sessionId,
      agentId: p.agentId,
      title: p.title ?? '',
      cwd: p.cwd ?? '/work/app',
      state: 'idle',
      startedBy: p.startedBy ?? 'chief',
      writes: Boolean(p.writes),
      permissionMode: p.permissionMode ?? 'full',
    },
    engineRef: `eng_${p.sessionId}`,
  }))
  dev.handlers.set('node.session.send', (p: any) => {
    delivered.push({ sessionId: p.sessionId, text: p.text })
    return { sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false }
  })
  await dev.connect()
  await env.http('PATCH', `/api/v1/devices/${pair.deviceId}/permissions`, { body: { defaultTier: 'full' } })

  const callMcp = async (token: string | null, name: string, args: Record<string, unknown>): Promise<any> => {
    const principal = token === null
      ? ({ kind: 'admin' } as const)
      : await env.auth.authenticate(token, '127.0.0.1', { allowAgent: true })
    return env.core.chief.router.call(name, args, principal)
  }

  try {
    // Create managed project with prefixed `defaultAgentId` (`<deviceId>:claude`) to test prefix stripping!
    const created = await env.core.projects.create({
      name: 'AppRepo',
      slug: 'app-repo',
      deviceId: pair.deviceId,
      rootPath: '/work/app',
      defaultAgentId: 'claude',
      defaultPermission: 'full',
      autonomyMode: 'auto_low_risk',
      routingHint: '优先续话历史 Claude 会话',
      enableBot: false,
      collectExisting: true,
    }, { kind: 'admin' })
    const projectId = created.project.id
    const botSessionId = 'ses_pbot_app'
    const now = Date.now()
    await env.db.query(
      `INSERT INTO sessions(id, device_id, agent_id, bot_id, project_id, title, cwd, state, writes, kind, worker, privacy, started_by, turn_count, created_at, last_at)
       VALUES ($1,$2,'pbot_app','pbot_app',$3,'App 管家','/work/app','idle',true,'normal',false,'normal','chief',0,$4,$4)`,
      [botSessionId, pair.deviceId, projectId, now],
    )
    // Intentionally store device-prefixed `default_agent_id` (real production shape from UI/config)
    await env.db.query(
      `UPDATE projects SET bot_agent_id='pbot_app', bot_device_id=$2, bot_session_id=$3, default_agent_id=$4 WHERE id=$1`,
      [projectId, pair.deviceId, botSessionId, `${pair.deviceId}:claude`],
    )
    const botTok = (await env.http('POST', '/api/v1/chief/project-bot', { body: { agentId: 'pbot_app', projectId } })).body.token as string

    // Seed an idle Bot-owned session with Chinese compound findings + touched files
    const seedSess = async (o: { id: string; agentId: string; title: string; state: string; taskId?: string | null; query: string; reply: string; files: string[]; reboundAt?: number | null }) => {
      await env.db.query(
        `INSERT INTO sessions(id, device_id, agent_id, project_id, title, cwd, state, writes, permission_mode, kind, worker, privacy, started_by, task_id, rebound_at, turn_count, created_at, last_at)
         VALUES ($1,$2,$3,$4,$5,'/work/app',$6,true,'full','normal',false,'normal','chief',$7,$8,2,$9,$9)`,
        [o.id, pair.deviceId, o.agentId, projectId, o.title, o.state, o.taskId ?? null, o.reboundAt ?? null, now - 60_000],
      )
      await env.hub.digest!.push(pair.deviceId, {
        entries: [{
          sessionId: o.id,
          turn: 1,
          queryOrigin: 'chief',
          queryText: o.query,
          replyText: o.reply,
          replyLen: o.reply.length,
          replyTruncated: false,
          outcome: 'done',
          filesTouched: { paths: o.files, total: o.files.length },
          toolsUsed: { read: 3, edit: 1 },
          startedAt: now - 120_000,
          endedAt: now - 60_000,
        }],
      })
    }

    await seedSess({
      id: 'ses_cn_reuse',
      agentId: 'claude',
      title: '收件箱验收卡去重与并发合并',
      state: 'idle',
      query: '排查收件箱验收卡重复弹出和按钮对齐问题',
      reply: '已定位 proposals/service.ts 中的验收卡去重事务锁和并发合并竞态，修复了重复开卡。',
      files: ['server/core/src/proposals/service.ts', 'web/src/pages/inbox/index.tsx'],
    })
    await seedSess({
      id: 'ses_archived_cn',
      agentId: 'claude',
      title: '历史归档：按钮对齐与样式回归',
      state: 'archived',
      query: '调整收件箱验收卡按钮对齐样式',
      reply: '已统一 inbox.css 中的按钮对齐基线和间距。',
      files: ['web/src/pages/inbox/inbox.css'],
    })

    // A. Project Bot Chinese query search + deviceId: prefix stripping restores `recommended_action === 'continue_session'`!
    const pSearch = await callMcp(botTok, 'session_list', {
      query: '收件箱验收卡去重',
      include_archived: true,
      limit: 10,
    })
    assert.ok(Array.isArray(pSearch.sessions), JSON.stringify(pSearch))
    const hitLive = pSearch.sessions.find((s: any) => s.id === 'ses_cn_reuse')
    assert.ok(hitLive, `Chinese query must recall ses_cn_reuse: ${JSON.stringify(pSearch)}`)
    assert.equal(hitLive.recommended_action, 'continue_session', 'stripped deviceId: prefix on default_agent_id must yield continue_session')
    assert.ok(pSearch.sessions.some((s: any) => s.id === 'ses_archived_cn'), 'include_archived=true must return archived matches')
    assert.equal(typeof pSearch.total, 'number')

    // B. Chief cross-project `session_list(query=...)` returns structured reuse fields (`recommended_action`, `files_touched`, `reusable_context`)
    const chiefSearch = await callMcp(null, 'session_list', {
      query: '收件箱验收卡去重',
      include_archived: true,
      limit: 10,
    })
    assert.ok(Array.isArray(chiefSearch.sessions), JSON.stringify(chiefSearch))
    assert.ok(chiefSearch.sessions.some((s: any) => s.id === 'ses_cn_reuse' && s.recommended_action === 'continue_session'))
    assert.ok(typeof chiefSearch.reusable_context === 'string' && chiefSearch.reusable_context.includes('ses_cn_reuse'))

    // C. `session_list(topic=..., include_archived=true)` now forwards include_archived to DigestService.search!
    const topicArch = await callMcp(null, 'session_list', {
      topic: 'inbox.css',
      include_archived: true,
      limit: 10,
    })
    assert.ok(topicArch.items.some((it: any) => it.head.session_id === 'ses_archived_cn'), `topic search with include_archived=true must recall ses_archived_cn: ${JSON.stringify(topicArch)}`)

    // D. Smart Router `rebound_at` penalty (not permanent disqualify) + `isPermissionCompatible` (`permission_mode=NULL & writes=true` => full)
    await env.db.query(`UPDATE sessions SET rebound_at = $2 WHERE id = $1`, ['ses_cn_reuse', now - 10_000])
    const routeDecision = await routeExecutionSession(env.db, {
      projectId,
      agentId: `${pair.deviceId}:claude`,
      deviceId: pair.deviceId,
      cwd: '/work/app',
      permissionMode: 'read',
      query: '继续检查收件箱验收卡去重 proposals/service.ts',
      now,
    })
    assert.equal(routeDecision.action, 'attach_warm', `rebound session with compatible tier should still be attachable: ${JSON.stringify(routeDecision)}`)
    assert.equal(routeDecision.sessionId, 'ses_cn_reuse')
    await env.db.query(`UPDATE sessions SET rebound_at = NULL WHERE id = $1`, ['ses_cn_reuse'])

    // E. Taskless `session="new"` on same agent with high-overlap unbound idle session -> HARD BLOCK (`E_WARM_SESSION_EXISTS`)
    const blockedTaskless = await callMcp(botTok, 'agent_send', {
      session: 'new',
      agent: 'claude',
      message: '继续修复收件箱验收卡去重和 proposals/service.ts 并发合并竞态',
      request_id: 'req-guard-taskless-block',
    })
    assert.equal(blockedTaskless.ok, false, JSON.stringify(blockedTaskless))
    assert.equal(blockedTaskless.code, 'E_WARM_SESSION_EXISTS')
    assert.equal(blockedTaskless.details?.recommended_session_id, 'ses_cn_reuse')

    // E2. Same call WITH explicit `new_session_reason` -> ALLOWED + returns `reuse_warning` + merges exploration context!
    const beforeOverride = delivered.length
    const allowedOverride = await callMcp(botTok, 'agent_send', {
      session: 'new',
      agent: 'claude',
      new_session_reason: '需要独立干净会话做对比基准验证',
      message: '继续修复收件箱验收卡去重和 proposals/service.ts 并发合并竞态',
      request_id: 'req-guard-taskless-override',
    })
    assert.equal(allowedOverride.ok, true, JSON.stringify(allowedOverride))
    assert.equal(allowedOverride.new_session, true)
    assert.ok(typeof allowedOverride.reuse_warning === 'string' && allowedOverride.reuse_warning.includes('new_session_reason'))
    assert.equal(allowedOverride.context_attached, true)
    const sentOverride = delivered.slice(beforeOverride).find((m) => m.sessionId === allowedOverride.session_id)
    assert.ok(sentOverride?.text.includes('proposals/service.ts'), 'overridden new session must still carry merged exploration files')

    // F. Cross-task high-overlap `session="new"`: bind ses_cn_reuse to taskA, dispatch NEW taskB -> NOT blocked, returns `reuse_warning` + forces merged handoff even if auto_reuse_context=false!
    const taskA = await env.core.chief.tasks.create('bot:pbot_app', {
      title: '任务A：收件箱去重',
      goal: '修复收件箱去重',
      doneWhen: [],
      agentId: 'claude',
      deviceId: pair.deviceId,
      origin: 'bot',
      projectId,
    })
    const taskB = await env.core.chief.tasks.create('bot:pbot_app', {
      title: '任务B：收件箱批量确认',
      goal: '在 proposals/service.ts 上扩展批量确认',
      doneWhen: [],
      agentId: 'claude',
      deviceId: pair.deviceId,
      origin: 'bot',
      projectId,
    })
    await env.db.query(`UPDATE sessions SET task_id = $2 WHERE id = $1`, ['ses_cn_reuse', taskA.id])
    // Same-task `taskA` with `session="new"` and NO reason -> hard block E_WARM_SESSION_EXISTS
    const blockedSameTask = await callMcp(botTok, 'agent_send', {
      session: 'new',
      agent: 'claude',
      task: taskA.id,
      message: '补充一下收尾',
      request_id: 'req-guard-same-task-block',
    })
    assert.equal(blockedSameTask.ok, false)
    assert.equal(blockedSameTask.code, 'E_WARM_SESSION_EXISTS')

    // Cross-task `taskB` with `session="new"` and `auto_reuse_context: false` -> allowed + warning + forced merged handoff!
    const beforeCross = delivered.length
    const crossTaskRes = await callMcp(botTok, 'agent_send', {
      session: 'new',
      agent: 'claude',
      task: taskB.id,
      auto_reuse_context: false,
      message: '在 proposals/service.ts 上新增收件箱验收卡批量确认接口',
      request_id: 'req-guard-cross-task-warn',
    })
    assert.equal(crossTaskRes.ok, true, JSON.stringify(crossTaskRes))
    assert.equal(crossTaskRes.new_session, true)
    assert.ok(typeof crossTaskRes.reuse_warning === 'string' && crossTaskRes.reuse_warning.includes('ses_cn_reuse'))
    assert.ok(Array.isArray(crossTaskRes.reusable_candidates) && crossTaskRes.reusable_candidates.some((c: any) => c.id === 'ses_cn_reuse'))
    assert.equal(crossTaskRes.context_attached, true)
    const sentCross = delivered.slice(beforeCross).find((m) => m.sessionId === crossTaskRes.session_id)
    assert.ok(sentCross?.text.includes('proposals/service.ts'), 'cross-task warning must forcibly merge prior exploration context')

    // G. todoLaunchCall excludes Bot sessions (`bot_session_id` / `bot_id IS NOT NULL`) bound to a task (no false E_ALREADY_LAUNCHED)
    const taskC = await env.core.chief.tasks.create('chief', {
      title: '托管项目转发工单',
      goal: '验证 bot session 不阻塞 todo_launch',
      doneWhen: [],
      agentId: 'pbot_app',
      deviceId: pair.deviceId,
      origin: 'chief',
      projectId,
    })
    await env.core.chief.tasks.bindSession(taskC.id, botSessionId)
    await env.db.query(`UPDATE sessions SET state = 'running' WHERE id = $1`, [botSessionId])
    const td = await callMcp(botTok, 'todo_add', { text: '验证 bot 会话不阻塞派单', request_id: 'req-td-bot-excl' })
    assert.equal(td.ok, true, JSON.stringify(td))
    const launchC = await callMcp(botTok, 'agent_send', {
      todo_id: td.todo_id,
      task: taskC.id,
      agent: 'codex',
      message: '执行验证任务',
      request_id: 'req-launch-bot-excl',
    })
    assert.equal(launchC.ok, true, `todoLaunchCall must ignore Project Bot session bound to task: ${JSON.stringify(launchC)}`)
    await env.db.query(`UPDATE sessions SET state = 'idle' WHERE id = $1`, [botSessionId])

    // H. P2 Enriched `getBoard()` returns `taskId`, `startedBy`, `permissionMode`, `turnCount`, `rollingSummary`, `filesTouched`
    const board = await env.core.projects.getBoard(projectId, { kind: 'admin' })
    const bSess = board.sessions.find((s) => s.id === 'ses_cn_reuse')
    assert.ok(bSess, 'ses_cn_reuse must appear in project board')
    assert.equal(bSess.taskId, taskA.id)
    assert.equal(bSess.startedBy, 'chief')
    assert.equal(bSess.permissionMode, 'full')
    assert.ok((bSess.turnCount ?? 0) >= 1)
    assert.ok(Array.isArray(bSess.filesTouched) && bSess.filesTouched.includes('server/core/src/proposals/service.ts'))

    // I. P2 Worktree `gitCommonDir` auto-attaches external worktree session to parent project!
    const wtMeta = await env.store.upsertSession(pair.deviceId, {
      id: 'ses_wt_fix',
      agentId: 'claude',
      title: 'Worktree Fix',
      cwd: '/work/app-wt-fix',
      gitCommonDir: '/work/app',
      state: 'idle',
      startedBy: 'chief',
      writes: true,
    })
    assert.equal(wtMeta.projectId, projectId, 'worktree session with gitCommonDir=/work/app must auto-attach to AppRepo')
    assert.equal(wtMeta.gitCommonDir, '/work/app')

    // J. P2 Moving project `rootPath` preserves old path in `legacyRootPaths` & keeps historical sessions attached!
    const moved = await env.core.projects.update(projectId, { rootPath: '/work/app-v2' }, { kind: 'admin' })
    assert.equal(moved.project.rootPath, '/work/app-v2')
    assert.ok(moved.project.legacyRootPaths?.includes('/work/app'), `expected /work/app in legacyRootPaths: ${JSON.stringify(moved.project.legacyRootPaths)}`)

    const oldSessAfterMove = await env.store.getMeta('ses_cn_reuse')
    assert.equal(oldSessAfterMove?.projectId, projectId, 'existing session under old rootPath must stay attached')
    const newUnderLegacy = await env.store.upsertSession(pair.deviceId, {
      id: 'ses_legacy_follow',
      agentId: 'claude',
      title: 'Legacy Path Session',
      cwd: '/work/app/sub',
      state: 'idle',
      startedBy: 'chief',
      writes: true,
    })
    assert.equal(newUnderLegacy.projectId, projectId, 'session under legacyRootPaths must still auto-attach to moved project')
  } finally {
    dev.close()
    await env.close()
  }
})
