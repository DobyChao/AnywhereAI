import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  DeviceNode,
  DraftEmitter,
  isReservedBuiltinAgentId,
  readPersistedCliAgents,
  resolveLocations,
  scanHostCliAgents,
  writePersistedCliAgents,
  type AgentAdapter,
  type AdapterSession,
  type OpenOptions,
  type StoredCredentials,
  type TokenStore,
} from '../src/index.ts'

function makeMemoryTokenStore(initial: StoredCredentials): TokenStore {
  let creds: StoredCredentials | undefined = { ...initial }
  return {
    load: () => creds,
    save: (c) => { creds = { ...c } },
    clear: () => { creds = undefined },
  }
}

function makeStubAdapter(kind: string): AgentAdapter & { disposed: boolean } {
  const adapter: AgentAdapter & { disposed: boolean } = {
    kind,
    disposed: false,
    detect: async () => ({ found: true, signedIn: 'yes', version: '1.0.0-stub' }),
    listModels: async () => [{ id: `${kind}-m1`, name: `${kind} Model 1`, efforts: ['low', 'high'] }],
    capabilities: () => ({
      fork: 'none',
      ask: ['digest'],
      steer: false,
      queue: { supported: true, durable: false },
      withdraw: false,
      discover: false,
      mcpServers: true,
      ...(kind === 'acp' ? { transport: 'acp' as const } : {}),
    }),
    open: async (opts: OpenOptions): Promise<AdapterSession> => {
      const emitter = new DraftEmitter(opts.sessionId)
      let closed = false
      const ref = opts.engineRef ?? `${kind}_ref_${opts.sessionId}`
      return {
        sessionId: opts.sessionId,
        engineRef: () => ref,
        whenEngineRef: async () => ref,
        canSteer: () => false,
        activeTasks: () => 0,
        pendingRequests: () => 0,
        state: () => (closed ? 'closed' : 'idle'),
        onEvent: (fn) => emitter.onEvent(fn),
        prompt: async (inputId, text) => {
          emitter.emit({ kind: 'user_message', inputId, input: text, evidence: 'acknowledged' })
          emitter.emit({ kind: 'turn_started' })
          emitter.emit({ kind: 'text_delta', text: `OK:${kind}` })
          emitter.emit({ kind: 'turn_ended', outcome: { kind: 'completed' } })
        },
        answer: async () => false,
        cancel: async () => {},
        close: async () => { closed = true },
      }
    },
    dispose: async () => { adapter.disposed = true },
  }
  return adapter
}

test('scanHostCliAgents discovers CLIs under custom cliHomeDir and extraSearchDirs even with empty PATH', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'aa-cli-scan-'))
  try {
    const cliHome = join(tmp, 'chief-home')
    const agyBinDir = join(cliHome, '.gemini', 'bin')
    const extraBinDir = join(tmp, 'extra-bin')
    mkdirSync(agyBinDir, { recursive: true })
    mkdirSync(extraBinDir, { recursive: true })

    // Create tiny executable stub `agy` returning version & model list
    const agyBin = join(agyBinDir, 'agy')
    writeFileSync(
      agyBin,
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "agy 1.5.28"; exit 0; fi\nif [ "$1" = "models" ]; then echo "gemini-3-pro   Gemini 3 Pro"; exit 0; fi\nexit 0\n',
      { mode: 0o755 },
    )
    chmodSync(agyBin, 0o755)

    // Create tiny executable stub `codex` returning version
    const codexBin = join(extraBinDir, 'codex')
    writeFileSync(
      codexBin,
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "codex-cli 0.173.0"; exit 0; fi\nexit 0\n',
      { mode: 0o755 },
    )
    chmodSync(codexBin, 0o755)

    const scanned = await scanHostCliAgents({
      homeDir: cliHome,
      extraSearchDirs: [extraBinDir],
      searchPath: '',
      skipShellRefresh: true,
      selectedIds: ['antigravity'],
      includeMissing: true,
    })

    const agy = scanned.find((a) => a.id === 'antigravity')
    assert.ok(agy, 'expected antigravity in scan results')
    assert.equal(agy.installed, true)
    assert.equal(agy.path, agyBin)
    assert.equal(agy.selected, true)
    assert.equal(agy.readiness, 'ready')
    assert.equal(agy.signedIn, 'yes')
    assert.equal(agy.transport, 'acp')
    assert.ok(agy.version?.includes('1.5.28'))

    const codex = scanned.find((a) => a.id === 'codex')
    assert.ok(codex, 'expected codex in scan results')
    assert.equal(codex.installed, true)
    assert.equal(codex.path, codexBin)
    assert.equal(codex.selected, false)

    // Reserved built-in ids are never exposed in CLI scan
    assert.equal(isReservedBuiltinAgentId('dsh'), true)
    assert.equal(isReservedBuiltinAgentId('chief'), true)
    assert.equal(isReservedBuiltinAgentId('antigravity'), false)
    assert.equal(scanned.some((a) => a.id === 'dsh' || a.id === 'chief'), false)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('DeviceNode cliAgentHost advertises capability, hot-enables/disables without touching Chief, rejects uninstalled/reserved ids, and restores on restart', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'aa-cli-host-node-'))
  try {
    const stateDir = join(tmp, 'state')
    const cliHome = join(tmp, 'cli-home')
    const ws = join(tmp, 'ws')
    mkdirSync(stateDir, { recursive: true })
    mkdirSync(cliHome, { recursive: true })
    mkdirSync(ws, { recursive: true })

    const chiefAdapter = makeStubAdapter('dsh')
    const builtAdapters = new Map<string, AgentAdapter & { disposed: boolean }>()

    const makeNode = () =>
      new DeviceNode({
        hubUrl: 'ws://127.0.0.1:1/api/v1/link',
        stateDir,
        homeDir: cliHome,
        locations: resolveLocations({ args: { home: join(tmp, 'aa-home'), vault: join(tmp, 'vault'), workspace: ws }, homeDir: cliHome, userDataDir: join(tmp, 'ud') }),
        store: makeMemoryTokenStore({ deviceId: 'dev_srv_test', deviceToken: 'tok_test', hubUrl: 'ws://127.0.0.1:1/api/v1/link' }),
        device: { id: 'dev_srv_test', name: 'AnywhereAI Super Agent', platform: 'linux', os: { name: 'linux' }, app: { name: 'AnywhereAI Chief', version: '0.1.2' } },
        capabilities: ['chief', 'dsh-host', 'server-bot-host'],
        agents: [{ id: 'chief', name: 'Anywhere', kind: 'super', adapter: chiefAdapter }],
        authRecheckIntervalMs: 0,
        cliAgentHost: {
          enabled: true,
          cliHomeDir: cliHome,
          scanImpl: async (opts) => [
            {
              id: 'antigravity',
              name: 'Antigravity',
              command: 'agy',
              installed: true,
              path: '/usr/local/bin/agy',
              version: '1.5.28',
              selected: (opts.selectedIds ?? []).includes('antigravity'),
              readiness: 'ready',
              configured: true,
              signedIn: 'yes',
              transport: 'acp',
            },
            {
              id: 'gemini',
              name: 'Gemini CLI',
              command: 'gemini',
              installed: false,
              selected: false,
              readiness: 'unavailable',
              configured: false,
              transport: 'acp',
              installHint: 'npm install -g @google/gemini-cli',
            },
          ],
          buildAgentImpl: (id) => {
            const ad = makeStubAdapter('acp')
            builtAdapters.set(id, ad)
            return { id, name: 'Antigravity', kind: 'cli', adapter: ad }
          },
        },
      })

    const node1 = makeNode()
    await node1.refreshAgents({ fast: true })

    // 1. Hello advertises `cli-agent-host` and starts with only `chief`
    const hello1 = node1.buildHello()
    assert.ok(Array.isArray(hello1.meta?.capabilities))
    assert.ok(hello1.meta.capabilities.includes('cli-agent-host'))
    assert.deepEqual(hello1.agents.map((a) => a.id), ['chief'])

    // 2. Scan returns installed antigravity + missing gemini + cliHomeDir
    const scan1 = await node1.scanCliAgents({ force: true })
    assert.equal(scan1.cliHomeDir, cliHome)
    assert.deepEqual(scan1.enabledIds, [])
    assert.equal(scan1.agents.find((a) => a.id === 'antigravity')?.installed, true)

    // 3. Rejects uninstalled agent with E_AGENT_UNAVAILABLE and reserved id with E_VALIDATION
    await assert.rejects(
      () => node1.setEnabledCliAgents({ add: ['gemini'] }),
      (e: any) => e?.code === 'E_AGENT_UNAVAILABLE',
    )
    await assert.rejects(
      () => node1.setEnabledCliAgents({ remove: ['chief'] }),
      (e: any) => e?.code === 'E_VALIDATION',
    )

    // 4. Hot-enable antigravity WITHOUT touching Chief
    const enabled = await node1.setEnabledCliAgents({ add: ['antigravity'] })
    assert.deepEqual(enabled.enabledIds, ['antigravity'])
    assert.deepEqual(enabled.addedIds, ['antigravity'])
    assert.equal(chiefAdapter.disposed, false)
    assert.deepEqual(node1.buildHello().agents.map((a) => a.id), ['chief', 'antigravity'])

    // Persisted cleanly on disk
    const persisted = readPersistedCliAgents(join(stateDir, 'cli-agents.json'))
    assert.deepEqual(persisted.enabledIds, ['antigravity'])

    // 5. Simulate restart: fresh DeviceNode auto-restores `antigravity` from cli-agents.json!
    const node2 = makeNode()
    await node2.refreshAgents({ fast: true })
    assert.deepEqual(node2.buildHello().agents.map((a) => a.id), ['chief', 'antigravity'])

    // 6. Hot-disable antigravity disposes ONLY antigravity, never Chief
    const agyAdapterRef = builtAdapters.get('antigravity')!
    const disabled = await node2.setEnabledCliAgents({ remove: ['antigravity'] })
    assert.deepEqual(disabled.enabledIds, [])
    assert.deepEqual(disabled.removedIds, ['antigravity'])
    assert.equal(agyAdapterRef.disposed, true)
    assert.equal(chiefAdapter.disposed, false)
    assert.deepEqual(node2.buildHello().agents.map((a) => a.id), ['chief'])

    // Persistence helper round-trip strips reserved ids
    writePersistedCliAgents(join(stateDir, 'cli-agents.json'), { enabledIds: ['dsh', 'antigravity'], customAcpAgents: [] })
    assert.deepEqual(readPersistedCliAgents(join(stateDir, 'cli-agents.json')).enabledIds, ['antigravity'])
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
