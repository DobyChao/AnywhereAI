/**
 * Per-session delivery queue: when / how to deliver an input (now | after_turn | when_idle | interrupt).
 * Rules: one-turn-not-interrupted (new input queues when running, steer only on `now`+capable runtime),
 * dedupe by inputId, cap 20. Own work, semantics follow deliver.ts (itself modelled on Agents-Anywhere
 * session-message-queue.md, Apache-2.0).
 */
import { randomUUID } from 'node:crypto'
import { QUEUE_LIMIT, type DeliverWhen, type DeliveryMode, type InputAttachment, type InputOrigin } from '@anywhereai/protocol'
import type { AdapterSession, LocalAttachment } from './adapters/index.ts'

export type AttachmentPreparer = (attachments?: readonly InputAttachment[]) => Promise<readonly LocalAttachment[] | undefined>

export interface QueueEntry {
  inputId: string
  clientMessageId?: string
  text: string
  /** Optional Hub-supplied pre-turn context envelope formatted as a prompt prefix (never shown in queue previews). */
  contextPrefix?: string
  attachments?: InputAttachment[]
  when: DeliverWhen
  stopAndSend?: boolean
  origin?: InputOrigin
  preview?: string
  hidden?: boolean
  interruptRequested?: boolean
  enqueuedAt: number
}

/** Compose the prompt string sent to an adapter session without mutating the clean user-visible `entry.text`. */
export function effectiveQueueText(entry: Pick<QueueEntry, 'text' | 'contextPrefix'>): string {
  const prefix = entry.contextPrefix?.trim()
  if (!prefix) return entry.text
  return entry.text.trim() === '' ? prefix : `${prefix}\n\n${entry.text}`
}

export interface DeliverDecision {
  landed: 'prompt' | 'steer' | 'queue' | 'rejected'
  mode?: DeliveryMode
  interrupted?: boolean
  stopAndSent?: boolean
  code?: string
  reason?: string
}

export class SessionQueue {
  private revision = 0
  private readonly items: QueueEntry[] = []
  private flushing = false
  private prompting = 0
  /** Bounded set of inputIds recently dequeued by `flush()`, distinguishing synchronous flush from user withdrawal during `cancel()`. */
  private readonly recentlyFlushed = new Set<string>()

  private markFlushed(inputId: string): void {
    this.recentlyFlushed.add(inputId)
    if (this.recentlyFlushed.size > 64) {
      const oldest = this.recentlyFlushed.values().next().value
      if (oldest !== undefined) this.recentlyFlushed.delete(oldest)
    }
  }

  /** True when `inputId` was dequeued and dispatched by `flush()` (consumes the marker). */
  consumeFlushed(inputId: string): boolean {
    return this.recentlyFlushed.delete(inputId)
  }

  /** True while a `flush()` or direct `prompt()` is currently in flight on this queue. */
  isBusy(): boolean {
    return this.flushing || this.prompting > 0
  }

  /** Run a direct prompt dispatch under the queue's prompting guard so concurrent flushes cannot overlap. */
  async withPrompting<T>(fn: () => Promise<T>): Promise<T> {
    this.prompting++
    try {
      return await fn()
    } finally {
      this.prompting--
    }
  }

  private async promptSession(
    session: AdapterSession,
    inputId: string,
    text: string,
    origin: InputOrigin | undefined,
    local: readonly LocalAttachment[] | undefined,
    hidden?: boolean,
  ): Promise<void> {
    if (hidden === true) await session.prompt(inputId, text, origin, local, { hidden: true })
    else await session.prompt(inputId, text, origin, local)
  }

  private findFirstFlushableIndex(turnHeld: boolean): number {
    return this.items.findIndex((i) => !turnHeld || (i.when !== 'after_turn' && i.when !== 'when_idle'))
  }

  /** Idempotent by inputId (same id already there = skip; same client msg id = skip). */
  enqueue(entry: Omit<QueueEntry, 'enqueuedAt' | 'inputId'> & { inputId?: string; clientMessageId?: string }): { status: 'queued' | 'duplicate' | 'full' } {
    const inputId = entry.inputId ?? randomUUID()
    if (this.items.some((i) => i.inputId === inputId || (entry.clientMessageId !== undefined && i.clientMessageId === entry.clientMessageId))) return { status: 'duplicate' }
    if (this.items.length >= QUEUE_LIMIT) return { status: 'full' }
    this.items.push({ ...entry, inputId, enqueuedAt: Date.now() })
    this.revision++
    return { status: 'queued' }
  }

  /** Insert at the front of the queue (used by explicit `stopAndSend` so the interrupting input runs next). */
  enqueueFront(entry: Omit<QueueEntry, 'enqueuedAt' | 'inputId'> & { inputId?: string; clientMessageId?: string }): { status: 'queued' | 'duplicate' | 'full' } {
    const inputId = entry.inputId ?? randomUUID()
    if (this.items.some((i) => i.inputId === inputId || (entry.clientMessageId !== undefined && i.clientMessageId === entry.clientMessageId))) return { status: 'duplicate' }
    if (this.items.length >= QUEUE_LIMIT) return { status: 'full' }
    this.items.unshift({ ...entry, inputId, enqueuedAt: Date.now() })
    this.revision++
    return { status: 'queued' }
  }

  withdraw(inputId: string): boolean {
    const idx = this.items.findIndex((i) => i.inputId === inputId)
    if (idx === -1) return false
    this.items.splice(idx, 1)
    this.revision++
    return true
  }

  get(inputId: string): QueueEntry | undefined {
    return this.items.find((i) => i.inputId === inputId)
  }

  update(inputId: string, text: string): boolean {
    const item = this.items.find((i) => i.inputId === inputId)
    if (item === undefined) return false
    item.text = text
    // Clear any pre-computed preview from enqueue time (e.g. Hub pre-turn handback preview) so queue snapshots
    // always reflect the newly edited text rather than remaining stuck on the old preview.
    delete item.preview
    this.revision++
    return true
  }

  drain(): QueueEntry | undefined {
    const item = this.items.shift()
    if (item !== undefined) this.revision++
    return item
  }
  peek(): QueueEntry | undefined { return this.items[0] }
  size(): number { return this.items.length }
  rev(): number { return this.revision }
  all(): readonly QueueEntry[] { return this.items }

  /** Decide where to put a new input, then apply. */
  async deliver(
    entry: Omit<QueueEntry, 'enqueuedAt' | 'inputId'> & { inputId?: string },
    session: AdapterSession,
    prepare?: AttachmentPreparer,
    opts?: { isTurnHeld?: () => boolean; onQueueChanged?: () => void },
  ): Promise<DeliverDecision> {
    const inputId = entry.inputId ?? randomUUID()
    const when = entry.when
    const idle = session.state() === 'idle'
    const turnHeld = opts?.isTurnHeld?.() === true
    const busyPipeline = this.flushing || this.prompting > 0
    const queueEmpty = this.items.length === 0 && !busyPipeline
    const noFlushableAhead = !busyPipeline && this.findFirstFlushableIndex(turnHeld) === -1
    // Immediate (`now` / `interrupt`) prompts fire whenever the foreground model is idle — including during
    // background monitoring so the user can always chat with the agent immediately!
    // Deferred (`after_turn` / `when_idle`) prompts wait until a held monitored turn finishes, and non-interrupt
    // inputs never cut ahead of already-queued flushable items waiting in FIFO order.
    const canPromptNow = idle && (
      (when === 'interrupt' && this.prompting === 0)
      || (when === 'now' && noFlushableAhead)
      || (queueEmpty && !turnHeld && (when === 'after_turn' || when === 'when_idle'))
    )
    let preparedLocal: readonly LocalAttachment[] | undefined
    let hasPrepared = false
    if (canPromptNow) {
      this.prompting++
      try {
        preparedLocal = entry.attachments?.length && prepare ? await prepare(entry.attachments) : undefined
        hasPrepared = true
        if (session.state() === 'idle') {
          await this.promptSession(session, inputId, effectiveQueueText(entry), entry.origin, preparedLocal, entry.hidden)
          return {
            landed: 'prompt',
            ...(when === 'interrupt' ? { mode: 'interrupt' as const } : (when === 'after_turn' || when === 'when_idle') ? { mode: 'queue' as const } : {}),
          }
        }
      } finally {
        this.prompting--
      }
    }
    const stillIdle = session.state() === 'idle'
    const getPrepared = async (): Promise<readonly LocalAttachment[] | undefined> => {
      if (hasPrepared) return preparedLocal
      preparedLocal = entry.attachments?.length && prepare ? await prepare(entry.attachments) : undefined
      hasPrepared = true
      return preparedLocal
    }
    if (!stillIdle && when === 'interrupt') {
      if (session.canSteer() && session.steer !== undefined) {
        const local = await getPrepared()
        const ok = await session.steer(inputId, effectiveQueueText(entry), entry.origin, local)
        if (ok) return { landed: 'steer', mode: 'interrupt', interrupted: true }
        if (session.state() === 'idle' && this.prompting === 0) {
          this.prompting++
          try {
            if (session.state() === 'idle') {
              await this.promptSession(session, inputId, effectiveQueueText(entry), entry.origin, local, entry.hidden)
              return { landed: 'prompt', mode: 'interrupt' }
            }
          } finally {
            this.prompting--
          }
        }
        if (entry.stopAndSend !== true) {
          return {
            landed: 'rejected',
            mode: 'interrupt',
            code: 'steer_rejected',
            reason: 'Agent refused mid-turn interrupt while running; use queue (after_turn/when_idle), side-channel ask, or explicit stopAndSend.',
          }
        }
      } else if (entry.stopAndSend !== true) {
        // Never silently queue or silently cancel when mid-turn interrupt is unsupported (steer=false).
        return {
          landed: 'rejected',
          mode: 'interrupt',
          code: 'E_INTERRUPT_UNSUPPORTED',
          reason: 'This agent does not support mid-turn interrupt (steer=false). Use queue (after_turn/when_idle), side-channel ask, or stopAndSend=true to stop the current turn first.',
        }
      }
      // Explicit stopAndSend path: place this interrupting input at the queue front BEFORE cancelling so any
      // synchronous `turn_ended` flush triggered inside `session.cancel()` runs THIS item ahead of older queued items.
      // Reject immediately on queue_full BEFORE cancelling so we never kill an active turn only to drop the input.
      const preEnqueued = this.enqueueFront({ ...entry, inputId, when: 'now', interruptRequested: true })
      if (preEnqueued.status === 'full') {
        return { landed: 'rejected', mode: 'interrupt', code: 'queue_full', reason: 'queue limit reached' }
      }
      if (preEnqueued.status === 'queued') {
        opts?.onQueueChanged?.()
      }
      if (session.cancel !== undefined) {
        await session.cancel()
      }
      const stillQueued = this.get(inputId)
      if (stillQueued === undefined) {
        if (this.consumeFlushed(inputId)) {
          // Already flushed synchronously by a `turn_ended` emitted during `session.cancel()`.
          return { landed: 'prompt', mode: 'interrupt', interrupted: true, stopAndSent: true }
        }
        return { landed: 'rejected', mode: 'interrupt', code: 'not_queued', reason: 'queued input was withdrawn while cancelling' }
      }
      if (session.state() === 'idle' && this.prompting === 0) {
        this.prompting++
        try {
          const target = stillQueued
          const local = await getPrepared()
          if (session.state() === 'idle') {
            if (!this.withdraw(inputId)) {
              if (this.consumeFlushed(inputId)) {
                return { landed: 'prompt', mode: 'interrupt', interrupted: true, stopAndSent: true }
              }
              return { landed: 'rejected', mode: 'interrupt', code: 'not_queued', reason: 'queued input was withdrawn before sending' }
            }
            opts?.onQueueChanged?.()
            try {
              await this.promptSession(session, inputId, effectiveQueueText(target), target.origin, local, target.hidden)
            } catch (err) {
              if (session.state() === 'idle') {
                this.items.unshift(target)
                this.revision++
                opts?.onQueueChanged?.()
              }
              throw err
            }
            return { landed: 'prompt', mode: 'interrupt', interrupted: true, stopAndSent: true }
          }
        } finally {
          this.prompting--
        }
      }
      return { landed: 'queue', mode: 'interrupt', interrupted: true, stopAndSent: true }
    }
    if (!stillIdle && when === 'now' && session.canSteer() && session.steer !== undefined) {
      const local = await getPrepared()
      const ok = await session.steer(inputId, effectiveQueueText(entry), entry.origin, local)
      if (ok) return { landed: 'steer', mode: 'interrupt', interrupted: true }
      // Turn may have ended while steer() was in flight: prompt immediately if idle and nothing flushable is ahead.
      const heldNow = opts?.isTurnHeld?.() === true
      if (session.state() === 'idle' && !this.flushing && this.prompting === 0 && this.findFirstFlushableIndex(heldNow) === -1) {
        this.prompting++
        try {
          if (session.state() === 'idle') {
            await this.promptSession(session, inputId, effectiveQueueText(entry), entry.origin, local, entry.hidden)
            return { landed: 'prompt' }
          }
        } finally {
          this.prompting--
        }
      }
    }
    if (stillIdle && when === 'interrupt') {
      const r = entry.stopAndSend === true
        ? this.enqueueFront({ ...entry, inputId, when: 'now', interruptRequested: true })
        : this.enqueue({ ...entry, inputId, when: 'now', interruptRequested: true })
      if (r.status === 'full') return { landed: 'rejected', mode: 'interrupt', code: 'queue_full', reason: 'queue limit reached' }
      return { landed: 'queue', mode: 'interrupt', ...(entry.stopAndSend === true ? { interrupted: true, stopAndSent: true } : {}) }
    }
    if (when === 'now' || when === 'after_turn' || when === 'when_idle') {
      const r = this.enqueue({ ...entry, inputId, when })
      if (r.status === 'duplicate') return { landed: 'queue', mode: 'queue' }
      if (r.status === 'full') return { landed: 'rejected', mode: 'queue', code: 'queue_full', reason: 'queue limit reached' }
      return { landed: 'queue', mode: 'queue' }
    }
    return { landed: 'rejected', code: 'unsupported', reason: `when=${when} not supported` }
  }

  /** Deliver all queued items to a now-idle session, in order, stopping on a non-idle state between turns. */
  async flush(
    session: AdapterSession,
    prepare?: AttachmentPreparer,
    opts?: { isTurnHeld?: () => boolean; onDequeued?: () => void },
  ): Promise<number> {
    if (this.flushing || this.prompting > 0) return 0
    this.flushing = true
    let count = 0
    try {
      while (session.state() === 'idle') {
        const turnHeld = opts?.isTurnHeld?.() === true
        const idx = this.findFirstFlushableIndex(turnHeld)
        if (idx === -1) break
        const next = this.items[idx]!
        const local = next.attachments?.length && prepare ? await prepare(next.attachments) : undefined
        if (session.state() !== 'idle') break
        const turnHeldAfter = opts?.isTurnHeld?.() === true
        const curIdx = this.findFirstFlushableIndex(turnHeldAfter)
        if (curIdx === -1) break
        const curNext = this.items[curIdx]!
        if (curNext.inputId !== next.inputId) {
          // Queue was mutated during async prepare (withdrawn or urgent item inserted ahead); re-evaluate cleanly.
          continue
        }
        this.items.splice(curIdx, 1)
        this.revision++
        this.markFlushed(curNext.inputId)
        // Notify listeners immediately on dequeue so UI drops the item before awaiting potentially slow adapter prompt RPCs.
        opts?.onDequeued?.()
        try {
          await this.promptSession(session, curNext.inputId, effectiveQueueText(curNext), curNext.origin, local, curNext.hidden)
        } catch (err) {
          this.recentlyFlushed.delete(curNext.inputId)
          if (session.state() === 'idle') {
            this.items.unshift(curNext)
            this.revision++
            opts?.onDequeued?.()
          }
          throw err
        }
        count++
        // small yield so the session state can update from the synchronous pump
        await Promise.resolve()
      }
      return count
    } finally {
      this.flushing = false
    }
  }
}
