/**
 * Extraction cards for the live inbox (design §9): document/todo candidates, task proposals and delivery
 * acceptances. One card = one decision; the section only appears when the hub really returned something.
 *
 * De-noise (DESIGN.md §5.1): cards are the only framed surfaces, everything inside is text + thin rules;
 * the diff is a grey rule + monospace lines, not a nested box; purple is reserved for the agent-write mark.
 */
import { Component, createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ErrorInfo, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react'
import { MarkdownDelegateProvider } from '@deepseek-ai/dsh-client-ui-primitives'
import { AlertTriangle, BellRing, BookmarkCheck, BookmarkPlus, CheckSquare, Clock, ExternalLink, FileCode2, FileText, Folder, Globe, Image as ImageIcon, Loader2, Lock, MessageSquare, PauseCircle, Pencil, Quote, RefreshCw, Square, XCircle } from 'lucide-react'
import { ChevronDown } from '../../ui/icons'
import { useLang, useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { relTime } from '../../lib/format'
import { openExternal } from '../../lib/native'
import { AutoGrowTextarea, BotAvatar, Button, Card, Check_, SelectField, Skeleton, cx, isQuietCatAgent } from '../../ui'
import {
  acceptanceTurnStateOf, canAutoAccept, candidateCardsOf, clearAcceptanceAcrossSurfaces, confidenceTier, decideAcceptance, decideCandidate, decideProposal, decideSessionConfirmation,
  diffRows, docPatchPayloadOf, errorCodeOf, failedTaskCandidatesOf, getCandidate, isAcceptanceActiveForUser, isAcceptanceWaitingAgent, proposalTargetView, retryAcceptance, retryCandidate, sideEffectTone, shortId, syncAcceptanceFileToDoc, taskCandidatesOf, taskPayloadOf, todoPayloadOf, useExtractionInbox,
  visibleDedupeHits,
  type Acceptance, type AcceptanceDocLink, type AcceptanceFileLink, type AcceptanceImage, type Candidate, type CandidateDetail, type CandidateDiff, type ExtractionInboxData,
  type Proposal, type ProposalDecisionBody, type SessionConfirmation,
} from '../../lib/api/extraction'
import { stopSessionHuman } from '../../lib/api/sessionLease'
import { fetchAttachmentBlobUrl } from '../../lib/api/attachments'
import { docBackend } from '../../lib/api'
import { isApiError } from '../../lib/api/client'
import { isPathWithinRoot, normalizeProjectDocPath, pickDeepestProject, tryNormalizeProjectPath } from '../../lib/api/projects'
import { projectDirOf } from '../../lib/docTree'
import { wireAgentId } from '../../lib/api/mappers'
import { collectProjectBotIds, isDeviceExecutionAgent } from '../chat/botUi'
import { permissionEngineOf, permissionView } from '../chat/permissionLabel'
import { FileTypeIcon } from '../inspector/fileIcons'
import { baseName } from '../inspector/model'
import { openFileKey } from '../inspector/useInspector'
import { fetchDeviceImageBlobUrl, fetchSessionFileBytes } from '../inspector/viewers/fileLoader'
import { openDocQuickPreview } from '../docs/docQuickPreview'
import {
  buildSyncToDocsBody,
  buildSyncToDocsTarget,
  classifyAcceptanceLiveness,
  formatElapsedCompact,
  partitionAcceptanceDocs,
} from './acceptanceCollabModel'
import { DiffSnapshotBlock } from './DiffSnapshotBlock'
import { CancelTicketModal } from './CancelTicketModal'
import { requestOpenSessionDiff } from '../chat/sessionLeaseModel'
import { docSync } from '../live/docSync'
import { useLiveAgents, useLiveDevices, useLiveProjects, useLiveSessions, useLiveTasks } from '../live/useLive'
import { errText, formatBytes } from '../live/errors'
import { ModelEffortPicker, type ModelEffortValue } from '../ModelEffortPicker'
import { Rich } from '../orca-chat/OrcaRichText'
import { PlainTextWithLinks } from '../chat/PlainTextWithLinks'
import { docPathFromHref, workerSessionFromHref } from '../chat/wikilinks'
import { openWorkerDrawer } from '../../lib/api/reports'
import { isHtmlDocPath } from '../../pages/docs/docMedia'
import { orderAcceptanceRepliesForMobile, orderAttachmentsNewestFirst } from '../../pages/inbox/mobileInboxModel'
import './extraction.css'

const MAX_EPOCH_MS = 8.64e15

/** Safe relative timestamp formatter: never throws `RangeError` on NaN, Infinity, or out-of-range epoch values. */
export function safeRelTime(value: number | string | null | undefined, lang: 'zh' | 'en'): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0 || Math.abs(value) > MAX_EPOCH_MS) return ''
    const d = new Date(value)
    return Number.isNaN(d.getTime()) ? '' : relTime(d.toISOString(), lang)
  }
  const s = value.trim()
  if (!s) return ''
  const d = new Date(s)
  return Number.isNaN(d.getTime()) ? '' : relTime(d.toISOString(), lang)
}

/** Strict http(s) URL sanitizer so malformed `javascript:` / `data:` links can never render as clickable hrefs. */
export function safeExternalHref(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  try {
    const u = new URL(trimmed)
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !u.hostname) return null
    if (u.username || u.password) return null
    return u.href
  } catch {
    return null
  }
}

export function ExtractionSection({ data, refresh, onOpenSession, onOpenProject, onOpenDoc, onPreviewDoc, onOpenFile, onOpenLink, onPreviewImage, activeFileKey, selectedIds, onToggleSelect, isEligible }: {
  data: ExtractionInboxData
  refresh: () => Promise<void>
  onOpenSession?: (sessionId: string) => void
  onOpenProject?: (projectId: string) => void
  onOpenDoc?: (docPath: string) => void
  onPreviewDoc?: (doc: AcceptanceDocLink) => void
  onOpenFile?: (file: AcceptanceFileLink) => void
  onOpenLink?: (url: string) => void
  onPreviewImage?: (image: AcceptanceImage, resolvedSrc?: string) => void
  activeFileKey?: string | null
  selectedIds?: ReadonlySet<string>
  onToggleSelect?: (candidateId: string) => void
  isEligible?: (c: Candidate) => boolean
}) {
  const t = useT()
  const candidates = candidateCardsOf(data)
  const taskCandidates = taskCandidatesOf(data)
  const failedTaskCandidates = failedTaskCandidatesOf(data)
  const confirmations = data.confirmations ?? []
  const blockers = data.acceptances.filter((a) => a.cardKind === 'blocker' && isAcceptanceActiveForUser(a))
  const acceptances = data.acceptances.filter((a) => a.cardKind !== 'blocker' && isAcceptanceActiveForUser(a))
  const waitingAcceptances = data.acceptances.filter((a) => isAcceptanceWaitingAgent(a))
  // An approved proposal whose dispatch failed leaves the pending list (status=approved) but must keep its explanation:
  // remember it here so the poll cannot make the failure disappear silently.
  const [dispatchNotices, setDispatchNotices] = useState<{ id: string; title: string; code: string }[]>([])
  const lingering = dispatchNotices.filter((n) => !data.proposals.some((p) => p.id === n.id))
  const sourceCount = candidates.length + taskCandidates.length + failedTaskCandidates.length + data.proposals.length + confirmations.length + lingering.length
  const count = sourceCount + blockers.length + acceptances.length + waitingAcceptances.length
  if (count === 0) return null
  const ackNotice = (id: string): void => {
    setDispatchNotices((list) => list.filter((n) => n.id !== id))
    void refresh()
  }
  const noteDispatchFailure = (p: Proposal, code: string): void => {
    setDispatchNotices((list) => (list.some((n) => n.id === p.id) ? list : [...list, { id: p.id, title: p.title, code }]))
  }
  return (
    <section className="ext-section" aria-label={t('inbox.extract.section')}>
      {blockers.length > 0 && (
        <ExtGroup title={t('inbox.extract.group.blockers')} count={blockers.length}>
          {blockers.map((a) => (
            <div key={a.id} id={`live-inbox-acc:${a.id}`} tabIndex={-1}>
              <AcceptanceCard
                acceptance={a}
                onChanged={refresh}
                onOpenProject={onOpenProject}
                onOpenSession={onOpenSession}
                onOpenDoc={onOpenDoc}
                onPreviewDoc={onPreviewDoc}
                onOpenFile={onOpenFile}
                onOpenLink={onOpenLink}
                onPreviewImage={onPreviewImage}
                activeFileKey={activeFileKey}
                emphasized
              />
            </div>
          ))}
        </ExtGroup>
      )}
      {acceptances.length > 0 && (
        <ExtGroup title={t('inbox.extract.group.acceptances')} count={acceptances.length}>
          {acceptances.map((a) => (
            <div key={a.id} id={`live-inbox-acc:${a.id}`} tabIndex={-1}>
              <AcceptanceCard
                acceptance={a}
                onChanged={refresh}
                onOpenProject={onOpenProject}
                onOpenSession={onOpenSession}
                onOpenDoc={onOpenDoc}
                onPreviewDoc={onPreviewDoc}
                onOpenFile={onOpenFile}
                onOpenLink={onOpenLink}
                onPreviewImage={onPreviewImage}
                activeFileKey={activeFileKey}
                emphasized
              />
            </div>
          ))}
        </ExtGroup>
      )}
      {waitingAcceptances.length > 0 && (
        <ExtGroup title={t('inbox.extract.acceptance.waitingAgentSection')} count={waitingAcceptances.length}>
          {waitingAcceptances.map((a) => (
            <div key={a.id} id={`live-inbox-acc:${a.id}`} tabIndex={-1}>
              <AcceptanceCard
                acceptance={a}
                onChanged={refresh}
                onOpenProject={onOpenProject}
                onOpenSession={onOpenSession}
                onOpenDoc={onOpenDoc}
                onPreviewDoc={onPreviewDoc}
                onOpenFile={onOpenFile}
                onOpenLink={onOpenLink}
                onPreviewImage={onPreviewImage}
                activeFileKey={activeFileKey}
              />
            </div>
          ))}
        </ExtGroup>
      )}
      {sourceCount > 0 && (
        <div className="ext-section-head">
          <div className="row gap-2" style={{ alignItems: 'baseline' }}>
            <h2>{t('inbox.extract.section')}</h2>
            <span className="inbox-count">{t('inbox.extract.count', { n: sourceCount })}</span>
          </div>
          <p className="ext-sub">{t('inbox.extract.sub')}</p>
        </div>
      )}
      {confirmations.length > 0 && (
        <ExtGroup title={t('inbox.extract.group.confirmations')} count={confirmations.length}>
          {confirmations.map((c) => (
            <div key={c.id} id={`live-inbox-conf:${c.id}`} tabIndex={-1}>
              <SessionConfirmCard confirmation={c} onChanged={refresh} onOpenSession={onOpenSession} />
            </div>
          ))}
        </ExtGroup>
      )}
      {(data.proposals.length > 0 || lingering.length > 0) && (
        <ExtGroup title={t('inbox.extract.group.proposals')} count={data.proposals.length + lingering.length}>
          <ProposalLiveProvider>
            {data.proposals.map((p) => <div key={p.id} id={`live-inbox-prop:${p.id}`} tabIndex={-1}><TaskProposalCard proposal={p} onChanged={refresh} onDispatchFailed={noteDispatchFailure} /></div>)}
          </ProposalLiveProvider>
          {lingering.map((n) => (
            <Card as="article" key={n.id} className="ext-card" aria-label={n.title}>
              <div className="ext-meta"><span className="ext-kind">{t('inbox.extract.group.proposals')}</span></div>
              <h3 className="ext-title">{n.title}</h3>
              <p className="ext-warn" role="status">{t('inbox.extract.proposal.dispatchFailed', { code: n.code })}</p>
              <div className="ext-actions">
                <Button size="sm" variant="ghost" onClick={() => ackNotice(n.id)}>{t('inbox.extract.proposal.dispatchAck')}</Button>
              </div>
            </Card>
          ))}
        </ExtGroup>
      )}
      {candidates.length > 0 && (
        <ExtGroup title={t('inbox.extract.group.candidates')} count={candidates.length}>
          {candidates.map((c) => {
            const eligible = isEligible ? isEligible(c) : false
            return (
              <div key={c.id} id={`live-inbox-cand:${c.id}`} tabIndex={-1}>
                <CandidateCard
                  candidate={c}
                  onChanged={refresh}
                  selection={eligible && onToggleSelect ? {
                    eligible: true,
                    checked: selectedIds?.has(`cand:${c.id}`) ?? false,
                    onToggle: () => onToggleSelect(`cand:${c.id}`),
                  } : undefined}
                />
              </div>
            )
          })}
        </ExtGroup>
      )}
      {failedTaskCandidates.length > 0 && (
        <ExtGroup title={t('inbox.extract.group.failedTasks')} count={failedTaskCandidates.length}>
          {failedTaskCandidates.map((c) => <div key={c.id} id={`live-inbox-cand:${c.id}`} tabIndex={-1}><FailedTaskCandidateCard candidate={c} onChanged={refresh} /></div>)}
        </ExtGroup>
      )}
      {taskCandidates.length > 0 && (
        <Card as="article" className="ext-card" aria-label={t('inbox.extract.group.taskCandidates')}>
          <div className="ext-meta"><span className="ext-kind">{t('inbox.extract.group.taskCandidates')}</span><span className="inbox-count">{taskCandidates.length}</span></div>
          <p className="ext-sub">{t('inbox.extract.taskPending')}</p>
          <ul className="ext-list">
            {taskCandidates.map((c) => <li key={c.id}>{c.title}</li>)}
          </ul>
        </Card>
      )}
    </section>
  )
}

function ExtGroup({ title, count, children }: { title: string; count: number; children: ReactNode }) {
  return (
    <section className="ext-group" aria-label={title}>
      <h3 className="ext-group-h"><span>{title}</span><span className="inbox-count">{count}</span></h3>
      <div className="ext-group-list">{children}</div>
    </section>
  )
}

/* ---------------- document patch / todo candidate ---------------- */
function stripHeadingHashes(section?: string): string {
  return (section ?? '').replace(/^#+\s*/, '').trim()
}

function cleanPreviewMarkdown(text: string): string {
  const trimmed = text.trim()
  if (/^[-*+]\s+/.test(trimmed)) return trimmed.replace(/^[-*+]\s+/, '')
  return trimmed
}

export function CandidateCard({ candidate, onChanged, onOpenDoc, onSnooze, emphasized, stickyDock, selection }: {
  candidate: Candidate
  onChanged: () => Promise<void>
  onOpenDoc?: (path: string) => void
  onSnooze?: () => void
  emphasized?: boolean
  stickyDock?: boolean
  selection?: { eligible: boolean; checked: boolean; onToggle: () => void }
}) {
  const t = useT(), lang = useLang()
  const { toast } = useStore()
  const liveProjects = useLiveProjects({ status: 'active', includeStats: false })
  const [detail, setDetail] = useState<CandidateDetail | null>(null)
  const [detailLoading, setDetailLoading] = useState(true)
  const [detailError, setDetailError] = useState<string | null>(null)
  const [busy, setBusy] = useState<'approve' | 'reject' | 'retry' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [ignoring, setIgnoring] = useState(false)
  const [reason, setReason] = useState('')
  const [showReasoning, setShowReasoning] = useState(false)
  const [editing, setEditing] = useState(false)
  const [editTodoText, setEditTodoText] = useState('')
  const [editTodoDue, setEditTodoDue] = useState('')
  const [editTodoPrio, setEditTodoPrio] = useState<'' | 'high' | 'medium' | 'low'>('')
  const [editTodoProject, setEditTodoProject] = useState('')
  const [editTargetPath, setEditTargetPath] = useState('')
  const [editDocContent, setEditDocContent] = useState('')
  const detailReqRef = useRef(0)

  const loadDetail = async (): Promise<void> => {
    const req = ++detailReqRef.current
    setDetailLoading(true); setDetailError(null)
    try {
      const d = await getCandidate(candidate.id)
      if (req === detailReqRef.current) setDetail(d)
    } catch (e) {
      if (req === detailReqRef.current) setDetailError(errorCodeOf(e))
    } finally {
      if (req === detailReqRef.current) setDetailLoading(false)
    }
  }
  useEffect(() => {
    const req = ++detailReqRef.current
    setDetailLoading(true); setDetailError(null); setDetail(null)
    setIgnoring(false); setReason(''); setError(null); setShowReasoning(false); setEditing(false)
    void getCandidate(candidate.id)
      .then((d) => { if (req === detailReqRef.current) setDetail(d) })
      .catch((e: unknown) => { if (req === detailReqRef.current) setDetailError(errorCodeOf(e)) })
      .finally(() => { if (req === detailReqRef.current) setDetailLoading(false) })
    return () => { detailReqRef.current++ }
  }, [candidate.id])

  const doc = docPatchPayloadOf(candidate.payload)
  const todo = todoPayloadOf(candidate.payload)
  const payloadKnown = doc !== undefined || todo !== undefined
  const target = doc?.target ?? todo?.target

  const beginEdit = () => {
    if (todo) {
      setEditTodoText(todo.line.text)
      setEditTodoDue(todo.line.due ?? '')
      setEditTodoPrio(todo.line.prio ?? '')
      setEditTodoProject(todo.line.project ?? '')
      setEditTargetPath(todo.target.path)
    } else if (doc) {
      setEditTargetPath(doc.target.path)
      setEditDocContent(doc.patch.text ?? '')
    }
    setEditing(true)
  }

  const buildEditedPayload = (): Record<string, unknown> | undefined => {
    if (!editing) return undefined
    const raw = (candidate.payload && typeof candidate.payload === 'object' ? candidate.payload : {}) as Record<string, unknown>
    if (todo) {
      const nextText = editTodoText.trim() || todo.line.text
      const nextPath = editTargetPath.trim() || todo.target.path
      return {
        ...raw,
        target: { ...todo.target, path: nextPath },
        line: {
          ...todo.line,
          text: nextText,
          ...(editTodoDue.trim() ? { due: editTodoDue.trim() } : { due: undefined }),
          ...(editTodoPrio ? { prio: editTodoPrio } : { prio: undefined }),
          ...(editTodoProject.trim() ? { project: editTodoProject.trim() } : { project: undefined }),
        },
      }
    }
    if (doc) {
      const nextPath = editTargetPath.trim() || doc.target.path
      const nextPatch = { ...doc.patch, text: editDocContent }
      return {
        ...raw,
        target: { ...doc.target, path: nextPath },
        patch: nextPatch,
      }
    }
    return undefined
  }
  const why = doc?.why ?? todo?.why ?? ''
  const tier = confidenceTier(Number.isFinite(candidate.confidence) ? candidate.confidence : 0)
  const hits = visibleDedupeHits(candidate.dedupe)
  const evidence = Array.isArray(candidate.evidence) ? candidate.evidence : []
  const quote = evidence[0]?.quote
  const occurredAt = evidence[0]?.occurredAt
  const createdRel = safeRelTime(candidate.createdAt, lang)
  const occurredRel = safeRelTime(occurredAt, lang)
  const isLowRiskAppend = candidate.status === 'pending' && (
    candidate.kind === 'todo'
    || (candidate.kind === 'doc_patch' && doc?.patch.op === 'append' && !doc.target.create)
  )
  const hasPreview = Boolean(detail?.preview && diffRows(detail.preview.diff).rows.length > 0)
  const candidateProject = useMemo(() => {
    const normTarget = target?.path ? normalizeProjectDocPath(target.path) : ''
    const tag = todo?.line.project?.trim()
    return liveProjects.data.find((p) => {
      if (p.status === 'archived') return false
      if (normTarget && p.docPath) {
        const np = normalizeProjectDocPath(p.docPath)
        const nd = np ? projectDirOf(np) : ''
        if (np && (normTarget === np || normTarget === nd || (nd && normTarget.startsWith(nd + '/')))) return true
      }
      if (tag && (p.slug === tag || p.id === tag || p.name.toLowerCase() === tag.toLowerCase())) return true
      return false
    })
  }, [liveProjects.data, target?.path, todo?.line.project])

  const approve = async (): Promise<void> => {
    if (busy || !payloadKnown) return
    setBusy('approve'); setError(null)
    try {
      const editedPayload = buildEditedPayload()
      const res = await decideCandidate(candidate.id, {
        action: 'approve',
        ...(editedPayload ? { payload: editedPayload } : {}),
      })
      if (!res.ok) {
        setError('E_CONFLICT')
        return
      }
      setEditing(false)
      void docSync.hydrate()
      const cid = res.changesetId
      toast(t('inbox.extract.candidate.approved'), {
        tone: 'ok',
        groupKey: 'inbox:candidate:approve',
        ...(cid
          ? {
              undo: () => {
                void docBackend().revert(cid).then(async (rv) => {
                  await onChanged()
                  void docSync.hydrate()
                  if (rv.ok) toast(t('toast.undone'))
                  else toast(t('inbox.batch.undoPartial', { ok: 0, fail: 1 }), { tone: 'danger' })
                })
              },
            }
          : {}),
      })
      await onChanged()
    } catch (e) { setError(errorCodeOf(e)) } finally { setBusy(null) }
  }
  const reject = async (): Promise<void> => {
    if (busy) return
    setBusy('reject'); setError(null)
    try {
      const body = { action: 'reject' as const, ...(reason.trim() ? { reason: reason.trim() } : {}) }
      const res = await decideCandidate(candidate.id, body)
      if (!res.ok) {
        setError('E_CONFLICT')
        return
      }
      toast(t('inbox.extract.candidate.ignored'), { tone: 'ok', groupKey: 'inbox:candidate:ignore' })
      await onChanged()
    } catch (e) { setError(errorCodeOf(e)) } finally { setBusy(null) }
  }
  const retry = async (): Promise<void> => {
    if (busy) return
    setBusy('retry'); setError(null)
    try {
      const ok = await retryCandidate(candidate.id)
      if (!ok) {
        setError('E_CONFLICT')
        return
      }
      toast(t('inbox.extract.candidate.retried'), { tone: 'ok', groupKey: 'inbox:candidate:retry' })
      await onChanged()
    } catch (e) { setError(errorCodeOf(e)) } finally { setBusy(null) }
  }

  const headerContext = candidateProject?.name || target?.path || ''
  const reasoningDisclosure = (why || candidate.sourceId) ? (
    <div className="ext-reasoning">
      <button
        type="button"
        className={cx('ext-reasoning-toggle', showReasoning && 'is-open')}
        aria-expanded={showReasoning}
        onClick={() => setShowReasoning((v) => !v)}
      >
        <span>{t(showReasoning ? 'inbox.extract.candidate.reasoningHide' : 'inbox.extract.candidate.reasoningShow')}</span>
        <span className="ext-reasoning-id">· {shortId(candidate.sourceId)}</span>
        <ChevronDown size={13} aria-hidden />
      </button>
      {showReasoning && (
        <div className="ext-reasoning-body">
          <div className="ext-reasoning-meta">
            <span>{t('inbox.extract.candidate.source', { source: shortId(candidate.sourceId) })}</span>
            <span>{t('inbox.extract.candidate.confidence', { level: t(`inbox.extract.confidence.${tier}`) })}</span>
            {candidateProject && (
              <span>{t('projects.inbox.badge', { name: candidateProject.name, device: candidateProject.deviceName ?? candidateProject.deviceId, root: candidateProject.rootPath })}</span>
            )}
          </div>
          {why && <p className="ext-why">{why}</p>}
        </div>
      )}
    </div>
  ) : null

  return (
    <Card as="article" className={cx('ext-card ext-cand', stickyDock && 'is-sticky-dock')} aria-label={candidate.title}>
      {stickyDock ? (
        <div className="ext-pill-bar">
          <div className="ext-pill-bar-side">
            {selection?.eligible && (
              <span className="inbox-sel-hit" onClick={(e) => e.stopPropagation()}>
                <Check_
                  checked={selection.checked}
                  onChange={selection.onToggle}
                  label={t('inbox.batch.selectItem', { title: candidate.title })}
                />
              </span>
            )}
          </div>
          <div className="ext-pill-head">
            <span className="ext-pill-head-ic" aria-hidden>
              {candidate.kind === 'todo' ? <CheckSquare size={13} /> : <FileText size={13} />}
            </span>
            <span className="ext-pill-head-kind">{t(`inbox.extract.kind.${candidate.kind}`)}</span>
            {headerContext && <span className="ext-pill-head-sub">· {headerContext}</span>}
            {tier === 'low' && <span className="ext-low">{t('inbox.extract.lowConfidence')}</span>}
          </div>
          <div className="ext-pill-bar-side is-right">
            {createdRel && <span className="ext-time">{createdRel}</span>}
          </div>
        </div>
      ) : (
        <div className="ext-meta">
          {selection?.eligible && (
            <span className="inbox-sel-hit" onClick={(e) => e.stopPropagation()}>
              <Check_
                checked={selection.checked}
                onChange={selection.onToggle}
                label={t('inbox.batch.selectItem', { title: candidate.title })}
              />
            </span>
          )}
          <span className="ext-kind">{t(`inbox.extract.kind.${candidate.kind}`)}</span>
          {headerContext && <span>{headerContext}</span>}
          {tier === 'low' && <span className="ext-low">{t('inbox.extract.lowConfidence')}</span>}
          {createdRel && <span className="ext-time">{createdRel}</span>}
        </div>
      )}

      <div className="ext-cand-body">
        <h3 className="ext-title">{candidate.title}</h3>

        {!hasPreview && target && (
          <p className="ext-target">
            {onOpenDoc ? (
              <button type="button" className="ext-link" onClick={() => onOpenDoc(target.path)}>
                {target.section
                  ? t('inbox.extract.candidate.targetWithSection', { path: target.path, section: stripHeadingHashes(target.section) })
                  : t('inbox.extract.candidate.target', { path: target.path })}
              </button>
            ) : (
              target.section
                ? t('inbox.extract.candidate.targetWithSection', { path: target.path, section: stripHeadingHashes(target.section) })
                : t('inbox.extract.candidate.target', { path: target.path })
            )}
          </p>
        )}

        {editing && todo && (
          <div className="ext-cand-edit" data-testid={`cand-edit-form-${candidate.id}`}>
            <label className="field-label">{t('inbox.extract.candidate.editTodoText')}</label>
            <input className="input" value={editTodoText} onChange={(e) => setEditTodoText(e.target.value)} />
            <div className="ext-cand-edit-grid">
              <div>
                <label className="field-label">{t('todoDetail.due')}</label>
                <input type="date" className="input" value={editTodoDue} onChange={(e) => setEditTodoDue(e.target.value)} />
              </div>
              <div>
                <label className="field-label">{t('todoDetail.prio')}</label>
                <SelectField
                  value={editTodoPrio}
                  ariaLabel={t('todoDetail.prio')}
                  sheetTitle={t('todoDetail.prio')}
                  options={[
                    { value: '', label: t('todoLaunch.prio.none') },
                    { value: 'high', label: t('todoLaunch.prio.high') },
                    { value: 'medium', label: t('todoLaunch.prio.medium') },
                    { value: 'low', label: t('todoLaunch.prio.low') },
                  ]}
                  onChange={(v) => setEditTodoPrio(v as '' | 'high' | 'medium' | 'low')}
                />
              </div>
            </div>
            <div className="ext-cand-edit-grid">
              <div>
                <label className="field-label">{t('inbox.extract.candidate.editProject')}</label>
                <input className="input" value={editTodoProject} onChange={(e) => setEditTodoProject(e.target.value)} />
              </div>
              <div>
                <label className="field-label">{t('inbox.extract.candidate.editPath')}</label>
                <input className="input" value={editTargetPath} onChange={(e) => setEditTargetPath(e.target.value)} />
              </div>
            </div>
          </div>
        )}

        {editing && doc && (
          <div className="ext-cand-edit" data-testid={`cand-edit-form-${candidate.id}`}>
            <label className="field-label">{t('inbox.extract.candidate.editPath')}</label>
            <input className="input" value={editTargetPath} onChange={(e) => setEditTargetPath(e.target.value)} />
            <label className="field-label">{t('inbox.extract.candidate.editContent')}</label>
            <AutoGrowTextarea className="input" minRows={3} value={editDocContent} onChange={(e) => setEditDocContent(e.target.value)} />
          </div>
        )}

        {!editing && todo && (
          <div className="ext-todo-preview">
            <p className="ext-line">{t('inbox.extract.candidate.todoLine', { text: todo.line.text })}</p>
            {(todo.line.due || todo.line.prio || todo.line.project) && (
              <div className="ext-meta">
                {todo.line.due && <span>{t('inbox.extract.candidate.due', { date: todo.line.due })}</span>}
                {todo.line.prio && <span>{t('inbox.extract.candidate.prio', { level: t(`inbox.extract.prio.${todo.line.prio}`) })}</span>}
                {todo.line.project && <span>{t('inbox.extract.candidate.project', { project: todo.line.project })}</span>}
              </div>
            )}
          </div>
        )}

        {!detailLoading && !hasPreview && why && (
          <p className="ext-why">{why}</p>
        )}

        {quote && (
          <blockquote className="ext-quote">
            <Quote size={13} aria-hidden />
            <span>“{quote.length > 220 ? `${quote.slice(0, 220)}…` : quote}”
              {occurredRel && <span className="faint"> — {occurredRel}</span>}
            </span>
          </blockquote>
        )}

        {hits.length > 0 && (
          <ul className="ext-hits" aria-label={t('inbox.extract.candidate.similar')}>
            {hits.map((h, i) => (
              <li key={i}>{t('inbox.extract.candidate.dedupe', { path: h.section ? `${h.path} · ${stripHeadingHashes(h.section)}` : h.path, score: h.score.toFixed(2) })}</li>
            ))}
          </ul>
        )}

        {!payloadKnown
          ? <p className="ext-warn" role="status">{t('inbox.extract.candidate.invalid')}</p>
          : detailLoading
            ? <div className="ext-diff-loading"><Skeleton h={12} w="80%" /><Skeleton h={12} w="62%" /></div>
            : detailError
              ? <p className="ext-error" role="alert">{t('inbox.extract.candidate.previewError', { error: errText(t, detailError) })}{' '}
                  <button type="button" className="ext-link" onClick={() => void loadDetail()}>{t('inbox.extract.retry')}</button>
                </p>
              : detail?.preview
                ? <>
                    {detail.preview.staleness && <p className="ext-warn">{t('inbox.extract.candidate.stale', { detail: detail.preview.staleness })}</p>}
                    <DiffView diff={detail.preview.diff} target={target} onOpenDoc={onOpenDoc} />
                  </>
                : <p className="ext-faint">{t('inbox.extract.candidate.previewUnavailable')}</p>}

        {(detailLoading || hasPreview) && reasoningDisclosure}

        {candidate.status === 'needs_review' && (
          <p className="ext-warn" role="status">
            {candidate.decisionReason
              ? t('inbox.extract.candidate.needsReviewReason', { reason: candidate.decisionReason })
              : t('inbox.extract.candidate.needsReview')}
          </p>
        )}
        {error && (
          <p className="ext-error" role="alert">
            <span>{t('inbox.extract.candidate.error', { error: errText(t, error) })}</span>
            {(error === 'E_CONFLICT' || error === 'E_STALE_BASE') && (
              <>
                {' '}
                <button
                  type="button"
                  className="ext-link"
                  onClick={() => { setError(null); void loadDetail(); void onChanged() }}
                >
                  <RefreshCw size={12} aria-hidden /> {t('inbox.extract.candidate.refreshCard')}
                </button>
              </>
            )}
          </p>
        )}
      </div>

      {stickyDock ? (
        <div className="ext-cand-dock">
          {ignoring ? (
            <div className="ext-cand-dock-card">
              <AutoGrowTextarea
                id={`ext-reason-${candidate.id}`}
                className="ext-acc-input"
                minRows={2}
                maxLength={2000}
                aria-label={t('inbox.extract.candidate.ignoreReason')}
                placeholder={t('inbox.extract.candidate.ignoreReasonPlaceholder')}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
              />
              <div className="ext-cand-dock-row">
                <span className="ext-cand-dock-hint">{t('inbox.extract.candidate.ignoreReason')}</span>
                <div className="ext-cand-dock-btns">
                  <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => { setIgnoring(false); setReason('') }}>
                    {t('common.cancel')}
                  </Button>
                  <Button size="sm" variant="danger" disabled={busy !== null} onClick={() => void reject()}>
                    {busy === 'reject' ? t('common.loading') : t('inbox.extract.candidate.ignoreConfirm')}
                  </Button>
                </div>
              </div>
            </div>
          ) : (
            <div className="ext-cand-dock-pill">
              <span className="ext-cand-dock-hint">
                {t(isLowRiskAppend ? 'inbox.extract.candidate.lowRiskHint' : 'inbox.extract.candidate.docHint')}
              </span>
              <div className="ext-cand-dock-btns">
                {payloadKnown && (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="ext-pill-soft"
                    icon={Pencil}
                    disabled={busy !== null}
                    data-cand-edit="true"
                    onClick={() => (editing ? setEditing(false) : beginEdit())}
                  >
                    {editing ? t('common.cancel') : t('inbox.extract.candidate.edit')}
                  </Button>
                )}
                {onSnooze && (
                  <Button size="sm" variant="ghost" className="ext-pill-soft" icon={Clock} disabled={busy !== null} onClick={onSnooze}>
                    {t('inbox.snooze.btn')}
                  </Button>
                )}
                <Button size="sm" variant="ghost" className="ext-pill-soft" disabled={busy !== null} onClick={() => setIgnoring(true)}>
                  {t('inbox.extract.candidate.ignore')}
                </Button>
                {candidate.status === 'needs_review' && (
                  <Button size="sm" variant={emphasized ? 'primary' : 'secondary'} className="ext-pill-cta" disabled={busy !== null} onClick={() => void retry()}>
                    {busy === 'retry' ? t('common.loading') : t('inbox.extract.retry')}
                  </Button>
                )}
                <Button size="sm" variant={emphasized && candidate.status !== 'needs_review' ? 'primary' : 'secondary'} className="ext-pill-cta" disabled={busy !== null || !payloadKnown} onClick={() => void approve()}>
                  {busy === 'approve' ? t('common.loading') : t(editing ? 'inbox.extract.candidate.approveEdited' : 'inbox.extract.candidate.approve')}
                </Button>
              </div>
            </div>
          )}
        </div>
      ) : ignoring ? (
        <div className="ext-ignore">
          <label className="field-label" htmlFor={`ext-reason-${candidate.id}`}>{t('inbox.extract.candidate.ignoreReason')}</label>
          <AutoGrowTextarea id={`ext-reason-${candidate.id}`} className="input ext-reason" minRows={2} maxLength={2000}
            placeholder={t('inbox.extract.candidate.ignoreReasonPlaceholder')}
            value={reason} onChange={(e) => setReason(e.target.value)} />
          <div className="ext-actions">
            <Button size="sm" disabled={busy !== null} onClick={() => void reject()}>{busy === 'reject' ? t('common.loading') : t('inbox.extract.candidate.ignoreConfirm')}</Button>
            <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => { setIgnoring(false); setReason('') }}>{t('common.cancel')}</Button>
          </div>
        </div>
      ) : (
        <div className="ext-actions">
          {candidate.status === 'needs_review' && (
            <Button size="sm" variant={emphasized ? 'primary' : 'secondary'} disabled={busy !== null} onClick={() => void retry()}>
              {busy === 'retry' ? t('common.loading') : t('inbox.extract.retry')}
            </Button>
          )}
          <Button size="sm" variant={emphasized && candidate.status !== 'needs_review' ? 'primary' : 'secondary'} disabled={busy !== null || !payloadKnown} onClick={() => void approve()}>
            {busy === 'approve' ? t('common.loading') : t(editing ? 'inbox.extract.candidate.approveEdited' : 'inbox.extract.candidate.approve')}
          </Button>
          {payloadKnown && (
            <Button size="sm" variant="ghost" icon={Pencil} disabled={busy !== null} data-cand-edit="true" onClick={() => (editing ? setEditing(false) : beginEdit())}>
              {editing ? t('common.cancel') : t('inbox.extract.candidate.edit')}
            </Button>
          )}
          {onSnooze && (
            <Button size="sm" variant="ghost" icon={Clock} disabled={busy !== null} onClick={onSnooze}>
              {t('inbox.snooze.btn')}
            </Button>
          )}
          <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => setIgnoring(true)}>{t('inbox.extract.candidate.ignore')}</Button>
        </div>
      )}
    </Card>
  )
}

/* ---------------- failed task candidate (`kind === 'task' && status === 'needs_review'`) ---------------- */
export function FailedTaskCandidateCard({ candidate, onChanged, emphasized }: { candidate: Candidate; onChanged: () => Promise<void>; emphasized?: boolean }) {
  const t = useT(), lang = useLang()
  const { toast } = useStore()
  const [busy, setBusy] = useState<'retry' | 'reject' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [ignoring, setIgnoring] = useState(false)
  const [reason, setReason] = useState('')
  const task = taskPayloadOf(candidate.payload)
  const evidence = Array.isArray(candidate.evidence) ? candidate.evidence : []
  const quote = evidence[0]?.quote
  const occurredAt = evidence[0]?.occurredAt
  const createdRel = safeRelTime(candidate.createdAt, lang)
  const occurredRel = safeRelTime(occurredAt, lang)

  const retry = async (): Promise<void> => {
    if (busy) return
    setBusy('retry'); setError(null)
    try {
      const ok = await retryCandidate(candidate.id)
      if (!ok) {
        setError('E_CONFLICT')
        return
      }
      toast(t('inbox.extract.candidate.retried'), { tone: 'ok' })
      await onChanged()
    } catch (e) { setError(errorCodeOf(e)) } finally { setBusy(null) }
  }
  const reject = async (): Promise<void> => {
    if (busy) return
    setBusy('reject'); setError(null)
    try {
      const res = await decideCandidate(candidate.id, { action: 'reject', ...(reason.trim() ? { reason: reason.trim() } : {}) })
      if (!res.ok) {
        setError('E_CONFLICT')
        return
      }
      toast(t('inbox.extract.candidate.ignored'), { tone: 'ok' })
      await onChanged()
    } catch (e) { setError(errorCodeOf(e)) } finally { setBusy(null) }
  }

  return (
    <Card as="article" className="ext-card" aria-label={candidate.title}>
      <div className="ext-meta">
        <span className="ext-kind">{t('inbox.extract.kind.task')}</span>
        <span>{t('inbox.extract.candidate.source', { source: shortId(candidate.sourceId) })}</span>
        {createdRel && <span className="ext-time">{createdRel}</span>}
      </div>
      <h3 className="ext-title">{candidate.title}</h3>
      {task?.goal && <p className="ext-why">{t('inbox.extract.proposal.goal')}：{task.goal}</p>}
      {task?.why && <p className="ext-why">{t('inbox.extract.candidate.why')}：{task.why}</p>}
      {quote && (
        <blockquote className="ext-quote">
          <Quote size={13} aria-hidden />
          <span>“{quote.length > 180 ? `${quote.slice(0, 180)}…` : quote}”
            {occurredRel && <span className="faint"> — {occurredRel}</span>}
          </span>
        </blockquote>
      )}
      <p className="ext-warn" role="status">
        {candidate.decisionReason
          ? t('inbox.extract.candidate.needsReviewReason', { reason: candidate.decisionReason })
          : t('inbox.extract.candidate.needsReview')}
      </p>
      {error && <p className="ext-error" role="alert">{t('inbox.extract.candidate.error', { error: errText(t, error) })}</p>}
      {ignoring ? (
        <div className="ext-ignore">
          <label className="field-label" htmlFor={`ext-reason-${candidate.id}`}>{t('inbox.extract.candidate.ignoreReason')}</label>
          <AutoGrowTextarea id={`ext-reason-${candidate.id}`} className="input ext-reason" minRows={2} maxLength={2000}
            placeholder={t('inbox.extract.candidate.ignoreReasonPlaceholder')}
            value={reason} onChange={(e) => setReason(e.target.value)} />
          <div className="ext-actions">
            <Button size="sm" disabled={busy !== null} onClick={() => void reject()}>{busy === 'reject' ? t('common.loading') : t('inbox.extract.candidate.ignoreConfirm')}</Button>
            <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => { setIgnoring(false); setReason('') }}>{t('common.cancel')}</Button>
          </div>
        </div>
      ) : (
        <div className="ext-actions">
          <Button size="sm" variant={emphasized ? 'primary' : 'secondary'} disabled={busy !== null} onClick={() => void retry()}>
            {busy === 'retry' ? t('common.loading') : t('inbox.extract.retry')}
          </Button>
          <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => setIgnoring(true)}>{t('inbox.extract.candidate.ignore')}</Button>
        </div>
      )}
    </Card>
  )
}

function DiffView({ diff, target, onOpenDoc }: { diff: CandidateDiff; target?: { path: string; section?: string }; onOpenDoc?: (path: string) => void }) {
  const t = useT()
  const [rawMode, setRawMode] = useState(false)
  const [showAll, setShowAll] = useState(false)
  const { rows, omitted } = diffRows(diff, showAll ? Number.MAX_SAFE_INTEGER : 12)
  if (rows.length === 0) return <p className="ext-faint">{t('inbox.extract.candidate.diffEmpty')}</p>
  const hasDeletes = rows.some((r) => r.kind === 'removed')
  const sectionLabel = stripHeadingHashes(target?.section)
  return (
    <div className="ext-diff-card" aria-label={t('inbox.extract.candidate.diff')}>
      <div className="ext-diff-card-head">
        <div className="ext-diff-card-loc">
          <FileText size={13} aria-hidden />
          {target ? (
            <span className="ext-diff-card-path">
              {onOpenDoc ? (
                <button type="button" className="ext-link" onClick={() => onOpenDoc(target.path)}>{target.path}</button>
              ) : (
                <span>{target.path}</span>
              )}
              {sectionLabel && (
                <>
                  <span className="ext-diff-card-sep" aria-hidden>›</span>
                  <span className="ext-diff-card-sec">{sectionLabel}</span>
                </>
              )}
            </span>
          ) : (
            <span className="ext-diff-card-path">{t('inbox.extract.candidate.diff')}</span>
          )}
          <span className={cx('ext-diff-badge', !hasDeletes && 'is-add')}>
            {t(hasDeletes ? 'inbox.extract.candidate.updatedBadge' : 'inbox.extract.candidate.addedBadge')}
          </span>
        </div>
        <div className="ext-diff-seg" role="tablist" aria-label={t('inbox.extract.candidate.diff')}>
          <button
            type="button"
            role="tab"
            aria-selected={!rawMode}
            className={cx('ext-diff-seg-btn', !rawMode && 'is-active')}
            onClick={() => setRawMode(false)}
          >
            {t('inbox.extract.candidate.viewPreview')}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={rawMode}
            className={cx('ext-diff-seg-btn', rawMode && 'is-active')}
            onClick={() => setRawMode(true)}
          >
            {t('inbox.extract.candidate.viewDiff')}
          </button>
        </div>
      </div>

      {rawMode ? (
        <div className="ext-diff is-raw">
          {rows.map((r, i) => (
            <div key={i} className={r.kind === 'added' ? 'is-add' : 'is-del'}>{r.kind === 'added' ? '+' : '−'} {r.text}</div>
          ))}
          {omitted > 0 && (
            <button type="button" className="ext-more ext-more-btn" onClick={() => setShowAll(true)} data-expand="true">
              {t('inbox.extract.candidate.moreLines', { n: omitted })}
            </button>
          )}
        </div>
      ) : (
        <div className="ext-diff-reader">
          {rows.map((r, i) => (
            <div key={i} className={cx('ext-diff-reader-row', r.kind === 'added' ? 'is-add' : 'is-del')}>
              <AcceptanceMarkdown text={cleanPreviewMarkdown(r.text)} compact />
            </div>
          ))}
          {omitted > 0 && (
            <button type="button" className="ext-diff-reader-more ext-more-btn" onClick={() => setShowAll(true)} data-expand="true">
              {t('inbox.extract.candidate.moreLines', { n: omitted })}
            </button>
          )}
        </div>
      )}
    </div>
  )
}

/* ---------------- task proposal (gate 1) ---------------- */
interface ProposalLiveDirectory {
  liveProjects: { data: ReturnType<typeof useLiveProjects>['data'] }
  liveAgents: { data: ReturnType<typeof useLiveAgents>['data'] }
  liveDevices: { data: ReturnType<typeof useLiveDevices>['data'] }
}
const ProposalLiveCtx = createContext<ProposalLiveDirectory | null>(null)
function useProposalLiveDirectory(): ProposalLiveDirectory {
  const liveProjects = useLiveProjects({ status: 'active', includeStats: false })
  const liveAgents = useLiveAgents()
  const liveDevices = useLiveDevices()
  const p = liveProjects.data, a = liveAgents.data, d = liveDevices.data
  return useMemo(() => ({ liveProjects: { data: p }, liveAgents: { data: a }, liveDevices: { data: d } }), [p, a, d])
}
/** Mount once around a list of proposal cards so the cards share one set of project/agent/device subscriptions. */
export function ProposalLiveProvider({ children }: { children: ReactNode }) {
  const dir = useProposalLiveDirectory()
  return <ProposalLiveCtx.Provider value={dir}>{children}</ProposalLiveCtx.Provider>
}
function TaskProposalCardOwnLive(props: TaskProposalCardProps) {
  const dir = useProposalLiveDirectory()
  return <TaskProposalCardBody {...props} dir={dir} />
}
type TaskProposalCardProps = { proposal: Proposal; onChanged: () => Promise<void>; onDispatchFailed: (p: Proposal, code: string) => void; emphasized?: boolean }
export function TaskProposalCard(props: TaskProposalCardProps) {
  const dir = useContext(ProposalLiveCtx)
  return dir ? <TaskProposalCardBody {...props} dir={dir} /> : <TaskProposalCardOwnLive {...props} />
}

function TaskProposalCardBody({ proposal, onChanged, onDispatchFailed, emphasized, dir }: TaskProposalCardProps & { dir: ProposalLiveDirectory }) {
  const t = useT(), lang = useLang()
  const { toast } = useStore()
  const { liveProjects, liveAgents, liveDevices } = dir
  const targetObj = proposal.target ?? { mode: 'new' as const }
  const initialMessage = typeof proposal.message === 'string' ? proposal.message : ''
  const doneWhenList = Array.isArray(proposal.doneWhen) ? proposal.doneWhen : []
  const sideEffectsList = Array.isArray(proposal.sideEffects) ? proposal.sideEffects : []
  const [message, setMessage] = useState(initialMessage)
  const [showMessage, setShowMessage] = useState(false)
  const [autoAccept, setAutoAccept] = useState(false)
  const [busy, setBusy] = useState<'approve' | 'reject' | 'defer' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [dispatchFail, setDispatchFail] = useState<string | null>(null)
  const [rejecting, setRejecting] = useState(false)
  const [note, setNote] = useState('')
  const [pick, setPick] = useState<ModelEffortValue>({ ...(targetObj.model ? { model: targetObj.model } : {}), ...(targetObj.effort ? { effort: targetObj.effort } : {}) })
  const view = proposalTargetView(targetObj)
  const createdRel = safeRelTime(proposal.createdAt, lang)

  const proposalProject = useMemo(() => {
    if (view.projectId) {
      const byId = liveProjects.data.find((p) => p.id === view.projectId && p.status !== 'archived')
      if (byId) return byId
    }
    if (view.deviceId && view.cwd) {
      const pool = liveProjects.data.filter((p) => p.status !== 'archived' && p.deviceId === view.deviceId)
      return pickDeepestProject(pool, view.cwd)
    }
    return undefined
  }, [liveProjects.data, view.projectId, view.deviceId, view.cwd])

  const projectBotIds = useMemo(() => collectProjectBotIds(liveProjects.data), [liveProjects.data])
  const deviceClis = useMemo(() => {
    if (!proposalProject) return []
    return liveAgents.data.filter((a) => isDeviceExecutionAgent(a, proposalProject.deviceId, projectBotIds))
  }, [proposalProject, liveAgents.data, projectBotIds])

  const botAgent = useMemo(() => {
    if (!proposalProject?.hasBot || !proposalProject.botAgentId) return undefined
    return liveAgents.data.find((a) =>
      a.projectId === proposalProject.id
      || a.id === proposalProject.botAgentId
      || (a.deviceId ? wireAgentId(a.deviceId, a.id) === proposalProject.botAgentId : false),
    )
  }, [proposalProject, liveAgents.data])

  const canProjectBot = Boolean(
    proposalProject?.hasBot
    && (view.mode === 'project_bot' || (proposalProject.botAgentId && view.mode !== 'reuse')),
  )
  const [routeMode, setRouteMode] = useState<'project_bot' | 'direct_cli'>(() =>
    canProjectBot && view.mode === 'project_bot' ? 'project_bot' : 'direct_cli',
  )
  const defaultCliAgentId = useMemo(() => {
    if (!proposalProject) return view.agentId ?? ''
    const sameDeviceTarget = !view.deviceId || view.deviceId === proposalProject.deviceId
    const matchTarget = sameDeviceTarget && view.agentId
      ? deviceClis.find((a) => a.id === view.agentId || wireAgentId(proposalProject.deviceId, a.id) === view.agentId)
      : undefined
    if (matchTarget) return matchTarget.id
    const matchDefault = proposalProject.defaultAgentId
      ? deviceClis.find((a) => a.id === proposalProject.defaultAgentId || wireAgentId(proposalProject.deviceId, a.id) === proposalProject.defaultAgentId)
      : undefined
    return matchDefault?.id ?? deviceClis[0]?.id ?? ''
  }, [proposalProject, deviceClis, view.agentId, view.deviceId])

  const [overrideAgentId, setOverrideAgentId] = useState<string>('')
  const [overrideCwd, setOverrideCwd] = useState<string>('')
  useEffect(() => {
    setRouteMode(canProjectBot && view.mode === 'project_bot' ? 'project_bot' : 'direct_cli')
    setOverrideAgentId('')
    setOverrideCwd('')
  }, [proposal.id, view.mode, canProjectBot])
  useEffect(() => {
    setMessage(initialMessage)
    setShowMessage(false)
    setAutoAccept(false)
    setError(null)
    setDispatchFail(null)
    setRejecting(false)
    setNote('')
    setPick({ ...(targetObj.model ? { model: targetObj.model } : {}), ...(targetObj.effort ? { effort: targetObj.effort } : {}) })
  }, [proposal.id]) // eslint-disable-line react-hooks/exhaustive-deps

  const validatedOverrideAgentId = proposalProject && overrideAgentId
    ? (deviceClis.some((a) => a.id === overrideAgentId) ? overrideAgentId : '')
    : overrideAgentId
  const effectiveCliAgentId = validatedOverrideAgentId || defaultCliAgentId
  const effectiveCliCwd = overrideCwd || (
    proposalProject && view.cwd && isPathWithinRoot(view.cwd, proposalProject.rootPath)
      ? view.cwd
      : proposalProject?.rootPath ?? view.cwd ?? ''
  )
  const cwdWithinProject = !proposalProject || !effectiveCliCwd.trim() || isPathWithinRoot(effectiveCliCwd, proposalProject.rootPath)

  const effectiveMode: 'reuse' | 'new' | 'project_bot' =
    canProjectBot && routeMode === 'project_bot'
      ? 'project_bot'
      : view.mode === 'reuse'
        ? 'reuse'
        : 'new'

  const missingBoundCli = Boolean(proposalProject && effectiveMode === 'new' && !effectiveCliAgentId)
  const effectiveDeviceId = proposalProject?.deviceId ?? targetObj.deviceId
  const effectiveAgentForPicker = effectiveMode === 'new' ? (proposalProject ? (effectiveCliAgentId || undefined) : targetObj.agentId) : undefined
  const canPick = effectiveMode === 'new' && Boolean(effectiveAgentForPicker) && Boolean(effectiveDeviceId)
  const edited = message !== initialMessage
  const messageEmpty = edited && message.trim() === ''
  const autoAllowed = canAutoAccept(sideEffectsList)
  const boundDeviceName = proposalProject?.deviceName
    ?? liveDevices.data.find((d) => d.id === (proposalProject?.deviceId ?? view.deviceId))?.name
    ?? proposalProject?.deviceId
    ?? view.deviceId
    ?? t('inbox.extract.proposal.unknownDevice')
  const keeperLabel = botAgent?.name ?? (proposalProject ? `${proposalProject.name} ${t('projects.modal.keeperSuffix')}` : t('projects.docs.botLabel'))

  const resolvedCliAgentLabel = proposalProject
    ? (deviceClis.find((a) => a.id === effectiveCliAgentId)?.name ?? t('inbox.extract.proposal.unknownAgent'))
    : ((effectiveCliAgentId || view.agentId) ?? t('inbox.extract.proposal.unknownAgent'))

  const targetLine = effectiveMode === 'project_bot'
    ? t('projects.inbox.keeperAutoRoute', { bot: keeperLabel, device: boundDeviceName })
    : effectiveMode === 'reuse'
      ? t('inbox.extract.proposal.targetReuse', { session: view.sessionShort ?? view.sessionId ?? t('inbox.extract.proposal.unknownSession') })
      : t('inbox.extract.proposal.targetNew', {
          device: boundDeviceName,
          agent: resolvedCliAgentLabel,
          cwd: effectiveCliCwd || t('inbox.extract.proposal.unknownCwd'),
        })

  const approve = async (): Promise<void> => {
    if (busy || messageEmpty || (effectiveMode === 'new' && (!cwdWithinProject || missingBoundCli))) return
    setBusy('approve'); setError(null)
    try {
      let targetOverride: ProposalDecisionBody['target']
      if (proposalProject) {
        if (effectiveMode === 'new') {
          const normCwd = tryNormalizeProjectPath(effectiveCliCwd) ?? proposalProject.rootPath
          const wireAg = wireAgentId(proposalProject.deviceId, effectiveCliAgentId)
          const origWireAg = proposal.target.agentId ? wireAgentId(proposal.target.deviceId ?? proposalProject.deviceId, proposal.target.agentId) : undefined
          if (
            proposal.target.mode !== 'new'
            || wireAg !== origWireAg
            || normCwd !== proposal.target.cwd
            || proposal.target.deviceId !== proposalProject.deviceId
            || proposal.target.projectId !== proposalProject.id
          ) {
            targetOverride = {
              mode: 'new',
              projectId: proposalProject.id,
              deviceId: proposalProject.deviceId,
              agentId: wireAg,
              cwd: normCwd,
              permission: proposal.target.permission ?? proposalProject.defaultPermission,
            }
          }
        } else if (canProjectBot && proposal.target.mode !== 'project_bot') {
          targetOverride = {
            mode: 'project_bot',
            projectId: proposalProject.id,
            ...(proposalProject.botAgentId ? { botAgentId: proposalProject.botAgentId } : {}),
            deviceId: proposalProject.deviceId,
            cwd: proposalProject.rootPath,
          }
        }
      }

      const body: ProposalDecisionBody = {
        action: 'approve',
        acceptance: autoAllowed && autoAccept ? 'auto' : 'user',
        ...(edited ? { message } : {}),
        ...(note.trim() ? { note: note.trim() } : {}),
        ...(targetOverride ? { target: targetOverride } : {}),
        // only what the user changed away from the proposal; the hub re-checks it against the device catalogue
        ...(canPick && pick.model !== targetObj.model ? { model: pick.model } : {}),
        ...(canPick && pick.effort !== targetObj.effort ? { effort: pick.effort } : {}),
      }
      const r = await decideProposal(proposal.id, body)
      if (!r.ok) {
        if (r.code) { setDispatchFail(r.code); onDispatchFailed(proposal, r.code); toast(t('inbox.extract.proposal.dispatchFailed', { code: r.code })) }
        else setError('E_VALIDATION')
        return
      }
      toast(t('inbox.extract.proposal.approved'), { tone: 'ok', groupKey: 'inbox:proposal:approve' })
      await onChanged()
    } catch (e) { setError(errorCodeOf(e)) } finally { setBusy(null) }
  }
  const decide = async (action: 'reject' | 'defer'): Promise<void> => {
    if (busy) return
    setBusy(action); setError(null)
    try {
      await decideProposal(proposal.id, { action, ...(note.trim() ? { note: note.trim() } : {}) })
      toast(t(action === 'reject' ? 'inbox.extract.proposal.rejected' : 'inbox.extract.proposal.deferred'), { tone: 'ok', groupKey: action === 'reject' ? 'inbox:proposal:reject' : 'inbox:proposal:defer' })
      await onChanged()
    } catch (e) { setError(errorCodeOf(e)) } finally { setBusy(null) }
  }

  return (
    <Card as="article" className="ext-card" aria-label={proposal.title}>
      <div className="ext-meta">
        <span className="ext-kind">{t('inbox.extract.group.proposals')}</span>
        <span>{t('inbox.extract.proposal.riskValue', { level: t(`inbox.extract.proposal.risk.${proposal.risk}`) })}</span>
        {createdRel && <span className="ext-time">{createdRel}</span>}
      </div>
      <h3 className="ext-title">{proposal.title}</h3>
      {proposalProject && (
        <p className="ext-proj-badge">
          <Folder size={13} aria-hidden />
          <span>{t('projects.inbox.badge', { name: proposalProject.name, device: boundDeviceName, root: proposalProject.rootPath })}</span>
        </p>
      )}
      {proposal.goal && <p className="ext-why">{t('inbox.extract.proposal.goal')}：{proposal.goal}</p>}

      <div className="ext-block">
        <div className="row between gap-2 wrap" style={{ alignItems: 'center' }}>
          <span className="eyebrow">{t(canProjectBot && proposalProject ? 'projects.inbox.routeMode' : 'inbox.extract.proposal.handoff')}</span>
          {canProjectBot && proposalProject && !dispatchFail && (
            <div className="ext-route-seg" role="tablist" aria-label={t('projects.inbox.routeMode')}>
              <button
                type="button"
                role="tab"
                aria-selected={routeMode === 'project_bot'}
                className={cx('ext-route-tab', routeMode === 'project_bot' && 'is-active')}
                disabled={busy !== null}
                onClick={() => setRouteMode('project_bot')}
              >
                {t('projects.inbox.modeKeeper')}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={routeMode === 'direct_cli'}
                className={cx('ext-route-tab', routeMode === 'direct_cli' && 'is-active')}
                disabled={busy !== null}
                onClick={() => setRouteMode('direct_cli')}
              >
                {t('projects.inbox.modeDirectCli')}
              </button>
            </div>
          )}
        </div>
        {effectiveMode === 'project_bot' ? (
          <div className="ext-keeper-line">
            {botAgent && isQuietCatAgent(botAgent) ? <BotAvatar agent={botAgent} size={17} /> : null}
            <span>{targetLine}</span>
          </div>
        ) : (
          <p className="ext-target-line">{targetLine}</p>
        )}
        {effectiveMode === 'new' && proposalProject && (!canProjectBot || routeMode === 'direct_cli') && !dispatchFail ? (
          <div className="ext-cli-override">
            <label className="ext-cli-field">
              <span className="field-label">{t('projects.inbox.directCliAgent')}</span>
              {deviceClis.length > 0 ? (
                <SelectField
                  value={effectiveCliAgentId}
                  disabled={busy !== null}
                  ariaLabel={t('projects.inbox.directCliAgent')}
                  sheetTitle={t('projects.inbox.directCliAgent')}
                  options={deviceClis.map((a) => ({ value: a.id, label: a.name }))}
                  onChange={(v) => { setOverrideAgentId(v); setPick({}) }}
                />
              ) : (
                <span className="ext-warn" role="status">{t('projects.inbox.noDeviceCli')}</span>
              )}
            </label>
            <label className="ext-cli-field">
              <span className="field-label">{t('projects.inbox.directCliCwd', { root: proposalProject.rootPath })}</span>
              <input
                className="input ext-cli-cwd"
                value={effectiveCliCwd}
                disabled={busy !== null}
                spellCheck={false}
                onChange={(e) => setOverrideCwd(e.target.value)}
              />
            </label>
            {!cwdWithinProject && (
              <p className="ext-error" role="alert">{t('projects.inbox.directCliCwdErr', { root: proposalProject.rootPath })}</p>
            )}
          </div>
        ) : missingBoundCli && !dispatchFail ? (
          <p className="ext-warn" role="status">{t('projects.inbox.noDeviceCli')}</p>
        ) : null}
        {effectiveMode === 'reuse' && (view.contextTurns !== undefined || view.contextSummary) && (
          <p className="ext-faint">
            {view.contextTurns !== undefined ? t('inbox.extract.proposal.contextTurns', { n: view.contextTurns }) : ''}
            {view.contextSummary ? `${view.contextTurns !== undefined ? ' · ' : ''}${view.contextSummary}` : ''}
          </p>
        )}
        {effectiveMode === 'new' && (view.title || view.permission) && (
          <p className="ext-faint">
            {view.title ?? ''}{view.title && view.permission ? ' · ' : ''}{view.permission ? (() => {
              // Same wording as the session list/composer: tier + the native mode the target CLI will run with.
              const execAgent = liveAgents.data.find((a) => a.id === effectiveAgentForPicker || (effectiveDeviceId && a.id === `${effectiveDeviceId}:${effectiveAgentForPicker}`))
              const native = permissionView({ engine: permissionEngineOf(execAgent), tier: view.permission }).nativeMode
              return `${t(`inbox.extract.proposal.permission.${view.permission}`)}${native ? ` · ${native}` : ''}`
            })() : ''}
          </p>
        )}
        {canPick && !dispatchFail && <ModelEffortPicker idPrefix={`ext-prop-${proposal.id}`} agentId={effectiveAgentForPicker} deviceId={effectiveDeviceId} value={pick} onChange={setPick} disabled={busy !== null} />}
      </div>

      <div className="ext-block">
        <div className="row between gap-2" style={{ alignItems: 'baseline' }}>
          <span className="eyebrow">{t('inbox.extract.proposal.message')}</span>
          <button type="button" className="ext-link" aria-expanded={showMessage} onClick={() => setShowMessage(!showMessage)}>
            {showMessage ? t('inbox.extract.proposal.hideMessage') : t('inbox.extract.proposal.showMessage')}
            <ChevronDown size={13} aria-hidden style={{ transform: showMessage ? 'rotate(180deg)' : undefined }} />
          </button>
        </div>
        {showMessage ? (
          <>
            <AutoGrowTextarea className="input ext-message" aria-label={t('inbox.extract.proposal.message')} minRows={4} maxLength={8000}
              value={message} onChange={(e) => setMessage(e.target.value)} />
            <p className="ext-faint">{t('inbox.extract.proposal.messageHint')}</p>
            {edited && <p className="ext-warn">{t('inbox.extract.proposal.messageEdited')}</p>}
          </>
        ) : (
          <p className="ext-message-preview clamp-2">{message}</p>
        )}
      </div>

      {doneWhenList.length > 0 && (
        <div className="ext-block">
          <div className="eyebrow">{t('inbox.extract.proposal.doneWhen')}</div>
          <ul className="ext-list">{doneWhenList.map((x, i) => <li key={i}>{x}</li>)}</ul>
        </div>
      )}

      <div className="ext-block">
        <div className="eyebrow">{t('inbox.extract.proposal.sideEffects')}</div>
        {sideEffectsList.length > 0 ? (
          <div className="ext-chips">
            {sideEffectsList.map((s, i) => {
              const tone = sideEffectTone(s.kind)
              return (
                <span key={i} className={cx('ext-se-chip', tone === 'danger' && 'is-high')}>
                  {tone === 'danger' && <span className="ext-se-dot" aria-hidden />}
                  {t(`inbox.extract.proposal.sideEffect.${s.kind}`)}{s.detail ? ` · ${s.detail}` : ''}
                </span>
              )
            })}
          </div>
        ) : <p className="ext-faint">{t('inbox.extract.proposal.noSideEffects')}</p>}
      </div>

      {(proposal.budget?.tokens !== undefined || proposal.budget?.minutes !== undefined) && (
        <p className="ext-meta">
          <span>{t('inbox.extract.proposal.budget')}</span>
          {proposal.budget?.tokens !== undefined && <span>{t('inbox.extract.proposal.budget.tokens', { n: proposal.budget.tokens })}</span>}
          {proposal.budget?.minutes !== undefined && <span>{t('inbox.extract.proposal.budget.minutes', { n: proposal.budget.minutes })}</span>}
        </p>
      )}

      {messageEmpty && <p className="ext-warn" role="status">{t('inbox.extract.proposal.messageRequired')}</p>}
      {autoAllowed && !dispatchFail && (
        <label className="ext-check">
          <input type="checkbox" checked={autoAccept} onChange={(e) => setAutoAccept(e.target.checked)} />
          <span>{t('inbox.extract.proposal.autoAccept')}<span className="ext-faint"> {t('inbox.extract.proposal.autoAcceptHint')}</span></span>
        </label>
      )}

      {error && <p className="ext-error" role="alert">{t('inbox.extract.proposal.error', { error: errText(t, error) })}</p>}

      {!dispatchFail && (
        <div className="ext-note">
          <label className="field-label" htmlFor={`ext-prop-note-${proposal.id}`}>{t(rejecting ? 'inbox.extract.note.rejectLabel' : 'inbox.extract.note.proposalLabel')}</label>
          <AutoGrowTextarea id={`ext-prop-note-${proposal.id}`} className="input ext-reason" minRows={2} maxLength={2000}
            placeholder={t(rejecting ? 'inbox.extract.note.rejectPlaceholder' : 'inbox.extract.note.proposalPlaceholder')}
            value={note} disabled={busy !== null} onChange={(e) => setNote(e.target.value)} />
        </div>
      )}

      {dispatchFail ? (
        <div className="ext-block">
          <p className="ext-warn" role="status">{t('inbox.extract.proposal.dispatchFailed', { code: dispatchFail })}</p>
          <div className="ext-actions">
            <Button size="sm" variant="primary" icon={RefreshCw} disabled={busy !== null} onClick={() => { setDispatchFail(null); void approve() }}>
              {busy === 'approve' ? t('common.loading') : t('inbox.extract.proposal.retryDispatch')}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => void onChanged()}>{t('inbox.extract.proposal.dispatchAck')}</Button>
          </div>
        </div>
      ) : rejecting ? (
        <div className="ext-actions">
          <Button size="sm" disabled={busy !== null} onClick={() => void decide('reject')}>{busy === 'reject' ? t('common.loading') : t('inbox.extract.proposal.rejectConfirm')}</Button>
          <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => setRejecting(false)}>{t('common.cancel')}</Button>
        </div>
      ) : (
        <div className="ext-actions">
          <Button size="sm" variant={emphasized ? 'primary' : 'secondary'} disabled={busy !== null || messageEmpty || (effectiveMode === 'new' && (!cwdWithinProject || missingBoundCli))} onClick={() => void approve()}>
            {busy === 'approve' ? t('common.loading') : t('inbox.extract.proposal.approve')}
          </Button>
          <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => setRejecting(true)}>{t('inbox.extract.proposal.reject')}</Button>
          <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => void decide('defer')}>
            {busy === 'defer' ? t('common.loading') : t('inbox.extract.proposal.defer')}
          </Button>
        </div>
      )}
    </Card>
  )
}

/* ---------------- delivery acceptance & unified blocker/user-input card ---------------- */
const SUMMARY_CLAMP = 1400
const CONTEXT_CLAMP = 1400

export function linkDisplayLabel(url: string, explicitTitle?: string): string {
  if (explicitTitle?.trim()) return explicitTitle.trim()
  try {
    const u = new URL(url)
    const path = u.pathname && u.pathname !== '/' ? u.pathname : ''
    return `${u.host}${path}`
  } catch {
    return url
  }
}

export function AcceptanceImageThumb({
  image,
  deviceOnline,
  deviceName,
  onPreview,
}: {
  image: AcceptanceImage
  deviceOnline: boolean
  deviceName?: string
  onPreview?: (image: AcceptanceImage, resolvedSrc?: string) => void
}) {
  const t = useT()
  const isDevice = Boolean(image.deviceId && image.path)
  const label = image.title?.trim() || image.caption?.trim() || (image.path ? baseName(image.path) : image.url ?? t('inbox.extract.acceptance.images'))
  const [src, setSrc] = useState<string | null>(() => (!isDevice && !image.attachmentId && image.url ? image.url : null))
  const [loading, setLoading] = useState<boolean>(() => Boolean((isDevice && deviceOnline) || image.attachmentId))
  const [failedCode, setFailedCode] = useState<string | null>(() => (isDevice && !deviceOnline ? 'E_DEVICE_OFFLINE' : null))

  useEffect(() => {
    let cancelled = false
    if (image.deviceId && image.path) {
      if (!deviceOnline) {
        setSrc(null)
        setLoading(false)
        setFailedCode('E_DEVICE_OFFLINE')
        return
      }
      setLoading(true)
      setFailedCode(null)
      void fetchDeviceImageBlobUrl(image.deviceId, image.path, image.mimeType || 'image/png')
        .then((url) => {
          if (cancelled) return
          setSrc(url)
          setLoading(false)
          setFailedCode(null)
        })
        .catch((e) => {
          if (cancelled) return
          setSrc(null)
          setLoading(false)
          setFailedCode(isApiError(e) ? e.code : 'E_FILE_UNREADABLE')
        })
      return () => { cancelled = true }
    }
    if (image.attachmentId) {
      setLoading(true)
      setFailedCode(null)
      void fetchAttachmentBlobUrl(image.attachmentId)
        .then((url) => {
          if (cancelled) return
          setSrc(url)
          setLoading(false)
          setFailedCode(null)
        })
        .catch((e) => {
          if (cancelled) return
          setSrc(null)
          setLoading(false)
          setFailedCode(isApiError(e) ? e.code : 'E_NOT_FOUND')
        })
      return () => { cancelled = true }
    }
    if (image.url) {
      setSrc(image.url)
      setLoading(false)
      setFailedCode(null)
      return
    }
    setSrc(null)
    setLoading(false)
    setFailedCode('E_NOT_FOUND')
    return undefined
  }, [image.deviceId, image.path, image.attachmentId, image.url, image.mimeType, deviceOnline])

  const captionText = image.caption?.trim() || image.title?.trim() || (image.path ? baseName(image.path) : undefined)
  const subMeta = isDevice ? (deviceName || image.deviceName || image.deviceId) : undefined

  return (
    <figure className="ext-img-card" data-testid="acceptance-image-card">
      <button
        type="button"
        className="ext-img-btn"
        aria-label={`${t('inbox.extract.acceptance.imagePreview')}：${label}`}
        title={image.path ? `${subMeta ? `${subMeta} · ` : ''}${image.path}` : (image.url ?? label)}
        onClick={() => onPreview?.(image, src ?? undefined)}
      >
        {loading ? (
          <span className="ext-img-state">
            <Loader2 size={16} className="cx-spin" aria-hidden />
            <span>{t('inbox.extract.acceptance.imageLoading')}</span>
          </span>
        ) : failedCode || !src ? (
          <span className="ext-img-state is-error">
            <ImageIcon size={18} aria-hidden />
            <span>
              {failedCode === 'E_DEVICE_OFFLINE'
                ? t('inbox.extract.acceptance.deviceOffline')
                : failedCode && failedCode !== 'E_FILE_UNREADABLE'
                  ? errText(t, failedCode)
                  : t('inbox.extract.acceptance.imageUnavailable')}
            </span>
          </span>
        ) : (
          <img
            src={src}
            alt={label}
            className="ext-img-el"
            loading="lazy"
            referrerPolicy="no-referrer"
            onError={() => setFailedCode('E_FILE_UNREADABLE')}
          />
        )}
      </button>
      {(captionText || subMeta) && (
        <figcaption className="ext-img-cap">
          {captionText && <span className="ext-img-cap-text">{captionText}</span>}
          {subMeta && <span className="ext-img-cap-meta">{subMeta}</span>}
        </figcaption>
      )}
    </figure>
  )
}

class MarkdownErrorBoundary extends Component<
  { text: string; fallbackClassName?: string; children: ReactNode },
  { hasError: boolean }
> {
  override state = { hasError: false }

  static getDerivedStateFromError(): { hasError: boolean } {
    return { hasError: true }
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Degrade cleanly to readable plain text without breaking card layout.
  }

  override componentDidUpdate(prevProps: { text: string }): void {
    if (this.state.hasError && prevProps.text !== this.props.text) {
      this.setState({ hasError: false })
    }
  }

  override render(): ReactNode {
    if (this.state.hasError) {
      return <p className={cx('ext-acc-prose', this.props.fallbackClassName)}>{this.props.text}</p>
    }
    return this.props.children
  }
}

export function clampMarkdownPreview(text: string, limit: number): string {
  if (text.length <= limit) return text
  let cut = limit
  const lastOpen = text.lastIndexOf('[[', cut)
  if (lastOpen >= 0) {
    const closeAfter = text.indexOf(']]', lastOpen + 2)
    if (closeAfter >= cut && closeAfter - cut <= 180) {
      cut = closeAfter + 2
    } else if (lastOpen > 0 && (closeAfter < 0 || closeAfter >= cut)) {
      cut = lastOpen
    }
  }
  if (cut > 0 && cut < text.length) {
    const code = text.charCodeAt(cut - 1)
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1
  }
  const slice = text.slice(0, cut).trimEnd()
  const fenceCount = (slice.match(/^```/gm) ?? []).length
  if (fenceCount % 2 === 1) return `${slice}\n\`\`\`\n…`
  return `${slice}…`
}

export function AcceptanceMarkdown({
  text,
  className,
  muted,
  compact,
  onOpenDoc,
  onPreviewDoc,
  onOpenLink,
}: {
  text: string
  className?: string
  muted?: boolean
  compact?: boolean
  onOpenDoc?: (docPath: string) => void
  onPreviewDoc?: (doc: AcceptanceDocLink) => void
  onOpenLink?: (url: string) => void
}) {
  const handleClick = useCallback((e: ReactMouseEvent<HTMLDivElement>) => {
    const anchor = (e.target as HTMLElement | null)?.closest?.('a') as HTMLAnchorElement | null
    if (!anchor) return
    const href = anchor.getAttribute('href')
    if (!href) return
    const workerId = workerSessionFromHref(href)
    if (workerId !== undefined) {
      e.preventDefault()
      openWorkerDrawer(workerId, { title: anchor.textContent?.trim() || undefined })
      return
    }
    const docPath = docPathFromHref(href)
    if (docPath !== undefined) {
      e.preventDefault()
      const label = anchor.textContent?.trim() || undefined
      if (isHtmlDocPath(docPath) && onPreviewDoc) {
        onPreviewDoc({ path: docPath, ...(label ? { title: label } : {}) })
      } else if (onOpenDoc) {
        onOpenDoc(docPath)
      } else {
        const encoded = docPath.split('/').map((s) => encodeURIComponent(s)).join('/')
        window.location.hash = `#/docs/${encoded}`
      }
    }
  }, [onOpenDoc, onPreviewDoc])

  return (
    <div
      className={cx('ext-acc-md', muted && 'is-muted', compact && 'is-compact', className)}
      onClick={handleClick}
    >
      <MarkdownErrorBoundary text={text} fallbackClassName={cx(muted && 'is-muted')}>
        <MarkdownDelegateProvider openExternalLink={onOpenLink}>
          <Rich text={text} />
        </MarkdownDelegateProvider>
      </MarkdownErrorBoundary>
    </div>
  )
}

const SYNCED_DOCS_STORAGE_KEY = 'aa.acc.syncedDocs.v1'
export function readSyncedDocsMap(): Record<string, string> {
  try {
    if (typeof localStorage === 'undefined') return {}
    const raw = localStorage.getItem(SYNCED_DOCS_STORAGE_KEY)
    const parsed = raw ? (JSON.parse(raw) as unknown) : null
    if (!parsed || typeof parsed !== 'object') return {}
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string' && v) out[k] = v
    }
    return out
  } catch {
    return {}
  }
}
export function writeSyncedDocEntry(key: string, docPath: string): void {
  try {
    if (typeof localStorage === 'undefined') return
    const map = readSyncedDocsMap()
    map[key] = docPath
    const entries = Object.entries(map).slice(-200)
    localStorage.setItem(SYNCED_DOCS_STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)))
  } catch { /* ignore */ }
}

export function AcceptanceCard({
  acceptance,
  onChanged,
  onOpenProject,
  onOpenSession,
  onOpenSessionDiff,
  onOpenDoc,
  onPreviewDoc,
  onOpenFile,
  onOpenLink,
  onPreviewImage,
  activeFileKey,
  emphasized,
  stickyDock,
  mobileNewestFirst = false,
}: {
  acceptance: Acceptance
  onChanged: () => Promise<void>
  onOpenProject?: (projectId: string) => void
  onOpenSession?: (sessionId: string) => void
  onOpenSessionDiff?: (sessionId: string, filePath?: string) => void
  onOpenDoc?: (docPath: string) => void
  onPreviewDoc?: (doc: AcceptanceDocLink) => void
  onOpenFile?: (file: AcceptanceFileLink) => void
  onOpenLink?: (url: string) => void
  onPreviewImage?: (image: AcceptanceImage, resolvedSrc?: string) => void
  activeFileKey?: string | null
  emphasized?: boolean
  stickyDock?: boolean
  /** Mobile phone detail view only: surface latest deliverables & newest replies at top (desktop keeps chronological order). */
  mobileNewestFirst?: boolean
}) {
  const t = useT(), lang = useLang()
  const { toast } = useStore()
  const headerRef = useRef<HTMLElement>(null)
  const liveProjects = useLiveProjects({ status: 'active', includeStats: false })
  const liveDevices = useLiveDevices()
  const liveTasks = useLiveTasks()
  const liveExtInbox = useExtractionInbox()
  const deviceById = useMemo(() => new Map(liveDevices.data.map((d) => [d.id, d])), [liveDevices.data])
  const isBlocker = acceptance.cardKind === 'blocker'
  const [expanded, setExpanded] = useState(false)
  const [contextExpanded, setContextExpanded] = useState(false)
  const [linksOpen, setLinksOpen] = useState(false)
  const [rejecting, setRejecting] = useState(false)
  const [cancelModalOpen, setCancelModalOpen] = useState(false)
  const [selectedOptionId, setSelectedOptionId] = useState<string | null>(null)
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState<'accept' | 'reject' | 'reply' | 'retry' | 'nudge' | 'stop' | null>(null)
  const busyRef = useRef(false)
  const [error, setError] = useState<string | null>(null)
  const [syncedDocs, setSyncedDocs] = useState<Record<string, string>>(() => readSyncedDocsMap())
  const [syncingKey, setSyncingKey] = useState<string | null>(null)
  const [nowTick, setNowTick] = useState(() => Date.now())

  const linkedProject = useMemo(
    () => (acceptance.projectId ? liveProjects.data.find((p) => p.id === acceptance.projectId) : undefined),
    [liveProjects.data, acceptance.projectId],
  )
  const projectName = acceptance.projectName ?? linkedProject?.name
  const projectSlug = acceptance.projectSlug ?? linkedProject?.slug
  const ownerLabel = acceptance.ownerName ?? 'Anywhere'
  const cardTitle = acceptance.title?.trim()
    || (isBlocker
      ? (acceptance.actionNeeded?.trim() || t('inbox.extract.group.blockers'))
      : (acceptance.proposalId ? t('inbox.extract.acceptance.proposal', { id: shortId(acceptance.proposalId) }) : t('inbox.extract.group.acceptances')))
  const contextText = acceptance.context?.trim() ?? ''
  const contextLong = contextText.length > CONTEXT_CLAMP
  const contextShown = contextExpanded || !contextLong ? contextText : clampMarkdownPreview(contextText, CONTEXT_CLAMP)
  const actionNeededText = acceptance.actionNeeded?.trim() ?? ''
  const usageHintText = acceptance.usageHint?.trim() ?? ''
  const options = acceptance.options ?? []
  const allowCustomInput = acceptance.allowCustomInput !== false
  const sensitiveInput = acceptance.sensitiveInput === true
  const criteria = acceptance.criteria ?? []
  const summary = acceptance.summary?.trim() ?? ''
  const long = summary.length > SUMMARY_CLAMP
  const shown = expanded || !long ? summary : clampMarkdownPreview(summary, SUMMARY_CLAMP)
  const linkedTodos = acceptance.todos ?? []
  const linkedFiles = acceptance.files ?? []
  const linkedUrls = useMemo(
    () => (acceptance.links ?? []).flatMap((l) => {
      const href = safeExternalHref(l.url)
      return href ? [{ ...l, url: href }] : []
    }),
    [acceptance.links],
  )
  const linkedImages = acceptance.images ?? []
  const replies = acceptance.replies ?? []
  const accCreatedRel = safeRelTime(acceptance.createdAt, lang)
  const latestReply = replies.length > 0 ? replies[replies.length - 1] : undefined
  const turnState = acceptanceTurnStateOf(acceptance)
  const isWaitingAgent = turnState === 'waiting_agent' || turnState === 'reworking'
  const isStaleNoReply = turnState === 'stale_no_reply'
  const hasNewAgentReply = !isWaitingAgent && !isStaleNoReply && turnState !== 'drafting' && latestReply?.by === 'agent'

  const fallbackTaskPaused = useMemo(() => {
    if (acceptance.pausedByHuman || acceptance.taskState === 'paused_by_human') return true
    if (!acceptance.taskId) return false
    const inProgHit = liveExtInbox.data.inProgressTasks?.find((tk) => tk.id === acceptance.taskId)
    if (inProgHit?.state === 'paused_by_human') return true
    const liveTaskHit = liveTasks.data.find((tk) => tk.id === acceptance.taskId)
    return liveTaskHit?.state === 'paused_by_human'
  }, [acceptance.pausedByHuman, acceptance.taskState, acceptance.taskId, liveExtInbox.data.inProgressTasks, liveTasks.data])

  const liveness = useMemo(
    () => classifyAcceptanceLiveness(
      fallbackTaskPaused ? { ...acceptance, pausedByHuman: true, taskState: 'paused_by_human' } : acceptance,
      nowTick,
    ),
    [acceptance, fallbackTaskPaused, nowTick],
  )

  useEffect(() => {
    if (liveness.kind !== 'reworking' && liveness.kind !== 'drafting') return
    const id = window.setInterval(() => setNowTick(Date.now()), 5_000)
    return () => window.clearInterval(id)
  }, [liveness.kind])

  // Partition docs: promote Bot-selected Markdown deliverable docs out of the top drawer into primary Deliverables strip!
  const { htmlDocs, deliverableMarkdownDocs, contextDocs: docLinks } = useMemo(
    () => partitionAcceptanceDocs(acceptance.docs, {
      projectDocPath: acceptance.projectDocPath ?? linkedProject?.docPath ?? undefined,
      projectSlug,
      projectName,
    }),
    [acceptance.docs, acceptance.projectDocPath, linkedProject?.docPath, projectSlug, projectName],
  )
  const orderedFiles = useMemo(
    () => (mobileNewestFirst ? orderAttachmentsNewestFirst(linkedFiles) : linkedFiles),
    [mobileNewestFirst, linkedFiles],
  )
  const orderedHtmlDocs = useMemo(
    () => (mobileNewestFirst ? orderAttachmentsNewestFirst(htmlDocs) : htmlDocs),
    [mobileNewestFirst, htmlDocs],
  )
  const orderedDeliverableDocs = useMemo(
    () => (mobileNewestFirst ? orderAttachmentsNewestFirst(deliverableMarkdownDocs) : deliverableMarkdownDocs),
    [mobileNewestFirst, deliverableMarkdownDocs],
  )
  const orderedUrls = useMemo(
    () => (mobileNewestFirst ? orderAttachmentsNewestFirst(linkedUrls) : linkedUrls),
    [mobileNewestFirst, linkedUrls],
  )
  const orderedImages = useMemo(
    () => (mobileNewestFirst ? orderAttachmentsNewestFirst(linkedImages) : linkedImages),
    [mobileNewestFirst, linkedImages],
  )
  const orderedReplies = useMemo(
    () => (mobileNewestFirst ? orderAcceptanceRepliesForMobile(replies) : replies),
    [mobileNewestFirst, replies],
  )

  const contextLinkCount =
    (acceptance.projectId && onOpenProject ? 1 : 0)
    + (acceptance.sessionId && onOpenSession ? 1 : 0)
    + (acceptance.ownerSessionId && acceptance.ownerSessionId !== acceptance.sessionId && onOpenSession ? 1 : 0)
    + ((onOpenDoc || onPreviewDoc) ? docLinks.length : 0)
    + (!isBlocker ? linkedTodos.length : 0)

  const blockerNeedsValue = isBlocker && (
    options.length > 0
    || sensitiveInput
    || acceptance.blockerKind === 'credential'
    || acceptance.blockerKind === 'input'
    || acceptance.blockerKind === 'decision'
  )

  const decide = async (action: 'accept' | 'reject' | 'reply'): Promise<void> => {
    if (busy || busyRef.current) return
    const trimmed = note.trim()
    if (action === 'reply' && trimmed === '') {
      setError('E_VALIDATION_REPLY')
      return
    }
    if (isBlocker && action === 'accept' && blockerNeedsValue && !selectedOptionId && trimmed === '') {
      setError('E_VALIDATION_BLOCKER')
      return
    }
    busyRef.current = true
    setBusy(action); setError(null)
    try {
      const res = await decideAcceptance(acceptance.id, {
        action,
        ...(isBlocker && action === 'accept' && selectedOptionId ? { optionId: selectedOptionId } : {}),
        ...(trimmed ? { note: trimmed } : {}),
      })
      if (action === 'reply') {
        setNote('')
        toast(t('inbox.extract.acceptance.replySent', { owner: ownerLabel }), { tone: 'ok', groupKey: 'inbox:acceptance:reply' })
      } else if (isBlocker) {
        setNote('')
        setSelectedOptionId(null)
        toast(
          t(action === 'accept' ? 'inbox.extract.blocker.submitted' : 'inbox.extract.blocker.cancelled', { owner: ownerLabel }),
          { tone: 'ok', groupKey: action === 'accept' ? 'inbox:blocker:submit' : 'inbox:blocker:cancel' },
        )
      } else if (action === 'accept' && res.completedTodos && res.completedTodos.length > 0) {
        void docSync.hydrate()
        const cids = res.completedTodos.map((x) => x.changesetId).filter((x): x is string => Boolean(x))
        toast(t('inbox.extract.acceptance.acceptedWithTodos', { n: res.completedTodos.length }), {
          tone: 'ok',
          groupKey: 'inbox:acceptance:accept',
          ...(cids.length > 0
            ? {
                undo: () => {
                  void (async () => {
                    for (let i = cids.length - 1; i >= 0; i--) {
                      await docBackend().revert(cids[i]!).catch(() => undefined)
                    }
                    void docSync.hydrate()
                    await onChanged()
                    toast(t('toast.undone'))
                  })()
                },
              }
            : {}),
        })
      } else {
        toast(
          t(action === 'accept' ? 'inbox.extract.acceptance.accepted' : 'inbox.extract.acceptance.rejected'),
          { tone: 'ok', groupKey: action === 'accept' ? 'inbox:acceptance:accept' : 'inbox:acceptance:reject' },
        )
      }
      await onChanged()
      if (action === 'reply' && mobileNewestFirst) {
        headerRef.current?.closest('.mob-inbox-det-body')?.scrollTo({ top: 0, behavior: 'smooth' })
      }
    } catch (e) { setError(errorCodeOf(e)) } finally { busyRef.current = false; setBusy(null) }
  }

  const handleFallbackResummarize = async (): Promise<void> => {
    if (busy || busyRef.current) return
    busyRef.current = true
    setBusy('reply')
    setError(null)
    try {
      await decideAcceptance(acceptance.id, {
        action: 'reply',
        note: lang === 'zh' ? '请重新整理本次交付摘要与产物说明。' : 'Please re-curate the delivery summary and deliverable notes.',
      })
      toast(t('inbox.extract.acceptance.replySent', { owner: ownerLabel }), { tone: 'ok', groupKey: 'inbox:acceptance:reply' })
      await onChanged()
    } catch (e) {
      const code = errorCodeOf(e)
      setError(code)
      toast(t('inbox.extract.acceptance.error', { error: errText(t, code) }), { tone: 'danger' })
    } finally {
      busyRef.current = false
      setBusy(null)
    }
  }

  const handleRetryRework = async (): Promise<void> => {
    if (busy || busyRef.current) return
    busyRef.current = true
    setBusy('retry'); setError(null)
    try {
      const res = await retryAcceptance(acceptance.id)
      if (!res.ok) {
        setError('E_INTERNAL')
        return
      }
      toast(t('inbox.extract.acceptance.retrySent'), { tone: 'ok' })
      await onChanged()
    } catch (e) {
      setError(errorCodeOf(e))
    } finally {
      busyRef.current = false
      setBusy(null)
    }
  }

  const handleNudgeRework = async (): Promise<void> => {
    if (busy || busyRef.current) return
    busyRef.current = true
    setBusy('nudge'); setError(null)
    try {
      await decideAcceptance(acceptance.id, {
        action: 'reply',
        note: lang === 'zh' ? '请检查当前返工执行进度并回复最新状态。' : 'Please check current rework execution progress and report status.',
      })
      toast(t('inbox.extract.acceptance.nudgeSent', { owner: ownerLabel }), { tone: 'ok' })
      await onChanged()
    } catch (e) {
      setError(errorCodeOf(e))
    } finally {
      busyRef.current = false
      setBusy(null)
    }
  }

  const handleStopStalledSession = async (): Promise<void> => {
    if (!acceptance.sessionId || busy || busyRef.current) return
    busyRef.current = true
    setBusy('stop'); setError(null)
    try {
      await stopSessionHuman(acceptance.sessionId, { dropQueue: false })
      toast(t('wb.humanStop.toast'), { tone: 'ok' })
      await onChanged()
    } catch (e) {
      setError(errorCodeOf(e))
    } finally {
      busyRef.current = false
      setBusy(null)
    }
  }

  const handleSyncFileToDocs = async (f: AcceptanceFileLink, fileIndex: number, fileKey: string): Promise<void> => {
    const syncKey = `${acceptance.id}::${fileKey}`
    if (syncingKey) return
    const target = buildSyncToDocsTarget(f, {
      projectSlug,
      projectDocPath: acceptance.projectDocPath ?? linkedProject?.docPath ?? undefined,
    })
    setSyncingKey(syncKey)
    try {
      let savedDocPath: string | undefined
      try {
        const res = await syncAcceptanceFileToDoc(acceptance.id, {
          fileIndex,
          ...(f.path ? { path: f.path } : {}),
          ...(f.deviceId ? { deviceId: f.deviceId } : {}),
          targetPath: target.docPath,
        })
        if (res.ok && res.docPath) savedDocPath = res.docPath
      } catch (e) {
        const code = errorCodeOf(e)
        // Graceful fallback for older hubs without `/sync-doc`: read file bytes & commit snapshot copy directly.
        if (f.deviceId && f.path && (code === 'E_NOT_FOUND' || code === 'E_UNSUPPORTED_METHOD' || (isApiError(e) && (e.status === 404 || e.status === 405 || e.status === 501)))) {
          const raw = await fetchSessionFileBytes({ kind: 'device', deviceId: f.deviceId }, f.path)
          const text = new TextDecoder('utf-8', { fatal: false }).decode(raw.bytes)
          const dev = deviceById.get(f.deviceId)
          const body = buildSyncToDocsBody(text, {
            title: target.title,
            sourcePath: f.path,
            deviceName: f.deviceName ?? dev?.name,
            isMarkdownSource: target.isMarkdownSource,
            lang,
          })
          const committed = await docBackend().commit({
            path: target.docPath,
            body,
            lang,
            description: `Save snapshot of ${target.title}`,
          })
          if (!committed.ok) throw new Error(committed.code)
          savedDocPath = target.docPath
        } else {
          throw e
        }
      }
      if (!savedDocPath) throw new Error('E_INTERNAL')
      writeSyncedDocEntry(syncKey, savedDocPath)
      setSyncedDocs((prev) => ({ ...prev, [syncKey]: savedDocPath! }))
      void docSync.hydrate()
      toast(t('inbox.extract.acceptance.syncToDocsSuccess', { path: savedDocPath }), { tone: 'ok' })
    } catch (e) {
      toast(t('inbox.extract.acceptance.syncToDocsFailed', { error: errText(t, errorCodeOf(e)) }), { tone: 'danger' })
    } finally {
      setSyncingKey(null)
    }
  }

  const hasAttachments =
    orderedFiles.length > 0
    || orderedHtmlDocs.length > 0
    || orderedDeliverableDocs.length > 0
    || orderedUrls.length > 0
    || orderedImages.length > 0
  const hasTopUpdates = mobileNewestFirst && (hasAttachments || orderedReplies.length > 0 || isWaitingAgent)

  const renderMarkdownDocChip = (doc: AcceptanceDocLink) => {
    const label = doc.title?.trim() || baseName(doc.path)
    return (
      <button
        key={`mddoc:${doc.path}`}
        type="button"
        data-testid="acceptance-md-doc-item"
        data-doc-path={doc.path}
        title={doc.path}
        className="ext-acc-att-chip is-doc-deliverable"
        onClick={() => (onOpenDoc ? onOpenDoc(doc.path) : openDocQuickPreview({ path: doc.path, title: label }))}
      >
        <FileText size={14} aria-hidden />
        <span className="ext-acc-att-label">{label}</span>
        <span className="ext-acc-att-badge">{t('inbox.extract.acceptance.docDeliverableBadge')}</span>
      </button>
    )
  }

  const renderHtmlDocChip = (doc: AcceptanceDocLink) => {
    const label = doc.title?.trim() || baseName(doc.path)
    return (
      <button
        key={`doc:${doc.path}`}
        type="button"
        data-testid="acceptance-html-doc-item"
        data-doc-path={doc.path}
        title={doc.path}
        className="ext-acc-att-chip is-html-interactive"
        onClick={() => (onPreviewDoc ? onPreviewDoc(doc) : onOpenDoc?.(doc.path))}
      >
        <FileCode2 size={14} aria-hidden />
        <span className="ext-acc-att-label">{label}</span>
        <span className="ext-acc-att-badge">{t('inbox.extract.acceptance.interactivePreview')}</span>
      </button>
    )
  }

  const renderFileChip = (f: AcceptanceFileLink) => {
    const dev = f.deviceId ? deviceById.get(f.deviceId) : undefined
    const devName = f.deviceId ? (f.deviceName ?? dev?.name ?? f.deviceId) : t('wb.preview.hubHosted')
    const hasHubCopy = Boolean(f.attachmentId)
    const devOnline = hasHubCopy || (dev ? dev.state !== 'offline' : true)
    const displayPath = f.path || f.name || f.attachmentId || 'file'
    const isHtmlFile = isHtmlDocPath(displayPath) || Boolean(f.mimeType && /^text\/html\b/i.test(f.mimeType))
    const fileKey = openFileKey({ path: displayPath, deviceId: f.deviceId, attachmentId: f.attachmentId })
    const isOpen = activeFileKey === fileKey
    const label = f.title?.trim() || f.name?.trim() || baseName(displayPath)
    const sizeLabel = f.size !== undefined && f.size > 0 ? formatBytes(f.size) : undefined
    const rawIdx = linkedFiles.indexOf(f)
    const syncKey = `${acceptance.id}::${fileKey}`
    const savedDocPath = syncedDocs[syncKey]
    const isSyncing = syncingKey === syncKey
    const canSyncToDocs = Boolean((f.deviceId && f.path) || f.attachmentId)
    const tip = [
      f.deviceId && f.path
        ? `${devName}${!devOnline ? ` (${t('inbox.extract.acceptance.deviceOffline')})` : ''} · ${f.path}`
        : `${t('wb.preview.hubHosted')} · ${label}`,
      sizeLabel,
      f.description?.trim(),
    ].filter(Boolean).join('\n')
    return (
      <span key={fileKey} className="ext-acc-file-chip-wrap">
        <button
          type="button"
          data-testid="acceptance-file-item"
          data-file-path={f.path || undefined}
          data-device-id={f.deviceId || undefined}
          data-attachment-id={f.attachmentId || undefined}
          data-html-interactive={isHtmlFile ? 'true' : undefined}
          aria-current={isOpen ? 'true' : undefined}
          title={tip}
          className={cx('ext-acc-att-chip', isHtmlFile && 'is-html-interactive', isOpen && 'is-active', !devOnline && 'is-offline')}
          onClick={() => onOpenFile?.({ ...f, ...(f.deviceId ? { deviceName: devName } : {}) })}
        >
          <FileTypeIcon name={baseName(displayPath)} size={14} />
          <span className="ext-acc-att-label">{label}</span>
          {isHtmlFile && <span className="ext-acc-att-badge">{t('inbox.extract.acceptance.interactivePreview')}</span>}
          {sizeLabel && <span className="ext-acc-att-size">{sizeLabel}</span>}
          {!devOnline && <span className="ext-acc-off-dot" title={t('inbox.extract.acceptance.deviceOffline')} aria-hidden />}
        </button>
        {canSyncToDocs && (
          savedDocPath ? (
            <button
              type="button"
              className="ext-acc-sync-btn is-saved"
              data-testid="acceptance-synced-doc-open"
              title={`${savedDocPath} · ${t('inbox.extract.acceptance.syncToDocsHint')}`}
              onClick={() => (onOpenDoc ? onOpenDoc(savedDocPath) : openDocQuickPreview({ path: savedDocPath, title: label }))}
            >
              <BookmarkCheck size={12} aria-hidden />
              <span>{t('inbox.extract.acceptance.syncedToDocsOpen')}</span>
            </button>
          ) : (
            <button
              type="button"
              className="ext-acc-sync-btn"
              data-testid="acceptance-sync-to-docs"
              disabled={isSyncing || !devOnline}
              title={t('inbox.extract.acceptance.syncToDocsHint')}
              onClick={() => void handleSyncFileToDocs(f, rawIdx >= 0 ? rawIdx : 0, fileKey)}
            >
              {isSyncing ? <Loader2 size={12} className="cx-spin" aria-hidden /> : <BookmarkPlus size={12} aria-hidden />}
              <span>{isSyncing ? t('inbox.extract.acceptance.syncingToDocs') : t('inbox.extract.acceptance.syncToDocs')}</span>
            </button>
          )
        )}
      </span>
    )
  }

  const deliverablePrimaryCount = orderedFiles.length + orderedHtmlDocs.length + orderedDeliverableDocs.length

  const attachmentsBlock = (
    <>
      {acceptance.diffSnapshot && (
        <DiffSnapshotBlock
          snapshot={acceptance.diffSnapshot}
          testIdPrefix={`acceptance-diff-${acceptance.id}`}
        />
      )}

      {deliverablePrimaryCount > 0 && (
        <div className="ext-acc-sec" data-testid={`acceptance-files-${acceptance.id}`}>
          <div className="ext-acc-sec-h">{t('inbox.extract.acceptance.filesCount', { n: deliverablePrimaryCount })}</div>
          <div className="ext-acc-att-strip">
            {mobileNewestFirst ? (
              <>
                {orderedDeliverableDocs.map(renderMarkdownDocChip)}
                {orderedFiles.map(renderFileChip)}
                {orderedHtmlDocs.map(renderHtmlDocChip)}
              </>
            ) : (
              <>
                {orderedDeliverableDocs.map(renderMarkdownDocChip)}
                {orderedHtmlDocs.map(renderHtmlDocChip)}
                {orderedFiles.map(renderFileChip)}
              </>
            )}
          </div>
        </div>
      )}

      {orderedUrls.length > 0 && (
        <div className="ext-acc-sec" data-testid={`acceptance-links-${acceptance.id}`}>
          <div className="ext-acc-sec-h">{t('inbox.extract.acceptance.linksCount', { n: orderedUrls.length })}</div>
          <div className="ext-acc-att-strip">
            {orderedUrls.map((l) => {
              const label = linkDisplayLabel(l.url, l.title)
              const tip = [l.url, l.description?.trim()].filter(Boolean).join('\n')
              return (
                <span key={l.url} className="ext-acc-url-chip-wrap">
                  <a
                    href={l.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    data-testid="acceptance-link-item"
                    className="ext-acc-att-chip"
                    title={tip}
                    onClick={(e) => {
                      if (onOpenLink) {
                        e.preventDefault()
                        onOpenLink(l.url)
                      }
                    }}
                  >
                    <Globe size={13} aria-hidden />
                    <span className="ext-acc-att-label">{label}</span>
                    <ExternalLink size={11} className="ext-acc-att-ext" aria-hidden />
                  </a>
                  {onOpenLink && (
                    <button
                      type="button"
                      className="ext-acc-url-ext"
                      aria-label={t('inbox.extract.acceptance.openExternalLink')}
                      title={t('inbox.extract.acceptance.openExternalLink')}
                      onClick={() => openExternal(l.url)}
                    >
                      <ExternalLink size={12} aria-hidden />
                    </button>
                  )}
                </span>
              )
            })}
          </div>
        </div>
      )}

      {orderedImages.length > 0 && (
        <div className="ext-acc-sec" data-testid={`acceptance-images-${acceptance.id}`}>
          <div className="ext-acc-sec-h">{t('inbox.extract.acceptance.images')}</div>
          <div className="ext-img-grid">
            {orderedImages.map((img, idx) => {
              const dev = img.deviceId ? deviceById.get(img.deviceId) : undefined
              const devOnline = dev ? dev.state !== 'offline' : true
              const devName = img.deviceName ?? dev?.name
              const key = img.deviceId && img.path
                ? `dev:${img.deviceId}:${img.path}`
                : img.attachmentId
                  ? `att:${img.attachmentId}`
                  : `url:${img.url ?? String(idx)}`
              return (
                <AcceptanceImageThumb
                  key={key}
                  image={img}
                  deviceOnline={devOnline}
                  deviceName={devName}
                  onPreview={onPreviewImage}
                />
              )
            })}
          </div>
        </div>
      )}
    </>
  )

  const reportBodyBlock = isBlocker ? (
    <>
      {actionNeededText !== '' && (
        <AcceptanceMarkdown
          text={actionNeededText}
          className="ext-blocker-need"
          onOpenDoc={onOpenDoc}
          onPreviewDoc={onPreviewDoc}
          onOpenLink={onOpenLink}
        />
      )}
      {contextText !== '' && (
        <div className="ext-acc-sec">
          <div className="ext-acc-sec-h">{t('inbox.extract.blocker.stuckAt')}</div>
          <AcceptanceMarkdown
            text={contextShown}
            onOpenDoc={onOpenDoc}
            onPreviewDoc={onPreviewDoc}
            onOpenLink={onOpenLink}
          />
          {contextLong && (
            <button type="button" className="ext-link" aria-expanded={contextExpanded} onClick={() => setContextExpanded(!contextExpanded)}>
              {contextExpanded ? t('inbox.extract.acceptance.collapse') : t('inbox.extract.acceptance.expand')}
            </button>
          )}
        </div>
      )}
      {usageHintText !== '' && (
        <div className="ext-acc-sec">
          <div className="ext-acc-sec-h">{t('inbox.extract.blocker.usageHint')}</div>
          <AcceptanceMarkdown
            text={usageHintText}
            muted
            onOpenDoc={onOpenDoc}
            onPreviewDoc={onPreviewDoc}
            onOpenLink={onOpenLink}
          />
        </div>
      )}
      {options.length > 0 && !rejecting && (
        <div className="ext-acc-sec">
          <div className="ext-acc-sec-h">{t('inbox.extract.blocker.options')}</div>
          <div className="ext-opt-list" role="radiogroup" aria-label={t('inbox.extract.blocker.options')}>
            {options.map((opt) => {
              const selected = selectedOptionId === opt.id
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  disabled={busy !== null}
                  data-testid={`blocker-opt-${opt.id}`}
                  className={cx('ext-opt-btn', selected && 'is-selected')}
                  onClick={() => {
                    setSelectedOptionId((cur) => (cur === opt.id && allowCustomInput ? null : opt.id))
                    if (error === 'E_VALIDATION_BLOCKER') setError(null)
                  }}
                >
                  <strong>{opt.label}</strong>
                  {opt.hint && <span>{opt.hint}</span>}
                </button>
              )
            })}
          </div>
        </div>
      )}
    </>
  ) : (
    <>
      {summary !== '' ? (
        <div className="ext-acc-sec">
          {hasTopUpdates && <div className="ext-acc-sec-h">{t('inbox.extract.acceptance.originalReport')}</div>}
          <AcceptanceMarkdown
            text={shown}
            onOpenDoc={onOpenDoc}
            onPreviewDoc={onPreviewDoc}
            onOpenLink={onOpenLink}
          />
          {long && (
            <button type="button" className="ext-link" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
              {expanded ? t('inbox.extract.acceptance.collapse') : t('inbox.extract.acceptance.expand')}
            </button>
          )}
        </div>
      ) : contextText === '' ? (
        <p className="ext-faint">{t('inbox.extract.acceptance.noSummary')}</p>
      ) : null}

      {contextText !== '' && (
        <div className="ext-acc-sec">
          {summary !== '' && <div className="ext-acc-sec-h">{t('inbox.extract.acceptance.context')}</div>}
          <AcceptanceMarkdown
            text={contextShown}
            onOpenDoc={onOpenDoc}
            onPreviewDoc={onPreviewDoc}
            onOpenLink={onOpenLink}
          />
          {contextLong && (
            <button type="button" className="ext-link" aria-expanded={contextExpanded} onClick={() => setContextExpanded(!contextExpanded)}>
              {contextExpanded ? t('inbox.extract.acceptance.collapse') : t('inbox.extract.acceptance.expand')}
            </button>
          )}
        </div>
      )}

      {criteria.length > 0 && (
        <div className="ext-acc-sec">
          <div className="ext-acc-sec-h">{t('inbox.extract.acceptance.criteria')}</div>
          <ul className="ext-acc-criteria">
            {criteria.map((c, i) => (
              <li key={i}>
                <AcceptanceMarkdown
                  text={c}
                  compact
                  onOpenDoc={onOpenDoc}
                  onPreviewDoc={onPreviewDoc}
                  onOpenLink={onOpenLink}
                />
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  )

  const todosNoteBlock = !isBlocker && linkedTodos.length > 0 && !linksOpen ? (
    <button type="button" className="ext-acc-todo-note" onClick={() => setLinksOpen(true)}>
      <CheckSquare size={12} aria-hidden />
      <span>{t('inbox.extract.acceptance.todosAutoNote', { n: linkedTodos.length })}</span>
    </button>
  ) : null

  const waitingReplyTurn = (liveness.kind === 'reworking' || liveness.kind === 'drafting' || liveness.kind === 'dispatch_error' || liveness.kind === 'silence_stall') ? (
    <div
      className={cx(
        'ext-chat-turn is-agent is-waiting',
        liveness.kind === 'dispatch_error' && 'is-liveness-err',
        liveness.kind === 'silence_stall' && 'is-liveness-stall',
      )}
      role="status"
      data-testid={`waiting-agent-banner-${acceptance.id}`}
      data-liveness={liveness.kind}
    >
      <div className="ext-chat-agent-bubble is-waiting">
        <div className="ext-chat-head is-solo">
          <span className="ext-chat-head-left">
            {liveness.kind === 'dispatch_error' || liveness.kind === 'silence_stall' ? (
              <AlertTriangle size={13} aria-hidden />
            ) : (
              <span className="ext-chat-status-dot is-waiting is-pulse" aria-hidden />
            )}
            <span className="ext-chat-who">
              {liveness.kind === 'drafting'
                ? t('inbox.extract.acceptance.draftingNotice')
                : liveness.kind === 'dispatch_error'
                  ? t('inbox.extract.acceptance.dispatchErrorTitle')
                  : liveness.kind === 'silence_stall'
                    ? t('inbox.extract.acceptance.silenceStallNotice')
                    : t('inbox.extract.acceptance.reworkingElapsed', { elapsed: formatElapsedCompact(liveness.elapsedMs, lang) })}
            </span>
          </span>
          {liveness.showRetry && (
            <Button
              size="sm"
              variant="secondary"
              disabled={busy !== null}
              data-testid={`acceptance-retry-${acceptance.id}`}
              onClick={() => void handleRetryRework()}
            >
              <RefreshCw size={12} className={busy === 'retry' ? 'cx-spin' : undefined} aria-hidden />
              <span>{t('inbox.extract.acceptance.retryRework')}</span>
            </Button>
          )}
        </div>
        {liveness.kind === 'dispatch_error' && (
          <p className="ext-liveness-detail">
            {liveness.reason || t('inbox.extract.acceptance.dispatchErrorFallback')}
          </p>
        )}
        {liveness.kind === 'reworking' && liveness.latestStep && (
          <p className="ext-liveness-detail">{liveness.latestStep}</p>
        )}
        {liveness.showStallActions && (
          <div className="ext-liveness-acts" data-testid={`acceptance-stall-actions-${acceptance.id}`}>
            {acceptance.sessionId && onOpenSession && (
              <Button size="sm" variant="secondary" onClick={() => onOpenSession(acceptance.sessionId!)}>
                <MessageSquare size={12} aria-hidden />
                <span>{t('inbox.extract.acceptance.viewSession')}</span>
              </Button>
            )}
            <Button size="sm" variant="secondary" disabled={busy !== null} onClick={() => void handleNudgeRework()}>
              <BellRing size={12} aria-hidden />
              <span>{t('inbox.extract.acceptance.nudgeRework')}</span>
            </Button>
            {acceptance.sessionId && (
              <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => void handleStopStalledSession()}>
                <Square size={11} aria-hidden />
                <span>{t('inbox.extract.acceptance.stopRework')}</span>
              </Button>
            )}
          </div>
        )}
      </div>
    </div>
  ) : null

  const repliesThread = (orderedReplies.length > 0 || waitingReplyTurn) ? (
    <div className="ext-acc-thread" data-testid={`card-replies-${acceptance.id}`} aria-label={t('inbox.extract.acceptance.replies')}>
      {mobileNewestFirst && waitingReplyTurn}
      {orderedReplies.map((rep) => (
        rep.by === 'user' ? (
          <div key={rep.id} className="ext-chat-turn is-user" data-reply-id={rep.id}>
            <div className="ext-chat-bubble">
              <PlainTextWithLinks
                text={rep.text}
                onOpenUrl={onOpenLink}
                onOpenDoc={(docPath, label) => {
                  if (isHtmlDocPath(docPath) && onPreviewDoc) {
                    onPreviewDoc({ path: docPath, ...(label ? { title: label } : {}) })
                  } else if (onOpenDoc) {
                    onOpenDoc(docPath)
                  } else {
                    const encoded = docPath.split('/').map((s) => encodeURIComponent(s)).join('/')
                    window.location.hash = `#/docs/${encoded}`
                  }
                }}
              />
            </div>
            <span className="ext-chat-time">{safeRelTime(rep.createdAt, lang)}</span>
          </div>
        ) : (
          <div key={rep.id} className="ext-chat-turn is-agent" data-reply-id={rep.id}>
            <div className="ext-chat-agent-bubble">
              <div className="ext-chat-head">
                <span className="ext-chat-head-left">
                  <span className="ext-chat-status-dot" aria-hidden />
                  <span className="ext-chat-who">
                    {t(rep.action === 'reply' ? 'inbox.extract.acceptance.replyByAgentReply' : 'inbox.extract.acceptance.replyByAgent', { owner: ownerLabel })}
                  </span>
                </span>
                <span className="ext-chat-time">{safeRelTime(rep.createdAt, lang)}</span>
              </div>
              <AcceptanceMarkdown
                text={rep.text}
                className="ext-chat-agent-body"
                onOpenDoc={onOpenDoc}
                onPreviewDoc={onPreviewDoc}
                onOpenLink={onOpenLink}
              />
            </div>
          </div>
        )
      ))}
      {!mobileNewestFirst && waitingReplyTurn}
    </div>
  ) : null

  return (
    <Card
      as="article"
      className={cx('ext-card ext-acc', stickyDock && 'is-sticky-dock', mobileNewestFirst && 'is-newest-first', isWaitingAgent && 'is-waiting-agent', isStaleNoReply && 'is-stale-no-reply')}
      aria-label={cardTitle}
      data-testid={isBlocker ? `blocker-card-${acceptance.id}` : `acceptance-card-${acceptance.id}`}
      data-card-id={acceptance.id}
      data-card-kind={isBlocker ? 'blocker' : 'acceptance'}
      data-turn-state={turnState}
      data-newest-first={mobileNewestFirst ? 'true' : undefined}
    >
      {/* Minimal single-row meta header + collapsible linked-context drawer */}
      <header ref={headerRef} className="ext-acc-header">
        <div className="ext-acc-meta">
          <div className="ext-acc-meta-main">
            {((isBlocker && !isWaitingAgent) || isStaleNoReply) && <span className="ext-se-dot" aria-hidden />}
            <span className="ext-acc-owner">{ownerLabel}</span>
            {accCreatedRel && (
              <>
                <span className="ext-acc-dot" aria-hidden>·</span>
                <span className="ext-acc-rel">{accCreatedRel}</span>
              </>
            )}
            {isBlocker && (
              <span className="ext-low">{t(`inbox.extract.blocker.kind.${acceptance.blockerKind ?? 'input'}`)}</span>
            )}
            {isWaitingAgent && (
              <span className="ext-waiting-badge" data-testid={`waiting-agent-badge-${acceptance.id}`}>
                {t('inbox.extract.acceptance.waitingAgentBadge', { owner: ownerLabel })}
              </span>
            )}
            {isStaleNoReply && (
              <span className="ext-stale-badge" data-testid={`stale-no-reply-badge-${acceptance.id}`}>
                {t('inbox.extract.acceptance.staleBadge')}
              </span>
            )}
            {hasNewAgentReply && (
              <span className="ext-agent-badge" data-testid={`agent-replied-badge-${acceptance.id}`}>
                {t('inbox.extract.acceptance.repliedBadge')}
              </span>
            )}
            {!isBlocker && acceptance.proposalId && (
              <span className="ext-acc-proposal">{t('inbox.extract.acceptance.proposal', { id: shortId(acceptance.proposalId) })}</span>
            )}
          </div>
          {contextLinkCount > 0 && (
            <button
              type="button"
              className={cx('ext-acc-ctx-toggle', linksOpen && 'is-open')}
              aria-expanded={linksOpen}
              onClick={() => setLinksOpen((v) => !v)}
            >
              <span>{t('inbox.extract.acceptance.linkedCount', { n: contextLinkCount })}</span>
              <ChevronDown size={13} aria-hidden />
            </button>
          )}
        </div>

        {linksOpen && contextLinkCount > 0 && (
          <div className="ext-acc-ctx-drawer">
            <div className="ext-chips">
              {acceptance.projectId && onOpenProject && (
                <button
                  type="button"
                  className="ext-ctx-chip"
                  onClick={() => onOpenProject(acceptance.projectId!)}
                >
                  <Folder size={13} aria-hidden />
                  <span>{t('inbox.extract.acceptance.openProject', { name: projectName ?? shortId(acceptance.projectId) })}</span>
                </button>
              )}
              {acceptance.sessionId && onOpenSession && (
                <button
                  type="button"
                  className="ext-ctx-chip"
                  onClick={() => onOpenSession(acceptance.sessionId!)}
                >
                  <MessageSquare size={13} aria-hidden />
                  <span>{t('inbox.extract.acceptance.openSession', { title: acceptance.sessionTitle?.trim() || shortId(acceptance.sessionId) })}</span>
                </button>
              )}
              {acceptance.ownerSessionId && acceptance.ownerSessionId !== acceptance.sessionId && onOpenSession && (
                <button
                  type="button"
                  className="ext-ctx-chip"
                  onClick={() => onOpenSession(acceptance.ownerSessionId!)}
                >
                  <MessageSquare size={13} aria-hidden />
                  <span>{t('inbox.extract.acceptance.openOwnerSession', { owner: ownerLabel })}</span>
                </button>
              )}
              {(onOpenDoc || onPreviewDoc) && docLinks.map((doc) => {
                const label = doc.title?.trim() || doc.path.split('/').pop() || doc.path
                const isHtml = isHtmlDocPath(doc.path)
                return (
                  <button
                    key={doc.path}
                    type="button"
                    className="ext-ctx-chip"
                    title={doc.path}
                    onClick={() => (isHtml && onPreviewDoc ? onPreviewDoc(doc) : onOpenDoc?.(doc.path))}
                  >
                    {isHtml ? <FileCode2 size={13} aria-hidden /> : <FileText size={13} aria-hidden />}
                    <span>{t('inbox.extract.acceptance.openDoc', { title: label })}</span>
                  </button>
                )
              })}
            </div>
            {!isBlocker && linkedTodos.length > 0 && (
              <div className="ext-acc-drawer-todos" data-testid={`acceptance-todos-${acceptance.id}`}>
                <div className="ext-acc-sec-h">{t('inbox.extract.acceptance.linkedTodos')}</div>
                <div className="ext-todo-list">
                  {linkedTodos.map((td) => (
                    <button
                      key={td.todoId}
                      type="button"
                      className="ext-todo-chip"
                      disabled={!onOpenDoc}
                      title={td.docPath}
                      onClick={() => onOpenDoc?.(td.docPath)}
                    >
                      <CheckSquare size={13} aria-hidden />
                      <span>{td.text?.trim() || td.todoId}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        <h3 className="ext-title">{cardTitle}</h3>
        {liveness.showPausedNotice && (
          <p className="ext-turn-banner is-paused" role="status" data-testid={`paused-human-banner-${acceptance.id}`}>
            <PauseCircle size={13} aria-hidden />
            <span>{t('inbox.extract.acceptance.pausedByHumanNotice')}</span>
          </p>
        )}
        {liveness.showFallbackNotice && (
          <div className="ext-turn-banner is-fallback" role="status" data-testid={`fallback-90s-banner-${acceptance.id}`}>
            <span>{t('inbox.extract.acceptance.fallback90sNotice')}</span>
            {!acceptance.userLockedAt && (
              <button
                type="button"
                className="ext-link"
                disabled={busy !== null}
                onClick={() => void handleFallbackResummarize()}
              >
                {busy === 'reply' ? t('common.loading') : t('inbox.extract.acceptance.fallbackResummarize')}
              </button>
            )}
          </div>
        )}
        {isStaleNoReply && (
          <p className="ext-turn-banner is-stale" role="status" data-testid={`stale-no-reply-banner-${acceptance.id}`}>
            {t('inbox.extract.acceptance.staleNotice', { owner: ownerLabel })}
          </p>
        )}
      </header>

      {mobileNewestFirst ? (
        <>
          {/* Mobile newest-first: latest deliverables & newest replies appear right at the top */}
          {hasAttachments && (
            <div className="ext-acc-top-updates" data-testid={`acceptance-mobile-attachments-${acceptance.id}`}>
              {attachmentsBlock}
            </div>
          )}
          {repliesThread && (
            <div className="ext-acc-sec" data-testid={`acceptance-latest-replies-${acceptance.id}`}>
              {orderedReplies.length > 0 && (
                <div className="ext-acc-sec-h">{t('inbox.extract.acceptance.latestRepliesCount', { n: orderedReplies.length })}</div>
              )}
              {repliesThread}
            </div>
          )}
          {hasTopUpdates && <hr className="ext-acc-divider" />}
          <div className="ext-acc-report">
            {reportBodyBlock}
            {todosNoteBlock}
          </div>
        </>
      ) : (
        <>
          {/* ZONE 1: Full Agent-Written Report — borderless calm prose, 100% preserved */}
          <div className="ext-acc-report">
            {reportBodyBlock}
            {attachmentsBlock}
            {todosNoteBlock}
          </div>

          {/* ZONE 2: Full Chat-Style Reply Thread (ALL replies visible, zero heavy bordered cards) */}
          {repliesThread && (
            <>
              <hr className="ext-acc-divider" />
              {repliesThread}
            </>
          )}
        </>
      )}

      {/* Sticky Chat-Style Composer & Decision Dock */}
      <div className="ext-acc-dock">
        {error && (
          <p className="ext-error" role="alert">
            {error === 'E_VALIDATION_REPLY'
              ? t('inbox.extract.acceptance.replyRequired')
              : error === 'E_VALIDATION_BLOCKER'
                ? t('inbox.extract.blocker.inputRequired')
                : t('inbox.extract.acceptance.error', { error: errText(t, error) })}
          </p>
        )}

        <div className="ext-acc-composer">
          {(!isBlocker || allowCustomInput || rejecting) && (
            isBlocker && sensitiveInput && !rejecting ? (
              <div className="ext-acc-secret-wrap">
                <input
                  id={`ext-acc-note-${acceptance.id}`}
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  data-testid={`blocker-sensitive-input-${acceptance.id}`}
                  className="input ext-secret-input"
                  placeholder={t('inbox.extract.blocker.sensitivePlaceholder')}
                  value={note}
                  disabled={busy !== null}
                  onChange={(e) => {
                    setNote(e.target.value)
                    if (error === 'E_VALIDATION_BLOCKER' || error === 'E_VALIDATION_REPLY') setError(null)
                  }}
                />
                <p className="ext-secret-hint"><Lock size={12} aria-hidden />{t('inbox.extract.blocker.sensitiveHint')}</p>
              </div>
            ) : (
              <AutoGrowTextarea
                id={`ext-acc-note-${acceptance.id}`}
                className="ext-acc-input"
                minRows={1}
                maxLength={2000}
                aria-label={
                  isBlocker
                    ? t(rejecting ? 'inbox.extract.blocker.cancelReason' : 'inbox.extract.blocker.inputLabel')
                    : t(rejecting ? 'inbox.extract.acceptance.rejectReason' : 'inbox.extract.note.acceptanceLabel')
                }
                placeholder={
                  isBlocker
                    ? t(rejecting ? 'inbox.extract.note.rejectPlaceholder' : 'inbox.extract.blocker.inputPlaceholder')
                    : rejecting
                      ? t('inbox.extract.acceptance.rejectReason')
                      : t('inbox.extract.acceptance.composerPlaceholder', { owner: ownerLabel })
                }
                value={note}
                disabled={busy !== null}
                onChange={(e) => {
                  setNote(e.target.value)
                  if (error === 'E_VALIDATION_REPLY' || error === 'E_VALIDATION_BLOCKER') setError(null)
                }}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && note.trim() !== '' && !rejecting && !sensitiveInput) {
                    e.preventDefault()
                    void decide('reply')
                  }
                }}
              />
            )
          )}

          {rejecting ? (
            <div className="ext-acc-dock-bar">
              <div className="ext-acc-dock-left">
                <Button size="sm" variant="danger" disabled={busy !== null} onClick={() => void decide('reject')}>
                  {busy === 'reject' ? t('common.loading') : t(isBlocker ? 'inbox.extract.blocker.cancelConfirm' : 'inbox.extract.acceptance.rejectConfirm')}
                </Button>
                <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => setRejecting(false)}>
                  {t('common.cancel')}
                </Button>
              </div>
            </div>
          ) : isBlocker ? (
            <div className="ext-acc-dock-bar">
              <div className="ext-acc-dock-left">
                <Button
                  size="sm"
                  variant={emphasized ? 'primary' : 'secondary'}
                  disabled={busy !== null || (blockerNeedsValue && !selectedOptionId && note.trim() === '')}
                  onClick={() => void decide('accept')}
                >
                  {busy === 'accept' ? t('common.loading') : t('inbox.extract.blocker.submit')}
                </Button>
                <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => setRejecting(true)}>
                  {t('inbox.extract.blocker.cancel')}
                </Button>
              </div>
              {allowCustomInput && !sensitiveInput && (
                <Button size="sm" variant="secondary" disabled={busy !== null || note.trim() === ''} onClick={() => void decide('reply')}>
                  {busy === 'reply' ? t('common.loading') : t('inbox.extract.acceptance.sendReply')}
                </Button>
              )}
            </div>
          ) : (
            <div className="ext-acc-dock-bar">
              <div className="ext-acc-dock-left">
                <Button size="sm" variant={emphasized ? 'primary' : 'secondary'} disabled={busy !== null} data-testid={`acceptance-accept-${acceptance.id}`} onClick={() => void decide('accept')}>
                  {busy === 'accept' ? t('common.loading') : t('inbox.extract.acceptance.accept')}
                </Button>
                <Button size="sm" variant="ghost" className="ext-acc-reject-btn" disabled={busy !== null} data-testid={`acceptance-discard-${acceptance.id}`} onClick={() => setRejecting(true)}>
                  {t('inbox.extract.acceptance.reject')}
                </Button>
                {acceptance.taskId && (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="ext-acc-cancel-ticket-btn"
                    disabled={busy !== null}
                    data-testid={`acceptance-cancel-ticket-${acceptance.id}`}
                    onClick={() => setCancelModalOpen(true)}
                  >
                    <XCircle size={12} aria-hidden />
                    <span>{t('inbox.extract.acceptance.cancelTicket')}</span>
                  </Button>
                )}
              </div>
              <Button size="sm" variant="secondary" disabled={busy !== null || note.trim() === ''} data-testid={`acceptance-rework-${acceptance.id}`} onClick={() => void decide('reply')}>
                {busy === 'reply' ? t('common.loading') : t('inbox.extract.acceptance.requestRework')}
              </Button>
            </div>
          )}
        </div>
      </div>
      {acceptance.taskId && (
        <CancelTicketModal
          open={cancelModalOpen}
          taskId={acceptance.taskId}
          title={cardTitle}
          sessionId={acceptance.sessionId}
          linkedTodoCountHint={linkedTodos.length}
          onClose={() => setCancelModalOpen(false)}
          onCancelled={async () => {
            clearAcceptanceAcrossSurfaces(acceptance, 'cancel')
            await onChanged()
          }}
          onOpenSessionDiff={
            onOpenSessionDiff
              ? onOpenSessionDiff
              : onOpenSession
                ? (sid, filePath) => {
                    requestOpenSessionDiff(sid, filePath)
                    onOpenSession(sid)
                  }
                : undefined
          }
        />
      )}
    </Card>
  )
}

/* ---------------- Chief request to stop or archive a user-started session ---------------- */
export function SessionConfirmCard({
  confirmation,
  onChanged,
  onOpenSession,
  emphasized,
}: {
  confirmation: SessionConfirmation
  onChanged: () => Promise<void>
  onOpenSession?: (sessionId: string) => void
  emphasized?: boolean
}) {
  const t = useT(), lang = useLang()
  const { toast, agents } = useStore()
  const liveSessions = useLiveSessions()
  const liveProjects = useLiveProjects({ status: 'active', includeStats: false })
  const [busy, setBusy] = useState<'approve' | 'reject' | null>(null)
  const [rejecting, setRejecting] = useState(false)
  const [reason, setReason] = useState('')
  const [error, setError] = useState<string | null>(null)
  const sessionProject = useMemo(() => {
    const sess = liveSessions.data.find((s) => s.id === confirmation.sessionId)
    return sess?.projectId ? liveProjects.data.find((p) => p.id === sess.projectId) : undefined
  }, [liveSessions.data, liveProjects.data, confirmation.sessionId])

  const actionLabel = t(confirmation.action === 'agent_stop' ? 'inbox.extract.confirm.agentStop' : 'inbox.extract.confirm.sessionArchive')
  const safeTitle = confirmation.privacy !== 'normal'
    ? t('inbox.extract.confirm.privateTitle')
    : (confirmation.sessionTitle ?? '').trim() || t('inbox.live.untitled')
  const safeReason = (confirmation.reason ?? '').trim()
  const createdRel = safeRelTime(confirmation.createdAt, lang)
  const uiAgentKey = confirmation.deviceId ? `${confirmation.deviceId}:${confirmation.agentId}` : confirmation.agentId
  const agentName = agents.find((a) => a.id === uiAgentKey || a.id === confirmation.agentId)?.name ?? (confirmation.agentId || '—')
  const deviceName = confirmation.deviceName ?? confirmation.deviceId ?? t('inbox.extract.confirm.unknownDevice')

  const decide = async (action: 'approve' | 'reject'): Promise<void> => {
    if (busy) return
    setBusy(action)
    setError(null)
    try {
      const r = await decideSessionConfirmation(confirmation.id, {
        action,
        ...(action === 'reject' && reason.trim() ? { reason: reason.trim() } : {}),
      })
      if (!r.ok) {
        const code = r.code ?? 'E_CONFLICT'
        setError(code)
        toast(t('inbox.extract.confirm.error', { error: errText(t, code) }), { tone: 'danger' })
        return
      }
      toast(
        t(
          action === 'reject'
            ? 'inbox.extract.confirm.rejected'
            : confirmation.action === 'agent_stop'
              ? 'inbox.extract.confirm.approvedStop'
              : 'inbox.extract.confirm.approvedArchive',
        ),
        { tone: 'ok' },
      )
      await onChanged()
    } catch (e) {
      const code = isApiError(e) ? e.code : errorCodeOf(e)
      setError(code)
      toast(t('inbox.extract.confirm.error', { error: errText(t, code) }), { tone: 'danger' })
    } finally {
      setBusy(null)
    }
  }

  return (
    <Card as="article" className="ext-card" aria-label={safeTitle} data-testid={`session-confirm-card-${confirmation.id}`}>
      <div className="ext-meta">
        <span className="ext-kind">{actionLabel}</span>
        {confirmation.dropQueue && <span className="ext-low">{t('inbox.extract.confirm.dropQueue')}</span>}
        {createdRel && <span className="ext-time">{createdRel}</span>}
      </div>
      <h3 className="ext-title">{safeTitle}</h3>
      {sessionProject && (
        <p className="ext-proj-badge">
          <Folder size={13} aria-hidden />
          <span>{t('projects.inbox.badge', { name: sessionProject.name, device: sessionProject.deviceName ?? sessionProject.deviceId, root: sessionProject.rootPath })}</span>
        </p>
      )}
      <p className="ext-target-line">{t('inbox.extract.confirm.agentDevice', { agent: agentName, device: deviceName })}</p>
      {safeReason !== '' && (
        <p className="ext-why">{t('inbox.extract.confirm.reasonLabel')}：{safeReason}</p>
      )}
      {error && <p className="ext-error" role="alert">{t('inbox.extract.confirm.error', { error: errText(t, error) })}</p>}
      {rejecting ? (
        <div className="ext-ignore">
          <label className="field-label" htmlFor={`ext-conf-reason-${confirmation.id}`}>{t('inbox.extract.confirm.rejectReason')}</label>
          <AutoGrowTextarea
            id={`ext-conf-reason-${confirmation.id}`}
            className="input ext-reason"
            minRows={2}
            maxLength={500}
            placeholder={t('inbox.extract.confirm.rejectPlaceholder')}
            value={reason}
            disabled={busy !== null}
            onChange={(e) => setReason(e.target.value)}
          />
          <div className="ext-actions">
            <Button size="sm" disabled={busy !== null} onClick={() => void decide('reject')}>
              {busy === 'reject' ? t('common.loading') : t('inbox.extract.confirm.rejectConfirm')}
            </Button>
            <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => { setRejecting(false); setReason('') }}>
              {t('common.cancel')}
            </Button>
          </div>
        </div>
      ) : (
        <div className="ext-actions">
          <Button size="sm" variant={emphasized ? 'primary' : 'secondary'} disabled={busy !== null} onClick={() => void decide('approve')}>
            {busy === 'approve'
              ? t('common.loading')
              : t(confirmation.action === 'agent_stop' ? 'inbox.extract.confirm.approveStop' : 'inbox.extract.confirm.approveArchive')}
          </Button>
          <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => setRejecting(true)}>
            {t('inbox.extract.confirm.reject')}
          </Button>
          {onOpenSession && (
            <Button size="sm" variant="ghost" disabled={busy !== null} onClick={() => onOpenSession(confirmation.sessionId)}>
              {t('inbox.live.openSession')}
            </Button>
          )}
        </div>
      )}
    </Card>
  )
}
