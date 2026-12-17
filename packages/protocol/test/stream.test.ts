import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { StreamMsgSchema } from '../src/stream.ts'
import { redact, REDACTED, CYCLE } from '../src/redact.ts'

const meta = { id: 's1', agentId: 'a', title: 't', state: 'idle', startedBy: 'you', writes: false }
const ev = { kind: 'text_delta', text: 'x', sessionId: 's1', agentPath: [], seq: 1, receivedAt: 1 }

describe('StreamMsgSchema', () => {
  test('accepts every variant', () => {
    for (const m of [
      { type: 'event', event: ev }, { type: 'meta', session: meta }, { type: 'queue', queue: { sessionId: 's1', revision: 1, items: [] } },
      { type: 'session_deleted', sessionId: 's1', projectId: null, at: 1_700_000_000_000 },
      { type: 'reset', resetSeq: 4 }, { type: 'subscribed', sessionId: 's1', asOfSeq: 0 }, { type: 'snapshot_required', reason: 'gap', asOfSeq: 9 }, { type: 'closing', reason: 'shutdown' },
    ]) assert.ok(StreamMsgSchema.safeParse(m).success, JSON.stringify(m))
  })
  test('rejects unknown type, missing and malformed fields; preserves unknown fields', () => {
    assert.equal(StreamMsgSchema.safeParse({ type: 'nope' }).success, false)
    assert.equal(StreamMsgSchema.safeParse({ type: 'reset' }).success, false)
    assert.equal(StreamMsgSchema.safeParse({ type: 'reset', resetSeq: -1 }).success, false)
    assert.equal(StreamMsgSchema.safeParse({ type: 'subscribed', sessionId: '', asOfSeq: 0 }).success, false)
    assert.equal((StreamMsgSchema.parse({ type: 'closing', reason: 'x', extra: 1 }) as Record<string, unknown>)['extra'], 1)
  })
})

describe('redact cycles', () => {
  test('cyclic object terminates, marks the back-reference, still masks secrets', () => {
    const a: Record<string, unknown> = { token: 'abc', name: 'n' }; a['self'] = a; a['list'] = [a, { password: 'p' }]
    const out = redact(a) as Record<string, any>
    assert.equal(out['token'], REDACTED); assert.equal(out['self'], CYCLE); assert.equal(out['list'][0], CYCLE); assert.equal(out['list'][1].password, REDACTED)
  })
  test('shared (non-cyclic) references are copied in full; acyclic output unchanged; depth limit holds', () => {
    const shared = { v: 1 }
    assert.deepEqual(redact({ a: shared, b: shared, c: [shared] }), { a: { v: 1 }, b: { v: 1 }, c: [{ v: 1 }] })
    assert.deepEqual(redact({ deviceToken: 'x', m: 'Bearer abcdefghijkl', n: [1, null, true] }), { deviceToken: REDACTED, m: REDACTED, n: [1, null, true] })
    let deep: any = { end: true }; for (let i = 0; i < 100; i++) deep = { d: deep }
    assert.ok(JSON.stringify(redact(deep)).includes(REDACTED))
  })
})
