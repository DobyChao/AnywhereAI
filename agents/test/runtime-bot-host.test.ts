import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
// @ts-expect-error production runtime is plain ESM
import { ANYWHERE_MCP_TOOL, BLOCKED_DS_BOT_SKILLS, DEFAULT_BOT_ROLE, MONITOR_BOT_NAME, PROJECT_BOT_BRIEF, PROJECT_BOT_ROLE, REPORTER_BOT_NAME, applyBotContractSection, closePinnedWorkerSession, createMonitorWorkerSession, ensureBotTools, ensureMonitorBot, ensureReporterBot, extractBotDuty, fetchBotOrg, fetchProjectBots, installBlockedSkillsFilter, installBotKickoffInterceptor, installBotRuntimeMessageFilter, installCompactionPromptSanitizer, isAfterUserKickoffMessage, isBotKickoffMessage, isBotProfileUpdateMessage, isLegacyChiefInstructions, isProjectBot, isSilentBotReplyMessage, isSilentNoReplyText, makeCreateBot, normalizeBotNameKey, planBotAgentSync, provisionProjectBot, provisionProjectBotToken, reconcileBotModelRef, reconcileSubordinateBotInstructions, rememberClosedBinding, removeMissingBotAgents, resolveOpenBot, resolveRuntimeModelCatalog, runBotAgentSync, sanitizeRuntimeBridgeText, selectBot, selectMonitorWorkerBot, selectReporterWorkerBot, shouldUseReporterWorker } from '../runtime/bot-host.mjs'
// @ts-expect-error production runtime is plain ESM
import { MONITOR_MCP_TOOL } from '../runtime/monitor-policy.mjs'
// @ts-expect-error production runtime is plain ESM
import { enforceProjectBotPolicy } from '../runtime/project-bot-policy.mjs'
// @ts-expect-error production runtime is plain ESM
import { BOT_KICKOFF_SOURCE_KIND, BOT_UPDATE_SOURCE_KIND, buildBotKickoffPrompt, buildBotProfileUpdatePrompt, projectBotContract } from '../runtime/platform-prompt.mjs'

/** Fresh per-test DS-Bot state view: the Chief plus two user Bots (one with an earlier part). */
const bots = () => [
  { id: 'chief-bot', name: 'Chief', sessionId: 'chief-native' },
  { id: 'bot-1', name: 'Researcher', role: DEFAULT_BOT_ROLE, sessionId: 'sess-1', parts: ['part-1'], model: 'deepseek-official/deepseek-flash', effort: 'high' },
  { id: 'bot-2', name: 'Writer', role: DEFAULT_BOT_ROLE, sessionId: 'sess-2', parts: [] },
  // Not a platform Bot (created by the old per-session helper or in DS-Bot's own UI): never advertised as an agent.
  { id: 'legacy-bot', name: 'AnywhereAI DSH', role: 'Device Agent', sessionId: 'sess-legacy' },
]

test('bot.create sends the DS-Bot create-bot parameters and answers with the new Bot identity', async () => {
  const calls: Array<{ endpoint: string; payload: any }> = []
  const mounted: string[] = []
  const refreshes: number[] = []
  const api = async (endpoint: string, payload: any = {}) => {
    calls.push({ endpoint, payload })
    return endpoint === 'create-bot' ? { id: 'bot-9', name: 'Researcher', model: 'deepseek-official/deepseek-v4-pro', effort: 'high', sessionId: 'sess-9' } : true
  }
  const createBot = makeCreateBot({ api, ensureBotTools: async (bot: any) => { mounted.push(bot.id) }, refresh: () => { refreshes.push(1) }, provider: 'deepseek-official', defaultModel: 'deepseek-flash', platformInstructions: '平台通用指令', workDir: '/tmp/workspace' })
  const out = await createBot({ name: 'Researcher', role: '文献综述', instructions: '只做文献综述', model: 'deepseek-v4-pro', effort: 'high', color: '#123456' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.endpoint, 'create-bot')
  assert.deepEqual(calls[0]!.payload, {
    name: 'Researcher',
    role: DEFAULT_BOT_ROLE,
    brief: '文献综述',
    color: '#123456',
    instructions: '平台通用指令\n\n职责：文献综述\n\n只做文献综述',
    model: 'deepseek-official/deepseek-v4-pro',
    effort: 'high',
    workDir: '/tmp/workspace',
  }, 'the create-bot payload carries the platform role, merged instructions, provider-qualified model and the runtime workDir')
  assert.deepEqual(mounted, ['bot-9'], 'the new Bot gets the platform MCP tools before the call returns')
  assert.equal(refreshes.length, 1, 'the host refreshes runtime-state once after the mount')
  assert.deepEqual(out, { botId: 'bot-9', agentId: 'bot-9', name: 'Researcher', role: '文献综述', model: 'deepseek-v4-pro', effort: 'high', sessionId: 'sess-9' })
  // A request with only a name inherits the platform role/instructions/default model and passes no effort/color.
  await createBot({ name: 'Defaulted' })
  const payload = calls[1]!.payload
  assert.equal(payload.role, DEFAULT_BOT_ROLE)
  assert.equal(payload.model, 'deepseek-official/deepseek-flash')
  assert.equal(payload.instructions, '平台通用指令')
  assert.equal('effort' in payload, false)
  assert.equal('color' in payload, false)
})

test('open binds an explicit Bot by botId or by an engineRef hitting its id/sessionId/parts', async () => {
  const list = bots()
  const calls: Array<{ endpoint: string; payload: any }> = []
  const api = async (endpoint: string, payload: any = {}) => { calls.push({ endpoint, payload }); return endpoint === 'state' ? { bots: list } : true }
  const deps = { api, chief: list[0], role: 'chief', provider: 'deepseek-official', defaultModel: 'deepseek-flash', platformInstructions: '通用' }
  assert.equal((await resolveOpenBot({ ...deps, p: { botId: 'bot-1' }, needsState: true })).id, 'bot-1')
  assert.equal((await resolveOpenBot({ ...deps, p: { engineRef: 'sess-1' }, needsState: true })).id, 'bot-1', 'a native session id binds to its Bot')
  assert.equal((await resolveOpenBot({ ...deps, p: { engineRef: 'part-1' }, needsState: true })).id, 'bot-1', 'an earlier part binds to its Bot')
  assert.equal((await resolveOpenBot({ ...deps, p: { engineRef: 'bot-2' }, needsState: true })).id, 'bot-2')
  assert.equal(calls.filter(c => c.endpoint === 'create-bot').length, 0, 'a live Bot is bound, never recreated')
  // No Bot named: the Chief keeps the existing behaviour and no state call is needed.
  const before = calls.length
  assert.equal((await resolveOpenBot({ ...deps, p: {}, needsState: false })).id, 'chief-bot')
  assert.equal(calls.length, before)
  // A stale ref falls back to the Chief instead of spawning a Bot nobody asked for.
  assert.equal((await resolveOpenBot({ ...deps, p: { botId: 'deleted-bot' }, needsState: true })).id, 'chief-bot')
  assert.equal(calls.filter(c => c.endpoint === 'create-bot').length, 0)
})

test('a model/effort carried by open is applied to the bound Bot settings, not to the Chief', async () => {
  const list = bots()
  const calls: Array<{ endpoint: string; payload: any }> = []
  const api = async (endpoint: string, payload: any = {}) => { calls.push({ endpoint, payload }); return endpoint === 'state' ? { bots: list } : true }
  const bot = await resolveOpenBot({ api, p: { botId: 'bot-2', model: 'deepseek-v4-pro', effort: 'max' }, chief: list[0], role: 'chief', needsState: true, provider: 'deepseek-official', defaultModel: 'deepseek-flash' })
  const update = calls.find(c => c.endpoint === 'update-bot')!
  assert.deepEqual(update.payload, { id: 'bot-2', model: 'deepseek-official/deepseek-v4-pro', effort: 'max' })
  assert.equal(bot.model, 'deepseek-official/deepseek-v4-pro')
  assert.equal(bot.effort, 'max')
})

test('models/configure target the named Bot, then the session binding, then the Chief', () => {
  const list = bots()
  const chief = list[0]
  assert.equal(selectBot({ bots: list, chief, botId: 'bot-2' }).id, 'bot-2')
  assert.equal(selectBot({ bots: list, chief, engineRef: 'sess-1' }).id, 'bot-1', 'engineRef resolves to its Bot for catalog/configure')
  assert.equal(selectBot({ bots: list, chief, binding: { botId: 'bot-1' } }).id, 'bot-1', 'an unnamed command keeps the session binding')
  assert.equal(selectBot({ bots: list, chief, botId: 'bot-2', binding: { botId: 'bot-1' } }).id, 'bot-2', 'an explicit botId wins over the binding')
  assert.equal(selectBot({ bots: list, chief }).id, 'chief-bot')
  assert.equal(selectBot({ bots: { a: list[1] }, chief, botId: 'bot-1' }).id, 'bot-1', 'the stored id -> Bot map shape is accepted')
  assert.equal(selectBot({ bots: list, chief, botId: 'gone', binding: { botId: 'bot-1' } }).id, 'bot-1', 'an unknown ref falls back to the binding')
  assert.equal(selectBot({ bots: list, chief, botId: 'gone' }).id, 'chief-bot')
})

test('ensureBotTools mounts the Anywhere MCP server once per Bot agent scope', async () => {
  const attempts: Array<{ agent: string; config: any }> = []
  const mounted = new Set<string>()
  const agents = new Map<string, any>([['bot-1', {}], ['sess-2', {}]])
  const sessionController = {
    async resolveAgent(id: string) {
      const agent = agents.get(id)
      if (agent === undefined) throw new Error('E_DSH_SESSION_NOT_FOUND')
      agent.ctx = {
        get: () => ({ definitions: () => mounted.has(id) ? [{ name: ANYWHERE_MCP_TOOL }] : [] }),
        plugin: (_plugin: any, config: any) => ({ await: async () => { attempts.push({ agent: id, config }); mounted.add(id) } }),
      }
      return { agent }
    },
  }
  const mcpClient = { name: 'fake-anywhere-mcp-client' }
  const config = { transport: 'streamable-http', serverName: 'anywhere', url: 'http://hub/api/v1/mcp' }
  const first = await ensureBotTools({ sessionController, mcpClient, bot: { id: 'bot-1' }, config })
  assert.deepEqual(first.toolNames, [ANYWHERE_MCP_TOOL])
  assert.equal(attempts.length, 1)
  assert.deepEqual(attempts[0]!.config, config, 'the mount uses the host Anywhere MCP configuration')
  await ensureBotTools({ sessionController, mcpClient, bot: { id: 'bot-1' }, config })
  assert.equal(attempts.length, 1, 'an agent that already publishes the platform tools is left alone')
  await ensureBotTools({ sessionController, mcpClient, bot: { id: 'bot-2', sessionId: 'sess-2' }, config })
  assert.equal(attempts.length, 2, 'every Bot has its own agent scope and its own mount')
  assert.equal(attempts[1]!.agent, 'sess-2', 'a Bot is resolved by its live chat session, its id only as the fallback')
  await assert.rejects(ensureBotTools({ sessionController, mcpClient, bot: { id: 'missing' }, config }), /E_DSH_SESSION_NOT_FOUND/)

  const failingController = {
    async resolveAgent(id: string) {
      return { error: Object.assign(new Error(`resume failed for session "${id}": SessionFormatError`), { code: 'gateway/internal' }) }
    },
  }
  await assert.rejects(
    ensureBotTools({ sessionController: failingController, mcpClient, bot: { id: 'bot-bad', sessionId: 'sess-bad' }, config }),
    (err: unknown) => {
      const e = err as Error & { code?: string; details?: { sessionId?: string; causeCode?: string } }
      return e instanceof Error
        && e.code === 'E_AGENT_UNAVAILABLE'
        && /E_BOT_AGENT_UNAVAILABLE/.test(e.message)
        && /SessionFormatError/.test(e.message)
        && e.details?.sessionId === 'sess-bad'
        && e.details?.causeCode === 'gateway/internal'
    },
  )
})

test('runtime-state Bot sync adds each server Bot once, skips the Chief and renames in place', () => {
  const chief = { id: 'chief', name: 'Anywhere', kind: 'super' }
  const agents: any[] = [chief]
  const list = bots()
  const added: any[] = []
  const sync = (next: any[]) => runBotAgentSync({
    agents,
    bots: next,
    addAgent: (spec: any) => { const agent = { id: spec.id, name: spec.name, kind: 'server-bot' }; added.push(agent); return agent },
    renameAgent: (agent: any, name: string) => { agent.name = name },
  })
  assert.equal(sync(list), true)
  assert.deepEqual(agents.map(a => a.id), ['chief', 'bot-1', 'bot-2'], 'each Bot becomes one server-bot agent; the Chief is never duplicated')
  assert.deepEqual(added.map(a => a.id), ['bot-1', 'bot-2'])
  assert.equal(sync(list), false, 'the same snapshot is a no-op (no duplicate agents, no refresh)')
  assert.equal(added.length, 2)
  const renamed = list.map(bot => bot.id === 'bot-2' ? { ...bot, name: 'Writer Pro' } : bot)
  assert.equal(sync(renamed), true)
  assert.equal(agents.find(a => a.id === 'bot-2')!.name, 'Writer Pro')
  assert.equal(sync(renamed), false)
  // A snapshot that repeats one id adds it once; the stored id -> Bot map shape is tolerated too.
  const plan = planBotAgentSync({ agents: [], bots: { a: { id: 'bot-4', name: 'A', role: DEFAULT_BOT_ROLE }, b: { id: 'bot-4', name: 'A', role: DEFAULT_BOT_ROLE } } })
  assert.deepEqual(plan.add.map((a: any) => a.id), ['bot-4'])
  assert.deepEqual(plan.rename, [])
})


test('removeMissingBotAgents drops deleted server Bots but keeps the chief and CLI agents', () => {
  const agents = [
    { id: 'chief', kind: 'super', name: 'Anywhere' },
    { id: 'cli-1', kind: 'cli', name: 'Claude Code' },
    { id: 'bot-1', kind: 'server-bot', name: 'Keep' },
    { id: 'bot-2', kind: 'server-bot', name: 'Delete' },
  ]
  const changed = removeMissingBotAgents({ agents, bots: [{ id: 'chief-bot', name: 'Anywhere' }, { id: 'bot-1', name: 'Keep' }] })
  assert.equal(changed, true)
  assert.deepEqual(agents.map(a => a.id), ['chief', 'cli-1', 'bot-1'])
  assert.equal(removeMissingBotAgents({ agents, bots: [{ id: 'chief-bot', name: 'Anywhere' }, { id: 'bot-1', name: 'Keep' }] }), false, 'a second pass is a no-op')
})

test('ensureMonitorBot creates 监控员 once, reuses it on restart, and fetches its restricted hub token', async () => {
  const stored: any[] = [{ id: 'chief-bot', name: 'Chief', sessionId: 'chief-native' }]
  const calls: Array<{ endpoint: string; payload: any }> = []
  const hubCalls: Array<{ url: string; body: any; auth: string }> = []
  const api = async (endpoint: string, payload: any = {}) => {
    calls.push({ endpoint, payload })
    if (endpoint === 'state') return { bots: stored }
    if (endpoint === 'create-bot') {
      const created = { id: 'bot-mon-1', sessionId: 'sess-mon-1', ...payload }
      stored.push(created)
      return created
    }
    return true
  }
  const fetchImpl = async (url: string, init: any) => {
    hubCalls.push({ url, body: JSON.parse(init.body), auth: init.headers.authorization })
    return { ok: true, json: async () => ({ agentId: 'bot-mon-1', token: 'aat_monitor_restricted' }) }
  }
  const first = await ensureMonitorBot({
    api, provider: 'deepseek-official', defaultModel: 'deepseek-flash',
    monitorInstructions: '只读监控指令', workDir: '/tmp/ws',
    hubUrl: 'http://127.0.0.1:8787/', chiefToken: 'aat_chief_main', fetchImpl: fetchImpl as any,
  })
  assert.equal(first.monitorAgentId, 'bot-mon-1')
  assert.equal(first.monitorToken, 'aat_monitor_restricted')
  assert.equal(first.bot.name, MONITOR_BOT_NAME)
  assert.equal(first.bot.role, DEFAULT_BOT_ROLE)
  assert.equal(hubCalls.length, 1)
  assert.equal(hubCalls[0]!.url, 'http://127.0.0.1:8787/api/v1/chief/monitor-bot')
  assert.deepEqual(hubCalls[0]!.body, { agentId: 'bot-mon-1' })

  // Restart: existing `监控员` is reused without calling create-bot again
  const createCountBefore = calls.filter(c => c.endpoint === 'create-bot').length
  const second = await ensureMonitorBot({
    api, provider: 'deepseek-official', defaultModel: 'deepseek-flash',
    monitorInstructions: '只读监控指令', workDir: '/tmp/ws',
    hubUrl: 'http://127.0.0.1:8787', chiefToken: 'aat_chief_main', fetchImpl: fetchImpl as any,
  })
  assert.equal(second.monitorAgentId, 'bot-mon-1')
  assert.equal(calls.filter(c => c.endpoint === 'create-bot').length, createCountBefore)
})

test('ensureReporterBot syncs updated role instructions on restart for an existing 简报Bot', async () => {
  const stored: any[] = [
    { id: 'chief-bot', name: 'Chief', sessionId: 'chief-native' },
    { id: 'bot-rep-1', name: REPORTER_BOT_NAME, role: DEFAULT_BOT_ROLE, sessionId: 'sess-rep-1', model: 'deepseek-official/deepseek-flash', instructions: '旧版长文指令' },
  ]
  const calls: Array<{ endpoint: string; payload: any }> = []
  const api = async (endpoint: string, payload: any = {}) => {
    calls.push({ endpoint, payload })
    if (endpoint === 'state') return { bots: stored }
    return true
  }
  const fetchImpl = async () => ({ ok: true, json: async () => ({ agentId: 'bot-rep-1', token: 'aat_reporter_restricted' }) })
  const res = await ensureReporterBot({
    api, provider: 'deepseek-official', defaultModel: 'deepseek-flash',
    reporterInstructions: '新版简洁简报指令', workDir: '/tmp/vault',
    hubUrl: 'http://127.0.0.1:8787', chiefToken: 'aat_chief_main', fetchImpl: fetchImpl as any,
  })
  assert.equal(res.reporterAgentId, 'bot-rep-1')
  const updates = calls.filter(c => c.endpoint === 'update-bot')
  assert.equal(updates.length, 1)
  assert.equal(updates[0]!.payload.id, 'bot-rep-1')
  assert.match(updates[0]!.payload.instructions, /新版简洁简报指令/)
  assert.match(updates[0]!.payload.instructions, /职责：定期简报 Bot/)
})

test('ensureMonitorBot & ensureReporterBot migrate legacy 监控员/报告员 bots in place without duplicating', async () => {
  const stored: any[] = [
    { id: 'chief-bot', name: 'Chief', sessionId: 'chief-native' },
    { id: 'bot-mon-legacy', name: '监控员', role: DEFAULT_BOT_ROLE, sessionId: 'sess-mon-legacy', model: 'deepseek-official/deepseek-flash', instructions: '旧监控指令' },
    { id: 'bot-rep-legacy', name: '报告员', role: DEFAULT_BOT_ROLE, sessionId: 'sess-rep-legacy', model: 'deepseek-official/deepseek-flash', instructions: '旧报告指令' },
  ]
  const calls: Array<{ endpoint: string; payload: any }> = []
  const api = async (endpoint: string, payload: any = {}) => {
    calls.push({ endpoint, payload })
    if (endpoint === 'state') return { bots: stored }
    if (endpoint === 'update-bot') {
      const target = stored.find((b) => b.id === payload.id)
      if (target) Object.assign(target, payload)
      return target
    }
    if (endpoint === 'create-bot') throw new Error('must not duplicate legacy built-in bots')
    return true
  }
  const fetchImpl = async (_url: string, init: any) => {
    const body = JSON.parse(init.body)
    return { ok: true, json: async () => ({ agentId: body.agentId, token: `tok_${body.agentId}` }) }
  }
  const mon = await ensureMonitorBot({
    api, provider: 'deepseek-official', defaultModel: 'deepseek-flash',
    monitorInstructions: '新信息源Bot指令', workDir: '/tmp/ws',
    hubUrl: 'http://127.0.0.1:8787', chiefToken: 'aat_chief_main', fetchImpl: fetchImpl as any,
  })
  const rep = await ensureReporterBot({
    api, provider: 'deepseek-official', defaultModel: 'deepseek-flash',
    reporterInstructions: '新简报Bot指令', workDir: '/tmp/vault',
    hubUrl: 'http://127.0.0.1:8787', chiefToken: 'aat_chief_main', fetchImpl: fetchImpl as any,
  })
  assert.equal(mon.monitorAgentId, 'bot-mon-legacy')
  assert.equal(mon.bot.name, '信息源Bot')
  assert.equal(rep.reporterAgentId, 'bot-rep-legacy')
  assert.equal(rep.bot.name, '简报Bot')
  assert.equal(calls.filter(c => c.endpoint === 'create-bot').length, 0)
  const monUpdate = calls.find(c => c.endpoint === 'update-bot' && c.payload.id === 'bot-mon-legacy')
  const repUpdate = calls.find(c => c.endpoint === 'update-bot' && c.payload.id === 'bot-rep-legacy')
  assert.equal(monUpdate?.payload.name, '信息源Bot')
  assert.equal(repUpdate?.payload.name, '简报Bot')
})

// ── worker sessions (monitor worker round) ─────────────────────────────────────────────────────────────────────
test('a worker open selects the monitor Bot and starts an isolated native session with the platform tools mounted on it', async () => {
  const list = [
    { id: 'chief-bot', name: 'Chief', sessionId: 'chief-native' },
    { id: 'bot-mon', name: MONITOR_BOT_NAME, role: DEFAULT_BOT_ROLE, sessionId: 'main-native' },
    { id: 'bot-1', name: 'Researcher', role: DEFAULT_BOT_ROLE, sessionId: 'sess-1' },
  ]
  assert.equal(selectMonitorWorkerBot({ bots: list, botId: 'bot-mon' })?.id, 'bot-mon', 'an explicit botId wins')
  assert.equal(selectMonitorWorkerBot({ bots: list, monitorAgentId: 'bot-mon' })?.id, 'bot-mon', 'the configured monitor id is next')
  assert.equal(selectMonitorWorkerBot({ bots: list })?.id, 'bot-mon', 'the built-in 监控员 Bot is the fallback')
  assert.equal(selectMonitorWorkerBot({ bots: list, monitorName: 'Nope' }), undefined, 'no monitor Bot => no worker session')
  assert.equal(selectMonitorWorkerBot({ bots: list, botId: 'missing-bot', monitorAgentId: 'missing-mon' })?.id, 'bot-mon', 'unknown ids fall back to the built-in 监控员 Bot')
  // An explicit botId that names a live Bot is honoured (the hub already restricts worker opens to server-bots).
  assert.equal(selectMonitorWorkerBot({ bots: list, botId: 'bot-1', monitorName: 'Nope' })?.id, 'bot-1')

  const created: any[] = [], renames: any[] = [], mounts: any[] = []
  const controller = {
    async create(request: any) { created.push(request); return { sessionId: 'native-worker-1' } },
    async resolveAgent(id: string) { return { agent: { id, session: { id } } } },
  }
  const sessionTitle = { rename(session: any, title: string) { renames.push({ session, title }) } }
  const config = { transport: 'streamable-http', serverName: 'anywhere' }
  const out = await createMonitorWorkerSession({
    controller, sessionTitle, bot: { id: 'bot-mon', sessionId: 'main-native' }, title: '监控窗口 12345678', cwd: '/tmp/ws',
    mcpClient: {}, config, requiredTool: MONITOR_MCP_TOOL,
    mountTools: async (deps: any) => { mounts.push(deps); return { agent: { ctx: {} } } },
  })
  assert.deepEqual(created, [{ cwd: '/tmp/ws' }], 'the isolated native session is created in the window cwd')
  assert.deepEqual(renames.map((r) => r.title), ['监控窗口 12345678'], 'the window title is applied (best effort)')
  assert.equal(mounts.length, 1)
  assert.equal(mounts[0].bot.sessionId, 'native-worker-1', 'the platform tools mount on the NEW native session, not the permanent one')
  assert.equal(mounts[0].config, config)
  assert.equal(mounts[0].requiredTool, MONITOR_MCP_TOOL)
  assert.equal(out.sessionId, 'native-worker-1'); assert.equal(out.botId, 'bot-mon'); assert.ok(out.agent)
})

test('a worker session provisions its restricted monitor token first and never runs without it', async () => {
  const mounts: any[] = [], provisioned: string[] = [], archived: string[] = []
  const controller = { async create() { return { sessionId: 'native-w2' } }, async resolveAgent() { return { agent: { session: {} } } } }
  const base = {
    controller, sessionTitle: undefined, bot: { id: 'bot-mon', sessionId: 'main-native' }, title: 't', cwd: '/tmp/ws',
    mcpClient: {}, requiredTool: MONITOR_MCP_TOOL, mountTools: async (deps: any) => { mounts.push(deps); return { agent: {} } },
    workspaceRegistry: { async archiveSession(id: string) { archived.push(id) } },
  }
  const out = await createMonitorWorkerSession({
    ...base, config: undefined,
    provisionToken: async (agentId: string) => { provisioned.push(agentId); return { transport: 'streamable-http', headers: { authorization: 'Bearer aat_monitor' } } },
  })
  assert.deepEqual(provisioned, ['bot-mon'], 'the host mints the monitor token when it booted without one')
  assert.equal(mounts[0].config.headers.authorization, 'Bearer aat_monitor')
  assert.equal(out.sessionId, 'native-w2')

  // No config and no token => E_DSH_MONITOR_POLICY, and the half-created native session is archived, not orphaned.
  await assert.rejects(
    createMonitorWorkerSession({ ...base, config: undefined, provisionToken: async () => undefined }),
    (e: any) => e.code === 'E_DSH_MONITOR_POLICY',
  )
  assert.deepEqual(archived, ['native-w2'], 'a session that cannot get its monitor tools is archived')
})

test('stopping a pinned worker archives its native session and leaves a closed E_SESSION_ARCHIVED tombstone', async () => {
  const archived: string[] = []
  const registry = { async archiveSession(id: string, opts: any) { archived.push(`${id}:${String(opts?.stopActivity)}`) } }
  const pinned = { sessionId: 'native-w3', botId: 'bot-mon', pinned: true }
  await closePinnedWorkerSession({ held: pinned, workspaceRegistry: registry, controller: { async cancel() { throw new Error('archive succeeded; the fallback must not run') } } })
  assert.deepEqual(archived, ['native-w3:true'], 'the native session is archived with stopActivity')
  // Archive failure degrades to stopping the activity only; the permanent conversation is never touched.
  const cancelled: string[] = []
  await closePinnedWorkerSession({
    held: pinned, workspaceRegistry: { async archiveSession() { throw new Error('archive failed') } },
    controller: { async cancel(p: any) { cancelled.push(p.sessionId) } },
  })
  assert.deepEqual(cancelled, ['native-w3'])
  await closePinnedWorkerSession({ held: { sessionId: 'main-native', botId: 'bot-mon' }, workspaceRegistry: registry, controller: { async cancel() {} } })
  assert.deepEqual(archived, ['native-w3:true'], 'a non-pinned binding (the Bot permanent conversation) is never archived here')

  // The tombstone keeps the archived native id (so late sends fail explicitly) and the set is bounded.
  const bindings = new Map<string, any>()
  bindings.set('ses_main', { sessionId: 'main-native', botId: 'bot-mon' })
  rememberClosedBinding(bindings, 'ses_w1', pinned)
  assert.deepEqual(bindings.get('ses_w1'), { sessionId: 'native-w3', botId: 'bot-mon', pinned: true, closed: true })
  for (let i = 0; i < 600; i++) rememberClosedBinding(bindings, `ses_c${String(i)}`, { sessionId: `n${String(i)}`, botId: 'bot-mon', pinned: true })
  assert.ok(bindings.size <= 512, 'the tombstone set is capped')
  assert.ok(bindings.has('ses_main'), 'active bindings are never evicted')
  assert.ok(bindings.has('ses_c599'), 'the newest tombstone is kept')
})

test('selectReporterWorkerBot never hijacks 监控员 when both 监控员 and 报告员 exist, and ensureBotTools serializes concurrent mounts per agent', async () => {
  const list = [
    { id: 'chief-bot', name: 'Chief', sessionId: 'chief-native' },
    { id: 'bot-mon', name: MONITOR_BOT_NAME, role: DEFAULT_BOT_ROLE, sessionId: 'mon-native' },
    { id: 'bot-rep', name: REPORTER_BOT_NAME, role: DEFAULT_BOT_ROLE, sessionId: 'rep-native' },
    { id: 'bot-user', name: 'Helper', role: DEFAULT_BOT_ROLE, sessionId: 'user-native' },
  ]
  assert.equal(selectReporterWorkerBot({ bots: list, botId: 'bot-mon', reporterAgentId: 'bot-rep' }), undefined)
  assert.equal(selectReporterWorkerBot({ bots: list, botId: 'bot-user', reporterAgentId: 'bot-rep' }), undefined)
  assert.equal(selectReporterWorkerBot({ bots: list, botId: 'bot-rep', reporterAgentId: 'bot-rep' })?.id, 'bot-rep')
  assert.equal(selectReporterWorkerBot({ bots: list, botId: REPORTER_BOT_NAME, reporterAgentId: 'bot-rep' })?.id, 'bot-rep')
  assert.equal(selectReporterWorkerBot({ bots: list, reporterAgentId: 'bot-rep' })?.id, 'bot-rep')

  // Regression: default monitor worker `open` without botId/engineRef (`requestedBotId === undefined`)
  // must NEVER match `undefined === undefined` against `reporterAgentId` or `targetReporter.sessionId`.
  const repNoSession = { id: 'bot-rep', name: REPORTER_BOT_NAME, role: DEFAULT_BOT_ROLE }
  const targetDefault = selectReporterWorkerBot({ bots: [...list.slice(0, 2), repNoSession], botId: undefined, reporterAgentId: undefined })
  assert.equal(targetDefault?.id, 'bot-rep')
  assert.equal(shouldUseReporterWorker({ requestedBotId: undefined, targetReporter: targetDefault, reporterAgentId: undefined }), false)
  assert.equal(shouldUseReporterWorker({ requestedBotId: '', targetReporter: targetDefault, reporterAgentId: '' }), false)
  assert.equal(shouldUseReporterWorker({ requestedBotId: undefined, targetReporter: list[2], reporterAgentId: undefined }), false)
  assert.equal(shouldUseReporterWorker({ requestedBotId: 'bot-rep', targetReporter: list[2], reporterAgentId: 'bot-rep' }), true)
  assert.equal(shouldUseReporterWorker({ requestedBotId: 'rep-native', targetReporter: list[2], reporterAgentId: undefined }), true)
  assert.equal(shouldUseReporterWorker({ requestedBotId: REPORTER_BOT_NAME, targetReporter: repNoSession, reporterAgentId: undefined }), true)

  // Concurrent ensureBotTools calls on the same agent serialize and mount plugin only once
  let pluginCalls = 0
  let mounted = false
  const agent = {
    id: 'chief',
    ctx: {
      get: () => ({ definitions: () => mounted ? [{ name: ANYWHERE_MCP_TOOL }] : [] }),
      plugin: () => ({
        await: async () => {
          pluginCalls += 1
          await new Promise((r) => setTimeout(r, 30))
          mounted = true
        },
      }),
    },
  }
  const sessionController = { resolveAgent: async () => ({ agent }) }
  await Promise.all([
    ensureBotTools({ sessionController, mcpClient: {}, bot: { id: 'chief' }, config: { serverName: 'anywhere' } }),
    ensureBotTools({ sessionController, mcpClient: {}, bot: { id: 'chief' }, config: { serverName: 'anywhere' } }),
  ])
  assert.equal(pluginCalls, 1)
})

test('isProjectBot, fetchProjectBots, provisionProjectBotToken, and makeCreateBot Project Bot isolation', async () => {
  assert.equal(PROJECT_BOT_BRIEF, '项目管家')
  assert.equal(PROJECT_BOT_ROLE, 'project-bot')

  assert.equal(isProjectBot({ id: 'ag_1', brief: '项目管家' }), true)
  assert.equal(isProjectBot({ id: 'ag_2', role: 'project-bot' }), true)
  assert.equal(isProjectBot({ id: 'ag_3', instructions: 'foo\n职责：项目管家\nbar' }), true)
  assert.equal(isProjectBot({ id: 'ag_4' }, new Map([['ag_4', { projectId: 'prj_1' }]])), true)
  assert.equal(isProjectBot({ botId: 'ag_4', sessionId: 's_4' }, new Map([['ag_4', { projectId: 'prj_1' }]])), true)
  assert.equal(isProjectBot({ botId: 'ag_5', botBrief: '项目管家' }), true)
  assert.equal(isProjectBot({ botId: 'ag_6', botRole: 'project-bot' }), true)
  assert.equal(isProjectBot({ botId: 'ag_7', isProjectBotHint: true }), true)
  assert.equal(isProjectBot({ id: 'ag_chief', name: 'Chief' }), false)

  // fetchProjectBots parses { projectBots } and { bots }, and degrades gracefully to undefined on 404/error
  const botsA = await fetchProjectBots({
    hubUrl: 'http://hub.local/',
    chiefToken: 'aat_chief',
    fetchImpl: (async (url: string, init: any) => {
      assert.equal(url, 'http://hub.local/api/v1/chief/project-bots')
      assert.equal(init.headers.authorization, 'Bearer aat_chief')
      return new Response(JSON.stringify({
        projectBots: [{ projectId: 'prj_1', name: 'App', slug: 'app', deviceId: 'dev_1', rootPath: '/srv/app', docPath: 'projects/app', botAgentId: 'ag_p1' }],
      }), { status: 200 })
    }) as any,
  })
  assert.equal(botsA?.length, 1)
  assert.equal(botsA?.[0]?.projectId, 'prj_1')

  const botsB = await fetchProjectBots({
    hubUrl: 'http://hub.local',
    chiefToken: 'aat_chief',
    fetchImpl: (async () => new Response(JSON.stringify({
      bots: [{ projectId: 'prj_2', botAgentId: 'ag_p2', docPath: null }],
    }), { status: 200 })) as any,
  })
  assert.equal(botsB?.length, 1)
  assert.equal(botsB?.[0]?.docPath, null)

  assert.equal(await fetchProjectBots({
    hubUrl: 'http://hub.local',
    chiefToken: 'aat_chief',
    fetchImpl: (async () => new Response('not found', { status: 404 })) as any,
  }), undefined)
  assert.equal(await fetchProjectBots({
    hubUrl: 'http://hub.local',
    chiefToken: 'aat_chief',
    fetchImpl: (async () => { throw new Error('ECONNREFUSED') }) as any,
  }), undefined)

  // provisionProjectBot + provisionProjectBotToken
  const full = await provisionProjectBot({
    hubUrl: 'http://hub.local/',
    chiefToken: 'aat_chief',
    agentId: 'ag_p1',
    projectId: 'prj_1',
    fetchImpl: (async (url: string, init: any) => {
      assert.equal(url, 'http://hub.local/api/v1/chief/project-bot')
      assert.deepEqual(JSON.parse(init.body), { agentId: 'ag_p1', projectId: 'prj_1' })
      return new Response(JSON.stringify({ agentId: 'ag_p1', projectId: 'prj_1', token: 'aat_proj_1', tools: ['project_board'] }), { status: 200 })
    }) as any,
  })
  assert.deepEqual(full, { agentId: 'ag_p1', projectId: 'prj_1', token: 'aat_proj_1', tools: ['project_board'] })

  const tok = await provisionProjectBotToken({
    hubUrl: 'http://hub.local',
    chiefToken: 'aat_chief',
    agentId: 'ag_p1',
    projectId: 'prj_1',
    fetchImpl: (async () => new Response(JSON.stringify({ token: 'aat_proj_2' }), { status: 200 })) as any,
  })
  assert.equal(tok, 'aat_proj_2')
  assert.equal(await provisionProjectBotToken({
    hubUrl: 'http://hub.local',
    chiefToken: 'aat_chief',
    agentId: 'ag_p1',
    projectId: 'prj_1',
    fetchImpl: (async () => new Response('forbidden', { status: 403 })) as any,
  }), undefined)

  // makeCreateBot routes Project Bot role to projectBotInstructions + projectWorkDir (Vault), not Chief's cwd
  const createdPayloads: any[] = []
  const mountedConfigs: any[] = []
  const projectBotsMap = new Map<string, any>()
  const createBot = makeCreateBot({
    api: async (endpoint: string, payload: any) => {
      if (endpoint === 'create-bot') {
        createdPayloads.push(payload)
        return { id: 'ag_p_new', sessionId: 'sess_p_new', ...payload }
      }
      return true
    },
    ensureBotTools: async (bot: any) => {
      // Fail-closed pinBotTools simulation: Project Bot without committed projectId must NEVER mount Chief MCP!
      if (isProjectBot(bot, projectBotsMap)) {
        const agent = {
          id: bot.sessionId,
          session: { id: bot.sessionId, cwd: '/srv/vault' },
          ctx: {
            get: () => ({ definitions: () => [{ name: 'read' }, { name: 'write' }, { name: 'bash' }], restrict: () => {} }),
            on: () => {},
            effect: (fn: () => void) => fn(),
            systemPrompt: { section: () => () => {} },
          },
        }
        enforceProjectBotPolicy({ agent, vault: '/srv/vault', docPath: null, contractText: projectBotContract('/srv/vault', { name: bot.name, docPath: null }) })
        const meta = projectBotsMap.get(bot.id)
        if (!meta?.projectId) return { agent, toolNames: [] }
        mountedConfigs.push({ botId: bot.id, projectId: meta.projectId })
        return { agent, toolNames: [ANYWHERE_MCP_TOOL] }
      }
      mountedConfigs.push({ botId: bot.id, chiefFallback: true })
      return { agent: undefined, toolNames: [ANYWHERE_MCP_TOOL] }
    },
    refresh: () => {},
    provider: 'openai',
    defaultModel: 'gpt-5',
    platformInstructions: 'CHIEF_INSTRUCTIONS',
    projectBotInstructions: 'PROJECT_BOT_INSTRUCTIONS',
    workDir: '/srv/code-workspace',
    projectWorkDir: '/srv/vault',
  })

  const created = await createBot({ name: 'App 管家', role: '项目管家' })
  assert.equal(created.botId, 'ag_p_new')
  assert.equal(createdPayloads[0]!.workDir, '/srv/vault')
  assert.match(createdPayloads[0]!.instructions, /PROJECT_BOT_INSTRUCTIONS/)
  assert.doesNotMatch(createdPayloads[0]!.instructions, /CHIEF_INSTRUCTIONS/)
  assert.equal(mountedConfigs.length, 0, 'fail-closed: Chief MCP is never mounted when projectId is not yet committed')
})

test('makeCreateBot distinguishes duplicate-name E_CONFLICT from other DS-Bot bot/refused errors and HostChannel preserves error details', async () => {
  const { EventEmitter } = await import('node:events')
  // @ts-expect-error production runtime is plain ESM
  const { HostChannel } = await import('../runtime/channel.mjs')

  // 1. True duplicate Bot name -> E_CONFLICT + E_BOT_NAME_TAKEN + details.reason=bot_name_taken
  const dupCreate = makeCreateBot({
    api: async () => {
      throw new Error('E_DSH_BOT_REQUEST {"code":"bot/refused","message":"A Bot named AnywhereAI 管家 already exists","details":{}}')
    },
    ensureBotTools: async () => ({ agent: undefined, toolNames: [] }),
    refresh: () => {},
    provider: 'deepseek-official',
    defaultModel: 'deepseek-flash',
    platformInstructions: 'p',
    workDir: '/tmp/w',
  })
  await assert.rejects(dupCreate({ name: 'AnywhereAI 管家' }), (err: any) => {
    assert.equal(err.code, 'E_CONFLICT')
    assert.equal(err.message, 'E_BOT_NAME_TAKEN')
    assert.equal(err.details?.reason, 'bot_name_taken')
    return true
  })

  // 2. Non-duplicate bot/refused (e.g. unavailable model/effort) -> E_VALIDATION with exact DS-Bot refusal message (NOT E_BOT_NAME_TAKEN)
  const modelCreate = makeCreateBot({
    api: async () => {
      throw new Error('E_DSH_BOT_REQUEST {"code":"bot/refused","message":"Model deepseek-official/gpt-5.4 is not available. Available models: deepseek-official/deepseek-flash","details":{}}')
    },
    ensureBotTools: async () => ({ agent: undefined, toolNames: [] }),
    refresh: () => {},
    provider: 'deepseek-official',
    defaultModel: 'deepseek-flash',
    platformInstructions: 'p',
    workDir: '/tmp/w',
  })
  await assert.rejects(modelCreate({ name: 'AnywhereAI 管家', model: 'gpt-5.4' }), (err: any) => {
    assert.equal(err.code, 'E_VALIDATION')
    assert.match(err.message, /Model deepseek-official\/gpt-5\.4 is not available/)
    assert.equal(err.details?.reason, 'bot_refused')
    assert.equal(err.details?.botCode, 'bot/refused')
    return true
  })

  // 3. HostChannel preserves errorMessage and errorDetails across IPC
  const fakeChild = Object.assign(new EventEmitter(), {
    connected: true,
    exitCode: null,
    signalCode: null,
    kill() {},
    send(msg: any, cb?: (e?: Error | null) => void) {
      cb?.(null)
      if (msg?.type === 'request') {
        queueMicrotask(() => {
          fakeChild.emit('message', {
            type: 'response',
            id: msg.id,
            error: 'E_CONFLICT',
            errorMessage: 'E_BOT_NAME_TAKEN',
            errorDetails: { reason: 'bot_name_taken' },
          })
        })
      }
    },
  })
  const ch = new HostChannel(fakeChild)
  fakeChild.emit('message', { type: 'ready' })
  await assert.rejects(ch.request('bot.create', { name: 'Dup' }), (err: any) => {
    assert.equal(err.code, 'E_CONFLICT')
    assert.equal(err.message, 'E_BOT_NAME_TAKEN')
    assert.deepEqual(err.details, { reason: 'bot_name_taken' })
    return true
  })
})

test('ensureBotTools disposes and re-mounts Anywhere MCP fork when fingerprint changes', async () => {
  let mounts = 0
  let disposes = 0
  const agent: any = {}
  agent.ctx = {
    get: () => ({ definitions: () => mounts > 0 ? [{ name: ANYWHERE_MCP_TOOL }] : [] }),
    plugin: () => ({
      await: async () => { mounts++ },
      dispose: async () => { disposes++ },
    }),
  }
  const sessionController = { async resolveAgent() { return { agent } } }
  const mcpClient = { name: 'fake-mcp-client' }
  const config = { transport: 'streamable-http', serverName: 'anywhere', url: 'http://hub/api/v1/mcp' }

  await ensureBotTools({ sessionController, mcpClient, bot: { id: 'pbot-1' }, config, fingerprint: 'fp-1' })
  assert.equal(mounts, 1)
  assert.equal(disposes, 0)

  // Same fingerprint -> reuses existing mounted fork
  await ensureBotTools({ sessionController, mcpClient, bot: { id: 'pbot-1' }, config, fingerprint: 'fp-1' })
  assert.equal(mounts, 1)
  assert.equal(disposes, 0)

  // Changed fingerprint (e.g. project default agent/model/routingHint updated) -> disposes old fork and remounts
  await ensureBotTools({ sessionController, mcpClient, bot: { id: 'pbot-1' }, config, fingerprint: 'fp-2' })
  assert.equal(disposes, 1)
  assert.equal(mounts, 2)
})

test('makeCreateBot forwards projectMeta to buildProjectBotInstructions and ensureBotTools before kickoff', async () => {
  const calls: Array<{ endpoint: string; payload: any }> = []
  const mounted: Array<{ botId: string; meta: any }> = []
  const api = async (endpoint: string, payload: any = {}) => {
    calls.push({ endpoint, payload })
    return { id: 'pbot-99', name: payload.name, role: payload.role, brief: payload.brief, sessionId: 'sess-pbot-99' }
  }
  const createBot = makeCreateBot({
    api,
    ensureBotTools: async (bot: any, meta: any) => { mounted.push({ botId: bot.id, meta }) },
    refresh: () => {},
    provider: 'deepseek-official',
    defaultModel: 'deepseek-flash',
    platformInstructions: '通用指令',
    buildProjectBotInstructions: (meta: any) => `项目管家指令(${meta?.name ?? 'unknown'} -> ${meta?.docPath ?? 'none'})`,
    workDir: '/tmp/vault',
  })
  const projectMeta = {
    projectId: 'prj_demo',
    name: 'Demo App',
    slug: 'demo-app',
    deviceId: 'dev_1',
    rootPath: '/home/dev/demo-app',
    docPath: 'projects/demo-app',
    configDocPath: 'projects/demo-app/config',
    autonomyMode: 'auto_low_risk',
  }
  await createBot({ name: 'Demo App 管家', role: '项目管家', projectMeta })
  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.payload.role, DEFAULT_BOT_ROLE)
  assert.equal(calls[0]!.payload.brief, PROJECT_BOT_BRIEF)
  assert.equal(calls[0]!.payload.instructions, '项目管家指令(Demo App -> projects/demo-app)\n\n职责：项目管家')
  assert.deepEqual(mounted, [{ botId: 'pbot-99', meta: projectMeta }])
})

test('makeCreateBot uses buildSubordinateBotInstructions for custom bots (never leaking Chief instructions)', async () => {
  const calls: Array<{ endpoint: string; payload: any }> = []
  const api = async (endpoint: string, payload: any = {}) => {
    calls.push({ endpoint, payload })
    return { id: 'bot-sub-1', name: payload.name, role: payload.role, brief: payload.brief, sessionId: 'sess-sub-1' }
  }
  const createBot = makeCreateBot({
    api,
    ensureBotTools: async () => {},
    refresh: () => {},
    provider: 'deepseek-official',
    defaultModel: 'deepseek-flash',
    platformInstructions: '你是 AnywhereAI 的个人助理 Anywhere（系统内部角色名 Chief）',
    buildSubordinateBotInstructions: (input: any) => `下级专项 Bot(${input?.name ?? ''})`,
    workDir: '/tmp/workspace',
  })
  await createBot({ name: '文献助理', role: '文献检索', instructions: '回答请简短' })
  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.payload.instructions, '下级专项 Bot(文献助理)\n\n职责：文献检索\n\n回答请简短')
  assert.equal(isLegacyChiefInstructions(calls[0]!.payload.instructions), false)
})

test('reconcileSubordinateBotInstructions heals legacy Chief instructions while preserving user instructions', () => {
  const legacy = '你是 AnywhereAI 的个人助理 Anywhere（系统内部角色名 Chief），文档库位于 "/vault"。\n\n职责：论文阅读\n\n只用中文回复。'
  const subBase = '你是 AnywhereAI 平台中的下级专项 Bot「论文助手」（你不是总管：平台中仅内置默认 Bot Anywhere 才是总管）。'
  assert.equal(isLegacyChiefInstructions(legacy), true)
  const healed = reconcileSubordinateBotInstructions(legacy, subBase, { role: '论文阅读' })
  assert.equal(healed.changed, true)
  assert.equal(isLegacyChiefInstructions(healed.instructions), false)
  assert.ok(healed.instructions.includes(subBase))
  assert.ok(healed.instructions.includes('职责：论文阅读'))
  assert.ok(healed.instructions.includes('只用中文回复。'))
  // Idempotent on second pass
  const again = reconcileSubordinateBotInstructions(healed.instructions, subBase, { role: '论文阅读' })
  assert.equal(again.changed, false)
})

test('applyBotContractSection scopes contract per agent, skips identical text, and cleanly replaces on org update', () => {
  const sections: Array<{ name: string; text: string; disposed: boolean }> = []
  const makeAgent = () => ({
    ctx: {
      systemPrompt: {
        section(spec: { name: string; text: string }) {
          const entry = { name: spec.name, text: spec.text, disposed: false }
          sections.push(entry)
          return () => { entry.disposed = true }
        },
      },
      effect(fn: () => () => void) { return fn() },
    },
  })
  const chiefAgent = makeAgent()
  const subAgent = makeAgent()

  const r1 = applyBotContractSection({ agent: chiefAgent, contractText: 'CHIEF_CONTRACT' })
  assert.deepEqual(r1, { applied: true, unchanged: false })
  const r2 = applyBotContractSection({ agent: chiefAgent, contractText: 'CHIEF_CONTRACT' })
  assert.deepEqual(r2, { applied: true, unchanged: true })
  assert.equal(sections.length, 1)

  const s1 = applyBotContractSection({ agent: subAgent, contractText: 'SUB_CONTRACT_V1' })
  assert.deepEqual(s1, { applied: true, unchanged: false })
  assert.equal(sections.length, 2)
  assert.equal(sections[0]!.disposed, false)
  assert.equal(sections[1]!.disposed, false)

  // Updating subAgent disposes ONLY subAgent's old section and leaves chiefAgent untouched
  const s2 = applyBotContractSection({ agent: subAgent, contractText: 'SUB_CONTRACT_V2' })
  assert.deepEqual(s2, { applied: true, unchanged: false })
  assert.equal(sections[0]!.disposed, false)
  assert.equal(sections[1]!.disposed, true)
  assert.equal(sections[2]!.disposed, false)
  assert.equal(sections[2]!.text, 'SUB_CONTRACT_V2')
})

test('fetchBotOrg fetches GET /api/v1/chief/bot-org and degrades cleanly on failure', async () => {
  const seen: string[] = []
  const ok = await fetchBotOrg({
    hubUrl: 'http://hub.local/',
    chiefToken: 'tok-chief',
    fetchImpl: (async (url: string) => {
      seen.push(url)
      return new Response(JSON.stringify({ orgDocPath: 'bots/org', chief: { id: 'chief', name: 'Anywhere', memoryPath: 'bots/chief/memory' }, members: [] }), { status: 200 })
    }) as any,
  })
  assert.deepEqual(seen, ['http://hub.local/api/v1/chief/bot-org'])
  assert.equal(ok?.orgDocPath, 'bots/org')
  const fail = await fetchBotOrg({
    hubUrl: 'http://hub.local',
    chiefToken: 'tok-chief',
    fetchImpl: (async () => new Response('err', { status: 500 })) as any,
  })
  assert.equal(fail, undefined)
})

test('installBotKickoffInterceptor rewrites user-facing Bot kickoffs, suppresses worker kickoffs cleanly, and leaves normal turns untouched', async () => {
  const listeners: Array<{ event: string; fn: any; opts: any }> = []
  const emitted: Array<{ event: string; payload: any }> = []
  const ctx = {
    on(event: string, fn: any, opts?: any) {
      listeners.push({ event, fn, opts })
      return () => {}
    },
    emit(event: string, payload: any) {
      emitted.push({ event, payload })
    },
  }
  const createUserMessage = (input: any) => ({ id: 'rewritten-msg', role: 'user', ...input })

  installBotKickoffInterceptor({
    ctx,
    createUserMessage,
    sourceKind: BOT_KICKOFF_SOURCE_KIND,
    resolveKickoff: async ({ agent, afterUser }: any) => {
      if (agent.id === 'mon-1') return buildBotKickoffPrompt('monitor')
      if (agent.id === 'pbot-1') {
        return buildBotKickoffPrompt('project-bot', {
          name: 'DemoApp',
          deviceName: 'Mac Studio',
          rootPath: '/repo/demo',
          docPath: 'projects/demo',
          defaultAgentName: 'Codex',
          autonomyMode: 'auto_low_risk',
        })
      }
      if (agent.id === 'chief-1') return buildBotKickoffPrompt('chief', {}, { afterUser })
      return buildBotKickoffPrompt('subordinate-bot', { botName: '调研助手', role: '竞品调研' })
    },
  })

  assert.equal(listeners.length, 1)
  assert.equal(listeners[0]!.event, 'agent/pre-step')
  assert.deepEqual(listeners[0]!.opts, { prepend: true })
  const hook = listeners[0]!.fn

  // 1) Project Bot kickoff gets rewritten while preserving DS-Bot exchangeId/role and keeping downstream context
  const rawProjKickoff = {
    role: 'user',
    content: [{ type: 'text', text: '[Bot team setup]\nThe user just created you and sent this first message:\n\n项目管家\n\nIntroduce yourself in one short line, then help with it.' }],
    source: { kind: 'bot', form: 'relay', role: 'kickoff', exchangeId: 'ex-proj-1', senderName: 'You' },
  }
  assert.equal(isBotKickoffMessage(rawProjKickoff), true)
  assert.equal(isAfterUserKickoffMessage(rawProjKickoff), false)
  const runtimeContextMsg = { role: 'user', content: [{ type: 'text', text: '[当前时间] 2026-12-04' }], source: { kind: 'anywhere-time' } }
  const projDecision = await hook(
    { agent: { id: 'pbot-1', session: { id: 'pbot-1' } }, messages: [rawProjKickoff], signal: new AbortController().signal },
    async () => ({ kind: 'enter', messages: [rawProjKickoff, runtimeContextMsg] }),
  )
  assert.equal(projDecision.kind, 'enter')
  assert.equal(projDecision.messages.length, 2)
  assert.equal(projDecision.messages[0].source.kind, 'bot')
  assert.equal(projDecision.messages[0].source.role, 'kickoff')
  assert.equal(projDecision.messages[0].source.exchangeId, 'ex-proj-1')
  assert.equal(projDecision.messages[0].source.anywhereKind, BOT_KICKOFF_SOURCE_KIND)
  assert.ok(projDecision.messages[0].content[0].text.includes('DemoApp'))
  assert.ok(projDecision.messages[0].content[0].text.includes('Codex'))
  assert.ok(projDecision.messages[0].content[0].text.includes('严禁向用户提问'))
  assert.ok(!projDecision.messages[0].content[0].text.includes('The user just created you'))
  assert.equal(projDecision.messages[1], runtimeContextMsg)

  // 2) Built-in Monitor Bot kickoff is suppressed with zero downstream `next()` call and emits agent/inbox/discarded
  let nextCalled = false
  const rawMonKickoff = {
    role: 'user',
    content: [{ type: 'text', text: '[Bot team setup]\nThe user just created you and sent this first message:\n\n信息源整理 Bot' }],
    source: { kind: 'bot', form: 'relay', role: 'kickoff', exchangeId: 'ex-mon-1', senderName: 'You' },
  }
  const monDecision = await hook(
    { agent: { id: 'mon-1', session: { id: 'mon-1' } }, messages: [rawMonKickoff], signal: new AbortController().signal },
    async () => { nextCalled = true; return { kind: 'enter', messages: [rawMonKickoff] } },
  )
  assert.equal(nextCalled, false, 'suppressed worker kickoff must short-circuit before downstream pre-step injectors')
  assert.deepEqual(monDecision, { kind: 'enter', messages: [] })
  assert.equal(emitted.length, 1)
  assert.equal(emitted[0]!.event, 'agent/inbox/discarded')
  assert.equal(emitted[0]!.payload.message, rawMonKickoff)

  // 3) Chief AFTER_USER kickoff is detected accurately
  const rawAfterUser = {
    role: 'user',
    content: [{ type: 'text', text: '[Bot team setup]\nYou were just set up as the user\'s Main Bot. The user wrote to you before your model could answer; their message above has no answer yet.' }],
    source: { kind: 'bot', form: 'relay', role: 'kickoff', exchangeId: 'ex-chief-after', senderName: 'You' },
  }
  assert.equal(isAfterUserKickoffMessage(rawAfterUser), true)
  const chiefAfterDecision = await hook(
    { agent: { id: 'chief-1', session: { id: 'chief-1' } }, messages: [rawAfterUser], signal: new AbortController().signal },
    async () => ({ kind: 'enter', messages: [rawAfterUser] }),
  )
  assert.ok(chiefAfterDecision.messages[0].content[0].text.includes('先直接回应用户的消息'))

  // 4) Normal user messages and group-room kickoffs pass through untouched
  const normalUserMsg = { role: 'user', content: [{ type: 'text', text: '帮我看一下今天待办' }], source: { kind: 'user' } }
  const roomKickoff = { role: 'user', content: [{ type: 'text', text: '[Group chat]' }], source: { kind: 'bot', role: 'kickoff', roomId: 'room-1' } }
  assert.equal(isBotKickoffMessage(normalUserMsg), false)
  assert.equal(isBotKickoffMessage(roomKickoff), false)
  const passRes = await hook(
    { agent: { id: 'chief-1' }, messages: [normalUserMsg], signal: new AbortController().signal },
    async () => ({ kind: 'enter', messages: [normalUserMsg] }),
  )
  assert.equal(passRes.messages[0], normalUserMsg)
  assert.equal(normalizeBotNameKey('  Demo   App 管家  '), 'demo app 管家')
})

test('makeCreateBot invokes onBeforeCreate / onAfterCreate / onCreateFailed lifecycle hooks', async () => {
  const events: string[] = []
  const okCreate = makeCreateBot({
    api: async () => ({ id: 'bot-hook-1', name: 'A', sessionId: 'sess-hook-1' }),
    ensureBotTools: async () => {},
    refresh: () => {},
    provider: 'deepseek-official',
    defaultModel: 'deepseek-flash',
    platformInstructions: 'inst',
    workDir: '/tmp',
    onBeforeCreate: (intent: any) => events.push(`before:${intent.kind}:${intent.name}`),
    onAfterCreate: (bot: any, intent: any) => events.push(`after:${bot.id}:${intent.kind}`),
    onCreateFailed: (intent: any) => events.push(`failed:${intent.name}`),
  })
  await okCreate({ name: 'A', role: '项目管家', projectMeta: { projectId: 'prj_1', name: 'Alpha' } })
  assert.deepEqual(events, ['before:project-bot:A', 'after:bot-hook-1:project-bot'])

  events.length = 0
  const failCreate = makeCreateBot({
    api: async () => { throw new Error('E_DSH_BOT_REQUEST {"code":"bot/refused","message":"A Bot named Dup already exists"}') },
    ensureBotTools: async () => {},
    refresh: () => {},
    provider: 'deepseek-official',
    defaultModel: 'deepseek-flash',
    platformInstructions: 'inst',
    workDir: '/tmp',
    onBeforeCreate: (intent: any) => events.push(`before:${intent.name}`),
    onAfterCreate: () => events.push('after'),
    onCreateFailed: (intent: any) => events.push(`failed:${intent.name}`),
  })
  await assert.rejects(failCreate({ name: 'Dup' }), /E_BOT_NAME_TAKEN/)
  assert.deepEqual(events, ['before:Dup', 'failed:Dup'])
})

test('host.mjs installs kickoff interceptor + early session/title policy binding and pins Chief before releasing Chief kickoff via update-bot', () => {
  const hostSrc = readFileSync(new URL('../runtime/host.mjs', import.meta.url), 'utf8')
  const interceptorIdx = hostSrc.indexOf('installBotKickoffInterceptor({')
  const pinChiefIdx = hostSrc.indexOf('const chiefTools=await pinBotTools(chief)')
  const updateChiefIdx = hostSrc.indexOf("await api('update-bot',{id:chief.id,model:chiefBootModel,instructions})")
  assert.ok(interceptorIdx > 0, 'host.mjs must install bot kickoff interceptor')
  assert.ok(pinChiefIdx > interceptorIdx, 'Chief policy pinning must happen after kickoff interceptor is registered')
  assert.ok(updateChiefIdx > pinChiefIdx, 'Chief update-bot (which releases DS-Bot held kickoff) must run AFTER pinBotTools(chief)')
  assert.ok(hostSrc.includes("event?.type!=='session/title'"), 'host.mjs must lock newly created Bot policies early on session/title')
  assert.ok(hostSrc.includes('memory:false,learning:false'), 'host.mjs must disable DS-Bot built-in memory & learning')
  assert.ok(hostSrc.includes('installBlockedSkillsFilter(ctx)'), 'host.mjs must filter blocked DS-Bot skills (goal-grill)')
  assert.ok(hostSrc.includes('installCompactionPromptSanitizer(ctx)'), 'host.mjs must sanitize compaction LLM prompts')
  assert.ok(hostSrc.includes('installBotRuntimeMessageFilter({'), 'host.mjs must install runtime message filter')
})

test('installBlockedSkillsFilter hides goal-grill while preserving office and user skills', async () => {
  assert.ok(BLOCKED_DS_BOT_SKILLS.has('goal-grill'))
  let invalidated = 0
  const rawSkills = [
    { name: 'goal-grill', description: 'Group goal grill' },
    { name: 'office', description: 'Office router' },
    { name: 'office-tools', description: 'Office CLI' },
    { name: 'custom-source', description: 'AnywhereAI custom source' },
  ]
  const skillsService = {
    snapshot: async () => ({ skills: rawSkills, complete: true }),
    list: async () => rawSkills,
    get: async (name: string) => rawSkills.find((s) => s.name === name),
    invalidateCache: () => { invalidated += 1 },
  }
  const ctx = { get: (k: string) => (k === 'skills' ? skillsService : undefined) }
  assert.equal(installBlockedSkillsFilter(ctx), true)
  assert.equal(invalidated, 1)
  // Idempotent second call does not double-wrap
  assert.equal(installBlockedSkillsFilter(ctx), true)
  assert.equal(invalidated, 1)

  const snap = await skillsService.snapshot()
  assert.deepEqual(snap.skills.map((s) => s.name), ['office', 'office-tools', 'custom-source'])
  const list = await skillsService.list()
  assert.deepEqual(list.map((s) => s.name), ['office', 'office-tools', 'custom-source'])
  assert.equal(await skillsService.get('goal-grill'), undefined)
  assert.equal((await skillsService.get('office'))?.name, 'office')
})

test('installBotRuntimeMessageFilter handles profile updates, strips duplicate clocks, and de-brands handoff/restart notices', async () => {
  let registered: any
  const discarded: Array<{ agentId: string; exchangeId?: string }> = []
  const ctx = {
    on: (event: string, fn: any) => {
      if (event === 'agent/pre-step') registered = fn
      return () => {}
    },
    emit: (event: string, payload: any) => {
      if (event === 'agent/inbox/discarded') discarded.push({ agentId: payload.agent.id, exchangeId: payload.message?.source?.exchangeId })
    },
  }
  installBotRuntimeMessageFilter({
    ctx,
    updateSourceKind: BOT_UPDATE_SOURCE_KIND,
    resolveUpdate: async ({ agent, rawText }: any) => {
      if (agent.id === 'internal-sync' || agent.id === 'mon-1') return { action: 'suppress' }
      return buildBotProfileUpdatePrompt('subordinate-bot', { botName: '文献助理', rawText })
    },
  })
  assert.ok(registered)

  // 1) Internal update sync or builtin worker update is suppressed with zero LLM turn
  const updateMsg = {
    role: 'user',
    content: [{ type: 'text', text: '[Your profile was updated — follow the latest version]\nYour instructions now read:\n新指令' }],
    source: { kind: 'bot', form: 'relay', role: 'update', exchangeId: 'ex-upd-1', senderName: 'You' },
  }
  assert.equal(isBotProfileUpdateMessage(updateMsg), true)
  let nextCalled = false
  const supRes = await registered(
    { agent: { id: 'internal-sync' }, messages: [updateMsg], signal: new AbortController().signal },
    async () => { nextCalled = true; return { kind: 'enter', messages: [updateMsg] } },
  )
  assert.equal(nextCalled, false)
  assert.deepEqual(supRes, { kind: 'enter', messages: [] })
  assert.deepEqual(discarded, [{ agentId: 'internal-sync', exchangeId: 'ex-upd-1' }])

  // 2) User-initiated profile update is rewritten into clean Chinese with anywhereKind tag
  const userUpdRes = await registered(
    { agent: { id: 'sub-1' }, messages: [updateMsg], signal: new AbortController().signal },
    async () => ({ kind: 'enter', messages: [updateMsg] }),
  )
  assert.equal(userUpdRes.messages.length, 1)
  assert.equal(userUpdRes.messages[0].source.role, 'update')
  assert.equal(userUpdRes.messages[0].source.exchangeId, 'ex-upd-1')
  assert.equal(userUpdRes.messages[0].source.anywhereKind, BOT_UPDATE_SOURCE_KIND)
  assert.ok(userUpdRes.messages[0].content[0].text.includes('「文献助理」'))
  assert.ok(userUpdRes.messages[0].content[0].text.includes('严禁向用户提问'))

  // 3) Duplicate clocks are stripped; handoff / pause / restart notices are de-branded while preserving anchors & peer body
  const handoffMsg = {
    role: 'user',
    content: [{
      type: 'text',
      text: '[Handoff · part 2]\nDS Bot moved your own chat with the user on to a fresh conversation, part 2.\nEverything earlier stays saved: read_own_chat searches every part, reads around [part 1 #42 · 10-08 14:22].',
    }],
    source: { kind: 'bot', form: 'relay', role: 'handoff', handoff: true, senderName: 'DS Bot' },
  }
  const resumedPeerMsg = {
    role: 'user',
    content: [{ type: 'text', text: '[Message from 文献助理 · DeepSeek Harness restarted while you were working on it]\n用户提到了 DS Bot 一词原文不动' }],
    source: { kind: 'bot', form: 'relay', role: 'request', resumed: true, senderName: '文献助理' },
  }
  const dshClock = { role: 'user', content: [{ type: 'text', text: 'Browser time zone for this request: unavailable.' }], source: { kind: 'time-context' } }
  const dsBotClock = { role: 'user', content: [{ type: 'text', text: 'Current time: 2026-12-04' }], source: { kind: 'ds-bot-time-context' } }
  const cleanRes = await registered(
    { agent: { id: 'chief-1' }, messages: [handoffMsg], signal: new AbortController().signal },
    async () => ({ kind: 'enter', messages: [handoffMsg, resumedPeerMsg, dshClock, dsBotClock] }),
  )
  assert.equal(cleanRes.messages.length, 2)
  assert.ok(cleanRes.messages[0].content[0].text.includes('AnywhereAI moved your own chat'))
  assert.ok(cleanRes.messages[0].content[0].text.includes('read_own_chat'))
  assert.ok(cleanRes.messages[0].content[0].text.includes('[part 1 #42 · 10-08 14:22]'))
  assert.ok(!cleanRes.messages[0].content[0].text.includes('DS Bot'))
  // Header de-branded, peer message body preserved untouched!
  assert.ok(cleanRes.messages[1].content[0].text.startsWith('[Message from 文献助理 · AnywhereAI restarted'))
  assert.ok(cleanRes.messages[1].content[0].text.includes('用户提到了 DS Bot 一词原文不动'))
})

test('installCompactionPromptSanitizer de-brands compaction LLM calls without recursion or altering headings', async () => {
  const listeners: Array<(opts: any, next: () => any) => any> = []
  const captured: any[] = []
  const ctx: any = {
    on: (event: string, fn: any) => {
      if (event === 'llm/stream') listeners.push(fn)
      return () => {}
    },
    get: (key: string) => key === 'llm'
      ? {
          stream: (opts: any) => {
            let idx = 0
            const run = (): any => {
              const fn = listeners[idx++]
              if (!fn) {
                captured.push(opts)
                return { ok: true }
              }
              return fn(opts, run)
            }
            return run()
          },
        }
      : undefined,
  }
  installCompactionPromptSanitizer(ctx)

  const llm = ctx.get('llm')
  // Compaction call gets de-branded while preserving English section headings and read_own_chat
  llm.stream({
    purpose: 'compaction',
    system: 'Context steward for DS Bot.',
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'earlier chat mentioning DS Bot' }] },
      {
        role: 'user',
        content: [{
          type: 'text',
          text: 'You are now writing a handoff note to yourself. This request comes from DS Bot, not from the user.\n\n## Goals\n## Where to look\nread_own_chat',
        }],
      },
    ],
  })
  // Non-compaction call passes through completely untouched
  llm.stream({
    purpose: 'turn',
    system: 'Normal system prompt',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'User asks about DS Bot' }] }],
  })

  assert.equal(captured.length, 2)
  assert.equal(captured[0].system, 'Context steward for AnywhereAI.')
  assert.equal(captured[0].messages[0].content[0].text, 'earlier chat mentioning DS Bot')
  const sanitizedPrompt = captured[0].messages[1].content[0].text
  assert.ok(sanitizedPrompt.includes('This request comes from AnywhereAI, not from the user.'))
  assert.ok(sanitizedPrompt.includes('## Goals'))
  assert.ok(sanitizedPrompt.includes('## Where to look'))
  assert.ok(sanitizedPrompt.includes('read_own_chat'))
  assert.ok(!sanitizedPrompt.includes('DS Bot'))
  assert.equal(captured[1].messages[0].content[0].text, 'User asks about DS Bot')
  assert.equal(sanitizeRuntimeBridgeText("read_group_chat shows the group's latest messages, and read_own_chat your own chat."), 'read_own_chat searches every part of your own chat.')
})

test('P1-6: installBotRuntimeMessageFilter absorbs silent [NO_REPLY] / [PASS] bot replies before waking Chief LLM', async () => {
  assert.equal(isSilentNoReplyText('[NO_REPLY]'), true)
  assert.equal(isSilentNoReplyText('  `[PASS]` \n'), true)
  assert.equal(isSilentNoReplyText('[NO_REPLY]根\n'), true)
  assert.equal(isSilentNoReplyText('[NO_REPLY] 还有别的事'), false)
  assert.equal(isSilentNoReplyText('[NO_REPLY]晚上好，今天进度如下'), false)

  const silentRelay = {
    id: 'm_silent_1',
    role: 'user',
    source: { kind: 'bot', form: 'relay', senderName: '文献助理' },
    content: [{ type: 'text', text: '[Reply from 文献助理]\n[NO_REPLY]' }],
  }
  const silentPass = {
    id: 'm_silent_2',
    role: 'user',
    source: { kind: 'bot', form: 'relay', senderName: '文献助理' },
    content: [{ type: 'text', text: '[Reply from 文献助理 · 12:30]\n[PASS]' }],
  }
  const substantiveRelay = {
    id: 'm_real_1',
    role: 'user',
    source: { kind: 'bot', form: 'relay', senderName: '文献助理' },
    content: [{ type: 'text', text: '[Reply from 文献助理]\n找到 3 篇关键论文' }],
  }
  const humanLiteral = {
    id: 'm_human_1',
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: '[Reply from test]\n[NO_REPLY]' }],
  }

  assert.equal(isSilentBotReplyMessage(silentRelay), true)
  assert.equal(isSilentBotReplyMessage(silentPass), true)
  assert.equal(isSilentBotReplyMessage(substantiveRelay), false)
  assert.equal(isSilentBotReplyMessage(humanLiteral), false, 'human messages must never be treated as silent bot replies')

  const discarded: Array<{ agentId: string; id: string }> = []
  let registered: ((ev: any, next: () => Promise<any>) => Promise<any>) | undefined
  const ctx: any = {
    on: (event: string, fn: any) => {
      if (event === 'agent/pre-step') registered = fn
      return () => {}
    },
    emit: (event: string, payload: any) => {
      if (event === 'agent/inbox/discarded') discarded.push({ agentId: payload?.agent?.id, id: payload?.message?.id })
    },
  }
  installBotRuntimeMessageFilter({ ctx })
  assert.ok(registered)

  // All-silent batch suppresses the turn completely (empty messages) and discards for resume
  const res1 = await registered!(
    { agent: { id: 'chief-1' }, messages: [silentRelay, silentPass], signal: new AbortController().signal },
    async () => ({ kind: 'enter', messages: [silentRelay, silentPass] }),
  )
  assert.deepEqual(res1, { kind: 'enter', messages: [] })
  assert.deepEqual(discarded, [
    { agentId: 'chief-1', id: 'm_silent_1' },
    { agentId: 'chief-1', id: 'm_silent_2' },
  ])

  // Mixed batch drops silent reply while keeping substantive peer message
  discarded.length = 0
  const res2 = await registered!(
    { agent: { id: 'chief-1' }, messages: [silentRelay, substantiveRelay], signal: new AbortController().signal },
    async () => ({ kind: 'enter', messages: [silentRelay, substantiveRelay] }),
  )
  assert.equal(res2.messages.length, 1)
  assert.equal(res2.messages[0].id, 'm_real_1')
  assert.deepEqual(discarded, [{ agentId: 'chief-1', id: 'm_silent_1' }])
})

test('reconcileBotModelRef migrates stale provider prefixes while preserving valid per-bot models', () => {
  const models = [{ id: 'deepseek-flash' }, { id: 'deepseek-v4-pro' }]
  // Already on the active provider -> no-op
  assert.equal(reconcileBotModelRef({ currentModel: 'deepseek-official/deepseek-flash', provider: 'deepseek-official', defaultModel: 'deepseek-flash', availableModels: models }), undefined)
  // Stale provider with model present in active catalog -> preserves per-bot choice
  assert.equal(reconcileBotModelRef({ currentModel: 'anywhere-user/deepseek-v4-pro', provider: 'deepseek-official', defaultModel: 'deepseek-flash', availableModels: models }), 'deepseek-official/deepseek-v4-pro')
  // Stale provider with model absent in active catalog -> falls back to defaultModel
  assert.equal(reconcileBotModelRef({ currentModel: 'anywhere-user/gpt-5', provider: 'deepseek-official', defaultModel: 'deepseek-flash', availableModels: models }), 'deepseek-official/deepseek-flash')
  // Missing model -> assigns defaultModel
  assert.equal(reconcileBotModelRef({ currentModel: '', provider: 'deepseek-official', defaultModel: 'deepseek-flash', availableModels: models }), 'deepseek-official/deepseek-flash')
  // Symmetric migration back to anywhere-user
  assert.equal(reconcileBotModelRef({ currentModel: 'deepseek-official/deepseek-flash', provider: 'anywhere-user', defaultModel: 'claude-sonnet-4-5', availableModels: [{ id: 'claude-sonnet-4-5' }] }), 'anywhere-user/claude-sonnet-4-5')
  // Active provider whose old model is no longer in availableModels migrates to defaultModel
  assert.equal(reconcileBotModelRef({ currentModel: 'anywhere-user/removed-model', provider: 'anywhere-user', defaultModel: 'claude-sonnet-4-5', availableModels: [{ id: 'claude-sonnet-4-5' }] }), 'anywhere-user/claude-sonnet-4-5')
})

test('extractBotDuty, resolveRuntimeModelCatalog, Chief restore in resolveOpenBot, and per-bot sync', async () => {
  assert.equal(extractBotDuty({ brief: '负责文献检索与综述', role: DEFAULT_BOT_ROLE }), '负责文献检索与综述')
  assert.equal(extractBotDuty({ role: DEFAULT_BOT_ROLE, instructions: '基础指令\n\n职责：跟踪实验进度\n\n备注' }), '跟踪实验进度')
  assert.equal(extractBotDuty({ role: DEFAULT_BOT_ROLE, brief: DEFAULT_BOT_ROLE }), undefined)

  // Live LLM catalog merges official models and real reasoning efforts (e.g. DeepSeek off/low/high/max)
  const llm = {
    listModels: async (prov: string) => prov === 'deepseek-official'
      ? [{ id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash' }, { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro' }]
      : [],
    resolveModelInfo: async (_prov: string, id: string) => ({
      id,
      name: id === 'deepseek-v4-pro' ? 'DeepSeek-V4-Pro' : 'DeepSeek-V4.1-Flash',
      context: { contextWindow: 1048576 },
      reasoning: {
        efforts: [{ id: 'off', name: 'Off' }, { id: 'low', name: 'Low' }, { id: 'high', name: 'High' }, { id: 'max', name: 'Max' }],
        defaultEffort: 'high',
      },
    }),
  }
  const cat = await resolveRuntimeModelCatalog({
    llm,
    provider: 'deepseek-official',
    discovered: { models: [{ id: 'deepseek-flash', name: 'deepseek-flash' }], source: 'static' },
    fallbackModel: 'deepseek-flash',
  })
  assert.equal(cat.source, 'runtime')
  assert.deepEqual(cat.models.map((m: any) => m.id), ['deepseek-flash', 'deepseek-v4-pro'])
  assert.deepEqual(cat.models[0].efforts.map((e: any) => e.id), ['off', 'low', 'high', 'max'])
  assert.equal(cat.models[0].defaultEffort, 'high')
  assert.equal(cat.models[0].contextWindow, 1048576)

  // resolveOpenBot applies persisted Chief model/effort even when needsState is false
  const updates: any[] = []
  const chief = { id: 'chief-bot', name: 'Chief', model: 'deepseek-official/deepseek-flash', effort: 'high' }
  const openedChief = await resolveOpenBot({
    api: async (ep: string, payload: any) => { updates.push({ ep, payload }); return {} },
    p: { model: 'deepseek-v4-pro', effort: 'max' },
    chief,
    role: 'chief',
    needsState: false,
    provider: 'deepseek-official',
    defaultModel: 'deepseek-flash',
  })
  assert.equal(openedChief.id, 'chief-bot')
  assert.deepEqual(updates, [{ ep: 'update-bot', payload: { id: 'chief-bot', model: 'deepseek-official/deepseek-v4-pro', effort: 'max' } }])

  // runBotAgentSync with updateAgent tracks independent role & model updates per Bot
  const agents: any[] = [{ id: 'chief', name: 'Anywhere', kind: 'super' }]
  const normalizeModel = (m?: string) => (m?.startsWith('deepseek-official/') ? m.slice('deepseek-official/'.length) : m)
  const runSync = (list: any[]) => runBotAgentSync({
    agents,
    bots: list,
    normalizeModel,
    addAgent: (spec: any) => ({ id: spec.id, name: spec.name, kind: 'server-bot', role: spec.role, model: normalizeModel(spec.model) }),
    updateAgent: (agent: any, change: any) => {
      agent.name = change.name
      if (change.role !== undefined) agent.role = change.role
      if (change.model !== undefined) agent.model = change.model
    },
  })
  assert.equal(runSync([{ id: 'bot-a', name: 'A', role: DEFAULT_BOT_ROLE, brief: '文献综述', model: 'deepseek-official/deepseek-flash' }]), true)
  assert.equal(agents[1].role, '文献综述')
  assert.equal(agents[1].model, 'deepseek-flash')
  assert.equal(runSync([{ id: 'bot-a', name: 'A', role: DEFAULT_BOT_ROLE, brief: '文献综述', model: 'deepseek-official/deepseek-flash' }]), false)
  assert.equal(runSync([{ id: 'bot-a', name: 'A', role: DEFAULT_BOT_ROLE, brief: '实验分析', model: 'deepseek-official/deepseek-v4-pro' }]), true)
  assert.equal(agents[1].role, '实验分析')
  assert.equal(agents[1].model, 'deepseek-v4-pro')
})





