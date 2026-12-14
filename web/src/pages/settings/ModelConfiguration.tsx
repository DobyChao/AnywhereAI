/**
 * Model API configuration (shared by Settings › Agents and Desktop Onboarding):
 * - Quick gateway preset chips (DeepSeek, OpenAI, Anthropic, OpenRouter, SiliconFlow, Qwen, Kimi, GLM, Gemini, Custom)
 *   with ZERO fake preset models — selectable models always come from the gateway's real `/models` list or user input.
 * - Automatically fetches the gateway's supported model list once URL + API key are available (and on load for
 *   an already-configured gateway using the saved key), lets users multi-select enabled models + pick a default,
 *   and syncs immediately to both local DSH and remote 7×24 Chief.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowRight, Cloud, CloudDownload, GitBranch, Image as ImageIcon, Layers, Loader2, RotateCcw, Star } from 'lucide-react'
import { Check, ChevronDown, Lock, Plus, Search, X } from '../../ui/icons'
import { BrandIcon, type Brand } from '../../ui/brands'
import { Button, Card, Pill, SecretInput, SelectField, cx } from '../../ui'
import type { SecretInputTestResult } from '../../ui/SecretInput'
import { createImeGuard, isImeEvent } from '../../ui/ime'
import type { PageProps } from '../../App'
import { useT } from '../../lib/i18n'
import { hubClient, useLiveMode } from '../../lib/api'
import { isApiError } from '../../lib/api/client'
import {
  notifyDesktopModelConfigured,
  setupValue,
  type GatewayModelEntry,
  type ModelCapabilitiesMap,
  type ModelCapabilityDeclaration,
  type ModelInput,
  type ModelInputModality,
} from '../../lib/setup'
import { invalidateAllCatalogs } from '../../lib/api/catalog'
import { errText } from '../../features/live/errors'
import { getPrefs, setPrefs } from './prefs'
import {
  GATEWAY_PRESETS,
  MAX_ENABLED_MODELS,
  detectPresetForUrl,
  extractModelGatewayError,
  isInsecureHttpGatewayUrl,
  isLikelyChatModel,
  isValidGatewayUrl,
  normGatewayUrl,
  parseCustomModelIds,
  pickInitialGatewaySelection,
  sameGatewayUrl,
  type GatewayPreset,
} from './modelGateways'

const FEATURED_PRESET_IDS = new Set(['deepseek', 'openai', 'anthropic', 'gemini', 'moonshot'])
const PRESET_BRAND_MAP: Record<string, Brand> = {
  deepseek: 'deepseek',
  openai: 'openai',
  anthropic: 'anthropic',
  gemini: 'gemini',
  moonshot: 'kimi',
  qwen: 'qwen',
  zhipu: 'zhipu',
  'zhipu-coding': 'zhipu',
}

function PresetMark({ id, size = 13.5 }: { id: string; size?: number }) {
  const brand = PRESET_BRAND_MAP[id]
  if (brand) return <BrandIcon brand={brand} variant="mono" size={size} />
  if (id === 'openrouter') return <GitBranch size={size} strokeWidth={1.9} aria-hidden />
  if (id === 'siliconflow') return <Layers size={size} strokeWidth={1.9} aria-hidden />
  return <Plus size={size} strokeWidth={2} aria-hidden />
}

function shortEndpointLabel(rawUrl: string): string {
  const trimmed = rawUrl.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '')
  return trimmed
}

function detectPresetForKeyPrefix(rawKey: string): GatewayPreset | null {
  const k = rawKey.trim()
  if (k.startsWith('sk-ant-')) return GATEWAY_PRESETS.find((p) => p.id === 'anthropic') ?? null
  if (k.startsWith('AIza')) return GATEWAY_PRESETS.find((p) => p.id === 'gemini') ?? null
  if (k.startsWith('sk-or-')) return GATEWAY_PRESETS.find((p) => p.id === 'openrouter') ?? null
  if (k.startsWith('sk-proj-')) return GATEWAY_PRESETS.find((p) => p.id === 'openai') ?? null
  return null
}

export interface ModelApiFormProps {
  /** HTML id prefix so Settings and Onboarding do not collide if kept alive. */
  idPrefix?: string
  /** Submit button variant (Onboarding can pass 'secondary' to honor one-primary-CTA-per-screen). */
  submitVariant?: 'primary' | 'secondary'
  /** Minimal frameless mode for Desktop Onboarding Page 1 (progressive disclosure, zero filler copy). */
  minimal?: boolean
  /** Optional custom label for the primary submit button (used in minimal onboarding mode). */
  submitLabel?: string
  /** Optional skip / continue callback rendered quietly below the primary button in minimal mode. */
  onSkip?: () => void
  /** Optional label for the skip action. */
  skipLabel?: string
  /** Disable interactions when parent is busy. */
  disabled?: boolean
  /** Called after verification succeeds and credentials + enabled model list are saved. */
  onConfigured?: (info: { latencyMs: number; model: string; models: string[] }) => void | Promise<void>
  /** Called when initial status load detects an already-configured model. */
  onStatusLoaded?: (info: { configured: boolean; model: string; models: string[] }) => void
  /** Optional navigator for offline fallback CTA on Web/Mobile. */
  go?: PageProps['go']
}

export type { ModelInputModality, ModelCapabilityDeclaration, ModelCapabilitiesMap }

const FORBIDDEN_CAP_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export function normalizeModelCapabilitiesMap(raw: unknown): ModelCapabilitiesMap {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: ModelCapabilitiesMap = {}
  let count = 0
  for (const [rawKey, rawVal] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= MAX_ENABLED_MODELS) break
    const key = rawKey.trim()
    if (!key || key.length > 200 || FORBIDDEN_CAP_KEYS.has(key)) continue
    const arr = Array.isArray(rawVal)
      ? rawVal
      : (rawVal && typeof rawVal === 'object' ? ((rawVal as Record<string, unknown>)['input'] ?? (rawVal as Record<string, unknown>)['inputModalities']) : null)
    if (!Array.isArray(arr)) continue
    let hasText = false
    let hasImage = false
    for (const item of arr) {
      if (typeof item !== 'string') continue
      const v = item.trim().toLowerCase()
      if (v === 'text') hasText = true
      else if (v === 'image') hasImage = true
    }
    if (!hasText && !hasImage) continue
    out[key] = { input: hasImage ? ['text', 'image'] : ['text'] }
    count += 1
  }
  return out
}

export function resolveModelImageCapability(
  modelId: string,
  declared: ModelCapabilitiesMap,
  gatewayInput?: readonly ModelInputModality[],
): { enabled: boolean; source: 'manual' | 'gateway' | 'default' } {
  const manualInput = declared[modelId]?.input
  if (Array.isArray(manualInput) && manualInput.length > 0) {
    return { enabled: manualInput.includes('image'), source: 'manual' }
  }
  if (Array.isArray(gatewayInput) && gatewayInput.length > 0) {
    return { enabled: gatewayInput.includes('image'), source: 'gateway' }
  }
  return { enabled: false, source: 'default' }
}

export function toggleModelImageCapability(
  modelId: string,
  declared: ModelCapabilitiesMap,
  gatewayInput?: readonly ModelInputModality[],
): ModelCapabilitiesMap {
  const current = resolveModelImageCapability(modelId, declared, gatewayInput)
  const nextEnabled = !current.enabled
  const gatewayKnown = Array.isArray(gatewayInput) && gatewayInput.length > 0
  const gatewayHasImage = gatewayKnown && gatewayInput.includes('image')
  const next: ModelCapabilitiesMap = { ...declared }
  if (nextEnabled) {
    if (gatewayHasImage) delete next[modelId]
    else next[modelId] = { input: ['text', 'image'] }
  } else {
    if (gatewayHasImage) next[modelId] = { input: ['text'] }
    else delete next[modelId]
  }
  return next
}

export function pruneCapabilitiesForModels(
  declared: ModelCapabilitiesMap,
  models: readonly string[],
): ModelCapabilitiesMap {
  const keep = new Set(models)
  const out: ModelCapabilitiesMap = {}
  for (const [id, cap] of Object.entries(declared)) {
    if (keep.has(id) && cap?.input?.length) {
      out[id] = { input: cap.input.includes('image') ? ['text', 'image'] : ['text'] }
    }
  }
  return out
}

export function sameModelCapabilities(a: ModelCapabilitiesMap, b: ModelCapabilitiesMap): boolean {
  const ka = Object.keys(a).sort()
  const kb = Object.keys(b).sort()
  if (ka.length !== kb.length) return false
  for (let i = 0; i < ka.length; i++) {
    const key = ka[i]
    if (key !== kb[i]) return false
    const ia = a[key]?.input ?? []
    const ib = b[key]?.input ?? []
    if (ia.length !== ib.length || ia.some((v, idx) => ib[idx] !== v)) return false
  }
  return true
}

interface HubChiefModelPublic {
  configured: boolean
  protocol: 'openai' | 'anthropic'
  wireApi: 'anthropic-messages' | 'openai-responses' | 'openai-completions'
  baseUrl: string | null
  primaryModel: string | null
  models: string[]
  modelCapabilities?: ModelCapabilitiesMap
  hasApiKey: boolean
  apiKeyHint: string | null
  updatedAt: number
  chiefOnline: boolean
}

type ModelRow = { id: string; name?: string; input?: ModelInputModality[]; source: 'gateway' | 'custom' }

export function ModelApiForm({
  idPrefix = 'api',
  submitVariant = 'primary',
  minimal = false,
  submitLabel,
  onSkip,
  skipLabel,
  disabled = false,
  onConfigured,
  onStatusLoaded,
  go,
}: ModelApiFormProps) {
  const t = useT()
  const bridge = window.aaSetup
  const liveOn = useLiveMode()
  const useRemoteHub = !bridge && liveOn

  const [protocol, setProtocol] = useState<ModelInput['protocol']>(() => (minimal ? GATEWAY_PRESETS[0].protocol : 'anthropic'))
  const [savedProtocol, setSavedProtocol] = useState<ModelInput['protocol'] | ''>('')
  const [url, setUrl] = useState(() => (minimal ? GATEWAY_PRESETS[0].url : ''))
  const [savedUrl, setSavedUrl] = useState('')
  const [key, setKey] = useState('')
  const [savedApiKeyHint, setSavedApiKeyHint] = useState<string | null>(null)
  const [savedPrimaryModel, setSavedPrimaryModel] = useState('')
  const [savedSelectedModels, setSavedSelectedModels] = useState<string[]>([])
  const [modelCapabilities, setModelCapabilities] = useState<ModelCapabilitiesMap>({})
  const [savedModelCapabilities, setSavedModelCapabilities] = useState<ModelCapabilitiesMap>({})
  const [configured, setConfigured] = useState(false)
  const [allowInsecureHttp, setAllowInsecureHttp] = useState(false)
  const [editEndpoint, setEditEndpoint] = useState(false)
  const [moreOpen, setMoreOpen] = useState(false)
  const [modelsOpen, setModelsOpen] = useState(false)

  const [selected, setSelected] = useState<string[]>([])
  const [primaryModel, setPrimaryModel] = useState<string>('')
  const [gatewayModels, setGatewayModels] = useState<GatewayModelEntry[]>([])
  const [customModels, setCustomModels] = useState<string[]>([])
  const [customInput, setCustomInput] = useState('')
  const [search, setSearch] = useState('')

  const [fetching, setFetching] = useState(false)
  const [fetchInfo, setFetchInfo] = useState<{ kind: 'idle' } | { kind: 'ok'; count: number } | { kind: 'fail'; reason: string; code?: string }>({ kind: 'idle' })
  const [testingKey, setTestingKey] = useState(false)
  const [keyTestResult, setKeyTestResult] = useState<SecretInputTestResult | null>(null)
  const [keyTestErrorCode, setKeyTestErrorCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<{ latencyMs: number; count: number; model: string } | null>(null)
  const [errorState, setErrorState] = useState<{ code: string; detail: string }>({ code: '', detail: '' })
  const error = errorState.code
  const errorDetail = errorState.detail
  const setError = useCallback((code: string, detail = '') => setErrorState({ code, detail }), [])

  const fetchSeqRef = useRef(0)
  const keyImeRef = useRef(createImeGuard())
  const customModelImeRef = useRef(createImeGuard())
  const moreWrapRef = useRef<HTMLDivElement>(null)
  const lastFetchSigRef = useRef('')
  const lastFetchedUrlRef = useRef('')
  const lastFetchedProtoRef = useRef<ModelInput['protocol'] | ''>('')
  const selectedRef = useRef(selected)
  selectedRef.current = selected
  const primaryRef = useRef(primaryModel)
  primaryRef.current = primaryModel

  const activePresetId = useMemo(() => detectPresetForUrl(url, protocol), [url, protocol])
  const activePreset = useMemo(
    () => GATEWAY_PRESETS.find((p) => p.id === activePresetId) ?? GATEWAY_PRESETS[GATEWAY_PRESETS.length - 1],
    [activePresetId],
  )
  const presetRef = useRef(activePresetId)
  presetRef.current = activePresetId
  const effectiveBusy = busy || disabled

  useEffect(() => {
    if (!moreOpen) return
    const onPointerDown = (e: MouseEvent) => {
      if (moreWrapRef.current && !moreWrapRef.current.contains(e.target as Node)) setMoreOpen(false)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMoreOpen(false)
    }
    document.addEventListener('mousedown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('mousedown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [moreOpen])

  useEffect(() => {
    let live = true
    if (bridge) {
      let localStatusModelUrl = ''
      let localStatusProto: ModelInput['protocol'] = 'anthropic'
      let hadLocalCapabilities = false
      const localDone = setupValue(bridge.status()).then((s) => {
        if (!live) return
        if (s.model?.configured) {
          const nextProto: ModelInput['protocol'] = s.model.protocol === 'openai' ? 'openai' : 'anthropic'
          const savedModels = Array.isArray(s.model.models) && s.model.models.length ? s.model.models : [s.model.model]
          const capped = savedModels.slice(0, MAX_ENABLED_MODELS)
          const rawLocalCaps = s.model.modelCapabilities
          const normalizedCaps = normalizeModelCapabilitiesMap(rawLocalCaps)
          localStatusModelUrl = s.model.url
          localStatusProto = nextProto
          hadLocalCapabilities = rawLocalCaps !== undefined
          setConfigured(true)
          setProtocol(nextProto)
          setSavedProtocol(nextProto)
          setUrl(s.model.url)
          setSavedUrl(s.model.url)
          setAllowInsecureHttp(isInsecureHttpGatewayUrl(s.model.url))
          setPrimaryModel(s.model.model)
          setSavedPrimaryModel(s.model.model)
          setSelected(capped)
          setSavedSelectedModels(capped)
          setCustomModels(capped)
          setModelCapabilities(normalizedCaps)
          setSavedModelCapabilities(normalizedCaps)
          onStatusLoaded?.({ configured: true, model: s.model.model, models: savedModels })
        } else {
          onStatusLoaded?.({ configured: false, model: '', models: [] })
        }
      }).catch(() => undefined)
      // Also fetch masked key hint (and fallback capabilities if local keychain predates them) from Hub when connected.
      if (liveOn) {
        void Promise.all([
          localDone,
          hubClient.get<HubChiefModelPublic>('/api/v1/server/chief-model').catch(() => null),
        ]).then(([, cfg]) => {
          if (!live || !cfg) return
          if (cfg.apiKeyHint) setSavedApiKeyHint(cfg.apiKeyHint)
          if (
            !hadLocalCapabilities
            && cfg.baseUrl
            && localStatusModelUrl
            && sameGatewayUrl(cfg.baseUrl, localStatusModelUrl, localStatusProto)
            && cfg.modelCapabilities
          ) {
            const hubCaps = normalizeModelCapabilitiesMap(cfg.modelCapabilities)
            if (Object.keys(hubCaps).length > 0) {
              setModelCapabilities(hubCaps)
              setSavedModelCapabilities(hubCaps)
            }
          }
        })
      }
      return () => { live = false }
    }
    if (useRemoteHub) {
      void hubClient.get<HubChiefModelPublic>('/api/v1/server/chief-model').then((cfg) => {
        if (!live) return
        if (cfg.configured && cfg.baseUrl && cfg.primaryModel) {
          const nextProto: ModelInput['protocol'] = cfg.protocol === 'openai' ? 'openai' : 'anthropic'
          const savedModels = Array.isArray(cfg.models) && cfg.models.length ? cfg.models : [cfg.primaryModel]
          const capped = savedModels.slice(0, MAX_ENABLED_MODELS)
          const normalizedCaps = normalizeModelCapabilitiesMap(cfg.modelCapabilities)
          setConfigured(true)
          setProtocol(nextProto)
          setSavedProtocol(nextProto)
          setUrl(cfg.baseUrl)
          setSavedUrl(cfg.baseUrl)
          setAllowInsecureHttp(isInsecureHttpGatewayUrl(cfg.baseUrl))
          setPrimaryModel(cfg.primaryModel)
          setSavedPrimaryModel(cfg.primaryModel)
          setSelected(capped)
          setSavedSelectedModels(capped)
          setCustomModels(capped)
          setModelCapabilities(normalizedCaps)
          setSavedModelCapabilities(normalizedCaps)
          setSavedApiKeyHint(cfg.apiKeyHint ?? null)
          onStatusLoaded?.({ configured: true, model: cfg.primaryModel, models: savedModels })
        } else {
          setSavedApiKeyHint(cfg.apiKeyHint ?? null)
          onStatusLoaded?.({ configured: false, model: '', models: [] })
        }
      }).catch(() => undefined)
      return () => { live = false }
    }
    return () => { live = false }
  }, [bridge, liveOn, useRemoteHub]) // eslint-disable-line react-hooks/exhaustive-deps

  const resetCatalog = () => {
    fetchSeqRef.current += 1
    lastFetchSigRef.current = ''
    lastFetchedUrlRef.current = ''
    lastFetchedProtoRef.current = ''
    setFetching(false)
    setGatewayModels([])
    setSearch('')
    setFetchInfo({ kind: 'idle' })
    setResult(null)
    setKeyTestResult(null)
    setKeyTestErrorCode('')
    setError('')
  }

  const switchProtocol = (next: ModelInput['protocol']) => {
    if (next === protocol) return
    setProtocol(next)
    setCustomModels([])
    setSelected([])
    setPrimaryModel('')
    setModelCapabilities({})
    resetCatalog()
  }

  const pickPreset = (p: GatewayPreset) => {
    setMoreOpen(false)
    setModelsOpen(false)
    if (p.id === 'custom') {
      setEditEndpoint(true)
      setUrl('')
      setAllowInsecureHttp(false)
      setCustomModels([])
      setSelected([])
      setPrimaryModel('')
      setModelCapabilities({})
      resetCatalog()
      return
    }
    setEditEndpoint(false)
    const changed = !sameGatewayUrl(p.url, url, p.protocol) || p.protocol !== protocol
    setProtocol(p.protocol)
    setUrl(p.url)
    setAllowInsecureHttp(isInsecureHttpGatewayUrl(p.url))
    if (changed) {
      setCustomModels([])
      setSelected([])
      setPrimaryModel('')
      setModelCapabilities({})
      resetCatalog()
    }
  }

  const canReuseSavedKey = configured && savedUrl !== '' && sameGatewayUrl(url, savedUrl, protocol)
  const hasKey = key.trim().length >= 8 || canReuseSavedKey
  const urlValid = isValidGatewayUrl(url)
  const needsHttpConfirm = isInsecureHttpGatewayUrl(url)

  const canListModels = Boolean(bridge?.listModels || useRemoteHub)

  const fetchGatewayModels = useCallback(async (force = false) => {
    if (!canListModels) {
      if (force) setFetchInfo({ kind: 'fail', reason: errText(t, 'E_MODELS_UNSUPPORTED') })
      return
    }
    const cleanUrl = normGatewayUrl(url, protocol)
    const cleanKey = key.trim()
    const reuse = configured && savedUrl !== '' && sameGatewayUrl(cleanUrl, savedUrl, protocol)
    if (!isValidGatewayUrl(cleanUrl) || (cleanKey.length < 8 && !reuse)) return
    const sig = `${protocol}|${cleanUrl}|${allowInsecureHttp ? 'http1' : 'http0'}|${cleanKey ? `k:${cleanKey.length}:${cleanKey.slice(0, 6)}:${cleanKey.slice(-4)}` : 'saved'}`
    if (!force && sig === lastFetchSigRef.current) return
    lastFetchSigRef.current = sig

    const seq = ++fetchSeqRef.current
    setFetching(true)
    setFetchInfo({ kind: 'idle' })
    setError('')
    try {
      const r = bridge?.listModels
        ? await setupValue(bridge.listModels({
            protocol,
            url: cleanUrl,
            ...(cleanKey ? { key: cleanKey } : {}),
            ...(allowInsecureHttp ? { allowInsecureHttp: true } : {}),
          }))
        : await hubClient.post<{ models: GatewayModelEntry[] }>('/api/v1/server/chief-model/models', {
            protocol,
            baseUrl: cleanUrl,
            ...(cleanKey ? { apiKey: cleanKey } : {}),
            ...(allowInsecureHttp ? { allowInsecureHttp: true } : {}),
          }, { timeoutMs: 25_000 })
      if (seq !== fetchSeqRef.current) return
      setGatewayModels(r.models)
      setFetchInfo({ kind: 'ok', count: r.models.length })
      const fetchedIds = new Set(r.models.map((m) => m.id))
      const sameGateway =
        (sameGatewayUrl(cleanUrl, lastFetchedUrlRef.current, protocol) && lastFetchedProtoRef.current === protocol)
        || (configured && savedProtocol === protocol && sameGatewayUrl(cleanUrl, savedUrl, protocol))
      const retainedSelected = sameGateway
        ? selectedRef.current
        : selectedRef.current.filter((id) => fetchedIds.has(id))
      lastFetchedUrlRef.current = cleanUrl
      lastFetchedProtoRef.current = protocol
      const picked = pickInitialGatewaySelection(
        r.models,
        presetRef.current,
        retainedSelected,
        primaryRef.current,
      )
      setSelected(picked.selected)
      setPrimaryModel(picked.primary)
    } catch (e) {
      if (seq !== fetchSeqRef.current) return
      const parsed = extractModelGatewayError(e, 'E_MODELS_UNSUPPORTED')
      const base = isApiError(e) && e.message && parsed.code === 'E_MODEL_CONNECTION' ? e.message : errText(t, parsed.code)
      const msg = parsed.detail ? `${base} (${parsed.detail})` : base
      setFetchInfo({ kind: 'fail', reason: msg, code: parsed.code })
    } finally {
      if (seq === fetchSeqRef.current) setFetching(false)
    }
  }, [allowInsecureHttp, bridge, canListModels, configured, key, protocol, savedProtocol, savedUrl, t, url])

  // Auto-fetch supported models once URL + API key are available (or immediately on load for saved gateways).
  useEffect(() => {
    if (!canListModels || !urlValid || !hasKey || busy || (needsHttpConfirm && !allowInsecureHttp)) return
    const timer = window.setTimeout(() => {
      void fetchGatewayModels(false)
    }, canReuseSavedKey && !key.trim() ? 80 : 450)
    return () => window.clearTimeout(timer)
  }, [allowInsecureHttp, canListModels, needsHttpConfirm, urlValid, hasKey, busy, canReuseSavedKey, protocol, url, key, fetchGatewayModels])

  // Only models fetched from the user's gateway or manually entered/saved by the user — never hardcoded presets.
  const catalog = useMemo<ModelRow[]>(() => {
    const seen = new Set<string>()
    const out: ModelRow[] = []
    for (const g of gatewayModels) {
      if (seen.has(g.id)) continue
      seen.add(g.id)
      out.push({ id: g.id, name: g.name, ...(Array.isArray(g.input) && g.input.length > 0 ? { input: g.input } : {}), source: 'gateway' })
    }
    for (const id of customModels) {
      if (seen.has(id)) continue
      seen.add(id)
      out.push({ id, source: 'custom' })
    }
    for (const id of selected) {
      if (seen.has(id)) continue
      seen.add(id)
      out.push({ id, source: 'custom' })
    }
    return out
  }, [gatewayModels, customModels, selected])

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return catalog
    return catalog.filter((m) => m.id.toLowerCase().includes(q) || (m.name && m.name.toLowerCase().includes(q)))
  }, [catalog, search])

  const toggleModel = (id: string) => {
    setResult(null)
    setError('')
    setSelected((prev) => {
      if (prev.includes(id)) {
        const next = prev.filter((x) => x !== id)
        if (primaryModel === id) setPrimaryModel(next[0] ?? '')
        return next
      }
      if (prev.length >= MAX_ENABLED_MODELS) return prev
      const next = [...prev, id]
      if (!primaryModel) setPrimaryModel(id)
      return next
    })
  }

  const removeCustomModel = (id: string) => {
    setResult(null)
    setError('')
    setCustomModels((prev) => prev.filter((x) => x !== id))
    setSelected((prev) => {
      const next = prev.filter((x) => x !== id)
      if (primaryModel === id) setPrimaryModel(next[0] ?? '')
      return next
    })
    setModelCapabilities((prev) => {
      if (!(id in prev)) return prev
      const next = { ...prev }
      delete next[id]
      return next
    })
  }

  const toggleImageSupport = (id: string, gatewayInput?: readonly ModelInputModality[]) => {
    setResult(null)
    setError('')
    setModelCapabilities((prev) => toggleModelImageCapability(id, prev, gatewayInput))
  }

  const makeDefault = (id: string) => {
    setResult(null)
    setPrimaryModel(id)
    setSelected((prev) => (prev.includes(id) ? prev : [id, ...prev].slice(0, MAX_ENABLED_MODELS)))
  }

  const addCustomModel = () => {
    const ids = parseCustomModelIds(customInput)
    if (ids.length === 0) return
    setCustomInput('')
    setResult(null)
    setError('')
    setCustomModels((prev) => [...new Set([...prev, ...ids])])
    setSelected((prev) => [...new Set([...prev, ...ids])].slice(0, MAX_ENABLED_MODELS))
    if (!primaryModel) setPrimaryModel(ids[0])
  }

  const selectAllVisible = () => {
    setResult(null)
    setError('')
    const pool = search.trim()
      ? filtered
      : (filtered.length > MAX_ENABLED_MODELS ? filtered.filter((m) => isLikelyChatModel(m.id)) : filtered)
    const ids = (pool.length > 0 ? pool : filtered).map((m) => m.id).slice(0, MAX_ENABLED_MODELS)
    setSelected(ids)
    if (!primaryModel || !ids.includes(primaryModel)) setPrimaryModel(ids[0] ?? '')
  }

  const clearSelected = () => {
    setResult(null)
    setError('')
    setSelected([])
    setPrimaryModel('')
  }

  const testKeyOnly = async () => {
    if (testingKey || effectiveBusy || !urlValid || !hasKey) return
    const cleanUrl = normGatewayUrl(url, protocol)
    const cleanKey = key.trim()
    const probeModel = primaryModel || selected[0] || parseCustomModelIds(customInput)[0] || catalog[0]?.id || ''
    setTestingKey(true)
    setKeyTestResult(null)
    setKeyTestErrorCode('')
    try {
      const t0 = Date.now()
      if (useRemoteHub) {
        if (probeModel) {
          const r = await hubClient.post<{ ok: true; latencyMs: number; wireApi: string }>('/api/v1/server/chief-model/test', {
            protocol,
            baseUrl: cleanUrl,
            model: probeModel,
            ...(cleanKey ? { apiKey: cleanKey } : {}),
            ...(allowInsecureHttp ? { allowInsecureHttp: true } : {}),
          }, { timeoutMs: 25_000 })
          setKeyTestResult({ ok: true, message: t('settings.model.testOk', { ms: r.latencyMs }) })
        } else {
          const r = await hubClient.post<{ models: GatewayModelEntry[] }>('/api/v1/server/chief-model/models', {
            protocol,
            baseUrl: cleanUrl,
            ...(cleanKey ? { apiKey: cleanKey } : {}),
            ...(allowInsecureHttp ? { allowInsecureHttp: true } : {}),
          }, { timeoutMs: 25_000 })
          setGatewayModels(r.models)
          setKeyTestResult({ ok: true, message: t('settings.model.testOk', { ms: Math.max(1, Date.now() - t0) }) })
        }
      } else if (bridge?.listModels) {
        const r = await setupValue(bridge.listModels({
          protocol,
          url: cleanUrl,
          ...(cleanKey ? { key: cleanKey } : {}),
          ...(allowInsecureHttp ? { allowInsecureHttp: true } : {}),
        }))
        setGatewayModels(r.models)
        setKeyTestResult({ ok: true, message: t('settings.model.testOk', { ms: Math.max(1, Date.now() - t0) }) })
      }
    } catch (e) {
      const parsed = extractModelGatewayError(e, 'E_MODEL_CONNECTION')
      const base = errText(t, parsed.code)
      const msg = parsed.detail
        ? `${base} (${parsed.detail})`
        : (isApiError(e) && e.message && parsed.code === 'E_MODEL_CONNECTION' ? e.message : base)
      setKeyTestErrorCode(parsed.code)
      setKeyTestResult({ ok: false, message: msg })
    } finally {
      setTestingKey(false)
    }
  }

  const resetUnsaved = () => {
    if (!configured) {
      setKey('')
      setCustomInput('')
      setModelCapabilities({})
      setAllowInsecureHttp(false)
      setKeyTestResult(null)
      setKeyTestErrorCode('')
      setError('')
      return
    }
    if (savedProtocol) setProtocol(savedProtocol)
    setUrl(savedUrl)
    setAllowInsecureHttp(isInsecureHttpGatewayUrl(savedUrl))
    setKey('')
    setPrimaryModel(savedPrimaryModel)
    setSelected(savedSelectedModels)
    setModelCapabilities(savedModelCapabilities)
    setCustomInput('')
    setKeyTestResult(null)
    setKeyTestErrorCode('')
    setError('')
    setResult(null)
  }

  const isDirty = useMemo(() => {
    if (key.trim().length > 0 || customInput.trim().length > 0) return true
    if (!configured) return false
    if (savedProtocol && protocol !== savedProtocol) return true
    if (savedUrl && !sameGatewayUrl(url, savedUrl, protocol)) return true
    if (primaryModel !== savedPrimaryModel) return true
    if (selected.length !== savedSelectedModels.length) return true
    if (selected.some((id, idx) => savedSelectedModels[idx] !== id)) return true
    return !sameModelCapabilities(
      pruneCapabilitiesForModels(modelCapabilities, selected),
      pruneCapabilitiesForModels(savedModelCapabilities, savedSelectedModels),
    )
  }, [configured, customInput, key, modelCapabilities, primaryModel, protocol, savedModelCapabilities, savedPrimaryModel, savedProtocol, savedSelectedModels, savedUrl, selected, url])

  const saveAndTest = async () => {
    if (!bridge && !useRemoteHub) return
    const pendingCustom = parseCustomModelIds(customInput)
    let effectiveSelected = selected
    if (pendingCustom.length > 0) {
      effectiveSelected = [...new Set([...selected, ...pendingCustom])].slice(0, MAX_ENABLED_MODELS)
      setCustomModels((prev) => [...new Set([...prev, ...pendingCustom])])
      setSelected(effectiveSelected)
      setCustomInput('')
    }
    const activeDefault = primaryModel && effectiveSelected.includes(primaryModel) ? primaryModel : (effectiveSelected[0] ?? '')
    if (!activeDefault) { setError('E_NEED_MODEL'); return }
    const orderedModels = [activeDefault, ...effectiveSelected.filter((id) => id !== activeDefault)].slice(0, MAX_ENABLED_MODELS)
    const effectiveCapabilities = pruneCapabilitiesForModels(modelCapabilities, orderedModels)
    const cleanUrl = normGatewayUrl(url, protocol)
    setBusy(true); setError(''); setResult(null); setKeyTestResult(null); setKeyTestErrorCode('')
    try {
      if (bridge) {
        const r = await setupValue(bridge.configureModel({
          protocol,
          url: cleanUrl,
          model: activeDefault,
          models: orderedModels,
          modelCapabilities: effectiveCapabilities,
          ...(key.trim() ? { key: key.trim() } : {}),
          ...(allowInsecureHttp ? { allowInsecureHttp: true } : {}),
        }))
        const effectiveUrl = r.url || cleanUrl
        const finalModels = Array.isArray(r.models) && r.models.length ? r.models : orderedModels
        const finalCaps = normalizeModelCapabilitiesMap(r.modelCapabilities ?? effectiveCapabilities)
        invalidateAllCatalogs()
        setPrimaryModel(activeDefault)
        setSavedPrimaryModel(activeDefault)
        setSelected(finalModels)
        setSavedSelectedModels(finalModels)
        setModelCapabilities(finalCaps)
        setSavedModelCapabilities(finalCaps)
        setConfigured(true)
        setSavedProtocol(protocol)
        setUrl(effectiveUrl)
        setSavedUrl(effectiveUrl)
        setAllowInsecureHttp(isInsecureHttpGatewayUrl(effectiveUrl))
        setKey('')
        setResult({ latencyMs: r.latencyMs, count: finalModels.length, model: activeDefault })
        if (r.chiefSync && r.chiefSync.synced === false && r.chiefSync.reason !== 'not_ready') {
          const syncCode = typeof r.chiefSync.error === 'string' && /^E_[A-Z_]+$/.test(r.chiefSync.error)
            ? r.chiefSync.error
            : 'E_NETWORK'
          setError(syncCode)
        }
        setPrefs({ providers: { ...getPrefs().providers, [protocol]: { url: effectiveUrl, keySet: true } } })
        notifyDesktopModelConfigured({ configured: true, model: activeDefault, models: finalModels })
        await onConfigured?.({ latencyMs: r.latencyMs, model: activeDefault, models: finalModels })
      } else if (useRemoteHub) {
        const verified = await hubClient.post<{ ok: true; latencyMs: number; wireApi: 'anthropic-messages' | 'openai-responses' | 'openai-completions'; effectiveUrl: string }>(
          '/api/v1/server/chief-model/test',
          {
            protocol,
            baseUrl: cleanUrl,
            model: activeDefault,
            ...(key.trim() ? { apiKey: key.trim() } : {}),
            ...(allowInsecureHttp ? { allowInsecureHttp: true } : {}),
          },
          { timeoutMs: 25_000 },
        )
        const updated = await hubClient.put<HubChiefModelPublic>('/api/v1/server/chief-model', {
          protocol,
          wireApi: verified.wireApi,
          baseUrl: verified.effectiveUrl || cleanUrl,
          primaryModel: activeDefault,
          models: orderedModels,
          modelCapabilities: effectiveCapabilities,
          ...(key.trim() ? { apiKey: key.trim() } : {}),
        }, { timeoutMs: 25_000 })
        const effectiveUrl = updated.baseUrl || verified.effectiveUrl || cleanUrl
        const finalModels = Array.isArray(updated.models) && updated.models.length ? updated.models : orderedModels
        const finalCaps = normalizeModelCapabilitiesMap(updated.modelCapabilities ?? effectiveCapabilities)
        invalidateAllCatalogs()
        setPrimaryModel(activeDefault)
        setSavedPrimaryModel(activeDefault)
        setSelected(finalModels)
        setSavedSelectedModels(finalModels)
        setModelCapabilities(finalCaps)
        setSavedModelCapabilities(finalCaps)
        setConfigured(true)
        setSavedProtocol(protocol)
        setUrl(effectiveUrl)
        setSavedUrl(effectiveUrl)
        setAllowInsecureHttp(isInsecureHttpGatewayUrl(effectiveUrl))
        setSavedApiKeyHint(updated.apiKeyHint ?? savedApiKeyHint)
        setKey('')
        setResult({ latencyMs: verified.latencyMs, count: finalModels.length, model: activeDefault })
        setPrefs({ providers: { ...getPrefs().providers, [protocol]: { url: effectiveUrl, keySet: true } } })
        await onConfigured?.({ latencyMs: verified.latencyMs, model: activeDefault, models: finalModels })
      }
    } catch (e) {
      const parsed = extractModelGatewayError(e, 'E_MODEL_CONNECTION')
      setError(parsed.code, parsed.detail)
    } finally {
      setBusy(false)
    }
  }

  const canFetch = Boolean(canListModels && urlValid && hasKey && !fetching && !effectiveBusy)
  const canSave = Boolean((bridge || useRemoteHub) && urlValid && hasKey && (selected.length > 0 || parseCustomModelIds(customInput).length > 0) && !effectiveBusy)
  const urlPlaceholder = protocol === 'anthropic' ? 'https://api.anthropic.com' : 'https://api.openai.com/v1'
  const activeSummaryModelId = primaryModel || selected[0] || catalog[0]?.id || ''
  const activeSummaryRow = catalog.find((m) => m.id === activeSummaryModelId)
  const visionChanged = !sameModelCapabilities(
    pruneCapabilitiesForModels(modelCapabilities, selected),
    pruneCapabilitiesForModels(savedModelCapabilities, savedSelectedModels),
  )
  const showHttpConfirm =
    needsHttpConfirm
    || allowInsecureHttp
    || error === 'E_HTTPS_REQUIRED'
    || (fetchInfo.kind === 'fail' && fetchInfo.code === 'E_HTTPS_REQUIRED')
    || keyTestErrorCode === 'E_HTTPS_REQUIRED'

  const renderAllowHttpConfirm = (marginTop?: number) => (
    showHttpConfirm ? (
      <label
        className="server-confirm-check"
        style={marginTop ? { marginTop } : undefined}
        data-testid={`${idPrefix}-allow-http`}
      >
        <input
          id={`${idPrefix}-allow-http`}
          type="checkbox"
          disabled={effectiveBusy}
          checked={allowInsecureHttp}
          onChange={(e) => {
            const checked = e.target.checked
            setAllowInsecureHttp(checked)
            lastFetchSigRef.current = ''
            if (checked) {
              setError('')
              setKeyTestResult(null)
              setKeyTestErrorCode('')
              setFetchInfo((prev) => (prev.kind === 'fail' ? { kind: 'idle' } : prev))
            }
          }}
        />
        <span>{t('first.model.allowHttpConfirm')}</span>
      </label>
    ) : null
  )

  const renderVisionToggle = (modelId: string, gatewayInput?: readonly ModelInputModality[]) => {
    const cap = resolveModelImageCapability(modelId, modelCapabilities, gatewayInput)
    const label = cap.enabled
      ? t(cap.source === 'gateway' ? 'settings.model.vision.gateway' : 'settings.model.vision.on')
      : t('settings.model.vision.off')
    const title = cap.enabled
      ? t(cap.source === 'gateway' ? 'settings.model.vision.tipGateway' : 'settings.model.vision.tipOn')
      : t('settings.model.vision.tipOff')
    const style = cap.enabled
      ? cap.source === 'gateway'
        ? {
            display: 'inline-flex',
            alignItems: 'center',
            gap: 4,
            padding: '2px 7px',
            borderRadius: 999,
            fontSize: 11,
            color: 'var(--ok)',
            background: 'color-mix(in srgb, var(--ok) 12%, var(--surface))',
            border: '1px solid color-mix(in srgb, var(--ok) 30%, var(--line))',
            cursor: 'pointer',
          }
        : {
            display: 'inline-flex',
            alignItems: 'center',
            gap: 4,
            padding: '2px 7px',
            borderRadius: 999,
            fontSize: 11,
            color: 'var(--accent)',
            background: 'color-mix(in srgb, var(--accent) 12%, var(--surface))',
            border: '1px solid color-mix(in srgb, var(--accent) 34%, var(--line))',
            cursor: 'pointer',
          }
      : {
          display: 'inline-flex',
          alignItems: 'center',
          gap: 4,
          padding: '2px 7px',
          borderRadius: 999,
          fontSize: 11,
          color: 'var(--text-2)',
          background: 'transparent',
          border: '1px dashed var(--line)',
          cursor: 'pointer',
        }
    return (
      <button
        type="button"
        disabled={effectiveBusy}
        aria-pressed={cap.enabled}
        aria-label={t('settings.model.vision.aria', { model: modelId })}
        title={title}
        data-testid={`model-vision-toggle-${modelId}`}
        style={style}
        onClick={() => toggleImageSupport(modelId, gatewayInput)}
      >
        <ImageIcon size={11} aria-hidden />
        <span>{label}</span>
      </button>
    )
  }

  if (!bridge && !useRemoteHub) {
    return (
      <div className="settings-banner" data-testid="model-remote-offline">
        <div className="grow stack gap-1">
          <strong>{t('first.model.title')}</strong>
          <p className="settings-hint">{t('settings.model.offlineHint')}</p>
        </div>
        {go && <Button size="sm" icon={Cloud} onClick={() => go('settings', 'server')}>{t('settings.notif.offline.action')}</Button>}
      </div>
    )
  }

  if (minimal) {
    const featuredPresets = GATEWAY_PRESETS.filter((p) => FEATURED_PRESET_IDS.has(p.id))
    const otherPresets = GATEWAY_PRESETS.filter((p) => !FEATURED_PRESET_IDS.has(p.id))
    const otherActive = !FEATURED_PRESET_IDS.has(activePresetId)
    const showEndpointRow = editEndpoint || activePresetId === 'custom'
    const shortUrl = shortEndpointLabel(url)
    const showManualModelFallback = hasKey && urlValid && !fetching && catalog.length === 0 && (fetchInfo.kind !== 'idle' || !canListModels)

    return (
      <div className="model-min-form">
        {/* 1. Single-row featured providers + More popover */}
        <div className="model-min-providers" role="group" aria-label={t('quickApi.provider')}>
          {featuredPresets.map((p) => (
            <button
              key={p.id}
              type="button"
              disabled={effectiveBusy}
              className={cx('model-min-chip', activePresetId === p.id && 'is-on')}
              onClick={() => pickPreset(p)}
            >
              <PresetMark id={p.id} />
              <span>{p.label}</span>
            </button>
          ))}
          <div className="model-min-more-wrap" ref={moreWrapRef}>
            <button
              type="button"
              disabled={effectiveBusy}
              aria-expanded={moreOpen}
              className={cx('model-min-chip', otherActive && 'is-on')}
              onClick={() => setMoreOpen((v) => !v)}
            >
              {otherActive && <PresetMark id={activePresetId} />}
              <span>{otherActive ? (activePresetId === 'custom' ? t('first.minimal.custom') : activePreset.label) : t('first.minimal.more')}</span>
              <ChevronDown size={12} strokeWidth={2} aria-hidden />
            </button>
            {moreOpen && (
              <div className="model-min-popover" role="menu">
                {otherPresets.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    role="menuitemradio"
                    aria-checked={activePresetId === p.id}
                    className={cx('model-min-popover-item', activePresetId === p.id && 'is-on')}
                    onClick={() => pickPreset(p)}
                  >
                    <span className="model-min-popover-left">
                      <PresetMark id={p.id} />
                      <span>{p.id === 'custom' ? t('first.minimal.custom') : p.label}</span>
                    </span>
                    {activePresetId === p.id && <Check size={12} className="model-min-ok-ic" aria-hidden />}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* 2. Progressive endpoint / protocol row (only for Custom or when user clicks Endpoint) */}
        {showEndpointRow && (
          <div className="model-min-endpoint-grid">
            <SelectField
              id={`${idPrefix}-protocol`}
              value={protocol}
              disabled={effectiveBusy}
              ariaLabel={t('first.model.protocol')}
              sheetTitle={t('first.model.protocol')}
              options={[
                { value: 'openai', label: 'OpenAI' },
                { value: 'anthropic', label: 'Anthropic' },
              ]}
              onChange={(v) => switchProtocol(v as ModelInput['protocol'])}
            />
            <input
              id={`${idPrefix}-url`}
              className="input model-min-url-input"
              inputMode="url"
              aria-label={t('settings.prov.url')}
              placeholder={urlPlaceholder}
              value={url}
              disabled={effectiveBusy}
              onChange={(e) => {
                const nextUrl = e.target.value
                setUrl(nextUrl)
                if (!isInsecureHttpGatewayUrl(nextUrl)) setAllowInsecureHttp(false)
                lastFetchSigRef.current = ''
                setResult(null)
                setKeyTestResult(null)
                setKeyTestErrorCode('')
                setError('')
                setFetchInfo({ kind: 'idle' })
                if (lastFetchedUrlRef.current && !sameGatewayUrl(nextUrl, lastFetchedUrlRef.current, protocol)) {
                  setGatewayModels([])
                }
              }}
            />
          </div>
        )}
        {renderAllowHttpConfirm()}

        {/* 3. API Key field + whisper-quiet metadata row */}
        <div className="model-min-key-block">
          <SecretInput
            id={`${idPrefix}-key`}
            inputClassName={cx('model-min-key-input', key && 'has-value')}
            autoComplete="new-password"
            ariaLabel={t('settings.prov.key')}
            placeholder={canReuseSavedKey ? t('first.minimal.keySavedPh') : activePreset.keyPlaceholder}
            value={key}
            disabled={effectiveBusy}
            hasSaved={canReuseSavedKey}
            savedHint={savedApiKeyHint}
            onChange={(nextKey) => {
              setKey(nextKey)
              lastFetchSigRef.current = ''
              setResult(null)
              setKeyTestResult(null)
              setError('')
              if (!editEndpoint && activePresetId !== 'custom') {
                const detected = detectPresetForKeyPrefix(nextKey)
                if (detected && detected.id !== activePresetId) {
                  setProtocol(detected.protocol)
                  setUrl(detected.url)
                  setCustomModels([])
                  setSelected([])
                  setPrimaryModel('')
                  setGatewayModels([])
                  setFetchInfo({ kind: 'idle' })
                }
              }
            }}
            onCompositionStart={(e) => keyImeRef.current.onCompositionStart(e.target)}
            onCompositionEnd={() => keyImeRef.current.onCompositionEnd()}
            onBlur={() => keyImeRef.current.reset()}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !keyImeRef.current.shouldIgnore(e) && !isImeEvent(e) && canSave) {
                e.preventDefault()
                void saveAndTest()
              }
            }}
          />

          <div className="model-min-meta-row">
            <span className="model-min-meta-left">
              <Lock size={11} strokeWidth={1.9} aria-hidden />
              <span>{t('first.minimal.keychain')}</span>
              <span className="model-min-host">{shortUrl || t('first.minimal.endpointUnset')}</span>
            </span>
            {activePresetId !== 'custom' && (
              <button
                type="button"
                className="model-min-link"
                disabled={effectiveBusy}
                onClick={() => setEditEndpoint((v) => !v)}
              >
                {t(editEndpoint ? 'first.minimal.hideEndpoint' : 'first.minimal.editEndpoint')}
              </button>
            )}
          </div>
        </div>

        {/* 4. Progressive Model Disclosure (hidden until Key entered / models loaded) */}
        {fetching && catalog.length === 0 && (
          <div className="model-min-fetching" role="status">
            <Loader2 size={13} className="spin" aria-hidden />
            <span>{t('first.minimal.fetchingModels')}</span>
          </div>
        )}

        {catalog.length > 0 && (
          <div className="model-min-models">
            <div className="model-min-models-head">
              <div className="model-min-models-summary">
                <Check size={13} className="model-min-ok-ic" aria-hidden />
                <code>{primaryModel || selected[0] || catalog[0].id}</code>
                {selected.length > 1 && <span className="model-min-more-count">+{selected.length - 1}</span>}
              </div>
              <button
                type="button"
                className="model-min-link is-strong"
                aria-expanded={modelsOpen}
                onClick={() => setModelsOpen((v) => !v)}
              >
                <span>{t(modelsOpen ? 'first.minimal.hideEndpoint' : 'first.minimal.selectModels')}</span>
                <ChevronDown size={12} className={cx('model-min-chev', modelsOpen && 'is-open')} aria-hidden />
              </button>
            </div>

            {modelsOpen && (
              <div className="model-min-models-body">
                {catalog.length > 6 && (
                  <div className="model-picker-search">
                    <Search size={13} aria-hidden />
                    <input
                      type="search"
                      className="input model-min-search-input"
                      value={search}
                      placeholder={t('first.model.searchPh')}
                      aria-label={t('first.model.searchPh')}
                      onChange={(e) => setSearch(e.target.value)}
                    />
                  </div>
                )}
                <div className="model-min-models-list" role="group" aria-label={t('first.minimal.selectModels')}>
                  {filtered.map((m) => {
                    const isChecked = selected.includes(m.id)
                    const isDefault = isChecked && primaryModel === m.id
                    const limitReached = !isChecked && selected.length >= MAX_ENABLED_MODELS
                    return (
                      <div key={m.id} className={cx('model-min-model-row', isChecked && 'is-on')}>
                        <label className="model-min-model-check">
                          <input
                            type="checkbox"
                            checked={isChecked}
                            disabled={effectiveBusy || limitReached}
                            onChange={() => toggleModel(m.id)}
                          />
                          <code>{m.id}</code>
                        </label>
                        <div className="row gap-1" style={{ flex: 'none', alignItems: 'center' }}>
                          {isChecked && renderVisionToggle(m.id, m.input)}
                          {isChecked && (
                            isDefault ? (
                              <span className="model-min-default-tag">
                                <Star size={10} fill="currentColor" aria-hidden />
                                {t('first.model.defaultBadge')}
                              </span>
                            ) : (
                              <button type="button" className="model-min-link" disabled={effectiveBusy} onClick={() => makeDefault(m.id)}>
                                {t('first.model.defaultBadge')}
                              </button>
                            )
                          )}
                          {m.source === 'custom' && (
                            <button
                              type="button"
                              className="icon-btn"
                              aria-label={t('common.delete')}
                              disabled={effectiveBusy}
                              onClick={() => removeCustomModel(m.id)}
                            >
                              <X size={12} aria-hidden />
                            </button>
                          )}
                        </div>
                      </div>
                    )
                  })}
                  {filtered.length === 0 && <p className="settings-hint" style={{ margin: '4px 6px' }}>{t('first.model.searchEmpty')}</p>}
                </div>

                <div className="model-min-custom-row">
                  <input
                    className="input model-min-custom-input"
                    value={customInput}
                    disabled={effectiveBusy}
                    placeholder={t('first.minimal.modelIdPh')}
                    aria-label={t('first.minimal.modelIdPh')}
                    onChange={(e) => setCustomInput(e.target.value)}
                    onCompositionStart={(e) => customModelImeRef.current.onCompositionStart(e.target)}
                    onCompositionEnd={() => customModelImeRef.current.onCompositionEnd()}
                    onBlur={() => customModelImeRef.current.reset()}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !customModelImeRef.current.shouldIgnore(e) && !isImeEvent(e)) {
                        e.preventDefault()
                        addCustomModel()
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="model-min-add-btn"
                    disabled={effectiveBusy || !customInput.trim()}
                    onClick={addCustomModel}
                  >
                    <Plus size={12} aria-hidden />
                    <span>{t('first.minimal.addShort')}</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        )}

        {showManualModelFallback && (
          <div className="model-min-fallback">
            <div className="model-min-custom-row is-standalone">
              <input
                className="input model-min-custom-input"
                value={customInput}
                disabled={effectiveBusy}
                placeholder={t('first.minimal.modelIdPh')}
                aria-label={t('first.minimal.modelIdPh')}
                onChange={(e) => setCustomInput(e.target.value)}
                onCompositionStart={(e) => customModelImeRef.current.onCompositionStart(e.target)}
                onCompositionEnd={() => customModelImeRef.current.onCompositionEnd()}
                onBlur={() => customModelImeRef.current.reset()}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !customModelImeRef.current.shouldIgnore(e) && !isImeEvent(e)) {
                    e.preventDefault()
                    addCustomModel()
                  }
                }}
              />
              <button
                type="button"
                className="model-min-add-btn"
                disabled={effectiveBusy || !customInput.trim()}
                onClick={addCustomModel}
              >
                <Plus size={12} aria-hidden />
                <span>{t('first.minimal.addShort')}</span>
              </button>
            </div>
          </div>
        )}

        {error && (
          <p className="onb-result is-bad model-min-err" role="alert">
            {error === 'E_SECURE_STORAGE_UNAVAILABLE'
              ? t('first.error.keychain')
              : error === 'E_NEED_MODEL'
                ? t('first.model.needModel')
                : t('first.error', { code: errorDetail ? `${errText(t, error)} — ${errorDetail}` : errText(t, error) })}
          </p>
        )}

        {/* 5. Single Primary CTA + Quiet Skip */}
        <div className="model-min-actions">
          <Button
            variant="primary"
            size="lg"
            block
            className="model-min-submit"
            disabled={!canSave}
            onClick={() => void saveAndTest()}
          >
            {busy ? (
              <>
                <Loader2 size={15} className="spin" aria-hidden />
                <span>{t('first.busy')}</span>
              </>
            ) : (
              <>
                <span>{submitLabel || t('first.minimal.verifyNext')}</span>
                <ArrowRight size={15} aria-hidden />
              </>
            )}
          </Button>
          {onSkip && (
            <button type="button" className="model-min-skip" disabled={effectiveBusy} onClick={onSkip}>
              {skipLabel || t(configured ? 'first.minimal.nextStep' : 'first.minimal.skip')}
            </button>
          )}
        </div>
      </div>
    )
  }

  return (
    <div className="stack gap-3">
      <div className="quick-api-presets" role="group" aria-label={t('quickApi.provider')}>
        {GATEWAY_PRESETS.map((p) => (
          <button
            key={p.id}
            type="button"
            disabled={busy}
            className={cx('quick-api-chip', activePresetId === p.id && 'is-on')}
            onClick={() => pickPreset(p)}
          >
            {p.id === 'custom' ? t('quickApi.custom') : p.label}
          </button>
        ))}
      </div>

      <div className="stack gap-2">
        <label className="field-label" htmlFor={`${idPrefix}-key`}>{t('settings.prov.key')}</label>
        <SecretInput
          id={`${idPrefix}-key`}
          testId={`${idPrefix}-secret`}
          autoComplete="new-password"
          placeholder={canReuseSavedKey ? t('first.model.keyReuse') : t('settings.prov.key.placeholder')}
          value={key}
          disabled={busy}
          hasSaved={canReuseSavedKey}
          savedHint={savedApiKeyHint}
          onChange={(nextVal) => {
            setKey(nextVal)
            lastFetchSigRef.current = ''
            setResult(null)
            setKeyTestResult(null)
          }}
          onTest={urlValid && hasKey ? () => void testKeyOnly() : undefined}
          testing={testingKey}
          testLabel={t('settings.model.testBtn')}
          testResult={keyTestResult}
        />
      </div>

      {/* Model selection catalog: compact summary line by default, expands on click */}
      <div className="model-picker">
        <div className="row between gap-2 wrap" style={{ alignItems: 'center' }}>
          <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
            {catalog.length > 0 ? (
              <>
                <Check size={13} className="model-min-ok-ic" aria-hidden />
                <code>{activeSummaryModelId}</code>
                {selected.length > 0 && <Pill>{t('first.model.selectedCount', { n: selected.length })}</Pill>}
                {activeSummaryModelId && renderVisionToggle(activeSummaryModelId, activeSummaryRow?.input)}
              </>
            ) : (
              <span className="field-label" style={{ margin: 0 }}>{t('first.model.selectTitle')}</span>
            )}
          </div>
          <div className="row gap-1 wrap" style={{ alignItems: 'center' }}>
            {canListModels && (
              <Button size="sm" variant="ghost" icon={fetching ? Loader2 : CloudDownload} disabled={!canFetch} onClick={() => void fetchGatewayModels(true)}>
                {fetching ? t('first.model.fetching') : t('first.model.fetch')}
              </Button>
            )}
            <button
              type="button"
              className="model-min-link is-strong"
              aria-expanded={modelsOpen}
              onClick={() => setModelsOpen((v) => !v)}
            >
              <span>{t(modelsOpen ? 'botExecPicker.collapse' : 'botExecPicker.change')}</span>
              <ChevronDown size={12} className={cx('model-min-chev', modelsOpen && 'is-open')} aria-hidden />
            </button>
          </div>
        </div>

        {fetching && catalog.length === 0 && (
          <p className="model-picker-status" role="status">
            <Loader2 size={14} className="spin" aria-hidden />
            {t('first.model.autoFetching')}
          </p>
        )}
        {fetchInfo.kind === 'fail' && (
          <p className="model-picker-status" role="status">{t('first.model.fetchFailed', { reason: fetchInfo.reason })}</p>
        )}
        {!modelsOpen && visionChanged && (
          <p className="settings-hint" style={{ margin: 0 }}>{t('settings.model.vision.hint')}</p>
        )}

        {(modelsOpen || catalog.length === 0) && (
          <>
            {catalog.length > 1 && (
              <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                <button type="button" className="model-picker-setdef" disabled={busy} onClick={selectAllVisible}>
                  {t('first.model.selectAll')}
                </button>
                {selected.length > 0 && (
                  <button type="button" className="model-picker-setdef" disabled={busy} onClick={clearSelected}>
                    {t('first.model.clearAll')}
                  </button>
                )}
              </div>
            )}

            {catalog.length > 6 && (
              <div className="model-picker-search">
                <Search size={14} aria-hidden />
                <input
                  type="search"
                  className="input"
                  value={search}
                  placeholder={t('first.model.searchPh')}
                  aria-label={t('first.model.searchPh')}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </div>
            )}

            {catalog.length > 0 && (
              <div className="model-picker-list" role="group" aria-label={t('first.model.selectTitle')}>
                {filtered.map((m) => {
                  const isChecked = selected.includes(m.id)
                  const isDefault = isChecked && primaryModel === m.id
                  const limitReached = !isChecked && selected.length >= MAX_ENABLED_MODELS
                  return (
                    <div key={m.id} className={cx('model-picker-row', isChecked && 'is-on')}>
                      <label className="model-picker-check grow">
                        <input
                          type="checkbox"
                          checked={isChecked}
                          disabled={busy || limitReached}
                          onChange={() => toggleModel(m.id)}
                        />
                        <span className="model-picker-meta">
                          <span className="model-picker-id">
                            <code>{m.id}</code>
                          </span>
                          {m.name && m.name !== m.id && <span className="settings-hint">{m.name}</span>}
                        </span>
                      </label>
                      <div className="row gap-1" style={{ flex: 'none', alignItems: 'center' }}>
                        {isChecked && renderVisionToggle(m.id, m.input)}
                        {isChecked && (
                          isDefault ? (
                            <span className="model-picker-default">
                              <Star size={12} fill="currentColor" aria-hidden />{t('first.model.defaultBadge')}
                            </span>
                          ) : (
                            <button type="button" className="model-picker-setdef" disabled={busy} onClick={() => makeDefault(m.id)}>
                              {t('first.model.setDefault')}
                            </button>
                          )
                        )}
                        {m.source === 'custom' && (
                          <button
                            type="button"
                            className="icon-btn"
                            aria-label={t('common.delete')}
                            title={t('common.delete')}
                            disabled={busy}
                            onClick={() => removeCustomModel(m.id)}
                          >
                            <X size={13} aria-hidden />
                          </button>
                        )}
                      </div>
                    </div>
                  )
                })}
                {filtered.length === 0 && <p className="settings-hint" style={{ padding: '8px 4px' }}>{t('first.model.searchEmpty')}</p>}
              </div>
            )}

            {catalog.length > 0 && (
              <p className="settings-hint" style={{ margin: 0 }}>{t('settings.model.vision.hint')}</p>
            )}

            <div className="model-picker-custom">
              <input
                className="input grow"
                value={customInput}
                disabled={busy}
                placeholder={t('first.model.customPh')}
                aria-label={t('first.model.customPh')}
                onChange={(e) => setCustomInput(e.target.value)}
                onCompositionStart={(e) => customModelImeRef.current.onCompositionStart(e.target)}
                onCompositionEnd={() => customModelImeRef.current.onCompositionEnd()}
                onBlur={() => customModelImeRef.current.reset()}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !customModelImeRef.current.shouldIgnore(e) && !isImeEvent(e)) {
                    e.preventDefault()
                    addCustomModel()
                  }
                }}
              />
              <Button size="sm" variant="secondary" icon={Plus} disabled={busy || !customInput.trim()} onClick={addCustomModel}>
                {t('first.model.addCustom')}
              </Button>
            </div>
          </>
        )}
      </div>

      {/* Progressive Gateway Protocol & Base URL (shown automatically for Custom preset, or on click) */}
      <div>
        {activePresetId !== 'custom' && (
          <button
            type="button"
            className="model-min-link"
            aria-expanded={editEndpoint}
            disabled={busy}
            onClick={() => setEditEndpoint((v) => !v)}
          >
            <ChevronDown size={12} className={cx('model-min-chev', editEndpoint && 'is-open')} aria-hidden />
            <span>{t('settings.model.gatewayAdvFold')}</span>
          </button>
        )}
        {(activePresetId === 'custom' || editEndpoint) && (
          <div className="model-cfg-grid" style={{ marginTop: 8 }}>
            <div>
              <label className="field-label" htmlFor={`${idPrefix}-protocol`}>{t('first.model.protocol')}</label>
              <SelectField
                id={`${idPrefix}-protocol`}
                value={protocol}
                disabled={busy}
                ariaLabel={t('first.model.protocol')}
                sheetTitle={t('first.model.protocol')}
                options={[
                  { value: 'anthropic', label: 'Anthropic (Claude)' },
                  { value: 'openai', label: 'OpenAI Compatible' },
                ]}
                onChange={(v) => switchProtocol(v as ModelInput['protocol'])}
              />
            </div>
            <div>
              <label className="field-label" htmlFor={`${idPrefix}-url`}>{t('settings.prov.url')}</label>
              <input
                id={`${idPrefix}-url`}
                className="input"
                inputMode="url"
                placeholder={urlPlaceholder}
                value={url}
                disabled={busy}
                onChange={(e) => {
                  const nextUrl = e.target.value
                  setUrl(nextUrl)
                  if (!isInsecureHttpGatewayUrl(nextUrl)) setAllowInsecureHttp(false)
                  lastFetchSigRef.current = ''
                  setResult(null)
                  setKeyTestResult(null)
                  setKeyTestErrorCode('')
                  setError('')
                  setFetchInfo({ kind: 'idle' })
                  if (lastFetchedUrlRef.current && !sameGatewayUrl(nextUrl, lastFetchedUrlRef.current, protocol)) {
                    setGatewayModels([])
                  }
                }}
              />
            </div>
          </div>
        )}
        {renderAllowHttpConfirm(8)}
      </div>

      <div className="row gap-2 wrap between" style={{ alignItems: 'center' }}>
        <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
          {isDirty && <Pill tone="warn">{t('settings.model.dirtyBadge')}</Pill>}
        </div>
        <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
          {isDirty && (
            <Button size="sm" variant="ghost" icon={RotateCcw} disabled={busy} onClick={resetUnsaved}>
              {t('settings.model.resetBtn')}
            </Button>
          )}
          <Button variant={submitVariant} disabled={!canSave} onClick={() => void saveAndTest()}>
            {t(busy ? 'first.busy' : 'first.model.test')}
          </Button>
        </div>
      </div>

      {result && (
        <p className="onb-result is-ok" role="status">
          <Check size={15} aria-hidden />
          {t('first.model.okCount', { n: result.latencyMs, m: result.count, model: result.model })}
        </p>
      )}
      {error && (
        <p className="onb-result is-bad" role="alert">
          {error === 'E_SECURE_STORAGE_UNAVAILABLE'
            ? t('first.error.keychain')
            : error === 'E_NEED_MODEL'
              ? t('first.model.needModel')
              : t('first.error', { code: errorDetail ? `${errText(t, error)} — ${errorDetail}` : errText(t, error) })}
        </p>
      )}
    </div>
  )
}

export function ModelConfiguration({ go, onConfigured }: { go?: PageProps['go']; onConfigured?: () => void } = {}) {
  const t = useT()
  const bridge = window.aaSetup
  const liveOn = useLiveMode()
  const [configured, setConfigured] = useState(false)
  const isRemote = !bridge && liveOn

  return (
    <Card className="settings-card" data-testid="model-config-card">
      <div className="stack gap-3">
        <div className="row between gap-2 wrap" style={{ alignItems: 'center' }}>
          <h3>{t('first.model.title')}</h3>
          {(bridge || isRemote) && (
            <Pill tone={configured ? 'ok' : undefined} data-testid="model-storage-mode">
              {t(configured ? 'settings.prov.status.ok' : 'settings.prov.key.unset')}
            </Pill>
          )}
        </div>
        <div className={bridge || isRemote ? 'settings-panel' : undefined}>
          <ModelApiForm
            idPrefix="settings-api"
            go={go}
            onStatusLoaded={(s) => setConfigured(s.configured)}
            onConfigured={() => {
              setConfigured(true)
              onConfigured?.()
            }}
          />
        </div>
      </div>
    </Card>
  )
}
