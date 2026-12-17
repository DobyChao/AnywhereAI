/**
 * The monitor (监控员) descriptor: status + recent activity for the Sources screen.
 * It is intentionally NOT part of the chat surface — the monitor has no conversation with the user;
 * the chat page filters its agent id out of the agent list.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError, isApiError } from './client'
import { hubClient } from './index'
import { useHub } from './hub'

export interface MonitorWindow {
  id: string
  sourceId: string
  sourceName?: string
  subjectLabel?: string
  eventCount: number
  state: 'closed' | 'processing' | 'done' | 'skipped' | 'failed'
  closedAt: number
  closedReason: string
}
export interface MonitorCandidate { id: string; kind: 'doc_patch' | 'todo' | 'task'; title: string; status: string; createdAt: number }
export interface MonitorData {
  mode: 'worker' | 'bot'
  agentId: string | null
  name: string
  enabled: boolean
  configured: boolean
  model: string
  bot: {
    botId?: string
    agentId?: string
    deviceId: string
    deviceName: string
    online: boolean
    state: string
    executionMode?: 'server' | 'local'
    executorKind?: 'dsh-builtin' | 'local-cli' | 'acp' | 'external-mcp'
    executorEngine?: 'dsh' | 'claude' | 'codex' | 'antigravity' | 'external' | 'other'
    followChiefConfig?: boolean
    inheritedFromChief?: boolean
    model?: string
    effort?: string | null
    sessionId?: string
  } | null
  queue: { pendingWindows: number; processingWindows: number }
  lastProcessedAt?: number
  lastError?: string
  /** `windows` = windows finished today; absent on hubs that do not expose per-window worker sessions yet. */
  today: { candidates: Record<string, number>; tokens: number; windows?: number }
  /** Per-window worker sessions: `active` = windows currently being processed in their own session. Optional until the hub ships it. */
  workerSessions?: { active?: number }
  recentWindows: MonitorWindow[]
  recentCandidates: MonitorCandidate[]
}

export const MONITOR_POLL_MS = 30_000

/** 'bot' status tone: online/offline matters; worker mode has no bot (always "built-in"). */
export function monitorTone(m: MonitorData | null): 'online' | 'offline' | 'builtin' | 'disabled' {
  if (m === null) return 'builtin'
  if (!m.enabled) return 'disabled'
  if (!m.configured) return 'offline'
  if (m.mode === 'bot') return m.bot?.online === true ? 'online' : 'offline'
  return 'builtin'
}

/** Total candidates produced today (all kinds). */
export function monitorTodayCandidates(m: MonitorData | null): number {
  if (m === null) return 0
  return Object.values(m.today.candidates).reduce((n, v) => n + v, 0)
}

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
const optionalNum = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

export function parseMonitor(raw: unknown): MonitorData {
  if (typeof raw !== 'object' || raw === null) throw new ApiError('E_VALIDATION', 'malformed monitor response')
  const r = raw as Record<string, unknown>
  const mode = r['mode'] === 'bot' ? 'bot' : 'worker'
  const botRaw = r['bot']
  const bot: MonitorData['bot'] = typeof botRaw === 'object' && botRaw !== null
    ? (() => {
        const b = botRaw as Record<string, unknown>
        const executionMode: 'server' | 'local' | undefined =
          b['executionMode'] === 'server' || b['executionMode'] === 'local' ? b['executionMode'] : undefined
        const executorKind: 'dsh-builtin' | 'local-cli' | 'acp' | 'external-mcp' | undefined =
          b['executorKind'] === 'dsh-builtin' || b['executorKind'] === 'local-cli' || b['executorKind'] === 'acp' || b['executorKind'] === 'external-mcp'
            ? b['executorKind']
            : undefined
        return {
          ...(typeof b['botId'] === 'string' ? { botId: b['botId'] } : {}),
          ...(typeof b['agentId'] === 'string' ? { agentId: b['agentId'] } : {}),
          deviceId: String(b['deviceId'] ?? ''), deviceName: String(b['deviceName'] ?? ''), online: b['online'] === true, state: String(b['state'] ?? 'idle'),
          ...(executionMode !== undefined ? { executionMode } : {}),
          ...(executorKind !== undefined ? { executorKind } : {}),
          ...(typeof b['executorEngine'] === 'string' ? { executorEngine: b['executorEngine'] as 'dsh' | 'claude' | 'codex' | 'antigravity' | 'external' | 'other' } : {}),
          ...(typeof b['followChiefConfig'] === 'boolean' ? { followChiefConfig: b['followChiefConfig'] } : {}),
          ...(typeof b['inheritedFromChief'] === 'boolean' ? { inheritedFromChief: b['inheritedFromChief'] } : {}),
          ...(typeof b['model'] === 'string' ? { model: b['model'] } : {}),
          ...(typeof b['effort'] === 'string' || b['effort'] === null ? { effort: b['effort'] as string | null } : {}),
          ...(typeof b['sessionId'] === 'string' ? { sessionId: b['sessionId'] } : {}),
        }
      })()
    : null
  const queue = typeof r['queue'] === 'object' && r['queue'] !== null ? (r['queue'] as Record<string, unknown>) : {}
  const today = typeof r['today'] === 'object' && r['today'] !== null ? (r['today'] as Record<string, unknown>) : {}
  const cand = typeof today['candidates'] === 'object' && today['candidates'] !== null ? (today['candidates'] as Record<string, unknown>) : {}
  // Optional (hub may not expose worker sessions yet): keep the key absent instead of guessing 0, so the card can show "—".
  const todayWindows = optionalNum(today['windows'])
  const workerSessionsRaw = typeof r['workerSessions'] === 'object' && r['workerSessions'] !== null ? (r['workerSessions'] as Record<string, unknown>) : null
  const workerSessions = workerSessionsRaw === null ? undefined : { active: optionalNum(workerSessionsRaw['active']) ?? 0 }
  const recentWindows = Array.isArray(r['recentWindows']) ? r['recentWindows'].flatMap((w): MonitorWindow[] => {
    if (typeof w !== 'object' || w === null) return []
    const o = w as Record<string, unknown>
    if (typeof o['id'] !== 'string') return []
    return [{
      id: o['id'], sourceId: String(o['sourceId'] ?? ''), ...(typeof o['sourceName'] === 'string' ? { sourceName: o['sourceName'] } : {}),
      ...(typeof o['subjectLabel'] === 'string' ? { subjectLabel: o['subjectLabel'] } : {}),
      eventCount: num(o['eventCount']), state: (typeof o['state'] === 'string' ? o['state'] : 'closed') as MonitorWindow['state'],
      closedAt: num(o['closedAt']), closedReason: String(o['closedReason'] ?? ''),
    }]
  }) : []
  const recentCandidates = Array.isArray(r['recentCandidates']) ? r['recentCandidates'].flatMap((c): MonitorCandidate[] => {
    if (typeof c !== 'object' || c === null) return []
    const o = c as Record<string, unknown>
    if (typeof o['id'] !== 'string' || typeof o['kind'] !== 'string') return []
    return [{ id: o['id'], kind: o['kind'] as MonitorCandidate['kind'], title: String(o['title'] ?? ''), status: String(o['status'] ?? ''), createdAt: num(o['createdAt']) }]
  }) : []
  return {
    mode, agentId: typeof r['agentId'] === 'string' ? r['agentId'] : null, name: String(r['name'] ?? 'Monitor'),
    enabled: r['enabled'] !== false, configured: r['configured'] === true, model: String(r['model'] ?? ''), bot,
    queue: { pendingWindows: num(queue['pendingWindows']), processingWindows: num(queue['processingWindows']) },
    ...(typeof r['lastProcessedAt'] === 'number' ? { lastProcessedAt: r['lastProcessedAt'] } : {}),
    ...(typeof r['lastError'] === 'string' ? { lastError: r['lastError'] } : {}),
    today: {
      candidates: Object.fromEntries(Object.entries(cand).map(([k, v]) => [k, num(v)])), tokens: num(today['tokens']),
      ...(todayWindows !== undefined ? { windows: todayWindows } : {}),
    },
    ...(workerSessions !== undefined ? { workerSessions } : {}),
    recentWindows, recentCandidates,
  }
}

export async function getMonitor(): Promise<MonitorData> {
  return parseMonitor(await hubClient.get<unknown>('/api/v1/monitor'))
}

export interface LiveMonitor { data: MonitorData | null; loading: boolean; error: ApiError | null; refresh(): Promise<void> }

/** Monitor status for the Sources screen (30 s poll while a hub is configured). */
export function useMonitor(): LiveMonitor {
  const hub = useHub()
  const on = hub !== null
  const [data, setData] = useState<MonitorData | null>(null)
  const [loading, setLoading] = useState(on)
  const [error, setError] = useState<ApiError | null>(null)
  const alive = useRef(true)
  const hubRef = useRef(hub); hubRef.current = hub
  const lastAt = useRef(0)
  const hasData = useRef(false)

  const load = useCallback(async (opts: { silent?: boolean } = {}): Promise<void> => {
    if (!hubRef.current) return
    if (!opts.silent) setLoading(true)
    try {
      const next = await getMonitor()
      if (!alive.current) return
      setData(next); setError(null); lastAt.current = Date.now(); hasData.current = true
    } catch (e) {
      if (!alive.current) return
      setError(isApiError(e) ? e : new ApiError('E_NETWORK', 'hub unreachable'))
    } finally {
      if (alive.current && !opts.silent) setLoading(false)
    }
  }, [])

  useEffect(() => {
    alive.current = true
    if (!on) {
      hasData.current = false
      setData(null); setError(null); setLoading(false)
      return () => { alive.current = false }
    }
    // Keep the card mounted across polls. A loading flag that clears the card makes it pop in and out.
    if (!hasData.current) setLoading(true)
    void load({ silent: hasData.current })
    const id = window.setInterval(() => { void load({ silent: true }) }, MONITOR_POLL_MS)
    const onVisible = () => { if (document.visibilityState !== 'hidden' && Date.now() - lastAt.current > MONITOR_POLL_MS) void load({ silent: true }) }
    document.addEventListener('visibilitychange', onVisible)
    return () => { alive.current = false; window.clearInterval(id); document.removeEventListener('visibilitychange', onVisible) }
  }, [on, load, hub?.url, hub?.token])

  return { data, loading, error, refresh: load }
}
