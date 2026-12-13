/**
 * Chat runtime for the page: per-session event logs, live (mock) runs, message queue, drafts, per-session prefs, unread.
 * Everything persists to localStorage (one key); interrupted turns are sealed on load so nothing is stuck "running".
 * A real hub client replaces `startMockRun` with an AgentAdapter stream; the shape of the state stays the same.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Lang } from '../../data/types'
import { appendEvent, foldEvents, sealInterrupted, type AgentEvent, type ApprovalDecision, type Transcript, type UserAttachment } from '../../lib/agentEvents'
import { startMockRun, type MockRun } from '../../lib/mockAgentRun'
import type { Effort, PermissionMode } from '../../lib/agentAdapter'
import { onIdle } from '../../lib/cache'

export interface SessionPrefs { model?: string; effort: Effort; permission: PermissionMode; plan: boolean }
export interface QueuedMsg {
  id: string
  text: string
  /** Full text when `text` is a truncated 200-char preview, so inline editing never truncates long messages. */
  fullText?: string
  /** True when the queued item's body exceeded the inline transfer cap (or came from a legacy node without `text`). */
  textTruncated?: boolean
  at?: number
  attachments?: UserAttachment[]
  origin?: { kind: 'user' | 'notification' | 'automation'; source?: string }
  /** True when the user may cancel or force-send this queued input (defaults to true for both user and system items). */
  cancellable?: boolean
}
export interface Draft { text: string; attachments: UserAttachment[] }
interface Persisted { events: Record<string, AgentEvent[]>; queue: Record<string, QueuedMsg[]>; drafts: Record<string, Draft>; prefs: Record<string, SessionPrefs>; agentPrefs: Record<string, SessionPrefs>; unread: Record<string, true> }

const KEY = 'anywhereai.chat.v2'
const MAX_EVENTS = 600
const empty = (): Persisted => ({ events: {}, queue: {}, drafts: {}, prefs: {}, agentPrefs: {}, unread: {} })

export function serializeDraftForStorage(d: Draft): Draft {
  return {
    text: d.text,
    attachments: d.attachments.map((a) => {
      if (!a.preview?.startsWith('blob:')) return a
      const { preview: _p, ...rest } = a
      void _p
      return rest
    }),
  }
}

export function normalizeLoadedDraft(d: Draft): Draft {
  return {
    text: typeof d.text === 'string' ? d.text : '',
    attachments: Array.isArray(d.attachments)
      ? d.attachments.map((a) => (a.status === 'uploading' && !a.ref ? { ...a, status: 'error' as const, progress: undefined } : a))
      : [],
  }
}

/** Atomically restore a failed/rejected send into `drafts[sid]` only when the latest draft is still empty. */
export function restoreDraftInRecord(drafts: Record<string, Draft>, sid: string, fallback: Draft): Record<string, Draft> {
  if (!fallback.text.trim() && fallback.attachments.length === 0) return drafts
  const cur = drafts[sid]
  if (cur && (cur.text.trim().length > 0 || cur.attachments.length > 0)) return drafts
  return { ...drafts, [sid]: fallback }
}

function load(): Persisted {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || '{}') as Partial<Persisted>
    const events = Object.fromEntries(Object.entries(v.events ?? {}).map(([k, list]) => [k, sealInterrupted(list)]))
    const drafts = Object.fromEntries(Object.entries(v.drafts ?? {}).map(([k, d]) => [k, normalizeLoadedDraft(d)]))
    const agentPrefs = v.agentPrefs && typeof v.agentPrefs === 'object' ? v.agentPrefs : {}
    return { ...empty(), ...v, events, drafts, agentPrefs }
  } catch { return empty() }
}
export const defaultPrefs = (writes: boolean): SessionPrefs => ({ effort: 'medium', permission: writes ? 'full' : 'read', plan: false })

export interface RunTarget { kind: 'cli' | 'plain'; name: string; plainReply: (prompt: string) => string; writes: boolean; agentId?: string }

export function useChatRuns(o: { lang: Lang; activeId?: string; target: (sid: string) => RunTarget | undefined; busyElsewhere: (sid: string) => boolean; onTouch: (sid: string) => void; baseEvents: (sid: string) => AgentEvent[] }) {
  const [data, setData] = useState<Persisted>(load)
  const dataRef = useRef(data); dataRef.current = data
  const opts = useRef(o); opts.current = o
  const runs = useRef(new Map<string, MockRun>())
  const turns = useRef(new Map<string, number>())
  const [live, setLive] = useState<string[]>([])           // session ids with a running mock run (state, for rendering)

  const dirtyPersistRef = useRef(false)
  const persistNow = useCallback(() => {
    if (!dirtyPersistRef.current) return
    dirtyPersistRef.current = false
    const cur = dataRef.current
    try {
      const events = Object.fromEntries(Object.entries(cur.events).map(([k, l]) => [k, l.slice(-MAX_EVENTS)]))
      const drafts = Object.fromEntries(Object.entries(cur.drafts).filter(([, d]) => d.text || d.attachments.length).map(([k, d]) => [k, serializeDraftForStorage(d)]))
      localStorage.setItem(KEY, JSON.stringify({ ...cur, events, drafts }))
    } catch { /* storage full/unavailable: keep working in memory */ }
  }, [])

  useEffect(() => {
    dirtyPersistRef.current = true
    let cancelIdle: (() => void) | null = null
    const id = window.setTimeout(() => {
      cancelIdle = onIdle(persistNow, 1500)
    }, 600)
    return () => {
      window.clearTimeout(id)
      cancelIdle?.()
    }
  }, [data, persistNow])

  useEffect(() => {
    window.addEventListener('pagehide', persistNow)
    return () => {
      window.removeEventListener('pagehide', persistNow)
      persistNow()
    }
  }, [persistNow])

  const emit = useCallback((sid: string, ev: AgentEvent) => {
    setData((d) => {
      const notable = ev.t === 'turn.end' || ev.t === 'approval.request' || ev.t === 'question.request'
      return { ...d, events: { ...d.events, [sid]: appendEvent(d.events[sid] ?? [], ev) }, unread: notable && sid !== opts.current.activeId ? { ...d.unread, [sid]: true } : d.unread }
    })
  }, [])

  const eventsOf = useCallback((sid: string) => [...opts.current.baseEvents(sid), ...(dataRef.current.events[sid] ?? [])], [])

  const start = useCallback((sid: string, text: string, attachments?: UserAttachment[]) => {
    const tg = opts.current.target(sid); if (!tg) return
    const prefs = dataRef.current.prefs[sid] ?? (tg.agentId ? dataRef.current.agentPrefs[tg.agentId] : undefined) ?? defaultPrefs(tg.writes)
    const turn = (turns.current.get(sid) ?? foldEvents(eventsOf(sid)).turn) + 1
    turns.current.set(sid, turn)
    const now = Date.now()
    emit(sid, { t: 'user', id: `u_${now}`, text, attachments, at: now })
    opts.current.onTouch(sid)
    const run = startMockRun({
      lang: opts.current.lang, kind: tg.kind, agentName: tg.name, prompt: text, planMode: prefs.plan, turn, permission: prefs.permission, plainReply: tg.plainReply(text),
      emit: (ev) => emit(sid, ev),
      onDone: () => {
        runs.current.delete(sid); setLive((l) => l.filter((x) => x !== sid))
        const next = dataRef.current.queue[sid]?.[0]
        if (next) {
          setData((d) => ({ ...d, queue: { ...d.queue, [sid]: (d.queue[sid] ?? []).slice(1) } }))
          window.setTimeout(() => { if (!runs.current.has(sid)) start(sid, next.text, next.attachments) }, 450)
        }
      },
    })
    runs.current.set(sid, run); setLive((l) => (l.includes(sid) ? l : [...l, sid]))
  }, [emit, eventsOf])

  const send = useCallback((sid: string, text: string, attachments?: UserAttachment[]): 'started' | 'queued' => {
    if (runs.current.has(sid) || opts.current.busyElsewhere(sid)) {
      setData((d) => ({ ...d, queue: { ...d.queue, [sid]: [...(d.queue[sid] ?? []), { id: `q_${Date.now()}`, text, attachments }] } }))
      return 'queued'
    }
    start(sid, text, attachments); return 'started'
  }, [start])

  const stop = useCallback((sid: string) => { runs.current.get(sid)?.stop() }, [])
  const hasRun = useCallback((sid: string) => runs.current.has(sid), [])
  const answerApproval = useCallback((sid: string, id: string, d: ApprovalDecision) => runs.current.get(sid)?.answerApproval(id, d), [])
  const answerQuestion = useCallback((sid: string, id: string, a: Record<string, string>) => runs.current.get(sid)?.answerQuestion(id, a), [])
  const declineQuestion = useCallback((sid: string, id: string) => runs.current.get(sid)?.declineQuestion(id), [])

  const setQueue = useCallback((sid: string, f: (q: QueuedMsg[]) => QueuedMsg[]) => setData((d) => ({ ...d, queue: { ...d.queue, [sid]: f(d.queue[sid] ?? []) } })), [])
  /** Force-send a queued message: starts immediately when idle, steers natively when supported, otherwise stops the active turn and promotes the item to the front of the queue. */
  const steer = useCallback((sid: string, qid: string, editedText?: string): boolean => {
    const raw = dataRef.current.queue[sid]?.find((x) => x.id === qid); const r = runs.current.get(sid)
    if (!raw) return false
    const trimmed = editedText?.trim()
    const q = trimmed ? { ...raw, text: trimmed, fullText: trimmed } : raw
    if (!r) {
      setQueue(sid, (l) => l.filter((x) => x.id !== qid))
      start(sid, q.fullText ?? q.text, q.attachments)
      return true
    }
    if (r.steer(q.fullText ?? q.text)) {
      setQueue(sid, (l) => l.filter((x) => x.id !== qid))
      return true
    }
    // Promote the chosen queued item to the front before stopping the active turn so `onDone` sends it immediately.
    setQueue(sid, (l) => [q, ...l.filter((x) => x.id !== qid)])
    r.stop()
    return true
  }, [setQueue, start])

  const setDraft = useCallback((sid: string, dr: Draft) => setData((d) => {
    const prev = d.drafts[sid]
    if (prev && prev.text === dr.text && prev.attachments === dr.attachments) return d
    return { ...d, drafts: { ...d.drafts, [sid]: dr } }
  }), [])
  const restoreDraftIfEmpty = useCallback((sid: string, fallback: Draft) => setData((d) => {
    const nextDrafts = restoreDraftInRecord(d.drafts, sid, fallback)
    return nextDrafts === d.drafts ? d : { ...d, drafts: nextDrafts }
  }), [])
  const setPrefs = useCallback((sid: string, writes: boolean, patch: Partial<SessionPrefs>, agentId?: string) => setData((d) => {
    const base = d.prefs[sid] ?? (agentId ? d.agentPrefs[agentId] : undefined) ?? defaultPrefs(writes)
    const next: SessionPrefs = { ...base, ...patch }
    return {
      ...d,
      prefs: { ...d.prefs, [sid]: next },
      ...(agentId ? { agentPrefs: { ...d.agentPrefs, [agentId]: next } } : {}),
    }
  }), [])
  const markRead = useCallback((sid: string) => setData((d) => (d.unread[sid] ? { ...d, unread: Object.fromEntries(Object.entries(d.unread).filter(([k]) => k !== sid)) } : d)), [])
  const markResult = useCallback((sid: string, messageId: string, on: boolean) => emit(sid, { t: 'result', messageId, on, at: Date.now() }), [emit])
  const compact = useCallback((sid: string) => {
    emit(sid, { t: 'compaction', status: 'started', at: Date.now() })
    window.setTimeout(() => { emit(sid, { t: 'compaction', status: 'done', at: Date.now() }); emit(sid, { t: 'usage', used: 9000, at: Date.now() }) }, 900)
  }, [emit])

  // Stop every run when the page unmounts: a half-run with no UI would otherwise keep emitting.
  useEffect(() => () => { for (const r of runs.current.values()) r.stop() }, [])

  const transcripts = useMemo(() => {
    const m = new Map<string, Transcript>()
    for (const sid of new Set([...Object.keys(data.events)])) m.set(sid, foldEvents([...opts.current.baseEvents(sid), ...data.events[sid]]))
    return m
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data.events, o.lang])

  return { data, live, transcripts, eventsOf, send, stop, hasRun, answerApproval, answerQuestion, declineQuestion, setQueue, steer, setDraft, restoreDraftIfEmpty, setPrefs, markRead, markResult, compact }
}
