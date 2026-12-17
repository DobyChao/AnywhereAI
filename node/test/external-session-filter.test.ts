import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  classifyBackgroundPluginSession,
  extractBackgroundPluginMeta,
  matchesExternalSessionQuery,
  parseExternalSessionQuery,
  scanClaudeSessions,
  type SkippedBackgroundPluginSession,
} from '../src/discovery/index.ts'
import { DeviceNode } from '../src/node.ts'
import { fileTokenStore } from '../src/link/token-store.ts'
import type { AgentAdapter } from '../src/adapters/types.ts'

function writeJsonl(file: string, rows: unknown[], mtimeMs?: number): void {
  writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
  if (mtimeMs !== undefined) {
    const t = new Date(mtimeMs)
    utimesSync(file, t, t)
  }
}

function stubClaudeAdapter(): AgentAdapter {
  return {
    kind: 'claude',
    detect: async () => ({ found: true, path: '/usr/bin/claude', signedIn: 'yes' }),
    listModels: async () => [],
    capabilities: () => ({
      fork: 'none',
      ask: [],
      steer: false,
      queue: { supported: true, durable: false },
      withdraw: false,
      discover: true,
      resume: true,
      transport: 'cli',
      commands: false,
    }),
    open: async () => { throw new Error('not used') },
    dispose: async () => {},
  }
}

test('classifyBackgroundPluginSession detects claude-mem observer paths, prompts, metadata, and encoded dirs without false positives', () => {
  // 1. Windows observer-sessions + condense prompt (Issue #37 exact scenario)
  const winBoth = classifyBackgroundPluginSession({
    engine: 'claude',
    cwd: 'D:\\AI-Workspace\\ai-memory\\data\\observer-sessions\\-22',
    title: 'Condense the tool payload below to under 12800 characters. It is going into an observation record...',
  })
  assert.deepEqual(winBoth, { plugin: 'claude-mem', reason: 'cwd_observer_sessions' })

  // 2. Unix .claude-mem/observer-sessions path alone (even if title was overwritten by summary)
  const unixDot = classifyBackgroundPluginSession({
    engine: 'claude',
    cwd: '/Users/alice/.claude-mem/observer-sessions/session-42',
    title: 'Tool output summary',
  })
  assert.deepEqual(unixDot, { plugin: 'claude-mem', reason: 'cwd_observer_sessions' })

  // 3. Generic observer-sessions path without prompt signature
  const genericPath = classifyBackgroundPluginSession({
    engine: 'claude',
    cwd: 'D:\\AI-Workspace\\ai-memory\\data\\observer-sessions\\-22',
    title: 'Custom summary',
  })
  assert.deepEqual(genericPath, { plugin: 'observer', reason: 'cwd_observer_sessions' })

  // 4. Prompt signatures in an ordinary cwd
  assert.deepEqual(
    classifyBackgroundPluginSession({
      engine: 'claude',
      cwd: '/Users/alice/my-app',
      firstUser: 'Condense the tool payload below to under 12800 characters. It is going into an observation record.',
    }),
    { plugin: 'claude-mem', reason: 'prompt_condense_payload' },
  )
  assert.deepEqual(
    classifyBackgroundPluginSession({
      engine: 'claude',
      cwd: '/Users/alice/my-app',
      firstUser: '<observed_from_primary_session>\n<user_request>hello</user_request>\n</observed_from_primary_session>',
    }),
    { plugin: 'claude-mem', reason: 'prompt_observed_xml' },
  )
  assert.deepEqual(
    classifyBackgroundPluginSession({
      engine: 'claude',
      cwd: '/Users/alice/my-app',
      firstUser: 'Hello memory agent, you are continuing to observe the primary Claude session.',
    }),
    { plugin: 'claude-mem', reason: 'prompt_memory_agent' },
  )
  assert.deepEqual(
    classifyBackgroundPluginSession({
      engine: 'claude',
      cwd: '/Users/alice/my-app',
      firstUser: 'You are a Claude-Mem, a specialized observer tool for creating searchable memory.',
    }),
    { plugin: 'claude-mem', reason: 'prompt_claude_mem_observer' },
  )

  // 5. Encoded project dir fallback when cwd is missing
  assert.deepEqual(
    classifyBackgroundPluginSession({
      engine: 'claude',
      file: 'C:\\Users\\alice\\.claude\\projects\\D--AI-Workspace-ai-memory-data-observer-sessions--22\\abc.jsonl',
      title: '(untitled)',
    }),
    { plugin: 'observer', reason: 'encoded_project_dir' },
  )
  assert.deepEqual(
    classifyBackgroundPluginSession({
      engine: 'claude',
      file: '/Users/alice/.claude/projects/-Users-alice--claude-mem-observer-sessions/abc.jsonl',
      title: '(untitled)',
    }),
    { plugin: 'claude-mem', reason: 'encoded_project_dir' },
  )

  // 6. Explicit transcript metadata
  assert.equal(extractBackgroundPluginMeta({ isObserver: true, plugin: 'claude-mem' }), 'claude-mem')
  assert.equal(extractBackgroundPluginMeta({ metadata: { source: 'claude-mem' } }), 'claude-mem')
  assert.equal(extractBackgroundPluginMeta({ type: 'user', cwd: '/work/app' }), undefined)
  assert.deepEqual(
    classifyBackgroundPluginSession({ cwd: '/work/app', title: 'Anything', metaPlugin: 'claude-mem' }),
    { plugin: 'claude-mem', reason: 'transcript_meta' },
  )

  // 7. False-positive guards: normal user sessions MUST NEVER be classified as background plugins!
  assert.equal(
    classifyBackgroundPluginSession({
      engine: 'claude',
      cwd: '/Users/alice/repos/claude-mem',
      firstUser: 'Add tests for the observer worker',
    }),
    undefined,
    'working inside a claude-mem source repo must NOT be filtered',
  )
  assert.equal(
    classifyBackgroundPluginSession({
      engine: 'claude',
      cwd: '/Users/alice/repos/observer-sessions-demo',
      firstUser: 'Bootstrap project',
    }),
    undefined,
    'directory merely prefixed with observer-sessions- must NOT be filtered',
  )
  assert.equal(
    classifyBackgroundPluginSession({
      engine: 'claude',
      cwd: '/Users/alice/my-app',
      firstUser: 'Why did claude-mem send Condense the tool payload below in my logs?',
    }),
    undefined,
    'discussing observer prompts mid-sentence must NOT be filtered',
  )
  assert.equal(
    classifyBackgroundPluginSession({
      engine: 'claude',
      cwd: '/Users/alice/my-app',
      firstUser: '<claude-mem-context>remembered facts</claude-mem-context>\nFix the login bug',
    }),
    undefined,
    'normal user session with injected claude-mem-context hook must NOT be filtered',
  )
  assert.equal(
    classifyBackgroundPluginSession({
      engine: 'claude',
      cwd: '/Users/alice/my-app',
      firstUser: 'Help me parse <observed_from_primary_session> tags',
    }),
    undefined,
    'mentioning XML tag mid-sentence must NOT be filtered',
  )
})

test('parseExternalSessionQuery and matchesExternalSessionQuery support positive search and -keyword / -"phrase" exclusions', () => {
  const rows = [
    {
      agentId: 'claude',
      engineRef: 'ses-normal',
      title: 'Refactor auth - Login flow',
      cwd: '/Users/dev/my-app',
      sourceLabel: 'Claude Code',
    },
    {
      agentId: 'claude',
      engineRef: 'ses-flag',
      title: 'Fix --fork-session handling',
      cwd: '/Users/dev/anywhere-ai',
      sourceLabel: 'Claude Code',
    },
    {
      agentId: 'claude',
      engineRef: 'ses-obs-1',
      title: 'Condense the tool payload below to under 12800 characters',
      cwd: 'D:\\AI-Workspace\\ai-memory\\data\\observer-sessions\\-22',
      sourceLabel: 'Claude Code',
      backgroundPlugin: 'claude-mem',
    },
    {
      agentId: 'codex',
      engineRef: 'thr-staging',
      title: 'Deploy staging worker',
      cwd: '/Users/dev/staging-ops',
      sourceLabel: 'Codex Desktop',
    },
  ]

  const filter = (q: string) => {
    const parsed = parseExternalSessionQuery(q)
    return rows.filter((r) => matchesExternalSessionQuery(r, parsed)).map((r) => r.engineRef)
  }

  // Positive substring / multi-token matching preserved
  assert.deepEqual(filter('refactor'), ['ses-normal'])
  assert.deepEqual(filter('my-app'), ['ses-normal'])
  assert.deepEqual(filter('Refactor auth - Login'), ['ses-normal'])
  assert.deepEqual(filter('--fork-session'), ['ses-flag'])
  assert.deepEqual(filter('"Login flow"'), ['ses-normal'])

  // Single and multi-keyword exclusions
  assert.deepEqual(filter('-observer'), ['ses-normal', 'ses-flag', 'thr-staging'])
  assert.deepEqual(filter('-observer-sessions'), ['ses-normal', 'ses-flag', 'thr-staging'])
  assert.deepEqual(filter('claude -observer'), ['ses-normal', 'ses-flag'])
  assert.deepEqual(filter('-observer -staging'), ['ses-normal', 'ses-flag'])
  assert.deepEqual(filter('-claude-mem'), ['ses-normal', 'ses-flag', 'thr-staging'])

  // Quoted exclusions including `- "phrase"` with space (Issue #37)
  assert.deepEqual(filter('-"Condense the tool payload"'), ['ses-normal', 'ses-flag', 'thr-staging'])
  assert.deepEqual(filter('- "Condense the tool payload"'), ['ses-normal', 'ses-flag', 'thr-staging'])
  assert.deepEqual(filter('claude - "Condense the tool payload" -fork'), ['ses-normal'])

  // Bare `-` mid-typing or unclosed quote must not crash or blank out valid results
  assert.deepEqual(filter('-'), ['ses-normal', 'ses-flag', 'ses-obs-1', 'thr-staging'])
  assert.deepEqual(filter('-"Condense the tool'), ['ses-normal', 'ses-flag', 'thr-staging'])
})

test('scanClaudeSessions skips observer sessions by default without starving maxFiles, preserves subagents, and supports opt-in inclusion', () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-claude-obs-'))
  try {
    const projReal = join(root, 'projects', '-Users-alice-my-app')
    const projRepo = join(root, 'projects', '-Users-alice-repos-claude-mem')
    const projObs = join(root, 'projects', 'D--AI-Workspace-ai-memory-data-observer-sessions--22')
    mkdirSync(projReal, { recursive: true })
    mkdirSync(projRepo, { recursive: true })
    mkdirSync(projObs, { recursive: true })

    const now = Date.now()
    // 2 normal user sessions (older mtimes than observer noise!)
    const realFile1 = join(projReal, 'real-1.jsonl')
    writeJsonl(realFile1, [
      { type: 'user', sessionId: 'real-1', cwd: '/Users/alice/my-app', timestamp: new Date(now - 60_000).toISOString(), message: { role: 'user', content: 'Fix auth bug' } },
      { type: 'assistant', sessionId: 'real-1', timestamp: new Date(now - 55_000).toISOString(), message: { role: 'assistant', content: [{ type: 'text', text: 'Done' }], stop_reason: 'end_turn' } },
    ], now - 55_000)

    const realRepoFile = join(projRepo, 'real-repo.jsonl')
    writeJsonl(realRepoFile, [
      { type: 'user', sessionId: 'real-repo', cwd: '/Users/alice/repos/claude-mem', timestamp: new Date(now - 50_000).toISOString(), message: { role: 'user', content: 'Refactor observer storage' } },
    ], now - 50_000)

    // Subagent transcript (must remain governed by includeSubagents, never miscounted as background plugin)
    const subFile = join(projReal, 'agent-sub1.jsonl')
    writeJsonl(subFile, [
      { type: 'user', sessionId: 'real-1', agentId: 'sub1', isSidechain: true, cwd: '/Users/alice/my-app', timestamp: new Date(now - 45_000).toISOString(), message: { role: 'user', content: 'Inspect files' } },
    ], now - 45_000)

    // 4 newer background plugin observer sessions (more than maxFiles=2!)
    const obsPathFile = join(projObs, 'obs-path.jsonl')
    writeJsonl(obsPathFile, [
      { type: 'user', sessionId: 'obs-path', cwd: 'D:\\AI-Workspace\\ai-memory\\data\\observer-sessions\\-22', timestamp: new Date(now - 10_000).toISOString(), message: { role: 'user', content: 'Condense the tool payload below to under 12800 characters. It is going into an observation record.' } },
    ], now - 10_000)

    const obsPromptAiTitleFile = join(projReal, 'obs-prompt.jsonl')
    writeJsonl(obsPromptAiTitleFile, [
      { type: 'user', sessionId: 'obs-prompt', cwd: '/Users/alice/my-app', timestamp: new Date(now - 9_000).toISOString(), message: { role: 'user', content: 'Condense the tool payload below to under 12800 characters.' } },
      { type: 'ai-title', sessionId: 'obs-prompt', aiTitle: 'Payload condensation' },
    ], now - 9_000)

    const obsXmlFile = join(projReal, 'obs-xml.jsonl')
    writeJsonl(obsXmlFile, [
      { type: 'user', sessionId: 'obs-xml', cwd: '/Users/alice/my-app', timestamp: new Date(now - 8_000).toISOString(), message: { role: 'user', content: '<observed_from_primary_session>tool output</observed_from_primary_session>' } },
    ], now - 8_000)

    const obsMetaFile = join(projReal, 'obs-meta.jsonl')
    writeJsonl(obsMetaFile, [
      { type: 'user', sessionId: 'obs-meta', cwd: '/Users/alice/my-app', isObserver: true, plugin: 'claude-mem', timestamp: new Date(now - 7_000).toISOString(), message: { role: 'user', content: 'Synthetic turn' } },
    ], now - 7_000)

    // Default scan with maxFiles=2 and includeSubagents=false:
    // Must skip all 4 newer observer sessions AND still return both older real sessions!
    const skipped: SkippedBackgroundPluginSession[] = []
    const defaultScan = scanClaudeSessions({
      root,
      maxFiles: 2,
      includeSubagents: false,
      onSkippedBackgroundPlugin: (s) => skipped.push(s),
    })
    assert.deepEqual(
      defaultScan.map((s) => s.engineRef).sort(),
      ['real-1', 'real-repo'],
      'default scan must skip observer sessions without letting them starve maxFiles',
    )
    assert.deepEqual(
      skipped.map((s) => s.engineRef).sort(),
      ['obs-meta', 'obs-path', 'obs-prompt', 'obs-xml'],
      'all 4 observer sessions must be reported as skipped (and not the subagent)',
    )

    // Default scan with includeSubagents=true keeps subagents intact while still skipping observers
    const withSub = scanClaudeSessions({ root, includeSubagents: true })
    assert.ok(withSub.some((s) => s.isSubagent && s.parentEngineRef === 'real-1'), 'subagent must still be returned')
    assert.ok(!withSub.some((s) => s.engineRef.startsWith('obs-')), 'observers stay excluded by default')

    // Explicit opt-in returns observer sessions with plugin badges
    const withBg = scanClaudeSessions({ root, includeSubagents: false, includeBackgroundPlugins: true })
    assert.equal(withBg.length, 6)
    const obsPath = withBg.find((s) => s.engineRef === 'obs-path')
    assert.equal(obsPath?.isBackgroundPlugin, true)
    assert.equal(obsPath?.backgroundPlugin, 'claude-mem')
    const real1 = withBg.find((s) => s.engineRef === 'real-1')
    assert.equal(real1?.isBackgroundPlugin, undefined)

    // Direct `files` lookup always returns the explicitly requested observer file
    const direct = scanClaudeSessions({ root, files: [obsPathFile] })
    assert.equal(direct.length, 1)
    assert.equal(direct[0]!.engineRef, 'obs-path')
    assert.equal(direct[0]!.isBackgroundPlugin, true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('DeviceNode.discoverExternalSessions hides background plugins by default, supports includeBackgroundPlugins toggle, and applies -keyword exclusions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-node-obs-'))
  const home = join(dir, 'home')
  const claudeRoot = join(home, '.claude')
  const stateDir = join(dir, 'state')
  const workDir = join(dir, 'work')
  mkdirSync(join(claudeRoot, 'projects', '-work-app'), { recursive: true })
  mkdirSync(join(claudeRoot, 'projects', 'D--AI-Workspace-ai-memory-data-observer-sessions--22'), { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(workDir, { recursive: true })

  const now = Date.now()
  writeJsonl(join(claudeRoot, 'projects', '-work-app', 'user-1.jsonl'), [
    { type: 'user', sessionId: 'user-1', cwd: '/work/app', timestamp: new Date(now - 30_000).toISOString(), message: { role: 'user', content: 'Implement feature A' } },
  ], now - 30_000)
  writeJsonl(join(claudeRoot, 'projects', '-work-app', 'user-2.jsonl'), [
    { type: 'user', sessionId: 'user-2', cwd: '/work/staging', timestamp: new Date(now - 20_000).toISOString(), message: { role: 'user', content: 'Debug staging deploy' } },
  ], now - 20_000)
  writeJsonl(join(claudeRoot, 'projects', 'D--AI-Workspace-ai-memory-data-observer-sessions--22', 'obs-1.jsonl'), [
    { type: 'user', sessionId: 'obs-1', cwd: 'D:\\AI-Workspace\\ai-memory\\data\\observer-sessions\\-22', timestamp: new Date(now - 10_000).toISOString(), message: { role: 'user', content: 'Condense the tool payload below to under 12800 characters.' } },
  ], now - 10_000)
  writeJsonl(join(claudeRoot, 'projects', '-work-app', 'agent-child.jsonl'), [
    { type: 'user', sessionId: 'user-1', agentId: 'child', isSidechain: true, cwd: '/work/app', timestamp: new Date(now - 5_000).toISOString(), message: { role: 'user', content: 'Subagent work' } },
  ], now - 5_000)

  const node = new DeviceNode({
    hubUrl: 'http://127.0.0.1:1',
    stateDir,
    homeDir: home,
    locations: {
      home: { path: home, source: 'default' },
      vault: { path: join(home, 'vault'), source: 'default' },
      workspace: { path: workDir, source: 'default' },
      shellData: { path: join(home, 'shell'), source: 'default' },
    },
    store: fileTokenStore(join(stateDir, 'token.json')),
    device: { name: 'test-dev', platform: 'macos', os: { name: 'darwin' }, app: { name: 'test', version: '0.1.7' } },
    agents: [{ id: 'claude', name: 'Claude Code', adapter: stubClaudeAdapter() }],
    discovery: { claude: claudeRoot, homeDir: home, autoSync: false },
    discoveryIntervalMs: 0,
  })

  try {
    // 1. Default: observer hidden, hiddenBackgroundCount=1, subagent excluded
    const resDefault = await node.discoverExternalSessions({ limit: 50 })
    assert.deepEqual(resDefault.sessions.map((s) => s.engineRef).sort(), ['user-1', 'user-2'])
    assert.equal(resDefault.total, 2)
    assert.equal(resDefault.hiddenBackgroundCount, 1)

    // 2. Toggle ON: observer shown with metadata, hiddenBackgroundCount=0
    const resShown = await node.discoverExternalSessions({ limit: 50, includeBackgroundPlugins: true })
    assert.deepEqual(resShown.sessions.map((s) => s.engineRef).sort(), ['obs-1', 'user-1', 'user-2'])
    assert.equal(resShown.total, 3)
    assert.equal(resShown.hiddenBackgroundCount, 0)
    const obsRow = resShown.sessions.find((s) => s.engineRef === 'obs-1')
    assert.equal(obsRow?.isBackgroundPlugin, true)
    assert.equal(obsRow?.backgroundPlugin, 'claude-mem')

    // 3. Exclusion query `-staging` filters normal items
    const resExcludeNormal = await node.discoverExternalSessions({ limit: 50, query: '-staging' })
    assert.deepEqual(resExcludeNormal.sessions.map((s) => s.engineRef), ['user-1'])
    assert.equal(resExcludeNormal.hiddenBackgroundCount, 1)

    // 4. Searching `observer` while hidden reports hiddenBackgroundCount=1 so UI can offer 1-click reveal
    const resSearchObs = await node.discoverExternalSessions({ limit: 50, query: 'observer' })
    assert.equal(resSearchObs.sessions.length, 0)
    assert.equal(resSearchObs.hiddenBackgroundCount, 1)

    // 5. Exclusion query when toggle is ON excludes observer by `-observer` or `- "Condense the tool payload"`
    const resShownExclude = await node.discoverExternalSessions({
      limit: 50,
      includeBackgroundPlugins: true,
      query: '- "Condense the tool payload" -staging',
    })
    assert.deepEqual(resShownExclude.sessions.map((s) => s.engineRef), ['user-1'])
    assert.equal(resShownExclude.hiddenBackgroundCount, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
