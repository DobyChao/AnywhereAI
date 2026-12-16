import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DeviceNode } from '../src/node.ts'
import { fileTokenStore } from '../src/link/token-store.ts'
import { resolveLocations } from '../src/locations/resolve.ts'
import type { AgentAdapter, CatalogInfo } from '../src/adapters/types.ts'
import { FakeHub } from './helpers/fake-hub.ts'

test('DeviceNode.start() connects online immediately without blocking on slow probeCapabilities/catalog, then enriches via core.node.update', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-fast-start-')))
  const homeDir = join(root, 'home'); mkdirSync(homeDir)
  const workspace = join(root, 'workspace'); mkdirSync(workspace)
  const hub = await FakeHub.start()

  let releaseSlowProbes!: () => void
  const slowGate = new Promise<void>((resolve) => { releaseSlowProbes = resolve })
  let forkCap: 'none' | 'native' = 'none'
  let catalogCalls = 0

  const slowAdapter: AgentAdapter = {
    kind: 'codex',
    async detect() {
      return { found: true, signedIn: 'yes', version: '0.173.0' }
    },
    async probeCapabilities() {
      await slowGate
      forkCap = 'native'
    },
    async listModels() { return [] },
    async catalog(): Promise<CatalogInfo> {
      catalogCalls++
      await slowGate
      return {
        models: [{ id: 'gpt-5.4', name: 'GPT-5.4' }],
        model: 'gpt-5.4',
        canSwitch: true,
        source: 'runtime',
      }
    },
    capabilities: () => ({
      fork: forkCap,
      ask: forkCap === 'native' ? ['fork'] : [],
      steer: true,
      queue: { supported: true, durable: false },
      withdraw: false,
      discover: true,
    }),
    dispose: async () => undefined,
    open: async () => { throw new Error('not opened in test') },
  }

  const locations = resolveLocations({
    homeDir,
    userDataDir: join(root, 'shell'),
    args: { home: join(root, 'data'), vault: join(root, 'vault'), workspace },
  })
  const node = new DeviceNode({
    hubUrl: hub.url,
    homeDir,
    stateDir: join(root, 'state'),
    locations,
    store: fileTokenStore(join(root, 'state', 'token')),
    device: { name: 'fast-mac', platform: 'macos', os: { name: 'darwin' }, app: { name: 'AnywhereAI', version: '0.1.2' } },
    agents: [{ id: 'codex', name: 'Codex', adapter: slowAdapter }],
  })

  try {
    hub.pairCodes.add('fast-code-1234')
    await node.link.pair('fast-code-1234')
    const t0 = Date.now()
    await node.start()
    const deadline = Date.now() + 2_000
    while (node.link.state() !== 'online' && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15))
    }
    const elapsed = Date.now() - t0
    assert.equal(node.link.state(), 'online', 'DeviceNode must reach online immediately without waiting for slow probes')
    assert.ok(elapsed < 1_500, `Expected fast online connect (<1500ms), got ${elapsed}ms`)

    const initialHello = hub.hellos.at(-1)
    assert.ok(initialHello, 'Hub should receive initial core.hello')
    const initialHelloNode = initialHello.node as { agents?: Array<{ state?: string; engine?: { version?: string } }> }
    assert.equal(initialHelloNode.agents?.[0]?.state, 'ready')
    assert.equal(initialHelloNode.agents?.[0]?.engine?.version, '0.173.0')

    // Release slow probes and verify background enrichment pushes core.node.update
    releaseSlowProbes()
    const enrichDeadline = Date.now() + 2_000
    while (Date.now() < enrichDeadline) {
      const latest = hub.updates.at(-1) as { agents?: Array<{ engine?: { model?: string }; capabilities?: { fork?: string } }> } | undefined
      if (latest?.agents?.[0]?.engine?.model === 'gpt-5.4' && latest.agents?.[0]?.capabilities?.fork === 'native') break
      await new Promise((r) => setTimeout(r, 20))
    }
    const enriched = hub.updates.at(-1) as { agents?: Array<{ engine?: { model?: string }; capabilities?: { fork?: string } }> } | undefined
    assert.equal(enriched?.agents?.[0]?.engine?.model, 'gpt-5.4')
    assert.equal(enriched?.agents?.[0]?.capabilities?.fork, 'native')

    // Concurrent on-demand catalog call reuses the cache/in-flight probe without spawning a second CLI
    const cat = await node.agentCatalog('codex')
    assert.equal(cat.model, 'gpt-5.4')
    assert.equal(catalogCalls, 1)
  } finally {
    releaseSlowProbes()
    await node.stop().catch(() => undefined)
    await hub.close().catch(() => undefined)
    rmSync(root, { recursive: true, force: true })
  }
})

test('mid-handshake capability discovery flushes core.node.update AFTER adopting Hub nodeRevision watermark', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-fast-start-race-')))
  const homeDir = join(root, 'home'); mkdirSync(homeDir)
  const workspace = join(root, 'workspace'); mkdirSync(workspace)
  const hub = await FakeHub.start()
  hub.nodeRevision = 25
  hub.enforceNodeRevisionGate = true

  let releaseHello!: () => void
  let helloReceived!: () => void
  const helloReceivedPromise = new Promise<void>((resolve) => { helloReceived = resolve })
  hub.beforeHelloReply = () => {
    helloReceived()
    return new Promise<void>((resolve) => { releaseHello = resolve })
  }

  let probeDone!: () => void
  const probeDonePromise = new Promise<void>((resolve) => { probeDone = resolve })
  let forkCap: 'none' | 'native' = 'none'
  const capListeners = new Set<() => void>()

  const acpLikeAdapter: AgentAdapter = {
    kind: 'acp:antigravity',
    async detect() {
      return { found: true, signedIn: 'yes', version: '1.5.26' }
    },
    async probeCapabilities() {
      // Finish AFTER core.hello has been transmitted (with fork: 'none') and BEFORE core.hello returns.
      await helloReceivedPromise
      forkCap = 'native'
      for (const cb of capListeners) cb()
      probeDone()
    },
    onCapabilitiesChanged(cb) {
      capListeners.add(cb)
      return () => { capListeners.delete(cb) }
    },
    async listModels() { return [] },
    async catalog(): Promise<CatalogInfo> {
      return { models: [], canSwitch: false, source: 'runtime' }
    },
    capabilities: () => ({
      fork: forkCap,
      ask: forkCap === 'native' ? ['fork'] : [],
      steer: false,
      queue: { supported: true, durable: false },
      withdraw: false,
      discover: true,
    }),
    dispose: async () => undefined,
    open: async () => { throw new Error('not opened in test') },
  }

  const locations = resolveLocations({
    homeDir,
    userDataDir: join(root, 'shell'),
    args: { home: join(root, 'data'), vault: join(root, 'vault'), workspace },
  })
  const node = new DeviceNode({
    hubUrl: hub.url,
    homeDir,
    stateDir: join(root, 'state'),
    locations,
    store: fileTokenStore(join(root, 'state', 'token')),
    device: { name: 'race-mac', platform: 'macos', os: { name: 'darwin' }, app: { name: 'AnywhereAI', version: '0.1.3' } },
    agents: [{ id: 'antigravity', name: 'Antigravity', adapter: acpLikeAdapter }],
  })

  try {
    hub.pairCodes.add('race-code-1234')
    await node.link.pair('race-code-1234')
    await node.start()
    await probeDonePromise
    // Capability discovery completed while core.hello was in-flight (nodeUpdatePending=true). Now release core.hello.
    releaseHello()

    const deadline = Date.now() + 2_000
    while (Date.now() < deadline) {
      const accepted = hub.acceptedUpdates.at(-1) as { revision?: number; agents?: Array<{ capabilities?: { fork?: string } }> } | undefined
      if (accepted?.agents?.[0]?.capabilities?.fork === 'native') break
      await new Promise((r) => setTimeout(r, 15))
    }
    const accepted = hub.acceptedUpdates.at(-1) as { revision?: number; agents?: Array<{ capabilities?: { fork?: string } }> } | undefined
    assert.ok(accepted, 'flushed core.node.update must pass the Hub node_rev gate on first attempt')
    assert.equal(accepted.agents?.[0]?.capabilities?.fork, 'native')
    assert.ok((accepted.revision ?? 0) > 25, `expected revision > 25, got ${String(accepted.revision)}`)
    assert.equal(hub.updates.length, 1, 'onHello ran before setState(online), so no stale update was sent first')
  } finally {
    releaseHello?.()
    await node.stop().catch(() => undefined)
    await hub.close().catch(() => undefined)
    rmSync(root, { recursive: true, force: true })
  }
})

test('DeviceNode self-heals when an older Hub omits nodeRevision from core.hello and drops the first stale core.node.update', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-fast-start-legacy-')))
  const homeDir = join(root, 'home'); mkdirSync(homeDir)
  const workspace = join(root, 'workspace'); mkdirSync(workspace)
  const hub = await FakeHub.start()
  hub.nodeRevision = 30
  hub.omitHelloNodeRevision = true
  hub.enforceNodeRevisionGate = true

  let releaseProbe!: () => void
  const probeGate = new Promise<void>((resolve) => { releaseProbe = resolve })
  let forkCap: 'none' | 'native' = 'none'

  const acpLikeAdapter: AgentAdapter = {
    kind: 'acp:antigravity',
    async detect() {
      return { found: true, signedIn: 'yes', version: '1.5.26' }
    },
    async probeCapabilities() {
      await probeGate
      forkCap = 'native'
    },
    async listModels() { return [] },
    async catalog(): Promise<CatalogInfo> {
      return { models: [], canSwitch: false, source: 'runtime' }
    },
    capabilities: () => ({
      fork: forkCap,
      ask: forkCap === 'native' ? ['fork'] : [],
      steer: false,
      queue: { supported: true, durable: false },
      withdraw: false,
      discover: true,
    }),
    dispose: async () => undefined,
    open: async () => { throw new Error('not opened in test') },
  }

  const locations = resolveLocations({
    homeDir,
    userDataDir: join(root, 'shell'),
    args: { home: join(root, 'data'), vault: join(root, 'vault'), workspace },
  })
  const node = new DeviceNode({
    hubUrl: hub.url,
    homeDir,
    stateDir: join(root, 'state'),
    locations,
    store: fileTokenStore(join(root, 'state', 'token')),
    device: { name: 'legacy-mac', platform: 'macos', os: { name: 'darwin' }, app: { name: 'AnywhereAI', version: '0.1.3' } },
    agents: [{ id: 'antigravity', name: 'Antigravity', adapter: acpLikeAdapter }],
  })

  try {
    hub.pairCodes.add('legacy-code-1234')
    await node.link.pair('legacy-code-1234')
    await node.start()
    const onlineDeadline = Date.now() + 2_000
    while (node.link.state() !== 'online' && Date.now() < onlineDeadline) {
      await new Promise((r) => setTimeout(r, 15))
    }
    assert.equal(node.link.state(), 'online')

    // Release capability probe: first core.node.update has revision 2 (< 30) and is rejected with { revision: 30 };
    // pushNodeUpdate must adopt 31 and retry so fork: 'native' lands on the Hub.
    releaseProbe()
    const deadline = Date.now() + 2_000
    while (Date.now() < deadline) {
      const accepted = hub.acceptedUpdates.at(-1) as { revision?: number; agents?: Array<{ capabilities?: { fork?: string } }> } | undefined
      if (accepted?.agents?.[0]?.capabilities?.fork === 'native') break
      await new Promise((r) => setTimeout(r, 15))
    }
    const accepted = hub.acceptedUpdates.at(-1) as { revision?: number; agents?: Array<{ capabilities?: { fork?: string } }> } | undefined
    assert.ok(accepted, 'DeviceNode must self-heal and retry core.node.update with revision > Hub watermark')
    assert.equal(accepted.agents?.[0]?.capabilities?.fork, 'native')
    assert.equal(accepted.revision, 31)
    assert.equal(hub.updates.length, 2, 'first stale update + one watermark-bumped retry')
  } finally {
    releaseProbe?.()
    await node.stop().catch(() => undefined)
    await hub.close().catch(() => undefined)
    rmSync(root, { recursive: true, force: true })
  }
})

test('DeviceNode.agentCatalog preserves last known non-empty catalogue on transient refresh timeout or error', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-catalog-preserve-')))
  const homeDir = join(root, 'home'); mkdirSync(homeDir)
  const workspace = join(root, 'workspace'); mkdirSync(workspace)
  const hub = await FakeHub.start()

  let mode: 'ok' | 'hang' | 'throw' = 'ok'
  let releaseHang: (() => void) | undefined
  const adapter: AgentAdapter = {
    kind: 'acp:antigravity',
    detect: async () => ({ found: true, signedIn: 'yes' }),
    listModels: async () => [],
    async catalog(): Promise<CatalogInfo> {
      if (mode === 'hang') {
        await new Promise<void>((resolve) => { releaseHang = resolve })
      }
      if (mode === 'throw') {
        throw new Error('transient probe failure')
      }
      return {
        models: [
          { id: 'gemini-4-neon', name: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
          { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
        ],
        model: 'gemini-4-neon',
        effort: 'high',
        canSwitch: true,
        source: 'runtime',
      }
    },
    capabilities: () => ({ fork: 'native', ask: ['fork'], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: true }),
    dispose: async () => undefined,
    open: async () => { throw new Error('not opened in test') },
  }

  const node = new DeviceNode({
    hubUrl: hub.url,
    homeDir,
    stateDir: join(root, 'state'),
    locations: resolveLocations({ homeDir, userDataDir: join(root, 'shell'), args: { home: join(root, 'data'), vault: join(root, 'vault'), workspace } }),
    store: fileTokenStore(join(root, 'state', 'token')),
    device: { name: 'mac-catalog', platform: 'macos', os: { name: 'darwin' }, app: { name: 'AnywhereAI', version: '0.1.5' } },
    agents: [{ id: 'antigravity', name: 'Antigravity', adapter }],
  })

  try {
    const first = await node.agentCatalog('antigravity')
    assert.equal(first.models.length, 2)
    assert.equal(first.model, 'gemini-4-neon')

    // Expire catalogCache so the next call triggers a refresh probe, then simulate a timeout
    ;(node as unknown as { catalogCache: Map<string, { at: number; catalog: unknown }> }).catalogCache.delete('antigravity')
    mode = 'hang'
    const onTimeout = await node.agentCatalog('antigravity', { timeoutMs: 35 })
    assert.equal(onTimeout.models.length, 2, 'transient timeout must preserve previously discovered models instead of degrading to []')
    assert.equal(onTimeout.model, 'gemini-4-neon')
    releaseHang?.()

    // Simulate an exception on refresh: must also preserve lastGoodCatalog
    ;(node as unknown as { catalogCache: Map<string, { at: number; catalog: unknown }> }).catalogCache.delete('antigravity')
    mode = 'throw'
    const onThrow = await node.agentCatalog('antigravity', { timeoutMs: 35 })
    assert.equal(onThrow.models.length, 2, 'transient probe error must preserve previously discovered models')

    // Explicit bypassCache (used by recheckAgents) still reports degraded empty state truthfully
    const bypassed = await node.agentCatalog('antigravity', { bypassCache: true, timeoutMs: 35 })
    assert.equal(bypassed.models.length, 0)
  } finally {
    releaseHang?.()
    await node.stop().catch(() => undefined)
    await hub.close().catch(() => undefined)
    rmSync(root, { recursive: true, force: true })
  }
})
