/**
 * Inline Model API setup modal triggered right before launching the Setup Agent:
 * - Never forces navigating away to another onboarding step.
 * - Saves with `skipAutoLocal: true` so remote-server users never boot local PostgreSQL.
 * - Automatically fetches the real supported model list from ANY OpenAI/Anthropic-compatible gateway
 *   as soon as the endpoint + API key are entered, letting the user multi-select enabled models and pick
 *   a default (which syncs cleanly to both the Setup Agent and the 24/7 Chief).
 * - Offers a one-click bypass when an already-logged-in local Claude Code or Codex CLI is detected.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ArrowLeft, CloudDownload, KeyRound, Loader2, Sparkles, Star, Terminal } from 'lucide-react'
import { AiMark, Check, Plus, Search, X } from '../../ui/icons'
import { Button, Pill, SecretInput, cx } from '../../ui'
import { createImeGuard, isImeEvent } from '../../ui/ime'
import { useT } from '../../lib/i18n'
import { notifyDesktopModelConfigured, setupValue, type GatewayModelEntry, type ModelInput, type ScanAgent } from '../../lib/setup'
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
  type GatewayPreset,
} from './modelGateways'
import './settings.css'

export interface QuickApiModalProps {
  open: boolean
  onBack?: () => void
  onClose: () => void
  onReadyApi: (info: { model: string; models: string[]; latencyMs: number }) => void
  onUseLocalCli?: (cliId: 'claude' | 'codex') => void
  title?: string
  subtitle?: string
  submitLabel?: string
}

type ModelRow = { id: string; name?: string; source: 'gateway' | 'custom' }

export function QuickApiModal({ open, onBack, onClose, onReadyApi, onUseLocalCli, title, subtitle, submitLabel }: QuickApiModalProps) {
  const t = useT()
  const bridge = window.aaSetup
  const [presetId, setPresetId] = useState<string>('deepseek')
  const [protocol, setProtocol] = useState<ModelInput['protocol']>(GATEWAY_PRESETS[0].protocol)
  const [url, setUrl] = useState(GATEWAY_PRESETS[0].url)
  const [savedUrl, setSavedUrl] = useState('')
  const [configured, setConfigured] = useState(false)
  const [allowInsecureHttp, setAllowInsecureHttp] = useState(false)
  const [key, setKey] = useState('')

  const [gatewayModels, setGatewayModels] = useState<GatewayModelEntry[]>([])
  const [customModels, setCustomModels] = useState<string[]>([])
  const [selected, setSelected] = useState<string[]>([])
  const [primaryModel, setPrimaryModel] = useState<string>('')
  const [customInput, setCustomInput] = useState('')
  const [search, setSearch] = useState('')

  const [fetching, setFetching] = useState(false)
  const [fetchInfo, setFetchInfo] = useState<
    { kind: 'idle' } | { kind: 'ok'; count: number } | { kind: 'fail'; reason: string; code?: string }
  >({ kind: 'idle' })
  const [busy, setBusy] = useState(false)
  const [errorState, setErrorState] = useState<{ code: string; detail: string }>({ code: '', detail: '' })
  const error = errorState.code
  const errorDetail = errorState.detail
  const setError = useCallback((code: string, detail = '') => setErrorState({ code, detail }), [])
  const [readyClis, setReadyClis] = useState<ScanAgent[]>([])

  const fetchSeqRef = useRef(0)
  const lastFetchSigRef = useRef('')
  const lastFetchedUrlRef = useRef('')
  const keyImeRef = useRef(createImeGuard())
  const customImeRef = useRef(createImeGuard())
  const selectedRef = useRef(selected)
  selectedRef.current = selected
  const primaryRef = useRef(primaryModel)
  primaryRef.current = primaryModel
  const presetRef = useRef(presetId)
  presetRef.current = presetId

  useEffect(() => {
    if (!open) {
      fetchSeqRef.current += 1
      lastFetchSigRef.current = ''
      keyImeRef.current.reset()
      customImeRef.current.reset()
      setKey('')
      setAllowInsecureHttp(false)
      setError('')
      setFetching(false)
      setFetchInfo({ kind: 'idle' })
      setSearch('')
      setCustomInput('')
      return
    }
    if (!bridge) return
    let live = true
    lastFetchSigRef.current = ''
    const applyScannedAgents = (list: ScanAgent[]) => {
      if (!live) return
      const ready = list.filter(
        (a) => (a.id === 'claude' || a.id === 'codex') && a.installed && a.readiness === 'ready',
      )
      setReadyClis(ready)
    }
    const setupExt = bridge as typeof bridge & {
      onAgentsUpdated?: (cb: (evt: { agents?: ScanAgent[]; scannedAt?: number | null; scanning?: boolean }) => void) => () => void
    }
    const unsubAgents = onUseLocalCli
      ? setupExt.onAgentsUpdated?.((evt) => {
          if (Array.isArray(evt?.agents)) applyScannedAgents(evt.agents)
        })
      : undefined
    if (onUseLocalCli) {
      void setupValue(bridge.scanAgents())
        .then(applyScannedAgents)
        .catch(() => undefined)
    }
    void setupValue(bridge.status())
      .then((s) => {
        if (!live) return
        if (Array.isArray(s.agents) && s.agents.length > 0) {
          applyScannedAgents(s.agents)
        }
        if (s.model?.configured) {
          const nextProto: ModelInput['protocol'] = s.model.protocol === 'anthropic' ? 'anthropic' : 'openai'
          const savedModels = Array.isArray(s.model.models) && s.model.models.length
            ? s.model.models
            : [s.model.model]
          setConfigured(true)
          setProtocol(nextProto)
          setUrl(s.model.url)
          setSavedUrl(s.model.url)
          setAllowInsecureHttp(isInsecureHttpGatewayUrl(s.model.url))
          setPresetId(detectPresetForUrl(s.model.url, nextProto))
          setPrimaryModel(s.model.model)
          setSelected(savedModels.slice(0, MAX_ENABLED_MODELS))
          setCustomModels(savedModels.slice(0, MAX_ENABLED_MODELS))
        }
      })
      .catch(() => undefined)
    return () => { live = false; unsubAgents?.() }
  }, [open, bridge])

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (
        e.key === 'Escape'
        && !e.isComposing
        && !isImeEvent(e)
        && !keyImeRef.current.shouldIgnore(e)
        && !customImeRef.current.shouldIgnore(e)
        && !busy
      ) {
        e.stopImmediatePropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [open, busy, onClose])

  const canReuseSavedKey = configured && savedUrl !== '' && normGatewayUrl(url, protocol) === normGatewayUrl(savedUrl, protocol)
  const hasKey = key.trim().length >= 8 || canReuseSavedKey
  const urlValid = isValidGatewayUrl(url)
  const needsHttpConfirm = isInsecureHttpGatewayUrl(url)

  const runFetchModels = useCallback(async (force = false) => {
    if (!bridge?.listModels) {
      if (force) setFetchInfo({ kind: 'fail', reason: errText(t, 'E_MODELS_UNSUPPORTED') })
      return
    }
    const cleanUrl = normGatewayUrl(url, protocol)
    const cleanKey = key.trim()
    const reuse = configured && savedUrl !== '' && cleanUrl === normGatewayUrl(savedUrl, protocol)
    if (!isValidGatewayUrl(cleanUrl) || (cleanKey.length < 8 && !reuse)) return
    const sig = `${protocol}|${cleanUrl}|${allowInsecureHttp ? 'http1' : 'http0'}|${cleanKey ? `k:${cleanKey.length}:${cleanKey.slice(0, 6)}:${cleanKey.slice(-4)}` : 'saved'}`
    if (!force && sig === lastFetchSigRef.current) return
    lastFetchSigRef.current = sig

    const seq = ++fetchSeqRef.current
    setFetching(true)
    setFetchInfo({ kind: 'idle' })
    setError('')
    try {
      const r = await setupValue(bridge.listModels({
        protocol,
        url: cleanUrl,
        ...(cleanKey ? { key: cleanKey } : {}),
        ...(allowInsecureHttp ? { allowInsecureHttp: true } : {}),
      }))
      if (seq !== fetchSeqRef.current) return
      setGatewayModels(r.models)
      setFetchInfo({ kind: 'ok', count: r.models.length })
      const fetchedIds = new Set(r.models.map((m) => m.id))
      const sameGateway = cleanUrl === lastFetchedUrlRef.current || (configured && cleanUrl === normGatewayUrl(savedUrl, protocol))
      const retainedSelected = sameGateway
        ? selectedRef.current
        : selectedRef.current.filter((id) => fetchedIds.has(id))
      lastFetchedUrlRef.current = cleanUrl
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
      const base = errText(t, parsed.code)
      setFetchInfo({ kind: 'fail', reason: parsed.detail ? `${base} (${parsed.detail})` : base, code: parsed.code })
    } finally {
      if (seq === fetchSeqRef.current) setFetching(false)
    }
  }, [allowInsecureHttp, bridge, configured, key, protocol, savedUrl, t, url])

  // Auto-fetch supported models whenever the user has a valid gateway URL + API key.
  useEffect(() => {
    if (!open || !bridge?.listModels || !urlValid || !hasKey || busy || (needsHttpConfirm && !allowInsecureHttp)) return
    const timer = window.setTimeout(() => {
      void runFetchModels(false)
    }, 450)
    return () => window.clearTimeout(timer)
  }, [allowInsecureHttp, open, bridge, needsHttpConfirm, urlValid, hasKey, busy, protocol, url, key, runFetchModels])

  const catalog = useMemo<ModelRow[]>(() => {
    const seen = new Set<string>()
    const out: ModelRow[] = []
    for (const g of gatewayModels) {
      if (seen.has(g.id)) continue
      seen.add(g.id)
      out.push({ id: g.id, name: g.name, source: 'gateway' })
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

  if (!open) return null

  const resetCatalogForGatewaySwitch = () => {
    fetchSeqRef.current += 1
    lastFetchSigRef.current = ''
    lastFetchedUrlRef.current = ''
    setFetching(false)
    setGatewayModels([])
    setCustomModels([])
    setSelected([])
    setPrimaryModel('')
    setSearch('')
    setFetchInfo({ kind: 'idle' })
    setError('')
  }

  const selectPreset = (p: GatewayPreset) => {
    const changingGateway = p.id !== presetId || normGatewayUrl(p.url) !== normGatewayUrl(url) || p.protocol !== protocol
    setPresetId(p.id)
    setProtocol(p.protocol)
    setUrl(p.url)
    setAllowInsecureHttp(isInsecureHttpGatewayUrl(p.url))
    if (changingGateway) resetCatalogForGatewaySwitch()
  }

  const toggleModel = (id: string) => {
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
    setError('')
    setCustomModels((prev) => prev.filter((x) => x !== id))
    setSelected((prev) => {
      const next = prev.filter((x) => x !== id)
      if (primaryModel === id) setPrimaryModel(next[0] ?? '')
      return next
    })
  }

  const makeDefault = (id: string) => {
    setError('')
    setPrimaryModel(id)
    setSelected((prev) => {
      if (prev.includes(id)) return prev
      return [id, ...prev].slice(0, MAX_ENABLED_MODELS)
    })
  }

  const addCustomModel = () => {
    const ids = parseCustomModelIds(customInput)
    if (ids.length === 0) return
    setCustomInput('')
    setError('')
    setCustomModels((prev) => [...new Set([...prev, ...ids])])
    setSelected((prev) => [...new Set([...prev, ...ids])].slice(0, MAX_ENABLED_MODELS))
    if (!primaryModel) setPrimaryModel(ids[0])
  }

  const selectAllVisible = () => {
    setError('')
    const pool = search.trim()
      ? filtered
      : (filtered.length > MAX_ENABLED_MODELS ? filtered.filter((m) => isLikelyChatModel(m.id)) : filtered)
    const ids = (pool.length > 0 ? pool : filtered).map((m) => m.id).slice(0, MAX_ENABLED_MODELS)
    setSelected(ids)
    if (!primaryModel || !ids.includes(primaryModel)) setPrimaryModel(ids[0] ?? '')
  }

  const clearSelected = () => {
    setError('')
    setSelected([])
    setPrimaryModel('')
  }

  const submit = async () => {
    if (!bridge || busy) return
    const cleanUrl = normGatewayUrl(url, protocol)
    const cleanKey = key.trim()
    const pendingCustom = parseCustomModelIds(customInput)
    let effectiveSelected = selected
    if (pendingCustom.length > 0) {
      effectiveSelected = [...new Set([...selected, ...pendingCustom])].slice(0, MAX_ENABLED_MODELS)
      setCustomModels((prev) => [...new Set([...prev, ...pendingCustom])])
      setSelected(effectiveSelected)
      setCustomInput('')
    }
    const activeDefault = primaryModel && effectiveSelected.includes(primaryModel)
      ? primaryModel
      : (effectiveSelected[0] ?? '')
    if (!cleanUrl || !hasKey) {
      setError('E_VALIDATION')
      return
    }
    if (!activeDefault) {
      setError('E_NEED_MODEL')
      return
    }
    const orderedModels = [activeDefault, ...effectiveSelected.filter((id) => id !== activeDefault)].slice(0, MAX_ENABLED_MODELS)
    setBusy(true)
    setError('')
    try {
      const r = await setupValue(bridge.configureModel({
        protocol,
        url: cleanUrl,
        ...(cleanKey ? { key: cleanKey } : {}),
        model: activeDefault,
        models: orderedModels,
        skipAutoLocal: true,
        ...(allowInsecureHttp ? { allowInsecureHttp: true } : {}),
      }))
      const effectiveUrl = r.url || cleanUrl
      const finalModels = Array.isArray(r.models) && r.models.length ? r.models : orderedModels
      invalidateAllCatalogs()
      setPrefs({
        providers: { ...getPrefs().providers, [protocol]: { url: effectiveUrl, keySet: true } },
        setup: { ...getPrefs().setup, modelDeferred: false },
      })
      setKey('')
      setConfigured(true)
      setSavedUrl(effectiveUrl)
      setAllowInsecureHttp(isInsecureHttpGatewayUrl(effectiveUrl))
      notifyDesktopModelConfigured({ configured: true, model: activeDefault, models: finalModels })
      onReadyApi({ model: activeDefault, models: finalModels, latencyMs: r.latencyMs })
    } catch (e) {
      const parsed = extractModelGatewayError(e, 'E_MODEL_CONNECTION')
      setError(parsed.code, parsed.detail)
    } finally {
      setBusy(false)
    }
  }

  const activePreset = GATEWAY_PRESETS.find((p) => p.id === presetId) ?? GATEWAY_PRESETS[GATEWAY_PRESETS.length - 1]
  const showHttpConfirm =
    needsHttpConfirm
    || allowInsecureHttp
    || error === 'E_HTTPS_REQUIRED'
    || (fetchInfo.kind === 'fail' && fetchInfo.code === 'E_HTTPS_REQUIRED')
  const canFetch = Boolean(bridge?.listModels && urlValid && hasKey && !fetching && !busy)
  const canSubmit = Boolean(
    bridge && urlValid && hasKey && (selected.length > 0 || parseCustomModelIds(customInput).length > 0) && !busy,
  )

  const modalTitle = title ?? t('quickApi.title')
  const modalSub = subtitle ?? t('quickApi.sub')
  const modalSubmit = submitLabel ?? t('quickApi.submit')

  const modal = (
    <div
      className="setup-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={modalTitle}
      onMouseDown={(e) => { if (e.target === e.currentTarget && !busy) onClose() }}
    >
      <div className="setup-modal-card is-quick-api">
        <header className="setup-modal-head">
          <div className="row gap-2 grow" style={{ alignItems: 'center', minWidth: 0 }}>
            {onBack && (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                icon={ArrowLeft}
                className="setup-modal-back"
                data-testid="quick-api-back-btn"
                disabled={busy}
                onClick={onBack}
              >
                {t('common.back')}
              </Button>
            )}
            <span className="agent-setup-hero-mark" aria-hidden><AiMark size={16} strokeWidth={2} /></span>
            <div className="stack" style={{ minWidth: 0 }}>
              <strong className="clamp-1">{modalTitle}</strong>
              {subtitle && <span className="settings-hint">{modalSub}</span>}
            </div>
          </div>
          <button type="button" className="icon-btn" aria-label={t('common.close')} onClick={onClose} disabled={busy}>
            <X size={16} aria-hidden />
          </button>
        </header>

        <div className="setup-modal-body stack gap-3">
          <div className="stack gap-2">
            <span className="field-label" style={{ margin: 0 }}>{t('quickApi.provider')}</span>
            <div className="quick-api-presets" role="group" aria-label={t('quickApi.provider')}>
              {GATEWAY_PRESETS.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  disabled={busy}
                  className={cx('quick-api-chip', presetId === p.id && 'is-on')}
                  onClick={() => selectPreset(p)}
                >
                  {p.id === 'custom' ? t('quickApi.custom') : p.label}
                </button>
              ))}
            </div>
          </div>

          {presetId === 'custom' ? (
            <div className="quick-api-row">
              <div className="stack gap-1">
                <label className="field-label" htmlFor="quick-api-proto" style={{ margin: 0 }}>{t('first.model.protocol')}</label>
                <select
                  id="quick-api-proto"
                  className="input"
                  disabled={busy}
                  value={protocol}
                  onChange={(e) => {
                    const next = e.target.value as ModelInput['protocol']
                    setProtocol(next)
                    resetCatalogForGatewaySwitch()
                  }}
                >
                  <option value="openai">OpenAI Compatible</option>
                  <option value="anthropic">Anthropic</option>
                </select>
              </div>
              <div className="stack gap-1 grow">
                <label className="field-label" htmlFor="quick-api-url" style={{ margin: 0 }}>{t('settings.prov.url')}</label>
                <input
                  id="quick-api-url"
                  className="input"
                  inputMode="url"
                  disabled={busy}
                  value={url}
                  placeholder={protocol === 'anthropic' ? 'https://api.anthropic.com' : 'https://api.openai.com/v1'}
                  onChange={(e) => {
                    const nextUrl = e.target.value
                    setUrl(nextUrl)
                    if (!isInsecureHttpGatewayUrl(nextUrl)) setAllowInsecureHttp(false)
                    lastFetchSigRef.current = ''
                    setFetchInfo({ kind: 'idle' })
                    setError('')
                  }}
                />
              </div>
            </div>
          ) : (
            <p className="settings-hint" style={{ margin: 0 }}>
              {t('quickApi.endpointHint', { url })}
            </p>
          )}

          {showHttpConfirm && (
            <label className="server-confirm-check" data-testid="quick-api-allow-http">
              <input
                id="quick-api-allow-http"
                type="checkbox"
                disabled={busy}
                checked={allowInsecureHttp}
                onChange={(e) => {
                  const checked = e.target.checked
                  setAllowInsecureHttp(checked)
                  lastFetchSigRef.current = ''
                  if (checked) {
                    setError('')
                    setFetchInfo((prev) => (prev.kind === 'fail' ? { kind: 'idle' } : prev))
                  }
                }}
              />
              <span>{t('first.model.allowHttpConfirm')}</span>
            </label>
          )}

          <div className="stack gap-2">
            <label className="field-label" htmlFor="quick-api-key" style={{ margin: 0 }}>
              <KeyRound size={12} style={{ verticalAlign: '-1px', marginRight: 4 }} aria-hidden />
              {t('settings.prov.key')}
            </label>
            <SecretInput
              id="quick-api-key"
              autoComplete="new-password"
              autoFocus
              disabled={busy}
              value={key}
              hasSaved={canReuseSavedKey}
              placeholder={canReuseSavedKey ? t('first.model.keyReuse') : activePreset.keyPlaceholder}
              onChange={(val) => {
                setKey(val)
                lastFetchSigRef.current = ''
                setError('')
              }}
              onCompositionStart={(e) => keyImeRef.current.onCompositionStart(e.target)}
              onCompositionEnd={() => keyImeRef.current.onCompositionEnd()}
              onBlur={() => keyImeRef.current.reset()}
              onKeyDown={(e) => { if (e.key === 'Enter' && !keyImeRef.current.shouldIgnore(e) && !isImeEvent(e) && canSubmit) void submit() }}
            />
          </div>

          {/* Real gateway model picker: auto-fetched once URL + API key are provided */}
          <div className="model-picker is-compact">
            <div className="stack gap-1">
              <div className="row between gap-2 wrap" style={{ alignItems: 'center' }}>
                <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                  <strong className="field-label" style={{ margin: 0 }}>{t('first.model.selectTitle')}</strong>
                  {selected.length > 0 && <Pill tone="accent">{t('first.model.selectedCount', { n: selected.length })}</Pill>}
                </div>
                <div className="row gap-1 wrap" style={{ alignItems: 'center' }}>
                  {catalog.length > 1 && (
                    <>
                      <button type="button" className="model-picker-setdef" disabled={busy} onClick={selectAllVisible}>
                        {t('first.model.selectAll')}
                      </button>
                      {selected.length > 0 && (
                        <button type="button" className="model-picker-setdef" disabled={busy} onClick={clearSelected}>
                          {t('first.model.clearAll')}
                        </button>
                      )}
                    </>
                  )}
                  {bridge?.listModels && (
                    <Button
                      size="sm"
                      variant="secondary"
                      icon={fetching ? Loader2 : CloudDownload}
                      disabled={!canFetch}
                      onClick={() => void runFetchModels(true)}
                    >
                      {fetching ? t('first.model.fetching') : t('first.model.fetch')}
                    </Button>
                  )}
                </div>
              </div>
              <p className="settings-hint" style={{ margin: 0 }}>{t('quickApi.modelsSub')}</p>
            </div>

            {fetching && catalog.length === 0 && (
              <p className="model-picker-status" role="status">
                <Loader2 size={14} className="spin" aria-hidden />
                {t('first.model.autoFetching')}
              </p>
            )}
            {fetchInfo.kind === 'ok' && (
              <p className="model-picker-status is-ok" role="status">
                <Check size={14} aria-hidden />
                {t('first.model.fetched', { n: fetchInfo.count })}
              </p>
            )}
            {fetchInfo.kind === 'fail' && (
              <p className="model-picker-status" role="status">
                {t('first.model.fetchFailed', { reason: fetchInfo.reason })}
              </p>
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

            {catalog.length === 0 ? (
              !fetching && (
                <div className="model-picker-empty">
                  <p className="settings-hint">{t('quickApi.emptyModels')}</p>
                </div>
              )
            ) : (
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
                            <span className={cx('model-picker-tag', `is-${m.source}`)}>{t(`first.model.tag.${m.source}`)}</span>
                          </span>
                          {m.name && m.name !== m.id && <span className="settings-hint">{m.name}</span>}
                        </span>
                      </label>
                      <div className="row gap-1" style={{ flex: 'none' }}>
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

            <div className="model-picker-custom">
              <input
                className="input grow"
                value={customInput}
                disabled={busy}
                placeholder={t('first.model.customPh')}
                aria-label={t('first.model.customPh')}
                onChange={(e) => { setCustomInput(e.target.value); setError('') }}
                onCompositionStart={(e) => customImeRef.current.onCompositionStart(e.target)}
                onCompositionEnd={() => customImeRef.current.onCompositionEnd()}
                onBlur={() => customImeRef.current.reset()}
                onKeyDown={(e) => { if (e.key === 'Enter' && !customImeRef.current.shouldIgnore(e) && !isImeEvent(e)) { e.preventDefault(); addCustomModel() } }}
              />
              <Button size="sm" variant="secondary" icon={Plus} disabled={busy || !customInput.trim()} onClick={addCustomModel}>
                {t('first.model.addCustom')}
              </Button>
            </div>
          </div>

          {error && (
            <p className="onb-result is-bad" role="alert" style={{ margin: 0 }}>
              {error === 'E_SECURE_STORAGE_UNAVAILABLE'
                ? t('first.error.keychain')
                : error === 'E_NEED_MODEL'
                  ? t('first.model.needModel')
                  : t('first.error', { code: errorDetail ? `${errText(t, error)} — ${errorDetail}` : errText(t, error) })}
            </p>
          )}

          <div className="row between gap-2 wrap" style={{ alignItems: 'center', marginTop: 4 }}>
            <span className="settings-hint">{t('quickApi.reuseNote')}</span>
            <Button variant="primary" icon={Sparkles} disabled={!canSubmit} onClick={() => void submit()}>
              {busy ? t('first.busy') : modalSubmit}
            </Button>
          </div>

          {onUseLocalCli && readyClis.length > 0 && (
            <div className="quick-api-cli-bar">
              <div className="row gap-2" style={{ alignItems: 'center' }}>
                <Terminal size={14} aria-hidden />
                <span className="settings-hint">{t('quickApi.cliBypassHint')}</span>
              </div>
              <div className="row gap-2 wrap">
                {readyClis.map((cli) => (
                  <Button
                    key={cli.id}
                    size="sm"
                    variant="secondary"
                    icon={Check}
                    disabled={busy}
                    onClick={() => onUseLocalCli(cli.id as 'claude' | 'codex')}
                  >
                    {t('quickApi.cliBypassBtn', { name: cli.name })}
                  </Button>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  )

  return typeof document !== 'undefined' && document.body ? createPortal(modal, document.body) : modal
}
