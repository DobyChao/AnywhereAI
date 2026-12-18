/**
 * Chief assembly: digest + ledger + tasks + events + tool router + MCP, and the producers of wake-up events. Own work.
 *  events produced : turn_done (digest entry committed, carries the reply summary) | task_review / task_failed (a running task's session finished a turn)
 *                    | task_done (task_accept) | approval_waiting (session entered waiting_user) | agent_stuck (running, silent for a while)
 *  Device presence is NOT a wake event (bugfix-contract §3.8): it lives in `device_presence` and is read on demand by the board / `device_list`, so a
 *  flapping laptop never starts a model turn or lands a user-visible message in the Chief's conversation.
 */
import { projectDirOf } from '@anywhereai/docs'
import type { Hub } from '../hub/hub.ts'
import type { Config } from '../config.ts'
import type { Log } from '../util/logger.ts'
import { DigestService, type EntryEvent } from '../digest/service.ts'
import type { Summarizer } from '../digest/summarize.ts'
import type { Tokenizer } from '../docs/tokenize.ts'
import type { EmbeddingClient } from '../docs/embeddings.ts'
import type { SecretVault } from '../sources/secrets.ts'
import { MessageLedger } from './ledger.ts'
import { TaskService } from './tasks.ts'
import { ChiefEvents } from './events.ts'
import { sessionNotChiefSql } from '../bots/session-identity.ts'
import { ChiefWakes, wakeForEvent } from './wakes.ts'
import { WakeDispatcher } from './wake-dispatcher.ts'
import { ProactivitySettings } from './proactivity.ts'
import { Rules } from './rules.ts'
import { ToolRouter } from './tools.ts'
import { BrowserService } from '../browser/service.ts'
import { McpServer } from './mcp.ts'
import { boundReceiptReplySummary, completeDispatches, isSuppressedDispatchTurn, RECEIPT_BUBBLE_MAX_CHARS, recoverDispatches } from './receipts.ts'
import { repairTruncatedMarkdown } from '../digest/markdown-bound.ts'
import { hasMatchingDispatchReceipt, reportUserTurnToSupervisor } from './user-turn-report.ts'
import { ChiefModelConfigStore } from './model-config.ts'

/** Sessions whose digest is pulled from a device at the same time after it reconnects. */
const DEVICE_CATCHUP_CONCURRENCY = 4

export class ChiefService {
  readonly digest: DigestService
  readonly modelConfig: ChiefModelConfigStore
  readonly ledger: MessageLedger
  readonly tasks: TaskService
  readonly events: ChiefEvents
  readonly wakes: ChiefWakes
  readonly wakeDispatcher: WakeDispatcher
  readonly proactivity: ProactivitySettings
  readonly rules: Rules
  readonly router: ToolRouter
  readonly mcp: McpServer
  /** Server-side browser for the Super Agent (persistent profile). */
  readonly browser: BrowserService
  private readonly hub: Hub
  private readonly cfg: Config
  private readonly log: Log
  private readonly states = new Map<string, string>()
  private readonly busySessions = new Set<string>()
  private readonly stuck = new Set<string>()
  private timer: ReturnType<typeof setInterval> | undefined
  private offs: (() => void)[] = []
  private readonly deviceJobs = new Set<Promise<void>>()
  private readonly deviceCatchup = new Set<string>()
  private readonly deviceCatchupAgain = new Set<string>()
  private readonly receiptJobs = new Set<Promise<void>>()
  private readonly wakeJobs = new Set<Promise<void>>()
  private readonly now: () => number

  constructor(o: { hub: Hub; cfg: Config; log: Log; tokenize?: Tokenizer | undefined; summarizer?: Summarizer | undefined; embedder?: EmbeddingClient | undefined; vault?: SecretVault | undefined; llmFetch?: typeof fetch | undefined; now?: (() => number) | undefined }) {
    this.hub = o.hub; this.cfg = o.cfg; this.log = o.log; this.now = o.now ?? Date.now
    this.events = new ChiefEvents({ now: this.now, ...(o.hub.sseReplay ? { replay: o.hub.sseReplay } : {}) })
    this.proactivity = new ProactivitySettings(o.hub.db, o.log, this.now)
    this.rules = new Rules(o.hub.db, o.log, this.now)
    this.wakes = new ChiefWakes(o.hub.db, o.log, this.now, this.proactivity)
    this.wakeDispatcher = new WakeDispatcher({ hub: o.hub, wakes: this.wakes, log: o.log })
    this.wakes.setOnEnqueued(() => this.wakeDispatcher.kick())
    this.proactivity.onChange(async (next) => {
      await this.wakes.reconcileQuietQueue(next)
    })
    this.events.setSink((ev) => {
      const track = (p: Promise<unknown>): void => {
        const wrapped = p.then(() => undefined, () => undefined)
        this.wakeJobs.add(wrapped)
        void wrapped.finally(() => this.wakeJobs.delete(wrapped))
      }
      const input = wakeForEvent(ev)
      if (input !== undefined) {
        track(this.wakes.enqueue(input).catch((err: unknown) => this.log.warn({ err: (err as Error).message, kind: ev.kind }, 'wake enqueue failed')))
      }
      track(
        this.buildProactiveEvent(ev)
          .then((pe) => this.rules.fireEvent(pe, { at: this.now(), dedupeSuffix: String(ev.id) }))
          .then((actions) => Promise.allSettled(actions.map((a) => this.wakes.enqueue(a))))
          .catch(() => undefined),
      )
    })
    this.ledger = new MessageLedger(o.hub.db, this.now)
    this.tasks = new TaskService(o.hub.db, this.now)
    this.modelConfig = new ChiefModelConfigStore(o.hub.db, o.vault, this.now)
    this.digest = new DigestService({
      db: o.hub.db, log: o.log, store: o.hub.store, tokenize: o.tokenize, summarizer: o.summarizer, now: o.now,
      cfg: o.cfg, vault: o.vault, embedder: o.embedder, pgvectorEnabled: o.cfg.AA_PGVECTOR, llmFetch: o.llmFetch,
      offlineSince: (id) => o.hub.offlineSinceOf(id), offlineDegradedMs: o.cfg.AA_DIGEST_OFFLINE_DEGRADED_MIN * 60_000,
      onEntry: (e) => this.onEntry(e),
      callDevice: (deviceId, params) => o.hub.callDevice(deviceId, 'node.session.digest_pull', params, 30_000),
    })
    o.hub.digest = this.digest
    this.browser = new BrowserService({ dataDir: o.cfg.AA_DATA_DIR, log: o.log })
    this.router = new ToolRouter({ hub: o.hub, cfg: o.cfg, digest: this.digest, ledger: this.ledger, tasks: this.tasks, events: this.events, browser: this.browser, now: o.now, ...(o.tokenize ? { tokenize: o.tokenize } : {}), flushWakes: async () => { await Promise.allSettled([...this.wakeJobs]) } })
    this.mcp = new McpServer(this.router)
  }

  async start(): Promise<void> {
    await this.events.init()
    await this.digest.backfillHeads()
    await recoverDispatches(this.hub, this.events, this.ledger)
    await this.tasks.cleanupOrphanQueued({ now: this.now() }).catch((err: unknown) => {
      this.log.warn({ err: (err as Error).message }, 'startup orphan queued task cleanup failed')
    })
    this.offs.push(this.digest.attach())
    this.offs.push(this.hub.store.addListener({ onMeta: (m) => this.onMeta(m.id, m.state, m.privacy ?? 'normal', m.title, m.kind, m.agentId, m.queued, m.worker, m.botId ?? undefined) }))
    this.offs.push(this.hub.onDeviceReconnect(() => {
      this.wakeDispatcher.kick()
      const job = recoverDispatches(this.hub, this.events, this.ledger).catch((err: unknown) => {
        this.log.warn({ err: (err as Error).message }, 'reconnect dispatch recovery failed')
      })
      this.receiptJobs.add(job)
      void job.finally(() => this.receiptJobs.delete(job))
    }))
    this.offs.push(this.hub.onOnlineChange((id, online) => {
      if (!online) return
      // One catch-up job per device: a flapping link marks the running job for one more pass instead of starting
      // a second job that pulls every session again in parallel.
      if (this.deviceCatchup.has(id)) { this.deviceCatchupAgain.add(id); return }
      this.deviceCatchup.add(id)
      const job = (async () => {
        do { this.deviceCatchupAgain.delete(id); await this.onDevice(id, true) } while (this.deviceCatchupAgain.has(id) && this.hub.isOnline(id))
      })().finally(() => { this.deviceCatchup.delete(id); this.deviceCatchupAgain.delete(id) })
      this.deviceJobs.add(job)
      void job.finally(() => this.deviceJobs.delete(job))
    }))
    this.timer = setInterval(() => { void this.scanStuck() }, Math.max(1_000, Math.min(60_000, this.cfg.AA_CHIEF_STUCK_MIN * 60_000 / 3)))
    this.timer.unref()
    await this.wakes.repairMisroutedExecutorWakes().catch((err: unknown) => {
      this.log.warn({ err: (err as Error).message }, 'startup misrouted executor wake repair failed')
    })
    this.wakeDispatcher.start()
  }
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    for (const off of this.offs) off()
    this.offs = []
    this.wakes.setOnEnqueued(undefined)
    await this.wakeDispatcher.stop()
    await Promise.allSettled([...this.deviceJobs])
    await this.digest.flushAi()
    await Promise.allSettled([...this.receiptJobs])
    await Promise.allSettled([...this.wakeJobs])
    await this.events.flush()
    this.events.closeAll('shutdown')
    await this.browser.close()
  }

  async idle(): Promise<void> {
    await this.digest.idle()
    await Promise.allSettled([...this.receiptJobs])
    await Promise.allSettled([...this.wakeJobs])
    await this.wakeDispatcher.idle()
  }

  private async buildProactiveEvent(ev: import('@anywhereai/protocol').ChiefEvent): Promise<import('./rules.ts').ProactiveEvent> {
    const details = (ev.details ?? {}) as Record<string, unknown>
    const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined)
    const aliases = new Set<string>()
    let project: string | undefined = str(details['projectId']) ?? str(details['project'])
    if (project) aliases.add(project)
    const rawProjectName = str(details['projectName'])
    if (rawProjectName) aliases.add(rawProjectName)

    try {
      let projRow: { id: string; slug: string; name: string; doc_path: string | null } | undefined
      if (project) {
        projRow = (await this.hub.db.query<{ id: string; slug: string; name: string; doc_path: string | null }>(
          `SELECT id, slug, name, doc_path FROM projects WHERE id = $1 OR slug = $1 OR lower(name) = lower($1) ORDER BY (id = $1) DESC LIMIT 1`,
          [project],
        )).rows[0]
      } else if (ev.sessionId) {
        projRow = (await this.hub.db.query<{ id: string; slug: string; name: string; doc_path: string | null }>(
          `SELECT p.id, p.slug, p.name, p.doc_path FROM sessions s JOIN projects p ON p.id = s.project_id WHERE s.id = $1 LIMIT 1`,
          [ev.sessionId],
        )).rows[0]
      }
      if (projRow) {
        project = projRow.id
        aliases.add(projRow.id)
        aliases.add(projRow.slug)
        aliases.add(projRow.name)
        if (projRow.doc_path) {
          aliases.add(projRow.doc_path)
          const dir = projectDirOf(projRow.doc_path)
          if (dir) {
            aliases.add(dir)
            const tail = dir.split('/').pop()
            if (tail) aliases.add(tail)
          }
        }
      }
    } catch { /* ignore lookup errors; keep raw metadata */ }

    return {
      kind: ev.kind,
      ...(project ? { project } : {}),
      ...(aliases.size > 0 ? { projectAliases: [...aliases] } : {}),
      ...(str(details['sourceId']) ? { sourceId: str(details['sourceId']) } : {}),
      ...(str(details['sourceName']) ? { sourceName: str(details['sourceName']) } : {}),
      ...(ev.summary ? { text: ev.summary } : {}),
      ...(str(details['urgency']) ? { urgency: str(details['urgency']) } : {}),
    }
  }

  private onEntry(e: EntryEvent): void {
    const job = (async () => {
      try {
        const priv = e.privacy !== 'normal'
        await completeDispatches(this.hub, e, this.events, this.ledger)
        const matchedReceipt = await hasMatchingDispatchReceipt(this.hub.db, e)
        // only wake the Chief for work it did not do itself in a way that loops: everything is reported, the Chief filters by kind/task
        if (!matchedReceipt) this.events.emit({ kind: 'turn_done', sessionId: e.sessionId, ...(e.deviceId ? { deviceId: e.deviceId } : {}), ...(e.taskId ? { taskId: e.taskId } : {}),
          summary: `${e.agentId} finished a turn (${e.outcome})${priv ? '' : e.querySummary ? `: ${e.querySummary}` : ''}`.slice(0, 1_000),
          ...(!priv && e.replySummary ? { replySummary: e.replySummary } : {}), details: { turn: e.turn, outcome: e.outcome, startedBy: e.startedBy, privacy: e.privacy } })
        this.stuck.delete(e.sessionId)
        const suppressedTurn = matchedReceipt && await isSuppressedDispatchTurn(this.hub.db, e.sessionId, e.turn)
        let taskResultSummary: string | undefined
        if (!suppressedTurn && !priv) {
          let fullReply: string | null = null
          if (e.outcome === 'done') {
            const dRow = (await this.hub.db.query<{ reply_text: string | null }>(
              `SELECT reply_text FROM session_digest_entry WHERE session_id = $1 AND turn = $2 LIMIT 1`,
              [e.sessionId, e.turn],
            )).rows[0]
            fullReply = dRow?.reply_text ?? null
          }
          taskResultSummary = fullReply && fullReply.trim() !== ''
            ? boundReceiptReplySummary(fullReply, RECEIPT_BUBBLE_MAX_CHARS)
            : (e.replySummary ? repairTruncatedMarkdown(e.replySummary) : undefined)
        }
        const ch = suppressedTurn
          ? undefined
          : await this.tasks.onSessionTurn(e.sessionId, e.outcome, taskResultSummary, { turn: e.turn })
        if (ch && ch.task.state !== 'paused_by_human') {
          this.events.emit({ kind: ch.task.state === 'failed' ? 'task_failed' : 'task_review', sessionId: e.sessionId, taskId: ch.task.id, summary: `task ${ch.task.id} "${ch.task.title}" -> ${ch.task.state}`.slice(0, 1_000), ...(!priv && e.replySummary ? { replySummary: e.replySummary } : {}), details: { taskId: ch.task.id, origin: ch.task.origin } })
        }
        if (!matchedReceipt) {
          await reportUserTurnToSupervisor(this.hub, e, this.wakes, {
            matchedDispatchReceipt: matchedReceipt,
            chiefTaskNotified: Boolean(ch && ch.task.state !== 'paused_by_human' && ch.task.origin === 'chief'),
          })
        }
      } catch (err) { this.log.error({ err: (err as Error).message }, 'chief onEntry failed') }
    })()
    this.receiptJobs.add(job)
    void job.finally(() => this.receiptJobs.delete(job))
  }

  private onMeta(id: string, state: string, privacy: string, title: string, kind: string | undefined, agentId?: string, queued?: number, worker?: boolean, botId?: string): void {
    if (kind === 'ask-fork' || worker === true) return
    const prev = this.states.get(id)
    const wasBusy = this.busySessions.has(id)
    const nowBusy = state === 'running' || state === 'waiting_user' || (queued ?? 0) > 0
    this.states.set(id, state)
    if (nowBusy) this.busySessions.add(id)
    else this.busySessions.delete(id)
    if (this.states.size > 50_000) {
      this.states.clear()
      this.busySessions.clear()
    }
    if (state === 'waiting_user' && prev !== 'waiting_user') {
      this.events.emit({ kind: 'approval_waiting', sessionId: id, summary: `a session is waiting for an answer${privacy === 'normal' && title ? `: ${title}` : ''}`.slice(0, 1_000), details: { privacy } })
    }
    if (state !== 'running') this.stuck.delete(id)
    const effectiveBotId = botId ?? agentId
    if (state === 'idle' && (wasBusy || prev === 'running' || prev === 'waiting_user') && !nowBusy && effectiveBotId) {
      const release = this.wakes.releaseBusyDeferred(effectiveBotId).then((n) => {
        if (n > 0) this.wakeDispatcher.kick()
      }, () => undefined)
      this.wakeJobs.add(release)
      void release.finally(() => this.wakeJobs.delete(release))
    } else if (effectiveBotId && (prev === undefined || ((queued ?? 0) === 0 && wasBusy))) {
      this.wakeDispatcher.kick()
    }
  }

  private async onDevice(deviceId: string, online: boolean): Promise<void> {
    try {
      // Presence is persisted by the Hub (`device_presence`) and read on demand; it is deliberately not a Chief wake event.
      if (online) {
        this.wakeDispatcher.kick()
        // Most recently active first, a few in parallel: one device round trip per session would otherwise make the
        // catch-up after a reconnect take (sessions × RTT).
        const sessions = (await this.hub.db.query<{ id: string }>("SELECT id FROM sessions WHERE device_id=$1 AND kind='normal' AND worker=false AND state <> 'archived' ORDER BY last_at DESC, id", [deviceId])).rows
        let next = 0
        const worker = async (): Promise<void> => {
          while (next < sessions.length) {
            if (!this.hub.isOnline(deviceId)) return
            const session = sessions[next++]!
            try { await this.digest.pullFromDevice(session.id) }
            catch (err) { this.log.warn({ deviceId, sessionId: session.id, code: (err as { code?: string }).code }, 'device digest catchup failed; retry on reconnect') }
          }
        }
        await Promise.all(Array.from({ length: Math.min(DEVICE_CATCHUP_CONCURRENCY, sessions.length) }, worker))
        await recoverDispatches(this.hub, this.events, this.ledger)
        this.wakeDispatcher.kick()
      }
    } catch (err) { this.log.error({ err: (err as Error).message }, 'chief onDevice failed') }
  }

  /** Running sessions without a new event for AA_CHIEF_STUCK_MIN minutes (once per stall). Excludes Chief's own session and offline devices.
   * Child sessions belonging to an active Managed Project fold their `agent_stuck` wake to the owning Project Bot;
   * if the Project Bot's own session is stuck, the wake stays on Chief (`targetAgentId: null`). */
  async scanStuck(): Promise<number> {
    await this.tasks.cleanupOrphanQueued({ now: this.now() }).catch(() => undefined)
    const cutoff = this.now() - this.cfg.AA_CHIEF_STUCK_MIN * 60_000
    const rows = (await this.hub.db.query<{
      id: string; device_id: string | null; title: string; privacy: string; last_at: number
      project_id: string | null; bot_agent_id: string | null; bot_session_id: string | null
    }>(
      `SELECT s.id, s.device_id, s.title, s.privacy, s.last_at,
              s.project_id, p.bot_agent_id, p.bot_session_id
         FROM sessions s
         LEFT JOIN projects p ON p.id = s.project_id AND p.status <> 'archived'
        WHERE s.state='running' AND COALESCE(s.working_mode, '') <> 'monitoring' AND s.kind='normal' AND ${sessionNotChiefSql('s')} AND s.worker=false AND s.last_at < $1
        LIMIT 200`, [cutoff])).rows
    let n = 0
    for (const r of rows) {
      if (r.device_id !== null && !this.hub.isOnline(r.device_id)) continue
      if (this.stuck.has(r.id)) continue
      // Before alerting that a session is stuck, verify with the device and reconcile if it already finished or died.
      const settled = await this.hub.reconcileStaleSession(r.id, { now: this.now() }).catch(() => false)
      if (settled) continue
      this.stuck.add(r.id); n++
      const foldTarget = r.bot_agent_id && r.id !== r.bot_session_id ? r.bot_agent_id : undefined
      this.events.emit({
        kind: 'agent_stuck',
        sessionId: r.id,
        ...(r.device_id ? { deviceId: r.device_id } : {}),
        summary: `session ${r.id}${r.privacy === 'normal' && r.title ? ` "${r.title}"` : ''} has been running without activity for ${String(Math.round((this.now() - r.last_at) / 60_000))} min`,
        ...((r.project_id || foldTarget) ? { details: { ...(r.project_id ? { projectId: r.project_id } : {}), ...(foldTarget ? { targetAgentId: foldTarget } : {}) } } : {}),
      })
    }
    return n
  }
}
