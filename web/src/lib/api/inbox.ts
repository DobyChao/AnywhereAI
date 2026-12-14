/**
 * Global "waiting on you" list for the inbox page (live mode): approvals/questions raised by any session.
 * Source: `GET /api/v1/inbox?limit=50` (bugfix contract 2026-11-22 §3.3). Own work; answers go through the
 * existing per-session endpoint `POST /api/v1/sessions/:id/answers` (lib/api/answers.ts).
 *
 * Contract notes:
 *  - The hub derives this list from durable state (restart-safe); the client only renders what it gets.
 *  - An approval without real options, or a question without question texts, cannot be answered here:
 *    it is kept as an `unknown` item (the card points at the device) instead of inventing allow/deny buttons.
 *  - Answered items disappear because the hub stops returning them; the page also hides them optimistically
 *    the moment the hub acks (the timeline event is the authority, but this screen is not the transcript).
 * Pure helpers are unit-tested by scripts/live-api.mjs.
 */
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { AgentQuestion, ApprovalOption } from '../agentEvents'
import { ApiError, isApiError } from './client'
import { hubClient } from './index'
import { useHub } from './hub'
import { AnswerTracker, IDLE, submitAnswer, type AnswerPayload, type AnswerReplyDelivery, type AnswerResult, type AnswerState } from './answers'
import { clientStream } from './clientStream'

export const INBOX_POLL_MS = 12_000
export const INBOX_LIMIT = 50

export interface InboxPending {
  sessionId: string
  agentId: string
  deviceId?: string
  requestId: string
  kind: 'approval' | 'question' | 'unknown'
  action?: string
  detail?: string
  options?: ApprovalOption[]
  questions?: AgentQuestion[]
  persistent?: boolean
  /** epoch ms */
  askedAt: number
  /** session title, so the card can say which conversation it belongs to */
  title?: string
}

const DECISIONS: readonly string[] = ['allow_once', 'allow_always', 'deny']
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined)
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

function parseOptions(raw: unknown): ApprovalOption[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: ApprovalOption[] = []
  for (const o of raw) {
    if (!isObj(o)) continue
    const id = str(o.id), kind = str(o.kind), name = str(o.name)
    if (id && kind && name && DECISIONS.includes(kind)) out.push({ id, kind: kind as ApprovalOption['kind'], name })
  }
  return out.length ? out : undefined
}

function parseQuestions(raw: unknown): AgentQuestion[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: AgentQuestion[] = []
  for (const q of raw) {
    if (!isObj(q)) continue
    const id = str(q.id), text = str(q.text)
    if (!id || !text) continue
    const options = Array.isArray(q.options)
      ? q.options.flatMap((o) => {
          if (!isObj(o)) return []
          const oid = str(o.id), label = str(o.label)
          return oid && label ? [{ id: oid, label, ...(str(o.hint) ? { hint: str(o.hint)! } : {}) }] : []
        })
      : []
    out.push({ id, text, options, ...(q.multi === true ? { multi: true } : {}), ...(q.allowOther === true ? { allowOther: true } : q.allowOther === false ? { allowOther: false } : {}), ...(q.secret === true ? { secret: true } : {}) })
  }
  return out.length ? out : undefined
}

/** Identity of a pending item across refetches: a request id is unique per session. */
export const inboxItemKey = (i: InboxPending): string => `${i.sessionId}:${i.requestId}`

/** `{items:[…]}` (or a bare array) -> validated items. Malformed entries are dropped; duplicates keep the first. */
export function parseInbox(raw: unknown): InboxPending[] {
  const list = Array.isArray(raw) ? raw : isObj(raw) && Array.isArray(raw.items) ? raw.items : null
  if (!list) return []
  const out: InboxPending[] = [], seen = new Set<string>()
  for (const it of list) {
    if (!isObj(it)) continue
    const sessionId = str(it.sessionId), requestId = str(it.requestId)
    if (!sessionId || !requestId) continue
    const askedAt = num(it.askedAt) ?? 0
    const options = parseOptions(it.options)
    const questions = parseQuestions(it.questions)
    const declared = it.kind === 'approval' || it.kind === 'question' ? it.kind : 'unknown'
    // Answerable only with the device's real payload; otherwise the card degrades to "handle it on the device".
    const kind: InboxPending['kind'] =
      declared === 'approval' && options ? 'approval'
      : declared === 'question' && questions ? 'question'
      : 'unknown'
    const item: InboxPending = {
      sessionId, requestId, kind, askedAt,
      agentId: str(it.agentId) ?? '',
      ...(str(it.deviceId) ? { deviceId: str(it.deviceId)! } : {}),
      ...(str(it.action) ? { action: str(it.action)! } : {}),
      ...(str(it.detail) ? { detail: str(it.detail)! } : {}),
      ...(options ? { options } : {}),
      ...(questions ? { questions } : {}),
      ...(it.persistent === true ? { persistent: true } : {}),
      ...(it.title !== undefined ? { title: typeof it.title === 'string' ? it.title : '' } : {}),
    }
    const key = inboxItemKey(item)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(item)
  }
  return out
}

/** Drop one answered item (the list is also refreshed, but the card must not flash back in between). */
export const removeInboxItem = (items: readonly InboxPending[], requestId: string, sessionId?: string): InboxPending[] =>
  items.filter((i) => !(i.requestId === requestId && (sessionId === undefined || i.sessionId === sessionId)))
/** Number of things waiting on you (also the page badge). */
export const inboxCount = (items: readonly InboxPending[]): number => items.length

const asErr = (e: unknown): ApiError => (isApiError(e) ? e : new ApiError('E_NETWORK', 'hub unreachable'))

export interface LiveInbox {
  data: InboxPending[]
  loading: boolean
  /** True once at least one fetch for the active hub has succeeded. */
  hydrated: boolean
  error: ApiError | null
  refresh(): Promise<void>
  count: number
}

interface InboxSnapshot { data: InboxPending[]; loading: boolean; hydrated: boolean; hubKey: string; error: ApiError | null }
const EMPTY_LIVE_INBOX: InboxPending[] = []

function reuseInboxRows(prev: readonly InboxPending[], next: readonly InboxPending[]): InboxPending[] {
  const byKey = new Map(prev.map((x) => [inboxItemKey(x), x]))
  let same = prev.length === next.length
  const out = next.map((n, i) => {
    const p = byKey.get(inboxItemKey(n))
    const keep = p !== undefined && JSON.stringify(p) === JSON.stringify(n) ? p : n
    if (same && prev[i] !== keep) same = false
    return keep
  })
  return same ? (prev as InboxPending[]) : out
}

class LiveInboxStore {
  private snap: InboxSnapshot = { data: EMPTY_LIVE_INBOX, loading: false, hydrated: false, hubKey: '', error: null }
  private readonly subs = new Set<() => void>()
  private refs = 0
  private key = ''
  private teardown: (() => void) | null = null
  private inflight: Promise<void> | null = null
  private again = false
  private everLoaded = false
  private pushTimer: number | null = null
  private lastAt = 0

  getSnapshot = (): InboxSnapshot => this.snap
  subscribe = (fn: () => void): (() => void) => { this.subs.add(fn); return () => { this.subs.delete(fn) } }
  private set(next: InboxSnapshot): void { this.snap = next; for (const fn of [...this.subs]) fn() }

  acquire(key: string): () => void {
    this.refs++
    if (this.key !== key) { this.stop(); this.key = key; this.start() }
    else if (this.teardown === null) this.start()
    return () => { this.refs--; if (this.refs <= 0) { this.refs = 0; this.stop(); this.key = '' } }
  }

  private start(): void {
    this.everLoaded = false
    this.set({ data: EMPTY_LIVE_INBOX, loading: true, hydrated: false, hubKey: this.key, error: null })
    void this.load()
    // Poll even when the window is hidden: a pending request is exactly when a reminder must fire (the desktop shell also
    // disables Chromium's background timer throttling for this reason). Coming back to the window refreshes immediately.
    const poll = window.setInterval(() => { void this.load({ silent: true }) }, INBOX_POLL_MS)
    const onVisible = () => { if (document.visibilityState !== 'hidden' && Date.now() - this.lastAt > INBOX_POLL_MS) void this.load({ silent: true }) }
    document.addEventListener('visibilitychange', onVisible)
    // The badge must not wait for the 12 s poll: the global mux already carries every session event, so a request being
    // raised/resolved anywhere triggers one immediate (debounced) refetch. Polling stays as a fallback/reconciler.
    const stream = clientStream()
    let last = stream.state
    const offFrames = stream.subscribe((frame) => {
      const m = frame.msg
      if (m.type !== 'event') return
      const k = m.event.kind
      if (k !== 'app_request' && k !== 'app_resolved' && k !== 'app_answered' && k !== 'app_request_cancelled') return
      this.schedule()
    })
    const offReset = stream.subscribeReset(() => this.schedule(800))
    const offState = stream.onState((st) => {
      if (st === 'live' && last !== 'live' && stream.shouldReconcileRest()) this.schedule(800)
      last = st
    })
    this.teardown = () => {
      window.clearInterval(poll)
      document.removeEventListener('visibilitychange', onVisible)
      offFrames(); offReset(); offState()
      if (this.pushTimer !== null) { window.clearTimeout(this.pushTimer); this.pushTimer = null }
    }
  }

  private stop(): void {
    this.teardown?.(); this.teardown = null
    this.inflight = null; this.again = false
    this.everLoaded = false
    if (this.snap.data.length || this.snap.loading || this.snap.hydrated || this.snap.hubKey !== '' || this.snap.error) this.set({ data: EMPTY_LIVE_INBOX, loading: false, hydrated: false, hubKey: '', error: null })
  }

  private schedule(delayMs = 120): void {
    if (this.pushTimer !== null) return
    this.pushTimer = window.setTimeout(() => { this.pushTimer = null; void this.load({ silent: true }) }, delayMs)
  }

  load = async (opts: { silent?: boolean } = {}): Promise<void> => {
    if (this.key === '') return
    if (this.inflight) { this.again = true; return this.inflight }
    const key = this.key
    if (!opts.silent && !this.everLoaded && !this.snap.loading) this.set({ ...this.snap, loading: true })
    const run = (async () => {
      try {
        const r = await hubClient.get<unknown>(`/api/v1/inbox?limit=${INBOX_LIMIT}`)
        if (this.key !== key) return
        const next = reuseInboxRows(this.snap.data, parseInbox(r))
        const unchanged = next === this.snap.data
        this.everLoaded = true; this.lastAt = Date.now()
        if (!unchanged || this.snap.loading || !this.snap.hydrated || this.snap.hubKey !== key || this.snap.error) this.set({ data: unchanged ? this.snap.data : next, loading: false, hydrated: true, hubKey: key, error: null })
      } catch (e) {
        if (this.key !== key) return
        const err = asErr(e)
        if (!this.everLoaded || this.snap.error?.code !== err.code) this.set({ ...this.snap, loading: false, hydrated: this.everLoaded, hubKey: key, error: err })
      }
    })()
    this.inflight = run
    await run
    this.inflight = null
    if (this.again) { this.again = false; await this.load({ silent: true }) }
  }
}

const liveInboxStore = new LiveInboxStore()

/**
 * Shared live-mode pending list (`useSyncExternalStore`, so Shell / StoreProvider / LiveInbox share one poll & SSE trigger).
 * Inert in demo mode (no hub): empty list, no error, no fetch.
 */
export function useLiveInbox(): LiveInbox {
  const hub = useHub()
  const key = hub ? `${hub.url}\u0000${hub.token}` : ''
  useEffect(() => (key ? liveInboxStore.acquire(key) : undefined), [key])
  const snap = useSyncExternalStore(liveInboxStore.subscribe, liveInboxStore.getSnapshot)
  const refresh = useCallback(() => liveInboxStore.load(), [])
  const live = key !== ''
  const sameHub = live && snap.hubKey === key
  const data = sameHub ? snap.data : EMPTY_LIVE_INBOX
  return { data, loading: live ? (sameHub ? snap.loading : true) : false, hydrated: sameHub ? snap.hydrated : false, error: sameHub ? snap.error : null, refresh, count: data.length }
}

/* ---------------- answering from the inbox ---------------- */

export interface InboxAnswerMeta {
  reply?: AnswerReplyDelivery
}

export interface InboxAnswers {
  /** Answer state of one pending item (request ids are only unique within a session, so the key is session + request). */
  stateOf(item: Pick<InboxPending, 'sessionId' | 'requestId'>): AnswerState
  submit(item: InboxPending, p: AnswerPayload): Promise<AnswerResult | null>
  /** Refetch the list and report whether the request is still pending (hub truth, not the local ack). */
  recheck(item: InboxPending): Promise<boolean>
}

/** Pure controller backing `useInboxAnswers`, testable directly without React. */
export function createInboxAnswerController(opts: {
  client: Pick<typeof hubClient, 'post' | 'get'>
  onAnswered: (item: InboxPending, meta?: InboxAnswerMeta) => void
  onChange?: () => void
  tracker?: AnswerTracker
}): InboxAnswers {
  const tr = opts.tracker ?? new AnswerTracker()
  const keyOf = (item: Pick<InboxPending, 'sessionId' | 'requestId'>) => `${item.sessionId}\u0000${item.requestId}`
  const bump = () => opts.onChange?.()

  const submit = async (item: InboxPending, p: AnswerPayload): Promise<AnswerResult | null> => {
    const k = keyOf(item)
    const b = tr.begin(k, p)
    if (b.duplicate) return null
    bump()
    let out: AnswerResult | null = null
    try {
      const r = await submitAnswer(opts.client, item.sessionId, item.requestId, p, b.key)
      if (r.accepted) {
        tr.ack(k, r.reply)
        out = r
        opts.onAnswered(item, r.reply ? { reply: r.reply } : undefined)
      } else {
        tr.fail(k, new ApiError('E_CONFLICT', 'the device no longer has this request', 409))
      }
    } catch (e) {
      tr.fail(k, e)
    }
    bump()
    return out
  }

  const recheck = async (item: InboxPending): Promise<boolean> => {
    const k = keyOf(item)
    tr.recheck(k); bump()
    let still = true
    try {
      const r = await opts.client.get<unknown>(`/api/v1/inbox?limit=${INBOX_LIMIT}`)
      const list = parseInbox(r)
      still = list.some((i) => i.requestId === item.requestId && i.sessionId === item.sessionId)
      if (!still) opts.onAnswered(item)
    } catch { still = true }
    tr.rechecked(k, still); bump()
    return still
  }

  return { stateOf: (item) => tr.get(keyOf(item)) ?? IDLE, submit, recheck }
}

/**
 * Answer one inbox item through the same per-session answer API the chat dock uses, with the same idempotency rules.
 * `onAnswered` fires only after the hub acks (202) — receiving `{ reply }` so the UI can warn when `reply === 'failed'`.
 */
export function useInboxAnswers(onAnswered: (item: InboxPending, meta?: InboxAnswerMeta) => void): InboxAnswers {
  const [, bump] = useState(0)
  const answeredRef = useRef(onAnswered); answeredRef.current = onAnswered
  const ctrlRef = useRef<InboxAnswers | null>(null)
  if (!ctrlRef.current) {
    ctrlRef.current = createInboxAnswerController({
      client: hubClient,
      onAnswered: (item, meta) => answeredRef.current(item, meta),
      onChange: () => bump((n) => n + 1),
    })
  }
  return ctrlRef.current
}
