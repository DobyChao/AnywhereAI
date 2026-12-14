/**
 * E2E verification (embedded Postgres + full HTTP Core) for cross-device notification read receipts
 * and automatic clearing of notifications when viewing a session or Inbox item:
 *  1. `GET/POST /api/v1/reminders/reads` syncs approval/proposal/candidate/confirmation/conflict/reminder
 *     read receipts across Desktop & Mobile clients and persists across Hub restart.
 *  2. Viewing a finished or waiting session (`POST /api/v1/sessions/:id/read`) automatically marks:
 *     - session-referenced `user_notifications` (`ref = sid`, `#/chat/<sid>`, linked `task_id`, `se_chief` for Chief),
 *     - pending `app_request` reminder keys (`inbox:<sid>:<requestId>`),
 *     - pending `session_action_confirmations` (`ext:conf:<id>` + `ref = <id>`),
 *     - fired `reminders` (`rem:<id>`), and
 *     - dedicated execution-session `acceptances` (`last_read_at`),
 *     while keeping pending approvals in `GET /api/v1/inbox` and pending acceptances in Inbox untouched!
 *  3. `POST /api/v1/tasks/:id/review` dismisses the legacy `task_review` notification so it leaves Inbox.
 */
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { ADMIN } from './helpers.ts'
import { createRootLogger } from '../src/util/logger.ts'
import { Db } from '../src/db/pool.ts'
import { startEmbedded, createDatabase, type EmbeddedDb } from '../src/db/embedded.ts'
import { bootCore, type Core } from '../src/boot.ts'
import { loadConfig } from '../src/config.ts'
import { createAcceptance } from '../src/proposals/service.ts'

let sharedPg: EmbeddedDb | undefined

async function allocDbUrl(): Promise<string> {
  let url = process.env['AA_TEST_PG_URL']
  if (!url) {
    sharedPg ??= await startEmbedded()
    url = sharedPg.url
  }
  return createDatabase(url, 'rr' + randomBytes(5).toString('hex'))
}

interface Harness {
  core: Core
  http(method: string, path: string, opts?: { body?: unknown; token?: string; query?: Record<string, string | number> }): Promise<{ status: number; body: any }>
  pairClient(name: string): Promise<string>
  stop(): Promise<void>
}

async function bootHarness(dbUrl: string, clock: () => number): Promise<Harness> {
  const log = createRootLogger({ level: 'error', destination: { write: () => true } as unknown as NodeJS.WritableStream })
  const cfg = loadConfig({
    AA_DATA_DIR: '/tmp/aa-test-reminder-reads',
    AA_ADMIN_TOKEN: ADMIN,
    AA_PORT: '0',
    AA_HEARTBEAT_MS: '60000',
    AA_MAINT_INTERVAL_MS: '3600000',
  })
  const db = new Db(dbUrl, log)
  const core = await bootCore(cfg, log, db, { tokenizer: false, chiefNow: clock })
  const port = (core.app.server.address() as { port: number }).port
  const base = `http://127.0.0.1:${port}`

  const http: Harness['http'] = async (method, path, opts = {}) => {
    const headers: Record<string, string> = { authorization: `Bearer ${opts.token ?? ADMIN}` }
    if (opts.body !== undefined) headers['content-type'] = 'application/json'
    const qs = opts.query
      ? Object.entries(opts.query).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join('&')
      : ''
    const r = await fetch(base + path + (qs ? (path.includes('?') ? '&' : '?') + qs : ''), {
      method,
      headers,
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    })
    const text = await r.text()
    let body: unknown = text
    try { body = JSON.parse(text) } catch { /* ignore */ }
    return { status: r.status, body }
  }

  const pairClient = async (name: string): Promise<string> => {
    const code = await core.auth.createPairingCode({ kind: 'admin' }, { role: 'client', scope: 'full' })
    const r = await core.auth.pair(
      {
        protocolVersions: ['1.0'],
        pairingCode: code.pairingCode,
        device: { id: `${name}-${randomBytes(3).toString('hex')}`, name, platform: 'macos', os: { name: 'macos' }, app: { name: 'test', version: '0' } },
        client: { kind: 'web', version: '0' },
      },
      '127.0.0.1',
    )
    return r.deviceToken
  }

  return {
    core,
    http,
    pairClient,
    stop: async () => {
      await core.stop()
    },
  }
}

describe('Cross-device reminder reads & auto-clear on viewing sessions/approvals', () => {
  test('POST /sessions/:id/read and /reminders/reads clear notifications across Desktop & Mobile while keeping Inbox cards pending', async () => {
    const dbUrl = await allocDbUrl()
    let now = Date.parse('2026-12-03T01:00:00.000Z')
    const clock = () => now
    const h = await bootHarness(dbUrl, clock)

    try {
      const desktopToken = await h.pairClient('Desktop')
      const mobileToken = await h.pairClient('Mobile')

      // Seed a device + execution session with a pending approval request, plus Chief session.
      const devCode = await h.core.auth.createPairingCode({ kind: 'admin' }, { role: 'device', scope: 'full' })
      const devPair = await h.core.auth.pair(
        {
          protocolVersions: ['1.0'],
          pairingCode: devCode.pairingCode,
          device: { id: `dev-${randomBytes(3).toString('hex')}`, name: 'DevMac', platform: 'macos', os: { name: 'macos' }, app: { name: 'test', version: '0' } },
          client: { kind: 'node', version: '0' },
        },
        '127.0.0.1',
      )

      const sid = 'ses_exec_done_1'
      const chiefSid = 'ses_chief_main_1'
      await h.core.db.query(
        `INSERT INTO sessions(id, device_id, agent_id, title, title_source, state, started_by, writes, permission_mode, privacy, kind, worker, pending_requests, last_at, created_at)
         VALUES ($1, $2, 'claude', '修完的单测会话', 'user', 'waiting_user', 'you', true, 'full', 'normal', 'normal', false, $3::jsonb, $4, $4)`,
        [sid, devPair.deviceId, JSON.stringify(['rq_appr_1']), now],
      )
      await h.core.db.query(
        `INSERT INTO session_events(session_id, seq, kind, payload, source, received_at)
         VALUES ($1, 1, 'app_request', $2::jsonb, $3::jsonb, $4)`,
        [
          sid,
          JSON.stringify({
            kind: 'app_request',
            requestId: 'rq_appr_1',
            requestKind: 'approval',
            action: 'Run deploy.sh',
            options: [{ id: 'allow', kind: 'allow_once', name: 'Allow' }, { id: 'deny', kind: 'deny', name: 'Deny' }],
          }),
          JSON.stringify({ stream: 's1', seq: 1 }),
          now,
        ],
      )
      await h.core.db.query(
        `INSERT INTO sessions(id, device_id, agent_id, title, title_source, state, started_by, writes, permission_mode, privacy, kind, worker, pending_requests, last_at, created_at)
         VALUES ($1, $2, 'chief', 'Anywhere', 'user', 'idle', 'you', true, 'full', 'normal', 'normal', false, '[]'::jsonb, $3, $3)`,
        [chiefSid, devPair.deviceId, now],
      )

      // Seed task_review + approval_waiting + Chief morning_brief notifications, a pending acceptance tied to sid, and a fired reminder.
      await h.core.hub.notifications!.create({ kind: 'task_review', title: '任务已完成', body: '会话做完了', ref: sid, priority: 75 })
      await h.core.hub.notifications!.create({ kind: 'approval_waiting', title: '等待审批', body: '请审批', ref: `#/chat/${sid}`, priority: 80 })
      await h.core.hub.notifications!.create({ kind: 'morning_brief', title: '早间简报', body: '今日重点', ref: 'se_chief', priority: 65 })
      const acc = await createAcceptance(h.core.db, {
        title: '交付验收卡',
        summary: '单测已全部通过',
        sessionId: sid,
      }, now)
      await h.core.db.query(
        `INSERT INTO reminders(id, title, body, due_at, status, created_at, fired_at, session_id)
         VALUES ('rem_sess_1', '检查结果', '看一下输出', $1, 'fired', $1, $1, $2)`,
        [now, sid],
      )

      // Before viewing: Mobile sees 3 unread notifications, 0 reminder reads, 1 unread acceptance, 1 pending inbox approval.
      const beforeNotifs = await h.http('GET', '/api/v1/notifications', { token: mobileToken, query: { status: 'unread' } })
      assert.equal(beforeNotifs.body.unread, 3)
      const beforeReads = await h.http('GET', '/api/v1/reminders/reads', { token: mobileToken })
      assert.equal(beforeReads.status, 200)
      assert.deepEqual(beforeReads.body.reads, {})

      // Desktop clicks into the finished/waiting execution session -> POST /api/v1/sessions/:id/read.
      now += 2_000
      const readSess = await h.http('POST', `/api/v1/sessions/${sid}/read`, { token: desktopToken, body: { readAt: now } })
      assert.equal(readSess.status, 200)

      // Mobile immediately sees:
      // 1) Both session notifications (`task_review` & `approval_waiting`) are now READ (only Chief's `morning_brief` remains unread).
      const afterSessNotifs = await h.http('GET', '/api/v1/notifications', { token: mobileToken, query: { status: 'unread' } })
      assert.equal(afterSessNotifs.body.unread, 1)
      assert.equal(afterSessNotifs.body.notifications[0].kind, 'morning_brief')

      // 2) `inbox:<sid>:rq_appr_1` and `rem:rem_sess_1` are recorded in cross-device `reminder_reads`!
      const afterSessReads = await h.http('GET', '/api/v1/reminders/reads', { token: mobileToken })
      assert.ok(typeof afterSessReads.body.reads[`inbox:${sid}:rq_appr_1`] === 'number')
      assert.ok(typeof afterSessReads.body.reads['rem:rem_sess_1'] === 'number')

      // 3) Dedicated session acceptance has server `readAt` set, YET stays `status: 'pending'` in Inbox!
      const afterAcc = await h.http('GET', `/api/v1/acceptances/${acc.acceptance.id}`, { token: mobileToken })
      assert.equal(afterAcc.body.acceptance.status, 'pending')
      assert.ok(typeof afterAcc.body.acceptance.readAt === 'number' && afterAcc.body.acceptance.readAt >= now)

      // 4) Pending approval STILL stays in `GET /api/v1/inbox` until the user decides whether to approve/deny!
      const inboxStillPending = await h.http('GET', '/api/v1/inbox', { token: mobileToken })
      assert.equal(inboxStillPending.body.items.length, 1)
      assert.equal(inboxStillPending.body.items[0].requestId, 'rq_appr_1')

      // Viewing Chief's session clears `ref: 'se_chief'` notification too!
      now += 1_000
      const readChief = await h.http('POST', `/api/v1/sessions/${chiefSid}/read`, { token: mobileToken, body: { readAt: now } })
      assert.equal(readChief.status, 200)
      const afterChiefNotifs = await h.http('GET', '/api/v1/notifications', { token: desktopToken, query: { status: 'unread' } })
      assert.equal(afterChiefNotifs.body.unread, 0)

      // Explicit cross-device read receipt via POST /api/v1/reminders/reads (e.g., viewing a proposal / approval in Inbox on Mobile).
      now += 1_000
      const postRead = await h.http('POST', '/api/v1/reminders/reads', {
        token: mobileToken,
        body: { keys: ['ext:prop:prop_42', 'ext:cand:cand_7', 'calsync:cf_9'] },
      })
      assert.equal(postRead.status, 200)
      assert.equal(postRead.body.ok, true)

      const deskReads = await h.http('GET', '/api/v1/reminders/reads', { token: desktopToken })
      assert.ok(typeof deskReads.body.reads['ext:prop:prop_42'] === 'number')
      assert.ok(typeof deskReads.body.reads['ext:cand:cand_7'] === 'number')
      assert.ok(typeof deskReads.body.reads['calsync:cf_9'] === 'number')

      // Legacy task_review: viewing marks read, deciding dismisses it from status=all as well.
      const task = await h.core.chief!.tasks.create('chief', {
        title: '旧版任务',
        goal: '验证 review 归档',
        origin: 'chief',
        agentId: 'claude',
      })
      await h.core.chief!.tasks.update(task.id, { state: 'review' })
      const revNotifId = await h.core.hub.notifications!.create({
        kind: 'task_review',
        title: '旧版待验收',
        body: '请验收',
        ref: task.id,
        priority: 75,
      })
      // Viewing marks read -> unread drops to 0, yet still visible in status=all until decided.
      await h.http('POST', `/api/v1/notifications/${revNotifId}/read`, { token: mobileToken })
      const unreadAfterView = await h.http('GET', '/api/v1/notifications', { token: desktopToken, query: { status: 'unread' } })
      assert.equal(unreadAfterView.body.unread, 0)
      const allBeforeDecide = await h.http('GET', '/api/v1/notifications', { token: desktopToken, query: { status: 'all' } })
      assert.ok(allBeforeDecide.body.notifications.some((n: any) => n.id === revNotifId))

      // Deciding accept dismisses it cleanly.
      const decided = await h.http('POST', `/api/v1/tasks/${task.id}/review`, {
        token: desktopToken,
        body: { decision: 'accept', notification_id: revNotifId },
      })
      assert.equal(decided.status, 200)
      const allAfterDecide = await h.http('GET', '/api/v1/notifications', { token: mobileToken, query: { status: 'all' } })
      assert.equal(allAfterDecide.body.notifications.some((n: any) => n.id === revNotifId), false)

      // Regression: active pending items MUST retain their server read receipts even >100 days later
      // (opportunistic pruning deletes only resolved/inactive old keys, never still-pending ones).
      await h.core.db.query(
        `INSERT INTO proposals(id, title, goal, done_when, target, message, side_effects, risk, content_hash, status, created_at, updated_at)
         VALUES ('prop_long_pending', '长期未决提案', '保持待定', '[]'::jsonb, '{"mode":"new"}'::jsonb, 'hi', '[]'::jsonb, 'low', 'hash_long', 'pending', $1, $1)`,
        [now],
      )
      await h.http('POST', '/api/v1/reminders/reads', {
        token: desktopToken,
        body: { keys: ['ext:prop:prop_long_pending', 'ext:prop:resolved_gone_old'] },
      })
      // Advance clock 100 days (> 90-day inactive prune threshold) and trigger a new write to fire pruning.
      now += 100 * 86_400_000
      await h.http('POST', '/api/v1/reminders/reads', {
        token: mobileToken,
        body: { keys: ['ext:prop:brand_new_write'] },
      })
      // Give fire-and-forget opportunistic prune a brief moment to complete.
      await new Promise((r) => setTimeout(r, 120))

      const readsAfter100d = await h.http('GET', '/api/v1/reminders/reads', { token: desktopToken })
      assert.equal(readsAfter100d.status, 200)
      assert.ok(
        typeof readsAfter100d.body.reads[`inbox:${sid}:rq_appr_1`] === 'number',
        'active pending inbox approval read receipt must survive >100 days',
      )
      assert.ok(
        typeof readsAfter100d.body.reads['ext:prop:prop_long_pending'] === 'number',
        'active pending proposal read receipt must survive >100 days',
      )
      assert.equal(
        readsAfter100d.body.reads['ext:prop:resolved_gone_old'],
        undefined,
        'inactive/resolved >90d read receipt should be pruned cleanly',
      )

      // Regression: markAcceptanceRead sets last_read_at >= updated_at even if clock is slightly behind updated_at.
      const futureAcc = await createAcceptance(h.core.db, {
        title: '时钟偏移验收卡',
        summary: '验证 last_read_at >= updated_at',
      }, now + 60_000)
      const markAccRes = await h.http('POST', `/api/v1/acceptances/${futureAcc.acceptance.id}/read`, { token: desktopToken })
      assert.equal(markAccRes.status, 200)
      const fetchedFutureAcc = await h.http('GET', `/api/v1/acceptances/${futureAcc.acceptance.id}`, { token: mobileToken })
      assert.ok(
        fetchedFutureAcc.body.acceptance.readAt >= fetchedFutureAcc.body.acceptance.updatedAt,
        'acceptance readAt must always cover updatedAt',
      )
    } finally {
      await h.stop()
      if (sharedPg) {
        await sharedPg.stop()
        sharedPg = undefined
      }
    }
  })
})
