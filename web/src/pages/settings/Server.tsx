/**
 * Settings > Server (Plan A — Focused Status Card + Clean Entry Cards + Single-Focus Scheme 1 Overlays):
 * - Connected: calm status hero (URL, live status, Chief model sync, Manage with Agent, Test, Disconnect w/ confirm)
 *   + clean Switch / Deploy actions + collapsed server browser state.
 * - Disconnected: honest offline status card + ordered entry cards (1. Connect existing server [featured],
 *   2. Deploy 24/7 personal server, 3. Use Local Edition [desktop]) + single quiet guide link.
 * - Zero stacked forms, zero nested collapses, zero duplicate ServerSetupGuide blocks.
 * - True desktop disconnect via `window.aaSetup.disconnect()` (stops node/core & clears credentials while keeping Model API).
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import {
  ArrowLeft,
  ArrowLeftRight,
  ArrowRight,
  ArrowUpCircle,
  ClipboardPaste,
  HelpCircle,
  Info,
  Link2,
  MessageSquare,
  Power,
  ScanLine,
  ServerCog,
  SlidersHorizontal,
  Terminal,
  Unplug,
  WifiOff,
} from 'lucide-react'
import { AiMark, Check, ChevronDown, Copy, Globe, Laptop, Plug, RefreshCw } from '../../ui/icons'
import { useStore } from '../../lib/store'
import { AutoGrowTextarea, Button, Overlay, Pill, ScanCodeButton, SecretInput, cx } from '../../ui'
import { useBreakpoint, type PageId } from '../../lib/router'
import { useT } from '../../lib/i18n'
import { clearHub, getHub, hubClient, normalizeHubUrl, setHub, useHub, type HubConfig } from '../../lib/api'
import { invalidateAllCatalogs } from '../../lib/api/catalog'
import { HubClient, isApiError } from '../../lib/api/client'
import { errText } from '../../features/live/errors'
import { docSync } from '../../features/live/docSync'
import {
  parseConnectionCode,
  exchangeConnectionCode,
  consumePendingConnectCode,
  subscribePendingConnectCode,
  isLoopbackUrl,
} from '../../lib/api/join'
import { checkServer, resolveDesktopModelConfigured, setupValue, subscribeDesktopModelConfigured, type BootstrapAgentMode, type VaultSyncState } from '../../lib/setup'
import { formatMigrationReportToast } from '../../lib/migration'
import { isSameHubConfig } from '../../lib/migrationHydrate'
import { MigrationConflictModal } from '../../features/devices/MigrationConflictModal'
import { useDesktopRemoteMigration } from '../../features/devices/useDesktopRemoteMigration'
import { isNativeApp } from '../../lib/native'
import { copyText, readClipboardText } from '../../lib/clipboard'
import { AgentSetupChat, buildExternalAgentPrompt } from './AgentSetupChat'
import { ServerSetupGuide } from './ServerSetupGuide'
import { QuickApiModal } from './QuickApiModal'
import { SetupAgentModal } from './SetupAgentModal'
import { ServerUpgradeModal } from '../../features/update/ServerUpgradeModal'
import { triggerServerSelfUpgradeApply, useAppUpdate } from '../../features/update/useAppUpdate'
import { deriveCombinedUpdateStatus, isNewerVersion, parseSemver, resolveEffectiveServerVersion } from '../../features/update/updateModel'
import { getAppVersion } from '../../lib/appVersion'
import { getPrefs, setPrefs } from './prefs'
import { resolveMobileFallbackUrl, validateMobileTargetUrl } from './MobileOnboarding'

const INSTALL_ONE_LINER = 'curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh | sudo bash'

type CheckState =
  | { kind: 'idle' }
  | { kind: 'busy' }
  | { kind: 'ok'; devices: number; latencyMs?: number }
  | { kind: 'fail'; code: string; step: 'health' | 'auth' }

type ActiveSheet = null | 'connect' | 'deploy' | 'deploy-ssh' | 'cli' | 'local' | 'guide' | 'confirm-disconnect'
type ConnectMethod = 'code' | 'manual'

export function Server({ go }: { go?: (p: PageId, param?: string) => void }) {
  const t = useT()
  const hub = useHub()
  const bp = useBreakpoint()
  const { lang, toast } = useStore()
  const bridge = window.aaSetup
  const desktop = Boolean(bridge)
  const nativeMobile = isNativeApp() && !desktop
  const phoneUi = bp === 'phone' || nativeMobile

  const [sheet, setSheet] = useState<ActiveSheet>(null)
  const [connectMethod, setConnectMethod] = useState<ConnectMethod>('code')
  const [joinCode, setJoinCode] = useState('')
  const joinCodeRef = useRef<HTMLTextAreaElement | null>(null)
  const [joinName, setJoinName] = useState(() => (typeof navigator !== 'undefined' && /Mac/.test(navigator.userAgent) && !/iPhone|iPad|iPod/i.test(navigator.userAgent) ? 'Mac' : ''))
  const [url, setUrl] = useState('')
  const [publicUrl, setPublicUrl] = useState<string | undefined>(undefined)
  const [token, setToken] = useState('')
  const [pairingCode, setPairingCode] = useState('')
  const [allowInsecureHttp, setAllowInsecureHttp] = useState(false)

  const [connectBusy, setConnectBusy] = useState(false)
  const [connectError, setConnectError] = useState('')
  const [disconnectBusy, setDisconnectBusy] = useState(false)
  const [localBusy, setLocalBusy] = useState(false)
  const [localError, setLocalError] = useState('')

  const [check, setCheck] = useState<CheckState>({ kind: 'idle' })
  const [browserOpen, setBrowserOpen] = useState(false)
  const [browserStatus, setBrowserStatus] = useState<{ profileDir: string; cookies: { domain: string; count: number }[]; tabs: { tab: string; title: string; url: string }[] } | null>(null)
  const [browserBusy, setBrowserBusy] = useState(false)
  const [cookieJson, setCookieJson] = useState('')

  const [chiefModelState, setChiefModelState] = useState<{ configured: boolean; primaryModel: string | null; models?: string[]; chiefOnline: boolean } | null>(null)
  const [syncingChief, setSyncingChief] = useState(false)
  const [desktopModelReady, setDesktopModelReady] = useState(false)
  const [desktopModelCount, setDesktopModelCount] = useState(0)

  const [quickApiOpen, setQuickApiOpen] = useState(false)
  const [agentModalOpen, setAgentModalOpen] = useState(false)
  const [serverUpgradeOpen, setServerUpgradeOpen] = useState(false)
  const [serverUpgradeSubmitting, setServerUpgradeSubmitting] = useState(false)
  const [serverNeedsForceCount, setServerNeedsForceCount] = useState<number | null>(null)
  const [desktopMode, setDesktopMode] = useState<'local' | 'remote' | null>(null)
  const [agentModalMode, setAgentModalMode] = useState<BootstrapAgentMode>('manage-server')
  const [agentEngine, setAgentEngine] = useState<'api' | 'cli'>('api')
  const [agentCliId, setAgentCliId] = useState<'claude' | 'codex'>('claude')
  const [agentReturnSheet, setAgentReturnSheet] = useState<ActiveSheet>(null)
  const { state: updateState, serverSummary } = useAppUpdate()
  const [remoteServerVersion, setRemoteServerVersion] = useState<string | null>(null)
  const effectiveRemoteServerVersion = resolveEffectiveServerVersion(serverSummary) ?? remoteServerVersion

  const abort = useRef<AbortController | null>(null)

  // Deep-link / `?connect=` code opens the focused Connect overlay prefilled immediately.
  useEffect(() => {
    const applyCode = (next: string) => {
      setJoinCode(next)
      setConnectMethod('code')
      setConnectError('')
      setSheet('connect')
    }
    const initial = consumePendingConnectCode()
    if (initial) applyCode(initial)
    return subscribePendingConnectCode(applyCode)
  }, [])

  useEffect(() => {
    if (!hub) {
      setPublicUrl(undefined)
      setChiefModelState(null)
      setBrowserStatus(null)
      setBrowserOpen(false)
    }
  }, [hub])

  useEffect(() => {
    if (!bridge) return
    let alive = true
    void bridge.status().then((r) => {
      if (!alive || !r.ok) return
      setDesktopMode(r.value.mode ?? null)
      setPublicUrl(hub ? r.value.serverUrl : undefined)
      setDesktopModelReady(Boolean(r.value.model?.configured))
      setDesktopModelCount(Array.isArray(r.value.model?.models) && r.value.model.models.length ? r.value.model.models.length : (r.value.model?.configured ? 1 : 0))
    }).catch(() => undefined)
    return () => { alive = false }
  }, [bridge, hub?.url]) // eslint-disable-line react-hooks/exhaustive-deps

  const refreshRemoteServerVersion = useCallback(async () => {
    if (!hub) {
      setRemoteServerVersion(null)
      return
    }
    try {
      const res = await hubClient.get<{ version?: string }>('/api/v1/server/version', { retries: 0 })
      const ver = typeof res?.version === 'string' && res.version.trim() ? res.version.trim() : null
      setRemoteServerVersion(ver && parseSemver(ver) ? ver : null)
    } catch {
      setRemoteServerVersion(null)
    }
  }, [hub])

  useEffect(() => {
    if (!hub) { setChiefModelState(null); setRemoteServerVersion(null); return }
    let alive = true
    void hubClient.get<{ configured: boolean; primaryModel: string | null; models?: string[]; chiefOnline: boolean }>('/api/v1/server/chief-model')
      .then((res) => { if (alive) setChiefModelState(res) })
      .catch(() => { if (alive) setChiefModelState(null) })
    void hubClient.get<{ version?: string }>('/api/v1/server/version', { retries: 0 })
      .then((res) => {
        if (!alive) return
        const ver = typeof res?.version === 'string' && res.version.trim() ? res.version.trim() : null
        setRemoteServerVersion(ver && parseSemver(ver) ? ver : null)
      })
      .catch(() => { if (alive) setRemoteServerVersion(null) })
    return () => { alive = false }
  }, [hub?.url, hub?.token])

  useEffect(() => {
    return subscribeDesktopModelConfigured((info) => {
      if (info.configured) {
        setDesktopModelReady(true)
        if (Array.isArray(info.models) && info.models.length > 0) setDesktopModelCount(info.models.length)
        else setDesktopModelCount((c) => Math.max(c, 1))
      }
    })
  }, [])

  useEffect(() => () => abort.current?.abort(), [])

  const loadBrowser = async () => {
    try {
      setBrowserStatus(await hubClient.get<{ profileDir: string; cookies: { domain: string; count: number }[]; tabs: { tab: string; title: string; url: string }[] }>('/api/v1/browser/status'))
    } catch { setBrowserStatus(null) }
  }
  useEffect(() => { if (hub && browserOpen) void loadBrowser() }, [hub?.url, hub?.token, browserOpen]) // eslint-disable-line react-hooks/exhaustive-deps

  const openConnectSheet = (method: ConnectMethod = 'code') => {
    setConnectMethod(method)
    setConnectError('')
    setToken('')
    setPairingCode('')
    setAllowInsecureHttp(false)
    setSheet('connect')
  }

  const launchBootstrapAgent = async (mode: BootstrapAgentMode, fromSheet?: ActiveSheet) => {
    setAgentReturnSheet(fromSheet !== undefined ? fromSheet : sheet)
    setAgentModalMode(mode)
    setSheet(null)
    if (!bridge?.bootstrapStart) {
      setSheet('deploy-ssh')
      return
    }
    const ready = await resolveDesktopModelConfigured(bridge, desktopModelReady)
    if (ready) {
      setDesktopModelReady(true)
      setAgentEngine('api')
      setAgentModalOpen(true)
    } else {
      setQuickApiOpen(true)
    }
  }

  const formatErr = (e: unknown): { code: string; text: string } => {
    const code = isApiError(e) ? e.code : (e instanceof Error && /^E_[A-Z_]+$/.test(e.message) ? e.message : 'E_NETWORK')
    if (code === 'E_CONNECTION_CODE') return { code, text: t('first.join.invalid') }
    if (code === 'E_LOOPBACK_URL') return { code, text: t('mobileSetup.errLoopback') }
    if (code === 'E_MOBILE_HTTPS_REQUIRED') return { code, text: t('mobileSetup.errHttpsRequired') }
    if (code === 'E_SECURE_STORAGE_UNAVAILABLE') return { code, text: t('first.error.keychain') }
    return { code, text: errText(t, code) }
  }

  const syncChiefModelNow = async () => {
    if (!bridge?.syncModelToServer || syncingChief) return
    setSyncingChief(true)
    try {
      const res = await setupValue(bridge.syncModelToServer())
      if (res.synced) {
        invalidateAllCatalogs()
        toast(t('live.server.chiefSyncedOk'), { tone: 'ok' })
        const next = await hubClient.get<{ configured: boolean; primaryModel: string | null; models?: string[]; chiefOnline: boolean }>('/api/v1/server/chief-model').catch(() => null)
        if (next) setChiefModelState(next)
      } else if (res.reason === 'not_ready') {
        toast(t('live.server.chiefSyncNeedModel'), { tone: 'danger' })
      } else {
        const msg = res.error && /^E_[A-Z_]+$/.test(res.error) ? errText(t, res.error) : (res.detail || t('live.err.E_NETWORK'))
        toast(msg, { tone: 'danger' })
      }
    } catch {
      toast(t('live.err.E_NETWORK'), { tone: 'danger' })
    } finally {
      setSyncingChief(false)
    }
  }

  const startLocalMode = async () => {
    if (!bridge?.startLocal || localBusy) return
    setLocalBusy(true)
    setLocalError('')
    try {
      const started = await setupValue(bridge.startLocal())
      const checked = await checkServer(started.hub)
      docSync.reset()
      setHub(checked.hub)
      setPublicUrl(undefined)
      setSheet(null)
      setCheck({ kind: 'ok', devices: checked.devices, latencyMs: checked.latencyMs })
      toast(t('live.server.join.ok'), { tone: 'ok' })
    } catch (e) {
      const err = formatErr(e)
      setLocalError(err.text)
      toast(err.text, { tone: 'danger' })
    } finally {
      setLocalBusy(false)
    }
  }

  const test = async (cfg: { url: string; token: string }) => {
    abort.current?.abort()
    const ctl = new AbortController()
    abort.current = ctl
    setCheck({ kind: 'busy' })
    const started = Date.now()
    const probe = new HubClient({ hub: () => cfg })
    try {
      if (!(await probe.health(ctl.signal))) throw new Error('health')
    } catch (e) {
      if (!ctl.signal.aborted) setCheck({ kind: 'fail', code: isApiError(e) ? e.code : 'E_NETWORK', step: 'health' })
      return
    }
    try {
      const r = await probe.get<{ devices: unknown[] }>('/api/v1/devices', { signal: ctl.signal, retries: 0 })
      if (!ctl.signal.aborted) setCheck({ kind: 'ok', devices: r.devices.length, latencyMs: Math.max(1, Date.now() - started) })
    } catch (e) {
      if (!ctl.signal.aborted) setCheck({ kind: 'fail', code: isApiError(e) ? e.code : 'E_NETWORK', step: 'auth' })
    }
  }

  const confirmDisconnect = async () => {
    if (disconnectBusy) return
    setDisconnectBusy(true)
    abort.current?.abort()
    try {
      if (bridge?.disconnect) {
        await setupValue(bridge.disconnect())
      }
      docSync.reset()
      clearHub()
      invalidateAllCatalogs()
      setToken('')
      setPairingCode('')
      setUrl('')
      setPublicUrl(undefined)
      setCheck({ kind: 'idle' })
      setConnectError('')
      setBrowserStatus(null)
      setChiefModelState(null)
      setSheet(null)
      toast(t('live.server.disconnectedToast'))
    } catch (e) {
      toast(formatErr(e).text, { tone: 'danger' })
    } finally {
      setDisconnectBusy(false)
    }
  }

  const pasteJoinCode = async () => {
    if (connectBusy) return
    const res = await readClipboardText()
    if (res.ok) {
      setJoinCode(res.text)
      setConnectError('')
      setLastErrorCode('')
      joinCodeRef.current?.focus()
      return
    }
    toast(t(res.reason === 'empty' ? 'scan.pasteEmpty' : 'scan.pasteDenied'))
    joinCodeRef.current?.focus()
  }

  const normalized = normalizeHubUrl(url)
  const urlBad = url.trim() !== '' && normalized === null
  const canConnectManual = normalized !== null && url.trim() !== '' && token.trim() !== ''
  const canConnectCode = joinCode.trim() !== ''

  const [lastErrorCode, setLastErrorCode] = useState('')
  const [vaultSyncState, setVaultSyncState] = useState<VaultSyncState | null>(null)

  useEffect(() => {
    if (!bridge) return
    let alive = true
    void bridge.vaultSyncStatus?.().then((res) => {
      if (alive && res?.ok) setVaultSyncState(res.value)
    }).catch(() => undefined)
    const off = bridge.onVaultSyncState?.((st) => {
      if (alive) setVaultSyncState(st)
    })
    return () => {
      alive = false
      off?.()
    }
  }, [bridge, hub?.url])

  const finalizeRemoteConnect = async (
    nextHub: HubConfig,
    remoteUrl: string,
    report?: import('../../lib/setup').MigrationReport | null,
    alreadyHydrated = false,
  ) => {
    const checked = await checkServer(nextHub)
    if (!alreadyHydrated || !isSameHubConfig(getHub(), checked.hub)) {
      docSync.reset()
      setHub(checked.hub)
      invalidateAllCatalogs()
    }
    if (!isLoopbackUrl(remoteUrl)) setPublicUrl(remoteUrl)
    setJoinCode('')
    setToken('')
    setPairingCode('')
    setConnectError('')
    setLastErrorCode('')
    setSheet(null)
    setCheck({ kind: 'ok', devices: checked.devices, latencyMs: checked.latencyMs })
    toast(formatMigrationReportToast(t, report), { tone: 'ok' })
  }

  const migration = useDesktopRemoteMigration({
    bridge,
    onCompleted: async (res) => {
      await finalizeRemoteConnect(res.hub, res.url, res.report, Boolean(res.hydrated))
    },
  })

  const connectWithCode = async (overrideCode?: string) => {
    const raw = (overrideCode ?? joinCode).trim()
    if (!raw || connectBusy) return
    setConnectError('')
    setLastErrorCode('')
    const nonLoopback = (v?: string | null) => {
      const s = (v ?? '').trim()
      return s && s !== '/' && !isLoopbackUrl(s) ? s : ''
    }
    const fallbackUrl = phoneUi
      ? resolveMobileFallbackUrl({
          url,
          savedUrl: hub?.url,
          isNative: nativeMobile,
          origin: typeof window !== 'undefined' ? window.location.origin : undefined,
          protocol: typeof window !== 'undefined' ? window.location.protocol : undefined,
        })
      : desktop
        ? (nonLoopback(url) || nonLoopback(publicUrl) || nonLoopback(hub?.url) || undefined)
        : ((url.trim() && url.trim() !== '/' ? url.trim() : '')
          || (hub?.url && hub.url !== '/' ? hub.url : '')
          || (typeof window !== 'undefined' && window.location.protocol.startsWith('http') ? window.location.origin : '')
          || undefined)
    const parsed = parseConnectionCode(raw, fallbackUrl)
    if (parsed === null) {
      setLastErrorCode('E_CONNECTION_CODE')
      setConnectError(t('first.join.invalid'))
      return
    }
    if (phoneUi) {
      const mobileIssue = validateMobileTargetUrl(parsed.url, nativeMobile)
      if (mobileIssue) {
        setLastErrorCode(mobileIssue)
        setConnectError(t(mobileIssue === 'E_LOOPBACK_URL' ? 'mobileSetup.errLoopback' : 'mobileSetup.errHttpsRequired'))
        return
      }
    }
    setConnectBusy(true)
    try {
      if (bridge) {
        await migration.startRemoteConnect({
          url: parsed.url,
          code: parsed.code,
          deviceName: joinName.trim() || undefined,
          ...(allowInsecureHttp ? { allowInsecureHttp: true } : {}),
        })
      } else {
        const r = await exchangeConnectionCode(parsed, { deviceName: joinName.trim() || undefined, appVersion: getAppVersion() })
        const nextHub: HubConfig = { url: parsed.url, token: r.clientToken ?? r.deviceToken }
        await finalizeRemoteConnect(nextHub, parsed.url)
      }
    } catch (e) {
      const err = formatErr(e)
      setLastErrorCode(err.code)
      setConnectError(err.text)
      toast(err.text, { tone: 'danger' })
    } finally {
      setConnectBusy(false)
    }
  }

  const connectManual = async () => {
    if (normalized === null || !token.trim() || connectBusy) return
    setConnectError('')
    setLastErrorCode('')
    if (phoneUi) {
      const mobileIssue = validateMobileTargetUrl(normalized, nativeMobile)
      if (mobileIssue) {
        setLastErrorCode(mobileIssue)
        setConnectError(t(mobileIssue === 'E_LOOPBACK_URL' ? 'mobileSetup.errLoopback' : 'mobileSetup.errHttpsRequired'))
        return
      }
    }
    setConnectBusy(true)
    try {
      if (bridge) {
        await migration.startRemoteConnect({
          url: normalized,
          clientToken: token.trim(),
          ...(pairingCode.trim() ? { pairingCode: pairingCode.trim() } : {}),
          ...(allowInsecureHttp ? { allowInsecureHttp: true } : {}),
        })
      } else {
        await finalizeRemoteConnect({ url: normalized, token: token.trim() }, normalized)
      }
    } catch (e) {
      const err = formatErr(e)
      setLastErrorCode(err.code)
      setConnectError(err.text)
      toast(err.text, { tone: 'danger' })
    } finally {
      setConnectBusy(false)
    }
  }

  const importCookies = async () => {
    setBrowserBusy(true)
    try {
      const raw = JSON.parse(cookieJson)
      const cookies = Array.isArray(raw) ? raw : raw?.cookies
      if (!Array.isArray(cookies) || cookies.length === 0) throw new Error('bad cookies')
      await hubClient.post('/api/v1/browser/cookies', { cookies })
      setCookieJson('')
      toast(t('live.server.browser.imported'), { tone: 'ok' })
      await loadBrowser()
    } catch (e) {
      toast(isApiError(e) ? errText(t, e.code, e.details, e.message) : errText(t, 'E_VALIDATION'), { tone: 'danger' })
    } finally { setBrowserBusy(false) }
  }

  const copyInstallCmd = async () => {
    const ok = await copyText(INSTALL_ONE_LINER)
    toast(t(ok ? 'serverSetup.copied' : 'sources.copyFailed'), { tone: ok ? 'ok' : 'danger' })
  }

  const copyExternalPrompt = async () => {
    const prompt = buildExternalAgentPrompt(lang, { host: '', user: 'root', port: '22', keyPath: '', domain: '' })
    const ok = await copyText(prompt)
    toast(t(ok ? 'serverSetup.agentHero.copiedPrompt' : 'sources.copyFailed'), { tone: ok ? 'ok' : 'danger' })
  }

  const hubDisplayUrl = hub ? (publicUrl || hub.url || window.location.origin) : ''

  return (
    <div className="settings-stack">
      {/* 1. Connection status hero */}
      <div className={cx('settings-conn-hero', hub && 'is-connected')}>
        <div className="settings-conn-hero-main">
          <span className={cx('settings-conn-dot', hub && 'is-on')} aria-hidden />
          <div className="grow stack gap-1">
            <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
              <strong>{hub ? t('live.server.on') : t('live.server.off')}</strong>
              {hub && <Pill tone="ok">{t('live.conn.live')}</Pill>}
            </div>
            {hub
              ? <code className="settings-conn-url">{hubDisplayUrl}</code>
              : <p className="settings-hint">{t('live.server.offHint')}</p>}
          </div>
          {hub && (
            <div className="row gap-2 wrap">
              {desktop && (
                <Button size="sm" variant="primary" icon={AiMark} onClick={() => launchBootstrapAgent('manage-server')}>
                  {t('live.server.manageWithAgent')}
                </Button>
              )}
              <Button size="sm" icon={RefreshCw} disabled={check.kind === 'busy'} onClick={() => void test(hub)}>
                {check.kind === 'busy' ? t('live.server.testing') : t('live.server.test')}
              </Button>
              <Button size="sm" variant="danger" icon={Unplug} disabled={disconnectBusy} onClick={() => setSheet('confirm-disconnect')}>
                {t('live.server.disconnect')}
              </Button>
            </div>
          )}
        </div>

        {hub && chiefModelState && (
          <div className="row between gap-2 wrap" style={{ alignItems: 'center', paddingTop: 6 }}>
            <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
              <Pill tone={chiefModelState.chiefOnline ? 'ok' : undefined}>
                {chiefModelState.chiefOnline ? t('live.server.chiefOnline') : t('live.server.chiefStandby')}
              </Pill>
              <span className="settings-hint">
                {chiefModelState.configured && chiefModelState.primaryModel
                  ? t('live.server.chiefModelInfo', {
                      model: chiefModelState.models && chiefModelState.models.length > 1
                        ? `${chiefModelState.primaryModel} (+${chiefModelState.models.length - 1})`
                        : chiefModelState.primaryModel,
                    })
                  : t('live.server.chiefModelMissing')}
              </span>
            </div>
            {bridge?.syncModelToServer && desktopModelReady && (
              !chiefModelState.configured
              || !chiefModelState.chiefOnline
              || (desktopModelCount > 0 && (chiefModelState.models?.length ?? 0) !== desktopModelCount)
            ) && (
              <Button size="sm" variant="secondary" disabled={syncingChief} onClick={() => void syncChiefModelNow()}>
                {syncingChief ? t('first.busy') : t('live.server.syncChiefBtn')}
              </Button>
            )}
          </div>
        )}

        {check.kind !== 'idle' && (
          <div role="status" aria-live="polite" className={cx('settings-conn-check', check.kind === 'ok' && 'is-ok', check.kind === 'fail' && 'is-bad')}>
            {check.kind === 'busy' && t('live.server.testing')}
            {check.kind === 'ok' && (
              <>
                <Check size={14} aria-hidden />
                <span>{check.latencyMs ? t('live.server.test.okLatency', { n: check.devices, ms: check.latencyMs }) : t('live.server.test.ok', { n: check.devices })}</span>
              </>
            )}
            {check.kind === 'fail' && <span>{t(check.step === 'health' ? 'live.server.test.health' : 'live.server.test.auth')} — {errText(t, check.code)}</span>}
          </div>
        )}
        {hub && vaultSyncState && vaultSyncState.conflicts > 0 && (
          <div className="mig-conflict-banner" role="alert" data-testid="vault-sync-conflict-banner">
            <span>
              {t('vaultSync.conflictBanner', {
                count: vaultSyncState.conflicts,
                paths: (vaultSyncState.conflictPaths ?? []).slice(0, 4).join(', '),
              })}
            </span>
          </div>
        )}
        {hub && <p className="settings-hint">{t('live.server.note')}</p>}
      </div>

      {/* 2. Disconnected: Clean 3-entry Scheme 1 launcher (Connect Existing first!) */}
      {!hub ? (
        <section className="settings-server-section stack gap-3" aria-label={t('live.server.chooseMethod')}>
          <div className="eyebrow">{t('live.server.chooseMethod')}</div>

          <button
            type="button"
            className="onb-option-card is-featured"
            data-server-action="connect"
            onClick={() => openConnectSheet('code')}
          >
            <span className="onb-option-icon is-accent" aria-hidden>
              {phoneUi ? <ScanLine size={18} /> : <Link2 size={18} />}
            </span>
            <div className="stack gap-1 grow">
              <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                <strong>{t(phoneUi ? 'live.server.connectCard.phoneTitle' : 'live.server.connectCard.title')}</strong>
                <Pill tone="accent">{t('live.server.mostCommon')}</Pill>
              </div>
              <span className="settings-hint">{t(phoneUi ? 'live.server.connectCard.phoneSub' : 'live.server.connectCard.sub')}</span>
            </div>
            <ArrowRight size={16} className="faint" aria-hidden />
          </button>

          {!phoneUi && (
            <button
              type="button"
              className="onb-option-card"
              data-server-action="deploy"
              onClick={() => setSheet('deploy')}
            >
              <span className="onb-option-icon" aria-hidden><ServerCog size={18} /></span>
              <div className="stack gap-1 grow">
                <strong>{t('live.server.deployCard.title')}</strong>
                <span className="settings-hint">{t('live.server.deployCard.sub')}</span>
              </div>
              <ArrowRight size={16} className="faint" aria-hidden />
            </button>
          )}

          {desktop && (
            <button
              type="button"
              className="onb-option-card"
              data-server-action="local"
              onClick={() => { setLocalError(''); setSheet('local') }}
            >
              <span className="onb-option-icon" aria-hidden><Laptop size={18} /></span>
              <div className="stack gap-1 grow">
                <strong>{t('live.server.localCard.title')}</strong>
                <span className="settings-hint">{t('live.server.localCard.sub')}</span>
              </div>
              <ArrowRight size={16} className="faint" aria-hidden />
            </button>
          )}

          <div className="settings-server-guide-row">
            <Button variant="ghost" size="sm" icon={HelpCircle} onClick={() => setSheet('guide')}>
              {t('live.server.guideLink')}
            </Button>
          </div>
        </section>
      ) : (
        /* 2b. Connected: Calm atomic switch & optional deploy entries (no stacked setup forms!) */
        <section className="settings-server-section stack gap-3" aria-label={t('live.server.manageSection')}>
          <div className="eyebrow">{t('live.server.manageSection')}</div>

          {desktopMode !== 'local' && (serverSummary.mode === 'remote' || (desktop && window.aaUpdater)) && (() => {
            const combined = deriveCombinedUpdateStatus(updateState, serverSummary)
            const latestServerVer = combined.latestServerVersion
            const currentSrvVer = combined.effectiveServerVersion ?? effectiveRemoteServerVersion
            const validRemoteVer = currentSrvVer && parseSemver(currentSrvVer) ? currentSrvVer : null
            const validLatestVer = latestServerVer && parseSemver(latestServerVer) ? latestServerVer : null
            const serverOutdated = combined.serverOutdated || Boolean(validRemoteVer && validLatestVer && isNewerVersion(validLatestVer, validRemoteVer))
            const serverUpToDate = combined.serverUpToDate || Boolean(validRemoteVer && validLatestVer && !serverOutdated)
            const selfSupported = combined.serverSelfUpgradeSupported
            const selfStaged = combined.serverStaged
            const selfApplying = combined.serverApplying
            const needsForceCount = serverNeedsForceCount ?? (serverSummary.autoState.phase === 'needs_force' ? Math.max(1, serverSummary.autoState.activeSessionsCount || 1) : null)
            const runSelfUpgrade = (force = false) => {
              if (serverUpgradeSubmitting || selfApplying) return
              setServerUpgradeSubmitting(true)
              void triggerServerSelfUpgradeApply({ force, pollUntilSettled: true })
                .then((res) => {
                  if (res.needsForce) {
                    const n = Math.max(1, res.activeSessionsCount || 1)
                    setServerNeedsForceCount(n)
                    toast(t('update.server.needsForceBanner', { n }), { tone: 'danger' })
                  } else if (res.ok && res.accepted) {
                    setServerNeedsForceCount(null)
                    toast(t('update.pill.serverRestarting'))
                  } else if (!res.ok) {
                    const key = res.code ? `serverUpgrade.err.${res.code}` : 'serverUpgrade.err.generic'
                    const tr = t(key)
                    toast(tr === key ? t('serverUpgrade.err.generic') : tr, { tone: 'danger' })
                  }
                })
                .finally(() => {
                  setServerUpgradeSubmitting(false)
                })
            }
            const handleCardClick = () => {
              if (selfSupported && serverOutdated) {
                runSelfUpgrade(false)
                return
              }
              if (desktop && window.aaUpdater) {
                setServerUpgradeOpen(true)
              }
            }
            return (
              <div className="onb-option-card is-featured" data-server-action="upgrade-server" data-testid="server-upgrade-entry" style={{ cursor: 'default' }}>
                <span className="onb-option-icon is-accent" aria-hidden><ArrowUpCircle size={17} /></span>
                <div className="stack gap-1 grow">
                  <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                    <strong>{t('serverUpgrade.card.title')}</strong>
                    {serverOutdated && latestServerVer && currentSrvVer && (
                      <Pill tone="accent">v{currentSrvVer} → v{latestServerVer}</Pill>
                    )}
                    {serverUpToDate && currentSrvVer && (
                      <Pill tone="ok">v{currentSrvVer}</Pill>
                    )}
                    {selfStaged && serverSummary.selfUpgrade?.stagedVersion && (
                      <Pill tone="ok">{t('update.server.stagedBadge', { version: serverSummary.selfUpgrade.stagedVersion })}</Pill>
                    )}
                    {selfSupported && !selfStaged && (
                      <Pill>{t('update.server.selfUpgradeBadge')}</Pill>
                    )}
                  </div>
                  <span className="settings-hint">
                    {selfApplying
                      ? t('update.pill.serverRestarting')
                      : needsForceCount && serverOutdated
                        ? t('update.server.needsForceBanner', { n: needsForceCount })
                        : serverOutdated && latestServerVer && currentSrvVer
                          ? t('serverUpgrade.card.versionOutdated', { current: currentSrvVer, latest: latestServerVer })
                          : serverUpToDate && currentSrvVer
                            ? t('serverUpgrade.card.versionUpToDate', { current: currentSrvVer })
                            : t('serverUpgrade.card.sub')}
                  </span>
                </div>
                <div className="row gap-2 wrap" style={{ alignItems: 'center', flexShrink: 0 }}>
                  {selfSupported && serverOutdated && needsForceCount ? (
                    <Button size="sm" variant="primary" disabled={selfApplying || serverUpgradeSubmitting} onClick={() => runSelfUpgrade(true)}>
                      {t('update.action.forceServerUpgrade')}
                    </Button>
                  ) : selfSupported && serverOutdated ? (
                    <Button size="sm" variant="primary" disabled={selfApplying || serverUpgradeSubmitting} onClick={handleCardClick}>
                      {selfApplying ? t('update.pill.serverRestarting') : t('update.action.upgradeServerNow')}
                    </Button>
                  ) : desktop && window.aaUpdater ? (
                    <Button size="sm" variant={serverOutdated ? 'primary' : 'secondary'} onClick={() => setServerUpgradeOpen(true)}>
                      {t(serverOutdated ? 'update.action.upgradeServerNow' : 'serverUpgrade.action.open')}
                    </Button>
                  ) : null}
                  {selfSupported && desktop && window.aaUpdater && (
                    <Button size="sm" variant="ghost" onClick={() => setServerUpgradeOpen(true)}>
                      {t('update.server.advancedSsh')}
                    </Button>
                  )}
                </div>
              </div>
            )
          })()}

          {desktop && desktopMode === 'local' && (
            <div className="onb-info-callout">
              <ArrowUpCircle size={15} aria-hidden />
              <span className="settings-hint">{t('serverUpgrade.card.localSub')}</span>
            </div>
          )}

          <button
            type="button"
            className="onb-option-card"
            data-server-action="switch"
            onClick={() => openConnectSheet('code')}
          >
            <span className="onb-option-icon" aria-hidden><ArrowLeftRight size={17} /></span>
            <div className="stack gap-1 grow">
              <strong>{t('live.server.switchCard.title')}</strong>
              <span className="settings-hint">{t('live.server.switchCard.sub')}</span>
            </div>
            <ArrowRight size={16} className="faint" aria-hidden />
          </button>

          {!phoneUi && (
            <button
              type="button"
              className="onb-option-card"
              data-server-action="deploy"
              onClick={() => setSheet('deploy')}
            >
              <span className="onb-option-icon" aria-hidden><ServerCog size={17} /></span>
              <div className="stack gap-1 grow">
                <strong>{t('live.server.deployCard.title')}</strong>
                <span className="settings-hint">{t('live.server.deployCard.sub')}</span>
              </div>
              <ArrowRight size={16} className="faint" aria-hidden />
            </button>
          )}

          {/* Secondary / Advanced: Server browser login state (only when connected) */}
          <div className="settings-collapse">
            <button
              type="button"
              className="settings-collapse-head"
              aria-expanded={browserOpen}
              onClick={() => setBrowserOpen((v) => !v)}
            >
              <span className="settings-panel-icon" aria-hidden><Globe size={17} /></span>
              <span className="grow stack gap-1">
                <b>{t('live.server.browser.title')}</b>
                <span className="settings-hint">{t('live.server.browser.hint')}</span>
              </span>
              <ChevronDown size={17} aria-hidden className={cx('settings-chev', browserOpen && 'is-open')} />
            </button>
            {browserOpen && (
              <div className="settings-collapse-body stack gap-3">
                {browserStatus === null ? <span className="settings-hint">{t('common.loading')}</span> : (
                  <div className="stack gap-1">
                    <div className="settings-hint"><strong>{t('live.server.browser.domains')}</strong>：{browserStatus.cookies.length === 0 ? t('live.server.browser.none') : browserStatus.cookies.map((c) => `${c.domain} (${c.count})`).join(' · ')}</div>
                    <div className="settings-hint"><strong>{t('live.server.browser.tabs')}</strong>：{browserStatus.tabs.length}</div>
                  </div>
                )}
                <label className="agent-setup-field">
                  <span className="field-label">{t('live.server.browser.import')}</span>
                  <AutoGrowTextarea className="textarea" minRows={3} value={cookieJson} placeholder={t('live.server.browser.importPh')} onChange={(e) => setCookieJson(e.target.value)} />
                </label>
                <div className="row gap-2" style={{ justifyContent: 'flex-end' }}>
                  <Button variant="ghost" size="sm" onClick={() => void loadBrowser()}>{t('live.server.browser.refresh')}</Button>
                  <Button variant="primary" size="sm" disabled={browserBusy || cookieJson.trim() === ''} onClick={() => void importCookies()}>{t('live.server.browser.importBtn')}</Button>
                </div>
              </div>
            )}
          </div>

          <div className="settings-server-guide-row">
            <Button variant="ghost" size="sm" icon={HelpCircle} onClick={() => setSheet('guide')}>
              {t('live.server.guideLink')}
            </Button>
          </div>
        </section>
      )}

      {/* ================= OVERLAY 1: CONNECT EXISTING / SWITCH SERVER ================= */}
      <Overlay
        open={sheet === 'connect'}
        onClose={() => { if (!connectBusy) setSheet(null) }}
        title={t(hub ? 'live.server.switchCard.title' : 'live.server.connectCard.title')}
      >
        <div className="stack gap-3">
          {hub && (
            <div className="settings-switch-notice" role="status">
              <Check size={14} aria-hidden />
              <span>{t('live.server.switchNotice', { url: hubDisplayUrl })}</span>
            </div>
          )}

          <div className="ssh-auth-tabs" role="tablist" aria-label={t('first.connect.methodLabel')}>
            <button
              type="button"
              role="tab"
              aria-selected={connectMethod === 'code'}
              className={cx('ssh-auth-tab', connectMethod === 'code' && 'is-on')}
              onClick={() => { setConnectMethod('code'); setConnectError(''); setLastErrorCode('') }}
            >
              <Link2 size={13} aria-hidden />
              <span>{t('first.connect.methodCode')}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={connectMethod === 'manual'}
              className={cx('ssh-auth-tab', connectMethod === 'manual' && 'is-on')}
              onClick={() => { setConnectMethod('manual'); setConnectError(''); setLastErrorCode('') }}
            >
              <SlidersHorizontal size={13} aria-hidden />
              <span>{t('first.connect.methodManual')}</span>
            </button>
          </div>

          {connectMethod === 'code' ? (
            <>
              <div className="row between gap-2 wrap" style={{ alignItems: 'center' }}>
                <label className="field-label" htmlFor="server-join-code" style={{ margin: 0 }}>{t('first.join.label')}</label>
                <div className="row gap-1">
                  <ScanCodeButton
                    disabled={connectBusy}
                    onResult={(v) => { setJoinCode(v); setConnectError(''); setLastErrorCode('') }}
                    onError={(msg) => setConnectError(msg)}
                  />
                  <Button type="button" variant="ghost" size="sm" icon={ClipboardPaste} disabled={connectBusy} onClick={() => void pasteJoinCode()}>
                    {t('scan.paste')}
                  </Button>
                </div>
              </div>
              <AutoGrowTextarea
                ref={joinCodeRef}
                id="server-join-code"
                className="textarea"
                minRows={2}
                value={joinCode}
                readOnly={connectBusy}
                aria-busy={connectBusy || undefined}
                placeholder={t('first.join.placeholder')}
                onChange={(e) => { if (connectBusy) return; setJoinCode(e.target.value); setConnectError(''); setLastErrorCode('') }}
                aria-label={t('first.join.label')}
                autoCapitalize="off" autoCorrect="off" spellCheck={false}
              />
              <label className="agent-setup-field">
                <span className="field-label">{t('first.join.deviceName')}</span>
                <input
                  className="input"
                  value={joinName}
                  readOnly={connectBusy}
                  placeholder={t('first.join.deviceNamePh')}
                  aria-label={t('first.join.deviceName')}
                  onChange={(e) => { if (connectBusy) return; setJoinName(e.target.value) }}
                />
                <span className="settings-hint">{t('first.join.deviceNameHint')}</span>
              </label>
            </>
          ) : (
            <div className="stack gap-3">
              <div>
                <label className="field-label" htmlFor="server-hub-url">{t('live.server.url')}</label>
                <input
                  id="server-hub-url"
                  className="input"
                  inputMode="url"
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="https://hub.example.com"
                  value={url}
                  readOnly={connectBusy}
                  aria-invalid={urlBad}
                  onChange={(e) => { if (connectBusy) return; setUrl(e.target.value); setConnectError(''); setLastErrorCode('') }}
                />
                <div className="settings-hint">{urlBad ? t('live.server.url.bad') : t('live.server.url.hint')}</div>
              </div>
              <div>
                <label className="field-label" htmlFor="server-hub-token">{t('live.server.token')}</label>
                <SecretInput
                  id="server-hub-token"
                  testId="server-hub-token"
                  autoComplete="off"
                  value={token}
                  readOnly={connectBusy}
                  placeholder={t('first.server.token')}
                  onChange={(val) => { if (connectBusy) return; setToken(val); setConnectError(''); setLastErrorCode('') }}
                />
                <div className="settings-hint">{t('live.server.token.hint')}</div>
              </div>
              {desktop && (
                <div>
                  <label className="field-label" htmlFor="server-hub-pair">{t('first.server.code')}</label>
                  <SecretInput
                    id="server-hub-pair"
                    testId="server-hub-pair"
                    autoComplete="off"
                    value={pairingCode}
                    readOnly={connectBusy}
                    onChange={(val) => { if (connectBusy) return; setPairingCode(val) }}
                  />
                  <div className="settings-hint">{t('first.server.codeHint')}</div>
                </div>
              )}
            </div>
          )}

          <div className="onb-info-callout">
            <Terminal size={14} aria-hidden />
            <span className="settings-hint">{t('first.connect.codeCmdTip')}</span>
          </div>

          {desktop && (lastErrorCode === 'E_HTTPS_REQUIRED' || allowInsecureHttp) && (
            <label className="server-confirm-check">
              <input
                type="checkbox"
                checked={allowInsecureHttp}
                onChange={(e) => setAllowInsecureHttp(e.target.checked)}
              />
              <span>{t('first.server.allowHttpConfirm')}</span>
            </label>
          )}

          {connectError !== '' && <p className="settings-err" role="alert">{connectError}</p>}

          <div className="row between gap-2 wrap" style={{ alignItems: 'center' }}>
            {!phoneUi ? (
              <Button variant="ghost" size="sm" disabled={connectBusy} onClick={() => { setConnectError(''); setSheet('deploy') }}>
                {t('first.connect.needDeploy')}
              </Button>
            ) : <span />}
            <div className="row gap-2">
              {connectMethod === 'manual' && (
                <Button
                  size="sm"
                  disabled={!canConnectManual || connectBusy || check.kind === 'busy'}
                  onClick={() => void test({ url: normalized ?? '', token: token.trim() })}
                >
                  {t('live.server.test')}
                </Button>
              )}
              <Button
                variant="primary"
                icon={Plug}
                disabled={connectBusy || (connectMethod === 'code' ? !canConnectCode : !canConnectManual)}
                onClick={() => void (connectMethod === 'code' ? connectWithCode() : connectManual())}
              >
                {connectBusy ? t('first.busy') : t(hub ? 'live.server.switchBtn' : 'live.server.join.button')}
              </Button>
            </div>
          </div>
        </div>
      </Overlay>

      {/* ================= OVERLAY 2: DEPLOY 24/7 PERSONAL SERVER ================= */}
      <Overlay open={sheet === 'deploy'} onClose={() => setSheet(null)} title={t('first.deploy.title')}>
        <div className="stack gap-3">
          <p className="settings-hint" style={{ margin: 0 }}>{t('first.deploy.lead')}</p>

          {desktop && (
            <button
              type="button"
              className="onb-option-card is-featured"
              onClick={() => launchBootstrapAgent('install-remote', 'deploy')}
            >
              <span className="onb-option-icon is-accent" aria-hidden><MessageSquare size={18} /></span>
              <div className="stack gap-1 grow">
                <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                  <strong>{t('first.deploy.agent.title')}</strong>
                  <Pill tone="accent">{t('live.server.recommended')}</Pill>
                </div>
                <span className="settings-hint">{t('first.deploy.agent.sub')}</span>
              </div>
              <ArrowRight size={16} className="faint" aria-hidden />
            </button>
          )}

          {desktop && (
            <button
              type="button"
              className="onb-option-card"
              onClick={() => setSheet('deploy-ssh')}
            >
              <span className="onb-option-icon" aria-hidden><ServerCog size={18} /></span>
              <div className="stack gap-1 grow">
                <strong>{t('first.deploy.ssh.title')}</strong>
                <span className="settings-hint">{t('first.deploy.ssh.sub')}</span>
              </div>
              <ArrowRight size={16} className="faint" aria-hidden />
            </button>
          )}

          <button
            type="button"
            className="onb-option-card"
            onClick={() => setSheet('cli')}
          >
            <span className="onb-option-icon" aria-hidden><Terminal size={18} /></span>
            <div className="stack gap-1 grow">
              <strong>{t('first.deploy.cli.title')}</strong>
              <span className="settings-hint">{t('first.deploy.cli.sub')}</span>
            </div>
            <ArrowRight size={16} className="faint" aria-hidden />
          </button>

          <p className="settings-hint" style={{ margin: '4px 0 0' }}>{t('first.deploy.compatNote')}</p>
        </div>
      </Overlay>

      {/* ================= OVERLAY 3: GUIDED STEP-BY-STEP SSH INSTALLER ================= */}
      <Overlay
        open={sheet === 'deploy-ssh'}
        onClose={() => setSheet(null)}
        title={t('first.deploy.ssh.title')}
        wide
        headerActions={(
          <Button size="sm" variant="ghost" icon={ArrowLeft} onClick={() => setSheet('deploy')}>
            {t('onboarding.back')}
          </Button>
        )}
      >
        <AgentSetupChat
          view="ssh"
          go={go}
          onConnected={(nextHub, verified) => {
            docSync.reset()
            setHub(nextHub)
            invalidateAllCatalogs()
            if (!isLoopbackUrl(nextHub.url)) setPublicUrl(nextHub.url)
            setCheck(verified ? { kind: 'ok', devices: verified.devices, latencyMs: verified.latencyMs } : { kind: 'idle' })
            setSheet(null)
            toast(t('live.server.join.ok'), { tone: 'ok' })
          }}
        />
      </Overlay>

      {/* ================= OVERLAY 4: CLI ONE-LINER & EXTERNAL AGENT ================= */}
      <Overlay
        open={sheet === 'cli'}
        onClose={() => setSheet(null)}
        title={t('first.cliSheet.title')}
        headerActions={(
          <Button size="sm" variant="ghost" icon={ArrowLeft} onClick={() => setSheet('deploy')} data-testid="server-cli-back-btn">
            {t('common.back')}
          </Button>
        )}
      >
        <div className="stack gap-4">
          <div className="stack gap-2">
            <span className="onb-sec-label">{t('first.cliSheet.oneLinerLabel')}</span>
            <p className="settings-hint" style={{ margin: 0 }}>{t('first.cliSheet.oneLinerSub')}</p>
            <div className="onb-cmd-box">
              <code>{INSTALL_ONE_LINER}</code>
              <Button size="sm" variant="secondary" icon={Copy} onClick={() => void copyInstallCmd()}>
                {t('common.copy')}
              </Button>
            </div>
          </div>

          <div className="stack gap-2">
            <span className="onb-sec-label">{t('first.cliSheet.externalAgentLabel')}</span>
            <p className="settings-hint" style={{ margin: 0 }}>{t('first.cliSheet.externalAgentSub')}</p>
            <div>
              <Button size="sm" variant="secondary" icon={Copy} onClick={() => void copyExternalPrompt()}>
                {t('serverSetup.agentHero.copyPrompt')}
              </Button>
            </div>
          </div>

          <div className="onb-info-callout">
            <Info size={15} aria-hidden />
            <div className="stack gap-1">
              <strong>{t('first.cliSheet.codeTipTitle')}</strong>
              <span className="settings-hint">{t('first.cliSheet.codeTipBody')}</span>
            </div>
          </div>

          <div className="row between gap-2 wrap" style={{ alignItems: 'center' }}>
            <Button variant="ghost" icon={ArrowLeft} onClick={() => setSheet('deploy')}>
              {t('first.cliSheet.otherMethods')}
            </Button>
            <Button variant="primary" icon={Link2} onClick={() => openConnectSheet('code')}>
              {t('first.cliSheet.goConnect')}
            </Button>
          </div>
        </div>
      </Overlay>

      {/* ================= OVERLAY 5: LOCAL EDITION (HONEST DISCLOSURE) ================= */}
      <Overlay open={sheet === 'local'} onClose={() => { if (!localBusy) setSheet(null) }} title={t('first.localSheet.title')}>
        <div className="stack gap-4">
          <p className="settings-hint" style={{ margin: 0 }}>{t('first.localSheet.lead')}</p>

          <ul className="onb-disclosure-list">
            <li>
              <span className="onb-disclosure-icon is-ok" aria-hidden><Laptop size={15} /></span>
              <div className="stack">
                <strong>{t('first.localSheet.point1Title')}</strong>
                <span className="settings-hint">{t('first.localSheet.point1Body')}</span>
              </div>
            </li>
            <li>
              <span className="onb-disclosure-icon is-warn" aria-hidden><WifiOff size={15} /></span>
              <div className="stack">
                <strong>{t('first.localSheet.point2Title')}</strong>
                <span className="settings-hint">{t('first.localSheet.point2Body')}</span>
              </div>
            </li>
            <li>
              <span className="onb-disclosure-icon is-warn" aria-hidden><Power size={15} /></span>
              <div className="stack">
                <strong>{t('first.localSheet.point3Title')}</strong>
                <span className="settings-hint">{t('first.localSheet.point3Body')}</span>
              </div>
            </li>
          </ul>

          {localError !== '' && <p className="settings-err" role="alert">{localError}</p>}

          <div className="row between gap-2 wrap" style={{ alignItems: 'center' }}>
            <Button
              variant="secondary"
              icon={AiMark}
              disabled={localBusy}
              onClick={() => launchBootstrapAgent('setup-local', 'local')}
            >
              {t('first.local.agentBtn')}
            </Button>
            <Button
              variant="primary"
              disabled={localBusy}
              onClick={() => void startLocalMode()}
            >
              {localBusy ? t('first.busy') : t('first.localSheet.startBtn')}
            </Button>
          </div>
        </div>
      </Overlay>

      {/* ================= OVERLAY 6: SINGLE UNIFIED SETUP GUIDE ================= */}
      <Overlay open={sheet === 'guide'} onClose={() => setSheet(null)} title={t('serverGuide.title')} wide>
        <ServerSetupGuide defaultOpen defaultTab="installed" />
      </Overlay>

      {/* ================= OVERLAY 7: DISCONNECT CONFIRMATION ================= */}
      <Overlay
        open={sheet === 'confirm-disconnect'}
        onClose={() => { if (!disconnectBusy) setSheet(null) }}
        title={t('live.server.disconnectConfirm.title')}
        compact
      >
        <div className="stack gap-4">
          <p className="confirm-body" style={{ margin: 0 }}>
            {t('live.server.disconnectConfirm.body', { url: hubDisplayUrl })}
          </p>
          <div className="onb-info-callout">
            <ArrowLeftRight size={14} aria-hidden />
            <span className="settings-hint">{t('live.server.disconnectConfirm.switchTip')}</span>
          </div>
          <div className="row between gap-2 wrap" style={{ alignItems: 'center' }}>
            <Button
              variant="ghost"
              size="sm"
              disabled={disconnectBusy}
              onClick={() => openConnectSheet('code')}
            >
              {t('live.server.switchCard.title')}
            </Button>
            <div className="row gap-2">
              <Button variant="ghost" disabled={disconnectBusy} onClick={() => setSheet(null)}>
                {t('common.cancel')}
              </Button>
              <Button variant="danger" icon={Unplug} disabled={disconnectBusy} onClick={() => void confirmDisconnect()}>
                {disconnectBusy ? t('live.server.disconnecting') : t('live.server.disconnectConfirm.ok')}
              </Button>
            </div>
          </div>
        </div>
      </Overlay>

      {/* ================= DESKTOP BOOTSTRAP SETUP AGENT MODALS ================= */}
      <QuickApiModal
        open={quickApiOpen}
        onBack={() => {
          setQuickApiOpen(false)
          if (agentReturnSheet) setSheet(agentReturnSheet)
        }}
        onClose={() => {
          setQuickApiOpen(false)
          setAgentReturnSheet(null)
        }}
        onReadyApi={(info) => {
          setDesktopModelReady(true)
          setDesktopModelCount(info.models.length)
          setQuickApiOpen(false)
          setAgentEngine('api')
          setAgentModalOpen(true)
        }}
        onUseLocalCli={(cliId) => {
          setQuickApiOpen(false)
          setAgentEngine('cli')
          setAgentCliId(cliId)
          setAgentModalOpen(true)
        }}
      />
      <SetupAgentModal
        open={agentModalOpen}
        mode={agentModalMode}
        engine={agentEngine}
        cliId={agentCliId}
        onBack={() => {
          setAgentModalOpen(false)
          if (agentReturnSheet) setSheet(agentReturnSheet)
        }}
        onClose={() => {
          setAgentModalOpen(false)
          setAgentReturnSheet(null)
        }}
        onConnected={(nextHub, nextMode, remoteServerUrl) => {
          if (!isSameHubConfig(getHub(), nextHub)) {
            docSync.reset()
            setHub(nextHub)
            invalidateAllCatalogs()
          }
          const resolvedUrl = remoteServerUrl && !isLoopbackUrl(remoteServerUrl)
            ? remoteServerUrl
            : (!isLoopbackUrl(nextHub.url) ? nextHub.url : undefined)
          setPublicUrl(resolvedUrl)
          const cur = getPrefs()
          setPrefs({ setup: { ...cur.setup, mode: nextMode, serverUrl: nextMode === 'remote' ? (resolvedUrl || '') : '' } })
          toast(t('live.server.join.ok'), { tone: 'ok' })
        }}
      />
      <MigrationConflictModal
        open={migration.open}
        inspection={migration.inspection}
        busy={migration.busy}
        progress={migration.progress}
        error={migration.error}
        onConfirm={migration.confirmPlan}
        onCancel={migration.cancel}
      />
      {desktop && window.aaUpdater && (
        <ServerUpgradeModal
          open={serverUpgradeOpen}
          onClose={() => setServerUpgradeOpen(false)}
          onUpgraded={() => {
            invalidateAllCatalogs()
            void refreshRemoteServerVersion()
            if (hub) void test(hub)
          }}
        />
      )}
    </div>
  )
}
