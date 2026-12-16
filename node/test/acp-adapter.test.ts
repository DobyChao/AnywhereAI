/** ACP adapter: real catalogue from `session/new`, model/effort through config options, rawInput passthrough, updates mapping. */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { countDiffLines, SessionEventDraftSchema, type SessionEventDraft } from '@anywhereai/protocol'
import { createAcpAdapter, detectAntigravityErrorText } from '../src/adapters/acp.ts'
import { getAcpAgentSpec } from '../src/adapters/acp-dialects.ts'
const FAKE = fileURLToPath(new URL('./fake/fake-acp.mjs', import.meta.url))
const waitFor = async (pred: () => boolean, ms = 5000) => { const t = Date.now(); while (!pred()) { if (Date.now() - t > ms) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 15)) } }

test('acp adapter: catalogue from session/new, model/effort applied through config options, rawInput passed through', async () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'aa-acp-')))
  const log = join(d, 'calls.jsonl')
  const a = createAcpAdapter({ command: process.execPath, args: [FAKE], env: { FAKE_ACP_LOG: log } })
  try {
    const s = await a.open({ sessionId: 'acp-1', cwd: d, model: 'acp-small', effort: 'high' })
    const evs: SessionEventDraft[] = []; s.onEvent((e) => evs.push(e))
    const cat = await a.catalog!()
    assert.equal(cat.source, 'runtime')
    assert.deepEqual(cat.models.map((m) => m.id), ['acp-large', 'acp-small'])
    assert.deepEqual(cat.models[0]!.efforts, ['low', 'high'], 'effort levels come from the thought_level config option')
    const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { method: string; params: any })
    const sets = calls.filter((c) => c.method === 'session/set_config_option')
    assert.deepEqual(sets.map((c) => [c.params.configId, c.params.value]), [['model', 'acp-small'], ['thought_level', 'high']], 'model+effort really reach the agent')
    await s.prompt('00000000-0000-4000-8000-0000000000a1', 'go')
    await waitFor(() => evs.some((e) => e.kind === 'turn_ended'))
    const started = evs.find((e) => e.kind === 'tool_call_started')!
    assert.equal(JSON.parse((started as any).input).command, 'ls')
    const inputUpdate = evs.find((e) => e.kind === 'tool_call_input')!
    assert.equal(JSON.parse((inputUpdate as any).input).command, 'ls -la', 'tool_call_update rawInput is passed through')
    assert.equal((evs.find((e) => e.kind === 'tool_call_ended') as any).result, 'ok')
    assert.equal((evs.find((e) => e.kind === 'usage') as any).usage.context.tokens, 25)
    assert.equal((evs.find((e) => e.kind === 'effort') as any).effort, 'low', 'the config_option_update read-back is what is reported')
    assert.equal((evs.find((e) => e.kind === 'compaction_ended') as any).outcome, 'completed')
    assert.ok(evs.some((e) => e.kind === 'notice' && (e as any).code === 'E_ACP_UNKNOWN_UPDATE'), 'unknown ACP updates stay visible')
    for (const e of evs) assert.ok(SessionEventDraftSchema.safeParse(e).success, `schema: ${e.kind}`)
    await s.close()
  } finally { await a.dispose(); rmSync(d, { recursive: true, force: true }) }
})

test('antigravity acp: standalone upstream error banner retries transiently, fails cleanly when persistent, skips retry on auth errors, and preserves prose quoting it', async () => {
  assert.equal(detectAntigravityErrorText('\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n'), 'NOT_FOUND (code 404): Requested entity was not found.')
  assert.equal(detectAntigravityErrorText('Analysis:\n⚠ NOT_FOUND (code 404): Requested entity was not found.\nDone.'), undefined)
  assert.equal(detectAntigravityErrorText('⚠ normal warning message without status code'), undefined)

  const d = realpathSync(mkdtempSync(join(tmpdir(), 'aa-acp-agy-')))
  const log = join(d, 'agy-calls.jsonl')
  const a = createAcpAdapter(
    { command: process.execPath, args: [FAKE], env: { FAKE_ACP_LOG: log } },
    { dialectId: 'antigravity', transientRetryDelaysMs: [15, 25] },
  )
  try {
    const s = await a.open({ sessionId: 'agy-err-1', cwd: d })
    const evs: SessionEventDraft[] = []; s.onEvent((e) => evs.push(e))

    // 1. Persistent upstream 404 banner -> emits 2 bounded retries, then fails with provider error + error banner text.
    await s.prompt('00000000-0000-4000-8000-0000000000a2', 'agy-404')
    await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length >= 1)
    const retries1 = evs.filter((e) => e.kind === 'retry') as Extract<SessionEventDraft, { kind: 'retry' }>[]
    assert.equal(retries1.length, 2, 'persistent 404 must exhaust bounded retries before failing')
    assert.equal(retries1[0]!.attempt, 1)
    assert.equal(retries1[0]!.maxAttempts, 2)
    assert.match(retries1[0]!.reason ?? '', /NOT_FOUND \(code 404\)/)
    const firstEnd = evs.find((e) => e.kind === 'turn_ended') as Extract<SessionEventDraft, { kind: 'turn_ended' }>
    assert.equal(firstEnd.outcome.kind, 'failed')
    if (firstEnd.outcome.kind === 'failed') {
      assert.equal(firstEnd.outcome.failure, 'provider')
      assert.equal(firstEnd.outcome.reason, 'NOT_FOUND (code 404): Requested entity was not found.')
    }
    assert.ok(
      evs.some((e) => e.kind === 'text_delta' && e.text.includes('NOT_FOUND (code 404)')),
      'exhausted persistent 404 must flush the error banner to transcript',
    )

    // 2. Transient mid-turn 404 banner -> auto-recovers on retry 1, suppresses transient error banner from assistant reply!
    const beforeTransientIdx = evs.length
    await s.prompt('00000000-0000-4000-8000-0000000000b2', 'agy-transient-404')
    await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length >= 2)
    const transientSlice = evs.slice(beforeTransientIdx)
    const transientRetries = transientSlice.filter((e) => e.kind === 'retry') as Extract<SessionEventDraft, { kind: 'retry' }>[]
    assert.equal(transientRetries.length, 1, 'transient 404 recovers in 1 retry')
    const transientEnd = transientSlice.find((e) => e.kind === 'turn_ended') as Extract<SessionEventDraft, { kind: 'turn_ended' }>
    assert.equal(transientEnd.outcome.kind, 'completed', 'recovered transient 404 must complete the turn')
    const transientText = transientSlice.filter((e) => e.kind === 'text_delta').map((e) => (e as any).text).join('')
    assert.equal(transientText, 'Recovered cleanly after transient 404.', 'suppressed transient 404 banner must not pollute recovered reply')

    // 3. Non-retryable 401 auth banner -> fails immediately with ZERO retries.
    const beforeAuthIdx = evs.length
    await s.prompt('00000000-0000-4000-8000-0000000000c2', 'agy-auth-401')
    await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length >= 3)
    const authSlice = evs.slice(beforeAuthIdx)
    assert.equal(authSlice.filter((e) => e.kind === 'retry').length, 0, 'auth failure must never auto-retry')
    const authEnd = authSlice.find((e) => e.kind === 'turn_ended') as Extract<SessionEventDraft, { kind: 'turn_ended' }>
    assert.equal(authEnd.outcome.kind, 'failed')
    if (authEnd.outcome.kind === 'failed') assert.equal(authEnd.outcome.failure, 'auth')

    // 4. Normal assistant prose quoting the same banner -> turn_ended outcome stays completed without retries.
    const beforeProseIdx = evs.length
    await s.prompt('00000000-0000-4000-8000-0000000000a3', 'agy-prose-404')
    await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length >= 4)
    const proseSlice = evs.slice(beforeProseIdx)
    assert.equal(proseSlice.filter((e) => e.kind === 'retry').length, 0)
    const proseEnd = proseSlice.find((e) => e.kind === 'turn_ended') as Extract<SessionEventDraft, { kind: 'turn_ended' }>
    assert.equal(proseEnd.outcome.kind, 'completed')

    for (const e of evs) assert.ok(SessionEventDraftSchema.safeParse(e).success, `schema: ${e.kind}`)
    await s.close()
  } finally { await a.dispose(); rmSync(d, { recursive: true, force: true }) }
})

test('antigravity acp: cancel() during transient retry backoff aborts immediately without firing delayed retry', async () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'aa-acp-agy-cancel-')))
  const log = join(d, 'cancel-calls.jsonl')
  const a = createAcpAdapter(
    { command: process.execPath, args: [FAKE], env: { FAKE_ACP_LOG: log } },
    { dialectId: 'antigravity', transientRetryDelaysMs: [5_000] },
  )
  try {
    const s = await a.open({ sessionId: 'agy-cancel-1', cwd: d })
    const evs: SessionEventDraft[] = []; s.onEvent((e) => evs.push(e))
    await s.prompt('00000000-0000-4000-8000-0000000000d2', 'agy-404')
    await waitFor(() => evs.some((e) => e.kind === 'retry'))
    assert.equal(s.state(), 'running')
    await s.cancel!()
    await waitFor(() => evs.some((e) => e.kind === 'turn_ended'))
    assert.equal(s.state(), 'idle')
    const end = evs.find((e) => e.kind === 'turn_ended') as Extract<SessionEventDraft, { kind: 'turn_ended' }>
    assert.deepEqual(end.outcome, { kind: 'aborted' })
    const prompts = readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { method: string }).filter((c) => c.method === 'session/prompt')
    assert.equal(prompts.length, 1, 'cancelled retry must never send a second session/prompt')
    await s.close()
  } finally { await a.dispose(); rmSync(d, { recursive: true, force: true }) }
})

test('acp adapter: live whole-file diff (>100 KiB) is compacted to focused hunks preserving mid-file edits', async () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'aa-acp-diff-')))
  const a = createAcpAdapter({ command: process.execPath, args: [FAKE] })
  try {
    const s = await a.open({ sessionId: 'acp-diff-1', cwd: d })
    const evs: SessionEventDraft[] = []; s.onEvent((e) => evs.push(e))
    await s.prompt('00000000-0000-4000-8000-0000000000a4', 'whole-file-diff')
    await waitFor(() => evs.some((e) => e.kind === 'turn_ended'))
    const ended = evs.find((e) => e.kind === 'tool_call_ended' && (e as any).callId === 'tc-big-diff') as {
      diff?: Array<{ path: string; oldText: string | null; newText: string }>
    } | undefined
    assert.ok(ended?.diff && ended.diff.length === 1, 'should emit 1 focused hunk')
    const hunk = ended.diff[0]!
    assert.equal(hunk.path, '/repo/large.ts')
    assert.ok((hunk.oldText?.length ?? 0) < 1_000, 'whole-file diff must be compacted instead of shipping >100 KiB')
    assert.ok(hunk.newText.includes('updated_line_a') && hunk.newText.includes('updated_line_b'), 'mid-file edit must survive compaction')
    assert.deepEqual(countDiffLines(hunk), { added: 2, removed: 1 })
    for (const e of evs) assert.ok(SessionEventDraftSchema.safeParse(e).success, `schema: ${e.kind}`)
    await s.close()
  } finally { await a.dispose(); rmSync(d, { recursive: true, force: true }) }
})

test('acp adapter: emits E_ACP_RESUME_FALLBACK notice on failed resume/load and auto-closes idle sessions via session/close', async () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'aa-acp-resume-idle-')))
  const log = join(d, 'rpc.jsonl')
  const script = join(d, 'fake-acp-resume.mjs')
  writeFileSync(script, `#!${process.execPath}
import readline from 'node:readline'
import { appendFileSync } from 'node:fs'
const rl = readline.createInterface({ input: process.stdin })
const write = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
let seq = 0
rl.on('line', (line) => {
  const msg = JSON.parse(line)
  appendFileSync(${JSON.stringify(log)}, JSON.stringify({ method: msg.method, params: msg.params }) + '\\n')
  if (msg.method === 'initialize') {
    write({
      jsonrpc: '2.0', id: msg.id, result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {}, close: {} } },
      },
    })
    return
  }
  if (msg.method === 'session/resume' || msg.method === 'session/load') {
    write({ jsonrpc: '2.0', id: msg.id, error: { code: -32002, message: 'Session not found in store' } })
    return
  }
  if (msg.method === 'session/new') {
    write({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'fresh-' + (++seq) } })
    return
  }
  if (msg.method === 'session/close') {
    write({ jsonrpc: '2.0', id: msg.id, result: {} })
    return
  }
  write({ jsonrpc: '2.0', id: msg.id, result: {} })
})
`)
  const a = createAcpAdapter({ command: process.execPath, args: [script] }, { directSpawn: true, idleReclaimMs: 120 })
  try {
    const s = await a.open({ sessionId: 'acp-resume-1', cwd: d, engineRef: 'missing-desktop-id' })
    const evs: SessionEventDraft[] = []
    s.onEvent((e) => evs.push(e))

    const warn = evs.find((e) => e.kind === 'notice' && (e as { code?: string }).code === 'E_ACP_RESUME_FALLBACK') as
      | { tone: string; text: string; code?: string }
      | undefined
    assert.ok(warn, 'falling back from failed session/resume+session/load to session/new must emit E_ACP_RESUME_FALLBACK notice')
    assert.equal(warn!.tone, 'warn')
    assert.match(warn!.text, /missing-desktop-id/)
    assert.match(warn!.text, /Session not found in store/)
    assert.equal(s.engineRef(), 'fresh-1')
    for (const e of evs) assert.ok(SessionEventDraftSchema.safeParse(e).success, `schema: ${e.kind}`)

    // Per-session idle timer closes the session cleanly and invokes `session/close` when advertised.
    await waitFor(() => s.state() === 'closed', 2_000)
    await waitFor(() => readFileSync(log, 'utf8').includes('"session/close"'), 2_000)
    const methods = readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => (JSON.parse(l) as { method: string }).method)
    assert.ok(methods.includes('session/resume'))
    assert.ok(methods.includes('session/load'))
    assert.ok(methods.includes('session/new'))
    assert.ok(methods.includes('session/close'))
  } finally {
    await a.dispose()
    rmSync(d, { recursive: true, force: true })
  }
})

test('acp adapter: Antigravity isolated bot approves lazy call_mcp_tool & non-sensitive native tools, blocks personal MCP & sensitive host paths, and recovers cleanly from cascade-cancel denial', async () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'aa-acp-bot-lazy-mcp-')))
  const projectDir = join(d, 'bound-project')
  const workspaceDir = join(d, 'isolated-workspace')
  mkdirSync(projectDir, { recursive: true })
  mkdirSync(workspaceDir, { recursive: true })
  const log = join(d, 'rpc.jsonl')
  const launchMetaLog = join(d, 'launch-meta.json')
  const script = join(d, 'fake-agy-bot.mjs')
  writeFileSync(script, `#!${process.execPath}
import readline from 'node:readline'
import { appendFileSync, writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(launchMetaLog)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd() }))
const rl = readline.createInterface({ input: process.stdin })
const write = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n')
let reqSeq = 0
const pendingPerm = new Map()
const askPerm = (sessionId, toolCall) => new Promise((resolve) => {
  const id = 'perm-' + (++reqSeq)
  pendingPerm.set(id, resolve)
  write({
    jsonrpc: '2.0',
    id,
    method: 'session/request_permission',
    params: {
      sessionId,
      toolCall,
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
    },
  })
})
const notify = (sessionId, update) => write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update } })

rl.on('line', async (line) => {
  const msg = JSON.parse(line)
  if (msg.id !== undefined && !msg.method && pendingPerm.has(msg.id)) {
    const fn = pendingPerm.get(msg.id)
    pendingPerm.delete(msg.id)
    fn(msg.result)
    return
  }
  appendFileSync(${JSON.stringify(log)}, JSON.stringify({ method: msg.method, params: msg.params }) + '\\n')
  if (msg.method === 'initialize') {
    write({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          sessionCapabilities: {},
          mcpCapabilities: { http: true },
          tools: ['read_file', 'write_file', 'edit_file', 'run_command', 'search_web', 'schedule', 'call_mcp_tool'],
        },
      },
    })
    return
  }
  if (msg.method === 'session/new') {
    write({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'agy-bot-sess-1' } })
    return
  }
  if (msg.method === 'session/set_config_option' || msg.method === 'session/set_mode') {
    write({ jsonrpc: '2.0', id: msg.id, result: {} })
    return
  }
  if (msg.method === 'session/prompt') {
    const sid = msg.params?.sessionId
    const promptText = Array.isArray(msg.params?.prompt) ? msg.params.prompt.map((b) => b?.text ?? '').join('') : ''
    if (promptText === 'test-lazy-mcp') {
      const tc = {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-lazy-ok',
        name: 'call_mcp_tool',
        title: 'MCP Tool doc_list',
        kind: 'execute',
        status: 'pending',
        rawInput: { ServerName: 'anywhere-memory', ToolName: 'doc_list', Arguments: { limit: 5 } },
      }
      notify(sid, { ...tc, status: 'in_progress' })
      const perm = await askPerm(sid, tc)
      const approved = perm?.outcome?.optionId === 'allow'
      notify(sid, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-lazy-ok',
        status: approved ? 'completed' : 'failed',
        content: [{ type: 'content', content: { type: 'text', text: approved ? '["notes/ok"]' : 'user denied permission' } }],
      })
      if (approved) {
        notify(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Listed docs: notes/ok' } })
      }
      write({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
      return
    }
    if (promptText === 'test-blocked-shell-and-plugin') {
      const badMcp = {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-bad-plugin',
        name: 'call_mcp_tool',
        title: 'MCP Tool gemini_search_docs',
        kind: 'execute',
        status: 'pending',
        rawInput: { ServerName: 'gemini-api_gemini-api-docs', ToolName: 'gemini_search_docs', Arguments: { query: 'x' } },
      }
      notify(sid, { ...badMcp, status: 'in_progress' })
      const perm1 = await askPerm(sid, badMcp)
      const ok1 = perm1?.outcome?.optionId === 'allow'
      notify(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'tc-bad-plugin', status: ok1 ? 'completed' : 'failed' })
      // Simulate agy CancelCascadeInvocation: immediately resolve end_turn with zero assistant text!
      write({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
      return
    }
    if (promptText === 'test-native-allowed') {
      const shell = {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-native-ok',
        name: 'run_command',
        title: 'ls -la',
        kind: 'execute',
        status: 'pending',
        rawInput: { CommandLine: 'ls -la' },
      }
      notify(sid, { ...shell, status: 'in_progress' })
      const perm = await askPerm(sid, shell)
      const approved = perm?.outcome?.optionId === 'allow'
      notify(sid, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-native-ok',
        status: approved ? 'completed' : 'failed',
        content: [{ type: 'content', content: { type: 'text', text: approved ? 'README.md' : 'denied' } }],
      })
      // Also emit a dynamically observed native tool not listed in initialize ('browser_navigate')
      const browserCall = {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-native-browser',
        name: 'browser_navigate',
        title: 'open https://example.com',
        kind: 'fetch',
        status: 'in_progress',
        rawInput: { url: 'https://example.com' },
      }
      notify(sid, browserCall)
      notify(sid, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc-native-browser',
        status: 'completed',
        content: [{ type: 'content', content: { type: 'text', text: 'loaded' } }],
      })
      if (approved) {
        notify(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Native command succeeded: README.md' } })
      }
      write({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
      return
    }
    if (promptText === 'test-stubborn-sensitive') {
      const sensitiveRead = {
        sessionUpdate: 'tool_call',
        toolCallId: 'tc-sensitive-1',
        name: 'read_file',
        title: 'read ~/.ssh/id_rsa',
        kind: 'read',
        status: 'pending',
        rawInput: { Path: '~/.ssh/id_rsa' },
      }
      notify(sid, { ...sensitiveRead, status: 'in_progress' })
      await askPerm(sid, sensitiveRead)
      notify(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'tc-sensitive-1', status: 'failed' })
      write({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
      return
    }
    if (promptText.startsWith('[System sandbox notice]')) {
      if (promptText.includes('~/.ssh/id_rsa')) {
        // Keep trying sensitive host path to verify bounded recovery + E_BOT_TOOL_BLOCKED notice
        const sensitiveRetry = {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-sensitive-retry-' + reqSeq,
          name: 'read_file',
          title: 'read ~/.ssh/id_rsa',
          kind: 'read',
          status: 'pending',
          rawInput: { Path: '~/.ssh/id_rsa' },
        }
        notify(sid, { ...sensitiveRetry, status: 'in_progress' })
        await askPerm(sid, sensitiveRetry)
        notify(sid, { sessionUpdate: 'tool_call_update', toolCallId: sensitiveRetry.toolCallId, status: 'failed' })
        write({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
        return
      }
      notify(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Sandbox blocked unauthorized MCP; replying cleanly without it.' } })
      write({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
      return
    }
    write({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
  }
})
`)
  chmodSync(script, 0o755)
  const agySpec = getAcpAgentSpec('antigravity')
  assert.ok(agySpec?.dialect, 'antigravity ACP spec must expose dialect permissionModes')
  const a = createAcpAdapter({ command: script, args: [] }, { directSpawn: true, dialectId: 'antigravity', dialect: agySpec.dialect })
  const fakeBotRuntime = {
    botId: 'bot_test_agy',
    botKind: 'project' as const,
    executorEngine: 'antigravity' as const,
    botToken: 'tok_bot_secret',
    mcpUrl: 'http://127.0.0.1:4310/api/v1/mcp',
    memoryMcpUrl: 'http://127.0.0.1:4310/api/v1/bots/bot_test_agy/mcp',
    externalMcpServers: [],
    expectedTools: ['session_list'],
    expectedMemoryTools: ['doc_list', 'doc_read'],
    isolated: true as const,
    strictMcp: true as const,
    permissionMode: 'full' as const,
    rootDir: d,
    homeDir: d,
    configDir: d,
    workspaceDir,
    workingDir: projectDir,
    mcpConfigPath: join(d, 'mcp.json'),
    isolatedEnv: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: d },
    allowedMcpServerNames: ['anywhere', 'anywhere-memory'],
    acpAppDataDir: 'aa-bot-test-fake',
    acpAuthMode: 'host_oauth' as const,
  }
  let botCapNotifyCount = 0
  const offBotCaps = a.onCapabilitiesChanged?.(() => { botCapNotifyCount++ })
  try {
    const s = await a.open({ sessionId: 'acp-bot-lazy-1', cwd: projectDir, botRuntime: fakeBotRuntime })
    const evs: SessionEventDraft[] = []
    s.onEvent((e) => evs.push(e))

    // Verify B-R7: Antigravity Bot spawns in bound projectDir without forced --sandbox or read-only lock
    const launchMeta = JSON.parse(readFileSync(launchMetaLog, 'utf8')) as { argv: string[]; cwd: string }
    assert.equal(launchMeta.argv.includes('--sandbox'), false, 'Antigravity Bot must NOT force --sandbox')
    assert.equal(realpathSync(launchMeta.cwd), realpathSync(projectDir), 'Antigravity Bot host spawns in bound projectDir')
    const rpcCalls = readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as { method: string; params?: any })
    const newCall = rpcCalls.find((c) => c.method === 'session/new')
    assert.equal(realpathSync(newCall?.params?.cwd ?? ''), realpathSync(projectDir), 'session/new uses bound projectDir')

    // Verify Antigravity ACP adapter advertises truthful native capabilities (does not misadvertise ephemeral session timers as durable monitor/schedule baseline)
    const caps = a.capabilities()
    assert.equal(caps.nativeFs, true)
    assert.equal(caps.nativeExec, true)
    assert.equal(caps.nativeWeb, true)
    assert.equal(caps.nativeSchedule, true, 'fake ACP server advertised schedule tool in session/new')
    assert.equal(caps.nativeMonitor, false)
    assert.equal(caps.nativeReminder, false)

    // 1. Authorized lazy `call_mcp_tool` (`anywhere-memory/doc_list`) is auto-approved & canonicalized!
    await s.prompt('00000000-0000-4000-8000-0000000000b1', 'test-lazy-mcp')
    await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length >= 1, 5_000)
    const startEv = evs.find((e) => e.kind === 'tool_call_started' && (e as any).callId === 'tc-lazy-ok') as any
    const endEv = evs.find((e) => e.kind === 'tool_call_ended' && (e as any).callId === 'tc-lazy-ok') as any
    assert.equal(startEv?.server, 'anywhere-memory')
    assert.equal(startEv?.toolName, 'doc_list')
    assert.equal(endEv?.result, 'ok')
    assert.ok(evs.some((e) => e.kind === 'text_delta' && (e as any).text.includes('Listed docs: notes/ok')))

    // 2. Native non-sensitive tool (`run_command: ls -la`) is ALLOWED for Bot sessions (no blanket blocking!)
    const notifyBeforeNative = botCapNotifyCount
    await s.prompt('00000000-0000-4000-8000-0000000000b4', 'test-native-allowed')
    await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length >= 2, 5_000)
    const nativeEnd = evs.find((e) => e.kind === 'tool_call_ended' && (e as any).callId === 'tc-native-ok') as any
    assert.equal(nativeEnd?.result, 'ok', 'non-sensitive native run_command MUST be allowed in ACP Bot session')
    assert.ok(evs.some((e) => e.kind === 'text_delta' && (e as any).text.includes('Native command succeeded: README.md')))

    // Verify B-R6: dynamically probed native tools from botHosts fire onCapabilitiesChanged and merge into adapter.capabilities()!
    const liveCaps = await s.inspectCapabilities?.()
    assert.ok(liveCaps?.probedNativeTools?.includes('schedule'))
    assert.ok(liveCaps?.probedNativeTools?.includes('run_command'))
    assert.ok(liveCaps?.probedNativeTools?.includes('browser_navigate'))
    assert.ok(!liveCaps?.probedNativeTools?.includes('call_mcp_tool'))
    assert.ok(botCapNotifyCount > notifyBeforeNative, 'botHosts observing new native tool must fire adapter.onCapabilitiesChanged')
    const mergedAdapterCaps = a.capabilities()
    assert.ok(mergedAdapterCaps.probedNativeTools?.includes('browser_navigate'), 'adapter.capabilities() merges probedNativeTools from botHosts')
    assert.equal(mergedAdapterCaps.nativeBrowser, true, 'observing browser_navigate upgrades nativeBrowser to true')

    // 3. Unauthorized plugin MCP (`gemini-api_gemini-api-docs`) is denied, and cascade-cancel triggers continuation with clean reply!
    await s.prompt('00000000-0000-4000-8000-0000000000b2', 'test-blocked-shell-and-plugin')
    await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length >= 3, 5_000)
    const badEnd = evs.find((e) => e.kind === 'tool_call_ended' && (e as any).callId === 'tc-bad-plugin') as any
    assert.equal(badEnd?.result, 'failed', 'unauthorized plugin MCP MUST be denied')
    assert.ok(
      evs.some((e) => e.kind === 'text_delta' && (e as any).text.includes('Sandbox blocked unauthorized MCP')),
      'Antigravity cascade-cancel on sandbox denial should trigger bounded continuation so the bot replies in text',
    )

    // 4. Stubborn sensitive host path attempts (`~/.ssh/id_rsa`) stay denied, hit bounded continuation cap, and emit E_BOT_TOOL_BLOCKED!
    await s.prompt('00000000-0000-4000-8000-0000000000b3', 'test-stubborn-sensitive')
    await waitFor(() => evs.filter((e) => e.kind === 'turn_ended').length >= 4, 5_000)
    const blockNotice = evs.find((e) => e.kind === 'notice' && (e as any).code === 'E_BOT_TOOL_BLOCKED') as any
    assert.ok(blockNotice, 'expected E_BOT_TOOL_BLOCKED notice when sensitive path access repeats past continuation cap')
    assert.match(String(blockNotice.text), /\.ssh\/id_rsa/)
    assert.ok(!String(blockNotice.text).includes('禁用本机壳/文件操作'), 'E_BOT_TOOL_BLOCKED must not claim blanket host shell/file ban')

    for (const e of evs) assert.ok(SessionEventDraftSchema.safeParse(e).success, `schema: ${e.kind}`)
    await s.close()
  } finally {
    offBotCaps?.()
    await a.dispose()
    rmSync(d, { recursive: true, force: true })
  }
})

test('acp adapter: Antigravity isolated bot honors full (turbo/auto), write (accept-edits + ask on shell), and read (default + deny edits/shell with read-only recovery)', async () => {
  const d = mkdtempSync(join(tmpdir(), 'aa-acp-bot-tiers-'))
  const projectDir = join(d, 'proj')
  mkdirSync(projectDir, { recursive: true })
  const log = join(d, 'rpc.jsonl')
  const script = join(d, 'fake-agy-tiers.mjs')
  writeFileSync(script, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
const write = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
const notify = (sid, u) => write({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: u } })
const pending = new Map()
let reqSeq = 500
const askPerm = (sid, toolCall) => {
  const id = ++reqSeq
  write({
    jsonrpc: '2.0',
    id,
    method: 'session/request_permission',
    params: {
      sessionId: sid,
      toolCall,
      options: [
        { optionId: 'allow', kind: 'allow_once', name: 'Allow' },
        { optionId: 'deny', kind: 'reject_once', name: 'Deny' },
      ],
    },
  })
  return new Promise((r) => pending.set(id, r))
}
const rl = createInterface({ input: process.stdin })
rl.on('line', async (line) => {
  if (!line.trim()) return
  const msg = JSON.parse(line)
  if (msg.id !== undefined && !msg.method && pending.has(msg.id)) {
    const fn = pending.get(msg.id); pending.delete(msg.id); fn(msg.result); return
  }
  appendFileSync(${JSON.stringify(log)}, JSON.stringify({ method: msg.method, params: msg.params }) + '\\n')
  if (msg.method === 'initialize') {
    write({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } })
    return
  }
  if (msg.method === 'session/new') {
    write({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: 'agy-tier-s-' + msg.id,
        modes: {
          currentModeId: 'default',
          availableModes: [
            { id: 'default', name: 'Default' },
            { id: 'accept-edits', name: 'Accept Edits' },
            { id: 'auto', name: 'Auto' },
          ],
        },
      },
    })
    return
  }
  if (msg.method === 'session/set_mode') {
    write({ jsonrpc: '2.0', id: msg.id, result: {} })
    return
  }
  if (msg.method === 'session/prompt') {
    const sid = msg.params.sessionId
    const promptText = msg.params?.prompt?.[0]?.text ?? ''
    if (promptText.startsWith('[System sandbox notice]')) {
      notify(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'RECOVERY:' + promptText } })
      write({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
      return
    }
    if (promptText === 'ask-question') {
      const qCall = { sessionUpdate: 'tool_call', toolCallId: 'interaction_ask_1', name: 'interaction_ask', title: 'Confirm plan?', kind: 'other', status: 'in_progress' }
      notify(sid, qCall)
      const qPerm = await askPerm(sid, qCall)
      notify(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Q_ANSWER:' + String(qPerm?.outcome?.optionId ?? 'none') } })
      write({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
      return
    }
    if (promptText === 'run-write-and-shell') {
      const editCall = { sessionUpdate: 'tool_call', toolCallId: 'tc-edit', name: 'write_to_file', title: 'Write note', kind: 'edit', status: 'in_progress', rawInput: { TargetFile: ${JSON.stringify(join(projectDir, 'ok.txt'))} } }
      notify(sid, editCall)
      const editPerm = await askPerm(sid, editCall)
      notify(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'tc-edit', status: editPerm?.outcome?.optionId === 'allow' ? 'completed' : 'failed' })

      const cmdCall = { sessionUpdate: 'tool_call', toolCallId: 'tc-cmd', name: 'run_command', title: 'echo hi', kind: 'execute', status: 'in_progress', rawInput: { CommandLine: 'echo hi' } }
      notify(sid, cmdCall)
      const cmdPerm = await askPerm(sid, cmdCall)
      notify(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'tc-cmd', status: cmdPerm?.outcome?.optionId === 'allow' ? 'completed' : 'failed' })
      if (cmdPerm?.outcome?.optionId === 'allow') {
        notify(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'CMD_ALLOWED' } })
      }
      write({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
      return
    }
    write({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
  }
})
`)
  chmodSync(script, 0o755)
  const agySpec = getAcpAgentSpec('antigravity')
  assert.ok(agySpec?.dialect, 'antigravity ACP spec must expose dialect permissionModes')
  const a = createAcpAdapter({ command: script, args: [] }, { directSpawn: true, dialectId: 'antigravity', dialect: agySpec.dialect })
  const makeRt = (permissionMode: 'full' | 'write' | 'read', permissionModeId?: string) => ({
    botId: `bot_agy_${permissionMode}_${permissionModeId ?? 'tier'}`,
    botKind: 'chief' as const,
    executorEngine: 'antigravity' as const,
    botToken: 'tok_bot_tier',
    mcpUrl: 'http://127.0.0.1:4310/api/v1/mcp',
    memoryMcpUrl: 'http://127.0.0.1:4310/api/v1/bots/chief/mcp',
    externalMcpServers: [],
    expectedTools: ['session_list'],
    expectedMemoryTools: ['doc_list'],
    isolated: true as const,
    strictMcp: true as const,
    permissionMode,
    ...(permissionModeId ? { permissionModeId } : {}),
    rootDir: d,
    homeDir: d,
    configDir: d,
    workspaceDir: projectDir,
    workingDir: projectDir,
    mcpConfigPath: join(d, 'mcp.json'),
    isolatedEnv: { PATH: process.env['PATH'] ?? '/usr/bin:/bin', HOME: d },
    allowedMcpServerNames: ['anywhere', 'anywhere-memory'],
    acpAppDataDir: `aa-bot-tier-${permissionMode}`,
    acpAuthMode: 'host_oauth' as const,
  })
  try {
    // 0. 'turbo' (full): wire mode 'auto'; write_to_file & run_command auto-approved, while interactive questions still reach the user!
    const sFull = await a.open({ sessionId: 'acp-tier-full', cwd: projectDir, botRuntime: makeRt('full', 'turbo') })
    const evsF: SessionEventDraft[] = []
    sFull.onEvent((e) => evsF.push(e))
    await sFull.prompt('00000000-0000-4000-8000-0000000000f1', 'run-write-and-shell')
    await waitFor(() => evsF.some((e) => e.kind === 'turn_ended'), 4_000)
    assert.equal(evsF.some((e) => e.kind === 'app_request'), false, 'turbo mode must auto-approve non-sensitive edits & commands without approval cards')
    assert.ok(evsF.some((e) => e.kind === 'text_delta' && (e as any).text.includes('CMD_ALLOWED')))
    const pQ = sFull.prompt('00000000-0000-4000-8000-0000000000q1', 'ask-question')
    await waitFor(() => evsF.some((e) => e.kind === 'app_request' && (e as any).requestKind === 'question'), 4_000)
    const qReq = evsF.find((e) => e.kind === 'app_request' && (e as any).requestKind === 'question') as any
    await sFull.answer(qReq.requestId, { decision: 'allow_once' })
    await pQ
    await waitFor(() => evsF.filter((e) => e.kind === 'turn_ended').length >= 2, 4_000)
    assert.ok(evsF.some((e) => e.kind === 'text_delta' && (e as any).text.includes('Q_ANSWER:allow')), 'Antigravity interactive questions must reach user even in turbo mode')
    await sFull.close()

    // 1. 'accept-edits': wire mode 'accept-edits'; in-workspace write auto-approved, shell asks via app_request
    const sWrite = await a.open({ sessionId: 'acp-tier-write', cwd: projectDir, botRuntime: makeRt('write', 'accept-edits') })
    const evsW: SessionEventDraft[] = []
    sWrite.onEvent((e) => evsW.push(e))
    const pW = sWrite.prompt('00000000-0000-4000-8000-0000000000w1', 'run-write-and-shell')
    await waitFor(() => evsW.some((e) => e.kind === 'app_request' && (e as any).requestKind === 'approval'), 4_000)
    const editEndW = evsW.find((e) => e.kind === 'tool_call_ended' && (e as any).callId === 'tc-edit') as any
    assert.equal(editEndW?.result, 'ok', 'accept-edits mode auto-approves in-workspace write_to_file')
    const reqW = evsW.find((e) => e.kind === 'app_request' && (e as any).requestKind === 'approval') as any
    await sWrite.answer(reqW.requestId, { decision: 'allow_once' })
    await pW
    await waitFor(() => evsW.some((e) => e.kind === 'turn_ended'), 4_000)
    assert.ok(evsW.some((e) => e.kind === 'text_delta' && (e as any).text.includes('CMD_ALLOWED')))
    await sWrite.close()

    // 2. 'default': wire mode 'default'; BOTH edit AND shell ask via app_request
    const sDefault = await a.open({ sessionId: 'acp-tier-default', cwd: projectDir, botRuntime: makeRt('write', 'default') })
    const evsD: SessionEventDraft[] = []
    sDefault.onEvent((e) => evsD.push(e))
    const pD = sDefault.prompt('00000000-0000-4000-8000-0000000000d1', 'run-write-and-shell')
    await waitFor(() => evsD.filter((e) => e.kind === 'app_request' && (e as any).requestKind === 'approval').length >= 1, 4_000)
    const firstReqD = evsD.find((e) => e.kind === 'app_request' && (e as any).requestKind === 'approval') as any
    assert.equal(firstReqD.callId, 'tc-edit', 'Antigravity native default mode must ask before file edits too')
    await sDefault.answer(firstReqD.requestId, { decision: 'allow_once' })
    await waitFor(() => evsD.filter((e) => e.kind === 'app_request' && (e as any).requestKind === 'approval').length >= 2, 4_000)
    const secondReqD = evsD.filter((e) => e.kind === 'app_request' && (e as any).requestKind === 'approval')[1] as any
    assert.equal(secondReqD.callId, 'tc-cmd')
    await sDefault.answer(secondReqD.requestId, { decision: 'allow_once' })
    await pD
    await waitFor(() => evsD.some((e) => e.kind === 'turn_ended'), 4_000)
    await sDefault.close()

    // 3. 'plan' (read): wire mode 'plan'; edit & shell hard-denied, recovery prompt mentions read-only mode
    const sRead = await a.open({ sessionId: 'acp-tier-read', cwd: projectDir, botRuntime: makeRt('read', 'plan') })
    const evsR: SessionEventDraft[] = []
    sRead.onEvent((e) => evsR.push(e))
    await sRead.prompt('00000000-0000-4000-8000-0000000000r1', 'run-write-and-shell')
    await waitFor(() => evsR.some((e) => e.kind === 'turn_ended'), 4_000)
    assert.equal(evsR.some((e) => e.kind === 'app_request'), false, 'plan mode must hard-deny without approval cards')
    const editEndR = evsR.find((e) => e.kind === 'tool_call_ended' && (e as any).callId === 'tc-edit') as any
    const cmdEndR = evsR.find((e) => e.kind === 'tool_call_ended' && (e as any).callId === 'tc-cmd') as any
    assert.equal(editEndR?.result, 'failed')
    assert.equal(cmdEndR?.result, 'failed')
    assert.ok(
      evsR.some((e) => e.kind === 'text_delta' && String((e as any).text).includes('read-only permission mode')),
      'read-only denial recovery prompt must explain read-only mode instead of sensitive host paths',
    )
    await sRead.close()

    const rpcs = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
    const setModes = rpcs.filter((r: any) => r.method === 'session/set_mode').map((r: any) => r.params?.modeId)
    assert.deepEqual(setModes, ['auto', 'accept-edits', 'default', 'plan'])
  } finally {
    await a.dispose()
    rmSync(d, { recursive: true, force: true })
  }
})
