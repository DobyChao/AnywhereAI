import { useDemoMode, useLiveMode } from '../../lib/api/hub'
import { ServerRequiredState } from '../../features/live/ServerRequiredState'
import { docBackend, hubClient } from '../../lib/api'
import { parseSearchResponse, type AgentAccess, type DocSearchMode } from '../../lib/api/docBackend'
import { docSync, type DocLoadStatus } from '../../features/live/docSync'
import { normalizeDocTarget } from '../../features/chat/wikilinks'
import { ObsidianImportModal } from '../../features/docs/ObsidianImportModal'
import { DocsCleanupModal } from '../../features/docs/DocsCleanupModal'
import {
  loadCleanupHistory,
  markCleanupBatchUndone,
  recordCleanupBatch,
  type CleanupBatchRecord,
  type CleanupDocInput,
} from '../../features/docs/docsCleanupModel'
/**
 * 文档 / Docs — the single question this screen answers:
 * 「我的笔记、项目资料和 Agent 沉淀都在哪里，最新改了什么？」
 * Feishu-style document sidebar aligned 1:1 with the real Vault directory tree,
 * instant 1-click in-place document creation with an unobtrusive template bar,
 * atomic move/rename + full wikilink rewrite, nested sub-projects, project binding bar, and Outline TOC.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import {
  ArrowLeft, ChevronDown, ChevronLeft, ChevronsDownUp, ChevronRight, Copy, Crosshair, Download, ExternalLink, Eye, FileCode2,
  FilePlus2, FolderInput, FolderPlus, Home, ImagePlus, LayoutTemplate, MoreHorizontal, PanelLeft, PanelLeftClose, PanelLeftOpen,
  PanelRightClose, PanelRightOpen, Pin, PinOff, ScrollText, Sparkles, Undo2, Upload,
} from 'lucide-react'
import { CalendarDays, FileText, Folder, Info, Pencil, Plus, Search, Settings, AiMark, Trash2, X } from '../../ui/icons'
import type { PageProps } from '../../App'
import type { DocNode, ProjectView } from '../../data/types'
import { normalizeProjectDocPath } from '../../lib/api/projects'
import { uiAgentId } from '../../lib/api/mappers'
import { useLiveAgents, useLiveProjects, useLiveSessions } from '../../features/live/useLive'
import { errText } from '../../features/live/errors'
import { ProjectModal } from '../../features/chat/ProjectModal'
import { collectProjectBotIds, isDeviceExecutionAgent } from '../../features/chat/botUi'
import { matchesProjectDefaultAgent } from '../../features/chat/agentConfig'
import { draftParamOf } from '../../features/chat/workspaces'
import { localIso } from '../../data/mock'
import { currentTime, ymd } from '../../lib/clock'
import { openDailyDoc } from '../../lib/dailyDoc'
import { parseRouteQuery, useBreakpoint } from '../../lib/router'
import { recordRecentDocVisit } from '../../features/command/commandModel'
import type { HtmlScrollHeadingTarget } from '../../features/inspector/viewers/SandboxedHtmlFrame'
import { useStore } from '../../lib/store'
import { useLang, useT } from '../../lib/i18n'
import { relTime } from '../../lib/format'
import { Button, ConfirmDialog, IconButton, Overlay, cx } from '../../ui'
import { ContextMenu, type ContextMenuEntry } from '../../ui/ContextMenu'
import { SwipeBackLayer } from '../../ui/SwipeBackLayer'
import { PullToRefresh } from '../../ui/PullToRefresh'
import { registerBackHandler } from '../../lib/native'
import { adaptShortcutText, formatShortcut } from '../../lib/platform'
import {
  computeMinimalSiblingOrder,
  downloadMarkdownFile,
  exportMarkdownFilename,
  loadFolderOrderMap,
  popPhoneDocStack,
  pushPhoneDocStack,
  resolveEffectiveDocOrder,
  saveFolderOrderMap,
  type FolderOrderMap,
} from './docsTreeOrder'
import { DocumentHub, documentArea, type DocumentArea } from '../../features/DocumentHub'
import { redirectPath } from '../../lib/shard'
import { orderFromBody, projectDirOf } from '../../lib/docTree'
import { projectConfigDocPath } from '../../lib/projectConfig'
import { BODIES, fallbackBody, revisions, type Revision } from './data'
import { Markdown, type MdCtx } from './markdown'
import { classifyDocDisplayTier, extractSearchHitMeta, findProjectLogPath, mergeSearchHits, partitionSearchHits, partitionSidebarTrees } from './docsLayering'
import { LiveDoc, type LiveDocHandle, type LiveDocStatusInfo } from './LiveDoc'
import { isH1Line } from './liveEdit'
import { DocsImageLightbox, type LightboxImage } from './DocsImageLightbox'
import { HtmlDocView } from './HtmlDocView'
import { isHtmlDocPath, replaceHtmlTitle, stripHtmlToText } from './docMedia'
import { TodoDetailSheet } from '../../features/todo-launch/TodoDetailSheet'
import { TodoLaunchPopover } from '../../features/todo-launch/TodoLaunchPopover'
import { useActivePage } from '../../lib/active'
import { getSidebarCollapsed, setSidebarCollapsed, useSidebarCollapsed } from '../../shell/sidebarState'
import { useDocActiveViewing, useReportViewedTarget } from '../../features/notifications/reminderReadStore'
import { applyNav, CORE_DIRS, navView, NAV_PATH } from '../../lib/navDoc'
import { allFileRows } from '../../lib/allFiles'
import { CHIEF_SESSION, prefillDraft } from '../../features/chat/prefill'
import { AllFiles } from './AllFiles'
import { AllTodosPanel } from './AllTodos'
import { NAV_ICON_MAP } from './navIcons'
import { AboutPanel, DocRow, Editor, FloatingToc, NotFound, SearchBox, SearchResults, Tree, ZoneMark, agoMin, flatten, isoAgo, jumpToHeadingLine, parseDocTreeDragData, typeIcon, typeLabel, type DocTreeDragPayload, type Flat, type Hit, type OutlineHeading, type TreeRenameTarget } from './parts'
import { buildRealFilesystemTree } from './realFsTree'
import { QuickSwitcher } from './QuickSwitcher'
import {
  closeDocTab,
  loadDocsWorkspaceState,
  openDocInWorkspace,
  pruneMissingTabs,
  removeWorkspacePath,
  rewriteWorkspacePath,
  saveDocsWorkspaceState,
  stepWorkspaceHistory,
  type DocsWorkspaceState,
  type QuickSwitchItem,
} from './docsWorkspaceState'
import { Workbench } from './Workbench'
import { DOC_TEMPLATES, suggestedTemplatesFor, templateById, type DocTemplate, type TemplateId } from './templates'
import { readableSegment, uniqueDocPath } from './userDocs'
import { parseFrontmatter, validate } from './validate'
import './docs.css'

type Meta = { by: 'human' | 'agent'; ago: number; agent?: string }
type ApiRevision = { revision: number; session: string; change_type: string; created_at: number; changeset_id?: string }

const CORE_DIR_SET = new Set<string>(CORE_DIRS)
const SIDE_WIDTH_KEY = 'aa.docs.sideWidth'
const TREE_OPEN_KEY = 'aa.docs.open'
const AGENT_SYSTEM_HINT_DISMISSED_KEY = 'aa.docs.agentSystemHintDismissed'

const isGuidePath = (path: string): boolean => path === 'AGENTS.md' || path.endsWith('/AGENTS.md')
const plain = (s: string) => s.replace(/<!--[\s\S]*?-->/g, '').replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2').replace(/\[\[([^\]]+)\]\]/g, '$1').replace(/[*`>|#]/g, '').replace(/^\s*[-*+]\s*(\[[ xX]\]\s*)?/, '').trim()
const parentDirOf = (p: string): string => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '')
const baseNameOf = (p: string): string => (p.includes('/') ? p.slice(p.lastIndexOf('/') + 1) : p)

function uniqueHtmlPath(parent: string, rawName: string, taken: ReadonlySet<string>, fallback: string): string {
  const extMatch = /\.html?$/i.exec(rawName.trim())
  const ext = extMatch ? extMatch[0]!.toLowerCase() : '.html'
  const stemRaw = extMatch ? rawName.trim().slice(0, -extMatch[0]!.length) : rawName.trim()
  const prefix = parent.trim().replace(/^\/+|\/+$/g, '')
  const seg = readableSegment(stemRaw, fallback)
  const base = prefix ? `${prefix}/${seg}` : seg
  if (!taken.has(`${base}${ext}`)) return `${base}${ext}`
  for (let i = 2; i < 1_000; i++) {
    const candidate = `${base}-${i}${ext}`
    if (!taken.has(candidate)) return candidate
  }
  return `${base}-${Date.now().toString(36)}${ext}`
}

function extractH1(body: string): string {
  const fm = parseFrontmatter(body)
  const start = fm && 'end' in fm ? fm.end + 1 : 0
  const lines = body.replace(/\r\n?/g, '\n').split('\n')
  for (let i = start; i < lines.length; i++) {
    const l = lines[i]!.trim()
    if (!l) continue
    const m = /^#\s+(.+)$/.exec(l)
    return m ? m[1]!.trim() : ''
  }
  return ''
}

function replaceH1(body: string, title: string): string {
  const fm = parseFrontmatter(body)
  const start = fm && 'end' in fm ? fm.end + 1 : 0
  const lines = body.replace(/\r\n?/g, '\n').split('\n')
  for (let i = start; i < lines.length; i++) {
    const l = lines[i]!.trim()
    if (!l) continue
    if (isH1Line(l)) { lines[i] = `# ${title}`; return lines.join('\n') }
    break
  }
  lines.splice(start, 0, `# ${title}`, '')
  return lines.join('\n')
}

function setFrontmatterField(body: string, key: string, value: string | undefined): string {
  const lines = body.replace(/\r\n?/g, '\n').split('\n')
  if (lines[0]?.trim() !== '---') {
    if (value === undefined) return body
    return `---\ntype: note\ncreated: ${ymd(0)}\n${key}: ${value}\n---\n${body}`
  }
  let end = -1
  for (let i = 1; i < lines.length; i++) {
    if (lines[i]!.trim() === '---') { end = i; break }
  }
  if (end < 0) return body
  const keyRe = new RegExp(`^${key}\\s*:`)
  const idx = lines.slice(1, end).findIndex((l) => keyRe.test(l))
  if (value === undefined) {
    if (idx >= 0) lines.splice(1 + idx, 1)
  } else if (idx >= 0) {
    lines[1 + idx] = `${key}: ${value}`
  } else {
    lines.splice(end, 0, `${key}: ${value}`)
  }
  return lines.join('\n')
}

function loadSavedOpen(): Set<string> {
  try {
    const raw = JSON.parse(localStorage.getItem(TREE_OPEN_KEY) || 'null') as unknown
    if (Array.isArray(raw)) return new Set(raw.filter((x): x is string => typeof x === 'string'))
  } catch { /* ignore */ }
  return new Set(['projects', 'knowledge'])
}

function loadSideWidth(): number {
  try {
    const n = Number(localStorage.getItem(SIDE_WIDTH_KEY))
    if (Number.isFinite(n) && n >= 200 && n <= 420) return n
  } catch { /* ignore */ }
  return 248
}

function waitForDocIdle(path: string, timeoutMs = 4000): Promise<void> {
  if (!docSync.inFlight(path)) return Promise.resolve()
  return new Promise<void>((resolve) => {
    let done = false
    let poll: ReturnType<typeof setInterval> | undefined
    const finish = () => {
      if (done) return
      done = true
      unsub()
      clearTimeout(timer)
      if (poll) clearInterval(poll)
      resolve()
    }
    const check = () => { if (!docSync.inFlight(path)) finish() }
    const unsub = docSync.subscribe(() => { queueMicrotask(check) })
    poll = setInterval(check, 25)
    const timer = setTimeout(finish, timeoutMs)
    check()
  })
}

export default function Page(props: PageProps) {
  const live = useLiveMode()
  const demo = useDemoMode()
  if (!live && !demo) {
    return <ServerRequiredState icon={FileText} titleKey="offline.docs.title" bodyKey="offline.docs.body" go={props.go} />
  }
  return <DocsPageInner {...props} />
}

function DocsPageInner({ param, query, go }: PageProps) {
  const live = useLiveMode()
  const onActive = useActivePage()          // keep-alive: hidden pages must not react to global keys
  const { docs: baseDocs, todos, toggleTodo, toast, documentBodies: edits, folders, redirects, putDocumentBody, createFolder, deleteFolder, moveDoc, setCommandOpen } = useStore()
  const liveProjects = useLiveProjects({ status: 'all', includeStats: true })
  const liveSessions = useLiveSessions()
  const liveAgents = useLiveAgents()
  const [projectModal, setProjectModal] = useState<{ open: boolean; project?: ProjectView; initialEnableBot?: boolean }>({ open: false })
  const [detailTodoId, setDetailTodoId] = useState<string | null>(null)
  const [launchingTodoId, setLaunchingTodoId] = useState<string | null>(null)
  const detailTodo = useMemo(() => (detailTodoId ? todos.find((x) => x.id === detailTodoId) ?? null : null), [detailTodoId, todos])
  const launchingTodo = useMemo(() => (launchingTodoId ? todos.find((x) => x.id === launchingTodoId) ?? null : null), [launchingTodoId, todos])
  const t = useT(); const lang = useLang(); const bp = useBreakpoint()
  const phone = bp === 'phone', desktop = bp === 'desktop'

  /* ---------- sidebar state (width, collapsed, expanded nodes) ---------- */
  const [sideWidth, setSideWidth] = useState<number>(loadSideWidth)
  const sideCollapsed = useSidebarCollapsed('docs')
  const setSideCollapsed = useCallback((next: boolean | ((prev: boolean) => boolean)) => {
    setSidebarCollapsed('docs', typeof next === 'function' ? next(getSidebarCollapsed('docs')) : next)
  }, [])
  const [open, setOpen] = useState<Set<string>>(loadSavedOpen)
  const [drawer, setDrawer] = useState(false)
  useEffect(() => { try { localStorage.setItem(TREE_OPEN_KEY, JSON.stringify([...open])) } catch {} }, [open])
  useEffect(() => { try { localStorage.setItem(SIDE_WIDTH_KEY, String(sideWidth)) } catch {} }, [sideWidth])

  /* ---------- inline tree operations & context menu ---------- */
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; node: DocNode; showTpl?: boolean } | null>(null)
  const [renamingTarget, setRenamingTarget] = useState<TreeRenameTarget | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const [creatingFolderIn, setCreatingFolderIn] = useState<string | null>(null)
  const [newFolderName, setNewFolderName] = useState('')
  const [deleteTarget, setDeleteTarget] = useState<{ node: DocNode; childCount: number } | null>(null)
  const [moveTarget, setMoveTarget] = useState<DocNode | null>(null)
  const [mobileRenameTarget, setMobileRenameTarget] = useState<DocNode | null>(null)
  const [mobileRenameValue, setMobileRenameValue] = useState('')
  const [folderOrderMap, setFolderOrderMap] = useState<FolderOrderMap>(() => loadFolderOrderMap())
  const sharedTreeDragRef = useRef<DocTreeDragPayload | null>(null)
  const [treeDragging, setTreeDragging] = useState<DocTreeDragPayload | null>(null)
  const [rootDropOver, setRootDropOver] = useState(false)
  const phoneDocStackRef = useRef<string[]>([])
  const skipPhoneStackPushRef = useRef(false)
  const [justCreatedPath, setJustCreatedPath] = useState<string | null>(null)
  const [liveStatus, setLiveStatus] = useState<LiveDocStatusInfo | null>(null)
  const autoRenamePaths = useRef<Set<string>>(new Set())
  const movedPathsRef = useRef<Map<string, string>>(new Map())
  const deletedPathsRef = useRef<Set<string>>(new Set())
  const editorKeyRef = useRef<Map<string, string>>(new Map())
  const editorKeySeqRef = useRef(0)
  const movingPathsRef = useRef<Set<string>>(new Set())
  const pendingMoveSavesRef = useRef<Map<string, string>>(new Map())
  const [ws, setWs] = useState<DocsWorkspaceState>(loadDocsWorkspaceState)
  const [qsOpen, setQsOpen] = useState(false)
  const [propsOpen, setPropsOpen] = useState(false)
  const skipNextHistoryPushRef = useRef(false)
  useEffect(() => { saveDocsWorkspaceState(ws) }, [ws])

  const recordMovedPath = useCallback((from: string, to: string) => {
    movedPathsRef.current.delete(to)
    deletedPathsRef.current.delete(to)
    movedPathsRef.current.set(from, to)
    setWs((prev) => rewriteWorkspacePath(prev, from, to))
  }, [])

  /* ---------- real 1:1 filesystem tree (folders are folders, docs are strictly leaves) ---------- */
  const docsShaped = useMemo<DocNode[]>(() => buildRealFilesystemTree(
    baseDocs,
    [...Object.keys(live ? {} : BODIES[lang]), ...Object.keys(edits)],
    folders,
    (p) => edits[p] ?? (live ? {} : BODIES[lang])[p],
    lang,
    {
      orderOf: (p) => resolveEffectiveDocOrder(
        p,
        folderOrderMap,
        (x) => orderFromBody(edits[x] ?? (live ? {} : BODIES[lang])[x]),
      ),
    },
  ), [baseDocs, edits, folders, lang, live, folderOrderMap])

  const navV = useMemo(() => navView(edits[NAV_PATH] ?? (live ? {} : BODIES[lang])[NAV_PATH]), [edits, lang, live])
  const navDocs = useMemo(() => {
    const applied = applyNav(docsShaped, navV, lang)
    const ZH: Record<string, string> = {
      inbox: '收件箱', journal: '日记', calendar: '日历', projects: '项目',
      people: '人物', knowledge: '知识库', life: '生活', courses: '课程', areas: '领域', notes: '笔记', papers: '论文',
      research: '研究', bots: 'Bot 记忆', handoffs: '交接记录', system: '系统', memory: '记忆与地图',
    }
    if (lang !== 'zh') return applied
    return applied.map((n) => (n.type === 'folder' && n.title === n.path && ZH[n.path] ? { ...n, title: ZH[n.path] } : n))
  }, [docsShaped, navV, lang])
  const fileRows = useMemo(() => allFileRows(docsShaped, navV), [docsShaped, navV])

  const [q, setQ] = useState('')
  const [searchActiveIdx, setSearchActiveIdx] = useState(0)
  const [showHiddenSearchHits, setShowHiddenSearchHits] = useState(false)
  const [remoteSearch, setRemoteSearch] = useState<{ q: string; hits: Hit[]; mode: DocSearchMode; degradedReason?: string } | null>(null)
  const [searchLoading, setSearchLoading] = useState(false)
  const [obsidianImportOpen, setObsidianImportOpen] = useState(false)
  const [cleanupOpen, setCleanupOpen] = useState(false)
  const [cleanupHistory, setCleanupHistory] = useState<CleanupBatchRecord[]>(() => loadCleanupHistory())
  const [agentSystemOpen, setAgentSystemOpen] = useState(false)
  const [agentHintDismissed, setAgentHintDismissed] = useState<boolean>(() => {
    try { return localStorage.getItem(AGENT_SYSTEM_HINT_DISMISSED_KEY) === '1' } catch { return false }
  })
  const [projectLogExpanded, setProjectLogExpanded] = useState(false)
  const dismissAgentHint = useCallback(() => {
    setAgentHintDismissed(true)
    try { localStorage.setItem(AGENT_SYSTEM_HINT_DISMISSED_KEY, '1') } catch { /* ignore */ }
  }, [])
  const [lightboxImage, setLightboxImage] = useState<LightboxImage | null>(null)
  const [metaEdits, setMetaEdits] = useState<Record<string, Meta>>({})
  const [localHistory, setLocalHistory] = useState<Record<string, Revision[]>>({})
  const [htmlScrollHeading, setHtmlScrollHeading] = useState<HtmlScrollHeadingTarget | null>(null)
  const htmlScrollNonceRef = useRef(0)
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [editing, setEditing] = useState<string | null>(null)
  const [attempted, setAttempted] = useState(false)
  const [sysAsk, setSysAsk] = useState<string | null>(null)
  const [sysOk, setSysOk] = useState<Set<string>>(new Set())
  const [discardAsk, setDiscardAsk] = useState(false)
  const [sourceMode, setSourceMode] = useState(false)
  const [aboutOpen, setAboutOpen] = useState(false)
  const [aboutSheet, setAboutSheet] = useState(false)
  const [liveRevs, setLiveRevs] = useState<Record<string, ApiRevision[]>>({})
  const [liveAccess, setLiveAccess] = useState<Record<string, AgentAccess>>({})
  const [seen, setSeen] = useState<Set<string>>(() => new Set())
  const searchRef = useRef<HTMLInputElement>(null)
  const readRef = useRef<HTMLDivElement>(null)
  const sideTreeRef = useRef<HTMLDivElement>(null)
  const liveDocRef = useRef<LiveDocHandle>(null)
  const imgInputRef = useRef<HTMLInputElement>(null)
  const htmlInputRef = useRef<HTMLInputElement>(null)
  const htmlUploadDirRef = useRef<string>('')

  /* ---------- flat lookup & data ---------- */
  const flat = useMemo(() => flatten(docsShaped), [docsShaped])
  const files = useMemo(() => flat.filter((f) => f.node.type !== 'folder'), [flat])
  const docByPath = useMemo(() => new Map(files.map((f) => [f.node.path, f])), [files])
  const folderByPath = useMemo(() => new Map(flat.filter((f) => f.node.type === 'folder').map((f) => [f.node.path, f])), [flat])
  const docPaths = useMemo(() => new Set(docByPath.keys()), [docByPath])
  // When a document and directory share the exact same path (e.g. `projects/AnywhereAI.md` and `projects/AnywhereAI/`),
  // routes & wikilinks resolve to the document while folder operations target `folderByPath`.
  const byPath = useMemo(() => {
    const m = new Map<string, Flat>()
    for (const f of flat) if (f.node.type === 'folder') m.set(f.node.path, f)
    for (const f of files) m.set(f.node.path, f)
    return m
  }, [flat, files])
  const takenPaths = useMemo(() => new Set(docByPath.keys()), [docByPath])
  const takenFolderPaths = useMemo(() => new Set(folderByPath.keys()), [folderByPath])
  const bodyByPath = useCallback((p: string) => edits[p] ?? (live ? {} : BODIES[lang])[p], [edits, lang, live])
  const bodyOf = useCallback((f: Flat) => bodyByPath(f.node.path) ?? fallbackBody(f.node.title, f.node.type, lang), [bodyByPath, lang])
  const visibleFiles = useMemo(() => files.filter((f) => !isGuidePath(f.node.path)), [files])
  const humanMainFiles = useMemo(
    () => visibleFiles.filter((f) => {
      const tier = classifyDocDisplayTier({ path: f.node.path, type: f.node.type, body: bodyByPath(f.node.path), zone: f.node.zone })
      return tier === 'main' || tier === 'ai_memory'
    }),
    [visibleFiles, bodyByPath],
  )
  const visibleFileRows = useMemo(() => fileRows.filter((r) => !isGuidePath(r.path)), [fileRows])

  /** Strip AGENTS.md files from sidebar tree rows (directory rules live in `...` menu & folder header). */
  const stripGuides = useCallback((nodes: DocNode[]): DocNode[] => nodes.flatMap((n) => {
    if (isGuidePath(n.path)) return []
    return [n.children ? { ...n, children: stripGuides(n.children) } : n]
  }), [])

  const { mainTreeNodes, memoryNode, agentSystemTreeNodes, agentSystemDocCount } = useMemo(
    () => partitionSidebarTrees(stripGuides(navDocs), bodyByPath),
    [navDocs, stripGuides, bodyByPath],
  )

  const resolveRedirect = useCallback((p: string): string => {
    let cur = redirectPath(p)
    for (let i = 0; i < 4; i++) {
      const next = redirects[cur]
      if (!next || next === cur) break
      cur = next
    }
    return cur
  }, [redirects])

  const revsOf = useCallback((f: Flat): Revision[] => {
    const real = live ? liveRevs[f.node.path] : undefined
    if (live && real !== undefined) {
      return real.map((r) => {
        const agent = r.session !== 'ui'
        const who = r.session === 'ui'
          ? t('common.you')
          : r.session === 'vault-files'
            ? 'Vault'
            : r.session === 'extract'
              ? t('docs.rev.extractor')
              : r.session === 'agent:chief'
                ? t('cmd.bot.chief')
                : r.session.startsWith('agent:')
                  ? t('projects.docs.botLabel')
                  : r.session
        return {
          by: who,
          agent,
          ago: Math.max(0, Math.floor((Date.now() - r.created_at) / 60_000)),
          at: new Date(r.created_at).toISOString(),
          summary: `${t(`docs.rev.change.${r.change_type}`)} · #${r.revision}`,
          revision: r.revision,
          ...(r.changeset_id ? { changesetId: r.changeset_id } : {}),
        }
      })
    }
    const base = live ? null : revisions(f.node.path, lang)
    const snapped = localHistory[f.node.path] ?? []
    const m = metaEdits[f.node.path]
    const own: Revision[] = snapped.length > 0
      ? snapped
      : (m ? [{ by: t('common.you'), agent: false, ago: m.ago, summary: t('docs.rev.edited') }] : [])
    if (base) return [...own, ...base]
    const ago = agoMin(f.node.updatedAt)
    return [...own, { by: f.node.by === 'agent' ? t('common.agent') : t('common.you'), agent: f.node.by === 'agent', ago, summary: t('docs.rev.generic') }]
  }, [lang, live, liveRevs, localHistory, metaEdits, t])

  const metaOf = useCallback((f: Flat): Meta => {
    if (metaEdits[f.node.path]) return metaEdits[f.node.path]
    const r = revsOf(f)[0]
    return { by: f.node.by ?? 'human', ago: agoMin(f.node.updatedAt), agent: f.node.by === 'agent' ? r?.by : undefined }
  }, [metaEdits, revsOf])

  const accessOf = useCallback((f: Flat): AgentAccess => (live ? liveAccess[f.node.path] ?? 'open' : 'open'), [live, liveAccess])
  const setAccess = useCallback(async (f: Flat, access: AgentAccess): Promise<void> => {
    if (!live) return
    try {
      await hubClient.patch<{ access: AgentAccess }>('/api/v1/doc-access', { path: f.node.path, access })
      setLiveAccess((m) => ({ ...m, [f.node.path]: access }))
      toast(t('docs.about.agentAccessSaved'))
    } catch { toast(t('docs.about.agentAccessFailed')) }
  }, [live, t, toast])

  const recentAgent = useCallback((n: DocNode) => {
    const f = byPath.get(n.path); if (!f || n.type === 'folder') return false
    const m = metaOf(f); return m.by === 'agent' && m.ago <= 1440 && !seen.has(n.path)
  }, [byPath, metaOf, seen])

  const resolve = useCallback((target: string) => {
    const trimmed = target.trim()
    const normalized = normalizeDocTarget(trimmed)
    const candidates = normalized && normalized !== trimmed ? [trimmed, normalized] : [trimmed]
    for (const c of candidates) {
      const direct = byPath.get(c) ?? byPath.get(resolveRedirect(c))
      if (direct && direct.node.type !== 'folder') return { path: direct.node.path, title: direct.node.title }
    }
    const lc = (normalized ?? trimmed).toLowerCase()
    const byTitle = files.find((x) => x.node.title.toLowerCase() === lc)
    return byTitle && byTitle.node.type !== 'folder' ? { path: byTitle.node.path, title: byTitle.node.title } : null
  }, [byPath, files, resolveRedirect])

  const openDoc = useCallback((p: string, line?: number, searchQ?: string) => {
    setQ('')
    setDrawer(false)
    if (phone && !skipPhoneStackPushRef.current && curPathRef.current && p && !p.startsWith('@') && curPathRef.current !== p) {
      phoneDocStackRef.current = pushPhoneDocStack(phoneDocStackRef.current, curPathRef.current, p)
    }
    skipPhoneStackPushRef.current = false
    if (p && !p.startsWith('@')) recordRecentDocVisit(p)
    const nextQuery = line || searchQ
      ? { ...(line && line >= 1 ? { line } : {}), ...(searchQ ? { q: searchQ } : {}) }
      : undefined
    go('docs', p, nextQuery ? { query: nextQuery } : undefined)
  }, [go, phone])

  const expandAncestors = useCallback((path: string) => {
    const parts = path.split('/')
    if (parts.length <= 1) return
    setOpen((prev) => {
      let changed = false
      const next = new Set(prev)
      for (let i = 1; i < parts.length; i++) {
        const anc = parts.slice(0, i).join('/')
        if (!next.has(anc)) { next.add(anc); changed = true }
      }
      return changed ? next : prev
    })
  }, [])

  const revealInTree = useCallback((path: string) => {
    expandAncestors(path)
    const f = docByPath.get(path)
    if (f && classifyDocDisplayTier({ path, type: f.node.type, body: bodyByPath(path), zone: f.node.zone }) === 'agent_system') {
      setAgentSystemOpen(true)
    }
    window.requestAnimationFrame(() => {
      const container = sideTreeRef.current
      if (!container) return
      const esc = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(path) : path.replace(/"/g, '\\"')
      const el = container.querySelector<HTMLElement>(`[data-tree-path="${esc}"][data-tree-kind="doc"]`)
        ?? container.querySelector<HTMLElement>(`[data-tree-path="${esc}"]`)
      el?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    })
  }, [expandAncestors, docByPath, bodyByPath])

  const openDaily = useCallback((d: Date = currentTime()) => {
    setOpen((o) => new Set(o).add('journal'))
    openDailyDoc(d, { docs: docsShaped, putDocumentBody, go, lang })
  }, [docsShaped, putDocumentBody, go, lang])

  /* ---------- current route ---------- */
  const area: DocumentArea | undefined = ['projects', 'knowledge', 'life', 'journal', 'inbox'].includes(param?.slice(1) ?? '') && param?.startsWith('@') ? param.slice(1) as DocumentArea : undefined
  const showAll = param === '@all'
  const showHome = param === '@home'
  const resolvedParam = (() => {
    if (!param || area || showAll || showHome) return undefined
    if (byPath.has(param)) return param
    const norm = normalizeDocTarget(param)
    if (norm && byPath.has(norm)) return norm
    const redir = resolveRedirect(norm ?? param)
    return redir
  })()
  const cur = resolvedParam ? byPath.get(resolvedParam) : undefined
  const curPath = cur?.node.path
  const curUpdated = cur?.node.updatedAt
  const curIsFolder = cur?.node.type === 'folder'
  const curPathRef = useRef<string | undefined>(undefined)
  curPathRef.current = curIsFolder ? undefined : curPath

  // Plan C: prune deleted paths from persisted tabs once docs load, remember active doc, and restore last doc on bare `/docs`.
  const visibleFilePathSet = useMemo(() => new Set(visibleFiles.map((f) => f.node.path)), [visibleFiles])
  useEffect(() => {
    if (visibleFilePathSet.size === 0) return
    setWs((prev) => pruneMissingTabs(prev, visibleFilePathSet))
  }, [visibleFilePathSet])
  useEffect(() => {
    if (!curPath || curIsFolder) return
    const pushHistory = !skipNextHistoryPushRef.current
    skipNextHistoryPushRef.current = false
    setWs((prev) => openDocInWorkspace(prev, curPath, { pushHistory }))
    setPropsOpen(false)
  }, [curPath, curIsFolder])
  useEffect(() => {
    if (phone || param || !ws.lastDocPath) return
    const target = byPath.get(ws.lastDocPath)
    if (target && target.node.type !== 'folder') {
      go('docs', ws.lastDocPath, { replace: true })
    }
  }, [phone, param, ws.lastDocPath, byPath, go])
  const activelyViewingDoc = useDocActiveViewing(onActive, phone)
  useReportViewedTarget('docs', activelyViewingDoc && curPath && !curIsFolder ? { kind: 'doc', docPath: curPath } : null)

  // On-demand fetch when deep-linking directly to a cross-project or newly created doc not yet in local cache,
  // surfacing explicit loading / forbidden / offline / not-found states instead of silently failing.
  const [deepLink, setDeepLink] = useState<{ path: string; status: 'loading' | DocLoadStatus } | null>(null)
  const [deepLinkRetry, setDeepLinkRetry] = useState(0)
  useEffect(() => {
    if (!resolvedParam) {
      setDeepLink(null)
      return
    }
    if (cur) {
      setDeepLink(null)
      return
    }
    if (!live) {
      setDeepLink({ path: resolvedParam, status: 'not_found' })
      return
    }
    let cancelled = false
    setDeepLink({ path: resolvedParam, status: 'loading' })
    void docSync.loadOnDemand(resolvedParam).then((status) => {
      if (cancelled) return
      setDeepLink({ path: resolvedParam, status })
    })
    return () => { cancelled = true }
  }, [live, resolvedParam, cur, deepLinkRetry])

  const projectBotIds = useMemo(() => collectProjectBotIds(liveProjects.data), [liveProjects.data])
  const matchedProject = useMemo(() => {
    if (!live || !curPath || curIsFolder) return undefined
    const normCur = normalizeProjectDocPath(curPath)
    if (!normCur) return undefined
    let best: { p: ProjectView; len: number } | undefined
    for (const p of liveProjects.data) {
      if (p.status === 'archived' || !p.docPath) continue
      const np = normalizeProjectDocPath(p.docPath)
      if (!np) continue
      const nd = projectDirOf(np)
      if (normCur === np || normCur === nd || (nd && normCur.startsWith(nd + '/'))) {
        const score = nd.length || np.length
        if (!best || score > best.len || (score === best.len && p.id < best.p.id)) best = { p, len: score }
      }
    }
    return best?.p
  }, [live, curPath, curIsFolder, liveProjects.data])

  const matchedProjectSessions = useMemo(() => {
    if (!matchedProject) return []
    return liveSessions.data
      .filter((s) => s.projectId === matchedProject.id && s.state !== 'archived' && !projectBotIds.has(s.agentId) && s.id !== matchedProject.botSessionId)
      .sort((a, b) => b.lastAt.localeCompare(a.lastAt))
  }, [matchedProject, liveSessions.data, projectBotIds])

  const openProjectNewSession = useCallback((p: ProjectView) => {
    const candidates = liveAgents.data.filter((a) => isDeviceExecutionAgent(a, p.deviceId, projectBotIds))
    const preferred = p.defaultAgentId
      ? candidates.find((a) => matchesProjectDefaultAgent(a.id, p.defaultAgentId) || a.id === uiAgentId(p.deviceId, p.defaultAgentId!))
      : undefined
    const target = preferred ?? candidates[0]
    if (target) {
      go('chat', draftParamOf(target.id, p.id))
      return
    }
    go('chat', `project:${p.id}`)
  }, [liveAgents.data, projectBotIds, go])

  const revertRevision = useCallback(async (changesetId: string) => {
    if (!live || !changesetId) return
    try {
      const ok = await docSync.revert(changesetId, '')
      if (ok) {
        toast(t('projects.docs.undoneToast'), { tone: 'ok' })
        if (curPath) {
          const r = await hubClient.get<{ revisions: ApiRevision[] }>(`/api/v1/docs/revisions/${encodeURIComponent(curPath)}`, { query: { limit: 30 } }).catch(() => null)
          if (r) setLiveRevs((m) => ({ ...m, [curPath]: r.revisions }))
        }
      }
    } catch (e) {
      const code = e instanceof Error && 'code' in e ? String((e as { code: unknown }).code) : 'E_NETWORK'
      toast(t('projects.docs.undoFailed', { code: errText(t, code) }), { tone: 'danger' })
    }
  }, [live, curPath, t, toast])

  const fetchRevisionBody = useCallback(async (path: string, rev: Revision): Promise<string | null> => {
    if (rev.body !== undefined) return rev.body
    if (!live || rev.revision === undefined) return null
    const doc = await docBackend().get(path, { revision: rev.revision })
    return doc?.body ?? null
  }, [live])

  const restoreRevision = useCallback(async (f: Flat, restoredBody: string, rev: Revision) => {
    const prevBody = bodyOf(f)
    try {
      putDocumentBody(f.node.path, restoredBody, { updatedAt: localIso(currentTime()), by: 'human' })
      setMetaEdits((m) => ({ ...m, [f.node.path]: { by: 'human', ago: 0 } }))
      if (!live) {
        setLocalHistory((prev) => {
          const list = prev[f.node.path] ?? []
          const nextRevNum = (list[0]?.revision ?? 1) + 1
          return {
            ...prev,
            [f.node.path]: [
              { by: t('common.you'), agent: false, ago: 0, at: currentTime().toISOString(), summary: `${t('docs.rev.edited')} · #${nextRevNum}`, revision: nextRevNum, body: prevBody },
              ...list,
            ].slice(0, 20),
          }
        })
      }
      const labelRev = rev.revision ?? 1
      toast(t('docs.hist.restored', { rev: labelRev }), {
        tone: 'ok',
        undo: () => { putDocumentBody(f.node.path, prevBody, { updatedAt: localIso(currentTime()), by: 'human' }) },
      })
      if (live) {
        const r = await hubClient.get<{ revisions: ApiRevision[] }>(`/api/v1/docs/revisions/${encodeURIComponent(f.node.path)}`, { query: { limit: 30 } }).catch(() => null)
        if (r) setLiveRevs((m) => ({ ...m, [f.node.path]: r.revisions }))
      }
    } catch (e) {
      const code = e instanceof Error && 'code' in e ? String((e as { code: unknown }).code) : 'E_NETWORK'
      toast(t('docs.hist.restoreFailed', { reason: errText(t, code) }), { tone: 'danger' })
    }
  }, [bodyOf, live, putDocumentBody, t, toast])

  const canCreateMissingPath = useCallback((rawPath: string): string | null => {
    const clean = normalizeDocTarget(rawPath)
    if (!clean) return null
    if (clean === 'system' || clean.startsWith('system/') || clean === 'sealed' || clean.startsWith('sealed/') || isGuidePath(clean)) return null
    return clean
  }, [])

  const createMissingDoc = useCallback((rawPath: string) => {
    const clean = canCreateMissingPath(rawPath)
    if (!clean) {
      toast(t('docs.notFound.createFailed'), { tone: 'danger' })
      return
    }
    const title = baseNameOf(clean).replace(/\.md$/i, '') || t('docs.untitled')
    const body = `---\ntype: note\ncreated: ${ymd(0)}\n---\n# ${title}\n\n`
    movedPathsRef.current.delete(clean)
    deletedPathsRef.current.delete(clean)
    editorKeyRef.current.set(clean, `new:${++editorKeySeqRef.current}`)
    putDocumentBody(clean, body, { updatedAt: localIso(currentTime()), by: 'human' })
    expandAncestors(clean)
    toast(t('docs.notFound.created', { path: clean }), { tone: 'ok' })
    go('docs', clean)
  }, [canCreateMissingPath, expandAncestors, go, putDocumentBody, t, toast])

  // Auto-reveal active document in sidebar tree whenever selection changes
  useEffect(() => {
    if (curPath) {
      revealInTree(curPath)
      recordRecentDocVisit(curPath)
    }
  }, [curPath, revealInTree])

  useEffect(() => {
    if (!live || curPath === undefined || curIsFolder) return
    let cancelled = false
    const load = async (): Promise<void> => {
      try {
        const r = await hubClient.get<{ revisions: ApiRevision[] }>(`/api/v1/docs/revisions/${encodeURIComponent(curPath)}`, { query: { limit: 30 } })
        if (!cancelled) setLiveRevs((m) => ({ ...m, [curPath]: r.revisions }))
      } catch { /* ignore */ }
      try {
        const a = await hubClient.get<{ access: AgentAccess }>('/api/v1/doc-access', { query: { path: curPath } })
        if (!cancelled) setLiveAccess((m) => ({ ...m, [curPath]: a.access }))
      } catch { /* ignore */ }
    }
    void load()
    return () => { cancelled = true }
  }, [live, curPath, curUpdated, curIsFolder])

  /* ---------- active directory for 1-click creation ---------- */
  const activeCreateDir = useCallback((): string => {
    if (cur) {
      const p = cur.node.path
      if (p === 'system' || p.startsWith('system/') || p === 'calendar' || p.startsWith('calendar/')) {
        return byPath.has('knowledge') ? 'knowledge' : byPath.has('notes') ? 'notes' : byPath.has('inbox') ? 'inbox' : ''
      }
      if (cur.node.type === 'folder') return cur.node.virtual ? 'journal' : p
      if (p === 'memory') return byPath.has('knowledge') ? 'knowledge' : byPath.has('inbox') ? 'inbox' : ''
      return parentDirOf(p)
    }
    return byPath.has('knowledge') ? 'knowledge' : byPath.has('notes') ? 'notes' : byPath.has('inbox') ? 'inbox' : ''
  }, [cur, byPath])

  /* ---------- 1-click in-place document creation ---------- */
  const createDocIn = useCallback((targetParent: string, templateId?: TemplateId) => {
    const parent = targetParent.trim().replace(/^\/+|\/+$/g, '')
    setCtxMenu(null)
    if (parent === 'journal' && !templateId) {
      openDaily(currentTime())
      return
    }
    if (templateId === 'daily' && (parent === '' || parent === 'journal')) {
      openDaily(currentTime())
      return
    }
    const nowDate = currentTime()
    const defaultTitle = t('docs.untitled')
    const isHtml = templateId === 'html'
    const path = isHtml
      ? uniqueHtmlPath(parent, defaultTitle, takenPaths, defaultTitle)
      : uniqueDocPath(parent, defaultTitle, takenPaths, defaultTitle)
    const body = templateId
      ? templateById(templateId).body(defaultTitle, ymd(0))
      : `---\ntype: note\ncreated: ${ymd(0)}\n---\n# ${defaultTitle}\n\n`
    movedPathsRef.current.delete(path)
    deletedPathsRef.current.delete(path)
    if (!isHtml) editorKeyRef.current.set(path, `new:${++editorKeySeqRef.current}`)
    putDocumentBody(path, body, { updatedAt: localIso(nowDate), by: 'human' })
    if (!isHtml) {
      autoRenamePaths.current.add(path)
      setJustCreatedPath(path)
    }
    if (parent) {
      setOpen((prev) => {
        const next = new Set(prev)
        const segs = parent.split('/')
        for (let i = 1; i <= segs.length; i++) next.add(segs.slice(0, i).join('/'))
        return next
      })
    }
    go('docs', path)
  }, [t, takenPaths, putDocumentBody, openDaily, go])

  const createDocWithTitle = useCallback((rawTitle: string) => {
    const title = rawTitle.trim() || t('docs.untitled')
    const parent = activeCreateDir()
    const path = uniqueDocPath(parent, title, takenPaths, t('docs.untitled'))
    const body = `---\ntype: note\ncreated: ${ymd(0)}\n---\n# ${title}\n\n`
    movedPathsRef.current.delete(path)
    deletedPathsRef.current.delete(path)
    editorKeyRef.current.set(path, `new:${++editorKeySeqRef.current}`)
    putDocumentBody(path, body, { updatedAt: localIso(currentTime()), by: 'human' })
    if (parent) expandAncestors(path)
    go('docs', path)
  }, [activeCreateDir, expandAncestors, go, putDocumentBody, t, takenPaths])

  const triggerHtmlUpload = useCallback((dir: string) => {
    setCtxMenu(null)
    htmlUploadDirRef.current = dir.trim().replace(/^\/+|\/+$/g, '')
    htmlInputRef.current?.click()
  }, [])

  const handleHtmlFilesPicked = useCallback(async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return
    const filesArr = Array.from(fileList).filter((f) => /\.html?$/i.test(f.name) || f.type === 'text/html')
    if (filesArr.length === 0) return
    const parent = htmlUploadDirRef.current || activeCreateDir()
    const taken = new Set(takenPaths)
    let lastPath: string | null = null
    for (const file of filesArr) {
      try {
        const text = await file.text()
        const path = uniqueHtmlPath(parent, file.name, taken, t('docs.untitled'))
        taken.add(path)
        putDocumentBody(path, text, { updatedAt: localIso(currentTime()), by: 'human' })
        setMetaEdits((m) => ({ ...m, [path]: { by: 'human', ago: 0 } }))
        lastPath = path
      } catch (err) {
        toast(t('docs.html.uploadFailed', { reason: err instanceof Error ? err.message : String(err) }), { tone: 'danger' })
      }
    }
    if (lastPath) {
      if (parent) expandAncestors(lastPath)
      toast(t('docs.html.uploaded', { n: filesArr.length }), { tone: 'ok' })
      go('docs', lastPath)
    }
  }, [activeCreateDir, takenPaths, t, putDocumentBody, expandAncestors, toast, go])

  /** Apply a template strictly in-place (keeps exact same path & directory, preserves typed H1). */
  const applyTemplateInPlace = useCallback((f: Flat, tpl: DocTemplate) => {
    const currentBody = edits[f.node.path] ?? bodyOf(f)
    const h1 = extractH1(currentBody) || f.node.title || t('docs.untitled')
    const next = tpl.body(h1, ymd(0))
    putDocumentBody(f.node.path, next, { updatedAt: localIso(currentTime()), by: 'human' })
    setMetaEdits((m) => ({ ...m, [f.node.path]: { by: 'human', ago: 0 } }))
  }, [edits, bodyOf, putDocumentBody, t])

  /** First H1 edit on a newly created untitled doc silently renames its file in-place to match the title. */
  const handleTitleCommit = useCallback(async (docPath: string, newTitle: string) => {
    if (!autoRenamePaths.current.has(docPath)) return
    autoRenamePaths.current.delete(docPath)
    setJustCreatedPath((prev) => (prev === docPath ? null : prev))
    const trimmed = newTitle.trim()
    if (!trimmed || trimmed === t('docs.untitled')) return
    const parent = parentDirOf(docPath)
    const others = new Set([...takenPaths].filter((p) => p !== docPath))
    const target = uniqueDocPath(parent, trimmed, others, t('docs.untitled'))
    if (target === docPath) return
    if (live) await waitForDocIdle(docPath)
    movingPathsRef.current.add(docPath)
    let res: Awaited<ReturnType<typeof moveDoc>>
    try {
      res = await moveDoc(docPath, target, 'doc')
    } finally {
      movingPathsRef.current.delete(docPath)
    }
    const buffered = pendingMoveSavesRef.current.get(docPath)
    pendingMoveSavesRef.current.delete(docPath)
    if (res.ok) {
      const stableKey = editorKeyRef.current.get(docPath) ?? docPath
      editorKeyRef.current.delete(docPath)
      editorKeyRef.current.set(target, stableKey)
      recordMovedPath(docPath, target)
      for (const m of res.moved ?? []) recordMovedPath(m.from, m.to)
      go('docs', target)
      if (buffered !== undefined) {
        putDocumentBody(target, buffered, { updatedAt: localIso(currentTime()), by: 'human' })
        setMetaEdits((m) => ({ ...m, [target]: { by: 'human', ago: 0 } }))
      }
    } else if (buffered !== undefined) {
      putDocumentBody(docPath, buffered, { updatedAt: localIso(currentTime()), by: 'human' })
      setMetaEdits((m) => ({ ...m, [docPath]: { by: 'human', ago: 0 } }))
    }
  }, [live, t, takenPaths, moveDoc, recordMovedPath, go, putDocumentBody])

  /* ---------- inline new folder ---------- */
  const startNewFolder = useCallback((parentDir: string) => {
    const clean = parentDir.trim().replace(/^\/+|\/+$/g, '')
    setCtxMenu(null)
    setRenamingTarget(null)
    if (clean) {
      setOpen((prev) => {
        const next = new Set(prev)
        const segs = clean.split('/')
        for (let i = 1; i <= segs.length; i++) next.add(segs.slice(0, i).join('/'))
        return next
      })
    }
    setCreatingFolderIn(clean)
    setNewFolderName('')
  }, [])

  const commitNewFolder = useCallback(async () => {
    if (creatingFolderIn === null) return
    const name = newFolderName.trim()
    const parent = creatingFolderIn
    setCreatingFolderIn(null)
    setNewFolderName('')
    if (!name) return
    const target = uniqueDocPath(parent, name, takenFolderPaths, 'folder')
    const res = await createFolder(target)
    if (res.ok) {
      toast(t('docs.toast.folderCreated', { name: baseNameOf(target) }), { tone: 'ok' })
      if (parent) expandAncestors(target)
      setOpen((prev) => new Set(prev).add(target))
    } else {
      toast(t('docs.toast.folderFail', { reason: res.message ?? res.code ?? 'error' }), { tone: 'danger' })
    }
  }, [creatingFolderIn, newFolderName, takenFolderPaths, createFolder, toast, t, expandAncestors])

  /* ---------- inline rename (atomic move + wikilink rewrite) ---------- */
  const startRename = useCallback((node: DocNode) => {
    setCtxMenu(null)
    setCreatingFolderIn(null)
    setRenamingTarget({ path: node.path, isFolder: node.type === 'folder' })
    setRenameValue(node.type === 'folder' ? baseNameOf(node.path) : node.title)
  }, [])

  const commitRename = useCallback(async () => {
    const rt = renamingTarget
    const nextName = renameValue.trim()
    setRenamingTarget(null)
    setRenameValue('')
    if (!rt || !nextName) return
    const { path, isFolder } = rt
    const f = isFolder ? folderByPath.get(path) : docByPath.get(path)
    if (!f) return
    const parent = parentDirOf(path)
    const htmlDoc = !isFolder && isHtmlDocPath(path)
    const htmlExt = htmlDoc ? (/\.htm$/i.test(path) ? '.htm' : '.html') : ''
    const displayTitle = htmlDoc ? nextName.replace(/\.html?$/i, '').trim() || nextName : nextName
    const baseFallback = htmlDoc ? baseNameOf(path).replace(/\.html?$/i, '') : baseNameOf(path)
    const seg = readableSegment(displayTitle, baseFallback) + htmlExt
    const target = parent ? `${parent}/${seg}` : seg

    if (isFolder) {
      if (target === path) return
      const res = await moveDoc(path, target, 'folder')
      if (res.ok) {
        recordMovedPath(path, target)
        for (const m of res.moved ?? []) recordMovedPath(m.from, m.to)
        const nLinks = res.updatedLinks?.length ?? 0
        toast(nLinks > 0 ? t('docs.toast.movedLinks', { to: target, n: nLinks }) : t('docs.rename.done'), {
          tone: 'ok',
          ...(res.changesetId ? { undo: () => { void docSync.revert(res.changesetId!, '') } } : {}),
        })
        if (curPath?.startsWith(path + '/')) go('docs', `${target}${curPath.slice(path.length)}`)
        else if (curPath === path && !docByPath.has(path)) go('docs', target)
      } else {
        toast(t('docs.toast.moveFail', { reason: res.message ?? res.code ?? 'error' }), { tone: 'danger' })
      }
      return
    }

    // Document rename: move path if slug changed, and update H1 / HTML <title>
    let finalPath = path
    if (target !== path) {
      if (live) await waitForDocIdle(path)
      const res = await moveDoc(path, target, 'doc')
      if (!res.ok) {
        toast(t('docs.toast.moveFail', { reason: res.message ?? res.code ?? 'error' }), { tone: 'danger' })
        return
      }
      finalPath = target
      recordMovedPath(path, target)
      for (const m of res.moved ?? []) recordMovedPath(m.from, m.to)
      const nLinks = res.updatedLinks?.length ?? 0
      toast(nLinks > 0 ? t('docs.toast.movedLinks', { to: target, n: nLinks }) : t('docs.rename.done'), {
        tone: 'ok',
        ...(res.changesetId ? { undo: () => { void docSync.revert(res.changesetId!, '') } } : {}),
      })
    } else {
      toast(t('docs.rename.done'), { tone: 'ok' })
    }
    const curB = edits[finalPath] ?? edits[path] ?? bodyOf(f)
    const nextB = htmlDoc ? replaceHtmlTitle(curB, displayTitle) : replaceH1(curB, nextName)
    if (nextB !== curB) putDocumentBody(finalPath, nextB, { updatedAt: localIso(currentTime()), by: 'human' })
    if (curPath === path && finalPath !== path) go('docs', finalPath)
  }, [live, renamingTarget, renameValue, folderByPath, docByPath, moveDoc, recordMovedPath, toast, t, curPath, go, edits, bodyOf, putDocumentBody])

  /* ---------- drag & drop move / sibling reorder (real filesystem: drop-into folders only) ---------- */
  const handleDropMove = useCallback(async (srcPath: string, srcIsFolder: boolean, targetPath: string, targetIsFolder: boolean, pos: 'into' | 'before' | 'after') => {
    const src = srcIsFolder ? folderByPath.get(srcPath) : docByPath.get(srcPath)
    const tgt = targetIsFolder ? folderByPath.get(targetPath) : docByPath.get(targetPath)
    if (!src || !tgt) return

    const desiredParent = pos === 'into' && targetIsFolder ? targetPath : parentDirOf(targetPath)
    const srcParent = parentDirOf(srcPath)
    let currentSrcPath = srcPath

    // 1. Move path if changing parent directory
    if (desiredParent !== srcParent) {
      const base = baseNameOf(srcPath)
      const dest = desiredParent ? `${desiredParent}/${base}` : base
      if (dest !== srcPath) {
        if (live && !srcIsFolder) await waitForDocIdle(srcPath)
        const res = await moveDoc(srcPath, dest, srcIsFolder ? 'folder' : 'doc')
        if (!res.ok) {
          toast(t('docs.toast.moveFail', { reason: res.message ?? res.code ?? 'error' }), { tone: 'danger' })
          return
        }
        currentSrcPath = dest
        recordMovedPath(srcPath, dest)
        for (const m of res.moved ?? []) recordMovedPath(m.from, m.to)
        const nLinks = res.updatedLinks?.length ?? 0
        toast(nLinks > 0 ? t('docs.toast.movedLinks', { to: dest, n: nLinks }) : t('docs.toast.moved', { to: dest }), {
          tone: 'ok',
          ...(res.changesetId ? { undo: () => { void docSync.revert(res.changesetId!, '') } } : {}),
        })
        if (desiredParent) expandAncestors(dest)
        if (srcIsFolder) {
          if (curPath?.startsWith(srcPath + '/')) go('docs', `${dest}${curPath.slice(srcPath.length)}`)
          else if (curPath === srcPath && !docByPath.has(srcPath)) go('docs', dest)
        } else if (curPath === srcPath) {
          go('docs', dest)
        }
      }
    }

    // 2. Sibling reorder (local folderOrder index supports both .md & .html; writes AT MOST 1 moved .md frontmatter)
    if ((pos === 'before' || pos === 'after') && !srcIsFolder) {
      const parentNode = desiredParent ? folderByPath.get(desiredParent)?.node : undefined
      const siblings = (parentNode ? (parentNode.children ?? []) : docsShaped)
        .filter((c) => c.type !== 'folder' && !isGuidePath(c.path) && c.path !== currentSrcPath)
      const tgtIdx = siblings.findIndex((c) => c.path === targetPath)
      if (tgtIdx >= 0) {
        const insertAt = pos === 'before' ? tgtIdx : tgtIdx + 1
        const ordered = [...siblings]
        ordered.splice(insertAt, 0, { ...src.node, path: currentSrcPath })
        const entries = ordered.map((n) => {
          const isHtml = isHtmlDocPath(n.path)
          const b = edits[n.path] ?? (live ? undefined : BODIES[lang][n.path])
          return { path: n.path, isHtml, frontmatterOrder: isHtml ? undefined : orderFromBody(b) }
        })
        const { folderOrder, singleFrontmatterWrite } = computeMinimalSiblingOrder(entries, currentSrcPath)
        setFolderOrderMap((prev) => {
          const next = { ...prev, [desiredParent]: folderOrder }
          saveFolderOrderMap(next)
          return next
        })
        if (singleFrontmatterWrite) {
          const body = edits[singleFrontmatterWrite.path] ?? (live ? undefined : BODIES[lang][singleFrontmatterWrite.path])
          if (body) {
            putDocumentBody(
              singleFrontmatterWrite.path,
              setFrontmatterField(body, 'order', String(singleFrontmatterWrite.order)),
              { updatedAt: localIso(currentTime()), by: 'human' },
            )
          }
        }
        if (desiredParent === srcParent) toast(t('docs.toast.reordered'))
      }
    }
  }, [folderByPath, docByPath, moveDoc, recordMovedPath, toast, t, expandAncestors, curPath, go, docsShaped, edits, live, lang, putDocumentBody])

  const moveNodeToFolder = useCallback(async (node: DocNode, destFolder: string) => {
    const isFolder = node.type === 'folder'
    const srcParent = parentDirOf(node.path)
    if (destFolder === srcParent) return
    const base = baseNameOf(node.path)
    const dest = destFolder ? `${destFolder}/${base}` : base
    if (dest === node.path) return
    if (isFolder && (destFolder === node.path || destFolder.startsWith(node.path + '/'))) return
    if (live && !isFolder) await waitForDocIdle(node.path)
    const res = await moveDoc(node.path, dest, isFolder ? 'folder' : 'doc')
    if (!res.ok) {
      toast(t('docs.toast.moveFail', { reason: res.message ?? res.code ?? 'error' }), { tone: 'danger' })
      return
    }
    recordMovedPath(node.path, dest)
    for (const m of res.moved ?? []) recordMovedPath(m.from, m.to)
    const nLinks = res.updatedLinks?.length ?? 0
    toast(nLinks > 0 ? t('docs.toast.movedLinks', { to: dest, n: nLinks }) : t('docs.toast.moved', { to: dest }), {
      tone: 'ok',
      ...(res.changesetId ? { undo: () => { void docSync.revert(res.changesetId!, '') } } : {}),
    })
    if (destFolder) expandAncestors(dest)
    if (isFolder) {
      if (curPath?.startsWith(node.path + '/')) go('docs', `${dest}${curPath.slice(node.path.length)}`)
      else if (curPath === node.path && !docByPath.has(node.path)) go('docs', dest)
    } else if (curPath === node.path) {
      go('docs', dest)
    }
  }, [live, moveDoc, recordMovedPath, toast, t, expandAncestors, curPath, go, docByPath])

  const handleDropToRoot = useCallback(async (payload: DocTreeDragPayload) => {
    const src = payload.isFolder ? folderByPath.get(payload.path) : docByPath.get(payload.path)
    if (!src) return
    if (!parentDirOf(payload.path)) return
    await moveNodeToFolder(src.node, '')
  }, [folderByPath, docByPath, moveNodeToFolder])

  const duplicateDoc = useCallback((node: DocNode) => {
    setCtxMenu(null)
    if (node.type === 'folder') return
    const f = byPath.get(node.path)
    if (!f) return
    const body = bodyOf(f)
    const parent = parentDirOf(node.path)
    const htmlDoc = isHtmlDocPath(node.path)
    const suffix = lang === 'zh' ? '副本' : 'Copy'
    const copyTitle = `${node.title} ${suffix}`
    const target = htmlDoc
      ? uniqueHtmlPath(parent, `${copyTitle}.html`, takenPaths, 'page')
      : uniqueDocPath(parent, copyTitle, takenPaths, 'note')
    const nextBody = htmlDoc ? replaceHtmlTitle(body, copyTitle) : replaceH1(body, copyTitle)
    putDocumentBody(target, nextBody, { updatedAt: localIso(currentTime()), by: 'human' })
    toast(t('docs.toast.duplicated', { name: copyTitle }), { tone: 'ok' })
    openDoc(target)
  }, [byPath, bodyOf, lang, takenPaths, putDocumentBody, toast, t, openDoc])

  const exportDoc = useCallback((node: DocNode) => {
    setCtxMenu(null)
    if (node.type === 'folder') return
    const f = byPath.get(node.path)
    if (!f) return
    const body = bodyOf(f)
    const filename = isHtmlDocPath(node.path)
      ? (baseNameOf(node.path).endsWith('.htm') || baseNameOf(node.path).endsWith('.html') ? baseNameOf(node.path) : `${node.title}.html`)
      : exportMarkdownFilename(node.path, node.title)
    downloadMarkdownFile(filename, body)
    toast(t('docs.toast.exported', { name: filename }), { tone: 'ok' })
  }, [byPath, bodyOf, toast, t])

  const handleRefreshDocs = useCallback(async () => {
    if (live) {
      await docSync.hydrate()
    } else {
      await new Promise((r) => window.setTimeout(r, 220))
    }
    toast(t('docs.ptr.done'), { tone: 'ok' })
  }, [live, toast, t])

  const startRenameSmart = useCallback((node: DocNode) => {
    setCtxMenu(null)
    if (phone && !drawer) {
      setMobileRenameTarget(node)
      setMobileRenameValue(node.type === 'folder' ? baseNameOf(node.path) : node.title)
      return
    }
    startRename(node)
  }, [phone, drawer, startRename])

  const commitMobileRename = useCallback(async () => {
    const node = mobileRenameTarget
    const nextName = mobileRenameValue.trim()
    setMobileRenameTarget(null)
    setMobileRenameValue('')
    if (!node || !nextName) return
    const isFolder = node.type === 'folder'
    const f = isFolder ? folderByPath.get(node.path) : docByPath.get(node.path)
    if (!f) return
    const parent = parentDirOf(node.path)
    const htmlDoc = !isFolder && isHtmlDocPath(node.path)
    const htmlExt = htmlDoc ? (/\.htm$/i.test(node.path) ? '.htm' : '.html') : ''
    const displayTitle = htmlDoc ? nextName.replace(/\.html?$/i, '').trim() || nextName : nextName
    const baseFallback = htmlDoc ? baseNameOf(node.path).replace(/\.html?$/i, '') : baseNameOf(node.path)
    const seg = readableSegment(displayTitle, baseFallback) + htmlExt
    const target = parent ? `${parent}/${seg}` : seg
    if (isFolder) {
      if (target === node.path) return
      const res = await moveDoc(node.path, target, 'folder')
      if (res.ok) {
        recordMovedPath(node.path, target)
        toast(t('docs.rename.done'), { tone: 'ok' })
      } else {
        toast(t('docs.toast.moveFail', { reason: res.message ?? res.code ?? 'error' }), { tone: 'danger' })
      }
      return
    }
    let finalPath = node.path
    if (target !== node.path) {
      if (live) await waitForDocIdle(node.path)
      const res = await moveDoc(node.path, target, 'doc')
      if (!res.ok) {
        toast(t('docs.toast.moveFail', { reason: res.message ?? res.code ?? 'error' }), { tone: 'danger' })
        return
      }
      finalPath = target
      recordMovedPath(node.path, target)
      toast(t('docs.rename.done'), { tone: 'ok' })
    } else {
      toast(t('docs.rename.done'), { tone: 'ok' })
    }
    const curB = edits[finalPath] ?? edits[node.path] ?? bodyOf(f)
    const nextB = htmlDoc ? replaceHtmlTitle(curB, displayTitle) : replaceH1(curB, nextName)
    if (nextB !== curB) putDocumentBody(finalPath, nextB, { updatedAt: localIso(currentTime()), by: 'human' })
    if (curPath === node.path && finalPath !== node.path) go('docs', finalPath)
  }, [mobileRenameTarget, mobileRenameValue, folderByPath, docByPath, moveDoc, recordMovedPath, toast, t, live, edits, bodyOf, putDocumentBody, curPath, go])

  /* ---------- open / create folder AGENTS.md rules ---------- */
  const openFolderRules = useCallback((folderPath: string) => {
    setCtxMenu(null)
    const guidePath = folderPath ? `${folderPath}/AGENTS.md` : 'AGENTS.md'
    if (!byPath.has(guidePath)) {
      const label = byPath.get(folderPath)?.node.title ?? folderPath
      const body = templateById('guide').body(lang === 'zh' ? `${label} 目录规则` : `${label} Rules`, ymd(0))
      putDocumentBody(guidePath, body, { updatedAt: localIso(currentTime()), by: 'human' })
    }
    openDoc(guidePath)
  }, [byPath, lang, putDocumentBody, openDoc])

  /* ---------- pin / copy link / delete ---------- */
  const togglePinDoc = useCallback((node: DocNode) => {
    setCtxMenu(null)
    if (isHtmlDocPath(node.path)) return
    const f = byPath.get(node.path)
    if (!f) return
    const body = bodyOf(f)
    const fm = parseFrontmatter(body)
    const currentlyPinned = fm && 'fields' in fm && fm.fields.pinned === 'true'
    const next = setFrontmatterField(body, 'pinned', currentlyPinned ? undefined : 'true')
    putDocumentBody(node.path, next, { updatedAt: localIso(currentTime()), by: 'human' })
    toast(t(currentlyPinned ? 'docs.toast.unpinned' : 'docs.toast.pinned'), { tone: 'ok' })
  }, [byPath, bodyOf, putDocumentBody, toast, t])

  const copyWikilink = useCallback((node: DocNode) => {
    setCtxMenu(null)
    const link = `[[${node.path}]]`
    void navigator.clipboard?.writeText(link).catch(() => {})
    toast(t('docs.toast.linkCopied', { path: node.path }))
  }, [toast, t])

  const requestDelete = useCallback((node: DocNode) => {
    setCtxMenu(null)
    const prefix = `${node.path}/`
    const childCount = node.type === 'folder' ? files.filter((f) => f.node.path.startsWith(prefix)).length : 0
    setDeleteTarget({ node, childCount })
  }, [files])

  const confirmDelete = useCallback(async () => {
    if (!deleteTarget) return
    const { node } = deleteTarget
    setDeleteTarget(null)
    const prefix = `${node.path}/`
    if (node.type === 'folder') {
      const folderDocs = files.filter((f) => f.node.path.startsWith(prefix)).map((f) => f.node.path)
      const res = await deleteFolder(node.path, true)
      if (res.ok) {
        deletedPathsRef.current.add(node.path)
        for (const fp of folderDocs) deletedPathsRef.current.add(fp)
        setWs((prev) => removeWorkspacePath(prev, node.path))
        toast(t('docs.toast.folderDeleted', { name: node.title }), {
          tone: 'ok',
          ...(res.changesetId ? { undo: () => { void docSync.revert(res.changesetId!, '') } } : {}),
        })
        if (curPath?.startsWith(prefix) || (curPath === node.path && !docByPath.has(node.path))) go('docs', '@home')
      } else {
        toast(t('docs.toast.folderFail', { reason: res.message ?? res.code ?? 'error' }), { tone: 'danger' })
      }
      return
    }
    // Real filesystem: deleting a document deletes ONLY that file, never a sibling directory of the same name
    deletedPathsRef.current.add(node.path)
    editorKeyRef.current.delete(node.path)
    setWs((prev) => removeWorkspacePath(prev, node.path))
    putDocumentBody(node.path, undefined, { updatedAt: localIso(currentTime()), by: 'human' })
    if (curPath === node.path) go('docs', '@home')
    toast(t('docs.delete.done', { name: node.title }))
  }, [deleteTarget, deleteFolder, docByPath, files, putDocumentBody, curPath, go, toast, t])

  /* ---------- context menu positioning ---------- */
  const openCtxAt = useCallback((x: number, y: number, node: DocNode) => {
    setCtxMenu({ x: Math.min(x, window.innerWidth - 230), y: Math.min(y, window.innerHeight - 320), node, showTpl: false })
  }, [])
  const openCtxMouse = useCallback((e: React.MouseEvent, node: DocNode) => {
    openCtxAt(e.clientX + 4, e.clientY + 4, node)
  }, [openCtxAt])
  const openCtxBtn = useCallback((e: React.MouseEvent, node: DocNode) => {
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
    openCtxAt(rect.right + 4, rect.top, node)
  }, [openCtxAt])

  useEffect(() => {
    if (!ctxMenu) return
    const close = () => setCtxMenu(null)
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setCtxMenu(null) }
    document.addEventListener('pointerdown', close); document.addEventListener('keydown', esc)
    return () => { document.removeEventListener('pointerdown', close); document.removeEventListener('keydown', esc) }
  }, [ctxMenu])

  /* ---------- sidebar resize drag ---------- */
  const startResize = useCallback((e: React.MouseEvent) => {
    e.preventDefault()
    const startX = e.clientX
    const startW = sideWidth
    document.body.style.cursor = 'col-resize'
    document.body.style.userSelect = 'none'
    const onMove = (ev: MouseEvent) => {
      const next = Math.max(200, Math.min(420, startW + (ev.clientX - startX)))
      setSideWidth(next)
    }
    const onUp = () => {
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }, [sideWidth])

  /* ---------- keyboard shortcuts: Cmd+O quick switcher, / search, Cmd+\ sidebar toggle ---------- */
  useEffect(() => {
    if (!onActive) return
    const k = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'o') {
        e.preventDefault()
        e.stopImmediatePropagation()
        setQsOpen((v) => !v)
        return
      }
      if ((e.metaKey || e.ctrlKey) && e.key === '\\') {
        e.preventDefault()
        setSideCollapsed((v) => !v)
        return
      }
      const el = e.target as HTMLElement
      const typing = el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable
      if (e.key === 'F2' && !typing && !e.metaKey && !e.ctrlKey && !e.altKey && cur && !isGuidePath(cur.node.path) && cur.node.zone !== 'system' && !CORE_DIR_SET.has(cur.node.path)) {
        e.preventDefault()
        e.stopImmediatePropagation()
        if (sideCollapsed) setSideCollapsed(false)
        startRenameSmart(cur.node)
        return
      }
      if (e.key === '/' && !typing && !e.metaKey && !e.ctrlKey && !e.altKey && searchRef.current) {
        e.preventDefault(); e.stopImmediatePropagation()
        if (sideCollapsed) setSideCollapsed(false)
        window.requestAnimationFrame(() => searchRef.current?.focus())
      }
    }
    window.addEventListener('keydown', k, true)
    return () => window.removeEventListener('keydown', k, true)
  }, [onActive, sideCollapsed, setSideCollapsed, cur, startRenameSmart])

  const parsedRouteQuery = useMemo(() => parseRouteQuery(query), [query])
  const routeTargetLine = useMemo(() => {
    const raw = parsedRouteQuery.get('line')
    if (!raw) return undefined
    const n = Number(raw)
    return Number.isInteger(n) && n >= 1 ? n : undefined
  }, [parsedRouteQuery])
  const routeTargetQuery = parsedRouteQuery.get('q') ?? undefined
  const targetNonceRef = useRef(0)
  const routeTargetNonce = useMemo(() => {
    if (!routeTargetLine) return 0
    targetNonceRef.current += 1
    return targetNonceRef.current
  }, [param, query, routeTargetLine])

  useEffect(() => {
    if (!routeTargetLine) readRef.current?.scrollTo({ top: 0 })
    setQ('')
    setHtmlScrollHeading(null)
    setProjectLogExpanded(false)
    if (param) setSeen((s) => (s.has(param) ? s : new Set(s).add(param)))
  }, [param, routeTargetLine])
  useEffect(() => {
    if (!drawer || !onActive) return
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') setDrawer(false) }
    window.addEventListener('keydown', k)
    return () => window.removeEventListener('keydown', k)
  }, [drawer, onActive])

  /* ---------- document state & search ---------- */
  const isDoc = !!cur && cur.node.type !== 'folder'
  const curBody = cur ? bodyOf(cur) : ''
  const backlinks = useMemo(() => {
    if (!cur) return []
    return files.filter((f) => f.node.path !== cur.node.path && [...bodyOf(f).matchAll(/\[\[([^\]|]+)/g)].some((m) => resolve(m[1].trim())?.path === cur.node.path))
  }, [cur, files, bodyOf, resolve])

  const localHits = useMemo<Hit[]>(() => {
    const s = q.trim().toLowerCase(); if (!s) return []
    const out: (Hit & { score: number })[] = []
    for (const f of visibleFiles) {
      const inTitle = f.node.title.toLowerCase().includes(s)
      const rawBody = bodyOf(f)
      let snippet: Hit['snippet'], line: number | undefined
      if (isHtmlDocPath(f.node.path)) {
        const text = stripHtmlToText(rawBody)
        const idx = text.toLowerCase().indexOf(s)
        if (idx >= 0) {
          snippet = { pre: (idx > 28 ? '…' : '') + text.slice(Math.max(0, idx - 28), idx), hit: text.slice(idx, idx + s.length), post: text.slice(idx + s.length, idx + s.length + 60) }
        }
      } else {
        const fm = parseFrontmatter(rawBody); const start = fm && 'end' in fm ? fm.end + 1 : 0
        const ls = rawBody.split('\n')
        for (let i = start; i < ls.length; i++) {
          const p = plain(ls[i]!); const idx = p.toLowerCase().indexOf(s)
          if (idx >= 0) { snippet = { pre: (idx > 28 ? '…' : '') + p.slice(Math.max(0, idx - 28), idx), hit: p.slice(idx, idx + s.length), post: p.slice(idx + s.length, idx + s.length + 60) }; line = i + 1; break }
        }
      }
      if (inTitle || snippet) out.push({ path: f.node.path, title: f.node.title, type: f.node.type, zone: f.node.zone, inTitle, snippet, line, score: (inTitle ? 2 : 0) + (snippet ? 1 : 0) })
    }
    return out.sort((a, b) => b.score - a.score)
  }, [q, visibleFiles, bodyOf])

  useEffect(() => {
    const trimmed = q.trim()
    if (!live || trimmed.length < 2) {
      setRemoteSearch(null)
      setSearchLoading(false)
      return
    }
    const ctl = new AbortController()
    setSearchLoading(true)
    const timer = setTimeout(() => {
      void hubClient.get<unknown>('/api/v1/docs-search', { query: { q: trimmed, limit: 80 }, signal: ctl.signal })
        .then((raw) => {
          if (ctl.signal.aborted) return
          const res = parseSearchResponse(raw)
          const metaByPath = extractSearchHitMeta(raw)
          const mapped: Hit[] = res.hits
            .filter((h) => !isGuidePath(h.path))
            .map((h) => {
              const node = byPath.get(h.path)?.node
              const meta = metaByPath.get(h.path)
              const title = node?.title ?? h.title ?? baseNameOf(h.path)
              const zone: DocNode['zone'] = node?.zone ?? (h.path.startsWith('sealed/') ? 'sealed' : h.path.startsWith('system/') ? 'system' : 'open')
              return {
                path: h.path,
                title,
                type: node?.type ?? meta?.type ?? 'note',
                zone,
                ...(meta?.audience ? { audience: meta.audience } : {}),
                ...(meta?.displayTier ? { displayTier: meta.displayTier } : {}),
                inTitle: title.toLowerCase().includes(trimmed.toLowerCase()),
                rawSnippet: h.snippet,
                ...(h.line !== undefined ? { line: h.line } : {}),
                matchedBy: h.matchedBy,
                score: h.score ?? h.rank,
              }
            })
          setRemoteSearch({ q: trimmed, hits: mapped, mode: res.mode, ...(res.degradedReason ? { degradedReason: res.degradedReason } : {}) })
        })
        .catch(() => {
          if (!ctl.signal.aborted) setRemoteSearch(null)
        })
        .finally(() => {
          if (!ctl.signal.aborted) setSearchLoading(false)
        })
    }, 200)
    return () => {
      clearTimeout(timer)
      ctl.abort()
    }
  }, [live, q, byPath])

  const trimmedQ = q.trim()
  const activeRemote = live && trimmedQ.length >= 2 && remoteSearch?.q === trimmedQ ? remoteSearch : null
  const rawHits = useMemo(
    () => (activeRemote ? mergeSearchHits(activeRemote.hits, localHits, isGuidePath) : localHits),
    [activeRemote, localHits],
  )
  const { humanHits, hiddenHits } = useMemo(
    () => partitionSearchHits(rawHits, bodyByPath),
    [rawHits, bodyByPath],
  )
  const displayedHits = useMemo(
    () => (showHiddenSearchHits ? [...humanHits, ...hiddenHits] : humanHits),
    [showHiddenSearchHits, humanHits, hiddenHits],
  )

  useEffect(() => {
    setShowHiddenSearchHits(false)
  }, [trimmedQ])

  useEffect(() => {
    setSearchActiveIdx(0)
  }, [trimmedQ, displayedHits.length])

  const handleSearchNavigate = useCallback((action: 'down' | 'up' | 'enter') => {
    if (displayedHits.length === 0) return
    if (action === 'down') {
      setSearchActiveIdx((i) => (i + 1) % displayedHits.length)
      return
    }
    if (action === 'up') {
      setSearchActiveIdx((i) => (i - 1 + displayedHits.length) % displayedHits.length)
      return
    }
    const picked = displayedHits[Math.max(0, Math.min(searchActiveIdx, displayedHits.length - 1))]
    if (picked) openDoc(picked.path, picked.line, trimmedQ)
  }, [displayedHits, searchActiveIdx, openDoc, trimmedQ])

  /* ---------- writes (undoable) ---------- */
  const writeBody = (f: Flat, next: string, msg: string, by: Meta['by'] = 'human') => {
    const p = f.node.path; const prevBody = edits[p]; const prevMeta = metaEdits[p]
    putDocumentBody(p, next); setMetaEdits((m) => ({ ...m, [p]: { by, ago: 0 } }))
    toast(msg, { tone: 'ok', undo: () => {
      putDocumentBody(p, prevBody, { updatedAt: f.node.updatedAt, by: f.node.by })
      setMetaEdits((m) => { const n = { ...m }; if (prevMeta) n[p] = prevMeta; else delete n[p]; return n })
    } })
  }
  const undoAgent = (from: number, to: number, agent: string) => {
    if (!cur) return
    const ls = curBody.split('\n'); ls.splice(from, to - from + 1)
    writeBody(cur, ls.join('\n'), t('docs.toast.agentUndone', { agent }))
  }
  const startEdit = (f: Flat) => {
    if (f.node.zone === 'system' && !sysOk.has(f.node.path)) { setSysAsk(f.node.path); return }
    setAttempted(false); setEditing(f.node.path); setDrafts((d) => (d[f.node.path] === undefined ? { ...d, [f.node.path]: bodyOf(f) } : d))
  }
  const save = (latest?: string) => {
    if (!cur) return
    const draft = latest ?? drafts[cur.node.path] ?? curBody
    setAttempted(true)
    if (validate(draft).length) return
    writeBody(cur, draft, t('docs.toast.saved', { title: cur.node.title }))
    setEditing(null); setDrafts((d) => { const n = { ...d }; delete n[cur.node.path]; return n })
  }
  const saveLive = (f: Flat, next: string) => {
    let targetPath = f.node.path
    for (let hop = 0; hop < 4; hop++) {
      const moved = movedPathsRef.current.get(targetPath)
      if (!moved || moved === targetPath) break
      targetPath = moved
    }
    if (deletedPathsRef.current.has(f.node.path) || deletedPathsRef.current.has(targetPath)) return
    if (movingPathsRef.current.has(targetPath)) {
      pendingMoveSavesRef.current.set(targetPath, next)
      return
    }
    const prevBody = bodyOf(f)
    if (!live && prevBody !== next) {
      setLocalHistory((prev) => {
        const list = prev[targetPath] ?? []
        const last = list[0]
        // Avoid pushing a duplicate snapshot if identical to the top entry.
        if (last?.body === prevBody) return prev
        const nextRevNum = (last?.revision ?? 0) + 1
        return {
          ...prev,
          [targetPath]: [
            { by: t('common.you'), agent: false, ago: 0, at: currentTime().toISOString(), summary: `${t('docs.rev.edited')} · #${nextRevNum}`, revision: nextRevNum, body: prevBody },
            ...list,
          ].slice(0, 20),
        }
      })
    }
    putDocumentBody(targetPath, next, { updatedAt: localIso(currentTime()), by: 'human' })
    setMetaEdits((m) => ({ ...m, [targetPath]: { by: 'human', ago: 0 } }))
  }
  const liveEditable = (f: Flat) => f.node.zone !== 'system' && f.node.zone !== 'sealed'
  const discard = () => { if (!cur) return; setEditing(null); setAttempted(false); setDrafts((d) => { const n = { ...d }; delete n[cur.node.path]; return n }) }
  const isEditing = !!cur && editing === cur.node.path
  const draft = cur ? drafts[cur.node.path] ?? curBody : ''
  const issues = useMemo(() => (isEditing ? validate(draft) : []), [isEditing, draft])

  const ctx: MdCtx = {
    resolve,
    open: openDoc,
    readDocBody: bodyByPath,
    docPath: cur?.node.path,
    onOpenTodoDetail: (td) => setDetailTodoId(td.id),
    onStartTodo: (td) => setLaunchingTodoId(td.id),
    onOpenTodoSession: (sid) => go('chat', sid),
    onUndoAgent: undoAgent,
    onPreviewImage: (img) => setLightboxImage(img),
    onInvalidLink: (target) => toast(t('docs.wl.invalid', { target }), { tone: 'danger' }),
  }
  const previewCtx: MdCtx = { resolve, open: () => {}, readDocBody: bodyByPath, docPath: cur?.node.path, onPreviewImage: (img) => setLightboxImage(img) }
  const toggle = (p: string) => setOpen((o) => { const n = new Set(o); if (n.has(p)) n.delete(p); else n.add(p); return n })
  const collapseAll = () => setOpen(new Set())
  const home = useCallback(() => { phoneDocStackRef.current = []; setQ(''); setDrawer(false); go('docs', '@home') }, [go])

  const phoneBack = useCallback(() => {
    const { target, rest } = popPhoneDocStack(phoneDocStackRef.current)
    phoneDocStackRef.current = rest
    if (target && byPath.has(target)) {
      skipPhoneStackPushRef.current = true
      openDoc(target)
      return
    }
    home()
  }, [byPath, openDoc, home])

  useEffect(() => {
    if (!phone || !onActive) return
    return registerBackHandler(() => {
      if (moveTarget) { setMoveTarget(null); return true }
      if (mobileRenameTarget) { setMobileRenameTarget(null); return true }
      if (aboutSheet) { setAboutSheet(false); return true }
      if (ctxMenu) { setCtxMenu(null); return true }
      if (drawer) { setDrawer(false); return true }
      if (cur && !q.trim()) { phoneBack(); return true }
      return false
    })
  }, [phone, onActive, moveTarget, mobileRenameTarget, aboutSheet, ctxMenu, drawer, cur, q, phoneBack])

  const goHist = useCallback((delta: -1 | 1) => {
    const res = stepWorkspaceHistory(ws, delta)
    if (!res.targetPath) return
    skipNextHistoryPushRef.current = true
    setWs(res.nextState)
    go('docs', res.targetPath)
  }, [ws, go])

  const handleCloseTab = useCallback((path: string) => {
    const { nextState, nextPath } = closeDocTab(ws, path, curPath)
    setWs(nextState)
    if (curPath === path) {
      if (nextPath) go('docs', nextPath)
      else go('docs', '@home')
    }
  }, [ws, curPath, go])

  const isPinnedDoc = useCallback((f: Flat): boolean => {
    if (f.node.type === 'folder' || isHtmlDocPath(f.node.path)) return false
    const fm = parseFrontmatter(bodyOf(f))
    return Boolean(fm && 'fields' in fm && fm.fields.pinned === 'true')
  }, [bodyOf])

  const pinnedFiles = useMemo(
    () => visibleFiles.filter(isPinnedDoc).sort((a, b) => metaOf(a).ago - metaOf(b).ago).slice(0, 6),
    [visibleFiles, isPinnedDoc, metaOf],
  )

  const quickSwitchItems = useMemo<QuickSwitchItem[]>(() => visibleFiles.map((f) => {
    const m = metaOf(f)
    return {
      path: f.node.path,
      title: f.node.title,
      crumb: f.trail.map((x) => x.title).join(' / '),
      type: f.node.type,
      pinned: isPinnedDoc(f),
      ago: m.ago,
      byAgent: m.by === 'agent',
    }
  }), [visibleFiles, metaOf, isPinnedDoc])

  /* ---------- tree rendering ---------- */
  const navIcon = useCallback((n: DocNode) => {
    const i = navV.shown.get(n.path)?.icon
    return n.path.includes('/') || !i ? undefined : NAV_ICON_MAP[i]
  }, [navV])

  const sharedTreeProps = {
    current: curPath,
    docPaths,
    open,
    toggle,
    onOpen: openDoc,
    onContextMenu: openCtxMouse,
    onLongPress: (x: number, y: number, n: DocNode) => openCtxAt(x, y, n),
    onQuickCreate: (n: DocNode) => createDocIn(n.path),
    onQuickMenu: openCtxBtn,
    renamingTarget,
    renameValue,
    onRenameChange: setRenameValue,
    onRenameCommit: () => { void commitRename() },
    onRenameCancel: () => { setRenamingTarget(null); setRenameValue('') },
    creatingFolderIn,
    newFolderName,
    onNewFolderChange: setNewFolderName,
    onNewFolderCommit: () => { void commitNewFolder() },
    onNewFolderCancel: () => { setCreatingFolderIn(null); setNewFolderName('') },
    onDropMove: (s: string, sf: boolean, tg: string, tf: boolean, pos: 'into' | 'before' | 'after') => { void handleDropMove(s, sf, tg, tf, pos) },
    sharedDragRef: sharedTreeDragRef,
    onDragStateChange: (p: DocTreeDragPayload | null) => { setTreeDragging(p); if (!p) setRootDropOver(false) },
    recentAgent,
    iconOf: navIcon,
  }

  const isStartPage = !q.trim() && !showAll && !area && !cur && (!param || showHome)
  const todayStr = ymd(0)
  const todayDailyPath = `journal/${todayStr}`
  const todayShort = todayStr.slice(5).replace('-', '/')

  const cleanupDocs = useMemo<CleanupDocInput[]>(() => {
    if (!cleanupOpen) return []
    return visibleFiles.map((f) => ({
      path: f.node.path,
      title: f.node.title,
      type: f.node.type,
      zone: f.node.zone,
      body: bodyOf(f),
      ...(f.node.updatedAt ? { updatedAt: f.node.updatedAt } : {}),
    }))
  }, [cleanupOpen, visibleFiles, bodyOf])

  const handleCleanupApplied = useCallback((record: Omit<CleanupBatchRecord, 'expiresAt'>) => {
    setCleanupHistory(recordCleanupBatch(record))
  }, [])

  const handleUndoCleanupBatch = useCallback(async (record: CleanupBatchRecord) => {
    try {
      if (live && record.changesetId && !record.changesetId.startsWith('local-cleanup-')) {
        const ok = await docSync.revert(record.changesetId, '')
        if (!ok) {
          // docSync.revert already surfaced the exact error/conflict toast.
          return
        }
      } else if (record.localSnapshots) {
        const nowIso = localIso(currentTime())
        for (const [p, prevBody] of Object.entries(record.localSnapshots)) {
          putDocumentBody(p, prevBody, { updatedAt: nowIso, by: 'human' })
        }
      }
      setCleanupHistory(markCleanupBatchUndone(record.id))
      toast(t('docs.cleanup.undoneToast'), { tone: 'ok' })
    } catch {
      toast(t('docs.cleanup.undoFailed'), { tone: 'danger' })
    }
  }, [live, putDocumentBody, t, toast])

  const openMemoryDoc = useCallback(() => {
    if (memoryNode) {
      openDoc(memoryNode.path)
      return
    }
    openDoc('memory')
  }, [memoryNode, openDoc])

  const sidebarTrees = (
    <div className="docs-side-body" ref={sideTreeRef}>
      <div className="docs-side-quick" role="navigation" aria-label={t('docs.nav.startPage')}>
        <button
          type="button"
          className={cx('docs-side-qitem', isStartPage && 'is-active')}
          onClick={home}
        >
          <Home size={14} aria-hidden />
          <span className="clamp-1">{t('docs.nav.startPage')}</span>
        </button>
        <button
          type="button"
          className={cx('docs-side-qitem', curPath === todayDailyPath && 'is-active')}
          onClick={() => openDaily()}
        >
          <CalendarDays size={14} aria-hidden />
          <span className="clamp-1 grow">{t('docs.wb.today')}</span>
          <span className="docs-side-qmeta">{todayShort}</span>
        </button>
        <button
          type="button"
          className="docs-side-qitem"
          onClick={() => setQsOpen(true)}
        >
          <Search size={14} aria-hidden />
          <span className="clamp-1 grow">{t('docs.nav.quickSwitch')}</span>
          <kbd className="docs-side-kbd">{formatShortcut('Mod+O')}</kbd>
        </button>
      </div>
      <div
        className={cx('docs-side-tree scroll-y', rootDropOver && 'is-root-drop-over')}
        onDragOver={(e) => {
          const src = sharedTreeDragRef.current
          if (!src || !parentDirOf(src.path)) return
          if (e.target === e.currentTarget || (e.target as HTMLElement)?.closest?.('.docs-tree-root-drop')) {
            e.preventDefault()
            e.dataTransfer.dropEffect = 'move'
            if (!rootDropOver) setRootDropOver(true)
          }
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setRootDropOver(false)
        }}
        onDrop={(e) => {
          const src = parseDocTreeDragData(e.dataTransfer, sharedTreeDragRef.current)
          if (!src || !parentDirOf(src.path)) return
          if (e.target === e.currentTarget || (e.target as HTMLElement)?.closest?.('.docs-tree-root-drop')) {
            e.preventDefault()
            e.stopPropagation()
            sharedTreeDragRef.current = null
            setTreeDragging(null)
            setRootDropOver(false)
            void handleDropToRoot(src)
          }
        }}
      >
        {pinnedFiles.length > 0 && (
          <div className="docs-side-pinned">
            <div className="docs-side-sec-h">{t('docs.nav.pinned')}</div>
            <ul className="docs-tlist">
              {pinnedFiles.map((f) => (
                <li key={`pin:${f.node.path}`}>
                  <button
                    type="button"
                    className={cx('docs-trow docs-pin-row', curPath === f.node.path && 'is-cur')}
                    onClick={() => openDoc(f.node.path)}
                    onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); openCtxMouse(e, f.node) }}
                    title={f.node.path}
                  >
                    <Pin size={12} className="docs-pin-ic" aria-hidden />
                    <span className="clamp-1 grow">{f.node.title}</span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
        {treeDragging && parentDirOf(treeDragging.path) !== '' && (
          <div
            className={cx('docs-tree-root-drop', rootDropOver && 'is-over')}
            data-testid="docs-tree-root-drop"
            onDragOver={(e) => {
              e.preventDefault()
              e.stopPropagation()
              e.dataTransfer.dropEffect = 'move'
              setRootDropOver(true)
            }}
            onDragLeave={() => setRootDropOver(false)}
            onDrop={(e) => {
              e.preventDefault()
              e.stopPropagation()
              const src = parseDocTreeDragData(e.dataTransfer, sharedTreeDragRef.current)
              sharedTreeDragRef.current = null
              setTreeDragging(null)
              setRootDropOver(false)
              if (src && parentDirOf(src.path)) void handleDropToRoot(src)
            }}
          >
            <FolderInput size={13} aria-hidden />
            <span>{t('docs.tree.dropRoot')}</span>
          </div>
        )}
        <div className="docs-side-sec-row">
          <span className="docs-side-sec-h">{t('docs.nav.vault')}</span>
          <span className="docs-side-sec-acts">
            <button
              type="button"
              className="docs-side-mini"
              data-testid="docs-cleanup-entry"
              title={t('docs.cleanup.entry')}
              aria-label={t('docs.cleanup.entry')}
              onClick={() => { setDrawer(false); setCleanupOpen(true) }}
            >
              <Sparkles size={12} aria-hidden />
            </button>
            {curPath && (
              <button type="button" className="docs-side-mini" title={t('docs.tree.locate')} aria-label={t('docs.tree.locate')} onClick={() => revealInTree(curPath)}>
                <Crosshair size={12} aria-hidden />
              </button>
            )}
            <button type="button" className="docs-side-mini" title={t('docs.tree.collapseAll')} aria-label={t('docs.tree.collapseAll')} onClick={collapseAll}>
              <ChevronsDownUp size={12} aria-hidden />
            </button>
            {desktop && (
              <button type="button" className="docs-side-mini" title={adaptShortcutText(t('docs.tree.hideSide'))} aria-label={adaptShortcutText(t('docs.tree.hideSide'))} onClick={() => setSideCollapsed(true)}>
                <PanelLeftClose size={12} aria-hidden />
              </button>
            )}
          </span>
        </div>
        <Tree {...sharedTreeProps} nodes={mainTreeNodes} />
      </div>
      <div className="docs-side-footer">
        <button
          type="button"
          className={cx('docs-side-memory-btn', curPath === 'memory' && 'is-cur')}
          data-testid="docs-ai-memory-entry"
          onClick={openMemoryDoc}
        >
          <AiMark size={14} aria-hidden />
          <span className="clamp-1 grow">{t('docs.nav.aiMemory')}</span>
          {memoryNode && recentAgent(memoryNode) && <span className="docs-adot" role="img" aria-label={t('docs.tree.agentDot')} />}
        </button>
        {agentSystemTreeNodes.length > 0 && (
          <div className="docs-agent-sys" data-testid="docs-agent-system-section">
            <button
              type="button"
              className="docs-agent-sys-toggle"
              aria-expanded={agentSystemOpen}
              data-testid="docs-agent-system-toggle"
              onClick={() => setAgentSystemOpen((v) => !v)}
            >
              {agentSystemOpen ? <ChevronDown size={12} aria-hidden /> : <ChevronRight size={12} aria-hidden />}
              <Settings size={12} aria-hidden />
              <span className="clamp-1 grow">{t('docs.tree.agentSystem')}</span>
              <span className="docs-agent-sys-n">{agentSystemDocCount}</span>
            </button>
            {!agentHintDismissed && (
              <div className="docs-agent-sys-hint" role="note" data-testid="docs-agent-system-hint">
                <span className="clamp-2">{t('docs.tree.agentSystemHint')}</span>
                <button
                  type="button"
                  className="docs-agent-sys-hint-x"
                  aria-label={t('common.close')}
                  onClick={dismissAgentHint}
                >
                  <X size={11} aria-hidden />
                </button>
              </div>
            )}
            {agentSystemOpen && (
              <div className="docs-agent-sys-tree">
                <Tree {...sharedTreeProps} nodes={agentSystemTreeNodes} creatingFolderIn={null} ariaLabel={t('docs.tree.agentSystem')} />
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
  const search = <SearchBox ref={searchRef} value={q} onChange={setQ} onNavigate={handleSearchNavigate} />

  const wikilinkCandidates = useMemo(
    () => visibleFiles
      .filter((f) => f.node.zone !== 'sealed' && !isGuidePath(f.node.path))
      .map((f) => ({
        path: f.node.path,
        title: f.node.title,
        crumb: f.trail.map((x) => x.title).join(' / ') || undefined,
        type: f.node.type,
      })),
    [visibleFiles],
  )

  /* ---------- workbench start page (Plan C) ---------- */
  const { workbenchFolders, workbenchUserFolders } = useMemo(() => {
    const under = (p: string) => humanMainFiles.filter((f) => f.node.type !== 'folder' && f.node.path.startsWith(p + '/')).map((f) => ({ f, m: metaOf(f) })).sort((a, b) => a.m.ago - b.m.ago)
    const coreList: { node: DocNode; count: number; recent?: Flat }[] = []
    const extraList: { node: DocNode; count: number; recent?: Flat }[] = []
    for (const node of mainTreeNodes) {
      if (node.type !== 'folder') continue
      const list = under(node.path)
      const entry = { node, count: list.length, ...(list[0] ? { recent: list[0].f } : {}) }
      if (CORE_DIR_SET.has(node.path)) coreList.push(entry)
      else extraList.push(entry)
    }
    return { workbenchFolders: coreList, workbenchUserFolders: extraList }
  }, [mainTreeNodes, humanMainFiles, metaOf])

  const homeView = (
    <Workbench
      folders={workbenchFolders}
      userFolders={workbenchUserFolders}
      files={humanMainFiles}
      metaOf={metaOf}
      isPinned={isPinnedDoc}
      onOpen={openDoc}
      onNewDoc={() => createDocIn(activeCreateDir())}
      onNewFolder={() => startNewFolder('')}
      onToday={() => openDaily()}
      onQuickSwitch={() => setQsOpen(true)}
      onUploadHtml={() => triggerHtmlUpload(activeCreateDir())}
      onImportObsidian={() => setObsidianImportOpen(true)}
      onOpenCleanup={() => setCleanupOpen(true)}
      onContextMenu={openCtxMouse}
      onLongPress={(x, y, node) => openCtxAt(x, y, node)}
    />
  )

  const areaView = area && (
    <div className="docs-home stack gap-4">
      <div className="docs-home-heading"><h2>{t('docs.hub.' + area)}</h2><Button variant="ghost" onClick={home}>{t('docs.hub.browse')}</Button></div>
      <DocumentHub go={go} navigationOnly />
      <div className="list docs-flat">{visibleFiles.filter((f) => documentArea(f.node) === area).map((f) => { const m = metaOf(f); return <DocRow key={f.node.path} flat={f} by={m.by} ago={m.ago} agent={m.agent} onOpen={() => openDoc(f.node.path)} /> })}</div>
      {!files.some((f) => documentArea(f.node) === area) && <p className="muted">{t('docs.hub.noDocuments')}</p>}
    </div>
  )

  const titleOf = (n: DocNode): string => (isGuidePath(n.path) ? t('docs.guide.settings') : n.title)

  const folderView = cur && !isDoc && (() => {
    const dir = cur.node
    const guidePath = `${dir.path}/AGENTS.md`
    const children = (dir.children ?? []).filter((c) => !isGuidePath(c.path))
    const canWriteHere = dir.zone !== 'system' && dir.path !== 'system' && !dir.path.startsWith('system/') && dir.path !== 'calendar' && !dir.virtual
    return (
      <div className="docs-folder-page">
        <header className="docs-folder-head">
          <div className="docs-folder-title"><Folder size={20} aria-hidden /><div><h2>{titleOf(dir)}</h2><p className="faint">{dir.path} · {t('docs.folder.count', { n: children.length })}</p></div></div>
          <div className="docs-folder-actions">
            {canWriteHere && <Button variant="primary" icon={FilePlus2} onClick={() => createDocIn(dir.path)}>{t('docs.create.doc')}</Button>}
            {canWriteHere && dir.path !== 'journal' && <Button icon={Upload} onClick={() => triggerHtmlUpload(dir.path)}>{t('docs.html.upload')}</Button>}
            {canWriteHere && dir.path !== 'journal' && <Button icon={FolderPlus} onClick={() => startNewFolder(dir.path)}>{t('docs.create.folder')}</Button>}
            {!dir.virtual && <Button icon={Settings} onClick={() => openFolderRules(dir.path)}>{byPath.has(guidePath) ? t('docs.ctx.folderRules') : t('docs.guide.settings')}</Button>}
          </div>
        </header>
        {children.length === 0
          ? <p className="docs-folder-empty">{t('docs.folder.empty')}</p>
          : <div className="docs-folder-grid">{children.map((c) => {
              const f = byPath.get(c.path)
              if (!f) return null
              const m = metaOf(f)
              const isDir = c.type === 'folder'
              const Ic = isDir ? Folder : typeIcon(c.type)
              return (
                <button key={c.path} type="button" className={cx('docs-folder-card', isDir && 'is-dir')} onClick={() => openDoc(c.path)} title={c.path}>
                  <span className="docs-folder-card-ic"><Ic size={17} aria-hidden /></span>
                  <span className="docs-folder-card-main"><span className="clamp-1 docs-folder-card-title">{titleOf(c)}</span><span className="faint clamp-1">{isDir ? t('docs.folder.dirHint') : typeLabel(t, c.type)}</span></span>
                  <span className="docs-folder-card-meta">{m.by === 'agent' ? <><AiMark size={11} aria-hidden />{m.agent ?? t('common.agent')}</> : t('common.you')} · {relTime(isoAgo(m.ago), lang)}</span>
                </button>
              )
            })}</div>}
      </div>
    )
  })()

  const propertiesDrawer = (f: Flat) => {
    const fm = parseFrontmatter(curBody); const fields = fm && 'fields' in fm ? fm.fields : {}
    const m = metaOf(f)
    const pinned = fields.pinned === 'true'
    const canPin = liveEditable(f) && !isHtmlDocPath(f.node.path) && f.node.zone !== 'system'
    const summaryParts = [
      typeLabel(t, f.node.type),
      fields.status,
      m.by === 'agent' ? (m.agent ?? t('common.agent')) : t('common.you'),
      relTime(isoAgo(m.ago), lang),
    ].filter(Boolean)
    return (
      <div className={cx('docs-obs-props', propsOpen && 'is-open')} data-testid="docs-properties">
        <button
          type="button"
          className="docs-obs-props-head"
          aria-expanded={propsOpen}
          onClick={() => setPropsOpen((v) => !v)}
        >
          <span className="docs-obs-props-title">
            {propsOpen ? <ChevronDown size={13} aria-hidden /> : <ChevronRight size={13} aria-hidden />}
            <span>{t('docs.props.title')}</span>
            {pinned && <Pin size={11} className="docs-obs-pin-mark" aria-hidden />}
          </span>
          <span className="docs-obs-props-summary clamp-1">{summaryParts.join(' · ')}</span>
        </button>
        {propsOpen && (
          <div className="docs-obs-props-grid">
            <div className="docs-obs-prop-k">{t('docs.props.typeStatus')}</div>
            <div className="docs-obs-prop-v">
              <span className="docs-obs-chip">{typeLabel(t, f.node.type)}</span>
              {fields.status && <span className="docs-obs-chip">{fields.status}</span>}
            </div>
            {fields.created && (
              <>
                <div className="docs-obs-prop-k">{t('docs.props.created')}</div>
                <div className="docs-obs-prop-v docs-obs-mono">{fields.created}</div>
              </>
            )}
            <div className="docs-obs-prop-k">{t('docs.props.updated')}</div>
            <div className="docs-obs-prop-v">
              <span className={cx('docs-obs-chip', m.by === 'agent' && 'is-agent')}>
                {m.by === 'agent' && <AiMark size={11} aria-hidden />}
                <span>{m.by === 'agent' ? (m.agent ?? t('common.agent')) : t('common.you')}</span>
              </span>
              <span className="faint">{relTime(isoAgo(m.ago), lang)}</span>
            </div>
            {canPin && (
              <>
                <div className="docs-obs-prop-k">{t('docs.props.pin')}</div>
                <div className="docs-obs-prop-v">
                  <button type="button" className={cx('docs-obs-pin-btn', pinned && 'is-pinned')} onClick={() => togglePinDoc(f.node)}>
                    {pinned ? <PinOff size={12} aria-hidden /> : <Pin size={12} aria-hidden />}
                    <span>{t(pinned ? 'docs.props.pinned' : 'docs.props.unpinned')}</span>
                  </button>
                </div>
              </>
            )}
            {f.node.zone !== 'open' && (
              <>
                <div className="docs-obs-prop-k">{t('docs.props.zone')}</div>
                <div className="docs-obs-prop-v">
                  <span className="docs-obs-chip"><ZoneMark zone={f.node.zone} />{t(`docs.zone.${f.node.zone}`)}</span>
                </div>
              </>
            )}
          </div>
        )}
      </div>
    )
  }

  /** Unobtrusive in-place template bar shown below H1 when the body is empty (never moves the file). */
  const templateBarFor = (f: Flat): ReactNode => {
    if (!liveEditable(f) || isGuidePath(f.node.path) || f.node.path === 'memory') return null
    const suggestions = suggestedTemplatesFor(f.node.path)
    return (
      <div className="docs-tplbar" aria-label={t('docs.tplBar.label')}>
        <span className="docs-tplbar-head">
          <LayoutTemplate size={13} aria-hidden />
          <span>{t('docs.tplBar.label')}</span>
          <span className="faint">· {t('docs.tplBar.hint')}</span>
        </span>
        <div className="docs-tplbar-chips">
          {suggestions.map((tpl) => (
            <button key={tpl.id} type="button" className="docs-tplbar-chip" title={t(tpl.descKey)} onClick={() => applyTemplateInPlace(f, tpl)}>
              {t(tpl.labelKey)}
            </button>
          ))}
        </div>
      </div>
    )
  }

  const handleMoveExpectedShard = useCallback(async (fromPath: string, targetPath: string) => {
    if (live) await waitForDocIdle(fromPath)
    const res = await moveDoc(fromPath, targetPath, 'doc')
    if (res.ok) {
      recordMovedPath(fromPath, targetPath)
      for (const m of res.moved ?? []) recordMovedPath(m.from, m.to)
      docSync.dismissWarning(fromPath)
      toast(t('docs.shard.moved', { path: targetPath }), {
        tone: 'ok',
        ...(res.changesetId ? { undo: () => { void docSync.revert(res.changesetId!, '') } } : {}),
      })
      go('docs', targetPath)
    } else {
      toast(t('docs.shard.moveFailed', { reason: res.message ?? res.code ?? 'error' }), { tone: 'danger' })
    }
  }, [live, go, moveDoc, recordMovedPath, t, toast])

  const projectBindingBar = (p: ProjectView): ReactNode => {
    const cfgPath = p.configDocPath || projectConfigDocPath(p.docPath, p.slug)
    const hasCfgDoc = Boolean(cfgPath && docPaths.has(cfgPath) && curPath !== cfgPath)
    return (
      <div className="docs-projbar" role="region" aria-label={p.name}>
        <div className="docs-projbar-info">
          <Folder size={13} aria-hidden />
          <strong className="docs-projbar-name">{p.name}</strong>
          <span className="docs-projbar-dot" aria-hidden>·</span>
          <span className={cx('docs-projbar-cap', p.hasBot && 'is-agent')}>
            {p.hasBot
              ? t(p.docPath ? 'projects.docs.keeperWritable' : 'projects.docs.keeperTodoOnly')
              : t('projects.docs.plainSummary', { n: matchedProjectSessions.length })}
          </span>
        </div>
        <div className="docs-projbar-acts">
          <button
            type="button"
            className="docs-projbar-link is-settings"
            data-testid="docs-proj-settings-btn"
            onClick={() => setProjectModal({ open: true, project: p })}
          >
            <Settings size={12} aria-hidden />
            <span>{t('docs.proj.settings')}</span>
          </button>
          {hasCfgDoc && (
            <>
              <span className="docs-projbar-dot" aria-hidden>·</span>
              <button
                type="button"
                className="docs-projbar-link"
                data-testid="docs-proj-config-link"
                onClick={() => openDoc(cfgPath!)}
                title={t('docs.proj.viewConfigHint')}
              >
                config.md
              </button>
            </>
          )}
          <span className="docs-projbar-dot" aria-hidden>·</span>
          {p.hasBot ? (
            <button type="button" className="docs-projbar-link is-agent" onClick={() => go('chat', p.botSessionId || `project:${p.id}`)}>
              {t('projects.docs.openKeeper')}
            </button>
          ) : (
            <button type="button" className="docs-projbar-link" onClick={() => setProjectModal({ open: true, project: p, initialEnableBot: true })}>
              {t('projects.docs.enableKeeper')}
            </button>
          )}
          <span className="docs-projbar-dot" aria-hidden>·</span>
          <button type="button" className="docs-projbar-link" onClick={() => openProjectNewSession(p)}>
            {t('projects.docs.newSession')}
          </button>
        </div>
      </div>
    )
  }

  const [showInboxSource, setShowInboxSource] = useState(false)
  const docView = (f: Flat) => {
    const latestAgentRev = live ? revsOf(f).find((r, idx) => idx === 0 && r.agent && r.changesetId) : undefined
    const showAllTodosFirst = f.node.path === 'inbox/tasks' && !sourceMode
    const companionLogPath = !sourceMode ? findProjectLogPath(f.node.path, f.node.type, docPaths) : null
    const companionLogFlat = companionLogPath ? docByPath.get(companionLogPath) : undefined
    const companionConfigPath = !matchedProject && f.node.type === 'project'
      ? `${projectDirOf(f.node.path)}/config`
      : null
    const hasStandaloneConfig = Boolean(companionConfigPath && docPaths.has(companionConfigPath))
    const afterH1Content = (
      <>
        {propertiesDrawer(f)}
        {f.node.zone === 'system' && <div className="docs-sysnote" role="note"><Info size={16} aria-hidden /><span>{t('docs.sys.note')}</span></div>}
      </>
    )
    return (
      <article className="docs-article" aria-label={titleOf(f.node)}>
        {matchedProject ? projectBindingBar(matchedProject) : hasStandaloneConfig && companionConfigPath && (
          <div className="docs-projbar" role="region" aria-label={titleOf(f.node)}>
            <div className="docs-projbar-info">
              <Folder size={13} aria-hidden />
              <strong className="docs-projbar-name">{titleOf(f.node)}</strong>
            </div>
            <div className="docs-projbar-acts">
              <button
                type="button"
                className="docs-projbar-link is-settings"
                data-testid="docs-proj-config-link"
                onClick={() => openDoc(companionConfigPath)}
              >
                <Settings size={12} aria-hidden />
                <span>{t('docs.proj.viewConfig')}</span>
              </button>
            </div>
          </div>
        )}
        {latestAgentRev?.changesetId && (
          <div className="docs-bot-receipt" role="status">
            <AiMark size={13} aria-hidden />
            <span className="grow">{t('projects.docs.botReceipt', { who: latestAgentRev.by })}</span>
            <Button size="sm" variant="ghost" icon={Undo2} onClick={() => void revertRevision(latestAgentRev.changesetId!)}>
              {t('projects.docs.undoRevision')}
            </Button>
          </div>
        )}
        {showAllTodosFirst && (
          <AllTodosPanel
            todos={todos}
            ctx={ctx}
            onToggle={toggleTodo}
            onOpenBoard={() => go('today', 'board')}
          />
        )}
        {showAllTodosFirst && (
          <div className="docs-all-todos-docsep">
            <button
              type="button"
              className="docs-all-todos-src-toggle"
              aria-expanded={showInboxSource}
              onClick={() => setShowInboxSource((v) => !v)}
              data-testid="docs-inbox-source-toggle"
            >
              <span className="eyebrow">{t('docs.allTodos.sourceDoc')}</span>
              <span className="faint">{showInboxSource ? t('docs.allTodos.hideSource') : t('docs.allTodos.showSource')}</span>
            </button>
          </div>
        )}
        {sourceMode && afterH1Content}
        {(!showAllTodosFirst || showInboxSource) && (
        <LiveDoc
          ref={liveDocRef}
          key={editorKeyRef.current.get(f.node.path) ?? f.node.path}
          path={f.node.path}
          body={curBody}
          ctx={ctx}
          live={live}
          readOnly={!liveEditable(f)}
          source={sourceMode}
          pageActive={onActive}
          autoFocusTitle={justCreatedPath === f.node.path}
          onTitleCommit={(title) => { void handleTitleCommit(f.node.path, title) }}
          onMoveExpected={(target) => handleMoveExpectedShard(f.node.path, target)}
          afterH1={!sourceMode ? afterH1Content : undefined}
          templateBar={templateBarFor(f)}
          onStatusChange={desktop ? setLiveStatus : undefined}
          hideInlineStatus={desktop}
          wikilinkDocs={wikilinkCandidates}
          targetLine={routeTargetLine}
          targetQuery={routeTargetQuery}
          targetNonce={routeTargetNonce}
          onPickImage={() => imgInputRef.current?.click()}
          onSave={(next) => saveLive(f, next)}
        />
        )}
        {companionLogFlat && (
          <section className="docs-proj-log-fold" aria-label={t('docs.projLog.title')} data-testid="docs-project-log-fold">
            <div className="docs-proj-log-head">
              <button
                type="button"
                className="docs-proj-log-toggle"
                aria-expanded={projectLogExpanded}
                data-testid="docs-project-log-toggle"
                onClick={() => setProjectLogExpanded((v) => !v)}
              >
                {projectLogExpanded ? <ChevronDown size={14} aria-hidden /> : <ChevronRight size={14} aria-hidden />}
                <ScrollText size={14} aria-hidden />
                <strong>{t('docs.projLog.title')}</strong>
                <span className="faint">{relTime(isoAgo(metaOf(companionLogFlat).ago), lang)}</span>
              </button>
              <button
                type="button"
                className="docs-proj-log-open"
                onClick={() => openDoc(companionLogFlat.node.path)}
              >
                <span>{t('docs.projLog.openFull')}</span>
                <ExternalLink size={12} aria-hidden />
              </button>
            </div>
            {projectLogExpanded && (
              <div className="docs-proj-log-body">
                <Markdown
                  body={bodyOf(companionLogFlat)}
                  ctx={{ ...ctx, docPath: companionLogFlat.node.path, onUndoAgent: undefined }}
                />
              </div>
            )}
          </section>
        )}
      </article>
    )
  }

  const curIsHtml = isDoc && Boolean(curPath && isHtmlDocPath(curPath))
  const canGoBack = ws.histIdx > 0
  const canGoFwd = ws.histIdx >= 0 && ws.histIdx < ws.history.length - 1

  const tabBar = desktop && ws.tabs.length > 0 && !isEditing ? (
    <div className="docs-tabbar" role="tablist" aria-label={t('nav.docs')} data-testid="docs-tabbar">
      {ws.tabs.map((tabPath) => {
        const tf = byPath.get(tabPath)
        const active = !q.trim() && !showAll && !area && !showHome && curPath === tabPath
        const Ic = tf ? typeIcon(tf.node.type) : FileText
        const label = tf ? titleOf(tf.node) : baseNameOf(tabPath)
        return (
          <div
            key={tabPath}
            role="tab"
            tabIndex={0}
            aria-selected={active}
            className={cx('docs-tab', active && 'is-active')}
            title={tabPath}
            onClick={() => openDoc(tabPath)}
            onMouseDown={(e) => {
              if (e.button === 1) {
                e.preventDefault()
                handleCloseTab(tabPath)
              }
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openDoc(tabPath) }
            }}
          >
            <Ic size={13} className="docs-tab-ic" aria-hidden />
            <span className="docs-tab-label clamp-1">{label}</span>
            <button
              type="button"
              className="docs-tab-x"
              aria-label={t('docs.tabs.close')}
              title={t('docs.tabs.close')}
              onClick={(e) => { e.stopPropagation(); handleCloseTab(tabPath) }}
            >
              <X size={11} aria-hidden />
            </button>
          </div>
        )
      })}
      <button
        type="button"
        className="docs-tab-add"
        aria-label={adaptShortcutText(t('docs.tabs.newOrSwitch'))}
        title={adaptShortcutText(t('docs.tabs.newOrSwitch'))}
        onClick={() => setQsOpen(true)}
      >
        <Plus size={13} aria-hidden />
      </button>
    </div>
  ) : null

  const toolbar = (f?: Flat) => (
    <div className="docs-toolbar">
      {desktop && sideCollapsed && (
        <IconButton icon={PanelLeftOpen} label={adaptShortcutText(t('docs.tree.showSide'))} onClick={() => setSideCollapsed(false)} />
      )}
      {desktop && (
        <div className="docs-hist-btns">
          <button type="button" className="docs-hist-btn" disabled={!canGoBack} aria-label={t('docs.hist.back')} title={t('docs.hist.back')} onClick={() => goHist(-1)}>
            <ChevronLeft size={14} aria-hidden />
          </button>
          <button type="button" className="docs-hist-btn" disabled={!canGoFwd} aria-label={t('docs.hist.forward')} title={t('docs.hist.forward')} onClick={() => goHist(1)}>
            <ChevronRight size={14} aria-hidden />
          </button>
        </div>
      )}
      {phone && f && <IconButton icon={ArrowLeft} label={t('docs.back')} onClick={phoneBack} />}
      {phone && <IconButton icon={PanelLeft} label={t('docs.tree.open')} data-testid="docs-mobile-tree-btn" onClick={() => setDrawer(true)} />}
      {f ? (
        phone
          ? <h2 className="docs-tb-title clamp-1 grow">{titleOf(f.node)}</h2>
          : <nav className="docs-crumb grow" aria-label={t('docs.crumb')}>
              <button type="button" className="docs-crumb-b" onClick={home}>{t('docs.nav.startPage')}</button>
              {f.trail.map((x) => (
                <span key={x.id} className="docs-crumb-seg">
                  <span className="docs-crumb-sep" aria-hidden>/</span>
                  {docByPath.has(x.path)
                    ? <span className="docs-crumb-dir">{x.title}</span>
                    : <button type="button" className="docs-crumb-b" onClick={() => openDoc(x.path)}>{x.title}</button>}
                </span>
              ))}
              <span className="docs-crumb-sep" aria-hidden>/</span>
              <span className="docs-crumb-cur clamp-1" aria-current="page">{titleOf(f.node)}</span>
            </nav>
      ) : (
        <div className="grow" />
      )}
      {desktop && f && isDoc && !curIsHtml && !isEditing && liveStatus && (
        liveStatus.onAction ? (
          <button type="button" className={cx('docs-tb-sync', `is-${liveStatus.tone}`)} onClick={liveStatus.onAction}>
            <span className="docs-tb-sync-dot" aria-hidden />
            <span>{liveStatus.text}</span>
          </button>
        ) : (
          <span className={cx('docs-tb-sync', `is-${liveStatus.tone}`)} role="status" aria-live="polite" data-status={liveStatus.shown}>
            <span className="docs-tb-sync-dot" aria-hidden />
            <span>{liveStatus.text}</span>
          </span>
        )
      )}
      {f && isDoc && !curIsHtml && !isEditing && liveEditable(f) && (
        <IconButton icon={ImagePlus} label={t('docs.img.insert')} onClick={() => imgInputRef.current?.click()} />)}
      {f && isDoc && !curIsHtml && !isEditing && liveEditable(f) && (
        <IconButton icon={sourceMode ? Eye : FileCode2} label={t(sourceMode ? 'docs.live.toPreview' : 'docs.live.toSource')} onClick={() => setSourceMode((v) => !v)} aria-pressed={sourceMode} />)}
      {f && isDoc && !curIsHtml && !isEditing && !liveEditable(f) && (phone
        ? <IconButton icon={Pencil} label={t('common.edit')} onClick={() => startEdit(f)} />
        : <Button icon={Pencil} onClick={() => startEdit(f)}>{t('common.edit')}</Button>)}
      {f && isDoc && !isEditing && (desktop
        ? <IconButton icon={aboutOpen ? PanelRightClose : PanelRightOpen} label={t(aboutOpen ? 'docs.about.hide' : 'docs.about.show')} onClick={() => setAboutOpen((v) => !v)} aria-pressed={aboutOpen} />
        : phone
          ? <IconButton icon={MoreHorizontal} label={t('docs.ctx.more')} data-testid="docs-mobile-more-btn" onClick={(e) => openCtxBtn(e, f.node)} />
          : <IconButton icon={Info} label={t('docs.about.title')} onClick={() => setAboutSheet(true)} />)}
    </div>
  )

  const handleJumpHeading = useCallback((h: OutlineHeading) => {
    if (curIsHtml) {
      htmlScrollNonceRef.current += 1
      setHtmlScrollHeading({ id: h.id, index: h.line, nonce: htmlScrollNonceRef.current })
      return
    }
    jumpToHeadingLine(h.line, readRef.current)
  }, [curIsHtml])

  let center: ReactNode
  if (q.trim()) center = <div className="docs-pad"><SearchResults q={q} hits={humanHits} hiddenHits={hiddenHits} showHidden={showHiddenSearchHits} onToggleHidden={() => setShowHiddenSearchHits((v) => !v)} mode={activeRemote?.mode} degradedReason={activeRemote?.degradedReason} loading={searchLoading} activeIdx={searchActiveIdx} onActiveIdxChange={setSearchActiveIdx} onOpen={openDoc} onClear={() => { setQ(''); searchRef.current?.focus() }} /></div>
  else if (showAll) center = <div className="docs-pad"><AllFiles rows={visibleFileRows} onOpen={openDoc} onBack={home} onAsk={(dir) => { prefillDraft(CHIEF_SESSION, t('docs.all.prefill', { dir })); go('chat', CHIEF_SESSION) }} /></div>
  else if (area) center = <div className="docs-pad">{areaView}</div>
  else if (param && !showHome && !cur) {
    const reason = deepLink && deepLink.path === resolvedParam ? deepLink.status : (live ? 'loading' : 'not_found')
    const normReason = reason === 'loaded' ? 'not_found' : reason
    const creatable = normReason === 'not_found' ? canCreateMissingPath(param) : null
    center = (
      <NotFound
        path={param}
        reason={normReason}
        onHome={home}
        onRetry={reason === 'error' || reason === 'offline' ? () => setDeepLinkRetry((n) => n + 1) : undefined}
        onCreate={creatable ? () => createMissingDoc(creatable) : undefined}
      />
    )
  }
  else if (cur && isEditing) center = <Editor key={cur.node.path} phone={phone} title={cur.node.title} body={curBody} draft={draft} setDraft={(v) => setDrafts((d) => ({ ...d, [cur.node.path]: v }))} attempted={attempted} issues={issues} onSave={save}
    onDiscard={(latest) => (latest !== curBody ? setDiscardAsk(true) : discard())} ctx={previewCtx} dirty={draft !== curBody} />
  else if (cur && isDoc && curIsHtml) center = <HtmlDocView key={cur.node.path} path={cur.node.path} body={curBody} live={live} phone={phone} readOnly={!liveEditable(cur)} scrollHeading={htmlScrollHeading} onSave={(next) => saveLive(cur, next)} />
  else if (cur && isDoc) center = <div className="docs-pad docs-pad-doc">{docView(cur)}</div>
  else if (cur) center = <div className="docs-pad">{folderView}</div>
  else center = <div className="docs-pad">{homeView}</div>

  const showToolbar = (!q.trim() && !isEditing) && Boolean(cur || (desktop && sideCollapsed))
  const sideAbout = desktop && isDoc && aboutOpen && !isEditing && !q.trim() && cur
  const showFloatingToc = desktop && isDoc && !aboutOpen && !isEditing && !sourceMode && !q.trim() && Boolean(cur)
  const isHtmlCenter = Boolean(cur && isDoc && curIsHtml && !q.trim() && !isEditing && !showAll && !area)

  // phone: list view = tree drawer + search + pull-to-refresh home; doc view = full-screen reader with swipe-back
  if (phone) {
    return (
      <div className="page-full docs-page docs-phone">
        {cur && !q.trim() ? (
          <SwipeBackLayer mode="inline" active={!isEditing} onBack={phoneBack} className="docs-phone-reader">
            {!isEditing && showToolbar && toolbar(cur)}
            <div className={cx('docs-center', isHtmlCenter && 'is-html')} ref={readRef}>{center}</div>
          </SwipeBackLayer>
        ) : (
          <>
            <div className="docs-topsearch">
              <IconButton icon={PanelLeft} label={t('docs.tree.open')} data-testid="docs-mobile-tree-btn" onClick={() => setDrawer(true)} />
              {search}
              <IconButton icon={Plus} label={t('docs.create.doc')} onClick={() => createDocIn(activeCreateDir())} />
              <IconButton icon={Search} label={t('shell.search')} onClick={() => setCommandOpen(true)} />
            </div>
            <div className={cx('docs-center', isHtmlCenter && 'is-html')} ref={readRef}>
              <PullToRefresh
                enabled={!q.trim()}
                onRefresh={handleRefreshDocs}
                pullLabel={t('docs.ptr.pull')}
                releaseLabel={t('docs.ptr.release')}
                refreshingLabel={t('docs.ptr.refreshing')}
              >
                {center}
              </PullToRefresh>
            </div>
          </>
        )}
        {ctxMenu && ctxView()}
        {modals()}
      </div>
    )
  }

  return (
    <div className="page-full docs-page">
      {desktop && !sideCollapsed && (
        <aside className="docs-side" style={{ width: sideWidth }} aria-label={t('docs.tree.label')}>
          <div className="docs-side-top">
            {search}
            <IconButton icon={Plus} label={t('docs.create.doc')} onClick={() => createDocIn(activeCreateDir())} />
            <IconButton icon={FolderPlus} label={t('docs.create.folder')} onClick={() => startNewFolder(activeCreateDir())} />
          </div>
          {sidebarTrees}
          <div className="docs-side-resizer" role="separator" aria-orientation="vertical" onMouseDown={startResize} />
        </aside>
      )}
      <div className="docs-main">
        {!desktop && <div className="docs-topsearch"><IconButton icon={PanelLeft} label={t('docs.tree.open')} onClick={() => setDrawer(true)} />{search}<IconButton icon={Plus} label={t('docs.create.doc')} onClick={() => createDocIn(activeCreateDir())} /></div>}
        {tabBar}
        {showToolbar && toolbar(cur)}
        <div className="docs-stage-wrap">
          <div className={cx('docs-center', isHtmlCenter && 'is-html', showFloatingToc && 'has-float-toc')} ref={readRef}>{center}</div>
          {showFloatingToc && <FloatingToc body={curBody} path={cur!.node.path} scrollContainerRef={readRef} onJumpHeading={handleJumpHeading} />}
          {sideAbout && (
            <aside className="docs-about" aria-label={t('docs.about.title')}>
              <div className="docs-about-scroll scroll-y">
                <AboutPanel
                  node={cur!.node}
                  body={curBody}
                  zone={cur!.node.zone}
                  backlinks={backlinks}
                  revs={revsOf(cur!)}
                  access={accessOf(cur!)}
                  onAccessChange={(a) => void setAccess(cur!, a)}
                  onOpen={openDoc}
                  linkedProject={matchedProject}
                  projectSessions={matchedProjectSessions}
                  onOpenSession={(sid) => go('chat', sid)}
                  onRevertChangeset={(cid) => void revertRevision(cid)}
                  onFetchRevisionBody={(rev) => fetchRevisionBody(cur!.node.path, rev)}
                  onRestoreRevision={(restoredBody, rev) => restoreRevision(cur!, restoredBody, rev)}
                  canRestore={liveEditable(cur!)}
                  scrollContainerRef={readRef}
                  onJumpHeading={handleJumpHeading}
                  cleanupHistory={cleanupHistory}
                  onUndoCleanup={handleUndoCleanupBatch}
                />
              </div>
            </aside>
          )}
        </div>
      </div>
      {ctxMenu && ctxView()}
      {modals()}
    </div>
  )

  function ctxView() {
    const node = ctxMenu!.node
    const isFolder = node.type === 'folder'
    const isSystem = node.zone === 'system' || node.path === 'system' || node.path.startsWith('system/')
    const isCoreRoot = CORE_DIR_SET.has(node.path) || node.path === 'system' || node.path === 'memory'
    const isSharded = node.path === 'calendar' || node.path.startsWith('calendar/') || node.path.startsWith('journal/')
    const canCreateInside = isFolder && !isSystem && !isSharded && node.path !== 'memory'
    const canRename = !isSystem && !isCoreRoot && !isGuidePath(node.path)
    const canMove = !isSystem && !isCoreRoot && !isGuidePath(node.path)
    const canDelete = !isSystem && !isCoreRoot && !isGuidePath(node.path)
    const docFlat = !isFolder ? byPath.get(node.path) : undefined
    const fm = docFlat ? parseFrontmatter(bodyOf(docFlat)) : null
    const pinned = Boolean(fm && 'fields' in fm && fm.fields.pinned === 'true')
    const menuTemplates = DOC_TEMPLATES.filter((tpl) => tpl.id !== 'memory' && tpl.id !== 'guide' && tpl.id !== 'daily' && tpl.id !== 'blank')

    if (phone) {
      const sheetItems: ContextMenuEntry[] = []
      if (canCreateInside) {
        sheetItems.push({ id: 'new-doc', label: t('docs.create.doc'), icon: <FilePlus2 size={15} aria-hidden />, onSelect: () => { setDrawer(false); createDocIn(node.path) } })
        if (node.path !== 'journal') {
          sheetItems.push({ id: 'new-folder', label: t('docs.ctx.newSubfolder'), icon: <FolderPlus size={15} aria-hidden />, onSelect: () => startNewFolder(node.path) })
        }
        sheetItems.push({ kind: 'separator' })
      }
      if (!isFolder && curPath === node.path) {
        sheetItems.push({ id: 'about', label: t('docs.about.title'), icon: <Info size={15} aria-hidden />, onSelect: () => { setCtxMenu(null); setAboutSheet(true) } })
      }
      if (canRename) {
        sheetItems.push({ id: 'rename', label: t('docs.rename.action'), icon: <Pencil size={15} aria-hidden />, onSelect: () => startRenameSmart(node) })
      }
      if (canMove) {
        sheetItems.push({ id: 'move', label: t('docs.ctx.moveTo'), icon: <FolderInput size={15} aria-hidden />, onSelect: () => { setCtxMenu(null); setMoveTarget(node) } })
      }
      if (!isFolder && !isSystem && !isHtmlDocPath(node.path)) {
        sheetItems.push({ id: 'pin', label: t(pinned ? 'docs.ctx.unpin' : 'docs.ctx.pin'), icon: pinned ? <PinOff size={15} aria-hidden /> : <Pin size={15} aria-hidden />, onSelect: () => togglePinDoc(node) })
      }
      if (!isFolder) {
        sheetItems.push({ id: 'copy-link', label: t('docs.ctx.copyLink'), icon: <Copy size={15} aria-hidden />, onSelect: () => copyWikilink(node) })
        if (!isSystem) {
          sheetItems.push({ id: 'duplicate', label: t('docs.ctx.duplicate'), icon: <FilePlus2 size={15} aria-hidden />, onSelect: () => duplicateDoc(node) })
        }
        sheetItems.push({ id: 'export', label: t('docs.ctx.exportMd'), icon: <Download size={15} aria-hidden />, onSelect: () => exportDoc(node) })
      }
      if (isFolder) {
        sheetItems.push({ id: 'rules', label: t('docs.ctx.folderRules'), icon: <Settings size={15} aria-hidden />, onSelect: () => { setDrawer(false); openFolderRules(node.path) } })
      }
      if (canDelete) {
        sheetItems.push({ kind: 'separator' })
        sheetItems.push({ id: 'delete', label: isFolder ? t('docs.ctx.deleteFolder') : t('docs.delete.action'), icon: <Trash2 size={15} aria-hidden />, danger: true, onSelect: () => requestDelete(node) })
      }
      return (
        <ContextMenu
          open
          anchor={{ kind: 'point', x: ctxMenu!.x, y: ctxMenu!.y }}
          title={titleOf(node)}
          mode="sheet"
          items={sheetItems}
          onClose={() => setCtxMenu(null)}
        />
      )
    }

    const menuLeft = Math.max(8, Math.min(ctxMenu!.x, window.innerWidth - 236))
    const menuTop = Math.max(8, Math.min(ctxMenu!.y, window.innerHeight - (ctxMenu!.showTpl ? 460 : 380)))

    return createPortal((
      <div className="docs-ctxmenu" style={{ left: menuLeft, top: menuTop }} role="menu"
        onPointerDown={(e) => e.stopPropagation()} onContextMenu={(e) => e.preventDefault()}>
        {canCreateInside && (
          <>
            <button role="menuitem" onClick={() => createDocIn(node.path)}>
              <FilePlus2 size={14} aria-hidden />
              {isFolder ? t('docs.create.doc') : t('docs.ctx.newChild')}
            </button>
            <button role="menuitem" className="docs-ctx-subbtn" onClick={() => setCtxMenu((m) => (m ? { ...m, showTpl: !m.showTpl } : m))}>
              <LayoutTemplate size={14} aria-hidden />
              <span className="grow">{t('docs.ctx.fromTemplate')}</span>
              <ChevronRight size={13} aria-hidden className={cx(ctxMenu!.showTpl && 'is-rot')} />
            </button>
            {ctxMenu!.showTpl && (
              <div className="docs-ctx-tpls">
                {menuTemplates.map((tpl) => (
                  <button key={tpl.id} role="menuitem" onClick={() => createDocIn(node.path, tpl.id)}>
                    {t(tpl.labelKey)}
                  </button>
                ))}
              </div>
            )}
            {isFolder && node.path !== 'journal' && (
              <>
                <button role="menuitem" onClick={() => triggerHtmlUpload(node.path)}>
                  <Upload size={14} aria-hidden />
                  {t('docs.html.upload')}
                </button>
                <button role="menuitem" onClick={() => startNewFolder(node.path)}>
                  <FolderPlus size={14} aria-hidden />
                  {t('docs.ctx.newSubfolder')}
                </button>
              </>
            )}
            <div className="docs-ctxsep" role="separator" />
          </>
        )}
        {canRename && (
          <button role="menuitem" onClick={() => startRenameSmart(node)}>
            <Pencil size={14} aria-hidden />
            {t('docs.rename.action')}
          </button>
        )}
        {canMove && (
          <button role="menuitem" onClick={() => { setCtxMenu(null); setMoveTarget(node) }}>
            <FolderInput size={14} aria-hidden />
            {t('docs.ctx.moveTo')}
          </button>
        )}
        {!isFolder && !isSystem && !isHtmlDocPath(node.path) && (
          <button role="menuitem" onClick={() => togglePinDoc(node)}>
            {pinned ? <PinOff size={14} aria-hidden /> : <Pin size={14} aria-hidden />}
            {t(pinned ? 'docs.ctx.unpin' : 'docs.ctx.pin')}
          </button>
        )}
        {!isFolder && (
          <button role="menuitem" onClick={() => copyWikilink(node)}>
            <Copy size={14} aria-hidden />
            {t('docs.ctx.copyLink')}
          </button>
        )}
        {!isFolder && !isSystem && (
          <button role="menuitem" onClick={() => duplicateDoc(node)}>
            <FilePlus2 size={14} aria-hidden />
            {t('docs.ctx.duplicate')}
          </button>
        )}
        {!isFolder && (
          <button role="menuitem" onClick={() => exportDoc(node)}>
            <Download size={14} aria-hidden />
            {t('docs.ctx.exportMd')}
          </button>
        )}
        {isFolder && (
          <button role="menuitem" onClick={() => openFolderRules(node.path)}>
            <Settings size={14} aria-hidden />
            {t('docs.ctx.folderRules')}
          </button>
        )}
        {canDelete && (
          <>
            <div className="docs-ctxsep" role="separator" />
            <button role="menuitem" className="is-danger" onClick={() => requestDelete(node)}>
              <Trash2 size={14} aria-hidden />
              {isFolder ? t('docs.ctx.deleteFolder') : t('docs.delete.action')}
            </button>
          </>
        )}
      </div>
    ), document.body)
  }

  function modals() {
    const delBody = deleteTarget
      ? deleteTarget.node.type === 'folder'
        ? t('docs.delete.bodyFolder', { name: deleteTarget.node.title })
        : deleteTarget.childCount > 0
          ? t('docs.delete.bodyOwner', { name: deleteTarget.node.title, n: deleteTarget.childCount })
          : t('docs.delete.bodyDoc', { name: deleteTarget.node.title })
      : ''

    const moveDestinations = moveTarget ? (() => {
      const isFolder = moveTarget.type === 'folder'
      const curParent = parentDirOf(moveTarget.path)
      const list: { path: string; label: string; current: boolean }[] = [
        { path: '', label: t('docs.move.root'), current: curParent === '' },
      ]
      for (const f of folderByPath.values()) {
        const n = f.node
        if (n.virtual || n.zone === 'system' || n.zone === 'sealed') continue
        if (n.path === 'system' || n.path.startsWith('system/') || n.path === 'memory' || n.path === 'calendar' || n.path.startsWith('calendar/') || n.path.startsWith('journal/')) continue
        if (isFolder && (n.path === moveTarget.path || n.path.startsWith(moveTarget.path + '/'))) continue
        list.push({ path: n.path, label: n.path, current: curParent === n.path })
      }
      return list
    })() : []

    return (
      <>
        {drawer && !desktop && createPortal(
          <>
            <div className="scrim docs-drawer-scrim" onClick={() => setDrawer(false)} />
            <aside className="docs-drawer" role="dialog" aria-modal="true" aria-label={t('docs.tree.label')} data-testid="docs-tree-drawer">
              <div className="docs-drawer-h">
                <h3 className="grow">{t('nav.docs')}</h3>
                <IconButton icon={Plus} label={t('docs.create.doc')} onClick={() => { setDrawer(false); createDocIn(activeCreateDir()) }} />
                <IconButton icon={FolderPlus} label={t('docs.create.folder')} onClick={() => startNewFolder(activeCreateDir())} />
                <IconButton icon={X} label={t('common.close')} onClick={() => setDrawer(false)} />
              </div>
              {sidebarTrees}
            </aside>
          </>,
          document.body,
        )}
        {moveTarget && (
          <Overlay open title={t('docs.move.title')} onClose={() => setMoveTarget(null)}>
            <div className="docs-move-list" role="listbox" aria-label={t('docs.move.title')}>
              {moveDestinations.map((dest) => (
                <button
                  key={dest.path || '__root__'}
                  type="button"
                  role="option"
                  aria-selected={dest.current}
                  disabled={dest.current}
                  className={cx('docs-move-opt', dest.current && 'is-cur')}
                  onClick={() => {
                    const targetNode = moveTarget
                    setMoveTarget(null)
                    void moveNodeToFolder(targetNode, dest.path)
                  }}
                >
                  <Folder size={15} aria-hidden />
                  <span className="clamp-1 grow">{dest.label}</span>
                  {dest.current && <span className="faint">{t('docs.move.current')}</span>}
                </button>
              ))}
              {moveDestinations.length === 0 && <p className="muted">{t('docs.move.empty')}</p>}
            </div>
          </Overlay>
        )}
        {mobileRenameTarget && (
          <Overlay open title={t('docs.rename.action')} onClose={() => setMobileRenameTarget(null)}>
            <form
              className="stack gap-3"
              onSubmit={(e) => {
                e.preventDefault()
                void commitMobileRename()
              }}
            >
              <input
                type="text"
                className="input"
                autoFocus
                value={mobileRenameValue}
                placeholder={t('docs.tree.renamePh')}
                onChange={(e) => setMobileRenameValue(e.target.value)}
              />
              <div className="row gap-2 justify-end">
                <Button variant="ghost" onClick={() => setMobileRenameTarget(null)}>{t('common.cancel')}</Button>
                <Button variant="primary" type="submit" disabled={!mobileRenameValue.trim()}>{t('common.save')}</Button>
              </div>
            </form>
          </Overlay>
        )}
        {aboutSheet && cur && isDoc && !desktop && (
          <Overlay open title={t('docs.about.title')} onClose={() => setAboutSheet(false)}>
            <AboutPanel
              node={cur.node}
              body={curBody}
              zone={cur.node.zone}
              backlinks={backlinks}
              revs={revsOf(cur)}
              access={accessOf(cur)}
              onAccessChange={(a) => void setAccess(cur, a)}
              onOpen={(p) => { setAboutSheet(false); openDoc(p) }}
              hideTitle
              linkedProject={matchedProject}
              projectSessions={matchedProjectSessions}
              onOpenSession={(sid) => { setAboutSheet(false); go('chat', sid) }}
              onRevertChangeset={(cid) => void revertRevision(cid)}
              onFetchRevisionBody={(rev) => fetchRevisionBody(cur.node.path, rev)}
              onRestoreRevision={(restoredBody, rev) => restoreRevision(cur, restoredBody, rev)}
              canRestore={liveEditable(cur)}
              scrollContainerRef={readRef}
              onJumpHeading={(h) => { setAboutSheet(false); handleJumpHeading(h) }}
              cleanupHistory={cleanupHistory}
              onUndoCleanup={handleUndoCleanupBatch}
            />
          </Overlay>
        )}
        <ConfirmDialog open={!!sysAsk} title={t('docs.sys.askTitle')} body={t('docs.sys.askBody')} confirmLabel={t('docs.sys.askOk')} onClose={() => setSysAsk(null)}
          onConfirm={() => { const p = sysAsk!; const f = byPath.get(p); setSysOk((s) => new Set(s).add(p)); if (f) { setAttempted(false); setEditing(p); setDrafts((d) => (d[p] === undefined ? { ...d, [p]: bodyOf(f) } : d)) } }} />
        <ConfirmDialog open={discardAsk} danger title={t('docs.ed.discardTitle')} body={t('docs.ed.discardBody')} confirmLabel={t('docs.ed.discardOk')} onClose={() => setDiscardAsk(false)} onConfirm={discard} />
        <ConfirmDialog open={!!deleteTarget} danger title={t('docs.delete.title')} body={delBody} confirmLabel={t('docs.delete.action')} onClose={() => setDeleteTarget(null)}
          onConfirm={() => { void confirmDelete() }} />
        {detailTodo && (
          <TodoDetailSheet
            todo={detailTodo}
            open
            onClose={() => setDetailTodoId(null)}
            onStart={() => setLaunchingTodoId(detailTodo.id)}
            onOpenSession={(sid) => { setDetailTodoId(null); go('chat', sid) }}
            onOpenDoc={(path) => { setDetailTodoId(null); openDoc(path) }}
          />
        )}
        {launchingTodo && (
          <TodoLaunchPopover
            todo={launchingTodo}
            open
            onClose={() => setLaunchingTodoId(null)}
            onLaunched={(r) => go('chat', r.sessionId)}
          />
        )}
        <input
          ref={imgInputRef}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/gif,image/avif,image/bmp,image/heic,image/heif,image/*"
          multiple
          hidden
          onChange={(e) => {
            const list = e.currentTarget.files ? Array.from(e.currentTarget.files) : []
            e.currentTarget.value = ''
            if (list.length > 0) void liveDocRef.current?.insertImages(list)
          }}
        />
        <input
          ref={htmlInputRef}
          type="file"
          accept=".html,.htm,text/html"
          multiple
          hidden
          onChange={(e) => {
            const files = e.currentTarget.files
            void handleHtmlFilesPicked(files).finally(() => {
              if (htmlInputRef.current) htmlInputRef.current.value = ''
            })
          }}
        />
        {lightboxImage && (
          <DocsImageLightbox image={lightboxImage} onClose={() => setLightboxImage(null)} />
        )}
        <ObsidianImportModal
          open={obsidianImportOpen}
          onClose={() => setObsidianImportOpen(false)}
          onGoServer={() => go('settings', 'server')}
          onGoDocs={() => go('docs', '@home')}
        />
        <DocsCleanupModal
          open={cleanupOpen}
          docs={cleanupDocs}
          history={cleanupHistory}
          onApplied={handleCleanupApplied}
          onUndoBatch={handleUndoCleanupBatch}
          onOpenDoc={openDoc}
          onClose={() => setCleanupOpen(false)}
        />
        <QuickSwitcher
          open={qsOpen}
          items={quickSwitchItems}
          onOpenDoc={openDoc}
          onCreateDoc={createDocWithTitle}
          onClose={() => setQsOpen(false)}
        />
        {live && (
          <ProjectModal
            open={projectModal.open}
            mode="edit"
            project={projectModal.project}
            initialEnableBot={projectModal.initialEnableBot}
            onClose={() => setProjectModal({ open: false })}
            onOpenDoc={(path) => {
              setProjectModal({ open: false })
              go('docs', path)
            }}
            onUpdated={async () => { await Promise.all([liveProjects.refresh(), liveSessions.refresh(), liveAgents.refresh()]) }}
            onArchived={async () => { await Promise.all([liveProjects.refresh(), liveSessions.refresh(), liveAgents.refresh()]) }}
          />
        )}
      </>
    )
  }
}
