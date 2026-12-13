// A restarted/rebuilt device must not keep serving the previous process's `node.hello` (2026-11-22 bugfix round).
// Node revisions restart at 1 per process; only `core.node.update` is ordered by revision, the first hello is authoritative.
import { test, after, before } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, nodeHello, TestDevice, type Env } from './helpers.ts'

let env: Env, dev: TestDevice, devId: string, token: string
before(async () => {
  env = await makeEnv()
  const p = await env.pairDevice('hello-rev'); devId = p.deviceId; token = p.token
  dev = new TestDevice(env, token, 'hello-rev')
  dev.agents = [{ id: 'a-old', kind: 'cli', state: 'ready', engine: { runtime: 'claude' }, capabilities: { fork: 'none', ask: ['digest'], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false } }]
  dev.tools = [{ name: 'old.tool', tier: 'read', scope: 'device', schema: {} }]
  await dev.connect({ revision: 9 })
})
after(async () => { dev.close(); await env.close() })

test('hello of a new connection replaces a higher revision from the previous process', async () => {
  const before = (await env.http('GET', '/api/v1/devices')).body.devices.find((d: { id: string }) => d.id === devId)
  assert.deepEqual(before.tools.map((t: { name: string }) => t.name), ['old.tool'])

  dev.close()
  const again = new TestDevice(env, token, 'hello-rev')
  const baseAgent = { id: 'a-new', kind: 'cli', state: 'ready', engine: { runtime: 'claude' }, capabilities: { fork: 'none', ask: ['digest'], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false } }
  const forkAgent = { ...baseAgent, capabilities: { ...baseAgent.capabilities, fork: 'native', ask: ['fork'] } }
  again.agents = [baseAgent]
  again.tools = [{ name: 'fs.read', tier: 'read', scope: 'workspace', schema: {}, description: 'read a file' }]
  const helloRes = await again.connect({ revision: 1 })
  try {
    assert.equal(helloRes.nodeRevision, 9, 'core.hello must report the durable hub node_rev watermark so restarted nodes adopt it')
    const after = (await env.http('GET', '/api/v1/devices')).body.devices.find((d: { id: string }) => d.id === devId)
    assert.deepEqual(after.tools.map((t: { name: string }) => t.name), ['fs.read'], 'stale hello kept: ' + JSON.stringify(after.tools))
    assert.deepEqual(after.agents.map((a: { id: string }) => a.id), ['a-new'])

    // A stale core.node.update below the watermark is ignored and returns the current watermark.
    const staleUpdate = await again.rpc('core.node.update', {
      node: nodeHello('hello-rev', 2, [forkAgent], again.tools),
    })
    assert.equal(staleUpdate.revision, 9)
    const stillNone = (await env.http('GET', '/api/v1/agents')).body.agents.find((a: { id: string; deviceId: string }) => a.id === 'a-new' && a.deviceId === devId)
    assert.equal(stillNone?.capabilities?.fork, 'none')

    // Adopting helloRes.nodeRevision + 1 allows background capability discovery (e.g. ACP fork: 'native') to land.
    const nextRev = (helloRes.nodeRevision as number) + 1
    const goodUpdate = await again.rpc('core.node.update', {
      node: nodeHello('hello-rev', nextRev, [forkAgent], again.tools),
    })
    assert.equal(goodUpdate.revision, nextRev)
    const promoted = (await env.http('GET', '/api/v1/agents')).body.agents.find((a: { id: string; deviceId: string }) => a.id === 'a-new' && a.deviceId === devId)
    assert.equal(promoted?.capabilities?.fork, 'native')
  } finally { again.close() }
})
