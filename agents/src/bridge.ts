// anywhere-bridge core. Talks to dsh only through the `BridgeHost` interface, so it runs under a fake host
// in tests and under the real dsh adapter (dsh-adapter.ts) in production.
import { BoardInjector, BOARD_SOURCE_KIND, ProjectBoardInjector } from './board.ts'
import { BotMemoryInjector, MEMORY_SOURCE_KIND } from './memory.ts'
import { VaultOverviewInjector, VAULT_SOURCE_KIND } from './vault.ts'
import type { BridgeConfig } from './config.ts'

/** Source kind for the hidden daily-digest prompt; the Web transcript drops it (the assistant reply stays). */
export const DAILY_DIGEST_SOURCE_KIND = 'anywhere-daily-digest'
const DAILY_POLL_MS = 30_000
const PROJECT_BOT_SYNC_TTL_MS = 10_000
import { EVENT_SOURCE_KIND, isChiefDelivery, parseHubEvent, WakeQueue, type HubEvent } from './events.ts'
import { createHubClient, mcpServerConfig, type FetchLike, type HubClient, type ProjectBotDescriptor, type WakeItem } from './hub-client.ts'
import type { ChiefLocator } from './locator.ts'
import { subscribe, type SubscribeOptions } from './sse.ts'
import { TIME_SOURCE_KIND, TimeZoneSource, timeContextLine } from './time.ts'

/** The slice of a dsh Agent the bridge uses. */
export interface AgentLike {
  readonly id: string
  followup(message: unknown): void
}

export interface BridgeHost {
  /** Build a model-visible user message with the given source kind (dsh: createUserMessage). */
  makeMessage(text: string, kind: string): unknown
  /** Attach the hub MCP server to this agent's scope (dsh: mount @deepseek-ai/dsh-mcp-client). */
  mountMcp(agent: AgentLike, server: ReturnType<typeof mcpServerConfig>): Promise<void>
  /** The Agent of a session (dsh: sessionController.resolveAgent), loading it when it is not live. */
  agentOf(sessionId: string): Promise<AgentLike | undefined>
  /** Optional durable flush after enqueuing a wake into the runtime inbox (dsh: sessions.flush). */
  flushSession?(agent: AgentLike): Promise<void>
  /** Optional runtime check for whether a session is currently mid-turn. */
  isSessionBusy?(sessionId: string): boolean
}

export interface Logger {
  info(message: string): void
  warn(message: string): void
}

export interface PreStepInput {
  agent: AgentLike
  turn: number
  step: number
  signal: AbortSignal
}

export interface BridgeOptions {
  config: BridgeConfig
  host: BridgeHost
  locator: ChiefLocator
  hub?: HubClient
  fetch?: FetchLike
  log?: Logger
  sleep?: SubscribeOptions['sleep']
}

const quiet: Logger = { info() {}, warn() {} }

export class AnywhereBridge {
  readonly config: BridgeConfig
  private readonly host: BridgeHost
  private readonly locator: ChiefLocator
  private readonly hub: HubClient
  private readonly log: Logger
  private readonly board: BoardInjector
  private readonly projectBoard: ProjectBoardInjector
  private readonly vault: VaultOverviewInjector
  private readonly memory: BotMemoryInjector
  private readonly timeZone: TimeZoneSource
  private readonly wake: WakeQueue
  private readonly sleep: SubscribeOptions['sleep']
  private readonly mounted = new WeakMap<object, Promise<void>>()
  private readonly projectBots = new Map<string, ProjectBotDescriptor>()
  private projectBotsSyncedAt = 0
  private projectBotsLastOk = true
  private projectBotsSyncing: Promise<void> | undefined
  private abort: AbortController | undefined
  private delivering: Promise<void> = Promise.resolve()
  private loop: Promise<void> | undefined
  private dailyTimer: ReturnType<typeof setInterval> | undefined
  private dailyBusy = false
  private wakeTimer: ReturnType<typeof setInterval> | undefined
  private wakeBusy = false
  private readonly activeSessions = new Set<string>()
  private readonly pendingMessages = new Map<string, Array<{ text: string; kind: string; count: number; stat: 'wake' | 'daily' }>>()
  private readonly unifiedInjectionState = new Map<string, { contractHash?: string; sectionHashes: Record<string, string>; reset?: boolean }>()
  private unifiedInjectionDisabled = false
  streamState: 'idle' | 'connecting' | 'open' | 'closed' | 'error' = 'idle'
  /** Counters for tests and diagnostics (no content). */
  readonly stats = { boardInjected: 0, boardSkipped: 0, vaultInjected: 0, vaultSkipped: 0, memoryInjected: 0, memorySkipped: 0, unreachableNotices: 0, wakesDelivered: 0, wakesDropped: 0, wakesDeferredBusy: 0, eventsSeen: 0, dailyDelivered: 0, dailySkipped: 0, unifiedPrepared: 0, unifiedAcked: 0, unifiedDriftDetected: 0 }

  constructor(options: BridgeOptions) {
    this.config = options.config
    this.host = options.host
    this.locator = options.locator
    this.hub = options.hub ?? createHubClient(options.config, options.fetch)
    this.log = options.log ?? quiet
    this.sleep = options.sleep
    this.board = new BoardInjector(this.hub, options.config.boardMaxChars)
    this.projectBoard = new ProjectBoardInjector(this.hub, options.config.boardMaxChars)
    this.vault = new VaultOverviewInjector(this.hub, options.config.vaultOverviewMaxChars)
    this.memory = new BotMemoryInjector(this.hub, options.config.botMemoryMaxChars)
    this.timeZone = new TimeZoneSource((signal) => this.hub.userTimezone(signal), options.config.userTimezone)
    this.wake = new WakeQueue(options.config.wakeBatchMs, (text, events) => this.deliverWake(text, events))
  }

  private isKnownProjectBotSession(sessionId: string): boolean {
    if (this.locator.isProjectBotSession?.(sessionId) === true) return true
    const agentId = this.locator.agentIdForSession?.(sessionId)
    return agentId !== undefined && this.projectBots.has(agentId)
  }

  private async syncProjectBots(force = false, signal?: AbortSignal): Promise<void> {
    if (typeof this.hub.fetchProjectBots !== 'function') return
    if (!force && this.projectBotsSyncedAt > 0 && Date.now() - this.projectBotsSyncedAt < PROJECT_BOT_SYNC_TTL_MS) {
      return
    }
    if (this.projectBotsSyncing !== undefined) return this.projectBotsSyncing
    const run = (async () => {
      try {
        const list = await this.hub.fetchProjectBots!(signal)
        this.projectBotsSyncedAt = Date.now()
        if (!Array.isArray(list)) {
          this.projectBotsLastOk = false
          return
        }
        this.projectBotsLastOk = true
        this.projectBots.clear()
        for (const item of list) this.projectBots.set(item.botAgentId, item)
      } catch {
        this.projectBotsSyncedAt = Date.now()
        this.projectBotsLastOk = false
        // Best-effort discovery; fail-closed elsewhere.
      } finally {
        this.projectBotsSyncing = undefined
      }
    })()
    this.projectBotsSyncing = run
    return run
  }

  private async resolveProjectForSession(sessionId: string, signal?: AbortSignal): Promise<ProjectBotDescriptor | undefined> {
    const agentId = this.locator.agentIdForSession?.(sessionId)
    if (agentId === undefined) return undefined
    const isProjSession = this.locator.isProjectBotSession?.(sessionId) === true
    const force = isProjSession && !this.projectBots.has(agentId) && this.projectBotsLastOk
    await this.syncProjectBots(force, signal)
    return this.projectBots.get(agentId)
  }

  /** agent/created: attach the hub MCP to the Chief. Never mounts Chief's MCP on Project Bots. */
  async onAgentCreated(agent: AgentLike): Promise<void> {
    if (!this.config.mountMcp) return
    if (this.locator.isChief(agent.id)) { await this.ensureMcp(agent); return }
    if (this.isKnownProjectBotSession(agent.id)) return
    // ds-bot records a brand-new Bot's session in state.json just after the Agent exists (store.js save()),
    // so the first look can miss the Chief. Look again shortly; tools then join from the next step.
    void this.recheck(agent)
  }

  private async recheck(agent: AgentLike): Promise<void> {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 250))
      if (this.mounted.has(agent)) return
      if (this.isKnownProjectBotSession(agent.id)) return
      if (this.locator.isChief(agent.id)) { await this.ensureMcp(agent); return }
    }
  }

  private async tryUnifiedPreStep(botId: string, input: PreStepInput): Promise<unknown[] | undefined> {
    if (this.config.unifiedInjection !== true || this.unifiedInjectionDisabled) return undefined
    if (typeof this.hub.prepareInjection !== 'function') return undefined
    const sid = input.agent.id
    const prev = this.unifiedInjectionState.get(sid) ?? { sectionHashes: {} }
    const executionMode = this.config.executionMode ?? 'server'
    const res = await this.hub.prepareInjection(
      botId,
      {
        turn: input.turn,
        executorKind: 'dsh-builtin',
        executionMode,
        hostDelegate: botId !== 'chief',
        clientState: {
          ...(prev.contractHash && !prev.reset ? { contractHash: prev.contractHash } : {}),
          sectionHashes: prev.reset ? {} : prev.sectionHashes,
          ...(prev.reset ? { reset: true } : {}),
        },
      },
      input.signal,
    )
    if (res.kind === 'unsupported') {
      this.unifiedInjectionDisabled = true
      return undefined
    }
    if (res.kind !== 'ok') return undefined

    this.stats.unifiedPrepared += 1
    const { bundle } = res
    const nextHashes: Record<string, string> = prev.reset ? {} : { ...prev.sectionHashes }
    const out: unknown[] = []
    const appliedSections: string[] = []
    for (const delta of bundle.contextDeltas) {
      if (delta.kind === 'time' && !this.config.injectTime) continue
      if ((delta.kind === 'board' || delta.kind === 'project_board') && !this.config.injectBoard) continue
      if (delta.kind === 'vault_overview' && !this.config.injectVault) continue
      if (delta.kind === 'memory' && !this.config.injectMemory) continue
      nextHashes[delta.kind] = delta.hash
      appliedSections.push(delta.kind)
      out.push(this.host.makeMessage(delta.text, delta.sourceKind))
      if (delta.kind === 'board' || delta.kind === 'project_board') this.stats.boardInjected += 1
      else if (delta.kind === 'vault_overview') this.stats.vaultInjected += 1
      else if (delta.kind === 'memory') this.stats.memoryInjected += 1
    }
    for (const skipped of bundle.skippedSections) {
      if (skipped === 'board' || skipped === 'project_board') this.stats.boardSkipped += 1
      else if (skipped === 'vault_overview') this.stats.vaultSkipped += 1
      else if (skipped === 'memory') this.stats.memorySkipped += 1
    }
    this.unifiedInjectionState.delete(sid)
    this.unifiedInjectionState.set(sid, { contractHash: bundle.contract.hash, sectionHashes: nextHashes, reset: false })
    if (this.unifiedInjectionState.size > 256) {
      const oldest = this.unifiedInjectionState.keys().next().value
      if (oldest !== undefined) this.unifiedInjectionState.delete(oldest)
    }

    if (typeof this.hub.ackInjection === 'function') {
      void this.hub.ackInjection(
        botId,
        {
          receiptId: bundle.receiptId,
          appliedBundleHash: bundle.bundleHash,
          appliedContractHash: bundle.contract.hash,
          appliedSections,
          mountedTools: bundle.toolSurface.allowedTools,
          executorKind: 'dsh-builtin',
          executionMode,
          hostDelegate: botId !== 'chief',
        },
        input.signal,
      ).then((ackRes) => {
        if (ackRes.ok) this.stats.unifiedAcked += 1
        if (ackRes.driftDetected) this.stats.unifiedDriftDetected += 1
      }).catch(() => undefined)
    }
    return out
  }

  /**
   * agent/pre-step: the messages to append to this step's request (possibly none).
   * Only the first step of a turn gets a board, and only when its text changed since the last injection,
   * so the conversation stays append-only (prefix cache intact) and grows only on real change.
   * Managed Project Bots receive ONLY `[当前时间]` + their scoped Project Board (never Chief's MCP, `chief_board`,
   * or `vault_overview`).
   */
  async onPreStep(input: PreStepInput): Promise<unknown[]> {
    const { agent } = input
    if (!this.locator.isChief(agent.id)) {
      if (input.step !== 1) return []
      const owningBotForUnified = this.locator.agentIdForSession?.(agent.id)
      if (owningBotForUnified !== undefined && this.locator.isBuiltInWorkerSession?.(agent.id) !== true) {
        const unifiedOut = await this.tryUnifiedPreStep(owningBotForUnified, input)
        if (unifiedOut !== undefined) return unifiedOut
      }
      const proj = await this.resolveProjectForSession(agent.id, input.signal)
      if (proj === undefined) {
        // Custom subordinate `server-bot` sessions (not Chief, not Project Bot, not built-in Monitor/Reporter)
        // receive `[当前时间]` + their scoped global/personal long-term memory snapshot (never Chief's board/vault).
        const owningBot = this.locator.agentIdForSession?.(agent.id)
        if (owningBot !== undefined && this.locator.isBuiltInWorkerSession?.(agent.id) !== true) {
          const out: unknown[] = []
          const [zone, memDecision] = await Promise.all([
            this.config.injectTime ? this.timeZone.zone(input.signal) : Promise.resolve(undefined),
            this.config.injectMemory ? this.memory.next(agent.id, owningBot, input.signal) : Promise.resolve(undefined),
          ])
          if (this.config.injectTime && zone !== undefined) out.push(this.host.makeMessage(timeContextLine(new Date(), zone), TIME_SOURCE_KIND))
          if (memDecision !== undefined) {
            if (memDecision.kind === 'skip') { this.stats.memorySkipped += 1 }
            else {
              this.stats.memoryInjected += 1
              out.push(this.host.makeMessage(memDecision.text, MEMORY_SOURCE_KIND))
            }
          }
          return out
        }
        return []
      }
      const out: unknown[] = []
      const [zone, projBoardDecision, memDecision] = await Promise.all([
        this.config.injectTime ? this.timeZone.zone(input.signal) : Promise.resolve(undefined),
        this.config.injectBoard ? this.projectBoard.next(agent.id, proj.projectId, input.signal) : Promise.resolve(undefined),
        this.config.injectMemory ? this.memory.next(agent.id, proj.botAgentId, input.signal) : Promise.resolve(undefined),
      ])
      if (this.config.injectTime && zone !== undefined) out.push(this.host.makeMessage(timeContextLine(new Date(), zone), TIME_SOURCE_KIND))
      if (projBoardDecision !== undefined) {
        if (projBoardDecision.kind === 'skip') { this.stats.boardSkipped += 1 }
        else {
          this.stats.boardInjected += 1
          if (projBoardDecision.reason === 'unreachable') this.stats.unreachableNotices += 1
          out.push(this.host.makeMessage(projBoardDecision.text, BOARD_SOURCE_KIND))
        }
      }
      if (memDecision !== undefined) {
        if (memDecision.kind === 'skip') { this.stats.memorySkipped += 1 }
        else {
          this.stats.memoryInjected += 1
          out.push(this.host.makeMessage(memDecision.text, MEMORY_SOURCE_KIND))
        }
      }
      return out
    }
    // The first Chief session of a fresh team is recorded after its agent exists: mount lazily here.
    if (this.config.mountMcp) await this.ensureMcp(agent)
    if (input.step !== 1) return []
    const unifiedChiefOut = await this.tryUnifiedPreStep('chief', input)
    if (unifiedChiefOut !== undefined) return unifiedChiefOut
    // The user's local time comes first on every turn, so relative dates ("today", "Friday") never need a question.
    // Board, Vault overview, and Memory snapshot are fetched in parallel (bounded + hash/ETag gated) with zero extra latency.
    const out: unknown[] = []
    const [zone, boardDecision, vaultDecision, memDecision] = await Promise.all([
      this.config.injectTime ? this.timeZone.zone(input.signal) : Promise.resolve(undefined),
      this.config.injectBoard ? this.board.next(agent.id, input.signal) : Promise.resolve(undefined),
      this.config.injectVault ? this.vault.next(agent.id, input.signal) : Promise.resolve(undefined),
      this.config.injectMemory ? this.memory.next(agent.id, 'chief', input.signal) : Promise.resolve(undefined),
    ])
    if (this.config.injectTime && zone !== undefined) out.push(this.host.makeMessage(timeContextLine(new Date(), zone), TIME_SOURCE_KIND))
    if (boardDecision !== undefined) {
      if (boardDecision.kind === 'skip') { this.stats.boardSkipped += 1 }
      else {
        this.stats.boardInjected += 1
        if (boardDecision.reason === 'unreachable') this.stats.unreachableNotices += 1
        out.push(this.host.makeMessage(boardDecision.text, BOARD_SOURCE_KIND))
      }
    }
    if (vaultDecision !== undefined) {
      if (vaultDecision.kind === 'skip') { this.stats.vaultSkipped += 1 }
      else {
        this.stats.vaultInjected += 1
        out.push(this.host.makeMessage(vaultDecision.text, VAULT_SOURCE_KIND))
      }
    }
    if (memDecision !== undefined) {
      if (memDecision.kind === 'skip') { this.stats.memorySkipped += 1 }
      else {
        this.stats.memoryInjected += 1
        out.push(this.host.makeMessage(memDecision.text, MEMORY_SOURCE_KIND))
      }
    }
    return out
  }

  private ensureMcp(agent: AgentLike): Promise<void> {
    let held = this.mounted.get(agent)
    if (held === undefined) {
      held = this.host.mountMcp(agent, mcpServerConfig(this.config)).catch((error: unknown) => {
        this.log.warn(`anywhere-bridge: hub MCP not mounted: ${error instanceof Error ? error.message : 'error'}`)
      })
      this.mounted.set(agent, held)
    }
    return held
  }

  /** Start the events subscription + the Core-owned daily journal poll. Idempotent. */
  start(): void {
    if (this.abort !== undefined) return
    const abort = new AbortController()
    this.abort = abort
    // Daily digest runs independently of the wake stream: the Core decides due-ness; this poll only carries the prompt.
    this.dailyTimer ??= setInterval(() => void this.dailyTick(), DAILY_POLL_MS)
    this.dailyTimer.unref?.()
    // Durable wake queue: this is now the wake transport. The SSE subscription below is still used for the board's
    // event freshness counters, but it no longer starts extra turns (otherwise a queued wake and its SSE copy would both
    // deliver). Existing dispatch receipts are enqueued by Core and arrive here exactly once.
    if (this.config.wakeTransport === 'queue') {
      this.wakeTimer ??= setInterval(() => void this.wakeTick(), 2_000)
      this.wakeTimer.unref?.()
    }
    if (!this.config.wakeOnEvents) return
    this.loop = subscribe({
      hub: this.hub,
      backoffInitialMs: this.config.sseBackoffInitialMs,
      backoffMaxMs: this.config.sseBackoffMaxMs,
      ...(this.sleep === undefined ? {} : { sleep: this.sleep }),
      onState: (state, detail) => {
        this.streamState = state
        if (state === 'error') this.log.warn(`anywhere-bridge: events stream error: ${detail ?? ''}`)
        else if (state === 'open') this.log.info('anywhere-bridge: events stream open')
      },
      onMessage: (message) => {
        const event = parseHubEvent(message)
        if (event === undefined) return
        this.stats.eventsSeen += 1
        // General activity updates the digest/board for on-demand inspection.
        // Only an explicit dispatch receipt schedules a Chief model turn.
        if (this.config.wakeTransport !== 'sse') return
        if (!isChiefDelivery(event, this.config.ownSessionIds)) return
        this.wake.add(event)
      },
    }, abort.signal)
  }

  /** Track active turns so incoming system messages always queue instead of splicing into a live turn.
   *  Also invalidates cached memory/vault hashes on compaction so fresh context re-injects on the next turn. */
  onSessionEvent(sessionId: string, event: { type?: string }): void {
    if (event.type === 'compaction/end' || event.type === 'compaction/summary') {
      this.memory.forget(sessionId)
      this.vault.forget(sessionId)
      const prevInj = this.unifiedInjectionState.get(sessionId)
      if (prevInj) prevInj.reset = true
      return
    }
    if (event.type === 'turn/start') {
      this.activeSessions.add(sessionId)
      return
    }
    if (event.type === 'turn/end') {
      this.activeSessions.delete(sessionId)
      const q = this.pendingMessages.get(sessionId)
      if (q && q.length > 0) {
        const next = q.shift()!
        if (q.length === 0) this.pendingMessages.delete(sessionId)
        this.delivering = this.delivering.then(() => this.flushPendingMessage(sessionId, next))
        return
      }
      if (this.config.wakeTransport === 'queue' && this.abort !== undefined && !this.abort.signal.aborted) {
        void this.wakeTick()
      }
    }
  }

  private isSessionBusy(sessionId: string): boolean {
    return this.activeSessions.has(sessionId) || this.host.isSessionBusy?.(sessionId) === true
  }

  private enqueuePendingMessage(sessionId: string, item: { text: string; kind: string; count: number; stat: 'wake' | 'daily' }): void {
    let q = this.pendingMessages.get(sessionId)
    if (q === undefined) {
      q = []
      this.pendingMessages.set(sessionId, q)
    }
    q.push(item)
  }

  private async flushPendingMessage(sessionId: string, item: { text: string; kind: string; count: number; stat: 'wake' | 'daily' }): Promise<void> {
    if (this.isSessionBusy(sessionId)) {
      let q = this.pendingMessages.get(sessionId)
      if (q === undefined) {
        q = []
        this.pendingMessages.set(sessionId, q)
      }
      q.unshift(item)
      return
    }
    try {
      const agent = await this.host.agentOf(sessionId)
      if (agent === undefined) {
        if (item.stat === 'daily') this.stats.dailySkipped += 1
        else this.stats.wakesDropped += item.count
        return
      }
      agent.followup(this.host.makeMessage(item.text, item.kind))
      if (typeof this.host.flushSession === 'function') {
        await this.host.flushSession(agent).catch((error: unknown) => {
          this.log.warn(`anywhere-bridge: session flush after queued message failed: ${error instanceof Error ? error.message : 'error'}`)
        })
      }
      if (item.stat === 'daily') this.stats.dailyDelivered += 1
      else this.stats.wakesDelivered += item.count
    } catch (error) {
      if (item.stat === 'daily') this.stats.dailySkipped += 1
      else this.stats.wakesDropped += item.count
      this.log.warn(`anywhere-bridge: queued message delivery failed: ${error instanceof Error ? error.message : 'error'}`)
    }
  }

  async stop(): Promise<void> {
    this.wake.dispose()
    if (this.dailyTimer !== undefined) { clearInterval(this.dailyTimer); this.dailyTimer = undefined }
    if (this.wakeTimer !== undefined) { clearInterval(this.wakeTimer); this.wakeTimer = undefined }
    this.abort?.abort()
    await this.delivering
    await this.loop
    this.abort = undefined
    this.loop = undefined
    this.activeSessions.clear()
    this.pendingMessages.clear()
    this.streamState = 'idle'
  }

  /** Poll the Core schedule; deliver a due hidden prompt to the Chief's normal session. */
  private async dailyTick(): Promise<void> {
    if (this.dailyBusy || this.abort?.signal.aborted === true) return
    const chiefIds = this.locator.chiefSessionIds()
    if (chiefIds.some((sid) => this.isSessionBusy(sid))) return
    this.dailyBusy = true
    try {
      const r = await this.hub.dailyRun(this.abort?.signal)
      if (typeof r.prompt !== 'string' || r.prompt === '') return
      for (const sessionId of this.locator.chiefSessionIds()) {
        if (this.isSessionBusy(sessionId)) {
          this.enqueuePendingMessage(sessionId, { text: r.prompt, kind: DAILY_DIGEST_SOURCE_KIND, count: 1, stat: 'daily' })
          return
        }
        const agent = await this.host.agentOf(sessionId)
        if (agent === undefined) continue
        agent.followup(this.host.makeMessage(r.prompt, DAILY_DIGEST_SOURCE_KIND))
        this.stats.dailyDelivered++
        return
      }
      this.stats.dailySkipped++
      this.log.warn('anywhere-bridge: daily digest due but no Chief session could take it')
    } finally {
      this.dailyBusy = false
    }
  }

  private deliverWake(text: string, events: HubEvent[]): void {
    this.delivering = this.delivering.then(() => this.deliverNow(text, events))
  }

  private async deliverNow(text: string, events: HubEvent[]): Promise<void> {
    for (const sessionId of this.locator.chiefSessionIds()) {
      if (this.isSessionBusy(sessionId)) {
        this.enqueuePendingMessage(sessionId, { text, kind: EVENT_SOURCE_KIND, count: events.length, stat: 'wake' })
        this.stats.wakesDeferredBusy += events.length
        return
      }
      try {
        const agent = await this.host.agentOf(sessionId)
        if (agent === undefined) continue
        agent.followup(this.host.makeMessage(text, EVENT_SOURCE_KIND))
        this.stats.wakesDelivered += events.length
        return
      } catch (error) {
        this.log.warn(`anywhere-bridge: wake failed: ${error instanceof Error ? error.message : 'error'}`)
      }
    }
    // No Chief session could take it: the events stay in the hub (board + agent_digest show them next turn).
    this.stats.wakesDropped += events.length
  }

  /** Claim up to 5 due wakes (Chief + Project Bots), group by `targetAgentId`, and deliver strictly to each target. */
  private async wakeTick(): Promise<void> {
    if (this.wakeBusy || this.abort?.signal.aborted === true) return
    this.wakeBusy = true
    try {
      const wakes: WakeItem[] = []
      for (let i = 0; i < 5; i++) {
        const { wake } = await this.hub.nextWake(this.abort?.signal, this.config.wakeTargetAgentId)
        if (wake === undefined) break
        wakes.push(wake)
      }
      if (wakes.length === 0) return

      const groups = new Map<string, WakeItem[]>()
      for (const w of wakes) {
        const key = typeof w.targetAgentId === 'string' && w.targetAgentId !== '' ? w.targetAgentId : ''
        let list = groups.get(key)
        if (list === undefined) {
          list = []
          groups.set(key, list)
        }
        list.push(w)
      }

      for (const [target, group] of groups) {
        const text = group.map((w) => `[${w.kind}] ${w.text}`).join('\n\n---\n\n')
        const hidden = group.every((w) => w.hidden === true)
        const kind = hidden ? DAILY_DIGEST_SOURCE_KIND : EVENT_SOURCE_KIND
        const sessionIds = target === ''
          ? this.locator.chiefSessionIds()
          : (this.locator.botSessionIds?.(target) ?? [])

        // Runtime safety net: if the target session is currently mid-turn locally (split-second race before
        // Core's DB saw `running`), re-queue the wakes cleanly without interrupting the active turn.
        if (sessionIds.some((sid) => this.isSessionBusy(sid))) {
          for (const w of group) {
            await this.hub.ackWake(w.id, false, 'session_busy', this.abort?.signal, { defer: true })
          }
          this.stats.wakesDeferredBusy += group.length
          continue
        }

        let delivered = false
        for (const sessionId of sessionIds) {
          try {
            const agent = await this.host.agentOf(sessionId)
            if (agent === undefined) continue
            agent.followup(this.host.makeMessage(text, kind))
            if (typeof this.host.flushSession === 'function') {
              await this.host.flushSession(agent).catch((error: unknown) => {
                this.log.warn(`anywhere-bridge: session flush after wake failed for ${target || 'chief'}: ${error instanceof Error ? error.message : 'error'}`)
              })
            }
            delivered = true
            break
          } catch (error) {
            this.log.warn(`anywhere-bridge: wake delivery failed for ${target || 'chief'}: ${error instanceof Error ? error.message : 'error'}`)
          }
        }
        if (delivered) {
          for (const w of group) await this.hub.ackWake(w.id, true, undefined, this.abort?.signal)
          this.stats.wakesDelivered += group.length
        } else {
          const reason = target === ''
            ? 'no Chief session could take the wake'
            : `no live session for bot ${target}`
          for (const w of group) await this.hub.ackWake(w.id, false, reason, this.abort?.signal)
          this.stats.wakesDropped += group.length
          this.log.warn(`anywhere-bridge: ${group.length} wakes due for ${target || 'chief'} but ${reason}`)
        }
      }
    } finally {
      this.wakeBusy = false
    }
  }

  /** Resolves when every wake handed over so far has been delivered (tests, shutdown). */
  async drain(): Promise<void> {
    this.wake.flush()
    await this.delivering
  }
}
