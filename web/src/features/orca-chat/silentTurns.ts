import {
  isSilentNoReplyText,
  toolArgsOf,
  toolSemantic,
  type TNode,
  type ToolNode,
  type Transcript as FoldedTranscript,
  type TurnMeta,
} from '../../lib/agentEvents'
import type { ProcNode } from './OrcaToolRun'
import type { TurnAcceptanceAttachment } from './ChatInlineAcceptanceCard'

export type SilentActionKind =
  | 'noop'
  | 'check'
  | 'doc'
  | 'status'
  | 'task'
  | 'dispatch'
  | 'schedule'
  | 'escalate'
  | 'command'
  | 'other'

export interface SilentTurnActionStats {
  docCount: number
  memoryWrites: number
  fileEdits: number
  statusUpdates: number
  dispatches: number
  cancels: number
  todoOps: number
  scheduleOps: number
  escalations: number
  commands: number
  reads: number
  otherTools: number
  stepCount: number
}

export interface SilentTurnItem {
  key: string
  turn: number
  hub?: Extract<TNode, { k: 'hub' }>
  procNodes: ProcNode[]
  meta?: TurnMeta
  at?: number
  durationSec?: number
  primaryKind: SilentActionKind
  stats: SilentTurnActionStats
}

export interface SilentRunBlock {
  k: 'silent_run'
  key: string
  items: SilentTurnItem[]
}

type TranslateFn = (key: string, params?: Record<string, string | number>) => string

const DISPATCH_TOOLS = new Set(['agent_send', 'session_open', 'project_dispatch', 'message_bot'])
const CANCEL_TOOLS = new Set(['task_cancel', 'agent_stop'])
const DOC_TOOLS = new Set(['doc_write'])
const MEMORY_WRITE_TOOLS = new Set(['memory_write'])
const STATUS_TOOLS = new Set(['project_status_update'])
const TODO_TOOLS = new Set(['todo_add', 'todo_update', 'candidate_write', 'candidate_resolve', 'proposal_create', 'review_request', 'inbox_request'])
const SCHEDULE_TOOLS = new Set(['reminder', 'schedule', 'watcher'])
const ESCALATE_TOOLS = new Set(['project_escalate', 'notify_anywhere', 'report_deliver'])
const READ_MCP_TOOLS = new Set([
  'session_read',
  'session_outline',
  'session_list',
  'session_grep',
  'project_board',
  'chief_board',
  'agent_list',
  'agent_ask',
  'device_list',
  'doc_read',
  'doc_list',
  'memory_read',
  'sources_list',
  'source_query',
  'source_windows_list',
  'source_window_get',
  'candidates_pending',
  'list_bots',
  'read_own_chat',
  'external_task_claim',
  'external_task_heartbeat',
  'external_task_complete',
])

function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function unwrapToolArgs(n: ToolNode): Record<string, unknown> | undefined {
  const args = toolArgsOf(n).args
  if (!args) return undefined
  if (isRec(args['Arguments'])) return args['Arguments']
  return args
}

function tryJsonObject(raw: string | undefined): Record<string, unknown> | undefined {
  if (!raw) return undefined
  const t = raw.trim()
  if (!t.startsWith('{')) return undefined
  try {
    const parsed: unknown = JSON.parse(t)
    return isRec(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function canonicalMcpToolName(n: ToolNode): string | undefined {
  const sem = toolSemantic(n)
  if (sem.category === 'mcp' && sem.mcp?.tool) return sem.mcp.tool
  for (const cand of [n.rawTool, n.name]) {
    if (!cand) continue
    if (cand.startsWith('mcp__anywhere__')) return cand.slice('mcp__anywhere__'.length)
    if (cand.startsWith('mcp__anywhere-memory__')) return cand.slice('mcp__anywhere-memory__'.length)
    const parts = cand.split('__')
    if (parts.length >= 3 && parts[0] === 'mcp') return parts.slice(2).join('__')
    if (
      DISPATCH_TOOLS.has(cand)
      || CANCEL_TOOLS.has(cand)
      || DOC_TOOLS.has(cand)
      || MEMORY_WRITE_TOOLS.has(cand)
      || STATUS_TOOLS.has(cand)
      || TODO_TOOLS.has(cand)
      || SCHEDULE_TOOLS.has(cand)
      || ESCALATE_TOOLS.has(cand)
      || READ_MCP_TOOLS.has(cand)
      || cand === 'device_call'
    ) {
      return cand
    }
  }
  return undefined
}

function extractDocWritePaths(n: ToolNode): string[] {
  const paths = new Set<string>()
  const args = unwrapToolArgs(n)
  if (args && Array.isArray(args['writes'])) {
    for (const w of args['writes']) {
      if (isRec(w) && typeof w['path'] === 'string' && w['path'].trim()) {
        paths.add(w['path'].trim())
      }
    }
  } else if (args && typeof args['path'] === 'string' && args['path'].trim()) {
    paths.add(args['path'].trim())
  }
  const out = tryJsonObject(n.output)
  if (out && Array.isArray(out['revisions'])) {
    for (const r of out['revisions']) {
      if (isRec(r) && typeof r['path'] === 'string' && r['path'].trim()) {
        paths.add(r['path'].trim())
      }
    }
  }
  return [...paths]
}

export function analyzeSilentTurnActions(procNodes: readonly ProcNode[]): {
  primaryKind: SilentActionKind
  stats: SilentTurnActionStats
} {
  const docPaths = new Set<string>()
  let docFallbackCount = 0
  let memoryWrites = 0
  let fileEdits = 0
  let statusUpdates = 0
  let dispatches = 0
  let cancels = 0
  let todoOps = 0
  let scheduleOps = 0
  let escalations = 0
  let commands = 0
  let reads = 0
  let otherTools = 0
  let toolOrAgentCount = 0

  for (const pn of procNodes) {
    if (pn.k === 'agent') {
      toolOrAgentCount++
      dispatches++
      continue
    }
    if (pn.k !== 'tool') continue
    toolOrAgentCount++

    const mcpTool = canonicalMcpToolName(pn)
    if (mcpTool) {
      if (DISPATCH_TOOLS.has(mcpTool)) { dispatches++; continue }
      if (CANCEL_TOOLS.has(mcpTool)) { cancels++; continue }
      if (DOC_TOOLS.has(mcpTool)) {
        const paths = extractDocWritePaths(pn)
        if (paths.length > 0) for (const p of paths) docPaths.add(p)
        else docFallbackCount++
        continue
      }
      if (MEMORY_WRITE_TOOLS.has(mcpTool)) { memoryWrites++; continue }
      if (STATUS_TOOLS.has(mcpTool)) { statusUpdates++; continue }
      if (TODO_TOOLS.has(mcpTool)) { todoOps++; continue }
      if (SCHEDULE_TOOLS.has(mcpTool)) { scheduleOps++; continue }
      if (ESCALATE_TOOLS.has(mcpTool)) { escalations++; continue }
      if (mcpTool === 'device_call') {
        const args = unwrapToolArgs(pn)
        const devTool = typeof args?.['tool'] === 'string' ? args['tool'].trim().toLowerCase() : ''
        if (!devTool || devTool.startsWith('fs.read') || devTool.startsWith('fs.list') || devTool.startsWith('fs.stat') || devTool.startsWith('fs.search')) {
          reads++
        } else if (devTool.startsWith('fs.write') || devTool.startsWith('fs.edit')) {
          fileEdits++
        } else {
          commands++
        }
        continue
      }
      if (READ_MCP_TOOLS.has(mcpTool)) { reads++; continue }
    }

    const sem = toolSemantic(pn)
    if (sem.category === 'edit' || sem.category === 'write') fileEdits++
    else if (sem.category === 'shell') commands++
    else if (
      sem.category === 'read'
      || sem.category === 'search'
      || sem.category === 'glob'
      || sem.category === 'list'
      || sem.category === 'web_search'
      || sem.category === 'web_fetch'
    ) reads++
    else if (sem.category === 'subagent') dispatches++
    else if (sem.category === 'todo' || sem.category === 'plan') todoOps++
    else otherTools++
  }

  const docCount = docPaths.size + docFallbackCount
  const stats: SilentTurnActionStats = {
    docCount,
    memoryWrites,
    fileEdits,
    statusUpdates,
    dispatches,
    cancels,
    todoOps,
    scheduleOps,
    escalations,
    commands,
    reads,
    otherTools,
    stepCount: toolOrAgentCount,
  }

  let primaryKind: SilentActionKind = 'noop'
  if (dispatches > 0) primaryKind = 'dispatch'
  else if (cancels > 0 || todoOps > 0) primaryKind = 'task'
  else if (docCount > 0 || memoryWrites > 0 || fileEdits > 0) primaryKind = 'doc'
  else if (statusUpdates > 0) primaryKind = 'status'
  else if (scheduleOps > 0) primaryKind = 'schedule'
  else if (escalations > 0) primaryKind = 'escalate'
  else if (commands > 0) primaryKind = 'command'
  else if (reads > 0) primaryKind = 'check'
  else if (otherTools > 0) primaryKind = 'other'

  return { primaryKind, stats }
}

export function formatSilentActionLabel(stats: SilentTurnActionStats, t: TranslateFn): string {
  const parts: string[] = []
  if (stats.dispatches > 0) {
    parts.push(t(stats.dispatches === 1 ? 'cx.silent.act.dispatch.one' : 'cx.silent.act.dispatch', { n: stats.dispatches }))
  }
  if (stats.cancels > 0) {
    parts.push(t(stats.cancels === 1 ? 'cx.silent.act.cancel.one' : 'cx.silent.act.cancel', { n: stats.cancels }))
  }
  if (stats.docCount > 0) {
    parts.push(t(stats.docCount === 1 ? 'cx.silent.act.doc.one' : 'cx.silent.act.doc', { n: stats.docCount }))
  } else if (stats.memoryWrites > 0) {
    parts.push(t('cx.silent.act.memory'))
  } else if (stats.fileEdits > 0) {
    parts.push(t(stats.fileEdits === 1 ? 'cx.silent.act.edit.one' : 'cx.silent.act.edit', { n: stats.fileEdits }))
  }
  if (stats.statusUpdates > 0 && parts.length < 2) {
    parts.push(t('cx.silent.act.status'))
  }
  if (stats.todoOps > 0 && parts.length < 2) {
    parts.push(t('cx.silent.act.todo'))
  }
  if (stats.scheduleOps > 0 && parts.length < 2) {
    parts.push(t('cx.silent.act.schedule'))
  }
  if (stats.escalations > 0 && parts.length < 2) {
    parts.push(t('cx.silent.act.escalate'))
  }
  if (stats.commands > 0 && parts.length < 2) {
    parts.push(t(stats.commands === 1 ? 'cx.silent.act.command.one' : 'cx.silent.act.command', { n: stats.commands }))
  }
  if (parts.length > 0) return parts.slice(0, 2).join(t('cx.silent.join'))
  if (stats.reads > 0) return t('cx.silent.act.check')
  if (stats.otherTools > 0) return t('cx.silent.act.other', { n: stats.otherTools })
  return t('cx.silent.act.noop')
}

export function formatSilentRunSummary(items: readonly SilentTurnItem[], t: TranslateFn): string {
  if (items.length === 0) return ''
  if (items.length === 1) return formatSilentActionLabel(items[0]!.stats, t)

  let dispatches = 0
  let cancels = 0
  let docs = 0
  let status = 0
  let todoOrSched = 0
  let checks = 0
  let noops = 0

  for (const it of items) {
    dispatches += it.stats.dispatches
    cancels += it.stats.cancels
    docs += it.stats.docCount + it.stats.memoryWrites + it.stats.fileEdits
    status += it.stats.statusUpdates
    todoOrSched += it.stats.todoOps + it.stats.scheduleOps + it.stats.escalations + it.stats.commands
    if (it.primaryKind === 'check') checks++
    if (it.primaryKind === 'noop') noops++
  }

  const parts: string[] = []
  if (dispatches > 0) parts.push(t('cx.silent.agg.dispatch', { n: dispatches }))
  if (docs > 0) parts.push(t('cx.silent.agg.doc', { n: docs }))
  if (cancels > 0 && parts.length < 2) parts.push(t('cx.silent.agg.cancel', { n: cancels }))
  if (status > 0 && parts.length < 2) parts.push(t('cx.silent.agg.status', { n: status }))
  if (todoOrSched > 0 && parts.length < 2) parts.push(t('cx.silent.agg.task'))
  if (parts.length > 0) return parts.slice(0, 2).join(t('cx.silent.join'))
  if (checks > 0) return t('cx.silent.agg.check', { n: checks })
  if (noops === items.length) return t('cx.silent.agg.noopAll')
  return ''
}

export function extractSilentRunSearchText(items: readonly SilentTurnItem[]): string {
  const parts: string[] = []
  for (const it of items) {
    if (it.hub?.text) parts.push(it.hub.text)
    for (const pn of it.procNodes) {
      if (pn.k === 'thought' && pn.text) parts.push(pn.text)
      else if (pn.k === 'tool') {
        if (pn.name) parts.push(pn.name)
        if (pn.title) parts.push(pn.title)
        if (pn.output) parts.push(pn.output)
        if (typeof pn.input === 'string') parts.push(pn.input)
        else if (pn.input && typeof pn.input === 'object') {
          try { parts.push(JSON.stringify(pn.input).slice(0, 1200)) } catch {}
        }
      } else if (pn.k === 'agent') {
        if (pn.name) parts.push(pn.name)
        if (pn.summary) parts.push(pn.summary)
      }
    }
  }
  return parts.join('\n')
}

function validAt(t: number | undefined): number | undefined {
  return typeof t === 'number' && Number.isFinite(t) && t > 0 ? t : undefined
}

export interface CollectedSilentTurns {
  foldableSilentTurns: Set<number>
  silentItemsByTurn: Map<number, SilentTurnItem>
  claimedHubIds: Map<string, number>
}

/**
 * Identify Bot turns that completed cleanly via `[NO_REPLY]` / `[PASS]` (with zero user-facing reply,
 * no acceptance cards, and no interactive/error nodes), pair each with its immediately preceding `hub`
 * automation wake (including 0-step silent turns), and compute honest action summaries from tool calls.
 */
export function collectSilentTurnItems(
  nodes: readonly TNode[],
  turns: FoldedTranscript['turns'],
  silentTurns: ReadonlySet<number>,
  turnAcceptances: ReadonlyMap<number, readonly TurnAcceptanceAttachment[]>,
  enabled: boolean,
): CollectedSilentTurns {
  const foldableSilentTurns = new Set<number>()
  const silentItemsByTurn = new Map<number, SilentTurnItem>()
  const claimedHubIds = new Map<string, number>()

  if (!enabled || silentTurns.size === 0) {
    return { foldableSilentTurns, silentItemsByTurn, claimedHubIds }
  }

  // 1. Verify each candidate silent turn contains only process nodes + silent assistant markers
  //    (never fold away turns carrying approvals, questions, notices, commands, or acceptance cards).
  const disqualified = new Set<number>()
  const procByTurn = new Map<number, ProcNode[]>()

  for (const n of nodes) {
    if (n.k === 'doc') continue
    if (n.k === 'info' && !n.goal) continue
    if (n.k === 'hub' || n.k === 'user') continue
    if (!('turn' in n) || typeof n.turn !== 'number') continue
    const tNo = n.turn
    if (!silentTurns.has(tNo)) continue

    if (n.k === 'assistant') {
      if (n.text.trim() && !isSilentNoReplyText(n.text)) disqualified.add(tNo)
      continue
    }
    if (n.k === 'thought' || n.k === 'tool' || n.k === 'plan') {
      let arr = procByTurn.get(tNo)
      if (!arr) { arr = []; procByTurn.set(tNo, arr) }
      arr.push(n)
      continue
    }
    disqualified.add(tNo)
  }

  for (const tNo of silentTurns) {
    if (disqualified.has(tNo)) continue
    const meta = turns[tNo]
    if (!meta || meta.endedAt === undefined) continue
    if ((turnAcceptances.get(tNo)?.length ?? 0) > 0) continue
    foldableSilentTurns.add(tNo)
  }

  if (foldableSilentTurns.size === 0) {
    return { foldableSilentTurns, silentItemsByTurn, claimedHubIds }
  }

  // 2. Pair each foldable silent turn with the immediately preceding unclaimed `hub` node in `nodes`.
  //    Scanning raw `nodes` (before `[NO_REPLY]` assistant nodes are dropped) ensures even 0-step
  //    silent turns cleanly claim their triggering `hub` wake.
  let pendingHub: Extract<TNode, { k: 'hub' }> | undefined
  const hubByTurn = new Map<number, Extract<TNode, { k: 'hub' }>>()
  const claimedTurns = new Set<number>()

  for (const n of nodes) {
    if (n.k === 'doc') continue
    if (n.k === 'info' && !n.goal) continue
    if (n.k === 'hub') {
      pendingHub = n
      continue
    }
    if (n.k === 'user' || n.k === 'compaction' || n.k === 'session' || n.k === 'notice') {
      pendingHub = undefined
      continue
    }
    if ('turn' in n && typeof n.turn === 'number') {
      const tNo = n.turn
      if (foldableSilentTurns.has(tNo)) {
        if (!claimedTurns.has(tNo)) {
          claimedTurns.add(tNo)
          if (pendingHub) {
            hubByTurn.set(tNo, pendingHub)
            claimedHubIds.set(pendingHub.id, tNo)
            pendingHub = undefined
          }
        }
      } else {
        // Non-silent turn consumes/clears pendingHub so it stays a normal visible HubRow.
        pendingHub = undefined
      }
    }
  }

  // 3. Build SilentTurnItem entries with honest tool-derived summaries and timing.
  for (const tNo of foldableSilentTurns) {
    const hub = hubByTurn.get(tNo)
    const procNodes = procByTurn.get(tNo) ?? []
    const meta = turns[tNo]
    const { primaryKind, stats } = analyzeSilentTurnActions(procNodes)
    const at = validAt(meta?.startedAt) ?? validAt(hub?.at) ?? validAt(procNodes[0] && 'at' in procNodes[0] ? procNodes[0].at : undefined)
    const rawMs = meta?.workedMs !== undefined
      ? meta.workedMs
      : (meta?.endedAt !== undefined && meta?.startedAt !== undefined ? meta.endedAt - meta.startedAt : undefined)
    const durationSec = rawMs !== undefined && rawMs > 0 ? Math.max(1, Math.round(rawMs / 1000)) : undefined

    silentItemsByTurn.set(tNo, {
      key: hub ? `hub:${hub.id}` : `turn:${tNo}`,
      turn: tNo,
      ...(hub ? { hub } : {}),
      procNodes,
      ...(meta ? { meta } : {}),
      ...(at !== undefined ? { at } : {}),
      ...(durationSec !== undefined ? { durationSec } : {}),
      primaryKind,
      stats,
    })
  }

  return { foldableSilentTurns, silentItemsByTurn, claimedHubIds }
}
