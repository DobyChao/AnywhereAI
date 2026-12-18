/**
 * INBOX — "Which things need my decision? Let me clear them one by one, fast."
 * Alabaster Atelier UX:
 *  - Desktop: 2-column Rapid Triage Split-Pane (warm paper left queue + spacious pure-white review canvas).
 *    Zero rainbow pills; a single 5px terracotta dot marks genuinely blocking items. J/K keyboard nav works in both modes.
 *  - Mobile / Tablet: clean single-column stacked flow with thumb-friendly actions and bottom-sheet editing.
 */
import './inbox.css'
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { CalendarClock, Check, ChevronDown, Clock, Copy, ExternalLink, FileText, Keyboard, Loader2, Maximize2, MessageCircle, Minimize2, MoreHorizontal, PanelRight, Pencil, RotateCcw, Search, Trash2 } from 'lucide-react'
import { copyText } from '../../lib/clipboard'
import { Inbox as InboxIcon, RefreshCw, X } from '../../ui/icons'
import type { PageProps } from '../../App'
import { useStore } from '../../lib/store'
import { useLang, useT, type TFn } from '../../lib/i18n'
import { useBreakpoint } from '../../lib/router'
import { relTime, clock, dayLabel } from '../../lib/format'
import { useActivePage } from '../../lib/active'
import { docBackend, getHub, HubClient, useDemoMode, useLiveMode } from '../../lib/api'
import { ServerRequiredState } from '../../features/live/ServerRequiredState'
import { clientStream } from '../../lib/api/clientStream'
import { fetchAttachmentBlobUrl } from '../../lib/api/attachments'
import type { ViewedInboxEntry } from '../../features/notifications/reminderCenterModel'
import { useDocActiveViewing, useReportViewedTarget } from '../../features/notifications/reminderReadStore'
import { fetchDocAssetDataUrl } from '../../lib/api/docAssets'
import { browserAvailable } from '../../lib/browserNative'
import { WindowBarContent } from '../../shell/WindowBar'
import { docSync } from '../../features/live/docSync'
import { inboxItemKey, useInboxAnswers, useLiveInbox, type InboxPending } from '../../lib/api/inbox'
import {
  batchDecideCandidates, candidateCardsOf, decideCandidate, decideProposal, docPatchPayloadOf, errorCodeOf, extractionPendingCount, failedTaskCandidatesOf, isAcceptanceActiveForUser, isAcceptanceDrafting, isAcceptanceStaleNoReply, isAcceptanceWaitingAgent, listProposals, shortId, taskCandidatesOf, todoPayloadOf, useCompletedInbox, useExtractionInbox,
  type Acceptance, type AcceptanceDocLink, type AcceptanceFileLink, type AcceptanceImage, type Candidate, type CandidateBatchItemResult, type CompletedInboxItem, type Proposal, type SessionConfirmation,
} from '../../lib/api/extraction'
import { normalizeProjectDocPath } from '../../lib/api/projects'
import { projectDirOf } from '../../lib/docTree'
import { isHtmlDocPath } from '../docs/docMedia'
import { usePrefs } from '../settings/prefs'
import { MobileInboxView } from './MobileInboxView'
import { useMobileBackLayer } from './mobileBackStack'
import { computeMobileEligibleKeys, formatCompactSource, type MobileCardIcon, type MobileCardTone, type MobileInboxCardItem, type MobileInboxFilterId, type MobileInboxGroupId } from './mobileInboxModel'
import { AcceptanceCard, AcceptanceMarkdown, CandidateCard, ExtractionSection, FailedTaskCandidateCard, ProposalLiveProvider, SessionConfirmCard, TaskProposalCard } from '../../features/extraction/ExtractionCards'
import { CompletedInboxDetail, completedOutcomeMeta } from '../../features/extraction/CompletedInboxDetail'
import { Inspector } from '../../features/inspector/Inspector'
import { clampInspectorWidth, defaultInspectorWidthFor, measureInspectorContainerBounds, sanitizePersistedInspectorWidth } from '../../features/inspector/inspectorWidth'
import { openDocQuickPreview } from '../../features/docs/docQuickPreview'
import { OrcaFilePreviewPane } from '../../features/inspector/FilesTab'
import { baseName, type PresentedFile } from '../../features/inspector/model'
import { openFileKey, useInspector, type InspectorTab } from '../../features/inspector/useInspector'
import { downloadAttachmentFile, downloadSessionFile, fetchDeviceImageBlobUrl } from '../../features/inspector/viewers/fileLoader'
import { HtmlViewer } from '../../features/inspector/viewers/HtmlViewer'
import { ImageViewer } from '../../features/inspector/viewers/ImageViewer'
import { useLiveAgents, useLiveDevices, useLiveProjects, useLiveSessions, useLiveTasks } from '../../features/live/useLive'
import { partitionAcceptanceDocs } from '../../features/extraction/acceptanceCollabModel'
import { buildInboxInProgressSummary, computeDesktopTypeChips, groupSiblingAcceptanceEntries, type DesktopInboxTypeFilter, type DesktopInboxTypeGroup } from './inboxCollabModel'
import { InboxInProgressBar, InboxInProgressPanel, InboxInProgressPill } from './InboxInProgressBar'
import type { ApprovalNode, QuestionNode } from '../../lib/agentEvents'
import { errText } from '../../features/live/errors'
import { DecisionPanel, type DecisionHandlers, type DecisionItem } from '../../features/chat/decisionCards'
import { dockUi } from '../../features/chat/answerUi'
import type { CalEvent, InboxItem } from '../../data/types'
import { localIso } from '../../data/mock'
import { suggestSlot, toItem } from '../calendar/cal-utils'
import { ProposalCard } from '../../features/ProposalCard'
import { CalendarConflictCard } from '../calendar/CalendarConflictCard'
import { syncProviderName, useCalendarSync, type CalendarSyncConflict } from '../../lib/api/calendarSync'
import { Button, Card, Check_, ConfirmDialog, ContextMenu, DateField, EmptyState, IconButton, Kbd, Overlay, Progress, Segmented, SelectField, Skeleton, TimeField, cx, type ContextMenuAnchor, type ContextMenuEntry } from '../../ui'
import { computeSnoozeWakeAt, formatSnoozeWakeLabel, loadSnoozedMap, pruneExpiredSnoozes, saveSnoozedMap, type SnoozeEntry, type SnoozePreset } from './inboxSnooze'
import { permissionEngineOf, permissionLabel, permissionView } from '../../features/chat/permissionLabel'
import type { AgentEvent } from '../../lib/agentEvents'
import {
  collectBatchChangesets,
  executeChunkedBatchDecide,
  isBatchEligibleCandidate,
  isBatchEligibleDemo,
  isBatchEligibleLive,
  isImeComposingEvent,
  isSafeKeyboardApproveDemo,
  isSafeKeyboardApproveLive,
  pruneBatchKeys,
  pruneOptimisticDoneKeys,
  resolveInboxDeepLink,
  revertChangesetsReverse,
  shouldIgnoreInboxKeyEvent,
  toggleBatchKey,
  type DeepLinkActiveEntry,
  type DeepLinkCompletedEntry,
} from './batchTriage'

type Filter = 'all' | 'approve' | 'accept' | 'completed'
export type LiveFilter = 'all' | 'approve' | 'accept' | 'completed'

export function liveFilterForGroup(group: string): Exclude<LiveFilter, 'all'> {
  if (group === 'completed') return 'completed'
  if (group === 'decisions') return 'approve'
  return 'accept'
}

export function matchesLiveFilter(
  filter: LiveFilter,
  group: 'decisions' | 'acceptances' | 'proposals' | 'candidates',
): boolean {
  if (filter === 'all') return true
  if (filter === 'completed') return false
  if (filter === 'approve') return group === 'decisions'
  return group === 'acceptances' || group === 'proposals' || group === 'candidates'
}

type CompletedEntry = {
  key: string
  kindLabel: string
  meta: string
  subtitle: string
  icon: MobileCardIcon
  tone: MobileCardTone
  title: string
  time?: string
  outcomeLabel: string
  outcomeTone: 'ok' | 'rej' | 'muted'
  completed: CompletedInboxItem
}

function shortKindLabelOf(entry: LiveEntry, t: TFn): string {
  if ('acceptance' in entry) {
    if (entry.acceptance.cardKind === 'blocker') {
      return t(`inbox.mobile.shortTag.blocker.${entry.acceptance.blockerKind ?? 'input'}`)
    }
    return t('inbox.mobile.shortTag.acceptance')
  }
  if ('item' in entry) return entry.kindLabel
  if ('confirmation' in entry) return t('inbox.mobile.shortTag.confirm')
  if ('calConflict' in entry) return t('inbox.mobile.shortTag.conflict')
  if ('review' in entry) return t('inbox.mobile.shortTag.acceptance')
  if ('proposal' in entry || 'dispatchNotice' in entry) return t('inbox.mobile.shortTag.proposal')
  if (entry.candidate.kind === 'todo') return t('inbox.mobile.shortTag.todo')
  if (entry.candidate.kind === 'doc_patch') return t('inbox.mobile.shortTag.doc_patch')
  return t('inbox.mobile.shortTag.task')
}

const isDemoApproval = (i: InboxItem) => i.urgency === 'blocking' || i.kind === 'question' || i.kind === 'conflict'
const matches = (f: Filter, i: InboxItem) =>
  f === 'all' ? true
  : f === 'approve' ? isDemoApproval(i)
  : f === 'accept' ? !isDemoApproval(i)
  : false

/** Proposal cards read projects/agents/devices from one provider instead of subscribing per card. */
export default function Page(props: PageProps) {
  return <ProposalLiveProvider><InboxPage {...props} /></ProposalLiveProvider>
}

function InboxPage({ param, go }: PageProps) {
  const live = useLiveMode()
  const demo = useDemoMode()
  if (live) return <LiveInbox param={param} go={go} />
  if (demo) return <DemoPage param={param} go={go} />
  return <ServerRequiredState icon={InboxIcon} titleKey="offline.inbox.title" bodyKey="offline.inbox.body" go={go} />
}

type ReviewNotif = { id: number; title: string; body: string; ref: string | null }
type LiveEntryBase = {
  key: string
  group: 'decisions' | 'acceptances' | 'proposals' | 'candidates'
  blocking: boolean
  waitingAgent?: boolean
  staleNoReply?: boolean
  kindLabel: string
  meta: string
  subtitle: string
  icon: MobileCardIcon
  tone: MobileCardTone
  title: string
  time?: string
}
type LiveEntry =
  | (LiveEntryBase & { group: 'decisions'; item: InboxPending })
  | (LiveEntryBase & { group: 'decisions'; confirmation: SessionConfirmation })
  | (LiveEntryBase & { group: 'decisions'; calConflict: CalendarSyncConflict })
  | (LiveEntryBase & { group: 'acceptances'; review: ReviewNotif })
  | (LiveEntryBase & { group: 'candidates'; candidate: Candidate })
  | (LiveEntryBase & { group: 'proposals'; proposal: Proposal })
  | (LiveEntryBase & { group: 'proposals'; dispatchNotice: { id: string; title: string; code: string } })
  | (LiveEntryBase & { group: 'decisions' | 'acceptances'; acceptance: Acceptance })

const INBOX_LAYOUT_KEY = 'aa.inbox-layout.v1'
const INBOX_INSPECTOR_STORAGE_KEY = 'aa.inspector.inbox.v1'
/** Stable empty event list: a fresh `[]` per render would re-run every inspector memo and effect keyed on events. */
const NO_INSPECTOR_EVENTS: AgentEvent[] = []
const defaultInboxInspectorW = () => defaultInspectorWidthFor(typeof window === 'undefined' ? 1280 : window.innerWidth, { ratio: 0.34, min: 360, max: 480 })

function parentDirOfPath(filePath: string | undefined): string | undefined {
  if (!filePath) return undefined
  const clean = filePath.trim().replace(/[\\/]+$/, '')
  const idx = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'))
  if (idx < 0) return undefined
  if (idx === 0) return '/'
  return clean.slice(0, idx)
}

function useInboxInspectorWidth(containerEl: HTMLElement | null) {
  const [width, setWidth] = useState<number>(() => {
    try {
      const v = JSON.parse(localStorage.getItem(INBOX_LAYOUT_KEY) || '{}')
      return sanitizePersistedInspectorWidth(v.inspectorW, defaultInboxInspectorW())
    } catch {
      return defaultInboxInspectorW()
    }
  })
  const preferredRef = useRef(width)
  const effectiveRef = useRef(width)
  const draggingRef = useRef(false)
  const containerElRef = useRef<HTMLElement | null>(containerEl)
  preferredRef.current = width
  containerElRef.current = containerEl

  useEffect(() => {
    const sync = () => {
      if (draggingRef.current) return
      const bounds = measureInspectorContainerBounds({
        containerEl,
        containerSelector: '.inbox-split',
        leftPaneSelector: '.inbox-rail',
        fallbackOuterRailW: 50,
        fallbackLeftPaneW: 276,
      })
      const effective = clampInspectorWidth(preferredRef.current, bounds)
      effectiveRef.current = effective
      document.documentElement.style.setProperty('--inbox-inspector-w', `${effective}px`)
    }
    sync()
    window.addEventListener('resize', sync)
    let ro: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined' && containerEl) {
      ro = new ResizeObserver(sync)
      ro.observe(containerEl)
      const railEl = containerEl.querySelector<HTMLElement>('.inbox-rail')
      if (railEl) ro.observe(railEl)
    }
    return () => {
      window.removeEventListener('resize', sync)
      ro?.disconnect()
    }
  }, [width, containerEl])

  useEffect(() => () => {
    if (draggingRef.current) {
      document.body.classList.remove('is-pane-resizing')
    }
  }, [])

  const startDrag = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    e.preventDefault()
    const el = e.currentTarget
    const container = el.closest<HTMLElement>('.inbox-split') ?? containerElRef.current
    const panelEl = el.parentElement?.querySelector<HTMLElement>('.cx-inspector:not(.orca-sidebar-expanded)')
    const renderedW = panelEl?.getBoundingClientRect().width ?? 0
    const x0 = e.clientX
    const w0 = renderedW > 0 ? Math.round(renderedW) : effectiveRef.current
    let next = w0
    let moved = false
    let frame = 0
    draggingRef.current = true
    el.setPointerCapture?.(e.pointerId)
    el.classList.add('is-dragging')
    document.body.classList.add('is-pane-resizing')
    const apply = () => {
      frame = 0
      effectiveRef.current = next
      document.documentElement.style.setProperty('--inbox-inspector-w', `${next}px`)
    }
    const move = (ev: PointerEvent) => {
      if (Math.abs(ev.clientX - x0) >= 1) moved = true
      const bounds = measureInspectorContainerBounds({
        containerEl: container,
        containerSelector: '.inbox-split',
        leftPaneSelector: '.inbox-rail',
        fallbackOuterRailW: 50,
        fallbackLeftPaneW: 276,
      })
      next = clampInspectorWidth(w0 - (ev.clientX - x0), bounds)
      if (frame === 0) frame = requestAnimationFrame(apply)
    }
    const done = () => {
      if (frame !== 0) { cancelAnimationFrame(frame); apply() }
      draggingRef.current = false
      try { el.releasePointerCapture?.(e.pointerId) } catch { /* ignore */ }
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', done)
      window.removeEventListener('pointercancel', done)
      el.classList.remove('is-dragging')
      document.body.classList.remove('is-pane-resizing')
      if (moved) {
        preferredRef.current = effectiveRef.current
        setWidth(effectiveRef.current)
        try { localStorage.setItem(INBOX_LAYOUT_KEY, JSON.stringify({ inspectorW: effectiveRef.current })) } catch { /* ignore */ }
      }
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', done)
    window.addEventListener('pointercancel', done)
  }, [])
  return { startDrag }
}

function LightboxImageContent({ image, initialSrc, onDownload }: { image: AcceptanceImage; initialSrc?: string; onDownload?: () => void }) {
  const t = useT()
  const directSrc = initialSrc ?? (!image.deviceId && !image.attachmentId ? image.url : undefined)
  const [src, setSrc] = useState<string | undefined>(directSrc)
  const [failedCode, setFailedCode] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    setFailedCode(null)
    if (initialSrc) {
      setSrc(initialSrc)
      return
    }
    if (image.deviceId && image.path) {
      setSrc(undefined)
      void fetchDeviceImageBlobUrl(image.deviceId, image.path, image.mimeType || 'image/png')
        .then((u) => { if (!cancelled) setSrc(u) })
        .catch((e) => { if (!cancelled) setFailedCode(errorCodeOf(e)) })
    } else if (image.attachmentId) {
      setSrc(undefined)
      void fetchAttachmentBlobUrl(image.attachmentId)
        .then((u) => { if (!cancelled) setSrc(u) })
        .catch((e) => { if (!cancelled) setFailedCode(errorCodeOf(e)) })
    } else if (image.url) {
      setSrc(image.url)
    } else {
      setSrc(undefined)
      setFailedCode('E_NOT_FOUND')
    }
    return () => { cancelled = true }
  }, [image, initialSrc])

  const displayPath = image.path || image.title || image.caption || image.url || 'image.png'
  if (failedCode) {
    return (
      <div className="orca-modal-preview" data-testid="inbox-lightbox-error">
        <div className="orca-pane-empty" role="alert">
          <span>{t('wb.preview.imageError')} · {errText(t, failedCode)}</span>
          {onDownload && (
            <Button size="sm" variant="secondary" onClick={onDownload}>
              {t('wb.preview.download')}
            </Button>
          )}
        </div>
      </div>
    )
  }
  return (
    <div className="orca-modal-preview">
      <ImageViewer filePath={displayPath} blobUrl={src} onDownload={onDownload} />
    </div>
  )
}

/** Live mode: everything waiting on you across all sessions + sources, answerable here. */
function LiveInbox({ param, go }: { param?: string; go: PageProps['go'] }) {
  const onActive = useActivePage()
  const t = useT(), lang = useLang()
  const bp = useBreakpoint()
  const desktop = bp === 'desktop'
  const phone = bp === 'phone'
  const kbd = bp !== 'phone'
  const { mobileInboxStyle } = usePrefs()
  const { toast, documentBodies, setCommandOpen } = useStore()
  const inbox = useLiveInbox()
  const ext = useExtractionInbox()
  const completed = useCompletedInbox()
  const calSync = useCalendarSync()
  const agents = useLiveAgents()
  const liveDevices = useLiveDevices()
  const liveSessions = useLiveSessions()
  const liveTasks = useLiveTasks()
  const liveProjects = useLiveProjects({ status: 'active', includeStats: false })
  const inProgressSummary = useMemo(
    () => buildInboxInProgressSummary({
      tasks: [...liveTasks.data, ...(ext.data.inProgressTasks ?? [])],
      acceptances: ext.data.acceptances,
      draftingAcceptances: ext.data.draftingAcceptances,
      waitingHumanLease: ext.data.waitingHumanLease,
    }),
    [liveTasks.data, ext.data.inProgressTasks, ext.data.acceptances, ext.data.draftingAcceptances, ext.data.waitingHumanLease],
  )
  const [inboxSplitEl, setInboxSplitEl] = useState<HTMLDivElement | null>(null)
  const { startDrag: startInspectorDrag } = useInboxInspectorWidth(inboxSplitEl)
  const [done, setDone] = useState<Set<string>>(() => new Set())
  const [reviews, setReviews] = useState<ReviewNotif[]>([])
  const [reviewBusyId, setReviewBusyId] = useState<number | null>(null)
  const approvingCandidateIdsRef = useRef<Set<string>>(new Set())
  const [dispatchNotices, setDispatchNotices] = useState<{ id: string; title: string; code: string }[]>([])
  const [filter, setFilter] = useState<LiveFilter>('all')
  const [subFilter, setSubFilter] = useState<DesktopInboxTypeFilter>('all')
  const [searchQuery, setSearchQuery] = useState('')
  const [showSnoozed, setShowSnoozed] = useState(false)
  const [viewMenuOpen, setViewMenuOpen] = useState(false)
  const [inProgOpen, setInProgOpen] = useState(false)
  const viewMenuRef = useRef<HTMLDivElement | null>(null)
  const hubScope = getHub()?.url ?? 'live'
  const [snoozedMap, setSnoozedMap] = useState<Record<string, SnoozeEntry>>(() => pruneExpiredSnoozes(loadSnoozedMap(hubScope)).active)
  const [deferredProposals, setDeferredProposals] = useState<Proposal[]>([])
  const [pendingDismissCandIds, setPendingDismissCandIds] = useState<Set<string>>(() => new Set())
  const pendingDismissTimersRef = useRef<Map<string, number>>(new Map())
  const [pendingRejectConfirm, setPendingRejectConfirm] = useState<LiveEntry | null>(null)
  const [mobileFilter, setMobileFilter] = useState<MobileInboxFilterId>('all')
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const [mobileOpenKey, setMobileOpenKey] = useState<string | null>(null)
  const [selectedBatchKeys, setSelectedBatchKeys] = useState<Set<string>>(() => new Set())
  const [batchMode, setBatchMode] = useState(false)
  const [batchBusy, setBatchBusy] = useState<'approve' | 'reject' | null>(null)
  const [showKeys, setShowKeys] = useState(false)
  const [modalFileOpen, setModalFileOpen] = useState(false)
  const [lightbox, setLightbox] = useState<{ image: AcceptanceImage; src?: string } | null>(null)
  const [previewDoc, setPreviewDoc] = useState<{ path: string; title: string; body: string | null; loading: boolean; error: string | null } | null>(null)
  const previewDocSeqRef = useRef(0)

  const answers = useInboxAnswers((item) => {
    setDone((p) => { const n = new Set(p); n.add(inboxItemKey(item)); return n })
    toast(t('inbox.live.synced'))
    void inbox.refresh()
  })
  const loadReviews = useCallback(() => {
    const hub = getHub()
    if (!hub) return
    const client = new HubClient({ hub: () => getHub() ?? null })
    void Promise.all([
      client.request<{ notifications: { id: number; kind: string; title: string; body: string; ref: string | null; readAt?: number | null }[] }>('GET', '/api/v1/notifications', { query: { status: 'all', limit: 50 } }),
      client.request<{ tasks?: { id: string; state?: string }[] }>('GET', '/api/v1/tasks', { query: { state: 'review', limit: 50 } }).catch(() => null),
    ]).then(([notifsRes, tasksRes]) => {
      const reviewNotifs = notifsRes.notifications.filter((n) => n.kind === 'task_review')
      if (tasksRes && Array.isArray(tasksRes.tasks)) {
        const reviewTaskIds = new Set(tasksRes.tasks.filter((tk) => tk.state === 'review').map((tk) => tk.id))
        setReviews(reviewNotifs.filter((n) => Boolean(n.ref && reviewTaskIds.has(n.ref))))
      } else {
        setReviews(reviewNotifs.filter((n) => n.readAt == null))
      }
    }).catch(() => undefined)
  }, [])
  useEffect(() => {
    loadReviews()
    return clientStream().subscribeInbox(() => loadReviews())
  }, [loadReviews])
  // Prune optimistically-hidden keys once the hub drops them so a future request reusing `(sessionId, requestId)` is never hidden.
  useEffect(() => {
    setDone((prev) => {
      if (prev.size === 0) return prev
      const next = pruneOptimisticDoneKeys(prev, inbox.data.map(inboxItemKey))
      return next.size === prev.size ? prev : next
    })
  }, [inbox.data])

  const decideReview = async (n: ReviewNotif, decision: 'accept' | 'reject') => {
    if (!n.ref || reviewBusyId !== null) return
    setReviewBusyId(n.id)
    try {
      await new HubClient({ hub: () => getHub() ?? null }).request('POST', `/api/v1/tasks/${encodeURIComponent(n.ref)}/review`, { body: { decision, notification_id: n.id } })
      setReviews((p) => p.filter((x) => x.id !== n.id))
      toast(t(decision === 'accept' ? 'inbox.review.accepted' : 'inbox.review.rejected'))
    } catch { toast(t('inbox.review.failed'), { tone: 'danger' }) } finally {
      setReviewBusyId(null)
    }
  }
  const items = useMemo(() => inbox.data.filter((i) => !done.has(inboxItemKey(i))), [inbox.data, done])
  const candidates = useMemo(() => candidateCardsOf(ext.data), [ext.data])
  const failedTaskCandidates = useMemo(() => failedTaskCandidatesOf(ext.data), [ext.data])
  const taskCandidates = useMemo(() => taskCandidatesOf(ext.data), [ext.data])
  const lingering = useMemo(() => dispatchNotices.filter((n) => !ext.data.proposals.some((p) => p.id === n.id)), [dispatchNotices, ext.data.proposals])
  const confirmations = ext.data.confirmations ?? []
  const calendarConflicts = calSync.conflicts
  const extCount = extractionPendingCount(ext.data)
  const activeReviews = useMemo(() => {
    const accTaskIds = new Set(ext.data.acceptances.map((a) => a.taskId).filter((x): x is string => Boolean(x)))
    return reviews.filter((r) => !r.ref || !accTaskIds.has(r.ref))
  }, [reviews, ext.data.acceptances])
  const total = items.length + extCount + activeReviews.length + calendarConflicts.length
  const refreshAll = async (): Promise<void> => { loadReviews(); await Promise.all([inbox.refresh(), ext.refresh(), completed.refresh(), calSync.refresh()]) }
  const refreshExtAndSessions = async (): Promise<void> => { await Promise.all([ext.refresh(), completed.refresh(), liveSessions.refresh()]) }
  const refreshExtAndCompleted = async (): Promise<void> => { await Promise.all([ext.refresh(), completed.refresh()]) }

  const agentLabel = (i: InboxPending): string => {
    const ui = i.deviceId ? `${i.deviceId}:${i.agentId}` : i.agentId
    return agents.data.find((a) => a.id === ui || a.id === i.agentId)?.name ?? i.agentId ?? i.deviceId ?? '—'
  }
  /** "Full access · bypassPermissions": the session's real CLI mode, so an approval card shows why it was raised. */
  const permissionForItem = (i: InboxPending): string | undefined => {
    const s = liveSessions.data.find((x) => x.id === i.sessionId)
    if (!s) return undefined
    const ui = i.deviceId ? `${i.deviceId}:${i.agentId}` : i.agentId
    const agent = agents.data.find((a) => a.id === ui || a.id === i.agentId)
    if (agent && agent.kind !== 'cli' && agent.kind !== 'external') return undefined
    return permissionLabel(permissionView({ engine: permissionEngineOf(agent), tier: s.permissionMode, modeId: s.modeId, planMode: s.planMode }), t)
  }
  const projectForSession = (sessionId?: string) => {
    if (!sessionId) return undefined
    const s = liveSessions.data.find((x) => x.id === sessionId)
    return s?.projectId ? liveProjects.data.find((p) => p.id === s.projectId) : undefined
  }
  const noteDispatchFailure = (p: Proposal, code: string): void => {
    setDispatchNotices((list) => (list.some((n) => n.id === p.id) ? list : [...list, { id: p.id, title: p.title, code }]))
  }
  const ackNotice = (id: string): void => {
    setDispatchNotices((list) => list.filter((n) => n.id !== id))
    void ext.refresh()
  }

  // Unified triage queue for desktop rapid split-pane
  const allEntries = useMemo<LiveEntry[]>(() => {
    const out: LiveEntry[] = []
    for (const item of items) {
      const proj = projectForSession(item.sessionId)
      const owner = agentLabel(item)
      const icon: MobileCardIcon = item.kind === 'approval' ? 'terminal' : item.kind === 'question' ? 'help' : 'alert'
      out.push({
        key: `dec:${inboxItemKey(item)}`,
        group: 'decisions',
        blocking: true,
        kindLabel: t(`inbox.live.kind.${item.kind}`),
        meta: proj ? `${proj.name} · ${owner}` : owner,
        subtitle: formatCompactSource(proj?.name, owner) || t(`inbox.live.kind.${item.kind}`),
        icon,
        tone: 'terra',
        title: item.title?.trim() || t('inbox.live.untitled'),
        time: relTime(new Date(item.askedAt).toISOString(), lang),
        item,
      })
    }
    for (const a of ext.data.acceptances.filter((x) => x.cardKind === 'blocker' && !isAcceptanceDrafting(x))) {
      const proj = a.projectId ? liveProjects.data.find((x) => x.id === a.projectId) : undefined
      const lastRep = a.replies && a.replies.length > 0 ? a.replies[a.replies.length - 1] : undefined
      const waitingAgent = isAcceptanceWaitingAgent(a)
      const staleNoReply = isAcceptanceStaleNoReply(a)
      const projName = a.projectName ?? proj?.name
      const meta = [
        projName,
        a.ownerName,
        a.blockerKind ? t(`inbox.extract.blocker.kind.${a.blockerKind}`) : undefined,
        !waitingAgent && !staleNoReply && lastRep?.by === 'agent' ? t('inbox.extract.acceptance.repliedBadge') : undefined,
      ].filter(Boolean).join(' · ')
      const bk = a.blockerKind ?? 'input'
      const icon: MobileCardIcon = bk === 'decision' ? 'scale' : bk === 'input' ? 'input' : 'lock'
      const title = a.title?.trim() || a.actionNeeded?.trim() || a.context?.trim() || t('inbox.extract.group.blockers')
      out.push({
        key: `acc:${a.id}`,
        group: 'decisions',
        blocking: !waitingAgent,
        waitingAgent,
        staleNoReply,
        kindLabel: t('inbox.extract.group.blockers'),
        meta,
        subtitle: formatCompactSource(projName, a.ownerName) || t('inbox.extract.group.blockers'),
        icon,
        tone: waitingAgent ? 'muted' : 'terra',
        title,
        time: relTime(new Date(a.updatedAt ?? a.createdAt).toISOString(), lang),
        acceptance: a,
      })
    }
    for (const c of confirmations) {
      const ui = c.deviceId ? `${c.deviceId}:${c.agentId}` : c.agentId
      const agName = agents.data.find((a) => a.id === ui || a.id === c.agentId)?.name ?? (c.agentId || '—')
      const proj = projectForSession(c.sessionId)
      const safeTitle = c.privacy !== 'normal'
        ? t('inbox.extract.confirm.privateTitle')
        : c.sessionTitle.trim() || t('inbox.live.untitled')
      const kindLabel = t(c.action === 'agent_stop' ? 'inbox.extract.confirm.agentStop' : 'inbox.extract.confirm.sessionArchive')
      out.push({
        key: `conf:${c.id}`,
        group: 'decisions',
        blocking: true,
        kindLabel,
        meta: proj ? `${proj.name} · ${agName}` : agName,
        subtitle: formatCompactSource(proj?.name, agName) || kindLabel,
        icon: 'terminal',
        tone: 'terra',
        title: safeTitle,
        time: relTime(new Date(c.createdAt).toISOString(), lang),
        confirmation: c,
      })
    }
    for (const cc of calendarConflicts) {
      const src = cc.connectionName || syncProviderName(cc.provider, t)
      out.push({
        key: `calsync:${cc.id}`,
        group: 'decisions',
        blocking: true,
        kindLabel: t('inbox.sync.kind'),
        meta: src,
        subtitle: src,
        icon: 'calendar',
        tone: 'terra',
        title: cc.remote.title || cc.local.title || t('inbox.sync.kind'),
        ...(cc.createdAt > 0 ? { time: relTime(new Date(cc.createdAt).toISOString(), lang) } : {}),
        calConflict: cc,
      })
    }
    for (const a of ext.data.acceptances.filter((x) => x.cardKind !== 'blocker' && !isAcceptanceDrafting(x))) {
      const proj = a.projectId ? liveProjects.data.find((x) => x.id === a.projectId) : undefined
      const lastRep = a.replies && a.replies.length > 0 ? a.replies[a.replies.length - 1] : undefined
      const waitingAgent = isAcceptanceWaitingAgent(a)
      const staleNoReply = isAcceptanceStaleNoReply(a)
      const projName = a.projectName ?? proj?.name
      const meta = [
        projName,
        a.ownerName,
        !waitingAgent && !staleNoReply && lastRep?.by === 'agent' ? t('inbox.extract.acceptance.repliedBadge') : undefined,
      ].filter(Boolean).join(' · ')
        || (a.proposalId ? shortId(a.proposalId) : '')
      const title = a.title?.trim()
        || a.summary?.trim()
        || (a.proposalId ? t('inbox.extract.acceptance.proposal', { id: shortId(a.proposalId) }) : t('inbox.extract.group.acceptances'))
      out.push({
        key: `acc:${a.id}`,
        group: 'acceptances',
        blocking: staleNoReply,
        waitingAgent,
        staleNoReply,
        kindLabel: t('inbox.extract.group.acceptances'),
        meta,
        subtitle: formatCompactSource(projName, a.ownerName) || t('inbox.extract.group.acceptances'),
        icon: 'checkCircle',
        tone: waitingAgent ? 'muted' : staleNoReply ? 'terra' : 'ok',
        title,
        time: relTime(new Date(a.updatedAt ?? a.createdAt).toISOString(), lang),
        acceptance: a,
      })
    }
    for (const r of activeReviews) {
      out.push({
        key: `rev:${r.id}`,
        group: 'acceptances',
        blocking: false,
        kindLabel: t('inbox.review.section'),
        meta: '',
        subtitle: t('inbox.review.section'),
        icon: 'checkCircle',
        tone: 'ok',
        title: r.title,
        review: r,
      })
    }
    for (const p of ext.data.proposals) {
      const proj = p.target.projectId ? liveProjects.data.find((x) => x.id === p.target.projectId) : undefined
      const riskStr = t('inbox.extract.proposal.riskValue', { level: t(`inbox.extract.proposal.risk.${p.risk}`) })
      out.push({
        key: `prop:${p.id}`,
        group: 'proposals',
        blocking: p.risk === 'high',
        kindLabel: t('inbox.extract.group.proposals'),
        meta: proj ? `${proj.name} · ${riskStr}` : riskStr,
        subtitle: proj?.name || riskStr,
        icon: 'zap',
        tone: p.risk === 'high' ? 'terra' : 'agent',
        title: p.title,
        time: relTime(new Date(p.createdAt).toISOString(), lang),
        proposal: p,
      })
    }
    for (const n of lingering) {
      out.push({
        key: `dn:${n.id}`,
        group: 'proposals',
        blocking: false,
        kindLabel: t('inbox.extract.group.proposals'),
        meta: n.code,
        subtitle: n.code,
        icon: 'alert',
        tone: 'muted',
        title: n.title,
        dispatchNotice: n,
      })
    }
    for (const c of candidates) {
      const doc = docPatchPayloadOf(c.payload)
      const todo = todoPayloadOf(c.payload)
      const targetPath = doc?.target.path ?? todo?.target.path
      const kindLabel = t(`inbox.extract.kind.${c.kind}`)
      const icon: MobileCardIcon = c.kind === 'todo' ? 'checkSq' : c.kind === 'doc_patch' ? 'fileText' : 'alert'
      out.push({
        key: `cand:${c.id}`,
        group: 'candidates',
        blocking: c.status === 'needs_review',
        kindLabel,
        meta: shortId(c.sourceId),
        subtitle: targetPath || kindLabel,
        icon,
        tone: c.status === 'needs_review' ? 'terra' : 'ok',
        title: c.title,
        time: relTime(new Date(c.createdAt).toISOString(), lang),
        candidate: c,
      })
    }
    for (const c of failedTaskCandidates) {
      out.push({
        key: `cand:${c.id}`,
        group: 'candidates',
        blocking: true,
        kindLabel: t('inbox.extract.kind.task'),
        meta: shortId(c.sourceId),
        subtitle: t('inbox.extract.kind.task'),
        icon: 'alert',
        tone: 'terra',
        title: c.title,
        time: relTime(new Date(c.createdAt).toISOString(), lang),
        candidate: c,
      })
    }
    const activeOut = out.filter((e) => !('acceptance' in e && e.waitingAgent))
    const waitingOut = out.filter((e) => 'acceptance' in e && e.waitingAgent)
    return [...activeOut, ...waitingOut]
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, confirmations, calendarConflicts, activeReviews, candidates, failedTaskCandidates, ext.data.proposals, lingering, ext.data.acceptances, agents.data, liveSessions.data, liveProjects.data, lang, t])

  const completedEntries = useMemo<CompletedEntry[]>(() => {
    return completed.items.map((item) => {
      const outcome = completedOutcomeMeta(item, t)
      const time = item.decidedAt > 0 ? relTime(new Date(item.decidedAt).toISOString(), lang) : undefined
      if (item.kind === 'acceptance') {
        const a = item.acceptance
        const isBlocker = a.cardKind === 'blocker'
        const proj = a.projectId ? liveProjects.data.find((p) => p.id === a.projectId) : undefined
        const projName = a.projectName ?? proj?.name
        const meta = [projName, a.ownerName].filter(Boolean).join(' · ')
        const bk = a.blockerKind ?? 'input'
        const icon: MobileCardIcon = isBlocker ? (bk === 'decision' ? 'scale' : bk === 'input' ? 'input' : 'lock') : 'checkCircle'
        const title = a.title?.trim()
          || (isBlocker
            ? (a.actionNeeded?.trim() || a.context?.trim() || t('inbox.extract.group.blockers'))
            : (a.summary?.trim() || (a.proposalId ? t('inbox.extract.acceptance.proposal', { id: shortId(a.proposalId) }) : t('inbox.extract.group.acceptances'))))
        return {
          key: `done:acceptance:${item.id}`,
          kindLabel: isBlocker ? t('inbox.extract.group.blockers') : t('inbox.extract.group.acceptances'),
          meta,
          subtitle: formatCompactSource(projName, a.ownerName) || (isBlocker ? t('inbox.extract.group.blockers') : t('inbox.extract.group.acceptances')),
          icon,
          tone: outcome.tone === 'ok' ? 'ok' : outcome.tone === 'rej' ? 'terra' : 'muted',
          title,
          ...(time ? { time } : {}),
          outcomeLabel: outcome.label,
          outcomeTone: outcome.tone,
          completed: item,
        }
      }
      if (item.kind === 'proposal') {
        const p = item.proposal
        const proj = p.target.projectId ? liveProjects.data.find((x) => x.id === p.target.projectId) : undefined
        return {
          key: `done:proposal:${item.id}`,
          kindLabel: t('inbox.extract.group.proposals'),
          meta: proj?.name ?? '',
          subtitle: proj?.name || t('inbox.extract.group.proposals'),
          icon: 'zap',
          tone: outcome.tone === 'ok' ? 'agent' : outcome.tone === 'rej' ? 'terra' : 'muted',
          title: p.title,
          ...(time ? { time } : {}),
          outcomeLabel: outcome.label,
          outcomeTone: outcome.tone,
          completed: item,
        }
      }
      const c = item.confirmation
      const ui = c.deviceId ? `${c.deviceId}:${c.agentId}` : c.agentId
      const agName = agents.data.find((a) => a.id === ui || a.id === c.agentId)?.name ?? (c.agentId || '—')
      const proj = projectForSession(c.sessionId)
      const safeTitle = c.privacy !== 'normal'
        ? t('inbox.extract.confirm.privateTitle')
        : c.sessionTitle.trim() || t('inbox.live.untitled')
      const kindLabel = t(c.action === 'agent_stop' ? 'inbox.extract.confirm.agentStop' : 'inbox.extract.confirm.sessionArchive')
      return {
        key: `done:confirmation:${item.id}`,
        kindLabel,
        meta: proj ? `${proj.name} · ${agName}` : agName,
        subtitle: formatCompactSource(proj?.name, agName) || kindLabel,
        icon: 'terminal',
        tone: outcome.tone === 'ok' ? 'ok' : outcome.tone === 'rej' ? 'terra' : 'muted',
        title: safeTitle,
        ...(time ? { time } : {}),
        outcomeLabel: outcome.label,
        outcomeTone: outcome.tone,
        completed: item,
      }
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [completed.items, agents.data, liveSessions.data, liveProjects.data, lang, t])

  useEffect(() => {
    saveSnoozedMap(hubScope, snoozedMap)
  }, [hubScope, snoozedMap])

  useEffect(() => {
    const checkWake = () => {
      setSnoozedMap((prev) => {
        const { active, wokeKeys } = pruneExpiredSnoozes(prev)
        if (wokeKeys.length > 0) {
          toast(t('inbox.snooze.woke', { n: wokeKeys.length }), { tone: 'ok' })
          return active
        }
        return prev
      })
    }
    const id = window.setInterval(checkWake, 30_000)
    window.addEventListener('focus', checkWake)
    return () => { window.clearInterval(id); window.removeEventListener('focus', checkWake) }
  }, [t, toast])

  // Flush any pending 5s delayed candidate dismissals on pagehide / unmount so nothing is dropped
  useEffect(() => {
    const flush = () => {
      for (const [cid, timerId] of pendingDismissTimersRef.current.entries()) {
        window.clearTimeout(timerId)
        pendingDismissTimersRef.current.delete(cid)
        void decideCandidate(cid, { action: 'reject' }).catch(() => undefined)
      }
    }
    window.addEventListener('pagehide', flush)
    return () => { window.removeEventListener('pagehide', flush); flush() }
  }, [])

  useEffect(() => {
    if (!showSnoozed) return
    let alive = true
    void listProposals({ status: 'deferred', limit: 30 })
      .then((rows) => { if (alive) setDeferredProposals(rows) })
      .catch(() => undefined)
    return () => { alive = false }
  }, [showSnoozed])

  const snoozeLiveEntry = useCallback((entry: LiveEntry, preset: SnoozePreset) => {
    const wakeAt = computeSnoozeWakeAt(preset)
    const nextEntry: SnoozeEntry = {
      key: entry.key,
      title: entry.title,
      kindLabel: entry.kindLabel,
      snoozedAt: Date.now(),
      wakeAt,
      preset,
    }
    setSnoozedMap((prev) => ({ ...prev, [entry.key]: nextEntry }))
    toast(t('inbox.snooze.toast', { when: formatSnoozeWakeLabel(wakeAt, lang) }), {
      tone: 'ok',
      undo: () => {
        setSnoozedMap((prev) => {
          const copy = { ...prev }
          delete copy[entry.key]
          return copy
        })
      },
    })
  }, [lang, t, toast])

  const unsnoozeLiveKey = useCallback((key: string) => {
    setSnoozedMap((prev) => {
      const copy = { ...prev }
      delete copy[key]
      return copy
    })
  }, [])

  const isCompletedFilter = phone ? mobileFilter === 'completed' : (!showSnoozed && filter === 'completed')
  const visibleAllEntries = useMemo(
    () => allEntries.filter((e) => {
      if (snoozedMap[e.key]) return false
      if ('candidate' in e && pendingDismissCandIds.has(e.candidate.id)) return false
      return true
    }),
    [allEntries, snoozedMap, pendingDismissCandIds],
  )
  const filteredEntries = useMemo(() => {
    if (filter === 'completed' || showSnoozed) return []
    const q = searchQuery.trim().toLowerCase()
    return visibleAllEntries.filter((e) => {
      if (!matchesLiveFilter(filter, e.group)) return false
      if (subFilter !== 'all' && e.group !== subFilter) return false
      if (q) {
        const hay = `${e.title} ${e.subtitle} ${e.kindLabel} ${e.meta}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }, [visibleAllEntries, filter, subFilter, searchQuery, showSnoozed])
  const filteredCompletedEntries = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    if (!q) return completedEntries
    return completedEntries.filter((e) => {
      const hay = `${e.title} ${e.subtitle} ${e.kindLabel} ${e.outcomeLabel} ${e.meta}`.toLowerCase()
      return hay.includes(q)
    })
  }, [completedEntries, searchQuery])
  useEffect(() => {
    if (subFilter === 'all') return
    if (!visibleAllEntries.some((e) => e.group === subFilter)) {
      setSubFilter('all')
    }
  }, [visibleAllEntries, subFilter])
  useEffect(() => {
    if (!viewMenuOpen) return
    const onPointerDown = (e: PointerEvent) => {
      if (viewMenuRef.current && !viewMenuRef.current.contains(e.target as Node)) {
        setViewMenuOpen(false)
      }
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isImeComposingEvent(e)) {
        e.preventDefault()
        setViewMenuOpen(false)
      }
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [viewMenuOpen])
  useEffect(() => {
    if (inProgOpen && inProgressSummary.items.length === 0) {
      setInProgOpen(false)
    }
  }, [inProgOpen, inProgressSummary.items.length])
  const activeEntry = useMemo(
    () => (phone
      ? (mobileOpenKey ? allEntries.find((e) => e.key === mobileOpenKey) ?? null : null)
      : isCompletedFilter
        ? null
        : (filteredEntries.find((e) => e.key === selectedKey) ?? filteredEntries[0] ?? null)),
    [phone, mobileOpenKey, allEntries, isCompletedFilter, filteredEntries, selectedKey],
  )
  const activeCompletedEntry = useMemo(
    () => (phone
      ? (mobileOpenKey ? completedEntries.find((e) => e.key === mobileOpenKey) ?? null : null)
      : isCompletedFilter
        ? (filteredCompletedEntries.find((e) => e.key === selectedKey) ?? filteredCompletedEntries[0] ?? null)
        : null),
    [phone, mobileOpenKey, completedEntries, filteredCompletedEntries, isCompletedFilter, selectedKey],
  )

  const activelyViewing = useDocActiveViewing(onActive, phone)
  const viewedInboxEntries = useMemo<ViewedInboxEntry[] | null>(() => {
    if (!activelyViewing || isCompletedFilter) return null
    const mapEntry = (e: LiveEntry): ViewedInboxEntry | null => {
      if ('item' in e) return { type: 'pending', sessionId: e.item.sessionId, requestId: e.item.requestId }
      if ('acceptance' in e) return { type: 'acceptance', id: e.acceptance.id }
      if ('proposal' in e) return { type: 'proposal', id: e.proposal.id }
      if ('candidate' in e) return { type: 'candidate', id: e.candidate.id }
      if ('confirmation' in e) return { type: 'confirmation', id: e.confirmation.id }
      if ('calConflict' in e) return { type: 'calsync', id: e.calConflict.id, ...(e.calConflict.docPath ? { docPath: e.calConflict.docPath } : {}) }
      if ('review' in e) return { type: 'review', notificationId: e.review.id }
      return null
    }
    if (phone || desktop) {
      if (!activeEntry) return null
      const one = mapEntry(activeEntry)
      return one ? [one] : null
    }
    // INB-04: On tablet, never mark the entire inbox read on page entry.
    return null
  }, [activelyViewing, isCompletedFilter, phone, desktop, activeEntry])
  useReportViewedTarget('inbox', viewedInboxEntries ? { kind: 'inbox', entries: viewedInboxEntries } : null)

  // Pin whatever the detail pane is showing. Without this the pane follows "the first entry", so a request that arrives while you
  // are reading (now within a fraction of a second, because the hub pushes it) would swap the card under you and drop what you typed.
  // Once the pinned entry is decided it disappears from the list and the pane falls back to the first remaining one, which is pinned in turn.
  useEffect(() => {
    if (phone) return
    const curKey = isCompletedFilter ? activeCompletedEntry?.key : activeEntry?.key
    if (curKey && selectedKey !== curKey) setSelectedKey(curKey)
  }, [phone, isCompletedFilter, activeCompletedEntry, activeEntry, selectedKey])

  // Right-hand Inspector sidebar for acceptance cards (both pending and completed historical acceptances).
  const activeAcceptance: Acceptance | null =
    activeEntry && 'acceptance' in activeEntry
      ? activeEntry.acceptance
      : activeCompletedEntry && activeCompletedEntry.completed.kind === 'acceptance'
        ? activeCompletedEntry.completed.acceptance
        : null
  const deviceOnlineById = useMemo<Readonly<Record<string, boolean>>>(() => {
    const out: Record<string, boolean> = {}
    for (const d of liveDevices.data) out[d.id] = d.state !== 'offline'
    return out
  }, [liveDevices.data])
  const deviceNameById = useMemo(() => new Map(liveDevices.data.map((d) => [d.id, d.name])), [liveDevices.data])
  const activeAccProject = useMemo(
    () => (activeAcceptance?.projectId ? liveProjects.data.find((p) => p.id === activeAcceptance.projectId) : undefined),
    [liveProjects.data, activeAcceptance?.projectId],
  )
  const activeAccSession = useMemo(
    () => (activeAcceptance?.sessionId ? liveSessions.data.find((s) => s.id === activeAcceptance.sessionId) : undefined),
    [liveSessions.data, activeAcceptance?.sessionId],
  )
  const activeAccSessionDeviceId = useMemo(() => {
    if (!activeAccSession) return undefined
    const ag = agents.data.find((a) => a.id === activeAccSession.agentId)
    return ag?.deviceId ?? undefined
  }, [agents.data, activeAccSession])

  const defaultDeviceId = useMemo(() => {
    if (!activeAcceptance) return undefined
    const firstFile = activeAcceptance.files?.[0]
    if (firstFile?.deviceId) return firstFile.deviceId
    const firstDevImg = activeAcceptance.images?.find((img) => img.deviceId && img.path)
    if (firstDevImg?.deviceId) return firstDevImg.deviceId
    return activeAccProject?.deviceId ?? activeAccSessionDeviceId
  }, [activeAcceptance, activeAccProject?.deviceId, activeAccSessionDeviceId])

  const defaultCwd = useMemo(() => {
    if (!activeAcceptance) return undefined
    const firstFile = activeAcceptance.files?.[0]
    if (firstFile?.path) return parentDirOfPath(firstFile.path) ?? firstFile.path
    const firstDevImg = activeAcceptance.images?.find((img) => img.deviceId && img.path)
    if (firstDevImg?.path) return parentDirOfPath(firstDevImg.path) ?? firstDevImg.path
    return activeAccProject?.rootPath ?? activeAccSession?.cwd
  }, [activeAcceptance, activeAccProject?.rootPath, activeAccSession?.cwd])

  const externalPresented = useMemo<PresentedFile[]>(() => {
    if (!activeAcceptance) return []
    const out: PresentedFile[] = []
    const seen = new Set<string>()
    const at = activeAcceptance.updatedAt ?? activeAcceptance.createdAt
    for (const f of activeAcceptance.files ?? []) {
      const displayPath = f.path || f.name || f.attachmentId || 'file'
      const key = openFileKey({ path: displayPath, deviceId: f.deviceId, attachmentId: f.attachmentId })
      if (seen.has(key)) continue
      seen.add(key)
      out.push({
        path: displayPath,
        ...(f.deviceId ? { deviceId: f.deviceId, deviceName: f.deviceName ?? deviceNameById.get(f.deviceId) } : {}),
        ...(f.attachmentId ? { attachmentId: f.attachmentId } : {}),
        ...(f.size !== undefined ? { byteSize: f.size } : {}),
        ...(f.mimeType ? { mimeType: f.mimeType } : {}),
        ...(f.sha256 ? { sha256: f.sha256 } : {}),
        ...(f.title ? { title: f.title } : {}),
        ...(f.description ? { description: f.description } : {}),
        toolId: `acc:${activeAcceptance.id}`,
        at,
      })
    }
    for (const img of activeAcceptance.images ?? []) {
      if (!img.deviceId || !img.path) continue
      const key = openFileKey({ path: img.path, deviceId: img.deviceId })
      if (seen.has(key)) continue
      seen.add(key)
      out.push({
        path: img.path,
        deviceId: img.deviceId,
        deviceName: img.deviceName ?? deviceNameById.get(img.deviceId),
        ...(img.title || img.caption ? { title: img.title || img.caption } : {}),
        ...(img.caption && img.title ? { description: img.caption } : {}),
        toolId: `acc:${activeAcceptance.id}`,
        at,
      })
    }
    return out
  }, [activeAcceptance, deviceNameById])

  const hasBrowserSidebar = desktop && browserAvailable()
  const inboxInspectorTabs = useMemo<readonly InspectorTab[]>(
    () => (hasBrowserSidebar ? ['files', 'browser'] : ['files']),
    [hasBrowserSidebar],
  )
  const inspectorSessionId = activeAcceptance ? `acc:${activeAcceptance.id}` : (!desktop ? 'acc:mobile' : undefined)
  const inspector = useInspector({
    sessionId: inspectorSessionId,
    defaultDeviceId,
    deviceOnlineById,
    externalPresented,
    events: NO_INSPECTOR_EVENTS,
    enabled: desktop && activeAcceptance !== null,
    disableSubagents: true,
    cwd: defaultCwd,
    storageKey: INBOX_INSPECTOR_STORAGE_KEY,
    defaultHidden: true,
    allowedTabs: inboxInspectorTabs,
  })

  useEffect(() => { setModalFileOpen(false) }, [inspectorSessionId, desktop])

  const handleOpenAcceptanceFile = useCallback((file: AcceptanceFileLink) => {
    const displayPath = file.path || file.name || file.attachmentId || 'file'
    inspector.openFile({
      path: displayPath,
      ...(file.deviceId ? { deviceId: file.deviceId, deviceName: file.deviceName ?? deviceNameById.get(file.deviceId) } : {}),
      ...(file.attachmentId ? { attachmentId: file.attachmentId } : {}),
      ...(file.size !== undefined ? { byteSize: file.size } : {}),
      ...(file.mimeType ? { mimeType: file.mimeType } : {}),
      ...(file.sha256 ? { sha256: file.sha256 } : {}),
      title: file.title ?? file.name,
      description: file.description,
    })
    if (!desktop) setModalFileOpen(true)
  }, [inspector, deviceNameById, desktop])

  // On wide desktop Inbox, automatically surface an acceptance card's primary interactive `.html` deliverable in the right
  // preview pane once per selected card so interactive prototypes are immediately usable without extra clicks.
  const autoOpenedHtmlAccRef = useRef<string | null>(null)
  useEffect(() => {
    if (!desktop || !onActive || !inspector.wide || !activeAcceptance) return
    if (autoOpenedHtmlAccRef.current === activeAcceptance.id) return
    const htmlFile = (activeAcceptance.files ?? []).find((f) => {
      const p = f.path || f.name || ''
      const isHtml = /\.html?$/i.test(p) || Boolean(f.mimeType && /^text\/html\b/i.test(f.mimeType))
      if (!isHtml) return false
      if (f.attachmentId) return true
      return !f.deviceId || deviceOnlineById[f.deviceId] !== false
    })
    if (!htmlFile) return
    autoOpenedHtmlAccRef.current = activeAcceptance.id
    handleOpenAcceptanceFile(htmlFile)
  }, [desktop, onActive, inspector.wide, activeAcceptance, deviceOnlineById, handleOpenAcceptanceFile])

  const handlePreviewAcceptanceImage = useCallback((image: AcceptanceImage, resolvedSrc?: string) => {
    if (desktop && image.deviceId && image.path) {
      handleOpenAcceptanceFile({
        deviceId: image.deviceId,
        deviceName: image.deviceName ?? deviceNameById.get(image.deviceId),
        path: image.path,
        ...(image.title || image.caption ? { title: image.title || image.caption } : {}),
        ...(image.caption && image.title ? { description: image.caption } : {}),
      })
      return
    }
    setLightbox({ image, src: resolvedSrc })
  }, [desktop, handleOpenAcceptanceFile, deviceNameById])

  const handlePreviewAcceptanceDoc = useCallback((doc: AcceptanceDocLink) => {
    const seq = ++previewDocSeqRef.current
    const title = doc.title?.trim() || baseName(doc.path)
    const cached = documentBodies[doc.path]
    if (typeof cached === 'string') {
      setPreviewDoc({ path: doc.path, title, body: cached, loading: false, error: null })
      return
    }
    setPreviewDoc({ path: doc.path, title, body: null, loading: true, error: null })
    void docBackend().get(doc.path)
      .then((res) => {
        if (previewDocSeqRef.current !== seq) return
        if (!res) {
          setPreviewDoc({ path: doc.path, title, body: null, loading: false, error: 'E_DOC_NOT_FOUND' })
          return
        }
        setPreviewDoc({ path: doc.path, title, body: res.body, loading: false, error: null })
      })
      .catch((e) => {
        if (previewDocSeqRef.current !== seq) return
        setPreviewDoc({ path: doc.path, title, body: null, loading: false, error: errorCodeOf(e) })
      })
  }, [documentBodies])

  const resolvePreviewDocImage = useCallback(
    (rawSrc: string) => fetchDocAssetDataUrl(rawSrc, previewDoc?.path),
    [previewDoc?.path],
  )

  const [modalFileFullscreen, setModalFileFullscreen] = useState(false)
  const [liveCtxMenu, setLiveCtxMenu] = useState<{ title: string; subtitle?: string; anchor: ContextMenuAnchor | null; mode: 'auto' | 'sheet'; items: ContextMenuEntry[] } | null>(null)
  const modalActiveFile = !desktop && modalFileOpen && inspector.activePath
    ? inspector.files.find((f) => openFileKey(f) === inspector.activePath)
    : undefined

  const closeModalFile = useCallback(() => {
    setModalFileOpen(false)
    setModalFileFullscreen(false)
  }, [])
  const closePreviewDoc = useCallback(() => setPreviewDoc(null), [])
  const closeLightbox = useCallback(() => setLightbox(null), [])

  // System Back Layer 2 (phone only): unwind nested preview overlays before dismissing the detail sheet/push view.
  useMobileBackLayer(phone && onActive && modalActiveFile !== undefined, closeModalFile)
  useMobileBackLayer(phone && onActive && previewDoc !== null, closePreviewDoc)
  useMobileBackLayer(phone && onActive && lightbox !== null, closeLightbox)

  // Closing mobile detail always clears any open mobile preview overlay so nothing lingers over the list.
  useEffect(() => {
    if (!phone || mobileOpenKey !== null) return
    setModalFileOpen(false)
    setModalFileFullscreen(false)
    setPreviewDoc(null)
    setLightbox(null)
  }, [phone, mobileOpenKey])

  const previewOverlays = (
    <>
      <Overlay
        open={modalActiveFile !== undefined}
        onClose={closeModalFile}
        title={modalActiveFile ? (modalActiveFile.title?.trim() || baseName(modalActiveFile.path)) : ''}
        headerActions={
          <IconButton
            icon={modalFileFullscreen ? Minimize2 : Maximize2}
            size={16}
            label={t(modalFileFullscreen ? 'wb.panel.exitFullscreen' : 'wb.panel.fullscreen')}
            aria-pressed={modalFileFullscreen}
            data-testid="mobile-preview-fullscreen"
            onClick={() => setModalFileFullscreen((v) => !v)}
          />
        }
        className={cx('orca-preview-overlay', modalFileFullscreen && 'is-fullscreen')}
        wide
      >
        {modalActiveFile && (
          <div className="orca-modal-preview" data-testid="inbox-mobile-file-preview" data-fullscreen={modalFileFullscreen ? 'true' : 'false'}>
            <OrcaFilePreviewPane store={inspector} file={modalActiveFile} hideBack />
          </div>
        )}
      </Overlay>
      <Overlay
        open={previewDoc !== null}
        onClose={closePreviewDoc}
        title={previewDoc?.title ?? ''}
        wide
      >
        {previewDoc && (
          <div className="orca-modal-preview" data-testid="inbox-html-doc-preview">
            {previewDoc.loading ? (
              <div className="orca-pane-empty">
                <Loader2 size={16} className="cx-spin" aria-hidden />
                <span>{t('insp.files.loading')}</span>
              </div>
            ) : previewDoc.error || previewDoc.body === null ? (
              <div className="orca-pane-empty">
                <span>{previewDoc.error ? errText(t, previewDoc.error) : t('insp.files.unreadable')}</span>
                <Button size="sm" variant="secondary" onClick={() => { const p = previewDoc.path; setPreviewDoc(null); go('docs', p) }}>
                  {t('inbox.extract.acceptance.openDoc', { title: t('nav.docs') })}
                </Button>
              </div>
            ) : (
              <HtmlViewer
                filePath={previewDoc.path}
                text={previewDoc.body}
                resolveLocalImage={resolvePreviewDocImage}
                extraActions={(
                  <button
                    type="button"
                    className="orca-html-script-btn"
                    onClick={() => { const p = previewDoc.path; setPreviewDoc(null); go('docs', p) }}
                  >
                    <ExternalLink size={12} aria-hidden />
                    <span>{t('nav.docs')}</span>
                  </button>
                )}
              />
            )}
          </div>
        )}
      </Overlay>
      <Overlay
        open={lightbox !== null}
        onClose={closeLightbox}
        title={lightbox ? (lightbox.image.title?.trim() || lightbox.image.caption?.trim() || (lightbox.image.path ? baseName(lightbox.image.path) : t('inbox.extract.acceptance.images'))) : ''}
        wide
      >
        {lightbox && (
          <LightboxImageContent
            image={lightbox.image}
            initialSrc={lightbox.src}
            onDownload={(lightbox.image.deviceId && lightbox.image.path) || lightbox.image.attachmentId
              ? () => {
                  const req = lightbox.image.deviceId && lightbox.image.path
                    ? downloadSessionFile({ kind: 'device', deviceId: lightbox.image.deviceId }, lightbox.image.path)
                    : downloadAttachmentFile(lightbox.image.attachmentId!, lightbox.image.title || 'image')
                  void req.then((res) => {
                    if (!res.ok) toast(t('wb.preview.downloadFailed', { reason: errText(t, res.code, res.details, res.message) }), { tone: 'danger' })
                    else if (res.savedPath) toast(t('wb.preview.downloadSaved', { name: res.name }), { tone: 'ok' })
                  })
                }
              : undefined}
          />
        )}
      </Overlay>
    </>
  )

  const eligibleLiveEntries = useMemo(() => {
    if (phone) {
      if (mobileFilter === 'completed') return []
      if ((mobileInboxStyle === 'cards' || mobileInboxStyle === 'compact') && mobileFilter !== 'all' && mobileFilter !== 'candidates') {
        return []
      }
      return allEntries.filter((e) => isBatchEligibleLive(e))
    }
    return filteredEntries.filter((e) => isBatchEligibleLive(e))
  }, [phone, mobileFilter, mobileInboxStyle, filteredEntries, allEntries])
  const eligibleLiveKeys = useMemo(() => eligibleLiveEntries.map((e) => e.key), [eligibleLiveEntries])

  useEffect(() => {
    setSelectedBatchKeys((prev) => {
      if (prev.size === 0) return prev
      const next = pruneBatchKeys(prev, eligibleLiveKeys)
      return next.size === prev.size ? prev : next
    })
  }, [eligibleLiveKeys])

  const toggleBatchSelect = (key: string) => {
    setSelectedBatchKeys((prev) => toggleBatchKey(prev, key))
  }

  const selectAllLowRisk = () => {
    if (eligibleLiveKeys.length === 0) return
    setBatchMode(true)
    setSelectedBatchKeys((prev) => (
      eligibleLiveKeys.every((k) => prev.has(k)) ? new Set() : new Set(eligibleLiveKeys)
    ))
  }

  const toggleDesktopBatchMode = () => {
    setBatchMode((prev) => {
      if (prev) setSelectedBatchKeys(new Set())
      return !prev
    })
  }

  const runLiveBatch = async (action: 'approve' | 'reject'): Promise<void> => {
    if (batchBusy || selectedBatchKeys.size === 0) return
    const entries = eligibleLiveEntries.filter((e) => selectedBatchKeys.has(e.key))
    const ids = entries.map((e) => ('candidate' in e ? e.candidate.id : '')).filter(Boolean)
    if (ids.length === 0) return
    setBatchBusy(action)
    try {
      const { results } = await executeChunkedBatchDecide(
        ids,
        async (chunk) => {
          const res = await batchDecideCandidates({
            ids: chunk,
            action,
            allowDocPatchAppend: action === 'approve',
            rebaseStaleTodos: action === 'approve',
          })
          return res.results
        },
        25,
      )
      const succeeded = results.filter((r) => r.ok)
      const failed = results.filter((r) => !r.ok)
      const changesetIds = collectBatchChangesets(results)
      const failedKeys = new Set(failed.map((r) => `cand:${r.id}`))
      setSelectedBatchKeys(failedKeys)

      await ext.refresh()
      if (changesetIds.length > 0) void docSync.hydrate()

      const undoFn = changesetIds.length > 0
        ? () => {
            void revertChangesetsReverse(changesetIds, (cid) => docBackend().revert(cid)).then(async (rv) => {
              await ext.refresh()
              void docSync.hydrate()
              if (rv.failed.length === 0) {
                toast(t('inbox.batch.undoneSummary', { n: rv.reverted }), { tone: 'ok' })
              } else {
                toast(t('inbox.batch.undoPartial', { ok: rv.reverted, fail: rv.failed.length }), { tone: 'danger' })
              }
            })
          }
        : undefined

      if (failed.length === 0) {
        toast(
          t(action === 'approve' ? 'inbox.batch.approvedSummary' : 'inbox.batch.dismissedSummary', { n: succeeded.length }),
          { tone: 'ok', ...(undoFn ? { undo: undoFn } : {}) },
        )
      } else if (succeeded.length > 0) {
        const code = failed[0]?.error?.code ?? 'E_CONFLICT'
        toast(
          t('inbox.batch.partialSummary', { ok: succeeded.length, fail: failed.length, code: errText(t, code) }),
          { ...(undoFn ? { undo: undoFn } : {}) },
        )
      } else {
        const code = failed[0]?.error?.code ?? 'E_CONFLICT'
        toast(t('inbox.batch.failedSummary', { code: errText(t, code) }), { tone: 'danger' })
      }
    } catch (e) {
      toast(t('inbox.batch.failedSummary', { code: errText(t, errorCodeOf(e)) }), { tone: 'danger' })
    } finally {
      setBatchBusy(null)
    }
  }

  const approveSingleSafeCandidate = async (candidate: Candidate): Promise<void> => {
    if (approvingCandidateIdsRef.current.has(candidate.id)) return
    approvingCandidateIdsRef.current.add(candidate.id)
    try {
      const r = await decideCandidate(candidate.id, { action: 'approve' })
      await ext.refresh()
      if (r.changesetId) {
        void docSync.hydrate()
        const cid = r.changesetId
        toast(t('inbox.extract.candidate.approved'), {
          tone: 'ok',
          undo: () => {
            void docBackend().revert(cid).then(async (rv) => {
              await ext.refresh()
              void docSync.hydrate()
              if (rv.ok) toast(t('toast.undone'))
              else toast(t('inbox.batch.undoPartial', { ok: 0, fail: 1 }), { tone: 'danger' })
            })
          },
        })
      } else {
        toast(t('inbox.extract.candidate.approved'), { tone: 'ok' })
      }
    } catch (e) {
      toast(t('inbox.extract.candidate.error', { error: errText(t, errorCodeOf(e)) }), { tone: 'danger' })
    } finally {
      approvingCandidateIdsRef.current.delete(candidate.id)
    }
  }

  // Focus & scroll target item at most once per `param` navigation (including `#/inbox/completed` and completed archive keys)
  const appliedParamRef = useRef<string | null>(null)
  useEffect(() => {
    if (!onActive || !param) {
      appliedParamRef.current = null
      return
    }
    if (appliedParamRef.current === param) return
    const activeIndex: DeepLinkActiveEntry[] = allEntries.map((e) => {
      if ('item' in e) return { key: e.key, group: e.group, ids: [inboxItemKey(e.item)], fallbackIds: [e.item.requestId] }
      if ('confirmation' in e) return { key: e.key, group: e.group, ids: [e.confirmation.id] }
      if ('calConflict' in e) return { key: e.key, group: e.group, ids: [e.calConflict.id] }
      if ('candidate' in e) return { key: e.key, group: e.group, ids: [e.candidate.id] }
      if ('proposal' in e) return { key: e.key, group: e.group, ids: [e.proposal.id] }
      if ('acceptance' in e) return { key: e.key, group: e.group, ids: [e.acceptance.id] }
      if ('review' in e) return { key: e.key, group: e.group, ids: [`rev:${e.review.id}`, String(e.review.id)] }
      return { key: e.key, group: e.group, ids: [e.dispatchNotice.id] }
    })
    const completedIndex: DeepLinkCompletedEntry[] = completedEntries.map((e) => ({
      key: e.key,
      ids: [e.completed.id],
    }))
    const resolved = resolveInboxDeepLink(param, activeIndex, completedIndex)
    if (!resolved) return
    appliedParamRef.current = param
    if (resolved.filter === 'completed') {
      setShowSnoozed(false)
      setFilter('completed')
      setSubFilter('all')
      setMobileFilter('completed')
      if (resolved.key) {
        setSelectedKey(resolved.key)
        if (phone && param !== 'completed') {
          setMobileOpenKey(resolved.key)
          go('inbox', undefined, { replace: true })
          return
        }
      }
      if (resolved.key) {
        requestAnimationFrame(() => {
          const el = document.getElementById(`live-inbox-${resolved.key}`)
          el?.scrollIntoView({ block: 'center' })
          el?.focus({ preventScroll: true })
        })
      }
      return
    }
    const nextDesktopFilter = liveFilterForGroup(resolved.filter)
    setShowSnoozed(false)
    setFilter((f) => (f === 'all' || f === nextDesktopFilter ? f : 'all'))
    setSubFilter((sf) => (sf === 'all' || sf === resolved.filter ? sf : 'all'))
    setMobileFilter((f) => (f === 'all' || f === resolved.filter ? f : 'all'))
    if (resolved.key) {
      setSelectedKey(resolved.key)
      if (phone) {
        setMobileOpenKey(resolved.key)
        go('inbox', undefined, { replace: true })
        return
      }
      requestAnimationFrame(() => {
        const el = document.getElementById(`live-inbox-${resolved.key}`)
        el?.scrollIntoView({ block: 'center' })
        el?.focus({ preventScroll: true })
      })
    }
  }, [onActive, param, allEntries, completedEntries, phone, go])

  // Unified rapid keyboard navigation on desktop & tablet live triage
  useEffect(() => {
    if (!kbd || !onActive) return
    const navList: readonly { key: string }[] = isCompletedFilter ? filteredCompletedEntries : filteredEntries
    const on = (e: KeyboardEvent) => {
      if (shouldIgnoreInboxKeyEvent(e)) return
      const el = e.target as HTMLElement | null
      if (e.key === '?' || (e.shiftKey && e.key === '/')) {
        e.preventDefault()
        setShowKeys((v) => !v)
        return
      }
      if (e.key === 'Escape' && inProgOpen) {
        e.preventDefault()
        setInProgOpen(false)
        return
      }
      if (e.key === 'Escape' && showKeys) {
        e.preventDefault()
        setShowKeys(false)
        return
      }
      if (e.key === 'Escape' && (selectedBatchKeys.size > 0 || batchMode) && batchBusy === null) {
        e.preventDefault()
        setSelectedBatchKeys(new Set())
        setBatchMode(false)
        return
      }
      if (navList.length === 0) return
      const k = e.key.toLowerCase()
      if (k === 'j' || e.key === 'ArrowDown' || k === 'k' || e.key === 'ArrowUp') {
        e.preventDefault()
        const curKey = isCompletedFilter ? activeCompletedEntry?.key : activeEntry?.key
        const idx = curKey ? navList.findIndex((x) => x.key === curKey) : 0
        const next = (k === 'j' || e.key === 'ArrowDown')
          ? Math.min(idx + 1, navList.length - 1)
          : Math.max(idx - 1, 0)
        const nextKey = navList[next].key
        setSelectedKey(nextKey)
        document.getElementById(`live-inbox-${nextKey}`)?.scrollIntoView({ block: 'nearest' })
        return
      }
      if (isCompletedFilter || showSnoozed || !activeEntry) return
      if (k === 'x') {
        if (batchBusy !== null) return
        e.preventDefault()
        if (isBatchEligibleLive(activeEntry)) {
          setBatchMode(true)
          toggleBatchSelect(activeEntry.key)
        } else {
          toast(t('inbox.batch.ineligibleHint'))
        }
        return
      }
      if (k === 'a') {
        if (batchBusy !== null) return
        e.preventDefault()
        if (isSafeKeyboardApproveLive(activeEntry) && 'candidate' in activeEntry) {
          void approveSingleSafeCandidate(activeEntry.candidate)
        } else {
          toast(t('inbox.batch.ineligibleHint'))
        }
        return
      }
      if (k === 'e') {
        const root = desktop ? document.querySelector('.inbox-stage') : document.getElementById(`live-inbox-${activeEntry.key}`)
        const editBtn = root?.querySelector<HTMLElement>('[data-cand-edit="true"]')
        if (editBtn) {
          e.preventDefault()
          editBtn.click()
        }
        return
      }
      if (k === 'h') {
        e.preventDefault()
        snoozeLiveEntry(activeEntry, '1h')
        return
      }
      if (e.key === 'Backspace' || e.key === 'Delete') {
        e.preventDefault()
        if ('candidate' in activeEntry) {
          void dismissSingleCandidate(activeEntry.candidate)
        } else if ('review' in activeEntry || 'item' in activeEntry || 'proposal' in activeEntry) {
          setPendingRejectConfirm(activeEntry)
        }
        return
      }
      if (e.key === 'Enter') {
        if (el instanceof Element && el.closest('button, a, [role="tab"], [role="checkbox"]')) return
        const root = desktop ? document.querySelector('.inbox-stage') : document.getElementById(`live-inbox-${activeEntry.key}`)
        const target = root?.querySelector<HTMLElement>('.ext-acc-ctx-toggle, .ext-reasoning-toggle, .ext-link, .pc-toggle, [data-expand]')
        if (target) {
          e.preventDefault()
          target.click()
        }
      }
    }
    document.addEventListener('keydown', on)
    return () => document.removeEventListener('keydown', on)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kbd, desktop, onActive, showKeys, inProgOpen, showSnoozed, isCompletedFilter, filteredCompletedEntries, filteredEntries, activeCompletedEntry, activeEntry, selectedBatchKeys.size, batchMode, batchBusy, snoozeLiveEntry])

  const card = (item: InboxPending) => {
    const base = dockUi(t, answers.stateOf(item), () => { void answers.recheck(item) })
    const ui = item.kind === 'unknown' ? { ...base, busy: false } : base
    const proj = projectForSession(item.sessionId)
    const handlers: DecisionHandlers = {
      ui: () => ui,
      decide: (_node, decision, optionId, message) => void answers.submit(item, { decision, ...(optionId ? { optionId } : {}), ...(message ? { message } : {}) }),
      answer: (_node, _labels, ids) => void answers.submit(item, { answers: ids }),
      declineQuestion: () => void answers.submit(item, { decision: 'deny' }),
    }
    return (
      <DecisionPanel key={inboxItemKey(item)} item={toDecisionItem(item, t)} surface="inbox" handlers={handlers}
        eyebrow={`${t(`inbox.live.kind.${item.kind}`)} · ${t('inbox.live.asked', { when: relTime(new Date(item.askedAt).toISOString(), lang) })}`}
        sessionTitle={item.title?.trim() || t('inbox.live.untitled')}
        detailLine={[proj?.name, t('inbox.live.agent', { id: agentLabel(item) }), permissionForItem(item)].filter(Boolean).join(' · ')}
        onOpenSession={() => go('chat', item.sessionId)} />
    )
  }

  const loadingNow = (inbox.loading || ext.loading || calSync.loading) && items.length === 0 && extCount === 0 && calendarConflicts.length === 0
  const emptyNow = allEntries.length === 0 && taskCandidates.length === 0
  const loadFailed = (inbox.error !== null || ext.error !== null || calSync.error !== null) && emptyNow

  /** Map real `allEntries` to compact mobile card models (zero invented backend fields; NO body summary line on Scheme B). */
  const mobileCards = useMemo<MobileInboxCardItem[]>(() => {
    if (!phone) return []
    const siblingByParentId = new Map<string, { parentTitle: string; readyCount: number; totalCount: number }>()
    for (const node of groupSiblingAcceptanceEntries(allEntries, liveTasks.data, ext.data.acceptances)) {
      if (node.kind === 'sibling_group') {
        siblingByParentId.set(node.parentTaskId, {
          parentTitle: node.parentTitle,
          readyCount: node.readyCount,
          totalCount: node.totalCount,
        })
      }
    }
    const taskParentById = new Map<string, string>()
    for (const tk of liveTasks.data) {
      if (tk.parentTaskId) taskParentById.set(tk.id, tk.parentTaskId)
    }
    const out: MobileInboxCardItem[] = []
    for (const entry of allEntries) {
      if ('item' in entry) {
        const it = entry.item
        const proj = projectForSession(it.sessionId)
        const owner = agentLabel(it)
        const icon: MobileCardIcon = it.kind === 'approval' ? 'terminal' : it.kind === 'question' ? 'help' : 'alert'
        const q0 = it.questions?.[0]
        const microSignal = it.kind === 'approval'
          ? (it.action?.trim() || undefined)
          : it.kind === 'question'
            ? (q0?.options.length ? t('inbox.mobile.optionsCount', { n: q0.options.length }) : undefined)
            : undefined
        const focusCue = it.kind === 'approval' ? (it.action?.trim() || it.detail?.trim()) : q0?.text?.trim()
        out.push({
          key: entry.key,
          group: entry.group,
          blocking: entry.blocking,
          batchEligible: false,
          kindLabel: entry.kindLabel,
          shortTag: entry.kindLabel,
          tone: 'terra',
          icon,
          title: entry.title,
          projectId: proj?.id,
          projectName: proj?.name,
          ownerName: owner,
          sourceDisplay: formatCompactSource(proj?.name, owner),
          time: entry.time,
          sortTs: it.askedAt || 0,
          microSignal,
          microMono: it.kind === 'approval',
          focusCue,
          focusCueMono: it.kind === 'approval',
        })
      } else if ('acceptance' in entry) {
        const a = entry.acceptance
        const isBlocker = a.cardKind === 'blocker'
        const proj = a.projectId ? liveProjects.data.find((p) => p.id === a.projectId) : undefined
        const projName = a.projectName ?? proj?.name
        const owner = a.ownerName ?? 'Anywhere'
        const lastRep = a.replies && a.replies.length > 0 ? a.replies[a.replies.length - 1] : undefined
        const waitingAgent = isAcceptanceWaitingAgent(a)
        const staleNoReply = isAcceptanceStaleNoReply(a)
        const hasNewAgentReply = !waitingAgent && !staleNoReply && lastRep?.by === 'agent'
        const sortTs = a.updatedAt ?? a.createdAt ?? 0
        if (isBlocker) {
          const bk = a.blockerKind ?? 'input'
          const icon: MobileCardIcon = bk === 'decision' ? 'scale' : bk === 'input' ? 'input' : 'lock'
          const microSignal = a.sensitiveInput
            ? t('inbox.mobile.sensitiveHint')
            : (a.options && a.options.length > 0 ? t('inbox.mobile.optionsCount', { n: a.options.length }) : undefined)
          out.push({
            key: entry.key,
            group: 'decisions',
            blocking: !waitingAgent,
            batchEligible: false,
            kindLabel: t(`inbox.mobile.blockerKind.${bk}`),
            shortTag: t(`inbox.mobile.shortTag.blocker.${bk}`),
            tone: waitingAgent ? 'muted' : 'terra',
            icon,
            title: entry.title,
            projectId: a.projectId ?? proj?.id,
            projectName: projName,
            ownerName: owner,
            sourceDisplay: formatCompactSource(projName, owner),
            time: entry.time,
            sortTs,
            microSignal,
            focusCue: staleNoReply ? t('inbox.extract.acceptance.staleCue') : (a.actionNeeded?.trim() || a.context?.trim()),
            hasNewAgentReply,
            waitingAgent,
            staleNoReply,
          })
        } else {
          const partDocs = partitionAcceptanceDocs(a.docs, {
            projectDocPath: a.projectDocPath ?? proj?.docPath ?? undefined,
            projectSlug: a.projectSlug ?? proj?.slug,
            projectName: projName,
          })
          const filesCount = (a.files?.length ?? 0) + partDocs.htmlDocs.length + partDocs.deliverableMarkdownDocs.length + (a.images?.length ?? 0)
          const todosCount = a.todos?.length ?? 0
          const parentTaskId = a.parentTaskId ?? (a.taskId ? taskParentById.get(a.taskId) : undefined)
          const siblingGroup = parentTaskId ? siblingByParentId.get(parentTaskId) : undefined
          const siblingBadge = siblingGroup
            ? t('inbox.siblingGroup.header', {
                title: siblingGroup.parentTitle,
                ready: siblingGroup.readyCount,
                total: siblingGroup.totalCount,
              })
            : undefined
          const microParts = [
            filesCount > 0 ? t('inbox.mobile.filesShort', { n: filesCount }) : '',
            todosCount > 0 ? t('inbox.mobile.todosShort', { n: todosCount }) : '',
          ].filter(Boolean)
          out.push({
            key: entry.key,
            group: 'acceptances',
            blocking: staleNoReply,
            batchEligible: false,
            kindLabel: t('inbox.extract.group.acceptances'),
            shortTag: t('inbox.mobile.shortTag.acceptance'),
            tone: waitingAgent ? 'muted' : staleNoReply ? 'terra' : 'ok',
            icon: 'checkCircle',
            title: entry.title,
            projectId: a.projectId ?? proj?.id,
            projectName: projName,
            ownerName: owner,
            sourceDisplay: formatCompactSource(projName, owner),
            time: entry.time,
            sortTs,
            microSignal: microParts.join(' · ') || undefined,
            focusCue: staleNoReply ? t('inbox.extract.acceptance.staleCue') : undefined,
            filesCount: filesCount || undefined,
            todosCount: todosCount || undefined,
            hasNewAgentReply,
            waitingAgent,
            staleNoReply,
            ...(parentTaskId ? { parentTaskId } : {}),
            ...(siblingBadge ? { siblingBadge } : {}),
          })
        }
      } else if ('confirmation' in entry) {
        const c = entry.confirmation
        const ui = c.deviceId ? `${c.deviceId}:${c.agentId}` : c.agentId
        const agName = agents.data.find((a) => a.id === ui || a.id === c.agentId)?.name ?? (c.agentId || '—')
        const proj = projectForSession(c.sessionId)
        out.push({
          key: entry.key,
          group: 'decisions',
          blocking: true,
          batchEligible: false,
          kindLabel: entry.kindLabel,
          shortTag: t('inbox.mobile.shortTag.confirm'),
          tone: 'terra',
          icon: 'terminal',
          title: entry.title,
          projectId: proj?.id,
          projectName: proj?.name,
          ownerName: agName,
          sourceDisplay: formatCompactSource(proj?.name, agName),
          time: entry.time,
          sortTs: c.createdAt || 0,
          microSignal: c.dropQueue ? t('inbox.extract.confirm.dropQueue') : c.deviceName,
          focusCue: c.reason?.trim() || undefined,
        })
      } else if ('calConflict' in entry) {
        const cc = entry.calConflict
        const src = cc.connectionName || syncProviderName(cc.provider, t)
        out.push({
          key: entry.key,
          group: 'decisions',
          blocking: true,
          batchEligible: false,
          kindLabel: entry.kindLabel,
          shortTag: t('inbox.mobile.shortTag.conflict'),
          tone: 'terra',
          icon: 'calendar',
          title: entry.title,
          ownerName: src,
          sourceDisplay: src,
          time: entry.time,
          sortTs: cc.createdAt || 0,
          microSignal: cc.docPath || undefined,
          focusCue: src,
        })
      } else if ('review' in entry) {
        out.push({
          key: entry.key,
          group: 'acceptances',
          blocking: false,
          batchEligible: false,
          kindLabel: entry.kindLabel,
          shortTag: t('inbox.mobile.shortTag.acceptance'),
          tone: 'ok',
          icon: 'checkCircle',
          title: entry.title,
          sourceDisplay: '',
          sortTs: 0,
        })
      } else if ('proposal' in entry) {
        const p = entry.proposal
        const proj = p.target.projectId ? liveProjects.data.find((x) => x.id === p.target.projectId) : undefined
        const bot = proj?.botAgentId ? agents.data.find((a) => a.projectId === proj.id || a.id === proj.botAgentId) : undefined
        const owner = bot?.name ?? (proj ? `${proj.name}` : undefined)
        const se0 = p.sideEffects[0]
        const seText = se0
          ? `${t(`inbox.extract.proposal.sideEffect.${se0.kind}`)}${se0.detail ? ` · ${se0.detail}` : ''}`
          : t('inbox.extract.proposal.riskValue', { level: t(`inbox.extract.proposal.risk.${p.risk}`) })
        out.push({
          key: entry.key,
          group: 'proposals',
          blocking: p.risk === 'high',
          batchEligible: false,
          kindLabel: t('inbox.extract.group.proposals'),
          shortTag: t('inbox.mobile.shortTag.proposal'),
          tone: 'agent',
          icon: 'zap',
          title: entry.title,
          projectId: proj?.id,
          projectName: proj?.name,
          ownerName: owner,
          sourceDisplay: formatCompactSource(proj?.name, owner),
          time: entry.time,
          sortTs: p.updatedAt || p.createdAt || 0,
          microSignal: seText,
          focusCue: p.goal?.trim() || seText,
          highRisk: p.risk === 'high',
        })
      } else if ('dispatchNotice' in entry) {
        out.push({
          key: entry.key,
          group: 'proposals',
          blocking: false,
          batchEligible: false,
          kindLabel: t('inbox.extract.group.proposals'),
          shortTag: t('inbox.mobile.shortTag.proposal'),
          tone: 'muted',
          icon: 'alert',
          title: entry.title,
          sourceDisplay: entry.dispatchNotice.code,
          microSignal: entry.dispatchNotice.code,
          sortTs: 0,
        })
      } else if ('candidate' in entry) {
        const c = entry.candidate
        const doc = docPatchPayloadOf(c.payload)
        const todo = todoPayloadOf(c.payload)
        const target = doc?.target ?? todo?.target
        const normTarget = target?.path ? normalizeProjectDocPath(target.path) : ''
        const tag = todo?.line.project?.trim()
        const proj = liveProjects.data.find((p) => {
          if (p.status === 'archived') return false
          if (normTarget && p.docPath) {
            const np = normalizeProjectDocPath(p.docPath)
            const nd = np ? projectDirOf(np) : ''
            if (np && (normTarget === np || normTarget === nd || (nd && normTarget.startsWith(nd + '/')))) return true
          }
          if (tag && (p.slug === tag || p.id === tag || p.name.toLowerCase() === tag.toLowerCase())) return true
          return false
        })
        const srcOwner = t('inbox.extract.candidate.source', { source: shortId(c.sourceId) })
        const icon: MobileCardIcon = c.kind === 'todo' ? 'checkSq' : c.kind === 'doc_patch' ? 'fileText' : 'alert'
        const tone: MobileCardTone = c.status === 'needs_review' ? 'terra' : 'muted'
        const todoMeta = todo
          ? [
              todo.line.due ? t('inbox.extract.candidate.due', { date: todo.line.due }) : '',
              todo.line.prio ? t('inbox.extract.candidate.prio', { level: t(`inbox.extract.prio.${todo.line.prio}`) }) : '',
            ].filter(Boolean).join(' · ') || todo.target.path
          : undefined
        const docMeta = doc
          ? (doc.target.section ? `${doc.target.path} · ${doc.target.section}` : doc.target.path)
          : undefined
        const microSignal = c.kind === 'task'
          ? (c.decisionReason || t('inbox.extract.candidate.needsReview'))
          : (todoMeta ?? docMeta)
        out.push({
          key: entry.key,
          group: 'candidates',
          blocking: entry.blocking,
          batchEligible: isBatchEligibleCandidate(c),
          kindLabel: entry.kindLabel,
          shortTag: t(`inbox.mobile.shortTag.${c.kind}`),
          tone,
          icon,
          title: entry.title,
          projectId: proj?.id,
          projectName: proj?.name,
          ownerName: srcOwner,
          sourceDisplay: formatCompactSource(proj?.name, srcOwner),
          time: entry.time,
          sortTs: c.createdAt || 0,
          microSignal,
          dueText: todo?.line.due,
          focusCue: c.decisionReason || undefined,
        })
      }
    }
    return out
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phone, allEntries, agents.data, liveSessions.data, liveProjects.data, t])

  const mobileCompletedCards = useMemo<MobileInboxCardItem[]>(() => {
    if (!phone) return []
    return completedEntries.map((entry) => {
      const item = entry.completed
      if (item.kind === 'acceptance') {
        const a = item.acceptance
        const isBlocker = a.cardKind === 'blocker'
        const proj = a.projectId ? liveProjects.data.find((p) => p.id === a.projectId) : undefined
        const projName = a.projectName ?? proj?.name
        const owner = a.ownerName ?? 'Anywhere'
        const htmlDocsCount = (a.docs ?? []).filter((d) => isHtmlDocPath(d.path)).length
        const filesCount = (a.files?.length ?? 0) + htmlDocsCount + (a.images?.length ?? 0)
        const bk = a.blockerKind ?? 'input'
        const icon: MobileCardIcon = isBlocker
          ? (bk === 'decision' ? 'scale' : bk === 'input' ? 'input' : 'lock')
          : 'checkCircle'
        return {
          key: entry.key,
          group: 'completed',
          completed: true,
          blocking: false,
          batchEligible: false,
          kindLabel: entry.kindLabel,
          shortTag: isBlocker ? t(`inbox.mobile.shortTag.blocker.${bk}`) : t('inbox.mobile.shortTag.acceptance'),
          tone: entry.outcomeTone === 'ok' ? 'ok' : entry.outcomeTone === 'rej' ? 'terra' : 'muted',
          icon,
          title: entry.title,
          projectId: a.projectId ?? proj?.id,
          projectName: projName,
          ownerName: owner,
          sourceDisplay: formatCompactSource(projName, owner),
          time: entry.time,
          sortTs: item.decidedAt,
          filesCount: filesCount || undefined,
          microSignal: filesCount > 0 ? t('inbox.mobile.filesShort', { n: filesCount }) : undefined,
          outcomeLabel: entry.outcomeLabel,
          outcomeTone: entry.outcomeTone,
        }
      }
      if (item.kind === 'proposal') {
        const p = item.proposal
        const proj = p.target.projectId ? liveProjects.data.find((x) => x.id === p.target.projectId) : undefined
        return {
          key: entry.key,
          group: 'completed',
          completed: true,
          blocking: false,
          batchEligible: false,
          kindLabel: entry.kindLabel,
          shortTag: t('inbox.mobile.shortTag.proposal'),
          tone: entry.outcomeTone === 'ok' ? 'agent' : entry.outcomeTone === 'rej' ? 'terra' : 'muted',
          icon: 'zap',
          title: entry.title,
          projectId: proj?.id,
          projectName: proj?.name,
          sourceDisplay: proj?.name ?? '',
          time: entry.time,
          sortTs: item.decidedAt,
          outcomeLabel: entry.outcomeLabel,
          outcomeTone: entry.outcomeTone,
        }
      }
      const c = item.confirmation
      const ui = c.deviceId ? `${c.deviceId}:${c.agentId}` : c.agentId
      const agName = agents.data.find((a) => a.id === ui || a.id === c.agentId)?.name ?? (c.agentId || '—')
      const proj = projectForSession(c.sessionId)
      return {
        key: entry.key,
        group: 'completed',
        completed: true,
        blocking: false,
        batchEligible: false,
        kindLabel: entry.kindLabel,
        shortTag: t('inbox.mobile.shortTag.confirm'),
        tone: entry.outcomeTone === 'ok' ? 'ok' : entry.outcomeTone === 'rej' ? 'terra' : 'muted',
        icon: 'terminal',
        title: entry.title,
        projectId: proj?.id,
        projectName: proj?.name,
        ownerName: agName,
        sourceDisplay: formatCompactSource(proj?.name, agName),
        time: entry.time,
        sortTs: item.decidedAt,
        outcomeLabel: entry.outcomeLabel,
        outcomeTone: entry.outcomeTone,
      }
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phone, completedEntries, agents.data, liveSessions.data, liveProjects.data, t])

  const renderCompletedEntryDetail = (entry: CompletedEntry) => (
    <CompletedInboxDetail
      key={entry.key}
      item={entry.completed}
      onChanged={refreshExtAndCompleted}
      onOpenProject={(pid) => go('chat', `project:${pid}`)}
      onOpenSession={(sid) => go('chat', sid)}
      onOpenDoc={(path) => openDocQuickPreview({ path })}
      onPreviewDoc={handlePreviewAcceptanceDoc}
      onOpenFile={handleOpenAcceptanceFile}
      onOpenLink={hasBrowserSidebar ? inspector.openUrl : undefined}
      onPreviewImage={handlePreviewAcceptanceImage}
      activeFileKey={desktop ? (inspector.visible ? inspector.activePath : null) : (modalActiveFile ? openFileKey(modalActiveFile) : null)}
    />
  )

  const renderLiveEntryDetail = (entry: LiveEntry) => {
    if ('item' in entry) return card(entry.item)
    if ('confirmation' in entry) {
      return <SessionConfirmCard key={entry.confirmation.id} confirmation={entry.confirmation} onChanged={refreshExtAndSessions} onOpenSession={(sid) => go('chat', sid)} emphasized />
    }
    if ('calConflict' in entry) {
      return <CalendarConflictCard key={entry.calConflict.id} conflict={entry.calConflict} onResolved={calSync.refresh} emphasized />
    }
    if ('review' in entry) {
      return (
        <Card>
          <div className="stack gap-3">
            <div className="ext-meta"><span className="ext-kind">{t('inbox.review.section')}</span></div>
            <h3 className="ext-title">{entry.review.title}</h3>
            <AcceptanceMarkdown
              text={entry.review.body}
              muted
              onOpenDoc={(path) => openDocQuickPreview({ path })}
              onPreviewDoc={handlePreviewAcceptanceDoc}
              onOpenLink={hasBrowserSidebar ? inspector.openUrl : undefined}
            />
            <div className="row gap-2">
              <Button variant="primary" size="sm" onClick={() => void decideReview(entry.review, 'accept')}>{t('inbox.review.accept')}</Button>
              <Button variant="ghost" size="sm" onClick={() => void decideReview(entry.review, 'reject')}>{t('inbox.review.reject')}</Button>
            </div>
          </div>
        </Card>
      )
    }
    if ('candidate' in entry) {
      return entry.candidate.kind === 'task'
        ? <FailedTaskCandidateCard key={entry.candidate.id} candidate={entry.candidate} onChanged={ext.refresh} emphasized />
        : (
          <CandidateCard
            key={entry.candidate.id}
            candidate={entry.candidate}
            onChanged={ext.refresh}
            onOpenDoc={(path) => openDocQuickPreview({ path })}
            onSnooze={() => snoozeLiveEntry(entry, '1h')}
            emphasized
            selection={isBatchEligibleLive(entry) ? {
              eligible: true,
              checked: selectedBatchKeys.has(entry.key),
              onToggle: () => toggleBatchSelect(entry.key),
            } : undefined}
          />
        )
    }
    if ('proposal' in entry) {
      return <TaskProposalCard key={entry.proposal.id} proposal={entry.proposal} onChanged={refreshExtAndCompleted} onDispatchFailed={noteDispatchFailure} emphasized />
    }
    if ('dispatchNotice' in entry) {
      return (
        <Card as="article" className="ext-card" aria-label={entry.dispatchNotice.title}>
          <div className="ext-meta"><span className="ext-kind">{t('inbox.extract.group.proposals')}</span></div>
          <h3 className="ext-title">{entry.dispatchNotice.title}</h3>
          <p className="ext-warn" role="status">{t('inbox.extract.proposal.dispatchFailed', { code: entry.dispatchNotice.code })}</p>
          <div className="ext-actions">
            <Button size="sm" variant="ghost" onClick={() => ackNotice(entry.dispatchNotice.id)}>{t('inbox.extract.proposal.dispatchAck')}</Button>
          </div>
        </Card>
      )
    }
    return (
      <AcceptanceCard
        key={entry.acceptance.id}
        acceptance={entry.acceptance}
        onChanged={refreshExtAndCompleted}
        onOpenProject={(pid) => go('chat', `project:${pid}`)}
        onOpenSession={(sid) => go('chat', sid)}
        onOpenDoc={(path) => openDocQuickPreview({ path })}
        onPreviewDoc={handlePreviewAcceptanceDoc}
        onOpenFile={handleOpenAcceptanceFile}
        onOpenLink={hasBrowserSidebar ? inspector.openUrl : undefined}
        onPreviewImage={handlePreviewAcceptanceImage}
        activeFileKey={desktop ? (inspector.visible ? inspector.activePath : null) : (modalActiveFile ? openFileKey(modalActiveFile) : null)}
        emphasized
        stickyDock
        mobileNewestFirst={phone}
      />
    )
  }

  const handleMobileOpenKeyChange = useCallback((nextKey: string | null) => {
    setMobileOpenKey(nextKey)
    if (nextKey === null && param) go('inbox', undefined, { replace: true })
  }, [param, go])

  // Delayed-commit 5s undoable candidate dismissal: hides optimistically and commits to Core after 5s unless undone
  const dismissSingleCandidate = async (candidate: Candidate): Promise<void> => {
    if (approvingCandidateIdsRef.current.has(candidate.id) || pendingDismissTimersRef.current.has(candidate.id)) return
    setPendingDismissCandIds((prev) => { const n = new Set(prev); n.add(candidate.id); return n })
    const timerId = window.setTimeout(() => {
      pendingDismissTimersRef.current.delete(candidate.id)
      approvingCandidateIdsRef.current.add(candidate.id)
      void decideCandidate(candidate.id, { action: 'reject' })
        .then(() => ext.refresh())
        .catch((e) => {
          toast(t('inbox.extract.candidate.error', { error: errText(t, errorCodeOf(e)) }), { tone: 'danger' })
        })
        .finally(() => {
          approvingCandidateIdsRef.current.delete(candidate.id)
          setPendingDismissCandIds((prev) => { const n = new Set(prev); n.delete(candidate.id); return n })
        })
    }, 5_000)
    pendingDismissTimersRef.current.set(candidate.id, timerId)
    toast(t('inbox.extract.candidate.rejected'), {
      undo: () => {
        const pending = pendingDismissTimersRef.current.get(candidate.id)
        if (pending !== undefined) {
          window.clearTimeout(pending)
          pendingDismissTimersRef.current.delete(candidate.id)
          setPendingDismissCandIds((prev) => { const n = new Set(prev); n.delete(candidate.id); return n })
          toast(t('toast.undone'))
        }
      },
    })
  }

  const confirmBlockingReject = async (): Promise<void> => {
    const entry = pendingRejectConfirm
    setPendingRejectConfirm(null)
    if (!entry) return
    if ('review' in entry) {
      await decideReview(entry.review, 'reject')
    } else if ('item' in entry) {
      await answers.submit(entry.item, { decision: 'deny' })
    } else if ('proposal' in entry) {
      await decideProposal(entry.proposal.id, { action: 'reject' })
      await refreshExtAndCompleted()
    }
  }

  const buildLiveEntryMenu = (entry: LiveEntry, openDetail: () => void): ContextMenuEntry[] => {
    const items: ContextMenuEntry[] = [
      {
        id: 'view-detail',
        label: t('inbox.ctx.viewDetail'),
        icon: <FileText size={14} aria-hidden />,
        onSelect: openDetail,
      },
    ]
    const sessionId = 'item' in entry
      ? entry.item.sessionId
      : 'confirmation' in entry
        ? entry.confirmation.sessionId
        : 'acceptance' in entry
          ? entry.acceptance.sessionId
          : 'proposal' in entry
            ? entry.proposal.target.sessionId
            : undefined
    if (sessionId) {
      items.push({
        id: 'open-session',
        label: t('inbox.ctx.openSession'),
        icon: <MessageCircle size={14} aria-hidden />,
        onSelect: () => go('chat', sessionId),
      })
    }
    if ('candidate' in entry) {
      const dp = docPatchPayloadOf(entry.candidate.payload)
      const tp = todoPayloadOf(entry.candidate.payload)
      const docPath = dp?.target?.path ?? tp?.target?.path
      if (docPath) {
        items.push({
          id: 'open-doc',
          label: t('inbox.ctx.openDoc'),
          icon: <ExternalLink size={14} aria-hidden />,
          onSelect: () => go('docs', docPath),
        })
      }
      if (isBatchEligibleLive(entry)) {
        items.push(
          { kind: 'separator' },
          {
            id: 'approve-safe',
            label: t('inbox.extract.candidate.approve'),
            icon: <Check size={14} aria-hidden />,
            onSelect: () => void approveSingleSafeCandidate(entry.candidate),
          },
        )
      }
      items.push(
        { kind: 'separator' },
        {
          id: 'dismiss',
          label: t('inbox.ctx.dismiss'),
          icon: <Trash2 size={14} aria-hidden />,
          danger: true,
          onSelect: () => void dismissSingleCandidate(entry.candidate),
        },
      )
    } else if ('review' in entry) {
      items.push(
        { kind: 'separator' },
        {
          id: 'accept-review',
          label: t('inbox.review.accept'),
          icon: <Check size={14} aria-hidden />,
          onSelect: () => void decideReview(entry.review, 'accept'),
        },
        {
          id: 'reject-review',
          label: t('inbox.review.reject'),
          icon: <Trash2 size={14} aria-hidden />,
          danger: true,
          onSelect: () => setPendingRejectConfirm(entry),
        },
      )
    } else if ('calConflict' in entry) {
      items.push({
        id: 'open-cal-sync',
        label: t('inbox.ctx.openCalendarSync'),
        icon: <CalendarClock size={14} aria-hidden />,
        onSelect: () => go('calendar', 'sync'),
      })
    } else if ('dispatchNotice' in entry) {
      items.push(
        { kind: 'separator' },
        {
          id: 'ack-notice',
          label: t('inbox.extract.proposal.dispatchAck'),
          icon: <Check size={14} aria-hidden />,
          onSelect: () => ackNotice(entry.dispatchNotice.id),
        },
      )
    } else if ('acceptance' in entry) {
      const firstDoc = entry.acceptance.docs?.[0]?.path
      if (firstDoc) {
        items.push({
          id: 'open-doc',
          label: t('inbox.ctx.openDoc'),
          icon: <ExternalLink size={14} aria-hidden />,
          onSelect: () => go('docs', firstDoc),
        })
      }
    }
    items.push(
      { kind: 'separator' },
      {
        id: 'snooze-1h',
        label: `${t('inbox.snooze.btn')} · ${t('inbox.snooze.1h')}`,
        icon: <Clock size={14} aria-hidden />,
        onSelect: () => snoozeLiveEntry(entry, '1h'),
      },
      {
        id: 'snooze-tonight',
        label: `${t('inbox.snooze.btn')} · ${t('inbox.snooze.tonight')}`,
        icon: <Clock size={14} aria-hidden />,
        onSelect: () => snoozeLiveEntry(entry, 'tonight'),
      },
      {
        id: 'snooze-tomorrow',
        label: `${t('inbox.snooze.btn')} · ${t('inbox.snooze.tomorrow')}`,
        icon: <Clock size={14} aria-hidden />,
        onSelect: () => snoozeLiveEntry(entry, 'tomorrow'),
      },
    )
    items.push(
      { kind: 'separator' },
      {
        id: 'copy-title',
        label: t('inbox.ctx.copyTitle'),
        icon: <Copy size={14} aria-hidden />,
        onSelect: () => {
          void copyText(entry.title).then((ok) => toast(ok ? t('inbox.ctx.copied') : entry.title))
        },
      },
    )
    return items
  }

  const buildCompletedEntryMenu = (entry: CompletedEntry, openDetail: () => void): ContextMenuEntry[] => {
    const items: ContextMenuEntry[] = [
      {
        id: 'view-detail',
        label: t('inbox.ctx.viewDetail'),
        icon: <FileText size={14} aria-hidden />,
        onSelect: openDetail,
      },
    ]
    const c = entry.completed
    const sid = c.kind === 'acceptance'
      ? c.acceptance.sessionId
      : c.kind === 'confirmation'
        ? c.confirmation.sessionId
        : c.proposal.target.sessionId
    if (sid) {
      items.push({
        id: 'open-session',
        label: t('inbox.ctx.openSession'),
        icon: <MessageCircle size={14} aria-hidden />,
        onSelect: () => go('chat', sid),
      })
    }
    const docPath = c.kind === 'acceptance'
      ? c.acceptance.docs?.[0]?.path
      : undefined
    if (docPath) {
      items.push({
        id: 'open-doc',
        label: t('inbox.ctx.openDoc'),
        icon: <ExternalLink size={14} aria-hidden />,
        onSelect: () => go('docs', docPath),
      })
    }
    items.push(
      { kind: 'separator' },
      {
        id: 'copy-title',
        label: t('inbox.ctx.copyTitle'),
        icon: <Copy size={14} aria-hidden />,
        onSelect: () => {
          void copyText(entry.title).then((ok) => toast(ok ? t('inbox.ctx.copied') : entry.title))
        },
      },
    )
    return items
  }

  const liveCtxMenuEl = (
    <>
      <ContextMenu
        open={Boolean(liveCtxMenu)}
        anchor={liveCtxMenu?.anchor ?? null}
        mode={liveCtxMenu?.mode ?? 'auto'}
        title={liveCtxMenu?.title}
        subtitle={liveCtxMenu?.subtitle}
        testId="ctx-menu-inbox"
        ariaLabel={liveCtxMenu?.title}
        items={liveCtxMenu?.items ?? []}
        onClose={() => setLiveCtxMenu(null)}
      />
      <ConfirmDialog
        open={Boolean(pendingRejectConfirm)}
        danger
        title={t('inbox.dismissConfirm.title', { title: pendingRejectConfirm?.title ?? '' })}
        body={t('inbox.dismissConfirm.body')}
        confirmLabel={t('inbox.dismissConfirm.ok')}
        onConfirm={() => void confirmBlockingReject()}
        onClose={() => setPendingRejectConfirm(null)}
      />
    </>
  )

  const handleMobileQuickApprove = useCallback(async (key: string) => {
    const entry = allEntries.find((e) => e.key === key)
    if (entry && 'candidate' in entry && isBatchEligibleLive(entry)) {
      await approveSingleSafeCandidate(entry.candidate)
    }
  }, [allEntries])

  /* Desktop 2-column Rapid Triage Split-Pane */
  if (desktop && !loadingNow && (!emptyNow || completedEntries.length > 0 || isCompletedFilter || showSnoozed || Object.keys(snoozedMap).length > 0 || inProgressSummary.items.length > 0)) {
    const visibleActiveEntries = visibleAllEntries.filter((e) => !('acceptance' in e && e.waitingAgent))
    const activeFilteredEntries = filteredEntries.filter((e) => !('acceptance' in e && e.waitingAgent))
    const waitingFilteredEntries = filteredEntries.filter((e) => 'acceptance' in e && e.waitingAgent)
    const activeDisplayNodes = groupSiblingAcceptanceEntries(activeFilteredEntries, liveTasks.data, ext.data.acceptances)
    const activeAllCount = visibleActiveEntries.length
    const typeCounts: Record<DesktopInboxTypeGroup, number> = {
      decisions: visibleActiveEntries.filter((e) => e.group === 'decisions').length,
      acceptances: visibleActiveEntries.filter((e) => e.group === 'acceptances').length,
      proposals: visibleActiveEntries.filter((e) => e.group === 'proposals').length,
      candidates: visibleActiveEntries.filter((e) => e.group === 'candidates').length,
    }
    const typeChips = computeDesktopTypeChips(typeCounts, subFilter)
    const snoozedSorted = Object.values(snoozedMap).sort((a, b) => a.wakeAt - b.wakeAt)
    const snoozedTotalCount = snoozedSorted.length + deferredProposals.length
    const searchLower = searchQuery.trim().toLowerCase()
    const filteredSnoozed = searchLower
      ? snoozedSorted.filter((sn) => `${sn.title} ${sn.kindLabel ?? ''}`.toLowerCase().includes(searchLower))
      : snoozedSorted
    const filteredDeferred = searchLower
      ? deferredProposals.filter((p) => p.title.toLowerCase().includes(searchLower))
      : deferredProposals
    const desktopView: 'active' | 'snoozed' | 'completed' = showSnoozed ? 'snoozed' : isCompletedFilter ? 'completed' : 'active'
    const viewOptions: { id: 'active' | 'snoozed' | 'completed'; label: string; sub: string; count: number }[] = [
      { id: 'active', label: t('inbox.live.title'), sub: t('inbox.view.activeSub'), count: activeAllCount },
      { id: 'snoozed', label: t('inbox.snooze.tab'), sub: t('inbox.view.snoozedSub'), count: snoozedTotalCount },
      { id: 'completed', label: t('inbox.live.filter.completed'), sub: t('inbox.view.completedSub'), count: completedEntries.length },
    ]
    const currentViewOption = viewOptions.find((o) => o.id === desktopView) ?? viewOptions[0]
    const batchActive = !isCompletedFilter && !showSnoozed && (batchMode || selectedBatchKeys.size > 0)
    const renderDesktopQueueRow = (entry: LiveEntry) => {
      const selected = activeEntry?.key === entry.key
      const eligible = isBatchEligibleLive(entry)
      const checked = eligible && selectedBatchKeys.has(entry.key)
      const isWaiting = 'acceptance' in entry && entry.waitingAgent === true
      const isStale = 'acceptance' in entry && entry.staleNoReply === true
      const isBlocking = entry.blocking && !isWaiting
      const shortKind = shortKindLabelOf(entry, t)
      const showSource = Boolean(entry.subtitle && entry.subtitle !== entry.kindLabel && entry.subtitle !== shortKind)
      return (
        <div
          key={entry.key}
          className={cx('inbox-qrow-wrap', selected && 'is-sel', checked && 'is-checked', isBlocking && 'is-blocking', isWaiting && 'is-waiting')}
          data-turn-state={isWaiting ? 'waiting_agent' : isStale ? 'stale_no_reply' : 'needs_user'}
          onContextMenu={(e) => {
            e.preventDefault()
            e.stopPropagation()
            setLiveCtxMenu({
              title: entry.title,
              subtitle: entry.subtitle || entry.kindLabel,
              anchor: { kind: 'point', x: e.clientX, y: e.clientY },
              mode: 'auto',
              items: buildLiveEntryMenu(entry, () => setSelectedKey(entry.key)),
            })
          }}
        >
          {batchActive && (
            <span className="inbox-qrow-check" onClick={(e) => e.stopPropagation()}>
              {eligible ? (
                <Check_
                  checked={checked}
                  onChange={() => toggleBatchSelect(entry.key)}
                  label={t('inbox.batch.selectItem', { title: entry.title })}
                />
              ) : (
                <span className="inbox-qrow-check-na" aria-hidden>·</span>
              )}
            </span>
          )}
          <button id={`live-inbox-${entry.key}`} type="button" role="option" aria-selected={selected}
            className={cx('inbox-qrow', selected && 'is-sel', isBlocking && 'is-blocking', isWaiting && 'is-waiting')}
            onClick={() => setSelectedKey(entry.key)}>
            <div className="inbox-qrow-eyebrow">
              <span className="inbox-qrow-eyebrow-l">
                <span className={cx('inbox-qrow-dot-s', `is-${entry.tone}`)} aria-hidden />
                <span className={cx('inbox-qrow-type', isBlocking && 'is-blocking')}>{shortKind}</span>
                {showSource && (
                  <>
                    <span className="inbox-qrow-sep" aria-hidden>·</span>
                    <span className="inbox-qrow-source">{entry.subtitle}</span>
                  </>
                )}
                {isWaiting && <span className="inbox-qrow-wait-pill">{t('inbox.extract.acceptance.waitingAgentTag')}</span>}
                {isStale && <span className="inbox-qrow-stale-pill">{t('inbox.extract.acceptance.staleBadge')}</span>}
              </span>
              {entry.time && <span className="inbox-qrow-time">{entry.time}</span>}
            </div>
            <div className="inbox-qrow-title clamp-2">{entry.title}</div>
          </button>
          <button
            type="button"
            className="inbox-qrow-more"
            aria-label={`${entry.title} · ${t('common.more')}`}
            title={t('common.more')}
            onClick={(e) => {
              e.stopPropagation()
              const r = e.currentTarget.getBoundingClientRect()
              setLiveCtxMenu({
                title: entry.title,
                subtitle: entry.subtitle || entry.kindLabel,
                anchor: { kind: 'rect', rect: { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height } },
                mode: 'auto',
                items: buildLiveEntryMenu(entry, () => setSelectedKey(entry.key)),
              })
            }}
          >
            <MoreHorizontal size={14} aria-hidden />
          </button>
        </div>
      )
    }
    const renderDesktopCompletedRow = (entry: CompletedEntry) => {
      const selected = activeCompletedEntry?.key === entry.key
      return (
        <div
          key={entry.key}
          className={cx('inbox-qrow-wrap', selected && 'is-sel')}
          onContextMenu={(e) => {
            e.preventDefault()
            e.stopPropagation()
            setLiveCtxMenu({
              title: entry.title,
              subtitle: entry.subtitle || entry.kindLabel,
              anchor: { kind: 'point', x: e.clientX, y: e.clientY },
              mode: 'auto',
              items: buildCompletedEntryMenu(entry, () => setSelectedKey(entry.key)),
            })
          }}
        >
          <button
            id={`live-inbox-${entry.key}`}
            type="button"
            role="option"
            aria-selected={selected}
            className={cx('inbox-qrow', selected && 'is-sel')}
            onClick={() => setSelectedKey(entry.key)}
          >
            <div className="inbox-qrow-eyebrow">
              <span className="inbox-qrow-eyebrow-l">
                <span className={cx('inbox-qrow-outcome', entry.outcomeTone === 'ok' ? 'is-ok' : entry.outcomeTone === 'rej' ? 'is-rej' : 'is-muted')}>
                  {entry.outcomeLabel}
                </span>
                {(entry.subtitle || entry.kindLabel) && (
                  <span className="inbox-qrow-source">{entry.subtitle || entry.kindLabel}</span>
                )}
              </span>
              {entry.time && <span className="inbox-qrow-time">{entry.time}</span>}
            </div>
            <div className="inbox-qrow-title clamp-2">{entry.title}</div>
          </button>
          <button
            type="button"
            className="inbox-qrow-more"
            aria-label={`${entry.title} · ${t('common.more')}`}
            title={t('common.more')}
            onClick={(e) => {
              e.stopPropagation()
              const r = e.currentTarget.getBoundingClientRect()
              setLiveCtxMenu({
                title: entry.title,
                subtitle: entry.subtitle || entry.kindLabel,
                anchor: { kind: 'rect', rect: { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height } },
                mode: 'auto',
                items: buildCompletedEntryMenu(entry, () => setSelectedKey(entry.key)),
              })
            }}
          >
            <MoreHorizontal size={14} aria-hidden />
          </button>
        </div>
      )
    }
    return (
      <div ref={setInboxSplitEl} className="page-full inbox-split">
        <aside className="inbox-rail" aria-label={t('inbox.live.title')}>
          <div className="inbox-rail-head">
            <div className="inbox-rail-top">
              <div className="inbox-view-switcher" ref={viewMenuRef}>
                <button
                  type="button"
                  className={cx('inbox-view-trigger', viewMenuOpen && 'is-open')}
                  aria-haspopup="menu"
                  aria-expanded={viewMenuOpen}
                  aria-label={t('inbox.view.switcher')}
                  data-testid="inbox-view-trigger"
                  onClick={() => { setViewMenuOpen((v) => !v); setInProgOpen(false) }}
                >
                  <h2 className="inbox-rail-title">{currentViewOption.label}</h2>
                  <span
                    className="inbox-count"
                    data-testid={desktopView === 'active' ? 'desktop-inbox-active-count' : undefined}
                  >
                    {currentViewOption.count}
                  </span>
                  <ChevronDown size={13} className={cx('inbox-view-chev', viewMenuOpen && 'is-open')} aria-hidden />
                </button>
                {viewMenuOpen && (
                  <div className="inbox-view-menu" role="menu" aria-label={t('inbox.view.switcher')} data-testid="inbox-view-menu">
                    {viewOptions.map((opt) => {
                      const active = desktopView === opt.id
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          role="menuitemradio"
                          aria-checked={active}
                          data-testid={`inbox-view-opt-${opt.id}`}
                          className={cx('inbox-view-opt', active && 'is-active')}
                          onClick={() => {
                            setViewMenuOpen(false)
                            setInProgOpen(false)
                            if (opt.id === 'active') {
                              setShowSnoozed(false)
                              setFilter('all')
                              setSubFilter('all')
                            } else if (opt.id === 'snoozed') {
                              setShowSnoozed(true)
                              setBatchMode(false)
                              setSelectedBatchKeys(new Set())
                            } else {
                              setShowSnoozed(false)
                              setFilter('completed')
                              setSubFilter('all')
                              setBatchMode(false)
                              setSelectedBatchKeys(new Set())
                            }
                          }}
                        >
                          <span className="inbox-view-opt-body">
                            <span className="inbox-view-opt-label">{opt.label}</span>
                            <span className="inbox-view-opt-sub">{opt.sub}</span>
                          </span>
                          <span className="inbox-view-opt-n">{opt.count}</span>
                        </button>
                      )
                    })}
                  </div>
                )}
              </div>
              <div className="inbox-rail-head-acts">
                {desktopView === 'active' && (
                  <InboxInProgressPill
                    summary={inProgressSummary}
                    expanded={inProgOpen}
                    onToggle={() => { setInProgOpen((v) => !v); setViewMenuOpen(false) }}
                  />
                )}
                <IconButton icon={RefreshCw} label={t('inbox.live.refresh')} onClick={() => void refreshAll()} disabled={inbox.loading || ext.loading || calSync.loading || completed.loading} />
              </div>
            </div>

            {desktopView === 'active' && inProgOpen && (
              <InboxInProgressPanel
                summary={inProgressSummary}
                onOpenSession={(sid) => go('chat', sid)}
                onSelectAcceptance={(accId) => {
                  setFilter('all')
                  setShowSnoozed(false)
                  setSubFilter('all')
                  setSelectedKey(`acc:${accId}`)
                  setInProgOpen(false)
                }}
                onOpenToday={() => go('today')}
                onClose={() => setInProgOpen(false)}
              />
            )}

            <div className="inbox-search-wrap">
              <Search size={12.5} aria-hidden />
              <input
                type="search"
                className="inbox-search-in"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder={t('inbox.search.ph')}
                aria-label={t('inbox.search.ph')}
                data-testid="inbox-search"
              />
              {searchQuery && (
                <button type="button" className="inbox-search-clr" onClick={() => setSearchQuery('')} aria-label={t('inbox.search.clear')}>
                  <X size={11} aria-hidden />
                </button>
              )}
            </div>

            {desktopView === 'active' && typeChips.visible && (
              <div className="inbox-type-chips" role="group" aria-label={t('inbox.filter.label')} data-testid="inbox-type-chips">
                <button
                  type="button"
                  data-testid="inbox-chip-all"
                  className={cx('inbox-chip', subFilter === 'all' && filter === 'all' && 'is-active')}
                  aria-pressed={subFilter === 'all' && filter === 'all'}
                  onClick={() => { setFilter('all'); setSubFilter('all') }}
                >
                  <span>{t('inbox.live.filter.all')}</span>
                  <span className="inbox-chip-n">{activeAllCount}</span>
                </button>
                {typeChips.chips.map((chip) => {
                  const active = subFilter === chip.id
                  return (
                    <button
                      key={chip.id}
                      type="button"
                      data-testid={`inbox-chip-${chip.id}`}
                      className={cx('inbox-chip', active && 'is-active')}
                      aria-pressed={active}
                      onClick={() => { setFilter('all'); setSubFilter(chip.id) }}
                    >
                      <span>{t(`inbox.live.filter.${chip.id}`)}</span>
                      <span className="inbox-chip-n">{chip.count}</span>
                    </button>
                  )
                })}
              </div>
            )}

            {batchActive && eligibleLiveKeys.length > 0 && (
              <div className="inbox-batch-head">
                <span className="inbox-batch-head-count">{t('inbox.batch.selectedCount', { n: selectedBatchKeys.size })}</span>
                <button type="button" className="inbox-batch-select-all" onClick={selectAllLowRisk}>
                  {t('inbox.batch.selectLowRisk', { n: eligibleLiveKeys.length })}
                </button>
              </div>
            )}
            {inbox.error && (
              <p className="inbox-error" role="alert">
                {t('inbox.live.loadError', { error: errText(t, inbox.error.code) })}{' '}
                <button type="button" className="cx-queue-btn" onClick={() => void inbox.refresh()}>{t('inbox.live.retry')}</button>
              </p>
            )}
            {ext.error && (
              <p className="inbox-error" role="alert">
                {t('inbox.extract.loadError', { error: errText(t, ext.error.code) })}{' '}
                <button type="button" className="cx-queue-btn" onClick={() => void ext.refresh()}>{t('inbox.extract.retry')}</button>
              </p>
            )}
            {calSync.error && (
              <p className="inbox-error" role="alert">
                {t('inbox.live.loadError', { error: errText(t, calSync.error.code) })}{' '}
                <button type="button" className="cx-queue-btn" onClick={() => void calSync.refresh()}>{t('inbox.live.retry')}</button>
              </p>
            )}
            {isCompletedFilter && completed.error && (
              <p className="inbox-error" role="alert">
                {t('inbox.completed.loadError', { error: errText(t, completed.error.code) })}{' '}
                <button type="button" className="cx-queue-btn" onClick={() => void completed.refresh()}>{t('inbox.live.retry')}</button>
              </p>
            )}
          </div>

          <div className="inbox-rail-list" role="listbox" aria-label={showSnoozed ? t('inbox.snooze.tab') : isCompletedFilter ? t('inbox.live.filter.completed') : t('inbox.listLabel')}>
            {showSnoozed ? (
              filteredSnoozed.length === 0 && filteredDeferred.length === 0 ? (
                <p className="inbox-rail-empty">{searchLower ? t('inbox.live.emptyFilter') : t('inbox.snooze.empty')}</p>
              ) : (
                <div className="stack gap-2" style={{ padding: '4px 0' }}>
                  {filteredSnoozed.map((sn) => (
                    <div key={sn.key} className="inbox-snooze-row" data-testid={`snoozed-row-${sn.key}`}>
                      <div className="inbox-snooze-row-body">
                        <div className="inbox-qrow-eyebrow">
                          <span className="inbox-qrow-eyebrow-l">
                            <span className="inbox-qrow-dot-s is-muted" aria-hidden />
                            {sn.kindLabel && <span className="inbox-qrow-type">{sn.kindLabel}</span>}
                          </span>
                          <span className="inbox-qrow-time">{formatSnoozeWakeLabel(sn.wakeAt, lang)}</span>
                        </div>
                        <div className="inbox-qrow-title clamp-2">{sn.title}</div>
                      </div>
                      <Button size="sm" variant="ghost" onClick={() => unsnoozeLiveKey(sn.key)}>
                        {t('inbox.snooze.unsnooze')}
                      </Button>
                    </div>
                  ))}
                  {filteredDeferred.length > 0 && (
                    <div className="inbox-qgroup">
                      <div className="inbox-qgroup-h">
                        <span>{t('inbox.snooze.deferred')}</span>
                        <span className="inbox-count">{filteredDeferred.length}</span>
                      </div>
                      {filteredDeferred.map((p) => (
                        <div key={p.id} className="inbox-snooze-row">
                          <div className="inbox-snooze-row-body">
                            <div className="inbox-qrow-eyebrow">
                              <span className="inbox-qrow-eyebrow-l">
                                <span className="inbox-qrow-dot-s is-agent" aria-hidden />
                                <span className="inbox-qrow-type">{t('inbox.mobile.shortTag.proposal')}</span>
                              </span>
                            </div>
                            <div className="inbox-qrow-title clamp-2">{p.title}</div>
                          </div>
                          <Button
                            size="sm"
                            variant="secondary"
                            onClick={() => {
                              void decideProposal(p.id, { action: 'approve' }).then(() => {
                                setDeferredProposals((prev) => prev.filter((x) => x.id !== p.id))
                                void refreshExtAndCompleted()
                                toast(t('inbox.extract.proposal.approved'), { tone: 'ok' })
                              })
                            }}
                          >
                            {t('inbox.extract.proposal.reopen')}
                          </Button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )
            ) : isCompletedFilter ? (
              completed.loading && completedEntries.length === 0 ? (
                <p className="inbox-rail-empty">{t('inbox.live.loading')}</p>
              ) : filteredCompletedEntries.length === 0 ? (
                <p className="inbox-rail-empty">{searchLower ? t('inbox.live.emptyFilter') : t('inbox.completed.emptyTitle')}</p>
              ) : (
                <>
                  {filteredCompletedEntries.map(renderDesktopCompletedRow)}
                  <p className="inbox-rail-done-hint" role="note">{t('inbox.completed.retentionHint')}</p>
                </>
              )
            ) : filteredEntries.length === 0 ? (
              <p className="inbox-rail-empty">{emptyNow ? t('inbox.live.empty.title') : t('inbox.live.emptyFilter')}</p>
            ) : (
              <>
                {activeFilteredEntries.length === 0 && waitingFilteredEntries.length > 0 && (
                  <p className="inbox-rail-empty is-compact" role="status">{t('inbox.live.allWaitingHint')}</p>
                )}
                {activeDisplayNodes.map((node) => (
                  node.kind === 'single' ? (
                    renderDesktopQueueRow(node.entry)
                  ) : (
                    <div
                      key={`sib:${node.parentTaskId}`}
                      className="inbox-sibling-group"
                      data-testid={`inbox-sibling-group-${node.parentTaskId}`}
                    >
                      <div className="inbox-sibling-group-h">
                        <span className="clamp-1">
                          {t('inbox.siblingGroup.header', {
                            title: node.parentTitle,
                            ready: node.readyCount,
                            total: node.totalCount,
                          })}
                        </span>
                      </div>
                      <div className="inbox-sibling-group-items">
                        {node.entries.map(renderDesktopQueueRow)}
                      </div>
                    </div>
                  )
                ))}
                {waitingFilteredEntries.length > 0 && (
                  <div className="inbox-qgroup is-waiting" data-testid="desktop-inbox-waiting-section">
                    <div className="inbox-qgroup-h">
                      <span>{t('inbox.extract.acceptance.waitingAgentSection')}</span>
                      <span className="inbox-count">{waitingFilteredEntries.length}</span>
                    </div>
                    {waitingFilteredEntries.map(renderDesktopQueueRow)}
                  </div>
                )}
              </>
            )}
          </div>

          <div className="inbox-rail-foot">
            {!isCompletedFilter && taskCandidates.length > 0 && (
              <div className="inbox-rail-foot-pending">
                <div className="inbox-rail-foot-h">
                  <span>{t('inbox.extract.group.taskCandidates')}</span>
                  <span className="inbox-count">{taskCandidates.length}</span>
                </div>
                <p className="inbox-rail-foot-sub">{t('inbox.extract.taskPending')}</p>
              </div>
            )}
            <div className="inbox-rail-foot-bar">
              <div className="inbox-kbd-wrap">
                <button type="button" className={cx('inbox-kbd-toggle', showKeys && 'is-open')} aria-expanded={showKeys} onClick={() => setShowKeys(!showKeys)}>
                  <Keyboard size={13} aria-hidden />
                  <span>{t('inbox.kbd.short')}</span>
                </button>
                {showKeys && (
                  <div className="inbox-kbd-pop kbd-show" role="note" aria-label={t('inbox.kbd.label')}>
                    <div className="inbox-kbd-row"><span>{t('inbox.kbd.move')}</span><span className="inbox-kbd-keys"><Kbd className="kbd-always">J</Kbd><Kbd className="kbd-always">K</Kbd></span></div>
                    <div className="inbox-kbd-row"><span>{t('inbox.kbd.select')}</span><span className="inbox-kbd-keys"><Kbd className="kbd-always">X</Kbd></span></div>
                    <div className="inbox-kbd-row"><span>{t('inbox.kbd.approve')}</span><span className="inbox-kbd-keys"><Kbd className="kbd-always">A</Kbd></span></div>
                    <div className="inbox-kbd-row"><span>{t('inbox.kbd.edit')}</span><span className="inbox-kbd-keys"><Kbd className="kbd-always">E</Kbd></span></div>
                    <div className="inbox-kbd-row"><span>{t('inbox.kbd.snooze')}</span><span className="inbox-kbd-keys"><Kbd className="kbd-always">H</Kbd></span></div>
                    <div className="inbox-kbd-row"><span>{t('inbox.kbd.reject')}</span><span className="inbox-kbd-keys"><Kbd className="kbd-always">⌫</Kbd></span></div>
                    <div className="inbox-kbd-row"><span>{t('inbox.kbd.expand')}</span><span className="inbox-kbd-keys"><Kbd className="kbd-always">Enter</Kbd></span></div>
                    <div className="inbox-kbd-row"><span>{t('inbox.kbd.help')}</span><span className="inbox-kbd-keys"><Kbd className="kbd-always">?</Kbd></span></div>
                    <div className="inbox-kbd-row"><span>{t('inbox.kbd.clear')}</span><span className="inbox-kbd-keys"><Kbd className="kbd-always">Esc</Kbd></span></div>
                  </div>
                )}
              </div>
              {desktopView === 'active' && eligibleLiveKeys.length > 0 && (
                <button
                  type="button"
                  className={cx('inbox-batch-toggle', batchActive && 'is-on')}
                  onClick={toggleDesktopBatchMode}
                >
                  {batchActive ? t('inbox.batch.done') : t('inbox.batch.toggle')}
                </button>
              )}
            </div>
          </div>
        </aside>

        <section
          className="inbox-stage"
          aria-hidden={inspector.expanded || undefined}
          inert={inspector.expanded}
          aria-label={(isCompletedFilter ? activeCompletedEntry?.title : activeEntry?.title) ?? t('inbox.live.title')}
        >
          {!isCompletedFilter && (
        <InboxInProgressBar
          summary={inProgressSummary}
          onOpenSession={(sid) => go('chat', sid)}
          onSelectAcceptance={(accId) => {
            setFilter('all')
            setShowSnoozed(false)
            setSelectedKey(`acc:${accId}`)
            if (typeof document !== 'undefined') {
              document.getElementById(`live-inbox-acc:${accId}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' })
            }
          }}
          onOpenToday={() => go('today')}
        />
      )}
      {!isCompletedFilter && selectedBatchKeys.size > 0 && (
            <BatchBar
              count={selectedBatchKeys.size}
              busy={batchBusy}
              onApprove={() => void runLiveBatch('approve')}
              onDismiss={() => void runLiveBatch('reject')}
              onClear={() => { setSelectedBatchKeys(new Set()); setBatchMode(false) }}
              t={t}
            />
          )}
          <div className="inbox-stage-inner">
            {isCompletedFilter ? (
              activeCompletedEntry ? (
                renderCompletedEntryDetail(activeCompletedEntry)
              ) : (
                <EmptyState icon={InboxIcon} title={t('inbox.completed.emptyTitle')} body={t('inbox.completed.emptyBody')} />
              )
            ) : !activeEntry ? (
              emptyNow ? (
                <EmptyState icon={InboxIcon} title={t('inbox.live.empty.title')} body={t('inbox.live.empty.body')}
                  action={<Button onClick={() => go('today')}>{t('inbox.done.cta')}</Button>} />
              ) : (
                <EmptyState icon={InboxIcon} title={t('inbox.live.emptyFilter')} body={t('inbox.filterEmptyBody')}
                  action={<Button onClick={() => { setShowSnoozed(false); setFilter('all'); setSubFilter('all'); setSearchQuery('') }}>{t('inbox.showAll')}</Button>} />
              )
            ) : 'item' in activeEntry ? (
              card(activeEntry.item)
            ) : 'confirmation' in activeEntry ? (
              <SessionConfirmCard key={activeEntry.confirmation.id} confirmation={activeEntry.confirmation} onChanged={refreshExtAndSessions} onOpenSession={(sid) => go('chat', sid)} emphasized />
            ) : 'calConflict' in activeEntry ? (
              <CalendarConflictCard key={activeEntry.calConflict.id} conflict={activeEntry.calConflict} onResolved={calSync.refresh} emphasized />
            ) : 'review' in activeEntry ? (
              <Card>
                <div className="stack gap-3">
                  <div className="ext-meta"><span className="ext-kind">{t('inbox.review.section')}</span></div>
                  <h3 className="ext-title">{activeEntry.review.title}</h3>
                  <AcceptanceMarkdown
                    text={activeEntry.review.body}
                    muted
                    onOpenDoc={(path) => openDocQuickPreview({ path })}
                    onPreviewDoc={handlePreviewAcceptanceDoc}
                    onOpenLink={hasBrowserSidebar ? inspector.openUrl : undefined}
                  />
                  <div className="row gap-2">
                    <Button variant="primary" size="sm" onClick={() => void decideReview(activeEntry.review, 'accept')}>{t('inbox.review.accept')}</Button>
                    <Button variant="ghost" size="sm" onClick={() => void decideReview(activeEntry.review, 'reject')}>{t('inbox.review.reject')}</Button>
                  </div>
                </div>
              </Card>
            ) : 'candidate' in activeEntry ? (
              activeEntry.candidate.kind === 'task'
                ? <FailedTaskCandidateCard key={activeEntry.candidate.id} candidate={activeEntry.candidate} onChanged={ext.refresh} emphasized />
                : (
                  <CandidateCard
                    key={activeEntry.candidate.id}
                    candidate={activeEntry.candidate}
                    onChanged={ext.refresh}
                    onOpenDoc={(path) => openDocQuickPreview({ path })}
                    onSnooze={() => snoozeLiveEntry(activeEntry, '1h')}
                    emphasized
                    stickyDock
                    selection={batchActive && isBatchEligibleLive(activeEntry) ? {
                      eligible: true,
                      checked: selectedBatchKeys.has(activeEntry.key),
                      onToggle: () => toggleBatchSelect(activeEntry.key),
                    } : undefined}
                  />
                )
            ) : 'proposal' in activeEntry ? (
              <TaskProposalCard key={activeEntry.proposal.id} proposal={activeEntry.proposal} onChanged={refreshExtAndCompleted} onDispatchFailed={noteDispatchFailure} emphasized />
            ) : 'dispatchNotice' in activeEntry ? (
              <Card as="article" className="ext-card" aria-label={activeEntry.dispatchNotice.title}>
                <div className="ext-meta"><span className="ext-kind">{t('inbox.extract.group.proposals')}</span></div>
                <h3 className="ext-title">{activeEntry.dispatchNotice.title}</h3>
                <p className="ext-warn" role="status">{t('inbox.extract.proposal.dispatchFailed', { code: activeEntry.dispatchNotice.code })}</p>
                <div className="ext-actions">
                  <Button size="sm" variant="ghost" onClick={() => ackNotice(activeEntry.dispatchNotice.id)}>{t('inbox.extract.proposal.dispatchAck')}</Button>
                </div>
              </Card>
            ) : (
              <AcceptanceCard
                key={activeEntry.acceptance.id}
                acceptance={activeEntry.acceptance}
                onChanged={refreshExtAndCompleted}
                onOpenProject={(pid) => go('chat', `project:${pid}`)}
                onOpenSession={(sid) => go('chat', sid)}
                onOpenDoc={(path) => openDocQuickPreview({ path })}
                onPreviewDoc={handlePreviewAcceptanceDoc}
                onOpenFile={handleOpenAcceptanceFile}
                onOpenLink={hasBrowserSidebar ? inspector.openUrl : undefined}
                onPreviewImage={handlePreviewAcceptanceImage}
                activeFileKey={inspector.visible ? inspector.activePath : null}
                emphasized
                stickyDock
              />
            )}
          </div>
        </section>
        <WindowBarContent slot="panel">
          {activeAcceptance && inspector.wide && (
            <IconButton
              className="strip-action"
              size={18}
              icon={PanelRight}
              label={t('insp.toggle')}
              aria-expanded={inspector.visible}
              aria-pressed={inspector.visible}
              onClick={inspector.togglePanel}
            />
          )}
        </WindowBarContent>
        {inspector.visible && !inspector.expanded && activeAcceptance && (
          <div
            className="chat-resizer"
            role="separator"
            aria-orientation="vertical"
            aria-label={t('chat.resize.inspector')}
            onPointerDown={startInspectorDrag}
          />
        )}
        {activeAcceptance && inspector.wide && (
          <Inspector
            store={inspector}
            sessionId={`acc:${activeAcceptance.id}`}
            deviceId={defaultDeviceId}
            cwd={defaultCwd}
            events={[]}
            tabs={inboxInspectorTabs}
            fullscreenOverlay
            go={go}
          />
        )}
        {previewOverlays}
        {liveCtxMenuEl}
      </div>
    )
  }

  /* Phone (< 720px): 4 switchable message-list layouts + detail sheet / push view */
  if (phone) {
    const errorBanner = (inbox.error || ext.error || calSync.error || (isCompletedFilter && completed.error)) ? (
      <>
        {inbox.error && (
          <p className="inbox-error" role="alert">
            {t('inbox.live.loadError', { error: errText(t, inbox.error.code) })}{' '}
            <button type="button" className="cx-queue-btn" onClick={() => void inbox.refresh()}>{t('inbox.live.retry')}</button>
          </p>
        )}
        {ext.error && (
          <p className="inbox-error" role="alert">
            {t('inbox.extract.loadError', { error: errText(t, ext.error.code) })}{' '}
            <button type="button" className="cx-queue-btn" onClick={() => void ext.refresh()}>{t('inbox.extract.retry')}</button>
          </p>
        )}
        {calSync.error && (
          <p className="inbox-error" role="alert">
            {t('inbox.live.loadError', { error: errText(t, calSync.error.code) })}{' '}
            <button type="button" className="cx-queue-btn" onClick={() => void calSync.refresh()}>{t('inbox.live.retry')}</button>
          </p>
        )}
        {isCompletedFilter && completed.error && (
          <p className="inbox-error" role="alert">
            {t('inbox.completed.loadError', { error: errText(t, completed.error.code) })}{' '}
            <button type="button" className="cx-queue-btn" onClick={() => void completed.refresh()}>{t('inbox.live.retry')}</button>
          </p>
        )}
      </>
    ) : null

    return (
      <div className="page page-narrow">
        <MobileInboxView
          style={mobileInboxStyle}
          items={mobileCards}
          completedItems={mobileCompletedCards}
          completedLoading={completed.loading}
          completedEmptyState={
            <EmptyState
              icon={InboxIcon}
              title={t('inbox.completed.emptyTitle')}
              body={t('inbox.completed.emptyBody')}
            />
          }
          filter={mobileFilter}
          onFilterChange={(f: MobileInboxFilterId) => setMobileFilter(f)}
          totalCount={total}
          loading={loadingNow}
          loadFailed={loadFailed}
          errorBanner={errorBanner}
          topStrip={
            <InboxInProgressBar
              summary={inProgressSummary}
              onOpenSession={(sid) => go('chat', sid)}
              onSelectAcceptance={(accId) => handleMobileOpenKeyChange(`acc:${accId}`)}
              onOpenToday={() => go('today')}
            />
          }
          emptyState={
            <EmptyState
              icon={InboxIcon}
              title={t('inbox.live.empty.title')}
              body={t('inbox.live.empty.body')}
              action={<Button onClick={() => go('today')}>{t('inbox.done.cta')}</Button>}
            />
          }
          pendingTasksNote={taskCandidates.length > 0 ? { count: taskCandidates.length, firstTitle: taskCandidates[0]?.title } : undefined}
          onRefresh={() => void refreshAll()}
          refreshing={inbox.loading || ext.loading || calSync.loading || completed.loading}
          onOpenSearch={() => setCommandOpen(true)}
          onToast={(msg) => toast(msg, { tone: 'ok' })}
          batch={{
            eligibleCount: eligibleLiveKeys.length,
            selectedKeys: selectedBatchKeys,
            busy: batchBusy,
            onToggleKey: toggleBatchSelect,
            onSelectAll: selectAllLowRisk,
            onApprove: () => void runLiveBatch('approve'),
            onDismiss: () => void runLiveBatch('reject'),
            onClear: () => setSelectedBatchKeys(new Set()),
          }}
          onQuickApprove={handleMobileQuickApprove}
          onQuickSnooze={(key) => {
            const entry = allEntries.find((e) => e.key === key)
            if (entry) snoozeLiveEntry(entry, '1h')
          }}
          onQuickDismiss={(key) => {
            const entry = allEntries.find((e) => e.key === key)
            if (entry && 'candidate' in entry) void dismissSingleCandidate(entry.candidate)
          }}
          onLongPressItem={(cardItem) => {
            const entry = allEntries.find((e) => e.key === cardItem.key)
            if (entry) {
              setLiveCtxMenu({
                title: entry.title,
                subtitle: entry.subtitle || entry.kindLabel,
                anchor: null,
                mode: 'sheet',
                items: buildLiveEntryMenu(entry, () => handleMobileOpenKeyChange(entry.key)),
              })
              return
            }
            const doneEntry = completedEntries.find((e) => e.key === cardItem.key)
            if (doneEntry) {
              setLiveCtxMenu({
                title: doneEntry.title,
                subtitle: doneEntry.subtitle || doneEntry.kindLabel,
                anchor: null,
                mode: 'sheet',
                items: buildCompletedEntryMenu(doneEntry, () => handleMobileOpenKeyChange(doneEntry.key)),
              })
            }
          }}
          renderDetail={(key) => {
            const entry = allEntries.find((e) => e.key === key)
            if (entry) return renderLiveEntryDetail(entry)
            const doneEntry = completedEntries.find((e) => e.key === key)
            return doneEntry ? renderCompletedEntryDetail(doneEntry) : null
          }}
          openKey={mobileOpenKey}
          onOpenKeyChange={handleMobileOpenKeyChange}
          onActive={onActive}
        />
        {previewOverlays}
        {liveCtxMenuEl}
      </div>
    )
  }

  /* Tablet / Loading / Empty stacked view */
  return (
    <div className="page page-narrow">
      <div className="inbox-head">
        <div className="row between gap-3 wrap">
          <div className="stack">
            <strong>{t('inbox.live.title')}</strong>
            <span className="faint" style={{ fontSize: 'var(--fs-sm)' }}>{t('inbox.live.sub')}</span>
          </div>
          <div className="row gap-2">
            {total > 0 && <span className="inbox-count" aria-label={t('inbox.live.count', { n: total })}>{t('inbox.live.count', { n: total })}</span>}
            <Button icon={RefreshCw} onClick={() => void refreshAll()} disabled={inbox.loading || ext.loading || calSync.loading || completed.loading}>{t('inbox.live.refresh')}</Button>
          </div>
        </div>
        {(completedEntries.length > 0 || isCompletedFilter) && (
          <div className="inbox-rail-tabs" role="tablist" aria-label={t('inbox.filter.label')} style={{ alignSelf: 'flex-start' }}>
            <button type="button" role="tab" aria-selected={!isCompletedFilter}
              className={cx('inbox-tab', !isCompletedFilter && 'is-active')}
              onClick={() => setFilter('all')}>
              <span>{t('inbox.live.filter.all')}</span>
              {total > 0 && <span className="inbox-tab-n">{total}</span>}
            </button>
            <button type="button" role="tab" aria-selected={isCompletedFilter}
              className={cx('inbox-tab', isCompletedFilter && 'is-active')}
              onClick={() => setFilter('completed')}>
              <span>{t('inbox.live.filter.completed')}</span>
              {completedEntries.length > 0 && <span className="inbox-tab-n">{completedEntries.length}</span>}
            </button>
          </div>
        )}
        {inbox.error && (
          <p className="inbox-error" role="alert">
            {t('inbox.live.loadError', { error: errText(t, inbox.error.code) })}{' '}
            <button type="button" className="cx-queue-btn" onClick={() => void inbox.refresh()}>{t('inbox.live.retry')}</button>
          </p>
        )}
        {ext.error && (
          <p className="inbox-error" role="alert">
            {t('inbox.extract.loadError', { error: errText(t, ext.error.code) })}{' '}
            <button type="button" className="cx-queue-btn" onClick={() => void ext.refresh()}>{t('inbox.extract.retry')}</button>
          </p>
        )}
        {calSync.error && (
          <p className="inbox-error" role="alert">
            {t('inbox.live.loadError', { error: errText(t, calSync.error.code) })}{' '}
            <button type="button" className="cx-queue-btn" onClick={() => void calSync.refresh()}>{t('inbox.live.retry')}</button>
          </p>
        )}
        {isCompletedFilter && completed.error && (
          <p className="inbox-error" role="alert">
            {t('inbox.completed.loadError', { error: errText(t, completed.error.code) })}{' '}
            <button type="button" className="cx-queue-btn" onClick={() => void completed.refresh()}>{t('inbox.live.retry')}</button>
          </p>
        )}
        {!isCompletedFilter && eligibleLiveKeys.length > 0 && (
          <div className="inbox-batch-head">
            <button type="button" className="inbox-batch-select-all" onClick={selectAllLowRisk}>
              {t('inbox.batch.selectLowRisk', { n: eligibleLiveKeys.length })}
            </button>
          </div>
        )}
      </div>
      {!isCompletedFilter && (
        <InboxInProgressBar
          summary={inProgressSummary}
          onOpenSession={(sid) => go('chat', sid)}
          onSelectAcceptance={(accId) => {
            setFilter('all')
            setShowSnoozed(false)
            setSelectedKey(`acc:${accId}`)
            if (typeof document !== 'undefined') {
              document.getElementById(`live-inbox-acc:${accId}`)?.scrollIntoView({ behavior: 'smooth', block: 'center' })
            }
          }}
          onOpenToday={() => go('today')}
        />
      )}
      {!isCompletedFilter && selectedBatchKeys.size > 0 && (
        <BatchBar
          count={selectedBatchKeys.size}
          busy={batchBusy}
          onApprove={() => void runLiveBatch('approve')}
          onDismiss={() => void runLiveBatch('reject')}
          onClear={() => setSelectedBatchKeys(new Set())}
          t={t}
        />
      )}
      {isCompletedFilter ? (
        completed.loading && completedEntries.length === 0 ? (
          <div className="stack gap-3" role="status" aria-label={t('inbox.live.loading')}>{[0, 1].map((i) => <Card key={i}><div className="stack gap-3"><Skeleton w="45%" /><Skeleton h={16} /><Skeleton w="80%" /></div></Card>)}</div>
        ) : completedEntries.length === 0 ? (
          <EmptyState icon={InboxIcon} title={t('inbox.completed.emptyTitle')} body={t('inbox.completed.emptyBody')} />
        ) : (
          <div className="stack gap-4" aria-label={t('inbox.live.filter.completed')}>
            {completedEntries.map((entry) => (
              <div key={entry.key} id={`live-inbox-${entry.key}`} tabIndex={-1}>
                {renderCompletedEntryDetail(entry)}
              </div>
            ))}
            <p className="inbox-rail-done-hint" role="note">{t('inbox.completed.retentionHint')}</p>
          </div>
        )
      ) : loadingNow
        ? <div className="stack gap-3" role="status" aria-label={t('inbox.live.loading')}>{[0, 1].map((i) => <Card key={i}><div className="stack gap-3"><Skeleton w="45%" /><Skeleton h={16} /><Skeleton w="80%" /></div></Card>)}</div>
        : emptyNow
          ? loadFailed
            ? null
            : <EmptyState icon={InboxIcon} title={t('inbox.live.empty.title')} body={t('inbox.live.empty.body')} action={<Button onClick={() => go('today')}>{t('inbox.done.cta')}</Button>} />
          : <div className="stack gap-6" aria-label={t('inbox.live.title')}>
              {activeReviews.length > 0 && (
                <section className="stack gap-3" aria-label={t('inbox.review.section')}>
                  <h2 className="inbox-group"><span>{t('inbox.review.section')}</span><span className="inbox-count">{activeReviews.length}</span></h2>
                  {activeReviews.map((n) => <Card key={n.id}>
                    <div className="stack gap-2">
                      <strong>{n.title}</strong>
                      <AcceptanceMarkdown
                        text={n.body}
                        muted
                        onOpenDoc={(path) => openDocQuickPreview({ path })}
                        onPreviewDoc={handlePreviewAcceptanceDoc}
                      />
                      <div className="row gap-2">
                        <Button variant="primary" size="sm" onClick={() => void decideReview(n, 'accept')}>{t('inbox.review.accept')}</Button>
                        <Button variant="ghost" size="sm" onClick={() => void decideReview(n, 'reject')}>{t('inbox.review.reject')}</Button>
                      </div>
                    </div>
                  </Card>)}
                </section>
              )}
              {calendarConflicts.length > 0 && (
                <section className="stack gap-3" aria-label={t('inbox.sync.group')}>
                  <h2 className="inbox-group"><span>{t('inbox.sync.group')}</span><span className="inbox-count">{calendarConflicts.length}</span></h2>
                  {calendarConflicts.map((cc) => (
                    <div key={cc.id} id={`live-inbox-calsync:${cc.id}`} tabIndex={-1}>
                      <CalendarConflictCard conflict={cc} onResolved={calSync.refresh} />
                    </div>
                  ))}
                </section>
              )}
              {items.length > 0 && (
                <section className="stack gap-3" aria-label={t('inbox.live.section.decisions')}>
                  <h2 className="inbox-group"><span>{t('inbox.live.section.decisions')}</span><span className="inbox-count">{items.length}</span></h2>
                  {items.map((it) => <div key={inboxItemKey(it)} id={`live-inbox-dec:${inboxItemKey(it)}`} tabIndex={-1}>{card(it)}</div>)}
                </section>
              )}
              {(extCount > 0 || ext.data.acceptances.length > 0) && (
                <ExtractionSection
                  data={ext.data}
                  refresh={refreshExtAndSessions}
                  onOpenProject={(pid) => go('chat', `project:${pid}`)}
                  onOpenSession={(sid) => go('chat', sid)}
                  onOpenDoc={(path) => openDocQuickPreview({ path })}
                  onPreviewDoc={handlePreviewAcceptanceDoc}
                  onOpenFile={handleOpenAcceptanceFile}
                  onPreviewImage={handlePreviewAcceptanceImage}
                  activeFileKey={modalActiveFile ? openFileKey(modalActiveFile) : null}
                  selectedIds={selectedBatchKeys}
                  onToggleSelect={toggleBatchSelect}
                  isEligible={isBatchEligibleCandidate}
                />
              )}
            </div>}
      {previewOverlays}
      {liveCtxMenuEl}
    </div>
  )
}

function toDecisionItem(i: InboxPending, t: TFn): DecisionItem {
  if (i.kind === 'approval') return { kind: 'approval', id: i.requestId, at: i.askedAt, node: approvalNode(i) }
  if (i.kind === 'question') return { kind: 'question', id: i.requestId, at: i.askedAt, node: questionNode(i) }
  return { kind: 'unknown', id: i.requestId, at: i.askedAt, hint: t('inbox.live.unknown.hint') }
}
function approvalNode(i: InboxPending): ApprovalNode {
  return { k: 'approval', id: i.requestId, action: i.action ?? '', ...(i.detail ? { detail: i.detail } : {}), options: i.options ?? [], state: 'pending', at: i.askedAt, turn: 0 }
}
function questionNode(i: InboxPending): QuestionNode {
  return { k: 'question', id: i.requestId, questions: i.questions ?? [], ...(i.persistent ? { persistent: true } : {}), at: i.askedAt, turn: 0 }
}

function BatchBar({
  count,
  busy,
  onApprove,
  onDismiss,
  onClear,
  t,
}: {
  count: number
  busy: 'approve' | 'reject' | null
  onApprove: () => void
  onDismiss: () => void
  onClear: () => void
  t: TFn
}) {
  return (
    <div className="inbox-batch-bar" role="region" aria-label={t('inbox.batch.selectedCount', { n: count })}>
      <span className="inbox-batch-count">{t('inbox.batch.selectedCount', { n: count })}</span>
      <div className="inbox-batch-actions">
        <Button size="sm" variant="primary" disabled={busy !== null} onClick={onApprove}>
          {busy === 'approve' ? t('inbox.batch.working') : t('inbox.batch.approveSelected', { n: count })}
        </Button>
        <Button size="sm" variant="ghost" disabled={busy !== null} onClick={onDismiss}>
          {busy === 'reject' ? t('inbox.batch.working') : t('inbox.batch.dismissSelected', { n: count })}
        </Button>
        <Button size="sm" variant="ghost" disabled={busy !== null} onClick={onClear}>
          {t('inbox.batch.clear')}
        </Button>
      </div>
    </div>
  )
}

/** Demo inbox (mock store): Alabaster Atelier split-pane on desktop + crisp single-column on mobile. */
function DemoPage({ param, go }: PageProps) {
  const onActive = useActivePage()
  const { inbox, handledIds, inboxTotal, settled, undoSettled, approve, reject, snooze, batchDecideDemo, agents, toast, setCommandOpen } = useStore()
  const t = useT(), lang = useLang()
  const bp = useBreakpoint()
  const desktop = bp === 'desktop'
  const phone = bp === 'phone'
  const kbd = bp !== 'phone'
  const { mobileInboxStyle } = usePrefs()
  const [filter, setFilter] = useState<Filter>('all')
  const [mobileFilter, setMobileFilter] = useState<MobileInboxFilterId>('all')
  const [mobileOpenKey, setMobileOpenKey] = useState<string | null>(null)
  const [focusIdx, setFocusIdx] = useState(0)
  const [editId, setEditId] = useState<string | null>(null)
  const [showKeys, setShowKeys] = useState(false)
  const [demoSearch, setDemoSearch] = useState('')
  const [showDemoSnoozed, setShowDemoSnoozed] = useState(false)
  const [demoViewMenuOpen, setDemoViewMenuOpen] = useState(false)
  const demoViewMenuRef = useRef<HTMLDivElement | null>(null)
  const [demoSnoozedMap, setDemoSnoozedMap] = useState<Record<string, SnoozeEntry>>(() => pruneExpiredSnoozes(loadSnoozedMap('demo')).active)
  const [selectedDemoIds, setSelectedDemoIds] = useState<Set<string>>(() => new Set())
  const [demoBatchMode, setDemoBatchMode] = useState(false)
  const [demoCtxMenu, setDemoCtxMenu] = useState<{ title: string; subtitle?: string; anchor: ContextMenuAnchor | null; mode: 'auto' | 'sheet'; items: ContextMenuEntry[] } | null>(null)

  useEffect(() => {
    saveSnoozedMap('demo', demoSnoozedMap)
  }, [demoSnoozedMap])

  useEffect(() => {
    if (!demoViewMenuOpen) return
    const onPointerDown = (e: PointerEvent) => {
      if (demoViewMenuRef.current && !demoViewMenuRef.current.contains(e.target as Node)) {
        setDemoViewMenuOpen(false)
      }
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isImeComposingEvent(e)) {
        e.preventDefault()
        setDemoViewMenuOpen(false)
      }
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [demoViewMenuOpen])

  const snoozeDemoItem = useCallback((it: InboxItem, preset: SnoozePreset) => {
    const wakeAt = computeSnoozeWakeAt(preset)
    const entry: SnoozeEntry = {
      key: it.id,
      title: it.title,
      kindLabel: t(`inbox.kind.${it.kind}`),
      snoozedAt: Date.now(),
      wakeAt,
      preset,
    }
    setDemoSnoozedMap((prev) => ({ ...prev, [it.id]: entry }))
    toast(t('inbox.snooze.toast', { when: formatSnoozeWakeLabel(wakeAt, lang) }), {
      tone: 'ok',
      undo: () => {
        setDemoSnoozedMap((prev) => { const c = { ...prev }; delete c[it.id]; return c })
      },
    })
  }, [lang, t, toast])

  const unsnoozeDemoId = useCallback((id: string) => {
    setDemoSnoozedMap((prev) => { const c = { ...prev }; delete c[id]; return c })
  }, [])

  const buildDemoItemMenu = (it: InboxItem, openDetail: () => void): ContextMenuEntry[] => {
    const items: ContextMenuEntry[] = [
      {
        id: 'view-detail',
        label: t('inbox.ctx.viewDetail'),
        icon: <FileText size={14} aria-hidden />,
        onSelect: openDetail,
      },
    ]
    if (isBatchEligibleDemo(it)) {
      items.push({
        id: 'approve',
        label: t('inbox.extract.candidate.approve'),
        icon: <Check size={14} aria-hidden />,
        onSelect: () => approve(it.id),
      })
    }
    if (it.kind !== 'question') {
      items.push({
        id: 'edit',
        label: t('inbox.ctx.editApprove'),
        icon: <Pencil size={14} aria-hidden />,
        onSelect: () => { openDetail(); setEditId(it.id) },
      })
    }
    items.push(
      {
        id: 'snooze-1h',
        label: `${t('inbox.snooze.btn')} · ${t('inbox.snooze.1h')}`,
        icon: <Clock size={14} aria-hidden />,
        onSelect: () => snoozeDemoItem(it, '1h'),
      },
      {
        id: 'snooze-tonight',
        label: `${t('inbox.snooze.btn')} · ${t('inbox.snooze.tonight')}`,
        icon: <Clock size={14} aria-hidden />,
        onSelect: () => snoozeDemoItem(it, 'tonight'),
      },
      {
        id: 'snooze-tomorrow',
        label: `${t('inbox.snooze.btn')} · ${t('inbox.snooze.tomorrow')}`,
        icon: <Clock size={14} aria-hidden />,
        onSelect: () => snoozeDemoItem(it, 'tomorrow'),
      },
    )
    if (it.diff?.doc) {
      items.push({
        id: 'open-doc',
        label: t('inbox.ctx.openDoc'),
        icon: <ExternalLink size={14} aria-hidden />,
        onSelect: () => go('docs', it.diff!.doc),
      })
    }
    items.push(
      { kind: 'separator' },
      {
        id: 'copy-title',
        label: t('inbox.ctx.copyTitle'),
        icon: <Copy size={14} aria-hidden />,
        onSelect: () => { void copyText(it.title).then((ok) => toast(ok ? t('inbox.ctx.copied') : it.title)) },
      },
      { kind: 'separator' },
      {
        id: 'dismiss',
        label: t('inbox.ctx.dismiss'),
        icon: <Trash2 size={14} aria-hidden />,
        danger: true,
        onSelect: () => reject(it.id),
      },
    )
    return items
  }

  const demoCtxMenuEl = (
    <ContextMenu
      open={Boolean(demoCtxMenu)}
      anchor={demoCtxMenu?.anchor ?? null}
      mode={demoCtxMenu?.mode ?? 'auto'}
      title={demoCtxMenu?.title}
      subtitle={demoCtxMenu?.subtitle}
      testId="ctx-menu-inbox"
      ariaLabel={demoCtxMenu?.title}
      items={demoCtxMenu?.items ?? []}
      onClose={() => setDemoCtxMenu(null)}
    />
  )

  const isCompletedDemo = !phone && !showDemoSnoozed && filter === 'completed'
  const unsnoozedInbox = useMemo(() => inbox.filter((i) => !demoSnoozedMap[i.id]), [inbox, demoSnoozedMap])
  const visible = useMemo(() => {
    const q = demoSearch.trim().toLowerCase()
    return unsnoozedInbox.filter((i) => {
      if (!matches(filter, i)) return false
      if (q) {
        const hay = `${i.title} ${i.why ?? ''} ${i.diff?.doc ?? ''} ${i.source.source ?? ''}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }, [unsnoozedInbox, filter, demoSearch])
  const groups = useMemo(() => ([
    { key: 'blocking' as const, items: visible.filter((i) => i.urgency === 'blocking') },
    { key: 'pending' as const, items: visible.filter((i) => i.urgency !== 'blocking') },
  ]), [visible])
  const flat = useMemo(() => groups.flatMap((g) => g.items), [groups])
  const eligibleDemoIds = useMemo(() => flat.filter(isBatchEligibleDemo).map((i) => i.id), [flat])

  useEffect(() => {
    setSelectedDemoIds((prev) => {
      if (prev.size === 0) return prev
      const next = pruneBatchKeys(prev, eligibleDemoIds)
      return next.size === prev.size ? prev : next
    })
  }, [eligibleDemoIds])

  const toggleDemoSelect = (id: string) => setSelectedDemoIds((prev) => toggleBatchKey(prev, id))
  const selectAllDemoLowRisk = () => {
    if (eligibleDemoIds.length > 0) setSelectedDemoIds(new Set(eligibleDemoIds))
  }
  const runDemoBatch = (action: 'approve' | 'reject') => {
    const ids = eligibleDemoIds.filter((id) => selectedDemoIds.has(id))
    if (ids.length === 0) return
    batchDecideDemo(ids, action)
    setSelectedDemoIds(new Set())
  }

  const fi = isCompletedDemo
    ? (settled.length ? Math.min(focusIdx, settled.length - 1) : -1)
    : (flat.length ? Math.min(focusIdx, flat.length - 1) : -1)
  const focusedItem = !isCompletedDemo && fi >= 0 ? flat[fi] : null
  const focusedSettled = isCompletedDemo && fi >= 0 ? settled[fi] : null
  const focusedId = focusedItem?.id ?? null
  const activelyViewingDemo = useDocActiveViewing(onActive, phone)
  const viewedDemoEntries = useMemo<ViewedInboxEntry[] | null>(() => {
    if (!activelyViewingDemo || isCompletedDemo) return null
    if (phone) return mobileOpenKey ? [{ type: 'demo', id: mobileOpenKey }] : null
    if (desktop) return focusedId ? [{ type: 'demo', id: focusedId }] : null
    // INB-04: On tablet, never mark all demo inbox items read on page open.
    return null
  }, [activelyViewingDemo, isCompletedDemo, phone, desktop, mobileOpenKey, focusedId])
  useReportViewedTarget('inbox', viewedDemoEntries ? { kind: 'inbox', entries: viewedDemoEntries } : null)
  const editItem = inbox.find((i) => i.id === editId) ?? null
  useEffect(() => { if (editId && !editItem) setEditId(null) }, [editId, editItem])
  const closeEditItem = useCallback(() => setEditId(null), [])
  useMobileBackLayer(phone && onActive && editItem !== null, closeEditItem)
  useEffect(() => {
    if (phone && mobileOpenKey === null) setEditId(null)
  }, [phone, mobileOpenKey])

  useEffect(() => {
    if (!param) return
    if (param === 'completed') {
      if (!phone) {
        setFilter('completed')
        setFocusIdx(0)
      }
      return
    }
    const target = inbox.find((x) => x.id === param)
    if (!target) return
    if (!phone && !matches(filter, target)) setFilter('all')
    const i = flat.findIndex((x) => x.id === param)
    if (i >= 0) setFocusIdx(i)
    if (phone) {
      setMobileOpenKey(param)
      go('inbox', undefined, { replace: true })
      return
    }
    requestAnimationFrame(() => {
      const el = document.getElementById(`inbox-item-${param}`)
      el?.scrollIntoView({ block: 'center' })
      el?.focus({ preventScroll: true })
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [param, phone])

  useEffect(() => {
    if (!kbd) return
    const targetId = isCompletedDemo ? (focusedSettled ? `inbox-settled-${focusedSettled.id}` : null) : (focusedId ? `inbox-item-${focusedId}` : null)
    if (!targetId) return
    document.getElementById(targetId)?.scrollIntoView({ block: 'nearest' })
  }, [focusedId, focusedSettled, isCompletedDemo, kbd])

  useEffect(() => {
    if (!kbd || !onActive) return
    const on = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isImeComposingEvent(e)) return
      if (e.metaKey || e.ctrlKey || e.altKey) return
      if (e.key === 'Escape' && editId && desktop) { setEditId(null); return }
      if (shouldIgnoreInboxKeyEvent(e)) return
      const el = e.target as HTMLElement | null
      if (editId) return
      if (e.key === '?' || (e.shiftKey && e.key === '/')) {
        e.preventDefault()
        setShowKeys((v) => !v)
        return
      }
      if (e.key === 'Escape' && showKeys) {
        e.preventDefault()
        setShowKeys(false)
        return
      }
      if (e.key === 'Escape' && selectedDemoIds.size > 0) {
        e.preventDefault()
        setSelectedDemoIds(new Set())
        return
      }
      const listLen = isCompletedDemo ? settled.length : flat.length
      const k = e.key.toLowerCase()
      if (k === 'j' || e.key === 'ArrowDown') { e.preventDefault(); if (listLen > 0) setFocusIdx(Math.min(fi + 1, listLen - 1)); return }
      if (k === 'k' || e.key === 'ArrowUp') { e.preventDefault(); if (listLen > 0) setFocusIdx(Math.max(fi - 1, 0)); return }
      if (isCompletedDemo) return
      const cur = fi >= 0 ? flat[fi] : null
      if (!cur) return
      else if (k === 'x') {
        e.preventDefault()
        if (isBatchEligibleDemo(cur)) toggleDemoSelect(cur.id)
        else toast(t('inbox.batch.ineligibleHint'))
      }
      else if (k === 'a') {
        if (cur.kind === 'question') return
        e.preventDefault()
        if (isSafeKeyboardApproveDemo(cur)) approve(cur.id)
        else setEditId(cur.id)
      }
      else if (e.key === 'Backspace' || e.key === 'Delete') { e.preventDefault(); reject(cur.id) }
      else if (k === 'h') { e.preventDefault(); snoozeDemoItem(cur, '1h') }
      else if (k === 'e') { if (cur.kind === 'question') return; e.preventDefault(); setEditId(cur.id) }
      else if (e.key === 'Enter') {
        if (el instanceof Element && el.closest('button, a, [role="tab"], [role="checkbox"]')) return
        e.preventDefault()
        const root = desktop ? document.querySelector('.inbox-stage') : document.getElementById(`inbox-item-${cur.id}`)
        root?.querySelector<HTMLElement>('.pc-toggle')?.click()
      }
    }
    document.addEventListener('keydown', on)
    return () => document.removeEventListener('keydown', on)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kbd, onActive, desktop, showKeys, editId, flat, fi, selectedDemoIds.size, approve, reject])

  const demoMobileCards = useMemo<MobileInboxCardItem[]>(() => {
    if (!phone) return []
    return inbox.map((it) => {
      const ag = agents.find((a) => a.id === it.agentId)
      const owner = ag?.name ?? t('common.agent')
      const blocking = it.urgency === 'blocking'
      const group: MobileInboxGroupId =
        it.kind === 'question' || it.kind === 'conflict'
          ? 'decisions'
          : it.kind === 'confirm'
            ? 'acceptances'
            : it.kind === 'proposal'
              ? 'proposals'
              : 'candidates'
      const icon: MobileCardIcon =
        it.kind === 'question' ? 'help'
        : it.kind === 'conflict' ? 'calendar'
        : it.kind === 'confirm' ? 'checkCircle'
        : it.kind === 'proposal' ? 'zap'
        : it.diff ? 'fileText' : 'checkSq'
      const tone: MobileCardTone =
        blocking ? 'terra'
        : it.kind === 'confirm' ? 'ok'
        : it.kind === 'proposal' ? 'agent'
        : 'muted'
      const shortTag =
        it.kind === 'question' ? t('inbox.live.kind.question')
        : it.kind === 'conflict' ? t('inbox.mobile.shortTag.conflict')
        : it.kind === 'confirm' ? t('inbox.mobile.shortTag.confirm')
        : it.kind === 'proposal' ? t('inbox.mobile.shortTag.proposal')
        : t('inbox.mobile.shortTag.suggestion')
      const microSignal = it.external
        ? t('inbox.external')
        : it.diff?.doc
          ? it.diff.doc
          : it.options && it.options.length > 0
            ? t('inbox.mobile.optionsCount', { n: it.options.length })
            : (it.source.source || undefined)
      return {
        key: it.id,
        group,
        blocking,
        batchEligible: isBatchEligibleDemo(it),
        kindLabel: t(`inbox.kind.${it.kind}`),
        shortTag,
        tone,
        icon,
        title: it.title,
        projectName: it.source.source || undefined,
        ownerName: owner,
        sourceDisplay: formatCompactSource(it.source.source, owner),
        time: relTime(it.createdAt, lang),
        sortTs: Date.parse(it.createdAt) || 0,
        microSignal,
        focusCue: it.why,
        highRisk: it.external,
      }
    })
  }, [phone, inbox, agents, t, lang])

  const demoMobileEligibleIds = useMemo(
    () => (phone ? computeMobileEligibleKeys(demoMobileCards, mobileInboxStyle, mobileFilter) : []),
    [phone, demoMobileCards, mobileInboxStyle, mobileFilter],
  )
  useEffect(() => {
    if (!phone) return
    setSelectedDemoIds((prev) => {
      if (prev.size === 0) return prev
      const next = pruneBatchKeys(prev, demoMobileEligibleIds)
      return next.size === prev.size ? prev : next
    })
  }, [phone, demoMobileEligibleIds])

  if (inbox.length === 0 && !isCompletedDemo && !showDemoSnoozed) return <Done count={handledIds.length} go={go} />

  const done = handledIds.length
  const totalCount = Math.max(inboxTotal, done + inbox.length)
  const title = editItem?.kind === 'conflict' ? t('inbox.conflict.title') : t('inbox.edit.title')
  const demoFilterTabs: { id: Filter; label: string; count: number }[] = [
    { id: 'all', label: t('inbox.live.filter.all'), count: unsnoozedInbox.length },
    { id: 'approve', label: t('inbox.live.filter.approve'), count: unsnoozedInbox.filter(isDemoApproval).length },
    { id: 'accept', label: t('inbox.live.filter.accept'), count: unsnoozedInbox.filter((i) => !isDemoApproval(i)).length },
    { id: 'completed', label: t('inbox.live.filter.completed'), count: settled.length },
  ]
  const selectAllDemoMobileLowRisk = () => {
    if (demoMobileEligibleIds.length > 0) {
      setSelectedDemoIds((prev) => (
        demoMobileEligibleIds.every((id) => prev.has(id)) ? new Set() : new Set(demoMobileEligibleIds)
      ))
    }
  }
  const runDemoMobileBatch = (action: 'approve' | 'reject') => {
    const ids = demoMobileEligibleIds.filter((id) => selectedDemoIds.has(id))
    if (ids.length === 0) return
    batchDecideDemo(ids, action)
    setSelectedDemoIds(new Set())
  }

  /* Phone (< 720px): 4 switchable message-list layouts + detail sheet / push view */
  if (phone) {
    return (
      <div className="page page-narrow">
        <MobileInboxView
          style={mobileInboxStyle}
          items={demoMobileCards}
          filter={mobileFilter}
          onFilterChange={setMobileFilter}
          totalCount={inbox.length}
          subtitle={t('inbox.progress', { done, total: totalCount })}
          progressValue={done / Math.max(1, totalCount)}
          emptyState={<Done count={handledIds.length} go={go} />}
          onOpenSearch={() => setCommandOpen(true)}
          onToast={(msg) => toast(msg, { tone: 'ok' })}
          batch={{
            eligibleCount: demoMobileEligibleIds.length,
            selectedKeys: selectedDemoIds,
            busy: null,
            onToggleKey: toggleDemoSelect,
            onSelectAll: selectAllDemoMobileLowRisk,
            onApprove: () => runDemoMobileBatch('approve'),
            onDismiss: () => runDemoMobileBatch('reject'),
            onClear: () => setSelectedDemoIds(new Set()),
          }}
          onQuickApprove={(key) => {
            const target = inbox.find((x) => x.id === key)
            if (target && isBatchEligibleDemo(target)) approve(target.id)
          }}
          onQuickSnooze={(key) => {
            const target = inbox.find((x) => x.id === key)
            if (target) snoozeDemoItem(target, '1h')
          }}
          onQuickDismiss={(key) => {
            const target = inbox.find((x) => x.id === key)
            if (target && isBatchEligibleDemo(target)) reject(target.id)
          }}
          onLongPressItem={(cardItem) => {
            const target = inbox.find((x) => x.id === cardItem.key)
            if (!target) return
            setDemoCtxMenu({
              title: target.title,
              subtitle: cardItem.kindLabel,
              anchor: null,
              mode: 'sheet',
              items: buildDemoItemMenu(target, () => setMobileOpenKey(target.id)),
            })
          }}
          renderDetail={(key) => {
            const it = inbox.find((x) => x.id === key)
            if (!it) return null
            return (
              <ProposalCard
                key={it.id}
                item={it}
                focused
                emphasis
                onOpen={() => setEditId(it.id)}
              />
            )
          }}
          openKey={mobileOpenKey}
          onOpenKeyChange={(nextKey) => {
            setMobileOpenKey(nextKey)
            if (nextKey === null && param) go('inbox', undefined, { replace: true })
          }}
          onActive={onActive}
        />
        {editItem && (
          <Overlay open onClose={() => setEditId(null)} title={title}>
            <EditForm key={editItem.id} item={editItem} onClose={() => setEditId(null)} />
          </Overlay>
        )}
        {demoCtxMenuEl}
      </div>
    )
  }

  /* Desktop Rapid Triage Split-Pane (Scheme B) */
  if (desktop) {
    const demoBatchActive = !isCompletedDemo && !showDemoSnoozed && (demoBatchMode || selectedDemoIds.size > 0)
    const demoView: 'active' | 'snoozed' | 'completed' = showDemoSnoozed ? 'snoozed' : isCompletedDemo ? 'completed' : 'active'
    const demoSnoozedList = Object.values(demoSnoozedMap).sort((a, b) => a.wakeAt - b.wakeAt)
    const demoViewOptions: { id: 'active' | 'snoozed' | 'completed'; label: string; sub: string; count: number }[] = [
      { id: 'active', label: t('inbox.live.title'), sub: t('inbox.view.activeSub'), count: unsnoozedInbox.length },
      { id: 'snoozed', label: t('inbox.snooze.tab'), sub: t('inbox.view.snoozedSub'), count: demoSnoozedList.length },
      { id: 'completed', label: t('inbox.live.filter.completed'), sub: t('inbox.view.completedSub'), count: settled.length },
    ]
    const currentDemoView = demoViewOptions.find((o) => o.id === demoView) ?? demoViewOptions[0]
    const demoApproveCount = unsnoozedInbox.filter(isDemoApproval).length
    const demoAcceptCount = unsnoozedInbox.length - demoApproveCount
    const showDemoTypeChips = demoView === 'active' && ((demoApproveCount > 0 && demoAcceptCount > 0) || filter === 'approve' || filter === 'accept')
    return (
      <div className="page-full inbox-split">
        <aside className="inbox-rail" aria-label={t('inbox.listLabel')}>
          <div className="inbox-rail-head">
            <div className="inbox-rail-top">
              <div className="inbox-view-switcher" ref={demoViewMenuRef}>
                <button
                  type="button"
                  className={cx('inbox-view-trigger', demoViewMenuOpen && 'is-open')}
                  aria-haspopup="menu"
                  aria-expanded={demoViewMenuOpen}
                  aria-label={t('inbox.view.switcher')}
                  data-testid="inbox-view-trigger"
                  onClick={() => setDemoViewMenuOpen((v) => !v)}
                >
                  <h2 className="inbox-rail-title">{currentDemoView.label}</h2>
                  <span className="inbox-count">{currentDemoView.count}</span>
                  <ChevronDown size={13} className={cx('inbox-view-chev', demoViewMenuOpen && 'is-open')} aria-hidden />
                </button>
                {demoViewMenuOpen && (
                  <div className="inbox-view-menu" role="menu" aria-label={t('inbox.view.switcher')} data-testid="inbox-view-menu">
                    {demoViewOptions.map((opt) => {
                      const active = demoView === opt.id
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          role="menuitemradio"
                          aria-checked={active}
                          data-testid={`inbox-view-opt-${opt.id}`}
                          className={cx('inbox-view-opt', active && 'is-active')}
                          onClick={() => {
                            setDemoViewMenuOpen(false)
                            setFocusIdx(0)
                            setEditId(null)
                            if (opt.id === 'active') {
                              setShowDemoSnoozed(false)
                              setFilter('all')
                            } else if (opt.id === 'snoozed') {
                              setShowDemoSnoozed(true)
                              setDemoBatchMode(false)
                              setSelectedDemoIds(new Set())
                            } else {
                              setShowDemoSnoozed(false)
                              setFilter('completed')
                              setDemoBatchMode(false)
                              setSelectedDemoIds(new Set())
                            }
                          }}
                        >
                          <span className="inbox-view-opt-body">
                            <span className="inbox-view-opt-label">{opt.label}</span>
                            <span className="inbox-view-opt-sub">{opt.sub}</span>
                          </span>
                          <span className="inbox-view-opt-n">{opt.count}</span>
                        </button>
                      )
                    })}
                  </div>
                )}
              </div>
              <span className="inbox-count">{t('inbox.progress', { done, total: totalCount })}</span>
            </div>
            <div aria-label={t('inbox.progressLabel')}><Progress value={done / Math.max(1, totalCount)} /></div>
            <div className="inbox-search-wrap">
              <Search size={12.5} aria-hidden />
              <input
                type="search"
                className="inbox-search-in"
                value={demoSearch}
                onChange={(e) => setDemoSearch(e.target.value)}
                placeholder={t('inbox.search.ph')}
                aria-label={t('inbox.search.ph')}
                data-testid="inbox-search"
              />
              {demoSearch && (
                <button type="button" className="inbox-search-clr" onClick={() => setDemoSearch('')} aria-label={t('inbox.search.clear')}>
                  <X size={11} aria-hidden />
                </button>
              )}
            </div>
            {showDemoTypeChips && (
              <div className="inbox-type-chips" role="group" aria-label={t('inbox.filter.label')} data-testid="inbox-type-chips">
                {demoFilterTabs.filter((tab) => tab.id !== 'completed' && (tab.id === 'all' || tab.count > 0 || filter === tab.id)).map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    data-testid={`inbox-chip-${tab.id}`}
                    className={cx('inbox-chip', filter === tab.id && 'is-active')}
                    aria-pressed={filter === tab.id}
                    onClick={() => {
                      setShowDemoSnoozed(false)
                      setFilter(tab.id)
                      setFocusIdx(0)
                      setEditId(null)
                    }}
                  >
                    <span>{tab.label}</span>
                    {tab.count > 0 && <span className="inbox-chip-n">{tab.count}</span>}
                  </button>
                ))}
              </div>
            )}
            {demoBatchActive && eligibleDemoIds.length > 0 && (
              <div className="inbox-batch-head">
                <span className="inbox-batch-head-count">{t('inbox.batch.selectedCount', { n: selectedDemoIds.size })}</span>
                <button type="button" className="inbox-batch-select-all" onClick={selectAllDemoLowRisk}>
                  {t('inbox.batch.selectLowRisk', { n: eligibleDemoIds.length })}
                </button>
              </div>
            )}
          </div>

          <div className="inbox-rail-list" role="listbox" aria-label={showDemoSnoozed ? t('inbox.snooze.tab') : isCompletedDemo ? t('inbox.live.filter.completed') : t('inbox.listLabel')}>
            {showDemoSnoozed ? (
              demoSnoozedList.length === 0 ? (
                <p className="inbox-rail-empty">{t('inbox.snooze.empty')}</p>
              ) : (
                <div className="stack gap-2" style={{ padding: '4px 0' }}>
                  {demoSnoozedList.map((sn) => (
                    <div key={sn.key} className="inbox-snooze-row" data-testid={`snoozed-row-${sn.key}`}>
                      <div className="inbox-snooze-row-body">
                        <div className="inbox-qrow-eyebrow">
                          <span className="inbox-qrow-eyebrow-l">
                            <span className="inbox-qrow-dot-s is-muted" aria-hidden />
                            {sn.kindLabel && <span className="inbox-qrow-type">{sn.kindLabel}</span>}
                          </span>
                          <span className="inbox-qrow-time">{formatSnoozeWakeLabel(sn.wakeAt, lang)}</span>
                        </div>
                        <div className="inbox-qrow-title clamp-2">{sn.title}</div>
                      </div>
                      <Button size="sm" variant="ghost" onClick={() => unsnoozeDemoId(sn.key)}>
                        {t('inbox.snooze.unsnooze')}
                      </Button>
                    </div>
                  ))}
                </div>
              )
            ) : isCompletedDemo ? (
              settled.length === 0 ? (
                <p className="inbox-rail-empty">{t('inbox.completed.emptyTitle')}</p>
              ) : (
                settled.map((st, idx) => {
                  const selected = idx === fi
                  return (
                    <div
                      key={st.id}
                      className={cx('inbox-qrow-wrap', selected && 'is-sel')}
                      onContextMenu={(e) => {
                        e.preventDefault()
                        e.stopPropagation()
                        setDemoCtxMenu({
                          title: st.text,
                          subtitle: st.docTitle || st.by,
                          anchor: { kind: 'point', x: e.clientX, y: e.clientY },
                          mode: 'auto',
                          items: [
                            { id: 'view-detail', label: t('inbox.ctx.viewDetail'), icon: <FileText size={14} aria-hidden />, onSelect: () => { setFocusIdx(idx); setEditId(null) } },
                            { id: 'open-doc', label: t('inbox.ctx.openDoc'), icon: <ExternalLink size={14} aria-hidden />, onSelect: () => go('docs', st.docPath) },
                            ...(!st.undone ? [{ id: 'undo', label: t('common.undo'), icon: <RotateCcw size={14} aria-hidden />, onSelect: () => undoSettled(st.id) }] : []),
                            { kind: 'separator' as const },
                            { id: 'copy-title', label: t('inbox.ctx.copyTitle'), icon: <Copy size={14} aria-hidden />, onSelect: () => { void copyText(st.text).then((ok) => toast(ok ? t('inbox.ctx.copied') : st.text)) } },
                          ],
                        })
                      }}
                    >
                      <button
                        id={`inbox-settled-${st.id}`}
                        type="button"
                        role="option"
                        aria-selected={selected}
                        className={cx('inbox-qrow', selected && 'is-sel')}
                        onClick={() => { setFocusIdx(idx); setEditId(null) }}
                      >
                        <div className="inbox-qrow-eyebrow">
                          <span className="inbox-qrow-eyebrow-l">
                            <span className={cx('inbox-qrow-outcome', st.undone ? 'is-muted' : 'is-ok')}>
                              {t(st.undone ? 'today.settled.undone' : 'inbox.completed.outcome.done')}
                            </span>
                            <span className="inbox-qrow-source">{st.docTitle || st.by}</span>
                          </span>
                          <span className="inbox-qrow-time">{relTime(st.at, lang)}</span>
                        </div>
                        <div className="inbox-qrow-title clamp-2">{st.text}</div>
                      </button>
                    </div>
                  )
                })
              )
            ) : flat.length === 0 ? (
              <p className="inbox-rail-empty">{t('inbox.filterEmpty')}</p>
            ) : groups.filter((g) => g.items.length).map((g) => (
              <div key={g.key} className="inbox-qgroup">
                <div className="inbox-qgroup-h">
                  <span>{t(`inbox.group.${g.key}`)}</span>
                  <span className="inbox-count">{g.items.length}</span>
                </div>
                {g.items.map((it) => {
                  const selected = it.id === focusedId
                  const eligible = isBatchEligibleDemo(it)
                  const checked = eligible && selectedDemoIds.has(it.id)
                  const agentName = agents.find((a) => a.id === it.agentId)?.name ?? t('common.agent')
                  const isBlocking = it.urgency === 'blocking'
                  const tone: MobileCardTone =
                    isBlocking ? 'terra'
                    : it.kind === 'confirm' ? 'ok'
                    : it.kind === 'proposal' ? 'agent'
                    : 'ok'
                  const sourceText = it.diff?.doc || agentName
                  return (
                    <div
                      key={it.id}
                      className={cx('inbox-qrow-wrap', selected && 'is-sel', checked && 'is-checked', isBlocking && 'is-blocking')}
                      onContextMenu={(e) => {
                        e.preventDefault()
                        e.stopPropagation()
                        setDemoCtxMenu({
                          title: it.title,
                          subtitle: sourceText,
                          anchor: { kind: 'point', x: e.clientX, y: e.clientY },
                          mode: 'auto',
                          items: buildDemoItemMenu(it, () => { setFocusIdx(flat.findIndex((x) => x.id === it.id)); setEditId(null) }),
                        })
                      }}
                    >
                      {demoBatchActive && (
                        <span className="inbox-qrow-check" onClick={(e) => e.stopPropagation()}>
                          {eligible ? (
                            <Check_
                              checked={checked}
                              onChange={() => toggleDemoSelect(it.id)}
                              label={t('inbox.batch.selectItem', { title: it.title })}
                            />
                          ) : (
                            <span className="inbox-qrow-check-na" aria-hidden>·</span>
                          )}
                        </span>
                      )}
                      <button id={`inbox-item-${it.id}`} type="button" role="option" aria-selected={selected}
                        className={cx('inbox-qrow', selected && 'is-sel', isBlocking && 'is-blocking')}
                        onClick={() => { setFocusIdx(flat.findIndex((x) => x.id === it.id)); setEditId(null) }}>
                        <div className="inbox-qrow-eyebrow">
                          <span className="inbox-qrow-eyebrow-l">
                            <span className={cx('inbox-qrow-dot-s', `is-${tone}`)} aria-hidden />
                            <span className={cx('inbox-qrow-type', isBlocking && 'is-blocking')}>{t(`inbox.kind.${it.kind}`)}</span>
                            {sourceText && (
                              <>
                                <span className="inbox-qrow-sep" aria-hidden>·</span>
                                <span className="inbox-qrow-source">{sourceText}</span>
                              </>
                            )}
                          </span>
                          <span className="inbox-qrow-time">{relTime(it.createdAt, lang)}</span>
                        </div>
                        <div className="inbox-qrow-title clamp-2">{it.title}</div>
                      </button>
                      <button
                        type="button"
                        className="inbox-qrow-more"
                        aria-label={`${it.title} · ${t('common.more')}`}
                        title={t('common.more')}
                        onClick={(e) => {
                          e.stopPropagation()
                          const r = e.currentTarget.getBoundingClientRect()
                          setDemoCtxMenu({
                            title: it.title,
                            subtitle: sourceText,
                            anchor: { kind: 'rect', rect: { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height } },
                            mode: 'auto',
                            items: buildDemoItemMenu(it, () => { setFocusIdx(flat.findIndex((x) => x.id === it.id)); setEditId(null) }),
                          })
                        }}
                      >
                        <MoreHorizontal size={14} aria-hidden />
                      </button>
                    </div>
                  )
                })}
              </div>
            ))}
          </div>

          <div className="inbox-rail-foot">
            <div className="inbox-rail-foot-bar">
              <div className="inbox-kbd-wrap">
                <button type="button" className={cx('inbox-kbd-toggle', showKeys && 'is-open')} aria-expanded={showKeys} onClick={() => setShowKeys(!showKeys)}>
                  <Keyboard size={13} aria-hidden />
                  <span>{t('inbox.kbd.short')}</span>
                </button>
                {showKeys && (
                  <div className="inbox-kbd-pop kbd-show" role="note" aria-label={t('inbox.kbd.label')}>
                    <div className="inbox-kbd-row"><span>{t('inbox.kbd.move')}</span><span className="inbox-kbd-keys"><Kbd className="kbd-always">J</Kbd><Kbd className="kbd-always">K</Kbd></span></div>
                    <div className="inbox-kbd-row"><span>{t('inbox.kbd.select')}</span><span className="inbox-kbd-keys"><Kbd className="kbd-always">X</Kbd></span></div>
                    <div className="inbox-kbd-row"><span>{t('inbox.kbd.approve')}</span><span className="inbox-kbd-keys"><Kbd className="kbd-always">A</Kbd></span></div>
                    <div className="inbox-kbd-row"><span>{t('inbox.kbd.reject')}</span><span className="inbox-kbd-keys"><Kbd className="kbd-always">⌫</Kbd></span></div>
                    <div className="inbox-kbd-row"><span>{t('inbox.kbd.edit')}</span><span className="inbox-kbd-keys"><Kbd className="kbd-always">E</Kbd></span></div>
                    <div className="inbox-kbd-row"><span>{t('inbox.kbd.snooze')}</span><span className="inbox-kbd-keys"><Kbd className="kbd-always">H</Kbd></span></div>
                    <div className="inbox-kbd-row"><span>{t('inbox.kbd.expand')}</span><span className="inbox-kbd-keys"><Kbd className="kbd-always">Enter</Kbd></span></div>
                    <div className="inbox-kbd-row"><span>{t('inbox.kbd.help')}</span><span className="inbox-kbd-keys"><Kbd className="kbd-always">?</Kbd></span></div>
                    <div className="inbox-kbd-row"><span>{t('inbox.kbd.clear')}</span><span className="inbox-kbd-keys"><Kbd className="kbd-always">Esc</Kbd></span></div>
                  </div>
                )}
              </div>
              {demoView === 'active' && eligibleDemoIds.length > 0 && (
                <button
                  type="button"
                  className={cx('inbox-batch-toggle', demoBatchActive && 'is-on')}
                  onClick={() => {
                    setDemoBatchMode((prev) => {
                      if (prev) setSelectedDemoIds(new Set())
                      return !prev
                    })
                  }}
                >
                  {demoBatchActive ? t('inbox.batch.done') : t('inbox.batch.toggle')}
                </button>
              )}
            </div>
          </div>
        </aside>

        <section className="inbox-stage" aria-label={(isCompletedDemo ? focusedSettled?.text : focusedItem?.title) ?? t('inbox.listLabel')}>
          {!isCompletedDemo && selectedDemoIds.size > 0 && (
            <BatchBar
              count={selectedDemoIds.size}
              busy={null}
              onApprove={() => runDemoBatch('approve')}
              onDismiss={() => runDemoBatch('reject')}
              onClear={() => setSelectedDemoIds(new Set())}
              t={t}
            />
          )}
          <div className="inbox-stage-inner">
            {isCompletedDemo ? (
              focusedSettled ? (
                <Card>
                  <div className="stack gap-3">
                    <div className="row between gap-2">
                      <span className="faint" style={{ fontSize: 'var(--fs-xs)' }}>
                        {t('today.settled.line', { by: focusedSettled.by, doc: focusedSettled.docTitle })} · {relTime(focusedSettled.at, lang)}
                      </span>
                      <span className={cx('inbox-done-pill', focusedSettled.undone ? 'is-muted' : 'is-ok')}>
                        {t(focusedSettled.undone ? 'today.settled.undone' : 'inbox.completed.outcome.done')}
                      </span>
                    </div>
                    <h3 className="ext-title">{focusedSettled.text}</h3>
                    <div className="row gap-2">
                      <Button size="sm" variant="secondary" onClick={() => openDocQuickPreview({ path: focusedSettled.docPath, title: focusedSettled.docTitle })}>
                        {t('inbox.extract.acceptance.openDoc', { title: focusedSettled.docTitle })}
                      </Button>
                      {!focusedSettled.undone && (
                        <Button size="sm" variant="ghost" onClick={() => undoSettled(focusedSettled.id)}>
                          {t('common.undo')}
                        </Button>
                      )}
                    </div>
                  </div>
                </Card>
              ) : (
                <EmptyState icon={InboxIcon} title={t('inbox.completed.emptyTitle')} body={t('inbox.completed.emptyBody')} />
              )
            ) : editItem ? (
              <Card>
                <div className="stack gap-4">
                  <div className="row between gap-2">
                    <h3>{title}</h3>
                    <IconButton icon={X} label={t('common.close')} onClick={() => setEditId(null)} />
                  </div>
                  <EditForm key={editItem.id} item={editItem} onClose={() => setEditId(null)} />
                </div>
              </Card>
            ) : !focusedItem ? (
              <EmptyState icon={InboxIcon} title={t('inbox.filterEmpty')} body={t('inbox.filterEmptyBody')}
                action={<Button onClick={() => setFilter('all')}>{t('inbox.showAll')}</Button>} />
            ) : (
              <ProposalCard
                key={focusedItem.id}
                item={focusedItem}
                focused
                emphasis
                onOpen={() => setEditId(focusedItem.id)}
                selection={isBatchEligibleDemo(focusedItem) ? {
                  eligible: true,
                  checked: selectedDemoIds.has(focusedItem.id),
                  onToggle: () => toggleDemoSelect(focusedItem.id),
                } : undefined}
              />
            )}
          </div>
        </section>
        {demoCtxMenuEl}
      </div>
    )
  }

  /* Mobile / Tablet stacked list */
  const list = (
    <>
      <div className="inbox-head">
        <div className="row gap-3" style={{ justifyContent: 'space-between' }}>
          <strong className="inbox-progress-text">{t('inbox.progress', { done, total: totalCount })}</strong>
        </div>
        <div aria-label={t('inbox.progressLabel')}><Progress value={done / Math.max(1, totalCount)} /></div>
        <div className="inbox-filter">
          <Segmented<Filter> label={t('inbox.filter.label')} value={filter} onChange={(f) => { setFilter(f); setFocusIdx(0) }}
            options={demoFilterTabs.map((tab) => ({ value: tab.id, label: tab.label }))} />
        </div>
        {!isCompletedDemo && eligibleDemoIds.length > 0 && (
          <div className="inbox-batch-head">
            <button type="button" className="inbox-batch-select-all" onClick={selectAllDemoLowRisk}>
              {t('inbox.batch.selectLowRisk', { n: eligibleDemoIds.length })}
            </button>
          </div>
        )}
      </div>

      {!isCompletedDemo && selectedDemoIds.size > 0 && (
        <BatchBar
          count={selectedDemoIds.size}
          busy={null}
          onApprove={() => runDemoBatch('approve')}
          onDismiss={() => runDemoBatch('reject')}
          onClear={() => setSelectedDemoIds(new Set())}
          t={t}
        />
      )}

      {isCompletedDemo ? (
        settled.length === 0 ? (
          <EmptyState icon={InboxIcon} title={t('inbox.completed.emptyTitle')} body={t('inbox.completed.emptyBody')} />
        ) : (
          <div className="stack gap-3" aria-label={t('inbox.live.filter.completed')}>
            {settled.map((st) => (
              <Card key={st.id}>
                <div className="stack gap-2">
                  <div className="row between gap-2">
                    <span className="faint" style={{ fontSize: 'var(--fs-xs)' }}>
                      {t('today.settled.line', { by: st.by, doc: st.docTitle })} · {relTime(st.at, lang)}
                    </span>
                    <span className={cx('inbox-done-pill', st.undone ? 'is-muted' : 'is-ok')}>
                      {t(st.undone ? 'today.settled.undone' : 'inbox.completed.outcome.done')}
                    </span>
                  </div>
                  <strong>{st.text}</strong>
                  <div className="row gap-2">
                    <Button size="sm" variant="secondary" onClick={() => openDocQuickPreview({ path: st.docPath, title: st.docTitle })}>
                      {t('inbox.extract.acceptance.openDoc', { title: st.docTitle })}
                    </Button>
                    {!st.undone && (
                      <Button size="sm" variant="ghost" onClick={() => undoSettled(st.id)}>
                        {t('common.undo')}
                      </Button>
                    )}
                  </div>
                </div>
              </Card>
            ))}
          </div>
        )
      ) : flat.length === 0 ? (
        <EmptyState icon={InboxIcon} title={t('inbox.filterEmpty')} body={t('inbox.filterEmptyBody')}
          action={<Button onClick={() => setFilter('all')}>{t('inbox.showAll')}</Button>} />
      ) : (
        <div className="stack gap-6" aria-label={t('inbox.listLabel')}>
          {groups.filter((g) => g.items.length).map((g) => (
            <section key={g.key} className="stack gap-3" aria-label={t(`inbox.group.${g.key}`)}>
              <h2 className="inbox-group"><span>{t(`inbox.group.${g.key}`)}</span><span className="inbox-count">{g.items.length}</span></h2>
              {g.items.map((it) => (
                <div key={it.id} id={`inbox-item-${it.id}`} className="inbox-item" tabIndex={-1}
                  onClick={() => kbd && setFocusIdx(flat.findIndex((x) => x.id === it.id))}>
                  <ProposalCard
                    item={it}
                    focused={kbd && it.id === focusedId}
                    emphasis={!kbd || it.id === focusedId}
                    onOpen={() => setEditId(it.id)}
                    selection={isBatchEligibleDemo(it) ? {
                      eligible: true,
                      checked: selectedDemoIds.has(it.id),
                      onToggle: () => toggleDemoSelect(it.id),
                    } : undefined}
                  />
                </div>
              ))}
            </section>
          ))}
        </div>
      )}
    </>
  )

  return (
    <div className="page page-narrow">
      {list}
      {editItem && (
        <Overlay open onClose={() => setEditId(null)} title={title}>
          <EditForm key={editItem.id} item={editItem} onClose={() => setEditId(null)} />
        </Overlay>
      )}
    </div>
  )
}

/* ---------- edit / conflict form ---------- */
const CONFLICT_IDS = ['ev_5', 'ev_p1'] as const
const toLocalInput = (s: string) => s.slice(0, 16)
const splitDateTime = (s: string): [string, string] => {
  const [d = '', tm = ''] = s.split('T')
  return [d, tm.slice(0, 5)]
}
const joinDateTime = (d: string, tm: string): string => (d && tm ? `${d}T${tm}` : '')

function EditForm({ item, onClose }: { item: InboxItem; onClose: () => void }) {
  const { events, agents, approve } = useStore()
  const t = useT(); const lang = useLang()
  const uid = useId()
  const att = (item.attachedEvents ?? []).map((id) => events.find((e) => e.id === id)).filter((e): e is CalEvent => !!e)
  const [title, setTitle] = useState(item.title)
  const [times, setTimes] = useState<Record<string, { s: string; e: string }>>(() => Object.fromEntries(att.map((e) => [e.id, { s: toLocalInput(e.start), e: toLocalInput(e.end) }])))
  const [exec, setExec] = useState(() => (agents.find((a) => item.impact.some((x) => x.includes(a.name))) ?? agents.find((a) => a.id === item.agentId))?.id ?? '')

  if (item.kind === 'conflict') {
    const evs = CONFLICT_IDS.map((id) => events.find((e) => e.id === id)).filter((e): e is CalEvent => !!e)
    const moved = (id: string): CalEvent[] | undefined => {
      const event = evs.find((e) => e.id === id)
      if (!event) return
      const start = suggestSlot(toItem(event), events.map(toItem))
      if (!start) return
      const end = new Date(start.getTime() + new Date(event.end).getTime() - new Date(event.start).getTime())
      return evs.map((e) => ({ ...e, ...(e.id === id ? { start: localIso(start), end: localIso(end), by: 'human' as const } : {}), status: 'confirmed', conflictWith: undefined }))
    }
    const keepLab = moved(CONFLICT_IDS[1]), keepSync = moved(CONFLICT_IDS[0])
    const choose = (updates: CalEvent[]) => { approve(item.id, { events: updates }); onClose() }
    return (
      <div className="stack gap-4">
        <p className="muted" style={{ fontSize: 'var(--fs-sm)' }}>{t('inbox.conflict.intro')}</p>
        <div className="stack gap-2">
          {evs.map((e) => (
            <div key={e.id} className={cx('inbox-conflict-ev', e.status === 'pending' && 'is-pending')}>
              <div className="row gap-2 wrap"><strong>{e.title}</strong><span className="faint" style={{ fontSize: 'var(--fs-xs)' }}>{t(e.status === 'pending' ? 'inbox.conflict.pending' : 'inbox.conflict.confirmed')}</span></div>
              <div className="faint" style={{ fontSize: 'var(--fs-sm)' }}>{dayLabel(e.start, lang)} {clock(e.start)}–{clock(e.end)}</div>
            </div>
          ))}
        </div>
        <div className="stack gap-2" role="group" aria-label={t('inbox.conflict.title')}>
          <Button block disabled={!keepLab} onClick={() => keepLab && choose(keepLab)}>{t('inbox.conflict.keepLab')}{keepLab && <span className="faint"> · {clock(keepLab[1].start)}</span>}</Button>
          <Button block disabled={!keepSync} onClick={() => keepSync && choose(keepSync)}>{t('inbox.conflict.keepSync')}{keepSync && <span className="faint"> · {clock(keepSync[0].start)}</span>}</Button>
          <Button block onClick={() => choose(evs.map((e) => ({ ...e, status: 'confirmed' })))}>{t('inbox.conflict.keepBoth')}</Button>
        </div>
        <Button variant="ghost" block onClick={onClose}>{t('common.cancel')}</Button>
      </div>
    )
  }

  const badTime = att.some((e) => { const x = times[e.id]; return !x || !x.s || !x.e || x.e <= x.s })
  const valid = title.trim().length > 0 && !badTime
  return (
    <form className="stack gap-4" onSubmit={(ev) => {
      ev.preventDefault(); if (!valid) return
      approve(item.id, { edited: true, title, agentId: exec, events: att.map((e) => ({ ...e, ...(att.length === 1 ? { title: title.trim() } : {}), start: times[e.id].s + ':00', end: times[e.id].e + ':00', status: 'confirmed', by: 'human' })) })
      onClose()
    }}>
      <div>
        <label className="field-label" htmlFor={`${uid}-title`}>{t('inbox.edit.titleField')}</label>
        <input id={`${uid}-title`} className="input" value={title} onChange={(e) => setTitle(e.target.value)} data-autofocus />
      </div>

      <div>
        <div className="field-label">{t('inbox.edit.impact')}</div>
        <ul className="pc-impact">{item.impact.slice(0, 4).map((x, i) => <li key={i}>{x}</li>)}</ul>
      </div>

      {att.length > 0 && (
        <fieldset className="inbox-fieldset">
          <legend className="field-label">{t('inbox.edit.when')}</legend>
          {att.map((e) => {
            const [sd, st] = splitDateTime(times[e.id]?.s ?? '')
            const [ed, et] = splitDateTime(times[e.id]?.e ?? '')
            const setPart = (key: 's' | 'e', d: string, tm: string) =>
              setTimes((p) => ({ ...p, [e.id]: { ...p[e.id], [key]: joinDateTime(d, tm) } }))
            return (
              <div key={e.id} className="inbox-times">
                <div>
                  <label className="field-hint" htmlFor={`${uid}-${e.id}-sd`}>{t('inbox.edit.start', { title: e.title })}</label>
                  <div className="inbox-dt-pair">
                    <DateField
                      id={`${uid}-${e.id}-sd`}
                      value={sd}
                      clearable={false}
                      ariaLabel={t('inbox.edit.start', { title: e.title })}
                      sheetTitle={t('inbox.edit.start', { title: e.title })}
                      onChange={(d) => setPart('s', d, st || '09:00')}
                    />
                    <TimeField
                      id={`${uid}-${e.id}-st`}
                      value={st}
                      stepMinutes={15}
                      ariaLabel={t('inbox.edit.start', { title: e.title })}
                      sheetTitle={t('inbox.edit.start', { title: e.title })}
                      onChange={(tm) => setPart('s', sd, tm)}
                    />
                  </div>
                </div>
                <div>
                  <label className="field-hint" htmlFor={`${uid}-${e.id}-ed`}>{t('inbox.edit.end', { title: e.title })}</label>
                  <div className="inbox-dt-pair">
                    <DateField
                      id={`${uid}-${e.id}-ed`}
                      value={ed}
                      clearable={false}
                      ariaLabel={t('inbox.edit.end', { title: e.title })}
                      sheetTitle={t('inbox.edit.end', { title: e.title })}
                      onChange={(d) => setPart('e', d, et || '10:00')}
                    />
                    <TimeField
                      id={`${uid}-${e.id}-et`}
                      value={et}
                      stepMinutes={15}
                      ariaLabel={t('inbox.edit.end', { title: e.title })}
                      sheetTitle={t('inbox.edit.end', { title: e.title })}
                      onChange={(tm) => setPart('e', ed, tm)}
                    />
                  </div>
                </div>
              </div>
            )
          })}
          {badTime && <p className="inbox-error" role="alert">{t('inbox.edit.badTime')}</p>}
        </fieldset>
      )}

      <div>
        <label className="field-label" htmlFor={`${uid}-exec`}>{t('inbox.edit.executor')}</label>
        <SelectField
          id={`${uid}-exec`}
          value={exec}
          ariaLabel={t('inbox.edit.executor')}
          sheetTitle={t('inbox.edit.executor')}
          options={agents.filter((a) => a.state !== 'offline').map((a) => ({ value: a.id, label: a.name }))}
          onChange={setExec}
        />
      </div>

      <div className="inbox-form-actions">
        <Button type="submit" variant="primary" disabled={!valid}>{t('inbox.edit.apply')}</Button>
        <Button type="button" variant="ghost" onClick={onClose}>{t('common.cancel')}</Button>
      </div>
    </form>
  )
}

/* ---------- the "done" moment ---------- */
function Done({ count, go }: { count: number; go: PageProps['go'] }) {
  const t = useT()
  return (
    <div className="page page-narrow">
      <div className="inbox-done" role="status">
        <svg className="inbox-done-mark" viewBox="0 0 64 64" width="72" height="72" aria-hidden>
          <circle cx="32" cy="32" r="29" className="inbox-done-ring" />
          <path d="M20 33.5 28.5 42 44.5 24" className="inbox-done-tick" />
        </svg>
        <h2>{t('inbox.done.title')}</h2>
        <p className="muted">{count > 0 ? t('inbox.done.summary', { n: count }) : t('inbox.done.none')}</p>
        <p className="faint inbox-done-note">{t('inbox.done.note')}</p>
        <Button variant="primary" onClick={() => go('today')}>{t('inbox.done.cta')}</Button>
      </div>
    </div>
  )
}
