/** Sources: configured connections on the left, monitoring & dual-placement connector settings on the right. */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { BookOpen, CheckCircle2, Cloud, Download, ExternalLink, FileUp, Search, Send } from 'lucide-react'
import { AiMark, AlertTriangle, Copy, Laptop, MessageCircle, Plus, Radio, RefreshCw } from '../../ui/icons'
import type { PageProps } from '../../App'
import { useT, useLang, type TFn } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { useLiveMode } from '../../lib/api'
import { getHub, useHub, hubKey } from '../../lib/api/hub'
import { isApiError } from '../../lib/api/client'
import { openLiveSession } from '../../features/live/useLive'
import { CHIEF_SESSION, prefillDraft } from '../../features/chat/prefill'
import { findLatestAgentSession } from '../../features/chat/botUi'
import {
  sourcesApi,
  type DeviceSummary,
  type InfoSource,
  type ImportResult,
  type SourceEvent,
  type SourceSubject,
} from '../../lib/api/sources'
import { AutoGrowTextarea, Button, ConfirmDialog, EmptyState, IconButton, Overlay, SelectField, Switch, cx } from '../../ui'
import { SwipeBackLayer } from '../../ui/SwipeBackLayer'
import { useBreakpoint } from '../../lib/router'
import { displayLabel } from '../../lib/labels'
import { copyText } from '../../lib/clipboard'
import { SourceAnalysis } from '../../features/extraction/ExtractionAnalysis'
import { MonitorCard } from '../../features/extraction/MonitorCard'
import {
  buildTextImportPayload,
  extractDocumentTitle,
  scopeImport,
  subjectForTextDocument,
} from './importScope'
import { SourceSetup, KIND_ICONS } from './SourceSetup'
import { SecretInput } from './SourceSetupModal'
import { TargetEditor, mergeTargets } from './TargetEditor'
import { ClawbotQrCard } from './ClawbotQrCard'
import { OAuthReconnectBox } from './OAuthReconnectBox'
import { splitSourceDisplay } from './sourceDisplay'
import {
  buildFolderBridgeCommand,
  buildQuickPushCurl,
  buildQuickPushNode,
  buildQuickPushPython,
  buildSourceConfigJson,
  canResumeSourceScope,
  canSaveMonitoringScope,
  customSourcesDocUrl,
  isBridgeSource,
  isInboxSubject,
  isLegacyOAuthProvider,
  isMailSource,
  oauthProviderForSource,
  secretUpdateLabelKey,
  supportsAllMode,
} from './sourceGuidance'
import './sources.css'

const errorCode = (e: unknown) =>
  isApiError(e)
    ? e.code
    : e instanceof Error && /^E_[A-Z0-9_]+$/.test(e.message)
      ? e.message
      : 'E_NETWORK'

const imported = (t: TFn, r: ImportResult) =>
  t('sources.importResult', {
    n: r.accepted,
    d: r.duplicates,
    f: r.filtered ?? 0,
  })

const RETENTION_OPTIONS = [7, 30, 90, 365] as const
const SILENCE_OPTIONS = [15, 60, 360, 1440, 10080] as const

export default function Sources({ param, go }: PageProps) {
  const t = useT()
  const lang = useLang()
  const hub = useHub()
  const live = useLiveMode()
  const bp = useBreakpoint()
  const phone = bp === 'phone'
  const { toast, agents, sessions } = useStore()
  const askingRef = useRef(false)
  const [sources, setSources] = useState<InfoSource[]>([])
  const [loading, setLoading] = useState(false)
  const [ready, setReady] = useState(false)
  const [error, setError] = useState('')
  const [credential, setCredential] = useState<{
    source: InfoSource
    token: string
  } | null>(null)
  const generation = useRef(0)
  const hubId = hub ? `${hub.url}\0${hub.token}` : ''
  const sourcesRef = useRef<InfoSource[]>([])
  const picked = useRef(false)
  const [panel, setPanel] = useState<'catalog' | 'details' | null>(null)
  const [openId, setOpenId] = useState<string | undefined>(param)
  const [detailsDirty, setDetailsDirty] = useState(false)
  const [pendingLeave, setPendingLeave] = useState<(() => void) | null>(null)
  const guardLeave = (action: () => void) => {
    if (detailsDirty) setPendingLeave(() => action)
    else action()
  }

  const refresh = useCallback(async (silent = false) => {
    if (!getHub()) return
    const g = ++generation.current
    if (!silent) setLoading(true)
    try {
      const out = await sourcesApi.list()
      if (g !== generation.current) return
      setSources((cur) => {
        const next = JSON.stringify(cur) === JSON.stringify(out.sources) ? cur : out.sources
        sourcesRef.current = next
        return next
      })
      setError('')
      setReady(true)
    } catch (e) {
      if (g === generation.current) {
        setError(errorCode(e))
        setReady(true)
      }
    } finally {
      if (!silent && g === generation.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!hubId) return
    picked.current = false
    sourcesRef.current = []
    setSources([])
    setPanel(null)
    setOpenId(undefined)
    setCredential(null)
    setReady(false)
    void refresh(false)
    const timer = setInterval(() => void refresh(true), 15000)
    return () => {
      generation.current++
      clearInterval(timer)
    }
  }, [hubId, refresh])

  // Choose the main panel once. Later list changes only update the sidebar.
  useEffect(() => {
    if (!ready || picked.current) return
    picked.current = true
    const list = sourcesRef.current
    if (param && list.some((s) => s.id === param)) {
      setOpenId(param)
      setPanel('details')
      return
    }
    if (list.length > 0) {
      setOpenId(list[0].id)
      setPanel('details')
      return
    }
    setPanel('catalog')
  }, [ready, param])

  useEffect(() => {
    if (!param) return
    if (!picked.current && !sourcesRef.current.some((s) => s.id === param)) return
    setOpenId(param)
    setPanel('details')
  }, [param])

  const askChief = useCallback(async (prompt: string) => {
    if (!live) {
      prefillDraft(CHIEF_SESSION, prompt)
      go('chat', CHIEF_SESSION)
      return
    }
    const superAgent = agents.find((a) => a.kind === 'super')
    const chiefSession = superAgent
      ? findLatestAgentSession(superAgent, sessions)
      : undefined
    if (chiefSession) {
      prefillDraft(chiefSession.id, prompt)
      go('chat', chiefSession.id)
      return
    }
    if (superAgent?.deviceId && !askingRef.current) {
      askingRef.current = true
      try {
        const opened = await openLiveSession({ deviceId: superAgent.deviceId, agentId: superAgent.hostAgentId ?? superAgent.id })
        prefillDraft(opened.id, prompt)
        go('chat', opened.id)
        return
      } catch {
        // Fall through to agent/CHIEF_SESSION routing if opening fails
      } finally {
        askingRef.current = false
      }
    }
    prefillDraft(CHIEF_SESSION, prompt)
    go('chat', superAgent?.id ?? CHIEF_SESSION)
  }, [live, agents, sessions, go])

  const selected = sources.find((s) => s.id === openId)
  const showCatalog = panel === 'catalog'

  if (!hub) {
    return (
      <div className="page">
        <EmptyState
          icon={Radio}
          title={t('sources.title')}
          body={t('sources.connectFirst')}
          action={
            <Button onClick={() => go('settings', 'server')}>
              {t('sources.server')}
            </Button>
          }
        />
      </div>
    )
  }

  return (
    <SwipeBackLayer mode="inline" active={phone} onBack={() => go('settings')}>
    <div className="sources-page sources-workspace">
      <aside className="sources-sidebar" aria-label={t('sources.connected')}>
        <div className="sources-sidebar-head">
          <h1>{t('sources.title')}</h1>
          <IconButton
            icon={RefreshCw}
            size={15}
            label={t('sources.refresh')}
            disabled={loading}
            onClick={() => void refresh(false)}
          />
        </div>
        <MonitorCard />
        <Button
          className="sources-add"
          variant={showCatalog ? 'primary' : 'secondary'}
          icon={Plus}
          onClick={() => {
            guardLeave(() => {
              setDetailsDirty(false)
              setPanel('catalog')
              setError('')
            })
          }}
        >
          {t('sources.add')}
        </Button>
        {sources.length > 0 && (
          <div className="sources-sidebar-section-label">
            <span>{t('sources.sidebarConnectedLabel')}</span>
            <span className="tabular">{sources.length}</span>
          </div>
        )}
        <nav className="sources-connections">
          {sources.map((s) => {
            const Icon = KIND_ICONS[s.kind] ?? MessageCircle
            const placement = s.placement ?? 'manual'
            const parts = splitSourceDisplay(s, t('sources.kind.' + s.kind), lang)
            const secondary = parts.subtitle || t('sources.placement.' + placement)
            return (
              <button
                key={s.id}
                type="button"
                className={cx(
                  'sources-connection',
                  !showCatalog && selected?.id === s.id && 'active',
                )}
                aria-current={
                  !showCatalog && selected?.id === s.id ? 'page' : undefined
                }
                onClick={() => {
                  if (!showCatalog && selected?.id === s.id) return
                  guardLeave(() => {
                    setDetailsDirty(false)
                    setPanel('details')
                    setOpenId(s.id)
                    go('sources', s.id)
                  })
                }}
              >
                <span className="sources-icon-tile" aria-hidden>
                  <Icon size={17} />
                </span>
                <span className="sources-connection-copy">
                  <span className="sources-connection-top">
                    <strong>{parts.title}</strong>
                    <span
                      className={cx('sources-state-dot', 'is-' + s.state)}
                      title={t('sources.state.' + s.state)}
                      aria-label={t('sources.state.' + s.state)}
                    />
                  </span>
                  <small className="sources-connection-sub">{secondary}</small>
                </span>
              </button>
            )
          })}
        </nav>
        {ready && sources.length === 0 && (
          <p className="sources-sidebar-empty">{t('sources.onlyConfigured')}</p>
        )}
        <p className="sources-sidebar-note">{t('sources.sidebarHint')}</p>
      </aside>
      <section
        className="sources-content"
        aria-label={t('sources.configuration')}
      >
        {error && (
          <div className="sources-error" role="alert">
            {t('sources.error', { code: error })}
          </div>
        )}
        {showCatalog ? (
          <SourceSetup
            key={hubKey(hub)}
            sources={sources}
            onCancel={openId ? () => setPanel('details') : undefined}
            onAskChief={(prompt) => void askChief(prompt)}
            onCreated={async (source, token, results) => {
              if (getHub() !== hub) return
              await refresh(true)
              if (getHub() !== hub) return
              setOpenId(source.id)
              setPanel('details')
              go('sources', source.id)
              if (source.connectionMode === 'bridge' || source.placement === 'bridge') {
                setCredential({ source, token })
              }
              if (results) {
                toast(imported(t, results), { tone: 'ok' })
              } else {
                toast(t('sources.createdToast', { name: source.name }), { tone: 'ok' })
              }
            }}
          />
        ) : selected ? (
          <SourceDetails
            key={hubKey(hub) + ':' + selected.id}
            source={selected}
            go={go}
            onAskChief={(prompt) => void askChief(prompt)}
            onChanged={() => refresh(true)}
            onCredential={(token) => setCredential({ source: selected, token })}
            onDirtyChange={setDetailsDirty}
            onDeleted={async () => {
              setDetailsDirty(false)
              setOpenId(undefined)
              setPanel('catalog')
              await refresh(true)
              go('sources')
            }}
          />
        ) : (
          <EmptyState
            icon={Radio}
            title={t('common.loading')}
          />
        )}
      </section>
      <CredentialDialog
        value={credential}
        onClose={() => setCredential(null)}
      />
      <ConfirmDialog
        open={pendingLeave !== null}
        danger
        title={t('common.unsavedTitle')}
        body={t('common.unsavedBody')}
        confirmLabel={t('common.unsavedDiscard')}
        cancelLabel={t('common.unsavedStay')}
        onConfirm={() => {
          const fn = pendingLeave
          setPendingLeave(null)
          fn?.()
        }}
        onClose={() => setPendingLeave(null)}
      />
    </div>
    </SwipeBackLayer>
  )
}

function SourceDetails({
  source,
  go,
  onAskChief,
  onChanged,
  onCredential,
  onDirtyChange,
  onDeleted,
}: {
  source: InfoSource
  go: PageProps['go']
  onAskChief(prompt: string): void
  onChanged(): Promise<void>
  onCredential(token: string): void
  onDirtyChange?: (dirty: boolean) => void
  onDeleted(): Promise<void>
}) {
  const t = useT()
  const lang = useLang()
  const hub = useHub()
  const { toast } = useStore()

  const [tab, setTab] = useState<'monitor' | 'events' | 'settings'>('monitor')
  const [monitorMode, setMonitorMode] = useState<'all' | 'selected'>(source.monitoring?.mode ?? 'selected')
  const [targets, setTargets] = useState(source.monitoring?.targets ?? [])
  const [busy, setBusy] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const [testingPush, setTestingPush] = useState(false)
  const [testPushResult, setTestPushResult] = useState<{ ok: boolean; text: string } | null>(null)
  const [error, setError] = useState('')
  const [catalog, setCatalog] = useState<SourceSubject[]>([])
  const [events, setEvents] = useState<SourceEvent[]>([])
  const [eventQuery, setEventQuery] = useState('')
  const [importOpen, setImportOpen] = useState(false)
  const [cursor, setCursor] = useState<string | null>(null)
  const [remove, setRemove] = useState(false)
  const [rotate, setRotate] = useState(false)
  const [text, setText] = useState('')
  const [pickedFileName, setPickedFileName] = useState('')
  const [format, setFormat] = useState(source.kind === 'wechat' ? 'chatlab' : 'text')
  const [manualSubject, setManualSubject] = useState('')
  const [dirty, setDirty] = useState(false)
  const [devices, setDevices] = useState<DeviceSummary[]>([])
  const [selectedDeviceId, setSelectedDeviceId] = useState(source.deviceId ?? '')
  const [newSecret, setNewSecret] = useState('')
  const [testingConn, setTestingConn] = useState(false)
  const [connTestResult, setConnTestResult] = useState<{ ok: boolean; message: string } | null>(null)
  const [devApiOpen, setDevApiOpen] = useState(() =>
    isBridgeSource(source.kind, source.provider, source.placement),
  )

  useEffect(() => {
    onDirtyChange?.(dirty || newSecret.trim() !== '')
  }, [dirty, newSecret, onDirtyChange])
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange])

  const legacyOAuth = isLegacyOAuthProvider(source.provider)
  const oauthProvider = oauthProviderForSource(source)
  const Icon = KIND_ICONS[source.kind] ?? MessageCircle
  const parts = splitSourceDisplay(source, t('sources.kind.' + source.kind), lang)

  const input = useRef<HTMLInputElement>(null)
  const alive = useRef(true)
  const draft = useRef<{ key: string; input: unknown } | null>(null)

  useEffect(() => {
    alive.current = true
    return () => { alive.current = false }
  }, [])

  useEffect(() => {
    if (dirty) return
    const next = source.monitoring?.targets ?? []
    setTargets((cur) => (JSON.stringify(cur) === JSON.stringify(next) ? cur : next))
    setMonitorMode(source.monitoring?.mode ?? 'selected')
  }, [source.monitoring, dirty])

  useEffect(() => {
    setSelectedDeviceId(source.deviceId ?? '')
  }, [source.deviceId])

  const valid = () => alive.current && getHub() === hub

  const run = async (fn: () => Promise<void>) => {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await fn()
    } catch (e) {
      if (valid()) setError(errorCode(e))
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  const loadEvents = async (before?: string) => {
    const out = await sourcesApi.events(source.id, before)
    if (valid()) {
      setEvents((cur) => (before ? [...cur, ...out.events] : out.events))
      setCursor(out.nextCursor)
    }
  }

  const loadCatalog = async () => {
    const out = await sourcesApi.catalog(source.id)
    if (valid()) setCatalog(out.subjects)
  }

  useEffect(() => {
    void run(async () => {
      await loadCatalog()
      await loadEvents()
      if (source.placement === 'local_device') {
        const devs = await sourcesApi.devices().catch(() => ({ devices: [] }))
        if (valid()) setDevices(devs.devices)
      }
    })
  }, [])

  const handleOAuthReconnected = async (payload: { accountLabel?: string }) => {
    if (!valid()) return
    setError('')
    setConnTestResult(null)
    toast(
      t('sources.oauth.reconnected', {
        account: payload.accountLabel || source.accountLabel || source.name,
      }),
      { tone: 'ok' },
    )
    await onChanged()
    await loadCatalog().catch(() => {})
    await loadEvents().catch(() => {})
  }

  const syncNow = async () => {
    if (syncing || busy) return
    setSyncing(true)
    setError('')
    try {
      const res = await sourcesApi.sync(source.id)
      if (!valid()) return
      toast(t('sources.syncResult', { n: res.accepted, d: res.duplicates, c: res.discovered ?? res.subjects.length }))
      await loadCatalog()
      await loadEvents()
      await onChanged()
    } catch (e) {
      if (valid()) {
        const code = errorCode(e)
        if (code !== 'E_CONNECTOR_AUTH') setError(code)
        await onChanged()
      }
    } finally {
      if (alive.current) setSyncing(false)
    }
  }

  const canAllowAll = supportsAllMode(source.kind, source.provider)
  const isMail = isMailSource(source.kind, source.provider)
  const isBridge = isBridgeSource(source.kind, source.provider, source.placement)

  const handleToggleAllMode = (nextAll: boolean) => {
    setMonitorMode(nextAll ? 'all' : 'selected')
    if (!nextAll && targets.length === 0 && catalog.length > 0) {
      const seeded = mergeTargets([], catalog, !isMail)
      setTargets(
        isMail
          ? seeded.map((x, idx) => ({
              ...x,
              enabled: isInboxSubject(x) || (idx === 0 && !seeded.some(isInboxSubject)),
            }))
          : seeded,
      )
    }
    setDirty(true)
  }

  const sendTestPush = async () => {
    if (testingPush || busy || source.paused) return
    setTestingPush(true)
    setTestPushResult(null)
    setError('')
    try {
      const res = await sourcesApi.testPush(source.id)
      if (!valid()) return
      const accepted = res.accepted ?? 0
      const filtered = res.filtered ?? 0
      const msg =
        accepted > 0
          ? t('sources.custom.testPushOk', { n: accepted })
          : t('sources.custom.testPushFiltered', { f: filtered })
      setTestPushResult({ ok: accepted > 0, text: msg })
      toast(msg, { tone: accepted > 0 ? 'ok' : undefined })
      await loadCatalog()
      await loadEvents()
      await onChanged()
    } catch (e) {
      if (valid()) {
        const code = errorCode(e)
        setTestPushResult({ ok: false, text: t('sources.error', { code }) })
      }
    } finally {
      if (alive.current) setTestingPush(false)
    }
  }

  const saveTargets = async () =>
    run(async () => {
      const nextMode = canAllowAll
        ? monitorMode
        : source.monitoring?.mode === 'all' && targets.length === 0
          ? 'all'
          : 'selected'
      await sourcesApi.patch(source.id, {
        monitoring: { mode: nextMode, targets },
      })
      if (valid()) {
        setDirty(false)
        await onChanged()
        toast(t('sources.savedTargets'))
      }
    })

  const secretPatchOf = (raw: string): Record<string, string> | undefined => {
    const trimmed = raw.trim()
    if (!trimmed) return undefined
    const secretMap: Record<string, Record<string, string>> = {
      feishu_app: { appSecret: trimmed },
      imap: { password: trimmed },
      telegram_bot: { botToken: trimmed },
      slack_socket: { botToken: trimmed },
      discord_bot: { botToken: trimmed },
    }
    return secretMap[source.provider ?? '']
  }

  const testSavedConnection = async () => {
    setTestingConn(true)
    setConnTestResult(null)
    try {
      const overrideSecret = secretPatchOf(newSecret)
      const res = await sourcesApi.testSavedSource(
        source.id,
        overrideSecret ? { secret: overrideSecret } : undefined,
      )
      if (!valid()) return
      if (res.ok) {
        setConnTestResult({
          ok: true,
          message: t('sources.testSuccess', {
            account: res.accountLabel || source.name,
            count: res.subjects.length,
          }),
        })
      } else {
        setConnTestResult({
          ok: false,
          message: t('sources.testFailed', {
            code: res.errorCode || 'E_ERROR',
            detail: res.detail || res.errorCode || '—',
          }),
        })
      }
    } catch (e) {
      if (!valid()) return
      setConnTestResult({
        ok: false,
        message: t('sources.testFailed', {
          code: isApiError(e) ? e.code : 'E_NETWORK',
          detail: isApiError(e) ? e.message : String(e),
        }),
      })
    } finally {
      if (valid()) setTestingConn(false)
    }
  }

  const saveCredentialUpdate = async () => {
    const patchSecret = secretPatchOf(newSecret)
    if (!patchSecret) return
    await run(async () => {
      await sourcesApi.patch(source.id, { connectorSecret: patchSecret })
      if (valid()) {
        setNewSecret('')
        setConnTestResult(null)
        await onChanged()
        toast(t('sources.credentialsSaved'), { tone: 'ok' })
      }
    })
  }

  const importRecords = async () =>
    run(async () => {
      const mode = source.monitoring?.mode ?? 'selected'
      let payload: unknown
      if (format === 'text') {
        if (!text.trim()) throw new Error('E_VALIDATION')
        const pickedTarget = targets.find((v) => v.id === manualSubject && v.enabled)
        const docTitle = extractDocumentTitle(text, pickedFileName || source.name)
        const subject =
          pickedTarget ??
          (mode === 'all' ? subjectForTextDocument(source.kind, docTitle, pickedFileName || undefined) : undefined)
        if (!subject) throw new Error('E_SUBJECT_REQUIRED')
        const key = JSON.stringify([subject.id, docTitle, text])
        if (draft.current?.key !== key) {
          draft.current = {
            key,
            input: buildTextImportPayload({
              raw: text,
              sourceKind: source.kind,
              subject: {
                id: subject.id,
                kind: subject.kind,
                label: subject.label,
              },
              title: docTitle,
            }),
          }
        }
        payload = draft.current.input
      } else {
        let data
        try {
          data = JSON.parse(text)
        } catch {
          throw new Error('E_EXPORT_JSON')
        }
        payload =
          format === 'chatlab'
            ? { format, data }
            : {
                format: 'normalized',
                events: Array.isArray(data)
                  ? data
                  : data && typeof data === 'object'
                    ? (data as { events?: unknown }).events
                    : undefined,
              }
      }
      const scoped = scopeImport(payload, source.monitoring?.targets ?? [], mode)
      const out = scoped.input
        ? await sourcesApi.import(source.id, scoped.input)
        : { accepted: 0, duplicates: 0, filtered: 0 }
      out.filtered = (out.filtered ?? 0) + scoped.filtered
      if (valid()) {
        toast(imported(t, out))
        setText('')
        setPickedFileName('')
        setImportOpen(false)
        draft.current = null
        await loadEvents()
        await onChanged()
      }
    })

  const when = (n: number | null | undefined) =>
    n ? new Date(n).toLocaleString(lang === 'zh' ? 'zh-CN' : 'en-US') : t('sources.never')

  const formatSilenceOption = (mins: number) => {
    if (mins >= 1440 && mins % 1440 === 0) return t('sources.savedDaysShort', { n: mins / 1440 })
    if (mins >= 60 && mins % 60 === 0) return t('sources.hours', { n: mins / 60 })
    return t('sources.minutes', { n: mins })
  }

  const filteredEvents = useMemo(() => {
    const q = eventQuery.trim().toLowerCase()
    if (!q) return events
    return events.filter((e) =>
      [e.title, e.actor, e.conversation, e.text]
        .filter(Boolean)
        .some((v) => v.toLowerCase().includes(q)),
    )
  }, [events, eventQuery])

  const placement = source.placement ?? 'manual'
  const canSync = placement === 'cloud' || placement === 'local_device'
  const supportsSecretUpdate = Boolean(
    source.provider &&
      ['feishu_app', 'imap', 'telegram_bot', 'slack_socket', 'discord_bot'].includes(source.provider),
  )

  return (
    <div className="sources-details">
      <header className="sources-detail-header">
        <div className="sources-detail-identity">
          <span className="sources-icon-tile is-lg" aria-hidden>
            <Icon size={21} />
          </span>
          <div className="sources-detail-copy">
            <div className="sources-detail-title-row">
              <h2>{parts.title}</h2>
              <span className={cx('sources-state-chip', 'is-' + source.state)}>
                <span className={cx('sources-state-dot', 'is-' + source.state)} aria-hidden />
                {t('sources.state.' + source.state)}
              </span>
            </div>
            {(parts.subtitle || source.lastSyncAt) && (
              <p className="sources-detail-meta">
                {parts.subtitle && <span>{parts.subtitle}</span>}
                {source.lastSyncAt && <span>{t('sources.lastSync', { time: when(source.lastSyncAt) })}</span>}
              </p>
            )}
          </div>
        </div>
        <div className="sources-header-actions">
          {canSync ? (
            <Button
              variant="secondary"
              className="sources-pill-cta"
              icon={RefreshCw}
              disabled={syncing || busy || source.paused || source.state === 'device_offline'}
              onClick={() => void syncNow()}
            >
              {syncing ? t('sources.syncing') : t('sources.syncNow')}
            </Button>
          ) : (
            <IconButton
              icon={RefreshCw}
              size={15}
              label={t('sources.refresh')}
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await onChanged()
                  await loadCatalog()
                  if (tab === 'events') await loadEvents()
                })
              }
            />
          )}
        </div>
      </header>

      {/* Calm status banner when local device is offline (expected behavior, not a red failure) */}
      {source.state === 'device_offline' && (
        <div className="sources-offline-banner" role="status">
          <Laptop size={18} />
          <div>
            <strong>{t('sources.deviceOfflineBannerTitle')}</strong>
            <p>{t('sources.deviceOfflineBannerBody')}</p>
          </div>
        </div>
      )}

      {/* Auth expired / re-authentication banner (with inline ClawBot QR re-scan!) */}
      {source.state === 'auth_required' && (
        <div className="sources-auth-banner" role="alert">
          <div className="sources-auth-banner-head">
            <AlertTriangle size={18} />
            <div>
              <strong>{t('sources.state.auth_required')}</strong>
              {source.connectorMessage && <p>{source.connectorMessage}</p>}
            </div>
          </div>
          {source.provider === 'wechat_clawbot' && (
            <ClawbotQrCard
              sourceId={source.id}
              baseUrl={typeof source.connectorConfig?.baseUrl === 'string' ? source.connectorConfig.baseUrl : undefined}
              onConfirmed={() => {
                toast(t('sources.clawbot.confirmed', { account: source.accountLabel || source.name }))
                void onChanged()
              }}
            />
          )}
          {oauthProvider ? (
            <OAuthReconnectBox
              provider={oauthProvider}
              sourceId={source.id}
              hasSecret={source.hasSecret}
              onReconnected={handleOAuthReconnected}
            />
          ) : legacyOAuth ? (
            <p className="sources-calm-note">{t('sources.legacyOAuthNotice')}</p>
          ) : null}
          {supportsSecretUpdate && tab !== 'settings' && (
            <div className="sources-actions">
              <Button variant="secondary" className="sources-pill-cta" onClick={() => setTab('settings')}>
                {t('sources.authUpdateBtn')}
              </Button>
            </div>
          )}
        </div>
      )}

      {source.state === 'error' && (source.connectorMessage || source.errorCode) && (
        <div className="sources-error sources-error-block" role="alert">
          <div>{source.connectorMessage || t('sources.error', { code: source.errorCode || 'E_CONNECTOR_UNAVAILABLE' })}</div>
          {oauthProvider && (
            <OAuthReconnectBox
              provider={oauthProvider}
              sourceId={source.id}
              hasSecret={source.hasSecret}
              compact
              onReconnected={handleOAuthReconnected}
            />
          )}
        </div>
      )}

      {error && (
        <div className="sources-error" role="alert">
          {t('sources.error', { code: error })}
        </div>
      )}

      <nav className="sources-tabs" aria-label={t('sources.views')}>
        {([
          ['monitor', 'sources.tab.monitorAndProcess'],
          ['events', 'sources.tab.recordsShort'],
          ['settings', 'sources.tab.settings'],
        ] as const).map(([v, labelKey]) => (
          <button
            key={v}
            type="button"
            aria-current={tab === v ? 'page' : undefined}
            onClick={() => setTab(v)}
          >
            {t(labelKey)}
          </button>
        ))}
      </nav>

      {tab === 'monitor' ? (
        <div className="sources-monitor-tab">
          {!canAllowAll && (
            <div className="sources-section-intro">
              <h3>{t('sources.monitorTargets')}</h3>
              <p className="muted">
                {t(source.kind === 'wechat' ? 'sources.wechatScope' : 'sources.scopeHint')}
              </p>
            </div>
          )}
          {!canAllowAll && source.monitoring?.mode === 'all' && (
            <div className="sources-warning">{t('sources.legacyScope')}</div>
          )}
          <fieldset className="sources-form" disabled={busy}>
            {canAllowAll && (
              <div className="sources-switch-card">
                <div className="sources-switch-copy">
                  <div className="sources-switch-title-row">
                    <strong>
                      {t(
                        isMail
                          ? 'sources.simple.allowAllMail'
                          : isBridge
                            ? 'sources.custom.allowAll'
                            : 'sources.simple.allowAllDynamic',
                      )}
                    </strong>
                  </div>
                  <p>
                    {t(
                      isMail
                        ? 'sources.simple.allowAllMailSub'
                        : isBridge
                          ? 'sources.custom.allowAllSub'
                          : 'sources.scopeHint',
                    )}
                  </p>
                </div>
                <Switch
                  checked={monitorMode === 'all'}
                  onChange={handleToggleAllMode}
                  label={t(
                    isMail
                      ? 'sources.simple.allowAllMail'
                      : isBridge
                        ? 'sources.custom.allowAll'
                        : 'sources.simple.allowAllDynamic',
                  )}
                />
              </div>
            )}

            {isMail && monitorMode === 'all' ? (
              <div className="sources-dashed-callout">
                <p>{t('sources.simple.allowAllMailActive')}</p>
                <Button variant="secondary" size="sm" className="sources-pill-cta" onClick={() => handleToggleAllMode(false)}>
                  {t('sources.switchToWhitelist')}
                </Button>
              </div>
            ) : isBridge && monitorMode === 'all' ? (
              <div className="sources-dashed-callout">
                <p>{t('sources.custom.allowAllActive')}</p>
                <Button variant="secondary" size="sm" className="sources-pill-cta" onClick={() => handleToggleAllMode(false)}>
                  {t('sources.switchToWhitelist')}
                </Button>
              </div>
            ) : (
              <>
                <TargetEditor
                  value={targets}
                  kind={source.kind}
                  provider={source.provider}
                  manual
                  onChange={(value) => {
                    setTargets(value)
                    setDirty(true)
                  }}
                />
                {catalog.some((s) => !targets.some((v) => v.id === s.id)) && (
                  <section className="sources-discovered-section">
                    <div className="sources-discovered-head">
                      <h4>{t('sources.discoveredTargets')}</h4>
                      <p>{t('sources.discoveredHint')}</p>
                    </div>
                    <div className="sources-discovered-chips">
                      {catalog
                        .filter((s) => !targets.some((v) => v.id === s.id))
                        .map((s) => (
                          <button
                            type="button"
                            className="sources-discovered-chip"
                            key={s.id}
                            onClick={() => {
                              setTargets((cur) => mergeTargets(cur, [s], true))
                              setDirty(true)
                            }}
                          >
                            <Plus size={13} aria-hidden />
                            <span>{displayLabel(s.label)}</span>
                            <em>{t('sources.subject.' + s.kind)}</em>
                          </button>
                        ))}
                    </div>
                  </section>
                )}
              </>
            )}

            <div className="sources-footer-bar">
              <div className="sources-footer-actions">
                {!(isMail && monitorMode === 'all') && (
                  <Button variant="ghost" className="sources-pill-cta" onClick={() => void run(loadCatalog)}>
                    {t('sources.refreshCatalog')}
                  </Button>
                )}
                <Button
                  variant="primary"
                  className="sources-pill-cta"
                  disabled={!dirty || !canSaveMonitoringScope({ mode: monitorMode, canAllowAll, targets })}
                  onClick={() => void saveTargets()}
                >
                  {dirty ? t('sources.saveTargets') : t('sources.savedState')}
                </Button>
              </div>
            </div>
          </fieldset>
          <div style={{ borderTop: '1px solid var(--line)', paddingTop: 18, marginTop: 18 }}>
            <SourceAnalysis key={source.id} sourceId={source.id} go={go} />
          </div>
        </div>
      ) : tab === 'events' ? (
        <div className="sources-events-tab">
          <div className="sources-events-toolbar">
            <label className="sources-search-wrap">
              <Search size={14} aria-hidden />
              <input
                type="search"
                className="sources-search-input"
                value={eventQuery}
                onChange={(e) => setEventQuery(e.target.value)}
                placeholder={t('sources.eventsSearchPlaceholder')}
                aria-label={t('sources.eventsSearchPlaceholder')}
              />
            </label>
            <div className="sources-events-toolbar-right">
              <span className="sources-pill tabular">
                {source.eventCount} {t('sources.records')}
              </span>
              <Button
                variant={importOpen ? 'primary' : 'secondary'}
                size="sm"
                className="sources-pill-cta"
                icon={FileUp}
                onClick={() => setImportOpen((v) => !v)}
              >
                {t(importOpen ? 'sources.importToggleClose' : 'sources.importToggleOpen')}
              </Button>
            </div>
          </div>

          <div className="sources-summary">
            <span>{t('sources.last', { time: when(source.lastReceivedAt) })}</span>
            <span>{t('sources.heartbeat', { time: when(source.lastHeartbeatAt) })}</span>
          </div>

          {importOpen && (
            <div className="sources-import">
              <h3>{t('sources.import')}</h3>
              <p className="sources-calm-note">{t('sources.importScopeHint')}</p>
              <div className="sources-file-select">
                <SelectField
                  ariaLabel={t('sources.format')}
                  sheetTitle={t('sources.format')}
                  value={format}
                  options={[
                    { value: 'chatlab', label: 'ChatLab JSON' },
                    { value: 'normalized', label: t('sources.normalized') },
                    { value: 'text', label: t('sources.text') },
                  ]}
                  onChange={setFormat}
                />
                <input
                  type="file"
                  hidden
                  ref={input}
                  accept=".json,.txt,.md,.markdown"
                  onChange={async (e) => {
                    const f = e.target.files?.[0]
                    e.target.value = ''
                    if (!f) return
                    if (f.size > 1500000) {
                      setError('E_EXPORT_SIZE_LIMIT')
                      return
                    }
                    try {
                      const value = await f.text()
                      if (valid()) {
                        setText(value)
                        setPickedFileName(f.name)
                        if (f.name.toLowerCase().endsWith('.md') || f.name.toLowerCase().endsWith('.markdown') || f.name.toLowerCase().endsWith('.txt')) {
                          setFormat('text')
                        }
                      }
                    } catch {
                      setError('E_EXPORT_READ')
                    }
                  }}
                />
                <Button variant="secondary" className="sources-pill-cta" icon={FileUp} onClick={() => input.current?.click()}>
                  {t('sources.pickFile')}
                </Button>
              </div>
              {format === 'text' && (
                <SelectField
                  ariaLabel={t('sources.recordTarget')}
                  sheetTitle={t('sources.recordTarget')}
                  value={manualSubject}
                  options={[
                    { value: '', label: t('sources.chooseTarget') },
                    ...targets
                      .filter((v) => v.enabled)
                      .map((v) => ({ value: v.id, label: displayLabel(v.label) })),
                  ]}
                  onChange={setManualSubject}
                />
              )}
              <AutoGrowTextarea
                className="input sources-paste"
                minRows={3}
                aria-label={t('sources.paste')}
                placeholder={t('sources.paste')}
                value={text}
                onChange={(e) => setText(e.target.value)}
              />
              <div className="sources-actions" style={{ marginTop: 10 }}>
                <Button
                  variant="primary"
                  className="sources-pill-cta"
                  disabled={
                    busy ||
                    source.paused ||
                    !text.trim() ||
                    (format === 'text' && (source.monitoring?.mode ?? 'selected') !== 'all' && !manualSubject)
                  }
                  onClick={() => void importRecords()}
                >
                  {t('sources.importNow')}
                </Button>
              </div>
            </div>
          )}

          {!events.length ? (
            <p className="muted sources-empty-inline">{t('sources.noEvents')}</p>
          ) : !filteredEvents.length ? (
            <p className="muted sources-empty-inline">{t('sources.eventsEmptySearch')}</p>
          ) : (
            <ol className="sources-events">
              {filteredEvents.map((e) => (
                <li key={e.id}>
                  <div className="sources-event-head">
                    <div className="sources-event-title-group">
                      <strong>{e.title || e.actor || e.conversation}</strong>
                      {e.conversation && <span className="sources-pill">{e.conversation}</span>}
                    </div>
                    <time>
                      {new Date(e.occurredAt).toLocaleString(
                        lang === 'zh' ? 'zh-CN' : 'en-US',
                      )}
                    </time>
                  </div>
                  {e.actor && e.actor !== (e.title || e.conversation) && (
                    <small className="sources-event-actor">{e.actor}</small>
                  )}
                  <p>{e.text}</p>
                  {e.monitorNote && <blockquote>{e.monitorNote}</blockquote>}
                  <small>{t('sources.receivedAt', { time: when(e.receivedAt) })}</small>
                </li>
              ))}
            </ol>
          )}
          {cursor && (
            <div className="sources-actions">
              <Button variant="secondary" className="sources-pill-cta" disabled={busy} onClick={() => void run(() => loadEvents(cursor))}>
                {t('sources.older')}
              </Button>
            </div>
          )}
        </div>
      ) : (
        <div className="sources-settings">
          {(source.provider === 'imap' || source.provider === 'feishu_app') && source.connectorConfig && (
            <div className="sources-panel-card">
              <div className="sources-panel-card-head">
                <div className="sources-panel-card-title">
                  <h3>{t('sources.connectionCurrent')}</h3>
                  <span className={cx('sources-pill', 'is-' + placement)}>
                    {t('sources.placement.' + placement)}
                  </span>
                </div>
              </div>
              {source.provider === 'imap' && (
                <div className="sources-conn-grid">
                  {typeof source.connectorConfig.username === 'string' && source.connectorConfig.username && (
                    <div className="sources-conn-cell">
                      <span>{t('sources.imap.username')}</span>
                      <strong>{source.connectorConfig.username}</strong>
                    </div>
                  )}
                  {typeof source.connectorConfig.host === 'string' && source.connectorConfig.host && (
                    <div className="sources-conn-cell">
                      <span>IMAP</span>
                      <code>{source.connectorConfig.host}:{String(source.connectorConfig.port ?? 993)}</code>
                    </div>
                  )}
                </div>
              )}
              {source.provider === 'feishu_app' && (
                <div className="sources-conn-grid">
                  <div className="sources-conn-cell">
                    <span>{t('sources.feishu.region')}</span>
                    <strong>
                      {source.connectorConfig.region === 'lark' ? t('sources.feishu.regionGlobal') : t('sources.feishu.regionCn')}
                    </strong>
                  </div>
                  {typeof source.connectorConfig.appId === 'string' && source.connectorConfig.appId && (
                    <div className="sources-conn-cell">
                      <span>App ID</span>
                      <code>{source.connectorConfig.appId}</code>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {source.provider === 'wechat_clawbot' && (
            <div className="sources-provider-panel">
              <ClawbotQrCard
                sourceId={source.id}
                baseUrl={typeof source.connectorConfig?.baseUrl === 'string' ? source.connectorConfig.baseUrl : undefined}
                onConfirmed={() => {
                  toast(t('sources.clawbot.confirmed', { account: source.accountLabel || source.name }))
                  void onChanged()
                }}
              />
            </div>
          )}

          {oauthProvider ? (
            <div className="sources-panel-card">
              <div className="sources-panel-card-head">
                <div className="sources-panel-card-title">
                  <h3>{t('sources.connectionCurrent')}</h3>
                  <span className={cx('sources-pill', 'is-' + placement)}>
                    {t('sources.placement.' + placement)}
                  </span>
                </div>
              </div>
              <div className="sources-conn-grid">
                <div className="sources-conn-cell">
                  <span>{t('sources.oauth.methodLabel')}</span>
                  <strong>
                    {source.provider === 'feishu_oauth'
                      ? (source.connectorConfig?.region === 'lark' ? 'Lark User OAuth' : 'Feishu User OAuth')
                      : source.provider}
                  </strong>
                </div>
                {source.provider === 'feishu_oauth' && (
                  <div className="sources-conn-cell">
                    <span>{t('sources.feishu.region')}</span>
                    <strong>
                      {source.connectorConfig?.region === 'lark'
                        ? t('sources.feishu.regionGlobal')
                        : t('sources.feishu.regionCn')}
                    </strong>
                  </div>
                )}
                {source.accountLabel && (
                  <div className="sources-conn-cell">
                    <span>{t('sources.oauth.accountLabel')}</span>
                    <strong>{source.accountLabel}</strong>
                  </div>
                )}
              </div>
              <div className="sources-oauth-settings-actions">
                <OAuthReconnectBox
                  provider={oauthProvider}
                  sourceId={source.id}
                  hasSecret={source.hasSecret}
                  onReconnected={handleOAuthReconnected}
                />
                <Button
                  variant="secondary"
                  className="sources-pill-cta"
                  disabled={testingConn || busy}
                  onClick={() => void testSavedConnection()}
                >
                  {testingConn ? t('sources.simple.testingBtn') : t('sources.simple.testBtn')}
                </Button>
              </div>
              {connTestResult && (
                <div
                  className={cx('sources-test-banner', connTestResult.ok ? 'is-ok' : 'is-err')}
                  role="status"
                >
                  {connTestResult.ok && <CheckCircle2 size={16} />}
                  <span>{connTestResult.message}</span>
                </div>
              )}
            </div>
          ) : legacyOAuth ? (
            <div className="sources-panel-card">
              <p className="sources-warn-note" style={{ margin: 0 }}>{t('sources.legacyOAuthNotice')}</p>
            </div>
          ) : null}

          {placement === 'local_device' && (
            <div className="sources-panel-card">
              <div className="sources-field" style={{ margin: 0 }}>
                <span>{t('sources.device.label')}</span>
                <SelectField
                  value={selectedDeviceId}
                  ariaLabel={t('sources.device.label')}
                  sheetTitle={t('sources.device.label')}
                  options={[
                    { value: '', label: '—' },
                    ...devices.map((d) => ({
                      value: d.id,
                      label: d.name,
                      meta: t(d.online ? 'sources.device.online' : 'sources.device.offline'),
                    })),
                  ]}
                  onChange={(nextDev) => {
                    setSelectedDeviceId(nextDev)
                    void run(async () => {
                      await sourcesApi.patch(source.id, { deviceId: nextDev || null })
                      await onChanged()
                    })
                  }}
                />
              </div>
            </div>
          )}

          {supportsSecretUpdate && (
            <div className="sources-panel-card">
              <label className="sources-field" style={{ margin: 0 }}>
                <span className="sources-field-label-row">
                  <strong>{t(secretUpdateLabelKey(source.provider))}</strong>
                  <small>{t('sources.simple.encryptedShort')}</small>
                </span>
                <div className="sources-inline-input">
                  <SecretInput
                    value={newSecret}
                    onChange={(v) => { setNewSecret(v); setConnTestResult(null) }}
                    hasSaved={source.hasSecret}
                    placeholder={source.hasSecret ? t('sources.secretUpdatePlaceholder') : ''}
                    onTest={() => void testSavedConnection()}
                    testing={testingConn}
                    testResult={connTestResult}
                    testId="source-secret-input"
                  />
                  <Button
                    variant="secondary"
                    className="sources-pill-cta"
                    disabled={busy || !newSecret.trim()}
                    onClick={() => void saveCredentialUpdate()}
                  >
                    {t('sources.saveCredentials')}
                  </Button>
                </div>
              </label>
            </div>
          )}

          <div className="sources-switch-card">
            <div className="sources-switch-copy">
              <strong>{t('sources.cloudAnalysisToggle')}</strong>
              <p>{t('sources.cloudAnalysisHint')}</p>
            </div>
            <Switch
              checked={source.cloudAnalysis}
              onChange={(checked) =>
                void run(async () => {
                  await sourcesApi.patch(source.id, { cloudAnalysis: checked })
                  await onChanged()
                })
              }
              label={t('sources.cloudAnalysisToggle')}
            />
          </div>

          <div className="sources-setting-row-card">
            <div className="sources-setting-copy">
              <strong>{t('sources.retention')}</strong>
            </div>
            <div className="sources-pill-group" role="group" aria-label={t('sources.retention')}>
              {RETENTION_OPTIONS.map((n) => (
                <button
                  key={n}
                  type="button"
                  disabled={busy}
                  aria-pressed={source.retentionDays === n}
                  className={cx('sources-choice-pill', source.retentionDays === n && 'is-active')}
                  onClick={() =>
                    void run(async () => {
                      await sourcesApi.patch(source.id, { retentionDays: n })
                      await onChanged()
                    })
                  }
                >
                  {t('sources.days', { n })}
                </button>
              ))}
            </div>
          </div>

          <div className="sources-setting-row-card">
            <div className="sources-setting-copy">
              <strong>{t('sources.silence')}</strong>
            </div>
            <div className="sources-pill-group" role="group" aria-label={t('sources.silence')}>
              {SILENCE_OPTIONS.map((n) => (
                <button
                  key={n}
                  type="button"
                  disabled={busy}
                  aria-pressed={source.staleAfterMinutes === n}
                  className={cx('sources-choice-pill', source.staleAfterMinutes === n && 'is-active')}
                  onClick={() =>
                    void run(async () => {
                      await sourcesApi.patch(source.id, { staleAfterMinutes: n })
                      await onChanged()
                    })
                  }
                >
                  {formatSilenceOption(n)}
                </button>
              ))}
            </div>
          </div>

          <div className="sources-dev-card">
            <button
              type="button"
              className="sources-dev-card-trigger"
              aria-expanded={devApiOpen}
              onClick={() => setDevApiOpen((v) => !v)}
            >
              <div>
                <strong>{t('sources.devOptionsFold')}</strong>
              </div>
              <span className="sources-dev-card-badge">
                {t(devApiOpen ? 'sources.protocolCollapse' : 'sources.protocolExpand')}
              </span>
            </button>

            {devApiOpen && (
              <div className="sources-dev-card-body">
                <div className="sources-protocol-head">
                  <p>{t('sources.custom.quickPushSub')}</p>
                  <div className="sources-custom-callout-actions">
                    <a
                      className="sources-guide-link"
                      href={customSourcesDocUrl(lang)}
                      target="_blank"
                      rel="noreferrer"
                    >
                      <BookOpen size={13} aria-hidden />
                      <span>{t('sources.custom.docsBtn')}</span>
                      <ExternalLink size={12} aria-hidden />
                    </a>
                    <Button
                      variant="ghost"
                      size="sm"
                      icon={AiMark}
                      onClick={() => onAskChief(t('sources.custom.askChiefSource', { name: parts.title }))}
                    >
                      {t('sources.custom.askChiefBridgeBtn')}
                    </Button>
                  </div>
                </div>

                <div className="sources-snippet-block">
                  <div className="sources-snippet-bar">
                    <strong>{t('sources.custom.quickPushTitle')}</strong>
                    <Button
                      variant="ghost"
                      size="sm"
                      icon={Copy}
                      onClick={() => {
                        const snippet = buildQuickPushCurl({
                          hubUrl: hub?.url || location.origin,
                          token: '<SOURCE_TOKEN>',
                          lang,
                          sampleSubjectId:
                            source.monitoring?.mode === 'selected'
                              ? source.monitoring.targets.find((x) => x.enabled)?.id
                              : undefined,
                        })
                        void copyText(snippet).then((ok) =>
                          toast(t(ok ? 'sources.copied' : 'sources.copyFailed')),
                        )
                      }}
                    >
                      {t('sources.custom.copySnippet')}
                    </Button>
                  </div>
                  <pre className="sources-token">
                    {buildQuickPushCurl({
                      hubUrl: hub?.url || location.origin,
                      token: '<SOURCE_TOKEN>',
                      lang,
                      sampleSubjectId:
                        source.monitoring?.mode === 'selected'
                          ? source.monitoring.targets.find((x) => x.enabled)?.id
                          : undefined,
                    })}
                  </pre>
                </div>

                <div className="sources-actions" style={{ marginTop: 4 }}>
                  <Button
                    variant="secondary"
                    className="sources-pill-cta"
                    icon={Send}
                    disabled={busy || testingPush || source.paused}
                    onClick={() => void sendTestPush()}
                  >
                    {testingPush ? t('sources.custom.testPushing') : t('sources.custom.testPushBtn')}
                  </Button>
                  <Button variant="primary" className="sources-pill-cta" onClick={() => setRotate(true)} disabled={busy}>
                    {t('sources.configureBridge')}
                  </Button>
                </div>

                {testPushResult && (
                  <div
                    className={cx('sources-test-banner', testPushResult.ok ? 'is-ok' : 'is-err')}
                    role="status"
                  >
                    {testPushResult.ok && <CheckCircle2 size={16} />}
                    <span>{testPushResult.text}</span>
                  </div>
                )}

                <p className="sources-calm-note">{t('sources.tokenScope')}</p>

                <details className="sources-collapse" open={isBridge}>
                  <summary>{t('sources.custom.endpointsTitle')}</summary>
                  <dl className="sources-endpoint-list">
                    <div>
                      <dt><code>POST /api/v1/ingest/push</code></dt>
                      <dd>{t('sources.custom.ep.push')}</dd>
                    </div>
                    <div>
                      <dt><code>POST /api/v1/ingest/events</code></dt>
                      <dd>{t('sources.custom.ep.events')}</dd>
                    </div>
                    <div>
                      <dt><code>POST /api/v1/ingest/catalog</code></dt>
                      <dd>{t('sources.custom.ep.catalog')}</dd>
                    </div>
                    <div>
                      <dt><code>GET /api/v1/ingest/config</code></dt>
                      <dd>{t('sources.custom.ep.config')}</dd>
                    </div>
                    <div>
                      <dt><code>POST /api/v1/ingest/import</code></dt>
                      <dd>{t('sources.custom.ep.import')}</dd>
                    </div>
                    <div>
                      <dt><code>POST /api/v1/ingest/heartbeat</code></dt>
                      <dd>{t('sources.custom.ep.heartbeat')}</dd>
                    </div>
                  </dl>
                </details>
                <p className="sources-calm-note">{t('sources.fileBridge')}</p>
              </div>
            )}
          </div>

          <div className="sources-danger-bar">
            <div className="sources-setting-copy">
              <strong>{t('sources.dangerSectionTitle')}</strong>
            </div>
            <div className="sources-actions" style={{ marginTop: 0 }}>
              <Button
                variant="secondary"
                className="sources-pill-cta"
                disabled={busy || (source.paused && !canResumeSourceScope(source.monitoring))}
                onClick={() =>
                  void run(async () => {
                    await sourcesApi.patch(source.id, { paused: !source.paused })
                    await onChanged()
                  })
                }
              >
                {t(source.paused ? 'sources.resume' : 'sources.pause')}
              </Button>
              <Button disabled={busy} variant="danger" className="sources-pill-cta" onClick={() => setRemove(true)}>
                {t('sources.remove')}
              </Button>
            </div>
          </div>
        </div>
      )}

      <ConfirmDialog
        open={remove}
        title={t('sources.remove')}
        body={t('sources.removeHint')}
        confirmLabel={t('sources.remove')}
        danger
        onClose={() => setRemove(false)}
        onConfirm={() =>
          void run(async () => {
            await sourcesApi.remove(source.id)
            if (valid()) await onDeleted()
          })
        }
      />
      <ConfirmDialog
        open={rotate}
        title={t('sources.configureBridge')}
        body={t('sources.rotateHint')}
        confirmLabel={t('sources.rotate')}
        onClose={() => setRotate(false)}
        onConfirm={() =>
          void run(async () => {
            const out = await sourcesApi.rotate(source.id)
            if (valid()) onCredential(out.token)
          })
        }
      />
    </div>
  )
}

function CredentialDialog({
  value,
  onClose,
}: {
  value: { source: InfoSource; token: string } | null
  onClose(): void
}) {
  const t = useT()
  const lang = useLang()
  const hub = useHub()
  const { toast } = useStore()
  const [snippetTab, setSnippetTab] = useState<'curl' | 'config' | 'python' | 'node'>('curl')

  if (!value || !hub) return null
  const baseUrl = (hub.url || location.origin).replace(/\/+$/, '')
  const sampleSubjectId =
    value.source.monitoring?.mode === 'selected'
      ? value.source.monitoring.targets.find((x) => x.enabled)?.id
      : undefined
  const config = buildSourceConfigJson({
    hubUrl: baseUrl,
    sourceId: value.source.id,
    token: value.token,
    kind: value.source.kind,
  })
  const snippets: Record<'curl' | 'config' | 'python' | 'node', string> = {
    curl: buildQuickPushCurl({ hubUrl: baseUrl, token: value.token, lang, sampleSubjectId }),
    config,
    python: buildQuickPushPython({ hubUrl: baseUrl, token: value.token, lang, sampleSubjectId }),
    node: buildQuickPushNode({ hubUrl: baseUrl, token: value.token, lang, sampleSubjectId }),
  }
  const activeSnippet = snippets[snippetTab]

  const copyActive = () =>
    void copyText(activeSnippet).then((ok) => toast(t(ok ? 'sources.copied' : 'sources.copyFailed')))
  const download = () => {
    const url = URL.createObjectURL(
      new Blob([config], { type: 'application/json' }),
    )
    const a = document.createElement('a')
    a.href = url
    a.download = 'anywhereai-source.json'
    a.click()
    setTimeout(() => URL.revokeObjectURL(url), 1000)
  }
  return (
    <Overlay open onClose={onClose} title={t('sources.connectorReady')} wide>
      <div className="sources-credential">
        <p>{t('sources.connectorReadyHint')}</p>
        <dl>
          <dt>{t('sources.custom.primaryEndpoint')}</dt>
          <dd><code>POST {baseUrl}/api/v1/ingest/push</code></dd>
          <dt>{t('sources.protocolTitle')}</dt>
          <dd className="sources-credential-proto">
            <span>anywhere.sources/1</span>
            <a
              className="sources-guide-link"
              href={customSourcesDocUrl(lang)}
              target="_blank"
              rel="noreferrer"
            >
              {t('sources.custom.docsBtn')} <ExternalLink size={12} aria-hidden />
            </a>
          </dd>
        </dl>
        <p className="sources-warn-note">{t('sources.tokenOnce')}</p>
        <div className="sources-preset-strip" role="tablist" aria-label={t('sources.protocolTitle')}>
          {(['curl', 'config', 'python', 'node'] as const).map((k) => (
            <button
              key={k}
              type="button"
              role="tab"
              aria-selected={snippetTab === k}
              className={cx('sources-preset-btn', snippetTab === k && 'active')}
              onClick={() => setSnippetTab(k)}
            >
              {t('sources.custom.tab.' + k)}
            </button>
          ))}
        </div>
        <pre className="sources-token">{activeSnippet}</pre>
        {snippetTab === 'config' ? (
          <div className="sources-weflow-cli-hint">
            <p className="sources-calm-note">{t('sources.custom.folderHint')}</p>
            <code className="sources-cmd">{buildFolderBridgeCommand('./anywhereai-source.json', value.source.kind)}</code>
          </div>
        ) : null}
        <div className="sources-actions">
          <Button className="sources-pill-cta" icon={Copy} onClick={copyActive}>
            {snippetTab === 'config' ? t('sources.copyConfig') : t('sources.custom.copySnippet')}
          </Button>
          <Button className="sources-pill-cta" icon={Download} onClick={download}>
            {t('sources.downloadConfig')}
          </Button>
          <Button variant="primary" className="sources-pill-cta" onClick={onClose}>
            {t('common.done')}
          </Button>
        </div>
        <p className="sources-calm-note">{t('sources.configSecret')}</p>
        <p className="sources-calm-note">{t('sources.tokenScope')}</p>
      </div>
    </Overlay>
  )
}
