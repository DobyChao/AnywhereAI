/**
 * Multi-Bot round, device node side (bot-feature contract §3): `node.bot.create` forwards to the runtime host, registers
 * the new agent, republishes the hello and returns the declaration from it. Real WebSocket (FakeHub) + fake adapters.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DeviceNode, type DeviceBotHost } from '../src/node.ts'
import { createDeviceManager } from '../src/manager.ts'
import { DraftEmitter } from '../src/adapters/emitter.ts'
import type { AgentAdapter, CatalogInfo, OpenOptions } from '../src/adapters/types.ts'
import { resolveLocations } from '../src/locations/resolve.ts'
import { fileTokenStore } from '../src/link/token-store.ts'
import { FakeHub, waitFor } from './helpers/fake-hub.ts'

const catalogInfo = (model: string): CatalogInfo => ({
  models: [{ id: model, name: model.toUpperCase(), efforts: ['low', 'high'], defaultEffort: 'low' }],
  model, source: 'runtime', canSwitch: true,
})

interface FakeAdapter { adapter: AgentAdapter; opens: OpenOptions[]; configureCalls: Array<{ sessionId: string; model?: string | null; effort?: string | null }>; catalogCalls: () => number }

function fakeAdapter(model: string): FakeAdapter {
  const opens: OpenOptions[] = []
  const configureCalls: Array<{ sessionId: string; model?: string | null; effort?: string | null }> = []
  let catalogCalls = 0
  const emitters = new Map<string, DraftEmitter>()
  const adapter: AgentAdapter = {
    kind: 'fake-bot',
    detect: async () => ({ found: true, signedIn: 'yes' }),
    listModels: async () => [],
    catalog: async () => { catalogCalls++; return catalogInfo(model) },
    capabilities: () => ({ fork: 'none', ask: ['digest'], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false }),
    dispose: async () => undefined,
    configure: async (o) => { configureCalls.push({ ...o }) },
    async open(o) {
      opens.push({ ...o })
      const emitter = new DraftEmitter(o.sessionId); emitters.set(o.sessionId, emitter)
      return {
        sessionId: o.sessionId, engineRef: () => 'engine-' + o.sessionId, whenEngineRef: async () => 'engine-' + o.sessionId,
        state: () => 'idle', canSteer: () => false, activeTasks: () => 0, pendingRequests: () => 0,
        onEvent: (cb) => emitter.onEvent(cb), prompt: async () => undefined, cancel: async () => undefined,
        answer: async () => false, close: async () => undefined,
      }
    },
  }
  return { adapter, opens, configureCalls, catalogCalls: () => catalogCalls }
}

async function setup(opts: { botHost?: boolean; nodeRevision?: number } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-bot-')))
  const homeDir = join(root, 'home'); mkdirSync(homeDir)
  const workspace = join(root, 'workspace'); mkdirSync(workspace)
  const hub = await FakeHub.start()
  if (opts.nodeRevision !== undefined) hub.nodeRevision = opts.nodeRevision
  const base = fakeAdapter('base-model')
  const created: Array<{ id: string; name: string; kind: string; model?: string; adapter: AgentAdapter; fake: FakeAdapter }> = []
  const forwarded: Array<Record<string, unknown>> = []
  const deleted: string[] = []
  let n = 0
  let forcedId: string | undefined
  const botHost: DeviceBotHost = {
    async delete(input) {
      deleted.push(input.agentId)
      return { deleted: true }
    },
    async create(input) {
      forwarded.push(input as unknown as Record<string, unknown>)
      n++
      const fake = fakeAdapter(input.model ?? 'bot-model')
      const id = forcedId ?? `bot-${String(n)}`
      const entry = { id, name: input.name, kind: 'server-bot', ...(input.model !== undefined ? { model: input.model } : {}), adapter: fake.adapter, fake }
      created.push(entry)
      return { agent: { id, name: input.name, kind: 'server-bot', ...(entry.model !== undefined ? { model: entry.model } : {}), adapter: fake.adapter } }
    },
  }
  const locations = resolveLocations({ homeDir, userDataDir: join(root, 'shell'), args: { home: join(root, 'data'), vault: join(root, 'vault'), workspace } })
  const node = new DeviceNode({
    hubUrl: hub.url, homeDir, stateDir: join(root, 'state'), locations,
    store: fileTokenStore(join(root, 'state', 'token')),
    device: { name: 'test', platform: 'linux', os: { name: 'test' }, app: { name: 'test', version: '0' } },
    agents: [{ id: 'base', name: 'Base', adapter: base.adapter }],
    ...(opts.botHost === false ? {} : { botHost }),
    backoff: { baseMs: 20, capMs: 100 },
  })
  hub.pairCodes.add('bot-code-1234')
  await node.link.pair('bot-code-1234')
  await node.start()
  await waitFor(() => hub.hellos.length > 0, 6000, 'hello')
  /** Make the NEXT host.create return `id` (simulates a runtime clash when an id is already live). */
  const forceNextId = (id: string): void => { forcedId = id }
  return { root, homeDir, workspace, hub, node, base, created, forwarded, deleted, botHost, forceNextId }
}

test('the node adopts the hub node-revision watermark so its next hello update is not dropped as stale', async () => {
  const { hub, node } = await setup({ nodeRevision: 9 })
  try {
    await hub.call('node.bot.create', { name: 'Watermark' })
    const update = hub.updates.at(-1) as { revision: number }
    assert.ok(update.revision > 9, 'hello update revision must outrank the hub watermark: ' + String(update.revision))
  } finally { await node.stop(); await hub.close() }
})

test('node without a bot host refuses node.bot.create with E_UNSUPPORTED_METHOD', async () => {
  const { hub, node } = await setup({ botHost: false })
  try {
    await assert.rejects(hub.call('node.bot.create', { name: 'No Host' }), (e: { code?: string }) => e.code === 'E_UNSUPPORTED_METHOD')
  } finally { await node.stop(); await hub.close() }
})

test('node.bot.create forwards the request, registers the agent, republishes hello and returns its declaration', async () => {
  const { hub, node, forwarded, created } = await setup()
  try {
    const r = await hub.call('node.bot.create', { name: 'Release Bot', role: 'ship releases', instructions: 'Always write a changelog.', model: 'claude-opus-4', effort: 'high', color: '#3b82f6' })
    assert.deepEqual(forwarded, [{ name: 'Release Bot', role: 'ship releases', instructions: 'Always write a changelog.', model: 'claude-opus-4', effort: 'high', color: '#3b82f6' }], 'every field is forwarded to the runtime host, nothing invented')
    assert.equal(r.agent.id, 'bot-1'); assert.equal(r.agent.kind, 'server-bot'); assert.equal(r.agent.name, 'Release Bot')
    assert.equal(r.agent.engine.runtime, 'fake-bot'); assert.equal(r.agent.engine.model, 'claude-opus-4', 'the declaration comes from the refreshed hello')
    assert.equal(r.agent.state, 'ready')
    // the refreshed hello was pushed to the hub before the create answered
    assert.ok((hub.updates.at(-1) as any).agents.some((a: any) => a.id === 'bot-1'), 'core.node.update carries the new agent')
    // a bot only sends the fields it was given (no undefined keys across the wire)
    const minimal = await hub.call('node.bot.create', { name: 'Minimal Bot' })
    assert.deepEqual(forwarded.at(-1), { name: 'Minimal Bot' })
    assert.equal(minimal.agent.name, 'Minimal Bot'); assert.equal(minimal.agent.kind, 'server-bot')
    assert.equal(created.length, 2)
  } finally { await node.stop(); await hub.close() }
})

test('node.bot.create rejects a second create that returns an id already in the registry (E_CONFLICT)', async () => {
  const { hub, node, forceNextId } = await setup()
  try {
    const first = await hub.call('node.bot.create', { name: 'Twin' })
    forceNextId(first.agent.id)
    await assert.rejects(hub.call('node.bot.create', { name: 'Twin again' }), (e: { code?: string }) => e.code === 'E_CONFLICT')
    const hello = (hub.updates.at(-1) as any)
    assert.equal(hello.agents.filter((a: any) => a.id === first.agent.id).length, 1, 'the live entry is not shadowed')
  } finally { await node.stop(); await hub.close() }
})

test('a new Bot is routable immediately: agent catalogue and session open/configure use its own adapter', async () => {
  const { hub, node, created, workspace } = await setup()
  try {
    const r = await hub.call('node.bot.create', { name: 'Routable', model: 'bot-model' })
    const bot = created[0]!
    const cat = await hub.call('node.agent.catalog', { agentId: r.agent.id })
    assert.deepEqual(cat.models.map((m: any) => m.id), ['bot-model'], 'catalog probes the BOT adapter, not the base one')
    assert.equal(bot.fake.catalogCalls() >= 1, true)
    const opened = await hub.call('node.session.open', { sessionId: 'BOT-S1', agentId: r.agent.id, mode: 'new', cwd: workspace, writes: false, permissionMode: 'read', title: 'Routable' })
    assert.equal(opened.session.agentId, r.agent.id); assert.equal(opened.session.writes, false); assert.equal(opened.session.permissionMode, 'read')
    assert.equal(bot.fake.opens.length, 1, 'the session was opened on the bot adapter')
    assert.equal(bot.fake.opens[0]!.mode, 'read', 'a Bot conversation is read-only on the device (no CLI write lease)')
    // model switch on the Bot's own conversation goes through its adapter.configure
    const cfg = await hub.call('node.session.configure', { sessionId: 'BOT-S1', model: 'bot-model-2', effort: 'high' })
    assert.equal(cfg.session.model, 'bot-model-2'); assert.equal(cfg.session.effort, 'high')
    assert.deepEqual(bot.fake.configureCalls, [{ sessionId: 'BOT-S1', model: 'bot-model-2', effort: 'high' }])
    assert.deepEqual((hub.updates.at(-1) as any).agents.map((a: any) => a.id), ['base', r.agent.id], 'the hello advertises the new Bot next to the base agent')
  } finally { await node.stop(); await hub.close() }
})



test('node.bot.delete removes the server-bot agent, republishes the hello and answers deleted', async () => {
  const { hub, node, deleted } = await setup()
  try {
    const created = await hub.call('node.bot.create', { name: 'Temporary Bot' })
    const helloBefore = (hub.updates.at(-1) as any)
    assert.ok(helloBefore.agents.some((a: any) => a.id === created.agent.id))
    const result = await hub.call('node.bot.delete', { agentId: created.agent.id })
    assert.deepEqual(result, { deleted: true })
    assert.deepEqual(deleted, [created.agent.id], 'the runtime host is asked to delete exactly that id')
    const helloAfter = (hub.updates.at(-1) as any)
    assert.ok(!helloAfter.agents.some((a: any) => a.id === created.agent.id), 'the declaration no longer lists the deleted Bot')
    assert.ok(helloAfter.revision > helloBefore.revision)
    // the id is now unroutable: deleting it again cannot find an agent
    await assert.rejects(hub.call('node.bot.delete', { agentId: created.agent.id }), (e: { code?: string }) => e.code === 'E_NOT_FOUND')
  } finally { await node.stop(); await hub.close() }
})

test('node without a bot host refuses node.bot.delete with E_UNSUPPORTED_METHOD', async () => {
  const { hub, node } = await setup({ botHost: false })
  try {
    await assert.rejects(hub.call('node.bot.delete', { agentId: 'bot-1' }), (e: { code?: string }) => e.code === 'E_UNSUPPORTED_METHOD')
  } finally { await node.stop(); await hub.close() }
})

test('createDeviceManager wires dynamic botHost, capabilities, onMcpSync, refreshAgents, and preserves structured bot errors', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-mgr-bot-')))
  const homeDir = join(root, 'home'); mkdirSync(homeDir)
  const userDataDir = join(root, 'shell'); mkdirSync(userDataDir)
  const hub = await FakeHub.start()
  const superFake = fakeAdapter('deepseek-chat')
  const currentAgents: Array<{ id: string; name: string; kind: string; model?: string; eagerResume?: boolean; adapter: AgentAdapter }> = [
    { id: 'dsh', name: 'Anywhere', kind: 'super', model: 'deepseek-chat', eagerResume: true, adapter: superFake.adapter },
  ]
  const mcpPayloads: unknown[] = []
  const deleted: string[] = []
  let localMode = true
  let failNextWith: Error | undefined
  let botSeq = 0

  const manager = createDeviceManager({
    userDataDir,
    homeDir,
    appVersion: '0.1.0-test',
    platform: process.platform,
    configuredAgents: () => currentAgents,
    capabilities: () => (localMode ? ['chief', 'dsh-host'] : []),
    onMcpSync: (payload) => { mcpPayloads.push(payload) },
    botHost: () => (!localMode ? undefined : {
      async create(input) {
        if (failNextWith) {
          const err = failNextWith
          failNextWith = undefined
          throw err
        }
        botSeq++
        const fake = fakeAdapter(input.model ?? 'deepseek-chat')
        return {
          agent: {
            id: `local-bot-${String(botSeq)}`,
            name: input.name,
            kind: 'server-bot',
            model: input.model ?? 'deepseek-chat',
            eagerResume: true,
            adapter: fake.adapter,
          },
        }
      },
      async delete(input) {
        deleted.push(input.agentId)
        return { deleted: true }
      },
    }),
  })

  try {
    hub.pairCodes.add('mgr-bot-code-1')
    await manager.pair({ code: 'mgr-bot-code-1', hubUrl: hub.url })
    await manager.start()
    await waitFor(() => hub.hellos.length > 0, 6000, 'manager hello')

    const hello = (hub.hellos.at(-1) as { node: { meta?: { capabilities?: string[] }; agents: Array<{ id: string; kind: string }> } }).node
    assert.ok(hello.meta?.capabilities?.includes('chief'), 'local mode manager must advertise chief capability')
    assert.ok(hello.agents.some((a) => a.id === 'dsh' && a.kind === 'super'))

    // Project Bot creation via node.bot.create succeeds on DeviceManager
    const created = await hub.call('node.bot.create', {
      name: 'Demo 管家',
      role: '项目管家',
      projectMeta: {
        projectId: 'prj_local_1',
        name: 'Demo',
        slug: 'demo',
        deviceId: 'dev_local',
        rootPath: homeDir,
        docPath: 'projects/demo',
        autonomyMode: 'auto_low_risk',
      },
    })
    assert.equal(created.agent.id, 'local-bot-1')
    assert.equal(created.agent.kind, 'server-bot')
    assert.equal(currentAgents.find((a) => a.id === 'local-bot-1')?.eagerResume, true, 'eagerResume must be preserved')

    // Plain Error with platform code/details from a CJS botHost is converted cleanly into ProtocolError
    failNextWith = Object.assign(new Error('E_BOT_NAME_TAKEN'), { code: 'E_CONFLICT', details: { reason: 'bot_name_taken' } })
    await assert.rejects(
      hub.call('node.bot.create', { name: 'Demo 管家' }),
      (e: { code?: string; details?: { reason?: string } }) => e.code === 'E_CONFLICT' && e.details?.reason === 'bot_name_taken',
    )

    failNextWith = Object.assign(new Error('host exited'), { code: 'E_CHIEF_HOST_EXIT' })
    await assert.rejects(
      hub.call('node.bot.create', { name: 'After Exit' }),
      (e: { code?: string }) => e.code === 'E_AGENT_UNAVAILABLE',
    )

    // MCP sync reaches the external onMcpSync hook and caches latest payload
    const syncRes = await hub.call('node.mcp.sync', {
      revision: 'local-1',
      agents: { dsh: [], 'local-bot-1': [] },
    })
    assert.equal(syncRes.applied, true)
    assert.equal(mcpPayloads.length, 1)
    assert.equal(manager.getLatestMcpSync()?.revision, 'local-1')

    // refreshAgents pushes an updated hello when runtime-state updates currentAgents
    currentAgents.find((a) => a.id === 'local-bot-1')!.name = 'Demo 管家 v2'
    await manager.refreshAgents()
    assert.equal((hub.updates.at(-1) as any).agents.find((a: any) => a.id === 'local-bot-1')?.name, 'Demo 管家 v2')

    // node.bot.delete forwards to botHost.delete and removes the agent
    const delRes = await hub.call('node.bot.delete', { agentId: 'local-bot-1' })
    assert.deepEqual(delRes, { deleted: true })
    assert.deepEqual(deleted, ['local-bot-1'])

    // Switching to remote mode (botHost thunk returns undefined) rebuilds DeviceNode without botHost
    localMode = false
    await manager.stop()
    const hellosBefore = hub.hellos.length
    await manager.start()
    await waitFor(() => hub.hellos.length > hellosBefore, 6000, 'remote mode hello')
    const remoteHello = (hub.hellos.at(-1) as { node: { meta?: { capabilities?: string[] } } }).node
    assert.ok(!remoteHello.meta?.capabilities?.includes('chief'), 'remote mode must not advertise chief capability')
    await assert.rejects(
      hub.call('node.bot.create', { name: 'Remote Refused' }),
      (e: { code?: string }) => e.code === 'E_UNSUPPORTED_METHOD',
    )
  } finally {
    await manager.stop()
    await hub.close()
  }
})

test('node.bot.create, node.bot.delete, and refreshAgents update declarations incrementally without re-probing existing local CLI agents', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-bot-inc-')))
  const homeDir = join(root, 'home'); mkdirSync(homeDir)
  const workspace = join(root, 'workspace'); mkdirSync(workspace)
  const hub = await FakeHub.start()

  let cliDetectCalls = 0
  let cliProbeCapCalls = 0
  let cliCatalogCalls = 0
  const slowCliAdapter: AgentAdapter = {
    kind: 'codex',
    async detect() {
      cliDetectCalls++
      if (cliDetectCalls > 1) throw new Error('unexpected re-detect of existing CLI agent during bot create/delete')
      return { found: true, signedIn: 'yes', version: '0.1.0' }
    },
    async probeCapabilities() {
      cliProbeCapCalls++
      if (cliProbeCapCalls > 1) throw new Error('unexpected re-probeCapabilities of existing CLI agent')
    },
    async listModels() { return [] },
    async catalog() {
      cliCatalogCalls++
      if (cliCatalogCalls > 1) throw new Error('unexpected re-catalog of existing CLI agent during bot create/delete')
      return catalogInfo('gpt-5')
    },
    capabilities: () => ({ fork: 'native', ask: ['fork'], steer: true, queue: { supported: true, durable: false }, withdraw: false, discover: true }),
    dispose: async () => undefined,
    open: async () => { throw new Error('not opened in test') },
  }

  const superFake = fakeAdapter('deepseek-chat')
  let seq = 0
  const botHost: DeviceBotHost = {
    async create(input) {
      seq++
      const f = fakeAdapter(input.model ?? 'deepseek-chat')
      return { agent: { id: `bot-inc-${seq}`, name: input.name, kind: 'server-bot', model: input.model ?? 'deepseek-chat', eagerResume: true, adapter: f.adapter } }
    },
    async delete() { return { deleted: true } },
  }

  const locations = resolveLocations({ homeDir, userDataDir: join(root, 'shell'), args: { home: join(root, 'data'), vault: join(root, 'vault'), workspace } })
  const node = new DeviceNode({
    hubUrl: hub.url, homeDir, stateDir: join(root, 'state'), locations,
    store: fileTokenStore(join(root, 'state', 'token')),
    device: { name: 'local-mac', platform: 'macos', os: { name: 'darwin' }, app: { name: 'AnywhereAI', version: '0.1.0' } },
    agents: [
      { id: 'dsh', name: 'Anywhere', kind: 'super', model: 'deepseek-chat', eagerResume: true, adapter: superFake.adapter },
      { id: 'codex', name: 'Codex', adapter: slowCliAdapter },
    ],
    botHost,
    backoff: { baseMs: 20, capMs: 100 },
  })

  try {
    hub.pairCodes.add('inc-code-1234')
    await node.link.pair('inc-code-1234')
    await node.start()
    await waitFor(() => hub.hellos.length > 0, 6000, 'initial hello')
    assert.equal(cliDetectCalls, 1)
    assert.equal(cliProbeCapCalls, 1)
    assert.equal(cliCatalogCalls, 1)

    // Create bot: must ONLY probe the new bot, NEVER re-probe existing local CLI agent (even if cache expired)
    const created = await hub.call('node.bot.create', { name: 'Project Keeper' })
    assert.equal(created.agent.id, 'bot-inc-1')
    assert.equal(cliDetectCalls, 1, 'node.bot.create must not re-detect existing CLI agents')
    assert.equal(cliProbeCapCalls, 1, 'node.bot.create must not re-probe capabilities of existing CLI agents')
    assert.equal(cliCatalogCalls, 1, 'node.bot.create must not re-probe catalog of existing CLI agents')
    assert.deepEqual((hub.updates.at(-1) as any).agents.map((a: any) => a.id), ['dsh', 'codex', 'bot-inc-1'])

    // Delete bot: must drop deleted bot without re-probing existing CLI agents
    const del = await hub.call('node.bot.delete', { agentId: 'bot-inc-1' })
    assert.deepEqual(del, { deleted: true })
    assert.equal(cliDetectCalls, 1, 'node.bot.delete must not re-detect existing CLI agents')
    assert.equal(cliProbeCapCalls, 1, 'node.bot.delete must not re-probe capabilities of existing CLI agents')
    assert.equal(cliCatalogCalls, 1, 'node.bot.delete must not re-probe catalog of existing CLI agents')
    assert.deepEqual((hub.updates.at(-1) as any).agents.map((a: any) => a.id), ['dsh', 'codex'])
  } finally {
    await node.stop()
    await hub.close()
  }
})

test('same-device return to a built-in Bot drops isolated executor settings and workspace', async () => {
  const { root, hub, node, created, workspace } = await setup()
  const sessionId = randomUUID()
  const botId = randomUUID()
  try {
    await hub.call('node.session.open', {
      sessionId, agentId: 'base', mode: 'new', writes: false, model: 'external-model', effort: 'high',
      botRuntime: {
        botId, botKind: 'project', executorEngine: 'antigravity', botToken: randomUUID(),
        mcpPath: '/api/v1/mcp', memoryMcpPath: '/api/v1/bots/' + botId + '/mcp',
        expectedTools: [], expectedMemoryTools: [], isolated: true, strictMcp: true,
      },
    })
    const { agent } = await hub.call('node.bot.create', { name: 'Keeper' })
    await hub.call('node.session.open', {
      sessionId, agentId: agent.id, mode: 'resume', engineRef: agent.id, writes: false,
    })
    const opened = created[0]!.fake.opens[0]!
    assert.equal(opened.sessionId, sessionId)
    assert.equal(opened.engineRef, agent.id)
    assert.equal(opened.botRuntime, undefined)
    assert.equal(opened.model, undefined)
    assert.equal(opened.effort, undefined)
    assert.equal(opened.cwd, workspace)
  } finally {
    await node.stop()
    await hub.close()
    rmSync(root, { recursive: true, force: true })
  }
})
