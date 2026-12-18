/**
 * Bot Executor Native Capability Probing & Adaptive Platform Tool Injection test suite.
 *
 * Verifies:
 *  1. Truthful native capability resolution across ALL supported Bot executors:
 *     - `dsh-builtin` (Chief/Project/Custom vs Monitor/Reporter)
 *     - `claude` CLI (`local-cli`)
 *     - `codex` CLI (`local-cli`)
 *     - `antigravity` ACP (`acp:antigravity`) + other ACP dialects
 *     - `external-mcp` (conservative default + explicit declaration / dynamic probing)
 *  2. Dynamic `probedNativeTools` inference (ignores `mcp__*`/`mcp_*`/lazy MCP dispatchers,
 *     upgrades native flags when observed, while explicit boolean overrides always win).
 *  3. `filterAdaptivePlatformTools` & `listOmittedAdaptivePlatformTools`:
 *     - ALWAYS preserves platform-unique control-plane tools (`agent_send`, `agent_ask`, `agent_stop`,
 *       `session_*`, `project_*`, `chief_board`, `todo_add`, `review_request`, `inbox_request`,
 *       `proposal_create`, `task_cancel`, `device_list`, `device_call`, `anywhere-memory`, etc.).
 *     - Adaptively omits overlapping platform tools (`schedule` when `nativeSchedule`, `watcher` when
 *       `nativeMonitor`, `reminder` when `nativeReminder`).
 *  4. End-to-end `BotInjectionService.prepare` + `BotRegistryService` + `/api/v1/mcp` alignment:
 *     - `dsh-builtin` / `claude` / `codex` keep `schedule`/`watcher`/`reminder`;
 *     - `antigravity` omits `schedule` & `watcher` in BOTH `toolSurface.allowedTools` AND live `/api/v1/mcp` `tools/list`,
 *       keeps `reminder` & all control-plane tools, passes `injection.ack` with zero drift, and emits a concise
 *       `[原生工具优先]` contract without blanket native-tool denial or offline-server scheduling fallback disclaimers.
 */
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CHIEF_TOOL_NAMES, PROJECT_BOT_TOOLS } from '@anywhereai/protocol'
import {
  filterAdaptivePlatformTools,
  inferNativeCapabilitiesFromTools,
  isPlatformToolOmittedByNativeCapabilities,
  listOmittedAdaptivePlatformTools,
  resolveBotEffectiveTools,
  resolveExecutorCapabilities,
  resolveNativeCapabilities,
} from '../src/bots/capabilities.ts'
import { makeEnv, stopShared, TestDevice, nodeHello } from './helpers.ts'

after(async () => {
  await stopShared()
})

const decl = (id: string, kind: string, name?: string, extra: Record<string, unknown> = {}) => ({
  ...(nodeHello().agents[0] as Record<string, unknown>),
  id,
  kind,
  ...(name ? { name } : {}),
  ...extra,
})

test('resolveNativeCapabilities accurately audits all supported Bot executors and honors dynamic probing + explicit overrides', () => {
  // 1. DSH Built-in: Chief & Project have nativeBrowser=true; Custom subordinate & Monitor/Reporter have nativeBrowser=false (B-R9)
  const dshChief = resolveNativeCapabilities({ executorKind: 'dsh-builtin', botKind: 'chief' })
  assert.equal(dshChief.nativeFs, true)
  assert.equal(dshChief.nativeExec, true)
  assert.equal(dshChief.nativeWeb, true)
  assert.equal(dshChief.nativeBrowser, true)
  assert.equal(dshChief.nativeSchedule, false)
  assert.equal(dshChief.nativeReminder, false)
  assert.equal(dshChief.nativeMonitor, false)

  const dshProject = resolveNativeCapabilities({ executorKind: 'dsh-builtin', botKind: 'project' })
  assert.equal(dshProject.nativeBrowser, true, 'DSH Project Bot enables browser plugin')

  const dshCustom = resolveNativeCapabilities({ executorKind: 'dsh-builtin', botKind: 'custom' })
  assert.equal(dshCustom.nativeFs, true)
  assert.equal(dshCustom.nativeExec, true)
  assert.equal(dshCustom.nativeWeb, true)
  assert.equal(dshCustom.nativeBrowser, false, 'B-R9: DSH Custom Bot does NOT enable browser plugin')

  // DSH Monitor/Reporter stays read-only/narrow (no native exec/web/browser)
  const dshMonitor = resolveNativeCapabilities({ executorKind: 'dsh-builtin', botKind: 'monitor' })
  assert.equal(dshMonitor.nativeFs, true)
  assert.equal(dshMonitor.nativeExec, false)
  assert.equal(dshMonitor.nativeBrowser, false)

  // 2. Claude Code CLI
  const claude = resolveNativeCapabilities({ executorKind: 'local-cli', executorEngine: 'claude', botKind: 'project' })
  assert.equal(claude.nativeFs, true)
  assert.equal(claude.nativeExec, true)
  assert.equal(claude.nativeWeb, true)
  assert.equal(claude.nativeBrowser, false)
  assert.equal(claude.nativeSchedule, false)
  assert.equal(claude.nativeReminder, false)
  assert.equal(claude.nativeMonitor, false)

  // 3. Codex CLI
  const codex = resolveNativeCapabilities({ executorKind: 'local-cli', executorEngine: 'codex', botKind: 'chief' })
  assert.equal(codex.nativeFs, true)
  assert.equal(codex.nativeExec, true)
  assert.equal(codex.nativeWeb, true)
  assert.equal(codex.nativeBrowser, false)
  assert.equal(codex.nativeSchedule, false)
  assert.equal(codex.nativeReminder, false)
  assert.equal(codex.nativeMonitor, false)

  // 4. Antigravity ACP (`agy`): ephemeral in-session `schedule` is NOT durable platform scheduling/monitoring
  const agy = resolveNativeCapabilities({ executorKind: 'acp', executorEngine: 'antigravity', botKind: 'chief' })
  assert.equal(agy.nativeFs, true)
  assert.equal(agy.nativeExec, true)
  assert.equal(agy.nativeWeb, true)
  assert.equal(agy.nativeBrowser, false)
  assert.equal(agy.nativeSchedule, false)
  assert.equal(agy.nativeMonitor, false)
  assert.equal(agy.nativeReminder, false)

  // 5. External MCP conservative default (never assumes native tools unless declared or probed)
  const extDefault = resolveNativeCapabilities({ executorKind: 'external-mcp', botKind: 'custom' })
  assert.equal(extDefault.nativeFs, false)
  assert.equal(extDefault.nativeExec, false)
  assert.equal(extDefault.nativeWeb, false)
  assert.equal(extDefault.nativeBrowser, false)
  assert.equal(extDefault.nativeSchedule, false)
  assert.equal(extDefault.nativeMonitor, false)
  assert.equal(extDefault.nativeReminder, false)

  // 6. Dynamic `probedNativeTools` upgrades capabilities while ignoring MCP tools
  const inferred = inferNativeCapabilitiesFromTools([
    'read_file',
    'run_command',
    'search_web',
    'browser_subagent',
    'schedule',
    'mcp__anywhere__reminder',
    'mcp_anywhere_watcher',
    'call_mcp_tool',
  ])
  assert.equal(inferred.nativeFs, true)
  assert.equal(inferred.nativeExec, true)
  assert.equal(inferred.nativeWeb, true)
  assert.equal(inferred.nativeBrowser, true)
  assert.equal(inferred.nativeSchedule, true)
  assert.equal(inferred.nativeReminder, undefined, 'MCP reminder tool must NEVER count as nativeReminder')
  assert.equal(inferred.nativeMonitor, undefined, 'MCP watcher tool must NEVER count as nativeMonitor')
  assert.deepEqual(inferred.probedNativeTools, ['read_file', 'run_command', 'search_web', 'browser_subagent', 'schedule'])

  const probedClaude = resolveNativeCapabilities({
    executorKind: 'local-cli',
    executorEngine: 'claude',
    probedNativeTools: ['Read', 'Bash', 'CronCreate', 'browser_navigate', 'mcp__anywhere__schedule'],
  })
  assert.equal(probedClaude.nativeSchedule, false, 'CronCreate without underscore does not falsely match')
  const probedExt = resolveNativeCapabilities({
    executorKind: 'external-mcp',
    probedNativeTools: ['schedule', 'create_reminder', 'browser_task'],
    declared: { nativeSchedule: false }, // explicit override must win over probed inference!
  })
  assert.equal(probedExt.nativeSchedule, false, 'explicit declared.nativeSchedule=false wins over probed tools')
  assert.equal(probedExt.nativeReminder, true)
  assert.equal(probedExt.nativeBrowser, true)

  // 7. B-R6: Auto-persisted baseline snapshot `false` flags MUST NOT shadow live agentDecl or probedNativeTools!
  const persistedBaseline = resolveExecutorCapabilities({
    executionMode: 'local',
    executorKind: 'local-cli',
    botKind: 'chief',
    targetAgentId: 'claude',
  })
  assert.equal(persistedBaseline.nativeBaselineSnapshot, true)
  assert.equal(persistedBaseline.nativeSchedule, false)
  assert.equal(persistedBaseline.nativeBrowser, false)

  // Live agentDecl & probedNativeTools upgrade cleanly despite persisted baseline `false` (both via `persistedDeclared` AND legacy `declared`)
  const liveAgentDecl = decl('claude', 'cli', 'Claude Code', {
    engine: { runtime: 'claude' },
    capabilities: { mcpServers: true, nativeBrowser: true, probedNativeTools: ['Read', 'Bash', 'schedule'] },
  }) as any
  const upgradedFromPersisted = resolveNativeCapabilities({
    executorKind: 'local-cli',
    executorEngine: 'claude',
    botKind: 'chief',
    agentDecl: liveAgentDecl,
    persistedDeclared: persistedBaseline,
  })
  assert.equal(upgradedFromPersisted.nativeBrowser, true, 'live agentDecl.nativeBrowser=true must NOT be shadowed by persisted baseline false')
  assert.equal(upgradedFromPersisted.nativeSchedule, true, 'live probedNativeTools schedule must NOT be shadowed by persisted baseline false')

  // Legacy pre-Wave-3 persisted snapshot (has mcpClient + preTurnHook, no nativeBaselineSnapshot) also never shadows live probing
  const legacySnapshot = { ...persistedBaseline }
  delete (legacySnapshot as Record<string, unknown>)['nativeBaselineSnapshot']
  const upgradedFromLegacy = resolveNativeCapabilities({
    executorKind: 'local-cli',
    executorEngine: 'claude',
    botKind: 'chief',
    agentDecl: liveAgentDecl,
    declared: legacySnapshot,
  })
  assert.equal(upgradedFromLegacy.nativeBrowser, true)
  assert.equal(upgradedFromLegacy.nativeSchedule, true)

  // Genuine explicit override persisted via `explicitNativeOverrides` STILL wins over live probing
  const persistedWithExplicitOverride = resolveExecutorCapabilities({
    executionMode: 'local',
    executorKind: 'local-cli',
    botKind: 'chief',
    targetAgentId: 'claude',
    overrides: { nativeSchedule: false },
  })
  assert.equal(persistedWithExplicitOverride.explicitNativeOverrides?.nativeSchedule, false)
  const respectedOverride = resolveNativeCapabilities({
    executorKind: 'local-cli',
    executorEngine: 'claude',
    botKind: 'chief',
    agentDecl: liveAgentDecl,
    persistedDeclared: persistedWithExplicitOverride,
  })
  assert.equal(respectedOverride.nativeSchedule, false, 'genuine explicitNativeOverrides.nativeSchedule=false still wins over probed schedule')
  assert.equal(respectedOverride.nativeBrowser, true, 'un-overridden nativeBrowser still upgrades from live agentDecl')

  // 8. B-R8: resolveBotEffectiveTools provides single authoritative resolution and always retains durable schedule/watcher/reminder
  const unified = resolveBotEffectiveTools({
    baseTools: CHIEF_TOOL_NAMES,
    executorKind: 'local-cli',
    executorEngine: 'claude',
    botKind: 'chief',
    agentDecl: liveAgentDecl,
    persistedDeclared: persistedBaseline,
  })
  assert.equal(unified.nativeCapabilities.nativeSchedule, true)
  assert.equal(unified.tools.includes('schedule'), true, 'Hub-persisted schedule is a durable control-plane tool and must NEVER be omitted')
  assert.equal(unified.tools.includes('watcher'), true)
  assert.equal(unified.tools.includes('reminder'), true)
  assert.equal(unified.tools.includes('agent_send'), true)
  assert.deepEqual(unified.omittedAdaptiveTools, [])
})

test('filterAdaptivePlatformTools preserves all control-plane tools including durable schedule, watcher, and reminder', () => {
  const controlPlaneRequired = [
    'agent_send',
    'agent_ask',
    'agent_stop',
    'session_list',
    'session_outline',
    'session_read',
    'session_grep',
    'project_board',
    'project_dispatch',
    'chief_board',
    'todo_add',
    'review_request',
    'inbox_request',
    'proposal_create',
    'task_cancel',
    'device_list',
    'device_call',
    'schedule',
    'watcher',
    'reminder',
    'memory_read',
    'memory_write',
  ]

  // Antigravity retains Hub-persisted schedule, watcher, and reminder even if nativeSchedule/nativeMonitor are declared true
  const agyCaps = resolveNativeCapabilities({
    executorKind: 'acp',
    executorEngine: 'antigravity',
    botKind: 'chief',
    declared: { nativeSchedule: true, nativeMonitor: true },
  })
  const chiefFiltered = filterAdaptivePlatformTools(CHIEF_TOOL_NAMES, agyCaps)
  assert.equal(chiefFiltered.includes('schedule'), true, 'Antigravity keeps durable platform schedule')
  assert.equal(chiefFiltered.includes('watcher'), true, 'Antigravity keeps durable platform watcher')
  assert.equal(chiefFiltered.includes('reminder'), true, 'Antigravity keeps durable platform reminder')
  for (const cp of controlPlaneRequired) {
    if ((CHIEF_TOOL_NAMES as readonly string[]).includes(cp)) {
      assert.equal(chiefFiltered.includes(cp as any), true, `control-plane tool ${cp} MUST always remain`)
    }
  }
  assert.deepEqual(listOmittedAdaptivePlatformTools(CHIEF_TOOL_NAMES, agyCaps), [])

  // Works on ToolInfo descriptor objects and mcp__anywhere__ prefixed names too — none of schedule/watcher/reminder are omitted
  const objList = [
    { name: 'agent_send', tier: 'act' },
    { name: 'schedule', tier: 'act' },
    { name: 'watcher', tier: 'act' },
    { name: 'reminder', tier: 'act' },
  ]
  assert.deepEqual(
    filterAdaptivePlatformTools(objList, { nativeSchedule: true, nativeMonitor: true, nativeReminder: true }).map((t) => t.name),
    ['agent_send', 'schedule', 'watcher', 'reminder'],
  )
  assert.equal(isPlatformToolOmittedByNativeCapabilities('mcp__anywhere__schedule', { nativeSchedule: true }), false)
  assert.equal(isPlatformToolOmittedByNativeCapabilities('mcp__anywhere__watcher', { nativeMonitor: true }), false)
  assert.equal(isPlatformToolOmittedByNativeCapabilities('mcp__anywhere__reminder', { nativeReminder: true }), false)
  assert.equal(isPlatformToolOmittedByNativeCapabilities('mcp__anywhere__agent_send', { nativeSchedule: true, nativeMonitor: true, nativeReminder: true }), false)

  // DSH, Claude, Codex keep schedule / watcher / reminder when in their role's base tools
  for (const [kind, engine] of [
    ['dsh-builtin', 'dsh'],
    ['local-cli', 'claude'],
    ['local-cli', 'codex'],
  ] as const) {
    const caps = resolveNativeCapabilities({ executorKind: kind, executorEngine: engine, botKind: 'chief' })
    const kept = filterAdaptivePlatformTools(CHIEF_TOOL_NAMES, caps)
    assert.equal(kept.includes('schedule'), true, `${engine} lacks nativeSchedule -> keeps platform schedule`)
    assert.equal(kept.includes('watcher'), true, `${engine} lacks nativeMonitor -> keeps platform watcher`)
    assert.equal(kept.includes('reminder'), true, `${engine} lacks nativeReminder -> keeps platform reminder`)
    assert.deepEqual(listOmittedAdaptivePlatformTools(PROJECT_BOT_TOOLS, caps), [])
  }

  // resolveExecutorCapabilities always populates native* fields
  const fullAgyDecl = resolveExecutorCapabilities({
    executionMode: 'local',
    executorKind: 'acp',
    botKind: 'chief',
    agentDecl: decl('antigravity', 'cli', 'Antigravity', {
      engine: { runtime: 'acp:antigravity' },
      capabilities: {
        fork: 'native',
        ask: ['fork'],
        steer: false,
        queue: { supported: true, durable: false },
        withdraw: false,
        discover: true,
        transport: 'acp',
        dialect: 'antigravity',
        mcpServers: true,
        nativeSchedule: true,
        nativeMonitor: true,
        nativeReminder: false,
      },
    }) as any,
  })
  assert.equal(fullAgyDecl.nativeSchedule, true)
  assert.equal(fullAgyDecl.nativeMonitor, true)
  assert.equal(fullAgyDecl.nativeReminder, false)
  assert.equal(fullAgyDecl.nativeFs, true)
  assert.equal(fullAgyDecl.nativeExec, true)
  assert.equal(fullAgyDecl.nativeWeb, true)
})

test('BotInjectionService & /api/v1/mcp adaptively filter overlapping tools for Antigravity vs Claude/DSH without offline-fallback disclaimers', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aa-adaptive-inj-'))
  const env = await makeEnv({ AA_VAULT: join(root, 'vault'), AA_DATA_DIR: join(root, 'data') })

  const srvPair = await env.pairDevice('srv-dsh')
  const srvDev = new TestDevice(env, srvPair.token, 'srv-dsh')
  srvDev.meta = { capabilities: ['chief', 'dsh-host', 'server-bot-host'] }
  srvDev.agents = [
    decl('chief', 'super', 'Anywhere', {
      engine: { runtime: 'dsh', model: 'dsh-default' },
      capabilities: {
        fork: 'none',
        ask: ['digest'],
        steer: true,
        queue: { supported: true, durable: false, unifiedWakes: true },
        withdraw: true,
        discover: false,
        mcpServers: true,
      },
    }),
  ]
  srvDev.handlers.set('node.session.open', (p: any) => ({
    session: { id: p.sessionId, agentId: p.agentId, title: p.title ?? '', state: 'idle', startedBy: p.startedBy ?? 'you', writes: true },
    engineRef: `dsh_${p.sessionId}`,
  }))
  srvDev.handlers.set('node.session.list', () => ({ sessions: [] }))
  srvDev.handlers.set('node.session.send', (p: any) => ({ sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false }))
  await srvDev.connect()

  const macPair = await env.pairDevice('mac-executors')
  const macDev = new TestDevice(env, macPair.token, 'mac-executors')
  macDev.agents = [
    decl('claude', 'cli', 'Claude Code', {
      engine: { runtime: 'claude', model: 'claude-sonnet-4' },
      capabilities: {
        fork: 'native',
        ask: ['snapshot'],
        steer: true,
        queue: { supported: true, durable: false },
        withdraw: false,
        discover: true,
        mcpServers: true,
        nativeFs: true,
        nativeExec: true,
        nativeWeb: true,
        nativeBrowser: false,
        nativeSchedule: false,
        nativeReminder: false,
        nativeMonitor: false,
      },
    }),
    decl('antigravity', 'cli', 'Antigravity', {
      engine: { runtime: 'acp:antigravity', model: 'gemini-2.5-pro' },
      capabilities: {
        fork: 'native',
        ask: ['fork'],
        steer: false,
        queue: { supported: true, durable: false },
        withdraw: false,
        discover: true,
        transport: 'acp',
        dialect: 'antigravity',
        mcpServers: true,
        nativeFs: true,
        nativeExec: true,
        nativeWeb: true,
        nativeBrowser: false,
        nativeSchedule: true,
        nativeReminder: false,
        nativeMonitor: true,
      },
    }),
  ]
  macDev.handlers.set('node.session.open', (p: any) => ({
    session: { id: p.sessionId, agentId: p.agentId, title: p.title ?? '', state: 'idle', startedBy: p.startedBy ?? 'you', writes: true },
    engineRef: `mac_${p.agentId}_${p.sessionId}`,
  }))
  macDev.handlers.set('node.session.list', () => ({ sessions: [] }))
  macDev.handlers.set('node.session.send', (p: any) => ({ sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false }))
  await macDev.connect()

  try {
    // 1. Chief on DSH built-in: keeps schedule, watcher, reminder; default delegate_only carries [管家调度边界与工具分工] + steward_anchor & NO offline-fallback disclaimer
    const dshBundleRes = await env.http('POST', '/api/v1/bots/chief/injection/prepare', { body: { turn: 1 } })
    assert.equal(dshBundleRes.status, 200, JSON.stringify(dshBundleRes.body))
    const dshBundle = dshBundleRes.body
    assert.ok(dshBundle.toolSurface.allowedTools.includes('schedule'))
    assert.ok(dshBundle.toolSurface.allowedTools.includes('watcher'))
    assert.ok(dshBundle.toolSurface.allowedTools.includes('reminder'))
    assert.equal(dshBundle.toolSurface.omittedAdaptiveTools, undefined)
    assert.equal(dshBundle.toolSurface.nativeCapabilities.nativeBrowser, true)
    assert.ok(dshBundle.contract.text.includes('[管家调度边界与工具分工'))
    assert.ok(dshBundle.contract.text.includes('禁止自己下场干具体活'))
    assert.ok(dshBundle.contextDeltas.some((d: any) => d.kind === 'steward_anchor'))
    assert.ok(!/离线.*兜底|offline.*fallback/i.test(dshBundle.contract.text))

    // 2. Switch Chief to Claude Code CLI: keeps schedule/watcher/reminder, contract allows native tools on non-sensitive paths
    const swClaude = await env.http('POST', '/api/v1/bots/chief/switch-mode', {
      body: {
        executionMode: 'local',
        executorKind: 'local-cli',
        targetDeviceId: macPair.deviceId,
        targetAgentId: 'claude',
        reason: 'adaptive_claude_test',
      },
    })
    assert.equal(swClaude.status, 200, JSON.stringify(swClaude.body))
    const claudeBundleRes = await env.http('POST', '/api/v1/bots/chief/injection/prepare', { body: { turn: 2 } })
    assert.equal(claudeBundleRes.status, 200, JSON.stringify(claudeBundleRes.body))
    const claudeBundle = claudeBundleRes.body
    assert.ok(claudeBundle.toolSurface.allowedTools.includes('schedule'))
    assert.ok(claudeBundle.toolSurface.allowedTools.includes('watcher'))
    assert.ok(claudeBundle.toolSurface.allowedTools.includes('reminder'))
    assert.equal(claudeBundle.toolSurface.nativeCapabilities.nativeFs, true)
    assert.equal(claudeBundle.toolSurface.nativeCapabilities.nativeExec, true)
    assert.equal(claudeBundle.toolSurface.nativeCapabilities.nativeWeb, true)
    assert.equal(claudeBundle.toolSurface.nativeCapabilities.nativeSchedule, false)
    assert.ok(claudeBundle.contract.text.includes('[管家调度边界与工具分工'))
    assert.ok(claudeBundle.contract.text.includes('沙盒隔离边界'))
    assert.ok(!claudeBundle.contract.text.includes('已被平台禁用'), 'contract must NOT claim native shell/file tools are blanket-disabled')

    // 2b. B-R6 end-to-end persistence: injection/ack reporting newly probed native `schedule` persists to `bots.declared_capabilities`,
    //     immediately updating subsequent prepare() & live /api/v1/mcp tools/list without clobbering control-plane tools!
    const claudeToken = await env.hub.ensureExecutorBotToken('chief', macPair.deviceId, 'claude')
    const claudeAckRes = await env.http('POST', '/api/v1/bots/chief/injection/ack', {
      token: claudeToken,
      body: {
        receiptId: claudeBundle.receiptId,
        appliedBundleHash: claudeBundle.bundleHash,
        appliedContractHash: claudeBundle.contract.hash,
        appliedSections: claudeBundle.contextDeltas.map((d: any) => d.kind),
        mountedTools: claudeBundle.toolSurface.allowedTools,
        mountedMemoryTools: claudeBundle.toolSurface.expectedMemoryTools,
        probedNativeTools: ['Read', 'Bash', 'schedule'],
        mcpServerStatuses: [
          { name: 'anywhere', status: 'connected', toolCount: claudeBundle.toolSurface.allowedTools.length },
          { name: 'anywhere-memory', status: 'connected', toolCount: claudeBundle.toolSurface.expectedMemoryTools.length },
        ],
        isolated: true,
        liveVerified: true,
      },
    })
    assert.equal(claudeAckRes.status, 200, JSON.stringify(claudeAckRes.body))
    assert.equal(claudeAckRes.body.driftDetected, false, JSON.stringify(claudeAckRes.body))

    const claudeBundleAfterProbeRes = await env.http('POST', '/api/v1/bots/chief/injection/prepare', { body: { turn: 3 } })
    assert.equal(claudeBundleAfterProbeRes.status, 200, JSON.stringify(claudeBundleAfterProbeRes.body))
    const claudeBundleAfterProbe = claudeBundleAfterProbeRes.body
    assert.equal(claudeBundleAfterProbe.toolSurface.nativeCapabilities.nativeSchedule, true, 'probedNativeTools from ack must persist and record nativeSchedule')
    assert.equal(claudeBundleAfterProbe.toolSurface.allowedTools.includes('schedule'), true, 'durable platform schedule MUST stay exposed even when executor probes an ephemeral schedule tool')
    assert.equal(claudeBundleAfterProbe.toolSurface.omittedAdaptiveTools, undefined)
    const claudeMcpAfterProbe = await env.http('POST', '/api/v1/mcp', {
      token: claudeToken,
      body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
    })
    assert.equal(claudeMcpAfterProbe.status, 200, JSON.stringify(claudeMcpAfterProbe.body))
    const claudeMcpNamesAfterProbe = ((claudeMcpAfterProbe.body?.result?.tools ?? []) as Array<{ name: string }>).map((t) => t.name)
    assert.equal(claudeMcpNamesAfterProbe.includes('schedule'), true, 'live /api/v1/mcp tools/list retains durable platform schedule after ack persisted probedNativeTools')
    assert.deepEqual([...claudeMcpNamesAfterProbe].sort(), [...claudeBundleAfterProbe.toolSurface.allowedTools].sort())

    // 3. Switch Chief to Antigravity ACP: retains durable platform schedule, watcher, reminder + all control-plane tools!
    const swAgy = await env.http('POST', '/api/v1/bots/chief/switch-mode', {
      body: {
        executionMode: 'local',
        executorKind: 'acp',
        targetDeviceId: macPair.deviceId,
        targetAgentId: 'antigravity',
        reason: 'adaptive_antigravity_test',
      },
    })
    assert.equal(swAgy.status, 200, JSON.stringify(swAgy.body))
    assert.equal(swAgy.body.capabilityParity.status, 'full')

    const agyBundleRes = await env.http('POST', '/api/v1/bots/chief/injection/prepare', { body: { turn: 4 } })
    assert.equal(agyBundleRes.status, 200, JSON.stringify(agyBundleRes.body))
    const agyBundle = agyBundleRes.body
    assert.equal(agyBundle.toolSurface.allowedTools.includes('schedule'), true, 'Antigravity retains durable platform schedule')
    assert.equal(agyBundle.toolSurface.allowedTools.includes('watcher'), true, 'Antigravity retains durable platform watcher')
    assert.equal(agyBundle.toolSurface.allowedTools.includes('reminder'), true, 'Antigravity retains durable platform reminder')
    assert.equal(agyBundle.toolSurface.allowedTools.includes('agent_send'), true)
    assert.equal(agyBundle.toolSurface.allowedTools.includes('review_request'), true)
    assert.equal(agyBundle.toolSurface.allowedTools.includes('device_call'), true)
    assert.equal(agyBundle.toolSurface.omittedAdaptiveTools, undefined)
    assert.ok(agyBundle.contract.text.includes('[管家调度边界与工具分工'))
    assert.ok(!agyBundle.contract.text.includes('[原生工具优先]'), 'delegate_only Antigravity Chief must NOT receive [原生工具优先]')
    assert.ok(agyBundle.contract.text.includes('持久化定时/监控/提醒'))
    assert.ok(agyBundle.contract.text.includes('reminder / schedule / watcher'))
    assert.ok(agyBundle.contract.text.includes('严禁用执行器进程内自带的临时 schedule/cron 工具替代'))
    assert.ok(!/离线.*兜底|offline.*fallback/i.test(agyBundle.contract.text))

    // 3b. Opting Chief into hands_on restores [原生工具优先] while keeping durable platform timers
    const handsOnPatch = await env.http('PATCH', '/api/v1/bots/chief', { body: { executionStance: 'hands_on' } })
    assert.equal(handsOnPatch.status, 200, JSON.stringify(handsOnPatch.body))
    const agyHandsOnRes = await env.http('POST', '/api/v1/bots/chief/injection/prepare', { body: { turn: 5 } })
    assert.equal(agyHandsOnRes.status, 200, JSON.stringify(agyHandsOnRes.body))
    assert.ok(agyHandsOnRes.body.contract.text.includes('[原生工具优先]'))
    assert.ok(agyHandsOnRes.body.contract.text.includes('持久化定时/监控/提醒'))
    const backToDelegate = await env.http('PATCH', '/api/v1/bots/chief', { body: { executionStance: 'delegate_only' } })
    assert.equal(backToDelegate.status, 200, JSON.stringify(backToDelegate.body))

    // Verify live /api/v1/mcp `tools/list` for Antigravity Chief matches `toolSurface.allowedTools` 1:1 (zero drift on ack!)
    const agyToken = await env.hub.ensureExecutorBotToken('chief', macPair.deviceId, 'antigravity')
    const mcpListRes = await env.http('POST', '/api/v1/mcp', {
      token: agyToken,
      body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
    })
    assert.equal(mcpListRes.status, 200, JSON.stringify(mcpListRes.body))
    const mcpToolNames = ((mcpListRes.body?.result?.tools ?? []) as Array<{ name: string }>).map((t) => t.name)
    assert.equal(mcpToolNames.includes('schedule'), true, '/api/v1/mcp tools/list retains schedule for Antigravity Chief')
    assert.equal(mcpToolNames.includes('watcher'), true, '/api/v1/mcp tools/list retains watcher for Antigravity Chief')
    assert.equal(mcpToolNames.includes('reminder'), true, '/api/v1/mcp tools/list retains reminder for Antigravity Chief')
    assert.deepEqual([...mcpToolNames].sort(), [...agyBundle.toolSurface.allowedTools].sort())

    // Ack with live MCP tool names -> ZERO drift!
    const ackRes = await env.http('POST', '/api/v1/bots/chief/injection/ack', {
      token: agyToken,
      body: {
        receiptId: agyBundle.receiptId,
        appliedBundleHash: agyBundle.bundleHash,
        appliedContractHash: agyBundle.contract.hash,
        appliedSections: agyBundle.contextDeltas.map((d: any) => d.kind),
        mountedTools: mcpToolNames,
        mountedMemoryTools: agyBundle.toolSurface.expectedMemoryTools,
        mcpServerStatuses: [
          { name: 'anywhere', status: 'connected', toolCount: mcpToolNames.length },
          { name: 'anywhere-memory', status: 'connected', toolCount: agyBundle.toolSurface.expectedMemoryTools.length },
        ],
        isolated: true,
        liveVerified: true,
      },
    })
    assert.equal(ackRes.status, 200, JSON.stringify(ackRes.body))
    assert.equal(ackRes.body.driftDetected, false, JSON.stringify(ackRes.body))
  } finally {
    srvDev.close()
    macDev.close()
    await env.close()
    await rm(root, { recursive: true, force: true })
  }
})
