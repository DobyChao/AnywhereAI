/**
 * Bot Executor Configuration & Capability Parity Modal (Batch 3).
 *
 * Enforces all user-approved rules:
 *  - Server-mode default (`server`, always-on even when laptop is closed/offline) vs Local parallel option.
 *  - Opens ONLY `claude` and `codex` (plus built-in `dsh`) in Batch 3; other ACP dialects explicitly shown as locked.
 *  - Hard capability parity gate: unqualified candidates display exact missing items and disable the Submit button.
 *  - Isolated per-Bot credentials configuration (never inherits personal ~/.claude or ~/.codex).
 *  - Injection receipts & drift audit inspection + circuit breaker one-click fallback.
 */
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { AlertTriangle, CheckCircle2, ChevronDown, ChevronRight, Copy, ExternalLink, FileText, Globe, History, KeyRound, Play, RefreshCw, RotateCw, ShieldCheck, ShieldOff, XCircle } from 'lucide-react'
import { Button, Overlay, Pill, SecretInput, SelectField, Switch, cx, isImeEvent } from '../../ui'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { isApiError } from '../../lib/api/client'
import { errText } from '../live/errors'
import { useLiveAgents, useLiveDevices } from '../live/useLive'
import {
  cancelExternalBotJob,
  canSubmitExecutorCandidate,
  capabilityItemNote,
  clearBotExecutorAuth,
  collectCandidateBlockingReasons,
  configureExternalBotConnector,
  executorEngineDisplayName,
  externalWakeStateTone,
  getBotRegistryDetail,
  getExternalBotConnector,
  isExternalBotRoleAllowedInUi,
  listBotExecutors,
  listBotInjectionReceipts,
  normalizeCapabilityItemStatus,
  resetBotToFollowChief,
  retryExternalBotJob,
  revokeExternalBotToken,
  rotateExternalBotToken,
  setBotExecutorAuth,
  switchBotExecutor,
  triggerExternalBotWake,
  type BotExecutionStance,
  type BotExecutorCandidateView,
  type BotExecutorsResponse,
  type BotInjectionReceiptView,
  type BotPermissionMode,
  type BotRegistryRecordView,
  type BotSwitchAuditEntryView,
  type BotSwitchHandoffSummaryView,
  type CapabilityItemStatus,
  type ExternalBotConnectorView,
  type ExternalBotJobView,
  type ExternalBotProvider,
} from '../../lib/api/botExecutors'
import { BotCircuitBreakerBanner } from './BotCircuitBreakerBanner'
import {
  buildEqualExecutorGroups,
  pickDefaultExecutorSelection,
  resolveExecutorSelection,
  shouldShowChiefNonServerAdvisory,
  visibleAgentsForEnginePicker,
  type ExecutorAgentOption,
  type ExecutorDeviceGroup,
  type ExecutorSelection,
} from './botExecutorPickerModel'
import './bot-executors.css'

const CAPABILITY_LABEL_KEYS: Record<string, string> = {
  session_inspect: 'settings.botExec.cap.sessionInspect',
  memory_read_write: 'settings.botExec.cap.memoryRw',
  task_dispatch: 'settings.botExec.cap.taskDispatch',
  inbox_cards: 'settings.botExec.cap.reviewCards',
  review_cards: 'settings.botExec.cap.reviewCards',
  wake_delivery: 'settings.botExec.cap.wakeDelivery',
  pre_turn_injection: 'settings.botExec.cap.injectionReceipt',
  injection_receipt: 'settings.botExec.cap.injectionReceipt',
  tool_surface_enforcement: 'settings.botExec.cap.toolSurface',
  no_reply_suppression: 'settings.botExec.cap.noReply',
  server_always_on: 'settings.botExec.cap.alwaysOn',
}

function itemStatusTone(status: CapabilityItemStatus): 'ok' | 'warn' | 'danger' {
  if (status === 'supported' || status === 'prompt_compensated') return 'ok'
  if (status === 'degraded') return 'warn'
  return 'danger'
}

export function BotExecutorPanel({
  botId,
  botName,
  isChief,
  active = true,
  onClose,
  onOpenDevices,
  onUpdated,
  onSelectionChange,
  showCloseButton = true,
  modelSection,
  extraDirty = false,
  extraSaving = false,
  onSaveExtra,
  switchExtraParams,
}: {
  botId: string | null
  botName: string
  isChief?: boolean
  active?: boolean
  onClose?: () => void
  onOpenDevices?: () => void
  onUpdated?: (bot: BotRegistryRecordView) => void
  /** Notifies parent (e.g. BotSettingsModal) when the draft executor selection changes so model catalog stays in sync. */
  onSelectionChange?: (selected: ExecutorAgentOption | null) => void
  showCloseButton?: boolean
  /** Optional inline Model & Thinking Effort controls rendered directly below the executor selectors. */
  modelSection?: ReactNode
  /** Whether the embedded modelSection has unsaved changes. */
  extraDirty?: boolean
  extraSaving?: boolean
  /** Save handler for embedded modelSection when clicking the unified primary button (returns false on error to keep dialog open). */
  onSaveExtra?: (opts?: { silentToast?: boolean; switchedBot?: BotRegistryRecordView }) => Promise<boolean | void> | boolean | void
  /** Optional permission payload forwarded atomically in `switch-mode` when switching executors. */
  switchExtraParams?: { permissionMode?: BotPermissionMode; permissionModeId?: string | null; executionStance?: BotExecutionStance }
}) {
  const t = useT()
  const { toast } = useStore()
  const liveDevices = useLiveDevices()
  const liveAgents = useLiveAgents()
  const [data, setData] = useState<BotExecutorsResponse | null>(null)
  const [receipts, setReceipts] = useState<BotInjectionReceiptView[]>([])
  const [switches, setSwitches] = useState<BotSwitchAuditEntryView[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [selection, setSelection] = useState<ExecutorSelection>({ deviceId: '', agentKey: null })
  const [followChiefDraft, setFollowChiefDraft] = useState(false)
  const [followChiefBusy, setFollowChiefBusy] = useState(false)
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [switching, setSwitching] = useState(false)
  const [gracefulHandoff, setGracefulHandoff] = useState(true)
  const [notifyNewExecutor, setNotifyNewExecutor] = useState(true)
  const [lastHandoff, setLastHandoff] = useState<BotSwitchHandoffSummaryView | null>(null)

  // Isolated per-Bot provider credential form
  const [authEngine, setAuthEngine] = useState<'claude' | 'codex' | 'antigravity'>('claude')
  const [authApiKey, setAuthApiKey] = useState('')
  const [authBaseUrl, setAuthBaseUrl] = useState('')
  const [authModel, setAuthModel] = useState('')
  const [authBusy, setAuthBusy] = useState(false)

  // External Bot (Routine Webhook + Remote MCP) configuration & live wakeup state
  const [extConnector, setExtConnector] = useState<ExternalBotConnectorView | null>(null)
  const [extJobs, setExtJobs] = useState<ExternalBotJobView[]>([])
  const [extProvider, setExtProvider] = useState<ExternalBotProvider>('grok_bot')
  const [extTriggerUrl, setExtTriggerUrl] = useState('')
  const [extAuthScheme, setExtAuthScheme] = useState<'none' | 'bearer' | 'header'>('bearer')
  const [extAuthHeader, setExtAuthHeader] = useState('X-Webhook-Secret')
  const [extAuthSecret, setExtAuthSecret] = useState('')
  const [extCallbackUrl, setExtCallbackUrl] = useState('')
  const [extIssuedToken, setExtIssuedToken] = useState<string | null>(null)
  const [extBusy, setExtBusy] = useState(false)

  const load = useCallback(async () => {
    if (!botId) return
    setLoading(true)
    setError('')
    try {
      const [execRes, recRes, extRes, detailRes] = await Promise.all([
        listBotExecutors(botId),
        listBotInjectionReceipts(botId, 8).catch(() => ({ receipts: [] as BotInjectionReceiptView[] })),
        getExternalBotConnector(botId).catch(() => null),
        getBotRegistryDetail(botId).catch(() => null),
      ])
      setData(execRes)
      setFollowChiefDraft(Boolean(execRes.bot.followChiefConfig))
      setReceipts(recRes.receipts ?? [])
      setSwitches(detailRes?.switches ?? [])
      if (extRes) {
        setExtConnector(extRes.connector)
        setExtJobs(extRes.jobs ?? [])
        if (extRes.connector) {
          setExtProvider(extRes.connector.provider)
          setExtTriggerUrl(extRes.connector.triggerUrl)
          setExtAuthScheme(extRes.connector.triggerAuth.scheme)
          if (extRes.connector.triggerAuth.headerName) setExtAuthHeader(extRes.connector.triggerAuth.headerName)
          setExtCallbackUrl(extRes.connector.mcpCallbackUrl ?? '')
        }
      }
      const current = execRes.candidates.find((c) => c.isCurrent && c.deviceId)
        ?? execRes.candidates.find((c) => c.deviceId && c.selectable)
        ?? execRes.candidates.find((c) => c.deviceId)
      if (current?.deviceId) {
        setSelection((prev) => {
          if (prev.deviceId && prev.agentKey && execRes.candidates.some((c) => c.key === prev.agentKey)) return prev
          return { deviceId: current.deviceId!, agentKey: current.key }
        })
      }
      if (execRes.bot.executorAuth?.engine) {
        setAuthEngine(execRes.bot.executorAuth.engine)
      } else if (execRes.bot.executorEngine === 'codex') {
        setAuthEngine('codex')
      } else if (execRes.bot.executorEngine === 'antigravity') {
        setAuthEngine('antigravity')
      }
      setAuthBaseUrl(execRes.bot.executorAuth?.baseUrl ?? '')
      setAuthModel(execRes.bot.executorAuth?.model ?? '')
    } catch (err) {
      setError(isApiError(err) ? errText(t, err.code, err.details, err.message) : errText(t, 'E_NETWORK'))
    } finally {
      setLoading(false)
    }
  }, [botId, t])

  useEffect(() => {
    if (active && botId) void load()
  }, [active, botId, load])

  const effectiveIsChief = Boolean(isChief || botId === 'chief' || data?.bot.kind === 'chief')
  const isSystemWorker = data?.bot.kind === 'monitor' || data?.bot.kind === 'reporter'
  const followChiefLockedUi = Boolean(isSystemWorker && followChiefDraft)

  const pickerModel = useMemo(
    () => buildEqualExecutorGroups({
      devices: liveDevices.raw,
      agents: liveAgents.data,
      candidates: data?.candidates ?? [],
    }),
    [liveDevices.raw, liveAgents.data, data?.candidates],
  )

  const effectiveSelection = useMemo<ExecutorSelection>(() => {
    if (selection.deviceId && pickerModel.devices.some((d) => d.deviceId === selection.deviceId)) {
      return selection
    }
    return pickDefaultExecutorSelection(pickerModel)
  }, [selection, pickerModel])

  const resolvedPick = useMemo(
    () => resolveExecutorSelection(pickerModel, effectiveSelection),
    [pickerModel, effectiveSelection],
  )

  const selected = useMemo<BotExecutorCandidateView | undefined>(
    () => resolvedPick.agent?.candidate,
    [resolvedPick.agent],
  )

  useEffect(() => {
    if (!data) return
    onSelectionChange?.(resolvedPick.agent ?? null)
  }, [data, resolvedPick.agent, onSelectionChange])

  const blockingReasons = useMemo(
    () => (selected ? collectCandidateBlockingReasons(selected) : []),
    [selected],
  )
  const submitAllowed = canSubmitExecutorCandidate(selected)
  const leavingFollowChief = Boolean(isSystemWorker && data?.bot.followChiefConfig === true && !followChiefDraft)
  const executorChanged = Boolean(selected && (!selected.isCurrent || leavingFollowChief))
  const canSubmitUnified = modelSection
    ? (!followChiefLockedUi && (executorChanged ? submitAllowed : Boolean(extraDirty && onSaveExtra)))
    : (!followChiefLockedUi && submitAllowed)
  const busySubmit = switching || extraSaving || followChiefBusy

  const handleToggleFollowChief = async (nextFollow: boolean) => {
    if (!botId || busySubmit) return
    if (!nextFollow) {
      setFollowChiefDraft(false)
      return
    }
    if (data?.bot.followChiefConfig === true) {
      setFollowChiefDraft(true)
      return
    }
    setFollowChiefBusy(true)
    try {
      const res = await resetBotToFollowChief(botId, 'ui_toggle_follow_chief')
      setFollowChiefDraft(true)
      onUpdated?.(res.bot)
      toast(t('settings.botExec.followChief.done', { name: botName }), { tone: 'ok' })
      await load()
    } catch (err) {
      toast(
        isApiError(err) ? errText(t, err.code, err.details, err.message) : errText(t, 'E_NETWORK'),
        { tone: 'danger' },
      )
    } finally {
      setFollowChiefBusy(false)
    }
  }

  const openVaultDoc = (docPath: string) => {
    if (!docPath) return
    const encoded = docPath.split('/').map((s) => encodeURIComponent(s)).join('/')
    if (typeof window !== 'undefined') window.location.hash = `#/docs/${encoded}`
    onClose?.()
  }

  const handleSwitch = async () => {
    if (!botId || busySubmit) return
    if (executorChanged) {
      if (!selected || !submitAllowed) return
      setSwitching(true)
      try {
        const res = await switchBotExecutor(botId, {
          executionMode: selected.executionMode,
          executorKind: selected.executorKind,
          targetDeviceId: selected.deviceId,
          targetAgentId: selected.agentId,
          reason: `ui_switch_to_${selected.executionMode}_${selected.executorEngine}`,
          gracefulHandoff,
          notifyNewExecutor,
          ...(switchExtraParams?.permissionMode ? { permissionMode: switchExtraParams.permissionMode } : {}),
          ...(switchExtraParams?.permissionModeId !== undefined ? { permissionModeId: switchExtraParams.permissionModeId } : {}),
          ...(switchExtraParams?.executionStance !== undefined ? { executionStance: switchExtraParams.executionStance } : {}),
        })
        setLastHandoff(res.handoff ?? null)
        let savedOk = true
        if (onSaveExtra) {
          const extraRes = await onSaveExtra({ silentToast: true, switchedBot: res.bot })
          savedOk = extraRes !== false
        } else {
          onUpdated?.(res.bot)
        }
        const engineName = executorEngineDisplayName(res.bot.executorEngine, res.bot.executorKind)
        toast(
          res.handoff?.docPath
            ? t('settings.botExec.switchDoneWithDoc', { name: botName, engine: engineName })
            : t('settings.botExec.switchDone', { name: botName, engine: engineName }),
          { tone: 'ok' },
        )
        if (savedOk && onClose) {
          onClose()
          return
        }
        await load()
      } catch (err) {
        toast(
          isApiError(err) ? errText(t, err.code, err.details, err.message) : errText(t, 'E_NETWORK'),
          { tone: 'danger' },
        )
      } finally {
        setSwitching(false)
      }
      return
    }
    if (extraDirty && onSaveExtra) {
      const extraRes = await onSaveExtra()
      if (extraRes !== false && onClose) {
        onClose()
      }
    }
  }

  const handleSaveAuth = async (engineOverride?: 'claude' | 'codex' | 'antigravity') => {
    const targetEngine = engineOverride ?? authEngine
    if (!botId || authBusy || !authApiKey.trim()) return
    setAuthBusy(true)
    try {
      await setBotExecutorAuth(botId, {
        engine: targetEngine,
        apiKey: authApiKey.trim(),
        ...(authBaseUrl.trim() ? { baseUrl: authBaseUrl.trim() } : {}),
        ...(authModel.trim() ? { model: authModel.trim() } : {}),
      })
      setAuthApiKey('')
      toast(t('settings.botExec.auth.saved', { engine: executorEngineDisplayName(targetEngine) }), { tone: 'ok' })
      await load()
    } catch (err) {
      toast(
        isApiError(err) ? errText(t, err.code, err.details, err.message) : errText(t, 'E_NETWORK'),
        { tone: 'danger' },
      )
    } finally {
      setAuthBusy(false)
    }
  }

  const handleClearAuth = async () => {
    if (!botId || authBusy) return
    setAuthBusy(true)
    try {
      await clearBotExecutorAuth(botId)
      setAuthApiKey('')
      setAuthBaseUrl('')
      setAuthModel('')
      toast(t('settings.botExec.auth.cleared'), { tone: 'ok' })
      await load()
    } catch (err) {
      toast(
        isApiError(err) ? errText(t, err.code, err.details, err.message) : errText(t, 'E_NETWORK'),
        { tone: 'danger' },
      )
    } finally {
      setAuthBusy(false)
    }
  }

  const externalRoleAllowed = isExternalBotRoleAllowedInUi(data?.bot.kind)

  const copyText = (text: string, label: string) => {
    if (!text) return
    void navigator.clipboard?.writeText(text).then(() => {
      toast(t('settings.botExec.ext.copied', { label }), { tone: 'ok' })
    }).catch(() => undefined)
  }

  const handleSaveExternal = async (activateExecutor = false) => {
    if (!botId || extBusy || !extTriggerUrl.trim()) return
    setExtBusy(true)
    try {
      const res = await configureExternalBotConnector(botId, {
        provider: extProvider,
        triggerUrl: extTriggerUrl.trim(),
        triggerAuth: extAuthScheme === 'none'
          ? { scheme: 'none' }
          : {
              scheme: extAuthScheme,
              ...(extAuthScheme === 'header' ? { headerName: extAuthHeader.trim() || 'X-Webhook-Secret' } : {}),
              ...(extAuthSecret.trim() ? { secret: extAuthSecret.trim() } : {}),
            },
        ...(extCallbackUrl.trim() ? { mcpCallbackUrl: extCallbackUrl.trim() } : { mcpCallbackUrl: null }),
        activateExecutor,
      })
      setExtAuthSecret('')
      if (res.callbackToken) setExtIssuedToken(res.callbackToken)
      toast(t(activateExecutor ? 'settings.botExec.ext.savedAndActivated' : 'settings.botExec.ext.saved'), { tone: 'ok' })
      if (res.switchResult?.bot) onUpdated?.(res.switchResult.bot)
      await load()
    } catch (err) {
      toast(
        isApiError(err) ? errText(t, err.code, err.details, err.message) : errText(t, 'E_NETWORK'),
        { tone: 'danger' },
      )
    } finally {
      setExtBusy(false)
    }
  }

  const handleRotateExternalToken = async () => {
    if (!botId || extBusy) return
    setExtBusy(true)
    try {
      const res = await rotateExternalBotToken(botId)
      setExtIssuedToken(res.callbackToken)
      toast(t('settings.botExec.ext.tokenRotated'), { tone: 'ok' })
      await load()
    } catch (err) {
      toast(isApiError(err) ? errText(t, err.code, err.details, err.message) : errText(t, 'E_NETWORK'), { tone: 'danger' })
    } finally {
      setExtBusy(false)
    }
  }

  const handleRevokeExternalToken = async () => {
    if (!botId || extBusy) return
    setExtBusy(true)
    try {
      await revokeExternalBotToken(botId)
      setExtIssuedToken(null)
      toast(t('settings.botExec.ext.tokenRevoked'), { tone: 'ok' })
      await load()
    } catch (err) {
      toast(isApiError(err) ? errText(t, err.code, err.details, err.message) : errText(t, 'E_NETWORK'), { tone: 'danger' })
    } finally {
      setExtBusy(false)
    }
  }

  const handleTestExternalWake = async () => {
    if (!botId || extBusy) return
    setExtBusy(true)
    try {
      const res = await triggerExternalBotWake(botId, {
        prompt: 'AnywhereAI 连通性冷唤醒自检：请通过远程 MCP 认领此任务并回报状态。',
      })
      toast(t('settings.botExec.ext.wakeDispatched', { state: res.job.status }), { tone: 'ok' })
      await load()
    } catch (err) {
      toast(isApiError(err) ? errText(t, err.code, err.details, err.message) : errText(t, 'E_NETWORK'), { tone: 'danger' })
    } finally {
      setExtBusy(false)
    }
  }

  const handleRetryExternalJob = async (jobId: string) => {
    if (!botId || extBusy) return
    setExtBusy(true)
    try {
      await retryExternalBotJob(botId, jobId)
      toast(t('settings.botExec.ext.jobRetried'), { tone: 'ok' })
      await load()
    } catch (err) {
      toast(isApiError(err) ? errText(t, err.code, err.details, err.message) : errText(t, 'E_NETWORK'), { tone: 'danger' })
    } finally {
      setExtBusy(false)
    }
  }

  const handleCancelExternalJob = async (jobId: string) => {
    if (!botId || extBusy) return
    setExtBusy(true)
    try {
      await cancelExternalBotJob(botId, jobId)
      toast(t('settings.botExec.ext.jobCancelled'), { tone: 'ok' })
      await load()
    } catch (err) {
      toast(isApiError(err) ? errText(t, err.code, err.details, err.message) : errText(t, 'E_NETWORK'), { tone: 'danger' })
    } finally {
      setExtBusy(false)
    }
  }

  return (
    <div className="bot-exec-modal" data-testid="bot-executor-modal">
        {error && (
          <div className="bot-exec-reject-box" role="alert">
            {error}
          </div>
        )}

        {data?.bot && (
          <BotCircuitBreakerBanner
            bot={data.bot}
            compact
            onFallbackDone={(updated) => {
              onUpdated?.(updated)
              void load()
            }}
          />
        )}

        {loading && !data ? (
          <p className="settings-hint">{t('common.loading')}</p>
        ) : data ? (
          <>
            {isSystemWorker && (
              <div className="bot-exec-follow-chief-card" data-testid="bot-exec-follow-chief-card">
                <div className="bot-exec-follow-chief-head">
                  <div className="stack gap-1 grow" style={{ minWidth: 0 }}>
                    <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                      <strong>{t('settings.botExec.followChief.label')}</strong>
                      {followChiefDraft && (
                        <Pill tone="ok">{t('settings.botExec.followChief.badge')}</Pill>
                      )}
                    </div>
                    <span className="settings-hint">{t('settings.botExec.followChief.hint')}</span>
                  </div>
                  <Switch
                    checked={followChiefDraft}
                    disabled={busySubmit}
                    onChange={(next) => void handleToggleFollowChief(next)}
                    label={t('settings.botExec.followChief.label')}
                  />
                </div>
                {followChiefDraft && (
                  <div className="bot-exec-follow-chief-summary" data-testid="bot-exec-follow-chief-summary">
                    {data.chiefSummary?.executorKind === 'external-mcp' ? (
                      <span className="settings-hint">{t('settings.botExec.followChief.externalFallback')}</span>
                    ) : (
                      <div className="settings-meta-chips">
                        <span className="settings-meta-chip">
                          {data.chiefSummary?.deviceName
                            || (data.bot.executionMode === 'local'
                              ? t('settings.botExec.mode.localShort')
                              : t('settings.botExec.mode.serverShort'))}
                        </span>
                        <span className="settings-meta-chip">
                          {data.bot.executorKind === 'dsh-builtin'
                            ? t('botExecPicker.builtinEngine')
                            : executorEngineDisplayName(data.bot.executorEngine, data.bot.executorKind)}
                        </span>
                        {(data.bot.model || data.chiefSummary?.model) && (
                          <span className="settings-meta-chip">{data.bot.model || data.chiefSummary?.model}</span>
                        )}
                        {(data.bot.effort || data.chiefSummary?.effort) && (
                          <span className="settings-meta-chip">{data.bot.effort || data.chiefSummary?.effort}</span>
                        )}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {data.bot.executorKind === 'external-mcp' && (
              <div className="bot-exec-ext-active-bar" data-testid="bot-exec-ext-active-bar">
                <Globe size={14} aria-hidden />
                <span>{t('settings.botExec.ext.activeNotice')}</span>
              </div>
            )}

            {/* Scheme A: Clean paired native Device + Engine selectors */}
            {!followChiefLockedUi && (() => {
              const activeDevice: ExecutorDeviceGroup | undefined = resolvedPick.device
              const activeAgent: ExecutorAgentOption | undefined = resolvedPick.agent
              const visibleAgents = activeDevice ? visibleAgentsForEnginePicker(activeDevice.agents) : []
              const showChiefWarn = shouldShowChiefNonServerAdvisory(effectiveIsChief, activeDevice)
              const fallbackSel = pickDefaultExecutorSelection(pickerModel)
              const canSwitchBack = Boolean(
                fallbackSel.deviceId
                && fallbackSel.agentKey
                && fallbackSel.deviceId !== activeDevice?.deviceId,
              )
              const engineUnavailableLabel = (ag: ExecutorAgentOption): string => {
                if (ag.unavailableReason === 'offline') return t('botExecPicker.state.offline')
                if (ag.unavailableReason === 'needs_login') return t('botExecPicker.state.needsLogin')
                if (ag.unavailableReason === 'unverified') return t('botExecPicker.state.unverified')
                return t('botExecPicker.state.unavailable')
              }
              const applyNextSelection = (next: ExecutorSelection) => {
                setSelection(next)
                const nextDev = pickerModel.devices.find((d) => d.deviceId === next.deviceId)
                const nextAg = nextDev?.agents.find((a) => a.key === next.agentKey)
                const eng = nextAg?.executorEngine
                if (eng === 'claude' || eng === 'codex' || eng === 'antigravity') {
                  setAuthEngine(eng)
                }
                if (nextAg?.executorKind === 'external-mcp') {
                  setAdvancedOpen(true)
                }
              }
              const handleDeviceChange = (deviceId: string) => {
                const dev = pickerModel.devices.find((d) => d.deviceId === deviceId)
                if (!dev) return
                const list = visibleAgentsForEnginePicker(dev.agents)
                const curOrFirst = list.find((a) => a.isCurrent)
                  ?? list.find((a) => a.selectable)
                  ?? list[0]
                applyNextSelection({
                  deviceId: dev.deviceId,
                  agentKey: curOrFirst?.key ?? null,
                })
              }

              if (pickerModel.devices.length === 0) {
                return (
                  <div className="bot-line-empty" data-testid="bot-settings-executor-picker-empty">
                    <span>{t('botExecPicker.noDevicesEmpty')}</span>
                    {onOpenDevices && (
                      <Button type="button" size="sm" variant="secondary" onClick={onOpenDevices}>
                        {t('botExecPicker.openDevices')}
                      </Button>
                    )}
                  </div>
                )
              }

              return (
                <div className="bot-exec-pair-section" data-testid="bot-settings-executor-picker">
                  <div className="bot-settings-grid-2">
                    <label className="bot-settings-field">
                      <span className="bot-settings-label">{t('botExecPicker.deviceLabel')}</span>
                      <SelectField
                        value={activeDevice?.deviceId ?? ''}
                        disabled={busySubmit}
                        onChange={handleDeviceChange}
                        ariaLabel={t('botExecPicker.devicesAria')}
                        options={pickerModel.devices.map((dev) => {
                          const empty = dev.selectableCount === 0
                          const dotCls = !dev.online ? 'is-off' : empty ? 'is-warn' : 'is-ok'
                          const meta = !dev.online
                            ? t('botExecPicker.state.offline')
                            : empty
                              ? t('botExecPicker.noAgentShort')
                              : effectiveIsChief && dev.isServer
                                ? t('botExecPicker.chiefRecTag')
                                : undefined
                          return {
                            value: dev.deviceId,
                            label: dev.name,
                            icon: <span className={cx('bot-line-dot', dotCls)} aria-hidden />,
                            ...(meta ? { meta } : {}),
                          }
                        })}
                      />
                    </label>

                    <label className="bot-settings-field">
                      <span className="bot-settings-label">{t('botExecPicker.engineLabel')}</span>
                      {!activeDevice || visibleAgents.length === 0 ? (
                        <div className="bot-exec-empty-inline" data-testid="bot-settings-executor-picker-empty">
                          <span className="clamp-1">{t('botExecPicker.noAgentShort')}</span>
                          {canSwitchBack ? (
                            <button
                              type="button"
                              className="bot-exec-inline-link"
                              onClick={() => applyNextSelection(fallbackSel)}
                            >
                              {t('botExecPicker.switchAvailable')}
                            </button>
                          ) : onOpenDevices ? (
                            <button
                              type="button"
                              className="bot-exec-inline-link"
                              onClick={onOpenDevices}
                            >
                              {t('botExecPicker.openDevices')}
                            </button>
                          ) : null}
                        </div>
                      ) : (
                        <SelectField
                          value={activeAgent?.key ?? ''}
                          disabled={busySubmit}
                          onChange={(agentKey) => applyNextSelection({ deviceId: activeDevice.deviceId, agentKey })}
                          ariaLabel={t('botExecPicker.agentsAria')}
                          options={visibleAgents.map((ag) => {
                            const label = ag.executorKind === 'dsh-builtin' ? t('botExecPicker.builtinEngine') : ag.label
                            const meta = ag.isCurrent
                              ? t('settings.botExec.badge.current')
                              : !ag.selectable
                                ? engineUnavailableLabel(ag)
                                : undefined
                            return {
                              value: ag.key,
                              label,
                              ...(meta ? { meta } : {}),
                            }
                          })}
                        />
                      )}
                    </label>
                  </div>

                  {showChiefWarn && (
                    <div className="bot-line-advisory" role="status" data-testid="bot-settings-executor-picker-chief-advisory">
                      <AlertTriangle size={13} aria-hidden />
                      <span>{t('botExecPicker.chiefNonServerWarn', { device: activeDevice?.name ?? '' })}</span>
                    </div>
                  )}

                  {selected && (selected.executorEngine === 'claude' || selected.executorEngine === 'codex' || selected.executorEngine === 'antigravity') && !selected.authReady && selected.online && selected.enabledInPhase && (
                    (() => {
                      const eng = selected.executorEngine
                      const engLabel = executorEngineDisplayName(eng, selected.executorKind)
                      const hasOwnKey = Boolean(data.bot.executorAuth?.configured && data.bot.executorAuth.engine === eng)
                      return (
                        <div
                          className="bot-exec-inline-auth is-warn"
                          data-testid="bot-exec-inline-auth"
                        >
                          <div className="bot-exec-auth-row">
                            <span className="bot-exec-auth-copy">
                              <KeyRound size={12.5} aria-hidden />
                              <span>{t('settings.botExec.auth.inlineNeedsKey', { engine: engLabel })}</span>
                            </span>
                          </div>
                          <div className="stack gap-2">
                            <SecretInput
                              value={authApiKey}
                              disabled={authBusy}
                              hasSaved={hasOwnKey}
                              savedHint={hasOwnKey ? (data.bot.executorAuth?.keyHint ?? null) : null}
                              placeholder={
                                eng === 'claude'
                                  ? 'ANTHROPIC_API_KEY (sk-ant-…)'
                                  : eng === 'codex'
                                    ? 'OPENAI_API_KEY (sk-…)'
                                    : 'GEMINI_API_KEY (AIza…)'
                              }
                              onChange={(val) => {
                                setAuthEngine(eng)
                                setAuthApiKey(val)
                              }}
                              onKeyDown={(e) => {
                                if (isImeEvent(e)) return
                                if (e.key === 'Enter' && authApiKey.trim()) {
                                  e.preventDefault()
                                  setAuthEngine(eng)
                                  void handleSaveAuth(eng)
                                }
                              }}
                            />
                            <div className="row gap-2 wrap">
                              <Button
                                type="button"
                                size="sm"
                                variant="primary"
                                disabled={authBusy || !authApiKey.trim()}
                                onClick={() => {
                                  setAuthEngine(eng)
                                  void handleSaveAuth(eng)
                                }}
                              >
                                {t('settings.botExec.auth.save')}
                              </Button>
                              {hasOwnKey && (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="ghost"
                                  disabled={authBusy}
                                  onClick={() => void handleClearAuth()}
                                >
                                  {t('settings.botExec.auth.clear')}
                                </Button>
                              )}
                            </div>
                          </div>
                        </div>
                      )
                    })()
                  )}
                </div>
              )
            })()}

            {!followChiefLockedUi && selected && blockingReasons.length > 0 && (
              <div className="bot-exec-reject-box" data-testid="bot-exec-blocking-reasons">
                <span>{t('settings.botExec.blockingTitle')}</span>
                <ul>
                  {blockingReasons.map((r) => (
                    <li key={r}>{r}</li>
                  ))}
                </ul>
              </div>
            )}

            {lastHandoff && lastHandoff.mode !== 'skipped' && (
              <div className="bot-exec-handoff-done" data-testid="bot-exec-handoff-result">
                <div className="row between gap-2 wrap">
                  <span className="row gap-2">
                    <FileText size={14} aria-hidden />
                    <strong>{t('settings.botExec.handoff.doneTitle')}</strong>
                    <Pill tone="ok">
                      {lastHandoff.outgoingSummaryCaptured
                        ? t('settings.botExec.switches.modeGraceful')
                        : t('settings.botExec.switches.modeSnapshot')}
                    </Pill>
                    {lastHandoff.wakeEnqueued && (
                      <Pill tone="ok">{t('settings.botExec.handoff.wakeQueued')}</Pill>
                    )}
                  </span>
                  {lastHandoff.docPath && (
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      icon={ExternalLink}
                      onClick={() => openVaultDoc(lastHandoff.docPath!)}
                    >
                      {t('settings.botExec.handoff.openDoc')}
                    </Button>
                  )}
                </div>
                <span className="settings-hint">
                  {lastHandoff.outgoingSummaryCaptured
                    ? t('settings.botExec.handoff.doneGraceful')
                    : t('settings.botExec.handoff.doneSnapshot')}
                  {lastHandoff.docPath ? ` · ${lastHandoff.docPath}` : ''}
                </span>
              </div>
            )}

            {!followChiefLockedUi && modelSection && <div className="bot-exec-divider" aria-hidden />}

            {!followChiefLockedUi && modelSection}

            {switching && (
              <div className="bot-exec-switching-bar" role="status">
                <span>{t('settings.botExec.handoff.inProgress')}</span>
              </div>
            )}

            <button
              type="button"
              className="bot-quiet-adv-btn"
              aria-expanded={advancedOpen}
              data-testid="bot-exec-advanced-toggle"
              onClick={() => setAdvancedOpen((v) => !v)}
            >
              {advancedOpen ? <ChevronDown size={13} aria-hidden /> : <ChevronRight size={13} aria-hidden />}
              <span>{t('botSettings.advancedOptions')}</span>
            </button>

            {advancedOpen && (
              <div className="bot-exec-adv-group" data-testid="bot-exec-advanced-panel">
                <div className="row between gap-2">
                  <span className="settings-hint">{t('botSettings.advancedOptions')}</span>
                  <Button
                    size="sm"
                    variant="ghost"
                    icon={RefreshCw}
                    disabled={loading}
                    onClick={() => void load()}
                  >
                    {t('common.refresh')}
                  </Button>
                </div>

                {/* Handoff options tucked cleanly under Advanced (hidden for stateless system worker bots) */}
                {!isSystemWorker && (
                <details className="bot-exec-fold" data-testid="bot-exec-handoff-options">
                  <summary>
                    <span className="row gap-2">
                      <FileText size={14} aria-hidden />
                      <span>{t('settings.botExec.handoff.title')}</span>
                    </span>
                    <Pill tone={gracefulHandoff || notifyNewExecutor ? 'ok' : undefined}>
                      {gracefulHandoff || notifyNewExecutor
                        ? t('settings.botExec.handoff.badgeOn')
                        : t('settings.botExec.handoff.badgeOff')}
                    </Pill>
                  </summary>
                  <div className="bot-exec-fold-body">
                    <label className="bot-exec-handoff-check">
                      <input
                        type="checkbox"
                        checked={gracefulHandoff}
                        disabled={busySubmit}
                        onChange={(e) => setGracefulHandoff(e.target.checked)}
                      />
                      <span>{t('settings.botExec.handoff.graceful')}</span>
                    </label>
                    <label className="bot-exec-handoff-check">
                      <input
                        type="checkbox"
                        checked={notifyNewExecutor}
                        disabled={busySubmit}
                        onChange={(e) => setNotifyNewExecutor(e.target.checked)}
                      />
                      <span>{t('settings.botExec.handoff.notify')}</span>
                    </label>
                    <span className="settings-hint">{t('settings.botExec.handoff.note')}</span>
                  </div>
                </details>
                )}

                {selected && (
                  <details className="bot-exec-fold" data-testid="bot-exec-parity-panel">
                <summary>
                  <span className="row gap-2">
                    <ShieldCheck size={14} aria-hidden />
                    <span>{t('settings.botExec.paritySummaryTitle')}</span>
                  </span>
                  <Pill tone={selected.capabilityParity.status === 'full' ? 'ok' : selected.capabilityParity.status === 'degraded' ? 'warn' : 'danger'}>
                    {selected.capabilityParity.status === 'full'
                      ? t('settings.botExec.parity.full')
                      : selected.capabilityParity.status === 'degraded'
                        ? t('settings.botExec.parity.degraded')
                        : t('settings.botExec.parity.rejected')}
                  </Pill>
                </summary>
                <div className="bot-exec-fold-body">
                  <div className="bot-exec-parity-grid">
                    {selected.capabilityParity.items.map((item) => {
                      const labelKey = CAPABILITY_LABEL_KEYS[item.capability]
                      const status = normalizeCapabilityItemStatus(item)
                      const note = capabilityItemNote(item)
                      const tone = itemStatusTone(status)
                      return (
                        <div key={item.capability} className="bot-exec-parity-row">
                          <div>
                            <div className="row gap-2">
                              {tone === 'ok'
                                ? <CheckCircle2 size={13} aria-hidden />
                                : <XCircle size={13} aria-hidden />}
                              <span>{labelKey ? t(labelKey) : item.capability}</span>
                            </div>
                            {note && <div className="bot-exec-parity-note">{note}</div>}
                          </div>
                          <Pill tone={tone}>
                            {t(`settings.botExec.itemStatus.${status}`)}
                          </Pill>
                        </div>
                      )
                    })}
                  </div>
                </div>
              </details>
            )}

            <details
              className="bot-exec-fold"
              open={selected?.executorKind === 'external-mcp' || Boolean(extConnector)}
              data-testid="bot-exec-external-panel"
            >
              <summary>
                <span className="row gap-2">
                  <Globe size={14} aria-hidden />
                  <span>{t('settings.botExec.ext.title')}</span>
                </span>
                {!externalRoleAllowed ? (
                  <Pill tone="danger">{t('settings.botExec.badge.locked')}</Pill>
                ) : extConnector ? (
                  <Pill tone={externalWakeStateTone(extConnector.lastWakeState)}>
                    {t(`settings.botExec.ext.state.${extConnector.lastWakeState}`)}
                  </Pill>
                ) : null}
              </summary>
              <div className="bot-exec-fold-body">
                {!externalRoleAllowed ? (
                  <div className="bot-exec-reject-box" data-testid="bot-exec-ext-role-locked">
                    <span>{t('settings.botExec.ext.roleLocked')}</span>
                  </div>
                ) : (
                  <>
                    <p className="settings-hint">{t('settings.botExec.ext.hint')}</p>
                    <div className="row gap-2 wrap">
                      {(['grok_bot', 'routine_webhook', 'generic_mcp'] as const).map((prov) => (
                        <Button
                          key={prov}
                          size="sm"
                          variant={extProvider === prov ? 'primary' : 'secondary'}
                          disabled={extBusy}
                          onClick={() => setExtProvider(prov)}
                        >
                          {t(`settings.botExec.ext.provider.${prov}`)}
                        </Button>
                      ))}
                    </div>
                    <input
                      type="url"
                      className="input"
                      value={extTriggerUrl}
                      disabled={extBusy}
                      placeholder={t('settings.botExec.ext.triggerUrlPh')}
                      onChange={(e) => setExtTriggerUrl(e.target.value)}
                    />
                    <div className="row gap-2 wrap">
                      {(['bearer', 'header', 'none'] as const).map((sc) => (
                        <Button
                          key={sc}
                          size="sm"
                          variant={extAuthScheme === sc ? 'primary' : 'secondary'}
                          disabled={extBusy}
                          onClick={() => setExtAuthScheme(sc)}
                        >
                          {t(`settings.botExec.ext.authScheme.${sc}`)}
                        </Button>
                      ))}
                    </div>
                    {extAuthScheme === 'header' && (
                      <input
                        type="text"
                        className="input"
                        value={extAuthHeader}
                        disabled={extBusy}
                        placeholder="X-Webhook-Secret"
                        onChange={(e) => setExtAuthHeader(e.target.value)}
                      />
                    )}
                    {extAuthScheme !== 'none' && (
                      <SecretInput
                        value={extAuthSecret}
                        disabled={extBusy}
                        hasSaved={Boolean(extConnector?.triggerAuth.configured)}
                        savedHint={extConnector?.triggerAuth.keyHint ?? null}
                        placeholder={t('settings.botExec.ext.authSecretPh')}
                        onChange={setExtAuthSecret}
                      />
                    )}
                    <input
                      type="url"
                      className="input"
                      value={extCallbackUrl}
                      disabled={extBusy}
                      placeholder={t('settings.botExec.ext.callbackUrlPh')}
                      onChange={(e) => setExtCallbackUrl(e.target.value)}
                    />
                    <div className="row gap-2 wrap">
                      <Button
                        size="sm"
                        variant="secondary"
                        disabled={extBusy || !extTriggerUrl.trim()}
                        onClick={() => void handleSaveExternal(false)}
                      >
                        {t('settings.botExec.ext.save')}
                      </Button>
                      <Button
                        size="sm"
                        variant="primary"
                        disabled={extBusy || !extTriggerUrl.trim()}
                        onClick={() => void handleSaveExternal(true)}
                      >
                        {t('settings.botExec.ext.saveAndActivate')}
                      </Button>
                    </div>

                    {extConnector && (
                      <div className="bot-exec-ext-box">
                        <div className="row between gap-2 wrap">
                          <span className="settings-hint">{t('settings.botExec.ext.mcpUrlLabel')}</span>
                          <Button
                            size="sm"
                            variant="ghost"
                            icon={Copy}
                            onClick={() => copyText(extConnector.mcpEndpoints.externalMcpUrl, 'Remote MCP URL')}
                          >
                            {t('common.copy')}
                          </Button>
                        </div>
                        <code className="bot-exec-code">{extConnector.mcpEndpoints.externalMcpUrl}</code>

                        <div className="row between gap-2 wrap">
                          <span className="row gap-2">
                            <KeyRound size={13} aria-hidden />
                            <span>{t('settings.botExec.ext.tokenLabel')}</span>
                            <Pill tone={extConnector.mcpToken.active ? 'ok' : 'danger'}>
                              {extConnector.mcpToken.active
                                ? `${extConnector.mcpToken.prefix ?? 'aat_'}… (${t('settings.botExec.ext.tokenActive')})`
                                : t('settings.botExec.ext.tokenRevokedBadge')}
                            </Pill>
                          </span>
                          <span className="row gap-1 wrap">
                            <Button size="sm" variant="ghost" icon={RotateCw} disabled={extBusy} onClick={() => void handleRotateExternalToken()}>
                              {t('settings.botExec.ext.rotateToken')}
                            </Button>
                            {extConnector.mcpToken.active && (
                              <Button size="sm" variant="ghost" icon={ShieldOff} disabled={extBusy} onClick={() => void handleRevokeExternalToken()}>
                                {t('settings.botExec.ext.revokeToken')}
                              </Button>
                            )}
                          </span>
                        </div>

                        {extIssuedToken && (
                          <div className="bot-exec-token-once" data-testid="bot-exec-ext-issued-token">
                            <div className="row between gap-2 wrap">
                              <span>{t('settings.botExec.ext.tokenOnceHint')}</span>
                              <Button size="sm" variant="secondary" icon={Copy} onClick={() => copyText(extIssuedToken, 'Bearer Token')}>
                                {t('common.copy')}
                              </Button>
                            </div>
                            <code className="bot-exec-code">{extIssuedToken}</code>
                          </div>
                        )}

                        {extConnector.lastWakeError && (
                          <div className="bot-exec-reject-box">
                            <span>{extConnector.lastWakeError}</span>
                          </div>
                        )}

                        <div className="row gap-2 wrap">
                          <Button
                            size="sm"
                            variant="secondary"
                            icon={Play}
                            disabled={extBusy || !extConnector.mcpToken.active}
                            onClick={() => void handleTestExternalWake()}
                          >
                            {t('settings.botExec.ext.testWake')}
                          </Button>
                        </div>
                      </div>
                    )}

                    {extJobs.length > 0 && (
                      <div className="stack gap-2">
                        <span className="settings-hint">{t('settings.botExec.ext.jobsTitle', { n: extJobs.length })}</span>
                        {extJobs.slice(0, 6).map((job) => (
                          <div key={job.id} className="bot-exec-receipt-row" data-testid="bot-exec-ext-job-row">
                            <div className="row between gap-2 wrap">
                              <span>{job.id} ({job.attempts}/{job.maxAttempts})</span>
                              <span className="row gap-1">
                                {job.acceptanceCardId && <Pill tone="ok">{job.acceptanceCardId}</Pill>}
                                <Pill tone={externalWakeStateTone(job.status)}>
                                  {t(`settings.botExec.ext.state.${job.status}`)}
                                </Pill>
                              </span>
                            </div>
                            <span className="settings-hint">{job.promptPreview}</span>
                            {job.lastError && <span className="bot-exec-ext-err">{job.lastError}</span>}
                            <div className="row gap-2 wrap">
                              {['wake_timeout', 'rate_limited', 'wake_failed', 'callback_timeout', 'execution_interrupted', 'cancelled'].includes(job.status) && (
                                <Button size="sm" variant="ghost" disabled={extBusy} onClick={() => void handleRetryExternalJob(job.id)}>
                                  {t('settings.botExec.ext.retryJob')}
                                </Button>
                              )}
                              {!job.finishedAt && (
                                <Button size="sm" variant="ghost" disabled={extBusy} onClick={() => void handleCancelExternalJob(job.id)}>
                                  {t('settings.botExec.ext.cancelJob')}
                                </Button>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </>
                )}
              </div>
            </details>

            <details className="bot-exec-fold">
              <summary>
                <span className="row gap-2">
                  <KeyRound size={14} aria-hidden />
                  <span>{t('settings.botExec.auth.title')}</span>
                </span>
                {data.bot.executorAuth?.configured && (
                  <Pill tone="ok">
                    {data.bot.executorAuth.engine?.toUpperCase()} ({data.bot.executorAuth.keyHint ?? 'configured'})
                  </Pill>
                )}
              </summary>
              <div className="bot-exec-fold-body">
                <p className="settings-hint">{t('settings.botExec.auth.hint')}</p>
                <div className="row gap-2 wrap">
                  <Button
                    size="sm"
                    variant={authEngine === 'claude' ? 'primary' : 'secondary'}
                    onClick={() => setAuthEngine('claude')}
                  >
                    Claude Code
                  </Button>
                  <Button
                    size="sm"
                    variant={authEngine === 'codex' ? 'primary' : 'secondary'}
                    onClick={() => setAuthEngine('codex')}
                  >
                    Codex
                  </Button>
                  <Button
                    size="sm"
                    variant={authEngine === 'antigravity' ? 'primary' : 'secondary'}
                    onClick={() => setAuthEngine('antigravity')}
                  >
                    Antigravity (ACP)
                  </Button>
                </div>
                {authEngine === 'antigravity' && (
                  <p className="settings-hint">{t('settings.botExec.auth.antigravityHint')}</p>
                )}
                <SecretInput
                  value={authApiKey}
                  disabled={authBusy}
                  hasSaved={Boolean(data.bot.executorAuth?.configured)}
                  savedHint={data.bot.executorAuth?.keyHint ?? null}
                  placeholder={
                    authEngine === 'claude'
                      ? 'ANTHROPIC_API_KEY (sk-ant-…)'
                      : authEngine === 'codex'
                        ? 'OPENAI_API_KEY (sk-…)'
                        : 'GEMINI_API_KEY (AIza…)'
                  }
                  onChange={setAuthApiKey}
                  onKeyDown={(e) => {
                    if (isImeEvent(e)) return
                    if (e.key === 'Enter' && authApiKey.trim()) {
                      e.preventDefault()
                      void handleSaveAuth()
                    }
                  }}
                />
                <input
                  type="text"
                  className="input"
                  value={authBaseUrl}
                  placeholder={t('settings.botExec.auth.baseUrlPh')}
                  onChange={(e) => setAuthBaseUrl(e.target.value)}
                />
                <input
                  type="text"
                  className="input"
                  value={authModel}
                  placeholder={t('settings.botExec.auth.modelPh')}
                  onChange={(e) => setAuthModel(e.target.value)}
                />
                <div className="row gap-2 wrap">
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={authBusy || !authApiKey.trim()}
                    onClick={() => void handleSaveAuth()}
                  >
                    {t('settings.botExec.auth.save')}
                  </Button>
                  {data.bot.executorAuth?.configured && (
                    <Button size="sm" variant="ghost" disabled={authBusy} onClick={() => void handleClearAuth()}>
                      {t('settings.botExec.auth.clear')}
                    </Button>
                  )}
                </div>
              </div>
            </details>

            <details className="bot-exec-fold" data-testid="bot-exec-switches-panel">
              <summary>
                <span className="row gap-2">
                  <History size={14} aria-hidden />
                  <span>{t('settings.botExec.switches.title', { n: switches.length })}</span>
                </span>
              </summary>
              <div className="bot-exec-fold-body">
                {switches.length === 0 ? (
                  <p className="settings-hint">{t('settings.botExec.switches.empty')}</p>
                ) : (
                  switches.map((sw) => (
                    <div key={sw.id} className="bot-exec-receipt-row" data-testid="bot-exec-switch-row">
                      <div className="row between gap-2 wrap">
                        <span>
                          {sw.fromMode}/{sw.fromExecutorKind} → {sw.toMode}/{sw.toExecutorKind}
                        </span>
                        <span className="row gap-1">
                          {sw.handoffMode && sw.handoffMode !== 'skipped' && (
                            <Pill tone={sw.handoffMode === 'graceful' ? 'ok' : undefined}>
                              {sw.handoffMode === 'graceful'
                                ? t('settings.botExec.switches.modeGraceful')
                                : t('settings.botExec.switches.modeSnapshot')}
                            </Pill>
                          )}
                          {sw.handoffMode !== 'skipped' && (
                            <Pill tone={sw.handoffAckedAt ? 'ok' : 'warn'}>
                              {sw.handoffAckedAt
                                ? t('settings.botExec.switches.acked')
                                : t('settings.botExec.switches.pendingAck')}
                            </Pill>
                          )}
                        </span>
                      </div>
                      {sw.handoffDocPath && (
                        <div className="row between gap-2 wrap">
                          <code className="bot-exec-code">{sw.handoffDocPath}</code>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            icon={ExternalLink}
                            onClick={() => openVaultDoc(sw.handoffDocPath!)}
                          >
                            {t('settings.botExec.handoff.openDoc')}
                          </Button>
                        </div>
                      )}
                    </div>
                  ))
                )}
              </div>
            </details>

            <details className="bot-exec-fold">
              <summary>
                <span>{t('settings.botExec.receipts.title', { n: receipts.length })}</span>
                {receipts.some((r) => r.driftDetected) && (
                  <Pill tone="danger">{t('settings.botExec.receipts.driftFlag')}</Pill>
                )}
              </summary>
              <div className="bot-exec-fold-body">
                {receipts.length === 0 ? (
                  <p className="settings-hint">{t('settings.botExec.receipts.empty')}</p>
                ) : (
                  receipts.map((rec) => (
                    <div key={rec.receiptId} className="bot-exec-receipt-row" data-testid="bot-exec-receipt-row">
                      <div className="row between gap-2 wrap">
                        <span>{rec.receiptId} #{rec.turn}</span>
                        <span className="row gap-1">
                          {rec.liveVerified && <Pill tone="ok">{t('settings.botExec.receipts.liveVerified')}</Pill>}
                          <Pill tone={rec.driftDetected ? 'danger' : 'ok'}>
                            {rec.driftDetected ? t('settings.botExec.receipts.drift') : t('settings.botExec.receipts.clean')}
                          </Pill>
                        </span>
                      </div>
                      {rec.summary && <span className="settings-hint">{rec.summary}</span>}
                    </div>
                  ))
                )}
              </div>
            </details>
              </div>
            )}

            <div className="bot-exec-footer">
              <span />
              <div className="row gap-2">
                {showCloseButton && onClose && (
                  <Button variant="ghost" onClick={onClose}>
                    {t('common.cancel')}
                  </Button>
                )}
                {!followChiefLockedUi && (
                <Button
                  variant="primary"
                  disabled={!canSubmitUnified || busySubmit}
                  data-testid="bot-exec-submit-btn"
                  onClick={() => void handleSwitch()}
                >
                  {switching
                    ? t('settings.botExec.switching')
                    : busySubmit
                      ? t('common.saving')
                      : executorChanged && modelSection
                        ? t('settings.botExec.switchAndSave')
                        : modelSection
                          ? t('common.save')
                          : selected?.isCurrent
                            ? t('settings.botExec.alreadyCurrent')
                            : t('settings.botExec.switchBtn')}
                </Button>
                )}
              </div>
            </div>
          </>
        ) : null}
      </div>
  )
}

export function BotExecutorModal({
  botId,
  botName,
  open,
  onClose,
  onUpdated,
}: {
  botId: string | null
  botName: string
  open: boolean
  onClose: () => void
  onUpdated?: (bot: BotRegistryRecordView) => void
}) {
  const t = useT()
  return (
    <Overlay
      open={open && Boolean(botId)}
      onClose={onClose}
      title={t('settings.botExec.modalTitle', { name: botName })}
      wide
    >
      <BotExecutorPanel
        botId={botId}
        botName={botName}
        active={open}
        onClose={onClose}
        onUpdated={onUpdated}
        showCloseButton
      />
    </Overlay>
  )
}
