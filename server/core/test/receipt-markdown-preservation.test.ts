/**
 * Regression suite for Bug 1: sub-session completion receipt bubbles (`executedOn`)
 * must preserve structured multi-line Markdown (`###`, `---`, `- ` lists, fenced code blocks,
 * balanced `**bold**` / `` `code` ``) across truncation without breaking L1 compact indexes.
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { makeEnv, TestDevice, ev, waitFor, type Env } from './helpers.ts'
import {
  boundMarkdownHeadTailParts,
  boundMarkdownText,
  repairTruncatedMarkdown,
} from '../src/digest/markdown-bound.ts'
import {
  boundReceiptReplySummary,
  RECEIPT_BUBBLE_MAX_CHARS,
  receiptTextFor,
} from '../src/chief/receipts.ts'
import type { EntryEvent } from '../src/digest/service.ts'

/** Count unescaped `**` markers outside fenced code blocks and inline code spans. */
function countStrongMarkersOutsideCode(md: string): number {
  const lines = md.replace(/\r\n?/g, '\n').split('\n')
  let inFence: { char: string; len: number } | null = null
  let total = 0
  for (const line of lines) {
    if (!inFence) {
      const om = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/.exec(line)
      if (om && (om[1]![0] === '~' || !(om[2] ?? '').includes('`'))) {
        inFence = { char: om[1]![0]!, len: om[1]!.length }
        continue
      }
    } else {
      const cm = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)
      if (cm && cm[1]![0] === inFence.char && cm[1]!.length >= inFence.len) {
        inFence = null
      }
      continue
    }
    // Strip inline code spans before counting `**`
    const withoutCode = line.replace(/(`+)[^`]*?\1/g, '')
    const matches = withoutCode.match(/(?<!\*)\*\*(?!\*)/g)
    total += matches ? matches.length : 0
  }
  return total
}

function hasUnclosedFence(md: string): boolean {
  const lines = md.replace(/\r\n?/g, '\n').split('\n')
  let inFence: { char: string; len: number } | null = null
  for (const line of lines) {
    if (!inFence) {
      const om = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/.exec(line)
      if (om && (om[1]![0] === '~' || !(om[2] ?? '').includes('`'))) {
        inFence = { char: om[1]![0]!, len: om[1]!.length }
      }
    } else {
      const cm = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)
      if (cm && cm[1]![0] === inFence.char && cm[1]!.length >= inFence.len) {
        inFence = null
      }
    }
  }
  return inFence !== null
}

// ── Pure unit tests ───────────────────────────────────────────────────────────────────────────────────────

test('boundReceiptReplySummary preserves headings, thematic breaks, lists, code blocks, and balanced bold across cuts', () => {
  const sections: string[] = [
    '### 1. 排查概览',
    '',
    '已完成 **核心链路排查** 与 **数据库索引核验**，结果如下：',
    '',
    '- **发现一**：`server/core/src/chief/receipts.ts` 复用单行摘要',
    '- **发现二**：换行被压扁导致 `---` 与 `###` 露出原始符号',
    '',
    '---',
    '',
    '### 2. 中间执行日志',
    '',
    '```ts',
    'const sample = "**literal inside code block**"',
    'for (let i = 0; i < 10; i++) console.log(sample)',
    '```',
    '',
  ]
  for (let i = 1; i <= 70; i++) {
    sections.push(`- **步骤 ${String(i)}**：执行 \`check_${String(i)}.ts\` 验证 **指标 ${String(i)}** 与 **延迟 P99=${String(i)}ms**，全部通过。`)
  }
  sections.push(
    '',
    '---',
    '',
    '### 3. 最终结论',
    '',
    '- **推荐方案 B**：吞吐提升 **2.4x**，且不破坏 L1 紧凑摘要。',
    '- 交付文档：[架构评估报告](docs/arch-eval.md)',
  )
  const fullMd = sections.join('\n')
  assert.ok(fullMd.length > 3_500)

  const bounded = boundReceiptReplySummary(fullMd, 2_000)
  assert.ok(bounded.length <= 2_000, `bounded length ${bounded.length} exceeds 2000`)
  assert.ok(bounded.includes('### 1. 排查概览\n'), 'preserves opening heading newline')
  assert.ok(bounded.includes('\n---\n'), 'preserves thematic break on its own line')
  assert.ok(bounded.includes('\n- **发现一**：'), 'preserves bullet list lines')
  assert.ok(bounded.includes('\n\n…\n\n'), 'uses isolated blank-line ellipsis paragraph')
  assert.ok(bounded.includes('### 3. 最终结论'), 'preserves numbered conclusion heading')
  assert.ok(bounded.includes('**推荐方案 B**'), 'preserves conclusion bold content')
  assert.equal(hasUnclosedFence(bounded), false, 'no unclosed code fences')
  assert.equal(countStrongMarkersOutsideCode(bounded) % 2, 0, 'balanced ** markers across truncation')
})

test('boundMarkdownText safely closes fenced code blocks when head/tail cut lands mid-fence', () => {
  const bigCode = Array.from({ length: 80 }, (_, i) => `const line_${String(i)} = "value_${String(i)}_**not_bold**"`).join('\n')
  const doc = [
    '### 代码输出',
    '',
    '```ts',
    bigCode,
    '```',
    '',
    '---',
    '',
    '总结：**构建成功**，零告警。',
  ].join('\n')

  const bounded = boundMarkdownText(doc, 600)
  assert.ok(bounded.length <= 600)
  assert.equal(hasUnclosedFence(bounded), false, 'fenced code block must be cleanly closed')
  assert.equal(countStrongMarkersOutsideCode(bounded) % 2, 0, 'bold markers outside code must stay balanced')
  assert.ok(bounded.includes('**构建成功**'), 'closing summary preserved')
})

test('boundMarkdownText never splits paired **bold**, inline `code`, or [links](url) on single mega-line', () => {
  const megaLine = Array.from(
    { length: 40 },
    (_, i) => `段落${String(i)}含 **重要指标${String(i)}** 与 \`cmd_${String(i)}()\` 及 [链接${String(i)}](https://example.com/${String(i)})。`,
  ).join(' ')
  const bounded = boundMarkdownText(megaLine, 420)
  assert.ok(bounded.length <= 420)
  assert.equal(countStrongMarkersOutsideCode(bounded) % 2, 0, 'even ** count on single-line cut')
  assert.doesNotMatch(bounded, /\[[^\]]+\]\([^)]*$/, 'no dangling broken link at cut edge')
})

test('repairTruncatedMarkdown repairs legacy single-line mid-bold and mid-backtick cuts while keeping valid text untouched', () => {
  const broken = '开篇 **被劈断的前半 … 被劈断的后半** 正常文字 **另一个粗体** 以及 `未闭合代码'
  const repaired = repairTruncatedMarkdown(broken)
  assert.equal(countStrongMarkersOutsideCode(repaired) % 2, 0, 'repaired ** count must be even')
  assert.ok(repaired.includes('**另一个粗体**'), 'intact bold pair preserved')
  assert.ok(!repaired.includes('被劈断的后半**'), 'orphan closing ** stripped from tail')

  // Valid text with glob `*` and balanced `**` stays completely untouched
  const valid = '处理了 file_*.png 与 **关键指标**，共 2 * 3 = 6 项。'
  assert.equal(repairTruncatedMarkdown(valid), valid)
})

test('receiptTextFor preserves full Markdown when supplied, formats multi-line failures cleanly, and guards privacy', () => {
  const baseEvent: EntryEvent = {
    sessionId: 'ses_w',
    turn: 1,
    outcome: 'done',
    querySummary: 'run checks',
    replySummary: '### 标题 --- - **断掉的粗体 … 尾段** 正常',
    endedAt: 1,
    agentId: 'antigravity',
    deviceId: 'dev_1',
    startedBy: 'chief',
    taskId: null,
    privacy: 'normal',
  }
  const fullMd = '### 标题\n\n---\n\n- **条目一**：完成\n- **条目二**：通过'
  const bubble = receiptTextFor(baseEvent, { fullReplyText: fullMd, maxChars: RECEIPT_BUBBLE_MAX_CHARS })
  assert.equal(bubble, fullMd)

  // Fallback without fullReplyText still repairs broken bold
  const fallback = receiptTextFor(baseEvent)
  assert.equal(countStrongMarkersOutsideCode(fallback) % 2, 0)

  // Failed turn with multi-line Markdown separates banner with blank lines
  const failedBubble = receiptTextFor(
    { ...baseEvent, outcome: 'failed', outcomeDetail: 'provider: timeout', filesTouched: 2 },
    { fullReplyText: '### 中间结果\n\n- 已改完 **2 个文件**' },
  )
  assert.match(failedBubble, /^⚠ 执行未完成.*\n\n最后输出：\n\n### 中间结果\n\n- 已改完 \*\*2 个文件\*\*$/)

  // Private session never leaks fullReplyText
  const privBubble = receiptTextFor({ ...baseEvent, privacy: 'private' }, { fullReplyText: 'SECRET **DATA**' })
  assert.equal(privBubble, '(private result; inspect on the owning device)')
})

test('boundMarkdownHeadTailParts cleanly joins separate head and tail buffers from >16k replies', () => {
  const head = '### 顶部\n\n' + Array.from({ length: 40 }, (_, i) => `- **项 ${String(i)}**：内容`).join('\n')
  const tail = '被切碎的半行**\n\n---\n\n### 最终总结\n\n- **全部完成**'
  const joined = boundMarkdownHeadTailParts(head, tail, 500)
  assert.ok(joined.length <= 500)
  assert.equal(countStrongMarkersOutsideCode(joined) % 2, 0)
  assert.ok(joined.includes('### 最终总结'))
  assert.ok(joined.includes('**全部完成**'))
  assert.ok(!joined.includes('被切碎的半行**'))
})

// ── End-to-end Hub integration test ───────────────────────────────────────────────────────────────────────

let env: Env, dev: TestDevice, agentToken: string
let seqCounter = 0
const nextSeq = () => ++seqCounter

before(async () => {
  env = await makeEnv()
  const d = await env.pairDevice('md-rec-dev')
  dev = new TestDevice(env, d.token, 'md-rec-dev')
  dev.agents = [{
    id: 'antigravity',
    kind: 'cli',
    engine: { runtime: 'acp' },
    state: 'ready',
    capabilities: { fork: 'none', ask: ['digest'], steer: false, queue: { supported: true, durable: false }, withdraw: false, discover: false },
  }]
  await dev.connect()
  const code = await env.auth.createPairingCode({ kind: 'admin' }, { role: 'client', agent: true })
  const r = await env.auth.pair(
    {
      protocolVersions: ['1.0'],
      pairingCode: code.pairingCode,
      device: { id: 'chief-md-host', name: 'chief', platform: 'linux', os: { name: 'linux' }, app: { name: 'test', version: '0' } },
      client: { kind: 'node', version: '0' },
    },
    '127.0.0.1',
  )
  agentToken = r.deviceToken
})

after(async () => {
  dev.close()
  await env.close()
})

test('end-to-end dispatch receipt bubble preserves multi-line Markdown while keeping L1 brief_summary single-line', async () => {
  const requester = env.store.newId('ses')
  const worker = env.store.newId('ses')
  await dev.upsertSession(requester, { agentId: 'chief' })
  await dev.upsertSession(worker, { agentId: 'antigravity' })

  let sentInputId = ''
  dev.handlers.set('node.session.send', (p: { sessionId: string; inputId: string }) => {
    sentInputId = p.inputId
    return { sessionId: p.sessionId, inputId: p.inputId, landed: 'prompt', queued: false }
  })

  const mcpRes = await env.http('POST', '/api/v1/mcp', {
    token: agentToken,
    body: {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'agent_send',
        arguments: { session: worker, from_session: requester, message: '执行回归测试并输出结构化报告', request_id: 'md-receipt-e2e-1' },
      },
    },
  })
  const callRes = mcpRes.body?.result?.structuredContent as { ok?: boolean } | undefined
  assert.equal(callRes?.ok, true, JSON.stringify(mcpRes.body))
  assert.ok(sentInputId)

  // Worker produces a rich >7,000-char Markdown report with headings, `---`, lists, fenced code, and many `**bold**` spans
  const middleItems = Array.from(
    { length: 120 },
    (_, i) => `- **检查项 ${String(i + 1)}**：校验 \`module_${String(i + 1)}.ts\` 中的 **核心约束 ${String(i + 1)}**（耗时 ${String(i + 1)}ms）。`,
  ).join('\n')
  const richReply = [
    '### 一、执行概要',
    '',
    '已在远端机器完成 **全部 120 项检查**，无阻塞缺陷：',
    '',
    '- **构建状态**：通过',
    '- **测试覆盖**：120 / 120',
    '',
    '---',
    '',
    '### 二、关键片段',
    '',
    '```ts',
    'export const ok = true // **literal inside code**',
    '```',
    '',
    middleItems,
    '',
    '---',
    '',
    '### 三、最终结论',
    '',
    '- **全部验收通过**，可直接进入下一步发布流程。',
  ].join('\n')

  assert.ok(richReply.length > 6_500, 'test reply should exceed RECEIPT_BUBBLE_MAX_CHARS to exercise safe truncation')

  const mk = (kind: string, extra: Record<string, unknown> = {}) =>
    ({ ...ev(worker, kind, nextSeq(), extra), agentPath: [] }) as Parameters<typeof dev.append>[1][0]

  await dev.append(worker, [
    mk('user_message', { inputId: sentInputId, input: '执行回归测试并输出结构化报告', evidence: 'acknowledged' }),
    mk('turn_started'),
    mk('text_delta', { messageId: 'm_md_1', text: richReply }),
    mk('turn_ended', { outcome: { kind: 'completed' } }),
  ])
  await env.core.chief.idle()

  await waitFor(async () =>
    (await env.db.query(`SELECT 1 FROM agent_dispatch_receipts WHERE request_id = 'md-receipt-e2e-1' AND delivered_at IS NOT NULL`)).rowCount === 1,
  )

  // 1) Inspect the injected receipt bubble in requester's timeline (`executedOn` present)
  const receiptRows = (await env.db.query<{ payload: Record<string, unknown> }>(
    `SELECT payload FROM session_events WHERE session_id = $1 AND source_stream = 'dispatch-receipts'`,
    [requester],
  )).rows
  assert.equal(receiptRows.length, 1)
  const payload = receiptRows[0]!.payload
  const bubbleText = String(payload['text'] ?? '')
  assert.ok(payload['executedOn'], 'receipt bubble must carry executedOn metadata')
  assert.ok(bubbleText.length <= RECEIPT_BUBBLE_MAX_CHARS)
  assert.ok(bubbleText.includes('### 一、执行概要\n'), 'receipt bubble must keep heading newlines')
  assert.ok(bubbleText.includes('\n---\n'), 'receipt bubble must keep thematic break newlines')
  assert.ok(bubbleText.includes('\n- **构建状态**：通过'), 'receipt bubble must keep list item lines')
  assert.ok(bubbleText.includes('```ts\nexport const ok = true'), 'receipt bubble must keep fenced code block')
  assert.ok(bubbleText.includes('### 三、最终结论'), 'receipt bubble must keep conclusion heading')
  assert.ok(bubbleText.includes('**全部验收通过**'), 'receipt bubble must keep conclusion bold text')
  assert.equal(hasUnclosedFence(bubbleText), false, 'receipt bubble must have zero unclosed fences')
  assert.equal(countStrongMarkersOutsideCode(bubbleText) % 2, 0, 'receipt bubble must have balanced ** markers')

  // 2) Verify compact L1 digest index (`brief_summary` & `reply_summary`) remains compact single-line
  const headRow = (await env.db.query<{ brief_summary: string | null }>(
    `SELECT brief_summary FROM session_digest_head WHERE session_id = $1`,
    [worker],
  )).rows[0]
  const entryRow = (await env.db.query<{ reply_summary: string | null }>(
    `SELECT reply_summary FROM session_digest_entry WHERE session_id = $1 ORDER BY turn DESC LIMIT 1`,
    [worker],
  )).rows[0]
  assert.ok(headRow?.brief_summary && !headRow.brief_summary.includes('\n'), 'L1 brief_summary must stay single-line')
  assert.ok(headRow!.brief_summary!.length <= 150, 'L1 brief_summary must stay <= 150 chars')
  assert.ok(entryRow?.reply_summary && !entryRow.reply_summary.includes('\n'), 'digest reply_summary must stay compact single-line')
  assert.ok(entryRow!.reply_summary!.length <= 1_000, 'digest reply_summary must stay <= 1,000 chars')
})
