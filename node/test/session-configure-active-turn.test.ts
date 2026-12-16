/**
 * Issue #29: `node.session.configure` active-turn conflict semantics.
 * Verifies structured `{ reason: 'turn_active', field }` details for every runtime field,
 * non-disruptive title/no-op allowance during active turns, `session_archived` reason,
 * and clean execution once the turn finishes.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DeviceNode } from '../src/node.ts'
import { DraftEmitter } from '../src/adapters/emitter.ts'
import type { AgentAdapter, CatalogInfo } from '../src/adapters/types.ts'
import { resolveLocations } from '../src/locations/resolve.ts'
import { fileTokenStore } from '../src/link/token-store.ts'
import { FakeHub, waitFor } from './helpers/fake-hub.ts'

async function setup(configure?: AgentAdapter['configure']) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-cfg-active-')))
  const homeDir = join(root, 'home'); mkdirSync(homeDir)
  const workspace = join(root, 'workspace'); mkdirSync(workspace)
  const other = join(root, 'other'); mkdirSync(other)
  const hub = await FakeHub.start()
  const emitters = new Map<string, DraftEmitter>()
  const pendingBySession = new Map<string, number>()

  const adapter: AgentAdapter = {
    kind: 'fake',
    ...(configure ? { configure } : {}),
    detect: async () => ({ found: true, signedIn: 'yes' }),
    listModels: async () => [],
    catalog: async (): Promise<CatalogInfo> => ({
      models: [{ id: 'm1', name: 'M1', efforts: ['low', 'high'], defaultEffort: 'low' }, { id: 'm2', name: 'M2' }],
      model: 'm1',
      source: 'runtime',
      canSwitch: true,
    }),
    capabilities: () => ({ fork: 'none', ask: ['digest'], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false }),
    dispose: async () => undefined,
    async open(o) {
      const emitter = new DraftEmitter(o.sessionId)
      emitters.set(o.sessionId, emitter)
      pendingBySession.set(o.sessionId, 0)
      return {
        sessionId: o.sessionId,
        engineRef: () => o.engineRef ?? 'native-1',
        whenEngineRef: async () => o.engineRef ?? 'native-1',
        state: () => 'idle',
        canSteer: () => false,
        activeTasks: () => 0,
        pendingRequests: () => pendingBySession.get(o.sessionId) ?? 0,
        onEvent: (cb) => emitter.onEvent(cb),
        prompt: async (inputId: string, text: string) => {
          emitter.emit({ kind: 'user_message', input: text, inputId, evidence: 'acknowledged' })
          emitter.emit({ kind: 'turn_started' })
        },
        cancel: async () => undefined,
        answer: async () => false,
        close: async () => undefined,
      }
    },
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
    device: { name: 'test', platform: 'linux', os: { name: 'test' }, app: { name: 'test', version: '0' } },
    agents: [{ id: 'a1', name: 'A1', adapter }],
    backoff: { baseMs: 20, capMs: 100 },
  })
  hub.pairCodes.add('cfg-active-code-1234')
  await node.link.pair('cfg-active-code-1234')
  await node.start()
  await waitFor(() => hub.hellos.length > 0, 6000, 'hello')
  return { root, workspace, other, hub, node, emitters, pendingBySession }
}

test('node.session.configure throws E_CONFLICT with reason=turn_active and exact field for every runtime field during active turn', async () => {
  const { root, workspace, other, hub, node, emitters, pendingBySession } = await setup()
  try {
    await hub.call('node.session.open', {
      sessionId: 'ACT-1',
      agentId: 'a1',
      mode: 'new',
      cwd: workspace,
      writes: true,
      permissionMode: 'write',
      model: 'm1',
      effort: 'low',
      modeId: 'session',
      planMode: false,
    })
    await hub.call('node.session.send', {
      sessionId: 'ACT-1',
      inputId: '00000000-0000-4000-8000-000000000101',
      text: 'long turn',
      when: 'now',
    })
    await waitFor(() => node.sessionMeta('ACT-1')?.state === 'running', 4000, 'running')

    const cases: Array<{ patch: Record<string, unknown>; expectedField: string }> = [
      { patch: { permissionMode: 'read' }, expectedField: 'permissionMode' },
      { patch: { model: 'm2' }, expectedField: 'model' },
      { patch: { effort: 'high' }, expectedField: 'effort' },
      { patch: { modeId: 'ask', planMode: false }, expectedField: 'modeId' },
      { patch: { planMode: true }, expectedField: 'planMode' },
      { patch: { cwd: other }, expectedField: 'cwd' },
      { patch: { noProject: true }, expectedField: 'cwd' },
    ]
    for (const c of cases) {
      await assert.rejects(
        hub.call('node.session.configure', { sessionId: 'ACT-1', ...c.patch }),
        (e: any) => e?.code === 'E_CONFLICT'
          && e?.details?.reason === 'turn_active'
          && e?.details?.field === c.expectedField,
        `expected turn_active E_CONFLICT for field=${c.expectedField}`,
      )
    }

    // Non-disruptive title update and no-op configure remain allowed during an active turn.
    const renamed = await hub.call('node.session.configure', { sessionId: 'ACT-1', title: 'Renamed mid-turn' })
    assert.equal(renamed.session.title, 'Renamed mid-turn')
    const noop = await hub.call('node.session.configure', { sessionId: 'ACT-1', permissionMode: 'write', model: 'm1' })
    assert.equal(noop.session.model, 'm1')

    // Pending approval also reports turn_active conflict even when meta state is idle if pendingRequests > 0.
    emitters.get('ACT-1')!.emit({ kind: 'turn_ended', outcome: { kind: 'completed' } })
    await waitFor(() => node.sessionMeta('ACT-1')?.state === 'idle', 4000, 'idle meta')
    pendingBySession.set('ACT-1', 1)
    await assert.rejects(
      hub.call('node.session.configure', { sessionId: 'ACT-1', permissionMode: 'read' }),
      (e: any) => e?.code === 'E_CONFLICT'
        && e?.details?.reason === 'turn_active'
        && e?.details?.field === 'permissionMode',
    )

    // Once pendingRequests clears and session is idle, configure succeeds cleanly.
    pendingBySession.set('ACT-1', 0)
    const applied = await hub.call('node.session.configure', {
      sessionId: 'ACT-1',
      permissionMode: 'read',
      model: 'm2',
      effort: 'high',
    })
    assert.equal(applied.session.permissionMode, 'read')
    assert.equal(applied.session.model, 'm2')
    assert.equal(applied.session.effort, 'high')

    // Archived session reports reason=session_archived.
    await hub.call('node.session.archive', { sessionId: 'ACT-1' })
    await assert.rejects(
      hub.call('node.session.configure', { sessionId: 'ACT-1', model: 'm1' }),
      (e: any) => e?.code === 'E_CONFLICT' && e?.details?.reason === 'session_archived',
    )
  } finally {
    await node.stop()
    await hub.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('configure reports unsupported model or effort to the Hub without committing rejected metadata', async () => {
  const { root, workspace, hub, node } = await setup(async ({ model }) => {
    throw Object.assign(new Error('rejected'), { code: model === 'bad' ? 'E_MODEL_UNSUPPORTED' : 'E_EFFORT_UNSUPPORTED' })
  })
  try {
    const sessionId = randomUUID()
    await hub.call('node.session.open', { sessionId, agentId: 'a1', mode: 'new', cwd: workspace, writes: false, model: 'm1', effort: 'low' })
    for (const [patch, reason] of [[{ model: 'bad' }, 'E_MODEL_UNSUPPORTED'], [{ effort: 'bad' }, 'E_EFFORT_UNSUPPORTED']] as const) {
      await assert.rejects(hub.call('node.session.configure', { sessionId, ...patch }),
        (e: any) => e.code === 'E_VALIDATION' && e.details?.reason === reason)
    }
    assert.equal(node.sessionMeta(sessionId)?.model, 'm1')
    assert.equal(node.sessionMeta(sessionId)?.effort, 'low')
  } finally {
    await node.stop()
    await hub.close()
    rmSync(root, { recursive: true, force: true })
  }
})
