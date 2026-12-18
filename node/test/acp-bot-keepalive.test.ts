/**
 * Regression suite for isolated ACP Bot process keepalive and priority-LRU `botHosts` eviction.
 *
 * Ensures long-lived interactive Bots (`chief` / `project` / `custom`) do not suffer 5+5 min
 * idle-reclaim churn ("All your subagents and background tasks have been stopped due to server restart"),
 * while ephemeral background workers (`monitor` / `reporter`) and ordinary sessions retain short TTLs.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createAcpAdapter,
  isLongLivedInteractiveBotRuntime,
  pickIdleBotHostEvictionKey,
  resolveAcpIdleReclaimTimeouts,
} from '../src/adapters/acp.ts'
import type { ResolvedBotRuntime } from '../src/bot-executor-isolation.ts'

const FAKE = fileURLToPath(new URL('./fake/fake-acp.mjs', import.meta.url))

function makeStubBotRuntime(botId: string, botKind: ResolvedBotRuntime['botKind'], dir: string): ResolvedBotRuntime {
  return {
    botId,
    botKind,
    executionMode: 'server',
    executorEngine: 'antigravity',
    botToken: `tok_${botId}_12345678`,
    mcpUrl: 'http://127.0.0.1:1/api/v1/mcp',
    memoryMcpUrl: `http://127.0.0.1:1/api/v1/bots/${botId}/mcp`,
    externalMcpServers: [],
    expectedTools: [],
    expectedMemoryTools: [],
    isolated: true,
    strictMcp: true,
    permissionMode: 'full',
    rootDir: dir,
    homeDir: dir,
    configDir: join(dir, `cfg-${botId}`),
    workspaceDir: dir,
    workingDir: dir,
    mcpConfigPath: join(dir, `mcp-${botId}.json`),
    isolatedEnv: { ...process.env } as Record<string, string>,
    allowedMcpServerNames: ['anywhere', 'anywhere-memory'],
  }
}

test('resolveAcpIdleReclaimTimeouts differentiates interactive Bots from ephemeral workers and ordinary sessions', () => {
  // Interactive managed Bots default to long 6h session TTL + 15m host grace (never 5+5 min churn).
  for (const kind of ['chief', 'project', 'custom', 'external'] as const) {
    assert.equal(isLongLivedInteractiveBotRuntime({ botKind: kind, executionMode: 'server' }), true)
    const t = resolveAcpIdleReclaimTimeouts({ isolatedBotRuntime: { botKind: kind, executionMode: 'server' } })
    assert.equal(t.sessionIdleMs, 6 * 3_600_000)
    assert.equal(t.hostIdleMs, 15 * 60_000)
  }

  // Explicit `botIdleReclaimMs: 0` or global `idleReclaimMs: 0` disables reclaim completely.
  assert.deepEqual(
    resolveAcpIdleReclaimTimeouts({ botIdleReclaimMs: 0, isolatedBotRuntime: { botKind: 'project', executionMode: 'server' } }),
    { sessionIdleMs: 0, hostIdleMs: 0 },
  )
  assert.deepEqual(
    resolveAcpIdleReclaimTimeouts({ idleReclaimMs: 0, isolatedBotRuntime: { botKind: 'chief', executionMode: 'server' } }),
    { sessionIdleMs: 0, hostIdleMs: 0 },
  )

  // Ephemeral background workers (`monitor` / `reporter`) and ordinary sessions keep short TTL.
  for (const kind of ['monitor', 'reporter'] as const) {
    assert.equal(isLongLivedInteractiveBotRuntime({ botKind: kind, executionMode: 'server' }), false)
    assert.deepEqual(
      resolveAcpIdleReclaimTimeouts({ idleReclaimMs: 120_000, isolatedBotRuntime: { botKind: kind, executionMode: 'server' } }),
      { sessionIdleMs: 120_000, hostIdleMs: 120_000 },
    )
  }
  assert.deepEqual(
    resolveAcpIdleReclaimTimeouts({ idleReclaimMs: 90_000 }),
    { sessionIdleMs: 90_000, hostIdleMs: 90_000 },
  )
})

test('pickIdleBotHostEvictionKey evicts idle monitor/reporter workers first, then oldest LRU interactive Bots, never active hosts', () => {
  const entries = [
    { key: 'chief', botKind: 'chief' as const, lastActivityAt: 100, idle: true },
    { key: 'proj-old', botKind: 'project' as const, lastActivityAt: 200, idle: true },
    { key: 'proj-new', botKind: 'project' as const, lastActivityAt: 500, idle: true },
    { key: 'custom-idle', botKind: 'custom' as const, lastActivityAt: 400, idle: true },
    { key: 'mon-active', botKind: 'monitor' as const, lastActivityAt: 50, idle: false },
    { key: 'rep-idle', botKind: 'reporter' as const, lastActivityAt: 900, idle: true },
  ]
  // Idle reporter evicted before older custom/project/chief (while active monitor is untouched).
  assert.equal(pickIdleBotHostEvictionKey(entries), 'rep-idle')

  // Without workers, idle custom evicted before project/chief.
  const withoutWorkers = entries.filter((e) => e.botKind !== 'monitor' && e.botKind !== 'reporter')
  assert.equal(pickIdleBotHostEvictionKey(withoutWorkers), 'custom-idle')

  // Among project bots, oldest lastActivityAt evicted before newer project bot and before chief.
  const onlyManagers = withoutWorkers.filter((e) => e.botKind !== 'custom')
  assert.equal(pickIdleBotHostEvictionKey(onlyManagers), 'proj-old')

  // Never evict when all hosts are active.
  assert.equal(pickIdleBotHostEvictionKey(entries.map((e) => ({ ...e, idle: false }))), undefined)
})

test('ACP adapter keeps interactive project Bot session alive past short worker idleReclaimMs and evicts idle monitor host on pool cap', async () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'aa-acp-keepalive-')))
  const adapter = createAcpAdapter(
    { command: process.execPath, args: [FAKE], env: {} },
    { idleReclaimMs: 90, botIdleReclaimMs: 10_000, maxIsolatedBotHosts: 2 },
  )
  try {
    const monRt = makeStubBotRuntime('ag_monitor', 'monitor', d)
    const projRt = makeStubBotRuntime('session-proj-keepalive', 'project', d)
    const chiefRt = makeStubBotRuntime('chief', 'chief', d)

    const monSess = await adapter.open({ sessionId: 'ses-mon', cwd: d, botRuntime: monRt })
    const projSess = await adapter.open({ sessionId: 'ses-proj', cwd: d, botRuntime: projRt })
    assert.equal(monSess.state(), 'idle')
    assert.equal(projSess.state(), 'idle')

    // Wait past the 90ms worker/ordinary idleReclaimMs (2x+ margin).
    await new Promise((r) => setTimeout(r, 260))
    assert.equal(monSess.state(), 'closed', 'ephemeral monitor worker session must reclaim on short idleReclaimMs')
    assert.equal(projSess.state(), 'idle', 'interactive project Bot session must stay alive under botIdleReclaimMs')

    // Opening a 3rd Bot (`chief`) at `maxIsolatedBotHosts=2` evicts the idle monitor host while keeping `projSess` alive.
    const chiefSess = await adapter.open({ sessionId: 'ses-chief', cwd: d, botRuntime: chiefRt })
    assert.equal(chiefSess.state(), 'idle')
    assert.equal(projSess.state(), 'idle', 'active interactive project Bot must not be evicted by pool cap')

    await projSess.close()
    await chiefSess.close()
  } finally {
    await adapter.dispose()
    rmSync(d, { recursive: true, force: true })
  }
})
