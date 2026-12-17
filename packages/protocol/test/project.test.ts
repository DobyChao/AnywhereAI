import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_PROJECT_CODE_WRITE_POLICY,
  PROJECT_BOT_TOOLS,
  PROJECT_BOT_MCP_TOOLS,
  ProjectViewSchema,
  CreateProjectInputSchema,
  PatchProjectInputSchema,
  ProjectBotActionSchema,
  ProjectBoardSchema,
  SessionMetaSchema,
  DigestHeadSchema,
  ProposalTarget,
  ProposalDecision,
  StreamMsgSchema,
  isSuperAgentEligibleForMcp,
} from '../src/index.ts'

describe('@anywhereai/protocol project mechanism schemas', () => {
  test('PROJECT_BOT_TOOLS has the exact 21 canonical tool names and mcp__anywhere__ counterparts', () => {
    assert.equal(DEFAULT_PROJECT_CODE_WRITE_POLICY, 'project_code')
    assert.equal(PROJECT_BOT_TOOLS.length, 21)
    assert.deepEqual([...PROJECT_BOT_TOOLS], [
      'project_board',
      'device_list',
      'device_call',
      'agent_list',
      'session_list',
      'session_outline',
      'session_read',
      'session_grep',
      'agent_ask',
      'agent_send',
      'agent_stop',
      'task_cancel',
      'proposal_create',
      'review_request',
      'inbox_request',
      'todo_add',
      'reminder',
      'schedule',
      'watcher',
      'project_status_update',
      'project_escalate',
    ])
    assert.equal(PROJECT_BOT_MCP_TOOLS.length, 21)
    assert.equal(PROJECT_BOT_MCP_TOOLS[0], 'mcp__anywhere__project_board')
    assert.equal(PROJECT_BOT_MCP_TOOLS[1], 'mcp__anywhere__device_list')
    assert.equal(PROJECT_BOT_MCP_TOOLS[2], 'mcp__anywhere__device_call')
    assert.equal(PROJECT_BOT_MCP_TOOLS[8], 'mcp__anywhere__agent_ask')
    assert.equal(PROJECT_BOT_MCP_TOOLS[11], 'mcp__anywhere__task_cancel')
    assert.equal(PROJECT_BOT_MCP_TOOLS[13], 'mcp__anywhere__review_request')
    assert.equal(PROJECT_BOT_MCP_TOOLS[14], 'mcp__anywhere__inbox_request')
    assert.equal(PROJECT_BOT_MCP_TOOLS[15], 'mcp__anywhere__todo_add')
    assert.equal(PROJECT_BOT_MCP_TOOLS[16], 'mcp__anywhere__reminder')
    assert.equal(PROJECT_BOT_MCP_TOOLS[17], 'mcp__anywhere__schedule')
    assert.equal(PROJECT_BOT_MCP_TOOLS[18], 'mcp__anywhere__watcher')
    assert.equal(PROJECT_BOT_MCP_TOOLS[20], 'mcp__anywhere__project_escalate')
  })

  test('CreateProjectInputSchema defaults autonomyMode=auto_low_risk and defaultPermission=full', () => {
    const parsed = CreateProjectInputSchema.parse({
      deviceId: 'dev_1',
      rootPath: '/Users/dev/repo',
    })
    assert.equal(parsed.autonomyMode, 'auto_low_risk')
    assert.equal(parsed.defaultPermission, 'full')
    assert.equal(parsed.enableBot, false)
    assert.equal(parsed.collectExisting, true)
  })

  test('CreateProjectInputSchema & PatchProjectInputSchema accept defaultModeId', () => {
    const created = CreateProjectInputSchema.parse({
      deviceId: 'dev_1',
      rootPath: '/Users/dev/repo',
      defaultModeId: 'turbo',
    })
    assert.equal(created.defaultModeId, 'turbo')
    const patched = PatchProjectInputSchema.parse({ defaultModeId: 'auto' })
    assert.equal(patched.defaultModeId, 'auto')
    const cleared = PatchProjectInputSchema.parse({ defaultModeId: null })
    assert.equal(cleared.defaultModeId, null)
  })

  test('PatchProjectInputSchema and ProjectBotActionSchema validate 3-state doc modes', () => {
    assert.equal(PatchProjectInputSchema.safeParse({ autonomyMode: 'ask_all', status: 'paused' }).success, true)
    assert.equal(ProjectBotActionSchema.safeParse({ enabled: true, docMode: 'existing', docPath: 'projects/app' }).success, true)
    assert.equal(ProjectBotActionSchema.safeParse({ enabled: true, docMode: 'create_template' }).success, true)
    assert.equal(ProjectBotActionSchema.safeParse({ enabled: true, docMode: 'none' }).success, true)
    assert.equal(ProjectBotActionSchema.safeParse({ enabled: false }).success, true)
    assert.equal(ProjectBotActionSchema.safeParse({ enabled: true, docMode: 'invalid' }).success, false)
  })

  test('ProjectViewSchema and ProjectBoardSchema parse valid payloads', () => {
    const view = ProjectViewSchema.parse({
      id: 'prj_abc123',
      name: 'AnywhereAI',
      slug: 'anywhere-ai',
      description: 'Core platform',
      status: 'active',
      deviceId: 'dev_1',
      rootPath: '/work/anywhere',
      docPath: 'projects/anywhere-ai',
      botAgentId: null,
      botDeviceId: null,
      botSessionId: null,
      defaultAgentId: 'claude',
      defaultPermission: 'write',
      defaultModel: null,
      defaultEffort: null,
      routingHint: '',
      autonomyMode: 'auto_low_risk',
      statusSummary: '',
      statusMeta: {},
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      archivedAt: null,
      hasBot: false,
    })
    assert.equal(view.hasBot, false)

    const board = ProjectBoardSchema.parse({
      project: view,
      deviceOnline: true,
      effectiveTier: 'act',
      agents: [{ id: 'claude', kind: 'cli', name: 'Claude Code', state: 'ready' }],
      sessions: [],
      waitingApprovals: [],
      docOverview: { path: 'projects/anywhere-ai', exists: false },
    })
    assert.equal(board.effectiveTier, 'act')
  })

  test('SessionMetaSchema and DigestHeadSchema preserve 0048 fields alongside 0049 project fields', () => {
    const ses = SessionMetaSchema.parse({
      id: 'ses_1',
      agentId: 'claude',
      deviceId: 'dev_1',
      title: 'Test',
      state: 'idle',
      startedBy: 'you',
      writes: true,
      planMode: true,
      modeId: 'plan',
      availableModes: [{ id: 'plan', label: 'Plan' }],
      commands: [{ name: 'help', description: 'Show help', source: 'native' }],
      projectId: 'prj_1',
      projectPin: 'manual',
    })
    assert.equal(ses.planMode, true)
    assert.equal(ses.modeId, 'plan')
    assert.equal(ses.commands?.length, 1)
    assert.equal(ses.projectId, 'prj_1')
    assert.equal(ses.projectPin, 'manual')

    const head = DigestHeadSchema.parse({
      sessionId: 'ses_1',
      agentId: 'claude',
      projectId: 'prj_1',
      privacy: 'normal',
      turnCount: 1,
      lastEventSeq: 10,
      digestState: 'fresh',
    })
    assert.equal(head.projectId, 'prj_1')
  })

  test('ProposalTarget supports mode project_bot while staying strict', () => {
    assert.equal(
      ProposalTarget.safeParse({
        mode: 'project_bot',
        projectId: 'prj_1',
        botAgentId: 'bot_1',
        fallbackMode: 'new',
      }).success,
      true,
    )
    assert.equal(
      ProposalTarget.safeParse({
        mode: 'reuse',
        sessionId: 'ses_1',
      }).success,
      true,
    )
    assert.equal(
      ProposalTarget.safeParse({
        mode: 'project_bot',
        unknownExtraField: 123,
      }).success,
      false,
    )
    assert.equal(
      ProposalDecision.safeParse({
        action: 'approve',
        target: { mode: 'new', deviceId: 'dev_1', agentId: 'claude', cwd: '/work/app' },
      }).success,
      true,
    )
  })

  test('StreamMsgSchema accepts project lifecycle events', () => {
    for (const type of ['project_created', 'project_updated', 'project_archived', 'project_deleted', 'project_status_updated'] as const) {
      const r = StreamMsgSchema.safeParse({
        type,
        projectId: 'prj_1',
        ...(type === 'project_status_updated' ? { statusSummary: 'Ready' } : {}),
        at: 1_700_000_000_000,
      })
      assert.equal(r.success, true, type)
    }
  })

  test('isSuperAgentEligibleForMcp allows Project Bots while still excluding built-in workers & CLIs', () => {
    assert.equal(isSuperAgentEligibleForMcp({ id: 'bot-user-1', kind: 'server-bot', name: 'Release Bot' }), true)
    assert.equal(isSuperAgentEligibleForMcp({ id: 'bot-prj-1', kind: 'server-bot', role: 'project-bot', name: 'App 管家' }), true)
    assert.equal(isSuperAgentEligibleForMcp({ id: 'bot-prj-2', kind: 'server-bot', role: '项目管家', name: 'App 管家' }), true)
    assert.equal(isSuperAgentEligibleForMcp({ id: 'bot-prj-3', kind: 'server-bot', projectId: 'prj_1' }), true)
    assert.equal(
      isSuperAgentEligibleForMcp(
        { id: 'bot-prj-4', kind: 'server-bot', name: 'App 管家' },
        { projectBotIds: ['bot-prj-4'] },
      ),
      true,
    )
    assert.equal(isSuperAgentEligibleForMcp({ id: 'ag_monitor', kind: 'server-bot', projectId: 'prj_1' }), false)
    assert.equal(isSuperAgentEligibleForMcp({ id: 'ag_reporter', kind: 'server-bot', role: 'project-bot' }), false)
    assert.equal(isSuperAgentEligibleForMcp({ id: 'claude', kind: 'cli', projectId: 'prj_1' }), false)
  })
})
