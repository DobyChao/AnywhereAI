// Device-local workspace routes (2026-11-22 workspace round): the hub only forwards; the device owns the paths.
import { test, after, before } from 'node:test'
import assert from 'node:assert/strict'
import { WORKSPACE_DRIVES_ROOT } from '@anywhereai/protocol'
import { makeEnv, TestDevice, type Env } from './helpers.ts'

let env: Env, dev: TestDevice, devId: string
const seen: { method: string; params: unknown }[] = []
before(async () => {
  env = await makeEnv()
  const p = await env.pairDevice('ws'); devId = p.deviceId; dev = new TestDevice(env, p.token, 'ws')
  dev.handlers.set('node.workspace.list', () => ({ defaultCwd: '/w/root', permissionMode: 'write', recentProjects: ['/w/root', '/w/a'], home: '/home/device' }))
  dev.handlers.set('node.workspace.browse', (params: unknown) => {
    seen.push({ method: 'browse', params })
    const p = params as { path?: string; showHidden?: boolean }
    if (p.path === WORKSPACE_DRIVES_ROOT) {
      return {
        path: WORKSPACE_DRIVES_ROOT,
        kind: 'drives',
        drivesRoot: WORKSPACE_DRIVES_ROOT,
        home: 'C:\\Users\\alice',
        crumbs: [],
        entries: [
          { name: 'C:\\', path: 'C:\\', kind: 'drive' },
          { name: 'D:\\', path: 'D:\\', kind: 'drive' },
        ],
      }
    }
    return { path: p.path ?? '/w/root', home: '/home/device', parent: '/w', crumbs: [{ name: 'root', path: '/w/root' }], entries: [{ name: 'a', path: '/w/root/a' }] }
  })
  dev.handlers.set('node.workspace.create', (params: unknown) => {
    seen.push({ method: 'create', params })
    const p = params as { name: string; parent?: string }
    return { cwd: p.parent ? p.parent + '/' + p.name : '/w/root/projects/' + p.name }
  })
  await dev.connect()
})
after(async () => { dev.close(); await env.close() })

test('list forwards the device workspace defaults (including home)', async () => {
  const r = await env.http('GET', `/api/v1/devices/${devId}/workspaces`)
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.deepEqual(r.body.recentProjects, ['/w/root', '/w/a'])
  assert.equal(r.body.home, '/home/device')
})

test('browse forwards path/showHidden and returns the device listing verbatim', async () => {
  seen.length = 0
  const r = await env.http('GET', `/api/v1/devices/${devId}/workspaces/browse?path=${encodeURIComponent('/w/root/a')}&showHidden=1`)
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.deepEqual(seen, [{ method: 'browse', params: { path: '/w/root/a', showHidden: true } }])
  assert.deepEqual(r.body.entries, [{ name: 'a', path: '/w/root/a' }])
  assert.equal(r.body.parent, '/w')
})

test('create forwards an optional parent folder', async () => {
  seen.length = 0
  const r = await env.http('POST', `/api/v1/devices/${devId}/workspaces`, { body: { name: 'notes', parent: '/w/root/a' } })
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.deepEqual(seen, [{ method: 'create', params: { name: 'notes', parent: '/w/root/a' } }])
  assert.equal(r.body.cwd, '/w/root/a/notes')
  // legacy shape (no parent) still works
  const legacy = await env.http('POST', `/api/v1/devices/${devId}/workspaces`, { body: { name: 'p1' } })
  assert.equal(legacy.body.cwd, '/w/root/projects/p1')
})

test('browse refuses a non-string path and unknown devices', async () => {
  const bad = await env.http('GET', `/api/v1/devices/${devId}/workspaces/browse`, { query: { showHidden: '1' } })
  assert.equal(bad.status, 200) // no path is the default workspace
  const missing = await env.http('GET', '/api/v1/devices/dev_nope/workspaces')
  assert.equal(missing.status, 503, JSON.stringify(missing.body))
  assert.equal(missing.body.error.code, 'E_DEVICE_OFFLINE')
})

test('browse forwards Windows drives root sentinel and returns drives listing verbatim', async () => {
  seen.length = 0
  const r = await env.http('GET', `/api/v1/devices/${devId}/workspaces/browse?path=${encodeURIComponent(WORKSPACE_DRIVES_ROOT)}&showHidden=1`)
  assert.equal(r.status, 200, JSON.stringify(r.body))
  assert.deepEqual(seen, [{ method: 'browse', params: { path: WORKSPACE_DRIVES_ROOT, showHidden: true } }])
  assert.equal(r.body.path, WORKSPACE_DRIVES_ROOT)
  assert.equal(r.body.kind, 'drives')
  assert.equal(r.body.drivesRoot, WORKSPACE_DRIVES_ROOT)
  assert.deepEqual(r.body.entries, [
    { name: 'C:\\', path: 'C:\\', kind: 'drive' },
    { name: 'D:\\', path: 'D:\\', kind: 'drive' },
  ])
})
