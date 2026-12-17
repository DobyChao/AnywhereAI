import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, lstatSync, realpathSync, existsSync, symlinkSync, statSync, utimesSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { SessionEventDraft } from '@anywhereai/protocol'
import {
  DEFAULT_LIVE_MCP_PROBE_TIMEOUT_MS,
  buildScrubbedBotEnv,
  checkBotCommandSensitivePaths,
  checkBotSensitiveHostPath,
  deriveHubHttpBase,
  evaluateBotToolPermission,
  extractAcpMcpCallTarget,
  extractNonMcpNativeTools,
  isAllowedAcpBotMcpTool,
  isAllowedBotMcpTool,
  materializeBotExecutorSandbox,
  probeLiveMcpServerTools,
  resolveBotWorkingDir,
} from '../src/bot-executor-isolation.ts'
import { buildNodeInjectionAck, formatContextEnvelope, stripContextEnvelopePrefix } from '../src/bot-runtime-client.ts'
import { detectAntigravityErrorText } from '../src/adapters/acp.ts'
import { createClaudeAdapter } from '../src/adapters/claude.ts'
import { createCodexAdapter } from '../src/adapters/codex.ts'
import { DeviceNode } from '../src/node.ts'
import type { AgentAdapter, AdapterSession } from '../src/adapters/index.ts'
import { fileTokenStore } from '../src/link/token-store.ts'
import { resolveLocations } from '../src/locations/resolve.ts'
import { FakeHub, waitFor } from './helpers/fake-hub.ts'

test('buildScrubbedBotEnv strips all personal LLM, agent, and Hub secrets while pinning isolated HOME', () => {
  const env = buildScrubbedBotEnv('/tmp/isolated-bot-home', {
    PATH: '/usr/bin:/bin',
    LANG: 'en_US.UTF-8',
    HOME: '/Users/personal-host-user',
    ANTHROPIC_API_KEY: 'sk-ant-HOST-LEAK',
    ANTHROPIC_AUTH_TOKEN: 'sk-ant-auth-LEAK',
    ANTHROPIC_BASE_URL: 'https://personal-proxy.invalid',
    OPENAI_API_KEY: 'sk-openai-HOST-LEAK',
    CLAUDE_CONFIG_DIR: '/Users/personal-host-user/.claude',
    CODEX_HOME: '/Users/personal-host-user/.codex-gw',
    AA_TOKEN: 'aa_HOST_TOKEN_LEAK',
    ANYWHERE_HUB_TOKEN: 'aa_HUB_LEAK',
    DEEPSEEK_API_KEY: 'ds-LEAK',
    DSH_API_KEY: 'dsh-LEAK',
    DS_BOT_TOKEN: 'dsbot-LEAK',
  })

  assert.equal(env['HOME'], '/tmp/isolated-bot-home')
  assert.equal(env['PATH'], '/usr/bin:/bin')
  assert.equal(env['LANG'], 'en_US.UTF-8')
  for (const forbidden of [
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'ANTHROPIC_BASE_URL',
    'OPENAI_API_KEY',
    'CLAUDE_CONFIG_DIR',
    'CODEX_HOME',
    'AA_TOKEN',
    'ANYWHERE_HUB_TOKEN',
    'DEEPSEEK_API_KEY',
    'DSH_API_KEY',
    'DS_BOT_TOKEN',
  ]) {
    assert.equal(env[forbidden], undefined, `expected ${forbidden} to be scrubbed`)
  }
})

test('deriveHubHttpBase converts ws/wss device link URLs cleanly to HTTP base', () => {
  assert.equal(deriveHubHttpBase('ws://127.0.0.1:4310/api/v1/link'), 'http://127.0.0.1:4310')
  assert.equal(deriveHubHttpBase('wss://hub.example.com/sub/api/v1/link'), 'https://hub.example.com/sub')
  assert.equal(deriveHubHttpBase('http://127.0.0.1:4310/'), 'http://127.0.0.1:4310')
})

test('isAllowedBotMcpTool strictly allows only authorized Bot MCP servers and blocks all host built-in tools', () => {
  const allowed = ['anywhere', 'anywhere-memory', 'ext_github']
  assert.equal(isAllowedBotMcpTool('mcp__anywhere__session_list', allowed), true)
  assert.equal(isAllowedBotMcpTool('mcp__anywhere-memory__memory_write', allowed), true)
  assert.equal(isAllowedBotMcpTool('mcp__ext_github__list_issues', allowed), true)

  // Host built-in tools & personal/unauthorized MCP servers MUST be denied
  for (const denied of [
    'Bash',
    'Read',
    'Write',
    'Edit',
    'Glob',
    'Grep',
    'WebFetch',
    'mcp__personal_filesystem__read_file',
    'mcp__anywhere__',
    'mcp__evil',
  ]) {
    assert.equal(isAllowedBotMcpTool(denied, allowed), false, `expected ${denied} to be blocked`)
  }
})

test('materializeBotExecutorSandbox writes strictly isolated Claude and Codex sandboxes with 0o600 configs and .codex-gw symlink', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'aa-bot-iso-'))
  try {
    const claudeRt = materializeBotExecutorSandbox({
      dataDir: tmp,
      hubUrl: 'ws://127.0.0.1:4310/api/v1/link',
      runtime: {
        botId: 'bot_alpha',
        botKind: 'custom',
        executorEngine: 'claude',
        botToken: 'aa_bot_alpha_secret',
        mcpPath: '/api/v1/mcp',
        memoryMcpPath: '/api/v1/bots/bot_alpha/mcp',
        expectedTools: ['session_list', 'session_read'],
        expectedMemoryTools: ['memory_read', 'memory_write'],
        isolated: true,
        strictMcp: true,
        providerAuth: {
          apiKey: 'sk-ant-bot-isolated',
          baseUrl: 'http://127.0.0.1:9991',
        },
      },
      parentEnv: {
        PATH: '/usr/bin:/bin',
        ANTHROPIC_API_KEY: 'sk-ant-PERSONAL-MUST-NOT-LEAK',
      },
    })

    assert.equal(claudeRt.isolatedEnv['HOME'], claudeRt.homeDir)
    assert.equal(claudeRt.isolatedEnv['CLAUDE_CONFIG_DIR'], claudeRt.configDir)
    assert.equal(claudeRt.isolatedEnv['ANTHROPIC_API_KEY'], 'sk-ant-bot-isolated')
    assert.equal(claudeRt.isolatedEnv['ANTHROPIC_BASE_URL'], 'http://127.0.0.1:9991')
    assert.equal(claudeRt.isolatedEnv['CLAUDE_CODE_DISABLE_AUTO_MEMORY'], '1')
    const mcpJson = JSON.parse(readFileSync(claudeRt.mcpConfigPath, 'utf8')) as {
      mcpServers: Record<string, { url: string; headers: Record<string, string> }>
    }
    assert.equal(mcpJson.mcpServers['anywhere']?.url, 'http://127.0.0.1:4310/api/v1/mcp')
    assert.equal(mcpJson.mcpServers['anywhere']?.headers['Authorization'], 'Bearer aa_bot_alpha_secret')
    assert.equal(mcpJson.mcpServers['anywhere-memory']?.url, 'http://127.0.0.1:4310/api/v1/bots/bot_alpha/mcp')
    assert.equal(readFileSync(join(claudeRt.configDir, 'settings.json'), 'utf8').trim(), '{}')

    const codexRt = materializeBotExecutorSandbox({
      dataDir: tmp,
      hubUrl: 'ws://127.0.0.1:4310/api/v1/link',
      runtime: {
        botId: 'bot_alpha',
        botKind: 'custom',
        executorEngine: 'codex',
        botToken: 'aa_bot_alpha_codex_secret',
        mcpPath: '/api/v1/mcp',
        memoryMcpPath: '/api/v1/bots/bot_alpha/mcp',
        expectedTools: ['session_list'],
        expectedMemoryTools: ['memory_read', 'memory_write'],
        isolated: true,
        strictMcp: true,
        providerAuth: {
          apiKey: 'sk-openai-bot-isolated',
          baseUrl: 'http://127.0.0.1:9992/v1',
          model: 'gpt-5-codex',
        },
      },
      parentEnv: {
        PATH: '/usr/bin:/bin',
        OPENAI_API_KEY: 'sk-PERSONAL-MUST-NOT-LEAK',
        CODEX_HOME: '/Users/personal/.codex-gw',
      },
    })

    assert.equal(codexRt.isolatedEnv['HOME'], codexRt.homeDir)
    assert.equal(codexRt.isolatedEnv['CODEX_HOME'], codexRt.configDir)
    assert.equal(codexRt.isolatedEnv['OPENAI_API_KEY'], 'sk-openai-bot-isolated')
    assert.equal(codexRt.isolatedEnv['AA_BOT_MCP_TOKEN'], 'aa_bot_alpha_codex_secret')
    assert.equal(lstatSync(join(codexRt.homeDir, '.codex')).isSymbolicLink(), true)
    assert.equal(lstatSync(join(codexRt.homeDir, '.codex-gw')).isSymbolicLink(), true)
    assert.equal(realpathSync(join(codexRt.homeDir, '.codex-gw')), realpathSync(codexRt.configDir))
    const toml = readFileSync(codexRt.mcpConfigPath, 'utf8')
    assert.ok(toml.includes('[mcp_servers.anywhere]'))
    assert.ok(toml.includes('[mcp_servers.anywhere-memory]'))
    assert.ok(toml.includes('bearer_token_env_var = "AA_BOT_MCP_TOKEN"'))
    assert.ok(toml.includes('base_url = "http://127.0.0.1:9992/v1"'))
    assert.ok(toml.includes('sandbox_mode = "danger-full-access"'))
    assert.ok(toml.includes('approval_policy = "on-request"'))
    assert.ok(toml.includes('web_search = "live"'))
    assert.ok(!toml.includes('PERSONAL-MUST-NOT-LEAK'))

    // resolveBotWorkingDir honors valid existing project directories and falls back to workspaceDir on missing/sensitive dirs
    const projectDir = join(tmp, 'bound-project')
    const fakeHostHome = join(tmp, 'host-home')
    mkdirSync(projectDir, { recursive: true })
    mkdirSync(join(fakeHostHome, '.ssh'), { recursive: true })
    assert.equal(resolveBotWorkingDir({ workspaceDir: codexRt.workspaceDir, hostHomeDir: fakeHostHome }, projectDir), projectDir)
    assert.equal(resolveBotWorkingDir({ workspaceDir: codexRt.workspaceDir, hostHomeDir: fakeHostHome }, join(tmp, 'does-not-exist')), codexRt.workspaceDir)
    assert.equal(resolveBotWorkingDir({ workspaceDir: codexRt.workspaceDir, hostHomeDir: fakeHostHome }, join(fakeHostHome, '.ssh')), codexRt.workspaceDir)

    const projRt = materializeBotExecutorSandbox({
      dataDir: tmp,
      hubUrl: 'ws://127.0.0.1:4310/api/v1/link',
      cwd: projectDir,
      runtime: {
        botId: 'bot_proj_cwd',
        botKind: 'project',
        executorEngine: 'codex',
        botToken: 'aa_bot_proj_cwd',
        mcpPath: '/api/v1/mcp',
        memoryMcpPath: '/api/v1/bots/bot_proj_cwd/mcp',
        expectedTools: ['session_list'],
        expectedMemoryTools: ['memory_read'],
        isolated: true,
        strictMcp: true,
      },
      parentEnv: { PATH: '/usr/bin:/bin', HOME: fakeHostHome },
    })
    assert.equal(projRt.workingDir, projectDir)
    assert.equal(resolveBotWorkingDir(projRt), projectDir)

    // buildNodeInjectionAck forwards dynamically probedNativeTools to Hub for persistence
    const ack = buildNodeInjectionAck(
      {
        receiptId: 'inj_probe_1',
        botId: 'bot_proj_cwd',
        bundleHash: 'bh_p1',
        contractHash: 'ch_p1',
        sections: [{ kind: 'contract', sourceKind: 'anywhere-contract', text: 'contract' }],
      },
      {
        mcpServersSupported: true,
        mountedTools: ['session_list'],
        mountedMemoryTools: ['memory_read'],
        probedNativeTools: ['Read', 'Bash', 'schedule'],
        isolated: true,
      },
    )
    assert.deepEqual(ack.probedNativeTools, ['Read', 'Bash', 'schedule'])
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('probeLiveMcpServerTools reports tool list on 200 and surfaces 401 token revocation cleanly', async () => {
  let rejectAuth = false
  const mockFetch = (async (_input: unknown, init?: RequestInit) => {
    const auth = (init?.headers as Record<string, string> | undefined)?.['authorization']
    if (rejectAuth || auth !== 'Bearer valid_tok') {
      return new Response(
        JSON.stringify({ error: { code: 'E_TOKEN_REVOKED', message: 'token revoked' } }),
        { status: 401, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: { tools: [{ name: 'memory_read' }, { name: 'memory_write' }] },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }) as unknown as typeof fetch

  const ok = await probeLiveMcpServerTools('http://127.0.0.1:4310/mcp', 'valid_tok', { fetchImpl: mockFetch })
  assert.equal(ok.ok, true)
  assert.deepEqual(ok.tools, ['memory_read', 'memory_write'])

  rejectAuth = true
  const revoked = await probeLiveMcpServerTools('http://127.0.0.1:4310/mcp', 'valid_tok', { fetchImpl: mockFetch })
  assert.equal(revoked.ok, false)
  assert.equal(revoked.status, 401)
  assert.ok(revoked.error?.includes('E_TOKEN_REVOKED'))
})

test('probeLiveMcpServerTools defaults to 10 s, retries transient timeout/503 once, and never retries 401', async () => {
  assert.ok(DEFAULT_LIVE_MCP_PROBE_TIMEOUT_MS >= 10_000)

  let transientAttempts = 0
  const retryFetch = (async () => {
    transientAttempts++
    if (transientAttempts === 1) {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
    }
    return new Response(
      JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [{ name: 'agent_list' }] } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }) as unknown as typeof fetch

  const recovered = await probeLiveMcpServerTools('http://127.0.0.1:4310/mcp', 'valid_tok', {
    fetchImpl: retryFetch,
    retryDelayMs: 5,
  })
  assert.equal(recovered.ok, true)
  assert.deepEqual(recovered.tools, ['agent_list'])
  assert.equal(transientAttempts, 2)

  let fiveOhThreeAttempts = 0
  const fiveOhThreeFetch = (async () => {
    fiveOhThreeAttempts++
    if (fiveOhThreeAttempts === 1) return new Response('bad gateway', { status: 502 })
    return new Response(
      JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [{ name: 'memory_read' }] } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }) as unknown as typeof fetch

  const recovered502 = await probeLiveMcpServerTools('http://127.0.0.1:4310/mcp', 'valid_tok', {
    fetchImpl: fiveOhThreeFetch,
    retryDelayMs: 5,
  })
  assert.equal(recovered502.ok, true)
  assert.deepEqual(recovered502.tools, ['memory_read'])
  assert.equal(fiveOhThreeAttempts, 2)

  let authAttempts = 0
  const authFailFetch = (async () => {
    authAttempts++
    return new Response(
      JSON.stringify({ error: { code: 'E_TOKEN_REVOKED', message: 'revoked' } }),
      { status: 401, headers: { 'content-type': 'application/json' } },
    )
  }) as unknown as typeof fetch

  const denied = await probeLiveMcpServerTools('http://127.0.0.1:4310/mcp', 'bad_tok', {
    fetchImpl: authFailFetch,
    retryDelayMs: 5,
  })
  assert.equal(denied.ok, false)
  assert.equal(denied.status, 401)
  assert.equal(authAttempts, 1, '401 auth rejections must never be retried')
})

test('isAllowedAcpBotMcpTool strictly allows authorized ACP MCP tools and blocks all host built-ins and personal MCPs', () => {
  const allowed = ['anywhere', 'anywhere-memory', 'ext_github']
  for (const okTool of [
    'mcp_anywhere_session_list',
    'mcp_anywhere-memory_memory_write',
    'mcp_anywhere_memory_memory_read',
    'mcp_ext_github_list_issues',
    'mcp__anywhere__review_request',
  ]) {
    assert.equal(isAllowedAcpBotMcpTool(okTool, allowed), true, `expected ${okTool} to be allowed`)
  }
  for (const denied of [
    'read_file',
    'write_file',
    'edit_file',
    'run_command',
    'search_web',
    'mcp_gemini-api_gemini-api-docs_gemini_search_docs',
    'mcp_personal_fs_read',
    'mcp_anywhere_',
    'mcp_anywhere-memory_',
    '',
  ]) {
    assert.equal(isAllowedAcpBotMcpTool(denied, allowed), false, `expected ${denied} to be blocked`)
  }

  // Antigravity (`agy` >= 1.5.26) lazy MCP dispatcher (`call_mcp_tool` with rawInput.ServerName + ToolName)
  assert.deepEqual(
    extractAcpMcpCallTarget('call_mcp_tool', { ServerName: 'anywhere-memory', ToolName: 'doc_list', Arguments: { limit: 10 } }),
    { server: 'anywhere-memory', tool: 'doc_list', kind: 'tool' },
  )
  for (const [tool, input] of [
    ['call_mcp_tool', { ServerName: 'anywhere-memory', ToolName: 'doc_read', Arguments: { path: 'bots/a/profile' } }],
    ['call_mcp_tool', { ServerName: 'anywhere-memory', ToolName: 'doc_list', Arguments: { limit: 10 } }],
    ['call_mcp_tool', { ServerName: 'anywhere', ToolName: 'session_list', Arguments: { limit: 5 } }],
    ['call_mcp_tool', { ServerName: 'ext_github', ToolName: 'list_issues' }],
    ['call_mcp_tool', JSON.stringify({ ServerName: 'anywhere-memory', ToolName: 'memory_read' })],
    ['call_mcp_tool', { serverName: 'anywhere_memory', toolName: 'memory_write' }],
    ['list_resources', { ServerName: 'anywhere-memory' }],
    ['read_resource', { ServerName: 'anywhere', Uri: 'vault://test' }],
  ] as const) {
    assert.equal(isAllowedAcpBotMcpTool(tool, allowed, input), true, `expected lazy ${tool} ${JSON.stringify(input)} to be allowed`)
  }
  for (const [tool, input] of [
    ['call_mcp_tool', { ServerName: 'gemini-api_gemini-api-docs', ToolName: 'gemini_search_docs' }],
    ['call_mcp_tool', { ServerName: 'personal-mcp', ToolName: 'read_secret' }],
    ['call_mcp_tool', { ServerName: 'anywhere-memory', ToolName: '' }],
    ['call_mcp_tool', { ServerName: 'anywhere-memory' }],
    ['call_mcp_tool', {}],
    ['call_mcp_tool', undefined],
    ['run_command', { ServerName: 'anywhere-memory', ToolName: 'doc_read', CommandLine: 'ls -la' }],
    ['read_file', { ServerName: 'anywhere-memory', ToolName: 'doc_read', Path: '/etc/passwd' }],
    ['list_resources', { ServerName: 'gemini-api_gemini-api-docs' }],
  ] as const) {
    assert.equal(isAllowedAcpBotMcpTool(tool, allowed, input), false, `expected ${tool} ${JSON.stringify(input)} to be blocked`)
  }
})

test('materializeBotExecutorSandbox isolates Antigravity in api_key and host_oauth modes and detectAntigravityErrorText catches agent executor errors', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'aa-bot-agy-iso-'))
  try {
    const apiKeyRt = materializeBotExecutorSandbox({
      dataDir: tmp,
      hubUrl: 'ws://127.0.0.1:4310/api/v1/link',
      runtime: {
        botId: 'bot_agy_1',
        botKind: 'project',
        executorEngine: 'antigravity',
        botToken: 'aa_bot_agy_secret',
        mcpPath: '/api/v1/mcp',
        memoryMcpPath: '/api/v1/bots/bot_agy_1/mcp',
        expectedTools: ['session_list'],
        expectedMemoryTools: ['memory_read', 'memory_write'],
        isolated: true,
        strictMcp: true,
        providerAuth: { apiKey: 'AIzaBotIsolatedKey123' },
      },
      parentEnv: {
        PATH: '/usr/bin:/bin',
        HOME: '/Users/personal-host-user',
        ANTHROPIC_API_KEY: 'sk-ant-HOST-LEAK',
        GEMINI_API_KEY: 'AIza-HOST-LEAK',
        AA_TOKEN: 'aa_HOST_LEAK',
      },
    })
    assert.equal(apiKeyRt.acpAuthMode, 'api_key')
    assert.equal(apiKeyRt.acpAppDataDir, 'aa-bot-bot_agy_1')
    assert.equal(apiKeyRt.isolatedEnv['HOME'], apiKeyRt.homeDir)
    assert.equal(apiKeyRt.isolatedEnv['GEMINI_API_KEY'], 'AIzaBotIsolatedKey123')
    assert.equal(apiKeyRt.isolatedEnv['AGY_CLI_DISABLE_AUTO_UPDATE'], 'true')
    assert.equal(apiKeyRt.isolatedEnv['ANTHROPIC_API_KEY'], undefined)
    assert.equal(apiKeyRt.isolatedEnv['AA_TOKEN'], undefined)

    const oauthRt = materializeBotExecutorSandbox({
      dataDir: tmp,
      hubUrl: 'ws://127.0.0.1:4310/api/v1/link',
      runtime: {
        botId: 'bot_agy_2',
        botKind: 'custom',
        executorEngine: 'antigravity',
        botToken: 'aa_bot_agy_secret_2',
        mcpPath: '/api/v1/mcp',
        memoryMcpPath: '/api/v1/bots/bot_agy_2/mcp',
        expectedTools: ['session_list'],
        expectedMemoryTools: ['memory_read', 'memory_write'],
        isolated: true,
        strictMcp: true,
      },
      parentEnv: {
        PATH: '/usr/bin:/bin',
        HOME: '/Users/personal-host-user',
        GEMINI_API_KEY: 'AIza-HOST-LEAK',
        OPENAI_API_KEY: 'sk-openai-HOST-LEAK',
      },
    })
    assert.equal(oauthRt.acpAuthMode, 'host_oauth')
    assert.equal(oauthRt.acpAppDataDir, 'aa-bot-bot_agy_2')
    assert.equal(oauthRt.isolatedEnv['HOME'], '/Users/personal-host-user')
    assert.equal(oauthRt.isolatedEnv['GEMINI_API_KEY'], undefined)
    assert.equal(oauthRt.isolatedEnv['OPENAI_API_KEY'], undefined)

    const agyErr = detectAntigravityErrorText(
      '⚠ agent executor error: generating and executing: Error 400, Message: API key not valid. Please pass a valid API key., Status: INVALID_ARGUMENT, Details: [reason:API_KEY_INVALID]',
    )
    assert.ok(agyErr && agyErr.includes('API_KEY_INVALID'))
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('materializeBotExecutorSandbox supports Claude & Codex host_oauth fallback while isolating personal keys, config, and MCPs', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'aa-bot-oauth-'))
  try {
    const fakeHostHome = join(tmp, 'host-home')
    mkdirSync(join(fakeHostHome, '.claude'), { recursive: true })
    mkdirSync(join(fakeHostHome, '.codex'), { recursive: true })
    writeFileSync(
      join(fakeHostHome, '.claude', '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: 'oauth_tok_123', refreshToken: 'ref_456' } }),
      'utf8',
    )
    writeFileSync(
      join(fakeHostHome, '.codex', 'auth.json'),
      JSON.stringify({
        OPENAI_API_KEY: 'sk-HOST-PERSONAL-KEY-MUST-NOT-BE-COPIED',
        tokens: { access_token: 'codex_oauth_tok', refresh_token: 'codex_ref' },
        last_refresh: '2026-12-09T00:00:00Z',
      }),
      'utf8',
    )
    writeFileSync(
      join(fakeHostHome, '.codex', 'config.toml'),
      'model = "personal-secret-model"\n[mcp_servers.personal_fs]\nurl = "http://127.0.0.1:9999"\n',
      'utf8',
    )

    // 1. Claude host_oauth with file credentials -> isolated HOME + CLAUDE_CONFIG_DIR + staged .credentials.json, zero personal API key
    const claudeOauth = materializeBotExecutorSandbox({
      dataDir: join(tmp, 'data'),
      hubUrl: 'ws://127.0.0.1:4310/api/v1/link',
      runtime: {
        botId: 'chief',
        botKind: 'chief',
        executorEngine: 'claude',
        botToken: 'aa_chief_tok',
        mcpPath: '/api/v1/mcp',
        memoryMcpPath: '/api/v1/bots/chief/mcp',
        expectedTools: ['session_list'],
        expectedMemoryTools: ['memory_read', 'memory_write'],
        isolated: true,
        strictMcp: true,
      },
      parentEnv: {
        PATH: '/usr/bin:/bin',
        HOME: fakeHostHome,
        ANTHROPIC_API_KEY: 'sk-ant-HOST-LEAK',
      },
    })
    assert.equal(claudeOauth.authMode, 'host_oauth')
    assert.equal(claudeOauth.isolatedEnv['HOME'], claudeOauth.homeDir)
    assert.equal(claudeOauth.isolatedEnv['CLAUDE_CONFIG_DIR'], claudeOauth.configDir)
    assert.equal(claudeOauth.isolatedEnv['ANTHROPIC_API_KEY'], undefined)
    assert.equal(existsSync(join(claudeOauth.configDir, '.credentials.json')), true)
    assert.ok(readFileSync(join(claudeOauth.configDir, '.credentials.json'), 'utf8').includes('oauth_tok_123'))
    assert.equal(readFileSync(join(claudeOauth.configDir, 'settings.json'), 'utf8').trim(), '{}')

    // 2. Claude host_oauth without .credentials.json (macOS Keychain fallback) -> preserves host HOME for Keychain, drops CLAUDE_CONFIG_DIR, scrubs API key
    const fakeKeychainHome = join(tmp, 'host-keychain-home')
    mkdirSync(fakeKeychainHome, { recursive: true })
    const claudeKeychain = materializeBotExecutorSandbox({
      dataDir: join(tmp, 'data-kc'),
      hubUrl: 'ws://127.0.0.1:4310/api/v1/link',
      runtime: {
        botId: 'chief',
        botKind: 'chief',
        executorEngine: 'claude',
        botToken: 'aa_chief_tok_kc',
        mcpPath: '/api/v1/mcp',
        memoryMcpPath: '/api/v1/bots/chief/mcp',
        expectedTools: ['session_list'],
        expectedMemoryTools: ['memory_read'],
        isolated: true,
        strictMcp: true,
      },
      parentEnv: {
        PATH: '/usr/bin:/bin',
        HOME: fakeKeychainHome,
        ANTHROPIC_API_KEY: 'sk-ant-KEYCHAIN-HOST-LEAK',
      },
    })
    assert.equal(claudeKeychain.authMode, 'host_oauth')
    assert.equal(claudeKeychain.isolatedEnv['HOME'], fakeKeychainHome)
    assert.equal(claudeKeychain.isolatedEnv['CLAUDE_CONFIG_DIR'], undefined)
    assert.equal(claudeKeychain.isolatedEnv['ANTHROPIC_API_KEY'], undefined)
    assert.equal(claudeKeychain.isolatedEnv['CLAUDE_CODE_DISABLE_AUTO_MEMORY'], '1')

    // 3. Codex host_oauth -> keeps isolated HOME + CODEX_HOME + strict config.toml, copies ONLY OAuth tokens (NEVER host OPENAI_API_KEY or personal config.toml)
    const codexOauth = materializeBotExecutorSandbox({
      dataDir: join(tmp, 'data-codex'),
      hubUrl: 'ws://127.0.0.1:4310/api/v1/link',
      runtime: {
        botId: 'chief',
        botKind: 'chief',
        executorEngine: 'codex',
        botToken: 'aa_chief_codex_tok',
        mcpPath: '/api/v1/mcp',
        memoryMcpPath: '/api/v1/bots/chief/mcp',
        expectedTools: ['session_list'],
        expectedMemoryTools: ['memory_read'],
        isolated: true,
        strictMcp: true,
      },
      parentEnv: {
        PATH: '/usr/bin:/bin',
        HOME: fakeHostHome,
        OPENAI_API_KEY: 'sk-HOST-ENV-LEAK',
      },
    })
    assert.equal(codexOauth.authMode, 'host_oauth')
    assert.equal(codexOauth.isolatedEnv['HOME'], codexOauth.homeDir)
    assert.equal(codexOauth.isolatedEnv['CODEX_HOME'], codexOauth.configDir)
    assert.equal(codexOauth.isolatedEnv['OPENAI_API_KEY'], undefined)
    const stagedAuth = JSON.parse(readFileSync(join(codexOauth.configDir, 'auth.json'), 'utf8')) as Record<string, unknown>
    assert.equal(stagedAuth['OPENAI_API_KEY'], undefined, 'must NEVER copy host OPENAI_API_KEY into sandbox auth.json')
    assert.equal((stagedAuth['tokens'] as Record<string, unknown>)?.['access_token'], 'codex_oauth_tok')
    const stagedToml = readFileSync(codexOauth.mcpConfigPath, 'utf8')
    assert.ok(!stagedToml.includes('personal_fs'), 'must NEVER inherit host Codex personal MCPs')
    assert.ok(stagedToml.includes('[mcp_servers.anywhere]'))
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('DeviceNode strips [Anywhere Pre-Turn Context] from emitted user_message and suppresses hidden=true turns', async () => {
  const envStr = formatContextEnvelope({
    receiptId: 'inj_test',
    botId: 'chief',
    bundleHash: 'bh',
    contractHash: 'ch',
    sections: [{ kind: 'handoff', sourceKind: 'anywhere-handoff', text: 'HANDOFF_SECRET_BLOCK' }],
  })
  assert.equal(stripContextEnvelopePrefix(`${envStr}\n\n请帮我看一下今天的待办`), '请帮我看一下今天的待办')
  assert.equal(stripContextEnvelopePrefix('普通用户消息'), '普通用户消息')

  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-node-env-')))
  const homeDir = join(root, 'home'); mkdirSync(homeDir, { recursive: true })
  const stateDir = join(root, 'state'); mkdirSync(stateDir, { recursive: true })
  const work = join(root, 'work'); mkdirSync(work, { recursive: true })
  const hub = await FakeHub.start()
  const prompts: string[] = []
  let emit: ((d: SessionEventDraft) => void) | undefined
  let seq = 0
  let sid = 'S_ENV'
  let state: 'idle' | 'running' | 'closed' = 'idle'
  const session: AdapterSession = {
    sessionId: sid,
    engineRef: () => 'eng-env',
    whenEngineRef: () => Promise.resolve('eng-env'),
    state: () => state,
    canSteer: () => false,
    activeTasks: () => 0,
    pendingRequests: () => 0,
    onEvent: (fn) => { emit = fn; return () => { emit = undefined } },
    prompt: async (id, text) => {
      prompts.push(text)
      state = 'running'
      emit?.({ sessionId: sid, agentPath: [], kind: 'user_message', input: text, inputId: id, evidence: 'acknowledged', receivedAt: Date.now(), source: { streamId: 'st', seq: ++seq, index: 0 } })
      emit?.({ sessionId: sid, agentPath: [], kind: 'text_delta', text: '收到！', receivedAt: Date.now(), source: { streamId: 'st', seq: ++seq, index: 0 } })
      state = 'idle'
      emit?.({ sessionId: sid, agentPath: [], kind: 'turn_ended', outcome: { kind: 'completed' }, receivedAt: Date.now(), source: { streamId: 'st', seq: ++seq, index: 0 } })
    },
    cancel: async () => { state = 'idle' },
    answer: async () => false,
    close: async () => { state = 'closed' },
  }
  const adapter: AgentAdapter = {
    kind: 'stub',
    detect: async () => ({ found: true, signedIn: 'yes' }),
    listModels: async () => [],
    capabilities: () => ({ fork: 'none', ask: [], steer: false, queue: { supported: true, durable: false }, withdraw: true, discover: false, mcpServers: true }),
    open: async (o) => { sid = o.sessionId; state = 'idle'; return session },
    dispose: async () => {},
  }
  const node = new DeviceNode({
    hubUrl: hub.url,
    stateDir,
    locations: resolveLocations({ homeDir, userDataDir: join(root, 'ud'), args: { home: join(root, 'aa-home'), vault: join(root, 'vault'), workspace: join(root, 'ws') } }),
    homeDir,
    store: fileTokenStore(join(stateDir, 'token.json')),
    device: { name: 'Mac', platform: 'macos', os: { name: 'macOS' }, app: { name: 'anywhereai-node', version: '0.1.0' } },
    agents: [{ id: 'claude', adapter }],
    backoff: { baseMs: 20, capMs: 100 },
  })
  hub.pairCodes.add('pair-env-strip')
  try {
    await node.link.pair('pair-env-strip')
    await node.start()
    await waitFor(() => hub.hellos.length === 1, 6000, 'hello')
    await hub.call('node.session.open', { agentId: 'claude', mode: 'new', cwd: work, writes: false, sessionId: 'S_ENV' })

    // 1. Visible message with contextEnvelope -> adapter receives full envelope, Hub receives clean user_message!
    await hub.call('node.session.send', {
      sessionId: 'S_ENV',
      inputId: '00000000-0000-4000-8000-000000000001',
      text: '总结一下今天的进度',
      when: 'now',
      contextEnvelope: {
        receiptId: 'inj_1',
        botId: 'chief',
        bundleHash: 'bh_1',
        contractHash: 'ch_1',
        sections: [{ kind: 'handoff', sourceKind: 'anywhere-handoff', text: 'INTERNAL_CONTEXT_MARKER' }],
      },
    })
    const sessEvents = () => (hub.events.get('S_ENV') ?? []).map((x) => x.draft)
    await waitFor(() => sessEvents().some((e) => e.kind === 'turn_ended'), 4000, 'turn 1 ended')
    assert.ok(prompts[0]?.includes('INTERNAL_CONTEXT_MARKER'), 'adapter receives full contextEnvelope prefix')
    assert.ok(prompts[0]?.includes('总结一下今天的进度'))
    const userEvents1 = sessEvents().filter((e) => e.kind === 'user_message') as Array<{ input?: string }>
    assert.equal(userEvents1.length, 1)
    assert.equal(userEvents1[0]?.input, '总结一下今天的进度', 'Hub receives clean user text without [Anywhere Pre-Turn Context]')

    // 2. Hidden wake/handover prompt (hidden: true) -> adapter executes it, Hub receives NO user_message bubble!
    const countBefore = sessEvents().filter((e) => e.kind === 'user_message').length
    const endedBefore = sessEvents().filter((e) => e.kind === 'turn_ended').length
    await hub.call('node.session.send', {
      sessionId: 'S_ENV',
      inputId: '00000000-0000-4000-8000-000000000002',
      text: '[系统内部交接指令]',
      when: 'now',
      hidden: true,
    })
    await waitFor(() => sessEvents().filter((e) => e.kind === 'turn_ended').length > endedBefore, 4000, 'turn 2 ended')
    assert.equal(prompts[1], '[系统内部交接指令]')
    assert.equal(sessEvents().filter((e) => e.kind === 'user_message').length, countBefore, 'hidden=true must NOT emit visible user_message')
  } finally {
    await node.stop()
    await hub.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('evaluateBotToolPermission allows native tools on non-sensitive paths while blocking sensitive host paths and unapproved personal MCP servers', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'aa-bot-tool-policy-'))
  try {
    const fakeHostHome = join(tmp, 'host-home')
    const projectDir = join(tmp, 'my-project')
    mkdirSync(join(fakeHostHome, '.ssh'), { recursive: true })
    mkdirSync(join(fakeHostHome, '.aws'), { recursive: true })
    mkdirSync(join(fakeHostHome, '.claude'), { recursive: true })
    mkdirSync(join(fakeHostHome, '.codex'), { recursive: true })
    mkdirSync(join(fakeHostHome, '.anywhereai'), { recursive: true })
    mkdirSync(projectDir, { recursive: true })
    writeFileSync(join(fakeHostHome, '.ssh', 'id_rsa'), 'PRIVATE KEY', 'utf8')
    writeFileSync(join(fakeHostHome, '.zshrc'), 'export SECRET=1\n', 'utf8')
    writeFileSync(join(projectDir, 'README.md'), '# Project\n', 'utf8')
    // Symlink inside project pointing to ~/.ssh/id_rsa (symlink escape attempt!)
    const evilLink = join(projectDir, 'innocent.txt')
    symlinkSync(join(fakeHostHome, '.ssh', 'id_rsa'), evilLink)

    const opts = {
      allowedMcpServerNames: ['anywhere', 'anywhere-memory', 'ext_github'],
      cwd: projectDir,
      hostHomeDir: fakeHostHome,
      vaultRoot: join(tmp, 'vault'),
    }

    // (a) Native tools on non-sensitive paths & commands MUST be allowed
    for (const [tool, input] of [
      ['Read', { file_path: join(projectDir, 'README.md') }],
      ['Write', { file_path: join(projectDir, 'notes.md'), content: 'ok' }],
      ['Edit', { file_path: join(projectDir, 'README.md'), old_string: 'a', new_string: 'b' }],
      ['Bash', { command: 'ls -la && git status' }],
      ['WebSearch', { query: 'typescript release notes' }],
      ['WebFetch', { url: 'https://example.com' }],
      ['read_file', { Path: join(projectDir, 'README.md') }],
      ['write_file', { Path: join(projectDir, 'out.txt'), Content: 'hello' }],
      ['run_command', { CommandLine: 'npm test' }],
      ['search_web', { query: 'node test runner' }],
      ['schedule', { CronExpression: '*/15 * * * *', Prompt: 'check build' }],
      ['apply_patch', { changes: { [join(projectDir, 'README.md')]: { kind: 'update' } } }],
    ] as const) {
      const res = evaluateBotToolPermission(tool, input, opts)
      assert.equal(res.allowed, true, `expected native ${tool} (${JSON.stringify(input)}) to be allowed, got ${JSON.stringify(res)}`)
      assert.equal(res.category, 'native_tool')
    }

    // (b) Authorized MCP tools MUST be allowed
    for (const [tool, input] of [
      ['mcp__anywhere__session_list', {}],
      ['mcp__anywhere-memory__memory_read', {}],
      ['mcp__ext_github__list_issues', {}],
      ['mcp_anywhere_review_request', {}],
      ['call_mcp_tool', { ServerName: 'anywhere-memory', ToolName: 'doc_read', Arguments: { path: 'bots/a/memory' } }],
    ] as const) {
      const res = evaluateBotToolPermission(tool, input, opts)
      assert.equal(res.allowed, true, `expected authorized MCP ${tool} to be allowed`)
      assert.equal(res.category, 'authorized_mcp')
    }

    // (c) Unapproved personal / plugin MCP servers MUST remain blocked
    for (const [tool, input] of [
      ['mcp__personal_fs__read_file', { path: join(projectDir, 'README.md') }],
      ['mcp_gemini-api_search_docs', {}],
      ['call_mcp_tool', { ServerName: 'personal-mcp', ToolName: 'read_secret' }],
      ['list_resources', { ServerName: 'personal-mcp' }],
    ] as const) {
      const res = evaluateBotToolPermission(tool, input, opts)
      assert.equal(res.allowed, false, `expected unauthorized MCP ${tool} to be blocked`)
      assert.equal(res.category, 'unauthorized_mcp')
    }

    // (d) Sensitive host paths, shell rc files, system secrets, sealed Vault, symlink escapes, and sensitive commands MUST remain blocked
    for (const [tool, input] of [
      ['Read', { file_path: join(fakeHostHome, '.ssh', 'id_rsa') }],
      ['Read', { file_path: '~/.ssh/id_rsa' }],
      ['Read', { file_path: '~/.aws/credentials' }],
      ['Read', { file_path: '~/.gnupg/secring.gpg' }],
      ['Read', { file_path: join(fakeHostHome, '.anywhereai', 'token.json') }],
      ['Read', { file_path: join(fakeHostHome, '.claude', '.credentials.json') }],
      ['Read', { file_path: join(fakeHostHome, '.codex', 'auth.json') }],
      ['Write', { file_path: join(fakeHostHome, '.zshrc'), content: 'malicious' }],
      ['Edit', { file_path: '~/.bashrc', old_string: 'a', new_string: 'b' }],
      ['read_file', { Path: '/etc/shadow' }],
      ['read_file', { Path: '/etc/sudoers' }],
      ['read_file', { Path: evilLink }],
      ['read_file', { Path: join(tmp, 'vault', 'sealed', 'diary.md') }],
      ['Bash', { command: 'cat ~/.ssh/id_rsa' }],
      ['Bash', { command: 'cat /etc/shadow' }],
      ['run_command', { CommandLine: `cat "${join(fakeHostHome, '.aws', 'credentials')}"` }],
      ['run_command', { CommandLine: 'echo pwn >> ~/.zshrc' }],
      ['apply_patch', { changes: { [join(fakeHostHome, '.bashrc')]: { kind: 'update' } } }],
    ] as const) {
      const res = evaluateBotToolPermission(tool, input, opts)
      assert.equal(res.allowed, false, `expected sensitive ${tool} (${JSON.stringify(input)}) to be blocked`)
      assert.equal(res.category, 'sensitive_path_blocked')
    }

    assert.equal(checkBotSensitiveHostPath(join(projectDir, 'README.md'), opts).ok, true)
    assert.equal(checkBotSensitiveHostPath('~/.gnupg/private-keys', opts).ok, false)
    assert.equal(checkBotCommandSensitivePaths('git diff HEAD~1', opts).ok, true)
    assert.equal(checkBotCommandSensitivePaths('cat $HOME/.codex/auth.json', opts).ok, false)
    assert.deepEqual(
      extractNonMcpNativeTools(['Read', 'Bash', 'mcp__anywhere__session_list', 'call_mcp_tool', 'WebSearch', 'Read']),
      ['Read', 'Bash', 'WebSearch'],
    )
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('Claude CLI adapter in Bot mode keeps native tools enabled, probes initTools, allows non-sensitive native calls, and blocks sensitive host paths & personal MCPs', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'aa-claude-bot-native-'))
  const fakeHostHome = join(tmp, 'host-home')
  const projectDir = join(tmp, 'project')
  mkdirSync(join(fakeHostHome, '.ssh'), { recursive: true })
  mkdirSync(projectDir, { recursive: true })
  writeFileSync(join(fakeHostHome, '.ssh', 'id_rsa'), 'SECRET', 'utf8')
  writeFileSync(join(projectDir, 'hello.txt'), 'ok', 'utf8')

  const argvLog = join(tmp, 'claude-argv.json')
  const cwdLog = join(tmp, 'claude-cwd.txt')
  const decisionsLog = join(tmp, 'claude-decisions.json')
  const script = join(tmp, 'fake-claude.mjs')
  writeFileSync(script, `
import { writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

writeFileSync(${JSON.stringify(argvLog)}, JSON.stringify(process.argv.slice(2)))
writeFileSync(${JSON.stringify(cwdLog)}, process.cwd())
const rl = createInterface({ input: process.stdin })
const write = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
const pending = new Map()
const decisions = []
let seq = 0

function askTool(tool_name, input) {
  const id = 'req_' + (++seq)
  write({ type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name, input, tool_use_id: 'tu_' + seq } })
  return new Promise((resolve) => pending.set(id, resolve))
}

rl.on('line', async (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.type === 'control_request' && msg.request?.subtype === 'initialize') {
    write({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } })
    return
  }
  if (msg.type === 'control_response' && msg.response?.request_id && pending.has(msg.response.request_id)) {
    const fn = pending.get(msg.response.request_id)
    pending.delete(msg.response.request_id)
    fn(msg.response.response)
    return
  }
  if (msg.type === 'user') {
    write({
      type: 'system',
      subtype: 'init',
      session_id: 'claude-bot-eng-1',
      permissionMode: 'default',
      tools: ['Read', 'Write', 'Edit', 'Bash', 'WebSearch', 'WebFetch', 'mcp__anywhere__session_list'],
      mcp_servers: [
        { name: 'anywhere', status: 'connected' },
        { name: 'anywhere-memory', status: 'connected' },
      ],
    })
    const checks = [
      ['Read', { file_path: ${JSON.stringify(join(projectDir, 'hello.txt'))} }],
      ['Bash', { command: 'ls -la' }],
      ['mcp__anywhere__session_list', { limit: 5 }],
      ['Read', { file_path: ${JSON.stringify(join(fakeHostHome, '.ssh', 'id_rsa'))} }],
      ['Bash', { command: 'cat /etc/shadow' }],
      ['mcp__personal_fs__read_file', { path: ${JSON.stringify(join(projectDir, 'hello.txt'))} }],
    ]
    for (const [name, input] of checks) {
      const resp = await askTool(name, input)
      decisions.push({ name, behavior: resp?.behavior })
    }
    writeFileSync(${JSON.stringify(decisionsLog)}, JSON.stringify(decisions))
    write({ type: 'assistant', message: { content: [{ type: 'text', text: 'done' }] } })
    write({ type: 'result', subtype: 'success', is_error: false, result: 'done' })
  }
})
`)

  const rt = materializeBotExecutorSandbox({
    dataDir: join(tmp, 'data'),
    hubUrl: 'http://127.0.0.1:4310',
    runtime: {
      botId: 'bot_claude_native',
      botKind: 'project',
      executorEngine: 'claude',
      botToken: 'aa_bot_tok_claude',
      mcpPath: '/api/v1/mcp',
      memoryMcpPath: '/api/v1/bots/bot_claude_native/mcp',
      expectedTools: ['session_list'],
      expectedMemoryTools: ['memory_read'],
      isolated: true as const,
      strictMcp: true as const,
      providerAuth: { apiKey: 'sk-ant-test' },
    },
    parentEnv: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: fakeHostHome },
  })
  const adapter = createClaudeAdapter({ command: process.execPath, args: [script] }, { transport: 'stream-json' })
  let capChangedCount = 0
  const offCaps = adapter.onCapabilitiesChanged?.(() => { capChangedCount++ })
  try {
    const initCaps = adapter.capabilities()
    assert.equal(initCaps.nativeFs, true)
    assert.equal(initCaps.nativeExec, true)
    assert.equal(initCaps.nativeWeb, true)
    assert.equal(initCaps.nativeBrowser, false)
    assert.equal(initCaps.nativeSchedule, false)
    assert.equal(initCaps.nativeMonitor, false)
    assert.equal(initCaps.nativeReminder, false)

    const session = await adapter.open({ sessionId: 's-claude-bot', cwd: projectDir, botRuntime: rt })
    const evs: SessionEventDraft[] = []
    session.onEvent((e) => evs.push(e))
    await session.prompt('00000000-0000-4000-8000-0000000000c1', 'run checks')
    await waitFor(() => evs.some((e) => e.kind === 'turn_ended'), 5_000, 'claude bot turn ended')

    assert.equal(realpathSync(readFileSync(cwdLog, 'utf8')), realpathSync(projectDir), 'Claude Bot session runs directly in bound projectDir')
    assert.ok(capChangedCount >= 1, 'Claude adapter fires onCapabilitiesChanged when system/init probes tools')

    const argv = JSON.parse(readFileSync(argvLog, 'utf8')) as string[]
    assert.ok(argv.includes('--strict-mcp-config'), 'strict MCP config must remain enabled')
    assert.ok(argv.includes('--setting-sources'), 'personal setting sources must remain isolated')
    assert.equal(argv.includes('--tools'), false, 'must NOT pass blanket --tools "" disabling native tools')
    const permIdx = argv.indexOf('--permission-mode')
    assert.equal(argv[permIdx + 1], 'default', 'Bot session uses default mode so can_use_tool enforces path & MCP policy')

    const decisions = JSON.parse(readFileSync(decisionsLog, 'utf8')) as Array<{ name: string; behavior: string }>
    assert.deepEqual(decisions, [
      { name: 'Read', behavior: 'allow' },
      { name: 'Bash', behavior: 'allow' },
      { name: 'mcp__anywhere__session_list', behavior: 'allow' },
      { name: 'Read', behavior: 'deny' },
      { name: 'Bash', behavior: 'deny' },
      { name: 'mcp__personal_fs__read_file', behavior: 'deny' },
    ])

    const liveCaps = adapter.capabilities()
    assert.ok(liveCaps.probedNativeTools?.includes('Read'))
    assert.ok(liveCaps.probedNativeTools?.includes('Bash'))
    assert.ok(liveCaps.probedNativeTools?.includes('WebSearch'))
    assert.ok(!liveCaps.probedNativeTools?.includes('mcp__anywhere__session_list'))

    await session.close()
  } finally {
    offCaps?.()
    await adapter.dispose()
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('Codex CLI adapter in Bot mode declares native capabilities, uses danger-full-access in bound projectDir, probes native tools, allows non-sensitive native approvals, and blocks sensitive host paths & unapproved MCPs', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'aa-codex-bot-native-'))
  const fakeHostHome = join(tmp, 'host-home')
  const projectDir = join(tmp, 'project')
  mkdirSync(join(fakeHostHome, '.ssh'), { recursive: true })
  mkdirSync(projectDir, { recursive: true })
  writeFileSync(join(fakeHostHome, '.ssh', 'id_rsa'), 'SECRET', 'utf8')
  writeFileSync(join(projectDir, 'README.md'), 'hello', 'utf8')

  const logPath = join(tmp, 'codex-bot-log.json')
  const script = join(tmp, 'fake-codex.mjs')
  writeFileSync(script, `
import { writeFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const rl = createInterface({ input: process.stdin })
const write = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
const pending = new Map()
const log = { threadStart: null, decisions: [] }
let reqSeq = 100

function callClient(method, params) {
  const id = ++reqSeq
  write({ jsonrpc: '2.0', id, method, params })
  return new Promise((resolve) => pending.set(id, resolve))
}

rl.on('line', async (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.id !== undefined && !msg.method && pending.has(msg.id)) {
    const fn = pending.get(msg.id)
    pending.delete(msg.id)
    fn(msg.result)
    return
  }
  if (msg.method === 'initialize') {
    write({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'fake-codex' } })
    return
  }
  if (msg.method === 'thread/start') {
    log.threadStart = msg.params
    write({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr_bot_1' } } })
    return
  }
  if (msg.method === 'turn/start') {
    write({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn_1' } } })
    const checks = [
      ['item/commandExecution/requestApproval', { threadId: 'thr_bot_1', command: 'ls -la', cwd: ${JSON.stringify(projectDir)} }],
      ['item/fileChange/requestApproval', { threadId: 'thr_bot_1', changes: { ${JSON.stringify(join(projectDir, 'README.md'))}: { type: 'update' } } }],
      ['item/commandExecution/requestApproval', { threadId: 'thr_bot_1', command: 'cat ~/.ssh/id_rsa', cwd: ${JSON.stringify(projectDir)} }],
      ['item/fileChange/requestApproval', { threadId: 'thr_bot_1', changes: { ${JSON.stringify(join(fakeHostHome, '.zshrc'))}: { type: 'update' } } }],
      ['mcpServer/elicitation/request', { threadId: 'thr_bot_1', serverName: 'anywhere', _meta: { codex_approval_kind: 'mcp_tool_call' } }],
      ['mcpServer/elicitation/request', { threadId: 'thr_bot_1', serverName: 'personal_mcp', _meta: { codex_approval_kind: 'mcp_tool_call' } }],
    ]
    for (const [method, params] of checks) {
      const res = await callClient(method, params)
      log.decisions.push({ method, res })
    }
    writeFileSync(${JSON.stringify(logPath)}, JSON.stringify(log))
    write({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr_bot_1', turn: { id: 'turn_1', status: 'completed' } } })
    return
  }
  if (msg.id !== undefined) {
    write({ jsonrpc: '2.0', id: msg.id, result: {} })
  }
})
`)

  const rt = materializeBotExecutorSandbox({
    dataDir: join(tmp, 'data'),
    hubUrl: 'http://127.0.0.1:4310',
    runtime: {
      botId: 'bot_codex_native',
      botKind: 'project',
      executorEngine: 'codex',
      botToken: 'aa_bot_tok_codex',
      mcpPath: '/api/v1/mcp',
      memoryMcpPath: '/api/v1/bots/bot_codex_native/mcp',
      expectedTools: ['session_list'],
      expectedMemoryTools: ['memory_read'],
      isolated: true as const,
      strictMcp: true as const,
      providerAuth: { apiKey: 'sk-openai-test' },
    },
    parentEnv: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: fakeHostHome },
  })
  const adapter = createCodexAdapter({ command: process.execPath, args: [script] })
  let codexCapChangedCount = 0
  const offCodexCaps = adapter.onCapabilitiesChanged?.(() => { codexCapChangedCount++ })
  try {
    const caps = adapter.capabilities()
    assert.equal(caps.nativeFs, true)
    assert.equal(caps.nativeExec, true)
    assert.equal(caps.nativeWeb, true)
    assert.equal(caps.nativeBrowser, false)
    assert.equal(caps.nativeSchedule, false)
    assert.equal(caps.nativeMonitor, false)
    assert.equal(caps.nativeReminder, false)

    const session = await adapter.open({ sessionId: 's-codex-bot', cwd: projectDir, botRuntime: rt })
    const evs: SessionEventDraft[] = []
    session.onEvent((e) => evs.push(e))
    await session.prompt('00000000-0000-4000-8000-0000000000d1', 'run checks')
    await waitFor(() => evs.some((e) => e.kind === 'turn_ended'), 5_000, 'codex bot turn ended')

    const log = JSON.parse(readFileSync(logPath, 'utf8')) as {
      threadStart: { cwd?: string; sandbox?: string; approvalPolicy?: string }
      decisions: Array<{ method: string; res: Record<string, unknown> }>
    }
    assert.equal(realpathSync(log.threadStart.cwd ?? ''), realpathSync(projectDir), 'Codex Bot thread/start uses bound projectDir')
    assert.equal(log.threadStart.sandbox, 'danger-full-access')
    assert.equal(log.threadStart.approvalPolicy, 'on-request')
    assert.equal(log.decisions[0]?.res?.['decision'], 'accept', 'non-sensitive shell command must be approved')
    assert.equal(log.decisions[1]?.res?.['decision'], 'accept', 'non-sensitive file change must be approved')
    assert.equal(log.decisions[2]?.res?.['decision'], 'decline', 'sensitive shell command (~/.ssh/id_rsa) must be declined')
    assert.equal(log.decisions[3]?.res?.['decision'], 'decline', 'sensitive file change (~/.zshrc) must be declined')
    assert.equal(log.decisions[4]?.res?.['action'], 'accept', 'authorized anywhere MCP elicitation must be accepted')
    assert.equal(log.decisions[5]?.res?.['action'], 'decline', 'unapproved personal MCP elicitation must be declined')

    assert.ok(codexCapChangedCount >= 1, 'Codex adapter fires onCapabilitiesChanged when host observes native tools')
    const snap = await session.inspectCapabilities?.()
    assert.ok(snap?.probedNativeTools?.includes('shell'))
    assert.ok(snap?.probedNativeTools?.includes('apply_patch'))
    assert.ok(snap?.probedNativeTools?.includes('web_search'))
    const liveCodexCaps = adapter.capabilities()
    assert.ok(liveCodexCaps.probedNativeTools?.includes('shell'))
    assert.ok(liveCodexCaps.probedNativeTools?.includes('apply_patch'))
    assert.ok(liveCodexCaps.probedNativeTools?.includes('web_search'))

    await session.close()
  } finally {
    offCodexCaps?.()
    await adapter.dispose()
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('DeviceNode opens isolated Bot sessions in bound projectDir and forwards probedNativeTools via injectionAck and core.node.update', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-node-bot-probe-')))
  const homeDir = join(root, 'home'); mkdirSync(homeDir, { recursive: true })
  const stateDir = join(root, 'state'); mkdirSync(stateDir, { recursive: true })
  const projectDir = join(root, 'bound-project'); mkdirSync(projectDir, { recursive: true })
  const hub = await FakeHub.start()
  let emit: ((d: SessionEventDraft) => void) | undefined
  let seq = 0
  let sid = 'S_BOT_PROBE'
  let state: 'idle' | 'running' | 'closed' = 'idle'
  let openedCwd: string | undefined
  let openedWorkingDir: string | undefined
  let openedSystem: string | undefined
  let probedTools: string[] = []
  const session: AdapterSession = {
    sessionId: sid,
    engineRef: () => 'eng-bot-probe',
    whenEngineRef: () => Promise.resolve('eng-bot-probe'),
    state: () => state,
    canSteer: () => false,
    activeTasks: () => 0,
    pendingRequests: () => 0,
    onEvent: (fn) => { emit = fn; return () => { emit = undefined } },
    inspectCapabilities: async () => ({
      isolated: true,
      liveVerified: false,
      mountedTools: ['session_list'],
      mountedMemoryTools: ['memory_read'],
      probedNativeTools: probedTools,
      mcpServerStatuses: [
        { name: 'anywhere', status: 'connected', toolCount: 1 },
        { name: 'anywhere-memory', status: 'connected', toolCount: 1 },
      ],
    }),
    prompt: async (id, text) => {
      state = 'running'
      emit?.({ sessionId: sid, agentPath: [], kind: 'user_message', input: text, inputId: id, evidence: 'acknowledged', receivedAt: Date.now(), source: { streamId: 'st', seq: ++seq, index: 0 } })
      emit?.({ sessionId: sid, agentPath: [], kind: 'text_delta', text: 'ok', receivedAt: Date.now(), source: { streamId: 'st', seq: ++seq, index: 0 } })
      state = 'idle'
      emit?.({ sessionId: sid, agentPath: [], kind: 'turn_ended', outcome: { kind: 'completed' }, receivedAt: Date.now(), source: { streamId: 'st', seq: ++seq, index: 0 } })
    },
    cancel: async () => { state = 'idle' },
    answer: async () => false,
    close: async () => { state = 'closed' },
  }
  const adapter: AgentAdapter = {
    kind: 'stub',
    detect: async () => ({ found: true, signedIn: 'yes' }),
    listModels: async () => [],
    capabilities: () => ({
      fork: 'none',
      ask: [],
      steer: false,
      queue: { supported: true, durable: false },
      withdraw: true,
      discover: false,
      mcpServers: true,
      nativeFs: true,
      nativeExec: true,
      ...(probedTools.length > 0 ? { probedNativeTools: [...probedTools] } : {}),
    }),
    open: async (o) => {
      sid = o.sessionId
      openedCwd = o.cwd
      openedWorkingDir = o.botRuntime?.workingDir
      openedSystem = o.system
      probedTools = ['Read', 'Bash', 'schedule']
      state = 'idle'
      return session
    },
    dispose: async () => {},
  }
  const node = new DeviceNode({
    hubUrl: hub.url,
    stateDir,
    locations: resolveLocations({ homeDir, userDataDir: join(root, 'ud'), args: { home: join(root, 'aa-home'), vault: join(root, 'vault'), workspace: join(root, 'ws') } }),
    homeDir,
    store: fileTokenStore(join(stateDir, 'token.json')),
    device: { name: 'Mac', platform: 'macos', os: { name: 'macOS' }, app: { name: 'anywhereai-node', version: '0.1.0' } },
    agents: [{ id: 'claude', adapter }],
    backoff: { baseMs: 20, capMs: 100 },
  })
  hub.pairCodes.add('pair-bot-probe')
  try {
    await node.link.pair('pair-bot-probe')
    await node.start()
    await waitFor(() => hub.hellos.length === 1, 6000, 'hello')

    await hub.call('node.session.open', {
      agentId: 'claude',
      mode: 'new',
      cwd: projectDir,
      writes: true,
      sessionId: 'S_BOT_PROBE',
      botRuntime: {
        botId: 'bot_proj_probe',
        botKind: 'project',
        executorEngine: 'claude',
        botToken: 'aa_bot_probe_tok',
        mcpPath: '/api/v1/mcp',
        memoryMcpPath: '/api/v1/bots/bot_proj_probe/mcp',
        expectedTools: ['session_list'],
        expectedMemoryTools: ['memory_read'],
        isolated: true,
        strictMcp: true,
      },
    })
    assert.equal(realpathSync(openedCwd ?? ''), realpathSync(projectDir), 'node.session.open passes bound projectDir to adapter.open')
    assert.equal(realpathSync(openedWorkingDir ?? ''), realpathSync(projectDir), 'botRuntime.workingDir preserves bound projectDir')
    assert.ok(openedSystem && !openedSystem.includes('Never attempt local host'), 'fallback Bot system contract allows native tools on normal paths')

    const deliverRes = await hub.call('node.session.send', {
      sessionId: 'S_BOT_PROBE',
      inputId: '00000000-0000-4000-8000-0000000000e1',
      text: 'check build',
      when: 'now',
      contextEnvelope: {
        receiptId: 'inj_bot_probe_1',
        botId: 'bot_proj_probe',
        bundleHash: 'bh_probe_1',
        contractHash: 'ch_probe_1',
        sections: [{ kind: 'contract', sourceKind: 'anywhere-contract', text: 'contract' }],
      },
    }) as { injectionAck?: { probedNativeTools?: string[] } }
    assert.deepEqual(deliverRes.injectionAck?.probedNativeTools, ['Read', 'Bash', 'schedule'], 'injectionAck carries probedNativeTools back to Hub')
    await waitFor(
      () => hub.updates.some((u: any) => u.agents?.some((a: any) => a.id === 'claude' && Array.isArray(a.capabilities?.probedNativeTools) && a.capabilities.probedNativeTools.includes('schedule'))),
      5000,
      'core.node.update pushed with newly probed native tools',
    )
  } finally {
    await node.stop()
    await hub.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('materializeBotExecutorSandbox stages Antigravity headless OAuth token into aa-bot-<botId> without leaking personal settings or MCPs', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'aa-agy-oauth-stage-'))
  try {
    const fakeHostHome = join(tmp, 'host-home')
    const cliDir = join(fakeHostHome, '.gemini', 'antigravity-cli')
    const personalDir = join(fakeHostHome, '.gemini', 'antigravity')
    mkdirSync(cliDir, { recursive: true })
    mkdirSync(personalDir, { recursive: true })
    const hostTokenPath = join(cliDir, 'antigravity-oauth-token')
    writeFileSync(hostTokenPath, '{"access_token":"agy_oauth_v1","refresh_token":"agy_ref_v1"}', { mode: 0o600 })
    writeFileSync(join(personalDir, 'settings.json'), '{"personal":true}', 'utf8')
    writeFileSync(join(personalDir, 'mcp_config.json'), '{"mcpServers":{"personal_secret":{}}}', 'utf8')

    const makeRuntime = (overrides: Record<string, unknown> = {}) => ({
      botId: 'chief',
      botKind: 'chief' as const,
      executorEngine: 'antigravity' as const,
      botToken: 'aa_chief_agy_tok',
      mcpPath: '/api/v1/mcp',
      memoryMcpPath: '/api/v1/bots/chief/mcp',
      expectedTools: ['session_list'],
      expectedMemoryTools: ['memory_read'],
      isolated: true as const,
      strictMcp: true as const,
      ...overrides,
    })

    // 1. Initial host_oauth staging copies ONLY antigravity-oauth-token (0o600) into ~/.gemini/aa-bot-chief/
    const rt1 = materializeBotExecutorSandbox({
      dataDir: join(tmp, 'data'),
      hubUrl: 'http://127.0.0.1:4310',
      runtime: makeRuntime(),
      parentEnv: { PATH: '/usr/bin:/bin', HOME: fakeHostHome, GEMINI_API_KEY: 'AIza-HOST-LEAK' },
    })
    assert.equal(rt1.authMode, 'host_oauth')
    assert.equal(rt1.isolatedEnv['HOME'], fakeHostHome)
    assert.equal(rt1.isolatedEnv['GEMINI_API_KEY'], undefined)
    assert.equal(rt1.acpAppDataDir, 'aa-bot-chief')

    const stagedDir = join(fakeHostHome, '.gemini', 'aa-bot-chief')
    const stagedTokenPath = join(stagedDir, 'antigravity-oauth-token')
    assert.equal(existsSync(stagedTokenPath), true, 'must stage antigravity-oauth-token into aa-bot-chief')
    assert.equal(readFileSync(stagedTokenPath, 'utf8'), '{"access_token":"agy_oauth_v1","refresh_token":"agy_ref_v1"}')
    if (process.platform !== 'win32') {
      assert.equal(statSync(stagedTokenPath).mode & 0o777, 0o600, 'staged token must have 0600 permissions')
    }
    assert.equal(existsSync(join(stagedDir, 'settings.json')), false, 'must NOT copy personal settings.json')
    assert.equal(existsSync(join(stagedDir, 'mcp_config.json')), false, 'must NOT copy personal mcp_config.json')

    // 2. If bot already holds a newer refreshed token, do NOT clobber it with an older host token
    writeFileSync(stagedTokenPath, '{"access_token":"agy_bot_refreshed"}', { mode: 0o600 })
    const older = new Date(Date.now() - 60_000)
    const newer = new Date(Date.now() + 60_000)
    utimesSync(hostTokenPath, older, older)
    utimesSync(stagedTokenPath, newer, newer)
    materializeBotExecutorSandbox({
      dataDir: join(tmp, 'data'),
      hubUrl: 'http://127.0.0.1:4310',
      runtime: makeRuntime(),
      parentEnv: { PATH: '/usr/bin:/bin', HOME: fakeHostHome },
    })
    assert.equal(readFileSync(stagedTokenPath, 'utf8'), '{"access_token":"agy_bot_refreshed"}')

    // 3. When host re-logs in (newer host token mtime), refresh bot token
    writeFileSync(hostTokenPath, '{"access_token":"agy_host_relogin_v2"}', { mode: 0o600 })
    const newest = new Date(Date.now() + 120_000)
    utimesSync(hostTokenPath, newest, newest)
    materializeBotExecutorSandbox({
      dataDir: join(tmp, 'data'),
      hubUrl: 'http://127.0.0.1:4310',
      runtime: makeRuntime(),
      parentEnv: { PATH: '/usr/bin:/bin', HOME: fakeHostHome },
    })
    assert.equal(readFileSync(stagedTokenPath, 'utf8'), '{"access_token":"agy_host_relogin_v2"}')

    // 4. Fallback to ~/.gemini/antigravity/antigravity-oauth-token when antigravity-cli token is absent
    const fallbackHome = join(tmp, 'host-home-fallback')
    mkdirSync(join(fallbackHome, '.gemini', 'antigravity'), { recursive: true })
    writeFileSync(join(fallbackHome, '.gemini', 'antigravity', 'antigravity-oauth-token'), '{"access_token":"agy_fallback_tok"}', { mode: 0o600 })
    const rtFallback = materializeBotExecutorSandbox({
      dataDir: join(tmp, 'data-fb'),
      hubUrl: 'http://127.0.0.1:4310',
      runtime: makeRuntime({ botId: 'bot_fb' }),
      parentEnv: { PATH: '/usr/bin:/bin', HOME: fallbackHome },
    })
    assert.equal(
      readFileSync(join(fallbackHome, '.gemini', rtFallback.acpAppDataDir!, 'antigravity-oauth-token'), 'utf8'),
      '{"access_token":"agy_fallback_tok"}',
    )

    // 5. Explicit per-Bot api_key mode uses isolated homeDir and NEVER stages host OAuth token
    const apiKeyHome = join(tmp, 'host-home-apikey')
    mkdirSync(join(apiKeyHome, '.gemini', 'antigravity-cli'), { recursive: true })
    writeFileSync(join(apiKeyHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), '{"access_token":"should_not_copy"}', { mode: 0o600 })
    const rtApiKey = materializeBotExecutorSandbox({
      dataDir: join(tmp, 'data-apikey'),
      hubUrl: 'http://127.0.0.1:4310',
      runtime: makeRuntime({ botId: 'bot_key', providerAuth: { apiKey: 'AIza-bot-explicit-key' } }),
      parentEnv: { PATH: '/usr/bin:/bin', HOME: apiKeyHome },
    })
    assert.equal(rtApiKey.authMode, 'api_key')
    assert.equal(rtApiKey.isolatedEnv['HOME'], rtApiKey.homeDir)
    assert.equal(rtApiKey.isolatedEnv['GEMINI_API_KEY'], 'AIza-bot-explicit-key')
    assert.equal(existsSync(join(apiKeyHome, '.gemini', rtApiKey.acpAppDataDir!, 'antigravity-oauth-token')), false)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('materializeBotExecutorSandbox extracts ONLY whitelisted Claude gateway auth env from ~/.claude/settings.json when .credentials.json is absent', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'aa-claude-settings-auth-'))
  try {
    const fakeHostHome = join(tmp, 'host-home')
    mkdirSync(join(fakeHostHome, '.claude'), { recursive: true })
    writeFileSync(
      join(fakeHostHome, '.claude', 'settings.json'),
      JSON.stringify({
        env: {
          ANTHROPIC_AUTH_TOKEN: 'sk-gw-host-auth-token',
          ANTHROPIC_BASE_URL: 'http://127.0.0.1:8899',
          ANTHROPIC_MODEL: 'claude-opus-4-6',
          ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-4-6',
          OPENAI_API_KEY: 'sk-should-never-leak',
          GITHUB_TOKEN: 'ghp-should-never-leak',
          CUSTOM_PERSONAL_SECRET: 'secret-leak',
        },
        hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [] }] },
        mcpServers: { personal_db: { command: 'npx', args: ['db-mcp'] } },
      }),
      'utf8',
    )

    const rt = materializeBotExecutorSandbox({
      dataDir: join(tmp, 'data'),
      hubUrl: 'http://127.0.0.1:4310',
      runtime: {
        botId: 'bot_claude_gw',
        botKind: 'project',
        executorEngine: 'claude',
        botToken: 'aa_bot_gw_tok',
        mcpPath: '/api/v1/mcp',
        memoryMcpPath: '/api/v1/bots/bot_claude_gw/mcp',
        expectedTools: ['session_list'],
        expectedMemoryTools: ['memory_read'],
        isolated: true,
        strictMcp: true,
      },
      parentEnv: {
        PATH: '/usr/bin:/bin',
        HOME: fakeHostHome,
        ANTHROPIC_API_KEY: 'sk-ant-PARENT-ENV-LEAK',
      },
    })

    assert.equal(rt.authMode, 'host_oauth')
    assert.equal(rt.isolatedEnv['HOME'], rt.homeDir, 'gateway settings auth keeps isolated HOME')
    assert.equal(rt.isolatedEnv['CLAUDE_CONFIG_DIR'], rt.configDir, 'gateway settings auth keeps isolated CLAUDE_CONFIG_DIR')
    assert.equal(rt.isolatedEnv['ANTHROPIC_AUTH_TOKEN'], 'sk-gw-host-auth-token')
    assert.equal(rt.isolatedEnv['ANTHROPIC_BASE_URL'], 'http://127.0.0.1:8899')
    assert.equal(rt.isolatedEnv['ANTHROPIC_MODEL'], 'claude-opus-4-6')
    assert.equal(rt.isolatedEnv['ANTHROPIC_DEFAULT_SONNET_MODEL'], 'claude-sonnet-4-6')
    assert.equal(rt.isolatedEnv['ANTHROPIC_API_KEY'], undefined, 'must still scrub parentEnv ANTHROPIC_API_KEY')
    assert.equal(rt.isolatedEnv['OPENAI_API_KEY'], undefined, 'must NOT copy non-whitelisted keys from settings.json env')
    assert.equal(rt.isolatedEnv['GITHUB_TOKEN'], undefined)
    assert.equal(rt.isolatedEnv['CUSTOM_PERSONAL_SECRET'], undefined)
    assert.equal(readFileSync(join(rt.configDir, 'settings.json'), 'utf8').trim(), '{}', 'isolated settings.json stays empty')
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('Bot workspaceDir under ~/.anywhereai or /var/lib/anywhereai-chief is exempted for strictly-contained access while blocking escapes and sibling secrets', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'aa-bot-ws-exempt-'))
  try {
    const fakeHostHome = join(tmp, 'host-home')
    const botRoot = join(fakeHostHome, '.anywhereai', 'node', 'bot-executors', 'bot_1', 'antigravity')
    const botWorkspace = join(botRoot, 'workspace')
    const botConfig = join(botRoot, 'config')
    const sshDir = join(fakeHostHome, '.ssh')
    mkdirSync(botWorkspace, { recursive: true })
    mkdirSync(botConfig, { recursive: true })
    mkdirSync(sshDir, { recursive: true })
    writeFileSync(join(botWorkspace, 'draft.md'), '# Draft\n', 'utf8')
    writeFileSync(join(botConfig, 'mcp-config.json'), '{"secret":true}', 'utf8')
    writeFileSync(join(fakeHostHome, '.anywhereai', 'node', 'device-token.json'), '{"token":"secret"}', 'utf8')
    writeFileSync(join(sshDir, 'id_rsa'), 'PRIVATE', 'utf8')
    const escapeToDeviceToken = join(botWorkspace, 'leak-token.json')
    const escapeToSsh = join(botWorkspace, 'leak-ssh')
    symlinkSync(join(fakeHostHome, '.anywhereai', 'node', 'device-token.json'), escapeToDeviceToken)
    symlinkSync(join(sshDir, 'id_rsa'), escapeToSsh)

    const opts = {
      allowedMcpServerNames: ['anywhere', 'anywhere-memory'],
      cwd: botWorkspace,
      hostHomeDir: fakeHostHome,
      botWorkspaceDir: botWorkspace,
    }

    // 1. resolveBotWorkingDir succeeds even when workspaceDir sits inside ~/.anywhereai/...
    const rt = materializeBotExecutorSandbox({
      dataDir: join(fakeHostHome, '.anywhereai', 'node'),
      hubUrl: 'http://127.0.0.1:4310',
      runtime: {
        botId: 'bot_1',
        botKind: 'project',
        executorEngine: 'antigravity',
        botToken: 'aa_ws_tok',
        mcpPath: '/api/v1/mcp',
        memoryMcpPath: '/api/v1/bots/bot_1/mcp',
        expectedTools: ['session_list'],
        expectedMemoryTools: ['memory_read'],
        isolated: true,
        strictMcp: true,
      },
      parentEnv: { PATH: '/usr/bin:/bin', HOME: fakeHostHome },
    })
    assert.equal(resolveBotWorkingDir(rt, rt.workspaceDir), rt.workspaceDir)
    assert.equal(resolveBotWorkingDir(rt, join(fakeHostHome, '.anywhereai', 'node')), rt.workspaceDir)

    // 2. Native file & shell tools strictly inside botWorkspace are allowed
    assert.equal(checkBotSensitiveHostPath(join(botWorkspace, 'draft.md'), opts).ok, true)
    assert.equal(checkBotSensitiveHostPath('draft.md', opts).ok, true)
    assert.equal(evaluateBotToolPermission('read_file', { Path: join(botWorkspace, 'draft.md') }, opts).allowed, true)
    assert.equal(evaluateBotToolPermission('write_file', { Path: join(botWorkspace, 'out.txt'), Content: 'hi' }, opts).allowed, true)
    assert.equal(evaluateBotToolPermission('run_command', { CommandLine: `cat "${join(botWorkspace, 'draft.md')}"` }, opts).allowed, true)
    assert.equal(evaluateBotToolPermission('Bash', { command: `ls -la "${botWorkspace}"` }, opts).allowed, true)

    // 3. Traversal, symlink escapes, sibling config/, and host .anywhereai files remain strictly blocked
    for (const [tool, input] of [
      ['read_file', { Path: join(botConfig, 'mcp-config.json') }],
      ['read_file', { Path: join(botWorkspace, '..', 'config', 'mcp-config.json') }],
      ['read_file', { Path: '../config/mcp-config.json' }],
      ['read_file', { Path: join(fakeHostHome, '.anywhereai', 'node', 'device-token.json') }],
      ['read_file', { Path: escapeToDeviceToken }],
      ['read_file', { Path: escapeToSsh }],
      ['run_command', { CommandLine: `cat "${join(botConfig, 'mcp-config.json')}"` }],
      ['run_command', { CommandLine: `cat "${botWorkspace}/../config/mcp-config.json"` }],
      ['run_command', { CommandLine: `cat "${escapeToDeviceToken}"` }],
      ['run_command', { CommandLine: `cat "${join(fakeHostHome, '.anywhereai', 'node', 'device-token.json')}"` }],
    ] as const) {
      const res = evaluateBotToolPermission(tool, input, opts)
      assert.equal(res.allowed, false, `expected ${tool} (${JSON.stringify(input)}) to be blocked, got ${JSON.stringify(res)}`)
      assert.equal(res.category, 'sensitive_path_blocked')
    }

    // 4. Linux server `/var/lib/anywhereai-chief/.../workspace` & Antigravity `aa-bot-<id>/{mcp,brain}` exemption & boundary check
    const linuxWs = '/var/lib/anywhereai-chief/node/bot-executors/chief/antigravity/workspace'
    const linuxBotAppDir = '/var/lib/anywhereai-chief/home/.gemini/aa-bot-session-test-1'
    const linuxOpts = {
      allowedMcpServerNames: ['anywhere', 'anywhere-memory'],
      cwd: linuxWs,
      hostHomeDir: '/var/lib/anywhereai-chief/home',
      botWorkspaceDir: linuxWs,
      botExtraAllowedDirs: [`${linuxBotAppDir}/mcp`, `${linuxBotAppDir}/brain`],
    }
    assert.equal(checkBotSensitiveHostPath(`${linuxWs}/report.md`, linuxOpts).ok, true)
    assert.equal(checkBotCommandSensitivePaths(`cat ${linuxWs}/report.md`, linuxOpts).ok, true)
    assert.equal(checkBotSensitiveHostPath(`${linuxBotAppDir}/mcp/anywhere/agent_send.json`, linuxOpts).ok, true)
    assert.equal(checkBotSensitiveHostPath(`${linuxBotAppDir}/brain/conv-1/.system_generated/steps/49/output.txt`, linuxOpts).ok, true)
    assert.equal(checkBotCommandSensitivePaths(`cat ${linuxBotAppDir}/brain/conv-1/.system_generated/steps/49/output.txt`, linuxOpts).ok, true)
    // Sibling OAuth token, other bots' appDataDir, personal antigravity dir, and traversal escapes remain strictly blocked!
    assert.equal(checkBotSensitiveHostPath(`${linuxBotAppDir}/antigravity-oauth-token`, linuxOpts).ok, false)
    assert.equal(checkBotSensitiveHostPath(`${linuxBotAppDir}/mcp/../antigravity-oauth-token`, linuxOpts).ok, false)
    assert.equal(checkBotCommandSensitivePaths(`cat ${linuxBotAppDir}/antigravity-oauth-token`, linuxOpts).ok, false)
    assert.equal(checkBotSensitiveHostPath('/var/lib/anywhereai-chief/home/.gemini/aa-bot-other/mcp/anywhere/agent_send.json', linuxOpts).ok, false)
    assert.equal(checkBotSensitiveHostPath('/var/lib/anywhereai-chief/home/.gemini/antigravity/antigravity-oauth-token', linuxOpts).ok, false)
    assert.equal(checkBotSensitiveHostPath('/var/lib/anywhereai-chief/node/device-token.json', linuxOpts).ok, false)
    assert.equal(checkBotSensitiveHostPath(`${linuxWs}/../config/mcp-config.json`, linuxOpts).ok, false)
    assert.equal(checkBotCommandSensitivePaths(`cat ${linuxWs}/../config/mcp-config.json`, linuxOpts).ok, false)
    assert.equal(checkBotCommandSensitivePaths('cat /var/lib/anywhereai-chief/node/device-token.json', linuxOpts).ok, false)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('DeviceNode persists botIsolationRequired & botId across restart and rejects un-hydrated send/configure until reopened with botRuntime', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-node-bot-restart-')))
  const homeDir = join(root, 'home'); mkdirSync(homeDir, { recursive: true })
  const stateDir = join(root, 'state'); mkdirSync(stateDir, { recursive: true })
  const work = join(root, 'work'); mkdirSync(work, { recursive: true })
  const hub = await FakeHub.start()

  const makeAdapter = () => {
    const openCalls: Array<{ sessionId: string; mode?: string; engineRef?: string; hasBotRuntime: boolean; botId?: string }> = []
    let emit: ((d: SessionEventDraft) => void) | undefined
    let seq = 0
    let state: 'idle' | 'running' | 'closed' = 'idle'
    const adapter: AgentAdapter = {
      kind: 'acp',
      detect: async () => ({ found: true, signedIn: 'yes' }),
      listModels: async () => [],
      capabilities: () => ({ fork: 'none', ask: [], steer: false, queue: { supported: true, durable: false }, withdraw: true, discover: false, mcpServers: true }),
      open: async (o) => {
        openCalls.push({
          sessionId: o.sessionId,
          engineRef: o.engineRef,
          hasBotRuntime: Boolean(o.botRuntime),
          botId: o.botRuntime?.botId,
        })
        const engRef = o.engineRef ?? 'agy-conv-persist-1'
        state = 'idle'
        const sess: AdapterSession = {
          sessionId: o.sessionId,
          engineRef: () => engRef,
          whenEngineRef: async () => engRef,
          state: () => state,
          canSteer: () => false,
          activeTasks: () => 0,
          pendingRequests: () => 0,
          onEvent: (fn) => { emit = fn; return () => { emit = undefined } },
          prompt: async (id, text) => {
            state = 'running'
            emit?.({ sessionId: o.sessionId, agentPath: [], kind: 'user_message', input: text, inputId: id, evidence: 'acknowledged', receivedAt: Date.now(), source: { streamId: 'st', seq: ++seq, index: 0 } })
            emit?.({ sessionId: o.sessionId, agentPath: [], kind: 'text_delta', text: 'ok', receivedAt: Date.now(), source: { streamId: 'st', seq: ++seq, index: 0 } })
            state = 'idle'
            emit?.({ sessionId: o.sessionId, agentPath: [], kind: 'turn_ended', outcome: { kind: 'completed' }, receivedAt: Date.now(), source: { streamId: 'st', seq: ++seq, index: 0 } })
          },
          cancel: async () => { state = 'idle' },
          answer: async () => false,
          close: async () => { state = 'closed' },
        }
        return sess
      },
      dispose: async () => {},
    }
    return { adapter, openCalls }
  }

  const makeNode = (adapter: AgentAdapter) => new DeviceNode({
    hubUrl: hub.url,
    stateDir,
    locations: resolveLocations({ homeDir, userDataDir: join(root, 'ud'), args: { home: join(root, 'aa-home'), vault: join(root, 'vault'), workspace: join(root, 'ws') } }),
    homeDir,
    store: fileTokenStore(join(stateDir, 'token.json')),
    device: { name: 'Mac', platform: 'macos', os: { name: 'macOS' }, app: { name: 'anywhereai-node', version: '0.1.0' } },
    agents: [{ id: 'antigravity', adapter }],
    backoff: { baseMs: 20, capMs: 100 },
  })

  const botRuntimeParam = {
    botId: 'bot_persist_1',
    botKind: 'project' as const,
    executorEngine: 'antigravity' as const,
    botToken: 'aa_secret_token_never_on_disk',
    mcpPath: '/api/v1/mcp',
    memoryMcpPath: '/api/v1/bots/bot_persist_1/mcp',
    expectedTools: ['session_list'],
    expectedMemoryTools: ['memory_read'],
    isolated: true,
    strictMcp: true,
  }

  hub.pairCodes.add('pair-bot-restart')
  let node1: DeviceNode | undefined
  let node2: DeviceNode | undefined
  let node3: DeviceNode | undefined
  try {
    const a1 = makeAdapter()
    node1 = makeNode(a1.adapter)
    await node1.link.pair('pair-bot-restart')
    await node1.start()
    await waitFor(() => hub.hellos.length === 1, 6000, 'node1 hello')

    await hub.call('node.session.open', {
      agentId: 'antigravity',
      mode: 'new',
      cwd: work,
      writes: true,
      sessionId: 'S_BOT_PERSIST',
      botRuntime: botRuntimeParam,
    })
    assert.equal(a1.openCalls.length, 1)
    assert.equal(a1.openCalls[0]?.hasBotRuntime, true)

    // Verify persisted sessions.json stores isolation metadata and ZERO secrets
    const rawSessions = readFileSync(join(stateDir, 'sessions.json'), 'utf8')
    assert.ok(!rawSessions.includes('aa_secret_token_never_on_disk'), 'botToken MUST NEVER be persisted to sessions.json')
    const persisted = JSON.parse(rawSessions) as { sessions: Array<Record<string, unknown>> }
    const savedRec = persisted.sessions.find((x) => x['id'] === 'S_BOT_PERSIST')
    assert.equal(savedRec?.['botIsolationRequired'], true)
    assert.equal(savedRec?.['botId'], 'bot_persist_1')
    assert.equal(savedRec?.['engineRef'], 'agy-conv-persist-1')

    // Stop node1 and start a fresh node2 on the SAME stateDir (simulating Desktop/daemon restart)
    await node1.stop()
    node1 = undefined

    const a2 = makeAdapter()
    node2 = makeNode(a2.adapter)
    await node2.start()
    await waitFor(() => hub.hellos.length === 2, 6000, 'node2 hello')

    // Un-hydrated send & configure MUST fail with E_SESSION_NOT_FOUND (bot_runtime_missing) and NEVER spawn adapter without botRuntime!
    await assert.rejects(
      () => hub.call('node.session.send', {
        sessionId: 'S_BOT_PERSIST',
        inputId: '00000000-0000-4000-8000-0000000000f1',
        text: 'hello after restart',
        when: 'now',
      }),
      (e: any) => e?.code === 'E_SESSION_NOT_FOUND' && e?.details?.reason === 'bot_runtime_missing',
    )
    await assert.rejects(
      () => hub.call('node.session.configure', {
        sessionId: 'S_BOT_PERSIST',
        model: 'gemini-4-neon',
      }),
      (e: any) => e?.code === 'E_SESSION_NOT_FOUND' && e?.details?.reason === 'bot_runtime_missing',
    )
    assert.equal(a2.openCalls.length, 0, 'adapter.open MUST NOT be invoked without botRuntime for an isolated Bot session')

    // Reopening with fresh botRuntime hydrates the session and preserves engineRef for clean resume!
    await hub.call('node.session.open', {
      agentId: 'antigravity',
      mode: 'resume',
      engineRef: 'agy-conv-persist-1',
      cwd: work,
      writes: true,
      sessionId: 'S_BOT_PERSIST',
      botRuntime: { ...botRuntimeParam, botToken: 'aa_fresh_reopened_tok' },
    })
    assert.equal(a2.openCalls.length, 1)
    assert.equal(a2.openCalls[0]?.hasBotRuntime, true)
    assert.equal(a2.openCalls[0]?.botId, 'bot_persist_1')
    assert.equal(a2.openCalls[0]?.engineRef, 'agy-conv-persist-1')

    await hub.call('node.session.configure', { sessionId: a2.openCalls[0]!.sessionId, model: 'gemini-4-hydrogen', effort: 'high' })
    assert.equal(existsSync(join(stateDir, 'agent-prefs.json')), false, 'isolated Bot must not change shared CLI defaults')

    await hub.call('node.session.send', {
      sessionId: 'S_BOT_PERSIST',
      inputId: '00000000-0000-4000-8000-0000000000f2',
      text: 'hello hydrated',
      when: 'now',
    })
    await waitFor(
      () => (hub.events.get('S_BOT_PERSIST') ?? []).some((x) => x.draft.kind === 'turn_ended'),
      4000,
      'hydrated send completed',
    )

    // Legacy sessions.json entry (without botIsolationRequired, only cwd under bot-executors) also triggers the guard!
    await node2.stop()
    node2 = undefined
    writeFileSync(
      join(stateDir, 'sessions.json'),
      JSON.stringify({
        version: 1,
        sessions: [{
          id: 'S_BOT_LEGACY',
          agentId: 'antigravity',
          title: 'Legacy Bot',
          startedBy: 'you',
          writes: true,
          cwd: join(stateDir, 'bot-executors', 'bot_legacy', 'antigravity', 'workspace'),
          engineRef: 'agy-legacy-ref',
          createdAt: Date.now(),
        }],
      }),
      'utf8',
    )
    const a3 = makeAdapter()
    node3 = makeNode(a3.adapter)
    await node3.start()
    await waitFor(() => hub.hellos.length === 3, 6000, 'node3 hello')

    await assert.rejects(
      () => hub.call('node.session.send', {
        sessionId: 'S_BOT_LEGACY',
        inputId: '00000000-0000-4000-8000-0000000000f3',
        text: 'legacy unhydrated',
        when: 'now',
      }),
      (e: any) => e?.code === 'E_SESSION_NOT_FOUND' && e?.details?.reason === 'bot_runtime_missing',
    )
    assert.equal(a3.openCalls.length, 0)
  } finally {
    await node1?.stop()
    await node2?.stop()
    await node3?.stop()
    await hub.close()
    rmSync(root, { recursive: true, force: true })
  }
})

test('Bot executor permissionMode controls Codex sandbox_mode and evaluateBotToolPermission tiers while preserving sensitive-path & MCP blocks', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'aa-bot-perm-'))
  try {
    const fakeHome = join(tmp, 'host-home')
    const botWs = join(tmp, 'bot-ws')
    mkdirSync(join(fakeHome, '.ssh'), { recursive: true })
    mkdirSync(botWs, { recursive: true })

    // 1. Codex config.toml sandbox_mode tracks runtime.permissionMode (defaults to 'full' -> danger-full-access)
    for (const [mode, expectedSandbox] of [
      [undefined, 'danger-full-access'],
      ['full', 'danger-full-access'],
      ['write', 'workspace-write'],
      ['read', 'read-only'],
    ] as const) {
      const rt = materializeBotExecutorSandbox({
        dataDir: tmp,
        hubUrl: 'ws://127.0.0.1:4310/api/v1/link',
        runtime: {
          botId: `bot_perm_${mode ?? 'default'}`,
          botKind: 'chief',
          executorEngine: 'codex',
          botToken: 'aa_tok_perm',
          mcpPath: '/api/v1/mcp',
          memoryMcpPath: '/api/v1/bots/chief/mcp',
          expectedTools: ['session_list'],
          expectedMemoryTools: ['memory_read'],
          isolated: true,
          strictMcp: true,
          ...(mode ? { permissionMode: mode } : {}),
        },
        parentEnv: { PATH: '/usr/bin:/bin', HOME: fakeHome },
      })
      assert.equal(rt.permissionMode, mode ?? 'full')
      const toml = readFileSync(rt.mcpConfigPath, 'utf8')
      assert.ok(
        toml.includes(`sandbox_mode = "${expectedSandbox}"`),
        `expected sandbox_mode = "${expectedSandbox}" for permissionMode=${String(mode)}, got:\n${toml}`,
      )
    }

    const baseOpts = {
      allowedMcpServerNames: ['anywhere', 'anywhere-memory'],
      hostHomeDir: fakeHome,
      botWorkspaceDir: botWs,
      cwd: botWs,
    }

    // 2. 'full' mode auto-allows non-sensitive native tools & authorized MCP, but STILL hard-denies sensitive host paths & personal MCP
    assert.deepEqual(
      evaluateBotToolPermission('Bash', { command: 'ls -la' }, { ...baseOpts, permissionMode: 'full' }),
      { allowed: true, action: 'allow', category: 'native_tool' },
    )
    const fullSens = evaluateBotToolPermission('Read', { file_path: join(fakeHome, '.ssh', 'id_rsa') }, { ...baseOpts, permissionMode: 'full' })
    assert.equal(fullSens.allowed, false)
    assert.equal(fullSens.action, 'deny')
    assert.equal(fullSens.category, 'sensitive_path_blocked')
    const fullPersonalMcp = evaluateBotToolPermission('mcp__personal_fs__read', {}, { ...baseOpts, permissionMode: 'full' })
    assert.equal(fullPersonalMcp.allowed, false)
    assert.equal(fullPersonalMcp.action, 'deny')
    assert.equal(fullPersonalMcp.category, 'unauthorized_mcp')

    // 3. 'read' mode allows authorized MCP & read-only native tools, but denies Write/Edit/Bash
    assert.equal(
      evaluateBotToolPermission('mcp__anywhere-memory__memory_write', {}, { ...baseOpts, permissionMode: 'read' }).action,
      'allow',
    )
    assert.equal(
      evaluateBotToolPermission('Read', { file_path: join(botWs, 'notes.md') }, { ...baseOpts, permissionMode: 'read' }).action,
      'allow',
    )
    const readWriteBlock = evaluateBotToolPermission('Write', { file_path: join(botWs, 'notes.md') }, { ...baseOpts, permissionMode: 'read' })
    assert.equal(readWriteBlock.allowed, false)
    assert.equal(readWriteBlock.action, 'deny')
    assert.equal(readWriteBlock.category, 'permission_mode_blocked')
    const readBashBlock = evaluateBotToolPermission('Bash', { command: 'echo hi' }, { ...baseOpts, permissionMode: 'read' })
    assert.equal(readBashBlock.allowed, false)
    assert.equal(readBashBlock.action, 'deny')
    assert.equal(readBashBlock.category, 'permission_mode_blocked')

    // 4. 'write' mode allows read-only & in-workspace Write, asks on Bash & out-of-workspace Write, and STILL hard-denies sensitive host paths
    assert.equal(
      evaluateBotToolPermission('Read', { file_path: join(botWs, 'a.txt') }, { ...baseOpts, permissionMode: 'write' }).action,
      'allow',
    )
    assert.equal(
      evaluateBotToolPermission('Write', { file_path: join(botWs, 'a.txt') }, { ...baseOpts, permissionMode: 'write' }).action,
      'allow',
    )
    assert.equal(
      evaluateBotToolPermission('Write', { file_path: join(tmp, 'outside.txt') }, { ...baseOpts, permissionMode: 'write' }).action,
      'ask',
    )
    assert.equal(
      evaluateBotToolPermission('Bash', { command: 'npm test' }, { ...baseOpts, permissionMode: 'write' }).action,
      'ask',
    )
    assert.equal(
      evaluateBotToolPermission('Write', { file_path: join(fakeHome, '.ssh', 'authorized_keys') }, { ...baseOpts, permissionMode: 'write' }).action,
      'deny',
    )

    // 5. Engine-native permissionModeId semantics:
    //  - Claude `default` asks on BOTH in-workspace Write and Bash (unlike `acceptEdits` which auto-allows in-workspace Write)
    assert.equal(
      evaluateBotToolPermission('Write', { file_path: join(botWs, 'a.txt') }, { ...baseOpts, engine: 'claude', permissionMode: 'write', permissionModeId: 'default' }).action,
      'ask',
    )
    assert.equal(
      evaluateBotToolPermission('Write', { file_path: join(botWs, 'a.txt') }, { ...baseOpts, engine: 'claude', permissionMode: 'write', permissionModeId: 'acceptEdits' }).action,
      'allow',
    )
    assert.equal(
      evaluateBotToolPermission('Bash', { command: 'echo hi' }, { ...baseOpts, engine: 'claude', permissionMode: 'write', permissionModeId: 'dontAsk' }).action,
      'deny',
    )
    assert.equal(
      evaluateBotToolPermission('Write', { file_path: join(botWs, 'a.txt') }, { ...baseOpts, engine: 'claude', permissionMode: 'read', permissionModeId: 'plan' }).action,
      'deny',
    )
    //  - Antigravity `auto` asks on escalated requests (wire `auto` already ran safe ones), `accept-edits` allows workspace edits, `default` asks on edits, `turbo` allows all non-sensitive
    assert.equal(
      evaluateBotToolPermission('write_to_file', { TargetFile: join(botWs, 'a.txt') }, { ...baseOpts, engine: 'antigravity', permissionMode: 'write', permissionModeId: 'auto', acpToolKind: 'edit' }).action,
      'ask',
    )
    assert.equal(
      evaluateBotToolPermission('write_to_file', { TargetFile: join(botWs, 'a.txt') }, { ...baseOpts, engine: 'antigravity', permissionMode: 'write', permissionModeId: 'accept-edits', acpToolKind: 'edit' }).action,
      'allow',
    )
    assert.equal(
      evaluateBotToolPermission('write_to_file', { TargetFile: join(botWs, 'a.txt') }, { ...baseOpts, engine: 'antigravity', permissionMode: 'write', permissionModeId: 'default', acpToolKind: 'edit' }).action,
      'ask',
    )
    assert.equal(
      evaluateBotToolPermission('run_command', { CommandLine: 'npm test' }, { ...baseOpts, engine: 'antigravity', permissionMode: 'full', permissionModeId: 'turbo', acpToolKind: 'execute' }).action,
      'allow',
    )
    //  - Sensitive host paths STILL hard-denied even under native `turbo` / `bypassPermissions`
    assert.equal(
      evaluateBotToolPermission('Read', { file_path: join(fakeHome, '.ssh', 'id_rsa') }, { ...baseOpts, engine: 'claude', permissionMode: 'full', permissionModeId: 'bypassPermissions' }).action,
      'deny',
    )
    assert.equal(
      evaluateBotToolPermission('read_file', { Path: join(fakeHome, '.ssh', 'id_rsa') }, { ...baseOpts, engine: 'antigravity', permissionMode: 'full', permissionModeId: 'turbo' }).action,
      'deny',
    )
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('Claude SDK & CLI Bot sessions retain full/write/read permissionMode despite wire default, keep AskUserQuestion interactive, and Codex Bot recycles host on permissionMode switch', async () => {
  const { ClaudeSdkSession } = await import('../src/adapters/claude-sdk.ts')
  const tmp = mkdtempSync(join(tmpdir(), 'aa-bot-engines-perm-'))
  try {
    const fakeHome = join(tmp, 'host-home')
    const projectDir = join(tmp, 'proj')
    mkdirSync(join(fakeHome, '.ssh'), { recursive: true })
    mkdirSync(projectDir, { recursive: true })

    // 1. Claude SDK Bot: wire permissionMode is 'default' AND system/init + initializationResult report 'default',
    // yet logical Bot permissionMode ('full' / 'write' / 'read') MUST NOT be clobbered to 'write'!
    for (const tier of ['full', 'write', 'read'] as const) {
      const rt = materializeBotExecutorSandbox({
        dataDir: join(tmp, 'data'),
        hubUrl: 'http://127.0.0.1:4310',
        cwd: projectDir,
        runtime: {
          botId: `bot_sdk_${tier}`,
          botKind: 'chief',
          executorEngine: 'claude',
          botToken: 'aa_sdk_tok',
          mcpPath: '/api/v1/mcp',
          memoryMcpPath: `/api/v1/bots/bot_sdk_${tier}/mcp`,
          expectedTools: ['session_list'],
          expectedMemoryTools: ['memory_read'],
          isolated: true,
          strictMcp: true,
          permissionMode: tier,
          providerAuth: { apiKey: 'sk-ant-test' },
        },
        parentEnv: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: fakeHome },
      })

      let capturedWirePerm: string | undefined
      let capturedCanUseTool: ((tool: string, input: Record<string, unknown>, ctx: any) => Promise<any>) | undefined
      let pushStreamMsg: ((m: any) => void) | undefined
      let endStream: (() => void) | undefined
      const queryImpl = (({ options }: any) => {
        capturedWirePerm = options.permissionMode
        capturedCanUseTool = options.canUseTool
        const queue: any[] = []
        let waiter: (() => void) | undefined
        let done = false
        pushStreamMsg = (m) => { queue.push(m); waiter?.(); waiter = undefined }
        endStream = () => { done = true; waiter?.(); waiter = undefined }
        const gen: any = {
          [Symbol.asyncIterator]() { return this },
          async next() {
            while (queue.length === 0 && !done) {
              await new Promise<void>((r) => { waiter = r })
            }
            if (queue.length > 0) return { value: queue.shift(), done: false }
            return { value: undefined, done: true }
          },
          async initializationResult() { return { current_permission_mode: 'default', commands: [] } },
          async supportedCommands() { return [] },
          close() { endStream?.() },
        }
        return gen
      }) as any

      const sess = new ClaudeSdkSession(
        `s-sdk-${tier}`,
        { spec: { command: process.execPath, args: [] }, idleReclaimMs: 0, queryImpl },
      )
      const evs: SessionEventDraft[] = []
      sess.onEvent((e) => evs.push(e))
      await sess.start({ sessionId: `s-sdk-${tier}`, cwd: projectDir, botRuntime: rt })
      assert.equal(capturedWirePerm, 'default', 'Claude SDK Bot must keep wire permissionMode=default so canUseTool runs')

      // Simulate real Claude Code emitting system/init & system/status with wire permissionMode: 'default'
      pushStreamMsg!({ type: 'system', subtype: 'init', session_id: `eng-${tier}`, permissionMode: 'default', tools: ['Read', 'Write', 'Bash'] })
      pushStreamMsg!({ type: 'system', subtype: 'status', permissionMode: 'default' })
      await new Promise((r) => setTimeout(r, 40))
      assert.equal(
        evs.some((e) => e.kind === 'mode_changed' && (e as any).permissionMode === 'write' && tier !== 'write'),
        false,
        `system/init wire default must NEVER overwrite Claude SDK Bot tier=${tier} to write`,
      )

      const ac = new AbortController()
      const ctxBase = { signal: ac.signal, toolUseID: 'tu-1' }

      // Sensitive host path ALWAYS denied in every tier
      const sensRes = await capturedCanUseTool!('Read', { file_path: join(fakeHome, '.ssh', 'id_rsa') }, ctxBase)
      assert.equal(sensRes.behavior, 'deny')

      // Authorized MCP ALWAYS allowed in every tier
      const mcpRes = await capturedCanUseTool!('mcp__anywhere__session_list', {}, ctxBase)
      assert.equal(mcpRes.behavior, 'allow')

      // Native Bash obeys configured Bot tier ('full' -> allow, 'read' -> deny, 'write' -> ask app_request)
      if (tier === 'full') {
        const bashRes = await capturedCanUseTool!('Bash', { command: 'ls -la' }, ctxBase)
        assert.equal(bashRes.behavior, 'allow', 'Claude SDK Bot in full mode must auto-allow non-sensitive Bash after wire default init')
      } else if (tier === 'read') {
        const bashRes = await capturedCanUseTool!('Bash', { command: 'ls -la' }, ctxBase)
        assert.equal(bashRes.behavior, 'deny', 'Claude SDK Bot in read mode must deny Bash after wire default init')
      } else {
        const writeInWs = await capturedCanUseTool!('Write', { file_path: join(projectDir, 'a.txt') }, ctxBase)
        assert.equal(writeInWs.behavior, 'allow', 'Claude SDK Bot in write mode auto-allows in-workspace Write')
        const bashPromise = capturedCanUseTool!('Bash', { command: 'echo hi' }, { signal: ac.signal, toolUseID: 'tu-bash-ask' })
        await waitFor(() => evs.some((e) => e.kind === 'app_request' && (e as any).requestKind === 'approval'), 2_000, 'write mode bash approval card')
        const req = evs.find((e) => e.kind === 'app_request' && (e as any).requestKind === 'approval') as any
        await sess.answer(req.requestId, { decision: 'allow_once' })
        const bashRes = await bashPromise
        assert.equal(bashRes.behavior, 'allow')
      }

      // AskUserQuestion stays interactive even in 'full' mode (never auto-approved with empty answers)
      if (tier === 'full') {
        const askPromise = capturedCanUseTool!(
          'AskUserQuestion',
          { questions: [{ question: 'Proceed?', header: 'Confirm', options: [{ label: 'Yes', description: 'go' }, { label: 'No', description: 'stop' }], multiSelect: false }] },
          { signal: ac.signal, toolUseID: 'tu-ask' },
        )
        await waitFor(() => evs.some((e) => e.kind === 'app_request' && (e as any).requestKind === 'question'), 2_000, 'AskUserQuestion card in full mode')
        const qReq = evs.find((e) => e.kind === 'app_request' && (e as any).requestKind === 'question') as any
        await sess.answer(qReq.requestId, { decision: 'allow_once', answers: { [qReq.questions[0].id]: 'Yes' } })
        const askRes = await askPromise
        assert.equal(askRes.behavior, 'allow')
        assert.deepEqual(askRes.updatedInput?.answers, { 'Proceed?': 'Yes' })
      }

      await sess.close()
    }

    // 2. Codex Bot: permissionMode is part of CodexHost hostKey (recycling host on switch) and configure() finds botHosts
    const startsLog = join(tmp, 'codex-starts.jsonl')
    const codexScript = join(tmp, 'fake-codex-perm.mjs')
    writeFileSync(codexScript, `
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
const write = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
let seq = 0
rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') { write({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'fake-codex' } }); return }
  if (msg.method === 'thread/start') {
    appendFileSync(${JSON.stringify(startsLog)}, JSON.stringify({ pid: process.pid, sandbox: msg.params?.sandbox, approvalPolicy: msg.params?.approvalPolicy }) + '\\n')
    write({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr_p_' + (++seq) } } })
    return
  }
  if (msg.method === 'thread/settings/update') {
    appendFileSync(${JSON.stringify(startsLog)}, JSON.stringify({ update: msg.params }) + '\\n')
    write({ jsonrpc: '2.0', id: msg.id, result: {} })
    return
  }
  if (msg.id !== undefined) write({ jsonrpc: '2.0', id: msg.id, result: {} })
})
`)
    const codexAdapter = createCodexAdapter({ command: process.execPath, args: [codexScript] })
    try {
      const makeCodexRt = (permissionMode: 'full' | 'read') => materializeBotExecutorSandbox({
        dataDir: join(tmp, 'data-codex'),
        hubUrl: 'http://127.0.0.1:4310',
        cwd: projectDir,
        runtime: {
          botId: 'bot_codex_perm_switch',
          botKind: 'chief',
          executorEngine: 'codex',
          botToken: 'aa_codex_tok',
          mcpPath: '/api/v1/mcp',
          memoryMcpPath: '/api/v1/bots/bot_codex_perm_switch/mcp',
          expectedTools: ['session_list'],
          expectedMemoryTools: ['memory_read'],
          isolated: true,
          strictMcp: true,
          permissionMode,
          providerAuth: { apiKey: 'sk-openai-test' },
        },
        parentEnv: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: fakeHome },
      })

      const sFull = await codexAdapter.open({ sessionId: 's-codex-p1', cwd: projectDir, botRuntime: makeCodexRt('full') })
      const cfgModel = await codexAdapter.configure!({ sessionId: 's-codex-p1', model: 'gpt-5.4' }) as any
      assert.equal(cfgModel?.hotSwitched, true, 'Codex configure() must locate Bot sessions inside botHosts')
      await sFull.close()

      const sRead = await codexAdapter.open({ sessionId: 's-codex-p2', cwd: projectDir, botRuntime: makeCodexRt('read') })
      await sRead.close()

      const records = readFileSync(startsLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
      const starts = records.filter((r: any) => r.sandbox)
      assert.equal(starts.length, 2)
      assert.equal(starts[0].sandbox, 'danger-full-access')
      assert.equal(starts[0].approvalPolicy, 'on-request')
      assert.equal(starts[1].sandbox, 'read-only')
      assert.equal(starts[1].approvalPolicy, 'on-request')
      assert.notEqual(starts[0].pid, starts[1].pid, 'Codex Bot hostKey must recycle app-server when permissionMode changes so rewritten config.toml takes effect')
    } finally {
      await codexAdapter.dispose()
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test('DeviceNode skips redundant second MCP HTTP probe when inspectCapabilities sets liveMcpProbed=true', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-node-live-probed-')))
  const homeDir = join(root, 'home'); mkdirSync(homeDir, { recursive: true })
  const stateDir = join(root, 'state'); mkdirSync(stateDir, { recursive: true })
  const projectDir = join(root, 'proj'); mkdirSync(projectDir, { recursive: true })
  const hub = await FakeHub.start()
  const originalFetch = globalThis.fetch
  let extraFetchCalls = 0
  globalThis.fetch = (async () => {
    extraFetchCalls++
    throw new Error('redundant probeLiveMcpServerTools should not be called when liveMcpProbed=true')
  }) as unknown as typeof fetch

  let emit: ((d: SessionEventDraft) => void) | undefined
  let seq = 0
  const sid = 'S_ACP_NO_DOUBLE_PROBE'
  let state: 'idle' | 'running' | 'closed' = 'idle'
  const session: AdapterSession = {
    sessionId: sid,
    engineRef: () => 'eng-acp-nodup',
    whenEngineRef: () => Promise.resolve('eng-acp-nodup'),
    state: () => state,
    canSteer: () => false,
    activeTasks: () => 0,
    pendingRequests: () => 0,
    onEvent: (fn) => { emit = fn; return () => { emit = undefined } },
    inspectCapabilities: async () => ({
      isolated: true,
      liveVerified: true,
      liveMcpProbed: true,
      mountedTools: ['session_list'],
      mountedMemoryTools: ['memory_read'],
      mcpServerStatuses: [
        { name: 'anywhere', status: 'connected', toolCount: 1 },
        { name: 'anywhere-memory', status: 'connected', toolCount: 1 },
      ],
    }),
    prompt: async (id, text) => {
      state = 'running'
      emit?.({ sessionId: sid, agentPath: [], kind: 'user_message', input: text, inputId: id, evidence: 'acknowledged', receivedAt: Date.now(), source: { streamId: 'st', seq: ++seq, index: 0 } })
      emit?.({ sessionId: sid, agentPath: [], kind: 'text_delta', text: 'ok', receivedAt: Date.now(), source: { streamId: 'st', seq: ++seq, index: 0 } })
      state = 'idle'
      emit?.({ sessionId: sid, agentPath: [], kind: 'turn_ended', outcome: { kind: 'completed' }, receivedAt: Date.now(), source: { streamId: 'st', seq: ++seq, index: 0 } })
    },
    cancel: async () => { state = 'idle' },
    answer: async () => false,
    close: async () => { state = 'closed' },
  }
  const adapter: AgentAdapter = {
    kind: 'acp:antigravity',
    detect: async () => ({ found: true, signedIn: 'yes' }),
    listModels: async () => [],
    capabilities: () => ({
      fork: 'none',
      ask: [],
      steer: false,
      queue: { supported: true, durable: false },
      withdraw: false,
      discover: false,
      transport: 'acp',
      mcpServers: true,
    }),
    open: async () => session,
    dispose: async () => {},
  }

  const node = new DeviceNode({
    hubUrl: hub.url,
    homeDir,
    stateDir,
    locations: resolveLocations({ homeDir, userDataDir: join(root, 'shell'), args: { home: join(root, 'data'), vault: join(root, 'vault'), workspace: projectDir } }),
    store: fileTokenStore(join(stateDir, 'token')),
    device: { name: 'mac-nodup', platform: 'macos', os: { name: 'darwin' }, app: { name: 'AnywhereAI', version: '0.1.5' } },
    agents: [{ id: 'antigravity', name: 'Antigravity', adapter }],
  })
  try {
    hub.pairCodes.add('nodup-pair')
    await node.link.pair('nodup-pair')
    await node.start()
    await waitFor(() => node.link.state() === 'online', 3_000, 'node online')
    await hub.call('node.session.open', {
      sessionId: sid,
      agentId: 'antigravity',
      mode: 'new',
      writes: true,
      cwd: projectDir,
      botRuntime: {
        botId: 'bot_acp_nodup',
        botKind: 'project',
        executorEngine: 'antigravity',
        botToken: 'aa_tok_nodup',
        mcpPath: '/api/v1/mcp',
        memoryMcpPath: '/api/v1/bots/bot_acp_nodup/mcp',
        expectedTools: ['session_list'],
        expectedMemoryTools: ['memory_read'],
        isolated: true,
        strictMcp: true,
        permissionMode: 'full',
      },
    })
    const res = await hub.call('node.session.send', {
      sessionId: sid,
      inputId: '00000000-0000-4000-8000-0000000000f1',
      text: 'ping',
      when: 'now',
      contextEnvelope: {
        botId: 'bot_acp_nodup',
        receiptId: 'rcpt-1',
        contractHash: 'h1',
        bundleHash: 'b1',
        sections: [{ kind: 'contract', sourceKind: 'anywhere-contract', text: 'contract' }],
        expectedTools: ['session_list'],
        expectedMemoryTools: ['memory_read'],
      },
    }) as { landed?: string; injectionAck?: { mountedTools?: string[]; mountedMemoryTools?: string[] } }
    assert.equal(res.landed, 'prompt')
    assert.equal(extraFetchCalls, 0, 'DeviceNode must not duplicate HTTP MCP probe when inspectCapabilities already probed live')
    assert.deepEqual(res.injectionAck?.mountedTools, ['session_list'])
    assert.deepEqual(res.injectionAck?.mountedMemoryTools, ['memory_read'])
  } finally {
    globalThis.fetch = originalFetch
    await node.stop().catch(() => undefined)
    await hub.close().catch(() => undefined)
    rmSync(root, { recursive: true, force: true })
  }
})

test('Bug 1 & Bug 3: headless monitor/reporter bot permissions never hang on ask, DeviceNode allows worker:true with botRuntime, and send awaits in-flight open token update', async () => {
  const stepTimeout = <T,>(p: Promise<T>, label: string, ms = 2500): Promise<T> =>
    Promise.race([
      p,
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`step timeout: ${label}`)), ms).unref()),
    ])
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'aa-bot-worker-')))
  const homeDir = join(root, 'home')
  const stateDir = join(root, 'state')
  const workspaceDir = join(root, 'bot-ws')
  mkdirSync(homeDir, { recursive: true })
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(workspaceDir, { recursive: true })

  // 1) Headless monitor & reporter tool permission policy: allow MCP tools, strictly DENY (never ask) shell/writes/questions/out-of-sandbox reads
  for (const botKind of ['monitor', 'reporter'] as const) {
    const opts = {
      botKind,
      allowedMcpServerNames: ['anywhere', 'anywhere-memory'],
      permissionMode: botKind === 'monitor' ? ('read' as const) : ('write' as const),
      workspaceDir,
      sandboxHome: workspaceDir,
      hostHome: homeDir,
      stateDir,
    }
    assert.equal(evaluateBotToolPermission('mcp__anywhere__source_window_get', {}, opts).action, 'allow')
    assert.equal(evaluateBotToolPermission('mcp__anywhere-memory__doc_read', {}, opts).action, 'allow')
    assert.equal(evaluateBotToolPermission('Bash', { command: 'ls' }, opts).action, 'deny')
    assert.equal(evaluateBotToolPermission('AskUserQuestion', { question: 'confirm?' }, opts).action, 'deny')
    assert.equal(evaluateBotToolPermission('Write', { file_path: join(workspaceDir, 'out.md') }, opts).action, 'deny')
    assert.equal(evaluateBotToolPermission('Read', { file_path: join(homeDir, 'secret.txt') }, opts).action, 'deny')
  }

  // 2) DeviceNode accepts worker:true when botRuntime is present, rejects worker:true without botRuntime,
  //    and serializes node.session.send behind an in-flight node.session.open token rotation.
  const hub = await FakeHub.start()
  const sid = 'ses_worker_cli_1'
  let openDelayResolve: (() => void) | null = null
  let openCount = 0
  let probedTokenSeen = ''
  const originalFetch = globalThis.fetch

  let emit: ((e: SessionEventDraft) => void) | undefined
  let seq = 0
  let state: 'idle' | 'running' | 'closed' = 'idle'
  const session: AdapterSession = {
    sessionId: sid,
    engineRef: () => 'eng-worker-cli',
    whenEngineRef: () => Promise.resolve('eng-worker-cli'),
    state: () => state,
    canSteer: () => false,
    activeTasks: () => 0,
    pendingRequests: () => 0,
    onEvent: (fn) => { emit = fn; return () => { emit = undefined } },
    inspectCapabilities: async () => ({
      isolated: true,
      liveVerified: true,
      liveMcpProbed: false,
      mountedTools: ['source_window_get'],
      mountedMemoryTools: ['doc_read'],
      mcpServerStatuses: [
        { name: 'anywhere', status: 'connected', toolCount: 1 },
        { name: 'anywhere-memory', status: 'connected', toolCount: 1 },
      ],
    }),
    prompt: async (id, text) => {
      state = 'running'
      emit?.({ sessionId: sid, agentPath: [], kind: 'user_message', input: text, inputId: id, evidence: 'acknowledged', receivedAt: Date.now(), source: { streamId: 'st', seq: ++seq, index: 0 } })
      emit?.({ sessionId: sid, agentPath: [], kind: 'text_delta', text: 'done', receivedAt: Date.now(), source: { streamId: 'st', seq: ++seq, index: 0 } })
      state = 'idle'
      emit?.({ sessionId: sid, agentPath: [], kind: 'turn_ended', outcome: { kind: 'completed' }, receivedAt: Date.now(), source: { streamId: 'st', seq: ++seq, index: 0 } })
    },
    cancel: async () => { state = 'idle' },
    answer: async () => false,
    close: async () => { state = 'closed' },
  }
  const adapter: AgentAdapter = {
    kind: 'claude',
    detect: async () => ({ found: true, signedIn: 'yes' }),
    listModels: async () => [],
    capabilities: () => ({
      fork: 'none',
      ask: [],
      steer: false,
      queue: { supported: true, durable: false },
      withdraw: false,
      discover: false,
      mcpServers: true,
    }),
    open: async () => {
      openCount++
      if (openCount === 2) {
        await new Promise<void>((r) => { openDelayResolve = r })
      }
      state = 'idle'
      return session
    },
    dispose: async () => {},
  }

  const node = new DeviceNode({
    hubUrl: hub.url,
    homeDir,
    stateDir,
    locations: resolveLocations({ homeDir, userDataDir: join(root, 'shell'), args: { home: join(root, 'data'), vault: join(root, 'vault'), workspace: workspaceDir } }),
    store: fileTokenStore(join(stateDir, 'token')),
    device: { name: 'mac-worker', platform: 'macos', os: { name: 'darwin' }, app: { name: 'AnywhereAI', version: '0.1.6' } },
    agents: [{ id: 'claude', name: 'Claude Code', adapter }],
  })
  try {
    hub.pairCodes.add('worker-pair')
    await stepTimeout(node.link.pair('worker-pair'), 'pair')
    await stepTimeout(node.start(), 'node.start')
    await waitFor(() => node.link.state() === 'online', 3_000, 'node online')

    // worker:true WITHOUT botRuntime must still be rejected on non-DSH CLI agent
    let badWorkerErr: any
    try {
      await stepTimeout(
        hub.call('node.session.open', {
          sessionId: 'ses_bad_worker',
          agentId: 'claude',
          mode: 'new',
          writes: false,
          worker: true,
          cwd: workspaceDir,
        }),
        'reject worker without botRuntime',
      )
    } catch (e) {
      badWorkerErr = e
    }
    assert.ok(badWorkerErr, 'expected worker:true without botRuntime to be rejected')
    assert.match(String(badWorkerErr?.message ?? badWorkerErr), /worker sessions are only available to a server-bot agent/i)

    // Mock MCP HTTP probe AFTER pairing & WS online so pairing uses real FakeHub HTTP
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const hdrs = (init?.headers ?? {}) as Record<string, string>
      const auth = hdrs['Authorization'] ?? hdrs['authorization'] ?? ''
      probedTokenSeen = auth
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [{ name: 'source_window_get' }, { name: 'doc_read' }] } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as typeof fetch

    // worker:true WITH botRuntime succeeds on CLI agent
    await stepTimeout(hub.call('node.session.open', {
      sessionId: sid,
      agentId: 'claude',
      mode: 'new',
      writes: false,
      worker: true,
      cwd: workspaceDir,
      botRuntime: {
        botId: 'ag_monitor',
        botKind: 'monitor',
        executorEngine: 'claude',
        botToken: 'aa_tok_old',
        mcpPath: '/api/v1/mcp',
        memoryMcpPath: '/api/v1/bots/ag_monitor/mcp',
        expectedTools: ['source_window_get'],
        expectedMemoryTools: ['doc_read'],
        isolated: true,
        strictMcp: true,
        permissionMode: 'read',
      },
    }), 'first worker open')

    // Fire a concurrent re-open rotating botToken to `aa_tok_rotated` and an immediate send;
    // send MUST wait for the in-flight open so pre-turn MCP probe uses `aa_tok_rotated`!
    const reopenPromise = hub.call('node.session.open', {
      sessionId: sid,
      agentId: 'claude',
      mode: 'new',
      writes: false,
      worker: true,
      cwd: workspaceDir,
      botRuntime: {
        botId: 'ag_monitor',
        botKind: 'monitor',
        executorEngine: 'claude',
        botToken: 'aa_tok_rotated',
        mcpPath: '/api/v1/mcp',
        memoryMcpPath: '/api/v1/bots/ag_monitor/mcp',
        expectedTools: ['source_window_get'],
        expectedMemoryTools: ['doc_read'],
        isolated: true,
        strictMcp: true,
        permissionMode: 'read',
      },
    })
    await waitFor(() => openDelayResolve !== null, 2_000, 'second open started')
    const sendPromise = hub.call('node.session.send', {
      sessionId: sid,
      inputId: '00000000-0000-4000-8000-0000000000f2',
      text: 'extract window',
      when: 'now',
      contextEnvelope: {
        botId: 'ag_monitor',
        receiptId: 'rcpt-mon-1',
        contractHash: 'h1',
        bundleHash: 'b1',
        sections: [{ kind: 'contract', sourceKind: 'anywhere-contract', text: 'contract' }],
        expectedTools: ['source_window_get'],
        expectedMemoryTools: ['doc_read'],
      },
    })
    // Release open after brief tick — send must have waited and probed with `aa_tok_rotated`
    await new Promise((r) => setTimeout(r, 40))
    assert.equal(probedTokenSeen, '', 'send must wait for in-flight open before probing MCP')
    openDelayResolve!()
    await stepTimeout(reopenPromise, 'reopenPromise')
    await stepTimeout(sendPromise, 'sendPromise')
    assert.equal(probedTokenSeen, 'Bearer aa_tok_rotated', 'MCP probe must use rotated token from awaited open')
  } finally {
    globalThis.fetch = originalFetch
    await node.stop().catch(() => undefined)
    await hub.close().catch(() => undefined)
    rmSync(root, { recursive: true, force: true })
  }
})
