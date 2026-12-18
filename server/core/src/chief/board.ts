/**
 * `buildChiefBoard(db)`: the per-turn context block for the Chief (super-agent-tools §3.7 "每轮注入"), hard-capped at `maxChars` (default 2,500). Own work.
 * Order of importance (what survives truncation first): device roster, pending approvals, open tasks, then one line per session (active first, then last 24 h,
 * then task-related). The text is deterministic for unchanged state (durations are bucketed) so the bridge only re-injects when `hash` changes.
 * Private sessions contribute state/title only; sensitive ones never show query/reply text (they have none stored).
 */
import { createHash } from 'node:crypto'
import { BUILTIN_MONITOR_AGENT_ID, BUILTIN_REPORTER_AGENT_ID, LIMITS, isBuiltinWorkerBotName } from '@anywhereai/protocol'
import type { Db } from '../db/pool.ts'
import { truncateText } from '../digest/summarize.ts'
import { effectiveSessionIdentitySql, sessionNotChiefSql } from '../bots/session-identity.ts'

/** L0 hot-pulse board cap: max unfolded hot/warm sessions injected per turn into Chief. */
export const SUPER_AGENT_BOARD_MAX_SESSIONS = 8
/** L1 index cap: max session summary cards returned per Super Agent list/board call (`agent_digest`, `agent_sessions`, `project_sessions`, `project_board`). */
export const SUPER_AGENT_MAX_SESSION_DIGESTS = 10
/** Topic / hybrid-search cap: max matched sessions × max hit snippets per session (prevents N×M blowups). */
export const SUPER_AGENT_TOPIC_MAX_SESSIONS = 5
export const SUPER_AGENT_TOPIC_ENTRIES_PER_SESSION = 2
/** L2 single-session drill-down cap: recent turn summaries returned alongside compressed history prefix. */
export const SUPER_AGENT_SINGLE_SESSION_MAX_ENTRIES = 10
/** L1 short one-sentence summary cap per session card. */
export const SUPER_AGENT_BRIEF_MAX_CHARS = 150
/** Dormant sessions older than 7 days without active work/tasks are excluded from L0 default board (still searchable via FTS/hybrid). */
export const SUPER_AGENT_WARM_WINDOW_MS = 7 * 24 * 3_600_000

export interface BoardOpts {
  maxChars?: number
  /** Hard cap on unfolded hot/warm session summary lines shown on the L0 board (default: `SUPER_AGENT_BOARD_MAX_SESSIONS = 8`). */
  maxSessions?: number
  now?: number
  /** live presence; without it the roster shows devices without an online flag */
  isOnline?: (deviceId: string) => boolean
  offlineSince?: (deviceId: string) => number | undefined
  /** the Chief's own board read marks the monitor notices as seen (the user-facing board does not) */
  markRead?: boolean | undefined
}
/** Durable presence row returned with the board (`device_presence`); it is data, never a session event. */
export interface BoardPresence { deviceId: string; state: 'online' | 'intermittent' | 'offline'; lastSeenAt: number | null; offlineSince: number | null; revision: number }
export interface Board { text: string; chars: number; hash: string; truncated: boolean; presence: BoardPresence[]; counts: { devices: number; sessions: number; approvals: number; openTasks: number; notices: number; candidates: number; proposalsPending: number } }

const HOUR = 3_600_000
const bucket = (ms: number): string => {
  const m = Math.floor(ms / 60_000)
  if (m < 5) return '<5m'
  if (m < 60) return `${String(Math.floor(m / 5) * 5)}m`
  const h = Math.floor(m / 60)
  return h < 48 ? `${String(h)}h` : `${String(Math.floor(h / 24))}d`
}
/** Keep the last two path segments: enough to recognise a project, never a home directory. */
export const shortPath = (p: string | null): string => {
  if (!p) return '-'
  const parts = p.split(/[\\/]+/).filter(Boolean)
  return parts.length <= 2 ? p.replace(/^\/Users\/[^/]+|^\/home\/[^/]+|^[A-Za-z]:\\Users\\[^\\]+/, '~') : '…/' + parts.slice(-2).join('/')
}

export async function buildChiefBoard(db: Db, o: BoardOpts = {}): Promise<Board> {
  const max = Math.max(300, o.maxChars ?? LIMITS.chief.boardChars)
  const now = o.now ?? Date.now()
  const devices = (await db.query<{ id: string; name: string; node_hello: { agents?: { id: string; name?: string; kind?: string; state?: string; engine?: { runtime?: string } }[] } | null }>(
    `SELECT id, name, node_hello FROM devices WHERE revoked_at IS NULL ORDER BY created_at, id LIMIT 50`)).rows
  const isBuiltinWorkerDecl = (a: { id: string; name?: string; kind?: string }): boolean =>
    a.id === BUILTIN_MONITOR_AGENT_ID
    || a.id === BUILTIN_REPORTER_AGENT_ID
    || (a.kind === 'server-bot' && isBuiltinWorkerBotName(a.name))
  const builtinWorkerAgentIds = new Set<string>([BUILTIN_MONITOR_AGENT_ID, BUILTIN_REPORTER_AGENT_ID])
  for (const d of devices) {
    for (const a of d.node_hello?.agents ?? []) {
      if (isBuiltinWorkerDecl(a)) builtinWorkerAgentIds.add(a.id)
    }
  }
  const sessions = (await db.query<{
    id: string; agent_id: string; device_id: string | null; title: string; cwd: string | null; state: string; working_mode: string | null; privacy: string; task_id: string | null; project_id: string | null; last_at: number; pending_requests: string[]
    live_query: string | null; live_since: number | null; brief_summary: string | null; query_summary: string | null; reply_summary: string | null; outcome: string | null
  }>(
    `SELECT s.id, s.agent_id, s.device_id, s.title, s.cwd, s.state, s.working_mode, s.privacy, s.task_id, s.project_id, s.last_at, s.pending_requests, h.live_query, h.live_since, h.brief_summary,
            e.query_summary, e.reply_summary, e.outcome
       FROM sessions s LEFT JOIN session_digest_head h ON h.session_id = s.id
       LEFT JOIN LATERAL (SELECT query_summary, reply_summary, outcome FROM session_digest_entry WHERE session_id = s.id ORDER BY turn DESC LIMIT 1) e ON true
      WHERE s.kind = 'normal' AND s.worker = false AND s.state <> 'archived'
        AND NOT (${effectiveSessionIdentitySql('s')} = ANY($1::text[]))
        AND ${sessionNotChiefSql('s')}
      ORDER BY s.last_at DESC, s.id LIMIT 300`,
    [[...builtinWorkerAgentIds]],
  )).rows
  const projects = (await db.query<{
    id: string; name: string; slug: string; status: string; device_id: string; root_path: string; doc_path: string | null
    bot_agent_id: string | null; bot_session_id: string | null; status_summary: string
  }>(
    `SELECT id, name, slug, status, device_id, root_path, doc_path, bot_agent_id, bot_session_id, status_summary
       FROM projects
      WHERE status <> 'archived'
      ORDER BY updated_at DESC, created_at DESC, id ASC
      LIMIT 100`)).rows
  const tasks = (await db.query<{ id: string; title: string; state: string; session_ids: string[] | null; proposal_id: string | null }>(
    `SELECT id, title, state, session_ids, proposal_id FROM tasks WHERE state NOT IN ('done','cancelled','failed') ORDER BY updated_at DESC, id LIMIT 30`)).rows
  const pendingCards = (await db.query<{
    id: string; card_kind: string | null; turn_state: string | null; title: string | null; session_id: string | null; linked_todos: unknown; owner_agent_id: string | null
  }>(
    `SELECT id, card_kind, turn_state, title, session_id, linked_todos, owner_agent_id
       FROM acceptances
      WHERE status = 'pending'
      ORDER BY (turn_state IN ('waiting_agent', 'stale_no_reply')) DESC, updated_at DESC, id ASC
      LIMIT 8`)).rows
  // Durable delivery summaries survive the in-memory wake feed's restart gap (excluding archived sessions).
  const deliveries = (await db.query<{request_id:string;agent_id:string;session_id:string;session_privacy:string|null;completion:{outcome:string;replySummary?:string;privacy?:string}}>(
    `SELECT r.request_id,r.agent_id,r.session_id,s.privacy AS session_privacy,r.completion
       FROM agent_dispatch_receipts r
       LEFT JOIN sessions s ON s.id = r.session_id
      WHERE r.completed_at IS NOT NULL AND r.suppressed_at IS NULL AND r.completion IS NOT NULL AND r.reply_to='chief' AND COALESCE(s.state, 'idle') <> 'archived'
      ORDER BY r.completed_at DESC,r.request_id LIMIT 4`)).rows
  const devName = new Map(devices.map((d) => [d.id, d.name]))
  // Durable presence: one row per device, read on demand. Never written into a session timeline (bugfix-contract §3.8).
  const presence: BoardPresence[] = (await db.query<{ device_id: string; state: BoardPresence['state']; last_seen_at: number | null; offline_since: number | null; revision: number }>(
    `SELECT d.id AS device_id, COALESCE(p.state, 'offline') AS state, p.last_seen_at, p.offline_since, COALESCE(p.revision, 0) AS revision
       FROM devices d LEFT JOIN device_presence p ON p.device_id = d.id WHERE d.revoked_at IS NULL ORDER BY d.id`)).rows
    .map((r) => ({ deviceId: r.device_id, state: o.isOnline?.(r.device_id) === true ? 'online' : r.state, lastSeenAt: r.last_seen_at, offlineSince: r.offline_since, revision: r.revision }))
  const presenceOf = new Map(presence.map((p) => [p.deviceId, p]))

  // header + roster
  const roster = devices.map((d) => {
    if (!o.isOnline) return d.name
    if (o.isOnline(d.id)) return `${d.name}(on)`
    const since = o.offlineSince?.(d.id) ?? presenceOf.get(d.id)?.offlineSince ?? undefined
    return `${d.name}(off${since !== null && since !== undefined ? ' ' + bucket(now - since) : ''})`
  })
  const agents = devices.flatMap((d) => (d.node_hello?.agents ?? []).filter((a) => !isBuiltinWorkerDecl(a)).map((a) => `${a.engine?.runtime ?? a.id}@${d.name}:${a.state ?? '?'}`))
  const projById = new Map(projects.map((p) => [p.id, p]))
  const managedProjects = projects.filter((p) => p.bot_agent_id !== null)
  const managedProjectIds = new Set(managedProjects.map((p) => p.id))
  const managedBotSessionIds = new Set(managedProjects.map((p) => p.bot_session_id).filter((id): id is string => id !== null))
  const plainProjectsById = new Map(projects.filter((p) => p.bot_agent_id === null).map((p) => [p.id, p]))
  const sessionById = new Map(sessions.map((s) => [s.id, s]))

  const approvals = sessions.filter((s) => s.state === 'waiting_user' || s.pending_requests.length > 0)
  const head: string[] = ['== Chief board ==', `devices(${String(devices.length)}): ${roster.join(' ') || '-'}`]
  if (agents.length > 0) head.push(`agents: ${agents.slice(0, 12).join(' ')}${agents.length > 12 ? ` +${String(agents.length - 12)}` : ''}`)
  head.push(approvals.length > 0 ? `approvals waiting(${String(approvals.length)}): ${approvals.slice(0, 5).map((s) => {
    const pName = s.project_id ? projById.get(s.project_id)?.name : undefined
    const projTag = pName && s.privacy === 'normal' ? ` [${truncateText(pName, 16)}]` : ''
    return `${s.id}${s.privacy === 'normal' ? ` "${truncateText(s.title, 24)}"` : ''}${projTag}`
  }).join(', ')}${approvals.length > 5 ? ' …' : ''}` : 'approvals waiting: none')
  head.push(tasks.length > 0 ? `open tasks(${String(tasks.length)}): ${tasks.slice(0, 8).map((t) => {
    const hasSessions = Array.isArray(t.session_ids) && t.session_ids.length > 0
    const stateLabel = t.state === 'queued' && !hasSessions
      ? (t.proposal_id ? 'queued(awaiting-approval)' : 'unbound(no-session; not auto-running, use task_cancel)')
      : t.state
    return `${t.id} ${stateLabel} "${truncateText(t.title, 28)}"`
  }).join('; ')}${tasks.length > 8 ? ' …' : ''}` : 'open tasks: none')
  if (pendingCards.length > 0) {
    head.push(`pending inbox cards(${String(pendingCards.length)}): ${pendingCards.slice(0, 6).map((c) => {
      const kind = c.card_kind === 'blocker' ? 'blocker' : 'acceptance'
      const ts = c.turn_state ?? 'needs_user'
      const todos = Array.isArray(c.linked_todos)
        ? c.linked_todos
            .map((t) => (t && typeof t === 'object' ? (t as { todoId?: unknown }).todoId : undefined))
            .filter((tid): tid is string => typeof tid === 'string' && tid !== '')
        : []
      const todoTag = todos.length > 0 ? ` todo=${todos.slice(0, 2).join(',')}` : ''
      const sessTag = c.session_id ? ` ses=${c.session_id}` : ''
      return `${c.id} [${kind}/${ts}] "${truncateText((c.title ?? c.id).trim(), 28)}"${todoTag}${sessTag}`
    }).join('; ')}${pendingCards.length > 6 ? ' …' : ''}`)
  }
  if(deliveries.length) head.push(`recent deliveries: ${deliveries.map(r=>`${r.request_id} ${r.agent_id}→${r.session_id} ${r.completion.outcome}${(r.session_privacy??r.completion.privacy)==='normal'&&r.completion.privacy==='normal'&&r.completion.replySummary?' '+truncateText(r.completion.replySummary,60):''}`).join('; ')}`)
  // Durable one-way notices from the monitor bot and Project Bot escalations; show newest first so
  // older unread notices can never starve fresh escalations behind LIMIT 5.
  const notices = (await db.query<{ id: string; from_agent: string; kind: string; subject: string; text: string; created_at: number }>(
    `SELECT id, from_agent, kind, subject, text, created_at FROM chief_notices WHERE read_at IS NULL ORDER BY created_at DESC, id DESC LIMIT 5`)).rows
  if (notices.length > 0) head.push(`notices(${String(notices.length)}): ${notices.map((n) => `${n.from_agent}/${n.kind} ${truncateText(n.subject, 40)}${n.text ? ': ' + truncateText(n.text, 80) : ''}`).join('; ')}`)
  if (o.markRead === true && notices.length > 0) await db.query(`UPDATE chief_notices SET read_at=$1 WHERE id = ANY($2::text[])`, [now, notices.map((n) => n.id)])
  // Extraction pipeline: candidates waiting for Anywhere's decision, and proposals stuck before/after dispatch.
  const candidates = (await db.query<{ id: string; title: string; kind: string }>(
    `SELECT id, title, kind FROM candidates WHERE status='pending' ORDER BY created_at, id LIMIT 5`)).rows
  const candidateTotal = (await db.query<{ n: string }>(`SELECT count(*)::text AS n FROM candidates WHERE status='pending'`)).rows[0]
  const proposalCounts = (await db.query<{ pending: string; dispatching: string; awaiting: string }>(
    `SELECT count(*) FILTER (WHERE status='pending')::text AS pending,
            count(*) FILTER (WHERE status IN ('approved','dispatched','running'))::text AS dispatching,
            count(*) FILTER (WHERE status='awaiting_acceptance')::text AS awaiting FROM proposals`)).rows[0]
  const candN = Number(candidateTotal?.n ?? 0), propPending = Number(proposalCounts?.pending ?? 0)
  if (candN > 0) head.push(`candidates pending(${String(candN)}): ${candidates.map((c) => `${c.id} ${c.kind} "${truncateText(c.title, 32)}"`).join('; ')}${candN > 5 ? ' …' : ''}`)
  const dispatching = Number(proposalCounts?.dispatching ?? 0), awaiting = Number(proposalCounts?.awaiting ?? 0)
  if (propPending + dispatching + awaiting > 0) head.push(`proposals: pending(${String(propPending)}) dispatched/running(${String(dispatching)}) awaiting_acceptance(${String(awaiting)})`)

  // session lines, ranked: active -> last 24 h -> task related -> rest
  const rank = (s: (typeof sessions)[number]): number => (s.state === 'running' || s.state === 'waiting_user' ? 0 : now - s.last_at < 24 * HOUR ? 1 : s.task_id ? 2 : 3)
  const ranked = [...sessions].sort((a, b) => rank(a) - rank(b) || b.last_at - a.last_at || (a.id < b.id ? -1 : 1))
  const unfolded = ranked.filter((s) => !(s.project_id && managedProjectIds.has(s.project_id)) && !managedBotSessionIds.has(s.id))
  const line = (s: (typeof sessions)[number], density: 'full' | 'compact' | 'minimal' = 'full'): string => {
    const plainProj = s.project_id ? plainProjectsById.get(s.project_id) : undefined
    const projTag = plainProj ? ` [${truncateText(plainProj.name, 18)}]` : ''
    const stateLabel = s.working_mode === 'monitoring' ? `${s.state}(monitoring)` : s.state
    const base = `${s.id}${projTag} · ${devName.get(s.device_id ?? '') ?? '?'}·${s.agent_id} · ${shortPath(s.cwd)} · ${stateLabel}${s.state === 'running' && s.live_since ? ' ' + bucket(now - s.live_since) : ''}`
    if (s.privacy !== 'normal') return `${base} · [${s.privacy}]${s.task_id ? ` · task=${s.task_id}` : ''}`
    if (density === 'minimal') return `${base}${s.task_id ? ` · task=${s.task_id}` : ''}`
    const q = s.state === 'running' ? s.live_query ?? s.query_summary : s.query_summary
    if (density === 'compact') return `${base}${q ? ` · 「${truncateText(q, 28)}」` : ''}${s.task_id ? ` · task=${s.task_id}` : ''}`
    const lastText = s.brief_summary?.trim() || s.reply_summary
    return `${base}${q ? ` · 「${truncateText(q, 36)}」` : ''}${lastText && s.state !== 'running' ? ` · last: ${truncateText(lastText, 64)}` : ''}${s.task_id ? ` · task=${s.task_id}` : ''}`
  }

  const headText = head.join('\n')
  const reserve = 90                                   // room for the "+N more" footer
  let text = headText
  let truncated = false

  if (managedProjects.length > 0) {
    const managedLines: string[] = ['== Managed Projects (folded; route via project_dispatch) ==']
    for (const p of managedProjects) {
      const pDev = devName.get(p.device_id) ?? p.device_id
      const botSess = p.bot_session_id ? sessionById.get(p.bot_session_id) : undefined
      const botState = botSess ? botSess.state : 'idle'
      managedLines.push(`[${p.id}] ${truncateText(p.name, 28)} · ${pDev}:${shortPath(p.root_path)} · bot=${p.bot_agent_id ?? '?'}(${botState})${p.doc_path ? ` · doc=${p.doc_path}` : ''}`)
      if (p.status_summary.trim()) {
        managedLines.push(`  status: ${truncateText(p.status_summary.trim().replace(/\/Users\/[^\s]+/g, '~'), 90)}`)
      }
      const children = ranked.filter((s) => s.project_id === p.id && s.id !== p.bot_session_id)
      if (children.length === 0) {
        managedLines.push('  - idle (0 active child sessions)')
      } else {
        for (const ch of children.slice(0, 3)) {
          const chTitle = ch.privacy === 'normal' ? (ch.title ? ` "${truncateText(ch.title, 24)}"` : '') : ` [${ch.privacy}]`
          const chCwd = ch.cwd ? ` · ${shortPath(ch.cwd)}` : ''
          const chSumRaw = ch.privacy === 'normal' ? (ch.brief_summary?.trim() || ch.reply_summary?.trim() || '') : ''
          const chSum = chSumRaw && ch.state !== 'running' ? ` · ${truncateText(chSumRaw, 48)}` : ''
          managedLines.push(`  - ${ch.id} · ${ch.agent_id} · ${ch.state}${chTitle}${chCwd}${chSum}`)
        }
        if (children.length > 3) {
          managedLines.push(`  - +${String(children.length - 3)} more child sessions`)
        }
      }
    }
    for (const ml of managedLines) {
      if (text.length + 1 + ml.length + (unfolded.length > 0 ? reserve : 16) > max) {
        truncated = true
        break
      }
      text += '\n' + ml
    }
  }

  const maxSessions = Math.max(1, o.maxSessions ?? SUPER_AGENT_BOARD_MAX_SESSIONS)
  // L0 hot/warm gate: dormant sessions older than 7 days with no active work or task stay searchable via agent_digest(topic=...) instead of crowding L0.
  const isHotOrWarm = (s: (typeof sessions)[number]): boolean =>
    s.state === 'running' || s.state === 'waiting_user' || Boolean(s.task_id) || (now - s.last_at < SUPER_AGENT_WARM_WINDOW_MS)
  const visible = unfolded.filter(isHotOrWarm).slice(0, maxSessions)
  const sessionSectionHeader = managedProjects.length > 0 && visible.length > 0
    ? '== Sessions (Plain Projects without Bot + Standalone) =='
    : undefined
  const headerLen = sessionSectionHeader ? sessionSectionHeader.length + 1 : 0
  const sessionBudget = Math.max(0, max - text.length - headerLen - reserve)
  // Pick the richest density where the visible top-N sessions fit before falling back to partial listing.
  let density: 'full' | 'compact' | 'minimal' = 'full'
  for (const d of ['full', 'compact', 'minimal'] as const) {
    const need = visible.reduce((acc, s) => acc + line(s, d).length + 1, 0)
    density = d
    if (need <= sessionBudget) break
  }

  if (sessionSectionHeader && text.length + 1 + sessionSectionHeader.length + reserve <= max) {
    text += '\n' + sessionSectionHeader
  }
  let shown = 0
  for (const s of visible) {
    const l = line(s, density)
    if (text.length + 1 + l.length + reserve > max) break
    text += '\n' + l; shown++
  }
  const rest = unfolded.length - shown
  if (rest > 0) { truncated = true; text += `\n+${String(rest)} more sessions: session_list → session_outline → session_read` }
  if (text.length > max) {
    truncated = true
    const nl = text.lastIndexOf('\n', max - 2)
    text = (nl > max * 0.6 ? text.slice(0, nl) : text.slice(0, max - 1)) + '…'
  }
  return {
    text, chars: text.length, hash: createHash('sha256').update(text).digest('hex').slice(0, 16), truncated, presence,
    counts: { devices: devices.length, sessions: sessions.length, approvals: approvals.length, openTasks: tasks.length, notices: notices.length, candidates: candN, proposalsPending: propPending },
  }
}

export interface MonitorSessionContextOpts {
  maxChars?: number | undefined
  now?: number | undefined
  monitorAgentId?: string | undefined
  reporterAgentId?: string | undefined
}

/**
 * Strictly read-only, token-budgeted session & folded-project context for the Monitor Bot / Core Worker.
 * Shares folding and privacy-masking primitives with `buildChiefBoard`, NEVER mutates `chief_notices`,
 * and excludes worker/system sessions (`chief`, monitor, reporter).
 */
export async function buildMonitorSessionContext(db: Db, opts: MonitorSessionContextOpts = {}): Promise<string> {
  const max = Math.max(200, opts.maxChars ?? 1_200)
  const now = opts.now ?? Date.now()
  const excludedAgents = new Set<string>(['chief', BUILTIN_MONITOR_AGENT_ID, BUILTIN_REPORTER_AGENT_ID])
  if (opts.monitorAgentId && opts.monitorAgentId !== 'auto') excludedAgents.add(opts.monitorAgentId)
  if (opts.reporterAgentId && opts.reporterAgentId !== 'auto') excludedAgents.add(opts.reporterAgentId)
  const devRows = (await db.query<{ node_hello: { agents?: { id: string; name?: string; kind?: string }[] } | null }>(
    `SELECT node_hello FROM devices WHERE revoked_at IS NULL ORDER BY created_at, id LIMIT 50`,
  )).rows
  for (const d of devRows) {
    for (const a of d.node_hello?.agents ?? []) {
      if (a.kind === 'super' || a.id === BUILTIN_MONITOR_AGENT_ID || a.id === BUILTIN_REPORTER_AGENT_ID || (a.kind === 'server-bot' && isBuiltinWorkerBotName(a.name))) {
        excludedAgents.add(a.id)
      }
    }
  }

  const projects = (await db.query<{
    id: string; name: string; slug: string; status: string; device_id: string; root_path: string; doc_path: string | null
    bot_agent_id: string | null; bot_session_id: string | null; status_summary: string
  }>(
    `SELECT id, name, slug, status, device_id, root_path, doc_path, bot_agent_id, bot_session_id, status_summary
       FROM projects
      WHERE status <> 'archived'
      ORDER BY updated_at DESC, created_at DESC, id ASC
      LIMIT 50`,
  )).rows

  const sessions = (await db.query<{
    id: string; agent_id: string; device_id: string | null; title: string; state: string; privacy: string
    project_id: string | null; last_at: number; live_query: string | null; rolling_summary: string | null
    query_summary: string | null; reply_summary: string | null
  }>(
    `SELECT s.id, s.agent_id, s.device_id, s.title, s.state, s.privacy, s.project_id, s.last_at,
            h.live_query, h.rolling_summary, e.query_summary, e.reply_summary
       FROM sessions s
       LEFT JOIN session_digest_head h ON h.session_id = s.id
       LEFT JOIN LATERAL (SELECT query_summary, reply_summary FROM session_digest_entry WHERE session_id = s.id ORDER BY turn DESC LIMIT 1) e ON true
      WHERE s.kind = 'normal' AND s.worker = false AND s.state <> 'archived'
        AND NOT (${effectiveSessionIdentitySql('s')} = ANY($1::text[]))
      ORDER BY s.last_at DESC, s.id
      LIMIT 150`,
    [[...excludedAgents]],
  )).rows

  const managedProjects = projects.filter((p) => p.bot_agent_id !== null)
  const managedProjectIds = new Set(managedProjects.map((p) => p.id))
  const managedBotSessionIds = new Set(managedProjects.map((p) => p.bot_session_id).filter((id): id is string => id !== null))
  const plainProjectsById = new Map(projects.filter((p) => p.bot_agent_id === null).map((p) => [p.id, p]))

  const rank = (s: (typeof sessions)[number]): number =>
    s.state === 'running' || s.state === 'waiting_user' ? 0 : now - s.last_at < 24 * HOUR ? 1 : 2
  const ranked = [...sessions].sort((a, b) => rank(a) - rank(b) || b.last_at - a.last_at || (a.id < b.id ? -1 : 1))
  const unfolded = ranked
    .filter((s) => !(s.project_id && managedProjectIds.has(s.project_id)) && !managedBotSessionIds.has(s.id))
    .slice(0, 8)

  if (managedProjects.length === 0 && unfolded.length === 0) return ''

  const lines: string[] = []
  if (managedProjects.length > 0) {
    lines.push('== Managed Projects (folded; inspect via project_board / session_list) ==')
    for (const p of managedProjects) {
      lines.push(`[${p.id}] ${truncateText(p.name, 26)} (${p.slug}) · bot=${p.bot_agent_id ?? '?'}${p.doc_path ? ` · doc=${p.doc_path}` : ''}`)
      if (p.status_summary.trim()) {
        lines.push(`  status: ${truncateText(p.status_summary.trim().replace(/\/Users\/[^\s]+/g, '~'), 80)}`)
      }
      const children = ranked.filter((s) => s.project_id === p.id && s.id !== p.bot_session_id)
      if (children.length === 0) {
        lines.push('  - idle (0 child sessions)')
      } else {
        for (const ch of children.slice(0, 3)) {
          const chTitle = ch.privacy === 'normal'
            ? (ch.title ? ` "${truncateText(ch.title, 24)}"` : '')
            : ` [${ch.privacy}]`
          lines.push(`  - ${ch.id} · ${ch.agent_id} · ${ch.state}${chTitle}`)
        }
        if (children.length > 3) {
          lines.push(`  - +${String(children.length - 3)} more child sessions`)
        }
      }
    }
  }

  if (unfolded.length > 0) {
    lines.push('== Recent Sessions (Unowned & Plain Projects) ==')
    for (const s of unfolded) {
      const plainProj = s.project_id ? plainProjectsById.get(s.project_id) : undefined
      const projTag = plainProj ? ` [${truncateText(plainProj.name, 16)}]` : ''
      const base = `${s.id}${projTag} · ${s.agent_id} · ${s.state}`
      if (s.privacy !== 'normal') {
        lines.push(`${base} · [${s.privacy}]`)
        continue
      }
      const q = s.state === 'running' ? (s.live_query ?? s.query_summary) : s.query_summary
      const reply = s.reply_summary ?? s.rolling_summary
      lines.push(
        `${base}${q ? ` · 「${truncateText(q, 32)}」` : ''}${reply && s.state !== 'running' ? ` · last: ${truncateText(reply, 55)}` : ''}`,
      )
    }
  }

  let out = ''
  for (const l of lines) {
    const next = out === '' ? l : `${out}\n${l}`
    if (next.length > max - 1) {
      if (out === '') return l.slice(0, max - 1) + '…'
      return out + '\n…'
    }
    out = next
  }
  return out
}
