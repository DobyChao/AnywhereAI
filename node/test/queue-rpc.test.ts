import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SessionEventDraft } from '@anywhereai/protocol'
import { DeviceNode } from '../src/node.ts'
import type { AgentAdapter, AdapterSession } from '../src/adapters/index.ts'
import { fileTokenStore } from '../src/link/token-store.ts'
import { resolveLocations } from '../src/locations/resolve.ts'
import { FakeHub, waitFor } from './helpers/fake-hub.ts'

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'aa-qrpc-')))
const U = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

function makeStubAdapter(opts: { canSteer: boolean; steerResult?: boolean }): {
  adapter: AgentAdapter
  prompts: string[]
  steers: string[]
  finishTurn: () => void
  setState: (s: 'idle' | 'running') => void
} {
  const prompts: string[] = []
  const steers: string[] = []
  let state: 'idle' | 'running' | 'closed' = 'idle'
  let emit: ((d: SessionEventDraft) => void) | undefined
  let seq = 0
  let sid = 'S1'

  const session: AdapterSession = {
    sessionId: 'S1',
    engineRef: () => 'eng-1',
    whenEngineRef: () => Promise.resolve('eng-1'),
    state: () => state,
    canSteer: () => opts.canSteer,
    activeTasks: () => (state === 'running' ? 1 : 0),
    pendingRequests: () => 0,
    onEvent: (fn) => { emit = fn; return () => { emit = undefined } },
    prompt: async (_id, text) => {
      prompts.push(text)
      state = 'running'
      emit?.({ sessionId: sid, agentPath: [], kind: 'user_message', input: text, evidence: 'acknowledged', receivedAt: Date.now(), source: { streamId: 'st', seq: ++seq, index: 0 } })
    },
    ...(opts.canSteer ? {
      steer: async (_id, text) => {
        steers.push(text)
        if (opts.steerResult === false) return false
        emit?.({ sessionId: sid, agentPath: [], kind: 'user_message', input: text, evidence: 'acknowledged', receivedAt: Date.now(), source: { streamId: 'st', seq: ++seq, index: 0 } })
        return true
      },
    } : {}),
    cancel: async () => { state = 'idle' },
    answer: async () => false,
    close: async () => { state = 'closed' },
  }

  const adapter: AgentAdapter = {
    kind: 'stub',
    detect: async () => ({ found: true, signedIn: 'yes' }),
    listModels: async () => [{ id: 'm1', name: 'M1' }],
    capabilities: () => ({ fork: 'none', ask: [], steer: opts.canSteer, queue: { supported: true, durable: false }, withdraw: true, discover: false }),
    open: async (o) => { sid = o.sessionId; state = 'idle'; return session },
    dispose: async () => {},
  }

  return {
    adapter,
    prompts,
    steers,
    setState: (s) => { state = s },
    finishTurn: () => {
      state = 'idle'
      emit?.({ sessionId: sid, agentPath: [], kind: 'turn_ended', outcome: { kind: 'completed' }, receivedAt: Date.now(), source: { streamId: 'st', seq: ++seq, index: 0 } })
    },
  }
}

async function setup(agents: Array<{ id: string; adapter: AgentAdapter }>) {
  const root = tmp()
  const homeDir = join(root, 'home'); mkdirSync(homeDir, { recursive: true })
  const stateDir = join(root, 'state'); mkdirSync(stateDir, { recursive: true })
  const hub = await FakeHub.start()
  const store = fileTokenStore(join(stateDir, 'token.json'))
  const locations = resolveLocations({ homeDir, userDataDir: join(root, 'ud'), args: { home: join(root, 'aa-home'), vault: join(root, 'vault'), workspace: join(root, 'ws') } })
  const node = new DeviceNode({
    hubUrl: hub.url, stateDir, locations, homeDir, store,
    device: { name: 'Test Mac', platform: 'macos', os: { name: 'macOS' }, app: { name: 'anywhereai-node', version: '0.1.0' } },
    agents,
    backoff: { baseMs: 20, capMs: 100 },
  })
  hub.pairCodes.add('pair-code-queue-1')
  try {
    await node.link.pair('pair-code-queue-1')
    await node.start()
    await waitFor(() => hub.hellos.length === 1, 6000, 'hello')
  } catch (e) {
    await node.stop()
    await hub.close()
    rmSync(root, { recursive: true, force: true })
    throw e
  }
  const work = join(root, 'work'); mkdirSync(work, { recursive: true })
  return { root, hub, node, work }
}

test('node.session.queue_edit preserves >200-char text and withdraw removes without cancelling turn', async () => {
  const stub = makeStubAdapter({ canSteer: false })
  const s = await setup([{ id: 'stub-1', adapter: stub.adapter }])
  try {
    await s.hub.call('node.session.open', { agentId: 'stub-1', mode: 'new', cwd: s.work, writes: false, sessionId: 'Q1' })
    await s.hub.call('node.session.send', { sessionId: 'Q1', inputId: U(1), text: 'first running turn', when: 'now' })
    const longOriginal = 'A'.repeat(260) + ' original tail'
    const longSecond = 'B'.repeat(260) + ' drop me'
    const r1 = await s.hub.call('node.session.send', { sessionId: 'Q1', inputId: U(2), text: longOriginal, when: 'after_turn' })
    const r2 = await s.hub.call('node.session.send', { sessionId: 'Q1', inputId: U(3), text: longSecond, when: 'after_turn' })
    assert.equal(r1.landed, 'queue'); assert.equal(r2.landed, 'queue')

    const longEdited = 'E'.repeat(260) + ' FULL EDITED TAIL'
    const editRes = await s.hub.call('node.session.queue_edit', { sessionId: 'Q1', inputId: U(2), text: longEdited })
    assert.equal(editRes.updated, true)
    assert.equal(editRes.queue.items.length, 2)
    assert.equal(editRes.queue.items[0].preview.length, 200)

    const wdRes = await s.hub.call('node.session.withdraw', { sessionId: 'Q1', inputId: U(3) })
    assert.equal(wdRes.withdrawn, true)
    assert.equal(wdRes.queue.items.length, 1)

    const missEdit = await s.hub.call('node.session.queue_edit', { sessionId: 'Q1', inputId: U(99), text: 'x' })
    assert.equal(missEdit.updated, false); assert.equal(missEdit.code, 'not_queued')

    // Finish turn 1 -> queue drains the FULL (>200 chars) edited text, not truncated preview
    stub.finishTurn()
    await waitFor(() => stub.prompts.length === 2, 4000, 'flushed edited prompt')
    assert.equal(stub.prompts[1], longEdited)
  } finally {
    await s.node.stop(); await s.hub.close(); rmSync(s.root, { recursive: true, force: true })
  }
})

test('node.session.queue_steer handles steer success, steer_rejected, unsupported, and idle prompt fallback', async () => {
  const canSteerStub = makeStubAdapter({ canSteer: true, steerResult: true })
  const rejectStub = makeStubAdapter({ canSteer: true, steerResult: false })
  const noSteerStub = makeStubAdapter({ canSteer: false })
  const s = await setup([
    { id: 'steer-ok', adapter: canSteerStub.adapter },
    { id: 'steer-rej', adapter: rejectStub.adapter },
    { id: 'no-steer', adapter: noSteerStub.adapter },
  ])
  try {
    // 1. Running + canSteer + steer succeeds -> full text steered & withdrawn
    await s.hub.call('node.session.open', { agentId: 'steer-ok', mode: 'new', cwd: s.work, writes: false, sessionId: 'QS1' })
    await s.hub.call('node.session.send', { sessionId: 'QS1', inputId: U(10), text: 'turn 1', when: 'now' })
    const longSteer = 'S'.repeat(250) + ' full steer text'
    await s.hub.call('node.session.send', { sessionId: 'QS1', inputId: U(11), text: longSteer, when: 'after_turn' })
    const okRes = await s.hub.call('node.session.queue_steer', { sessionId: 'QS1', inputId: U(11) })
    assert.equal(okRes.steered, true); assert.equal(okRes.landed, 'steer')
    assert.equal(okRes.queue.items.length, 0)
    assert.deepEqual(canSteerStub.steers, [longSteer])

    // 2. Running + canSteer + steer returns false -> item stays queued
    await s.hub.call('node.session.open', { agentId: 'steer-rej', mode: 'new', cwd: s.work, writes: false, sessionId: 'QS2' })
    await s.hub.call('node.session.send', { sessionId: 'QS2', inputId: U(20), text: 'turn 1', when: 'now' })
    await s.hub.call('node.session.send', { sessionId: 'QS2', inputId: U(21), text: 'keep me queued', when: 'after_turn' })
    const rejRes = await s.hub.call('node.session.queue_steer', { sessionId: 'QS2', inputId: U(21) })
    assert.equal(rejRes.steered, false); assert.equal(rejRes.code, 'steer_rejected')
    assert.equal(rejRes.queue.items.length, 1)

    // 3. Running + !canSteer -> unsupported, stays queued; once idle -> prompt fallback & withdrawn
    await s.hub.call('node.session.open', { agentId: 'no-steer', mode: 'new', cwd: s.work, writes: false, sessionId: 'QS3' })
    await s.hub.call('node.session.send', { sessionId: 'QS3', inputId: U(30), text: 'turn 1', when: 'now' })
    await s.hub.call('node.session.send', { sessionId: 'QS3', inputId: U(31), text: 'promote when idle', when: 'after_turn' })
    const unsupRes = await s.hub.call('node.session.queue_steer', { sessionId: 'QS3', inputId: U(31) })
    assert.equal(unsupRes.steered, false); assert.equal(unsupRes.code, 'unsupported')
    assert.equal(unsupRes.queue.items.length, 1)

    noSteerStub.setState('idle')
    const idleRes = await s.hub.call('node.session.queue_steer', { sessionId: 'QS3', inputId: U(31) })
    assert.equal(idleRes.steered, true); assert.equal(idleRes.landed, 'prompt')
    assert.equal(idleRes.queue.items.length, 0)
    assert.equal(noSteerStub.prompts[1], 'promote when idle')

    // 4. Unknown inputId -> not_queued
    const missRes = await s.hub.call('node.session.queue_steer', { sessionId: 'QS3', inputId: U(99) })
    assert.equal(missRes.steered, false); assert.equal(missRes.code, 'not_queued')

    // 5. Running + !canSteer + stopIfUnsupported=true -> cancels current turn and promotes the chosen item ahead of earlier items
    await s.hub.call('node.session.open', { agentId: 'no-steer', mode: 'new', cwd: s.work, writes: false, sessionId: 'QS4' })
    await s.hub.call('node.session.send', { sessionId: 'QS4', inputId: U(40), text: 'turn 1', when: 'now' })
    await s.hub.call('node.session.send', { sessionId: 'QS4', inputId: U(41), text: 'queued first', when: 'after_turn' })
    await s.hub.call('node.session.send', { sessionId: 'QS4', inputId: U(42), text: 'interrupt second now', when: 'after_turn' })
    const stopSendRes = await s.hub.call('node.session.queue_steer', { sessionId: 'QS4', inputId: U(42), stopIfUnsupported: true })
    assert.equal(stopSendRes.steered, true)
    assert.equal(stopSendRes.interrupted, true)
    assert.equal(stopSendRes.stopAndSent, true)
    assert.equal(stopSendRes.landed, 'prompt')
    assert.equal(stopSendRes.queue.items.length, 1)
    assert.equal(stopSendRes.queue.items[0].inputId, U(41))
    assert.equal(noSteerStub.prompts.at(-1), 'interrupt second now')
  } finally {
    await s.node.stop(); await s.hub.close(); rmSync(s.root, { recursive: true, force: true })
  }
})

test('queue_edit clears stale preview & preserves Pre-Turn Context; queue_steer applies atomic text; send returns inline queue', async () => {
  const steerStub = makeStubAdapter({ canSteer: true, steerResult: true })
  const noSteerStub = makeStubAdapter({ canSteer: false })
  const s = await setup([
    { id: 'steer-ok', adapter: steerStub.adapter },
    { id: 'no-steer', adapter: noSteerStub.adapter },
  ])
  try {
    // 1. Queued item with Hub-set explicit preview + [Anywhere Pre-Turn Context] prefix:
    //    queue_edit must replace the stale preview AND preserve the Pre-Turn Context prefix on flush.
    await s.hub.call('node.session.open', { agentId: 'no-steer', mode: 'new', cwd: s.work, writes: false, sessionId: 'QCTX1' })
    await s.hub.call('node.session.send', { sessionId: 'QCTX1', inputId: U(50), text: 'turn 1', when: 'now' })
    const prefix = '[Anywhere Pre-Turn Context]\nSub-agent handback summary\n[/Anywhere Pre-Turn Context]\n\n'
    const sendRes = await s.hub.call('node.session.send', {
      sessionId: 'QCTX1',
      inputId: U(51),
      text: `${prefix}old user message`,
      preview: 'old user message',
      origin: { kind: 'user' },
      when: 'after_turn',
    })
    assert.equal(sendRes.landed, 'queue')
    assert.equal(sendRes.queue?.items?.length, 1, 'node.session.send must return updated queue inline')
    assert.equal(sendRes.queue.items[0].preview, 'old user message')

    const longEditedBody = 'Updated body '.repeat(25) + 'END_MARKER'
    const editRes = await s.hub.call('node.session.queue_edit', { sessionId: 'QCTX1', inputId: U(51), text: longEditedBody })
    assert.equal(editRes.updated, true)
    assert.equal(editRes.queue.items[0].preview, longEditedBody.slice(0, 200), 'stale explicit preview must be cleared on edit')
    assert.equal(editRes.queue.items[0].text, longEditedBody, 'queueSnapshot must expose full text for >200-char user items')

    noSteerStub.finishTurn()
    await waitFor(() => noSteerStub.prompts.length === 2, 4000, 'flushed edited prompt with preserved context')
    assert.equal(noSteerStub.prompts[1], `${prefix}${longEditedBody}`)

    // 2. Atomic edit + steer on steer=true agent
    await s.hub.call('node.session.open', { agentId: 'steer-ok', mode: 'new', cwd: s.work, writes: false, sessionId: 'QAT1' })
    await s.hub.call('node.session.send', { sessionId: 'QAT1', inputId: U(60), text: 'turn 1', when: 'now' })
    await s.hub.call('node.session.send', { sessionId: 'QAT1', inputId: U(61), text: 'stale queued', origin: { kind: 'user' }, when: 'after_turn' })
    const atomicSteer = await s.hub.call('node.session.queue_steer', {
      sessionId: 'QAT1',
      inputId: U(61),
      text: 'fresh atomic steer text',
    })
    assert.equal(atomicSteer.steered, true)
    assert.equal(atomicSteer.landed, 'steer')
    assert.deepEqual(steerStub.steers, ['fresh atomic steer text'])

    // 3. Atomic edit + stop_and_send on steer=false agent
    await s.hub.call('node.session.open', { agentId: 'no-steer', mode: 'new', cwd: s.work, writes: false, sessionId: 'QAT2' })
    await s.hub.call('node.session.send', { sessionId: 'QAT2', inputId: U(70), text: 'turn 1', when: 'now' })
    await s.hub.call('node.session.send', { sessionId: 'QAT2', inputId: U(71), text: 'stale stop-and-send', origin: { kind: 'user' }, when: 'after_turn' })
    const atomicStopSend = await s.hub.call('node.session.queue_steer', {
      sessionId: 'QAT2',
      inputId: U(71),
      stopIfUnsupported: true,
      text: 'fresh stop-and-send text',
    })
    assert.equal(atomicStopSend.steered, true)
    assert.equal(atomicStopSend.stopAndSent, true)
    assert.equal(noSteerStub.prompts.at(-1), 'fresh stop-and-send text')

    // 4. Atomic text edit on non-user queued item is rejected
    await s.hub.call('node.session.send', { sessionId: 'QAT2', inputId: U(72), text: 'auto wake', origin: { kind: 'automation', source: 'wake:reminder_due' }, when: 'after_turn' })
    const rejAuto = await s.hub.call('node.session.queue_steer', {
      sessionId: 'QAT2',
      inputId: U(72),
      text: 'cannot overwrite auto',
    })
    assert.equal(rejAuto.steered, false)
    assert.equal(rejAuto.code, 'not_cancellable')

    // 5. >40,000-char user item flags textTruncated: true (never sends truncated preview as editable fullText)
    const hugeBody = 'Z'.repeat(41_000)
    const hugeRes = await s.hub.call('node.session.send', {
      sessionId: 'QAT2',
      inputId: U(73),
      text: hugeBody,
      origin: { kind: 'user' },
      when: 'after_turn',
    })
    const hugeItem = hugeRes.queue?.items?.find((i: any) => i.inputId === U(73))
    assert.equal(hugeItem?.text, undefined)
    assert.equal(hugeItem?.textTruncated, true)
  } finally {
    await s.node.stop(); await s.hub.close(); rmSync(s.root, { recursive: true, force: true })
  }
})

test('stopAndSend rejects queue_full BEFORE cancelling active turn', async () => {
  let cancelCalls = 0
  const base = makeStubAdapter({ canSteer: false })
  const origOpen = base.adapter.open
  const adapter: AgentAdapter = {
    ...base.adapter,
    open: async (o) => {
      const ses = await origOpen(o)
      return {
        ...ses,
        cancel: async () => { cancelCalls += 1 },
      }
    },
  }
  const s = await setup([{ id: 'full-q', adapter }])
  try {
    await s.hub.call('node.session.open', { agentId: 'full-q', mode: 'new', cwd: s.work, writes: false, sessionId: 'QFULL1' })
    await s.hub.call('node.session.send', { sessionId: 'QFULL1', inputId: U(100), text: 'active turn', when: 'now' })
    for (let i = 1; i <= 20; i++) {
      const qr = await s.hub.call('node.session.send', { sessionId: 'QFULL1', inputId: U(100 + i), text: `q${i}`, when: 'after_turn' })
      assert.equal(qr.landed, 'queue')
    }
    const rej = await s.hub.call('node.session.send', {
      sessionId: 'QFULL1',
      inputId: U(200),
      text: 'overflow stopAndSend',
      when: 'interrupt',
      stopAndSend: true,
    })
    assert.equal(rej.landed, 'rejected')
    assert.equal(rej.code, 'queue_full')
    assert.equal(cancelCalls, 0, 'stopAndSend must NOT cancel active turn when queue is already full')
  } finally {
    await s.node.stop(); await s.hub.close(); rmSync(s.root, { recursive: true, force: true })
  }
})

test('lazy session open skips adapter.open, forkOffline avoids opening source, and stop releases lease inline', async () => {
  let openCalls = 0
  let offlineForkCalls = 0
  const base = makeStubAdapter({ canSteer: false })
  const adapter: AgentAdapter = {
    ...base.adapter,
    capabilities: () => ({ fork: 'native', ask: [], steer: false, queue: { supported: true, durable: false }, withdraw: true, discover: false }),
    open: async (o) => {
      openCalls += 1
      return base.adapter.open(o)
    },
    forkOffline: async (engineRef) => {
      offlineForkCalls += 1
      return { forkRef: `${engineRef}-offline-fork` }
    },
  }
  const s = await setup([{ id: 'fast-fork', adapter }])
  try {
    // 1. Lazy resume open registers metadata without spawning adapter.open
    const lazyRes = await s.hub.call('node.session.open', {
      agentId: 'fast-fork',
      mode: 'resume',
      engineRef: 'eng-src-1',
      cwd: s.work,
      writes: false,
      sessionId: 'LAZY1',
      lazy: true,
    })
    assert.equal(lazyRes.session.id, 'LAZY1')
    assert.equal(openCalls, 0, 'lazy resume open must NOT spawn adapter.open')

    // 2. Forking an unopened/idle session with engineRef uses forkOffline without calling adapter.open
    const forkRes = await s.hub.call('node.session.fork', {
      sessionId: 'LAZY1',
      boundary: 'last_turn_end',
      writes: false,
    })
    assert.equal(forkRes.forkRef, 'eng-src-1-offline-fork')
    assert.equal(offlineForkCalls, 1)
    assert.equal(openCalls, 0, 'forkOffline must avoid spawning source adapter')

    // 3. Inline lease release on node.session.stop
    await s.hub.call('node.lease.acquire', { cwd: s.work, sessionId: 'W1' })
    await s.hub.call('node.session.open', { agentId: 'fast-fork', mode: 'new', cwd: s.work, writes: true, sessionId: 'W1' })
    const stopRes = await s.hub.call('node.session.stop', { sessionId: 'W1', dropQueue: true, releaseLease: true })
    assert.equal(stopRes.leaseReleased, true)
    // Lease is now free and can be acquired immediately by another session without a second node.lease.release RPC
    const reacquire = await s.hub.call('node.lease.acquire', { cwd: s.work, sessionId: 'W2' })
    assert.ok(reacquire.lease?.leaseId)
  } finally {
    await s.node.stop(); await s.hub.close(); rmSync(s.root, { recursive: true, force: true })
  }
})
