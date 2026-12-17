import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  createAcpAdapter,
  createDialectAcpAdapter,
  discardAgyListingSession,
  getAcpAgentSpec,
  groupAntigravityModels,
  parseAgyModelListing,
  parseCodeBuddyAuthStatus,
  parseCursorAuthStatus,
  parseCursorModelListing,
  parseKiroModelListing,
  readCursorModelCatalog,
  readGrokModelCatalog,
  resolveAntigravityWireModel,
  stripAnsiAndSpinner,
  type RemoteSpawnTransport,
} from '../src/adapters/index.ts'
import { spawnSupervisedProcess } from '../src/runtime/supervisor.ts'

test('stripAnsiAndSpinner and parseAgyModelListing parse agy models output and group efforts cleanly', () => {
  const raw = [
    '\r⠋ Fetching available models...\r⠙ Fetching available models...\rgemini-4-neon-high             Gemini 4 Neon (High)',
    'gemini-4-neon-xhigh            Gemini 4 Neon (XHigh)',
    'gemini-4-neon-medium           Gemini 4 Neon (Medium)',
    'gemini-4-neon-low              Gemini 4 Neon (Low)',
    'claude-opus-5-5-low            Claude Opus 5.5 (Low)',
    'claude-opus-5-5-high           Claude Opus 5.5 (High)',
    'gemini-pro-orchestrator-neon   Orchestrator (Neon)',
    'gpt-oss-120b-medium            GPT-OSS 120B (Medium)',
  ].join('\n')

  assert.ok(!stripAnsiAndSpinner(raw).includes('Fetching'))
  const models = parseAgyModelListing(raw)
  const byId = new Map(models.map((m) => [m.id, m]))

  assert.equal(byId.get('gemini-4-neon')?.name, 'Gemini 4 Neon')
  assert.deepEqual(byId.get('gemini-4-neon')?.efforts, ['low', 'medium', 'high', 'xhigh'])
  assert.equal(byId.get('claude-opus-5-5')?.name, 'Claude Opus 5.5')
  assert.deepEqual(byId.get('claude-opus-5-5')?.efforts, ['low', 'high'])
  // Single-level or non-level models remain standalone
  assert.equal(byId.get('gpt-oss-120b-medium')?.name, 'GPT-OSS 120B (Medium)')
  assert.equal(byId.get('gpt-oss-120b-medium')?.efforts, undefined)
  assert.equal(byId.get('gemini-pro-orchestrator-neon')?.name, 'Orchestrator (Neon)')
})

test('groupAntigravityModels and resolveAntigravityWireModel round-trip family + effort selections', () => {
  const raw = [
    { id: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
    { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
    { id: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)' },
    { id: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
  ]
  const grouped = groupAntigravityModels(raw, 'gemini-4-neon-high')
  assert.equal(grouped.model, 'gemini-4-neon')
  assert.equal(grouped.effort, 'high')
  assert.deepEqual(resolveAntigravityWireModel('gemini-4-neon', 'xhigh', raw), {
    modelId: 'gemini-4-neon-xhigh',
    separateEffort: false,
  })
  assert.deepEqual(resolveAntigravityWireModel('gpt-oss-120b-medium', undefined, raw), {
    modelId: 'gpt-oss-120b-medium',
    separateEffort: false,
  })
})

test('parseKiroModelListing, readCursorModelCatalog, and readGrokModelCatalog parse Orca vendor formats', async () => {
  const kiro = parseKiroModelListing(JSON.stringify({
    models: [
      { model_id: 'auto', model_name: 'auto' },
      { model_id: 'claude-sonnet-4', model_name: 'Claude Sonnet 4' },
    ],
    default_model: 'auto',
  }))
  assert.deepEqual(kiro.map((m) => [m.id, m.name]), [
    ['auto', 'auto'],
    ['claude-sonnet-4', 'Claude Sonnet 4'],
  ])

  const cursor = await readCursorModelCatalog(undefined, {
    request: async (method) => {
      assert.equal(method, 'cursor/list_available_models')
      return {
        models: [
          {
            value: 'claude-4.6-opus',
            name: 'Claude 4.6 Opus',
            configOptions: [
              { id: 'reasoning', category: 'thought_level', currentValue: 'high', options: [{ value: 'low' }, { value: 'high' }] },
            ],
          },
        ],
      }
    },
  })
  assert.equal(cursor?.models[0]?.id, 'claude-4.6-opus')
  assert.deepEqual(cursor?.models[0]?.efforts, ['low', 'high'])
  assert.equal(cursor?.models[0]?.defaultEffort, 'high')

  const grok = await readGrokModelCatalog(undefined, {
    request: async (method) => {
      assert.equal(method, 'x.ai/models/list')
      return {
        result: {
          availableModels: [
            {
              modelId: 'grok-4',
              name: 'Grok 4',
              _meta: { supportsReasoningEffort: true, reasoningEffort: 'high', reasoningEfforts: ['low', 'medium', 'high'] },
            },
          ],
        },
      }
    },
  })
  assert.equal(grok?.models[0]?.id, 'grok-4')
  assert.deepEqual(grok?.models[0]?.efforts, ['low', 'medium', 'high'])
  assert.equal(grok?.models[0]?.defaultEffort, 'high')
})

test('discardAgyListingSession cleans only the matching UUID conversation files', async () => {
  const home = mkdtempSync(join(tmpdir(), 'aa-agy-discard-'))
  const sid = 'f6d82dbf-1cfe-4d02-9861-2486ebbb32e4'
  const keepSid = '11111111-1111-4111-8111-111111111111'
  try {
    const appData = join(home, '.gemini', 'antigravity-cli')
    mkdirSync(join(appData, 'conversations'), { recursive: true })
    mkdirSync(join(appData, 'brain', sid), { recursive: true })
    mkdirSync(join(appData, 'annotations'), { recursive: true })
    writeFileSync(join(appData, 'conversations', `${sid}.db`), 'x')
    writeFileSync(join(appData, 'conversations', `${sid}.db-wal`), 'x')
    writeFileSync(join(appData, 'conversations', `${keepSid}.db`), 'keep')
    writeFileSync(join(appData, 'annotations', `${sid}.pbtxt`), 'x')

    await discardAgyListingSession({ sessionId: sid, homeDir: home, env: {} })
    assert.equal(existsSync(join(appData, 'conversations', `${sid}.db`)), false)
    assert.equal(existsSync(join(appData, 'conversations', `${sid}.db-wal`)), false)
    assert.equal(existsSync(join(appData, 'brain', sid)), false)
    assert.equal(existsSync(join(appData, 'annotations', `${sid}.pbtxt`)), false)
    assert.equal(existsSync(join(appData, 'conversations', `${keepSid}.db`)), true)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('Antigravity ACP dialect: deduplicated session probe, grouped models/efforts, withheld logout, wire model switching, and interaction_ question guard', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-agy-e2e-'))
  const fakeAgy = join(dir, 'fake-agy.mjs')
  const logFile = join(dir, 'rpc.jsonl')
  writeFileSync(
    fakeAgy,
    `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import readline from 'node:readline'
if (process.argv.includes('--version')) { console.log('1.5.19'); process.exit(0) }
const rl = readline.createInterface({ input: process.stdin })
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
let seq = 0
rl.on('line', (line) => {
  appendFileSync(${JSON.stringify(logFile)}, line + '\\n')
  const m = JSON.parse(line)
  if (!m.id) return
  if (m.method === 'initialize') {
    send({
      jsonrpc: '2.0', id: m.id, result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, promptCapabilities: { image: true }, sessionCapabilities: { resume: {}, close: {}, list: {} } },
      }
    })
  } else if (m.method === 'session/new') {
    const sid = '00000000-0000-4000-8000-00000000000' + (++seq)
    send({
      jsonrpc: '2.0', id: m.id, result: {
        sessionId: sid,
        models: {
          currentModelId: 'gemini-4-neon-high',
          availableModels: [
            { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
            { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
            { modelId: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)' },
            { modelId: 'gpt-oss-120b-medium', name: 'GPT-OSS 120B (Medium)' },
          ],
        },
        modes: {
          currentModeId: 'default',
          availableModes: [
            { id: 'default', name: 'Default' },
            { id: 'accept-edits', name: 'Accept edits' },
            { id: 'auto', name: 'Auto' },
            { id: 'plan', name: 'Plan' },
          ],
        },
        configOptions: [
          { id: 'model', category: 'model', currentValue: 'gemini-4-neon-high', options: [
            { value: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
            { value: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
            { value: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)' },
          ]},
        ],
      }
    })
    send({
      jsonrpc: '2.0', method: 'session/update', params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [
            { name: 'goal', description: 'Run until goal completes' },
            { name: 'plan', description: 'Plan mode' },
            { name: 'compact', description: 'Compact history' },
            { name: 'logout', description: 'Log out' },
          ],
        },
      }
    })
  } else if (m.method === 'session/set_config_option') {
    send({ jsonrpc: '2.0', id: m.id, result: { configOptions: [{ id: m.params.configId, category: m.params.configId, currentValue: m.params.value }] } })
  } else if (m.method === 'session/prompt') {
    const sid = m.params.sessionId
    send({
      jsonrpc: '2.0', id: 500, method: 'session/request_permission', params: {
        sessionId: sid,
        toolCall: { toolCallId: 'interaction_q1', title: 'Which color?' },
        options: [{ optionId: 'blue', kind: 'allow_once', name: 'Blue' }, { optionId: 'red', kind: 'allow_once', name: 'Red' }],
      }
    })
  } else if (m.method === 'session/close') {
    send({ jsonrpc: '2.0', id: m.id, result: {} })
  } else {
    send({ jsonrpc: '2.0', id: m.id, result: {} })
  }
})
`,
    'utf8',
  )
  chmodSync(fakeAgy, 0o755)

  const agySpec = getAcpAgentSpec('antigravity')!
  let discardedId: string | undefined
  const adapter = createAcpAdapter(
    { command: process.execPath, args: [fakeAgy] },
    {
      dialectId: 'antigravity',
      agentSpec: {
        ...agySpec,
        discardProbeSession: async (ctx) => { discardedId = ctx.sessionId },
      },
      dialect: agySpec.dialect,
      directSpawn: true,
      idleReclaimMs: 0,
    },
  )

  try {
    // Parallel catalog() + listCommands() share ONE disposable session probe
    const [cat, cmds] = await Promise.all([adapter.catalog!(), adapter.listCommands!({ cwd: dir })])
    assert.equal(cat.source, 'runtime')
    assert.equal(cat.model, 'gemini-4-neon')
    assert.equal(cat.effort, 'high')
    assert.deepEqual(cat.models.map((m) => m.id), ['gemini-4-neon', 'gpt-oss-120b-medium'])
    assert.deepEqual(cat.models[0]?.efforts, ['low', 'high', 'xhigh'])
    assert.ok(cmds.commands.some((c) => c.name === 'goal'))
    assert.ok(!cmds.commands.some((c) => c.name === 'logout'), 'logout must be withheld')
    assert.deepEqual(cmds.modes?.map((m) => m.id), ['default', 'accept-edits', 'auto', 'plan', 'turbo'])
    assert.equal(discardedId, '00000000-0000-4000-8000-000000000001')

    // Opening with grouped model + effort translates to wire model ID `gemini-4-neon-xhigh`
    const s = await adapter.open({ sessionId: 's1', cwd: dir, mode: 'full', model: 'gemini-4-neon', effort: 'xhigh' })
    const sMeta = s as unknown as { model?: string; effort?: string }
    assert.equal(sMeta.model, 'gemini-4-neon')
    assert.equal(sMeta.effort, 'xhigh')

    // Hot-switching effort translates to `gemini-4-neon-low` without calling `thought_level`
    const cfg = (await adapter.configure!({ sessionId: 's1', effort: 'low' })) as { model?: string; effort?: string }
    assert.equal(cfg.model, 'gemini-4-neon')
    assert.equal(cfg.effort, 'low')

    // `interaction_` permission is NEVER auto-approved even in mode === 'full'
    const asked = new Promise<{ requestKind?: string; requestId: string }>((resolve) => {
      s.onEvent((e) => {
        if (e.kind === 'app_request') resolve({ requestKind: e.requestKind, requestId: e.requestId })
      })
    })
    await s.prompt('in-1', 'ask me')
    const req = await asked
    assert.equal(req.requestKind, 'question')
    await s.answer(req.requestId, { decision: 'allow_once', optionId: 'blue' })
    await s.close()
  } finally {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('createDialectAcpAdapter exposes Orca defaultModes & modelDiscovery across built-in specs', () => {
  assert.equal(getAcpAgentSpec('antigravity')?.modelDiscovery, 'session')
  assert.equal(getAcpAgentSpec('cursor')?.modelDiscovery, 'initialize')
  assert.equal(getAcpAgentSpec('codebuddy')?.modelDiscovery, 'session')
  assert.deepEqual(getAcpAgentSpec('codebuddy')?.dialect?.permissionModes, {
    read: 'plan',
    write: 'acceptEdits',
    full: 'bypassPermissions',
  })
  assert.equal(getAcpAgentSpec('kiro')?.modelDiscovery, 'command')
  assert.equal(getAcpAgentSpec('kilo')?.modelDiscovery, 'command')
  assert.equal(getAcpAgentSpec('devin')?.modelDiscovery, 'session')
  assert.equal(getAcpAgentSpec('hermes')?.modelDiscovery, 'session')
  assert.equal(getAcpAgentSpec('auggie')?.modelDiscovery, 'session')
  assert.ok(getAcpAgentSpec('antigravity')?.dialect?.defaultModes?.some((m) => m.id === 'plan'))
  assert.deepEqual(getAcpAgentSpec('cursor')?.dialect?.defaultModes?.map((m) => m.id), ['ask', 'plan', 'agent', 'yolo'])
  assert.ok(createDialectAcpAdapter('antigravity'))
  assert.ok(createDialectAcpAdapter('cursor'))
})

test('parseCursorModelListing, parseCursorAuthStatus, and parseCodeBuddyAuthStatus parse CLI outputs accurately', () => {
  const models = parseCursorModelListing([
    'Available models',
    '',
    'auto - Auto (default)',
    'claude-4.5-opus - Claude 4.5 Opus (current)',
    'gpt-5.2 - GPT-5.2',
    '',
    'Tip: use --model <id> to switch.',
  ].join('\n'))
  assert.deepEqual(models, [
    { id: 'auto', name: 'Auto', default: true },
    { id: 'claude-4.5-opus', name: 'Claude 4.5 Opus', default: true },
    { id: 'gpt-5.2', name: 'GPT-5.2' },
  ])

  assert.equal(parseCursorAuthStatus({ code: 0, stdout: '{"status":"unauthenticated","isAuthenticated":false}', stderr: '' }), 'no')
  assert.equal(parseCursorAuthStatus({ code: 0, stdout: '{"status":"authenticated","isAuthenticated":true}', stderr: '' }), 'yes')
  assert.equal(parseCursorAuthStatus({ code: 0, stdout: 'Not logged in', stderr: '' }), 'no')
  assert.equal(parseCursorAuthStatus({ code: 0, stdout: '✓ Logged in as dev@example.com', stderr: '' }), 'yes')
  assert.equal(parseCursorAuthStatus({ code: null, stdout: '', stderr: '', env: { CURSOR_API_KEY: 'key_123' } }), 'yes')

  assert.equal(parseCodeBuddyAuthStatus({ code: 1, stdout: 'Authentication required. Please use /login command', stderr: '' }), 'no')
  assert.equal(parseCodeBuddyAuthStatus({ code: 0, stdout: 'Logged in as dev@example.com', stderr: '' }), 'yes')
})

test('Cursor ACP end-to-end: parameterizedModelPicker, per-model efforts preserved across session/new, yolo full mode, and interactive questions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-cursor-acp-'))
  const fakeCursor = join(dir, 'fake-cursor.mjs')
  writeFileSync(
    fakeCursor,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline'
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
let parameterized = false
let curModel = 'auto'
let curEffort = 'high'
let curMode = 'agent'
const seenModes = []
const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  if (!line.trim()) return
  const m = JSON.parse(line)
  if (m.method === 'initialize') {
    parameterized = m.params?.clientCapabilities?._meta?.parameterizedModelPicker === true
    send({
      jsonrpc: '2.0', id: m.id, result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, promptCapabilities: { image: true }, sessionCapabilities: { list: {} } },
        authMethods: [{ id: 'cursor_login', name: 'Cursor Login' }],
      }
    })
  } else if (m.method === 'cursor/list_available_models') {
    send({
      jsonrpc: '2.0', id: m.id, result: {
        models: [
          { value: 'auto', name: 'Auto', configOptions: [] },
          {
            value: 'claude-4.5-opus', name: 'Claude 4.5 Opus',
            configOptions: [
              { id: 'reasoning', category: 'thought_level', currentValue: 'high', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }, { value: 'max', name: 'Max' }] },
            ],
          },
        ],
      }
    })
  } else if (m.method === 'session/new') {
    const sid = 'cursor-s1'
    send({
      jsonrpc: '2.0', id: m.id, result: {
        sessionId: sid,
        modes: {
          currentModeId: curMode,
          availableModes: [
            { id: 'agent', name: 'Agent', description: 'Full agent capabilities with tool access' },
            { id: 'plan', name: 'Plan', description: 'Read-only mode for planning and designing before implementation' },
            { id: 'ask', name: 'Ask', description: 'Q&A mode - no edits or command execution' },
          ],
        },
        models: {
          currentModelId: curModel,
          availableModels: [
            { modelId: 'auto', name: 'Auto' },
            { modelId: 'claude-4.5-opus', name: 'Claude 4.5 Opus' },
          ],
        },
        configOptions: [
          { id: 'mode', category: 'mode', currentValue: curMode, options: [{ value: 'agent', name: 'Agent' }, { value: 'plan', name: 'Plan' }, { value: 'ask', name: 'Ask' }] },
          { id: 'model', category: 'model', currentValue: curModel, options: [{ value: 'auto', name: 'Auto' }, { value: 'claude-4.5-opus', name: 'Claude 4.5 Opus' }] },
        ],
      }
    })
  } else if (m.method === 'session/set_mode') {
    if (!['agent', 'plan', 'ask'].includes(m.params.modeId)) {
      send({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'Invalid mode ID: ' + m.params.modeId } })
      return
    }
    curMode = m.params.modeId
    seenModes.push(curMode)
    send({ jsonrpc: '2.0', id: m.id, result: {} })
  } else if (m.method === 'session/set_config_option') {
    if (!parameterized && m.params.configId !== 'model') {
      send({ jsonrpc: '2.0', id: m.id, error: { code: -32602, message: 'Unknown config option: ' + m.params.configId } })
      return
    }
    if (m.params.configId === 'model') curModel = m.params.value
    if (m.params.configId === 'reasoning') curEffort = m.params.value
    const opts = [
      { id: 'mode', category: 'mode', currentValue: curMode, options: [{ value: 'agent' }, { value: 'plan' }, { value: 'ask' }] },
      { id: 'model', category: 'model', currentValue: curModel, options: [{ value: 'auto', name: 'Auto' }, { value: 'claude-4.5-opus', name: 'Claude 4.5 Opus' }] },
      ...(curModel === 'claude-4.5-opus'
        ? [{ id: 'reasoning', category: 'thought_level', currentValue: curEffort, options: [{ value: 'low' }, { value: 'high' }, { value: 'max' }] }]
        : []),
    ]
    send({ jsonrpc: '2.0', id: m.id, result: { configOptions: opts } })
  } else if (m.method === 'session/prompt') {
    const sid = m.params.sessionId
    const promptText = m.params.prompt?.[0]?.text ?? ''
    if (promptText === 'ask-native') {
      send({
        jsonrpc: '2.0', id: 701, method: 'cursor/ask_question', params: {
          sessionId: sid,
          toolCallId: 'tc_q1',
          title: 'Pick target',
          questions: [{ id: 'q1', prompt: 'Which framework?', options: [{ id: 'react', label: 'React' }, { id: 'vue', label: 'Vue' }], allowMultiple: true }],
        }
      })
    } else if (promptText === 'ask-fallback') {
      send({
        jsonrpc: '2.0', id: 702, method: 'session/request_permission', params: {
          sessionId: sid,
          toolCall: { toolCallId: 'tc_q2_q0', title: 'Which DB?', kind: 'other' },
          options: [
            { optionId: 'pg', name: 'Postgres', kind: 'allow_once' },
            { optionId: '__ask_question_skip__', name: 'Skip', kind: 'reject_once' },
          ],
        }
      })
    } else {
      send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } })
    }
  } else if (m.id === 701 || m.id === 702) {
    // Response to server->client request; acknowledge last prompt isn't needed for this assertion
  } else {
    send({ jsonrpc: '2.0', id: m.id, result: {} })
  }
})
`,
    'utf8',
  )
  chmodSync(fakeCursor, 0o755)

  const cursorSpec = getAcpAgentSpec('cursor')!
  const adapter = createAcpAdapter(
    { command: process.execPath, args: [fakeCursor] },
    {
      dialectId: 'cursor',
      agentSpec: cursorSpec,
      dialect: cursorSpec.dialect,
      directSpawn: true,
      idleReclaimMs: 0,
    },
  )

  try {
    // 1. Pre-session catalog via cursor/list_available_models + defaultModes without spawning a probe session
    const [catBefore, cmdsBefore] = await Promise.all([adapter.catalog!(), adapter.listCommands!({ cwd: dir })])
    assert.equal(catBefore.source, 'runtime')
    assert.deepEqual(catBefore.models.map((m) => m.id), ['auto', 'claude-4.5-opus'])
    assert.equal(catBefore.models[0]?.efforts, undefined)
    assert.deepEqual(catBefore.models[1]?.efforts, ['low', 'high', 'max'])
    assert.deepEqual(cmdsBefore.modes?.map((m) => m.id), ['ask', 'plan', 'agent', 'yolo'])

    // 2. Open in full mode -> applies wire `agent` + logical `yolo`, no E_ACP_FULL_MODE_UNSUPPORTED,
    //    AND per-model efforts on `claude-4.5-opus` survive session/new (even though active model is `auto`!)
    const notices: string[] = []
    const s = await adapter.open({ sessionId: 'cs1', cwd: dir, mode: 'full', model: 'claude-4.5-opus', effort: 'max' })
    s.onEvent((e) => {
      if (e.kind === 'notice' && e.code) notices.push(e.code)
    })
    assert.ok(!notices.includes('E_ACP_FULL_MODE_UNSUPPORTED'))
    const catAfter = await adapter.catalog!()
    assert.equal(catAfter.models.find((m) => m.id === 'auto')?.efforts, undefined)
    assert.deepEqual(catAfter.models.find((m) => m.id === 'claude-4.5-opus')?.efforts, ['low', 'high', 'max'])

    // 3. Hot-switch effort via parameterized `reasoning` config option
    const cfg = (await adapter.configure!({ sessionId: 'cs1', effort: 'low' })) as { model?: string; effort?: string }
    assert.equal(cfg.model, 'claude-4.5-opus')
    assert.equal(cfg.effort, 'low')

    // 4. Native `cursor/ask_question` is surfaced as a multi-select question card even in `full` mode
    const nativeQ = new Promise<{ requestId: string; requestKind?: string; multi?: boolean }>((resolve) => {
      const off = s.onEvent((e) => {
        if (e.kind === 'app_request' && e.type === 'cursor/ask_question') {
          off()
          resolve({ requestId: e.requestId, requestKind: e.requestKind, multi: e.questions?.[0]?.multi })
        }
      })
    })
    await s.prompt('in-1', 'ask-native')
    const q1 = await nativeQ
    assert.equal(q1.requestKind, 'question')
    assert.equal(q1.multi, true)
    await s.answer(q1.requestId, { answers: { q1: JSON.stringify(['react', 'vue']) } })

    // 5. Fallback `__ask_question_skip__` permission is ALSO never auto-approved in `full` mode
    const fallbackQ = new Promise<{ requestId: string; requestKind?: string }>((resolve) => {
      const off = s.onEvent((e) => {
        if (e.kind === 'app_request' && e.type === 'session/request_permission') {
          off()
          resolve({ requestId: e.requestId, requestKind: e.requestKind })
        }
      })
    })
    await s.prompt('in-2', 'ask-fallback')
    const q2 = await fallbackQ
    assert.equal(q2.requestKind, 'question')
    await s.answer(q2.requestId, { decision: 'allow_once', optionId: 'pg' })

    await s.close()
  } finally {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('discardAgyListingSession supports remote SSH cleanup with strict validation', async () => {
  const execCalls: Array<{ command: string; args?: string[] }> = []
  const remote: RemoteSpawnTransport = {
    id: 'mock-ssh',
    label: 'mock-ssh',
    spawn: () => { throw new Error('unused') },
    which: async () => undefined,
    exec: async (opts) => {
      execCalls.push({ command: opts.command, ...(opts.args ? { args: opts.args } : {}) })
      return { code: 0, stdout: '', stderr: '' }
    },
  }
  const sid = 'f6d82dbf-1cfe-4d02-9861-2486ebbb32e4'
  await discardAgyListingSession({
    sessionId: sid,
    homeDir: '/home/dev',
    env: { AGY_APP_DATA_DIR: 'antigravity' },
    remote,
  })
  assert.equal(execCalls.length, 1)
  assert.equal(execCalls[0]?.command, '/bin/sh')
  assert.equal(execCalls[0]?.args?.[0], '-c')
  const script = execCalls[0]?.args?.[1] ?? ''
  assert.ok(script.includes(`"$HOME/.gemini/antigravity-cli"/conversations/${sid}.db`))
  assert.ok(script.includes(`"$HOME/.gemini/antigravity"/conversations/${sid}.db`))
  assert.ok(script.includes(`"$HOME/.gemini/antigravity"/brain/${sid}`))

  // Unsafe AGY_APP_DATA_DIR values are ignored when constructing remote cleanup commands
  execCalls.length = 0
  await discardAgyListingSession({
    sessionId: sid,
    homeDir: '/home/dev',
    env: { AGY_APP_DATA_DIR: '../bad;rm -rf /' },
    remote,
  })
  assert.equal(execCalls.length, 1)
  const safeScript = execCalls[0]?.args?.[1] ?? ''
  assert.ok(!safeScript.includes('../bad'))
  assert.ok(safeScript.includes('antigravity-cli'))
})

test('Remote Antigravity ACP catalog: zero-pollution session/list + session/resume when agy models & antigravity-cli are unauthenticated', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-agy-remote-resume-'))
  const fakeAgy = join(dir, 'fake-remote-agy.mjs')
  const logFile = join(dir, 'rpc.jsonl')
  writeFileSync(
    fakeAgy,
    `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import readline from 'node:readline'
const args = process.argv.slice(2)
const idx = args.indexOf('--app-data-dir')
const appDataDir = idx >= 0 ? args[idx + 1] : 'antigravity-cli'
appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ event: 'spawn', appDataDir, args }) + '\\n')
const rl = readline.createInterface({ input: process.stdin })
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
rl.on('line', (line) => {
  if (!line.trim()) return
  const m = JSON.parse(line)
  appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ appDataDir, method: m.method }) + '\\n')
  if (!m.id) return
  if (m.method === 'initialize') {
    send({
      jsonrpc: '2.0', id: m.id, result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, promptCapabilities: { image: true }, sessionCapabilities: { resume: {}, close: {}, list: {} } },
      }
    })
  } else if (m.method === 'session/list') {
    if (appDataDir !== 'antigravity') {
      send({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'Authentication required' } })
      return
    }
    send({
      jsonrpc: '2.0', id: m.id, result: {
        sessions: [{ sessionId: '6fb20426-08c4-4dfd-ac7b-6008351b79f4', cwd: '/home/dev/repo', title: 'Existing work' }],
      }
    })
  } else if (m.method === 'session/resume') {
    const sid = m.params.sessionId
    send({
      jsonrpc: '2.0', id: m.id, result: {
        sessionId: sid,
        models: {
          currentModelId: 'gemini-4-neon-high',
          availableModels: [
            { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
            { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
            { modelId: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)' },
            { modelId: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
            { modelId: 'claude-opus-5-5-medium', name: 'Claude Opus 5.5 (Medium)' },
          ],
        },
        modes: {
          currentModeId: 'default',
          availableModes: [
            { id: 'default', name: 'Default' },
            { id: 'auto', name: 'Auto' },
            { id: 'plan', name: 'Plan' },
          ],
        },
      }
    })
    send({
      jsonrpc: '2.0', method: 'session/update', params: {
        sessionId: sid,
        update: {
          sessionUpdate: 'available_commands_update',
          availableCommands: [{ name: 'plan', description: 'Plan mode' }, { name: 'logout', description: 'Log out' }],
        },
      }
    })
  } else if (m.method === 'session/new') {
    send({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'Authentication required' } })
  } else {
    send({ jsonrpc: '2.0', id: m.id, result: {} })
  }
})
`,
    'utf8',
  )
  chmodSync(fakeAgy, 0o755)

  const remote: RemoteSpawnTransport = {
    id: 'mock-ssh-agy',
    label: 'remote-dev (mock)',
    which: async () => fakeAgy,
    exec: async (opts) => {
      // Simulate `agy models` failing auth because CLI store is unsigned while `~/.gemini/antigravity` is signed in
      if (opts.args?.[0] === 'models') {
        return { code: 1, stdout: 'Fetching available models...\n', stderr: 'Error: Please sign in to view available models.\n' }
      }
      return { code: 0, stdout: '1.5.20\n', stderr: '' }
    },
    spawn: (opts) => spawnSupervisedProcess({
      command: process.execPath,
      args: [opts.command, ...opts.args],
      cwd: dir,
      env: { ...process.env, ...(opts.env ?? {}) },
      lifetime: 'session',
      closeRequest: 'stdin-end-and-sigterm',
      direct: true,
    }),
  }

  const adapter = createDialectAcpAdapter('antigravity', {
    remote,
    defaultCwd: '/home/dev',
    env: { AGY_APP_DATA_DIR: 'antigravity' },
  })
  try {
    const [cat, cmds] = await Promise.all([adapter.catalog!(), adapter.listCommands!({ cwd: '/home/dev/repo' })])
    assert.equal(cat.source, 'runtime')
    assert.equal(cat.model, 'gemini-4-neon')
    assert.equal(cat.effort, 'high')
    assert.deepEqual(cat.models.map((m) => m.id), ['gemini-4-neon', 'claude-opus-5-5'])
    assert.deepEqual(cat.models[0]?.efforts, ['low', 'high', 'xhigh'])
    assert.ok(cmds.commands.some((c) => c.name === 'plan'))
    assert.ok(!cmds.commands.some((c) => c.name === 'logout'))
    assert.deepEqual(cmds.modes?.map((m) => m.id), ['default', 'auto', 'plan', 'turbo'])

    const events = readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    assert.ok(!events.some((e) => e.method === 'session/new'), 'must not create any new session when existing session resume works')
    assert.ok(events.some((e) => e.appDataDir === 'antigravity' && e.method === 'session/resume'))
    assert.ok(events.some((e) => e.appDataDir === 'antigravity' && e.method === 'session/close'))
  } finally {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Remote Antigravity ACP catalog with zero existing sessions falls back to authenticated session/new + remote discard cleanup', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-agy-remote-empty-'))
  const fakeAgy = join(dir, 'fake-remote-agy-empty.mjs')
  const probeSid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
  writeFileSync(
    fakeAgy,
    `#!/usr/bin/env node
import readline from 'node:readline'
const args = process.argv.slice(2)
const idx = args.indexOf('--app-data-dir')
const appDataDir = idx >= 0 ? args[idx + 1] : 'antigravity-cli'
const rl = readline.createInterface({ input: process.stdin })
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
rl.on('line', (line) => {
  if (!line.trim()) return
  const m = JSON.parse(line)
  if (!m.id) return
  if (m.method === 'initialize') {
    send({
      jsonrpc: '2.0', id: m.id, result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {}, list: {} } },
      }
    })
  } else if (m.method === 'session/list') {
    send({ jsonrpc: '2.0', id: m.id, result: { sessions: [] } })
  } else if (m.method === 'session/new') {
    if (appDataDir !== 'antigravity') {
      send({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'Authentication required' } })
      return
    }
    send({
      jsonrpc: '2.0', id: m.id, result: {
        sessionId: ${JSON.stringify(probeSid)},
        models: {
          currentModelId: 'gemini-4-carbon-medium',
          availableModels: [
            { modelId: 'gemini-4-carbon-low', name: 'Gemini 4 Carbon (Low)' },
            { modelId: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)' },
            { modelId: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)' },
          ],
        },
      }
    })
  } else {
    send({ jsonrpc: '2.0', id: m.id, result: {} })
  }
})
`,
    'utf8',
  )
  chmodSync(fakeAgy, 0o755)

  const cleanupScripts: string[] = []
  const remote: RemoteSpawnTransport = {
    id: 'mock-ssh-agy-empty',
    label: 'remote-dev-empty (mock)',
    which: async () => fakeAgy,
    exec: async (opts) => {
      if (opts.command === '/bin/sh' && opts.args?.[0] === '-c' && opts.args[1]) {
        cleanupScripts.push(opts.args[1])
      }
      if (opts.args?.[0] === 'models') {
        return { code: 1, stdout: '', stderr: 'Error: Please sign in\n' }
      }
      return { code: 0, stdout: '', stderr: '' }
    },
    spawn: (opts) => spawnSupervisedProcess({
      command: process.execPath,
      args: [opts.command, ...opts.args],
      cwd: dir,
      env: { ...process.env, ...(opts.env ?? {}) },
      lifetime: 'session',
      closeRequest: 'stdin-end-and-sigterm',
      direct: true,
    }),
  }

  const adapter = createDialectAcpAdapter('antigravity', {
    remote,
    defaultCwd: '/home/dev',
    env: { AGY_APP_DATA_DIR: 'antigravity' },
  })
  try {
    const cat = await adapter.catalog!()
    assert.equal(cat.source, 'runtime')
    assert.equal(cat.model, 'gemini-4-carbon')
    assert.equal(cat.effort, 'medium')
    assert.deepEqual(cat.models[0]?.efforts, ['low', 'medium', 'high'])
    assert.ok(cleanupScripts.some((s) => s.includes(probeSid) && s.includes('antigravity')), 'must remotely clean up fallback probe session')
  } finally {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Local Linux Antigravity falls back to main --app-data-dir when isolated antigravity-cli probe fails auth', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-agy-local-fallback-'))
  const fakeAgy = join(dir, 'fake-local-agy.mjs')
  writeFileSync(
    fakeAgy,
    `#!/usr/bin/env node
import readline from 'node:readline'
const args = process.argv.slice(2)
const idx = args.indexOf('--app-data-dir')
const appDataDir = idx >= 0 ? args[idx + 1] : 'antigravity-cli'
const rl = readline.createInterface({ input: process.stdin })
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
rl.on('line', (line) => {
  if (!line.trim()) return
  const m = JSON.parse(line)
  if (!m.id) return
  if (m.method === 'initialize') {
    send({
      jsonrpc: '2.0', id: m.id, result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {}, list: {} } },
      }
    })
  } else if (m.method === 'session/new') {
    send({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'Authentication required' } })
  } else if (m.method === 'session/list') {
    send({ jsonrpc: '2.0', id: m.id, result: { sessions: appDataDir === 'antigravity' ? [{ sessionId: '11111111-2222-4333-8444-555555555555', cwd: ${JSON.stringify(dir)} }] : [] } })
  } else if (m.method === 'session/resume') {
    send({
      jsonrpc: '2.0', id: m.id, result: {
        sessionId: m.params.sessionId,
        models: {
          currentModelId: 'gemini-4-neon-high',
          availableModels: [
            { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
            { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
          ],
        },
      }
    })
  } else {
    send({ jsonrpc: '2.0', id: m.id, result: {} })
  }
})
`,
    'utf8',
  )
  chmodSync(fakeAgy, 0o755)

  const agySpec = getAcpAgentSpec('antigravity')!
  const adapter = createAcpAdapter(
    { command: process.execPath, args: [fakeAgy, 'acp', '--app-data-dir', 'antigravity'], env: { AGY_APP_DATA_DIR: 'antigravity' } },
    {
      dialectId: 'antigravity',
      agentSpec: agySpec,
      dialect: agySpec.dialect,
      directSpawn: true,
      idleReclaimMs: 0,
    },
  )
  try {
    const cat = await adapter.catalog!()
    assert.equal(cat.source, 'runtime')
    assert.deepEqual(cat.models.map((m) => m.id), ['gemini-4-neon'])
    assert.deepEqual(cat.models[0]?.efforts, ['low', 'high'])
  } finally {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Remote CodeBuddy ACP catalog uses isolated --no-session-persistence probe over SSH', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-cb-remote-'))
  const fakeCb = join(dir, 'fake-cb.mjs')
  const seenArgs: string[][] = []
  writeFileSync(
    fakeCb,
    `#!/usr/bin/env node
import readline from 'node:readline'
const rl = readline.createInterface({ input: process.stdin })
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
rl.on('line', (line) => {
  if (!line.trim()) return
  const m = JSON.parse(line)
  if (!m.id) return
  if (m.method === 'initialize') {
    send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } } })
  } else if (m.method === 'session/new') {
    send({
      jsonrpc: '2.0', id: m.id, result: {
        sessionId: 'cb-probe-1',
        models: { currentModelId: 'cb-pro', availableModels: [{ modelId: 'cb-pro', name: 'CodeBuddy Pro' }] },
      }
    })
  } else {
    send({ jsonrpc: '2.0', id: m.id, result: {} })
  }
})
`,
    'utf8',
  )
  chmodSync(fakeCb, 0o755)

  const remote: RemoteSpawnTransport = {
    id: 'mock-ssh-cb',
    label: 'remote-cb (mock)',
    which: async () => fakeCb,
    exec: async () => ({ code: 0, stdout: '', stderr: '' }),
    spawn: (opts) => {
      seenArgs.push([...opts.args])
      return spawnSupervisedProcess({
        command: process.execPath,
        args: [opts.command, ...opts.args],
        cwd: dir,
        env: { ...process.env, ...(opts.env ?? {}) },
        lifetime: 'one-shot',
        closeRequest: 'stdin-end-and-sigterm',
        direct: true,
      })
    },
  }

  const adapter = createDialectAcpAdapter('codebuddy', { remote, defaultCwd: '/home/dev' })
  try {
    const cat = await adapter.catalog!()
    assert.equal(cat.source, 'runtime')
    assert.deepEqual(cat.models.map((m) => m.id), ['cb-pro'])
    assert.ok(seenArgs.some((a) => a.includes('--no-session-persistence')), 'remote codebuddy probe must pass --no-session-persistence')
  } finally {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('isolated Antigravity uses its own raw model listing for open and live effort changes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-agy-model-'))
  const script = join(dir, 'fake agy.mjs')
  const log = join(dir, 'calls.log')
  writeFileSync(script, `
    import { appendFileSync } from 'node:fs'
    import { createInterface } from 'node:readline'
    const args = process.argv.slice(2)
    const record = value => appendFileSync(process.env.LOG, value + '\\n')
    if (args[0] === 'models') {
      record(args.join(' ') + ':' + (process.env.PERSONAL ?? 'isolated'))
      console.log('gemini-4-hydrogen-low  Hydrogen (Low)')
      console.log('gemini-4-hydrogen-high  Hydrogen (High)')
      console.log('standalone  Standalone')
      process.exit(0)
    }
    createInterface({ input: process.stdin }).on('line', line => {
      const { id, method, params } = JSON.parse(line)
      if (id === undefined) return
      let result = {}
      if (method === 'initialize') result = { protocolVersion: 1, agentCapabilities: {} }
      if (method === 'session/new') result = { sessionId: crypto.randomUUID(), models: { currentModelId: 'gemini-4-hydrogen-low' } }
      if (method === 'session/set_model') record(params.modelId)
      console.log(JSON.stringify({ jsonrpc: '2.0', id, result }))
    })
  `)
  const spec = getAcpAgentSpec('antigravity')!
  const adapter = createAcpAdapter(
    { command: process.execPath, args: [script, 'acp'], env: { PERSONAL: 'host' } },
    { dialectId: spec.id, agentSpec: spec, dialect: spec.dialect!, directSpawn: true, idleReclaimMs: 0 },
  )
  try {
    const sessionId = randomUUID()
    const session = await adapter.open({
      sessionId, cwd: dir, model: 'gemini-4-hydrogen', effort: 'high',
      botRuntime: {
        botId: 'project', botKind: 'project', executorEngine: 'antigravity', botToken: randomUUID(),
        mcpUrl: 'https://hub.example.com/mcp', memoryMcpUrl: 'https://hub.example.com/memory', externalMcpServers: [],
        expectedTools: [], expectedMemoryTools: [], isolated: true, strictMcp: true, permissionMode: 'read',
        rootDir: dir, homeDir: dir, configDir: dir, workspaceDir: dir, workingDir: dir,
        mcpConfigPath: join(dir, 'mcp.json'), allowedMcpServerNames: ['anywhere', 'anywhere-memory'],
        acpAppDataDir: 'aa-bot-test', acpAuthMode: 'host_oauth',
        isolatedEnv: { HOME: dir, LOG: log, PATH: process.env['PATH'] ?? '' },
      },
    })
    await adapter.configure!({ sessionId, effort: 'low' })
    await adapter.configure!({ sessionId, model: 'standalone' })
    assert.deepEqual(readFileSync(log, 'utf8').trim().split(/\r?\n/), [
      'models --app-data-dir aa-bot-test:isolated', 'gemini-4-hydrogen-high', 'gemini-4-hydrogen-low', 'standalone',
    ])
    await session.close()
  } finally {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('host_oauth isolated Antigravity preserves display names when seeded from host rawModels', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-agy-seed-name-'))
  const script = join(dir, 'fake-agy.mjs')
  const log = join(dir, 'calls.log')
  writeFileSync(script, `
    import { appendFileSync } from 'node:fs'
    import { createInterface } from 'node:readline'
    const args = process.argv.slice(2)
    const record = value => appendFileSync(process.env.LOG, value + '\\n')
    if (args[0] === 'models') {
      record(args.join(' ') + ':' + (process.env.PERSONAL ?? 'isolated'))
      process.exit(1)
    }
    createInterface({ input: process.stdin }).on('line', line => {
      const { id, method, params } = JSON.parse(line)
      if (id === undefined) return
      let result = {}
      if (method === 'initialize') result = { protocolVersion: 1, agentCapabilities: {} }
      if (method === 'session/new') {
        result = process.env.PERSONAL === 'host'
          ? {
              sessionId: crypto.randomUUID(),
              models: {
                currentModelId: 'gemini-4-hydrogen-low',
                availableModels: [
                  { modelId: 'gemini-4-hydrogen-low', name: 'Hydrogen (Low)' },
                  { modelId: 'gemini-4-hydrogen-high', name: 'Hydrogen (High)' },
                ],
              },
            }
          : { sessionId: crypto.randomUUID(), models: { currentModelId: 'gemini-4-hydrogen-low' } }
      }
      if (method === 'session/set_model') record(params.modelId)
      console.log(JSON.stringify({ jsonrpc: '2.0', id, result }))
    })
  `)
  const spec = getAcpAgentSpec('antigravity')!
  const adapter = createAcpAdapter(
    { command: process.execPath, args: [script, 'acp'], env: { PERSONAL: 'host', LOG: log } },
    { dialectId: spec.id, agentSpec: spec, dialect: spec.dialect!, directSpawn: true, idleReclaimMs: 0 },
  )
  try {
    const cat = await adapter.catalog!()
    assert.equal(cat.models.find((m) => m.id === 'gemini-4-hydrogen')?.name, 'Hydrogen')
    const sessionId = randomUUID()
    const session = await adapter.open({
      sessionId, cwd: dir, model: 'gemini-4-hydrogen', effort: 'high',
      botRuntime: {
        botId: 'project', botKind: 'project', executorEngine: 'antigravity', botToken: randomUUID(),
        mcpUrl: 'https://hub.example.com/mcp', memoryMcpUrl: 'https://hub.example.com/memory', externalMcpServers: [],
        expectedTools: [], expectedMemoryTools: [], isolated: true, strictMcp: true, permissionMode: 'read',
        rootDir: dir, homeDir: dir, configDir: dir, workspaceDir: dir, workingDir: dir,
        mcpConfigPath: join(dir, 'mcp.json'), allowedMcpServerNames: ['anywhere', 'anywhere-memory'],
        acpAppDataDir: 'aa-bot-seed', acpAuthMode: 'host_oauth',
        isolatedEnv: { HOME: dir, LOG: log, PATH: process.env['PATH'] ?? '' },
      },
    })
    const botHostModels = (session as unknown as { host: { listed: { models: Array<{ id: string; name?: string }> } } }).host.listed.models
    assert.equal(botHostModels.find((m) => m.id === 'gemini-4-hydrogen')?.name, 'Hydrogen')
    assert.deepEqual(readFileSync(log, 'utf8').trim().split(/\r?\n/), [
      'gemini-4-hydrogen-high',
    ])
    await session.close()
  } finally {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})
