/**
 * Orca-style memoized message rows (User, Assistant with smooth streaming + Bot Personal skin, Hub activity,
 * Document undo receipt, TurnHeader). Every row is strictly memoized on COW `TNode` references.
 */
import { memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react'
import { Activity, Pencil, Reply } from 'lucide-react'
import { Check, ChevronDown, Copy, FileText, GitFork } from '../../ui/icons'
import { copyText } from '../../lib/clipboard'
import { fetchAttachmentBlobUrl, invalidateAttachmentBlobUrl, isImageAttachment } from '../../lib/api/attachments'
import { downloadAttachmentFile } from '../inspector/viewers/fileLoader'
import { errText } from '../live/errors'
import { getHub } from '../../lib/api/hub'
import { loadDraftBlob } from '../chat/draftBlobStore'
import { StateDot, UserMessageBubble, type MarkdownFileMentions } from '@deepseek-ai/dsh-client-ui-primitives'
import { OrcaDisclosureRow } from './OrcaDisclosureRow'
import type { Session } from '../../data/types'
import type { PageProps } from '../../App'
import type { TNode, Transcript as FoldedTranscript, UserAttachment } from '../../lib/agentEvents'
import type { FileOpenRequest } from '../inspector/model'
import { useStore } from '../../lib/store'
import { useT } from '../../lib/i18n'
import { chatBreakTime, fullDate } from '../../lib/format'
import { BotAvatar, BrandIcon, Dot, Overlay, cx, platformIcon } from '../../ui'
import { ProjectTranscriptContext } from './projectReceipts'
import { ProposalCard } from '../ProposalCard'
import { docSync } from '../live/docSync'
import { hubSessionId, parseHubEvent } from '../chat/hubEvent'
import {
  docPathFromHref,
  extractAcceptanceIdFromText,
  hubEventLabelKey,
  sessionIdFromHref,
  workerSessionFromHref,
} from '../chat/wikilinks'
import { parseDispatchPrompt, type DispatchIntent } from './dispatchPromptParser'
import { parseFileHrefFallback, resolveChatFilePath } from '../chat/fileLinks'
import { PlainTextWithLinks } from '../chat/PlainTextWithLinks'
import { openWorkerDrawer } from '../../lib/api/reports'
import { openDocQuickPreview } from '../docs/docQuickPreview'
import { useSmoothText } from '../chat/useSmoothText'
import { useElapsedSeconds } from '../chat/OptimisticSend'
import { Rich } from './OrcaRichText'
import { sanitizeReceiptMarkdown } from './receiptMarkdown'

export const TurnHeader = memo(function TurnHeader({
  meta,
  foldable,
  open,
  onToggle,
  turn,
  botBubble = false,
  stepCount = 0,
  liveHeadline,
  streamingReply = false,
}: {
  meta: FoldedTranscript['turns'][number]
  foldable: boolean
  open: boolean
  onToggle: () => void
  turn?: number
  botBubble?: boolean
  stepCount?: number
  liveHeadline?: string
  streamingReply?: boolean
}) {
  const t = useT()
  const running = meta.endedAt === undefined
  const monitoring = running && meta.monitoring === true
  const isMonitorUpdate = meta.trigger === 'task_notification'
  const effectiveStartAt = meta.activeSince !== undefined
    ? meta.activeSince - (meta.workedMs ?? 0)
    : meta.startedAt
  const liveElapsed = useElapsedSeconds(effectiveStartAt, running && !monitoring)
  const settledMs = meta.workedMs !== undefined
    ? meta.workedMs
    : (meta.endedAt ?? meta.startedAt) - meta.startedAt
  const elapsed = running
    ? (monitoring ? Math.max(1, Math.round((meta.workedMs ?? 0) / 1000)) : liveElapsed)
    : Math.max(1, Math.round(settledMs / 1000))
  const duration = elapsed >= 60
    ? t('cx.turn.duration.minutes', { m: Math.floor(elapsed / 60), s: elapsed % 60 })
    : t('cx.turn.duration.seconds', { s: elapsed })
  const statusDot = monitoring ? (
    <span className="orca-monitoring-dot" aria-hidden />
  ) : running ? (
    <StateDot state="ongoing" />
  ) : (
    <span
      className={cx(
        'orca-turn-dot',
        meta.reason === 'error' ? 'is-error' : meta.reason === 'cancelled' ? 'is-stopped' : 'is-done',
      )}
      aria-hidden
    />
  )

  if (botBubble) {
    const botHeadline = monitoring
      ? (meta.yieldMode === 'background_agent' ? t('cx.turn.waitingBgAgent') : t('cx.turn.monitoring'))
      : running
        ? (isMonitorUpdate
            ? t('cx.turn.monitorUpdateWorking', { duration })
            : streamingReply
              ? t('cx.bot.turn.replying')
              : (liveHeadline || t('chat.thinking')))
        : meta.reason === 'cancelled'
          ? t('chat.stoppedMark')
          : meta.reason === 'error'
            ? t('cx.turn.failed')
            : isMonitorUpdate
              ? t('cx.turn.monitorUpdateDone', { duration })
              : stepCount > 0
                ? t('cx.bot.turn.stepsDone', { n: stepCount })
                : t('cx.bot.turn.done')
    return (
      <button
        type="button"
        className={cx('cx-turn-header is-bot-drawer-head', running && 'is-running', monitoring && 'is-monitoring', foldable && open && 'is-open')}
        data-turn={turn}
        data-turn-process=""
        data-bot-drawer-head=""
        data-turn-running={(running && !monitoring) || undefined}
        data-turn-monitoring={monitoring || undefined}
        disabled={!foldable}
        aria-expanded={foldable ? open : undefined}
        aria-busy={(running && !monitoring) || undefined}
        onClick={onToggle}
      >
        <span className="cx-turn-label">
          {statusDot}
          <span className="cx-bot-turn-headline">{botHeadline}</span>
        </span>
        <span className="cx-bot-turn-meta">
          {!isMonitorUpdate && <span className="cx-bot-turn-dur">{t('cx.bot.turn.worked', { duration })}</span>}
          {foldable && <ChevronDown size={13} className={open ? 'is-open' : ''} />}
        </span>
      </button>
    )
  }

  const label = monitoring
    ? (meta.yieldMode === 'background_agent' ? t('cx.turn.waitingBgAgent') : t('cx.turn.monitoring'))
    : running
      ? (isMonitorUpdate ? t('cx.turn.monitorUpdateWorking', { duration }) : t('cx.turn.workingWithDuration', { duration }))
      : meta.reason === 'cancelled'
        ? t('chat.stoppedMark')
        : meta.reason === 'error'
          ? t('cx.turn.failed')
          : isMonitorUpdate
            ? t('cx.turn.monitorUpdateDone', { duration })
            : t('cx.turn.completed', { duration })

  return (
    <button
      type="button"
      className={cx('cx-turn-header', running && 'is-running', monitoring && 'is-monitoring')}
      data-turn={turn}
      data-turn-process=""
      data-turn-running={(running && !monitoring) || undefined}
      data-turn-monitoring={monitoring || undefined}
      disabled={!foldable}
      aria-expanded={foldable ? open : undefined}
      aria-busy={(running && !monitoring) || undefined}
      onClick={onToggle}
    >
      <span className="cx-turn-label">
        {statusDot}
        {label}
      </span>
      {foldable && <ChevronDown size={14} className={open ? 'is-open' : ''} />}
    </button>
  )
}, (a, b) =>
  a.turn === b.turn
  && a.foldable === b.foldable
  && a.open === b.open
  && a.botBubble === b.botBubble
  && a.stepCount === b.stepCount
  && a.liveHeadline === b.liveHeadline
  && a.streamingReply === b.streamingReply
  && a.meta.startedAt === b.meta.startedAt
  && a.meta.endedAt === b.meta.endedAt
  && a.meta.reason === b.meta.reason
  && a.meta.monitoring === b.meta.monitoring
  && a.meta.yieldMode === b.meta.yieldMode
  && a.meta.trigger === b.meta.trigger
  && a.meta.workedMs === b.meta.workedMs
  && a.meta.activeSince === b.meta.activeSince
)

/** Centered stamp between bubbles, the way a chat history splits a long pause. */
export const ChatTimeDivider = memo(function ChatTimeDivider({ at }: { at: number }) {
  const { lang } = useStore()
  const iso = new Date(at).toISOString()
  return (
    <div className="chat-time-break" role="separator">
      <time dateTime={iso} title={fullDate(iso, lang)}>{chatBreakTime(at, lang)}</time>
    </div>
  )
})

function TranscriptAttachment({ a, onPreview }: { a: UserAttachment; onPreview: (url: string, name: string) => void }) {
  const { toast } = useStore()
  const t = useT()
  const isImg = isImageAttachment(a)
  const [blobUrl, setBlobUrl] = useState<string | null>(null)
  const [previewBroken, setPreviewBroken] = useState(false)
  const [failed, setFailed] = useState(false)
  const [retried, setRetried] = useState(false)
  const localUrlRef = useRef<string | null>(null)
  const unmountedRef = useRef(false)

  const setOwnedLocalUrl = useCallback((next: string | null) => {
    if (localUrlRef.current && localUrlRef.current !== next && typeof URL.revokeObjectURL === 'function') {
      URL.revokeObjectURL(localUrlRef.current)
    }
    localUrlRef.current = next
  }, [])

  useEffect(() => {
    unmountedRef.current = false
    return () => {
      unmountedRef.current = true
      setOwnedLocalUrl(null)
    }
  }, [setOwnedLocalUrl])

  useEffect(() => {
    setOwnedLocalUrl(null)
    setBlobUrl(null)
    setPreviewBroken(false)
    setFailed(false)
    setRetried(false)
  }, [a.id, a.ref, a.preview, setOwnedLocalUrl])

  useEffect(() => {
    if (!isImg) return
    const hasUsablePreview = Boolean(a.preview) && !previewBroken
    if (hasUsablePreview) return
    let dead = false
    setFailed(false)
    const canFetchLive = Boolean(a.ref || (getHub() && a.id))
    if (canFetchLive) {
      void fetchAttachmentBlobUrl(a.id, a.ref)
        .then((u) => { if (!dead) setBlobUrl(u) })
        .catch(() => { if (!dead) setFailed(true) })
    } else if (a.id) {
      void loadDraftBlob(a.id).then((rec) => {
        if (dead) return
        if (!rec || typeof URL.createObjectURL !== 'function') { setFailed(true); return }
        const localUrl = URL.createObjectURL(rec.blob)
        setOwnedLocalUrl(localUrl)
        setBlobUrl(localUrl)
      })
    } else {
      setFailed(true)
    }
    return () => {
      dead = true
      setOwnedLocalUrl(null)
    }
  }, [isImg, a.preview, previewBroken, a.ref, a.id, setOwnedLocalUrl])

  const src = !failed ? ((!previewBroken && a.preview) || blobUrl) : null

  const handleImgError = () => {
    if (!previewBroken && a.preview) {
      setPreviewBroken(true)
      return
    }
    if (!retried && (a.ref || (getHub() && a.id))) {
      setRetried(true)
      invalidateAttachmentBlobUrl(a.id)
      void fetchAttachmentBlobUrl(a.id, a.ref)
        .then((u) => { if (!unmountedRef.current) { setFailed(false); setBlobUrl(u) } })
        .catch(() => { if (!unmountedRef.current) setFailed(true) })
      return
    }
    setFailed(true)
  }

  const handleClick = async () => {
    if (isImg && src) {
      onPreview(src, a.name)
      return
    }
    const canFetchLive = Boolean(a.ref || (getHub() && a.id))
    if (!canFetchLive) {
      if (isImg) {
        const rec = await loadDraftBlob(a.id)
        if (unmountedRef.current) return
        if (rec && typeof URL.createObjectURL === 'function') {
          const url = URL.createObjectURL(rec.blob)
          setOwnedLocalUrl(url)
          setFailed(false)
          setBlobUrl(url)
          onPreview(url, a.name)
          return
        }
        toast(t('cx.att.imgLoadFailed'), { tone: 'danger' })
      }
      return
    }
    if (!isImg) {
      const attId = a.ref?.startsWith('/api/v1/attachments/') ? a.ref.slice('/api/v1/attachments/'.length) : a.id
      const res = await downloadAttachmentFile(attId, a.name || 'attachment')
      if (unmountedRef.current) return
      if (res.ok) {
        toast(res.savedPath ? t('wb.preview.downloadSaved', { name: res.name }) : t('wb.preview.downloadStarted', { name: res.name }), res.savedPath ? { tone: 'ok' } : undefined)
      } else {
        toast(t('wb.preview.downloadFailed', { reason: errText(t, res.code, res.details, res.message) }), { tone: 'danger' })
      }
      return
    }
    try {
      if (isImg && failed) invalidateAttachmentBlobUrl(a.id)
      const url = await fetchAttachmentBlobUrl(a.id, a.ref)
      if (unmountedRef.current) return
      setFailed(false)
      setBlobUrl(url)
      onPreview(url, a.name)
    } catch {
      if (!unmountedRef.current) toast(t('cx.att.imgLoadFailed'), { tone: 'danger' })
    }
  }

  return (
    <button
      type="button"
      className={cx('cx-att-chip cx-att-link', isImg && src && 'is-image', isImg && failed && 'is-error')}
      onClick={() => void handleClick()}
      title={isImg && failed ? `${a.name} — ${t('cx.att.imgLoadFailed')}` : a.name}
    >
      {src ? <img src={src} alt={a.name} onError={handleImgError} /> : <FileText size={13} aria-hidden />}
      <span className="clamp-1">{a.name}</span>
    </button>
  )
}

const DISPATCH_OPEN_STORAGE_KEY = 'aa.dispatch-open.v1'
const DISPATCH_OPEN_MAX = 200

function readDispatchOpenSet(): Set<string> {
  try {
    const raw = localStorage.getItem(DISPATCH_OPEN_STORAGE_KEY)
    if (!raw) return new Set()
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return new Set()
    return new Set(parsed.filter((v): v is string => typeof v === 'string'))
  } catch {
    return new Set()
  }
}

function writeDispatchOpenKey(key: string, open: boolean): void {
  try {
    const set = readDispatchOpenSet()
    set.delete(key)
    if (open) set.add(key)
    const list = [...set].slice(-DISPATCH_OPEN_MAX)
    localStorage.setItem(DISPATCH_OPEN_STORAGE_KEY, JSON.stringify(list))
  } catch {
    // Storage unavailable (private mode / quota): toggle still works in memory.
  }
}

const CopyActionButton = memo(function CopyActionButton({
  text,
  size = 16,
  testId,
}: {
  text: string
  size?: number
  testId?: string
}) {
  const { toast } = useStore()
  const t = useT()
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<number | undefined>(undefined)

  useEffect(() => () => {
    if (timerRef.current !== undefined) window.clearTimeout(timerRef.current)
  }, [])

  const onCopy = useCallback(() => {
    void copyText(text).then((ok) => {
      toast(t(ok ? 'cx.copied' : 'sources.copyFailed'))
      if (!ok) return
      setCopied(true)
      if (timerRef.current !== undefined) window.clearTimeout(timerRef.current)
      timerRef.current = window.setTimeout(() => {
        timerRef.current = undefined
        setCopied(false)
      }, 1500)
    })
  }, [text, toast, t])

  return (
    <button
      type="button"
      className={cx('cx-act', copied && 'is-copied')}
      data-testid={testId}
      onClick={onCopy}
      aria-label={t(copied ? 'cx.copied' : 'cx.copy')}
      title={t(copied ? 'cx.copied' : 'cx.copy')}
    >
      {copied ? <Check size={size} aria-hidden /> : <Copy size={size} aria-hidden />}
    </button>
  )
})

function dispatchIntentLabel(intent: DispatchIntent | undefined, rawIntent: string | undefined, t: ReturnType<typeof useT>): string | undefined {
  if (intent === 'execute') return t('cx.dispatch.intent.execute')
  if (intent === 'sync') return t('cx.dispatch.intent.sync')
  if (intent === 'query') return t('cx.dispatch.intent.query')
  return rawIntent
}

function DispatchPromptMsg({
  n,
  isAgent,
  icon,
  senderLabel,
  groupIndex,
  anchorKey,
}: {
  n: Extract<TNode, { k: 'user' }>
  isAgent: boolean
  icon: ReactNode
  senderLabel: string
  groupIndex?: number
  anchorKey?: string
}) {
  const t = useT()
  const storageKey = n.id || `${n.from}:${n.at}:${n.text.length}`
  const [open, setOpen] = useState<boolean>(() => readDispatchOpenSet().has(storageKey))
  const [showProtocol, setShowProtocol] = useState(false)
  const [preview, setPreview] = useState<{ url: string; name: string } | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const pendingScrollAnchorRef = useRef<{ scroller: HTMLElement; beforeTop: number } | null>(null)

  useEffect(() => {
    setOpen(readDispatchOpenSet().has(storageKey))
    setShowProtocol(false)
  }, [storageKey])

  useLayoutEffect(() => {
    const anchor = pendingScrollAnchorRef.current
    if (!anchor) return
    pendingScrollAnchorRef.current = null
    const el = rootRef.current
    if (!el || !anchor.scroller.isConnected) return
    const afterTop = el.getBoundingClientRect().top
    const delta = afterTop - anchor.beforeTop
    if (Math.abs(delta) > 1) {
      anchor.scroller.scrollTop += delta
    }
  }, [open])

  const parsed = useMemo(() => parseDispatchPrompt(n.text), [n.text])
  const displaySender = useMemo(() => senderLabel.replace(/\s*→\s*$/, '').trim() || senderLabel, [senderLabel])
  const intentLabel = dispatchIntentLabel(parsed.intent, parsed.rawIntent, t)
  const attachmentCount = n.attachments?.length ?? 0

  const toggle = useCallback(() => {
    const el = rootRef.current
    const scroller = el?.closest('.chat-scroll') as HTMLElement | null
    if (el && scroller) {
      pendingScrollAnchorRef.current = { scroller, beforeTop: el.getBoundingClientRect().top }
    }
    setOpen((prev) => {
      const next = !prev
      writeDispatchOpenKey(storageKey, next)
      return next
    })
  }, [storageKey])

  return (
    <div
      ref={rootRef}
      className={cx(
        'chat-msg chat-msg-chief cx-dispatch',
        isAgent && 'is-agent',
        open && 'is-open',
        parsed.structured && 'is-structured',
      )}
      data-orca-gidx={groupIndex}
      data-orca-key={anchorKey}
      data-testid="dispatch-prompt-msg"
      data-expanded={open ? 'true' : 'false'}
      data-dispatch-intent={parsed.intent}
    >
      <button
        type="button"
        className="cx-dispatch-head"
        aria-expanded={open}
        data-testid="dispatch-prompt-toggle"
        onClick={toggle}
      >
        <div className="cx-dispatch-top">
          <span className="cx-dispatch-who">
            {icon}
            <b>{displaySender}</b>
            {intentLabel && (
              <span
                className={cx(
                  'cx-dispatch-badge',
                  parsed.intent === 'execute' && 'is-execute',
                  parsed.intent === 'sync' && 'is-sync',
                  parsed.intent === 'query' && 'is-query',
                )}
                data-testid="dispatch-prompt-intent"
              >
                {intentLabel}
              </span>
            )}
            {parsed.merged && (
              <span className="cx-dispatch-badge is-merge" data-testid="dispatch-prompt-merged">
                {t('cx.dispatch.merged')}
              </span>
            )}
            {!open && attachmentCount > 0 && (
              <span className="cx-dispatch-badge is-sync">
                {t('cx.dispatch.attachments', { n: attachmentCount })}
              </span>
            )}
          </span>
          <span className="cx-dispatch-cta">
            <span>{t(open ? 'cx.dispatch.collapse' : 'cx.dispatch.detail')}</span>
            <ChevronDown size={13} className={cx('cx-dispatch-chev', open && 'is-open')} aria-hidden />
          </span>
        </div>
        {!open && parsed.summary && (
          <div className="cx-dispatch-preview" data-testid="dispatch-prompt-summary">
            {parsed.summary}
          </div>
        )}
      </button>
      {open && (
        <div className="chat-text cx-assistant-body cx-dispatch-body" data-testid="dispatch-prompt-body">
          {n.attachments?.length ? (
            <div className="cx-att-row cx-dispatch-atts">
              {n.attachments.map((a) => (
                <TranscriptAttachment key={a.id} a={a} onPreview={(url, name) => setPreview({ url, name })} />
              ))}
            </div>
          ) : null}
          {parsed.structured ? (
            <div className="cx-dispatch-sections">
              {parsed.readOnlyNotice && (
                <div className="cx-dispatch-callout is-warn">{parsed.readOnlyNotice}</div>
              )}
              {parsed.mergeNotice && (
                <div className="cx-dispatch-callout is-merge">{parsed.mergeNotice}</div>
              )}
              {parsed.goal && (
                <div className="cx-dispatch-sec">
                  <div className="cx-dispatch-sec-label">{t('cx.dispatch.section.goal')}</div>
                  <div className="cx-dispatch-sec-val"><Rich text={parsed.goal} /></div>
                </div>
              )}
              {parsed.context && (
                <div className="cx-dispatch-sec">
                  <div className="cx-dispatch-sec-label">{t('cx.dispatch.section.context')}</div>
                  <div className="cx-dispatch-sec-val is-secondary"><Rich text={parsed.context} /></div>
                </div>
              )}
              {parsed.criteria.length > 0 && (
                <div className="cx-dispatch-sec">
                  <div className="cx-dispatch-sec-label">{t('cx.dispatch.section.criteria')}</div>
                  <div className="cx-dispatch-sec-val is-secondary">
                    <Rich text={parsed.criteria.map((c) => `- ${c}`).join('\n')} />
                  </div>
                </div>
              )}
              {parsed.relatedHistory && (
                <div className="cx-dispatch-sec">
                  <div className="cx-dispatch-sec-label">{t('cx.dispatch.section.related')}</div>
                  <div className="cx-dispatch-sec-val is-secondary"><Rich text={parsed.relatedHistory} /></div>
                </div>
              )}
              {parsed.extraBody && (
                <div className="cx-dispatch-sec">
                  <div className="cx-dispatch-sec-val"><Rich text={parsed.extraBody} /></div>
                </div>
              )}
              <div className="cx-dispatch-foot">
                <div className="cx-dispatch-tags">
                  {parsed.taskId && (
                    <span className="cx-dispatch-tag" data-testid="dispatch-prompt-task">
                      {t('cx.dispatch.taskTag', { id: parsed.taskId })}
                    </span>
                  )}
                  {parsed.projectName && (
                    <span className="cx-dispatch-tag">{parsed.projectName}</span>
                  )}
                </div>
                <div className="cx-dispatch-foot-actions">
                  {parsed.protocolNotes.length > 0 && (
                    <button
                      type="button"
                      className="cx-dispatch-proto-btn"
                      data-testid="dispatch-protocol-toggle"
                      aria-expanded={showProtocol}
                      onClick={() => setShowProtocol((v) => !v)}
                    >
                      {t(showProtocol ? 'cx.dispatch.protocolHide' : 'cx.dispatch.protocolShow')}
                    </button>
                  )}
                  <CopyActionButton text={n.text} size={14} testId="dispatch-copy-btn" />
                </div>
              </div>
              {showProtocol && parsed.protocolNotes.length > 0 && (
                <pre className="cx-dispatch-raw" data-testid="dispatch-protocol-raw">
                  {parsed.protocolNotes.join('\n\n')}
                </pre>
              )}
            </div>
          ) : (
            <>
              <Rich text={n.text} />
              <div className="cx-dispatch-foot is-plain">
                <CopyActionButton text={n.text} size={14} testId="dispatch-copy-btn" />
              </div>
            </>
          )}
        </div>
      )}
      <Overlay open={preview !== null} onClose={() => setPreview(null)} title={preview?.name ?? ''}>
        {preview && <img src={preview.url} alt={preview.name} className="cx-att-lightbox" />}
      </Overlay>
    </div>
  )
}

export const UserMsg = memo(function UserMsg({
  n,
  groupIndex,
  anchorKey,
  onOpenUrl,
  onOpenWorkSession,
}: {
  n: Extract<TNode, { k: 'user' }>
  groupIndex?: number
  anchorKey?: string
  onOpenUrl?: (url: string) => void
  onOpenWorkSession?: (sessionId: string) => void
}) {
  const t = useT()
  const projectEnv = useContext(ProjectTranscriptContext)
  const [preview, setPreview] = useState<{ url: string; name: string } | null>(null)
  if (n.from === 'chief') {
    const isBotProject = Boolean(projectEnv?.botProject)
    return (
      <DispatchPromptMsg
        n={n}
        isAgent={isBotProject}
        icon={<BrandIcon brand="anywhere" size={14} />}
        senderLabel={isBotProject ? t('projects.receipt.anywhereDispatch') : t('chat.from.chief')}
        groupIndex={groupIndex}
        anchorKey={anchorKey}
      />
    )
  }
  if (n.from === 'project_bot') {
    const owner = projectEnv?.ownerProject
    const botAgent = owner?.botAgentId
      ? projectEnv?.agents.find((a) => a.id === owner.botAgentId || a.id === `${owner.botDeviceId ?? ''}:${owner.botAgentId}`)
      : undefined
    const botName = botAgent?.name ?? (owner ? `${owner.name} ${t('projects.modal.keeperSuffix')}` : t('projects.sidebar.keeper'))
    return (
      <DispatchPromptMsg
        n={n}
        isAgent
        icon={<BotAvatar agent={botAgent} size={14} />}
        senderLabel={t('projects.receipt.botDispatch', { name: botName })}
        groupIndex={groupIndex}
        anchorKey={anchorKey}
      />
    )
  }
  return (
    <div className="chat-msg chat-msg-you" data-orca-gidx={groupIndex} data-orca-key={anchorKey}>
      <UserMessageBubble className="cx-user-bubble">
        {n.attachments?.length ? (
          <div className={cx('cx-att-row', !n.text && 'is-only')}>
            {n.attachments.map((a) => (
              <TranscriptAttachment key={a.id} a={a} onPreview={(url, name) => setPreview({ url, name })} />
            ))}
          </div>
        ) : null}
        {n.text ? <PlainTextWithLinks text={n.text} onOpenUrl={onOpenUrl} onOpenSession={onOpenWorkSession} /> : null}
      </UserMessageBubble>
      {n.text ? (
        <div className="cx-user-actions">
          <CopyActionButton text={n.text} size={15} testId="user-copy-btn" />
        </div>
      ) : null}
      <Overlay open={preview !== null} onClose={() => setPreview(null)} title={preview?.name ?? ''}>
        {preview && <img src={preview.url} alt={preview.name} className="cx-att-lightbox" />}
      </Overlay>
    </div>
  )
}, (a, b) =>
  a.n === b.n
  && a.groupIndex === b.groupIndex
  && a.anchorKey === b.anchorKey
  && a.onOpenUrl === b.onOpenUrl
  && a.onOpenWorkSession === b.onOpenWorkSession)

export function summarizeRawAutomationText(text: string): string | undefined {
  const clean = text.trim()
  if (!clean) return undefined
  const lines = clean.split('\n').map((l) => l.trim()).filter(Boolean)
  const first = lines[0] ?? ''
  const batchMatch = /^\[(后台协作汇总[^\]]*)\]$/.exec(first)
  if (batchMatch) return batchMatch[1]
  const escMatch = /^\[项目管家上抛\s*·\s*([^·\]]+?)(?:\s*\([^)]*\))?(?:\s*·\s*([^\]]+))?\]$/.exec(first)
  if (escMatch) {
    const proj = escMatch[1]?.trim() ?? ''
    const subjLine = lines.find((l) => l.startsWith('主题：'))
    const subj = subjLine ? subjLine.slice(3).trim() : ''
    return [proj ? `项目管家上抛 · ${proj}` : '项目管家上抛', subj].filter(Boolean).join('：').slice(0, 80)
  }
  const replyMatch = /^\[Reply from ([^\]·]+)/.exec(first)
  if (replyMatch) {
    const sender = replyMatch[1]?.trim() ?? ''
    const body = (lines[1] ?? '').replace(/[*#`]/g, '').trim()
    return [sender ? `来自 ${sender}` : '', body].filter(Boolean).join('：').slice(0, 80)
  }
  const dispMatch = /^\[Anywhere 转发任务\s*·\s*([^·\]]+?)(?:\s*\([^)]*\))?(?:\s*·\s*[^\]]+)?\]$/.exec(first)
  if (dispMatch) {
    const proj = dispMatch[1]?.trim() ?? ''
    const taskLine = lines.find((l) => l.startsWith('任务内容：'))
    const goal = taskLine ? taskLine.slice(5).trim() : ''
    return [proj ? `转发至 ${proj}` : '转发任务', goal].filter(Boolean).join('：').slice(0, 80)
  }
  const utrMatch = /^\[用户直接会话汇报\s*·[^\]]*?第\s*(\d+)\s*轮[^\]]*\]$/.exec(first)
  if (utrMatch) {
    const turnLabel = `会话汇报 第 ${utrMatch[1]} 轮`
    const queryLine = lines.find((l) => l.startsWith('用户提问：'))
    const query = queryLine ? queryLine.slice(5).trim() : ''
    if (query) return `${turnLabel}：${query}`.slice(0, 80)
    const sesLine = lines.find((l) => l.startsWith('会话：'))
    const ses = sesLine ? sesLine.slice(3).split('｜')[0]?.trim() ?? '' : ''
    return [turnLabel, ses].filter(Boolean).join('：').slice(0, 80)
  }
  const stuckMatch = /^session\s+\S+\s+"([^"]+)"\s+has been running without activity for\s+(.+)$/i.exec(first)
  if (stuckMatch) {
    const title = stuckMatch[1]?.trim() ?? ''
    const dur = stuckMatch[2]?.trim() ?? ''
    return `会话无活动 ${dur}：${title}`.slice(0, 80)
  }
  return undefined
}

export const HubRow = memo(function HubRow({
  n,
  sessions,
  go,
  onOpenWorkSession,
  onOpenAcceptance,
  anchorKey,
  groupIndex,
}: {
  n: Extract<TNode, { k: 'hub' }>
  sessions?: Session[]
  go: PageProps['go']
  onOpenWorkSession?: (sessionId: string) => void
  onOpenAcceptance?: (acceptanceId?: string) => void
  anchorKey?: string
  groupIndex?: number
}) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const parsed = useMemo(() => parseHubEvent(n.text), [n.text])
  const acceptanceId = useMemo(() => extractAcceptanceIdFromText(n.text), [n.text])
  const openSession = onOpenWorkSession ?? ((sid: string) => go('chat', sid))
  if (parsed === undefined) {
    const summary = summarizeRawAutomationText(n.text)
    const hasAccNotice = Boolean(acceptanceId || /acceptance_(?:created|updated)/i.test(n.text))
    return (
      <OrcaDisclosureRow
        className="cx-step cx-hub"
        anchorKey={anchorKey}
        groupIndex={groupIndex}
        icon={<span className="orca-icon-pill is-hub" aria-hidden><Activity size={13} aria-hidden /></span>}
        title={t('cx.hub.automation')}
        open={open}
        expandable
        onToggle={() => setOpen((v) => !v)}
        collapsedContent={
          <>
            {summary && <span className="cx-step-title clamp-1">{summary}</span>}
            {hasAccNotice && onOpenAcceptance && (
              <button
                type="button"
                className="orca-inline-pill is-acceptance"
                data-testid="transcript-open-acceptance"
                data-acceptance-id={acceptanceId}
                onClick={(e) => { e.stopPropagation(); onOpenAcceptance(acceptanceId) }}
              >
                <span>{t('wb.tx.acceptInline')}</span>
              </button>
            )}
          </>
        }
      >
        {open && (
          <div className="cx-step-body cx-hub-body">
            <pre className="cx-hub-raw">
              <PlainTextWithLinks text={n.text} onOpenDoc={(path) => openDocQuickPreview({ path })} onOpenSession={openSession} />
            </pre>
          </div>
        )}
      </OrcaDisclosureRow>
    )
  }
  const sessionId = hubSessionId(parsed)
  const session = sessionId !== undefined ? sessions?.find((s) => s.id === sessionId) : undefined
  const sessionLabel = sessionId === undefined
    ? ''
    : session !== undefined
      ? t('cx.hub.session', { name: session.title || t('chat.new.untitled') })
      : t('cx.hub.sessionUnknown', { id: sessionId.slice(0, 12) })
  const labelFor = (type: string): string => { const k = hubEventLabelKey(type); return k ? t(k) : type }
  const types = [...new Set(parsed.items.map((item) => labelFor(item.type)))].join(' · ')
  const title = parsed.count > 1 ? t('cx.hub.batch', { n: parsed.count }) : t('cx.hub.title')
  const hasAccNotice =
    Boolean(acceptanceId)
    || parsed.items.some((item) =>
      item.type === 'acceptance_created'
      || item.type === 'acceptance_updated'
      || item.type === 'task_review'
      || item.type === 'acceptance_decided',
    )
  return (
    <OrcaDisclosureRow
      className="cx-step cx-hub"
      anchorKey={anchorKey}
      groupIndex={groupIndex}
      icon={<span className="orca-icon-pill is-hub" aria-hidden><Activity size={13} aria-hidden /></span>}
      title={title}
      open={open}
      expandable
      onToggle={() => setOpen((v) => !v)}
      keepContentWhenOpen
      collapsedContent={
        <>
          <span className="cx-step-title clamp-1">{types}</span>
          {sessionLabel !== '' && <span className="cx-hub-session clamp-1">{sessionLabel}</span>}
          {hasAccNotice && onOpenAcceptance && (
            <button
              type="button"
              className="orca-inline-pill is-acceptance"
              data-testid="transcript-open-acceptance"
              data-acceptance-id={acceptanceId}
              onClick={(e) => { e.stopPropagation(); onOpenAcceptance(acceptanceId) }}
            >
              <span>{t('wb.tx.acceptInline')}</span>
            </button>
          )}
        </>
      }
    >
      {open && (
        <div className="cx-step-body cx-hub-body">
          <ul className="cx-hub-list">
            {parsed.items.map((item, index) => (
              <li key={index}>
                <code>{labelFor(item.type)}</code>
                <span>
                  {item.text === '' ? '—' : (
                    <PlainTextWithLinks text={item.text} onOpenDoc={(path) => openDocQuickPreview({ path })} onOpenSession={openSession} />
                  )}
                </span>
              </li>
            ))}
          </ul>
          {sessionId !== undefined && (
            <button type="button" className="cx-hub-open" onClick={() => openSession(sessionId)}>{t('cx.hub.open')}</button>
          )}
          {parsed.hint !== undefined && (
            <div className="cx-hub-hint"><span>{t('cx.hub.hint')}</span><pre>{parsed.hint}</pre></div>
          )}
        </div>
      )}
    </OrcaDisclosureRow>
  )
}, (a, b) =>
  a.n === b.n
  && a.sessions === b.sessions
  && a.go === b.go
  && a.onOpenWorkSession === b.onOpenWorkSession
  && a.onOpenAcceptance === b.onOpenAcceptance
  && a.anchorKey === b.anchorKey
  && a.groupIndex === b.groupIndex)

function StepsCard({ steps }: { steps: { label: string; state: 'done' | 'running' | 'pending' }[] }) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const done = steps.filter((s) => s.state === 'done').length
  const run = steps.find((s) => s.state === 'running')
  return (
    <div className="chat-steps">
      <button className="chat-line chat-line-btn" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        {run ? <Dot state="working" /> : <Check size={14} aria-hidden />}
        <span>{run ? t('chat.steps.summary', { done, total: steps.length, now: run.label }) : t('chat.steps.summaryDone', { done, total: steps.length })}</span>
        <ChevronDown size={14} className={cx('chat-chev', open && 'chat-chev-open')} aria-hidden />
      </button>
      {open && (
        <ol className="chat-steps-list">
          {steps.map((s, i) => (
            <li key={i} className={cx('chat-step', `chat-step-${s.state}`)}>
              <span className="chat-step-ic">
                {s.state === 'done'
                  ? <Check size={14} strokeWidth={2.5} aria-label={t('chat.steps.done')} />
                  : s.state === 'running'
                    ? <Dot state="working" />
                    : <span className="cx-hollow" aria-label={t('chat.steps.pending')} />}
              </span>
              <span>{s.label}</span>
            </li>
          ))}
        </ol>
      )}
    </div>
  )
}

function ProposalSlot({ id, go, onOpenAcceptance }: { id: string; go: PageProps['go']; onOpenAcceptance?: (acceptanceId?: string) => void }) {
  const { inbox } = useStore()
  const t = useT()
  const item = inbox.find((i) => i.id === id)
  if (!item) return <div className="chat-line"><Check size={14} aria-hidden />{t('chat.proposal.handled')}</div>
  return (
    <div className="chat-proposal">
      <ProposalCard item={item} compact onOpen={() => (onOpenAcceptance ? onOpenAcceptance(item.id) : go('inbox', item.id))} />
      {onOpenAcceptance && (
        <div className="orca-proposal-inline-bar">
          <button
            type="button"
            className="orca-inline-pill is-acceptance"
            data-testid="transcript-open-acceptance"
            data-acceptance-id={item.id}
            onClick={() => onOpenAcceptance(item.id)}
          >
            <span>{t('wb.tx.acceptInline')}</span>
          </button>
        </div>
      )}
    </div>
  )
}

function WriteLine({ card }: { card: { docTitle: string; docPath: string; summary: string }; go?: PageProps['go'] }) {
  const { toast } = useStore()
  const t = useT()
  const [undone, setUndone] = useState(false)
  return (
    <div className={cx('chat-line chat-write', undone && 'chat-write-undone')}>
      <FileText size={14} aria-hidden className="chat-write-ic" />
      <span className="grow">
        {t('chat.write.wrote')}{' '}
        <button className="chat-doc-link" onClick={() => openDocQuickPreview({ path: card.docPath, title: card.docTitle })}>{card.docTitle}</button>
        <span className="faint"> — {card.summary}</span>
      </span>
      {undone
        ? <span className="faint">{t('chat.write.undone')}</span>
        : <button className="chat-undo" onClick={() => { setUndone(true); toast(t('toast.undone')) }}>{t('common.undo')}</button>}
    </div>
  )
}

export const DocumentReceipt = memo(function DocumentReceipt({
  n,
}: {
  n: Extract<TNode, { k: 'doc' }>
  go: PageProps['go']
}) {
  const t = useT()
  const projectEnv = useContext(ProjectTranscriptContext)
  const [busy, setBusy] = useState(false)
  const [undone, setUndone] = useState(false)
  const isProjectBot = Boolean(projectEnv?.botProject)
  return (
    <div className={cx('chat-line chat-write aa-receipt is-agent', undone && 'chat-write-undone')}>
      <Pencil size={13} aria-hidden className="chat-write-ic" />
      {isProjectBot && <span className="faint">{t('projects.receipt.docUpdated')}</span>}
      <button className="chat-doc-link" onClick={() => openDocQuickPreview({ path: n.path })}>{n.path}</button>
      <span className="faint">{t('cx.doc.revision', { n: n.revision })}</span>
      {undone ? (
        <span className="faint">{t('chat.write.undone')}</span>
      ) : (
        <button
          className="chat-undo"
          disabled={busy}
          onClick={() => {
            setBusy(true)
            void docSync.revert(n.changesetId, n.path).then((ok) => setUndone(ok)).finally(() => setBusy(false))
          }}
        >
          {t('common.undo')}
        </button>
      )}
    </div>
  )
}, (a, b) => a.n === b.n && a.go === b.go)

/** Fork is available on completed assistant turns (including earlier turns while a later turn is running), never mid-turn. */
export function canForkAssistantMessage(opts: {
  chiefSession: boolean
  hasHandler: boolean
  turnMeta?: { endedAt?: number }
}): boolean {
  return !opts.chiefSession && opts.hasHandler && (opts.turnMeta === undefined || opts.turnMeta.endedAt !== undefined)
}

export const AssistantMsg = memo(function AssistantMsg({
  n,
  chiefSession,
  onForkMessage,
  onReply,
  onOpenFile,
  onOpenWorkSession,
  onOpenAcceptance,
  cwd,
  knownPaths,
  fileMentions,
  go,
  tail = true,
  turnMeta,
}: {
  n: Extract<TNode, { k: 'assistant' }>
  chiefSession: boolean
  canResult: boolean
  onResult: (id: string, text: string, on: boolean) => void
  onForkMessage?: (at: number, seq?: number) => void
  onReply?: (m: { id: string; text: string }) => void
  onOpenFile?: (target: FileOpenRequest) => void
  onOpenWorkSession?: (sessionId: string) => void
  onOpenAcceptance?: (acceptanceId?: string) => void
  cwd?: string
  knownPaths?: readonly string[]
  fileMentions?: MarkdownFileMentions
  go: PageProps['go']
  tail?: boolean
  turnMeta?: FoldedTranscript['turns'][number]
}) {
  const { devices, lang } = useStore()
  const t = useT()
  const device = n.executedOn ? devices.find((d) => d.id === n.executedOn!.deviceId) : undefined
  const DevIcon = device ? platformIcon[device.platform] : null
  const display = useSmoothText(n.text, n.streaming)
  const renderedDisplay = useMemo(
    () => (n.executedOn && !n.streaming ? sanitizeReceiptMarkdown(display) : display),
    [display, n.executedOn, n.streaming],
  )
  const onBodyClick = useCallback((e: ReactMouseEvent<HTMLDivElement>) => {
    const sel = typeof window !== 'undefined' ? window.getSelection() : null
    if (sel && !sel.isCollapsed && sel.toString().length > 0) return
    const target = (e.target as HTMLElement | null)?.closest?.('a') as HTMLAnchorElement | null
    const href = target?.getAttribute('href') ?? null
    const workerId = workerSessionFromHref(href)
    if (workerId !== undefined) {
      e.preventDefault()
      openWorkerDrawer(workerId, { title: target?.textContent?.trim() || undefined })
      return
    }
    const targetSessionId = sessionIdFromHref(href)
    if (targetSessionId !== undefined) {
      e.preventDefault()
      if (onOpenWorkSession) onOpenWorkSession(targetSessionId)
      else go('chat', targetSessionId)
      return
    }
    const docPath = docPathFromHref(href)
    if (docPath !== undefined) { e.preventDefault(); openDocQuickPreview({ path: docPath }); return }
    // Fallback for any `file://` or local path `<a>` anchor that bypassed `MarkdownFileLink`.
    if (onOpenFile) {
      const fileRef = parseFileHrefFallback(href)
      if (fileRef !== undefined) {
        e.preventDefault()
        const resolved = resolveChatFilePath(fileRef.path, { cwd, knownPaths })
        const line = fileRef.line ?? resolved.line
        onOpenFile({ path: resolved.path, ...(line !== undefined ? { line } : {}) })
      }
    }
  }, [go, onOpenFile, onOpenWorkSession, cwd, knownPaths])

  const showStreamCaret = Boolean(n.streaming && display)
  return (
    <div className={cx('chat-msg chat-msg-agent cx-msg', chiefSession && 'chat-msg-bot')}>
      <div
        className={cx('chat-text cx-assistant-body', chiefSession && 'cx-bot-bubble', showStreamCaret && 'is-streaming')}
        data-streaming={showStreamCaret ? '' : undefined}
        onClick={onBodyClick}
      >
        {renderedDisplay ? <Rich text={renderedDisplay} streaming={n.streaming} fileMentions={fileMentions} /> : <span className="faint">{t('chat.thinking')}</span>}
        {n.stopped && <span className="chat-stopped"> {t('chat.stoppedMark')}</span>}
      </div>
      {n.executedOn && device && DevIcon && (
        <div className="chat-line" role="note" aria-label={t('chat.receipt')}>
          <DevIcon size={14} aria-hidden />
          {t('chat.receipt.on', { device: device.name, summary: n.executedOn.summary })}
        </div>
      )}
      {n.card?.type === 'steps' && <StepsCard steps={n.card.steps} />}
      {n.card?.type === 'write' && <WriteLine card={n.card} go={go} />}
      {n.card?.type === 'proposal' && <ProposalSlot id={n.card.inboxId} go={go} onOpenAcceptance={onOpenAcceptance} />}
      {tail && !n.streaming && n.text && (
        <div className="cx-actions">
          {onReply && (
            <button type="button" className="cx-act" onClick={() => onReply({ id: n.id, text: n.text })} aria-label={t('cx.reply')} title={t('cx.reply')}>
              <Reply size={16} aria-hidden />
            </button>
          )}
          <CopyActionButton text={n.text} size={16} />
          {canForkAssistantMessage({ chiefSession, hasHandler: Boolean(onForkMessage), turnMeta }) && (
            <button type="button" className="cx-act" onClick={() => onForkMessage!(turnMeta?.endedAt ?? n.at, turnMeta?.endedSeq ?? n.seq)} aria-label={t('chat.fork.action')} title={t('chat.fork.action')}>
              <GitFork size={16} aria-hidden />
            </button>
          )}
          {!chiefSession && (turnMeta?.endedAt ?? n.at) > 0 && (
            <time className="cx-turn-time" title={fullDate(new Date(turnMeta?.endedAt ?? n.at).toISOString(), lang)}>
              {new Date(turnMeta?.endedAt ?? n.at).toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
            </time>
          )}
        </div>
      )}
    </div>
  )
}, (a, b) =>
  a.n === b.n
  && a.chiefSession === b.chiefSession
  && a.canResult === b.canResult
  && a.onResult === b.onResult
  && a.onForkMessage === b.onForkMessage
  && a.onReply === b.onReply
  && a.onOpenFile === b.onOpenFile
  && a.onOpenWorkSession === b.onOpenWorkSession
  && a.onOpenAcceptance === b.onOpenAcceptance
  && a.cwd === b.cwd
  && a.fileMentions === b.fileMentions
  && a.go === b.go
  && a.tail === b.tail
  && a.turnMeta?.endedAt === b.turnMeta?.endedAt
  && a.turnMeta?.endedSeq === b.turnMeta?.endedSeq
  && a.turnMeta?.tokens === b.turnMeta?.tokens)

export function goalText(goal: Record<string, unknown> | null | undefined): string {
  if (!goal) return ''
  for (const k of ['title', 'text', 'objective', 'description', 'name', 'goal']) {
    const v = goal[k]
    if (typeof v === 'string' && v.trim()) return v.trim().slice(0, 200)
  }
  try { return JSON.stringify(goal).slice(0, 200) } catch { return '' }
}
