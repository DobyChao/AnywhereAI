import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// @ts-expect-error production runtime is plain ESM
import { PROJECT_BOT_MCP_TOOL, PROJECT_BOT_MCP_TOOLS, PROJECT_BOT_NATIVE_READ_TOOLS, PROJECT_BOT_NATIVE_WRITE_TOOLS, PROJECT_BOT_NATIVE_EXEC_WEB_TOOLS, PROJECT_BOT_NATIVE_INTERACTION_TOOLS, PROJECT_BOT_NATIVE_TOOLS, PROJECT_BOT_DENY_REASON, isProjectBotToolAllowed, normalizeProjectDocPath, enforceProjectBotPolicy } from '../runtime/project-bot-policy.mjs'
// @ts-expect-error production runtime is plain ESM
import { projectBotContract } from '../runtime/platform-prompt.mjs'

const protocolProject = await import('../../packages/protocol/src/project.ts' as string) as {
  PROJECT_BOT_TOOLS: readonly string[]
  PROJECT_BOT_MCP_TOOLS: readonly string[]
}

test('PROJECT_BOT_MCP_TOOLS matches exact 21 canonical tools in @anywhereai/protocol', () => {
  assert.equal(PROJECT_BOT_MCP_TOOL, 'mcp__anywhere__project_board')
  assert.equal(PROJECT_BOT_MCP_TOOLS.size, 21)
  assert.ok(PROJECT_BOT_MCP_TOOLS.has('mcp__anywhere__task_cancel'))
  assert.ok(PROJECT_BOT_MCP_TOOLS.has('mcp__anywhere__inbox_request'))
  assert.ok(PROJECT_BOT_MCP_TOOLS.has('mcp__anywhere__todo_add'))
  assert.ok(PROJECT_BOT_MCP_TOOLS.has('mcp__anywhere__device_list'))
  assert.ok(PROJECT_BOT_MCP_TOOLS.has('mcp__anywhere__session_list'))
  assert.ok(PROJECT_BOT_MCP_TOOLS.has('mcp__anywhere__reminder'))
  assert.ok(PROJECT_BOT_MCP_TOOLS.has('mcp__anywhere__schedule'))
  assert.ok(PROJECT_BOT_MCP_TOOLS.has('mcp__anywhere__watcher'))
  assert.deepEqual([...PROJECT_BOT_MCP_TOOLS].sort(), [...protocolProject.PROJECT_BOT_MCP_TOOLS].sort())
  assert.deepEqual(
    [...PROJECT_BOT_MCP_TOOLS].map((t) => t.replace('mcp__anywhere__', '')).sort(),
    [...protocolProject.PROJECT_BOT_TOOLS].sort(),
  )
})

test('isProjectBotToolAllowed permits 21 MCP tools, native read/write/exec/web/browser, and ask_user; bans peer-bot/subagent/other MCP and honors adaptive native capabilities', () => {
  for (const ok of [
    ...PROJECT_BOT_NATIVE_READ_TOOLS,
    ...PROJECT_BOT_NATIVE_WRITE_TOOLS,
    ...PROJECT_BOT_NATIVE_EXEC_WEB_TOOLS,
    ...PROJECT_BOT_NATIVE_INTERACTION_TOOLS,
    'browser_task',
    ...PROJECT_BOT_MCP_TOOLS,
  ]) {
    assert.equal(isProjectBotToolAllowed(ok), true, `${ok} should be allowed`)
  }
  assert.ok(PROJECT_BOT_NATIVE_TOOLS.has('ask_user'))
  assert.ok(PROJECT_BOT_NATIVE_TOOLS.has('read_own_chat'))
  assert.ok(PROJECT_BOT_NATIVE_TOOLS.has('bash'))
  assert.ok(PROJECT_BOT_NATIVE_TOOLS.has('web_search'))
  assert.ok(PROJECT_BOT_NATIVE_TOOLS.has('present'))
  assert.equal(PROJECT_BOT_NATIVE_TOOLS.has('ask_user_question'), false, 'DS-Bot uses ask_user only')

  // Browser plugin off disables browser_task cleanly
  assert.equal(isProjectBotToolAllowed('browser_task', { browserPlugin: null }), false)

  // Hub-persisted scheduling/monitoring/reminder MCP tools stay allowed despite ephemeral native flags; explicit exclusions still apply
  assert.equal(isProjectBotToolAllowed('mcp__anywhere__schedule', { nativeCapabilities: { nativeSchedule: true } }), true)
  assert.equal(isProjectBotToolAllowed('mcp__anywhere__watcher', { nativeCapabilities: { nativeMonitor: true } }), true)
  assert.equal(isProjectBotToolAllowed('mcp__anywhere__reminder', { nativeCapabilities: { nativeReminder: true } }), true)
  assert.equal(isProjectBotToolAllowed('mcp__anywhere__project_board', { nativeCapabilities: { nativeSchedule: true } }), true)
  assert.equal(isProjectBotToolAllowed('mcp__anywhere__schedule', { excludedMcpTools: ['mcp__anywhere__schedule'] }), false)

  for (const blocked of [
    'exec', 'shell', 'browser', 'subagent', 'create_bot', 'list_bots', 'message_bot', 'read_group_chat', 'remember', 'run_code',
    'mcp__anywhere__task_create', 'mcp__anywhere__chief_board', 'mcp__anywhere__project_dispatch',
    'mcp__anywhere__device_tools', 'mcp__anywhere__project_sessions', 'mcp__anywhere__agent_sessions',
    'mcp__anywhere__agent_digest', 'mcp__anywhere__session_open', 'mcp__anywhere__project_todo_add',
    'mcp__anywhere__report_deliver', 'mcp__other__tool', '',
  ]) {
    assert.equal(isProjectBotToolAllowed(blocked), false, `${blocked} must be blocked`)
  }
})

test('normalizeProjectDocPath normalizes valid relative paths and rejects traversal/protected/absolute paths', () => {
  assert.equal(normalizeProjectDocPath('projects/app.md'), 'projects/app')
  assert.equal(normalizeProjectDocPath('/projects/group/app/'), 'projects/group/app')
  assert.equal(normalizeProjectDocPath('./projects/app.MD'), 'projects/app')
  assert.equal(normalizeProjectDocPath(null), null)
  assert.equal(normalizeProjectDocPath(''), null)
  assert.equal(normalizeProjectDocPath('   '), null)
  assert.equal(normalizeProjectDocPath('../outside'), null)
  assert.equal(normalizeProjectDocPath('projects/../sealed/secret'), null)
  assert.equal(normalizeProjectDocPath('C:/abs/path/projects/app.md'), null)
  assert.equal(normalizeProjectDocPath('\\\\server\\share\\projects\\app.md'), null)
  assert.equal(normalizeProjectDocPath('sealed/secret.md'), null)
  assert.equal(normalizeProjectDocPath('system/home.md'), null)
  assert.equal(normalizeProjectDocPath('journal/2026/11/2026-11-29.md'), null)
  assert.equal(normalizeProjectDocPath('inbox/tasks.md'), null)
  assert.equal(normalizeProjectDocPath('memory.md'), null)
  assert.equal(normalizeProjectDocPath('AGENTS.md'), null)
  assert.equal(normalizeProjectDocPath('projects/AGENTS.md'), null)
  assert.equal(normalizeProjectDocPath('projects/_module.md'), null)
  assert.equal(normalizeProjectDocPath('projects/sub/agents.md'), null)
  assert.equal(normalizeProjectDocPath('/'), null)
  assert.equal(normalizeProjectDocPath('.md'), null)
  assert.equal(normalizeProjectDocPath('///'), null)
  assert.equal(normalizeProjectDocPath('  /  '), null)
})

test('enforceProjectBotPolicy applies 4-layer isolation, strips bot-identity, supports idempotent re-calls and live docPath updates', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-pbot-policy-'))
  const vault = join(root, 'vault')
  mkdirSync(join(vault, 'projects', 'app'), { recursive: true })
  writeFileSync(join(vault, 'projects', 'app.md'), '# App')

  try {
    const globalToolsList = [
      { name: 'read' }, { name: 'glob' }, { name: 'grep' }, { name: 'read_image' },
      { name: 'write' }, { name: 'edit' }, { name: 'apply_patch' },
      { name: 'ask_user' }, { name: 'bash' }, { name: 'exec' }, { name: 'shell' },
      { name: 'browser_task' }, { name: 'subagent' }, { name: 'create_bot' }, { name: 'message_bot' }, { name: 'run_code' },
    ]
    const restrictions: Array<{ allow?: string[]; deny?: string[] }> = []
    const preExecuteHandlers: Array<(exec: any, next: () => Promise<any>) => Promise<any>> = []
    const promptAssembleHandlers: Array<(assembly: any, context: any, next: () => Promise<any>) => Promise<any>> = []
    const sandboxModes: Array<{ session: unknown; mode: string }> = []
    const promptSections: Array<{ name: string; order: number; interpolate: boolean; text: string; disposed?: boolean }> = []

    const session = { id: 'sess-pbot', cwd: vault }
    const agent = {
      id: 'ag_pbot',
      session,
      ctx: {
        get: (key: string) => key === 'tools'
          ? {
              definitions: () => globalToolsList,
              restrict: (filter: { allow?: string[]; deny?: string[] }) => { restrictions.push(filter); return () => {} },
            }
          : undefined,
        on: (event: string, fn: any) => {
          if (event === 'tools/pre-execute') preExecuteHandlers.push(fn)
          if (event === 'system-prompt/assemble') promptAssembleHandlers.push(fn)
          return () => {}
        },
        effect: (fn: () => void) => { fn() },
        systemPrompt: {
          section: (s: any) => {
            const entry = { ...s, disposed: false }
            promptSections.push(entry)
            return () => { entry.disposed = true }
          },
        },
      },
    }

    const unboundContract = projectBotContract(vault, { name: 'App', slug: 'app', docPath: null })
    const first = enforceProjectBotPolicy({
      agent,
      setSandboxMode: (s: unknown, mode: string) => sandboxModes.push({ session: s, mode }),
      vault,
      docPath: null,
      contractText: unboundContract,
    })

    assert.equal(first.alreadyApplied, false)
    assert.deepEqual(first.allowedGlobal.sort(), ['apply_patch', 'ask_user', 'bash', 'browser_task', 'edit', 'glob', 'grep', 'read', 'read_image', 'write'])
    for (const banned of ['exec', 'shell', 'subagent', 'create_bot', 'message_bot']) {
      assert.ok(first.deniedGlobal.includes(banned), `${banned} must be denied in Layer 1`)
    }
    assert.ok(!first.allowedGlobal.includes('run_code') && !first.deniedGlobal.includes('run_code'))
    assert.deepEqual(sandboxModes, [{ session, mode: 'danger-full-access' }])
    assert.equal(promptSections.length, 1)
    assert.equal(promptSections[0]!.order, 640)
    assert.equal(promptSections[0]!.interpolate, false)
    assert.match(promptSections[0]!.text, /当前未绑定项目文档/)

    // Layer: system-prompt/assemble strips ds-bot `bot-identity` and disallowed `tool:*` sections while preserving bash & browser_task
    assert.equal(promptAssembleHandlers.length, 1)
    const assembled = await promptAssembleHandlers[0]!(
      {},
      {},
      async () => ({
        sections: [
          { name: 'bot-identity', text: 'DS-Bot conflicting prompt' },
          { name: 'tool:message_bot', text: 'Use message_bot' },
          { name: 'tool:bash', text: 'Use bash' },
          { name: 'tool:browser_task', text: 'Use browser_task' },
          { name: 'tool:read', text: 'Use read' },
          { name: 'anywhere-platform-contract', text: unboundContract },
        ],
      }),
    )
    assert.deepEqual(
      assembled.sections.map((s: any) => s.name),
      ['tool:bash', 'tool:browser_task', 'tool:read', 'anywhere-platform-contract'],
    )

    const guard = preExecuteHandlers[0]!
    const nextAllow = async () => ({ kind: 'allow' })
    assert.deepEqual(await guard({ name: 'read', input: { path: 'projects/app.md' } }, nextAllow), { kind: 'allow' })
    // Default-open (`project_code`) allows normal local paths while still enforcing Vault scope (`bots/org.md` denied; `bots/<self>/` allowed)
    assert.deepEqual(await guard({ name: 'write', input: { path: '/tmp/any-local-file.txt', content: 'ok' } }, nextAllow), { kind: 'allow' })
    assert.equal((await guard({ name: 'write', input: { path: join(vault, 'bots/org.md'), content: 'evil' } }, nextAllow)).kind, 'deny')
    assert.deepEqual(await guard({ name: 'write', input: { path: join(vault, 'bots/ag_pbot/memory.md'), content: 'ok' } }, nextAllow), { kind: 'allow' })
    assert.deepEqual(await guard({ name: 'ask_user', input: { question: 'proceed?' } }, nextAllow), { kind: 'allow' })
    assert.deepEqual(await guard({ name: 'bash', input: { cmd: 'ls' } }, nextAllow), { kind: 'allow' })
    assert.deepEqual(await guard({ name: 'browser_task', input: { goal: 'open' } }, nextAllow), { kind: 'allow' })
    assert.deepEqual(await guard({ name: 'mcp__anywhere__project_board', input: {} }, nextAllow), { kind: 'allow' })
    assert.deepEqual(await guard({ name: 'mcp__anywhere__device_list', input: {} }, nextAllow), { kind: 'allow' })
    assert.deepEqual(await guard({ name: 'mcp__anywhere__device_call', input: { tool: 'fs.list', args: { path: '/work/app' } } }, nextAllow), { kind: 'allow' })
    assert.deepEqual(await guard({ name: 'mcp__anywhere__session_list', input: {} }, nextAllow), { kind: 'allow' })
    assert.deepEqual(await guard({ name: 'mcp__anywhere__todo_add', input: { text: 'demo' } }, nextAllow), { kind: 'allow' })
    assert.deepEqual(await guard({ name: 'mcp__anywhere__reminder', input: { action: 'list' } }, nextAllow), { kind: 'allow' })
    assert.deepEqual(await guard({ name: 'mcp__anywhere__schedule', input: { action: 'list' } }, nextAllow), { kind: 'allow' })
    assert.deepEqual(await guard({ name: 'mcp__anywhere__watcher', input: { action: 'list' } }, nextAllow), { kind: 'allow' })

    assert.equal((await guard({ name: 'message_bot', input: { to: 'other' } }, nextAllow)).reason, PROJECT_BOT_DENY_REASON)
    assert.equal((await guard({ name: 'create_bot', input: { name: 'rogue' } }, nextAllow)).kind, 'deny')
    assert.equal((await guard({ name: 'mcp__anywhere__chief_board', input: {} }, nextAllow)).kind, 'deny')
    assert.equal((await guard({ name: 'mcp__anywhere__project_todo_add', input: {} }, nextAllow)).kind, 'deny')

    // Identical second call is an idempotent no-op
    const second = enforceProjectBotPolicy({ agent, vault, docPath: null, contractText: unboundContract })
    assert.equal(second.alreadyApplied, true)
    assert.equal(second.updated, false)
    assert.equal(restrictions.length, 1)
    assert.equal(preExecuteHandlers.length, 1)
    assert.equal(promptSections.length, 1)

    // Live docPath + contractText update refreshes enforcement and prompt without stacking listeners
    const boundContract = projectBotContract(vault, { name: 'App', slug: 'app', docPath: 'projects/app' })
    const third = enforceProjectBotPolicy({ agent, vault, docPath: 'projects/app', contractText: boundContract })
    assert.equal(third.alreadyApplied, true)
    assert.equal(third.updated, true)
    assert.equal(third.docPath, 'projects/app')
    assert.equal(restrictions.length, 1, 'Layer 1 restrict is not repeated')
    assert.equal(preExecuteHandlers.length, 1, 'Layer 3 pre-execute listener does not stack')
    assert.equal(promptSections.length, 2)
    assert.equal(promptSections[0]!.disposed, true, 'previous prompt section was disposed cleanly')
    assert.equal(promptSections[1]!.disposed, false)
    assert.match(promptSections[1]!.text, /已绑定/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Project Bot policy allows explicitly mounted third-party user MCP tools while staying fail-closed for unmounted, anywhere-only, and native restricted tools', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-pbot-usermcp-'))
  const vault = join(root, 'vault')
  mkdirSync(join(vault, 'projects'), { recursive: true })
  writeFileSync(join(vault, 'projects', 'app.md'), '# app')

  try {
    // Pure predicate checks
    assert.equal(isProjectBotToolAllowed('mcp__linear__list_issues'), false, 'must fail closed without isUserMcpTool')
    assert.equal(
      isProjectBotToolAllowed('mcp__linear__list_issues', { isUserMcpTool: (n: string) => n === 'mcp__linear__list_issues' }),
      true,
    )
    assert.equal(
      isProjectBotToolAllowed('mcp__github__delete_repo', { isUserMcpTool: (n: string) => n === 'mcp__linear__list_issues' }),
      false,
    )
    // Defense in depth: even a buggy predicate returning true for everything can NEVER unlock Chief-only mcp__anywhere__* or peer-bot tools
    const alwaysTrue = () => true
    assert.equal(isProjectBotToolAllowed('mcp__anywhere__task_create', { isUserMcpTool: alwaysTrue }), false)
    assert.equal(isProjectBotToolAllowed('mcp__anywhere__chief_board', { isUserMcpTool: alwaysTrue }), false)
    assert.equal(isProjectBotToolAllowed('mcp__anywhere__device_list', { isUserMcpTool: alwaysTrue }), true)
    assert.equal(isProjectBotToolAllowed('mcp__anywhere__device_call', { isUserMcpTool: alwaysTrue }), true)
    assert.equal(isProjectBotToolAllowed('message_bot', { isUserMcpTool: alwaysTrue }), false)
    assert.equal(isProjectBotToolAllowed('create_bot', { isUserMcpTool: alwaysTrue }), false)
    assert.equal(isProjectBotToolAllowed('subagent', { isUserMcpTool: alwaysTrue }), false)
    assert.equal(isProjectBotToolAllowed('bash', { isUserMcpTool: alwaysTrue }), true)
    assert.equal(isProjectBotToolAllowed('browser_task', { isUserMcpTool: alwaysTrue }), true)
    assert.equal(isProjectBotToolAllowed('mcp__anywhere__project_board', { isUserMcpTool: alwaysTrue }), true)

    // Live agent enforcement: dynamic mount & unmount reflected in llm/stream, tools.restrict, and tools/pre-execute
    const mountedUserTools = new Set<string>(['mcp__linear__list_issues'])
    const llmStreamListeners: any[] = []
    const changeListeners: any[] = []
    let preExecGuard: any
    const restrictions: Array<{ allow?: string[]; deny?: string[] }> = []

    const rootCtx = {
      get: (key: string) => key === 'llm'
        ? {
            stream: async (opts: any) => {
              let idx = 0
              const run = (): any => {
                const fn = llmStreamListeners[idx++]
                if (!fn) return { streamed: opts.tools.map((t: any) => t.name) }
                return fn(opts, run)
              }
              return run()
            },
          }
        : undefined,
      on: (event: string, fn: any) => {
        if (event === 'llm/stream') llmStreamListeners.push(fn)
        return () => {}
      },
    }

    const agent = {
      id: 'ag_pbot_mcp',
      session: { id: 'sess-pbot-mcp', cwd: vault },
      ctx: {
        root: rootCtx,
        get: (key: string) => key === 'tools'
          ? {
              definitions: (scope?: unknown) => scope
                ? [
                    { name: 'read' },
                    { name: 'message_bot' },
                    { name: 'mcp__anywhere__project_board' },
                    { name: 'mcp__anywhere__chief_board' },
                    { name: 'mcp__linear__list_issues' },
                    { name: 'mcp__unmounted__evil' },
                  ]
                : [],
              restrict: (filter: { allow?: string[]; deny?: string[] }) => {
                restrictions.push(filter)
                return () => {}
              },
            }
          : undefined,
        on: (event: string, fn: any) => {
          if (event === 'tools/change') changeListeners.push(fn)
          if (event === 'tools/pre-execute') preExecGuard = fn
          return () => {}
        },
        effect: (fn: () => any) => { fn() },
      },
    }

    const res = enforceProjectBotPolicy({
      agent,
      vault,
      docPath: 'projects/app',
      isUserMcpTool: (name: string) => mountedUserTools.has(name),
    })
    assert.ok(res.allowedGlobal.includes('mcp__linear__list_issues'))
    assert.ok(res.allowedGlobal.includes('mcp__anywhere__project_board'))
    assert.ok(res.deniedGlobal.includes('message_bot'))
    assert.ok(res.deniedGlobal.includes('mcp__anywhere__chief_board'))
    assert.ok(res.deniedGlobal.includes('mcp__unmounted__evil'))

    const llm = rootCtx.get('llm')!
    const out1 = await llm.stream({
      sessionId: 'sess-pbot-mcp',
      tools: [
        { name: 'read' },
        { name: 'message_bot' },
        { name: 'mcp__anywhere__project_board' },
        { name: 'mcp__anywhere__chief_board' },
        { name: 'mcp__linear__list_issues' },
        { name: 'mcp__unmounted__evil' },
      ],
    })
    assert.deepEqual(out1.streamed, ['read', 'mcp__anywhere__project_board', 'mcp__linear__list_issues'])

    const nextAllow = async () => ({ kind: 'allow' })
    assert.deepEqual(await preExecGuard({ name: 'mcp__linear__list_issues', input: {} }, nextAllow), { kind: 'allow' })
    assert.equal((await preExecGuard({ name: 'mcp__unmounted__evil', input: {} }, nextAllow)).kind, 'deny')
    assert.equal((await preExecGuard({ name: 'mcp__anywhere__chief_board', input: {} }, nextAllow)).kind, 'deny')
    assert.equal((await preExecGuard({ name: 'message_bot', input: { to: 'other' } }, nextAllow)).kind, 'deny')
    assert.equal((await preExecGuard({ name: 'write', input: { file_path: 'memory.md', content: 'x' } }, nextAllow)).kind, 'deny')
    assert.deepEqual(await preExecGuard({ name: 'write', input: { file_path: 'projects/app/notes.md', content: 'x' } }, nextAllow), { kind: 'allow' })

    // Unbind linear dynamically -> immediately blocked in llm/stream & tools/pre-execute & restrict
    mountedUserTools.delete('mcp__linear__list_issues')
    for (const fn of changeListeners) fn()
    assert.equal((await preExecGuard({ name: 'mcp__linear__list_issues', input: {} }, nextAllow)).kind, 'deny')
    const out2 = await llm.stream({
      sessionId: 'sess-pbot-mcp',
      tools: [
        { name: 'read' },
        { name: 'mcp__anywhere__project_board' },
        { name: 'mcp__linear__list_issues' },
      ],
    })
    assert.deepEqual(out2.streamed, ['read', 'mcp__anywhere__project_board'])
    assert.equal(restrictions[restrictions.length - 1]!.allow!.includes('mcp__linear__list_issues'), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Project Bot 3-tier path-based write policy defaults open (project_code) and enforces opt-in repo_markdown / vault_only, live config.md sync, and device_call fs.write while keeping native tools globally enabled', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-pbot-3tier-'))
  const vault = join(root, 'vault')
  const repo = join(root, 'repo')
  mkdirSync(join(vault, 'projects', 'demo'), { recursive: true })
  mkdirSync(join(vault, 'bots', 'pbot_demo'), { recursive: true })
  mkdirSync(join(repo, 'src'), { recursive: true })
  mkdirSync(join(repo, 'docs'), { recursive: true })

  try {
    let guard: any
    const agent = {
      id: 'pbot_demo',
      session: { id: 'ses_pbot_demo', cwd: vault },
      ctx: {
        get: () => ({
          definitions: () => [
            { name: 'read' }, { name: 'write' }, { name: 'edit' }, { name: 'apply_patch' }, { name: 'bash' },
          ],
          restrict: () => () => {},
        }),
        on: (ev: string, fn: any) => {
          if (ev === 'tools/pre-execute') guard = fn
          return () => {}
        },
        effect: (fn: () => void) => { fn() },
        systemPrompt: { section: () => () => {} },
      },
    }
    const nextAllow = async () => ({ kind: 'allow' })

    // Default (`project_code` open): native write & exec tools stay globally allowed, normal disk/repo writes allowed
    const res1 = enforceProjectBotPolicy({
      agent,
      vault,
      docPath: 'projects/demo',
      configDocPath: 'projects/demo/config',
      rootPath: repo,
      botId: 'pbot_demo',
    })
    assert.equal(res1.codeWritePolicy, 'project_code')
    assert.ok(res1.allowedGlobal.includes('write') && res1.allowedGlobal.includes('edit') && res1.allowedGlobal.includes('bash'))
    assert.deepEqual(await guard({ name: 'write', input: { path: join(vault, 'projects/demo/notes.md'), content: 'ok' } }, nextAllow), { kind: 'allow' })
    assert.deepEqual(await guard({ name: 'write', input: { path: join(repo, 'src/app.ts'), content: 'code ok' } }, nextAllow), { kind: 'allow' })
    assert.deepEqual(await guard({ name: 'write', input: { path: join(root, 'scratch/notes.txt'), content: 'normal disk ok' } }, nextAllow), { kind: 'allow' })
    assert.deepEqual(await guard({ name: 'mcp__anywhere__device_call', input: { tool: 'fs.write', args: { path: join(repo, 'src/app.ts') } } }, nextAllow), { kind: 'allow' })
    // Sensitive host paths and unauthorized Vault paths remain strictly blocked even under default open!
    assert.equal((await guard({ name: 'write', input: { path: join(vault, 'memory.md'), content: 'no' } }, nextAllow)).kind, 'deny')
    assert.equal((await guard({ name: 'write', input: { path: '/etc/anywhereai/core.env', content: 'no' } }, nextAllow)).kind, 'deny')

    // Opt-in tightening via live config.md (`vault_only`): denies repo & non-Vault writes, allows reads & Vault writes
    writeFileSync(join(vault, 'projects', 'demo', 'config.md'), '---\ntype: project-config\ncreated: 2026-12-10\ncode_write_policy: vault_only\n---\n# Config\n')
    assert.deepEqual(await guard({ name: 'read', input: { path: join(repo, 'src/app.ts') } }, nextAllow), { kind: 'allow' })
    assert.deepEqual(await guard({ name: 'mcp__anywhere__device_call', input: { tool: 'fs.read', args: { path: join(repo, 'src/app.ts') } } }, nextAllow), { kind: 'allow' })
    assert.equal((await guard({ name: 'write', input: { path: join(repo, 'src/app.ts'), content: 'x' } }, nextAllow)).kind, 'deny')
    assert.equal((await guard({ name: 'write', input: { path: join(repo, 'docs/design.md'), content: 'x' } }, nextAllow)).kind, 'deny')
    assert.equal((await guard({ name: 'mcp__anywhere__device_call', input: { tool: 'fs.write', args: { path: join(repo, 'docs/design.md') } } }, nextAllow)).kind, 'deny')

    // Opt-in tightening (`repo_markdown`): allows .md inside repo, denies code and out-of-repo writes
    writeFileSync(join(vault, 'projects', 'demo', 'config.md'), '---\ntype: project-config\ncreated: 2026-12-10\ncode_write_policy: repo_markdown\n---\n# Config\n')
    assert.deepEqual(await guard({ name: 'write', input: { path: join(repo, 'docs/design.md'), content: 'md ok' } }, nextAllow), { kind: 'allow' })
    assert.deepEqual(await guard({ name: 'mcp__anywhere__device_call', input: { tool: 'fs.write', args: { path: join(repo, 'docs/design.md') } } }, nextAllow), { kind: 'allow' })
    assert.equal((await guard({ name: 'write', input: { path: join(repo, 'src/app.ts'), content: 'code denied' } }, nextAllow)).kind, 'deny')
    assert.equal((await guard({ name: 'write', input: { path: join(root, 'unrelated/file.md'), content: 'out of root denied' } }, nextAllow)).kind, 'deny')
    assert.equal((await guard({ name: 'mcp__anywhere__device_call', input: { tool: 'fs.write', args: { path: join(repo, 'src/app.ts') } } }, nextAllow)).kind, 'deny')

    // Explicit live switch to `vault_only` tightens sandbox mode to `workspace-write`, and switching back restores `danger-full-access`
    const sandboxModes: string[] = []
    const resTight = enforceProjectBotPolicy({
      agent,
      setSandboxMode: (_s: unknown, mode: string) => sandboxModes.push(mode),
      vault,
      docPath: 'projects/demo',
      configDocPath: 'projects/demo/config',
      rootPath: repo,
      botId: 'pbot_demo',
      codeWritePolicy: 'vault_only',
    })
    assert.equal(resTight.updated, true)
    assert.equal(resTight.codeWritePolicy, 'vault_only')
    assert.deepEqual(sandboxModes, ['workspace-write'])

    const res2 = enforceProjectBotPolicy({
      agent,
      vault,
      docPath: 'projects/demo',
      configDocPath: 'projects/demo/config',
      rootPath: repo,
      botId: 'pbot_demo',
      codeWritePolicy: 'project_code',
    })
    assert.equal(res2.updated, true)
    assert.equal(res2.codeWritePolicy, 'project_code')
    assert.deepEqual(sandboxModes, ['workspace-write', 'danger-full-access'])
    assert.deepEqual(await guard({ name: 'write', input: { path: join(repo, 'src/app.ts'), content: 'code ok' } }, nextAllow), { kind: 'allow' })
    assert.deepEqual(await guard({ name: 'mcp__anywhere__device_call', input: { tool: 'fs.write', args: { path: join(repo, 'src/app.ts') } } }, nextAllow), { kind: 'allow' })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Project Bot policy allows nested browser_task driver calls in llm/stream and honors omittedAdaptiveTools (bare or prefixed)', async () => {
  let llmFilter: any
  let streamPassedTools: any
  const rootCtx = {
    on: (ev: string, fn: any) => {
      if (ev === 'llm/stream') llmFilter = fn
      return () => {}
    },
    get: (k: string) => (k === 'llm' ? { stream: (opts: any) => { streamPassedTools = opts.tools; return opts } } : undefined),
  }
  const agent = {
    id: 'pbot_browser',
    session: { id: 'ses_pbot_browser' },
    ctx: {
      root: rootCtx,
      get: () => undefined,
      on: () => () => {},
      effect: (fn: () => void) => { fn() },
      systemPrompt: { section: () => () => {} },
    },
  }
  enforceProjectBotPolicy({
    agent,
    browserPlugin: 'task',
    omittedAdaptiveTools: ['schedule', 'mcp__anywhere__watcher'],
  })
  assert.equal(typeof llmFilter, 'function')

  // Normal LLM turn strips disallowed message_bot and adaptively omitted schedule/watcher while keeping browser_task, bash & reminder
  let nextCalled = false
  await llmFilter(
    {
      sessionId: 'ses_pbot_browser',
      tools: [
        { name: 'bash' },
        { name: 'browser_task' },
        { name: 'mcp__anywhere__reminder' },
        { name: 'mcp__anywhere__schedule' },
        { name: 'mcp__anywhere__watcher' },
        { name: 'message_bot' },
      ],
    },
    () => { nextCalled = true; return 'next' },
  )
  assert.equal(nextCalled, false)
  assert.deepEqual(streamPassedTools.map((t: any) => t.name), ['bash', 'browser_task', 'mcp__anywhere__reminder'])

  // Nested browser_task driver call (all ARIA-ref tools) passes through unfiltered because browser_task is authorized
  let driverNextCalled = false
  await llmFilter(
    {
      sessionId: 'ses_pbot_browser',
      tools: [{ name: 'browser_open' }, { name: 'browser_snapshot' }, { name: 'browser_click' }],
    },
    () => { driverNextCalled = true; return 'driver-ok' },
  )
  assert.equal(driverNextCalled, true)
})

test('Wave 3 (#14): host.mjs forwards nativeCapabilities, omittedAdaptiveTools, and excludedMcpTools to DSH runtime policies', async () => {
  const { readFileSync } = await import('node:fs')
  const { fileURLToPath } = await import('node:url')
  const hostPath = fileURLToPath(new URL('../runtime/host.mjs', import.meta.url))
  const hostSrc = readFileSync(hostPath, 'utf8')
  const policyCalls = [
    ...hostSrc.matchAll(/enforce(?:ProjectBot|Chief|SubordinateBot)Policy\(\{[^\n]+\}\)/g),
  ].map((m) => m[0])
  assert.ok(policyCalls.length >= 7, `expected >= 7 policy enforcement call sites in host.mjs, got ${String(policyCalls.length)}`)
  for (const call of policyCalls) {
    assert.match(call, /nativeCapabilities:/, `missing nativeCapabilities forwarding in: ${call.slice(0, 80)}`)
    assert.match(call, /omittedAdaptiveTools:/, `missing omittedAdaptiveTools forwarding in: ${call.slice(0, 80)}`)
    assert.match(call, /excludedMcpTools:/, `missing excludedMcpTools forwarding in: ${call.slice(0, 80)}`)
  }
})
