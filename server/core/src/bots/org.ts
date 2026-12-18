/**
 * File-based Bot Organization, Self-Maintained Nameplates & Per-Bot Long-Term Memory Service.
 *
 * Manages three Vault document primitives under `bots/`:
 *   1. `bots/org` (`type: bot-org`): editable org hierarchy defining `reports_to` (default: `chief`).
 *      Built-in `Anywhere` (`chief`) is always the sole root Chief.
 *   2. `bots/<seg>/profile` (`type: bot-profile`): self-maintained nameplate for every bot EXCEPT Chief,
 *      so each bot knows its own scope and Chief / supervisors know what tasks to delegate.
 *   3. `bots/<seg>/memory` (`type: bot-memory`): dedicated long-term memory for EVERY bot, including
 *      Chief (`bots/chief/memory`), distinct from shared root `memory.md`.
 *
 * All documents live in the normal Vault (`bots/` is outside `CORE_ROOTS`), so humans and bots can edit
 * them directly with native file tools (`read` / `write` / `edit` / `apply_patch`), validated on write.
 */
import {
  BOTS_DIR,
  BOT_GUIDE_PATH,
  BOT_ORG_PATH,
  CHIEF_BOT_ID,
  CHIEF_BOT_NAME,
  CHIEF_MEMORY_PATH,
  botMemoryPath,
  botProfilePath,
  extractBotProfileSummary,
  isOrgAncestor,
  listDirectSubordinates,
  parseBotOrgDoc,
  reconcileBotOrgMembers,
  renderBotMemoryDoc,
  renderBotOrgDoc,
  renderBotProfileDoc,
  renderBotsGuideDoc,
  resolveOrgSupervisor,
  type BotOrgKind,
  type BotOrgMember,
  type Lang,
  type LiveBotOrgInput,
} from '@anywhereai/docs'
import { isBuiltinMonitorBotName, isBuiltinReporterBotName, type NodeHello } from '@anywhereai/protocol'
import type { Db } from '../db/pool.ts'
import type { Config } from '../config.ts'
import type { Log } from '../util/logger.ts'
import type { Hub } from '../hub/hub.ts'
import { KeyedQueue } from '../util/sync.ts'
import { commit, onDocCommitted, SYSTEM_SESSION, type DocDeps } from '../docs/commit.ts'
import { resolveMonitorBot } from '../extract/worker.ts'
import { resolveReporterBot } from '../reports/runner.ts'
import { sessionMatchesBotSql } from './session-identity.ts'

export interface BotOrgSnapshotMember {
  id: string
  name: string
  kind: BotOrgKind
  reportsTo: string
  supervisorName: string
  projectSlug?: string
  profilePath: string
  memoryPath: string
  summary?: string
  roleLines: string[]
  capabilityLines: string[]
  subordinates: string[]
}

export interface BotOrgSnapshot {
  orgDocPath: string
  guidePath: string
  chief: {
    id: string
    name: string
    memoryPath: string
  }
  members: BotOrgSnapshotMember[]
}

export interface EnsureBotInput {
  id: string
  name: string
  kind: BotOrgKind
  role?: string | undefined
  projectSlug?: string | undefined
  projectName?: string | undefined
  defaultReportsTo?: string | undefined
  /** When true, explicitly updates an existing member's `reports_to` in `bots/org.md` (used by server API edits). */
  forceReportsTo?: boolean | undefined
}

export interface BotOrgDeps {
  db: Db
  hub: Hub
  cfg: Config
  log: Log
  emit?: DocDeps['emit']
  tokenize?: DocDeps['tokenize']
  now?: () => number
}

const todayIso = (now: () => number): string => new Date(now()).toISOString().slice(0, 10)

function stripUpdatedLine(body: string): string {
  return body.replace(/^updated\s*:.*$/m, 'updated: <ignored>')
}

export class BotOrgService {
  private readonly d: BotOrgDeps
  private readonly autoCreate: boolean
  private readonly queue = new KeyedQueue()
  private offCommit: (() => void) | undefined
  private cachedSnapshot: BotOrgSnapshot | undefined
  private stopped = false
  private internalCommitDepth = 0

  constructor(deps: BotOrgDeps, opts: { autoCreate?: boolean } = {}) {
    this.d = deps
    this.autoCreate = opts.autoCreate ?? false
  }

  private docDeps(): DocDeps {
    return {
      db: this.d.db,
      log: this.d.log,
      ...(this.d.emit ? { emit: this.d.emit } : {}),
      ...(this.d.tokenize ? { tokenize: this.d.tokenize } : {}),
      ...(this.d.now ? { now: this.d.now } : {}),
    }
  }

  async start(): Promise<void> {
    if (this.offCommit) return
    this.offCommit = onDocCommitted(this.d.db, (paths) => {
      if (this.stopped) return
      if (paths.some((p) => p === BOT_ORG_PATH || p.startsWith(`${BOTS_DIR}/`))) {
        this.cachedSnapshot = undefined
        if (paths.includes(BOT_ORG_PATH) && this.d.hub.botRegistry) {
          void this.getOrgSnapshot().then((snap) => this.d.hub.botRegistry?.mirrorFromBotOrg(snap)).catch(() => undefined)
        }
      }
    })
    if (this.autoCreate) {
      try {
        await this.reconcileFromRuntime({ createIfMissing: true })
      } catch (err) {
        this.d.log.warn({ err: (err as Error).message }, 'initial bot org sync failed')
      }
    }
  }

  stop(): void {
    this.stopped = true
    this.offCommit?.()
    this.offCommit = undefined
    this.cachedSnapshot = undefined
  }

  invalidateCache(): void {
    this.cachedSnapshot = undefined
  }

  async syncFromObservedDocs(paths: readonly string[]): Promise<void> {
    if (paths.some((p) => p === BOT_ORG_PATH || p.startsWith(`${BOTS_DIR}/`))) {
      this.cachedSnapshot = undefined
    }
  }

  private async detectLang(): Promise<Lang> {
    const existing = (await this.d.db.query<{ lang: Lang }>(
      `SELECT lang FROM documents WHERE path = $1`,
      [BOT_ORG_PATH],
    )).rows[0]
    if (existing?.lang === 'en' || existing?.lang === 'zh') return existing.lang
    const dom = (await this.d.db.query<{ lang: Lang; n: number }>(
      `SELECT lang, count(*)::int AS n FROM documents GROUP BY lang ORDER BY n DESC LIMIT 1`,
    )).rows[0]
    return dom?.lang === 'en' ? 'en' : 'zh'
  }

  private async readDoc(path: string): Promise<{ body: string; revision: number; lang: Lang } | undefined> {
    const row = (await this.d.db.query<{ body: string; revision: number; lang: Lang }>(
      `SELECT body, revision, lang FROM documents WHERE path = $1`,
      [path],
    )).rows[0]
    return row
  }

  private async commitSystemDoc(
    path: string,
    body: string,
    baseRevision: number,
    lang: Lang,
    description: string,
  ): Promise<boolean> {
    this.internalCommitDepth++
    try {
      const res = await commit(
        {
          session: SYSTEM_SESSION,
          source: 'sync',
          lang,
          description,
          writes: [{ path, body, base_revision: baseRevision }],
          deletes: [],
          docScope: [],
        },
        this.docDeps(),
      )
      if (!res.ok) {
        this.d.log.debug({ path, code: res.code }, 'bot org system doc commit skipped')
        return false
      }
      return true
    } finally {
      this.internalCommitDepth = Math.max(0, this.internalCommitDepth - 1)
    }
  }

  private async ensureDocIfMissing(path: string, body: string, lang: Lang, description: string): Promise<boolean> {
    const existing = await this.readDoc(path)
    if (existing) return false
    return this.commitSystemDoc(path, body, 0, lang, description)
  }

  private async ensureBaseDocs(lang: Lang, date: string): Promise<void> {
    await this.ensureDocIfMissing(
      BOT_GUIDE_PATH,
      renderBotsGuideDoc(lang, date),
      lang,
      'initialize bots/AGENTS.md guide',
    )
    // Chief ALWAYS has its own long-term memory file, and NEVER has a nameplate (profile.md).
    await this.ensureDocIfMissing(
      CHIEF_MEMORY_PATH,
      renderBotMemoryDoc({ id: CHIEF_BOT_ID, name: CHIEF_BOT_NAME, isChief: true, created: date, lang }),
      lang,
      'initialize Chief long-term memory',
    )
  }

  private async collectLiveBots(): Promise<Array<LiveBotOrgInput & { role?: string; projectName?: string }>> {
    const [devRows, projRows, monitorBot, reporterBot, regBots, deletedBotIds] = await Promise.all([
      this.d.db.query<{ id: string; node_hello: NodeHello | null }>(
        `SELECT id, node_hello FROM devices WHERE revoked_at IS NULL AND node_hello IS NOT NULL`,
      ),
      this.d.db.query<{ slug: string; name: string; bot_agent_id: string }>(
        `SELECT slug, name, bot_agent_id FROM projects WHERE status <> 'archived' AND bot_agent_id IS NOT NULL`,
      ),
      resolveMonitorBot(this.d.db, this.d.hub, this.d.cfg).catch(() => null),
      resolveReporterBot(this.d.db, this.d.hub, this.d.cfg).catch(() => null),
      this.d.hub.botRegistry ? this.d.hub.botRegistry.listBots({ includeDeleted: false }).catch(() => []) : Promise.resolve([]),
      this.d.hub.botRegistry ? this.d.hub.botRegistry.listDeletedBotIds().catch(() => new Set<string>()) : Promise.resolve(new Set<string>()),
    ])

    const regById = new Map(regBots.map((b) => [b.id, b]))
    const projectByBotId = new Map<string, { slug: string; name: string }>()
    for (const p of projRows.rows) {
      projectByBotId.set(p.bot_agent_id, { slug: p.slug, name: p.name })
    }

    const byId = new Map<string, LiveBotOrgInput & { role?: string; projectName?: string }>()
    for (const row of devRows.rows) {
      const agents = row.node_hello?.agents ?? []
      if (!agents.some(a => a.kind === 'server-bot')) continue
      const owners = await this.d.hub.botRegistry?.dshOwners(row.id)
      for (const a of agents) {
        if (a.kind !== 'server-bot') continue
        const id = owners?.get(a.id) ?? a.id.trim()
        if (!id || id === CHIEF_BOT_ID || deletedBotIds.has(id)) continue
        const reg = regById.get(id)
        const proj = projectByBotId.get(id)
        const isMonitor = id === (monitorBot?.botId ?? monitorBot?.agentId) || isBuiltinMonitorBotName(reg?.name ?? a.name)
        const isReporter = id === (reporterBot?.botId ?? reporterBot?.agentId) || isBuiltinReporterBotName(reg?.name ?? a.name)
        const kind: BotOrgKind = proj
          ? 'project-bot'
          : isMonitor
            ? 'monitor'
            : isReporter
              ? 'reporter'
              : 'custom'
        const declaredRole = (typeof reg?.role === 'string' && reg.role.trim() !== '' ? reg.role.trim() : undefined)
          ?? (typeof a.role === 'string' && a.role.trim() !== '' ? a.role.trim() : undefined)
        byId.set(id, {
          id,
          name: reg?.name || a.name || id,
          kind,
          ...(declaredRole ? { role: declaredRole } : {}),
          ...(proj ? { projectSlug: proj.slug, projectName: proj.name } : {}),
        })
      }
    }

    // Also include active projects whose bot_agent_id might not have re-announced node_hello yet
    for (const [botId, proj] of projectByBotId) {
      if (!byId.has(botId)) {
        const reg = regById.get(botId)
        byId.set(botId, {
          id: botId,
          name: reg?.name || `${proj.name} 管家`,
          kind: 'project-bot',
          ...(reg?.role ? { role: reg.role } : {}),
          projectSlug: proj.slug,
          projectName: proj.name,
        })
      }
    }

    // Include active registry bots running on ACP / local-cli / external-mcp (not declared as `server-bot` in node_hello)
    for (const reg of regBots) {
      const id = reg.id.trim()
      if (!id || id === CHIEF_BOT_ID || reg.status === 'deleted' || deletedBotIds.has(id) || byId.has(id)) continue
      const proj = projectByBotId.get(id)
      const kind: BotOrgKind = proj
        ? 'project-bot'
        : reg.kind === 'monitor'
          ? 'monitor'
          : reg.kind === 'reporter'
            ? 'reporter'
            : 'custom'
      byId.set(id, {
        id,
        name: reg.name || id,
        kind,
        ...(typeof reg.role === 'string' && reg.role.trim() !== '' ? { role: reg.role.trim() } : {}),
        ...(proj ? { projectSlug: proj.slug, projectName: proj.name } : {}),
      })
    }

    return [...byId.values()]
  }

  /** Ensure one bot has its nameplate (unless Chief), long-term memory file, and entry in `bots/org`. */
  async ensureBot(input: EnsureBotInput): Promise<void> {
    if (this.stopped) return
    const id = input.id.trim()
    if (!id) return
    await this.queue.run('org', async () => {
      const lang = await this.detectLang()
      const date = todayIso(this.d.now ?? Date.now)
      await this.ensureBaseDocs(lang, date)

      if (id === CHIEF_BOT_ID) {
        this.cachedSnapshot = undefined
        return
      }

      const existingOrg = await this.readDoc(BOT_ORG_PATH)
      const existingParsed = existingOrg ? parseBotOrgDoc(existingOrg.body) : null
      const existingMembers = existingParsed?.members ?? []

      const live = await this.collectLiveBots()
      const mergedLive = new Map<string, LiveBotOrgInput & { role?: string; projectName?: string }>()
      for (const item of live) mergedLive.set(item.id, item)
      // Preserve any existing bots/org members that aren't in live node_hello yet (e.g. device offline)
      for (const prev of existingMembers) {
        if (!mergedLive.has(prev.id)) {
          mergedLive.set(prev.id, {
            id: prev.id,
            name: prev.name,
            kind: prev.kind,
            ...(prev.projectSlug ? { projectSlug: prev.projectSlug } : {}),
            defaultReportsTo: prev.reportsTo,
            ...(prev.note ? { note: prev.note } : {}),
          })
        }
      }
      mergedLive.set(id, {
        id,
        name: input.name || id,
        kind: input.kind,
        ...(input.projectSlug ? { projectSlug: input.projectSlug } : {}),
        ...(input.projectName ? { projectName: input.projectName } : {}),
        ...(input.role ? { role: input.role } : {}),
        ...(input.defaultReportsTo ? { defaultReportsTo: input.defaultReportsTo } : {}),
      })

      const effectiveExisting = input.forceReportsTo && input.defaultReportsTo
        ? existingMembers.map((m) => (m.id === id ? { ...m, reportsTo: input.defaultReportsTo! } : m))
        : existingMembers
      const reconciled = reconcileBotOrgMembers(effectiveExisting, [...mergedLive.values()])
      const member = reconciled.find((m) => m.id === id)
      const supervisorId = member?.reportsTo || CHIEF_BOT_ID
      const supervisorName = supervisorId === CHIEF_BOT_ID
        ? CHIEF_BOT_NAME
        : (reconciled.find((m) => m.id === supervisorId)?.name ?? supervisorId)

      const profilePath = botProfilePath(id)
      if (profilePath) {
        await this.ensureDocIfMissing(
          profilePath,
          renderBotProfileDoc({
            id,
            name: input.name || id,
            kind: input.kind,
            ...(input.role ? { role: input.role } : {}),
            ...(input.projectSlug ? { projectSlug: input.projectSlug } : {}),
            ...(input.projectName ? { projectName: input.projectName } : {}),
            supervisorId,
            supervisorName,
            created: date,
            lang,
          }),
          lang,
          `initialize nameplate for bot ${id}`,
        )
      }

      await this.ensureDocIfMissing(
        botMemoryPath(id),
        renderBotMemoryDoc({ id, name: input.name || id, created: date, lang }),
        lang,
        `initialize long-term memory for bot ${id}`,
      )

      const nextBody = renderBotOrgDoc(reconciled, {
        lang,
        created: date,
        updated: date,
        ...(existingOrg ? { existingBody: existingOrg.body } : {}),
      })
      if (!existingOrg || stripUpdatedLine(nextBody) !== stripUpdatedLine(existingOrg.body)) {
        await this.commitSystemDoc(
          BOT_ORG_PATH,
          nextBody,
          existingOrg?.revision ?? 0,
          lang,
          existingOrg ? `register bot ${id} in bots/org` : 'initialize bots/org hierarchy',
        )
      }
      this.cachedSnapshot = undefined
    })
  }

  /** Remove a deleted bot from `bots/org` and reparent any orphaned subordinates back to `chief`. */
  async removeBot(botId: string): Promise<void> {
    if (this.stopped) return
    const id = botId.trim()
    if (!id || id === CHIEF_BOT_ID) return
    await this.queue.run('org', async () => {
      this.cachedSnapshot = undefined
      const existingOrg = await this.readDoc(BOT_ORG_PATH)
      if (!existingOrg) return
      const parsed = parseBotOrgDoc(existingOrg.body)
      if (!parsed) return
      if (!parsed.members.some((m) => m.id === id)) return

      const remaining = parsed.members
        .filter((m) => m.id !== id)
        .map((m) => ({
          id: m.id,
          name: m.name,
          kind: m.kind,
          ...(m.projectSlug ? { projectSlug: m.projectSlug } : {}),
          defaultReportsTo: m.reportsTo === id ? CHIEF_BOT_ID : m.reportsTo,
          ...(m.note ? { note: m.note } : {}),
        }))
      const reconciled = reconcileBotOrgMembers(
        parsed.members.filter((m) => m.id !== id),
        remaining,
      )
      const lang = existingOrg.lang
      const date = todayIso(this.d.now ?? Date.now)
      const nextBody = renderBotOrgDoc(reconciled, {
        lang,
        updated: date,
        existingBody: existingOrg.body,
      })
      await this.commitSystemDoc(
        BOT_ORG_PATH,
        nextBody,
        existingOrg.revision,
        lang,
        `remove deleted bot ${id} from bots/org`,
      )
      this.cachedSnapshot = undefined
    })
  }

  /** Reconcile `bots/org`, nameplates, and per-bot memories with all currently live `server-bot` declarations. */
  async reconcileFromRuntime(opts: { createIfMissing?: boolean } = {}): Promise<void> {
    if (this.stopped) return
    await this.queue.run('org', async () => {
      this.cachedSnapshot = undefined
      const existingOrg = await this.readDoc(BOT_ORG_PATH)
      if (!existingOrg && opts.createIfMissing !== true && !this.autoCreate) {
        return
      }
      const lang = await this.detectLang()
      const date = todayIso(this.d.now ?? Date.now)
      await this.ensureBaseDocs(lang, date)

      const existingMembers = existingOrg ? (parseBotOrgDoc(existingOrg.body)?.members ?? []) : []
      const live = await this.collectLiveBots()

      // Keep existing members if no live bot-host device is connected yet, otherwise merge live bots
      // (preserve existing custom entries when devices haven't announced yet so offline startups don't drop org rows).
      const liveMap = new Map<string, LiveBotOrgInput & { role?: string; projectName?: string }>()
      for (const item of live) liveMap.set(item.id, item)
      for (const prev of existingMembers) {
        if (!liveMap.has(prev.id)) {
          liveMap.set(prev.id, {
            id: prev.id,
            name: prev.name,
            kind: prev.kind,
            ...(prev.projectSlug ? { projectSlug: prev.projectSlug } : {}),
            defaultReportsTo: prev.reportsTo,
            ...(prev.note ? { note: prev.note } : {}),
          })
        }
      }

      const reconciled = reconcileBotOrgMembers(existingMembers, [...liveMap.values()])
      const nameById = new Map<string, string>([[CHIEF_BOT_ID, CHIEF_BOT_NAME]])
      for (const m of reconciled) nameById.set(m.id, m.name)

      for (const m of reconciled) {
        const liveMeta = liveMap.get(m.id)
        const profilePath = botProfilePath(m.id)
        if (profilePath) {
          await this.ensureDocIfMissing(
            profilePath,
            renderBotProfileDoc({
              id: m.id,
              name: m.name,
              kind: m.kind,
              ...(liveMeta?.role ? { role: liveMeta.role } : {}),
              ...(m.projectSlug ? { projectSlug: m.projectSlug } : {}),
              ...(liveMeta?.projectName ? { projectName: liveMeta.projectName } : {}),
              supervisorId: m.reportsTo,
              supervisorName: nameById.get(m.reportsTo) ?? m.reportsTo,
              created: date,
              lang,
            }),
            lang,
            `initialize nameplate for bot ${m.id}`,
          )
        }
        await this.ensureDocIfMissing(
          botMemoryPath(m.id),
          renderBotMemoryDoc({ id: m.id, name: m.name, created: date, lang }),
          lang,
          `initialize long-term memory for bot ${m.id}`,
        )
      }

      const nextBody = renderBotOrgDoc(reconciled, {
        lang,
        created: date,
        updated: date,
        ...(existingOrg ? { existingBody: existingOrg.body } : {}),
      })
      if (!existingOrg || stripUpdatedLine(nextBody) !== stripUpdatedLine(existingOrg.body)) {
        await this.commitSystemDoc(
          BOT_ORG_PATH,
          nextBody,
          existingOrg?.revision ?? 0,
          lang,
          existingOrg ? 'reconcile bots/org with runtime bots' : 'initialize bots/org hierarchy',
        )
      }
      this.cachedSnapshot = undefined
    })
  }

  /** Read the current parsed org hierarchy + live nameplate summaries (cached until any `bots/` doc commits). */
  async getOrgSnapshot(): Promise<BotOrgSnapshot> {
    if (this.cachedSnapshot) return this.cachedSnapshot

    const [orgDoc, profileDocs, liveBots] = await Promise.all([
      this.readDoc(BOT_ORG_PATH),
      this.d.db.query<{ path: string; body: string }>(
        `SELECT path, body FROM documents WHERE path LIKE 'bots/%/profile' AND agent_access <> 'none'`,
      ),
      this.collectLiveBots().catch(() => []),
    ])

    const parsedMembers: BotOrgMember[] = orgDoc ? (parseBotOrgDoc(orgDoc.body)?.members ?? []) : []
    // Merge any live bot not yet written to bots/org so callers always see active bots immediately.
    const members: BotOrgMember[] = [...parsedMembers]
    const seen = new Set(members.map((m) => m.id))
    for (const lb of liveBots) {
      if (seen.has(lb.id)) continue
      seen.add(lb.id)
      const prof = botProfilePath(lb.id) ?? `${BOTS_DIR}/${lb.id}/profile`
      members.push({
        id: lb.id,
        name: lb.name,
        kind: lb.kind,
        reportsTo: CHIEF_BOT_ID,
        ...(lb.projectSlug ? { projectSlug: lb.projectSlug } : {}),
        profilePath: prof,
        memoryPath: botMemoryPath(lb.id),
      })
    }

    const profileByPath = new Map<string, string>()
    for (const row of profileDocs.rows) profileByPath.set(row.path, row.body)

    const nameById = new Map<string, string>([[CHIEF_BOT_ID, CHIEF_BOT_NAME]])
    for (const m of members) nameById.set(m.id, m.name)

    const snapshotMembers: BotOrgSnapshotMember[] = members.map((m) => {
      const supId = resolveOrgSupervisor(members, m.id) ?? CHIEF_BOT_ID
      const profBody = profileByPath.get(m.profilePath)
      const extracted = extractBotProfileSummary(profBody)
      const subs = listDirectSubordinates(members, m.id).map((s) => s.id)
      return {
        id: m.id,
        name: m.name,
        kind: m.kind,
        reportsTo: supId,
        supervisorName: nameById.get(supId) ?? supId,
        ...(m.projectSlug ? { projectSlug: m.projectSlug } : {}),
        profilePath: m.profilePath,
        memoryPath: m.memoryPath,
        ...(extracted.summary ? { summary: extracted.summary } : {}),
        roleLines: extracted.roleLines,
        capabilityLines: extracted.capabilityLines,
        subordinates: subs,
      }
    })

    const snap: BotOrgSnapshot = {
      orgDocPath: BOT_ORG_PATH,
      guidePath: BOT_GUIDE_PATH,
      chief: {
        id: CHIEF_BOT_ID,
        name: CHIEF_BOT_NAME,
        memoryPath: CHIEF_MEMORY_PATH,
      },
      members: snapshotMembers,
    }
    this.cachedSnapshot = snap
    return snap
  }

  /** Return the configured direct supervisor id for `botId` (`'chief'` by default; `null` for `'chief'` itself). */
  async resolveSupervisor(botId: string): Promise<string | null> {
    const id = botId.trim()
    if (!id || id === CHIEF_BOT_ID) return null
    const snap = await this.getOrgSnapshot()
    const member = snap.members.find((m) => m.id === id)
    return member?.reportsTo || CHIEF_BOT_ID
  }

  /**
   * Resolve the `targetAgentId` for Core wake routing (`null` means built-in Chief `Anywhere`).
   * If `bots/org.md` assigns a non-Chief supervisor bot that exists on a paired device or has an active session,
   * returns that supervisor's `agentId`; otherwise falls back safely to `null` (built-in Chief).
   */
  async resolveSupervisorWakeTarget(botId: string): Promise<string | null> {
    const sup = await this.resolveSupervisor(botId)
    if (!sup || sup === CHIEF_BOT_ID) return null
    const live = await this.collectLiveBots().catch(() => [])
    if (live.some((b) => b.id === sup)) return sup
    // Fallback check: non-archived normal session for that bot id (useful in unit tests without full node_hello)
    const sess = (await this.d.db.query<{ id: string }>(
      `SELECT id FROM sessions WHERE ${sessionMatchesBotSql('$1', '')} AND state <> 'archived' LIMIT 1`,
      [sup],
    )).rows[0]
    return sess ? sup : null
  }

  /** True if `ancestorId` is Chief or an org-chart ancestor of `descendantId`. */
  async isAncestor(ancestorId: string, descendantId: string): Promise<boolean> {
    if (!ancestorId || !descendantId) return false
    if (ancestorId === CHIEF_BOT_ID) return true
    const snap = await this.getOrgSnapshot()
    const members: BotOrgMember[] = snap.members.map((m) => ({
      id: m.id,
      name: m.name,
      kind: m.kind,
      reportsTo: m.reportsTo,
      ...(m.projectSlug ? { projectSlug: m.projectSlug } : {}),
      profilePath: m.profilePath,
      memoryPath: m.memoryPath,
    }))
    return isOrgAncestor(members, ancestorId, descendantId)
  }

  /** Return all Project Bot agent IDs supervised (directly or indirectly) by `botId`. */
  async supervisedProjectBotIds(botId: string): Promise<string[]> {
    const id = botId.trim()
    if (!id) return []
    const snap = await this.getOrgSnapshot()
    if (id === CHIEF_BOT_ID) {
      return snap.members.filter((m) => m.kind === 'project-bot').map((m) => m.id)
    }
    const members: BotOrgMember[] = snap.members.map((m) => ({
      id: m.id,
      name: m.name,
      kind: m.kind,
      reportsTo: m.reportsTo,
      ...(m.projectSlug ? { projectSlug: m.projectSlug } : {}),
      profilePath: m.profilePath,
      memoryPath: m.memoryPath,
    }))
    return snap.members
      .filter((m) => m.kind === 'project-bot' && isOrgAncestor(members, id, m.id))
      .map((m) => m.id)
  }

  /**
   * Compact, deterministic summary of interactive subordinate Bots (`custom` & `project-bot`) for Chief's Vault Overview.
   * Built-in one-way background pipeline workers (`monitor` / `reporter`) are strictly excluded so Chief never treats
   * them as conversational or dispatchable team members.
   */
  async buildChiefTeamOverview(maxChars = 750): Promise<string | undefined> {
    const snap = await this.getOrgSnapshot()
    const interactiveMembers = snap.members.filter((m) => m.kind !== 'monitor' && m.kind !== 'reporter')
    if (interactiveMembers.length === 0) return undefined
    const lines: string[] = [
      `Bot 团队与组织架构（配置：${BOT_ORG_PATH}.md；总管专属记忆：${CHIEF_MEMORY_PATH}.md；派活前可先看名牌）：`,
    ]
    for (const m of interactiveMembers) {
      const supTag = m.reportsTo === CHIEF_BOT_ID ? '汇报→总管' : `汇报→${m.supervisorName}(${m.reportsTo})`
      const projTag = m.projectSlug ? ` [项目:${m.projectSlug}]` : ''
      const summary = m.summary ? ` — ${m.summary.length > 72 ? m.summary.slice(0, 71) + '…' : m.summary}` : ''
      const line = `- ${m.name} (\`${m.id}\`, ${m.kind}${projTag}, ${supTag}, 名牌: ${m.profilePath}.md)${summary}`
      const nextLen = lines.reduce((acc, l) => acc + l.length + 1, 0) + line.length + 1
      if (nextLen > maxChars) {
        lines.push(`- …（另有更多 Bot，请用原生 read 查阅 ${BOT_ORG_PATH}.md）`)
        break
      }
      lines.push(line)
    }
    return lines.join('\n')
  }
}
