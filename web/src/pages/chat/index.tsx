/**
 * 对话 (Chat) — the single question this screen answers:
 * 「我想让总管 / 某个 Agent（的某个会话）做点什么，或者问它点什么」
 *
 * Model: Agent → Sessions. Device CLIs (Claude Code, Codex, dsh) are natively multi-session (session id + working dir);
 * Chief keeps one permanent conversation. A session can be started by you, by Chief, or on the device itself (discovered).
 * Chief can message any session; those messages are labelled "Chief →" so you always know who said what.
 *
 * Visual rules (DESIGN.md §5.1 de-noise): no bubbles for agent text, no icon plates, no boxes for informational
 * attachments (steps / writes / receipts are single grey lines). The only card on this screen is an actionable proposal.
 */
import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { PhoneFilesDrawer, type PhoneFilesDrawerTab } from './PhoneFilesDrawer'
import { copyText } from '../../lib/clipboard'

const SESSION_DRAG_MIME = 'application/x-anywhereai-session-id'
import { ArrowLeft, Circle, CornerDownRight, Cpu, Download, FolderGit2, FolderPlus, Layers, LayoutGrid, Link2, List, ListFilter, Loader2, Menu, PanelLeftOpen, PanelRight, PinOff, Power, RefreshCw, RotateCcw, Send, Settings2, SlidersHorizontal, Square, Trash2, Undo2, UserRound, X } from 'lucide-react'
import { AlertCircle, Archive, Bot, CalendarDays, Check, ChevronDown, ChevronRight, Copy, FileText, Folder, FolderOpen, GitFork, Inbox, Laptop, Lock, MessageCircle, MoreHorizontal, Pin, Plus, Radio, Server, Settings, Terminal } from '../../ui/icons'
import './chat.css'
import type { PageProps } from '../../App'
import type { Agent, ChatMsg, Device, DeviceState, ProjectView, Session } from '../../data/types'
import type { SessionMeta, WorkingMode } from '../../lib/api/protocol'
import { NOW, localIso } from '../../data/mock'
import { useStore } from '../../lib/store'
import { useLang, useT } from '../../lib/i18n'
import { relTime, fullDate } from '../../lib/format'
import { parseHashRoute, previousRoute, useBreakpoint, type PageId } from '../../lib/router'
import { registerBackHandler, setPhoneDirectChatRoot } from '../../lib/native'
import { PageActiveProvider, useActivePage } from '../../lib/active'
import { WindowBarContent } from '../../shell/WindowBar'
import { setSidebarCollapsed, useShellInboxBadge, useSidebarCollapsed } from '../../shell/sidebarState'
import { CHAT_DOCK_W, CHAT_EXPANDED_MAX_W, CHAT_EXPANDED_MIN_W, CHAT_MORPH_START_W, computeDockMorphVars, mergedRailWidthFor, mergedTotalXFor, morphProgressForWidth, paneWidthForMergedTotalX, settleTargetWidth, stepSpring } from './chatDockMorph'
import { BotAvatar, BrandIcon, Button, ConfirmDialog, ContextMenu, Dot, EmptyState, IconButton, Overlay, Skeleton, brandOfAgent, cx, isImeEvent, isQuietCatAgent, platformIcon, type ContextMenuAnchor, type ContextMenuEntry } from '../../ui'
import { PaneErrorBoundary } from '../../ui/PaneErrorBoundary'
import { useTodoLaunch } from '../../lib/todoSessions'
import { EFFORTS, ENGINES, PLATFORM_ENGINE, type Effort } from '../../lib/agentAdapter'
import { chatToEvents, estimateTokens, foldEvents, markChiefKickoff, type UserAttachment } from '../../lib/agentEvents'
import { CHIEF_SESSION, onPrefill, takePrefills } from '../../features/chat/prefill'
import { useChatRuns, defaultPrefs } from '../../features/chat/useChatRuns'
import { Transcript } from '../../features/chat/Transcript'
import { OrcaBackgroundTasksStrip, OrcaDockedTaskList } from '../../features/orca-chat'
import { Composer } from '../../features/chat/Composer'
import { DraftSession, type DraftAgentSwitchCarry, type DraftStart } from '../../features/chat/DraftSession'
import { matchesProjectDefaultAgent } from '../../features/chat/agentConfig'
import type { PendingSend } from '../../features/chat/OptimisticSend'
import { WorkspaceControl } from '../../features/chat/WorkspaceControl'
import { deepLinkProjectIdOf, draftAgentOf, draftParamOf, draftProjectOf, projectIdOfParam, projectParamOf, resolveImplicitDraftAgent } from '../../features/chat/workspaces'
import { isUntitled, sessionTitle } from '../../features/chat/sessionTitle'
import { resolveSessionAgent } from '../../features/chat/sessionAgent'
import { computeLivePreviews, isNonNormalPrivacy, stripPreviewText } from '../../features/chat/sessionPreview'
import { computeLegacyInitialSeenAt, computeLiveUnreadMap, pendingServerReadWatermark, sessionUnreadAtMs } from '../../features/chat/sessionUnread'
import { permissionEngineOf, permissionLabel, permissionView } from '../../features/chat/permissionLabel'
import { BotCreate } from '../../features/chat/BotCreate'
import { BotSettingsModal, type BotSettingsTab } from '../../features/bots/BotSettingsModal'
import { botRegistryIdOf, switchBotExecutor, updateBotRegistry } from '../../lib/api/botExecutors'
import { AgentLoginModal } from '../../features/chat/AgentLoginModal'
import { ChiefModelSetupCard } from '../../features/chat/ChiefModelSetupCard'
import { bindChiefToLocalAgent, findReadyChiefLocalOptions, type ReadyChiefLocalOption } from '../settings/onboardingChief'
import { ChiefStarterPrompts, findReadyLocalWorkAgent } from '../../features/chat/ChiefStarterPrompts'
import { ImportSessionModal, type ImportSessionLaunchOpts } from '../../features/chat/ImportSession'
import { ProjectModal } from '../../features/chat/ProjectModal'
import { DeleteProjectDialog } from '../../features/chat/DeleteProjectDialog'
import { ProjectContextBar } from '../../features/chat/ProjectContextBar'
import { canDisconnectWorkAgent, collectProjectKeepers, computeFloatingMenuPosition, computeFoldedWorkAgentsModel, computeProjectSidebarModel, computeProjectsTabBadge, DESKTOP_KEEPER_PREVIEW_LIMIT, DESKTOP_PROJECT_VISIBLE_LIMIT, findProjectBotAgent, parseSidebarViewPref, readDesktopChatTab, resolveBotDisplayState, resolveDesktopTabForTarget, resolveDeviceGroupPresence, selectArchivedProjects, sliceProjectKeepers, sliceProjectSessions, writeDesktopChatTab, type DesktopChatTab, type ProjectKeeperEntry, type SidebarFilterMode, type SidebarGroupMode } from '../../features/chat/projectSidebar'
import { DevicesAgentsModal } from '../../features/devices/DevicesAgentsModal'
import { ServerModeDock, type ServerDockModeInfo } from '../../features/devices/ServerModeDock'
import { AcceptanceTab, selectSessionAcceptances } from '../../features/inspector/AcceptanceTab'
import { clampInspectorWidth, defaultInspectorWidthFor, measureInspectorContainerBounds, sanitizePersistedInspectorWidth } from '../../features/inspector/inspectorWidth'
import { decideAcceptance, errorCodeOf, useCompletedInbox, useExtractionInbox, type Acceptance } from '../../lib/api/extraction'
import { openDocQuickPreview } from '../../features/docs/docQuickPreview'
import {
  getSessionHandbackStatus,
  getSessionHumanLease,
  postSessionHumanLease,
  stopSessionHuman,
  type PendingHandbackSessionDto,
  type WaitingLeaseTaskDto,
} from '../../lib/api/sessionLease'
import {
  clearSubSessionInteraction,
  consumePendingOpenSessionDiff,
  deriveSessionOwnershipView,
  dismissSubSessionHandback,
  dismissUserSessionQuietHint,
  findPendingImplicitHandback,
  HUMAN_LEASE_DURATION_MS,
  HUMAN_LEASE_HEARTBEAT_INTERVAL_MS,
  isUserSessionQuietHintDismissed,
  MOBILE_BACKGROUND_DEGRADE_MS,
  recordSubSessionHumanTurn,
  shouldAcquireHumanLease,
  shouldDegradeLeaseAfterBackground,
  subscribeOpenSessionDiff,
  subscribeRecentSubSessions,
  toggleSubSessionKeepExclusive,
} from '../../features/chat/sessionLeaseModel'
import {
  HumanStopToast,
  ImplicitHandbackBanner,
  mobileOwnershipPillLabel,
  SessionLeaseQueuedBanner,
  SessionLeaseStatusPills,
  SessionOwnershipSheet,
  StandaloneSessionOwnershipBar,
  UserSessionQuietMicroHint,
} from '../../features/chat/SessionOwnershipControls'
import { usePrefs, type SidebarStyle } from '../settings/prefs'
import { QuickApiModal } from '../settings/QuickApiModal'
import { chatListSessions, cleanBotDutyText, collectProjectBotIds, findLatestAgentSession, isBot, isBuiltinWorkerBot, isDeviceExecutionAgent, isProjectBotAgent, selectWarmSessionIds } from '../../features/chat/botUi'
import { invalidateAgentCatalog, modelOf, useAgentCatalog } from '../../lib/api/catalog'
import { findMatchingSlashCommand, isCompactSlashCommand, pickNonEmptyList } from '../../features/chat/slashCommands'
import { executeSessionCommand, useAgentCommands, useSessionCommands } from '../../lib/api/commands'
import { projectsApi } from '../../lib/api/projects'
import { mcpWireAgentId, uiAgentId } from '../../lib/api/mappers'
import { isMcpEligibleBot } from '../../lib/api/mcp'
import { isQueuedItemCancellable, isQueuedItemEditable, QueueDock, ReadOnlyDock, TodoStrip } from '../../features/chat/docks'
import { PendingDecisions, type DecisionHandlers, type DecisionItem } from '../../features/chat/decisionCards'
import { orderPending } from '../../features/chat/decisionRules'
import { dockUi } from '../../features/chat/answerUi'
import { pendingCards } from '../../lib/api/answers'
import { extraChat, reply } from './data'
// live mode (opt-in, Settings > Server): real hub data through a thin adapter; every branch below is inert while no hub is configured
import { useDemoMode, useLiveMode, hubClient, useHub, hubKey, getHub, stableHubKey } from '../../lib/api'
import { ServerRequiredState } from '../../features/live/ServerRequiredState'
import { toWireAttachments } from '../../lib/api/attachments'
import { isApiError } from '../../lib/api/client'
import { clientStream } from '../../lib/api/clientStream'
import { useLiveAgents, useLiveDevices, useLiveProjects, useLiveSessions, useLiveSession, openLiveSession, fetchLiveSessionMeta, patchAgentPreferences, patchCachedSessionMeta, markLiveSessionRead, recheckAgentAuth, removeCachedBotAgent, removeCachedProject, removeCachedSession, type LiveSendOptions } from '../../features/live/useLive'
import { apiErrorText, deferredConfigToastText, useDeferredSessionPatch } from '../../features/chat/sessionConfigure'
import { setupValue, type ScanAgent, type SshRelayStatus } from '../../lib/setup'
import { useMonitor } from '../../lib/api/monitor'
import { ConnBadge } from '../../features/live/ConnBadge'
import { installLiveIngest } from '../../features/live/liveIngest'
import { prefetchSession, prefetchSessions, prehydrateCachedSessions, ensureSnapshot, resolveEffectiveModeId, storeDropSession, storeGet, storePatchMeta, storeSetMeta } from '../../features/live/sessionStore'
import { errText } from '../../features/live/errors'
import { Inspector } from '../../features/inspector/Inspector'
import { BotInfoTab } from '../../features/inspector/BotInfoTab'
import { SubagentsTab } from '../../features/inspector/SubagentsTab'
import { BotCircuitBreakerBanner } from '../../features/bots/BotCircuitBreakerBanner'
import { BotExecutorModal } from '../../features/bots/BotExecutorModal'
import { getBotRegistryDetail, isBotCircuitOpen, type BotRegistryRecordView } from '../../lib/api/botExecutors'
import { OrcaFilePreviewPane } from '../../features/inspector/FilesTab'
import { patchSessionInspectorUi, readSessionInspectorUi } from '../../features/inspector/fileSessionStore'
import { baseName, type FileOpenRequest } from '../../features/inspector/model'
import { browserAvailable } from '../../lib/browserNative'
import { PhoneConvBar, PhoneProjectDetail, PhonePush } from './PhoneChat'
import { PhoneDirectHeader, PhoneKeeperProfileSheet, PhoneKeeperRoster, PhoneWorkerPeekSheet } from './PhoneKeepers'
import { buildPhoneKeepersModel, findActivePhoneKeeper, type PhoneKeeperItem } from '../../features/chat/phoneKeepers'
import { setPhoneDirectPushed } from '../../shell/phone'
import { openFileKey, useInspector } from '../../features/inspector/useInspector'
import { useDocActiveViewing, useReportViewedTarget } from '../../features/notifications/reminderReadStore'
import { deleteChatScrollPosition, deleteChatScrollPositions, makeChatScrollMemoryKey, parseChatScrollTarget, stripChatScrollTargetParams, type ChatScrollTarget } from '../../features/orca-chat/chatScrollMemory'

type SavedChatState = { created: Session[]; archived: string[]; activity: Record<string, string> }
const CHAT_STATE_KEY = 'anywhereai.chat.sessions.v1'
function readSavedChatState(): Partial<SavedChatState> {
  try {
    const value = JSON.parse(localStorage.getItem(CHAT_STATE_KEY) || '{}') as Partial<SavedChatState>
    return value && typeof value === 'object' ? value : {}
  } catch { return {} }
}

const NO_CHAT: ChatMsg[] = []
const NO_AGENTS: Agent[] = []
const NO_SESSIONS: Session[] = []
const EMPTY_STRINGS: ReadonlySet<string> = new Set()

function dropBotScrollMemory(
  curHub: ReturnType<typeof getHub>,
  bot: Pick<Agent, 'id' | 'primarySessionId'>,
  wireId: string,
  sessions: readonly Session[],
  selected?: Session,
): void {
  if (!curHub) return
  const sids = new Set<string>()
  if (bot.primarySessionId) sids.add(bot.primarySessionId)
  for (const s of sessions) {
    if (s.agentId === bot.id || s.botId === wireId) sids.add(s.id)
  }
  if (selected && (selected.agentId === bot.id || selected.botId === wireId)) sids.add(selected.id)
  deleteChatScrollPositions(stableHubKey(curHub), sids)
}

export default function Page(props: PageProps) {
  const live = useLiveMode()
  const demo = useDemoMode()
  if (!live && !demo) {
    return <ServerRequiredState icon={MessageCircle} titleKey="offline.chat.title" bodyKey="offline.chat.body" go={props.go} />
  }
  return <ChatPageInner {...props} />
}

function ChatPageInner({ param, query, go }: PageProps) {
  const routeScrollTarget = useMemo(() => parseChatScrollTarget(query), [query])
  const { agents: demoAgents, sessions: demoSessions, chat: demoChat, devices, lang, online, stopSession, toast, markResult: storeMarkResult, updateDemoAgent } = useStore()
  const t = useT()
  const activePage = useActivePage()
  const activePageRef = useRef(activePage); activePageRef.current = activePage
  const handleConsumeScrollTarget = useCallback((token: string) => {
    if (!activePageRef.current || typeof window === 'undefined') return
    queueMicrotask(() => {
      if (!activePageRef.current) return
      const live = parseHashRoute(window.location.hash)
      if (live.page !== 'chat' || !live.query) return
      const cur = parseChatScrollTarget(live.query)
      if (!cur || cur.token !== token) return
      const remaining = stripChatScrollTargetParams(live.query)
      go('chat', live.param, { replace: true, ...(remaining ? { query: remaining } : {}) })
    })
  }, [go])
  const liveOn = useLiveMode()
  const hub = useHub()
  const liveDevices = useLiveDevices(), liveAgents = useLiveAgents(), liveSessions = useLiveSessions(), liveProjects = useLiveProjects({ status: 'all', includeStats: true })
  const [demoArchivedProjIds, setDemoArchivedProjIds] = useState<string[]>([])
  const [demoDeletedProjIds, setDemoDeletedProjIds] = useState<string[]>([])
  const [demoDeletedIds, setDemoDeletedIds] = useState<string[]>([])
  const activeDevices = useMemo(
    () => (liveOn && liveDevices.data.length > 0 ? liveDevices.data : devices),
    [liveOn, liveDevices.data, devices],
  )
  const demoProjects = useMemo<ProjectView[]>(() => {
    if (liveOn) return []
    const zh = lang === 'zh'
    const macDev = devices.find((d) => d.id === 'dv_mac')
    const macName = macDev?.name ?? (zh ? '我的 MacBook Pro' : 'My MacBook Pro')
    const archSet = new Set(demoArchivedProjIds)
    const delSet = new Set(demoDeletedProjIds)
    const baseList: ProjectView[] = [
      {
        id: 'prj_demo_paper',
        name: zh ? '论文项目A' : 'Paper-A',
        slug: 'paper-a',
        description: zh ? '审稿回复与交叉实验' : 'Rebuttal & cross experiments',
        status: 'active',
        deviceId: 'dv_mac',
        deviceName: macName,
        deviceOnline: macDev?.state !== 'offline',
        rootPath: '~/code/experiments',
        docPath: 'projects/paper-a',
        botAgentId: 'ag_research',
        botDeviceId: null,
        botSessionId: 'se_rs1',
        defaultAgentId: 'ag_cc',
        defaultPermission: 'write',
        defaultModel: null,
        defaultEffort: null,
        routingHint: '',
        autonomyMode: 'auto_low_risk',
        statusSummary: zh ? '汇总审稿意见并跟进小规模交叉实验' : 'Tracking rebuttal summary and small cross experiment',
        statusMeta: {},
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_002_000,
        archivedAt: null,
        hasBot: true,
      },
      {
        id: 'prj_demo_eval',
        name: zh ? '评测基础设施' : 'Eval infra',
        slug: 'eval-infra',
        description: zh ? '评测脚本与环境' : 'Eval scripts & environment',
        status: 'active',
        deviceId: 'dv_mac',
        deviceName: macName,
        deviceOnline: macDev?.state !== 'offline',
        rootPath: '~/code/eval-infra',
        docPath: 'projects/eval-infra',
        botAgentId: null,
        botDeviceId: null,
        botSessionId: null,
        defaultAgentId: 'ag_cc',
        defaultPermission: 'write',
        defaultModel: null,
        defaultEffort: null,
        routingHint: '',
        autonomyMode: 'auto_low_risk',
        statusSummary: '',
        statusMeta: {},
        createdAt: 1_700_000_000_000,
        updatedAt: 1_700_000_001_000,
        archivedAt: null,
        hasBot: false,
      },
    ]
    return baseList
      .filter((p) => !delSet.has(p.id))
      .map((p) => (archSet.has(p.id) ? { ...p, status: 'archived' as const, archivedAt: Date.now() } : p))
  }, [liveOn, lang, devices, demoArchivedProjIds, demoDeletedProjIds])
  const allProjects = liveOn ? liveProjects.data : demoProjects
  const projects = useMemo(() => allProjects.filter((p) => p.status !== 'archived'), [allProjects])
  const archivedProjects = useMemo(() => selectArchivedProjects(allProjects), [allProjects])
  const projectBotIds = useMemo(() => collectProjectBotIds(projects), [projects])
  // Built-in background worker bots (`监控员` / `报告员`) never appear in the main chat sidebar.
  const monitorAgentId = useMonitor().data?.agentId ?? null
  const hiddenWorkerIds = useMemo<ReadonlySet<string>>(
    () => (liveOn ? new Set(liveAgents.data.filter((a) => isBuiltinWorkerBot(a, monitorAgentId)).map((a) => a.id)) : EMPTY_STRINGS),
    [liveOn, liveAgents.data, monitorAgentId],
  )
  // Keep server Bots registered in the Bot Registry, bound to a project, or owning an active (non-archived) session
  // (including sessions rebound to a local CLI executor via `session.botId` / `agent.primarySessionId`).
  const liveVisibleAgents = useMemo(
    () => (liveOn
      ? liveAgents.data.filter(
          (a) =>
            !hiddenWorkerIds.has(a.id)
            && a.botStatus !== 'deleted'
            && (a.kind !== 'server-bot'
              || Boolean(a.botId)
              || projectBotIds.has(a.id)
              || projectBotIds.has(mcpWireAgentId(a))
              || liveSessions.data.some((s) => s.state !== 'archived' && (s.agentId === a.id || (a.primarySessionId && s.id === a.primarySessionId)))),
        )
      : NO_AGENTS),
    [liveOn, liveAgents.data, hiddenWorkerIds, projectBotIds, liveSessions.data],
  )
  const agents = liveOn ? liveVisibleAgents : demoAgents
  const [demoSessionProjects, setDemoSessionProjects] = useState<Record<string, string | null>>({})
  // Split demo vs live memos so unstable empty `liveSessions.data` arrays in demo mode never re-create session objects.
  const demoBaseSessions = useMemo(
    () => (liveOn
      ? NO_SESSIONS
      : demoSessions.map((s) => {
          if (Object.prototype.hasOwnProperty.call(demoSessionProjects, s.id)) {
            const ov = demoSessionProjects[s.id]
            return { ...s, projectId: ov ?? undefined }
          }
          if (s.id === 'se_cc1' || s.id === 'se_cc3' || s.id === 'se_rs1') return { ...s, projectId: 'prj_demo_paper' }
          if (s.id === 'se_cc2') return { ...s, projectId: 'prj_demo_eval' }
          return s
        })),
    [liveOn, demoSessions, demoSessionProjects],
  )
  const liveBaseSessions = useMemo(
    () => (liveOn
      ? liveSessions.data.filter((s) => !hiddenWorkerIds.has(s.agentId) && s.agentId !== monitorAgentId && s.agentId !== 'ag_reporter')
      : NO_SESSIONS),
    [liveOn, liveSessions.data, hiddenWorkerIds, monitorAgentId],
  )
  const baseSessions = liveOn ? liveBaseSessions : demoBaseSessions
  const chat = liveOn ? NO_CHAT : demoChat
  const tl = useTodoLaunch()
  const patchSession = useDeferredSessionPatch()
  // One mux per tab keeps every cached session current; switching sessions never reconnects.
  useEffect(() => { if (liveOn) installLiveIngest() }, [liveOn])
  // Startup presence: the desktop node may finish its hello a moment after the page paints. Poll the shell's
  // device health and refresh agents as soon as it is online, so the local computer never looks "offline" for
  // a whole 12 s poll interval.
  useEffect(() => {
    if (!liveOn) return
    const bridge = (window as unknown as { aaDevice?: { health?: () => Promise<{ ok: boolean; value?: { node?: string } }> } }).aaDevice
    if (bridge?.health === undefined) return
    let stopped = false
    let tries = 0
    const tick = async () => {
      if (stopped) return
      const r = await bridge.health?.().catch(() => null)
      if (r?.ok && r.value?.node === 'online') { await Promise.all([liveAgents.refresh(), liveDevices.refresh()]).catch(() => undefined); return }
      if (++tries < 16) window.setTimeout(() => { void tick() }, 1500)
    }
    void tick()
    return () => { stopped = true }
  }, [liveOn]) // eslint-disable-line react-hooks/exhaustive-deps

  const bp = useBreakpoint()
  const desktop = bp === 'desktop'
  const chatSideCollapsed = useSidebarCollapsed('chat')
  const shellInboxBadge = useShellInboxBadge()
  const [serverDockMode, setServerDockMode] = useState<ServerDockModeInfo>({ kind: 'local', hostLabel: '' })
  const handleServerDockModeChange = useCallback((info: ServerDockModeInfo) => {
    setServerDockMode((prev) => (prev.kind === info.kind && prev.hostLabel === info.hostLabel ? prev : info))
  }, [])
  const phone = bp === 'phone'
  const { mobileLayoutStyle } = usePrefs()
  const phoneDirect = phone && mobileLayoutStyle === 'direct'
  // Only the list waits for its first fetch; an open session paints from the local cache (never a timer-based skeleton).
  const loading = liveOn && liveSessions.loading
  const [saved] = useState(readSavedChatState)
  const [created, setCreated] = useState<Session[]>(() => saved.created ?? [])
  /** A session the draft page just created but the list has not refreshed yet (prevents a blank/no-selection flash). */
  const [createdPending, setCreatedPending] = useState<Session | null>(null)
  /** Sessions opened via POST /sessions or hydrated via GET /sessions/:id (prevents >100-session truncation from stranding Bots/Keepers/deep-links). */
  const [hydratedSessions, setHydratedSessions] = useState<Record<string, Session>>({})
  const [hydratingParam, setHydratingParam] = useState<string | null>(null)
  /** Draft hand-over: the first message was painted optimistically before the real session existed. */
  const [draftPendingSend, setDraftPendingSend] = useState<{ sid: string; text: string; attachments?: UserAttachment[]; at: number; inputId?: string } | null>(null)
  /** The first message of a draft whose session could not be opened: restored into the draft composer. */
  const [draftRetry, setDraftRetry] = useState<{
    agentId: string
    projectId?: string
    text: string
    attachments?: UserAttachment[]
    sessionId: string
    cwd?: string
    permissionMode?: 'read' | 'write' | 'full'
    model?: string
    effort?: string
    planMode?: boolean
    modeId?: string
  } | null>(null)
  /** A first message whose session opened but whose delivery failed: clear the optimistic send before returning it to the composer. */
  const [draftAbort, setDraftAbort] = useState<{ sid: string; at: number } | null>(null)
  /** Demo mode: send the first message from a draft once the newly created local session is in `allSessions`. */
  const [demoPendingSend, setDemoPendingSend] = useState<{ sid: string; text: string; attachments?: UserAttachment[] } | null>(null)
  const [archived, setArchived] = useState<string[]>(() => saved.archived ?? [])
  const [demoUnarchived, setDemoUnarchived] = useState<string[]>([])
  // Pinned conversations: a UI preference (no hub field); DSH-style, pinned rows sort first.
  const [pinnedIds, setPinnedIds] = useState<string[]>(() => { try { const v = JSON.parse(localStorage.getItem('aa.pinned.v1') || '[]'); return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [] } catch { return [] } })
  const pinned = useMemo(() => new Set(pinnedIds), [pinnedIds])
  // Live unread: a session produced a new user-facing reply since we last looked at it (synced via hub `lastReadAt` / `lastUnreadAt`, with server-timestamp localStorage fallback).
  const [seenAt, setSeenAt] = useState<Record<string, number>>(() => { try { const v = JSON.parse(localStorage.getItem('aa.session-seen.v2') || '{}'); return v && typeof v === 'object' ? v : {} } catch { return {} } })
  const syncedReadRef = useRef<Record<string, number>>({})
  const activelyViewing = useDocActiveViewing(activePage, phone)
  const markSeen = useCallback((id: string, atMs?: number) => {
    const stamp = typeof atMs === 'number' && Number.isFinite(atMs) && atMs > 0 ? Math.trunc(atMs) : 0
    if (stamp <= 0) return
    setSeenAt((current) => {
      if ((current[id] ?? 0) >= stamp) return current
      const next = { ...current, [id]: stamp }
      try { localStorage.setItem('aa.session-seen.v2', JSON.stringify(next)) } catch { /* storage blocked: the dot reappears next launch */ }
      return next
    })
  }, [])
  const [activity, setActivity] = useState<Record<string, string>>(() => saved.activity ?? {})
  const [showNavigation, setShowNavigation] = useState(false)
  const handleSetChatCollapsed = useCallback((next: boolean) => {
    setSidebarCollapsed('chat', next)
  }, [])
  const [chatContainerEl, setChatContainerEl] = useState<HTMLDivElement | null>(null)
  const panes = usePaneWidths({ desktop, collapsed: chatSideCollapsed, onSetCollapsed: handleSetChatCollapsed, containerEl: chatContainerEl })
  const [creating, setCreating] = useState(false)
  const [openError, setOpenError] = useState<string | null>(null)
  const [unattachedAgent, setUnattachedAgent] = useState<Agent | null>(null)
  useEffect(() => { setOpenError(null) }, [param])
  const [botOpen, setBotOpen] = useState(false)
  const [importOpen, setImportOpen] = useState(false)
  const [importLaunch, setImportLaunch] = useState<ImportSessionLaunchOpts>({})
  const openImportModal = (opts: ImportSessionLaunchOpts = {}) => {
    setImportLaunch(opts)
    setImportOpen(true)
  }
  const [projectModal, setProjectModal] = useState<{ open: boolean; mode: 'create' | 'edit'; project?: ProjectView; initialEnableBot?: boolean }>({ open: false, mode: 'create' })
  const [archiveProjTarget, setArchiveProjTarget] = useState<ProjectView | null>(null)
  const [deleteProjTarget, setDeleteProjTarget] = useState<ProjectView | null>(null)
  const [deletingProj, setDeletingProj] = useState(false)
  const [deleteSessionTarget, setDeleteSessionTarget] = useState<Session | null>(null)
  const [disableKeeperTarget, setDisableKeeperTarget] = useState<ProjectView | null>(null)
  const [deleteBotTarget, setDeleteBotTarget] = useState<Agent | null>(null)
  const [disconnectWorkAgentTarget, setDisconnectWorkAgentTarget] = useState<Agent | null>(null)
  const [localDeviceId, setLocalDeviceId] = useState<string | null>(null)
  const [sshRelays, setSshRelays] = useState<SshRelayStatus[]>([])
  useEffect(() => {
    let alive = true
    if (typeof window !== 'undefined' && window.aaSetup?.status) {
      void window.aaSetup.status().then((r) => {
        if (alive && r.ok && r.value.deviceId) setLocalDeviceId(r.value.deviceId)
      }).catch(() => undefined)
    }
    if (typeof window !== 'undefined' && window.aaRemote?.list) {
      void setupValue(window.aaRemote.list()).then((list) => {
        if (alive) setSshRelays(list)
      }).catch(() => undefined)
    }
    return () => { alive = false }
  }, [liveOn])
  const relayDeviceIds = useMemo(() => new Set(sshRelays.map((r) => r.deviceId).filter(Boolean) as string[]), [sshRelays])
  const [botSettingsTarget, setBotSettingsTarget] = useState<{ agent: Agent; initialTab: BotSettingsTab; project?: { id: string; name: string } | null } | null>(null)
  const [phoneCtxMenu, setPhoneCtxMenu] = useState<{ title: string; subtitle?: string; testId: string; items: ContextMenuEntry[] } | null>(null)
  const [phoneRenameSession, setPhoneRenameSession] = useState<{ id: string; title: string } | null>(null)
  const [botInfoOpenReq, setBotInfoOpenReq] = useState<{ targetId: string; seq: number } | null>(null)
  const [pendingLiveArchives, setPendingLiveArchives] = useState<string[]>([])
  const pendingArchiveTimersRef = useRef<Map<string, number>>(new Map())
  const [leftTab, setLeftTabState] = useState<DesktopChatTab>(() => readDesktopChatTab())
  const setLeftTab = useCallback((next: DesktopChatTab) => {
    setLeftTabState(next)
    writeDesktopChatTab(next)
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('anywhereai:chat-tab', { detail: next }))
    }
  }, [])
  useEffect(() => {
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('anywhereai:chat-tab', { detail: leftTab }))
    }
  }, [leftTab])
  const [revealProject, setRevealProject] = useState<{ id: string; seq: number } | null>(null)
  const [draftSwitchCarry, setDraftSwitchCarry] = useState<(DraftAgentSwitchCarry & { sourceParam?: string; targetAgentId: string; targetProjectId?: string }) | null>(null)
  const [draftTargetProject, setDraftTargetProject] = useState<{ key: string; projectId: string | null } | null>(null)
  const [devicesModal, setDevicesModal] = useState<{ open: boolean; tab: 'list' | 'add' }>({ open: false, tab: 'list' })
  const openDevicesModal = useCallback((tab: 'list' | 'add' = 'list') => {
    setDevicesModal({ open: true, tab })
  }, [])
  const [loginTargetAgent, setLoginTargetAgent] = useState<Agent | null>(null)
  const [chiefApiOpen, setChiefApiOpen] = useState(false)
  const [scannedLocalAgents, setScannedLocalAgents] = useState<ScanAgent[]>([])
  const [localDesktopDeviceId, setLocalDesktopDeviceId] = useState<string | null>(null)
  const [activatingChiefKey, setActivatingChiefKey] = useState<string | null>(null)
  const canOpenChiefQuickApi = typeof window !== 'undefined' && Boolean(window.aaSetup)
  const handleConfigureChiefModel = useCallback(() => {
    if (canOpenChiefQuickApi) {
      setChiefApiOpen(true)
    } else {
      go('settings', 'agents')
    }
  }, [canOpenChiefQuickApi, go])

  const hasStandbyChief = useMemo(
    () => (liveOn ? liveAgents.data : demoAgents).some((a) => a.kind === 'super' && a.awaitingModel === true),
    [liveOn, liveAgents.data, demoAgents],
  )
  useEffect(() => {
    const bridge = typeof window !== 'undefined' ? window.aaSetup : undefined
    if (!hasStandbyChief || !bridge) return
    let live = true
    void setupValue(bridge.status())
      .then((st) => {
        if (!live) return
        if (st.deviceId) setLocalDesktopDeviceId(st.deviceId)
        if (Array.isArray(st.agents) && st.agents.length > 0) setScannedLocalAgents(st.agents)
      })
      .catch(() => undefined)
    void setupValue(bridge.scanAgents())
      .then((list) => { if (live) setScannedLocalAgents(list) })
      .catch(() => undefined)
    return () => { live = false }
  }, [hasStandbyChief])

  const readyChiefLocalAgents = useMemo(() => {
    if (!hasStandbyChief || !liveOn) return []
    const localDev = localDesktopDeviceId ? activeDevices.find((d) => d.id === localDesktopDeviceId) : undefined
    return findReadyChiefLocalOptions({
      agents: liveAgents.data,
      devices: activeDevices,
      rawDevices: liveDevices.raw,
      scannedLocalAgents: canOpenChiefQuickApi ? scannedLocalAgents : undefined,
      localDeviceId: localDesktopDeviceId,
      localDeviceName: localDev?.name,
    })
  }, [hasStandbyChief, liveOn, liveAgents.data, activeDevices, liveDevices.raw, canOpenChiefQuickApi, scannedLocalAgents, localDesktopDeviceId])

  const handleUseLocalChief = useCallback(async (opt: ReadyChiefLocalOption) => {
    if (activatingChiefKey || !liveOn) return
    setActivatingChiefKey(opt.key)
    try {
      const bridge = typeof window !== 'undefined' ? window.aaSetup : undefined
      if (opt.needsEnable) {
        if (!bridge || !hub) throw new Error('E_DESKTOP_REQUIRED')
        const existingSelected = scannedLocalAgents.filter((a) => a.selected).map((a) => a.id)
        await bindChiefToLocalAgent({
          hub,
          bridge,
          targetAgentId: opt.agentId,
          executorKind: opt.executorKind,
          selectedAgentIds: existingSelected,
          deviceId: opt.deviceId ?? localDesktopDeviceId,
          reason: 'chat_standby_local_chief',
        })
      } else {
        await switchBotExecutor('chief', {
          executionMode: opt.executionMode,
          executorKind: opt.executorKind,
          targetDeviceId: opt.deviceId,
          targetAgentId: opt.agentId,
          gracefulHandoff: false,
          notifyNewExecutor: false,
          reason: 'chat_standby_local_chief',
        })
      }
      toast(t('chat.chief.localActivatedToast', { name: opt.name }), { tone: 'ok' })
      await Promise.all([liveAgents.refresh(), liveSessions.refresh(), liveDevices.refresh()])
    } catch (e) {
      toast(apiErrorText(t, e), { tone: 'danger' })
    } finally {
      setActivatingChiefKey(null)
    }
  }, [activatingChiefKey, liveOn, hub, scannedLocalAgents, localDesktopDeviceId, toast, t, liveAgents, liveSessions, liveDevices])
  const [convStatus, setConvStatus] = useState<{ sid: string; state: 'running' | 'waiting_user' | 'idle'; workingMode?: WorkingMode } | null>(null)
  const [phoneFiles, setPhoneFiles] = useState<{ sid: string; count: number } | null>(null)
  const [phoneFilesOpenReq, setPhoneFilesOpenReq] = useState<{ sid: string; seq: number }>({ sid: '', seq: 0 })
  const [phoneOwnership, setPhoneOwnership] = useState<{ sid: string; label: string; urgent: boolean } | null>(null)
  const [phoneOwnershipOpenReq, setPhoneOwnershipOpenReq] = useState<{ sid: string; seq: number }>({ sid: '', seq: 0 })
  const [phoneOptsOpenReq, setPhoneOptsOpenReq] = useState<{ sid: string; seq: number }>({ sid: '', seq: 0 })
  const [phoneRosterQuery, setPhoneRosterQuery] = useState('')
  const [phoneProfileOpen, setPhoneProfileOpen] = useState(false)
  const [phoneWorkersOpen, setPhoneWorkersOpen] = useState(false)
  const handlePhoneFilesChange = useCallback((sid: string, count: number) => {
    setPhoneFiles((cur) => (cur?.sid === sid && cur.count === count ? cur : { sid, count }))
  }, [])
  const handlePhoneOwnershipChange = useCallback((sid: string, pill: { label: string; urgent: boolean } | null) => {
    setPhoneOwnership((cur) => {
      if (!pill) return cur?.sid === sid ? null : cur
      if (cur?.sid === sid && cur.label === pill.label && cur.urgent === pill.urgent) return cur
      return { sid, label: pill.label, urgent: pill.urgent }
    })
  }, [])
  const archiving = useRef(false)
  const forkingRef = useRef(false)
  const paramRef = useRef(param)
  paramRef.current = param
  useEffect(() => {
    if (!draftRetry) return
    const retryDraftParam = draftParamOf(draftRetry.agentId, draftRetry.projectId)
    if (param !== retryDraftParam && param !== draftRetry.sessionId) {
      setDraftRetry(null)
    }
  }, [param, draftRetry])
  useEffect(() => {
    if (!draftSwitchCarry) return
    const carryParam = draftParamOf(draftSwitchCarry.targetAgentId, draftSwitchCarry.targetProjectId)
    if (param !== carryParam && param !== draftSwitchCarry.sourceParam) {
      setDraftSwitchCarry(null)
    }
  }, [param, draftSwitchCarry])

  const syncExternalSession = useCallback(async (sid: string) => {
    if (!liveOn) return
    try {
      const res = await hubClient.post<{ importedEvents: number }>(`/api/v1/sessions/${encodeURIComponent(sid)}/sync-external`, {})
      await Promise.all([liveSessions.refresh(), liveProjects.refresh()])
      if (hub) await ensureSnapshot(hubKey(hub), sid).catch(() => undefined)
      toast(
        res.importedEvents > 0
          ? t('chat.syncExternal.done', { n: res.importedEvents })
          : t('chat.syncExternal.upToDate'),
        { tone: 'ok' },
      )
    } catch (e) {
      toast(apiErrorText(t, e), { tone: 'danger' })
    }
  }, [liveOn, liveSessions, liveProjects, hub, toast, t])

  useEffect(() => {
    try { localStorage.setItem(CHAT_STATE_KEY, JSON.stringify({ created, archived, activity })) } catch { /* Keep the current tab usable when storage is unavailable. */ }
  }, [created, archived, activity])

  const allSessions = useMemo(() => {
    if (!liveOn) return [...baseSessions, ...created]
    const seen = new Set(baseSessions.map((s) => s.id))
    const extras: Session[] = []
    if (createdPending && !seen.has(createdPending.id)) {
      seen.add(createdPending.id)
      extras.push(createdPending)
    }
    for (const hs of Object.values(hydratedSessions)) {
      if (!seen.has(hs.id)) {
        seen.add(hs.id)
        extras.push(hs)
      }
    }
    return extras.length > 0 ? [...baseSessions, ...extras] : baseSessions
  }, [baseSessions, created, createdPending, hydratedSessions, liveOn])
  // The hub list has caught up: drop the optimistic copy so the row is not duplicated.
  useEffect(() => {
    if (createdPending && baseSessions.some((s) => s.id === createdPending.id)) setCreatedPending(null)
  }, [baseSessions, createdPending])
  // Clear hydrated sessions when switching hubs
  const hubKeyId = liveOn && hub ? hubKey(hub) : 'demo'
  useEffect(() => { setHydratedSessions({}) }, [hubKeyId])
  useEffect(() => {
    if (!draftPendingSend) return
    const id = window.setTimeout(() => setDraftPendingSend((cur) => (cur === draftPendingSend ? null : cur)), 5_000)
    return () => window.clearTimeout(id)
  }, [draftPendingSend])
  const ordered = useMemo(() => [...agents].sort((a, b) => (a.kind === 'super' ? -1 : b.kind === 'super' ? 1 : 0)), [agents])
  const sidebarAgents = useMemo(() => ordered.filter((a) => !isProjectBotAgent(a, projectBotIds)), [ordered, projectBotIds])

  const base = useCallback((s: Session): ChatMsg[] => {
    const all = [...chat, ...(!liveOn && s.id === 'se_chief' ? extraChat(lang) : [])].filter((m) => (m.sessionId ?? 'se_chief') === s.id)
    return all.sort((x, y) => (x.at < y.at ? -1 : 1))
  }, [chat, lang, liveOn])

  const touch = useCallback((sid: string) => setActivity((cur) => {
    const prev = Math.max(NOW.getTime(), ...Object.values(cur).map((v) => new Date(v).getTime()).filter(Number.isFinite))
    return { ...cur, [sid]: localIso(new Date(prev + 1000)) }
  }), [])
  const hasRunRef = useRef<(sid: string) => boolean>(() => false)
  const runs = useChatRuns({
    lang, activeId: param,
    target: (sid) => { const s = allSessions.find((x) => x.id === sid); const a = agents.find((x) => x.id === s?.agentId); if (!s || !a) return undefined
      return { kind: a.kind === 'cli' || a.kind === 'device-bot' ? 'cli' : 'plain', name: a.name, plainReply: () => reply(lang, a.kind, a.name), writes: !!s.writes, agentId: a.id } },
    busyElsewhere: (sid) => { const s = allSessions.find((x) => x.id === sid); return !!s && s.state === 'running' && s.agentId !== 'ag_chief' && !hasRunRef.current(sid) },
    onTouch: touch,
    baseEvents: (sid) => { const s = allSessions.find((x) => x.id === sid); return s ? chatToEvents(base(s)) : [] },
  })
  hasRunRef.current = runs.hasRun

  // Effective session state: a live local run overrides the seeded demo state.
  const runState = useMemo(() => {
    const m: Record<string, 'running' | 'waiting_user'> = {}
    for (const [sid, evs] of Object.entries(runs.data.events)) { const st = foldEvents(evs).state; if (st !== 'idle') m[sid] = st }
    return m
  }, [runs.data.events])
  const pendingLiveArchiveSet = useMemo(() => new Set(pendingLiveArchives), [pendingLiveArchives])
  const demoDeletedSet = useMemo(() => new Set(demoDeletedIds), [demoDeletedIds])
  const sessions = useMemo(
    () => (liveOn
      ? (pendingLiveArchiveSet.size > 0
        ? allSessions.map((s) => (pendingLiveArchiveSet.has(s.id) ? { ...s, state: 'archived' as const } : s))
        : allSessions)
      : allSessions
          .filter((s) => !demoDeletedSet.has(s.id))
          .map((s) => ({
            ...s,
            lastAt: activity[s.id] ?? s.lastAt,
            ...(runState[s.id] ? { state: runState[s.id] } : runs.data.events[s.id] && s.state === 'running' ? { state: 'idle' as const } : {}),
            ...(archived.includes(s.id)
              ? { state: 'archived' as const }
              : demoUnarchived.includes(s.id) && s.state === 'archived'
                ? { state: 'idle' as const }
                : {}),
          }))),
    [allSessions, archived, demoUnarchived, demoDeletedSet, activity, runState, runs.data.events, liveOn, pendingLiveArchiveSet],
  )
  const superAgent = useMemo(() => ordered.find((a) => a.kind === 'super'), [ordered])
  const chiefSession = useMemo(
    () => (superAgent ? findLatestAgentSession(superAgent, sessions) : undefined),
    [superAgent, sessions],
  )
  // text queued by other pages (Home → Ask Chief, Settings → Home → Ask the agent): becomes the composer draft of that session
  const pendingChiefPrefillRef = useRef<string | null>(null)
  const { setDraft } = runs
  useEffect(() => {
    const apply = () => {
      for (const [sid, text] of takePrefills()) {
        if (liveOn && (sid === CHIEF_SESSION || (superAgent && sid === superAgent.id))) {
          if (chiefSession) {
            pendingChiefPrefillRef.current = null
            setDraft(chiefSession.id, { text, attachments: [] })
          } else {
            pendingChiefPrefillRef.current = text
          }
        } else {
          setDraft(sid, { text, attachments: [] })
        }
      }
    }
    apply(); return onPrefill(apply)
  }, [liveOn, setDraft, superAgent, chiefSession])
  useEffect(() => {
    if (liveOn && chiefSession && pendingChiefPrefillRef.current !== null) {
      const text = pendingChiefPrefillRef.current
      pendingChiefPrefillRef.current = null
      setDraft(chiefSession.id, { text, attachments: [] })
    }
  }, [liveOn, chiefSession, setDraft])
  /** First visit against a legacy hub without `lastUnreadAt`: seed existing rows from their own server `lastAt` (never client `Date.now()`). */
  const seenInitialized = useRef(false)
  useEffect(() => {
    if (seenInitialized.current || liveOn === false || sessions.length === 0) return
    seenInitialized.current = true
    try {
      const initialized = localStorage.getItem('aa.session-seen.init.v2') === '1'
      if (!initialized) {
        const seeded = computeLegacyInitialSeenAt(sessions)
        if (Object.keys(seeded).length > 0) {
          setSeenAt((current) => {
            const merged = { ...seeded, ...current }
            try { localStorage.setItem('aa.session-seen.v2', JSON.stringify(merged)) } catch { /* storage blocked */ }
            return merged
          })
        }
        localStorage.setItem('aa.session-seen.init.v2', '1')
      }
    } catch { /* storage blocked: the feature still works for this session */ }
  }, [liveOn, sessions])
  // Warm the sessions the user is most likely to open next:
  //  1. Pre-hydrate local IndexedDB cache for the top 15 recent sessions (0 bytes network -> instant 0ms paint on tap).
  //  2. Bounded-concurrency (`concurrency: 2`), TTL/in-flight deduplicated snapshot prefetch for Anywhere + top recent sessions.
  const hydrateIds = useMemo(
    () => selectWarmSessionIds({ sessions, chiefSessionId: chiefSession?.id, excludeId: createdPending?.id, limit: 15 }).join(','),
    [sessions, chiefSession?.id, createdPending?.id],
  )
  const warmIds = useMemo(
    () => selectWarmSessionIds({ sessions, chiefSessionId: chiefSession?.id, excludeId: createdPending?.id, limit: 6 }).join(','),
    [sessions, chiefSession?.id, createdPending?.id],
  )
  useEffect(() => {
    if (!liveOn || !hub) return
    const hk = hubKey(hub)
    if (hydrateIds) prehydrateCachedSessions(hk, hydrateIds.split(','))
    if (warmIds) prefetchSessions(hk, warmIds.split(','), { concurrency: 2 })
  }, [liveOn, hub, hydrateIds, warmIds])

  // Keep bound todos in step with what the session does (only for sessions this page drives).
  const lastState = useRef<Record<string, string>>({})
  const { syncSession } = tl
  useEffect(() => {
    for (const s of sessions) {
      if (!runs.data.events[s.id]) continue
      if (lastState.current[s.id] !== undefined && lastState.current[s.id] !== s.state) syncSession(s.id, s.state)
      lastState.current[s.id] = s.state
    }
  }, [sessions, runs.data.events, syncSession])

  // route param: a session id, a project deep-link (`project:<id>` / `prj~<id>`), or an agent id (→ its most recent session)
  const deepLinkProjId = deepLinkProjectIdOf(param)
  const deepLinkProject = useMemo(
    () => (deepLinkProjId ? projects.find((p) => p.id === deepLinkProjId && p.status !== 'archived') : undefined),
    [deepLinkProjId, projects],
  )
  // On mobile, opening a Level-2 Project Detail pre-hydrates all child sessions from IndexedDB (0 network)
  // and bounded-prefetches the project keeper + top 2 recent child sessions before the user taps into one.
  const projectWarmIds = useMemo(() => {
    if (!phone || !deepLinkProject) return ''
    const ids: string[] = []
    if (deepLinkProject.botSessionId) ids.push(deepLinkProject.botSessionId)
    const children = sessions
      .filter((s) => s.projectId === deepLinkProject.id && s.state !== 'archived' && s.id !== deepLinkProject.botSessionId)
      .sort((a, b) => b.lastAt.localeCompare(a.lastAt))
    for (const c of children.slice(0, 8)) ids.push(c.id)
    return ids.join(',')
  }, [phone, deepLinkProject, sessions])
  useEffect(() => {
    if (!liveOn || !hub || !projectWarmIds) return
    const hk = hubKey(hub)
    const list = projectWarmIds.split(',')
    prehydrateCachedSessions(hk, list)
    prefetchSessions(hk, list.slice(0, 3), { concurrency: 2 })
  }, [liveOn, hub, projectWarmIds])
  const byProjectLink = useMemo(() => {
    if (phone || !deepLinkProject) return undefined
    if (deepLinkProject.hasBot && deepLinkProject.botSessionId) {
      const bs = sessions.find((s) => s.id === deepLinkProject.botSessionId && s.state !== 'archived')
      if (bs) return bs
    }
    return sessions
      .filter((s) => s.projectId === deepLinkProject.id && s.state !== 'archived' && !projectBotIds.has(s.agentId))
      .sort((a, b) => b.lastAt.localeCompare(a.lastAt))[0]
  }, [phone, deepLinkProject, sessions, projectBotIds])
  const bySession = sessions.find((s) => s.id === param)
  const paramBot = !bySession && !byProjectLink && param
    ? agents.find((a) => isBot(a) && (a.id === param || (a.botId && a.botId === param)))
    : undefined
  const byAgent = !bySession && !byProjectLink && param
    ? (paramBot ? findLatestAgentSession(paramBot, sessions) : undefined)
      ?? sessions.filter((s) => s.agentId === param && s.state !== 'archived').sort((a, b) => b.lastAt.localeCompare(a.lastAt))[0]
    : undefined
  const isChiefParam = param === CHIEF_SESSION || param === 'chief' || (superAgent ? param === superAgent.id : false)
  const byChiefAlias = liveOn && isChiefParam ? chiefSession : undefined
  // Remember the last active desktop session (and phone direct keeper session) so returning to `#/chat` restores it seamlessly.
  const lastDesktopSessionRef = useRef<{ scope: string; id: string } | null>(null)
  const lastPhoneKeeperSessionRef = useRef<{ scope: string; id: string } | null>(null)
  const chatScope = liveOn && hub ? hubKey(hub) : 'demo'
  const rememberedDesktop = !param && !phone && lastDesktopSessionRef.current?.scope === chatScope
    ? sessions.find((s) => s.id === lastDesktopSessionRef.current!.id && s.state !== 'archived')
    : undefined
  const rememberedPhoneKeeper = !param && phoneDirect && lastPhoneKeeperSessionRef.current?.scope === chatScope
    ? sessions.find((s) => s.id === lastPhoneKeeperSessionRef.current!.id && s.state !== 'archived')
    : undefined
  const firstPhoneKeeperSession = !param && phoneDirect
    ? (chiefSession
        ?? sessions
            .filter((s) => {
              if (s.state === 'archived') return false
              const a = agents.find((x) => x.id === s.agentId)
              return Boolean(a && (isBot(a) || isProjectBotAgent(a, projectBotIds)))
            })
            .sort((a, b) => b.lastAt.localeCompare(a.lastAt))[0])
    : undefined
  // On bare desktop `#/chat` in live mode, always ensure Chief Anywhere opens first (even if >100 CLI sessions pushed Chief out of the top-100 list).
  const shouldAutoOpenChief = Boolean(
    liveOn && !phone && !param && !rememberedDesktop && !chiefSession && !openError && !liveSessions.error && superAgent?.deviceId,
  )
  // Allow explicitly opening an archived session in read-only history mode (CHAT-01).
  const selected = bySession
    ?? byProjectLink
    ?? byAgent
    ?? byChiefAlias
    ?? rememberedDesktop
    ?? rememberedPhoneKeeper
    ?? firstPhoneKeeperSession
    ?? (!param && !phone && !shouldAutoOpenChief ? (chiefSession ?? sessions.filter((s) => s.state !== 'archived').sort((a, b) => Number(agents.find(x => x.id === b.agentId)?.kind === 'super') - Number(agents.find(x => x.id === a.agentId)?.kind === 'super') || b.lastAt.localeCompare(a.lastAt))[0]) : undefined)
  if (!phone && selected && selected.state !== 'archived') lastDesktopSessionRef.current = { scope: chatScope, id: selected.id }
  const resolvedSelAgent = useMemo(
    () => resolveSessionAgent(selected, agents, activeDevices),
    [selected, agents, activeDevices],
  )
  const selAgent = resolvedSelAgent.agent
  const selAgentRegistered = resolvedSelAgent.registered
  /** Seed messages of the selected session, cached by id: `base(selected)` returns a fresh array on every call, which made
   *  `foldEvents([...chatToEvents(base), ...events])` re-fold the whole transcript on every render. */
  const baseMsgs = useMemo(() => (selected ? base(selected) : []), [base, selected?.id]) // eslint-disable-line react-hooks/exhaustive-deps
  /** `#/chat/new~<agent>`: an unsaved composer page; the session exists only after its first message. */
  const explicitDraftAgent = useMemo(() => {
    const id = draftAgentOf(param)
    return id ? agents.find((a) => a.id === id) ?? ordered.find((a) => a.id === id) : undefined
  }, [param, agents, ordered])
  const awaitingHydration = Boolean(liveOn && param && param.startsWith('ses_') && !bySession && hydratingParam === param)
  const implicitDraftAgent = useMemo(
    () =>
      resolveImplicitDraftAgent({
        param,
        hasSelected: Boolean(selected),
        hasExplicitDraft: Boolean(explicitDraftAgent),
        loading: loading || (liveOn && liveAgents.loading) || shouldAutoOpenChief || awaitingHydration,
        phone,
        liveOn,
        agents: ordered,
        sidebarAgents,
      }),
    [param, selected, explicitDraftAgent, loading, liveOn, liveAgents.loading, shouldAutoOpenChief, awaitingHydration, phone, ordered, sidebarAgents],
  )
  const draftAgent = explicitDraftAgent ?? implicitDraftAgent
  const draftLockedProject = useMemo(() => {
    const pid = draftProjectOf(param)
    return pid ? projects.find((p) => p.id === pid && p.status !== 'archived') : undefined
  }, [param, projects])
  const isDraft = draftAgent !== undefined
  const selectedAgentId = selected?.agentId ?? draftAgent?.id ?? (agents.some((a) => a.id === param) ? param : undefined)
  const selectedSeenRef = useRef(selected)
  selectedSeenRef.current = selected
  const selectedSeenId = selected?.id
  const selectedSeenLastAt = selected?.lastAt
  const selectedSeenLastReadAt = selected?.lastReadAt
  const selectedSeenLastUnreadAt = selected?.lastUnreadAt
  const selectedSeenState = selected?.state
  const selectedSeenWorkingMode = selected?.workingMode
  useEffect(() => {
    const current = selectedSeenRef.current
    if (!current || !activelyViewing || !liveOn) return
    if (current.state === 'running' && current.workingMode !== 'monitoring') return
    const unreadAtMs = sessionUnreadAtMs(current)
    if (unreadAtMs > 0) markSeen(current.id, unreadAtMs)
    if (current.id === createdPending?.id) return
    const wm = pendingServerReadWatermark(current, syncedReadRef.current)
    if (wm === null) return
    syncedReadRef.current[current.id] = wm
    void markLiveSessionRead(current.id, wm).then((meta) => {
      if (!meta && syncedReadRef.current[current.id] === wm) delete syncedReadRef.current[current.id]
    })
  }, [selectedSeenId, selectedSeenLastAt, selectedSeenLastReadAt, selectedSeenLastUnreadAt, selectedSeenState, selectedSeenWorkingMode, activelyViewing, liveOn, createdPending?.id, markSeen])
  useReportViewedTarget(
    'chat',
    activelyViewing && selected && selected.id !== createdPending?.id
      ? {
          kind: 'session',
          sessionId: selected.id,
          isChief: selected.agentId === 'chief' || selAgent?.kind === 'super',
          isBotSession: (selAgent ? isBot(selAgent) : false) || selAgent?.kind === 'super',
        }
      : null,
  )
  // Canonicalize an implicit draft (e.g. `#/chat/<agentId>` with 0 sessions or bare `#/chat` with no sessions)
  // to `#/chat/new~<agentId>` via replace so an incoming session from another device never wipes out an in-progress draft.
  useEffect(() => {
    if (!activePage || !liveOn || !implicitDraftAgent) return
    go('chat', draftParamOf(implicitDraftAgent.id), { replace: true })
  }, [activePage, liveOn, implicitDraftAgent, go])
  const selectedSessionProject = useMemo(
    () => (selected?.projectId ? projects.find((p) => p.id === selected.projectId && p.status !== 'archived') : undefined)
      ?? (selected ? projects.find((p) => p.status !== 'archived' && p.botSessionId === selected.id) : undefined),
    [selected, projects],
  )
  const newSessionAgent = ordered.find((a) => a.id === selectedAgentId) ?? ordered[0]
  const { markRead } = runs
  const selId = selected?.id
  useEffect(() => { if (selId) markRead(selId) }, [selId, markRead, runs.data.events])

  const isDraftRef = useRef(isDraft)
  isDraftRef.current = isDraft
  const quickNewRef = useRef<(a?: Agent) => void>(() => {})
  const openNewShortcutRef = useRef<() => void>(() => {})
  useEffect(() => {
    if (!activePage) return
    const openNew = () => {
      if (isDraftRef.current) { document.querySelector<HTMLTextAreaElement>('.chat-draft textarea')?.focus(); return }
      openNewShortcutRef.current()
    }
    window.addEventListener('anywhereai:new-chat', openNew)
    return () => window.removeEventListener('anywhereai:new-chat', openNew)
  }, [activePage])


  // One click = a new session in the agent's device default workspace. Live & Demo open the unsaved draft composer for
  // multi-session agents (nothing is created until the first message); Bots always enter or open their single thread.
  const inPhoneConv = phone && Boolean(param && !deepLinkProjId)
  const goChatSession = useCallback(
    (nextParam: string) => go('chat', nextParam, inPhoneConv ? { replace: true } : undefined),
    [go, inPhoneConv],
  )
  const quickNew = (a?: Agent) => {
    if (!a) return
    if (isBot(a)) {
      // A Bot has ONE permanent conversation: when it already exists locally, enter it in 0ms (same fast path as
      // Project Keepers) instead of blocking navigation on `POST /sessions` + device RPC round-trip. Only call
      // `createLiveSession` when the permanent session does not exist yet (e.g. fresh hub).
      const current = findLatestAgentSession(a, sessions)
      if (current) {
        setShowNavigation(false)
        setUnattachedAgent(null)
        goChatSession(current.id)
        return
      }
      // If the Bot has a server-authoritative primarySessionId not yet in the top-100 list (and not archived),
      // navigate directly so `fetchLiveSessionMeta` hydrates it instead of opening a fresh session on `hostAgentId`.
      if (liveOn && a.primarySessionId && !sessions.some((s) => s.id === a.primarySessionId && s.state === 'archived')) {
        setShowNavigation(false)
        setUnattachedAgent(null)
        goChatSession(a.primarySessionId)
        return
      }
      if (creating) return
      if (liveOn) { createLiveSession({ deviceId: a.deviceId ?? undefined, agentId: a.id }, a); return }
      createSession(a)
      return
    }
    // Already showing the unsaved draft for this exact agent (not project-locked): keep it and focus the composer.
    if (isDraft && draftAgent?.id === a.id && !draftLockedProject) {
      document.querySelector<HTMLTextAreaElement>('.chat-draft textarea')?.focus()
      return
    }
    if (liveOn) {
      if (!a.deviceId) {
        setUnattachedAgent(a)
        if (!phone) go('chat', a.id)
        toast(t('live.chat.needDevice'))
        return
      }
      // Live: `+` or picking a session-less agent opens the unsaved composer page. Nothing is created until the first message.
      setUnattachedAgent(null)
      setShowNavigation(false)
      goChatSession(draftParamOf(a.id))
      return
    }
    // Demo: also open the unsaved draft composer so every session-less agent behaves consistently.
    setUnattachedAgent(null)
    setShowNavigation(false)
    goChatSession(draftParamOf(a.id))
  }
  quickNewRef.current = quickNew

  /** Live create — the single live path for `+` (chief and every other agent). Never carries a cwd: the device default applies. */
  const createLiveSession = (o: { deviceId?: string; agentId: string; cwd?: string; noProject?: boolean; permissionMode?: 'read' | 'write' | 'full'; title?: string }, preset?: Agent) => {
    if (!liveOn) { const a = preset ?? agents.find((x) => x.id === o.agentId); if (a) createSession(a, o.title ?? '', o.cwd, o.permissionMode ? o.permissionMode !== 'read' : true, o.permissionMode, o.noProject); return }
    const agent = preset ?? agents.find((a) => a.id === o.agentId)
    const deviceId = o.deviceId ?? agent?.deviceId
    if (!agent || !deviceId) {
      if (agent) {
        setUnattachedAgent(agent)
        if (!phone) go('chat', agent.id)
      }
      toast(t('live.chat.needDevice'))
      return
    }
    setUnattachedAgent(null)
    setOpenError(null)
    if (creating) return
    setCreating(true)
    const permissionMode = o.permissionMode
    const targetAgentId = (agent.kind === 'super' || agent.kind === 'server-bot') && agent.hostAgentId
      ? agent.hostAgentId
      : agent.id
    openLiveSession({ deviceId, agentId: targetAgentId, ...(o.cwd ? { cwd: o.cwd } : {}), ...(o.noProject ? { noProject: true } : {}), ...(permissionMode ? { permissionMode, writes: permissionMode !== 'read' } : {}), ...(o.title ? { title: o.title } : {}) })
      .then((s) => {
        setHydratedSessions((cur) => ({ ...cur, [s.id]: s }))
        void liveSessions.refresh(); setShowNavigation(false); goChatSession(s.id)
        if (!phone) window.setTimeout(() => document.querySelector<HTMLTextAreaElement>('.chat-conv textarea')?.focus(), 250)
      })
      .catch((e) => {
        if (isApiError(e) && (e.code === 'E_NO_AGENT' || e.code === 'E_NOT_FOUND')) {
          void Promise.all([liveAgents.refresh(), liveSessions.refresh()])
        }
        const msg = isApiError(e) && e.code === 'E_WRITE_LEASE_TAKEN'
          ? t('chat.workspace.lease')
          : apiErrorText(t, e)
        setOpenError(msg)
        toast(msg, { tone: 'danger' })
      })
      .finally(() => setCreating(false))
  }
  // If navigated directly to a `ses_*` missing from the top-100 list (e.g. a Project Keeper, older Chief, or deep link),
  // hydrate it directly via `GET /api/v1/sessions/:id` so it opens cleanly instead of landing on an empty screen.
  const refreshedParamRef = useRef<string | null>(null)
  useEffect(() => {
    if (!liveOn || !activePage || !param || !param.startsWith('ses_') || bySession || liveSessions.loading) {
      if (!param || bySession) {
        refreshedParamRef.current = null
        setHydratingParam((cur) => (cur === param || !param ? null : cur))
      }
      return
    }
    if (refreshedParamRef.current === param) return
    refreshedParamRef.current = param
    const targetId = param
    setHydratingParam(targetId)
    let cancelled = false
    void fetchLiveSessionMeta(targetId)
      .then((fetched) => {
        if (cancelled) return
        if (fetched) {
          setHydratedSessions((cur) => ({ ...cur, [fetched.id]: fetched }))
          return
        }
        // Deleted or missing session on desktop: fall back cleanly to Chief instead of stranding on dead-end empty screen.
        if (!phone && paramRef.current === targetId) go('chat', undefined, { replace: true })
      })
      .catch((e) => {
        if (cancelled) return
        if (!phone && isApiError(e) && (e.code === 'E_SESSION_NOT_FOUND' || e.code === 'E_NOT_FOUND' || e.status === 404)) {
          if (paramRef.current === targetId) go('chat', undefined, { replace: true })
          return
        }
        void liveSessions.refresh()
      })
      .finally(() => {
        if (!cancelled) setHydratingParam((cur) => (cur === targetId ? null : cur))
      })
    return () => { cancelled = true }
  }, [liveOn, activePage, param, bySession, liveSessions, phone, go])
  // If navigated to `se_chief`, `chief`, Chief's agentId, bare desktop `#/chat` with no Chief session in list, or bare `#/chat` in phone Scheme A ("direct") before Chief has a session, ensure-open Chief's single thread once.
  const autoOpenedChiefRef = useRef<string | null>(null)
  useEffect(() => {
    if (!liveOn || !activePage || !superAgent?.deviceId || chiefSession || liveSessions.loading || liveAgents.loading || creating) {
      if (chiefSession) autoOpenedChiefRef.current = null
      return
    }
    const wantChief = isChiefParam || (phoneDirect && !param) || (!phone && !param && !selected)
    if (!wantChief) {
      autoOpenedChiefRef.current = null
      return
    }
    const openKey = param ?? (phoneDirect ? '__direct_chief__' : '__desktop_chief__')
    if (autoOpenedChiefRef.current === openKey) return
    autoOpenedChiefRef.current = openKey
    createLiveSession({ deviceId: superAgent.deviceId, agentId: superAgent.id }, superAgent)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveOn, activePage, phone, phoneDirect, selected?.id, superAgent?.id, superAgent?.deviceId, chiefSession?.id, liveSessions.loading, liveAgents.loading, creating, param, isChiefParam])
  // Also ensure-open a permanent session if navigated directly by custom server-bot agentId (e.g. from Cmd+K) when no session exists yet.
  const autoOpenedBotRef = useRef<string | null>(null)
  useEffect(() => {
    if (!liveOn || !activePage || !paramBot || paramBot.kind === 'super' || !paramBot.deviceId || byAgent || liveSessions.loading || liveAgents.loading || creating) {
      if (byAgent || !paramBot) autoOpenedBotRef.current = null
      return
    }
    if (autoOpenedBotRef.current === paramBot.id) return
    autoOpenedBotRef.current = paramBot.id
    createLiveSession({ deviceId: paramBot.deviceId, agentId: paramBot.id }, paramBot)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [liveOn, activePage, paramBot?.id, paramBot?.deviceId, byAgent?.id, liveSessions.loading, liveAgents.loading, creating])
  // Keep Desktop left tab (`bots` | `projects`) automatically aligned whenever the active conversation target changes.
  // When the user explicitly starts a direct Work Agent chat from the Bot tab's bottom drawer, keep them on `bots`.
  const targetSyncKey = `${selected?.id ?? ''}|${draftAgent?.id ?? ''}|${draftLockedProject?.id ?? ''}|${deepLinkProjId ?? ''}`
  const lastTargetSyncKeyRef = useRef<string | null>(null)
  const stayOnBotsTabRef = useRef(false)
  const stayOnProjectsTabRef = useRef(false)
  useEffect(() => {
    if (phone) return
    if (lastTargetSyncKeyRef.current === targetSyncKey) return
    lastTargetSyncKeyRef.current = targetSyncKey
    if (stayOnBotsTabRef.current) {
      stayOnBotsTabRef.current = false
      return
    }
    if (stayOnProjectsTabRef.current) {
      stayOnProjectsTabRef.current = false
      return
    }
    if (!selected && !draftAgent && !deepLinkProject) {
      setLeftTab('bots')
      return
    }
    const matchedBotProject = projects.find(
      (p) => p.status !== 'archived' && ((selected && p.botSessionId === selected.id) || (selAgent?.projectId && p.id === selAgent.projectId)),
    )
    const isSelProjectBot = Boolean(
      matchedBotProject || (selAgent && isProjectBotAgent(selAgent, projectBotIds)),
    )
    if (isSelProjectBot) {
      if (leftTab === 'bots') return
      setLeftTab('projects')
      const projId = matchedBotProject?.id ?? selAgent?.projectId ?? selected?.projectId
      if (projId) {
        setRevealProject((cur) => ({ id: projId, seq: (cur?.seq ?? 0) + 1 }))
      }
      return
    }
    // Chief is pinned at the top of both Bot and Projects tabs — stay on whichever tab the user is browsing.
    const isSelSuper = (draftAgent ?? selAgent)?.kind === 'super'
    if (isSelSuper && leftTab === 'projects') return
    // Stay on Bot tab for non-project direct Work Agent chats when user is already browsing Bots.
    const hasProjectBinding = Boolean(deepLinkProject || draftLockedProject || selected?.projectId)
    if (leftTab === 'bots' && !hasProjectBinding) return
    setLeftTab(resolveDesktopTabForTarget({
      agent: draftAgent ?? selAgent,
      session: selected,
      isProjectBot: isSelProjectBot,
      isDraft,
      projectBotIds,
    }))
  }, [phone, targetSyncKey, selected, draftAgent, draftLockedProject, deepLinkProject, selAgent, projects, projectBotIds, isDraft, leftTab, setLeftTab])
  useEffect(() => {
    if (liveOn || !demoPendingSend) return
    if (!allSessions.some((s) => s.id === demoPendingSend.sid)) return
    const pending = demoPendingSend
    setDemoPendingSend(null)
    runs.send(pending.sid, pending.text, pending.attachments?.length ? pending.attachments : undefined)
  }, [liveOn, demoPendingSend, allSessions, runs])
  /**
   * Draft → conversation without an intermediate "opening" screen: the session id is chosen here, the conversation (optimistic
   * row + the sent bubble with its working timer) is entered at once, and the hub/device round trips run behind it.
   */
  const startFromDraft = (a: Agent, start: DraftStart, firstMessage: string, attachments?: UserAttachment[]) => {
    if (!liveOn) {
      const previous = Math.max(NOW.getTime(), ...sessions.map((session) => new Date(session.lastAt).getTime()).filter(Number.isFinite))
      const prior = sessions.filter((s) => s.agentId === a.id).sort((x, y) => y.lastAt.localeCompare(x.lastAt))[0]
      const sessionId = `se_new_${Date.now()}`
      const title = firstMessage.trim().slice(0, 40) || t('chat.new.untitled')
      const s: Session = {
        id: sessionId,
        agentId: a.id,
        title,
        cwd: start.cwd ?? prior?.cwd,
        ...(start.projectId ? { projectId: start.projectId, projectPin: 'manual' as const } : {}),
        state: 'idle',
        startedBy: 'you',
        writes: start.permissionMode !== 'read',
        permissionMode: start.permissionMode,
        lastAt: localIso(new Date(previous + 1000)),
        ...(start.model ? { model: start.model } : {}),
        ...(start.effort ? { effort: start.effort } : {}),
        ...(start.planMode !== undefined ? { planMode: start.planMode } : {}),
        ...(start.modeId ? { modeId: start.modeId } : {}),
      }
      setCreated((c) => [...c, s])
      setDraftSwitchCarry(null)
      if (!phone && start.projectId) {
        setRevealProject((cur) => ({ id: start.projectId!, seq: (cur?.seq ?? 0) + 1 }))
      }
      setDemoPendingSend({ sid: sessionId, text: firstMessage, ...(attachments?.length ? { attachments } : {}) })
      setShowNavigation(false)
      go('chat', sessionId, phone ? { replace: true } : undefined)
      return
    }
    if (!a.deviceId) {
      setUnattachedAgent(a)
      toast(t('live.chat.needDevice'), { tone: 'danger' })
      return
    }
    const sentAt = Date.now()
    const inputId = crypto.randomUUID()
    const wireAttachments = attachments?.length ? toWireAttachments(attachments) : []
    const draftRouteParam = draftParamOf(a.id, start.projectId)
    // A retry after an ambiguous open failure reuses the id: the server treats an existing same-owner id as an
    // idempotent open, so a session that was actually created is not duplicated behind the user's back.
    const reuseRetry = draftRetry?.agentId === a.id && (draftRetry.projectId ?? undefined) === (start.projectId ?? undefined)
    const sessionId = reuseRetry ? draftRetry.sessionId : `ses_${crypto.randomUUID().replace(/-/g, '')}`
    const optimistic: Session = {
      id: sessionId, agentId: a.id, title: '', ...(start.cwd ? { cwd: start.cwd } : {}), ...(start.projectId ? { projectId: start.projectId, projectPin: 'auto' } : {}), state: 'idle', startedBy: 'you',
      writes: start.permissionMode !== 'read', permissionMode: start.permissionMode, lastAt: localIso(new Date(sentAt)),
      ...(start.model ? { model: start.model } : {}), ...(start.effort ? { effort: start.effort } : {}),
      ...(start.planMode !== undefined ? { planMode: start.planMode } : {}), ...(start.modeId ? { modeId: start.modeId } : {}),
    }
    setDraftRetry(null)
    setDraftSwitchCarry(null)
    setDraftAbort(null)
    if (!phone && start.projectId) {
      setRevealProject((cur) => ({ id: start.projectId!, seq: (cur?.seq ?? 0) + 1 }))
    }
    setCreatedPending(optimistic)
    setDraftPendingSend({ sid: sessionId, text: firstMessage, ...(attachments?.length ? { attachments } : {}), at: sentAt, inputId })
    setShowNavigation(false)
    go('chat', sessionId, phone ? { replace: true } : undefined)
    const fail = (e: unknown) => {
      setCreatedPending((cur) => (cur?.id === sessionId ? null : cur))
      setDraftPendingSend((cur) => (cur?.sid === sessionId ? null : cur))
      const stillOnPending = paramRef.current === sessionId || paramRef.current === draftRouteParam
      if (stillOnPending) {
        setDraftRetry({
          agentId: a.id,
          ...(start.projectId ? { projectId: start.projectId } : {}),
          text: firstMessage,
          ...(attachments?.length ? { attachments } : {}),
          sessionId,
          ...(start.cwd ? { cwd: start.cwd } : {}),
          permissionMode: start.permissionMode,
          ...(start.model ? { model: start.model } : {}),
          ...(start.effort ? { effort: start.effort } : {}),
          ...(start.planMode !== undefined ? { planMode: start.planMode } : {}),
          ...(start.modeId ? { modeId: start.modeId } : {}),
        }) // give the message back instead of losing it
        go('chat', draftRouteParam, phone ? { replace: true } : undefined)
      }
      toast(apiErrorText(t, e), { tone: 'danger' })
    }
    void openLiveSession({
      deviceId: a.deviceId, agentId: a.id, sessionId,
      ...(start.cwd ? { cwd: start.cwd } : {}),
      ...(start.projectId ? { projectId: start.projectId } : {}),
      permissionMode: start.permissionMode,
      ...(start.model ? { model: start.model } : {}), ...(start.effort ? { effort: start.effort } : {}),
      ...(start.planMode !== undefined ? { planMode: start.planMode } : {}), ...(start.modeId ? { modeId: start.modeId } : {}),
    }).then(() => {
      void liveSessions.refresh()
      if (hub) void ensureSnapshot(hubKey(hub), sessionId, { history: false }).catch(() => { /* the live stream fills it in */ })
      const restoreFirstMessage = (reasonText: string) => {
        // The session exists, so do not send the user back to the draft (that would create a second one). Drop the
        // optimistic bubble/working header and put the text + attachments in THIS conversation's composer.
        setDraftPendingSend((cur) => (cur?.sid === sessionId ? null : cur))
        setDraftAbort({ sid: sessionId, at: Date.now() })
        runs.restoreDraftIfEmpty(sessionId, { text: firstMessage, attachments: attachments ?? [] })
        toast(reasonText, { tone: 'danger' })
      }
      return hubClient.post<{ landed?: 'sent' | 'queue' | 'steered' | 'rejected'; reason?: string; code?: string }>(`/api/v1/sessions/${encodeURIComponent(sessionId)}/messages`, {
        text: firstMessage,
        when: 'now',
        inputId,
        clientMessageId: `cm_${inputId}`,
        origin: { kind: 'user' },
        ...(wireAttachments.length ? { attachments: wireAttachments } : {}),
      }, { idempotentRetry: true, retries: 2 }).then((res) => {
        if (res?.landed === 'rejected') {
          restoreFirstMessage(t('live.chat.rejected', { reason: res.reason ?? res.code ?? '' }))
        }
      }).catch((e: unknown) => {
        restoreFirstMessage(t('chat.draft.firstFailed', { code: apiErrorText(t, e) }))
      })
    }, fail)
  }
  const createSession = (a: Agent, title = '', cwd?: string, writes?: boolean, permissionMode?: 'read' | 'write' | 'full', noProject = false) => {
    if (liveOn) { createLiveSession({ agentId: a.id, ...(cwd ? { cwd } : {}), noProject, ...(permissionMode ? { permissionMode } : {}), ...(title ? { title } : {}) }, a); return }
    const previous = Math.max(NOW.getTime(), ...sessions.map((session) => new Date(session.lastAt).getTime()).filter(Number.isFinite))
    const prior = sessions.filter(s=>s.agentId===a.id).sort((a,b)=>b.lastAt.localeCompare(a.lastAt))[0]
    const savedAgentPref = runs.data.agentPrefs[a.id]
    const mode = permissionMode ?? savedAgentPref?.permission ?? prior?.permissionMode ?? a.defaultPermission ?? 'full'
    const s: Session = { id: `se_new_${Date.now()}`, agentId: a.id, title: title || t('chat.new.untitled'), cwd: cwd ?? prior?.cwd, state: 'idle', startedBy: 'you', writes: writes ?? mode !== 'read', permissionMode:mode, lastAt: localIso(new Date(previous + 1000)) }
    setCreated((c) => [...c, s]); setShowNavigation(false); goChatSession(s.id)
  }
  const togglePin = useCallback((id: string) => {
    setPinnedIds((current) => {
      const next = current.includes(id) ? current.filter((x) => x !== id) : [...current, id]
      try { localStorage.setItem('aa.pinned.v1', JSON.stringify(next)) } catch { /* storage blocked: pin still applies this session */ }
      return next
    })
  }, [])
  const renameSession = useCallback(async (id: string, title: string) => {
    if (liveOn) {
      try { await hubClient.patch(`/api/v1/sessions/${encodeURIComponent(id)}`, { title }); await liveSessions.refresh(); toast(t('chat.renamed.toast')) }
      catch (e) { toast(apiErrorText(t, e), { tone: 'danger' }) }
      return
    }
    setCreated((current) => current.map((session) => session.id === id ? { ...session, title } : session))
    toast(t('chat.renamed.toast'))
  }, [liveOn, liveSessions, toast, t])
  const commitLiveArchive = useCallback(async (id: string) => {
    const timer = pendingArchiveTimersRef.current.get(id)
    if (timer !== undefined) {
      window.clearTimeout(timer)
      pendingArchiveTimersRef.current.delete(id)
    }
    try {
      await hubClient.post(`/api/v1/sessions/${encodeURIComponent(id)}/archive`, {})
      await liveSessions.refresh()
    } catch (e) {
      setPendingLiveArchives((cur) => cur.filter((x) => x !== id))
      toast(apiErrorText(t, e), { tone: 'danger' })
      return
    }
    setPendingLiveArchives((cur) => cur.filter((x) => x !== id))
  }, [liveSessions, toast, t])
  const cancelPendingLiveArchive = useCallback((id: string) => {
    const timer = pendingArchiveTimersRef.current.get(id)
    if (timer !== undefined) {
      window.clearTimeout(timer)
      pendingArchiveTimersRef.current.delete(id)
    }
    setPendingLiveArchives((cur) => cur.filter((x) => x !== id))
    toast(t('chat.archived.unarchivedToast'))
  }, [toast, t])
  useEffect(() => {
    const flush = () => {
      for (const [id, timer] of pendingArchiveTimersRef.current.entries()) {
        window.clearTimeout(timer)
        pendingArchiveTimersRef.current.delete(id)
        void hubClient.post(`/api/v1/sessions/${encodeURIComponent(id)}/archive`, {}).catch(() => undefined)
      }
    }
    window.addEventListener('pagehide', flush)
    return () => {
      window.removeEventListener('pagehide', flush)
      flush()
    }
  }, [])
  const unarchiveSessionById = useCallback((id: string) => {
    if (liveOn) {
      if (pendingArchiveTimersRef.current.has(id) || pendingLiveArchives.includes(id)) {
        cancelPendingLiveArchive(id)
        return
      }
      void hubClient.post(`/api/v1/sessions/${encodeURIComponent(id)}/unarchive`, {})
        .then(async () => {
          await Promise.all([liveSessions.refresh(), liveProjects.refresh()]).catch(() => undefined)
          toast(t('chat.archived.unarchivedToast'), { tone: 'ok' })
        })
        .catch((e) => {
          toast(apiErrorText(t, e), { tone: 'danger' })
        })
      return
    }
    setArchived((current) => current.filter((x) => x !== id))
    setDemoUnarchived((current) => (current.includes(id) ? current : [...current, id]))
    tl.syncSession(id)
    toast(t('chat.archived.unarchivedToast'))
  }, [liveOn, pendingLiveArchives, cancelPendingLiveArchive, liveSessions, liveProjects, tl, toast, t])
  const scheduleLiveArchive = useCallback((id: string, restoreParam?: string) => {
    const existing = pendingArchiveTimersRef.current.get(id)
    if (existing !== undefined) window.clearTimeout(existing)
    setPendingLiveArchives((cur) => (cur.includes(id) ? cur : [...cur, id]))
    const timer = window.setTimeout(() => { void commitLiveArchive(id) }, 5_500)
    pendingArchiveTimersRef.current.set(id, timer)
    toast(t('chat.archived.toast'), {
      undo: () => {
        cancelPendingLiveArchive(id)
        if (restoreParam) go('chat', restoreParam)
      },
    })
  }, [commitLiveArchive, cancelPendingLiveArchive, toast, t, go])
  const archiveSessionById = useCallback(async (id: string) => {
    const target = sessions.find((session) => session.id === id)
    const targetAgent = target ? agents.find((agent) => agent.id === target.agentId) : undefined
    if (!target || isBot(targetAgent ?? ({} as Agent)) || archiving.current) return
    const next = sessions
      .filter((s) => s.agentId === target.agentId && s.id !== id && s.state !== 'archived')
      .sort((a, b) => b.lastAt.localeCompare(a.lastAt))[0]
    const nextParam = next?.id
      ?? (targetAgent && !isBot(targetAgent) && (!liveOn || targetAgent.deviceId) ? draftParamOf(targetAgent.id) : target.agentId)
    if (liveOn) {
      scheduleLiveArchive(id, selected?.id === id ? id : undefined)
      if (selected?.id === id) go('chat', nextParam)
      return
    }
    setArchived((current) => (current.includes(id) ? current : [...current, id]))
    setDemoUnarchived((current) => current.filter((x) => x !== id))
    tl.syncSession(id, 'archived')
    toast(t('chat.archived.toast'), {
      undo: () => {
        setArchived((current) => current.filter((x) => x !== id))
        setDemoUnarchived((current) => (current.includes(id) ? current : [...current, id]))
        tl.syncSession(id)
        go('chat', id)
      },
    })
    if (selected?.id === id) go('chat', nextParam)
  }, [sessions, agents, archiving, liveOn, scheduleLiveArchive, toast, t, selected, go, tl])
  const unpinSessionIds = useCallback((ids: ReadonlySet<string>) => {
    if (ids.size === 0) return
    setPinnedIds((cur) => {
      const next = cur.filter((x) => !ids.has(x))
      if (next.length === cur.length) return cur
      try { localStorage.setItem('aa.pinned.v1', JSON.stringify(next)) } catch { /* storage blocked */ }
      return next
    })
  }, [])
  const confirmDeleteSession = useCallback(async () => {
    const target = deleteSessionTarget
    if (!target) return
    const id = target.id
    const targetAgent = agents.find((agent) => agent.id === target.agentId)
    if (isBot(targetAgent ?? ({} as Agent)) || Boolean(target.botId)) {
      setDeleteSessionTarget(null)
      return
    }
    const timer = pendingArchiveTimersRef.current.get(id)
    if (timer !== undefined) {
      window.clearTimeout(timer)
      pendingArchiveTimersRef.current.delete(id)
    }
    setPendingLiveArchives((cur) => cur.filter((x) => x !== id))

    const nextSibling = sessions
      .filter((s) => s.agentId === target.agentId && s.id !== id && s.state !== 'archived')
      .sort((a, b) => b.lastAt.localeCompare(a.lastAt))[0]
    const nextParam = nextSibling?.id
      ?? (targetAgent && !isBot(targetAgent) && (!liveOn || targetAgent.deviceId) ? draftParamOf(targetAgent.id, target.projectId ?? undefined) : undefined)
    const wasSelected = selected?.id === id || param === id

    if (!liveOn) {
      setDeleteSessionTarget(null)
      setDemoDeletedIds((cur) => (cur.includes(id) ? cur : [...cur, id]))
      setCreated((cur) => cur.filter((s) => s.id !== id))
      setArchived((cur) => cur.filter((x) => x !== id))
      setDemoUnarchived((cur) => cur.filter((x) => x !== id))
      unpinSessionIds(new Set([id]))
      deleteChatScrollPosition(makeChatScrollMemoryKey('demo', id))
      toast(t('chat.deleted.toast'), { tone: 'ok' })
      if (wasSelected) {
        if (phone) go('chat')
        else go('chat', nextParam)
      }
      return
    }

    try {
      await hubClient.delete(`/api/v1/sessions/${encodeURIComponent(id)}`, { timeoutMs: 30_000 })
      setDeleteSessionTarget(null)
      const curHub = getHub()
      if (curHub) {
        const hk = hubKey(curHub)
        removeCachedSession(hk, id, `live:${stableHubKey(curHub)}:sessions`)
        storeDropSession(hk, id)
      }
      setCreatedPending((cur) => (cur?.id === id ? null : cur))
      setHydratedSessions((cur) => {
        if (!cur[id]) return cur
        const copy = { ...cur }
        delete copy[id]
        return copy
      })
      unpinSessionIds(new Set([id]))
      await Promise.all([liveSessions.refresh(), liveProjects.refresh()]).catch(() => undefined)
      toast(t('chat.deleted.toast'), { tone: 'ok' })
      if (wasSelected) {
        if (phone) go('chat')
        else go('chat', nextParam)
      }
    } catch (e) {
      toast(apiErrorText(t, e), { tone: 'danger' })
    }
  }, [deleteSessionTarget, agents, sessions, liveOn, selected?.id, param, phone, unpinSessionIds, liveSessions, liveProjects, go, toast, t])
  /** Native session fork: the device forks its engine session, the hub opens a new conversation bound to the fork. */
  const forkSession = useCallback(async (target: Session, targetAgent: Agent | undefined, upToAt?: number, upToSeq?: number) => {
    if (forkingRef.current) return
    if (targetAgent?.fork !== 'native') { toast(t('chat.fork.unsupported'), { tone: 'danger' }); return }
    if (!liveOn) { toast(t('chat.fork.liveOnly'), { tone: 'danger' }); return }
    forkingRef.current = true
    try {
      const safeUpToAt = typeof upToAt === 'number' && Number.isFinite(upToAt) && upToAt > 0 ? Math.trunc(upToAt) : undefined
      const safeUpToSeq = typeof upToSeq === 'number' && Number.isSafeInteger(upToSeq) && upToSeq > 0 ? upToSeq : undefined
      const body = {
        ...(safeUpToAt !== undefined ? { upToAt: safeUpToAt } : {}),
        ...(safeUpToSeq !== undefined ? { upToSeq: safeUpToSeq } : {}),
      }
      const r = await hubClient.post<{ session: SessionMeta }>(`/api/v1/sessions/${encodeURIComponent(target.id)}/fork`, body)
      if (r?.session?.id) {
        const hub = getHub()
        if (hub) {
          const hk = hubKey(hub)
          storeSetMeta(hk, r.session.id, r.session)
          patchCachedSessionMeta(hk, r.session, `live:${stableHubKey(hub)}:sessions`)
        }
        toast(t('chat.fork.done'))
        goChatSession(r.session.id)
        void liveSessions.refresh().catch(() => undefined)
      } else {
        await liveSessions.refresh().catch(() => undefined)
        toast(t('chat.fork.done'))
      }
    } catch (e) {
      const reason = isApiError(e) && e.details && typeof e.details === 'object' ? (e.details as { reason?: unknown }).reason : undefined
      if (isApiError(e) && e.code === 'E_FORK_UNSUPPORTED' && reason !== 'historical_fork_unsupported' && reason !== 'fork_point_unresolved') {
        toast(t('chat.fork.unsupported'), { tone: 'danger' })
      } else if (isApiError(e)) {
        toast(errText(t, e.code, e.details, e.message), { tone: 'danger' })
      } else {
        toast(errText(t, 'E_NETWORK'), { tone: 'danger' })
      }
    } finally {
      forkingRef.current = false
    }
  }, [liveOn, liveSessions, toast, t, goChatSession])
  const archiveSelected = async () => {
    if (!selected || !selAgent || isBot(selAgent) || archiving.current) return
    const next = sessions.filter((s) => s.agentId === selAgent.id && s.id !== selected.id && s.state !== 'archived').sort((a, b) => b.lastAt.localeCompare(a.lastAt))[0]
    const afterArchiveParam = next?.id
      ?? (selAgentRegistered
        ? (!isBot(selAgent) && (!liveOn || selAgent.deviceId) ? draftParamOf(selAgent.id) : selAgent.id)
        : undefined)
    if (liveOn) {
      scheduleLiveArchive(selected.id, selected.id)
      if (phone) convBack()
      else go('chat', afterArchiveParam)
      return
    }
    runs.stop(selected.id); setArchived((x) => (x.includes(selected.id) ? x : [...x, selected.id])); setDemoUnarchived((x) => x.filter((y) => y !== selected.id)); tl.syncSession(selected.id, 'archived')
    toast(t('chat.archived.toast'), { undo: () => { setArchived((x) => x.filter((y) => y !== selected.id)); setDemoUnarchived((x) => (x.includes(selected.id) ? x : [...x, selected.id])); tl.syncSession(selected.id); go('chat', selected.id) } })
    if (phone) convBack()
    else go('chat', afterArchiveParam)
  }

  const unreadMap = useMemo(() => {
    if (!liveOn) return runs.data.unread
    return computeLiveUnreadMap(sessions, selected?.id, seenAt, activelyViewing)
  }, [liveOn, runs.data.unread, sessions, selected?.id, seenAt, activelyViewing])

  /** Phone list: one line of the latest message per session (demo data carries it; live rows use SessionMeta.lastPreview with sessionStore fallback, never for non-normal privacy). */
  const previews = useMemo(() => {
    if (!phone) return {} as Record<string, string>
    if (!liveOn) {
      const out: Record<string, string> = {}
      for (const s of sessions) {
        if (isNonNormalPrivacy(s.privacy)) continue
        const last = base(s).at(-1)
        if (last) {
          const clean = stripPreviewText(last.text)
          if (clean) out[s.id] = clean
        }
      }
      return out
    }
    const hk = hub ? hubKey(hub) : ''
    return computeLivePreviews(sessions, (id) => (hk ? storeGet(hk, id) : undefined))
  }, [phone, liveOn, hub, sessions, base])

  const inView = !!selected || isDraft
  const windowAgent = draftAgent ?? (selAgentRegistered ? selAgent : undefined) ?? newSessionAgent

  // Keeper-first mobile model shared by Scheme A ("direct") and Scheme C ("roster").
  const phoneKeepersModel = useMemo(
    () =>
      phone
        ? buildPhoneKeepersModel({
            agents: ordered,
            projects,
            sessions,
            devices: activeDevices,
            unread: unreadMap,
            previews,
            projectBotIds,
            translateTitle: (raw) => sessionTitle(raw, t),
            keeperSuffix: t('projects.modal.keeperSuffix'),
            query: phoneDirect ? '' : phoneRosterQuery,
          })
        : null,
    [phone, phoneDirect, ordered, projects, sessions, activeDevices, unreadMap, previews, projectBotIds, t, phoneRosterQuery],
  )
  const activePhoneKeeper = useMemo(
    () =>
      phoneKeepersModel && !isDraft && !deepLinkProject
        ? findActivePhoneKeeper(phoneKeepersModel.keepers, {
            sessionId: selected?.id,
            agentId: selAgent?.id ?? (param === CHIEF_SESSION ? superAgent?.id : param),
          })
        : undefined,
    [phoneKeepersModel, isDraft, deepLinkProject, selected?.id, selAgent?.id, param, superAgent?.id],
  )
  // Remember the active keeper session in Scheme A so returning from a pushed CLI terminal or switching tabs resumes seamlessly.
  if (phone && activePhoneKeeper && selected) {
    lastPhoneKeeperSessionRef.current = { scope: chatScope, id: selected.id }
  }
  const phoneDirectTargetIsChiefAlias = Boolean(param && (param === CHIEF_SESSION || (superAgent && param === superAgent.id)))
  const phoneDirectIsPushed = Boolean(
    phoneDirect
    && (deepLinkProject
      || isDraft
      || (param && !activePhoneKeeper && !phoneDirectTargetIsChiefAlias)),
  )
  useLayoutEffect(() => {
    setPhoneDirectPushed(phoneDirectIsPushed)
    return () => { setPhoneDirectPushed(false) }
  }, [phoneDirectIsPushed])
  useEffect(() => {
    const isDirectRoot = Boolean(activePage && phoneDirect && !phoneDirectIsPushed)
    setPhoneDirectChatRoot(isDirectRoot)
    return () => { setPhoneDirectChatRoot(false) }
  }, [activePage, phoneDirect, phoneDirectIsPushed])

  const openedProjectLinkRef = useRef<string | null>(null)
  const returnProjectIdRef = useRef<string | null>(null)
  const phoneOriginRouteRef = useRef<{ page: PageId; param?: string } | null>(null)
  useEffect(() => {
    if (!param) {
      returnProjectIdRef.current = null
      phoneOriginRouteRef.current = null
      return
    }
    if (!phone) return
    const prev = previousRoute()
    if (prev && prev.page !== 'chat') {
      phoneOriginRouteRef.current = prev
    }
  }, [param, phone])

  const navigatePhoneBack = useCallback((targetParam?: string) => {
    const prev = previousRoute()
    if (prev && prev.page === 'chat' && prev.param === targetParam) {
      window.history.back()
      return
    }
    go('chat', targetParam, { replace: true })
  }, [go])

  const convBack = useCallback(() => {
    const rp = returnProjectIdRef.current
    returnProjectIdRef.current = null
    setOpenError(null)
    // INB-03: if opened from Inbox (or another non-chat tab), return directly to that origin page.
    if (!rp) {
      const origin = phoneOriginRouteRef.current ?? (() => {
        const prev = previousRoute()
        return prev && prev.page !== 'chat' ? prev : null
      })()
      if (origin) {
        phoneOriginRouteRef.current = null
        const prev = previousRoute()
        if (prev && prev.page === origin.page && prev.param === origin.param) {
          window.history.back()
          return
        }
        go(origin.page, origin.param, { replace: true })
        return
      }
    }
    if (phoneDirect && !rp) {
      const remembered = lastPhoneKeeperSessionRef.current?.scope === chatScope ? lastPhoneKeeperSessionRef.current.id : undefined
      navigatePhoneBack(remembered)
      return
    }
    navigatePhoneBack(rp ? projectParamOf(rp) : undefined)
  }, [navigatePhoneBack, phoneDirect, chatScope, go])

  const projectBack = useCallback(() => {
    returnProjectIdRef.current = null
    setOpenError(null)
    if (phoneDirect) {
      const remembered = lastPhoneKeeperSessionRef.current?.scope === chatScope ? lastPhoneKeeperSessionRef.current.id : undefined
      navigatePhoneBack(remembered)
      return
    }
    navigatePhoneBack(undefined)
  }, [navigatePhoneBack, phoneDirect, chatScope])

  // Android hardware/gesture Back: close open phone sheets first; inside a pushed conversation or project detail return cleanly.
  // In Scheme A's top-level direct keeper view, don't trap Back inside `#/chat`.
  useEffect(() => {
    if (!phone || !activePage) return
    if (phoneProfileOpen || phoneWorkersOpen) {
      return registerBackHandler(() => {
        setPhoneProfileOpen(false)
        setPhoneWorkersOpen(false)
        return true
      })
    }
    const hasPushedLayer = phoneDirect ? phoneDirectIsPushed : Boolean(param)
    if (!hasPushedLayer) return
    return registerBackHandler(() => {
      if (deepLinkProject) projectBack()
      else convBack()
      return true
    })
  }, [phone, activePage, phoneProfileOpen, phoneWorkersOpen, phoneDirect, phoneDirectIsPushed, param, deepLinkProject, projectBack, convBack])

  const prefetchPhoneKeeper = (k: PhoneKeeperItem) => {
    if (!liveOn || !hub) return
    if (k.sessionId) prefetchSession(hubKey(hub), k.sessionId)
    else if (k.agent) {
      const latest = findLatestAgentSession(k.agent, sessions)
      if (latest) prefetchSession(hubKey(hub), latest.id)
    }
  }
  const openPhoneKeeper = (k: PhoneKeeperItem) => {
    setShowNavigation(false)
    setUnattachedAgent(null)
    returnProjectIdRef.current = null
    if (k.projectKeeperEntry) {
      const sid = k.sessionId ?? k.project?.botSessionId
      if (sid) {
        go('chat', sid, phoneDirect ? { replace: true } : undefined)
        return
      }
      openProjectKeeper(k.projectKeeperEntry)
      return
    }
    if (k.sessionId) {
      go('chat', k.sessionId, phoneDirect ? { replace: true } : undefined)
      return
    }
    if (k.agent) {
      const latest = findLatestAgentSession(k.agent, sessions)
      if (latest) {
        go('chat', latest.id, phoneDirect ? { replace: true } : undefined)
        return
      }
      quickNew(k.agent)
    }
  }

  const openProjectKeeper = (entry: ProjectKeeperEntry, opts?: { keepTab?: boolean }) => {
    setShowNavigation(false)
    setUnattachedAgent(null)
    returnProjectIdRef.current = null
    if (!phone) {
      if (opts?.keepTab) {
        stayOnProjectsTabRef.current = true
        setLeftTab('projects')
        setRevealProject((cur) => ({ id: entry.project.id, seq: (cur?.seq ?? 0) + 1 }))
      } else {
        stayOnBotsTabRef.current = true
        setLeftTab('bots')
      }
    }
    const targetSessionId = entry.sessionId ?? entry.project.botSessionId
    if (targetSessionId) {
      go('chat', targetSessionId)
      return
    }
    if (entry.botAgent) {
      if (liveOn) {
        createLiveSession(
          {
            deviceId: entry.botAgent.deviceId ?? entry.project.botDeviceId ?? entry.project.deviceId,
            agentId: entry.botAgent.id,
          },
          entry.botAgent,
        )
        return
      }
      quickNew(entry.botAgent)
      return
    }
    go('chat', projectParamOf(entry.project.id))
  }

  const openNewProjectSession = useCallback((project: ProjectView, preferredAgent?: Agent) => {
    const dev = activeDevices.find((d) => d.id === project.deviceId)
    if (dev?.state === 'offline' || project.deviceOnline === false) {
      toast(errText(t, 'E_DEVICE_OFFLINE'), { tone: 'danger' })
      return
    }
    const candidates = ordered.filter((a) => isDeviceExecutionAgent(a, project.deviceId, projectBotIds))
    const explicitPreferred = preferredAgent
      ? candidates.find((a) => a.id === preferredAgent.id)
      : undefined
    const defaultPreferred = project.defaultAgentId
      ? candidates.find((a) => matchesProjectDefaultAgent(a.id, project.defaultAgentId) || a.id === uiAgentId(project.deviceId, project.defaultAgentId!))
      : undefined
    const target = explicitPreferred ?? defaultPreferred ?? candidates[0]
    if (!target) {
      toast(t('projects.modal.noDeviceAgents'), { tone: 'danger' })
      return
    }
    setShowNavigation(false)
    setUnattachedAgent(null)
    if (!phone) {
      setLeftTab('projects')
      setRevealProject((cur) => ({ id: project.id, seq: (cur?.seq ?? 0) + 1 }))
    }
    goChatSession(draftParamOf(target.id, project.id))
  }, [activeDevices, ordered, projectBotIds, phone, setLeftTab, goChatSession, toast, t])
  openNewShortcutRef.current = () => {
    if (selectedSessionProject) {
      openNewProjectSession(selectedSessionProject, selAgentRegistered && selAgent && !isBot(selAgent) ? selAgent : undefined)
      return
    }
    quickNewRef.current(newSessionAgent)
  }

  const openCreateProjectModal = useCallback((enableBot = true) => {
    if (!liveOn) {
      toast(t('chat.soon'))
      return
    }
    setProjectModal({ open: true, mode: 'create', initialEnableBot: enableBot })
  }, [liveOn, toast, t])

  const handleOpenWorkSession = useCallback((sid: string) => {
    setShowNavigation(false)
    setUnattachedAgent(null)
    if (!phone) {
      setLeftTab('projects')
      const target = sessions.find((s) => s.id === sid)
      if (target?.projectId) {
        setRevealProject((cur) => ({ id: target.projectId!, seq: (cur?.seq ?? 0) + 1 }))
      }
    }
    go('chat', sid)
  }, [phone, setLeftTab, sessions, go])

  const handleOpenProjectSessions = useCallback((project: ProjectView) => {
    setShowNavigation(false)
    setUnattachedAgent(null)
    if (!phone) {
      setLeftTab('projects')
      setRevealProject((cur) => ({ id: project.id, seq: (cur?.seq ?? 0) + 1 }))
    }
    const latestChild = sessions
      .filter((s) => s.projectId === project.id && s.state !== 'archived' && s.id !== project.botSessionId && !projectBotIds.has(s.agentId))
      .sort((a, b) => b.lastAt.localeCompare(a.lastAt))[0]
    if (latestChild) {
      go('chat', latestChild.id)
    } else if (phone) {
      go('chat', projectParamOf(project.id))
    }
  }, [phone, setLeftTab, sessions, projectBotIds, go])

  const handleBackToProjectBot = useCallback((project: ProjectView) => {
    setShowNavigation(false)
    setUnattachedAgent(null)
    if (!phone) {
      stayOnProjectsTabRef.current = true
      setLeftTab('projects')
      setRevealProject((cur) => ({ id: project.id, seq: (cur?.seq ?? 0) + 1 }))
    }
    if (project.botSessionId) {
      go('chat', project.botSessionId)
      return
    }
    const botAgent = findProjectBotAgent(project, ordered)
    if (botAgent) {
      const latest = findLatestAgentSession(botAgent, sessions)
      if (latest) { go('chat', latest.id); return }
      quickNew(botAgent)
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phone, setLeftTab, ordered, sessions, go])

  const handlePickWorkAgent = useCallback((agent: Agent) => {
    if (agent.needsLogin || agent.state === 'blocked') {
      setLoginTargetAgent(agent)
      return
    }
    setShowNavigation(false)
    setUnattachedAgent(null)
    const latest = findLatestAgentSession(agent, sessions)
    if (latest) {
      if (latest.id !== selected?.id || draftAgent || deepLinkProject) {
        if (!phone && leftTab === 'bots') stayOnBotsTabRef.current = true
        go('chat', latest.id)
      }
      return
    }
    if (!phone && leftTab === 'bots' && !(isDraft && draftAgent?.id === agent.id && !draftLockedProject)) {
      stayOnBotsTabRef.current = true
    }
    quickNew(agent)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phone, leftTab, sessions, selected?.id, draftAgent, draftLockedProject, deepLinkProject, isDraft, go])

  const handleDirectWorkAgent = useCallback((agent: Agent) => {
    if (agent.needsLogin || agent.state === 'blocked') {
      setLoginTargetAgent(agent)
      return
    }
    if (!phone && !(isDraft && draftAgent?.id === agent.id && !draftLockedProject)) {
      stayOnBotsTabRef.current = true
    }
    quickNew(agent)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phone, isDraft, draftAgent?.id, draftLockedProject])

  const handleQuickDirectSession = useCallback(() => {
    const ready = findReadyLocalWorkAgent(ordered, activeDevices, projectBotIds)
    if (ready) {
      if (!phone && leftTab === 'bots') stayOnBotsTabRef.current = true
      quickNew(ready)
      return
    }
    const hasAnyWork = ordered.some((a) => !isBot(a) && !isProjectBotAgent(a, projectBotIds))
    openDevicesModal(hasAnyWork ? 'list' : 'add')
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ordered, activeDevices, projectBotIds, phone, leftTab, openDevicesModal])

  const handleLaunchModalAgent = useCallback((deviceId: string, agentId: string) => {
    const target = ordered.find(
      (a) => a.id === agentId || a.id === uiAgentId(deviceId, agentId) || (a.deviceId === deviceId && a.id.endsWith(':' + agentId)),
    )
    setDevicesModal((cur) => ({ ...cur, open: false }))
    if (target) {
      if (!phone && (isBot(target) || leftTab === 'bots')) stayOnBotsTabRef.current = true
      quickNew(target)
      return
    }
    if (!phone && leftTab === 'bots') stayOnBotsTabRef.current = true
    goChatSession(draftParamOf(agentId.includes(':') || !deviceId ? agentId : uiAgentId(deviceId, agentId)))
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ordered, phone, leftTab, goChatSession])

  useEffect(() => {
    if (phone || !liveOn || !activePage || !deepLinkProject || byProjectLink || liveProjects.loading || liveSessions.loading) {
      if (!deepLinkProject || byProjectLink) openedProjectLinkRef.current = null
      return
    }
    if (openedProjectLinkRef.current === param) return
    openedProjectLinkRef.current = param ?? null
    if (deepLinkProject.hasBot && deepLinkProject.botAgentId) {
      const bot = ordered.find((a) =>
        a.projectId === deepLinkProject.id
        || a.id === deepLinkProject.botAgentId
        || (deepLinkProject.botDeviceId && a.id === uiAgentId(deepLinkProject.botDeviceId, deepLinkProject.botAgentId!)),
      )
      if (bot) {
        createLiveSession({ deviceId: bot.deviceId ?? deepLinkProject.botDeviceId ?? deepLinkProject.deviceId, agentId: bot.id }, bot)
        return
      }
    }
    openNewProjectSession(deepLinkProject)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phone, liveOn, activePage, param, deepLinkProject?.id, byProjectLink?.id, liveProjects.loading, liveSessions.loading])

  const assignSessionProject = useCallback(async (sessionId: string, projectId: string | null) => {
    if (!liveOn) {
      setDemoSessionProjects((cur) => ({ ...cur, [sessionId]: projectId }))
      toast(t(projectId ? 'projects.menu.movedIn' : 'projects.menu.movedOut'), { tone: 'ok' })
      return
    }
    try {
      await projectsApi.setSessionProject(sessionId, { projectId, pin: projectId ? 'manual' : 'detached' })
      await Promise.all([liveSessions.refresh(), liveProjects.refresh()])
      toast(t(projectId ? 'projects.menu.movedIn' : 'projects.menu.movedOut'), { tone: 'ok' })
    } catch (e) {
      toast(isApiError(e) ? errText(t, e.code, { ...(typeof e.details === 'object' && e.details ? e.details as Record<string, unknown> : {}), scope: 'project' }, e.message) : errText(t, 'E_NETWORK'), { tone: 'danger' })
    }
  }, [liveOn, liveSessions, liveProjects, toast, t])

  const renameProjectById = useCallback(async (project: ProjectView, nextName: string) => {
    if (!liveOn) return
    try {
      await projectsApi.patch(project.id, { name: nextName })
      await liveProjects.refresh()
      toast(t('chat.renamed.toast'))
    } catch (e) {
      toast(isApiError(e) ? errText(t, e.code, { ...(typeof e.details === 'object' && e.details ? e.details as Record<string, unknown> : {}), scope: 'project' }, e.message) : errText(t, 'E_NETWORK'), { tone: 'danger' })
    }
  }, [liveOn, liveProjects, toast, t])

  const confirmArchiveProject = useCallback(async () => {
    const target = archiveProjTarget
    if (!target) return
    if (!liveOn) {
      setDemoArchivedProjIds((cur) => (cur.includes(target.id) ? cur : [...cur, target.id]))
      setArchiveProjTarget(null)
      toast(t('projects.modal.archivedToast', { name: target.name }))
      if (selected?.id === target.botSessionId || selected?.projectId === target.id || projectIdOfParam(param) === target.id || deepLinkProjId === target.id) go('chat')
      return
    }
    try {
      await projectsApi.archive(target.id)
      setArchiveProjTarget(null)
      await Promise.all([liveProjects.refresh(), liveSessions.refresh(), liveAgents.refresh()])
      toast(t('projects.modal.archivedToast', { name: target.name }))
      if (selected?.id === target.botSessionId || selected?.projectId === target.id || projectIdOfParam(param) === target.id || deepLinkProjId === target.id) go('chat')
    } catch (e) {
      toast(isApiError(e) ? errText(t, e.code, { ...(typeof e.details === 'object' && e.details ? e.details as Record<string, unknown> : {}), scope: 'project' }, e.message) : errText(t, 'E_NETWORK'), { tone: 'danger' })
    }
  }, [archiveProjTarget, liveOn, liveProjects, liveSessions, liveAgents, selected?.id, selected?.projectId, param, deepLinkProjId, go, toast, t])

  const confirmDeleteProject = useCallback(async (opts: { deleteSessions: boolean }) => {
    const target = deleteProjTarget
    if (!target || deletingProj) return
    if (!liveOn) {
      const childIds = opts.deleteSessions
        ? sessions
            .filter((s) => s.projectId === target.id && s.id !== target.botSessionId && !s.botId)
            .map((s) => s.id)
        : []
      setDemoDeletedProjIds((cur) => (cur.includes(target.id) ? cur : [...cur, target.id]))
      setDemoArchivedProjIds((cur) => cur.filter((x) => x !== target.id))
      if (childIds.length > 0) {
        setDemoDeletedIds((cur) => [...new Set([...cur, ...childIds])])
        unpinSessionIds(new Set(childIds))
        for (const cid of childIds) deleteChatScrollPosition(makeChatScrollMemoryKey('demo', cid))
      }
      if (target.botSessionId) deleteChatScrollPosition(makeChatScrollMemoryKey('demo', target.botSessionId))
      setDeleteProjTarget(null)
      toast(t('projects.modal.deletedToast', { name: target.name }), { tone: 'ok' })
      if (
        selected?.id === target.botSessionId
        || selected?.projectId === target.id
        || (selected && childIds.includes(selected.id))
        || projectIdOfParam(param) === target.id
        || deepLinkProjId === target.id
      ) {
        go('chat')
      }
      return
    }
    setDeletingProj(true)
    try {
      const res = await projectsApi.remove(target.id, { deleteSessions: opts.deleteSessions })
      setDeleteProjTarget(null)
      removeCachedProject(target.id)
      if (target.botAgentId) removeCachedBotAgent(target.botAgentId, target.botDeviceId)
      const dropIds = new Set<string>(res.deletedSessionIds)
      if (target.botSessionId) dropIds.add(target.botSessionId)
      const curHub = getHub()
      if (curHub && dropIds.size > 0) {
        const hk = hubKey(curHub)
        const persistKey = `live:${stableHubKey(curHub)}:sessions`
        for (const sid of dropIds) {
          removeCachedSession(hk, sid, persistKey)
          storeDropSession(hk, sid)
        }
      }
      if (dropIds.size > 0) {
        setHydratedSessions((cur) => {
          let changed = false
          const next: Record<string, Session> = {}
          for (const [k, s] of Object.entries(cur)) {
            if (dropIds.has(k) || dropIds.has(s.id)) {
              changed = true
              continue
            }
            next[k] = s
          }
          return changed ? next : cur
        })
        unpinSessionIds(dropIds)
      }
      await Promise.all([liveProjects.refresh(), liveSessions.refresh(), liveAgents.refresh()]).catch(() => undefined)
      toast(t('projects.modal.deletedToast', { name: target.name }), { tone: 'ok' })
      if (
        selected?.id === target.botSessionId
        || selected?.projectId === target.id
        || (selected && dropIds.has(selected.id))
        || projectIdOfParam(param) === target.id
        || deepLinkProjId === target.id
      ) {
        go('chat')
      }
    } catch (e) {
      toast(isApiError(e) ? errText(t, e.code, { ...(typeof e.details === 'object' && e.details ? e.details as Record<string, unknown> : {}), scope: 'project' }, e.message) : errText(t, 'E_NETWORK'), { tone: 'danger' })
    } finally {
      setDeletingProj(false)
    }
  }, [deleteProjTarget, deletingProj, liveOn, sessions, unpinSessionIds, liveProjects, liveSessions, liveAgents, selected, param, deepLinkProjId, go, toast, t])

  const restoreProjectById = useCallback(async (project: ProjectView) => {
    if (!liveOn) {
      setDemoArchivedProjIds((cur) => cur.filter((id) => id !== project.id))
      toast(t('projects.modal.restoredToast', { name: project.name }), { tone: 'ok' })
      return
    }
    try {
      await projectsApi.patch(project.id, { status: 'active' })
      await Promise.all([liveProjects.refresh(), liveSessions.refresh(), liveAgents.refresh()])
      toast(t('projects.modal.restoredToast', { name: project.name }), { tone: 'ok' })
    } catch (e) {
      toast(isApiError(e) ? errText(t, e.code, { ...(typeof e.details === 'object' && e.details ? e.details as Record<string, unknown> : {}), scope: 'project' }, e.message) : errText(t, 'E_NETWORK'), { tone: 'danger' })
    }
  }, [liveOn, liveProjects, liveSessions, liveAgents, toast, t])

  const openBotSettings = useCallback((agent: Agent, initialTab: BotSettingsTab = 'general', proj?: { id: string; name: string } | null) => {
    const ownerProj = proj ?? (agent.projectId ? allProjects.find((p) => p.id === agent.projectId) : undefined)
    setBotSettingsTarget({
      agent,
      initialTab,
      project: ownerProj ? { id: ownerProj.id, name: ownerProj.name } : null,
    })
  }, [allProjects])

  const toggleBotStatus = useCallback(async (agent: Agent) => {
    const nextStatus = agent.botStatus === 'disabled' ? 'active' : 'disabled'
    if (!liveOn) {
      updateDemoAgent(agent.id, { botStatus: nextStatus, state: nextStatus === 'disabled' ? 'offline' : 'idle' })
      toast(t(nextStatus === 'disabled' ? 'botSettings.toast.disabled' : 'botSettings.toast.enabled', { name: agent.name }), { tone: 'ok' })
      return
    }
    try {
      await updateBotRegistry(botRegistryIdOf(agent), { status: nextStatus })
      await Promise.all([liveAgents.refresh(), liveSessions.refresh()])
      toast(t(nextStatus === 'disabled' ? 'botSettings.toast.disabled' : 'botSettings.toast.enabled', { name: agent.name }), { tone: 'ok' })
    } catch (e) {
      toast(isApiError(e) ? errText(t, e.code, e.details, e.message) : errText(t, 'E_NETWORK'), { tone: 'danger' })
    }
  }, [liveOn, updateDemoAgent, liveAgents, liveSessions, toast, t])

  const draftKey = draftAgent ? draftAgent.id + (draftLockedProject ? ':' + draftLockedProject.id : '') : ''
  const activeDraftProjectId = isDraft
    ? (draftTargetProject?.key === draftKey ? draftTargetProject.projectId : (draftLockedProject?.id ?? null))
    : null
  const draftSwitchableAgents = useMemo(
    () => ordered.filter((a) => !isBot(a) && !isBuiltinWorkerBot(a) && !isProjectBotAgent(a, projectBotIds) && (!liveOn || Boolean(a.deviceId))),
    [ordered, projectBotIds, liveOn],
  )
  const handleSwitchDraftAgent = useCallback((nextAgent: Agent, carry: DraftAgentSwitchCarry) => {
    setDraftSwitchCarry({
      ...carry,
      sourceParam: paramRef.current,
      targetAgentId: nextAgent.id,
      ...(carry.matchedProjectId ? { targetProjectId: carry.matchedProjectId } : {}),
    })
    go('chat', draftParamOf(nextAgent.id, carry.matchedProjectId), { replace: true })
  }, [go])
  const carryForDraft = draftAgent
    && draftSwitchCarry?.targetAgentId === draftAgent.id
    && (draftSwitchCarry.targetProjectId ?? undefined) === (draftLockedProject?.id ?? undefined)
    ? draftSwitchCarry
    : undefined
  const retryForDraft = draftAgent && draftRetry?.agentId === draftAgent.id && (draftRetry.projectId ?? undefined) === (draftLockedProject?.id ?? undefined) ? draftRetry : undefined
  const draftEl = draftAgent ? (
        <DraftSession
          key={draftKey}
          agent={draftAgent}
          availableAgents={draftSwitchableAgents}
          projects={projects}
          lockedProject={draftLockedProject}
          initialText={retryForDraft?.text ?? carryForDraft?.text}
          initialAttachments={retryForDraft?.attachments ?? carryForDraft?.attachments}
          initialCwd={retryForDraft?.cwd ?? carryForDraft?.cwd}
          initialPermissionMode={retryForDraft?.permissionMode}
          initialModel={retryForDraft?.model}
          initialEffort={retryForDraft?.effort}
          initialPlanMode={retryForDraft?.planMode}
          initialModeId={retryForDraft?.modeId}
          onSelectAgent={handleSwitchDraftAgent}
          onTargetProjectChange={(pid) => {
            setDraftTargetProject((cur) => (cur?.key === draftKey && cur.projectId === pid ? cur : { key: draftKey, projectId: pid }))
          }}
          onStart={(start, firstMessage, attachments) => startFromDraft(draftAgent, start, firstMessage, attachments)}
          onAgentsChanged={() => { void liveAgents.refresh() }} />
  ) : null
  const confirmDisableKeeper = useCallback(async () => {
    const target = disableKeeperTarget
    if (!target || !liveOn) return
    try {
      await projectsApi.configureBot(target.id, { enabled: false })
      setDisableKeeperTarget(null)
      await Promise.all([liveProjects.refresh(), liveSessions.refresh(), liveAgents.refresh()])
      toast(t('chat.ctx.disableKeeperDone'), { tone: 'ok' })
      if (selected?.id === target.botSessionId) go('chat')
    } catch (e) {
      toast(isApiError(e) ? errText(t, e.code, { ...(typeof e.details === 'object' && e.details ? e.details as Record<string, unknown> : {}), scope: 'project' }, e.message) : errText(t, 'E_NETWORK'), { tone: 'danger' })
    }
  }, [disableKeeperTarget, liveOn, liveProjects, liveSessions, liveAgents, selected?.id, go, toast, t])

  const confirmDeleteBot = useCallback(async () => {
    const target = deleteBotTarget
    if (!target || !liveOn) return
    try {
      const wireId = target.botId || mcpWireAgentId(target)
      // Only pass `deviceId` when it is the bot's own runtime declaration (never a rebound CLI host where `hostAgentId !== wireId`).
      const sendDeviceId = Boolean(target.deviceId) && (!target.hostAgentId || target.hostAgentId === wireId)
      await hubClient.delete(`/api/v1/bots/${encodeURIComponent(wireId)}`, {
        query: sendDeviceId && target.deviceId ? { deviceId: target.deviceId } : undefined,
        timeoutMs: 45_000,
      })
      setDeleteBotTarget(null)
      removeCachedBotAgent(wireId, target.deviceId)
      dropBotScrollMemory(getHub(), target, wireId, sessions, selected)
      setHydratedSessions((cur) => {
        let changed = false
        const next: Record<string, Session> = {}
        for (const [k, s] of Object.entries(cur)) {
          if (s.agentId === target.id || s.botId === wireId || (target.primarySessionId && s.id === target.primarySessionId)) {
            changed = true
            continue
          }
          next[k] = s
        }
        return changed ? next : cur
      })
      await Promise.all([liveAgents.refresh(), liveSessions.refresh()])
      toast(t('chat.bot.deleted'), { tone: 'ok' })
      if (selected && (selected.agentId === target.id || selected.botId === wireId || (target.primarySessionId && selected.id === target.primarySessionId))) {
        go('chat')
      }
    } catch (e) {
      toast(isApiError(e) ? errText(t, e.code, e.details, e.message) : errText(t, 'E_INTERNAL'), { tone: 'danger' })
    }
  }, [deleteBotTarget, liveOn, liveAgents, liveSessions, sessions, selected, go, toast, t])

  const canDisconnectWorkAgentFn = useCallback((agent: Agent) => {
    if (!liveOn) return false
    return canDisconnectWorkAgent(agent, {
      localDeviceId,
      hasLocalDisconnect: typeof window !== 'undefined' && Boolean(window.aaSetup?.disconnectAgent),
      relayDeviceIds,
      hasRemoteDisconnect: typeof window !== 'undefined' && Boolean(window.aaRemote),
    }) !== null
  }, [liveOn, localDeviceId, relayDeviceIds])

  const confirmDisconnectWorkAgent = useCallback(async () => {
    const target = disconnectWorkAgentTarget
    if (!target) return
    const scope = canDisconnectWorkAgent(target, {
      localDeviceId,
      hasLocalDisconnect: typeof window !== 'undefined' && Boolean(window.aaSetup?.disconnectAgent),
      relayDeviceIds,
      hasRemoteDisconnect: typeof window !== 'undefined' && Boolean(window.aaRemote),
    })
    const engine = target.id.includes(':') ? target.id.slice(target.id.indexOf(':') + 1) : target.id
    try {
      if (scope === 'remote' && window.aaRemote && target.deviceId) {
        const relay = sshRelays.find((r) => r.deviceId === target.deviceId)
        if (!relay) {
          toast(t('chat.agent.disconnect.unavailable'), { tone: 'danger' })
          setDisconnectWorkAgentTarget(null)
          return
        }
        if (window.aaRemote.disconnectAgent) {
          await setupValue(window.aaRemote.disconnectAgent({ id: relay.id, agentId: engine }))
        } else {
          const remaining = (relay.agents ?? []).filter((id) => id !== engine)
          if (remaining.length > 0) {
            await setupValue(window.aaRemote.update({ id: relay.id, patch: { agents: remaining } }))
          } else {
            await setupValue(window.aaRemote.remove({ id: relay.id }))
          }
        }
        setDisconnectWorkAgentTarget(null)
        const updatedRelays = await setupValue(window.aaRemote.list()).catch(() => sshRelays)
        setSshRelays(updatedRelays)
        await Promise.all([liveAgents.refresh(), liveDevices.refresh()])
        toast(t('chat.agent.disconnected'), { tone: 'ok' })
        return
      }
      if (scope !== 'local' || !window.aaSetup?.disconnectAgent) {
        toast(t('chat.agent.disconnect.unavailable'), { tone: 'danger' })
        setDisconnectWorkAgentTarget(null)
        return
      }
      await setupValue(window.aaSetup.disconnectAgent({ id: engine }))
      setDisconnectWorkAgentTarget(null)
      await Promise.all([liveAgents.refresh(), liveDevices.refresh()])
      toast(t('chat.agent.disconnected'), { tone: 'ok' })
    } catch (e) {
      toast(isApiError(e) ? errText(t, e.code, e.details, e.message) : errText(t, 'E_INTERNAL'), { tone: 'danger' })
    }
  }, [disconnectWorkAgentTarget, localDeviceId, relayDeviceIds, sshRelays, liveAgents, liveDevices, toast, t])

  const stopSidebarSession = useCallback(async (sid: string) => {
    const targetSess = sessions.find((s) => s.id === sid)
    const targetAgent = targetSess ? ordered.find((a) => a.id === targetSess.agentId) : undefined
    const isBotTarget = Boolean(targetAgent && (isBot(targetAgent) || isProjectBotAgent(targetAgent, projectBotIds)))
    const isBotDispatchedTarget = Boolean(targetSess && !isBotTarget && (targetSess.startedBy === 'chief' || Boolean(targetSess.taskId)))
    if (liveOn) {
      try {
        const res = await stopSessionHuman(sid, { dropQueue: false })
        void liveSessions.refresh()
        toast(
          (!isBotTarget && (isBotDispatchedTarget || (res.pausedTaskIds?.length ?? 0) > 0))
            ? t('wb.humanStop.toast')
            : t('cx.notice.stopped'),
        )
      } catch (e) {
        toast(apiErrorText(t, e), { tone: 'danger' })
      }
      return
    }
    runs.stop(sid)
    stopSession(sid)
    setCreated((cur) => cur.map((s) => (s.id === sid ? { ...s, state: 'idle' } : s)))
    toast(isBotDispatchedTarget ? t('wb.humanStop.toast') : t('cx.notice.stopped'))
  }, [liveOn, liveSessions, ordered, projectBotIds, runs, sessions, stopSession, toast, t])

  const openBotInfoPanel = useCallback((agent: Agent) => {
    setShowNavigation(false)
    setUnattachedAgent(null)
    const latest = findLatestAgentSession(agent, sessions)
    const targetId = latest?.id ?? agent.id
    if (latest) go('chat', latest.id)
    else quickNew(agent)
    setBotInfoOpenReq((cur) => ({ targetId, seq: (cur?.seq ?? 0) + 1 }))
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessions, go])

  const openKeeperInfoPanel = useCallback((entry: ProjectKeeperEntry) => {
    setShowNavigation(false)
    setUnattachedAgent(null)
    openProjectKeeper(entry)
    const targetId = entry.sessionId ?? entry.project.botSessionId ?? entry.botAgent?.id ?? entry.project.id
    setBotInfoOpenReq((cur) => ({ targetId, seq: (cur?.seq ?? 0) + 1 }))
  }, [openProjectKeeper])

  const recheckWorkAgent = useCallback(async (agent: Agent) => {
    if (!liveOn) return
    try {
      await recheckAgentAuth(agent.id, agent.deviceId)
      await Promise.all([liveAgents.refresh(), liveDevices.refresh()])
      toast(t('chat.ctx.workRecheckDone'), { tone: 'ok' })
    } catch (e) {
      toast(apiErrorText(t, e), { tone: 'danger' })
    }
  }, [liveOn, liveAgents, liveDevices, toast, t])

  const canUnarchiveSession = useCallback((s: Session) => {
    return s.state === 'archived' && !s.botId
  }, [])

  const convEl = selected && selAgent ? (
        <PaneErrorBoundary
          resetKey={selected.id}
          title={t('chat.renderError.title')}
          body={t('chat.renderError.body')}
          retryLabel={t('common.retry')}
        >
        <Conversation key={selected.id} session={selected} agent={selAgent} allAgents={ordered} allDevices={activeDevices} sessions={sessions} projects={projects} projectBotIds={projectBotIds} base={baseMsgs} runs={runs} loading={loading} phone={phone}
          scrollTarget={routeScrollTarget}
          onConsumeScrollTarget={handleConsumeScrollTarget}
          initialPendingSend={draftPendingSend?.sid === selected.id ? { text: draftPendingSend.text, attachments: draftPendingSend.attachments, at: draftPendingSend.at, ...(draftPendingSend.inputId ? { inputId: draftPendingSend.inputId } : {}) } : undefined}
          pendingOpen={createdPending?.id === selected.id}
          abortSendAt={draftAbort?.sid === selected.id ? draftAbort.at : undefined}
          openInfoSeq={botInfoOpenReq && (botInfoOpenReq.targetId === selected.id || botInfoOpenReq.targetId === selAgent.id || botInfoOpenReq.targetId === selected.projectId) ? botInfoOpenReq.seq : 0}
          canUnarchive={canUnarchiveSession(selected)}
          onUnarchive={() => unarchiveSessionById(selected.id)}
          onNew={() => {
            if (selectedSessionProject) {
              openNewProjectSession(selectedSessionProject, selAgentRegistered && !isBot(selAgent) ? selAgent : undefined)
              return
            }
            quickNew(selAgentRegistered ? selAgent : newSessionAgent)
          }}
          onNewProjectSession={openNewProjectSession}
          onOpenProjectSettings={(p) => setProjectModal({ open: true, mode: 'edit', project: p })}
          onEditBot={(tab) => openBotSettings(selAgent, tab)}
          onOpenWorkSession={handleOpenWorkSession}
          onOpenProjectSessions={handleOpenProjectSessions}
          onBackToProjectBot={handleBackToProjectBot}
          onOpenDevicesModal={openDevicesModal}
          onCreateProject={() => openCreateProjectModal(true)}
          onConfigureChiefModel={handleConfigureChiefModel}
          canOpenChiefQuickApi={canOpenChiefQuickApi}
          readyChiefLocalAgents={readyChiefLocalAgents}
          activatingChiefKey={activatingChiefKey}
          onUseLocalChief={handleUseLocalChief}
          onCwd={(cwd) => {
            void patchSession(selected.id, { cwd, noProject: false, whenIdle: true })
              .then((res) => {
                if (res.deferred) toast(deferredConfigToastText(t, { cwd, noProject: false }, res.pendingConfig))
                else void liveSessions.refresh()
              })
              .catch((e) => toast(apiErrorText(t, e), { tone: 'danger' }))
          }}
          onRename={(title) => {
            if (liveOn) void patchSession(selected.id, { title }).then(() => { void liveSessions.refresh() }).catch((e) => toast(apiErrorText(t, e), { tone: 'danger' }))
            else setCreated((c) => c.map((s) => (s.id === selected.id ? { ...s, title } : s)))
          }}
          onSessionsChanged={() => { void liveSessions.refresh(); void liveAgents.refresh() }}
          go={go}
          onTitle={(title) => setCreated((c) => c.map((s) => (s.id === selected.id && isUntitled(s.title) ? { ...s, title } : s)))}
          onStopExternal={() => { stopSession(selected.id); setCreated((current) => current.map((s) => s.id === selected.id ? { ...s, state: 'idle' } : s)) }}
          onResult={(id, text, on) => { runs.markResult(selected.id, id, on); storeMarkResult(selected.id, { id, text }, on) }}
          onResizeInspector={panes.startInspectorDrag}
          onForkMessage={(at, seq) => {
            if (selAgentRegistered) void forkSession(selected, selAgent, at, seq)
            else toast(t('chat.fork.unsupported'), { tone: 'danger' })
          }}
          onStatusChange={phone ? (state, workingMode) => setConvStatus((cur) => (cur?.sid === selected.id && cur.state === state && cur.workingMode === workingMode ? cur : { sid: selected.id, state, ...(workingMode ? { workingMode } : {}) })) : undefined}
          onPhoneFilesChange={phone ? handlePhoneFilesChange : undefined}
          phoneOpenFilesSeq={phone && phoneFilesOpenReq.sid === selected.id ? phoneFilesOpenReq.seq : 0}
          onPhoneOwnershipChange={phone ? handlePhoneOwnershipChange : undefined}
          phoneOpenOwnershipSeq={phone && phoneOwnershipOpenReq.sid === selected.id ? phoneOwnershipOpenReq.seq : 0}
          phoneOpenOptionsSeq={phone && phoneOptsOpenReq.sid === selected.id ? phoneOptsOpenReq.seq : 0}
          onArchive={() => void archiveSelected()} />
        </PaneErrorBoundary>
  ) : null
  const botCreate = <BotCreate open={botOpen} onClose={() => setBotOpen(false)} go={go}
    onImportSessions={liveOn ? (opts) => openImportModal(opts) : undefined}
    onCreated={async () => { await Promise.all([liveAgents.refresh(), liveSessions.refresh()]) }} />
  const botSettingsModalEl = (
    <BotSettingsModal
      open={Boolean(botSettingsTarget)}
      agent={botSettingsTarget?.agent ?? null}
      initialTab={botSettingsTarget?.initialTab ?? 'general'}
      live={liveOn}
      allAgents={ordered}
      project={botSettingsTarget?.project ?? null}
      onOpenProjectSettings={(pid) => {
        const p = allProjects.find((x) => x.id === pid)
        if (p) setProjectModal({ open: true, mode: 'edit', project: p })
      }}
      onOpenMcpSettings={() => go('settings', 'mcp')}
      onClose={() => setBotSettingsTarget(null)}
      onUpdated={async () => {
        if (liveOn) {
          await Promise.all([liveAgents.refresh(), liveSessions.refresh(), liveProjects.refresh()]).catch(() => undefined)
        }
      }}
    />
  )
  const phoneCtxMenuEl = (
    <ContextMenu
      open={Boolean(phoneCtxMenu)}
      anchor={null}
      mode="sheet"
      title={phoneCtxMenu?.title}
      subtitle={phoneCtxMenu?.subtitle}
      testId={phoneCtxMenu?.testId ?? 'phone-action-sheet'}
      items={phoneCtxMenu?.items ?? []}
      onClose={() => setPhoneCtxMenu(null)}
    />
  )
  const phoneRenameDialogEl = phoneRenameSession ? (
    <Overlay
      open={true}
      onClose={() => setPhoneRenameSession(null)}
      title={t('chat.menu.rename')}
    >
      <form
        className="stack gap-3"
        onSubmit={(e) => {
          e.preventDefault()
          const next = phoneRenameSession.title.trim()
          if (next) void renameSession(phoneRenameSession.id, next)
          setPhoneRenameSession(null)
        }}
      >
        <input
          className="input"
          autoFocus
          value={phoneRenameSession.title}
          placeholder={t('chat.new.namePh')}
          aria-label={t('chat.rename.title')}
          onChange={(e) => setPhoneRenameSession((cur) => (cur ? { ...cur, title: e.target.value } : null))}
          onKeyDown={(e) => { if (isImeEvent(e)) e.stopPropagation() }}
        />
        <div className="row gap-2" style={{ justifyContent: 'flex-end' }}>
          <Button type="button" variant="ghost" onClick={() => setPhoneRenameSession(null)}>{t('common.cancel')}</Button>
          <Button type="submit" variant="primary" disabled={!phoneRenameSession.title.trim()}>{t('common.save')}</Button>
        </div>
      </form>
    </Overlay>
  ) : null
  const projectModalEl = liveOn ? (
    <ProjectModal
      open={projectModal.open}
      mode={projectModal.mode}
      project={projectModal.project}
      initialEnableBot={projectModal.initialEnableBot}
      onClose={() => setProjectModal((cur) => ({ ...cur, open: false }))}
      onOpenDoc={(path) => {
        setProjectModal((cur) => ({ ...cur, open: false }))
        go('docs', path)
      }}
      onCreated={async (p) => {
        await Promise.all([liveProjects.refresh(), liveSessions.refresh(), liveAgents.refresh()])
        if (p.hasBot && p.botSessionId) {
          if (!phone) setLeftTab('bots')
          go('chat', p.botSessionId)
        } else if (phone) {
          go('chat', projectParamOf(p.id))
        }
      }}
      onUpdated={async () => {
        await Promise.all([liveProjects.refresh(), liveSessions.refresh(), liveAgents.refresh()])
      }}
      onArchived={async (pid) => {
        await Promise.all([liveProjects.refresh(), liveSessions.refresh(), liveAgents.refresh()])
        if (selected?.projectId === pid || selected?.id === projectModal.project?.botSessionId || projectIdOfParam(param) === pid || deepLinkProjId === pid) go('chat')
      }}
      onDeleted={async (pid, deletedSessionIds = []) => {
        const dropIds = new Set<string>(deletedSessionIds)
        if (projectModal.project?.botSessionId) dropIds.add(projectModal.project.botSessionId)
        if (dropIds.size > 0) {
          setHydratedSessions((cur) => {
            let changed = false
            const next: Record<string, Session> = {}
            for (const [k, s] of Object.entries(cur)) {
              if (dropIds.has(k) || dropIds.has(s.id)) { changed = true; continue }
              next[k] = s
            }
            return changed ? next : cur
          })
          unpinSessionIds(dropIds)
        }
        await Promise.all([liveProjects.refresh(), liveSessions.refresh(), liveAgents.refresh()]).catch(() => undefined)
        if (selected?.projectId === pid || selected?.id === projectModal.project?.botSessionId || (selected && dropIds.has(selected.id)) || projectIdOfParam(param) === pid || deepLinkProjId === pid) go('chat')
      }}
    />
  ) : null
  const devicesModalEl = (
    <DevicesAgentsModal
      open={devicesModal.open}
      initialTab={devicesModal.tab}
      onClose={() => setDevicesModal((cur) => ({ ...cur, open: false }))}
      onLaunchAgent={handleLaunchModalAgent}
      onAgentsChanged={() => {
        if (liveOn) void Promise.all([liveAgents.refresh(), liveDevices.refresh(), liveSessions.refresh()])
      }}
    />
  )
  const loginModalDeviceOnline = loginTargetAgent?.deviceId
    ? activeDevices.find((d) => d.id === loginTargetAgent.deviceId)?.state !== 'offline'
    : true
  const loginModalEl = (
    <AgentLoginModal
      open={loginTargetAgent !== null}
      agent={loginTargetAgent}
      deviceOnline={online && loginModalDeviceOnline}
      onClose={() => setLoginTargetAgent(null)}
      onAuthenticated={async () => {
        if (liveOn) await Promise.all([liveAgents.refresh(), liveDevices.refresh()])
      }}
    />
  )
  const chiefApiModalEl = canOpenChiefQuickApi ? (
    <QuickApiModal
      open={chiefApiOpen}
      title={t('chat.chief.quickApiTitle')}
      subtitle={t('chat.chief.quickApiSub')}
      submitLabel={t('chat.chief.quickApiSubmit')}
      onClose={() => setChiefApiOpen(false)}
      onReadyApi={() => {
        setChiefApiOpen(false)
        toast(t('chat.chief.modelActivatedToast'), { tone: 'ok' })
        if (liveOn) {
          void Promise.all([liveAgents.refresh(), liveSessions.refresh(), liveDevices.refresh()])
        }
      }}
    />
  ) : null
  const archiveProjDialog = archiveProjTarget ? (
    <ConfirmDialog
      open={true}
      danger
      title={t('projects.archive.title', { name: archiveProjTarget.name })}
      body={t('projects.archive.body', { name: archiveProjTarget.name })}
      confirmLabel={t('projects.menu.archive')}
      onConfirm={() => void confirmArchiveProject()}
      onClose={() => setArchiveProjTarget(null)}
    />
  ) : null
  const deleteProjChildCount = useMemo(() => {
    if (!deleteProjTarget) return 0
    return sessions.filter(
      (s) => s.projectId === deleteProjTarget.id && s.id !== deleteProjTarget.botSessionId && !s.botId,
    ).length
  }, [deleteProjTarget, sessions])
  const deleteProjDialog = deleteProjTarget ? (
    <DeleteProjectDialog
      open={true}
      project={deleteProjTarget}
      childSessionCount={deleteProjChildCount}
      busy={deletingProj}
      onConfirm={(opts) => void confirmDeleteProject(opts)}
      onClose={() => { if (!deletingProj) setDeleteProjTarget(null) }}
    />
  ) : null
  const deleteSessionDialog = deleteSessionTarget ? (() => {
    const isRunning = deleteSessionTarget.state === 'running'
      || deleteSessionTarget.state === 'waiting_user'
      || deleteSessionTarget.state === 'queued'
    const label = sessionTitle(deleteSessionTarget.title, t)
    return (
      <ConfirmDialog
        open={true}
        danger
        title={t('chat.delete.title', { title: label })}
        body={t(isRunning ? 'chat.delete.bodyRunning' : 'chat.delete.body')}
        confirmLabel={t('chat.delete.confirm')}
        onConfirm={() => void confirmDeleteSession()}
        onClose={() => setDeleteSessionTarget(null)}
      />
    )
  })() : null
  const disableKeeperDialog = disableKeeperTarget ? (
    <ConfirmDialog
      open={true}
      danger
      title={t('chat.ctx.disableKeeperTitle', { name: disableKeeperTarget.name })}
      body={t('chat.ctx.disableKeeperBody')}
      confirmLabel={t('chat.ctx.disableKeeper')}
      onConfirm={() => void confirmDisableKeeper()}
      onClose={() => setDisableKeeperTarget(null)}
    />
  ) : null
  const deleteBotDialog = deleteBotTarget ? (
    <ConfirmDialog
      open={true}
      danger
      title={t('chat.ctx.deleteBotTitle', { name: deleteBotTarget.name })}
      body={t('chat.ctx.deleteBotBody')}
      confirmLabel={t('chat.ctx.deleteBot')}
      onConfirm={() => void confirmDeleteBot()}
      onClose={() => setDeleteBotTarget(null)}
    />
  ) : null
  const disconnectWorkAgentDialog = disconnectWorkAgentTarget ? (
    <ConfirmDialog
      open={true}
      danger
      title={t('chat.ctx.workDisconnectTitle', { name: disconnectWorkAgentTarget.name })}
      body={t('chat.ctx.workDisconnectBody')}
      confirmLabel={t('chat.ctx.workDisconnect')}
      onConfirm={() => void confirmDisconnectWorkAgent()}
      onClose={() => setDisconnectWorkAgentTarget(null)}
    />
  ) : null
  const importModal = liveOn ? (
    <ImportSessionModal
      open={importOpen}
      initialDeviceId={importLaunch.deviceId}
      initialAgentId={importLaunch.agentId}
      afterAgentConnect={importLaunch.afterAgentConnect}
      onClose={() => { setImportOpen(false); setImportLaunch({}) }}
      onImported={(sid) => {
        void Promise.all([liveSessions.refresh(), liveProjects.refresh()]).then(async () => {
          if (hub) await ensureSnapshot(hubKey(hub), sid).catch(() => undefined)
          go('chat', sid)
        })
      }}
      onBatchImported={(sids) => {
        void Promise.all([liveSessions.refresh(), liveProjects.refresh()]).then(async () => {
          if (hub && sids[0]) await ensureSnapshot(hubKey(hub), sids[0]).catch(() => undefined)
          if (sids[0]) go('chat', sids[0])
        })
      }}
    />
  ) : null

  /* Phone: two user-selectable keeper-first layouts (`Settings → Appearance`):
   *  - Scheme A ("direct", default): top horizontal keeper switcher + direct continuous chat + 4-tab bar (Keepers · Inbox · Today · More).
   *    Secondary CLI terminals / drafts / plain project details push full-screen over it.
   *  - Scheme C ("roster"): clean pinned Chief + Project Keepers list + collapsed backstage drawer; tapping a keeper pushes full-screen. */
  if (phone && phoneKeepersModel) {
    const pushedProject = deepLinkProject
    const pushed = inView && (isDraft ? draftEl : convEl)
    const orphanParam = Boolean(param && !pushedProject && !pushed)
    const retryConnection = () => {
      if (liveOn) {
        clientStream().kick()
        void Promise.all([liveSessions.refresh(), liveAgents.refresh(), liveDevices.refresh(), liveProjects.refresh()])
      }
    }
    const retryOrphanParam = () => {
      setOpenError(null)
      autoOpenedChiefRef.current = null
      refreshedParamRef.current = null
      retryConnection()
      if (liveOn && superAgent?.deviceId && (!param || param === CHIEF_SESSION || param === superAgent.id)) {
        createLiveSession({ deviceId: superAgent.deviceId, agentId: superAgent.id }, superAgent)
      }
    }
    const orphanBusy = creating || loading || (liveOn && (liveSessions.refreshing || liveAgents.loading || liveProjects.loading))
    const streamDown = liveOn && (!online || clientStream().displayState === 'offline' || clientStream().displayState === 'auth')
    const orphanErr = openError
      ?? (liveOn && liveSessions.error ? errText(t, liveSessions.error.code, liveSessions.error.details, liveSessions.error.message) : null)
      ?? (liveOn && liveProjects.error && deepLinkProjId ? errText(t, liveProjects.error.code, liveProjects.error.details, liveProjects.error.message) : null)
      ?? (streamDown ? t('live.conn.offline.hint') : null)
    const activeSessionProject =
      (activeDraftProjectId ? projects.find((p) => p.id === activeDraftProjectId && p.status !== 'archived') : undefined)
      ?? (selected?.projectId ? projects.find((p) => p.id === selected.projectId && p.status !== 'archived') : undefined)
      ?? (selected ? projects.find((p) => p.status !== 'archived' && p.botSessionId === selected.id) : undefined)

    const projectChildSessions = pushedProject
      ? sessions
          .filter((s) => s.projectId === pushedProject.id && s.state !== 'archived' && !projectBotIds.has(s.agentId) && s.id !== pushedProject.botSessionId)
          .sort((a, b) => b.lastAt.localeCompare(a.lastAt))
      : []
    const pushedProjectBotAgent = pushedProject?.hasBot && pushedProject.botAgentId
      ? ordered.find((a) =>
          a.projectId === pushedProject.id
          || a.id === pushedProject.botAgentId
          || (pushedProject.botDeviceId ? a.id === uiAgentId(pushedProject.botDeviceId, pushedProject.botAgentId!) : false),
        )
      : undefined
    const pushedProjectBotSession = pushedProject?.botSessionId
      ? sessions.find((s) => s.id === pushedProject.botSessionId)
      : undefined
    const pushedProjectDeviceOnline = pushedProject
      ? (pushedProject.deviceOnline !== false && devices.find((d) => d.id === pushedProject.deviceId)?.state !== 'offline')
      : true
    const activePhoneState: 'running' | 'waiting_user' | 'idle' | undefined = !isDraft && selected
      ? (convStatus?.sid === selected.id
          ? convStatus.state
          : (selected.state === 'waiting_user' || (selected.pendingCount ?? 0) > 0)
            ? 'waiting_user'
            : (selected.state === 'running' || runs.live.includes(selected.id))
              ? 'running'
              : 'idle')
      : undefined
    const activePhoneWorkingMode: WorkingMode | undefined = !isDraft && selected
      ? (convStatus?.sid === selected.id ? convStatus.workingMode : selected.workingMode)
      : undefined

    const handleCreateProject = () => {
      if (!liveOn) { toast(t('chat.soon')); return }
      setProjectModal({ open: true, mode: 'create' })
    }
    const handlePickDeviceAgent = (agent: Agent) => {
      setUnattachedAgent(null)
      returnProjectIdRef.current = null
      const latest = findLatestAgentSession(agent, sessions)
      if (latest) { go('chat', latest.id); return }
      quickNew(agent)
    }
    const handlePickWorkerSession = (sid: string) => {
      setUnattachedAgent(null)
      returnProjectIdRef.current = null
      go('chat', sid)
    }
    const handlePickPlainProject = (pid: string) => {
      setUnattachedAgent(null)
      returnProjectIdRef.current = null
      go('chat', projectParamOf(pid))
    }

    const openPhoneKeeperMenu = (k: PhoneKeeperItem) => {
      const targetAgent = k.agent
      const isChiefItem = k.kind === 'chief'
      const proj = k.project
      const items: ContextMenuEntry[] = [
        {
          id: 'open-chat',
          label: t('chat.ctx.openChat'),
          icon: <MessageCircle size={15} aria-hidden />,
          onSelect: () => openPhoneKeeper(k),
        },
      ]
      if (targetAgent) {
        items.push({
          id: 'bot-config',
          label: t(isChiefItem ? 'botSettings.configChiefBtn' : proj ? 'botSettings.configKeeperBtn' : 'botSettings.configBtn'),
          icon: <SlidersHorizontal size={15} aria-hidden />,
          onSelect: () => openBotSettings(targetAgent, 'general', proj ? { id: proj.id, name: proj.name } : null),
        })
      }
      if (proj) {
        items.push(
          { kind: 'separator' },
          {
            id: 'new-project-session',
            label: t('projects.menu.newSession'),
            icon: <Plus size={15} aria-hidden />,
            onSelect: () => openNewProjectSession(proj),
          },
          {
            id: 'project-settings',
            label: t('projects.menu.settings'),
            icon: <Settings2 size={15} aria-hidden />,
            onSelect: () => setProjectModal({ open: true, mode: 'edit', project: proj }),
          },
        )
        if (proj.docPath) {
          items.push({
            id: 'open-doc',
            label: t('projects.menu.openDoc'),
            icon: <FileText size={15} aria-hidden />,
            onSelect: () => go('docs', proj.docPath!),
          })
        }
      }
      if (k.running && k.sessionId) {
        items.push(
          { kind: 'separator' },
          {
            id: 'stop-run',
            label: t('chat.ctx.stopRun'),
            icon: <Square size={14} aria-hidden />,
            danger: true,
            onSelect: () => void stopSidebarSession(k.sessionId!),
          },
        )
      }
      if (!isChiefItem && !proj && targetAgent) {
        const disabledNow = targetAgent.botStatus === 'disabled'
        items.push(
          { kind: 'separator' },
          {
            id: 'toggle-status',
            label: t(disabledNow ? 'botSettings.action.enable' : 'botSettings.action.disable'),
            icon: <Power size={15} aria-hidden />,
            onSelect: () => void toggleBotStatus(targetAgent),
          },
        )
        if (liveOn) {
          items.push({
            id: 'delete-bot',
            label: t('chat.ctx.deleteBot'),
            icon: <Trash2 size={15} aria-hidden />,
            danger: true,
            onSelect: () => setDeleteBotTarget(targetAgent),
          })
        }
      }
      if (proj && liveOn) {
        items.push(
          { kind: 'separator' },
          {
            id: 'disable-keeper',
            label: t('chat.ctx.disableKeeper'),
            icon: <Power size={15} aria-hidden />,
            danger: true,
            onSelect: () => setDisableKeeperTarget(proj),
          },
          {
            id: 'archive-project',
            label: t('projects.menu.archive'),
            icon: <Archive size={15} aria-hidden />,
            onSelect: () => setArchiveProjTarget(proj),
          },
          {
            id: 'delete-project',
            label: t('projects.menu.delete'),
            icon: <Trash2 size={15} aria-hidden />,
            danger: true,
            onSelect: () => setDeleteProjTarget(proj),
          },
        )
      }
      setPhoneCtxMenu({
        title: k.name,
        subtitle: proj?.rootPath || k.deviceLabel || undefined,
        testId: isChiefItem ? 'phone-ctx-chief' : proj ? 'phone-ctx-keeper' : 'phone-ctx-bot',
        items,
      })
    }

    const openPhoneSessionMenu = (s: Session) => {
      const a = ordered.find((x) => x.id === s.agentId)
      const isPinned = pinned.has(s.id)
      const isArchived = s.state === 'archived'
      const items: ContextMenuEntry[] = [
        {
          id: 'open',
          label: t('chat.ctx.openChat'),
          icon: <MessageCircle size={15} aria-hidden />,
          onSelect: () => handlePickWorkerSession(s.id),
        },
        {
          id: 'rename',
          label: t('chat.menu.rename'),
          icon: <Settings2 size={15} aria-hidden />,
          onSelect: () => setPhoneRenameSession({ id: s.id, title: isUntitled(s.title) ? '' : s.title }),
        },
        {
          id: 'pin',
          label: isPinned ? t('chat.pin.off') : t('chat.pin.on'),
          icon: isPinned ? <PinOff size={15} aria-hidden /> : <Pin size={15} aria-hidden />,
          onSelect: () => togglePin(s.id),
        },
        {
          id: 'copy-link',
          label: t('chat.menu.copyLink'),
          icon: <Link2 size={15} aria-hidden />,
          onSelect: () => {
            const link = `${window.location.origin}${window.location.pathname}#/chat/${encodeURIComponent(s.id)}`
            void copyText(link).then((ok) => toast(ok ? t('chat.copyLink.done') : link))
          },
        },
        ...(a?.fork === 'native' && !isArchived ? [{
          id: 'fork',
          label: t('chat.fork.action'),
          icon: <GitFork size={15} aria-hidden />,
          onSelect: () => void forkSession(s, a),
        }] : []),
      ]
      if (!isBot(a ?? ({} as Agent)) && !s.botId) {
        items.push(
          { kind: 'separator' },
          isArchived
            ? {
                id: 'unarchive',
                label: t('chat.menu.unarchive'),
                icon: <RotateCcw size={15} aria-hidden />,
                onSelect: () => unarchiveSessionById(s.id),
              }
            : {
                id: 'archive',
                label: t('chat.menu.archive'),
                icon: <Archive size={15} aria-hidden />,
                onSelect: () => void archiveSessionById(s.id),
              },
          {
            id: 'delete',
            label: t('chat.menu.delete'),
            icon: <Trash2 size={15} aria-hidden />,
            danger: true,
            onSelect: () => setDeleteSessionTarget(s),
          },
        )
      }
      setPhoneCtxMenu({
        title: sessionTitle(s.title, t),
        subtitle: a?.name,
        testId: 'phone-ctx-session',
        items,
      })
    }

    const openPhoneProjectMenu = (p: ProjectView) => {
      const items: ContextMenuEntry[] = [
        {
          id: 'open-project',
          label: t('projects.phone.viewProject'),
          icon: <FolderOpen size={15} aria-hidden />,
          onSelect: () => handlePickPlainProject(p.id),
        },
        {
          id: 'new-session',
          label: t('projects.menu.newSession'),
          icon: <Plus size={15} aria-hidden />,
          onSelect: () => openNewProjectSession(p),
        },
        {
          id: 'settings',
          label: t(p.hasBot ? 'projects.menu.settings' : 'projects.menu.enableBot'),
          icon: <Settings2 size={15} aria-hidden />,
          onSelect: () => setProjectModal({ open: true, mode: 'edit', project: p }),
        },
      ]
      if (p.docPath) {
        items.push({
          id: 'open-doc',
          label: t('projects.menu.openDoc'),
          icon: <FileText size={15} aria-hidden />,
          onSelect: () => go('docs', p.docPath!),
        })
      }
      items.push(
        { kind: 'separator' },
        {
          id: 'archive',
          label: t('projects.menu.archive'),
          icon: <Archive size={15} aria-hidden />,
          onSelect: () => setArchiveProjTarget(p),
        },
        {
          id: 'delete',
          label: t('projects.menu.delete'),
          icon: <Trash2 size={15} aria-hidden />,
          danger: true,
          onSelect: () => setDeleteProjTarget(p),
        },
      )
      setPhoneCtxMenu({
        title: p.name,
        subtitle: p.rootPath,
        testId: 'phone-ctx-project',
        items,
      })
    }

    const openPhoneArchivedProjectMenu = (p: ProjectView) => {
      const items: ContextMenuEntry[] = [
        {
          id: 'restore',
          label: t('projects.archived.restore'),
          icon: <RotateCcw size={15} aria-hidden />,
          onSelect: () => void restoreProjectById(p),
        },
      ]
      if (p.docPath) {
        items.push({
          id: 'open-doc',
          label: t('projects.menu.openDoc'),
          icon: <FileText size={15} aria-hidden />,
          onSelect: () => go('docs', p.docPath!),
        })
      }
      items.push(
        { kind: 'separator' },
        {
          id: 'delete',
          label: t('projects.menu.delete'),
          icon: <Trash2 size={15} aria-hidden />,
          danger: true,
          onSelect: () => setDeleteProjTarget(p),
        },
      )
      setPhoneCtxMenu({
        title: p.name,
        subtitle: p.rootPath,
        testId: 'phone-ctx-archived-project',
        items,
      })
    }

    const openPhoneWorkAgentMenu = (a: Agent) => {
      const items: ContextMenuEntry[] = [
        {
          id: 'new-session',
          label: t('chat.ctx.workNewSession'),
          icon: <Plus size={15} aria-hidden />,
          disabled: a.state === 'offline',
          onSelect: () => handlePickDeviceAgent(a),
        },
      ]
      if (a.needsLogin || a.state === 'blocked') {
        items.push({
          id: 'login',
          label: t('chat.ctx.workLogin'),
          icon: <RefreshCw size={15} aria-hidden />,
          onSelect: () => setLoginTargetAgent(a),
        })
      } else if (liveOn) {
        items.push({
          id: 'recheck',
          label: t('chat.ctx.workRecheck'),
          icon: <RefreshCw size={15} aria-hidden />,
          onSelect: () => void recheckWorkAgent(a),
        })
      }
      if (liveOn) {
        items.push({
          id: 'import',
          label: t('chat.ctx.workImport'),
          icon: <Download size={15} aria-hidden />,
          onSelect: () => openImportModal({ deviceId: a.deviceId ?? undefined, agentId: a.id }),
        })
      }
      items.push({
        id: 'manage-devices',
        label: t('chat.ctx.workManageDevices'),
        icon: <Settings2 size={15} aria-hidden />,
        onSelect: () => go('settings', 'agents'),
      })
      setPhoneCtxMenu({
        title: a.name,
        subtitle: a.deviceName,
        testId: 'phone-ctx-work-agent',
        items,
      })
    }

    // Scheme A quiet pulse strip: show the most urgent active background worker for this project keeper, or globally for Chief.
    const directActiveKeeper = activePhoneKeeper ?? phoneKeepersModel.chief ?? phoneKeepersModel.keepers[0]
    const isChiefKeeper = directActiveKeeper?.kind === 'chief'
    const directPulseWorker = directActiveKeeper?.kind === 'project'
      ? directActiveKeeper.workers.find((w) => w.waiting || w.running || w.monitoring)
      : isChiefKeeper
        ? phoneKeepersModel.activeWorkers[0]
        : undefined
    const peekWorkers = isChiefKeeper
      ? phoneKeepersModel.allWorkers
      : (directActiveKeeper?.workers ?? [])

    const showPushedLayer = phoneDirect ? phoneDirectIsPushed : Boolean(pushedProject || pushed || orphanParam)
    const isPushedKeeper = Boolean(!isDraft && activePhoneKeeper)
    const activeOpenFilesCount = !isDraft && selected && phoneFiles?.sid === selected.id ? phoneFiles.count : 0
    const openActiveFiles = activeOpenFilesCount > 0 && selected
      ? () => setPhoneFilesOpenReq((cur) => ({ sid: selected.id, seq: cur.seq + 1 }))
      : undefined
    const openPhoneFilesDrawer = !isDraft && selected
      ? () => setPhoneFilesOpenReq((cur) => ({ sid: selected.id, seq: cur.seq + 1 }))
      : undefined
    const activePhoneOwnershipPill = !isDraft && selected && phoneOwnership?.sid === selected.id
      ? {
          label: phoneOwnership.label,
          urgent: phoneOwnership.urgent,
          onClick: () => setPhoneOwnershipOpenReq((cur) => ({ sid: selected.id, seq: cur.seq + 1 })),
        }
      : undefined

    return (
      <div className={cx('page page-full chat chat-phone', showPushedLayer && 'chat-in-view')}>
        {phoneDirect ? (
          <div className="ph-direct-shell" data-testid="phone-direct-chat">
            <PhoneDirectHeader
              keepers={phoneKeepersModel.keepers}
              activeKeeper={directActiveKeeper}
              pulseWorker={directPulseWorker}
              openFilesCount={!phoneDirectIsPushed ? activeOpenFilesCount : 0}
              onOpenFiles={!phoneDirectIsPushed ? openActiveFiles : undefined}
              ownershipPill={!phoneDirectIsPushed ? activePhoneOwnershipPill : undefined}
              onSelectKeeper={openPhoneKeeper}
              onPrefetchKeeper={prefetchPhoneKeeper}
              onLongPressKeeper={openPhoneKeeperMenu}
              onOpenProfile={() => setPhoneProfileOpen(true)}
              onOpenWorkers={() => setPhoneWorkersOpen(true)}
            />
            {!phoneDirectIsPushed && convEl ? (
              convEl
            ) : !phoneDirectIsPushed ? (
              <div className="ph-direct-empty" role={orphanErr ? 'alert' : 'status'}>
                {orphanBusy && !orphanErr ? (
                  <>
                    <Skeleton w="62%" h={18} />
                    <span>{t('chat.ph.directLoading')}</span>
                  </>
                ) : orphanErr ? (
                  <>
                    <strong>{orphanErr}</strong>
                    {liveOn && <Button size="sm" variant="primary" onClick={retryOrphanParam}>{t('common.retry')}</Button>}
                  </>
                ) : (
                  <>
                    <strong>{t('chat.ph.directEmptyTitle')}</strong>
                    <span className="settings-hint">{t('chat.ph.directEmptyBody')}</span>
                    <Button
                      size="sm"
                      variant="primary"
                      onClick={() => go('settings', liveOn ? 'devices' : 'server')}
                    >
                      {t(liveOn ? 'live.chat.empty.connectDevice' : 'live.chat.empty.connectServer')}
                    </Button>
                  </>
                )}
              </div>
            ) : null}
          </div>
        ) : (
          <PhoneKeeperRoster
            model={phoneKeepersModel}
            archivedProjects={archivedProjects}
            query={phoneRosterQuery}
            onQueryChange={setPhoneRosterQuery}
            loading={loading || (liveOn && liveProjects.loading)}
            liveOn={liveOn}
            online={online}
            sessionsError={liveOn && liveSessions.error ? errText(t, liveSessions.error.code, liveSessions.error.details, liveSessions.error.message) : null}
            onRetrySessions={retryConnection}
            onSelectKeeper={openPhoneKeeper}
            onPrefetchKeeper={prefetchPhoneKeeper}
            onLongPressKeeper={openPhoneKeeperMenu}
            onPickWorkerSession={handlePickWorkerSession}
            onLongPressWorkerSession={openPhoneSessionMenu}
            onPrefetchSession={(sid) => { if (liveOn && hub) prefetchSession(hubKey(hub), sid) }}
            onPickPlainProject={handlePickPlainProject}
            onLongPressProject={openPhoneProjectMenu}
            onRestoreProject={(p) => void restoreProjectById(p)}
            onDeleteArchivedProject={(p) => setDeleteProjTarget(p)}
            onLongPressArchivedProject={openPhoneArchivedProjectMenu}
            onPickDeviceAgent={handlePickDeviceAgent}
            onLongPressDeviceAgent={openPhoneWorkAgentMenu}
            onAddBot={() => setBotOpen(true)}
            onCreateProject={handleCreateProject}
            onConnectDevices={() => go('settings', 'devices')}
            onConnectServer={() => go('settings', 'server')}
          />
        )}

        {showPushedLayer && (pushedProject ? (
          <PhonePush pushKey={param ?? ''} onBack={projectBack}>
            <PhoneProjectDetail
              project={pushedProject}
              botAgent={pushedProjectBotAgent}
              botSession={pushedProjectBotSession}
              sessions={projectChildSessions}
              agents={ordered}
              unread={unreadMap}
              previews={previews}
              deviceOnline={pushedProjectDeviceOnline}
              onBack={projectBack}
              onPickSession={(sid) => {
                returnProjectIdRef.current = pushedProject.id
                go('chat', sid)
              }}
              onLongPressSession={openPhoneSessionMenu}
              onPrefetchSession={(sid) => {
                if (liveOn && hub) prefetchSession(hubKey(hub), sid)
              }}
              pinnedIds={pinned}
              onTogglePinSession={togglePin}
              onArchiveSession={(s) => void archiveSessionById(s.id)}
              onOpenBot={() => {
                returnProjectIdRef.current = pushedProject.id
                if (pushedProject.botSessionId) {
                  go('chat', pushedProject.botSessionId)
                } else if (pushedProjectBotAgent) {
                  createLiveSession({ deviceId: pushedProjectBotAgent.deviceId ?? pushedProject.botDeviceId ?? pushedProject.deviceId, agentId: pushedProjectBotAgent.id }, pushedProjectBotAgent)
                }
              }}
              onNewSession={() => {
                returnProjectIdRef.current = pushedProject.id
                openNewProjectSession(pushedProject)
              }}
              onEditProject={() => setProjectModal({ open: true, mode: 'edit', project: pushedProject })}
              onOpenDoc={pushedProject.docPath ? (docPath) => go('docs', docPath) : undefined}
              onArchiveProject={() => setArchiveProjTarget(pushedProject)}
              onDeleteProject={() => setDeleteProjTarget(pushedProject)}
            />
          </PhonePush>
        ) : pushed ? (
          <PhonePush pushKey={param ?? ''} onBack={convBack}>
            <PhoneConvBar
              title={isDraft ? t('chat.new.button') : isPushedKeeper && activePhoneKeeper ? activePhoneKeeper.name : selected ? sessionTitle(selected.title, t) : ''}
              agent={isDraft ? draftAgent : selAgent}
              sessionState={activePhoneState}
              workingMode={activePhoneWorkingMode}
              onBack={convBack}
              backLabel={phoneOriginRouteRef.current?.page === 'inbox' ? t('nav.inbox') : t('nav.keepers')}
              keeperSubtitle={isPushedKeeper ? t('chat.ph.keeperTapInfo') : undefined}
              onOpenProfile={isPushedKeeper ? () => setPhoneProfileOpen(true) : undefined}
              openFilesCount={activeOpenFilesCount}
              onOpenFiles={openActiveFiles}
              ownershipPill={activePhoneOwnershipPill}
              actions={!isPushedKeeper && !isDraft && selected && selAgent ? [
                ...(activeSessionProject ? [
                  { label: t('projects.phone.viewProject'), onClick: () => { returnProjectIdRef.current = null; go('chat', projectParamOf(activeSessionProject.id)) } },
                  { label: t('projects.menu.settings'), onClick: () => setProjectModal({ open: true, mode: 'edit', project: activeSessionProject }) },
                  ...(activeSessionProject.docPath ? [{ label: t('projects.menu.openDoc'), onClick: () => go('docs', activeSessionProject.docPath!) }] : []),
                ] : []),
                { label: t('chat.menu.rename'), onClick: () => setPhoneRenameSession({ id: selected.id, title: isUntitled(selected.title) ? '' : selected.title }) },
                { label: pinned.has(selected.id) ? t('chat.pin.off') : t('chat.pin.on'), onClick: () => togglePin(selected.id) },
                ...(selAgent.fork === 'native' && selected.state !== 'archived'
                  ? [{ label: t('chat.fork.action'), onClick: () => void forkSession(selected, selAgent) }]
                  : []),
                {
                  label: t('chat.menu.copyLink'),
                  onClick: () => {
                    const link = `${window.location.origin}${window.location.pathname}#/chat/${encodeURIComponent(selected.id)}`
                    void copyText(link).then((ok) => toast(ok ? t('chat.copyLink.done') : link))
                  },
                },
                { label: t('chat.menu.filesDrawer'), onClick: () => setPhoneFilesOpenReq((cur) => ({ sid: selected.id, seq: cur.seq + 1 })) },
                ...(!isBot(selAgent) ? [{ label: t('chat.new.button'), onClick: () => (activeSessionProject ? openNewProjectSession(activeSessionProject, selAgentRegistered ? selAgent : undefined) : quickNew(selAgent)) }] : []),
                ...(!isBot(selAgent) && !selected.botId
                  ? [
                      selected.state === 'archived'
                        ? { label: t('chat.menu.unarchive'), onClick: () => unarchiveSessionById(selected.id) }
                        : { label: t('chat.menu.archive'), onClick: () => void archiveSelected() },
                      { label: t('chat.menu.delete'), onClick: () => setDeleteSessionTarget(selected), danger: true },
                    ]
                  : []),
              ] : undefined}
            />
            {pushed}
          </PhonePush>
        ) : orphanParam ? (
          <PhonePush pushKey={param ?? ''} onBack={convBack}>
            <PhoneConvBar
              title={param === CHIEF_SESSION && superAgent ? superAgent.name : t('nav.keepers')}
              agent={param === CHIEF_SESSION ? superAgent : undefined}
              backLabel={t('nav.keepers')}
              onBack={convBack}
            />
            <div className="ph-pushed-state" role={orphanErr ? 'alert' : 'status'}>
              {orphanBusy && !orphanErr ? (
                <>
                  <Skeleton w="55%" h={16} />
                  <span>{t('common.loading')}</span>
                </>
              ) : (
                <>
                  <strong>{orphanErr ?? t('live.err.E_SESSION_NOT_FOUND')}</strong>
                  <div className="ph-pushed-state-acts">
                    <Button variant="secondary" onClick={convBack}>{t('chat.back')}</Button>
                    {liveOn && <Button variant="primary" onClick={retryOrphanParam}>{t('common.retry')}</Button>}
                  </div>
                </>
              )}
            </div>
          </PhonePush>
        ) : null)}

        <PhoneKeeperProfileSheet
          open={phoneProfileOpen}
          onClose={() => setPhoneProfileOpen(false)}
          keeper={directActiveKeeper}
          liveOn={liveOn}
          allWorkersCount={phoneKeepersModel.allWorkers.length}
          activeWorkersCount={phoneKeepersModel.activeWorkers.length}
          onOpenWorkers={() => setPhoneWorkersOpen(true)}
          onOpenDoc={(path) => go('docs', path)}
          onEditProject={(proj) => setProjectModal({ open: true, mode: 'edit', project: proj })}
          onEditBot={(k, tab) => {
            if (k.agent) openBotSettings(k.agent, tab, k.project ? { id: k.project.id, name: k.project.name } : null)
          }}
          onOpenModelOptions={selected ? () => setPhoneOptsOpenReq((cur) => ({ sid: selected.id, seq: cur.seq + 1 })) : undefined}
          onOpenFilesDrawer={openPhoneFilesDrawer}
          onCopySessionLink={selected ? () => {
            const link = `${window.location.origin}${window.location.pathname}#/chat/${encodeURIComponent(selected.id)}`
            void copyText(link).then((ok) => toast(ok ? t('chat.copyLink.done') : link))
          } : undefined}
          onAddBot={() => setBotOpen(true)}
          onCreateProject={handleCreateProject}
        />
        <PhoneWorkerPeekSheet
          open={phoneWorkersOpen}
          onClose={() => setPhoneWorkersOpen(false)}
          title={isChiefKeeper ? undefined : t('chat.ph.keeperWorkers')}
          workers={peekWorkers}
          plainProjects={isChiefKeeper ? phoneKeepersModel.plainProjects : []}
          archivedProjects={isChiefKeeper ? archivedProjects : []}
          deviceAgents={isChiefKeeper ? phoneKeepersModel.deviceAgents : []}
          onPickWorkerSession={handlePickWorkerSession}
          onLongPressWorkerSession={openPhoneSessionMenu}
          onPickPlainProject={handlePickPlainProject}
          onLongPressProject={openPhoneProjectMenu}
          onRestoreProject={(p) => void restoreProjectById(p)}
          onDeleteArchivedProject={(p) => setDeleteProjTarget(p)}
          onLongPressArchivedProject={openPhoneArchivedProjectMenu}
          onPickDeviceAgent={handlePickDeviceAgent}
          onLongPressDeviceAgent={openPhoneWorkAgentMenu}
        />
        {botCreate}
        {botSettingsModalEl}
        {phoneCtxMenuEl}
        {phoneRenameDialogEl}
        {importModal}
        {projectModalEl}
        {archiveProjDialog}
        {deleteProjDialog}
        {deleteSessionDialog}
        {disableKeeperDialog}
        {deleteBotDialog}
        {loginModalEl}
        {chiefApiModalEl}
      </div>
    )
  }

  return (
    <div ref={setChatContainerEl} className={cx('page page-full chat', phone && 'chat-phone', bp === 'tablet' && 'chat-tablet')}>
      {phone && inView && <WindowBarContent slot="navigation">
        <IconButton className="strip-action" size={18} icon={showNavigation ? ArrowLeft : Menu}
          label={t(showNavigation ? 'chat.back' : 'chat.list.label')} onClick={() => setShowNavigation((open) => !open)} />
      </WindowBarContent>}
      {windowAgent && !isBot(windowAgent) && !isDraft && <WindowBarContent slot="primary">
        <IconButton className="strip-action" size={18} icon={Plus} label={t('chat.new.button')}
          disabled={creating} onClick={() => (selectedSessionProject ? openNewProjectSession(selectedSessionProject, selAgentRegistered && selAgent && !isBot(selAgent) ? selAgent : undefined) : quickNew(windowAgent))} />
      </WindowBarContent>}
      {(desktop ? true : !phone ? !chatSideCollapsed : (!inView || showNavigation)) && (
        <>
        <SessionList
          agents={sidebarAgents}
          allAgents={ordered}
          devices={activeDevices}
          projects={projects}
          archivedProjects={archivedProjects}
          projectBotIds={projectBotIds}
          sessions={sessions}
          unread={unreadMap}
          selectedId={selected?.id}
          selectedAgentId={selectedAgentId}
          selectedProjectId={activeDraftProjectId ?? undefined}
          loading={loading && ordered.length === 0 && projects.length === 0}
          activeTab={leftTab}
          revealProject={revealProject}
          dockEnabled={desktop}
          dockMode={desktop && panes.isDocked}
          dockMorphing={desktop && panes.isMorphing}
          onExpandDock={desktop ? panes.expandDock : undefined}
          onNavigatePage={desktop ? go : undefined}
          inboxBadgeCount={shellInboxBadge.n ?? 0}
          serverDockMode={serverDockMode}
          serverDock={!phone ? <ServerModeDock go={go} onOpenDevicesAdd={() => openDevicesModal('add')} onModeChange={handleServerDockModeChange} /> : undefined}
          onTabChange={setLeftTab}
          onAddBot={() => setBotOpen(true)}
          onCreateProject={() => openCreateProjectModal(true)}
          onOpenDevices={openDevicesModal}
          onPickWorkAgent={handlePickWorkAgent}
          onDirectWorkAgent={handleDirectWorkAgent}
          onLoginAgent={(a) => setLoginTargetAgent(a)}
          onQuickDirectSession={handleQuickDirectSession}
          onNewProjectSession={openNewProjectSession}
          onEditProject={(p) => setProjectModal({ open: true, mode: 'edit', project: p })}
          onEnableProjectBot={(p) => setProjectModal({ open: true, mode: 'edit', project: p, initialEnableBot: true })}
          onOpenProjectDoc={(docPath) => go('docs', docPath)}
          onRenameProject={(p, next) => void renameProjectById(p, next)}
          onArchiveProject={(p) => setArchiveProjTarget(p)}
          onDeleteProject={(p) => setDeleteProjTarget(p)}
          onRestoreProject={(p) => void restoreProjectById(p)}
          onSetSessionProject={(sid, pid) => void assignSessionProject(sid, pid)}
          onImportExternal={liveOn ? () => openImportModal() : undefined}
          onSyncExternal={liveOn ? (sid) => void syncExternalSession(sid) : undefined}
          pinned={pinned}
          onPin={togglePin}
          onRename={(id, title) => void renameSession(id, title)}
          onArchive={(id) => void archiveSessionById(id)}
          onUnarchive={(id) => unarchiveSessionById(id)}
          onDelete={(s) => setDeleteSessionTarget(s)}
          canUnarchiveSession={canUnarchiveSession}
          liveOn={liveOn}
          onOpenBotInfo={openBotInfoPanel}
          onOpenKeeperInfo={openKeeperInfoPanel}
          onEditBot={(agent, tab, proj) => openBotSettings(agent, tab, proj)}
          onToggleBotStatus={(agent) => void toggleBotStatus(agent)}
          onConfigureChiefModel={canOpenChiefQuickApi ? handleConfigureChiefModel : undefined}
          onOpenMcp={() => go('settings', 'mcp')}
          onStopBotSession={(sid) => void stopSidebarSession(sid)}
          onDisableProjectKeeper={liveOn ? (p) => setDisableKeeperTarget(p) : undefined}
          onDeleteBot={liveOn ? (a) => setDeleteBotTarget(a) : undefined}
          onRecheckWorkAgent={liveOn ? (a) => void recheckWorkAgent(a) : undefined}
          onImportForAgent={liveOn ? (a) => openImportModal({ deviceId: a.deviceId ?? undefined, agentId: a.id }) : undefined}
          canDisconnectWorkAgent={canDisconnectWorkAgentFn}
          onDisconnectWorkAgent={(a) => setDisconnectWorkAgentTarget(a)}
          onFork={(s, a) => void forkSession(s, a)}
          onHoverSession={(sid) => { if (liveOn && hub) prefetchSession(hubKey(hub), sid) }}
          onPickProjectKeeper={openProjectKeeper}
          onPick={(id) => { setShowNavigation(false); setUnattachedAgent(null); go('chat', id) }}
          onPickAgent={(agent) => {
            setShowNavigation(false)
            setUnattachedAgent(null)
            const latest = findLatestAgentSession(agent, sessions)
            if (latest) { go('chat', latest.id); return }
            quickNew(agent)
          }} />
        {!phone && (
          <div
            className="chat-resizer"
            role="separator"
            aria-orientation="vertical"
            aria-label={t('chat.resize.list')}
            title={desktop ? t('chat.dock.resizeHint') : undefined}
            onPointerDown={panes.startListDrag}
            onDoubleClick={desktop ? panes.toggleDock : undefined}
          />
        )}
        </>
      )}
      {!phone && !inView && (() => {
        const chosen = selectedAgentId ? ordered.find((agent) => agent.id === selectedAgentId) : undefined
        const needsDevice = Boolean(liveOn && chosen && !chosen.deviceId)
        const pendingAutoChief = Boolean(liveOn && !openError && !liveSessions.error && (shouldAutoOpenChief || (isChiefParam && superAgent?.deviceId && !chiefSession)))
        if ((loading || (liveOn && liveAgents.loading) || creating || awaitingHydration || pendingAutoChief) && !openError) {
          return (
            <section className="chat-no-selection" role="status" aria-label={t('common.loading')}>
              <Skeleton w="36%" h={18} />
              <Skeleton w="54%" h={14} />
            </section>
          )
        }
        if (liveOn && liveSessions.error && sessions.length === 0) {
          return (
            <section className="chat-no-selection" role="alert">
              <h2>{t('chat.empty.choose.title')}</h2>
              <p>{errText(t, liveSessions.error.code, liveSessions.error.details, liveSessions.error.message)}</p>
              <div className="row gap-2 wrap" style={{ marginTop: 'var(--s2)' }}>
                <Button variant="primary" size="sm" onClick={() => {
                  setOpenError(null)
                  autoOpenedChiefRef.current = null
                  void Promise.all([liveSessions.refresh(), liveAgents.refresh(), liveDevices.refresh(), liveProjects.refresh()])
                }}>
                  {t('common.retry')}
                </Button>
              </div>
            </section>
          )
        }
        if (ordered.length === 0) {
          return (
            <section className="chat-no-selection">
              <h2>{t('live.chat.empty.noAgents.title')}</h2>
              <p>{t('live.chat.empty.noAgents.body')}</p>
              <div className="row gap-2 wrap" style={{ marginTop: 'var(--s2)' }}>
                {liveOn ? (
                  <>
                    <Button variant="primary" size="sm" onClick={() => go('settings', 'devices')}>{t('live.chat.empty.connectDevice')}</Button>
                    <Button variant="secondary" size="sm" onClick={() => go('settings', 'agents')}>{t('live.chat.empty.openSettings')}</Button>
                  </>
                ) : (
                  <Button variant="primary" size="sm" onClick={() => go('settings', 'server')}>{t('live.chat.empty.connectServer')}</Button>
                )}
              </div>
            </section>
          )
        }
        if (needsDevice && chosen) {
          return (
            <section className="chat-no-selection">
              <h2>{t('live.chat.needDevice.title')}</h2>
              <p>{t('live.chat.needDevice.body', { name: chosen.name })}</p>
              <div className="row gap-2 wrap" style={{ marginTop: 'var(--s2)' }}>
                <Button variant="primary" size="sm" onClick={() => go('settings', 'devices')}>{t('live.chat.empty.connectDevice')}</Button>
                <Button variant="secondary" size="sm" onClick={() => go('settings', 'server')}>{t('live.chat.empty.openSettings')}</Button>
              </div>
            </section>
          )
        }
        const startTarget = chosen ?? newSessionAgent
        const canStart = Boolean(startTarget && (!liveOn || startTarget.deviceId))
        return (
          <section className="chat-no-selection">
            <h2>{chosen ? t('chat.empty.agent.title', { name: chosen.name }) : t('chat.empty.choose.title')}</h2>
            <p>{openError ?? t('chat.empty.choose.body')}</p>
            {canStart && startTarget && (
              <div className="row gap-2 wrap" style={{ marginTop: 'var(--s2)' }}>
                <Button variant="primary" size="sm" disabled={creating} onClick={() => quickNew(startTarget)}>
                  {openError ? t('common.retry') : t('chat.new.button')}
                </Button>
              </div>
            )}
          </section>
        )
      })()}
      {isDraft && draftAgent && (!phone || !showNavigation) && draftEl}
      {selected && selAgent && (!phone || !showNavigation) && convEl}
      {/* `+` in the Agents heading: create a Bot / find a device's already-declared CLIs (contract bot-feature §6.1). */}
      {botCreate}
      {botSettingsModalEl}
      {importModal}
      {projectModalEl}
      {archiveProjDialog}
      {deleteProjDialog}
      {deleteSessionDialog}
      {disableKeeperDialog}
      {deleteBotDialog}
      {disconnectWorkAgentDialog}
      {devicesModalEl}
      {loginModalEl}
      {chiefApiModalEl}
    </div>
  )
}

/* ---------------- Desktop 2-Tab (Bot | 项目) Sidebar ---------------- */
export const SessionList = memo(function SessionList({
  agents,
  allAgents,
  devices: devicesProp,
  projects,
  archivedProjects = [],
  projectBotIds,
  sessions,
  unread,
  selectedId,
  selectedAgentId,
  selectedProjectId,
  loading,
  pinned,
  activeTab: controlledTab,
  initialTab,
  initialWorkAgentsOpen,
  initialTempSessionsOpen,
  initialKeepersShowAll,
  initialSidebarStyle,
  revealProject,
  dockEnabled = false,
  dockMode = false,
  dockMorphing = false,
  onExpandDock,
  onNavigatePage,
  inboxBadgeCount = 0,
  serverDockMode,
  serverDock,
  onTabChange,
  onPick,
  onPickAgent,
  onPickWorkAgent,
  onDirectWorkAgent,
  onLoginAgent,
  onOpenDevices,
  onQuickDirectSession,
  onPickProjectKeeper,
  onAddBot,
  onCreateProject,
  onNewProjectSession,
  onEditProject,
  onEnableProjectBot,
  onOpenProjectDoc,
  onRenameProject,
  onArchiveProject,
  onDeleteProject,
  onRestoreProject,
  onSetSessionProject,
  onImportExternal,
  onSyncExternal,
  onHoverSession,
  onPin,
  onRename,
  onArchive,
  onUnarchive,
  onDelete,
  canUnarchiveSession,
  liveOn = false,
  onOpenBotInfo,
  onOpenKeeperInfo,
  onEditBot,
  onToggleBotStatus,
  onConfigureChiefModel,
  onOpenMcp,
  onStopBotSession,
  onDisableProjectKeeper,
  onDeleteBot,
  onRecheckWorkAgent,
  onImportForAgent,
  canDisconnectWorkAgent: canDisconnectWorkAgentProp,
  onDisconnectWorkAgent,
  onFork,
}: {
  agents: Agent[]
  allAgents: Agent[]
  devices?: readonly Device[]
  projects: ProjectView[]
  archivedProjects?: readonly ProjectView[]
  projectBotIds: ReadonlySet<string>
  sessions: Session[]
  unread: Record<string, boolean>
  selectedId?: string
  selectedAgentId?: string
  selectedProjectId?: string
  loading: boolean
  pinned: Set<string>
  activeTab?: DesktopChatTab
  initialTab?: DesktopChatTab
  initialWorkAgentsOpen?: boolean
  initialTempSessionsOpen?: boolean
  initialKeepersShowAll?: boolean
  initialSidebarStyle?: SidebarStyle
  revealProject?: { id: string; seq: number } | null
  dockEnabled?: boolean
  dockMode?: boolean
  dockMorphing?: boolean
  onExpandDock?: () => void
  onNavigatePage?: (page: PageId) => void
  inboxBadgeCount?: number
  serverDockMode?: ServerDockModeInfo
  serverDock?: ReactNode
  onTabChange?: (tab: DesktopChatTab) => void
  onPick: (id: string) => void
  onPickAgent: (agent: Agent) => void
  onPickWorkAgent?: (agent: Agent) => void
  onDirectWorkAgent?: (agent: Agent) => void
  onLoginAgent?: (agent: Agent) => void
  onOpenDevices?: (tab: 'list' | 'add') => void
  onQuickDirectSession?: () => void
  onPickProjectKeeper?: (entry: ProjectKeeperEntry, opts?: { keepTab?: boolean }) => void
  onAddBot: () => void
  onCreateProject: () => void
  onNewProjectSession: (project: ProjectView) => void
  onEditProject: (project: ProjectView) => void
  onEnableProjectBot?: (project: ProjectView) => void
  onOpenProjectDoc: (docPath: string) => void
  onRenameProject: (project: ProjectView, name: string) => void
  onArchiveProject: (project: ProjectView) => void
  onDeleteProject?: (project: ProjectView) => void
  onRestoreProject?: (project: ProjectView) => void
  onSetSessionProject?: (sessionId: string, projectId: string | null) => void
  onImportExternal?: () => void
  onSyncExternal?: (id: string) => void
  onHoverSession?: (id: string) => void
  onPin: (id: string) => void
  onRename: (id: string, title: string) => void
  onArchive: (id: string) => void
  onUnarchive?: (id: string) => void
  onDelete?: (session: Session) => void
  canUnarchiveSession?: (session: Session) => boolean
  liveOn?: boolean
  onOpenBotInfo?: (agent: Agent) => void
  onOpenKeeperInfo?: (entry: ProjectKeeperEntry) => void
  onEditBot?: (agent: Agent, tab?: BotSettingsTab, project?: { id: string; name: string } | null) => void
  onToggleBotStatus?: (agent: Agent) => void
  onConfigureChiefModel?: () => void
  onOpenMcp?: () => void
  onStopBotSession?: (sessionId: string) => void
  onDisableProjectKeeper?: (project: ProjectView) => void
  onDeleteBot?: (agent: Agent) => void
  onRecheckWorkAgent?: (agent: Agent) => void
  onImportForAgent?: (agent: Agent) => void
  canDisconnectWorkAgent?: (agent: Agent) => boolean
  onDisconnectWorkAgent?: (agent: Agent) => void
  onFork: (session: Session, agent: Agent | undefined) => void
}) {
  const t = useT(); const lang = useLang(); const { devices: storeDevices, toast } = useStore(); const activePage = useActivePage()
  const { sidebarStyle: prefSidebarStyle } = usePrefs()
  const sidebarStyle: SidebarStyle = initialSidebarStyle ?? prefSidebarStyle
  const devices = devicesProp ?? storeDevices
  const [internalTab, setInternalTab] = useState<DesktopChatTab>(() => initialTab ?? 'bots')
  const activeTab: DesktopChatTab = controlledTab ?? internalTab
  const selectTab = (next: DesktopChatTab) => {
    setInternalTab(next)
    onTabChange?.(next)
  }
  // Bottom `Work Agents` drawer in `Bot` tab defaults to collapsed (`false`).
  const [workAgentsFoldOpen, setWorkAgentsFoldOpen] = useState<boolean>(() => initialWorkAgentsOpen ?? false)
  // Bottom `临时 / 设备直连会话` in `项目` tab defaults to collapsed (`false`).
  const [tempSessionsOpen, setTempSessionsOpen] = useState<boolean>(() => {
    if (initialTempSessionsOpen !== undefined) return initialTempSessionsOpen
    try { return localStorage.getItem('aa.chat-temp-open.v1') === '1' } catch { return false }
  })
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editText, setEditText] = useState('')
  const renameCancelledRef = useRef(false)
  const [renamingProjId, setRenamingProjId] = useState<string | null>(null)
  const [projEditText, setProjEditText] = useState('')
  const projRenameCancelledRef = useRef(false)
  const [ctxMenu, setCtxMenu] = useState<{
    targetKey: string
    anchor: ContextMenuAnchor
    items: ContextMenuEntry[]
    ariaLabel: string
    testId: string
  } | null>(null)
  const closeCtxMenu = useCallback(() => setCtxMenu(null), [])
  const openCtxMenuAtPoint = useCallback(
    (e: React.MouseEvent, targetKey: string, ariaLabel: string, testId: string, items: ContextMenuEntry[]) => {
      if (items.length === 0) return
      e.preventDefault()
      e.stopPropagation()
      setDockTip(null)
      setCtxMenu({ targetKey, anchor: { kind: 'point', x: e.clientX, y: e.clientY }, items, ariaLabel, testId })
    },
    [],
  )
  const toggleCtxMenuAtButton = useCallback(
    (e: React.MouseEvent<HTMLButtonElement>, targetKey: string, ariaLabel: string, testId: string, items: ContextMenuEntry[]) => {
      e.stopPropagation()
      if (items.length === 0) return
      if (ctxMenu?.targetKey === targetKey) {
        setCtxMenu(null)
        return
      }
      const rect = e.currentTarget.getBoundingClientRect()
      setDockTip(null)
      setCtxMenu({
        targetKey,
        anchor: { kind: 'rect', rect: { top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right, width: rect.width, height: rect.height } },
        items,
        ariaLabel,
        testId,
      })
    },
    [ctxMenu?.targetKey],
  )
  useEffect(() => {
    if (!activePage) setCtxMenu(null)
  }, [activePage])
  const scrollContainerRef = useRef<HTMLDivElement | null>(null)
  const scrollbarTimer = useRef<number | undefined>(undefined)
  const flashScrollbar = () => {
    const el = scrollContainerRef.current
    if (!el) return
    el.classList.add('is-scrollbar-visible')
    window.clearTimeout(scrollbarTimer.current)
    scrollbarTimer.current = window.setTimeout(() => { el.classList.remove('is-scrollbar-visible') }, 800)
  }
  const marqueeTimerRef = useRef<number | undefined>(undefined)
  const marqueeRafRef = useRef<number | undefined>(undefined)
  const hoverPrefetchTimerRef = useRef<number | undefined>(undefined)
  useEffect(() => () => {
    window.clearTimeout(scrollbarTimer.current)
    window.clearTimeout(marqueeTimerRef.current)
    if (marqueeRafRef.current !== undefined) cancelAnimationFrame(marqueeRafRef.current)
    window.clearTimeout(hoverPrefetchTimerRef.current)
  }, [])
  const [groupMode, setGroupMode] = useState<SidebarGroupMode>(() => viewPref().group)
  const [filterMode, setFilterMode] = useState<SidebarFilterMode>(() => viewPref().filter)
  const [viewMenu, setViewMenu] = useState(false)
  const [createMenuOpen, setCreateMenuOpen] = useState(false)
  const createMenuRef = useRef<HTMLDivElement | null>(null)
  const createMenuPopoverRef = useRef<HTMLDivElement | null>(null)
  const [createMenuPos, setCreateMenuPos] = useState<{ top: number; left: number } | null>(null)
  const navRef = useRef<HTMLElement | null>(null)
  const expandedFooterRef = useRef<HTMLDivElement | null>(null)
  const dockPopoverRef = useRef<HTMLDivElement | null>(null)
  const [dockPopover, setDockPopover] = useState<{ kind: 'create' | 'hub'; left: number; bottom: number } | null>(null)
  const [dockTip, setDockTip] = useState<{ title: string; sub?: string; left: number; top: number } | null>(null)
  const [dragSession, setDragSession] = useState<{ id: string; agentId: string; deviceId?: string; projectId?: string } | null>(null)
  const [dropProjTarget, setDropProjTarget] = useState<string | null>(null) // project id or '__temp__'

  useEffect(() => {
    if (!dockMode || !activePage) {
      setDockPopover(null)
      setDockTip(null)
    }
  }, [dockMode, activePage])

  useEffect(() => {
    if (!dockPopover) return
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node | null
      if (dockPopoverRef.current && target && dockPopoverRef.current.contains(target)) return
      if (target instanceof Element && target.closest('.chat-dock-utils')) return
      setDockPopover(null)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setDockPopover(null)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [dockPopover])

  const openDockPopover = useCallback((kind: 'create' | 'hub', btnEl: HTMLElement) => {
    setDockTip(null)
    setDockPopover((prev) => {
      if (prev?.kind === kind) return null
      const rect = btnEl.getBoundingClientRect()
      const navRight = navRef.current?.getBoundingClientRect().right ?? rect.right
      const left = Math.round(navRight + 10)
      const bottom = Math.max(12, Math.round(window.innerHeight - rect.bottom))
      return { kind, left, bottom }
    })
  }, [])

  const showDockTipFor = useCallback((target: EventTarget | null) => {
    if (!dockMode || dockPopover) { setDockTip(null); return }
    if (!(target instanceof Element)) return
    const el = target.closest<HTMLElement>('[data-dock-tip-title]')
    if (!el || (navRef.current && !navRef.current.contains(el))) return
    const title = el.dataset.dockTipTitle
    if (!title) return
    const sub = el.dataset.dockTipSub || undefined
    const rect = el.getBoundingClientRect()
    const navRight = navRef.current?.getBoundingClientRect().right ?? rect.right
    setDockTip({ title, sub, left: Math.round(navRight + 10), top: Math.round(rect.top + rect.height / 2) })
  }, [dockMode, dockPopover])

  const triggerExpandedServerDock = useCallback(() => {
    setDockPopover(null)
    setDockTip(null)
    expandedFooterRef.current?.querySelector<HTMLButtonElement>('[data-testid="server-mode-dock"]')?.click()
  }, [])
  useEffect(() => {
    if (dockMode || dockMorphing || !activePage) {
      setCreateMenuOpen(false)
    }
  }, [dockMode, dockMorphing, activePage])
  useEffect(() => {
    setCreateMenuOpen(false)
  }, [activeTab])

  const updateCreateMenuPos = useCallback(() => {
    const anchorEl = createMenuRef.current
    if (!anchorEl) return
    const anchor = anchorEl.getBoundingClientRect()
    const menuEl = createMenuPopoverRef.current
    const next = computeFloatingMenuPosition({
      anchor,
      menuWidth: menuEl?.offsetWidth || 218,
      menuHeight: menuEl?.offsetHeight || 112,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
    })
    setCreateMenuPos((prev) => (prev && prev.top === next.top && prev.left === next.left ? prev : next))
  }, [])

  useLayoutEffect(() => {
    if (!createMenuOpen || !activePage || dockMode || dockMorphing) {
      setCreateMenuPos(null)
      return
    }
    updateCreateMenuPos()
    const onScroll = (e: Event) => {
      if (createMenuPopoverRef.current && e.target instanceof Node && createMenuPopoverRef.current.contains(e.target)) return
      updateCreateMenuPos()
    }
    window.addEventListener('resize', updateCreateMenuPos)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      window.removeEventListener('resize', updateCreateMenuPos)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [createMenuOpen, activePage, activeTab, dockMode, dockMorphing, updateCreateMenuPos])

  useEffect(() => {
    if (!createMenuOpen) return
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node | null
      if (target && (createMenuRef.current?.contains(target) || createMenuPopoverRef.current?.contains(target))) return
      setCreateMenuOpen(false)
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setCreateMenuOpen(false)
    }
    document.addEventListener('pointerdown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('pointerdown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [createMenuOpen])
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>(() => { try { const v = JSON.parse(localStorage.getItem('aa.chat-list-collapsed.v1') || '{}'); return v && typeof v === 'object' ? v : {} } catch { return {} } })
  const [expandedProjects, setExpandedProjects] = useState<Record<string, boolean>>(() => { try { const v = JSON.parse(localStorage.getItem('aa.chat-projects-expanded.v1') || '{}'); return v && typeof v === 'object' ? v : {} } catch { return {} } })
  const [projectShowAll, setProjectShowAll] = useState<Record<string, boolean>>({})
  const [archivedProjectsOpen, setArchivedProjectsOpen] = useState<boolean>(false)
  const [pinnedOpen, setPinnedOpen] = useState<boolean>(true)
  const [keepersShowAll, setKeepersShowAll] = useState<boolean>(() => initialKeepersShowAll ?? false)
  const viewMenuRef = useRef<HTMLDivElement | null>(null)
  const viewMenuPopoverRef = useRef<HTMLDivElement | null>(null)
  const [viewMenuPos, setViewMenuPos] = useState<{ top: number; left: number } | null>(null)

  useEffect(() => {
    if (!revealProject) return
    setExpandedProjects((cur) => (cur[revealProject.id] === true ? cur : { ...cur, [revealProject.id]: true }))
  }, [revealProject])
  useEffect(() => { try { localStorage.setItem('aa.chat-list-view.v1', JSON.stringify({ group: groupMode, filter: filterMode })) } catch { /* storage blocked */ } }, [groupMode, filterMode])
  useEffect(() => { try { localStorage.setItem('aa.chat-list-collapsed.v1', JSON.stringify(collapsedGroups)) } catch { /* storage blocked */ } }, [collapsedGroups])
  useEffect(() => { try { localStorage.setItem('aa.chat-projects-expanded.v1', JSON.stringify(expandedProjects)) } catch { /* storage blocked */ } }, [expandedProjects])
  useEffect(() => { try { localStorage.setItem('aa.chat-temp-open.v1', tempSessionsOpen ? '1' : '0') } catch { /* storage blocked */ } }, [tempSessionsOpen])
  useEffect(() => { if (!activePage) setViewMenu(false) }, [activePage])
  const updateViewMenuPos = useCallback(() => {
    const anchorEl = viewMenuRef.current
    if (!anchorEl) return
    const anchor = anchorEl.getBoundingClientRect()
    const scrollEl = anchorEl.closest('.chat-sessions-scroll')
    if (scrollEl) {
      const sr = scrollEl.getBoundingClientRect()
      if (anchor.bottom < sr.top || anchor.top > sr.bottom) {
        setViewMenu(false)
        return
      }
    }
    const menuEl = viewMenuPopoverRef.current
    const next = computeFloatingMenuPosition({
      anchor,
      menuWidth: menuEl?.offsetWidth || 208,
      menuHeight: menuEl?.offsetHeight || 280,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
    })
    setViewMenuPos((prev) => (prev && prev.top === next.top && prev.left === next.left ? prev : next))
  }, [])
  useLayoutEffect(() => {
    if (!viewMenu || !activePage) { setViewMenuPos(null); return }
    updateViewMenuPos()
    const onScroll = (e: Event) => {
      if (viewMenuPopoverRef.current && e.target instanceof Node && viewMenuPopoverRef.current.contains(e.target)) return
      updateViewMenuPos()
    }
    window.addEventListener('resize', updateViewMenuPos)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      window.removeEventListener('resize', updateViewMenuPos)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [viewMenu, activePage, updateViewMenuPos])
  useEffect(() => {
    if (!viewMenu) return
    const outside = (e: PointerEvent) => {
      const target = e.target as Node | null
      if (target && (viewMenuRef.current?.contains(target) || viewMenuPopoverRef.current?.contains(target))) return
      setViewMenu(false)
    }
    const escape = (e: KeyboardEvent) => { if (e.key === 'Escape') setViewMenu(false) }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('keydown', escape)
    return () => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', escape) }
  }, [viewMenu])

  if (loading) return <nav className="chat-list" aria-label={t('chat.list.label')}><div className="stack gap-3" style={{ padding: 'var(--s4)' }}>{[0, 1, 2, 3, 4].map((i) => <Skeleton key={i} w={85 - i * 9 + '%'} />)}</div></nav>

  const byRecent = (items: Session[]) => [...items].sort((a, b) => b.lastAt.localeCompare(a.lastAt))
  const sidebarModel = computeProjectSidebarModel({
    projects,
    sessions,
    agents: allAgents,
    pinned,
    filterMode,
    projectBotIds,
  })
  const { pinnedSessions, restSessions, projectGroups, unassignedSessions } = sidebarModel
  const projectsTabBadge = computeProjectsTabBadge(sidebarModel)
  const deviceOfAgent = (agent: Agent) => (agent.deviceId ? devices.find((d) => d.id === agent.deviceId) : undefined) ?? devices.find((d) => agent.id.startsWith(d.id + ':'))
  const deviceKeyOf = (agent: Agent) => deviceOfAgent(agent)?.id ?? agent.deviceId ?? '__other__'
  const deviceNameOf = (agent: Agent): string | undefined => deviceOfAgent(agent)?.name ?? agent.deviceName ?? (agent.deviceId ? agent.deviceId.replace(/^dev_/, '') : undefined)
  interface SessionGroup { key: string; label: string; items: Session[]; agent?: Agent; deviceKey?: string; deviceName?: string; deviceState?: DeviceState }
  let groups: SessionGroup[] = []
  if (groupMode === 'agent') {
    const seen = new Set<string>()
    const entries: { agent: Agent; items: Session[] }[] = []
    for (const agent of agents) {
      const items = restSessions.filter((session) => session.agentId === agent.id)
      if (items.length === 0) continue
      seen.add(agent.id)
      entries.push({ agent, items: byRecent(items) })
    }
    const deviceRank = (agent: Agent) => { const index = devices.findIndex((d) => d.id === deviceKeyOf(agent)); return index < 0 ? devices.length : index }
    entries.sort((a, b) => deviceRank(a.agent) - deviceRank(b.agent))
    groups = entries.map(({ agent, items }) => {
      const dev = deviceOfAgent(agent)
      const devName = deviceNameOf(agent)
      return {
        key: 'a:' + agent.id,
        label: agent.name,
        items,
        agent,
        deviceKey: deviceKeyOf(agent),
        deviceName: devName,
        ...(devName ? { deviceState: resolveDeviceGroupPresence(dev, [agent]) } : {}),
      }
    })
    const leftovers = restSessions.filter((session) => !seen.has(session.agentId))
    if (leftovers.length > 0) groups.push({ key: 'a:?', label: t('chat.group.unknownAgent'), items: byRecent(leftovers) })
  } else if (groupMode === 'all') {
    groups = [{ key: 'all', label: '', items: byRecent(restSessions) }]
  }
  const visibleSessions = sessions.filter((session) => session.state !== 'archived').sort((a, b) => b.lastAt.localeCompare(a.lastAt))
  const startMarquee = (row: HTMLElement) => {
    window.clearTimeout(marqueeTimerRef.current)
    if (marqueeRafRef.current !== undefined) {
      cancelAnimationFrame(marqueeRafRef.current)
      marqueeRafRef.current = undefined
    }
    marqueeTimerRef.current = window.setTimeout(() => {
      marqueeRafRef.current = requestAnimationFrame(() => {
        marqueeRafRef.current = undefined
        if (!row.isConnected) return
        const outer = row.querySelector<HTMLElement>('.chat-session-title')
        const inner = row.querySelector<HTMLElement>('.chat-session-title-inner')
        if (!outer || !inner) return
        const distance = inner.scrollWidth - outer.clientWidth
        if (distance <= 2) return
        inner.style.setProperty('--maq-dist', `-${distance}px`)
        inner.style.setProperty('--maq-dur', `${Math.min(9, Math.max(1.4, distance / 45))}s`)
        inner.classList.add('is-marquee')
      })
    }, 220)
  }
  const stopMarquee = (row: HTMLElement) => {
    window.clearTimeout(marqueeTimerRef.current)
    if (marqueeRafRef.current !== undefined) {
      cancelAnimationFrame(marqueeRafRef.current)
      marqueeRafRef.current = undefined
    }
    const inner = row.querySelector<HTMLElement>('.chat-session-title-inner')
    if (!inner || !inner.classList.contains('is-marquee')) return
    inner.classList.remove('is-marquee')
    inner.style.removeProperty('--maq-dist')
    inner.style.removeProperty('--maq-dur')
  }
  const scheduleHoverPrefetch = (sid: string) => {
    if (!onHoverSession) return
    window.clearTimeout(hoverPrefetchTimerRef.current)
    hoverPrefetchTimerRef.current = window.setTimeout(() => { onHoverSession(sid) }, 120)
  }
  const cancelHoverPrefetch = () => {
    window.clearTimeout(hoverPrefetchTimerRef.current)
  }
  const copyId = (id: string) => {
    void copyText(id).then((ok) => toast(ok ? t('chat.copyId.done') : id))
  }
  const copySessionLink = (id: string) => {
    const link = typeof window !== 'undefined'
      ? `${window.location.origin}${window.location.pathname}#/chat/${encodeURIComponent(id)}`
      : `#/chat/${encodeURIComponent(id)}`
    void copyText(link).then((ok) => toast(ok ? t('chat.copyLink.done') : link))
  }
  const renderSessionRow = (
    session: Session,
    grouped: boolean,
    forkOpts?: {
      isForkChild?: boolean
      hasForks?: boolean
      forksOpen?: boolean
      onToggleForks?: () => void
    },
  ) => {
    const agent = allAgents.find((item) => item.id === session.agentId)
    const isPinned = pinned.has(session.id)
    const isArchived = session.state === 'archived'
    const canUnarchive = Boolean(isArchived && onUnarchive && (canUnarchiveSession ? canUnarchiveSession(session) : !liveOn))
    const canFork = agent?.fork === 'native' && !isArchived
    const monitoringNow = session.workingMode === 'monitoring'
    const runningNow = session.state === 'running' && !monitoringNow
    const interrupted = !runningNow && !monitoringNow && (session.lastTurnReason === 'cancelled' || session.lastTurnReason === 'error' || session.lastTurnReason === 'overflow')
    const statusKind: 'running' | 'monitoring' | 'interrupted' | 'unread' | 'idle' = runningNow ? 'running' : monitoringNow ? 'monitoring' : interrupted ? 'interrupted' : unread[session.id] ? 'unread' : 'idle'
    const sameDeviceProjects = onSetSessionProject
      ? projects.filter((p) => p.status !== 'archived' && p.id !== session.projectId && (agent?.deviceId === p.deviceId || session.agentId.startsWith(p.deviceId + ':')))
      : []
    const isCliSession = agent?.kind === 'cli' || agent?.kind === 'external'
    const permView = isCliSession ? permissionView({ engine: permissionEngineOf(agent), tier: session.permissionMode, modeId: session.modeId, planMode: session.planMode }) : undefined
    const permText = permView ? permissionLabel(permView, t) : undefined
    const sessionCtxKey = `session:${session.id}`
    const sessionMenuOpen = ctxMenu?.targetKey === sessionCtxKey
    const buildSessionMenu = (): ContextMenuEntry[] => {
      const items: ContextMenuEntry[] = [
        {
          id: 'rename',
          label: t('chat.menu.rename'),
          icon: <Settings2 size={13} aria-hidden />,
          onSelect: () => {
            renameCancelledRef.current = false
            setEditingId(session.id)
            setEditText(isUntitled(session.title) ? '' : session.title)
          },
        },
        {
          id: 'pin',
          label: isPinned ? t('chat.pin.off') : t('chat.pin.on'),
          icon: isPinned ? <PinOff size={13} aria-hidden /> : <Pin size={13} aria-hidden />,
          onSelect: () => onPin(session.id),
        },
        {
          id: 'fork',
          label: t('chat.fork.action'),
          icon: <GitFork size={13} aria-hidden />,
          disabled: !canFork,
          title: canFork ? undefined : t('chat.fork.unsupported'),
          onSelect: () => onFork(session, agent),
        },
      ]
      if (onSyncExternal && session.engineRef && !isArchived) {
        items.push({
          id: 'sync-external',
          label: t('chat.menu.syncExternal'),
          icon: <RefreshCw size={13} aria-hidden />,
          onSelect: () => onSyncExternal(session.id),
        })
      }
      if (onSetSessionProject && !isArchived && (sameDeviceProjects.length > 0 || session.projectId)) {
        items.push({ kind: 'separator' })
        for (const p of sameDeviceProjects) {
          items.push({
            id: `move-in:${p.id}`,
            label: t('projects.menu.moveInto', { name: p.name }),
            icon: <Folder size={13} aria-hidden />,
            onSelect: () => onSetSessionProject(session.id, p.id),
          })
        }
        if (session.projectId) {
          items.push({
            id: 'move-out',
            label: t('projects.menu.moveOut'),
            icon: <Folder size={13} aria-hidden />,
            onSelect: () => onSetSessionProject(session.id, null),
          })
        }
      }
      items.push(
        { kind: 'separator' },
        {
          id: 'copy-link',
          label: t('chat.menu.copyLink'),
          icon: <Link2 size={13} aria-hidden />,
          onSelect: () => copySessionLink(session.id),
        },
        {
          id: 'copy-id',
          label: t('chat.copyId'),
          icon: <Copy size={13} aria-hidden />,
          onSelect: () => copyId(session.id),
        },
      )
      if (!isBot(agent ?? ({} as Agent)) && !session.botId) {
        items.push({ kind: 'separator' })
        if (isArchived) {
          if (canUnarchive && onUnarchive) {
            items.push({
              id: 'unarchive',
              label: t('chat.menu.unarchive'),
              icon: <RotateCcw size={13} aria-hidden />,
              onSelect: () => onUnarchive(session.id),
            })
          }
        } else {
          items.push({
            id: 'archive',
            label: t('chat.menu.archive'),
            icon: <Archive size={13} aria-hidden />,
            onSelect: () => onArchive(session.id),
          })
        }
        if (onDelete) {
          items.push({
            id: 'delete',
            label: t('chat.menu.delete'),
            icon: <Trash2 size={13} aria-hidden />,
            danger: true,
            onSelect: () => onDelete(session),
          })
        }
      }
      return items
    }
    const commitSessionRename = () => {
      if (renameCancelledRef.current) {
        renameCancelledRef.current = false
        setEditingId(null)
        return
      }
      const v = editText.trim()
      if (v && v !== session.title) onRename(session.id, v)
      setEditingId(null)
    }
    const canDragToProject = Boolean(onSetSessionProject) && !isArchived && !isBot(agent ?? ({} as Agent)) && editingId !== session.id
    return <li key={session.id} className={cx('chat-session-item', isPinned && 'is-pinned', grouped && 'is-grouped', forkOpts?.isForkChild && 'is-fork-child', forkOpts?.hasForks && 'has-forks', sessionMenuOpen && 'is-menu-open', dragSession?.id === session.id && 'is-dragging')} data-session={session.id} data-pinned={isPinned || undefined} data-fork-child={forkOpts?.isForkChild ? 'true' : undefined}
      draggable={canDragToProject}
      onDragStart={(e) => {
        if (!canDragToProject) return
        const payload = { id: session.id, agentId: session.agentId, deviceId: agent?.deviceId ?? undefined, projectId: session.projectId ?? undefined }
        setDragSession(payload)
        e.dataTransfer.effectAllowed = 'move'
        e.dataTransfer.setData(SESSION_DRAG_MIME, JSON.stringify(payload))
        e.dataTransfer.setData('text/plain', session.id)
      }}
      onDragEnd={() => { setDragSession(null); setDropProjTarget(null) }}
      onPointerEnter={(e) => startMarquee(e.currentTarget)} onPointerLeave={(e) => stopMarquee(e.currentTarget)}
      onContextMenu={(e) => {
        if (editingId === session.id) return
        openCtxMenuAtPoint(e, sessionCtxKey, sessionTitle(session.title, t), 'ctx-menu-session', buildSessionMenu())
      }}>
      {editingId === session.id ? (
        <form className="chat-session-rename" onSubmit={(e) => { e.preventDefault(); commitSessionRename() }}>
          <input className="input" autoFocus value={editText} aria-label={t('chat.rename.title')} placeholder={t('chat.new.namePh')}
            onChange={(e) => setEditText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                renameCancelledRef.current = true
                setEditingId(null)
              } else if (e.key === 'Enter' && isImeEvent(e)) {
                e.preventDefault()
              }
            }}
            onBlur={commitSessionRename} />
        </form>
      ) : (
        <button className={cx('chat-session-row', session.id === selectedId && 'is-sel')} aria-current={session.id === selectedId ? 'true' : undefined} onClick={() => onPick(session.id)} onPointerEnter={() => scheduleHoverPrefetch(session.id)} onPointerLeave={cancelHoverPrefetch} onFocus={() => onHoverSession?.(session.id)}
          title={[agent?.name, session.startedBy === 'chief' ? t('chat.by.chief') : session.startedBy === 'device' ? t('chat.by.device') : t('chat.by.you'), session.cwd, permText].filter(Boolean).join(' · ')}
          data-permission={permView?.tier} data-native-mode={permView?.nativeMode}>
          <span className={cx('chat-session-state', `is-${statusKind}`)} data-status={statusKind} title={statusKind === 'running' ? t('chat.s.running') : statusKind === 'monitoring' ? t('chat.s.monitoring') : statusKind === 'interrupted' ? t('chat.interrupted') : statusKind === 'unread' ? t('cx.unread') : undefined}>
            {statusKind === 'running'
              ? <Loader2 size={13} className="cx-spin" aria-label={t('chat.s.running')} />
              : statusKind === 'monitoring'
                ? <span className="chat-state-monitoring" role="img" aria-label={t('chat.s.monitoring')} />
                : statusKind === 'interrupted'
                  ? <AlertCircle size={13} aria-label={t('chat.interrupted')} />
                  : statusKind === 'unread'
                    ? <span className="chat-state-unread" role="img" aria-label={t('cx.unread')} />
                    : <span className="chat-state-idle" aria-hidden />}
          </span>
          {session.pendingCount ? <span className="chat-pending" role="status" aria-label={t('chat.pending', { n: session.pendingCount })} title={t('chat.pending', { n: session.pendingCount })}>{session.pendingCount}</span> : null}
          <span className="chat-session-copy"><span className={cx('chat-session-title', isUntitled(session.title) && 'is-untitled', statusKind === 'unread' && 'is-unread')}><span className="chat-session-title-inner">{sessionTitle(session.title, t)}</span></span></span>
          {forkOpts?.hasForks && (
            <span
              className="chat-session-fork-toggle"
              data-testid={`session-fork-toggle-${session.id}`}
              aria-hidden
              onClick={(e) => {
                e.preventDefault()
                e.stopPropagation()
                forkOpts.onToggleForks?.()
              }}
            >
              {forkOpts.forksOpen ? <ChevronDown size={13} strokeWidth={2} /> : <ChevronRight size={13} strokeWidth={2} />}
            </span>
          )}
          <time className="chat-session-time" dateTime={session.lastAt} title={fullDate(session.lastAt, lang)}>{relTime(session.lastAt, lang).replace(/ ?(ago|前)$/, '')}</time>
        </button>
      )}
      {editingId !== session.id && (
        <div className="chat-session-actions" role="group" aria-label={t('chat.actions')}>
          <button type="button" className="chat-session-act" aria-label={isPinned ? t('chat.pin.off') : t('chat.pin.on')} title={isPinned ? t('chat.pin.off') : t('chat.pin.on')} aria-pressed={isPinned} onClick={() => onPin(session.id)}><Pin size={14} aria-hidden /></button>
          {isArchived ? (
            canUnarchive && onUnarchive ? (
              <button type="button" className="chat-session-act" aria-label={t('chat.menu.unarchive')} title={t('chat.menu.unarchive')} onClick={() => onUnarchive(session.id)}><RotateCcw size={14} aria-hidden /></button>
            ) : null
          ) : (
            <button type="button" className="chat-session-act" aria-label={t('chat.menu.archive')} title={t('chat.menu.archive')} onClick={() => onArchive(session.id)}><Archive size={14} aria-hidden /></button>
          )}
          <button type="button" className="chat-session-act" aria-label={t('common.more')} title={t('common.more')} aria-expanded={sessionMenuOpen} onClick={(e) => toggleCtxMenuAtButton(e, sessionCtxKey, sessionTitle(session.title, t), 'ctx-menu-session', buildSessionMenu())}><MoreHorizontal size={14} aria-hidden /></button>
        </div>
      )}
    </li>
  }

  const allCount = groups.reduce((n, group) => n + group.items.length, 0)
  const superAgent = agents.find((agent) => agent.kind === 'super')
  const customBots = agents.filter((agent) => isBot(agent) && agent.kind !== 'super' && !isProjectBotAgent(agent, projectBotIds))
  const projectKeepers = collectProjectKeepers({ projects, agents: allAgents, sessions })
  const keeperByProjectId = new Map(projectKeepers.map((entry) => [entry.project.id, entry]))
  const keeperSlice = sliceProjectKeepers(projectKeepers, {
    limit: Math.max(DESKTOP_KEEPER_PREVIEW_LIMIT, 6),
    expanded: keepersShowAll || dockMode || dockMorphing,
    selectedSessionId: selectedId,
    selectedAgentId,
  })
  const isKeeperSelected = (entry: ProjectKeeperEntry) =>
    Boolean(
      (selectedId && (entry.sessionId === selectedId || entry.project.botSessionId === selectedId))
      || (entry.botAgent && selectedAgentId === entry.botAgent.id),
    )
  const workAgentsModel = computeFoldedWorkAgentsModel(devices, agents, { projectBotIds })

  const projectGroupById = new Map(projectGroups.map((g) => [g.project.id, g]))
  const cleanBotPreview = (raw?: string | null): string => {
    if (!raw) return ''
    return raw
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/[#>*`_]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  }
  const shortProjectRoot = (rootPath?: string | null): string => {
    const raw = (rootPath ?? '').trim()
    if (!raw) return ''
    const homeShort = raw.replace(/^\/(?:Users|home)\/[^/]+/, '~').replace(/^[A-Za-z]:\\Users\\[^\\]+/, '~')
    if (homeShort.length <= 34) return homeShort
    const parts = homeShort.split(/[\\/]/).filter(Boolean)
    return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : homeShort
  }
  const renderProgressPill = (count: number) => {
    if (count <= 0) return null
    const parts = t('chat.bots.progressPending', { n: '@@N@@' }).split('@@N@@')
    return (
      <span className="chat-bot-progress-pill" role="status" aria-label={t('chat.pending', { n: count })}>
        {parts[0]}
        <span className="chat-bot-progress-num chat-pending">{count}</span>
        {parts.slice(1).join('')}
      </span>
    )
  }
  const renderBotRow = (agent: Agent, isChief = false) => {
    const latest = findLatestAgentSession(agent, visibleSessions)
    const displayState = resolveBotDisplayState(agent, latest)
    const awaitingModel = isChief && agent.awaitingModel === true
    const stateLabel = awaitingModel ? t('status.agent.awaitingModel') : t(`status.agent.${displayState}`)
    const offline = displayState === 'offline'
    const isSelected = Boolean(
      selectedAgentId === agent.id
      || (selectedId && latest?.id === selectedId),
    )
    const isUnread = Boolean(latest && !isSelected && unread[latest.id])
    const pendingCount = latest?.pendingCount ?? 0
    const dotTone = offline
      ? 'is-offline'
      : (awaitingModel || displayState === 'waiting_user' || pendingCount > 0)
        ? 'is-warn'
        : displayState === 'working'
          ? 'is-working'
          : 'is-ok'
    const replyPreview = cleanBotPreview(latest?.lastPreview)
    const customRole = !isChief ? cleanBotDutyText(agent.role, agent) : ''
    const subtitle = replyPreview || (awaitingModel ? t('chat.chief.sidebarNeedModel') : customRole)
    const botCtxKey = `bot:${agent.id}`
    const botMenuOpen = ctxMenu?.targetKey === botCtxKey
    const isRunningBot = Boolean(latest && (latest.state === 'running' || displayState === 'working'))
    const buildBotMenu = (): ContextMenuEntry[] => {
      const items: ContextMenuEntry[] = [
        {
          id: 'open-chat',
          label: t('chat.ctx.openChat'),
          icon: <MessageCircle size={13} aria-hidden />,
          onSelect: () => onPickAgent(agent),
        },
      ]
      if (onEditBot) {
        items.push({
          id: 'bot-config',
          label: t(isChief ? 'botSettings.configChiefBtn' : 'botSettings.configBtn'),
          icon: <SlidersHorizontal size={13} aria-hidden />,
          onSelect: () => {
            if (isChief && awaitingModel && onConfigureChiefModel) onConfigureChiefModel()
            else onEditBot(agent, 'general')
          },
        })
      } else {
        items.push({
          id: 'bot-config',
          label: t(isChief ? 'botSettings.configChiefBtn' : 'botSettings.configBtn'),
          icon: <SlidersHorizontal size={13} aria-hidden />,
          onSelect: () => {
            if (isChief && awaitingModel && onConfigureChiefModel) onConfigureChiefModel()
            else if (onOpenBotInfo) onOpenBotInfo(agent)
            else onPickAgent(agent)
          },
        })
      }
      items.push({
        id: 'bot-info',
        label: t('chat.ctx.botInfo'),
        icon: <UserRound size={13} aria-hidden />,
        onSelect: () => (onOpenBotInfo ? onOpenBotInfo(agent) : onPickAgent(agent)),
      })
      if (isRunningBot && latest && onStopBotSession) {
        items.push(
          { kind: 'separator' },
          {
            id: 'stop-run',
            label: t('chat.ctx.stopRun'),
            icon: <Square size={12} aria-hidden />,
            danger: true,
            onSelect: () => onStopBotSession(latest.id),
          },
        )
      }
      if (!isChief && onToggleBotStatus) {
        const disabledNow = agent.botStatus === 'disabled'
        items.push(
          { kind: 'separator' },
          {
            id: 'toggle-status',
            label: t(disabledNow ? 'botSettings.action.enable' : 'botSettings.action.disable'),
            icon: <Power size={13} aria-hidden />,
            onSelect: () => onToggleBotStatus(agent),
          },
        )
      }
      if (!isChief && onDeleteBot) {
        items.push(
          { kind: 'separator' },
          {
            id: 'delete-bot',
            label: t('chat.ctx.deleteBot'),
            icon: <Trash2 size={13} aria-hidden />,
            danger: true,
            onSelect: () => onDeleteBot(agent),
          },
        )
      }
      return items
    }
    return (
      <div
        key={agent.id}
        className={cx('chat-bot-row-wrap', botMenuOpen && 'is-menu-open')}
        onContextMenu={(e) => openCtxMenuAtPoint(e, botCtxKey, agent.name, isChief ? 'ctx-menu-chief' : 'ctx-menu-bot', buildBotMenu())}
      >
        <button
          type="button"
          className={cx('chat-agent-row', isChief && 'is-chief', isSelected && 'is-sel', offline && 'is-offline', pendingCount > 0 && 'has-progress')}
          data-bot-card="true"
          data-bot-row={isChief ? 'chief' : agent.id}
          data-awaiting-model={awaitingModel ? 'true' : undefined}
          data-dock-tip-title={agent.name}
          data-dock-tip-sub={stateLabel}
          aria-label={`${agent.name} · ${stateLabel}`}
          aria-current={isSelected ? 'true' : undefined}
          onPointerEnter={() => { if (latest) onHoverSession?.(latest.id) }}
          onFocus={() => { if (latest) onHoverSession?.(latest.id) }}
          onClick={() => onPickAgent(agent)}
          title={dockMode ? undefined : [agent.name, subtitle, stateLabel].filter(Boolean).join(' · ')}
        >
          <span className={cx('chat-bot-tile', isChief ? 'is-chief' : 'is-bot')} aria-hidden>
            {isChief ? <BrandIcon brand="anywhere" variant="mono" size={20} /> : <BotAvatar agent={agent} size={21} />}
            {pendingCount > 0 ? (
              <span className="chat-bot-tile-badge">{pendingCount > 9 ? '9+' : pendingCount}</span>
            ) : (
              <span className={cx('chat-bot-tile-dot', isUnread && displayState === 'idle' && !awaitingModel ? 'is-unread' : dotTone)} />
            )}
          </span>
          <span className="chat-bot-card-body">
            <span className="chat-bot-card-l1">
              <span className={cx('chat-bot-card-name', isUnread && 'is-unread')}>{agent.name}</span>
              {isUnread && displayState === 'idle' && !awaitingModel && pendingCount === 0 ? (
                <span className="chat-state-unread" role="img" aria-label={t('cx.unread')} />
              ) : (
                <span className={cx('chat-bot-dot', dotTone)} title={stateLabel} aria-hidden />
              )}
            </span>
            {subtitle && <span className="chat-bot-card-sub">{subtitle}</span>}
            {renderProgressPill(pendingCount)}
          </span>
        </button>
        {!dockMode && !dockMorphing && (
          <button
            type="button"
            className="chat-bot-more-btn"
            data-testid={isChief ? 'bot-more-chief' : `bot-more-${agent.id}`}
            aria-label={`${agent.name} · ${t('common.more')}`}
            title={t('common.more')}
            aria-haspopup="menu"
            aria-expanded={botMenuOpen}
            onClick={(e) => toggleCtxMenuAtButton(e, botCtxKey, agent.name, isChief ? 'ctx-menu-chief' : 'ctx-menu-bot', buildBotMenu())}
          >
            <MoreHorizontal size={14} aria-hidden />
          </button>
        )}
      </div>
    )
  }

  const buildKeeperMenuFor = (
    entry: ProjectKeeperEntry,
    keeperLabel: string,
    openKeeperRow: () => void,
  ): ContextMenuEntry[] => {
    const { project, botAgent, botSession, displayState, sessionId } = entry
    const isRunningKeeper = Boolean(sessionId && (botSession?.state === 'running' || displayState === 'working'))
    const keeperEditAgent: Agent | null = botAgent ?? (project.botAgentId ? {
      id: project.botDeviceId ? `${project.botDeviceId}:${project.botAgentId}` : project.botAgentId,
      botId: project.botAgentId,
      name: keeperLabel,
      role: t('projects.modal.keeperSuffix'),
      kind: 'server-bot',
      deviceId: project.botDeviceId ?? project.deviceId,
      deviceName: project.deviceName,
      projectId: project.id,
      state: displayState,
      model: '',
      tokensToday: 0,
      docScope: { read: '*', write: '' },
    } : null)
    const items: ContextMenuEntry[] = [
      {
        id: 'open-chat',
        label: t('chat.ctx.openChat'),
        icon: <MessageCircle size={13} aria-hidden />,
        onSelect: openKeeperRow,
      },
      {
        id: 'new-project-session',
        label: t('projects.menu.newSession'),
        icon: <Plus size={13} aria-hidden />,
        onSelect: () => onNewProjectSession(project),
      },
    ]
    if (onEditBot && keeperEditAgent) {
      items.push(
        { kind: 'separator' },
        {
          id: 'bot-config',
          label: t('botSettings.configKeeperBtn'),
          icon: <SlidersHorizontal size={13} aria-hidden />,
          onSelect: () => onEditBot(keeperEditAgent, 'general', { id: project.id, name: project.name }),
        },
      )
    }
    items.push(
      { kind: 'separator' },
      {
        id: 'project-settings',
        label: t('projects.menu.settings'),
        icon: <Settings2 size={13} aria-hidden />,
        onSelect: () => onEditProject(project),
      },
    )
    if (project.docPath) {
      items.push({
        id: 'open-doc',
        label: t('projects.menu.openDoc'),
        icon: <FileText size={13} aria-hidden />,
        onSelect: () => onOpenProjectDoc(project.docPath!),
      })
    }
    items.push({
      id: 'bot-info',
      label: t('chat.ctx.botInfo'),
      icon: <UserRound size={13} aria-hidden />,
      onSelect: () => (onOpenKeeperInfo ? onOpenKeeperInfo(entry) : openKeeperRow()),
    })
    if (isRunningKeeper && sessionId && onStopBotSession) {
      items.push(
        { kind: 'separator' },
        {
          id: 'stop-run',
          label: t('chat.ctx.stopRun'),
          icon: <Square size={12} aria-hidden />,
          danger: true,
          onSelect: () => onStopBotSession(sessionId),
        },
      )
    }
    if (onDisableProjectKeeper) {
      items.push(
        { kind: 'separator' },
        {
          id: 'disable-keeper',
          label: t('chat.ctx.disableKeeper'),
          icon: <Power size={13} aria-hidden />,
          danger: true,
          onSelect: () => onDisableProjectKeeper(project),
        },
      )
    }
    return items
  }

  const renderProjectKeeperRow = (entry: ProjectKeeperEntry) => {
    const { project, botAgent, botSession, displayState, pendingCount, sessionId } = entry
    const keeperLabel = entry.keeperName || `${project.name} ${t('projects.modal.keeperSuffix')}`
    const isSelected = isKeeperSelected(entry)
    const offline = displayState === 'offline'
    const isUnread = Boolean(botSession && !isSelected && unread[botSession.id])
    const stateLabel = t(`status.agent.${displayState}`)
    const groupInfo = projectGroupById.get(project.id)
    const progressCount = Math.max(pendingCount, (groupInfo?.pendingApprovals ?? 0) + (groupInfo?.runningCount ?? 0))
    const dotTone = offline
      ? 'is-offline'
      : (progressCount > 0 || displayState === 'waiting_user')
        ? 'is-warn'
        : displayState === 'working'
          ? 'is-working'
          : 'is-ok'
    const ownerText = t('projects.sidebar.projectOwner', { name: project.name })
    const avatarAgent = botAgent ?? { id: project.botAgentId ?? project.id, kind: 'server-bot' as const, name: keeperLabel }
    const replyPreview = cleanBotPreview(botSession?.lastPreview)
    const statusPreview = cleanBotPreview(project.statusSummary)
    const rootHint = shortProjectRoot(project.rootPath)
    const nameIncludesProject = keeperLabel.toLowerCase().includes(project.name.toLowerCase())
    const configSubtitle = statusPreview || (nameIncludesProject ? (rootHint || project.name) : project.name)
    const showReply = Boolean(replyPreview)
    const keeperCtxKey = `keeper:${project.id}`
    const keeperMenuOpen = ctxMenu?.targetKey === keeperCtxKey
    const openKeeperRow = () => {
      if (onPickProjectKeeper) onPickProjectKeeper(entry)
      else if (sessionId) onPick(sessionId)
      else if (botAgent) onPickAgent(botAgent)
    }
    const buildKeeperMenu = () => buildKeeperMenuFor(entry, keeperLabel, openKeeperRow)
    return (
      <div
        key={project.id}
        role="listitem"
        className={cx('chat-bot-row-wrap', keeperMenuOpen && 'is-menu-open')}
        onContextMenu={(e) => openCtxMenuAtPoint(e, keeperCtxKey, keeperLabel, 'ctx-menu-keeper', buildKeeperMenu())}
      >
        <button
          type="button"
          className={cx('chat-agent-row chat-keeper-row', isSelected && 'is-sel', offline && 'is-offline', progressCount > 0 && 'has-progress')}
          data-project-keeper={project.id}
          data-bot-card="true"
          data-dock-tip-title={keeperLabel}
          data-dock-tip-sub={stateLabel}
          aria-label={`${keeperLabel} · ${ownerText} · ${stateLabel}`}
          aria-current={isSelected ? 'true' : undefined}
          title={dockMode ? undefined : [keeperLabel, ownerText, project.rootPath, project.deviceName, stateLabel].filter(Boolean).join(' · ')}
          onPointerEnter={() => { if (sessionId) onHoverSession?.(sessionId) }}
          onFocus={() => { if (sessionId) onHoverSession?.(sessionId) }}
          onClick={openKeeperRow}
        >
          <span className="chat-bot-tile is-keeper chat-keeper-avatar" aria-hidden>
            <BotAvatar agent={avatarAgent} size={21} />
            {progressCount > 0 ? (
              <span className="chat-bot-tile-badge">{progressCount > 9 ? '9+' : progressCount}</span>
            ) : (
              <span className={cx('chat-bot-tile-dot', isUnread && displayState === 'idle' ? 'is-unread' : dotTone)} />
            )}
          </span>
          <span className="chat-bot-card-body chat-keeper-copy">
            <span className="chat-bot-card-l1 chat-keeper-l1">
              <span className={cx('chat-bot-card-name chat-keeper-name', isUnread && 'is-unread')}>{keeperLabel}</span>
              {isUnread && displayState === 'idle' && pendingCount === 0 ? (
                <span className="chat-state-unread" role="img" aria-label={t('cx.unread')} />
              ) : (
                <span className={cx('chat-bot-dot', dotTone)} title={stateLabel} aria-hidden />
              )}
            </span>
            {showReply ? (
              <span className="chat-bot-card-sub chat-keeper-l2">{replyPreview}</span>
            ) : configSubtitle ? (
              <span className="chat-bot-card-sub chat-keeper-l2">
                <span className="chat-keeper-proj-name">{configSubtitle}</span>
              </span>
            ) : null}
            {renderProgressPill(progressCount)}
          </span>
        </button>
        {!dockMode && !dockMorphing && (
          <button
            type="button"
            className="chat-bot-more-btn"
            data-testid={`keeper-more-${project.id}`}
            aria-label={`${keeperLabel} · ${t('common.more')}`}
            title={t('common.more')}
            aria-haspopup="menu"
            aria-expanded={keeperMenuOpen}
            onClick={(e) => toggleCtxMenuAtButton(e, keeperCtxKey, keeperLabel, 'ctx-menu-keeper', buildKeeperMenu())}
          >
            <MoreHorizontal size={14} aria-hidden />
          </button>
        )}
      </div>
    )
  }

  const sectionHeading = groupMode === 'project'
    ? t('projects.sidebar.tabTitle')
    : groupMode === 'agent'
      ? t('projects.group.agent')
      : t('chat.sessions.all')

  let otherPending = 0
  let otherRunning = 0
  let otherMonitoring = 0
  let otherUnread = false
  for (const s of unassignedSessions) {
    if (s.workingMode === 'monitoring') otherMonitoring++
    else if (s.state === 'running') otherRunning++
    const p = s.pendingCount ?? 0
    if (s.state === 'waiting_user' || p > 0) otherPending += p > 0 ? p : 1
    if (unread[s.id]) otherUnread = true
  }
  const otherSelectedInside = unassignedSessions.some((s) => s.id === selectedId)

  const botsTabHasUnread = (() => {
    if (superAgent) {
      const latest = findLatestAgentSession(superAgent, visibleSessions)
      if (latest && latest.id !== selectedId && unread[latest.id]) return true
    }
    for (const entry of projectKeepers) {
      if (entry.botSession && entry.botSession.id !== selectedId && unread[entry.botSession.id]) return true
    }
    for (const bot of customBots) {
      const latest = findLatestAgentSession(bot, visibleSessions)
      if (latest && latest.id !== selectedId && unread[latest.id]) return true
    }
    return false
  })()

  const projectsTabHasUnread = (() => {
    for (const s of pinnedSessions) if (unread[s.id]) return true
    for (const g of projectGroups) {
      const ke = keeperByProjectId.get(g.project.id)
      if (ke?.botSession && ke.botSession.id !== selectedId && unread[ke.botSession.id]) return true
      for (const s of g.sessions) if (unread[s.id]) return true
    }
    if (otherUnread) return true
    return false
  })()

  const dockNavItems: { id: PageId; icon: typeof MessageCircle; label: string; badge?: number }[] = [
    { id: 'chat', icon: MessageCircle, label: t('nav.chat') },
    { id: 'inbox', icon: Inbox, label: t('nav.inbox'), badge: inboxBadgeCount > 0 ? inboxBadgeCount : undefined },
    { id: 'today', icon: CalendarDays, label: t('nav.today') },
    { id: 'docs', icon: FileText, label: t('nav.docs') },
    { id: 'sources', icon: Radio, label: t('nav.sources') },
    { id: 'settings', icon: Settings, label: t('nav.settings') },
  ]
  const dockServerIsRemote = serverDockMode?.kind === 'remote'
  const dockServerTipTitle = dockServerIsRemote ? t('chat.dock.serverRemote') : t('chat.dock.serverLocal')
  const dockServerTipSub = dockServerIsRemote
    ? (serverDockMode?.hostLabel || t('serverDock.remoteSub'))
    : t('serverDock.upgradeTitle')
  const hubHasAlert = inboxBadgeCount > 0 || workAgentsModel.hasNeedsLogin

  return (
    <nav
      ref={navRef}
      className="chat-list"
      data-sidebar-style={sidebarStyle}
      data-active-tab={activeTab}
      data-dock-enabled={dockEnabled ? 'on' : undefined}
      data-dock-mode={dockMode ? 'on' : undefined}
      data-dock-morph={dockMorphing ? 'on' : undefined}
      aria-label={t('chat.list.label')}
      onMouseOver={(e) => showDockTipFor(e.target)}
      onMouseOut={(e) => {
        if (!dockMode) return
        const fromEl = e.target instanceof Element ? e.target.closest('[data-dock-tip-title]') : null
        if (!fromEl) return
        if (e.relatedTarget instanceof Node && fromEl.contains(e.relatedTarget)) return
        setDockTip(null)
      }}
      onFocusCapture={(e) => showDockTipFor(e.target)}
      onBlurCapture={() => setDockTip(null)}
    >
      <div className="chat-tab-bar" data-testid="chat-desktop-tabs">
        <div className="chat-tab-seg" role="tablist" aria-label={t('chat.tabs.label')}>
          <button
            type="button"
            role="tab"
            className={cx('chat-tab-btn', activeTab === 'bots' && 'is-active')}
            aria-selected={activeTab === 'bots'}
            data-chat-tab="bots"
            onClick={() => selectTab('bots')}
          >
            <Bot size={14} strokeWidth={1.85} aria-hidden />
            <span>{t('chat.tabs.bots')}</span>
            {activeTab !== 'bots' && botsTabHasUnread && (
              <span className="chat-state-unread chat-tab-unread" data-testid="bots-tab-unread" role="img" aria-label={t('cx.unread')} />
            )}
          </button>
          <button
            type="button"
            role="tab"
            className={cx('chat-tab-btn', activeTab === 'projects' && 'is-active')}
            aria-selected={activeTab === 'projects'}
            data-chat-tab="projects"
            onClick={() => selectTab('projects')}
          >
            <Folder size={13.5} strokeWidth={1.85} aria-hidden />
            <span>{t('chat.tabs.projects')}</span>
            {projectsTabBadge.activeCount > 0 ? (
              <span
                className={cx('chat-tab-badge', projectsTabBadge.waitingCount > 0 && 'is-waiting')}
                data-testid="projects-tab-badge"
              >
                {projectsTabBadge.activeCount}
              </span>
            ) : activeTab !== 'projects' && projectsTabHasUnread ? (
              <span className="chat-state-unread chat-tab-unread" data-testid="projects-tab-unread" role="img" aria-label={t('cx.unread')} />
            ) : null}
          </button>
        </div>
        <div className="chat-tab-actions">
          {activeTab === 'projects' && (
            <div className="chat-view-wrap" ref={viewMenuRef}>
              <button
                type="button"
                className={cx('chat-proj-filter-btn', viewMenu && 'is-open')}
                data-testid="projects-filter-btn"
                aria-label={t('chat.list.options')}
                title={t('projects.sidebar.filterShort')}
                aria-expanded={viewMenu}
                onClick={() => setViewMenu((v) => !v)}
              >
                <ListFilter size={15} strokeWidth={1.85} aria-hidden />
                <span className="chat-proj-filter-label">{t('projects.sidebar.filterShort')}</span>
              </button>
              {viewMenu && activePage && (() => {
                const menuNode = (
                  <div
                    ref={viewMenuPopoverRef}
                    className="chat-view-menu"
                    role="dialog"
                    aria-label={t('chat.list.options')}
                    style={viewMenuPos ? { top: viewMenuPos.top, left: viewMenuPos.left } : { top: 0, left: 0, visibility: 'hidden' }}
                  >
                    <div className="chat-view-section">
                      <div className="chat-view-label">{t('chat.group.title')}</div>
                      {(['project', 'all', 'agent'] as const).map((mode) => (
                        <button key={mode} type="button" role="menuitemradio" aria-checked={groupMode === mode}
                          className={cx('chat-view-option', groupMode === mode && 'is-on')}
                          onClick={() => { setGroupMode(mode); setViewMenu(false) }}>
                          {mode === 'project' ? <Folder size={14} aria-hidden /> : mode === 'all' ? <List size={14} aria-hidden /> : <Bot size={14} aria-hidden />}
                          <span className="chat-view-option-label">{t('projects.group.' + mode)}</span>
                          {groupMode === mode && <Check size={13} aria-hidden className="chat-view-check" />}
                        </button>
                      ))}
                    </div>
                    <div className="chat-view-sep" />
                    <div className="chat-view-section">
                      <div className="chat-view-label">{t('chat.filter.title')}</div>
                      {(['active', 'all', 'archived'] as const).map((mode) => (
                        <button key={mode} type="button" role="menuitemradio" aria-checked={filterMode === mode}
                          className={cx('chat-view-option', filterMode === mode && 'is-on')}
                          onClick={() => { setFilterMode(mode); setViewMenu(false) }}>
                          {mode === 'all' ? <Layers size={14} aria-hidden /> : mode === 'active' ? <Inbox size={14} aria-hidden /> : <Archive size={14} aria-hidden />}
                          <span className="chat-view-option-label">{t('projects.filter.' + mode)}</span>
                          {filterMode === mode && <Check size={13} aria-hidden className="chat-view-check" />}
                        </button>
                      ))}
                    </div>
                    {onImportExternal && (
                      <>
                        <div className="chat-view-sep" />
                        <div className="chat-view-section">
                          <button type="button" className="chat-view-option" onClick={() => { setViewMenu(false); onImportExternal() }}>
                            <Download size={14} aria-hidden />
                            <span className="chat-view-option-label">{t('projects.sidebar.importExternal')}</span>
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                )
                return typeof document !== 'undefined' ? createPortal(menuNode, document.body) : menuNode
              })()}
            </div>
          )}
          <div className="chat-create-wrap" ref={createMenuRef}>
          <button
            type="button"
            className={cx('chat-create-btn', createMenuOpen && 'is-open')}
            data-testid="bots-create-btn"
            aria-label={activeTab === 'projects' ? t('projects.sidebar.createMenuTitle') : t('chat.bots.createMenu')}
            title={activeTab === 'projects' ? t('projects.sidebar.createMenuTitle') : t('chat.bots.createMenu')}
            aria-haspopup="menu"
            aria-expanded={createMenuOpen}
            onClick={() => setCreateMenuOpen((v) => !v)}
          >
            <Plus size={15} strokeWidth={2.1} aria-hidden />
          </button>
          {createMenuOpen && activePage && !dockMode && !dockMorphing && (() => {
            const menuNode = (
              <div
                ref={createMenuPopoverRef}
                className="chat-create-menu"
                role="menu"
                data-testid="bots-create-menu"
                style={createMenuPos ? { top: createMenuPos.top, left: createMenuPos.left } : { top: 0, left: 0, visibility: 'hidden' }}
              >
                <button
                  type="button"
                  role="menuitem"
                  className="chat-create-item"
                  data-testid="bots-new-project-btn"
                  onClick={() => { setCreateMenuOpen(false); onCreateProject() }}
                >
                  <span className="chat-create-ic" aria-hidden><FolderPlus size={14} strokeWidth={1.85} /></span>
                  <span className="chat-create-copy">
                    <span className="chat-create-title">{t('chat.bots.createProjectTitle')}</span>
                    <span className="chat-create-sub">{t('chat.bots.createProjectSub')}</span>
                  </span>
                </button>
                {activeTab === 'bots' ? (
                  <button
                    type="button"
                    role="menuitem"
                    className="chat-create-item"
                    data-testid="bots-new-bot-btn"
                    onClick={() => { setCreateMenuOpen(false); onAddBot() }}
                  >
                    <span className="chat-create-ic" aria-hidden><Bot size={14} strokeWidth={1.85} /></span>
                    <span className="chat-create-copy">
                      <span className="chat-create-title">{t('chat.bots.createBotTitle')}</span>
                      <span className="chat-create-sub">{t('chat.bots.createBotSub')}</span>
                    </span>
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      role="menuitem"
                      className="chat-create-item"
                      data-testid="projects-create-direct-btn"
                      onClick={() => {
                        setCreateMenuOpen(false)
                        if (onQuickDirectSession) onQuickDirectSession()
                        else onOpenDevices?.('list')
                      }}
                    >
                      <span className="chat-create-ic" aria-hidden><Terminal size={14} strokeWidth={1.85} /></span>
                      <span className="chat-create-copy">
                        <span className="chat-create-title">{t('projects.sidebar.createDirectTitle')}</span>
                        <span className="chat-create-sub">{t('projects.sidebar.createDirectSub')}</span>
                      </span>
                    </button>
                    {onImportExternal && (
                      <button
                        type="button"
                        role="menuitem"
                        className="chat-create-item"
                        data-testid="projects-create-import-btn"
                        onClick={() => { setCreateMenuOpen(false); onImportExternal() }}
                      >
                        <span className="chat-create-ic" aria-hidden><Download size={14} strokeWidth={1.85} /></span>
                        <span className="chat-create-copy">
                          <span className="chat-create-title">{t('projects.sidebar.importExternal')}</span>
                        </span>
                      </button>
                    )}
                  </>
                )}
              </div>
            )
            return typeof document !== 'undefined' ? createPortal(menuNode, document.body) : menuNode
          })()}
        </div>
        </div>
      </div>

      <div
        ref={scrollContainerRef}
        className="chat-sessions-scroll"
        onScroll={flashScrollbar}
      >
        {activeTab === 'bots' ? (
          <div className="chat-bots-pane" data-testid="chat-bots-pane">
            {superAgent && (
              <section className="chat-bots-section" data-section="super-agent" aria-label={t('chat.bots.section.chief')}>
                <div className="chat-agent-list">
                  {renderBotRow(superAgent, true)}
                </div>
              </section>
            )}

            {superAgent && (projectKeepers.length > 0 || customBots.length > 0) && (
              <div className="chat-bots-divider" role="separator" aria-hidden />
            )}

            <section className="chat-bots-section" data-section="project-keepers" aria-label={t('projects.sidebar.keepersGroup')}>
              {projectKeepers.length > 0 ? (
                <div className="chat-keeper-list" role="list" aria-label={t('projects.sidebar.keepersGroup')}>
                  {keeperSlice.visible.map((entry) => renderProjectKeeperRow(entry))}
                  {keeperSlice.hiddenCount > 0 && (
                    <button
                      type="button"
                      className={cx('chat-keeper-more', keeperSlice.selectedInHidden && 'has-sel')}
                      aria-expanded={false}
                      onClick={() => setKeepersShowAll(true)}
                    >
                      <span>{t('projects.sidebar.keepersShowMore', { n: keeperSlice.hiddenCount })}</span>
                    </button>
                  )}
                  {keepersShowAll && keeperSlice.canFold && !dockMode && !dockMorphing && (
                    <button
                      type="button"
                      className="chat-keeper-more"
                      aria-expanded={true}
                      onClick={() => setKeepersShowAll(false)}
                    >
                      <span>{t('projects.sidebar.keepersShowLess')}</span>
                    </button>
                  )}
                </div>
              ) : customBots.length === 0 ? (
                <p className="chat-bots-empty-hint" aria-hidden={dockMode || undefined}>{t('chat.bots.noKeepersHint')}</p>
              ) : null}
            </section>

            {customBots.length > 0 && (
              <section className="chat-bots-section" data-section="custom-bots" aria-label={t('chat.bots.section.custom')}>
                <div className="chat-agent-list">
                  {customBots.map((agent) => renderBotRow(agent, false))}
                </div>
              </section>
            )}

            <section
              className="chat-wa-section"
              data-section="work-agents"
              data-work-agents-open={workAgentsFoldOpen ? 'true' : 'false'}
              aria-label={t('chat.workAgents.title')}
            >
              <div className="chat-wa-header">
                <button
                  type="button"
                  className="chat-wa-toggle"
                  data-testid="work-agents-toggle"
                  aria-expanded={workAgentsFoldOpen}
                  onClick={() => setWorkAgentsFoldOpen((open) => !open)}
                >
                  <ChevronRight size={12} className={cx('chat-device-chev', workAgentsFoldOpen && 'is-open')} aria-hidden />
                  <span className="chat-wa-title">{t('chat.workAgents.title')}</span>
                  <span className="chat-wa-pill">{t('chat.workAgents.readyCount', { n: workAgentsModel.readyCount })}</span>
                  {workAgentsModel.hasNeedsLogin && (
                    <span
                      className="chat-wa-warn-dot"
                      role="status"
                      title={t('chat.workAgents.needsLoginCount', { n: workAgentsModel.needsLoginCount })}
                      aria-label={t('chat.workAgents.needsLoginCount', { n: workAgentsModel.needsLoginCount })}
                    />
                  )}
                </button>
                <button
                  type="button"
                  className="chat-wa-add-btn"
                  data-testid="work-agents-add-btn"
                  onClick={() => (onOpenDevices ? onOpenDevices('add') : onAddBot())}
                >
                  {t('chat.workAgents.add')}
                </button>
              </div>

              {workAgentsFoldOpen && (
                <div className="chat-wa-body" data-testid="work-agents-body">
                  {workAgentsModel.groups.length === 0 ? (
                    <p className="chat-none">{t('chat.workAgents.empty')}</p>
                  ) : (
                    workAgentsModel.groups.map((group) => {
                      const DevIcon = group.device ? platformIcon[group.device.platform] : Laptop
                      const devName = group.name || t('chat.agents.otherDevice')
                      const devStateLabel = t(`status.device.${group.deviceState}`)
                      return (
                        <div key={group.key} className="chat-wa-device" data-work-device={group.key}>
                          <div
                            className={cx('chat-wa-device-head', group.deviceState === 'offline' && 'is-offline')}
                            title={`${devName} · ${devStateLabel}`}
                          >
                            <span className="chat-device-ic" aria-hidden><DevIcon size={13} strokeWidth={1.7} /></span>
                            <span className="chat-wa-device-name">{devName}</span>
                            <span className={cx('chat-device-status', `is-${group.deviceState}`)} data-device-state={group.deviceState}>
                              <Dot state={group.deviceState} />
                              <span className="chat-device-state-label">{devStateLabel}</span>
                            </span>
                          </div>
                          {group.agents.map((item) => {
                            const isSel = selectedAgentId === item.agent.id
                            const handleOpen = () => {
                              if (item.status === 'needs_login') {
                                if (onLoginAgent) onLoginAgent(item.agent)
                                else onPickAgent(item.agent)
                              } else if (onPickWorkAgent) {
                                onPickWorkAgent(item.agent)
                              } else {
                                onPickAgent(item.agent)
                              }
                            }
                            const statusAria = item.status === 'needs_login'
                              ? t('status.agent.needsLogin')
                              : item.status === 'offline'
                                ? t('status.device.offline')
                                : ''
                            const newSessionLabel = t('chat.workAgents.newSession', { name: item.displayName })
                            const waCtxKey = `wa:${item.agent.id}`
                            const waMenuOpen = ctxMenu?.targetKey === waCtxKey
                            const buildWorkAgentMenu = (): ContextMenuEntry[] => {
                              const items: ContextMenuEntry[] = [
                                {
                                  id: 'new-session',
                                  label: t('chat.ctx.workNewSession'),
                                  icon: <Plus size={13} aria-hidden />,
                                  disabled: item.status === 'offline',
                                  onSelect: () => {
                                    if (onDirectWorkAgent) onDirectWorkAgent(item.agent)
                                    else onPickAgent(item.agent)
                                  },
                                },
                              ]
                              if (item.status === 'needs_login' && onLoginAgent) {
                                items.push({
                                  id: 'login',
                                  label: t('chat.ctx.workLogin'),
                                  icon: <RefreshCw size={13} aria-hidden />,
                                  onSelect: () => onLoginAgent(item.agent),
                                })
                              } else if (onRecheckWorkAgent) {
                                items.push({
                                  id: 'recheck',
                                  label: t('chat.ctx.workRecheck'),
                                  icon: <RefreshCw size={13} aria-hidden />,
                                  onSelect: () => onRecheckWorkAgent(item.agent),
                                })
                              }
                              if (onImportForAgent) {
                                items.push({
                                  id: 'import',
                                  label: t('chat.ctx.workImport'),
                                  icon: <Download size={13} aria-hidden />,
                                  onSelect: () => onImportForAgent(item.agent),
                                })
                              }
                              if (onOpenDevices) {
                                items.push({
                                  id: 'manage-devices',
                                  label: t('chat.ctx.workManageDevices'),
                                  icon: <Settings2 size={13} aria-hidden />,
                                  onSelect: () => onOpenDevices('list'),
                                })
                              }
                              if (onDisconnectWorkAgent && (!canDisconnectWorkAgentProp || canDisconnectWorkAgentProp(item.agent))) {
                                items.push(
                                  { kind: 'separator' },
                                  {
                                    id: 'disconnect',
                                    label: t('chat.ctx.workDisconnect'),
                                    icon: <Power size={13} aria-hidden />,
                                    danger: true,
                                    onSelect: () => onDisconnectWorkAgent(item.agent),
                                  },
                                )
                              }
                              return items
                            }
                            return (
                              <div
                                key={item.agent.id}
                                className={cx('chat-wa-row', isSel && 'is-sel', item.status === 'offline' && 'is-offline', waMenuOpen && 'is-menu-open')}
                                data-work-agent={item.agent.id}
                                data-work-agent-status={item.status}
                                onContextMenu={(e) => openCtxMenuAtPoint(e, waCtxKey, item.displayName, 'ctx-menu-work-agent', buildWorkAgentMenu())}
                              >
                                <button
                                  type="button"
                                  className={cx('chat-agent-row is-nested chat-wa-row-main', isSel && 'is-sel', item.status === 'offline' && 'is-offline')}
                                  aria-current={isSel ? 'true' : undefined}
                                  aria-label={[item.agent.name, statusAria].filter(Boolean).join(' · ')}
                                  title={[item.agent.role, statusAria || devStateLabel].filter(Boolean).join(' · ')}
                                  onClick={handleOpen}
                                >
                                  <span className={cx('chat-wa-dot', `is-${item.status}`)} aria-hidden />
                                  <AgentIcon agent={item.agent} />
                                  <span className="chat-agent-copy">
                                    <span>{item.displayName}</span>
                                  </span>
                                </button>
                                {item.status === 'needs_login' ? (
                                  <button
                                    type="button"
                                    className="chat-wa-quick is-login"
                                    data-work-agent-action="login"
                                    onClick={() => (onLoginAgent ? onLoginAgent(item.agent) : onPickAgent(item.agent))}
                                  >
                                    {t('chat.workAgents.login')}
                                  </button>
                                ) : item.status === 'ready' ? (
                                  <button
                                    type="button"
                                    className="chat-wa-quick is-new"
                                    data-work-agent-action="new"
                                    aria-label={newSessionLabel}
                                    title={newSessionLabel}
                                    onClick={(e) => {
                                      e.stopPropagation()
                                      if (onDirectWorkAgent) onDirectWorkAgent(item.agent)
                                      else onPickAgent(item.agent)
                                    }}
                                  >
                                    <Plus size={13} strokeWidth={2} aria-hidden />
                                  </button>
                                ) : (
                                  <span className="chat-wa-offline-tag">{t('status.device.offline')}</span>
                                )}
                                <button
                                  type="button"
                                  className="chat-wa-quick is-new"
                                  data-work-agent-action="more"
                                  aria-label={`${item.displayName} · ${t('common.more')}`}
                                  title={t('common.more')}
                                  aria-haspopup="menu"
                                  aria-expanded={waMenuOpen}
                                  onClick={(e) => toggleCtxMenuAtButton(e, waCtxKey, item.displayName, 'ctx-menu-work-agent', buildWorkAgentMenu())}
                                >
                                  <MoreHorizontal size={13} aria-hidden />
                                </button>
                              </div>
                            )
                          })}
                        </div>
                      )
                    })
                  )}
                  <button
                    type="button"
                    className="chat-wa-manage-btn"
                    data-testid="work-agents-manage-btn"
                    onClick={() => (onOpenDevices ? onOpenDevices('list') : onAddBot())}
                  >
                    {t('chat.workAgents.manage')}
                  </button>
                </div>
              )}
            </section>
          </div>
        ) : (
          <section
            className="chat-session-section"
            data-testid="chat-projects-pane"
            aria-label={groupMode === 'project' ? t('projects.sidebar.allProjectsCount', { n: projectGroups.length }) : sectionHeading}
          >
            {superAgent && (
              <div className="chat-proj-chief-pin" data-testid="projects-pinned-chief">
                {renderBotRow(superAgent, true)}
              </div>
            )}
            {pinnedSessions.length > 0 && (
              <section className="chat-pinned-section" aria-label={t('chat.sessions.pinned')}>
                <div className="chat-list-heading chat-proj-header">
                  <button type="button" className="chat-section-toggle" aria-expanded={pinnedOpen}
                    data-collapsed={!pinnedOpen || undefined}
                    onClick={() => setPinnedOpen((v) => !v)}>
                    <span className="chat-agent-icon" aria-hidden><Pin size={12.5} strokeWidth={1.65} /></span>
                    <span className="chat-proj-heading-title">{t('chat.sessions.pinned')}</span>
                    <span className="chat-section-count">{pinnedSessions.length}</span>
                  </button>
                </div>
                {pinnedOpen && <ul className="chat-sessions-all is-pinned-list">{pinnedSessions.map((session) => renderSessionRow(session, false))}</ul>}
              </section>
            )}
            <section className="chat-all-section" aria-label={groupMode === 'project' ? t('projects.sidebar.allProjectsCount', { n: projectGroups.length }) : sectionHeading}>
              {groupMode !== 'project' && (
                <div className="chat-list-heading chat-proj-header">
                  <h3 className="chat-proj-heading-title">{sectionHeading}</h3>
                </div>
              )}

              {groupMode === 'project' ? (
                <div className="chat-proj-list">
                  {projectGroups.map((g) => {
                    const p = g.project
                    const selectedInside = g.sessions.some((s) => s.id === selectedId)
                    const isDraftTarget = selectedProjectId === p.id
                    const keeperEntry = keeperByProjectId.get(p.id)
                    const isKeeperSelected = Boolean(
                      (p.botSessionId && selectedId === p.botSessionId)
                      || (keeperEntry?.sessionId && selectedId === keeperEntry.sessionId)
                      || (keeperEntry?.botAgent && selectedAgentId === keeperEntry.botAgent.id && !selectedInside),
                    )
                    const open = expandedProjects[p.id] ?? (p.hasBot || selectedInside || isKeeperSelected)
                    const hasKeeperAction = Boolean(p.hasBot && (p.botSessionId || p.botAgentId))
                    const keeperDisplayState = keeperEntry?.displayState ?? 'idle'
                    const keeperPending = keeperEntry?.pendingCount ?? 0
                    const keeperBotSession = keeperEntry?.botSession
                    const keeperSessionId = keeperEntry?.sessionId ?? p.botSessionId ?? undefined
                    const keeperUnread = Boolean(keeperBotSession && !isKeeperSelected && unread[keeperBotSession.id])
                    const keeperActive = hasKeeperAction && (
                      keeperDisplayState === 'working'
                      || keeperDisplayState === 'waiting_user'
                      || keeperPending > 0
                      || keeperUnread
                    )
                    const projSlice = sliceProjectSessions(g.sessions, {
                      hasKeeper: hasKeeperAction,
                      keeperActive,
                      unread,
                      limit: DESKTOP_PROJECT_VISIBLE_LIMIT,
                      expanded: Boolean(projectShowAll[p.id]),
                      selectedSessionId: selectedId,
                    })
                    const projCtxKey = `proj:${p.id}`
                    const menuOpen = ctxMenu?.targetKey === projCtxKey
                    const openKeeper = () => {
                      if (keeperEntry && onPickProjectKeeper) {
                        onPickProjectKeeper(keeperEntry, { keepTab: true })
                        return
                      }
                      if (p.botSessionId) {
                        onPick(p.botSessionId)
                        return
                      }
                      const botAgent = findProjectBotAgent(p, allAgents)
                      if (botAgent) {
                        onPickAgent(botAgent)
                      }
                    }
                    const keeperLabel = keeperEntry?.keeperName || `${p.name} ${t('projects.modal.keeperSuffix')}`
                    const keeperAvatarAgent = keeperEntry?.botAgent ?? { id: p.botAgentId ?? p.id, kind: 'server-bot' as const, name: keeperLabel }
                    const keeperOffline = keeperDisplayState === 'offline'
                    const keeperDotTone = keeperOffline
                      ? 'is-offline'
                      : (keeperPending > 0 || keeperDisplayState === 'waiting_user')
                        ? 'is-warn'
                        : keeperDisplayState === 'working'
                          ? 'is-working'
                          : 'is-ok'
                    const keeperReplyPreview = cleanBotPreview(keeperBotSession?.lastPreview)
                    const keeperStatusPreview = cleanBotPreview(p.statusSummary)
                    const keeperSub = keeperReplyPreview || keeperStatusPreview || shortProjectRoot(p.rootPath)
                    const keeperStateLabel = t(`status.agent.${keeperDisplayState}`)
                    const keeperOwnerText = t('projects.sidebar.projectOwner', { name: p.name })
                    const keeperCtxKey = `proj-keeper:${p.id}`
                    const keeperMenuOpen = ctxMenu?.targetKey === keeperCtxKey
                    const resolvedKeeperEntry: ProjectKeeperEntry = keeperEntry ?? {
                      project: p,
                      botAgent: findProjectBotAgent(p, allAgents),
                      botSession: keeperBotSession,
                      keeperName: keeperLabel,
                      projectName: p.name,
                      displayState: keeperDisplayState,
                      pendingCount: keeperPending,
                      sessionId: keeperSessionId,
                    }
                    const projDevice = devices.find((d) => d.id === p.deviceId)
                    const projDeviceName = p.deviceName ?? projDevice?.name ?? ''
                    const projDeviceOffline = projDevice ? projDevice.state === 'offline' : p.deviceOnline === false
                    const collapsedPending = g.pendingApprovals > 0 ? g.pendingApprovals : keeperPending
                    const collapsedRunning = g.runningCount > 0 || keeperDisplayState === 'working'
                    const collapsedUnread = keeperUnread || g.sessions.some((s) => Boolean(unread[s.id]))
                    const buildProjectMenu = (): ContextMenuEntry[] => {
                      const items: ContextMenuEntry[] = [
                        {
                          id: 'new-session',
                          label: t('projects.menu.newSession'),
                          icon: <Plus size={13} aria-hidden />,
                          onSelect: () => onNewProjectSession(p),
                        },
                        {
                          id: 'settings',
                          label: hasKeeperAction ? t('projects.menu.settings') : t('projects.menu.enableBot'),
                          icon: <Settings2 size={13} aria-hidden />,
                          onSelect: () => (hasKeeperAction ? onEditProject(p) : (onEnableProjectBot ? onEnableProjectBot(p) : onEditProject(p))),
                        },
                      ]
                      if (p.docPath) {
                        items.push({
                          id: 'open-doc',
                          label: t('projects.menu.openDoc'),
                          icon: <FileText size={13} aria-hidden />,
                          onSelect: () => onOpenProjectDoc(p.docPath!),
                        })
                      }
                      items.push(
                        {
                          id: 'rename',
                          label: t('projects.menu.rename'),
                          onSelect: () => {
                            projRenameCancelledRef.current = false
                            setRenamingProjId(p.id)
                            setProjEditText(p.name)
                          },
                        },
                        { kind: 'separator' },
                        {
                          id: 'archive',
                          label: t('projects.menu.archive'),
                          icon: <Archive size={13} aria-hidden />,
                          onSelect: () => onArchiveProject(p),
                        },
                        ...(onDeleteProject ? [{
                          id: 'delete',
                          label: t('projects.menu.delete'),
                          icon: <Trash2 size={13} aria-hidden />,
                          danger: true,
                          onSelect: () => onDeleteProject(p),
                        }] : []),
                      )
                      return items
                    }
                    const commitProjectRename = () => {
                      if (projRenameCancelledRef.current) {
                        projRenameCancelledRef.current = false
                        setRenamingProjId(null)
                        return
                      }
                      const next = projEditText.trim()
                      if (next && next !== p.name) onRenameProject(p, next)
                      setRenamingProjId(null)
                    }

                    const canDropSessionIntoProject = (ds: typeof dragSession): boolean => {
                      if (!ds || !onSetSessionProject || p.status === 'archived') return false
                      if (ds.projectId === p.id) return false
                      if (liveOn && p.deviceId && ds.deviceId && ds.deviceId !== p.deviceId) return false
                      return true
                    }
                    const isProjDropTarget = dropProjTarget === p.id
                    const folderRowSelected = (!open && (selectedInside || isKeeperSelected)) || isDraftTarget
                    return (
                      <div
                        key={p.id}
                        className={cx('chat-proj-item', open && 'is-open', projSlice.overflowedByActive && 'is-active-overflow', isProjDropTarget && 'is-drop-target')}
                        data-project={p.id}
                        onDragOver={(e) => {
                          if (!canDropSessionIntoProject(dragSession)) return
                          e.preventDefault()
                          e.stopPropagation()
                          e.dataTransfer.dropEffect = 'move'
                          if (dropProjTarget !== p.id) setDropProjTarget(p.id)
                        }}
                        onDragLeave={(e) => {
                          if (!e.currentTarget.contains(e.relatedTarget as Node | null) && dropProjTarget === p.id) {
                            setDropProjTarget(null)
                          }
                        }}
                        onDrop={(e) => {
                          const raw = e.dataTransfer.getData(SESSION_DRAG_MIME)
                          const ds = dragSession ?? (raw ? (() => { try { return JSON.parse(raw) } catch { return null } })() : null)
                          setDragSession(null)
                          setDropProjTarget(null)
                          if (!canDropSessionIntoProject(ds)) return
                          e.preventDefault()
                          e.stopPropagation()
                          setExpandedProjects((cur) => ({ ...cur, [p.id]: true }))
                          onSetSessionProject?.(ds!.id, p.id)
                        }}
                      >
                        {renamingProjId === p.id ? (
                          <form className="chat-session-rename" onSubmit={(e) => {
                            e.preventDefault()
                            commitProjectRename()
                          }}>
                            <input
                              className="input"
                              autoFocus
                              value={projEditText}
                              aria-label={t('projects.menu.rename')}
                              onChange={(e) => setProjEditText(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Escape') {
                                  projRenameCancelledRef.current = true
                                  setRenamingProjId(null)
                                } else if (e.key === 'Enter' && isImeEvent(e)) {
                                  e.preventDefault()
                                }
                              }}
                              onBlur={commitProjectRename}
                            />
                          </form>
                        ) : (
                          <div
                            className={cx('chat-proj-row-wrap', open && 'is-expanded', menuOpen && 'is-menu-open')}
                            onContextMenu={(e) => openCtxMenuAtPoint(e, projCtxKey, p.name, 'ctx-menu-project', buildProjectMenu())}
                          >
                            <button
                              type="button"
                              className={cx('chat-proj-row', folderRowSelected && 'is-sel')}
                              aria-expanded={open}
                              title={`${p.name} · ${p.rootPath}`}
                              onClick={() => setExpandedProjects((cur) => ({ ...cur, [p.id]: !open }))}
                            >
                              <span className="chat-proj-chev" aria-hidden>
                                {open ? <ChevronDown size={13} strokeWidth={1.9} /> : <ChevronRight size={13} strokeWidth={1.9} />}
                              </span>
                              <span className="chat-proj-ic" aria-hidden>
                                {open
                                  ? <FolderOpen key="open" size={15} strokeWidth={1.75} className="chat-folder-ic" />
                                  : <Folder key="closed" size={15} strokeWidth={1.75} className="chat-folder-ic" />}
                              </span>
                              <span className="chat-proj-name">{p.name}</span>
                              {!hasKeeperAction && !open && (
                                <span className="chat-proj-dir-tag">{t('projects.sidebar.dirTag')}</span>
                              )}
                              {!open && (
                                <span className="chat-proj-status">
                                  {collapsedPending > 0 ? (
                                    <span className="chat-pending" role="status" aria-label={t('chat.pending', { n: collapsedPending })}>
                                      {collapsedPending}
                                    </span>
                                  ) : collapsedRunning ? (
                                    <Loader2 size={13} className="cx-spin chat-proj-spin" aria-label={t('chat.s.running')} />
                                  ) : g.monitoringCount > 0 ? (
                                    <span className="orca-monitoring-dot" role="status" aria-label={t('chat.s.monitoring')} />
                                  ) : collapsedUnread ? (
                                    <span className="chat-state-unread" role="img" aria-label={t('cx.unread')} />
                                  ) : (
                                    <span className="chat-proj-count">{g.totalCount}</span>
                                  )}
                                </span>
                              )}
                            </button>
                            <div className={cx('chat-proj-actions', open && 'is-open-visible')} role="group" aria-label={p.name}>
                              <button
                                type="button"
                                className="chat-session-act"
                                aria-label={t('projects.menu.newSession')}
                                title={t('projects.menu.newSession')}
                                onClick={(e) => { e.stopPropagation(); onNewProjectSession(p) }}
                              >
                                <Plus size={14} aria-hidden />
                              </button>
                              <button
                                type="button"
                                className="chat-session-act"
                                aria-label={t('common.more')}
                                title={t('common.more')}
                                aria-expanded={menuOpen}
                                onClick={(e) => toggleCtxMenuAtButton(e, projCtxKey, p.name, 'ctx-menu-project', buildProjectMenu())}
                              >
                                <MoreHorizontal size={14} aria-hidden />
                              </button>
                            </div>
                          </div>
                        )}

                        {open && (
                          <div className="chat-proj-children">
                            {hasKeeperAction ? (
                              <div
                                className={cx('chat-proj-keeper-wrap', keeperMenuOpen && 'is-menu-open')}
                                onContextMenu={(e) => openCtxMenuAtPoint(e, keeperCtxKey, keeperLabel, 'ctx-menu-keeper', buildKeeperMenuFor(resolvedKeeperEntry, keeperLabel, openKeeper))}
                              >
                                <button
                                  type="button"
                                  className={cx('chat-proj-keeper-card', isKeeperSelected && 'is-sel', keeperOffline && 'is-offline')}
                                  data-testid={`project-pinned-keeper-${p.id}`}
                                  data-project-keeper={p.id}
                                  aria-current={isKeeperSelected ? 'true' : undefined}
                                  aria-label={`${p.name} · ${keeperLabel}`}
                                  title={[keeperLabel, keeperOwnerText, p.rootPath, p.deviceName, keeperStateLabel].filter(Boolean).join(' · ')}
                                  onPointerEnter={() => { if (keeperSessionId) onHoverSession?.(keeperSessionId) }}
                                  onFocus={() => { if (keeperSessionId) onHoverSession?.(keeperSessionId) }}
                                  onClick={openKeeper}
                                >
                                  <span className={cx('chat-proj-keeper-tile', isKeeperSelected && 'is-sel')} aria-hidden>
                                    <BotAvatar agent={keeperAvatarAgent} size={18} mono={false} />
                                    <span className={cx('chat-proj-keeper-dot', keeperDotTone)} />
                                  </span>
                                  <span className="chat-proj-keeper-body">
                                    <span className="chat-proj-keeper-l1">
                                      <span className={cx('chat-proj-keeper-name', keeperUnread && 'is-unread')}>{keeperLabel}</span>
                                      {keeperPending > 0 ? (
                                        <span className="chat-pending" role="status" aria-label={t('chat.pending', { n: keeperPending })}>
                                          {keeperPending}
                                        </span>
                                      ) : keeperUnread ? (
                                        <span className="chat-proj-keeper-pill is-unread">{t('projects.sidebar.unreadTag')}</span>
                                      ) : (
                                        <span className="chat-proj-keeper-pill is-pinned" title={t('projects.sidebar.pinnedTag')}>
                                          <Pin size={12} strokeWidth={1.8} aria-hidden />
                                          <span>{t('projects.sidebar.pinnedTag')}</span>
                                        </span>
                                      )}
                                    </span>
                                    {keeperSub && <span className="chat-proj-keeper-sub">{keeperSub}</span>}
                                  </span>
                                </button>
                                <button
                                  type="button"
                                  className="chat-proj-keeper-more"
                                  aria-label={t('common.more')}
                                  title={t('common.more')}
                                  aria-expanded={keeperMenuOpen}
                                  onClick={(e) => toggleCtxMenuAtButton(e, keeperCtxKey, keeperLabel, 'ctx-menu-keeper', buildKeeperMenuFor(resolvedKeeperEntry, keeperLabel, openKeeper))}
                                >
                                  <MoreHorizontal size={13} aria-hidden />
                                </button>
                              </div>
                            ) : (
                              <div className="chat-proj-no-keeper" data-testid={`project-no-keeper-${p.id}`}>
                                <span className="chat-proj-no-keeper-label">{t('projects.sidebar.noKeeper')}</span>
                                <button
                                  type="button"
                                  className="chat-proj-enable-btn"
                                  data-testid={`project-enable-keeper-${p.id}`}
                                  onClick={() => (onEnableProjectBot ? onEnableProjectBot(p) : onEditProject(p))}
                                >
                                  {t('projects.sidebar.enableKeeperShort')}
                                </button>
                              </div>
                            )}

                            <div className={cx('chat-proj-sessions-wrap', projSlice.overflowedByActive && 'is-active-overflow')}>
                              <div className="chat-proj-exec-head">
                                <span className="chat-proj-exec-title">
                                  <span>{t('projects.sidebar.execSessionsCount', { n: g.totalCount })}</span>
                                  {projSlice.overflowedByActive && (
                                    <span className="chat-proj-active-tag"> · {t('projects.sidebar.activeCount', { n: projSlice.activeCount })}</span>
                                  )}
                                </span>
                                {projDeviceName && (
                                  <span className={cx('chat-proj-exec-dev', projDeviceOffline && 'is-offline')} title={p.rootPath}>
                                    {projDeviceName}
                                  </span>
                                )}
                              </div>
                              {projSlice.visible.length > 0 && (
                                <ul className="chat-sessions-all">
                                  {projSlice.visible.map((session) => renderSessionRow(session, true))}
                                </ul>
                              )}
                              {projSlice.hiddenCount > 0 && (
                                <button
                                  type="button"
                                  className={cx('chat-proj-more', projSlice.selectedInHidden && 'has-sel')}
                                  aria-expanded={false}
                                  onClick={() => setProjectShowAll((cur) => ({ ...cur, [p.id]: true }))}
                                >
                                  <span className="chat-proj-more-ic" aria-hidden><ChevronDown size={13} strokeWidth={1.8} /></span>
                                  <span className="chat-proj-more-label">
                                    {t(projSlice.overflowedByActive ? 'projects.sidebar.showMoreHistory' : 'projects.sidebar.showMore', { n: projSlice.hiddenCount })}
                                  </span>
                                </button>
                              )}
                              {projectShowAll[p.id] && projSlice.canFold && (
                                <button
                                  type="button"
                                  className="chat-proj-more is-expanded"
                                  aria-expanded={true}
                                  onClick={() => setProjectShowAll((cur) => ({ ...cur, [p.id]: false }))}
                                >
                                  <span className="chat-proj-more-ic is-flipped" aria-hidden><ChevronDown size={13} strokeWidth={1.8} /></span>
                                  <span className="chat-proj-more-label">{t('projects.sidebar.showLess')}</span>
                                </button>
                              )}
                            </div>
                          </div>
                        )}
                      </div>
                    )
                  })}

                  {projectGroups.length === 0 && pinnedSessions.length === 0 && (
                    <p className="chat-none">{t('projects.sidebar.emptyProjects')}</p>
                  )}

                  <div
                    className={cx('chat-proj-other', dropProjTarget === '__temp__' && 'is-drop-target')}
                    data-section="temp-sessions"
                    data-temp-open={tempSessionsOpen ? 'true' : 'false'}
                    onDragOver={(e) => {
                      if (!dragSession || !onSetSessionProject || !dragSession.projectId) return
                      e.preventDefault()
                      e.stopPropagation()
                      e.dataTransfer.dropEffect = 'move'
                      if (dropProjTarget !== '__temp__') setDropProjTarget('__temp__')
                    }}
                    onDragLeave={(e) => {
                      if (!e.currentTarget.contains(e.relatedTarget as Node | null) && dropProjTarget === '__temp__') {
                        setDropProjTarget(null)
                      }
                    }}
                    onDrop={(e) => {
                      const raw = e.dataTransfer.getData(SESSION_DRAG_MIME)
                      const ds = dragSession ?? (raw ? (() => { try { return JSON.parse(raw) } catch { return null } })() : null)
                      setDragSession(null)
                      setDropProjTarget(null)
                      if (!ds || !onSetSessionProject || !ds.projectId) return
                      e.preventDefault()
                      e.stopPropagation()
                      setTempSessionsOpen(true)
                      onSetSessionProject(ds.id, null)
                    }}
                  >
                    <div className="chat-proj-other-bar">
                      <button
                        type="button"
                        className={cx('chat-proj-other-head', !tempSessionsOpen && otherSelectedInside && 'is-sel')}
                        data-testid="temp-sessions-toggle"
                        aria-expanded={tempSessionsOpen}
                        data-collapsed={!tempSessionsOpen || undefined}
                        onClick={() => setTempSessionsOpen((open) => !open)}
                      >
                        <span className="chat-proj-other-ic" aria-hidden><ChevronRight size={14} className={cx('chat-proj-other-chev', tempSessionsOpen && 'is-open')} /></span>
                        <span className="chat-proj-other-title">{t('projects.sidebar.tempSessions')}</span>
                        <span className="chat-proj-status">
                          {!tempSessionsOpen && otherPending > 0 ? (
                            <span className="chat-pending" role="status" aria-label={t('chat.pending', { n: otherPending })}>
                              {otherPending}
                            </span>
                          ) : !tempSessionsOpen && otherRunning > 0 ? (
                            <Loader2 size={13} className="cx-spin chat-proj-spin" aria-label={t('chat.s.running')} />
                          ) : !tempSessionsOpen && otherMonitoring > 0 ? (
                            <span className="orca-monitoring-dot" role="status" aria-label={t('chat.s.monitoring')} />
                          ) : !tempSessionsOpen && otherUnread ? (
                            <span className="chat-state-unread" role="img" aria-label={t('cx.unread')} />
                          ) : unassignedSessions.length > 0 ? (
                            <span className="chat-proj-count">{unassignedSessions.length}</span>
                          ) : null}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="chat-proj-direct-btn"
                        data-testid="projects-direct-btn"
                        onClick={() => (onQuickDirectSession ? onQuickDirectSession() : onOpenDevices?.('list'))}
                      >
                        {t('projects.sidebar.directNew')}
                      </button>
                    </div>
                    {tempSessionsOpen && (
                      unassignedSessions.length > 0 ? (
                        <ul className="chat-sessions-all">
                          {unassignedSessions.map((session) => renderSessionRow(session, false))}
                        </ul>
                      ) : (
                        <p className="chat-none">{t('projects.sidebar.emptyTemp')}</p>
                      )
                    )}
                  </div>

                  {archivedProjects.length > 0 && (() => {
                    const showArchivedBody = archivedProjectsOpen || filterMode === 'archived'
                    return (
                      <div className="chat-proj-archived" data-testid="archived-projects-section" data-archived-open={showArchivedBody ? 'true' : 'false'}>
                        <div className="chat-proj-other-bar">
                          <button
                            type="button"
                            className="chat-proj-other-head"
                            data-testid="archived-projects-toggle"
                            aria-expanded={showArchivedBody}
                            onClick={() => setArchivedProjectsOpen((v) => !v)}
                          >
                            <span className="chat-proj-other-ic" aria-hidden>
                              <ChevronRight size={14} className={cx('chat-proj-other-chev', showArchivedBody && 'is-open')} />
                            </span>
                            <span className="chat-proj-other-title">{t('projects.archived.heading', { n: archivedProjects.length })}</span>
                          </button>
                        </div>
                        {showArchivedBody && (
                          <ul className="chat-archived-proj-list" data-testid="archived-projects-list">
                            {archivedProjects.map((ap) => {
                              const apCtxKey = `archived-proj:${ap.id}`
                              const apMenuOpen = ctxMenu?.targetKey === apCtxKey
                              const buildArchivedProjMenu = (): ContextMenuEntry[] => [
                                ...(onRestoreProject ? [{
                                  id: 'restore-project',
                                  label: t('projects.archived.restore'),
                                  icon: <RotateCcw size={13} aria-hidden />,
                                  onSelect: () => onRestoreProject(ap),
                                }] : []),
                                ...(ap.docPath ? [{
                                  id: 'open-doc',
                                  label: t('projects.menu.openDoc'),
                                  icon: <FileText size={13} aria-hidden />,
                                  onSelect: () => onOpenProjectDoc(ap.docPath!),
                                }] : []),
                                ...(onDeleteProject ? [
                                  { kind: 'separator' as const },
                                  {
                                    id: 'delete-project',
                                    label: t('projects.menu.delete'),
                                    icon: <Trash2 size={13} aria-hidden />,
                                    danger: true,
                                    onSelect: () => onDeleteProject(ap),
                                  },
                                ] : []),
                              ]
                              return (
                                <li
                                  key={ap.id}
                                  className={cx('chat-archived-proj-row', apMenuOpen && 'is-menu-open')}
                                  data-archived-project={ap.id}
                                  title={`${ap.name} · ${ap.rootPath}`}
                                  onContextMenu={(e) => openCtxMenuAtPoint(e, apCtxKey, ap.name, 'ctx-menu-archived-project', buildArchivedProjMenu())}
                                >
                                  <span className="chat-proj-ic" aria-hidden>
                                    <Archive size={13.5} strokeWidth={1.7} />
                                  </span>
                                  <span className="chat-archived-proj-name clamp-1">{ap.name}</span>
                                  {onRestoreProject && (
                                    <button
                                      type="button"
                                      className="chat-archived-restore-btn"
                                      data-testid={`restore-project-btn-${ap.id}`}
                                      onClick={() => onRestoreProject(ap)}
                                    >
                                      <RotateCcw size={12} aria-hidden />
                                      <span>{t('projects.archived.restore')}</span>
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    className="chat-session-act"
                                    aria-label={`${ap.name} · ${t('common.more')}`}
                                    aria-expanded={apMenuOpen}
                                    onClick={(e) => toggleCtxMenuAtButton(e, apCtxKey, ap.name, 'ctx-menu-archived-project', buildArchivedProjMenu())}
                                  >
                                    <MoreHorizontal size={13} aria-hidden />
                                  </button>
                                </li>
                              )
                            })}
                          </ul>
                        )}
                      </div>
                    )
                  })()}
                </div>
              ) : (
                <ul className="chat-sessions-all">
                  {groups.map((group, index) => (
                    <Fragment key={group.key}>
                      {group.label !== '' && <li className={cx('chat-group-title', index > 0 && group.deviceKey && group.deviceKey !== groups[index - 1]?.deviceKey && 'is-device-start')} role="presentation">
                        <button type="button" className="chat-group-toggle" aria-expanded={collapsedGroups[group.key] !== true}
                          data-collapsed={collapsedGroups[group.key] === true || undefined}
                          onClick={() => setCollapsedGroups((current) => ({ ...current, [group.key]: current[group.key] !== true }))}>
                          {group.agent ? <AgentIcon agent={group.agent} /> : (
                            <span className="chat-agent-icon" aria-hidden>
                              {collapsedGroups[group.key] !== true
                                ? <FolderOpen key="open" size={14} strokeWidth={1.65} className="chat-folder-ic" />
                                : <Folder key="closed" size={14} strokeWidth={1.65} className="chat-folder-ic" />}
                            </span>
                          )}
                          <span className="chat-group-label">{group.label}</span>
                          {group.deviceName ? (
                            <span className="chat-group-device" title={`${group.deviceName}${group.deviceState ? ` · ${t(`status.device.${group.deviceState}`)}` : ''}`}>
                              {group.deviceState && <Dot state={group.deviceState} />}
                              <span className="chat-group-device-name">{group.deviceName}</span>
                            </span>
                          ) : <span className="chat-group-count">{group.items.length}</span>}
                        </button>
                      </li>}
                      {(collapsedGroups[group.key] !== true || group.label === '') && group.items.map((session) => renderSessionRow(session, group.label !== ''))}
                    </Fragment>
                  ))}
                  {allCount === 0 && pinnedSessions.length === 0 && <li className="chat-none">{t('chat.list.none')}</li>}
                </ul>
              )}
            </section>
          </section>
        )}

        {/* When collapsing from the Projects tab, smoothly cross-fade in the All-Bots icon column so every Bot icon stays accessible. */}
        {activeTab === 'projects' && (dockMode || dockMorphing) && (
          <div className="chat-bots-pane is-dock-overlay" data-testid="chat-dock-bots-overlay">
            {superAgent && (
              <section className="chat-bots-section" data-section="super-agent" aria-label={t('chat.bots.section.chief')}>
                <div className="chat-agent-list">
                  {renderBotRow(superAgent, true)}
                </div>
              </section>
            )}
            {superAgent && (projectKeepers.length > 0 || customBots.length > 0) && (
              <div className="chat-bots-divider" role="separator" aria-hidden />
            )}
            {projectKeepers.length > 0 && (
              <section className="chat-bots-section" data-section="project-keepers" aria-label={t('projects.sidebar.keepersGroup')}>
                <div className="chat-keeper-list" role="list" aria-label={t('projects.sidebar.keepersGroup')}>
                  {projectKeepers.map((entry) => renderProjectKeeperRow(entry))}
                </div>
              </section>
            )}
            {customBots.length > 0 && (
              <section className="chat-bots-section" data-section="custom-bots" aria-label={t('chat.bots.section.custom')}>
                <div className="chat-agent-list">
                  {customBots.map((agent) => renderBotRow(agent, false))}
                </div>
              </section>
            )}
          </div>
        )}
      </div>

      {(serverDock || dockEnabled) && (
        <div className="chat-sidebar-footer" data-testid="chat-sidebar-footer">
          {serverDock && (
            <div ref={expandedFooterRef} className="chat-sidebar-footer-expanded" aria-hidden={dockMode || undefined}>
              {serverDock}
            </div>
          )}
          {dockEnabled && (
            <div className="chat-dock-utils" data-testid="chat-dock-utils" aria-hidden={!dockMode || undefined}>
              <button
                type="button"
                className={cx('chat-dock-util-btn is-add', dockPopover?.kind === 'create' && 'is-open')}
                data-testid="chat-dock-create-btn"
                aria-label={t('chat.bots.createMenu')}
                aria-haspopup="menu"
                aria-expanded={dockPopover?.kind === 'create'}
                tabIndex={dockMode ? 0 : -1}
                data-dock-tip-title={t('chat.bots.createMenu')}
                onClick={(e) => openDockPopover('create', e.currentTarget)}
              >
                <Plus size={18} strokeWidth={1.9} aria-hidden />
              </button>

              <button
                type="button"
                className={cx('chat-dock-util-btn is-hub', dockPopover?.kind === 'hub' && 'is-open')}
                data-testid="chat-dock-hub-btn"
                aria-label={t('chat.dock.hub')}
                aria-haspopup="dialog"
                aria-expanded={dockPopover?.kind === 'hub'}
                tabIndex={dockMode ? 0 : -1}
                data-dock-tip-title={t('chat.dock.hub')}
                data-dock-tip-sub={inboxBadgeCount > 0 ? `${t('nav.inbox')} ${inboxBadgeCount}` : t('chat.workAgents.readyCount', { n: workAgentsModel.readyCount })}
                onClick={(e) => openDockPopover('hub', e.currentTarget)}
              >
                <LayoutGrid size={17} strokeWidth={1.8} aria-hidden />
                {hubHasAlert && <span className="chat-dock-alert-dot" aria-hidden />}
              </button>

              {serverDock && (
                <button
                  type="button"
                  className={cx('chat-dock-server-btn', dockServerIsRemote ? 'is-remote' : 'is-local')}
                  data-testid="chat-dock-server-btn"
                  aria-label={dockServerTipTitle}
                  tabIndex={dockMode ? 0 : -1}
                  data-dock-tip-title={dockServerTipTitle}
                  data-dock-tip-sub={dockServerTipSub}
                  onClick={triggerExpandedServerDock}
                >
                  {dockServerIsRemote ? (
                    <span className="chat-dock-server-text">7×24</span>
                  ) : (
                    <Laptop size={15} strokeWidth={1.85} aria-hidden />
                  )}
                  <span className={cx('chat-dock-server-dot', dockServerIsRemote ? 'is-remote' : 'is-local')} aria-hidden />
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {dockPopover && typeof document !== 'undefined' && createPortal(
        <div
          ref={dockPopoverRef}
          className={cx('chat-dock-popover', `is-${dockPopover.kind}`)}
          data-testid={`chat-dock-popover-${dockPopover.kind}`}
          role={dockPopover.kind === 'create' ? 'menu' : 'dialog'}
          aria-label={dockPopover.kind === 'create' ? t('chat.bots.createMenu') : t('chat.dock.hub')}
          style={{ left: dockPopover.left, bottom: dockPopover.bottom }}
        >
          {dockPopover.kind === 'create' ? (
            <>
              <button
                type="button"
                role="menuitem"
                className="chat-create-item"
                onClick={() => { setDockPopover(null); onCreateProject() }}
              >
                <span className="chat-create-ic" aria-hidden><FolderPlus size={14} strokeWidth={1.85} /></span>
                <span className="chat-create-copy">
                  <span className="chat-create-title">{t('chat.bots.createProjectTitle')}</span>
                  <span className="chat-create-sub">{t('chat.bots.createProjectSub')}</span>
                </span>
              </button>
              <button
                type="button"
                role="menuitem"
                className="chat-create-item"
                onClick={() => { setDockPopover(null); onAddBot() }}
              >
                <span className="chat-create-ic" aria-hidden><Bot size={14} strokeWidth={1.85} /></span>
                <span className="chat-create-copy">
                  <span className="chat-create-title">{t('chat.bots.createBotTitle')}</span>
                  <span className="chat-create-sub">{t('chat.bots.createBotSub')}</span>
                </span>
              </button>
            </>
          ) : (
            <div className="chat-dock-hub-body">
              <div className="chat-dock-hub-sec">
                <div className="chat-dock-hub-head">
                  <span>{t('chat.dock.pages')}</span>
                  {onExpandDock && (
                    <button
                      type="button"
                      className="chat-dock-hub-link"
                      data-testid="chat-dock-expand-btn"
                      onClick={() => { setDockPopover(null); onExpandDock() }}
                    >
                      <PanelLeftOpen size={13} strokeWidth={1.8} aria-hidden />
                      <span>{t('chat.dock.expand')}</span>
                    </button>
                  )}
                </div>
                <div className="chat-dock-nav-grid">
                  {dockNavItems.map((item) => {
                    const Icon = item.icon
                    const isCurrent = item.id === 'chat'
                    return (
                      <button
                        key={item.id}
                        type="button"
                        className={cx('chat-dock-nav-btn', isCurrent && 'is-active')}
                        data-dock-nav={item.id}
                        onClick={() => {
                          setDockPopover(null)
                          if (!isCurrent) onNavigatePage?.(item.id)
                        }}
                      >
                        <Icon size={14} strokeWidth={1.8} aria-hidden />
                        <span className="chat-dock-nav-label">{item.label}</span>
                        {item.badge && <span className="chat-dock-nav-badge">{item.badge > 99 ? '99+' : item.badge}</span>}
                      </button>
                    )
                  })}
                </div>
              </div>

              <div className="chat-dock-hub-sep" role="separator" aria-hidden />

              <button
                type="button"
                className="chat-dock-hub-row"
                data-testid="chat-dock-projects-btn"
                onClick={() => {
                  setDockPopover(null)
                  selectTab('projects')
                  onExpandDock?.()
                }}
              >
                <span className="chat-dock-hub-row-lead">
                  <Folder size={14} strokeWidth={1.8} aria-hidden />
                  <span>{t('chat.dock.projectsView')}</span>
                </span>
                {projectsTabBadge.activeCount > 0 ? (
                  <span className={cx('chat-tab-badge', projectsTabBadge.waitingCount > 0 && 'is-waiting')}>
                    {projectsTabBadge.activeCount}
                  </span>
                ) : projectsTabHasUnread ? (
                  <span className="chat-state-unread" role="img" aria-label={t('cx.unread')} />
                ) : null}
              </button>

              <button
                type="button"
                className="chat-dock-hub-row"
                data-testid="chat-dock-work-agents-btn"
                onClick={() => {
                  setDockPopover(null)
                  if (onOpenDevices) onOpenDevices('list')
                  else onAddBot()
                }}
              >
                <span className="chat-dock-hub-row-lead">
                  <Terminal size={14} strokeWidth={1.8} aria-hidden />
                  <span>{t('chat.workAgents.title')}</span>
                  {workAgentsModel.hasNeedsLogin && <span className="chat-wa-warn-dot" aria-hidden />}
                </span>
                <span className="chat-wa-pill">{t('chat.workAgents.readyCount', { n: workAgentsModel.readyCount })}</span>
              </button>
            </div>
          )}
        </div>,
        document.body,
      )}

      {dockTip && dockMode && !dockPopover && typeof document !== 'undefined' && createPortal(
        <div
          className="chat-dock-tooltip"
          role="tooltip"
          style={{ left: dockTip.left, top: dockTip.top }}
        >
          <span className="chat-dock-tooltip-title">{dockTip.title}</span>
          {dockTip.sub && <span className="chat-dock-tooltip-sub">{dockTip.sub}</span>}
        </div>,
        document.body,
      )}
      <ContextMenu
        open={ctxMenu !== null}
        anchor={ctxMenu?.anchor ?? null}
        items={ctxMenu?.items ?? []}
        ariaLabel={ctxMenu?.ariaLabel}
        testId={ctxMenu?.testId}
        onClose={closeCtxMenu}
      />
    </nav>
  )
})

function AgentIcon({ agent }: { agent?: Agent }) {
  // Chief ("Anywhere") and platform Bots use the Quiet Cat Clan (body in ink + one subtle Morandi dot); vendor CLIs keep their marks.
  const brand = brandOfAgent(agent)
  if (brand === 'anywhere') return <span className="chat-agent-icon is-brand" aria-hidden><BotAvatar agent={agent} size={17} /></span>
  if (brand) return <span className="chat-agent-icon is-brand" aria-hidden><BrandIcon brand={brand} variant="color" size={16} /></span>
  if (isQuietCatAgent(agent)) return <span className="chat-agent-icon is-brand" aria-hidden><BotAvatar agent={agent} size={17} /></span>
  const Icon = agent?.kind === 'cli' ? Terminal : agent?.kind === 'external' ? Cpu : agent?.kind === 'server-bot' ? Server : Bot
  return <span className="chat-agent-icon" aria-hidden><Icon size={16} strokeWidth={1.65} /></span>
}

/** `BOT` marker: an agent that keeps exactly one permanent conversation (super | server-bot). */
function BotBadge() {
  const t = useT()
  return <span className="chat-bot-badge" role="img" aria-label={t('chat.bot.badge')} title={t('chat.bot.badge')}>BOT</span>
}

/** Session state as a single dot with an accessible label; idle sessions get an invisible spacer so titles align. */
function StateDot({ s }: { s: Session }) {
  const t = useT()
  const map = { waiting_user: ['waiting_user', 'chat.s.waiting'], running: ['working', 'chat.s.running'], queued: ['offline', 'chat.s.queued'] } as const
  const m = map[s.state as keyof typeof map]
  if (!m) return <span className="chat-dot-spacer" aria-hidden />
  return <span className="chat-sdot" role="img" aria-label={t(m[1])} title={t(m[1])}><Dot state={m[0]} /></span>
}

/* ---------------- resizable panes ---------------- */
const LAYOUT_KEY = 'aa.chat-layout.v1'
const viewPref = () => parseSidebarViewPref(localStorage.getItem('aa.chat-list-view.v1'))
const clampWidth = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value))
const defaultInspectorWidth = (): number => defaultInspectorWidthFor(typeof window === 'undefined' ? 1280 : window.innerWidth, { ratio: 0.3, min: 360, max: 440 })

function applyDockMorphCss(paneW: number, enabled: boolean) {
  if (typeof document === 'undefined') return
  const root = document.documentElement
  if (!enabled) {
    root.style.setProperty('--chat-list-w', paneW + 'px')
    root.style.removeProperty('--chat-rail-w')
    root.style.removeProperty('--chat-rail-ratio')
    root.style.removeProperty('--chat-dock-p')
    root.style.removeProperty('--chat-dock-ease')
    root.style.removeProperty('--chat-dock-text-o')
    root.style.removeProperty('--chat-dock-head-h')
    root.style.removeProperty('--chat-dock-head-o')
    root.style.removeProperty('--chat-dock-dot-o')
    root.style.removeProperty('--chat-dock-exp-foot-o')
    root.style.removeProperty('--chat-dock-compact-foot-o')
    root.style.removeProperty('--chat-dock-add-t')
    root.style.removeProperty('--chat-dock-hub-t')
    root.style.removeProperty('--chat-dock-server-t')
    delete root.dataset.chatDock
    return
  }
  const v = computeDockMorphVars(paneW)
  root.style.setProperty('--chat-list-w', v.listW)
  root.style.setProperty('--chat-rail-w', v.railW)
  root.style.setProperty('--chat-rail-ratio', v.railRatio)
  root.style.setProperty('--chat-dock-p', v.p)
  root.style.setProperty('--chat-dock-ease', v.ease)
  root.style.setProperty('--chat-dock-text-o', v.textOpacity)
  root.style.setProperty('--chat-dock-head-h', v.headerHeight)
  root.style.setProperty('--chat-dock-head-o', v.headerOpacity)
  root.style.setProperty('--chat-dock-dot-o', v.dotOpacity)
  root.style.setProperty('--chat-dock-exp-foot-o', v.expandedFooterOpacity)
  root.style.setProperty('--chat-dock-compact-foot-o', v.compactFooterOpacity)
  root.style.setProperty('--chat-dock-add-t', v.dockAddT)
  root.style.setProperty('--chat-dock-hub-t', v.dockHubT)
  root.style.setProperty('--chat-dock-server-t', v.dockServerT)
  root.dataset.chatDock = Number(v.p) > 0.85 ? 'on' : 'off'
}

/** Session list + right inspector widths: 1:1 pointer-locked drag with continuous single-rail icon-dock morph & spring settle. */
function usePaneWidths({ desktop, collapsed, onSetCollapsed, containerEl }: { desktop: boolean; collapsed: boolean; onSetCollapsed: (next: boolean) => void; containerEl: HTMLElement | null }) {
  const [listW, setListW] = useState<number>(() => {
    try { const v = JSON.parse(localStorage.getItem(LAYOUT_KEY) || '{}'); return typeof v.listW === 'number' ? clampWidth(v.listW, 200, 420) : 268 } catch { return 268 }
  })
  const [inspectorW, setInspectorW] = useState<number>(() => {
    try { const v = JSON.parse(localStorage.getItem(LAYOUT_KEY) || '{}'); return sanitizePersistedInspectorWidth(v.inspectorW, defaultInspectorWidth()) } catch { return defaultInspectorWidth() }
  })
  const [isDocked, setIsDocked] = useState<boolean>(() => desktop && collapsed)
  const [isMorphing, setIsMorphing] = useState<boolean>(() => desktop && collapsed)

  const widths = useRef({ list: listW, inspector: inspectorW })
  const effectiveInspectorRef = useRef<number>(inspectorW)
  const livePaneWRef = useRef<number>(desktop && collapsed ? CHAT_DOCK_W : listW)
  const draggingRef = useRef(false)
  const inspectorDraggingRef = useRef(false)
  const desktopRef = useRef(desktop)
  const collapsedRef = useRef(collapsed)
  const containerElRef = useRef<HTMLElement | null>(containerEl)
  const lastHandledCollapsedRef = useRef(collapsed)
  const onSetCollapsedRef = useRef(onSetCollapsed)
  desktopRef.current = desktop
  collapsedRef.current = collapsed
  containerElRef.current = containerEl
  onSetCollapsedRef.current = onSetCollapsed

  const springRef = useRef<{ raf: number; target: number; vel: number; lastTs: number } | null>(null)

  const stopSpring = useCallback(() => {
    if (springRef.current) {
      cancelAnimationFrame(springRef.current.raf)
      springRef.current = null
    }
  }, [])

  const syncEffectiveInspectorW = useCallback((overridePaneW?: number, targetContainer?: HTMLElement | null) => {
    if (inspectorDraggingRef.current) return
    const liveW = typeof overridePaneW === 'number' ? overridePaneW : livePaneWRef.current
    const fallbackRail = desktopRef.current ? mergedRailWidthFor(liveW) : 50
    let bounds
    if (typeof overridePaneW === 'number' && desktopRef.current && typeof window !== 'undefined' && window.innerWidth > 0) {
      bounds = {
        containerWidth: Math.max(0, window.innerWidth - fallbackRail),
        leftPaneWidth: liveW,
      }
    } else {
      bounds = measureInspectorContainerBounds({
        containerEl: targetContainer ?? containerElRef.current,
        containerSelector: '.page.chat',
        leftPaneSelector: '.chat-list',
        fallbackOuterRailW: fallbackRail,
        fallbackLeftPaneW: liveW,
      })
    }
    const effective = clampInspectorWidth(widths.current.inspector, bounds)
    effectiveInspectorRef.current = effective
    document.documentElement.style.setProperty('--cx-inspector-w', effective + 'px')
  }, [])

  const paintLivePaneW = useCallback((w: number) => {
    livePaneWRef.current = w
    applyDockMorphCss(w, desktopRef.current)
    syncEffectiveInspectorW(w)
    const p = desktopRef.current ? morphProgressForWidth(w) : 0
    const nextMorphing = p > 0.01
    const nextDocked = p > 0.5
    setIsMorphing((prev) => (prev === nextMorphing ? prev : nextMorphing))
    setIsDocked((prev) => (prev === nextDocked ? prev : nextDocked))
  }, [syncEffectiveInspectorW])

  const animatePaneTo = useCallback((targetW: number, initialVel = 0) => {
    stopSpring()
    const clampedTarget = clampWidth(targetW, CHAT_DOCK_W, CHAT_EXPANDED_MAX_W)
    const reduceMotion = typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
    if (reduceMotion || !desktopRef.current) {
      paintLivePaneW(clampedTarget)
      return
    }
    const stateObj = { raf: 0, target: clampedTarget, vel: initialVel, lastTs: performance.now() }
    const tick = (now: number) => {
      const dt = (now - stateObj.lastTs) / 1000
      stateObj.lastTs = now
      const next = stepSpring(livePaneWRef.current, stateObj.vel, stateObj.target, dt)
      stateObj.vel = next.vel
      paintLivePaneW(next.pos)
      if (next.settled) {
        springRef.current = null
      } else {
        stateObj.raf = requestAnimationFrame(tick)
      }
    }
    springRef.current = stateObj
    stateObj.raf = requestAnimationFrame(tick)
  }, [paintLivePaneW, stopSpring])

  useEffect(() => { widths.current = { list: listW, inspector: inspectorW } }, [listW, inspectorW])

  useEffect(() => {
    const sync = () => syncEffectiveInspectorW(undefined, containerEl)
    sync()
    window.addEventListener('resize', sync)
    let ro: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined' && containerEl) {
      ro = new ResizeObserver(sync)
      ro.observe(containerEl)
      const listEl = containerEl.querySelector<HTMLElement>('.chat-list')
      if (listEl) ro.observe(listEl)
    }
    return () => {
      window.removeEventListener('resize', sync)
      ro?.disconnect()
    }
  }, [inspectorW, containerEl, desktop, syncEffectiveInspectorW])

  useEffect(() => () => {
    if (draggingRef.current || inspectorDraggingRef.current) {
      document.body.classList.remove('is-pane-resizing')
    }
  }, [])

  // Initial & breakpoint sync (reset dock CSS cleanly if leaving desktop breakpoint)
  useEffect(() => {
    stopSpring()
    const nextW = desktop && collapsedRef.current ? CHAT_DOCK_W : widths.current.list
    paintLivePaneW(nextW)
    return () => {
      stopSpring()
    }
  }, [desktop, paintLivePaneW, stopSpring])

  // React to external sidebar toggle button (`strip-sidebar-toggle`) with the same silky spring
  useEffect(() => {
    if (!desktop) { lastHandledCollapsedRef.current = collapsed; return }
    if (lastHandledCollapsedRef.current === collapsed) return
    lastHandledCollapsedRef.current = collapsed
    if (draggingRef.current) return
    const target = collapsed ? CHAT_DOCK_W : Math.max(220, widths.current.list)
    animatePaneTo(target, 0)
  }, [desktop, collapsed, animatePaneTo])

  useEffect(() => {
    try { localStorage.setItem(LAYOUT_KEY, JSON.stringify({ listW, inspectorW })) } catch { /* storage blocked: the width still applies this session */ }
  }, [listW, inspectorW])

  const expandDock = useCallback(() => {
    if (!desktopRef.current) return
    lastHandledCollapsedRef.current = false
    onSetCollapsedRef.current(false)
    animatePaneTo(Math.max(220, widths.current.list), 0)
  }, [animatePaneTo])

  const collapseDock = useCallback(() => {
    if (!desktopRef.current) return
    if (livePaneWRef.current >= CHAT_EXPANDED_MIN_W) {
      widths.current.list = Math.round(livePaneWRef.current)
      setListW(widths.current.list)
    }
    lastHandledCollapsedRef.current = true
    onSetCollapsedRef.current(true)
    animatePaneTo(CHAT_DOCK_W, 0)
  }, [animatePaneTo])

  const toggleDock = useCallback(() => {
    const targetIsCollapsed = springRef.current ? springRef.current.target <= CHAT_DOCK_W + 2 : morphProgressForWidth(livePaneWRef.current) > 0.5
    if (targetIsCollapsed) expandDock()
    else collapseDock()
  }, [collapseDock, expandDock])

  const startListDrag = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    e.preventDefault()
    stopSpring()
    const handle = e.currentTarget
    const appLeft = handle.closest('.app')?.getBoundingClientRect().left ?? 0
    const startTotalX = desktopRef.current ? mergedTotalXFor(livePaneWRef.current) : livePaneWRef.current
    const grabOffset = e.clientX - (appLeft + startTotalX)
    let nextW = livePaneWRef.current
    let prevW = nextW
    let prevTs = performance.now()
    let velW = 0
    let frame = 0

    draggingRef.current = true
    handle.setPointerCapture?.(e.pointerId)
    handle.classList.add('is-dragging')
    document.body.classList.add('is-pane-resizing')

    const apply = () => {
      frame = 0
      paintLivePaneW(nextW)
    }
    const move = (ev: PointerEvent) => {
      const now = performance.now()
      const dt = Math.max(0.004, (now - prevTs) / 1000)
      if (desktopRef.current) {
        const rawTotal = ev.clientX - appLeft - grabOffset
        nextW = paneWidthForMergedTotalX(rawTotal)
      } else {
        const rawW = ev.clientX - appLeft - grabOffset
        nextW = clampWidth(rawW, CHAT_EXPANDED_MIN_W, CHAT_EXPANDED_MAX_W)
      }
      const instVel = (nextW - prevW) / dt
      velW = velW * 0.65 + instVel * 0.35
      prevW = nextW
      prevTs = now
      if (nextW >= CHAT_MORPH_START_W) {
        widths.current.list = Math.round(clampWidth(nextW, CHAT_EXPANDED_MIN_W, CHAT_EXPANDED_MAX_W))
      }
      if (frame === 0) frame = requestAnimationFrame(apply)
    }
    const end = () => {
      if (frame !== 0) { cancelAnimationFrame(frame); apply() }
      draggingRef.current = false
      handle.classList.remove('is-dragging')
      document.body.classList.remove('is-pane-resizing')
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', end)
      window.removeEventListener('pointercancel', end)

      if (!desktopRef.current) {
        const clamped = Math.round(clampWidth(nextW, CHAT_EXPANDED_MIN_W, CHAT_EXPANDED_MAX_W))
        widths.current.list = clamped
        setListW(clamped)
        return
      }

      if (nextW > CHAT_DOCK_W && nextW < CHAT_MORPH_START_W) {
        const { targetW, collapsed: nextCollapsed } = settleTargetWidth(nextW, velW, widths.current.list)
        lastHandledCollapsedRef.current = nextCollapsed
        onSetCollapsedRef.current(nextCollapsed)
        if (!nextCollapsed) {
          widths.current.list = Math.round(targetW)
          setListW(widths.current.list)
        }
        animatePaneTo(targetW, clampWidth(velW, -900, 900))
      } else if (nextW <= CHAT_DOCK_W + 0.5) {
        paintLivePaneW(CHAT_DOCK_W)
        lastHandledCollapsedRef.current = true
        onSetCollapsedRef.current(true)
      } else {
        const clamped = Math.round(clampWidth(nextW, CHAT_EXPANDED_MIN_W, CHAT_EXPANDED_MAX_W))
        widths.current.list = clamped
        setListW(clamped)
        paintLivePaneW(clamped)
        lastHandledCollapsedRef.current = false
        onSetCollapsedRef.current(false)
      }
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', end)
    window.addEventListener('pointercancel', end)
  }, [animatePaneTo, paintLivePaneW, stopSpring])

  const startInspectorDrag = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    e.preventDefault()
    const handle = e.currentTarget
    const container = handle.closest<HTMLElement>('.page.chat') ?? containerElRef.current
    const panelEl = handle.parentElement?.querySelector<HTMLElement>('.cx-inspector:not(.orca-sidebar-expanded)')
    const renderedW = panelEl?.getBoundingClientRect().width ?? 0
    const startX = e.clientX
    const base = renderedW > 0 ? Math.round(renderedW) : effectiveInspectorRef.current
    let next = base
    let moved = false
    let frame = 0
    inspectorDraggingRef.current = true
    handle.setPointerCapture?.(e.pointerId)
    handle.classList.add('is-dragging')
    document.body.classList.add('is-pane-resizing')
    const apply = () => {
      frame = 0
      document.documentElement.style.setProperty('--cx-inspector-w', next + 'px')
      effectiveInspectorRef.current = next
    }
    const move = (ev: PointerEvent) => {
      if (Math.abs(ev.clientX - startX) >= 1) moved = true
      const liveW = livePaneWRef.current
      const bounds = measureInspectorContainerBounds({
        containerEl: container,
        containerSelector: '.page.chat',
        leftPaneSelector: '.chat-list',
        fallbackOuterRailW: desktopRef.current ? mergedRailWidthFor(liveW) : 50,
        fallbackLeftPaneW: liveW,
      })
      next = clampInspectorWidth(base + (startX - ev.clientX), bounds)
      if (frame === 0) frame = requestAnimationFrame(apply)
    }
    const end = () => {
      if (frame !== 0) { cancelAnimationFrame(frame); apply() }
      inspectorDraggingRef.current = false
      try { handle.releasePointerCapture?.(e.pointerId) } catch { /* ignore */ }
      handle.classList.remove('is-dragging')
      document.body.classList.remove('is-pane-resizing')
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', end)
      window.removeEventListener('pointercancel', end)
      if (moved) {
        widths.current.inspector = effectiveInspectorRef.current
        setInspectorW(effectiveInspectorRef.current)
      }
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', end)
    window.addEventListener('pointercancel', end)
  }, [])

  return { listW, inspectorW, isDocked, isMorphing, startListDrag, startInspectorDrag, expandDock, collapseDock, toggleDock }
}

/* ---------------- conversation ---------------- */
function Conversation({ session, agent, allAgents, allDevices, sessions, projects, projectBotIds, base, runs, loading, phone, scrollTarget = null, onConsumeScrollTarget, initialPendingSend, pendingOpen = false, abortSendAt, openInfoSeq = 0, canUnarchive = false, onUnarchive, onTitle, onNew, onNewProjectSession, onOpenProjectSettings, onEditBot, onOpenWorkSession, onOpenProjectSessions, onBackToProjectBot, onOpenDevicesModal, onCreateProject, onConfigureChiefModel, canOpenChiefQuickApi = false, readyChiefLocalAgents = [], activatingChiefKey = null, onUseLocalChief, onCwd, onRename, onSessionsChanged, onStopExternal, onResult, onForkMessage, onArchive, onResizeInspector, onStatusChange, onPhoneFilesChange, phoneOpenFilesSeq = 0, onPhoneOwnershipChange, phoneOpenOwnershipSeq = 0, phoneOpenOptionsSeq = 0, go }: {
  session: Session; agent: Agent; allAgents: Agent[]; allDevices?: readonly Device[]; sessions: Session[]; projects: ProjectView[]; projectBotIds: ReadonlySet<string>; base: ChatMsg[]; runs: ReturnType<typeof useChatRuns>; loading: boolean; phone: boolean; scrollTarget?: ChatScrollTarget | null; onConsumeScrollTarget?: (token: string) => void
  onNew: () => void; onNewProjectSession: (project: ProjectView) => void; onOpenProjectSettings: (project: ProjectView) => void; onEditBot?: (tab?: BotSettingsTab) => void
  onOpenWorkSession?: (sessionId: string) => void
  onOpenProjectSessions?: (project: ProjectView) => void
  onBackToProjectBot?: (project: ProjectView) => void
  onOpenDevicesModal?: (tab: 'list' | 'add') => void
  onCreateProject?: () => void
  onConfigureChiefModel?: () => void
  canOpenChiefQuickApi?: boolean
  readyChiefLocalAgents?: readonly ReadyChiefLocalOption[]
  activatingChiefKey?: string | null
  onUseLocalChief?: (opt: ReadyChiefLocalOption) => void
  openInfoSeq?: number
  canUnarchive?: boolean
  onUnarchive?: () => void
  /** switch the session's working directory in place (PATCH /sessions/:id) */ onCwd: (cwd: string) => void
  onRename: (title: string) => void; onSessionsChanged: () => void
  onStopExternal: () => void; onResult: (id: string, text: string, on: boolean) => void; onForkMessage: (at?: number, seq?: number) => void; onArchive: () => void; go: PageProps['go']
  /** Drag handle for the right inspector width (kept on the desktop panes). */
  onResizeInspector?: (e: React.PointerEvent<HTMLDivElement>) => void
  /** Report live turn/decision state up to mobile navigation chrome. */
  onStatusChange?: (state: 'running' | 'waiting_user' | 'idle', workingMode?: WorkingMode) => void
  /** Report open file count up to mobile navigation chrome so users can reopen saved files anytime. */
  onPhoneFilesChange?: (sid: string, count: number) => void
  /** Incrementing trigger from PhoneConvBar to reopen the session's saved file preview modal. */
  phoneOpenFilesSeq?: number
  /** Report compact mobile session ownership micro-pill state up to PhoneConvBar / PhoneDirectHeader. */
  onPhoneOwnershipChange?: (sid: string, pill: { label: string; urgent: boolean } | null) => void
  /** Incrementing trigger from mobile micro-pill to open the Session Ownership Bottom Sheet. */
  phoneOpenOwnershipSeq?: number
  /** Incrementing trigger from Keeper Profile Sheet to open the low-frequency session options sheet on demand. */
  phoneOpenOptionsSeq?: number
; onTitle?: (title: string) => void
  /** Hand-over from the draft page: its first message is already "sent" optimistically. */ initialPendingSend?: PendingSend
  /** Draft session is still being created on the hub (`POST /sessions` in flight): skip premature `/snapshot` 404s. */ pendingOpen?: boolean
  /** The first-message delivery failed: drop the optimistic bubble/working header and return the text to the composer. */ abortSendAt?: number }) {
  const t = useT(); const lang = useLang()
  const { toast, online, devices: storeDevices, inbox: demoInbox, handledIds: demoHandledIds, tasks: demoTasks } = useStore()
  const devices = allDevices ?? storeDevices
  const hub = useHub()
  const demoOn = useDemoMode()
  const hk = hub ? hubKey(hub) : ''
  const agentDeviceOffline = agent.state === 'offline' || (!!agent.deviceId && devices.find((d) => d.id === agent.deviceId)?.state === 'offline')
  const deviceOnline = online && !agentDeviceOffline
  const tl = useTodoLaunch()
  const patchSession = useDeferredSessionPatch()
  const sid = session.id
  const botProject = useMemo(
    () => projects.find((p) => p.status !== 'archived' && (p.botSessionId === session.id || (Boolean(agent.projectId) && p.id === agent.projectId))),
    [projects, session.id, agent.projectId],
  )
  const ownerProject = useMemo(
    () => (!botProject && session.projectId ? projects.find((p) => p.status !== 'archived' && p.id === session.projectId) : undefined),
    [botProject, projects, session.projectId],
  )
  const ownerKeeperAgent = useMemo(
    () => (ownerProject ? findProjectBotAgent(ownerProject, allAgents) : undefined),
    [ownerProject, allAgents],
  )
  const isAnywhereSession = agent.kind === 'super'
  const awaitingChiefModel = isAnywhereSession && agent.awaitingModel === true
  const handleChiefModelSetup = useCallback(() => {
    if (onConfigureChiefModel) onConfigureChiefModel()
    else go('settings', 'agents')
  }, [onConfigureChiefModel, go])
  const activeProjectId = botProject?.id ?? ownerProject?.id
  const botProjectSessionsCount = useMemo(
    () => (botProject
      ? sessions.filter((s) => s.projectId === botProject.id && s.state !== 'archived' && s.id !== botProject.botSessionId && !projectBotIds.has(s.agentId)).length
      : 0),
    [botProject, sessions, projectBotIds],
  )
  const extractionInbox = useExtractionInbox()
  const completedInbox = useCompletedInbox()
  const completedAcceptances = useMemo(
    () => completedInbox.items.flatMap((it) => (it.kind === 'acceptance' ? [it.acceptance] : [])),
    [completedInbox.items],
  )
  const [reworkQuote, setReworkQuote] = useState<{ acceptanceId: string; title: string } | null>(null)
  const [mobileAccId, setMobileAccId] = useState<string | null>(null)
  const [humanStopToastVisible, setHumanStopToastVisible] = useState(false)
  const [leaseBusy, setLeaseBusy] = useState(false)
  const [localLeaseUntil, setLocalLeaseUntil] = useState<number | null>(null)
  const [leaseWaitingTasks, setLeaseWaitingTasks] = useState<WaitingLeaseTaskDto[]>([])
  const [snoozedWaitingIds, setSnoozedWaitingIds] = useState<Set<string>>(() => new Set())
  const [leaseServerMode, setLeaseServerMode] = useState<'observer' | 'active' | 'none'>('none')
  const [leaseServerStoppedAt, setLeaseServerStoppedAt] = useState<number | null>(null)
  const [userQuietHintDismissed, setUserQuietHintDismissed] = useState<boolean>(() => isUserSessionQuietHintDismissed())
  const [phoneOwnershipSheetOpen, setPhoneOwnershipSheetOpen] = useState(false)
  const [serverHandbackSessions, setServerHandbackSessions] = useState<PendingHandbackSessionDto[]>([])
  const [handbackTick, setHandbackTick] = useState(0)
  const [dismissedServerHandbackIds, setDismissedServerHandbackIds] = useState<Set<string>>(() => new Set())
  const [keepExclusiveIds, setKeepExclusiveIds] = useState<Set<string>>(() => new Set())
  const lastLeaseHeartbeatRef = useRef<number>(0)
  const hiddenAtRef = useRef<number | null>(null)
  const openAcceptanceInPlaceRef = useRef<(acceptanceId?: string) => void>(() => {})
  const requestReworkRef = useRef<(acceptance: Acceptance) => void>(() => {})

  useEffect(() => {
    setReworkQuote(null)
    setMobileAccId(null)
    setHumanStopToastVisible(false)
    setLocalLeaseUntil(null)
    setLeaseWaitingTasks([])
    setSnoozedWaitingIds(new Set())
    setLeaseServerMode('none')
    setLeaseServerStoppedAt(null)
    setPhoneOwnershipSheetOpen(false)
    lastLeaseHeartbeatRef.current = 0
  }, [sid])

  useEffect(() => subscribeRecentSubSessions(() => setHandbackTick((v) => v + 1)), [])

  const projectTranscriptEnv = useMemo(
    () => ({
      projects,
      sessions,
      agents: allAgents,
      devices,
      acceptances: extractionInbox.data.acceptances,
      draftingAcceptances: extractionInbox.data.draftingAcceptances,
      completedAcceptances,
      inboxLoading: extractionInbox.loading || completedInbox.loading,
      botProject,
      ownerProject,
      isAnywhereSession,
      go,
      onOpenAcceptance: (acceptanceId?: string) => openAcceptanceInPlaceRef.current(acceptanceId),
      onAcceptancesChanged: async () => {
        await Promise.all([extractionInbox.refresh(), completedInbox.refresh()])
      },
      onRequestReworkAcceptance: (acceptance: Acceptance) => requestReworkRef.current(acceptance),
      onOpenDoc: (docPath: string) => openDocQuickPreview({ path: docPath }),
    }),
    [
      projects,
      sessions,
      allAgents,
      devices,
      extractionInbox.data.acceptances,
      extractionInbox.data.draftingAcceptances,
      extractionInbox.loading,
      extractionInbox.refresh,
      completedAcceptances,
      completedInbox.loading,
      completedInbox.refresh,
      botProject,
      ownerProject,
      isAnywhereSession,
      go,
    ],
  )
  // Composer takeover: which pending request the user folded away (null = expanded). A new request expands.
  const [foldedDecision, setFoldedDecision] = useState<string | null>(null)
  // Optimistic send: bubble + ticking "working" header appear the instant send is pressed, before the hub/device react.
  // `turnBase` + `priorTurns` identify the turn this send creates so its header borrows our send time continuously
  // without restarting, and `anchorNodeId` lets us detect the echoed user message synchronously (no 1-frame double bubble).
  const [sendMark, setSendMark] = useState<{
    text: string
    attachments?: UserAttachment[]
    at: number
    inputId?: string
    turnBase: number
    priorTurns: ReadonlySet<number>
    priorTurnStarts: ReadonlyMap<number, number>
    anchorNodeId: string | null
  } | undefined>(
    initialPendingSend
      ? { ...initialPendingSend, turnBase: 1, priorTurns: new Set<number>(), priorTurnStarts: new Map<number, number>(), anchorNodeId: null }
      : undefined,
  )
  useEffect(() => { if (abortSendAt) setSendMark(undefined) }, [abortSendAt])
  const [replyTo, setReplyTo] = useState<{ id: string; text: string } | null>(null)
  const [renameOpen, setRenameOpen] = useState(false)
  const [renameText, setRenameText] = useState('')
  const liveOn = useLiveMode()
  const ls = useLiveSession(liveOn ? sid : undefined, { pendingOpen })
  const events = liveOn ? ls.events : runs.data.events[sid]
  // Live sessions consume the incrementally folded, reference-stable `Transcript` straight from `sessionStore`
  // (0ms switch, zero O(N) full re-fold per 33ms streaming delta).
  const tr = useMemo(
    () => (liveOn && base.length === 0 && ls.transcript ? ls.transcript : foldEvents([...chatToEvents(base), ...(events ?? [])])),
    [liveOn, base, ls.transcript, events],
  )
  /** Highest turn number seen (turns is a sparse Record keyed by turn number, not an array). */
  const lastTurnNumber = useMemo(() => Math.max(0, ...Object.keys(tr.turns).map((k) => Number(k))), [tr.turns])
  // Right-hand inspector (contract §2): unified Orca 5-tab sidebar for all sessions (including Project Bots).
  // For a Project Bot whose runtime lives on a different host than the project's bound device, resolve files
  // against the project's bound device/rootPath while still keying open files and subagents by this session (`sid`).
  const projectDevice = botProject ? devices.find((d) => d.id === botProject.deviceId) : undefined
  const sessionDevice = agent.deviceId ? devices.find((d) => d.id === agent.deviceId) : undefined
  const inspectorFileOnline = botProject
    ? online && (projectDevice ? projectDevice.state !== 'offline' : botProject.deviceOnline !== false)
    : (deviceOnline || (sessionDevice !== undefined && online && sessionDevice.state !== 'offline'))
  const projectFileSessionId = useMemo(() => {
    if (!botProject || !botProject.deviceId || botProject.deviceId === agent.deviceId) return sid
    const agentById = new Map(allAgents.map((a) => [a.id, a]))
    const child = sessions.find((s) =>
      s.id !== sid
      && s.projectId === botProject.id
      && s.state !== 'archived'
      && (agentById.get(s.agentId)?.deviceId === botProject.deviceId || s.agentId.startsWith(`${botProject.deviceId}:`)),
    )
    return child?.id ?? sid
  }, [botProject, agent.deviceId, allAgents, sessions, sid])
  const inspectorCwd = botProject?.rootPath || (ls.meta ?? ls.pendingMeta)?.cwd || session.cwd
  const inspector = useInspector({
    sessionId: sid,
    fileSessionId: projectFileSessionId,
    fileDeviceOnline: inspectorFileOnline,
    events: events ?? [],
    enabled: !phone,
    deviceOnline,
    cwd: inspectorCwd,
  })
  // Legacy Chief-started sessions did not store delivery provenance: label their first user message as the Chief's kickoff.
  const viewNodes = useMemo(() => markChiefKickoff(tr.nodes, session.startedBy), [tr.nodes, session.startedBy])
  // Detect the echoed user message synchronously during render (never a post-paint effect) so the optimistic bubble
  // hands over to the real `<UserMsg>` in the exact same commit — zero 1-frame double bubble flash.
  const echoed = useMemo(() => {
    if (!sendMark) return false
    const needle = sendMark.text.trim()
    const hasAtt = (sendMark.attachments?.length ?? 0) > 0
    let startIdx = 0
    if (sendMark.anchorNodeId !== null) {
      const idx = viewNodes.findIndex((n) => n.id === sendMark.anchorNodeId)
      if (idx >= 0) startIdx = idx + 1
    }
    for (let i = startIdx; i < viewNodes.length; i++) {
      const n = viewNodes[i]!
      if (n.k !== 'user' || n.from !== 'you') continue
      if (sendMark.inputId && n.id === sendMark.inputId) return true
      const textMatch = n.text.trim() === needle && (!hasAtt || (n.attachments?.length ?? 0) > 0)
      if (!textMatch) continue
      if (startIdx > 0 || sendMark.anchorNodeId === null || n.at >= sendMark.at - 60_000) return true
    }
    return false
  }, [sendMark, viewNodes])
  // Revoke optimistic `blob:` URLs once the real user message has echoed into the transcript, or on unmount.
  const revokedMarkAtRef = useRef<number | null>(null)
  const latestSendMarkRef = useRef(sendMark)
  latestSendMarkRef.current = sendMark
  useEffect(() => {
    if (!liveOn || !echoed || !sendMark?.attachments?.length) return
    if (revokedMarkAtRef.current === sendMark.at) return
    revokedMarkAtRef.current = sendMark.at
    if (typeof URL.revokeObjectURL !== 'function') return
    for (const a of sendMark.attachments) {
      if (a.preview?.startsWith('blob:')) URL.revokeObjectURL(a.preview)
    }
  }, [liveOn, echoed, sendMark])
  useEffect(() => () => {
    const cur = latestSendMarkRef.current
    if (!liveOn || !cur?.attachments?.length || revokedMarkAtRef.current === cur.at) return
    revokedMarkAtRef.current = cur.at
    if (typeof URL.revokeObjectURL !== 'function') return
    for (const a of cur.attachments) {
      if (a.preview?.startsWith('blob:')) URL.revokeObjectURL(a.preview)
    }
  }, [liveOn])
  // Resolve the turn number created by this send: prefer `turnBase`, falling back to any new turn or reused
  // turn number whose `startedAt` changed after send (covers engine restarts / non-contiguous turn numbering
  // without spawning a duplicate running header).
  const matchedTurn = useMemo(() => {
    if (!sendMark) return undefined
    const baseMeta = tr.turns[sendMark.turnBase]
    if (baseMeta !== undefined && baseMeta.startedAt !== sendMark.priorTurnStarts.get(sendMark.turnBase)) {
      return sendMark.turnBase
    }
    let candidate: number | undefined
    let candidateStart = -Infinity
    for (const [k, meta] of Object.entries(tr.turns)) {
      const num = Number(k)
      if (!Number.isFinite(num)) continue
      const prevStart = sendMark.priorTurnStarts.get(num)
      if (prevStart !== undefined && meta.startedAt === prevStart) continue
      if (meta.startedAt > candidateStart || (meta.startedAt === candidateStart && (candidate === undefined || num > candidate))) {
        candidate = num
        candidateStart = meta.startedAt
      }
    }
    return candidate ?? sendMark.turnBase
  }, [sendMark, tr.turns])
  // Safety net: a send that never reaches the hub (and never starts a turn) must not tick forever.
  useEffect(() => {
    if (!sendMark || (matchedTurn !== undefined && tr.turns[matchedTurn] !== undefined)) return
    const id = window.setTimeout(() => setSendMark((cur) => (cur && cur.at === sendMark.at ? undefined : cur)), 60_000)
    return () => window.clearTimeout(id)
  }, [sendMark, matchedTurn, tr.turns])
  // Live truth first: the sessions LIST can be up to a poll interval stale, so `session.state` here would keep the composer
  // saying "running, messages will queue" for up to ~12s after a turn had already ended. The mux `meta` frame is per-event.
  const liveState = liveOn ? (ls.meta?.state ?? session.state) : session.state
  const running = liveOn ? liveState === 'running' || tr.state === 'running' : runs.live.includes(sid)
  const liveWorkingMode = liveOn
    ? (ls.meta ? ls.meta.workingMode : (tr.workingMode ?? session.workingMode))
    : tr.workingMode
  const isMonitoring = liveWorkingMode === 'monitoring'
  const liveBackgroundTasks = useMemo(
    () => (liveOn
      ? (ls.meta ? (ls.meta.backgroundTasks ?? []) : (tr.backgroundTasks ?? session.backgroundTasks ?? []))
      : (tr.backgroundTasks ?? [])),
    [liveOn, ls.meta, tr.backgroundTasks, session.backgroundTasks],
  )
  const activeTurnYielded = useMemo(() => {
    const entries = Object.values(tr.turns)
    for (let i = entries.length - 1; i >= 0; i--) {
      const tm = entries[i]
      if (tm && tm.endedAt === undefined) return tm.monitoring === true
    }
    return false
  }, [tr.turns])
  const isWaitingBgTasks = running && (isMonitoring || activeTurnYielded)
  // One timer from the send press: the turn this send created starts its header at `sendMark.at` instead of the later
  // `turn_started` timestamp (engine boot time is part of what the user is waiting for). Also clamp `activeSince`
  // while `workedMs === 0` so handing off from `<PendingWorkHeader>` to `<TurnHeader>` keeps the exact same stopwatch.
  const displayTurns = useMemo(() => {
    const t = sendMark && matchedTurn !== undefined ? tr.turns[matchedTurn] : undefined
    if (!sendMark || matchedTurn === undefined || !t || t.startedAt <= sendMark.at) return tr.turns
    const clampActiveSince = t.endedAt === undefined
      && !t.monitoring
      && (t.workedMs ?? 0) === 0
      && t.activeSince !== undefined
      && t.activeSince > sendMark.at
    return {
      ...tr.turns,
      [matchedTurn]: {
        ...t,
        startedAt: sendMark.at,
        ...(clampActiveSince ? { activeSince: sendMark.at } : {}),
      },
    }
  }, [tr.turns, sendMark, matchedTurn])
  const sendTurn = sendMark && matchedTurn !== undefined ? tr.turns[matchedTurn] : undefined
  const workDone = sendTurn?.endedAt !== undefined
  const showPendingHeader = liveOn && sendMark !== undefined && !workDone
  const showPendingBubble = liveOn && sendMark !== undefined && !echoed
  // Memoized so every streaming delta does not create a fresh object identity.
  const pendingForTranscript = useMemo(
    () => (sendMark && (showPendingHeader || showPendingBubble)
      ? { text: sendMark.text, ...(sendMark.attachments?.length ? { attachments: sendMark.attachments } : {}), at: sendMark.at, showHeader: showPendingHeader, showBubble: showPendingBubble }
      : undefined),
    [sendMark, showPendingHeader, showPendingBubble],
  )
  const extBusy = !running && liveState === 'running' && !isBot(agent)
  const cli = agent.kind === 'cli' || agent.kind === 'device-bot'
  const bareAgentId = (session.agentId.split(':').pop() ?? '').toLowerCase()
  const supportsLiveSteer = agent.delivery?.interrupt !== undefined
    ? agent.delivery.interrupt
    : agent.steer !== undefined
      ? agent.steer
      : (bareAgentId === 'claude' || bareAgentId === 'codex')
  const isBusy = running || extBusy || showPendingHeader
  // While monitoring background tasks, the foreground model is yielded and ready for immediate human input (`when: 'now'`).
  const foregroundBusy = (running && !isMonitoring) || extBusy || showPendingHeader
  const effectiveMeta = ls.meta ?? ls.pendingMeta
  const sessionCwd = effectiveMeta?.cwd ?? session.cwd
  const sessionCmds = useSessionCommands(liveOn ? sid : undefined, { enabled: liveOn && deviceOnline && !pendingOpen, hubKey: hk || undefined })
  const agentCmds = useAgentCommands(
    liveOn && agent.deviceId && deviceOnline && !(effectiveMeta?.commands?.length || sessionCmds.data?.commands?.length) ? agent.id : undefined,
    agent.deviceId,
    sessionCwd && !sessionCwd.startsWith('~') ? sessionCwd : undefined,
  )
  const liveCommands = pickNonEmptyList(effectiveMeta?.commands, sessionCmds.data?.commands, session.commands, agentCmds.data?.commands)
  const liveModes = pickNonEmptyList(effectiveMeta?.availableModes, sessionCmds.data?.modes, session.availableModes, agentCmds.data?.modes)
  const liveModeId = resolveEffectiveModeId(effectiveMeta, sessionCmds.data?.modeId, session.modeId)
  const livePlanMode = effectiveMeta?.planMode !== undefined
    ? effectiveMeta.planMode
    : (effectiveMeta?.modeId !== undefined
        ? effectiveMeta.modeId === 'plan'
        : (sessionCmds.data?.planMode ?? session.planMode ?? (liveModeId === 'plan')))
  const supportsPlan = liveOn
    ? Boolean(
        livePlanMode
        || agent.planMode === true
        || liveCommands.some((c) => c.name === 'plan' || c.modeAction === 'plan')
        || liveModes.some((m) => m.id === 'plan'),
      )
    : agent.kind === 'cli' || agent.kind === 'device-bot'
  const canLiveCompact = (agent.compact === true || liveCommands.some((c) => c.name === 'compact' || c.modeAction === 'compact')) && !isBusy
  const queue = liveOn
    ? (ls.queue?.items ?? []).map((item) => {
        const origin = item.origin
        const cancellable = item.cancellable !== undefined ? item.cancellable : true
        const previewText = item.preview?.trim() || '…'
        const textTruncated = item.textTruncated === true
          || (item.text === undefined && (item.preview?.length ?? 0) >= 200)
        return {
          id: item.inputId,
          text: previewText,
          ...(item.text ? { fullText: item.text } : {}),
          ...(textTruncated ? { textTruncated: true } : {}),
          at: item.enqueuedAt ?? Date.now(),
          ...(origin ? { origin } : {}),
          cancellable,
        }
      })
    : runs.data.queue[sid] ?? []
  const prefs = runs.data.prefs[sid] ?? runs.data.agentPrefs[agent.id] ?? defaultPrefs(!!session.writes)
  const runtimeInfo = useMemo(() => {
    for (let i = tr.nodes.length - 1; i >= 0; i--) {
      const n = tr.nodes[i]!
      if (n.k === 'info' && n.model) return n
    }
    return undefined
  }, [tr.nodes])
  const actualModel = runtimeInfo?.k==='info'&&runtimeInfo.model ? runtimeInfo.model : agent.model
  const draft = runs.data.drafts[sid] ?? { text: '', attachments: [] }
  const todos = tl.todosOf(sid)
  // A Bot (super | server-bot) runs on the platform runtime, not a CLI: permission tiers, the workspace directory and
  // "read-only" do not apply to it — it still switches model/effort through the same catalogue (§6.4).
  const isBotAgent = isBot(agent)
  const engine = !cli ? PLATFORM_ENGINE : ENGINES.find((e) => agent.name.toLowerCase().includes(e.command.split(' ')[0]) || e.models.some((m) => m.id === agent.model)) ?? ENGINES[0]
  // Live model / effort: the device catalogue is the only source of options; the session meta & bot settings are the current truth.
  const catalog = useAgentCatalog(liveOn && agent.deviceId && deviceOnline && !awaitingChiefModel ? agent.id : undefined, agent.deviceId)
  const sessionModelValue = effectiveMeta?.model ?? session.model
  const liveModelValue = sessionModelValue ?? catalog.data?.model ?? agent.preferences?.model ?? (runtimeInfo?.k === 'info' ? runtimeInfo.model : undefined)
  const catalogMatchesModel = !sessionModelValue || !catalog.data?.model || sessionModelValue === catalog.data.model
  const prefMatchesModel = !sessionModelValue || !agent.preferences?.model || sessionModelValue === agent.preferences.model
  const liveEffortValue = effectiveMeta?.effort
    ?? session.effort
    ?? (catalogMatchesModel ? catalog.data?.effort : undefined)
    ?? (prefMatchesModel ? agent.preferences?.effort : undefined)
    ?? (runtimeInfo?.k === 'info' && (!sessionModelValue || runtimeInfo.model === sessionModelValue) ? runtimeInfo.effort : undefined)
  const catalogWindow = liveOn ? modelOf(catalog.data, liveModelValue)?.contextWindow : undefined
  const window_ = catalogWindow ?? engine.models.find((m) => m.id === (prefs.model ?? engine.models[0].id))?.window ?? 200_000
  const hasRealUsage = tr.usage?.used !== undefined && (tr.usage.window ?? window_) > 0
  const estimatedUsageTokens = useMemo(() => (hasRealUsage || !cli ? 0 : estimateTokens(tr.nodes)), [hasRealUsage, cli, tr.nodes])
  const usage = useMemo(
    () => (hasRealUsage
      ? { used: tr.usage!.used!, window: tr.usage!.window ?? window_, real: true }
      : cli ? { used: estimatedUsageTokens, window: window_, real: false } : undefined),
    [hasRealUsage, tr.usage, window_, cli, estimatedUsageTokens],
  )
  const catalogNote = awaitingChiefModel ? t('chat.chief.needModelComposer') : !deviceOnline ? t('pick.offline') : catalog.loading ? t('cx.model.loading') : catalog.error ? errText(t, catalog.error.code, catalog.error.details, catalog.error.message) : catalog.data && !catalog.data.canSwitch ? t('cx.model.nextSession') : undefined
  const [configuringModel, setConfiguringModel] = useState(false)
  useEffect(() => { setConfiguringModel(false) }, [sid])
  const configureSession = useCallback(async (patch: { model?: string; effort?: string; modeId?: string }) => {
    const isModelOrEffort = patch.model !== undefined || patch.effort !== undefined
    if (!liveOn) {
      if (isModelOrEffort) {
        runs.setPrefs(
          sid,
          !!session.writes,
          {
            ...(patch.model !== undefined ? { model: patch.model } : {}),
            ...(patch.effort !== undefined ? { effort: patch.effort as Effort } : {}),
          },
          agent.id,
        )
      }
      return
    }
    if (!online) { toast(t('chat.netOffline', { name: agent.name }), { tone: 'danger' }); return }
    if (agentDeviceOffline) { toast(errText(t, 'E_DEVICE_OFFLINE'), { tone: 'danger' }); return }
    if (isModelOrEffort && catalog.data && !catalog.data.canSwitch) {
      if (agent.deviceId) {
        const target = patch.model !== undefined ? catalog.data.models.find((m) => m.id === patch.model) : undefined
        const dropStaleEffort = patch.model !== undefined && patch.effort === undefined && Boolean(liveEffortValue)
          && Boolean(target) && (!target!.efforts?.length || !target!.efforts.some((e) => e.id === liveEffortValue))
        void patchAgentPreferences(agent.id, agent.deviceId, {
          ...(patch.model !== undefined ? { model: patch.model } : {}),
          ...(patch.effort !== undefined ? { effort: patch.effort } : (dropStaleEffort ? { effort: null } : {})),
        }).catch(() => undefined)
      }
      toast(t('cx.model.nextSession'))
      return
    }
    const targetModel = patch.model !== undefined ? catalog.data?.models.find((m) => m.id === patch.model) : undefined
    const dropStaleEffort = patch.model !== undefined && patch.effort === undefined && Boolean(liveEffortValue)
      && Boolean(targetModel) && (!targetModel!.efforts?.length || !targetModel!.efforts.some((e) => e.id === liveEffortValue))
    const body = {
      ...patch,
      ...(dropStaleEffort ? { effort: null } : {}),
      ...(patch.modeId !== undefined ? { planMode: patch.modeId === 'plan' } : {}),
      whenIdle: true,
    }
    if (isModelOrEffort) setConfiguringModel(true)
    try {
      const res = await patchSession(sid, body)
      if (res.deferred) {
        toast(deferredConfigToastText(t, patch, res.pendingConfig))
      } else {
        if (isModelOrEffort) {
          if (agent.deviceId) invalidateAgentCatalog(agent.id, agent.deviceId)
          void catalog.refresh()
        }
        onSessionsChanged()
      }
    } catch (e) {
      toast(apiErrorText(t, e), { tone: 'danger' })
    } finally {
      if (isModelOrEffort) setConfiguringModel(false)
    }
  }, [liveOn, runs, sid, session.writes, agent.id, agent.name, agent.deviceId, online, agentDeviceOffline, catalog, liveEffortValue, patchSession, onSessionsChanged, toast, t])
  const togglePlan = (next: boolean) => {
    if (!liveOn) { runs.setPrefs(sid, !!session.writes, { plan: next }, agent.id); return }
    if (!online) { toast(t('chat.netOffline', { name: agent.name }), { tone: 'danger' }); return }
    if (agentDeviceOffline) { toast(errText(t, 'E_DEVICE_OFFLINE'), { tone: 'danger' }); return }
    void patchSession(sid, { planMode: next, ...(!next && liveModeId === 'plan' ? { modeId: null } : {}), whenIdle: true })
      .then((res) => {
        if (res.deferred) toast(deferredConfigToastText(t, { planMode: next }, res.pendingConfig))
        else onSessionsChanged()
      })
      .catch((e) => toast(apiErrorText(t, e), { tone: 'danger' }))
  }
  const offline = agentDeviceOffline
  // The workspace control reads and writes the AGENT's device only: no device / offline / a running turn keeps it disabled,
  // and the trigger explains why instead of silently doing nothing.
  const workspaceDisabled = running || offline || !online || !agent.deviceId
  const workspaceReason = !agent.deviceId ? t('chat.workspace.noDevice') : offline || !online ? t('chat.workspace.offline') : running ? t('chat.workspace.busy') : undefined
  const liveConn = liveOn ? ls.conn : undefined
  const liveLastLiveAt = liveOn ? ls.lastLiveAt : null
  // Right after a send: our bubble is on screen but the engine has not started a turn yet (Codex opens its app-server /
  // thread first). Skip while the inline pending working header is already visible so the composer doesn't bounce.
  const lastNode = tr.nodes.at(-1)
  const awaitingStart = liveOn && !running && !offline && !showPendingHeader && lastNode?.k === 'user' && lastNode.from === 'you'
    && !tr.nodes.some((n) => n.k === 'assistant' || n.k === 'tool' || n.k === 'thought' || n.k === 'plan')
  const isArchived = session.state === 'archived'
  const activePage = useActivePage()
  const roReason = !isBotAgent && cli && offline ? t('cx.ro.offline', { name: agent.name }) : ''
  const showOfflineDock = Boolean(!isArchived && !awaitingChiefModel && roReason && !running)
  const showChiefModelDock = Boolean(!isArchived && awaitingChiefModel && viewNodes.length > 0 && !running)
  const notes = [
    isArchived ? t('chat.archived.banner') : awaitingChiefModel ? t('chat.chief.needModelDock') : !online ? t('chat.netOffline', { name: agent.name }) : (offline && !showOfflineDock) ? t(liveOn ? 'live.chat.offline' : 'chat.offlineQueue', { name: agent.name }) : extBusy ? t('chat.runningQueue') : awaitingStart ? t('chat.waitingStart', { name: agent.name }) : '',
  ].filter(Boolean)
  const sendDisabled = isArchived || !online || showOfflineDock || awaitingChiefModel
  const sendDisabledReason = isArchived ? t('chat.archived.readonlyHint') : awaitingChiefModel ? t('chat.chief.needModelComposer') : !online ? t('chat.netOffline', { name: agent.name }) : (showOfflineDock ? roReason : undefined)
  const liveUi = (rid: string) => dockUi(t, ls.answers.stateOf(rid), () => { void ls.answers.recheck(rid) })
  // ONE pending queue for the session: fold-order requests (question, approval, unknown) merged with the
  // late-join snapshot (`pendingRequestDetails`) and de-duplicated by request id. Agent kind never branches here.
  const pending = useMemo<DecisionItem[]>(() => {
    const items: DecisionItem[] = []
    for (const n of tr.nodes) {
      if (n.k === 'question' && !n.answers && !n.declined && !n.expired) items.push({ kind: 'question', id: n.id, at: n.at, node: n })
      else if (n.k === 'approval' && n.state === 'pending') {
        if (n.requestKind === 'unknown') items.push({ kind: 'unknown', id: n.id, at: n.at })
        else items.push({ kind: 'approval', id: n.id, at: n.at, node: n })
      }
    }
    // Snapshot entries the fold has no node for (raised before this client joined) join the same queue.
    const known = new Set(tr.nodes.flatMap((n) => (n.k === 'approval' || n.k === 'question' ? [n.id] : [])))
    for (const card of liveOn ? pendingCards(ls.pending, known) : []) {
      if (card.kind === 'approval') {
        items.push({ kind: 'approval', id: card.id, at: 0, node: { k: 'approval', id: card.id, action: card.action ?? '', detail: card.detail, options: card.options.filter((o): o is { id: string; kind: 'allow_once' | 'allow_always' | 'deny'; name: string } => o.kind === 'allow_once' || o.kind === 'allow_always' || o.kind === 'deny'), state: 'pending', at: 0, turn: 0 } })
      } else if (card.kind === 'question') {
        items.push({ kind: 'question', id: card.id, at: 0, node: { k: 'question', id: card.id, questions: card.questions, ...(card.persistent ? { persistent: true } : {}), at: 0, turn: 0 } })
      } else {
        items.push({ kind: 'unknown', id: card.id, at: 0 })
      }
    }
    return orderPending(items)
  }, [tr.nodes, liveOn, ls.pending])
  const decisionHandlers: DecisionHandlers = liveOn
    ? {
      // Requests the web cannot answer keep the composer usable; "Check again" re-reads the hub's snapshot.
      ui: (rid) => {
        const base = liveUi(rid)
        const item = pending.find((p) => p.id === rid)
        if (item?.kind !== 'unknown') return base
        return { ...base, busy: false, recheck: { label: t('live.answer.recheck'), busy: ls.answers.stateOf(rid).phase === 'rechecking', onClick: () => { void ls.answers.recheck(rid) } } }
      },
      decide: (node, d, optionId, message) => { void ls.answers.submit(node.id, { decision: d, ...(optionId ? { optionId } : {}), ...(message ? { message } : {}) }) },
      answer: (node, _labels, ids) => { void ls.answers.submit(node.id, { answers: ids }) },
      declineQuestion: (node) => { void ls.answers.submit(node.id, { decision: 'deny' }) },
    }
    : {
      decide: (node, d, _optionId, message) => { runs.answerApproval(sid, node.id, d); if (message) runs.send(sid, message) },
      answer: (node, labels) => runs.answerQuestion(sid, node.id, labels),
      declineQuestion: (node) => runs.declineQuestion(sid, node.id),
    }
  // Folded state is per current request: answering it reveals the next one expanded.
  const decisionHead = pending[0]?.id
  useEffect(() => {
    if (!onStatusChange) return
    onStatusChange(pending.length > 0 ? 'waiting_user' : isBusy ? 'running' : 'idle', liveWorkingMode)
  }, [onStatusChange, pending.length, isBusy, liveWorkingMode])
  const [liveBotReg, setLiveBotReg] = useState<BotRegistryRecordView | null>(null)
  const [botExecModalOpen, setBotExecModalOpen] = useState(false)
  const liveBotRegistryId = isBotAgent ? (agent.kind === 'super' ? 'chief' : mcpWireAgentId(agent)) : null
  const refreshBotRegistryDetail = useCallback(async () => {
    if (!liveOn || !liveBotRegistryId) {
      setLiveBotReg(null)
      return
    }
    try {
      const res = await getBotRegistryDetail(liveBotRegistryId)
      setLiveBotReg(res.bot ?? null)
    } catch { /* older hub or non-registry bot */ }
  }, [liveOn, liveBotRegistryId])
  useEffect(() => {
    void refreshBotRegistryDetail()
    if (!liveOn || !liveBotRegistryId) return
    return clientStream().subscribeBots((ev) => {
      if (ev.botId === liveBotRegistryId) {
        void refreshBotRegistryDetail()
      }
    })
  }, [liveOn, liveBotRegistryId, refreshBotRegistryDetail])

  const isBotConversation = isBotAgent || isProjectBotAgent(agent, projectBotIds)
  const openAcceptanceInPlace = useCallback((acceptanceId?: string) => {
    if (phone) {
      setMobileAccId(acceptanceId ?? pendingAcceptances[0]?.id ?? '')
      return
    }
    inspector.openAcceptance(acceptanceId)
  }, [phone, inspector])
  openAcceptanceInPlaceRef.current = openAcceptanceInPlace

  // Live human-lease polling on Bot-started execution sessions (READ-ONLY: opening in Observer mode NEVER acquires a lease!)
  useEffect(() => {
    const isUserLedSession = session.startedBy === 'you' || (session.startedBy === 'device' && !session.taskId)
    if (!liveOn || isBotConversation || isUserLedSession || session.state === 'archived') return
    let cancelled = false
    const loadLease = () => {
      void getSessionHumanLease(sid)
        .then((res) => {
          if (cancelled) return
          setLeaseServerMode(res.mode)
          setLocalLeaseUntil(res.humanLeaseUntil)
          setLeaseWaitingTasks(res.waitingTasks)
          setLeaseServerStoppedAt(res.lastHumanStoppedAt)
        })
        .catch(() => { /* older hub gracefully degrades */ })
    }
    loadLease()
    const timer = window.setInterval(loadLease, 15_000)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [liveOn, isBotConversation, session.startedBy, session.taskId, session.state, sid])

  // Implicit handback polling on Project Bot / Chief conversations
  useEffect(() => {
    if (!liveOn || !isBotConversation) {
      setServerHandbackSessions([])
      return
    }
    let cancelled = false
    void getSessionHandbackStatus(sid)
      .then((res) => { if (!cancelled) setServerHandbackSessions(res.pendingSessions) })
      .catch(() => { if (!cancelled) setServerHandbackSessions([]) })
    return () => { cancelled = true }
  }, [liveOn, isBotConversation, sid, handbackTick])

  // Derive Session Ownership & Human Lease view
  const sessionLeaseMeta = effectiveMeta as (typeof effectiveMeta & {
    humanLeaseUntil?: number | null
    humanPresenceMode?: 'observer' | 'active' | null
    lastHumanTurnAt?: number | null
    lastHumanStoppedAt?: number | null
  }) | undefined
  const sessionWithLease = useMemo(() => ({
    ...session,
    humanLeaseUntil: localLeaseUntil ?? sessionLeaseMeta?.humanLeaseUntil ?? null,
    humanPresenceMode: leaseServerMode !== 'none' ? leaseServerMode : (sessionLeaseMeta?.humanPresenceMode ?? null),
    lastHumanStoppedAt: leaseServerStoppedAt ?? sessionLeaseMeta?.lastHumanStoppedAt ?? null,
  }), [session, localLeaseUntil, leaseServerMode, leaseServerStoppedAt, sessionLeaseMeta])
  const visibleWaitingTasks = useMemo(
    () => leaseWaitingTasks.filter((w) => !snoozedWaitingIds.has(w.id)),
    [leaseWaitingTasks, snoozedWaitingIds],
  )
  const ownership = useMemo(
    () => deriveSessionOwnershipView({
      session: sessionWithLease,
      isBotConversation,
      localLeaseUntil,
      queuedWrites: visibleWaitingTasks.map((w) => ({
        id: w.id,
        title: w.title,
        sessionId: w.sessionId,
        projectId: w.projectId,
        requestedAt: w.createdAt,
      })),
    }),
    [sessionWithLease, isBotConversation, localLeaseUntil, visibleWaitingTasks],
  )

  // Mobile background > 90s degrades human lease cleanly so Keeper is not blocked while phone is pocketed
  useEffect(() => {
    if (!liveOn || !phone || !ownership.hasHumanLease) return
    let degradeTimer: number | null = null
    const triggerDegrade = () => {
      void postSessionHumanLease(sid, { action: 'degrade' })
        .then((res) => {
          setLocalLeaseUntil(res.session?.humanLeaseUntil ?? null)
          setLeaseServerMode(res.session?.humanPresenceMode ?? 'observer')
          if (res.waitingTasks) setLeaseWaitingTasks(res.waitingTasks)
        })
        .catch(() => undefined)
    }
    const onVis = () => {
      if (document.visibilityState === 'hidden') {
        hiddenAtRef.current = Date.now()
        if (degradeTimer !== null) window.clearTimeout(degradeTimer)
        degradeTimer = window.setTimeout(triggerDegrade, MOBILE_BACKGROUND_DEGRADE_MS)
      } else {
        if (degradeTimer !== null) {
          window.clearTimeout(degradeTimer)
          degradeTimer = null
        }
        if (shouldDegradeLeaseAfterBackground(hiddenAtRef.current, Date.now())) {
          triggerDegrade()
        }
        hiddenAtRef.current = null
      }
    }
    document.addEventListener('visibilitychange', onVis)
    return () => {
      document.removeEventListener('visibilitychange', onVis)
      if (degradeTimer !== null) window.clearTimeout(degradeTimer)
    }
  }, [liveOn, phone, ownership.hasHumanLease, sid])

  // Sync compact mobile ownership micro-pill up to PhoneConvBar / PhoneDirectHeader (NO extra horizontal bar on mobile!)
  useEffect(() => {
    if (!phone || !onPhoneOwnershipChange) return
    const pill = mobileOwnershipPillLabel(ownership, t)
    onPhoneOwnershipChange(sid, pill)
    return () => { onPhoneOwnershipChange(sid, null) }
  }, [phone, onPhoneOwnershipChange, ownership, sid, t])

  const lastPhoneOwnershipSeqRef = useRef(phoneOpenOwnershipSeq)
  useEffect(() => {
    if (phoneOpenOwnershipSeq <= lastPhoneOwnershipSeqRef.current) return
    lastPhoneOwnershipSeqRef.current = phoneOpenOwnershipSeq
    if (phone) setPhoneOwnershipSheetOpen(true)
  }, [phoneOpenOwnershipSeq, phone])

  const acquireOrRenewHumanLease = useCallback((trigger: 'typing' | 'send' | 'takeover') => {
    if (!shouldAcquireHumanLease({ isBotConversation, startedBy: session.startedBy, taskId: session.taskId, trigger })) return
    const now = Date.now()
    if (trigger === 'typing' && now - lastLeaseHeartbeatRef.current < HUMAN_LEASE_HEARTBEAT_INTERVAL_MS && ownership.hasHumanLease) {
      return
    }
    lastLeaseHeartbeatRef.current = now
    const optimisticUntil = now + HUMAN_LEASE_DURATION_MS
    setLocalLeaseUntil(optimisticUntil)
    setLeaseServerMode('active')
    if (trigger === 'takeover') {
      recordSubSessionHumanTurn({
        sessionId: sid,
        projectId: ownerProject?.id ?? session.projectId ?? null,
        title: sessionTitle(session.title, t),
        incrementTurns: false,
      })
    }
    if (!liveOn) {
      if (trigger === 'takeover') toast(t('wb.lease.takenOverToast'), { tone: 'ok' })
      return
    }
    const action = trigger === 'typing' && ownership.hasHumanLease ? 'heartbeat' : 'acquire'
    if (trigger === 'takeover') setLeaseBusy(true)
    void postSessionHumanLease(sid, { action, ttlMs: HUMAN_LEASE_DURATION_MS })
      .then((res) => {
        if (res.session?.humanLeaseUntil !== undefined) setLocalLeaseUntil(res.session.humanLeaseUntil)
        if (res.session?.humanPresenceMode) setLeaseServerMode(res.session.humanPresenceMode)
        if (res.waitingTasks) setLeaseWaitingTasks(res.waitingTasks)
        if (trigger === 'takeover') toast(t('wb.lease.takenOverToast'), { tone: 'ok' })
      })
      .catch(() => { /* ignore on older hubs */ })
      .finally(() => { if (trigger === 'takeover') setLeaseBusy(false) })
  }, [isBotConversation, session.startedBy, session.taskId, session.projectId, session.title, ownership.hasHumanLease, sid, ownerProject?.id, liveOn, toast, t])

  const handleKeepContinuing = useCallback(() => {
    setSnoozedWaitingIds((prev) => {
      const next = new Set(prev)
      for (const w of leaseWaitingTasks) next.add(w.id)
      return next
    })
    const now = Date.now()
    lastLeaseHeartbeatRef.current = now
    setLocalLeaseUntil(now + HUMAN_LEASE_DURATION_MS)
    setLeaseServerMode('active')
    if (!liveOn) return
    void postSessionHumanLease(sid, { action: 'heartbeat', ttlMs: HUMAN_LEASE_DURATION_MS })
      .then((res) => {
        if (res.session?.humanLeaseUntil !== undefined) setLocalLeaseUntil(res.session.humanLeaseUntil)
        if (res.session?.humanPresenceMode) setLeaseServerMode(res.session.humanPresenceMode)
        if (res.waitingTasks) setLeaseWaitingTasks(res.waitingTasks)
      })
      .catch(() => { /* ignore on older hubs */ })
  }, [leaseWaitingTasks, liveOn, sid])

  const handBackToKeeper = useCallback((dispatchQueued = true, opts?: { handoffToBot?: boolean }) => {
    setLocalLeaseUntil(null)
    setLeaseServerMode('observer')
    clearSubSessionInteraction(sid)
    if (!liveOn) {
      setLeaseWaitingTasks([])
      toast(t('wb.lease.handedBackToast'), { tone: 'ok' })
      return
    }
    setLeaseBusy(true)
    void postSessionHumanLease(sid, {
      action: 'handback',
      dispatchQueued,
      ...(opts?.handoffToBot ? { handoffToBot: true } : {}),
    })
      .then((res) => {
        setLocalLeaseUntil(res.session?.humanLeaseUntil ?? null)
        setLeaseServerMode(res.session?.humanPresenceMode ?? 'observer')
        setLeaseWaitingTasks(res.waitingTasks ?? [])
        toast(t('wb.lease.handedBackToast'), { tone: 'ok' })
        onSessionsChanged()
      })
      .catch((e) => {
        toast(apiErrorText(t, e), { tone: 'danger' })
      })
      .finally(() => setLeaseBusy(false))
  }, [sid, liveOn, toast, t, onSessionsChanged])

  // Pending Implicit Handback banner info on Project Bot / Chief
  const pendingImplicitHandback = useMemo(() => {
    if (!isBotConversation) return null
    const localRec = findPendingImplicitHandback({
      targetProjectId: botProject?.id ?? null,
      isChief: isAnywhereSession,
    })
    if (localRec) {
      return {
        sessionId: localRec.sessionId,
        title: localRec.title,
        turns: localRec.turns,
        keepExclusive: localRec.keepExclusive || keepExclusiveIds.has(localRec.sessionId),
        fromLocal: true,
      }
    }
    const serverRec = serverHandbackSessions.find((s) => !dismissedServerHandbackIds.has(s.sessionId))
    if (serverRec) {
      return {
        sessionId: serverRec.sessionId,
        title: serverRec.title,
        turns: Math.max(1, serverRec.turnCount),
        keepExclusive: keepExclusiveIds.has(serverRec.sessionId),
        fromLocal: false,
      }
    }
    return null
  }, [isBotConversation, botProject?.id, isAnywhereSession, handbackTick, serverHandbackSessions, dismissedServerHandbackIds, keepExclusiveIds])

  // Phone: the decision starts folded into a banner (tap → bottom sheet); desktop starts expanded in the composer seat.
  const folded = decisionHead !== undefined && (phone ? foldedDecision !== 'open:' + decisionHead : foldedDecision === decisionHead)

  const send = (text: string, attachments: UserAttachment[], when?: 'now' | 'after_turn' | 'interrupt', opts?: LiveSendOptions) => {
    // Explicit Quote-Tag Rework routing (v4 §F): when `回复验收卡：「xxx」 ×` is attached, submit directly to decideAcceptance!
    if (reworkQuote) {
      const trimmedNote = text.trim()
      if (trimmedNote === '') {
        toast(t('wb.chatAcc.reworkQuoteEmpty'), { tone: 'danger' })
        return
      }
      const targetQuote = reworkQuote
      setReworkQuote(null)
      void decideAcceptance(targetQuote.acceptanceId, { action: 'reply', note: trimmedNote })
        .then((res) => {
          if (!res.ok) throw new Error('E_INTERNAL')
          toast(t('wb.chatAcc.reworkSent', { title: targetQuote.title }), { tone: 'ok' })
          void extractionInbox.refresh()
        })
        .catch((e) => {
          setReworkQuote(targetQuote)
          runs.restoreDraftIfEmpty(sid, { text: trimmedNote, attachments })
          toast(t('inbox.extract.acceptance.error', { error: isApiError(e) ? errText(t, e.code, e.details, e.message) : errText(t, errorCodeOf(e)) }), { tone: 'danger' })
        })
      return
    }
    const quote = replyTo ? `> ${replyTo.text.trim().split('\n').map((line) => line).join('\n> ')}\n\n` : ''
    const wireAttachments = liveOn ? toWireAttachments(attachments) : []
    const body = liveOn ? (quote + text).trim() : quote + (text || attachments.map((a) => a.name).join(', '))
    if (liveOn && !body && wireAttachments.length === 0) return
    if (replyTo) setReplyTo(null)

    // Acquire/renew human lease on real human send in Bot-started execution sessions + clear local human-stop flag + track turns
    if (!isBotConversation) {
      setLeaseServerStoppedAt(null)
      acquireOrRenewHumanLease('send')
      recordSubSessionHumanTurn({
        sessionId: sid,
        projectId: ownerProject?.id ?? session.projectId ?? null,
        title: sessionTitle(session.title, t),
        incrementTurns: true,
      })
    }

    // Implicit handback when user messages Project Bot / Chief after chatting in a sub-session:
    // In live mode, backend `hub.deliver()` atomically consumes pending reports + releases soft lease on this turn
    // (avoiding a concurrent dual-write race); we clear local UI state once delivery is not rejected.
    const activeHandback = isBotConversation ? pendingImplicitHandback : null
    const keepHumanLeaseOnSend = Boolean(activeHandback?.keepExclusive)
    if (!liveOn && activeHandback && !keepHumanLeaseOnSend) {
      clearSubSessionInteraction(activeHandback.sessionId)
    }

    // Demo: the agent names an untitled session from its first message (mocked). Live: the hub owns titles — refresh the list
    // after the first message so the auto/engine title shows up.
    if (!liveOn && isUntitled(session.title)) onTitle?.(body.replace(/\s+/g, ' ').trim().slice(0, 28))
    if (liveOn) {
      const sentAt = Date.now()
      const inputId = crypto.randomUUID()
      const effectiveWhen = when ?? (foregroundBusy ? 'after_turn' : 'now')
      const markOptimistic = !foregroundBusy && !showPendingHeader && effectiveWhen !== 'after_turn'
      if (markOptimistic) {
        // Paint the bubble + "working" header now; the mark lives until the created turn ends, so the
        // indicator and its timer never blank/restart across engine boot, message echo and first tool call.
        const priorTurns = new Set<number>()
        const priorTurnStarts = new Map<number, number>()
        for (const [k, meta] of Object.entries(tr.turns)) {
          const num = Number(k)
          if (Number.isFinite(num)) {
            priorTurns.add(num)
            priorTurnStarts.set(num, meta.startedAt)
          }
        }
        setSendMark({
          text: body,
          ...(attachments.length ? { attachments } : {}),
          at: sentAt,
          inputId,
          turnBase: lastTurnNumber + 1,
          priorTurns,
          priorTurnStarts,
          anchorNodeId: viewNodes.at(-1)?.id ?? null,
        })
      }
      const restoreDraftOnFail = () => {
        runs.restoreDraftIfEmpty(sid, { text: body || text, attachments })
      }
      const sendOpts: LiveSendOptions | undefined = keepHumanLeaseOnSend
        ? { ...(opts ?? {}), keepHumanLease: true }
        : opts
      const sendReq = ls.send(body, effectiveWhen, wireAttachments.length ? wireAttachments : undefined, inputId, sendOpts)
      sendReq.then((r) => {
        if (r.stopAndSent) {
          if (markOptimistic) setSendMark((cur) => (cur?.at === sentAt ? undefined : cur))
          toast(t('cx.delivery.stopAndSentToast'))
        } else if (r.landed === 'queue') {
          if (markOptimistic) setSendMark((cur) => (cur?.at === sentAt ? undefined : cur))
          toast(t('chat.queued.toast'))
        } else if (r.landed === 'rejected') {
          restoreDraftOnFail()
          if (markOptimistic) setSendMark((cur) => (cur?.at === sentAt ? undefined : cur))
          toast(t('live.chat.rejected', { reason: r.reason ?? r.code ?? '' }), { tone: 'danger' })
        }
        if (r.landed !== 'rejected' && activeHandback && !keepHumanLeaseOnSend) {
          clearSubSessionInteraction(activeHandback.sessionId)
          setServerHandbackSessions((prev) => prev.filter((x) => x.sessionId !== activeHandback.sessionId))
        }
        onSessionsChanged()
      })
        .catch((e) => {
          restoreDraftOnFail()
          if (markOptimistic) setSendMark((cur) => (cur?.at === sentAt ? undefined : cur))
          if (isApiError(e) && e.code === 'E_BOT_CIRCUIT_OPEN') {
            void refreshBotRegistryDetail()
          }
          toast(apiErrorText(t, e), { tone: 'danger' })
        })
      return
    }
    if ((opts?.stopAndSend || when === 'interrupt') && running) runs.stop(sid)
    if (runs.send(sid, body, attachments.length ? attachments : undefined) === 'queued') toast(t('chat.queued.toast'))
  }
  const executeCommand = async (command: string, args: string, attachments: UserAttachment[], rawText?: string) => {
    const lower = command.replace(/^\/+/, '').trim().toLowerCase()
    const matched = findMatchingSlashCommand(liveCommands, command)
    if (!liveOn) {
      if (lower === 'plan') { runs.setPrefs(sid, !!session.writes, { plan: !prefs.plan }, agent.id); return }
      if (isCompactSlashCommand(command, matched)) { if (canLiveCompact) runs.compact(sid); return }
      toast(t('cx.cmd.unknown', { command: '/' + command }), { tone: 'danger' })
      return
    }
    if (!online) { toast(t('chat.netOffline', { name: agent.name }), { tone: 'danger' }); return }
    if (agentDeviceOffline) { toast(errText(t, 'E_DEVICE_OFFLINE'), { tone: 'danger' }); return }
    if (isCompactSlashCommand(command, matched) && isBusy) {
      toast(t('cx.compact.busyUnavailable'), { tone: 'danger' })
      return
    }
    const wireAttachments = attachments.length ? toWireAttachments(attachments) : []
    try {
      const res = await executeSessionCommand(sid, {
        command: matched?.name.replace(/^\/+/, '') ?? command.replace(/^\/+/, ''),
        ...(args ? { args } : {}),
        ...(wireAttachments.length ? { attachments: wireAttachments } : {}),
      })
      if (res.handled === false) {
        send(rawText ?? (args ? `/${command} ${args}` : `/${command}`), attachments)
        return
      }
      if (hk && (res.planMode !== undefined || res.modeId !== undefined)) {
        storePatchMeta(hk, sid, {
          ...(res.planMode !== undefined ? { planMode: res.planMode } : {}),
          ...(res.modeId !== undefined ? { modeId: res.modeId } : {}),
        })
      }
      if (!res.ok) {
        toast(res.error || t('cx.cmd.failed', { command: '/' + command }), { tone: 'danger' })
      } else if (res.output) {
        toast(res.output, { tone: 'ok' })
      }
      onSessionsChanged()
    } catch (e) {
      toast(apiErrorText(t, e), { tone: 'danger' })
    }
  }
  const stop = () => {
    const isBotDispatched = !isBotConversation && (session.startedBy === 'chief' || Boolean(session.taskId))
    if (liveOn) {
      void stopSessionHuman(sid, {
        dropQueue: false,
        stopBackgroundTasks: isMonitoring || liveBackgroundTasks.length > 0,
      })
        .then((res) => {
          if (!isBotConversation && (isBotDispatched || (res.pausedTaskIds?.length ?? 0) > 0)) {
            setLeaseServerStoppedAt(Date.now())
            setHumanStopToastVisible(true)
          }
          onSessionsChanged()
        })
        .catch((e) => toast(apiErrorText(t, e), { tone: 'danger' }))
    } else if (running) {
      runs.stop(sid)
      if (isBotDispatched) setHumanStopToastVisible(true)
    } else if (extBusy) {
      onStopExternal()
      if (isBotDispatched) setHumanStopToastVisible(true)
    }
  }

  useEffect(() => {
    if (!humanStopToastVisible) return
    const timer = window.setTimeout(() => setHumanStopToastVisible(false), 9_000)
    return () => window.clearTimeout(timer)
  }, [humanStopToastVisible])

  const tellKeeperStopReason = useCallback(() => {
    setHumanStopToastVisible(false)
    const title = sessionTitle(session.title, t)
    const prefill = t('wb.humanStop.prefillReason', { title })
    const chiefAgent = allAgents.find((a) => a.kind === 'super')
    const keeperSid = ownerProject?.botSessionId
      ?? (chiefAgent ? findLatestAgentSession(chiefAgent, sessions)?.id : undefined)
    if (keeperSid) {
      runs.setDraft(keeperSid, { text: prefill, attachments: [] })
      go('chat', keeperSid)
    } else if (ownerProject && onBackToProjectBot) {
      onBackToProjectBot(ownerProject)
    }
  }, [session.title, ownerProject, allAgents, sessions, runs, go, onBackToProjectBot, t])
  const endBgWait = () => {
    if (liveOn) {
      // Omitting `stopBackgroundTasks` stops finite waiting tasks and settles the held turn as aborted
      // while leaving unrelated persistent monitors intact; if only persistent tasks exist, stop all.
      const hasFinite = liveBackgroundTasks.some((task) => task.persistent !== true)
      void ls.stop(false, hasFinite ? undefined : true).catch((e) => toast(apiErrorText(t, e), { tone: 'danger' }))
    } else {
      stop()
    }
  }
  const stopBgTask = useCallback(async (taskId: string) => {
    if (!liveOn) return
    try {
      const res = await ls.stopTask(taskId)
      if (!res.stopped) toast(t('cx.bg.stopFailed'), { tone: 'danger' })
      onSessionsChanged()
    } catch (e) {
      toast(apiErrorText(t, e), { tone: 'danger' })
    }
  }, [liveOn, ls, onSessionsChanged, t, toast])
  const editQueuedItem = (id: string, text: string) => {
    const target = queue.find((x) => x.id === id)
    if (target && !isQueuedItemEditable(target)) return
    const trimmed = text.trim()
    if (!trimmed) return
    if (liveOn) {
      void ls.editQueued(id, trimmed).catch((e) => toast(apiErrorText(t, e), { tone: 'danger' }))
    } else {
      runs.setQueue(sid, (q) => q.map((x) => (x.id === id ? { ...x, text: trimmed, fullText: trimmed } : x)))
    }
  }
  const removeQueuedItem = (id: string) => {
    const target = queue.find((x) => x.id === id)
    if (target && !isQueuedItemCancellable(target)) return
    if (liveOn) {
      void ls.withdrawQueued(id).catch((e) => toast(apiErrorText(t, e), { tone: 'danger' }))
    } else {
      runs.setQueue(sid, (q) => q.filter((x) => x.id !== id))
    }
  }
  const steerQueuedItem = (id: string, editedText?: string) => {
    const target = queue.find((x) => x.id === id)
    if (target && !isQueuedItemCancellable(target)) return
    const nextText = editedText?.trim() || undefined
    if (liveOn) {
      void ls.steerQueued(id, nextText)
        .then((r) => {
          if (r?.stopAndSent) toast(t('cx.delivery.stopAndSentToast'))
        })
        .catch((e) => toast(apiErrorText(t, e), { tone: 'danger' }))
    } else if (!runs.steer(sid, id, nextText)) {
      toast(t('cx.queue.noSteer'))
    }
  }

  const pendingAcceptances = useMemo(
    () => (liveOn
      ? selectSessionAcceptances(extractionInbox.data.acceptances, {
          sessionId: sid,
          projectId: activeProjectId,
          isSuper: isAnywhereSession,
        })
      : []),
    [liveOn, extractionInbox.data.acceptances, sid, activeProjectId, isAnywhereSession],
  )
  const demoPendingAcceptancesCount = useMemo(() => {
    if (liveOn || !demoOn) return 0
    const handled = new Set(demoHandledIds)
    const open = demoInbox.filter((item) => !handled.has(item.id))
    if (isAnywhereSession) return open.length
    const linkedProposalId = session.taskId
      ? demoTasks.find((tk) => tk.id === session.taskId)?.proposalId
      : undefined
    return open.filter((item) => item.agentId === session.agentId || (linkedProposalId && item.id === linkedProposalId)).length
  }, [liveOn, demoOn, demoInbox, demoHandledIds, isAnywhereSession, session.taskId, session.agentId, demoTasks])
  const pendingAcceptancesCount = liveOn ? pendingAcceptances.length : demoPendingAcceptancesCount
  const isDesktopBotMinimal = !phone && isBotConversation
  const botMcpWireId = botProject?.botAgentId || mcpWireAgentId(agent)
  const botMcpEligible = isBotConversation && isMcpEligibleBot({ id: botMcpWireId, kind: agent.kind, name: agent.name })
  const botPlusMenu = useMemo(
    () => (isBotConversation
      ? {
          agentId: botMcpWireId,
          agentName: agent.name,
          mcpEnabled: liveOn && botMcpEligible,
          onOpenMcpSettings: () => go('settings', 'mcp'),
        }
      : undefined),
    [isBotConversation, botMcpWireId, agent.name, liveOn, botMcpEligible, go],
  )
  const handleChiefStarterPrompt = useCallback((promptText: string) => {
    runs.setDraft(sid, { text: promptText, attachments: [] })
    window.setTimeout(() => {
      const el = document.querySelector<HTMLTextAreaElement>('.chat-conv textarea.chat-input')
      el?.focus()
      if (el) {
        try { el.setSelectionRange(el.value.length, el.value.length) } catch { /* ignore */ }
      }
    }, 40)
  }, [runs, sid])
  const starterPromptsEl = !phone && isAnywhereSession && !awaitingChiefModel ? (
    <ChiefStarterPrompts
      agents={allAgents}
      devices={devices}
      projectBotIds={projectBotIds}
      hasProjects={projects.length > 0}
      onPrefillPrompt={handleChiefStarterPrompt}
      onCreateProject={() => onCreateProject?.()}
      onOpenDevicesModal={(tab) => onOpenDevicesModal?.(tab)}
    />
  ) : null

  const handleComposerDraft = useCallback((d: typeof draft) => {
    runs.setDraft(sid, d)
    if (!isBotConversation && d.text.trim().length > 0) {
      acquireOrRenewHumanLease('typing')
    }
  }, [runs, sid, isBotConversation, acquireOrRenewHumanLease])

  const handleRequestReworkFromInlineCard = useCallback((acc: Acceptance) => {
    const label = acc.title?.trim() || acc.actionNeeded?.trim() || t('inbox.extract.group.acceptances')
    setReplyTo(null)
    setReworkQuote({ acceptanceId: acc.id, title: label })
    window.setTimeout(() => {
      const el = document.querySelector<HTMLTextAreaElement>('.chat-conv textarea.chat-input')
      el?.focus()
    }, 30)
  }, [t])
  requestReworkRef.current = handleRequestReworkFromInlineCard

  const implicitHandbackEl = pendingImplicitHandback ? (
    <ImplicitHandbackBanner
      title={pendingImplicitHandback.title}
      turns={pendingImplicitHandback.turns}
      keepExclusive={pendingImplicitHandback.keepExclusive}
      onToggleKeepExclusive={() => {
        const targetSid = pendingImplicitHandback.sessionId
        if (pendingImplicitHandback.fromLocal) {
          toggleSubSessionKeepExclusive(targetSid)
        }
        setKeepExclusiveIds((prev) => {
          const next = new Set(prev)
          if (next.has(targetSid)) next.delete(targetSid)
          else next.add(targetSid)
          return next
        })
      }}
      onDismiss={() => {
        const targetSid = pendingImplicitHandback.sessionId
        if (pendingImplicitHandback.fromLocal) dismissSubSessionHandback(targetSid)
        else setDismissedServerHandbackIds((prev) => new Set(prev).add(targetSid))
      }}
    />
  ) : null

  const composer = (
      <Composer name={isBotAgent ? agent.name : sessionTitle(session.title, t)} agentLabel={agent.name} cli={cli} engineId={engine.id} sessionId={sid} liveUpload={liveOn} draft={draft} onDraft={handleComposerDraft} prefs={prefs}
        // Live sessions use each agent's native permission/mode catalog (Claude, Codex, DSH/Super Agent, ACP) instead of a hardcoded 3-tier selector.
        // `permission` only renders when the agent advertised no native modes; it then shows tier + the native mode in use.
        runtime={liveOn ? { model: awaitingChiefModel ? t('chat.chief.modelNotSet') : (liveModelValue ?? agent.model), permission: cli ? permissionLabel(permissionView({ engine: permissionEngineOf(agent), tier: effectiveMeta?.permissionMode ?? session.permissionMode, modeId: liveModeId, planMode: livePlanMode }), t) : '', hint: t('cx.model.current') } : undefined}
        catalog={liveOn && catalog.data ? { ...catalog.data, model: liveModelValue ?? catalog.data.model, effort: liveEffortValue ?? catalog.data.effort, loading: catalog.loading } : undefined}
        catalogNote={catalogNote} onConfigure={configureSession}
        onPrefs={(p) => runs.setPrefs(sid, !!session.writes, p, agent.id)} busy={foregroundBusy} monitoring={isMonitoring || liveBackgroundTasks.length > 0} canSteer={foregroundBusy && cli && (!liveOn || supportsLiveSteer)} canCompact={liveOn ? canLiveCompact : true} disabled={reworkQuote ? (liveOn && !online) : sendDisabled} disabledReason={reworkQuote ? (liveOn && !online ? t('chat.netOffline', { name: agent.name }) : undefined) : sendDisabledReason} notes={notes}
        onSend={send} onStop={stop} onCommand={(c) => { if (c === 'compact') { if (!liveOn) runs.compact(sid); else if (canLiveCompact) void executeCommand('compact', '', []) } else if (c === 'stop') stop(); else if (c === 'new') onNew() }} usage={usage}
        commands={liveOn ? liveCommands : undefined}
        modes={liveOn ? liveModes : undefined}
        planMode={liveOn ? livePlanMode : undefined}
        modeId={liveOn ? liveModeId : undefined}
        permissionTier={liveOn ? (effectiveMeta?.permissionMode ?? session.permissionMode) : undefined}
        permissionEngine={liveOn ? permissionEngineOf(agent) : undefined}
        supportsPlan={supportsPlan}
        includeDocsSkills={!liveOn || isBotAgent}
        onTogglePlan={togglePlan}
        onExecuteCommand={executeCommand}
        allowNew={!isBotAgent}
        hidePhoneOptions={phone && isBotAgent}
        openOptionsSeq={phoneOpenOptionsSeq}
        botMinimal={isDesktopBotMinimal}
        botPlusMenu={botPlusMenu}
        footerControls={liveOn && !isBotAgent ? <WorkspaceControl deviceId={agent.deviceId ?? undefined} cwd={effectiveMeta?.cwd ?? session.cwd}
          disabled={workspaceDisabled} disabledReason={workspaceReason}
          lockedProject={ownerProject ? { name: ownerProject.name, rootPath: ownerProject.rootPath, deviceId: ownerProject.deviceId } : undefined}
          // Switch the working directory *in place* (PATCH cwd); a new session is never created from here.
          onChange={(cwd) => onCwd(cwd)} /> : undefined}
        attachDisabled={awaitingChiefModel ? t('chat.chief.needModelComposer') : !online ? t('chat.netOffline', { name: agent.name }) : (liveOn && offline ? t('live.chat.offline', { name: agent.name }) : undefined)}
        quote={reworkQuote
          ? {
              kind: 'acceptance_rework',
              id: `acc-rework:${reworkQuote.acceptanceId}`,
              text: reworkQuote.title,
              label: t('wb.chatAcc.reworkQuoteLabel', { title: reworkQuote.title }),
              onClear: () => setReworkQuote(null),
            }
          : replyTo
            ? { text: replyTo.text, id: replyTo.id, onClear: () => setReplyTo(null) }
            : undefined} />
  )
  const handleLoadOlder = useCallback(() => { void ls.loadOlder() }, [ls.loadOlder])
  const effectiveCwd = botProject?.rootPath || effectiveMeta?.cwd || session.cwd
  const hasFileSidebar = inspector.wide && !phone
  const hasWorkbenchSidebar = hasFileSidebar || (Boolean(inspector.drawerMode) && !phone)
  const hasBrowserSidebar = inspector.wide && !phone && browserAvailable()
  const [modalFileOpen, setModalFileOpenState] = useState<boolean>(() =>
    !hasWorkbenchSidebar && readSessionInspectorUi(inspector.cacheKey).mobileFileOpen === true,
  )
  const setModalFileOpen = useCallback((next: boolean) => {
    setModalFileOpenState(next)
    patchSessionInspectorUi(inspector.cacheKey, { mobileFileOpen: next })
  }, [inspector.cacheKey])
  useEffect(() => {
    if (hasWorkbenchSidebar) {
      setModalFileOpenState(false)
      return
    }
    setModalFileOpenState(readSessionInspectorUi(inspector.cacheKey).mobileFileOpen === true)
  }, [sid, hasWorkbenchSidebar, inspector.cacheKey])
  useEffect(() => {
    if (modalFileOpen && inspector.files.length === 0) setModalFileOpenState(false)
  }, [modalFileOpen, inspector.files.length])
  const [phoneFilesOpen, setPhoneFilesOpen] = useState(false)
  const [phoneFilesTab, setPhoneFilesTab] = useState<PhoneFilesDrawerTab>('files')
  const [modalSubagentOpen, setModalSubagentOpen] = useState(false)
  useEffect(() => { setModalSubagentOpen(false) }, [sid, hasWorkbenchSidebar])
  const lastPhoneOpenFilesSeqRef = useRef(phoneOpenFilesSeq)
  useEffect(() => {
    if (phoneOpenFilesSeq <= lastPhoneOpenFilesSeqRef.current) return
    lastPhoneOpenFilesSeqRef.current = phoneOpenFilesSeq
    if (phone) {
      setPhoneFilesTab('files')
      setPhoneFilesOpen(true)
      return
    }
    if (inspector.files.length === 0) return
    if (!inspector.activePath) {
      inspector.setActiveFile(openFileKey(inspector.files[inspector.files.length - 1]!))
    }
    setModalFileOpen(true)
  }, [phoneOpenFilesSeq, phone, inspector, setModalFileOpen])
  useEffect(() => {
    onPhoneFilesChange?.(sid, inspector.files.length)
  }, [onPhoneFilesChange, sid, inspector.files.length])
  const handleOpenChatFile = useCallback((req: FileOpenRequest) => {
    inspector.openFile(req)
    if (phone) {
      setPhoneFilesTab('files')
      setPhoneFilesOpen(true)
    } else if (!hasWorkbenchSidebar) {
      setModalFileOpen(true)
    }
  }, [inspector.openFile, phone, hasWorkbenchSidebar, setModalFileOpen])
  const handleOpenChatDiff = useCallback((path?: string) => {
    inspector.openDiff(path)
    if (phone) {
      setPhoneFilesTab('changes')
      setPhoneFilesOpen(true)
    }
  }, [inspector.openDiff, phone])
  const handleOpenChatSubagent = useCallback((id: string) => {
    inspector.openSubagent(id)
    if (phone || !hasWorkbenchSidebar) {
      setModalSubagentOpen(true)
    }
  }, [inspector.openSubagent, phone, hasWorkbenchSidebar])
  useEffect(() => {
    const check = () => {
      const pendingDiff = consumePendingOpenSessionDiff(sid)
      if (pendingDiff) handleOpenChatDiff(pendingDiff.path)
    }
    check()
    return subscribeOpenSessionDiff(check)
  }, [sid, handleOpenChatDiff])
  const modalActiveFile = !hasWorkbenchSidebar && modalFileOpen && inspector.activePath
    ? inspector.files.find((f) => openFileKey(f) === inspector.activePath)
    : undefined
  // Batch 4 G2.3: Global shortcuts in Conversation even while Inspector is closed:
  // Cmd/Ctrl+Shift+B toggles right workbench (docked or <1100px drawer), Ctrl+` opens Terminal directly.
  useEffect(() => {
    if (!activePage || phone) return
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null
      if (document.querySelector('[role=dialog]')) return
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === 'b') {
        if (target?.closest('.xterm')) return
        e.preventDefault()
        inspector.togglePanel()
        return
      }
      if (e.ctrlKey && !e.metaKey && !e.altKey && e.key === '`') {
        if (target?.closest('input,textarea,[contenteditable=true]')) return
        e.preventDefault()
        inspector.openTerminal()
      }
    }
    const onToggleInspector = () => inspector.togglePanel()
    window.addEventListener('keydown', onKey)
    window.addEventListener('anywhereai:toggle-inspector', onToggleInspector)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('anywhereai:toggle-inspector', onToggleInspector)
    }
  }, [activePage, phone, inspector])

  const acceptanceCtx = useMemo(
    () => ({
      sessionId: sid,
      projectId: activeProjectId,
      isSuper: isAnywhereSession,
      onOpenWorkSession,
    }),
    [sid, activeProjectId, isAnywhereSession, onOpenWorkSession],
  )
  const botInfoCtx = useMemo(
    () => ({
      agent,
      isChief: isAnywhereSession,
      project: botProject,
      pendingAcceptancesCount,
      modelConfig: {
        model: liveOn ? liveModelValue : (prefs.model ?? engine.models[0]?.id),
        effort: liveOn ? liveEffortValue : prefs.effort,
        catalog: liveOn
          ? (catalog.data
            ? {
                ...catalog.data,
                model: liveModelValue ?? catalog.data.model,
                effort: liveEffortValue ?? (catalogMatchesModel ? catalog.data.effort : undefined),
              }
            : undefined)
          : {
              agentId: agent.id,
              models: engine.models.map((m) => ({
                id: m.id,
                name: m.name,
                ...(engine.efforts ? { efforts: EFFORTS.map((id) => ({ id })) } : {}),
              })),
              model: prefs.model ?? engine.models[0]?.id,
              ...(engine.efforts ? { effort: prefs.effort } : {}),
              canSwitch: true,
              source: 'static' as const,
            },
        loading: liveOn && catalog.loading && !catalog.data,
        saving: configuringModel,
        error: liveOn && catalog.error ? errText(t, catalog.error.code, catalog.error.details, catalog.error.message) : undefined,
        canSwitch: liveOn ? (catalog.data?.canSwitch ?? true) : true,
        disabled: liveOn
          ? (awaitingChiefModel || !online || offline || foregroundBusy || configuringModel)
          : foregroundBusy,
        disabledReason: liveOn
          ? (awaitingChiefModel
            ? t('chat.chief.needModelComposer')
            : !online
              ? t('chat.netOffline', { name: agent.name })
              : offline
                ? t('pick.offline')
                : foregroundBusy
                  ? t('wb.info.switchWhenIdle')
                  : catalog.data && !catalog.data.canSwitch
                    ? t('cx.model.nextSession')
                    : undefined)
          : (foregroundBusy ? t('wb.info.switchWhenIdle') : undefined),
        awaitingModel: awaitingChiefModel,
        onOpenModelSetup: awaitingChiefModel ? handleChiefModelSetup : undefined,
        onConfigure: configureSession,
      },
      onOpenAcceptance: () => inspector.openAcceptance(),
      onOpenProjectSettings,
      onEditBot,
    }),
    [
      agent,
      isAnywhereSession,
      botProject,
      pendingAcceptancesCount,
      liveOn,
      liveModelValue,
      liveEffortValue,
      prefs.model,
      prefs.effort,
      engine,
      catalog.data,
      catalog.loading,
      catalog.error,
      catalogMatchesModel,
      configuringModel,
      awaitingChiefModel,
      online,
      offline,
      foregroundBusy,
      t,
      handleChiefModelSetup,
      configureSession,
      inspector.openAcceptance,
      onOpenProjectSettings,
      onEditBot,
    ],
  )
  const showDesktopBotPill = !phone && (isBotAgent || Boolean(botProject))
  const [narrowBotInfoOpen, setNarrowBotInfoOpen] = useState(false)
  useEffect(() => {
    setNarrowBotInfoOpen(false)
    setBotExecModalOpen(false)
  }, [sid])
  const lastOpenInfoSeqRef = useRef(0)
  useEffect(() => {
    if (!openInfoSeq || openInfoSeq <= lastOpenInfoSeqRef.current) return
    lastOpenInfoSeqRef.current = openInfoSeq
    if (inspector.wide) {
      if (inspector.openInfo) inspector.openInfo()
      else if (!inspector.visible) inspector.togglePanel()
    } else {
      setNarrowBotInfoOpen(true)
    }
  }, [openInfoSeq, inspector])
  // CHAT-08: Esc stops active generation when no modal/menu/popover/decision card is open.
  const stopRef = useRef(stop)
  stopRef.current = stop
  useEffect(() => {
    if (!activePage || !foregroundBusy || isArchived) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || isImeEvent(e)) return
      if (pending.length > 0 && !folded) return
      if (document.querySelector('[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], .ctx-menu, .cx-slash-menu, .cx-mention-menu, .cmdk-panel')) return
      const target = e.target as HTMLElement | null
      if (target instanceof Element && target.closest('.xterm')) return
      e.preventDefault()
      stopRef.current()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [activePage, foregroundBusy, isArchived, pending.length, folded])
  const infoDrawerActive = inspector.wide
    ? (inspector.visible && inspector.tab === 'info')
    : narrowBotInfoOpen
  const handleToggleBotInfo = () => {
    if (inspector.wide) {
      if (inspector.toggleInfo) inspector.toggleInfo()
      else inspector.togglePanel()
    } else {
      setNarrowBotInfoOpen((open) => !open)
    }
  }
  const effectiveConn = !online && liveConn === 'live' ? 'offline' : liveConn
  return (
    <>
    {showDesktopBotPill && (
      <WindowBarContent slot="title">
        <button
          type="button"
          className={cx('chat-float-pill', infoDrawerActive && 'is-open')}
          data-testid="chat-bot-float-pill"
          aria-expanded={infoDrawerActive}
          aria-label={`${agent.name} · ${t('wb.tabs.info')}`}
          title={`${agent.name} · ${t('wb.tabs.info')}`}
          onClick={handleToggleBotInfo}
        >
          <span className={cx('chat-float-pill-avatar', isAnywhereSession && 'is-chief')} aria-hidden>
            {isAnywhereSession
              ? <BrandIcon brand="anywhere" variant="mono" size={13} />
              : <BotAvatar agent={agent} size={15} />}
          </span>
          <span className="chat-float-pill-name">{agent.name}</span>
          {pendingAcceptancesCount > 0 && (
            <span
              className="chat-float-pill-count"
              data-testid="chat-float-pill-pending"
              aria-label={t('wb.ctx.pendingAcceptance', { n: pendingAcceptancesCount })}
            >
              {pendingAcceptancesCount > 99 ? '99+' : pendingAcceptancesCount}
            </span>
          )}
        </button>
      </WindowBarContent>
    )}
    <WindowBarContent slot="tools">
      {effectiveConn && effectiveConn !== 'live' && <ConnBadge state={effectiveConn} lastLiveAt={liveLastLiveAt ?? undefined} onRetry={() => ls.retry()} />}
    </WindowBarContent>
    <WindowBarContent slot="panel">
      {(inspector.wide || inspector.drawerMode) && !phone && (
        <IconButton
          className="strip-action"
          size={18}
          icon={PanelRight}
          label={t('insp.toggle')}
          data-testid="inspector-toggle-btn"
          aria-expanded={inspector.visible}
          aria-pressed={inspector.visible}
          onClick={inspector.togglePanel}
        />
      )}
    </WindowBarContent>
    <section
      className={cx('chat-conv', inspector.expanded && 'is-hidden-by-inspector')}
      hidden={inspector.expanded}
      aria-hidden={inspector.expanded || undefined}
      inert={inspector.expanded}
      aria-label={t('chat.conv.label', { name: isBotAgent ? agent.name : sessionTitle(session.title, t) })}
      onDragOver={isArchived ? (e) => {
        if (e.dataTransfer?.types && Array.from(e.dataTransfer.types).includes('Files')) {
          e.preventDefault()
          e.dataTransfer.dropEffect = 'none'
        }
      } : undefined}
      onDrop={isArchived ? (e) => {
        if (e.dataTransfer?.types && Array.from(e.dataTransfer.types).includes('Files')) {
          e.preventDefault()
          toast(t('chat.drop.archived'), { tone: 'danger' })
        }
      } : undefined}
    >
      {phone && effectiveConn && effectiveConn !== 'live' && effectiveConn !== 'connecting' && (
        <div className="ph-conn-strip">
          <ConnBadge state={effectiveConn} lastLiveAt={liveLastLiveAt ?? undefined} onRetry={() => ls.retry()} />
        </div>
      )}
      {!phone && !botProject && ownerProject && (
        <ProjectContextBar
          ownerProject={ownerProject}
          keeperAgent={ownerKeeperAgent}
          session={session}
          agent={agent}
          devices={devices}
          go={go}
          onOpenProjectSettings={onOpenProjectSettings}
          pendingAcceptancesCount={pendingAcceptancesCount}
          onOpenAcceptance={() => openAcceptanceInPlace()}
          onBackToProjectBot={onBackToProjectBot}
          todos={todos}
          onOpenTodo={() => go('today', 'board')}
          ownershipControl={(
            <SessionLeaseStatusPills
              compact
              ownership={ownership}
              busy={leaseBusy}
              onTakeOver={() => acquireOrRenewHumanLease('takeover')}
              onHandBack={() => handBackToKeeper(true)}
            />
          )}
        />
      )}
      {!phone && !botProject && !ownerProject && (
        <StandaloneSessionOwnershipBar
          ownership={ownership}
          busy={leaseBusy}
          onTakeOver={() => acquireOrRenewHumanLease('takeover')}
          onHandBack={() => handBackToKeeper(true)}
        />
      )}
      {!phone && (
        <SessionLeaseQueuedBanner
          ownership={ownership}
          busy={leaseBusy}
          onHandBackAndRun={() => handBackToKeeper(true)}
          onKeepContinuing={handleKeepContinuing}
        />
      )}
      {!isBotConversation && ownership.isUserOwned && (
        <UserSessionQuietMicroHint
          visible={!userQuietHintDismissed}
          busy={leaseBusy}
          onHandToKeeper={() => {
            dismissUserSessionQuietHint()
            setUserQuietHintDismissed(true)
            handBackToKeeper(true, { handoffToBot: true })
          }}
          onDismiss={() => {
            dismissUserSessionQuietHint()
            setUserQuietHintDismissed(true)
          }}
        />
      )}
      {(phone || !ownerProject) && (
        <TodoStrip todos={todos} sessionId={sid} onOpenTodo={() => go('today', 'board')} go={go} />
      )}
      {liveOn && isBotAgent && isBotCircuitOpen(liveBotReg) && (
        <BotCircuitBreakerBanner
          bot={liveBotReg}
          onFallbackDone={(updated) => {
            setLiveBotReg(updated)
            onSessionsChanged()
          }}
          onOpenExecutors={() => setBotExecModalOpen(true)}
        />
      )}
      <PageActiveProvider value={activePage && !inspector.expanded}>
      <Transcript nodes={viewNodes} turns={displayTurns} sessions={sessions} running={running} pendingSend={pendingForTranscript} pendingTurn={matchedTurn} chiefSession={isBotAgent} canResult={todos.length > 0} onResult={onResult} onForkMessage={onForkMessage} onReplyMessage={setReplyTo} go={go}
        scrollMemoryKey={makeChatScrollMemoryKey(liveOn && hub ? stableHubKey(hub) : 'demo', sid)}
        scrollTarget={scrollTarget}
        onConsumeScrollTarget={onConsumeScrollTarget}
        projectEnv={projectTranscriptEnv}
        cwd={effectiveCwd}
        onOpenFile={handleOpenChatFile}
        onOpenSubagent={handleOpenChatSubagent}
        onOpenDiff={handleOpenChatDiff}
        onOpenTerminal={inspector.openTerminal}
        onOpenUrl={hasBrowserSidebar ? inspector.openUrl : undefined}
        onOpenWorkSession={onOpenWorkSession}
        onOpenAcceptance={openAcceptanceInPlace}
        hasMoreHistory={liveOn ? ls.hasMoreHistory : false} loadingHistory={liveOn ? ls.loadingOlder : false} onLoadOlder={liveOn ? handleLoadOlder : undefined}
        loading={(liveOn ? ls.loading : loading) ? (
          <div className="chat-msgs cx-load-skel" role="status" aria-label={t('common.loading')} data-testid="chat-loading-skeleton">
            <div className="cx-skel-row is-you"><Skeleton w="54%" h={34} /></div>
            <div className="cx-skel-row is-agent">
              <Skeleton w="78%" h={15} />
              <Skeleton w="92%" h={15} />
              <Skeleton w="62%" h={15} />
            </div>
            <div className="cx-skel-row is-you"><Skeleton w="40%" h={30} /></div>
            <div className="cx-skel-row is-agent">
              <Skeleton w="84%" h={15} />
              <Skeleton w="50%" h={15} />
            </div>
          </div>
        ) : null}
        empty={awaitingChiefModel ? (
          <ChiefModelSetupCard
            canOpenQuickModal={canOpenChiefQuickApi}
            onConfigure={handleChiefModelSetup}
            onOpenSettings={() => go('settings', 'agents')}
            readyLocalAgents={readyChiefLocalAgents}
            activatingAgentKey={activatingChiefKey}
            onUseLocalAgent={onUseLocalChief}
          />
        ) : (
          <EmptyState icon={CornerDownRight} title={t('chat.empty.title2')} body={t('chat.empty.body2', { name: agent.name })} />
        )} />
      </PageActiveProvider>
      {pending.length > 0 ? (
        <div className="chat-bottom-dock">
          {folded ? (
            <>
              <OrcaBackgroundTasksStrip tasks={liveBackgroundTasks} monitoring={isMonitoring} waiting={isWaitingBgTasks} onStopTask={liveOn ? stopBgTask : undefined} onStopAll={stop} onEndWait={isWaitingBgTasks ? endBgWait : undefined} />
              <OrcaDockedTaskList nodes={viewNodes} running={running} />
            </>
          ) : null}
          <QueueDock items={queue} canSteer={!isArchived && !showOfflineDock && !showChiefModelDock} busy={running} supportsDirectSteer={cli && (!liveOn || supportsLiveSteer)}
            onEdit={editQueuedItem}
            onRemove={removeQueuedItem}
            onSteer={steerQueuedItem} />
          {/* DSH parity: the decision panel takes the composer seat (same place, same width) instead of a timeline card. */}
          <PendingDecisions items={pending} handlers={decisionHandlers} collapsed={folded} sheet={phone}
            onToggle={(next) => setFoldedDecision(phone ? (!next && decisionHead ? 'open:' + decisionHead : null) : next && decisionHead ? decisionHead : null)} />
          {folded ? (
            <>
              {implicitHandbackEl}
              {starterPromptsEl}
              {composer}
            </>
          ) : null}
        </div>
      ) : (
        <div className="chat-bottom-dock">
          {isArchived && (
            <div data-testid="chat-archived-dock">
              <ReadOnlyDock
                reason={t('chat.archived.banner')}
                actionLabel={canUnarchive && onUnarchive ? t('chat.menu.unarchive') : undefined}
                onAction={canUnarchive && onUnarchive ? onUnarchive : undefined}
              />
            </div>
          )}
          {showChiefModelDock && (
            <div data-testid="chief-awaiting-model-dock">
              <ReadOnlyDock reason={t('chat.chief.needModelDock')} actionLabel={t('chat.chief.needModelCta')} onAction={handleChiefModelSetup} />
            </div>
          )}
          {showOfflineDock && (
            <ReadOnlyDock reason={roReason} actionLabel={t('cx.ro.settings')} onAction={() => go('settings', 'agents')} />
          )}
          <OrcaBackgroundTasksStrip tasks={liveBackgroundTasks} monitoring={isMonitoring} waiting={isWaitingBgTasks} onStopTask={liveOn ? stopBgTask : undefined} onStopAll={stop} onEndWait={isWaitingBgTasks ? endBgWait : undefined} />
          <OrcaDockedTaskList nodes={viewNodes} running={running} />
          <QueueDock items={queue} canSteer={!isArchived && !showOfflineDock && !showChiefModelDock} busy={foregroundBusy} supportsDirectSteer={cli && (!liveOn || supportsLiveSteer)}
            onEdit={editQueuedItem}
            onRemove={removeQueuedItem}
            onSteer={steerQueuedItem} />
          {!isArchived && <>{implicitHandbackEl}{starterPromptsEl}{composer}</>}
        </div>
      )}
      <HumanStopToast
        visible={humanStopToastVisible}
        onTellKeeper={tellKeeperStopReason}
        onDismiss={() => setHumanStopToastVisible(false)}
      />
      {phone && (
        <>
          <Overlay
            open={mobileAccId !== null}
            onClose={() => setMobileAccId(null)}
            title={t('wb.tabs.acceptance')}
            wide
          >
            <div className="aa-mobile-acc-sheet" data-testid="mobile-chat-acceptance-sheet">
              <AcceptanceTab
                sessionId={sid}
                projectId={activeProjectId}
                isSuper={isAnywhereSession}
                selectedAcceptanceId={mobileAccId || undefined}
                onSelectAcceptance={(id) => setMobileAccId(id)}
                go={go}
                onOpenWorkSession={(targetSid) => {
                  setMobileAccId(null)
                  if (onOpenWorkSession) onOpenWorkSession(targetSid)
                  else go('chat', targetSid)
                }}
                onOpenFile={handleOpenChatFile}
              />
            </div>
          </Overlay>
          <SessionOwnershipSheet
            open={phoneOwnershipSheetOpen}
            onClose={() => setPhoneOwnershipSheetOpen(false)}
            ownership={ownership}
            busy={leaseBusy}
            onTakeOver={() => acquireOrRenewHumanLease('takeover')}
            onHandBack={() => handBackToKeeper(true)}
            onHandBackAndRun={() => handBackToKeeper(true)}
            onKeepContinuing={handleKeepContinuing}
          />
        </>
      )}
      <Overlay open={renameOpen} onClose={() => setRenameOpen(false)} title={t('chat.rename.title')}>
        <form className="stack gap-4" onSubmit={(e) => { e.preventDefault(); const v = renameText.trim(); if (!v) return; onRename(v); setRenameOpen(false) }}>
          <div><label className="field-label" htmlFor="chat-rename">{t('chat.rename.label')}</label>
            <input id="chat-rename" className="input" value={renameText} onChange={(e) => setRenameText(e.target.value)} placeholder={t('chat.new.namePh')} autoFocus /></div>
          <div className="row gap-2" style={{ justifyContent: 'flex-end' }}>
            <Button variant="ghost" onClick={() => setRenameOpen(false)}>{t('common.cancel')}</Button>
            <Button variant="primary" type="submit" disabled={!renameText.trim()}>{t('chat.rename.save')}</Button>
          </div>
        </form>
      </Overlay>
      <Overlay
        open={showDesktopBotPill && !inspector.wide && narrowBotInfoOpen}
        onClose={() => setNarrowBotInfoOpen(false)}
        title={agent.name}
      >
        <BotInfoTab ctx={botInfoCtx} go={go} />
      </Overlay>
      {liveOn && liveBotRegistryId && (
        <BotExecutorModal
          open={botExecModalOpen}
          botId={liveBotRegistryId}
          botName={agent.name}
          onClose={() => setBotExecModalOpen(false)}
          onUpdated={(updated) => {
            setLiveBotReg(updated)
            onSessionsChanged()
          }}
        />
      )}
      {phone ? (
        <PhoneFilesDrawer
          open={phoneFilesOpen}
          initialTab={phoneFilesTab}
          store={inspector}
          sessionId={sid}
          cwd={effectiveCwd}
          onClose={() => setPhoneFilesOpen(false)}
        />
      ) : (
        <Overlay
          open={modalActiveFile !== undefined}
          onClose={() => setModalFileOpen(false)}
          title={modalActiveFile ? (modalActiveFile.title?.trim() || baseName(modalActiveFile.path)) : ''}
          wide
        >
          {modalActiveFile && (
            <div className="orca-modal-preview" data-testid="chat-mobile-file-preview">
              <OrcaFilePreviewPane store={inspector} file={modalActiveFile} hideBack />
            </div>
          )}
        </Overlay>
      )}
      <Overlay
        open={modalSubagentOpen && (phone || !hasWorkbenchSidebar)}
        onClose={() => setModalSubagentOpen(false)}
        title={t('insp.tab.subagents')}
        wide
      >
        {modalSubagentOpen && (
          <div className="orca-modal-preview" data-testid="chat-mobile-subagent-preview">
            <SubagentsTab
              store={inspector}
              sessionId={sid}
              cwd={effectiveCwd}
              events={events ?? []}
              go={go}
              onOpenFile={(req) => { setModalSubagentOpen(false); handleOpenChatFile(req) }}
              onOpenDiff={(path) => { setModalSubagentOpen(false); handleOpenChatDiff(path) }}
            />
          </div>
        )}
      </Overlay>
    </section>
    {inspector.wide && inspector.visible && !inspector.expanded && onResizeInspector && <div className="chat-resizer" role="separator" aria-orientation="vertical" aria-label={t('chat.resize.inspector')} onPointerDown={onResizeInspector} />}
    {inspector.drawerMode && inspector.visible && !phone && (
      <div className="orca-drawer-scrim" data-testid="inspector-drawer-scrim" onClick={inspector.closePanel} />
    )}
    {(inspector.wide || inspector.drawerMode) && !phone && (
      <Inspector
        store={inspector}
        drawerMode={Boolean(inspector.drawerMode)}
        sessionId={sid}
        terminalSessionId={botProject ? projectFileSessionId : sid}
        sessionEngineRef={botProject ? undefined : (effectiveMeta?.engineRef ?? session.engineRef)}
        agentId={session.agentId}
        agentName={agent.name}
        agentResumeCommand={agent.resumeCommand}
        deviceId={botProject ? (botProject.deviceId || agent.deviceId || undefined) : (agent.deviceId ?? undefined)}
        cwd={effectiveCwd}
        events={events ?? []}
        acceptanceCtx={acceptanceCtx}
        botInfoCtx={showDesktopBotPill ? botInfoCtx : undefined}
        pendingAcceptancesCount={pendingAcceptancesCount}
        go={go}
      />
    )}
    </>
  )
}
