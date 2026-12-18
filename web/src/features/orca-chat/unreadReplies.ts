/**
 * Pure unread-reply tracking for `OrcaTranscript`'s Jump-to-Latest badge (`OrcaJumpToLatest`).
 *
 * Counts ONLY completed agent replies to the user (never raw appended events such as `thought`,
 * `tool`, `plan`, `agent`, `doc`, `notice`, `hub`, intermediate commentary, streaming deltas,
 * silent `[NO_REPLY]`/`[PASS]` turns, cancelled/errored turns, initial history hydration, or
 * prepended older history).
 */
import {
  isProcessNode,
  isSilentNoReplyText,
  type TNode,
  type Transcript as FoldedTranscript,
  type TurnMeta,
} from '../../lib/agentEvents.ts'

export interface CompletedAgentReply {
  /** Stable TNode id of the completed assistant message. */
  id: string
  /** Index inside `nodes`. */
  index: number
  /** Turn number (`n.turn`). */
  turn: number
}

export interface UnreadReplyTrackerState {
  /** Whether at least one non-empty snapshot has been observed (prevents counting initial hydration). */
  initialized: boolean
  firstId: string | undefined
  lastId: string | undefined
  /** Completed reply IDs already accounted for (hydrated, seen at bottom, prepended, or already counted). */
  seenIds: Set<string>
}

export interface UnreadReplyStepInput {
  nodes: readonly TNode[]
  turns: FoldedTranscript['turns']
  running: boolean
  /** True when the reader is currently viewing the bottom of the transcript. */
  following: boolean
}

export interface UnreadReplyStepResult {
  next: UnreadReplyTrackerState
  /** Number of newly completed agent replies to add to the unread jump badge. */
  delta: number
  /** True when a brand-new user message from `'you'` landed at the tail (should auto-scroll to bottom). */
  newTailUser: boolean
}

function isSubstantiveAssistantReply(n: Extract<TNode, { k: 'assistant' }>): boolean {
  if (n.streaming || n.stopped) return false
  if (isSilentNoReplyText(n.text)) return false
  return n.text.trim().length > 0 || Boolean(n.card) || Boolean(n.executedOn)
}

function isStructuredTurnCompleted(meta: TurnMeta): boolean {
  if (meta.monitoring === true) return true
  if (meta.endedAt === undefined) return false
  return meta.reason === undefined || meta.reason === 'done'
}

/**
 * Collect all completed, user-facing agent replies in `nodes` (ascending by node index).
 *
 * - For structured turns (`turns[turn]` defined): mirrors `finalAnswerIds`, admitting at most one
 *   trailing non-streaming substantive assistant reply after all process nodes, ONLY once the turn
 *   has finished normally (`endedAt` with `reason` absent/`'done'`) or yielded to monitoring (`monitoring: true`).
 * - For turnless segments (`turns[turn]` undefined, e.g. standalone `message` receipts or adapters that
 *   omit `turn.start`/`turn.end`): waits until the session is no longer `running` (or a later user/turn
 *   boundary already started after the message), skipping intermediate commentary followed by process nodes.
 */
export function collectCompletedAgentReplies(
  nodes: readonly TNode[],
  turns: FoldedTranscript['turns'] = {},
  running = false,
): CompletedAgentReply[] {
  if (nodes.length === 0) return []

  const turnAt: number[] = new Array(nodes.length)
  let current = 0
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]!
    if ('turn' in n && typeof (n as { turn?: unknown }).turn === 'number') {
      current = (n as { turn: number }).turn
    }
    turnAt[i] = current
  }

  const blockedStructuredTurns = new Set<number>()
  const pickedStructuredTurns = new Set<number>()
  const blockedTurnlessTurns = new Set<number>()
  let seenLaterBoundary = false
  const out: CompletedAgentReply[] = []

  for (let i = nodes.length - 1; i >= 0; i--) {
    const n = nodes[i]!
    const turn = turnAt[i]!
    const meta = turns[turn]

    if (n.k === 'user') {
      seenLaterBoundary = true
      blockedTurnlessTurns.clear()
      continue
    }

    if (meta !== undefined) {
      seenLaterBoundary = true
      if (isProcessNode(n)) {
        blockedStructuredTurns.add(turn)
        continue
      }
      if (n.k === 'assistant' && isSubstantiveAssistantReply(n)) {
        if (
          !blockedStructuredTurns.has(turn)
          && !pickedStructuredTurns.has(turn)
          && isStructuredTurnCompleted(meta)
        ) {
          pickedStructuredTurns.add(turn)
          out.push({ id: n.id, index: i, turn })
        }
        blockedStructuredTurns.add(turn)
      }
      continue
    }

    if (isProcessNode(n)) {
      blockedTurnlessTurns.add(turn)
      continue
    }
    if (n.k === 'assistant' && isSubstantiveAssistantReply(n)) {
      const inRunningTail = !seenLaterBoundary && running
      if (!blockedTurnlessTurns.has(turn) && !inRunningTail) {
        out.push({ id: n.id, index: i, turn })
      }
    }
  }

  out.reverse()
  return out
}

export function createUnreadReplyTrackerState(
  nodes: readonly TNode[],
  turns: FoldedTranscript['turns'] = {},
  running = false,
): UnreadReplyTrackerState {
  const seenIds = new Set<string>()
  for (const r of collectCompletedAgentReplies(nodes, turns, running)) {
    seenIds.add(r.id)
  }
  return {
    initialized: nodes.length > 0,
    firstId: nodes[0]?.id,
    lastId: nodes[nodes.length - 1]?.id,
    seenIds,
  }
}

export function stepUnreadReplies(
  prev: UnreadReplyTrackerState,
  input: UnreadReplyStepInput,
): UnreadReplyStepResult {
  const { nodes, turns, running, following } = input
  if (nodes.length === 0) {
    return {
      next: {
        initialized: false,
        firstId: undefined,
        lastId: undefined,
        seenIds: prev.seenIds.size === 0 ? prev.seenIds : new Set(),
      },
      delta: 0,
      newTailUser: false,
    }
  }

  const firstId = nodes[0]?.id
  const last = nodes[nodes.length - 1]
  const lastId = last?.id
  const newTailUser = last?.k === 'user' && last.from === 'you' && lastId !== prev.lastId
  const replies = collectCompletedAgentReplies(nodes, turns, running)

  // First non-empty snapshot hydrates history without counting old replies as unread or
  // misclassifying a historical trailing user prompt as a brand-new send (which would clobber restored scroll).
  if (!prev.initialized) {
    const seenIds = new Set<string>()
    for (const r of replies) seenIds.add(r.id)
    return {
      next: { initialized: true, firstId, lastId, seenIds },
      delta: 0,
      newTailUser: false,
    }
  }

  // Locate where the previous window starts in `nodes` so prepended history (index < minCountableIndex)
  // is seeded into `seenIds` without ever incrementing the unread badge.
  let minCountableIndex = 0
  if (firstId !== prev.firstId) {
    const firstIdx = prev.firstId !== undefined ? nodes.findIndex((n) => n.id === prev.firstId) : -1
    if (firstIdx >= 0) {
      minCountableIndex = firstIdx
    } else {
      let lastIdx = -1
      if (prev.lastId !== undefined) {
        for (let i = nodes.length - 1; i >= 0; i--) {
          if (nodes[i]!.id === prev.lastId) { lastIdx = i; break }
        }
      }
      // If prev.lastId is still present, only count replies at or after it; if neither boundary exists
      // (full reset/replacement), seed all current replies without counting.
      minCountableIndex = lastIdx >= 0 ? lastIdx : Number.POSITIVE_INFINITY
    }
  }

  let delta = 0
  let nextSeen = prev.seenIds
  let cloned = false
  for (const r of replies) {
    if (nextSeen.has(r.id)) continue
    if (!cloned) {
      nextSeen = new Set(prev.seenIds)
      cloned = true
    }
    nextSeen.add(r.id)
    if (!following && !newTailUser && r.index >= minCountableIndex) {
      delta++
    }
  }

  const next: UnreadReplyTrackerState = (
    !cloned && prev.firstId === firstId && prev.lastId === lastId
      ? prev
      : { initialized: true, firstId, lastId, seenIds: nextSeen }
  )

  return { next, delta, newTailUser }
}
