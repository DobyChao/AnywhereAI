/**
 * End-to-end & unit verification suite for Work-Order Collaboration v4 (P0 + P1 + P2):
 *  1. Feature flags (`collab-flags.ts`), 6 baseline metrics (`/api/v1/collab/metrics`),
 *     and safe dry-run/merge duplicate pending card utility (`acceptance-dedup.ts`).
 *  2. P0 Core Fixes:
 *     - `extraDocPaths` short-circuit fix & tightened `classifyProgressOnlyCardReply` + `reworking` lock.
 *     - `byCwd` / `byTask` excluding `started_by = 'you'`.
 *     - Human-Stop Hard Halt (`B2`): `POST /sessions/:id/stop`, CLI Ctrl+C (`outcome='stopped'`),
 *       `paused_by_human`, `E_HUMAN_STOPPED` across session/task/todo, unlock on `user_initiated` turn,
 *       and `[人工手动终止 · 严禁自动重派]` wake wording.
 *     - `sweepAcceptances` drafting mode (hidden from inbox), 90s explicit-deliverable-only fallback,
 *       and `user_locked_at` body edit lock.
 *     - `todoLaunchCall` idle default `mode='attach'` & rework `task_id` inheritance.
 *     - Project Bot `user_turn_report` 3-minute debounce coalescing (max 15m cap) + handback flush.
 *  3. P1 Unified Ticket, Ownership, Liveness, Human Lease & Policy:
 *     - Unified task fields (`ownerAgentId`, `parentTaskId`, `originSessionId`, `intent`, `projectId`) & filters.
 *     - Safe ticket cancel (`cancel-preview` + `cancel`: default todo -> open, `cancelTodos: true`, dirtyFiles)
 *       and rejected card reopen (`POST /api/v1/acceptances/:id/reopen`).
 *     - Two-level rework liveness (2.5m `dispatch_error` + `/retry`; 5m `stalled_silent`).
 *     - Human Lease (`B3`): observer no-lock, acquire/heartbeat/degrade, `E_SESSION_HUMAN_ACTIVE` +
 *       `waiting_human_lease` queue, explicit handback & implicit handback on manager message (`keepHumanLease` opt-out),
 *       and `/handback-status`.
 *     - `project_dispatch` `intent` (`execute`/`query`/`sync`) two-hop fulfillment guard (at most 1 nudge)
 *       + B4 duplicate execute-ticket merge + `codeWritePolicy` CRUD (`project_code` default).
 *  4. P2 Deliverables & Router Integration:
 *     - 3,000-char conclusion-preserving `boundReceiptReplySummary` + two-column deliverable candidates.
 *     - `review_request` relative path normalization, soft empty-deliverable nudge (`no_deliverables_reason` opt-out),
 *       auto Hub offline snapshot (<=20MB), code-change `diffSnapshot`, and `POST /api/v1/acceptances/:id/sync-doc`.
 */
import { after, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { makeEnv, nodeHello, TestDevice, ev, waitFor, stopShared, ADMIN, type Env } from './helpers.ts'
import {
  getCollabFlags,
  isCollabFlagEnabled,
  recordCollabMetric,
  resetCollabFlagOverrides,
  setCollabFlagOverrides,
} from '../src/chief/collab-flags.ts'
import { inspectDuplicatePendingAcceptances, mergeDuplicatePendingAcceptances } from '../src/db/acceptance-dedup.ts'
import { boundReceiptReplySummary, extractDeclaredDeliverablesFromReply, extractTurnDeliverablePaths } from '../src/chief/receipts.ts'
import { wakeForEvent } from '../src/chief/wakes.ts'
import {
  classifyProgressOnlyCardReply,
  promoteTimedOutDraftAcceptances,
  sweepAcceptances,
  sweepStaleAcceptances,
} from '../src/proposals/service.ts'
import { USER_TURN_REPORT_DEBOUNCE_MS, USER_TURN_REPORT_MAX_WAIT_MS } from '../src/chief/user-turn-report.ts'
import { parseTodos } from '@anywhereai/docs'
import { getDoc } from '../src/docs/query.ts'

after(async () => {
  resetCollabFlagOverrides()
  await stopShared()
})

const cliDecl = (id: string, name = id) => ({
  ...(nodeHello().agents[0] as any),
  id,
  kind: 'cli',
  name,
})

const superDecl = (id = 'chief', name = 'Anywhere') => {
  const base = nodeHello().agents[0] as any
  return {
    ...base,
    id,
    kind: 'super',
    name,
    capabilities: { ...base.capabilities, queue: { ...base.capabilities.queue, supported: true, unifiedWakes: true } },
  }
}

async function pairAgentToken(env: Env, name = 'chief'): Promise<string> {
  const code = await env.auth.createPairingCode({ kind: 'admin' }, { role: 'client', agent: true })
  const r = await env.auth.pair(
    {
      protocolVersions: ['1.0'],
      pairingCode: code.pairingCode,
      device: { id: `${name}-${randomBytes(3).toString('hex')}`, name, platform: 'macos', os: { name: 'macos' }, app: { name: 'test', version: '0' } },
      client: { kind: 'node', version: '0' },
    },
    '127.0.0.1',
  )
  return r.deviceToken
}

async function mcpCall(env: Env, token: string, name: string, args: Record<string, unknown> = {}): Promise<Record<string, any>> {
  const res = await env.http('POST', '/api/v1/mcp', {
    token,
    body: { jsonrpc: '2.0', id: Math.floor(Math.random() * 100_000), method: 'tools/call', params: { name, arguments: args } },
  })
  assert.equal(res.status, 200, JSON.stringify(res.body))
  if (res.body?.result?.structuredContent !== undefined) return res.body.result.structuredContent as Record<string, any>
  return JSON.parse(String(res.body?.result?.content?.[0]?.text ?? '{}')) as Record<string, any>
}

function wireDevice(dev: TestDevice, opts: {
  nextBotId?: () => string
  files?: Record<string, { content: string; mimeType?: string }>
  onStop?: (sessionId: string) => void
} = {}) {
  const sessions = new Map<string, Record<string, unknown>>()
  const sends: Array<Record<string, any>> = []
  const opens: Array<Record<string, any>> = []
  const stops: string[] = []
  let botCounter = 0

  dev.handlers.set('node.lease.acquire', (p: any) => ({
    lease: { leaseId: 'lease_' + String(p['sessionId'] ?? ''), deviceId: 'dev', cwd: p['cwd'], sessionId: p['sessionId'], acquiredAt: Date.now() },
  }))
  dev.handlers.set('node.lease.release', () => ({ released: true }))
  dev.handlers.set('node.bot.create', (p: any) => {
    const id = opts.nextBotId ? opts.nextBotId() : `bot_v4_${String(++botCounter)}`
    const botDecl = {
      ...(nodeHello().agents[0] as any),
      id,
      kind: 'server-bot',
      name: String(p['name'] ?? id),
      engine: { runtime: 'dsh', model: 'claude-opus-4' },
      capabilities: { ...(nodeHello().agents[0] as any).capabilities, queue: { ...(nodeHello().agents[0] as any).capabilities.queue, supported: true, unifiedWakes: true } },
    }
    dev.agents = [...(dev.agents ?? []), botDecl]
    return { agent: botDecl }
  })
  dev.handlers.set('node.bot.delete', (p: any) => {
    dev.agents = (dev.agents ?? []).filter((a: any) => a.id !== p['agentId'])
    return { deleted: true }
  })
  dev.handlers.set('node.session.open', (p: any) => {
    opens.push(p)
    const meta = {
      id: String(p['sessionId'] ?? `ses_v4_${randomBytes(4).toString('hex')}`),
      agentId: String(p['agentId'] ?? 'claude'),
      title: String(p['title'] ?? ''),
      state: 'idle',
      startedBy: p['startedBy'] ?? 'you',
      writes: p['writes'] !== false,
      ...(p['cwd'] ? { cwd: p['cwd'] } : {}),
      ...(p['permissionMode'] ? { permissionMode: p['permissionMode'] } : {}),
      ...(p['worker'] ? { worker: p['worker'] } : {}),
    }
    sessions.set(meta.id, meta)
    return { session: meta }
  })
  dev.handlers.set('node.session.list', (p: any) => ({
    sessions: [...sessions.values()].filter((s) => s['agentId'] === p['agentId']),
  }))
  dev.handlers.set('node.session.send', (p: any) => {
    sends.push(p)
    return { sessionId: p['sessionId'], inputId: p['inputId'], landed: 'prompt', queued: false }
  })
  dev.handlers.set('node.session.stop', (p: any) => {
    const sid = String(p['sessionId'] ?? '')
    stops.push(sid)
    opts.onStop?.(sid)
    return { stopped: true, droppedInputs: 0 }
  })
  dev.handlers.set('node.session.archive', () => ({ archived: true }))
  const mockMtimeMs = Date.now()
  dev.handlers.set('node.file.stat', (p) => {
    const reqPath = String(p['path'] ?? '')
    const entry = opts.files?.[reqPath]
    if (!entry) throw new Error('ENOENT')
    return {
      path: reqPath,
      kind: 'file',
      size: Buffer.byteLength(entry.content, 'utf8'),
      mtimeMs: mockMtimeMs,
      mimeType: entry.mimeType ?? (reqPath.endsWith('.md') ? 'text/markdown' : 'text/plain'),
    }
  })
  dev.handlers.set('node.file.read', (p) => {
    const reqPath = String(p['path'] ?? '')
    const entry = opts.files?.[reqPath]
    if (!entry) throw new Error('ENOENT')
    return { path: reqPath, text: entry.content, bytes: Buffer.byteLength(entry.content, 'utf8'), truncated: false }
  })
  dev.handlers.set('node.file.read_chunk', (p) => {
    const reqPath = String(p['path'] ?? '')
    const entry = opts.files?.[reqPath]
    if (!entry) throw new Error('ENOENT')
    const buf = Buffer.from(entry.content, 'utf8')
    const offset = Number(p['offset'] ?? 0)
    const length = Number(p['length'] ?? buf.length)
    const slice = buf.subarray(offset, offset + length)
    return {
      path: reqPath,
      offset,
      bytesRead: slice.length,
      size: buf.length,
      mtimeMs: mockMtimeMs,
      eof: offset + slice.length >= buf.length,
      contentBase64: slice.toString('base64'),
    }
  })

  return { sends, opens, stops }
}

describe('Work-Order Collaboration v4 (P0 + P1 + P2) Backend Suite', () => {
  test('Feature flags toggle cleanly, 6 baseline metrics aggregate via /api/v1/collab/metrics, and duplicate pending card merge utility supports dry-run + live merge', async () => {
    const env = await makeEnv({ AA_DATA_DIR: join(tmpdir(), `aa-v4-flags-${randomBytes(3).toString('hex')}`) })
    try {
      // 1) All 15 collab flags enabled by default and individually toggleable
      const defaults = getCollabFlags()
      for (const [k, v] of Object.entries(defaults)) {
        assert.equal(v, true, `flag ${k} must default to true`)
      }
      setCollabFlagOverrides({ humanStopHardHalt: false, humanLease: false })
      assert.equal(isCollabFlagEnabled('humanStopHardHalt'), false)
      assert.equal(isCollabFlagEnabled('humanLease'), false)
      assert.equal(isCollabFlagEnabled('dedupKeyNormalization'), true)
      resetCollabFlagOverrides()
      assert.equal(isCollabFlagEnabled('humanStopHardHalt'), true)

      // 2) Record all 6 baseline metrics and verify /api/v1/collab/metrics summary
      const now = Date.now()
      await recordCollabMetric(env.db, { metric: 'duplicate_card_attempt', projectId: 'prj_m1', at: now })
      await recordCollabMetric(env.db, { metric: 'unfulfilled_execute_ticket', projectId: 'prj_m1', at: now })
      await recordCollabMetric(env.db, { metric: 'progress_placeholder_reply', projectId: 'prj_m1', at: now })
      await recordCollabMetric(env.db, { metric: 'post_human_stop_redispatch_blocked', projectId: 'prj_m1', at: now })
      await recordCollabMetric(env.db, { metric: 'human_session_intrusion_blocked', projectId: 'prj_m1', at: now })
      await recordCollabMetric(env.db, { metric: 'deliverable_attachment_outcome', projectId: 'prj_m1', value: 1, at: now })
      await recordCollabMetric(env.db, { metric: 'deliverable_attachment_outcome', projectId: 'prj_m1', value: 0, at: now })

      const metricsRes = await env.http('GET', '/api/v1/collab/metrics?hours=24&projectId=prj_m1')
      assert.equal(metricsRes.status, 200, JSON.stringify(metricsRes.body))
      assert.equal(metricsRes.body.flags.humanStopHardHalt, true)
      assert.equal(metricsRes.body.summary.counts.duplicate_card_attempt, 1)
      assert.equal(metricsRes.body.summary.counts.unfulfilled_execute_ticket, 1)
      assert.equal(metricsRes.body.summary.counts.progress_placeholder_reply, 1)
      assert.equal(metricsRes.body.summary.counts.post_human_stop_redispatch_blocked, 1)
      assert.equal(metricsRes.body.summary.counts.human_session_intrusion_blocked, 1)
      assert.equal(metricsRes.body.summary.deliverableAttachmentRate.totalCards, 2)
      assert.equal(metricsRes.body.summary.deliverableAttachmentRate.cardsWithDeliverables, 1)
      assert.equal(metricsRes.body.summary.deliverableAttachmentRate.rate, 0.5)

      // 3) Duplicate pending acceptance card dry-run inspection + safe merge (preserving replies & files)
      const tk = await env.core.chief.tasks.create('agent:chief', { title: 'Dup Merge Task', goal: 'Test dedup' })
      await env.db.query(
        `INSERT INTO acceptances (id, task_id, card_kind, status, turn_state, title, summary, files, replies, created_at, updated_at)
         VALUES ('acc_dup_1', $1, 'acceptance', 'pending', 'needs_user', 'Card 1', 'Summary 1', $2::jsonb, $3::jsonb, $4, $4),
                ('acc_dup_2', $1, 'acceptance', 'pending', 'needs_user', 'Card 2', 'Summary 2', $5::jsonb, $6::jsonb, $7, $7)`,
        [
          tk.id,
          JSON.stringify([{ path: '/repo/a.md', title: 'A' }]),
          JSON.stringify([{ id: 'rep_1', by: 'user', text: 'first reply', createdAt: now - 1000 }]),
          now - 2000,
          JSON.stringify([{ path: '/repo/b.md', title: 'B' }]),
          JSON.stringify([{ id: 'rep_2', by: 'agent', text: 'second reply', createdAt: now - 500 }]),
          now - 1000,
        ],
      )

      const report = await inspectDuplicatePendingAcceptances(env.db)
      assert.equal(report.totalGroups, 1)
      assert.equal(report.totalDuplicateCards, 1)
      assert.equal(report.groups[0]!.winnerId, 'acc_dup_2')

      // Dry-run must NOT mutate DB
      const dryRes = await mergeDuplicatePendingAcceptances(env.db, { dryRun: true, now })
      assert.equal(dryRes.dryRun, true)
      assert.equal(dryRes.mergedGroups, 0)
      assert.equal((await env.db.query(`SELECT id FROM acceptances WHERE task_id=$1 AND status='pending'`, [tk.id])).rowCount, 2)

      // Live merge consolidates files & replies into winner and closes loser cleanly
      const liveRes = await mergeDuplicatePendingAcceptances(env.db, { dryRun: false, now })
      assert.equal(liveRes.dryRun, false)
      assert.equal(liveRes.mergedGroups, 1)
      assert.deepEqual(liveRes.closedCardIds, ['acc_dup_1'])
      const winner = (await env.db.query<{ files: any[]; replies: any[] }>(`SELECT files, replies FROM acceptances WHERE id='acc_dup_2'`)).rows[0]!
      assert.equal(winner.files.length, 2)
      assert.equal(winner.replies.length, 2)
    } finally {
      resetCollabFlagOverrides()
      await env.close()
    }
  })

  test('P0: extraDocPaths short-circuit fix, byCwd user-session protection, Human-Stop Hard Halt (B2) & unlock, and drafting sweep + 90s fallback + user lock', async () => {
    let clock = Date.parse('2026-12-10T10:00:00Z')
    const env = await makeEnv(
      { AA_DATA_DIR: join(tmpdir(), `aa-v4-p0-${randomBytes(3).toString('hex')}`), AA_EXTRACT_ENABLED: 'false' },
      { chiefNow: () => clock, docNow: () => clock },
    )
    const pair = await env.pairDevice('v4-p0-dev')
    const dev = new TestDevice(env, pair.token, 'v4-p0-dev')
    dev.agents = [superDecl('chief', 'Anywhere'), cliDecl('claude', 'Claude CLI')]
    const hooks = wireDevice(dev, {
      nextBotId: () => 'bot_p0_alpha',
      files: {
        '/repo/p0/docs/benchmark.md': { content: '# Benchmark\nP99=12ms', mimeType: 'text/markdown' },
        '/repo/p0/tmp/scratch.txt': { content: 'temp notes', mimeType: 'text/plain' },
      },
    })

    try {
      await dev.connect()
      await waitFor(() => env.hub.isOnline(pair.deviceId))
      await env.db.query(
        `INSERT INTO device_agent_tier (device_id, tier, updated_at, updated_by) VALUES ($1, 'act', $2, 'test')
         ON CONFLICT (device_id) DO UPDATE SET tier = 'act'`,
        [pair.deviceId, clock],
      )

      const prj = (await env.http('POST', '/api/v1/projects', {
        body: { name: 'P0Alpha', slug: 'p0-alpha', deviceId: pair.deviceId, rootPath: '/repo/p0' },
      })).body.project
      const botRes = await env.http('POST', `/api/v1/projects/${prj.id}/bot`, { body: { enabled: true, doc_mode: 'create_template' } })
      const botAgentId = botRes.body.project.botAgentId as string
      const botSessionId = botRes.body.project.botSessionId as string
      const botTok = (await env.http('POST', '/api/v1/chief/project-bot', { body: { agentId: botAgentId, projectId: prj.id } })).body.token as string

      // 1) B1: byCwd MUST exclude `started_by = 'you'`
      await dev.upsertSession('ses_human_owned', {
        agentId: 'claude',
        title: 'My manual coding session',
        cwd: '/repo/p0',
        state: 'idle',
        startedBy: 'you',
        writes: true,
      })
      await env.db.query(`UPDATE sessions SET project_id=$1 WHERE id='ses_human_owned'`, [prj.id])

      const sendAuto = await mcpCall(env, botTok, 'agent_send', {
        agent: 'claude',
        cwd: '/repo/p0',
        message: '检查一下配置解析逻辑',
        permission: 'read',
        writes: false,
        request_id: 'req-b1-1',
      })
      assert.equal(sendAuto.ok, true, JSON.stringify(sendAuto))
      assert.notEqual(sendAuto.session_id, 'ses_human_owned', 'Bot auto-reuse byCwd must NEVER intrude into started_by=you session')
      assert.equal(sendAuto.new_session, true)
      // Complete sendAuto's dispatch receipt so step 2 isolates pure `extraDocPaths` short-circuit behavior
      await env.db.query(`UPDATE agent_dispatch_receipts SET completed_at = $1 WHERE request_id = 'req-b1-1'`, [clock])

      // 2) P0 A1 extraDocPaths short-circuit fix: replying to waiting_agent card with SAME todo + progress-only text MUST be blocked!
      const tdRes = await mcpCall(env, botTok, 'todo_add', { text: '修复缓存雪崩问题', request_id: 'req-td-p0-1' })
      const todoId = tdRes.todo_id as string
      const card1 = await mcpCall(env, botTok, 'review_request', {
        title: '缓存雪崩修复方案',
        result: '已完成首版修复方案并跑通单测。',
        todo: todoId,
        request_id: 'req-rev-p0-1',
      })
      assert.equal(card1.ok, true, JSON.stringify(card1))
      const accId = card1.acceptance_id as string
      await env.http('POST', `/api/v1/acceptances/${accId}/decide`, { body: { action: 'reply', note: '请加一份压测对比' } })

      // Pass the SAME `todo` (which used to inject extraDocPaths and short-circuit hasNewDeliverables=true!) + progress-only reply:
      assert.equal(classifyProgressOnlyCardReply('收到，已安排执行会话开始补跑压测，完成后更新。').isProgressOnly, true)
      const shortCircuitAttempt = await mcpCall(env, botTok, 'review_request', {
        card: accId,
        todo: todoId,
        reply: '收到，已安排执行会话开始补跑压测，完成后更新。',
      })
      assert.equal(shortCircuitAttempt.ok, false, `extraDocPaths must NOT short-circuit progress-only guard: ${JSON.stringify(shortCircuitAttempt)}`)
      assert.equal(shortCircuitAttempt.code, 'E_CONFLICT')
      assert.equal(shortCircuitAttempt.details?.reason, 'progress_only_reply_blocked')

      // 3) P0 B2 Human-Stop Hard Halt: launch todo -> human stops session -> E_HUMAN_STOPPED blocks re-dispatch on session/task/todo until user_initiated unlock!
      const td2Res = await mcpCall(env, botTok, 'todo_add', { text: '压测连接池上限', request_id: 'req-td-p0-2' })
      const todo2Id = td2Res.todo_id as string
      const launch2 = await mcpCall(env, botTok, 'agent_send', {
        todo_id: todo2Id,
        agent: 'claude',
        message: '执行连接池压测',
        request_id: 'req-launch-stop-1',
      })
      assert.equal(launch2.ok, true, JSON.stringify(launch2))
      const execSid = launch2.session_id as string
      const execTaskId = launch2.task_id as string
      const send2 = hooks.sends.find((s) => s.sessionId === execSid)!

      // Human clicks Stop via HTTP API -> stamps humanStopped + pausedTaskIds + tasks.state = 'paused_by_human'
      clock += 5_000
      const stopRes = await env.http('POST', `/api/v1/sessions/${execSid}/stop`, { body: { dropQueue: true } })
      assert.equal(stopRes.status, 200, JSON.stringify(stopRes.body))
      assert.equal(stopRes.body.humanStopped, true)
      assert.ok(stopRes.body.pausedTaskIds.includes(execTaskId), JSON.stringify(stopRes.body))

      const pausedTask = await env.core.chief.tasks.get(execTaskId)
      assert.equal(pausedTask?.state, 'paused_by_human')
      assert.ok(pausedTask?.humanStoppedAt)

      // Turn ends with aborted (CLI stop / Ctrl+C) -> wake carries [人工手动终止 · 严禁自动重派] and NO [收口提醒]
      await dev.append(execSid, [
        ev(execSid, 'user_message', 1, { input: send2.text, inputId: send2.inputId, evidence: 'acknowledged' }),
        ev(execSid, 'turn_started', 2),
        ev(execSid, 'text_delta', 3, { text: '正在初始化压测...', messageId: 'm_stop' }),
        ev(execSid, 'turn_ended', 4, { outcome: { kind: 'aborted' } }),
      ])
      await env.core.chief.idle()

      const stopWake = (await env.db.query<{ text: string; payload: Record<string, any> }>(
        `SELECT text, payload FROM chief_wakes WHERE target_agent_id = $1 AND kind = 'turn_done' ORDER BY id DESC LIMIT 1`,
        [botAgentId],
      )).rows[0]
      assert.ok(stopWake, 'human-stopped turn must notify Bot with hard-halt wording')
      assert.ok(stopWake.text.includes('[人工手动终止 · 严禁自动重派]'), stopWake.text)
      assert.ok(!stopWake.text.includes('[收口提醒]'), 'human-stopped wake must NOT append [收口提醒]')

      // Autonomous Bot tries to re-dispatch to SAME session -> E_HUMAN_STOPPED!
      const retrySameSess = await mcpCall(env, botTok, 'agent_send', {
        session: execSid,
        message: '继续刚才的压测',
        request_id: 'req-halt-1',
      })
      assert.equal(retrySameSess.ok, false)
      assert.equal(retrySameSess.code, 'E_HUMAN_STOPPED')

      // Autonomous Bot tries to bypass by opening a NEW session for the SAME task -> E_HUMAN_STOPPED!
      const retryNewSessTask = await mcpCall(env, botTok, 'agent_send', {
        session: 'new',
        agent: 'claude',
        task: execTaskId,
        message: '换个新会话继续压测',
        request_id: 'req-halt-2',
      })
      assert.equal(retryNewSessTask.ok, false)
      assert.equal(retryNewSessTask.code, 'E_HUMAN_STOPPED')

      // Autonomous Bot tries to bypass via todo_launch on the SAME todo -> E_HUMAN_STOPPED!
      const retryTodo = await mcpCall(env, botTok, 'agent_send', {
        todo_id: todo2Id,
        agent: 'claude',
        mode: 'new',
        message: '重跑该待办',
        request_id: 'req-halt-3',
      })
      assert.equal(retryTodo.ok, false)
      assert.equal(retryTodo.code, 'E_HUMAN_STOPPED')

      // Human sends a NEW explicit user_initiated message to Project Bot -> unlocks Hard Halt!
      clock += 20_000
      const humanUnlock = await env.http('POST', `/api/v1/sessions/${botSessionId}/messages`, {
        body: { text: '好的，现在把并发降到 20 后重新跑一次连接池压测' },
      })
      assert.equal(humanUnlock.status, 202)
      const unlockedRetry = await mcpCall(env, botTok, 'agent_send', {
        session: execSid,
        task: execTaskId,
        message: '按用户新指令：并发 20 重新运行连接池压测',
        request_id: 'req-halt-unlocked',
      })
      assert.equal(unlockedRetry.ok, true, JSON.stringify(unlockedRetry))

      // 4) P0 A3: sweepAcceptances creates `drafting` (hidden from inbox), 90s fallback attaches ONLY explicit declared deliverables, and user reply locks body!
      const draftTask = await env.core.chief.tasks.create(`agent:${botAgentId}`, {
        title: '基准报告生成',
        goal: '输出基准报告',
        agentId: 'claude',
        deviceId: pair.deviceId,
        origin: 'bot',
        ownerAgentId: botAgentId,
        projectId: prj.id,
        intent: 'execute',
      })
      await dev.upsertSession('ses_draft_exec', {
        agentId: 'claude',
        title: '基准报告执行会话',
        cwd: '/repo/p0',
        state: 'idle',
        startedBy: 'chief',
        writes: true,
      })
      await env.db.query(`UPDATE sessions SET project_id=$1, task_id=$2 WHERE id='ses_draft_exec'`, [prj.id, draftTask.id])
      await env.core.chief.tasks.bindSession(draftTask.id, 'ses_draft_exec')
      await env.db.query(`UPDATE tasks SET state='review', result='基准压测完成，已写入 docs/benchmark.md' WHERE id=$1`, [draftTask.id])
      await env.db.query(
        `INSERT INTO proposals (id, task_id, status, title, goal, done_when, risk, target, acceptance_mode, content_hash, created_at, updated_at)
         VALUES ('prop_draft_1', $1, 'dispatched', '基准报告生成', '输出基准报告', '["给出基准报告"]'::jsonb, 'low', $2::jsonb, 'user', 'hash_draft_1', $3, $3)`,
        [draftTask.id, JSON.stringify({ projectId: prj.id, botAgentId }), clock],
      )
      // Seed completed dispatch receipt with BOTH declared deliverables and unrequested scratch candidate
      await env.db.query(
        `INSERT INTO agent_dispatch_receipts (actor, request_id, session_id, input_id, reply_to, project_id, agent_id, device_id, task_id, intent_id, deliverables_json, created_at, completed_at)
         VALUES ($1, 'req_draft_1', 'ses_draft_exec', '00000000-0000-4000-8000-000000000001', 'bot', $2, 'claude', $3, $4, 0, $5::jsonb, $6, $6)`,
        [
          `agent:${botAgentId}`,
          prj.id,
          pair.deviceId,
          draftTask.id,
          JSON.stringify({
            declared: ['/repo/p0/docs/benchmark.md'],
            otherCandidates: ['/repo/p0/tmp/scratch.txt'],
          }),
          clock,
        ],
      )

      const swept = await sweepAcceptances({ db: env.db, hub: env.hub, tasks: env.core.chief.tasks }, clock)
      assert.equal(swept, 1)

      // Hidden from default `/api/v1/acceptances`, visible in `?includeDrafting=true` and `inbox.draftingAcceptances`
      const listDefault = await env.http('GET', '/api/v1/acceptances')
      assert.equal((listDefault.body.acceptances as any[]).some((a) => a.taskId === draftTask.id), false)
      const listWithDraft = await env.http('GET', '/api/v1/acceptances?includeDrafting=true')
      const draftCard = (listWithDraft.body.acceptances as any[]).find((a) => a.taskId === draftTask.id)
      assert.ok(draftCard)
      assert.equal(draftCard.turnState, 'drafting')

      // Advance 95s -> promoteTimedOutDraftAcceptances promotes to `needs_user`, attaching ONLY `declared` (NEVER `scratch.txt`)!
      clock += 95_000
      const promotedN = await promoteTimedOutDraftAcceptances(env.db, {}, clock)
      assert.equal(promotedN, 1)
      const promotedRes = await env.http('GET', `/api/v1/acceptances/${draftCard.id}`)
      assert.equal(promotedRes.body.acceptance.turnState, 'needs_user')
      assert.deepEqual(
        (promotedRes.body.acceptance.files as any[]).map((f) => f.path),
        ['/repo/p0/docs/benchmark.md'],
        '90s fallback MUST attach only explicit declared deliverables, never blind candidates',
      )

      // User interacts -> locks card body (`userLockedAt`); subsequent Bot review_request must NOT overwrite title/summary!
      const userTouch = await env.http('POST', `/api/v1/acceptances/${draftCard.id}/decide`, {
        body: { action: 'reply', note: '先保留这个标题，把数字核实一下' },
      })
      assert.equal(userTouch.status, 200)
      assert.ok(userTouch.body.acceptance.userLockedAt, 'user interaction must set userLockedAt')
      const origTitle = userTouch.body.acceptance.title as string
      const origSummary = userTouch.body.acceptance.summary as string

      const botLateUpdate = await mcpCall(env, botTok, 'review_request', {
        card: draftCard.id,
        title: '管家试图事后覆盖的标题',
        result: '管家试图事后覆盖的正文',
        reply: '已核实 P99=12ms 准确无误，见最新回复。',
      })
      assert.equal(botLateUpdate.ok, true, JSON.stringify(botLateUpdate))
      assert.equal(botLateUpdate.acceptance.title, origTitle, 'locked title must NOT be overwritten after user interaction')
      assert.equal(botLateUpdate.acceptance.summary, origSummary, 'locked summary must NOT be overwritten after user interaction')
      assert.ok(botLateUpdate.acceptance.replies.some((r: any) => r.text.includes('P99=12ms')))
    } finally {
      dev.close()
      await env.close()
    }
  })

  test('P0/P1: todoLaunch idle auto-attach & task_id inheritance, user_turn_report 3m debounce + 15m cap, Human Lease (B3) + wait queue + implicit handback, safe cancel & card reopen, and two-level rework liveness', async () => {
    let clock = Date.parse('2026-12-10T11:00:00Z')
    const env = await makeEnv(
      { AA_DATA_DIR: join(tmpdir(), `aa-v4-p1-${randomBytes(3).toString('hex')}`), AA_EXTRACT_ENABLED: 'false' },
      { chiefNow: () => clock, docNow: () => clock },
    )
    const pair = await env.pairDevice('v4-p1-dev')
    const dev = new TestDevice(env, pair.token, 'v4-p1-dev')
    dev.agents = [superDecl('chief', 'Anywhere'), cliDecl('claude', 'Claude CLI')]
    const hooks = wireDevice(dev, { nextBotId: () => 'bot_p1_beta' })

    try {
      await dev.connect()
      await waitFor(() => env.hub.isOnline(pair.deviceId))
      await env.db.query(
        `INSERT INTO device_agent_tier (device_id, tier, updated_at, updated_by) VALUES ($1, 'act', $2, 'test')
         ON CONFLICT (device_id) DO UPDATE SET tier = 'act'`,
        [pair.deviceId, clock],
      )

      // 1) Project CRUD with `codeWritePolicy` (default `project_code`, opt-in tightening to `repo_markdown` / `vault_only`)
      const prjCreate = await env.http('POST', '/api/v1/projects', {
        body: { name: 'P1Beta', slug: 'p1-beta', deviceId: pair.deviceId, rootPath: '/repo/p1' },
      })
      assert.equal(prjCreate.status, 201)
      const prj = prjCreate.body.project
      assert.equal(prj.codeWritePolicy, 'project_code', 'codeWritePolicy must default to project_code')

      const prjPatchVault = await env.http('PATCH', `/api/v1/projects/${prj.id}`, {
        body: { code_write_policy: 'vault_only' },
      })
      assert.equal(prjPatchVault.status, 200, JSON.stringify(prjPatchVault.body))
      assert.equal(prjPatchVault.body.project.codeWritePolicy, 'vault_only')

      const prjPatch = await env.http('PATCH', `/api/v1/projects/${prj.id}`, {
        body: { code_write_policy: 'repo_markdown' },
      })
      assert.equal(prjPatch.status, 200, JSON.stringify(prjPatch.body))
      assert.equal(prjPatch.body.project.codeWritePolicy, 'repo_markdown')

      const botRes = await env.http('POST', `/api/v1/projects/${prj.id}/bot`, { body: { enabled: true, doc_mode: 'create_template' } })
      const botAgentId = botRes.body.project.botAgentId as string
      const botSessionId = botRes.body.project.botSessionId as string
      const botTok = (await env.http('POST', '/api/v1/chief/project-bot', { body: { agentId: botAgentId, projectId: prj.id } })).body.token as string
      const chiefTokP1 = await pairAgentToken(env, 'chief-p1')
      const pbListRes = await env.http('GET', '/api/v1/chief/project-bots', { token: chiefTokP1 })
      assert.equal(pbListRes.status, 200, JSON.stringify(pbListRes.body))
      const pbEntry = (pbListRes.body.projectBots as any[]).find((b) => b.projectId === prj.id)
      assert.equal(pbEntry?.codeWritePolicy, 'repo_markdown', 'GET /api/v1/chief/project-bots must return codeWritePolicy')

      // 2) todoLaunchCall: idle default attach + rework task_id inheritance
      const tdRes = await mcpCall(env, botTok, 'todo_add', { text: '实现增量同步队列', request_id: 'req-p1-td-1' })
      const todoId = tdRes.todo_id as string
      const launch1 = await mcpCall(env, botTok, 'agent_send', {
        todo_id: todoId,
        agent: 'claude',
        message: '初版实现增量同步队列',
        request_id: 'req-p1-l1',
      })
      assert.equal(launch1.ok, true, JSON.stringify(launch1))
      const firstSid = launch1.session_id as string
      const firstTaskId = launch1.task_id as string
      const send1 = hooks.sends.find((s) => s.sessionId === firstSid)!

      // Complete turn 0 so firstSid is truly idle (receipt completed)
      clock += 20_000
      await dev.append(firstSid, [
        ev(firstSid, 'user_message', 1, { input: send1.text, inputId: send1.inputId, evidence: 'acknowledged' }),
        ev(firstSid, 'turn_started', 2),
        ev(firstSid, 'tool_call_started', 3, { callId: 'tc1', tool: 'write_file', toolKind: 'edit' }),
        ev(firstSid, 'tool_call_ended', 4, { callId: 'tc1', result: 'ok', diff: [{ path: '/repo/p1/src/queue.ts', oldText: null, newText: 'export const queue = []\n' }] }),
        ev(firstSid, 'text_delta', 5, { text: '初版完成，修改了 src/queue.ts。', messageId: 'm1' }),
        ev(firstSid, 'turn_ended', 6, { outcome: { kind: 'completed' } }),
      ])
      await env.core.chief.idle()

      // Calling todo_launch again without `mode` -> defaults to `attach` on `firstSid` and reuses `firstTaskId`!
      const launch2 = await mcpCall(env, botTok, 'agent_send', {
        todo_id: todoId,
        agent: 'claude',
        message: '返工：补充重试退避逻辑',
        request_id: 'req-p1-l2',
      })
      assert.equal(launch2.ok, true, `idle bound session must auto-attach: ${JSON.stringify(launch2)}`)
      assert.equal(launch2.session_id, firstSid)
      assert.equal(launch2.task_id, firstTaskId)
      assert.equal(launch2.new_session, false)

      // Complete turn 1 and launch explicit `mode='new'` rework -> MUST inherit SAME `firstTaskId`!
      const send2 = hooks.sends.at(-1)!
      clock += 20_000
      await dev.append(firstSid, [
        ev(firstSid, 'user_message', 7, { input: send2.text, inputId: send2.inputId, evidence: 'acknowledged' }),
        ev(firstSid, 'turn_started', 8),
        ev(firstSid, 'text_delta', 9, { text: '已补重试退避。', messageId: 'm2' }),
        ev(firstSid, 'turn_ended', 10, { outcome: { kind: 'completed' } }),
      ])
      await env.core.chief.idle()

      const launch3Blocked = await mcpCall(env, botTok, 'agent_send', {
        todo_id: todoId,
        agent: 'claude',
        session: 'new',
        message: '新会话补充集成测试',
        request_id: 'req-p1-l3-blocked',
      })
      assert.equal(launch3Blocked.ok, false, JSON.stringify(launch3Blocked))
      assert.equal(launch3Blocked.code, 'E_WARM_SESSION_EXISTS', 'explicit session=new on idle same-task session without reason must trigger guardrail')

      const launch3 = await mcpCall(env, botTok, 'agent_send', {
        todo_id: todoId,
        agent: 'claude',
        session: 'new',
        new_session_reason: '独立干净会话补充集成测试',
        message: '新会话补充集成测试',
        request_id: 'req-p1-l3',
      })
      assert.equal(launch3.ok, true, JSON.stringify(launch3))
      assert.notEqual(launch3.session_id, firstSid)
      assert.equal(launch3.task_id, firstTaskId, 'new rework session must inherit the SAME task_id')

      // 3) Human Lease (B3) + Debounced user_turn_report (B4) + Implicit Handback
      // Observer mode MUST NOT lock
      const obsRes = await env.http('POST', `/api/v1/sessions/${firstSid}/human-lease`, { body: { action: 'observe' } })
      assert.equal(obsRes.status, 200)
      const leaseObs = await env.http('GET', `/api/v1/sessions/${firstSid}/human-lease`)
      assert.equal(leaseObs.body.active, false)
      assert.equal(leaseObs.body.mode, 'observer')

      // User sends message directly in `firstSid` -> acquires 5-min sliding lease!
      clock += 5_000
      const uMsg1 = await env.http('POST', `/api/v1/sessions/${firstSid}/messages`, {
        body: { text: '帮我加一条边界日志' },
      })
      assert.equal(uMsg1.status, 202)
      const leaseActive = await env.http('GET', `/api/v1/sessions/${firstSid}/human-lease`)
      assert.equal(leaseActive.body.active, true)
      assert.equal(leaseActive.body.mode, 'active')
      assert.ok(leaseActive.body.humanLeaseUntil > clock)

      // Mobile background degrade shrinks lease to <= 90s
      const degRes = await env.http('POST', `/api/v1/sessions/${firstSid}/human-lease`, { body: { action: 'degrade' } })
      assert.equal(degRes.status, 200)
      assert.ok(degRes.body.session.humanLeaseUntil <= clock + 95_000)

      // Autonomous Bot write dispatch colliding with active lease -> queued in `waiting_human_lease` + throws `E_SESSION_HUMAN_ACTIVE`!
      const collision = await mcpCall(env, botTok, 'agent_send', {
        session: firstSid,
        message: 'Bot 自主写入尝试',
        request_id: 'req-lease-collide-1',
      })
      assert.equal(collision.ok, false)
      assert.equal(collision.code, 'E_SESSION_HUMAN_ACTIVE')
      assert.equal(collision.details?.reason, 'waiting_human_lease')
      assert.ok(collision.details?.wait_queue_id)

      const leaseWithQueue = await env.http('GET', `/api/v1/sessions/${firstSid}/human-lease`)
      assert.equal(leaseWithQueue.body.waitingTasks.length, 1)

      // Two consecutive user turns in `firstSid` coalesce into ONE 3-minute debounced `user_turn_report` wake!
      const uSend1 = hooks.sends.at(-1)!
      await dev.append(firstSid, [
        ev(firstSid, 'user_message', 11, { input: uSend1.text, inputId: uSend1.inputId, evidence: 'acknowledged', origin: { kind: 'user' } }),
        ev(firstSid, 'turn_started', 12),
        ev(firstSid, 'text_delta', 13, { text: '已加上边界日志。', messageId: 'm_u1' }),
        ev(firstSid, 'turn_ended', 14, { outcome: { kind: 'completed' } }),
      ])
      await env.core.chief.idle()

      clock += 30_000
      const uMsg2 = await env.http('POST', `/api/v1/sessions/${firstSid}/messages`, {
        body: { text: '顺便再补个耗时统计' },
      })
      assert.equal(uMsg2.status, 202)
      const uSend2 = hooks.sends.at(-1)!
      await dev.append(firstSid, [
        ev(firstSid, 'user_message', 15, { input: uSend2.text, inputId: uSend2.inputId, evidence: 'acknowledged', origin: { kind: 'user' } }),
        ev(firstSid, 'turn_started', 16),
        ev(firstSid, 'text_delta', 17, { text: '已补充耗时统计。', messageId: 'm_u2' }),
        ev(firstSid, 'turn_ended', 18, { outcome: { kind: 'completed' } }),
      ])
      await env.core.chief.idle()

      const debouncedRows = (await env.db.query<{ id: number; available_at: number; payload: Record<string, any> }>(
        `SELECT id, available_at, payload FROM chief_wakes WHERE kind='user_turn_report' AND target_agent_id=$1 AND status='pending'`,
        [botAgentId],
      )).rows
      assert.equal(debouncedRows.length, 1, 'consecutive user turns must coalesce into ONE debounced report wake')
      assert.equal(debouncedRows[0]!.payload.turnCount, 2)
      assert.ok(debouncedRows[0]!.available_at >= clock + USER_TURN_REPORT_DEBOUNCE_MS - 1_000)
      assert.ok(debouncedRows[0]!.available_at <= clock + USER_TURN_REPORT_MAX_WAIT_MS)

      // Check handback-status on Project Bot session before returning
      const hbStatus = await env.http('GET', `/api/v1/sessions/${botSessionId}/handback-status`)
      assert.equal(hbStatus.status, 200)
      assert.ok((hbStatus.body.pendingSessions as any[]).some((s) => s.sessionId === firstSid && s.hasActiveLease === true))

      // User messages Project Bot with `keepHumanLease: true` -> lease stays active, AND pending debounced
      // `user_turn_report` is atomically consumed & injected into THAT SAME TURN with zero duplicate pending wake!
      const sendsBeforeKeep = hooks.sends.length
      const keepMsg = await env.http('POST', `/api/v1/sessions/${botSessionId}/messages`, {
        body: { text: '先只同步进度，我还占着会话', keepHumanLease: true },
      })
      assert.equal(keepMsg.status, 202)
      const leaseStillHeld = await env.http('GET', `/api/v1/sessions/${firstSid}/human-lease`)
      assert.equal(leaseStillHeld.body.active, true, 'keepHumanLease=true must preserve active human lease')
      const botDeliveredTurn = hooks.sends.slice(sendsBeforeKeep).find((s) => s.sessionId === botSessionId)
      assert.ok(botDeliveredTurn, 'Project Bot must receive the user message')
      assert.ok(
        String(botDeliveredTurn.text).includes('用户刚在执行会话中的直接对话同步')
          && String(botDeliveredTurn.text).includes('已加上边界日志')
          && String(botDeliveredTurn.text).includes('已补充耗时统计')
          && String(botDeliveredTurn.text).includes('先只同步进度，我还占着会话'),
        `debounced user_turn_report must be injected into the exact same turn prompt:\n${String(botDeliveredTurn.text)}`,
      )
      const pendingReportsAfterConsume = (await env.db.query<{ id: number }>(
        `SELECT id FROM chief_wakes WHERE kind='user_turn_report' AND target_agent_id=$1 AND status='pending'`,
        [botAgentId],
      )).rows
      assert.equal(pendingReportsAfterConsume.length, 0, 'consumed user_turn_report must leave ZERO duplicate pending wakes')

      // User messages Project Bot normally (`keepHumanLease` omitted/false) -> implicit handback releases lease AND drains queued Bot write dispatch!
      const sendsBeforeDrain = hooks.sends.length
      const handbackMsg = await env.http('POST', `/api/v1/sessions/${botSessionId}/messages`, {
        body: { text: '我改完了，剩下的交给管家继续' },
      })
      assert.equal(handbackMsg.status, 202)
      const leaseAfterHb = await env.http('GET', `/api/v1/sessions/${firstSid}/human-lease`)
      assert.equal(leaseAfterHb.body.active, false, 'implicit handback must release human lease')
      assert.equal(leaseAfterHb.body.waitingTasks.length, 0, 'implicit handback must drain waiting_human_lease queue')
      assert.ok(
        hooks.sends.slice(sendsBeforeDrain).some((s) => s.sessionId === firstSid && String(s.text).includes('Bot 自主写入尝试')),
        'queued waiting_human_lease task must be dispatched automatically upon handback',
      )

      // 3b) `user_initiated` bypasses soft human lease, whereas autonomous Bot write dispatch without explicit `session`
      //     colliding via router/task MUST queue (`waiting_human_lease`, never spawning a conflicting write session) and drain via ProactiveScheduler.tick() on lease expiry!
      // Archive `launch3` session so `firstSid` is the sole live session bound to `firstTaskId` for deterministic routing assertions.
      await env.db.query(`UPDATE sessions SET state = 'archived' WHERE id = $1`, [launch3.session_id])
      const acq2 = await env.http('POST', `/api/v1/sessions/${firstSid}/human-lease`, { body: { action: 'acquire', ttlMs: 60_000 } })
      assert.equal(acq2.status, 200)
      // Right after the human just messaged `botSessionId`, callerIsUserInitiated === true -> bypasses soft lease cleanly!
      const userBypass = await mcpCall(env, botTok, 'agent_send', {
        agent: 'claude',
        task: firstTaskId,
        cwd: '/repo/p1',
        message: '用户显式指令触发的续派',
        request_id: 'req-lease-user-bypass-1',
      })
      assert.equal(userBypass.ok, true, `user_initiated dispatch must bypass soft lease: ${JSON.stringify(userBypass)}`)
      assert.equal(userBypass.session_id, firstSid)
      assert.equal(userBypass.new_session, false)

      // Now simulate an autonomous wake turn on `botAgentId` (`claimed_at > last_human_turn_at` -> callerIsUserInitiated === false)
      clock += 2_000
      await env.db.query(
        `INSERT INTO chief_wakes (kind, priority, dedupe_key, text, payload, status, target_agent_id, available_at, claimed_at, created_at)
         VALUES ('bot_notice', 50, 'auto-wake-lease-test', 'autonomous tick', '{}'::jsonb, 'acked', $1, $2, $2, $2)`,
        [botAgentId, clock],
      )
      const opensBeforeAutoCollide = hooks.opens.length
      const autoCollide = await mcpCall(env, botTok, 'agent_send', {
        agent: 'claude',
        task: firstTaskId,
        cwd: '/repo/p1',
        message: '无 session 参数的自主写任务',
        request_id: 'req-lease-auto-collide-1',
      })
      assert.equal(autoCollide.ok, false, `auto-routed write dispatch must not bypass human lease: ${JSON.stringify(autoCollide)}`)
      assert.equal(autoCollide.code, 'E_SESSION_HUMAN_ACTIVE')
      assert.equal(autoCollide.details?.session_id, firstSid)
      assert.equal(hooks.opens.length, opensBeforeAutoCollide, 'must NOT open a conflicting parallel write session')

      // Advance clock past the 60s lease TTL and run ProactiveScheduler.tick() -> automatically drains expired lease queue!
      const sendsBeforeExpiry = hooks.sends.length
      clock += 65_000
      await env.hub.proactive!.tick()
      const leaseAfterExpiry = await env.http('GET', `/api/v1/sessions/${firstSid}/human-lease`)
      assert.equal(leaseAfterExpiry.body.active, false)
      assert.equal(leaseAfterExpiry.body.waitingTasks.length, 0)
      assert.ok(
        hooks.sends.slice(sendsBeforeExpiry).some((s) => s.sessionId === firstSid && String(s.text).includes('无 session 参数的自主写任务')),
        'ProactiveScheduler.tick() must periodically drain queued tasks after lease TTL expires',
      )

      // 4) Two-level rework liveness + `/retry` + rejected card `/reopen`
      // Complete any in-flight receipt on firstSid/firstTaskId (e.g. launch3) before creating acceptance card
      await env.db.query(`UPDATE agent_dispatch_receipts SET completed_at = $1 WHERE completed_at IS NULL`, [clock])
      const livenessCard = await mcpCall(env, botTok, 'review_request', {
        title: '活性检测与重开验证',
        result: '初版完成。',
        session: firstSid,
        task: firstTaskId,
        todo: todoId,
        request_id: 'req-live-card-1',
      })
      assert.equal(livenessCard.ok, true, JSON.stringify(livenessCard))
      const liveCardId = livenessCard.acceptance_id as string

      await env.http('POST', `/api/v1/acceptances/${liveCardId}/decide`, {
        body: { action: 'reply', note: '请修改日志级别' },
      })
      // Advance 3 minutes with NO dispatch -> Level 1 `dispatch_error`!
      clock += 3 * 60_000
      await sweepStaleAcceptances({ db: env.db, notifications: env.hub.notifications }, clock)
      const afterL1 = await env.http('GET', `/api/v1/acceptances/${liveCardId}`)
      assert.equal(afterL1.body.acceptance.livenessState, 'dispatch_error')

      // Retry endpoint clears dispatch_error and re-enqueues wake
      const retryRes = await env.http('POST', `/api/v1/acceptances/${liveCardId}/retry`, { body: { note: '重试派发' } })
      assert.equal(retryRes.status, 200, JSON.stringify(retryRes.body))
      assert.equal(retryRes.body.acceptance.livenessState, 'ok')
      assert.equal(retryRes.body.wakeEnqueued, true)

      // Level 2 (5m silence during `reworking`): mark session running with stale last_at -> `stalled_silent`!
      await env.db.query(`UPDATE acceptances SET turn_state = 'reworking', rework_started_at = $2 WHERE id = $1`, [liveCardId, clock - 6 * 60_000])
      await env.db.query(`UPDATE sessions SET state = 'running', last_at = $2 WHERE id = $1`, [firstSid, clock - 6 * 60_000])
      await sweepStaleAcceptances({ db: env.db, notifications: env.hub.notifications }, clock)
      const afterL2 = await env.http('GET', `/api/v1/acceptances/${liveCardId}`)
      assert.equal(afterL2.body.acceptance.livenessState, 'stalled_silent')

      // Reject card -> Reopen card via `POST /api/v1/acceptances/:id/reopen`
      await env.http('POST', `/api/v1/acceptances/${liveCardId}/decide`, { body: { action: 'reject', reason: '误点放弃' } })
      const reopenRes = await env.http('POST', `/api/v1/acceptances/${liveCardId}/reopen`, { body: { note: '重新打开继续验收' } })
      assert.equal(reopenRes.status, 200, JSON.stringify(reopenRes.body))
      assert.equal(reopenRes.body.acceptance.status, 'pending')
      assert.equal(reopenRes.body.acceptance.turnState, 'needs_user')

      // 5) Safe ticket cancel (`cancel-preview` + `cancel`): stops sessions, closes cards, restores linked Vault todo to open (`- [ ]`), reports dirtyFiles!
      const preview = await env.http('GET', `/api/v1/tasks/${firstTaskId}/cancel-preview`)
      assert.equal(preview.status, 200, JSON.stringify(preview.body))
      assert.ok(preview.body.dirtyFiles.count >= 1, JSON.stringify(preview.body))
      assert.ok(preview.body.dirtyFiles.files.includes('/repo/p1/src/queue.ts'))

      const cancelled = await env.http('POST', `/api/v1/tasks/${firstTaskId}/cancel`, {
        body: { reason: '暂时搁置该方案', cancelTodos: false },
      })
      assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body))
      assert.equal(cancelled.body.task.state, 'cancelled')
      assert.ok(cancelled.body.closedAcceptances.includes(liveCardId))
      assert.ok(cancelled.body.dirtyFiles.count >= 1)
      // Verify linked Vault todo was restored to open (unchecked)
      const projDoc = await getDoc(env.db, `projects/${prj.slug}/index`)
      assert.ok(projDoc)
      const parsedTodo = parseTodos(projDoc.path, projDoc.body).find((t) => t.id === todoId)
      assert.ok(parsedTodo && parsedTodo.done === false && (parsedTodo.state === undefined || parsedTodo.state === 'open'), `expected todo restored to open, got ${JSON.stringify(parsedTodo)}`)
    } finally {
      dev.close()
      await env.close()
    }
  })

  test('P1/P2: project_dispatch intent two-hop fulfillment guard & B4 duplicate execute-ticket merge, 3,000-char receipts, soft empty-deliverable nudge, auto Hub snapshot, diffSnapshot & sync-doc', async () => {
    let clock = Date.parse('2026-12-10T12:00:00Z')
    const env = await makeEnv(
      { AA_DATA_DIR: join(tmpdir(), `aa-v4-p2-${randomBytes(3).toString('hex')}`), AA_EXTRACT_ENABLED: 'false' },
      { chiefNow: () => clock, docNow: () => clock },
    )
    const pair = await env.pairDevice('v4-p2-dev')
    const dev = new TestDevice(env, pair.token, 'v4-p2-dev')
    dev.agents = [superDecl('chief', 'Anywhere'), cliDecl('claude', 'Claude CLI')]
    const REPORT_MD = '# 架构评估报告\n\n## 结论\n推荐方案 B，吞吐提升 2.4x，零破坏性变更。\n'
    const hooks = wireDevice(dev, {
      nextBotId: () => 'bot_p2_gamma',
      files: {
        '/repo/p2/docs/arch-eval.md': { content: REPORT_MD, mimeType: 'text/markdown' },
      },
    })

    try {
      await dev.connect()
      await waitFor(() => env.hub.isOnline(pair.deviceId))
      await dev.upsertSession('ses_chief_p2', { agentId: 'chief', title: 'Anywhere', state: 'idle', startedBy: 'you' })
      await env.db.query(
        `INSERT INTO device_agent_tier (device_id, tier, updated_at, updated_by) VALUES ($1, 'act', $2, 'test')
         ON CONFLICT (device_id) DO UPDATE SET tier = 'act'`,
        [pair.deviceId, clock],
      )

      const prj = (await env.http('POST', '/api/v1/projects', {
        body: { name: 'P2Gamma', slug: 'p2-gamma', deviceId: pair.deviceId, rootPath: '/repo/p2' },
      })).body.project
      const botRes = await env.http('POST', `/api/v1/projects/${prj.id}/bot`, { body: { enabled: true, doc_mode: 'create_template' } })
      const botAgentId = botRes.body.project.botAgentId as string
      const botSessionId = botRes.body.project.botSessionId as string
      const botTok = (await env.http('POST', '/api/v1/chief/project-bot', { body: { agentId: botAgentId, projectId: prj.id } })).body.token as string
      const chiefTok = await pairAgentToken(env, 'chief-p2')

      // 1) P1 `project_dispatch(intent='execute')`: creates execute ticket with parent/origin metadata + B4 duplicate merge + two-hop fulfillment nudge (at most 1!)
      const parentTk = await env.core.chief.tasks.create('agent:chief', { title: '季度架构升级父工单', goal: '升级核心架构', origin: 'chief' })
      const pd1 = await mcpCall(env, chiefTok, 'project_dispatch', {
        project: prj.id,
        goal: '完成数据库分片架构评估与压测对比',
        done_when: ['输出架构评估报告'],
        intent: 'execute',
        parent_task: parentTk.id,
        request_id: 'req-pd-exec-1',
      })
      assert.equal(pd1.ok, true, JSON.stringify(pd1))
      assert.equal(pd1.intent, 'execute')
      assert.ok(pd1.task_id)
      const pdTaskId = pd1.task_id as string

      // Verify GET /api/v1/tasks filters by parentTaskId & projectId
      const subTasksRes = await env.http('GET', `/api/v1/tasks?parentTaskId=${parentTk.id}&projectId=${prj.id}`)
      assert.equal(subTasksRes.status, 200)
      assert.ok((subTasksRes.body.tasks as any[]).some((t) => t.id === pdTaskId && t.parentTaskId === parentTk.id && t.intent === 'execute'))

      // B4 duplicate execute-ticket check: similar goal merges into existing ticket with incremental note!
      const pdDup = await mcpCall(env, chiefTok, 'project_dispatch', {
        project: prj.id,
        goal: '完成数据库分片架构评估与压测对比，补充多活容灾成本分析',
        intent: 'execute',
        request_id: 'req-pd-exec-dup',
      })
      assert.equal(pdDup.ok, true, JSON.stringify(pdDup))
      assert.equal(pdDup.duplicate_ticket_merged, true)
      assert.equal(pdDup.task_id, pdTaskId)
      assert.match(String(pdDup.merge_notice ?? ''), /已关联到进行中工单/)

      // Simulate Project Bot replying ONLY text (zero child dispatch / proposal / card) -> fires EXACTLY ONE fulfillment nudge wake + records `unfulfilled_execute_ticket`!
      const pd1Send = hooks.sends.find((s) => s.sessionId === botSessionId && s.inputId === pd1.input_id)!
      await dev.append(botSessionId, [
        ev(botSessionId, 'user_message', 1, { input: pd1Send.text, inputId: pd1Send.inputId, evidence: 'acknowledged' }),
        ev(botSessionId, 'turn_started', 2),
        ev(botSessionId, 'text_delta', 3, { text: '收到，我会尽快安排架构评估。', messageId: 'm_pd1' }),
        ev(botSessionId, 'turn_ended', 4, { outcome: { kind: 'completed' } }),
      ])
      await env.core.chief.idle()

      const nudgeWakes = (await env.db.query<{ text: string; payload: Record<string, any> }>(
        `SELECT text, payload FROM chief_wakes WHERE target_agent_id = $1 AND payload->>'source' = 'intent_fulfillment_guard'`,
        [botAgentId],
      )).rows
      assert.equal(nudgeWakes.length, 1, 'two-hop fulfillment guard must fire exactly 1 corrective nudge')
      assert.match(nudgeWakes[0]!.text, /执行意图履约纠正/)

      // `intent: 'query'` does NOT create an execute ticket and does NOT trigger fulfillment nudge
      const pdQuery = await mcpCall(env, chiefTok, 'project_dispatch', {
        project: prj.id,
        goal: '查询一下当前线上连接数',
        intent: 'query',
        request_id: 'req-pd-query-1',
      })
      assert.equal(pdQuery.ok, true, JSON.stringify(pdQuery))
      assert.equal(pdQuery.intent, 'query')
      assert.equal(pdQuery.task_id, undefined)

      // 2) P2: 3,000-char conclusion-preserving receipt + two-column deliverable candidates
      const hugeBody = [
        '开篇背景说明。',
        '中间过程日志：' + 'step-log-line '.repeat(350),
        '## 最终结论\n推荐方案 B，吞吐提升 2.4x。\n\n## 交付物\n- `docs/arch-eval.md` — 架构评估报告',
      ].join('\n\n')
      const bounded = boundReceiptReplySummary(hugeBody)
      assert.ok(bounded.length <= 3_000)
      assert.ok(bounded.length > 1_000, 'receipt summary cap must be raised from 1,000 to 3,000 chars')
      assert.ok(bounded.includes('推荐方案 B'), 'conclusion section must be preserved')

      const replyWithManifest = '分析完成。\n\n## 交付物\n- `docs/arch-eval.md` — 架构评估报告'
      const declaredDelivs = extractDeclaredDeliverablesFromReply(replyWithManifest, '/repo/p2')
      const allCand = extractTurnDeliverablePaths(
        ['/repo/p2/src/router.ts', '/repo/p2/docs/arch-eval.md', '/repo/p2/tmp/debug.json'],
        replyWithManifest,
      )
      const declaredSet = new Set(declaredDelivs)
      const otherCandidates = allCand.deliverableFiles.filter((p) => !declaredSet.has(p))
      assert.deepEqual(declaredDelivs, ['/repo/p2/docs/arch-eval.md'])
      assert.ok(otherCandidates.includes('/repo/p2/tmp/debug.json'))
      assert.ok(!otherCandidates.includes('/repo/p2/docs/arch-eval.md'))

      const twoColWake = wakeForEvent({
        id: 99,
        at: clock,
        kind: 'turn_done',
        sessionId: 'ses_x',
        summary: 'Delivery req_x completed (done)',
        replySummary: '完成评估',
        details: {
          receipt: true,
          replyTo: 'chief',
          outcome: 'done',
          declaredDeliverables: declaredDelivs,
          otherNonSourceCandidates: otherCandidates,
        },
      })
      assert.ok(twoColWake)
      assert.ok(twoColWake.text.includes('下层显式声明的交付物：/repo/p2/docs/arch-eval.md'))
      assert.ok(twoColWake.text.includes('本轮其他非源码改动候选（仅供参考，绝不自动挂载）：/repo/p2/tmp/debug.json'))

      // 3) P2 `review_request`: soft empty-deliverable nudge (suppressed by `no_deliverables_reason`),
      //    relative path normalization + auto Hub offline snapshot (<=20MB) + code-change diffSnapshot + `sync-doc`!
      await dev.upsertSession('ses_p2_exec', {
        agentId: 'claude',
        title: '架构评估执行',
        cwd: '/repo/p2',
        state: 'idle',
        startedBy: 'chief',
        writes: true,
      })
      await env.db.query(`UPDATE sessions SET project_id = $1 WHERE id = 'ses_p2_exec'`, [prj.id])
      await env.db.query(
        `INSERT INTO session_digest_entry (
           session_id, turn, query_origin, query_text, query_summary, reply_text, reply_summary,
           reply_len, reply_truncated, outcome, files_touched, tools_used, started_at, ended_at, redacted, source
         ) VALUES ('ses_p2_exec', 0, 'chief', '评估架构并修复路由', '评估架构', $1, $1, 80, false, 'done', $2::jsonb, '{}'::jsonb, $3, $3, false, 'live')`,
        [
          '已完成评估与路由修复，全部测试 12 passed。',
          JSON.stringify({ paths: ['/repo/p2/src/router.ts', '/repo/p2/docs/arch-eval.md'], total: 2 }),
          clock,
        ],
      )
      await env.db.query(
        `INSERT INTO agent_dispatch_receipts (actor, request_id, session_id, input_id, reply_to, project_id, agent_id, device_id, intent_id, deliverables_json, created_at, completed_at)
         VALUES ($1, 'req_p2_deliv', 'ses_p2_exec', '00000000-0000-4000-8000-000000000002', 'bot', $2, 'claude', $3, 0, $4::jsonb, $5, $5)`,
        [
          `agent:${botAgentId}`,
          prj.id,
          pair.deviceId,
          JSON.stringify({ declared: ['/repo/p2/docs/arch-eval.md'], otherCandidates: [] }),
          clock,
        ],
      )

      // 3a) Empty deliverables WITHOUT `no_deliverables_reason` -> returns soft nudge WITHOUT auto-attaching!
      const emptyCard = await mcpCall(env, botTok, 'review_request', {
        title: '空附件软提醒验证',
        result: '已完成架构评估与路由修复，请验收。',
        session: 'ses_p2_exec',
        request_id: 'req-p2-empty-1',
      })
      assert.equal(emptyCard.ok, true, JSON.stringify(emptyCard))
      assert.deepEqual(emptyCard.deliverables_nudge?.declared_candidates, ['/repo/p2/docs/arch-eval.md'])
      assert.equal(emptyCard.acceptance.files?.length ?? 0, 0, 'must NOT auto-attach omitted deliverables')
      assert.ok(emptyCard.acceptance.diffSnapshot && emptyCard.acceptance.diffSnapshot.filesChanged >= 1, 'code-change card must attach compact diffSnapshot')

      // 3b) Update with RELATIVE path `docs/arch-eval.md` -> normalized against cwd + auto Hub offline snapshot (`attachmentId`) while preserving `deviceId + path`!
      const withRelFile = await mcpCall(env, botTok, 'review_request', {
        card: emptyCard.acceptance_id,
        reply: '已附带架构评估报告。',
        files: [{ path: 'docs/arch-eval.md', title: '架构评估报告' }],
      })
      assert.equal(withRelFile.ok, true, JSON.stringify(withRelFile))
      const attachedFile = withRelFile.acceptance.files[0]
      assert.equal(attachedFile.path, '/repo/p2/docs/arch-eval.md', 'relative path must normalize against bound session cwd')
      assert.equal(attachedFile.deviceId, pair.deviceId, 'deviceId must be preserved alongside offline snapshot')
      assert.ok(attachedFile.attachmentId, 'small Bot-selected deliverable (<=20MB) must auto-upload Hub offline snapshot')

      // 3c) `POST /api/v1/acceptances/:id/sync-doc` creates independent Vault snapshot copy under `projects/<slug>/`
      const syncRes = await env.http('POST', `/api/v1/acceptances/${emptyCard.acceptance_id}/sync-doc`, {
        body: { fileIndex: 0 },
      })
      assert.equal(syncRes.status, 200, JSON.stringify(syncRes.body))
      assert.equal(syncRes.body.ok, true)
      assert.equal(syncRes.body.docPath, `projects/${prj.slug}/arch-eval`)
      const syncedDoc = await getDoc(env.db, syncRes.body.docPath)
      assert.ok(syncedDoc)
      assert.match(syncedDoc.body, /snapshot_copy:\s*true/)
      assert.match(syncedDoc.body, /独立文档快照副本/)
      assert.match(syncedDoc.body, /推荐方案 B/)

      // 3d) Passing `no_deliverables_reason` suppresses empty-deliverable nudge!
      const noDelivCard = await mcpCall(env, botTok, 'review_request', {
        title: '纯结论验收卡',
        result: '已确认无需改动文件，结论如下。',
        no_deliverables_reason: '纯只读诊断结论，无文件产物',
        request_id: 'req-p2-nodeliv-1',
      })
      assert.equal(noDelivCard.ok, true, JSON.stringify(noDelivCard))
      assert.equal(noDelivCard.deliverables_nudge, undefined)
      assert.equal(noDelivCard.acceptance.noDeliverablesReason, '纯只读诊断结论，无文件产物')
    } finally {
      dev.close()
      await env.close()
    }
  })
})
