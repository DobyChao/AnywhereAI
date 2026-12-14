import assert from 'node:assert/strict'
import test from 'node:test'
import type { StreamMsg } from '@anywhereai/protocol'
import { coalesceStreamDelta } from '../src/hub/fanout.ts'
import { createIntlTokenizer, getTokenizerStatus } from '../src/docs/tokenize.ts'
import { FailureLimiter, RateLimiter } from '../src/util/ratelimit.ts'

test('coalesceStreamDelta merges adjacent contiguous reasoning text deltas and respects size cap', () => {
  const a: StreamMsg = {
    type: 'event',
    event: {
      sessionId: 'ses_1',
      seq: 10,
      agentPath: [],
      receivedAt: 1000,
      kind: 'reasoning',
      messageId: 'm1',
      content: { kind: 'text', text: '先检查' },
    },
  }
  const b: StreamMsg = {
    type: 'event',
    event: {
      sessionId: 'ses_1',
      seq: 11,
      agentPath: [],
      receivedAt: 1020,
      kind: 'reasoning',
      messageId: 'm1',
      content: { kind: 'text', text: '内存占用' },
    },
  }
  const merged = coalesceStreamDelta(a, b)
  assert.ok(merged && merged.type === 'event' && merged.event.kind === 'reasoning')
  assert.equal(merged.event.seq, 11)
  assert.equal((merged.event as unknown as { coalescedFromSeq?: number }).coalescedFromSeq, 10)
  assert.equal(merged.event.content.kind, 'text')
  if (merged.event.content.kind === 'text') {
    assert.equal(merged.event.content.text, '先检查内存占用')
  }

  // Oversized delta refuses further merging to prevent runaway memory per frame
  const huge: StreamMsg = {
    type: 'event',
    event: {
      sessionId: 'ses_1',
      seq: 12,
      agentPath: [],
      receivedAt: 1030,
      kind: 'reasoning',
      messageId: 'm1',
      content: { kind: 'text', text: 'a'.repeat(260 * 1024) },
    },
  }
  assert.equal(coalesceStreamDelta(merged, huge), null)
})

test('createIntlTokenizer segments mixed CJK and English words with zero native dependency', () => {
  const tok = createIntlTokenizer()
  assert.deepEqual(getTokenizerStatus(tok), { engine: 'custom' })
  const out = tok('服务端内存优化 PostgreSQL 2026')
  assert.ok(out.includes('postgresql'))
  assert.ok(out.includes('2026'))
  assert.ok(out.includes('服务端') || out.includes('服务'))
  assert.ok(out.includes('内存'))
})

test('FailureLimiter and RateLimiter enforce hard 10,000-key cap under active distributed traffic', () => {
  const fl = new FailureLimiter({ maxFailures: 10, windowMs: 60_000, lockMs: 60_000, globalMaxFailures: 100_000, now: () => 1_000 })
  for (let i = 0; i < 10_200; i += 1) fl.fail(`ip:${i}`, { countGlobal: false })
  assert.ok(fl.snapshot().trackedKeys <= 10_000)

  const rl = new RateLimiter(10, 60_000, () => 1_000)
  for (let i = 0; i < 10_200; i += 1) rl.hit(`ip:${i}`)
  assert.ok(((rl as unknown as { hits: Map<string, number[]> }).hits).size <= 10_000)
})
