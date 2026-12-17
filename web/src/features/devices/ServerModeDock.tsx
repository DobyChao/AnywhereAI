/**
 * Permanent bottom-left Server Mode Dock for the Desktop Chat sidebar:
 * - Local Mode (loopback hub / `prefs.setup.mode === 'local'` / demo mode):
 *   Before the user has opened it once (`!prefs.serverDockSeen`), renders an inviting card
 *   (`● 本地版 · 推荐部署 · 部署 7×24 服务器版 · 合盖不掉线 · 手机与多电脑同步 →`).
 *   Once clicked/opened (`prefs.serverDockSeen === true`), persists and collapses into a sleek 1-line
 *   compact card (`● 本地版 | 部署 7×24 ›`).
 *   Clicking either state opens a concise Deploy Overlay explaining 3 key benefits (合盖不掉线 / 多电脑协同 / 手机随时拍板)
 *   with 3 real actions: (1) AI Assistant 1-click deploy (`SetupAgentModal` / `#/settings/server`),
 *   (2) Connect existing server via connection code (`exchangeConnectionCode` / `bridge.joinRemote`),
 *   (3) Copy one-line `install-server.sh` command.
 * - Remote 7×24 Mode:
 *   Renders a calm status strip (`● 7×24 服务器版 · 全设备助手在线同步`) linking to `#/settings/server`.
 */
import { useEffect, useState, type JSX } from 'react'
import {
  AlertTriangle,
  ArrowRight,
  ChevronRight,
  ClipboardPaste,
  Cloud,
  Laptop,
  Link2,
  MessageSquare,
  Moon,
  Plug,
  Smartphone,
  Terminal,
} from 'lucide-react'
import { Copy } from '../../ui/icons'
import { AutoGrowTextarea, Button, Overlay, Pill } from '../../ui'
import type { PageId } from '../../lib/router'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { getHub, setHub, useDemoMode, useHub, type HubConfig } from '../../lib/api'
import { isApiError } from '../../lib/api/client'
import { invalidateAllCatalogs } from '../../lib/api/catalog'
import { exchangeConnectionCode, isLoopbackUrl, parseConnectionCode } from '../../lib/api/join'
import { getAppVersion } from '../../lib/appVersion'
import { checkServer, resolveDesktopModelConfigured, setupValue, subscribeDesktopModelConfigured, type MigrationInspectionResult } from '../../lib/setup'
import { copyText, readClipboardText } from '../../lib/clipboard'
import { docSync } from '../live/docSync'
import { errText } from '../live/errors'
import { getPrefs, setPrefs, usePrefs } from '../../pages/settings/prefs'
import { QuickApiModal } from '../../pages/settings/QuickApiModal'
import { SetupAgentModal } from '../../pages/settings/SetupAgentModal'
import { formatMigrationReportToast } from '../../lib/migration'
import { isSameHubConfig } from '../../lib/migrationHydrate'
import { MigrationConflictModal } from './MigrationConflictModal'
import { reopenPendingMigrationModal } from './PendingMigrationHost'
import { useDesktopRemoteMigration } from './useDesktopRemoteMigration'
import './devices-agents-modal.css'

const INSTALL_ONE_LINER = 'curl -fsSL https://github.com/Fanzy27/AnywhereAI/releases/latest/download/install-server.sh | sudo bash'

export interface ServerModeDockProps {
  go: (p: PageId, param?: string) => void
  onOpenDevicesAdd?: () => void
  onModeChange?: (info: ServerDockModeInfo) => void
}

export interface ServerDockModeInfo {
  kind: 'local' | 'remote'
  hostLabel: string
}

const hostLabelOf = (rawUrl: string): string => {
  try {
    return new URL(rawUrl).host || rawUrl
  } catch {
    return rawUrl
  }
}

export function detectServerDockMode(opts: {
  hub: HubConfig | null
  setupMode?: 'local' | 'remote'
  desktopMode?: 'local' | 'remote'
  desktopServerUrl?: string
  isDesktop?: boolean
  isDemo?: boolean
  windowOrigin?: string
}): ServerDockModeInfo {
  if (opts.isDemo || !opts.hub) {
    return { kind: 'local', hostLabel: '' }
  }
  const deskUrl = opts.desktopServerUrl?.trim() ?? ''
  if (deskUrl && !isLoopbackUrl(deskUrl)) {
    return { kind: 'remote', hostLabel: hostLabelOf(deskUrl) }
  }
  if (opts.desktopMode === 'remote' && deskUrl) {
    return { kind: 'remote', hostLabel: hostLabelOf(deskUrl) }
  }
  if (opts.desktopMode === 'local') {
    return { kind: 'local', hostLabel: '' }
  }
  const hubUrl = opts.hub.url?.trim() ?? ''
  if (hubUrl && hubUrl !== '/' && !isLoopbackUrl(hubUrl)) {
    return { kind: 'remote', hostLabel: hostLabelOf(hubUrl) }
  }
  if (!opts.isDesktop && (hubUrl === '' || hubUrl === '/')) {
    const origin = opts.windowOrigin?.trim() ?? ''
    if (origin && !isLoopbackUrl(origin)) {
      return { kind: 'remote', hostLabel: hostLabelOf(origin) }
    }
  }
  if (opts.setupMode === 'local' || isLoopbackUrl(hubUrl)) {
    return { kind: 'local', hostLabel: '' }
  }
  return { kind: 'local', hostLabel: '' }
}

export function ServerModeDock({ go, onOpenDevicesAdd, onModeChange }: ServerModeDockProps): JSX.Element {
  const t = useT()
  const { toast } = useStore()
  const hub = useHub()
  const demo = useDemoMode()
  const prefs = usePrefs()
  const bridge = typeof window !== 'undefined' ? window.aaSetup : undefined
  const isDesktop = Boolean(bridge)

  const [desktopMode, setDesktopMode] = useState<'local' | 'remote' | undefined>(undefined)
  const [desktopServerUrl, setDesktopServerUrl] = useState<string | undefined>(undefined)
  const [desktopModelReady, setDesktopModelReady] = useState(false)
  const [pendingMigration, setPendingMigration] = useState<MigrationInspectionResult | null>(null)

  const [upgradeOpen, setUpgradeOpen] = useState(false)
  const [connectOpen, setConnectOpen] = useState(false)
  const [joinCode, setJoinCode] = useState('')
  const [connectBusy, setConnectBusy] = useState(false)
  const [connectError, setConnectError] = useState('')
  const [localSwitching, setLocalSwitching] = useState(false)

  const [quickApiOpen, setQuickApiOpen] = useState(false)
  const [setupAgentOpen, setSetupAgentOpen] = useState(false)
  const [setupAgentEngine, setSetupAgentEngine] = useState<'api' | 'cli'>('api')
  const [setupAgentCliId, setSetupAgentCliId] = useState<'claude' | 'codex'>('claude')

  useEffect(() => {
    return subscribeDesktopModelConfigured((info) => {
      if (info.configured) setDesktopModelReady(true)
    })
  }, [])

  useEffect(() => {
    if (!bridge) return
    let alive = true
    const refreshStatus = () => {
      void bridge.status().then((r) => {
        if (!alive || !r.ok) return
        setDesktopMode(r.value.mode)
        setDesktopServerUrl(r.value.serverUrl)
        setDesktopModelReady(Boolean(r.value.model?.configured))
        setPendingMigration(r.value.pendingMigration ?? null)
      }).catch(() => undefined)
    }
    refreshStatus()
    const offPending = bridge.onPendingMigrationChanged?.((next) => {
      if (!alive) return
      setPendingMigration(next ?? null)
      refreshStatus()
    })
    return () => {
      alive = false
      offPending?.()
    }
  }, [bridge, hub?.url, hub?.token, prefs.setup.mode, upgradeOpen, setupAgentOpen])

  const modeInfo = detectServerDockMode({
    hub,
    setupMode: prefs.setup.mode,
    desktopMode,
    desktopServerUrl,
    isDesktop,
    isDemo: demo,
    windowOrigin: typeof window !== 'undefined' ? window.location.origin : undefined,
  })

  useEffect(() => {
    onModeChange?.(modeInfo)
  }, [onModeChange, modeInfo.kind, modeInfo.hostLabel])

  const launchAiDeploy = async () => {
    setUpgradeOpen(false)
    if (bridge?.bootstrapStart) {
      const ready = await resolveDesktopModelConfigured(bridge, desktopModelReady)
      if (ready) {
        setDesktopModelReady(true)
        setSetupAgentEngine('api')
        setSetupAgentOpen(true)
      } else {
        setQuickApiOpen(true)
      }
      return
    }
    go('settings', 'server')
  }

  const handlePasteCode = async () => {
    if (connectBusy) return
    const res = await readClipboardText()
    if (res.ok) {
      setJoinCode(res.text)
      setConnectError('')
      return
    }
    toast(t(res.reason === 'empty' ? 'scan.pasteEmpty' : 'scan.pasteDenied'))
  }

  const finalizeRemoteHub = async (
    nextHub: HubConfig,
    targetUrl: string,
    report?: import('../../lib/setup').MigrationReport | null,
    alreadyHydrated = false,
  ) => {
    const checked = await checkServer(nextHub)
    if (!alreadyHydrated || !isSameHubConfig(getHub(), checked.hub)) {
      docSync.reset()
      setHub(checked.hub)
      invalidateAllCatalogs()
    }
    const cur = getPrefs()
    const cleanUrl = isLoopbackUrl(targetUrl) ? '' : targetUrl
    setPrefs({ setup: { ...cur.setup, mode: 'remote', serverUrl: cleanUrl } })
    setDesktopMode('remote')
    setDesktopServerUrl(cleanUrl || undefined)
    setJoinCode('')
    setConnectOpen(false)
    setUpgradeOpen(false)
    toast(formatMigrationReportToast(t, report), { tone: 'ok' })
  }

  const migration = useDesktopRemoteMigration({
    bridge,
    onCompleted: async (res) => {
      await finalizeRemoteHub(res.hub, res.url, res.report, Boolean(res.hydrated))
    },
  })

  const handleConnectCode = async () => {
    const raw = joinCode.trim()
    if (!raw || connectBusy) return
    setConnectError('')
    const parsed = parseConnectionCode(raw)
    if (!parsed) {
      setConnectError(t('first.join.invalid'))
      return
    }
    setConnectBusy(true)
    try {
      if (bridge) {
        await migration.startRemoteConnect({ url: parsed.url, code: parsed.code })
      } else {
        const joined = await exchangeConnectionCode(parsed, { appVersion: getAppVersion() })
        const nextHub: HubConfig = { url: parsed.url, token: joined.clientToken ?? joined.deviceToken }
        await finalizeRemoteHub(nextHub, parsed.url)
      }
    } catch (e) {
      const code = isApiError(e) ? e.code : (e instanceof Error && /^E_[A-Z_]+$/.test(e.message) ? e.message : 'E_NETWORK')
      setConnectError(code === 'E_CONNECTION_CODE' ? t('first.join.invalid') : errText(t, code))
    } finally {
      setConnectBusy(false)
    }
  }

  const handleCopyOneLiner = async () => {
    const ok = await copyText(INSTALL_ONE_LINER)
    toast(t(ok ? 'serverSetup.copied' : 'sources.copyFailed'), { tone: ok ? 'ok' : 'danger' })
  }

  const handleSwitchToLocal = async () => {
    if (!bridge?.startLocal || localSwitching || connectBusy) return
    setLocalSwitching(true)
    setConnectError('')
    try {
      const started = await setupValue(bridge.startLocal())
      const checked = await checkServer(started.hub)
      docSync.reset()
      setHub(checked.hub)
      invalidateAllCatalogs()
      const cur = getPrefs()
      setPrefs({ setup: { ...cur.setup, mode: 'local', serverUrl: '' }, serverDockSeen: true })
      setDesktopMode('local')
      setDesktopServerUrl(undefined)
      setUpgradeOpen(false)
      toast(t('serverDock.switchLocal.ok'), { tone: 'ok' })
    } catch (e) {
      const code = isApiError(e) ? e.code : (e instanceof Error && /^E_[A-Z_]+$/.test(e.message) ? e.message : 'E_NETWORK')
      setConnectError(errText(t, code))
    } finally {
      setLocalSwitching(false)
    }
  }

  const openServerOverlay = () => {
    setConnectError('')
    setUpgradeOpen(true)
    if (!prefs.serverDockSeen) {
      setPrefs({ serverDockSeen: true })
    }
  }

  return (
    <>
      <div className="server-dock-wrap">
        {modeInfo.kind === 'local' ? (
          prefs.serverDockSeen ? (
            <button
              type="button"
              className="server-dock-card is-local is-local-compact"
              data-testid="server-mode-dock"
              data-mode="local"
              data-dock-compact="true"
              title={`${t('serverDock.localBadge')} · ${t('serverDock.upgradeTitle')}`}
              onClick={openServerOverlay}
            >
              <span className="server-dock-compact-lead">
                <span className="server-dock-dot" aria-hidden />
                <span className="server-dock-compact-title">{t('serverDock.localBadge')}</span>
              </span>
              <span className="server-dock-compact-cta">
                <span>{t('serverDock.compactCta')}</span>
                <ChevronRight size={12} strokeWidth={2} className="server-dock-compact-chev" aria-hidden />
              </span>
            </button>
          ) : (
            <button
              type="button"
              className="server-dock-card is-local"
              data-testid="server-mode-dock"
              data-mode="local"
              data-dock-compact="false"
              onClick={openServerOverlay}
            >
              <span className="server-dock-top">
                <span className="server-dock-status">
                  <span className="server-dock-dot" aria-hidden />
                  <span>{t('serverDock.localBadge')}</span>
                </span>
                <span className="server-dock-pill">{t('serverDock.upgradeBadge')}</span>
              </span>
              <span className="server-dock-cta">
                <span className="server-dock-cta-lead">
                  <Cloud size={14} strokeWidth={1.85} aria-hidden />
                  <span>{t('serverDock.upgradeTitle')}</span>
                </span>
                <ArrowRight size={14} className="server-dock-cta-arrow" aria-hidden />
              </span>
              <span className="server-dock-sub">{t('serverDock.upgradeSub')}</span>
            </button>
          )
        ) : (
          <>
            <button
              type="button"
              className="server-dock-card is-remote"
              data-testid="server-mode-dock"
              data-mode="remote"
              title={modeInfo.hostLabel ? `${t('serverDock.remoteTitle')} · ${modeInfo.hostLabel}` : t('serverDock.remoteTitle')}
              onClick={openServerOverlay}
            >
              <span className="server-dock-dot" aria-hidden />
              <span className="server-dock-remote-copy">
                <span className="server-dock-remote-title">{t('serverDock.remoteTitle')}</span>
                <span className="server-dock-remote-host">
                  {modeInfo.hostLabel || t('serverDock.remoteSub')}
                </span>
              </span>
              <span className="server-dock-manage">{t('serverDock.manage')}</span>
            </button>
            {pendingMigration && (
              <button
                type="button"
                className="server-dock-mig-alert"
                data-testid="server-dock-pending-migration"
                onClick={() => reopenPendingMigrationModal()}
              >
                <AlertTriangle size={12} aria-hidden />
                <span className="grow">{t('migration.dock.pendingBadge')}</span>
                <span className="server-dock-mig-cta">{t('migration.dock.resolveBtn')}</span>
              </button>
            )}
          </>
        )}
      </div>

      {/* ================= SERVER UPGRADE / MANAGE MODAL ================= */}
      <Overlay
        open={upgradeOpen}
        onClose={() => { if (!connectBusy && !localSwitching) setUpgradeOpen(false) }}
        title={t(modeInfo.kind === 'remote' ? 'serverDock.modal.remoteTitle' : 'serverDock.modal.title')}
        wide
      >
        <div className="stack gap-4" data-testid="server-upgrade-modal" data-modal-mode={modeInfo.kind}>
          {modeInfo.kind === 'remote' ? (
            <div className="server-dock-remote-status" data-testid="server-remote-status-card">
              <div className="row between gap-3 wrap" style={{ alignItems: 'center' }}>
                <div className="row gap-3" style={{ alignItems: 'center', minWidth: 0, flex: 1 }}>
                  <span className="server-dock-dot" aria-hidden />
                  <div className="stack gap-05" style={{ minWidth: 0 }}>
                    <strong>{t('serverDock.modal.remoteConnected')}</strong>
                    <span className="settings-hint" style={{ margin: 0 }}>
                      {modeInfo.hostLabel || t('serverDock.remoteSub')}
                    </span>
                  </div>
                </div>
                {bridge?.startLocal && (
                  <Button
                    variant="secondary"
                    size="sm"
                    icon={Laptop}
                    disabled={localSwitching || connectBusy}
                    onClick={() => void handleSwitchToLocal()}
                  >
                    {t(localSwitching ? 'first.busy' : 'serverDock.switchLocal.btn')}
                  </Button>
                )}
              </div>
              {connectError && !connectOpen && <p className="settings-err" role="alert" style={{ margin: '8px 0 0' }}>{connectError}</p>}
            </div>
          ) : (
            <>
              <p className="settings-hint" style={{ margin: 0 }}>{t('serverDock.modal.lead')}</p>

              {/* 3 Concise Benefits */}
              <div className="server-upgrade-benefits">
                <div className="server-upgrade-benefit">
                  <span className="server-upgrade-benefit-ic" aria-hidden><Moon size={15} /></span>
                  <strong>{t('serverDock.benefit1.title')}</strong>
                  <span>{t('serverDock.benefit1.sub')}</span>
                </div>
                <div className="server-upgrade-benefit">
                  <span className="server-upgrade-benefit-ic" aria-hidden><Laptop size={15} /></span>
                  <strong>{t('serverDock.benefit2.title')}</strong>
                  <span>{t('serverDock.benefit2.sub')}</span>
                </div>
                <div className="server-upgrade-benefit">
                  <span className="server-upgrade-benefit-ic" aria-hidden><Smartphone size={15} /></span>
                  <strong>{t('serverDock.benefit3.title')}</strong>
                  <span>{t('serverDock.benefit3.sub')}</span>
                </div>
              </div>
            </>
          )}

          {/* Action 1: AI Assistant 1-click deploy */}
          <div className="server-upgrade-action-box is-featured">
            <div className="row between gap-3 wrap" style={{ alignItems: 'center' }}>
              <div className="row gap-3" style={{ alignItems: 'flex-start', flex: 1, minWidth: 200 }}>
                <span className="onb-option-icon is-accent" aria-hidden><MessageSquare size={17} /></span>
                <div className="stack gap-1">
                  <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                    <strong>{t('serverDock.action.aiDeploy')}</strong>
                    <Pill tone="accent">{t('live.server.recommended')}</Pill>
                  </div>
                  <span className="settings-hint">{t('serverDock.action.aiDeploySub')}</span>
                </div>
              </div>
              <Button variant="primary" size="sm" icon={ArrowRight} onClick={launchAiDeploy}>
                {t('serverDock.action.aiDeployBtn')}
              </Button>
            </div>
          </div>

          {/* Action 2: Connect Existing Server (Connection Code) */}
          <div className="server-upgrade-action-box">
            <div className="row between gap-3 wrap" style={{ alignItems: 'center' }}>
              <div className="row gap-3" style={{ alignItems: 'flex-start', flex: 1, minWidth: 200 }}>
                <span className="onb-option-icon" aria-hidden><Link2 size={17} /></span>
                <div className="stack gap-1">
                  <strong>{t('serverDock.action.connect')}</strong>
                  <span className="settings-hint">{t('serverDock.action.connectSub')}</span>
                </div>
              </div>
              <Button
                variant="secondary"
                size="sm"
                icon={Plug}
                onClick={() => {
                  setConnectOpen((v) => !v)
                  setConnectError('')
                }}
              >
                {t(connectOpen ? 'first.ai.collapse' : 'serverDock.action.connectBtn')}
              </Button>
            </div>

            {connectOpen && (
              <div className="stack gap-2" style={{ paddingTop: 4 }}>
                <div className="server-upgrade-connect-row">
                  <AutoGrowTextarea
                    className="textarea"
                    minRows={1}
                    value={joinCode}
                    readOnly={connectBusy}
                    placeholder={t('first.join.placeholder')}
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                    onChange={(e) => {
                      if (connectBusy) return
                      setJoinCode(e.target.value)
                      setConnectError('')
                    }}
                  />
                  <div className="row gap-1">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      icon={ClipboardPaste}
                      disabled={connectBusy}
                      onClick={() => void handlePasteCode()}
                    >
                      {t('mobileSetup.pasteShort')}
                    </Button>
                    <Button
                      type="button"
                      variant="primary"
                      size="sm"
                      disabled={connectBusy || joinCode.trim() === ''}
                      onClick={() => void handleConnectCode()}
                    >
                      {t(connectBusy ? 'first.busy' : 'first.server.connect')}
                    </Button>
                  </div>
                </div>
                {connectError && <p className="settings-err" role="alert" style={{ margin: 0 }}>{connectError}</p>}
              </div>
            )}
          </div>

          {/* Action 3: Copy One-Line install-server.sh Command */}
          <div className="server-upgrade-action-box">
            <div className="row gap-2" style={{ alignItems: 'center' }}>
              <Terminal size={15} aria-hidden />
              <strong style={{ fontSize: 13 }}>{t('serverDock.action.copyCmd')}</strong>
            </div>
            <div className="onb-cmd-box">
              <code>{INSTALL_ONE_LINER}</code>
              <Button size="sm" variant="secondary" icon={Copy} onClick={() => void handleCopyOneLiner()}>
                {t('common.copy')}
              </Button>
            </div>
          </div>

          <div className="row between gap-2 wrap" style={{ alignItems: 'center' }}>
            {onOpenDevicesAdd ? (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setUpgradeOpen(false)
                  onOpenDevicesAdd()
                }}
              >
                {t('serverDock.action.addSshInstead')}
              </Button>
            ) : <span />}
            <Button
              variant="ghost"
              size="sm"
              icon={ArrowRight}
              onClick={() => {
                setUpgradeOpen(false)
                go('settings', 'server')
              }}
            >
              {t('serverDock.action.openServerSettings')}
            </Button>
          </div>
        </div>
      </Overlay>

      {/* Desktop AI Deploy flows (reused identically from Server.tsx & Onboarding.tsx) */}
      {isDesktop && (
        <>
          <QuickApiModal
            open={quickApiOpen}
            onBack={() => {
              setQuickApiOpen(false)
              setUpgradeOpen(true)
            }}
            onClose={() => setQuickApiOpen(false)}
            onReadyApi={() => {
              setDesktopModelReady(true)
              setQuickApiOpen(false)
              setSetupAgentEngine('api')
              setSetupAgentOpen(true)
            }}
            onUseLocalCli={(cliId) => {
              setQuickApiOpen(false)
              setSetupAgentEngine('cli')
              setSetupAgentCliId(cliId)
              setSetupAgentOpen(true)
            }}
          />
          <SetupAgentModal
            open={setupAgentOpen}
            mode="install-remote"
            engine={setupAgentEngine}
            cliId={setupAgentCliId}
            onBack={() => {
              setSetupAgentOpen(false)
              setUpgradeOpen(true)
            }}
            onClose={() => setSetupAgentOpen(false)}
            onConnected={async (nextHub, nextMode, nextRemoteUrl) => {
              try {
                const checked = await checkServer(nextHub)
                if (!isSameHubConfig(getHub(), checked.hub)) {
                  docSync.reset()
                  setHub(checked.hub)
                  invalidateAllCatalogs()
                }
                const cleanUrl = nextRemoteUrl && !isLoopbackUrl(nextRemoteUrl) ? nextRemoteUrl : ''
                const cur = getPrefs()
                setPrefs({ setup: { ...cur.setup, mode: nextMode, serverUrl: cleanUrl } })
                setDesktopMode(nextMode)
                setDesktopServerUrl(cleanUrl || undefined)
                toast(t('live.server.join.ok'), { tone: 'ok' })
              } catch (e) {
                const code = isApiError(e) ? e.code : 'E_NETWORK'
                toast(errText(t, code), { tone: 'danger' })
              }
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
        </>
      )}
    </>
  )
}
