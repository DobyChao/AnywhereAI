import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { AnywhereBridge, type AgentLike, type BridgeHost } from '../src/bridge.ts'
import { resolveConfig } from '../src/config.ts'
import { RegistryBackedLocator, StaticChiefLocator } from '../src/locator.ts'
// @ts-expect-error production runtime is plain ESM
import { fetchBotRegistry, reconcileBotFromRegistry, resolveBotMetaFromRegistry } from '../runtime/bot-host.mjs'

function fakeHost() {
  const agents = new Map<string, AgentLike & { followups: unknown[] }>()
  const host: BridgeHost = {
    makeMessage: (text, kind) => ({ text, kind }),
    async mountMcp() {},
    async agentOf(id) { return agents.get(id) },
  }
  const add = (id: string) => {
    const a = { id, followups: [] as unknown[], followup(m: unknown) { this.followups.push(m) } }
    agents.set(id, a)
    return a
  }
  return { host, add }
}

test('RegistryBackedLocator overlays server Bot Registry over local fallback locator', () => {
  const fallback = new StaticChiefLocator(['chief_local'])
  const locator = new RegistryBackedLocator(fallback, [
    { id: 'chief', kind: 'chief', primarySessionId: 'ses_chief_srv' },
    { id: 'bot_proj_1', kind: 'project', primarySessionId: 'ses_proj_1' },
    { id: 'bot_mon_1', kind: 'monitor', primarySessionId: 'ses_mon_1' },
    { id: 'bot_custom_1', kind: 'custom', primarySessionId: 'ses_custom_1' },
  ])

  assert.equal(locator.isChief('ses_chief_srv'), true)
  assert.equal(locator.isChief('chief_local'), true, 'keeps fallback compatibility')
  assert.equal(locator.isChief('ses_custom_1'), false)
  assert.equal(locator.isProjectBotSession('ses_proj_1'), true)
  assert.equal(locator.isProjectBotSession('ses_custom_1'), false)
  assert.equal(locator.isBuiltInWorkerSession('ses_mon_1'), true)
  assert.equal(locator.isBuiltInWorkerSession('ses_custom_1'), false)
  assert.equal(locator.agentIdForSession('ses_custom_1'), 'bot_custom_1')
  assert.deepEqual(locator.botSessionIds('bot_custom_1'), ['ses_custom_1'])

  // Updating registry drops removed entries cleanly
  locator.updateRegistry([{ id: 'chief', kind: 'chief', primarySessionId: 'ses_chief_srv' }])
  assert.equal(locator.agentIdForSession('ses_custom_1'), undefined)
})

test('AnywhereBridge unifiedInjection calls /injection/prepare + /ack, respects incremental deltas & compaction reset, and falls back cleanly on 404', async () => {
  const prepares: Array<{ path: string; body: any }> = []
  const acks: Array<{ path: string; body: any }> = []
  let mode: 'unified' | 'not_found' = 'unified'
  const boardVersion = 1

  const srv = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
      if (url.pathname.endsWith('/injection/prepare')) {
        if (mode === 'not_found') {
          res.writeHead(404, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { code: 'E_NOT_FOUND', message: 'old hub' } }))
          return
        }
        prepares.push({ path: url.pathname, body })
        const prevHashes = body?.clientState?.sectionHashes ?? {}
        const reset = body?.clientState?.reset === true
        const boardHash = `bh-0000000${boardVersion}`
        const deltas: any[] = [
          { kind: 'time', sourceKind: 'anywhere-time', hash: `th-0000000${prepares.length}`, text: `[当前时间] T${prepares.length}`, changed: true },
        ]
        if (reset || prevHashes.board !== boardHash) {
          deltas.push({ kind: 'board', sourceKind: 'anywhere-digest', hash: boardHash, text: `BOARD-V${boardVersion}`, changed: true })
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          receiptId: `inj_${prepares.length}`,
          botId: 'chief',
          botKind: 'chief',
          turn: body.turn ?? 1,
          executionMode: 'server',
          executorKind: 'dsh-builtin',
          issuedAt: Date.now(),
          bundleHash: `bundle-0000${prepares.length}`,
          contract: { version: 'v1', hash: 'contract-0001', changed: reset || body?.clientState?.contractHash !== 'contract-0001', text: 'CONTRACT' },
          contextDeltas: deltas,
          skippedSections: deltas.length === 1 ? ['board'] : [],
          toolSurface: {
            hash: 'tools-0000001',
            mcpEndpoint: '/api/v1/mcp',
            memoryEndpoint: '/api/v1/bots/chief/memory',
            docsEndpoint: '/api/v1/bots/chief/docs',
            allowedTools: ['chief_board', 'session_list'],
            docWriteScope: { mode: 'all_non_locked', ownPrefix: 'bots/chief/', canEditOrg: true },
            serverDocApiAvailable: true,
            externalMcpServers: [],
          },
          capabilityParity: {
            status: 'full',
            botKind: 'chief',
            executionMode: 'server',
            executorKind: 'dsh-builtin',
            requiredMet: true,
            offlineCapable: true,
            items: [],
            rejectedReasons: [],
            degradedReasons: [],
            promptCompensatedBehaviors: [],
            evaluatedAt: Date.now(),
          },
          conventions: {
            noReplyToken: '[NO_REPLY]',
            silentAbsorb: true,
            cardRulesRequired: true,
            memoryPath: 'bots/chief/memory',
            orgDocReadOnly: false,
          },
        }))
        return
      }
      if (url.pathname.endsWith('/injection/ack')) {
        acks.push({ path: url.pathname, body })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          ok: true,
          receiptId: body.receiptId,
          botId: 'chief',
          driftDetected: false,
          contractDrift: false,
          bundleDrift: false,
          missingSections: [],
          missingTools: [],
          unauthorizedExtraTools: [],
          summary: 'ok',
          ackedAt: Date.now(),
        }))
        return
      }
      if (url.pathname === '/api/v1/chief/board') {
        res.writeHead(200, { 'content-type': 'application/json', etag: '"legacy-b1"' })
        res.end(JSON.stringify({ text: 'LEGACY-BOARD' }))
        return
      }
      if (url.pathname === '/api/v1/chief/vault-overview') {
        res.writeHead(200, { 'content-type': 'application/json', etag: '"legacy-v1"' })
        res.end(JSON.stringify({ text: '' }))
        return
      }
      if (url.pathname === '/api/v1/chief/memory') {
        res.writeHead(200, { 'content-type': 'application/json', etag: '"legacy-m1"' })
        res.end(JSON.stringify({ text: '' }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ timezone: 'Asia/Shanghai' }))
    })
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  const port = (srv.address() as { port: number }).port
  const hubUrl = `http://127.0.0.1:${port}`

  try {
    const { host, add } = fakeHost()
    const chief = add('chief')
    const config = resolveConfig({
      hubUrl,
      token: 'tok-chief',
      unifiedInjection: true,
      executionMode: 'server',
      injectTime: true,
      boardTimeoutMs: 500,
    }, {})!
    const bridge = new AnywhereBridge({ config, host, locator: new StaticChiefLocator(['chief']) })

    // Turn 1: injects time + board via unified layer and sends ack
    const m1 = await bridge.onPreStep({ agent: chief, turn: 1, step: 1, signal: new AbortController().signal }) as Array<{ text: string; kind: string }>
    assert.deepEqual(m1.map((m) => m.kind), ['anywhere-time', 'anywhere-digest'])
    assert.equal(m1[1]!.text, 'BOARD-V1')
    assert.equal(prepares.length, 1)
    for (let i = 0; i < 30 && acks.length < 1; i++) await new Promise((r) => setTimeout(r, 10))
    assert.equal(acks.length, 1)
    assert.equal(acks[0]!.body.receiptId, 'inj_1')
    assert.deepEqual(acks[0]!.body.appliedSections, ['time', 'board'])

    // Turn 2: unchanged board -> only time injected
    const m2 = await bridge.onPreStep({ agent: chief, turn: 2, step: 1, signal: new AbortController().signal }) as Array<{ text: string; kind: string }>
    assert.deepEqual(m2.map((m) => m.kind), ['anywhere-time'])
    assert.equal(prepares[1]!.body.clientState.sectionHashes.board, 'bh-00000001')

    // Turn 3 after compaction -> reset=true forces board re-injection
    bridge.onSessionEvent('chief', { type: 'compaction/end' })
    const m3 = await bridge.onPreStep({ agent: chief, turn: 3, step: 1, signal: new AbortController().signal }) as Array<{ text: string; kind: string }>
    assert.deepEqual(m3.map((m) => m.kind), ['anywhere-time', 'anywhere-digest'])
    assert.equal(prepares[2]!.body.clientState.reset, true)

    // Older Hub returning 404 on /injection/prepare -> degrades cleanly to legacy injectors
    mode = 'not_found'
    const legacyBridge = new AnywhereBridge({ config, host, locator: new StaticChiefLocator(['chief']) })
    const mLegacy = await legacyBridge.onPreStep({ agent: chief, turn: 1, step: 1, signal: new AbortController().signal }) as Array<{ text: string; kind: string }>
    assert.ok(mLegacy.some((m) => m.kind === 'anywhere-digest' && m.text === 'LEGACY-BOARD'))
  } finally {
    await new Promise<void>((r) => srv.close(() => r()))
  }
})

test('bot-host.mjs fetchBotRegistry and resolveBotMetaFromRegistry prefer server Bot Registry with seamless org fallback', async () => {
  const fakeFetch = async (url: string) => {
    assert.match(url, /\/api\/v1\/chief\/bot-registry$/)
    return {
      ok: true,
      async json() {
        return {
          defaultExecutionMode: 'server',
          generatedAt: 1234,
          bots: [
            { id: 'chief', name: 'Anywhere', kind: 'chief', memoryPath: 'bots/chief/memory' },
            {
              id: 'bot_lead',
              name: '研究主管',
              kind: 'custom',
              role: '带队研究',
              reportsTo: 'chief',
              supervisorName: 'Anywhere',
              memoryPath: 'bots/bot_lead/memory',
              profilePath: 'bots/bot_lead/profile',
              executionMode: 'server',
              executorKind: 'dsh-builtin',
              subordinates: [{ id: 'bot_sub', name: '实验助手', kind: 'custom', profilePath: 'bots/bot_sub/profile' }],
            },
          ],
        }
      },
    }
  }
  const snap = await fetchBotRegistry({ hubUrl: 'http://127.0.0.1:4310', chiefToken: 'tok', fetchImpl: fakeFetch as any })
  assert.equal(snap?.defaultExecutionMode, 'server')

  // Server registry wins over stale local bot-org snapshot
  const resolved = resolveBotMetaFromRegistry({
    bot: { id: 'bot_lead', name: '旧名字', brief: '旧职责' },
    fallbackKind: 'custom',
    registrySnapshot: snap,
    orgSnapshot: {
      orgDocPath: 'bots/org',
      chief: { name: 'Anywhere' },
      members: [{ id: 'bot_lead', name: '旧名字', kind: 'custom', reportsTo: 'chief', supervisorName: 'Anywhere' }],
    },
  })
  assert.equal(resolved.botName, '研究主管')
  assert.equal(resolved.role, '带队研究')
  assert.equal(resolved.executionMode, 'server')
  assert.equal(resolved.memoryPath, 'bots/bot_lead/memory')
  assert.equal(resolved.subordinates.length, 1)
  assert.equal(resolved.subordinates[0]!.id, 'bot_sub')

  // When registrySnapshot is unavailable, falls back cleanly to orgSnapshot
  const fallbackMeta = resolveBotMetaFromRegistry({
    bot: { id: 'bot_legacy', name: '兼容Bot', brief: '兼容职责' },
    fallbackKind: 'custom',
    registrySnapshot: null,
    orgSnapshot: {
      orgDocPath: 'bots/org',
      chief: { name: 'Anywhere' },
      members: [{ id: 'bot_legacy', name: '兼容Bot', kind: 'custom', reportsTo: 'chief', supervisorName: 'Anywhere', memoryPath: 'bots/bot_legacy/memory' }],
    },
  })
  assert.equal(fallbackMeta.botName, '兼容Bot')
  assert.equal(fallbackMeta.memoryPath, 'bots/bot_legacy/memory')
  assert.equal(fallbackMeta.reportsTo, 'chief')
})

test('bot-host.mjs reconcileBotFromRegistry syncs name/role/color/instructions/model/effort while protecting Chief sentinel name and unknown provider models', () => {
  const baseInstructions = '你是 AnywhereAI 平台中的下级专项 Bot。'
  const custom = reconcileBotFromRegistry({
    bot: { id: 'bot_1', name: '旧名', brief: '旧职责', color: '#000', model: 'deepseek/deepseek-chat', effort: 'low', instructions: baseInstructions },
    regEntry: {
      id: 'bot_1',
      kind: 'custom',
      name: '新名',
      role: '新职责',
      color: '#43668e',
      model: 'deepseek-reasoner',
      effort: 'high',
      instructions: '只输出中文要点。',
    },
    provider: 'deepseek',
    isChief: false,
    baseInstructions,
    availableModels: ['deepseek-chat', 'deepseek-reasoner'],
  })
  assert.equal(custom.changed, true)
  assert.equal(custom.patch.name, '新名')
  assert.equal(custom.patch.role, '新职责')
  assert.equal(custom.patch.brief, undefined)
  assert.equal(custom.patch.color, '#43668e')
  assert.equal(custom.patch.model, 'deepseek/deepseek-reasoner')
  assert.equal(custom.patch.effort, 'high')
  assert.ok(String(custom.patch.instructions).includes(baseInstructions))
  assert.ok(String(custom.patch.instructions).includes('职责：新职责'))
  assert.ok(String(custom.patch.instructions).includes('只输出中文要点'))

  // Idempotent convergence when DS-Bot already stores 40-char truncated name & 24-char truncated `role` (prevents revision storm).
  const longName = 'session-5e0d484c-1d0d-4aae-ab86-34b6be13151f' // 44 chars
  const longRole = '这是一个超过二十四个字符长度的非常长的Bot职责描述用于验证截断收敛'
  const converged = reconcileBotFromRegistry({
    bot: {
      id: 'bot_long',
      name: longName.slice(0, 40),
      role: longRole.slice(0, 24),
      color: 'deepseek',
      model: 'deepseek/deepseek-chat',
    },
    regEntry: {
      id: 'bot_long',
      kind: 'custom',
      name: longName,
      role: longRole,
      color: 'deepseek',
      model: 'deepseek-chat',
    },
    provider: 'deepseek',
    isChief: false,
    baseInstructions,
    availableModels: ['deepseek-chat'],
  })
  assert.equal(converged.changed, false)
  assert.deepEqual(converged.patch, {})

  // Chief keeps internal sentinel name `Chief` so restart discovery never breaks,
  // and models belonging to another executor (e.g. `claude-sonnet-4-6`) are skipped safely on DSH.
  const chiefSync = reconcileBotFromRegistry({
    bot: { id: 'chief_dsh', name: 'Chief', model: 'deepseek/deepseek-chat', instructions: 'Chief base' },
    regEntry: {
      id: 'chief',
      kind: 'chief',
      name: '小助',
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      instructions: '优先给结论',
    },
    provider: 'deepseek',
    isChief: true,
    baseInstructions: 'Chief base',
    availableModels: ['deepseek-chat', 'deepseek-reasoner'],
  })
  assert.equal(chiefSync.changed, true)
  assert.equal(chiefSync.patch.name, undefined)
  assert.equal(chiefSync.patch.model, undefined)
  assert.equal(chiefSync.patch.effort, 'medium')
  assert.ok(String(chiefSync.patch.instructions).includes('优先给结论'))

  // Built-in system workers (monitor & reporter) reconcile model & effort (including Chief inheritance)
  // while STILL protecting their internal name, role, color, and instructions.
  for (const kind of ['monitor', 'reporter'] as const) {
    const workerSync = reconcileBotFromRegistry({
      bot: { id: `ag_${kind}`, name: kind === 'monitor' ? '信息源Bot' : '简报Bot', model: 'deepseek/deepseek-chat', effort: 'low', instructions: 'worker base' },
      regEntry: {
        id: `ag_${kind}`,
        kind,
        name: '不应该改名',
        role: '不应该改职责',
        color: '#ff0000',
        model: 'deepseek-reasoner',
        effort: 'high',
        instructions: '不应该改指令',
      },
      provider: 'deepseek',
      isChief: false,
      baseInstructions: 'worker base',
      availableModels: ['deepseek-chat', 'deepseek-reasoner'],
    })
    assert.equal(workerSync.changed, true)
    assert.equal(workerSync.patch.model, 'deepseek/deepseek-reasoner')
    assert.equal(workerSync.patch.effort, 'high')
    assert.equal(workerSync.patch.name, undefined)
    assert.equal(workerSync.patch.role, undefined)
    assert.equal(workerSync.patch.color, undefined)
    assert.equal(workerSync.patch.instructions, undefined)
  }
})
