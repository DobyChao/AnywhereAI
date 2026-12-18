/**
 * Orca Right Sidebar state (pure Orca 5-panel model: files / changes / subagents / terminal / browser).
 *
 * Semantics preserved across every agent engine:
 * - Files tab opens cleanly to the Orca File Explorer tree; reading a file during agent work NEVER auto-opens or
 *   pollutes open files. Only (a) files the AGENT explicitly presents (`present` / deliverables) and (b) files the
 *   OWNER opens (clicking a path/citation in chat or picking a file in Explorer) open in preview.
 * - Multi-format Orca preview pipeline: stats files via `/files/stat`, streams PDFs/images/audio/video/large files
 *   via `/files/raw` (with HTTP Range transport for large PDFs and authenticated blob URLs with full cleanup), and
 *   gracefully falls back to legacy `/files` on older device nodes.
 * - Subagents: hub list with event-derived read-only fallback (debounced refresh) and continuable lane messaging.
 * - Deep-links from chat tool cards & Markdown citations (`openFile`, `openDiff`, `openSubagent`, `openTerminal`,
 *   `openUrl`) route directly to the corresponding Orca sidebar panel.
 */
import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react'
import { hubClient, hubKey, stableHubKey, useHub } from '../../lib/api'
import { isApiError } from '../../lib/api/client'
import type { AgentEvent } from '../../lib/agentEvents'
import {
  cleanReadOutput, deriveSessionChanges, deriveSubagents, fileTargets, mergeSubagents, presentedFiles, subagentRefreshSignature, subagentSignalSignature,
  type FileOpenRequest, type PresentedFile, type SessionFileChange, type SubagentEntry, type SubagentListResult,
} from './model'
import {
  bindSessionPersistKey, fileSessionKey, markSessionFilesIdle, patchSessionInspectorUi, pinSessionFiles,
  readSessionFiles, readSessionInspectorUi, setSessionFileBlob, writeSessionFiles, writeSessionFileViewMode,
} from './fileSessionStore'
import {
  normalizeInspectorTab, readSessionInspectorState, writeSessionInspectorState,
  type SessionInspectorState,
} from './panelSessionStore'
import {
  classifyFileKind, isBinaryBytes, type ViewerKind,
} from './viewers/fileKind'
import {
  MAX_PREVIEW_BINARY_BYTES, MAX_PREVIEW_TEXT_BYTES, PDF_RANGE_THRESHOLD_BYTES,
  downloadAttachmentFile, downloadSessionFile, fetchSessionFileBlobUrl, fetchSessionFileBytes, fileApiBase,
  getCachedFileContent, invalidateCachedFileContent, prefetchSessionFile, putCachedFileContent, statSessionFile,
  type DownloadProgress, type DownloadResult, type FileApiTarget,
} from './viewers/fileLoader'
import { fetchAttachmentBlobUrl, fetchAttachmentBytes } from '../../lib/api/attachments'
import type { PdfRangeSource } from './viewers/PdfViewer'

/** Stable empty input so a disabled inspector (phone, inbox without an acceptance) never re-derives anything. */
const NO_EVENTS: AgentEvent[] = []
const NO_CHANGES: SessionFileChange[] = []

export type InspectorTab = 'files' | 'changes' | 'subagents' | 'terminal' | 'browser' | 'acceptance' | 'info'
/** Why a file is open in preview: the owner opened it, or the agent presented it. */
export type FileSource = 'user' | 'agent'

export interface OpenFile {
  /** Optional unique key for multi-device or Hub-hosted preview (`device:<deviceId>:<path>` or `att:<id>`). */
  id?: string
  path: string
  /** Optional explicit device attribution (set for multi-device previews such as acceptance card deliverables). */
  deviceId?: string
  deviceName?: string
  /** Optional Hub-hosted attachment ID (`att_*`) for offline-resilient deliverable downloads. */
  attachmentId?: string
  sha256?: string
  title?: string
  text: string
  eof: boolean
  at: number
  source: FileSource
  description?: string
  loading?: boolean
  error?: string
  errorDetails?: Record<string, unknown>
  errorMessage?: string
  viewerKind?: ViewerKind
  mimeType?: string
  byteSize?: number
  blobUrl?: string
  pdfBytes?: Uint8Array
  pdfRange?: PdfRangeSource
  tooLarge?: boolean
  truncated?: boolean
  line?: number
  /** Monotonic counter bumped on explicit user refresh (`reloadFile`) so embedded assets invalidate caches. */
  reloadVersion?: number
}

/** Stable identifier for an open/presented file (path alone in single-session Chat; device/attachment-qualified in multi-device views). */
export function openFileKey(item: { id?: string; path?: string; deviceId?: string; attachmentId?: string }): string {
  if (item.id) return item.id
  if (item.deviceId && item.path) return `device:${item.deviceId}:${item.path}`
  if (item.attachmentId) return `att:${item.attachmentId}`
  return item.path ?? ''
}

export interface DirEntry {
  name: string
  kind: 'file' | 'dir' | 'symlink' | 'other'
  size?: number
  mtimeMs?: number
}

export type DirListResult =
  | { ok: true; path: string; entries: DirEntry[]; truncated: boolean }
  | { ok: false; error: string; errorDetails?: Record<string, unknown>; errorMessage?: string }

export interface InspectorStore {
  /** Per-session in-memory cache key shared across Inspector tabs (null when no session is bound). */
  cacheKey: string | null
  /** Panel is mounted (wide viewport, not closed by the user). */
  visible: boolean
  /** Viewport allows the docked panel (>= 1100px). */
  wide: boolean
  /** Narrow desktop / tablet viewport (720px–1099px): Inspector opens as a slide-over right drawer. */
  drawerMode?: boolean
  hidden: boolean
  /** Fullscreen/expanded mode (panel is visible and hides the conversation area to use full width). */
  expanded: boolean
  tab: InspectorTab
  selectedId: string | null
  activeDiffPath: string | null
  activeAcceptanceId: string | null
  pendingUrl: { id: number; url: string } | null
  pendingDir: { id: number; path: string } | null
  fileReq: { id: number; key: string; path: string; title?: string; inCurrentTab?: boolean } | null
  diffReq: { id: number; path: string | null } | null
  subagentReq: { id: number; subagentId: string | null } | null
  acceptanceReq: { id: number; acceptanceId: string | null } | null
  infoReq: number
  closedFileReq: { id: number; key: string } | null
  terminalReq: number
  files: OpenFile[]
  activePath: string | null
  /** Files the agent explicitly presented in this conversation (not the ones it merely read). */
  presented: PresentedFile[]
  /** Aggregated file diffs across this session (for the Orca Source Control / Changes panel). */
  changes: SessionFileChange[]
  subagents: SubagentEntry[]
  /** Hub list support: true (API), false (engine without subagent API), null (unknown / not fetched). */
  supported: boolean | null
  loading: boolean
  error: string | null
  openPanel: (tab?: InspectorTab) => void
  closePanel: () => void
  togglePanel: () => void
  setExpanded: (next: boolean) => void
  toggleExpanded: () => void
  setTab: (tab: InspectorTab) => void
  selectSubagent: (id: string | null) => void
  openSubagent: (id: string) => void
  selectAcceptance?: (id: string | null) => void
  openAcceptance: (acceptanceId?: string) => void
  openInfo?: () => void
  toggleInfo?: () => void
  openDiff: (path?: string) => void
  openTerminal: () => void
  openUrl: (url: string) => void
  openDirectory: (path: string) => void
  openFile: (target: FileOpenRequest, opts?: { inCurrentTab?: boolean }) => void
  prefetchFile?: (target: { path: string; byteSize?: number; mtimeMs?: number; kind?: DirEntry['kind']; deviceId?: string }) => void
  openPresented: (path: string, opts?: { inCurrentTab?: boolean }) => void
  reloadFile: (path: string) => void
  downloadFile: (path: string, opts?: { onProgress?: (p: DownloadProgress) => void }) => Promise<DownloadResult>
  setActiveFile: (path: string | null) => void
  closeFile: (path: string) => void
  listDirectory: (path: string) => Promise<DirListResult>
  /** Resolve the effective device or session target for read-only file fetches (used for HTML relative assets). */
  resolveFileTarget?: (deviceId?: string) => { target: FileApiTarget | undefined; online: boolean }
  refresh: () => Promise<void>
}

export const INSPECTOR_STORAGE_KEY = 'aa.inspector.v1'
export const INSPECTOR_MIN_WIDTH = 1100
export const INSPECTOR_DRAWER_MIN_WIDTH = 720
export const SUBAGENT_REFRESH_MS = 800

function useMediaMatches(query: string): boolean {
  const [matches, setMatches] = useState(() => (typeof window === 'undefined' ? false : !window.matchMedia || window.matchMedia(query).matches))
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const media = window.matchMedia(query)
    const update = () => setMatches(media.matches)
    update()
    media.addEventListener?.('change', update)
    return () => media.removeEventListener?.('change', update)
  }, [query])
  return matches
}

function useWide(): boolean {
  return useMediaMatches(`(min-width: ${INSPECTOR_MIN_WIDTH}px)`)
}

function useDrawerCapable(): boolean {
  return useMediaMatches(`(min-width: ${INSPECTOR_DRAWER_MIN_WIDTH}px) and (max-width: ${INSPECTOR_MIN_WIDTH - 1}px)`)
}

const normalizeEntry = (entry: SubagentEntry): SubagentEntry => ({
  ...entry,
  mode: entry.mode === 'one-shot' || entry.mode === 'continuable' || entry.mode === 'external' ? entry.mode : 'unknown',
})

const TEXT_LIKE_PREVIEW_KINDS = new Set<ViewerKind>(['code', 'text', 'markdown', 'json', 'html', 'svg', 'csv', 'ipynb', 'mermaid'])
const FILE_CACHE_SOFT_TTL_MS = 10_000

interface FileReadResult { text: string; bytes: number; truncated: boolean }

function revokeBlob(url: string | undefined): void {
  if (url && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    try { URL.revokeObjectURL(url) } catch { /* ignore */ }
  }
}

export function useInspector(options: {
  sessionId?: string
  /** Optional alternate session id for `/files/*` APIs (e.g. Project Bot browsing its bound device). */
  fileSessionId?: string
  /** Optional online status for the file device (defaults to `deviceOnline`). */
  fileDeviceOnline?: boolean
  /** Optional default device ID for direct device-level `/api/v1/devices/:id/files/*` access (e.g. Inbox acceptance cards). */
  defaultDeviceId?: string
  /** Optional per-device online status map for multi-device file previews. */
  deviceOnlineById?: Readonly<Record<string, boolean>>
  /** Optional external deliverables (e.g. acceptance card files) merged into `presented`. */
  externalPresented?: readonly PresentedFile[]
  /** Optional localStorage key (defaults to `INSPECTOR_STORAGE_KEY`). */
  storageKey?: string
  /** Optional default hidden state when storage has no saved preference (defaults to `true`). */
  defaultHidden?: boolean
  /** Optional allowed tab subset (defaults to all 5 tabs). */
  allowedTabs?: readonly InspectorTab[]
  /** Disable subagent API polling (e.g. non-session views like Inbox acceptance cards). */
  disableSubagents?: boolean
  events: AgentEvent[]
  enabled?: boolean
  deviceOnline?: boolean
  cwd?: string
}): InspectorStore {
  const { sessionId, events, defaultDeviceId, deviceOnlineById, externalPresented, allowedTabs } = options
  const storageKey = options.storageKey ?? INSPECTOR_STORAGE_KEY
  const enabled = options.enabled !== false
  const deviceOnline = options.deviceOnline !== false
  const disableSubagents = options.disableSubagents === true
  const effectiveFileSessionId = options.fileSessionId ?? (defaultDeviceId ? undefined : sessionId)
  const effectiveFileOnline = options.fileDeviceOnline ?? deviceOnline
  const hub = useHub()
  const hubScope = hub ? hubKey(hub) : 'demo'
  const stableScope = stableHubKey(hub)
  const fileCacheKey = fileSessionKey(hubScope, sessionId)
  const panelSessionKey = fileSessionKey(stableScope, sessionId)
  const persistFileKey = hub ? panelSessionKey : null
  const defaultHidden = options.defaultHidden ?? true
  const defaultTab = normalizeInspectorTab(allowedTabs?.[0] ?? 'files', allowedTabs)
  const panelScope = `${storageKey}\u0000${panelSessionKey ?? ''}`
  const wide = useWide()
  const drawerCapable = useDrawerCapable()
  const drawerMode = !wide && drawerCapable
  const [drawerOpen, setDrawerOpen] = useState(false)
  const drawerModeRef = useRef(drawerMode)
  drawerModeRef.current = drawerMode
  const drawerOpenRef = useRef(drawerOpen)
  drawerOpenRef.current = drawerOpen
  useEffect(() => {
    if (wide || !drawerCapable) setDrawerOpen(false)
  }, [wide, drawerCapable])
  useEffect(() => {
    setDrawerOpen(false)
  }, [panelScope])
  const [panelStateBox, setPanelStateBox] = useState<{ scope: string; state: SessionInspectorState }>(() => ({
    scope: panelScope,
    state: readSessionInspectorState(storageKey, panelSessionKey, { hidden: defaultHidden, tab: defaultTab, allowedTabs }),
  }))
  const panelState: SessionInspectorState = panelStateBox.scope === panelScope
    ? panelStateBox.state
    : readSessionInspectorState(storageKey, panelSessionKey, { hidden: defaultHidden, tab: defaultTab, allowedTabs })
  const initialSnapRef = useRef<{
    files: OpenFile[]
    activePath: string | null
    selectedId: string | null
    activeDiffPath: string | null
  } | null>(null)
  if (initialSnapRef.current === null) {
    bindSessionPersistKey(fileCacheKey, persistFileKey)
    const snap = readSessionFiles(fileCacheKey)
    const ui = readSessionInspectorUi(fileCacheKey)
    initialSnapRef.current = {
      files: snap.files,
      activePath: snap.activePath,
      selectedId: ui.selectedSubagentId ?? null,
      activeDiffPath: ui.activeDiffPath ?? null,
    }
  }
  const [selectedIdBox, setSelectedIdBox] = useState<{ scope: string | null; value: string | null }>(() => ({
    scope: fileCacheKey,
    value: initialSnapRef.current!.selectedId,
  }))
  const [activeDiffPath, setActiveDiffPathState] = useState<string | null>(() => initialSnapRef.current!.activeDiffPath)
  const [activeAcceptanceId, setActiveAcceptanceId] = useState<string | null>(null)
  const [pendingUrlBox, setPendingUrlBox] = useState<{ id: number; url: string; scope: string | null } | null>(null)
  const [pendingDirBox, setPendingDirBox] = useState<{ id: number; path: string; scope: string | null } | null>(null)
  const [fileReqBox, setFileReqBox] = useState<{ id: number; key: string; path: string; title?: string; inCurrentTab?: boolean; scope: string | null } | null>(null)
  const [diffReqBox, setDiffReqBox] = useState<{ id: number; path: string | null; scope: string | null } | null>(null)
  const [subagentReqBox, setSubagentReqBox] = useState<{ id: number; subagentId: string | null; scope: string | null } | null>(null)
  const [acceptanceReqBox, setAcceptanceReqBox] = useState<{ id: number; acceptanceId: string | null; scope: string | null } | null>(null)
  const [infoReqBox, setInfoReqBox] = useState<{ id: number; scope: string | null }>({ id: 0, scope: fileCacheKey })
  const [closedFileReqBox, setClosedFileReqBox] = useState<{ id: number; key: string; scope: string | null } | null>(null)
  const [terminalReqBox, setTerminalReqBox] = useState<{ id: number; scope: string | null }>({ id: 0, scope: fileCacheKey })
  const [filesBox, setFilesBox] = useState<{ scope: string | null; value: OpenFile[] }>(() => ({
    scope: fileCacheKey,
    value: initialSnapRef.current!.files,
  }))
  const [activePathBox, setActivePathBox] = useState<{ scope: string | null; value: string | null }>(() => ({
    scope: fileCacheKey,
    value: initialSnapRef.current!.activePath,
  }))
  const selectedId = selectedIdBox.scope === fileCacheKey
    ? selectedIdBox.value
    : (readSessionInspectorUi(fileCacheKey).selectedSubagentId ?? null)
  const files = filesBox.scope === fileCacheKey ? filesBox.value : readSessionFiles(fileCacheKey).files
  const activePath = activePathBox.scope === fileCacheKey ? activePathBox.value : readSessionFiles(fileCacheKey).activePath
  const pendingUrl = pendingUrlBox && pendingUrlBox.scope === fileCacheKey ? pendingUrlBox : null
  const pendingDir = pendingDirBox && pendingDirBox.scope === fileCacheKey ? pendingDirBox : null
  const fileReq = fileReqBox && fileReqBox.scope === fileCacheKey ? fileReqBox : null
  const diffReq = diffReqBox && diffReqBox.scope === fileCacheKey ? diffReqBox : null
  const subagentReq = subagentReqBox && subagentReqBox.scope === fileCacheKey ? subagentReqBox : null
  const acceptanceReq = acceptanceReqBox && acceptanceReqBox.scope === fileCacheKey ? acceptanceReqBox : null
  const infoReq = infoReqBox.scope === fileCacheKey ? infoReqBox.id : 0
  const closedFileReq = closedFileReqBox && closedFileReqBox.scope === fileCacheKey ? closedFileReqBox : null
  const terminalReq = terminalReqBox.scope === fileCacheKey ? terminalReqBox.id : 0
  const [apiEntries, setApiEntries] = useState<SubagentEntry[]>([])
  const [supported, setSupported] = useState<boolean | null>(null)
  const supportedRef = useRef<boolean | null>(null)
  supportedRef.current = supported
  const endpointUnsupportedRef = useRef(false)
  const unsupportedReprobesRef = useRef(0)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const requestSeq = useRef(0)
  const urlSeq = useRef(0)
  const dirSeq = useRef(0)
  const fileReqSeq = useRef(0)
  const diffReqSeq = useRef(0)
  const subagentReqSeq = useRef(0)
  const acceptanceReqSeq = useRef(0)
  const infoReqSeq = useRef(0)
  const terminalReqSeq = useRef(0)
  const closedFileReqSeq = useRef(0)
  const fileSeq = useRef(new Map<string, number>())
  const fileAbort = useRef(new Map<string, AbortController>())
  const panelStateRef = useRef<SessionInspectorState>(panelState)
  panelStateRef.current = panelState
  const panelScopeRef = useRef(panelScope)
  panelScopeRef.current = panelScope
  const storageKeyRef = useRef(storageKey)
  storageKeyRef.current = storageKey
  const panelSessionKeyRef = useRef<string | null>(panelSessionKey)
  panelSessionKeyRef.current = panelSessionKey
  const allowedTabsRef = useRef(allowedTabs)
  allowedTabsRef.current = allowedTabs
  const prevPanelScopeRef = useRef(panelScope)
  const filesRef = useRef<OpenFile[]>(files)
  filesRef.current = files
  const activePathRef = useRef<string | null>(activePath)
  activePathRef.current = activePath
  const fileCacheKeyRef = useRef<string | null>(fileCacheKey)
  fileCacheKeyRef.current = fileCacheKey
  const prevFileCacheKeyRef = useRef<string | null>(fileCacheKey)
  const fileGeneration = useRef(0)
  const hydratedFor = useRef<string | undefined>(undefined)
  const prevSubSignalRef = useRef<string>('')
  const subSeeded = useRef<Set<string> | null>(null)
  const apiInitialSeeded = useRef<boolean>(false)
  const derivedInitialSeeded = useRef<boolean>(false)
  const presentedSeeded = useRef<boolean>(false)
  const seenPresented = useRef<Set<string>>(new Set())
  const openedAt = useRef(Date.now())

  const commitPanelState = useCallback((updater: (current: SessionInspectorState) => SessionInspectorState) => {
    const raw = updater(panelStateRef.current)
    const next: SessionInspectorState = {
      hidden: raw.hidden,
      tab: normalizeInspectorTab(raw.tab, allowedTabsRef.current),
      manual: raw.manual,
      expanded: raw.expanded,
    }
    if (drawerModeRef.current) {
      if (!next.hidden) setDrawerOpen(true)
      else setDrawerOpen(false)
    }
    panelStateRef.current = next
    writeSessionInspectorState(storageKeyRef.current, panelSessionKeyRef.current, next)
    setPanelStateBox({ scope: panelScopeRef.current, state: next })
  }, [])

  const commitSelectedId = useCallback((next: string | null) => {
    setSelectedIdBox({ scope: fileCacheKeyRef.current, value: next })
    patchSessionInspectorUi(fileCacheKeyRef.current, { selectedSubagentId: next })
  }, [])

  const commitActiveDiffPath = useCallback((next: string | null) => {
    setActiveDiffPathState(next)
    patchSessionInspectorUi(fileCacheKeyRef.current, { activeDiffPath: next })
  }, [])

  const commitFiles = useCallback((updater: (current: OpenFile[]) => OpenFile[], nextActive?: string | null | ((active: string | null, nextFiles: OpenFile[]) => string | null)) => {
    const nextFiles = updater(filesRef.current)
    const resolvedActive = nextActive === undefined
      ? activePathRef.current
      : typeof nextActive === 'function'
        ? nextActive(activePathRef.current, nextFiles)
        : nextActive
    const validActive = resolvedActive !== null && nextFiles.some((f) => openFileKey(f) === resolvedActive) ? resolvedActive : null
    filesRef.current = nextFiles
    activePathRef.current = validActive
    writeSessionFiles(fileCacheKeyRef.current, nextFiles, validActive)
    setFilesBox({ scope: fileCacheKeyRef.current, value: nextFiles })
    setActivePathBox({ scope: fileCacheKeyRef.current, value: validActive })
  }, [])

  const commitActivePath = useCallback((nextActive: string | null) => {
    const validActive = nextActive !== null && filesRef.current.some((f) => openFileKey(f) === nextActive) ? nextActive : null
    activePathRef.current = validActive
    writeSessionFiles(fileCacheKeyRef.current, filesRef.current, validActive)
    setActivePathBox({ scope: fileCacheKeyRef.current, value: validActive })
  }, [])

  const abortAllFiles = useCallback(() => {
    for (const ctl of fileAbort.current.values()) ctl.abort()
    fileAbort.current.clear()
  }, [])

  useEffect(() => pinSessionFiles(fileCacheKey), [fileCacheKey])

  useEffect(() => () => {
    abortAllFiles()
    markSessionFilesIdle(fileCacheKeyRef.current)
  }, [abortAllFiles])

  // Restore this session's isolated panel state when session/storage changes on an already-mounted hook (e.g. Inbox).
  useEffect(() => {
    if (prevPanelScopeRef.current === panelScope) return
    prevPanelScopeRef.current = panelScope
    const restored = readSessionInspectorState(storageKey, panelSessionKey, {
      hidden: defaultHidden,
      tab: defaultTab,
      allowedTabs,
    })
    panelStateRef.current = restored
    setPanelStateBox({ scope: panelScope, state: restored })
  }, [panelScope, storageKey, panelSessionKey, defaultHidden, defaultTab, allowedTabs])

  // Event-derived views scan the whole transcript. Streaming replaces `events` on every delta batch, so derive from a
  // deferred copy (React drops intermediate batches under load) and skip it entirely while the inspector is disabled.
  // The Changes fold (full re-fold + Myers diff stats) only runs while the panel is actually shown.
  const deferredEvents = useDeferredValue(events)
  const liveEvents = enabled ? deferredEvents : NO_EVENTS
  const panelShown = enabled && wide && !panelState.hidden
  const eventsRef = useRef(events); eventsRef.current = events
  const derived = useMemo(() => deriveSubagents(liveEvents), [liveEvents])
  const subagents = useMemo(() => mergeSubagents(apiEntries, derived), [apiEntries, derived])
  const eventPresented = useMemo(() => presentedFiles(liveEvents), [liveEvents])
  const presented = useMemo(
    () => (externalPresented && externalPresented.length > 0 ? [...externalPresented, ...eventPresented] : eventPresented),
    [externalPresented, eventPresented],
  )
  const changes = useMemo(() => (panelShown ? deriveSessionChanges(liveEvents) : NO_CHANGES), [liveEvents, panelShown])

  const refresh = useCallback(async () => {
    if (disableSubagents || !enabled || !deviceOnline || !sessionId || !hub) { setSupported(null); return }
    const seq = ++requestSeq.current
    setLoading(true)
    try {
      const result = await hubClient.get<SubagentListResult>(`/api/v1/sessions/${encodeURIComponent(sessionId)}/subagents`)
      if (seq !== requestSeq.current) return
      const list = Array.isArray(result?.subagents) ? result.subagents : []
      const normalized = list
        .filter((entry): entry is SubagentEntry => !!entry && typeof entry.id === 'string' && entry.id.length > 0)
        .map(normalizeEntry)
      // Initial API hydration carries historical subagents: seed them before setting state so returning to a
      // session with cached events never falsely auto-switches away from Files / Changes / Browser.
      if (!apiInitialSeeded.current) {
        apiInitialSeeded.current = true
        if (subSeeded.current !== null) {
          for (const entry of normalized) subSeeded.current.add(entry.id)
        }
      }
      const isSupported = result?.supported === true
      if (isSupported) {
        endpointUnsupportedRef.current = false
        unsupportedReprobesRef.current = 0
      }
      setSupported(isSupported)
      setApiEntries(normalized)
      setError(null)
    } catch (e) {
      if (seq !== requestSeq.current) return
      setApiEntries([])
      if (isApiError(e) && (
        e.status === 404
        || e.status === 501
        || e.code === 'E_NOT_FOUND'
        || e.code === 'E_UNSUPPORTED_METHOD'
        || e.code === 'E_NOT_IMPLEMENTED'
      )) {
        // Endpoint genuinely absent or unimplemented: fall back cleanly to read-only event derivation without re-polling.
        endpointUnsupportedRef.current = true
        setSupported(false)
        setError(null)
      } else {
        setSupported(null)
        setError(isApiError(e) ? e.code : 'E_NETWORK')
      }
    } finally {
      if (seq === requestSeq.current) setLoading(false)
    }
  }, [disableSubagents, enabled, deviceOnline, sessionId, hub])

  // Session switch: reset transient per-conversation state while restoring this session's persisted open files & UI state.
  useEffect(() => {
    const prevKey = prevFileCacheKeyRef.current
    if (prevKey !== fileCacheKey) {
      abortAllFiles()
      markSessionFilesIdle(prevKey)
      prevFileCacheKeyRef.current = fileCacheKey
      bindSessionPersistKey(fileCacheKey, persistFileKey)
      const restored = readSessionFiles(fileCacheKey)
      const restoredUi = readSessionInspectorUi(fileCacheKey)
      filesRef.current = restored.files
      activePathRef.current = restored.activePath
      setFilesBox({ scope: fileCacheKey, value: restored.files })
      setActivePathBox({ scope: fileCacheKey, value: restored.activePath })
      setSelectedIdBox({ scope: fileCacheKey, value: restoredUi.selectedSubagentId ?? null })
      setActiveDiffPathState(restoredUi.activeDiffPath ?? null)
      setActiveAcceptanceId(null)
      setPendingUrlBox(null)
      setPendingDirBox(null)
      setFileReqBox(null)
      setDiffReqBox(null)
      setSubagentReqBox(null)
      setAcceptanceReqBox(null)
      setInfoReqBox({ id: 0, scope: fileCacheKey })
      setTerminalReqBox({ id: 0, scope: fileCacheKey })
      setClosedFileReqBox(null)
      fileSeq.current = new Map()
      fileGeneration.current++
    }
    hydratedFor.current = undefined
    prevSubSignalRef.current = ''
    endpointUnsupportedRef.current = false
    unsupportedReprobesRef.current = 0
    subSeeded.current = null
    apiInitialSeeded.current = false
    derivedInitialSeeded.current = false
    presentedSeeded.current = false
    seenPresented.current = new Set()
    openedAt.current = Date.now()
    requestSeq.current++
    setApiEntries([])
    setSupported(null)
    setError(null)
  }, [enabled, fileCacheKey, persistFileKey, hub, abortAllFiles])

  useEffect(() => {
    if (disableSubagents || !enabled || !deviceOnline || !sessionId || !hub) return
    void refresh()
  }, [disableSubagents, enabled, deviceOnline, sessionId, hub, refresh])

  const signature = useMemo(() => subagentRefreshSignature(liveEvents), [liveEvents])
  const subSignal = useMemo(() => subagentSignalSignature(liveEvents), [liveEvents])
  useEffect(() => {
    if (disableSubagents || !enabled || !deviceOnline || !sessionId || !hub) return
    if (hydratedFor.current !== sessionId) {
      hydratedFor.current = sessionId
      prevSubSignalRef.current = subSignal
      return
    }
    const newSubagentActivity = subSignal !== prevSubSignalRef.current
    prevSubSignalRef.current = subSignal
    if (endpointUnsupportedRef.current) return
    // Adapters like Claude / Codex / ACP report `supported: false` on initial open when 0 subagents exist yet.
    // Ignore plain `turn.end` while unsupported, and cap automatic re-probes when genuine subagent activity arrives.
    if (supportedRef.current === false && !newSubagentActivity) return
    if (supportedRef.current === false) {
      if (unsupportedReprobesRef.current >= 3) return
      unsupportedReprobesRef.current++
    }
    const timer = window.setTimeout(() => { void refresh() }, SUBAGENT_REFRESH_MS)
    return () => window.clearTimeout(timer)
  }, [disableSubagents, signature, subSignal, enabled, deviceOnline, sessionId, hub, refresh])

  // A subagent appearing live after load switches the right sidebar to Subagents.
  useEffect(() => {
    if (disableSubagents || !enabled) return
    const ids = subagents.map((entry) => entry.id)
    if (!derivedInitialSeeded.current && liveEvents.length > 0) {
      derivedInitialSeeded.current = true
      if (subSeeded.current === null) subSeeded.current = new Set(ids)
      else for (const id of ids) subSeeded.current.add(id)
      return
    }
    if (ids.length === 0) return
    if (subSeeded.current === null) { subSeeded.current = new Set(ids); return }
    const fresh = ids.filter((id) => !subSeeded.current!.has(id))
    if (fresh.length === 0) return
    for (const id of ids) subSeeded.current.add(id)
    setSubagentReqBox({ id: ++subagentReqSeq.current, subagentId: null, scope: fileCacheKeyRef.current })
    commitPanelState((cur) => ({ ...cur, hidden: false, tab: 'subagents' }))
  }, [disableSubagents, subagents, liveEvents.length, enabled, commitPanelState])

  const resolveFileTarget = useCallback((reqDeviceId?: string): { target: FileApiTarget | undefined; online: boolean } => {
    if (reqDeviceId) {
      const online = deviceOnlineById && reqDeviceId in deviceOnlineById ? deviceOnlineById[reqDeviceId] !== false : true
      return { target: { kind: 'device', deviceId: reqDeviceId }, online }
    }
    if (effectiveFileSessionId) {
      return { target: { kind: 'session', sessionId: effectiveFileSessionId }, online: effectiveFileOnline }
    }
    if (defaultDeviceId) {
      const online = deviceOnlineById && defaultDeviceId in deviceOnlineById ? deviceOnlineById[defaultDeviceId] !== false : effectiveFileOnline
      return { target: { kind: 'device', deviceId: defaultDeviceId }, online }
    }
    return { target: undefined, online: false }
  }, [effectiveFileSessionId, effectiveFileOnline, defaultDeviceId, deviceOnlineById])

  const fetchLegacyFile = useCallback(async (
    target: FileApiTarget | undefined,
    online: boolean,
    path: string,
    signal?: AbortSignal,
  ): Promise<
    | { ok: true; data: FileReadResult }
    | { ok: false; error: string; errorDetails?: Record<string, unknown>; errorMessage?: string }
  > => {
    if (!target || !hub || !online) {
      return { ok: false, error: 'E_DEVICE_OFFLINE', errorDetails: { reason: 'device_offline' } }
    }
    try {
      const data = await hubClient.get<FileReadResult>(fileApiBase(target), { query: { path }, signal })
      return { ok: true, data }
    } catch (e) {
      if (isApiError(e)) {
        const det = e.details && typeof e.details === 'object' ? (e.details as Record<string, unknown>) : undefined
        return {
          ok: false,
          error: e.code,
          ...(det ? { errorDetails: det } : {}),
          ...(e.message ? { errorMessage: e.message } : {}),
        }
      }
      return { ok: false, error: 'E_FILE_UNREADABLE' }
    }
  }, [hub])

  const openDirectory = useCallback((path: string) => {
    commitActivePath(null)
    setPendingDirBox({ id: ++dirSeq.current, path, scope: fileCacheKeyRef.current })
    commitPanelState((cur) => ({ ...cur, tab: 'files', hidden: false, manual: false }))
  }, [commitActivePath, commitPanelState])

  const showFile = useCallback((
    path: string,
    source: FileSource,
    fallback?: string,
    description?: string,
    line?: number,
    opts?: {
      background?: boolean
      inCurrentTab?: boolean
      deviceId?: string
      deviceName?: string
      attachmentId?: string
      byteSize?: number
      mtimeMs?: number
      knownKind?: DirEntry['kind']
      mimeType?: string
      sha256?: string
      title?: string
      forceReload?: boolean
    },
  ) => {
    const at = Date.now()
    const reqDeviceId = opts?.deviceId
    const reqAttachmentId = opts?.attachmentId
    const key = openFileKey({
      path,
      ...(reqDeviceId ? { deviceId: reqDeviceId } : {}),
      ...(reqAttachmentId ? { attachmentId: reqAttachmentId } : {}),
    })
    const cacheKey = fileCacheKeyRef.current
    const generation = fileGeneration.current
    const seq = (fileSeq.current.get(key) ?? 0) + 1
    fileSeq.current.set(key, seq)
    fileAbort.current.get(key)?.abort()
    const ctl = new AbortController()
    fileAbort.current.set(key, ctl)

    const { target, online } = resolveFileTarget(reqDeviceId)
    if (opts?.forceReload && target) {
      invalidateCachedFileContent(target, path)
    }
    const cached = !opts?.forceReload && target && hub && online ? getCachedFileContent(target, path) : undefined
    const exactCacheHit = Boolean(
      cached
      && (
        (opts?.mtimeMs !== undefined && cached.mtimeMs !== undefined && cached.mtimeMs === opts.mtimeMs)
        || (opts?.mtimeMs === undefined && at - cached.cachedAt < FILE_CACHE_SOFT_TTL_MS)
      ),
    )

    const initialClass = classifyFileKind(path, opts?.mimeType)
    if (line !== undefined) writeSessionFileViewMode(cacheKey, key, undefined)
    commitFiles(
      (current) => {
        const index = current.findIndex((file) => openFileKey(file) === key)
        const prev = index >= 0 ? current[index] : undefined
        const entry: OpenFile = {
          ...(reqDeviceId || reqAttachmentId ? { id: key } : {}),
          ...(reqDeviceId ? { deviceId: reqDeviceId } : prev?.deviceId ? { deviceId: prev.deviceId } : {}),
          ...(opts?.deviceName ? { deviceName: opts.deviceName } : prev?.deviceName ? { deviceName: prev.deviceName } : {}),
          ...(reqAttachmentId ? { attachmentId: reqAttachmentId } : prev?.attachmentId ? { attachmentId: prev.attachmentId } : {}),
          ...(opts?.sha256 ? { sha256: opts.sha256 } : prev?.sha256 ? { sha256: prev.sha256 } : {}),
          ...(opts?.title ? { title: opts.title } : prev?.title ? { title: prev.title } : {}),
          path,
          text: cached ? cached.text : (fallback ? cleanReadOutput(fallback) : (prev?.text ?? '')),
          eof: exactCacheHit,
          at,
          source,
          loading: !exactCacheHit,
          error: undefined,
          errorDetails: undefined,
          errorMessage: undefined,
          viewerKind: cached?.viewerKind ?? prev?.viewerKind ?? initialClass.kind,
          mimeType: cached?.mimeType ?? opts?.mimeType ?? prev?.mimeType ?? initialClass.mimeType,
          byteSize: cached?.byteSize ?? opts?.byteSize ?? prev?.byteSize,
          blobUrl: prev?.blobUrl,
          pdfBytes: prev?.pdfBytes,
          pdfRange: prev?.pdfRange,
          tooLarge: false,
          truncated: cached ? cached.truncated : false,
          reloadVersion: opts?.forceReload ? (prev?.reloadVersion ?? 0) + 1 : (prev?.reloadVersion ?? 0),
          ...(description ? { description } : prev?.description ? { description: prev.description } : {}),
          ...(line !== undefined ? { line } : {}),
        }
        if (index < 0) return [...current, entry]
        const next = [...current]
        next[index] = entry
        return next
      },
      opts?.background ? undefined : key,
    )
    if (!opts?.background) {
      setFileReqBox({
        id: ++fileReqSeq.current,
        key,
        path,
        ...(opts?.title ? { title: opts.title } : {}),
        ...(opts?.inCurrentTab ? { inCurrentTab: true } : {}),
        scope: fileCacheKeyRef.current,
      })
      commitPanelState((cur) => ({ ...cur, tab: 'files', hidden: false, manual: false }))
    }
    if (exactCacheHit) return

    const isStale = () => fileGeneration.current !== generation || fileSeq.current.get(key) !== seq || ctl.signal.aborted
    const patchFile = (patch: Partial<OpenFile>) => {
      if (isStale()) return
      commitFiles((current) => current.map((file) => (openFileKey(file) === key ? { ...file, ...patch, at: Date.now() } : file)))
    }
    const replaceBlob = (nextUrl: string | undefined) => {
      setSessionFileBlob(cacheKey, key, nextUrl)
    }
    const openDirInstead = (dirPath: string) => {
      replaceBlob(undefined)
      commitFiles(
        (current) => current.filter((f) => openFileKey(f) !== key),
        (active, nextFiles) => (active === key ? (nextFiles.length > 0 ? openFileKey(nextFiles[nextFiles.length - 1]!) : null) : active),
      )
      openDirectory(dirPath)
    }

    void (async () => {
      // Hub-hosted attachment file (when no device path is bound, OR source device is offline): render image or
      // text/HTML/Markdown/JSON/CSV deliverables directly from Hub attachment storage so prototypes & reports stay previewable offline.
      if (reqAttachmentId && (!target || !online)) {
        if (!hub) {
          patchFile({ loading: false, eof: true, error: 'E_DEVICE_OFFLINE' })
          return
        }
        if (initialClass.kind === 'image') {
          try {
            const url = await fetchAttachmentBlobUrl(reqAttachmentId)
            if (isStale()) return
            patchFile({ viewerKind: 'image', mimeType: opts?.mimeType ?? initialClass.mimeType, blobUrl: url, loading: false, eof: true, error: undefined })
            return
          } catch { /* fall through to binary card with Download */ }
        }
        if (TEXT_LIKE_PREVIEW_KINDS.has(initialClass.kind)) {
          try {
            const raw = await fetchAttachmentBytes(reqAttachmentId, { signal: ctl.signal, maxBytes: MAX_PREVIEW_TEXT_BYTES })
            if (isStale()) return
            if (!isBinaryBytes(raw.bytes)) {
              const decoded = new TextDecoder('utf-8', { ignoreBOM: false }).decode(raw.bytes)
              patchFile({
                viewerKind: initialClass.kind,
                mimeType: opts?.mimeType ?? initialClass.mimeType,
                byteSize: raw.size,
                text: decoded,
                truncated: false,
                loading: false,
                eof: true,
                error: undefined,
              })
              return
            }
          } catch (e) {
            if (isStale()) return
            if (isApiError(e) && e.code === 'E_PAYLOAD_TOO_LARGE') {
              patchFile({ viewerKind: initialClass.kind, mimeType: opts?.mimeType ?? initialClass.mimeType, ...(opts?.byteSize !== undefined ? { byteSize: opts.byteSize } : {}), tooLarge: true, loading: false, eof: true, error: undefined })
              return
            }
            /* fall through to binary card with Download */
          }
        }
        patchFile({
          viewerKind: 'binary',
          mimeType: opts?.mimeType ?? initialClass.mimeType,
          ...(opts?.byteSize !== undefined ? { byteSize: opts.byteSize } : {}),
          loading: false,
          eof: true,
          error: undefined,
        })
        return
      }
      if (!target || !hub || !online) {
        patchFile({
          loading: false,
          eof: true,
          ...(fallback
            ? { error: undefined, errorDetails: undefined, errorMessage: undefined }
            : { error: 'E_DEVICE_OFFLINE', errorDetails: { reason: 'device_offline' }, errorMessage: undefined }),
        })
        return
      }

      // Fast path for text/code/markdown/json/html/svg/csv/ipynb/mermaid: go straight to `/files/raw` in ONE RPC
      // (skipping redundant pre-flight `/files/stat`), using ETag revalidation when stale cached bytes exist.
      const knownOversizedText = opts?.knownKind === 'file' && opts.byteSize !== undefined && opts.byteSize > MAX_PREVIEW_TEXT_BYTES
      if (TEXT_LIKE_PREVIEW_KINDS.has(initialClass.kind) && !knownOversizedText) {
        try {
          const raw = await fetchSessionFileBytes(
            target,
            path,
            ctl.signal,
            cached?.etag ? { ifNoneMatch: cached.etag, deduplicate: false } : { deduplicate: true },
          )
          if (isStale()) return
          replaceBlob(undefined)
          if (raw.notModified && cached) {
            putCachedFileContent(target, path, { ...cached, cachedAt: Date.now() })
            patchFile({ loading: false, eof: true, error: undefined })
            return
          }
          const resolvedPath = raw.resolvedPath || path
          const classified = classifyFileKind(resolvedPath, raw.mimeType || opts?.mimeType)
          const mimeType = classified.mimeType || raw.mimeType
          if (isBinaryBytes(raw.bytes)) {
            putCachedFileContent(target, path, {
              path,
              resolvedPath,
              text: '',
              mimeType: raw.mimeType || mimeType,
              viewerKind: 'binary',
              byteSize: raw.size,
              ...(raw.mtimeMs !== undefined ? { mtimeMs: raw.mtimeMs } : opts?.mtimeMs !== undefined ? { mtimeMs: opts.mtimeMs } : {}),
              ...(raw.etag ? { etag: raw.etag } : {}),
              truncated: false,
              isBinary: true,
              cachedAt: Date.now(),
            })
            patchFile({ viewerKind: 'binary', mimeType: raw.mimeType || mimeType, byteSize: raw.size, text: '', loading: false, eof: true, error: undefined })
            return
          }
          const decoded = new TextDecoder('utf-8', { ignoreBOM: false }).decode(raw.bytes)
          putCachedFileContent(target, path, {
            path,
            resolvedPath,
            text: decoded,
            mimeType,
            viewerKind: classified.kind,
            byteSize: raw.size,
            ...(raw.mtimeMs !== undefined ? { mtimeMs: raw.mtimeMs } : opts?.mtimeMs !== undefined ? { mtimeMs: opts.mtimeMs } : {}),
            ...(raw.etag ? { etag: raw.etag } : {}),
            truncated: false,
            cachedAt: Date.now(),
          })
          patchFile({
            viewerKind: classified.kind,
            mimeType,
            byteSize: raw.size,
            text: decoded,
            truncated: false,
            loading: false,
            eof: true,
            error: undefined,
          })
          return
        } catch (e) {
          if (isStale()) return
          if (isApiError(e)) {
            const det = e.details && typeof e.details === 'object' ? e.details as Record<string, unknown> : undefined
            if (e.code === 'E_VALIDATION') {
              if (det?.kind === 'dir') {
                openDirInstead(typeof det.path === 'string' && det.path ? det.path : path)
                return
              }
              const probe = await statSessionFile(target, path, ctl.signal)
              if (isStale()) return
              if (probe.supported && 'stat' in probe && probe.stat.kind === 'dir') {
                openDirInstead(probe.stat.path || path)
                return
              }
              patchFile({
                loading: false,
                eof: true,
                ...(fallback
                  ? { error: undefined, errorDetails: undefined, errorMessage: undefined }
                  : { error: e.code, errorDetails: det, errorMessage: e.message }),
              })
              return
            }
            if (e.code === 'E_PAYLOAD_TOO_LARGE') {
              const sz = typeof det?.size === 'number' ? det.size : opts?.byteSize
              const legacy = await fetchLegacyFile(target, online, path, ctl.signal)
              if (isStale()) return
              replaceBlob(undefined)
              if (legacy.ok) {
                patchFile({ viewerKind: initialClass.kind, mimeType: initialClass.mimeType, byteSize: sz ?? legacy.data.bytes, text: legacy.data.text, truncated: true, loading: false, eof: true, error: undefined, errorDetails: undefined, errorMessage: undefined })
              } else {
                patchFile({ viewerKind: initialClass.kind, mimeType: initialClass.mimeType, byteSize: sz, tooLarge: true, loading: false, eof: true, error: undefined, errorDetails: undefined, errorMessage: undefined })
              }
              return
            }
            if (e.code === 'E_NOT_FOUND' || e.code === 'E_FORBIDDEN' || e.code === 'E_DEVICE_OFFLINE') {
              patchFile({
                loading: false,
                eof: true,
                ...(fallback
                  ? { error: undefined, errorDetails: undefined, errorMessage: undefined }
                  : { error: e.code, errorDetails: det, errorMessage: e.message }),
              })
              return
            }
          }
          // Fall through to stat + legacy path for older nodes / stubbed QA servers without `/files/raw`.
        }
      }

      // Reuse already-known file metadata from `dirCache` when available to skip `/files/stat`.
      const statRes = opts?.knownKind === 'file' && opts.byteSize !== undefined
        ? {
            supported: true as const,
            stat: {
              path,
              kind: 'file' as const,
              size: opts.byteSize,
              mtimeMs: opts.mtimeMs ?? 0,
              ...(opts.mimeType ? { mimeType: opts.mimeType } : {}),
            },
          }
        : await statSessionFile(target, path, ctl.signal)
      if (isStale()) return

      if (statRes.supported) {
        if ('error' in statRes) {
          patchFile({
            loading: false,
            eof: true,
            ...(fallback
              ? { error: undefined, errorDetails: undefined, errorMessage: undefined }
              : { error: statRes.error, errorDetails: statRes.errorDetails, errorMessage: statRes.errorMessage }),
          })
          return
        }
        const st = statRes.stat
        // Clicking a directory citation opens that folder right in the Orca File Explorer tree.
        if (st.kind === 'dir') {
          openDirInstead(st.path || path)
          return
        }
        const classified = classifyFileKind(st.path || path, st.mimeType)
        const mimeType = st.mimeType || classified.mimeType

        // 1. PDF preview (direct bytes <= 2 MiB, HTTP Range transport > 2 MiB)
        if (classified.kind === 'pdf') {
          if (st.size > MAX_PREVIEW_BINARY_BYTES) {
            replaceBlob(undefined)
            patchFile({ viewerKind: 'pdf', mimeType, byteSize: st.size, tooLarge: true, loading: false, eof: true, error: undefined })
            return
          }
          if (st.size > PDF_RANGE_THRESHOLD_BYTES) {
            replaceBlob(undefined)
            const rangeTarget: PdfRangeSource = typeof target === 'string'
              ? { sessionId: target, path: st.path || path, size: st.size }
              : target.kind === 'device'
                ? { deviceId: target.deviceId, path: st.path || path, size: st.size }
                : { sessionId: target.sessionId, path: st.path || path, size: st.size }
            patchFile({
              viewerKind: 'pdf',
              mimeType,
              byteSize: st.size,
              pdfBytes: undefined,
              pdfRange: rangeTarget,
              loading: false,
              eof: true,
              error: undefined,
            })
            return
          }
          try {
            const raw = await fetchSessionFileBytes(target, st.path || path, ctl.signal)
            if (isStale()) return
            replaceBlob(undefined)
            patchFile({
              viewerKind: 'pdf',
              mimeType,
              byteSize: raw.size,
              pdfBytes: raw.bytes,
              pdfRange: undefined,
              loading: false,
              eof: true,
              error: undefined,
            })
          } catch (e) {
            if (!isStale()) {
              const det = isApiError(e) && e.details && typeof e.details === 'object' ? (e.details as Record<string, unknown>) : undefined
              patchFile({ viewerKind: 'pdf', mimeType, byteSize: st.size, loading: false, eof: true, error: isApiError(e) ? e.code : 'E_FILE_UNREADABLE', errorDetails: det, errorMessage: isApiError(e) ? e.message : undefined })
            }
          }
          return
        }

        // 2. Raster images, audio, video (authenticated blob URL)
        if (classified.kind === 'image' || classified.kind === 'audio' || classified.kind === 'video') {
          if (st.size > MAX_PREVIEW_BINARY_BYTES) {
            replaceBlob(undefined)
            patchFile({ viewerKind: classified.kind, mimeType, byteSize: st.size, tooLarge: true, loading: false, eof: true, error: undefined })
            return
          }
          try {
            const fetched = await fetchSessionFileBlobUrl(target, st.path || path, mimeType, ctl.signal)
            if (isStale()) {
              revokeBlob(fetched.blobUrl)
              return
            }
            replaceBlob(fetched.blobUrl)
            patchFile({
              viewerKind: classified.kind,
              mimeType: fetched.mimeType,
              byteSize: fetched.size,
              blobUrl: fetched.blobUrl,
              loading: false,
              eof: true,
              error: undefined,
            })
          } catch (e) {
            if (!isStale()) {
              const det = isApiError(e) && e.details && typeof e.details === 'object' ? (e.details as Record<string, unknown>) : undefined
              patchFile({ viewerKind: classified.kind, mimeType, byteSize: st.size, loading: false, eof: true, error: isApiError(e) ? e.code : 'E_FILE_UNREADABLE', errorDetails: det, errorMessage: isApiError(e) ? e.message : undefined })
            }
          }
          return
        }

        // 3. Known non-previewable binary (archives, weights, office docs) — metadata card + Download without wasting bandwidth
        if (classified.kind === 'binary') {
          replaceBlob(undefined)
          patchFile({ viewerKind: 'binary', mimeType, byteSize: st.size, loading: false, eof: true, error: undefined })
          return
        }

        // 4. Text / code / markdown / svg / csv / ipynb / mermaid / html / json
        if (st.size > MAX_PREVIEW_TEXT_BYTES) {
          const legacy = await fetchLegacyFile(target, online, st.path || path, ctl.signal)
          if (isStale()) return
          replaceBlob(undefined)
          if (legacy.ok) {
            patchFile({ viewerKind: classified.kind, mimeType, byteSize: st.size, text: legacy.data.text, truncated: true, loading: false, eof: true, error: undefined, errorDetails: undefined, errorMessage: undefined })
          } else {
            patchFile({ viewerKind: classified.kind, mimeType, byteSize: st.size, tooLarge: true, loading: false, eof: true, error: undefined, errorDetails: undefined, errorMessage: undefined })
          }
          return
        }
        try {
          const raw = await fetchSessionFileBytes(target, st.path || path, ctl.signal)
          if (isStale()) return
          replaceBlob(undefined)
          if (isBinaryBytes(raw.bytes)) {
            patchFile({ viewerKind: 'binary', mimeType: raw.mimeType || mimeType, byteSize: raw.size, text: '', loading: false, eof: true, error: undefined })
            return
          }
          const decoded = new TextDecoder('utf-8', { ignoreBOM: false }).decode(raw.bytes)
          putCachedFileContent(target, path, {
            path,
            resolvedPath: st.path || path,
            text: decoded,
            mimeType,
            viewerKind: classified.kind,
            byteSize: raw.size,
            ...(raw.mtimeMs !== undefined ? { mtimeMs: raw.mtimeMs } : st.mtimeMs > 0 ? { mtimeMs: st.mtimeMs } : {}),
            ...(raw.etag ? { etag: raw.etag } : {}),
            truncated: false,
            cachedAt: Date.now(),
          })
          patchFile({
            viewerKind: classified.kind,
            mimeType,
            byteSize: raw.size,
            text: decoded,
            truncated: false,
            loading: false,
            eof: true,
            error: undefined,
          })
          return
        } catch {
          // Fall through to legacy text read if `/files/raw` failed unexpectedly.
          if (isStale()) return
        }
      }

      // Fallback for older device nodes or stubbed QA servers without `/files/stat` + `/files/raw`.
      const result = await fetchLegacyFile(target, online, path, ctl.signal)
      if (isStale()) return
      if (!result.ok) {
        patchFile({
          loading: false,
          eof: true,
          ...(fallback
            ? { error: undefined, errorDetails: undefined, errorMessage: undefined }
            : { error: result.error, errorDetails: result.errorDetails, errorMessage: result.errorMessage }),
        })
        return
      }
      patchFile({
        viewerKind: initialClass.kind,
        mimeType: initialClass.mimeType,
        byteSize: result.data.bytes,
        text: result.data.text,
        truncated: result.data.truncated,
        eof: true,
        loading: false,
        error: undefined,
        errorDetails: undefined,
        errorMessage: undefined,
      })
    })()
  }, [resolveFileTarget, hub, fetchLegacyFile, openDirectory, commitFiles, commitPanelState])

  // Resume any open file whose fetch was aborted when switching away from this session (or hydrated after reload).
  useEffect(() => {
    if (!hub) return
    const incomplete = filesRef.current.filter((file) => !file.eof && !file.loading && !file.error)
    for (const file of incomplete) {
      const { target, online } = resolveFileTarget(file.deviceId)
      if (!target || !online) continue
      showFile(file.path, file.source, undefined, file.description, file.line, {
        background: true,
        ...(file.deviceId ? { deviceId: file.deviceId } : {}),
        ...(file.deviceName ? { deviceName: file.deviceName } : {}),
        ...(file.title ? { title: file.title } : {}),
      })
    }
  }, [fileCacheKey, hub, resolveFileTarget, showFile])

  // Fresh agent `present` delivery opens the sidebar and previews the delivered file; history stays quiet.
  useEffect(() => {
    if (!enabled) return
    if (!presentedSeeded.current) {
      if (liveEvents.length === 0) return
      presentedSeeded.current = true
      for (const item of eventPresented) seenPresented.current.add(`${item.toolId}\u0000${item.path}`)
      return
    }
    const unseen = eventPresented.filter((item) => !seenPresented.current.has(`${item.toolId}\u0000${item.path}`))
    if (unseen.length === 0) return
    for (const item of eventPresented) seenPresented.current.add(`${item.toolId}\u0000${item.path}`)
    const fresh = unseen.filter((item) => item.at >= openedAt.current - 5_000)
    if (fresh.length === 0) return
    const last = fresh[fresh.length - 1]!
    showFile(last.path, 'agent', undefined, last.description)
  }, [eventPresented, liveEvents.length, enabled, showFile])

  const openPanel = useCallback((nextTab?: InspectorTab) => {
    commitPanelState((cur) => ({
      ...cur,
      hidden: false,
      manual: false,
      ...(nextTab !== undefined ? { tab: nextTab } : {}),
    }))
  }, [commitPanelState])
  const closePanel = useCallback(() => {
    if (drawerModeRef.current) {
      setDrawerOpen(false)
      return
    }
    commitPanelState((cur) => ({ ...cur, hidden: true, manual: true, expanded: false }))
  }, [commitPanelState])
  const togglePanel = useCallback(() => {
    if (drawerModeRef.current) {
      setDrawerOpen((v) => !v)
      return
    }
    commitPanelState((cur) => (
      cur.hidden
        ? { ...cur, hidden: false, manual: false }
        : { ...cur, hidden: true, manual: true, expanded: false }
    ))
  }, [commitPanelState])
  const setExpanded = useCallback((next: boolean) => {
    commitPanelState((cur) => ({
      ...cur,
      expanded: next,
      ...(next ? { hidden: false, manual: false } : {}),
    }))
  }, [commitPanelState])
  const toggleExpanded = useCallback(() => {
    commitPanelState((cur) => {
      const nextExpanded = !cur.expanded
      return {
        ...cur,
        expanded: nextExpanded,
        ...(nextExpanded ? { hidden: false, manual: false } : {}),
      }
    })
  }, [commitPanelState])
  const setTab = useCallback((next: InspectorTab) => {
    commitPanelState((cur) => ({ ...cur, tab: next }))
  }, [commitPanelState])
  const selectSubagent = useCallback((id: string | null) => commitSelectedId(id), [commitSelectedId])

  const openSubagent = useCallback((id: string) => {
    commitSelectedId(id)
    setSubagentReqBox({ id: ++subagentReqSeq.current, subagentId: id, scope: fileCacheKeyRef.current })
    commitPanelState((cur) => ({ ...cur, tab: 'subagents', hidden: false, manual: false }))
    if (!endpointUnsupportedRef.current) void refresh()
  }, [refresh, commitPanelState, commitSelectedId])

  const selectAcceptance = useCallback((id: string | null) => {
    setActiveAcceptanceId(id)
  }, [])

  const openAcceptance = useCallback((acceptanceId?: string) => {
    const nextId = acceptanceId?.trim() || null
    if (nextId !== null) setActiveAcceptanceId(nextId)
    setAcceptanceReqBox({ id: ++acceptanceReqSeq.current, acceptanceId: nextId, scope: fileCacheKeyRef.current })
    commitPanelState((cur) => ({ ...cur, tab: 'acceptance', hidden: false, manual: false }))
  }, [commitPanelState])

  const openInfo = useCallback(() => {
    setInfoReqBox({ id: ++infoReqSeq.current, scope: fileCacheKeyRef.current })
    commitPanelState((cur) => ({ ...cur, tab: 'info', hidden: false, manual: false }))
  }, [commitPanelState])

  const toggleInfo = useCallback(() => {
    if (drawerModeRef.current && drawerOpenRef.current && panelStateRef.current.tab === 'info') {
      setDrawerOpen(false)
      return
    }
    commitPanelState((cur) => {
      if (!drawerModeRef.current && !cur.hidden && cur.tab === 'info') {
        return { ...cur, hidden: true, manual: true }
      }
      setInfoReqBox({ id: ++infoReqSeq.current, scope: fileCacheKeyRef.current })
      return { ...cur, tab: 'info', hidden: false, manual: false }
    })
  }, [commitPanelState])

  const openDiff = useCallback((path?: string) => {
    commitActiveDiffPath(path ?? null)
    setDiffReqBox({ id: ++diffReqSeq.current, path: path ?? null, scope: fileCacheKeyRef.current })
    commitPanelState((cur) => ({ ...cur, tab: 'changes', hidden: false, manual: false }))
  }, [commitPanelState, commitActiveDiffPath])

  const openTerminal = useCallback(() => {
    setTerminalReqBox({ id: ++terminalReqSeq.current, scope: fileCacheKeyRef.current })
    commitPanelState((cur) => ({ ...cur, tab: 'terminal', hidden: false, manual: false }))
  }, [commitPanelState])

  const openUrl = useCallback((url: string) => {
    const trimmed = url.trim()
    if (!trimmed) return
    setPendingUrlBox({ id: ++urlSeq.current, url: trimmed, scope: fileCacheKeyRef.current })
    commitPanelState((cur) => ({ ...cur, tab: 'browser', hidden: false, manual: false }))
  }, [commitPanelState])

  const openFile = useCallback((target: FileOpenRequest, opts?: { inCurrentTab?: boolean }) => {
    const effectiveDeviceId = target.deviceId ?? (!target.attachmentId && !effectiveFileSessionId ? defaultDeviceId : undefined)
    // Tool-output text for this path is looked up on demand (a click), not re-derived on every streaming delta.
    const known = effectiveDeviceId || target.attachmentId ? undefined : fileTargets(eventsRef.current).filter((candidate) => candidate.path === target.path).sort((a, b) => b.at - a.at)[0]
    showFile(target.path, 'user', target.text || known?.text, target.description, target.line, {
      ...(opts?.inCurrentTab ? { inCurrentTab: true } : {}),
      ...(effectiveDeviceId ? { deviceId: effectiveDeviceId } : {}),
      ...(target.deviceName ? { deviceName: target.deviceName } : {}),
      ...(target.attachmentId ? { attachmentId: target.attachmentId } : {}),
      ...(target.byteSize !== undefined ? { byteSize: target.byteSize } : {}),
      ...(target.mtimeMs !== undefined ? { mtimeMs: target.mtimeMs } : {}),
      ...(target.knownKind ? { knownKind: target.knownKind } : {}),
      ...(target.mimeType ? { mimeType: target.mimeType } : {}),
      ...(target.sha256 ? { sha256: target.sha256 } : {}),
      ...(target.title ? { title: target.title } : {}),
    })
  }, [effectiveFileSessionId, defaultDeviceId, showFile])

  const prefetchFile = useCallback((req: { path: string; byteSize?: number; mtimeMs?: number; kind?: DirEntry['kind']; deviceId?: string }) => {
    if (!hub || !req.path) return
    const { target, online } = resolveFileTarget(req.deviceId)
    if (!target || !online) return
    void prefetchSessionFile(target, req.path, {
      ...(req.byteSize !== undefined ? { byteSize: req.byteSize } : {}),
      ...(req.mtimeMs !== undefined ? { mtimeMs: req.mtimeMs } : {}),
      ...(req.kind ? { kind: req.kind } : {}),
    })
  }, [hub, resolveFileTarget])

  const openPresented = useCallback((keyOrPath: string, opts?: { inCurrentTab?: boolean }) => {
    const item = [...presented].reverse().find((candidate) => openFileKey(candidate) === keyOrPath || candidate.path === keyOrPath)
    if (!item) {
      showFile(keyOrPath, 'agent', undefined, undefined, undefined, opts?.inCurrentTab ? { inCurrentTab: true } : undefined)
      return
    }
    showFile(item.path, 'agent', undefined, item.description, undefined, {
      ...(opts?.inCurrentTab ? { inCurrentTab: true } : {}),
      ...(item.deviceId ? { deviceId: item.deviceId } : {}),
      ...(item.deviceName ? { deviceName: item.deviceName } : {}),
      ...(item.attachmentId ? { attachmentId: item.attachmentId } : {}),
      ...(item.byteSize !== undefined ? { byteSize: item.byteSize } : {}),
      ...(item.mtimeMs !== undefined ? { mtimeMs: item.mtimeMs } : {}),
      ...(item.knownKind ? { knownKind: item.knownKind } : {}),
      ...(item.mimeType ? { mimeType: item.mimeType } : {}),
      ...(item.sha256 ? { sha256: item.sha256 } : {}),
      ...(item.title ? { title: item.title } : {}),
    })
  }, [presented, showFile])

  const reloadFile = useCallback((keyOrPath: string) => {
    const existing = filesRef.current.find((f) => openFileKey(f) === keyOrPath || f.path === keyOrPath)
    if (!existing) return
    showFile(existing.path, existing.source, undefined, existing.description, existing.line, {
      ...(existing.deviceId ? { deviceId: existing.deviceId } : {}),
      ...(existing.deviceName ? { deviceName: existing.deviceName } : {}),
      ...(existing.attachmentId ? { attachmentId: existing.attachmentId } : {}),
      ...(existing.byteSize !== undefined ? { byteSize: existing.byteSize } : {}),
      ...(existing.mimeType ? { mimeType: existing.mimeType } : {}),
      ...(existing.sha256 ? { sha256: existing.sha256 } : {}),
      ...(existing.title ? { title: existing.title } : {}),
      forceReload: true,
    })
  }, [showFile])

  const downloadFile = useCallback(async (
    keyOrPath: string,
    opts?: { onProgress?: (p: DownloadProgress) => void },
  ): Promise<DownloadResult> => {
    const existing = filesRef.current.find((f) => openFileKey(f) === keyOrPath || f.path === keyOrPath)
    const filePath = existing?.path ?? keyOrPath
    const { target, online } = resolveFileTarget(existing?.deviceId)
    // Prefer Hub attachment when the file is Hub-hosted and has no online device backing (offline-resilient!).
    if (existing?.attachmentId && (!target || !online)) {
      if (!hub) return { ok: false, code: 'E_DEVICE_OFFLINE', message: 'not connected to hub' }
      return downloadAttachmentFile(existing.attachmentId, existing.title || filePath.split(/[\\/]/).pop() || 'download', opts)
    }
    return downloadSessionFile(
      hub && online ? target : undefined,
      filePath,
      existing?.text || undefined,
      existing?.mimeType || 'application/octet-stream',
      opts,
    )
  }, [resolveFileTarget, hub])

  const setActiveFile = useCallback((keyOrPath: string | null) => {
    commitActivePath(keyOrPath)
    if (keyOrPath !== null) commitPanelState((cur) => ({ ...cur, tab: 'files' }))
  }, [commitActivePath, commitPanelState])

  const closeFile = useCallback((keyOrPath: string) => {
    const existing = filesRef.current.find((f) => openFileKey(f) === keyOrPath || f.path === keyOrPath)
    const key = existing ? openFileKey(existing) : keyOrPath
    fileAbort.current.get(key)?.abort()
    fileAbort.current.delete(key)
    setSessionFileBlob(fileCacheKeyRef.current, key, undefined)
    setClosedFileReqBox({ id: ++closedFileReqSeq.current, key, scope: fileCacheKeyRef.current })
    commitFiles(
      (current) => current.filter((file) => openFileKey(file) !== key),
      (active, next) => (active === key ? (next.length > 0 ? openFileKey(next[next.length - 1]!) : null) : active),
    )
  }, [commitFiles])

  const listDirectory = useCallback(async (path: string): Promise<DirListResult> => {
    const { target, online } = resolveFileTarget(undefined)
    if (!target || !hub || !online || !path.trim()) return { ok: false, error: 'E_DEVICE_OFFLINE' }
    try {
      const result = await hubClient.get<{ path: string; entries: DirEntry[]; truncated: boolean }>(
        `${fileApiBase(target)}/list`,
        { query: { path: path.trim() } },
      )
      return {
        ok: true,
        path: result.path,
        entries: Array.isArray(result.entries) ? result.entries : [],
        truncated: result.truncated === true,
      }
    } catch (e) {
      if (isApiError(e)) {
        const det = e.details && typeof e.details === 'object' ? (e.details as Record<string, unknown>) : undefined
        return {
          ok: false,
          error: e.code,
          ...(det ? { errorDetails: det } : {}),
          ...(e.message ? { errorMessage: e.message } : {}),
        }
      }
      return { ok: false, error: 'E_NETWORK' }
    }
  }, [resolveFileTarget, hub])

  const hidden = drawerMode ? !drawerOpen : panelState.hidden
  const tab = normalizeInspectorTab(panelState.tab, allowedTabs)
  const visible = enabled && (wide ? !panelState.hidden : (drawerMode && drawerOpen))
  const expanded = visible && panelState.expanded && wide

  // One stable object per data change so `memo(Inspector)` skips renders the parent causes for unrelated reasons.
  return useMemo(() => ({
    cacheKey: fileCacheKey,
    visible,
    wide,
    drawerMode,
    hidden,
    expanded,
    tab,
    selectedId,
    activeDiffPath,
    activeAcceptanceId,
    pendingUrl,
    pendingDir,
    fileReq,
    diffReq,
    subagentReq,
    acceptanceReq,
    infoReq,
    closedFileReq,
    terminalReq,
    files,
    activePath,
    presented,
    changes,
    subagents,
    supported,
    loading,
    error,
    openPanel,
    closePanel,
    togglePanel,
    setExpanded,
    toggleExpanded,
    setTab,
    selectSubagent,
    openSubagent,
    selectAcceptance,
    openAcceptance,
    openInfo,
    toggleInfo,
    openDiff,
    openTerminal,
    openUrl,
    openDirectory,
    openFile,
    prefetchFile,
    openPresented,
    reloadFile,
    downloadFile,
    setActiveFile,
    closeFile,
    listDirectory,
    resolveFileTarget,
    refresh,
  }), [
    fileCacheKey, visible, wide, drawerMode, hidden, expanded, tab, selectedId, activeDiffPath, activeAcceptanceId, pendingUrl, pendingDir, fileReq, diffReq, subagentReq, acceptanceReq, infoReq, closedFileReq, terminalReq, files, activePath, presented, changes, subagents, supported, loading, error, openPanel, closePanel, togglePanel, setExpanded, toggleExpanded, setTab, selectSubagent, openSubagent, selectAcceptance, openAcceptance, openInfo, toggleInfo, openDiff, openTerminal, openUrl, openDirectory, openFile, prefetchFile, openPresented, reloadFile, downloadFile, setActiveFile, closeFile, listDirectory, resolveFileTarget, refresh,
  ])
}
