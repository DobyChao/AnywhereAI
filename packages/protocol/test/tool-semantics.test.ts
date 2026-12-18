import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  canonicalizeToolStart,
  classifyTool,
  compactDiffToHunks,
  composeFileDiffs,
  countDiffLines,
  deriveDiffs,
  extractSubagentIdsFromOutput,
  parsePatchToDiffs,
  subagentCallOf,
} from '../src/tool-semantics.ts'

describe('unified canonical tool semantics (DSH + Claude + Codex + ACP + MCP)', () => {
  it('classifies DSH native tools cleanly into canonical kinds and titles', () => {
    const read = canonicalizeToolStart('fs_read', { path: '/repo/src/app.ts', offset: 1, limit: 40 })
    assert.equal(read.toolKind, 'read')
    assert.equal(read.semantic.category, 'read')
    assert.equal(read.title, '/repo/src/app.ts')
    assert.deepEqual(read.locations, [{ path: '/repo/src/app.ts' }])

    const patch = canonicalizeToolStart('fs_patch', { path: '/repo/src/app.ts', old_string: 'a', new_string: 'b' })
    assert.equal(patch.toolKind, 'edit')
    assert.equal(patch.semantic.category, 'edit')
    assert.equal(patch.title, '/repo/src/app.ts')

    const bash = canonicalizeToolStart('bash_local', { command: 'npm test -- --grep smoke' })
    assert.equal(bash.toolKind, 'run')
    assert.equal(bash.semantic.category, 'shell')
    assert.equal(bash.title, 'npm test -- --grep smoke')

    const vault = canonicalizeToolStart('vault_write', { path: 'notes/plan.md', content: '# Plan' })
    assert.equal(vault.toolKind, 'edit')
    assert.equal(vault.semantic.category, 'write')
    assert.equal(vault.title, 'notes/plan.md')

    const sub = canonicalizeToolStart('subagent_spawn', { description: 'Audit mobile CSS' })
    assert.equal(sub.toolKind, 'other')
    assert.equal(sub.semantic.category, 'subagent')
    assert.equal(sub.title, 'Audit mobile CSS')
  })

  it('classifies Claude, Codex, ACP, and MCP tools consistently', () => {
    assert.equal(classifyTool('replace_file_content', { target_path: 'a.ts' }).kind, 'edit')
    assert.equal(classifyTool('execute_command', { command: 'git status' }).kind, 'run')
    assert.equal(classifyTool('codebase_search', { query: 'sessionStore' }).kind, 'search')
    assert.equal(classifyTool('TaskCreate', { todos: [] }).category, 'todo')

    const mcp = canonicalizeToolStart('mcp__anywhere__doc_write', { path: 'inbox/today.md' })
    assert.equal(mcp.server, 'anywhere')
    assert.equal(mcp.toolName, 'doc_write')
    assert.equal(mcp.semantic.category, 'mcp')
  })

  it('parses Codex Begin Patch and standard unified diffs into DiffFile[]', () => {
    const codexPatch = [
      '*** Begin Patch',
      '*** Update File: src/store.ts',
      '@@ -1,2 +1,2 @@',
      '-const x = 1',
      '+const x = 2',
      ' export { x }',
      '*** Add File: src/new.ts',
      '+export const ok = true',
      '*** End Patch',
    ].join('\n')
    const parsed = parsePatchToDiffs(codexPatch)
    assert.equal(parsed.length, 2)
    const [d0, d1] = parsed
    assert.ok(d0 && d1)
    assert.equal(d0.path, 'src/store.ts')
    assert.equal(d0.oldText, 'const x = 1\nexport { x }')
    assert.equal(d0.newText, 'const x = 2\nexport { x }')
    assert.equal(d1.path, 'src/new.ts')
    assert.equal(d1.oldText, null)
    assert.equal(d1.newText, 'export const ok = true')

    const viaDerive = deriveDiffs('apply_patch', { patch: codexPatch })
    assert.equal(viaDerive.length, 2)

    const unified = [
      'diff --git a/web/app.tsx b/web/app.tsx',
      '--- a/web/app.tsx',
      '+++ b/web/app.tsx',
      '@@ -10,2 +10,2 @@',
      '-oldLine()',
      '+newLine()',
      ' keep()',
    ].join('\n')
    const uDiffs = deriveDiffs('fileChange', { changes: [{ path: 'web/app.tsx', kind: 'update', diff: unified }] })
    assert.equal(uDiffs.length, 1)
    const [u0] = uDiffs
    assert.ok(u0)
    assert.equal(u0.path, 'web/app.tsx')
    assert.equal(u0.oldText, 'oldLine()\nkeep()')
    assert.equal(u0.newText, 'newLine()\nkeep()')
  })

  it('counts exact line diffs on large whole-file diffs without blowing up past 400 lines', () => {
    const base = Array.from({ length: 2_500 }, (_, i) => `const line_${i} = ${i};`)

    // 1) In-place 1-line edit on a 2,500-line file (2500*2500 = 6.25M > old 160k threshold)
    const editedSameLen = base.slice()
    editedSameLen[1_234] = 'const line_1234 = 9999;'
    assert.deepEqual(
      countDiffLines({ oldText: base.join('\n'), newText: editedSameLen.join('\n') }),
      { added: 1, removed: 1 },
    )

    // 2) Pure 3-line deletion on a 2,500-line file must NEVER report +2497 added
    const deletedThree = base.slice()
    deletedThree.splice(800, 3)
    assert.deepEqual(
      countDiffLines({ oldText: base.join('\n'), newText: deletedThree.join('\n') }),
      { added: 0, removed: 3 },
    )

    // 3) Two distant edits (near top and near bottom) must count only the 2 changed lines, not lines in between
    const twoDistant = base.slice()
    twoDistant[10] = 'const line_10 = -1;'
    twoDistant[2_489] = 'const line_2489 = -2;'
    assert.deepEqual(
      countDiffLines({ oldText: base.join('\n'), newText: twoDistant.join('\n') }),
      { added: 2, removed: 2 },
    )

    // 4) Trailing newline acts as terminator (matching DiffBlock/git), not an extra phantom blank line
    assert.deepEqual(countDiffLines({ oldText: 'a\nb\n', newText: 'a\nc\n' }), { added: 1, removed: 1 })
    assert.deepEqual(countDiffLines({ oldText: null, newText: 'a\nb\n' }), { added: 2, removed: 0 })
    assert.deepEqual(countDiffLines({ oldText: base.join('\n'), newText: base.join('\n') }), { added: 0, removed: 0 })

    // 5) Massive rewrite exceeding Myers D cap uses multiset fallback (still accurate, never whole-file blowup)
    const bigOld = Array.from({ length: 4_000 }, (_, i) => `row_${i}`)
    const bigNew = bigOld.slice()
    for (let i = 0; i < 1_500; i++) bigNew[i * 2] = `changed_${i}`
    const bigStats = countDiffLines({ oldText: bigOld.join('\n'), newText: bigNew.join('\n') })
    assert.deepEqual(bigStats, { added: 1_500, removed: 1_500 })
  })

  it('composes chained per-file snapshots and compacts whole-file diffs into focused hunks', () => {
    const v0 = Array.from({ length: 2_000 }, (_, i) => `line ${i} ${'x'.repeat(30)}`).join('\n')
    const v1Lines = v0.split('\n')
    v1Lines[10] = 'EDITED TOP'
    v1Lines[1_980] = 'EDITED BOTTOM'
    const v1 = v1Lines.join('\n')
    const v2Lines = v1Lines.slice()
    v2Lines[10] = 'EDITED TOP V2'
    const v2 = v2Lines.join('\n')

    // Chained snapshots v0 -> v1 -> v2 collapse to net v0 -> v2
    const composed = composeFileDiffs([
      { path: 'big.ts', oldText: v0, newText: v1 },
      { path: 'big.ts', oldText: v1, newText: v2 },
    ])
    assert.equal(composed.length, 1)
    assert.equal(composed[0]!.oldText, v0)
    assert.equal(composed[0]!.newText, v2)
    assert.deepEqual(countDiffLines(composed[0]!), { added: 2, removed: 2 })

    // Edit then revert collapses to 0 diff
    const reverted = composeFileDiffs([
      { path: 'big.ts', oldText: v0, newText: v1 },
      { path: 'big.ts', oldText: v1, newText: v0 },
    ])
    assert.deepEqual(countDiffLines(reverted[0]!), { added: 0, removed: 0 })

    // Compacting a >70 KB whole-file diff with two distant 1-line edits produces two tiny hunks totaling +2 -2
    const hunks = compactDiffToHunks({ path: 'big.ts', oldText: v0, newText: v1 })
    assert.equal(hunks.length, 2)
    assert.ok(hunks[0]!.oldText!.length < 1_000 && hunks[1]!.oldText!.length < 1_000)
    const totals = hunks.reduce(
      (acc, h) => {
        const c = countDiffLines(h)
        return { added: acc.added + c.added, removed: acc.removed + c.removed }
      },
      { added: 0, removed: 0 },
    )
    assert.deepEqual(totals, { added: 2, removed: 2 })

    // No-op diff compacts to []
    assert.deepEqual(compactDiffToHunks({ path: 'big.ts', oldText: v0, newText: v0 }), [])
    // New file creation stays intact
    assert.deepEqual(compactDiffToHunks({ path: 'new.ts', oldText: null, newText: 'hello\n' }), [
      { path: 'new.ts', oldText: null, newText: 'hello\n' },
    ])
  })

  it('recognizes Antigravity, Claude, and Codex subagent calls and extracts child IDs from inputs and outputs', () => {
    // Antigravity invoke_subagent with PascalCase args
    const agyInvoke = subagentCallOf('invoke_subagent', {
      TypeName: 'research',
      Role: 'Codebase Researcher',
      Prompt: 'Audit inspector subagent wiring',
    })
    assert.deepEqual(agyInvoke, {
      action: 'spawn',
      receivers: [],
      prompt: 'Audit inspector subagent wiring',
      role: 'Codebase Researcher',
    })
    assert.equal(classifyTool('invoke_subagent', { Role: 'Codebase Researcher', Prompt: 'Audit' }).target, 'Codebase Researcher')

    // Antigravity send_message to subagent vs IM send_message
    const agySend = subagentCallOf('send_message', { Recipient: 'conv-sub-123', Message: 'Check codex.ts too' })
    assert.deepEqual(agySend, {
      action: 'send',
      receivers: ['conv-sub-123'],
      prompt: 'Check codex.ts too',
    })
    assert.equal(classifyTool('send_message', { channel: 'feishu', chat_id: 'oc_1', text: 'hi' }).category, 'other')
    assert.equal(classifyTool('send_message', { channel: 'slack', thread_id: '1700.001', text: 'reply' }).category, 'other')
    assert.equal(classifyTool('send_message', { to: 'alice', text: 'hi' }).category, 'other')
    assert.equal(classifyTool('send_message', { channel_id: 'C12345', text: 'hi' }).category, 'other')
    assert.equal(classifyTool('send_message', { recipient: 'alice@example.com', text: 'hi' }).category, 'other')
    assert.equal(classifyTool('send_message', { recipient: 'oc_feishu_group', text: 'hi' }).category, 'other')
    assert.equal(classifyTool('send_message', { text: 'hello' }).category, 'other')
    assert.equal(classifyTool('send_message').category, 'other')
    assert.equal(classifyTool('mcp__feishu__send_message', { chat_id: 'oc_1' }).category, 'mcp')

    // Antigravity manage_subagents
    assert.equal(subagentCallOf('manage_subagents', { Action: 'list' })?.action, 'list')
    assert.deepEqual(subagentCallOf('manage_subagents', { Action: 'kill', ConversationIds: ['conv-1', 'conv-2'] }), {
      action: 'close',
      receivers: ['conv-1', 'conv-2'],
    })

    // Claude Agent / Task
    const claudeAgent = subagentCallOf('Agent', { subagent_type: 'Explore', description: 'Find auth middleware', prompt: 'Search src/' })
    assert.deepEqual(claudeAgent, {
      action: 'spawn',
      receivers: [],
      prompt: 'Search src/',
      role: 'Explore',
    })

    // Codex subagent.spawn / spawn_agent / send_input / bare wait / close_agent
    assert.deepEqual(subagentCallOf('subagent.spawn', { child: 'thr-1' }), { action: 'spawn', receivers: ['thr-1'] })
    assert.equal(subagentCallOf('spawn_agent', { prompt: 'Run tests', agent_role: 'explorer' })?.action, 'spawn')
    assert.deepEqual(subagentCallOf('send_input', { id: 'thr-1', message: 'Check edge case' }), {
      action: 'send',
      receivers: ['thr-1'],
      prompt: 'Check edge case',
    })
    assert.deepEqual(subagentCallOf('wait', { ids: ['thr-1', 'thr-2'] }), { action: 'wait', receivers: ['thr-1', 'thr-2'] })
    assert.equal(classifyTool('wait', { seconds: 5 }).category, 'other')
    assert.equal(classifyTool('wait', { ids: null }).category, 'other')
    assert.equal(classifyTool('wait', { ids: 5 }).category, 'other')
    assert.equal(classifyTool('wait', {}).category, 'other')
    assert.deepEqual(subagentCallOf('close_agent', { id: 'thr-1' }), { action: 'close', receivers: ['thr-1'] })

    // extractSubagentIdsFromOutput handles JSON, text labels, tags, Codex agents_states, wrapped payloads, and unsafe paths
    assert.deepEqual(extractSubagentIdsFromOutput('{"conversationId":"conv-abc-123","status":"running"}'), ['conv-abc-123'])
    assert.deepEqual(extractSubagentIdsFromOutput('{"result":{"status":"running","conversationId":"conv-wrap-1"}}'), ['conv-wrap-1'])
    assert.deepEqual(extractSubagentIdsFromOutput('{"result":{"status":"completed"},"data":{"status":"ok"}}'), [])
    assert.deepEqual(extractSubagentIdsFromOutput('{"conversationId":"../../etc/passwd","agentId":".."}'), [])
    assert.deepEqual(extractSubagentIdsFromOutput('Subagent started with conversationId: conv-xyz-789'), ['conv-xyz-789'])
    assert.deepEqual(extractSubagentIdsFromOutput('Async agent launched.\nagentId: a1b2c3d4'), ['a1b2c3d4'])
    assert.deepEqual(extractSubagentIdsFromOutput('{"agent_id":"thr-codex-9","nickname":"Scout"}'), ['thr-codex-9'])
    assert.deepEqual(extractSubagentIdsFromOutput({ 'thr-a': { status: 'completed', message: 'ok' } }), ['thr-a'])
  })
})
