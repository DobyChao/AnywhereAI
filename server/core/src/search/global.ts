/**
 * Global cross-entity search (`GET /api/v1/search/global`) for Cmd+K Command Palette. Own work.
 * Searches across documents, sessions (normal & non-worker, incl. archived), platform tasks,
 * non-sealed Markdown todos & calendar events, and information sources while strictly enforcing
 * `sealed/`, `agent_access='none'`, and `privacy !== 'normal'` isolation invariants.
 */
import { z } from 'zod'
import { extractHtmlTitle, isHtmlDocPath, parseEvents, parseFrontmatter, parseTodos, scanLines } from '@anywhereai/docs'
import { ProtocolError, type SessionState, type TaskState } from '@anywhereai/protocol'
import type { SourceHealthState } from '../sources/types.ts'
import { SourcesService } from '../sources/service.ts'
import type { Hub } from '../hub/hub.ts'
import type { Config } from '../config.ts'
import { findFirstMatchLine, searchDocs, type DegradedReason } from '../docs/query.ts'
import type { EmbeddingClient } from '../docs/embeddings.ts'
import type { Tokenizer } from '../docs/tokenize.ts'
import { scrubText } from '../digest/scrub.ts'
import { resolveMonitorBot } from '../extract/worker.ts'
import { resolveReporterBot } from '../reports/runner.ts'
import { structureVersionKey } from '../extract/structure.ts'
import type { DocQ } from '../docs/types.ts'

export const GLOBAL_SEARCH_TYPES = ['doc', 'session', 'task', 'todo', 'event', 'source', 'project'] as const
export type GlobalSearchType = (typeof GLOBAL_SEARCH_TYPES)[number]

export const GlobalSearchQuery = z.object({
  q: z.string().trim().min(1).max(200),
  types: z.string().max(100).optional(),
  limitPerType: z.coerce.number().int().min(1).max(25).default(8),
  includeArchived: z.enum(['true', 'false']).default('true'),
  includeSealed: z.enum(['true', 'false']).default('false'),
})

export interface GlobalSearchDocHit {
  path: string
  title: string
  type: string
  zone: 'open' | 'personal' | 'system' | 'sealed'
  revision: number
  lang: 'zh' | 'en'
  snippet: string
  line?: number
  score: number
  matchedBy?: ('vector' | 'fts' | 'substring')[]
  updatedAt: number
  sealed?: boolean
}

export interface GlobalSearchSessionHit {
  id: string
  agentId: string
  deviceId: string | null
  title: string
  state: SessionState
  privacy: 'normal' | 'private' | 'sensitive'
  lastAt: number
  lastPreview?: string
  matchField: 'title' | 'preview' | 'digest' | 'cwd' | 'agent'
  snippet?: string
}

export interface GlobalSearchTaskHit {
  id: string
  title: string
  state: TaskState
  agentId: string
  deviceId?: string
  updatedAt: number
  snippet?: string
}

export interface GlobalSearchTodoHit {
  id: string
  text: string
  done: boolean
  due?: string
  priority?: 'high' | 'medium' | 'low'
  project?: string
  docPath: string
  line: number
}

export interface GlobalSearchEventHit {
  id: string
  title: string
  start: string
  end: string
  allDay?: boolean
  status: 'pending' | 'confirmed' | 'cancelled'
  docPath: string
  line: number
}

export interface GlobalSearchSourceHit {
  id: string
  name: string
  kind: string
  provider: string
  state: SourceHealthState
}

export interface GlobalSearchProjectHit {
  id: string
  name: string
  slug: string
  description: string
  status: 'active' | 'paused' | 'archived'
  deviceId: string
  deviceName?: string
  rootPath: string
  docPath: string | null
  hasBot: boolean
  botAgentId: string | null
  statusSummary: string
  updatedAt: number
}

export interface GlobalSearchResponse {
  query: string
  docsMode: 'hybrid' | 'fts' | 'substring'
  docsDegradedReason?: DegradedReason
  partialErrors?: GlobalSearchType[]
  docs: GlobalSearchDocHit[]
  sessions: GlobalSearchSessionHit[]
  tasks: GlobalSearchTaskHit[]
  todos: GlobalSearchTodoHit[]
  events: GlobalSearchEventHit[]
  sources: GlobalSearchSourceHit[]
  projects: GlobalSearchProjectHit[]
}

export interface GlobalSearchDeps {
  hub: Hub
  cfg: Config
  tokenize?: Tokenizer | undefined
  pgvectorEnabled?: boolean | undefined
  embedder?: EmbeddingClient | undefined
}

const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u
/** `simple`-config prefix tsquery (`a:* & b:*`) for a search box query; undefined when FTS can't represent it. */
function digestPrefixQuery(q: string, tokenize: Tokenizer | undefined): string | undefined {
  const hasCjk = CJK_RE.test(q)
  if (hasCjk && tokenize === undefined) return undefined
  const text = hasCjk && tokenize !== undefined ? tokenize(q) : q
  const words = [...new Set((text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []).filter((w) => w.length > 0))].slice(0, 8)
  if (words.length === 0) return undefined
  return words.map((w) => `${w}:*`).join(' & ')
}

const likeEscape = (s: string): string => s.replace(/[\\%_]/g, (m) => '\\' + m)

/**
 * Parsed todo / event items of every candidate document, cached per library version. Cmd+K searches on each
 * keystroke; previously every keystroke ran `body ILIKE '%q%'` over the whole library and re-parsed up to 100 bodies.
 * Now a keystroke costs one index-only version query plus an in-memory filter; bodies are re-read and re-parsed only
 * for documents whose revision changed. Results are identical (the item-level substring match was always the final
 * filter), minus the old 100/60-document cap on body matches.
 */
type ParsedDoc<T> = { path: string; revision: number; items: T[] }
interface ItemCache<T> { key: string; docs: Promise<ParsedDoc<T>[]>; byPath: Map<string, ParsedDoc<T>> }
const itemCaches = new WeakMap<object, Map<string, ItemCache<unknown>>>()
async function cachedDocItems<T>(db: DocQ, kind: string, candidateSql: string, parse: (path: string, body: string) => T[]): Promise<ParsedDoc<T>[]> {
  const key = await structureVersionKey(db)
  let byKind = itemCaches.get(db)
  if (byKind === undefined) { byKind = new Map(); itemCaches.set(db, byKind) }
  const prev = byKind.get(kind) as ItemCache<T> | undefined
  if (prev !== undefined && prev.key === key) return prev.docs
  const byPath = prev?.byPath ?? new Map<string, ParsedDoc<T>>()
  const docs = (async () => {
    const heads = (await db.query<{ path: string; revision: number }>(
      `SELECT path, revision FROM documents
        WHERE LOWER(path) NOT LIKE 'sealed/%' AND LOWER(path) <> 'sealed' AND agent_access <> 'none' AND (${candidateSql})
        ORDER BY updated_at DESC, path COLLATE "C"`)).rows
    const stale = heads.filter((h) => byPath.get(h.path)?.revision !== Number(h.revision)).map((h) => h.path)
    if (stale.length > 0) {
      const bodies = (await db.query<{ path: string; revision: number; body: string }>(
        `SELECT path, revision, body FROM documents WHERE path = ANY($1::text[])`, [stale])).rows
      for (const b of bodies) byPath.set(b.path, { path: b.path, revision: Number(b.revision), items: parse(b.path, b.body) })
    }
    const live = new Set(heads.map((h) => h.path))
    for (const p of [...byPath.keys()]) if (!live.has(p)) byPath.delete(p)
    return heads.map((h) => byPath.get(h.path)).filter((d): d is ParsedDoc<T> => d !== undefined)
  })()
  byKind.set(kind, { key, docs, byPath } as ItemCache<unknown>)
  docs.catch(() => { if (byKind.get(kind)?.docs === docs) byKind.delete(kind) })
  return docs
}

function parseRequestedTypes(raw: string | undefined): Set<GlobalSearchType> {
  if (raw === undefined || raw.trim() === '') return new Set(GLOBAL_SEARCH_TYPES)
  const valid = new Set<string>(GLOBAL_SEARCH_TYPES)
  const out = new Set<GlobalSearchType>()
  for (const part of raw.split(',')) {
    const t = part.trim()
    if (!t) continue
    if (!valid.has(t)) {
      throw new ProtocolError('E_VALIDATION', `unknown search type: ${t}`)
    }
    out.add(t as GlobalSearchType)
  }
  return out.size > 0 ? out : new Set(GLOBAL_SEARCH_TYPES)
}

function frontmatterFieldsOf(body: string): Record<string, string> {
  const fm = parseFrontmatter(body)
  return fm && !('unclosed' in fm) ? fm.fields : {}
}

function docTitleOf(path: string, body: string): string {
  if (isHtmlDocPath(path)) {
    return extractHtmlTitle(body, path)
  }
  for (const l of scanLines(body)) {
    if (l.inFront || l.inFence) continue
    const h1 = /^#\s+(.+?)\s*$/.exec(l.raw)?.[1]?.trim()
    if (h1) return h1
  }
  const fmTitle = frontmatterFieldsOf(body).title?.trim()
  if (fmTitle) return fmTitle.replace(/^["']|["']$/g, '')
  return path.split('/').pop() ?? path
}

function docTypeOf(path: string, body: string): string {
  if (isHtmlDocPath(path)) return 'html'
  const t = frontmatterFieldsOf(body).type?.trim()
  return t && /^[\w-]+$/.test(t) ? t : 'note'
}

const isSealedPath = (p: string): boolean => /^sealed(\/|$)/i.test(p)

function docZoneOf(path: string, body: string): 'open' | 'personal' | 'system' | 'sealed' {
  if (isSealedPath(path)) return 'sealed'
  if (path === 'system' || path.startsWith('system/') || path === 'AGENTS.md') return 'system'
  const fmZone = frontmatterFieldsOf(body).zone?.trim()
  if (fmZone === 'sealed' || fmZone === 'personal' || fmZone === 'system' || fmZone === 'open') return fmZone
  return 'open'
}

function extractSnippet(text: string, needle: string, max = 140): string {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (!clean) return ''
  const idx = clean.toLowerCase().indexOf(needle.toLowerCase())
  if (idx < 0) return clean.slice(0, max)
  const start = Math.max(0, idx - 36)
  const end = Math.min(clean.length, idx + needle.length + 84)
  return (start > 0 ? '…' : '') + clean.slice(start, end) + (end < clean.length ? '…' : '')
}

export async function runGlobalSearch(
  deps: GlobalSearchDeps,
  rawQuery: z.infer<typeof GlobalSearchQuery>,
): Promise<GlobalSearchResponse> {
  const q = rawQuery.q
  const ql = q.toLowerCase()
  const pat = '%' + likeEscape(q) + '%'
  const limit = rawQuery.limitPerType
  const includeArchived = rawQuery.includeArchived === 'true'
  const includeSealed = rawQuery.includeSealed === 'true'
  const types = parseRequestedTypes(rawQuery.types)

  const searchDocsBucket = async (): Promise<{
    docsMode: GlobalSearchResponse['docsMode']
    docsDegradedReason: DegradedReason | undefined
    docs: GlobalSearchDocHit[]
  }> => {
    if (!types.has('doc')) return { docsMode: 'fts', docsDegradedReason: undefined, docs: [] }
    const res = await searchDocs(deps.hub.db, q, {
      limit,
      tokenize: deps.tokenize,
      pgvectorEnabled: deps.pgvectorEnabled,
      embedder: deps.embedder,
      excludeSealed: !includeSealed,
    })
    const hitPaths = res.hits.map((h) => h.path)
    const metaMap = new Map<string, { body: string; updated_at: string | number; agent_access: string }>()
    if (hitPaths.length > 0) {
      const metaRows = (
        await deps.hub.db.query<{ path: string; body: string; updated_at: string | number; agent_access: string }>(
          `SELECT path, body, updated_at, agent_access FROM documents WHERE path = ANY($1::text[])`,
          [hitPaths],
        )
      ).rows
      for (const r of metaRows) metaMap.set(r.path, r)
    }
    const docs = res.hits.map((h) => {
      const meta = metaMap.get(h.path)
      const body = meta?.body ?? ''
      const zone = docZoneOf(h.path, body)
      const isSealed = zone === 'sealed' || isSealedPath(h.path) || meta?.agent_access === 'none'
      const line = isSealed || isHtmlDocPath(h.path) ? undefined : (h.line ?? findFirstMatchLine(body, q))
      return {
        path: h.path,
        title: docTitleOf(h.path, body),
        type: docTypeOf(h.path, body),
        zone,
        revision: h.revision,
        lang: h.lang,
        snippet: isSealed ? '' : h.snippet,
        ...(line !== undefined ? { line } : {}),
        score: h.score ?? h.rank,
        ...(h.matchedBy ? { matchedBy: h.matchedBy } : {}),
        updatedAt: meta ? Number(meta.updated_at) : 0,
        ...(isSealed ? { sealed: true } : {}),
      }
    })
    return { docsMode: res.mode, docsDegradedReason: res.degradedReason, docs }
  }

  const searchSessionsBucket = async (): Promise<GlobalSearchSessionHit[]> => {
    if (!types.has('session')) return []
    const [mon, rep] = await Promise.all([
      resolveMonitorBot(deps.hub.db, deps.hub, deps.cfg).catch(() => null),
      resolveReporterBot(deps.hub.db, deps.hub, deps.cfg).catch(() => null),
    ])
    const excludedAgents = [...new Set([
      deps.cfg.AA_MONITOR_AGENT_ID,
      deps.cfg.AA_REPORTER_AGENT_ID,
      ...(mon ? [mon.botId ?? mon.agentId] : []),
      ...(rep ? [rep.botId ?? rep.agentId] : []),
    ].filter(Boolean))]

    const archivedSql = includeArchived ? '' : `AND s.state <> 'archived'`
    const agentSql = excludedAgents.length > 0 ? `AND NOT (s.agent_id = ANY($3::text[]))` : ''
    const args: unknown[] = excludedAgents.length > 0 ? [pat, q, excludedAgents, limit] : [pat, q, limit]
    const limitParam = `$${String(args.length)}`
    // Full digest replies (up to 16k chars per turn, every turn of every session) are matched through the existing
    // `fts` GIN index with prefix terms instead of `reply_text ILIKE '%q%'`, which scanned every reply on each keystroke.
    // Short summaries keep substring matching. CJK without a tokenizer keeps the ILIKE path.
    const replyTsq = digestPrefixQuery(q, deps.tokenize)
    let replyMatch = (a: string): string => `COALESCE(${a}.reply_text, '') ILIKE $1 ESCAPE '\\'`
    if (replyTsq !== undefined) {
      args.push(replyTsq)
      const tsqParam = `$${String(args.length)}`
      replyMatch = (a: string): string => `${a}.fts @@ to_tsquery('simple', ${tsqParam})`
    }

    const rows = (
      await deps.hub.db.query<{
        id: string
        agent_id: string
        device_id: string | null
        title: string
        state: SessionState
        privacy: 'normal' | 'private' | 'sensitive'
        last_at: string | number
        last_preview: string | null
        cwd: string | null
        digest_snippet: string | null
      }>(
        `SELECT s.id, s.agent_id, s.device_id, s.title, s.state, s.privacy, s.last_at,
                CASE WHEN s.privacy = 'normal' THEN s.last_preview ELSE NULL END AS last_preview,
                CASE WHEN s.privacy = 'normal' THEN s.cwd ELSE NULL END AS cwd,
                CASE WHEN s.privacy = 'normal' THEN (
                  SELECT COALESCE(NULLIF(e.reply_summary, ''), NULLIF(e.query_summary, ''), NULLIF(e.reply_text, ''))
                    FROM session_digest_entry e
                   WHERE e.session_id = s.id
                     AND (
                       COALESCE(e.query_summary, '') ILIKE $1 ESCAPE '\\'
                       OR COALESCE(e.reply_summary, '') ILIKE $1 ESCAPE '\\'
                       OR ${replyMatch('e')}
                     )
                   ORDER BY e.turn DESC
                   LIMIT 1
                ) ELSE NULL END AS digest_snippet
           FROM sessions s
          WHERE s.kind = 'normal'
            AND s.worker = false
            ${archivedSql}
            ${agentSql}
            AND (
              (s.privacy = 'normal' AND (
                s.title ILIKE $1 ESCAPE '\\'
                OR s.agent_id ILIKE $1 ESCAPE '\\'
                OR s.id = $2
                OR COALESCE(s.last_preview, '') ILIKE $1 ESCAPE '\\'
                OR COALESCE(s.cwd, '') ILIKE $1 ESCAPE '\\'
                OR EXISTS (
                  SELECT 1 FROM session_digest_entry e2
                   WHERE e2.session_id = s.id
                     AND (
                       COALESCE(e2.query_summary, '') ILIKE $1 ESCAPE '\\'
                       OR COALESCE(e2.reply_summary, '') ILIKE $1 ESCAPE '\\'
                       OR ${replyMatch('e2')}
                     )
                )
              ))
              OR
              (s.privacy <> 'normal' AND (
                s.title ILIKE $1 ESCAPE '\\'
                OR s.agent_id ILIKE $1 ESCAPE '\\'
                OR s.id = $2
              ))
            )
          ORDER BY s.last_at DESC, s.id ASC
          LIMIT ${limitParam}`,
        args,
      )
    ).rows

    return rows.map((r) => {
      if (r.privacy !== 'normal') {
        const matchField: GlobalSearchSessionHit['matchField'] =
          !r.title.toLowerCase().includes(ql) && r.agent_id.toLowerCase().includes(ql) ? 'agent' : 'title'
        return {
          id: r.id,
          agentId: r.agent_id,
          deviceId: r.device_id,
          title: r.title,
          state: r.state,
          privacy: r.privacy,
          lastAt: Number(r.last_at),
          matchField,
        }
      }
      const preview = r.last_preview ? scrubText(r.last_preview).text : undefined
      let matchField: GlobalSearchSessionHit['matchField'] = 'title'
      let rawSnippet: string | undefined
      if (r.title.toLowerCase().includes(ql) || r.id === q) {
        matchField = 'title'
        rawSnippet = preview
      } else if (preview && preview.toLowerCase().includes(ql)) {
        matchField = 'preview'
        rawSnippet = extractSnippet(preview, q)
      } else if (r.digest_snippet) {
        matchField = 'digest'
        rawSnippet = extractSnippet(scrubText(r.digest_snippet).text, q)
      } else if (r.cwd && r.cwd.toLowerCase().includes(ql)) {
        matchField = 'cwd'
        rawSnippet = r.cwd
      } else if (r.agent_id.toLowerCase().includes(ql)) {
        matchField = 'agent'
        rawSnippet = preview
      }
      return {
        id: r.id,
        agentId: r.agent_id,
        deviceId: r.device_id,
        title: r.title,
        state: r.state,
        privacy: r.privacy,
        lastAt: Number(r.last_at),
        ...(preview ? { lastPreview: preview } : {}),
        matchField,
        ...(rawSnippet ? { snippet: rawSnippet } : {}),
      }
    })
  }

  const searchTasksBucket = async (): Promise<GlobalSearchTaskHit[]> => {
    if (!types.has('task')) return []
    const taskRows = (
      await deps.hub.db.query<{
        id: string
        title: string
        goal: string
        state: TaskState
        agent_id: string | null
        device_id: string | null
        result: string | null
        updated_at: string | number
      }>(
        `SELECT id, title, goal, state, agent_id, device_id, result, updated_at
           FROM tasks
          WHERE title ILIKE $1 ESCAPE '\\'
             OR goal ILIKE $1 ESCAPE '\\'
             OR COALESCE(result, '') ILIKE $1 ESCAPE '\\'
          ORDER BY updated_at DESC, id ASC
          LIMIT $2`,
        [pat, limit],
      )
    ).rows

    return taskRows.map((t) => {
      const sourceText =
        t.result && t.result.toLowerCase().includes(ql)
          ? t.result
          : t.goal && t.goal.toLowerCase().includes(ql)
            ? t.goal
            : (t.result || t.goal || '')
      const scrubbed = sourceText ? extractSnippet(scrubText(sourceText).text, q) : ''
      return {
        id: t.id,
        title: t.title,
        state: t.state,
        agentId: t.agent_id ?? 'chief',
        ...(t.device_id ? { deviceId: t.device_id } : {}),
        updatedAt: Number(t.updated_at),
        ...(scrubbed ? { snippet: scrubbed } : {}),
      }
    })
  }

  const searchTodosBucket = async (): Promise<GlobalSearchTodoHit[]> => {
    if (!types.has('todo')) return []
    const todos: GlobalSearchTodoHit[] = []
    // Always exclude sealed/ and agent_access='none' documents regardless of includeSealed
    const todoDocs = await cachedDocItems(deps.hub.db, 'todo',
      `body LIKE '%[ ]%' OR body LIKE '%[x]%' OR body LIKE '%[X]%'`,
      (path, body) => {
        const defaultProject = path.startsWith('projects/') ? path.split('/')[1] : undefined
        return parseTodos(path, body, defaultProject ? { defaultProject } : {})
      })
    for (const doc of todoDocs) {
      for (const item of doc.items) {
        const match =
          item.text.toLowerCase().includes(ql) ||
          (item.project?.toLowerCase().includes(ql) ?? false) ||
          (item.due?.toLowerCase().includes(ql) ?? false) ||
          doc.path.toLowerCase().includes(ql)
        if (!match) continue
        todos.push({
          id: item.id,
          text: item.text,
          done: item.done,
          ...(item.due ? { due: item.due } : {}),
          ...(item.priority ? { priority: item.priority } : {}),
          ...(item.project ? { project: item.project } : {}),
          docPath: doc.path,
          line: item.doc?.line ?? 1,
        })
        if (todos.length >= limit) break
      }
      if (todos.length >= limit) break
    }
    return todos
  }

  const searchEventsBucket = async (): Promise<GlobalSearchEventHit[]> => {
    if (!types.has('event')) return []
    const events: GlobalSearchEventHit[] = []
    // Always exclude sealed/ and agent_access='none' documents regardless of includeSealed
    const eventDocs = await cachedDocItems(deps.hub.db, 'event',
      `path LIKE 'calendar/%' OR body LIKE '%<!-- event:%'`,
      (path, body) => parseEvents(path, body))
    for (const doc of eventDocs) {
      for (const ev of doc.items) {
        const match =
          ev.title.toLowerCase().includes(ql) ||
          (ev.location?.toLowerCase().includes(ql) ?? false) ||
          (ev.project?.toLowerCase().includes(ql) ?? false) ||
          (ev.people?.some((p) => p.toLowerCase().includes(ql)) ?? false) ||
          ev.start.toLowerCase().includes(ql) ||
          doc.path.toLowerCase().includes(ql)
        if (!match) continue
        events.push({
          id: ev.id,
          title: ev.title,
          start: ev.start,
          end: ev.end,
          ...(ev.allDay ? { allDay: true } : {}),
          status: ev.status,
          docPath: doc.path,
          line: ev.doc?.line ?? 1,
        })
        if (events.length >= limit) break
      }
      if (events.length >= limit) break
    }
    return events
  }

  const searchSourcesBucket = async (): Promise<GlobalSearchSourceHit[]> => {
    if (!types.has('source')) return []
    const srcSvc = deps.hub.sources?.service ?? new SourcesService(deps.hub.db)
    const allSources = await srcSvc.list()
    return allSources
      .filter((s) =>
        s.name.toLowerCase().includes(ql) ||
        s.kind.toLowerCase().includes(ql) ||
        s.provider.toLowerCase().includes(ql) ||
        s.id.toLowerCase().includes(ql),
      )
      .slice(0, limit)
      .map((s) => ({
        id: s.id,
        name: s.name,
        kind: s.kind,
        provider: s.provider,
        state: s.state,
      }))
  }

  const searchProjectsBucket = async (): Promise<GlobalSearchProjectHit[]> => {
    if (!types.has('project')) return []
    const archivedSql = includeArchived ? '' : `AND p.status <> 'archived'`
    const projRows = (
      await deps.hub.db.query<{
        id: string
        name: string
        slug: string
        description: string
        status: 'active' | 'paused' | 'archived'
        device_id: string
        device_name: string | null
        root_path: string
        doc_path: string | null
        bot_agent_id: string | null
        status_summary: string
        updated_at: string | number
      }>(
        `SELECT p.id, p.name, p.slug, p.description, p.status, p.device_id, d.name AS device_name,
                p.root_path, p.doc_path, p.bot_agent_id, p.status_summary, p.updated_at
           FROM projects p
           LEFT JOIN devices d ON d.id = p.device_id
          WHERE 1=1
            ${archivedSql}
            AND (
              p.name ILIKE $1 ESCAPE '\\'
              OR p.slug ILIKE $1 ESCAPE '\\'
              OR p.description ILIKE $1 ESCAPE '\\'
              OR p.root_path ILIKE $1 ESCAPE '\\'
              OR COALESCE(p.doc_path, '') ILIKE $1 ESCAPE '\\'
              OR p.status_summary ILIKE $1 ESCAPE '\\'
              OR p.id = $2
            )
          ORDER BY CASE p.status WHEN 'active' THEN 0 WHEN 'paused' THEN 1 ELSE 2 END, p.updated_at DESC, p.id ASC
          LIMIT $3`,
        [pat, q, limit],
      )
    ).rows
    return projRows.map((r) => ({
      id: r.id,
      name: r.name,
      slug: r.slug,
      description: r.description,
      status: r.status,
      deviceId: r.device_id,
      ...(r.device_name ? { deviceName: r.device_name } : {}),
      rootPath: r.root_path,
      docPath: r.doc_path,
      hasBot: r.bot_agent_id !== null,
      botAgentId: r.bot_agent_id,
      statusSummary: r.status_summary,
      updatedAt: Number(r.updated_at),
    }))
  }

  const partialErrors: GlobalSearchType[] = []
  let firstError: unknown
  const runBucket = async <T>(type: GlobalSearchType, fn: () => Promise<T>, fallback: T): Promise<T> => {
    if (!types.has(type)) return fallback
    try {
      return await fn()
    } catch (err) {
      partialErrors.push(type)
      if (firstError === undefined) firstError = err
      return fallback
    }
  }

  const [{ docsMode, docsDegradedReason, docs }, sessions, tasks, todos, events, sources, projects] = await Promise.all([
    runBucket('doc', searchDocsBucket, { docsMode: 'fts' as const, docsDegradedReason: undefined, docs: [] }),
    runBucket('session', searchSessionsBucket, []),
    runBucket('task', searchTasksBucket, []),
    runBucket('todo', searchTodosBucket, []),
    runBucket('event', searchEventsBucket, []),
    runBucket('source', searchSourcesBucket, []),
    runBucket('project', searchProjectsBucket, []),
  ])

  if (partialErrors.length >= types.size && firstError !== undefined) {
    throw firstError
  }

  return {
    query: q,
    docsMode,
    ...(docsDegradedReason ? { docsDegradedReason } : {}),
    ...(partialErrors.length > 0 ? { partialErrors } : {}),
    docs,
    sessions,
    tasks,
    todos,
    events,
    sources,
    projects,
  }
}
