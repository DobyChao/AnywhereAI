import { useCallback, useEffect, useRef, useState } from 'react'
import { AlertTriangle, ArrowUpCircle, CheckCircle2, FolderKey, RefreshCw, RotateCcw, ServerCog, ShieldCheck } from 'lucide-react'
import { Button, Overlay, Pill, cx } from '../../ui'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { extractHostnameSafe, isServerUpgradeBusy, managedServerMatchesUrl } from './updateModel'
import {
  cancelPendingUnifiedRestart,
  completePendingHotReloadIfArmed,
  installAndRestartUpdate,
  markServerDoneToastShown,
  onManualServerUpgradeCompleted,
  reloadStagedWebBundle,
  useAppUpdate,
} from './useAppUpdate'
import type {
  ServerInspectResult,
  ServerUpgradeContext,
  ServerUpgradeProgressEvent,
  ServerUpgradeResult,
} from './updateModel'

type AuthMode = 'keyFile' | 'alias' | 'password'
const UPGRADE_STEPS = ['preflight', 'download', 'backup', 'switch', 'verify'] as const

export interface ServerUpgradeModalProps {
  open: boolean
  onClose: () => void
  onUpgraded?: () => void
}

export function ServerUpgradeModal({ open, onClose, onUpgraded }: ServerUpgradeModalProps) {
  const t = useT()
  const { toast } = useStore()
  const { state: appUpdateState, serverSummary, pendingHotReloadAfterServer, pendingRestartAfterSshServer } = useAppUpdate()
  const bridge = window.aaUpdater

  const lastHydratedServerUrlRef = useRef<string | null>(null)
  const [ctx, setCtx] = useState<ServerUpgradeContext | null>(null)
  const [authMode, setAuthMode] = useState<AuthMode>('keyFile')
  const [host, setHost] = useState('')
  const [user, setUser] = useState('root')
  const [port, setPort] = useState('22')
  const [sshAlias, setSshAlias] = useState('')
  const [keyPath, setKeyPath] = useState('')
  const [password, setPassword] = useState('')
  const [passphrase, setPassphrase] = useState('')
  const [sudoPassword, setSudoPassword] = useState('')
  const [mirror, setMirror] = useState('')

  const [inspectBusy, setInspectBusy] = useState(false)
  const [inspectError, setInspectError] = useState<{ code: string; detail?: string } | null>(null)
  const [inspected, setInspected] = useState<ServerInspectResult | null>(null)
  const [forceActive, setForceActive] = useState(false)

  const [upgrading, setUpgrading] = useState(false)
  const [progress, setProgress] = useState<ServerUpgradeProgressEvent | null>(null)
  const [logLines, setLogLines] = useState<string[]>([])
  const [result, setResult] = useState<ServerUpgradeResult | null>(null)

  // Hydrate saved non-sensitive SSH coordinates from setup when opening modal.
  // Safety invariant: only prefill from `managedServer` when it matches the currently connected `serverUrl`.
  useEffect(() => {
    if (!open || !bridge) return
    let alive = true
    setInspectError(null)
    setResult(null)
    setForceActive(false)
    void bridge.getServerContext().then((r) => {
      if (!alive || !r.ok) return
      const v = r.value
      setCtx(v)
      const serverChanged = Boolean(lastHydratedServerUrlRef.current && v.serverUrl && lastHydratedServerUrlRef.current !== v.serverUrl)
      lastHydratedServerUrlRef.current = v.serverUrl
      if (serverChanged) {
        setInspected(null)
        setProgress(null)
        setLogLines([])
        setHost('')
        setSshAlias('')
      }
      const ms = v.managedServer && managedServerMatchesUrl(v.managedServer, v.serverUrl, v.sshHosts)
        ? v.managedServer
        : null
      if (ms) {
        if (ms.authMode === 'alias' && ms.sshAlias) {
          setAuthMode('alias')
          setSshAlias(ms.sshAlias)
        } else if (ms.authMode === 'password') {
          setAuthMode('password')
        } else {
          setAuthMode('keyFile')
        }
        if (ms.host) setHost(ms.host)
        if (ms.user) setUser(ms.user)
        if (ms.port) setPort(String(ms.port))
        if (ms.keyPath) setKeyPath(ms.keyPath)
      } else if (v.serverUrl && (serverChanged || !host)) {
        try {
          const parsed = new URL(v.serverUrl)
          if (parsed.hostname && parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
            const want = extractHostnameSafe(parsed.hostname)
            const matchedAlias = want
              ? v.sshHosts.find((h) => extractHostnameSafe(h.hostName) === want || h.alias.trim().toLowerCase() === want)
              : undefined
            if (matchedAlias?.alias) {
              setAuthMode('alias')
              setSshAlias(matchedAlias.alias)
            } else {
              setAuthMode('keyFile')
              setHost(parsed.hostname)
            }
          }
        } catch { /* ignore */ }
      }
      if (!ms?.keyPath && v.sshKeys.length > 0 && (serverChanged || !keyPath)) {
        setKeyPath(`~/.ssh/${v.sshKeys[0]}`)
      }
    }).catch(() => undefined)
    return () => { alive = false }
  }, [open, bridge]) // eslint-disable-line react-hooks/exhaustive-deps

  // Subscribe to live server upgrade progress events
  useEffect(() => {
    if (!open || !bridge) return
    return bridge.onServerProgress((ev) => {
      if (ev.phase === 'log') {
        setLogLines((prev) => [...prev.slice(-24), ev.message])
        return
      }
      setProgress(ev)
      if (ev.message) {
        setLogLines((prev) => [...prev.slice(-24), `[${ev.phase}] ${ev.message}`])
      }
    })
  }, [open, bridge])

  const buildSshPayload = useCallback(() => ({
    authMode,
    ...(authMode === 'alias'
      ? { sshAlias: sshAlias.trim() }
      : {
          host: host.trim(),
          user: user.trim() || 'root',
          port: Number(port) || 22,
        }),
    ...(authMode === 'keyFile' && keyPath.trim() ? { keyPath: keyPath.trim() } : {}),
    ...(authMode === 'keyFile' && passphrase ? { passphrase } : {}),
    ...(authMode === 'password' && password ? { password } : {}),
    ...(sudoPassword ? { sudoPassword } : {}),
    ...(mirror.trim() ? { mirror: mirror.trim() } : {}),
  }), [authMode, sshAlias, host, user, port, keyPath, passphrase, password, sudoPassword, mirror])

  const canConnectSsh = authMode === 'alias' ? sshAlias.trim().length > 0 : host.trim().length > 0

  const pickKey = async () => {
    if (!window.aaSetup?.pickSshKeyFile) return
    const res = await window.aaSetup.pickSshKeyFile()
    if (res.ok && !res.value.canceled && res.value.path) {
      setKeyPath(res.value.path)
    }
  }

  const runInspect = async () => {
    if (!bridge || !canConnectSsh || inspectBusy || upgrading) return
    setInspectBusy(true)
    setInspectError(null)
    setResult(null)
    setForceActive(false)
    try {
      const res = await bridge.inspectServer(buildSshPayload())
      if (res.ok) {
        setInspected(res.value)
      } else {
        setInspected(null)
        setInspectError({ code: res.error.code, detail: res.error.detail || res.error.message })
      }
    } catch (err) {
      setInspected(null)
      setInspectError({ code: 'E_SSH_UNREACHABLE', detail: err instanceof Error ? err.message : String(err) })
    } finally {
      setInspectBusy(false)
    }
  }

  const runUpgrade = async () => {
    if (!bridge || !inspected || upgrading) return
    setUpgrading(true)
    setResult(null)
    setLogLines([])
    setProgress({ phase: 'preflight', percent: 5, message: t('serverUpgrade.step.preflight') })
    try {
      const res = await bridge.upgradeServer({
        ...buildSshPayload(),
        confirmed: true,
        serverArch: inspected.serverArch,
        ...(inspected.latestVersion ? { targetVersion: inspected.latestVersion } : {}),
        ...(inspected.bundleAsset?.url ? { bundleUrl: inspected.bundleAsset.url } : {}),
        ...(inspected.bundleAsset?.sha256 ? { bundleSha256: inspected.bundleAsset.sha256 } : {}),
        force: forceActive,
      })
      if (res.ok) {
        setResult(res.value)
        if (res.value.ok) {
          const targetVer = res.value.toVersion || inspected.latestVersion || ''
          if (targetVer) {
            markServerDoneToastShown(`${targetVer}:${serverSummary.autoState.updatedAt || Date.now()}`)
          }
          toast(
            t('serverUpgrade.result.okBody', {
              from: res.value.fromVersion || inspected.currentVersion || '?',
              to: res.value.toVersion || inspected.latestVersion || '?',
            }),
            { tone: 'ok' },
          )
          setInspected((prev) => prev
            ? { ...prev, currentVersion: res.value.toVersion || prev.latestVersion, updateAvailable: false, alreadyUpToDate: true }
            : prev)
          void onManualServerUpgradeCompleted(res.value.toVersion || inspected.latestVersion)
          onUpgraded?.()
        }
      } else {
        setResult({
          ok: false,
          code: res.error.code,
          message: res.error.message,
          detail: res.error.detail,
          rolledBack: false,
        })
      }
    } catch (err) {
      setResult({
        ok: false,
        code: 'E_SERVER_UPGRADE_FAILED',
        message: err instanceof Error ? err.message : String(err),
        rolledBack: false,
      })
    } finally {
      setUpgrading(false)
    }
  }

  const formatServerErr = (code?: string): string => {
    if (!code) return t('serverUpgrade.err.generic')
    const key = `serverUpgrade.err.${code}`
    const translated = t(key)
    return translated === key ? t('serverUpgrade.err.generic') : translated
  }

  const bgUpgrading = !upgrading && Boolean(ctx?.upgrading || isServerUpgradeBusy(serverSummary.autoState))
  const hasStagedHotReload = Boolean(
    appUpdateState.webHotUpdate?.phase === 'staged' || appUpdateState.webHotUpdate?.pendingReload || pendingHotReloadAfterServer,
  )
  const hasReadyDesktopRestart = Boolean(
    appUpdateState.phase === 'downloaded' && (pendingRestartAfterSshServer || !hasStagedHotReload),
  )

  const handleClose = () => {
    if (upgrading) return
    const shouldFinishHotReload = Boolean(result?.ok && pendingHotReloadAfterServer)
    if (!result?.ok && pendingRestartAfterSshServer) {
      cancelPendingUnifiedRestart()
    }
    onClose()
    if (shouldFinishHotReload) {
      void completePendingHotReloadIfArmed()
    }
  }

  const activeStepIdx = progress
    ? UPGRADE_STEPS.indexOf(progress.phase as (typeof UPGRADE_STEPS)[number])
    : -1

  const canStartUpgrade = Boolean(
    inspected
    && inspected.installed
    && inspected.latestVersion
    && !upgrading
    && !bgUpgrading
    && inspected.updateAvailable
    && !inspected.alreadyUpToDate
    && (inspected.activeSessionsCount === 0 || forceActive),
  )

  return (
    <Overlay
      open={open}
      onClose={handleClose}
      title={t('serverUpgrade.modal.title')}
      wide
    >
      <div className="stack gap-4" data-testid="server-upgrade-modal">
        <p className="settings-hint" style={{ margin: 0 }}>{t('serverUpgrade.modal.lead')}</p>

        {bgUpgrading && (
          <div className="aa-upd-callout is-warn" data-testid="server-upgrade-bg-busy">
            <AlertTriangle size={15} className="aa-upd-callout-ic" aria-hidden />
            <span>{t('serverUpgrade.status.bgUpgrading')}</span>
          </div>
        )}

        {/* SSH Connection Form */}
        <div className="stack gap-3" style={{ padding: '12px 14px', borderRadius: 10, background: 'var(--surface-2)', border: '1px solid var(--line)' }}>
          <div className="row between gap-2 wrap" style={{ alignItems: 'center' }}>
            <strong style={{ fontSize: 'var(--fs-ui)' }}>{t('serverUpgrade.ssh.heading')}</strong>
            {ctx?.managedServer && <Pill tone="accent">{t('serverUpgrade.ssh.auth.' + authMode)}</Pill>}
          </div>
          {ctx?.managedServer && (
            <span className="settings-hint">{t('serverUpgrade.ssh.savedHint')}</span>
          )}

          <div className="ssh-auth-tabs" role="tablist" aria-label={t('serverUpgrade.ssh.authMode')}>
            {(['keyFile', 'alias', 'password'] as const).map((m) => (
              <button
                key={m}
                type="button"
                role="tab"
                aria-selected={authMode === m}
                disabled={upgrading}
                className={cx('ssh-auth-tab', authMode === m && 'is-on')}
                onClick={() => setAuthMode(m)}
              >
                {t(`serverUpgrade.ssh.auth.${m}`)}
              </button>
            ))}
          </div>

          {authMode === 'alias' ? (
            <label className="agent-setup-field">
              <span className="field-label">{t('serverUpgrade.ssh.alias')}</span>
              <input
                className="input"
                value={sshAlias}
                disabled={upgrading}
                placeholder={ctx?.sshHosts[0]?.alias || 'my-server'}
                onChange={(e) => setSshAlias(e.target.value)}
              />
            </label>
          ) : (
            <div className="row gap-2 wrap">
              <label className="agent-setup-field grow" style={{ minWidth: 180 }}>
                <span className="field-label">{t('serverUpgrade.ssh.host')}</span>
                <input
                  className="input"
                  value={host}
                  disabled={upgrading}
                  placeholder="203.0.113.10"
                  onChange={(e) => setHost(e.target.value)}
                />
              </label>
              <label className="agent-setup-field" style={{ width: 120 }}>
                <span className="field-label">{t('serverUpgrade.ssh.user')}</span>
                <input
                  className="input"
                  value={user}
                  disabled={upgrading}
                  placeholder="root"
                  onChange={(e) => setUser(e.target.value)}
                />
              </label>
              <label className="agent-setup-field" style={{ width: 84 }}>
                <span className="field-label">{t('serverUpgrade.ssh.port')}</span>
                <input
                  className="input"
                  value={port}
                  disabled={upgrading}
                  placeholder="22"
                  onChange={(e) => setPort(e.target.value)}
                />
              </label>
            </div>
          )}

          {authMode === 'keyFile' && (
            <div className="row gap-2 wrap" style={{ alignItems: 'flex-end' }}>
              <label className="agent-setup-field grow" style={{ minWidth: 200 }}>
                <span className="field-label">{t('serverUpgrade.ssh.keyPath')}</span>
                <input
                  className="input"
                  value={keyPath}
                  disabled={upgrading}
                  placeholder="~/.ssh/id_ed25519"
                  onChange={(e) => setKeyPath(e.target.value)}
                />
              </label>
              <Button size="sm" variant="secondary" icon={FolderKey} disabled={upgrading} onClick={() => void pickKey()}>
                {t('serverUpgrade.ssh.pickKey')}
              </Button>
            </div>
          )}

          {authMode === 'keyFile' && (
            <label className="agent-setup-field">
              <span className="field-label">{t('serverUpgrade.ssh.passphrase')}</span>
              <input
                className="input"
                type="password"
                autoComplete="off"
                value={passphrase}
                disabled={upgrading}
                onChange={(e) => setPassphrase(e.target.value)}
              />
            </label>
          )}

          {authMode === 'password' && (
            <label className="agent-setup-field">
              <span className="field-label">{t('serverUpgrade.ssh.password')}</span>
              <input
                className="input"
                type="password"
                autoComplete="off"
                value={password}
                disabled={upgrading}
                onChange={(e) => setPassword(e.target.value)}
              />
            </label>
          )}

          <div className="row gap-2 wrap">
            {user.trim() !== 'root' && authMode !== 'alias' && (
              <label className="agent-setup-field grow" style={{ minWidth: 180 }}>
                <span className="field-label">{t('serverUpgrade.ssh.sudoPassword')}</span>
                <input
                  className="input"
                  type="password"
                  autoComplete="off"
                  value={sudoPassword}
                  disabled={upgrading}
                  onChange={(e) => setSudoPassword(e.target.value)}
                />
              </label>
            )}
            <label className="agent-setup-field grow" style={{ minWidth: 180 }}>
              <span className="field-label">{t('serverUpgrade.ssh.mirror')}</span>
              <input
                className="input"
                value={mirror}
                disabled={upgrading}
                placeholder="https://ghfast.top/"
                onChange={(e) => setMirror(e.target.value)}
              />
            </label>
          </div>

          <div className="row gap-2" style={{ justifyContent: 'flex-end' }}>
            <Button
              size="sm"
              variant="secondary"
              icon={RefreshCw}
              disabled={!canConnectSsh || inspectBusy || upgrading || bgUpgrading}
              data-testid="server-upgrade-inspect-btn"
              onClick={() => void runInspect()}
            >
              {inspectBusy ? t('serverUpgrade.action.inspecting') : t('serverUpgrade.action.inspect')}
            </Button>
          </div>
        </div>

        {/* Inspect Error */}
        {inspectError && (
          <div className="aa-upd-callout is-err" role="alert" data-testid="server-upgrade-inspect-err">
            <AlertTriangle size={15} className="aa-upd-callout-ic" aria-hidden />
            <div className="stack gap-1">
              <span>{formatServerErr(inspectError.code)}</span>
              {inspectError.detail && <span style={{ opacity: 0.85, wordBreak: 'break-word' }}>{inspectError.detail}</span>}
            </div>
          </div>
        )}

        {/* Inspected Server Summary */}
        {inspected && (
          <div className="stack gap-3" data-testid="server-upgrade-summary">
            <dl className="settings-kv">
              <dt>{t('serverUpgrade.status.current')}</dt>
              <dd className="num"><code>v{inspected.currentVersion || 'unknown'}</code> ({inspected.serverArch} · {inspected.serviceManager})</dd>
              <dt>{t('serverUpgrade.status.target')}</dt>
              <dd className="num">
                {inspected.latestVersion ? <code>v{inspected.latestVersion}</code> : '—'}
                {' '}
                {inspected.updateAvailable
                  ? <Pill tone="accent">{t('update.pill.available')}</Pill>
                  : inspected.alreadyUpToDate
                    ? <Pill tone="ok">{t('update.devices.upToDate')}</Pill>
                    : null}
              </dd>
              <dt>{t('serverUpgrade.status.dbMode')}</dt>
              <dd>{t(`serverUpgrade.status.dbMode.${inspected.dbMode}`)}</dd>
              <dt>{t('serverUpgrade.status.disk')}</dt>
              <dd className="num">{inspected.diskFreeMb} MB</dd>
              <dt>{t('serverUpgrade.status.migrations')}</dt>
              <dd>{t(inspected.hasNewMigrations ? 'serverUpgrade.status.migrationsYes' : 'serverUpgrade.status.migrationsNo')}</dd>
            </dl>

            {inspected.alreadyUpToDate && !result && (
              <div className="aa-upd-callout is-safe">
                <CheckCircle2 size={15} className="aa-upd-callout-ic" aria-hidden />
                <span>{t('serverUpgrade.status.alreadyLatest', { version: inspected.currentVersion || inspected.latestVersion || '' })}</span>
              </div>
            )}

            {!inspected.latestVersion && !result && (
              <div className="aa-upd-callout is-warn" data-testid="server-upgrade-no-manifest">
                <AlertTriangle size={15} className="aa-upd-callout-ic" aria-hidden />
                <span>{t('serverUpgrade.status.manifestUnavailable')}</span>
              </div>
            )}

            {inspected.activeSessionsCount > 0 && !result?.ok && (
              <div className="stack gap-2">
                <div className="aa-upd-callout is-warn">
                  <AlertTriangle size={15} className="aa-upd-callout-ic" aria-hidden />
                  <span>{t('serverUpgrade.status.activeSessions', { n: inspected.activeSessionsCount })}</span>
                </div>
                <label className="server-confirm-check">
                  <input
                    type="checkbox"
                    checked={forceActive}
                    disabled={upgrading}
                    onChange={(e) => setForceActive(e.target.checked)}
                  />
                  <span>{t('serverUpgrade.status.forceConfirm')}</span>
                </label>
              </div>
            )}
          </div>
        )}

        {/* Live Progress */}
        {(upgrading || progress) && (
          <div className="aa-upd-progress-card" data-testid="server-upgrade-progress">
            <div className="aa-upd-progress-top">
              <span>{progress?.message || t('serverUpgrade.action.upgrading')}</span>
              <span>{progress && progress.percent >= 0 ? `${progress.percent}%` : ''}</span>
            </div>
            <div
              className="aa-upd-bar-track"
              role="progressbar"
              aria-valuenow={progress && progress.percent >= 0 ? progress.percent : undefined}
              aria-valuemin={0}
              aria-valuemax={100}
            >
              <div
                className={cx('aa-upd-bar-fill', upgrading && (!progress || progress.percent <= 0) && 'is-indeterminate')}
                style={progress && progress.percent >= 0 ? { width: `${Math.max(4, progress.percent)}%` } : undefined}
              />
            </div>
            <div className="row gap-2 wrap" style={{ marginTop: 4 }}>
              {UPGRADE_STEPS.map((st, idx) => {
                const done = result?.ok || (activeStepIdx > idx)
                const active = upgrading && progress?.phase === st
                return (
                  <Pill key={st} tone={done ? 'ok' : active ? 'accent' : undefined}>
                    {t(`serverUpgrade.step.${st}`)}
                  </Pill>
                )
              })}
              {progress?.phase === 'rollback' && (
                <Pill tone="danger">{t('serverUpgrade.step.rollback')}</Pill>
              )}
            </div>
          </div>
        )}

        {/* Upgrade Result (Success OR Rollback-Verified Failure) */}
        {result && result.ok && (
          <div className="aa-upd-callout is-safe" role="status" data-testid="server-upgrade-ok">
            <ShieldCheck size={16} className="aa-upd-callout-ic" aria-hidden />
            <div className="stack gap-1">
              <strong>{t('serverUpgrade.result.okTitle')}</strong>
              <span>{t('serverUpgrade.result.okBody', { from: result.fromVersion || '?', to: result.toVersion || '?' })}</span>
              {result.backupPath && <span style={{ opacity: 0.85 }}>{t('serverUpgrade.result.backupAt', { path: result.backupPath })}</span>}
            </div>
          </div>
        )}

        {result && !result.ok && (
          <div className="aa-upd-callout is-err" role="alert" data-testid="server-upgrade-fail">
            <RotateCcw size={16} className="aa-upd-callout-ic" aria-hidden />
            <div className="stack gap-1" style={{ minWidth: 0, flex: 1 }}>
              <strong>{t('serverUpgrade.result.failTitle')}</strong>
              <span>{formatServerErr(result.code)}</span>
              {result.rolledBack && result.rollbackHealthy && (
                <span style={{ color: 'var(--ok-ink, var(--ok))' }}>
                  {t('serverUpgrade.result.rolledBackOk', { version: result.restoredVersion || inspected?.currentVersion || '?' })}
                </span>
              )}
              {result.rolledBack && !result.rollbackHealthy && (
                <span>
                  {t('serverUpgrade.result.rolledBackWarn', {
                    version: result.restoredVersion || inspected?.currentVersion || '?',
                    path: result.backupPath || '/var/lib/anywhereai/backups',
                  })}
                </span>
              )}
              {!result.rolledBack && (
                <span>{t('serverUpgrade.result.notTouched')}</span>
              )}
              {result.detail && <span style={{ opacity: 0.85, wordBreak: 'break-word' }}>{result.detail}</span>}
              {(result.logTail || logLines.length > 0) && (
                <details style={{ marginTop: 4 }}>
                  <summary style={{ cursor: 'pointer' }}>{t('serverUpgrade.result.logTitle')}</summary>
                  <pre style={{ margin: '6px 0 0', padding: 8, borderRadius: 8, background: 'var(--surface)', maxHeight: 150, overflow: 'auto', fontSize: 11, whiteSpace: 'pre-wrap' }}>
                    {result.logTail || logLines.join('\n')}
                  </pre>
                </details>
              )}
            </div>
          </div>
        )}

        {/* Footer Actions */}
        <div className="row between gap-2 wrap" style={{ alignItems: 'center' }}>
          <span className="settings-hint">
            <ServerCog size={13} style={{ verticalAlign: '-2px', marginRight: 5 }} aria-hidden />
            {t('serverUpgrade.card.sub')}
          </span>
          <div className="row gap-2">
            {upgrading ? (
              <Button size="sm" variant="secondary" onClick={() => void bridge?.cancelServerUpgrade()}>
                {t('serverUpgrade.action.cancel')}
              </Button>
            ) : (
              <Button size="sm" variant="ghost" onClick={handleClose}>
                {t('serverUpgrade.action.close')}
              </Button>
            )}
            {result?.ok && hasStagedHotReload && (
              <Button
                size="sm"
                variant="primary"
                icon={RotateCcw}
                data-testid="server-upgrade-reload-ui-btn"
                onClick={() => {
                  onClose()
                  void reloadStagedWebBundle()
                }}
              >
                {t('serverUpgrade.action.reloadUi')}
              </Button>
            )}
            {result?.ok && !hasStagedHotReload && hasReadyDesktopRestart && (
              <Button
                size="sm"
                variant="primary"
                icon={RotateCcw}
                data-testid="server-upgrade-restart-app-btn"
                onClick={() => {
                  onClose()
                  void installAndRestartUpdate()
                }}
              >
                {t(appUpdateState.installKind === 'installer' ? 'update.action.launchInstaller' : 'update.action.restartNow')}
              </Button>
            )}
            {inspected && inspected.installed && inspected.latestVersion && inspected.updateAvailable && !inspected.alreadyUpToDate && !result?.ok && (
              <Button
                size="sm"
                variant="primary"
                icon={ArrowUpCircle}
                disabled={!canStartUpgrade}
                data-testid="server-upgrade-start-btn"
                onClick={() => void runUpgrade()}
              >
                {upgrading
                  ? t('serverUpgrade.action.upgrading')
                  : t(
                      inspected.activeSessionsCount > 0 ? 'serverUpgrade.action.forceStart' : 'serverUpgrade.action.start',
                      { version: inspected.latestVersion || '' },
                    )}
              </Button>
            )}
          </div>
        </div>
      </div>
    </Overlay>
  )
}
