/**
 * Claude Code session discovery from the transcript layout `<root>/projects/<encoded-cwd>/<sessionId>.jsonl`
 * (+ sub-agent transcripts `<sessionId>/subagents/agent-<id>.jsonl`, or legacy `agent-<id>.jsonl` with isSidechain=true).
 * Written against FIXTURES that mirror the layout as documented by claude-code-viewer (MIT; read for the layout only, no
 * code copied). Tolerant: unknown/malformed lines are skipped and counted; fields are probed under several names.
 * `root` MUST be passed by the caller; nothing here knows the real `~/.claude`.
 */
import { existsSync, readdirSync, statSync, type Dirent } from 'node:fs'
import { basename, join } from 'node:path'
import { clip, isObj, readJsonlWindow, str, textOfContent, toMs } from './lines.ts'
import type { DiscoveredSession, RecentMessage, ScanOptions } from './types.ts'
import { TranscriptReadCache } from '../runtime/transcript-cache.ts'
import {
  BG_MONITORING_RECENCY_MS,
  classifyClaudeAssistantLifecycle,
  isFreshExternalActivity,
  TRANSCRIPT_RUNNING_RECENCY_MS,
} from './transcript-import.ts'
import { classifyBackgroundPluginSession, extractBackgroundPluginMeta } from './external-filter.ts'

const claudeTranscriptCache = new TranscriptReadCache<FileInfo>(1024)

const SYSTEM_PREFIXES = ['<command-name>', '<local-command-', '<system-reminder>', '<task-notification', 'Caveat:', '[Request interrupted']

function userText(rec: Record<string, unknown>): string | undefined {
  const m = rec.message
  const text = isObj(m) ? textOfContent(m.content) : textOfContent(rec.content)
  if (text === '' || SYSTEM_PREFIXES.some((p) => text.startsWith(p))) return undefined
  return text
}

interface FileInfo {
  sessionId: string | undefined; cwd: string | undefined; title: string | undefined; firstUser: string | undefined
  startedAt: number | undefined; lastAt: number | undefined; parent: string | undefined; sidechain: boolean; agentId: string | undefined
  recent: RecentMessage[]; skipped: number; format: string
  turnLifecycle: 'working' | 'completed' | 'interrupted' | undefined
  hasOpenBgMonitor: boolean
  backgroundPluginMeta: string | undefined
}

export function parseClaudeTranscript(file: string, opts: Pick<ScanOptions, 'recentLimit' | 'headBytes' | 'tailBytes'> = {}): FileInfo {
  const w = readJsonlWindow(file, opts.headBytes, opts.tailBytes)
  const info: FileInfo = {
    sessionId: undefined, cwd: undefined, title: undefined, firstUser: undefined,
    startedAt: undefined, lastAt: undefined, parent: undefined, sidechain: false, agentId: undefined,
    recent: [], skipped: w.skipped, format: 'unknown', turnLifecycle: undefined, hasOpenBgMonitor: false,
    backgroundPluginMeta: undefined,
  }
  const openBg = new Set<string>()
  const consider = (rec: unknown, isHead: boolean): void => {
    if (!isObj(rec)) { info.skipped++; return }
    if (rec.isMeta === true || rec.isSynthetic === true || rec.isCompactSummary === true) return
    const type = str(rec.type)
    info.sessionId ??= str(rec.sessionId) ?? str(rec.session_id)
    info.cwd ??= str(rec.cwd)
    info.agentId ??= str(rec.agentId)
    info.backgroundPluginMeta ??= extractBackgroundPluginMeta(rec)
    if (rec.isSidechain === true) info.sidechain = true
    const at = toMs(rec.timestamp)
    if (at !== undefined) { info.lastAt = Math.max(info.lastAt ?? 0, at); if (isHead) info.startedAt = Math.min(info.startedAt ?? at, at) }
    if (type === 'summary' && str(rec.summary) !== undefined) info.title ??= str(rec.summary)
    if (type === 'custom-title' || type === 'ai-title') info.title = str(rec.customTitle) ?? str(rec.title) ?? str(rec.aiTitle) ?? info.title
    if (type === 'api-request') {
      info.turnLifecycle = 'working'
      return
    }
    if (type === 'system') {
      const sub = str(rec.subtype)
      const tid = str(rec.task_id)
      if (sub === 'task_started' && tid) {
        const taskType = str(rec.task_type)?.toLowerCase()
        const isBg = rec.background === true || rec.is_backgrounded === true || taskType === 'monitor' || taskType === 'workflow' || taskType === 'local_workflow'
        if (isBg && rec.persistent !== true) openBg.add(tid)
      } else if (sub === 'task_notification' && tid) {
        const st = str(rec.status)?.toLowerCase()
        if (st !== 'running' && st !== 'in_progress' && st !== 'event' && st !== 'update') {
          openBg.delete(tid)
        }
      } else if (sub === 'task_updated' && tid) {
        const patch = isObj(rec.patch) ? rec.patch : rec
        const st = str(patch.status)?.toLowerCase()
        if (st === 'completed' || st === 'done' || st === 'failed' || st === 'error' || st === 'stopped' || st === 'killed' || st === 'cancelled' || st === 'canceled') {
          openBg.delete(tid)
        } else if ((patch.background === true || patch.is_backgrounded === true) && patch.persistent !== true) {
          openBg.add(tid)
        }
      } else if (sub === 'background_tasks_changed') {
        const rawList = Array.isArray(rec.tasks) ? rec.tasks : []
        const seenLive = new Set<string>()
        for (const item of rawList) {
          if (!isObj(item)) continue
          const id = str(item.task_id) ?? str(item.id)
          if (!id) continue
          const st = str(item.status)?.toLowerCase() ?? 'running'
          if (st === 'completed' || st === 'done' || st === 'failed' || st === 'error' || st === 'stopped' || st === 'killed' || st === 'cancelled' || st === 'canceled') {
            openBg.delete(id)
          } else {
            seenLive.add(id)
            if (item.persistent !== true) openBg.add(id)
          }
        }
        for (const prevId of [...openBg]) {
          if (!seenLive.has(prevId)) openBg.delete(prevId)
        }
      }
      return
    }
    if (type === 'user' || type === 'assistant') {
      info.format = isObj(rec.message) ? 'v2-message' : info.format === 'unknown' ? 'v1-flat' : info.format
      if (type === 'user') {
        const msg = isObj(rec.message) ? rec.message : rec
        const content = msg.content
        const hasToolResult = Array.isArray(content) && content.some((item) => isObj(item) && item['type'] === 'tool_result')
        const rawText = textOfContent(content).trim()
        if (rawText.startsWith('<task-notification')) {
          info.turnLifecycle = 'working'
        } else if (rawText.startsWith('[Request interrupted')) {
          info.turnLifecycle = 'interrupted'
        } else if (hasToolResult) {
          info.turnLifecycle = 'working'
        } else if (rawText !== '' && !SYSTEM_PREFIXES.some((p) => rawText.startsWith(p)) && !rawText.startsWith('<bash-input>')) {
          info.turnLifecycle = 'working'
        }
      } else {
        const msg = isObj(rec.message) ? rec.message : rec
        const cls = classifyClaudeAssistantLifecycle(msg)
        if (cls !== undefined) info.turnLifecycle = cls
      }
      const text = type === 'user' ? userText(rec) : textOfContent(isObj(rec.message) ? rec.message.content : rec.content)
      if (text !== undefined && text !== '') {
        if (type === 'user') info.firstUser ??= text
        if (!isHead || w.tail.length === 0) info.recent.push({ role: type === 'user' ? 'user' : 'agent', text: clip(text, 2_000), ...(at !== undefined ? { at } : {}) })
      }
    }
  }
  for (const r of w.head) consider(r, true)
  for (const r of w.tail) consider(r, false)
  info.hasOpenBgMonitor = openBg.size > 0
  const limit = opts.recentLimit ?? 6
  info.recent = info.recent.slice(-limit)
  return info
}

function listJsonl(dir: string): string[] {
  try { return readdirSync(dir).filter((n) => n.endsWith('.jsonl')).map((n) => join(dir, n)) } catch { return [] }
}

/** Scan `<root>/projects`. Sub-agent transcripts become sessions with `parentEngineRef` + `agentPath` + `isSubagent: true`. */
export function scanClaudeSessions(opts: ScanOptions): DiscoveredSession[] {
  const projects = join(opts.root, 'projects')
  if (!existsSync(projects)) return []
  const includeSubagents = opts.includeSubagents !== false
  const includeBackgroundPlugins = opts.includeBackgroundPlugins ?? (opts.files !== undefined)
  const candidates: Array<{ file: string; mtime: number; parentRef?: string; agentPath?: string[] }> = []
  let projDirs
  if (opts.files !== undefined) {
    // Direct lookup: the caller already located the file(s); skip the tree walk.
    projDirs = [] as Dirent[]
    for (const f of opts.files) {
      try { candidates.push({ file: f, mtime: statSync(f).mtimeMs }) } catch { /* vanished */ }
    }
  } else {
    try { projDirs = readdirSync(projects, { withFileTypes: true }).filter((d) => d.isDirectory()) } catch { return [] }
  }
  for (const proj of projDirs) {
    const pdir = join(projects, proj.name)
    for (const f of listJsonl(pdir)) {
      if (!includeSubagents && basename(f).startsWith('agent-')) continue
      let mtime: number
      try { mtime = statSync(f).mtimeMs } catch { continue }
      if (opts.modifiedSince !== undefined && mtime < opts.modifiedSince) continue
      candidates.push({ file: f, mtime })
    }
    // new layout: <session>/subagents/agent-*.jsonl
    if (includeSubagents) {
      let subDirs: Dirent[] = []
      try { subDirs = readdirSync(pdir, { withFileTypes: true }).filter((d) => d.isDirectory()) } catch { subDirs = [] }
      for (const sd of subDirs) {
        for (const f of listJsonl(join(pdir, sd.name, 'subagents'))) {
          let mtime: number
          try { mtime = statSync(f).mtimeMs } catch { continue }
          if (opts.modifiedSince !== undefined && mtime < opts.modifiedSince) continue
          candidates.push({ file: f, mtime, parentRef: sd.name, agentPath: [basename(f, '.jsonl').replace(/^agent-/, '')] })
        }
      }
    }
  }
  // Sort by newest modification time BEFORE applying `maxFiles` so older projects never shadow recent sessions.
  candidates.sort((a, b) => b.mtime - a.mtime)

  const out: DiscoveredSession[] = []
  const max = opts.maxFiles ?? 5_000
  const maxVisited = Math.max(max * 5, 5_000)
  let visited = 0
  const useDefaultWindow = opts.headBytes === undefined && opts.tailBytes === undefined && opts.recentLimit === undefined
  for (const cand of candidates) {
    if (out.length >= max || visited >= maxVisited) break
    visited++
    const { file, mtime, parentRef, agentPath } = cand
    const info = (useDefaultWindow ? claudeTranscriptCache.getOrParse(file, () => parseClaudeTranscript(file, opts)) : undefined) ?? parseClaudeTranscript(file, opts)
    const id = info.sessionId ?? basename(file, '.jsonl')
    const isSub = parentRef !== undefined || info.sidechain || basename(file).startsWith('agent-')
    if (!includeSubagents && isSub) continue
    const title = clip((info.title ?? info.firstUser ?? '(untitled)').replace(/\s+/g, ' ').trim(), 200)
    const lastAt = info.lastAt ?? Math.round(mtime)
    const bgMatch = !isSub
      ? classifyBackgroundPluginSession({
          engine: 'claude',
          cwd: info.cwd,
          title: info.title,
          firstUser: info.firstUser,
          file,
          metaPlugin: info.backgroundPluginMeta,
        })
      : undefined
    if (bgMatch && !includeBackgroundPlugins) {
      opts.onSkippedBackgroundPlugin?.({
        engineRef: id,
        title,
        ...(info.cwd ? { cwd: info.cwd } : {}),
        lastAt,
        ...(info.startedAt !== undefined ? { createdAt: info.startedAt } : {}),
        file,
        backgroundPlugin: bgMatch.plugin,
        backgroundPluginReason: bgMatch.reason,
      })
      continue
    }
    const engineRef = isSub ? (info.agentId !== undefined ? `${info.sessionId ?? parentRef ?? id}:${info.agentId}` : `${id}:${basename(file, '.jsonl')}`) : id
    const parent = parentRef ?? (info.sidechain ? info.sessionId : undefined)
    const monitoringFresh = info.hasOpenBgMonitor
      && isFreshExternalActivity(Date.now(), BG_MONITORING_RECENCY_MS, mtime, info.lastAt)
    const externalState = (info.turnLifecycle === 'working'
      && isFreshExternalActivity(Date.now(), TRANSCRIPT_RUNNING_RECENCY_MS, mtime, info.lastAt))
      || monitoringFresh
      ? 'running' as const
      : 'idle' as const
    const workingMode = monitoringFresh && info.turnLifecycle !== 'working' ? ('monitoring' as const) : undefined
    out.push({
      engine: 'claude', engineRef, cwd: info.cwd,
      title,
      lastAt, createdAt: info.startedAt, startedBy: 'device',
      externalState,
      ...(workingMode ? { workingMode } : {}),
      ...(bgMatch ? { isBackgroundPlugin: true, backgroundPlugin: bgMatch.plugin } : {}),
      ...(isSub ? { isSubagent: true } : {}),
      ...(isSub && parent !== undefined && parent !== engineRef ? { parentEngineRef: parent, agentPath: agentPath ?? [info.agentId ?? basename(file, '.jsonl')] } : {}),
      file, recent: info.recent, skippedLines: info.skipped, format: info.format,
    })
  }
  return out.sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0))
}
