import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CLAUDE_STEWARD_DISALLOWED_TOOLS,
  evaluateBotToolPermission,
  materializeBotExecutorSandbox,
  resolveBotWorkingDir,
} from '../src/bot-executor-isolation.ts'
import { resolveGitCommonRoot } from '../src/node.ts'

test('CLAUDE_STEWARD_DISALLOWED_TOOLS covers native read/edit/exec/web/subagent tools', () => {
  for (const tool of ['Read', 'Edit', 'Write', 'Bash', 'Glob', 'Grep', 'WebSearch', 'WebFetch', 'Agent', 'Task', 'NotebookEdit']) {
    assert.ok((CLAUDE_STEWARD_DISALLOWED_TOOLS as readonly string[]).includes(tool), `missing disallowed tool: ${tool}`)
  }
})

test('evaluateBotToolPermission enforces delegate_only across native file, exec, web, and subagent tools while preserving MCP, meta, and workspace reads', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'aa-steward-perm-'))
  try {
    const botWs = join(tmp, 'bot-workspace')
    const repoDir = join(tmp, 'user-repo')
    mkdirSync(botWs, { recursive: true })
    mkdirSync(repoDir, { recursive: true })
    writeFileSync(join(botWs, 'AGENTS.md'), '# Steward\n')
    writeFileSync(join(repoDir, 'index.ts'), 'export const x = 1\n')

    const baseOpts = {
      botKind: 'chief' as const,
      executionStance: 'delegate_only' as const,
      permissionMode: 'full' as const,
      allowedMcpServerNames: ['anywhere', 'anywhere-memory'],
      cwd: botWs,
      botWorkspaceDir: botWs,
      hostHomeDir: join(tmp, 'fake-home'),
    }

    // 1) Authorized platform & memory MCP tools are ALWAYS allowed
    for (const mcpTool of ['mcp__anywhere__session_list', 'mcp__anywhere__agent_send', 'mcp__anywhere-memory__memory_read', 'mcp__anywhere-memory__doc_write']) {
      const res = evaluateBotToolPermission(mcpTool, { query: 'test' }, baseOpts)
      assert.equal(res.allowed, true, `${mcpTool} must be allowed in delegate_only: ${JSON.stringify(res)}`)
      assert.equal(res.action, 'allow')
    }

    // 2) Meta / user-clarification tools stay allowed
    for (const metaTool of ['ask_user', 'ask_question', 'AskUserQuestion', 'update_steps', 'read_own_chat']) {
      const res = evaluateBotToolPermission(metaTool, { question: 'confirm?' }, baseOpts)
      assert.equal(res.allowed, true, `${metaTool} must be allowed in delegate_only: ${JSON.stringify(res)}`)
      assert.equal(res.action, 'allow')
    }

    // 3) Reading AGENTS.md strictly inside botWorkspaceDir is allowed
    const wsRead = evaluateBotToolPermission('read_file', { path: join(botWs, 'AGENTS.md') }, baseOpts)
    assert.equal(wsRead.allowed, true, `read inside botWorkspaceDir should be allowed: ${JSON.stringify(wsRead)}`)

    // 4) Reading project repo files outside botWorkspaceDir is DENIED with steward_delegation_required
    const repoRead = evaluateBotToolPermission('read_file', { path: join(repoDir, 'index.ts') }, baseOpts)
    assert.equal(repoRead.allowed, false)
    assert.equal(repoRead.action, 'deny')
    assert.equal(repoRead.category, 'steward_delegation_required')

    // 5) Writing even inside workspace, running shell, web search, and invoking native subagents are DENIED
    const blockedCalls: Array<[string, Record<string, unknown>]> = [
      ['write_file', { path: join(repoDir, 'index.ts'), content: 'hack' }],
      ['edit_file', { path: join(repoDir, 'index.ts') }],
      ['run_command', { command: 'rg foo .' }],
      ['Bash', { command: 'git status' }],
      ['search_web', { query: 'competitor research' }],
      ['WebSearch', { query: 'latest docs' }],
      ['invoke_subagent', { role: 'research', prompt: 'scan codebase' }],
      ['Agent', { subagent_type: 'Explore', prompt: 'search repo' }],
      ['grep_search', { path: repoDir, query: 'foo' }],
    ]
    for (const [tool, input] of blockedCalls) {
      const res = evaluateBotToolPermission(tool, input, baseOpts)
      assert.equal(res.allowed, false, `${tool} must be denied in delegate_only`)
      assert.equal(res.action, 'deny')
      assert.equal(res.category, 'steward_delegation_required', `${tool} must carry steward_delegation_required category`)
    }

    // 6) hands_on stance permits non-sensitive native tools while still blocking personal MCPs
    const handsOnRead = evaluateBotToolPermission('read_file', { path: join(repoDir, 'index.ts') }, {
      ...baseOpts,
      executionStance: 'hands_on',
    })
    assert.equal(handsOnRead.allowed, true, `hands_on must allow non-sensitive repo reads: ${JSON.stringify(handsOnRead)}`)
    const handsOnPersonalMcp = evaluateBotToolPermission('mcp__personal_slack__post', {}, {
      ...baseOpts,
      executionStance: 'hands_on',
    })
    assert.equal(handsOnPersonalMcp.allowed, false)
    assert.equal(handsOnPersonalMcp.action, 'deny')
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('materializeBotExecutorSandbox enforces delegate_only workspace isolation, AGENTS/CLAUDE/GEMINI guides, and Codex read-only + web_search=disabled', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'aa-steward-sandbox-'))
  try {
    const projectDir = join(tmp, 'user-project')
    const fakeHome = join(tmp, 'home')
    mkdirSync(projectDir, { recursive: true })
    mkdirSync(fakeHome, { recursive: true })

    // 1) Codex delegate_only: locked to isolated workspaceDir, sandbox_mode="read-only", web_search="disabled", AGENTS.md written
    const codexDel = materializeBotExecutorSandbox({
      dataDir: tmp,
      hubUrl: 'ws://127.0.0.1:4310/api/v1/link',
      cwd: projectDir,
      runtime: {
        botId: 'pbot_alpha',
        botKind: 'project',
        executorEngine: 'codex',
        executionStance: 'delegate_only',
        permissionMode: 'full',
        botToken: 'aa_tok_codex',
        mcpPath: '/api/v1/mcp',
        memoryMcpPath: '/api/v1/bots/pbot_alpha/mcp',
        expectedTools: ['session_list', 'agent_send'],
        expectedMemoryTools: ['memory_read'],
        isolated: true,
        strictMcp: true,
      },
      parentEnv: { PATH: '/usr/bin:/bin', HOME: fakeHome },
    })
    assert.equal(codexDel.workingDir, codexDel.workspaceDir, 'delegate_only must force isolated workspaceDir instead of projectDir')
    assert.equal(resolveBotWorkingDir(codexDel, projectDir), codexDel.workspaceDir)
    const toml = readFileSync(join(codexDel.configDir, 'config.toml'), 'utf8')
    assert.ok(toml.includes('sandbox_mode = "read-only"'), `expected read-only sandbox_mode in codex config.toml:\n${toml}`)
    assert.ok(toml.includes('web_search = "disabled"'), `expected web_search = "disabled" in codex config.toml:\n${toml}`)
    const codexAgentsMd = readFileSync(join(codexDel.workspaceDir, 'AGENTS.md'), 'utf8')
    assert.ok(codexAgentsMd.includes('delegate_only') || codexAgentsMd.includes('调度边界'))

    // 2) Codex hands_on: keeps projectDir and danger-full-access + web_search="live"
    const codexHands = materializeBotExecutorSandbox({
      dataDir: tmp,
      hubUrl: 'ws://127.0.0.1:4310/api/v1/link',
      cwd: projectDir,
      runtime: {
        botId: 'pbot_beta',
        botKind: 'project',
        executorEngine: 'codex',
        executionStance: 'hands_on',
        permissionMode: 'full',
        botToken: 'aa_tok_codex_h',
        mcpPath: '/api/v1/mcp',
        memoryMcpPath: '/api/v1/bots/pbot_beta/mcp',
        expectedTools: ['session_list', 'agent_send'],
        expectedMemoryTools: ['memory_read'],
        isolated: true,
        strictMcp: true,
      },
      parentEnv: { PATH: '/usr/bin:/bin', HOME: fakeHome },
    })
    assert.equal(codexHands.workingDir, projectDir)
    const handsToml = readFileSync(join(codexHands.configDir, 'config.toml'), 'utf8')
    assert.ok(handsToml.includes('sandbox_mode = "danger-full-access"'))
    assert.ok(handsToml.includes('web_search = "live"'))

    // 3) Claude delegate_only writes CLAUDE.md + AGENTS.md into isolated workspaceDir
    const claudeDel = materializeBotExecutorSandbox({
      dataDir: tmp,
      hubUrl: 'ws://127.0.0.1:4310/api/v1/link',
      cwd: projectDir,
      runtime: {
        botId: 'chief',
        botKind: 'chief',
        executorEngine: 'claude',
        executionStance: 'delegate_only',
        permissionMode: 'full',
        botToken: 'aa_tok_claude',
        mcpPath: '/api/v1/mcp',
        memoryMcpPath: '/api/v1/bots/chief/mcp',
        expectedTools: ['session_list', 'agent_send', 'project_dispatch'],
        expectedMemoryTools: ['memory_read'],
        isolated: true,
        strictMcp: true,
      },
      parentEnv: { PATH: '/usr/bin:/bin', HOME: fakeHome },
    })
    assert.equal(claudeDel.workingDir, claudeDel.workspaceDir)
    const claudeMd = readFileSync(join(claudeDel.workspaceDir, 'CLAUDE.md'), 'utf8')
    assert.ok(claudeMd.includes('agent_send') && claudeMd.includes('session_list'))

    // 4) Antigravity delegate_only writes .gemini/GEMINI.md + AGENTS.md into isolated workspaceDir
    const agyDel = materializeBotExecutorSandbox({
      dataDir: tmp,
      hubUrl: 'ws://127.0.0.1:4310/api/v1/link',
      cwd: projectDir,
      runtime: {
        botId: 'chief',
        botKind: 'chief',
        executorEngine: 'antigravity',
        executionStance: 'delegate_only',
        permissionMode: 'full',
        botToken: 'aa_tok_agy',
        mcpPath: '/api/v1/mcp',
        memoryMcpPath: '/api/v1/bots/chief/mcp',
        expectedTools: ['session_list', 'agent_send', 'project_dispatch'],
        expectedMemoryTools: ['memory_read'],
        isolated: true,
        strictMcp: true,
      },
      parentEnv: { PATH: '/usr/bin:/bin', HOME: fakeHome },
    })
    assert.equal(agyDel.workingDir, agyDel.workspaceDir)
    const geminiMd = readFileSync(join(agyDel.workspaceDir, '.gemini', 'GEMINI.md'), 'utf8')
    assert.ok(geminiMd.includes('project_dispatch') && geminiMd.includes('session_list'))
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('resolveGitCommonRoot resolves main repository root from linked git worktrees without spawning git', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'aa-git-wt-'))
  try {
    const mainRepo = join(tmp, 'main-repo')
    const mainGit = join(mainRepo, '.git')
    const wtGitMeta = join(mainGit, 'worktrees', 'feat-fix')
    const wtDir = join(tmp, 'main-repo-wt-feat-fix')
    const wtNested = join(wtDir, 'packages', 'core')
    const plainDir = join(tmp, 'plain-dir')

    mkdirSync(wtGitMeta, { recursive: true })
    mkdirSync(wtNested, { recursive: true })
    mkdirSync(plainDir, { recursive: true })
    writeFileSync(join(wtGitMeta, 'commondir'), '../..\n')
    writeFileSync(join(wtDir, '.git'), `gitdir: ${wtGitMeta}\n`)

    assert.equal(resolveGitCommonRoot(wtDir), mainRepo)
    assert.equal(resolveGitCommonRoot(wtNested), mainRepo)
    assert.equal(resolveGitCommonRoot(mainRepo), undefined, 'main checkout should return undefined')
    assert.equal(resolveGitCommonRoot(plainDir), undefined, 'non-git directory should return undefined')
    assert.equal(resolveGitCommonRoot(undefined), undefined)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
