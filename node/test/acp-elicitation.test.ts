import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SessionEventDraft } from '@anywhereai/protocol'
import { encodeAcpElicitationAnswers, parseAcpElicitationForm } from '../src/adapters/acp-elicitation.ts'
import { createAcpAdapter } from '../src/adapters/acp.ts'
import { getAcpAgentSpec } from '../src/adapters/acp-dialects.ts'

test('parseAcpElicitationForm + encodeAcpElicitationAnswers: Antigravity oneOf / items.anyOf + companion _other merging', () => {
  const parsed = parseAcpElicitationForm({
    sessionId: 'sess-1',
    toolCallId: 'call_2913083841364573476',
    mode: 'form',
    message: 'The agent has 3 questions.',
    requestedSchema: {
      type: 'object',
      properties: {
        q1: {
          type: 'string',
          title: '“全量测试”的任务范围与每题 repeat 次数？',
          oneOf: [
            { const: '1', title: '(Recommended) test_normal(168) + test_challenge(417) × 3' },
            { const: '2', title: 'test_normal(168) + test_challenge(417) × 1' },
            { const: '3', title: '仅 test_normal(168) × 3' },
          ],
        },
        q1_other: {
          type: 'string',
          title: 'Other',
          description: 'Optional free-form answer to: “全量测试”的任务范围与每题 repeat 次数？',
        },
        q2: {
          type: 'array',
          title: '“迁移实验（跑全量）”需要包含哪些目标？',
          items: {
            anyOf: [
              { const: '1', title: '(Recommended) 跨家族 Executor' },
              { const: '2', title: '同家族小模型 Executor' },
              { const: '3', title: '跨环境迁移 ALFWorld' },
            ],
          },
        },
        q2_other: {
          type: 'string',
          title: 'Other',
          description: 'Optional free-form answer to: “迁移实验（跑全量）”需要包含哪些目标？',
        },
        q3: {
          type: 'string',
          title: '基座对照与集群并行方式？',
          oneOf: [
            { const: '1', title: '(Recommended) 包含 4 组基座对照，并行提交' },
            { const: '2', title: '仅测 8 个训练权重 + no_plan' },
          ],
        },
        q3_other: {
          type: 'string',
          title: 'Other',
          description: 'Optional free-form answer to: 基座对照与集群并行方式？',
        },
      },
    },
  })

  assert.equal(parsed.callId, 'call_2913083841364573476')
  assert.equal(parsed.questions.length, 3, 'companion *_other fields must merge into their parent questions (3, not 6)')

  assert.deepEqual(parsed.questions[0], {
    id: 'q1',
    text: '“全量测试”的任务范围与每题 repeat 次数？',
    options: [
      { id: '1', label: '(Recommended) test_normal(168) + test_challenge(417) × 3' },
      { id: '2', label: 'test_normal(168) + test_challenge(417) × 1' },
      { id: '3', label: '仅 test_normal(168) × 3' },
    ],
    allowOther: true,
  })
  assert.deepEqual(parsed.questions[1], {
    id: 'q2',
    text: '“迁移实验（跑全量）”需要包含哪些目标？',
    options: [
      { id: '1', label: '(Recommended) 跨家族 Executor' },
      { id: '2', label: '同家族小模型 Executor' },
      { id: '3', label: '跨环境迁移 ALFWorld' },
    ],
    multi: true,
    allowOther: true,
  })
  assert.equal(parsed.questions[2]?.id, 'q3')
  assert.equal(parsed.questions[2]?.options.length, 2)
  assert.equal(parsed.questions[2]?.allowOther, true)

  // Answer mix: q1 picks option '1', q2 picks ['1','3'] + custom 'Gemma-4', q3 types custom only
  const encoded = encodeAcpElicitationAnswers(parsed, {
    q1: '1',
    q2: JSON.stringify(['1', '3', 'Gemma-4']),
    q3: '先跑单台验证',
  })
  assert.deepEqual(encoded, {
    q1: '1',
    q2: ['1', '3'],
    q2_other: 'Gemma-4',
    q3_other: '先跑单台验证',
  })

  // Multi-select with custom-only answer omits q2 array and writes q2_other
  const customOnly = encodeAcpElicitationAnswers(parsed, {
    q2: JSON.stringify(['仅测 ALFWorld']),
  })
  assert.deepEqual(customOnly, { q2_other: '仅测 ALFWorld' })
})

test('parseAcpElicitationForm handles enum/enumNames, items.enum, boolean, number, required _other, and non-choice _other safely', () => {
  const parsed = parseAcpElicitationForm({
    message: 'Configure deploy',
    requestedSchema: {
      type: 'object',
      required: ['strict_other'],
      properties: {
        env: {
          type: 'string',
          title: 'Environment',
          description: 'Target deployment environment',
          enum: ['staging', 'prod'],
          enumNames: ['Staging', 'Production'],
        },
        tags: {
          type: 'array',
          title: 'Tags',
          items: { type: 'string', enum: ['fast', 'safe'] },
        },
        strict: {
          type: 'string',
          title: 'Strict pick',
          enum: ['a', 'b'],
        },
        strict_other: {
          type: 'string',
          title: 'Required justification',
        },
        note: { type: 'string', title: 'Note' },
        note_other: { type: 'string', title: 'Secondary note' },
        confirm: { type: 'boolean', title: 'Proceed?' },
        retries: { type: 'integer', title: 'Retry count' },
      },
    },
  })

  assert.deepEqual(
    parsed.questions.map((q) => q.id),
    ['env', 'tags', 'strict', 'strict_other', 'note', 'note_other', 'confirm', 'retries'],
    'required _other and non-choice _other must NOT be collapsed',
  )
  assert.equal(parsed.questions[0]?.header, 'Environment')
  assert.equal(parsed.questions[0]?.text, 'Target deployment environment')
  assert.equal(parsed.questions[0]?.allowOther, false)
  assert.deepEqual(parsed.questions[0]?.options, [
    { id: 'staging', label: 'Staging' },
    { id: 'prod', label: 'Production' },
  ])
  assert.equal(parsed.questions[1]?.multi, true)
  assert.equal(parsed.questions[1]?.allowOther, false)
  assert.deepEqual(parsed.questions[6]?.options, [
    { id: 'true', label: 'Yes' },
    { id: 'false', label: 'No' },
  ])
  assert.equal(parsed.questions[6]?.allowOther, false)

  const content = encodeAcpElicitationAnswers(parsed, {
    env: 'prod',
    tags: JSON.stringify(['fast', 'safe']),
    strict: 'a',
    strict_other: 'audit',
    note: 'hello',
    note_other: 'world',
    confirm: 'true',
    retries: '3',
  })
  assert.deepEqual(content, {
    env: 'prod',
    tags: ['fast', 'safe'],
    strict: 'a',
    strict_other: 'audit',
    note: 'hello',
    note_other: 'world',
    confirm: true,
    retries: 3,
  })
})

test('ACP adapter end-to-end: Antigravity elicitation/create renders merged options and sends typed content + _other back', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-acp-elicit-'))
  const fakeAgy = join(dir, 'fake-agy.mjs')
  writeFileSync(
    fakeAgy,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
let promptId = null
rl.on('line', (line) => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') {
    send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } })
  } else if (m.method === 'session/new') {
    send({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'agy-s1' } })
  } else if (m.method === 'session/prompt') {
    promptId = m.id
    send({
      jsonrpc: '2.0', id: 'elicit-1', method: 'elicitation/create',
      params: {
        sessionId: 'agy-s1',
        toolCallId: 'call_ask_42',
        mode: 'form',
        message: 'The agent has 2 questions.',
        requestedSchema: {
          type: 'object',
          properties: {
            q1: {
              type: 'string',
              title: 'Pick fruit?',
              oneOf: [
                { const: '1', title: '(Recommended) Apple' },
                { const: '2', title: 'Banana' },
              ],
            },
            q1_other: { type: 'string', title: 'Other', description: 'Optional free-form answer to: Pick fruit?' },
            q2: {
              type: 'array',
              title: 'Pick colors?',
              items: {
                anyOf: [
                  { const: '1', title: 'Red' },
                  { const: '2', title: 'Blue' },
                ],
              },
            },
            q2_other: { type: 'string', title: 'Other', description: 'Optional free-form answer to: Pick colors?' },
          },
        },
      },
    })
  } else if (m.id === 'elicit-1') {
    send({
      jsonrpc: '2.0', method: 'session/update',
      params: {
        sessionId: 'agy-s1',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'RESULT:' + JSON.stringify(m.result) } },
      },
    })
    send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } })
  } else if (m.id !== undefined) {
    send({ jsonrpc: '2.0', id: m.id, result: {} })
  }
})
`,
    'utf8',
  )
  chmodSync(fakeAgy, 0o755)

  const agySpec = getAcpAgentSpec('antigravity')!
  const adapter = createAcpAdapter(
    { command: process.execPath, args: [fakeAgy] },
    { dialectId: 'antigravity', agentSpec: agySpec, dialect: agySpec.dialect, directSpawn: true, idleReclaimMs: 0 },
  )
  const events: SessionEventDraft[] = []
  try {
    const s = await adapter.open({ sessionId: 's-elicit', cwd: dir, mode: 'full' })
    s.onEvent((e) => {
      events.push(e)
      if (e.kind === 'app_request' && e.requestKind === 'question') {
        assert.equal(e.callId, 'call_ask_42')
        assert.equal(e.questions?.length, 2)
        assert.deepEqual(e.questions?.[0]?.options.map((o) => [o.id, o.label]), [['1', '(Recommended) Apple'], ['2', 'Banana']])
        assert.equal(e.questions?.[0]?.allowOther, true)
        assert.equal(e.questions?.[1]?.multi, true)
        assert.deepEqual(e.questions?.[1]?.options.map((o) => [o.id, o.label]), [['1', 'Red'], ['2', 'Blue']])
        assert.equal(e.questions?.[1]?.allowOther, true)
        void s.answer(e.requestId, {
          answers: {
            q1: 'Mango',
            q2: JSON.stringify(['1', 'Purple']),
          },
        })
      }
    })
    await s.prompt('in-1', 'ask me')
    const deadline = Date.now() + 5_000
    while (!events.some((e) => e.kind === 'turn_ended') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20))
    }
    const text = events.filter((e) => e.kind === 'text_delta').map((e) => e.text).join('')
    assert.ok(text.startsWith('RESULT:'), `expected RESULT echo, got: ${text}`)
    const wireResp = JSON.parse(text.slice('RESULT:'.length))
    assert.deepEqual(wireResp, {
      action: 'accept',
      content: {
        q1_other: 'Mango',
        q2: ['1'],
        q2_other: 'Purple',
      },
    })
    await s.close()
  } finally {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ACP adapter: question-style session/request_permission exposes selectable questions and accepts answers map', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'aa-acp-qperm-'))
  const fakeAgy = join(dir, 'fake-agy-perm.mjs')
  writeFileSync(
    fakeAgy,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin })
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n')
let promptId = null
rl.on('line', (line) => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') {
    send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } })
  } else if (m.method === 'session/new') {
    send({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'agy-s2' } })
  } else if (m.method === 'session/prompt') {
    promptId = m.id
    send({
      jsonrpc: '2.0', id: 500, method: 'session/request_permission',
      params: {
        sessionId: 'agy-s2',
        toolCall: { toolCallId: 'interaction_q1', title: 'Which color?' },
        options: [
          { optionId: 'blue', kind: 'allow_once', name: 'Blue' },
          { optionId: 'red', kind: 'allow_once', name: 'Red' },
        ],
      },
    })
  } else if (m.id === 500) {
    send({
      jsonrpc: '2.0', method: 'session/update',
      params: {
        sessionId: 'agy-s2',
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'PICKED:' + JSON.stringify(m.result) } },
      },
    })
    send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } })
  } else if (m.id !== undefined) {
    send({ jsonrpc: '2.0', id: m.id, result: {} })
  }
})
`,
    'utf8',
  )
  chmodSync(fakeAgy, 0o755)

  const agySpec = getAcpAgentSpec('antigravity')!
  const adapter = createAcpAdapter(
    { command: process.execPath, args: [fakeAgy] },
    { dialectId: 'antigravity', agentSpec: agySpec, dialect: agySpec.dialect, directSpawn: true, idleReclaimMs: 0 },
  )
  const events: SessionEventDraft[] = []
  try {
    const s = await adapter.open({ sessionId: 's-qperm', cwd: dir, mode: 'full' })
    s.onEvent((e) => {
      events.push(e)
      if (e.kind === 'app_request' && e.requestKind === 'question') {
        assert.deepEqual(e.questions, [{
          id: 'q1',
          text: 'Which color?',
          options: [{ id: 'blue', label: 'Blue' }, { id: 'red', label: 'Red' }],
          allowOther: false,
        }])
        void s.answer(e.requestId, { answers: { q1: 'red' } })
      }
    })
    await s.prompt('in-1', 'ask')
    const deadline = Date.now() + 5_000
    while (!events.some((e) => e.kind === 'turn_ended') && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20))
    }
    const text = events.filter((e) => e.kind === 'text_delta').map((e) => e.text).join('')
    assert.equal(text, 'PICKED:{"outcome":{"outcome":"selected","optionId":"red"}}')
    await s.close()
  } finally {
    await adapter.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
})
