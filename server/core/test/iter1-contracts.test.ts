import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { FEATURES } from '@anywhereai/protocol'
import { makeEnv, TestDevice, ev, waitFor, type Env } from './helpers.ts'
import { SourcesService } from '../src/sources/service.ts'
import { buildWindows, claimWindow, windowEvents } from '../src/extract/windows.ts'
import { insertCandidates, markCandidate } from '../src/extract/candidates.ts'
import { loadStructure } from '../src/extract/structure.ts'

let env: Env
before(async () => { env = await makeEnv({ AA_MONITOR_ASSESS: 'anywhere' }) })
after(async () => { await env.close() })

test('Contract A: GET /api/v1/tasks, POST /api/v1/agents/:id/stop, and POST /api/v1/sessions/stop-all', async () => {
  const p1 = await env.pairDevice('stop-d1')
  const p2 = await env.pairDevice('stop-d2')
  const d1 = new TestDevice(env, p1.token, 'stop-d1')
  const d2 = new TestDevice(env, p2.token, 'stop-d2')
  const caps = { fork: 'none', ask: ['digest'], steer: true, queue: { supported: true, durable: false }, withdraw: true, discover: false }
  d1.agents = [
    { id: 'agent-1', kind: 'cli', engine: { runtime: 'claude' }, state: 'ready', capabilities: caps },
    { id: 'agent-2', kind: 'cli', engine: { runtime: 'codex' }, state: 'ready', capabilities: caps },
  ]
  d2.agents = [{ id: 'agent-2', kind: 'cli', engine: { runtime: 'codex' }, state: 'ready', capabilities: caps }]
  const stoppedCalls: Array<{ dev: string; sessionId: string; dropQueue: boolean; reason?: string }> = []
  d1.handlers.set('node.session.stop', (p) => { stoppedCalls.push({ dev: 'd1', ...p }); return { stopped: true, droppedInputs: p.dropQueue ? 2 : 0 } })
  d2.handlers.set('node.session.stop', (p) => { stoppedCalls.push({ dev: 'd2', ...p }); return { stopped: true, droppedInputs: 0 } })

  await d1.connect()
  await d2.connect()
  try {
    await d1.upsertSession('s-a1-run', { agentId: 'agent-1' })
    await d1.append('s-a1-run', [ev('s-a1-run', 'turn_started', 1)])
    await d1.upsertSession('s-a1-idle', { agentId: 'agent-1' })
    await d1.upsertSession('s-a2-run', { agentId: 'agent-2' })
    await d1.append('s-a2-run', [ev('s-a2-run', 'turn_started', 1)])
    await d2.upsertSession('s-d2-run', { agentId: 'agent-2' })
    await d2.append('s-d2-run', [ev('s-d2-run', 'turn_started', 1)])

    const tasksSvc = env.core.chief.tasks
    const tk1 = await tasksSvc.create('user', { title: 't1', agentId: 'agent-1', deviceId: p1.deviceId })
    await tasksSvc.update(tk1.id, { state: 'running', addSession: 's-a1-run' })
    const tk2 = await tasksSvc.create('user', { title: 't2', agentId: 'agent-2', deviceId: p1.deviceId })
    await tasksSvc.update(tk2.id, { state: 'waiting_user', addSession: 's-a2-run' })
    const tkDone = await tasksSvc.create('user', { title: 'tDone', agentId: 'agent-1', deviceId: p1.deviceId })
    await tasksSvc.accept(tkDone.id, ['done'])

    // Client token auth & list filters
    const clientRead = await env.pairDevice('c-read', 'client', 'read')
    const clientWrite = await env.pairDevice('c-write', 'client', 'write')
    const allRes = await env.http('GET', '/api/v1/tasks', { token: clientRead.token })
    assert.equal(allRes.status, 200)
    assert.ok(allRes.body.tasks.length >= 3)
    const openRes = await env.http('GET', '/api/v1/tasks?open=true', { token: clientRead.token })
    assert.ok(openRes.body.tasks.some((t: any) => t.id === tk1.id))
    assert.ok(!openRes.body.tasks.some((t: any) => t.id === tkDone.id))
    const runRes = await env.http('GET', '/api/v1/tasks?state=running&limit=1', { token: clientRead.token })
    assert.equal(runRes.body.tasks.length, 1)
    assert.equal(runRes.body.tasks[0].id, tk1.id)

    // Scope enforcement on emergency stop endpoints
    assert.equal((await env.http('POST', '/api/v1/sessions/stop-all', { token: clientRead.token, body: {} })).status, 403)
    assert.equal((await env.http('POST', '/api/v1/agents/agent-1/stop', { token: clientRead.token, body: {} })).status, 403)

    // Per-agent stop scoped to d1: stops s-a1-run only, pauses tk1, leaves tk2 and s-a2-run untouched
    const agStop = await env.http('POST', `/api/v1/agents/agent-1/stop?deviceId=${p1.deviceId}`, { token: clientWrite.token, body: { reason: 'user panic' } })
    assert.equal(agStop.status, 200, JSON.stringify(agStop.body))
    assert.deepEqual(agStop.body, { stoppedSessions: 1, stoppedIds: ['s-a1-run'], failed: [], droppedInputs: 2, humanStopped: true, pausedTaskIds: [tk1.id] })
    assert.equal((await tasksSvc.get(tk1.id))?.state, 'paused_by_human')
    assert.equal((await tasksSvc.get(tk2.id))?.state, 'waiting_user')
    assert.equal((await tasksSvc.get(tkDone.id))?.state, 'done')

    // Take d2 offline, mark s-a1-run idle so stop-all targets s-a2-run (online) + s-d2-run (offline)
    await env.db.query(`UPDATE sessions SET state='idle' WHERE id='s-a1-run'`)
    d2.close()
    await waitFor(() => !env.hub.isOnline(p2.deviceId))

    const stopAll = await env.http('POST', '/api/v1/sessions/stop-all', { token: clientWrite.token, body: { dropQueue: false, reason: 'emergency' } })
    assert.equal(stopAll.status, 200, JSON.stringify(stopAll.body))
    assert.equal(stopAll.body.stoppedSessions, 1)
    assert.deepEqual(stopAll.body.stoppedIds, ['s-a2-run'])
    assert.deepEqual(stopAll.body.failed, [{ sessionId: 's-d2-run', code: 'E_DEVICE_OFFLINE' }])
    assert.equal(stopAll.body.droppedInputs, 0)
    assert.equal(stopAll.body.humanStopped, true)
    assert.deepEqual(stopAll.body.pausedTaskIds, [tk2.id])
    assert.equal((await tasksSvc.get(tk2.id))?.state, 'paused_by_human')
    assert.equal((await tasksSvc.get(tkDone.id))?.state, 'done')

    // Audit trail recorded
    const audits = (await env.db.query<{ action: string }>(`SELECT action FROM audit_log WHERE action IN ('agent.stop', 'session.stop_all') ORDER BY id`)).rows.map((r) => r.action)
    assert.deepEqual(audits, ['agent.stop', 'session.stop_all'])
  } finally {
    d1.close(); d2.close()
  }
})

test('Contract B: DELETE/PATCH/POST steer queue REST endpoints forward to device and return 409 on conflict', async () => {
  const p = await env.pairDevice('q-dev')
  const d = new TestDevice(env, p.token, 'q-dev')
  d.features = [FEATURES.queueSteerText]
  await d.connect()
  try {
    await d.upsertSession('q-ses', { state: 'running' })
    const id1 = randomUUID()
    const id2 = randomUUID()

    let editOk = true
    let steerOk = true
    let withdrawOk = true
    d.handlers.set('node.session.queue_edit', (params) => (
      editOk
        ? { updated: true, queue: { sessionId: params.sessionId, revision: 5, items: [{ inputId: params.inputId, status: 'queued', position: 0, preview: params.text.slice(0, 200) }] } }
        : { updated: false, code: 'not_queued' }
    ))
    d.handlers.set('node.session.queue_steer', (params) => (
      steerOk
        ? { steered: true, landed: 'steer', queue: { sessionId: params.sessionId, revision: 6, items: [] } }
        : { steered: false, code: 'unsupported' }
    ))
    d.handlers.set('node.session.withdraw', () => (
      withdrawOk
        ? { withdrawn: true, queue: { sessionId: 'q-ses', revision: 7, items: [] } }
        : { withdrawn: false, code: 'not_queued' }
    ))

    const patchRes = await env.http('PATCH', `/api/v1/sessions/q-ses/queue/${id1}`, { body: { text: 'edited prompt' } })
    assert.equal(patchRes.status, 200, JSON.stringify(patchRes.body))
    assert.equal(patchRes.body.updated, true)
    assert.equal(patchRes.body.queue.items[0].preview, 'edited prompt')

    const steerRes = await env.http('POST', `/api/v1/sessions/q-ses/queue/${id1}/steer`, { body: {} })
    assert.equal(steerRes.status, 200, JSON.stringify(steerRes.body))
    assert.equal(steerRes.body.steered, true); assert.equal(steerRes.body.landed, 'steer')

    const delRes = await env.http('DELETE', `/api/v1/sessions/q-ses/queue/${id2}`)
    assert.equal(delRes.status, 200, JSON.stringify(delRes.body))
    assert.equal(delRes.body.withdrawn, true)

    // Conflict (409) when item is no longer pending / unsupported
    editOk = false; steerOk = false; withdrawOk = false
    const c1 = await env.http('PATCH', `/api/v1/sessions/q-ses/queue/${id1}`, { body: { text: 'late' } })
    assert.equal(c1.status, 409); assert.equal(c1.body.error.code, 'E_CONFLICT')
    const c2 = await env.http('POST', `/api/v1/sessions/q-ses/queue/${id1}/steer`, { body: {} })
    assert.equal(c2.status, 409); assert.equal(c2.body.error.code, 'E_CONFLICT')
    const c3 = await env.http('DELETE', `/api/v1/sessions/q-ses/queue/${id2}`)
    assert.equal(c3.status, 409); assert.equal(c3.body.error.code, 'E_CONFLICT')

    // Validation (400)
    assert.equal((await env.http('PATCH', `/api/v1/sessions/q-ses/queue/not-uuid`, { body: { text: 'x' } })).status, 400)
    assert.equal((await env.http('PATCH', `/api/v1/sessions/q-ses/queue/${id1}`, { body: { text: '' } })).status, 400)
    assert.equal((await env.http('PATCH', `/api/v1/sessions/q-ses/queue/${id1}`, { body: { text: '   ' } })).status, 400)
    assert.equal((await env.http('POST', `/api/v1/sessions/q-ses/queue/${id1}/steer`, { body: { text: '   ' } })).status, 400)

    // Atomic edit + steer, stale preview clearing in deliveries ledger, and per-session serialization of concurrent edit -> steer
    editOk = true; steerOk = true
    const id3 = randomUUID()
    await env.db.query(
      `INSERT INTO deliveries(session_id, client_message_id, input_id, params_hash, status, payload, created_at, updated_at)
       VALUES ('q-ses', $1, $2, 'h1', 'landed', $3::jsonb, 1000, 1000)`,
      [`cm_${id3}`, id3, JSON.stringify({ text: 'old', preview: 'stale preview', when: 'after_turn' })],
    )
    const callOrder: string[] = []
    let steerReceivedText: string | undefined
    d.handlers.set('node.session.queue_edit', async (params) => {
      callOrder.push(`edit:start:${params.text}`)
      await new Promise((r) => setTimeout(r, 40))
      callOrder.push(`edit:end:${params.text}`)
      return { updated: true, queue: { sessionId: params.sessionId, revision: 10, items: [{ inputId: params.inputId, status: 'queued', position: 0, preview: params.text.slice(0, 200) }] } }
    })
    d.handlers.set('node.session.queue_steer', (params) => {
      callOrder.push(`steer:${params.text ?? ''}`)
      steerReceivedText = params.text
      return { steered: true, landed: 'steer', queue: { sessionId: params.sessionId, revision: 11, items: [] } }
    })
    const [pEdit, pSteer] = await Promise.all([
      env.http('PATCH', `/api/v1/sessions/q-ses/queue/${id3}`, { body: { text: 'step1 edit' } }),
      env.http('POST', `/api/v1/sessions/q-ses/queue/${id3}/steer`, { body: { stopIfUnsupported: true, text: 'step2 atomic steer' } }),
    ])
    assert.equal(pEdit.status, 200, JSON.stringify(pEdit.body))
    assert.equal(pSteer.status, 200, JSON.stringify(pSteer.body))
    assert.equal(steerReceivedText, 'step2 atomic steer')
    assert.deepEqual(callOrder, ['edit:start:step1 edit', 'edit:end:step1 edit', 'steer:step2 atomic steer'], 'hub must serialize edit and steer per session')

    const ledgerRow = (await env.db.query<{ payload: { text?: string; preview?: string } }>(
      `SELECT payload FROM deliveries WHERE session_id='q-ses' AND input_id=$1`,
      [id3],
    )).rows[0]
    assert.equal(ledgerRow?.payload.text, 'step2 atomic steer')
    assert.equal(ledgerRow?.payload.preview, undefined, 'stale preview must be cleared from deliveries.payload on edit/steer')

    // Inline lease release on POST /sessions/:id/stop skips second node.lease.release RPC when device reports leaseReleased: true
    let leaseReleaseRpcCount = 0
    let stopSawReleaseLease = false
    d.handlers.set('node.lease.release', () => { leaseReleaseRpcCount += 1; return { released: true } })
    d.handlers.set('node.session.stop', (params) => {
      stopSawReleaseLease = params.releaseLease === true
      return { stopped: true, droppedInputs: 0, leaseReleased: true }
    })
    await d.upsertSession('q-write-ses', { state: 'running', writes: true, permissionMode: 'write', cwd: '/tmp/q-write-cwd' })
    const stopRes = await env.http('POST', '/api/v1/sessions/q-write-ses/stop', { body: { dropQueue: false } })
    assert.equal(stopRes.status, 200, JSON.stringify(stopRes.body))
    assert.equal(stopSawReleaseLease, true, 'stopSession must request inline lease release for write sessions')
    assert.equal(leaseReleaseRpcCount, 0, 'hub must skip redundant node.lease.release RPC when leaseReleased: true')
    assert.equal((await env.store.getRow('q-write-ses'))?.writes, false, 'hub mirror must still release writes')

    // store.setQueue duplicate-revision fast-path ignores stale pushes while preserving wrong-device ownership rejection
    const applied1 = await env.store.setQueue(p.deviceId, { sessionId: 'q-ses', revision: 20, items: [] })
    assert.equal(applied1, true)
    const appliedDup = await env.store.setQueue(p.deviceId, { sessionId: 'q-ses', revision: 20, items: [] })
    assert.equal(appliedDup, false)
    await assert.rejects(
      env.store.setQueue('other-device-id', { sessionId: 'q-ses', revision: 20, items: [] }),
      (e: { code?: string }) => e.code === 'E_SESSION_NOT_FOUND',
    )

    // Backward compatibility: older DeviceNode without `queue.steer_text` feature receives sequential queue_edit -> queue_steer
    const pLegacy = await env.pairDevice('q-legacy-dev')
    const dLegacy = new TestDevice(env, pLegacy.token, 'q-legacy-dev')
    dLegacy.features = []
    await dLegacy.connect()
    try {
      await dLegacy.upsertSession('q-legacy-ses', { state: 'running' })
      const legacyId = randomUUID()
      const legacyCalls: Array<{ method: string; text?: string }> = []
      dLegacy.handlers.set('node.session.queue_edit', (params) => {
        legacyCalls.push({ method: 'queue_edit', text: params.text })
        return { updated: true, queue: { sessionId: params.sessionId, revision: 1, items: [{ inputId: params.inputId, status: 'queued', position: 0, preview: params.text }] } }
      })
      dLegacy.handlers.set('node.session.queue_steer', (params) => {
        legacyCalls.push({ method: 'queue_steer', ...(params.text !== undefined ? { text: params.text } : {}) })
        return { steered: true, landed: 'steer', queue: { sessionId: params.sessionId, revision: 2, items: [] } }
      })
      const legRes = await env.http('POST', `/api/v1/sessions/q-legacy-ses/queue/${legacyId}/steer`, {
        body: { stopIfUnsupported: true, text: 'edited on legacy node' },
      })
      assert.equal(legRes.status, 200, JSON.stringify(legRes.body))
      assert.deepEqual(legacyCalls, [
        { method: 'queue_edit', text: 'edited on legacy node' },
        { method: 'queue_steer' },
      ], 'older device without queue.steer_text must receive queue_edit then queue_steer (without text)')
    } finally {
      dLegacy.close()
    }
  } finally {
    d.close()
  }
})

test('Contract C: GET /api/v1/extraction/inbox includes needs_review task candidates and POST /retry re-emits task_candidate wake', async () => {
  const srcSvc = new SourcesService(env.db)
  const { source } = await srcSvc.create({
    kind: 'wechat',
    name: '项目群',
    cloudAnalysis: true,
    monitoring: { mode: 'selected', targets: [{ id: 'g1', kind: 'group', label: '核心群', enabled: true, note: '' }] },
  })
  const t0 = Date.parse('2026-11-28T10:00:00Z')
  await srcSvc.ingest(source.id, {
    events: [
      { externalId: 'e1', occurredAt: new Date(t0).toISOString(), kind: 'message', actor: 'Alice', conversation: '核心群', text: '请排查生产环境报错', subject: { id: 'g1', kind: 'group', label: '核心群' } },
      { externalId: 'e2', occurredAt: new Date(t0 + 1000).toISOString(), kind: 'message', actor: 'Bob', conversation: '核心群', text: '下周三开设计评审会', subject: { id: 'g1', kind: 'group', label: '核心群' } },
    ],
  })
  await buildWindows(env.db, { idleMinutes: 10 }, t0 + 3600_000)
  const win = await claimWindow(env.db, t0 + 3600_000)
  assert.ok(win)
  const events = await windowEvents(env.db, win!)
  const structure = await loadStructure(env.db, {})
  const ins = await insertCandidates({ db: env.db, sourceId: source.id, windowId: win!.id, sourceKind: 'wechat', events, structure }, [
    { kind: 'task', title: '排查生产报错', confidence: 0.9, evidence: [{ sourceId: source.id, externalId: 'e1', quote: '请排查生产环境报错' }], goal: '定位根因并修复', doneWhen: ['修复上线'], why: '' },
    { kind: 'todo', title: '设计评审会', confidence: 0.85, evidence: [{ sourceId: source.id, externalId: 'e2', quote: '下周三开设计评审会' }], target: { path: 'inbox/tasks', section: '## 待办', base_revision: 0 }, line: { text: '下周三开设计评审会' }, why: '' },
  ])
  const taskCand = ins.inserted.find((c) => c.kind === 'task')!
  assert.ok(taskCand)
  await markCandidate(env.db, taskCand.id, { status: 'needs_review', by: 'system', reason: '评估失败：E_TIMEOUT' }, Date.now())

  // GET /api/v1/extraction/inbox must include needs_review task candidates
  const inboxRes = await env.http('GET', '/api/v1/extraction/inbox')
  assert.equal(inboxRes.status, 200)
  const found = inboxRes.body.candidates.find((c: any) => c.id === taskCand.id)
  assert.ok(found, 'needs_review task candidate must be returned by extraction/inbox')
  assert.equal(found.status, 'needs_review')
  assert.equal(found.decisionReason, '评估失败：E_TIMEOUT')

  // POST /api/v1/candidates/:id/retry resets to pending, returns candidate, and emits task_candidate wake
  const retryRes = await env.http('POST', `/api/v1/candidates/${taskCand.id}/retry`, { body: {} })
  assert.equal(retryRes.status, 200, JSON.stringify(retryRes.body))
  assert.equal(retryRes.body.ok, true)
  assert.equal(retryRes.body.candidate.status, 'pending')
  assert.equal(retryRes.body.candidate.decisionReason, undefined)

  await waitFor(async () => {
    const wakes = (await env.db.query<{ kind: string; status: string }>(`SELECT kind, status FROM chief_wakes WHERE dedupe_key LIKE $1`, [`task_candidate:${taskCand.id}:retry:%`])).rows
    return wakes.some((w) => w.kind === 'task_candidate' && w.status === 'pending')
  }, 3000)

  // Retrying an already-pending candidate fails with 409 E_CANDIDATE_DECIDED
  const conflictRes = await env.http('POST', `/api/v1/candidates/${taskCand.id}/retry`, { body: {} })
  assert.equal(conflictRes.status, 409)
  assert.equal(conflictRes.body.error.code, 'E_CANDIDATE_DECIDED')
})
