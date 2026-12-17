/**
 * Periodic Report Worker Runner (`报告员` server-bot):
 * - Daily reports (`morning_brief`, `daily_digest`) of the same local date share ONE worker session
 *   (`daily:YYYY-MM-DD`) so daily digest naturally continues morning's context, then archives cleanly at end-of-day
 *   or midnight rollover; the next day starts a fresh independent worker session.
 * - Weekly (`weekly:YYYY-Www`) and monthly (`monthly:YYYY-MM`) reports each run in their own independent worker session
 *   and archive shortly after delivery.
 * - Workers finish by calling MCP `report_deliver`, which persists the rich briefing and enqueues a hidden
 *   `report_handoff` wake so Super Agent relays full, user-useful details plus a floating-modal worker link chip.
 */
import {
  BUILTIN_REPORTER_BOT_NAME,
  ProtocolError,
  isBuiltinReporterBotName,
  type BotExecutionMode,
  type BotExecutorEngine,
  type BotExecutorKind,
} from '@anywhereai/protocol'
import type { Config } from '../config.ts'
import type { Db } from '../db/pool.ts'
import type { Hub } from '../hub/hub.ts'
import type { Log } from '../util/logger.ts'
import type { ChiefWakes } from '../chief/wakes.ts'
import type { ProactivitySettings } from '../chief/proactivity.ts'
import type { DailyDigest } from '../digest/daily.ts'
import { isoWeekKey, journalDayPath, journalMonthPath, journalWeekPath, localParts, monthKey } from '../digest/daily.ts'
import { loadActiveBuiltinBotPrompt } from '../bots/builtin-rules.ts'
import { newId } from '../util/ids.ts'
import {
  buildReportHandoffWakeText,
  buildReportWorkerPrompt,
  buildUserRhythmContext,
  REPORT_KIND_LABEL,
  type PriorReportContext,
  type ReportKind,
  type ReportScopeKind,
} from './prompts.ts'

export const REPORTER_BOT_NAME = BUILTIN_REPORTER_BOT_NAME
export const REPORTER_BOT_TOOLS = [
  'chief_board',
  'agent_list',
  'session_list',
  'session_outline',
  'session_read',
  'session_grep',
  'sources_list',
  'source_query',
  'source_windows_list',
  'source_window_get',
  'candidates_pending',
  'reminder',
  'report_deliver',
] as const

export interface ResolvedReporterBot {
  botId?: string
  agentId: string
  deviceId: string
  deviceName: string
  online: boolean
  state: string
  model?: string
  effort?: string | null
  executionMode?: BotExecutionMode
  executorKind?: BotExecutorKind
  executorEngine?: BotExecutorEngine
  followChiefConfig?: boolean
  inheritedFromChief?: boolean
}

/**
 * Resolve the built-in `简报Bot` across Bot Registry (including Chief inheritance & custom CLI/ACP executors)
 * and paired devices (mirroring `resolveMonitorBot`).
 */
export async function resolveReporterBot(
  db: Db,
  hub: Pick<Hub, 'isOnline'> & { botRegistry?: Hub['botRegistry'] | undefined },
  cfg: Pick<Config, 'AA_REPORTER_AGENT_ID'>,
): Promise<ResolvedReporterBot | null> {
  const regBot = hub.botRegistry
    ? await hub.botRegistry.findBuiltinWorkerBot('reporter').catch(() => undefined)
    : undefined
  const devs = (await db.query<{
    id: string
    name: string
    node_hello: { agents?: { id: string; name?: string; kind?: string; state?: string; model?: string; engine?: { model?: string } }[] } | null
  }>(`SELECT id, name, node_hello FROM devices WHERE revoked_at IS NULL`)).rows

  if (regBot && (regBot.executorKind === 'local-cli' || regBot.executorKind === 'acp') && regBot.hostDeviceId && regBot.hostAgentId) {
    const hostDev = devs.find((d) => d.id === regBot.hostDeviceId)
    const hostDecl = hostDev?.node_hello?.agents?.find((a) => a.id === regBot.hostAgentId)
    if (hostDev && hostDecl) {
      const online = hub.isOnline(hostDev.id)
      const effModel = regBot.model ?? hostDecl.model ?? hostDecl.engine?.model
      const rawState = hostDecl.state ?? 'idle'
      const state = regBot.runtimeHealth === 'circuit_open' || regBot.circuitBreaker?.open === true
        ? 'unavailable'
        : (rawState === 'needs_login' && regBot.executorAuth?.configured === true ? 'ready' : rawState)
      return {
        botId: regBot.id,
        agentId: hostDecl.id,
        deviceId: hostDev.id,
        deviceName: hostDev.name,
        online,
        state,
        ...(effModel !== undefined ? { model: effModel } : {}),
        ...(regBot.effort !== undefined ? { effort: regBot.effort } : {}),
        executionMode: regBot.executionMode,
        executorKind: regBot.executorKind,
        ...(regBot.executorEngine ? { executorEngine: regBot.executorEngine } : {}),
        ...(regBot.followChiefConfig !== undefined ? { followChiefConfig: regBot.followChiefConfig } : {}),
        ...(regBot.inheritedFromChief !== undefined ? { inheritedFromChief: regBot.inheritedFromChief } : {}),
      }
    }
    return null
  }

  type Candidate = {
    devId: string
    devName: string
    online: boolean
    preferredHost: boolean
    decl: { id: string; name?: string; kind?: string; state?: string; model?: string; engine?: { model?: string } }
  }
  const exact: Candidate[] = []
  const byName: Candidate[] = []
  for (const dev of devs) {
    const online = hub.isOnline(dev.id)
    const preferredHost = Boolean(regBot?.hostDeviceId && dev.id === regBot.hostDeviceId)
    for (const a of dev.node_hello?.agents ?? []) {
      if (a.id === cfg.AA_REPORTER_AGENT_ID || (regBot?.executorKind === 'dsh-builtin' && a.kind === 'server-bot' && (a.id === regBot.id || a.id === regBot.hostAgentId))) {
        exact.push({ devId: dev.id, devName: dev.name, online, preferredHost, decl: a })
      } else if (cfg.AA_REPORTER_AGENT_ID === 'ag_reporter' && a.kind === 'server-bot' && isBuiltinReporterBotName(a.name)) {
        byName.push({ devId: dev.id, devName: dev.name, online, preferredHost, decl: a })
      }
    }
  }

  let chosen: Candidate | undefined
  if (exact.length > 0) {
    exact.sort((a, b) => (Number(b.preferredHost) - Number(a.preferredHost)) || (Number(b.online) - Number(a.online)))
    chosen = exact[0]
  } else if (byName.length > 0) {
    const policySet = new Set(
      (await db.query<{ agent_id: string }>(
        `SELECT DISTINCT agent_id FROM agent_tool_policies WHERE tool='report_deliver' AND allowed=true`,
      )).rows.map((r) => r.agent_id),
    )
    byName.sort((a, b) => (Number(b.preferredHost) - Number(a.preferredHost)) || (Number(policySet.has(b.decl.id)) - Number(policySet.has(a.decl.id))) || (Number(b.online) - Number(a.online)))
    chosen = byName[0]
  }
  if (!chosen) return null
  const effModel = regBot?.model ?? chosen.decl.model ?? chosen.decl.engine?.model
  return {
    botId: regBot?.id ?? chosen.decl.id,
    agentId: chosen.decl.id,
    deviceId: chosen.devId,
    deviceName: chosen.devName,
    online: chosen.online,
    state: chosen.decl.state ?? 'idle',
    ...(effModel !== undefined ? { model: effModel } : {}),
    ...(regBot?.effort !== undefined ? { effort: regBot.effort } : {}),
    ...(regBot ? {
      executionMode: regBot.executionMode,
      executorKind: regBot.executorKind,
      ...(regBot.executorEngine ? { executorEngine: regBot.executorEngine } : {}),
      ...(regBot.followChiefConfig !== undefined ? { followChiefConfig: regBot.followChiefConfig } : {}),
      ...(regBot.inheritedFromChief !== undefined ? { inheritedFromChief: regBot.inheritedFromChief } : {}),
    } : {}),
  }
}

export interface ReportScopeInfo {
  scopeKey: string
  scopeKind: ReportScopeKind
  periodLabel: string
  targetDocPath: string
  title: string
}

export function scopeForReport(reportKind: ReportKind, date: string): ReportScopeInfo {
  if (reportKind === 'weekly_review') {
    const wk = isoWeekKey(date)
    return {
      scopeKey: `weekly:${wk}`,
      scopeKind: 'weekly',
      periodLabel: wk,
      targetDocPath: journalWeekPath(wk),
      title: `周报工作会话 · ${wk}`,
    }
  }
  if (reportKind === 'monthly_review') {
    const ym = monthKey(date)
    return {
      scopeKey: `monthly:${ym}`,
      scopeKind: 'monthly',
      periodLabel: ym,
      targetDocPath: journalMonthPath(ym),
      title: `月报工作会话 · ${ym}`,
    }
  }
  return {
    scopeKey: `daily:${date}`,
    scopeKind: 'daily',
    periodLabel: date,
    targetDocPath: journalDayPath(date),
    title: `每日报告工作会话 · ${date}`,
  }
}

export interface DocUpdateRef {
  path: string
  title?: string | undefined
  change_summary?: string | undefined
}

export interface DeliverReportInput {
  runId: string
  headline: string
  handoffMarkdown: string
  docsUpdated?: DocUpdateRef[] | undefined
  keyHighlights?: string[] | undefined
  followUps?: string[] | undefined
  needsUserDecision?: string[] | undefined
}

export type ReportHandoffStatus =
  | 'acked'
  | 'delivered'
  | 'pending'
  | 'deferred'
  | 'expired'
  | 'failed'
  | 'dropped'
  | 'skipped'
  | 'missing'

export interface ReportHandoffMeta {
  wake_id?: number | null
  notification_id?: number | null
  status?: 'queued' | 'skipped' | 'failed'
  skipped_reason?: string | null
  error?: string | null
  enqueued_at?: number | null
  retried_at?: number | null
  retries?: number
}

export interface ReportHandoffSummary {
  handoffWakeId: number | null
  handoffStatus: ReportHandoffStatus | null
  handoffError: string | null
  handoffAttempts: number
  handoffAvailableAt: number | null
  handoffAckedAt: number | null
  canRetryHandoff: boolean
}

export interface ReportWorkerSummary {
  scopeKey: string
  scopeKind: ReportScopeKind
  periodLabel: string
  timezone: string
  sessionId: string
  state: 'active' | 'archived' | 'failed'
  reportsIncluded: string[]
  targetDocPath: string | null
  createdAt: number
  updatedAt: number
  archivedAt: number | null
  runs: Array<{
    id: string
    reportKind: ReportKind
    periodKey: string
    state: 'running' | 'delivered' | 'failed'
    headline: string | null
    docsUpdated: DocUpdateRef[]
    startedAt: number
    deliveredAt: number | null
    error: string | null
  } & ReportHandoffSummary>
}

export interface RecentReportItem extends ReportHandoffSummary {
  id: string
  scopeKey: string
  scopeKind: ReportScopeKind
  periodKey: string
  reportKind: ReportKind
  workerSessionId: string | null
  workerState: string | null
  targetDocPath: string | null
  state: 'running' | 'delivered' | 'failed'
  headline: string | null
  docsUpdated: DocUpdateRef[]
  startedAt: number
  deliveredAt: number | null
  error: string | null
}

interface JoinedWakeColumns {
  wake_id: string | number | null
  wake_status: string | null
  wake_attempts: string | number | null
  wake_last_error: string | null
  wake_available_at: string | number | null
  wake_acked_at: string | number | null
  wake_expires_at: string | number | null
}

function readHandoffMeta(meta: unknown): ReportHandoffMeta | undefined {
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return undefined
  const h = (meta as Record<string, unknown>)['handoff']
  if (!h || typeof h !== 'object' || Array.isArray(h)) return undefined
  return h as ReportHandoffMeta
}

function deriveHandoffSummary(
  run: { state: string; headline: string | null; has_handoff_body?: boolean; error: string | null; meta: unknown } & JoinedWakeColumns,
  now: number,
): ReportHandoffSummary {
  const hm = readHandoffMeta(run.meta)
  const hasContent = Boolean(run.headline?.trim()) || run.has_handoff_body === true
  if (run.state === 'running') {
    return {
      handoffWakeId: null,
      handoffStatus: null,
      handoffError: null,
      handoffAttempts: 0,
      handoffAvailableAt: null,
      handoffAckedAt: null,
      canRetryHandoff: false,
    }
  }
  const wakeId = run.wake_id !== null && run.wake_id !== undefined ? Number(run.wake_id) : (typeof hm?.wake_id === 'number' ? hm.wake_id : null)
  const availAt = run.wake_available_at !== null && run.wake_available_at !== undefined ? Number(run.wake_available_at) : null
  const ackedAt = run.wake_acked_at !== null && run.wake_acked_at !== undefined ? Number(run.wake_acked_at) : null
  const expiresAt = run.wake_expires_at !== null && run.wake_expires_at !== undefined ? Number(run.wake_expires_at) : null
  const attempts = run.wake_attempts !== null && run.wake_attempts !== undefined ? Number(run.wake_attempts) : 0

  let status: ReportHandoffStatus | null = null
  let error: string | null = run.wake_last_error ?? null

  if (run.wake_status !== null && run.wake_status !== undefined) {
    switch (run.wake_status) {
      case 'acked': status = 'acked'; break
      case 'delivered': status = 'delivered'; break
      case 'failed': status = 'failed'; break
      case 'dropped': status = 'dropped'; break
      case 'pending': {
        if (expiresAt !== null && expiresAt <= now) {
          status = 'expired'
          error = error ?? 'wake expired before Chief claimed it'
        } else if (availAt !== null && availAt > now + 60_000) {
          status = 'deferred'
          error = error ?? `deferred until ${new Date(availAt).toISOString()}`
        } else {
          status = 'pending'
        }
        break
      }
      default: status = 'pending'
    }
  } else if (hm?.status === 'skipped') {
    status = 'skipped'
    error = hm.error ?? (hm.skipped_reason ? `handoff_skipped:${hm.skipped_reason}` : null) ?? run.error
  } else if (hm?.status === 'failed') {
    status = 'failed'
    error = hm.error ?? run.error
  } else if (run.state === 'delivered') {
    status = 'missing'
    error = run.error ?? 'report_handoff wake not found'
  }

  const canRetryHandoff = hasContent && status !== null && (
    status === 'failed'
    || status === 'dropped'
    || status === 'expired'
    || status === 'deferred'
    || status === 'skipped'
    || status === 'missing'
  )

  return {
    handoffWakeId: wakeId,
    handoffStatus: status,
    handoffError: error,
    handoffAttempts: attempts,
    handoffAvailableAt: availAt,
    handoffAckedAt: ackedAt,
    canRetryHandoff,
  }
}

export interface ReportRunnerDeps {
  db: Db
  hub: Pick<Hub, 'isOnline' | 'openSession' | 'deliver' | 'archiveSession' | 'ensureDeviceSession' | 'store'> & {
    botOrg?: Hub['botOrg']
    notifications?: Hub['notifications']
  }
  cfg: Pick<Config, 'AA_REPORT_WORKER_SESSIONS' | 'AA_REPORTER_AGENT_ID' | 'AA_REPORT_WORKER_ARCHIVE_MIN' | 'AA_REPORT_TIMEOUT_MIN'>
  wakes: ChiefWakes
  log: Log
  policy?: ProactivitySettings | undefined
  daily?: DailyDigest | undefined
  now?: (() => number) | undefined
}

export class PeriodicReportRunner {
  private readonly d: ReportRunnerDeps
  private readonly now: () => number

  constructor(d: ReportRunnerDeps) {
    this.d = d
    this.now = d.now ?? Date.now
  }

  get enabled(): boolean { return this.d.cfg.AA_REPORT_WORKER_SESSIONS === true }

  async isAvailable(): Promise<boolean> {
    if (!this.enabled) return false
    const bot = await resolveReporterBot(this.d.db, this.d.hub, this.d.cfg)
    return bot?.online === true
  }

  async status(): Promise<{ enabled: boolean; bot: ResolvedReporterBot | null; available: boolean }> {
    const bot = await resolveReporterBot(this.d.db, this.d.hub, this.d.cfg)
    return { enabled: this.enabled, bot, available: this.enabled && bot?.online === true }
  }

  /**
   * Dispatch one periodic report to its scoped worker session (`daily:YYYY-MM-DD`, `weekly:YYYY-Www`, or `monthly:YYYY-MM`).
   * Idempotent by `dedupeKey`. Reuses the active worker session for same-day reports, and recovers gracefully across restarts.
   */
  async dispatchReport(opts: {
    reportKind: ReportKind
    date: string
    timezone: string
    dedupeKey?: string | undefined
    force?: boolean | undefined
  }): Promise<{ dispatched: boolean; runId?: string; workerSessionId?: string; scopeKey: string; reason?: string }> {
    const scope = scopeForReport(opts.reportKind, opts.date)
    const dedupeKey = opts.dedupeKey ?? `${opts.reportKind}:${scope.periodLabel}`

    if (opts.force !== true) {
      const existing = (await this.d.db.query<{ id: string; state: string; worker_session_id: string | null }>(
        `SELECT id, state, worker_session_id FROM periodic_report_runs WHERE dedupe_key=$1`,
        [dedupeKey],
      )).rows[0]
      if (existing) {
        return {
          dispatched: false,
          runId: existing.id,
          ...(existing.worker_session_id ? { workerSessionId: existing.worker_session_id } : {}),
          scopeKey: scope.scopeKey,
          reason: `already_${existing.state}`,
        }
      }
    }

    const bot = await resolveReporterBot(this.d.db, this.d.hub, this.d.cfg)
    if (!bot || !bot.online) {
      return { dispatched: false, scopeKey: scope.scopeKey, reason: 'reporter_unavailable' }
    }

    const { sessionId, recreated } = await this.ensureWorkerSession(scope, opts.timezone, bot)

    let priorReports: PriorReportContext[] = []
    if (recreated) {
      const prevRows = (await this.d.db.query<{
        report_kind: ReportKind
        headline: string | null
        handoff_markdown: string | null
        delivered_at: string | null
      }>(
        `SELECT report_kind, headline, handoff_markdown, delivered_at
           FROM periodic_report_runs
          WHERE scope_key = $1 AND state = 'delivered'
          ORDER BY delivered_at ASC`,
        [scope.scopeKey],
      )).rows
      priorReports = prevRows.map((r) => ({
        reportKind: r.report_kind,
        headline: r.headline,
        handoffMarkdown: r.handoff_markdown,
        deliveredAt: r.delivered_at !== null ? Number(r.delivered_at) : null,
      }))
    }

    const now = this.now()
    const runId = newId('rpt')
    const actualDedupeKey = opts.force ? `${dedupeKey}:manual:${String(now)}` : dedupeKey

    const inserted = await this.d.db.query<{ id: string }>(
      `INSERT INTO periodic_report_runs(id, scope_key, report_kind, period_key, dedupe_key, worker_session_id, state, started_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'running', $7, $7)
       ON CONFLICT (dedupe_key) DO NOTHING
       RETURNING id`,
      [runId, scope.scopeKey, opts.reportKind, scope.periodLabel, actualDedupeKey, sessionId, now],
    )
    if (inserted.rows.length === 0) {
      return { dispatched: false, scopeKey: scope.scopeKey, reason: 'already_claimed' }
    }

    try {
      const customRules = await loadActiveBuiltinBotPrompt(this.d.db, 'reporter').catch(() => '')
      const prompt = await buildReportWorkerPrompt({
        db: this.d.db,
        runId,
        reportKind: opts.reportKind,
        date: opts.date,
        timezone: opts.timezone,
        periodKey: scope.periodLabel,
        targetDocPath: scope.targetDocPath,
        reporterBotId: bot.botId ?? bot.agentId,
        disklessMcp: Boolean(bot.executorKind && bot.executorKind !== 'dsh-builtin'),
        ...(priorReports.length > 0 ? { priorReports } : {}),
        ...(customRules ? { customRules } : {}),
      })

      await this.d.hub.deliver(sessionId, {
        text: prompt,
        when: 'after_turn',
        clientMessageId: `report:${runId}`,
        origin: { kind: 'automation', source: 'report_runner' },
      })

      await this.d.db.query(
        `UPDATE report_worker_sessions
            SET reports_included = (
                  SELECT COALESCE(jsonb_agg(DISTINCT val), '[]'::jsonb)
                  FROM jsonb_array_elements_text(reports_included || to_jsonb($2::text)) AS val
                ),
                target_doc_path = COALESCE(target_doc_path, $3),
                updated_at = $4
          WHERE scope_key = $1`,
        [scope.scopeKey, opts.reportKind, scope.targetDocPath, this.now()],
      )

      this.d.log.info({ runId, scopeKey: scope.scopeKey, reportKind: opts.reportKind, sessionRef: sessionId.slice(-8) }, 'dispatched periodic report to worker session')
      return { dispatched: true, runId, workerSessionId: sessionId, scopeKey: scope.scopeKey }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.d.log.warn({ runId, scopeKey: scope.scopeKey, err: msg }, 'periodic report dispatch failed')
      await this.d.db.query(
        `UPDATE periodic_report_runs SET state='failed', error=$2, updated_at=$3 WHERE id=$1`,
        [runId, msg.slice(0, 1_000), this.now()],
      ).catch(() => undefined)
      return { dispatched: false, runId, workerSessionId: sessionId, scopeKey: scope.scopeKey, reason: msg }
    }
  }

  private async ensureWorkerSession(
    scope: ReportScopeInfo,
    timezone: string,
    bot: ResolvedReporterBot,
  ): Promise<{ sessionId: string; recreated: boolean }> {
    const existing = (await this.d.db.query<{
      scope_key: string
      session_id: string
      state: string
      s_state: string | null
      s_device_id: string | null
      s_agent_id: string | null
      s_executor_kind: string | null
    }>(
      `SELECT w.scope_key, w.session_id, w.state, s.state AS s_state,
              s.device_id AS s_device_id, s.agent_id AS s_agent_id, s.executor_kind AS s_executor_kind
         FROM report_worker_sessions w
         LEFT JOIN sessions s ON s.id = w.session_id
        WHERE w.scope_key = $1`,
      [scope.scopeKey],
    )).rows[0]

    const targetExecutorKind = bot.executorKind ?? 'dsh-builtin'
    const existingMatchesTarget = Boolean(
      existing
      && existing.state === 'active'
      && existing.s_state !== null
      && existing.s_state !== 'archived'
      && existing.s_device_id === bot.deviceId
      && existing.s_agent_id === bot.agentId
      && (existing.s_executor_kind ?? 'dsh-builtin') === targetExecutorKind,
    )
    if (existingMatchesTarget && existing) {
      try {
        await this.d.hub.ensureDeviceSession(existing.session_id)
        return { sessionId: existing.session_id, recreated: false }
      } catch (e) {
        this.d.log.warn({ scopeKey: scope.scopeKey, err: (e as Error).message }, 'active report worker session lost on device; opening replacement')
      }
    } else if (existing && existing.state === 'active' && existing.s_state !== null && existing.s_state !== 'archived') {
      await this.d.hub.archiveSession(existing.session_id).catch(() => undefined)
    }

    const isDsh = targetExecutorKind === 'dsh-builtin'
    const cleanModel = bot.model && bot.model !== 'dsh-default' ? bot.model : undefined
    const opened = await this.d.hub.openSession({
      deviceId: bot.deviceId,
      agentId: bot.agentId,
      mode: 'new',
      ...(isDsh ? { engineRef: bot.agentId } : {}),
      ...(bot.botId ? { botId: bot.botId } : {}),
      ...(cleanModel ? { model: cleanModel } : {}),
      ...(bot.effort ? { effort: bot.effort } : {}),
      worker: true,
      permissionMode: isDsh ? 'read' : 'write',
      writes: !isDsh,
      startedBy: 'chief',
      title: scope.title,
    })
    const sessionId = opened.session.id
    const now = this.now()
    await this.d.db.query(
      `INSERT INTO report_worker_sessions(scope_key, scope_kind, period_label, timezone, session_id, state, reports_included, target_doc_path, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, 'active', '[]'::jsonb, $6, $7, $7)
       ON CONFLICT (scope_key) DO UPDATE SET
         session_id = EXCLUDED.session_id,
         state = 'active',
         timezone = EXCLUDED.timezone,
         target_doc_path = COALESCE(report_worker_sessions.target_doc_path, EXCLUDED.target_doc_path),
         archived_at = NULL,
         updated_at = EXCLUDED.updated_at`,
      [scope.scopeKey, scope.scopeKind, scope.periodLabel, timezone, sessionId, scope.targetDocPath, now],
    )
    return { sessionId, recreated: existing !== undefined }
  }

  /**
   * Called by the MCP `report_deliver` tool when `报告员` finishes writing & preparing a report.
   * Persists the rich handoff and enqueues a `report_handoff` wake for Super Agent, recording wake_id and
   * any skip/failure reason on the run so failures are inspectable and retryable.
   */
  async deliverReport(input: DeliverReportInput): Promise<{
    ok: true
    run_id: string
    report_kind: ReportKind
    period_key: string
    worker_session_id: string | null
    wake_id: number | null
    handoff_status?: 'queued' | 'skipped' | 'failed'
    handoff_error?: string | null
    already_delivered?: boolean
  }> {
    const row = (await this.d.db.query<{
      id: string
      scope_key: string
      report_kind: ReportKind
      period_key: string
      worker_session_id: string | null
      state: string
      meta: Record<string, unknown> | null
    }>(
      `SELECT id, scope_key, report_kind, period_key, worker_session_id, state, meta FROM periodic_report_runs WHERE id=$1`,
      [input.runId],
    )).rows[0]
    if (!row) throw new ProtocolError('E_NOT_FOUND', `report run ${input.runId} not found`)
    if (row.state === 'delivered') {
      const prevHandoff = readHandoffMeta(row.meta)
      return {
        ok: true,
        run_id: row.id,
        report_kind: row.report_kind,
        period_key: row.period_key,
        worker_session_id: row.worker_session_id,
        wake_id: typeof prevHandoff?.wake_id === 'number' ? prevHandoff.wake_id : null,
        already_delivered: true,
      }
    }

    const now = this.now()
    const headline = input.headline.trim().slice(0, 300)
    const handoffMarkdown = input.handoffMarkdown.trim().slice(0, 16_000)
    const docsUpdated = (input.docsUpdated ?? [])
      .filter((d) => typeof d.path === 'string' && d.path.trim() !== '')
      .slice(0, 30)
      .map((d) => ({
        path: d.path.trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/\.md$/i, ''),
        ...(d.title ? { title: d.title.trim().slice(0, 200) } : {}),
        ...(d.change_summary ? { change_summary: d.change_summary.trim().slice(0, 400) } : {}),
      }))
    const keyHighlights = (input.keyHighlights ?? []).map((x) => x.trim().slice(0, 500)).filter(Boolean).slice(0, 15)
    const followUps = (input.followUps ?? []).map((x) => x.trim().slice(0, 500)).filter(Boolean).slice(0, 15)
    const needsUserDecision = (input.needsUserDecision ?? []).map((x) => x.trim().slice(0, 500)).filter(Boolean).slice(0, 15)
    const meta: Record<string, unknown> = {
      key_highlights: keyHighlights,
      follow_ups: followUps,
      needs_user_decision: needsUserDecision,
    }

    const claimedDelivery = await this.d.db.query<{ id: string }>(
      `UPDATE periodic_report_runs
          SET state='delivered', headline=$2, handoff_markdown=$3, docs_updated=$4::jsonb, meta=$5::jsonb,
              delivered_at=$6, updated_at=$6, error=NULL
        WHERE id=$1 AND state <> 'delivered'
        RETURNING id`,
      [row.id, headline, handoffMarkdown, JSON.stringify(docsUpdated), JSON.stringify(meta), now],
    )
    if ((claimedDelivery.rowCount ?? 0) === 0) {
      const latest = (await this.d.db.query<{ meta: Record<string, unknown> | null; worker_session_id: string | null }>(
        `SELECT meta, worker_session_id FROM periodic_report_runs WHERE id=$1`,
        [row.id],
      )).rows[0]
      const prevHandoff = readHandoffMeta(latest?.meta ?? row.meta)
      return {
        ok: true,
        run_id: row.id,
        report_kind: row.report_kind,
        period_key: row.period_key,
        worker_session_id: latest?.worker_session_id ?? row.worker_session_id,
        wake_id: typeof prevHandoff?.wake_id === 'number' ? prevHandoff.wake_id : null,
        already_delivered: true,
      }
    }

    let primaryDoc = docsUpdated[0]?.path ?? null
    if (primaryDoc === null && row.report_kind !== 'morning_brief') {
      const candidateDoc =
        row.report_kind === 'weekly_review' && /^\d{4}-W\d{2}$/.test(row.period_key)
          ? journalWeekPath(row.period_key)
          : row.report_kind === 'monthly_review' && /^\d{4}-\d{2}$/.test(row.period_key)
            ? journalMonthPath(row.period_key)
            : /^\d{4}-\d{2}-\d{2}$/.test(row.period_key)
              ? journalDayPath(row.period_key)
              : null
      if (candidateDoc !== null) {
        const docRow = (await this.d.db.query<{ path: string }>(
          `SELECT path FROM documents WHERE path=$1 LIMIT 1`,
          [candidateDoc],
        )).rows[0]
        if (docRow) primaryDoc = docRow.path
      }
    }
    await this.d.db.query(
      `UPDATE report_worker_sessions
          SET reports_included = (
                SELECT COALESCE(jsonb_agg(DISTINCT val), '[]'::jsonb)
                FROM jsonb_array_elements_text(reports_included || to_jsonb($2::text)) AS val
              ),
              target_doc_path = COALESCE(target_doc_path, $3),
              updated_at = $4
        WHERE scope_key = $1`,
      [row.scope_key, row.report_kind, primaryDoc, now],
    )

    const [rhythmContext, customRules] = await Promise.all([
      this.loadHandoffRhythmContext(row.report_kind, row.scope_key, row.period_key, now),
      loadActiveBuiltinBotPrompt(this.d.db, 'reporter').catch(() => ''),
    ])
    const wakeText = buildReportHandoffWakeText({
      runId: row.id,
      reportKind: row.report_kind,
      periodKey: row.period_key,
      workerSessionId: row.worker_session_id,
      headline,
      handoffMarkdown,
      docsUpdated,
      keyHighlights,
      followUps,
      needsUserDecision,
      ...(rhythmContext ? { rhythmContext } : {}),
      ...(customRules ? { customRules } : {}),
    })

    let wakeId: number | null = null
    let notificationId: number | null = null
    let handoffStatus: 'queued' | 'skipped' | 'failed' = 'queued'
    let handoffError: string | null = null
    let skippedReason: string | null = null
    let quietDeferred = false
    const reporterSupervisor = await this.resolveReporterSupervisorTarget()
    try {
      const enq = await this.d.wakes.enqueueWithResult({
        kind: 'report_handoff',
        priority: 68,
        hidden: true,
        targetAgentId: reporterSupervisor,
        dedupeKey: `report_handoff:${row.id}`,
        expiresAt: now + 12 * 3_600_000,
        text: wakeText,
        payload: {
          runId: row.id,
          scopeKey: row.scope_key,
          reportKind: row.report_kind,
          reportLabel: REPORT_KIND_LABEL[row.report_kind],
          periodKey: row.period_key,
          workerSessionId: row.worker_session_id,
          headline,
          docsUpdated,
          ...(primaryDoc !== null ? { primaryDocPath: primaryDoc } : {}),
        },
      })
      if (enq.id !== undefined) {
        wakeId = enq.id
        handoffStatus = 'queued'
        quietDeferred = enq.quietDeferred === true
      } else {
        handoffStatus = 'skipped'
        skippedReason = enq.skippedReason ?? 'unknown'
        handoffError = `handoff_skipped:${skippedReason}`
      }
    } catch (err) {
      handoffStatus = 'failed'
      handoffError = `handoff_failed:${(err instanceof Error ? err.message : String(err)).slice(0, 400)}`
    }

    // Decouple user-visible report arrival from Chief bridge/outbox latency:
    // When a doc-backed report (daily_digest / evening_brief / weekly / monthly) finishes outside quiet hours,
    // persist the user notification immediately (emitting SSE + Web Push) and stamp `notificationId` onto the wake
    // so `/chief/wakes/:id/ack` will not duplicate it. Quiet-deferred reports and chat-only `morning_brief` still
    // notify on wake ack once quiet hours end / Chief posts the reply.
    if (
      reporterSupervisor === null
      && this.d.hub.notifications
      && primaryDoc !== null
      && !quietDeferred
      && handoffStatus !== 'skipped'
    ) {
      try {
        const rLabel = REPORT_KIND_LABEL[row.report_kind]
        const title = row.period_key ? `${rLabel} · ${row.period_key}` : rLabel
        const body = (headline || `${rLabel}已整理交付，点击查看完整内容。`).slice(0, 240)
        notificationId = await this.d.hub.notifications.create({
          kind: 'report_handoff',
          title,
          body,
          ref: `doc:${primaryDoc}`,
          dedupeKey: `push:report:${row.id}`,
          priority: 68,
          agentId: 'chief',
        })
        if (wakeId !== null) {
          await this.d.db.query(
            `UPDATE chief_wakes
                SET payload = COALESCE(payload, '{}'::jsonb) || jsonb_build_object('notificationId', $2::bigint)
              WHERE id = $1`,
            [wakeId, notificationId],
          )
        }
      } catch (err) {
        this.d.log.warn({ runId: row.id, err: err instanceof Error ? err.message : String(err) }, 'direct report notification failed; wake ack will still notify')
      }
    }

    const handoffMeta: ReportHandoffMeta = {
      wake_id: wakeId,
      ...(notificationId !== null ? { notification_id: notificationId } : {}),
      status: handoffStatus,
      ...(skippedReason ? { skipped_reason: skippedReason } : {}),
      ...(handoffError ? { error: handoffError } : {}),
      enqueued_at: now,
      retries: 0,
    }
    meta['handoff'] = handoffMeta

    await this.d.db.query(
      `UPDATE periodic_report_runs
          SET meta = $2::jsonb,
              error = $3,
              updated_at = $4
        WHERE id = $1`,
      [row.id, JSON.stringify(meta), handoffError, this.now()],
    )

    if (handoffStatus === 'queued') {
      this.d.log.info({ runId: row.id, reportKind: row.report_kind, wakeId, docsCount: docsUpdated.length }, 'periodic report delivered and handed off to chief')
    } else {
      this.d.log.warn({ runId: row.id, reportKind: row.report_kind, handoffStatus, handoffError, docsCount: docsUpdated.length }, 'periodic report persisted but handoff wake was not enqueued')
    }
    return {
      ok: true,
      run_id: row.id,
      report_kind: row.report_kind,
      period_key: row.period_key,
      worker_session_id: row.worker_session_id,
      wake_id: wakeId,
      handoff_status: handoffStatus,
      ...(handoffError ? { handoff_error: handoffError } : {}),
    }
  }

  /**
   * Retry (or force re-deliver) the `report_handoff` wake for a delivered periodic report run.
   * Works whether the previous wake failed, was dropped/expired, was deferred by quiet hours,
   * or was skipped/never enqueued — guaranteeing inspectable & retryable delivery to Chief.
   */
  async retryHandoff(runId: string): Promise<{
    ok: true
    run_id: string
    report_kind: ReportKind
    period_key: string
    wake_id: number
    handoff_status: 'pending'
    retried: true
  }> {
    const row = (await this.d.db.query<{
      id: string
      scope_key: string
      report_kind: ReportKind
      period_key: string
      worker_session_id: string | null
      state: string
      headline: string | null
      handoff_markdown: string | null
      docs_updated: DocUpdateRef[] | null
      meta: Record<string, unknown> | null
    }>(
      `SELECT id, scope_key, report_kind, period_key, worker_session_id, state, headline, handoff_markdown, docs_updated, meta
         FROM periodic_report_runs
        WHERE id = $1`,
      [runId],
    )).rows[0]
    if (!row) throw new ProtocolError('E_NOT_FOUND', `report run ${runId} not found`)
    const headline = row.headline?.trim() ?? ''
    const handoffMarkdown = row.handoff_markdown?.trim() ?? ''
    if (!headline && !handoffMarkdown) {
      throw new ProtocolError('E_CONFLICT', 'report run has no delivered content to hand off yet')
    }

    const now = this.now()
    const prevMeta = (row.meta && typeof row.meta === 'object' && !Array.isArray(row.meta)) ? { ...row.meta } : {}
    const prevHandoff = readHandoffMeta(prevMeta)
    const prevRetries = typeof prevHandoff?.retries === 'number' ? prevHandoff.retries : 0

    // Look for an existing wake linked to this run (by recorded wake_id or dedupe_key).
    const existingWake = (await this.d.db.query<{ id: number; status: string }>(
      `SELECT id, status
         FROM chief_wakes
        WHERE ($1::bigint IS NOT NULL AND id = $1::bigint)
           OR dedupe_key = $2
           OR dedupe_key LIKE $3
        ORDER BY id DESC
        LIMIT 1`,
      [typeof prevHandoff?.wake_id === 'number' ? prevHandoff.wake_id : null, `report_handoff:${row.id}`, `report_handoff:${row.id}:retry:%`],
    )).rows[0]

    let nextWakeId: number | undefined
    if (existingWake && existingWake.status !== 'acked' && existingWake.status !== 'delivered') {
      const retried = await this.d.wakes.retry(Number(existingWake.id), { allowDeferredOrExpired: true })
      if (retried) nextWakeId = retried.id
    }

    if (nextWakeId === undefined) {
      const docsUpdated = Array.isArray(row.docs_updated) ? row.docs_updated : []
      const arr = (k: string): string[] => Array.isArray(prevMeta[k]) ? (prevMeta[k] as unknown[]).filter((x): x is string => typeof x === 'string') : []
      const [rhythmContext, customRules] = await Promise.all([
        this.loadHandoffRhythmContext(row.report_kind, row.scope_key, row.period_key, now),
        loadActiveBuiltinBotPrompt(this.d.db, 'reporter').catch(() => ''),
      ])
      const wakeText = buildReportHandoffWakeText({
        runId: row.id,
        reportKind: row.report_kind,
        periodKey: row.period_key,
        workerSessionId: row.worker_session_id,
        headline: headline || `${REPORT_KIND_LABEL[row.report_kind]}（${row.period_key}）`,
        handoffMarkdown: handoffMarkdown || headline,
        docsUpdated,
        keyHighlights: arr('key_highlights'),
        followUps: arr('follow_ups'),
        needsUserDecision: arr('needs_user_decision'),
        ...(rhythmContext ? { rhythmContext } : {}),
        ...(customRules ? { customRules } : {}),
      })
      const reporterSupervisor = await this.resolveReporterSupervisorTarget()
      const enq = await this.d.wakes.enqueueWithResult({
        kind: 'report_handoff',
        priority: 68,
        hidden: true,
        targetAgentId: reporterSupervisor,
        dedupeKey: `report_handoff:${row.id}:retry:${String(now)}`,
        expiresAt: now + 12 * 3_600_000,
        text: wakeText,
        payload: {
          runId: row.id,
          scopeKey: row.scope_key,
          reportKind: row.report_kind,
          reportLabel: REPORT_KIND_LABEL[row.report_kind],
          periodKey: row.period_key,
          workerSessionId: row.worker_session_id,
          headline: headline || `${REPORT_KIND_LABEL[row.report_kind]}（${row.period_key}）`,
          docsUpdated,
          ...(docsUpdated[0]?.path ? { primaryDocPath: docsUpdated[0].path } : {}),
          ...(typeof prevHandoff?.notification_id === 'number' ? { notificationId: prevHandoff.notification_id } : {}),
          bypassQuiet: true,
          forceRetry: true,
          retriedFromRunId: row.id,
        },
      })
      if (enq.id === undefined) {
        throw new ProtocolError('E_INTERNAL', `failed to re-enqueue report handoff (${enq.skippedReason ?? 'unknown'})`)
      }
      nextWakeId = enq.id
    }

    prevMeta['handoff'] = {
      ...(prevHandoff ?? {}),
      wake_id: nextWakeId,
      status: 'queued',
      error: null,
      skipped_reason: null,
      retried_at: now,
      retries: prevRetries + 1,
    } satisfies ReportHandoffMeta

    await this.d.db.query(
      `UPDATE periodic_report_runs SET meta=$2::jsonb, error=NULL, updated_at=$3 WHERE id=$1`,
      [row.id, JSON.stringify(prevMeta), now],
    )
    this.d.log.info({ runId: row.id, reportKind: row.report_kind, wakeId: nextWakeId, retries: prevRetries + 1 }, 'retried periodic report handoff to chief')
    return {
      ok: true,
      run_id: row.id,
      report_kind: row.report_kind,
      period_key: row.period_key,
      wake_id: nextWakeId,
      handoff_status: 'pending',
      retried: true,
    }
  }

  /**
   * Sweep running timeouts (1 nudge, then fail + notify Chief) and archive completed/rolled-over worker sessions.
   */
  async sweep(now = this.now()): Promise<{ nudged: number; failed: number; archived: number }> {
    let nudged = 0
    let failed = 0
    let archived = 0

    // 1. Timeout nudge & failure recovery for running reports
    const timeoutMs = Math.max(2, this.d.cfg.AA_REPORT_TIMEOUT_MIN) * 60_000
    const running = (await this.d.db.query<{
      id: string
      scope_key: string
      report_kind: ReportKind
      period_key: string
      worker_session_id: string | null
      nudge_sent: boolean
      started_at: string
      updated_at: string
    }>(
      `SELECT id, scope_key, report_kind, period_key, worker_session_id, nudge_sent, started_at, updated_at
         FROM periodic_report_runs
        WHERE state = 'running'
        ORDER BY started_at ASC
        LIMIT 20`,
    )).rows

    const hardFailMs = timeoutMs + 5 * 60_000
    for (const run of running) {
      const startedAt = Number(run.started_at)
      const updatedAt = Number(run.updated_at)
      let shouldFail = false
      let failError = 'timeout waiting for report_deliver'

      if (!run.nudge_sent && now - startedAt >= timeoutMs) {
        if (run.worker_session_id) {
          try {
            await this.d.hub.deliver(run.worker_session_id, {
              text: `请尽快完成当前「${REPORT_KIND_LABEL[run.report_kind]}（${run.period_key}）」的文档更新并立即调用 \`report_deliver(run_id="${run.id}", ...)\` 交付结果，避免本次报告超时失败。`,
              when: 'after_turn',
              clientMessageId: `report-nudge:${run.id}`,
              origin: { kind: 'automation', source: 'report_runner' },
            })
            const nudgedRes = await this.d.db.query(
              `UPDATE periodic_report_runs SET nudge_sent=true, updated_at=$2 WHERE id=$1 AND state='running'`,
              [run.id, now],
            )
            if ((nudgedRes.rowCount ?? 0) > 0) nudged++
          } catch (e) {
            this.d.log.debug({ runId: run.id, err: (e as Error).message }, 'report timeout nudge skipped')
            if (now - startedAt >= hardFailMs) {
              shouldFail = true
              failError = `timeout waiting for report_deliver (nudge failed: ${(e as Error).message.slice(0, 200)})`
            }
          }
        } else if (now - startedAt >= hardFailMs) {
          shouldFail = true
          failError = 'timeout waiting for report_deliver (worker session missing)'
        }
      } else if (run.nudge_sent && now - updatedAt >= 5 * 60_000) {
        shouldFail = true
      }

      if (shouldFail) {
        const failRes = await this.d.db.query(
          `UPDATE periodic_report_runs SET state='failed', error=$2, updated_at=$3 WHERE id=$1 AND state='running'`,
          [run.id, failError, now],
        )
        if ((failRes.rowCount ?? 0) === 0) continue
        const label = REPORT_KIND_LABEL[run.report_kind]
        const reporterSupervisor = await this.resolveReporterSupervisorTarget()
        const chip = run.worker_session_id ? ` [[worker:${run.worker_session_id}|查看本次工作过程]]` : ''
        await this.d.wakes.enqueue({
          kind: 'report_handoff',
          priority: 65,
          hidden: true,
          targetAgentId: reporterSupervisor,
          dedupeKey: `report_failed:${run.id}`,
          expiresAt: now + 6 * 3_600_000,
          text: `[${REPORTER_BOT_NAME}超时失败 · ${label}（${run.period_key}）] ${REPORTER_BOT_NAME}在规定时间内未完成交付。请简短告知用户本次${label}自动生成超时，可由你按需补跑或稍后重试。${chip}`,
          payload: {
            runId: run.id,
            scopeKey: run.scope_key,
            reportKind: run.report_kind,
            reportLabel: label,
            periodKey: run.period_key,
            workerSessionId: run.worker_session_id,
            headline: `${label}自动生成超时，未完成交付`,
            failed: true,
          },
        }).catch(() => undefined)
        failed++
      }
    }

    // 2. Archive finished or rolled-over worker sessions
    const archiveGraceMs = Math.max(1, this.d.cfg.AA_REPORT_WORKER_ARCHIVE_MIN) * 60_000
    const activeWorkers = (await this.d.db.query<{
      scope_key: string
      scope_kind: ReportScopeKind
      period_label: string
      timezone: string
      session_id: string
      reports_included: string[]
      updated_at: string
    }>(
      `SELECT scope_key, scope_kind, period_label, timezone, session_id, reports_included, updated_at
         FROM report_worker_sessions
        WHERE state = 'active'
        ORDER BY updated_at ASC
        LIMIT 30`,
    )).rows

    if (activeWorkers.length === 0) return { nudged, failed, archived }

    const proSettings = await this.d.policy?.get()
    const dailySettings = await this.d.daily?.get()
    const expectedDailyFinal = this.finalDailyReportKind(proSettings, dailySettings)

    for (const w of activeWorkers) {
      const runs = (await this.d.db.query<{ report_kind: ReportKind; state: string; delivered_at: string | null }>(
        `SELECT report_kind, state, delivered_at FROM periodic_report_runs WHERE scope_key=$1`,
        [w.scope_key],
      )).rows
      if (runs.some((r) => r.state === 'running')) continue

      let shouldArchive = false
      if (w.scope_kind === 'weekly' || w.scope_kind === 'monthly') {
        const lastDelivered = runs.filter((r) => r.state === 'delivered').map((r) => Number(r.delivered_at ?? 0)).sort((a, b) => b - a)[0]
        if (lastDelivered !== undefined && now - lastDelivered >= archiveGraceMs) shouldArchive = true
        else if (runs.length > 0 && runs.every((r) => r.state === 'failed') && now - Number(w.updated_at) >= archiveGraceMs) shouldArchive = true
      } else {
        // daily worker: archive on midnight rollover OR after the day's final enabled daily report has delivered + grace window
        const localToday = localParts(now, w.timezone || proSettings?.timezone || 'Asia/Shanghai').date
        if (localToday > w.period_label) {
          shouldArchive = true
        } else if (expectedDailyFinal !== null) {
          const finalRun = runs.find((r) => r.report_kind === expectedDailyFinal && r.state === 'delivered')
          if (finalRun && finalRun.delivered_at !== null && now - Number(finalRun.delivered_at) >= archiveGraceMs) {
            shouldArchive = true
          }
        }
      }

      if (!shouldArchive) continue
      try {
        const r = await this.d.hub.archiveSession(w.session_id)
        if (r.archived) {
          await this.d.db.query(`UPDATE report_worker_sessions SET state='archived', archived_at=$2, updated_at=$2 WHERE scope_key=$1`, [w.scope_key, now])
          archived++
        }
      } catch (e) {
        // Offline device or transient error: leave active for next sweep
        this.d.log.debug({ scopeKey: w.scope_key, err: (e as Error).message }, 'report worker archive deferred')
      }
    }

    return { nudged, failed, archived }
  }

  /** Determine the chronologically latest enabled daily report kind for the day. */
  private finalDailyReportKind(
    proSettings?: import('../chief/proactivity.ts').ProactivityData,
    dailySettings?: import('../digest/daily.ts').DailySettingsT,
  ): ReportKind | null {
    const candidates: Array<{ kind: ReportKind; time: string }> = []
    if (proSettings?.briefs?.morning?.enabled !== false) {
      candidates.push({ kind: 'morning_brief', time: proSettings?.briefs?.morning?.time ?? '08:30' })
    }
    if (dailySettings?.enabled !== false) {
      candidates.push({ kind: 'daily_digest', time: dailySettings?.localTime ?? '23:00' })
    }
    if (candidates.length === 0) return null
    candidates.sort((a, b) => a.time.localeCompare(b.time))
    return candidates[candidates.length - 1]!.kind
  }

  /**
   * List report worker sessions (optionally filtered by a linked document path — matching either `target_doc_path`
   * OR any entry in `periodic_report_runs.docs_updated`, so daily/weekly/monthly journals AND synced project docs
   * all show their linked worker sessions in the doc right sidebar).
   */
  async listWorkers(filter: { docPath?: string; scopeKind?: ReportScopeKind; period?: string; limit?: number } = {}): Promise<ReportWorkerSummary[]> {
    const where: string[] = []
    const args: unknown[] = []
    if (filter.docPath) {
      const cleanPath = filter.docPath.trim().replace(/\.md$/i, '')
      args.push(cleanPath)
      const pIdx = `$${String(args.length)}`
      where.push(
        `(w.target_doc_path = ${pIdx} OR EXISTS (
            SELECT 1 FROM periodic_report_runs r
            WHERE r.scope_key = w.scope_key
              AND EXISTS (SELECT 1 FROM jsonb_array_elements(r.docs_updated) el WHERE el->>'path' = ${pIdx})
          ))`,
      )
    }
    if (filter.scopeKind) {
      args.push(filter.scopeKind)
      where.push(`w.scope_kind = $${String(args.length)}`)
    }
    if (filter.period) {
      args.push(filter.period)
      where.push(`w.period_label = $${String(args.length)}`)
    }
    const limit = Math.min(Math.max(1, filter.limit ?? 30), 100)
    args.push(limit)

    const workerRows = (await this.d.db.query<{
      scope_key: string
      scope_kind: ReportScopeKind
      period_label: string
      timezone: string
      session_id: string
      state: 'active' | 'archived' | 'failed'
      reports_included: string[]
      target_doc_path: string | null
      created_at: string
      updated_at: string
      archived_at: string | null
    }>(
      `SELECT scope_key, scope_kind, period_label, timezone, session_id, state, reports_included, target_doc_path, created_at, updated_at, archived_at
         FROM report_worker_sessions w
        ${where.length > 0 ? 'WHERE ' + where.join(' AND ') : ''}
        ORDER BY w.updated_at DESC, w.scope_key DESC
        LIMIT $${String(args.length)}`,
      args,
    )).rows

    if (workerRows.length === 0) return []
    const keys = workerRows.map((w) => w.scope_key)
    const now = this.now()
    const runRows = (await this.d.db.query<{
      id: string
      scope_key: string
      report_kind: ReportKind
      period_key: string
      state: 'running' | 'delivered' | 'failed'
      headline: string | null
      has_handoff_body: boolean
      docs_updated: DocUpdateRef[]
      meta: unknown
      started_at: string
      delivered_at: string | null
      error: string | null
    } & JoinedWakeColumns>(
      `SELECT r.id, r.scope_key, r.report_kind, r.period_key, r.state, r.headline,
              (r.handoff_markdown IS NOT NULL AND length(trim(r.handoff_markdown)) > 0) AS has_handoff_body,
              r.docs_updated, r.meta, r.started_at, r.delivered_at, r.error,
              cw.id AS wake_id, cw.status AS wake_status, cw.attempts AS wake_attempts,
              cw.last_error AS wake_last_error, cw.available_at AS wake_available_at,
              cw.acked_at AS wake_acked_at, cw.expires_at AS wake_expires_at
         FROM periodic_report_runs r
         LEFT JOIN LATERAL (
           SELECT id, status, attempts, last_error, available_at, acked_at, expires_at
             FROM chief_wakes
            WHERE (CASE WHEN (r.meta->'handoff'->>'wake_id') ~ '^[0-9]+$' THEN (r.meta->'handoff'->>'wake_id')::bigint ELSE NULL END) = id
               OR dedupe_key = 'report_handoff:' || r.id
               OR dedupe_key LIKE 'report_handoff:' || r.id || ':retry:%'
            ORDER BY id DESC
            LIMIT 1
         ) cw ON true
        WHERE r.scope_key = ANY($1::text[])
        ORDER BY r.started_at ASC`,
      [keys],
    )).rows

    const runsByScope = new Map<string, ReportWorkerSummary['runs']>()
    for (const r of runRows) {
      const list = runsByScope.get(r.scope_key) ?? []
      list.push({
        id: r.id,
        reportKind: r.report_kind,
        periodKey: r.period_key,
        state: r.state,
        headline: r.headline,
        docsUpdated: Array.isArray(r.docs_updated) ? r.docs_updated : [],
        startedAt: Number(r.started_at),
        deliveredAt: r.delivered_at !== null ? Number(r.delivered_at) : null,
        error: r.error,
        ...deriveHandoffSummary(r, now),
      })
      runsByScope.set(r.scope_key, list)
    }

    return workerRows.map((w) => ({
      scopeKey: w.scope_key,
      scopeKind: w.scope_kind,
      periodLabel: w.period_label,
      timezone: w.timezone,
      sessionId: w.session_id,
      state: w.state,
      reportsIncluded: Array.isArray(w.reports_included) ? w.reports_included : [],
      targetDocPath: w.target_doc_path,
      createdAt: Number(w.created_at),
      updatedAt: Number(w.updated_at),
      archivedAt: w.archived_at !== null ? Number(w.archived_at) : null,
      runs: runsByScope.get(w.scope_key) ?? [],
    }))
  }

  async listRecentReports(limit = 30): Promise<RecentReportItem[]> {
    const safeLimit = Math.min(Math.max(1, limit), 100)
    const now = this.now()
    const rows = (await this.d.db.query<{
      id: string
      scope_key: string
      scope_kind: ReportScopeKind | null
      period_key: string
      report_kind: ReportKind
      worker_session_id: string | null
      worker_state: string | null
      target_doc_path: string | null
      state: 'running' | 'delivered' | 'failed'
      headline: string | null
      has_handoff_body: boolean
      docs_updated: DocUpdateRef[]
      meta: unknown
      started_at: string
      delivered_at: string | null
      error: string | null
    } & JoinedWakeColumns>(
      `SELECT r.id, r.scope_key, w.scope_kind, r.period_key, r.report_kind, r.worker_session_id, w.state AS worker_state,
              w.target_doc_path, r.state, r.headline,
              (r.handoff_markdown IS NOT NULL AND length(trim(r.handoff_markdown)) > 0) AS has_handoff_body,
              r.docs_updated, r.meta, r.started_at, r.delivered_at, r.error,
              cw.id AS wake_id, cw.status AS wake_status, cw.attempts AS wake_attempts,
              cw.last_error AS wake_last_error, cw.available_at AS wake_available_at,
              cw.acked_at AS wake_acked_at, cw.expires_at AS wake_expires_at
         FROM periodic_report_runs r
         LEFT JOIN report_worker_sessions w ON w.scope_key = r.scope_key
         LEFT JOIN LATERAL (
           SELECT id, status, attempts, last_error, available_at, acked_at, expires_at
             FROM chief_wakes
            WHERE (CASE WHEN (r.meta->'handoff'->>'wake_id') ~ '^[0-9]+$' THEN (r.meta->'handoff'->>'wake_id')::bigint ELSE NULL END) = id
               OR dedupe_key = 'report_handoff:' || r.id
               OR dedupe_key LIKE 'report_handoff:' || r.id || ':retry:%'
            ORDER BY id DESC
            LIMIT 1
         ) cw ON true
        ORDER BY r.started_at DESC
        LIMIT $1`,
      [safeLimit],
    )).rows

    return rows.map((r) => ({
      id: r.id,
      scopeKey: r.scope_key,
      scopeKind: r.scope_kind ?? (r.report_kind === 'weekly_review' ? 'weekly' : r.report_kind === 'monthly_review' ? 'monthly' : 'daily'),
      periodKey: r.period_key,
      reportKind: r.report_kind,
      workerSessionId: r.worker_session_id,
      workerState: r.worker_state,
      targetDocPath: r.target_doc_path,
      state: r.state,
      headline: r.headline,
      docsUpdated: Array.isArray(r.docs_updated) ? r.docs_updated : [],
      startedAt: Number(r.started_at),
      deliveredAt: r.delivered_at !== null ? Number(r.delivered_at) : null,
      error: r.error,
      ...deriveHandoffSummary(r, now),
    }))
  }

  /** Resolve lightweight factual user rhythm & preference cues for Chief's warm handoff turn (never throws). */
  private async loadHandoffRhythmContext(
    reportKind: ReportKind,
    scopeKey: string,
    periodKey: string,
    nowMs: number,
  ): Promise<string> {
    try {
      const ws = (await this.d.db.query<{ timezone: string | null }>(
        `SELECT timezone FROM report_worker_sessions WHERE scope_key=$1 LIMIT 1`,
        [scopeKey],
      )).rows[0]
      const tz = ws?.timezone?.trim() || (await this.d.policy?.get().catch(() => undefined))?.timezone || 'Asia/Shanghai'
      const date = /^\d{4}-\d{2}-\d{2}$/.test(periodKey) ? periodKey : localParts(nowMs, tz).date
      return await buildUserRhythmContext(this.d.db, { reportKind, date, timezone: tz, nowMs })
    } catch {
      return ''
    }
  }

  /** Resolve Reporter's configured supervisor target from `bots/org.md` (`null` = built-in Chief Anywhere, the default). */
  private async resolveReporterSupervisorTarget(): Promise<string | null> {
    if (!this.d.hub.botOrg) return null
    const reporter = await resolveReporterBot(this.d.db, this.d.hub, this.d.cfg).catch(() => null)
    const reporterId = reporter?.botId ?? reporter?.agentId ?? this.d.cfg.AA_REPORTER_AGENT_ID
    if (!reporterId) return null
    return this.d.hub.botOrg.resolveSupervisorWakeTarget(reporterId).catch(() => null)
  }
}
