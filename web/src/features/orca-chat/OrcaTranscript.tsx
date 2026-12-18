/**
 * Orca-architecture high-performance transcript renderer for AnywhereAI.
 *
 * Combines:
 *  - Reference-stable memoized rows (`RenderGroupRow`, `AssistantMsg`, `ProcessGroup`, `ToolGroup`, `ToolRow`) backed
 *    by Copy-on-Write `TNode` snapshots from `TranscriptFolder` — live 30fps streaming updates ONLY the active tail row.
 *  - Flow-Spacer virtualization (`@tanstack/react-virtual`) for long histories (160+ groups) without unmounting anchors.
 *  - Reader-intent autoscroll (`engine/autoscroll.ts`) + O(log N) binary-search viewport anchor preservation across
 *    history prepends, loading flips, and above-viewport disclosure expansions.
 *  - Orca right-edge `OrcaMessageRail` turn quick-navigator (desktop) + frosted `OrcaJumpToLatest` pill.
 *  - Full support for both coding-agent sessions (DSH / Claude / Codex / 17 ACP) and Bot Personal skin (`chiefSession`).
 */
import {
  Fragment,
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type TouchEvent as ReactTouchEvent,
  type WheelEvent as ReactWheelEvent,
} from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { AlertCircle, ChevronDown, ChevronUp, CircleHelp, Loader2, ShieldQuestion } from 'lucide-react'
import { Check, Search, X } from '../../ui/icons'
import { MarkdownDelegateProvider, StateDot, type MarkdownFileMentions } from '@deepseek-ai/dsh-client-ui-primitives'
import { OrcaDisclosureRow } from './OrcaDisclosureRow'
import { useStore } from '../../lib/store'
import { useT } from '../../lib/i18n'
import { useActivePage } from '../../lib/active'
import { createImeGuard } from '../../ui/ime'
import { findChatMatches, stepSearchIndex, type SearchableBlockLike } from './chatSearch'
import {
  finalAnswerIds,
  isSilentNoReplyText,
  silentTurnNumbers,
  isProcessNode,
  toolDiffs,
  type TNode,
  type ToolNode,
  type Transcript as FoldedTranscript,
} from '../../lib/agentEvents'
import { commandFilePath, toolFilePaths, type FileOpenRequest } from '../inspector/model'
import { parseCircuitBreakerDiagnostics } from '../../lib/api/botExecutorHelpers'
import type { Session } from '../../data/types'
import type { PageProps } from '../../App'
import { cx } from '../../ui'
import { answerLabel } from '../chat/questionPresentation'
import { docPathFromHref, extractAcceptanceIdFromText, friendlyNoticeKey, sessionIdFromHref, workerSessionFromHref } from '../chat/wikilinks'
import { openWorkerDrawer } from '../../lib/api/reports'
import { openDocQuickPreview } from '../docs/docQuickPreview'
import { createChatFileMentions, resolveChatFilePath } from '../chat/fileLinks'
import { OptimisticBubble, PendingWorkHeader, type PendingSend } from '../chat/OptimisticSend'
import {
  CHAT_FOLLOW_REARM_PX,
  createProgrammaticScrollMarks,
  distanceFromBottom,
  geometryOf,
  hasMeasurableViewport,
  nextFollowingEnd,
  readerGestureLeavesEnd,
  shouldShowJumpToLatest,
} from '../chat/engine/autoscroll'
import {
  chatScrollKeyMatchesDeletion,
  clampRestoredAnchorOffsetY,
  computeFallbackScrollTop,
  extractSeqFromKey,
  loadChatScrollPosition,
  MAX_SCROLL_ANCHORS,
  resolveExplicitScrollTarget,
  resolveSavedScrollTarget,
  saveChatScrollPosition,
  subscribeChatScrollDeletion,
  type ChatScrollTarget,
  type SavedScrollAnchor,
  type SavedScrollPosition,
  type ScrollGroupDescriptor,
} from './chatScrollMemory'
import '../chat/chat-ext.css'
import './orca-chat.css'
import { ProcessGroup, SubagentNames, SubagentToolLinks, UnknownRow, botStepHeadline, type ProcNode } from './OrcaToolRun'
import { AssistantMsg, ChatTimeDivider, HubRow, TurnHeader, UserMsg, goalText } from './OrcaMessageRow'
import { OrcaSilentDivider } from './OrcaSilentDivider'
import { collectSilentTurnItems, type SilentRunBlock, type SilentTurnItem } from './silentTurns'
import { OrcaJumpToLatest } from './OrcaJumpToLatest'
import { OrcaMessageRail, type RailTurnItem } from './OrcaMessageRail'
import {
  createUnreadReplyTrackerState,
  stepUnreadReplies,
  type UnreadReplyTrackerState,
} from './unreadReplies'
import { ProjectTranscriptContext, type ProjectTranscriptEnv } from './projectReceipts'
import {
  ChatTurnAcceptanceList,
  collectTurnAcceptances,
  type TurnAcceptanceAttachment,
} from './ChatInlineAcceptanceCard'

type Block = { k: 'node'; n: TNode; key: string } | { k: 'proc'; nodes: ProcNode[]; key: string }
type RenderBlockEntry = Block | SilentRunBlock

/** Super Agent bubbles split like a chat history once this much time passes between them. */
const CHAT_BUBBLE_GAP_MS = 5 * 60 * 1000

function sameLocalDay(a: number, b: number): boolean {
  const da = new Date(a), db = new Date(b)
  return da.getFullYear() === db.getFullYear() && da.getMonth() === db.getMonth() && da.getDate() === db.getDate()
}

function sameProcNodes(a: readonly ProcNode[], b: readonly ProcNode[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

function validAt(t: number | undefined): number | undefined {
  return typeof t === 'number' && Number.isFinite(t) && t > 0 ? t : undefined
}

function isTimeBreak(prev: number, cur: number): boolean {
  return cur - prev >= CHAT_BUBBLE_GAP_MS || !sameLocalDay(prev, cur)
}

const toolPathsCache = new WeakMap<ToolNode, {
  input: ToolNode['input']
  locations: ToolNode['locations']
  diff: ToolNode['diff']
  inputPartial: boolean | undefined
  paths: readonly string[]
}>()

function pathsOfToolNode(x: ToolNode): readonly string[] {
  const cached = toolPathsCache.get(x)
  if (
    cached
    && cached.input === x.input
    && cached.locations === x.locations
    && cached.diff === x.diff
    && cached.inputPartial === x.inputPartial
  ) {
    return cached.paths
  }
  const paths: string[] = []
  for (const p of toolFilePaths(x.input, x.locations)) {
    const clean = p?.trim()
    if (clean) paths.push(clean)
  }
  const cmdPath = commandFilePath(x.input)?.trim()
  if (cmdPath) paths.push(cmdPath)
  for (const d of toolDiffs(x)) {
    const clean = d.path?.trim()
    if (clean) paths.push(clean)
  }
  toolPathsCache.set(x, {
    input: x.input,
    locations: x.locations,
    diff: x.diff,
    inputPartial: x.inputPartial,
    paths,
  })
  return paths
}

function blockTimeRange(b: Block): { start: number; end: number } | undefined {
  if (b.k === 'proc') {
    let start: number | undefined
    let end: number | undefined
    for (const n of b.nodes) {
      const a = 'at' in n ? validAt(n.at) : undefined
      const e = ('endAt' in n ? validAt(n.endAt) : undefined) ?? a
      if (a !== undefined && (start === undefined || a < start)) start = a
      if (e !== undefined && (end === undefined || e > end)) end = e
    }
    return start !== undefined ? { start, end: end ?? start } : undefined
  }
  const n = b.n
  if (!('at' in n)) return undefined
  const a = validAt(n.at)
  return a !== undefined ? { start: a, end: a } : undefined
}

function groupTimeRange(group: readonly RenderBlockEntry[], turns: FoldedTranscript['turns']): { start: number; end: number } | undefined {
  const first = group[0]
  if (first === undefined) return undefined
  if (first.k === 'silent_run') return undefined
  if (first.k === 'node' && first.n.k === 'user') {
    const a = validAt(first.n.at)
    return a !== undefined ? { start: a, end: a } : undefined
  }
  const turn = turnOfBlock(first)
  if (turn === undefined) return undefined
  const meta = turns[turn]
  const metaStart = validAt(meta?.startedAt)
  const metaEnd = validAt(meta?.endedAt)
  if (metaStart !== undefined && metaEnd !== undefined) return { start: metaStart, end: metaEnd }
  let minStart: number | undefined
  let maxEnd: number | undefined
  for (const b of group) {
    if (b.k === 'silent_run') continue
    const r = blockTimeRange(b)
    if (r === undefined) continue
    if (minStart === undefined || r.start < minStart) minStart = r.start
    if (maxEnd === undefined || r.end > maxEnd) maxEnd = r.end
  }
  const start = metaStart ?? minStart
  if (start === undefined) return undefined
  const end = metaEnd ?? (maxEnd !== undefined && maxEnd > start ? maxEnd : start)
  return { start, end }
}

function turnOfBlock(b: RenderBlockEntry): number | undefined {
  if (b.k === 'silent_run') return undefined
  if (b.k === 'node' && (b.n.k === 'user' || b.n.k === 'hub')) return undefined
  const list = b.k === 'proc' ? b.nodes : [b.n]
  const n = list.find((x) => 'turn' in x && typeof x.turn === 'number')
  return n !== undefined && 'turn' in n ? n.turn : undefined
}

/**
 * Guard against inverted turn-opening races where a Bot turn's initial process block(s) (e.g. `thought`/`tool`
 * emitted before `user_message` lands) appear immediately above the `user` / dispatch prompt that opened
 * that turn. Lifts `user` above contiguous leading `proc` block(s) of turn `T` only when turn `T` has no
 * visible prompt or assistant output of its own before `user`, is not a `task_notification`, had not ended
 * before `user.at`, and either continues turn `T` after `user` or is an open/concurrent unprompted turn
 * preceding a Chief / Project Bot dispatch.
 */
export function normalizeDispatchBlocks(raw: Block[], turns: FoldedTranscript['turns']): Block[] {
  if (raw.length < 2) return raw
  const out = raw.slice()
  let changed = false

  for (let i = 1; i < out.length; i++) {
    const cur = out[i]!
    if (cur.k !== 'node' || cur.n.k !== 'user') continue
    const u = cur.n
    const prev = out[i - 1]!
    if (prev.k !== 'proc') continue
    const tNo = turnOfBlock(prev)
    if (tNo === undefined) continue

    let s = i - 1
    while (s > 0) {
      const cand = out[s - 1]!
      if (cand.k === 'proc' && turnOfBlock(cand) === tNo) {
        s--
      } else {
        break
      }
    }

    if (s > 0) {
      const before = out[s - 1]!
      if (before.k === 'node' && (before.n.k === 'user' || before.n.k === 'hub')) continue
      if (turnOfBlock(before) === tNo) continue
    }

    const meta = turns[tNo]
    if (meta?.trigger === 'task_notification') continue
    if (meta?.endedAt !== undefined && validAt(u.at) !== undefined && meta.endedAt < u.at) continue

    const next = i + 1 < out.length ? out[i + 1] : undefined
    const continuesSameTurn = next !== undefined && turnOfBlock(next) === tNo
    const isDispatch = u.from === 'chief' || u.from === 'project_bot'
    const isOpenOrNearStart = meta === undefined
      || meta.endedAt === undefined
      || (validAt(u.at) !== undefined && validAt(meta.startedAt) !== undefined && Math.abs(u.at - meta.startedAt) <= 120_000)

    if (!continuesSameTurn && !(isDispatch && isOpenOrNearStart)) continue

    out.splice(i, 1)
    out.splice(s, 0, cur)
    changed = true
  }

  if (!changed) return raw

  const merged: Block[] = []
  for (const b of out) {
    const last = merged[merged.length - 1]
    if (b.k === 'proc' && last?.k === 'proc') {
      const lastTurn = turnOfBlock(last)
      const bTurn = turnOfBlock(b)
      if (lastTurn === undefined || bTurn === undefined || lastTurn === bTurn) {
        merged[merged.length - 1] = { k: 'proc', nodes: [...last.nodes, ...b.nodes], key: last.key }
        continue
      }
    }
    merged.push(b)
  }
  return merged
}

interface AnchorItem {
  el: Element
  key: string | null
  y: number
  groupIndex: number | null
  textSig: string
}

interface ScrollAnchor {
  items: AnchorItem[]
  scrollTop: number
  scrollHeight: number
}

/** Transient or non-message rows that must NEVER be chosen as a scroll anchor (time dividers unmount on prepend!). */
function isTransientAnchor(el: Element): boolean {
  return (
    el.classList.contains('cx-vspacer')
    || el.classList.contains('cx-history')
    || el.classList.contains('chat-time-break')
  )
}

function escapeAttrValue(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(value)
  return value.replace(/["\\]/g, '\\$&')
}

function anchorTextSig(el: Element): string {
  return (el.textContent ?? '').trim().slice(0, 64)
}

function sameAnchorContent(el: Element, prevSig: string): boolean {
  if (!prevSig) return true
  const cur = anchorTextSig(el)
  if (!cur) return true
  return cur === prevSig || cur.startsWith(prevSig) || prevSig.startsWith(cur)
}

function findDirectAnchorByKey(inn: HTMLDivElement, key: string): Element | null {
  const esc = escapeAttrValue(key)
  return inn.querySelector(`:scope > [data-orca-key="${esc}"]`) ?? inn.querySelector(`[data-orca-key="${esc}"]`)
}

/**
 * O(log N) binary search over direct rendered children to capture up to 6 visible message/turn rows intersecting
 * the scrollport from top to bottom. Capturing multiple anchors guarantees exact sub-pixel preservation even if
 * the topmost boundary row merges or changes key on history prepend.
 */
function findVisibleAnchors(sc: HTMLDivElement, inner: HTMLDivElement): ScrollAnchor | null {
  const kids = inner.children
  const n = kids.length
  if (n === 0) return null
  const scRect = sc.getBoundingClientRect()
  const scTop = scRect.top
  const scBottom = scRect.bottom
  let lo = 0
  let hi = n - 1
  let hit = -1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    const el = kids[mid]!
    const r = el.getBoundingClientRect()
    if (isTransientAnchor(el) || r.height <= 0) {
      // Skip non-anchor spacer/loading/time-divider/display:none rows linearly forward
      let k = mid + 1
      while (k <= hi) {
        const cand = kids[k]!
        if (!isTransientAnchor(cand) && cand.getBoundingClientRect().height > 0) break
        k++
      }
      if (k > hi) { hi = mid - 1; continue }
      const rk = kids[k]!.getBoundingClientRect()
      if (rk.bottom > scTop + 1) { hit = k; hi = mid - 1 } else { lo = k + 1 }
      continue
    }
    if (r.bottom > scTop + 1) { hit = mid; hi = mid - 1 } else { lo = mid + 1 }
  }
  if (hit < 0) return null
  const items: AnchorItem[] = []
  for (let i = hit; i < n && items.length < 6; i++) {
    const el = kids[i]!
    if (isTransientAnchor(el)) continue
    const r = el.getBoundingClientRect()
    if (r.height <= 0) continue
    if (items.length > 0 && r.top > scBottom + 200) break
    const gAttr = el.getAttribute('data-orca-gidx')
    const groupIndex = gAttr !== null && gAttr !== '' && Number.isFinite(Number(gAttr)) ? Number(gAttr) : null
    items.push({
      el,
      key: el.getAttribute('data-orca-key'),
      y: r.top - scTop,
      groupIndex,
      textSig: anchorTextSig(el),
    })
  }
  if (items.length === 0) return null
  return {
    items,
    scrollTop: sc.scrollTop,
    scrollHeight: sc.scrollHeight,
  }
}

/** Max older-history chunks fetched automatically when restoring a saved anchor / explicit target older than the initial window. */
const MAX_AUTO_RESTORE_OLDER_LOADS = 4

function extractGroupPrimarySeq(group: readonly RenderBlockEntry[] | undefined, turns: FoldedTranscript['turns']): number | undefined {
  if (!group || group.length === 0) return undefined
  for (let i = 0; i < group.length; i++) {
    const entry = group[i]!
    const fromKey = extractSeqFromKey(entry.key)
    if (fromKey !== undefined) return fromKey
    if (entry.k === 'node') {
      const fromId = extractSeqFromKey(entry.n.id)
      if (fromId !== undefined) return fromId
      if (entry.n.k === 'assistant') {
        if (entry.n.seq !== undefined && Number.isSafeInteger(entry.n.seq) && entry.n.seq > 0) return entry.n.seq
        const endSeq = turns[entry.n.turn]?.endedSeq
        if (endSeq !== undefined && Number.isSafeInteger(endSeq) && endSeq > 0) return endSeq
      }
    } else if (entry.k === 'proc') {
      for (const pn of entry.nodes) {
        const s = extractSeqFromKey(pn.id)
        if (s !== undefined) return s
      }
      const pTurn = turnOfBlock(entry)
      const endSeq = pTurn !== undefined ? turns[pTurn]?.endedSeq : undefined
      if (endSeq !== undefined && Number.isSafeInteger(endSeq) && endSeq > 0) return endSeq
    } else if (entry.k === 'silent_run') {
      for (const item of entry.items) {
        const endSeq = turns[item.turn]?.endedSeq
        if (endSeq !== undefined && Number.isSafeInteger(endSeq) && endSeq > 0) return endSeq
      }
    }
  }
  return undefined
}

function buildScrollGroupDescriptors(
  groups: readonly (readonly RenderBlockEntry[])[],
  turns: FoldedTranscript['turns'],
): ScrollGroupDescriptor[] {
  return groups.map((group) => {
    const keys: string[] = []
    const seqs: number[] = []
    const pushKey = (k: string) => { if (k && !keys.includes(k)) keys.push(k) }
    const pushSeq = (s: number | undefined) => {
      if (s !== undefined && Number.isSafeInteger(s) && s > 0 && !seqs.includes(s)) seqs.push(s)
    }
    for (let i = 0; i < group.length; i++) {
      const entry = group[i]!
      pushKey(entry.key)
      pushSeq(extractSeqFromKey(entry.key))
      if (entry.k === 'silent_run') {
        for (const item of entry.items) {
          pushKey(item.key)
          if (item.hub) {
            pushKey(item.hub.id)
            pushSeq(extractSeqFromKey(item.hub.id))
          }
          for (const pn of item.procNodes) {
            pushKey(pn.id)
            pushSeq(extractSeqFromKey(pn.id))
          }
          pushSeq(item.meta?.endedSeq ?? turns[item.turn]?.endedSeq)
        }
        continue
      }
      if (entry.k === 'proc') {
        for (const pn of entry.nodes) {
          pushKey(pn.id)
          pushSeq(extractSeqFromKey(pn.id))
        }
        const pTurn = turnOfBlock(entry)
        if (pTurn !== undefined) pushSeq(turns[pTurn]?.endedSeq)
        continue
      }
      const n = entry.n
      pushKey(n.id)
      pushSeq(extractSeqFromKey(n.id))
      if (n.k === 'assistant') {
        pushSeq(n.seq)
        pushSeq(turns[n.turn]?.endedSeq)
      }
    }
    return { keys, seqs }
  })
}

interface TurnClosureInfo {
  reason: 'done' | 'cancelled' | 'error' | 'overflow'
  toolCount: number
  durationSec?: number
}

const SPECIFIC_RECONCILE_NOTICE_CODES = new Set([
  'E_SESSION_RECONCILED',
  'E_RUNTIME_EXITED',
  'E_RUNTIME_RESTARTED',
  'E_DEVICE_OFFLINE',
])

function TurnClosureFooter({ closure }: { closure: TurnClosureInfo }) {
  const t = useT()
  const label = closure.reason === 'cancelled'
    ? t('cx.turn.interruptedNoSummary')
    : closure.reason === 'error'
      ? t('cx.turn.failedNoSummary')
      : closure.reason === 'overflow'
        ? t('cx.notice.overflow')
        : closure.toolCount > 0
          ? t('cx.turn.completedNoSummaryWithTools', { tools: closure.toolCount })
          : t('cx.turn.completedNoSummary')
  const duration = closure.durationSec !== undefined && closure.durationSec > 0
    ? (closure.durationSec >= 60
      ? t('cx.turn.duration.minutes', { m: Math.floor(closure.durationSec / 60), s: closure.durationSec % 60 })
      : t('cx.turn.duration.seconds', { s: closure.durationSec }))
    : undefined
  const dotCls = closure.reason === 'error' ? 'is-error' : closure.reason === 'cancelled' ? 'is-stopped' : 'is-done'
  return (
    <div
      className={cx('cx-turn-closure', closure.reason === 'error' && 'is-error', closure.reason === 'cancelled' && 'is-stopped')}
      role="status"
      data-turn-closure={closure.reason}
    >
      <span className={cx('orca-turn-dot', dotCls)} aria-hidden />
      <span className="cx-turn-closure-text">{label}</span>
      {duration && <span className="cx-turn-closure-dur">{duration}</span>}
    </div>
  )
}

function TurnAcceptanceSlot({
  attachments,
  onOpenWorkSession,
  onOpenAcceptance,
}: {
  attachments: readonly TurnAcceptanceAttachment[] | undefined
  onOpenWorkSession?: (sessionId: string) => void
  onOpenAcceptance?: (acceptanceId?: string) => void
}) {
  const env = useContext(ProjectTranscriptContext)
  if (!attachments || attachments.length === 0) return null
  return (
    <ChatTurnAcceptanceList
      attachments={attachments}
      acceptances={env?.acceptances}
      draftingAcceptances={env?.draftingAcceptances}
      completedAcceptances={env?.completedAcceptances}
      inboxLoading={env?.inboxLoading}
      onChanged={env?.onAcceptancesChanged}
      onRequestRework={env?.onRequestReworkAcceptance}
      onExpandDetail={onOpenAcceptance ?? env?.onOpenAcceptance}
      onOpenSession={onOpenWorkSession ?? (env?.go ? (sid) => env.go!('chat', sid) : undefined)}
      onOpenDoc={env?.onOpenDoc ?? ((docPath) => openDocQuickPreview({ path: docPath }))}
    />
  )
}

interface RenderBlockProps {
  b: Block
  groupIndex: number
  isLastBlock: boolean
  headerTurn: number | undefined
  turnMeta: FoldedTranscript['turns'][number] | undefined
  closure: TurnClosureInfo | undefined
  turnAcceptances?: readonly TurnAcceptanceAttachment[]
  foldable: boolean
  collapsed: boolean
  tailId: string | undefined
  keepBodyWhenCollapsed?: boolean
  flatBotTimeline?: boolean
  chiefSession: boolean
  running: boolean
  canResult: boolean
  onResult: (id: string, text: string, on: boolean) => void
  onForkMessage?: (at: number, seq?: number) => void
  onReplyMessage?: (m: { id: string; text: string }) => void
  onToggleTurn: (turn: number) => void
  onOpenFile?: (target: FileOpenRequest) => void
  cwd?: string
  knownPaths?: readonly string[]
  fileMentions?: MarkdownFileMentions
  onOpenSubagent?: (id: string) => void
  onOpenDiff?: (path?: string) => void
  onOpenTerminal?: () => void
  onOpenUrl?: (url: string) => void
  onOpenWorkSession?: (sessionId: string) => void
  onOpenAcceptance?: (acceptanceId?: string) => void
  sessions?: Session[]
  go: PageProps['go']
}

const RenderBlock = memo(function RenderBlock(p: RenderBlockProps) {
  const t = useT()
  const { b, headerTurn, turnMeta, closure, turnAcceptances, foldable, collapsed, tailId, keepBodyWhenCollapsed, flatBotTimeline, chiefSession, running, canResult, onResult, onForkMessage, onReplyMessage, onToggleTurn, onOpenFile, cwd, knownPaths, fileMentions, onOpenSubagent, onOpenDiff, onOpenTerminal, onOpenUrl, onOpenWorkSession, onOpenAcceptance, sessions, go } = p

  const header = headerTurn !== undefined && turnMeta !== undefined ? (
    <TurnHeader turn={headerTurn} meta={turnMeta} foldable={foldable} open={!collapsed} onToggle={() => onToggleTurn(headerTurn)} />
  ) : null
  const footer = closure !== undefined ? <TurnClosureFooter closure={closure} /> : null
  const acceptanceEl = turnAcceptances && turnAcceptances.length > 0 ? (
    <TurnAcceptanceSlot
      attachments={turnAcceptances}
      onOpenWorkSession={onOpenWorkSession}
      onOpenAcceptance={onOpenAcceptance}
    />
  ) : null

  if (b.k === 'proc') {
    return (
      <div className="cx-process-seat" data-orca-key={b.key} data-orca-gidx={p.groupIndex}>
        {header}
        {!collapsed && (
          <ProcessGroup
            nodes={b.nodes}
            live={running && p.isLastBlock}
            flatBotTimeline={flatBotTimeline}
            onOpenFile={onOpenFile}
            onOpenSubagent={onOpenSubagent}
            onOpenDiff={onOpenDiff}
            onOpenTerminal={onOpenTerminal}
            onOpenUrl={onOpenUrl}
            onOpenWorkSession={onOpenWorkSession}
            onOpenAcceptance={onOpenAcceptance}
          />
        )}
        {footer}
        {acceptanceEl}
      </div>
    )
  }

  const n = b.n
  switch (n.k) {
    case 'doc': return null
    case 'hub':
      return header ? (
        <div className="cx-process-seat" data-orca-key={b.key} data-orca-gidx={p.groupIndex}>
          {header}
          <HubRow n={n} sessions={sessions} go={go} onOpenWorkSession={onOpenWorkSession} onOpenAcceptance={onOpenAcceptance} />
        </div>
      ) : (
        <HubRow n={n} sessions={sessions} go={go} onOpenWorkSession={onOpenWorkSession} onOpenAcceptance={onOpenAcceptance} anchorKey={b.key} groupIndex={p.groupIndex} />
      )
    case 'user': return <UserMsg n={n} groupIndex={p.groupIndex} anchorKey={b.key} onOpenUrl={onOpenUrl} onOpenWorkSession={onOpenWorkSession} />
    case 'assistant': {
      const isTail = tailId === n.id
      const showBody = !collapsed || isTail || keepBodyWhenCollapsed
      return (
        <div className="cx-response-seat" data-orca-key={b.key} data-orca-gidx={p.groupIndex}>
          {header}
          {showBody && (
            <AssistantMsg
              n={n}
              tail={isTail}
              turnMeta={turnMeta}
              chiefSession={chiefSession}
              canResult={canResult}
              onResult={onResult}
              onForkMessage={onForkMessage}
              onReply={onReplyMessage}
              onOpenFile={onOpenFile}
              onOpenWorkSession={onOpenWorkSession}
              onOpenAcceptance={onOpenAcceptance}
              cwd={cwd}
              knownPaths={knownPaths}
              fileMentions={fileMentions}
              go={go}
            />
          )}
          {footer}
          {acceptanceEl}
        </div>
      )
    }
    case 'approval':
      if (n.state !== 'pending') {
        const deniedOrExpired = n.state === 'deny' || n.state === 'expired'
        return (
          <div className="cx-step cx-approval-step" data-orca-key={b.key} data-orca-gidx={p.groupIndex} data-approval-state={n.state}>
            {header}
            <div className="chat-line cx-approval-line" data-approval-state={n.state}>
              {deniedOrExpired ? <X size={14} aria-hidden /> : <Check size={14} aria-hidden />}
              {n.action && <span className="cx-mono clamp-1 cx-approval-action" title={n.action}>{n.action}</span>}
              <span className={cx('cx-approval-pill', `is-${n.state}`)}>{t(`cx.approval.${n.state}`)}</span>
            </div>
            {n.reply && <p className="cx-approval-reply"><span className="faint">{t('cx.approval.yourReply')}</span>{n.reply}</p>}
          </div>
        )
      }
      return (
        <div className="cx-step cx-approval-step" data-orca-key={b.key} data-orca-gidx={p.groupIndex} data-approval-state="pending">
          {header}
          <div className="chat-line faint cx-approval-line is-pending" data-decision-pending={n.id}>
            <ShieldQuestion size={14} aria-hidden />
            <span className="cx-approval-pending-text">{n.requestKind === 'unknown' ? t('cx.decision.inline.unknown') : t('cx.decision.inline.approval')}</span>
          </div>
        </div>
      )
    case 'question':
      if (n.declined) return <div className="cx-step" data-orca-key={b.key} data-orca-gidx={p.groupIndex}>{header}<div className="chat-line faint"><X size={14} aria-hidden />{t('cx.question.declined')}</div></div>
      if (n.answers) {
        return (
          <div className="cx-question-record" data-orca-key={b.key} data-orca-gidx={p.groupIndex}>
            {header}
            <OrcaDisclosureRow icon={<span className="orca-icon-pill is-edit" aria-hidden><StateDot state="done" /></span>} title={t('cx.question.completed')} open expandable={false} onToggle={() => {}}>
              {n.questions.map((q) => (
                <div className="cx-question-reply" key={q.id}>
                  <span>{q.text}</span>
                  <span className="faint">{answerLabel(q, n.answers![q.id] ?? '')}</span>
                </div>
              ))}
            </OrcaDisclosureRow>
          </div>
        )
      }
      if (n.expired) return <div className="cx-step" data-orca-key={b.key} data-orca-gidx={p.groupIndex}>{header}<div className="chat-line faint"><X size={14} aria-hidden />{t('cx.question.expired')}</div></div>
      return <div className="cx-step" data-orca-key={b.key} data-orca-gidx={p.groupIndex}>{header}<div className="chat-line faint" data-decision-pending={n.id}><CircleHelp size={14} aria-hidden />{t('cx.decision.inline.question')}</div></div>
    case 'compaction':
      return <div className="cx-divider" data-orca-key={b.key} data-orca-gidx={p.groupIndex}><span>{n.status === 'started' ? t('cx.compact.running') : n.status === 'done' ? t('cx.compact.done') : t('cx.compact.failed')}</span></div>
    case 'retry':
      return <div className="cx-notice" role="status" data-orca-key={b.key} data-orca-gidx={p.groupIndex}><AlertCircle size={14} aria-hidden /><span className="cx-notice-text">{t('cx.retry', { n: n.attempt })}{n.maxAttempts ? ` / ${n.maxAttempts}` : ''}{n.reason ? ` ${n.reason}` : ''}</span></div>
    case 'info':
      return <div className="chat-line faint cx-runtime-info" data-orca-key={b.key} data-orca-gidx={p.groupIndex}>{n.goal ? t('cx.goal', { goal: goalText(n.goal) }) : [n.model, n.effort, n.serviceTier].filter(Boolean).join(' · ')}</div>
    case 'input':
      return <div className={cx('cx-notice', (n.state === 'dropped' || n.state === 'withdrawn') && 'is-error')} role="status" data-orca-key={b.key} data-orca-gidx={p.groupIndex}><AlertCircle size={14} aria-hidden /><span className="cx-notice-text">{t(`cx.input.${n.state}`)}{n.reason ? ` ${n.reason}` : ''}</span></div>
    case 'session':
      return <div className="cx-divider" data-orca-key={b.key} data-orca-gidx={p.groupIndex}><span>{t(`cx.session.${n.state}`)}</span></div>
    case 'command':
      return (
        <div className={cx('cx-cmd-result', !n.ok && 'is-error')} role={n.ok ? 'status' : 'alert'} data-orca-key={b.key} data-orca-gidx={p.groupIndex}>
          <code>/{n.command}{n.args ? ` ${n.args}` : ''}</code>
          {(n.error || n.output) && <span>{n.error ?? n.output}</span>}
        </div>
      )
    case 'notice': {
      const isCircuitBreakerNotice = Boolean(
        n.code === 'E_BOT_CIRCUIT_OPEN'
        || (n.text && /^执行器能力缺失已触发熔断[:：]/.test(n.text)),
      )
      if (isCircuitBreakerNotice) {
        const diag = parseCircuitBreakerDiagnostics({ reason: n.text })
        const missingCount = diag.missingTools.length + diag.missingMemoryTools.length
        const summaryText = diag.cause === 'token_revoked'
          ? t('settings.botExec.breaker.tokenRevokedHeadline')
          : diag.cause === 'mcp_error'
            ? t('settings.botExec.breaker.mcpErrorHeadline')
            : diag.cause === 'missing_tools'
              ? t('settings.botExec.breaker.missingToolsHeadline', { n: missingCount })
              : (diag.plainReason || t('live.err.E_BOT_CIRCUIT_OPEN'))
        return (
          <div
            className="cx-notice is-error is-breaker"
            role="alert"
            data-testid="transcript-breaker-notice"
            data-orca-key={b.key}
            data-orca-gidx={p.groupIndex}
          >
            <AlertCircle size={14} aria-hidden />
            <div className="cx-notice-body">
              <span className="cx-notice-text">{summaryText}</span>
              {diag.hasDetails && (
                <details className="cx-notice-details" data-testid="transcript-breaker-details">
                  <summary>{t('settings.botExec.breaker.detailsToggle')}</summary>
                  <div className="cx-notice-details-body">
                    {diag.mcpServerErrors.length > 0 && (
                      <div className="cx-notice-detail-sec">
                        <span className="cx-notice-detail-label">{t('settings.botExec.breaker.mcpErrorsLabel')}</span>
                        <ul className="cx-notice-detail-list">
                          {diag.mcpServerErrors.map((errItem) => (
                            <li key={errItem}>{errItem}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                    {diag.missingTools.length > 0 && (
                      <div className="cx-notice-detail-sec">
                        <span className="cx-notice-detail-label">
                          {t('settings.botExec.breaker.missingToolsLabel', { n: diag.missingTools.length })}
                        </span>
                        <div className="cx-notice-chip-list">
                          {diag.missingTools.map((toolName) => (
                            <code key={toolName} className="cx-notice-chip">{toolName}</code>
                          ))}
                        </div>
                      </div>
                    )}
                    {diag.missingMemoryTools.length > 0 && (
                      <div className="cx-notice-detail-sec">
                        <span className="cx-notice-detail-label">
                          {t('settings.botExec.breaker.missingMemToolsLabel', { n: diag.missingMemoryTools.length })}
                        </span>
                        <div className="cx-notice-chip-list">
                          {diag.missingMemoryTools.map((toolName) => (
                            <code key={toolName} className="cx-notice-chip">{toolName}</code>
                          ))}
                        </div>
                      </div>
                    )}
                    {diag.rawDetail && (
                      <div className="cx-notice-detail-sec">
                        <span className="cx-notice-detail-label">{t('settings.botExec.breaker.rawLabel')}</span>
                        <pre className="cx-notice-raw">{diag.rawDetail}</pre>
                      </div>
                    )}
                  </div>
                </details>
              )}
            </div>
          </div>
        )
      }
      const friendly = friendlyNoticeKey(n.code, n.text)
      const label = n.tone === 'stopped' ? t('cx.notice.stopped')
        : n.tone === 'overflow' ? t('cx.notice.overflow')
          : friendly ? t(friendly)
            : n.text || (n.tone === 'warn' ? t('cx.notice.warn') : n.tone === 'info' ? t('cx.notice.info') : t('cx.notice.error'))
      const noticeAccId = extractAcceptanceIdFromText(n.text ?? '')
      const isAccNotice = Boolean(
        noticeAccId
        || n.code === 'acceptance_created'
        || n.code === 'acceptance_updated'
        || (n.text && /acceptance_(?:created|updated)/i.test(n.text)),
      )
      const handoffDocMatch = /\[\[(bots\/[^\]\s]+\/handoffs\/[^\]\s]+)\]\]/.exec(n.text ?? '')
      const handoffDocPath = handoffDocMatch?.[1]
      const displayLabel = handoffDocPath
        ? label
            .replace(/[；;，,\s]*交接文档[：:]\s*\[\[bots\/[^\]\s]+\/handoffs\/[^\]\s]+\]\]/g, '')
            .replace(/\[\[bots\/[^\]\s]+\/handoffs\/[^\]\s]+\]\]/g, '')
            .trim()
        : label
      return (
        <div className={cx('cx-notice', n.tone === 'error' && !friendly && 'is-error')} data-orca-key={b.key} data-orca-gidx={p.groupIndex}>
          <AlertCircle size={14} aria-hidden />
          <span className="cx-notice-text">{displayLabel}</span>
          {handoffDocPath && (
            <button
              type="button"
              className="orca-inline-pill"
              data-testid="transcript-open-handoff-doc"
              data-doc-path={handoffDocPath}
              onClick={() => openDocQuickPreview({ path: handoffDocPath })}
            >
              <span>{t('settings.botExec.handoff.openDoc')}</span>
            </button>
          )}
          {isAccNotice && onOpenAcceptance && (
            <button
              type="button"
              className="orca-inline-pill is-acceptance"
              data-testid="transcript-open-acceptance"
              data-acceptance-id={noticeAccId}
              onClick={() => onOpenAcceptance(noticeAccId)}
            >
              <span>{t('wb.tx.acceptInline')}</span>
            </button>
          )}
        </div>
      )
    }
    case 'unknown':
      return <UnknownRow name={n.name} anchorKey={b.key} groupIndex={p.groupIndex} />
    default: {
      const raw = n as unknown as { name?: string }
      return <UnknownRow name={raw.name ?? 'event'} anchorKey={b.key} groupIndex={p.groupIndex} />
    }
  }
}, (a, b) =>
  a.b === b.b
  && a.groupIndex === b.groupIndex
  && a.isLastBlock === b.isLastBlock
  && a.headerTurn === b.headerTurn
  && a.turnMeta === b.turnMeta
  && a.closure?.reason === b.closure?.reason
  && a.closure?.toolCount === b.closure?.toolCount
  && a.closure?.durationSec === b.closure?.durationSec
  && a.turnAcceptances === b.turnAcceptances
  && a.foldable === b.foldable
  && a.collapsed === b.collapsed
  && a.tailId === b.tailId
  && a.keepBodyWhenCollapsed === b.keepBodyWhenCollapsed
  && a.flatBotTimeline === b.flatBotTimeline
  && a.chiefSession === b.chiefSession
  && a.running === b.running
  && a.canResult === b.canResult
  && a.onResult === b.onResult
  && a.onForkMessage === b.onForkMessage
  && a.onReplyMessage === b.onReplyMessage
  && a.onToggleTurn === b.onToggleTurn
  && a.onOpenFile === b.onOpenFile
  && a.cwd === b.cwd
  && a.fileMentions === b.fileMentions
  && a.onOpenSubagent === b.onOpenSubagent
  && a.onOpenDiff === b.onOpenDiff
  && a.onOpenTerminal === b.onOpenTerminal
  && a.onOpenUrl === b.onOpenUrl
  && a.onOpenWorkSession === b.onOpenWorkSession
  && a.onOpenAcceptance === b.onOpenAcceptance
  && a.sessions === b.sessions
  && a.go === b.go)

export interface OrcaTranscriptProps {
  nodes: TNode[]
  running: boolean
  /** Optimistic bubble + ticking working header shown until the real user message/turn header has content. */
  pendingSend?: PendingSend & { showBubble?: boolean; showHeader?: boolean }
  /** The turn this send created: its running header is replaced by the continuous send timer. */
  pendingTurn?: number
  chiefSession: boolean
  canResult: boolean
  onResult: (id: string, text: string, on: boolean) => void
  onForkMessage?: (at: number, seq?: number) => void
  onReplyMessage?: (m: { id: string; text: string }) => void
  go: PageProps['go']
  empty: ReactNode
  loading: ReactNode
  /** Click-path hook: a file path inside a tool row or chat citation opens the inspector's Files tab. */
  onOpenFile?: (target: FileOpenRequest) => void
  /** Session working directory used to resolve relative file citations in chat messages. */
  cwd?: string
  /** Deep-link from a subagent card/tool row into that subagent's lane in the right Orca workbench. */
  onOpenSubagent?: (id: string) => void
  /** Deep-link from a diff badge or rollup into the right Orca workbench Changes tab. */
  onOpenDiff?: (path?: string) => void
  /** Deep-link from a shell tool into the right Orca workbench Terminal tab. */
  onOpenTerminal?: () => void
  /** Deep-link from a web tool URL into the right Orca workbench Browser tab. */
  onOpenUrl?: (url: string) => void
  /** Jump to a dispatched Work Agent session (switching sidebar to Projects tab + navigating). */
  onOpenWorkSession?: (sessionId: string) => void
  /** Open the In-Chat Acceptance tab in the right Inspector (optionally focusing an acceptanceId). */
  onOpenAcceptance?: (acceptanceId?: string) => void
  turns?: FoldedTranscript['turns']
  /** Session list used by hub-event rows to name the conversation an injected event belongs to. */
  sessions?: Session[]
  /** Older history is loaded in chunks when the reader scrolls to the top (never all at once). */
  hasMoreHistory?: boolean
  /** An older chunk is being fetched right now: show the spinner at the top instead of an empty gap. */
  loadingHistory?: boolean
  onLoadOlder?: () => void
  /** Project awareness for rendering 2-hop Anywhere receipts, Bot routing receipts, and kickoff labels. */
  projectEnv?: ProjectTranscriptEnv
  /** Stable per-session scope+id key used to remember and restore this conversation's reading position. */
  scrollMemoryKey?: string
  /** Optional explicit navigation target (e.g. `?msg=`, `?seq=`, `?find=`) that takes precedence over saved scroll memory. */
  scrollTarget?: ChatScrollTarget | null
  /** Called once an explicit one-shot `scrollTarget` has been applied/dismissed so the caller can strip stale query params. */
  onConsumeScrollTarget?: (token: string) => void
}

export const OrcaTranscript = memo(function OrcaTranscript({
  nodes,
  running,
  pendingSend,
  pendingTurn,
  chiefSession,
  canResult,
  onResult,
  onForkMessage,
  onReplyMessage,
  go,
  empty,
  loading,
  turns = {},
  sessions,
  hasMoreHistory = false,
  loadingHistory = false,
  onLoadOlder,
  onOpenFile,
  cwd,
  onOpenSubagent,
  onOpenDiff,
  onOpenTerminal,
  onOpenUrl,
  onOpenWorkSession,
  onOpenAcceptance,
  projectEnv,
  scrollMemoryKey,
  scrollTarget = null,
  onConsumeScrollTarget,
}: OrcaTranscriptProps) {
  const t = useT()
  const { lang } = useStore()
  const activePage = useActivePage()
  const activePageRef = useRef(activePage); activePageRef.current = activePage
  const scroller = useRef<HTMLDivElement>(null)
  const inner = useRef<HTMLDivElement>(null)
  const stick = useRef(true)
  const landed = useRef(false)
  const [away, setAway] = useState(false)
  const [fresh, setFresh] = useState(0)
  const [railAwake, setRailAwake] = useState(false)
  const [activeRailId, setActiveRailId] = useState<string | null>(null)
  const railTimer = useRef<number | null>(null)
  const [findOpen, setFindOpen] = useState(false)
  const [findQuery, setFindQuery] = useState('')
  const [findIdx, setFindIdx] = useState(0)
  const findInputRef = useRef<HTMLInputElement | null>(null)
  const findImeRef = useRef(createImeGuard())

  const [collapsedTurns, setCollapsedTurns] = useState<Set<string>>(() => new Set())
  const [expandedTurns, setExpandedTurns] = useState<Set<string>>(() => new Set())
  const unreadTracker = useRef<UnreadReplyTrackerState | null>(null)
  if (unreadTracker.current === null) {
    unreadTracker.current = createUnreadReplyTrackerState(nodes, turns, running)
  }
  const prevHeadKeys = useRef<string[]>([])
  const prevGroupCount = useRef(0)
  const prevLastGroupKey = useRef<string | null>(null)
  const prevLoadingHistory = useRef(loadingHistory)
  const lastOlderLoad = useRef(0)
  /** Re-arm guard so a single top hit cannot chain-load multiple older blocks without leaving the top or gesturing up again. */
  const topLoadArmed = useRef(true)
  const touchActive = useRef(false)
  const snapBackFrame = useRef(0)
  const resultRef = useRef(onResult); resultRef.current = onResult
  const stableResult = useCallback((id: string, text: string, on: boolean) => resultRef.current(id, text, on), [])
  const forkRef = useRef(onForkMessage); forkRef.current = onForkMessage
  const hasFork = Boolean(onForkMessage)
  const stableFork = useMemo(() => (hasFork ? (at: number, seq?: number) => forkRef.current?.(at, seq) : undefined), [hasFork])
  const replyRef = useRef(onReplyMessage); replyRef.current = onReplyMessage
  const hasReply = Boolean(onReplyMessage)
  const stableReply = useMemo(() => (hasReply ? (m: { id: string; text: string }) => replyRef.current?.(m) : undefined), [hasReply])
  const openFileRef = useRef(onOpenFile); openFileRef.current = onOpenFile
  const hasOpenFile = Boolean(onOpenFile)
  const stableOpenFile = useMemo(() => (hasOpenFile ? (req: FileOpenRequest) => openFileRef.current?.(req) : undefined), [hasOpenFile])
  const openSubagentRef = useRef(onOpenSubagent); openSubagentRef.current = onOpenSubagent
  const hasOpenSubagent = Boolean(onOpenSubagent)
  const stableOpenSubagent = useMemo(() => (hasOpenSubagent ? (id: string) => openSubagentRef.current?.(id) : undefined), [hasOpenSubagent])
  const openDiffRef = useRef(onOpenDiff); openDiffRef.current = onOpenDiff
  const hasOpenDiff = Boolean(onOpenDiff)
  const stableOpenDiff = useMemo(() => (hasOpenDiff ? (path?: string) => openDiffRef.current?.(path) : undefined), [hasOpenDiff])
  const openTerminalRef = useRef(onOpenTerminal); openTerminalRef.current = onOpenTerminal
  const hasOpenTerminal = Boolean(onOpenTerminal)
  const stableOpenTerminal = useMemo(() => (hasOpenTerminal ? () => openTerminalRef.current?.() : undefined), [hasOpenTerminal])
  const openUrlRef = useRef(onOpenUrl); openUrlRef.current = onOpenUrl
  const hasOpenUrl = Boolean(onOpenUrl)
  const stableOpenUrl = useMemo(() => (hasOpenUrl ? (url: string) => openUrlRef.current?.(url) : undefined), [hasOpenUrl])
  const openWorkSessionRef = useRef(onOpenWorkSession); openWorkSessionRef.current = onOpenWorkSession
  const hasOpenWorkSession = Boolean(onOpenWorkSession)
  const stableOpenWorkSession = useMemo(() => (hasOpenWorkSession ? (sid: string) => openWorkSessionRef.current?.(sid) : undefined), [hasOpenWorkSession])
  const openAcceptanceRef = useRef(onOpenAcceptance); openAcceptanceRef.current = onOpenAcceptance
  const hasOpenAcceptance = Boolean(onOpenAcceptance)
  const stableOpenAcceptance = useMemo(() => (hasOpenAcceptance ? (id?: string) => openAcceptanceRef.current?.(id) : undefined), [hasOpenAcceptance])
  const goRef = useRef(go); goRef.current = go
  const stableGo = useCallback<PageProps['go']>((...args) => goRef.current(...args), [])

  // Reference-stable Block assembly: untouched nodes/proc-groups reuse their exact previous Block object!
  const prevBlockCache = useRef<Map<string, Block>>(new Map())
  const blocks = useMemo(() => {
    const raw: Block[] = []
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i]!
      if (n.k === 'doc') continue
      if (n.k === 'info' && !n.goal) continue
      if (n.k === 'assistant' && isSilentNoReplyText(n.text)) continue
      // Collapse a generic synthetic "Stopped" notice when an immediate reconciliation notice explains the reason
      // (skipping hidden nodes like `doc`, non-goal `info`, or silent `[NO_REPLY]` placeholders in between).
      if (n.k === 'notice' && n.tone === 'stopped') {
        let nextVisible: TNode | undefined
        for (let j = i + 1; j < nodes.length; j++) {
          const cand = nodes[j]!
          if (cand.k === 'doc') continue
          if (cand.k === 'info' && !cand.goal) continue
          if (cand.k === 'assistant' && isSilentNoReplyText(cand.text)) continue
          nextVisible = cand
          break
        }
        if (nextVisible && nextVisible.k === 'notice' && nextVisible.code && SPECIFIC_RECONCILE_NOTICE_CODES.has(nextVisible.code)) continue
      }
      if (isProcessNode(n)) {
        const last = raw[raw.length - 1]
        const lastTurn = last?.k === 'proc' ? turnOfBlock(last) : undefined
        const nTurn = 'turn' in n && typeof n.turn === 'number' ? n.turn : undefined
        if (last?.k === 'proc' && (lastTurn === undefined || nTurn === undefined || lastTurn === nTurn)) {
          last.nodes.push(n)
        } else {
          raw.push({ k: 'proc', nodes: [n], key: 'proc:' + n.id })
        }
      } else {
        raw.push({ k: 'node', n, key: n.k + ':' + n.id })
      }
    }
    const normalized = normalizeDispatchBlocks(raw, turns)
    const prev = prevBlockCache.current
    const nextCache = new Map<string, Block>()
    const stable = normalized.map((b) => {
      const old = prev.get(b.key)
      if (old) {
        if (b.k === 'node' && old.k === 'node' && old.n === b.n) { nextCache.set(b.key, old); return old }
        if (b.k === 'proc' && old.k === 'proc' && sameProcNodes(old.nodes, b.nodes)) { nextCache.set(b.key, old); return old }
      }
      nextCache.set(b.key, b)
      return b
    })
    prevBlockCache.current = nextCache
    return stable
  }, [nodes, turns])

  const tails = useMemo(() => finalAnswerIds(nodes, turns), [nodes, turns])
  const liveTails = useMemo(() => {
    const turnAt: number[] = []
    let current = 0
    for (const n of nodes) {
      if ('turn' in n && typeof (n as { turn?: unknown }).turn === 'number') current = (n as { turn: number }).turn
      turnAt.push(current)
    }
    const blocked = new Set<number>()
    const out = new Map<number, string>()
    for (let i = nodes.length - 1; i >= 0; i--) {
      const n = nodes[i]!, turn = turnAt[i]!
      const meta = turns[turn]
      if (!meta || meta.endedAt !== undefined || meta.monitoring === true) continue
      if (isProcessNode(n)) { blocked.add(turn); continue }
      if (n.k === 'assistant' && n.text.trim() && !isSilentNoReplyText(n.text)) {
        if (!blocked.has(turn) && !out.has(turn)) out.set(turn, n.id)
        blocked.add(turn)
      }
    }
    return out
  }, [nodes, turns])
  const silentTurns = useMemo(() => silentTurnNumbers(nodes, turns), [nodes, turns])
  const turnAcceptances = useMemo(() => collectTurnAcceptances(nodes), [nodes])
  const collectedSilent = useMemo(
    () => collectSilentTurnItems(nodes, turns, silentTurns, turnAcceptances, chiefSession),
    [nodes, turns, silentTurns, turnAcceptances, chiefSession],
  )
  const blockTurnAcceptances = useMemo(() => {
    const map = new Map<Block, TurnAcceptanceAttachment[]>()
    if (chiefSession || turnAcceptances.size === 0) return map
    // For non-bot sessions, attach a finished turn's acceptance pill(s) to its final assistant reply block
    // (falling back to the turn's last block if no trailing assistant reply exists).
    const anchorByTurn = new Map<number, Block>()
    for (const b of blocks) {
      const tNo = turnOfBlock(b)
      if (tNo === undefined || !turnAcceptances.has(tNo)) continue
      const meta = turns[tNo]
      if (meta !== undefined && meta.endedAt === undefined) continue
      if (b.k === 'node' && b.n.k === 'assistant' && tails.get(tNo) === b.n.id) {
        anchorByTurn.set(tNo, b)
      } else if (!anchorByTurn.has(tNo) || (b.k === 'node' && b.n.k === 'assistant')) {
        anchorByTurn.set(tNo, b)
      } else {
        const cur = anchorByTurn.get(tNo)!
        if (!(cur.k === 'node' && cur.n.k === 'assistant' && tails.get(tNo) === cur.n.id)) {
          anchorByTurn.set(tNo, b)
        }
      }
    }
    for (const [tNo, block] of anchorByTurn) {
      const list = turnAcceptances.get(tNo)
      if (list && list.length > 0) map.set(block, list)
    }
    return map
  }, [blocks, chiefSession, turnAcceptances, turns, tails])
  const processTurns = useMemo(() => {
    const set = new Set<number>()
    for (const n of nodes) if (isProcessNode(n) && 'turn' in n) set.add(n.turn)
    return set
  }, [nodes])

  // For any finished turn that produced NO final assistant reply text (and has no explicit trailing notice),
  // attach a crisp closure footer to its last block so the transcript never looks stuck mid-work.
  const turnClosures = useMemo(() => {
    const lastBlockByTurn = new Map<number, Block>()
    const toolCountByTurn = new Map<number, number>()
    const hasNoticeByTurn = new Set<number>()
    let curTurn: number | undefined
    for (const b of blocks) {
      if (b.k === 'proc') {
        const tNo = turnOfBlock(b)
        if (tNo !== undefined) {
          curTurn = tNo
          lastBlockByTurn.set(tNo, b)
          let count = toolCountByTurn.get(tNo) ?? 0
          for (const pn of b.nodes) {
            if (pn.k === 'tool' || pn.k === 'agent') count++
          }
          toolCountByTurn.set(tNo, count)
        }
        continue
      }
      const n = b.n
      if (n.k === 'user' || n.k === 'hub') {
        curTurn = undefined
        continue
      }
      if (n.k === 'notice') {
        if (curTurn !== undefined) hasNoticeByTurn.add(curTurn)
        continue
      }
      const tNo = turnOfBlock(b)
      if (tNo !== undefined) {
        curTurn = tNo
        if (n.k === 'assistant') lastBlockByTurn.set(tNo, b)
      }
    }
    const map = new Map<Block, TurnClosureInfo>()
    for (const [tNo, block] of lastBlockByTurn) {
      const meta = turns[tNo]
      if (!meta || meta.endedAt === undefined) continue
      if (tails.has(tNo) || silentTurns.has(tNo)) continue
      if (hasNoticeByTurn.has(tNo)) continue
      const reason = meta.reason ?? 'done'
      const rawMs = meta.workedMs !== undefined ? meta.workedMs : (meta.endedAt - meta.startedAt)
      const durationSec = rawMs > 0 || meta.endedAt > meta.startedAt
        ? Math.max(1, Math.round(rawMs / 1000))
        : undefined
      map.set(block, {
        reason,
        toolCount: toolCountByTurn.get(tNo) ?? 0,
        ...(durationSec !== undefined ? { durationSec } : {}),
      })
    }
    return map
  }, [blocks, turns, tails, silentTurns])

  const turnsRef = useRef(turns); turnsRef.current = turns
  const chiefRef = useRef(chiefSession); chiefRef.current = chiefSession

  const showPendingBubble = Boolean(pendingSend && (pendingSend.showBubble ?? true))
  const showPendingHeader = Boolean(pendingSend && (pendingSend.showHeader ?? !running))
  const showMessages = blocks.length > 0 || showPendingBubble || showPendingHeader

  const headers = useMemo(() => {
    const map = new Map<Block, number>()
    const seen = new Set<number>()
    for (const b of blocks) {
      if (b.k === 'node' && (b.n.k === 'user' || b.n.k === 'hub')) {
        seen.clear()
        continue
      }
      const list = b.k === 'proc' ? b.nodes : [b.n]
      for (const node of list) {
        if (node.k === 'hub' || !('turn' in node) || seen.has(node.turn)) continue
        const meta = turns[node.turn]
        const isPendingActive = showPendingHeader && pendingTurn !== undefined && node.turn === pendingTurn
        if (meta === undefined || (!meta.endedAt && !running && !isPendingActive)) continue
        seen.add(node.turn)
        map.set(b, node.turn)
        break
      }
    }
    return map
  }, [blocks, turns, running, showPendingHeader, pendingTurn])

  // Key turn fold state by each turn's permanent first block key so toggling mid-turn stays stable across
  // turn completion and later sends (even when optimistic `sendMark.at` clamping releases on older turns).
  const turnAnchors = useMemo(() => {
    const map = new Map<number, string>()
    for (const [b, tNo] of headers) {
      if (!map.has(tNo)) map.set(tNo, b.key)
    }
    return map
  }, [headers])
  const turnAnchorsRef = useRef(turnAnchors); turnAnchorsRef.current = turnAnchors
  const collapsedTurnsRef = useRef(collapsedTurns); collapsedTurnsRef.current = collapsedTurns
  const expandedTurnsRef = useRef(expandedTurns); expandedTurnsRef.current = expandedTurns
  // Bot sessions (`chiefSession`): work process drawers stay collapsed by default BOTH while running and after completion;
  // clicking the drawer header expands/collapses on demand. Work Agents stay expanded by default and collapse on click.
  const isTurnCollapsed = useCallback((turn: number): boolean => {
    const k = turnAnchors.get(turn) ?? String(turns[turn]?.startedAt ?? -turn)
    return chiefSession ? !expandedTurns.has(k) : collapsedTurns.has(k)
  }, [chiefSession, collapsedTurns, expandedTurns, turnAnchors, turns])

  // Super Agent: each turn stays in one bubble (process header + reply together); only turnless assistant rows split on a long pause.
  // Work Agents: omit blocks that collapse to empty seats (and settled whitespace-only assistant shells without header/closure)
  // before virtualization so `@tanstack/react-virtual` never reserves ghost `.cx-vrow` padding or 96px/stale spacer height.
  const renderGroups = useMemo<RenderBlockEntry[][]>(() => {
    if (!chiefSession) {
      const out: RenderBlockEntry[][] = []
      for (const b of blocks) {
        if (!headers.has(b) && !turnClosures.has(b) && !blockTurnAcceptances.has(b)) {
          if (b.k === 'proc') {
            const tNo = turnOfBlock(b)
            if (tNo !== undefined && isTurnCollapsed(tNo)) continue
          } else if (b.n.k === 'assistant') {
            const n = b.n
            const keepAnswer = tails.get(n.turn) === n.id || liveTails.get(n.turn) === n.id
            if (isTurnCollapsed(n.turn) && !keepAnswer) continue
            if (!n.streaming && !n.text.trim() && !n.card && !n.executedOn && !n.stopped) continue
          }
        }
        out.push([b])
      }
      return out
    }
    const out: RenderBlockEntry[][] = []
    const emittedSilentTurns = new Set<number>()
    const appendSilentItem = (item: SilentTurnItem): void => {
      const last = out[out.length - 1]
      if (last && last.length === 1 && last[0]!.k === 'silent_run') {
        last[0]!.items.push(item)
        return
      }
      out.push([{ k: 'silent_run', key: `silent:${item.key}`, items: [item] }])
    }

    for (const b of blocks) {
      if (b.k === 'node' && b.n.k === 'hub') {
        const claimedTurn = collectedSilent.claimedHubIds.get(b.n.id)
        if (claimedTurn !== undefined) {
          const item = collectedSilent.silentItemsByTurn.get(claimedTurn)
          if (item && !emittedSilentTurns.has(claimedTurn)) {
            emittedSilentTurns.add(claimedTurn)
            appendSilentItem(item)
          }
          continue
        }
      }
      const turn = turnOfBlock(b)
      if (turn !== undefined && collectedSilent.foldableSilentTurns.has(turn)) {
        const item = collectedSilent.silentItemsByTurn.get(turn)
        if (item && !emittedSilentTurns.has(turn)) {
          emittedSilentTurns.add(turn)
          appendSilentItem(item)
        }
        continue
      }
      const isStandalone = b.k === 'node' && (b.n.k === 'user' || b.n.k === 'hub' || b.n.k === 'compaction' || b.n.k === 'session')
      const last = out[out.length - 1]
      const lastTurn = last !== undefined ? turnOfBlock(last[0]!) : undefined
      let splitTurnless = false
      if (
        last !== undefined
        && turn !== undefined
        && lastTurn === turn
        && turns[turn] === undefined
        && b.k === 'node' && b.n.k === 'assistant'
        && !last.some((x) => x.k === 'proc')
      ) {
        const prevAt = groupTimeRange(last, turns)?.end
        const curAt = blockTimeRange(b)?.start
        if (prevAt !== undefined && curAt !== undefined && isTimeBreak(prevAt, curAt)) splitTurnless = true
      }
      if (!isStandalone && !splitTurnless && last !== undefined && lastTurn !== undefined && (turn === undefined || lastTurn === turn)) {
        last.push(b)
      } else {
        out.push([b])
      }
    }
    return out
  }, [blocks, chiefSession, collectedSilent, turns, headers, turnClosures, blockTurnAcceptances, isTurnCollapsed, tails, liveTails])

  const pendingHeaderGroupIndex = useMemo(() => {
    if (!showPendingHeader || pendingTurn === undefined) return -1
    for (let gi = 0; gi < renderGroups.length; gi++) {
      if (renderGroups[gi]!.some((b) => b.k !== 'silent_run' && headers.get(b) === pendingTurn)) return gi
    }
    return -1
  }, [showPendingHeader, pendingTurn, renderGroups, headers])

  // Hand off from the non-interactive optimistic `<PendingWorkHeader>` straight to the real interactive,
  // foldable `<TurnHeader>` as soon as the live turn produces its first block (for BOTH Bot and Work Agent
  // sessions). `displayTurns` already clamps `startedAt`/`activeSince` to `sendMark.at`, so the elapsed timer
  // continues seamlessly, mid-turn collapse works immediately, and virtualized scrolling can never teleport
  // `<PendingWorkHeader>` to the bottom of the transcript when the turn's first block scrolls above viewport.
  const turnTakesOverPendingHeader = pendingHeaderGroupIndex >= 0

  const lastBlock = blocks[blocks.length - 1]

  // Super Agent only: a centered clock sits between bubbles when the gap exceeds the threshold (or crosses midnight).
  const { timeBreaks, lastBubbleAt } = useMemo(() => {
    const map = new Map<number, number>()
    if (!chiefSession) return { timeBreaks: map, lastBubbleAt: undefined as number | undefined }
    let prev: number | undefined
    renderGroups.forEach((group, gi) => {
      const range = groupTimeRange(group, turns)
      if (range === undefined) return
      if (prev === undefined || isTimeBreak(prev, range.start)) map.set(gi, range.start)
      prev = range.end
    })
    return { timeBreaks: map, lastBubbleAt: prev }
  }, [renderGroups, chiefSession, turns])
  const pendingBreak = chiefSession && showPendingBubble && pendingSend && validAt(pendingSend.at) !== undefined
    && (lastBubbleAt === undefined || isTimeBreak(lastBubbleAt, pendingSend.at))
    ? pendingSend.at
    : undefined

  // Orca right-edge MessageRail ticks (one per user/chief prompt)
  const railItems = useMemo<RailTurnItem[]>(() => {
    const items: RailTurnItem[] = []
    let turnNum = 0
    for (let gi = 0; gi < renderGroups.length; gi++) {
      const first = renderGroups[gi]![0]!
      if (first.k === 'node' && first.n.k === 'user') {
        turnNum++
        // Peek at the next group to detect turn status
        const nextGroup = renderGroups[gi + 1]
        const nextTurn = nextGroup ? turnOfBlock(nextGroup[0]!) : undefined
        const nextMeta = nextTurn !== undefined ? turns[nextTurn] : undefined
        const status = nextMeta === undefined ? undefined : nextMeta.endedAt === undefined ? 'running' : nextMeta.reason === 'error' ? 'error' : 'done'
        items.push({
          id: first.n.id,
          groupIndex: gi,
          label: first.n.text.trim().slice(0, 120) || '…',
          turnNumber: turnNum,
          status,
        })
      }
    }
    return items
  }, [renderGroups, turns])

  // Orca reader-intent autoscroll
  const progMarks = useMemo(() => createProgrammaticScrollMarks(), [])
  const prevDistRef = useRef(0)

  // Engage Flow-Spacer virtualization only for genuinely long transcripts (160+ groups) and never toggle modes
  // mid-prepend while detached (still allow initial hydration before `landed` engages virtualization).
  const virtualModeRef = useRef(renderGroups.length > 160)
  if (!virtualModeRef.current && renderGroups.length > 160 && (stick.current || !landed.current)) {
    virtualModeRef.current = true
  }
  const useVirtual = virtualModeRef.current && blocks.length > 80
  const virtualizer = useVirtualizer({
    enabled: useVirtual,
    count: useVirtual ? renderGroups.length : 0,
    getScrollElement: () => scroller.current,
    estimateSize: () => 96,
    overscan: 8,
    anchorTo: 'end',
    followOnAppend: false,
    getItemKey: (index) => renderGroups[index]?.[0]?.key ?? index,
  })
  const virtualItems = useVirtual ? virtualizer.getVirtualItems() : []
  const topSpacerPx = useVirtual && virtualItems.length > 0 ? virtualItems[0]!.start : 0
  const bottomSpacerPx = useVirtual && virtualItems.length > 0
    ? Math.max(0, virtualizer.getTotalSize() - virtualItems[virtualItems.length - 1]!.end)
    : 0

  const view = useRef<ScrollAnchor | null>(null)
  const remember = useCallback(() => {
    const sc = scroller.current
    const inn = inner.current
    if (!sc || !inn || stick.current || !activePageRef.current || !hasMeasurableViewport(sc)) { view.current = null; return }
    view.current = findVisibleAnchors(sc, inn)
  }, [])

  const cancelSnapBack = useCallback(() => {
    if (snapBackFrame.current) {
      cancelAnimationFrame(snapBackFrame.current)
      snapBackFrame.current = 0
    }
  }, [])

  const jumpingToBottom = useRef(false)
  const jumpLastScrollTop = useRef(0)
  const jumpDeadline = useRef(0)
  const jumpSettleFrame = useRef(0)
  const restoringRef = useRef(false)
  const restoringOlderRef = useRef(false)
  const olderProgressRef = useRef<{ groupCount: number; minSeq: number } | null>(null)
  const restoreFrameRef = useRef(0)
  const olderAutoLoadsRef = useRef(0)
  const appliedTargetTokenRef = useRef<string | null>(null)
  const justHandledTargetRef = useRef(false)
  const needsVisibilityRepairRef = useRef(false)
  const hasAuthoritativePositionRef = useRef(false)
  const deletedKeyRef = useRef<string | null>(null)
  const lastGoodSnapshotRef = useRef<{ key: string; snap: SavedScrollPosition } | null>(null)
  const [viewportReadyTick, setViewportReadyTick] = useState(0)
  const lastScrollerHeightRef = useRef(0)
  const wasHiddenForResizeRef = useRef(!activePage)
  const scrollMemoryKeyRef = useRef(scrollMemoryKey); scrollMemoryKeyRef.current = scrollMemoryKey
  const scrollTargetRef = useRef(scrollTarget); scrollTargetRef.current = scrollTarget
  const consumeScrollTargetRef = useRef(onConsumeScrollTarget); consumeScrollTargetRef.current = onConsumeScrollTarget
  const loadingRef = useRef(Boolean(loading)); loadingRef.current = Boolean(loading)
  const showMessagesRef = useRef(showMessages); showMessagesRef.current = showMessages
  const renderGroupsRef = useRef(renderGroups); renderGroupsRef.current = renderGroups
  const useVirtualRef = useRef(useVirtual); useVirtualRef.current = useVirtual
  const renderGroupCountRef = useRef(renderGroups.length); renderGroupCountRef.current = renderGroups.length
  const virtualizerRef = useRef(virtualizer); virtualizerRef.current = virtualizer

  const cancelRestoreFrames = useCallback(() => {
    restoringRef.current = false
    if (restoreFrameRef.current) {
      cancelAnimationFrame(restoreFrameRef.current)
      restoreFrameRef.current = 0
    }
  }, [])

  const cancelRestore = useCallback(() => {
    cancelRestoreFrames()
    if (restoringOlderRef.current) {
      restoringOlderRef.current = false
      olderProgressRef.current = null
      landed.current = true
      const pendingTarget = scrollTargetRef.current
      if (pendingTarget && appliedTargetTokenRef.current !== pendingTarget.token) {
        appliedTargetTokenRef.current = pendingTarget.token
        consumeScrollTargetRef.current?.(pendingTarget.token)
      }
    }
  }, [cancelRestoreFrames])

  // Subscribe to scroll-memory deletions so deleting the currently-viewed session/project/bot NEVER
  // resurrects its scroll position during subsequent scroll events or unmount cleanup.
  useEffect(() => subscribeChatScrollDeletion((ev) => {
    const curKey = scrollMemoryKeyRef.current
    if (!curKey || !chatScrollKeyMatchesDeletion(curKey, ev)) return
    deletedKeyRef.current = curKey
    hasAuthoritativePositionRef.current = false
    if (lastGoodSnapshotRef.current?.key === curKey) lastGoodSnapshotRef.current = null
  }), [])

  const captureVisibleSnapshot = useCallback((): SavedScrollPosition | null => {
    const sc = scroller.current
    const inn = inner.current
    if (!sc || !inn || !activePageRef.current || !hasMeasurableViewport(sc) || loadingRef.current || !showMessagesRef.current) {
      return null
    }
    const geo = geometryOf(sc)
    const dist = distanceFromBottom(geo)
    const atBottom = stick.current || dist <= CHAT_FOLLOW_REARM_PX
    const maxScroll = Math.max(0, geo.scrollHeight - geo.clientHeight)
    const scrollRatio = maxScroll > 0 ? Math.min(1, Math.max(0, geo.scrollTop / maxScroll)) : 1
    let anchors: SavedScrollAnchor[] = []
    if (!atBottom) {
      const visible = findVisibleAnchors(sc, inn)
      if (visible) {
        const groups = renderGroupsRef.current
        const curTurns = turnsRef.current
        anchors = visible.items
          .filter((it): it is AnchorItem & { key: string } => Boolean(it.key))
          .slice(0, MAX_SCROLL_ANCHORS)
          .map((it) => {
            const seq = it.groupIndex !== null ? extractGroupPrimarySeq(groups[it.groupIndex], curTurns) : undefined
            return {
              key: it.key,
              offsetY: Math.round(it.y * 10) / 10,
              ...(seq !== undefined ? { seq } : {}),
              ...(it.groupIndex !== null ? { groupIndex: it.groupIndex } : {}),
            }
          })
      }
    }
    return {
      v: 1,
      atBottom,
      scrollTop: Math.round(geo.scrollTop * 10) / 10,
      scrollRatio: Math.round(scrollRatio * 10_000) / 10_000,
      anchors,
      updatedAt: Date.now(),
    }
  }, [])

  const persistCurrentPosition = useCallback((flush = false): void => {
    const key = scrollMemoryKeyRef.current
    if (!key || key === deletedKeyRef.current || !landed.current || restoringRef.current || restoringOlderRef.current) return
    const snap = captureVisibleSnapshot()
    if (!snap) return
    hasAuthoritativePositionRef.current = true
    lastGoodSnapshotRef.current = { key, snap }
    saveChatScrollPosition(key, snap, flush ? { flush: true } : undefined)
  }, [captureVisibleSnapshot])

  const cancelJumpToBottom = useCallback(() => {
    jumpingToBottom.current = false
    if (jumpSettleFrame.current) {
      cancelAnimationFrame(jumpSettleFrame.current)
      jumpSettleFrame.current = 0
    }
  }, [])

  const prepareSilentExpand = useCallback(() => {
    cancelSnapBack()
    cancelJumpToBottom()
    cancelRestore()
    stick.current = false
    hasAuthoritativePositionRef.current = true
    remember()
  }, [cancelJumpToBottom, cancelRestore, cancelSnapBack, remember])

  const toggleTurn = useCallback((turn: number): void => {
    const curTurns = turnsRef.current
    const k = turnAnchorsRef.current.get(turn) ?? String(curTurns[turn]?.startedAt ?? -turn)
    const willExpand = chiefRef.current
      ? !expandedTurnsRef.current.has(k)
      : collapsedTurnsRef.current.has(k)
    cancelSnapBack()
    cancelJumpToBottom()
    cancelRestore()
    // Expanding a collapsed turn inserts process rows below the clicked TurnHeader; detach auto-stick
    // first so ResizeObserver does not immediately yank the viewport back to scrollHeight past them.
    if (willExpand) stick.current = false
    remember()
    if (chiefRef.current) {
      setExpandedTurns((prev) => { const next = new Set(prev); next.has(k) ? next.delete(k) : next.add(k); return next })
    } else {
      setCollapsedTurns((prev) => { const next = new Set(prev); next.has(k) ? next.delete(k) : next.add(k); return next })
    }
  }, [cancelJumpToBottom, cancelRestore, cancelSnapBack, remember])

  const toBottom = useCallback((smooth = false) => {
    cancelSnapBack()
    cancelJumpToBottom()
    cancelRestore()
    const el = scroller.current
    if (!el) return
    const geo = geometryOf(el)
    const dist = distanceFromBottom(geo)
    const reducedMotion = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    const isVirtual = useVirtualRef.current
    const groupCount = renderGroupCountRef.current
    // In virtualized mode, smooth-scrolling across unmeasured rows causes scrollHeight drift as bottom rows mount;
    // jump straight to the last index and run a brief rAF settle pass so newly measured tail rows land cleanly at dist=0.
    const wantSmooth = smooth && !reducedMotion && (!isVirtual || dist <= el.clientHeight * 1.5)

    landed.current = true
    stick.current = true
    hasAuthoritativePositionRef.current = true
    view.current = null
    prevDistRef.current = 0
    topLoadArmed.current = true
    setAway(false)
    setFresh(0)

    const key = scrollMemoryKeyRef.current
    const canMeasure = activePageRef.current && hasMeasurableViewport(el)
    if (key && key !== deletedKeyRef.current && canMeasure && !loadingRef.current) {
      const bottomSnap: SavedScrollPosition = {
        v: 1,
        atBottom: true,
        scrollTop: Math.max(0, el.scrollHeight - el.clientHeight),
        scrollRatio: 1,
        anchors: [],
        updatedAt: Date.now(),
      }
      lastGoodSnapshotRef.current = { key, snap: bottomSnap }
      saveChatScrollPosition(key, bottomSnap, { flush: true })
    }

    // Never write DOM `scrollTop` or spin a settle rAF loop on a hidden keep-alive / collapsed viewport:
    // `stick.current = true` ensures the visibility repair effect pins cleanly to the tail upon return.
    if (!canMeasure) return

    if (wantSmooth) {
      const target = Math.max(0, el.scrollHeight - el.clientHeight)
      jumpingToBottom.current = true
      jumpLastScrollTop.current = el.scrollTop
      jumpDeadline.current = Date.now() + 900
      progMarks.mark(target)
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
      let framesLeft = 60
      const settleSmooth = () => {
        jumpSettleFrame.current = 0
        const s = scroller.current
        if (!s || !stick.current || !jumpingToBottom.current) return
        const d = distanceFromBottom(geometryOf(s))
        if (d <= 4) {
          jumpingToBottom.current = false
          return
        }
        framesLeft--
        if (framesLeft <= 0 || Date.now() >= jumpDeadline.current) {
          jumpingToBottom.current = false
          const finalTarget = Math.max(0, s.scrollHeight - s.clientHeight)
          progMarks.mark(finalTarget)
          s.scrollTop = s.scrollHeight
          return
        }
        jumpSettleFrame.current = requestAnimationFrame(settleSmooth)
      }
      jumpSettleFrame.current = requestAnimationFrame(settleSmooth)
      return
    }

    jumpingToBottom.current = true
    jumpLastScrollTop.current = el.scrollTop
    jumpDeadline.current = Date.now() + 600
    if (isVirtual && groupCount > 0) {
      try {
        virtualizerRef.current.scrollToIndex(groupCount - 1, { align: 'end', behavior: 'auto' })
      } catch {
        // Fallback to native scrollTop below if virtualizer hasn't measured yet
      }
    }
    const target = Math.max(0, el.scrollHeight - el.clientHeight)
    progMarks.mark(target)
    el.scrollTop = el.scrollHeight
    jumpLastScrollTop.current = el.scrollTop

    let framesLeft = isVirtual ? 20 : 6
    let stableAtBottom = 0
    const settleInstant = () => {
      jumpSettleFrame.current = 0
      const s = scroller.current
      if (!s || !stick.current || !jumpingToBottom.current) return
      const d = distanceFromBottom(geometryOf(s))
      if (d > 2) {
        stableAtBottom = 0
        const nextTarget = Math.max(0, s.scrollHeight - s.clientHeight)
        progMarks.mark(nextTarget)
        s.scrollTop = s.scrollHeight
        jumpLastScrollTop.current = s.scrollTop
      } else {
        stableAtBottom++
        if (stableAtBottom >= 2) {
          jumpingToBottom.current = false
          return
        }
      }
      framesLeft--
      if (framesLeft > 0 && Date.now() < jumpDeadline.current) {
        jumpSettleFrame.current = requestAnimationFrame(settleInstant)
      } else {
        jumpingToBottom.current = false
      }
    }
    jumpSettleFrame.current = requestAnimationFrame(settleInstant)
  }, [cancelJumpToBottom, cancelRestore, cancelSnapBack, progMarks])

  const finishRestore = useCallback((persistResult: boolean) => {
    restoringRef.current = false
    restoreFrameRef.current = 0
    const sc = scroller.current
    if (!sc || !activePageRef.current || !hasMeasurableViewport(sc)) return
    remember()
    const geo = geometryOf(sc)
    prevDistRef.current = distanceFromBottom(geo)
    setAway(shouldShowJumpToLatest(stick.current, geo))
    topLoadArmed.current = sc.scrollTop > 48
    if (persistResult) {
      hasAuthoritativePositionRef.current = true
      persistCurrentPosition(false)
    }
  }, [persistCurrentPosition, remember])

  /** Restore a saved anchor/offset (or center an explicit jump target) across both non-virtual and virtualized transcripts. */
  const applyAnchorOrOffsetRestore = useCallback((
    plan:
      | { kind: 'anchor'; groupIndex: number; key: string; offsetY: number; center?: boolean }
      | { kind: 'offset'; scrollTop: number; scrollRatio: number },
    opts?: { persistOnFinish?: boolean; fallback?: { scrollTop: number; scrollRatio: number } },
  ) => {
    const sc = scroller.current
    const inn = inner.current
    if (!sc || !inn || !activePageRef.current || !hasMeasurableViewport(sc)) return
    cancelSnapBack()
    cancelJumpToBottom()
    cancelRestoreFrames()
    restoringOlderRef.current = false
    olderProgressRef.current = null
    landed.current = true
    stick.current = false
    restoringRef.current = true
    view.current = null
    const persistOnFinish = opts?.persistOnFinish ?? false
    const isVirtual = useVirtualRef.current

    if (plan.kind === 'offset') {
      const applyOffset = (): boolean => {
        const s = scroller.current
        if (!s || !activePageRef.current || !hasMeasurableViewport(s)) return false
        const maxScroll = Math.max(0, s.scrollHeight - s.clientHeight)
        const targetTop = computeFallbackScrollTop(plan.scrollTop, plan.scrollRatio, maxScroll)
        const moved = Math.abs(targetTop - s.scrollTop) > 0.5
        if (moved) {
          progMarks.mark(targetTop)
          s.scrollTop = targetTop
        }
        return moved
      }
      applyOffset()
      let framesLeft = isVirtual ? 12 : 4
      let stableFrames = 0
      const settleOffset = () => {
        restoreFrameRef.current = 0
        if (!restoringRef.current) return
        const s = scroller.current
        if (!s || !activePageRef.current || !hasMeasurableViewport(s)) { restoringRef.current = false; return }
        const moved = applyOffset()
        if (!moved) {
          stableFrames++
          if (stableFrames >= 2) { finishRestore(persistOnFinish); return }
        } else {
          stableFrames = 0
        }
        framesLeft--
        if (framesLeft > 0) restoreFrameRef.current = requestAnimationFrame(settleOffset)
        else finishRestore(persistOnFinish)
      }
      restoreFrameRef.current = requestAnimationFrame(settleOffset)
      return
    }

    const alignDom = (): { found: boolean; moved: boolean } => {
      const s = scroller.current
      const container = inner.current
      if (!s || !container || !activePageRef.current || !hasMeasurableViewport(s)) return { found: false, moved: false }
      const el = findDirectAnchorByKey(container, plan.key)
        ?? container.querySelector(`[data-orca-gidx="${plan.groupIndex}"]`)
      if (!el) return { found: false, moved: false }
      const elRect = el.getBoundingClientRect()
      if (elRect.height <= 0) return { found: false, moved: false }
      const scRect = s.getBoundingClientRect()
      const targetOffsetY = plan.center
        ? Math.max(16, (s.clientHeight - elRect.height) / 2)
        : clampRestoredAnchorOffsetY(plan.offsetY, elRect.height, s.clientHeight)
      const delta = (elRect.top - scRect.top) - targetOffsetY
      if (Math.abs(delta) <= 0.5) return { found: true, moved: false }
      const maxScroll = Math.max(0, s.scrollHeight - s.clientHeight)
      const prevTop = s.scrollTop
      const nextTop = Math.max(0, Math.min(maxScroll, prevTop + delta))
      progMarks.mark(nextTop)
      s.scrollTop = nextTop
      return { found: true, moved: Math.abs(s.scrollTop - prevTop) > 0.5 }
    }

    let everFound = false
    if (isVirtual) {
      const firstHit = alignDom()
      if (firstHit.found) {
        everFound = true
      } else {
        try {
          virtualizerRef.current.scrollToIndex(plan.groupIndex, { align: plan.center ? 'center' : 'start', behavior: 'auto' })
        } catch {
          // Virtualizer not measured yet; settle loop retries on the next frame
        }
        progMarks.mark(sc.scrollTop)
      }
    } else {
      const firstHit = alignDom()
      if (firstHit.found) everFound = true
    }

    let framesLeft = isVirtual ? 28 : 12
    let stableFrames = 0
    let nudgesLeft = isVirtual ? 3 : 0
    const deadline = Date.now() + (isVirtual ? 900 : 450)
    const settleAnchor = () => {
      restoreFrameRef.current = 0
      if (!restoringRef.current) return
      const s = scroller.current
      if (!s || !activePageRef.current || !hasMeasurableViewport(s)) { restoringRef.current = false; return }
      const res = alignDom()
      if (!res.found) {
        stableFrames = 0
        if (useVirtualRef.current && nudgesLeft > 0) {
          nudgesLeft--
          try {
            virtualizerRef.current.scrollToIndex(plan.groupIndex, { align: plan.center ? 'center' : 'start', behavior: 'auto' })
          } catch { /* retry next frame */ }
          progMarks.mark(s.scrollTop)
        }
      } else {
        everFound = true
        if (!res.moved) {
          stableFrames++
          if (stableFrames >= 3) {
            finishRestore(persistOnFinish)
            return
          }
        } else {
          stableFrames = 0
        }
      }
      framesLeft--
      if (framesLeft > 0 && Date.now() < deadline) {
        restoreFrameRef.current = requestAnimationFrame(settleAnchor)
      } else {
        if (!everFound && opts?.fallback) {
          const maxScroll = Math.max(0, s.scrollHeight - s.clientHeight)
          const fbTop = computeFallbackScrollTop(opts.fallback.scrollTop, opts.fallback.scrollRatio, maxScroll)
          if (Math.abs(fbTop - s.scrollTop) > 0.5) {
            progMarks.mark(fbTop)
            s.scrollTop = fbTop
          }
        }
        // Never overwrite a valid saved anchor with an unaligned position if the target never mounted.
        finishRestore(everFound && persistOnFinish)
      }
    }
    restoreFrameRef.current = requestAnimationFrame(settleAnchor)
  }, [cancelJumpToBottom, cancelRestoreFrames, cancelSnapBack, finishRestore, progMarks])

  const loadOlderNow = useCallback(() => {
    lastOlderLoad.current = Date.now()
    topLoadArmed.current = false
    remember()
    onLoadOlder?.()
  }, [onLoadOlder, remember])

  const interruptRestoreByUser = useCallback(() => {
    if (!restoringRef.current && !restoringOlderRef.current) return
    cancelRestore()
    hasAuthoritativePositionRef.current = true
    remember()
    const el = scroller.current
    if (el && activePageRef.current && hasMeasurableViewport(el)) {
      const geo = geometryOf(el)
      prevDistRef.current = distanceFromBottom(geo)
      setAway(shouldShowJumpToLatest(stick.current, geo))
    }
  }, [cancelRestore, remember])

  const onPointerDown = useCallback(() => {
    interruptRestoreByUser()
  }, [interruptRestoreByUser])

  const onWheel = useCallback((e: ReactWheelEvent<HTMLDivElement>) => {
    cancelSnapBack()
    interruptRestoreByUser()
    const el = scroller.current
    if (!el) return
    if (e.deltaY < 0) cancelJumpToBottom()
    if (stick.current && readerGestureLeavesEnd({ kind: 'wheel', deltaY: e.deltaY, zoom: e.ctrlKey }, geometryOf(el))) {
      cancelJumpToBottom()
      stick.current = false
      setAway(true)
    }
    if (e.deltaY < 0 && !loadingHistory && Date.now() - lastOlderLoad.current > 600) {
      topLoadArmed.current = true
      if (el.scrollHeight <= el.clientHeight + 4 && hasMoreHistory && onLoadOlder !== undefined) {
        stick.current = false
        loadOlderNow()
      }
    }
  }, [cancelJumpToBottom, cancelSnapBack, hasMoreHistory, interruptRestoreByUser, loadingHistory, loadOlderNow, onLoadOlder])

  const touchStartY = useRef<number | null>(null)
  const onTouchStart = useCallback((e: ReactTouchEvent<HTMLDivElement>) => {
    touchActive.current = true
    touchStartY.current = e.touches[0]?.clientY ?? null
    cancelJumpToBottom()
    interruptRestoreByUser()
    const el = scroller.current
    if (!el) return
    if (stick.current && readerGestureLeavesEnd({ kind: 'touch-drag' }, geometryOf(el))) {
      stick.current = false
      setAway(true)
    }
    if (!loadingHistory && Date.now() - lastOlderLoad.current > 600) {
      topLoadArmed.current = true
    }
  }, [cancelJumpToBottom, interruptRestoreByUser, loadingHistory])

  const onTouchMove = useCallback((e: ReactTouchEvent<HTMLDivElement>) => {
    const startY = touchStartY.current
    const curY = e.touches[0]?.clientY
    if (startY === null || curY === undefined) return
    const deltaY = curY - startY
    const el = scroller.current
    if (!el) return
    if (stick.current && readerGestureLeavesEnd({ kind: 'touch-drag', deltaY }, geometryOf(el))) {
      cancelJumpToBottom()
      stick.current = false
      setAway(true)
    }
  }, [cancelJumpToBottom])

  const onTouchEnd = useCallback(() => {
    touchActive.current = false
    touchStartY.current = null
  }, [])

  const onKeyDown = useCallback((e: ReactKeyboardEvent<HTMLDivElement>) => {
    const isScrollKey = !e.metaKey && !e.ctrlKey && !e.altKey && (
      e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'PageUp' || e.key === 'PageDown'
      || e.key === 'Home' || e.key === 'End' || e.key === ' '
    )
    if (isScrollKey) {
      cancelSnapBack()
      interruptRestoreByUser()
    }
    const el = scroller.current
    if (!el) return
    if (stick.current && readerGestureLeavesEnd({ kind: 'key', key: e.key, shift: e.shiftKey }, geometryOf(el))) {
      cancelJumpToBottom()
      stick.current = false
      setAway(true)
    }
    if ((e.key === 'ArrowUp' || e.key === 'PageUp' || e.key === 'Home') && !loadingHistory && Date.now() - lastOlderLoad.current > 600) {
      cancelJumpToBottom()
      topLoadArmed.current = true
      if (el.scrollHeight <= el.clientHeight + 4 && hasMoreHistory && onLoadOlder !== undefined) {
        stick.current = false
        loadOlderNow()
      }
    }
  }, [cancelJumpToBottom, cancelSnapBack, hasMoreHistory, interruptRestoreByUser, loadingHistory, loadOlderNow, onLoadOlder])

  const railItemsRef = useRef(railItems); railItemsRef.current = railItems

  const onScroll = useCallback(() => {
    const el = scroller.current
    if (!el || !activePageRef.current || !hasMeasurableViewport(el)) return
    const isRestoring = restoringRef.current || restoringOlderRef.current
    const geo = geometryOf(el)
    const dist = distanceFromBottom(geo)
    const programmatic = progMarks.consume(geo.scrollTop)
    if (stick.current) {
      if (jumpingToBottom.current) {
        // Explicit upward drag (e.g. native scrollbar thumb) away from bottom cancels the jump immediately.
        if (!programmatic && dist > 80 && geo.scrollTop < jumpLastScrollTop.current - 16) {
          cancelJumpToBottom()
          stick.current = false
        } else {
          jumpLastScrollTop.current = Math.max(jumpLastScrollTop.current, geo.scrollTop)
          if (dist <= 4 && !jumpSettleFrame.current) {
            jumpingToBottom.current = false
          }
        }
      } else if (!programmatic && (dist > 80 || (geo.scrollTop <= 32 && dist > CHAT_FOLLOW_REARM_PX && geo.scrollHeight > geo.clientHeight))) {
        stick.current = false
      }
    } else {
      const rearmed = nextFollowingEnd({
        following: false,
        programmatic,
        geometry: geo,
        previousDistanceFromEnd: prevDistRef.current,
        settling: loadingHistory || isRestoring,
      })
      if (rearmed) stick.current = true
    }
    prevDistRef.current = dist
    const showJump = shouldShowJumpToLatest(stick.current, geo)
    setAway(showJump)
    if (stick.current || !showJump) setFresh(0)
    if (!loadingHistory && !isRestoring && el.scrollTop > 48) topLoadArmed.current = true
    remember()
    if (landed.current && !isRestoring) {
      persistCurrentPosition(false)
    }

    // Wake right-edge rail briefly on reader scroll (desktop >= 2 turns)
    if (railItemsRef.current.length >= 2) {
      setRailAwake(true)
      if (railTimer.current !== null) window.clearTimeout(railTimer.current)
      railTimer.current = window.setTimeout(() => { railTimer.current = null; setRailAwake(false) }, 1400)
      const anchorEl = view.current?.items[0]?.el
      const gIdxAttr = anchorEl?.getAttribute('data-orca-gidx')
      if (gIdxAttr !== null && gIdxAttr !== undefined) {
        const gIdx = Number(gIdxAttr)
        let active: string | null = railItemsRef.current[0]?.id ?? null
        for (const item of railItemsRef.current) {
          if (item.groupIndex <= gIdx) active = item.id
          else break
        }
        setActiveRailId(active)
      }
    }

    if (!programmatic && !isRestoring && topLoadArmed.current && el.scrollTop <= 32 && !stick.current && hasMoreHistory && !loadingHistory && onLoadOlder !== undefined
      && Date.now() - lastOlderLoad.current > 600) {
      loadOlderNow()
    }
  }, [cancelJumpToBottom, hasMoreHistory, loadingHistory, loadOlderNow, onLoadOlder, persistCurrentPosition, progMarks, remember])

  // Flush final reading position when `scrollMemoryKey` changes on the same mounted instance.
  // CRITICAL: React has ALREADY committed the new session's DOM and updated render refs before this
  // effect runs, so we MUST ONLY flush `lastGoodSnapshotRef` verified to belong to `prevKey` (NEVER
  // read the new session's DOM via `captureVisibleSnapshot()`!), and reset ALL per-session state cleanly.
  const prevScrollMemoryKeyRef = useRef(scrollMemoryKey)
  useLayoutEffect(() => {
    const prevKey = prevScrollMemoryKeyRef.current
    if (prevKey === scrollMemoryKey) return
    prevScrollMemoryKeyRef.current = scrollMemoryKey
    if (
      prevKey
      && prevKey !== deletedKeyRef.current
      && landed.current
      && !restoringRef.current
      && !restoringOlderRef.current
      && hasAuthoritativePositionRef.current
      && lastGoodSnapshotRef.current?.key === prevKey
    ) {
      saveChatScrollPosition(prevKey, lastGoodSnapshotRef.current.snap, { flush: true })
    }
    cancelSnapBack()
    cancelJumpToBottom()
    cancelRestoreFrames()
    restoringOlderRef.current = false
    olderProgressRef.current = null
    landed.current = false
    hasAuthoritativePositionRef.current = false
    deletedKeyRef.current = null
    olderAutoLoadsRef.current = 0
    appliedTargetTokenRef.current = null
    justHandledTargetRef.current = false
    needsVisibilityRepairRef.current = false
    lastGoodSnapshotRef.current = null
    stick.current = true
    view.current = null
    prevDistRef.current = 0
    lastOlderLoad.current = 0
    topLoadArmed.current = true
    prevHeadKeys.current = []
    prevGroupCount.current = 0
    prevLastGroupKey.current = null
    prevLoadingHistory.current = false
    virtualModeRef.current = renderGroupsRef.current.length > 160
    unreadTracker.current = createUnreadReplyTrackerState([], {}, false)
    progMarks.clear()
    setAway(false)
    setFresh(0)
  }, [scrollMemoryKey, cancelJumpToBottom, cancelRestoreFrames, cancelSnapBack, progMarks])

  // Unmount flush runs in `useLayoutEffect` cleanup (while `scroller.current` is still live & measurable in DOM)
  // and is guarded by `deletedKeyRef` + `hasAuthoritativePositionRef` + key-tagged `lastGoodSnapshotRef`.
  useLayoutEffect(() => () => {
    const key = scrollMemoryKeyRef.current
    const canFlush = Boolean(key && landed.current && !restoringRef.current)
      && !restoringOlderRef.current
      && key !== deletedKeyRef.current
      && hasAuthoritativePositionRef.current
    const lastGood = lastGoodSnapshotRef.current
    const cachedSnap = canFlush && lastGood !== null && lastGood.key === key ? lastGood.snap : null
    const finalSnap = canFlush ? (captureVisibleSnapshot() ?? cachedSnap) : null
    if (railTimer.current !== null) window.clearTimeout(railTimer.current)
    cancelSnapBack()
    cancelJumpToBottom()
    cancelRestoreFrames()
    restoringOlderRef.current = false
    olderProgressRef.current = null
    if (key && finalSnap) {
      saveChatScrollPosition(key, finalSnap, { flush: true })
    }
  }, [cancelJumpToBottom, cancelRestoreFrames, cancelSnapBack, captureVisibleSnapshot])

  const onSelectRail = useCallback((item: RailTurnItem) => {
    cancelSnapBack()
    cancelJumpToBottom()
    cancelRestore()
    const sc = scroller.current
    if (!sc) return
    stick.current = false
    hasAuthoritativePositionRef.current = true
    setActiveRailId(item.id)
    if (useVirtual) {
      virtualizer.scrollToIndex(item.groupIndex, { align: 'start', behavior: 'smooth' })
      return
    }
    const target = sc.querySelector(`[data-orca-gidx="${item.groupIndex}"]`)
    if (target) target.scrollIntoView({ block: 'start', behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
  }, [cancelJumpToBottom, cancelRestore, cancelSnapBack, useVirtual, virtualizer])

  // Initial landing / scroll-memory restoration / explicit external jump target.
  // Waits until messages are actually rendered into a visible measurable viewport so async cold loads or
  // hidden keep-alive tabs never falsely land at 0 or overwrite a saved historical position.
  useLayoutEffect(() => {
    if (!scrollTarget) appliedTargetTokenRef.current = null
    const sc = scroller.current
    if (loading || !showMessages || !activePage || !hasMeasurableViewport(sc)) return

    const minSeqOf = (descs: readonly ScrollGroupDescriptor[]): number => {
      let min = Number.POSITIVE_INFINITY
      for (let i = 0; i < descs.length; i++) {
        for (const s of descs[i]!.seqs) if (s < min) min = s
      }
      return min
    }

    const tryAutoLoadOlder = (descs: readonly ScrollGroupDescriptor[]): boolean => {
      if (loadingHistory) {
        restoringOlderRef.current = true
        stick.current = false
        return true
      }
      const curMinSeq = minSeqOf(descs)
      const prevProg = olderProgressRef.current
      // Stop immediately if a previous auto-load completed with zero progress (e.g. network error or empty batch).
      if (prevProg !== null && renderGroups.length <= prevProg.groupCount && curMinSeq >= prevProg.minSeq) {
        restoringOlderRef.current = false
        olderProgressRef.current = null
        return false
      }
      if (hasMoreHistory && onLoadOlder && olderAutoLoadsRef.current < MAX_AUTO_RESTORE_OLDER_LOADS) {
        restoringOlderRef.current = true
        stick.current = false
        olderAutoLoadsRef.current++
        olderProgressRef.current = { groupCount: renderGroups.length, minSeq: curMinSeq }
        loadOlderNow()
        return true
      }
      restoringOlderRef.current = false
      olderProgressRef.current = null
      return false
    }

    // 1) Explicit external target (`?msg=`, `?anchor=`, `?seq=`, `?find=`, `?bottom=1`) overrides saved scroll memory.
    if (scrollTarget && appliedTargetTokenRef.current !== scrollTarget.token) {
      if (scrollTarget.toBottom) {
        appliedTargetTokenRef.current = scrollTarget.token
        justHandledTargetRef.current = true
        restoringOlderRef.current = false
        olderProgressRef.current = null
        landed.current = true
        toBottom()
        consumeScrollTargetRef.current?.(scrollTarget.token)
        return
      }
      if (scrollTarget.findQuery) {
        appliedTargetTokenRef.current = scrollTarget.token
        justHandledTargetRef.current = true
        restoringOlderRef.current = false
        olderProgressRef.current = null
        landed.current = true
        stick.current = false
        hasAuthoritativePositionRef.current = true
        cancelRestoreFrames()
        setFindOpen(true)
        setFindQuery(scrollTarget.findQuery)
        setFindIdx(0)
        remember()
        const geo = geometryOf(sc)
        prevDistRef.current = distanceFromBottom(geo)
        setAway(shouldShowJumpToLatest(false, geo))
        consumeScrollTargetRef.current?.(scrollTarget.token)
        return
      }
      if (scrollTarget.anchorKey || scrollTarget.seq !== undefined) {
        const descriptors = buildScrollGroupDescriptors(renderGroups, turns)
        const resolved = resolveExplicitScrollTarget(scrollTarget, descriptors)
        if (resolved.kind === 'match') {
          appliedTargetTokenRef.current = scrollTarget.token
          justHandledTargetRef.current = true
          applyAnchorOrOffsetRestore(
            { kind: 'anchor', groupIndex: resolved.groupIndex, key: resolved.key, offsetY: 0, center: true },
            { persistOnFinish: true },
          )
          consumeScrollTargetRef.current?.(scrollTarget.token)
          return
        }
        if (resolved.kind === 'need_older' && tryAutoLoadOlder(descriptors)) {
          return
        }
        appliedTargetTokenRef.current = scrollTarget.token
        justHandledTargetRef.current = true
        restoringOlderRef.current = false
        olderProgressRef.current = null
        if (!landed.current) {
          landed.current = true
          toBottom()
        }
        consumeScrollTargetRef.current?.(scrollTarget.token)
        return
      }
    }

    if (landed.current) return
    if (nodes.length === 0 && !pendingSend) return

    // 2) Explicit optimistic send (draft handover) always starts at the bottom.
    if (pendingSend) {
      restoringOlderRef.current = false
      olderProgressRef.current = null
      landed.current = true
      toBottom()
      return
    }

    // 3) Per-session scroll memory restoration (distinguishes `atBottom` vs historical reading anchor).
    const saved = scrollMemoryKey ? loadChatScrollPosition(scrollMemoryKey) : null
    if (!saved || saved.atBottom) {
      restoringOlderRef.current = false
      olderProgressRef.current = null
      landed.current = true
      toBottom()
      return
    }

    const descriptors = buildScrollGroupDescriptors(renderGroups, turns)
    const plan = resolveSavedScrollTarget(saved, descriptors)
    if (plan.kind === 'bottom') {
      restoringOlderRef.current = false
      olderProgressRef.current = null
      landed.current = true
      toBottom()
      return
    }
    if (plan.kind === 'need_older') {
      if (tryAutoLoadOlder(descriptors)) return
      applyAnchorOrOffsetRestore(
        { kind: 'offset', scrollTop: plan.fallbackScrollTop, scrollRatio: plan.fallbackScrollRatio },
        { persistOnFinish: false },
      )
      return
    }
    applyAnchorOrOffsetRestore(plan, {
      persistOnFinish: true,
      fallback: { scrollTop: saved.scrollTop, scrollRatio: saved.scrollRatio },
    })
  }, [
    activePage,
    applyAnchorOrOffsetRestore,
    cancelRestoreFrames,
    hasMoreHistory,
    loading,
    loadingHistory,
    loadOlderNow,
    nodes.length,
    onLoadOlder,
    pendingSend,
    remember,
    renderGroups,
    scrollMemoryKey,
    scrollTarget,
    showMessages,
    toBottom,
    turns,
    viewportReadyTick,
  ])

  // Keep-alive tab / fullscreen-inspector visibility switches (Chat → Inbox/Docs/Fullscreen Inspector → Chat):
  // Flush last valid visible snapshot on hide (never read from `content-visibility: hidden` / `display: none` DOM),
  // and on return either re-pin to newest bottom (`stick === true`) or repair scroll if the browser reset `scrollTop`.
  const prevActivePageRef = useRef(activePage)
  useLayoutEffect(() => {
    const wasActive = prevActivePageRef.current
    prevActivePageRef.current = activePage
    if (!activePage) {
      justHandledTargetRef.current = false
      if (wasActive) {
        wasHiddenForResizeRef.current = true
        needsVisibilityRepairRef.current = false
        cancelRestoreFrames()
        const key = scrollMemoryKeyRef.current
        if (
          key
          && key !== deletedKeyRef.current
          && landed.current
          && hasAuthoritativePositionRef.current
          && lastGoodSnapshotRef.current?.key === key
        ) {
          saveChatScrollPosition(key, lastGoodSnapshotRef.current.snap, { flush: true })
        }
      }
      return
    }
    const handledTargetThisCommit = justHandledTargetRef.current
    justHandledTargetRef.current = false
    if (wasActive && !needsVisibilityRepairRef.current) return
    if (handledTargetThisCommit) {
      needsVisibilityRepairRef.current = false
      return
    }
    if (!landed.current || restoringRef.current || restoringOlderRef.current) return
    const sc = scroller.current
    const inn = inner.current
    if (!sc || !inn || !showMessages || !hasMeasurableViewport(sc)) {
      needsVisibilityRepairRef.current = true
      return
    }
    needsVisibilityRepairRef.current = false
    wasHiddenForResizeRef.current = false
    lastScrollerHeightRef.current = sc.clientHeight
    if (stick.current) {
      toBottom()
      return
    }
    const cachedForKey = scrollMemoryKey && lastGoodSnapshotRef.current?.key === scrollMemoryKey
      ? lastGoodSnapshotRef.current.snap
      : null
    const saved = cachedForKey ?? (scrollMemoryKey ? loadChatScrollPosition(scrollMemoryKey) : null)
    if (!saved || saved.atBottom) return
    const firstAnchor = saved.anchors[0]
    if (firstAnchor) {
      const el = findDirectAnchorByKey(inn, firstAnchor.key)
      if (el && el.getBoundingClientRect().height > 0) {
        const curY = el.getBoundingClientRect().top - sc.getBoundingClientRect().top
        const expectedY = clampRestoredAnchorOffsetY(firstAnchor.offsetY, el.getBoundingClientRect().height, sc.clientHeight)
        if (Math.abs(curY - expectedY) <= 2) {
          remember()
          const geo = geometryOf(sc)
          prevDistRef.current = distanceFromBottom(geo)
          setAway(shouldShowJumpToLatest(stick.current, geo))
          return
        }
      }
    } else if (Math.abs(sc.scrollTop - saved.scrollTop) <= 2) {
      remember()
      const geo = geometryOf(sc)
      prevDistRef.current = distanceFromBottom(geo)
      setAway(shouldShowJumpToLatest(stick.current, geo))
      return
    }
    const descriptors = buildScrollGroupDescriptors(renderGroups, turns)
    const plan = resolveSavedScrollTarget(saved, descriptors)
    if (plan.kind === 'anchor' || plan.kind === 'offset') {
      applyAnchorOrOffsetRestore(plan, {
        persistOnFinish: false,
        fallback: { scrollTop: saved.scrollTop, scrollRatio: saved.scrollRatio },
      })
    } else if (plan.kind === 'need_older') {
      applyAnchorOrOffsetRestore(
        { kind: 'offset', scrollTop: plan.fallbackScrollTop, scrollRatio: plan.fallbackScrollRatio },
        { persistOnFinish: false },
      )
    }
  }, [activePage, applyAnchorOrOffsetRestore, cancelRestoreFrames, remember, renderGroups, scrollMemoryKey, showMessages, toBottom, turns, viewportReadyTick])

  const prevCollapsedTurns = useRef(collapsedTurns)
  const prevExpandedTurns = useRef(expandedTurns)

  // Anchor compensation ONLY on layout-changing commits when detached.
  // Uses a multi-anchor 3-tier strategy so prepends NEVER leave the reader stranded at `scrollTop = 0`:
  //   1) exact remembered DOM node delta across up to 6 visible anchors (guarded against React key-reuse swaps),
  //   2) re-located DOM node via stable `data-orca-key`,
  //   3) `scrollHeight` delta / virtualizer index fallback (triggered on ANY prepend signal, even if index 0's key merged).
  useLayoutEffect(() => {
    const sc = scroller.current
    const inn = inner.current
    const curHeadKeys = renderGroups.slice(0, 6).map((g) => g[0]?.key ?? '')
    const curLastKey = renderGroups.length > 0 ? (renderGroups[renderGroups.length - 1]![0]?.key ?? null) : null
    const oldHeadKeys = prevHeadKeys.current
    const oldCount = prevGroupCount.current
    const oldLastKey = prevLastGroupKey.current

    let prependedCount = 0
    if (oldHeadKeys.length > 0 && renderGroups.length > 0) {
      for (let k = 0; k < oldHeadKeys.length; k++) {
        const oldKey = oldHeadKeys[k]
        if (!oldKey) continue
        const idx = renderGroups.findIndex((g) => g.some((b) => b.key === oldKey))
        if (idx > k) {
          prependedCount = idx - k
          break
        }
        if (idx === k) break
      }
    }
    const loadJustFinished = prevLoadingHistory.current && !loadingHistory
    const tailPreservedGrowth = oldCount > 0 && renderGroups.length > oldCount && oldLastKey !== null && curLastKey === oldLastKey
    const foldChanged = prevCollapsedTurns.current !== collapsedTurns || prevExpandedTurns.current !== expandedTurns
    const didPrepend = !foldChanged && (prependedCount > 0 || tailPreservedGrowth || (loadJustFinished && renderGroups.length > oldCount))

    prevHeadKeys.current = curHeadKeys
    prevGroupCount.current = renderGroups.length
    prevLastGroupKey.current = curLastKey
    prevLoadingHistory.current = loadingHistory
    prevCollapsedTurns.current = collapsedTurns
    prevExpandedTurns.current = expandedTurns

    if (didPrepend || loadJustFinished) {
      lastOlderLoad.current = Date.now()
    }

    const v = view.current
    if (!sc || !inn || !v || stick.current || restoringRef.current || restoringOlderRef.current || !activePageRef.current || !hasMeasurableViewport(sc)) return

    // Fast path while scrolled up in virtualized mode during pure tail streaming:
    // nothing above the viewport prepended or folded and scrollTop didn't move — avoid forced layout reads every delta.
    if (useVirtual && !didPrepend && !loadJustFinished && !foldChanged && Math.abs(sc.scrollTop - v.scrollTop) <= 0.5) {
      v.scrollHeight = sc.scrollHeight
      return
    }

    const scTop = sc.getBoundingClientRect().top
    const heightGrowth = sc.scrollHeight - v.scrollHeight
    let matchedAnchor = false
    let nextTop: number | null = null
    let usedVirtualFallback = false

    if (useVirtual) {
      // In virtualized mode, `@tanstack/react-virtual` (`anchorTo: 'end'`) owns BOTH the initial prepend shift in
      // `_willUpdate()` AND async overscan `ResizeObserver` / `measureElement` size adjustments. Writing `sc.scrollTop`
      // on top of an already-anchored virtualizer causes double adjustment when overscan rows finish measuring!
      // Only intervene if the virtualizer missed the anchor completely (e.g., index-0 key merged and left us at <= 32).
      if (didPrepend && sc.scrollTop <= 32) {
        const firstIndexed = v.items.find((x) => x.groupIndex !== null)
        const shift = prependedCount > 0 ? prependedCount : Math.max(1, renderGroups.length - oldCount)
        const targetIdx = Math.min(renderGroups.length - 1, (firstIndexed?.groupIndex ?? 0) + shift)
        const offsetInfo = virtualizer.getOffsetForIndex(targetIdx, 'start')
        const estimated = offsetInfo ? offsetInfo[0] : (shift * 96)
        nextTop = Math.max(0, estimated - (firstIndexed?.y ?? 0))
        usedVirtualFallback = true
      } else if (Math.abs(sc.scrollTop - v.scrollTop) > 0.5) {
        progMarks.mark(sc.scrollTop)
      }
    } else {
      for (const item of v.items) {
        let el: Element | null = null
        if (sc.contains(item.el) && item.el.getBoundingClientRect().height > 0) {
          const d = (item.el.getBoundingClientRect().top - scTop) - item.y
          // Guard against React reusing an index-0 DOM node in place when an older duplicate key takes over index 0.
          const looksReused = heightGrowth > 40 && Math.abs(d) < 1 && !sameAnchorContent(item.el, item.textSig)
          if (!looksReused) el = item.el
        }
        if (!el && item.key) {
          const candidate = findDirectAnchorByKey(inn, item.key)
          if (candidate && candidate.getBoundingClientRect().height > 0) {
            const d = (candidate.getBoundingClientRect().top - scTop) - item.y
            const looksReused = heightGrowth > 40 && Math.abs(d) < 1 && !sameAnchorContent(candidate, item.textSig)
            if (!looksReused) el = candidate
          }
        }
        if (el) {
          matchedAnchor = true
          const delta = (el.getBoundingClientRect().top - scTop) - item.y
          if (Math.abs(delta) > 0.5) nextTop = Math.max(0, sc.scrollTop + delta)
          break
        }
      }

      if (!matchedAnchor && didPrepend && heightGrowth > 0.5) {
        nextTop = Math.max(0, v.scrollTop + heightGrowth)
      }
    }

    if (nextTop !== null && Math.abs(nextTop - sc.scrollTop) > 0.5) {
      progMarks.mark(nextTop)
      sc.scrollTop = nextTop
      if (useVirtual && usedVirtualFallback) {
        virtualizer.scrollToOffset(nextTop, { align: 'start', behavior: 'auto' })
      }
    }

    const finalTop = sc.scrollTop
    // Mobile WebKit/WKWebView & Android WebView momentum can overwrite a synchronous `scrollTop` write back to `0`
    // across several compositor frames after a top-edge fling; monitor up to 12 frames (~200ms) and restore if snapped.
    if (didPrepend && finalTop > 32) {
      cancelSnapBack()
      const restoredTop = finalTop
      let framesLeft = 12
      let stableFrames = 0
      const watchSnapBack = () => {
        snapBackFrame.current = 0
        const el = scroller.current
        if (!el || stick.current || framesLeft <= 0) return
        framesLeft--
        if (!touchActive.current) {
          if (el.scrollTop <= 32 && restoredTop - el.scrollTop > 24) {
            stableFrames = 0
            progMarks.mark(restoredTop)
            el.scrollTop = restoredTop
            remember()
          } else if (el.scrollTop > restoredTop + 8) {
            return
          } else if (Math.abs(el.scrollTop - restoredTop) <= 4) {
            stableFrames++
            if (stableFrames >= 3) return
          }
        }
        if (framesLeft > 0) snapBackFrame.current = requestAnimationFrame(watchSnapBack)
      }
      snapBackFrame.current = requestAnimationFrame(watchSnapBack)
    }

    if (!loadingHistory && sc.scrollTop > 48) topLoadArmed.current = true
    if (foldChanged) {
      setAway(shouldShowJumpToLatest(stick.current, geometryOf(sc)))
      persistCurrentPosition(false)
    }
    remember()
  }, [renderGroups, loadingHistory, collapsedTurns, expandedTurns, cancelSnapBack, persistCurrentPosition, progMarks, remember, useVirtual, virtualizer])

  // Content height growth (streaming tokens, image load, above-viewport child disclosure toggle)
  useEffect(() => {
    const el = inner.current
    if (!el || typeof ResizeObserver === 'undefined') return
    let frame = 0
    const ro = new ResizeObserver(() => {
      const scCur = scroller.current
      if (!activePageRef.current || !hasMeasurableViewport(scCur) || restoringRef.current || restoringOlderRef.current) return
      if (stick.current && !touchActive.current) {
        if (!frame) {
          frame = requestAnimationFrame(() => {
            frame = 0
            const s = scroller.current
            if (stick.current && !touchActive.current && activePageRef.current && hasMeasurableViewport(s) && !restoringRef.current && !restoringOlderRef.current) {
              progMarks.mark(Math.max(0, s.scrollHeight - s.clientHeight))
              s.scrollTop = s.scrollHeight
            }
          })
        }
      } else if (!useVirtual) {
        // Detached non-virtual reader: if a child disclosure row / image ABOVE the viewport resized, restore anchor
        // synchronously and refresh `view.current`. (In virtualized mode, `@tanstack/react-virtual`'s per-row
        // ResizeObserver owns above-viewport size adjustments so we must not double-adjust here.)
        const sc = scCur
        const v = view.current
        if (!sc || !v) return
        const scTop = sc.getBoundingClientRect().top
        for (const item of v.items) {
          if (sc.contains(item.el) && item.el.getBoundingClientRect().height > 0) {
            const delta = (item.el.getBoundingClientRect().top - scTop) - item.y
            if (Math.abs(delta) > 0.5) {
              const nextTop = Math.max(0, sc.scrollTop + delta)
              progMarks.mark(nextTop)
              sc.scrollTop = nextTop
              remember()
            }
            break
          }
        }
      }
    })
    ro.observe(el)
    return () => { ro.disconnect(); if (frame) cancelAnimationFrame(frame) }
  }, [showMessages, progMarks, remember, useVirtual])

  // Viewport shrink (phone keyboard opening, the composer growing a line): move the messages up with it, like a
  // messenger — the bottom edge of what you were reading stays just above the composer. At the end: stay at the end.
  // Also watches 0 -> >0 measurable transitions so transcripts mounted while hidden (e.g. fullscreen Inspector)
  // land/restore cleanly the instant their viewport becomes visible without mistaking hidden resizes for keyboard shrink.
  useEffect(() => {
    const sc = scroller.current
    if (!sc || typeof ResizeObserver === 'undefined') return
    lastScrollerHeightRef.current = sc.clientHeight
    wasHiddenForResizeRef.current = !activePageRef.current || sc.clientHeight <= 0
    const ro = new ResizeObserver(() => {
      const h = sc.clientHeight
      if (!activePageRef.current || h <= 0) {
        wasHiddenForResizeRef.current = true
        lastScrollerHeightRef.current = h
        return
      }
      if (wasHiddenForResizeRef.current || lastScrollerHeightRef.current <= 0) {
        wasHiddenForResizeRef.current = false
        lastScrollerHeightRef.current = h
        if (!landed.current || needsVisibilityRepairRef.current) {
          setViewportReadyTick((n) => n + 1)
        }
        return
      }
      const shrink = lastScrollerHeightRef.current - h
      lastScrollerHeightRef.current = h
      if (shrink <= 0.5 || restoringRef.current || restoringOlderRef.current) return
      const nextTop = stick.current ? Math.max(0, sc.scrollHeight - h) : sc.scrollTop + shrink
      progMarks.mark(nextTop)
      sc.scrollTop = nextTop
      remember()
    })
    ro.observe(sc)
    return () => ro.disconnect()
  }, [progMarks, remember])

  // Track newly completed unread agent replies at the tail (never count raw mid-turn events, streaming deltas,
  // silent `[NO_REPLY]` turns, or prepended history; only auto-scroll on a NEW user message from `'you'`).
  useEffect(() => {
    const sc = scroller.current
    const awayFromBottom = (activePageRef.current && hasMeasurableViewport(sc) && !restoringRef.current && !restoringOlderRef.current)
      ? shouldShowJumpToLatest(stick.current, geometryOf(sc))
      : !stick.current
    const res = stepUnreadReplies(unreadTracker.current!, {
      nodes,
      turns,
      running,
      following: !awayFromBottom,
    })
    unreadTracker.current = res.next
    if (res.delta > 0) {
      setFresh((f) => f + res.delta)
      setAway(true)
    }
    if (res.newTailUser) toBottom()
  }, [nodes, turns, running, toBottom])

  useEffect(() => { if (pendingSend) toBottom() }, [pendingSend?.at, toBottom]) // eslint-disable-line react-hooks/exhaustive-deps

  const prevSubagentNamesRef = useRef<Map<string, string>>(new Map())
  const prevSubagentToolLinksRef = useRef<Map<string, string>>(new Map())
  const { subagentNames, subagentToolLinks } = useMemo(() => {
    const names = new Map<string, string>()
    const links = new Map<string, string>()
    const walk = (list: TNode[]): void => {
      for (const x of list) {
        if (x.k === 'agent') {
          const cid = x.path[x.path.length - 1] ?? x.id
          names.set(cid, x.name)
          if (x.parentCallId) links.set(x.parentCallId, cid)
          walk(x.nodes)
        }
      }
    }
    walk(nodes)
    let stableNames = names
    const prevNames = prevSubagentNamesRef.current
    if (names.size === prevNames.size) {
      let same = true
      for (const [k, v] of names) {
        if (prevNames.get(k) !== v) { same = false; break }
      }
      if (same) stableNames = prevNames
    }
    prevSubagentNamesRef.current = stableNames

    let stableLinks = links
    const prevLinks = prevSubagentToolLinksRef.current
    if (links.size === prevLinks.size) {
      let same = true
      for (const [k, v] of links) {
        if (prevLinks.get(k) !== v) { same = false; break }
      }
      if (same) stableLinks = prevLinks
    }
    prevSubagentToolLinksRef.current = stableLinks
    return { subagentNames: stableNames, subagentToolLinks: stableLinks }
  }, [nodes])

  // Collect every file path touched in tool calls / diffs so relative or bare citations in chat resolve accurately.
  const prevKnownPathsRef = useRef<string[]>([])
  const knownPaths = useMemo(() => {
    const out: string[] = []
    const seen = new Set<string>()
    const walk = (list: readonly TNode[]) => {
      for (const x of list) {
        if (x.k === 'agent') { walk(x.nodes); continue }
        if (x.k !== 'tool') continue
        for (const clean of pathsOfToolNode(x)) {
          if (!seen.has(clean)) { seen.add(clean); out.push(clean) }
        }
      }
    }
    walk(nodes)
    const prev = prevKnownPathsRef.current
    if (out.length === prev.length) {
      let same = true
      for (let i = 0; i < out.length; i++) {
        if (out[i] !== prev[i]) { same = false; break }
      }
      if (same) return prev
    }
    prevKnownPathsRef.current = out
    return out
  }, [nodes])

  const cwdRef = useRef(cwd); cwdRef.current = cwd
  const knownPathsRef = useRef(knownPaths); knownPathsRef.current = knownPaths

  const handleMarkdownOpenFile = useMemo(() => {
    if (!onOpenFile) return undefined
    return (rawPath: string, options?: { line?: number }) => {
      const resolved = resolveChatFilePath(rawPath, { cwd: cwdRef.current, knownPaths: knownPathsRef.current })
      const line = options?.line ?? resolved.line
      openFileRef.current?.({ path: resolved.path, ...(line !== undefined ? { line } : {}) })
    }
  }, [Boolean(onOpenFile)]) // eslint-disable-line react-hooks/exhaustive-deps

  const handleMarkdownExternalLink = useMemo(() => {
    if (!onOpenUrl) return undefined
    return (url: string) => {
      openUrlRef.current?.(url)
    }
  }, [Boolean(onOpenUrl)]) // eslint-disable-line react-hooks/exhaustive-deps

  const fileMentions = useMemo(() => {
    if (!onOpenFile) return undefined
    return createChatFileMentions({
      cwd,
      knownPaths,
      onOpenFile: (req) => openFileRef.current?.(req),
    })
  }, [Boolean(onOpenFile), cwd, knownPaths.length]) // eslint-disable-line react-hooks/exhaustive-deps

  const renderSingleBlock = (
    b: Block,
    gi: number,
    opts?: { suppressHeader?: boolean; flatBotTimeline?: boolean; forceExpanded?: boolean; suppressClosure?: boolean; answerTailId?: string },
  ) => {
    const rawHTurn = headers.get(b)
    const suppressPendingHeader = !turnTakesOverPendingHeader && showPendingHeader && pendingTurn !== undefined && gi === pendingHeaderGroupIndex && rawHTurn === pendingTurn
    const hTurn = opts?.suppressHeader || suppressPendingHeader ? undefined : rawHTurn
    const bTurn = b.k === 'proc' ? (turnOfBlock(b) ?? -1) : b.n.k === 'assistant' ? b.n.turn : -1
    const metaTurn = rawHTurn ?? (bTurn >= 0 ? bTurn : undefined)
    const isLiveTail = b.k === 'node' && b.n.k === 'assistant' && liveTails.get(b.n.turn) === b.n.id
    return (
      <RenderBlock
        key={b.key}
        b={b}
        groupIndex={gi}
        isLastBlock={b === lastBlock}
        headerTurn={hTurn}
        turnMeta={metaTurn !== undefined ? turns[metaTurn] : undefined}
        closure={opts?.suppressClosure ? undefined : turnClosures.get(b)}
        turnAcceptances={opts?.suppressClosure ? undefined : blockTurnAcceptances.get(b)}
        foldable={hTurn !== undefined ? processTurns.has(hTurn) : false}
        collapsed={opts?.forceExpanded ? false : (bTurn >= 0 ? isTurnCollapsed(bTurn) : false)}
        tailId={opts?.answerTailId ?? (b.k === 'node' && b.n.k === 'assistant' ? tails.get(b.n.turn) : undefined)}
        keepBodyWhenCollapsed={isLiveTail}
        flatBotTimeline={opts?.flatBotTimeline}
        chiefSession={chiefSession}
        running={running}
        canResult={canResult}
        onResult={stableResult}
        onForkMessage={stableFork}
        onReplyMessage={stableReply}
        onToggleTurn={toggleTurn}
        onOpenFile={stableOpenFile}
        cwd={cwd}
        knownPaths={knownPaths}
        fileMentions={fileMentions}
        onOpenSubagent={stableOpenSubagent}
        onOpenDiff={stableOpenDiff}
        onOpenTerminal={stableOpenTerminal}
        onOpenUrl={stableOpenUrl}
        onOpenWorkSession={stableOpenWorkSession}
        onOpenAcceptance={stableOpenAcceptance}
        sessions={b.k === 'node' && b.n.k === 'hub' ? sessions : undefined}
        go={stableGo}
      />
    )
  }

  const renderGroupContent = (group: RenderBlockEntry[], gi: number) =>
    group.map((b) => {
      if (b.k === 'silent_run') {
        return (
          <OrcaSilentDivider
            key={b.key}
            run={b}
            groupIndex={gi}
            sessions={sessions}
            go={stableGo}
            onBeforeExpand={prepareSilentExpand}
            onOpenFile={stableOpenFile}
            onOpenSubagent={stableOpenSubagent}
            onOpenDiff={stableOpenDiff}
            onOpenTerminal={stableOpenTerminal}
            onOpenUrl={stableOpenUrl}
            onOpenWorkSession={stableOpenWorkSession}
            onOpenAcceptance={stableOpenAcceptance}
          />
        )
      }
      return renderSingleBlock(b, gi)
    })

  /** Plan B two-tier Bot bubble (Chief / Project Keepers / Custom Bots only): Tier 1 soft drawer (collapsed by default) + Tier 2 crisp reply area. */
  const renderBotTurnCard = (group: RenderBlockEntry[], gi: number, turn: number, extraProps?: { key?: string; dataGidx?: number; dataKey?: string }) => {
    const blocksInGroup = group.filter((x): x is Block => x.k !== 'silent_run')
    let rawHTurn: number | undefined
    for (const b of blocksInGroup) {
      const h = headers.get(b)
      if (h !== undefined) { rawHTurn = h; break }
    }
    const hTurn = rawHTurn
    const turnMeta = (rawHTurn !== undefined ? turns[rawHTurn] : undefined) ?? turns[turn]
    const collapsed = isTurnCollapsed(turn)

    const drawerBlocks: Block[] = []
    const bodyBlocks: Block[] = []
    const drawerClosures: TurnClosureInfo[] = []
    const procNodes: ProcNode[] = []

    for (const b of blocksInGroup) {
      const bClosure = turnClosures.get(b)
      if (b.k === 'proc') {
        drawerBlocks.push(b)
        for (const pn of b.nodes) procNodes.push(pn)
        if (bClosure) drawerClosures.push(bClosure)
        continue
      }
      if (b.n.k === 'assistant') {
        const isAnswer = tails.get(b.n.turn) === b.n.id || liveTails.get(b.n.turn) === b.n.id || turns[b.n.turn] === undefined
        if (isAnswer) {
          bodyBlocks.push(b)
        } else if (b.n.text.trim()) {
          drawerBlocks.push(b)
          if (bClosure) drawerClosures.push(bClosure)
        } else if (bClosure) {
          drawerClosures.push(bClosure)
        }
        continue
      }
      bodyBlocks.push(b)
    }

    const toolOrAgentCount = procNodes.filter((n) => n.k === 'tool' || n.k === 'agent').length
    const stepCount = toolOrAgentCount > 0 ? toolOrAgentCount : procNodes.length
    const foldable = drawerBlocks.length > 0
    const isRunningTurn = turnMeta !== undefined && turnMeta.endedAt === undefined
    let liveHeadline: string | undefined
    if (isRunningTurn && procNodes.length > 0) {
      let activeNode: ProcNode | undefined
      for (let i = procNodes.length - 1; i >= 0; i--) {
        const pn = procNodes[i]!
        if ((pn.k === 'tool' || pn.k === 'agent') && pn.status === 'running') {
          activeNode = pn
          break
        }
      }
      liveHeadline = botStepHeadline(activeNode ?? procNodes[procNodes.length - 1]!, t)
    }
    const streamingReply = isRunningTurn && liveTails.has(turn)

    const turnAtts = !isRunningTurn ? (turnAcceptances.get(turn) ?? []) : []
    const hasHeader = hTurn !== undefined && turnMeta !== undefined
    const showDrawerBody = !collapsed && drawerBlocks.length > 0
    const hasDrawer = hasHeader || showDrawerBody
    const hasBody = bodyBlocks.length > 0 || drawerClosures.length > 0 || turnAtts.length > 0

    if (!hasDrawer && !hasBody) {
      return (
        <div
          key={extraProps?.key}
          data-orca-gidx={extraProps?.dataGidx}
          data-orca-key={extraProps?.dataKey}
          className="cx-bot-turn is-empty"
          aria-hidden
        />
      )
    }

    return (
      <div
        key={extraProps?.key}
        data-orca-gidx={extraProps?.dataGidx}
        data-orca-key={extraProps?.dataKey}
        data-bot-turn={turn}
        className={cx(
          'cx-bot-turn',
          hasDrawer && !hasBody && 'is-drawer-only',
          !hasDrawer && hasBody && 'is-body-only',
          showDrawerBody && 'is-expanded',
          isRunningTurn && 'is-running',
        )}
      >
        {hasDrawer && (
          <div className={cx('cx-bot-drawer', showDrawerBody && 'is-open', hasBody && 'has-body')}>
            {hasHeader && turnMeta && (
              <TurnHeader
                turn={hTurn}
                meta={turnMeta}
                foldable={foldable}
                open={!collapsed}
                onToggle={() => toggleTurn(hTurn!)}
                botBubble
                stepCount={stepCount}
                liveHeadline={liveHeadline}
                streamingReply={streamingReply}
              />
            )}
            {showDrawerBody && (
              <div className="cx-bot-drawer-body" data-bot-drawer-body="">
                {drawerBlocks.map((b) =>
                  renderSingleBlock(b, gi, {
                    suppressHeader: true,
                    flatBotTimeline: true,
                    forceExpanded: true,
                    suppressClosure: true,
                  }),
                )}
              </div>
            )}
          </div>
        )}
        {hasBody && (
          <div className="cx-bot-body">
            {bodyBlocks.map((b) =>
              renderSingleBlock(b, gi, {
                suppressHeader: true,
                forceExpanded: true,
                answerTailId: b.k === 'node' && b.n.k === 'assistant'
                  ? (tails.get(b.n.turn) ?? liveTails.get(b.n.turn) ?? (turns[b.n.turn] === undefined ? b.n.id : undefined))
                  : undefined,
              }),
            )}
            {drawerClosures.map((c, idx) => <TurnClosureFooter key={`cl:${turn}:${idx}`} closure={c} />)}
            {turnAtts.length > 0 && (
              <TurnAcceptanceSlot
                attachments={turnAtts}
                onOpenWorkSession={stableOpenWorkSession}
                onOpenAcceptance={stableOpenAcceptance}
              />
            )}
          </div>
        )}
      </div>
    )
  }

  // Render ONE unified `.chat-msgs` child list so `<PendingWorkHeader>` keeps the exact same parent, key, and DOM
  // node across draft loading → user echo → turn start, then hands off cleanly to the turn's interactive `<TurnHeader>`
  // as soon as the live turn produces its first block (`turnTakesOverPendingHeader`).
  const pendingHeaderEl = showPendingHeader && pendingSend && !turnTakesOverPendingHeader ? (
    <PendingWorkHeader
      key={`pending-work:${pendingSend.at}`}
      at={pendingSend.at}
      turn={pendingTurn}
      bot={chiefSession}
    />
  ) : null

  const findMatches = useMemo(
    () => (findOpen && findQuery.trim() ? findChatMatches(renderGroups as unknown as ReadonlyArray<ReadonlyArray<SearchableBlockLike>>, findQuery) : []),
    [findOpen, findQuery, renderGroups],
  )
  const clampedFindIdx = findMatches.length > 0 ? Math.min(findIdx, findMatches.length - 1) : 0
  const activeFindMatch = findMatches.length > 0 ? findMatches[clampedFindIdx] : undefined
  const findMatchSet = useMemo(() => new Set(findMatches.map((m) => m.groupIndex)), [findMatches])

  const openFindBar = useCallback(() => {
    setFindOpen(true)
    requestAnimationFrame(() => {
      findInputRef.current?.focus()
      findInputRef.current?.select()
    })
  }, [])

  const closeFindBar = useCallback(() => {
    setFindOpen(false)
  }, [])

  const jumpToFindMatch = useCallback((groupIndex: number) => {
    cancelSnapBack()
    cancelJumpToBottom()
    cancelRestore()
    stick.current = false
    hasAuthoritativePositionRef.current = true
    if (useVirtual) {
      virtualizer.scrollToIndex(groupIndex, { align: 'center', behavior: 'smooth' })
    } else {
      const sc = scroller.current
      const el = sc?.querySelector(`[data-orca-gidx="${groupIndex}"]`) as HTMLElement | null
      el?.scrollIntoView({ block: 'center', behavior: 'smooth' })
    }
  }, [cancelJumpToBottom, cancelRestore, cancelSnapBack, useVirtual, virtualizer])

  const stepFind = useCallback((delta: 1 | -1) => {
    if (findMatches.length === 0) return
    const next = stepSearchIndex(clampedFindIdx, findMatches.length, delta)
    setFindIdx(next)
    const target = findMatches[next]
    if (target) jumpToFindMatch(target.groupIndex)
  }, [findMatches, clampedFindIdx, jumpToFindMatch])

  useEffect(() => {
    if (!findOpen || !activeFindMatch) return
    jumpToFindMatch(activeFindMatch.groupIndex)
  }, [findOpen, activeFindMatch?.groupIndex, activeFindMatch?.key, jumpToFindMatch])

  useEffect(() => {
    if (!activePage) return
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f') {
        const target = e.target as HTMLElement | null
        if (target?.closest('.docs-live, .cx-terminal-tab, [role="dialog"], .modal')) return
        e.preventDefault()
        openFindBar()
      }
    }
    const onOpenEvent = () => openFindBar()
    window.addEventListener('keydown', onKey)
    window.addEventListener('anywhereai:chat-find', onOpenEvent)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('anywhereai:chat-find', onOpenEvent)
    }
  }, [activePage, openFindBar])

  const renderMessageItems = (): ReactNode[] => {
    const items: ReactNode[] = []
    let placedPendingHeader = false
    if (useVirtual) {
      if (topSpacerPx > 0) items.push(<div key="__vtop" className="cx-vspacer" style={{ height: topSpacerPx }} aria-hidden />)
      for (const vi of virtualItems) {
        const group = renderGroups[vi.index]!
        const turn = turnOfBlock(group[0]!)
        const card = turn !== undefined && chiefSession
        const stamp = timeBreaks.get(vi.index)
        const isHit = findMatchSet.has(vi.index)
        const isActiveHit = activeFindMatch?.groupIndex === vi.index
        if (pendingHeaderEl && vi.index === pendingHeaderGroupIndex) {
          if (stamp !== undefined) items.push(<ChatTimeDivider key={`t:${vi.key}`} at={stamp} />)
          items.push(pendingHeaderEl)
          placedPendingHeader = true
          items.push(
            <div key={vi.key} data-index={vi.index} data-orca-gidx={vi.index} data-orca-key={String(vi.key)} data-find-hit={isHit ? 'match' : undefined} data-find-active={isActiveHit ? 'true' : undefined} ref={virtualizer.measureElement} className={cx('cx-vrow', isHit && 'is-find-hit', isActiveHit && 'is-find-active')}>
              {card
                ? renderBotTurnCard(group, vi.index, turn)
                : renderGroupContent(group, vi.index)}
            </div>,
          )
          continue
        }
        items.push(
          <div key={vi.key} data-index={vi.index} data-orca-gidx={vi.index} data-orca-key={String(vi.key)} data-find-hit={isHit ? 'match' : undefined} data-find-active={isActiveHit ? 'true' : undefined} ref={virtualizer.measureElement} className={cx('cx-vrow', isHit && 'is-find-hit', isActiveHit && 'is-find-active')}>
            {stamp !== undefined && <ChatTimeDivider at={stamp} />}
            {card
              ? renderBotTurnCard(group, vi.index, turn)
              : renderGroupContent(group, vi.index)}
          </div>,
        )
      }
      if (bottomSpacerPx > 0) items.push(<div key="__vbot" className="cx-vspacer" style={{ height: bottomSpacerPx }} aria-hidden />)
    } else {
      for (let gi = 0; gi < renderGroups.length; gi++) {
        const group = renderGroups[gi]!
        const gKey = group[0]!.key
        const turn = turnOfBlock(group[0]!)
        const stamp = timeBreaks.get(gi)
        const isHit = findMatchSet.has(gi)
        const isActiveHit = activeFindMatch?.groupIndex === gi
        if (stamp !== undefined) items.push(<ChatTimeDivider key={`t:${gKey}`} at={stamp} />)
        if (pendingHeaderEl && gi === pendingHeaderGroupIndex) {
          items.push(pendingHeaderEl)
          placedPendingHeader = true
        }
        if (turn !== undefined && chiefSession) {
          const el = renderBotTurnCard(group, gi, turn, { key: `bot:${gKey}`, dataGidx: gi, dataKey: gKey })
          items.push(isHit ? <div key={`f:${gKey}`} className={cx('orca-find-row', isActiveHit && 'is-active')} data-orca-gidx={gi} data-orca-key={gKey} data-find-hit="match" data-find-active={isActiveHit ? 'true' : undefined}>{el}</div> : el)
        } else if (isHit) {
          items.push(<div key={gKey} className={cx('orca-find-row', isActiveHit && 'is-active')} data-orca-gidx={gi} data-orca-key={gKey} data-find-hit="match" data-find-active={isActiveHit ? 'true' : undefined}>{renderGroupContent(group, gi)}</div>)
        } else {
          items.push(<Fragment key={gKey}>{renderGroupContent(group, gi)}</Fragment>)
        }
      }
    }
    if (pendingBreak !== undefined) items.push(<ChatTimeDivider key="pending-break" at={pendingBreak} />)
    if (showPendingBubble && pendingSend) {
      items.push(<OptimisticBubble key={`pending-bubble:${pendingSend.at}`} text={pendingSend.text} attachments={pendingSend.attachments} />)
    }
    if (pendingHeaderEl && !placedPendingHeader && pendingHeaderGroupIndex < 0) {
      items.push(pendingHeaderEl)
    }
    return items
  }

  const onTranscriptClick = useCallback((e: ReactMouseEvent<HTMLDivElement>) => {
    if (e.defaultPrevented) return
    const sel = typeof window !== 'undefined' ? window.getSelection() : null
    if (sel && !sel.isCollapsed && sel.toString().length > 0) return
    const target = (e.target as HTMLElement | null)?.closest?.('a') as HTMLAnchorElement | null
    const href = target?.getAttribute('href') ?? null
    if (!href) return
    const workerId = workerSessionFromHref(href)
    if (workerId !== undefined) {
      e.preventDefault()
      openWorkerDrawer(workerId, { title: target?.textContent?.trim() || undefined })
      return
    }
    const targetSessionId = sessionIdFromHref(href)
    if (targetSessionId !== undefined) {
      e.preventDefault()
      if (openWorkSessionRef.current) openWorkSessionRef.current(targetSessionId)
      else go('chat', targetSessionId)
      return
    }
    const docPath = docPathFromHref(href)
    if (docPath !== undefined) {
      e.preventDefault()
      openDocQuickPreview({ path: docPath })
    }
  }, [go])

  return (
    <MarkdownDelegateProvider openFile={handleMarkdownOpenFile} openExternalLink={handleMarkdownExternalLink}>
      <ProjectTranscriptContext.Provider value={projectEnv ?? null}>
        <SubagentNames.Provider value={subagentNames}>
          <SubagentToolLinks.Provider value={subagentToolLinks}>
            <div className={cx('cx-scroll-wrap', railItems.length < 2 && 'no-rail')}>
            {findOpen && (
              <div className="orca-find-bar" role="search" aria-label={t('chat.find.label')} data-testid="chat-find-bar">
                <Search size={13} className="orca-find-ic" aria-hidden />
                <input
                  ref={findInputRef}
                  type="search"
                  className="orca-find-input"
                  data-testid="chat-find-input"
                  value={findQuery}
                  placeholder={t('chat.find.placeholder')}
                  aria-label={t('chat.find.label')}
                  onChange={(e) => { setFindQuery(e.target.value); setFindIdx(0) }}
                  onCompositionStart={(e) => findImeRef.current.onCompositionStart(e.target)}
                  onCompositionEnd={() => findImeRef.current.onCompositionEnd()}
                  onKeyDown={(e) => {
                    if (findImeRef.current.shouldIgnore(e)) return
                    if (e.key === 'Escape') { e.preventDefault(); closeFindBar(); return }
                    if (e.key === 'Enter') { e.preventDefault(); stepFind(e.shiftKey ? -1 : 1) }
                  }}
                />
                <span className="orca-find-count" data-testid="chat-find-count" aria-live="polite">
                  {findQuery.trim()
                    ? (findMatches.length > 0 ? `${clampedFindIdx + 1} / ${findMatches.length}` : t('chat.find.noMatches'))
                    : ''}
                </span>
                <button type="button" className="orca-find-btn" disabled={findMatches.length === 0} aria-label={t('chat.find.prev')} title={t('chat.find.prev')} onClick={() => stepFind(-1)}>
                  <ChevronUp size={14} aria-hidden />
                </button>
                <button type="button" className="orca-find-btn" disabled={findMatches.length === 0} aria-label={t('chat.find.next')} title={t('chat.find.next')} onClick={() => stepFind(1)}>
                  <ChevronDown size={14} aria-hidden />
                </button>
                <button type="button" className="orca-find-btn" aria-label={t('common.close')} title={t('common.close')} onClick={closeFindBar}>
                  <X size={14} aria-hidden />
                </button>
              </div>
            )}
            {loadingHistory && (
              <div className="cx-history" role="status">
                <span className="cx-history-loading">
                  <Loader2 size={14} className="cx-spin" aria-hidden />
                  {t('cx.history.loading')}
                </span>
              </div>
            )}
            <div
              className="chat-scroll"
              ref={scroller}
              onClick={onTranscriptClick}
              onPointerDown={onPointerDown}
              onScroll={onScroll}
              onWheel={onWheel}
              onTouchStart={onTouchStart}
              onTouchMove={onTouchMove}
              onTouchEnd={onTouchEnd}
              onTouchCancel={onTouchEnd}
              onKeyDown={onKeyDown}
              role="log"
              aria-live="off"
              aria-busy={running}
              aria-label={t('chat.log')}
              tabIndex={-1}
            >
              {!showMessages ? (
                loading || empty
              ) : (
                <div className={cx('chat-msgs', useVirtual && 'is-virtual')} ref={inner} data-lang={lang}>
                  {renderMessageItems()}
                </div>
              )}
            </div>
            <OrcaMessageRail items={railItems} activeId={activeRailId} awake={railAwake} onSelect={onSelectRail} />
            <OrcaJumpToLatest visible={away} unreadCount={fresh} onJump={() => toBottom(true)} />
            </div>
          </SubagentToolLinks.Provider>
        </SubagentNames.Provider>
      </ProjectTranscriptContext.Provider>
    </MarkdownDelegateProvider>
  )
})
