/**
 * Deterministic observable-signal Smart Session Router (v4 C1).
 *
 * Strictly zero LLM calls — uses only observable PostgreSQL session, digest, ticket, and human-lease signals:
 *  1) Same-ticket Bot-started idle session (no human lease, matching agent/device/permission) -> `attach_warm`
 *  2) Same-project Bot-started idle session scored by file overlap + recency + health
 *     (`turnCount < N`, not compacted/handoff-split, distinct tickets `< M`, no human lease) -> `attach_warm`
 *  3) Otherwise -> `handoff_new` (with relevant source sessions for on-demand context handoff)
 *     or `fresh_new` (when no relevant prior sessions exist).
 *
 * Hard safety invariants (v4 B1, B2, B3):
 *  - NEVER selects a human-started session (`started_by === 'you'`) unless explicitly requested
 *    via `explicitSessionId` + `allowHumanStarted: true`.
 *  - NEVER selects a session with an active human lease (`human_lease_until > now` and not observer)
 *    for autonomous Bot dispatches (`userInitiated !== true`).
 *  - NEVER selects a human-stopped session (stopped after its last human turn) for autonomous Bot dispatches.
 *  - NEVER routes execution tasks onto a Project Bot's own chat session.
 */
import type { Db } from '../db/pool.ts'
import { extractSearchKeywords } from './related-sessions.ts'
import { normalizeProjectPath } from './paths.ts'
import { sessionNotChiefSql } from '../bots/session-identity.ts'

export const DEFAULT_ROUTER_MAX_TURN_COUNT = 40
export const DEFAULT_ROUTER_MAX_DISTINCT_TICKETS = 3
export const DEFAULT_ROUTER_MIN_SCORE = 4

export type SessionRouteAction = 'attach_warm' | 'handoff_new' | 'fresh_new'

export type SessionRouteRule =
  | 'explicit_session'
  | 'same_ticket_warm'
  | 'same_project_warm'
  | 'handoff_relevant'
  | 'fresh_no_match'

export interface RouteExecutionSessionParams {
  projectId?: string | null | undefined
  taskId?: string | null | undefined
  /** Optional explicit session ID requested by caller. */
  explicitSessionId?: string | null | undefined
  /** Must be true alongside `explicitSessionId` to ever target a `started_by === 'you'` session. */
  allowHumanStarted?: boolean | undefined
  /** True when directly triggered by a new human user command (bypasses soft human lease, v4 B3). */
  userInitiated?: boolean | undefined
  /** Required executor agent ID (e.g. `claude`, `codex`, `acp-antigravity`). */
  agentId?: string | null | undefined
  /** Required device ID. */
  deviceId?: string | null | undefined
  /** Optional working directory (used when `projectId` is absent). */
  cwd?: string | null | undefined
  /** Required permission mode (`read` | `write` | `full`). */
  permissionMode?: 'read' | 'write' | 'full' | undefined
  /** Task goal / message text for keyword & file-chain overlap scoring. */
  query?: string | undefined
  /** Optional explicit keywords for overlap scoring. */
  keywords?: readonly string[] | undefined
  /** Optional expected file paths for direct file-overlap scoring. */
  targetFiles?: readonly string[] | undefined
  /** Session IDs to exclude (e.g. caller's own session). */
  excludeSessionIds?: readonly string[] | undefined
  /** Agent IDs to exclude (e.g. Project Bot / Chief / worker bots). */
  excludeAgents?: readonly string[] | undefined
  /** Health threshold N: maximum `turnCount` allowed for cross-ticket warm attach (default 40). */
  maxTurnCount?: number | undefined
  /** Health threshold M: maximum distinct tickets already served by a session for cross-ticket warm attach (default 3). */
  maxDistinctTickets?: number | undefined
  /** Minimum overlap + recency score required for cross-ticket warm attach (default 4). */
  minOverlapScore?: number | undefined
  /** Injectable clock for deterministic testing. */
  now?: number | undefined
}

export interface SessionRouteCandidate {
  sessionId: string
  agentId: string
  title: string
  state: string
  startedBy: string
  turnCount: number
  distinctTickets: number
  compactedOrSplit: boolean
  humanLeaseActive: boolean
  humanStopped: boolean
  fileOverlapCount: number
  score: number
  eligible: boolean
  ineligibleReasons: string[]
}

export interface SessionRouteDecision {
  action: SessionRouteAction
  /** Populated iff `action === 'attach_warm'`. */
  sessionId?: string | undefined
  /** Relevant prior session IDs to hydrate via `buildContextTransferPacket` when `action === 'handoff_new'`. */
  handoffSourceSessionIds: string[]
  rule: SessionRouteRule
  /** Concise routing rationale suitable for dispatch logs & audit trails. */
  reason: string
  /** Set when an otherwise-eligible warm session was skipped specifically because of an active human lease. */
  blockedByHumanLease?: { sessionId: string; leaseUntil: number } | undefined
  /** Candidate session IDs excluded because they were started by the human user (`started_by === 'you'`). */
  excludedUserSessionIds?: string[] | undefined
  /** Top evaluated candidates (bounded to 8) for diagnostics. */
  candidates: SessionRouteCandidate[]
}

interface RouterSessionRow {
  id: string
  agent_id: string
  device_id: string | null
  title: string
  cwd: string | null
  state: string
  started_by: string
  writes: boolean
  permission_mode: string | null
  task_id: string | null
  project_id: string | null
  privacy: string
  kind: string
  worker: boolean
  turn_count: number
  turn_active: boolean
  queued_count: number
  last_at: number | string
  rebound_at: number | string | null
  last_human_turn_at: number | string | null
  human_lease_until: number | string | null
  human_presence_mode: string | null
  last_human_stopped_at: number | string | null
  brief_summary: string | null
  rolling_summary: string | null
  last_turn_at: number | string | null
}

interface RouterDigestEntryRow {
  session_id: string
  turn: number
  turn_ref: unknown
  query_summary: string | null
  reply_summary: string | null
  reply_text: string | null
  files_touched: { paths?: string[]; total?: number; readHot?: string[] } | null
}

const COMPACTION_SPLIT_MARKER_RE = /\[(?:Checkpoint\s+\d+|Handoff\s*·\s*part\s+\d+)\]/i

function normalizePathTokens(raw: string): { lower: string; base: string; tail2: string } {
  const lower = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '').toLowerCase()
  const segs = lower.split('/').filter(Boolean)
  const base = segs[segs.length - 1] ?? lower
  const tail2 = segs.length >= 2 ? `${segs[segs.length - 2]}/${base}` : base
  return { lower, base, tail2 }
}

function effectivePermission(row: Pick<RouterSessionRow, 'permission_mode' | 'writes'>): 'read' | 'write' | 'full' {
  if (row.permission_mode === 'read' || row.permission_mode === 'write' || row.permission_mode === 'full') {
    return row.permission_mode
  }
  // Legacy / imported writable sessions without explicit `permission_mode` are treated as full-capable for reuse compatibility.
  return row.writes ? 'full' : 'read'
}

export function isPermissionCompatible(
  sessionPerm: 'read' | 'write' | 'full',
  required: 'read' | 'write' | 'full' | undefined,
): boolean {
  if (!required) return true
  if (required === 'read') return true
  if (required === 'write') return sessionPerm === 'write' || sessionPerm === 'full'
  return sessionPerm === 'full'
}

function stripRouterAgentPrefix(raw: string | null | undefined): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const idx = trimmed.indexOf(':')
  return idx > 0 ? (trimmed.slice(idx + 1).trim() || trimmed) : trimmed
}

function isHumanLeaseActive(row: RouterSessionRow, now: number, userInitiated: boolean): boolean {
  if (userInitiated) return false
  if (row.human_presence_mode === 'observer') return false
  const until = row.human_lease_until !== null ? Number(row.human_lease_until) : 0
  return Number.isFinite(until) && until > now
}

function isHumanStoppedUnresolved(row: RouterSessionRow, userInitiated: boolean): boolean {
  if (userInitiated) return false
  const stoppedAt = row.last_human_stopped_at !== null ? Number(row.last_human_stopped_at) : 0
  if (!Number.isFinite(stoppedAt) || stoppedAt <= 0) return false
  const lastHumanTurn = row.last_human_turn_at !== null ? Number(row.last_human_turn_at) : 0
  return stoppedAt >= lastHumanTurn
}

function recencyBonusMs(ageMs: number): number {
  if (ageMs <= 60 * 60_000) return 3
  if (ageMs <= 6 * 60 * 60_000) return 2
  if (ageMs <= 24 * 60 * 60_000) return 1
  if (ageMs <= 72 * 60 * 60_000) return 0.5
  return 0
}

function isCompactedTurnRef(raw: unknown): boolean {
  return Boolean(raw && typeof raw === 'object' && (raw as Record<string, unknown>)['compacted'] === true)
}

const SESSION_SELECT = `
  SELECT s.id, s.agent_id, s.device_id, s.title, s.cwd, s.state, s.started_by, s.writes, s.permission_mode,
         s.task_id, s.project_id, s.privacy, s.kind, s.worker, s.turn_count, s.turn_active, s.queued_count,
         s.last_at, s.rebound_at, s.last_human_turn_at, s.human_lease_until, s.human_presence_mode, s.last_human_stopped_at,
         h.brief_summary, h.rolling_summary, h.last_turn_at
    FROM sessions s
    LEFT JOIN session_digest_head h ON h.session_id = s.id
`

export async function routeExecutionSession(
  db: Db,
  params: RouteExecutionSessionParams,
): Promise<SessionRouteDecision> {
  const now = params.now ?? Date.now()
  const userInitiated = params.userInitiated === true
  const maxTurnCount = Math.max(1, params.maxTurnCount ?? DEFAULT_ROUTER_MAX_TURN_COUNT)
  const maxDistinctTickets = Math.max(1, params.maxDistinctTickets ?? DEFAULT_ROUTER_MAX_DISTINCT_TICKETS)
  const minOverlapScore = params.minOverlapScore ?? DEFAULT_ROUTER_MIN_SCORE
  const excludeSessionSet = new Set((params.excludeSessionIds ?? []).map((s) => s.trim()).filter(Boolean))
  const excludeAgentSet = new Set((params.excludeAgents ?? []).map((a) => a.trim()).filter(Boolean))
  const taskId = params.taskId?.trim() || null
  const projectId = params.projectId?.trim() || null
  const explicitSessionId = params.explicitSessionId?.trim() || null
  const requiredAgentId = stripRouterAgentPrefix(params.agentId)
  const requiredDeviceId = params.deviceId?.trim() || null
  const requiredCwd = params.cwd?.trim() || null

  // 1) Gather candidate session rows from observable DB sources.
  const candidateMap = new Map<string, RouterSessionRow>()
  const sameTicketIds = new Set<string>()

  const addRows = (rows: readonly RouterSessionRow[], markSameTicket = false): void => {
    for (const r of rows) {
      if (r.kind !== 'normal' || r.worker === true) continue
      if (excludeSessionSet.has(r.id) && r.id !== explicitSessionId) continue
      if (excludeAgentSet.has(r.agent_id) && r.id !== explicitSessionId) continue
      if (!candidateMap.has(r.id)) candidateMap.set(r.id, r)
      if (markSameTicket) sameTicketIds.add(r.id)
    }
  }

  if (explicitSessionId) {
    const res = await db.query<RouterSessionRow>(`${SESSION_SELECT} WHERE s.id = $1 LIMIT 1`, [explicitSessionId])
    addRows(res.rows)
  }

  if (taskId) {
    // Sessions bound directly via `sessions.task_id`, `tasks.session_ids`, or `agent_dispatch_receipts.task_id`
    const res = await db.query<RouterSessionRow>(
      `${SESSION_SELECT}
        WHERE s.kind = 'normal' AND s.worker = false
          AND (
            s.task_id = $1
            OR s.id IN (
              SELECT jsonb_array_elements_text(t.session_ids)
                FROM tasks t
               WHERE t.id = $1 AND jsonb_typeof(t.session_ids) = 'array'
            )
            OR s.id IN (
              SELECT DISTINCT r.session_id
                FROM agent_dispatch_receipts r
               WHERE r.task_id = $1
            )
          )
        ORDER BY COALESCE(h.last_turn_at, s.last_at) DESC, s.id ASC
        LIMIT 20`,
      [taskId],
    )
    addRows(res.rows, true)
  }

  if (projectId) {
    const res = await db.query<RouterSessionRow>(
      `${SESSION_SELECT}
        WHERE s.project_id = $1 AND s.kind = 'normal' AND s.worker = false AND s.state <> 'archived'
          AND s.bot_id IS NULL AND ${sessionNotChiefSql('s')}
        ORDER BY COALESCE(h.last_turn_at, s.last_at) DESC, s.id ASC
        LIMIT 60`,
      [projectId],
    )
    addRows(res.rows)
  } else if (requiredCwd) {
    const normReqCwd = normalizeProjectPath(requiredCwd)
    const args: unknown[] = []
    let devClause = ''
    if (requiredDeviceId) {
      args.push(requiredDeviceId)
      devClause = ` AND s.device_id = $${String(args.length)}`
    }
    const res = await db.query<RouterSessionRow>(
      `${SESSION_SELECT}
        WHERE s.cwd IS NOT NULL${devClause} AND s.kind = 'normal' AND s.worker = false AND s.state <> 'archived'
          AND s.bot_id IS NULL AND ${sessionNotChiefSql('s')}
        ORDER BY COALESCE(h.last_turn_at, s.last_at) DESC, s.id ASC
        LIMIT 80`,
      args,
    )
    addRows(
      res.rows.filter((r) => {
        if (!r.cwd) return false
        const candNorm = normalizeProjectPath(r.cwd)
        return candNorm === normReqCwd || candNorm.startsWith(`${normReqCwd}/`) || normReqCwd.startsWith(`${candNorm}/`)
      }),
    )
  }

  if (candidateMap.size === 0) {
    return {
      action: 'fresh_new',
      handoffSourceSessionIds: [],
      rule: 'fresh_no_match',
      reason: '未找到同工单或同项目相关会话，开启全新执行会话。',
      candidates: [],
    }
  }

  const allIds = [...candidateMap.keys()]

  // Exclude Project Bot chat sessions unconditionally from ever being selected as execution targets
  // (even if passed via `explicitSessionId`).
  const botSessRows = (await db.query<{ bot_session_id: string }>(
    `SELECT bot_session_id FROM projects WHERE bot_session_id = ANY($1::text[])`,
    [allIds],
  )).rows
  const projectBotSessionIds = new Set(botSessRows.map((r) => r.bot_session_id))
  for (const bid of projectBotSessionIds) {
    candidateMap.delete(bid)
    sameTicketIds.delete(bid)
  }

  const evalIds = [...candidateMap.keys()]
  if (evalIds.length === 0) {
    return {
      action: 'fresh_new',
      handoffSourceSessionIds: [],
      rule: 'fresh_no_match',
      reason: '仅存在项目管家主会话，无可用执行会话，开启全新执行会话。',
      candidates: [],
    }
  }

  // 2) Batched observable signals: digest entries (files + compaction/split markers) & distinct ticket counts.
  const [entryRes, receiptTicketsRes, taskSessionsRes] = await Promise.all([
    db.query<RouterDigestEntryRow>(
      `SELECT session_id, turn, turn_ref, query_summary, query_text, reply_summary, reply_text, files_touched
         FROM (
           SELECT session_id, turn, turn_ref, query_summary, query_text, reply_summary, reply_text, files_touched,
                  row_number() OVER (PARTITION BY session_id ORDER BY turn DESC) AS rn
             FROM session_digest_entry
            WHERE session_id = ANY($1::text[])
         ) ranked
        WHERE rn <= 20 OR turn = 0
        ORDER BY session_id, turn DESC`,
      [evalIds],
    ),
    db.query<{ session_id: string; task_id: string }>(
      `SELECT DISTINCT session_id, task_id
         FROM agent_dispatch_receipts
        WHERE session_id = ANY($1::text[]) AND task_id IS NOT NULL`,
      [evalIds],
    ),
    db.query<{ session_id: string; task_id: string }>(
      `SELECT DISTINCT elem AS session_id, t.id AS task_id
         FROM tasks t, jsonb_array_elements_text(t.session_ids) AS elem
        WHERE jsonb_typeof(t.session_ids) = 'array' AND elem = ANY($1::text[])`,
      [evalIds],
    ),
  ])

  const entriesBySession = new Map<string, RouterDigestEntryRow[]>()
  for (const e of entryRes.rows) {
    const list = entriesBySession.get(e.session_id) ?? []
    list.push(e)
    entriesBySession.set(e.session_id, list)
  }

  const ticketsBySession = new Map<string, Set<string>>()
  const noteTicket = (sid: string, tid: string | null | undefined): void => {
    if (!tid) return
    let set = ticketsBySession.get(sid)
    if (!set) {
      set = new Set<string>()
      ticketsBySession.set(sid, set)
    }
    set.add(tid)
  }
  for (const r of candidateMap.values()) noteTicket(r.id, r.task_id)
  for (const r of receiptTicketsRes.rows) noteTicket(r.session_id, r.task_id)
  for (const r of taskSessionsRes.rows) noteTicket(r.session_id, r.task_id)

  // Prepare target file tokens and search keywords once.
  const targetFileTokens = (params.targetFiles ?? [])
    .map((f) => f.trim())
    .filter(Boolean)
    .map(normalizePathTokens)
  const keywords = extractSearchKeywords({
    query: params.query,
    keywords: [
      ...(params.keywords ?? []),
      ...(params.targetFiles ?? []),
    ],
  })

  // 3) Evaluate observable metrics for every candidate session.
  interface EvaluatedCandidate {
    row: RouterSessionRow
    sameTicket: boolean
    humanLeaseActive: boolean
    humanStopped: boolean
    compactedOrSplit: boolean
    distinctTickets: number
    fileOverlapCount: number
    contentOverlapScore: number
    totalScore: number
    lastActiveAt: number
    sameTicketEligible: boolean
    sameTicketReasons: string[]
    sameProjectEligible: boolean
    sameProjectReasons: string[]
  }

  const evaluated: EvaluatedCandidate[] = []

  for (const row of candidateMap.values()) {
    const sameTicket = sameTicketIds.has(row.id) || (taskId !== null && row.task_id === taskId)
    const entries = entriesBySession.get(row.id) ?? []
    const leaseActive = isHumanLeaseActive(row, now, userInitiated)
    const stopped = isHumanStoppedUnresolved(row, userInitiated)
    const ticketSet = ticketsBySession.get(row.id) ?? new Set<string>()
    const distinctTickets = ticketSet.size

    let compactedOrSplit = false
    const wasRebound = row.rebound_at !== null
    const editedFiles: string[] = []
    const seenEdited = new Set<string>()
    const readHotFiles: string[] = []
    const seenReadHot = new Set<string>()
    const textParts: string[] = []

    if (row.privacy === 'normal') {
      if (row.title) textParts.push(row.title)
      if (row.brief_summary) textParts.push(row.brief_summary)
      if (row.rolling_summary) textParts.push(row.rolling_summary)
    }

    for (const e of entries) {
      if (e.turn === 0 && isCompactedTurnRef(e.turn_ref)) compactedOrSplit = true
      if (
        (e.reply_text && COMPACTION_SPLIT_MARKER_RE.test(e.reply_text)) ||
        (e.reply_summary && COMPACTION_SPLIT_MARKER_RE.test(e.reply_summary))
      ) {
        compactedOrSplit = true
      }
      if (row.privacy !== 'normal') continue
      for (const p of e.files_touched?.paths ?? []) {
        if (typeof p === 'string' && p.trim() !== '' && !seenEdited.has(p)) {
          seenEdited.add(p)
          editedFiles.push(p)
        }
      }
      for (const p of e.files_touched?.readHot ?? []) {
        if (typeof p === 'string' && p.trim() !== '' && !seenReadHot.has(p)) {
          seenReadHot.add(p)
          readHotFiles.push(p)
        }
      }
      if (e.query_summary) textParts.push(e.query_summary)
      if ((e as RouterDigestEntryRow & { query_text?: string | null }).query_text) textParts.push(String((e as RouterDigestEntryRow & { query_text?: string | null }).query_text).slice(0, 400))
      if (e.reply_summary) textParts.push(e.reply_summary)
      if (e.reply_text) textParts.push(e.reply_text.slice(0, 500))
    }

    // Score direct file overlap + keyword overlap against filesEdited / filesReadHot / summaries.
    const editedTokens = editedFiles.map(normalizePathTokens)
    const readHotTokens = readHotFiles.map(normalizePathTokens)
    const matchedFiles = new Set<string>()
    let fileScore = 0
    let textScore = 0

    for (const tf of targetFileTokens) {
      let hitEdited = false
      for (const ef of editedTokens) {
        if (ef.lower === tf.lower || ef.lower.endsWith(`/${tf.lower}`) || tf.lower.endsWith(`/${ef.lower}`) || ef.tail2 === tf.tail2) {
          matchedFiles.add(ef.lower)
          fileScore += 6
          hitEdited = true
          break
        }
        if (ef.base === tf.base && ef.base.length >= 4) {
          matchedFiles.add(ef.lower)
          fileScore += 4
          hitEdited = true
          break
        }
      }
      if (!hitEdited) {
        for (const rf of readHotTokens) {
          if (rf.lower === tf.lower || rf.tail2 === tf.tail2 || (rf.base === tf.base && rf.base.length >= 4)) {
            matchedFiles.add(rf.lower)
            fileScore += 3
            break
          }
        }
      }
    }
    fileScore = Math.min(fileScore, 24)

    const hayLower = textParts.join('\n').toLowerCase()
    let kwFileScore = 0
    let kwTextScore = 0
    for (const kw of keywords) {
      let hitFile = false
      for (const ef of editedTokens) {
        if (ef.lower.includes(kw)) {
          matchedFiles.add(ef.lower)
          hitFile = true
          break
        }
      }
      if (!hitFile) {
        for (const rf of readHotTokens) {
          if (rf.lower.includes(kw)) {
            matchedFiles.add(rf.lower)
            hitFile = true
            break
          }
        }
      }
      if (hitFile) {
        kwFileScore += 3
      } else if (hayLower.includes(kw)) {
        kwTextScore += 1.5
      }
    }
    fileScore += Math.min(kwFileScore, 12)
    textScore += Math.min(kwTextScore, 8)

    const contentOverlapScore = fileScore + textScore
    const lastActiveAt = Math.max(
      Number(row.last_turn_at ?? 0) || 0,
      Number(row.last_at ?? 0) || 0,
    )
    const recency = contentOverlapScore > 0 && lastActiveAt > 0
      ? recencyBonusMs(Math.max(0, now - lastActiveAt))
      : 0
    const reboundPenalty = wasRebound ? 1.5 : 0
    const totalScore = Math.max(0, Math.round((contentOverlapScore + recency - reboundPenalty) * 10) / 10)

    const perm = effectivePermission(row)
    const commonBlockers = (allowHuman: boolean): string[] => {
      const reasons: string[] = []
      if (!allowHuman && row.started_by === 'you') reasons.push('started_by=you')
      if (row.state !== 'idle' || row.turn_active || row.queued_count > 0) {
        reasons.push(`not_idle(state=${row.state},queued=${String(row.queued_count)})`)
      }
      if (requiredAgentId && row.agent_id !== requiredAgentId) {
        reasons.push(`agent_mismatch(${row.agent_id}!=${requiredAgentId})`)
      }
      if (requiredDeviceId && row.device_id !== requiredDeviceId) {
        reasons.push(`device_mismatch`)
      }
      if (!isPermissionCompatible(perm, params.permissionMode)) {
        reasons.push(`permission_mismatch(${perm}!=${String(params.permissionMode)})`)
      }
      if (leaseActive) reasons.push('human_lease_active')
      if (stopped) reasons.push('human_stopped')
      return reasons
    }

    const sameTicketReasons = commonBlockers(false)
    if (row.turn_count >= maxTurnCount) sameTicketReasons.push(`turn_count>=${String(maxTurnCount)}`)
    if (compactedOrSplit) sameTicketReasons.push('compacted_or_split')
    const sameTicketEligible = sameTicket && sameTicketReasons.length === 0

    const sameProjectReasons = [...commonBlockers(false)]
    if (row.privacy !== 'normal') sameProjectReasons.push(`privacy=${row.privacy}`)
    if (row.turn_count >= maxTurnCount) sameProjectReasons.push(`turn_count>=${String(maxTurnCount)}`)
    if (compactedOrSplit) sameProjectReasons.push('compacted_or_split')
    // Count distinct tickets EXCLUDING current taskId when checking ticket saturation.
    const otherTickets = taskId ? [...ticketSet].filter((t) => t !== taskId).length : distinctTickets
    if (otherTickets >= maxDistinctTickets) sameProjectReasons.push(`distinct_tickets>=${String(maxDistinctTickets)}`)
    if (totalScore < minOverlapScore) sameProjectReasons.push(`score<${String(minOverlapScore)}`)
    const sameProjectEligible = sameProjectReasons.length === 0

    evaluated.push({
      row,
      sameTicket,
      humanLeaseActive: leaseActive,
      humanStopped: stopped,
      compactedOrSplit,
      distinctTickets,
      fileOverlapCount: matchedFiles.size,
      contentOverlapScore,
      totalScore,
      lastActiveAt,
      sameTicketEligible,
      sameTicketReasons,
      sameProjectEligible,
      sameProjectReasons,
    })
  }

  const toCandidateView = (e: EvaluatedCandidate): SessionRouteCandidate => ({
    sessionId: e.row.id,
    agentId: e.row.agent_id,
    title: e.row.title,
    state: e.row.state,
    startedBy: e.row.started_by,
    turnCount: e.row.turn_count,
    distinctTickets: e.distinctTickets,
    compactedOrSplit: e.compactedOrSplit,
    humanLeaseActive: e.humanLeaseActive,
    humanStopped: e.humanStopped,
    fileOverlapCount: e.fileOverlapCount,
    score: e.totalScore,
    eligible: e.sameTicketEligible || e.sameProjectEligible,
    ineligibleReasons: e.sameTicket ? e.sameTicketReasons : e.sameProjectReasons,
  })

  const rankedViews = [...evaluated]
    .sort((a, b) => Number(b.sameTicket) - Number(a.sameTicket) || b.totalScore - a.totalScore || b.lastActiveAt - a.lastActiveAt)
    .slice(0, 8)
    .map(toCandidateView)

  // Track if a same-ticket (or top related) session was blocked ONLY by an active human lease.
  const findLeaseBlocked = (): { sessionId: string; leaseUntil: number } | undefined => {
    const blocked = evaluated.find(
      (e) =>
        e.humanLeaseActive &&
        e.row.started_by !== 'you' &&
        (e.sameTicket
          ? e.sameTicketReasons.length === 1 && e.sameTicketReasons[0] === 'human_lease_active'
          : e.sameProjectReasons.length === 1 && e.sameProjectReasons[0] === 'human_lease_active'),
    )
    if (!blocked || blocked.row.human_lease_until === null) return undefined
    return { sessionId: blocked.row.id, leaseUntil: Number(blocked.row.human_lease_until) }
  }
  const blockedByHumanLease = findLeaseBlocked()
  const excludedUserSessionIds = evaluated
    .filter((e) => e.row.started_by === 'you')
    .map((e) => e.row.id)

  // Rule 0: Explicit session request
  if (explicitSessionId) {
    const exp = evaluated.find((e) => e.row.id === explicitSessionId)
    if (exp) {
      const allowHuman = params.allowHumanStarted === true
      const perm = effectivePermission(exp.row)
      const ok =
        (allowHuman || exp.row.started_by !== 'you') &&
        exp.row.state === 'idle' &&
        !exp.row.turn_active &&
        exp.row.queued_count === 0 &&
        !exp.humanLeaseActive &&
        !exp.humanStopped &&
        (!requiredAgentId || exp.row.agent_id === requiredAgentId) &&
        (!requiredDeviceId || exp.row.device_id === requiredDeviceId) &&
        isPermissionCompatible(perm, params.permissionMode)
      if (ok) {
        const remainingExcludedUsers = excludedUserSessionIds.filter((id) => id !== exp.row.id)
        return {
          action: 'attach_warm',
          sessionId: exp.row.id,
          handoffSourceSessionIds: [],
          rule: 'explicit_session',
          reason: `命中显式指定会话 ${exp.row.id}（${exp.row.agent_id}，空闲且权限兼容）。`,
          ...(remainingExcludedUsers.length > 0 ? { excludedUserSessionIds: remainingExcludedUsers } : {}),
          candidates: rankedViews,
        }
      }
    }
  }

  // Rule 1: Same-ticket Bot-started idle session (no human lease, healthy turn/compaction limits, matching agent/device/permission) -> attach_warm
  const sameTicketMatches = evaluated
    .filter((e) => e.sameTicketEligible)
    .sort((a, b) => Number(a.compactedOrSplit) - Number(b.compactedOrSplit) || a.row.turn_count - b.row.turn_count || b.lastActiveAt - a.lastActiveAt)
  if (sameTicketMatches.length > 0) {
    const pick = sameTicketMatches[0]!
    return {
      action: 'attach_warm',
      sessionId: pick.row.id,
      handoffSourceSessionIds: [],
      rule: 'same_ticket_warm',
      reason: `复用同工单空闲 Bot 会话 ${pick.row.id}（${pick.row.agent_id}，turn=${String(pick.row.turn_count)}，无人类租约，权限兼容）。`,
      ...(excludedUserSessionIds.length > 0 ? { excludedUserSessionIds } : {}),
      candidates: rankedViews,
    }
  }

  // Rule 2: Same-project Bot-started idle session scored by file overlap + recency + health -> attach_warm
  const sameProjectMatches = evaluated
    .filter((e) => e.sameProjectEligible)
    .sort((a, b) => b.totalScore - a.totalScore || b.fileOverlapCount - a.fileOverlapCount || b.lastActiveAt - a.lastActiveAt)
  if (sameProjectMatches.length > 0) {
    const pick = sameProjectMatches[0]!
    return {
      action: 'attach_warm',
      sessionId: pick.row.id,
      handoffSourceSessionIds: [],
      rule: 'same_project_warm',
      reason: `复用同项目高相关健康 Bot 会话 ${pick.row.id}（score=${String(pick.totalScore)}，文件重叠=${String(pick.fileOverlapCount)}，turns=${String(pick.row.turn_count)}<${String(maxTurnCount)}，工单数=${String(pick.distinctTickets)}<${String(maxDistinctTickets)}）。`,
      ...(excludedUserSessionIds.length > 0 ? { excludedUserSessionIds } : {}),
      candidates: rankedViews,
    }
  }

  // Rule 3: Otherwise -> handoff_new (if relevant normal-privacy prior sessions exist) or fresh_new
  const handoffSources = evaluated
    .filter((e) => e.row.privacy === 'normal' && (e.sameTicket || e.contentOverlapScore >= 2))
    .sort((a, b) => Number(b.sameTicket) - Number(a.sameTicket) || b.totalScore - a.totalScore || b.lastActiveAt - a.lastActiveAt)
    .slice(0, 3)
    .map((e) => e.row.id)

  if (handoffSources.length > 0) {
    const leaseNote = blockedByHumanLease ? `（原热会话 ${blockedByHumanLease.sessionId} 存在人类活跃租约）` : ''
    return {
      action: 'handoff_new',
      handoffSourceSessionIds: handoffSources,
      rule: 'handoff_relevant',
      reason: `无满足健康/协作约束的可复用空闲 Bot 会话${leaseNote}，新开会话并按需携带 ${String(handoffSources.length)} 个相关历史会话的上下文搬运包（${handoffSources.join(', ')}）。`,
      ...(blockedByHumanLease ? { blockedByHumanLease } : {}),
      ...(excludedUserSessionIds.length > 0 ? { excludedUserSessionIds } : {}),
      candidates: rankedViews,
    }
  }

  return {
    action: 'fresh_new',
    handoffSourceSessionIds: [],
    rule: 'fresh_no_match',
    reason: '同项目无足够文件/上下文重叠的历史会话，直接开启全新执行会话。',
    ...(blockedByHumanLease ? { blockedByHumanLease } : {}),
    ...(excludedUserSessionIds.length > 0 ? { excludedUserSessionIds } : {}),
    candidates: rankedViews,
  }
}
