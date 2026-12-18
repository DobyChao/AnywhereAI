/**
 * Streamlined Unified Bot Configuration Modal.
 *
 * Clean 3-tab structure with zero duplicate header cards and zero middle-dot chains:
 *   1. 基本 (general): compact avatar + name, role, instructions, enable toggle, and optional supervisor under Advanced.
 *   2. 运行与模型 (runtime): 1-line Device + Agent executor picker + linked Model & Thinking Effort + quiet Advanced fold.
 *   3. MCP (mcp): per-Bot MCP tool toggles.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { ChevronDown, ChevronRight, ExternalLink, RefreshCw } from 'lucide-react'
import {
  nativeModeForTier,
  permissionCatalogFor,
  preferredFullModeId,
  resolveTierForNativeMode,
} from '../../../../packages/protocol/src/permission-modes.ts'
import type { Agent } from '../../data/types'
import type { AgentModeDecl } from '../../lib/api/protocol'
import {
  AutoGrowTextarea,
  BotCatIcon,
  BrandIcon,
  Button,
  Overlay,
  Segmented,
  SelectField,
  Switch,
  cx,
  isImeEvent,
  resolveBotAvatar,
  saveBotAvatar,
  toneHex,
  type BotAvatarSpec,
} from '../../ui'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { isApiError } from '../../lib/api/client'
import { EMPTY_CATALOG_TTL_MS, effortsOf, invalidateAgentCatalog, useAgentCatalog } from '../../lib/api/catalog'
import { useAgentCommands } from '../../lib/api/commands'
import { errText } from '../live/errors'
import { cleanBotDutyText, formatEffortLabel, isBot, isBuiltinWorkerBot, isProjectBotAgent } from '../chat/botUi'
import { derivePermissionTierFromModeId, resolveModeDesc, resolveModeLabel } from '../chat/modeControl'
import { BotMcpBindingPicker } from '../../components/mcp/BotMcpBindingPicker'
import {
  botRegistryIdOf,
  defaultInteractiveBotStance,
  getBotRegistryDetail,
  normalizeInteractiveBotStance,
  updateBotRegistry,
  type BotPermissionMode,
  type BotRegistryRecordView,
  type InteractiveBotStance,
} from '../../lib/api/botExecutors'
import { BotExecutorPanel } from './BotExecutorModal'
import { fallbackEffortIdsForEngine, resolveBotCatalogTarget, type ExecutorAgentOption } from './botExecutorPickerModel'
import { CompactBotAvatarField } from './CompactBotAvatarField'
import './bot-executors.css'

/** Accepts legacy 'model' / 'executor' aliases and maps both to the unified 'runtime' tab. */
export type BotSettingsTab = 'general' | 'runtime' | 'mcp' | 'model' | 'executor'
type ActiveBotTab = 'general' | 'runtime' | 'mcp'

function normalizeTab(tab: BotSettingsTab): ActiveBotTab {
  if (tab === 'model' || tab === 'executor' || tab === 'runtime') return 'runtime'
  if (tab === 'mcp') return 'mcp'
  return 'general'
}

function normalizeBotPermissionMode(raw: unknown): BotPermissionMode {
  return raw === 'read' || raw === 'write' || raw === 'full' ? raw : 'full'
}

const DEMO_MODELS = [
  { id: 'deepseek-chat', name: 'DeepSeek Chat', efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }] },
  { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner', efforts: [{ id: 'medium' }, { id: 'high' }, { id: 'max' }] },
  { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6', efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }] },
  { id: 'gpt-5.4', name: 'GPT-5.4', efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }] },
]

export function BotSettingsModal({
  open,
  agent,
  initialTab = 'general',
  live,
  allAgents = [],
  project,
  onOpenProjectSettings,
  onOpenMcpSettings,
  onUpdated,
  onClose,
}: {
  open: boolean
  agent: Agent | null
  initialTab?: BotSettingsTab
  live: boolean
  allAgents?: readonly Agent[]
  project?: { id: string; name: string } | null
  onOpenProjectSettings?: (projectId: string) => void
  onOpenMcpSettings?: () => void
  onUpdated?: (bot?: BotRegistryRecordView) => void | Promise<void>
  onClose: () => void
}) {
  const t = useT()
  const { toast, updateDemoAgent } = useStore()

  const botId = useMemo(() => (agent ? botRegistryIdOf(agent) : null), [agent])
  const isChief = agent?.kind === 'super' || botId === 'chief'
  const isWorker = agent ? isBuiltinWorkerBot(agent) : false
  const isProjectKeeper = Boolean(project?.id || agent?.projectId || (agent && isProjectBotAgent(agent)))
  const mcpEligible = live && Boolean(botId) && !isWorker

  const [tab, setTab] = useState<ActiveBotTab>(() => normalizeTab(initialTab))
  const [record, setRecord] = useState<BotRegistryRecordView | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState('')
  const [generalAdvOpen, setGeneralAdvOpen] = useState(false)

  // General form state
  const [name, setName] = useState('')
  const [role, setRole] = useState('')
  const [instructions, setInstructions] = useState('')
  const [reportsTo, setReportsTo] = useState('chief')
  const [status, setStatus] = useState<'active' | 'disabled'>('active')
  const [avatar, setAvatar] = useState<BotAvatarSpec>({ pose: 'scholar', tone: 'slate' })
  const [savingGeneral, setSavingGeneral] = useState(false)

  // Model, effort & native permission mode form state
  const [draftExecutor, setDraftExecutor] = useState<ExecutorAgentOption | null>(null)
  const [modelDraft, setModelDraft] = useState('')
  const [effortDraft, setEffortDraft] = useState('')
  const [permissionDraft, setPermissionDraft] = useState<BotPermissionMode>('full')
  const [permissionModeIdDraft, setPermissionModeIdDraft] = useState('')
  const [permissionTouched, setPermissionTouched] = useState(false)
  const [stanceDraft, setStanceDraft] = useState<InteractiveBotStance>('delegate_only')
  const [savedModel, setSavedModel] = useState('')
  const [savedEffort, setSavedEffort] = useState('')
  const [savedPermission, setSavedPermission] = useState<BotPermissionMode>('full')
  const [savedPermissionModeId, setSavedPermissionModeId] = useState('')
  const [savedStance, setSavedStance] = useState<InteractiveBotStance>('delegate_only')
  const [savingModel, setSavingModel] = useState(false)
  const autoRetriedCatalogKeyRef = useRef('')

  const syncFromAgent = useCallback((a: Agent, rec?: BotRegistryRecordView | null) => {
    setName(rec?.name ?? a.name ?? '')
    setRole(rec?.role ?? cleanBotDutyText(a.role, a) ?? '')
    setInstructions(rec?.instructions ?? a.instructions ?? '')
    setReportsTo(rec?.reportsTo ?? 'chief')
    setStatus(rec?.status === 'disabled' || a.botStatus === 'disabled' ? 'disabled' : 'active')
    setAvatar(resolveBotAvatar({ ...a, color: rec?.color ?? a.color }))
    const m = rec?.model ?? a.preferences?.model ?? ''
    const ef = rec?.effort ?? a.preferences?.effort ?? ''
    const perm = normalizeBotPermissionMode(rec?.permissionMode ?? a.permissionMode ?? a.defaultPermission)
    const modeId = (rec?.permissionModeId ?? a.permissionModeId ?? '').trim()
    const inferredKind = rec?.kind ?? (a.kind === 'super' ? 'chief' : (project?.id || a.projectId || isProjectBotAgent(a) ? 'project' : 'custom'))
    const stance = normalizeInteractiveBotStance(
      rec?.executionStance ?? a.executionStance,
      defaultInteractiveBotStance(inferredKind),
    )
    setModelDraft(m)
    setEffortDraft(ef)
    setPermissionDraft(perm)
    setPermissionModeIdDraft(modeId)
    setPermissionTouched(false)
    setStanceDraft(stance)
    setSavedModel(m)
    setSavedEffort(ef)
    setSavedPermission(perm)
    setSavedPermissionModeId(modeId)
    setSavedStance(stance)
  }, [project?.id])

  const loadDetail = useCallback(async () => {
    if (!agent || !botId) return
    syncFromAgent(agent, null)
    if (!live) return
    setLoading(true)
    setLoadError('')
    try {
      const res = await getBotRegistryDetail(botId)
      setRecord(res.bot)
      syncFromAgent(agent, res.bot)
    } catch (err) {
      setLoadError(isApiError(err) ? errText(t, err.code, err.details, err.message) : errText(t, 'E_NETWORK'))
    } finally {
      setLoading(false)
    }
  }, [agent, botId, live, syncFromAgent, t])

  useEffect(() => {
    if (!open || !agent) return
    const next = normalizeTab(initialTab)
    const allowed: ActiveBotTab[] = live
      ? ['general', 'runtime', ...(mcpEligible ? (['mcp'] as const) : [])]
      : ['general', 'runtime']
    setTab(allowed.includes(next) ? next : 'general')
    setGeneralAdvOpen(false)
    setDraftExecutor(null)
    setRecord(null)
    setLoadError('')
    autoRetriedCatalogKeyRef.current = ''
    void loadDetail()
  }, [open, agent?.id, initialTab, live, mcpEligible]) // eslint-disable-line react-hooks/exhaustive-deps

  const handleDraftExecutorChange = useCallback((next: ExecutorAgentOption | null) => {
    setDraftExecutor((prev) => {
      if (prev?.key === next?.key) return prev
      if (next) {
        if (next.isCurrent) {
          setModelDraft(savedModel)
          setEffortDraft(savedEffort)
          setPermissionDraft(savedPermission)
          setPermissionModeIdDraft(savedPermissionModeId)
          setPermissionTouched(false)
        } else if (prev !== null) {
          // Switching to a different target engine: clear stale model/effort & native modeId from the previous engine
          setModelDraft('')
          setEffortDraft('')
          if (prev.executorEngine !== next.executorEngine) {
            setPermissionModeIdDraft('')
            setPermissionTouched(false)
          }
        }
      }
      return next
    })
  }, [savedModel, savedEffort, savedPermission, savedPermissionModeId])

  const catalogTarget = useMemo(
    () => resolveBotCatalogTarget({
      draftExecutor,
      savedDeviceId: record?.hostDeviceId ?? agent?.hostDeviceId ?? agent?.deviceId ?? null,
      savedAgentId: record?.hostAgentId ?? agent?.hostAgentId ?? null,
      fallbackBotId: botId,
      allAgents,
    }),
    [draftExecutor, record?.hostDeviceId, record?.hostAgentId, agent?.hostDeviceId, agent?.deviceId, agent?.hostAgentId, botId, allAgents],
  )
  const catalogDeviceId = catalogTarget.deviceId
  const catalogAgentId = catalogTarget.agentId
  const catalog = useAgentCatalog(
    open && live && tab === 'runtime' ? catalogAgentId : undefined,
    open && live && tab === 'runtime' ? catalogDeviceId : null,
  )
  const cmdState = useAgentCommands(
    open && live && tab === 'runtime' ? catalogAgentId : undefined,
    open && live && tab === 'runtime' ? catalogDeviceId : null,
  )

  const activeCatalogKey = open && live && tab === 'runtime' && catalogAgentId
    ? `${catalogDeviceId ?? ''}:${catalogAgentId}`
    : ''
  const catalogRefresh = catalog.refresh
  useEffect(() => {
    if (!activeCatalogKey) return
    if (catalog.loading || catalog.error) return
    if (!catalog.data || catalog.data.models.length > 0) return
    if (autoRetriedCatalogKeyRef.current === activeCatalogKey) return
    const timer = setTimeout(() => {
      autoRetriedCatalogKeyRef.current = activeCatalogKey
      void catalogRefresh()
    }, EMPTY_CATALOG_TTL_MS + 200)
    return () => clearTimeout(timer)
  }, [activeCatalogKey, catalog.loading, catalog.error, catalog.data, catalogRefresh])

  const models = useMemo(() => {
    if (!live) return DEMO_MODELS
    return catalog.data?.models ?? []
  }, [live, catalog.data])

  const previewingOtherExecutor = Boolean(draftExecutor && !draftExecutor.isCurrent)
  const fallbackDefaultModel = previewingOtherExecutor
    ? (catalog.data?.model || draftExecutor?.modelHint || '')
    : (catalog.data?.model || agent?.model || '')
  const effectiveModelForEfforts = modelDraft || fallbackDefaultModel
  const efforts = useMemo(() => {
    if (!live) {
      const m = DEMO_MODELS.find((x) => x.id === effectiveModelForEfforts) ?? DEMO_MODELS[0]
      return m?.efforts ?? []
    }
    return effortsOf(catalog.data, effectiveModelForEfforts || undefined)
  }, [live, catalog.data, effectiveModelForEfforts])

  const supervisorCandidates = useMemo(() => {
    if (isChief) return []
    const seen = new Set<string>(['chief'])
    const list: Array<{ id: string; label: string }> = [
      { id: 'chief', label: allAgents.find((a) => a.kind === 'super')?.name || 'Anywhere' },
    ]
    for (const a of allAgents) {
      if (!isBot(a) || a.kind === 'super' || isBuiltinWorkerBot(a)) continue
      const id = botRegistryIdOf(a)
      if (!id || id === botId || seen.has(id)) continue
      seen.add(id)
      list.push({ id, label: a.name })
    }
    return list
  }, [allAgents, botId, isChief])

  const effectiveExecutorKind = draftExecutor?.executorKind ?? record?.executorKind ?? agent?.executorKind
  const canConfigureStance = !isWorker
  const canConfigurePermission = !isWorker
    && effectiveExecutorKind !== 'external-mcp'
    && (!isProjectKeeper || effectiveExecutorKind === 'local-cli' || effectiveExecutorKind === 'acp')

  const activePermissionEngine = draftExecutor?.executorEngine
    ?? record?.executorEngine
    ?? agent?.executorEngine
    ?? (agent?.runtime === 'dsh' ? 'dsh' : agent?.runtime)
    ?? 'dsh'

  const nativePermissionModes = useMemo<AgentModeDecl[]>(() => {
    const staticCat = permissionCatalogFor(activePermissionEngine)
    const staticModes: AgentModeDecl[] = staticCat
      ? staticCat.modes.map((m) => ({
          id: m.id,
          label: m.label,
          ...(m.description ? { description: m.description } : {}),
        }))
      : []
    const liveModes = cmdState.data?.modes
    if (liveModes && liveModes.length > 0) {
      // If a DSH host only advertised fallback [default, plan] without permissionPresets, keep DSH's native preset catalog.
      if (
        activePermissionEngine === 'dsh'
        && !liveModes.some((m) => m.id === 'danger-full-access' || m.id === 'workspace-write' || m.id === 'read-only')
      ) {
        return staticModes
      }
      // Ensure client-auto-approve engines (e.g. Antigravity `turbo`) always expose their full-access native mode.
      const fullId = staticCat?.tierMode.full
      if (fullId && !liveModes.some((m) => m.id === fullId)) {
        const fullEntry = staticModes.find((m) => m.id === fullId)
        if (fullEntry) return [...liveModes, fullEntry]
      }
      return liveModes
    }
    return staticModes
  }, [activePermissionEngine, cmdState.data?.modes])

  const effectivePermissionModeId = useMemo(() => {
    if (nativePermissionModes.length === 0) return ''
    if (permissionModeIdDraft && nativePermissionModes.some((m) => m.id === permissionModeIdDraft)) {
      return permissionModeIdDraft
    }
    if (permissionDraft === 'full') {
      const fullId = preferredFullModeId(nativePermissionModes, activePermissionEngine)
      if (fullId && nativePermissionModes.some((m) => m.id === fullId)) return fullId
    }
    const mapped = nativeModeForTier(activePermissionEngine, permissionDraft)
    if (mapped && nativePermissionModes.some((m) => m.id === mapped)) return mapped
    return nativePermissionModes[0]?.id ?? ''
  }, [nativePermissionModes, permissionModeIdDraft, permissionDraft, activePermissionEngine])

  const savedEffectivePermissionModeId = useMemo(() => {
    if (nativePermissionModes.length === 0) return ''
    if (savedPermissionModeId && nativePermissionModes.some((m) => m.id === savedPermissionModeId)) {
      return savedPermissionModeId
    }
    if (savedPermission === 'full') {
      const fullId = preferredFullModeId(nativePermissionModes, activePermissionEngine)
      if (fullId && nativePermissionModes.some((m) => m.id === fullId)) return fullId
    }
    const mapped = nativeModeForTier(activePermissionEngine, savedPermission)
    if (mapped && nativePermissionModes.some((m) => m.id === mapped)) return mapped
    return nativePermissionModes[0]?.id ?? ''
  }, [nativePermissionModes, savedPermissionModeId, savedPermission, activePermissionEngine])

  const selectedNativePermissionMode = useMemo(
    () => nativePermissionModes.find((m) => m.id === effectivePermissionModeId),
    [nativePermissionModes, effectivePermissionModeId],
  )

  const handleSelectNativePermissionMode = useCallback((nextModeId: string) => {
    const clean = nextModeId.trim()
    setPermissionModeIdDraft(clean)
    const tier = resolveTierForNativeMode(activePermissionEngine, clean)
      ?? derivePermissionTierFromModeId(clean, permissionDraft)
    setPermissionDraft(tier)
    setPermissionTouched(true)
  }, [activePermissionEngine, permissionDraft])

  const permissionOptions = useMemo(() => {
    if (nativePermissionModes.length > 0) {
      return nativePermissionModes.map((m) => ({
        value: m.id,
        label: resolveModeLabel(m, t),
        meta: m.id,
        hint: resolveModeDesc(m, t),
      }))
    }
    return (['full', 'write', 'read'] as const).map((tier) => ({
      value: tier,
      label: t(`botSettings.permission.${tier}`),
      meta: nativeModeForTier(activePermissionEngine, tier),
      hint: t(`botSettings.permission.${tier}.desc`),
    }))
  }, [nativePermissionModes, activePermissionEngine, t])

  const tabOptions = useMemo(() => {
    const opts: Array<{ value: ActiveBotTab; label: string }> = [
      { value: 'general', label: t('botSettings.tab.general') },
      { value: 'runtime', label: t('botSettings.tab.runtime') },
    ]
    if (live && mcpEligible) {
      opts.push({ value: 'mcp', label: t('botSettings.tab.mcp') })
    }
    return opts
  }, [live, mcpEligible, t])

  const handleSaveGeneral = async (e?: FormEvent) => {
    e?.preventDefault()
    if (!agent || !botId || savingGeneral) return
    const cleanName = name.trim()
    if (!cleanName) return
    setSavingGeneral(true)
    try {
      const nextColor = !isChief ? toneHex(avatar.tone) : undefined
      if (live) {
        const patch = {
          name: cleanName,
          role: role.trim() || null,
          instructions: instructions.trim() || null,
          ...(!isChief && nextColor ? { color: nextColor } : {}),
          ...(!isChief && reportsTo ? { reportsTo } : {}),
          ...(!isChief && !isProjectKeeper ? { status } : {}),
        }
        const res = await updateBotRegistry(botId, patch)
        setRecord(res.bot)
        if (!isChief) {
          saveBotAvatar({ id: agent.id, botId, name: cleanName }, avatar)
        }
        await onUpdated?.(res.bot)
      } else {
        updateDemoAgent(agent.id, {
          name: cleanName,
          role: role.trim(),
          instructions: instructions.trim(),
          ...(!isChief && nextColor ? { color: nextColor } : {}),
          ...(!isChief && !isProjectKeeper ? { botStatus: status, state: status === 'disabled' ? 'offline' : 'idle' } : {}),
        })
        if (!isChief) {
          saveBotAvatar({ id: agent.id, botId, name: cleanName }, avatar)
        }
        await onUpdated?.()
      }
      toast(t('botSettings.saved'), { tone: 'ok' })
    } catch (err) {
      toast(
        isApiError(err) ? errText(t, err.code, err.details, err.message) : errText(t, 'E_NETWORK'),
        { tone: 'danger' },
      )
    } finally {
      setSavingGeneral(false)
    }
  }

  const handleSaveModel = async (
    e?: FormEvent,
    opts?: { silentToast?: boolean; switchedBot?: BotRegistryRecordView; closeOnSuccess?: boolean },
  ): Promise<boolean> => {
    e?.preventDefault()
    if (!agent || !botId || savingModel) return false
    setSavingModel(true)
    let deferred = false
    try {
      const cleanModel = modelDraft.trim() || null
      const cleanEffort = effortDraft.trim() || null
      const cleanModeId = effectivePermissionModeId.trim() || null
      const permChanged = canConfigurePermission && (
        permissionTouched
        || (!previewingOtherExecutor && (
          permissionDraft !== savedPermission
          || (Boolean(cleanModeId) && cleanModeId !== savedEffectivePermissionModeId)
        ))
      )
      const stanceChanged = canConfigureStance && stanceDraft !== savedStance
      if (live) {
        const switched = opts?.switchedBot
        const modelOrEffortChanged = switched
          ? ((switched.model ?? null) !== cleanModel || (switched.effort ?? null) !== cleanEffort)
          : (modelDraft.trim() !== savedModel.trim() || effortDraft.trim() !== savedEffort.trim())
        const switchedPermMatches = Boolean(
          switched
          && normalizeBotPermissionMode(switched.permissionMode) === permissionDraft
          && (!cleanModeId || !switched.permissionModeId || switched.permissionModeId === cleanModeId),
        )
        const needPermPatch = permChanged && !switchedPermMatches
        const switchedStanceMatches = Boolean(switched && switched.executionStance === stanceDraft)
        const needStancePatch = stanceChanged && !switchedStanceMatches
        const result = (!modelOrEffortChanged && !needPermPatch && !needStancePatch && switched)
          ? { bot: switched, deferred: false }
          : await updateBotRegistry(botId, {
              model: cleanModel,
              effort: cleanEffort,
              ...(needPermPatch
                ? {
                    permissionMode: permissionDraft,
                    ...(cleanModeId ? { permissionModeId: cleanModeId } : {}),
                  }
                : {}),
              ...(needStancePatch ? { executionStance: stanceDraft } : {}),
            })
        deferred = result.deferred === true
        const finalBot = result.bot
        const nextPerm = normalizeBotPermissionMode(finalBot.permissionMode ?? permissionDraft)
        const nextModeId = (finalBot.permissionModeId ?? (needPermPatch ? cleanModeId : savedPermissionModeId) ?? '').trim()
        const nextStance = normalizeInteractiveBotStance(finalBot.executionStance ?? stanceDraft, savedStance)
        setRecord(finalBot)
        setSavedModel(finalBot.model ?? '')
        setSavedEffort(finalBot.effort ?? '')
        if (deferred) {
          setModelDraft(finalBot.model ?? '')
          setEffortDraft(finalBot.effort ?? '')
        }
        setPermissionDraft(nextPerm)
        setSavedPermission(nextPerm)
        setPermissionModeIdDraft(nextModeId)
        setSavedPermissionModeId(nextModeId)
        setPermissionTouched(false)
        setStanceDraft(nextStance)
        setSavedStance(nextStance)
        if (catalogAgentId) invalidateAgentCatalog(catalogAgentId, catalogDeviceId)
        if (finalBot.hostAgentId) invalidateAgentCatalog(finalBot.hostAgentId, finalBot.hostDeviceId ?? null)
        invalidateAgentCatalog(botId, finalBot.hostDeviceId ?? catalogDeviceId)
        await onUpdated?.(finalBot)
      } else {
        updateDemoAgent(agent.id, {
          model: cleanModel ?? DEMO_MODELS[0].id,
          ...(canConfigureStance ? { executionStance: stanceDraft } : {}),
          ...(canConfigurePermission
            ? {
                permissionMode: permissionDraft,
                defaultPermission: permissionDraft,
                ...(cleanModeId ? { permissionModeId: cleanModeId } : {}),
              }
            : {}),
        })
        setSavedModel(cleanModel ?? '')
        setSavedEffort(cleanEffort ?? '')
        setSavedPermission(permissionDraft)
        setSavedPermissionModeId(cleanModeId ?? '')
        setPermissionTouched(false)
        setSavedStance(stanceDraft)
        await onUpdated?.()
      }
      if (deferred) {
        toast(t('botSettings.modelQueued'))
      } else if (!opts?.silentToast) {
        toast(permChanged || stanceChanged ? t('botSettings.runtimeSaved') : t('botSettings.modelSaved'), { tone: 'ok' })
      }
      if (opts?.closeOnSuccess) {
        onClose()
      }
      return true
    } catch (err) {
      toast(
        isApiError(err) ? errText(t, err.code, err.details, err.message) : errText(t, 'E_NETWORK'),
        { tone: 'danger' },
      )
      return false
    } finally {
      setSavingModel(false)
    }
  }

  if (!agent) return null

  const projectId = project?.id ?? record?.projectId ?? agent.projectId ?? null
  const permissionDirty = canConfigurePermission && (
    permissionTouched
    || (!previewingOtherExecutor && (
      permissionDraft !== savedPermission
      || (Boolean(effectivePermissionModeId) && effectivePermissionModeId !== savedEffectivePermissionModeId)
    ))
  )
  const stanceDirty = canConfigureStance && stanceDraft !== savedStance
  const modelDirty = previewingOtherExecutor
    ? Boolean(modelDraft.trim() || effortDraft.trim() || permissionDirty || stanceDirty)
    : (modelDraft.trim() !== savedModel.trim() || effortDraft.trim() !== savedEffort.trim() || permissionDirty || stanceDirty)
  const displayName = name || agent.name
  const defaultModelDisplay = fallbackDefaultModel
    ? (models.find((m) => m.id === fallbackDefaultModel)?.name || fallbackDefaultModel)
    : ''

  const stanceControl = canConfigureStance ? (
    <div className="bot-settings-field" data-testid="bot-settings-stance">
      <span className="bot-settings-label">{t('botSettings.stance.label')}</span>
      <SelectField
        value={stanceDraft}
        onChange={(v) => setStanceDraft(normalizeInteractiveBotStance(v, savedStance))}
        options={[
          {
            value: 'delegate_only',
            label: t('botSettings.stance.delegate_only'),
            hint: t('botSettings.stance.delegate_only.desc'),
          },
          {
            value: 'hands_on',
            label: t('botSettings.stance.hands_on'),
            hint: t('botSettings.stance.hands_on.desc'),
          },
        ]}
        ariaLabel={t('botSettings.stance.label')}
        sheetTitle={t('botSettings.stance.label')}
        searchable={false}
      />
      <span className="settings-hint">
        {t(`botSettings.stance.${stanceDraft}.desc`)}
      </span>
    </div>
  ) : null

  const modelControlsGrid = effectiveExecutorKind === 'external-mcp'
    ? (stanceControl ? <div className="bot-settings-model-block" data-testid="bot-settings-model">{stanceControl}</div> : null)
    : (
    <div className="bot-settings-model-block" data-testid="bot-settings-model">
      {live && catalog.error && (
        <div className="bot-exec-reject-box" role="alert">
          {errText(t, catalog.error.code, catalog.error.details, catalog.error.message)}
        </div>
      )}
      <div className="bot-settings-grid-2">
        <label className="bot-settings-field">
          <span className="bot-settings-label">{t('botSettings.model.label')}</span>
          {live && catalog.loading && models.length === 0 ? (
            <div className="bot-model-loading" data-testid="bot-settings-model-loading">
              {t('common.loading')}
            </div>
          ) : models.length > 0 ? (
            <SelectField
              value={modelDraft}
              onChange={(nextModel) => {
                setModelDraft(nextModel)
                const nextEfforts = live
                  ? effortsOf(catalog.data, nextModel || undefined)
                  : (DEMO_MODELS.find((m) => m.id === nextModel)?.efforts ?? [])
                if (effortDraft && !nextEfforts.some((e) => e.id === effortDraft)) {
                  setEffortDraft('')
                }
              }}
              options={[
                {
                  value: '',
                  label: defaultModelDisplay
                    ? `${t('botSettings.effort.followDefault')} (${defaultModelDisplay})`
                    : t('botSettings.effort.followDefault'),
                },
                ...models.map((m) => ({
                  value: m.id,
                  label: m.name || m.id,
                  keywords: m.id,
                })),
                ...(modelDraft && !models.some((m) => m.id === modelDraft)
                  ? [{ value: modelDraft, label: modelDraft }]
                  : []),
              ]}
              ariaLabel={t('botSettings.model.label')}
            />
          ) : (
            <input
              type="text"
              className="input"
              value={modelDraft}
              data-testid="bot-settings-model-input"
              placeholder={t('botSettings.model.manualPh', { model: fallbackDefaultModel || 'default' })}
              onChange={(e) => setModelDraft(e.target.value)}
              onKeyDown={(e) => { if (isImeEvent(e)) e.stopPropagation() }}
            />
          )}
        </label>

        <label className="bot-settings-field">
          <span className="bot-settings-label">{t('botSettings.effort.label')}</span>
          {efforts.length > 0 ? (
            <SelectField
              value={effortDraft}
              onChange={setEffortDraft}
              options={[
                { value: '', label: t('botSettings.effort.followDefault') },
                ...efforts.map((ef) => ({ value: ef.id, label: formatEffortLabel(ef, t) })),
                ...(effortDraft && !efforts.some((ef) => ef.id === effortDraft)
                  ? [{ value: effortDraft, label: formatEffortLabel({ id: effortDraft }, t) }]
                  : []),
              ]}
              ariaLabel={t('botSettings.effort.label')}
            />
          ) : (
            <SelectField
              value={effortDraft}
              onChange={setEffortDraft}
              options={[
                { value: '', label: t('botSettings.effort.followDefault') },
                ...fallbackEffortIdsForEngine(activePermissionEngine).map((id) => ({
                  value: id,
                  label: formatEffortLabel({ id }, t),
                })),
                ...(effortDraft && !fallbackEffortIdsForEngine(activePermissionEngine).includes(effortDraft)
                  ? [{ value: effortDraft, label: formatEffortLabel({ id: effortDraft }, t) }]
                  : []),
              ]}
              ariaLabel={t('botSettings.effort.label')}
            />
          )}
        </label>
      </div>
      {live && !catalog.loading && models.length === 0 && activeCatalogKey && (
        <div className="bot-model-offline-row" data-testid="bot-settings-model-offline">
          <span className="settings-hint">{t('botSettings.model.offlineHint')}</span>
          <button
            type="button"
            className="bot-model-rescan-btn"
            data-testid="bot-settings-model-rescan"
            disabled={catalog.loading}
            onClick={() => {
              autoRetriedCatalogKeyRef.current = activeCatalogKey
              void catalog.refresh()
            }}
          >
            <RefreshCw size={12} aria-hidden />
            <span>{t('botSettings.model.rescan')}</span>
          </button>
        </div>
      )}
      {stanceControl}
      {canConfigurePermission && (
        <div className="bot-settings-field" data-testid="bot-settings-permission">
          <span className="bot-settings-label">{t('botSettings.permission.label')}</span>
          <SelectField
            value={nativePermissionModes.length > 0 ? effectivePermissionModeId : permissionDraft}
            onChange={(v) => {
              if (nativePermissionModes.length > 0) {
                handleSelectNativePermissionMode(v)
              } else {
                setPermissionDraft(normalizeBotPermissionMode(v))
                setPermissionTouched(true)
              }
            }}
            options={permissionOptions}
            ariaLabel={t('botSettings.permission.label')}
            sheetTitle={t('botSettings.permission.label')}
            searchable={false}
          />
          <span className="settings-hint">
            {(selectedNativePermissionMode && resolveModeDesc(selectedNativePermissionMode, t))
              || t(`botSettings.permission.${permissionDraft}.desc`)}
          </span>
        </div>
      )}
    </div>
  )

  return (
    <Overlay
      open={open}
      onClose={onClose}
      ariaLabel={displayName}
      title={(
        <span className="bot-settings-title-row">
          <span className={cx('bot-settings-title-av', isChief && 'is-chief')} aria-hidden>
            {isChief
              ? <BrandIcon brand="anywhere" variant="mono" size={16} />
              : <BotCatIcon pose={avatar.pose} tone={avatar.tone} size={17} />}
          </span>
          <span className="clamp-1">{displayName}</span>
        </span>
      )}
      headerActions={projectId && onOpenProjectSettings ? (
        <Button
          size="sm"
          variant="ghost"
          icon={ExternalLink}
          onClick={() => {
            onClose()
            onOpenProjectSettings(projectId)
          }}
        >
          {t('settings.agents.openProjectSettings')}
        </Button>
      ) : undefined}
    >
      <div className="bot-settings-modal" data-testid="bot-settings-modal">
        <Segmented<ActiveBotTab>
          value={tab}
          onChange={setTab}
          options={tabOptions}
          label={t('botSettings.tabsAria')}
        />

        {loadError && (
          <div className="bot-exec-reject-box" role="alert">
            {loadError}
          </div>
        )}

        {/* TAB 1: Basic Info */}
        {tab === 'general' && (
          <form className="bot-settings-form" onSubmit={handleSaveGeneral} data-testid="bot-settings-general">
            <CompactBotAvatarField
              id="bot-settings-name"
              label={t('botSettings.field.name')}
              name={name}
              onNameChange={setName}
              placeholder={t('botSettings.field.namePh')}
              avatar={avatar}
              onAvatarChange={setAvatar}
              showAvatar={!isChief}
              required
              maxLength={120}
              inputTestId="bot-settings-name-input"
            />

            <label className="bot-settings-field">
              <span className="bot-settings-label">{t('botSettings.field.role')}</span>
              <input
                type="text"
                className="input"
                value={role}
                maxLength={300}
                data-testid="bot-settings-role-input"
                placeholder={t('botSettings.field.rolePh')}
                onChange={(e) => setRole(e.target.value)}
                onKeyDown={(e) => { if (isImeEvent(e)) e.stopPropagation() }}
              />
            </label>

            <label className="bot-settings-field">
              <span className="bot-settings-label">{t('botSettings.field.instructions')}</span>
              <AutoGrowTextarea
                className="input bot-settings-textarea"
                value={instructions}
                minRows={3}
                maxLength={20_000}
                data-testid="bot-settings-instructions-input"
                placeholder={t('botSettings.field.instructionsPh')}
                onChange={(e) => setInstructions(e.target.value)}
                onKeyDown={(e) => { if (isImeEvent(e)) e.stopPropagation() }}
              />
            </label>

            {!isChief && !isProjectKeeper && !isWorker && (
              <div className="bot-settings-status-row">
                <span className="bot-settings-label">{t('botSettings.field.status')}</span>
                <Switch
                  checked={status === 'active'}
                  onChange={(on) => setStatus(on ? 'active' : 'disabled')}
                  label={t('botSettings.field.status')}
                />
              </div>
            )}

            {!isChief && !isWorker && live && supervisorCandidates.length > 1 && (
              <>
                <button
                  type="button"
                  className="bot-quiet-adv-btn"
                  aria-expanded={generalAdvOpen}
                  onClick={() => setGeneralAdvOpen((v) => !v)}
                >
                  {generalAdvOpen ? <ChevronDown size={13} aria-hidden /> : <ChevronRight size={13} aria-hidden />}
                  <span>{t('botSettings.advancedOptions')}</span>
                </button>
                {generalAdvOpen && (
                  <label className="bot-settings-field">
                    <span className="bot-settings-label">{t('botSettings.field.reportsTo')}</span>
                    <SelectField
                      value={reportsTo}
                      onChange={setReportsTo}
                      options={supervisorCandidates.map((s) => ({ value: s.id, label: s.label }))}
                      ariaLabel={t('botSettings.field.reportsTo')}
                    />
                  </label>
                )}
              </>
            )}

            <div className="bot-exec-footer">
              <span className="settings-hint">{loading ? t('common.loading') : ''}</span>
              <div className="row gap-2">
                <Button type="button" variant="ghost" onClick={onClose}>{t('common.cancel')}</Button>
                <Button
                  type="submit"
                  variant="primary"
                  disabled={savingGeneral || !name.trim()}
                  data-testid="bot-settings-save-general"
                >
                  {savingGeneral ? t('common.saving') : t('common.save')}
                </Button>
              </div>
            </div>
          </form>
        )}

        {/* TAB 2: Unified Runtime (Executor + Model & Effort + quiet Advanced) */}
        {tab === 'runtime' && (
          live && botId ? (
            <BotExecutorPanel
              botId={botId}
              botName={displayName}
              isChief={isChief}
              active={open && tab === 'runtime'}
              onClose={onClose}
              onOpenDevices={() => {
                onClose()
                if (typeof window !== 'undefined') window.location.hash = '#/settings/devices'
              }}
              onSelectionChange={handleDraftExecutorChange}
              onUpdated={(updated) => {
                setRecord(updated)
                const nextModel = updated.model ?? ''
                const nextEffort = updated.effort ?? ''
                const nextPerm = normalizeBotPermissionMode(updated.permissionMode)
                const nextModeId = (updated.permissionModeId ?? '').trim()
                const nextStance = normalizeInteractiveBotStance(updated.executionStance, savedStance)
                setModelDraft(nextModel)
                setSavedModel(nextModel)
                setEffortDraft(nextEffort)
                setSavedEffort(nextEffort)
                setPermissionDraft(nextPerm)
                setSavedPermission(nextPerm)
                setPermissionModeIdDraft(nextModeId)
                setSavedPermissionModeId(nextModeId)
                setPermissionTouched(false)
                setStanceDraft(nextStance)
                setSavedStance(nextStance)
                if (catalogAgentId) invalidateAgentCatalog(catalogAgentId, catalogDeviceId)
                if (updated.hostAgentId) invalidateAgentCatalog(updated.hostAgentId, updated.hostDeviceId ?? null)
                invalidateAgentCatalog(botId, updated.hostDeviceId ?? null)
                void onUpdated?.(updated)
              }}
              modelSection={modelControlsGrid}
              extraDirty={modelDirty}
              extraSaving={savingModel}
              onSaveExtra={(opts) => handleSaveModel(undefined, opts)}
              switchExtraParams={
                (canConfigurePermission && permissionTouched) || stanceDirty
                  ? {
                      ...(canConfigurePermission && permissionTouched ? {
                        permissionMode: permissionDraft,
                        permissionModeId: effectivePermissionModeId || null,
                      } : {}),
                      ...(stanceDirty ? { executionStance: stanceDraft } : {}),
                    }
                  : undefined
              }
              showCloseButton
            />
          ) : (
            <form className="bot-settings-form" onSubmit={(e) => { void handleSaveModel(e, { closeOnSuccess: true }) }}>
              {modelControlsGrid}
              <div className="bot-exec-footer">
                <span />
                <div className="row gap-2">
                  <Button type="button" variant="ghost" onClick={onClose}>{t('common.cancel')}</Button>
                  <Button
                    type="submit"
                    variant="primary"
                    disabled={savingModel || !modelDirty}
                    data-testid="bot-settings-save-model"
                  >
                    {savingModel ? t('common.saving') : t('common.save')}
                  </Button>
                </div>
              </div>
            </form>
          )
        )}

        {/* TAB 3: MCP Tools */}
        {tab === 'mcp' && mcpEligible && botId && (
          <div className="bot-settings-form" data-testid="bot-settings-mcp">
            <BotMcpBindingPicker mode="live" agentId={botId} />
            {onOpenMcpSettings && (
              <button
                type="button"
                className="bot-quiet-adv-btn"
                onClick={() => {
                  onClose()
                  onOpenMcpSettings()
                }}
              >
                <ExternalLink size={12.5} aria-hidden />
                <span>{t('botSettings.mcp.manageServers')}</span>
              </button>
            )}
            <div className="bot-exec-footer">
              <span />
              <Button variant="ghost" onClick={onClose}>{t('common.close')}</Button>
            </div>
          </div>
        )}
      </div>
    </Overlay>
  )
}
