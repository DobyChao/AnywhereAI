/**
 * External calendar bidirectional sync client (ICS / CalDAV / Feishu & Lark).
 * Matches Core endpoints under `/api/v1/calendar-sync/...` (migration `0044_calendar_sync.sql`).
 * Inert when no hub is configured (demo mode never fakes external syncs).
 */
import { useCallback, useEffect, useSyncExternalStore } from 'react'
import { ApiError, isApiError } from './client'
import { hubClient } from './index'
import { useHub } from './hub'
import { clientStream } from './clientStream'
import { docSync } from '../../features/live/docSync'
import type { TFn } from '../i18n'

export type CalSyncProvider = 'ics' | 'caldav' | 'feishu' | 'lark' | 'unknown'
export type CalSyncDirection = 'pull' | 'bidirectional'
export type CalSyncStatus = 'idle' | 'active' | 'syncing' | 'connected' | 'error' | 'paused' | 'auth_required'
export type CalendarConflictResolution = 'keep_local' | 'keep_remote' | 'keep_both'

export interface CalendarConnection {
  id: string
  provider: CalSyncProvider
  /** Preserved raw provider string when `provider === 'unknown'` (future/unrecognized backend provider). */
  rawProvider?: string
  name: string
  direction: CalSyncDirection
  pushNewLocalEvents?: boolean
  status: CalSyncStatus
  paused: boolean
  /** ICS feed URL or CalDAV collection URL (never contains credentials). */
  url?: string
  calendarId?: string
  sourceId?: string
  timezone?: string
  pollIntervalSec: number
  lastSyncAt: number | null
  lastError: string | null
  lastErrorCode: string | null
  hasCredentials: boolean
  conflictCount: number
  createdAt: number
}

export interface CalendarConflictSide {
  title: string
  start: string
  end: string
  allDay?: boolean
  location?: string
  status?: 'pending' | 'confirmed' | 'cancelled'
  deleted?: boolean
}

export interface CalendarSyncConflict {
  id: string
  accountId: string
  provider: CalSyncProvider
  /** Preserved raw provider string when `provider === 'unknown'`. */
  rawProvider?: string
  connectionName: string
  eventId: string
  docPath: string
  local: CalendarConflictSide
  remote: CalendarConflictSide
  status: 'pending' | 'resolved'
  createdAt: number
}

export interface CalendarSyncRunResult {
  ok: boolean
  pulled: number
  created: number
  updated: number
  pushed: number
  conflicts: number
  syncedAt: number
}

export interface CreateCalendarConnectionInput {
  provider: 'ics' | 'caldav' | 'feishu'
  name: string
  url?: string
  calendarId?: string
  sourceId?: string
  direction?: CalSyncDirection
  pushNewLocalEvents?: boolean
  timezone?: string
  pollIntervalSec?: number
  credentials?: {
    username?: string
    password?: string
    bearerToken?: string
    appId?: string
    appSecret?: string
    userAccessToken?: string
    refreshToken?: string
    claimToken?: string
    apiBase?: string
  }
}

export interface PatchCalendarConnectionInput {
  name?: string
  paused?: boolean
  direction?: CalSyncDirection
  pushNewLocalEvents?: boolean
  pollIntervalSec?: number
  url?: string | null
  calendarId?: string | null
  sourceId?: string | null
  timezone?: string
  credentials?: CreateCalendarConnectionInput['credentials']
}

// ── pure helpers & runtime guards ────────────────────────────────────────────────────────────────────────

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v : undefined)
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])

export const providerOf = (v: unknown): CalSyncProvider =>
  v === 'ics' || v === 'caldav' || v === 'feishu' || v === 'lark' ? v : 'unknown'

const directionOf = (v: unknown): CalSyncDirection =>
  v === 'pull' || v === 'bidirectional' ? v : 'pull'

const statusOf = (v: unknown): CalSyncStatus => {
  switch (v) {
    case 'idle':
    case 'active':
    case 'syncing':
    case 'connected':
    case 'error':
    case 'paused':
    case 'auth_required':
      return v
    default:
      return 'idle'
  }
}

const eventStatusOf = (v: unknown): CalendarConflictSide['status'] =>
  v === 'pending' || v === 'confirmed' || v === 'cancelled' ? v : undefined

export function parseCalendarConflictSide(raw: unknown): CalendarConflictSide {
  if (!isObj(raw)) {
    return { title: '', start: '', end: '', deleted: true }
  }
  const deleted = raw.deleted === true || raw.exists === false
  const title = typeof raw.title === 'string' ? raw.title : typeof raw.summary === 'string' ? raw.summary : ''
  const start = typeof raw.start === 'string' ? raw.start : ''
  const end = typeof raw.end === 'string' ? raw.end : ''
  const allDay = raw.allDay === true || raw.all_day === true ? true : undefined
  const location = str(raw.location)
  const status = eventStatusOf(raw.status)
  return {
    title,
    start,
    end,
    ...(allDay ? { allDay } : {}),
    ...(location ? { location } : {}),
    ...(status ? { status } : {}),
    ...(deleted ? { deleted } : {}),
  }
}

export function parseCalendarAccount(raw: unknown): CalendarConnection | undefined {
  if (!isObj(raw)) return undefined
  const id = str(raw.id)
  const name = str(raw.name)
  if (!id || !name) return undefined
  const pollSec =
    num(raw.pollIntervalSec)
    ?? num(raw.poll_interval_sec)
    ?? (num(raw.intervalMinutes) !== undefined ? Math.round((num(raw.intervalMinutes) as number) * 60) : undefined)
    ?? 300
  const lastSyncAt = num(raw.lastSyncAt) ?? num(raw.last_sync_at) ?? null
  const lastError = str(raw.lastError) ?? str(raw.last_error) ?? null
  const lastErrorCode = str(raw.lastErrorCode) ?? str(raw.last_error_code) ?? null
  const url = str(raw.url)
  const calendarId = str(raw.calendarId) ?? str(raw.calendar_id)
  const sourceId = str(raw.sourceId) ?? str(raw.source_id)
  const timezone = str(raw.timezone)
  const paused = raw.paused === true
  const status = paused ? 'paused' : statusOf(raw.status)
  const provider = providerOf(raw.provider)
  const rawProvider = provider === 'unknown' ? str(raw.provider) : undefined
  return {
    id,
    provider,
    ...(rawProvider ? { rawProvider } : {}),
    name,
    direction: directionOf(raw.direction),
    ...(typeof raw.pushNewLocalEvents === 'boolean'
      ? { pushNewLocalEvents: raw.pushNewLocalEvents }
      : typeof raw.push_new_local_events === 'boolean'
        ? { pushNewLocalEvents: raw.push_new_local_events }
        : {}),
    status,
    paused,
    ...(url ? { url } : {}),
    ...(calendarId ? { calendarId } : {}),
    ...(sourceId ? { sourceId } : {}),
    ...(timezone ? { timezone } : {}),
    pollIntervalSec: Math.max(30, pollSec),
    lastSyncAt,
    lastError,
    lastErrorCode,
    hasCredentials: raw.hasCredentials === true || raw.has_credentials === true,
    conflictCount: num(raw.conflictCount) ?? num(raw.conflict_count) ?? 0,
    createdAt: num(raw.createdAt) ?? num(raw.created_at) ?? 0,
  }
}

export function parseCalendarAccountList(raw: unknown): CalendarConnection[] {
  const list = Array.isArray(raw)
    ? raw
    : isObj(raw)
      ? arr(raw.accounts ?? raw.sources)
      : []
  return list.flatMap((x) => parseCalendarAccount(x) ?? [])
}

export function parseCalendarConflict(raw: unknown): CalendarSyncConflict | undefined {
  if (!isObj(raw)) return undefined
  const id = str(raw.id)
  const accountId = str(raw.accountId) ?? str(raw.account_id) ?? str(raw.connectionId)
  const eventId = str(raw.eventId) ?? str(raw.event_id)
  const docPath = str(raw.vaultPath) ?? str(raw.vault_path) ?? str(raw.docPath)
  if (!id || !accountId || !eventId || !docPath) return undefined
  const connectionName = str(raw.accountName) ?? str(raw.account_name) ?? str(raw.connectionName) ?? ''
  const provider = providerOf(raw.provider)
  const rawProvider = provider === 'unknown' ? str(raw.provider) : undefined
  return {
    id,
    accountId,
    provider,
    ...(rawProvider ? { rawProvider } : {}),
    connectionName,
    eventId,
    docPath,
    local: parseCalendarConflictSide(raw.localSnapshot ?? raw.local_snapshot ?? raw.local),
    remote: parseCalendarConflictSide(raw.remoteSnapshot ?? raw.remote_snapshot ?? raw.remote),
    status: raw.status === 'resolved' ? 'resolved' : 'pending',
    createdAt: num(raw.createdAt) ?? num(raw.created_at) ?? 0,
  }
}

export function parseCalendarConflictList(raw: unknown): CalendarSyncConflict[] {
  const list = Array.isArray(raw) ? raw : isObj(raw) ? arr(raw.conflicts) : []
  return list.flatMap((x) => parseCalendarConflict(x) ?? [])
}

/** Normalize an ICS subscription URL (`webcal://` -> `https://`, `webcals://` -> `https://`). */
export function normalizeCalendarInputUrl(raw: string): string {
  const s = raw.trim()
  if (/^webcals?:\/\//i.test(s)) return s.replace(/^webcals?:\/\//i, 'https://')
  return s
}

/** Resolve human-readable provider label from `CalEvent.syncedTo` (e.g. `'ics:calacc_1'`, `'caldav:...'`, `'feishu:...'`, `'Feishu'`). */
export function syncProviderKind(syncedTo?: string): 'feishu' | 'lark' | 'ics' | 'caldav' | 'custom' | null {
  const s = (syncedTo ?? '').trim()
  if (!s) return null
  const low = s.toLowerCase()
  if (low === 'feishu' || low.startsWith('feishu:')) return 'feishu'
  if (low === 'lark' || low.startsWith('lark:')) return 'lark'
  if (low === 'ics' || low.startsWith('ics:')) return 'ics'
  if (low === 'caldav' || low.startsWith('caldav:')) return 'caldav'
  return 'custom'
}

export function syncProviderName(syncedTo: string | undefined, t: TFn): string {
  const kind = syncProviderKind(syncedTo)
  if (kind === 'feishu') return t('calendar.feishu')
  if (kind === 'lark') return t('calendar.lark')
  if (kind === 'ics') return t('calendar.providerShort.ics')
  if (kind === 'caldav') return t('calendar.providerShort.caldav')
  return (syncedTo ?? '').trim()
}

// ── endpoints ─────────────────────────────────────────────────────────────────────────────────────────────

const seg = (id: string): string => encodeURIComponent(id)

export const calendarSyncApi = {
  async listConnections(): Promise<CalendarConnection[]> {
    return parseCalendarAccountList(await hubClient.get<unknown>('/api/v1/calendar-sync/sources'))
  },
  async createConnection(input: CreateCalendarConnectionInput): Promise<CalendarConnection> {
    const raw = await hubClient.post<unknown>('/api/v1/calendar-sync/sources', input)
    const obj = isObj(raw) ? (raw.account ?? raw.source ?? raw) : raw
    const parsed = parseCalendarAccount(obj)
    if (!parsed) throw new ApiError('E_VALIDATION', 'malformed calendar connection response')
    return parsed
  },
  async patchConnection(id: string, input: PatchCalendarConnectionInput): Promise<CalendarConnection> {
    const raw = await hubClient.patch<unknown>(`/api/v1/calendar-sync/sources/${seg(id)}`, input)
    const obj = isObj(raw) ? (raw.account ?? raw.source ?? raw) : raw
    const parsed = parseCalendarAccount(obj)
    if (!parsed) throw new ApiError('E_VALIDATION', 'malformed calendar connection response')
    return parsed
  },
  async removeConnection(id: string): Promise<void> {
    await hubClient.delete<{ ok: true }>(`/api/v1/calendar-sync/sources/${seg(id)}`)
  },
  async syncNow(id: string): Promise<CalendarSyncRunResult> {
    const raw = await hubClient.post<unknown>(`/api/v1/calendar-sync/sources/${seg(id)}/sync`, {})
    const o = isObj(raw) ? raw : {}
    return {
      ok: o.ok !== false,
      pulled: num(o.pulled) ?? 0,
      created: num(o.created) ?? 0,
      updated: num(o.updated) ?? 0,
      pushed: num(o.pushed) ?? 0,
      conflicts: num(o.conflicts) ?? 0,
      syncedAt: num(o.syncedAt) ?? num(o.synced_at) ?? Date.now(),
    }
  },
  async listConflicts(status: 'pending' | 'resolved' | 'all' = 'pending'): Promise<CalendarSyncConflict[]> {
    const raw = await hubClient.get<unknown>('/api/v1/calendar-sync/conflicts', { query: { status, limit: 50 } })
    return parseCalendarConflictList(raw)
  },
  async resolveConflict(id: string, resolution: CalendarConflictResolution): Promise<{ changesetId?: string }> {
    const raw = await hubClient.post<unknown>(`/api/v1/calendar-sync/conflicts/${seg(id)}/resolve`, { resolution })
    const cid = isObj(raw) ? str(raw.changesetId) ?? str(raw.changeset_id) : undefined
    return cid ? { changesetId: cid } : {}
  },
}

// ── shared live store (inert without a hub) ──────────────────────────────────────────────────────────────

export const CALENDAR_SYNC_POLL_MS = 30_000
const PUSH_DEBOUNCE_MS = 180

export interface CalendarSyncData {
  accounts: CalendarConnection[]
  conflicts: CalendarSyncConflict[]
}

export interface LiveCalendarSyncState {
  accounts: CalendarConnection[]
  conflicts: CalendarSyncConflict[]
  loading: boolean
  /** True once at least one fetch for the active hub has succeeded. */
  hydrated: boolean
  error: ApiError | null
  refresh: () => Promise<void>
  count: number
}

interface CalSyncSnapshot {
  data: CalendarSyncData
  loading: boolean
  hydrated: boolean
  hubKey: string
  error: ApiError | null
}

const EMPTY_DATA = (): CalendarSyncData => ({ accounts: [], conflicts: [] })

function reuseRows<T extends { id: string }>(prev: readonly T[], next: readonly T[]): T[] {
  const byId = new Map(prev.map((x) => [x.id, x]))
  let same = prev.length === next.length
  const out = next.map((n, i) => {
    const p = byId.get(n.id)
    const keep = p !== undefined && JSON.stringify(p) === JSON.stringify(n) ? p : n
    if (same && prev[i] !== keep) same = false
    return keep
  })
  return same ? (prev as T[]) : out
}

class CalendarSyncStore {
  private snap: CalSyncSnapshot = { data: EMPTY_DATA(), loading: false, hydrated: false, hubKey: '', error: null }
  private readonly subs = new Set<() => void>()
  private refs = 0
  private key = ''
  private teardown: (() => void) | null = null
  private inflight: Promise<void> | null = null
  private again = false
  private everLoaded = false
  private pushTimer: ReturnType<typeof setTimeout> | null = null
  private lastAt = 0
  private lastDocHydrated = false

  getSnapshot = (): CalSyncSnapshot => this.snap
  subscribe = (fn: () => void): (() => void) => { this.subs.add(fn); return () => { this.subs.delete(fn) } }
  private set(next: CalSyncSnapshot): void { this.snap = next; for (const fn of [...this.subs]) fn() }

  acquire(key: string): () => void {
    this.refs++
    if (this.key !== key) { this.stop(); this.key = key; this.start() }
    else if (this.teardown === null) this.start()
    return () => { this.refs--; if (this.refs <= 0) { this.refs = 0; this.stop(); this.key = '' } }
  }

  private start(): void {
    this.everLoaded = false
    this.lastDocHydrated = docSync.state.hydrated
    this.set({ data: EMPTY_DATA(), loading: true, hydrated: false, hubKey: this.key, error: null })
    void this.load()
    const poll = setInterval(() => { void this.load() }, CALENDAR_SYNC_POLL_MS)
    const onVisible = (): void => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'hidden' && Date.now() - this.lastAt > CALENDAR_SYNC_POLL_MS / 2) {
        this.schedule()
      }
    }
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible)
    const stream = clientStream()
    let last = stream.state
    const offInbox = stream.subscribeInbox(() => this.schedule())
    const offReset = stream.subscribeReset(() => this.schedule(1_600))
    const offState = stream.onState((st) => {
      if (st === 'live' && last !== 'live' && stream.shouldReconcileRest()) this.schedule(1_600)
      last = st
    })
    const offFrame = stream.subscribe((frame) => {
      if (frame.msg.type === 'event' && frame.msg.event.kind === 'doc_written' && frame.msg.event.path.startsWith('calendar/')) {
        this.schedule()
      }
    })
    const offDocs = docSync.subscribe(() => {
      const hydrated = docSync.state.hydrated
      if (hydrated && !this.lastDocHydrated) this.schedule()
      this.lastDocHydrated = hydrated
    })
    this.teardown = () => {
      clearInterval(poll)
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible)
      offInbox(); offReset(); offState(); offFrame(); offDocs()
      if (this.pushTimer !== null) { clearTimeout(this.pushTimer); this.pushTimer = null }
    }
  }

  private stop(): void {
    this.teardown?.(); this.teardown = null
    this.inflight = null; this.again = false
    this.everLoaded = false
    if (this.snap.data.accounts.length || this.snap.data.conflicts.length || this.snap.loading || this.snap.hydrated || this.snap.hubKey !== '' || this.snap.error) {
      this.set({ data: EMPTY_DATA(), loading: false, hydrated: false, hubKey: '', error: null })
    }
  }

  private schedule(delayMs = PUSH_DEBOUNCE_MS): void {
    if (this.pushTimer !== null) return
    this.pushTimer = setTimeout(() => { this.pushTimer = null; void this.load() }, delayMs)
  }

  load = async (): Promise<void> => {
    if (this.key === '') return
    if (this.inflight) { this.again = true; return this.inflight }
    const key = this.key
    const run = (async () => {
      try {
        const [accountsNext, conflictsNext] = await Promise.all([
          calendarSyncApi.listConnections(),
          calendarSyncApi.listConflicts('pending'),
        ])
        if (this.key !== key) return
        const prev = this.snap
        const accounts = reuseRows(prev.data.accounts, accountsNext)
        const conflicts = reuseRows(prev.data.conflicts, conflictsNext)
        const unchanged = accounts === prev.data.accounts && conflicts === prev.data.conflicts
        this.everLoaded = true
        this.lastAt = Date.now()
        if (!unchanged || prev.loading || !prev.hydrated || prev.hubKey !== key || prev.error) {
          this.set({ data: unchanged ? prev.data : { accounts, conflicts }, loading: false, hydrated: true, hubKey: key, error: null })
        }
      } catch (e) {
        if (this.key !== key) return
        const err = isApiError(e) ? e : new ApiError('E_NETWORK', 'hub unreachable')
        if (!this.everLoaded || this.snap.error?.code !== err.code) {
          this.set({ ...this.snap, loading: false, hydrated: this.everLoaded, hubKey: key, error: err })
        }
      }
    })()
    this.inflight = run
    await run
    this.inflight = null
    if (this.again) { this.again = false; await this.load() }
  }
}

const calendarSyncStore = new CalendarSyncStore()

export function useCalendarSync(): LiveCalendarSyncState {
  const hub = useHub()
  const key = hub ? `${hub.url}\u0000${hub.token}` : ''
  useEffect(() => (key ? calendarSyncStore.acquire(key) : undefined), [key])
  const snap = useSyncExternalStore(calendarSyncStore.subscribe, calendarSyncStore.getSnapshot)
  const refresh = useCallback(() => calendarSyncStore.load(), [])
  const live = key !== ''
  const sameHub = live && snap.hubKey === key
  return {
    accounts: sameHub ? snap.data.accounts : [],
    conflicts: sameHub ? snap.data.conflicts : [],
    loading: live ? (sameHub ? snap.loading : true) : false,
    hydrated: sameHub ? snap.hydrated : false,
    error: sameHub ? snap.error : null,
    refresh,
    count: sameHub ? snap.data.conflicts.length : 0,
  }
}
