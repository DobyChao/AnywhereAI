/**
 * Post-migration / post-hub-switch client synchronization & hydration pipeline.
 *
 * Ensures that clicking confirm in MigrationConflictModal does NOT close the modal immediately
 * while devices, Bot names, Project Keepers, documents, and conversation histories are still cold.
 * Populates the exact `lib/cache` keys read by `useLiveDevices` / `useLiveAgents` / `useLiveProjects` /
 * `useLiveSessions`, hydrates `docSync`, and preloads Chief + Bot + Project Keeper + recent session
 * snapshots into `sessionStore` while reporting monotonic progress up to 100%.
 */
import type { ProjectView } from '../data/types'
import { getHub, hubClient, hubKey, setHub, stableHubKey, type HubConfig } from './api'
import { invalidateAllCatalogs } from './api/catalog'
import {
  mapAgent,
  mapSession,
  parseProjectsResponse,
  wireAgentId,
  type HubAgent,
  type HubDevice,
} from './api/mappers'
import type { SessionMeta } from './api/protocol'
import { stripHeavySessionListFields } from '../features/live/liveSessionHelpers'
import { put } from './cache'
import type { MigrationProgressEvent, MigrationStrategy } from './setup'
import {
  collectProjectBotIds,
  findLatestAgentSession,
  isBot,
  isBuiltinWorkerBot,
  isProjectBotAgent,
} from '../features/chat/botUi'
import { collectProjectKeepers, findProjectBotAgent } from '../features/chat/projectSidebar'
import { docSync } from '../features/live/docSync'
import { isVisibleLiveSession } from '../features/live/liveSessionHelpers'
import { ensureSnapshot } from '../features/live/sessionStore'

const DEFAULT_MAX_TOTAL_SESSIONS = 24
const DEFAULT_MAX_RECENT_SESSIONS = 12
const DEFAULT_OVERALL_TIMEOUT_MS = 20_000
const DEFAULT_DOC_TIMEOUT_MS = 12_000
const DEFAULT_AGENT_RETRY_DELAY_MS = 750
const DEFAULT_MAX_AGENT_RETRIES = 4
const DEFAULT_CONCURRENCY = 4
const MAX_MISSING_SESSION_FETCHES = 12

export interface MigrationHydrateDeps {
  getHub: () => HubConfig | null
  setHub: (cfg: HubConfig) => void
  hubKey: (h: HubConfig | null) => string
  stableHubKey: (h: HubConfig | null) => string
  invalidateAllCatalogs: () => void
  fetchDevices: () => Promise<HubDevice[]>
  fetchAgents: () => Promise<HubAgent[]>
  fetchProjects: () => Promise<ProjectView[]>
  fetchSessions: () => Promise<SessionMeta[]>
  fetchSessionById: (id: string) => Promise<SessionMeta | null>
  fetchAgentLatestSession: (deviceId: string, agentId: string) => Promise<SessionMeta | null>
  putCache: <T>(key: string, value: T, persist?: boolean | string) => void
  hydrateDocs: () => Promise<number>
  ensureSnapshot: (
    hub: string,
    sid: string,
    opts?: { history?: boolean; prefetch?: boolean; authoritative?: boolean },
  ) => Promise<void>
  now: () => number
  sleep: (ms: number) => Promise<void>
}

export interface HydrateAfterMigrationOptions {
  hub: HubConfig
  pendingJoinId?: string
  onProgress?: (evt: MigrationProgressEvent) => void
  maxSessions?: number
  maxRecentSessions?: number
  timeoutMs?: number
  docTimeoutMs?: number
  hubSettleMs?: number
  agentRetryDelayMs?: number
  maxAgentRetries?: number
  concurrency?: number
  deps?: Partial<MigrationHydrateDeps>
}

export interface HydrateAfterMigrationResult {
  devicesCount: number
  agentsCount: number
  projectsCount: number
  sessionsCount: number
  docsCount: number
  hydratedSessions: number
  totalTargetSessions: number
  timedOut: boolean
}

export function isSameHubConfig(a: HubConfig | null | undefined, b: HubConfig | null | undefined): boolean {
  if (!a || !b) return false
  return a.url === b.url && a.token === b.token
}

/**
 * Initial progress event shown immediately when the user clicks confirm in MigrationConflictModal,
 * before the first IPC progress event arrives.
 */
export function initialMigrationProgress(
  pendingJoinId: string,
  strategy: MigrationStrategy,
  alreadyConnected = false,
): MigrationProgressEvent {
  if (strategy === 'server_only') {
    return {
      pendingJoinId,
      step: alreadyConnected ? 'model' : 'switch',
      percent: alreadyConnected ? 20 : 15,
      messageKey: alreadyConnected ? 'migration.progress.model' : 'migration.progress.switch',
    }
  }
  return {
    pendingJoinId,
    step: 'export',
    percent: 10,
    messageKey: 'migration.progress.export',
  }
}

/**
 * Map backend desktop IPC migration progress (`completeRemoteSwitch`) into [10..68]% so the
 * progress bar never jumps prematurely to 100% before client devices/bots/docs/sessions are synced.
 */
export function mapBackendMigrationProgress(evt: MigrationProgressEvent): MigrationProgressEvent {
  switch (evt.step) {
    case 'export':
      return { ...evt, percent: 12 }
    case 'apply':
      return { ...evt, percent: 26 }
    case 'assets':
      return { ...evt, percent: 38 }
    case 'switch':
      return { ...evt, percent: 46 }
    case 'connect':
      return { ...evt, percent: 54 }
    case 'relays':
      return { ...evt, percent: 60 }
    case 'model':
      return { ...evt, percent: 66 }
    case 'done':
      // Backend switch/apply finished; hand off smoothly into client sync instead of claiming 100% done.
      return {
        pendingJoinId: evt.pendingJoinId,
        step: 'sync_hub',
        percent: 70,
        messageKey: 'migration.progress.syncHub',
      }
    default:
      return evt
  }
}

/**
 * Determine whether `/api/v1/agents` still appears to be warming up right after migration or
 * Chief model reconfiguration (e.g. Chief still initializing or a declared project keeper Bot
 * has not published its agent entry yet).
 */
export function needsAgentReadinessRetry(
  agents: readonly HubAgent[],
  projects: readonly ProjectView[],
): boolean {
  const mappedAgents = agents.map(mapAgent)
  const hasOnlineSuper = agents.some(
    (a) => a.kind === 'super' && a.deviceOnline !== false && a.capabilities?.awaitingModel !== true,
  )
  const hasAnySuper = agents.some((a) => a.kind === 'super')
  // Wait briefly if Chief is missing/offline or still awaitingModel reload right after sync.
  if (!hasOnlineSuper && (hasAnySuper || projects.length > 0)) {
    return true
  }
  // Wait briefly if any active project declares a Keeper Bot that isn't present in `/agents` yet
  // (otherwise sidebar falls back to "<Project> 管家" instead of the real Bot name).
  for (const project of projects) {
    if (project.status === 'archived' || !project.hasBot || !project.botAgentId) continue
    if (!findProjectBotAgent(project, mappedAgents)) return true
  }
  return false
}

/**
 * Select priority sessions to hydrate before concluding migration:
 *   1. Chief (`super`) conversation
 *   2. Every visible custom `server-bot` conversation
 *   3. Every active Project Keeper conversation
 *   4. Most recent non-archived regular conversations
 *
 * Also reports Keeper/Bot sessions absent from the initial top-100 `/api/v1/sessions` page so the
 * caller can fetch their metadata individually and include them in both sidebar list & snapshot hydration.
 */
export function selectPrioritySessionIdsForHydration(opts: {
  agents: readonly HubAgent[]
  projects: readonly ProjectView[]
  sessions: readonly SessionMeta[]
  maxTotal?: number
  maxRecent?: number
}): {
  sessionIds: string[]
  missingKeeperSessionIds: string[]
  botsWithoutSession: Array<{ deviceId: string; agentId: string }>
} {
  const {
    agents,
    projects,
    sessions,
    maxTotal = DEFAULT_MAX_TOTAL_SESSIONS,
    maxRecent = DEFAULT_MAX_RECENT_SESSIONS,
  } = opts
  const mappedAgents = agents.map(mapAgent)
  const visibleMetas = sessions.filter((s) => isVisibleLiveSession(s) && s.state !== 'archived')
  const mappedSessions = visibleMetas.map(mapSession)
  const sessionIdSet = new Set(visibleMetas.map((s) => s.id))
  const projectBotIds = collectProjectBotIds(projects)

  const orderedIds: string[] = []
  const seen = new Set<string>()
  const addId = (sid: string | null | undefined) => {
    if (!sid || seen.has(sid) || orderedIds.length >= maxTotal) return
    seen.add(sid)
    orderedIds.push(sid)
  }

  const botsWithoutSession: Array<{ deviceId: string; agentId: string }> = []
  const botSeen = new Set<string>()
  const trackMissingBot = (deviceId: string | null | undefined, uiId: string) => {
    if (!deviceId) return
    const wire = wireAgentId(deviceId, uiId)
    const key = `${deviceId}\u0000${wire}`
    if (botSeen.has(key)) return
    botSeen.add(key)
    botsWithoutSession.push({ deviceId, agentId: wire })
  }

  // 1. Chief (`super`) first
  const superAgent = mappedAgents.find((a) => a.kind === 'super')
  if (superAgent) {
    const chiefSess = findLatestAgentSession(superAgent, mappedSessions)
    if (chiefSess) addId(chiefSess.id)
    else trackMissingBot(superAgent.deviceId, superAgent.id)
  }

  // 2. Visible custom `server-bot` agents (excluding background workers & project keepers handled next)
  for (const agent of mappedAgents) {
    if (!isBot(agent) || agent.kind === 'super') continue
    if (isBuiltinWorkerBot(agent) || isProjectBotAgent(agent, projectBotIds)) continue
    const latest = findLatestAgentSession(agent, mappedSessions)
    if (latest) addId(latest.id)
    else trackMissingBot(agent.deviceId, agent.id)
  }

  // 3. All active Project Keepers
  const keepers = collectProjectKeepers({ projects, agents: mappedAgents, sessions: mappedSessions })
  const missingKeeperSessionIds: string[] = []
  for (const entry of keepers) {
    const sid = entry.sessionId ?? entry.project.botSessionId ?? undefined
    if (sid) {
      addId(sid)
      if (!sessionIdSet.has(sid)) missingKeeperSessionIds.push(sid)
    } else if (entry.botAgent) {
      trackMissingBot(entry.botAgent.deviceId, entry.botAgent.id)
    }
  }

  // 4. Most recent non-archived regular sessions up to maxRecent (bounded by maxTotal)
  let recentAdded = 0
  const sortedRecent = mappedSessions.slice().sort((a, b) => b.lastAt.localeCompare(a.lastAt))
  for (const s of sortedRecent) {
    if (recentAdded >= maxRecent || orderedIds.length >= maxTotal) break
    if (seen.has(s.id)) continue
    addId(s.id)
    recentAdded++
  }

  return {
    sessionIds: orderedIds,
    missingKeeperSessionIds,
    botsWithoutSession,
  }
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const t = setTimeout(resolve, ms)
    ;(t as unknown as { unref?: () => void }).unref?.()
  })

async function settleAfterHubSwitch(ms: number, sleepFn: (ms: number) => Promise<void>): Promise<void> {
  if (ms <= 0) return
  if (typeof requestAnimationFrame === 'function') {
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
    })
  }
  await sleepFn(ms)
}

function defaultDeps(): MigrationHydrateDeps {
  return {
    getHub,
    setHub,
    hubKey,
    stableHubKey,
    invalidateAllCatalogs,
    fetchDevices: async () => (await hubClient.get<{ devices: HubDevice[] }>('/api/v1/devices')).devices ?? [],
    fetchAgents: async () => (await hubClient.get<{ agents: HubAgent[] }>('/api/v1/agents')).agents ?? [],
    fetchProjects: async () =>
      parseProjectsResponse(await hubClient.get<unknown>('/api/v1/projects?status=active&include_stats=true')),
    fetchSessions: async () => {
      const res = await hubClient.get<{ sessions: SessionMeta[] }>('/api/v1/sessions?limit=100')
      return (res.sessions ?? []).filter(isVisibleLiveSession)
    },
    fetchSessionById: async (id: string) => {
      const res = await hubClient.get<{ session?: SessionMeta }>(`/api/v1/sessions/${encodeURIComponent(id)}`)
      return res?.session && isVisibleLiveSession(res.session) ? res.session : null
    },
    fetchAgentLatestSession: async (deviceId: string, agentId: string) => {
      const qs = new URLSearchParams({ deviceId, agentId, limit: '5' }).toString()
      const res = await hubClient.get<{ sessions?: SessionMeta[] }>(`/api/v1/sessions?${qs}`)
      const list = (res?.sessions ?? []).filter((s) => isVisibleLiveSession(s) && s.state !== 'archived')
      if (list.length === 0) return null
      list.sort((a, b) => (b.lastAt ?? b.createdAt ?? 0) - (a.lastAt ?? a.createdAt ?? 0))
      return list[0] ?? null
    },
    putCache: put,
    hydrateDocs: () => docSync.hydrate(),
    ensureSnapshot: (hk, sid, opts) => ensureSnapshot(hk, sid, opts),
    now: () => Date.now(),
    sleep: defaultSleep,
  }
}

async function runWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return
  let idx = 0
  const slots = Math.max(1, Math.min(concurrency, items.length))
  await Promise.all(
    Array.from({ length: slots }, async () => {
      while (idx < items.length) {
        const cur = items[idx++]!
        await worker(cur)
      }
    }),
  )
}

/**
 * Full client-side sync after a remote switch / migration strategy confirmation.
 * Populates live caches (`devices`, `agents`, `projects`, `sessions`), hydrates Vault docs,
 * and preloads Chief + Bot + Project Keeper + recent conversation snapshots before returning.
 */
export async function hydrateHubAfterMigration(
  opts: HydrateAfterMigrationOptions,
): Promise<HydrateAfterMigrationResult> {
  const d: MigrationHydrateDeps = { ...defaultDeps(), ...(opts.deps ?? {}) }
  const pendingJoinId = opts.pendingJoinId ?? ''
  const maxSessions = opts.maxSessions ?? DEFAULT_MAX_TOTAL_SESSIONS
  const maxRecentSessions = opts.maxRecentSessions ?? DEFAULT_MAX_RECENT_SESSIONS
  const timeoutMs = opts.timeoutMs ?? DEFAULT_OVERALL_TIMEOUT_MS
  const docTimeoutMs = opts.docTimeoutMs ?? DEFAULT_DOC_TIMEOUT_MS
  const hubSettleMs = opts.hubSettleMs ?? 40
  const agentRetryDelayMs = opts.agentRetryDelayMs ?? DEFAULT_AGENT_RETRY_DELAY_MS
  const maxAgentRetries = opts.maxAgentRetries ?? DEFAULT_MAX_AGENT_RETRIES
  const concurrency = opts.concurrency ?? DEFAULT_CONCURRENCY

  const deadline = d.now() + timeoutMs
  let lastPercent = 0
  const emit = (
    step: MigrationProgressEvent['step'],
    percent: number,
    messageKey: string,
    messageParams?: Record<string, string | number>,
  ) => {
    const clamped = Math.max(lastPercent, Math.min(100, Math.round(percent)))
    lastPercent = clamped
    try {
      opts.onProgress?.({
        pendingJoinId,
        step,
        percent: clamped,
        messageKey,
        ...(messageParams ? { messageParams } : {}),
      })
    } catch { /* isolate UI listener */ }
  }

  emit('sync_hub', 72, 'migration.progress.syncHub')

  // 1. Activate the target hub (only dispatch hub-change if URL/token actually changed so we never
  //    needlessly wipe an already-connected remote sessionStore).
  const prevHub = d.getHub()
  if (!isSameHubConfig(prevHub, opts.hub)) {
    d.setHub(opts.hub)
    await settleAfterHubSwitch(hubSettleMs, d.sleep)
  }
  d.invalidateAllCatalogs()

  const activeHub = d.getHub() ?? opts.hub
  const hk = d.hubKey(activeHub)
  const shk = d.stableHubKey(activeHub)

  // 2. Fetch devices, agents, projects, and top sessions in parallel.
  let [devices, agents, projects, sessions] = await Promise.all([
    d.fetchDevices().catch(() => [] as HubDevice[]),
    d.fetchAgents().catch(() => [] as HubAgent[]),
    d.fetchProjects().catch(() => [] as ProjectView[]),
    d.fetchSessions().catch(() => [] as SessionMeta[]),
  ])

  // 3. If Chief / Project Keeper Bots are still coming online right after migration or model sync,
  //    wait briefly (bounded) so their real names and online states are settled before entering Chat.
  if (needsAgentReadinessRetry(agents, projects) && maxAgentRetries > 0 && d.now() < deadline) {
    emit('sync_hub', 75, 'migration.progress.syncBots')
    for (let attempt = 0; attempt < maxAgentRetries && d.now() < deadline; attempt++) {
      const waitMs = Math.min(agentRetryDelayMs, Math.max(0, deadline - d.now()))
      if (waitMs > 0) await d.sleep(waitMs)
      if (d.now() >= deadline) break
      const [nextDevices, nextAgents] = await Promise.all([
        d.fetchDevices().catch(() => devices),
        d.fetchAgents().catch(() => agents),
      ])
      devices = nextDevices
      agents = nextAgents
      if (!needsAgentReadinessRetry(agents, projects)) break
    }
  }

  // 4. Fetch any Keeper / Bot conversations that fell outside the top-100 `/sessions` page.
  let selection = selectPrioritySessionIdsForHydration({
    agents,
    projects,
    sessions,
    maxTotal: maxSessions,
    maxRecent: maxRecentSessions,
  })
  if (
    (selection.missingKeeperSessionIds.length > 0 || selection.botsWithoutSession.length > 0)
    && d.now() < deadline
  ) {
    const extraMetas: SessionMeta[] = []
    const fetchJobs: Array<() => Promise<SessionMeta | null>> = []
    for (const sid of selection.missingKeeperSessionIds.slice(0, MAX_MISSING_SESSION_FETCHES)) {
      fetchJobs.push(() => d.fetchSessionById(sid).catch(() => null))
    }
    const botBudget = Math.max(0, MAX_MISSING_SESSION_FETCHES - fetchJobs.length)
    for (const bot of selection.botsWithoutSession.slice(0, botBudget)) {
      fetchJobs.push(() => d.fetchAgentLatestSession(bot.deviceId, bot.agentId).catch(() => null))
    }
    await runWithConcurrency(fetchJobs, concurrency, async (job) => {
      if (d.now() >= deadline) return
      const meta = await job()
      if (meta) extraMetas.push(meta)
    })
    if (extraMetas.length > 0) {
      const byId = new Map(sessions.map((s) => [s.id, s]))
      for (const m of extraMetas) byId.set(m.id, m)
      sessions = [...byId.values()].sort(
        (a, b) => (b.lastAt ?? b.createdAt ?? 0) - (a.lastAt ?? a.createdAt ?? 0),
      )
      selection = selectPrioritySessionIdsForHydration({
        agents,
        projects,
        sessions,
        maxTotal: maxSessions,
        maxRecent: maxRecentSessions,
      })
    }
  }

  // 5. Commit all live lists atomically to the exact cache keys read by `useLive*` hooks.
  d.putCache(`live:${hk}:devices`, devices, `live:${shk}:devices`)
  d.putCache(`live:${hk}:agents`, agents, `live:${shk}:agents`)
  d.putCache(
    `live:${hk}:projects:status=active&include_stats=true`,
    projects,
    `live:${shk}:projects:status=active&include_stats=true`,
  )
  d.putCache(`live:${hk}:projects:status=active`, projects, `live:${shk}:projects:status=active`)
  d.putCache(`live:${hk}:sessions`, sessions.map(stripHeavySessionListFields), `live:${shk}:sessions`)

  // 6. Hydrate Vault documents / folders / bot profiles before entering the app.
  emit('sync_docs', 80, 'migration.progress.syncDocs')
  let docsCount = 0
  if (d.now() < deadline) {
    const remaining = Math.max(100, Math.min(docTimeoutMs, deadline - d.now()))
    let docTimer: ReturnType<typeof setTimeout> | undefined
    try {
      docsCount = await Promise.race([
        d.hydrateDocs().catch(() => 0),
        new Promise<number>((resolve) => {
          docTimer = setTimeout(() => resolve(0), remaining)
          ;(docTimer as unknown as { unref?: () => void }).unref?.()
        }),
      ])
    } finally {
      if (docTimer !== undefined) clearTimeout(docTimer)
    }
  }

  // 7. Pre-hydrate Chief + Bot + Project Keeper + recent conversation snapshots into `sessionStore`.
  const targetIds = selection.sessionIds
  let hydratedSessions = 0
  let completed = 0
  let timedOut = false

  if (targetIds.length > 0 && d.now() < deadline) {
    emit('sync_sessions', 84, 'migration.progress.syncSessionsCount', {
      done: 0,
      total: targetIds.length,
    })
    await runWithConcurrency(targetIds, concurrency, async (sid) => {
      const rem = deadline - d.now()
      if (rem <= 0) {
        timedOut = true
        return
      }
      let snapTimer: ReturnType<typeof setTimeout> | undefined
      try {
        const settled = await Promise.race([
          d.ensureSnapshot(hk, sid, { history: false, authoritative: true }).then(() => true).catch(() => false),
          new Promise<boolean>((resolve) => {
            snapTimer = setTimeout(() => resolve(false), rem)
            ;(snapTimer as unknown as { unref?: () => void }).unref?.()
          }),
        ])
        if (settled) hydratedSessions++
        else if (d.now() >= deadline) timedOut = true
      } finally {
        if (snapTimer !== undefined) clearTimeout(snapTimer)
      }
      completed++
      const pct = 84 + Math.round((completed / targetIds.length) * 14)
      emit('sync_sessions', pct, 'migration.progress.syncSessionsCount', {
        done: completed,
        total: targetIds.length,
      })
    })
  } else {
    emit('sync_sessions', 96, 'migration.progress.syncSessions')
    if (targetIds.length > 0 && d.now() >= deadline) timedOut = true
  }

  emit('done', 100, 'migration.progress.done')
  return {
    devicesCount: devices.length,
    agentsCount: agents.length,
    projectsCount: projects.length,
    sessionsCount: sessions.length,
    docsCount,
    hydratedSessions,
    totalTargetSessions: targetIds.length,
    timedOut,
  }
}
