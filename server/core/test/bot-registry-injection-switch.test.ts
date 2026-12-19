/**
 * Comprehensive integration & adversarial verification suite for Batch 2:
 *   1. Server Bot Registry as Single Source of Truth + default `'server'` execution mode + dual-run mirror
 *      compatibility + offline-laptop server execution continuity.
 *   2. Unified Capability Injection Layer (incremental KV-cache-safe deltas, compaction reset, role-scoped
 *      tool surface, receipt & drift detection including unauthorized extra tools) + external runtime reuse
 *      via standalone `BotRuntimeClient` + diskless Bot Memory & Docs APIs + full Batch 1 security coexistence.
 *   3. Verifiable Capability Parity across server (`dsh-builtin`) vs local (`dsh-builtin`, MCP-capable `local-cli`)
 *      modes, explicit refusal of incapable executors (`422 E_CAPABILITY_UNSUPPORTED`), and explicit degradation
 *      tagging (`409 E_CAPABILITY_DEGRADED` unless `allowDegraded: true`).
 *   4. Lossless Mode Switching (`server -> local -> server`, plus offline target queue durability & auto-replay):
 *      preserves `ses_*` ID, `session_events` & `last_seq`, turn counts, memory, open inbox cards (`acceptances`),
 *      pending wakes (`chief_wakes`), and queued inputs (including edited queued text), while injecting a
 *      post-rebind `handoff` context envelope and verifying the local executor's `injectionAck`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeEnv, TestDevice, nodeHello, ev, waitFor, type Env } from './helpers.ts'
import { BotRuntimeClient, BotRuntimeHttpError, buildNodeInjectionAck, formatContextEnvelope } from '../../../node/src/bot-runtime-client.ts'
import { SessionQueue, effectiveQueueText } from '../../../node/src/queue.ts'

const decl = (id: string, kind: string, name?: string, extra: Record<string, unknown> = {}) => ({
  ...(nodeHello().agents[0] as Record<string, unknown>),
  id,
  kind,
  ...(name ? { name } : {}),
  ...extra,
})

const serverBotDecl = (id: string, name: string, role?: string) => ({
  ...decl(id, 'server-bot', name, {
    ...(role ? { role } : {}),
    engine: { runtime: 'dsh', model: 'claude-opus-4' },
    capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false, unifiedWakes: true }, withdraw: true, discover: false, mcpServers: true },
  }),
})

async function pairChiefAgentToken(env: Env, name = 'chief-agent'): Promise<string> {
  const code = await env.auth.createPairingCode({ kind: 'admin' }, { role: 'client', agent: true })
  const paired = await env.auth.pair({
    protocolVersions: ['1.0'],
    pairingCode: code.pairingCode,
    device: { id: `agent-${name}`, name, platform: 'linux', os: { name: 'linux' }, app: { name: 'test', version: '0' } },
    client: { kind: 'node', version: '0' },
  }, '127.0.0.1')
  return paired.deviceToken
}

async function setupServerBotHost(env: Env, name = 'cloud-server-host') {
  const pair = await env.pairDevice(name)
  const device = new TestDevice(env, pair.token, name)
  device.meta = { capabilities: ['chief', 'dsh-host', 'server-bot-host'] }
  device.agents = [
    decl('chief', 'super', 'Anywhere', {
      engine: { runtime: 'dsh', model: 'claude-opus-4' },
      capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false, unifiedWakes: true }, withdraw: true, discover: false, mcpServers: true },
    }),
  ]
  let seq = 0
  const sessions = new Map<string, Record<string, unknown>>()
  const sends: any[] = []
  const busySessions = new Set<string>()
  const queues = new Map<string, Array<{ inputId: string; text: string; clientMessageId?: string }>>()

  device.handlers.set('node.bot.create', (p: any) => {
    seq += 1
    const id = `bot_srv_${seq}`
    const a = serverBotDecl(id, p.name, p.role)
    device.agents = [...(device.agents ?? []), a]
    return { agent: a }
  })
  device.handlers.set('node.bot.delete', (p: any) => {
    device.agents = (device.agents ?? []).filter((a: any) => a.id !== p.agentId)
    return { deleted: true }
  })
  device.handlers.set('node.session.archive', () => ({ archived: true }))
  device.handlers.set('node.session.open', (p: any) => {
    const meta = {
      id: p.sessionId,
      agentId: p.agentId,
      title: p.title ?? '',
      state: 'idle',
      startedBy: p.startedBy ?? 'you',
      writes: p.writes ?? true,
      engineRef: `dsh_eng_${p.sessionId}`,
      ...(p.cwd ? { cwd: p.cwd } : {}),
    }
    sessions.set(p.sessionId, meta)
    return { session: meta, engineRef: meta.engineRef }
  })
  device.handlers.set('node.session.list', (p: any) => ({
    sessions: [...sessions.values()].filter((s) => s['agentId'] === p.agentId),
  }))
  device.handlers.set('node.session.send', (p: any) => {
    sends.push(p)
    if (busySessions.has(p.sessionId) || p.when === 'after_turn' || p.when === 'when_idle') {
      const q = queues.get(p.sessionId) ?? []
      q.push({ inputId: p.inputId, text: p.text, clientMessageId: p.clientMessageId })
      queues.set(p.sessionId, q)
      void device.rpc('core.session.queue', {
        sessionId: p.sessionId,
        queue: {
          sessionId: p.sessionId,
          revision: q.length,
          items: q.map((item, idx) => ({
            inputId: item.inputId,
            ...(item.clientMessageId ? { clientMessageId: item.clientMessageId } : {}),
            status: 'queued',
            position: idx,
            when: 'after_turn',
            preview: item.text.slice(0, 80),
            enqueuedAt: Date.now(),
          })),
        },
      }).catch(() => undefined)
      return { sessionId: p.sessionId, inputId: p.inputId, landed: 'queue', queued: true, mode: 'queue' }
    }
    return { sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false }
  })
  device.handlers.set('node.session.queue_edit', (p: any) => {
    const q = queues.get(p.sessionId) ?? []
    const item = q.find((i) => i.inputId === p.inputId)
    if (!item) return { updated: false, code: 'not_queued' }
    item.text = p.text
    const snapshot = {
      sessionId: p.sessionId,
      revision: q.length + 10,
      items: q.map((entry, idx) => ({
        inputId: entry.inputId,
        ...(entry.clientMessageId ? { clientMessageId: entry.clientMessageId } : {}),
        status: 'queued',
        position: idx,
        when: 'after_turn',
        preview: entry.text.slice(0, 80),
        enqueuedAt: Date.now(),
      })),
    }
    return { updated: true, queue: snapshot }
  })
  device.handlers.set('node.lease.acquire', (p: any) => ({
    lease: { leaseId: 'lease_' + p.sessionId, deviceId: pair.deviceId, cwd: p.cwd, sessionId: p.sessionId, acquiredAt: Date.now() },
  }))
  device.handlers.set('node.lease.release', () => ({ released: true }))
  await device.connect()
  return { device, deviceId: pair.deviceId, sessions, sends, busySessions, queues }
}

async function setupLaptopDevice(
  env: Env,
  name = 'macbook-local',
  opts: { withLocalDsh?: boolean; withMcpCli?: boolean; withBareCli?: boolean } = { withMcpCli: true, withBareCli: true },
) {
  const pair = await env.pairDevice(name)
  const device = new TestDevice(env, pair.token, name)
  const caps: string[] = []
  const agents: any[] = []
  if (opts.withLocalDsh) {
    caps.push('chief', 'dsh-host', 'local-bot-host')
    agents.push(
      decl('chief', 'super', 'Anywhere', {
        engine: { runtime: 'dsh', model: 'claude-opus-4' },
        capabilities: { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false, mcpServers: true },
      }),
    )
  }
  if (opts.withMcpCli) {
    agents.push(
      decl('claude-mcp', 'cli', 'Claude Code (MCP)', {
        engine: { runtime: 'claude', model: 'claude-sonnet-4' },
        capabilities: { fork: 'native', ask: ['fork', 'digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: true, mcpServers: true },
      }),
    )
  }
  if (opts.withBareCli) {
    agents.push(
      decl('bare-cli', 'cli', 'Bare Local CLI', {
        engine: { runtime: 'codex', model: 'o3' },
        capabilities: { fork: 'none', ask: ['digest'], steer: false, queue: { supported: true, durable: false }, withdraw: true, discover: false, mcpServers: false },
      }),
    )
  }
  if (caps.length > 0) device.meta = { capabilities: caps }
  device.agents = agents

  const sessions = new Map<string, Record<string, unknown>>()
  const sends: Array<{ params: any; effectivePrompt: string }> = []
  device.handlers.set('node.session.open', (p: any) => {
    const meta = {
      id: p.sessionId,
      agentId: p.agentId,
      title: p.title ?? '',
      state: 'idle',
      startedBy: p.startedBy ?? 'you',
      writes: p.writes ?? true,
      engineRef: `local_eng_${p.agentId}_${p.sessionId}`,
      ...(p.cwd ? { cwd: p.cwd } : {}),
    }
    sessions.set(p.sessionId, meta)
    return { session: meta, engineRef: meta.engineRef }
  })
  device.handlers.set('node.session.list', (p: any) => ({
    sessions: [...sessions.values()].filter((s) => s['agentId'] === p.agentId),
  }))
  device.handlers.set('node.session.send', (p: any) => {
    const targetAgent = (device.agents ?? []).find((a: any) => a.id === (sessions.get(p.sessionId)?.['agentId'] ?? 'claude-mcp')) as any
    const mcpSupported = targetAgent?.capabilities?.mcpServers === true
    const prefix = p.contextEnvelope ? formatContextEnvelope(p.contextEnvelope) : ''
    const effectivePrompt = effectiveQueueText({ text: p.text, ...(prefix ? { contextPrefix: prefix } : {}) })
    sends.push({ params: p, effectivePrompt })
    const injectionAck = p.contextEnvelope
      ? buildNodeInjectionAck(p.contextEnvelope, { mcpServersSupported: mcpSupported })
      : undefined
    return {
      sessionId: p.sessionId,
      inputId: p.inputId,
      landed: 'prompt',
      queued: false,
      ...(injectionAck ? { injectionAck } : {}),
    }
  })
  device.handlers.set('node.lease.acquire', (p: any) => ({
    lease: { leaseId: 'lease_' + p.sessionId, deviceId: pair.deviceId, cwd: p.cwd, sessionId: p.sessionId, acquiredAt: Date.now() },
  }))
  device.handlers.set('node.lease.release', () => ({ released: true }))
  await device.connect()
  return { device, deviceId: pair.deviceId, sessions, sends }
}

test('Batch 2.1: Server Bot Registry is SSOT, defaults to server execution mode, mirrors legacy hello without resurrecting deleted bots, and runs while laptop is offline', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aa-b2-reg-'))
  const env = await makeEnv({ AA_VAULT: join(root, 'vault'), AA_DATA_DIR: join(root, 'data') })
  const serverHost = await setupServerBotHost(env)
  const laptop = await setupLaptopDevice(env, 'laptop-offline-test', { withMcpCli: true, withBareCli: false })

  try {
    const chiefTok = await pairChiefAgentToken(env, 'b2-chief')

    // 1. Default execution mode on Core is 'server'; Chief is seeded as server/dsh-builtin.
    const hosting = await env.http('GET', '/api/v1/bots/hosting')
    assert.equal(hosting.status, 200)
    assert.equal(hosting.body.defaultExecutionMode, 'server')
    assert.equal(hosting.body.hosts.server.length, 1)
    assert.equal(hosting.body.hosts.server[0].deviceId, serverHost.deviceId)

    const chiefReg = await env.http('GET', '/api/v1/bots/chief')
    assert.equal(chiefReg.status, 200)
    assert.equal(chiefReg.body.bot.executionMode, 'server')
    assert.equal(chiefReg.body.bot.executorKind, 'dsh-builtin')
    assert.equal(chiefReg.body.bot.memoryPath, 'bots/chief/memory')

    // 2. Create a Bot through /api/v1/bots -> lands on server host and persisted in server Bot Registry.
    const createRes = await env.http('POST', '/api/v1/bots', {
      body: { name: '全天候研究员', role: '自动追踪论文与汇报' },
    })
    assert.equal(createRes.status, 201, JSON.stringify(createRes.body))
    const botId = createRes.body.agent.id as string

    const botDetail = await env.http('GET', `/api/v1/bots/${encodeURIComponent(botId)}`)
    assert.equal(botDetail.status, 200)
    assert.equal(botDetail.body.bot.executionMode, 'server')
    assert.equal(botDetail.body.bot.hostDeviceId, serverHost.deviceId)
    assert.equal(botDetail.body.bot.memoryPath, `bots/${botId}/memory`)
    assert.equal(botDetail.body.bot.reportsTo, 'chief')

    // Chief host can fetch canonical registry export via /api/v1/chief/bot-registry
    const hostExport = await env.http('GET', '/api/v1/chief/bot-registry', { token: chiefTok })
    assert.equal(hostExport.status, 200)
    assert.equal(hostExport.body.defaultExecutionMode, 'server')
    const exportedBot = hostExport.body.bots.find((b: any) => b.id === botId)
    assert.ok(exportedBot, 'created bot appears in chief host registry export')
    assert.equal(exportedBot.executionMode, 'server')

    // Provision independent token for the server bot (Batch 1 Gate 1 preserved)
    const prov = await env.http('POST', '/api/v1/chief/custom-bot', {
      token: chiefTok,
      body: { agentId: botId, botKind: 'custom' },
    })
    assert.equal(prov.status, 200)
    const botToken = prov.body.token as string
    const botClient = new BotRuntimeClient({ hubUrl: env.base, botId, token: botToken })

    // 3. Simulate laptop going completely OFFLINE (lid closed / app exited)
    laptop.device.close()
    await waitFor(() => !env.hub.isOnline(laptop.deviceId))

    // Server-mode Bot STILL receives work, inspects sessions, reads/writes memory disklessly, issues inbox cards, and receives wakes!
    const openRes = await env.http('POST', '/api/v1/sessions', {
      body: { deviceId: serverHost.deviceId, agentId: botId, title: 'Offline-Laptop Work Session' },
    })
    assert.equal(openRes.status, 201, JSON.stringify(openRes.body))
    const sesId = openRes.body.session.id as string

    const sendRes = await env.http('POST', `/api/v1/sessions/${encodeURIComponent(sesId)}/messages`, {
      body: { text: '在笔记本离线期间继续调研并输出验收卡', when: 'now', clientMessageId: 'cm-offline-1' },
    })
    assert.equal(sendRes.status, 202, JSON.stringify(sendRes.body))
    assert.equal(sendRes.body.landed, 'prompt')

    // Read bots/AGENTS.md guide first (diskless commit enforces the same 5-layer guide receipt check!)
    const g1 = await botClient.readDoc('bots/AGENTS.md', sesId)
    assert.ok(g1.guideReceipt?.hash, 'reading bots/AGENTS.md records guide receipt')
    // Diskless memory write + read with ETag while laptop is offline
    const memWrite = await botClient.writeMemory({
      sessionId: sesId,
      body: '---\ntype: note\ncreated: 2026-12-07\n---\n# 全天候研究员 记忆\n\n- 已在笔记本离线状态下完成第一轮调研。\n',
      description: 'offline-laptop server memory update',
    })
    assert.equal(memWrite.ok, true, JSON.stringify(memWrite))

    const memRead1 = await botClient.readMemory()
    assert.equal(memRead1.status, 'ok')
    assert.ok(memRead1.etag)
    assert.match(memRead1.ownMemory?.body ?? '', /笔记本离线状态/)
    const memRead2 = await botClient.readMemory(memRead1.etag)
    assert.equal(memRead2.status, 'not_modified')

    // Issue inbox review card via Bot's own MCP token while laptop is offline
    const cardCall = await botClient.mcpCallTool<{ acceptance?: { id: string } }>('review_request', {
      title: '离线期间完成的调研报告',
      summary: '请在上线后审阅论文调研结论。',
      sessionId: sesId,
    })
    assert.notEqual(cardCall.isError, true, JSON.stringify(cardCall.raw))
    const inboxCards = await env.http('GET', '/api/v1/acceptances?status=pending')
    assert.equal(inboxCards.status, 200)
    assert.ok(
      inboxCards.body.acceptances.some((a: any) => a.title === '离线期间完成的调研报告'),
      'inbox card created while laptop offline',
    )

    // Enqueue a wake targeting this Bot while laptop is offline -> dispatcher routes to server host
    await env.core.chief.wakes.enqueue({
      kind: 'turn_done',
      targetAgentId: botId,
      text: '上游实验完成，请汇总',
      dedupeKey: `offline-wake-${botId}`,
    })
    env.core.chief.wakeDispatcher.kick()
    await env.core.chief.wakeDispatcher.idle()
    await waitFor(() => serverHost.sends.some((s) => String(s.text ?? '').includes('上游实验完成')))

    // 4. Dual-run mirror safety: deleting a Bot marks it deleted and a stale legacy node.hello must NOT resurrect it.
    const delRes = await env.http('DELETE', `/api/v1/bots/${encodeURIComponent(botId)}`)
    assert.equal(delRes.status, 200)

    // Revoked immediately (Batch 1 Gate 1): Bot token must get 401 across injection, memory, docs, and MCP
    await assert.rejects(() => botClient.prepareInjection({ sessionId: sesId }), (e: any) => e instanceof BotRuntimeHttpError && e.status === 401)
    await assert.rejects(() => botClient.readMemory(), (e: any) => e instanceof BotRuntimeHttpError && e.status === 401)
    await assert.rejects(() => botClient.mcpListTools(), (e: any) => e instanceof BotRuntimeHttpError && e.status === 401)

    // Replay a stale legacy node.hello containing the deleted bot -> must NOT resurrect it!
    assert.ok(env.hub.botRegistry)
    await env.hub.botRegistry.mirrorFromNodeHello(serverHost.deviceId, {
      ...nodeHello('cloud-server-host', 99),
      agents: [...(serverHost.device.agents ?? []), serverBotDecl(botId, 'Ghost Resurrected')] as any,
    })
    const afterMirror = await env.hub.botRegistry.getBot(botId)
    assert.equal(afterMirror?.status, 'deleted', 'stale legacy node.hello must never resurrect a deleted bot')
  } finally {
    serverHost.device.close()
    await env.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('Batch 2.2: Unified capability injection layer (incremental deltas, compaction reset, receipt & drift detection), external executor reuse, and Batch 1 security coexistence', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aa-b2-inj-'))
  const env = await makeEnv({ AA_VAULT: join(root, 'vault'), AA_DATA_DIR: join(root, 'data') })
  const serverHost = await setupServerBotHost(env)

  try {
    const chiefTok = await pairChiefAgentToken(env, 'b2-inj-chief')

    // Seed Vault docs: root AGENTS.md, bots/AGENTS.md, bots/org.md, and a sealed secret doc
    const seedRes = await env.http('POST', '/api/v1/docs/commit', {
      body: {
        session: 'human-seed',
        lang: 'zh',
        description: 'seed vault for batch 2 injection & security tests',
        writes: [
          { path: 'AGENTS.md', body: '---\ntype: guide\ncreated: 2026-12-07\n---\n# Root Guide\n\nFollow rules.\n' },
          { path: 'bots/AGENTS.md', body: '---\ntype: guide\ncreated: 2026-12-07\n---\n# Bots Guide\n\nOnly touch your own folder.\n' },
          { path: 'bots/org', body: '---\ntype: note\ncreated: 2026-12-07\n---\n# 组织关系\n\n- Chief -> ext_researcher\n' },
          { path: 'sealed/private-diary', body: '---\ntype: note\ncreated: 2026-12-07\n---\n# Secret\n\nTOP-SECRET-CANARY-TOKEN\n' },
        ],
        deletes: [],
      },
    })
    assert.equal(seedRes.status, 200, JSON.stringify(seedRes.body))

    // Register an external headless Bot directly in the Server Bot Registry (no DSH host involved at all!)
    const regRes = await env.http('POST', '/api/v1/bots/registry', {
      body: {
        id: 'ext_researcher',
        kind: 'external',
        name: 'External MCP Researcher',
        role: '外部独立执行器研究 Bot',
        executionMode: 'server',
        executorKind: 'external-mcp',
        declaredCapabilities: {
          mcpClient: true,
          serverDocsApi: true,
          localVaultMirror: false,
          preTurnHook: 'prompt_envelope',
          wakeTransport: 'wake_poll',
          noReplySuppression: 'prompt_only',
          interactiveAsk: 'inbox_card',
          offlineCapable: false,
        },
      },
    })
    assert.equal(regRes.status, 201, JSON.stringify(regRes.body))
    assert.equal(regRes.body.bot.executionMode, 'server')
    assert.equal(regRes.body.bot.capabilityStatus, 'degraded') // wake_poll is explicitly marked degraded!

    // Issue independent revocable token for the external bot
    const prov = await env.http('POST', '/api/v1/chief/custom-bot', {
      token: chiefTok,
      body: { agentId: 'ext_researcher', botKind: 'external' },
    })
    assert.equal(prov.status, 200)
    const extToken = prov.body.token as string
    const extClient = new BotRuntimeClient({ hubUrl: env.base, botId: 'ext_researcher', token: extToken })

    // 1. Turn 1 prepare: must inject time, memory/conventions, contract.changed=true, and exact 11-tool custom/external surface
    const b1 = await extClient.prepareInjection({ turn: 1 })
    assert.equal(b1.botId, 'ext_researcher')
    assert.equal(b1.contract.changed, true)
    assert.ok(b1.contextDeltas.some((d) => d.kind === 'time'))
    assert.ok(b1.contextDeltas.some((d) => d.kind === 'conventions'))
    assert.equal(b1.toolSurface.allowedTools.length, 11, 'external bot keeps exact 11-tool Batch 1 surface')
    assert.ok(!b1.toolSurface.allowedTools.includes('chief_board'))
    assert.equal(b1.toolSurface.memoryEndpoint, '/api/v1/bots/ext_researcher/memory')
    assert.equal(b1.toolSurface.docsEndpoint, '/api/v1/bots/ext_researcher/docs')
    assert.equal(b1.capabilityParity.status, 'degraded')
    assert.ok(b1.capabilityParity.promptCompensatedBehaviors.includes('no_reply_convention_prompt'))

    // Verify MCP tools/list matches toolSurface.allowedTools 1-to-1!
    const mcpTools = await extClient.mcpListTools()
    assert.deepEqual(
      mcpTools.map((t) => t.name).sort(),
      [...b1.toolSurface.allowedTools].sort(),
      'MCP live tools/list matches injection bundle toolSurface',
    )

    // Clean Ack on Turn 1 -> driftDetected=false
    const ack1 = await extClient.ackInjection({
      receiptId: b1.receiptId,
      appliedBundleHash: b1.bundleHash,
      appliedContractHash: b1.contract.hash,
      appliedSections: b1.contextDeltas.map((d) => d.kind),
      mountedTools: mcpTools.map((t) => t.name),
    })
    assert.equal(ack1.ok, true)
    assert.equal(ack1.driftDetected, false)
    assert.equal(ack1.contractDrift, false)
    assert.equal(ack1.bundleDrift, false)
    assert.deepEqual(ack1.missingSections, [])
    assert.deepEqual(ack1.missingTools, [])
    assert.deepEqual(ack1.unauthorizedExtraTools, [])

    // 2. Turn 2 prepare with clientState hashes -> KV-cache safe incremental deltas (unchanged sections skipped, time fresh)
    const sectionHashes: Record<string, string> = {}
    for (const d of b1.contextDeltas) sectionHashes[d.kind] = d.hash
    const b2 = await extClient.prepareInjection({
      turn: 2,
      clientState: { contractHash: b1.contract.hash, sectionHashes },
    })
    assert.equal(b2.contract.changed, false)
    assert.ok(b2.contextDeltas.some((d) => d.kind === 'time'), 'time is volatile and re-injected')
    assert.ok(b2.skippedSections.includes('conventions'), 'unchanged conventions skipped for KV-cache safety')

    // Simulate DRIFT on Turn 2: executor omits a section, misses a tool, AND reports an unauthorized extra Hub tool (`chief_board`)!
    const ack2 = await extClient.ackInjection({
      receiptId: b2.receiptId,
      appliedBundleHash: 'stale-bundle-hash',
      appliedContractHash: 'stale-contract-hash',
      appliedSections: [],
      mountedTools: ['session_list', 'chief_board'],
    })
    assert.equal(ack2.ok, true)
    assert.equal(ack2.driftDetected, true)
    assert.equal(ack2.bundleDrift, true)
    assert.equal(ack2.contractDrift, true)
    assert.ok(ack2.missingSections.includes('time'))
    assert.ok(ack2.missingTools.length > 0)
    assert.ok(ack2.unauthorizedExtraTools.includes('chief_board'))

    // 3. Turn 3 compaction (`clientState.reset: true`) -> forces full re-injection of contract + conventions
    const b3 = await extClient.prepareInjection({
      turn: 3,
      clientState: { contractHash: b1.contract.hash, sectionHashes, reset: true },
    })
    assert.equal(b3.contract.changed, true)
    assert.ok(b3.contextDeltas.some((d) => d.kind === 'conventions'))

    // Receipts audit trail is persisted in Postgres
    const receipts = await extClient.listInjectionReceipts(10)
    assert.ok(receipts.receipts.length >= 3)

    // 4. External executor full end-to-end work loop via BotRuntimeClient (diskless docs + memory + MCP + wake poll)
    const guideRead = await extClient.readDoc('AGENTS.md')
    assert.match(guideRead.doc.body, /Root Guide/)
    assert.ok(guideRead.guideReceipt?.hash, 'reading AGENTS.md auto-records guide receipt for diskless commits')
    const botsGuideRead = await extClient.readDoc('bots/AGENTS.md')
    assert.ok(botsGuideRead.guideReceipt?.hash)

    // Write own private memory disklessly
    const ownMem = await extClient.writeMemory({
      body: '---\ntype: note\ncreated: 2026-12-07\n---\n# External Memory\n\n- Discovered parity invariant.\n',
    })
    assert.equal(ownMem.ok, true, JSON.stringify(ownMem))

    // Claim & ack wake targeted at ext_researcher via wake_poll
    await env.core.chief.wakes.enqueue({
      kind: 'task_done',
      targetAgentId: 'ext_researcher',
      text: '外部研究任务已就绪',
      dedupeKey: 'ext-wake-1',
      payload: { bypassQuiet: true },
    })
    const claimed = await extClient.claimNextWake()
    assert.ok(claimed)
    assert.match(claimed.text, /外部研究任务已就绪/)
    await extClient.ackWake(String(claimed.id), true)

    // 5. Batch 1 Security Gates MUST hold across ALL new Batch 2 endpoints!
    // 5a. Sub-bot token CANNOT prepare/ack/read/write for Chief or another bot (403)
    const chiefSpoofClient = new BotRuntimeClient({ hubUrl: env.base, botId: 'chief', token: extToken })
    await assert.rejects(() => chiefSpoofClient.prepareInjection(), (e: any) => e instanceof BotRuntimeHttpError && e.status === 403)
    await assert.rejects(() => chiefSpoofClient.readMemory(), (e: any) => e instanceof BotRuntimeHttpError && e.status === 403)
    await assert.rejects(() => chiefSpoofClient.writeMemory({ body: '# hijack' }), (e: any) => e instanceof BotRuntimeHttpError && e.status === 403)

    // 5b. Spoofing `x-anywhere-bot-id: chief` header is rejected (403)
    const spoofHeader = await env.http('POST', '/api/v1/bots/chief/injection/prepare', {
      token: extToken,
      headers: { 'x-anywhere-bot-id': 'chief' },
      body: {},
    })
    assert.equal(spoofHeader.status, 403)

    // 5c. Sub-bot CANNOT write `bots/org` via diskless `/docs/commit` (E_CORE_LOCKED / 403)
    await assert.rejects(
      () => extClient.commitDocs({
        writes: [{ path: 'bots/org', body: '---\ntype: note\n---\n# Hijacked Org\n' }],
      }),
      (e: any) => e instanceof BotRuntimeHttpError && e.status === 403 && e.code === 'E_CORE_LOCKED',
    )

    // 5d. Sub-bot CANNOT write shared root `memory` via `/memory` target='shared' (E_AGENT_ACCESS / 403)
    await assert.rejects(
      () => extClient.writeMemory({
        target: 'shared',
        body: '---\ntype: note\n---\n# Hijacked Root Memory\n',
      }),
      (e: any) => e instanceof BotRuntimeHttpError && e.status === 403,
    )

    // 5e. Sub-bot CANNOT read `sealed/` docs via diskless `/docs/read` or see them in `/docs` list (uniform 404 + zero canary leakage)
    await assert.rejects(
      () => extClient.readDoc('sealed/private-diary'),
      (e: any) => e instanceof BotRuntimeHttpError && e.status === 404,
    )
    const listed = await extClient.listDocs({ limit: 100 })
    assert.ok(!JSON.stringify(listed).includes('TOP-SECRET-CANARY-TOKEN'))
    assert.ok(!JSON.stringify(listed).includes('sealed/private-diary'))

    // 5f. Read-only monitor bot CANNOT write memory or commit docs via diskless APIs
    const monProv = await env.http('POST', '/api/v1/chief/monitor-bot', {
      token: chiefTok,
      body: { agentId: 'bot_monitor_ro' },
    })
    assert.equal(monProv.status, 200)
    const monClient = new BotRuntimeClient({ hubUrl: env.base, botId: 'bot_monitor_ro', token: monProv.body.token })
    await assert.rejects(
      () => monClient.writeMemory({ body: '---\ntype: note\n---\n# Monitor illegal write\n' }),
      (e: any) => e instanceof BotRuntimeHttpError && e.status === 403,
    )
  } finally {
    serverHost.device.close()
    await env.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('Batch 2.3: Capability parity matrix across server vs local executors, explicit refusal of incapable executors (422), and explicit degraded opt-in (409)', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aa-b2-par-'))
  const env = await makeEnv({ AA_VAULT: join(root, 'vault'), AA_DATA_DIR: join(root, 'data') })
  const serverHost = await setupServerBotHost(env)
  const laptop = await setupLaptopDevice(env, 'macbook-parity', { withLocalDsh: true, withMcpCli: true, withBareCli: true })

  try {
    const createRes = await env.http('POST', '/api/v1/bots', {
      body: { name: '能力核验Bot', role: '跨形态对等验证' },
    })
    assert.equal(createRes.status, 201)
    const botId = createRes.body.agent.id as string

    // 1. Server DSH host -> status='full', all 5 core axes + pre-turn native
    const srvCap = await env.http('GET', `/api/v1/bots/${encodeURIComponent(botId)}/capabilities`)
    assert.equal(srvCap.status, 200)
    assert.equal(srvCap.body.capabilityParity.status, 'full')
    assert.deepEqual(srvCap.body.capabilityParity.rejectedReasons, [])

    // 2. Bare Local CLI (`mcpServers: false`) -> MUST be explicitly REFUSED (422 E_CAPABILITY_UNSUPPORTED), never silently broken!
    const rejectSwitch = await env.http('POST', `/api/v1/bots/${encodeURIComponent(botId)}/switch-mode`, {
      body: {
        executionMode: 'local',
        executorKind: 'local-cli',
        targetDeviceId: laptop.deviceId,
        targetAgentId: 'bare-cli',
      },
    })
    assert.equal(rejectSwitch.status, 422, JSON.stringify(rejectSwitch.body))
    assert.equal(rejectSwitch.body.error.code, 'E_CAPABILITY_UNSUPPORTED')
    assert.ok(
      Array.isArray(rejectSwitch.body.error.details?.capabilityParity?.rejectedReasons)
      && rejectSwitch.body.error.details.capabilityParity.rejectedReasons.length > 0,
      'must explain exact unsupported capabilities',
    )

    // Verify Bot remained untouched on server mode after rejected switch
    const afterReject = await env.http('GET', `/api/v1/bots/${encodeURIComponent(botId)}`)
    assert.equal(afterReject.body.bot.executionMode, 'server')
    assert.equal(afterReject.body.bot.hostDeviceId, serverHost.deviceId)

    // 3. Incapable executor also refused at /injection/prepare (422 E_CAPABILITY_UNSUPPORTED)
    const rejectPrepare = await env.http('POST', `/api/v1/bots/${encodeURIComponent(botId)}/injection/prepare`, {
      body: {
        executionMode: 'local',
        executorKind: 'local-cli',
        declaredCapabilities: {
          mcpClient: false,
          serverDocsApi: false,
          localVaultMirror: false,
          preTurnHook: 'none',
          wakeTransport: 'none',
          noReplySuppression: 'none',
          interactiveAsk: 'none',
          offlineCapable: false,
        },
      },
    })
    assert.equal(rejectPrepare.status, 422, JSON.stringify(rejectPrepare.body))
    assert.equal(rejectPrepare.body.error.code, 'E_CAPABILITY_UNSUPPORTED')

    // 4. Degraded executor (external-mcp with wake_poll) -> 409 E_CAPABILITY_DEGRADED unless allowDegraded=true
    const degradedReject = await env.http('POST', `/api/v1/bots/${encodeURIComponent(botId)}/switch-mode`, {
      body: {
        executionMode: 'server',
        executorKind: 'external-mcp',
        declaredCapabilities: {
          mcpClient: true,
          serverDocsApi: true,
          localVaultMirror: false,
          preTurnHook: 'prompt_envelope',
          wakeTransport: 'wake_poll',
          noReplySuppression: 'prompt_only',
          interactiveAsk: 'inbox_card',
          offlineCapable: false,
        },
      },
    })
    assert.equal(degradedReject.status, 409, JSON.stringify(degradedReject.body))
    assert.equal(degradedReject.body.error.code, 'E_CAPABILITY_DEGRADED')

    const degradedAllowed = await env.http('POST', `/api/v1/bots/${encodeURIComponent(botId)}/switch-mode`, {
      body: {
        executionMode: 'server',
        executorKind: 'external-mcp',
        allowDegraded: true,
        declaredCapabilities: {
          mcpClient: true,
          serverDocsApi: true,
          localVaultMirror: false,
          preTurnHook: 'prompt_envelope',
          wakeTransport: 'wake_poll',
          noReplySuppression: 'prompt_only',
          interactiveAsk: 'inbox_card',
          offlineCapable: false,
        },
      },
    })
    assert.equal(degradedAllowed.status, 200, JSON.stringify(degradedAllowed.body))
    assert.equal(degradedAllowed.body.capabilityParity.status, 'degraded')

    // 5. MCP-capable Local CLI (`mcpServers: true`) -> full parity with explicit prompt-compensated markers!
    const localCliSwitch = await env.http('POST', `/api/v1/bots/${encodeURIComponent(botId)}/switch-mode`, {
      body: {
        executionMode: 'local',
        executorKind: 'local-cli',
        targetDeviceId: laptop.deviceId,
        targetAgentId: 'claude-mcp',
      },
    })
    assert.equal(localCliSwitch.status, 200, JSON.stringify(localCliSwitch.body))
    assert.equal(localCliSwitch.body.capabilityParity.status, 'full')
    assert.ok(localCliSwitch.body.capabilityParity.promptCompensatedBehaviors.includes('pre_turn_context_envelope'))
    assert.ok(localCliSwitch.body.capabilityParity.promptCompensatedBehaviors.includes('no_reply_convention_prompt'))

    // 6. Local DSH host -> full parity, native pre-turn hook + native silent reply filter
    laptop.device.handlers.set('node.bot.create', p => ({ agent: serverBotDecl(randomUUID(), p.name) }))
    const localDshSwitch = await env.http('POST', `/api/v1/bots/${encodeURIComponent(botId)}/switch-mode`, {
      body: {
        executionMode: 'local',
        executorKind: 'dsh-builtin',
        targetDeviceId: laptop.deviceId,
        targetAgentId: 'chief',
      },
    })
    assert.equal(localDshSwitch.status, 200, JSON.stringify(localDshSwitch.body))
    assert.notEqual(localDshSwitch.body.bot.hostAgentId, 'chief')
    assert.equal(localDshSwitch.body.capabilityParity.status, 'full')
    assert.deepEqual(localDshSwitch.body.capabilityParity.promptCompensatedBehaviors, [])
  } finally {
    serverHost.device.close()
    laptop.device.close()
    await env.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('Batch 2.4: Lossless mode switching (server -> local CLI -> offline target -> server) preserves sessionId, timeline seq, memory, open inbox cards, pending wakes, and queued messages', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aa-b2-sw-'))
  const env = await makeEnv({ AA_VAULT: join(root, 'vault'), AA_DATA_DIR: join(root, 'data') })
  const serverHost = await setupServerBotHost(env)
  const laptop = await setupLaptopDevice(env, 'macbook-switch', { withMcpCli: true, withBareCli: false })

  try {
    const chiefTok = await pairChiefAgentToken(env, 'b2-sw-chief')

    // Create Bot on default server host and open its primary session
    const createRes = await env.http('POST', '/api/v1/bots', {
      body: { name: '无损切换Bot', role: '跨设备无缝续跑验证' },
    })
    assert.equal(createRes.status, 201)
    const botId = createRes.body.agent.id as string

    const prov = await env.http('POST', '/api/v1/chief/custom-bot', {
      token: chiefTok,
      body: { agentId: botId, botKind: 'custom' },
    })
    assert.equal(prov.status, 200)
    const botToken = prov.body.token as string
    const botClient = new BotRuntimeClient({ hubUrl: env.base, botId, token: botToken })

    const openRes = await env.http('POST', '/api/v1/sessions', {
      body: { deviceId: serverHost.deviceId, agentId: botId, title: 'Lossless Switch Continuity' },
    })
    assert.equal(openRes.status, 201)
    const sesId = openRes.body.session.id as string

    // Accumulate real conversation timeline events + turn count on server host
    await serverHost.device.append(sesId, [
      ev(sesId, 'user_message', 1, { input: '第一轮：帮我记录实验基线', evidence: 'conversation' }, 0, 'srv-1'),
      ev(sesId, 'turn_started', 2, {}, 0, 'srv-1'),
      ev(sesId, 'text_delta', 3, { text: '好的，已记录基线指标 acc=0.91。' }, 0, 'srv-1'),
      ev(sesId, 'turn_ended', 4, { outcome: { kind: 'completed' } }, 0, 'srv-1'),
    ])
    const snapBefore = await env.http('GET', `/api/v1/sessions/${encodeURIComponent(sesId)}/snapshot`)
    assert.equal(snapBefore.status, 200)
    const seqBefore = Number(snapBefore.body.session.lastSeq)
    assert.ok(seqBefore >= 4)

    // Read bots/AGENTS.md guide first so diskless commit satisfies Core's 5-layer guide receipt check
    const gSw = await botClient.readDoc('bots/AGENTS.md', sesId)
    assert.ok(gSw.guideReceipt?.hash)
    // Write Bot memory on Core
    const memRes = await botClient.writeMemory({
      sessionId: sesId,
      body: '---\ntype: note\ncreated: 2026-12-07\n---\n# 无损切换Bot 记忆\n\n- 实验基线 acc=0.91，切换后不得丢失。\n',
    })
    assert.equal(memRes.ok, true)

    // Create an open inbox acceptance card bound to this session
    const cardCall = await botClient.mcpCallTool('review_request', {
      title: '切换前创建的待验收卡',
      summary: '验证切换执行器后此验收卡依然保持 pending 且指向原会话。',
      sessionId: sesId,
    })
    assert.notEqual(cardCall.isError, true, JSON.stringify(cardCall.raw))

    // Queue 2 messages on the server session (and edit the 1st queued message!)
    serverHost.busySessions.add(sesId)
    const q1 = await env.http('POST', `/api/v1/sessions/${encodeURIComponent(sesId)}/messages`, {
      body: { text: '排队消息1原始文本', when: 'after_turn', clientMessageId: 'cm-q1' },
    })
    assert.equal(q1.status, 202, JSON.stringify(q1.body))
    assert.equal(q1.body.queued, true)

    const q2 = await env.http('POST', `/api/v1/sessions/${encodeURIComponent(sesId)}/messages`, {
      body: { text: '排队消息2：切到本地后自动续发', when: 'after_turn', clientMessageId: 'cm-q2' },
    })
    assert.equal(q2.status, 202, JSON.stringify(q2.body))
    assert.equal(q2.body.queued, true)

    // Edit queued message 1 -> Core updates deliveries.payload so switch replays the EDITED text!
    const editQ1 = await env.http('PATCH', `/api/v1/sessions/${encodeURIComponent(sesId)}/queue/${encodeURIComponent(q1.body.inputId)}`, {
      body: { text: '排队消息1已编辑最终版' },
    })
    assert.equal(editQ1.status, 200, JSON.stringify(editQ1.body))

    // Enqueue a pending wake targeting this Bot (available in 500ms or paused dispatcher so it is guaranteed pending during switch)
    await env.core.chief.wakeDispatcher.stop()
    await env.core.chief.wakes.enqueue({
      kind: 'turn_done',
      targetAgentId: botId,
      text: '待处理唤醒：切到本地执行器后接收',
      dedupeKey: `sw-wake-${botId}`,
    })

    // Re-read lastSeq right before switch (includes doc_written event emitted by diskless writeMemory)
    const snapRightBeforeSwitch = await env.http('GET', `/api/v1/sessions/${encodeURIComponent(sesId)}/snapshot`)
    const seqRightBeforeSwitch = Number(snapRightBeforeSwitch.body.session.lastSeq)
    assert.ok(seqRightBeforeSwitch >= seqBefore + 1, 'diskless memory write emits doc_written audit event on timeline')

    // ── SWITCH 1: server (dsh-builtin) -> local (claude-mcp) ──
    const sw1 = await env.http('POST', `/api/v1/bots/${encodeURIComponent(botId)}/switch-mode`, {
      body: {
        executionMode: 'local',
        executorKind: 'local-cli',
        targetDeviceId: laptop.deviceId,
        targetAgentId: 'claude-mcp',
        reason: 'user switched to local Claude CLI',
      },
    })
    assert.equal(sw1.status, 200, JSON.stringify(sw1.body))
    assert.equal(sw1.body.sessionId, sesId, 'sessionId MUST NOT change across mode switch')
    assert.equal(sw1.body.sessionRebound, true)
    assert.equal(sw1.body.preserved.lastSeq, seqRightBeforeSwitch)
    assert.equal(sw1.body.preserved.queueCount, 2)
    assert.equal(sw1.body.queueReplayed, 2)
    assert.equal(sw1.body.queuePendingOffline, 0)
    assert.equal(sw1.body.preserved.openAcceptancesCount, 1)
    assert.ok(sw1.body.preserved.pendingWakesCount >= 1)

    // Verify both queued messages replayed in exact FIFO order with the EDITED text AND unified pre-turn contextEnvelope (including handoff)!
    // (The pending wake may also have been dispatched immediately onto the newly bound online local CLI as item #3.)
    assert.ok(laptop.sends.length >= 2, `both queued messages replayed onto new local CLI executor (got ${laptop.sends.length})`)
    assert.equal(laptop.sends[0]!.params.text, '排队消息1已编辑最终版')
    assert.equal(laptop.sends[1]!.params.text, '排队消息2：切到本地后自动续发')
    assert.ok(laptop.sends[0]!.params.contextEnvelope, 'first turn on non-DSH executor receives contextEnvelope')
    assert.ok(
      laptop.sends[0]!.params.contextEnvelope.sections.some((s: any) => s.kind === 'handoff'),
      'post-rebind first turn includes handoff context section',
    )
    assert.match(laptop.sends[0]!.effectivePrompt, /\[Anywhere Pre-Turn Context\]/)
    assert.match(laptop.sends[0]!.effectivePrompt, /实验基线 acc=0\.91/)

    // Verify Core automatically recorded the local executor's injectionAck with zero drift!
    const receiptsAfterSwitch = await botClient.listInjectionReceipts(10)
    assert.ok(
      receiptsAfterSwitch.receipts.some((r: any) => r.driftDetected === false && r.ackedAt !== null && r.executorKind === 'local-cli'),
      `expected clean local-cli injection receipt, got ${JSON.stringify(receiptsAfterSwitch.receipts)}`,
    )

    // Verify timeline events are intact + switch notice appended, memory intact, open acceptance intact, and wake routes to local CLI!
    const snapLocal = await env.http('GET', `/api/v1/sessions/${encodeURIComponent(sesId)}/snapshot`)
    assert.equal(snapLocal.body.session.id, sesId)
    assert.equal(snapLocal.body.session.deviceId, laptop.deviceId)
    assert.equal(snapLocal.body.session.agentId, 'claude-mcp')
    assert.equal(snapLocal.body.session.executionMode, 'local')
    assert.ok(Number(snapLocal.body.session.lastSeq) > seqBefore)
    const allEvents = snapLocal.body.events as any[]
    assert.ok(allEvents.some((e) => e.kind === 'text_delta' && String(e.text).includes('acc=0.91')), 'prior timeline preserved')
    assert.ok(allEvents.some((e) => e.kind === 'notice' && String(e.text).includes('Execution mode switched')), 'rebind notice recorded')

    const memAfterSwitch = await botClient.readMemory()
    assert.match(memAfterSwitch.ownMemory?.body ?? '', /acc=0\.91/)

    const cardsAfterSwitch = await env.http('GET', '/api/v1/acceptances?status=pending')
    assert.ok(
      cardsAfterSwitch.body.acceptances.some((a: any) => a.title === '切换前创建的待验收卡' && a.ownerSessionId === sesId && a.ownerAgentId === botId),
      `open inbox card preserved across switch: ${JSON.stringify(cardsAfterSwitch.body.acceptances)}`,
    )

    // Resume wake dispatcher -> pending wake preserved across switch MUST now deliver to laptop's local CLI!
    env.core.chief.wakeDispatcher.start()
    env.core.chief.wakeDispatcher.kick()
    await env.core.chief.wakeDispatcher.idle()
    await waitFor(() => laptop.sends.some((s) => String(s.params.text ?? '').includes('待处理唤醒：切到本地执行器后接收')))

    // Also test SessionQueue keeps `entry.text` clean while passing `contextPrefix` only to the model!
    const qUnit = new SessionQueue()
    const prompted: string[] = []
    const fakeSession = {
      id: sesId,
      state: () => 'idle' as const,
      canSteer: () => false,
      async prompt(_inputId: string, text: string) { prompted.push(text) },
      async cancel() {},
      close() {},
    }
    qUnit.enqueue({ inputId: randomUUID(), text: '用户原始问题', contextPrefix: '[Anywhere Pre-Turn Context]\n时间\n[/Anywhere Pre-Turn Context]', when: 'after_turn' })
    assert.equal(qUnit.peek()?.text, '用户原始问题', 'queue preview text stays clean without context envelope')
    await qUnit.flush(fakeSession as any)
    assert.equal(prompted.length, 1)
    assert.match(prompted[0]!, /\[Anywhere Pre-Turn Context\][\s\S]*用户原始问题/)

    // ── SWITCH 2: local -> server while serverHost is momentarily OFFLINE, then serverHost reconnects ──
    await laptop.device.append(sesId, [
      ev(sesId, 'user_message', 10, { input: '本地阶段补充结论', evidence: 'conversation' }, 0, 'loc-1'),
      ev(sesId, 'turn_started', 11, {}, 0, 'loc-1'),
      ev(sesId, 'text_delta', 12, { text: '本地复现完成 acc=0.93。' }, 0, 'loc-1'),
      ev(sesId, 'turn_ended', 13, { outcome: { kind: 'completed' } }, 0, 'loc-1'),
    ])
    // Seed a queued message in DB representing an undelivered queued item before switching to offline serverHost
    const pendingInputId = randomUUID()
    const nowTs = Date.now()
    await env.db.query(
      `INSERT INTO deliveries(session_id, client_message_id, input_id, params_hash, status, payload, created_at, updated_at)
       VALUES ($1,$2,$3,'test-hash-offline-replay','landed',$4::jsonb,$5,$5)`,
      [sesId, 'cm-offline-replay', pendingInputId, JSON.stringify({ text: '离线重连后自动续发的排队消息', when: 'after_turn' }), nowTs],
    )
    await env.db.query(
      `UPDATE sessions SET queue=$2::jsonb, queued_count=1 WHERE id=$1`,
      [sesId, JSON.stringify([{ inputId: pendingInputId, clientMessageId: 'cm-offline-replay', status: 'queued', position: 0, when: 'after_turn', preview: '离线重连后自动续发的排队消息', enqueuedAt: Date.now() }])],
    )

    // Take serverHost offline temporarily, switch local -> server
    serverHost.busySessions.clear()
    serverHost.sends.length = 0
    serverHost.device.close()
    await waitFor(() => !env.hub.isOnline(serverHost.deviceId))

    const sw2 = await env.http('POST', `/api/v1/bots/${encodeURIComponent(botId)}/switch-mode`, {
      body: {
        executionMode: 'server',
        executorKind: 'dsh-builtin',
        targetDeviceId: serverHost.deviceId,
        targetAgentId: botId,
        reason: 'switch back to server hosting',
      },
    })
    assert.equal(sw2.status, 200, JSON.stringify(sw2.body))
    assert.equal(sw2.body.queueReplayed, 0)
    assert.equal(sw2.body.queuePendingOffline, 1, 'queued item durably held while target offline')

    // Disconnect laptop completely & bring serverHost back online -> queued message auto-replays!
    laptop.device.close()
    await waitFor(() => !env.hub.isOnline(laptop.deviceId))
    await serverHost.device.connect()
    await waitFor(() => serverHost.sends.some((s) => s.text === '离线重连后自动续发的排队消息'), 5000)

    // Continue chatting on serverHost with laptop offline; full history from server + local phases is intact!
    const followUp = await env.http('POST', `/api/v1/sessions/${encodeURIComponent(sesId)}/messages`, {
      body: { text: '回到服务端后继续汇总', when: 'now', clientMessageId: 'cm-back-srv' },
    })
    assert.equal(followUp.status, 202, JSON.stringify(followUp.body))
    assert.equal(followUp.body.landed, 'prompt')

    const finalSnap = await env.http('GET', `/api/v1/sessions/${encodeURIComponent(sesId)}/snapshot`)
    const finalEvents = finalSnap.body.events as any[]
    assert.ok(finalEvents.some((e) => e.kind === 'text_delta' && String(e.text).includes('acc=0.91')), 'phase 1 server event kept')
    assert.ok(finalEvents.some((e) => e.kind === 'text_delta' && String(e.text).includes('acc=0.93')), 'phase 2 local event kept')

    // Switch audit trail shows both transitions cleanly
    const botAfter = await env.http('GET', `/api/v1/bots/${encodeURIComponent(botId)}`)
    assert.equal(botAfter.body.bot.executionMode, 'server')
    assert.equal(botAfter.body.switches.length, 2)
  } finally {
    serverHost.device.close()
    laptop.device.close()
    await env.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('project Bot switches from ACP to dedicated server and local DSH agents and reuses them on return', async () => {
  const env = await makeEnv({})
  const server = await setupServerBotHost(env)
  const local = await setupLaptopDevice(env, 'local-test', { withLocalDsh: true, withMcpCli: true })
  const registry = env.core.botRegistry
  const botId = randomUUID()
  const url = '/api/v1/bots/' + botId
  const created: string[] = []
  const opened: string[] = []
  const projectId = randomUUID()
  try {
    await env.hub.db.query(
      `INSERT INTO projects (id, name, slug, device_id, root_path, bot_agent_id, created_at, updated_at)
       VALUES ($1, 'Sample', 'sample', $2, $3, $4, 1, 1)`,
      [projectId, local.deviceId, tmpdir(), botId],
    )
    await registry.upsertBot({
      id: botId, kind: 'project', projectId, name: 'Project keeper', executionMode: 'local',
      executorKind: 'acp', executorEngine: 'antigravity', hostDeviceId: local.deviceId, hostAgentId: 'antigravity',
    })
    const primary = await env.store.createBotPrimarySession({
      botId, agentId: 'antigravity', deviceId: local.deviceId, title: 'Project keeper', executionMode: 'local', executorKind: 'acp',
    })
    await registry.bindPrimarySession(botId, primary.id, local.deviceId, 'antigravity')
    for (const host of [server, local]) {
      const open = host.device.handlers.get('node.session.open')!
      host.device.handlers.set('node.session.open', params => {
        opened.push(params.engineRef)
        return open(params)
      })
      host.device.handlers.set('node.bot.create', async (params) => {
        assert.equal(params.projectMeta.projectId, projectId)
        assert.equal(params.model, undefined)
        const agent = serverBotDecl(randomUUID(), params.name, params.role)
        created.push(agent.id)
        host.device.agents = [...(host.device.agents ?? []), agent]
        if (host === local) {
          // DeviceNode can publish the new declaration before replying to the create RPC.
          await host.device.rpc('core.node.update', {
            node: { ...nodeHello(host.device.name, 5, host.device.agents), meta: host.device.meta },
          })
        }
        return { agent }
      })
    }
    const candidate = async (deviceId: string) => {
      const res = await env.http('GET', url + '/executors')
      assert.equal(res.status, 200)
      const dsh = res.body.candidates.find((c: any) => c.deviceId === deviceId && c.executorKind === 'dsh-builtin')
      assert.equal(dsh?.selectable, true)
      return dsh
    }
    const switchTo = async (deviceId: string, expectedId: string) => {
      const c = await candidate(deviceId)
      assert.equal(c.agentId, expectedId)
      assert.equal(c.isCurrent, false)
      const res = await env.http('POST', url + '/switch-mode', {
        body: { executionMode: c.executionMode, executorKind: c.executorKind, targetDeviceId: deviceId, targetAgentId: c.agentId },
      })
      assert.equal(res.status, 200, JSON.stringify(res.body))
      return res.body
    }
    const checkBinding = async (deviceId: string, id: string) => {
      const c = await candidate(deviceId)
      assert.equal(c.isCurrent, true)
      assert.equal(c.agentId, id)
      const bot = await registry.getBot(botId)
      assert.equal(bot?.hostAgentId, id)
      assert.equal(bot?.primarySessionId, primary.id)
      const session = await env.store.require(primary.id)
      assert.equal(session.bot_id, botId)
      assert.equal(session.agent_id, id)
      assert.equal(opened.at(-1), id, 'resume the dedicated runtime, even if the adapter returns its own engine reference')
      assert.equal(await registry.getBot(id), undefined, 'the runtime must not become a second platform Bot')
      const visible = await env.hub.listBots()
      assert.deepEqual(visible.filter(b => b.sessionId === primary.id).map(b => b.agent.id), [botId])
    }
    const first = await switchTo(server.deviceId, botId)
    assert.equal(first.sessionId, primary.id)
    assert.equal(created.length, 1)
    await checkBinding(server.deviceId, created[0]!)
    await switchTo(local.deviceId, botId)
    assert.equal(created.length, 2)
    await checkBinding(local.deviceId, created[1]!)
    const fallback = await env.http('POST', url + '/fallback-default', { body: {} })
    assert.equal(fallback.status, 200, JSON.stringify(fallback.body))
    await checkBinding(server.deviceId, created[0]!)
    await switchTo(local.deviceId, created[1]!)
    await checkBinding(local.deviceId, created[1]!)
    assert.equal(created.length, 2)
    await registry.reconcileFromExistingState()
    const org = await env.core.botOrg.getOrgSnapshot()
    assert.equal(org.members.filter(m => m.id === botId).length, 1)
    for (const id of created) {
      assert.equal(org.members.some(m => m.id === id), false)
      assert.equal(await registry.getBot(id), undefined)
    }
    // Switching back off DSH to local CLI must keep previously bound DSH runtime IDs aliased in listBots(),
    // and soft-deleting the platform Bot must hide both the platform Bot and its bound DSH runtime IDs.
    const backToCli = await env.http('POST', url + '/switch-mode', {
      body: { executionMode: 'local', executorKind: 'local-cli', targetDeviceId: local.deviceId, targetAgentId: 'claude-mcp' },
    })
    assert.equal(backToCli.status, 200, JSON.stringify(backToCli.body))
    const visibleAfterCli = await env.hub.listBots()
    assert.deepEqual(
      visibleAfterCli.filter(b => b.agent.id === botId || created.includes(b.agent.id)).map(b => ({
        id: b.agent.id,
        deviceId: b.agent.deviceId,
        executorKind: (b.agent as { executorKind?: string }).executorKind,
      })),
      [{ id: botId, deviceId: local.deviceId, executorKind: 'local-cli' }],
    )
    // Even if a stale non-archived session row references a bound DSH runtime ID after soft-delete,
    // listBots() must suppress it via bot_dsh_bindings ownership.
    await env.store.upsertSession(server.deviceId, {
      id: `ses_${randomUUID()}`,
      agentId: created[0]!,
      title: 'Stale DSH residue',
      state: 'idle',
      startedBy: 'you',
      writes: true,
    })
    await registry.markDeleted(botId)
    const visibleAfterDelete = await env.hub.listBots()
    assert.deepEqual(
      visibleAfterDelete.filter(b => b.agent.id === botId || created.includes(b.agent.id)),
      [],
      'deleted Bot and its bound DSH runtimes must stay hidden in listBots()',
    )
  } finally {
    server.device.close()
    local.device.close()
    await env.close()
  }
})

test('unknown DSH targets and failed provisioning cannot rebind an isolated Bot to the Chief', async () => {
  const env = await makeEnv({})
  const server = await setupServerBotHost(env)
  const botId = randomUUID()
  const url = '/api/v1/bots/' + botId
  try {
    await env.core.botRegistry.upsertBot({
      id: botId, kind: 'custom', name: 'Isolated', executionMode: 'local',
      executorKind: 'local-cli', hostDeviceId: server.deviceId, hostAgentId: 'claude',
    })
    let attempts = 0
    server.device.handlers.set('node.bot.create', () => {
      attempts++
      throw Object.assign(new Error('duplicate name'), { code: 'E_CONFLICT' })
    })
    const request = (targetAgentId: string) => env.http('POST', url + '/switch-mode', {
      body: { executionMode: 'server', executorKind: 'dsh-builtin', targetDeviceId: server.deviceId, targetAgentId },
    })
    assert.equal((await request(randomUUID())).body.error.code, 'E_NO_AGENT')
    assert.equal(attempts, 0)
    assert.equal((await request(botId)).body.error.code, 'E_CONFLICT')
    assert.equal((await env.http('POST', url + '/fallback-default', { body: {} })).body.error.code, 'E_CONFLICT')
    assert.equal(attempts, 2)
    assert.equal((await env.core.botRegistry.getBot(botId))?.hostAgentId, 'claude')
    const agent = serverBotDecl(randomUUID(), 'Isolated')
    server.device.handlers.set('node.bot.create', () => ({ agent }))
    let resumed: string | undefined
    const open = server.device.handlers.get('node.session.open')!
    server.device.handlers.set('node.session.open', params => {
      resumed = params.engineRef
      return open(params)
    })
    const cold = await request(botId)
    assert.equal(cold.status, 200, JSON.stringify(cold.body))
    assert.equal(resumed, agent.id)
    assert.equal(cold.body.bot.hostAgentId, agent.id)
  } finally {
    server.device.close()
    await env.close()
  }
})

test('DSH keeper with missing or stale ownership is never recreated by name', async () => {
  const env = await makeEnv({})
  const local = await setupLaptopDevice(env, 'qa-local', { withLocalDsh: true, withMcpCli: true })
  const registry = env.core.botRegistry
  try {
    for (const mode of ['legacy-acp-without-binding', 'current-dsh-without-hello', 'legacy-acp-with-history'] as const) {
      const projectId = randomUUID(), botId = randomUUID(), runtimeId = randomUUID()
      const name = 'QA keeper ' + mode
      const url = '/api/v1/bots/' + botId
      const dshCurrent = mode === 'current-dsh-without-hello'
      await env.hub.db.query(
        `INSERT INTO projects (id, name, slug, device_id, root_path, bot_agent_id, created_at, updated_at)
         VALUES ($1, $2, $2, $3, $4, $5, 1, 1)`, [projectId, mode, local.deviceId, join(tmpdir(), mode), botId],
      )
      await registry.upsertBot({
        id: botId, kind: 'project', projectId, name, executionMode: 'local',
        executorKind: dshCurrent ? 'dsh-builtin' : 'acp',
        executorEngine: dshCurrent ? 'dsh' : 'antigravity',
        hostDeviceId: local.deviceId, hostAgentId: dshCurrent ? runtimeId : 'antigravity',
      })
      if (dshCurrent) await env.hub.db.query(
        'INSERT INTO bot_dsh_bindings (bot_id, device_id, agent_id) VALUES ($1,$2,$3)', [botId, local.deviceId, runtimeId],
      )
      // For legacy ACP, the original runtime is declared but ownership was never backfilled.
      // For active DSH, its ID is recorded, but it isn't in the current hello snapshot.
      if (!dshCurrent) {
        local.device.agents = [...(local.device.agents ?? []), serverBotDecl(runtimeId, name)]
        await local.device.rpc('core.node.update', {
          node: { ...nodeHello(local.device.name, mode === 'legacy-acp-with-history' ? 20 : 10, local.device.agents), meta: local.device.meta },
        })
      }
      if (mode === 'legacy-acp-with-history') await env.hub.db.query(
        `INSERT INTO bot_execution_switches
          (id, bot_id, from_mode, to_mode, from_executor_kind, to_executor_kind, from_device_id, to_device_id, from_agent_id, to_agent_id, capability_status, switched_at)
         VALUES ($1,$2,'local','local','dsh-builtin','acp',$3,$3,$4,'antigravity','supported',1)`,
        [randomUUID(), botId, local.deviceId, runtimeId],
      )
      const primary = await env.store.createBotPrimarySession({
        botId, agentId: dshCurrent ? runtimeId : 'antigravity', deviceId: local.deviceId, title: name, executionMode: 'local',
        executorKind: dshCurrent ? 'dsh-builtin' : 'acp',
      })
      let creates = 0
      local.device.handlers.set('node.bot.create', () => {
        creates++
        throw Object.assign(new Error('E_BOT_NAME_TAKEN'), {
          code: 'E_CONFLICT', details: { reason: 'bot_name_taken' },
        })
      })
      const candidates = await env.http('GET', url + '/executors')
      const c = candidates.body.candidates.find((x: any) => x.deviceId === local.deviceId && x.executorKind === 'dsh-builtin')
      assert.equal(candidates.status, 200)
      assert.equal(c.selectable, true)
      assert.equal(c.isCurrent, dshCurrent)
      assert.equal(c.agentId, mode === 'legacy-acp-without-binding' ? botId : runtimeId)
      const request = () => env.http('POST', url + '/switch-mode', {
        body: { executionMode: c.executionMode, executorKind: c.executorKind, targetDeviceId: c.deviceId, targetAgentId: c.agentId },
      })
      const switched = await request()
      if (mode === 'legacy-acp-with-history') {
        assert.equal(switched.status, 200, JSON.stringify(switched.body))
        assert.equal(switched.body.bot.hostAgentId, runtimeId)
        assert.equal(switched.body.sessionId, primary.id)
        const current = await env.http('GET', url + '/executors')
        assert.equal(current.body.candidates.find((x: any) => x.deviceId === local.deviceId && x.executorKind === 'dsh-builtin').isCurrent, true)
        const recovered = (await env.hub.db.query(
          'SELECT agent_id FROM bot_dsh_bindings WHERE bot_id = $1 AND device_id = $2', [botId, local.deviceId],
        )).rows[0]
        assert.equal(recovered?.agent_id, runtimeId)
        local.device.handlers.set('node.session.configure', (p) => ({
          session: { id: primary.id, agentId: runtimeId, title: name, state: 'idle', startedBy: 'you', writes: true, model: p.model },
        }))
        const patched = await env.http('PATCH', url, { body: { model: 'qa-second-model' } })
        assert.equal(patched.status, 200, JSON.stringify(patched.body))
        assert.equal((await registry.getBot(botId))?.model, 'qa-second-model')
        assert.equal((await env.store.require(primary.id)).agent_id, runtimeId)
      } else {
        assert.equal(switched.status, 409, JSON.stringify(switched.body))
        assert.equal(switched.body.error.details.reason, 'dsh_bot_binding_unavailable')
        assert.equal((await registry.getBot(botId))?.hostAgentId, dshCurrent ? runtimeId : 'antigravity')
        if (dshCurrent) {
          local.device.handlers.set('node.agent.recheck', (p) => {
            assert.equal(p.agentId, runtimeId)
            return { agents: [...(local.device.agents ?? []), serverBotDecl(runtimeId, name)], changed: false }
          })
          const refreshed = await request()
          assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body))
          assert.equal(refreshed.body.bot.hostAgentId, runtimeId)
          assert.equal(refreshed.body.sessionId, primary.id)
          local.device.handlers.delete('node.agent.recheck')
        }
      }
      assert.equal(creates, 0, 'never use create-bot to repair an existing keeper')

    }
  } finally {
    local.device.close()
    await env.close()
  }
})

test('keeper history before hello prevents duplicate registry entries, preserves identity, and refuses a configured alias', async () => {
  const env = await makeEnv({})
  const local = await setupLaptopDevice(env, 'history-first', { withLocalDsh: true, withMcpCli: true })
  const registry = env.core.botRegistry
  try {
    for (const option of ['history-only', 'empty-mirror', 'configured-mirror', 'new-turn-during-rebind'] as const) {
      const projectId = randomUUID(), botId = randomUUID(), runtimeId = randomUUID()
      const name = 'keeper ' + option
      await env.hub.db.query(
        `INSERT INTO projects(id,name,slug,device_id,root_path,bot_agent_id,created_at,updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,1,1)`, [projectId, name, option, local.deviceId, join(tmpdir(), option), botId],
      )
      await registry.upsertBot({
        id: botId, kind: 'project', projectId, name, executionMode: 'local', executorKind: 'acp',
        executorEngine: 'antigravity', hostDeviceId: local.deviceId, hostAgentId: 'antigravity',
      })
      const primary = await env.store.createBotPrimarySession({
        botId, agentId: 'antigravity', deviceId: local.deviceId, title: name, executionMode: 'local', executorKind: 'acp',
      })
      await registry.bindPrimarySession(botId, primary.id, local.deviceId, 'antigravity')
      if (option === 'empty-mirror' || option === 'configured-mirror') {
        await registry.upsertBot({
          id: runtimeId, kind: 'custom', name, executionMode: 'local', executorKind: 'dsh-builtin',
          hostDeviceId: local.deviceId, hostAgentId: runtimeId,
          legacyMirrorSource: option === 'empty-mirror' ? 'node_hello' : 'server_api',
        })
      }
      await env.hub.db.query(
        `INSERT INTO bot_execution_switches(id,bot_id,session_id,from_mode,to_mode,from_executor_kind,to_executor_kind,from_device_id,to_device_id,from_agent_id,to_agent_id,capability_status,switched_at)
         VALUES ($1,$2,$3,'local','local','dsh-builtin','acp',$4,$4,$5,'antigravity','supported',1)`,
        [randomUUID(), botId, primary.id, local.deviceId, runtimeId],
      )
      local.device.agents = [...(local.device.agents ?? []), serverBotDecl(runtimeId, name)]
      const hello = { ...nodeHello(local.device.name, Date.now(), local.device.agents), meta: { capabilities: ['chief', 'dsh-host', 'local-bot-host'] } }
      await local.device.rpc('core.node.update', { node: hello })
      // Sync once explicitly as a fence for DB verification: core.node.update queues the same reconciliation asynchronously.
      await registry.mirrorFromNodeHello(local.deviceId, hello)
      const rawAlias = await registry.getBot(runtimeId)
      const aliasVisible = (await registry.listBots()).some(bot => bot.id === runtimeId)
      assert.equal(aliasVisible, option === 'configured-mirror')
      const declarations = await env.http('GET', '/api/v1/agents')
      assert.equal(declarations.status, 200)
      assert.equal(declarations.body.agents.some((row: { id: string }) => row.id === runtimeId), option === 'configured-mirror')
      assert.equal(declarations.body.agents.filter((row: { id: string }) => row.id === botId).length, 1)
      if (option === 'history-only' || option === 'new-turn-during-rebind') assert.equal(rawAlias, undefined, 'history prevents new alias registry rows')
      else assert.ok(rawAlias, 'do not delete existing state, including empty auto-mirror rows')
      if (option === 'empty-mirror') assert.equal(await registry.resolveSwitchBotId(runtimeId), botId)
      const rebind = env.store.rebindSession.bind(env.store)
      if (option === 'new-turn-during-rebind') {
        env.store.rebindSession = async (sessionId, target) => {
          // Deterministic barrier: a new ACP event lands after Hub's initial busy check,
          // but before the real PostgreSQL rebind transaction locks the row.
          await local.device.append(sessionId, [ev(sessionId, 'turn_started', 1, { input: 'new user turn' })])
          return rebind(sessionId, target)
        }
      }
      const sw = await env.http('POST', '/api/v1/bots/' + botId + '/switch-mode', {
        body: {
          executionMode: 'local', executorKind: 'dsh-builtin', targetDeviceId: local.deviceId, targetAgentId: runtimeId,
        }
      })
      if (option === 'new-turn-during-rebind') {
        env.store.rebindSession = rebind
        assert.equal(sw.status, 409, JSON.stringify(sw.body))
        const running = await env.store.require(primary.id)
        assert.equal(running.state, 'running')
        assert.equal(running.agent_id, 'antigravity')
        assert.equal((await registry.getBot(botId))?.executorKind, 'acp')
      } else if (option === 'configured-mirror') {
        assert.equal(sw.status, 409, JSON.stringify(sw.body))
        assert.equal((await env.store.require(primary.id)).agent_id, 'antigravity')
      } else {
        assert.equal(sw.status, 200, JSON.stringify(sw.body))
        assert.equal(sw.body.sessionId, primary.id)
        assert.equal(sw.body.bot.hostAgentId, runtimeId)
        assert.equal((await env.store.require(primary.id)).bot_id, botId)
      }
    }
  } finally {
    local.device.close()
    await env.close()
  }
})
