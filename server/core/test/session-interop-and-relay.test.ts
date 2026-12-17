/**
 * End-to-end Hub REST + WebSocket tests for:
 *  - GET /api/v1/devices/:id/external-sessions
 *  - POST /api/v1/sessions/import (full timeline import + idempotent re-import)
 *  - POST /api/v1/sessions/:id/sync-external (incremental catch-up deduplicated by source_stream/source_seq)
 *  - PATCH /api/v1/sessions/:id (title writeback forwarded to device `node.session.configure`)
 *  - GET /api/v1/devices (passes through `meta: { transport: 'ssh-relay', relayedBy, sshHost }`)
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { buildChiefBoard } from '../src/chief/board.ts'
import { ADMIN, makeEnv, openSse, sleep, stopShared, TestDevice, nodeHello, type Env } from './helpers.ts'

let env: Env
let dev: TestDevice
let devId: string
let configureCalls: Array<Record<string, unknown>> = []
let externalTurns = 1

before(async () => {
  env = await makeEnv()
  const p = await env.pairDevice('my-server-relay')
  devId = p.deviceId
  dev = new TestDevice(env, p.token, 'my-server-relay')
  dev.agents = [
    {
      id: 'codex',
      kind: 'cli',
      name: 'Codex',
      state: 'ready',
      engine: { runtime: 'codex', model: 'gpt-5.2' },
      capabilities: {
        fork: 'native',
        ask: ['fork', 'snapshot'],
        steer: true,
        queue: { supported: true, durable: false },
        withdraw: false,
        discover: true,
        resume: true,
      },
    },
  ]

  dev.handlers.set('node.lease.acquire', (params: Record<string, unknown>) => ({
    lease: {
      leaseId: 'l1',
      deviceId: devId,
      cwd: String(params['cwd'] ?? '/home/dev/app'),
      sessionId: String(params['sessionId'] ?? 's'),
      acquiredAt: Date.now(),
      expiresAt: Date.now() + 60_000,
    },
  }))
  dev.handlers.set('node.lease.release', () => ({ released: true }))
  dev.handlers.set('node.session.configure', (params: Record<string, unknown>) => {
    configureCalls.push(params)
    return {
      session: {
        id: params['sessionId'],
        agentId: 'codex',
        title: params['title'] ?? '',
        state: 'idle',
        startedBy: 'device',
        writes: true,
      },
    }
  })
  dev.handlers.set('node.session.open', (params: Record<string, unknown>) => ({
    session: {
      id: params['sessionId'],
      agentId: params['agentId'],
      title: params['title'] ?? '',
      cwd: params['cwd'],
      engineRef: params['engineRef'],
      state: 'idle',
      startedBy: params['startedBy'] ?? 'device',
      writes: params['writes'] ?? true,
      permissionMode: params['permissionMode'] ?? 'write',
    },
  }))
  dev.handlers.set('node.session.discover', () => ({
    sessions: [
      {
        agentId: 'codex',
        engine: 'codex',
        engineRef: 'ext-codex-99',
        title: 'Desktop Codex Chat',
        cwd: '/home/dev/app',
        model: 'gpt-5.2',
        lastAt: 1_795_800_000_000,
        sourceStore: 'codex-desktop',
        sourceLabel: 'Codex Desktop (~/.codex)',
        canImportHistory: true,
      },
    ],
  }))
  dev.handlers.set('node.session.import_history', (params: Record<string, unknown>) => {
    const sid = String(params['sessionId'])
    const ref = String(params['engineRef'])
    const after = typeof params['afterSourceSeq'] === 'number' ? params['afterSourceSeq'] : -1
    const all = [
      {
        kind: 'user_message',
        input: 'First desktop prompt',
        evidence: 'conversation',
        sessionId: sid,
        agentPath: [],
        receivedAt: 1_795_800_000_000,
        source: { streamId: `import:${ref}`, seq: 0, index: 0 },
      },
      {
        kind: 'turn_started',
        sessionId: sid,
        agentPath: [],
        receivedAt: 1_795_800_000_001,
        source: { streamId: `import:${ref}`, seq: 1, index: 0 },
      },
      {
        kind: 'text_delta',
        text: 'First desktop reply',
        sessionId: sid,
        agentPath: [],
        receivedAt: 1_795_800_000_002,
        source: { streamId: `import:${ref}`, seq: 2, index: 0 },
      },
      {
        kind: 'turn_ended',
        outcome: { kind: 'completed' },
        sessionId: sid,
        agentPath: [],
        receivedAt: 1_795_800_000_003,
        source: { streamId: `import:${ref}`, seq: 3, index: 0 },
      },
      ...(externalTurns >= 2
        ? [
            {
              kind: 'user_message',
              input: 'Second turn from Codex Desktop',
              evidence: 'conversation',
              sessionId: sid,
              agentPath: [],
              receivedAt: 1_795_800_010_000,
              source: { streamId: `import:${ref}`, seq: 4, index: 0 },
            },
            {
              kind: 'turn_started',
              sessionId: sid,
              agentPath: [],
              receivedAt: 1_795_800_010_001,
              source: { streamId: `import:${ref}`, seq: 5, index: 0 },
            },
            {
              kind: 'text_delta',
              text: 'Second desktop reply',
              sessionId: sid,
              agentPath: [],
              receivedAt: 1_795_800_010_002,
              source: { streamId: `import:${ref}`, seq: 6, index: 0 },
            },
            {
              kind: 'turn_ended',
              outcome: { kind: 'completed' },
              sessionId: sid,
              agentPath: [],
              receivedAt: 1_795_800_010_003,
              source: { streamId: `import:${ref}`, seq: 7, index: 0 },
            },
          ]
        : []),
    ]
    const filtered = all.filter((e) => e.source.seq > after)
    const nextSourceSeq = filtered.length > 0 ? filtered[filtered.length - 1]!.source.seq : Math.max(0, after)
    return {
      title: 'Desktop Codex Chat',
      cwd: '/home/dev/app',
      model: 'gpt-5.2',
      events: filtered,
      nextSourceSeq,
      hasMore: false,
      truncated: false,
    }
  })

  await dev.connect({ hello: false })
  const hello = nodeHello('my-server-relay', 1, dev.agents, [])
  hello.meta = { transport: 'ssh-relay', sshHost: 'my-server', relayedBy: 'dev_mac_1' }
  await dev.rpc('core.hello', { protocolVersions: ['1.0'], deviceToken: dev.token, client: { kind: 'node', version: '0' }, node: hello })
})

after(async () => {
  dev.close()
  await env.close()
  await stopShared()
})

test('GET /api/v1/devices exposes ssh-relay metadata from NodeHello', async () => {
  const r = await env.http('GET', '/api/v1/devices')
  assert.equal(r.status, 200)
  const found = (r.body.devices as Array<Record<string, unknown>>).find((d) => d['id'] === devId)
  assert.ok(found)
  assert.deepEqual(found!['meta'], { transport: 'ssh-relay', sshHost: 'my-server', relayedBy: 'dev_mac_1' })
})

test('external-sessions discover, full import, idempotent re-import, incremental sync, and title writeback work end-to-end', async () => {
  // 1. Discover external sessions (not imported yet)
  const disc1 = await env.http('GET', `/api/v1/devices/${devId}/external-sessions`)
  assert.equal(disc1.status, 200)
  assert.equal(disc1.body.sessions.length, 1)
  assert.equal(disc1.body.sessions[0].engineRef, 'ext-codex-99')
  assert.equal(disc1.body.sessions[0].importedSessionId, undefined)

  // 2. Import full history
  const imp = await env.http('POST', '/api/v1/sessions/import', {
    body: {
      deviceId: devId,
      agentId: 'codex',
      engineRef: 'ext-codex-99',
      sourceStore: 'codex-desktop',
    },
  })
  assert.equal(imp.status, 201, JSON.stringify(imp.body))
  assert.equal(imp.body.alreadyImported, false)
  assert.equal(imp.body.importedEvents, 4)
  const sessionId = imp.body.session.id as string
  assert.equal(imp.body.session.title, 'Desktop Codex Chat')

  const snap1 = await env.http('GET', `/api/v1/sessions/${sessionId}/snapshot`)
  assert.equal(snap1.status, 200)
  assert.equal(snap1.body.events.length, 4)
  assert.equal(snap1.body.events[0].input, 'First desktop prompt')

  // 3. Discover now annotates importedSessionId
  const disc2 = await env.http('GET', `/api/v1/devices/${devId}/external-sessions`)
  assert.equal(disc2.body.sessions[0].importedSessionId, sessionId)

  // 4. Re-importing is idempotent (no duplicate session or duplicate events)
  const impAgain = await env.http('POST', '/api/v1/sessions/import', {
    body: { deviceId: devId, agentId: 'codex', engineRef: 'ext-codex-99' },
  })
  assert.equal(impAgain.status, 200)
  assert.equal(impAgain.body.alreadyImported, true)
  assert.equal(impAgain.body.session.id, sessionId)
  assert.equal(impAgain.body.importedEvents, 0)

  // 5. Incremental sync catches up new turns written in Codex Desktop
  externalTurns = 2
  const synced = await env.http('POST', `/api/v1/sessions/${sessionId}/sync-external`, { body: {} })
  assert.equal(synced.status, 200)
  assert.equal(synced.body.importedEvents, 4)

  const snap2 = await env.http('GET', `/api/v1/sessions/${sessionId}/snapshot`)
  assert.equal(snap2.body.events.length, 8)
  assert.ok(snap2.body.events.some((e: Record<string, unknown>) => e['input'] === 'Second turn from Codex Desktop'))

  // 6. Renaming the session stays hub-owned (no node.session.configure call) and notifies the device via `node.session.title_sync`
  configureCalls = []
  dev.notifications = []
  const patched = await env.http('PATCH', `/api/v1/sessions/${sessionId}`, { body: { title: 'Synced Renamed Title' } })
  assert.equal(patched.status, 200)
  assert.equal(patched.body.session.title, 'Synced Renamed Title')
  const deadline = Date.now() + 2_000
  while (!dev.notifications.some((n) => n.method === 'node.session.title_sync') && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20))
  }
  assert.equal(configureCalls.length, 0, 'title-only PATCH must not call node.session.configure')
  const syncNotif = dev.notifications.find((n) => n.method === 'node.session.title_sync')
  assert.ok(syncNotif, 'expected node.session.title_sync notification')
  assert.deepEqual(syncNotif!.params, { sessionId, title: 'Synced Renamed Title' })
})

test('imported sessions auto-link to matching project directories and immediately extract Super Agent summaries without live wake spam', async () => {
  // Create two projects on devId: parent `/home/dev/workspace` and nested `/home/dev/workspace/billing`
  const parentProj = await env.http('POST', '/api/v1/projects', {
    body: {
      deviceId: devId,
      rootPath: '/home/dev/workspace',
      name: 'Workspace Root',
      collectExisting: false,
    },
  })
  assert.equal(parentProj.status, 201, JSON.stringify(parentProj.body))
  const parentId = parentProj.body.project.id as string

  const nestedProj = await env.http('POST', '/api/v1/projects', {
    body: {
      deviceId: devId,
      rootPath: '/home/dev/workspace/billing',
      name: 'Billing Service',
      collectExisting: false,
    },
  })
  assert.equal(nestedProj.status, 201, JSON.stringify(nestedProj.body))
  const nestedId = nestedProj.body.project.id as string

  // Override discover + import_history + open handlers for multi-session scenarios
  const prevDiscover = dev.handlers.get('node.session.discover')!
  const prevImport = dev.handlers.get('node.session.import_history')!
  const prevOpen = dev.handlers.get('node.session.open')!
  let retroHasSecondTurn = false

  dev.handlers.set('node.session.discover', () => ({
    sessions: [
      {
        agentId: 'codex',
        engine: 'codex',
        engineRef: 'ext-billing-sub',
        title: 'Fix Stripe webhook idempotency',
        cwd: '/home/dev/workspace/billing/packages/api',
        model: 'gpt-5.2',
        lastAt: 1_795_900_000_000,
        sourceStore: 'codex-desktop',
        sourceLabel: 'Codex Desktop (~/.codex)',
        canImportHistory: true,
      },
      {
        agentId: 'codex',
        engine: 'codex',
        engineRef: 'ext-symlink-proj',
        title: 'Symlink workspace session',
        cwd: '/home/dev/workspace',
        model: 'gpt-5.2',
        lastAt: 1_795_900_000_100,
        sourceStore: 'codex-cli',
        sourceLabel: 'Codex CLI',
        canImportHistory: true,
      },
      {
        agentId: 'codex',
        engine: 'codex',
        engineRef: 'ext-retro-proj',
        title: 'Early standalone chat',
        cwd: '/home/dev/later-project',
        model: 'gpt-5.2',
        lastAt: 1_795_900_000_200,
        sourceStore: 'codex-cli',
        sourceLabel: 'Codex CLI',
        canImportHistory: true,
      },
    ],
  }))

  dev.handlers.set('node.session.open', (params: Record<string, unknown>) => {
    // Simulate a device resolving `/home/dev/workspace` symlink to `/mnt/ssd/workspace`
    const resolvedCwd = params['engineRef'] === 'ext-symlink-proj' ? '/mnt/ssd/workspace' : params['cwd']
    return {
      session: {
        id: params['sessionId'],
        agentId: params['agentId'],
        title: params['title'] ?? '',
        cwd: resolvedCwd,
        engineRef: params['engineRef'],
        state: 'idle',
        startedBy: params['startedBy'] ?? 'device',
        writes: params['writes'] ?? true,
        permissionMode: params['permissionMode'] ?? 'write',
      },
    }
  })

  dev.handlers.set('node.session.import_history', (params: Record<string, unknown>) => {
    const sid = String(params['sessionId'])
    const ref = String(params['engineRef'])
    const after = typeof params['afterSourceSeq'] === 'number' ? params['afterSourceSeq'] : -1
    if (ref === 'ext-billing-sub') {
      const all = [
        {
          kind: 'user_message',
          input: 'Inspect Stripe webhook retries and add idempotency guard',
          evidence: 'conversation',
          sessionId: sid,
          agentPath: [],
          receivedAt: 1_795_900_000_000,
          source: { streamId: `import:${ref}`, seq: 0, index: 0 },
        },
        {
          kind: 'turn_started',
          sessionId: sid,
          agentPath: [],
          receivedAt: 1_795_900_000_001,
          source: { streamId: `import:${ref}`, seq: 1, index: 0 },
        },
        {
          kind: 'tool_call_started',
          callId: 'c1',
          tool: 'edit_file',
          toolKind: 'edit',
          locations: [{ path: '/home/dev/workspace/billing/packages/api/webhook.ts' }],
          sessionId: sid,
          agentPath: [],
          receivedAt: 1_795_900_000_002,
          source: { streamId: `import:${ref}`, seq: 2, index: 0 },
        },
        {
          kind: 'text_delta',
          text: 'Added idempotency_key deduplication in webhook.ts and passed all unit tests.',
          sessionId: sid,
          agentPath: [],
          receivedAt: 1_795_900_000_003,
          source: { streamId: `import:${ref}`, seq: 3, index: 0 },
        },
        {
          kind: 'turn_ended',
          outcome: { kind: 'completed' },
          sessionId: sid,
          agentPath: [],
          receivedAt: 1_795_900_000_004,
          source: { streamId: `import:${ref}`, seq: 4, index: 0 },
        },
        {
          kind: 'user_message',
          input: 'Also add exponential backoff metrics',
          evidence: 'conversation',
          sessionId: sid,
          agentPath: [],
          receivedAt: 1_795_900_010_000,
          source: { streamId: `import:${ref}`, seq: 5, index: 0 },
        },
        {
          kind: 'turn_started',
          sessionId: sid,
          agentPath: [],
          receivedAt: 1_795_900_010_001,
          source: { streamId: `import:${ref}`, seq: 6, index: 0 },
        },
        {
          kind: 'text_delta',
          text: 'Instrumented webhook retry latency histogram and verified metrics output.',
          sessionId: sid,
          agentPath: [],
          receivedAt: 1_795_900_010_002,
          source: { streamId: `import:${ref}`, seq: 7, index: 0 },
        },
        {
          kind: 'turn_ended',
          outcome: { kind: 'completed' },
          sessionId: sid,
          agentPath: [],
          receivedAt: 1_795_900_010_003,
          source: { streamId: `import:${ref}`, seq: 8, index: 0 },
        },
      ]
      const filtered = all.filter((e) => e.source.seq > after)
      return {
        title: 'Fix Stripe webhook idempotency',
        cwd: '/home/dev/workspace/billing/packages/api',
        model: 'gpt-5.2',
        events: filtered,
        nextSourceSeq: filtered.length > 0 ? filtered[filtered.length - 1]!.source.seq : Math.max(0, after),
        hasMore: false,
        truncated: false,
      }
    }
    if (ref === 'ext-symlink-proj') {
      const all = [
        {
          kind: 'user_message',
          input: 'Check workspace root lint rules',
          evidence: 'conversation',
          sessionId: sid,
          agentPath: [],
          receivedAt: 1_795_900_001_000,
          source: { streamId: `import:${ref}`, seq: 0, index: 0 },
        },
        {
          kind: 'turn_started',
          sessionId: sid,
          agentPath: [],
          receivedAt: 1_795_900_001_001,
          source: { streamId: `import:${ref}`, seq: 1, index: 0 },
        },
        {
          kind: 'text_delta',
          text: 'All lint rules pass.',
          sessionId: sid,
          agentPath: [],
          receivedAt: 1_795_900_001_002,
          source: { streamId: `import:${ref}`, seq: 2, index: 0 },
        },
        {
          kind: 'turn_ended',
          outcome: { kind: 'completed' },
          sessionId: sid,
          agentPath: [],
          receivedAt: 1_795_900_001_003,
          source: { streamId: `import:${ref}`, seq: 3, index: 0 },
        },
      ]
      const filtered = all.filter((e) => e.source.seq > after)
      return {
        title: 'Symlink workspace session',
        cwd: '/home/dev/workspace',
        model: 'gpt-5.2',
        events: filtered,
        nextSourceSeq: filtered.length > 0 ? filtered[filtered.length - 1]!.source.seq : Math.max(0, after),
        hasMore: false,
        truncated: false,
      }
    }
    const retroAll = [
      {
        kind: 'user_message',
        input: 'Bootstrap later project repo',
        evidence: 'conversation',
        sessionId: sid,
        agentPath: [],
        receivedAt: 1_795_900_002_000,
        source: { streamId: `import:${ref}`, seq: 0, index: 0 },
      },
      {
        kind: 'turn_started',
        sessionId: sid,
        agentPath: [],
        receivedAt: 1_795_900_002_001,
        source: { streamId: `import:${ref}`, seq: 1, index: 0 },
      },
      {
        kind: 'text_delta',
        text: 'Scaffolded initial repo layout.',
        sessionId: sid,
        agentPath: [],
        receivedAt: 1_795_900_002_002,
        source: { streamId: `import:${ref}`, seq: 2, index: 0 },
      },
      {
        kind: 'turn_ended',
        outcome: { kind: 'completed' },
        sessionId: sid,
        agentPath: [],
        receivedAt: 1_795_900_002_003,
        source: { streamId: `import:${ref}`, seq: 3, index: 0 },
      },
      ...(retroHasSecondTurn
        ? [
            {
              kind: 'user_message',
              input: 'Add healthcheck endpoint',
              evidence: 'conversation',
              sessionId: sid,
              agentPath: [],
              receivedAt: 1_795_900_020_000,
              source: { streamId: `import:${ref}`, seq: 4, index: 0 },
            },
            {
              kind: 'turn_started',
              sessionId: sid,
              agentPath: [],
              receivedAt: 1_795_900_020_001,
              source: { streamId: `import:${ref}`, seq: 5, index: 0 },
            },
            {
              kind: 'text_delta',
              text: 'Exposed /healthz returning 200 OK.',
              sessionId: sid,
              agentPath: [],
              receivedAt: 1_795_900_020_002,
              source: { streamId: `import:${ref}`, seq: 6, index: 0 },
            },
            {
              kind: 'turn_ended',
              outcome: { kind: 'completed' },
              sessionId: sid,
              agentPath: [],
              receivedAt: 1_795_900_020_003,
              source: { streamId: `import:${ref}`, seq: 7, index: 0 },
            },
          ]
        : []),
    ]
    const filtered = retroAll.filter((e) => e.source.seq > after)
    return {
      title: 'Early standalone chat',
      cwd: '/home/dev/later-project',
      model: 'gpt-5.2',
      events: filtered,
      nextSourceSeq: filtered.length > 0 ? filtered[filtered.length - 1]!.source.seq : Math.max(0, after),
      hasMore: false,
      truncated: false,
    }
  })

  try {
    // 1. Discovery annotates deepest matching project on device
    const disc = await env.http('GET', `/api/v1/devices/${devId}/external-sessions`)
    assert.equal(disc.status, 200)
    const rows = disc.body.sessions as Array<Record<string, unknown>>
    const billingRow = rows.find((r) => r['engineRef'] === 'ext-billing-sub')
    const symlinkRow = rows.find((r) => r['engineRef'] === 'ext-symlink-proj')
    const retroRow = rows.find((r) => r['engineRef'] === 'ext-retro-proj')
    assert.equal(billingRow?.['matchedProjectId'], nestedId, 'subdirectory must match deepest nested project')
    assert.equal(billingRow?.['matchedProjectName'], 'Billing Service')
    assert.equal(symlinkRow?.['matchedProjectId'], parentId)
    assert.equal(symlinkRow?.['matchedProjectName'], 'Workspace Root')
    assert.equal(retroRow?.['matchedProjectId'], undefined)

    // 2. Import multi-turn session under nested project; verify project auto-link & immediate Super Agent digest extraction
    const chiefTurnDoneBefore = env.core.chief.events.since(0).events.filter((e) => e.kind === 'turn_done').length
    const impBilling = await env.http('POST', '/api/v1/sessions/import', {
      body: { deviceId: devId, agentId: 'codex', engineRef: 'ext-billing-sub', sourceStore: 'codex-desktop' },
    })
    assert.equal(impBilling.status, 201, JSON.stringify(impBilling.body))
    const billingSid = impBilling.body.session.id as string
    assert.equal(impBilling.body.session.projectId, nestedId)
    assert.equal(impBilling.body.session.projectPin, 'auto')
    assert.deepEqual(impBilling.body.project, { id: nestedId, name: 'Billing Service' })
    assert.equal(impBilling.body.digest.entries, 2)
    assert.ok(typeof impBilling.body.digest.rollingSummary === 'string' && impBilling.body.digest.rollingSummary.includes('idempotency'))
    assert.ok(Array.isArray(impBilling.body.digest.topics) && impBilling.body.digest.topics.includes('webhook.ts'))

    // Verify DB digest head & entries immediately (without sleeping)
    const headRow = (await env.db.query<{
      project_id: string | null; rolling_summary: string | null; topics: string[] | null; turn_count: number; digest_state: string; live_query: string | null; last_turn_at: number | null
    }>(`SELECT project_id, rolling_summary, topics, turn_count, digest_state, live_query, last_turn_at FROM session_digest_head WHERE session_id=$1`, [billingSid])).rows[0]
    assert.ok(headRow, 'session_digest_head must exist immediately after import')
    assert.equal(headRow!.project_id, nestedId)
    assert.equal(headRow!.turn_count, 2)
    assert.equal(headRow!.digest_state, 'fresh')
    assert.equal(headRow!.live_query, null, 'historical import must not leave a stale live_query')
    assert.equal(Number(headRow!.last_turn_at), 1_795_900_010_003)
    assert.ok(headRow!.rolling_summary?.includes('Stripe webhook'))

    const entryRows = (await env.db.query<{
      turn: number; source: string; query_summary: string | null; reply_summary: string | null; files_touched: { paths: string[]; total: number } | null
    }>(`SELECT turn, source, query_summary, reply_summary, files_touched FROM session_digest_entry WHERE session_id=$1 ORDER BY turn ASC`, [billingSid])).rows
    assert.equal(entryRows.length, 2)
    assert.equal(entryRows[0]!.source, 'pull')
    assert.equal(entryRows[1]!.source, 'pull')
    assert.ok(entryRows[0]!.query_summary?.includes('Stripe webhook'))
    assert.ok(entryRows[0]!.reply_summary?.includes('idempotency_key'))
    assert.deepEqual(entryRows[0]!.files_touched?.paths, ['/home/dev/workspace/billing/packages/api/webhook.ts'])
    assert.ok(entryRows[1]!.reply_summary?.includes('retry latency histogram'))

    // Verify Super Agent surfaces (buildChiefBoard, agent_digest FTS, and Project Board) immediately see project & summary
    const board = await buildChiefBoard(env.db)
    assert.ok(board.text.includes(billingSid), `Chief board must list imported session: ${board.text}`)
    assert.ok(board.text.includes('[Billing Service]'), `Chief board must tag matched project: ${board.text}`)
    assert.ok(board.text.includes('retry latency histogram') || board.text.includes('backoff metrics'), `Chief board must include extracted summary: ${board.text}`)

    const ftsRes = await env.core.chief.digest.query({ q: 'idempotency_key', project: nestedId, limit: 10, detail: 'entries' })
    assert.equal(ftsRes.items.length, 1)
    assert.equal(ftsRes.items[0]!.head.sessionId, billingSid)
    assert.equal(ftsRes.items[0]!.head.projectId, nestedId)

    const projBoard = await env.http('GET', `/api/v1/projects/${nestedId}/board`)
    assert.equal(projBoard.status, 200)
    const boardSess = (projBoard.body.sessions as Array<Record<string, unknown>>).find((s) => s['id'] === billingSid)
    assert.ok(boardSess, 'imported session must appear in project board')
    assert.ok(typeof boardSess!['rollingSummary'] === 'string' && (boardSess!['rollingSummary'] as string).length > 0)

    // Historical import must NOT emit live turn_done events to Chief
    await env.core.chief.idle()
    const chiefTurnDoneAfter = env.core.chief.events.since(0).events.filter((e) => e.kind === 'turn_done').length
    assert.equal(chiefTurnDoneAfter, chiefTurnDoneBefore, 'historical imported turns must not emit live turn_done chief events')

    // 3. Symlink-drifted cwd on node.session.open still keeps matched project pinned
    const impSymlink = await env.http('POST', '/api/v1/sessions/import', {
      body: { deviceId: devId, agentId: 'codex', engineRef: 'ext-symlink-proj' },
    })
    assert.equal(impSymlink.status, 201, JSON.stringify(impSymlink.body))
    assert.equal(impSymlink.body.session.projectId, parentId)
    assert.equal(impSymlink.body.session.projectPin, 'manual', 'symlink-drifted cwd must pin project so later upserts do not unlink it')
    assert.deepEqual(impSymlink.body.project, { id: parentId, name: 'Workspace Root' })

    // 4. Retroactive auto-linking + digest update on sync-external when a matching project is created later
    const impRetro = await env.http('POST', '/api/v1/sessions/import', {
      body: { deviceId: devId, agentId: 'codex', engineRef: 'ext-retro-proj' },
    })
    assert.equal(impRetro.status, 201, JSON.stringify(impRetro.body))
    const retroSid = impRetro.body.session.id as string
    assert.equal(impRetro.body.session.projectId, null)
    assert.equal(impRetro.body.project, null)
    assert.equal(impRetro.body.digest.entries, 1)

    const laterProj = await env.http('POST', '/api/v1/projects', {
      body: {
        deviceId: devId,
        rootPath: '/home/dev/later-project',
        name: 'Later Project',
        collectExisting: false,
      },
    })
    assert.equal(laterProj.status, 201)
    const laterProjId = laterProj.body.project.id as string

    retroHasSecondTurn = true
    const retroSync = await env.http('POST', `/api/v1/sessions/${retroSid}/sync-external`, { body: {} })
    assert.equal(retroSync.status, 200, JSON.stringify(retroSync.body))
    assert.equal(retroSync.body.session.projectId, laterProjId)
    assert.deepEqual(retroSync.body.project, { id: laterProjId, name: 'Later Project' })
    assert.equal(retroSync.body.digest.entries, 2)
    assert.ok(retroSync.body.digest.rollingSummary?.includes('/healthz'))

    const retroHead = (await env.db.query<{ project_id: string | null; rolling_summary: string | null }>(
      `SELECT project_id, rolling_summary FROM session_digest_head WHERE session_id=$1`,
      [retroSid],
    )).rows[0]
    assert.equal(retroHead?.project_id, laterProjId)
    assert.ok(retroHead?.rolling_summary?.includes('/healthz'))
  } finally {
    dev.handlers.set('node.session.discover', prevDiscover)
    dev.handlers.set('node.session.import_history', prevImport)
    dev.handlers.set('node.session.open', prevOpen)
  }
})

test('core.sessions.sync proactively full-imports new/updated external sessions, ?prefetch=1 skips heavy catch-up, and dev: sessions recover from E_SESSION_NOT_FOUND', async () => {
  const prevImport = dev.handlers.get('node.session.import_history')!
  const prevOpen = dev.handlers.get('node.session.open')!
  const prevConfigure = dev.handlers.get('node.session.configure')!
  const prevSend = dev.handlers.get('node.session.send')
  const prevList = dev.handlers.get('node.session.list')
  const prevCommands = dev.handlers.get('node.session.commands')

  const importCalls: string[] = []
  const openedIds = new Set<string>()
  const autoSid = 'dev:codex:auto-sync-ref-1'
  const prefetchSid = 'dev:codex:prefetch-only-ref-2'
  let autoTurns = 1

  dev.handlers.set('node.session.import_history', (params: Record<string, unknown>) => {
    const sid = String(params['sessionId'])
    const ref = String(params['engineRef'])
    const after = typeof params['afterSourceSeq'] === 'number' ? params['afterSourceSeq'] : -1
    importCalls.push(ref)
    const turns = ref === 'auto-sync-ref-1' ? autoTurns : 1
    const all: Array<Record<string, unknown>> = []
    let seq = 0
    for (let t = 0; t < turns; t++) {
      const ts = 1_795_900_000_000 + t * 5_000
      all.push(
        { kind: 'user_message', input: `Turn ${String(t + 1)} prompt for ${ref}`, evidence: 'conversation', sessionId: sid, agentPath: [], receivedAt: ts, source: { streamId: `import:${ref}`, seq: seq++, index: 0 } },
        { kind: 'turn_started', sessionId: sid, agentPath: [], receivedAt: ts + 1, source: { streamId: `import:${ref}`, seq: seq++, index: 0 } },
        { kind: 'text_delta', text: `Turn ${String(t + 1)} reply for ${ref}`, sessionId: sid, agentPath: [], receivedAt: ts + 2, source: { streamId: `import:${ref}`, seq: seq++, index: 0 } },
        { kind: 'turn_ended', outcome: { kind: 'completed' }, sessionId: sid, agentPath: [], receivedAt: ts + 3, source: { streamId: `import:${ref}`, seq: seq++, index: 0 } },
      )
    }
    const events = all.filter((e) => ((e['source'] as { seq: number }).seq) > after)
    return {
      title: `Title for ${ref}`,
      cwd: '/home/dev/app',
      events,
      nextSourceSeq: events.length > 0 ? (events[events.length - 1]!['source'] as { seq: number }).seq : Math.max(0, after),
      hasMore: false,
      truncated: false,
    }
  })

  // Simulate an older DeviceNode whose `node.session.list` includes `dev:` BEFORE `node.session.open` is called,
  // and throws E_SESSION_NOT_FOUND on send/configure/commands until opened.
  dev.handlers.set('node.session.list', () => ({
    sessions: [
      { id: autoSid, agentId: 'codex', deviceId: devId, title: 'Auto Sync', engineRef: 'auto-sync-ref-1', state: 'idle', startedBy: 'device', writes: false },
    ],
  }))
  dev.handlers.set('node.session.open', (params: Record<string, unknown>) => {
    const sid = String(params['sessionId'])
    openedIds.add(sid)
    return {
      session: {
        id: sid,
        agentId: params['agentId'],
        title: params['title'] ?? '',
        cwd: params['cwd'] ?? '/home/dev/app',
        engineRef: params['engineRef'],
        state: 'idle',
        startedBy: params['startedBy'] ?? 'device',
        writes: params['writes'] ?? true,
        permissionMode: params['permissionMode'] ?? 'write',
      },
    }
  })
  dev.handlers.set('node.session.send', (params: Record<string, unknown>) => {
    const sid = String(params['sessionId'])
    if (!openedIds.has(sid)) throw Object.assign(new Error('unknown session'), { code: 'E_SESSION_NOT_FOUND' })
    return { sessionId: sid, inputId: params['inputId'], landed: 'prompt', queued: false }
  })
  dev.handlers.set('node.session.configure', (params: Record<string, unknown>) => {
    const sid = String(params['sessionId'])
    if (!openedIds.has(sid)) throw Object.assign(new Error('unknown session'), { code: 'E_SESSION_NOT_FOUND' })
    return {
      session: { id: sid, agentId: 'codex', title: params['title'] ?? '', cwd: '/home/dev/app', state: 'idle', startedBy: 'device', writes: true, permissionMode: 'write' },
    }
  })
  dev.handlers.set('node.session.commands', (params: Record<string, unknown>) => {
    const sid = String(params['sessionId'])
    if (!openedIds.has(sid)) throw Object.assign(new Error('unknown session'), { code: 'E_SESSION_NOT_FOUND' })
    return { sessionId: sid, commands: [] }
  })

  try {
    // 0. Strict manual-import-only: `core.sessions.sync` MUST NOT auto-create unknown external sessions!
    const ignoredSync = await dev.rpc('core.sessions.sync', {
      agentId: 'codex',
      sessions: [
        {
          id: 'dev:codex:never-auto-imported',
          agentId: 'codex',
          deviceId: devId,
          title: 'Must not auto import',
          cwd: '/home/dev/app',
          engineRef: 'never-auto-imported',
          state: 'idle',
          startedBy: 'device',
          writes: false,
          lastAt: 1_795_900_000_000,
        },
      ],
      complete: false,
    }) as { count: number }
    assert.equal(ignoredSync.count, 0, 'core.sessions.sync must ignore unimported external sessions')
    assert.equal(await env.core.store.getRow('dev:codex:never-auto-imported'), undefined)

    // 1. For an ALREADY-IMPORTED external session, core.sessions.sync catches up history proactively!
    await dev.upsertSession(autoSid, {
      agentId: 'codex',
      title: 'Auto Sync',
      cwd: '/home/dev/app',
      engineRef: 'auto-sync-ref-1',
      startedBy: 'device',
      writes: false,
      lastAt: 1_795_899_999_000,
    })
    await dev.rpc('core.sessions.sync', {
      agentId: 'codex',
      sessions: [
        {
          id: autoSid,
          agentId: 'codex',
          deviceId: devId,
          title: 'Auto Sync',
          cwd: '/home/dev/app',
          engineRef: 'auto-sync-ref-1',
          state: 'idle',
          startedBy: 'device',
          writes: false,
          lastAt: 1_795_900_000_000,
        },
      ],
      complete: false,
    })

    // Wait for proactive background full-import to populate events
    for (let i = 0; i < 40; i++) {
      const snap = await env.http('GET', `/api/v1/sessions/${encodeURIComponent(autoSid)}/snapshot?prefetch=1`)
      if ((snap.body.events as unknown[])?.length >= 4) break
      await new Promise((r) => setTimeout(r, 50))
    }
    const afterAuto = await env.http('GET', `/api/v1/sessions/${encodeURIComponent(autoSid)}/snapshot?prefetch=1`)
    assert.equal(afterAuto.status, 200)
    assert.equal((afterAuto.body.events as unknown[]).length, 4, 'proactive auto-import must load full history')

    // 2. When the external session gets a newer turn (higher lastAt), core.sessions.sync pulls incremental updates automatically
    autoTurns = 2
    await dev.rpc('core.sessions.sync', {
      agentId: 'codex',
      sessions: [
        {
          id: autoSid,
          agentId: 'codex',
          deviceId: devId,
          title: 'Auto Sync',
          cwd: '/home/dev/app',
          engineRef: 'auto-sync-ref-1',
          state: 'idle',
          startedBy: 'device',
          writes: false,
          lastAt: 1_795_900_050_000,
        },
      ],
      complete: false,
    })
    for (let i = 0; i < 40; i++) {
      const snap = await env.http('GET', `/api/v1/sessions/${encodeURIComponent(autoSid)}/snapshot?prefetch=1`)
      if ((snap.body.events as unknown[])?.length >= 8) break
      await new Promise((r) => setTimeout(r, 50))
    }
    const afterTurn2 = await env.http('GET', `/api/v1/sessions/${encodeURIComponent(autoSid)}/snapshot?prefetch=1`)
    assert.equal((afterTurn2.body.events as unknown[]).length, 8, 'new external turn must auto-sync incrementally')

    // 3. Seed an empty device session directly in store and verify ?prefetch=1 skips import while real snapshot triggers it
    await dev.upsertSession(prefetchSid, { agentId: 'codex', title: 'Prefetch check', engineRef: 'prefetch-only-ref-2', startedBy: 'device', writes: false, cwd: '/home/dev/app' })
    const beforeCalls = importCalls.filter((x) => x === 'prefetch-only-ref-2').length
    const pref = await env.http('GET', `/api/v1/sessions/${encodeURIComponent(prefetchSid)}/snapshot?prefetch=1`)
    assert.equal(pref.status, 200)
    assert.equal((pref.body.events as unknown[]).length, 0)
    assert.equal(importCalls.filter((x) => x === 'prefetch-only-ref-2').length, beforeCalls, '?prefetch=1 must not invoke node.session.import_history')

    const realSnap = await env.http('GET', `/api/v1/sessions/${encodeURIComponent(prefetchSid)}/snapshot`)
    assert.equal(realSnap.status, 200)
    assert.equal((realSnap.body.events as unknown[]).length, 4, 'real snapshot open must lazily import history')

    // 4. Sending a message, patching, and listing commands on `dev:` recover via forceOpen even when node.session.list returned `dev:`
    assert.equal(openedIds.has(autoSid), false)
    const sendRes = await env.http('POST', `/api/v1/sessions/${encodeURIComponent(autoSid)}/messages`, {
      body: { text: 'Hello resumed external session', when: 'now', clientMessageId: 'cm_dev_resume_001' },
    })
    assert.equal(sendRes.status, 202, JSON.stringify(sendRes.body))
    assert.equal(openedIds.has(autoSid), true, 'Hub must forceOpen dev: session on E_SESSION_NOT_FOUND')

    openedIds.delete(autoSid)
    const patchRes = await env.http('PATCH', `/api/v1/sessions/${encodeURIComponent(autoSid)}`, { body: { model: 'gpt-5.2' } })
    assert.equal(patchRes.status, 200, JSON.stringify(patchRes.body))

    openedIds.delete(autoSid)
    const cmdRes = await env.http('GET', `/api/v1/sessions/${encodeURIComponent(autoSid)}/commands`)
    assert.equal(cmdRes.status, 200, JSON.stringify(cmdRes.body))
  } finally {
    dev.handlers.set('node.session.import_history', prevImport)
    dev.handlers.set('node.session.open', prevOpen)
    dev.handlers.set('node.session.configure', prevConfigure)
    if (prevSend) dev.handlers.set('node.session.send', prevSend); else dev.handlers.delete('node.session.send')
    if (prevList) dev.handlers.set('node.session.list', prevList); else dev.handlers.delete('node.session.list')
    if (prevCommands) dev.handlers.set('node.session.commands', prevCommands); else dev.handlers.delete('node.session.commands')
  }
})

test('turn-atomic multi-page import prevents mid-turn running wedge, self-heals already-wedged sessions, and repairs project attribution from cwd and touched file paths', async () => {
  const projRes = await env.http('POST', '/api/v1/projects', {
    body: {
      deviceId: devId,
      rootPath: '/home/dev/anywhere-proj',
      name: 'Anywhere Proj',
      collectExisting: false,
    },
  })
  assert.equal(projRes.status, 201, JSON.stringify(projRes.body))
  const projId = projRes.body.project.id as string

  const prevImport = dev.handlers.get('node.session.import_history')!
  const prevOpen = dev.handlers.get('node.session.open')!
  const prevDiscover = dev.handlers.get('node.session.discover')!

  let failPage2Once = true
  dev.handlers.set('node.session.open', (params: Record<string, unknown>) => ({
    session: {
      id: params['sessionId'],
      agentId: params['agentId'],
      title: params['title'] ?? '',
      // Simulate defaultCwd fallback when import starts without cwd
      cwd: params['cwd'] ?? '/home/dev/default-workspace',
      engineRef: params['engineRef'],
      state: 'idle',
      startedBy: params['startedBy'] ?? 'device',
      writes: params['writes'] ?? true,
      permissionMode: params['permissionMode'] ?? 'write',
    },
  }))

  dev.handlers.set('node.session.import_history', (params: Record<string, unknown>) => {
    const sid = String(params['sessionId'])
    const ref = String(params['engineRef'])
    const after = typeof params['afterSourceSeq'] === 'number' ? params['afterSourceSeq'] : -1
    if (ref === 'atomic-split-ref') {
      if (after < 0) {
        // Page 1: Turn 1 complete (0..3) + Turn 2 OPEN mid-tool (4..6), NO cwd yet!
        return {
          title: 'Multi-page split import',
          events: [
            { kind: 'user_message', input: 'Turn 1', evidence: 'conversation', sessionId: sid, agentPath: [], receivedAt: 1_795_910_000_000, source: { streamId: `import:${ref}`, seq: 0, index: 0 } },
            { kind: 'turn_started', sessionId: sid, agentPath: [], receivedAt: 1_795_910_000_001, source: { streamId: `import:${ref}`, seq: 1, index: 0 } },
            { kind: 'text_delta', text: 'Done 1', sessionId: sid, agentPath: [], receivedAt: 1_795_910_000_002, source: { streamId: `import:${ref}`, seq: 2, index: 0 } },
            { kind: 'turn_ended', outcome: { kind: 'completed' }, sessionId: sid, agentPath: [], receivedAt: 1_795_910_000_003, source: { streamId: `import:${ref}`, seq: 3, index: 0 } },
            { kind: 'user_message', input: 'Turn 2', evidence: 'conversation', sessionId: sid, agentPath: [], receivedAt: 1_795_910_010_000, source: { streamId: `import:${ref}`, seq: 4, index: 0 } },
            { kind: 'turn_started', sessionId: sid, agentPath: [], receivedAt: 1_795_910_010_001, source: { streamId: `import:${ref}`, seq: 5, index: 0 } },
            {
              kind: 'tool_call_started',
              callId: 'split-tool-1',
              tool: 'edit_file',
              toolKind: 'edit',
              locations: [{ path: '/home/dev/anywhere-proj/src/ui.css' }],
              sessionId: sid,
              agentPath: [],
              receivedAt: 1_795_910_010_002,
              source: { streamId: `import:${ref}`, seq: 6, index: 0 },
            },
          ],
          nextSourceSeq: 6,
          hasMore: true,
          truncated: true,
        }
      }
      if (failPage2Once) {
        failPage2Once = false
        throw Object.assign(new Error('transient frame failure'), { code: 'E_PAYLOAD_TOO_LARGE' })
      }
      // On retry from Turn 1's last committed seq (3), return Turn 2 completely
      const turn2 = [
        { kind: 'user_message', input: 'Turn 2', evidence: 'conversation', sessionId: sid, agentPath: [], receivedAt: 1_795_910_010_000, source: { streamId: `import:${ref}`, seq: 4, index: 0 } },
        { kind: 'turn_started', sessionId: sid, agentPath: [], receivedAt: 1_795_910_010_001, source: { streamId: `import:${ref}`, seq: 5, index: 0 } },
        {
          kind: 'tool_call_started',
          callId: 'split-tool-1',
          tool: 'edit_file',
          toolKind: 'edit',
          locations: [{ path: '/home/dev/anywhere-proj/src/ui.css' }],
          sessionId: sid,
          agentPath: [],
          receivedAt: 1_795_910_010_002,
          source: { streamId: `import:${ref}`, seq: 6, index: 0 },
        },
        { kind: 'tool_call_ended', callId: 'split-tool-1', result: 'ok', sessionId: sid, agentPath: [], receivedAt: 1_795_910_010_003, source: { streamId: `import:${ref}`, seq: 7, index: 0 } },
        { kind: 'text_delta', text: 'Done 2', sessionId: sid, agentPath: [], receivedAt: 1_795_910_010_004, source: { streamId: `import:${ref}`, seq: 8, index: 0 } },
        { kind: 'turn_ended', outcome: { kind: 'completed' }, sessionId: sid, agentPath: [], receivedAt: 1_795_910_010_005, source: { streamId: `import:${ref}`, seq: 9, index: 0 } },
      ].filter((e) => e.source.seq > after)
      return {
        title: 'Multi-page split import',
        cwd: '/home/dev/anywhere-proj',
        events: turn2,
        nextSourceSeq: 9,
        hasMore: false,
        truncated: false,
      }
    }
    if (ref === 'wedged-agy-1') {
      // Simulate EOF with 0 extra events (e.g. old broken import stopped at seq 2)
      return {
        title: 'Agent指令功能与UI反馈',
        events: [],
        nextSourceSeq: Math.max(0, after),
        hasMore: false,
        truncated: false,
      }
    }
    return prevImport(params)
  })

  dev.handlers.set('node.session.discover', () => ({
    sessions: [
      {
        agentId: 'codex',
        engine: 'codex',
        engineRef: 'unassigned-recon-1',
        title: 'Recovered unassigned session',
        cwd: '/home/dev/anywhere-proj',
        lastAt: 1_795_910_099_000,
        canImportHistory: true,
      },
    ],
  }))

  try {
    // 1. Mid-turn page 2 failure: Turn 1 committed, Turn 2 NOT half-committed -> session MUST stay idle!
    const failedImp = await env.http('POST', '/api/v1/sessions/import', {
      body: { deviceId: devId, agentId: 'codex', engineRef: 'atomic-split-ref' },
    })
    assert.notEqual(failedImp.status, 201)
    const partialRow = (await env.core.db.query<{ id: string; state: string; turn_active: boolean; last_seq: number }>(
      `SELECT id, state, turn_active, last_seq FROM sessions WHERE device_id=$1 AND engine_ref='atomic-split-ref'`,
      [devId],
    )).rows[0]
    assert.ok(partialRow, 'session row exists after page 1')
    assert.equal(partialRow!.state, 'idle', 'transient page 2 failure must NEVER leave session wedged in running state')
    assert.equal(partialRow!.turn_active, false)
    assert.equal(partialRow!.last_seq, 4, 'only Turn 1 (4 events) should be committed before page 2 succeeded')

    // 2. Retry import -> completes Turn 2, repairs defaultCwd -> /home/dev/anywhere-proj, and auto-links project!
    const retryImp = await env.http('POST', '/api/v1/sessions/import', {
      body: { deviceId: devId, agentId: 'codex', engineRef: 'atomic-split-ref' },
    })
    assert.equal(retryImp.status, 200, JSON.stringify(retryImp.body))
    assert.equal(retryImp.body.alreadyImported, true)
    assert.equal(retryImp.body.session.state, 'idle')
    assert.equal(retryImp.body.session.cwd, '/home/dev/anywhere-proj')
    assert.equal(retryImp.body.session.projectId, projId, 'late cwd must override defaultCwd and auto-match project')

    // 3. Seed an ALREADY-WEDGED imported session in Postgres (like e73f4d58 from before this fix):
    //    state = 'running', turn_active = true, open tool_call_started touching /home/dev/anywhere-proj/src/chat.css,
    //    stale defaultCwd (/tmp/w), project_id = NULL!
    const wedgedSid = 'dev:codex:wedged-agy-1'
    await dev.upsertSession(wedgedSid, {
      agentId: 'codex',
      title: 'Agent指令功能与UI反馈',
      cwd: '/tmp/w',
      engineRef: 'wedged-agy-1',
      startedBy: 'device',
      writes: false,
    })
    const historicalTs = 1_795_900_000_000
    await env.core.store.append(devId, wedgedSid, [
      { kind: 'user_message', input: '同时做，把线上的也更新了', evidence: 'conversation', sessionId: wedgedSid, agentPath: [], receivedAt: historicalTs, source: { streamId: 'import:wedged-agy-1', seq: 0, index: 0 } },
      { kind: 'turn_started', sessionId: wedgedSid, agentPath: [], receivedAt: historicalTs + 100, source: { streamId: 'import:wedged-agy-1', seq: 1, index: 0 } },
      {
        kind: 'tool_call_started',
        callId: 'stuck-83',
        tool: 'edit_file',
        toolKind: 'edit',
        input: JSON.stringify({ Path: '/home/dev/anywhere-proj/src/chat.css', Target: 'a', Replacement: 'b' }),
        sessionId: wedgedSid,
        agentPath: [],
        receivedAt: historicalTs + 5_000,
        source: { streamId: 'import:wedged-agy-1', seq: 2, index: 0 },
      },
    ] as never)
    const wedgedBefore = await env.core.store.getRow(wedgedSid)
    assert.equal(wedgedBefore?.state, 'running', 'precondition: seeded session is wedged running')
    assert.equal(wedgedBefore?.project_id, null, 'precondition: seeded session has no project')

    // Opening the wedged session via GET /snapshot MUST self-heal it immediately!
    const healedSnap = await env.http('GET', `/api/v1/sessions/${encodeURIComponent(wedgedSid)}/snapshot`)
    assert.equal(healedSnap.status, 200, JSON.stringify(healedSnap.body))
    assert.equal(healedSnap.body.session.state, 'idle', 'wedged imported session must self-heal to idle on open')
    assert.equal(healedSnap.body.session.projectId, projId, 'wedged imported session must auto-match project from touched file path')
    assert.equal(healedSnap.body.session.cwd, '/home/dev/anywhere-proj')
    const healedEvents = healedSnap.body.events as Array<{ kind: string; callId?: string; result?: string; receivedAt: number }>
    const healedToolEnd = healedEvents.find((e) => e.kind === 'tool_call_ended' && e.callId === 'stuck-83')
    const healedTurnEnd = healedEvents.find((e) => e.kind === 'turn_ended')
    assert.ok(healedToolEnd, 'stuck tool_call_started must receive synthetic tool_call_ended')
    assert.equal(healedToolEnd!.result, 'ok')
    assert.ok(healedTurnEnd, 'stuck turn_started must receive synthetic turn_ended')
    assert.equal(healedTurnEnd!.receivedAt, historicalTs + 5_000, 'synthetic turn_ended must use historical last event timestamp, not Date.now()')

    // 4. Startup/reconnect reconciliation moves already-imported unassigned external sessions under matching project
    const unassignedSid = 'dev:codex:unassigned-recon-1'
    await dev.upsertSession(unassignedSid, {
      agentId: 'codex',
      title: 'Recovered unassigned session',
      engineRef: 'unassigned-recon-1',
      startedBy: 'device',
      writes: false,
    })
    assert.equal((await env.core.store.getRow(unassignedSid))?.project_id, null)
    await env.core.hub.reconcileExternalSessionsOnConnect(devId)
    const afterRecon = await env.core.store.getRow(unassignedSid)
    assert.equal(afterRecon?.cwd, '/home/dev/anywhere-proj')
    assert.equal(afterRecon?.project_id, projId, 'reconnect reconciliation must move unassigned external sessions into matching project')
  } finally {
    dev.handlers.set('node.session.import_history', prevImport)
    dev.handlers.set('node.session.open', prevOpen)
    dev.handlers.set('node.session.discover', prevDiscover)
  }
})

test('hub live external session import: preserves running state while inProgress, tails incrementally, and closes cleanly on completion', async () => {
  const prevImport = dev.handlers.get('node.session.import_history')!

  const liveRef = 'live-app-conv-1'
  const liveSid = `dev:codex:${liveRef}`
  const t0 = Date.now() - 5_000
  let phase: 'running_step1' | 'running_step2' | 'completed_zero_new_lines' | 'turn2_running' = 'running_step1'

  dev.handlers.set('node.session.import_history', (params: Record<string, unknown>) => {
    const ref = typeof params['engineRef'] === 'string' ? params['engineRef'] : undefined
    if (ref !== liveRef) return prevImport(params)
    const sid = typeof params['sessionId'] === 'string' ? params['sessionId'] : liveSid
    const after = typeof params['afterSourceSeq'] === 'number' ? params['afterSourceSeq'] : -1
    const all: Array<Record<string, unknown> & { source: { streamId: string; seq: number; index: number } }> = [
      { kind: 'user_message', input: 'Build mobile layout', evidence: 'conversation', sessionId: sid, agentPath: [], receivedAt: t0, source: { streamId: `import:${liveRef}`, seq: 0, index: 0 } },
      { kind: 'turn_started', sessionId: sid, agentPath: [], receivedAt: t0 + 10, source: { streamId: `import:${liveRef}`, seq: 1, index: 0 } },
      { kind: 'tool_call_started', callId: 'live-tc-1', tool: 'view_file', toolKind: 'read', sessionId: sid, agentPath: [], receivedAt: t0 + 100, source: { streamId: `import:${liveRef}`, seq: 2, index: 0 } },
    ]
    if (phase !== 'running_step1') {
      all.push(
        { kind: 'tool_call_ended', callId: 'live-tc-1', result: 'ok', sessionId: sid, agentPath: [], receivedAt: t0 + 500, source: { streamId: `import:${liveRef}`, seq: 3, index: 0 } },
        { kind: 'text_delta', text: 'Updated layout.', sessionId: sid, agentPath: [], receivedAt: t0 + 900, source: { streamId: `import:${liveRef}`, seq: 4, index: 0 } },
      )
    }
    if (phase === 'completed_zero_new_lines' || phase === 'turn2_running') {
      all.push(
        { kind: 'turn_ended', outcome: { kind: 'completed' }, sessionId: sid, agentPath: [], receivedAt: t0 + 900, source: { streamId: `import:${liveRef}`, seq: 4, index: 1 } },
      )
    }
    if (phase === 'turn2_running') {
      all.push(
        { kind: 'user_message', input: 'Now polish dark mode', evidence: 'conversation', sessionId: sid, agentPath: [], receivedAt: t0 + 2_000, source: { streamId: `import:${liveRef}`, seq: 5, index: 0 } },
        { kind: 'turn_started', sessionId: sid, agentPath: [], receivedAt: t0 + 2_010, source: { streamId: `import:${liveRef}`, seq: 6, index: 0 } },
      )
    }
    const filtered = all.filter((e) => e.source.seq > after || (after >= 0 && e.source.seq === after && e.source.index > 0))
    const inProgress = phase !== 'completed_zero_new_lines'
    return {
      title: 'Build mobile layout',
      cwd: '/tmp/live-proj',
      events: filtered,
      nextSourceSeq: filtered.length > 0 ? filtered[filtered.length - 1]!.source.seq : Math.max(0, after),
      hasMore: false,
      truncated: false,
      inProgress,
      externalState: inProgress ? 'running' : 'idle',
    }
  })

  try {
    // 1. Seed manually imported external session; device update announces running state -> Hub imports & preserves running state!
    await dev.upsertSession(liveSid, {
      agentId: 'codex',
      title: 'Build mobile layout',
      cwd: '/tmp/live-proj',
      engineRef: liveRef,
      startedBy: 'device',
      writes: false,
      lastAt: t0,
    })
    await dev.rpc('core.sessions.sync', {
      agentId: 'codex',
      complete: false,
      sessions: [{
        id: liveSid,
        agentId: 'codex',
        deviceId: devId,
        title: 'Build mobile layout',
        titleSource: 'engine',
        cwd: '/tmp/live-proj',
        engineRef: liveRef,
        state: 'running',
        startedBy: 'device',
        writes: false,
        createdAt: t0,
        lastAt: t0 + 100,
      }],
    })
    const deadline = Date.now() + 5_000
    while (Date.now() < deadline && ((await env.core.store.getRow(liveSid))?.last_seq ?? 0) < 3) {
      await new Promise((r) => setTimeout(r, 30))
    }
    const row1 = await env.core.store.getRow(liveSid)
    assert.equal(row1?.state, 'running', 'actively running external session must show state=running on Hub')
    assert.equal(row1?.turn_active, true, 'actively running external session must keep turn_active=true')
    const snap1 = await env.core.store.snapshot(liveSid)
    assert.equal(snap1.events.some((e) => e.kind === 'turn_ended'), false)
    assert.equal(snap1.events.some((e) => e.kind === 'tool_call_ended'), false)

    // 2. External app advances mid-turn (still inProgress: true) -> incremental sync appends without closing turn!
    phase = 'running_step2'
    const sync2 = await env.core.hub.syncExternalSession(liveSid)
    assert.equal(sync2.importedEvents, 2)
    assert.equal(sync2.duplicates, 0)
    assert.equal(sync2.session.state, 'running')
    const row2 = await env.core.store.getRow(liveSid)
    assert.equal(row2?.turn_active, true)

    // 3. External app finishes (inProgress: false, 0 new real lines) -> Hub closes turn & transitions to idle!
    phase = 'completed_zero_new_lines'
    const sync3 = await env.core.hub.syncExternalSession(liveSid)
    assert.equal(sync3.importedEvents, 1)
    assert.equal(sync3.session.state, 'idle', 'finished external session must transition cleanly to idle')
    const row3 = await env.core.store.getRow(liveSid)
    assert.equal(row3?.turn_active, false)

    // 4. Turn 2 starts in external app -> Turn 1's (4, 1) turn_ended is deduped, Turn 2 opens cleanly as running!
    phase = 'turn2_running'
    const sync4 = await env.core.hub.syncExternalSession(liveSid)
    assert.equal(sync4.importedEvents, 2, 'only Turn 2 user_message + turn_started should be accepted')
    assert.equal(sync4.duplicates, 1, 'Turn 1 synthetic turn_ended at (4, 1) must be deduplicated')
    assert.equal(sync4.session.state, 'running')
    const finalSnap = await env.core.store.snapshot(liveSid)
    assert.equal(finalSnap.events.filter((e) => e.kind === 'turn_started').length, 2)
    assert.equal(finalSnap.events.filter((e) => e.kind === 'turn_ended').length, 1)
  } finally {
    dev.handlers.set('node.session.import_history', prevImport)
  }
})

test('hub external auto-sync survives commands_updated/mode_changed probes, runtime restarts, and recovers from premature turn_ended into Turn 2', async () => {
  const prevImport = dev.handlers.get('node.session.import_history')!

  const ref = 'scroll-jump-repro-1'
  const sid = `dev:antigravity:${ref}`
  const t0 = Date.now() - 20_000
  let stage: 'turn1_premature_close' | 'turn1_continued_plus_turn2' = 'turn1_premature_close'

  dev.handlers.set('node.session.import_history', (params: Record<string, unknown>) => {
    const engineRef = typeof params['engineRef'] === 'string' ? params['engineRef'] : undefined
    if (engineRef !== ref) return prevImport(params)
    const sessionId = typeof params['sessionId'] === 'string' ? params['sessionId'] : sid
    const after = typeof params['afterSourceSeq'] === 'number' ? params['afterSourceSeq'] : -1
    const all: Array<Record<string, unknown> & { source: { streamId: string; seq: number; index: number } }> = [
      { kind: 'user_message', input: 'Fix scroll jump', evidence: 'conversation', sessionId, agentPath: [], receivedAt: t0, source: { streamId: `import:${ref}`, seq: 0, index: 0 } },
      { kind: 'turn_started', sessionId, agentPath: [], receivedAt: t0 + 10, source: { streamId: `import:${ref}`, seq: 1, index: 0 } },
      { kind: 'text_delta', text: 'Waiting on background probe...', sessionId, agentPath: [], receivedAt: t0 + 100, source: { streamId: `import:${ref}`, seq: 2, index: 0 } },
    ]
    if (stage === 'turn1_premature_close') {
      // Simulate an already-committed premature synthetic turn_ended from earlier bug
      all.push(
        { kind: 'turn_ended', outcome: { kind: 'completed' }, sessionId, agentPath: [], receivedAt: t0 + 100, source: { streamId: `import:${ref}`, seq: 2, index: 1 } },
      )
    } else {
      // Turn 1 actually continued (no turn_started between seq 2 and seq 3!), finished at seq 4, then Turn 2 started at seq 5!
      all.push(
        { kind: 'tool_call_started', callId: 'agy-3', tool: 'edit_file', toolKind: 'edit', sessionId, agentPath: [], receivedAt: t0 + 500, source: { streamId: `import:${ref}`, seq: 3, index: 0 } },
        { kind: 'tool_call_ended', callId: 'agy-3', result: 'ok', sessionId, agentPath: [], receivedAt: t0 + 600, source: { streamId: `import:${ref}`, seq: 4, index: 0 } },
        { kind: 'text_delta', text: 'Turn 1 audit complete.', sessionId, agentPath: [], receivedAt: t0 + 700, source: { streamId: `import:${ref}`, seq: 5, index: 0 } },
        { kind: 'turn_ended', outcome: { kind: 'completed' }, sessionId, agentPath: [], receivedAt: t0 + 700, source: { streamId: `import:${ref}`, seq: 5, index: 1 } },
        { kind: 'user_message', input: '推进修复吧', evidence: 'conversation', sessionId, agentPath: [], receivedAt: t0 + 2_000, source: { streamId: `import:${ref}`, seq: 6, index: 0 } },
        { kind: 'turn_started', sessionId, agentPath: [], receivedAt: t0 + 2_010, source: { streamId: `import:${ref}`, seq: 7, index: 0 } },
        { kind: 'tool_call_started', callId: 'agy-8', tool: 'run_command', toolKind: 'run', sessionId, agentPath: [], receivedAt: t0 + 2_100, source: { streamId: `import:${ref}`, seq: 8, index: 0 } },
      )
    }
    const filtered = all.filter((e) => e.source.seq > after || (after >= 0 && e.source.seq === after && e.source.index > 0))
    const inProgress = stage === 'turn1_continued_plus_turn2'
    return {
      title: 'Session Loading Scroll Jump Fix',
      cwd: '/tmp/scroll-proj',
      events: filtered,
      nextSourceSeq: filtered.length > 0 ? filtered[filtered.length - 1]!.source.seq : Math.max(0, after),
      hasMore: false,
      truncated: false,
      inProgress,
      externalState: inProgress ? 'running' : 'idle',
    }
  })

  try {
    // 1. Seed manually imported session; initial sync imports Turn 1 up to the premature turn_ended (`state: idle`)
    await dev.upsertSession(sid, {
      agentId: 'antigravity',
      title: 'Session Loading Scroll Jump Fix',
      cwd: '/tmp/scroll-proj',
      engineRef: ref,
      startedBy: 'device',
      writes: false,
      lastAt: t0,
    })
    await dev.rpc('core.sessions.sync', {
      agentId: 'antigravity',
      complete: false,
      sessions: [{
        id: sid,
        agentId: 'antigravity',
        deviceId: devId,
        title: 'Session Loading Scroll Jump Fix',
        titleSource: 'engine',
        cwd: '/tmp/scroll-proj',
        engineRef: ref,
        state: 'idle',
        startedBy: 'device',
        writes: false,
        createdAt: t0,
        lastAt: t0 + 100,
      }],
    })
    let deadline = Date.now() + 5_000
    while (Date.now() < deadline && ((await env.core.store.getRow(sid))?.last_seq ?? 0) < 4) {
      await new Promise((r) => setTimeout(r, 30))
    }
    assert.equal((await env.core.store.getRow(sid))?.state, 'idle')

    // 2. User opens the session in Web UI -> `node.session.commands` / ACP probe appends `mode_changed`,
    //    `commands_updated`, and `usage` under random non-import streamIds (overwriting `last_source`!)
    await env.core.store.append(devId, sid, [
      { kind: 'mode_changed', modeId: 'default', sessionId: sid, agentPath: [], receivedAt: t0 + 200, source: { streamId: '8477b102', seq: 0, index: 0 } },
      { kind: 'commands_updated', commands: [], sessionId: sid, agentPath: [], receivedAt: t0 + 210, source: { streamId: 'eaebba97', seq: 0, index: 0 } },
      { kind: 'usage', usage: { tokens: { input: 10, output: 20 } }, sessionId: sid, agentPath: [], receivedAt: t0 + 220, source: { streamId: 'eaebba97', seq: 1, index: 0 } },
    ] as never)

    // 3. External app finishes Turn 1 AND starts Turn 2 -> `core.sessions.sync` MUST NOT be blocked by metadata probes,
    //    MUST synthesize a reopen `turn_started` before mid-turn continuation `seq 3`, AND import Turn 2 as `running`!
    stage = 'turn1_continued_plus_turn2'
    await dev.rpc('core.sessions.sync', {
      agentId: 'antigravity',
      complete: false,
      sessions: [{
        id: sid,
        agentId: 'antigravity',
        deviceId: devId,
        title: 'Session Loading Scroll Jump Fix',
        titleSource: 'engine',
        cwd: '/tmp/scroll-proj',
        engineRef: ref,
        state: 'running',
        startedBy: 'device',
        writes: false,
        createdAt: t0,
        lastAt: t0 + 2_100,
      }],
    })
    deadline = Date.now() + 5_000
    while (Date.now() < deadline && ((await env.core.store.getRow(sid))?.state !== 'running')) {
      await new Promise((r) => setTimeout(r, 30))
    }
    const rowAfterTurn2 = await env.core.store.getRow(sid)
    assert.equal(rowAfterTurn2?.state, 'running', 'Turn 2 must auto-sync and show running despite prior commands_updated/mode_changed probes')
    assert.equal(rowAfterTurn2?.turn_active, true)
    const snap = await env.core.store.snapshot(sid)
    const users = snap.events.filter((e) => e.kind === 'user_message') as Array<{ input: string }>
    assert.deepEqual(users.map((u) => u.input), ['Fix scroll jump', '推进修复吧'])
    // Verify synthetic reopen `turn_started` bracketed the continued Turn 1 events before Turn 1's real `turn_ended`!
    const turnStarts = snap.events.filter((e) => e.kind === 'turn_started')
    const turnEnds = snap.events.filter((e) => e.kind === 'turn_ended')
    assert.equal(turnStarts.length, 3, 'initial Turn 1 + synthetic reopen for continued Turn 1 + Turn 2')
    assert.equal(turnEnds.length, 2, 'premature Turn 1 end + real Turn 1 end; Turn 2 remains open')

    // 4. App/runtime restart MUST NOT falsely abort this live external-app session!
    const aborted = await env.core.hub.finalizeInterruptedSessions(devId, 'runtime_restarted')
    assert.equal(aborted, 0, 'runtime_restarted must not abort purely-external imported sessions')
    assert.equal((await env.core.store.getRow(sid))?.state, 'running')
  } finally {
    dev.handlers.set('node.session.import_history', prevImport)
  }
})

test('legacy imported project sessions can be detached or archived (including when device is offline) and stay out of project board & discover', async () => {
  const workDir = '/tmp/proj-legacy-cleanup'
  const projHttp = await env.http('POST', '/api/v1/projects', {
    body: {
      name: 'CleanupProj',
      deviceId: devId,
      rootPath: workDir,
      enableBot: false,
      collectExisting: false,
      defaultPermission: 'full',
    },
  })
  assert.equal(projHttp.status, 201)
  const pid = (projHttp.body as { project: { id: string } }).project.id
  const t0 = Date.now() - 10_000
  const sDetach = 'dev:codex:legacy-detach-1'
  const sArchive = 'dev:codex:legacy-archive-2'

  // Seed two legacy already-imported device sessions auto-attached to this project
  await dev.upsertSession(sDetach, { agentId: 'codex', title: 'Legacy 1', cwd: workDir, engineRef: 'legacy-detach-1', startedBy: 'device', writes: false, lastAt: t0 + 100 })
  await dev.upsertSession(sArchive, { agentId: 'codex', title: 'Legacy 2', cwd: workDir, engineRef: 'legacy-archive-2', startedBy: 'device', writes: false, lastAt: t0 + 200 })

  const getBoardSessions = async () => {
    const r = await env.http('GET', `/api/v1/projects/${encodeURIComponent(pid)}/board`)
    assert.equal(r.status, 200)
    return (r.body as { sessions: Array<{ id: string }> }).sessions
  }

  // Both appear in project board initially
  assert.deepEqual((await getBoardSessions()).map((s) => s.id).sort(), [sArchive, sDetach])

  // 1. Detach legacy session 1 (`pin: 'detached'`) -> disappears from project board AND stays detached across subsequent syncs
  const detachRes = await env.http('PATCH', `/api/v1/sessions/${encodeURIComponent(sDetach)}/project`, {
    body: { projectId: null, pin: 'detached' },
  })
  assert.equal(detachRes.status, 200)
  await dev.rpc('core.sessions.sync', {
    agentId: 'codex',
    complete: false,
    sessions: [
      { id: sDetach, agentId: 'codex', deviceId: devId, title: 'Legacy 1', titleSource: 'engine', cwd: workDir, engineRef: 'legacy-detach-1', state: 'idle', startedBy: 'device', writes: false, createdAt: t0, lastAt: t0 + 300 },
    ],
  })
  assert.deepEqual((await getBoardSessions()).map((s) => s.id), [sArchive])

  // 2. Archive legacy session 2 even when device returns E_DEVICE_OFFLINE (simulating offline host)
  const prevArchive = dev.handlers.get('node.session.archive')
  dev.handlers.set('node.session.archive', () => {
    throw Object.assign(new Error('offline'), { code: 'E_DEVICE_OFFLINE' })
  })
  try {
    const res = await env.core.hub.archiveSession(sArchive)
    assert.equal(res.archived, true)
  } finally {
    if (prevArchive) dev.handlers.set('node.session.archive', prevArchive)
    else dev.handlers.delete('node.session.archive')
  }
  assert.deepEqual(await getBoardSessions(), [], 'archived legacy session must disappear from project board / right sidebar')

  // Archived session MUST NEVER be resurrected by a subsequent `core.sessions.sync`
  const resSync = await dev.rpc('core.sessions.sync', {
    agentId: 'codex',
    complete: false,
    sessions: [
      { id: sArchive, agentId: 'codex', deviceId: devId, title: 'Legacy 2', titleSource: 'engine', cwd: workDir, engineRef: 'legacy-archive-2', state: 'idle', startedBy: 'device', writes: false, createdAt: t0, lastAt: t0 + 500 },
    ],
  }) as { count: number }
  assert.equal(resSync.count, 0, 'archived session must never be resurrected by core.sessions.sync')
  assert.equal((await env.core.store.getRow(sArchive))?.state, 'archived')

  // 3. `discoverExternalSessions` must not mark archived session as already imported even if device reports stale `importedSessionId`
  const prevDiscover = dev.handlers.get('node.session.discover')
  dev.handlers.set('node.session.discover', () => ({
    sessions: [{
      agentId: 'codex',
      engine: 'codex',
      engineRef: 'legacy-archive-2',
      title: 'Legacy 2',
      cwd: workDir,
      importedSessionId: sArchive,
      canImportHistory: true,
    }],
  }))
  try {
    const disc = await env.core.hub.discoverExternalSessions(devId, { agentId: 'codex' })
    assert.equal(disc.sessions[0]?.importedSessionId, undefined, 'archived session must be selectable again, not marked imported')
  } finally {
    if (prevDiscover) dev.handlers.set('node.session.discover', prevDiscover)
    else dev.handlers.delete('node.session.discover')
  }
})

test('syncExternalSession on unchanged mid-tool-call codex rollout never reopens closed turns or flaps running/idle', async () => {
  const ref = 'codex-midtool-reopen-1'
  const sid = `dev:codex:${ref}`
  const streamId = `import:${ref}`
  const t0 = Date.now() - 120_000
  let stage: 'initial' | 'continued' = 'initial'

  const prevImport = dev.handlers.get('node.session.import_history')
  dev.handlers.set('node.session.import_history', (p: any) => {
    const allEvents: Array<Record<string, any>> = [
      { kind: 'user_message', input: 'Use the spawnAgent tool', evidence: 'conversation', sessionId: p.sessionId, agentPath: [], receivedAt: t0, source: { streamId, seq: 1, index: 0 } },
      { kind: 'turn_started', sessionId: p.sessionId, agentPath: [], receivedAt: t0 + 10, source: { streamId, seq: 2, index: 0 } },
      { kind: 'tool_call_started', callId: 'call_wait_1', tool: 'wait_agent', toolKind: 'other', sessionId: p.sessionId, agentPath: [], receivedAt: t0 + 20, source: { streamId, seq: 3, index: 0 } },
      // Synthetic EOF closures attached to seq 3 (index > 0), re-returned whenever afterSourceSeq === 3
      { kind: 'tool_call_ended', callId: 'call_wait_1', result: 'ok', sessionId: p.sessionId, agentPath: [], receivedAt: t0 + 20, source: { streamId, seq: 3, index: 1 } },
      { kind: 'turn_ended', outcome: { kind: 'completed' }, sessionId: p.sessionId, agentPath: [], receivedAt: t0 + 20, source: { streamId, seq: 3, index: 2 } },
      ...(stage === 'continued'
        ? [
            { kind: 'text_delta', text: 'Finished after wait', sessionId: p.sessionId, agentPath: [], receivedAt: t0 + 5_000, source: { streamId, seq: 4, index: 0 } },
            { kind: 'turn_ended', outcome: { kind: 'completed' }, sessionId: p.sessionId, agentPath: [], receivedAt: t0 + 5_100, source: { streamId, seq: 5, index: 0 } },
          ]
        : []),
    ]
    const after = typeof p.afterSourceSeq === 'number' ? p.afterSourceSeq : -1
    const filtered = allEvents.filter((e) => e.source.seq > after || (after >= 0 && e.source.seq === after && e.source.index > 0))
    const nextSourceSeq = filtered.length > 0 ? filtered[filtered.length - 1]!.source.seq : Math.max(0, after)
    return {
      title: 'Mid-tool-call Codex rollout',
      cwd: '/tmp/midtool-ws',
      events: filtered,
      nextSourceSeq,
      hasMore: false,
      truncated: false,
      inProgress: false,
      externalState: 'idle',
    }
  })

  const sse = await openSse(`${env.base}/api/v1/client/events`, ADMIN)
  try {
    await dev.upsertSession(sid, {
      agentId: 'codex',
      title: 'Mid-tool-call Codex rollout',
      cwd: '/tmp/midtool-ws',
      engineRef: ref,
      startedBy: 'device',
      writes: false,
      lastAt: t0,
    })
    await dev.rpc('core.sessions.sync', {
      agentId: 'codex',
      complete: false,
      sessions: [{
        id: sid,
        agentId: 'codex',
        deviceId: devId,
        title: 'Mid-tool-call Codex rollout',
        titleSource: 'engine',
        cwd: '/tmp/midtool-ws',
        engineRef: ref,
        state: 'idle',
        startedBy: 'device',
        writes: false,
        createdAt: t0,
        lastAt: t0 + 20,
      }],
    })
    const deadline = Date.now() + 5_000
    while (Date.now() < deadline && ((await env.core.store.getRow(sid))?.last_seq ?? 0) < 5) {
      await sleep(30)
    }
    const rowAfterInitial = await env.core.store.getRow(sid)
    assert.equal(rowAfterInitial?.state, 'idle')
    assert.equal(rowAfterInitial?.turn_count, 1)
    const seqAfterInitial = rowAfterInitial!.last_seq
    const lastAtAfterInitial = rowAfterInitial!.last_at

    await sleep(80)
    const sseIdxStart = sse.msgs.length

    for (let i = 0; i < 3; i++) {
      const r = await env.core.hub.syncExternalSession(sid)
      assert.equal(r.importedEvents, 0, `re-sync #${i + 1} of unchanged rollout must import 0 events`)
    }
    const snapRes = await env.http('GET', `/api/v1/sessions/${encodeURIComponent(sid)}/snapshot`, { query: { limit: 500 } })
    assert.equal(snapRes.status, 200)
    await sleep(80)

    const rowAfterResyncs = await env.core.store.getRow(sid)
    assert.equal(rowAfterResyncs?.state, 'idle')
    assert.equal(rowAfterResyncs?.turn_count, 1)
    assert.equal(rowAfterResyncs?.last_seq, seqAfterInitial)
    assert.equal(rowAfterResyncs?.last_at, lastAtAfterInitial)

    const newSseForSid = sse.msgs.slice(sseIdxStart).filter((m: any) =>
      (m.type === 'meta' && m.session?.id === sid)
      || (m.type === 'event' && m.event?.sessionId === sid),
    )
    assert.equal(
      newSseForSid.some((m: any) => m.type === 'meta' && m.session?.state === 'running'),
      false,
      'must not emit SSE meta running frames on unchanged re-sync',
    )
    assert.equal(
      newSseForSid.some((m: any) => m.type === 'event' && (m.event?.kind === 'turn_started' || m.event?.kind === 'turn_ended')),
      false,
      'must not emit SSE turn_started/turn_ended on unchanged re-sync',
    )

    // Genuine continuation past seq 3 must still reopen and import cleanly
    stage = 'continued'
    const cont = await env.core.hub.syncExternalSession(sid)
    assert.equal(cont.importedEvents, 3, 'reopen turn_started + text_delta + turn_ended')
    const rowAfterCont = await env.core.store.getRow(sid)
    assert.equal(rowAfterCont?.state, 'idle')
    assert.equal(rowAfterCont?.turn_count, 2)
    const snap = await env.core.store.snapshot(sid)
    assert.ok(snap.events.some((e: any) => e.kind === 'text_delta' && e.text === 'Finished after wait'))
  } finally {
    sse.abort()
    if (prevImport) dev.handlers.set('node.session.import_history', prevImport)
    else dev.handlers.delete('node.session.import_history')
  }
})

test('manual POST /api/v1/sessions/import uses mode=attach, sets engine titleSource, and falls back to device default cwd when historical folder was deleted', async () => {
  const prevLease = dev.handlers.get('node.lease.acquire')
  const prevOpen = dev.handlers.get('node.session.open')
  const prevImport = dev.handlers.get('node.session.import_history')
  const openCalls: Array<Record<string, unknown>> = []
  const ref = 'deleted-cwd-ref-1'
  const deletedDir = '/tmp/deleted-historical-folder-xyz'

  dev.handlers.set('node.lease.acquire', (p: Record<string, unknown>) => {
    if (p['cwd'] === deletedDir) {
      throw Object.assign(new Error('cwd does not exist'), { code: 'E_VALIDATION' })
    }
    return { lease: { leaseId: 'ls_fb', deviceId: devId, sessionId: p['sessionId'], cwd: p['cwd'], acquiredAt: Date.now() } }
  })
  dev.handlers.set('node.session.open', (p: Record<string, unknown>) => {
    openCalls.push({ ...p })
    return {
      session: {
        id: p['sessionId'],
        agentId: p['agentId'],
        deviceId: devId,
        title: p['title'] ?? '',
        titleSource: 'engine',
        cwd: p['cwd'],
        engineRef: p['engineRef'],
        state: 'idle',
        startedBy: p['startedBy'],
        writes: p['writes'],
        permissionMode: p['permissionMode'],
      },
    }
  })
  dev.handlers.set('node.session.import_history', (p: Record<string, unknown>) => {
    if (p['engineRef'] !== ref && prevImport) return prevImport(p)
    const sid = String(p['sessionId'])
    const ts = Date.now() - 60_000
    return {
      title: 'Deleted Folder Session',
      cwd: deletedDir,
      events: [
        { kind: 'user_message', input: 'Old prompt', evidence: 'conversation', sessionId: sid, agentPath: [], receivedAt: ts, source: { streamId: `import:${ref}`, seq: 0, index: 0 } },
        { kind: 'turn_started', sessionId: sid, agentPath: [], receivedAt: ts + 1, source: { streamId: `import:${ref}`, seq: 1, index: 0 } },
        { kind: 'text_delta', text: 'Old answer', sessionId: sid, agentPath: [], receivedAt: ts + 2, source: { streamId: `import:${ref}`, seq: 2, index: 0 } },
        { kind: 'turn_ended', outcome: { kind: 'completed' }, sessionId: sid, agentPath: [], receivedAt: ts + 3, source: { streamId: `import:${ref}`, seq: 3, index: 0 } },
      ],
      nextSourceSeq: 3,
      hasMore: false,
      truncated: false,
    }
  })

  try {
    const res = await env.http('POST', '/api/v1/sessions/import', {
      body: { deviceId: devId, agentId: 'codex', engineRef: ref, cwd: deletedDir },
    })
    assert.equal(res.status, 201, JSON.stringify(res.body))
    assert.equal(res.body.importedEvents, 4)
    assert.equal(openCalls.length, 1, 'should retry cleanly without stale cwd after E_VALIDATION on lease acquire')
    assert.equal(openCalls[0]!['mode'], 'attach', 'manual import must use mode=attach, never mode=resume')
    assert.equal(res.body.session.titleSource, 'engine')
  } finally {
    if (prevLease) dev.handlers.set('node.lease.acquire', prevLease)
    else dev.handlers.delete('node.lease.acquire')
    if (prevOpen) dev.handlers.set('node.session.open', prevOpen)
    else dev.handlers.delete('node.session.open')
    if (prevImport) dev.handlers.set('node.session.import_history', prevImport)
    else dev.handlers.delete('node.session.import_history')
  }
})

test('GET /api/v1/devices/:id/external-sessions forwards includeBackgroundPlugins flag and preserves hiddenBackgroundCount', async () => {
  const prevDiscover = dev.handlers.get('node.session.discover')
  const calls: Array<Record<string, unknown>> = []
  dev.handlers.set('node.session.discover', (p: Record<string, unknown>) => {
    calls.push({ ...p })
    const includeBg = p['includeBackgroundPlugins'] === true
    return {
      total: includeBg ? 2 : 1,
      hiddenBackgroundCount: includeBg ? 0 : 1,
      sessions: [
        {
          agentId: 'claude',
          engine: 'claude',
          engineRef: 'real-1',
          title: 'Real session',
          cwd: '/work/app',
          sourceStore: 'claude-code',
          sourceLabel: 'Claude Code',
          canImportHistory: true,
        },
        ...(includeBg
          ? [{
              agentId: 'claude',
              engine: 'claude',
              engineRef: 'obs-1',
              title: 'Condense the tool payload below',
              cwd: '/Users/dev/.claude-mem/observer-sessions/1',
              sourceStore: 'claude-code',
              sourceLabel: 'Claude Code',
              canImportHistory: true,
              isBackgroundPlugin: true,
              backgroundPlugin: 'claude-mem',
            }]
          : []),
      ],
    }
  })

  try {
    // Default (omitted) & explicit false must NOT pass includeBackgroundPlugins: true
    const rDefault = await env.http('GET', `/api/v1/devices/${devId}/external-sessions`, {
      query: { query: 'claude -observer' },
    })
    assert.equal(rDefault.status, 200)
    assert.equal(rDefault.body.sessions.length, 1)
    assert.equal(rDefault.body.hiddenBackgroundCount, 1)
    assert.equal(calls[0]?.['includeBackgroundPlugins'], undefined)
    assert.equal(calls[0]?.['query'], 'claude -observer')

    const rFalse = await env.http('GET', `/api/v1/devices/${devId}/external-sessions`, {
      query: { includeBackgroundPlugins: 'false' },
    })
    assert.equal(rFalse.status, 200)
    assert.equal(rFalse.body.hiddenBackgroundCount, 1)
    assert.equal(calls[1]?.['includeBackgroundPlugins'], undefined)

    // Explicit includeBackgroundPlugins=1 forwards boolean true and returns background plugin fields
    const rTrue = await env.http('GET', `/api/v1/devices/${devId}/external-sessions`, {
      query: { includeBackgroundPlugins: '1' },
    })
    assert.equal(rTrue.status, 200)
    assert.equal(rTrue.body.sessions.length, 2)
    assert.equal(rTrue.body.hiddenBackgroundCount, 0)
    assert.equal(rTrue.body.sessions[1]?.isBackgroundPlugin, true)
    assert.equal(rTrue.body.sessions[1]?.backgroundPlugin, 'claude-mem')
    assert.equal(calls[2]?.['includeBackgroundPlugins'], true)
  } finally {
    if (prevDiscover) dev.handlers.set('node.session.discover', prevDiscover)
    else dev.handlers.delete('node.session.discover')
  }
})
