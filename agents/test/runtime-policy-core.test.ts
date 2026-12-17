import { test } from 'node:test'
import assert from 'node:assert/strict'

// @ts-expect-error production runtime is plain ESM
import { CHIEF_NATIVE_TOOLS, CHIEF_MCP_TOOLS, CUSTOM_BOT_DEFAULT_MCP_TOOLS, DS_BOT_COLLAB_TOOLS, DS_BOT_BROWSER_REFS_TOOLS, DEFAULT_DROPPED_PROMPT_SECTIONS, STRIPPED_TIME_CONTEXT_KINDS, BUILTIN_WORKER_MESSAGE_DENY_REASON, BUILTIN_WORKER_LIST_DENY_REASON, PROJECT_BOT_MESSAGE_DENY_REASON, MESSAGE_BOT_PING_PONG_DENY_REASON, filterListBotsOutput, isChiefToolAllowed, enforceChiefPolicy, isSubordinateBotToolAllowed, enforceSubordinateBotPolicy, resolveBrowserPluginConfig, isBrowserTaskDriverCall } from '../runtime/policy-core.mjs'
// @ts-expect-error production runtime is plain ESM
import { MONITOR_MCP_TOOLS, isMonitorToolAllowed } from '../runtime/monitor-policy.mjs'
// @ts-expect-error production runtime is plain ESM
import { REPORTER_MCP_TOOLS, isReporterToolAllowed } from '../runtime/reporter-policy.mjs'
// @ts-expect-error production runtime is plain ESM
import { PROJECT_BOT_MCP_TOOLS, isProjectBotToolAllowed } from '../runtime/project-bot-policy.mjs'
// @ts-expect-error production runtime is plain ESM
import { platformContract, projectBotContract } from '../runtime/platform-prompt.mjs'

const protocolChief = await import('../../packages/protocol/src/chief.ts' as string) as {
  CHIEF_TOOL_NAMES: readonly string[]
  CUSTOM_BOT_DEFAULT_TOOL_NAMES: readonly string[]
}

function makeMockAgent(id: string, sessionId: string, globalToolNames: string[]) {
  const restrictions: Array<{ allow?: string[]; deny?: string[] }> = []
  const preExecuteHandlers: Array<(exec: any, next: () => Promise<any>) => Promise<any>> = []
  const postExecuteHandlers: Array<(exec: any, result: any, next: () => Promise<any>) => Promise<any>> = []
  const promptAssembleHandlers: Array<(assembly: any, ctx: any, next: () => Promise<any>) => Promise<any>> = []
  const llmStreamListeners: Array<(opts: any, next: () => any) => any> = []
  const promptSections: Array<{ name: string; order: number; text: string; disposed?: boolean }> = []

  const rootCtx = {
    get: (key: string) => key === 'llm'
      ? {
          stream: async (opts: any) => {
            let idx = 0
            const run = (): any => {
              const fn = llmStreamListeners[idx++]
              if (!fn) return { streamed: (opts.tools ?? []).map((t: any) => t.name) }
              return fn(opts, run)
            }
            return run()
          },
        }
      : undefined,
    on: (event: string, fn: any) => {
      if (event === 'llm/stream') llmStreamListeners.push(fn)
      return () => {}
    },
  }

  const session = { id: sessionId }
  const agent = {
    id,
    session,
    ctx: {
      root: rootCtx,
      get: (key: string) => key === 'tools'
        ? {
            definitions: () => globalToolNames.map((name) => ({ name })),
            restrict: (filter: { allow?: string[]; deny?: string[] }) => { restrictions.push(filter); return () => {} },
          }
        : undefined,
      on: (event: string, fn: any) => {
        if (event === 'tools/pre-execute') preExecuteHandlers.push(fn)
        if (event === 'tools/post-execute') postExecuteHandlers.push(fn)
        if (event === 'system-prompt/assemble') promptAssembleHandlers.push(fn)
        return () => {}
      },
      effect: (fn: () => void) => { fn() },
      systemPrompt: {
        section: (s: any) => {
          const entry = { ...s, disposed: false }
          promptSections.push(entry)
          return () => { entry.disposed = true }
        },
      },
    },
  }

  return {
    agent,
    rootCtx,
    restrictions,
    preExecuteHandlers,
    postExecuteHandlers,
    promptAssembleHandlers,
    promptSections,
  }
}

test('resolveBrowserPluginConfig defaults to task/headless and respects AA_BROWSER_PLUGIN & AA_BROWSER_HEADLESS', () => {
  const def = resolveBrowserPluginConfig({})
  assert.equal(def.plugin, 'task')
  assert.equal(def.headless, true)
  assert.deepEqual([...def.allowedTools], ['browser_task'])

  const script = resolveBrowserPluginConfig({ AA_BROWSER_PLUGIN: 'script', AA_BROWSER_HEADLESS: 'false' })
  assert.equal(script.plugin, 'script')
  assert.equal(script.headless, false)
  assert.deepEqual([...script.allowedTools].sort(), ['browser_exec', 'browser_handoff', 'browser_resume'])

  const off = resolveBrowserPluginConfig({ AA_BROWSER_PLUGIN: 'off', AA_BROWSER_HEADLESS: '0' })
  assert.equal(off.plugin, null)
  assert.equal(off.headless, false)
  assert.equal(off.allowedTools.size, 0)

  const bogus = resolveBrowserPluginConfig({ AA_BROWSER_PLUGIN: 'bogus' })
  assert.equal(bogus.plugin, 'task')
  assert.equal(bogus.headless, true)
})

test('enforceChiefPolicy allows Chief native tools + browser_task + 29 Hub MCP + mounted user MCP and hides DS-Bot bloat + worker tools', async () => {
  assert.ok(CHIEF_NATIVE_TOOLS.has('bash'))
  assert.ok(DS_BOT_COLLAB_TOOLS.has('ask_user'))
  assert.ok(DS_BOT_COLLAB_TOOLS.has('message_bot'))
  assert.equal(CHIEF_MCP_TOOLS.size, 29)
  assert.ok(CHIEF_MCP_TOOLS.has('mcp__anywhere__task_cancel'))
  assert.ok(CHIEF_MCP_TOOLS.has('mcp__anywhere__todo_add'))
  assert.ok(CHIEF_MCP_TOOLS.has('mcp__anywhere__schedule'))
  assert.ok(CHIEF_MCP_TOOLS.has('mcp__anywhere__watcher'))
  assert.ok(CHIEF_MCP_TOOLS.has('mcp__anywhere__custom_source'))
  assert.deepEqual(
    [...CHIEF_MCP_TOOLS].map((t: string) => t.replace('mcp__anywhere__', '')).sort(),
    [...protocolChief.CHIEF_TOOL_NAMES].sort(),
  )

  assert.equal(isChiefToolAllowed('browser_task'), true)
  assert.equal(isChiefToolAllowed('browser_task', { browserPlugin: null }), false)
  assert.equal(isChiefToolAllowed('browser_exec', { browserPlugin: 'script' }), true)
  assert.equal(isChiefToolAllowed('browser_exec', { browserPlugin: 'task' }), false)
  assert.equal(isChiefToolAllowed('show_view'), false)
  assert.equal(isChiefToolAllowed('request_secret'), false)
  assert.equal(isChiefToolAllowed('create_bot'), false)
  assert.equal(isChiefToolAllowed('schedule_create'), false)

  for (const name of protocolChief.CHIEF_TOOL_NAMES) {
    assert.equal(isChiefToolAllowed(`mcp__anywhere__${name}`), true, `chief MCP allowed: ${name}`)
  }
  for (const workerOnly of [
    'mcp__anywhere__candidate_write',
    'mcp__anywhere__window_skip',
    'mcp__anywhere__report_deliver',
    'mcp__anywhere__project_escalate',
    'mcp__anywhere__notify_anywhere',
    'mcp__anywhere__source_window_get',
    'mcp__anywhere__source_windows_list',
    'mcp__anywhere__browser_open',
    'mcp__anywhere__task_create',
  ]) {
    assert.equal(isChiefToolAllowed(workerOnly), false, `chief must not allow ${workerOnly}`)
  }

  const h = makeMockAgent('ag_chief', 'sess-chief', [
    'read', 'write', 'bash', 'web_search', 'web_fetch', 'ask_user', 'browser_task',
    'create_bot', 'message_bot', 'show_view', 'request_secret', 'delete_bot', 'add_group_member',
    'mcp__anywhere__chief_board', 'mcp__anywhere__report_deliver', 'mcp__github__list_prs', 'mcp__rogue__exec',
  ])

  const contractText = platformContract('/srv/vault', 'chief')
  const res = enforceChiefPolicy({
    agent: h.agent,
    contractText,
    browserPlugin: 'task',
    isUserMcpTool: (n: string) => n === 'mcp__github__list_prs',
  })
  assert.equal(res.alreadyApplied, false)
  assert.ok(res.allowedGlobal.includes('browser_task'))
  assert.ok(res.allowedGlobal.includes('message_bot'))
  assert.ok(res.allowedGlobal.includes('mcp__anywhere__chief_board'))
  assert.ok(res.allowedGlobal.includes('mcp__github__list_prs'))
  for (const hidden of ['create_bot', 'show_view', 'request_secret', 'delete_bot', 'add_group_member', 'mcp__anywhere__report_deliver', 'mcp__rogue__exec']) {
    assert.ok(res.deniedGlobal.includes(hidden), `${hidden} must be hidden from Chief`)
  }

  // DS-Bot `bot-identity` and disallowed `tool:*` sections are stripped cleanly via 3-arg waterfall
  const assembled = await h.promptAssembleHandlers[0]!(
    {},
    {},
    async () => ({
      sections: [
        { name: 'bot-identity', text: 'Conflicting DS-Bot identity' },
        { name: 'tool:show_view', text: 'Show view' },
        { name: 'tool:browser_task', text: 'Browser task guide' },
        { name: 'anywhere-platform-contract', text: contractText },
      ],
    }),
  )
  assert.deepEqual(assembled.sections.map((s: any) => s.name), ['tool:browser_task', 'anywhere-platform-contract'])

  // llm/stream filters local ds-bot tools too (e.g. show_view / delete_bot registered locally on agent.ctx)
  const llm = h.rootCtx.get('llm')!
  const streamed = await llm.stream({
    sessionId: 'sess-chief',
    tools: [
      { name: 'read' }, { name: 'browser_task' }, { name: 'show_view' },
      { name: 'request_secret' }, { name: 'mcp__anywhere__chief_board' }, { name: 'mcp__anywhere__report_deliver' },
    ],
  })
  assert.deepEqual(streamed.streamed, ['read', 'browser_task', 'mcp__anywhere__chief_board'])

  // pre-execute guard hard-denies disallowed tools
  const guard = h.preExecuteHandlers[0]!
  const nextAllow = async () => ({ kind: 'allow' })
  assert.deepEqual(await guard({ name: 'browser_task' }, nextAllow), { kind: 'allow' })
  assert.equal((await guard({ name: 'show_view' }, nextAllow)).kind, 'deny')
  assert.equal((await guard({ name: 'mcp__anywhere__report_deliver' }, nextAllow)).kind, 'deny')
})

test('enforceSubordinateBotPolicy locks custom subordinate bots to 11 default Hub tools (+ project_dispatch only if supervising)', async () => {
  assert.equal(CUSTOM_BOT_DEFAULT_MCP_TOOLS.size, 11)
  assert.deepEqual(
    [...CUSTOM_BOT_DEFAULT_MCP_TOOLS].map((t: string) => t.replace('mcp__anywhere__', '')).sort(),
    [...protocolChief.CUSTOM_BOT_DEFAULT_TOOL_NAMES].sort(),
  )

  for (const name of protocolChief.CUSTOM_BOT_DEFAULT_TOOL_NAMES) {
    assert.equal(isSubordinateBotToolAllowed(`mcp__anywhere__${name}`), true, `subordinate MCP allowed: ${name}`)
  }
  assert.equal(isSubordinateBotToolAllowed('mcp__anywhere__project_dispatch', { allowProjectDispatch: false }), false)
  assert.equal(isSubordinateBotToolAllowed('mcp__anywhere__project_dispatch', { allowProjectDispatch: true }), true)
  assert.equal(isSubordinateBotToolAllowed('browser_task', { allowBrowser: false }), false)
  assert.equal(isSubordinateBotToolAllowed('browser_task', { allowBrowser: true, browserPlugin: 'task' }), true)
  assert.equal(isSubordinateBotToolAllowed('mcp__anywhere__chief_board'), false)
  assert.equal(isSubordinateBotToolAllowed('mcp__anywhere__todo_add'), false)
  assert.equal(isSubordinateBotToolAllowed('mcp__anywhere__todo_add', { allowProjectDispatch: true }), false)
  assert.equal(isSubordinateBotToolAllowed('mcp__anywhere__pack'), false)
  assert.equal(isSubordinateBotToolAllowed('mcp__anywhere__reminder'), false)
  assert.equal(isSubordinateBotToolAllowed('mcp__anywhere__custom_source'), false)
  assert.equal(isSubordinateBotToolAllowed('create_bot'), false)
  assert.equal(isSubordinateBotToolAllowed('show_view'), false)

  const h = makeMockAgent('ag_sub', 'sess-sub', [
    'read', 'write', 'bash', 'message_bot', 'create_bot', 'show_view', 'browser_task',
    'mcp__anywhere__notify_anywhere', 'mcp__anywhere__project_dispatch', 'mcp__anywhere__chief_board',
  ])
  const contractText = platformContract('/srv/vault', 'subordinate-bot', { botId: 'bot-1', botName: 'Research' })
  const res = enforceSubordinateBotPolicy({
    agent: h.agent,
    contractText,
    allowProjectDispatch: false,
    allowBrowser: false,
  })
  assert.ok(res.allowedGlobal.includes('mcp__anywhere__notify_anywhere'))
  assert.ok(res.deniedGlobal.includes('create_bot'))
  assert.ok(res.deniedGlobal.includes('browser_task'))
  assert.ok(res.deniedGlobal.includes('mcp__anywhere__project_dispatch'))
  assert.ok(res.deniedGlobal.includes('mcp__anywhere__chief_board'))
})

test('every mcp__anywhere__* tool explicitly cited in each role prompt is permitted by that role runtime whitelist', () => {
  const extractMcp = (text: string): string[] => {
    const found = new Set<string>()
    for (const m of text.matchAll(/mcp__anywhere__([a-z0-9_]+)/g)) {
      found.add(`mcp__anywhere__${m[1]}`)
    }
    return [...found]
  }

  for (const tool of extractMcp(platformContract('/srv/vault', 'chief'))) {
    assert.equal(isChiefToolAllowed(tool), true, `Chief prompt cites unauthorized tool: ${tool}`)
  }
  for (const tool of extractMcp(platformContract('/srv/vault', 'monitor'))) {
    assert.equal(isMonitorToolAllowed(tool), true, `Monitor prompt cites unauthorized tool: ${tool}`)
    assert.ok(MONITOR_MCP_TOOLS.has(tool))
  }
  for (const tool of extractMcp(platformContract('/srv/vault', 'reporter'))) {
    assert.equal(isReporterToolAllowed(tool), true, `Reporter prompt cites unauthorized tool: ${tool}`)
    assert.ok(REPORTER_MCP_TOOLS.has(tool))
  }
  for (const tool of extractMcp(projectBotContract('/srv/vault', { name: 'Alpha', slug: 'alpha', docPath: 'projects/alpha' }))) {
    assert.equal(isProjectBotToolAllowed(tool), true, `Project Bot prompt cites unauthorized tool: ${tool}`)
    assert.ok(PROJECT_BOT_MCP_TOOLS.has(tool))
  }
  for (const tool of extractMcp(platformContract('/srv/vault', 'subordinate-bot', { botId: 'b1', botName: 'Sub' }))) {
    assert.equal(isSubordinateBotToolAllowed(tool), true, `Subordinate Bot prompt cites unauthorized tool: ${tool}`)
  }
})

test('Chief and subordinate bots cannot message_bot or discover built-in 信息源Bot/简报Bot via list_bots', async () => {
  const liveWorkerIds = new Set(['bot_mon_live', 'bot_rep_live'])
  const isBuiltinWorkerTarget = (ref: string) => liveWorkerIds.has(ref.trim().toLowerCase())

  for (const role of ['chief', 'subordinate'] as const) {
    const h = makeMockAgent(`ag_${role}`, `sess_${role}`, ['read', 'list_bots', 'message_bot'])
    if (role === 'chief') {
      enforceChiefPolicy({
        agent: h.agent,
        contractText: platformContract('/srv/vault', 'chief'),
        isBuiltinWorkerTarget,
      })
    } else {
      enforceSubordinateBotPolicy({
        agent: h.agent,
        contractText: platformContract('/srv/vault', 'subordinate-bot', { botId: 'b1', botName: '论文助手' }),
        isBuiltinWorkerTarget,
      })
    }

    const pre = h.preExecuteHandlers[0]!
    const post = h.postExecuteHandlers[0]!
    const nextAllow = async () => ({ kind: 'allow' })
    const nextAccept = async () => ({ kind: 'accept' })

    // Direct message_bot to new names, legacy names, @-prefixed names, default IDs, and live IDs are ALL denied
    for (const target of ['信息源Bot', '简报Bot', '监控员', '报告员', '@信息源Bot', '"简报Bot"', 'ag_monitor', 'ag_reporter', 'bot_mon_live', 'bot_rep_live']) {
      const dec = await pre({ name: 'message_bot', input: { to: target, message: '报一下信息源' } }, nextAllow)
      assert.equal(dec.kind, 'deny', `${role} must not message_bot ${target}`)
      assert.equal(dec.reason, BUILTIN_WORKER_MESSAGE_DENY_REASON)

      const listDec = await pre({ name: 'list_bots', input: { bot: target } }, nextAllow)
      assert.equal(listDec.kind, 'deny', `${role} must not list_bots(bot=${target})`)
      assert.equal(listDec.reason, BUILTIN_WORKER_LIST_DENY_REASON)
    }

    // Legitimate peer bots remain fully allowed
    assert.deepEqual(
      await pre({ name: 'message_bot', input: { to: '论文助手', message: '汇总实验数据' } }, nextAllow),
      { kind: 'allow' },
    )
    assert.deepEqual(await pre({ name: 'list_bots', input: {} }, nextAllow), { kind: 'allow' })

    // list_bots post-execute strips built-in worker entries and their `now:` lines while preserving Chief & custom bots
    const rawList = [
      'Bots:',
      '- Chief (Main Bot, you) — 个人助理',
      '- 信息源Bot (AnywhereAI Bot, model deepseek-flash) — 只读后台整理',
      '  now: idle',
      '- 简报Bot (AnywhereAI Bot, model deepseek-flash) — 定期简报',
      '  now: working',
      '- 监控员 (AnywhereAI Bot) — 旧名兼容',
      '  now: idle',
      '- 论文助手 (AnywhereAI Bot, model deepseek-v4) — 精读论文',
      '  now: idle',
      '',
      'Group chats: none you can see.',
    ].join('\n')
    const postRes = await post({ name: 'list_bots', input: {} }, { isError: false, value: rawList }, nextAccept)
    assert.equal(postRes.kind, 'accept')
    assert.ok(postRes.value.includes('- Chief (Main Bot, you)'))
    assert.ok(postRes.value.includes('- 论文助手 (AnywhereAI Bot'))
    assert.ok(!postRes.value.includes('信息源Bot'))
    assert.ok(!postRes.value.includes('简报Bot'))
    assert.ok(!postRes.value.includes('监控员'))

    // Team error fallback from message_bot also strips built-in worker names
    const teamErr = 'No Bot named Foo. Team: Chief, 信息源Bot, 简报Bot, 论文助手'
    const msgPostRes = await post({ name: 'message_bot', input: { to: 'Foo', message: 'hi' } }, { isError: false, value: teamErr }, nextAccept)
    assert.equal(msgPostRes.kind, 'accept')
    assert.equal(msgPostRes.value, 'No Bot named Foo. Team: Chief, 论文助手')
  }

  // Pure helper sanity check when only Chief + built-in workers exist
  const onlyChief = filterListBotsOutput(
    'Bots:\n- Chief (Main Bot, you)\n- 信息源Bot (AnywhereAI Bot)\n  now: idle\n- 简报Bot (AnywhereAI Bot)\n  now: idle\n\nGroup chats: none you can see.',
    (ref: string) => ref === '信息源Bot' || ref === '简报Bot',
  )
  assert.equal(onlyChief, 'Bots:\n- Chief (Main Bot, you)\n\nGroup chats: none you can see.')
})

test('DEFAULT_DROPPED_PROMPT_SECTIONS strips conflicting DS-Bot/DSH sections, allows read_own_chat, and strips duplicate DSH clocks per agent', async () => {
  for (const dropped of [
    'bot-identity',
    'bot-memory',
    'harness:identity',
    'deployment:persona-prefix',
    'mcp-resource-servers',
    'ui:deliverable-file-references',
    'computer-use:ds-bot',
  ]) {
    assert.ok(DEFAULT_DROPPED_PROMPT_SECTIONS.has(dropped), `${dropped} must be dropped`)
  }
  assert.ok(STRIPPED_TIME_CONTEXT_KINDS.has('time-context'))
  assert.ok(STRIPPED_TIME_CONTEXT_KINDS.has('ds-bot-time-context'))

  // read_own_chat is permitted for Chief & Subordinate Bots, while read_group_chat & DS-Bot memory tools stay blocked
  assert.equal(isChiefToolAllowed('read_own_chat'), true)
  assert.equal(isSubordinateBotToolAllowed('read_own_chat'), true)
  for (const blocked of ['read_group_chat', 'remember', 'forget', 'recall', 'list_mcp_resources', 'read_mcp_resource']) {
    assert.equal(isChiefToolAllowed(blocked), false, `Chief must block ${blocked}`)
    assert.equal(isSubordinateBotToolAllowed(blocked), false, `Subordinate must block ${blocked}`)
  }

  const preStepHandlers: Array<(payload: any, next: () => Promise<any>) => Promise<any>> = []
  const promptAssembleHandlers: Array<(assembly: any, ctx: any, next: () => Promise<any>) => Promise<any>> = []
  const agent = {
    id: 'ag_chief_clean',
    session: { id: 'sess_chief_clean' },
    ctx: {
      root: { on: () => () => {} },
      get: () => undefined,
      on: (event: string, fn: any) => {
        if (event === 'system-prompt/assemble') promptAssembleHandlers.push(fn)
        if (event === 'agent/pre-step') preStepHandlers.push(fn)
        return () => {}
      },
      effect: (fn: () => void) => { fn() },
      systemPrompt: { section: () => () => {} },
    },
  }
  enforceChiefPolicy({ agent, contractText: platformContract('/srv/vault', 'chief') })

  const assembled = await promptAssembleHandlers[0]!({}, {}, async () => ({
    sections: [
      { name: 'harness:identity', text: 'DeepSeek Harness' },
      { name: 'deployment:persona-prefix', text: 'You are a coding agent' },
      { name: 'bot-identity', text: 'DS-Bot identity' },
      { name: 'bot-memory', text: '# Your memory' },
      { name: 'mcp-resource-servers', text: 'Use list_mcp_resources' },
      { name: 'ui:deliverable-file-references', text: 'File refs' },
      { name: 'computer-use:ds-bot', text: 'CUA' },
      { name: 'tool:read', text: 'Read tool' },
      { name: 'anywhere-platform-contract', text: 'Contract' },
    ],
  }))
  assert.deepEqual(assembled.sections.map((s: any) => s.name), ['tool:read', 'anywhere-platform-contract'])

  // Per-agent pre-step strips both preset `time-context` ("Browser time zone unavailable") and `ds-bot-time-context`
  assert.equal(preStepHandlers.length, 1)
  const userMsg = { role: 'user', content: [{ type: 'text', text: '你好' }], source: { kind: 'user' } }
  const ourClock = { role: 'user', content: [{ type: 'text', text: '[当前时间] 2026-12-04' }], source: { kind: 'anywhere-time' } }
  const dshClock = { role: 'user', content: [{ type: 'text', text: 'Browser time zone for this request: unavailable. Ask the user' }], source: { kind: 'time-context' } }
  const dsBotClock = { role: 'user', content: [{ type: 'text', text: 'Current time: 2026-12-04' }], source: { kind: 'ds-bot-time-context' } }
  const stepDecision = await preStepHandlers[0]!({}, async () => ({
    kind: 'enter',
    messages: [userMsg, ourClock, dshClock, dsBotClock],
  }))
  assert.deepEqual(stepDecision.messages, [userMsg, ourClock])
})

test('P1-1 & P1-3: message_bot denies Managed Project Bots and enforces 10-min ping-pong breaker (reset on human user turn)', async () => {
  let clock = 1_796_360_000_000
  const preStepHandlers: Array<(payload: any, next: () => Promise<any>) => Promise<any>> = []
  const preExecuteHandlers: Array<(exec: any, next: () => Promise<any>) => Promise<any>> = []
  const makeAgent = (id: string) => ({
    id,
    session: { id: `sess_${id}` },
    ctx: {
      root: { on: () => () => {} },
      get: () => undefined,
      on: (event: string, fn: any) => {
        if (event === 'agent/pre-step') preStepHandlers.push(fn)
        if (event === 'tools/pre-execute') preExecuteHandlers.push(fn)
        return () => {}
      },
      effect: (fn: () => void) => { fn() },
      systemPrompt: { section: () => () => {} },
    },
  })

  const managedProjectBots = new Set(['AnywhereAI 项目总管', 'bot_prj_anywhere'])
  const isManagedProjectBotTarget = (ref: string) => managedProjectBots.has(ref)

  // 1) Chief policy: denies message_bot to Managed Project Bot; allows custom Bot up to 2 sends/10min, blocks 3rd
  enforceChiefPolicy({
    agent: makeAgent('ag_chief_p1'),
    contractText: platformContract('/srv/vault', 'chief'),
    isManagedProjectBotTarget,
    now: () => clock,
  })
  const chiefExec = preExecuteHandlers[0]!
  const chiefPreStep = preStepHandlers[0]!

  const projDeny = await chiefExec({ name: 'message_bot', input: { to: 'AnywhereAI 项目总管', message: '撤销任务' } }, async () => ({ ok: true }))
  assert.equal(projDeny.kind, 'deny')
  assert.equal(projDeny.reason, PROJECT_BOT_MESSAGE_DENY_REASON)

  const projIdDeny = await chiefExec({ name: 'message_bot', input: { to: '@bot_prj_anywhere', message: '查进度' } }, async () => ({ ok: true }))
  assert.equal(projIdDeny.kind, 'deny')
  assert.equal(projIdDeny.reason, PROJECT_BOT_MESSAGE_DENY_REASON)

  // Normal custom subordinate Bot: 2 sends allowed within 10 min, 3rd blocked by ping-pong breaker
  const send1 = await chiefExec({ name: 'message_bot', input: { to: '文献助理', message: '第一轮' } }, async () => ({ ok: true }))
  assert.deepEqual(send1, { ok: true })
  clock += 60_000
  const send2 = await chiefExec({ name: 'message_bot', input: { to: '文献助理', message: '第二轮' } }, async () => ({ ok: true }))
  assert.deepEqual(send2, { ok: true })
  clock += 60_000
  const send3 = await chiefExec({ name: 'message_bot', input: { to: '文献助理', message: '第三轮轰炸' } }, async () => ({ ok: true }))
  assert.equal(send3.kind, 'deny')
  assert.equal(send3.reason, MESSAGE_BOT_PING_PONG_DENY_REASON)

  // Different custom Bot peer has independent counter
  const otherPeer = await chiefExec({ name: 'message_bot', input: { to: '设计助理', message: '单独问一下' } }, async () => ({ ok: true }))
  assert.deepEqual(otherPeer, { ok: true })

  // Non-human automation message does NOT reset the ping-pong counter
  await chiefPreStep({}, async () => ({
    kind: 'enter',
    messages: [{ role: 'user', content: [{ type: 'text', text: '[Reply from 文献助理]\n收到' }], source: { kind: 'bot', form: 'relay' } }],
  }))
  const stillBlocked = await chiefExec({ name: 'message_bot', input: { to: '文献助理', message: '仍无用户介入' } }, async () => ({ ok: true }))
  assert.equal(stillBlocked.kind, 'deny')
  assert.equal(stillBlocked.reason, MESSAGE_BOT_PING_PONG_DENY_REASON)

  // Human user message resets the breaker immediately
  clock += 1_000
  await chiefPreStep({}, async () => ({
    kind: 'enter',
    messages: [{ role: 'user', content: [{ type: 'text', text: '继续让他们查一下' }], source: { kind: 'user' } }],
  }))
  const afterHuman = await chiefExec({ name: 'message_bot', input: { to: '文献助理', message: '用户让继续查' } }, async () => ({ ok: true }))
  assert.deepEqual(afterHuman, { ok: true })

  // 2) Subordinate Bot policy also denies message_bot to Managed Project Bots and enforces ping-pong breaker
  preExecuteHandlers.length = 0
  enforceSubordinateBotPolicy({
    agent: makeAgent('ag_sub_p1'),
    contractText: 'sub contract',
    isManagedProjectBotTarget,
    now: () => clock,
  })
  const subExec = preExecuteHandlers[0]!
  const subProjDeny = await subExec({ name: 'message_bot', input: { to: 'AnywhereAI 项目总管', message: '跨通道私聊' } }, async () => ({ ok: true }))
  assert.equal(subProjDeny.kind, 'deny')
  assert.equal(subProjDeny.reason, PROJECT_BOT_MESSAGE_DENY_REASON)
  assert.deepEqual(await subExec({ name: 'message_bot', input: { to: 'Chief', message: '1' } }, async () => ({ ok: true })), { ok: true })
  assert.deepEqual(await subExec({ name: 'message_bot', input: { to: 'Chief', message: '2' } }, async () => ({ ok: true })), { ok: true })
  const subPingPong = await subExec({ name: 'message_bot', input: { to: 'Chief', message: '3' } }, async () => ({ ok: true }))
  assert.equal(subPingPong.kind, 'deny')
  assert.equal(subPingPong.reason, MESSAGE_BOT_PING_PONG_DENY_REASON)
})

test('resolveBrowserPluginConfig supports refs mode while keeping task as default', () => {
  const refs = resolveBrowserPluginConfig({ AA_BROWSER_PLUGIN: 'refs' })
  assert.equal(refs.plugin, 'refs')
  assert.equal(refs.headless, true)
  assert.deepEqual([...refs.allowedTools].sort(), [...DS_BOT_BROWSER_REFS_TOOLS].sort())
  assert.equal(isChiefToolAllowed('browser_open', { browserPlugin: 'refs' }), true)
  assert.equal(isChiefToolAllowed('browser_task', { browserPlugin: 'refs' }), false)
})

test('llm/stream passes nested browser_task driver tools through for authorized Chief without weakening outer or subordinate filtering', async () => {
  const driverTools = [...DS_BOT_BROWSER_REFS_TOOLS].map((name) => ({ name }))
  assert.equal(driverTools.length, 12)

  // 1) Chief with default `task` browser plugin
  const chief = makeMockAgent('ag_chief_bt', 'sess-chief-bt', ['read', 'browser_task', 'show_view'])
  enforceChiefPolicy({
    agent: chief.agent,
    contractText: platformContract('/srv/vault', 'chief'),
    browserPlugin: 'task',
  })
  const chiefLlm = chief.rootCtx.get('llm')!

  // Nested `browser_task` LLM call reuses Chief's sessionId and sends only the 12 ARIA-ref driver tools
  const nested = await chiefLlm.stream({
    sessionId: 'sess-chief-bt',
    tools: driverTools,
  })
  assert.deepEqual(
    nested.streamed.sort(),
    [...DS_BOT_BROWSER_REFS_TOOLS].sort(),
    'nested browser_task call must receive all 12 refs driver tools unfiltered',
  )

  // OpenAI function-tool shape is also recognized by isBrowserTaskDriverCall
  assert.equal(
    isBrowserTaskDriverCall(
      { tools: [{ type: 'function', function: { name: 'browser_open' } }, { type: 'function', function: { name: 'browser_snapshot' } }] },
      (n: string) => isChiefToolAllowed(n, { browserPlugin: 'task' }),
    ),
    true,
  )

  // Mixed outer turn MUST still filter out browser_open / show_view (never bypass when outer tools are present)
  const mixed = await chiefLlm.stream({
    sessionId: 'sess-chief-bt',
    tools: [{ name: 'read' }, { name: 'browser_task' }, { name: 'browser_open' }, { name: 'show_view' }],
  })
  assert.deepEqual(mixed.streamed, ['read', 'browser_task'])

  // 2) Subordinate Bot without browser permission MUST still have all 12 refs tools stripped
  const sub = makeMockAgent('ag_sub_bt', 'sess-sub-bt', ['read', 'browser_task'])
  enforceSubordinateBotPolicy({
    agent: sub.agent,
    contractText: platformContract('/srv/vault', 'subordinate-bot', { botId: 'bot-sub', botName: 'Sub' }),
    allowBrowser: false,
    browserPlugin: 'task',
  })
  const subLlm = sub.rootCtx.get('llm')!
  const subNested = await subLlm.stream({
    sessionId: 'sess-sub-bt',
    tools: driverTools,
  })
  assert.deepEqual(subNested.streamed, [], 'unauthorized subordinate bot must never bypass llm/stream for refs driver tools')

  // 3) Chief with browserPlugin: null (off) or 'script' must NOT pass refs driver tools through
  const chiefOff = makeMockAgent('ag_chief_off', 'sess-chief-off', ['read'])
  enforceChiefPolicy({ agent: chiefOff.agent, contractText: 'contract', browserPlugin: null })
  const offNested = await chiefOff.rootCtx.get('llm')!.stream({ sessionId: 'sess-chief-off', tools: driverTools })
  assert.deepEqual(offNested.streamed, [])

  const chiefScript = makeMockAgent('ag_chief_script', 'sess-chief-script', ['read', 'browser_exec'])
  enforceChiefPolicy({ agent: chiefScript.agent, contractText: 'contract', browserPlugin: 'script' })
  const scriptNested = await chiefScript.rootCtx.get('llm')!.stream({ sessionId: 'sess-chief-script', tools: driverTools })
  assert.deepEqual(scriptNested.streamed, ['browser_handoff', 'browser_resume'])
})

test('enforceChiefPolicy enforces path-based 3-tier write policy on managed project roots while keeping Vault writable', async () => {
  const { mkdtempSync, mkdirSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const root = mkdtempSync(join(tmpdir(), 'aa-chief-3tier-'))
  const vault = join(root, 'vault')
  const repoVaultOnly = join(root, 'repo-vonly')
  const repoMd = join(root, 'repo-md')
  const repoCode = join(root, 'repo-code')
  mkdirSync(join(vault, 'knowledge'), { recursive: true })
  mkdirSync(join(repoVaultOnly, 'src'), { recursive: true })
  mkdirSync(join(repoMd, 'src'), { recursive: true })
  mkdirSync(join(repoCode, 'src'), { recursive: true })

  try {
    let preExec: any
    const agent = {
      id: 'chief',
      session: { id: 'ses_chief_3t', cwd: vault },
      ctx: {
        get: () => ({ definitions: () => [{ name: 'read' }, { name: 'write' }, { name: 'edit' }], restrict: () => () => {} }),
        on: (ev: string, fn: any) => { if (ev === 'tools/pre-execute') preExec = fn; return () => {} },
        effect: (fn: () => void) => { fn() },
        systemPrompt: { section: () => () => {} },
      },
    }
    enforceChiefPolicy({
      agent,
      vault,
      contractText: 'chief',
      resolveProjectWritePolicy: (canonicalTarget: string) => {
        if (canonicalTarget.includes('repo-vonly')) return { rootPath: repoVaultOnly, codeWritePolicy: 'vault_only' }
        if (canonicalTarget.includes('repo-md')) return { rootPath: repoMd, codeWritePolicy: 'repo_markdown' }
        if (canonicalTarget.includes('repo-code')) return { rootPath: repoCode, codeWritePolicy: 'project_code' }
        return null
      },
    })
    const nextAllow = async () => ({ kind: 'allow' })
    // Vault always writable
    assert.deepEqual(await preExec({ name: 'write', input: { path: join(vault, 'knowledge/doc.md') } }, nextAllow), { kind: 'allow' })
    // vault_only denies both .md and .ts
    assert.equal((await preExec({ name: 'write', input: { path: join(repoVaultOnly, 'README.md') } }, nextAllow)).kind, 'deny')
    assert.equal((await preExec({ name: 'write', input: { path: join(repoVaultOnly, 'src/a.ts') } }, nextAllow)).kind, 'deny')
    // repo_markdown allows .md, denies .ts
    assert.deepEqual(await preExec({ name: 'write', input: { path: join(repoMd, 'README.md') } }, nextAllow), { kind: 'allow' })
    assert.equal((await preExec({ name: 'write', input: { path: join(repoMd, 'src/a.ts') } }, nextAllow)).kind, 'deny')
    // project_code allows both .md and .ts
    assert.deepEqual(await preExec({ name: 'write', input: { path: join(repoCode, 'src/a.ts') } }, nextAllow), { kind: 'allow' })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('enforceChiefPolicy falls back to vault projects/**/config.md for 3-tier write policy (deepest root_path + device_call fs.write) without an explicit callback', async () => {
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const root = mkdtempSync(join(tmpdir(), 'aa-chief-vault-fallback-'))
  const vault = join(root, 'vault')
  const repoDefault = join(root, 'repo-default')
  const repoParent = join(root, 'repo-parent')
  const repoSub = join(repoParent, 'packages', 'sub')
  const repoMd = join(root, 'repo-md')
  mkdirSync(join(vault, 'projects', 'alpha'), { recursive: true })
  mkdirSync(join(vault, 'projects', 'parent', 'sub'), { recursive: true })
  mkdirSync(join(vault, 'projects', 'docs-only'), { recursive: true })
  mkdirSync(join(vault, 'knowledge'), { recursive: true })
  mkdirSync(join(repoDefault, 'src'), { recursive: true })
  mkdirSync(join(repoSub, 'src'), { recursive: true })
  mkdirSync(join(repoMd, 'docs'), { recursive: true })
  mkdirSync(join(repoMd, 'src'), { recursive: true })

  // 1) Project without explicit code_write_policy -> defaults to project_code (open)
  writeFileSync(
    join(vault, 'projects', 'alpha', 'config.md'),
    `---\ntype: project-config\ncreated: 2026-12-10\nroot_path: ${JSON.stringify(repoDefault)}\ndevice_id: dev_remote\n---\n# Alpha\n`,
  )
  // 2) Parent project opt-in vault_only, nested sub-project overrides with project_code (deepest root_path wins)
  writeFileSync(
    join(vault, 'projects', 'parent', 'config.md'),
    `---\ntype: project-config\ncreated: 2026-12-10\nroot_path: ${JSON.stringify(repoParent)}\ncode_write_policy: vault_only\ndevice_id: dev_remote\n---\n# Parent\n`,
  )
  writeFileSync(
    join(vault, 'projects', 'parent', 'sub', 'config.md'),
    `---\ntype: project-config\ncreated: 2026-12-10\nroot_path: ${JSON.stringify(repoSub)}\ncode_write_policy: project_code\n---\n# Sub\n`,
  )
  // 3) repo_markdown project
  writeFileSync(
    join(vault, 'projects', 'docs-only', 'config.md'),
    `---\ntype: project-config\ncreated: 2026-12-10\nroot_path: ${JSON.stringify(repoMd)}\ncode_write_policy: repo_markdown\n---\n# DocsOnly\n`,
  )

  try {
    let preExec: any
    const agent = {
      id: 'chief',
      session: { id: 'ses_chief_fb', cwd: vault },
      ctx: {
        get: () => ({ definitions: () => [{ name: 'read' }, { name: 'write' }, { name: 'edit' }], restrict: () => () => {} }),
        on: (ev: string, fn: any) => { if (ev === 'tools/pre-execute') preExec = fn; return () => {} },
        effect: (fn: () => void) => { fn() },
        systemPrompt: { section: () => () => {} },
      },
    }
    // No resolveProjectWritePolicy passed (matches production agents/runtime/host.mjs:413)
    enforceChiefPolicy({ agent, vault, contractText: 'chief' })
    const nextAllow = async () => ({ kind: 'allow' })

    // Vault writes ALWAYS allowed
    assert.deepEqual(await preExec({ name: 'write', input: { path: join(vault, 'knowledge/note.md') } }, nextAllow), { kind: 'allow' })

    // Default open project (omitted code_write_policy -> project_code) allows native writes & remote device_call fs.write
    assert.deepEqual(await preExec({ name: 'read', input: { path: join(repoDefault, 'src/a.ts') } }, nextAllow), { kind: 'allow' })
    assert.deepEqual(await preExec({ name: 'write', input: { path: join(repoDefault, 'src/a.ts') } }, nextAllow), { kind: 'allow' })
    assert.deepEqual(
      await preExec({ name: 'mcp__anywhere__device_call', input: { device: 'dev_remote', tool: 'fs.write', args: { path: join(repoDefault, 'src/a.ts') } } }, nextAllow),
      { kind: 'allow' },
    )

    // Opt-in vault_only project denies native writes & remote device_call fs.write, allows reads & fs.read
    assert.deepEqual(
      await preExec({ name: 'mcp__anywhere__device_call', input: { device: 'dev_remote', tool: 'fs.read', args: { path: join(repoParent, 'root.ts') } } }, nextAllow),
      { kind: 'allow' },
    )
    assert.equal(
      (await preExec({ name: 'mcp__anywhere__device_call', input: { device: 'dev_remote', tool: 'fs.write', args: { path: join(repoParent, 'root.ts') } } }, nextAllow)).kind,
      'deny',
    )

    // repo_markdown allows .md via native write & device_call, denies .ts via both
    assert.deepEqual(await preExec({ name: 'write', input: { path: join(repoMd, 'docs/spec.md') } }, nextAllow), { kind: 'allow' })
    assert.equal((await preExec({ name: 'write', input: { path: join(repoMd, 'src/main.ts') } }, nextAllow)).kind, 'deny')
    assert.deepEqual(
      await preExec({ name: 'mcp__anywhere__device_call', input: { tool: 'fs.write', args: { path: join(repoMd, 'docs/spec.md') } } }, nextAllow),
      { kind: 'allow' },
    )
    assert.equal(
      (await preExec({ name: 'mcp__anywhere__device_call', input: { tool: 'fs.write', args: { path: join(repoMd, 'src/main.ts') } } }, nextAllow)).kind,
      'deny',
    )

    // Deepest root_path wins: parent vault_only blocks parent/root.ts, nested sub project_code allows sub/src/ok.ts
    assert.equal((await preExec({ name: 'write', input: { path: join(repoParent, 'root.ts') } }, nextAllow)).kind, 'deny')
    assert.deepEqual(await preExec({ name: 'write', input: { path: join(repoSub, 'src/ok.ts') } }, nextAllow), { kind: 'allow' })
    assert.deepEqual(
      await preExec({ name: 'mcp__anywhere__device_call', input: { tool: 'fs.write', args: { path: join(repoSub, 'src/ok.ts') } } }, nextAllow),
      { kind: 'allow' },
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Adaptive MCP tool exclusion retains durable schedule/watcher/reminder despite native flags while honoring explicit excludedMcpTools/omittedAdaptiveTools', async () => {
  // Chief pure predicate checks: Hub-persisted schedule/watcher/reminder stay allowed even when nativeSchedule/nativeMonitor/nativeReminder are true
  assert.equal(isChiefToolAllowed('mcp__anywhere__schedule'), true)
  assert.equal(isChiefToolAllowed('mcp__anywhere__watcher'), true)
  assert.equal(isChiefToolAllowed('mcp__anywhere__reminder'), true)
  assert.equal(isChiefToolAllowed('mcp__anywhere__schedule', { nativeCapabilities: { nativeSchedule: true } }), true)
  assert.equal(isChiefToolAllowed('mcp__anywhere__watcher', { nativeCapabilities: { nativeMonitor: true } }), true)
  assert.equal(isChiefToolAllowed('mcp__anywhere__reminder', { nativeCapabilities: { nativeReminder: true } }), true)
  assert.equal(isChiefToolAllowed('mcp__anywhere__schedule', { omittedAdaptiveTools: ['schedule'] }), false)
  assert.equal(isChiefToolAllowed('mcp__anywhere__watcher', { excludedMcpTools: new Set(['watcher']) }), false)
  assert.equal(isChiefToolAllowed('mcp__anywhere__chief_board', { nativeCapabilities: { nativeSchedule: true, nativeMonitor: true, nativeReminder: true } }), true)

  // Live enforceChiefPolicy keeps durable schedule/watcher/reminder allowed even with nativeCapabilities flags,
  // while still honoring explicit excludedMcpTools / omittedAdaptiveTools
  let preExec: any
  const agent = {
    id: 'chief_adapt',
    session: { id: 'ses_chief_adapt' },
    ctx: {
      get: () => undefined,
      on: (ev: string, fn: any) => { if (ev === 'tools/pre-execute') preExec = fn; return () => {} },
      effect: (fn: () => void) => { fn() },
      systemPrompt: { section: () => () => {} },
    },
  }
  enforceChiefPolicy({
    agent,
    contractText: 'chief',
    nativeCapabilities: { nativeSchedule: true, nativeMonitor: true },
    excludedMcpTools: ['pack'],
  })
  const nextAllow = async () => ({ kind: 'allow' })
  assert.deepEqual(await preExec({ name: 'mcp__anywhere__schedule', input: {} }, nextAllow), { kind: 'allow' })
  assert.deepEqual(await preExec({ name: 'mcp__anywhere__watcher', input: {} }, nextAllow), { kind: 'allow' })
  assert.deepEqual(await preExec({ name: 'mcp__anywhere__reminder', input: {} }, nextAllow), { kind: 'allow' })
  assert.equal((await preExec({ name: 'mcp__anywhere__pack', input: {} }, nextAllow)).kind, 'deny')
  assert.deepEqual(await preExec({ name: 'mcp__anywhere__chief_board', input: {} }, nextAllow), { kind: 'allow' })
})
