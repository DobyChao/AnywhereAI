import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { makeEnv, nodeHello, openSse, TestDevice, waitFor, type Env } from './helpers.ts'

const ADMIN_TOKEN = 'admin-token-for-tests-0123456789abcdef'

const cliDecl = (id: string, name = id) => ({
  ...(nodeHello().agents[0] as any),
  id,
  kind: 'cli',
  name,
})

const superDecl = (id = 'chief', name = 'Anywhere') => ({
  ...(nodeHello().agents[0] as any),
  id,
  kind: 'super',
  name,
})

const botDecl = (id: string, name: string) => ({
  ...(nodeHello().agents[0] as any),
  id,
  kind: 'server-bot',
  name,
  engine: { runtime: 'dsh', model: 'claude-opus-4' },
})

function wireDeviceHandlers(device: TestDevice, opts: { defaultCwd?: string; nextBotId?: () => string } = {}) {
  const sessions = new Map<string, Record<string, unknown>>()
  const stops: any[] = []
  const archives: any[] = []
  const leaseReleases: any[] = []
  const botDeletes: string[] = []

  device.handlers.set('node.lease.acquire', (p: any) => ({
    lease: { leaseId: 'lease_' + p.sessionId, deviceId: 'dev', cwd: p.cwd, sessionId: p.sessionId, acquiredAt: Date.now() },
  }))
  device.handlers.set('node.lease.release', (p: any) => {
    leaseReleases.push(p)
    return { released: true }
  })
  device.handlers.set('node.session.open', (p: any) => {
    const meta = {
      id: p.sessionId,
      agentId: p.agentId,
      title: p.title ?? '',
      state: 'idle',
      startedBy: p.startedBy ?? 'you',
      writes: p.writes,
      ...(p.cwd ? { cwd: p.cwd } : opts.defaultCwd ? { cwd: opts.defaultCwd } : {}),
      ...(p.permissionMode ? { permissionMode: p.permissionMode } : {}),
      ...(p.worker ? { worker: p.worker } : {}),
    }
    sessions.set(p.sessionId, meta)
    return { session: meta }
  })
  device.handlers.set('node.session.list', (p: any) => ({
    sessions: [...sessions.values()].filter((s) => s['agentId'] === p.agentId),
  }))
  device.handlers.set('node.session.stop', (p: any) => {
    stops.push(p)
    return { stopped: true, droppedInputs: 1, leaseReleased: Boolean(p.releaseLease) }
  })
  device.handlers.set('node.session.archive', (p: any) => {
    archives.push(p)
    const cur = sessions.get(p.sessionId)
    if (cur) cur['state'] = 'archived'
    return { archived: true }
  })
  device.handlers.set('node.bot.create', (p: any) => {
    const id = opts.nextBotId ? opts.nextBotId() : 'bot_prj_del_1'
    return { agent: botDecl(id, p.name) }
  })
  device.handlers.set('node.bot.delete', (p: any) => {
    botDeletes.push(p.agentId)
    return { deleted: true }
  })

  return { sessions, stops, archives, leaseReleases, botDeletes }
}

async function connectSettled(env: Env, device: TestDevice, deviceId: string): Promise<void> {
  let resolveDone!: () => void
  const done = new Promise<void>((resolve) => { resolveDone = resolve })
  const orig = env.hub.reconcileDeviceSessionsOnConnect.bind(env.hub)
  env.hub.reconcileDeviceSessionsOnConnect = async (id, opts) => {
    try {
      return await orig(id, opts)
    } finally {
      if (id === deviceId) {
        env.hub.reconcileDeviceSessionsOnConnect = orig
        resolveDone()
      }
    }
  }
  await device.connect()
  await done
}

describe('permanent deletion of direct sessions and projects', () => {
  test('DELETE /api/v1/sessions/:id deletes idle direct session + events/digest/dispatch receipts, broadcasts SSE, and is idempotent', async () => {
    const env = await makeEnv()
    try {
      const pair = await env.pairDevice('mac-del-1')
      const dev = new TestDevice(env, pair.token, 'mac-del-1')
      dev.agents = [superDecl(), cliDecl('claude', 'Claude Code')]
      const hooks = wireDeviceHandlers(dev)
      await connectSettled(env, dev, pair.deviceId)

      // Open two direct sessions so we can test both `session_id` and `from_session` FKs in `agent_dispatch_receipts`.
      const s1Res = await env.http('POST', '/api/v1/sessions', {
        body: { deviceId: pair.deviceId, agentId: 'claude', mode: 'new', title: 'Direct One', cwd: '/work/direct' },
      })
      assert.equal(s1Res.status, 201, JSON.stringify(s1Res.body))
      const s1Id = s1Res.body.session.id as string

      const s2Res = await env.http('POST', '/api/v1/sessions', {
        body: { deviceId: pair.deviceId, agentId: 'claude', mode: 'new', title: 'Direct Two', cwd: '/work/direct' },
      })
      assert.equal(s2Res.status, 201, JSON.stringify(s2Res.body))
      const s2Id = s2Res.body.session.id as string

      // Populate events, digest, event_raw, guide_receipts, tasks, and NO-ACTION FK agent_dispatch_receipts.
      await env.hub.store.append(pair.deviceId, s1Id, [
        { sessionId: s1Id, agentPath: [], kind: 'user_message', input: 'hello', evidence: 'acknowledged', receivedAt: Date.now() },
        { sessionId: s1Id, agentPath: [], kind: 'text_delta', text: 'world', receivedAt: Date.now() },
      ])
      const now = Date.now()
      await env.db.query(
        `INSERT INTO session_digest_head(session_id, agent_id, device_id, title, state) VALUES ($1, 'claude', $2, 'Direct One', 'idle') ON CONFLICT (session_id) DO NOTHING`,
        [s1Id, pair.deviceId],
      )
      await env.db.query(
        `INSERT INTO session_digest_entry(session_id, turn, outcome, query_summary, reply_summary) VALUES ($1, 1, 'done', 'q', 'a') ON CONFLICT (session_id, turn) DO NOTHING`,
        [s1Id],
      )
      await env.db.query(
        `INSERT INTO event_raw(session_id, received_at, payload) VALUES ($1, $2, '{}'::jsonb)`,
        [s1Id, now],
      )
      await env.db.query(
        `INSERT INTO guide_receipts(session_id, session, guide_path, guide_hash, read_at) VALUES ($1, 'ses_str_1', 'system/AGENTS', 'h1', $2)`,
        [s1Id, now],
      )
      await env.db.query(
        `INSERT INTO agent_dispatch_receipts(actor, request_id, session_id, input_id, from_session, reply_to, agent_id, device_id, intent_id, created_at)
         VALUES ('chief', 'req_1', $1, 'inp_1', $2, 'chief', 'claude', $3, 1, $4),
                ('chief', 'req_2', $2, 'inp_2', $1, 'chief', 'claude', $3, 2, $4)`,
        [s1Id, s2Id, pair.deviceId, now],
      )
      await env.db.query(
        `INSERT INTO tasks(id, title, goal, state, session_ids, origin_session_id, created_by, started_at, updated_at)
         VALUES ('tsk_del_1', 'T', 'G', 'queued', $1::jsonb, $2, 'chief', $3, $3)`,
        [JSON.stringify([s1Id, s2Id]), s1Id, now],
      )

      const sse = await openSse(`${env.base}/api/v1/client/events`, ADMIN_TOKEN)
      try {
        const delRes = await env.http('DELETE', `/api/v1/sessions/${s1Id}`)
        assert.equal(delRes.status, 200, JSON.stringify(delRes.body))
        assert.equal(delRes.body.deleted, true)
        assert.equal(delRes.body.sessionId, s1Id)
        assert.equal(hooks.archives.some((a) => a.sessionId === s1Id), true)

        // Verify session is completely gone from REST & DB tables.
        const getGone = await env.http('GET', `/api/v1/sessions/${s1Id}`)
        assert.equal(getGone.status, 404)
        const listRes = await env.http('GET', '/api/v1/sessions')
        assert.equal(listRes.body.sessions.some((s: any) => s.id === s1Id), false)
        assert.equal((await env.db.query(`SELECT 1 FROM session_events WHERE session_id=$1`, [s1Id])).rows.length, 0)
        assert.equal((await env.db.query(`SELECT 1 FROM session_digest_head WHERE session_id=$1`, [s1Id])).rows.length, 0)
        assert.equal((await env.db.query(`SELECT 1 FROM session_digest_entry WHERE session_id=$1`, [s1Id])).rows.length, 0)
        assert.equal((await env.db.query(`SELECT 1 FROM event_raw WHERE session_id=$1`, [s1Id])).rows.length, 0)
        assert.equal((await env.db.query(`SELECT 1 FROM guide_receipts WHERE session_id=$1`, [s1Id])).rows.length, 0)
        assert.equal((await env.db.query(`SELECT 1 FROM agent_dispatch_receipts WHERE session_id=$1`, [s1Id])).rows.length, 0)
        const r2 = (await env.db.query<{ from_session: string | null }>(`SELECT from_session FROM agent_dispatch_receipts WHERE request_id='req_2'`)).rows[0]
        assert.equal(r2?.from_session, null)
        const taskRow = (await env.db.query<{ origin_session_id: string | null; session_ids: string[] }>(`SELECT origin_session_id, session_ids FROM tasks WHERE id='tsk_del_1'`)).rows[0]
        assert.equal(taskRow?.origin_session_id, null)
        assert.deepEqual(taskRow?.session_ids, [s2Id])

        // SSE received `session_deleted`.
        await waitFor(() => sse.msgs.some((m) => m.type === 'session_deleted' && m.sessionId === s1Id))

        // Repeat DELETE is idempotent.
        const delAgain = await env.http('DELETE', `/api/v1/sessions/${s1Id}`)
        assert.equal(delAgain.status, 200)
        assert.equal(delAgain.body.deleted, true)
        assert.equal(delAgain.body.alreadyDeleted, true)
      } finally {
        sse.abort()
        dev.close()
      }
    } finally {
      await env.close()
    }
  })

  test('DELETE /api/v1/sessions/:id stops running direct session, releases lease, works when offline/archived, and refuses permanent Bots', async () => {
    const env = await makeEnv()
    const wsDir = await mkdtemp(join(tmpdir(), 'aa-del-sess-'))
    const codeFile = join(wsDir, 'main.ts')
    await writeFile(codeFile, 'export const keep = 1\n', 'utf8')
    try {
      const pair = await env.pairDevice('mac-del-2')
      const dev = new TestDevice(env, pair.token, 'mac-del-2')
      dev.agents = [superDecl(), cliDecl('claude', 'Claude Code')]
      const hooks = wireDeviceHandlers(dev)
      await connectSettled(env, dev, pair.deviceId)

      // 1) Running direct session with write lease + pending approval request.
      const runRes = await env.http('POST', '/api/v1/sessions', {
        body: { deviceId: pair.deviceId, agentId: 'claude', mode: 'new', title: 'Running Work', cwd: wsDir, writes: true },
      })
      assert.equal(runRes.status, 201, JSON.stringify(runRes.body))
      const runId = runRes.body.session.id as string
      await env.hub.store.append(pair.deviceId, runId, [
        { sessionId: runId, agentPath: [], kind: 'turn_started', receivedAt: Date.now() },
        { sessionId: runId, agentPath: [], kind: 'app_request', requestId: 'req_open_1', type: 'approval', requestKind: 'approval', action: 'run', receivedAt: Date.now() },
      ])

      const delRunning = await env.http('DELETE', `/api/v1/sessions/${runId}`)
      assert.equal(delRunning.status, 200, JSON.stringify(delRunning.body))
      assert.equal(delRunning.body.deleted, true)
      assert.equal(hooks.stops.some((s) => s.sessionId === runId && s.dropQueue === true), true)
      assert.equal(hooks.archives.some((a) => a.sessionId === runId), true)
      assert.equal((await env.db.query(`SELECT 1 FROM leases WHERE session_id=$1`, [runId])).rows.length, 0)
      // Local workspace file MUST remain untouched.
      assert.equal(await readFile(codeFile, 'utf8'), 'export const keep = 1\n')

      // 2) Permanent Bot session (Chief) MUST be rejected with 403 E_FORBIDDEN.
      const chiefRes = await env.http('POST', '/api/v1/sessions', {
        body: { deviceId: pair.deviceId, agentId: 'chief', mode: 'new' },
      })
      assert.equal(chiefRes.status, 201, JSON.stringify(chiefRes.body))
      const chiefSid = chiefRes.body.session.id as string
      const delChief = await env.http('DELETE', `/api/v1/sessions/${chiefSid}`)
      assert.equal(delChief.status, 403)
      assert.equal(delChief.body.error.code, 'E_FORBIDDEN')

      // 3) Existing archive / unarchive on direct sessions still works; archived session can then be permanently deleted even when device is offline.
      const archRes = await env.http('POST', '/api/v1/sessions', {
        body: { deviceId: pair.deviceId, agentId: 'claude', mode: 'new', title: 'Archivable', cwd: wsDir },
      })
      const archId = archRes.body.session.id as string
      const a1 = await env.http('POST', `/api/v1/sessions/${archId}/archive`, { body: {} })
      assert.equal(a1.status, 200)
      assert.equal(a1.body.archived, true)
      const u1 = await env.http('POST', `/api/v1/sessions/${archId}/unarchive`, { body: {} })
      assert.equal(u1.status, 200)
      assert.equal(u1.body.session.state, 'idle')

      // Re-archive and take device offline, then delete.
      await env.http('POST', `/api/v1/sessions/${archId}/archive`, { body: {} })
      dev.close()
      await waitFor(() => !env.hub.isOnline(pair.deviceId))

      const delOffline = await env.http('DELETE', `/api/v1/sessions/${archId}`)
      assert.equal(delOffline.status, 200, JSON.stringify(delOffline.body))
      assert.equal(delOffline.body.deleted, true)
      assert.equal((await env.http('GET', `/api/v1/sessions/${archId}`)).status, 404)

      // Late device reconnect + stale `core.session.upsert` must NOT resurrect the deleted session.
      const dev2 = new TestDevice(env, pair.token, 'mac-del-2')
      dev2.agents = [superDecl(), cliDecl('claude', 'Claude Code')]
      wireDeviceHandlers(dev2)
      await connectSettled(env, dev2, pair.deviceId)
      await dev2.rpc('core.session.upsert', {
        session: { id: archId, agentId: 'claude', title: 'Ghost', state: 'idle', startedBy: 'you', writes: false },
      })
      assert.equal((await env.http('GET', `/api/v1/sessions/${archId}`)).status, 404)
      dev2.close()
    } finally {
      await rm(wsDir, { recursive: true, force: true })
      await env.close()
    }
  })

  test('DELETE /api/v1/projects/:id?permanent=true cleans up Project Bot, detaches child sessions by default, preserves Vault docs & local code, and keeps archive backward-compatible', async () => {
    const env = await makeEnv()
    const wsDir = await mkdtemp(join(tmpdir(), 'aa-del-proj-'))
    const repoFile = join(wsDir, 'README.md')
    await writeFile(repoFile, '# Keep my code\n', 'utf8')
    try {
      let botSeq = 0
      const pair = await env.pairDevice('mac-del-3')
      const dev = new TestDevice(env, pair.token, 'mac-del-3')
      dev.agents = [superDecl(), cliDecl('claude', 'Claude Code')]
      const hooks = wireDeviceHandlers(dev, { defaultCwd: wsDir, nextBotId: () => `bot_prj_${++botSeq}` })
      await connectSettled(env, dev, pair.deviceId)

      // 1) Create managed project with Project Bot + template Vault doc.
      const createRes = await env.http('POST', '/api/v1/projects', {
        body: {
          name: 'Alpha App',
          deviceId: pair.deviceId,
          rootPath: wsDir,
          enableBot: true,
          docMode: 'create_template',
          defaultAgentId: 'claude',
        },
      })
      assert.equal(createRes.status, 201, JSON.stringify(createRes.body))
      const proj = createRes.body.project
      const botAgentId = proj.botAgentId as string
      const botSessionId = proj.botSessionId as string
      const docPath = proj.docPath as string
      assert.ok(botAgentId)
      assert.ok(botSessionId)
      assert.ok(docPath)

      // Open a child direct session inside this project.
      const childRes = await env.http('POST', '/api/v1/sessions', {
        body: { deviceId: pair.deviceId, agentId: 'claude', mode: 'new', title: 'Feature Work', projectId: proj.id },
      })
      assert.equal(childRes.status, 201, JSON.stringify(childRes.body))
      const childId = childRes.body.session.id as string
      assert.equal(childRes.body.session.projectId, proj.id)

      // Enqueue a pending wake targeting this project bot to verify wake cleanup.
      await env.db.query(
        `INSERT INTO chief_wakes(kind, text, priority, available_at, target_agent_id, status, created_at)
         VALUES ('project_check', 'ping', 50, $1, $2, 'pending', $1)`,
        [Date.now(), botAgentId],
      )

      // 2) Verify default DELETE /api/v1/projects/:id (without ?permanent=true) still ARCHIVES (backward compatible) and restores cleanly.
      const archRes = await env.http('DELETE', `/api/v1/projects/${proj.id}`)
      assert.equal(archRes.status, 200)
      assert.equal(archRes.body.project.status, 'archived')
      const restoreRes = await env.http('PATCH', `/api/v1/projects/${proj.id}`, { body: { status: 'active' } })
      assert.equal(restoreRes.status, 200)
      assert.equal(restoreRes.body.project.status, 'active')
      // Re-enable bot on restored project and re-attach child session before permanent deletion.
      const reEnable = await env.http('POST', `/api/v1/projects/${proj.id}/bot`, {
        body: { enabled: true, docMode: 'existing', docPath },
      })
      assert.equal(reEnable.status, 200, JSON.stringify(reEnable.body))
      const activeBotId = reEnable.body.project.botAgentId as string
      const activeBotSid = reEnable.body.project.botSessionId as string
      await env.http('PATCH', `/api/v1/sessions/${childId}/project`, { body: { projectId: proj.id, pin: 'manual' } })

      // 3) Permanently delete with default deleteSessions=false (detach child sessions).
      const sse = await openSse(`${env.base}/api/v1/client/events`, ADMIN_TOKEN)
      try {
        const delRes = await env.http('DELETE', `/api/v1/projects/${proj.id}?permanent=true`)
        assert.equal(delRes.status, 200, JSON.stringify(delRes.body))
        assert.equal(delRes.body.deleted, true)
        assert.equal(delRes.body.projectId, proj.id)
        assert.deepEqual(delRes.body.deletedSessionIds, [])
        assert.deepEqual(delRes.body.detachedSessionIds, [childId])

        // Project is permanently gone from DB & API.
        assert.equal((await env.http('GET', `/api/v1/projects/${proj.id}`)).status, 404)
        const listAll = await env.http('GET', '/api/v1/projects?status=all')
        assert.equal(listAll.body.projects.some((p: any) => p.id === proj.id), false)

        // Managed Project Bot is cleaned up (deleted on device, deleted tombstone in bots with project_id=NULL, tokens & policies & wakes & bot session gone).
        assert.equal(hooks.botDeletes.includes(activeBotId), true)
        const botRow = (await env.db.query<{ status: string; project_id: string | null }>(`SELECT status, project_id FROM bots WHERE id=$1`, [activeBotId])).rows[0]
        if (botRow) {
          assert.equal(botRow.status, 'deleted')
          assert.equal(botRow.project_id, null)
        }
        assert.equal((await env.http('GET', `/api/v1/sessions/${activeBotSid}`)).status, 404)
        assert.equal((await env.db.query(`SELECT 1 FROM device_tokens WHERE project_id=$1`, [proj.id])).rows.length, 0)
        assert.equal((await env.db.query(`SELECT 1 FROM agent_tool_policies WHERE agent_id=$1`, [activeBotId])).rows.length, 0)
        assert.equal((await env.db.query(`SELECT 1 FROM chief_wakes WHERE target_agent_id=$1 AND status='pending'`, [botAgentId])).rows.length, 0)

        // Child session is preserved as standalone (`projectId` unset, `projectPin = 'auto'`).
        const childAfter = await env.http('GET', `/api/v1/sessions/${childId}`)
        assert.equal(childAfter.status, 200)
        assert.equal(childAfter.body.session.projectId ?? null, null)
        assert.equal(childAfter.body.session.projectPin, 'auto')

        // Vault doc & local code file MUST remain intact!
        const docRow = (await env.db.query<{ path: string }>(`SELECT path FROM documents WHERE path=$1`, [docPath])).rows[0]
        assert.equal(docRow?.path, docPath)
        assert.equal(await readFile(repoFile, 'utf8'), '# Keep my code\n')

        // SSE `project_deleted` received.
        await waitFor(() => sse.msgs.some((m) => m.type === 'project_deleted' && m.projectId === proj.id))

        // Repeat permanent delete is idempotent.
        const delAgain = await env.http('DELETE', `/api/v1/projects/${proj.id}?permanent=true`)
        assert.equal(delAgain.status, 200)
        assert.equal(delAgain.body.deleted, true)
        assert.equal(delAgain.body.alreadyDeleted, true)

        // Slug and (deviceId, rootPath) are freed — recreating the project succeeds!
        const recreate = await env.http('POST', '/api/v1/projects', {
          body: { name: 'Alpha App', deviceId: pair.deviceId, rootPath: wsDir, enableBot: false },
        })
        assert.equal(recreate.status, 201, JSON.stringify(recreate.body))
      } finally {
        sse.abort()
        dev.close()
      }
    } finally {
      await rm(wsDir, { recursive: true, force: true })
      await env.close()
    }
  })

  test('DELETE /api/v1/projects/:id?permanent=true&deleteSessions=true deletes child sessions too, and deletes already-archived projects cleanly', async () => {
    const env = await makeEnv()
    const wsDir1 = await mkdtemp(join(tmpdir(), 'aa-del-proj-casc-'))
    const wsDir2 = await mkdtemp(join(tmpdir(), 'aa-del-proj-arch-'))
    const file1 = join(wsDir1, 'app.ts')
    await writeFile(file1, 'console.log("safe")\n', 'utf8')
    try {
      const pair = await env.pairDevice('mac-del-4')
      const dev = new TestDevice(env, pair.token, 'mac-del-4')
      dev.agents = [superDecl(), cliDecl('claude', 'Claude Code')]
      wireDeviceHandlers(dev, { defaultCwd: wsDir1 })
      await connectSettled(env, dev, pair.deviceId)

      // Project 1: delete with `deleteSessions=true`.
      const p1 = (await env.http('POST', '/api/v1/projects', {
        body: { name: 'Cascade Proj', deviceId: pair.deviceId, rootPath: wsDir1, enableBot: false },
      })).body.project
      const s1 = (await env.http('POST', '/api/v1/sessions', {
        body: { deviceId: pair.deviceId, agentId: 'claude', mode: 'new', title: 'Child A', projectId: p1.id },
      })).body.session
      const s2 = (await env.http('POST', '/api/v1/sessions', {
        body: { deviceId: pair.deviceId, agentId: 'claude', mode: 'new', title: 'Child B', projectId: p1.id },
      })).body.session

      const del1 = await env.http('DELETE', `/api/v1/projects/${p1.id}?permanent=true&deleteSessions=true`)
      assert.equal(del1.status, 200, JSON.stringify(del1.body))
      assert.equal(del1.body.deleted, true)
      assert.deepEqual([...del1.body.deletedSessionIds].sort(), [s1.id, s2.id].sort())
      assert.deepEqual(del1.body.detachedSessionIds, [])
      assert.equal((await env.http('GET', `/api/v1/sessions/${s1.id}`)).status, 404)
      assert.equal((await env.http('GET', `/api/v1/sessions/${s2.id}`)).status, 404)
      assert.equal((await env.http('GET', `/api/v1/projects/${p1.id}`)).status, 404)
      assert.equal(await readFile(file1, 'utf8'), 'console.log("safe")\n')

      // Project 2: archive via POST /archive, then permanently delete from archived state.
      const p2 = (await env.http('POST', '/api/v1/projects', {
        body: { name: 'Archived Then Deleted', deviceId: pair.deviceId, rootPath: wsDir2, enableBot: false },
      })).body.project
      const arch2 = await env.http('POST', `/api/v1/projects/${p2.id}/archive`, { body: {} })
      assert.equal(arch2.status, 200)
      assert.equal(arch2.body.project.status, 'archived')

      const del2 = await env.http('DELETE', `/api/v1/projects/${p2.id}?permanent=true`)
      assert.equal(del2.status, 200)
      assert.equal(del2.body.deleted, true)
      assert.equal((await env.http('GET', `/api/v1/projects/${p2.id}`)).status, 404)

      dev.close()
    } finally {
      await rm(wsDir1, { recursive: true, force: true })
      await rm(wsDir2, { recursive: true, force: true })
      await env.close()
    }
  })
})
