/**
 * Conversational Bootstrap Setup Agent modal (powered by desktop/src/bootstrap-agent.cjs):
 * - Full-capability conversational setup & troubleshooting agent with local shell, remote SSH,
 *   SCP upload, local file read/write, and AnywhereAI deploy/diagnose/mint/connect shortcuts.
 * - Pure chat flow (no blocking secret or confirmation popups); auto-connects this desktop,
 *   syncs Model API to remote 24/7 Chief, and shows a scannable mobile QR code when ready.
 */
import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import QRCode from 'qrcode'
import { AlertTriangle, ArrowLeft, CirclePause, Loader2, Maximize2, Minimize2, Send, Smartphone, Square } from 'lucide-react'
import { AiMark, Check, Copy, X } from '../../ui/icons'
import { Button, Pill, cx } from '../../ui'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { copyText } from '../../lib/clipboard'
import {
  setupValue,
  type BootstrapAgentEvent,
  type BootstrapAgentMode,
  type BootstrapProgressStatus,
  type ServerProvisionProgress,
} from '../../lib/setup'
import { getHub, type HubConfig } from '../../lib/api'
import { invalidateAllCatalogs } from '../../lib/api/catalog'
import { isLoopbackUrl, isPlainHttpUrl } from '../../lib/api/join'
import { formatMigrationReportToast } from '../../lib/migration'
import { hydrateHubAfterMigration } from '../../lib/migrationHydrate'
import { docSync } from '../../features/live/docSync'
import { errText } from '../../features/live/errors'
import { MigrationConflictModal } from '../../features/devices/MigrationConflictModal'
import { setSetupModalOwnsMigration } from '../../features/devices/PendingMigrationHost'
import { useDesktopRemoteMigration } from '../../features/devices/useDesktopRemoteMigration'

export interface SetupProgressState {
  phase: ServerProvisionProgress['phase'] | 'done'
  step: number
  totalSteps: number
  percent: number
  status: BootstrapProgressStatus
  messageKey?: string
  label?: string
}

/**
 * When the setup assistant stops working and waits for user input, never leave
 * the progress bar spinning in `running` state (or claiming active troubleshooting).
 */
export function settleSetupProgressOnIdle(prev: SetupProgressState | null): SetupProgressState | null {
  if (!prev) return null
  if (prev.status === 'running') {
    if (prev.percent >= 100) {
      return {
        ...prev,
        phase: 'done',
        step: 5,
        percent: 100,
        status: 'done',
        label: undefined,
        messageKey: 'setup.agentSetup.progressDone',
      }
    }
    return {
      ...prev,
      status: 'paused',
      label: undefined,
      messageKey: 'setupAgent.progressWaitingInput',
    }
  }
  if (prev.status === 'error' && prev.messageKey === 'setupAgent.progressPaused') {
    return {
      ...prev,
      status: 'paused',
      label: undefined,
      messageKey: 'setupAgent.progressWaitingInput',
    }
  }
  return prev
}

/** Resolve the displayed progress state based on whether the assistant turn is actively running. */
export function resolveSetupProgressDisplay(
  progress: SetupProgressState | null,
  thinking: boolean,
): SetupProgressState | null {
  if (!progress) return null
  if (!thinking) return settleSetupProgressOnIdle(progress)
  if (progress.status === 'paused' && progress.messageKey === 'setupAgent.progressWaitingInput') {
    return {
      ...progress,
      label: undefined,
      messageKey: 'setupAgent.progressStandby',
    }
  }
  return progress
}

type FeedItem =
  | { id: string; kind: 'user'; text: string }
  | { id: string; kind: 'assistant'; text: string }
  | { id: string; kind: 'tool'; tool: string; status: 'running' | 'ok' | 'fail' | 'aborted'; detail?: string }
  | { id: string; kind: 'notice'; messageKey: string }
  | {
      id: string
      kind: 'migration_choice'
      pendingJoinId: string
      url: string
      scenario: string
      alreadyConnected: boolean
      state: 'pending' | 'resolved' | 'canceled'
    }
  | {
      id: string
      kind: 'connected'
      mode: 'remote' | 'local'
      url: string
      hub?: HubConfig
      clientCode?: string
      deepLink?: string
      tlsMode?: string
      chiefSynced?: boolean
      chiefOnline?: boolean
      chiefStatus?: 'online' | 'activating' | 'awaiting_model' | 'sync_failed'
      serviceManager?: 'systemd' | 'supervisor'
      containerType?: 'none' | 'docker' | 'podman' | 'wsl' | 'container'
      isIntranet?: boolean
      listenHost?: string
      listenPort?: number
      manageCommand?: string
      logPath?: string
      codeCommand?: string
      notices?: string[]
    }
  | { id: string; kind: 'error'; text: string }

export interface SetupAgentModalProps {
  open: boolean
  mode: BootstrapAgentMode
  engine: 'api' | 'cli'
  cliId?: 'claude' | 'codex'
  errorContext?: string
  onBack?: () => void
  onClose: () => void
  onConnected?: (hub: HubConfig, mode: 'remote' | 'local', serverUrl?: string) => void | Promise<void>
}

export interface ModalBox {
  x: number
  y: number
  w: number
  h: number
}

export type ResizeDir = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw'

export interface ModalViewport {
  width: number
  height: number
  topInset: number
  pad?: number
}

const MODAL_MIN_W = 440
const MODAL_MIN_H = 380
const RESIZE_DIRS: readonly ResizeDir[] = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw']

const clampNum = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v))

export function clampModalBox(box: ModalBox, vp: ModalViewport): ModalBox {
  const pad = vp.pad ?? 12
  const maxW = Math.max(280, vp.width - pad * 2)
  const maxH = Math.max(260, vp.height - vp.topInset - pad)
  const minW = Math.min(MODAL_MIN_W, maxW)
  const minH = Math.min(MODAL_MIN_H, maxH)
  const w = Math.round(clampNum(box.w, minW, maxW))
  const h = Math.round(clampNum(box.h, minH, maxH))
  const x = Math.round(clampNum(box.x, pad, Math.max(pad, vp.width - pad - w)))
  const y = Math.round(clampNum(box.y, vp.topInset, Math.max(vp.topInset, vp.height - pad - h)))
  return { x, y, w, h }
}

export function computeResizedModalBox(
  start: ModalBox,
  dir: ResizeDir,
  dx: number,
  dy: number,
  vp: ModalViewport,
): ModalBox {
  const pad = vp.pad ?? 12
  const maxW = Math.max(280, vp.width - pad * 2)
  const maxH = Math.max(260, vp.height - vp.topInset - pad)
  const minW = Math.min(MODAL_MIN_W, maxW)
  const minH = Math.min(MODAL_MIN_H, maxH)

  let { x, y, w, h } = start
  const right = start.x + start.w
  const bottom = start.y + start.h

  if (dir.includes('e')) {
    w = clampNum(start.w + dx, minW, Math.max(minW, vp.width - pad - start.x))
  }
  if (dir.includes('w')) {
    const nextX = clampNum(start.x + dx, pad, right - minW)
    x = nextX
    w = right - nextX
  }
  if (dir.includes('s')) {
    h = clampNum(start.h + dy, minH, Math.max(minH, vp.height - pad - start.y))
  }
  if (dir.includes('n')) {
    const nextY = clampNum(start.y + dy, vp.topInset, bottom - minH)
    y = nextY
    h = bottom - nextY
  }

  return {
    x: Math.round(x),
    y: Math.round(y),
    w: Math.round(w),
    h: Math.round(h),
  }
}

export function computeMovedModalBox(
  start: ModalBox,
  dx: number,
  dy: number,
  vp: ModalViewport,
): ModalBox {
  const pad = vp.pad ?? 12
  const x = clampNum(start.x + dx, pad, Math.max(pad, vp.width - pad - start.w))
  const y = clampNum(start.y + dy, vp.topInset, Math.max(vp.topInset, vp.height - pad - start.h))
  return { x: Math.round(x), y: Math.round(y), w: Math.round(start.w), h: Math.round(start.h) }
}

export function computeExpandedModalBox(vp: ModalViewport): ModalBox {
  const pad = vp.pad ?? 16
  const w = Math.max(280, Math.round(vp.width - pad * 2))
  const h = Math.max(260, Math.round(vp.height - vp.topInset - pad))
  return { x: pad, y: Math.round(vp.topInset), w, h }
}

function readViewportBounds(): ModalViewport {
  if (typeof window === 'undefined') {
    return { width: 1280, height: 820, topInset: 38, pad: 12 }
  }
  let stripH = 34
  try {
    const raw = getComputedStyle(document.documentElement).getPropertyValue('--strip-h').trim()
    const parsed = parseFloat(raw)
    if (Number.isFinite(parsed) && parsed > 0) stripH = parsed
  } catch { /* fallback */ }
  return {
    width: window.innerWidth,
    height: window.innerHeight,
    topInset: Math.max(16, Math.round(stripH) + 6),
    pad: 12,
  }
}

/** Safe lightweight inline formatter for assistant chat bubbles: `code` and **bold**. */
function renderBubbleInline(text: string): ReactNode[] {
  const out: ReactNode[] = []
  const re = /(`[^`\n]+`|\*\*[^*\n]+\*\*)/g
  let last = 0
  let match: RegExpExecArray | null
  let key = 0
  while ((match = re.exec(text)) !== null) {
    if (match.index > last) out.push(text.slice(last, match.index))
    const tok = match[0]
    if (tok.startsWith('`') && tok.endsWith('`')) {
      out.push(<code key={key++} className="bs-inline-code">{tok.slice(1, -1)}</code>)
    } else if (tok.startsWith('**') && tok.endsWith('**')) {
      out.push(<strong key={key++}>{tok.slice(2, -2)}</strong>)
    }
    last = match.index + tok.length
  }
  if (last < text.length) out.push(text.slice(last))
  return out
}

function AssistantBubbleBody({ text }: { text: string }) {
  const t = useT()
  const { toast } = useStore()
  const segments: Array<{ kind: 'text'; body: string } | { kind: 'code'; lang: string; body: string }> = []
  const fenceRe = /```([^\r\n`]*)\r?\n?([\s\S]*?)```/g
  let last = 0
  let m: RegExpExecArray | null
  while ((m = fenceRe.exec(text)) !== null) {
    if (m.index > last) {
      const before = text.slice(last, m.index).replace(/\r?\n+$/, '')
      if (before) segments.push({ kind: 'text', body: before })
    }
    const langToken = (m[1] || '').trim().split(/\s+/)[0] || ''
    segments.push({ kind: 'code', lang: langToken, body: m[2].replace(/\r?\n$/, '') })
    last = m.index + m[0].length
  }
  if (last < text.length) {
    const rest = text.slice(last).replace(/^\r?\n+/, '')
    if (rest) segments.push({ kind: 'text', body: rest })
  }
  if (segments.length === 0) return <>{renderBubbleInline(text)}</>

  return (
    <div className="bs-bubble-content">
      {segments.map((seg, idx) => (
        seg.kind === 'code' ? (
          <div key={idx} className="bs-code-block">
            <div className="bs-code-head">
              <span>{seg.lang || 'text'}</span>
              <button
                type="button"
                className="bs-code-copy"
                onClick={() => void copyText(seg.body).then((ok) => toast(t(ok ? 'serverSetup.copied' : 'sources.copyFailed'), { tone: ok ? 'ok' : 'danger' }))}
              >
                <Copy size={12} aria-hidden />
                <span>{t('common.copy')}</span>
              </button>
            </div>
            <pre><code>{seg.body}</code></pre>
          </div>
        ) : (
          <div key={idx} className="bs-bubble-text">{renderBubbleInline(seg.body)}</div>
        )
      ))}
    </div>
  )
}

function ConnectedCardInline({
  item,
  onDone,
  onMediaReady,
}: {
  item: Extract<FeedItem, { kind: 'connected' }>
  onDone: () => void
  onMediaReady?: () => void
}) {
  const t = useT()
  const { toast } = useStore()
  const [qrUrl, setQrUrl] = useState<string>('')
  const loopbackUrl = isLoopbackUrl(item.url)
  const plainHttpUrl = !loopbackUrl && isPlainHttpUrl(item.url)
  const mobilePayload = !loopbackUrl && item.clientCode ? `${item.url}|${item.clientCode}` : ''

  useEffect(() => {
    if (!mobilePayload) return
    let live = true
    void QRCode.toDataURL(mobilePayload, { width: 176, margin: 1 })
      .then((dataUrl) => {
        if (live) {
          setQrUrl(dataUrl)
          requestAnimationFrame(() => onMediaReady?.())
        }
      })
      .catch(() => undefined)
    return () => { live = false }
  }, [mobilePayload, onMediaReady])

  return (
    <div className="bs-card bs-connected-card">
      <div className="row between gap-2 wrap" style={{ alignItems: 'center' }}>
        <div className="row gap-2" style={{ alignItems: 'center' }}>
          <Check size={16} aria-hidden />
          <strong>{item.mode === 'local' ? t('setupAgent.connectedLocal') : t('setupAgent.connectedRemote')}</strong>
        </div>
        {item.chiefOnline ? (
          <Pill tone="ok">{t('setupAgent.chiefOnline')}</Pill>
        ) : item.chiefStatus === 'sync_failed' ? (
          <Pill tone="danger">{t('setupAgent.chiefSyncFailed')}</Pill>
        ) : item.chiefSynced ? (
          <Pill tone="ok">{t('setupAgent.chiefSynced')}</Pill>
        ) : item.chiefStatus === 'awaiting_model' ? (
          <Pill>{t('setupAgent.chiefAwaitingModel')}</Pill>
        ) : null}
      </div>
      <code className="bs-url-code">{item.url}</code>

      {(item.serviceManager === 'supervisor' || item.isIntranet || (item.notices && item.notices.length > 0)) && (
        <div className="server-probe-alert is-warn" role="note">
          <strong>{t('serverSetup.postNoticeTitle')}</strong>
          <ul>
            {(item.notices && item.notices.length > 0
              ? item.notices
              : [
                  ...(item.serviceManager === 'supervisor'
                    ? [item.containerType && item.containerType !== 'none' ? 'container_supervisor_mode' : 'non_systemd_supervisor_mode']
                    : []),
                  ...(item.isIntranet ? ['intranet_direct_http_mode'] : []),
                ]
            ).map((notice) => (
              <li key={notice}>
                {t(`serverSetup.postNotice.${notice}`, {
                  container: item.containerType || 'container',
                  host: item.listenHost || '0.0.0.0',
                  port: String(item.listenPort ?? 8787),
                  url: item.url,
                  cmd: item.manageCommand || '/opt/anywhereai/bin/anywhereai-ctl status',
                  log: item.logPath || '/var/log/anywhereai/core.log',
                })}
              </li>
            ))}
          </ul>
          {item.manageCommand && (
            <div className="settings-hint">
              {t('serverSetup.manageCmdLabel')}：<code>{item.manageCommand}</code>
            </div>
          )}
        </div>
      )}

      {item.mode === 'remote' && (
        <div className="settings-hint">
          {t('serverSetup.codeCmdHint')}：<code>{item.codeCommand || 'sudo anywhereai-code'}</code>
        </div>
      )}

      {item.mode === 'remote' && loopbackUrl && (
        <div className="server-probe-alert is-warn" role="alert">
          <strong>{t('live.pair.loopbackTitle')}</strong>
          <p className="settings-hint" style={{ margin: '4px 0 0' }}>{t('live.pair.loopbackBody', { url: item.url })}</p>
        </div>
      )}

      {mobilePayload && (
        <div className="bs-qr-row">
          <div className="bs-qr-slot">
            {qrUrl && <img src={qrUrl} alt={t('live.pair.qr')} className="bs-qr-img" width={132} height={132} />}
          </div>
          <div className="stack gap-2 grow">
            <div className="row gap-1" style={{ alignItems: 'center' }}>
              <Smartphone size={14} aria-hidden />
              <strong>{t('setupAgent.mobileReadyTitle')}</strong>
            </div>
            <p className="settings-hint" style={{ margin: 0 }}>{t('setupAgent.mobileReadySub')}</p>
            {plainHttpUrl && (
              <p className="settings-err" style={{ margin: 0 }}>{t('live.pair.httpMobileBody')}</p>
            )}
            <div className="row gap-2 wrap">
              <Button
                size="sm"
                variant="secondary"
                icon={Copy}
                onClick={() => void copyText(mobilePayload).then((ok) => toast(t(ok ? 'serverSetup.copied' : 'sources.copyFailed'), { tone: ok ? 'ok' : 'danger' }))}
              >
                {t('serverSetup.copyMobile')}
              </Button>
            </div>
          </div>
        </div>
      )}

      <div className="row" style={{ justifyContent: 'flex-end' }}>
        <Button variant="primary" onClick={onDone}>{t('setupAgent.finishBtn')}</Button>
      </div>
    </div>
  )
}

export function SetupAgentModal({ open, mode, engine, cliId = 'claude', errorContext, onBack, onClose, onConnected }: SetupAgentModalProps) {
  const t = useT()
  const { lang, toast } = useStore()
  const bridge = window.aaSetup
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [feed, setFeed] = useState<FeedItem[]>([])
  const [thinking, setThinking] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [installProgress, setInstallProgress] = useState<SetupProgressState | null>(null)
  const [installLogs, setInstallLogs] = useState<string[]>([])
  const [input, setInput] = useState('')
  const [connectedResult, setConnectedResult] = useState<{ hub?: HubConfig; mode: 'remote' | 'local' } | null>(null)
  const [migrationModalHidden, setMigrationModalHidden] = useState(false)
  const pendingMigCardRef = useRef<{
    pendingJoinId: string
    url: string
    alreadyConnected?: boolean
    clientCode?: string
    deepLink?: string
    tlsMode?: string
    serviceManager?: 'systemd' | 'supervisor'
    containerType?: 'none' | 'docker' | 'podman' | 'wsl' | 'container'
    isIntranet?: boolean
    listenHost?: string
    listenPort?: number
    manageCommand?: string
    logPath?: string
    codeCommand?: string
    notices?: string[]
  } | null>(null)
  const [modalBox, setModalBox] = useState<ModalBox | null>(null)
  const [expanded, setExpanded] = useState(false)
  const [dragging, setDragging] = useState(false)
  const cardRef = useRef<HTMLDivElement>(null)
  const preExpandBoxRef = useRef<ModalBox | null>(null)
  const dragCleanupRef = useRef<(() => void) | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const sidRef = useRef<string | null>(null)
  const closedSessionIdsRef = useRef<Set<string>>(new Set())
  const sendingRef = useRef(false)
  const onConnectedRef = useRef(onConnected)
  onConnectedRef.current = onConnected
  const seqRef = useRef(0)
  const nextId = () => `bsi_${++seqRef.current}`

  const migration = useDesktopRemoteMigration({
    bridge,
    onCompleted: async (res) => {
      const meta = pendingMigCardRef.current
      pendingMigCardRef.current = null
      setMigrationModalHidden(false)
      setFeed((prev) => prev.map((item) => (
        item.kind === 'migration_choice' && item.state === 'pending'
          ? { ...item, state: 'resolved' as const }
          : item
      )))
      if (!res.hydrated) {
        docSync.reset()
        invalidateAllCatalogs()
      }
      if (meta?.alreadyConnected || res.alreadyConnected) {
        const msg = res.report ? formatMigrationReportToast(t, res.report) : t('migration.toast.resolved')
        toast(msg, { tone: 'ok' })
        return
      }
      const syncObj = res.chiefSync as { synced?: boolean; chief?: { chiefOnline?: boolean; configured?: boolean } } | undefined
      const chiefSynced = Boolean(syncObj?.synced)
      const chiefOnline = Boolean(syncObj?.chief?.chiefOnline)
      const chiefStatus = chiefOnline ? 'online' : (chiefSynced || syncObj?.chief?.configured ? 'activating' : undefined)
      setInstallProgress((p) => (
        p && (p.percent < 100 || p.status !== 'done')
          ? { ...p, phase: 'done', step: 5, percent: 100, status: 'done', label: undefined, messageKey: 'setup.agentSetup.progressDone' }
          : p
      ))
      setInstallLogs([])
      setConnectedResult({ hub: res.hub, mode: 'remote' })
      setFeed((prev) => [...prev, {
        id: nextId(),
        kind: 'connected',
        mode: 'remote',
        url: meta?.url || res.url,
        hub: res.hub,
        clientCode: meta?.clientCode,
        deepLink: meta?.deepLink,
        tlsMode: meta?.tlsMode,
        chiefSynced,
        chiefOnline,
        chiefStatus,
        serviceManager: meta?.serviceManager,
        containerType: meta?.containerType,
        isIntranet: meta?.isIntranet,
        listenHost: meta?.listenHost,
        listenPort: meta?.listenPort,
        manageCommand: meta?.manageCommand,
        logPath: meta?.logPath,
        codeCommand: meta?.codeCommand,
        notices: meta?.notices,
      }])
      await onConnectedRef.current?.(res.hub, 'remote', meta?.url || res.url)
    },
  })
  const openMigrationRef = useRef(migration.openInspection)
  openMigrationRef.current = migration.openInspection
  const clearMigrationLocalRef = useRef(migration.clearLocal)
  clearMigrationLocalRef.current = migration.clearLocal
  const cancelMigrationRef = useRef(migration.cancel)
  cancelMigrationRef.current = migration.cancel
  const migrationInspectionRef = useRef(migration.inspection)
  migrationInspectionRef.current = migration.inspection
  const migrationBusyRef = useRef(migration.busy)
  migrationBusyRef.current = migration.busy

  useEffect(() => {
    if (!open) return
    setSetupModalOwnsMigration(true)
    return () => {
      setSetupModalOwnsMigration(false)
    }
  }, [open])

  useEffect(() => {
    if (!open) {
      dragCleanupRef.current?.()
      dragCleanupRef.current = null
      setDragging(false)
      setModalBox(null)
      setExpanded(false)
      setMigrationModalHidden(false)
      preExpandBoxRef.current = null
      const curMig = migrationInspectionRef.current
      if (curMig) {
        if (curMig.alreadyConnected) {
          clearMigrationLocalRef.current()
        } else {
          void cancelMigrationRef.current()
        }
      }
      pendingMigCardRef.current = null
    }
    return () => {
      dragCleanupRef.current?.()
      dragCleanupRef.current = null
    }
  }, [open])

  useEffect(() => {
    if (!open) return
    const onResize = () => {
      const vp = readViewportBounds()
      if (expanded) {
        setModalBox(computeExpandedModalBox(vp))
      } else {
        setModalBox((prev) => (prev ? clampModalBox(prev, vp) : null))
      }
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [open, expanded])

  const captureCurrentBox = useCallback((): ModalBox => {
    if (modalBox) return modalBox
    const el = cardRef.current
    if (el) {
      const r = el.getBoundingClientRect()
      return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) }
    }
    const vp = readViewportBounds()
    const w = Math.min(720, vp.width - 40)
    const h = Math.min(680, vp.height - vp.topInset - 24)
    return { x: Math.round((vp.width - w) / 2), y: Math.round(vp.topInset + (vp.height - vp.topInset - h) / 2), w, h }
  }, [modalBox])

  const startResize = useCallback((dir: ResizeDir) => (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    e.preventDefault()
    e.stopPropagation()
    const startBox = captureCurrentBox()
    const startX = e.clientX
    const startY = e.clientY
    setExpanded(false)
    setModalBox(startBox)
    setDragging(true)

    const onMove = (ev: PointerEvent) => {
      const vp = readViewportBounds()
      setModalBox(computeResizedModalBox(startBox, dir, ev.clientX - startX, ev.clientY - startY, vp))
    }
    const finish = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', finish)
      window.removeEventListener('pointercancel', finish)
      dragCleanupRef.current = null
      setDragging(false)
    }
    dragCleanupRef.current?.()
    dragCleanupRef.current = finish
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', finish)
    window.addEventListener('pointercancel', finish)
  }, [captureCurrentBox])

  const startHeaderDrag = useCallback((e: ReactPointerEvent<HTMLElement>) => {
    if (e.button !== 0) return
    const target = e.target as HTMLElement | null
    if (target?.closest('button, a, input, textarea, [data-no-drag]')) return
    e.preventDefault()
    const startBox = captureCurrentBox()
    const startX = e.clientX
    const startY = e.clientY
    let moved = false

    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startX
      const dy = ev.clientY - startY
      if (!moved && Math.abs(dx) < 3 && Math.abs(dy) < 3) return
      if (!moved) {
        moved = true
        setExpanded(false)
        setDragging(true)
      }
      const vp = readViewportBounds()
      setModalBox(computeMovedModalBox(startBox, dx, dy, vp))
    }
    const finish = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', finish)
      window.removeEventListener('pointercancel', finish)
      dragCleanupRef.current = null
      setDragging(false)
    }
    dragCleanupRef.current?.()
    dragCleanupRef.current = finish
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', finish)
    window.addEventListener('pointercancel', finish)
  }, [captureCurrentBox])

  const toggleExpand = useCallback(() => {
    const vp = readViewportBounds()
    if (expanded) {
      setExpanded(false)
      setModalBox(preExpandBoxRef.current ? clampModalBox(preExpandBoxRef.current, vp) : null)
      preExpandBoxRef.current = null
    } else {
      preExpandBoxRef.current = modalBox
      setExpanded(true)
      setModalBox(computeExpandedModalBox(vp))
    }
  }, [expanded, modalBox])

  useEffect(() => {
    if (!open || !bridge?.bootstrapStart) return
    let active = true
    setFeed([])
    setThinking(true)
    setStopping(false)
    setInstallProgress(null)
    setInstallLogs([])
    setConnectedResult(null)
    setInput('')

    let latestProgressStatus: BootstrapProgressStatus | null = null

    const applyProgress = (patch: {
      phase?: ServerProvisionProgress['phase'] | 'done'
      step?: number
      totalSteps?: number
      percent?: number
      status?: BootstrapProgressStatus
      messageKey?: string
      label?: string
      logLine?: string
      resetLogs?: boolean
      clear?: boolean
    }) => {
      if (patch.clear) {
        latestProgressStatus = null
        setInstallProgress(null)
        setInstallLogs([])
        return
      }
      const nextStatusHint: BootstrapProgressStatus = patch.status
        ?? (typeof patch.percent === 'number' && Number.isFinite(patch.percent) && Math.round(patch.percent) >= 100 ? 'done' : 'running')
      latestProgressStatus = nextStatusHint
      setInstallProgress((prev) => {
        const nextPercent = typeof patch.percent === 'number' && Number.isFinite(patch.percent)
          ? Math.max(0, Math.min(100, Math.round(patch.percent)))
          : (prev?.percent ?? 10)
        const nextStatus: BootstrapProgressStatus = patch.status ?? (nextPercent >= 100 ? 'done' : 'running')
        const hasLabel = typeof patch.label === 'string' && patch.label.trim().length > 0
        const hasMsgKey = typeof patch.messageKey === 'string' && patch.messageKey.trim().length > 0
        return {
          phase: patch.phase ?? prev?.phase ?? (nextPercent >= 100 ? 'done' : 'install'),
          step: patch.step ?? prev?.step ?? 1,
          totalSteps: patch.totalSteps ?? prev?.totalSteps ?? 5,
          percent: nextPercent,
          status: nextStatus,
          label: hasLabel ? patch.label!.trim() : (hasMsgKey ? undefined : prev?.label),
          messageKey: hasLabel ? undefined : (hasMsgKey ? patch.messageKey!.trim() : prev?.messageKey),
        }
      })
      const isDone = patch.status === 'done' || (typeof patch.percent === 'number' && patch.percent >= 100)
      if (isDone) {
        setInstallLogs([])
      } else if (patch.resetLogs) {
        setInstallLogs(patch.logLine ? [patch.logLine] : [])
      } else if (patch.logLine) {
        const line = patch.logLine
        setInstallLogs((prev) => (prev[prev.length - 1] === line ? prev : [...prev.slice(-6), line]))
      }
    }

    const offEvt = bridge.onBootstrapEvent?.((evt: BootstrapAgentEvent) => {
      if (!active) return
      if (evt.sessionId && closedSessionIdsRef.current.has(evt.sessionId)) return
      if (sidRef.current && evt.sessionId !== sidRef.current) return
      if (evt.type === 'thinking') {
        setThinking(evt.active)
        if (!evt.active) {
          setStopping(false)
          if (latestProgressStatus === 'running') {
            latestProgressStatus = 'paused'
            setInstallLogs([])
          }
          setInstallProgress((prev) => settleSetupProgressOnIdle(prev))
        }
      } else if (evt.type === 'assistant_message') {
        setFeed((prev) => [...prev, { id: nextId(), kind: 'assistant', text: evt.text }])
      } else if (evt.type === 'progress') {
        applyProgress(evt)
      } else if (evt.type === 'tool_start') {
        setFeed((prev) => [...prev, { id: nextId(), kind: 'tool', tool: evt.tool, status: 'running', detail: evt.detail }])
      } else if (evt.type === 'tool_done') {
        const isAborted = evt.aborted === true || evt.error === 'E_ABORTED'
        setFeed((prev) => {
          const idx = [...prev].reverse().findIndex((x) => x.kind === 'tool' && x.tool === evt.tool && x.status === 'running')
          if (idx < 0) return prev
          const realIdx = prev.length - 1 - idx
          const copy = [...prev]
          const cur = copy[realIdx] as Extract<FeedItem, { kind: 'tool' }>
          copy[realIdx] = {
            ...cur,
            status: isAborted ? 'aborted' : (evt.ok ? 'ok' : 'fail'),
            detail: isAborted ? (cur.detail || undefined) : (evt.summary || cur.detail || evt.error),
          }
          return copy
        })
      } else if (evt.type === 'aborted') {
        setStopping(false)
        setThinking(false)
        setFeed((prev) => [
          ...prev.map((x) => (x.kind === 'tool' && x.status === 'running' ? { ...x, status: 'aborted' as const } : x)),
          { id: nextId(), kind: 'notice', messageKey: 'setupAgent.interruptedNotice' },
        ])
      } else if (evt.type === 'connected_card') {
        latestProgressStatus = 'done'
        setInstallProgress((p) => (
          p && (p.percent < 100 || p.status !== 'done')
            ? { ...p, phase: 'done', step: 5, percent: 100, status: 'done', label: undefined, messageKey: 'setup.agentSetup.progressDone' }
            : p
        ))
        setInstallLogs([])
        setConnectedResult({ hub: evt.hub, mode: evt.mode })
        setFeed((prev) => [...prev, {
          id: nextId(),
          kind: 'connected',
          mode: evt.mode,
          url: evt.url,
          hub: evt.hub,
          clientCode: evt.clientCode,
          deepLink: evt.deepLink,
          tlsMode: evt.tlsMode,
          chiefSynced: evt.chiefSynced,
          chiefOnline: evt.chiefOnline,
          chiefStatus: evt.chiefStatus,
          serviceManager: evt.serviceManager,
          containerType: evt.containerType,
          isIntranet: evt.isIntranet,
          listenHost: evt.listenHost,
          listenPort: evt.listenPort,
          manageCommand: evt.manageCommand,
          logPath: evt.logPath,
          codeCommand: evt.codeCommand,
          notices: evt.notices,
        }])
        if (evt.hub) {
          void onConnectedRef.current?.(evt.hub, evt.mode, evt.url)
        }
      } else if (evt.type === 'migration_conflict_card') {
        const alreadyConnected = Boolean(evt.alreadyConnected || evt.inspection?.alreadyConnected)
        pendingMigCardRef.current = {
          pendingJoinId: evt.pendingJoinId,
          url: evt.url,
          alreadyConnected,
          clientCode: evt.clientCode,
          deepLink: evt.deepLink,
          tlsMode: evt.tlsMode,
          serviceManager: evt.serviceManager,
          containerType: evt.containerType,
          isIntranet: evt.isIntranet,
          listenHost: evt.listenHost,
          listenPort: evt.listenPort,
          manageCommand: evt.manageCommand,
          logPath: evt.logPath,
          codeCommand: evt.codeCommand,
          notices: evt.notices,
        }
        setMigrationModalHidden(false)
        openMigrationRef.current(evt.inspection)
        if (!alreadyConnected && latestProgressStatus === 'running') {
          latestProgressStatus = 'paused'
          setInstallLogs([])
          setInstallProgress((p) => (
            p && p.status === 'running'
              ? { ...p, status: 'paused', label: undefined, messageKey: 'setupAgent.progressWaitingMigration' }
              : p
          ))
        }
        setFeed((prev) => [
          ...prev.map((item) => (
            item.kind === 'migration_choice' && item.state === 'pending'
              ? { ...item, state: 'canceled' as const }
              : item
          )),
          {
            id: nextId(),
            kind: 'migration_choice',
            pendingJoinId: evt.pendingJoinId,
            url: evt.url,
            scenario: evt.inspection.scenario,
            alreadyConnected,
            state: 'pending',
          },
        ])
      } else if (evt.type === 'error') {
        setStopping(false)
        setFeed((prev) => [...prev, { id: nextId(), kind: 'error', text: evt.message }])
      }
    })

    const offPendingMig = bridge.onPendingMigrationChanged?.((next) => {
      if (!active) return
      if (!next) {
        // Keep modal open until confirmPlan finishes post-migration client sync & hydration.
        if (migrationBusyRef.current) return
        pendingMigCardRef.current = null
        setMigrationModalHidden(false)
        clearMigrationLocalRef.current()
        setFeed((prev) => prev.map((item) => (
          item.kind === 'migration_choice' && item.state === 'pending'
            ? { ...item, state: 'resolved' as const }
            : item
        )))
        // Resolved via chat tool (`resolve_pending_migration`): warm-hydrate devices, bots, docs, and sessions.
        const activeHub = getHub()
        if (activeHub) {
          void hydrateHubAfterMigration({ hub: activeHub }).catch(() => undefined)
        }
      }
    })

    const offProg = bridge.onProvisionProgress?.((prog) => {
      if (!active) return
      applyProgress({
        phase: prog.phase,
        step: prog.step,
        totalSteps: prog.totalSteps,
        percent: prog.percent,
        status: prog.percent >= 100 ? 'done' : 'running',
        messageKey: prog.messageKey,
        logLine: prog.logLine,
      })
    })

    void setupValue(bridge.bootstrapStart({ mode, lang, engine, cliId, ...(errorContext ? { errorContext } : {}) }))
      .then((res) => {
        if (!active) {
          void bridge.bootstrapClose?.({ sessionId: res.sessionId })
          return
        }
        sidRef.current = res.sessionId
        setSessionId(res.sessionId)
      })
      .catch((e) => {
        if (!active) return
        setThinking(false)
        setStopping(false)
        const rawMsg = e instanceof Error ? e.message : ''
        const displayMsg = /^E_[A-Z_]+$/.test(rawMsg) ? errText(t, rawMsg) : (rawMsg || errText(t, 'E_SETUP_FAILED'))
        setFeed([{ id: nextId(), kind: 'error', text: displayMsg }])
      })

    return () => {
      active = false
      offEvt?.()
      offPendingMig?.()
      offProg?.()
      if (sidRef.current) {
        closedSessionIdsRef.current.add(sidRef.current)
        if (closedSessionIdsRef.current.size > 32) {
          const oldest = closedSessionIdsRef.current.values().next().value
          if (oldest) closedSessionIdsRef.current.delete(oldest)
        }
        void bridge.bootstrapClose?.({ sessionId: sidRef.current })
        sidRef.current = null
      }
      sendingRef.current = false
    }
  }, [open, mode, engine, cliId]) // eslint-disable-line react-hooks/exhaustive-deps

  const scrollFeedToBottom = useCallback(() => {
    const el = scrollRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [])

  useEffect(() => {
    scrollFeedToBottom()
  }, [feed, thinking, installProgress, scrollFeedToBottom])

  useEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 132)}px`
  }, [input])

  const displayProgress = resolveSetupProgressDisplay(installProgress, thinking)
  const migrationModalVisible = migration.open && !migrationModalHidden

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.isComposing && e.keyCode !== 229 && !thinking && !migrationModalVisible && displayProgress?.status !== 'running') {
        e.stopImmediatePropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [open, thinking, migrationModalVisible, displayProgress?.status, onClose])

  if (!open) return null

  const sendText = async () => {
    const text = input.trim()
    if (!text || !sessionId || thinking || sendingRef.current || !bridge?.bootstrapSend) return
    sendingRef.current = true
    const optimisticId = nextId()
    setInput('')
    setThinking(true)
    setFeed((prev) => [...prev, { id: optimisticId, kind: 'user', text }])
    try {
      await setupValue(bridge.bootstrapSend({ sessionId, text }))
    } catch (e) {
      setThinking(false)
      setInput((cur) => (cur.trim() === '' ? text : cur))
      const rawMsg = e instanceof Error ? e.message : ''
      const displayMsg = /^E_[A-Z_]+$/.test(rawMsg) ? errText(t, rawMsg) : (rawMsg || errText(t, 'E_SETUP_FAILED'))
      setFeed((prev) => [
        ...prev.filter((item) => item.id !== optimisticId),
        { id: nextId(), kind: 'error', text: displayMsg },
      ])
    } finally {
      sendingRef.current = false
    }
  }

  const stopAgent = async () => {
    if (!sessionId || !thinking || stopping || !bridge?.bootstrapStop) return
    setStopping(true)
    try {
      await setupValue(bridge.bootstrapStop({ sessionId }))
    } catch {
      /* session events will settle state */
    } finally {
      setStopping(false)
    }
  }

  const titleKey = mode === 'manage-server'
    ? 'setupAgent.titleManage'
    : mode === 'setup-local'
      ? 'setupAgent.titleLocal'
      : 'setupAgent.titleRemote'

  const toolLabel = (toolName: string) => {
    const key = `setupAgent.tool.${toolName}`
    const translated = t(key)
    return translated === key ? toolName : translated
  }

  const progressText = displayProgress
    ? (displayProgress.label || t(displayProgress.messageKey || 'serverSetup.running'))
    : ''
  const visibleProgressLogs =
    displayProgress &&
    displayProgress.status !== 'done' &&
    !(installProgress?.status === 'running' && !thinking)
      ? installLogs
      : []

  const modalStyle = modalBox
    ? {
        position: 'fixed' as const,
        left: modalBox.x,
        top: modalBox.y,
        width: modalBox.w,
        height: modalBox.h,
        maxWidth: 'none',
        maxHeight: 'none',
        margin: 0,
      }
    : undefined

  const modal = (
    <div className="setup-modal-backdrop" role="dialog" aria-modal="true" aria-label={t(titleKey)}>
      <div
        ref={cardRef}
        className={cx('setup-modal-card is-chat is-resizable', modalBox && 'is-positioned', dragging && 'is-dragging')}
        style={modalStyle}
      >
        {RESIZE_DIRS.map((dir) => (
          <div
            key={dir}
            className={`setup-resize-handle is-${dir}`}
            aria-hidden
            title={dir === 'se' ? t('setupAgent.resizeHint') : undefined}
            onPointerDown={startResize(dir)}
          />
        ))}
        <header
          className="setup-modal-head is-draggable"
          onPointerDown={startHeaderDrag}
          onDoubleClick={(e) => {
            if ((e.target as HTMLElement | null)?.closest('button, a, input, textarea')) return
            toggleExpand()
          }}
        >
          <div className="row gap-2 grow" style={{ alignItems: 'center', minWidth: 0 }}>
            {onBack && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                icon={ArrowLeft}
                className="setup-modal-back"
                data-testid="setup-agent-back-btn"
                disabled={migration.busy}
                onClick={onBack}
              >
                {t('common.back')}
              </Button>
            )}
            <span className="agent-setup-hero-mark" aria-hidden><AiMark size={16} strokeWidth={2} /></span>
            <div className="row gap-2 wrap" style={{ alignItems: 'center', minWidth: 0 }}>
              <strong className="clamp-1">{t(titleKey)}</strong>
              <Pill tone="accent">{engine === 'cli' ? cliId.toUpperCase() : t('setupAgent.badgeInstant')}</Pill>
            </div>
          </div>
          <div className="row gap-1" style={{ alignItems: 'center', flex: 'none' }}>
            <button
              type="button"
              className="icon-btn"
              aria-label={t(expanded ? 'setupAgent.restore' : 'setupAgent.expand')}
              title={t(expanded ? 'setupAgent.restore' : 'setupAgent.expand')}
              onClick={toggleExpand}
            >
              {expanded ? <Minimize2 size={15} aria-hidden /> : <Maximize2 size={15} aria-hidden />}
            </button>
            <button type="button" className="icon-btn" aria-label={t('common.close')} onClick={onClose}>
              <X size={16} aria-hidden />
            </button>
          </div>
        </header>

        <div className="bs-feed" ref={scrollRef}>
          {feed.map((item) => {
            if (item.kind === 'user') {
              return <div key={item.id} className="bs-bubble is-user">{item.text}</div>
            }
            if (item.kind === 'assistant') {
              return (
                <div key={item.id} className="bs-bubble is-ai">
                  <AssistantBubbleBody text={item.text} />
                </div>
              )
            }
            if (item.kind === 'tool') {
              return (
                <div
                  key={item.id}
                  className={cx(
                    'bs-tool-pill',
                    item.status === 'ok' && 'is-ok',
                    item.status === 'fail' && 'is-fail',
                    item.status === 'aborted' && 'is-aborted',
                  )}
                >
                  {item.status === 'running' ? (
                    <Loader2 size={12} className="spin" aria-hidden />
                  ) : item.status === 'ok' ? (
                    <Check size={12} aria-hidden />
                  ) : item.status === 'aborted' ? (
                    <Square size={10} fill="currentColor" aria-hidden />
                  ) : (
                    <X size={12} aria-hidden />
                  )}
                  <span>{toolLabel(item.tool)}</span>
                  {item.detail && <code>{item.detail}</code>}
                  {item.status === 'aborted' && <span className="bs-tool-aborted-tag">{t('setupAgent.toolAborted')}</span>}
                </div>
              )
            }
            if (item.kind === 'notice') {
              return (
                <div key={item.id} className="bs-notice" role="status">
                  {t(item.messageKey)}
                </div>
              )
            }
            if (item.kind === 'migration_choice') {
              if (item.state === 'resolved') {
                return (
                  <div key={item.id} className="bs-card bs-card-done" data-testid="bs-migration-card-resolved">
                    <Check size={14} aria-hidden />
                    <span>{t('setupAgent.migrationCardResolved')}</span>
                  </div>
                )
              }
              if (item.state === 'canceled') {
                return (
                  <div key={item.id} className="bs-card bs-card-muted">
                    <span>{t('setupAgent.migrationCardCanceled')}</span>
                  </div>
                )
              }
              return (
                <div key={item.id} className="bs-card bs-confirm-card" data-testid="bs-migration-card-pending">
                  <div className="row gap-2" style={{ alignItems: 'center' }}>
                    <AlertTriangle size={15} aria-hidden />
                    <strong>{t('setupAgent.migrationCardTitle')}</strong>
                  </div>
                  <p className="settings-hint" style={{ margin: 0 }}>
                    {t(item.alreadyConnected ? 'setupAgent.migrationCardConnectedSub' : 'setupAgent.migrationCardPendingSub')}
                  </p>
                  <div className="row gap-2 wrap" style={{ justifyContent: 'flex-end' }}>
                    <Button
                      size="sm"
                      variant="primary"
                      onClick={() => setMigrationModalHidden(false)}
                    >
                      {t('setupAgent.migrationCardOpenBtn')}
                    </Button>
                  </div>
                </div>
              )
            }
            if (item.kind === 'connected') {
              return <ConnectedCardInline key={item.id} item={item} onDone={onClose} onMediaReady={scrollFeedToBottom} />
            }
            return <div key={item.id} className="onb-result is-bad" role="alert">{item.text}</div>
          })}

          {thinking && (
            <div className="bs-thinking">
              <Loader2 size={13} className="spin" aria-hidden />
              <span>{stopping ? t('setupAgent.stoppingBtn') : t('setupAgent.thinking')}</span>
            </div>
          )}
        </div>

        {displayProgress && (
          <div className="bs-progress-dock">
            <div
              className={cx(
                'server-progress-box',
                'is-docked',
                displayProgress.status === 'done' && 'is-done',
                displayProgress.status === 'paused' && 'is-paused',
                displayProgress.status === 'error' && 'is-error',
              )}
              aria-live="polite"
            >
              <div className="row between gap-2" style={{ alignItems: 'center' }}>
                <div className="row gap-2" style={{ alignItems: 'center', minWidth: 0 }}>
                  {displayProgress.status === 'running' ? (
                    <Loader2 size={13} className="spin" aria-hidden />
                  ) : displayProgress.status === 'done' ? (
                    <Check size={13} strokeWidth={2.4} aria-hidden />
                  ) : displayProgress.status === 'paused' ? (
                    <CirclePause size={13} aria-hidden />
                  ) : (
                    <AlertTriangle size={13} aria-hidden />
                  )}
                  <strong className="bs-progress-label">{progressText}</strong>
                </div>
                <div className="row gap-2" style={{ alignItems: 'center', flex: 'none' }}>
                  <span className="settings-hint num">{displayProgress.percent}%</span>
                  {displayProgress.status !== 'running' && (
                    <button
                      type="button"
                      className="bs-progress-dismiss"
                      aria-label={t('setupAgent.progressDismiss')}
                      onClick={() => {
                        setInstallProgress(null)
                        setInstallLogs([])
                      }}
                    >
                      <X size={12} aria-hidden />
                    </button>
                  )}
                </div>
              </div>
              <div
                className="server-progress-bar"
                role="progressbar"
                aria-valuenow={displayProgress.percent}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-label={progressText}
              >
                <div
                  className="server-progress-fill"
                  style={{ width: `${displayProgress.percent === 0 ? 0 : Math.min(100, Math.max(6, displayProgress.percent))}%` }}
                />
              </div>
              {visibleProgressLogs.length > 0 && (
                <pre className="server-progress-log">{visibleProgressLogs.join('\n')}</pre>
              )}
            </div>
          </div>
        )}

        <footer className="bs-composer">
          <textarea
            ref={textareaRef}
            className="input bs-composer-input grow"
            rows={1}
            value={input}
            disabled={!sessionId}
            placeholder={t('setupAgent.inputPh')}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                e.preventDefault()
                if (!thinking) void sendText()
              }
            }}
          />
          {thinking && bridge?.bootstrapStop ? (
            <Button
              variant="danger"
              icon={Square}
              disabled={!sessionId || stopping}
              title={t('setupAgent.stopHint')}
              onClick={() => void stopAgent()}
            >
              {stopping ? t('setupAgent.stoppingBtn') : t('setupAgent.stopBtn')}
            </Button>
          ) : (
            <Button variant="primary" icon={Send} disabled={!sessionId || thinking || !input.trim()} onClick={() => void sendText()}>
              {t('serverChat.send')}
            </Button>
          )}
          {connectedResult && (
            <Button variant="secondary" onClick={onClose}>{t('setupAgent.finishBtn')}</Button>
          )}
        </footer>
      </div>
      <MigrationConflictModal
        open={migrationModalVisible}
        inspection={migration.inspection}
        busy={migration.busy}
        progress={migration.progress}
        error={migration.error}
        onConfirm={migration.confirmPlan}
        onCancel={() => {
          if (migration.busy) return
          // Hide modal so the user can review the assistant's guidance in chat or reopen from the inline card;
          // for alreadyConnected flows, closing SetupAgentModal will hand off to PendingMigrationHost automatically.
          setMigrationModalHidden(true)
        }}
      />
    </div>
  )

  return typeof document !== 'undefined' && document.body ? createPortal(modal, document.body) : modal
}
