/**
 * Traceable analytics aggregator, idempotent historical backfill, materialized snapshot writer & volunteer export bundler.
 * Own work. Reads durable PostgreSQL tables + `analytics_*` tables and persists periodic JSON summaries to both
 * `analytics_snapshots` and `${AA_DATA_DIR}/analytics/` (atomic 0o600 writes).
 */
import { createHmac, randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { PROTOCOL_VERSION } from '@anywhereai/protocol'
import type { Db } from '../db/pool.ts'
import type { Config } from '../config.ts'
import type { Log } from '../util/logger.ts'
import { localDayStart, localParts } from '../digest/daily.ts'
import { writeFileAtomic } from '../util/atomic.ts'
import { newId } from '../util/ids.ts'
import { cleanEvidence, cleanText, extractSessionSegment, mapSessionDecisionToStatus } from './recorder.ts'
import {
  ANALYTICS_SCHEMA_VERSION,
  type AnalyticsExportBundle,
  type ApprovalCategory,
  type ApprovalCategorySummary,
  type ApprovalRemarkEntry,
  type ApprovalStatus,
  type ApprovalTraceRecord,
  type BuildSummaryOptions,
  type DailyBreakdownRow,
  type ExportBundleOptions,
  type LatencyStats,
  type MonitorDisposition,
  type MonitorItemTraceRecord,
  type MonitorOriginKind,
  type SummaryReport,
} from './types.ts'

const KNOWN_STANDARD_AGENTS = new Set([
  'chief', 'claude', 'codex', 'dsh', 'ag_monitor', 'ag_reporter',
  'opencode', 'cursor', 'gemini', 'kimi', 'qwen', 'copilot', 'goose', 'cline',
])

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000
}

function safeRate(num: number, den: number): number | null {
  if (den <= 0) return null
  return round4(num / den)
}

export function computeLatencyStats(values: number[]): LatencyStats {
  const valid = values.filter((v) => Number.isFinite(v) && v >= 0).sort((a, b) => a - b)
  const count = valid.length
  if (count === 0) return { count: 0, avg: null, p50: null, p90: null, min: null, max: null }
  const sum = valid.reduce((a, b) => a + b, 0)
  const pct = (p: number): number => {
    const idx = Math.min(count - 1, Math.max(0, Math.ceil(p * count) - 1))
    return Math.round(valid[idx]!)
  }
  return {
    count,
    avg: Math.round(sum / count),
    p50: pct(0.5),
    p90: pct(0.9),
    min: Math.round(valid[0]!),
    max: Math.round(valid[count - 1]!),
  }
}

function emptyApprovalSummary(): ApprovalCategorySummary {
  return {
    total: 0,
    decided: 0,
    pending: 0,
    approved: 0,
    autoApproved: 0,
    rejected: 0,
    deferred: 0,
    cancelled: 0,
    timeout: 0,
    expired: 0,
    unknown: 0,
    approvalRate: null,
    userApprovalRate: null,
    editedBeforeApproveCount: 0,
    editedBeforeApproveRate: null,
    withNoteCount: 0,
    approvedWithNoteCount: 0,
    rejectedWithNoteCount: 0,
    deferredWithNoteCount: 0,
    latencyMs: { count: 0, avg: null, p50: null, p90: null, min: null, max: null },
  }
}

function summarizeApprovalGroup(rows: ApprovalTraceRecord[]): ApprovalCategorySummary {
  const out = emptyApprovalSummary()
  const latencies: number[] = []
  for (const r of rows) {
    out.total++
    if (r.status === 'pending') out.pending++
    else out.decided++
    switch (r.status) {
      case 'approved': out.approved++; break
      case 'auto_approved': out.autoApproved++; break
      case 'rejected': out.rejected++; break
      case 'deferred': out.deferred++; break
      case 'cancelled': out.cancelled++; break
      case 'timeout': out.timeout++; break
      case 'expired': out.expired++; break
      case 'unknown': out.unknown++; break
      case 'pending': break
    }
    if (r.editedByUser && (r.status === 'approved' || r.status === 'auto_approved')) out.editedBeforeApproveCount++
    const hasNote = Boolean((r.note && r.note.trim() !== '') || (r.decidedBy === 'user' && r.reason && r.reason.trim() !== ''))
    if (hasNote) {
      out.withNoteCount++
      if (r.status === 'approved' || r.status === 'auto_approved') out.approvedWithNoteCount++
      else if (r.status === 'rejected') out.rejectedWithNoteCount++
      else if (r.status === 'deferred') out.deferredWithNoteCount++
    }
    if (r.latencyMs !== null && r.status !== 'pending') latencies.push(r.latencyMs)
  }
  out.approvalRate = safeRate(out.approved + out.autoApproved, out.approved + out.autoApproved + out.rejected)
  out.userApprovalRate = safeRate(out.approved, out.approved + out.rejected)
  out.editedBeforeApproveRate = safeRate(out.editedBeforeApproveCount, out.approved)
  out.latencyMs = computeLatencyStats(latencies)
  return out
}

export async function ensureInstanceMeta(db: Db, now = Date.now()): Promise<{ instanceId: string; salt: string }> {
  const existing = (await db.query<{ summary: { instanceId?: string; salt?: string } }>(
    `SELECT summary FROM analytics_snapshots WHERE snapshot_key = 'meta:instance'`,
  )).rows[0]
  if (existing?.summary?.instanceId && existing?.summary?.salt) {
    return { instanceId: existing.summary.instanceId, salt: existing.summary.salt }
  }
  const instanceId = newId('inst')
  const salt = randomBytes(16).toString('hex')
  await db.query(
    `INSERT INTO analytics_snapshots(snapshot_key, scope, period_key, schema_version, generated_at, summary)
     VALUES ('meta:instance', 'meta', 'instance', $1, $2, $3::jsonb)
     ON CONFLICT (snapshot_key) DO NOTHING`,
    [ANALYTICS_SCHEMA_VERSION, now, JSON.stringify({ instanceId, salt, createdAt: now })],
  )
  const fresh = (await db.query<{ summary: { instanceId?: string; salt?: string } }>(
    `SELECT summary FROM analytics_snapshots WHERE snapshot_key = 'meta:instance'`,
  )).rows[0]
  return {
    instanceId: fresh?.summary?.instanceId ?? instanceId,
    salt: fresh?.summary?.salt ?? salt,
  }
}

export async function resolveTimezone(db: Db): Promise<string> {
  const r = (await db.query<{ timezone: string }>(`SELECT timezone FROM proactivity_settings WHERE id='default'`)).rows[0]
  return r?.timezone || 'Asia/Shanghai'
}

// ── Idempotent Historical Backfill ───────────────────────────────────────────────────────────────────────────

function inferHistoricalDisposition(c: {
  kind: string
  status: string
  decided_by: string | null
  decision_reason: string | null
  proposal_id: string | null
  hasDerivedTodo: boolean
}): MonitorDisposition {
  if (c.kind === 'task') {
    if (c.proposal_id) return 'converted_to_proposal'
    if (c.status === 'applied') return 'super_agent_done'
    if (c.status === 'rejected') return c.decided_by === 'user' ? 'user_rejected' : 'discarded_by_super_agent'
    if (c.status === 'superseded') {
      const r = c.decision_reason ?? ''
      if (r.startsWith('总管判断做不了') && !c.hasDerivedTodo) return 'infeasible_discarded'
      if (r.includes('直接加入待办') || r.startsWith('Anywhere 已加入待办')) return 'converted_to_todo_direct'
      return 'converted_to_todo_pending'
    }
    if (c.status === 'needs_review') return 'needs_review'
    if (c.status === 'expired') return 'expired'
    return 'pending'
  }
  if (c.status === 'applied') return c.decided_by === 'system' ? 'auto_applied' : 'user_approved_applied'
  if (c.status === 'rejected') return 'user_rejected'
  if (c.status === 'needs_review') return 'needs_review'
  if (c.status === 'expired') return 'expired'
  return 'pending'
}

export interface BackfillResult {
  sessionApprovals: number
  monitorItems: number
  proposals: number
  acceptances: number
  revertsSynced: number
}

/**
 * Idempotently populate `analytics_approvals` and `analytics_monitor_items` from pre-existing durable tables
 * so instances upgraded to 0046 immediately have complete traceable history. Never overwrites richer real-time rows.
 */
export async function backfillFromExistingData(db: Db, log?: Log, now = Date.now()): Promise<BackfillResult> {
  const out: BackfillResult = { sessionApprovals: 0, monitorItems: 0, proposals: 0, acceptances: 0, revertsSynced: 0 }

  // 1) Session app_request + resolution events
  const reqRows = (await db.query<{
    session_id: string
    seq: number
    payload: Record<string, unknown>
    received_at: number
  }>(
    // Requests whose approval row is already final are skipped in SQL (they were skipped one query at a time before);
    // the join key repeats the `sourceKey` built below.
    `SELECT r.session_id, r.seq, r.payload, r.received_at
       FROM (SELECT DISTINCT ON (session_id, payload->>'requestId') session_id, seq, payload, received_at
               FROM session_events
              WHERE kind = 'app_request' AND payload->>'requestId' IS NOT NULL
              ORDER BY session_id, payload->>'requestId', seq ASC) r
       LEFT JOIN analytics_approvals a
         ON a.source_key = (CASE WHEN (CASE WHEN jsonb_typeof(r.payload->'requestKind') = 'string' THEN r.payload->>'requestKind'
                                            WHEN jsonb_typeof(r.payload->'type') = 'string' THEN r.payload->>'type'
                                            ELSE 'unknown' END) = 'question' THEN 'session_question' ELSE 'session_approval' END)
                           || ':' || r.session_id || ':' || (r.payload->>'requestId')
      WHERE a.id IS NULL OR a.status = 'pending'
      ORDER BY r.session_id, r.payload->>'requestId'
      LIMIT 5000`,
  )).rows

  for (const req of reqRows) {
    const requestId = String(req.payload['requestId'])
    const rawKind = typeof req.payload['requestKind'] === 'string'
      ? req.payload['requestKind']
      : (typeof req.payload['type'] === 'string' ? req.payload['type'] : 'unknown')
    const category: 'session_approval' | 'session_question' = rawKind === 'question' ? 'session_question' : 'session_approval'
    const sourceKey = `${category}:${req.session_id}:${requestId}`

    const existing = (await db.query<{ id: string; status: string }>(
      `SELECT id, status FROM analytics_approvals WHERE source_key=$1`,
      [sourceKey],
    )).rows[0]
    if (existing && existing.status !== 'pending') continue

    const resEv = (await db.query<{ seq: number; kind: string; payload: Record<string, unknown>; received_at: number }>(
      `SELECT seq, kind, payload, received_at
         FROM session_events
        WHERE session_id=$1
          AND kind IN ('app_resolved','app_answered','app_request_cancelled')
          AND payload->>'requestId'=$2
        ORDER BY seq DESC LIMIT 1`,
      [req.session_id, requestId],
    )).rows[0]

    const callId = typeof req.payload['callId'] === 'string' ? req.payload['callId'] : null
    const ctx = await extractSessionSegment(db, req.session_id, Number(req.seq), { callId, requestPayload: req.payload })
    const allowText = ctx.privacy === 'normal'
    const action = typeof req.payload['action'] === 'string'
      ? cleanText(req.payload['action'], 300)
      : (typeof req.payload['type'] === 'string' ? cleanText(req.payload['type'], 300) : null)
    const detail = allowText && typeof req.payload['detail'] === 'string' ? cleanText(req.payload['detail'], 2_000) : null

    let status: ApprovalStatus = 'pending'
    let rawDecision: string | null = null
    let decidedBy: string | null = null
    let note: string | null = null
    let decidedAt: number | null = null
    let resolvedSeq: number | null = null
    let latencyMs: number | null = null
    const snapshot = { ...ctx.segmentSnapshot }

    if (resEv) {
      const rp = resEv.payload ?? {}
      const decision = typeof rp['decision'] === 'string' ? rp['decision'] : undefined
      const by = resEv.kind === 'app_answered' ? (typeof rp['by'] === 'string' ? rp['by'] : 'auto')
        : resEv.kind === 'app_request_cancelled' ? 'system'
          : (typeof rp['by'] === 'string' ? rp['by'] : 'user')
      status = mapSessionDecisionToStatus(decision, by, resEv.kind as 'app_resolved' | 'app_answered' | 'app_request_cancelled', category)
      rawDecision = decision ?? (resEv.kind === 'app_request_cancelled' ? 'cancelled' : (rp['answers'] || rp['optionId'] ? 'answered' : null))
      decidedBy = by
      if (allowText && typeof rp['message'] === 'string') note = cleanText(rp['message'], 4_000)
      if (allowText && rp['answers'] && typeof rp['answers'] === 'object') {
        const cleaned: Record<string, string> = {}
        for (const [k, v] of Object.entries(rp['answers'] as Record<string, unknown>)) cleaned[k] = cleanText(String(v ?? ''), 800) ?? ''
        snapshot['answers'] = cleaned
      }
      if (typeof rp['optionId'] === 'string') snapshot['optionId'] = rp['optionId']
      resolvedSeq = Number(resEv.seq)
      decidedAt = Number(resEv.received_at)
      latencyMs = Math.max(0, decidedAt - Number(req.received_at))
    }

    const r = await db.query(
      `INSERT INTO analytics_approvals(
         id, source_key, category, status, raw_decision, decided_by, note,
         title, action, detail, session_id, device_id, agent_id, agent_kind, model, effort,
         request_id, call_id, task_id,
         turn_number, request_seq, resolved_seq, segment_from_seq, segment_to_seq, segment_snapshot,
         metadata, requested_at, decided_at, latency_ms, updated_at
       ) VALUES (
         $1,$2,$3,$4,$5,$6,$7,
         $8,$9,$10,$11,$12,$13,$14,$15,$16,
         $17,$18,$19,
         $20,$21,$22,$23,$24,$25::jsonb,
         $26::jsonb,$27,$28,$29,$30
       )
       ON CONFLICT (source_key) DO UPDATE SET
         status = CASE WHEN analytics_approvals.status = 'pending' AND EXCLUDED.status <> 'pending' THEN EXCLUDED.status ELSE analytics_approvals.status END,
         raw_decision = COALESCE(analytics_approvals.raw_decision, EXCLUDED.raw_decision),
         decided_by = COALESCE(analytics_approvals.decided_by, EXCLUDED.decided_by),
         note = COALESCE(analytics_approvals.note, EXCLUDED.note),
         resolved_seq = COALESCE(analytics_approvals.resolved_seq, EXCLUDED.resolved_seq),
         segment_to_seq = GREATEST(COALESCE(analytics_approvals.segment_to_seq, 0), COALESCE(EXCLUDED.segment_to_seq, 0)),
         decided_at = COALESCE(analytics_approvals.decided_at, EXCLUDED.decided_at),
         latency_ms = COALESCE(analytics_approvals.latency_ms, EXCLUDED.latency_ms),
         updated_at = EXCLUDED.updated_at`,
      [
        newId('apvrec'),
        sourceKey,
        category,
        status,
        rawDecision,
        decidedBy,
        note,
        ctx.title,
        action,
        detail,
        req.session_id,
        ctx.deviceId,
        ctx.agentId,
        ctx.agentKind,
        ctx.model,
        ctx.effort,
        requestId,
        callId,
        ctx.taskId,
        ctx.turnNumber,
        Number(req.seq),
        resolvedSeq,
        ctx.segmentFromSeq,
        Math.max(ctx.segmentToSeq ?? 0, resolvedSeq ?? 0) || null,
        JSON.stringify(snapshot),
        JSON.stringify({ requestKind: rawKind, backfilled: true, worker: ctx.worker }),
        Number(req.received_at),
        decidedAt,
        latencyMs,
        now,
      ],
    )
    out.sessionApprovals += r.rowCount ?? 0
  }

  // 2) Candidates -> analytics_monitor_items + candidate approvals
  const candRows = (await db.query<{
    id: string
    source_id: string
    source_kind: string | null
    source_name: string | null
    window_id: string | null
    subject_id: string | null
    subject_kind: string | null
    monitor_session_id: string | null
    kind: 'doc_patch' | 'todo' | 'task'
    title: string
    payload: Record<string, unknown>
    confidence: number
    evidence: unknown[]
    status: string
    decided_by: string | null
    decided_at: number | null
    decision_reason: string | null
    applied_changeset_id: string | null
    proposal_id: string | null
    proposal_status: string | null
    proposal_task_id: string | null
    task_state: string | null
    task_sessions: string[] | null
    acceptance_id: string | null
    acceptance_status: string | null
    reverted_at: number | null
    created_at: number
  }>(
    `SELECT c.id, c.source_id, s.kind AS source_kind, s.name AS source_name,
            c.window_id, w.subject_id, w.subject_kind, w.session_id AS monitor_session_id,
            c.kind, c.title, c.payload, c.confidence, c.evidence, c.status,
            c.decided_by, c.decided_at, c.decision_reason, c.applied_changeset_id, c.proposal_id,
            p.status AS proposal_status, p.task_id AS proposal_task_id,
            t.state AS task_state, t.session_ids AS task_sessions,
            a.id AS acceptance_id, a.status AS acceptance_status,
            cs.reverted_at,
            c.created_at
       FROM candidates c
       LEFT JOIN information_sources s ON s.id = c.source_id
       LEFT JOIN source_windows w ON w.id = c.window_id
       LEFT JOIN proposals p ON p.id = c.proposal_id
       LEFT JOIN tasks t ON t.id = p.task_id
       LEFT JOIN LATERAL (SELECT id, status FROM acceptances WHERE proposal_id = p.id ORDER BY created_at DESC LIMIT 1) a ON p.id IS NOT NULL
       LEFT JOIN changesets cs ON cs.id = c.applied_changeset_id
      ORDER BY c.created_at ASC`,
  )).rows

  // Match derived todos created from superseded task candidates (same source_id + window_id + title, created after task)
  const taskByKey = new Map<string, typeof candRows[number]>()
  const derivedTodoByTask = new Map<string, string>()
  const parentTaskByTodo = new Map<string, string>()
  for (const c of candRows) {
    if (c.kind === 'task') {
      taskByKey.set(`${c.source_id}\u0000${c.window_id ?? ''}\u0000${c.title}`, c)
    } else if (c.kind === 'todo') {
      const parent = taskByKey.get(`${c.source_id}\u0000${c.window_id ?? ''}\u0000${c.title}`)
      if (parent && parent.status === 'superseded' && Number(c.created_at) >= Number(parent.created_at)) {
        derivedTodoByTask.set(parent.id, c.id)
        parentTaskByTodo.set(c.id, parent.id)
      }
    }
  }

  for (const c of candRows) {
    const parentId = parentTaskByTodo.get(c.id) ?? null
    const derivedTodoId = derivedTodoByTask.get(c.id) ?? null
    const originKind: MonitorOriginKind = parentId ? 'derived_from_task' : 'monitor'
    const disposition = inferHistoricalDisposition({
      kind: c.kind,
      status: c.status,
      decided_by: c.decided_by,
      decision_reason: c.decision_reason,
      proposal_id: c.proposal_id,
      hasDerivedTodo: derivedTodoId !== null,
    })
    const targetPath = typeof (c.payload as { target?: { path?: unknown } } | null)?.target?.path === 'string'
      ? String((c.payload as { target: { path: string } }).target.path)
      : null
    const execSession = Array.isArray(c.task_sessions) && c.task_sessions.length > 0 ? c.task_sessions[0] ?? null : null
    const evalLatency = c.decided_at !== null ? Math.max(0, Number(c.decided_at) - Number(c.created_at)) : null

    const ins = await db.query(
      `INSERT INTO analytics_monitor_items(
         candidate_id, parent_candidate_id, source_id, source_kind, source_name,
         subject_id, subject_kind, window_id, monitor_session_id,
         kind, origin_kind, title, confidence, evidence_snapshot,
         disposition, raw_status, decided_by, resolution_summary, resolution_doc_path,
         derived_todo_candidate_id, proposal_id, proposal_status, task_id, task_state,
         execution_session_id, acceptance_id, acceptance_status,
         applied_changeset_id, reverted_at, created_at, resolved_at, evaluation_latency_ms, updated_at
       ) VALUES (
         $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::jsonb,
         $15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,$30,$31,$32,$33
       )
       ON CONFLICT (candidate_id) DO UPDATE SET
         proposal_status = COALESCE(EXCLUDED.proposal_status, analytics_monitor_items.proposal_status),
         task_id = COALESCE(analytics_monitor_items.task_id, EXCLUDED.task_id),
         task_state = COALESCE(EXCLUDED.task_state, analytics_monitor_items.task_state),
         execution_session_id = COALESCE(analytics_monitor_items.execution_session_id, EXCLUDED.execution_session_id),
         acceptance_id = COALESCE(analytics_monitor_items.acceptance_id, EXCLUDED.acceptance_id),
         acceptance_status = COALESCE(EXCLUDED.acceptance_status, analytics_monitor_items.acceptance_status),
         reverted_at = COALESCE(analytics_monitor_items.reverted_at, EXCLUDED.reverted_at),
         updated_at = EXCLUDED.updated_at`,
      [
        c.id, parentId, c.source_id, c.source_kind, c.source_name,
        c.subject_id, c.subject_kind, c.window_id, c.monitor_session_id,
        c.kind, originKind, cleanText(c.title, 500) ?? c.title.slice(0, 500), c.confidence, JSON.stringify(cleanEvidence(c.evidence)),
        disposition, c.status, c.decided_by, cleanText(c.decision_reason, 4_000), targetPath,
        derivedTodoId, c.proposal_id, c.proposal_status, c.proposal_task_id, c.task_state,
        execSession, c.acceptance_id, c.acceptance_status,
        c.applied_changeset_id, c.reverted_at ? Number(c.reverted_at) : null,
        Number(c.created_at), c.decided_at ? Number(c.decided_at) : null, evalLatency, now,
      ],
    )
    out.monitorItems += ins.rowCount ?? 0

    if (c.kind === 'doc_patch' || c.kind === 'todo') {
      const category: ApprovalCategory = c.kind === 'doc_patch' ? 'candidate_doc_patch' : 'candidate_todo'
      const approvalStatus: ApprovalStatus = c.status === 'applied'
        ? (c.decided_by === 'system' ? 'auto_approved' : 'approved')
        : c.status === 'rejected' ? 'rejected'
          : c.status === 'expired' ? 'expired'
            : 'pending'
      await db.query(
        `INSERT INTO analytics_approvals(
           id, source_key, category, status, raw_decision, decided_by, note, reason,
           title, action, detail, monitor_session_id, source_id, window_id, candidate_id, changeset_id,
           segment_snapshot, metadata, requested_at, decided_at, latency_ms, updated_at
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb,$18::jsonb,$19,$20,$21,$22)
         ON CONFLICT (source_key) DO NOTHING`,
        [
          newId('apvrec'),
          `${category}:${c.id}`,
          category,
          approvalStatus,
          c.status === 'applied' ? (c.decided_by === 'system' ? 'auto_apply' : 'approve') : c.status === 'rejected' ? 'reject' : null,
          c.decided_by,
          c.decided_by === 'user' ? cleanText(c.decision_reason, 4_000) : null,
          cleanText(c.decision_reason, 4_000),
          cleanText(c.title, 500),
          targetPath,
          cleanText(String((c.payload as { why?: unknown } | null)?.why ?? ''), 2_000),
          c.monitor_session_id,
          c.source_id,
          c.window_id,
          c.id,
          c.applied_changeset_id,
          JSON.stringify({ evidence: cleanEvidence(c.evidence) }),
          JSON.stringify({ originKind, parentCandidateId: parentId, backfilled: true, ...(c.reverted_at ? { revertedAt: Number(c.reverted_at) } : {}) }),
          Number(c.created_at),
          c.decided_at ? Number(c.decided_at) : null,
          evalLatency,
          now,
        ],
      )
    }
  }

  // 3) Proposals -> analytics_approvals (Gate 1)
  const propRows = (await db.query<{
    id: string; candidate_id: string | null; title: string; risk: string; target: Record<string, unknown>
    side_effects: unknown[]; evidence: unknown[] | null; status: string; task_id: string | null
    rejection_reason: string | null; decision_note: string | null; acceptance_mode: string
    created_at: number; updated_at: number
    source_id: string | null; window_id: string | null; monitor_session_id: string | null
    task_sessions: string[] | null
  }>(
    `SELECT p.*, c.source_id, c.window_id, w.session_id AS monitor_session_id, t.session_ids AS task_sessions
       FROM proposals p
       LEFT JOIN candidates c ON c.id = p.candidate_id
       LEFT JOIN source_windows w ON w.id = c.window_id
       LEFT JOIN tasks t ON t.id = p.task_id`,
  )).rows

  for (const p of propRows) {
    const status: ApprovalStatus = p.status === 'rejected' ? 'rejected'
      : p.status === 'deferred' ? 'deferred'
        : p.status === 'pending' || p.status === 'draft' ? 'pending'
          : 'approved'
    const rawDecision = status === 'approved' ? 'approve' : status === 'rejected' ? 'reject' : status === 'deferred' ? 'defer' : null
    const execSession = (Array.isArray(p.task_sessions) && p.task_sessions[0]) || (typeof p.target?.['sessionId'] === 'string' ? p.target['sessionId'] : null)
    const decidedAt = status === 'pending' ? null : Number(p.updated_at)
    const latency = decidedAt !== null ? Math.max(0, decidedAt - Number(p.created_at)) : null
    const ins = await db.query(
      `INSERT INTO analytics_approvals(
         id, source_key, category, status, raw_decision, decided_by, note, reason,
         title, action, risk, session_id, monitor_session_id,
         device_id, agent_id, model, effort, source_id, window_id, candidate_id, proposal_id, task_id,
         segment_snapshot, metadata, requested_at, decided_at, latency_ms, updated_at
       ) VALUES ($1,$2,'proposal_gate1',$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22::jsonb,$23::jsonb,$24,$25,$26,$27)
       ON CONFLICT (source_key) DO NOTHING`,
      [
        newId('apvrec'),
        `proposal_gate1:${p.id}`,
        status,
        rawDecision,
        status === 'pending' ? null : 'user',
        cleanText(p.decision_note, 4_000),
        cleanText(p.rejection_reason, 4_000),
        cleanText(p.title, 500),
        typeof p.target?.['mode'] === 'string' ? `proposal:${p.target['mode']}` : 'proposal',
        p.risk,
        execSession,
        p.monitor_session_id,
        typeof p.target?.['deviceId'] === 'string' ? p.target['deviceId'] : null,
        typeof p.target?.['agentId'] === 'string' ? p.target['agentId'] : null,
        typeof p.target?.['model'] === 'string' ? p.target['model'] : null,
        typeof p.target?.['effort'] === 'string' ? p.target['effort'] : null,
        p.source_id,
        p.window_id,
        p.candidate_id,
        p.id,
        p.task_id,
        JSON.stringify({ evidence: cleanEvidence(p.evidence ?? []) }),
        JSON.stringify({ sideEffects: p.side_effects ?? [], acceptanceMode: p.acceptance_mode, backfilled: true, decisionHistory: [] }),
        Number(p.created_at),
        decidedAt,
        latency,
        now,
      ],
    )
    out.proposals += ins.rowCount ?? 0
  }

  // 4) Acceptances -> analytics_approvals (Gate 2; standalone review_request acceptances live under task_review)
  const accRows = (await db.query<{
    id: string; proposal_id: string; task_id: string | null; status: string; summary: string | null
    decided_by: string | null; decided_at: number | null; reason: string | null; decision_note: string | null; created_at: number
    candidate_id: string | null; prop_title: string | null; prop_risk: string | null
    task_sessions: string[] | null; task_agent: string | null; task_device: string | null
  }>(
    `SELECT a.*, p.candidate_id, COALESCE(a.title, p.title) AS prop_title, p.risk AS prop_risk,
            t.session_ids AS task_sessions, t.agent_id AS task_agent, t.device_id AS task_device
       FROM acceptances a
       LEFT JOIN proposals p ON p.id = a.proposal_id
       LEFT JOIN tasks t ON t.id = COALESCE(a.task_id, p.task_id)
      WHERE a.proposal_id IS NOT NULL`,
  )).rows

  for (const a of accRows) {
    const status: ApprovalStatus = a.status === 'accepted'
      ? (a.decided_by === 'system' ? 'auto_approved' : 'approved')
      : a.status === 'rejected' ? 'rejected' : 'pending'
    const execSession = Array.isArray(a.task_sessions) && a.task_sessions[0] ? a.task_sessions[0] : null
    const latency = a.decided_at !== null ? Math.max(0, Number(a.decided_at) - Number(a.created_at)) : null
    const ins = await db.query(
      `INSERT INTO analytics_approvals(
         id, source_key, category, status, raw_decision, decided_by, note, reason,
         title, action, detail, risk, session_id, device_id, agent_id,
         candidate_id, proposal_id, acceptance_id, task_id, metadata,
         requested_at, decided_at, latency_ms, updated_at
       ) VALUES ($1,$2,'acceptance_gate2',$3,$4,$5,$6,$7,$8,'delivery_acceptance',$9,$10,$11,$12,$13,$14,$15,$16,$17,$18::jsonb,$19,$20,$21,$22)
       ON CONFLICT (source_key) DO NOTHING`,
      [
        newId('apvrec'),
        `acceptance_gate2:${a.id}`,
        status,
        a.status === 'accepted' ? (a.decided_by === 'system' ? 'auto_accept' : 'accept') : a.status === 'rejected' ? 'reject' : null,
        a.decided_by,
        cleanText(a.decision_note, 4_000),
        cleanText(a.reason, 4_000),
        cleanText(a.prop_title, 500),
        cleanText(a.summary, 2_000),
        a.prop_risk,
        execSession,
        a.task_device,
        a.task_agent,
        a.candidate_id,
        a.proposal_id,
        a.id,
        a.task_id,
        JSON.stringify({ backfilled: true }),
        Number(a.created_at),
        a.decided_at ? Number(a.decided_at) : null,
        latency,
        now,
      ],
    )
    out.acceptances += ins.rowCount ?? 0
  }

  // 5) Sync reverted changesets onto analytics tables
  const revSync = await db.query(
    `UPDATE analytics_monitor_items m
        SET reverted_at = cs.reverted_at, updated_at = $1
       FROM changesets cs
      WHERE m.applied_changeset_id = cs.id AND cs.reverted_at IS NOT NULL AND m.reverted_at IS NULL`,
    [now],
  )
  out.revertsSynced = revSync.rowCount ?? 0

  log?.debug({ backfill: out }, 'analytics historical backfill completed')
  return out
}

// ── Anonymization helper for future volunteer uploads ────────────────────────────────────────────────────────

interface Anonymizer {
  id(prefix: string, raw: string | null): string | null
  agent(raw: string | null): string | null
  text(raw: string | null): string | null
  value(v: unknown): unknown
}

function makeAnonymizer(salt: string, stripFreeText: boolean): Anonymizer {
  const hashId = (prefix: string, raw: string | null): string | null => {
    if (raw === null || raw === '') return null
    const digest = createHmac('sha256', salt).update(`${prefix}:${raw}`).digest('hex').slice(0, 12)
    return `${prefix}_${digest}`
  }
  const redactText = (raw: string | null): string | null => {
    if (raw === null) return null
    if (!stripFreeText) return raw
    return `[redacted:${String(raw.length)} chars]`
  }
  const transformValue = (v: unknown): unknown => {
    if (v === null || v === undefined) return v
    if (typeof v === 'string') return stripFreeText ? `[redacted:${String(v.length)} chars]` : v
    if (Array.isArray(v)) return v.map(transformValue)
    if (typeof v === 'object') {
      const out: Record<string, unknown> = {}
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        if (typeof val === 'string' && (k.endsWith('Id') || k === 'id' || k === 'externalId' || k === 'sourceId' || k === 'subjectId')) {
          out[k] = hashId(k.slice(0, 3).toLowerCase(), val)
        } else if (typeof val === 'string' && (k === 'quote' || k === 'userQuery' || k === 'agentBefore' || k === 'userReply' || k === 'inputPreview' || k === 'title' || k === 'text' || k === 'note' || k === 'reason')) {
          out[k] = redactText(val)
        } else {
          out[k] = transformValue(val)
        }
      }
      return out
    }
    return v
  }
  return {
    id: hashId,
    agent: (raw) => (raw === null ? null : KNOWN_STANDARD_AGENTS.has(raw) ? raw : hashId('ag', raw)),
    text: redactText,
    value: transformValue,
  }
}

// ── Summary Builder ──────────────────────────────────────────────────────────────────────────────────────────

function rangeClause(col: string, fromAt: number | null, toAt: number | null, args: unknown[]): string {
  const parts: string[] = []
  if (fromAt !== null) { args.push(fromAt); parts.push(`${col} >= $${String(args.length)}`) }
  if (toAt !== null) { args.push(toAt); parts.push(`${col} < $${String(args.length)}`) }
  return parts.length > 0 ? parts.join(' AND ') : 'TRUE'
}

export async function buildSummary(db: Db, opts: BuildSummaryOptions = {}): Promise<SummaryReport> {
  const now = opts.now ?? Date.now()
  const fromAt = opts.fromAt ?? null
  const toAt = opts.toAt ?? null
  const timezone = opts.timezone ?? await resolveTimezone(db)
  const meta = await ensureInstanceMeta(db, now)
  const includeRecords = opts.includeRecords !== false
  const maxRecords = Math.min(Math.max(opts.maxRecords ?? 2_000, 0), 10_000)
  const anonymize = opts.anonymize === true
  const stripFreeText = opts.stripFreeText === true
  const anon = anonymize ? makeAnonymizer(opts.anonymizeSalt ?? meta.salt, stripFreeText) : null

  // ── 1) Devices ────────────────────────────────────────────────────────────────────────────────────────────
  const devRows = (await db.query<{ platform: string; revoked_at: number | null; info: { internal?: boolean } | null }>(
    `SELECT platform, revoked_at, info FROM devices`,
  )).rows.filter((d) => d.info?.internal !== true)
  const devByPlatform: Record<string, number> = {}
  let devActive = 0
  for (const d of devRows) {
    devByPlatform[d.platform] = (devByPlatform[d.platform] ?? 0) + 1
    if (d.revoked_at === null) devActive++
  }

  // ── 2) Sessions ───────────────────────────────────────────────────────────────────────────────────────────
  const sArgs: unknown[] = []
  const sWhere = rangeClause('created_at', fromAt, toAt, sArgs)
  const sessRows = (await db.query<{
    id: string; agent_id: string; started_by: string; permission_mode: string; state: string; worker: boolean; created_at: number
  }>(`SELECT id, agent_id, started_by, permission_mode, state, worker, created_at FROM sessions WHERE kind='normal' AND ${sWhere}`, sArgs)).rows

  const sessByStartedBy: Record<string, number> = {}
  const sessByAgent: Record<string, number> = {}
  const sessByPerm: Record<string, number> = {}
  const sessByState: Record<string, number> = {}
  let sessWorker = 0
  for (const s of sessRows) {
    if (s.worker) sessWorker++
    sessByStartedBy[s.started_by] = (sessByStartedBy[s.started_by] ?? 0) + 1
    const agKey = anon ? (anon.agent(s.agent_id) ?? 'unknown') : s.agent_id
    sessByAgent[agKey] = (sessByAgent[agKey] ?? 0) + 1
    sessByPerm[s.permission_mode] = (sessByPerm[s.permission_mode] ?? 0) + 1
    sessByState[s.state] = (sessByState[s.state] ?? 0) + 1
  }

  const slArgs: unknown[] = []
  const slWhere = rangeClause('occurred_at', fromAt, toAt, slArgs)
  const sessLifecycle = (await db.query<{ event_type: string; n: string }>(
    `SELECT event_type, count(*)::text AS n FROM analytics_events WHERE domain='session' AND ${slWhere} GROUP BY event_type`,
    slArgs,
  )).rows
  const lifecycleCounts = new Map(sessLifecycle.map((r) => [r.event_type, Number(r.n)]))

  // ── 3) Turns & Tokens ─────────────────────────────────────────────────────────────────────────────────────
  const tArgs: unknown[] = []
  const tWhere = rangeClause('COALESCE(ended_at, started_at, 0)', fromAt, toAt, tArgs)
  const digestTurns = (await db.query<{ outcome: string; query_origin: string | null; started_at: number | null; ended_at: number | null }>(
    `SELECT outcome, query_origin, started_at, ended_at FROM session_digest_entry WHERE ${tWhere}`,
    tArgs,
  )).rows

  const turnsByOutcome: Record<string, number> = {}
  const turnsByOrigin: Record<string, number> = {}
  const turnDurations: number[] = []
  let totalTurns = digestTurns.length

  if (digestTurns.length > 0) {
    for (const t of digestTurns) {
      turnsByOutcome[t.outcome] = (turnsByOutcome[t.outcome] ?? 0) + 1
      const origin = t.query_origin ?? 'unknown'
      turnsByOrigin[origin] = (turnsByOrigin[origin] ?? 0) + 1
      if (t.started_at !== null && t.ended_at !== null && Number(t.ended_at) >= Number(t.started_at)) {
        turnDurations.push(Number(t.ended_at) - Number(t.started_at))
      }
    }
  } else {
    // Fallback to analytics_events turn_ended when digest worker didn't capture (e.g. worker sessions / unit tests)
    const teArgs: unknown[] = []
    const teWhere = rangeClause('occurred_at', fromAt, toAt, teArgs)
    const teRows = (await db.query<{ outcome: string | null; payload: Record<string, unknown> }>(
      `SELECT outcome, payload FROM analytics_events WHERE domain='session' AND event_type='session.turn_ended' AND ${teWhere}`,
      teArgs,
    )).rows
    totalTurns = teRows.length
    for (const r of teRows) {
      const o = r.outcome ?? 'done'
      turnsByOutcome[o] = (turnsByOutcome[o] ?? 0) + 1
      const dur = typeof r.payload?.['durationMs'] === 'number' ? r.payload['durationMs'] : null
      if (dur !== null && dur >= 0) turnDurations.push(dur)
    }
  }

  const uArgs: unknown[] = []
  const uWhere = rangeClause('received_at', fromAt, toAt, uArgs)
  const tokRow = (await db.query<{ tin: string; tout: string; treas: string; tcr: string; tcw: string }>(
    `SELECT
       COALESCE(SUM(COALESCE((payload->'usage'->'tokens'->>'input')::bigint, 0)), 0)::text AS tin,
       COALESCE(SUM(COALESCE((payload->'usage'->'tokens'->>'output')::bigint, 0)), 0)::text AS tout,
       COALESCE(SUM(COALESCE((payload->'usage'->'tokens'->>'reasoning')::bigint, 0)), 0)::text AS treas,
       COALESCE(SUM(COALESCE((payload->'usage'->'tokens'->>'cacheRead')::bigint, 0)), 0)::text AS tcr,
       COALESCE(SUM(COALESCE((payload->'usage'->'tokens'->>'cacheWrite')::bigint, 0)), 0)::text AS tcw
     FROM session_events
    WHERE kind = 'usage' AND ${uWhere}`,
    uArgs,
  )).rows[0]

  // ── 4) Sources ────────────────────────────────────────────────────────────────────────────────────────────
  const srcRows = (await db.query<{ kind: string }>(`SELECT kind FROM information_sources`)).rows
  const srcByKind: Record<string, number> = {}
  for (const s of srcRows) srcByKind[s.kind] = (srcByKind[s.kind] ?? 0) + 1
  const seArgs: unknown[] = []
  const seWhere = rangeClause('received_at', fromAt, toAt, seArgs)
  const srcEvCount = Number((await db.query<{ n: string }>(`SELECT count(*)::text AS n FROM source_events WHERE ${seWhere}`, seArgs)).rows[0]?.n ?? 0)

  // ── 5) Documents & Reverts ────────────────────────────────────────────────────────────────────────────────
  const docCount = Number((await db.query<{ n: string }>(`SELECT count(*)::text AS n FROM documents`)).rows[0]?.n ?? 0)
  const csArgs: unknown[] = []
  const csWhere = rangeClause('created_at', fromAt, toAt, csArgs)
  const csRows = (await db.query<{ session: string; reverts_id: string | null; reverted_at: number | null; created_at: number }>(
    `SELECT session, reverts_id, reverted_at, created_at FROM changesets WHERE ${csWhere}`,
    csArgs,
  )).rows
  const csByAuthor: Record<string, number> = {}
  const revByAuthor: Record<string, number> = {}
  let totalNonRevertCs = 0
  let totalRevertedCs = 0
  const authorGroupOf = (session: string): string => {
    if (session === 'extract') return 'extract'
    if (session === 'system') return 'system'
    if (session === 'ui' || session === 'human' || session === 'user') return 'human'
    if (session.startsWith('ses_') || session.startsWith('agent:') || session === 'chief' || session === 'vault-files') return 'agent'
    return 'other'
  }
  for (const c of csRows) {
    if (c.reverts_id !== null) continue
    totalNonRevertCs++
    const g = authorGroupOf(c.session)
    csByAuthor[g] = (csByAuthor[g] ?? 0) + 1
    if (c.reverted_at !== null) {
      totalRevertedCs++
      revByAuthor[g] = (revByAuthor[g] ?? 0) + 1
    }
  }
  const revertRateByAuthor: Record<string, number | null> = {}
  for (const [g, n] of Object.entries(csByAuthor)) {
    revertRateByAuthor[g] = safeRate(revByAuthor[g] ?? 0, n)
  }

  const dfArgs: unknown[] = []
  const dfWhere = rangeClause('occurred_at', fromAt, toAt, dfArgs)
  const docFailRows = (await db.query<{ outcome: string | null; n: string }>(
    `SELECT outcome, count(*)::text AS n FROM analytics_events WHERE domain='doc' AND event_type='doc.commit_failed' AND ${dfWhere} GROUP BY outcome`,
    dfArgs,
  )).rows
  const docFailByCode: Record<string, number> = {}
  let docFailTotal = 0
  for (const r of docFailRows) {
    const code = r.outcome ?? 'E_UNKNOWN'
    const n = Number(r.n)
    docFailByCode[code] = n
    docFailTotal += n
  }

  // ── 6) Approvals (Unified Traceable Ledger) ───────────────────────────────────────────────────────────────
  const apArgs: unknown[] = []
  const apWhere = rangeClause('requested_at', fromAt, toAt, apArgs)
  const rawApprovals = (await db.query<{
    id: string; category: ApprovalCategory; status: ApprovalStatus; raw_decision: string | null; decided_by: string | null
    note: string | null; reason: string | null; reply_delivery: string | null; edited_by_user: boolean
    title: string | null; action: string | null; detail: string | null; risk: string | null
    session_id: string | null; chief_session_id: string | null; monitor_session_id: string | null
    device_id: string | null; agent_id: string | null; agent_kind: string | null; model: string | null; effort: string | null
    request_id: string | null; call_id: string | null; source_id: string | null; window_id: string | null
    candidate_id: string | null; proposal_id: string | null; acceptance_id: string | null; task_id: string | null; changeset_id: string | null
    turn_number: number | null; request_seq: number | null; resolved_seq: number | null; segment_from_seq: number | null; segment_to_seq: number | null
    segment_snapshot: Record<string, unknown>; metadata: Record<string, unknown>
    requested_at: number; decided_at: number | null; latency_ms: number | null
  }>(
    `SELECT * FROM analytics_approvals WHERE ${apWhere} ORDER BY requested_at DESC, id DESC`,
    apArgs,
  )).rows

  const mappedApprovals: ApprovalTraceRecord[] = rawApprovals.map((r) => {
    const rawMeta = (r.metadata && typeof r.metadata === 'object' ? r.metadata : {}) as Record<string, unknown>
    const rawHistory = Array.isArray(rawMeta['decisionHistory']) ? (rawMeta['decisionHistory'] as Array<Record<string, unknown>>) : []
    const decisionHistory = anon
      ? rawHistory.map((h) => ({ ...h, ...(typeof h['note'] === 'string' ? { note: anon.text(h['note']) } : {}), ...(typeof h['reason'] === 'string' ? { reason: anon.text(h['reason']) } : {}) }))
      : rawHistory
    const segmentSnapshot = (r.segment_snapshot && typeof r.segment_snapshot === 'object')
      ? (anon ? (anon.value(r.segment_snapshot) as Record<string, unknown>) : r.segment_snapshot)
      : {}
    return {
      id: anon ? (anon.id('apv', r.id) ?? r.id) : r.id,
      category: r.category,
      status: r.status,
      rawDecision: r.raw_decision,
      decidedBy: r.decided_by,
      note: anon ? anon.text(r.note) : r.note,
      reason: anon ? anon.text(r.reason) : r.reason,
      replyDelivery: r.reply_delivery,
      editedByUser: r.edited_by_user === true,
      title: anon ? anon.text(r.title) : r.title,
      action: r.action,
      detail: anon ? anon.text(r.detail) : r.detail,
      risk: r.risk,
      requestedAt: Number(r.requested_at),
      decidedAt: r.decided_at !== null ? Number(r.decided_at) : null,
      latencyMs: r.latency_ms !== null ? Number(r.latency_ms) : null,
      trace: {
        sessionId: anon ? anon.id('ses', r.session_id) : r.session_id,
        chiefSessionId: anon ? anon.id('ses', r.chief_session_id) : r.chief_session_id,
        monitorSessionId: anon ? anon.id('ses', r.monitor_session_id) : r.monitor_session_id,
        deviceId: anon ? anon.id('dev', r.device_id) : r.device_id,
        agentId: anon ? anon.agent(r.agent_id) : r.agent_id,
        agentKind: r.agent_kind,
        model: r.model,
        effort: r.effort,
        requestId: anon ? anon.id('req', r.request_id) : r.request_id,
        callId: anon ? anon.id('call', r.call_id) : r.call_id,
        turnNumber: r.turn_number !== null ? Number(r.turn_number) : null,
        requestSeq: r.request_seq !== null ? Number(r.request_seq) : null,
        resolvedSeq: r.resolved_seq !== null ? Number(r.resolved_seq) : null,
        segmentFromSeq: r.segment_from_seq !== null ? Number(r.segment_from_seq) : null,
        segmentToSeq: r.segment_to_seq !== null ? Number(r.segment_to_seq) : null,
        segmentSnapshot,
        sourceId: anon ? anon.id('src', r.source_id) : r.source_id,
        windowId: anon ? anon.id('win', r.window_id) : r.window_id,
        candidateId: anon ? anon.id('cand', r.candidate_id) : r.candidate_id,
        proposalId: anon ? anon.id('prop', r.proposal_id) : r.proposal_id,
        acceptanceId: anon ? anon.id('acc', r.acceptance_id) : r.acceptance_id,
        taskId: anon ? anon.id('tk', r.task_id) : r.task_id,
        changesetId: anon ? anon.id('cs', r.changeset_id) : r.changeset_id,
      },
      decisionHistory,
      metadata: anon ? (anon.value(rawMeta) as Record<string, unknown>) : rawMeta,
    }
  })

  const approvalTotals = summarizeApprovalGroup(mappedApprovals)
  const byCategoryMap = new Map<string, ApprovalTraceRecord[]>()
  const byAgentMap = new Map<string, ApprovalTraceRecord[]>()
  const byRawDecision: Record<string, number> = {}
  const remarksOnApprove: ApprovalRemarkEntry[] = []
  const remarksOnReject: ApprovalRemarkEntry[] = []
  const remarksOnDefer: ApprovalRemarkEntry[] = []

  for (const r of mappedApprovals) {
    const catList = byCategoryMap.get(r.category) ?? []
    catList.push(r)
    byCategoryMap.set(r.category, catList)

    const agKey = r.trace.agentId ?? 'unassigned'
    const agList = byAgentMap.get(agKey) ?? []
    agList.push(r)
    byAgentMap.set(agKey, agList)

    if (r.rawDecision) byRawDecision[r.rawDecision] = (byRawDecision[r.rawDecision] ?? 0) + 1

    const hasRemark = Boolean((r.note && r.note.trim() !== '') || (r.decidedBy === 'user' && r.reason && r.reason.trim() !== ''))
    if (hasRemark) {
      const entry: ApprovalRemarkEntry = {
        approvalId: r.id,
        category: r.category,
        status: r.status,
        rawDecision: r.rawDecision,
        decidedBy: r.decidedBy,
        note: r.note,
        reason: r.reason,
        replyDelivery: r.replyDelivery,
        at: r.decidedAt,
        sessionId: r.trace.sessionId,
        turnNumber: r.trace.turnNumber,
        seqRange: (r.trace.segmentFromSeq !== null || r.trace.segmentToSeq !== null)
          ? [r.trace.segmentFromSeq, r.trace.segmentToSeq]
          : null,
        agentId: r.trace.agentId,
        action: r.action,
        candidateId: r.trace.candidateId,
        proposalId: r.trace.proposalId,
        taskId: r.trace.taskId,
      }
      if (r.status === 'approved' || r.status === 'auto_approved') remarksOnApprove.push(entry)
      else if (r.status === 'rejected') remarksOnReject.push(entry)
      else if (r.status === 'deferred') remarksOnDefer.push(entry)
    }
    // Also capture earlier defer/reject remarks from decisionHistory if a proposal was deferred before later being approved!
    for (const h of r.decisionHistory) {
      if (h['action'] === 'defer' && r.status !== 'deferred') {
        const hNote = typeof h['note'] === 'string' && h['note'].trim() !== '' ? h['note'] : null
        const hReason = typeof h['reason'] === 'string' && h['reason'].trim() !== '' ? h['reason'] : null
        if (hNote || hReason) {
          remarksOnDefer.push({
            approvalId: r.id,
            category: r.category,
            status: 'deferred',
            rawDecision: 'defer',
            decidedBy: 'user',
            note: hNote,
            reason: hReason,
            replyDelivery: null,
            at: typeof h['at'] === 'number' ? h['at'] : null,
            sessionId: r.trace.sessionId,
            turnNumber: r.trace.turnNumber,
            seqRange: null,
            agentId: r.trace.agentId,
            action: r.action,
            candidateId: r.trace.candidateId,
            proposalId: r.trace.proposalId,
            taskId: r.trace.taskId,
          })
        }
      }
    }
  }

  const approvalsByCategory: Record<string, ApprovalCategorySummary> = {}
  for (const [k, list] of byCategoryMap) approvalsByCategory[k] = summarizeApprovalGroup(list)
  const approvalsByAgent: Record<string, ApprovalCategorySummary> = {}
  for (const [k, list] of byAgentMap) approvalsByAgent[k] = summarizeApprovalGroup(list)

  // ── 7) Monitor Pipeline & Task Funnel ─────────────────────────────────────────────────────────────────────
  const wArgs: unknown[] = []
  const wWhere = rangeClause('w.closed_at', fromAt, toAt, wArgs)
  const winRows = (await db.query<{
    id: string; source_id: string; source_kind: string | null; state: string; closed_reason: string
    session_id: string | null; closed_at: number; processed_at: number | null; last_error: string | null
  }>(
    `SELECT w.id, w.source_id, s.kind AS source_kind, w.state, w.closed_reason, w.session_id, w.closed_at, w.processed_at, w.last_error
       FROM source_windows w LEFT JOIN information_sources s ON s.id = w.source_id
      WHERE ${wWhere}`,
    wArgs,
  )).rows

  const winByState: Record<string, number> = {}
  const winByClosedReason: Record<string, number> = {}
  const winBySourceKind: Record<string, number> = {}
  let winWithWorker = 0
  for (const w of winRows) {
    winByState[w.state] = (winByState[w.state] ?? 0) + 1
    winByClosedReason[w.closed_reason] = (winByClosedReason[w.closed_reason] ?? 0) + 1
    if (w.source_kind) winBySourceKind[w.source_kind] = (winBySourceKind[w.source_kind] ?? 0) + 1
    if (w.session_id) winWithWorker++
  }

  const wsArgs: unknown[] = []
  const wsWhere = rangeClause('occurred_at', fromAt, toAt, wsArgs)
  const skipEventRows = (await db.query<{ window_id: string | null; source_id: string | null; session_id: string | null; note: string | null; occurred_at: number }>(
    `SELECT window_id, source_id, session_id, note, occurred_at
       FROM analytics_events
      WHERE domain='monitor' AND event_type='window.skipped' AND ${wsWhere}
      ORDER BY occurred_at DESC LIMIT 500`,
    wsArgs,
  )).rows

  const erArgs: unknown[] = []
  const erWhere = rangeClause('started_at', fromAt, toAt, erArgs)
  const runRows = (await db.query<{ stage: string; outcome: string | null; tokens_in: number; tokens_out: number }>(
    `SELECT stage, outcome, tokens_in, tokens_out FROM extraction_runs WHERE ${erWhere}`,
    erArgs,
  )).rows
  const runsByStage: Record<string, number> = {}
  const runsByOutcome: Record<string, number> = {}
  let runTokensIn = 0
  let runTokensOut = 0
  for (const r of runRows) {
    runsByStage[r.stage] = (runsByStage[r.stage] ?? 0) + 1
    const o = r.outcome ?? 'unknown'
    runsByOutcome[o] = (runsByOutcome[o] ?? 0) + 1
    runTokensIn += Number(r.tokens_in)
    runTokensOut += Number(r.tokens_out)
  }

  const cwRejArgs: unknown[] = []
  const cwRejWhere = rangeClause('occurred_at', fromAt, toAt, cwRejArgs)
  const cwRejRows = (await db.query<{ outcome: string | null; n: string }>(
    `SELECT outcome, count(*)::text AS n FROM analytics_events WHERE domain='monitor' AND event_type='candidate.write_rejected' AND ${cwRejWhere} GROUP BY outcome`,
    cwRejArgs,
  )).rows
  const cwRejByCode: Record<string, number> = {}
  let cwRejTotal = 0
  for (const r of cwRejRows) {
    const code = r.outcome ?? 'unknown'
    const n = Number(r.n)
    cwRejByCode[code] = n
    cwRejTotal += n
  }

  const miArgs: unknown[] = []
  const miWhere = rangeClause('created_at', fromAt, toAt, miArgs)
  const rawMonitorItems = (await db.query<{
    candidate_id: string; parent_candidate_id: string | null; source_id: string; source_kind: string | null; source_name: string | null
    subject_id: string | null; subject_kind: string | null; window_id: string | null; monitor_session_id: string | null
    kind: 'doc_patch' | 'todo' | 'task'; origin_kind: MonitorOriginKind; title: string; confidence: number | null
    evidence_snapshot: unknown[]; disposition: MonitorDisposition; raw_status: string; decided_by: string | null
    resolution_summary: string | null; resolution_doc_path: string | null
    wake_id: number | null; chief_session_id: string | null; chief_seq_from: number | null; chief_seq_to: number | null
    derived_todo_candidate_id: string | null; proposal_id: string | null; proposal_status: string | null
    task_id: string | null; task_state: string | null; execution_session_id: string | null
    acceptance_id: string | null; acceptance_status: string | null; applied_changeset_id: string | null
    reverted_at: number | null; edited_by_user: boolean; created_at: number; resolved_at: number | null; evaluation_latency_ms: number | null
  }>(
    `SELECT * FROM analytics_monitor_items WHERE ${miWhere} ORDER BY created_at DESC, candidate_id DESC`,
    miArgs,
  )).rows

  const itemById = new Map(rawMonitorItems.map((i) => [i.candidate_id, i]))

  const mappedMonitorItems: MonitorItemTraceRecord[] = rawMonitorItems.map((r) => ({
    candidateId: anon ? (anon.id('cand', r.candidate_id) ?? r.candidate_id) : r.candidate_id,
    parentCandidateId: anon ? anon.id('cand', r.parent_candidate_id) : r.parent_candidate_id,
    originKind: r.origin_kind,
    kind: r.kind,
    title: anon ? (anon.text(r.title) ?? '[redacted]') : r.title,
    confidence: r.confidence !== null ? Number(r.confidence) : null,
    disposition: r.disposition,
    rawStatus: r.raw_status,
    decidedBy: r.decided_by,
    resolutionSummary: anon ? anon.text(r.resolution_summary) : r.resolution_summary,
    resolutionDocPath: anon && stripFreeText ? anon.text(r.resolution_doc_path) : r.resolution_doc_path,
    editedByUser: r.edited_by_user === true,
    createdAt: Number(r.created_at),
    resolvedAt: r.resolved_at !== null ? Number(r.resolved_at) : null,
    evaluationLatencyMs: r.evaluation_latency_ms !== null ? Number(r.evaluation_latency_ms) : null,
    trace: {
      sourceId: anon ? (anon.id('src', r.source_id) ?? r.source_id) : r.source_id,
      sourceKind: r.source_kind,
      sourceName: anon ? anon.id('srcname', r.source_name) : r.source_name,
      subjectId: anon ? anon.id('subj', r.subject_id) : r.subject_id,
      subjectKind: r.subject_kind,
      windowId: anon ? anon.id('win', r.window_id) : r.window_id,
      monitorSessionId: anon ? anon.id('ses', r.monitor_session_id) : r.monitor_session_id,
      wakeId: r.wake_id !== null ? Number(r.wake_id) : null,
      chiefSessionId: anon ? anon.id('ses', r.chief_session_id) : r.chief_session_id,
      chiefSeqFrom: r.chief_seq_from !== null ? Number(r.chief_seq_from) : null,
      chiefSeqTo: r.chief_seq_to !== null ? Number(r.chief_seq_to) : null,
      derivedTodoCandidateId: anon ? anon.id('cand', r.derived_todo_candidate_id) : r.derived_todo_candidate_id,
      proposalId: anon ? anon.id('prop', r.proposal_id) : r.proposal_id,
      proposalStatus: r.proposal_status,
      taskId: anon ? anon.id('tk', r.task_id) : r.task_id,
      taskState: r.task_state,
      executionSessionId: anon ? anon.id('ses', r.execution_session_id) : r.execution_session_id,
      acceptanceId: anon ? anon.id('acc', r.acceptance_id) : r.acceptance_id,
      acceptanceStatus: r.acceptance_status,
      appliedChangesetId: anon ? anon.id('cs', r.applied_changeset_id) : r.applied_changeset_id,
      revertedAt: r.reverted_at !== null ? Number(r.reverted_at) : null,
      evidence: Array.isArray(r.evidence_snapshot)
        ? (anon ? (anon.value(r.evidence_snapshot) as unknown[]) : r.evidence_snapshot)
        : [],
    },
  }))

  let totalMonitorProduced = 0
  let totalDerivedFromTask = 0
  const candByKind: Record<string, number> = { task: 0, doc_patch: 0, todo: 0 }

  // Task funnel counters
  const tf = {
    proposedByMonitor: 0,
    pending: 0,
    discardedTotal: 0,
    discardedBySuperAgent: 0,
    infeasibleDiscarded: 0,
    userRejected: 0,
    handledBySuperAgentDirectly: 0,
    convertedToTodoTotal: 0,
    convertedToTodoDirect: 0,
    convertedToTodoPendingCard: 0,
    convertedToTodoOutcomes: { applied: 0, userRejected: 0, pending: 0, reverted: 0 },
    convertedToProposal: 0,
    proposalOutcomes: { pending: 0, approved: 0, dispatchedOrRunning: 0, awaitingAcceptance: 0, done: 0, failed: 0, rejected: 0, deferred: 0 },
    needsReview: 0,
    expired: 0,
  }
  const taskEvalLatencies: number[] = []

  const dp = { proposedByMonitor: 0, pending: 0, userApprovedApplied: 0, autoApplied: 0, userRejected: 0, needsReview: 0, expired: 0, editedBeforeApprove: 0, revertedAfterApply: 0 }
  const dt = { proposedByMonitor: 0, pending: 0, userApprovedApplied: 0, autoApplied: 0, userRejected: 0, needsReview: 0, expired: 0, editedBeforeApprove: 0, revertedAfterApply: 0 }

  for (const r of rawMonitorItems) {
    if (r.origin_kind === 'derived_from_task') {
      totalDerivedFromTask++
      continue
    }
    totalMonitorProduced++
    candByKind[r.kind] = (candByKind[r.kind] ?? 0) + 1

    if (r.kind === 'task') {
      tf.proposedByMonitor++
      if (r.evaluation_latency_ms !== null && r.disposition !== 'pending') taskEvalLatencies.push(Number(r.evaluation_latency_ms))
      switch (r.disposition) {
        case 'pending': tf.pending++; break
        case 'super_agent_done': tf.handledBySuperAgentDirectly++; break
        case 'discarded_by_super_agent': tf.discardedBySuperAgent++; tf.discardedTotal++; break
        case 'infeasible_discarded': tf.infeasibleDiscarded++; tf.discardedTotal++; break
        case 'user_rejected': tf.userRejected++; tf.discardedTotal++; break
        case 'converted_to_todo_direct': {
          tf.convertedToTodoDirect++
          tf.convertedToTodoTotal++
          const child = r.derived_todo_candidate_id ? itemById.get(r.derived_todo_candidate_id) : undefined
          tf.convertedToTodoOutcomes.applied++
          if (r.reverted_at !== null || child?.reverted_at !== null) tf.convertedToTodoOutcomes.reverted++
          break
        }
        case 'converted_to_todo_pending': {
          tf.convertedToTodoPendingCard++
          tf.convertedToTodoTotal++
          const child = r.derived_todo_candidate_id ? itemById.get(r.derived_todo_candidate_id) : undefined
          if (!child || child.disposition === 'pending') tf.convertedToTodoOutcomes.pending++
          else if (child.disposition === 'user_approved_applied' || child.disposition === 'auto_applied') {
            tf.convertedToTodoOutcomes.applied++
            if (child.reverted_at !== null) tf.convertedToTodoOutcomes.reverted++
          } else if (child.disposition === 'user_rejected') {
            tf.convertedToTodoOutcomes.userRejected++
          }
          break
        }
        case 'converted_to_proposal': {
          tf.convertedToProposal++
          const ps = r.proposal_status ?? 'pending'
          if (ps === 'pending' || ps === 'draft') tf.proposalOutcomes.pending++
          else if (ps === 'approved') tf.proposalOutcomes.approved++
          else if (ps === 'dispatched' || ps === 'running') tf.proposalOutcomes.dispatchedOrRunning++
          else if (ps === 'awaiting_acceptance') tf.proposalOutcomes.awaitingAcceptance++
          else if (ps === 'done') tf.proposalOutcomes.done++
          else if (ps === 'failed') tf.proposalOutcomes.failed++
          else if (ps === 'rejected') tf.proposalOutcomes.rejected++
          else if (ps === 'deferred') tf.proposalOutcomes.deferred++
          break
        }
        case 'needs_review': tf.needsReview++; break
        case 'expired': tf.expired++; break
        default: break
      }
    } else if (r.kind === 'doc_patch') {
      dp.proposedByMonitor++
      if (r.disposition === 'pending') dp.pending++
      else if (r.disposition === 'user_approved_applied') { dp.userApprovedApplied++; if (r.edited_by_user) dp.editedBeforeApprove++; if (r.reverted_at !== null) dp.revertedAfterApply++ }
      else if (r.disposition === 'auto_applied') { dp.autoApplied++; if (r.reverted_at !== null) dp.revertedAfterApply++ }
      else if (r.disposition === 'user_rejected') dp.userRejected++
      else if (r.disposition === 'needs_review') dp.needsReview++
      else if (r.disposition === 'expired') dp.expired++
    } else if (r.kind === 'todo') {
      dt.proposedByMonitor++
      if (r.disposition === 'pending') dt.pending++
      else if (r.disposition === 'user_approved_applied') { dt.userApprovedApplied++; if (r.edited_by_user) dt.editedBeforeApprove++; if (r.reverted_at !== null) dt.revertedAfterApply++ }
      else if (r.disposition === 'auto_applied') { dt.autoApplied++; if (r.reverted_at !== null) dt.revertedAfterApply++ }
      else if (r.disposition === 'user_rejected') dt.userRejected++
      else if (r.disposition === 'needs_review') dt.needsReview++
      else if (r.disposition === 'expired') dt.expired++
    }
  }

  const resolvedTasks = tf.proposedByMonitor - tf.pending

  // ── 8) Super Agent: wakes, MCP tools, agent_ask ladder, tasks, periodic reports ───────────────────────────
  const wkArgs: unknown[] = []
  const wkWhere = rangeClause('created_at', fromAt, toAt, wkArgs)
  const wakeRows = (await db.query<{ kind: string; status: string; n: string }>(
    `SELECT kind, status, count(*)::text AS n FROM chief_wakes WHERE ${wkWhere} GROUP BY kind, status`,
    wkArgs,
  )).rows
  let wakesTotal = 0
  const wakesByStatus: Record<string, number> = {}
  const wakesByKind: Record<string, Record<string, number>> = {}
  for (const r of wakeRows) {
    const n = Number(r.n)
    wakesTotal += n
    wakesByStatus[r.status] = (wakesByStatus[r.status] ?? 0) + n
    const km = (wakesByKind[r.kind] ??= {})
    km[r.status] = (km[r.status] ?? 0) + n
  }

  const ctArgs: unknown[] = []
  const ctWhere = rangeClause('occurred_at', fromAt, toAt, ctArgs)
  const toolRows = (await db.query<{ tool: string | null; outcome: string | null; n: string }>(
    `SELECT payload->>'tool' AS tool, outcome, count(*)::text AS n
       FROM analytics_events
      WHERE domain='chief' AND event_type='chief.tool_called' AND ${ctWhere}
      GROUP BY payload->>'tool', outcome`,
    ctArgs,
  )).rows
  let mcpTotal = 0
  const mcpByTool: Record<string, { total: number; ok: number; failed: number }> = {}
  for (const r of toolRows) {
    const tool = r.tool ?? 'unknown'
    const n = Number(r.n)
    mcpTotal += n
    const bucket = (mcpByTool[tool] ??= { total: 0, ok: 0, failed: 0 })
    bucket.total += n
    if (r.outcome === 'ok') bucket.ok += n
    else bucket.failed += n
  }

  const mlArgs: unknown[] = []
  const mlWhere = rangeClause('at', fromAt, toAt, mlArgs)
  const askRows = (await db.query<{ details: Record<string, unknown> }>(
    `SELECT details FROM message_ledger WHERE tool='agent_ask' AND kind='answered' AND ${mlWhere}`,
    mlArgs,
  )).rows
  const askByMode: Record<string, number> = {}
  let askDowngraded = 0
  for (const r of askRows) {
    const mode = typeof r.details?.['mode_used'] === 'string' ? r.details['mode_used'] : 'unknown'
    askByMode[mode] = (askByMode[mode] ?? 0) + 1
    if (Array.isArray(r.details?.['tried']) && (r.details['tried'] as unknown[]).length > 0) askDowngraded++
  }

  const tkArgs: unknown[] = []
  const tkWhere = rangeClause('started_at', fromAt, toAt, tkArgs)
  const taskRows = (await db.query<{ origin: string; state: string; started_at: number; updated_at: number }>(
    `SELECT origin, state, started_at, updated_at FROM tasks WHERE ${tkWhere}`,
    tkArgs,
  )).rows
  const tasksByOrigin: Record<string, number> = {}
  const tasksByState: Record<string, number> = {}
  const taskDoneDurations: number[] = []
  for (const t of taskRows) {
    tasksByOrigin[t.origin] = (tasksByOrigin[t.origin] ?? 0) + 1
    tasksByState[t.state] = (tasksByState[t.state] ?? 0) + 1
    if (t.state === 'done' && Number(t.updated_at) >= Number(t.started_at)) {
      taskDoneDurations.push(Number(t.updated_at) - Number(t.started_at))
    }
  }

  const rpArgs: unknown[] = []
  const rpWhere = rangeClause('started_at', fromAt, toAt, rpArgs)
  const repRunRows = (await db.query<{ report_kind: string; state: string; n: string }>(
    `SELECT report_kind, state, count(*)::text AS n FROM periodic_report_runs WHERE ${rpWhere} GROUP BY report_kind, state`,
    rpArgs,
  )).rows
  let repRunsTotal = 0
  const repByKind: Record<string, Record<string, number>> = {}
  for (const r of repRunRows) {
    const n = Number(r.n)
    repRunsTotal += n
    const km = (repByKind[r.report_kind] ??= {})
    km[r.state] = (km[r.state] ?? 0) + n
  }
  const rwsArgs: unknown[] = []
  const rwsWhere = rangeClause('created_at', fromAt, toAt, rwsArgs)
  const repWorkerCount = Number((await db.query<{ n: string }>(`SELECT count(*)::text AS n FROM report_worker_sessions WHERE ${rwsWhere}`, rwsArgs)).rows[0]?.n ?? 0)

  // ── 9) Notifications & Reminders ──────────────────────────────────────────────────────────────────────────
  const nArgs: unknown[] = []
  const nWhere = rangeClause('created_at', fromAt, toAt, nArgs)
  const notifRows = (await db.query<{ kind: string; created_at: number; read_at: number | null; dismissed_at: number | null }>(
    `SELECT kind, created_at, read_at, dismissed_at FROM user_notifications WHERE ${nWhere}`,
    nArgs,
  )).rows
  const notifByKind: Record<string, number> = {}
  let notifRead = 0
  let notifDismissed = 0
  let notifUnread = 0
  const notifReadTimes: number[] = []
  for (const n of notifRows) {
    notifByKind[n.kind] = (notifByKind[n.kind] ?? 0) + 1
    if (n.dismissed_at !== null) notifDismissed++
    if (n.read_at !== null) {
      notifRead++
      if (Number(n.read_at) >= Number(n.created_at)) notifReadTimes.push(Number(n.read_at) - Number(n.created_at))
    } else if (n.dismissed_at === null) {
      notifUnread++
    }
  }

  const rmArgs: unknown[] = []
  const rmWhere = rangeClause('created_at', fromAt, toAt, rmArgs)
  const remRows = (await db.query<{ status: string; ack_at: number | null }>(
    `SELECT status, ack_at FROM reminders WHERE ${rmWhere}`,
    rmArgs,
  )).rows
  const remByStatus: Record<string, number> = {}
  let remAcked = 0
  for (const r of remRows) {
    remByStatus[r.status] = (remByStatus[r.status] ?? 0) + 1
    if (r.ack_at !== null) remAcked++
  }

  // ── 10) Daily Breakdown ───────────────────────────────────────────────────────────────────────────────────
  const dailyMap = new Map<string, DailyBreakdownRow>()
  const dayOf = (ms: number): DailyBreakdownRow => {
    const date = localParts(ms, timezone).date
    let row = dailyMap.get(date)
    if (!row) {
      row = {
        date,
        sessionsOpened: 0,
        turnsEnded: 0,
        approvalsTotal: 0,
        approvalsApproved: 0,
        approvalsAutoApproved: 0,
        approvalsRejected: 0,
        approvalsCancelled: 0,
        monitorWindowsDone: 0,
        monitorWindowsSkipped: 0,
        monitorTasksProposed: 0,
        monitorTasksDiscarded: 0,
        monitorTasksSuperAgentDone: 0,
        monitorTasksToTodo: 0,
        monitorTasksToProposal: 0,
        docCommits: 0,
        docReverts: 0,
      }
      dailyMap.set(date, row)
    }
    return row
  }

  for (const s of sessRows) dayOf(Number(s.created_at)).sessionsOpened++
  for (const t of digestTurns) {
    const at = Number(t.ended_at ?? t.started_at ?? 0)
    if (at > 0) dayOf(at).turnsEnded++
  }
  for (const a of rawApprovals) {
    const d = dayOf(Number(a.requested_at))
    d.approvalsTotal++
    if (a.status === 'approved') d.approvalsApproved++
    else if (a.status === 'auto_approved') d.approvalsAutoApproved++
    else if (a.status === 'rejected') d.approvalsRejected++
    else if (a.status === 'cancelled') d.approvalsCancelled++
  }
  for (const w of winRows) {
    const d = dayOf(Number(w.processed_at ?? w.closed_at))
    if (w.state === 'done') d.monitorWindowsDone++
    else if (w.state === 'skipped') d.monitorWindowsSkipped++
  }
  for (const m of rawMonitorItems) {
    if (m.origin_kind !== 'monitor' || m.kind !== 'task') continue
    const d = dayOf(Number(m.created_at))
    d.monitorTasksProposed++
    if (m.disposition === 'discarded_by_super_agent' || m.disposition === 'infeasible_discarded' || m.disposition === 'user_rejected') d.monitorTasksDiscarded++
    else if (m.disposition === 'super_agent_done') d.monitorTasksSuperAgentDone++
    else if (m.disposition === 'converted_to_todo_direct' || m.disposition === 'converted_to_todo_pending') d.monitorTasksToTodo++
    else if (m.disposition === 'converted_to_proposal') d.monitorTasksToProposal++
  }
  for (const c of csRows) {
    const d = dayOf(Number(c.created_at))
    if (c.reverts_id !== null) d.docReverts++
    else d.docCommits++
  }

  const dailyBreakdown = [...dailyMap.values()].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0))

  return {
    schemaVersion: ANALYTICS_SCHEMA_VERSION,
    generatedAt: now,
    generatedAtIso: new Date(now).toISOString(),
    scope: opts.scope ?? (fromAt !== null || toAt !== null ? 'custom' : 'cumulative'),
    period: {
      key: opts.periodKey ?? 'all',
      timezone,
      fromAt,
      toAt,
    },
    privacyMode: anonymize ? 'research_anonymized' : 'full',
    platform: {
      instanceId: meta.instanceId,
      serverVersion: opts.serverVersion ?? PROTOCOL_VERSION,
    },
    overview: {
      devices: { total: devRows.length, active: devActive, byPlatform: devByPlatform },
      sessions: {
        total: sessRows.length,
        normal: sessRows.length - sessWorker,
        worker: sessWorker,
        byStartedBy: sessByStartedBy,
        byAgent: sessByAgent,
        byPermissionMode: sessByPerm,
        byState: sessByState,
        forked: lifecycleCounts.get('session.forked') ?? 0,
        imported: lifecycleCounts.get('session.imported') ?? 0,
        stoppedByUser: lifecycleCounts.get('session.stopped') ?? 0,
      },
      turns: {
        total: totalTurns,
        byOutcome: turnsByOutcome,
        byOrigin: turnsByOrigin,
        durationMs: computeLatencyStats(turnDurations),
        tokens: {
          input: Number(tokRow?.tin ?? 0),
          output: Number(tokRow?.tout ?? 0),
          reasoning: Number(tokRow?.treas ?? 0),
          cacheRead: Number(tokRow?.tcr ?? 0),
          cacheWrite: Number(tokRow?.tcw ?? 0),
        },
      },
      sources: { total: srcRows.length, byKind: srcByKind, totalEventsIngested: srcEvCount },
      documents: {
        totalCurrentDocs: docCount,
        totalChangesets: totalNonRevertCs,
        revertedChangesets: totalRevertedCs,
        revertRate: safeRate(totalRevertedCs, totalNonRevertCs),
        byAuthorGroup: csByAuthor,
        revertedByAuthorGroup: revByAuthor,
        revertRateByAuthorGroup: revertRateByAuthor,
        commitFailuresTotal: docFailTotal,
        commitFailuresByCode: docFailByCode,
      },
    },
    approvals: {
      totals: approvalTotals,
      byCategory: approvalsByCategory,
      byAgent: approvalsByAgent,
      byRawDecision,
      remarks: {
        onApprove: remarksOnApprove.slice(0, maxRecords),
        onReject: remarksOnReject.slice(0, maxRecords),
        onDefer: remarksOnDefer.slice(0, maxRecords),
      },
      records: includeRecords ? mappedApprovals.slice(0, maxRecords) : [],
      recordsTruncated: includeRecords && mappedApprovals.length > maxRecords,
    },
    monitor: {
      windows: {
        total: winRows.length,
        byState: winByState,
        byClosedReason: winByClosedReason,
        bySourceKind: winBySourceKind,
        withWorkerSession: winWithWorker,
        skipReasons: skipEventRows.map((s) => ({
          windowId: anon ? anon.id('win', s.window_id) : s.window_id,
          sourceId: anon ? anon.id('src', s.source_id) : s.source_id,
          monitorSessionId: anon ? anon.id('ses', s.session_id) : s.session_id,
          reason: anon ? anon.text(s.note) : s.note,
          at: Number(s.occurred_at),
        })),
        extractionRuns: {
          total: runRows.length,
          tokensIn: runTokensIn,
          tokensOut: runTokensOut,
          byStage: runsByStage,
          byOutcome: runsByOutcome,
        },
        candidateWriteRejections: {
          total: cwRejTotal,
          byCode: cwRejByCode,
        },
      },
      candidates: {
        totalMonitorProduced,
        totalDerivedFromTask,
        byKind: candByKind,
      },
      taskFunnel: {
        ...tf,
        rates: {
          discardRate: safeRate(tf.discardedTotal, resolvedTasks),
          superAgentDirectRate: safeRate(tf.handledBySuperAgentDirectly, resolvedTasks),
          toTodoRate: safeRate(tf.convertedToTodoTotal, resolvedTasks),
          toProposalRate: safeRate(tf.convertedToProposal, resolvedTasks),
        },
        evaluationLatencyMs: computeLatencyStats(taskEvalLatencies),
      },
      docPatchFunnel: {
        ...dp,
        approvalRate: safeRate(dp.userApprovedApplied + dp.autoApplied, dp.userApprovedApplied + dp.autoApplied + dp.userRejected),
      },
      directTodoFunnel: {
        ...dt,
        approvalRate: safeRate(dt.userApprovedApplied + dt.autoApplied, dt.userApprovedApplied + dt.autoApplied + dt.userRejected),
      },
      items: includeRecords ? mappedMonitorItems.slice(0, maxRecords) : [],
      itemsTruncated: includeRecords && mappedMonitorItems.length > maxRecords,
    },
    superAgent: {
      wakes: { total: wakesTotal, byStatus: wakesByStatus, byKind: wakesByKind },
      mcpTools: {
        total: mcpTotal,
        byTool: mcpByTool,
        agentAskModes: { total: askRows.length, byModeUsed: askByMode, downgradedCount: askDowngraded },
      },
      tasks: {
        total: taskRows.length,
        byOrigin: tasksByOrigin,
        byState: tasksByState,
        completionLatencyMs: computeLatencyStats(taskDoneDurations),
      },
      periodicReports: {
        totalRuns: repRunsTotal,
        workerSessions: repWorkerCount,
        byKind: repByKind,
      },
    },
    engagement: {
      notifications: {
        total: notifRows.length,
        read: notifRead,
        dismissed: notifDismissed,
        unread: notifUnread,
        readRate: safeRate(notifRead, notifRows.length),
        byKind: notifByKind,
        timeToReadMs: computeLatencyStats(notifReadTimes),
      },
      reminders: {
        total: remRows.length,
        byStatus: remByStatus,
        acked: remAcked,
      },
    },
    dailyBreakdown,
  }
}

// ── Materialized Snapshots (Postgres + ${AA_DATA_DIR}/analytics/) ────────────────────────────────────────────

export interface RefreshSnapshotResult {
  generatedAt: number
  cumulativeKey: string
  dailyKeys: string[]
  filesWritten: string[]
}

export async function refreshSnapshots(
  db: Db,
  cfg: Pick<Config, 'AA_DATA_DIR' | 'AA_ANALYTICS_FILE_EXPORT'>,
  log?: Log,
  now = Date.now(),
): Promise<RefreshSnapshotResult> {
  const timezone = await resolveTimezone(db)
  const cumulative = await buildSummary(db, { scope: 'cumulative', periodKey: 'all', timezone, now })
  await db.query(
    `INSERT INTO analytics_snapshots(snapshot_key, scope, period_key, schema_version, from_at, to_at, generated_at, summary)
     VALUES ('cumulative:latest', 'cumulative', 'all', $1, NULL, NULL, $2, $3::jsonb)
     ON CONFLICT (snapshot_key) DO UPDATE SET
       schema_version = EXCLUDED.schema_version,
       generated_at = EXCLUDED.generated_at,
       summary = EXCLUDED.summary`,
    [ANALYTICS_SCHEMA_VERSION, now, JSON.stringify(cumulative)],
  )

  const today = localParts(now, timezone).date
  const yesterday = localParts(now - 86_400_000, timezone).date
  const dates = today === yesterday ? [today] : [yesterday, today]
  const dailySummaries: Array<{ date: string; summary: SummaryReport }> = []
  const dailyKeys: string[] = []

  for (const date of dates) {
    const startMs = localDayStart(date, timezone)
    const endMs = startMs + 86_400_000
    const daily = await buildSummary(db, { scope: 'daily', periodKey: date, timezone, fromAt: startMs, toAt: endMs, now })
    const key = `daily:${date}`
    dailyKeys.push(key)
    dailySummaries.push({ date, summary: daily })
    await db.query(
      `INSERT INTO analytics_snapshots(snapshot_key, scope, period_key, schema_version, from_at, to_at, generated_at, summary)
       VALUES ($1, 'daily', $2, $3, $4, $5, $6, $7::jsonb)
       ON CONFLICT (snapshot_key) DO UPDATE SET
         schema_version = EXCLUDED.schema_version,
         from_at = EXCLUDED.from_at,
         to_at = EXCLUDED.to_at,
         generated_at = EXCLUDED.generated_at,
         summary = EXCLUDED.summary`,
      [key, date, ANALYTICS_SCHEMA_VERSION, startMs, endMs, now, JSON.stringify(daily)],
    )
  }

  const filesWritten: string[] = []
  if (cfg.AA_ANALYTICS_FILE_EXPORT) {
    const dir = join(cfg.AA_DATA_DIR, 'analytics')
    const latestPath = join(dir, 'summary-latest.json')
    await writeFileAtomic(latestPath, JSON.stringify(cumulative, null, 2) + '\n', 0o600)
    filesWritten.push(latestPath)

    for (const d of dailySummaries) {
      const p = join(dir, 'daily', `${d.date}.json`)
      await writeFileAtomic(p, JSON.stringify(d.summary, null, 2) + '\n', 0o600)
      filesWritten.push(p)
    }

    const countsRow = (await db.query<{ events: string; approvals: string; monitor: string; snapshots: string }>(
      `SELECT
         (SELECT count(*) FROM analytics_events)::text AS events,
         (SELECT count(*) FROM analytics_approvals)::text AS approvals,
         (SELECT count(*) FROM analytics_monitor_items)::text AS monitor,
         (SELECT count(*) FROM analytics_snapshots WHERE scope <> 'meta')::text AS snapshots`,
    )).rows[0]

    const manifestPath = join(dir, 'manifest.json')
    await writeFileAtomic(
      manifestPath,
      JSON.stringify({
        schemaVersion: ANALYTICS_SCHEMA_VERSION,
        instanceId: cumulative.platform.instanceId,
        updatedAt: now,
        updatedAtIso: new Date(now).toISOString(),
        timezone,
        latestSummaryFile: 'summary-latest.json',
        dailyFiles: dates.map((d) => `daily/${d}.json`),
        tableCounts: {
          analytics_events: Number(countsRow?.events ?? 0),
          analytics_approvals: Number(countsRow?.approvals ?? 0),
          analytics_monitor_items: Number(countsRow?.monitor ?? 0),
          analytics_snapshots: Number(countsRow?.snapshots ?? 0),
        },
      }, null, 2) + '\n',
      0o600,
    )
    filesWritten.push(manifestPath)
  }

  log?.debug({ cumulativeKey: 'cumulative:latest', dailyKeys, files: filesWritten.length }, 'analytics snapshots refreshed')
  return { generatedAt: now, cumulativeKey: 'cumulative:latest', dailyKeys, filesWritten }
}

// ── Self-Contained Volunteer / Research Export Bundle ────────────────────────────────────────────────────────

export async function exportBundle(db: Db, opts: ExportBundleOptions = {}): Promise<AnalyticsExportBundle> {
  const now = opts.now ?? Date.now()
  const meta = await ensureInstanceMeta(db, now)
  const anonymize = opts.anonymize === true
  const stripFreeText = opts.stripFreeText === true
  const salt = opts.anonymizeSalt ?? meta.salt
  const summary = await buildSummary(db, { ...opts, anonymize, anonymizeSalt: salt, stripFreeText, now })

  const includeEvents = opts.includeEvents !== false
  const maxEvents = Math.min(Math.max(opts.maxEvents ?? 5_000, 0), 50_000)
  let events: Array<Record<string, unknown>> = []
  let eventsTruncated = false

  if (includeEvents && maxEvents > 0) {
    const args: unknown[] = []
    const where = rangeClause('occurred_at', opts.fromAt ?? null, opts.toAt ?? null, args)
    args.push(maxEvents + 1)
    const rows = (await db.query<Record<string, unknown>>(
      `SELECT id, occurred_at, domain, event_type, actor_kind, actor_id,
              session_id, device_id, agent_id, task_id, source_id, window_id,
              candidate_id, proposal_id, acceptance_id, request_id, changeset_id,
              seq_from, seq_to, turn_number, outcome, note, payload
         FROM analytics_events
        WHERE ${where}
        ORDER BY occurred_at DESC, id DESC
        LIMIT $${String(args.length)}`,
      args,
    )).rows
    eventsTruncated = rows.length > maxEvents
    const page = rows.slice(0, maxEvents)
    const anon = anonymize ? makeAnonymizer(salt, stripFreeText) : null
    events = page.map((r) => ({
      id: Number(r['id']),
      occurredAt: Number(r['occurred_at']),
      domain: r['domain'],
      eventType: r['event_type'],
      actorKind: r['actor_kind'],
      actorId: anon ? anon.agent(r['actor_id'] as string | null) : r['actor_id'],
      sessionId: anon ? anon.id('ses', r['session_id'] as string | null) : r['session_id'],
      deviceId: anon ? anon.id('dev', r['device_id'] as string | null) : r['device_id'],
      agentId: anon ? anon.agent(r['agent_id'] as string | null) : r['agent_id'],
      taskId: anon ? anon.id('tk', r['task_id'] as string | null) : r['task_id'],
      sourceId: anon ? anon.id('src', r['source_id'] as string | null) : r['source_id'],
      windowId: anon ? anon.id('win', r['window_id'] as string | null) : r['window_id'],
      candidateId: anon ? anon.id('cand', r['candidate_id'] as string | null) : r['candidate_id'],
      proposalId: anon ? anon.id('prop', r['proposal_id'] as string | null) : r['proposal_id'],
      acceptanceId: anon ? anon.id('acc', r['acceptance_id'] as string | null) : r['acceptance_id'],
      requestId: anon ? anon.id('req', r['request_id'] as string | null) : r['request_id'],
      changesetId: anon ? anon.id('cs', r['changeset_id'] as string | null) : r['changeset_id'],
      seqFrom: r['seq_from'] !== null ? Number(r['seq_from']) : null,
      seqTo: r['seq_to'] !== null ? Number(r['seq_to']) : null,
      turnNumber: r['turn_number'] !== null ? Number(r['turn_number']) : null,
      outcome: r['outcome'],
      note: anon ? anon.text(r['note'] as string | null) : r['note'],
      payload: anon ? anon.value(r['payload']) : r['payload'],
    }))
  }

  return {
    schemaVersion: ANALYTICS_SCHEMA_VERSION,
    exportedAt: now,
    exportedAtIso: new Date(now).toISOString(),
    mode: anonymize ? 'research_anonymized' : 'full',
    stripFreeText,
    summary,
    events,
    eventsTruncated,
  }
}
