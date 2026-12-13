// Which dsh sessions are the Chief's (and which belong to Managed Project Bots)?
// ds-bot keeps its team in state.json (read-only here: ds-bot holds the lock, detects outside edits,
// and the hub, not state.json, is the source of truth for tasks and project bindings).
import { readFileSync, statSync } from 'node:fs'

export interface ChiefLocator {
  /** True when `sessionId` is the Chief's chat (current part or an open part). */
  isChief(sessionId: string): boolean
  /** Sessions currently speaking for the Chief. */
  chiefSessionIds(): string[]
  /** Sessions belonging to a specific Bot `agentId` (e.g. a Managed Project Bot). */
  botSessionIds?(agentId: string): string[]
  /** Resolve a DSH native session id back to its owning Bot `agentId`. */
  agentIdForSession?(sessionId: string): string | undefined
  /** True when `sessionId` belongs to a Managed Project Bot (never treated as Chief). */
  isProjectBotSession?(sessionId: string): boolean
  /** True when `sessionId` belongs to a built-in worker Bot (信息源Bot / 简报Bot). */
  isBuiltInWorkerSession?(sessionId: string): boolean
}

export interface BotRecord {
  id?: unknown
  name?: unknown
  role?: unknown
  brief?: unknown
  instructions?: unknown
  projectId?: unknown
  sessionId?: unknown
  openParts?: unknown
}
export interface StateFile { mainBotIds?: unknown; bots?: unknown }

const str = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined)

export const PROJECT_BOT_BRIEF = '项目管家'
export const PROJECT_BOT_ROLE = 'project-bot'

/** True when a DS-Bot state record represents a Managed Project Bot. */
export function isProjectBotRecord(bot: BotRecord | undefined, knownProjectBotIds?: ReadonlySet<string>): boolean {
  if (bot === undefined || bot === null) return false
  const id = str(bot.id)
  if (id !== undefined && knownProjectBotIds?.has(id) === true) return true
  if (bot.brief === PROJECT_BOT_BRIEF || bot.role === PROJECT_BOT_ROLE || bot.role === PROJECT_BOT_BRIEF) return true
  if (str(bot.projectId) !== undefined) return true
  if (typeof bot.instructions === 'string' && bot.instructions.includes(`职责：${PROJECT_BOT_BRIEF}`)) return true
  return false
}

/** True when a DS-Bot state record represents a built-in Monitor or Reporter worker Bot (not the Chief). */
export function isBuiltInWorkerBotRecord(bot: BotRecord | undefined): boolean {
  if (bot === undefined || bot === null) return false
  const name = typeof bot.name === 'string' ? bot.name.trim().toLowerCase() : ''
  const brief = typeof bot.brief === 'string' ? bot.brief.trim().toLowerCase() : ''
  if (name === '信息源bot' || name === '简报bot' || name === '监控员' || name === '报告员') return true
  if (brief === '信息源整理 bot' || brief === '定期简报 bot' || brief === '信息源监控员' || brief === '定期报告员') return true
  return false
}

function collectBotSessions(key: string, bot: BotRecord): string[] {
  const ids = new Set<string>()
  const current = str(bot.sessionId) ?? str(bot.id) ?? key
  if (current !== '') ids.add(current)
  if (Array.isArray(bot.openParts)) {
    for (const part of bot.openParts as Array<{ sessionId?: unknown }>) {
      const sid = str(part?.sessionId)
      if (sid !== undefined) ids.add(sid)
    }
  }
  return [...ids]
}

/** Pure extraction of Chief sessions, excluding Project Bots, 监控员, 报告员, and custom subordinate Bots. */
export function chiefSessionsOf(state: StateFile, chiefName: string, knownProjectBotIds?: ReadonlySet<string>): string[] {
  const bots = state.bots !== null && typeof state.bots === 'object' ? Object.entries(state.bots as Record<string, BotRecord>) : []
  const mainIds = Array.isArray(state.mainBotIds) ? state.mainBotIds.filter((id): id is string => typeof id === 'string') : []
  const mains = bots.filter(([id, bot]) => {
    const botId = str(bot.id) ?? id
    if (!mainIds.includes(botId)) return false
    if (isProjectBotRecord(bot, knownProjectBotIds)) return false
    if (isBuiltInWorkerBotRecord(bot)) return false
    // User-created custom Bots always carry `role: 'AnywhereAI Bot'`; never mistake one for the built-in Chief.
    if (bot.role === 'AnywhereAI Bot' && bot.name !== chiefName) return false
    return true
  })
  const chosen = mains.find(([, bot]) => bot.name === chiefName) ?? mains[0]
  if (chosen === undefined) return []
  const [key, bot] = chosen
  return collectBotSessions(key, bot)
}

/** Pure extraction of all native session ids (current + openParts) belonging to one Bot `agentId`. */
export function botSessionsOf(state: StateFile, agentId: string): string[] {
  if (agentId === '') return []
  const bots = state.bots !== null && typeof state.bots === 'object' ? Object.entries(state.bots as Record<string, BotRecord>) : []
  for (const [key, bot] of bots) {
    const botId = str(bot.id) ?? key
    if (botId === agentId) return collectBotSessions(key, bot)
  }
  return []
}

interface ParsedTeamState {
  chiefIds: string[]
  agentToSessions: Map<string, string[]>
  sessionToAgent: Map<string, string>
  projectBotSessions: Set<string>
  workerBotSessions: Set<string>
}

function parseTeamState(state: StateFile, chiefName: string): ParsedTeamState {
  const chiefIds = chiefSessionsOf(state, chiefName)
  const agentToSessions = new Map<string, string[]>()
  const sessionToAgent = new Map<string, string>()
  const projectBotSessions = new Set<string>()
  const workerBotSessions = new Set<string>()
  const bots = state.bots !== null && typeof state.bots === 'object' ? Object.entries(state.bots as Record<string, BotRecord>) : []
  for (const [key, bot] of bots) {
    if (bot === null || typeof bot !== 'object') continue
    const botId = str(bot.id) ?? key
    const sids = collectBotSessions(key, bot)
    agentToSessions.set(botId, sids)
    const isProj = isProjectBotRecord(bot)
    const isWorker = isBuiltInWorkerBotRecord(bot)
    for (const sid of sids) {
      sessionToAgent.set(sid, botId)
      if (isProj) projectBotSessions.add(sid)
      if (isWorker) workerBotSessions.add(sid)
    }
  }
  return { chiefIds, agentToSessions, sessionToAgent, projectBotSessions, workerBotSessions }
}

/** Reads state.json on demand, re-parsing only when inode/mtime/ctime/size changed. Never writes. */
export class StateJsonLocator implements ChiefLocator {
  private readonly path: string
  private readonly chiefName: string
  private stamp = ''
  private parsed: ParsedTeamState = {
    chiefIds: [],
    agentToSessions: new Map(),
    sessionToAgent: new Map(),
    projectBotSessions: new Set(),
    workerBotSessions: new Set(),
  }

  constructor(path: string, chiefName: string) {
    this.path = path
    this.chiefName = chiefName
  }

  private refresh(): ParsedTeamState {
    try {
      const stat = statSync(this.path)
      const stamp = `${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`
      if (stamp !== this.stamp) {
        this.parsed = parseTeamState(JSON.parse(readFileSync(this.path, 'utf8')) as StateFile, this.chiefName)
        this.stamp = stamp
      }
    } catch {
      // Missing or mid-rename file: keep the last good answer; ds-bot writes via tmp + rename.
    }
    return this.parsed
  }

  chiefSessionIds(): string[] {
    return this.refresh().chiefIds
  }

  isChief(sessionId: string): boolean {
    return this.refresh().chiefIds.includes(sessionId)
  }

  botSessionIds(agentId: string): string[] {
    return this.refresh().agentToSessions.get(agentId) ?? []
  }

  agentIdForSession(sessionId: string): string | undefined {
    return this.refresh().sessionToAgent.get(sessionId)
  }

  isProjectBotSession(sessionId: string): boolean {
    return this.refresh().projectBotSessions.has(sessionId)
  }

  isBuiltInWorkerSession(sessionId: string): boolean {
    return this.refresh().workerBotSessions.has(sessionId)
  }
}

export interface StaticLocatorOptions {
  botSessions?: Record<string, Iterable<string>>
  projectBotAgentIds?: Iterable<string>
  workerBotAgentIds?: Iterable<string>
}

/** Fixed list, for tests and for hosts that know the Chief's and Bots' sessions another way. */
export class StaticChiefLocator implements ChiefLocator {
  readonly ids: Set<string>
  private readonly agentToSessions = new Map<string, string[]>()
  private readonly sessionToAgent = new Map<string, string>()
  private readonly projectBotSessions = new Set<string>()
  private readonly workerBotSessions = new Set<string>()

  constructor(ids: Iterable<string>, options: StaticLocatorOptions = {}) {
    this.ids = new Set(ids)
    const projAgents = new Set(options.projectBotAgentIds ?? [])
    const workerAgents = new Set(options.workerBotAgentIds ?? [])
    if (options.botSessions !== undefined) {
      for (const [agentId, sids] of Object.entries(options.botSessions)) {
        const list = [...sids]
        this.agentToSessions.set(agentId, list)
        const isProj = projAgents.has(agentId)
        const isWorker = workerAgents.has(agentId)
        for (const sid of list) {
          this.sessionToAgent.set(sid, agentId)
          if (isProj) this.projectBotSessions.add(sid)
          if (isWorker) this.workerBotSessions.add(sid)
        }
      }
    }
  }

  chiefSessionIds(): string[] { return [...this.ids] }
  isChief(sessionId: string): boolean { return this.ids.has(sessionId) }
  botSessionIds(agentId: string): string[] { return this.agentToSessions.get(agentId) ?? [] }
  agentIdForSession(sessionId: string): string | undefined { return this.sessionToAgent.get(sessionId) }
  isProjectBotSession(sessionId: string): boolean { return this.projectBotSessions.has(sessionId) }
  isBuiltInWorkerSession(sessionId: string): boolean { return this.workerBotSessions.has(sessionId) }
}

export interface ServerRegistryBotHint {
  id: string
  kind: 'chief' | 'monitor' | 'reporter' | 'project' | 'custom' | 'external'
  primarySessionId?: string | null
  hostAgentId?: string | null
}

/**
 * Dual-run Bot Locator: reads authoritative Bot roles (`project`, `monitor`, `reporter`, `chief`, `custom`)
 * from Core's server-side Bot Registry while mirroring native DS-Bot session IDs (`openParts` / `sessionId`)
 * from `StateJsonLocator` (or any wrapped `ChiefLocator`) until full state.json retirement.
 */
export class RegistryBackedLocator implements ChiefLocator {
  private readonly fallback: ChiefLocator
  private readonly byId = new Map<string, ServerRegistryBotHint>()
  private readonly sessionToBotId = new Map<string, string>()

  constructor(fallback: ChiefLocator, initialBots: readonly ServerRegistryBotHint[] = []) {
    this.fallback = fallback
    this.updateRegistry(initialBots)
  }

  updateRegistry(bots: readonly ServerRegistryBotHint[]): void {
    this.byId.clear()
    this.sessionToBotId.clear()
    for (const b of bots) {
      this.byId.set(b.id, b)
      if (b.primarySessionId) this.sessionToBotId.set(b.primarySessionId, b.id)
      if (b.hostAgentId && b.hostAgentId !== b.id) {
        this.sessionToBotId.set(b.hostAgentId, b.id)
      }
    }
  }

  isChief(sessionId: string): boolean {
    const mapped = this.sessionToBotId.get(sessionId)
    if (mapped !== undefined) return mapped === 'chief'
    return this.fallback.isChief(sessionId)
  }

  chiefSessionIds(): string[] {
    const ids = new Set(this.fallback.chiefSessionIds())
    const chief = this.byId.get('chief')
    if (chief?.primarySessionId) ids.add(chief.primarySessionId)
    return [...ids]
  }

  botSessionIds(agentId: string): string[] {
    const ids = new Set(this.fallback.botSessionIds?.(agentId) ?? [])
    const reg = this.byId.get(agentId)
    if (reg?.primarySessionId) ids.add(reg.primarySessionId)
    return [...ids]
  }

  agentIdForSession(sessionId: string): string | undefined {
    return this.sessionToBotId.get(sessionId) ?? this.fallback.agentIdForSession?.(sessionId)
  }

  isProjectBotSession(sessionId: string): boolean {
    const botId = this.agentIdForSession(sessionId)
    if (botId !== undefined) {
      const reg = this.byId.get(botId)
      if (reg) return reg.kind === 'project'
    }
    return this.fallback.isProjectBotSession?.(sessionId) === true
  }

  isBuiltInWorkerSession(sessionId: string): boolean {
    const botId = this.agentIdForSession(sessionId)
    if (botId !== undefined) {
      const reg = this.byId.get(botId)
      if (reg) return reg.kind === 'monitor' || reg.kind === 'reporter'
    }
    return this.fallback.isBuiltInWorkerSession?.(sessionId) === true
  }
}
