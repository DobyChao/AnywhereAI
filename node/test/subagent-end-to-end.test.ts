/**
 * End-to-end regression tests for connected-agent subagent handling across:
 *  1. ACP (Antigravity `invoke_subagent`, tool name vs display title, `listSubagents()`, local child transcript tailing, `parentToolCallId` routing, `task_started.childSessionId`).
 *  2. Claude SDK (`Agent`/`Task` subagent registration without `system:task_started`, foreground `tool_result` settling `activity: 'inactive'`, and `toolParents` preservation during background tasks).
 *  3. Codex (`codexSubagentMetaFromThread` camelCase `threadSpawn`, `collabAgentToolCall` completed `receivers` emitted via `tool_call_input`, `subagent.spawn` carrying `receivers`).
 *  4. Discovery / Transcript Import (Claude `subagents/agent-*.jsonl`, Codex child rollout, Antigravity `brain/<childConvId>` child transcript).
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Query as ClaudeSdkQuery, SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { SessionEventDraftSchema, type SessionEventDraft } from '@anywhereai/protocol'
import { createAcpAdapter } from '../src/adapters/acp.ts'
import { createClaudeAdapter } from '../src/adapters/claude.ts'
import { codexSubagentMetaFromThread, createCodexAdapter } from '../src/adapters/codex.ts'
import {
  findAntigravityTranscriptFile,
  findClaudeTranscriptFile,
  importAntigravityTranscript,
  importClaudeTranscript,
  importCodexRollout,
  lookupAntigravitySessionMeta,
  resetTranscriptImportCache,
} from '../src/discovery/transcript-import.ts'

const waitFor = async (pred: () => boolean, ms = 5000, label = 'timeout') => {
  const t = Date.now()
  while (!pred()) {
    if (Date.now() - t > ms) throw new Error(label)
    await new Promise((r) => setTimeout(r, 20))
  }
}

test('ACP (Antigravity): preserves invoke_subagent tool name over title, links child, tails local child transcript, and exposes listSubagents()', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-acp-subagent-'))
  const agyHome = join(root, 'home')
  const childConvId = 'conv-sub-42'
  const childLogsDir = join(agyHome, '.gemini', 'antigravity', 'brain', childConvId, '.system_generated', 'logs')
  mkdirSync(childLogsDir, { recursive: true })
  const childTranscript = join(childLogsDir, 'transcript.jsonl')

  // Fake ACP server emitting invoke_subagent with display title "Codebase Researcher", then parentToolCallId update
  const fakeScript = join(root, 'fake-agy-acp.mjs')
  writeFileSync(
    fakeScript,
    `
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
const notify = (sid, update) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update } })

rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } })
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-parent-1' } })
  } else if (msg.method === 'session/prompt') {
    const sid = msg.params.sessionId
    notify(sid, {
      sessionUpdate: 'tool_call',
      toolCallId: 'call_sub_1',
      name: 'invoke_subagent',
      title: 'Codebase Researcher',
      kind: 'other',
      status: 'in_progress',
      rawInput: { TypeName: 'research', Role: 'Codebase Researcher', Prompt: 'Inspect inspector subagent wiring' },
    })
    notify(sid, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call_sub_1',
      status: 'completed',
      content: [{ type: 'text', text: 'Subagent started with conversationId: ${childConvId}' }],
    })
    // Also verify an explicit ACP task_started with childSessionId + parentToolCallId nested stream
    notify(sid, {
      sessionUpdate: 'tool_call',
      toolCallId: 'call_direct_2',
      name: 'Agent',
      title: 'Quick Audit',
      kind: 'other',
      status: 'in_progress',
      rawInput: { description: 'Quick Audit', prompt: 'Check files' },
    })
    notify(sid, {
      sessionUpdate: 'agent_message_chunk',
      parentToolCallId: 'call_direct_2',
      content: { type: 'text', text: 'Direct ACP child token' },
    })
    notify(sid, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call_direct_2',
      status: 'completed',
      content: [{ type: 'text', text: 'Audit done' }],
    })
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
  }
})
`,
    'utf8',
  )

  const prevHome = process.env['AA_ANTIGRAVITY_HOME']
  process.env['AA_ANTIGRAVITY_HOME'] = agyHome
  const adapter = createAcpAdapter({ command: process.execPath, args: [fakeScript] }, { dialectId: 'antigravity', directSpawn: true })
  try {
    const s = await adapter.open({ sessionId: 'ses_agy_sub', cwd: root, mode: 'full' })
    const evs: SessionEventDraft[] = []
    s.onEvent((e) => evs.push(e))

    // Seed the child transcript BEFORE prompt completes so the local tailer picks up live steps immediately
    writeFileSync(
      childTranscript,
      [
        JSON.stringify({
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          model: 'gemini-3-pro',
          thinking: 'Checking Inspector.tsx',
          tool_calls: [{ id: 'sub_tc_1', name: 'read_file', args: { Path: '/repo/Inspector.tsx' } }],
          status: 'RUNNING',
          created_at: new Date().toISOString(),
        }),
        JSON.stringify({
          source: 'MODEL',
          type: 'GENERIC',
          content: 'export function Inspector() {}',
          status: 'DONE',
          created_at: new Date().toISOString(),
        }),
        JSON.stringify({
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          content: 'Found root cause in Inspector.tsx.',
          tool_calls: [],
          status: 'DONE',
          created_at: new Date().toISOString(),
        }),
      ].join('\n') + '\n',
      'utf8',
    )

    await s.prompt('00000000-0000-4000-8000-000000000101', 'delegate research')
    await waitFor(() => evs.some((e) => e.kind === 'turn_ended'), 4000, 'parent turn ended')

    // 1. invoke_subagent tool name is NOT overwritten by display title "Codebase Researcher"
    const invokeStart = evs.find((e) => e.kind === 'tool_call_started' && e.callId === 'call_sub_1') as any
    assert.ok(invokeStart, 'invoke_subagent tool_call_started emitted')
    assert.equal(invokeStart.tool, 'invoke_subagent', 'canonical tool name preserved')
    assert.equal(invokeStart.title, 'Codebase Researcher', 'human title preserved separately')

    // 2. session_linked + task_started linked to conv-sub-42
    assert.ok(evs.some((e) => e.kind === 'session_linked' && e.child === childConvId))
    const ts = evs.find((e) => e.kind === 'task_started' && e.taskId === childConvId) as any
    assert.ok(ts && ts.taskType === 'agent' && ts.toolCallId === 'call_sub_1' && ts.childSessionId === childConvId)

    // 3. parentToolCallId routed direct ACP child chunk into agentPath: ['call_direct_2']
    assert.ok(
      evs.some((e) => e.kind === 'text_delta' && e.text === 'Direct ACP child token' && e.agentPath.join('/') === 'call_direct_2'),
      'parentToolCallId routes ACP child updates to child agentPath',
    )

    // 4. Local Antigravity child transcript tailer streamed child reasoning, tool call, and reply into agentPath: [childConvId]
    await waitFor(
      () => evs.some((e) => e.kind === 'text_delta' && e.agentPath[0] === childConvId && e.text.includes('Found root cause')),
      4000,
      'child transcript tailed',
    )
    assert.ok(evs.some((e) => e.kind === 'reasoning' && e.agentPath[0] === childConvId))
    assert.ok(evs.some((e) => e.kind === 'tool_call_started' && e.agentPath[0] === childConvId && e.tool === 'read_file'))

    // 5. listSubagents exposes both subagents
    const cat = await s.listSubagents!()
    assert.equal(cat.supported, true)
    assert.ok(cat.subagents.some((x) => x.id === childConvId && x.name === 'Codebase Researcher'))
    assert.ok(cat.subagents.some((x) => x.id === 'call_direct_2' && x.activity === 'inactive'))

    // 6. All emitted events pass strict protocol schema validation
    for (const e of evs) assert.equal(SessionEventDraftSchema.safeParse(e).success, true, `schema valid: ${e.kind}`)
    await s.close()
  } finally {
    if (prevHome === undefined) delete process.env['AA_ANTIGRAVITY_HOME']
    else process.env['AA_ANTIGRAVITY_HOME'] = prevHome
    await adapter.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('Claude SDK: tracks Agent subagents without system:task_started, settles on tool_result, and preserves toolParents during active bg tasks', async () => {
  let pushEvent!: (msg: Record<string, unknown>) => void
  let endStream!: () => void
  const fakeQueryImpl = (({ prompt }: any): ClaudeSdkQuery => {
    void (async () => { for await (const _ of prompt) { /* drain */ } })()
    const queue: Record<string, unknown>[] = []
    let waiter: ((r: IteratorResult<SDKMessage>) => void) | undefined
    let closed = false
    pushEvent = (msg) => {
      if (closed) return
      if (waiter) { const w = waiter; waiter = undefined; w({ value: msg as unknown as SDKMessage, done: false }) }
      else queue.push(msg)
    }
    endStream = () => {
      closed = true
      if (waiter) { const w = waiter; waiter = undefined; w({ value: undefined as unknown as SDKMessage, done: true }) }
    }
    return {
      async next() {
        if (queue.length > 0) return { value: queue.shift() as unknown as SDKMessage, done: false }
        if (closed) return { value: undefined as unknown as SDKMessage, done: true }
        return new Promise((r) => { waiter = r })
      },
      async return() { endStream(); return { value: undefined, done: true } },
      async throw(e: unknown) { endStream(); throw e },
      [Symbol.asyncIterator]() { return this },
      interrupt: async () => undefined,
      setModel: async () => undefined,
      setPermissionMode: async () => undefined,
      supportedModels: async () => [],
      close: () => endStream(),
    } as unknown as ClaudeSdkQuery
  }) as any

  const adapter = createClaudeAdapter({ command: 'claude' }, { transport: 'sdk', queryImpl: fakeQueryImpl })
  const session = await adapter.open({ sessionId: 'ses_claude_sub', cwd: tmpdir(), mode: 'full' })
  const events: SessionEventDraft[] = []
  session.onEvent((e) => events.push(e))

  await session.prompt('00000000-0000-4000-8000-000000000102', 'run subagent')
  // Foreground Agent tool call WITHOUT system:task_started
  pushEvent({
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'tu_fg', name: 'Agent', input: { description: 'Audit routes', prompt: 'Check routes' } }],
    },
  })
  pushEvent({
    type: 'assistant',
    parent_tool_use_id: 'tu_fg',
    message: { role: 'assistant', content: [{ type: 'text', text: 'Inspecting router.ts' }] },
  })
  await new Promise((r) => setTimeout(r, 20))
  const mid = await session.listSubagents!()
  assert.equal(mid.supported, true)
  assert.deepEqual(mid.subagents.map((x) => [x.id, x.name, x.activity]), [['tu_fg', 'Audit routes', 'running']])

  // Foreground tool_result completes tu_fg -> activity settles to 'inactive' even without task_notification
  pushEvent({
    type: 'user',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_fg', content: 'All routes clean' }] },
  })
  await new Promise((r) => setTimeout(r, 20))
  const settled = await session.listSubagents!()
  assert.deepEqual(settled.subagents.map((x) => [x.id, x.activity]), [['tu_fg', 'inactive']])

  // Background task stays alive across `result` -> toolParents keeps depth-2 parent mapping intact
  pushEvent({
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'tu_bg_outer', name: 'Agent', input: { description: 'Outer bg', run_in_background: true } }],
    },
  })
  pushEvent({ type: 'system', subtype: 'task_started', task_id: 'tsk_bg', task_type: 'local_agent', tool_use_id: 'tu_bg_outer', background: true, description: 'Outer bg' })
  pushEvent({
    type: 'assistant',
    parent_tool_use_id: 'tu_bg_outer',
    message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_bg_inner', name: 'Agent', input: { description: 'Inner' } }] },
  })
  // Root turn yields/completes while tsk_bg is still running
  pushEvent({ type: 'result', subtype: 'success', is_error: false })
  // Late depth-2 child message arrives AFTER root result
  pushEvent({
    type: 'assistant',
    parent_tool_use_id: 'tu_bg_inner',
    message: { role: 'assistant', content: [{ type: 'text', text: 'Depth-2 still works' }] },
  })
  await new Promise((r) => setTimeout(r, 25))

  assert.ok(
    events.some((e) => e.kind === 'text_delta' && e.text === 'Depth-2 still works' && e.agentPath.join('/') === 'tu_bg_outer/tu_bg_inner'),
    'depth-2 agentPath preserved after root result while background task is active',
  )
  // session_linked emitted once per unique child (no duplicates between tool_call and task_started)
  assert.equal(events.filter((e) => e.kind === 'session_linked' && e.child === 'tu_bg_outer').length, 1)

  await session.close()
  await adapter.dispose()
})

test('Codex: camelCase threadSpawn meta + collabAgentToolCall completed receivers tool_call_input + subagent.spawn receivers', async () => {
  // 1. Unit test camelCase threadSpawn metadata
  assert.deepEqual(
    codexSubagentMetaFromThread({
      source: { subAgent: { threadSpawn: { parentThreadId: 'thr_root', agentNickname: 'Scout' } } },
    }),
    { parentThreadId: 'thr_root', name: 'Scout' },
  )

  // 2. Fake Codex app-server sending collabAgentToolCall with empty receivers on start, populated on completed
  const root = mkdtempSync(join(tmpdir(), 'aa-codex-collab-'))
  const fakeScript = join(root, 'fake-codex-collab.mjs')
  writeFileSync(
    fakeScript,
    `
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') send({ id: msg.id, result: {} })
  else if (msg.method === 'thread/start') send({ id: msg.id, result: { thread: { id: 'thr_parent_1' } } })
  else if (msg.method === 'turn/start') {
    const tid = msg.params.threadId
    send({ id: msg.id, result: { turn: { id: 'turn_1' } } })
    send({ method: 'turn/started', params: { threadId: tid, turn: { id: 'turn_1' } } })
    send({
      method: 'item/started',
      params: {
        threadId: tid,
        item: { id: 'collab_1', type: 'collabAgentToolCall', tool: 'spawnAgent', prompt: 'Audit API', receiver_thread_ids: [] },
      },
    })
    send({
      method: 'item/completed',
      params: {
        threadId: tid,
        item: { id: 'collab_1', type: 'collabAgentToolCall', tool: 'spawnAgent', prompt: 'Audit API', status: 'completed', receiver_thread_ids: ['thr_child_9'] },
      },
    })
    send({ method: 'turn/completed', params: { threadId: tid, turn: { id: 'turn_1', status: 'completed' } } })
  }
})
`,
    'utf8',
  )

  const adapter = createCodexAdapter({ command: process.execPath, args: [fakeScript] })
  try {
    const s = await adapter.open({ sessionId: 'ses_cx_collab', cwd: root })
    const evs: SessionEventDraft[] = []
    s.onEvent((e) => evs.push(e))
    await s.prompt('00000000-0000-4000-8000-000000000103', 'spawn child')
    await waitFor(() => evs.some((e) => e.kind === 'turn_ended'), 4000, 'codex turn ended')

    const inputUpdate = evs.find((e) => e.kind === 'tool_call_input' && e.callId === 'collab_1') as any
    assert.ok(inputUpdate, 'collabAgentToolCall completion emits tool_call_input with populated receivers')
    assert.deepEqual(JSON.parse(inputUpdate.input).receivers, ['thr_child_9'])

    const spawnTool = evs.find((e) => e.kind === 'tool_call_started' && e.tool === 'subagent.spawn') as any
    assert.ok(spawnTool)
    assert.deepEqual(JSON.parse(spawnTool.input).receivers, ['thr_child_9'])
    await s.close()
  } finally {
    await adapter.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})

test('Transcript import replays child subagent transcripts for Claude, Codex, and Antigravity', () => {
  resetTranscriptImportCache()
  const root = mkdtempSync(join(tmpdir(), 'aa-import-subagent-'))
  try {
    // 1. Claude Code transcript + subagents/agent-<id>.jsonl
    const claudeDir = join(root, 'claude')
    const claudeRef = 'claude-sess-1'
    mkdirSync(join(claudeDir, claudeRef, 'subagents'), { recursive: true })
    const claudeParent = join(claudeDir, `${claudeRef}.jsonl`)
    writeFileSync(
      join(claudeDir, claudeRef, 'subagents', 'agent-a1b2c3.jsonl'),
      [
        JSON.stringify({
          type: 'assistant',
          isSidechain: true,
          timestamp: '2026-12-18T10:00:02.000Z',
          message: { role: 'assistant', content: [{ type: 'text', text: 'Child inspected auth.ts' }] },
        }),
      ].join('\n') + '\n',
      'utf8',
    )
    writeFileSync(
      claudeParent,
      [
        JSON.stringify({ type: 'user', timestamp: '2026-12-18T10:00:00.000Z', message: { role: 'user', content: 'Check auth' } }),
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-12-18T10:00:01.000Z',
          message: {
            role: 'assistant',
            content: [{ type: 'tool_use', id: 'tu_cl_1', name: 'Agent', input: { description: 'Inspect auth', prompt: 'Check auth.ts' } }],
          },
        }),
        JSON.stringify({
          type: 'user',
          timestamp: '2026-12-18T10:00:03.000Z',
          toolUseResult: { agentId: 'a1b2c3', status: 'completed' },
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_cl_1', content: 'Auth is clean' }] },
        }),
        JSON.stringify({
          type: 'assistant',
          timestamp: '2026-12-18T10:00:04.000Z',
          message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done.' }] },
        }),
      ].join('\n') + '\n',
      'utf8',
    )
    const claudeBatch = importClaudeTranscript(claudeParent, { sessionId: 'ses_cl', engineRef: claudeRef, includeAll: true })
    assert.ok(claudeBatch.events.some((e) => e.kind === 'session_linked' && e.child === 'tu_cl_1'))
    assert.ok(claudeBatch.events.some((e) => e.kind === 'task_started' && e.taskType === 'agent' && e.childSessionId === 'tu_cl_1'))
    assert.ok(
      claudeBatch.events.some((e) => e.kind === 'text_delta' && e.agentPath.join('/') === 'tu_cl_1' && e.text.includes('Child inspected auth.ts')),
      'Claude child subagent transcript replayed under agentPath',
    )

    // 2. Codex rollout + sibling child rollout
    const codexDir = join(root, 'codex', '2026', '12', '18')
    mkdirSync(codexDir, { recursive: true })
    const codexParent = join(codexDir, 'rollout-2026-12-18-thr-parent.jsonl')
    writeFileSync(
      join(codexDir, 'rollout-2026-12-18-thr-sub-7.jsonl'),
      [
        JSON.stringify({ type: 'session_meta', timestamp: '2026-12-18T10:01:02.000Z', payload: { id: 'thr-sub-7', model: 'gpt-5-codex' } }),
        JSON.stringify({ type: 'response_item', timestamp: '2026-12-18T10:01:03.000Z', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Codex child verified tests' }] } }),
        JSON.stringify({ type: 'event_msg', timestamp: '2026-12-18T10:01:04.000Z', payload: { type: 'task_complete' } }),
      ].join('\n') + '\n',
      'utf8',
    )
    writeFileSync(
      codexParent,
      [
        JSON.stringify({ type: 'session_meta', timestamp: '2026-12-18T10:01:00.000Z', payload: { id: 'thr-parent', cwd: root } }),
        JSON.stringify({ type: 'response_item', timestamp: '2026-12-18T10:01:00.500Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Run checks' }] } }),
        JSON.stringify({ type: 'response_item', timestamp: '2026-12-18T10:01:01.000Z', payload: { type: 'function_call', call_id: 'cx_c1', name: 'spawn_agent', arguments: JSON.stringify({ prompt: 'Verify tests', agent_role: 'explorer' }) } }),
        JSON.stringify({ type: 'response_item', timestamp: '2026-12-18T10:01:01.500Z', payload: { type: 'function_call_output', call_id: 'cx_c1', output: JSON.stringify({ agent_id: 'thr-sub-7' }) } }),
        JSON.stringify({ type: 'response_item', timestamp: '2026-12-18T10:01:05.000Z', payload: { type: 'function_call', call_id: 'cx_c2', name: 'wait', arguments: JSON.stringify({ ids: ['thr-sub-7'] }) } }),
        JSON.stringify({ type: 'response_item', timestamp: '2026-12-18T10:01:06.000Z', payload: { type: 'function_call_output', call_id: 'cx_c2', output: JSON.stringify({ 'thr-sub-7': { status: 'completed', message: 'All green' } }) } }),
        JSON.stringify({ type: 'event_msg', timestamp: '2026-12-18T10:01:07.000Z', payload: { type: 'task_complete' } }),
      ].join('\n') + '\n',
      'utf8',
    )
    const codexBatch = importCodexRollout(codexParent, { sessionId: 'ses_cx', engineRef: 'thr-parent', includeAll: true })
    assert.ok(codexBatch.events.some((e) => e.kind === 'session_linked' && e.child === 'thr-sub-7'))
    assert.ok(codexBatch.events.some((e) => e.kind === 'task_started' && e.taskType === 'agent' && e.childSessionId === 'thr-sub-7'))
    assert.ok(
      codexBatch.events.some((e) => e.kind === 'text_delta' && e.agentPath.join('/') === 'thr-sub-7' && e.text.includes('Codex child verified tests')),
      'Codex child rollout replayed under agentPath',
    )

    // 3. Antigravity transcript + child brain/<convId>/transcript.jsonl
    const agyStore = join(root, '.gemini', 'antigravity')
    const agyParentDir = join(agyStore, 'brain', 'agy-parent', '.system_generated', 'logs')
    const agyChildDir = join(agyStore, 'brain', 'agy-sub-5', '.system_generated', 'logs')
    mkdirSync(agyParentDir, { recursive: true })
    mkdirSync(agyChildDir, { recursive: true })
    writeFileSync(
      join(agyChildDir, 'transcript.jsonl'),
      [
        JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Antigravity child summary', tool_calls: [], status: 'DONE', created_at: '2026-12-18T10:02:02.000Z' }),
      ].join('\n') + '\n',
      'utf8',
    )
    const agyParentFile = join(agyParentDir, 'transcript.jsonl')
    writeFileSync(
      agyParentFile,
      [
        JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>Research bug</USER_REQUEST>', created_at: '2026-12-18T10:02:00.000Z' }),
        JSON.stringify({
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          tool_calls: [{ id: 'agy_tc_1', name: 'invoke_subagent', args: { TypeName: 'research', Role: 'Researcher', Prompt: 'Research bug' } }],
          status: 'RUNNING',
          created_at: '2026-12-18T10:02:01.000Z',
        }),
        JSON.stringify({ source: 'MODEL', type: 'GENERIC', content: 'Subagent started with conversationId: agy-sub-5', status: 'DONE', created_at: '2026-12-18T10:02:01.500Z' }),
        JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'All set.', tool_calls: [], status: 'DONE', created_at: '2026-12-18T10:02:05.000Z' }),
      ].join('\n') + '\n',
      'utf8',
    )
    const agyBatch = importAntigravityTranscript(agyParentFile, { sessionId: 'ses_agy', engineRef: 'agy-parent', includeAll: true })
    assert.ok(agyBatch.events.some((e) => e.kind === 'session_linked' && e.child === 'agy-sub-5'))
    assert.ok(agyBatch.events.some((e) => e.kind === 'task_started' && e.taskType === 'agent' && e.childSessionId === 'agy-sub-5'))
    assert.ok(
      agyBatch.events.some((e) => e.kind === 'text_delta' && e.agentPath.join('/') === 'agy-sub-5' && e.text.includes('Antigravity child summary')),
      'Antigravity child transcript replayed under agentPath',
    )

    for (const batch of [claudeBatch, codexBatch, agyBatch]) {
      for (const ev of batch.events) {
        assert.equal(SessionEventDraftSchema.safeParse(ev).success, true, `valid imported event: ${ev.kind}`)
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Security & import resilience: path traversal rejected, incremental Turn 2 seq invariant, cycles/fan-out bounded, Claude subagents cache invalidates on append', () => {
  resetTranscriptImportCache()
  const root = mkdtempSync(join(tmpdir(), 'aa-import-hardening-'))
  try {
    // 1. Path traversal rejection across Antigravity & Claude lookup helpers
    const agyHome = join(root, 'home')
    const escapeLogs = join(agyHome, '.gemini', 'antigravity', '.system_generated', 'logs')
    mkdirSync(escapeLogs, { recursive: true })
    writeFileSync(join(escapeLogs, 'transcript.jsonl'), '{"source":"MODEL","type":"PLANNER_RESPONSE","content":"SECRET"}\n', 'utf8')
    assert.equal(findAntigravityTranscriptFile(agyHome, '..'), undefined, 'rejects ".." traversal')
    assert.equal(findAntigravityTranscriptFile(agyHome, '.'), undefined, 'rejects "." segment')
    assert.equal(findAntigravityTranscriptFile(agyHome, '../.system_generated'), undefined, 'rejects slash traversal')
    assert.equal(findAntigravityTranscriptFile(agyHome, 'safe-id', '..'), undefined, 'rejects unsafe sourceStore')
    assert.equal(lookupAntigravitySessionMeta(agyHome, '..'), undefined, 'rejects unsafe engineRef in meta lookup')
    assert.equal(findClaudeTranscriptFile(root, '..'), undefined, 'rejects ".." in findClaudeTranscriptFile')

    // 2. Antigravity incremental Turn 1 -> Turn 2 catch-up NEVER drops Turn 2 or duplicates Turn 1 child events
    const agyStore = join(root, 'store', '.gemini', 'antigravity')
    const agyParentDir = join(agyStore, 'brain', 'agy-p2', '.system_generated', 'logs')
    const agyChildDir = join(agyStore, 'brain', 'agy-c2', '.system_generated', 'logs')
    const agyGrandDir = join(agyStore, 'brain', 'agy-g2', '.system_generated', 'logs')
    mkdirSync(agyParentDir, { recursive: true })
    mkdirSync(agyChildDir, { recursive: true })
    mkdirSync(agyGrandDir, { recursive: true })
    // Cyclic child <-> grandchild reference must terminate cleanly without infinite loop
    writeFileSync(
      join(agyChildDir, 'transcript.jsonl'),
      [
        JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Child turn 1 work', tool_calls: [{ id: 'gc1', name: 'invoke_subagent', args: { Role: 'Leaf', Prompt: 'Sub' } }], status: 'RUNNING', created_at: '2026-12-18T11:00:02.000Z' }),
        JSON.stringify({ source: 'MODEL', type: 'GENERIC', content: '{"conversationId":"agy-g2"}', status: 'DONE', created_at: '2026-12-18T11:00:02.500Z' }),
        JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Child finished', tool_calls: [], status: 'DONE', created_at: '2026-12-18T11:00:03.000Z' }),
      ].join('\n') + '\n',
      'utf8',
    )
    writeFileSync(
      join(agyGrandDir, 'transcript.jsonl'),
      [
        JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Grandchild work', tool_calls: [{ id: 'cyc1', name: 'invoke_subagent', args: { Role: 'Cycle' } }], status: 'RUNNING', created_at: '2026-12-18T11:00:02.600Z' }),
        JSON.stringify({ source: 'MODEL', type: 'GENERIC', content: '{"conversationId":"agy-c2"}', status: 'DONE', created_at: '2026-12-18T11:00:02.700Z' }),
        JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Grandchild done', tool_calls: [], status: 'DONE', created_at: '2026-12-18T11:00:02.800Z' }),
      ].join('\n') + '\n',
      'utf8',
    )
    const agyParentFile = join(agyParentDir, 'transcript.jsonl')
    writeFileSync(
      agyParentFile,
      [
        JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>Turn 1</USER_REQUEST>', created_at: '2026-12-18T11:00:00.000Z' }),
        JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [{ id: 'p_tc1', name: 'invoke_subagent', args: { Role: 'Worker', Prompt: 'Do work' } }], status: 'RUNNING', created_at: '2026-12-18T11:00:01.000Z' }),
        JSON.stringify({ source: 'MODEL', type: 'GENERIC', content: '{"conversationId":"agy-c2"}', status: 'DONE', created_at: '2026-12-18T11:00:01.500Z' }),
        JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Turn 1 answer', tool_calls: [], status: 'DONE', created_at: '2026-12-18T11:00:04.000Z' }),
      ].join('\n') + '\n',
      'utf8',
    )
    const agyT1 = importAntigravityTranscript(agyParentFile, { sessionId: 'ses_agy2', engineRef: 'agy-p2', includeAll: true })
    assert.ok(agyT1.events.some((e) => e.kind === 'text_delta' && e.agentPath.join('/') === 'agy-c2/agy-g2' && e.text.includes('Grandchild done')))
    const maxSeqT1 = agyT1.nextSourceSeq
    // Now append Turn 2 to parent transcript and run incremental catch-up with afterSourceSeq = maxSeqT1
    appendFileSync(
      agyParentFile,
      [
        JSON.stringify({ source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>Turn 2 question</USER_REQUEST>', created_at: '2026-12-18T11:01:00.000Z' }),
        JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Turn 2 answer', tool_calls: [], status: 'DONE', created_at: '2026-12-18T11:01:05.000Z' }),
      ].join('\n') + '\n',
      'utf8',
    )
    const agyT2Catchup = importAntigravityTranscript(agyParentFile, { sessionId: 'ses_agy2', engineRef: 'agy-p2', afterSourceSeq: maxSeqT1 })
    assert.ok(agyT2Catchup.events.some((e) => e.kind === 'user_message' && e.input.includes('Turn 2 question')), 'Turn 2 user_message is NOT dropped on incremental catch-up')
    assert.ok(agyT2Catchup.events.some((e) => e.kind === 'text_delta' && e.agentPath.length === 0 && e.text.includes('Turn 2 answer')), 'Turn 2 answer is delivered')
    assert.equal(
      agyT2Catchup.events.some((e) => e.agentPath.length > 0 && e.agentPath[0] === 'agy-c2'),
      false,
      'Turn 1 child events are NOT re-emitted on Turn 2 catch-up',
    )

    // 3. Codex incremental Turn 1 -> Turn 2 catch-up preserves Turn 2 and does not duplicate Turn 1 child rollout
    const codexDir = join(root, 'codex', '2026', '12', '18')
    mkdirSync(codexDir, { recursive: true })
    const codexParent = join(codexDir, 'rollout-2026-12-18-thr-p2.jsonl')
    writeFileSync(
      join(codexDir, 'rollout-2026-12-18-thr-c2.jsonl'),
      [
        JSON.stringify({ type: 'response_item', timestamp: '2026-12-18T11:02:02.000Z', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Codex child turn 1' }] } }),
        JSON.stringify({ type: 'event_msg', timestamp: '2026-12-18T11:02:03.000Z', payload: { type: 'task_complete' } }),
      ].join('\n') + '\n',
      'utf8',
    )
    writeFileSync(
      codexParent,
      [
        JSON.stringify({ type: 'session_meta', timestamp: '2026-12-18T11:02:00.000Z', payload: { id: 'thr-p2', cwd: root } }),
        JSON.stringify({ type: 'response_item', timestamp: '2026-12-18T11:02:00.500Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Turn 1 prompt' }] } }),
        JSON.stringify({ type: 'response_item', timestamp: '2026-12-18T11:02:01.000Z', payload: { type: 'function_call', call_id: 'cx_p1', name: 'spawn_agent', arguments: JSON.stringify({ prompt: 'Sub' }) } }),
        JSON.stringify({ type: 'response_item', timestamp: '2026-12-18T11:02:01.500Z', payload: { type: 'function_call_output', call_id: 'cx_p1', output: JSON.stringify({ agent_id: 'thr-c2' }) } }),
        JSON.stringify({ type: 'event_msg', timestamp: '2026-12-18T11:02:04.000Z', payload: { type: 'task_complete' } }),
      ].join('\n') + '\n',
      'utf8',
    )
    const cxT1 = importCodexRollout(codexParent, { sessionId: 'ses_cx2', engineRef: 'thr-p2', includeAll: true })
    assert.ok(cxT1.events.some((e) => e.kind === 'text_delta' && e.agentPath.join('/') === 'thr-c2'))
    appendFileSync(
      codexParent,
      [
        JSON.stringify({ type: 'response_item', timestamp: '2026-12-18T11:03:00.000Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Turn 2 codex prompt' }] } }),
        JSON.stringify({ type: 'response_item', timestamp: '2026-12-18T11:03:01.000Z', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Turn 2 codex reply' }] } }),
        JSON.stringify({ type: 'event_msg', timestamp: '2026-12-18T11:03:02.000Z', payload: { type: 'task_complete' } }),
      ].join('\n') + '\n',
      'utf8',
    )
    const cxT2 = importCodexRollout(codexParent, { sessionId: 'ses_cx2', engineRef: 'thr-p2', afterSourceSeq: cxT1.nextSourceSeq })
    assert.ok(cxT2.events.some((e) => e.kind === 'user_message' && e.input.includes('Turn 2 codex prompt')))
    assert.ok(cxT2.events.some((e) => e.kind === 'text_delta' && e.agentPath.length === 0 && e.text.includes('Turn 2 codex reply')))
    assert.equal(cxT2.events.some((e) => e.agentPath.join('/') === 'thr-c2'), false, 'Turn 1 Codex child events not duplicated on Turn 2')

    // 4. Claude subagents/ in-place append invalidates cachedTranscriptImport and preserves parent source.seq
    const claudeDir = join(root, 'claude')
    const claudeRef = 'claude-sess-cache'
    mkdirSync(join(claudeDir, claudeRef, 'subagents'), { recursive: true })
    const claudeChildFile = join(claudeDir, claudeRef, 'subagents', 'agent-c999.jsonl')
    const claudeParent = join(claudeDir, `${claudeRef}.jsonl`)
    writeFileSync(
      claudeChildFile,
      JSON.stringify({ type: 'assistant', timestamp: '2026-12-18T11:04:02.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Step 1' }] } }) + '\n',
      'utf8',
    )
    writeFileSync(
      claudeParent,
      [
        JSON.stringify({ type: 'user', timestamp: '2026-12-18T11:04:00.000Z', message: { role: 'user', content: 'Go' } }),
        JSON.stringify({ type: 'assistant', timestamp: '2026-12-18T11:04:01.000Z', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_c999', name: 'Agent', input: { description: 'Work' } }] } }),
        JSON.stringify({ type: 'user', timestamp: '2026-12-18T11:04:03.000Z', toolUseResult: { agentId: 'c999' }, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_c999', content: 'Launched' }] } }),
      ].join('\n') + '\n',
      'utf8',
    )
    const cl1 = importClaudeTranscript(claudeParent, { sessionId: 'ses_cl2', engineRef: claudeRef, includeAll: true })
    assert.ok(cl1.events.some((e) => e.kind === 'text_delta' && e.agentPath.join('/') === 'tu_c999' && e.text === 'Step 1'))
    const toolEndSeq1 = cl1.events.find((e) => e.kind === 'tool_call_ended' && e.callId === 'tu_c999')?.source?.seq
    // Append in-place to the existing child file WITHOUT touching parent file or creating new files in subDir
    appendFileSync(
      claudeChildFile,
      JSON.stringify({ type: 'assistant', timestamp: '2026-12-18T11:04:04.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Step 2 appended' }] } }) + '\n',
      'utf8',
    )
    const cl2 = importClaudeTranscript(claudeParent, { sessionId: 'ses_cl2', engineRef: claudeRef, includeAll: true })
    assert.ok(cl2.events.some((e) => e.kind === 'text_delta' && e.agentPath.join('/') === 'tu_c999' && e.text === 'Step 2 appended'), 'cache invalidated on in-place child file append')
    const toolEndSeq2 = cl2.events.find((e) => e.kind === 'tool_call_ended' && e.callId === 'tu_c999')?.source?.seq
    assert.equal(toolEndSeq2, toolEndSeq1, 'parent tool_call_ended source.seq stays invariant when child transcript grows')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('ACP hardening: send_message tailer resume has zero duplicates, non-async Agent has no ghost duplicate row, close_agent settles status', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-acp-harden-'))
  const agyHome = join(root, 'home')
  const childConvId = 'conv-resume-77'
  const childLogsDir = join(agyHome, '.gemini', 'antigravity', 'brain', childConvId, '.system_generated', 'logs')
  mkdirSync(childLogsDir, { recursive: true })
  const childTranscript = join(childLogsDir, 'transcript.jsonl')
  writeFileSync(
    childTranscript,
    JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Turn 1 child answer', tool_calls: [], status: 'DONE' }) + '\n',
    'utf8',
  )

  const fakeAcp = join(root, 'fake-agy-harden.mjs')
  writeFileSync(
    fakeAcp,
    `
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
let turn = 0
rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') {
    send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: 'antigravity', version: '1.0.0' } } })
  } else if (msg.method === 'session/new') {
    send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'agy-harden-1' } })
  } else if (msg.method === 'session/prompt') {
    turn++
    const sid = msg.params.sessionId
    if (turn === 1) {
      // 1) Async invoke_subagent returning conv-resume-77
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc_inv', name: 'invoke_subagent', title: 'Spawn', status: 'in_progress', rawInput: { Role: 'Worker', Prompt: 'Check' } } } })
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc_inv', status: 'completed', content: [{ type: 'text', text: '{"conversationId":"${childConvId}"}' }] } } })
      // 2) Non-async Agent tool that returns agentId in output — must NOT create a ghost duplicate row
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc_sync_ag', name: 'Agent', title: 'Sync check', status: 'in_progress', rawInput: { description: 'Sync worker' } } } })
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc_sync_ag', status: 'completed', content: [{ type: 'text', text: 'Done. agentId: ag_external_99' }] } } })
      // 3) Traversal conversationId attempt must be ignored safely
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc_bad', name: 'invoke_subagent', title: 'Bad', status: 'in_progress', rawInput: { Role: 'Bad' } } } })
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc_bad', status: 'completed', content: [{ type: 'text', text: '{"conversationId":".."}' }] } } })
    } else if (turn === 2) {
      // Follow-up send_message wakes the child tailer after turn 1
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc_send', name: 'send_message', status: 'completed', rawInput: { Recipient: '${childConvId}', Message: 'Follow up' } } } })
    } else if (turn === 3) {
      // Close subagent settles status to stopped
      send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'tc_kill', name: 'manage_subagents', status: 'completed', rawInput: { Action: 'kill', ConversationIds: ['${childConvId}'] } } } })
    }
    send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
  }
})
`,
    'utf8',
  )

  const prevHome = process.env['AA_ANTIGRAVITY_HOME']
  process.env['AA_ANTIGRAVITY_HOME'] = agyHome
  const adapter = createAcpAdapter({ command: process.execPath, args: [fakeAcp] }, { dialectId: 'antigravity' })
  try {
    const s = await adapter.open({ sessionId: 'ses_acp_harden', cwd: root })
    const evs: SessionEventDraft[] = []
    s.onEvent((e) => evs.push(e))

    await s.prompt('00000000-0000-4000-8000-000000000201', 'turn 1')
    await waitFor(
      () => evs.some((e) => e.kind === 'text_delta' && e.agentPath.join('/') === childConvId && e.text.includes('Turn 1 child answer')),
      4000,
      'turn 1 child answer tailed',
    )

    // Non-async Agent tool must settle its single catalog entry without leaving tc_sync_ag stuck running
    const list1 = await s.listSubagents!()
    const syncEntries = list1.subagents.filter((x) => x.id === 'tc_sync_ag' || x.id === 'ag_external_99')
    assert.equal(syncEntries.length, 1, 'no ghost duplicate catalog entry for non-async Agent')
    assert.equal(syncEntries[0]!.activity, 'inactive', 'non-async Agent settled to inactive')

    // Wait for child turn 1 quiet settle (tailer stops), then append turn 2 and send_message
    await waitFor(
      () => evs.some((e) => e.kind === 'task_ended' && e.taskId === childConvId),
      4000,
      'child turn 1 finished',
    )
    appendFileSync(
      childTranscript,
      JSON.stringify({ source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'Turn 2 child answer', tool_calls: [], status: 'DONE' }) + '\n',
      'utf8',
    )
    await s.prompt('00000000-0000-4000-8000-000000000202', 'turn 2')
    await waitFor(
      () => evs.some((e) => e.kind === 'text_delta' && e.agentPath.join('/') === childConvId && e.text.includes('Turn 2 child answer')),
      4000,
      'turn 2 child answer tailed after send_message',
    )
    const turn1Count = evs.filter((e) => e.kind === 'text_delta' && e.agentPath.join('/') === childConvId && e.text.includes('Turn 1 child answer')).length
    assert.equal(turn1Count, 1, 're-attaching tailer after send_message MUST NOT replay Turn 1 duplicates')

    // Kill via manage_subagents settles status to inactive immediately
    await s.prompt('00000000-0000-4000-8000-000000000203', 'turn 3')
    await waitFor(() => evs.some((e) => e.kind === 'tool_call_ended' && e.callId === 'tc_kill'), 2000, 'kill tool ended')
    const list3 = await s.listSubagents!()
    const killedEntry = list3.subagents.find((x) => x.id === childConvId)
    assert.equal(killedEntry?.activity, 'inactive', 'manage_subagents kill settles child activity to inactive')

    await s.close()
  } finally {
    await adapter.dispose()
    if (prevHome === undefined) delete process.env['AA_ANTIGRAVITY_HOME']
    else process.env['AA_ANTIGRAVITY_HOME'] = prevHome
    rmSync(root, { recursive: true, force: true })
  }
})

test('Claude SDK hardening: protected toolParents eviction preserves active bg subagent across >512 ordinary tools and settles on abort/background_tasks_changed', async () => {
  const queue: SDKMessage[] = []
  let waiter: ((v: IteratorResult<SDKMessage>) => void) | undefined
  let ended = false
  const pushEvent = (msg: Record<string, unknown>) => {
    const m = msg as unknown as SDKMessage
    if (waiter) { const r = waiter; waiter = undefined; r({ value: m, done: false }) }
    else queue.push(m)
  }
  const fakeQuery = (() => {
    const it: AsyncIterator<SDKMessage> = {
      next: () => {
        if (queue.length > 0) return Promise.resolve({ value: queue.shift()!, done: false })
        if (ended) return Promise.resolve({ value: undefined as unknown as SDKMessage, done: true })
        return new Promise((resolve) => { waiter = resolve })
      },
    }
    return {
      [Symbol.asyncIterator]: () => it,
      close: () => { ended = true; waiter?.({ value: undefined as unknown as SDKMessage, done: true }); waiter = undefined },
      interrupt: async () => undefined,
      stopTask: async () => undefined,
      supportedCommands: async () => [],
      supportedModels: async () => [],
      mcpServerStatus: async () => [],
    } as unknown as ClaudeSdkQuery
  }) as unknown as NonNullable<Parameters<typeof createClaudeAdapter>[1]>['queryImpl']

  const adapter = createClaudeAdapter({ command: 'claude' }, { transport: 'sdk', queryImpl: fakeQuery })
  const session = await adapter.open({ sessionId: 'ses_cl_harden', cwd: process.cwd() })
  const events: SessionEventDraft[] = []
  session.onEvent((e) => events.push(e))

  pushEvent({ type: 'system', subtype: 'init', session_id: 'cl-harden-1', tools: ['Agent', 'Read'] })
  await session.prompt('00000000-0000-4000-8000-000000000204', 'spawn bg and flood tools')

  // Spawn an active background subagent + nested inner subagent FIRST
  pushEvent({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_bg_keep', name: 'Agent', input: { description: 'Long bg', run_in_background: true } }] },
  })
  pushEvent({ type: 'system', subtype: 'task_started', task_id: 'tsk_keep', task_type: 'local_agent', tool_use_id: 'tu_bg_keep', background: true, description: 'Long bg' })
  pushEvent({
    type: 'assistant',
    parent_tool_use_id: 'tu_bg_keep',
    message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_inner_keep', name: 'Agent', input: { description: 'Inner bg' } }] },
  })
  // Also start a foreground subagent without tool_result (to verify aborted result settles it)
  pushEvent({
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_fg_abort', name: 'Agent', input: { description: 'Fg abort' } }] },
  })
  // Flood 550 ordinary root tool calls WITHOUT results so toolParents exceeds 512 and triggers protected eviction
  const floodBlocks = Array.from({ length: 550 }, (_, idx) => ({ type: 'tool_use', id: `tu_ord_${idx}`, name: 'Read', input: { file_path: `/tmp/f${idx}` } }))
  pushEvent({ type: 'assistant', message: { role: 'assistant', content: floodBlocks } })

  // Turn aborts -> foreground tu_fg_abort must settle to inactive, while bg tu_bg_keep + tu_inner_keep survive eviction
  pushEvent({ type: 'result', subtype: 'error_during_execution', is_error: true, terminal_reason: 'aborted_by_user', result: 'Cancelled' })
  pushEvent({
    type: 'assistant',
    parent_tool_use_id: 'tu_inner_keep',
    message: { role: 'assistant', content: [{ type: 'text', text: 'Survived 550-tool eviction!' }] },
  })
  await new Promise((r) => setTimeout(r, 25))

  assert.ok(
    events.some((e) => e.kind === 'text_delta' && e.text === 'Survived 550-tool eviction!' && e.agentPath.join('/') === 'tu_bg_keep/tu_inner_keep'),
    'protected toolParents eviction preserves active bg subagent and nested path',
  )
  const listAfterAbort = await session.listSubagents!()
  assert.equal(listAfterAbort.subagents.find((x) => x.id === 'tu_fg_abort')?.activity, 'inactive', 'aborted foreground subagent settled to inactive')
  assert.equal(listAfterAbort.subagents.find((x) => x.id === 'tu_bg_keep')?.activity, 'running', 'active bg subagent stays running')

  // background_tasks_changed drops tsk_keep -> must settle tu_bg_keep to inactive
  pushEvent({ type: 'system', subtype: 'background_tasks_changed', tasks: [] })
  await new Promise((r) => setTimeout(r, 25))
  const listAfterBgEnd = await session.listSubagents!()
  assert.equal(listAfterBgEnd.subagents.find((x) => x.id === 'tu_bg_keep')?.activity, 'inactive', 'background_tasks_changed settles ended bg subagent')

  await session.close()
  await adapter.dispose()
})

test('Codex hardening: closeAgent settles active child and never revives closed/retired child; failed spawn does not create running child', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aa-codex-harden-'))
  const fakeScript = join(root, 'fake-codex-harden.mjs')
  writeFileSync(
    fakeScript,
    `
import { createInterface } from 'node:readline'
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
rl.on('line', (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.method === 'initialize') send({ id: msg.id, result: {} })
  else if (msg.method === 'thread/start') send({ id: msg.id, result: { thread: { id: 'thr_root_h' } } })
  else if (msg.method === 'turn/start') {
    const tid = msg.params.threadId
    send({ id: msg.id, result: { turn: { id: 'turn_h' } } })
    send({ method: 'turn/started', params: { threadId: tid, turn: { id: 'turn_h' } } })
    // 1) Normal spawn + close via closeAgent
    send({ method: 'item/completed', params: { threadId: tid, item: { id: 'c_spawn', type: 'collabAgentToolCall', tool: 'spawnAgent', status: 'completed', receiver_thread_ids: ['thr_child_close'] } } })
    send({ method: 'item/completed', params: { threadId: tid, item: { id: 'c_close', type: 'collabAgentToolCall', tool: 'closeAgent', status: 'completed', receiver_thread_ids: ['thr_child_close'] } } })
    // 2) Failed spawn must not register a running child
    send({ method: 'item/completed', params: { threadId: tid, item: { id: 'c_fail', type: 'collabAgentToolCall', tool: 'spawnAgent', status: 'failed', receiver_thread_ids: ['thr_child_failed'] } } })
    send({ method: 'turn/completed', params: { threadId: tid, turn: { id: 'turn_h', status: 'completed' } } })
  }
})
`,
    'utf8',
  )

  const adapter = createCodexAdapter({ command: process.execPath, args: [fakeScript] })
  try {
    const s = await adapter.open({ sessionId: 'ses_cx_harden', cwd: root })
    const evs: SessionEventDraft[] = []
    s.onEvent((e) => evs.push(e))
    await s.prompt('00000000-0000-4000-8000-000000000205', 'run')
    await waitFor(() => evs.some((e) => e.kind === 'turn_ended'), 4000, 'codex harden turn ended')

    const list = await s.listSubagents!()
    const closedEntry = list.subagents.find((x) => x.id === 'thr_child_close')
    assert.equal(closedEntry?.activity, 'inactive', 'closeAgent settles active child to inactive')
    assert.equal(list.subagents.find((x) => x.id === 'thr_child_failed'), undefined, 'failed spawn does not create catalog entry')
    assert.equal(evs.filter((e) => e.kind === 'task_started' && e.taskId === 'thr_child_close').length, 1, 'closeAgent does not emit duplicate task_started')
    assert.ok(evs.some((e) => e.kind === 'task_ended' && e.taskId === 'thr_child_close' && e.status === 'stopped'), 'closeAgent emits task_ended(stopped)')
    await s.close()
  } finally {
    await adapter.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})
