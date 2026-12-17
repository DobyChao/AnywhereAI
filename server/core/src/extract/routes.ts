/**
 * HTTP surface of the extraction pipeline: candidates, windows, source analysis status, policy,
 * proposals and delivery acceptances. Own work; every input is Zod-validated and client tokens only.
 * Agent (monitor bot) access is via MCP tools, not these endpoints.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { ProtocolError, issuesOf, Id, CandidateDecision, CandidateBatchDecision, ProposalDecision, AcceptanceDecision, PolicyRule, type JsonValue } from '@anywhereai/protocol'
import type { Hub } from '../hub/hub.ts'
import type { Log } from '../util/logger.ts'
import { requireScope } from '../auth/service.ts'
import { RateLimiter } from '../util/ratelimit.ts'
import { SourcesService } from '../sources/service.ts'
import { getDoc } from '../docs/query.ts'
import type { Tokenizer } from '../docs/tokenize.ts'
import type { DocEventSink } from '../docs/types.ts'
import { applyPatch, appendTodoLine, renderDiff } from './patch.ts'
import { listCandidates, getCandidate, viewOf, markCandidate, applyCandidate, batchDecideCandidates, renderCreatedDocPatch } from './candidates.ts'
import { windowStats, retryWindow } from './windows.ts'
import { closePendingTail } from './windows.ts'
import { loadPolicy, savePolicy } from './policy.ts'
import type { SourceRow } from '../sources/types.ts'
import {
  listProposals,
  listCompletedProposals,
  getProposalRow,
  proposalView,
  decideProposal,
  listAcceptances,
  listDraftingAcceptances,
  listCompletedAcceptances,
  getAcceptanceView,
  decideAcceptance,
  markAcceptanceRead,
  reopenAcceptance,
  retryAcceptanceRework,
  syncAcceptanceFileToVault,
  sweepAcceptances,
  sweepStaleAcceptances,
} from '../proposals/service.ts'
import { type ExtractionWorker, resolveMonitorBot } from './worker.ts'
import { inboxBus } from './inbox-bus.ts'
import { emitTaskCandidate } from './notify.ts'
import { buildAutonomySummary } from './autonomy.ts'
import { listCompletedSessionConfirmations, listSessionConfirmations } from '../chief/confirmations.ts'
import type { TaskService } from '../chief/tasks.ts'
import type { ChiefEvents } from '../chief/events.ts'
import { CandidateDraft } from '@anywhereai/protocol'

const Limit = z.coerce.number().int().min(1).max(200).default(50)
const CandidateQ = z.object({ status: z.string().max(40).optional(), kind: z.enum(['doc_patch', 'todo', 'task']).optional(), source: z.string().max(120).optional(), limit: Limit, before: z.coerce.number().int().min(0).optional() })
const WindowQ = z.object({ source: z.string().max(120).optional(), state: z.enum(['closed', 'processing', 'done', 'skipped', 'failed']).optional(), limit: Limit })
const ProposalQ = z.object({ status: z.string().max(40).optional(), limit: Limit })
const PolicyBody = z.object({ preset: z.enum(['conservative', 'daily', 'hands_off']).optional(), defaultLevel: z.enum(['off', 'approve', 'auto_append', 'auto_all']).optional(), rules: z.array(PolicyRule).max(50).optional(), dailyCap: z.coerce.number().int().min(0).max(1000).optional() })
const DecideCandidateBody = CandidateDecision
const DecideProposalBody = ProposalDecision
const DecideAcceptanceBody = AcceptanceDecision

export interface ExtractRouteDeps {
  hub: Hub
  log: Log
  tasks: TaskService
  events?: ChiefEvents | undefined
  worker?: ExtractionWorker | undefined
  tokenize?: Tokenizer | undefined
  emit?: DocEventSink | undefined
  now?: (() => number) | undefined
}

export async function registerExtractRoutes(app: FastifyInstance, d: ExtractRouteDeps): Promise<void> {
  const { hub, log } = d
  const nowFn = d.now ?? Date.now
  const sweepStale = () => sweepStaleAcceptances(
    {
      db: hub.db,
      ...(hub.notifications ? { notifications: hub.notifications } : {}),
      ...(hub.proactivity ? { proactivity: hub.proactivity } : {}),
      log,
    },
    nowFn(),
  )
  const rates = new RateLimiter(hub.cfg.AA_REST_RATE_PER_MIN, 60_000)
  const bearer = (req: FastifyRequest): string | undefined => { const h = req.headers.authorization; return typeof h === 'string' && h.toLowerCase().startsWith('bearer ') ? h.slice(7).trim() : undefined }
  const client = async (req: FastifyRequest, write = false): Promise<void> => {
    rates.hit(req.ip)
    const p = await hub.auth.authenticate(bearer(req), req.ip)
    if (p.kind === 'token' && p.role !== 'client') throw new ProtocolError('E_FORBIDDEN', 'a client token is required')
    if (write) requireScope(p, 'write', 'monitoring configuration')
  }
  const parse = <T extends z.ZodType>(schema: T, v: unknown): z.output<T> => {
    const r = schema.safeParse(v)
    if (!r.success) throw new ProtocolError('E_VALIDATION', 'invalid input', { issues: issuesOf(r.error) as unknown as JsonValue })
    return r.data
  }
  const sourceIdOf = async (raw: string): Promise<SourceRow> => {
    const row = (await hub.db.query<SourceRow>(`SELECT * FROM information_sources WHERE id=$1`, [raw])).rows[0]
    if (row === undefined) throw new ProtocolError('E_NOT_FOUND', 'source not found')
    return row
  }
  const monitor = (): ExtractionWorker => {
    if (d.worker === undefined) throw new ProtocolError('E_ANALYSIS_UNAVAILABLE', 'monitor worker is not running')
    return d.worker
  }

  // ── candidates ──────────────────────────────────────────────────────────────────────────────────────────
  app.get('/api/v1/candidates', async (req) => {
    await client(req)
    const q = parse(CandidateQ, req.query)
    const candidates = await listCandidates(hub.db, { limit: q.limit, ...(q.status !== undefined ? { status: q.status } : {}), ...(q.kind !== undefined ? { kind: q.kind } : {}), ...(q.source !== undefined ? { sourceId: q.source } : {}), ...(q.before !== undefined ? { before: q.before } : {}) })
    return { candidates }
  })

  /** One candidate plus the exact change that approving it would make (the approval card's diff). */
  app.get('/api/v1/candidates/:id', async (req) => {
    await client(req)
    const id = parse(z.object({ id: Id }), req.params).id
    const row = await getCandidate(hub.db, id)
    if (row === undefined) throw new ProtocolError('E_NOT_FOUND', 'candidate not found')
    let preview: { path: string; section?: string; current: string; body: string; diff: { added: string[]; removed: string[] }; staleness?: string } | null = null
    const payload = row.payload as { target?: { path?: string; section?: string; base_revision?: number; create?: boolean; template?: string }; patch?: { op: 'append' | 'replace_text' | 'set_field'; text: string; find?: string } }
    if (row.kind === 'doc_patch' && payload.target?.path !== undefined && payload.patch !== undefined) {
      const current = await getDoc(hub.db, payload.target.path)
      if (current !== null) {
        const applied = applyPatch(current.body, { ...(payload.target.section !== undefined ? { section: payload.target.section } : {}) }, payload.patch)
        preview = applied.ok
          ? { path: payload.target.path, ...(payload.target.section !== undefined ? { section: payload.target.section } : {}), current: current.body, body: applied.body, diff: renderDiff(current.body, applied.body), ...(payload.target.base_revision !== undefined && payload.target.base_revision !== current.revision ? { staleness: `文档已从 r${String(payload.target.base_revision)} 更新到 r${String(current.revision)}` } : {}) }
          : null
      } else if (payload.target.create === true) {
        const created = renderCreatedDocPatch({ path: payload.target.path, section: payload.target.section, template: payload.target.template }, row.title, payload.patch)
        preview = created.ok
          ? { path: payload.target.path, ...(payload.target.section !== undefined ? { section: payload.target.section } : {}), current: '', body: created.body, diff: renderDiff('', created.body) }
          : null
      }
    } else if (row.kind === 'todo' && payload.target?.path !== undefined) {
      const current = await getDoc(hub.db, payload.target.path)
      const todo = row.payload as { target?: { path?: string; section?: string; base_revision?: number }; line?: { text: string; due?: string; prio?: 'high' | 'medium' | 'low'; project?: string; source?: string } }
      if (current !== null && todo.line !== undefined && todo.target?.section !== undefined) {
        const appended = appendTodoLine(current.body, todo.target.section, todo.line, payload.target.path)
        preview = appended.ok
          ? { path: payload.target.path, section: todo.target.section, current: current.body, body: appended.body, diff: renderDiff(current.body, appended.body), ...(payload.target.base_revision !== undefined && payload.target.base_revision !== current.revision ? { staleness: `文档已从 r${String(payload.target.base_revision)} 更新到 r${String(current.revision)}` } : {}) }
          : null
      }
    }
    return { candidate: viewOf(row), preview }
  })

  app.post('/api/v1/candidates/batch-decide', async (req) => {
    await client(req, true)
    const body = parse(CandidateBatchDecision, req.body ?? {})
    const res = await batchDecideCandidates(
      { db: hub.db, ...(d.tokenize !== undefined ? { tokenize: d.tokenize } : {}), log, ...(d.emit !== undefined ? { emit: d.emit } : {}) },
      body,
    )
    if (hub.analytics !== undefined) {
      const at = Date.now()
      for (const item of res.results) {
        if (!item.ok) continue
        const row = await getCandidate(hub.db, item.id)
        if (!row) continue
        hub.analytics.recordCandidateDecision({
          candidateId: item.id,
          kind: row.kind,
          action: body.action,
          by: 'user',
          reason: body.reason ?? null,
          ...(item.changesetId !== undefined ? { changesetId: item.changesetId } : {}),
          at,
        })
      }
    }
    return res
  })

  app.post('/api/v1/candidates/:id/decide', async (req) => {
    await client(req, true)
    const id = parse(z.object({ id: Id }), req.params).id
    const body = parse(DecideCandidateBody, req.body)
    const row = await getCandidate(hub.db, id)
    if (row === undefined) throw new ProtocolError('E_NOT_FOUND', 'candidate not found')
    if (!['pending', 'needs_review'].includes(row.status)) throw new ProtocolError('E_CANDIDATE_DECIDED', `candidate is ${row.status}`)
    if (body.action === 'reject') {
      const now = Date.now()
      await markCandidate(hub.db, id, { status: 'rejected', by: 'user', reason: body.reason ?? '' }, now)
      hub.analytics?.recordCandidateDecision({ candidateId: id, kind: row.kind, action: 'reject', by: 'user', reason: body.reason ?? null, at: now })
      return { ok: true, candidate: viewOf((await getCandidate(hub.db, id)) as NonNullable<Awaited<ReturnType<typeof getCandidate>>>) }
    }
    if (body.expectedTitle !== undefined && body.expectedTitle !== row.title) {
      throw new ProtocolError('E_CONFLICT', 'candidate title changed since preview')
    }
    // the user may have edited the card: only accept a structurally valid payload of the same kind,
    // and apply BEFORE persisting edited payload so a rejected forbidden target never corrupts the row.
    const editedByUser = body.payload !== undefined
    let editSummary: Record<string, unknown> | undefined
    let editedPayload: Record<string, unknown> | undefined
    if (body.payload !== undefined) {
      const parsed = CandidateDraft.safeParse(body.payload)
      if (!parsed.success) throw new ProtocolError('E_VALIDATION', 'edited candidate payload is invalid', { issues: issuesOf(parsed.error) as unknown as JsonValue })
      if (parsed.data.kind !== row.kind) throw new ProtocolError('E_VALIDATION', 'an edited candidate cannot change its kind')
      editSummary = { oldTitle: row.title, newTitle: parsed.data.title }
      editedPayload = parsed.data as unknown as Record<string, unknown>
    }
    const candidateToApply = editedPayload !== undefined ? { ...row, payload: editedPayload } : row
    if (candidateToApply.kind === 'task') {
      // task candidates are handed to Anywhere; approving them directly means "treat as feasible with no assignment yet"
      throw new ProtocolError('E_VALIDATION', 'task 候选由总管评估后以提案形式批准；请处理提案卡片')
    }
    const applied = await applyCandidate({ db: hub.db, ...(d.tokenize !== undefined ? { tokenize: d.tokenize } : {}), log, ...(d.emit !== undefined ? { emit: d.emit } : {}) }, candidateToApply)
    if (!applied.ok) throw new ProtocolError(applied.code as never, applied.message, { hint: applied.hint })
    if (editedPayload !== undefined) {
      await hub.db.query(`UPDATE candidates SET payload=$2::jsonb WHERE id=$1`, [id, JSON.stringify(editedPayload)])
    }
    const decidedAt = Date.now()
    await markCandidate(hub.db, id, { status: 'applied', by: 'user', changesetId: applied.changesetId }, decidedAt)
    hub.analytics?.recordCandidateDecision({
      candidateId: id,
      kind: candidateToApply.kind,
      action: 'approve',
      by: 'user',
      reason: body.reason ?? null,
      editedByUser,
      ...(editSummary ? { editSummary } : {}),
      changesetId: applied.changesetId,
      at: decidedAt,
    })
    return { ok: true, candidateId: id, changesetId: applied.changesetId, diff: applied.diff }
  })

  /** Re-queue a candidate whose automatic handling failed (needs_review) so it can be decided/retried. */
  app.post('/api/v1/candidates/:id/retry', async (req) => {
    await client(req, true)
    const id = parse(z.object({ id: Id }), req.params).id
    const row = await getCandidate(hub.db, id)
    if (row === undefined) throw new ProtocolError('E_NOT_FOUND', 'candidate not found')
    if (row.status !== 'needs_review') throw new ProtocolError('E_CANDIDATE_DECIDED', `candidate is ${row.status}`)
    await hub.db.query(`UPDATE candidates SET status='pending', decided_by=NULL, decided_at=NULL, decision_reason=NULL WHERE id=$1`, [id])
    const updated = (await getCandidate(hub.db, id)) as NonNullable<Awaited<ReturnType<typeof getCandidate>>>
    const candidate = viewOf(updated)
    inboxBus.emit()
    if (updated.kind === 'task' && hub.cfg.AA_MONITOR_ASSESS === 'anywhere' && d.events) {
      const src = (await hub.db.query<{ name: string }>(`SELECT name FROM information_sources WHERE id=$1`, [updated.source_id])).rows[0]
      emitTaskCandidate(d.events, candidate, src?.name, { dedupeKey: `task_candidate:${candidate.id}:retry:${String(Date.now())}` })
    }
    return { ok: true, candidate }
  })

  // ── windows ─────────────────────────────────────────────────────────────────────────────────────────────
  /** Window rows with the worker-session link (`sessionId`/`sessionArchived`, absent on pre-0035 data). */
  const windowsOf = async (q: { source?: string | undefined; state?: 'closed' | 'processing' | 'done' | 'skipped' | 'failed' | undefined; limit: number }): Promise<Record<string, unknown>[]> => {
    const args: unknown[] = []
    const where: string[] = []
    if (q.source !== undefined) { args.push(q.source); where.push(`source_id=$${String(args.length)}`) }
    if (q.state !== undefined) { args.push(q.state); where.push(`state=$${String(args.length)}`) }
    args.push(q.limit)
    const rows = (await hub.db.query<{ id: string; source_id: string; subject_id: string | null; from_event_id: number; to_event_id: number; event_count: number; state: string; attempts: number; closed_reason: string; closed_at: number; processed_at: number | null; last_error: string | null; session_id: string | null; session_archived: boolean }>(
      `SELECT id, source_id, subject_id, from_event_id, to_event_id, event_count, state, attempts, closed_reason, closed_at, processed_at, last_error, session_id, session_archived FROM source_windows ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY closed_at DESC LIMIT $${String(args.length)}`, args)).rows
    return rows.map((w) => ({
      id: w.id, sourceId: w.source_id, subjectId: w.subject_id ?? undefined, fromEventId: w.from_event_id, toEventId: w.to_event_id, eventCount: w.event_count,
      state: w.state, attempts: w.attempts, closedReason: w.closed_reason, closedAt: w.closed_at, processedAt: w.processed_at ?? undefined, lastError: w.last_error ?? undefined,
      ...(w.session_id !== null && w.session_id !== undefined ? { sessionId: w.session_id } : {}), sessionArchived: w.session_archived === true,
    }))
  }

  app.get('/api/v1/windows', async (req) => {
    await client(req)
    return { windows: await windowsOf(parse(WindowQ, req.query)) }
  })

  /** The same list scoped to one source (source-detail "最近的窗口" view). */
  app.get('/api/v1/sources/:id/windows', async (req) => {
    await client(req)
    const id = parse(z.object({ id: z.string().max(120) }), req.params).id
    await sourceIdOf(id)
    const q = parse(WindowQ, req.query)
    return { windows: await windowsOf({ ...q, source: id }) }
  })

  app.post('/api/v1/windows/:id/retry', async (req) => {
    await client(req, true)
    const id = parse(z.object({ id: Id }), req.params).id
    const ok = await retryWindow(hub.db, id)
    if (!ok) throw new ProtocolError('E_CONFLICT', 'window is not in a retryable state')
    return { ok }
  })

  // ── source analysis status / run / policy ──────────────────────────────────────────────────────────────
  app.get('/api/v1/sources/:id/analysis', async (req) => {
    await client(req)
    const id = parse(z.object({ id: z.string().max(120) }), req.params).id
    const source = await sourceIdOf(id)
    const stats = (await windowStats(hub.db, id))[0]
    const policy = await loadPolicy(hub.db, id)
    const last = (await hub.db.query<{ at: number | null; error: string | null; model: string | null }>(
      `SELECT max(r.ended_at) AS at,
              (SELECT r2.error_code FROM extraction_runs r2 JOIN source_windows w2 ON w2.id=r2.window_id WHERE w2.source_id=$1 AND r2.error_code IS NOT NULL ORDER BY r2.started_at DESC LIMIT 1) AS error,
              (SELECT r3.model FROM extraction_runs r3 JOIN source_windows w3 ON w3.id=r3.window_id WHERE w3.source_id=$1 ORDER BY r3.started_at DESC LIMIT 1) AS model
         FROM extraction_runs r JOIN source_windows w ON w.id=r.window_id WHERE w.source_id=$1`, [id])).rows[0]
    const counts = (await hub.db.query<{ kind: string; n: string }>(`SELECT kind, count(*)::text AS n FROM candidates WHERE source_id=$1 AND created_at >= $2 GROUP BY kind`, [id, Date.now() - 86_400_000])).rows
    const tokens = (await hub.db.query<{ n: string }>(
      `SELECT COALESCE(sum(r.tokens_in+r.tokens_out),0)::text AS n FROM extraction_runs r JOIN source_windows w ON w.id=r.window_id WHERE w.source_id=$1 AND r.started_at>=$2`, [id, Date.now() - 86_400_000])).rows[0]
    const candidateCounts: Record<string, number> = {}
    for (const c of counts) candidateCounts[c.kind] = Number(c.n)
    const st = await d.worker?.status()
    const resolvedBot = st ? st.bot : await resolveMonitorBot(hub.db, hub, hub.cfg)
    return {
      sourceId: id, configured: st?.configured ?? false, model: st?.mode === 'bot' ? (resolvedBot?.model ?? last?.model ?? undefined) : last?.model ?? undefined,
      paused: source.paused, cloudAnalysis: source.cloud_analysis,
      pendingWindows: stats?.pending ?? 0, processingWindows: stats?.processing ?? 0,
      lastProcessedAt: stats?.lastProcessedAt ?? undefined, lastError: last?.error ?? undefined,
      candidates24h: candidateCounts, tokens24h: Number(tokens?.n ?? 0), policy,
    }
  })

  app.post('/api/v1/sources/:id/analysis/run', async (req) => {
    await client(req, true)
    const id = parse(z.object({ id: z.string().max(120) }), req.params).id
    const source = await sourceIdOf(id)
    if (source.paused) throw new ProtocolError('E_ANALYSIS_UNAVAILABLE', 'source is paused')
    if (source.cloud_analysis !== true) throw new ProtocolError('E_ANALYSIS_UNAVAILABLE', 'cloud analysis is off for this source')
    const worker = monitor()
    const st = await worker.status()
    if (!st.configured) throw new ProtocolError('E_ANALYSIS_UNAVAILABLE', st.requested === 'bot' ? '信息源Bot 还没有上线（先启动运行时并完成 provision）' : 'no model configured (AA_LLM_BASE_URL / AA_LLM_API_KEY) and no 信息源Bot')
    if (st.mode === 'bot' && !st.botAvailable) throw new ProtocolError('E_ANALYSIS_UNAVAILABLE', '信息源Bot 不在线')
    const closed = await closePendingTail(hub.db, id)
    const result = await worker.runOnce({ maxWindows: 3, forceSource: id })
    log.info({ sourceId: id, closed: closed.created, result }, 'manual analysis run')
    return { ok: true, closedWindows: closed.created, ...result }
  })

  app.get('/api/v1/sources/:id/policy', async (req) => {
    await client(req)
    const id = parse(z.object({ id: z.string().max(120) }), req.params).id
    await sourceIdOf(id)
    return { policy: await loadPolicy(hub.db, id) }
  })

  app.put('/api/v1/sources/:id/policy', async (req) => {
    await client(req, true)
    const id = parse(z.object({ id: z.string().max(120) }), req.params).id
    await sourceIdOf(id)
    const body = parse(PolicyBody, req.body)
    const policy = await savePolicy(hub.db, id, { ...(body.defaultLevel !== undefined ? { defaultLevel: body.defaultLevel } : {}), ...(body.rules !== undefined ? { rules: body.rules } : {}), ...(body.dailyCap !== undefined ? { dailyCap: body.dailyCap } : {}), ...(body.preset !== undefined ? { preset: body.preset } : {}) })
    return { policy }
  })

  // ── proposals (gate 1) ──────────────────────────────────────────────────────────────────────────────────
  app.get('/api/v1/proposals', async (req) => {
    await client(req)
    const q = parse(ProposalQ, req.query)
    return { proposals: await listProposals(hub.db, { limit: q.limit, ...(q.status !== undefined ? { status: q.status } : {}) }) }
  })

  app.get('/api/v1/proposals/:id', async (req) => {
    await client(req)
    const id = parse(z.object({ id: Id }), req.params).id
    const row = await getProposalRow(hub.db, id)
    if (row === undefined) throw new ProtocolError('E_NOT_FOUND', 'proposal not found')
    const acceptance = (await hub.db.query(`SELECT id, status, summary, created_at FROM acceptances WHERE proposal_id=$1 ORDER BY created_at DESC LIMIT 1`, [id])).rows[0] ?? null
    return { proposal: proposalView(row), acceptance }
  })

  app.post('/api/v1/proposals/:id/decide', async (req) => {
    await client(req, true)
    const id = parse(z.object({ id: Id }), req.params).id
    const body = parse(DecideProposalBody, req.body)
    const r = await decideProposal({ db: hub.db, hub, tasks: d.tasks, ...(log ? { log } : {}), ...(d.events !== undefined ? { events: d.events } : {}) }, id, body)
    if (!r.ok) throw new ProtocolError((r.code ?? 'E_INTERNAL') as never, 'proposal decision failed')
    if (r.code !== undefined && r.code !== null) {
      // approved but dispatch failed (device offline etc.): the proposal stays approved and the worker retries
      return { ok: false, code: r.code, proposal: r.proposal }
    }
    return { ok: true, proposal: r.proposal }
  })

  // ── delivery & Super Agent acceptances ─────────────────────────────────────────────────────────────────
  app.get('/api/v1/acceptances', async (req) => {
    await client(req)
    await sweepStale()
    const q = parse(z.object({
      status: z.string().max(40).optional(),
      includeDrafting: z.enum(['true', 'false']).optional(),
      limit: Limit,
    }), req.query)
    return {
      acceptances: await listAcceptances(hub.db, {
        limit: q.limit,
        ...(q.status !== undefined ? { status: q.status } : {}),
        ...(q.includeDrafting === 'true' ? { includeDrafting: true } : {}),
      }),
    }
  })

  app.get('/api/v1/acceptances/:id', async (req) => {
    await client(req)
    await sweepStale()
    const id = parse(z.object({ id: Id }), req.params).id
    const acceptance = await getAcceptanceView(hub.db, id)
    if (acceptance === undefined) throw new ProtocolError('E_NOT_FOUND', 'acceptance not found')
    return { acceptance }
  })

  app.post('/api/v1/acceptances/:id/read', async (req) => {
    await client(req, true)
    const id = parse(z.object({ id: Id }), req.params).id
    const ok = await markAcceptanceRead(hub.db, id, nowFn())
    await hub.notifications?.markReadByRef(`#/inbox/${id}`)
    return { ok }
  })

  app.post('/api/v1/acceptances/:id/reopen', async (req) => {
    await client(req, true)
    const id = parse(z.object({ id: Id }), req.params).id
    const body = parse(z.object({ note: z.string().max(2000).optional() }).default({}), req.body ?? {})
    const acceptance = await reopenAcceptance(hub.db, id, { ...(body.note !== undefined ? { note: body.note } : {}), now: nowFn() })
    return { ok: true, acceptance }
  })

  app.post('/api/v1/acceptances/:id/retry', async (req) => {
    await client(req, true)
    const id = parse(z.object({ id: Id }), req.params).id
    const body = parse(z.object({ note: z.string().max(2000).optional() }).default({}), req.body ?? {})
    return retryAcceptanceRework(
      {
        db: hub.db,
        hub,
        tasks: d.tasks,
        ...(log ? { log } : {}),
        ...(d.events !== undefined ? { events: d.events } : {}),
        ...(d.tokenize !== undefined ? { tokenize: d.tokenize } : {}),
        ...(d.emit !== undefined ? { emit: d.emit } : {}),
      },
      id,
      { ...(body.note !== undefined ? { note: body.note } : {}), now: nowFn() },
    )
  })

  app.post('/api/v1/acceptances/:id/sync-doc', async (req) => {
    await client(req, true)
    const id = parse(z.object({ id: Id }), req.params).id
    const body = parse(
      z.object({
        fileIndex: z.number().int().min(0).max(50).optional(),
        path: z.string().max(4000).optional(),
        deviceId: Id.optional(),
        targetPath: z.string().max(400).optional(),
      }).default({}),
      req.body ?? {},
    )
    return syncAcceptanceFileToVault(
      {
        db: hub.db,
        hub,
        tasks: d.tasks,
        ...(log ? { log } : {}),
        ...(d.events !== undefined ? { events: d.events } : {}),
        ...(d.tokenize !== undefined ? { tokenize: d.tokenize } : {}),
        ...(d.emit !== undefined ? { emit: d.emit } : {}),
      },
      id,
      {
        ...(body.fileIndex !== undefined ? { fileIndex: body.fileIndex } : {}),
        ...(body.path !== undefined ? { path: body.path } : {}),
        ...(body.deviceId !== undefined ? { deviceId: body.deviceId } : {}),
        ...(body.targetPath !== undefined ? { targetPath: body.targetPath } : {}),
        now: nowFn(),
      },
    )
  })

  app.post('/api/v1/acceptances/:id/decide', async (req) => {
    await client(req, true)
    const id = parse(z.object({ id: Id }), req.params).id
    const body = parse(DecideAcceptanceBody, req.body)
    const r = await decideAcceptance(
      {
        db: hub.db,
        hub,
        tasks: d.tasks,
        ...(log ? { log } : {}),
        ...(d.events !== undefined ? { events: d.events } : {}),
        ...(d.tokenize !== undefined ? { tokenize: d.tokenize } : {}),
        ...(d.emit !== undefined ? { emit: d.emit } : {}),
      },
      id,
      body,
      nowFn(),
    )
    if (!r.ok) throw new ProtocolError((r.code ?? 'E_INTERNAL') as never, 'acceptance decision failed')
    return {
      ok: true,
      ...(r.acceptance !== undefined ? { acceptance: r.acceptance } : {}),
      ...(r.completedTodos && r.completedTodos.length > 0 ? { completedTodos: r.completedTodos } : {}),
      wakeEnqueued: r.wakeEnqueued === true,
      ...(r.wakeId !== undefined ? { wakeId: r.wakeId } : {}),
      ...(r.targetAgentId !== undefined ? { targetAgentId: r.targetAgentId } : {}),
    }
  })

  // ── the monitor itself: status + recent activity (shown in the Sources screen, never in Chat) ──────────
  app.get('/api/v1/monitor', async (req) => {
    await client(req)
    const cfg = hub.cfg
    const st = await d.worker?.status()
    const resolved = st ? st.bot : await resolveMonitorBot(hub.db, hub, cfg)
    const isBotMode = st ? st.mode === 'bot' : (cfg.AA_MONITOR_MODE === 'bot' || (cfg.AA_MONITOR_MODE === 'auto' && resolved !== null))
    const agentId = isBotMode ? (resolved?.botId ?? resolved?.agentId ?? (cfg.AA_MONITOR_MODE === 'bot' ? cfg.AA_MONITOR_AGENT_ID : null)) : null
    const bot = isBotMode && resolved !== null
      ? {
          ...(resolved.botId ? { botId: resolved.botId } : {}),
          agentId: resolved.agentId,
          deviceId: resolved.deviceId,
          deviceName: resolved.deviceName,
          online: resolved.online,
          state: resolved.state,
          ...(resolved.executionMode ? { executionMode: resolved.executionMode } : {}),
          ...(resolved.executorKind ? { executorKind: resolved.executorKind } : {}),
          ...(resolved.executorEngine ? { executorEngine: resolved.executorEngine } : {}),
          ...(resolved.followChiefConfig !== undefined ? { followChiefConfig: resolved.followChiefConfig } : {}),
          ...(resolved.inheritedFromChief !== undefined ? { inheritedFromChief: resolved.inheritedFromChief } : {}),
          ...(resolved.model !== undefined ? { model: resolved.model } : {}),
          ...(resolved.effort !== undefined ? { effort: resolved.effort } : {}),
          ...(resolved.sessionId !== undefined ? { sessionId: resolved.sessionId } : {}),
        }
      : null
    const queue = (await hub.db.query<{ pending: string; processing: string }>(
      `SELECT count(*) FILTER (WHERE state='closed')::text AS pending, count(*) FILTER (WHERE state='processing')::text AS processing FROM source_windows`)).rows[0]
    const last = (await hub.db.query<{ at: number | null }>(
      `SELECT GREATEST((SELECT max(ended_at) FROM extraction_runs), (SELECT max(processed_at) FROM source_windows)) AS at`)).rows[0]
    const lastError = (await hub.db.query<{ error_code: string }>(`SELECT error_code FROM extraction_runs WHERE error_code IS NOT NULL ORDER BY started_at DESC LIMIT 1`)).rows[0]
    const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0)
    const counts = (await hub.db.query<{ kind: string; n: string }>(`SELECT kind, count(*)::text AS n FROM candidates WHERE created_at >= $1 GROUP BY kind`, [dayStart.getTime()])).rows
    const today: Record<string, number> = { doc_patch: 0, todo: 0, task: 0 }
    for (const c of counts) today[c.kind] = Number(c.n)
    const tokens = (await hub.db.query<{ n: string }>(`SELECT COALESCE(sum(tokens_in+tokens_out),0)::text AS n FROM extraction_runs WHERE started_at >= $1`, [dayStart.getTime()])).rows[0]
    /** today's finished windows (done + skipped) — the "自动整理" card shows this next to the candidate counts */
    const doneWindows = (await hub.db.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM source_windows WHERE state IN ('done','skipped') AND processed_at >= $1`, [dayStart.getTime()])).rows[0]
    /** windows currently handled in their own worker session (context isolation) */
    const activeWorkerSessions = (await hub.db.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM source_windows WHERE state='processing' AND session_id IS NOT NULL`)).rows[0]
    const recentWindows = (await hub.db.query<{ id: string; source_id: string; name: string | null; subject_label: string | null; event_count: number; state: string; closed_at: number; closed_reason: string }>(
      `SELECT w.id, w.source_id, s.name, e.subject_label, w.event_count, w.state, w.closed_at, w.closed_reason
         FROM source_windows w LEFT JOIN information_sources s ON s.id=w.source_id
         LEFT JOIN LATERAL (SELECT subject_label FROM source_events e2 WHERE e2.source_id=w.source_id AND e2.subject_id IS NOT DISTINCT FROM w.subject_id LIMIT 1) e ON true
        ORDER BY w.closed_at DESC, w.id LIMIT 5`)).rows
    const recentCandidates = (await hub.db.query<{ id: string; kind: string; title: string; status: string; created_at: number }>(
      `SELECT id, kind, title, status, created_at FROM candidates ORDER BY created_at DESC, id DESC LIMIT 5`)).rows
    return {
      mode: isBotMode ? 'bot' : 'worker', agentId, name: '信息源Bot', enabled: cfg.AA_EXTRACT_ENABLED, configured: st?.configured ?? (resolved !== null),
      requestedMode: cfg.AA_MONITOR_MODE, effectiveMode: st?.mode ?? (isBotMode ? 'bot' : 'idle'), botAgentId: st?.botAgentId ?? cfg.AA_MONITOR_AGENT_ID,
      model: bot?.model ?? cfg.AA_LLM_MODEL, bot,
      queue: { pendingWindows: Number(queue?.pending ?? 0), processingWindows: Number(queue?.processing ?? 0) },
      lastProcessedAt: last?.at ?? undefined, lastError: lastError?.error_code ?? undefined,
      today: { candidates: today, tokens: Number(tokens?.n ?? 0), windows: Number(doneWindows?.n ?? 0) },
      workerSessions: { active: Number(activeWorkerSessions?.n ?? 0) },
      recentWindows: recentWindows.map((w) => ({ id: w.id, sourceId: w.source_id, sourceName: w.name ?? undefined, subjectLabel: w.subject_label ?? undefined, eventCount: w.event_count, state: w.state, closedAt: w.closed_at, closedReason: w.closed_reason })),
      recentCandidates: recentCandidates.map((c) => ({ id: c.id, kind: c.kind, title: c.title, status: c.status, createdAt: c.created_at })),
    }
  })

  // ── per-bot tool policy (the monitor bot must not inherit the Chief's agent tools) ─────────────────────
  app.get('/api/v1/agents/:id/tool-policy', async (req) => {
    await client(req)
    const id = parse(z.object({ id: Id }), req.params).id
    const tools = (await hub.db.query<{ tool: string; allowed: boolean }>(`SELECT tool, allowed FROM agent_tool_policies WHERE agent_id=$1 ORDER BY tool`, [id])).rows
    return { agentId: id, tools }
  })

  app.put('/api/v1/agents/:id/tool-policy', async (req) => {
    await client(req, true)
    const id = parse(z.object({ id: Id }), req.params).id
    const body = parse(z.object({ tools: z.array(z.object({ tool: z.string().min(1).max(100), allowed: z.boolean().default(true) })).max(200) }), req.body)
    await hub.db.tx(async (c) => {
      await c.query(`DELETE FROM agent_tool_policies WHERE agent_id=$1`, [id])
      for (const t of body.tools) await c.query(`INSERT INTO agent_tool_policies(agent_id, tool, allowed, updated_at) VALUES ($1,$2,$3,$4)`, [id, t.tool, t.allowed, Date.now()])
    })
    return { agentId: id, tools: (await hub.db.query<{ tool: string; allowed: boolean }>(`SELECT tool, allowed FROM agent_tool_policies WHERE agent_id=$1 ORDER BY tool`, [id])).rows }
  })

  // ── unified pending list for the inbox page ────────────────────────────────────────────────────────────
  app.get('/api/v1/extraction/inbox', async (req) => {
    await client(req)
    const now = nowFn()
    const candidates = [...(await listCandidates(hub.db, { status: 'pending', limit: 100 })), ...(await listCandidates(hub.db, { status: 'needs_review', limit: 50 }))]
    const proposals = await listProposals(hub.db, { status: 'pending', limit: 50 })
    await sweepAcceptances({ db: hub.db, hub, tasks: d.tasks, ...(log ? { log } : {}), ...(d.events !== undefined ? { events: d.events } : {}) }, now)
    await sweepStale()
    const acceptances = await listAcceptances(hub.db, { status: 'pending', includeDrafting: false, limit: 50 })
    const draftingAcceptances = await listDraftingAcceptances(hub.db, 20)
    const confirmations = await listSessionConfirmations(hub.db, { status: 'pending', limit: 50 })
    const calendarConflicts = hub.calendarSync ? await hub.calendarSync.listConflicts({ status: 'pending', limit: 50 }) : []
    const [inProgressTasks, waitingLeaseRows] = await Promise.all([
      d.tasks.list({ open: true, limit: 50 }).catch(() => []),
      hub.db.query<{ id: string; session_id: string; project_id: string | null; task_id: string | null; title: string; created_at: number }>(
        `SELECT id, session_id, project_id, task_id, title, created_at
           FROM human_lease_wait_queue
          WHERE status = 'waiting_human_lease'
          ORDER BY created_at ASC
          LIMIT 30`,
      ).then((r) => r.rows.map((w) => ({
        id: w.id,
        sessionId: w.session_id,
        ...(w.project_id ? { projectId: w.project_id } : {}),
        ...(w.task_id ? { taskId: w.task_id } : {}),
        title: w.title,
        createdAt: Number(w.created_at),
      }))).catch(() => []),
    ])
    return {
      candidates,
      proposals,
      acceptances,
      draftingAcceptances,
      inProgressTasks,
      waitingHumanLease: waitingLeaseRows,
      confirmations,
      calendarConflicts,
    }
  })

  // ── completed archive for the inbox page (acceptances + agent-initiated approvals only) ───────────────
  app.get('/api/v1/inbox/completed', async (req) => {
    await client(req)
    const q = parse(z.object({ limit: z.coerce.number().int().min(1).max(100).default(50) }), req.query ?? {})
    const [acceptances, proposals, confirmations] = await Promise.all([
      listCompletedAcceptances(hub.db, q.limit),
      listCompletedProposals(hub.db, q.limit),
      listCompletedSessionConfirmations(hub.db, q.limit),
    ])
    type CompletedEntry =
      | { kind: 'acceptance'; id: string; decidedAt: number; createdAt: number; acceptance: (typeof acceptances)[number] }
      | { kind: 'proposal'; id: string; decidedAt: number; createdAt: number; proposal: (typeof proposals)[number] }
      | { kind: 'confirmation'; id: string; decidedAt: number; createdAt: number; confirmation: (typeof confirmations)[number] }
    const merged: CompletedEntry[] = [
      ...acceptances.map((acceptance): CompletedEntry => ({
        kind: 'acceptance',
        id: acceptance.id,
        decidedAt: acceptance.decidedAt ?? acceptance.updatedAt ?? acceptance.createdAt,
        createdAt: acceptance.createdAt,
        acceptance,
      })),
      ...proposals.map((proposal): CompletedEntry => ({
        kind: 'proposal',
        id: proposal.id,
        decidedAt: proposal.updatedAt || proposal.createdAt,
        createdAt: proposal.createdAt,
        proposal,
      })),
      ...confirmations.map((confirmation): CompletedEntry => ({
        kind: 'confirmation',
        id: confirmation.id,
        decidedAt: confirmation.decidedAt ?? confirmation.createdAt,
        createdAt: confirmation.createdAt,
        confirmation,
      })),
    ]
    merged.sort((a, b) => (b.decidedAt - a.decidedAt) || (b.createdAt - a.createdAt) || b.id.localeCompare(a.id))
    return {
      items: merged.slice(0, q.limit).map(({ createdAt: _createdAt, ...rest }) => rest),
    }
  })

  // ── autonomy summary (calibration + per-source policy + agent×device permission matrix) ───────────────
  app.get('/api/v1/autonomy/summary', async (req) => {
    await client(req)
    const q = parse(z.object({ days: z.coerce.number().int().min(1).max(90).default(7) }), req.query ?? {})
    return buildAutonomySummary(hub.db, hub, hub.cfg, q.days)
  })

}
