/**
 * Live data hooks. Return the shapes the UI already uses (Device / Agent / Session / AgentEvent) so pages need no new types.
 * Lists use stale-while-revalidate (lib/cache.ts `useCached`) keyed by hub; the open session folds a snapshot + SSE tail.
 * All hooks are inert (no fetch, empty data) when no hub is configured.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Agent, AgentPreferences, Device, ProjectBoard, ProjectStatus, ProjectView, Session, Source } from '../../data/types'
import type { InfoSource } from '../../lib/api/sources'
import type { AgentEvent, Transcript } from '../../lib/agentEvents'
import { invalidate, keysByPrefix, put, snapshot, useCached } from '../../lib/cache'
import { getHub, hubClient, hubKey, stableHubKey, useHub } from '../../lib/api'
import { invalidateAgentCatalog } from '../../lib/api/catalog'
import { ApiError, isApiError } from '../../lib/api/client'
import { AnswerTracker, IDLE, submitAnswer, type AnswerPayload, type AnswerState } from '../../lib/api/answers'
import type { PendingRequestSummary } from '../../../../packages/protocol/src/recovery.ts'
import { mapAgent, mapDevice, mapProjectBoard, mapSession, parseProjectsResponse, parseTasks, wireAgentId, type HubAgent, type HubDevice, type MappedSession, type MappedTask } from '../../lib/api/mappers'
import { isVisibleLiveSession, patchCachedSessionMeta, removeCachedSession, sessionAnswerKey, stripHeavySessionListFields } from './liveSessionHelpers'
export { isVisibleLiveSession, patchCachedSessionMeta, removeCachedSession, sessionAnswerKey, stripHeavySessionListFields }
import type { DeliverResult, SessionEvent, SessionMeta, SessionQueueState } from '../../lib/api/protocol'
import type { InputAttachment } from '../../../../packages/protocol/src/deliver.ts'
import type { ConnState } from '../../lib/api/stream'
import { clientStream, type ClientStreamState } from '../../lib/api/clientStream'
import { onNativeAppState } from '../../lib/native'
import { ensureOpeningBlock, ensureSnapshot, hydrateFromCache, revealOlder, storeEnsure, storeGet, storeOptimisticQueue, storeSetMeta, storeSetQueue, storeView, subscribeSession } from './sessionStore'

const REFRESH_DEGRADED_MS = 15_000
const REFRESH_LIVE_MS = 45_000
function useInterval(fn: () => void, ms: number, on: boolean) {
  const ref = useRef(fn); ref.current = fn
  useEffect(() => {
    if (!on) return
    const id = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return
      ref.current()
    }, ms)
    return () => window.clearInterval(id)
  }, [ms, on])
}

type RefreshFn = (opts?: { coalesceMs?: number }) => Promise<void>
interface SharedFeed { refreshers: Set<{ current: RefreshFn }>; stop: () => void }
const sharedFeeds = new Map<string, SharedFeed>()
/**
 * One subscription per `feedKey` no matter how many components mount the same live hook (the store, chat, inbox,
 * docs, settings and every card used to each hold their own SSE listeners, poll timer and cache patcher). The feed
 * starts with the first mounted instance and stops with the last; `refresh` calls any live instance's refresh (they
 * all refresh the same cache key, and `put` notifies every instance).
 */
function useSharedFeed(feedKey: string | null, refresh: RefreshFn, setup: (refresh: RefreshFn) => () => void): void {
  const ref = useRef(refresh); ref.current = refresh
  const setupRef = useRef(setup); setupRef.current = setup
  useEffect(() => {
    if (feedKey === null) return
    let feed = sharedFeeds.get(feedKey)
    if (feed === undefined) {
      const refreshers = new Set<{ current: RefreshFn }>()
      const call: RefreshFn = (o) => {
        const first = refreshers.values().next().value as { current: RefreshFn } | undefined
        return first ? first.current(o) : Promise.resolve()
      }
      const created: SharedFeed = { refreshers, stop: () => {} }
      sharedFeeds.set(feedKey, created)
      refreshers.add(ref)
      created.stop = setupRef.current(call)
      feed = created
    } else {
      feed.refreshers.add(ref)
    }
    const mine = feed
    return () => {
      mine.refreshers.delete(ref)
      if (mine.refreshers.size === 0) {
        mine.stop()
        if (sharedFeeds.get(feedKey) === mine) sharedFeeds.delete(feedKey)
      }
    }
  }, [feedKey])
}

/** Map a cached raw list once per raw array reference, shared by every hook instance (stable output identity). */
function useSharedMap<R extends object, T>(raw: R[], cache: WeakMap<R[], T[]>, map: (r: R) => T): T[] {
  let out = cache.get(raw)
  if (out === undefined) { out = raw.map(map); cache.set(raw, out) }
  return out
}

/** Shared empty list so `data` keeps one identity (and the WeakMap-backed mappers one entry) before the first fetch. */
const EMPTY_LIST: never[] = []
export interface LiveList<T> { data: T[]; loading: boolean; refreshing: boolean; error: ApiError | null; refresh: (opts?: { coalesceMs?: number }) => Promise<void> }
const asErr = (e: unknown): ApiError | null => (e == null ? null : isApiError(e) ? e : new ApiError('E_NETWORK', 'hub unreachable'))

function useLiveList<R, T>(
  name: string,
  path: string,
  pick: (r: R) => T[],
  opts: { persist?: boolean; skipRefreshOnCursorReplay?: boolean; staggerMs?: number } = {},
): LiveList<T> {
  const { persist = false, skipRefreshOnCursorReplay = true, staggerMs = 0 } = opts
  const hub = useHub(); const on = hub !== null
  const cacheKey = `live:${hubKey(hub)}:${name}`
  const persistKey = persist && on ? `live:${stableHubKey(hub)}:${name}` : undefined
  const c = useCached<T[]>(cacheKey, async () => pick(await hubClient.get<R>(path)), { ttl: 8_000, persist: persist && on, persistKey, enabled: on })
  useSharedFeed(on ? `list:${cacheKey}` : null, c.refresh, (refreshShared) => {
    const pollId = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return
      const live = clientStream().state === 'live'
      void refreshShared({ coalesceMs: live ? REFRESH_LIVE_MS - 5_000 : REFRESH_DEGRADED_MS - 3_000 })
    }, REFRESH_DEGRADED_MS)
    const c = { refresh: refreshShared }
    const stream = clientStream()
    let prev = stream.state
    let staggerTimer: number | null = null
    const scheduleStaggered = (coalesceMs: number) => {
      if (staggerMs <= 0) { void c.refresh({ coalesceMs }); return }
      if (staggerTimer !== null) return
      const jitter = Math.floor(Math.random() * 250)
      staggerTimer = window.setTimeout(() => {
        staggerTimer = null
        void c.refresh({ coalesceMs })
      }, staggerMs + jitter)
    }
    const offState = stream.onState((st) => {
      if (st === 'live' && prev !== 'live') {
        // When SSE reconnected with a valid replay cursor (`?after=`) across a short disconnect, the hub already
        // streamed all missed presence/meta/event/project/inbox frames: skip the redundant REST thundering herd.
        if (!(skipRefreshOnCursorReplay && !stream.shouldReconcileRest())) {
          scheduleStaggered(1_500)
        }
      }
      prev = st
    })
    const offReset = stream.subscribeReset(() => { scheduleStaggered(0) })
    const onForeground = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      if (skipRefreshOnCursorReplay && stream.cursor && stream.state !== 'offline') return
      scheduleStaggered(0)
    }
    const onVisible = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') onForeground()
    }
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible)
    if (typeof window !== 'undefined') window.addEventListener('pageshow', onForeground)
    const offNative = onNativeAppState((active) => { if (active) onForeground() })
    return () => {
      window.clearInterval(pollId)
      offState()
      offReset()
      offNative()
      if (staggerTimer !== null) window.clearTimeout(staggerTimer)
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible)
      if (typeof window !== 'undefined') window.removeEventListener('pageshow', onForeground)
    }
  })
  const refresh = useCallback((o?: { coalesceMs?: number }) => c.refresh(o), [c.refresh])
  return { data: c.data ?? (EMPTY_LIST as T[]), loading: on && c.data === undefined && !c.error, refreshing: c.refreshing, error: asErr(c.error), refresh }
}

const visibleDevices = new WeakMap<HubDevice[], Device[]>()
/** Devices incl. revoked ones are filtered out (the hub keeps them for audit). Refreshes immediately on SSE `device_presence`. */
export function useLiveDevices(): LiveList<Device> & { raw: HubDevice[] } {
  const l = useLiveList<{ devices: HubDevice[] }, HubDevice>('devices', '/api/v1/devices', (r) => r.devices, { persist: true, staggerMs: 100 })
  const hub = useHub()
  useSharedFeed(hub ? `devices-presence:${hubKey(hub)}` : null, l.refresh, (refresh) =>
    clientStream().subscribePresence(() => { void refresh({ coalesceMs: 1_500 }) }))
  let data = visibleDevices.get(l.data)
  if (data === undefined) { data = l.data.filter((d) => !d.revoked).map(mapDevice); visibleDevices.set(l.data, data) }
  return { ...l, data, raw: l.data }
}
const mappedAgents = new WeakMap<HubAgent[], Agent[]>()
export function useLiveAgents(): LiveList<Agent> {
  const l = useLiveList<{ agents: HubAgent[] }, HubAgent>('agents', '/api/v1/agents', (r) => r.agents.filter((a) => a.botStatus !== 'deleted'), { persist: true, staggerMs: 250 })
  const hub = useHub()
  useSharedFeed(hub ? `agents-presence:${hubKey(hub)}` : null, l.refresh, (refresh) => {
    const stream = clientStream()
    const offPresence = stream.subscribePresence(() => { void refresh({ coalesceMs: 1_500 }) })
    const offPrefs = stream.subscribeAgentPreferences(() => { void refresh({ coalesceMs: 400 }) })
    const offBots = stream.subscribeBots(() => { void refresh({ coalesceMs: 250 }) })
    return () => { offPresence(); offPrefs(); offBots() }
  })
  return { ...l, data: useSharedMap(l.data, mappedAgents, mapAgent) }
}

/** Optimistically drop a deleted Bot from the cached agents list immediately after `DELETE /api/v1/bots/:id` succeeds. */
export function removeCachedBotAgent(wireId: string, deviceId?: string | null): void {
  const hub = getHub()
  if (!hub || !wireId) return
  const key = `live:${hubKey(hub)}:agents`
  const persistKey = `live:${stableHubKey(hub)}:agents`
  const cur = snapshot<HubAgent[]>(key, persistKey)
  if (!cur) return
  const next = cur.value.filter((a) => {
    const isMatch = a.botId === wireId || (a.id === wireId && (!deviceId || !a.deviceId || a.deviceId === deviceId || a.kind === 'server-bot'))
    return !isMatch
  })
  if (next.length !== cur.value.length) {
    put(key, next, persistKey)
  }
}

/** Optimistically drop a permanently deleted project from every cached `projects:*` list variant and drop its board cache. */
export function removeCachedProject(projectId: string): void {
  const hub = getHub()
  if (!hub || !projectId) return
  const hk = hubKey(hub)
  const shk = stableHubKey(hub)
  const prefix = `live:${hk}:projects:`
  for (const key of keysByPrefix(prefix)) {
    const suffix = key.slice(prefix.length)
    const persistKey = `live:${shk}:projects:${suffix}`
    const cur = snapshot<ProjectView[]>(key, persistKey)
    if (!cur) continue
    const next = cur.value.filter((p) => p.id !== projectId)
    if (next.length !== cur.value.length) {
      put(key, next, persistKey)
    }
  }
  invalidate(`live:${hk}:project-board:${projectId}`, `live:${shk}:project-board:${projectId}`)
}

export interface RecheckAgentResult {
  deviceId: string
  agentId: string
  changed: boolean
  agent?: {
    id: string
    state: string
    loginHint?: string
    loginCommand?: string
    resumeCommand?: string
    capabilities?: HubAgent['capabilities']
  }
}

/** Trigger an immediate CLI sign-in / readiness re-probe on the agent's device and sync the agents cache. */
export async function recheckAgentAuth(agentId: string, deviceId?: string | null): Promise<RecheckAgentResult> {
  const wire = deviceId ? wireAgentId(deviceId, agentId) : (agentId.includes(':') ? agentId.slice(agentId.indexOf(':') + 1) : agentId)
  const qs = deviceId ? `?deviceId=${encodeURIComponent(deviceId)}` : ''
  const res = await hubClient.post<RecheckAgentResult>(
    `/api/v1/agents/${encodeURIComponent(wire)}/recheck${qs}`,
    {},
    { timeoutMs: 25_000, retries: 0 },
  )
  if (res.changed || res.agent?.state === 'ready') {
    invalidateAgentCatalog(wire, res.deviceId ?? deviceId)
  }
  const hub = getHub()
  if (hub && res.agent) {
    const key = `live:${hubKey(hub)}:agents`
    const cur = snapshot<HubAgent[]>(key)
    if (cur) {
      const targetDevice = res.deviceId ?? deviceId ?? undefined
      let touched = false
      const next = cur.value.map((row) => {
        if (row.id !== wire || (targetDevice && row.deviceId !== targetDevice)) return row
        touched = true
        return {
          ...row,
          state: res.agent!.state,
          ...(res.agent!.loginHint ? { loginHint: res.agent!.loginHint } : {}),
          ...(res.agent!.loginCommand ? { loginCommand: res.agent!.loginCommand } : {}),
          ...(res.agent!.resumeCommand ? { resumeCommand: res.agent!.resumeCommand } : {}),
          ...(res.agent!.capabilities ? { capabilities: res.agent!.capabilities } : {}),
        }
      })
      if (touched) put(key, next)
    }
  }
  return res
}

export interface AgentPreferencePatch {
  permissionMode?: 'read' | 'write' | 'full' | null
  modeId?: string | null
  model?: string | null
  effort?: string | null
}

/** Optimistically update one agent's cached preferences so opening a new DraftSession immediately reflects them. */
export function patchCachedAgentPreferences(
  hk: string,
  deviceId: string,
  agentId: string,
  patch: AgentPreferencePatch,
): boolean {
  const key = `live:${hk}:agents`
  const cur = snapshot<HubAgent[]>(key)
  if (!cur) return false
  const wire = wireAgentId(deviceId, agentId)
  const idx = cur.value.findIndex((a) => a.deviceId === deviceId && a.id === wire)
  if (idx < 0) return false
  const prev = cur.value[idx]!
  const prevPref = prev.preferences ?? {}
  const nextPerm = patch.permissionMode === undefined ? prevPref.permissionMode : (patch.permissionMode ?? undefined)
  let nextModeId: string | undefined
  if (patch.modeId !== undefined) {
    nextModeId = patch.modeId ?? undefined
  } else if (patch.permissionMode !== undefined && patch.permissionMode !== prevPref.permissionMode) {
    nextModeId = undefined
  } else {
    nextModeId = prevPref.modeId
  }
  const nextModel = patch.model === undefined ? prevPref.model : (patch.model ?? undefined)
  const nextEffort = patch.effort === undefined ? prevPref.effort : (patch.effort ?? undefined)
  const hasPref = Boolean(nextPerm || nextModeId || nextModel || nextEffort)
  const nextPrefs: AgentPreferences | undefined = hasPref
    ? {
        ...(nextPerm ? { permissionMode: nextPerm } : {}),
        ...(nextModeId ? { modeId: nextModeId } : {}),
        ...(nextModel ? { model: nextModel } : {}),
        ...(nextEffort ? { effort: nextEffort } : {}),
        updatedAt: Date.now(),
      }
    : undefined
  const next = cur.value.slice()
  next[idx] = {
    ...prev,
    ...(nextPerm ? { defaultPermission: nextPerm } : {}),
    preferences: nextPrefs,
  }
  put(key, next)
  return true
}

/** Persist per-agent session defaults (`PATCH /api/v1/agents/:id/preferences`) and sync the local agents cache. */
export async function patchAgentPreferences(
  agentId: string,
  deviceId: string,
  patch: AgentPreferencePatch,
): Promise<AgentPreferences | null> {
  const hub = getHub()
  if (!hub) return null
  const wire = wireAgentId(deviceId, agentId)
  const hk = hubKey(hub)
  patchCachedAgentPreferences(hk, deviceId, wire, patch)
  const r = await hubClient.patch<{ preferences?: AgentPreferences }>(
    `/api/v1/agents/${encodeURIComponent(wire)}/preferences?deviceId=${encodeURIComponent(deviceId)}`,
    patch,
  )
  if (r?.preferences) {
    patchCachedAgentPreferences(hk, deviceId, wire, {
      permissionMode: r.preferences.permissionMode ?? null,
      modeId: r.preferences.modeId ?? null,
      model: r.preferences.model ?? null,
      effort: r.preferences.effort ?? null,
    })
    return r.preferences
  }
  return null
}
/**
 * Optimistically reflect committed turn/session lifecycle SSE events in `live:<hk>:sessions` immediately so
 * foreground lists on any tab (Home / Inbox / Chat) never wait for a follow-up REST poll. Authoritative `meta`
 * frames arriving immediately afterwards overwrite with full server truth.
 */
export function patchCachedSessionLifecycle(hk: string, event: SessionEvent, persistKey?: string): boolean {
  // Only root agent turns drive session state & lastAt; subagent/child-bot turns must never mutate the parent session.
  // (Subagent `app_request` still blocks on the user, matching Hub `derive.ts`.)
  if (Array.isArray(event.agentPath) && event.agentPath.length > 0 && event.kind !== 'app_request') {
    return true
  }
  let nextState: SessionMeta['state'] | null = null
  if (event.kind === 'turn_started') nextState = 'running'
  else if (event.kind === 'app_request') nextState = 'waiting_user'
  else if (event.kind === 'turn_ended' || event.kind === 'exited') nextState = 'idle'
  else return false
  const key = `live:${hk}:sessions`
  const cur = snapshot<SessionMeta[]>(key, persistKey)
  if (!cur) return false
  const idx = cur.value.findIndex((s) => s.id === event.sessionId)
  if (idx < 0) return false
  const prev = cur.value[idx]!
  if (event.kind === 'turn_ended' && prev.workingMode === 'monitoring') return true
  const nextLastAt = Math.max(prev.lastAt ?? 0, event.receivedAt ?? 0)
  if (prev.state === nextState && nextLastAt === prev.lastAt) return true
  const next = cur.value.slice()
  const updated: SessionMeta = { ...prev, state: nextState, lastAt: nextLastAt }
  if (event.kind === 'exited') delete updated.workingMode
  next[idx] = updated
  put(key, next, persistKey ?? true)
  return true
}

const mappedSessions = new WeakMap<SessionMeta[], Session[]>()
export function useLiveSessions(): LiveList<Session> {
  const l = useLiveList<{ sessions: SessionMeta[] }, SessionMeta>(
    'sessions',
    '/api/v1/sessions?limit=100',
    (r) => r.sessions.filter(isVisibleLiveSession).map(stripHeavySessionListFields),
    { persist: true, skipRefreshOnCursorReplay: true },
  )
  const hub = useHub()
  const hk = hub ? hubKey(hub) : null
  // One patcher per hub: each SSE meta/lifecycle frame is applied to the cache once, not once per mounted instance.
  useSharedFeed(hk !== null ? `sessions-patch:${hk}` : null, l.refresh, (refresh) => {
    const stream = clientStream()
    const persistKey = `live:${stableHubKey(hub)}:sessions`
    let due: number | null = null
    const schedule = () => {
      if (due !== null) return
      due = window.setTimeout(() => { due = null; void refresh({ coalesceMs: 1_500 }) }, 300)
    }
    const offFrames = stream.subscribe((frame) => {
      const m = frame.msg
      if (m.type === 'session_deleted') {
        removeCachedSession(hk!, m.sessionId, persistKey)
        return
      }
      if (m.type === 'meta') {
        const patched = patchCachedSessionMeta(hk!, m.session, persistKey)
        if (!patched) schedule()
        return
      }
      if (m.type === 'event' && (m.event.kind === 'turn_started' || m.event.kind === 'turn_ended' || m.event.kind === 'exited' || m.event.kind === 'app_request' || m.event.kind === 'app_resolved')) {
        const patched = patchCachedSessionLifecycle(hk!, m.event, persistKey)
        if (!patched) schedule()
      }
    })
    const offProjects = stream.subscribeProjects((ev) => {
      if (ev.type === 'project_deleted') removeCachedProject(ev.projectId)
      schedule()
    })
    const offBots = stream.subscribeBots(schedule)
    const offPresence = stream.subscribePresence((frame) => {
      if (frame.online) schedule()
    })
    return () => { offFrames(); offProjects(); offBots(); offPresence(); if (due !== null) window.clearTimeout(due) }
  })
  return { ...l, data: useSharedMap(l.data, mappedSessions, mapSession) }
}
export function useLiveTasks(): LiveList<MappedTask> {
  const l = useLiveList<{ tasks: unknown[] }, MappedTask>('tasks', '/api/v1/tasks?limit=100', (r) => parseTasks(r), { persist: true, staggerMs: 1_400 })
  const hub = useHub()
  useSharedFeed(hub ? `tasks-frames:${hubKey(hub)}` : null, l.refresh, (refresh) => {
    let due: number | null = null
    const off = clientStream().subscribe((frame) => {
      const m = frame.msg
      if (m.type === 'meta') {
        if (!isVisibleLiveSession(m.session)) return
      } else if (!(m.type === 'event' && (m.event.kind === 'turn_started' || m.event.kind === 'turn_ended'))) {
        return
      }
      if (due !== null) return
      due = window.setTimeout(() => { due = null; void refresh({ coalesceMs: 1_500 }) }, 300)
    })
    return () => { off(); if (due !== null) window.clearTimeout(due) }
  })
  return l
}
/** Home/settings show the same real metadata as the Sources page; no connector simulations. */
export function useLiveSources(): LiveList<Source> {
  const l = useLiveList<{ sources: InfoSource[] }, InfoSource>('sources', '/api/v1/sources', (r) => r.sources, { staggerMs: 1_800 })
  return { ...l, data: useMemo(() => l.data.map((s): Source => ({
    id: s.id, name: s.name, kind: 'protocol',
    state: s.state === 'fresh' ? 'ok' : s.state === 'error' ? 'error' : s.state === 'paused' ? 'off' : 'quiet',
    last: s.lastReceivedAt ? new Date(s.lastReceivedAt).toISOString() : '', perDay: s.events24h,
    screening: false,
  })), [l.data]) }
}

export function useLiveProjects(opts?: { status?: ProjectStatus | 'all'; deviceId?: string; includeStats?: boolean }): LiveList<ProjectView> {
  const status = opts?.status ?? 'active'
  const deviceId = opts?.deviceId
  const includeStats = opts?.includeStats ?? true
  const qs = new URLSearchParams()
  if (status) qs.set('status', status)
  if (deviceId) qs.set('device_id', deviceId)
  if (includeStats) qs.set('include_stats', 'true')
  const query = qs.toString()
  const path = query ? `/api/v1/projects?${query}` : '/api/v1/projects'
  const l = useLiveList<unknown, ProjectView>(`projects:${query}`, path, (r) => parseProjectsResponse(r), { persist: true, staggerMs: 400 })
  const hub = useHub()
  useSharedFeed(hub ? `projects-frames:${hubKey(hub)}:${query}` : null, l.refresh, (refresh) => {
    const stream = clientStream()
    let due: number | null = null
    const schedule = () => {
      if (due !== null) return
      due = window.setTimeout(() => { due = null; void refresh({ coalesceMs: 1_500 }) }, 200)
    }
    const offProjects = stream.subscribeProjects((ev) => {
      if (ev.type === 'project_deleted') removeCachedProject(ev.projectId)
      schedule()
    })
    const offBots = stream.subscribeBots(schedule)
    const offPresence = stream.subscribePresence(schedule)
    const offFrames = stream.subscribe((frame) => {
      const m = frame.msg
      if (m.type === 'meta') {
        if (!isVisibleLiveSession(m.session)) return
      } else if (!(m.type === 'event' && (m.event.kind === 'turn_started' || m.event.kind === 'turn_ended' || m.event.kind === 'exited' || m.event.kind === 'app_request' || m.event.kind === 'app_resolved'))) {
        return
      }
      schedule()
    })
    return () => {
      offProjects()
      offBots()
      offPresence()
      offFrames()
      if (due !== null) window.clearTimeout(due)
    }
  })
  return l
}

export interface LiveProjectBoard {
  data: ProjectBoard | null
  loading: boolean
  refreshing: boolean
  error: ApiError | null
  refresh: () => Promise<void>
}

export function useLiveProjectBoard(projectId: string | undefined, enabled = true): LiveProjectBoard {
  const hub = useHub()
  const on = hub !== null && Boolean(projectId) && enabled
  const c = useCached<ProjectBoard | null>(
    `live:${hubKey(hub)}:project-board:${projectId ?? ''}`,
    async () => (projectId ? mapProjectBoard(await hubClient.get<unknown>(`/api/v1/projects/${encodeURIComponent(projectId)}/board`)) : null),
    {
      ttl: 6_000,
      persist: on,
      persistKey: on ? `live:${stableHubKey(hub)}:project-board:${projectId ?? ''}` : undefined,
      enabled: on,
    },
  )
  useInterval(() => {
    const live = clientStream().state === 'live'
    void c.refresh({ coalesceMs: live ? REFRESH_LIVE_MS - 5_000 : REFRESH_DEGRADED_MS - 3_000 })
  }, REFRESH_DEGRADED_MS, on)
  useEffect(() => {
    if (!on || !projectId) return
    const stream = clientStream()
    let prev = stream.state
    let due: number | null = null
    const schedule = () => {
      if (due !== null) return
      due = window.setTimeout(() => { due = null; void c.refresh({ coalesceMs: 1_500 }) }, 220)
    }
    const offState = stream.onState((st) => {
      if (st === 'live' && prev !== 'live' && stream.shouldReconcileRest()) {
        if (due === null) {
          due = window.setTimeout(() => { due = null; void c.refresh({ coalesceMs: 2_500 }) }, 600)
        }
      }
      prev = st
    })
    const offReset = stream.subscribeReset(() => { void c.refresh({ coalesceMs: 2_500 }) })
    const offPresence = stream.subscribePresence(schedule)
    const offProjects = stream.subscribeProjects((ev) => {
      if (ev.projectId === projectId && ev.type !== 'project_deleted') schedule()
    })
    const offFrames = stream.subscribe((frame) => {
      const m = frame.msg
      if (m.type === 'meta') {
        if (!isVisibleLiveSession(m.session)) return
      } else if (!(m.type === 'event' && (m.event.kind === 'turn_started' || m.event.kind === 'turn_ended' || m.event.kind === 'exited' || m.event.kind === 'app_request' || m.event.kind === 'app_resolved'))) {
        return
      }
      schedule()
    })
    return () => {
      offState(); offReset(); offPresence(); offProjects(); offFrames()
      if (due !== null) window.clearTimeout(due)
    }
  }, [on, projectId, c.refresh])
  const refresh = useCallback(() => c.refresh(), [c.refresh])
  return {
    data: c.data ?? null,
    loading: on && c.data === undefined && !c.error,
    refreshing: c.refreshing,
    error: asErr(c.error),
    refresh,
  }
}

/* ---------------- one session: cached view + whole-shell stream ---------------- */

export interface SessionAskResponse {
  sessionId: string
  modeUsed: 'fork' | 'snapshot' | 'digest'
  requestedMode: string
  availableModes: string[]
  answerKind: 'model_answer' | 'retrieved_entries'
  modelAsked?: boolean
  degraded?: boolean
  degradationReason?: 'agent_unsupported' | 'device_offline' | 'fork_failed' | 'timeout' | null
  degradationNotice?: string | null
  answer: string | null
  forkId?: string | null
  entries?: Array<{
    turn?: number
    querySummary?: string | null
    replySummary?: string | null
    replyExcerpt?: string
    outcome?: string
    endedAt?: number
  }>
  rollingSummary?: string | null
  question: string
  basedOn?: {
    turn?: number | null
    asOf?: number | null
    includesInflight?: boolean
    freshness?: string
    runningNow?: { query?: string; sinceMs?: number } | null
  }
  disclaimer: string
  tried?: Array<{ mode: string; code: string; message: string }>
  downgradedFrom?: string
}

export interface LiveSendOptions {
  mode?: 'interrupt' | 'queue'
  stopAndSend?: boolean
  keepHumanLease?: boolean
}

export interface LiveSession {
  events: AgentEvent[]
  /** Incrementally folded, reference-stable Transcript from `sessionStore` (0ms switch, zero O(N) re-fold). */
  transcript: Transcript | null
  meta: SessionMeta | null
  pendingMeta: Partial<SessionMeta> | null
  queue: SessionQueueState | null
  conn: ConnState
  lastLiveAt: number | null
  /** true only while a session that was never cached is fetching its first snapshot (a warm switch never shows a skeleton). */
  loading: boolean
  error: ApiError | null
  send: (text: string, when?: 'now' | 'after_turn' | 'when_idle' | 'interrupt', attachments?: InputAttachment[], inputId?: string, opts?: LiveSendOptions) => Promise<DeliverResult>
  ask: (question: string, mode?: 'auto' | 'fork' | 'snapshot' | 'digest') => Promise<SessionAskResponse>
  withdrawQueued: (inputId: string) => Promise<void>
  editQueued: (inputId: string, text: string) => Promise<void>
  steerQueued: (inputId: string, editedText?: string) => Promise<{ steered?: boolean; landed?: 'prompt' | 'steer' | 'stop_and_send'; interrupted?: boolean; stopAndSent?: boolean } | void>
  stop: (dropQueue?: boolean, stopBackgroundTasks?: boolean) => Promise<void>
  stopTask: (taskId: string) => Promise<{ stopped: boolean }>
  archive: () => Promise<void>
  retry: () => void
  /** Pending requests the snapshot reported (minus those resolved by later events): for clients that joined after the request was raised. */
  pending: PendingRequestSummary[]
  /** Older history is loaded in chunks on demand: true while more can still be revealed. */
  hasMoreHistory: boolean
  /** A chunk fetch is in flight (the transcript shows a spinner at the top). */
  loadingOlder: boolean
  /** Reveal the next older chunk (instant when prefetched, otherwise it fetches and shows the spinner). */
  loadOlder: () => Promise<void>
  /** Answering (POST /answers): per-request state machine + idempotency-key handling, see lib/api/answers.ts. */
  answers: { stateOf: (requestId: string) => AnswerState; submit: (requestId: string, p: AnswerPayload) => Promise<void>; recheck: (requestId: string) => Promise<void> }
}

/** A warm session older than this is refreshed in the background (paint first, never block the switch). */
const REVALIDATE_MS = 120_000
const connOf = (s: ClientStreamState): ConnState => (s === 'idle' ? 'connecting' : s)

/**
 * Module-level per-(hub, session) queue-control coordination maps whose lifetime matches module-level `sessionStore`
 * (surviving `<Conversation key={selected.id}>` unmount/remount across conversation switches while RPCs are in flight).
 */
let nextQueueEditSeq = 0
const queueControlLanes = new Map<string, Promise<void>>()
const pendingQueueSends = new Map<string, Promise<'queued' | 'not_queued'>>()
const pendingQueueEdits = new Map<string, { text: string; seq: number }>()
const latestQueueEditSeq = new Map<string, number>()
/** Monotonic watermark per (hub, session, inputId): any edit with `seq <= watermark` was superseded by steer/withdraw. */
const supersededQueueEditSeq = new Map<string, number>()

function queueSessionKey(hk: string | null | undefined, sid: string): string {
  return `${hk ?? ''}\u0000${sid}`
}
function queueItemKey(hk: string | null | undefined, sid: string, inputId: string): string {
  return `${hk ?? ''}\u0000${sid}\u0000${inputId}`
}
function markQueueEditSuperseded(itemKey: string): number {
  const mark = ++nextQueueEditSeq
  supersededQueueEditSeq.set(itemKey, Math.max(supersededQueueEditSeq.get(itemKey) ?? 0, mark))
  if (supersededQueueEditSeq.size > 500) {
    const oldest = supersededQueueEditSeq.keys().next().value
    if (oldest !== undefined) supersededQueueEditSeq.delete(oldest)
  }
  return mark
}
function runInQueueLane<T>(laneKey: string, fn: () => Promise<T>): Promise<T> {
  const prev = queueControlLanes.get(laneKey) ?? Promise.resolve()
  const next = prev.then(fn, fn)
  const settled = next.then(() => undefined, () => undefined)
  queueControlLanes.set(laneKey, settled)
  void settled.finally(() => {
    if (queueControlLanes.get(laneKey) === settled) {
      queueControlLanes.delete(laneKey)
    }
  })
  return next
}
function fallbackPatchedQueue(
  hk: string,
  sid: string,
  patch: (items: SessionQueueState['items']) => SessionQueueState['items'],
): SessionQueueState {
  const cur = storeGet(hk, sid)?.serverQueue
  return {
    sessionId: sid,
    revision: cur?.revision ?? 0,
    items: patch(cur?.items ?? []),
  }
}

/** CHAT-03: Module-scoped AnswerTracker cache keyed by hub + session so switching sessions preserves locks & idempotency keys. */
const SESSION_ANSWER_TRACKER_LIMIT = 64
const sessionAnswerTrackers = new Map<string, AnswerTracker>()
export function getSessionAnswerTracker(scopeKey: string): AnswerTracker {
  let tr = sessionAnswerTrackers.get(scopeKey)
  if (tr) {
    sessionAnswerTrackers.delete(scopeKey)
    sessionAnswerTrackers.set(scopeKey, tr)
    return tr
  }
  tr = new AnswerTracker()
  sessionAnswerTrackers.set(scopeKey, tr)
  if (sessionAnswerTrackers.size > SESSION_ANSWER_TRACKER_LIMIT) {
    const oldest = sessionAnswerTrackers.keys().next().value
    if (oldest !== undefined) sessionAnswerTrackers.delete(oldest)
  }
  return tr
}

/**
 * One session, read from the module cache so switching is local. The cache is kept current by the single mux
 * (`clientStream`, started by the chat page via `installLiveIngest`); this hook only pays a snapshot when the
 * session was never seen (one RTT), and history is fetched afterwards, in the background.
 */
export function useLiveSession(id: string | undefined, opts?: { pendingOpen?: boolean }): LiveSession {
  const hub = useHub()
  const hk = hub ? hubKey(hub) : ''
  const streaming = hub !== null
  const pendingOpen = Boolean(opts?.pendingOpen)
  const [version, setVersion] = useState(0)
  const [conn, setConn] = useState<ConnState>(() => connOf(clientStream().state))
  const [lastLiveAt, setLastLiveAt] = useState<number | null>(() => clientStream().liveAt)
  const [error, setError] = useState<ApiError | null>(null)
  const trackerScopeKey = id ? `${hk || 'default'}::${id}` : '__none__'
  const tracker = useRef<AnswerTracker>(getSessionAnswerTracker(trackerScopeKey))
  tracker.current = getSessionAnswerTracker(trackerScopeKey)
  const [answerVer, bump] = useState(0)

  // Read the cache synchronously: a warm session paints on the first frame of the switch (no skeleton, no "connecting").
  const view = useMemo(() => (id && hk ? storeView(hk, id) : undefined), [id, hk, version]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (view?.ready && !view.error) setError(null)
  }, [view?.ready, view?.error])

  useEffect(() => {
    if (!id || !hk) return
    setError(null)
    storeEnsure(hk, id)
    setVersion((v) => v + 1)
    const unsub = subscribeSession(hk, id, () => setVersion((v) => v + 1))
    // Draft-created session still waiting for `POST /sessions`: stay subscribed so live mux frames land immediately,
    // but skip the premature `GET /snapshot` that would 404 before the hub creates the session.
    if (pendingOpen) return () => { unsub() }
    let dead = false
    void (async () => {
      // Paint the device copy FIRST (local JSONL / IndexedDB): the network snapshot only merges the tail afterwards.
      await hydrateFromCache(hk, id).catch(() => undefined)
      if (dead) return
      setVersion((v) => v + 1)
      const current = storeGet(hk, id)
      const hadCache = (current?.events.length ?? 0) > 0
      // Warm switch fast path: if this session is already warm in memory and the single mux is live,
      // skip redundant snapshot RTTs until REVALIDATE_MS elapses (0ms local switch, zero UI churn),
      // while still ensuring long single-turn sessions (e.g. Chief kickoff) have their opening block.
      // Never short-circuit empty external sessions (`startedBy === 'device'` with 0 events, e.g. from sidebar prefetch):
      // opening them must hit `/snapshot` without `prefetch=1` so the hub lazily imports their full history.
      const isExternal = current?.meta?.startedBy === 'device'
      const needsExternalImport = isExternal && (current?.events.length ?? 0) === 0
      const revalidateMs = isExternal
        ? (current?.meta?.state === 'running' ? 5_000 : 30_000)
        : REVALIDATE_MS
      const warmFresh = current !== undefined
        && !needsExternalImport
        && current.fetchedAt > 0
        && !current.stale
        && (Date.now() - current.fetchedAt) < revalidateMs
        && clientStream().state === 'live'
        && current.meta !== null
      if (warmFresh) {
        void ensureOpeningBlock(hk, id).catch(() => undefined)
        return
      }
      try {
        await ensureSnapshot(hk, id, { history: false })
      } catch (e) {
        if (!dead && !hadCache) setError(asErr(e))
      }
    })()
    return () => { dead = true; unsub() }
  }, [hk, id, pendingOpen])

  // The connection state is the tab-wide mux state: switching sessions must never change it.
  // Short (<8s) background reconnects stay silent as `live` so brief blips feel like subtle latency rather than disconnects.
  useEffect(() => {
    if (!streaming) return
    const cs = clientStream()
    let revealTimer: number | null = null
    const syncDisplay = (st: ClientStreamState) => {
      if (revealTimer !== null) { window.clearTimeout(revealTimer); revealTimer = null }
      const shown = cs.displayState ?? cs.state
      setConn(connOf(shown))
      if (st === 'reconnecting' && shown === 'live' && cs.disconnectedSince !== null && cs.disconnectedSince !== undefined) {
        const silentMs = cs.silentReconnectMs ?? 8_000
        const waitMs = Math.max(100, silentMs - (Date.now() - cs.disconnectedSince) + 50)
        revealTimer = window.setTimeout(() => {
          revealTimer = null
          setConn(connOf(cs.displayState ?? cs.state))
        }, waitMs)
      }
    }
    syncDisplay(cs.state)
    setLastLiveAt(cs.liveAt)
    const off = cs.onState((st, info) => {
      syncDisplay(st)
      setLastLiveAt(info.liveAt ?? null)
      if (info.error && (st === 'offline' || st === 'auth')) setError(info.error)
      else if (st === 'live') setError(null)
    })
    return () => {
      off()
      if (revealTimer !== null) window.clearTimeout(revealTimer)
    }
  }, [streaming, hk])

  // Stall/watchdog: while a session is marked running, poll a lightweight snapshot if either:
  //  (a) the shared SSE mux itself has had no bytes/frames for >15s (transport silent), OR
  //  (b) this specific session has seen no live frame or snapshot refresh for >30s (even when `: ka`
  //      keep-alives keep `cs.lastActivityAt` fresh), so a missed `turn_ended` or `app_request` recovers.
  useEffect(() => {
    if (!id || !hk || pendingOpen) return
    if (view?.meta?.state !== 'running') return
    let lastPollAt = 0
    const timer = window.setInterval(() => {
      const now = Date.now()
      const cs = clientStream()
      const entry = storeGet(hk, id)
      const muxSilentMs = now - (cs.lastActivityAt ?? cs.liveAt ?? 0)
      const sessionSilentMs = now - Math.max(entry?.lastFrameAt ?? 0, entry?.fetchedAt ?? 0)
      const shouldPoll = (muxSilentMs > 15_000 && now - lastPollAt >= 15_000) || (sessionSilentMs > 30_000 && now - lastPollAt >= 30_000)
      if (shouldPoll) {
        lastPollAt = now
        void ensureSnapshot(hk, id, { history: false }).catch(() => { /* next tick retries */ })
      }
    }, 5_000)
    return () => window.clearInterval(timer)
  }, [hk, id, pendingOpen, view?.meta?.state])

  const retry = useCallback(() => {
    clientStream().kick()
    if (hk && id) void ensureSnapshot(hk, id, { history: false }).catch(() => { /* badge keeps showing the state */ })
  }, [hk, id])

  const send = useCallback(async (text: string, when: 'now' | 'after_turn' | 'when_idle' | 'interrupt' = 'now', attachments?: InputAttachment[], providedInputId?: string, opts?: LiveSendOptions) => {
    if (!id) throw new ApiError('E_SESSION_NOT_FOUND', 'no session')
    // inputId (uuid) + clientMessageId make a retry of the same logical message idempotent on the hub
    const inputId = providedInputId ?? crypto.randomUUID()
    const itemKey = queueItemKey(hk, id, inputId)
    const isQueueIntent = when === 'after_turn' || when === 'when_idle' || opts?.mode === 'queue'
    const buildOptimisticItem = (position: number) => ({
      inputId,
      status: 'queued' as const,
      position,
      when,
      preview: text.trim().slice(0, 200),
      ...(text.length >= 200 && text.length <= 40_000 ? { text } : {}),
      ...(text.length > 40_000 ? { textTruncated: true } : {}),
      origin: { kind: 'user' as const },
      cancellable: true,
      enqueuedAt: Date.now(),
    })
    const optimistic = hk && isQueueIntent
      ? storeOptimisticQueue(hk, id, (items) => (
          items.some((x) => x.inputId === inputId)
            ? items
            : [...items, buildOptimisticItem(items.length)]
        ))
      : null
    const req = hubClient.post<DeliverResult>(`/api/v1/sessions/${encodeURIComponent(id)}/messages`, {
      text,
      when,
      ...(opts?.mode ? { mode: opts.mode } : {}),
      ...(opts?.stopAndSend === true ? { stopAndSend: true } : {}),
      ...(opts?.keepHumanLease === true ? { keepHumanLease: true } : {}),
      inputId,
      clientMessageId: `cm_${inputId}`,
      origin: { kind: 'user' },
      ...(attachments?.length ? { attachments } : {}),
    }, { idempotentRetry: true, retries: 2 })
    if (isQueueIntent) {
      const outcome = req.then<'queued' | 'not_queued', 'not_queued'>(
        (r) => (r.landed === 'queue' ? 'queued' : 'not_queued'),
        () => 'not_queued',
      )
      pendingQueueSends.set(itemKey, outcome)
      void outcome.finally(() => {
        if (pendingQueueSends.get(itemKey) === outcome) {
          pendingQueueSends.delete(itemKey)
        }
      })
    }
    try {
      const r = await req
      if (optimistic) {
        if (r.landed === 'queue') {
          // On older nodes that omit inline `DeliverResult.queue`, patch a synthetic same-revision queue so the
          // newly queued item never vanishes before SSE arrives (the next SSE revision cleanly supersedes it).
          const resolvedQueue = r.queue ?? (hk ? fallbackPatchedQueue(hk, id, (items) => (
            items.some((x) => x.inputId === inputId) ? items : [...items, buildOptimisticItem(items.length)]
          )) : undefined)
          optimistic.commit(resolvedQueue)
        } else {
          optimistic.rollback()
          if (hk && r.queue) storeSetQueue(hk, id, r.queue)
        }
      } else if (hk && r.queue) {
        storeSetQueue(hk, id, r.queue)
      }
      return r
    } catch (e) {
      optimistic?.rollback()
      throw e
    }
  }, [hk, id])
  const ask = useCallback(async (question: string, mode: 'auto' | 'fork' | 'snapshot' | 'digest' = 'auto') => {
    if (!id) throw new ApiError('E_SESSION_NOT_FOUND', 'no session')
    return hubClient.post<SessionAskResponse>(`/api/v1/sessions/${encodeURIComponent(id)}/ask`, {
      question,
      mode,
    }, { timeoutMs: 95_000 })
  }, [id])
  const withdrawQueued = useCallback(async (inputId: string) => {
    if (!id) throw new ApiError('E_SESSION_NOT_FOUND', 'no session')
    const laneKey = queueSessionKey(hk, id)
    const itemKey = queueItemKey(hk, id, inputId)
    markQueueEditSuperseded(itemKey)
    pendingQueueEdits.delete(itemKey)
    const optimistic = hk
      ? storeOptimisticQueue(hk, id, (items) => items.filter((x) => x.inputId !== inputId))
      : null
    try {
      await runInQueueLane(laneKey, async () => {
        const inFlightSend = pendingQueueSends.get(itemKey)
        if (inFlightSend && (await inFlightSend) !== 'queued') {
          optimistic?.rollback()
          return
        }
        const r = await hubClient.delete<{ ok?: boolean; withdrawn?: boolean; inputId?: string; queue?: SessionQueueState }>(`/api/v1/sessions/${encodeURIComponent(id)}/queue/${encodeURIComponent(inputId)}`)
        if (optimistic) {
          const resolvedQueue = r?.queue ?? (hk ? fallbackPatchedQueue(hk, id, (items) => items.filter((x) => x.inputId !== inputId)) : undefined)
          optimistic.commit(resolvedQueue)
        }
      })
    } catch (e) {
      optimistic?.rollback()
      throw e
    }
  }, [hk, id])
  const editQueued = useCallback(async (inputId: string, text: string) => {
    if (!id) throw new ApiError('E_SESSION_NOT_FOUND', 'no session')
    const laneKey = queueSessionKey(hk, id)
    const itemKey = queueItemKey(hk, id, inputId)
    const seq = ++nextQueueEditSeq
    latestQueueEditSeq.set(itemKey, seq)
    pendingQueueEdits.set(itemKey, { text, seq })
    const nextPreview = text.slice(0, 200)
    const nextFullText = text.length >= 200 && text.length <= 40_000 ? text : undefined
    const nextTruncated = text.length > 40_000 ? true : undefined
    const applyItemEdit = (items: SessionQueueState['items']): SessionQueueState['items'] => items.map((x) => {
      if (x.inputId !== inputId) return x
      const { text: _oldText, textTruncated: _oldTrunc, ...rest } = x
      void _oldText
      void _oldTrunc
      return {
        ...rest,
        preview: nextPreview,
        ...(nextFullText !== undefined ? { text: nextFullText } : {}),
        ...(nextTruncated ? { textTruncated: true } : {}),
      }
    })
    const optimistic = hk
      ? storeOptimisticQueue(hk, id, (items) => applyItemEdit(items))
      : null
    try {
      await runInQueueLane(laneKey, async () => {
        const inFlightSend = pendingQueueSends.get(itemKey)
        if (inFlightSend && (await inFlightSend) !== 'queued') {
          if (pendingQueueEdits.get(itemKey)?.seq === seq) pendingQueueEdits.delete(itemKey)
          if (latestQueueEditSeq.get(itemKey) === seq) latestQueueEditSeq.delete(itemKey)
          optimistic?.rollback()
          return
        }
        // If a newer edit or steer/withdraw superseded this edit while waiting in the lane, skip the stale PATCH.
        if ((supersededQueueEditSeq.get(itemKey) ?? 0) >= seq || latestQueueEditSeq.get(itemKey) !== seq) {
          optimistic?.commit()
          return
        }
        const r = await hubClient.patch<{ ok?: boolean; updated?: boolean; inputId?: string; queue?: SessionQueueState }>(`/api/v1/sessions/${encodeURIComponent(id)}/queue/${encodeURIComponent(inputId)}`, { text })
        if (pendingQueueEdits.get(itemKey)?.seq === seq) pendingQueueEdits.delete(itemKey)
        if (latestQueueEditSeq.get(itemKey) === seq) latestQueueEditSeq.delete(itemKey)
        if (optimistic) {
          const resolvedQueue = r?.queue ?? (hk ? fallbackPatchedQueue(hk, id, applyItemEdit) : undefined)
          optimistic.commit(resolvedQueue)
        }
      })
    } catch (e) {
      if (pendingQueueEdits.get(itemKey)?.seq === seq) pendingQueueEdits.delete(itemKey)
      if (latestQueueEditSeq.get(itemKey) === seq) latestQueueEditSeq.delete(itemKey)
      optimistic?.rollback()
      // Suppress benign 409 not_queued when this edit was superseded by an immediate user steer or withdraw.
      if ((supersededQueueEditSeq.get(itemKey) ?? 0) >= seq && isApiError(e) && e.code === 'E_CONFLICT') {
        return
      }
      throw e
    }
  }, [hk, id])
  const steerQueued = useCallback(async (inputId: string, editedText?: string) => {
    if (!id) throw new ApiError('E_SESSION_NOT_FOUND', 'no session')
    const laneKey = queueSessionKey(hk, id)
    const itemKey = queueItemKey(hk, id, inputId)
    const pendingEdit = pendingQueueEdits.get(itemKey)
    const effectiveText = (editedText?.trim() || pendingEdit?.text?.trim() || undefined)
    markQueueEditSuperseded(itemKey)
    pendingQueueEdits.delete(itemKey)
    const optimistic = hk
      ? storeOptimisticQueue(hk, id, (items) => items.filter((x) => x.inputId !== inputId))
      : null
    try {
      return await runInQueueLane(laneKey, async () => {
        const inFlightSend = pendingQueueSends.get(itemKey)
        if (inFlightSend && (await inFlightSend) !== 'queued') {
          optimistic?.rollback()
          return undefined
        }
        const r = await hubClient.post<{ ok?: boolean; steered?: boolean; landed?: 'prompt' | 'steer' | 'stop_and_send'; interrupted?: boolean; stopAndSent?: boolean; inputId?: string; queue?: SessionQueueState }>(
          `/api/v1/sessions/${encodeURIComponent(id)}/queue/${encodeURIComponent(inputId)}/steer`,
          {
            stopIfUnsupported: true,
            ...(effectiveText !== undefined ? { text: effectiveText } : {}),
          },
        )
        if (optimistic) {
          const resolvedQueue = r?.queue ?? (hk ? fallbackPatchedQueue(hk, id, (items) => items.filter((x) => x.inputId !== inputId)) : undefined)
          optimistic.commit(resolvedQueue)
        }
        return r
      })
    } catch (e) {
      optimistic?.rollback()
      throw e
    }
  }, [hk, id])
  const stop = useCallback(async (dropQueue = false, stopBackgroundTasks?: boolean) => {
    if (id) await hubClient.post(`/api/v1/sessions/${encodeURIComponent(id)}/stop`, {
      dropQueue,
      ...(stopBackgroundTasks !== undefined ? { stopBackgroundTasks } : {}),
    })
  }, [id])
  const stopTask = useCallback(async (taskId: string): Promise<{ stopped: boolean }> => {
    if (!id) return { stopped: false }
    return hubClient.post<{ stopped: boolean }>(
      `/api/v1/sessions/${encodeURIComponent(id)}/tasks/${encodeURIComponent(taskId)}/stop`,
      {},
    )
  }, [id])
  const archive = useCallback(async () => { if (id) await hubClient.post(`/api/v1/sessions/${encodeURIComponent(id)}/archive`, {}) }, [id])

  /** Refetch the snapshot (realigned view) and report whether `requestId` is still pending on the hub. */
  const recheck = useCallback(async (requestId: string) => {
    if (!id) return
    const key = sessionAnswerKey(id, requestId)
    const tr = tracker.current
    tr.recheck(key); bump((n) => n + 1)
    let still = true
    try {
      if (hk) {
        await ensureSnapshot(hk, id, { history: false })
        still = (storeGet(hk, id)?.pending ?? []).some((p) => p.id === requestId)
      }
    } catch { still = true }
    tr.rechecked(key, still); bump((n) => n + 1)
  }, [hk, id])
  const submit = useCallback(async (requestId: string, p: AnswerPayload) => {
    if (!id) return
    const key = sessionAnswerKey(id, requestId)
    const tr = tracker.current
    const b = tr.begin(key, p)
    if (b.duplicate) return                       // same click while in flight / buttons disabled: never a second POST
    bump((n) => n + 1)
    try {
      const r = await submitAnswer(hubClient, id, requestId, p, b.key)
      if (r.accepted) tr.ack(key); else tr.fail(key, new ApiError('E_CONFLICT', 'the device no longer has this request', 409))
    } catch (e) { tr.fail(key, e) }
    bump((n) => n + 1)
    if (tr.get(key).kind === 'conflict') void recheck(requestId)   // already answered elsewhere: show the hub's truth
  }, [id, recheck])
  const loadOlder = useCallback(async () => {
    if (!hk || !id) return
    try { await revealOlder(hk, id) } catch (e) { setError(asErr(e)) }
  }, [hk, id])
  const answers = useMemo(
    () => ({
      stateOf: (rid: string) => (id ? tracker.current.get(sessionAnswerKey(id, rid)) : IDLE),
      submit,
      recheck,
    }),
    // answerVer ensures memoized consumers observe state transitions for the current session's pending requests.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [id, submit, recheck, answerVer],
  )

  const viewError = error ?? view?.error ?? null
  const loading = streaming && !!id && !view?.ready && !viewError
  return {
    events: view?.events ?? [], transcript: view?.transcript ?? null, meta: view?.meta ?? null, pendingMeta: view?.pendingMeta ?? null, queue: view?.queue ?? null,
    conn, lastLiveAt, loading, error: viewError, pending: view?.pending ?? [],
    hasMoreHistory: view?.hasMoreBefore ?? false,
    loadingOlder: view?.loadingOlder ?? false,
    loadOlder,
    send, ask, withdrawQueued, editQueued, steerQueued, stop, stopTask, archive, retry, answers,
  }
}
export type { ConnState }

/**
 * Open a session on a device (POST /sessions). Throws ApiError (E_WRITE_LEASE_TAKEN, E_DEVICE_OFFLINE, …).
 * `model`/`effort` are the device catalogue ids chosen in the new-session dialog; `title` is an optional user title
 * (the hub still auto-names from the first message when it is omitted).
 */
export async function openLiveSession(o: { deviceId: string; agentId: string; /** client-chosen id: lets the UI enter the conversation before the device has opened its engine session */ sessionId?: string; cwd?: string; projectId?: string; noProject?: boolean; writes?: boolean; permissionMode?: 'read' | 'write' | 'full'; title?: string; model?: string; effort?: string; planMode?: boolean; modeId?: string }): Promise<Session> {
  const agentId = wireAgentId(o.deviceId, o.agentId)
  const r = await hubClient.post<{ session: SessionMeta }>(
    '/api/v1/sessions',
    { ...o, agentId, mode: 'new' },
    { timeoutMs: 25_000, idempotentRetry: o.sessionId ? true : 'safe_status_only', retries: 2 },
  )
  const hub = getHub()
  if (hub) {
    const hk = hubKey(hub)
    storeSetMeta(hk, r.session.id, r.session)
    patchCachedSessionMeta(hk, r.session, `live:${stableHubKey(hub)}:sessions`)
    if (!o.projectId && (o.permissionMode !== undefined || o.modeId !== undefined || o.model !== undefined || o.effort !== undefined)) {
      patchCachedAgentPreferences(hk, o.deviceId, agentId, {
        ...(o.permissionMode !== undefined ? { permissionMode: r.session.permissionMode ?? o.permissionMode } : {}),
        ...(o.modeId !== undefined ? { modeId: r.session.modeId ?? o.modeId } : (o.permissionMode !== undefined ? { modeId: r.session.modeId ?? null } : {})),
        ...(o.model !== undefined ? { model: r.session.model ?? o.model } : {}),
        ...(o.effort !== undefined ? { effort: r.session.effort ?? o.effort } : {}),
      })
    }
  }
  return mapSession(r.session)
}

/** Fields PATCH /sessions/:id accepts (contract §3.2): title is hub-owned, the rest forwards to node.session.configure. */
export interface SessionPatch {
  title?: string
  permissionMode?: 'read' | 'write' | 'full'
  /** null = clear (back to the agent default) */
  model?: string | null
  effort?: string | null
  /** null = the device default directory */
  cwd?: string | null
  noProject?: boolean
  /** null = clear back to engine default */
  planMode?: boolean | null
  modeId?: string | null
}

/**
 * Update an existing session in place: rename, permission mode, model/effort, working directory, project mode, plan/mode.
 * Never opens a new session for a directory change (the old `onWorkspace` behaviour). Returns the updated session.
 */
export function useSessionPatch(): (id: string, patch: SessionPatch) => Promise<MappedSession> {
  const hub = useHub()
  return useCallback(async (id: string, patch: SessionPatch) => {
    const r = await hubClient.patch<{ session: SessionMeta }>(`/api/v1/sessions/${encodeURIComponent(id)}`, patch)
    if (hub) {
      const hk = hubKey(hub)
      storeSetMeta(hk, id, r.session)
      patchCachedSessionMeta(hk, r.session, `live:${stableHubKey(hub)}:sessions`)
      if (r.session.deviceId && (patch.permissionMode !== undefined || patch.modeId !== undefined || patch.planMode !== undefined || patch.model !== undefined || patch.effort !== undefined)) {
        patchCachedAgentPreferences(hk, r.session.deviceId, r.session.agentId, {
          ...(patch.permissionMode !== undefined || patch.modeId !== undefined ? { permissionMode: r.session.permissionMode } : {}),
          ...(patch.modeId !== undefined
            ? { modeId: patch.modeId === null ? null : (r.session.modeId ?? patch.modeId) }
            : (patch.permissionMode !== undefined
              ? { modeId: r.session.modeId ?? null }
              : (patch.planMode !== undefined ? { modeId: patch.planMode === null ? null : (r.session.modeId ?? (patch.planMode ? 'plan' : undefined)) } : {}))),
          ...(patch.model !== undefined ? { model: patch.model === null ? null : (r.session.model ?? patch.model) } : {}),
          ...(patch.effort !== undefined ? { effort: patch.effort === null ? null : (r.session.effort ?? patch.effort) } : {}),
        })
      }
    }
    return mapSession(r.session)
  }, [hub])
}

/** Fetch a single session's metadata on demand (e.g. a deep-linked Bot/Keeper/session older than the top-100 list). */
export async function fetchLiveSessionMeta(id: string): Promise<Session | null> {
  const hub = getHub()
  if (!hub || !id) return null
  const r = await hubClient.get<{ session?: SessionMeta }>(`/api/v1/sessions/${encodeURIComponent(id)}`)
  if (!r?.session) return null
  const hk = hubKey(hub)
  storeSetMeta(hk, r.session.id, r.session)
  patchCachedSessionMeta(hk, r.session, `live:${stableHubKey(hub)}:sessions`)
  return mapSession(r.session)
}

/**
 * Mark a session read on the hub (`POST /api/v1/sessions/:id/read`) so desktop & mobile unread dots stay in sync.
 * Best-effort: older hubs without `/read` or transient network failures silently degrade to local read tracking.
 */
export async function markLiveSessionRead(id: string, readAt?: number): Promise<SessionMeta | null> {
  const hub = getHub()
  if (!hub) return null
  try {
    const body = typeof readAt === 'number' && Number.isFinite(readAt) && readAt > 0 ? { readAt: Math.trunc(readAt) } : {}
    const r = await hubClient.post<{ session?: SessionMeta }>(`/api/v1/sessions/${encodeURIComponent(id)}/read`, body)
    if (r?.session) {
      const hk = hubKey(hub)
      storeSetMeta(hk, id, r.session)
      patchCachedSessionMeta(hk, r.session, `live:${stableHubKey(hub)}:sessions`)
      return r.session
    }
    return null
  } catch {
    return null
  }
}
