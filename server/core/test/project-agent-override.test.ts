import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeEnv, nodeHello, TestDevice, type Env } from './helpers.ts'

async function pairChiefToken(env: Env): Promise<string> {
  const code = await env.auth.createPairingCode({ kind: 'admin' }, { role: 'client', agent: true })
  const r = await env.auth.pair(
    {
      protocolVersions: ['1.0'],
      pairingCode: code.pairingCode,
      device: { id: 'chief-host-' + Math.random().toString(36).slice(2, 6), name: 'chief', platform: 'linux', os: { name: 'linux' }, app: { name: 'test', version: '0' } },
      client: { kind: 'node', version: '0' },
    },
    '127.0.0.1',
  )
  return r.deviceToken
}

const agyDecl = () => ({
  ...(nodeHello().agents[0] as any),
  id: 'acp-antigravity',
  kind: 'cli',
  name: 'Antigravity',
  engine: { runtime: 'acp', model: 'gemini-3-pro' },
})

const claudeDecl = () => ({
  ...(nodeHello().agents[0] as any),
  id: 'claude',
  kind: 'cli',
  name: 'Claude Code',
  engine: { runtime: 'claude', model: 'claude-sonnet-4-6' },
})

const codexDecl = () => ({
  ...(nodeHello().agents[0] as any),
  id: 'codex',
  kind: 'cli',
  name: 'Codex',
  engine: { runtime: 'codex', model: 'gpt-5.4' },
})

const superDecl = () => ({
  ...(nodeHello().agents[0] as any),
  id: 'chief',
  kind: 'super',
  name: 'Anywhere',
})

const botDecl = (id: string, name: string) => ({
  ...(nodeHello().agents[0] as any),
  id,
  kind: 'server-bot',
  name,
  engine: { runtime: 'dsh', model: 'deepseek-chat' },
})

function wireDevice(device: TestDevice) {
  const opens: any[] = []
  const sends: any[] = []
  const sessions = new Map<string, Record<string, unknown>>()

  device.handlers.set('node.lease.acquire', (p: any) => ({
    lease: { leaseId: 'lease_' + p.sessionId, deviceId: 'dev', cwd: p.cwd, sessionId: p.sessionId, acquiredAt: Date.now() },
  }))
  device.handlers.set('node.lease.release', () => ({ released: true }))
  device.handlers.set('node.session.open', (p: any) => {
    opens.push(p)
    const meta = {
      id: p.sessionId,
      agentId: p.agentId,
      title: p.title ?? '',
      state: 'idle',
      startedBy: p.startedBy ?? 'you',
      writes: p.writes,
      ...(p.cwd ? { cwd: p.cwd } : {}),
      ...(p.permissionMode ? { permissionMode: p.permissionMode } : {}),
      ...(p.modeId ? { modeId: p.modeId } : {}),
      ...(p.model ? { model: p.model } : {}),
      ...(p.effort ? { effort: p.effort } : {}),
    }
    sessions.set(p.sessionId, meta)
    return { session: meta }
  })
  device.handlers.set('node.session.list', (p: any) => ({
    sessions: [...sessions.values()].filter((s) => s['agentId'] === p.agentId),
  }))
  device.handlers.set('node.session.send', (p: any) => {
    sends.push(p)
    return { sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false }
  })
  device.handlers.set('node.agent.catalog', (p: any) => {
    if (p.agentId === 'acp-antigravity') {
      return {
        agentId: 'acp-antigravity',
        models: [
          { id: 'gemini-3-pro', name: 'Gemini 3 Pro', efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }], defaultEffort: 'high' },
          { id: 'gemini-3-flash', name: 'Gemini 3 Flash', efforts: [{ id: 'low' }, { id: 'medium' }], defaultEffort: 'medium' },
        ],
        model: 'gemini-3-pro',
        effort: 'high',
        canSwitch: true,
        source: 'runtime',
      }
    }
    if (p.agentId === 'codex') {
      return {
        agentId: 'codex',
        models: [
          { id: 'gpt-5.4', name: 'GPT-5.4', efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }], defaultEffort: 'medium' },
          { id: 'gpt-5.4-mini', name: 'GPT-5.4 Mini', efforts: [{ id: 'low' }, { id: 'medium' }], defaultEffort: 'low' },
        ],
        model: 'gpt-5.4',
        effort: 'medium',
        canSwitch: true,
        source: 'runtime',
      }
    }
    return {
      agentId: p.agentId,
      models: [
        { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }], defaultEffort: 'medium' },
        { id: 'claude-opus-4-6', name: 'Claude Opus 4.6', efforts: [{ id: 'medium' }, { id: 'high' }], defaultEffort: 'high' },
      ],
      model: 'claude-sonnet-4-6',
      effort: 'medium',
      canSwitch: true,
      source: 'runtime',
    }
  })
  device.handlers.set('node.bot.create', (p: any) => ({ agent: botDecl('bot_ovr_1', p.name) }))
  device.handlers.set('node.bot.delete', () => ({ deleted: true }))
  return { opens, sends, sessions }
}

async function mcpCall(env: Env, token: string, name: string, args: Record<string, unknown> = {}) {
  const res = await env.http('POST', '/api/v1/mcp', {
    token,
    body: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } },
  })
  assert.equal(res.status, 200, JSON.stringify(res.body))
  const text = res.body?.result?.content?.[0]?.text
  assert.ok(typeof text === 'string', JSON.stringify(res.body))
  return JSON.parse(text) as Record<string, any>
}

describe('Project default agent override across REST, MCP tools, and proposals', () => {
  test('POST /api/v1/sessions honors explicit non-default agent without leaking default params, mutating project defaults, or corrupting standalone preferences', async () => {
    const vaultDir = mkdtempSync(join(tmpdir(), 'aa-proj-agent-override-'))
    const env = await makeEnv({ AA_VAULT: vaultDir })
    let dev: TestDevice | undefined
    try {
      const pair = await env.pairDevice('dev-workstation')
      dev = new TestDevice(env, pair.token, 'dev-workstation')
      dev.agents = [agyDecl(), claudeDecl(), codexDecl(), superDecl()]
      const { opens } = wireDevice(dev)
      await dev.connect()

      // Seed standalone preferences for Codex (write / workspace-write / gpt-5.4-mini / low)
      const prefRes = await env.http('PATCH', `/api/v1/agents/codex/preferences?deviceId=${pair.deviceId}`, {
        body: { permissionMode: 'write', modeId: 'workspace-write', model: 'gpt-5.4-mini', effort: 'low' },
      })
      assert.equal(prefRes.status, 200, JSON.stringify(prefRes.body))

      // Create project with pinned defaultAgentId = acp-antigravity + full/turbo/gemini-3-pro/high
      const createRes = await env.http('POST', '/api/v1/projects', {
        body: {
          deviceId: pair.deviceId,
          rootPath: '/work/override-repo',
          name: 'OverrideRepo',
          defaultAgentId: 'acp-antigravity',
          defaultPermission: 'full',
          defaultModeId: 'turbo',
          defaultModel: 'gemini-3-pro',
          defaultEffort: 'high',
          enableBot: false,
          docMode: 'none',
        },
      })
      assert.equal(createRes.status, 201, JSON.stringify(createRes.body))
      const prj = createRes.body.project

      // 1. Omitting agentId falls back to project default agent & default config
      const defRes = await env.http('POST', '/api/v1/sessions', {
        body: { projectId: prj.id, mode: 'new' },
      })
      assert.equal(defRes.status, 201, JSON.stringify(defRes.body))
      assert.equal(defRes.body.session.agentId, 'acp-antigravity')
      assert.equal(opens.at(-1).agentId, 'acp-antigravity')
      assert.equal(opens.at(-1).permissionMode, 'full')
      assert.equal(opens.at(-1).modeId, 'turbo')
      assert.equal(opens.at(-1).model, 'gemini-3-pro')
      assert.equal(opens.at(-1).effort, 'high')

      // 2. Explicit non-default agentId ('codex') opens Codex with its own prefs, NOT Antigravity's model/effort/turbo
      const codexRes = await env.http('POST', '/api/v1/sessions', {
        body: { projectId: prj.id, agentId: 'codex', mode: 'new' },
      })
      assert.equal(codexRes.status, 201, JSON.stringify(codexRes.body))
      assert.equal(codexRes.body.session.agentId, 'codex')
      assert.equal(codexRes.body.session.projectId, prj.id)
      assert.equal(opens.at(-1).agentId, 'codex')
      assert.equal(opens.at(-1).permissionMode, 'full')
      assert.equal(opens.at(-1).modeId, undefined, 'Antigravity defaultModeId "turbo" must not leak onto Codex')
      assert.equal(opens.at(-1).model, 'gpt-5.4-mini', 'Codex keeps its own preferred model instead of Antigravity defaultModel')
      assert.equal(opens.at(-1).effort, 'low', 'Codex keeps its own preferred effort instead of Antigravity defaultEffort')

      // 3. Device-prefixed agentId + DraftSession-echoed full/danger-full-access works AND preserves Codex standalone prefs!
      const draftEchoRes = await env.http('POST', '/api/v1/sessions', {
        body: {
          projectId: prj.id,
          deviceId: pair.deviceId,
          agentId: `${pair.deviceId}:codex`,
          mode: 'new',
          permissionMode: 'full',
          modeId: 'danger-full-access',
        },
      })
      assert.equal(draftEchoRes.status, 201, JSON.stringify(draftEchoRes.body))
      assert.equal(draftEchoRes.body.session.agentId, 'codex')
      assert.equal(opens.at(-1).agentId, 'codex')
      assert.equal(opens.at(-1).permissionMode, 'full')
      assert.equal(opens.at(-1).modeId, 'danger-full-access')

      const codexPrefAfter = await env.http('GET', `/api/v1/agents/codex/preferences?deviceId=${pair.deviceId}`)
      assert.equal(codexPrefAfter.status, 200)
      assert.deepEqual(
        {
          permissionMode: codexPrefAfter.body.preferences.permissionMode,
          modeId: codexPrefAfter.body.preferences.modeId,
          model: codexPrefAfter.body.preferences.model,
          effort: codexPrefAfter.body.preferences.effort,
        },
        { permissionMode: 'write', modeId: 'workspace-write', model: 'gpt-5.4-mini', effort: 'low' },
        'Opening Codex inside a full-access project must NOT corrupt Codex standalone preferences',
      )

      // 4. Stale foreign modeId ('turbo') passed alongside explicit 'claude' is sanitized to Claude's native full mode
      const claudeForeignModeRes = await env.http('POST', '/api/v1/sessions', {
        body: {
          projectId: prj.id,
          agentId: 'claude',
          mode: 'new',
          permissionMode: 'full',
          modeId: 'turbo',
        },
      })
      assert.equal(claudeForeignModeRes.status, 201, JSON.stringify(claudeForeignModeRes.body))
      assert.equal(opens.at(-1).agentId, 'claude')
      assert.equal(opens.at(-1).modeId, 'bypassPermissions', 'Foreign Antigravity modeId "turbo" must be remapped to Claude native full mode')

      // 5. Project default settings remain untouched
      const projAfter = await env.http('GET', `/api/v1/projects/${prj.id}`)
      assert.equal(projAfter.status, 200)
      assert.equal(projAfter.body.project.defaultAgentId, 'acp-antigravity')
      assert.equal(projAfter.body.project.defaultModeId, 'turbo')
      assert.equal(projAfter.body.project.defaultModel, 'gemini-3-pro')
      assert.equal(projAfter.body.project.defaultEffort, 'high')

    } finally {
      dev?.close()
      await env.close()
      rmSync(vaultDir, { recursive: true, force: true })
    }
  })

  test('Project Bot MCP agent_send & proposal_create respect explicit non-default agent even when schema defaults are echoed', async () => {
    const vaultDir = mkdtempSync(join(tmpdir(), 'aa-pbot-agent-override-'))
    const env = await makeEnv({ AA_VAULT: vaultDir })
    let dev: TestDevice | undefined
    try {
      const pair = await env.pairDevice('dev-bot-override')
      dev = new TestDevice(env, pair.token, 'dev-bot-override')
      dev.agents = [agyDecl(), claudeDecl(), codexDecl(), superDecl()]
      const { opens } = wireDevice(dev)
      await dev.connect()

      const createRes = await env.http('POST', '/api/v1/projects', {
        body: {
          deviceId: pair.deviceId,
          rootPath: '/work/bot-override-repo',
          name: 'BotOverrideRepo',
          defaultAgentId: 'acp-antigravity',
          defaultPermission: 'full',
          defaultModeId: 'turbo',
          defaultModel: 'gemini-3-pro',
          defaultEffort: 'high',
          enableBot: true,
          docMode: 'none',
          botName: 'BotOverrideKeeper',
        },
      })
      assert.equal(createRes.status, 201, JSON.stringify(createRes.body))
      const prj = createRes.body.project

      const chiefToken = await pairChiefToken(env)
      const prov = await env.http('POST', '/api/v1/chief/project-bot', {
        token: chiefToken,
        body: { agentId: prj.botAgentId, projectId: prj.id },
      })
      assert.equal(prov.status, 200, JSON.stringify(prov.body))
      const botToken = prov.body.token as string
      const execOpens = () => opens.filter((o) => o.agentId !== prj.botAgentId)

      // 1. Explicit non-default agent omitting model/effort/mode_id launches Claude cleanly
      const sendClaude = await mcpCall(env, botToken, 'agent_send', {
        agent: 'claude',
        session: 'new',
        message: 'Run test suite with Claude',
        request_id: 'req-override-claude-1',
      })
      assert.equal(sendClaude.ok, true, JSON.stringify(sendClaude))
      assert.equal(execOpens().at(-1).agentId, 'claude')
      assert.equal(execOpens().at(-1).modeId, undefined)
      assert.equal(execOpens().at(-1).model, undefined)
      assert.equal(execOpens().at(-1).effort, undefined)

      // 2. Explicit non-default agent WITH echoed project default schema values (gemini-3-pro / high / turbo)
      //    gracefully drops incompatible echoed defaults instead of failing with E_VALIDATION!
      const sendEchoed = await mcpCall(env, botToken, 'agent_send', {
        agent: 'claude',
        session: 'new',
        model: 'gemini-3-pro',
        effort: 'high',
        mode_id: 'turbo',
        message: 'Use Claude even if schema defaults were echoed',
        request_id: 'req-override-claude-echoed',
      })
      assert.equal(sendEchoed.ok, true, JSON.stringify(sendEchoed))
      assert.equal(execOpens().at(-1).agentId, 'claude')
      assert.equal(execOpens().at(-1).modeId, undefined)
      assert.equal(execOpens().at(-1).model, undefined)
      assert.equal(execOpens().at(-1).effort, undefined)

      // 3. Explicit non-default agent with a genuinely bogus non-default model STILL fails validation
      const sendBogus = await mcpCall(env, botToken, 'agent_send', {
        agent: 'claude',
        session: 'new',
        model: 'totally-nonexistent-model-xyz',
        message: 'Should fail validation',
        request_id: 'req-override-claude-bogus',
      })
      assert.equal(sendBogus.ok, false, JSON.stringify(sendBogus))
      assert.equal(sendBogus.code, 'E_VALIDATION')

      // 4. proposal_create overriding agent to Codex drops echoed foreign defaults and approving opens Codex
      const propOut = await mcpCall(env, botToken, 'proposal_create', {
        title: 'Run Codex refactor',
        target: { mode: 'new', agent: 'codex', model: 'gemini-3-pro', effort: 'high', mode_id: 'turbo' },
        message: 'Refactor module with Codex',
        goal: 'Clean up module',
        done_when: ['Tests green'],
      })
      assert.equal(propOut.ok, true, JSON.stringify(propOut))
      const propId = propOut.proposal?.id ?? propOut.proposalId
      assert.ok(propId, JSON.stringify(propOut))
      const propRow = (await env.db.query<{ target: any }>(`SELECT target FROM proposals WHERE id=$1`, [propId])).rows[0]
      assert.equal(propRow?.target?.agentId, 'codex')
      assert.equal(propRow?.target?.modeId, undefined)
      assert.equal(propRow?.target?.model, undefined)
      assert.equal(propRow?.target?.effort, undefined)

      // Approve proposal with an override switching agent from codex to claude (even carrying stale foreign modeId)
      const approveRes = await env.http('POST', `/api/v1/proposals/${propId}/decide`, {
        body: {
          action: 'approve',
          target: {
            mode: 'new',
            projectId: prj.id,
            deviceId: pair.deviceId,
            agentId: `${pair.deviceId}:claude`,
            cwd: '/work/bot-override-repo',
            permission: 'full',
            modeId: 'turbo',
          },
        },
      })
      assert.equal(approveRes.status, 200, JSON.stringify(approveRes.body))
      assert.equal(execOpens().at(-1).agentId, 'claude')
      assert.notEqual(execOpens().at(-1).modeId, 'turbo')

      // Project defaults are still untouched
      const projAfter = await env.http('GET', `/api/v1/projects/${prj.id}`)
      assert.equal(projAfter.body.project.defaultAgentId, 'acp-antigravity')
      assert.equal(projAfter.body.project.defaultModel, 'gemini-3-pro')
    } finally {
      dev?.close()
      await env.close()
      rmSync(vaultDir, { recursive: true, force: true })
    }
  })
})
