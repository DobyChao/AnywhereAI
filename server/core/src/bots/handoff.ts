/**
 * Platform Agent Switch Handoff Document & Outgoing/Incoming Handover Protocol. Own work.
 *
 * Bridges execution-layer switches (`server <-> local`, `dsh-builtin <-> claude/codex/antigravity/external-mcp`,
 * or machine-to-machine moves) with:
 *  1. Optional graceful outgoing handover memo captured from the outgoing executor before rebinding.
 *  2. Durable Vault handoff document (`bots/<seg>/handoffs/<YYYY-MM-DD>-<switchId>`) readable by any
 *     incoming executor via `anywhere-memory` (`doc_read` / `doc_list`) and visible to humans in Vault.
 *  3. Accurate conversation-turn reconstruction combining `session_digest_entry` AND unsummarized
 *     tail `session_events` (`user_message.input`, `text_delta`, `message`, `turn_ended`).
 *  4. One-time post-rebind injection snapshot (`handoff_acked_at` tracked in Postgres so Core restarts
 *     never re-inject stale handoffs indefinitely).
 */
import { botDirSegment } from '@anywhereai/docs'
import type { BotRegistryRecord, BotSwitchHandoffMode, SessionEvent } from '@anywhereai/protocol'
import type { Db } from '../db/pool.ts'
import { commit, type DocDeps } from '../docs/commit.ts'
import type { Hub } from '../hub/hub.ts'
import type { SessionRow } from '../store/rows.ts'

const PRE_TURN_CTX_RE = /^\s*\[Anywhere Pre-Turn Context\]\r?\n[\s\S]*?\r?\n\[\/Anywhere Pre-Turn Context\](?:\r?\n)*/
const NO_REPLY_RE = /^`?\[(?:NO_REPLY|PASS)\](?:[^\s\p{P}\p{S}]?[\s\p{P}\p{S}]*)`?$/iu
const DANGEROUS_HTML_TAG_RE = /<(\s*\/?\s*(?:script|iframe|object|embed|style|link|meta|base|form|svg|math|frame|frameset)\b)/gi
const EVENT_ATTR_RE = /(<[a-z][^>]*[\s/])(on[a-z]+\s*=)/gi
const SCRIPT_URL_RE = /((?:\]\(|href\s*=\s*["']?|src\s*=\s*["']?)\s*)(?:javascript|vbscript)\s*:/gi
const DATA_HTML_URL_RE = /((?:\]\(|href\s*=\s*["']?|src\s*=\s*["']?)\s*)data\s*:\s*text\/html\b/gi

/** Strip any leading Hub pre-turn context envelope from user prompt text. */
export function stripPreTurnContextText(text: string): string {
  let out = text
  while (PRE_TURN_CTX_RE.test(out)) {
    out = out.replace(PRE_TURN_CTX_RE, '')
  }
  return out
}

/** Sanitize arbitrary conversation/memo text so Vault Markdown validation never rejects a handoff doc. */
export function sanitizeForVaultMarkdown(text: string): string {
  return text
    .replace(/\u0000/g, '')
    .replace(DANGEROUS_HTML_TAG_RE, '&lt;$1')
    .replace(EVENT_ATTR_RE, '$1data-$2')
    .replace(SCRIPT_URL_RE, '$1blocked:')
    .replace(DATA_HTML_URL_RE, '$1data:text/plain')
}

function yamlQuoted(s: string): string {
  return JSON.stringify(s.replace(/[\r\n]+/g, ' ').replace(/\u0000/g, '').trim().slice(0, 240))
}

function boundText(s: string, maxChars: number, suffix = '\n... [truncated]'): string {
  if (s.length <= maxChars) return s
  const cut = Math.max(0, maxChars - suffix.length)
  return s.slice(0, cut).trimEnd() + suffix
}

function formatDateIso(ms: number): string {
  const d = new Date(ms)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

function formatTimestamp(ms: number): string {
  const d = new Date(ms)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  const ss = String(d.getSeconds()).padStart(2, '0')
  return `${y}-${m}-${day} ${hh}:${mm}:${ss}`
}

export interface ReconstructedTurn {
  source: 'digest' | 'events'
  turn?: number | undefined
  seq?: number | undefined
  outcome: string
  user: string
  assistant: string
}

/**
 * Reconstruct recent conversation turns by merging compacted `session_digest_entry` rows with
 * any newer unsummarized root `session_events` (`seq > maxDigestToSeq`), correctly reading
 * `user_message.input`, `text_delta.text`, `message.text`, and `turn_ended.outcome`.
 */
export async function extractRecentConversationTurns(
  db: Db,
  sessionId: string,
  opts: { maxDigests?: number; maxTailEvents?: number; maxCombined?: number } = {},
): Promise<ReconstructedTurn[]> {
  const maxDigests = opts.maxDigests ?? 10
  const maxTailEvents = opts.maxTailEvents ?? 300
  const maxCombined = opts.maxCombined ?? 12

  const digestRes = await db.query<{
    turn: number
    query_summary: string | null
    reply_summary: string | null
    outcome: string
    turn_ref: Record<string, unknown> | null
  }>(
    `SELECT turn, query_summary, reply_summary, outcome, turn_ref
       FROM session_digest_entry
      WHERE session_id = $1
      ORDER BY turn DESC
      LIMIT $2`,
    [sessionId, maxDigests],
  )

  let maxDigestToSeq = 0
  const digested: ReconstructedTurn[] = []
  for (const row of [...digestRes.rows].reverse()) {
    const refToSeq = Number(row.turn_ref?.['toSeq'] ?? 0)
    if (Number.isFinite(refToSeq) && refToSeq > maxDigestToSeq) maxDigestToSeq = refToSeq
    const user = stripPreTurnContextText(row.query_summary ?? '').trim()
    const assistant = (row.reply_summary ?? '').trim()
    if (!user && !assistant) continue
    if (!user && NO_REPLY_RE.test(assistant)) continue
    digested.push({
      source: 'digest',
      turn: Number(row.turn),
      outcome: row.outcome || 'done',
      user,
      assistant,
    })
  }

  // Query unsummarized root timeline events strictly after the last digested seq.
  // Fetch the latest `maxTailEvents` rows (DESC then reverse) so long sessions stay bounded.
  const tailRes = await db.query<{ seq: string | number; kind: string; payload: Record<string, unknown> }>(
    `SELECT seq, kind, payload
       FROM (
         SELECT seq, kind, payload
           FROM session_events
          WHERE session_id = $1
            AND seq > $2
            AND jsonb_array_length(agent_path) = 0
            AND kind IN ('user_message', 'text_delta', 'message', 'turn_ended')
          ORDER BY seq DESC
          LIMIT $3
       ) sub
      ORDER BY seq ASC`,
    [sessionId, maxDigestToSeq, maxTailEvents],
  )

  const tailTurns: ReconstructedTurn[] = []
  let curSeq: number | undefined
  let curUser = ''
  let curAssistant = ''

  const flush = (outcome: string): void => {
    const savedSeq = curSeq
    const u = curUser.trim()
    const a = curAssistant.trim()
    curSeq = undefined
    curUser = ''
    curAssistant = ''
    if (!u && !a) return
    if (!u && NO_REPLY_RE.test(a)) return
    tailTurns.push({
      source: 'events',
      ...(savedSeq !== undefined ? { seq: savedSeq } : {}),
      outcome,
      user: u,
      assistant: NO_REPLY_RE.test(a) ? '' : a,
    })
  }

  for (const ev of tailRes.rows) {
    const seq = Number(ev.seq)
    const p = ev.payload ?? {}
    if (ev.kind === 'user_message') {
      if (curUser !== '' || curAssistant !== '') flush('done')
      const origin = p['origin'] as Record<string, unknown> | undefined
      // Skip our own hidden outgoing handover request prompt from appearing as a user question
      if (origin?.['source'] === 'executor_handoff_request') {
        curSeq = undefined
        curUser = '__SKIP_HANDOFF_PROMPT__'
        curAssistant = ''
        continue
      }
      curSeq = seq
      curUser = stripPreTurnContextText(typeof p['input'] === 'string' ? p['input'] : '').trim()
      curAssistant = ''
    } else if (ev.kind === 'text_delta') {
      if (curUser === '__SKIP_HANDOFF_PROMPT__') continue
      if (curSeq === undefined) curSeq = seq
      if (typeof p['text'] === 'string' && curAssistant.length < 4_000) {
        curAssistant += p['text']
      }
    } else if (ev.kind === 'message') {
      if (curUser === '__SKIP_HANDOFF_PROMPT__') continue
      if (p['role'] === 'agent' && typeof p['text'] === 'string') {
        if (curSeq === undefined) curSeq = seq
        if (curAssistant.length < 4_000) {
          curAssistant += (curAssistant ? '\n' : '') + p['text']
        }
      }
    } else if (ev.kind === 'turn_ended') {
      if (curUser === '__SKIP_HANDOFF_PROMPT__') {
        curSeq = undefined
        curUser = ''
        curAssistant = ''
        continue
      }
      const outcomeObj = p['outcome'] as Record<string, unknown> | undefined
      const outcome = typeof outcomeObj?.['kind'] === 'string' ? outcomeObj['kind'] : 'done'
      const savedSeq = curSeq
      const u = curUser.trim()
      const a = curAssistant.trim()
      curSeq = undefined
      curUser = ''
      curAssistant = ''
      if (!u && !a) continue
      if (!u && NO_REPLY_RE.test(a)) continue
      tailTurns.push({
        source: 'events',
        ...(savedSeq !== undefined ? { seq: savedSeq } : {}),
        outcome,
        user: u,
        assistant: NO_REPLY_RE.test(a) ? '' : a,
      })
    }
  }
  if (curUser !== '__SKIP_HANDOFF_PROMPT__' && (curUser.trim() !== '' || curAssistant.trim() !== '')) {
    const savedSeq = curSeq
    const u = curUser.trim()
    const a = curAssistant.trim()
    if (u || (a && !NO_REPLY_RE.test(a))) {
      tailTurns.push({
        source: 'events',
        ...(savedSeq !== undefined ? { seq: savedSeq } : {}),
        outcome: 'in_progress',
        user: u,
        assistant: NO_REPLY_RE.test(a) ? '' : a,
      })
    }
  }

  const merged = [...digested, ...tailTurns]
  return merged.slice(-maxCombined)
}

export interface OutgoingHandoverInput {
  sess: SessionRow
  bot: BotRegistryRecord
  fromLabel: string
  toLabel: string
  reason?: string | undefined
  switchId: string
  timeoutMs: number
}

/**
 * Ask the outgoing executor (when online, idle, and non-external) to write a concise handover memo
 * before rebinding the session. Never throws — times out cleanly and falls back to platform snapshot.
 */
export async function requestOutgoingAgentHandover(
  hub: Hub,
  input: OutgoingHandoverInput,
): Promise<string | undefined> {
  const { sess, bot, toLabel, reason, switchId } = input
  const timeoutMs = Math.max(1_000, Math.min(45_000, Math.floor(input.timeoutMs)))
  if (sess.state !== 'idle') return undefined
  if (!sess.device_id || !hub.isOnline(sess.device_id)) return undefined
  if (bot.executorKind === 'external-mcp') return undefined
  if (bot.runtimeHealth === 'circuit_open' || bot.circuitBreaker?.open === true) return undefined
  if (Number(sess.turn_count) === 0 && Number(sess.last_seq) === 0) return undefined

  const seqBefore = Number(sess.last_seq)
  const prompt = [
    '[系统交接请求 · 仅内部交接，不直接向用户寒暄]',
    `你即将把「${bot.name}」的执行权交接给新的执行器（${toLabel}）。${reason ? `切换原因：${reason}。` : ''}`,
    '请直接输出一份 200~500 字的结构化交接备忘录（Markdown 列表），供继任执行器无缝接管：',
    '1. 当前进行中的事项与最新结论',
    '2. 关键上下文、用户偏好与已达成的约定',
    '3. 尚未收口的风险、阻塞项或待办提醒',
    '4. 建议继任者优先跟进的下一步',
    '要求：直接输出备忘录正文，不要调用外部派单或发卡工具。',
  ].join('\n')

  let resolveDone: ((finished: boolean) => void) | undefined
  const donePromise = new Promise<boolean>((resolve) => {
    resolveDone = resolve
  })
  let collected = ''
  let ended = false
  const unsub = hub.store.addListener({
    onEvents: (info) => {
      if (info.sessionId !== sess.id) return
      for (const ev of info.events) {
        if (ev.seq <= seqBefore || ev.agentPath.length > 0) continue
        const rec = ev as SessionEvent & Record<string, unknown>
        if (rec.kind === 'text_delta' && typeof rec['text'] === 'string' && collected.length < 4_500) {
          collected += rec['text']
        } else if (rec.kind === 'message' && rec['role'] === 'agent' && typeof rec['text'] === 'string' && collected.length < 4_500) {
          collected += (collected ? '\n' : '') + rec['text']
        } else if (rec.kind === 'turn_ended') {
          ended = true
          resolveDone?.(true)
        }
      }
    },
  })

  const timer = setTimeout(() => {
    resolveDone?.(false)
  }, timeoutMs)

  try {
    const deliverRes = await hub.deliver(sess.id, {
      text: prompt,
      when: 'now',
      hidden: true,
      origin: { kind: 'automation', source: 'executor_handoff_request' },
      clientMessageId: `handoff-out:${switchId}`,
    })
    if (deliverRes.delivery !== 'landed' || deliverRes.landed === 'rejected') {
      return undefined
    }
    const finished = await donePromise
    if (!finished && !ended && sess.device_id && hub.isOnline(sess.device_id)) {
      await hub.callDevice(sess.device_id, 'node.session.stop', {
        sessionId: sess.id,
        dropQueue: false,
        reason: 'executor_handoff_timeout',
      }).catch(() => undefined)
    }

    // Fallback DB scan in case events committed synchronously before listener fired
    if (collected.trim().length < 16) {
      const evRows = (await hub.db.query<{ kind: string; payload: Record<string, unknown> }>(
        `SELECT kind, payload
           FROM session_events
          WHERE session_id = $1
            AND seq > $2
            AND jsonb_array_length(agent_path) = 0
            AND kind IN ('text_delta', 'message')
          ORDER BY seq ASC
          LIMIT 200`,
        [sess.id, seqBefore],
      )).rows
      let dbBuf = ''
      for (const r of evRows) {
        if (r.kind === 'text_delta' && typeof r.payload['text'] === 'string') dbBuf += r.payload['text']
        else if (r.kind === 'message' && r.payload['role'] === 'agent' && typeof r.payload['text'] === 'string') {
          dbBuf += (dbBuf ? '\n' : '') + r.payload['text']
        }
      }
      if (dbBuf.trim().length > collected.trim().length) collected = dbBuf
    }

    const cleaned = collected.trim()
    if (!cleaned || NO_REPLY_RE.test(cleaned)) return undefined
    return boundText(cleaned, 4_000, '\n... [handover memo truncated]')
  } catch (err) {
    hub.log.warn(
      { botId: bot.id, sessionId: sess.id, switchId, err: err instanceof Error ? err.message : String(err) },
      'outgoing graceful handover request failed; falling back to platform snapshot',
    )
    return undefined
  } finally {
    clearTimeout(timer)
    unsub()
  }
}

export interface WriteHandoffDocInput {
  bot: BotRegistryRecord
  switchId: string
  sessionId: string | null
  switchedAt: number
  fromMode: string
  toMode: string
  fromExecutorKind: string
  toExecutorKind: string
  fromEngine: string
  toEngine: string
  fromDeviceName: string
  toDeviceName: string
  reason?: string | undefined
  handoffMode: BotSwitchHandoffMode
  outgoingMemo?: string | undefined
  preservedLastSeq: number
  preservedTurnCount: number
  preservedQueuePreviews: readonly string[]
  tokenize?: DocDeps['tokenize']
}

export interface WrittenHandoffDoc {
  docPath: string
  summaryText: string
}

/**
 * Persist a structured Vault handoff document at `bots/<seg>/handoffs/<YYYY-MM-DD>-<switchId>`.
 * Uses `session: 'bot-switch'` and omits `timelineSink` so `sessions.last_seq` is NEVER mutated.
 */
export async function writeSwitchHandoffDocument(
  hub: Hub,
  input: WriteHandoffDocInput,
): Promise<WrittenHandoffDoc | undefined> {
  const { bot, switchId, sessionId, switchedAt } = input
  const seg = botDirSegment(bot.id)
  const dateStr = formatDateIso(switchedAt)
  const docPath = `bots/${seg}/handoffs/${dateStr}-${switchId}`

  const [turns, accRes, taskRes, wakeRes, recentDocsRes] = await Promise.all([
    sessionId ? extractRecentConversationTurns(hub.db, sessionId, { maxDigests: 10, maxTailEvents: 300, maxCombined: 12 }) : Promise.resolve([]),
    hub.db.query<{ id: string; title: string; card_kind: string; turn_state: string; updated_at: number }>(
      `SELECT id, title, card_kind, turn_state, updated_at
         FROM acceptances
        WHERE status = 'pending'
          AND (
            ($1::text IS NOT NULL AND owner_session_id = $1)
            OR ($2 = 'chief' AND owner_agent_id IS NULL)
            OR owner_agent_id = $2
          )
        ORDER BY updated_at DESC
        LIMIT 10`,
      [sessionId, bot.id],
    ).catch(() => ({ rows: [] as Array<{ id: string; title: string; card_kind: string; turn_state: string; updated_at: number }> })),
    hub.db.query<{ id: string; title: string; state: string; progress: number | null; updated_at: number }>(
      `SELECT id, title, state, progress, updated_at
         FROM tasks
        WHERE state IN ('queued', 'running', 'waiting_user', 'waiting_device', 'review')
          AND (($1 = 'chief' AND (origin = 'chief' OR agent_id = 'chief' OR agent_id IS NULL)) OR agent_id = $1)
        ORDER BY updated_at DESC
        LIMIT 10`,
      [bot.id],
    ).catch(() => ({ rows: [] as Array<{ id: string; title: string; state: string; progress: number | null; updated_at: number }> })),
    hub.db.query<{ id: number; kind: string; text: string; created_at: number }>(
      `SELECT id, kind, text, created_at
         FROM chief_wakes
        WHERE status IN ('pending', 'delivered')
          AND (($1 = 'chief' AND target_agent_id IS NULL) OR target_agent_id = $1)
        ORDER BY priority DESC, id ASC
        LIMIT 10`,
      [bot.id],
    ).catch(() => ({ rows: [] as Array<{ id: number; kind: string; text: string; created_at: number }> })),
    sessionId
      ? hub.db.query<{ path: string }>(
          `SELECT DISTINCT payload->>'path' AS path
             FROM session_events
            WHERE session_id = $1
              AND kind = 'doc_written'
              AND payload->>'path' IS NOT NULL
            LIMIT 10`,
          [sessionId],
        ).catch(() => ({ rows: [] as Array<{ path: string }> }))
      : Promise.resolve({ rows: [] as Array<{ path: string }> }),
  ])

  const fromDesc = `${input.fromDeviceName} · ${input.fromEngine} (${input.fromMode}/${input.fromExecutorKind})`
  const toDesc = `${input.toDeviceName} · ${input.toEngine} (${input.toMode}/${input.toExecutorKind})`
  const handoffModeLabel = input.handoffMode === 'graceful' ? '前任主动交接 + 平台快照' : '平台自动快照'

  const sections: string[] = [
    '---',
    'type: note',
    `created: ${dateStr}`,
    `summary: ${yamlQuoted(`${bot.name} 执行器切换交接：${input.fromEngine} → ${input.toEngine} (${switchId})`)}`,
    'tags: [handoff]',
    '---',
    `# 执行器切换交接文档：${sanitizeForVaultMarkdown(bot.name)}`,
    '',
    '## 切换概况',
    `- 交接编号：\`${switchId}\``,
    `- 切换时间：${formatTimestamp(switchedAt)}`,
    `- 交接方式：${handoffModeLabel}`,
    `- 前任执行器：${sanitizeForVaultMarkdown(fromDesc)}`,
    `- 继任执行器：${sanitizeForVaultMarkdown(toDesc)}`,
    ...(sessionId ? [`- 延续主会话：\`${sessionId}\`（保留 ${String(input.preservedTurnCount)} 轮 / seq=${String(input.preservedLastSeq)}）`] : ['- 延续主会话：新建立主会话']),
    ...(input.reason ? [`- 切换原因：${sanitizeForVaultMarkdown(input.reason)}`] : []),
    '',
  ]

  if (input.outgoingMemo) {
    sections.push(
      '## 前任执行器交接备忘录',
      '',
      sanitizeForVaultMarkdown(input.outgoingMemo),
      '',
    )
  }

  if (turns.length > 0) {
    sections.push(`## 近期对话上下文（最近 ${String(turns.length)} 轮）`, '')
    for (let i = 0; i < turns.length; i++) {
      const t = turns[i]!
      const tag = t.turn !== undefined ? `第 ${String(t.turn)} 轮` : (t.seq !== undefined ? `消息 #${String(t.seq)}` : `回合 ${String(i + 1)}`)
      sections.push(`### ${tag}（${t.outcome}）`)
      if (t.user) sections.push(`- **输入**：${sanitizeForVaultMarkdown(t.user.replace(/\s+/g, ' ').slice(0, 400))}`)
      if (t.assistant) sections.push(`- **回复**：${sanitizeForVaultMarkdown(t.assistant.replace(/\s+/g, ' ').slice(0, 700))}`)
      sections.push('')
    }
  }

  if (accRes.rows.length > 0) {
    sections.push('## 未结收件箱卡片', '')
    for (const a of accRes.rows) {
      sections.push(`- \`${a.id}\` (${a.card_kind} / ${a.turn_state})：${sanitizeForVaultMarkdown(a.title)}`)
    }
    sections.push('')
  }

  if (taskRes.rows.length > 0) {
    sections.push('## 进行中的任务', '')
    for (const tk of taskRes.rows) {
      const pct = typeof tk.progress === 'number' ? ` ${String(Math.round(tk.progress * 100))}%` : ''
      sections.push(`- \`${tk.id}\` [${tk.state}${pct}]：${sanitizeForVaultMarkdown(tk.title)}`)
    }
    sections.push('')
  }

  if (input.preservedQueuePreviews.length > 0 || wakeRes.rows.length > 0) {
    sections.push('## 保留的排队消息与待处理唤醒', '')
    for (const qp of input.preservedQueuePreviews.slice(0, 10)) {
      sections.push(`- [排队消息] ${sanitizeForVaultMarkdown(qp.replace(/\s+/g, ' ').slice(0, 220))}`)
    }
    for (const w of wakeRes.rows) {
      sections.push(`- [待处理唤醒 #${String(w.id)} · ${w.kind}] ${sanitizeForVaultMarkdown(w.text.replace(/\s+/g, ' ').slice(0, 220))}`)
    }
    sections.push('')
  }

  sections.push(
    '## 记忆与关联文档',
    `- 专属长期记忆：[[${bot.memoryPath}]]`,
    '- 共享全局记忆：[[memory]]',
  )
  for (const r of recentDocsRes.rows) {
    if (r.path && r.path !== docPath) {
      sections.push(`- 近期写入文档：[[${r.path}]]`)
    }
  }
  sections.push('')

  const body = sections.join('\n')
  const deps: DocDeps = {
    db: hub.db,
    log: hub.log,
    ...(input.tokenize ? { tokenize: input.tokenize } : {}),
  }

  try {
    const res = await commit(
      {
        session: 'bot-switch',
        lang: 'zh',
        source: 'human',
        description: `bot:switch_handoff:${bot.id}:${switchId}`,
        writes: [{ path: docPath, body }],
        deletes: [],
        docScope: [],
      },
      deps,
    )
    if (!res.ok) {
      hub.log.warn({ botId: bot.id, switchId, docPath, code: res.code, issues: res.issues }, 'switch handoff doc commit rejected')
      return undefined
    }
    const summaryText = input.outgoingMemo
      ? boundText(input.outgoingMemo, 1_500, '\n... [memo truncated]')
      : `切换自 ${fromDesc} 至 ${toDesc}（保留 ${String(turns.length)} 轮上下文、${String(accRes.rows.length)} 张未结卡片、${String(taskRes.rows.length)} 项任务）`
    return { docPath, summaryText }
  } catch (err) {
    hub.log.warn(
      { botId: bot.id, switchId, docPath, err: err instanceof Error ? err.message : String(err) },
      'switch handoff doc commit threw',
    )
    return undefined
  }
}

export interface PostRebindHandoffResult {
  text: string
  switchId?: string | undefined
  docPath?: string | undefined
}

/**
 * Build the bounded post-rebind handoff injection block for the incoming executor's first turn.
 * Tracks consumption durably via `bot_execution_switches.handoff_acked_at` so Core restarts
 * never re-inject stale handoffs forever.
 */
export async function buildPostRebindHandoffSnapshot(
  db: Db,
  bot: BotRegistryRecord,
  sessionId: string,
): Promise<PostRebindHandoffResult | undefined> {
  const unacked = (await db.query<{
    id: string
    from_mode: string
    to_mode: string
    from_executor_kind: string
    to_executor_kind: string
    from_device_id: string | null
    to_device_id: string | null
    from_agent_id: string | null
    to_agent_id: string | null
    reason: string | null
    switched_at: string | number
    handoff_doc_path: string | null
    handoff_mode: string | null
    handoff_summary: string | null
  }>(
    `SELECT id, from_mode, to_mode, from_executor_kind, to_executor_kind,
            from_device_id, to_device_id, from_agent_id, to_agent_id,
            reason, switched_at, handoff_doc_path, handoff_mode, handoff_summary
       FROM bot_execution_switches
      WHERE bot_id = $1 AND handoff_acked_at IS NULL
      ORDER BY switched_at DESC
      LIMIT 1`,
    [bot.id],
  )).rows[0]

  let legacyReboundAt = 0
  if (!unacked) {
    const anySwitch = (await db.query<{ exists: boolean }>(
      `SELECT EXISTS(SELECT 1 FROM bot_execution_switches WHERE bot_id = $1) AS exists`,
      [bot.id],
    )).rows[0]?.exists === true
    if (anySwitch) {
      // Every recorded switch for this Bot has already been acknowledged and consumed!
      return undefined
    }
    const sessRow = (await db.query<{ rebound_at: string | number | null }>(
      `SELECT rebound_at FROM sessions WHERE id = $1`,
      [sessionId],
    )).rows[0]
    legacyReboundAt = sessRow?.rebound_at ? Number(sessRow.rebound_at) : 0
    if (legacyReboundAt <= 0) return undefined
  }

  const [turns, accRes, taskRes] = await Promise.all([
    extractRecentConversationTurns(db, sessionId, { maxDigests: 6, maxTailEvents: 200, maxCombined: 6 }),
    db.query<{ id: string; title: string; card_kind: string; turn_state: string }>(
      `SELECT id, title, card_kind, turn_state
         FROM acceptances
        WHERE status = 'pending'
          AND (owner_session_id = $1 OR ($2 = 'chief' AND owner_agent_id IS NULL) OR owner_agent_id = $2)
        ORDER BY updated_at DESC
        LIMIT 5`,
      [sessionId, bot.id],
    ),
    db.query<{ id: string; title: string; state: string }>(
      `SELECT id, title, state
         FROM tasks
        WHERE state IN ('queued', 'running', 'waiting_user', 'waiting_device', 'review')
          AND (($1 = 'chief' AND (origin = 'chief' OR agent_id = 'chief' OR agent_id IS NULL)) OR agent_id = $1)
        ORDER BY updated_at DESC
        LIMIT 5`,
      [bot.id],
    ).catch(() => ({ rows: [] as Array<{ id: string; title: string; state: string }> })),
  ])

  const lines: string[] = []
  if (unacked) {
    lines.push(`[执行器切换交接快照 switchId=${unacked.id} switchedAt=${String(unacked.switched_at)}]`)
    lines.push(
      `本会话执行器已从 ${unacked.from_mode}/${unacked.from_executor_kind} 切换为 ${unacked.to_mode}/${unacked.to_executor_kind}` +
      `${unacked.reason ? `（原因：${unacked.reason}）` : ''}。以下为切换前保留的上下文与未结事项，请在此基础上无缝继续：`,
    )
    if (unacked.handoff_doc_path) {
      lines.push(`完整交接文档：[[${unacked.handoff_doc_path}]]（如需完整背景请调用 \`doc_read\` 查阅；专属记忆在 [[${bot.memoryPath}]]）。`)
    }
    if (unacked.handoff_summary && unacked.handoff_mode === 'graceful') {
      lines.push('前任执行器交接备忘录：')
      lines.push(boundText(unacked.handoff_summary, 1_100, '\n... [备忘录节选，完整内容见交接文档]'))
    }
  } else {
    lines.push(`[会话执行器切换续接快照 reboundAt=${String(legacyReboundAt)}]`)
    lines.push('以下为本次模式/执行器切换前保留在服务端的历史上下文与未结事项，请在此基础上无缝继续对话：')
  }

  if (turns.length > 0) {
    lines.push('近期对话记录：')
    for (const t of turns) {
      const tag = t.turn !== undefined ? `Turn #${String(t.turn)}` : (t.seq !== undefined ? `Seq #${String(t.seq)}` : 'Turn')
      const u = t.user.replace(/\s+/g, ' ').slice(0, 140)
      const a = t.assistant.replace(/\s+/g, ' ').slice(0, 200)
      lines.push(`- ${tag} (${t.outcome}): 问=${u || '(无)'} | 答=${a || '(无)'}`)
    }
  }

  if (accRes.rows.length > 0) {
    lines.push('当前未结收件箱卡片：')
    for (const a of accRes.rows) {
      lines.push(`- ${a.id} (${a.card_kind}/${a.turn_state}): ${a.title}`)
    }
  }

  if (taskRes.rows.length > 0) {
    lines.push('当前进行中的任务：')
    for (const tk of taskRes.rows) {
      lines.push(`- ${tk.id} [${tk.state}]: ${tk.title}`)
    }
  }

  if (lines.length <= 2 && !unacked?.handoff_doc_path) return undefined
  return {
    text: boundText(lines.join('\n'), 3_200, '\n... [handoff truncated]'),
    ...(unacked ? { switchId: unacked.id } : {}),
    ...(unacked?.handoff_doc_path ? { docPath: unacked.handoff_doc_path } : {}),
  }
}

/** Build the takeover wake prompt delivered to the incoming executor when `notifyNewExecutor=true`. */
export function buildExecutorTakeoverWakeText(input: {
  botName: string
  fromLabel: string
  toLabel: string
  switchId: string
  handoffDocPath?: string | undefined
  memoryPath: string
  reason?: string | undefined
}): string {
  return [
    `[执行器切换接管通知 · switchId=${input.switchId}]`,
    `你已正式接任「${input.botName}」的执行器（由 ${input.fromLabel} 切换至 ${input.toLabel}）${input.reason ? `，原因：${input.reason}` : ''}。`,
    input.handoffDocPath
      ? `请先调用 \`anywhere-memory\` 的 \`doc_read\` 阅读交接文档 \`${input.handoffDocPath}\`（[[${input.handoffDocPath}]]），并调用 \`memory_read\` 确认长期记忆（[[${input.memoryPath}]]），掌握前任交接内容、进行中的事项、未结收件箱卡片和用户约定。`
      : `请先调用 \`anywhere-memory\` 的 \`memory_read\` 阅读长期记忆（[[${input.memoryPath}]]）并吸收上方的切换交接快照，掌握当前进行中的事项与未结卡片。`,
    '完成阅读吸收后，请用 2~4 句简明扼要的话直接向用户确认已完成交接（说明当前执行器身份、是否已读交接文档、当前进行中事项/未结卡片概况，或说明暂无待处理事项），不要输出 `[NO_REPLY]`，也不要长篇寒暄或调用派单/发卡工具。',
  ].join('\n')
}
