/**
 * ProjectsService: CRUD, retroactive session collection, manual pinning, Project Bot lifecycle
 * with 3-state Vault doc binding, and scoped project board. Own work.
 */
import {
  PROJECT_BOT_TOOLS,
  ProtocolError,
  deliveryCapabilitiesOf,
  type AgentDecl,
  type CreateProjectInput,
  type NodeHello,
  type PatchProjectInput,
  type PatchSessionProjectInput,
  type PermissionTier,
  type ProjectBoard,
  type ProjectBotAction,
  type ProjectCodeWritePolicy,
  type ProjectStats,
  type ProjectView,
  type SessionMeta,
} from '@anywhereai/protocol'
import {
  parseProjectConfigDoc,
  projectConfigDocPath,
  projectDirOf,
  renderProjectConfigDoc,
  renderProjectTemplateDoc,
} from '@anywhereai/docs'
import type { Db } from '../db/pool.ts'
import type { Log } from '../util/logger.ts'
import type { Config } from '../config.ts'
import type { Hub } from '../hub/hub.ts'
import type { Principal } from '../auth/service.ts'
import { newId } from '../util/ids.ts'
import { KeyedQueue } from '../util/sync.ts'
import { commit, onDocCommitted, SYSTEM_SESSION } from '../docs/commit.ts'
import { createFolder } from '../docs/folders.ts'
import { getDoc } from '../docs/query.ts'
import { timelineSink } from '../docs/timeline.ts'
import { isSafeDocPath } from '../docs/types.ts'
import type { Tokenizer } from '../docs/tokenize.ts'
import { rowToMeta, type SessionRow } from '../store/rows.ts'
import { truncateText } from '../digest/summarize.ts'
import { basenameOfPath, normalizeProjectPath, pickDeepestProject, slugifyProjectName } from './paths.ts'

interface ProjectDbRow {
  id: string
  name: string
  slug: string
  description: string
  status: 'active' | 'paused' | 'archived'
  device_id: string
  root_path: string
  legacy_root_paths?: unknown
  doc_path: string | null
  bot_agent_id: string | null
  bot_device_id: string | null
  bot_session_id: string | null
  default_agent_id: string | null
  default_permission: 'read' | 'write' | 'full'
  default_mode_id: string | null
  default_model: string | null
  default_effort: string | null
  routing_hint: string
  autonomy_mode: 'ask_all' | 'auto_low_risk' | 'auto_all'
  code_write_policy?: ProjectCodeWritePolicy | null
  status_summary: string
  status_meta: Record<string, unknown>
  created_at: number
  updated_at: number
  archived_at: number | null
  device_name?: string | null
}

function normalizeLegacyRootPaths(raw: unknown, currentRootPath?: string): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  const seen = new Set<string>()
  const curNorm = currentRootPath ? (() => { try { return normalizeProjectPath(currentRootPath) } catch { return currentRootPath } })() : undefined
  for (const item of raw) {
    if (typeof item !== 'string' || item.trim() === '') continue
    let norm: string
    try { norm = normalizeProjectPath(item) } catch { continue }
    if (norm === curNorm || seen.has(norm)) continue
    seen.add(norm)
    out.push(norm)
    if (out.length >= 16) break
  }
  return out
}

function normalizeCodeWritePolicy(raw: unknown): ProjectCodeWritePolicy | undefined {
  return raw === 'vault_only' || raw === 'repo_markdown' || raw === 'project_code' ? raw : undefined
}

function normalizeDocPathInput(raw: string): string {
  let clean = raw.trim().replace(/^\/+|\/+$/g, '')
  if (clean.toLowerCase().endsWith('.md')) clean = clean.slice(0, -3)
  if (!isSafeDocPath(clean)) {
    throw new ProtocolError('E_VALIDATION', 'invalid docPath', { docPath: raw })
  }
  const top = clean.split('/')[0] ?? ''
  if (top === 'sealed' || top === 'system') {
    throw new ProtocolError('E_FORBIDDEN', `project cannot bind to ${top}/ documents`, { reason: 'forbidden_doc_path', docPath: clean })
  }
  return clean
}

function renderProjectTemplateBody(title: string, now: number): string {
  const date = new Date(now).toISOString().slice(0, 10)
  return renderProjectTemplateDoc(title, date, 'zh')
}

const TIER_RANK: Record<PermissionTier, number> = { none: 0, read: 1, act: 2 }

function intersectTier(deviceTier: PermissionTier, autonomy: 'ask_all' | 'auto_low_risk' | 'auto_all'): PermissionTier {
  const projectCap: PermissionTier = autonomy === 'ask_all' ? 'read' : 'act'
  return TIER_RANK[deviceTier] <= TIER_RANK[projectCap] ? deviceTier : projectCap
}

export interface ProjectsServiceDeps {
  db: Db
  hub: Hub
  cfg: Config
  log: Log
  tokenize?: Tokenizer | undefined
  now?: (() => number) | undefined
}

export class ProjectsService {
  private readonly db: Db
  private readonly hub: Hub
  private readonly cfg: Config
  private readonly log: Log
  private readonly tokenize: Tokenizer | undefined
  private readonly now: () => number
  private readonly lanes = new KeyedQueue()
  private readonly provisionLanes = new KeyedQueue()
  private readonly activeBotOpens = new Map<string, { agentId: string; inflight: Set<Promise<unknown>> }>()
  private readonly syncingConfigPaths = new Set<string>()
  private offDocCommitted: (() => void) | undefined

  constructor(deps: ProjectsServiceDeps) {
    this.db = deps.db
    this.hub = deps.hub
    this.cfg = deps.cfg
    this.log = deps.log
    this.tokenize = deps.tokenize
    this.now = deps.now ?? Date.now
  }

  async start(): Promise<void> {
    if (!this.offDocCommitted) {
      this.offDocCommitted = onDocCommitted(this.db, (paths) => {
        for (const p of paths) {
          if (!p.endsWith('/config') || this.syncingConfigPaths.has(p)) continue
          void this.syncFromConfigDoc(p).catch((err) => {
            this.log.warn({ path: p, err: (err as Error).message }, 'failed to sync project from config markdown')
          })
        }
      })
    }
    await this.backfillConfigDocs()
    await this.backfillProjectBotToolPolicies()
  }

  stop(): void {
    this.offDocCommitted?.()
    this.offDocCommitted = undefined
  }

  /**
   * Ensure every active Managed Project Bot has rows in `agent_tool_policies` for all current `PROJECT_BOT_TOOLS`
   * (and remove retired policy rows such as `project_fs_*`, `device_tools`, `project_sessions`, `agent_digest`,
   * `session_open`, `project_todo_add` if present).
   * Uses `ON CONFLICT DO NOTHING` so explicit per-bot `allowed = false` overrides are preserved.
   */
  async backfillProjectBotToolPolicies(): Promise<number> {
    await this.db.query(
      `DELETE FROM agent_tool_policies
        WHERE tool IN (
          'project_fs_list', 'project_fs_read',
          'device_tools', 'project_sessions', 'agent_sessions', 'agent_digest',
          'session_open', 'project_todo_add', 'task_list', 'reminder_list'
        )`,
    )
    const res = await this.db.query<{ agent_id: string; tool: string }>(
      `INSERT INTO agent_tool_policies(agent_id, tool, allowed, updated_at)
       SELECT p.bot_agent_id, t.tool, true, $1
         FROM projects p
        CROSS JOIN unnest($2::text[]) AS t(tool)
        WHERE p.bot_agent_id IS NOT NULL
          AND p.status <> 'archived'
       ON CONFLICT (agent_id, tool) DO NOTHING
       RETURNING agent_id, tool`,
      [this.now(), [...PROJECT_BOT_TOOLS]],
    )
    return res.rows.length
  }

  async backfillConfigDocs(): Promise<number> {
    const rows = (
      await this.db.query<ProjectDbRow>(
        `SELECT p.*, d.name AS device_name
           FROM projects p
           LEFT JOIN devices d ON d.id = p.device_id
          WHERE p.status <> 'archived'
          ORDER BY p.created_at ASC`,
      )
    ).rows
    let created = 0
    for (const row of rows) {
      const cfgPath = projectConfigDocPath(row.doc_path, row.slug)
      const existing = await getDoc(this.db, cfgPath)
      if (existing) continue
      try {
        await this.syncConfigDocFromProject(row)
        created++
      } catch (err) {
        this.log.warn({ projectId: row.id, cfgPath, err: (err as Error).message }, 'project config doc backfill failed')
      }
    }
    return created
  }

  async syncFromConfigDocs(paths: readonly string[]): Promise<number> {
    let synced = 0
    for (const p of paths) {
      if (!p.endsWith('/config') || this.syncingConfigPaths.has(p)) continue
      try {
        const res = await this.syncFromConfigDoc(p)
        if (res.synced) synced++
      } catch (err) {
        this.log.warn({ path: p, err: (err as Error).message }, 'failed to sync project from observed config markdown')
      }
    }
    return synced
  }

  async syncConfigDocForProjectId(projectId: string): Promise<string | undefined> {
    const row = (
      await this.db.query<ProjectDbRow>(
        `SELECT p.*, d.name AS device_name
           FROM projects p
           LEFT JOIN devices d ON d.id = p.device_id
          WHERE p.id = $1 AND p.status <> 'archived'`,
        [projectId],
      )
    ).rows[0]
    if (!row) return undefined
    return this.syncConfigDocFromProject(row)
  }

  async syncConfigDocsForDevice(deviceId: string): Promise<number> {
    const rows = (
      await this.db.query<ProjectDbRow>(
        `SELECT p.*, d.name AS device_name
           FROM projects p
           LEFT JOIN devices d ON d.id = p.device_id
          WHERE p.device_id = $1 AND p.status <> 'archived'
          ORDER BY p.created_at ASC`,
        [deviceId],
      )
    ).rows
    let synced = 0
    for (const row of rows) {
      try {
        await this.syncConfigDocFromProject(row)
        synced++
      } catch (err) {
        this.log.warn({ projectId: row.id, deviceId, err: (err as Error).message }, 'project config doc sync after device adoption failed')
      }
    }
    return synced
  }

  async syncConfigDocFromProject(row: ProjectDbRow, previousConfigPath?: string): Promise<string> {
    const cfgPath = projectConfigDocPath(row.doc_path, row.slug)
    const slashIdx = cfgPath.lastIndexOf('/')
    if (slashIdx > 0) {
      await createFolder(this.db, cfgPath.slice(0, slashIdx), this.now)
    }
    const createdAt = new Date(Number(row.created_at) || this.now()).toISOString().slice(0, 10)
    const updatedAt = new Date(Number(row.updated_at) || this.now()).toISOString().slice(0, 10)
    const status = row.status === 'paused' ? 'paused' : 'active'

    for (let attempt = 0; attempt < 2; attempt++) {
      const existing = await getDoc(this.db, cfgPath)
      const seedDoc =
        existing ?? (previousConfigPath && previousConfigPath !== cfgPath ? await getDoc(this.db, previousConfigPath) : null)
      const nextBody = renderProjectConfigDoc(
        {
          projectId: row.id,
          slug: row.slug,
          name: row.name,
          status,
          description: row.description || null,
          deviceId: row.device_id,
          rootPath: row.root_path,
          defaultAgentId: row.default_agent_id,
          defaultModel: row.default_model,
          defaultEffort: row.default_effort,
          defaultPermission: row.default_permission,
          defaultModeId: row.default_mode_id,
          autonomyMode: row.autonomy_mode,
          ...(row.code_write_policy ? { codeWritePolicy: row.code_write_policy } : {}),
          routingHint: row.routing_hint || null,
          docPath: row.doc_path,
          createdAt,
          updatedAt,
        },
        seedDoc?.body,
      )
      if (existing && existing.body === nextBody) return cfgPath

      this.syncingConfigPaths.add(cfgPath)
      try {
        const res = await commit(
          {
            session: SYSTEM_SESSION,
            lang: 'zh',
            source: 'human',
            description: `Sync project config for ${row.name}`,
            writes: [{ path: cfgPath, body: nextBody, base_revision: existing?.revision ?? 0 }],
            deletes: [],
            docScope: [],
          },
          { db: this.db, log: this.log, emit: timelineSink(this.hub.store), tokenize: this.tokenize, now: this.now },
        )
        if (res.ok) return cfgPath
        if (res.code === 'E_CONFLICT' && attempt === 0) continue
        this.log.warn({ projectId: row.id, cfgPath, code: res.code, issues: res.issues }, 'project config doc sync failed')
        return cfgPath
      } finally {
        this.syncingConfigPaths.delete(cfgPath)
      }
    }
    return cfgPath
  }

  async syncFromConfigDoc(path: string): Promise<{ synced: boolean; projectId?: string; fields?: string[] }> {
    if (!path.endsWith('/config') || this.syncingConfigPaths.has(path)) return { synced: false }
    const doc = await getDoc(this.db, path)
    if (!doc) return { synced: false }
    const parsed = parseProjectConfigDoc(doc.body)
    if (!parsed) return { synced: false }

    let matched: ProjectDbRow | undefined
    if (parsed.projectId) {
      const candidate = await this.getRow(parsed.projectId)
      if (candidate && candidate.status !== 'archived' && projectConfigDocPath(candidate.doc_path, candidate.slug) === path) {
        matched = candidate
      }
    }
    if (!matched) {
      const activeRows = (
        await this.db.query<ProjectDbRow>(
          `SELECT p.*, d.name AS device_name
             FROM projects p
             LEFT JOIN devices d ON d.id = p.device_id
            WHERE p.status <> 'archived'`,
        )
      ).rows
      matched = activeRows.find((r) => projectConfigDocPath(r.doc_path, r.slug) === path)
    }
    if (!matched) return { synced: false }

    const projectId = matched.id
    return this.lanes.run(projectId, async () => {
      const cur = await this.getRow(projectId)
      if (!cur || cur.status === 'archived') return { synced: false }
      const latestDoc = await getDoc(this.db, path)
      if (!latestDoc) return { synced: false }
      const latest = parseProjectConfigDoc(latestDoc.body)
      if (!latest) return { synced: false }

      // Determine whether the latest revision of config.md was committed by a human/system or by an agent.
      // Security-sensitive fields (`root_path`, `default_permission`, `autonomy_mode`) are ONLY synced from human commits
      // so neither a Project Bot nor any other agent can self-escalate autonomy, execution permission, or root path via Markdown.
      const revMeta = (await this.db.query<{ source: string | null }>(
        `SELECT ch.source
           FROM document_revisions dr
           JOIN changesets ch ON ch.id = dr.changeset_id
          WHERE dr.path = $1 AND dr.revision = $2
          LIMIT 1`,
        [path, latestDoc.revision],
      )).rows[0]
      const allowPrivilegedFields = revMeta?.source === 'human'

      const patch: PatchProjectInput = {}
      if (latest.name && latest.name !== cur.name) patch.name = latest.name
      if (latest.status && latest.status !== cur.status) patch.status = latest.status
      if (allowPrivilegedFields && latest.rootPath) {
        try {
          const nextRoot = normalizeProjectPath(latest.rootPath)
          if (nextRoot !== cur.root_path) patch.rootPath = nextRoot
        } catch (err) {
          this.log.warn({ projectId, path, rootPath: latest.rootPath, err: (err as Error).message }, 'ignoring invalid root_path in project config doc')
        }
      }
      if (latest.defaultAgentId !== undefined && latest.defaultAgentId !== cur.default_agent_id) {
        if (latest.defaultAgentId === null) {
          patch.defaultAgentId = null
        } else {
          try {
            await this.validateDefaultAgentOnDevice(cur.device_id, latest.defaultAgentId)
            patch.defaultAgentId = latest.defaultAgentId
          } catch (err) {
            this.log.warn(
              { projectId, path, defaultAgentId: latest.defaultAgentId, err: (err as Error).message },
              'ignoring invalid default_agent in project config doc',
            )
          }
        }
      }
      if (latest.defaultModel !== undefined && latest.defaultModel !== cur.default_model) {
        patch.defaultModel = latest.defaultModel
      }
      if (latest.defaultEffort !== undefined && latest.defaultEffort !== cur.default_effort) {
        patch.defaultEffort = latest.defaultEffort
      }
      if (allowPrivilegedFields && latest.defaultPermission !== undefined && latest.defaultPermission !== cur.default_permission) {
        patch.defaultPermission = latest.defaultPermission
      }
      if (latest.defaultModeId !== undefined && latest.defaultModeId !== cur.default_mode_id) {
        patch.defaultModeId = latest.defaultModeId
      }
      if (allowPrivilegedFields && latest.autonomyMode !== undefined && latest.autonomyMode !== cur.autonomy_mode) {
        patch.autonomyMode = latest.autonomyMode
      }
      const parsedCodeWritePolicy = normalizeCodeWritePolicy(latest.codeWritePolicy)
      if (allowPrivilegedFields && parsedCodeWritePolicy !== undefined && parsedCodeWritePolicy !== (cur.code_write_policy ?? 'project_code')) {
        patch.codeWritePolicy = parsedCodeWritePolicy
      }
      if (latest.hasRoutingSection && (latest.routingHint ?? '') !== cur.routing_hint) {
        patch.routingHint = latest.routingHint ?? ''
      }
      if (latest.hasDescriptionSection && (latest.description ?? '') !== cur.description) {
        patch.description = latest.description ?? ''
      }

      const fields = Object.keys(patch)
      if (fields.length === 0) return { synced: false, projectId }

      await this.updateInternal(projectId, patch, { kind: 'admin' }, { skipConfigDocSync: true })
      return { synced: true, projectId, fields }
    })
  }

  runInLane<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
    return this.lanes.run(projectId, fn)
  }

  /**
   * Run `POST /api/v1/chief/project-bot` provisioning for `(projectId, agentId)`.
   *
   * Normally serialized on `this.lanes` so provisioning cannot race against `DELETE /api/v1/projects/:id`
   * or `disableBot`. When `configureBotInternal` already holds `this.lanes` for `projectId` and is waiting
   * on `hub.createBot` -> `hub.openSession` -> `pinBotTools` (after `onBeforeOpen` persisted `bot_agent_id`),
   * allow the re-entrant provision for that exact `(projectId, agentId)` to run on `this.provisionLanes`
   * instead of deadlocking against the outer project lane, while tracking it so rollback/teardown drains it first.
   */
  runProjectBotProvision<T>(projectId: string, agentId: string, fn: () => Promise<T>): Promise<T> {
    const active = this.activeBotOpens.get(projectId)
    if (active && active.agentId === agentId) {
      const p = this.provisionLanes.run(projectId, fn)
      active.inflight.add(p)
      void p.finally(() => {
        active.inflight.delete(p)
      })
      return p
    }
    return this.lanes.run(projectId, fn)
  }

  private toView(row: ProjectDbRow, stats?: ProjectStats): ProjectView {
    return {
      id: row.id,
      name: row.name,
      slug: row.slug,
      description: row.description,
      status: row.status,
      deviceId: row.device_id,
      rootPath: row.root_path,
      docPath: row.doc_path,
      configDocPath: projectConfigDocPath(row.doc_path, row.slug),
      botAgentId: row.bot_agent_id,
      botDeviceId: row.bot_device_id,
      botSessionId: row.bot_session_id,
      ...(normalizeLegacyRootPaths(row.legacy_root_paths, row.root_path).length > 0
        ? { legacyRootPaths: normalizeLegacyRootPaths(row.legacy_root_paths, row.root_path) }
        : {}),
      defaultAgentId: row.default_agent_id,
      defaultPermission: row.default_permission,
      defaultModeId: row.default_mode_id ?? null,
      defaultModel: row.default_model,
      defaultEffort: row.default_effort,
      routingHint: row.routing_hint,
      autonomyMode: row.autonomy_mode,
      codeWritePolicy: normalizeCodeWritePolicy(row.code_write_policy) ?? 'project_code',
      statusSummary: row.status_summary,
      statusMeta: row.status_meta ?? {},
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
      archivedAt: row.archived_at !== null && row.archived_at !== undefined ? Number(row.archived_at) : null,
      ...(row.device_name ? { deviceName: row.device_name } : {}),
      deviceOnline: this.hub.isOnlineOrReconnecting(row.device_id),
      hasBot: row.bot_agent_id !== null,
      ...(stats ? { stats } : {}),
    }
  }

  private async getRow(id: string): Promise<ProjectDbRow | undefined> {
    return (
      await this.db.query<ProjectDbRow>(
        `SELECT p.*, d.name AS device_name
           FROM projects p
           LEFT JOIN devices d ON d.id = p.device_id
          WHERE p.id = $1`,
        [id],
      )
    ).rows[0]
  }

  private async requireRow(id: string): Promise<ProjectDbRow> {
    const row = await this.getRow(id)
    if (!row) throw new ProtocolError('E_NOT_FOUND', 'project not found', { reason: 'project_not_found', projectId: id })
    return row
  }

  private async statsForProjects(projectIds: string[]): Promise<Map<string, ProjectStats>> {
    const map = new Map<string, ProjectStats>()
    if (projectIds.length === 0) return map
    const sessRows = (
      await this.db.query<{ project_id: string; total: string; running: string; waiting: string; pending_req: string }>(
        `SELECT project_id,
                count(*)::text AS total,
                count(*) FILTER (WHERE state = 'running')::text AS running,
                count(*) FILTER (WHERE state = 'waiting_user')::text AS waiting,
                count(*) FILTER (WHERE state = 'waiting_user' OR jsonb_array_length(pending_requests) > 0)::text AS pending_req
           FROM sessions
          WHERE project_id = ANY($1::text[])
            AND kind = 'normal'
            AND worker = false
            AND state <> 'archived'
          GROUP BY project_id`,
        [projectIds],
      )
    ).rows
    const confRows = (
      await this.db.query<{ project_id: string; n: string }>(
        `SELECT s.project_id, count(*)::text AS n
           FROM session_action_confirmations c
           JOIN sessions s ON s.id = c.session_id
          WHERE s.project_id = ANY($1::text[])
            AND s.state <> 'archived'
            AND c.status = 'pending'
          GROUP BY s.project_id`,
        [projectIds],
      )
    ).rows
    const confByProj = new Map(confRows.map((r) => [r.project_id, Number(r.n)]))
    for (const r of sessRows) {
      map.set(r.project_id, {
        totalSessions: Number(r.total),
        runningSessions: Number(r.running),
        waitingSessions: Number(r.waiting),
        pendingApprovals: Number(r.pending_req) + (confByProj.get(r.project_id) ?? 0),
      })
    }
    for (const id of projectIds) {
      if (!map.has(id)) {
        map.set(id, {
          totalSessions: 0,
          runningSessions: 0,
          waitingSessions: 0,
          pendingApprovals: confByProj.get(id) ?? 0,
        })
      }
    }
    return map
  }

  private async validateDefaultAgentOnDevice(deviceId: string, agentId: string): Promise<void> {
    const dev = await this.hub.auth.getDevice(deviceId)
    if (!dev || dev.revoked_at !== null) throw new ProtocolError('E_NOT_FOUND', 'device not found', { reason: 'device_not_found', deviceId })
    const hello = dev.node_hello as NodeHello | null
    const decl = hello?.agents?.find((a) => a.id === agentId)
    if (!decl) {
      const other = (
        await this.db.query<{ id: string; node_hello: NodeHello | null }>(
          `SELECT id, node_hello FROM devices WHERE revoked_at IS NULL AND id <> $1`,
          [deviceId],
        )
      ).rows.find((d) => (d.node_hello?.agents ?? []).some((a) => a.id === agentId))
      if (other) {
        throw new ProtocolError('E_FORBIDDEN', 'defaultAgentId belongs to another device', {
          reason: 'agent_other_device',
          deviceId,
          agentId,
          otherDeviceId: other.id,
        })
      }
      throw new ProtocolError('E_NO_AGENT', 'defaultAgentId is not declared by this device', { reason: 'agent_not_on_device', deviceId, agentId })
    }
    if (decl.kind === 'super' || decl.kind === 'server-bot') {
      throw new ProtocolError('E_VALIDATION', 'defaultAgentId must be an execution agent, not a bot', {
        agentId,
        kind: decl.kind,
      })
    }
  }

  private async generateUniqueSlug(baseRaw: string, explicit = false): Promise<string> {
    const clean = explicit ? slugifyProjectName(baseRaw) : slugifyProjectName(baseRaw)
    if (explicit) {
      const hit = (await this.db.query<{ id: string }>(`SELECT id FROM projects WHERE slug=$1 LIMIT 1`, [clean])).rows[0]
      if (hit) throw new ProtocolError('E_CONFLICT', 'project slug already exists', { reason: 'duplicate_slug', slug: clean })
      return clean
    }
    let candidate = clean
    for (let i = 1; i < 1000; i++) {
      const hit = (await this.db.query<{ id: string }>(`SELECT id FROM projects WHERE slug=$1 LIMIT 1`, [candidate])).rows[0]
      if (!hit) return candidate
      candidate = `${clean.slice(0, 145)}-${String(i + 1)}`
    }
    return `${clean.slice(0, 140)}-${newId('s').slice(-6)}`
  }

  async list(opts: { status?: 'active' | 'paused' | 'archived' | 'all' | undefined; deviceId?: string | undefined; includeStats?: boolean | undefined } = {}): Promise<ProjectView[]> {
    const where: string[] = []
    const args: unknown[] = []
    const add = (sql: string, val: unknown) => {
      args.push(val)
      where.push(sql.replace('?', `$${String(args.length)}`))
    }
    if (opts.status === 'all') {
      // no status filter
    } else if (opts.status) {
      add('p.status = ?', opts.status)
    } else {
      where.push(`p.status <> 'archived'`)
    }
    if (opts.deviceId) add('p.device_id = ?', opts.deviceId)
    const rows = (
      await this.db.query<ProjectDbRow>(
        `SELECT p.*, d.name AS device_name
           FROM projects p
           LEFT JOIN devices d ON d.id = p.device_id
          ${where.length > 0 ? 'WHERE ' + where.join(' AND ') : ''}
          ORDER BY p.updated_at DESC, p.created_at DESC, p.id ASC`,
        args,
      )
    ).rows
    const statsMap = opts.includeStats ? await this.statsForProjects(rows.map((r) => r.id)) : undefined
    return rows.map((r) => this.toView(r, statsMap?.get(r.id)))
  }

  async create(
    input: CreateProjectInput,
    principal: Principal,
  ): Promise<{ project: ProjectView; collectedSessions: number; collectedSessionIds: string[] }> {
    const dev = await this.hub.auth.getDevice(input.deviceId)
    if (!dev || dev.revoked_at !== null) {
      throw new ProtocolError('E_NOT_FOUND', 'device not found', { reason: 'device_not_found', deviceId: input.deviceId })
    }
    const rootPath = normalizeProjectPath(input.rootPath)
    const name = (input.name?.trim() || basenameOfPath(rootPath)).slice(0, 200)
    const slug = await this.generateUniqueSlug(input.slug ?? name, input.slug !== undefined)

    if (input.defaultAgentId) {
      await this.validateDefaultAgentOnDevice(input.deviceId, input.defaultAgentId)
    }

    let initialDocPath: string | null = null
    if (input.docPath !== undefined && input.docPath !== null) {
      const normalizedDoc = normalizeDocPathInput(input.docPath)
      if (input.docMode === 'existing') {
        const doc = (await this.db.query<{ path: string }>(`SELECT path FROM documents WHERE path=$1`, [normalizedDoc])).rows[0]
        if (!doc) throw new ProtocolError('E_DOC_NOT_FOUND', 'project document not found', { docPath: normalizedDoc })
      }
      initialDocPath = input.docMode === 'none' ? null : normalizedDoc
    } else if (input.docMode === 'existing') {
      const candidates = [`projects/${slug}/index`, `projects/${slug}`] as const
      let found: string | undefined
      for (const candidate of candidates) {
        const doc = (await this.db.query<{ path: string }>(`SELECT path FROM documents WHERE path=$1`, [candidate])).rows[0]
        if (doc) {
          found = doc.path
          break
        }
      }
      if (!found) throw new ProtocolError('E_DOC_NOT_FOUND', 'project document not found', { docPath: candidates[0] })
      initialDocPath = found
    }

    const id = newId('prj')
    const now = this.now()
    const codeWritePolicy: ProjectCodeWritePolicy =
      normalizeCodeWritePolicy(input.codeWritePolicy ?? (input as Record<string, unknown>)['code_write_policy']) ?? 'project_code'
    try {
      await this.db.query(
        `INSERT INTO projects (
           id, name, slug, description, status, device_id, root_path, doc_path,
           default_agent_id, default_permission, default_mode_id, default_model, default_effort,
           routing_hint, autonomy_mode, code_write_policy, status_summary, status_meta, created_at, updated_at
         ) VALUES ($1,$2,$3,$4,'active',$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,'','{}'::jsonb,$16,$16)`,
        [
          id,
          name,
          slug,
          input.description ?? '',
          input.deviceId,
          rootPath,
          initialDocPath,
          input.defaultAgentId ?? null,
          input.defaultPermission ?? 'full',
          input.defaultModeId ?? null,
          input.defaultModel ?? null,
          input.defaultEffort ?? null,
          input.routingHint ?? '',
          input.autonomyMode ?? 'auto_low_risk',
          codeWritePolicy,
          now,
        ],
      )
    } catch (e) {
      const pgErr = e as { code?: string; constraint?: string }
      if (pgErr.code === '23505') {
        const isSlug = pgErr.constraint?.includes('slug')
        throw new ProtocolError(
          'E_CONFLICT',
          isSlug ? 'project slug already exists' : 'an active project already binds this device and root_path',
          {
            reason: isSlug ? 'duplicate_slug' : 'duplicate_project_root',
            deviceId: input.deviceId,
            rootPath,
          },
        )
      }
      throw e
    }

    let collectedSessionIds: string[] = []
    await this.lanes.run(id, async () => {
      try {
        if (input.enableBot) {
          await this.configureBotInternal(
            id,
            {
              enabled: true,
              ...(input.docMode !== undefined ? { docMode: input.docMode } : {}),
              ...(input.docPath !== undefined ? { docPath: input.docPath } : {}),
              ...(input.botName !== undefined ? { botName: input.botName } : {}),
              ...(input.botColor !== undefined ? { botColor: input.botColor } : {}),
              ...(input.defaultAgentId !== undefined ? { defaultAgentId: input.defaultAgentId } : {}),
              ...(input.defaultPermission !== undefined ? { defaultPermission: input.defaultPermission } : {}),
              ...(input.defaultModeId !== undefined ? { defaultModeId: input.defaultModeId } : {}),
              ...(input.defaultModel !== undefined ? { defaultModel: input.defaultModel } : {}),
              ...(input.defaultEffort !== undefined ? { defaultEffort: input.defaultEffort } : {}),
              ...(input.autonomyMode !== undefined ? { autonomyMode: input.autonomyMode } : {}),
              ...(codeWritePolicy ? { codeWritePolicy } : {}),
              ...(input.routingHint !== undefined ? { routingHint: input.routingHint } : {}),
            },
            principal,
            { emitEvent: false, syncConfigDoc: false },
          )
        }

        if (input.collectExisting !== false) {
          const collected = await this.collectSessionsInternal(id, undefined, undefined, { emitEvent: false })
          collectedSessionIds = collected.sessionIds
        }
      } catch (err) {
        const partial = await this.getRow(id).catch(() => undefined)
        if (partial?.bot_agent_id) {
          await this.disableBotInternal(partial).catch(() => undefined)
        } else {
          await this.hub.auth.revokeProjectBotTokens(id, 'project_create_rollback').catch(() => undefined)
        }
        await this.db.query(`DELETE FROM projects WHERE id = $1`, [id]).catch(() => undefined)
        throw err
      }
    })

    const row = await this.requireRow(id)
    await this.syncConfigDocFromProject(row).catch((err) => {
      this.log.warn({ projectId: id, err: (err as Error).message }, 'project config doc sync on create failed')
    })
    const stats = (await this.statsForProjects([id])).get(id)
    this.hub.fanout.publishGlobal({ type: 'project_created', projectId: id, at: this.now() })
    await this.hub.auth.audit(principal, 'project.create', 'project', id, {
      deviceId: input.deviceId,
      rootPath,
      slug,
      enableBot: input.enableBot === true,
      collected: collectedSessionIds.length,
    })
    return {
      project: this.toView(row, stats),
      collectedSessions: collectedSessionIds.length,
      collectedSessionIds,
    }
  }

  async get(id: string): Promise<{
    project: ProjectView
    sessions: SessionMeta[]
    deviceOnline: boolean
    availableAgents: Array<AgentDecl & { deviceId: string }>
  }> {
    const row = await this.requireRow(id)
    const stats = (await this.statsForProjects([id])).get(id)
    const sessRows = (
      await this.db.query<SessionRow>(
        `SELECT id, agent_id, device_id, title, title_source, model, effort, cwd, engine_ref, state, started_by, writes, task_id,
                queued_count, privacy, kind, parent_session_id, no_project, permission_mode, worker, turn_count, turn_active,
                last_seq, reset_seq, last_source, pending_requests, queue, queue_revision, created_at, last_at, last_read_at, last_unread_at,
                last_turn_reason, last_preview, plan_mode, mode_id, available_modes, commands, project_id, project_pin,
                last_human_turn_at, human_lease_until, human_presence_mode, last_human_stopped_at
           FROM sessions
          WHERE project_id = $1 AND kind = 'normal' AND worker = false AND state <> 'archived'
          ORDER BY last_at DESC, id ASC`,
        [id],
      )
    ).rows
    const dev = await this.hub.auth.getDevice(row.device_id)
    const hello = dev?.node_hello as NodeHello | null
    const availableAgents = (hello?.agents ?? [])
      .filter((a) => a.kind !== 'super' && a.kind !== 'server-bot')
      .map((a) => ({ ...a, deviceId: row.device_id }))
    return {
      project: this.toView(row, stats),
      sessions: sessRows.map(rowToMeta),
      deviceOnline: this.hub.isOnlineOrReconnecting(row.device_id),
      availableAgents,
    }
  }

  async update(id: string, patch: PatchProjectInput, principal: Principal): Promise<{ project: ProjectView }> {
    return this.lanes.run(id, () => this.updateInternal(id, patch, principal))
  }

  private async updateInternal(
    id: string,
    patch: PatchProjectInput,
    principal: Principal,
    opts: { skipConfigDocSync?: boolean | undefined } = {},
  ): Promise<{ project: ProjectView }> {
    const cur = await this.requireRow(id)
    const oldConfigPath = projectConfigDocPath(cur.doc_path, cur.slug)
    if (patch.status === 'archived' && cur.status !== 'archived') {
      return this.archiveInternal(id, principal)
    }
    if (patch.defaultAgentId) {
      await this.validateDefaultAgentOnDevice(cur.device_id, patch.defaultAgentId)
    }
    let nextDocPath: string | null | undefined = undefined
    if (patch.docPath !== undefined) {
      nextDocPath = patch.docPath === null ? null : normalizeDocPathInput(patch.docPath)
    }

    const sets: string[] = []
    const vals: unknown[] = []
    const put = (col: string, val: unknown, cast = '') => {
      vals.push(val)
      sets.push(`${col} = $${String(vals.length + 1)}${cast}`)
    }
    if (patch.name !== undefined) put('name', patch.name.trim())
    if (patch.description !== undefined) put('description', patch.description)
    let rootPathChanged = false
    let attemptedRootPath = cur.root_path
    if (patch.rootPath !== undefined) {
      const nextRoot = normalizeProjectPath(patch.rootPath)
      attemptedRootPath = nextRoot
      if (nextRoot !== cur.root_path) {
        rootPathChanged = true
        put('root_path', nextRoot)
        const existingLegacy = normalizeLegacyRootPaths(cur.legacy_root_paths, nextRoot)
        const nextLegacy = normalizeLegacyRootPaths([cur.root_path, ...existingLegacy], nextRoot)
        put('legacy_root_paths', JSON.stringify(nextLegacy), '::jsonb')
      }
    }
    if (patch.status !== undefined) {
      put('status', patch.status)
      if (patch.status !== 'archived') put('archived_at', null)
    }
    if (nextDocPath !== undefined) put('doc_path', nextDocPath)
    if (patch.defaultAgentId !== undefined) put('default_agent_id', patch.defaultAgentId)
    if (patch.defaultPermission !== undefined) put('default_permission', patch.defaultPermission)
    if (patch.defaultModeId !== undefined) put('default_mode_id', patch.defaultModeId)
    if (patch.defaultModel !== undefined) put('default_model', patch.defaultModel)
    if (patch.defaultEffort !== undefined) put('default_effort', patch.defaultEffort)
    if (patch.routingHint !== undefined) put('routing_hint', patch.routingHint)
    if (patch.autonomyMode !== undefined) put('autonomy_mode', patch.autonomyMode)
    const patchCodeWritePolicy = normalizeCodeWritePolicy(patch.codeWritePolicy ?? (patch as Record<string, unknown>)['code_write_policy'])
    if (patchCodeWritePolicy !== undefined) put('code_write_policy', patchCodeWritePolicy)
    if (patch.statusSummary !== undefined) put('status_summary', patch.statusSummary)
    if (patch.statusMeta !== undefined) put('status_meta', JSON.stringify(patch.statusMeta), '::jsonb')

    const now = this.now()
    if (sets.length > 0) {
      put('updated_at', now)
      try {
        await this.db.query(`UPDATE projects SET ${sets.join(', ')} WHERE id = $1`, [id, ...vals])
      } catch (e) {
        const pgErr = e as { code?: string }
        if (pgErr.code === '23505') {
          throw new ProtocolError('E_CONFLICT', 'an active project already binds this device and root_path', {
            reason: 'duplicate_project_root',
            deviceId: cur.device_id,
            rootPath: attemptedRootPath,
          })
        }
        throw e
      }
    }

    if (rootPathChanged) {
      // Auto-pinned sessions follow the new code directory; manual pins are left as the user set them.
      if (cur.status !== 'archived' || patch.status === 'active') {
        await this.collectSessionsInternal(id, undefined, undefined, { emitEvent: false })
      }
      await this.hub.auth.audit(principal, 'project.root_path', 'project', id, { from: cur.root_path, to: normalizeProjectPath(patch.rootPath!) })
    } else if (cur.status === 'archived' && patch.status === 'active') {
      // Restoring an archived project re-collects unattached sessions under its code directory.
      await this.collectSessionsInternal(id, undefined, undefined, { emitEvent: false })
    }
    const row = await this.requireRow(id)
    if (!opts.skipConfigDocSync && row.status !== 'archived') {
      await this.syncConfigDocFromProject(row, oldConfigPath).catch((err) => {
        this.log.warn({ projectId: id, err: (err as Error).message }, 'project config doc sync on update failed')
      })
    }
    const stats = (await this.statsForProjects([id])).get(id)
    if (patch.statusSummary !== undefined || patch.statusMeta !== undefined) {
      this.hub.fanout.publishGlobal({
        type: 'project_status_updated',
        projectId: id,
        statusSummary: row.status_summary,
        at: now,
      })
    } else {
      this.hub.fanout.publishGlobal({ type: 'project_updated', projectId: id, at: now })
    }
    await this.hub.auth.audit(principal, 'project.update', 'project', id, { fields: Object.keys(patch) })
    return { project: this.toView(row, stats) }
  }

  async archive(id: string, principal: Principal): Promise<{ project: ProjectView }> {
    return this.lanes.run(id, () => this.archiveInternal(id, principal))
  }

  private async archiveInternal(id: string, principal: Principal): Promise<{ project: ProjectView }> {
    const cur = await this.requireRow(id)
    if (cur.bot_agent_id) {
      await this.disableBotInternal(cur)
    } else {
      await this.hub.auth.revokeProjectBotTokens(id, 'project_archived')
    }
    const now = this.now()
    const affectedSessionIds = await this.db.tx(async (c) => {
      await c.query(
        `UPDATE projects
            SET status = 'archived', archived_at = $2, updated_at = $2,
                bot_agent_id = NULL, bot_device_id = NULL, bot_session_id = NULL
          WHERE id = $1`,
        [id, now],
      )
      const sRows = (
        await c.query<{ id: string }>(
          `UPDATE sessions SET project_id = NULL, project_pin = 'auto' WHERE project_id = $1 RETURNING id`,
          [id],
        )
      ).rows
      await c.query(`UPDATE session_digest_head SET project_id = NULL WHERE project_id = $1`, [id])
      return sRows.map((r) => r.id)
    })
    for (const sid of affectedSessionIds) {
      const meta = await this.hub.store.getMeta(sid)
      if (meta) this.hub.fanout.publish(sid, { type: 'meta', session: meta })
    }
    const row = await this.requireRow(id)
    const stats = (await this.statsForProjects([id])).get(id)
    this.hub.fanout.publishGlobal({ type: 'project_archived', projectId: id, at: now })
    await this.hub.auth.audit(principal, 'project.archive', 'project', id, {})
    return { project: this.toView(row, stats) }
  }

  /**
   * Permanently delete a project record from Hub DB (works for active, paused, and already-archived projects; idempotent).
   * - Cleans up any managed Project Bot (runtime, Bot Registry tombstone, org doc, MCP bindings, tool policies, tokens,
   *   pending wakes, and the Bot's conversation) so no orphan Bot remains.
   * - Child sessions are safely detached to standalone by default (`deleteSessions = false`), or permanently deleted when
   *   `deleteSessions = true`.
   * - NEVER deletes local workspace code files or Vault documents (`projects/<slug>/*`).
   */
  async delete(
    id: string,
    principal: Principal,
    opts?: { deleteSessions?: boolean | undefined },
  ): Promise<{
    deleted: true
    alreadyDeleted?: boolean
    projectId: string
    deletedSessionIds: string[]
    detachedSessionIds: string[]
  }> {
    return this.lanes.run(id, () => this.deleteInternal(id, principal, opts))
  }

  private async deleteInternal(
    id: string,
    principal: Principal,
    opts?: { deleteSessions?: boolean | undefined },
  ): Promise<{
    deleted: true
    alreadyDeleted?: boolean
    projectId: string
    deletedSessionIds: string[]
    detachedSessionIds: string[]
  }> {
    const cur = await this.getRow(id)
    if (!cur) {
      return {
        deleted: true,
        alreadyDeleted: true,
        projectId: id,
        deletedSessionIds: [],
        detachedSessionIds: [],
      }
    }

    const linkedBots = (
      await this.db.query<{
        id: string
        host_device_id: string | null
        primary_session_id: string | null
        status: string
      }>(
        `SELECT id, host_device_id, primary_session_id, status FROM bots WHERE project_id = $1`,
        [id],
      )
    ).rows

    const botIdsToClean = new Set<string>()
    const botSessionIdsToDelete = new Set<string>()
    if (cur.bot_agent_id) botIdsToClean.add(cur.bot_agent_id)
    if (cur.bot_session_id) botSessionIdsToDelete.add(cur.bot_session_id)
    for (const b of linkedBots) {
      botIdsToClean.add(b.id)
      if (b.primary_session_id) botSessionIdsToDelete.add(b.primary_session_id)
    }

    if (botIdsToClean.size > 0) {
      const botSessRows = (
        await this.db.query<{ id: string }>(
          `SELECT id FROM sessions WHERE bot_id = ANY($1::text[])`,
          [[...botIdsToClean]],
        )
      ).rows
      for (const r of botSessRows) botSessionIdsToDelete.add(r.id)
    }

    if (cur.bot_agent_id) {
      await this.disableBotInternal(cur)
    }
    for (const b of linkedBots) {
      if (b.id === cur.bot_agent_id) continue
      if (b.status !== 'deleted') {
        await this.disableBotInternal({
          ...cur,
          bot_agent_id: b.id,
          bot_device_id: b.host_device_id,
          bot_session_id: b.primary_session_id,
        })
      } else {
        await this.hub.botOrg?.removeBot(b.id).catch(() => undefined)
        await this.hub.mcp?.cleanupAgentBindings(b.id).catch(() => undefined)
        await this.db.query(`DELETE FROM agent_tool_policies WHERE agent_id = $1`, [b.id]).catch(() => undefined)
      }
    }
    await this.hub.auth.revokeProjectBotTokens(id, 'project_deleted')

    if (botIdsToClean.size > 0) {
      await this.db
        .query(
          `DELETE FROM chief_wakes WHERE target_agent_id = ANY($1::text[]) AND status = 'pending'`,
          [[...botIdsToClean]],
        )
        .catch(() => undefined)
    }

    const deleteSessions = opts?.deleteSessions === true
    const deletedSessionIds: string[] = []
    if (deleteSessions) {
      const childRows = (
        await this.db.query<{ id: string }>(
          `SELECT id FROM sessions WHERE project_id = $1 AND worker = false AND bot_id IS NULL ORDER BY id`,
          [id],
        )
      ).rows
      for (const row of childRows) {
        if (botSessionIdsToDelete.has(row.id)) continue
        try {
          const res = await this.hub.deleteSession(row.id, { by: 'human', emitProjectUpdated: false })
          if (res.deleted) deletedSessionIds.push(row.id)
        } catch (err) {
          this.log.warn(
            { projectId: id, sessionId: row.id, err: err instanceof Error ? err.message : String(err) },
            'failed to delete child session during project deletion; falling back to detach',
          )
        }
      }
    }

    for (const botSid of botSessionIdsToDelete) {
      await this.hub
        .deleteSession(botSid, { allowBotSession: true, by: 'system', emitProjectUpdated: false })
        .catch((err: unknown) => {
          this.log.warn(
            { projectId: id, botSessionId: botSid, err: err instanceof Error ? err.message : String(err) },
            'failed to delete project bot session during project deletion',
          )
        })
    }

    const now = this.now()
    const detachedSessionIds = await this.db.tx(async (c) => {
      // Strict `projects -> sessions` lock order prevents AB-BA deadlocks with session updates.
      const locked = (await c.query<{ id: string }>(`SELECT id FROM projects WHERE id = $1 FOR UPDATE`, [id])).rows[0]
      if (!locked) return [] as string[]
      const sRows = (
        await c.query<{ id: string }>(
          `UPDATE sessions SET project_id = NULL, project_pin = 'auto' WHERE project_id = $1 RETURNING id`,
          [id],
        )
      ).rows
      await c.query(`UPDATE session_digest_head SET project_id = NULL WHERE project_id = $1`, [id])
      await c.query(`DELETE FROM projects WHERE id = $1`, [id])
      return sRows.map((r) => r.id)
    })

    for (const sid of detachedSessionIds) {
      const meta = await this.hub.store.getMeta(sid)
      if (meta) this.hub.fanout.publish(sid, { type: 'meta', session: meta })
    }
    this.hub.fanout.publishGlobal({ type: 'project_deleted', projectId: id, at: now })
    await this.hub.auth.audit(principal, 'project.delete', 'project', id, {
      name: cur.name,
      slug: cur.slug,
      previousStatus: cur.status,
      deleteSessions,
      deletedSessions: deletedSessionIds.length,
      detachedSessions: detachedSessionIds.length,
    })
    return {
      deleted: true,
      projectId: id,
      deletedSessionIds,
      detachedSessionIds,
    }
  }

  private async disableBotInternal(cur: ProjectDbRow): Promise<void> {
    if (cur.bot_agent_id) {
      try {
        await this.hub.deleteBot(
          { agentId: cur.bot_agent_id, ...(cur.bot_device_id ? { deviceId: cur.bot_device_id } : {}) },
          { allowProjectBot: true, ignoreOfflineDevice: true },
        )
      } catch (e) {
        if (!(e instanceof ProtocolError) || e.code !== 'E_NOT_FOUND') {
          this.log.warn({ err: (e as Error).message, projectId: cur.id, botAgentId: cur.bot_agent_id }, 'project bot delete fallback')
        }
        if (cur.bot_session_id) {
          await this.hub.store.archive(cur.bot_session_id).catch(() => undefined)
        }
      }
      await this.hub.botOrg?.removeBot(cur.bot_agent_id).catch(() => undefined)
      await this.hub.mcp?.cleanupAgentBindings(cur.bot_agent_id).catch(() => undefined)
      await this.db.query(`DELETE FROM agent_tool_policies WHERE agent_id = $1`, [cur.bot_agent_id])
    }
    await this.hub.auth.revokeProjectBotTokens(cur.id, 'project_bot_disabled')
  }

  async configureBot(
    id: string,
    body: ProjectBotAction,
    principal: Principal,
    opts: { emitEvent?: boolean | undefined } = {},
  ): Promise<{ project: ProjectView }> {
    return this.lanes.run(id, () => this.configureBotInternal(id, body, principal, opts))
  }

  private async configureBotInternal(
    id: string,
    body: ProjectBotAction,
    principal: Principal,
    opts: { emitEvent?: boolean | undefined; syncConfigDoc?: boolean | undefined } = {},
  ): Promise<{ project: ProjectView }> {
    const cur = await this.requireRow(id)
    const oldConfigPath = projectConfigDocPath(cur.doc_path, cur.slug)
    if (cur.status === 'archived') {
      throw new ProtocolError('E_CONFLICT', 'archived project cannot configure bot', { reason: 'project_archived', projectId: id })
    }

    const now = this.now()
    if (!body.enabled) {
      await this.disableBotInternal(cur)
      await this.db.query(
        `UPDATE projects SET bot_agent_id = NULL, bot_device_id = NULL, bot_session_id = NULL, updated_at = $2 WHERE id = $1`,
        [id, now],
      )
      const row = await this.requireRow(id)
      const stats = (await this.statsForProjects([id])).get(id)
      if (opts.emitEvent !== false) {
        this.hub.fanout.publishGlobal({ type: 'project_updated', projectId: id, at: now })
      }
      await this.hub.auth.audit(principal, 'project.bot_disable', 'project', id, { preservedDocPath: row.doc_path })
      return { project: this.toView(row, stats) }
    }

    if (body.defaultAgentId) {
      await this.validateDefaultAgentOnDevice(cur.device_id, body.defaultAgentId)
    }

    // 3-state doc binding resolution
    let effectiveMode = body.docMode
    let matchedExistingPath: string | undefined
    if (effectiveMode === undefined) {
      if (body.docPath === null) {
        effectiveMode = 'none'
      } else if (typeof body.docPath === 'string') {
        const candidate = normalizeDocPathInput(body.docPath)
        const hit = (await this.db.query<{ path: string }>(`SELECT path FROM documents WHERE path=$1`, [candidate])).rows[0]
        effectiveMode = hit ? 'existing' : 'create_template'
        if (hit) matchedExistingPath = hit.path
      } else {
        const candidates = [cur.doc_path, `projects/${cur.slug}/index`, `projects/${cur.slug}`].filter((x): x is string => Boolean(x))
        for (const c of candidates) {
          const hit = (await this.db.query<{ path: string }>(`SELECT path FROM documents WHERE path=$1`, [c])).rows[0]
          if (hit) {
            matchedExistingPath = hit.path
            break
          }
        }
        effectiveMode = matchedExistingPath ? 'existing' : 'create_template'
      }
    }

    let resolvedDocPath: string | null = null
    if (effectiveMode === 'none') {
      resolvedDocPath = null
    } else if (effectiveMode === 'existing') {
      const explicitCandidate = body.docPath ?? matchedExistingPath ?? cur.doc_path
      if (explicitCandidate) {
        const candidate = normalizeDocPathInput(explicitCandidate)
        const hit = (await this.db.query<{ path: string }>(`SELECT path FROM documents WHERE path=$1`, [candidate])).rows[0]
        if (!hit) {
          throw new ProtocolError('E_DOC_NOT_FOUND', 'project document not found', { docPath: candidate })
        }
        resolvedDocPath = candidate
      } else {
        const fallbacks = [`projects/${cur.slug}/index`, `projects/${cur.slug}`] as const
        let found: string | undefined
        for (const c of fallbacks) {
          const hit = (await this.db.query<{ path: string }>(`SELECT path FROM documents WHERE path=$1`, [c])).rows[0]
          if (hit) {
            found = hit.path
            break
          }
        }
        if (!found) {
          throw new ProtocolError('E_DOC_NOT_FOUND', 'project document not found', { docPath: fallbacks[0] })
        }
        resolvedDocPath = found
      }
    } else if (effectiveMode === 'create_template') {
      const rawCandidate = body.docPath ?? cur.doc_path ?? `projects/${cur.slug}/index`
      const candidate = normalizeDocPathInput(rawCandidate)
      const existing = (await this.db.query<{ path: string }>(`SELECT path FROM documents WHERE path=$1`, [candidate])).rows[0]
      if (!existing) {
        const slashIdx = candidate.lastIndexOf('/')
        if (slashIdx > 0) {
          const folder = candidate.slice(0, slashIdx)
          await createFolder(this.db, folder, this.now)
        }
        if (candidate.endsWith('/index')) {
          const projDir = projectDirOf(candidate)
          if (projDir) {
            await createFolder(this.db, `${projDir}/tasks`, this.now)
            await createFolder(this.db, `${projDir}/docs`, this.now)
          }
        }
        const tplBody = renderProjectTemplateBody(cur.name, now)
        const res = await commit(
          {
            session: SYSTEM_SESSION,
            lang: 'zh',
            source: 'human',
            description: `Create project document for ${cur.name}`,
            writes: [{ path: candidate, body: tplBody, base_revision: 0 }],
            deletes: [],
            docScope: [],
          },
          { db: this.db, log: this.log, emit: timelineSink(this.hub.store), tokenize: this.tokenize, now: this.now },
        )
        if (!res.ok) {
          throw new ProtocolError('E_CONFLICT', 'failed to create template project document', {
            reason: 'template_doc_failed',
            docPath: candidate,
            code: res.code,
          })
        }
      }
      resolvedDocPath = candidate
    }

    let botAgentId = cur.bot_agent_id
    let botDeviceId = cur.bot_device_id
    let botSessionId = cur.bot_session_id
    let createdNewBot = false
    let committedPreOpen = false
    const effectiveAutonomyMode = body.autonomyMode ?? cur.autonomy_mode
    const effectiveCodeWritePolicy: ProjectCodeWritePolicy =
      normalizeCodeWritePolicy(body.codeWritePolicy ?? (body as Record<string, unknown>)['code_write_policy'])
      ?? normalizeCodeWritePolicy(cur.code_write_policy)
      ?? 'project_code'
    const effectiveRoutingHint = body.routingHint ?? cur.routing_hint
    const effectiveDefaultAgentId = body.defaultAgentId !== undefined ? body.defaultAgentId : cur.default_agent_id
    const effectiveDefaultPermission = body.defaultPermission ?? cur.default_permission
    const effectiveDefaultModeId = body.defaultModeId !== undefined ? body.defaultModeId : cur.default_mode_id
    const effectiveDefaultModel = body.defaultModel !== undefined ? body.defaultModel : cur.default_model
    const effectiveDefaultEffort = body.defaultEffort !== undefined ? body.defaultEffort : cur.default_effort

    try {
      if (!botAgentId) {
        const botName = body.botName ?? `${cur.name} 管家`
        const projectDevice = effectiveDefaultAgentId
          ? await this.hub.auth.getDevice(cur.device_id).catch(() => null)
          : null
        const projectHello = projectDevice?.node_hello as NodeHello | null | undefined
        const effectiveDefaultAgentName = effectiveDefaultAgentId
          ? (projectHello?.agents?.find((a) => a.id === effectiveDefaultAgentId)?.name ?? null)
          : null
        // `defaultModel` and `defaultEffort` belong to the project's execution CLI agent (e.g. Codex / Claude Code on `cur.device_id`),
        // not the Super Agent host's DS-Bot provider; let the Project Bot inherit the Bot host's default model instead of passing a
        // foreign provider model/effort id that DS-Bot will refuse.
        let activeBotOpen: { agentId: string; inflight: Set<Promise<unknown>> } | undefined
        try {
          const created = await this.hub.createBot(
            {
              name: botName.slice(0, 80),
              role: '项目管家',
              ...(body.botColor ? { color: body.botColor } : {}),
              projectMeta: {
                projectId: id,
                name: cur.name,
                slug: cur.slug,
                ...(cur.description?.trim() ? { description: cur.description.trim() } : {}),
                deviceId: cur.device_id,
                ...(cur.device_name ? { deviceName: cur.device_name } : {}),
                rootPath: cur.root_path,
                docPath: resolvedDocPath,
                configDocPath: projectConfigDocPath(resolvedDocPath, cur.slug),
                autonomyMode: effectiveAutonomyMode,
                ...(effectiveCodeWritePolicy ? { codeWritePolicy: effectiveCodeWritePolicy } : {}),
                ...(effectiveRoutingHint ? { routingHint: effectiveRoutingHint } : {}),
                defaultAgentId: effectiveDefaultAgentId,
                defaultAgentName: effectiveDefaultAgentName,
                defaultPermission: effectiveDefaultPermission,
                defaultModeId: effectiveDefaultModeId,
                defaultModel: effectiveDefaultModel,
                defaultEffort: effectiveDefaultEffort,
              },
            },
            {
              onBeforeOpen: async ({ agent, deviceId }) => {
                createdNewBot = true
                botAgentId = agent.id
                botDeviceId = deviceId
                await this.db.tx(async (c) => {
                  await c.query(`DELETE FROM agent_tool_policies WHERE agent_id = $1`, [botAgentId])
                  for (const tool of PROJECT_BOT_TOOLS) {
                    await c.query(
                      `INSERT INTO agent_tool_policies(agent_id, tool, allowed, updated_at) VALUES ($1,$2,true,$3)`,
                      [botAgentId, tool, now],
                    )
                  }
                })
                await this.hub.auth.issueProjectBotToken(principal, {
                  agentId: botAgentId,
                  projectId: id,
                  ...(botDeviceId ? { deviceId: botDeviceId } : {}),
                })
                // Persist bot binding & doc_path BEFORE `hub.openSession()` runs so the Bot host's `open` -> `pinBotTools`
                // immediately finds the project in `/api/v1/chief/project-bots` and mounts scoped MCP tools prior to kickoff.
                await this.db.query(
                  `UPDATE projects SET bot_agent_id = $2, bot_device_id = $3, doc_path = $4, updated_at = $5 WHERE id = $1`,
                  [id, botAgentId, botDeviceId, resolvedDocPath, now],
                )
                committedPreOpen = true
                activeBotOpen = { agentId: botAgentId, inflight: new Set() }
                this.activeBotOpens.set(id, activeBotOpen)
              },
            },
          )
          createdNewBot = true
          botAgentId = created.agent.id
          botDeviceId = created.session.deviceId ?? botDeviceId
          botSessionId = created.session.id
        } finally {
          if (activeBotOpen) {
            if (this.activeBotOpens.get(id) === activeBotOpen) {
              this.activeBotOpens.delete(id)
            }
            if (activeBotOpen.inflight.size > 0) {
              await Promise.allSettled([...activeBotOpen.inflight])
            }
          }
        }
      }

      if (createdNewBot && botAgentId && botSessionId) {
        // Ensure the Project Bot's permanent conversation is never attributed as a project child session.
        await this.db.query(
          `UPDATE sessions SET project_id = NULL, project_pin = 'detached' WHERE id = $1`,
          [botSessionId],
        )
        await this.db.query(`UPDATE session_digest_head SET project_id = NULL WHERE session_id = $1`, [botSessionId])

        if (!committedPreOpen) {
          await this.db.tx(async (c) => {
            await c.query(`DELETE FROM agent_tool_policies WHERE agent_id = $1`, [botAgentId])
            for (const tool of PROJECT_BOT_TOOLS) {
              await c.query(
                `INSERT INTO agent_tool_policies(agent_id, tool, allowed, updated_at) VALUES ($1,$2,true,$3)`,
                [botAgentId, tool, now],
              )
            }
          })
          await this.hub.auth.issueProjectBotToken(principal, {
            agentId: botAgentId,
            projectId: id,
            ...(botDeviceId ? { deviceId: botDeviceId } : {}),
          })
        }
      } else if ((body.botName || body.botColor) && botAgentId) {
        const nextBotName = body.botName ? body.botName.slice(0, 80) : undefined
        let syncedViaRegistry = false
        if (this.hub.botRegistry) {
          const existingReg = await this.hub.botRegistry.getBot(botAgentId).catch(() => undefined)
          if (existingReg && existingReg.status !== 'deleted') {
            await this.hub.botRegistry.updateBot(botAgentId, {
              ...(nextBotName ? { name: nextBotName } : {}),
              ...(body.botColor ? { color: body.botColor } : {}),
            })
            syncedViaRegistry = true
          }
        }
        if (!syncedViaRegistry) {
          if (nextBotName && botSessionId) {
            await this.hub.store.patchTitle(botSessionId, nextBotName).catch(() => undefined)
          }
          if (nextBotName) {
            const devRows = (await this.db.query<{ id: string; node_hello: NodeHello | null }>(
              `SELECT id, node_hello FROM devices WHERE revoked_at IS NULL AND node_hello IS NOT NULL`,
            )).rows
            for (const dRow of devRows) {
              const hello = dRow.node_hello
              if (!hello?.agents?.some((a) => a.id === botAgentId)) continue
              const nextAgents = hello.agents.map((a) => (a.id === botAgentId ? { ...a, name: nextBotName } : a))
              await this.hub.saveNodeHello(dRow.id, { ...hello, agents: nextAgents, revision: Math.max(hello.revision + 1, 1) }, { force: true }).catch(() => undefined)
            }
            if (this.hub.botOrg) {
              await this.hub.botOrg.ensureBot({
                id: botAgentId,
                name: nextBotName,
                kind: 'project-bot',
                role: '项目管家',
                projectSlug: cur.slug,
                projectName: cur.name,
              }).catch(() => undefined)
            }
            this.hub.fanout.publishGlobal({ type: 'bot_registry_updated', botId: botAgentId, at: now })
          }
        }
      }

      const sets: string[] = [
        'bot_agent_id = $2',
        'bot_device_id = $3',
        'bot_session_id = $4',
        'doc_path = $5',
        'updated_at = $6',
      ]
      const vals: unknown[] = [id, botAgentId, botDeviceId, botSessionId, resolvedDocPath, now]
      const putOpt = (col: string, val: unknown) => {
        vals.push(val)
        sets.push(`${col} = $${String(vals.length)}`)
      }
      if (body.defaultAgentId !== undefined) putOpt('default_agent_id', body.defaultAgentId)
      if (body.defaultPermission !== undefined) putOpt('default_permission', body.defaultPermission)
      if (body.defaultModeId !== undefined) putOpt('default_mode_id', body.defaultModeId)
      if (body.defaultModel !== undefined) putOpt('default_model', body.defaultModel)
      if (body.defaultEffort !== undefined) putOpt('default_effort', body.defaultEffort)
      if (body.autonomyMode !== undefined) putOpt('autonomy_mode', body.autonomyMode)
      const bodyCodeWritePolicy = normalizeCodeWritePolicy(body.codeWritePolicy ?? (body as Record<string, unknown>)['code_write_policy'])
      if (bodyCodeWritePolicy !== undefined) putOpt('code_write_policy', bodyCodeWritePolicy)
      if (body.routingHint !== undefined) putOpt('routing_hint', body.routingHint)

      await this.db.query(`UPDATE projects SET ${sets.join(', ')} WHERE id = $1`, vals)
    } catch (err) {
      if (createdNewBot && botAgentId) {
        await this.disableBotInternal({
          ...cur,
          bot_agent_id: botAgentId,
          bot_device_id: botDeviceId,
          bot_session_id: botSessionId,
        }).catch(() => undefined)
        if (committedPreOpen) {
          await this.db.query(
            `UPDATE projects SET bot_agent_id = NULL, bot_device_id = NULL, bot_session_id = NULL, doc_path = $2, updated_at = $3 WHERE id = $1`,
            [id, cur.doc_path, this.now()],
          ).catch(() => undefined)
        }
      }
      throw err
    }

    const row = await this.requireRow(id)
    if (opts.syncConfigDoc !== false && row.status !== 'archived') {
      await this.syncConfigDocFromProject(row, oldConfigPath).catch((err) => {
        this.log.warn({ projectId: id, err: (err as Error).message }, 'project config doc sync on configureBot failed')
      })
    }
    const stats = (await this.statsForProjects([id])).get(id)
    if (opts.emitEvent !== false) {
      this.hub.fanout.publishGlobal({ type: 'project_updated', projectId: id, at: now })
    }
    await this.hub.auth.audit(principal, 'project.bot_enable', 'project', id, {
      botAgentId,
      docMode: effectiveMode,
      docPath: resolvedDocPath,
    })
    return { project: this.toView(row, stats) }
  }

  async collectSessions(
    id: string,
    input?: { sessionId?: string | undefined; action?: 'attach' | 'detach' | undefined },
    principal?: Principal,
    opts: { emitEvent?: boolean | undefined } = {},
  ): Promise<{ collected: number; sessionIds: string[] }> {
    if (input?.sessionId) {
      return this.collectSessionsInternal(id, input, principal, opts)
    }
    return this.lanes.run(id, () => this.collectSessionsInternal(id, input, principal, opts))
  }

  private async collectSessionsInternal(
    id: string,
    input?: { sessionId?: string | undefined; action?: 'attach' | 'detach' | undefined },
    principal?: Principal,
    opts: { emitEvent?: boolean | undefined } = {},
  ): Promise<{ collected: number; sessionIds: string[] }> {
    const proj = await this.requireRow(id)
    if (proj.status === 'archived') {
      throw new ProtocolError('E_CONFLICT', 'cannot collect sessions into an archived project', { reason: 'project_archived', projectId: id })
    }
    if (input?.sessionId) {
      const action = input.action ?? 'attach'
      await this.setSessionProject(
        input.sessionId,
        {
          projectId: action === 'detach' ? null : id,
          pin: action === 'detach' ? 'detached' : 'manual',
        },
        principal,
      )
      return {
        collected: action === 'attach' ? 1 : 0,
        sessionIds: action === 'attach' ? [input.sessionId] : [],
      }
    }

    const changedIds = await this.db.tx(async (c) => {
      // Lock projects FOR SHARE before locking sessions FOR UPDATE to maintain strict `projects -> sessions` lock order.
      const projectsOnDevice = (
        await c.query<{ id: string; status: string; root_path: string; legacy_root_paths: unknown }>(
          `SELECT id, status, root_path, legacy_root_paths FROM projects WHERE device_id = $1 AND status <> 'archived' ORDER BY id FOR SHARE`,
          [proj.device_id],
        )
      ).rows
      const targetProj = projectsOnDevice.find((p) => p.id === id)
      if (!targetProj) {
        const current = (await c.query<{ status: string }>(`SELECT status FROM projects WHERE id = $1`, [id])).rows[0]
        if (!current) throw new ProtocolError('E_NOT_FOUND', 'project not found', { reason: 'project_not_found', projectId: id })
        throw new ProtocolError('E_CONFLICT', 'cannot collect sessions into an archived project', { reason: 'project_archived', projectId: id })
      }
      const devRow = (
        await c.query<{ node_hello: NodeHello | null }>(`SELECT node_hello FROM devices WHERE id=$1`, [proj.device_id])
      ).rows[0]
      const botAgentSet = new Set<string>([
        'chief',
        'ag_monitor',
        'ag_reporter',
        this.cfg.AA_MONITOR_AGENT_ID,
        this.cfg.AA_REPORTER_AGENT_ID,
      ])
      for (const a of devRow?.node_hello?.agents ?? []) {
        if (a.kind === 'super' || a.kind === 'server-bot') botAgentSet.add(a.id)
      }
      const projBots = (
        await c.query<{ bot_agent_id: string }>(`SELECT bot_agent_id FROM projects WHERE bot_agent_id IS NOT NULL`)
      ).rows
      for (const b of projBots) botAgentSet.add(b.bot_agent_id)

      const candidates = (
        await c.query<{ id: string; agent_id: string; bot_id: string | null; cwd: string | null; git_common_dir: string | null; project_id: string | null }>(
          `SELECT id, agent_id, bot_id, cwd, git_common_dir, project_id
             FROM sessions
            WHERE device_id = $1
              AND kind = 'normal'
              AND worker = false
              AND state <> 'archived'
              AND no_project = false
              AND project_pin = 'auto'
            ORDER BY id
            FOR UPDATE`,
          [proj.device_id],
        )
      ).rows

      const ids: string[] = []
      for (const s of candidates) {
        if (s.bot_id || botAgentSet.has(s.agent_id)) continue
        if (!s.cwd) continue
        const best = pickDeepestProject(projectsOnDevice, s.cwd, s.git_common_dir ? [s.git_common_dir] : undefined)
        if (best?.id === id && s.project_id !== id) {
          await c.query(`UPDATE sessions SET project_id = $2 WHERE id = $1`, [s.id, id])
          await c.query(`UPDATE session_digest_head SET project_id = $2 WHERE session_id = $1`, [s.id, id])
          ids.push(s.id)
        }
      }
      return ids
    })

    for (const sid of changedIds) {
      const meta = await this.hub.store.getMeta(sid)
      if (meta) this.hub.fanout.publish(sid, { type: 'meta', session: meta })
    }
    if (changedIds.length > 0 && opts.emitEvent !== false) {
      this.hub.fanout.publishGlobal({ type: 'project_updated', projectId: id, at: this.now() })
    }
    if (principal) {
      await this.hub.auth.audit(principal, 'project.collect', 'project', id, { collected: changedIds.length })
    }
    return { collected: changedIds.length, sessionIds: changedIds }
  }

  async setSessionProject(
    sessionId: string,
    input: PatchSessionProjectInput,
    principal?: Principal,
  ): Promise<{ session: SessionMeta }> {
    if (input.projectId !== null) {
      return this.lanes.run(input.projectId, () => this.setSessionProjectInternal(sessionId, input, principal))
    }
    return this.setSessionProjectInternal(sessionId, input, principal)
  }

  private async setSessionProjectInternal(
    sessionId: string,
    input: PatchSessionProjectInput,
    principal?: Principal,
  ): Promise<{ session: SessionMeta }> {
    const out = await this.db.tx(async (c) => {
      // Maintain strict `projects -> sessions` lock order to prevent AB-BA deadlocks with archiveInternal.
      let lockedProj: { id: string; status: string; device_id: string } | undefined
      let lockedDeviceProjects: Array<{ id: string; root_path: string; legacy_root_paths?: unknown }> | undefined
      if (input.projectId !== null) {
        lockedProj = (
          await c.query<{ id: string; status: string; device_id: string }>(
            `SELECT id, status, device_id FROM projects WHERE id = $1 FOR SHARE`,
            [input.projectId],
          )
        ).rows[0]
        if (!lockedProj) throw new ProtocolError('E_NOT_FOUND', 'project not found', { reason: 'project_not_found', projectId: input.projectId })
        if (lockedProj.status === 'archived') {
          throw new ProtocolError('E_CONFLICT', 'cannot attach session to an archived project', { reason: 'project_archived', projectId: input.projectId })
        }
      } else if (input.pin === 'auto') {
        const preSession = (
          await c.query<{ device_id: string | null }>(`SELECT device_id FROM sessions WHERE id = $1`, [sessionId])
        ).rows[0]
        if (preSession?.device_id) {
          lockedDeviceProjects = (
            await c.query<{ id: string; root_path: string; legacy_root_paths: unknown }>(
              `SELECT id, root_path, legacy_root_paths FROM projects WHERE device_id = $1 AND status <> 'archived' ORDER BY id FOR SHARE`,
              [preSession.device_id],
            )
          ).rows
        }
      }

      const cur = (
        await c.query<SessionRow>(
          `SELECT id, agent_id, device_id, title, title_source, model, effort, cwd, git_common_dir, engine_ref, state, started_by, writes, task_id,
                  queued_count, privacy, kind, parent_session_id, no_project, permission_mode, worker, turn_count, turn_active,
                  last_seq, reset_seq, last_source, pending_requests, queue, queue_revision, created_at, last_at, last_read_at, last_unread_at,
                  last_turn_reason, last_preview, plan_mode, mode_id, available_modes, commands, project_id, project_pin
             FROM sessions WHERE id = $1 FOR UPDATE`,
          [sessionId],
        )
      ).rows[0]
      if (!cur) throw new ProtocolError('E_SESSION_NOT_FOUND', 'session not found', { sessionId })
      if (cur.worker === true || cur.kind !== 'normal') {
        throw new ProtocolError('E_FORBIDDEN', 'worker or ask-fork sessions cannot belong to a project')
      }
      const reservedBotIds = new Set<string>([
        'chief',
        'ag_monitor',
        'ag_reporter',
        this.cfg.AA_MONITOR_AGENT_ID,
        this.cfg.AA_REPORTER_AGENT_ID,
      ])
      if (reservedBotIds.has(cur.agent_id)) {
        throw new ProtocolError('E_FORBIDDEN', 'bot sessions cannot be attached to a project')
      }
      const projBotRow = (
        await c.query<{ id: string }>(
          `SELECT id FROM projects WHERE bot_agent_id = $1 AND status <> 'archived' LIMIT 1`,
          [cur.agent_id],
        )
      ).rows[0]
      if (projBotRow) {
        throw new ProtocolError('E_FORBIDDEN', 'project bot sessions cannot be attached to a project')
      }
      if (cur.device_id) {
        const devRow = (
          await c.query<{ node_hello: NodeHello | null }>(`SELECT node_hello FROM devices WHERE id=$1`, [cur.device_id])
        ).rows[0]
        const decl = devRow?.node_hello?.agents?.find((a) => a.id === cur.agent_id)
        if (decl && (decl.kind === 'super' || decl.kind === 'server-bot')) {
          throw new ProtocolError('E_FORBIDDEN', 'bot sessions cannot be attached to a project')
        }
      }

      let nextProjectId: string | null = null
      let nextPin: 'auto' | 'manual' | 'detached' = 'auto'

      if (lockedProj !== undefined) {
        if (cur.device_id !== lockedProj.device_id) {
          throw new ProtocolError('E_FORBIDDEN', 'cannot attach session from a different device to this project', {
            projectId: lockedProj.id,
            projectDeviceId: lockedProj.device_id,
            sessionDeviceId: cur.device_id,
          })
        }
        nextProjectId = lockedProj.id
        nextPin = input.pin === 'auto' ? 'auto' : 'manual'
      } else if (input.pin === 'auto') {
        nextPin = 'auto'
        nextProjectId = cur.device_id
          ? await this.hub.store.resolveAutoProjectInTx(
              c,
              cur.device_id,
              cur.agent_id,
              cur.cwd,
              cur.no_project === true,
              cur.kind,
              false,
              lockedDeviceProjects,
              cur.git_common_dir ?? null,
            )
          : null
      } else {
        nextProjectId = null
        nextPin = 'detached'
      }

      await c.query(`UPDATE sessions SET project_id = $2, project_pin = $3 WHERE id = $1`, [
        sessionId,
        nextProjectId,
        nextPin,
      ])
      await c.query(`UPDATE session_digest_head SET project_id = $2 WHERE session_id = $1`, [sessionId, nextProjectId])

      const updated = (await this.hub.store.getRow(sessionId, c)) as SessionRow
      return { meta: rowToMeta(updated), prevProjectId: cur.project_id ?? null, nextProjectId }
    })

    this.hub.fanout.publish(out.meta.id, { type: 'meta', session: out.meta })
    const now = this.now()
    if (out.prevProjectId && out.prevProjectId !== out.nextProjectId) {
      this.hub.fanout.publishGlobal({ type: 'project_updated', projectId: out.prevProjectId, at: now })
    }
    if (out.nextProjectId && out.nextProjectId !== out.prevProjectId) {
      this.hub.fanout.publishGlobal({ type: 'project_updated', projectId: out.nextProjectId, at: now })
    }
    if (principal) {
      await this.hub.auth.audit(principal, 'session.project_set', 'session', sessionId, {
        projectId: out.meta.projectId ?? null,
        pin: out.meta.projectPin ?? 'auto',
      })
    }
    return { session: out.meta }
  }

  async getBoard(id: string, principal: Principal): Promise<ProjectBoard> {
    if (principal.kind === 'token' && principal.agent === true) {
      if (principal.projectId !== undefined) {
        if (principal.projectId !== id) {
          throw new ProtocolError('E_FORBIDDEN', 'project token cannot access another project board', {
            tokenProjectId: principal.projectId,
            requestedProjectId: id,
          })
        }
      } else if (principal.botKind === 'chief' || principal.botKind === 'monitor') {
        // Chief and Monitor Bot (read-only MCP `project_board`) may inspect project boards.
      } else if (principal.agentId !== undefined || principal.botKind !== undefined) {
        throw new ProtocolError('E_FORBIDDEN', 'sub-bot token cannot access project board directly', {
          ...(principal.agentId !== undefined ? { agentId: principal.agentId } : {}),
          ...(principal.botKind !== undefined ? { botKind: principal.botKind } : {}),
          requestedProjectId: id,
        })
      }
    }

    const row = await this.requireRow(id)
    const stats = (await this.statsForProjects([id])).get(id)
    const view = this.toView(row, stats)

    const tierRow = (
      await this.db.query<{ tier: PermissionTier }>(`SELECT tier FROM device_agent_tier WHERE device_id=$1`, [
        row.device_id,
      ])
    ).rows[0]
    const deviceTier: PermissionTier = tierRow?.tier ?? this.cfg.AA_CHIEF_DEFAULT_TIER
    const effectiveTier = intersectTier(deviceTier, row.autonomy_mode)

    const dev = await this.hub.auth.getDevice(row.device_id)
    const hello = dev?.node_hello as NodeHello | null
    const agents = (hello?.agents ?? [])
      .filter((a) => a.kind !== 'super' && a.kind !== 'server-bot')
      .map((a) => {
        const delivery = deliveryCapabilitiesOf(a.capabilities)
        return {
          id: a.id,
          ...(a.name ? { name: a.name } : {}),
          kind: a.kind,
          ...(a.state ? { state: a.state } : {}),
          steer: delivery.interrupt,
          deliveryModes: delivery.modes,
          askModes: delivery.askModes,
          stopAndSend: delivery.stopAndSend,
        }
      })

    const sessRows = (
      await this.db.query<SessionRow & { brief_summary: string | null; rolling_summary: string | null }>(
        `SELECT s.id, s.agent_id, s.device_id, s.title, s.title_source, s.model, s.effort, s.cwd, s.engine_ref, s.state, s.started_by, s.writes, s.task_id,
                s.queued_count, s.privacy, s.kind, s.parent_session_id, s.no_project, s.permission_mode, s.worker, s.turn_count, s.turn_active,
                s.last_seq, s.reset_seq, s.last_source, s.pending_requests, s.queue, s.queue_revision, s.created_at, s.last_at,
                s.last_turn_reason, s.last_preview, s.plan_mode, s.mode_id, s.available_modes, s.commands, s.project_id, s.project_pin,
                h.brief_summary, h.rolling_summary
           FROM sessions s
           LEFT JOIN session_digest_head h ON h.session_id = s.id
          WHERE s.project_id = $1 AND s.kind = 'normal' AND s.worker = false AND s.state <> 'archived'
          ORDER BY s.last_at DESC, s.id ASC
          LIMIT 200`,
        [id],
      )
    ).rows

    const normalSessIds = sessRows.filter((s) => s.privacy === 'normal').map((s) => s.id)
    const filesBySession = new Map<string, string[]>()
    if (normalSessIds.length > 0) {
      const fRows = (await this.db.query<{ session_id: string; files_touched: { paths?: unknown; readHot?: unknown } | null }>(
        `SELECT session_id, files_touched
           FROM (
             SELECT session_id, files_touched,
                    row_number() OVER (PARTITION BY session_id ORDER BY turn DESC) AS rn
               FROM session_digest_entry
              WHERE session_id = ANY($1::text[])
                AND files_touched IS NOT NULL
           ) sub
          WHERE rn <= 6
          ORDER BY session_id, rn ASC`,
        [normalSessIds],
      )).rows
      for (const r of fRows) {
        const list = filesBySession.get(r.session_id) ?? []
        const addPath = (p: unknown): void => {
          if (typeof p !== 'string') return
          const clean = p.trim()
          if (!clean || list.includes(clean) || list.length >= 5) return
          list.push(clean)
        }
        if (Array.isArray(r.files_touched?.paths)) {
          for (const p of r.files_touched.paths) addPath(p)
        }
        if (Array.isArray(r.files_touched?.readHot)) {
          for (const p of r.files_touched.readHot) addPath(p)
        }
        if (list.length > 0) filesBySession.set(r.session_id, list)
      }
    }

    const sessions = sessRows.map((s) => {
      const summary = s.privacy === 'normal' ? (s.brief_summary ?? s.rolling_summary) : null
      const touched = s.privacy === 'normal' ? (filesBySession.get(s.id) ?? []) : []
      return {
        id: s.id,
        agentId: s.agent_id,
        title: s.privacy === 'normal' ? s.title : '',
        cwd: s.cwd,
        state: s.state,
        writes: s.writes,
        lastAt: Number(s.last_at),
        pendingCount: Array.isArray(s.pending_requests) ? s.pending_requests.length : 0,
        projectPin: s.project_pin ?? 'auto',
        taskId: s.task_id ?? null,
        startedBy: s.started_by,
        permissionMode: s.permission_mode ?? (s.writes ? 'full' : 'read'),
        ...(s.mode_id ? { modeId: s.mode_id } : {}),
        turnCount: Number(s.turn_count ?? 0),
        ...(summary ? { rollingSummary: truncateText(summary, 150) } : {}),
        ...(touched.length > 0 ? { filesTouched: touched } : {}),
      }
    })

    const waitingApprovals: ProjectBoard['waitingApprovals'] = []
    for (const s of sessRows) {
      if (s.state === 'waiting_user' || (Array.isArray(s.pending_requests) && s.pending_requests.length > 0)) {
        const reqIds = Array.isArray(s.pending_requests) && s.pending_requests.length > 0 ? s.pending_requests : ['waiting_user']
        for (const reqId of reqIds) {
          waitingApprovals.push({
            sessionId: s.id,
            requestId: reqId,
            kind: 'approval',
            ...(s.privacy === 'normal' ? { title: s.title } : {}),
            askedAt: Number(s.last_at),
          })
        }
      }
    }

    const confRows = (
      await this.db.query<{ id: string; session_id: string; action: string; reason: string; created_at: number; title: string; privacy: string }>(
        `SELECT c.id, c.session_id, c.action, c.reason, c.created_at, s.title, s.privacy
           FROM session_action_confirmations c
           JOIN sessions s ON s.id = c.session_id
          WHERE s.project_id = $1 AND s.state <> 'archived' AND c.status = 'pending'
          ORDER BY c.created_at DESC`,
        [id],
      )
    ).rows
    for (const c of confRows) {
      waitingApprovals.push({
        sessionId: c.session_id,
        requestId: c.id,
        kind: 'confirmation',
        ...(c.privacy === 'normal' ? { title: c.title, action: c.action, detail: c.reason } : {}),
        askedAt: Number(c.created_at),
      })
    }

    const pendingAccRows = (
      await this.db.query<{
        id: string
        card_kind: string | null
        turn_state: string | null
        title: string | null
        session_id: string | null
        task_id: string | null
        linked_todos: unknown
      }>(
        `SELECT id, card_kind, turn_state, title, session_id, task_id, linked_todos
           FROM acceptances
          WHERE project_id = $1 AND status = 'pending'
          ORDER BY (turn_state IN ('waiting_agent', 'stale_no_reply')) DESC, updated_at DESC, id ASC
          LIMIT 10`,
        [id],
      )
    ).rows
    const pendingAcceptances: NonNullable<ProjectBoard['pendingAcceptances']> = pendingAccRows.map((r) => {
      const todoIds = Array.isArray(r.linked_todos)
        ? r.linked_todos
            .map((t) => (t && typeof t === 'object' ? (t as { todoId?: unknown }).todoId : undefined))
            .filter((tid): tid is string => typeof tid === 'string' && tid.trim() !== '')
        : []
      const cardKind = r.card_kind === 'blocker' ? 'blocker' : 'acceptance'
      const turnState =
        r.turn_state === 'drafting' || r.turn_state === 'waiting_agent' || r.turn_state === 'reworking' || r.turn_state === 'stale_no_reply'
          ? r.turn_state
          : 'needs_user'
      return {
        id: r.id,
        cardKind,
        turnState,
        title: truncateText((r.title ?? r.id).trim(), 80),
        ...(r.session_id ? { sessionId: r.session_id } : {}),
        ...(r.task_id ? { taskId: r.task_id } : {}),
        ...(todoIds.length > 0 ? { todoIds } : {}),
      }
    })

    let docOverview: ProjectBoard['docOverview'] = { path: row.doc_path, exists: false }
    if (row.doc_path) {
      const doc = (
        await this.db.query<{ path: string; revision: number; body: string; agent_access: string }>(
          `SELECT path, revision, body, agent_access FROM documents WHERE path = $1`,
          [row.doc_path],
        )
      ).rows[0]
      if (doc) {
        const isAgent = principal.kind === 'token' && principal.agent === true
        const lp = doc.path.toLowerCase()
        const masked = isAgent && (doc.agent_access === 'none' || lp === 'sealed' || lp.startsWith('sealed/'))
        if (masked) {
          docOverview = { path: row.doc_path, exists: false }
        } else {
          const openTodos = (doc.body.match(/^\s*-\s+\[\s\]\s+/gm) ?? []).length
          const fmMatch = /^summary:\s*(.+)$/m.exec(doc.body)
          const summary = fmMatch?.[1]?.trim() ?? ''
          docOverview = {
            path: doc.path,
            exists: true,
            revision: Number(doc.revision),
            ...(summary ? { summary: summary.slice(0, 300) } : {}),
            openTodos,
          }
        }
      }
    }

    return {
      project: view,
      deviceOnline: this.hub.isOnlineOrReconnecting(row.device_id),
      effectiveTier,
      agents,
      sessions,
      waitingApprovals,
      pendingAcceptances,
      docOverview,
    }
  }
}
