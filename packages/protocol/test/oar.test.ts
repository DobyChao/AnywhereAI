import { test, describe } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fromOar, fromOarRecord, appRequestKind, describeAppRequest, describeAppAnswer, type OarEvent, type OarRecord, type FromOarContext, type AppRequestInfo } from '../src/oar.ts'
import { SessionEventDraftSchema, sealEvent, type SessionEventDraft } from '../src/events.ts'
import { toAgentEvents } from '../src/web-bridge.ts'
import { AgentEventSchema, type AgentEvent } from '../src/agent-event.ts'
import { fixture, golden, deepFreeze, here } from './helpers.ts'

interface Input { description: string; events?: OarEvent[]; records?: OarRecord[]; ctx?: { streamId?: string; appRequests?: Record<string, AppRequestInfo>; appAnswers?: Record<string, unknown>; requestActions?: Record<string, string> } }
const toCtx = (c: Input['ctx']): FromOarContext => ({
  ...(c?.streamId ? { streamId: c.streamId } : {}),
  ...(c?.appRequests ? { appRequests: new Map(Object.entries(c.appRequests)) } : {}),
  ...(c?.appAnswers ? { appAnswers: new Map(Object.entries(c.appAnswers)) } : {}),
  ...(c?.requestActions ? { requestActions: new Map(Object.entries(c.requestActions)) } : {}),
})
const run = (inp: Input): SessionEventDraft[] => {
  const ctx = toCtx(inp.ctx)
  return inp.records ? inp.records.flatMap((r) => fromOarRecord(r, ctx)) : (inp.events ?? []).map((e) => fromOar(e, ctx))
}
const names = readdirSync(join(here, 'fixtures/oar')).filter((f) => f.endsWith('.input.json')).map((f) => f.replace('.input.json', ''))

describe('fromOar golden fixtures', () => {
  for (const name of names) {
    test(`${name}: drafts are valid, stable and match golden`, () => {
      const inp = deepFreeze(fixture(`oar/${name}.input.json`) as Input)
      const drafts = run(inp)
      for (const d of drafts) {
        const r = SessionEventDraftSchema.safeParse(d)
        assert.ok(r.success, `${d.kind} invalid: ${r.success ? '' : JSON.stringify(r.error.issues)}`)
      }
      assert.deepStrictEqual(run(inp), drafts, 'pure: same input => same output')
      golden(`oar/${name}.drafts.golden.json`, drafts)
      // durable events project to valid AgentEvents
      const durable = drafts.map((d, i) => sealEvent(d, i + 1))
      const agent = toAgentEvents(durable)
      for (const a of agent) assert.ok(AgentEventSchema.safeParse(a).success, `agent event ${a.t} invalid`)
      golden(`oar/${name}.agent.golden.json`, agent)
    })
  }
})

describe('fromOar: lossless properties', () => {
  const all = names.flatMap((n) => { const i = fixture(`oar/${n}.input.json`) as Input; return i.events ?? [] })
  test('one draft per event, envelope preserved (sessionId/agentPath/receivedAt/source.seq)', () => {
    for (const e of all) {
      const d = fromOar(e)
      assert.equal(d.sessionId, e.sessionId)
      assert.deepEqual(d.agentPath, e.agentPath)
      assert.equal(d.receivedAt, e.receivedAt)
      assert.equal(d.source?.seq, e.seq)
    }
  })
  test('no OAR payload field is lost for pass-through kinds', () => {
    for (const e of all) {
      const d = fromOar(e) as Record<string, unknown>
      if (d.kind === 'unknown_runtime_event' || e.kind === 'app_request' || e.kind === 'app_answered') continue
      for (const [k, v] of Object.entries(e)) {
        if (['sessionId', 'agentPath', 'seq', 'receivedAt', 'spanId', 'elided'].includes(k)) continue
        assert.deepStrictEqual(d[k], v, `${e.kind}.${k} changed`)
      }
    }
  })
  test('unknown OAR kind is kept verbatim, not dropped', () => {
    const d = fromOar({ sessionId: 's', agentPath: [], seq: 1, receivedAt: 1, kind: 'brand_new', x: { y: 1 } })
    assert.equal(d.kind, 'unknown_runtime_event')
    assert.deepEqual(d.kind === 'unknown_runtime_event' ? d.raw : null, { kind: 'brand_new', x: { y: 1 } })
  })
  test('spanId and elided travel', () => {
    const d = fromOar({ sessionId: 's', agentPath: [], seq: 1, receivedAt: 1, spanId: 'turn-1', elided: true, kind: 'tool_call_ended', callId: 'c' })
    assert.equal(d.spanId, 'turn-1'); assert.equal(d.elided, true)
  })
})

describe('gap fixes (fluidity-a §AnywhereAI缺口)', () => {
  const load = (n: string): Input => fixture(`oar/${n}.input.json`) as Input
  const agentOf = (n: string): AgentEvent[] => toAgentEvents(run(load(n)).map((d, i) => sealEvent(d, i + 1)))

  test('sub-agent tree is kept: agentPath, session_linked, task_*', () => {
    const a = agentOf('claude-subagent')
    const sub = a.filter((e) => e.agentPath?.[0] === 'toolu_1')
    assert.ok(sub.some((e) => e.t === 'text.delta') && sub.some((e) => e.t === 'tool.start') && sub.some((e) => e.t === 'tool.update'))
    assert.ok(a.some((e) => e.t === 'task.start') && a.some((e) => e.t === 'task.end'))
    // callId c1 exists in root AND sub lane: ids must not collide
    const starts = a.filter((e): e is Extract<AgentEvent, { t: 'tool.start' }> => e.t === 'tool.start').map((e) => e.callId)
    assert.equal(new Set(starts).size, starts.length)
    // sub-agent turn_ended / usage do not end the root turn
    assert.equal(a.filter((e) => e.t === 'turn.end').length, 1)
    const link = agentOf('codex-child-thread').find((e) => e.t === 'agent.link')
    assert.ok(link && link.t === 'agent.link' && link.child === 'thread-child-1')
  })
  test('seq is carried through to AgentEvent', () => {
    const a = agentOf('claude-subagent')
    assert.ok(a.every((e) => typeof e.seq === 'number'))
    const d = run(load('claude-subagent'))
    assert.deepEqual(d.map((x) => x.source?.seq), load('claude-subagent').events?.map((e) => e.seq))
  })
  test('tool input merging: delta accumulates (partial), complete input replaces, progress previews, ended carries output', () => {
    const a = agentOf('tool-input-merge').filter((e) => e.t === 'tool.update' || e.t === 'tool.start')
    const upd = a.filter((e): e is Extract<AgentEvent, { t: 'tool.update' }> => e.t === 'tool.update' && e.callId === 'k1')
    assert.deepEqual(upd[0]?.input, '{"command":'); assert.equal(upd[0]?.inputPartial, true)
    assert.deepEqual(upd[1]?.input, '{"command":"ls -la"}'); assert.equal(upd[1]?.inputPartial, true)
    assert.deepEqual(upd[2]?.input, { command: 'ls -la' }); assert.equal(upd[2]?.inputPartial, false)
    assert.equal(upd[3]?.output, 'total 0\n'); assert.equal(upd[4]?.output, 'total 0\nfile\n')
    const end = upd[5]; assert.equal(end?.status, 'done'); assert.equal(end?.exitCode, 0)
    const k2 = a.find((e) => e.t === 'tool.update' && e.callId === 'k2')
    assert.ok(k2 && k2.t === 'tool.update' && k2.status === 'failed' && k2.output === 'boom', 'non-zero exit => failed')
  })
  test('failure classification kept: quota (resetsAt) / auth (credential) / overflow / aborted', () => {
    const ends = agentOf('turn-failures').filter((e): e is Extract<AgentEvent, { t: 'turn.end' }> => e.t === 'turn.end')
    assert.deepEqual(ends.map((e) => e.reason), ['error', 'error', 'overflow', 'cancelled'])
    assert.equal(ends[0]?.failure?.class, 'quota'); assert.equal(ends[0]?.failure?.resetsAt, '2026-12-01T00:00:00Z'); assert.equal(ends[0]?.error, 'monthly quota exhausted')
    assert.equal(ends[1]?.failure?.class, 'auth'); assert.equal(ends[1]?.failure?.credential, 'rejected')
    assert.deepEqual(ends.map((e) => e.turn), [1, 2, 3, 4])
  })
  test('input lifecycle is mapped (queued / withdrawn / dropped / handled)', () => {
    const states = agentOf('input-lifecycle').filter((e): e is Extract<AgentEvent, { t: 'input.state' }> => e.t === 'input.state').map((e) => e.state)
    assert.deepEqual(states, ['queued', 'withdrawn', 'queued', 'dropped', 'dropped', 'handled'])
    assert.ok(agentOf('input-lifecycle').some((e) => e.t === 'notice' && e.code === 'busy'))
  })
  test('reasoning redacted/empty are kept as flagged thought events', () => {
    const th = agentOf('misc-and-unknown').filter((e): e is Extract<AgentEvent, { t: 'thought.delta' }> => e.t === 'thought.delta')
    assert.equal(th.length, 3); assert.equal(th[1]?.redacted, true); assert.equal(th[2]?.redacted, true)
  })
})

describe('app_request: classification, real options, questions, answers, cancel', () => {
  const evs = run(fixture('oar/app-requests-events.input.json') as Input)
  const req = (id: string) => evs.find((e) => e.kind === 'app_request' && e.requestId === id)
  test('classification table', () => {
    assert.equal(appRequestKind('session/request_permission'), 'approval')
    assert.equal(appRequestKind('can_use_tool'), 'approval')
    assert.equal(appRequestKind('item/tool/requestUserInput'), 'question')
    assert.equal(appRequestKind('elicitation'), 'question')
    assert.equal(appRequestKind('terminal/create'), 'service')
    assert.equal(appRequestKind('vendor/new_thing'), 'unknown')
  })
  test('ACP permission: native options with real ids and kinds (not hard-wired allow_once)', () => {
    const r = req('acp-1')
    assert.ok(r && r.kind === 'app_request')
    assert.equal(r.optionsSource, 'native'); assert.equal(r.action, 'Edit src/a.ts'); assert.equal(r.callId, 'tc-7')
    assert.deepEqual(r.options?.map((o) => [o.id, o.kind]), [['opt-allow', 'allow_once'], ['opt-always', 'allow_always'], ['opt-no', 'deny']])
  })
  test('claude can_use_tool: synthesized options (+always when suggestions exist), detail from input', () => {
    const r = req('cl-1')
    assert.ok(r && r.kind === 'app_request')
    assert.equal(r.optionsSource, 'synthesized'); assert.equal(r.action, 'Bash'); assert.match(r.detail ?? '', /rm -rf build/)
    assert.deepEqual(r.options?.map((o) => o.kind), ['allow_once', 'allow_always', 'deny'])
  })
  test('codex requestUserInput: question branch with options', () => {
    const r = req('cx-q')
    assert.ok(r && r.kind === 'app_request' && r.requestKind === 'question')
    assert.equal(r.questions?.[0]?.text, 'Which language?'); assert.equal(r.questions?.[0]?.allowOther, true)
    assert.deepEqual(r.questions?.[0]?.options.map((o) => o.label), ['TypeScript', 'Python'])
    const a = toAgentEvents(evs.map((d, i) => sealEvent(d, i + 1)))
    assert.ok(a.some((e) => e.t === 'question.request' && e.requestId === 'cx-q'))
  })
  test('service requests are kept in the log but not shown; unknown types are still shown', () => {
    assert.equal(req('term-1')?.kind === 'app_request' && (req('term-1') as { requestKind: string }).requestKind, 'service')
    const a = toAgentEvents(evs.map((d, i) => sealEvent(d, i + 1)))
    assert.ok(!a.some((e) => (e.t === 'approval.request' || e.t === 'question.request') && e.requestId === 'term-1'))
    const odd = a.find((e) => e.t === 'approval.request' && e.requestId === 'odd-1')
    assert.ok(odd && odd.t === 'approval.request' && odd.requestKind === 'unknown' && odd.options.length === 0)
  })
  test('app_answered keeps the real decision (opt-always => allow_always), not a fixed allow_once', () => {
    const ans = evs.find((e) => e.kind === 'app_answered')
    assert.ok(ans && ans.kind === 'app_answered')
    assert.equal(ans.decision, 'allow_always'); assert.equal(ans.optionId, 'opt-always')
    const a = toAgentEvents(evs.map((d, i) => sealEvent(d, i + 1)))
    const res = a.find((e) => e.t === 'approval.resolve' && e.requestId === 'acp-1')
    assert.ok(res && res.t === 'approval.resolve' && res.decision === 'allow_always' && res.by === 'auto')
  })
  test('answer without readable decision is `unknown`, never invented', () => {
    assert.deepEqual(describeAppAnswer({ weird: true }), { decision: 'unknown' })
    assert.deepEqual(describeAppAnswer({ outcome: { outcome: 'cancelled' } }), { decision: 'cancelled' })
    const d = fromOar({ sessionId: 's', agentPath: [], seq: 1, receivedAt: 1, kind: 'app_answered', requestId: 'x' })
    assert.equal(d.kind, 'app_answered'); assert.equal(d.kind === 'app_answered' ? d.decision : 'n/a', undefined)
  })
  test('app_request_cancelled resolves the pending request and returns state to running', () => {
    const a = toAgentEvents(evs.map((d, i) => sealEvent(d, i + 1)))
    const i = a.findIndex((e) => e.t === 'request.cancel')
    assert.ok(i > 0)
    assert.deepEqual(a[i + 1] && (a[i + 1] as AgentEvent).t === 'state' ? (a[i + 1] as { state: string }).state : null, 'running')
  })
  test('ACP elicitation/create parses oneOf, items.anyOf, and merges companion _other fields', () => {
    const d = describeAppRequest('elicitation/create', {
      toolCallId: 'call_ask_1',
      message: 'The agent has 2 questions.',
      requestedSchema: {
        type: 'object',
        properties: {
          q1: { type: 'string', title: 'Pick fruit?', oneOf: [{ const: '1', title: 'Apple' }, { const: '2', title: 'Banana' }] },
          q1_other: { type: 'string', title: 'Other', description: 'Optional free-form answer to: Pick fruit?' },
          q2: { type: 'array', title: 'Pick colors?', items: { anyOf: [{ const: '1', title: 'Red' }, { const: '2', title: 'Blue' }] } },
          q2_other: { type: 'string', title: 'Other', description: 'Optional free-form answer to: Pick colors?' },
        },
      },
    })
    assert.equal(d.callId, 'call_ask_1')
    assert.equal(d.questions?.length, 2)
    assert.equal(d.questions?.[0]?.id, 'q1')
    assert.equal(d.questions?.[0]?.text, 'Pick fruit?')
    assert.equal(d.questions?.[0]?.allowOther, true)
    assert.deepEqual(d.questions?.[0]?.options, [{ id: '1', label: 'Apple' }, { id: '2', label: 'Banana' }])
    assert.equal(d.questions?.[1]?.id, 'q2')
    assert.equal(d.questions?.[1]?.multi, true)
    assert.equal(d.questions?.[1]?.allowOther, true)
    assert.deepEqual(d.questions?.[1]?.options, [{ id: '1', label: 'Red' }, { id: '2', label: 'Blue' }])
  })
})

describe('fromOarRecord', () => {
  const inp = fixture('oar/records.input.json') as Input
  const drafts = run(inp)
  test('frame expands to one draft per read-out event sharing seq, ordered by index; elided travels', () => {
    const f = drafts.filter((d) => d.source?.seq === 3)
    assert.deepEqual(f.map((d) => d.kind), ['reasoning', 'text_delta', 'tool_call_started'])
    assert.deepEqual(f.map((d) => d.source?.index), [0, 1, 2])
    const g = drafts.filter((d) => d.source?.seq === 6)
    assert.ok(g.every((d) => d.elided === true))
    assert.ok(f.every((d) => d.source?.streamId === 'stream-r'))
  })
  test('toApp request record carries exact options; answered response resolves them to a decision', () => {
    const r = drafts.find((d) => d.kind === 'app_request')
    assert.ok(r && r.kind === 'app_request' && r.requestId === 'perm-1' && r.options?.length === 2 && r.optionsSource === 'native')
    // answered: decision needs the request context; without it only the option id is known
    const a = drafts.find((d) => d.kind === 'app_answered')
    assert.ok(a && a.kind === 'app_answered' && a.optionId === 'y')
    const withCtx = fromOarRecord(inp.records?.find((x) => x.kind === 'response' && x.body.kind === 'answered') as OarRecord, { appRequests: new Map([['perm-1', { type: 'session/request_permission', native: { options: [{ optionId: 'y', name: 'Yes', kind: 'allow_once' }] } }]]) })
    assert.equal(withCtx[0]?.kind === 'app_answered' ? withCtx[0].decision : null, 'allow_once')
  })
  test('prompt request => turn_started; rejected => control_rejected with action; exited; open/opened produce nothing', () => {
    assert.ok(drafts.some((d) => d.kind === 'turn_started' && d.requestId === 'prompt-1' && d.input === 'fix the bug'))
    const rej = drafts.find((d) => d.kind === 'control_rejected')
    assert.ok(rej && rej.kind === 'control_rejected' && rej.action === 'prompt' && rej.code === 'busy')
    assert.ok(drafts.some((d) => d.kind === 'exited' && d.code === 0))
    assert.ok(!drafts.some((d) => d.source?.seq === 0 || d.source?.seq === 1))
  })
  test('native frame payload does not leak into events', () => {
    assert.ok(drafts.every((d) => !('body' in d) && !('native' in d)))
  })
})
