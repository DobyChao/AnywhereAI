/**
 * Agent-first & guided SSH server setup panel (used in both Onboarding and Settings › Server):
 * 1. Interactive AI Agent setup (bundled desktop DSH assistant, connected Chief, or external AI Agent prompt).
 *    Credentials (passwords, passphrases, pasted private keys) are NEVER embedded in prompts or chat drafts.
 * 2. Guided desktop SSH installer supporting ALL credential forms:
 *    - SSH password (+ optional sudo password) via ephemeral SSH_ASKPASS
 *    - SSH private key file (auto-detected chips + native file picker + optional passphrase)
 *    - Pasted private key content (ephemeral 0600 temp file, wiped immediately after SSH)
 *    - Local ~/.ssh/config host alias
 * 3. Two-phase safety workflow:
 *    - Phase 1: Read-only preflight probe (`probeServer`) showing OS/arch/RAM/disk, host key SHA-256 fingerprint,
 *      sudo mode, existing install, firewall/ports, blockers, and explicit server changes requiring user confirmation.
 *    - Phase 2: Real streaming progress (`onProvisionProgress`), structured failure suggestions, and verified
 *      post-install connectivity (including safe SSH tunnel / explicit LAN HTTP options when no domain is set).
 */
import { useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  FileKey2,
  FolderOpen,
  KeyRound,
  Loader2,
  Lock,
  MessageSquare,
  ShieldCheck,
  Terminal,
  Wrench,
} from 'lucide-react'
import { Bot, Check, Copy, RefreshCw, Search, Server, AiMark } from '../../ui/icons'
import { copyText } from '../../lib/clipboard'
import { Button, Pill, cx } from '../../ui'
import type { PageId } from '../../lib/router'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { isApiError } from '../../lib/api/client'
import {
  SetupActionError,
  checkServer,
  resolveDesktopModelConfigured,
  setupValue,
  subscribeDesktopModelConfigured,
  type ServerProbeResult,
  type ServerProvisionProgress,
  type ServerProvisionResult,
  type SshHostEntry,
} from '../../lib/setup'
import { getHub, setHub, useHub, type HubConfig } from '../../lib/api'
import { errText } from '../../features/live/errors'
import { CHIEF_SESSION, prefillDraft } from '../../features/chat/prefill'
import { ServerSetupGuide } from './ServerSetupGuide'
import { QuickApiModal } from './QuickApiModal'
import { SetupAgentModal } from './SetupAgentModal'
import type { BootstrapAgentMode } from '../../lib/setup'
import { formatMigrationReportToast } from '../../lib/migration'
import { isSameHubConfig } from '../../lib/migrationHydrate'
import { MigrationConflictModal } from '../../features/devices/MigrationConflictModal'
import { useDesktopRemoteMigration } from '../../features/devices/useDesktopRemoteMigration'

export type SshAuthMode = 'password' | 'keyFile' | 'keyPaste' | 'alias'

export interface AgentSetupChatProps {
  go?: (p: PageId, param?: string) => void
  onOpenAssistant?: (sessionId: string) => void
  onConfigureModel?: () => void
  onConnected?: (hub: HubConfig, verified?: { devices: number; documents: number; latencyMs: number }, serverUrl?: string) => void | Promise<void>
  agentMode?: BootstrapAgentMode
  /** `'full'` (default, Settings › Server) shows Agent hero + guide + folded SSH form; `'ssh'` renders the guided SSH installer directly open inside an overlay. */
  view?: 'full' | 'ssh'
}

export interface TargetPromptInfo {
  sshAlias?: string
  host: string
  user: string
  port: string
  keyPath: string
  domain: string
  authMode?: SshAuthMode
  error?: string
}

function formatTargetLines(lang: 'zh' | 'en', opts: TargetPromptInfo): string[] {
  const details: string[] = []
  if (opts.sshAlias?.trim()) {
    details.push(lang === 'zh'
      ? `- 本机 SSH 配置别名：\`${opts.sshAlias.trim()}\`（连接时请使用 \`ssh -F <用户主目录>/.ssh/config ${opts.sshAlias.trim()}\`）`
      : `- Local SSH config alias: \`${opts.sshAlias.trim()}\` (connect via \`ssh -F <userHome>/.ssh/config ${opts.sshAlias.trim()}\`)`)
  }
  if (opts.host.trim()) details.push(lang === 'zh' ? `- 服务器地址：${opts.host.trim()}` : `- Server host: ${opts.host.trim()}`)
  if (opts.user.trim()) details.push(lang === 'zh' ? `- SSH 用户名：${opts.user.trim()}` : `- SSH user: ${opts.user.trim()}`)
  if (opts.port.trim() && opts.port.trim() !== '22') details.push(lang === 'zh' ? `- SSH 端口：${opts.port.trim()}` : `- SSH port: ${opts.port.trim()}`)
  if (opts.authMode === 'keyFile' && opts.keyPath.trim()) {
    details.push(lang === 'zh' ? `- SSH 私钥路径：${opts.keyPath.trim()}` : `- SSH private key path: ${opts.keyPath.trim()}`)
  } else if (opts.authMode === 'password') {
    details.push(lang === 'zh'
      ? '- 凭证方式：SSH 密码（注意：请勿要求我在对话中发送密码，请指导我用本地表单或 ssh-copy-id 配好密钥）'
      : '- Auth method: SSH password (NOTE: never ask me to send passwords in chat; guide me via the local form or ssh-copy-id)')
  } else if (opts.authMode === 'keyPaste') {
    details.push(lang === 'zh'
      ? '- 凭证方式：私钥内容（注意：请勿要求我在对话中粘贴私钥正文）'
      : '- Auth method: pasted private key (NOTE: never ask me to paste raw private key contents in chat)')
  } else if (opts.keyPath.trim()) {
    details.push(lang === 'zh' ? `- SSH 私钥路径：${opts.keyPath.trim()}` : `- SSH private key path: ${opts.keyPath.trim()}`)
  }
  if (opts.domain.trim()) details.push(lang === 'zh' ? `- 域名：${opts.domain.trim()}` : `- Domain: ${opts.domain.trim()}`)
  return details
}

export function buildBundledDshPrompt(lang: 'zh' | 'en', opts: TargetPromptInfo) {
  const details = formatTargetLines(lang, opts)
  if (lang === 'zh') {
    return [
      '请使用 `anywhere-server-setup` 技能，一步步帮我配置并部署我的 AnywhereAI 个人服务器。',
      ...(details.length ? ['', '目标服务器信息（请先只读核对连通性与环境，动手改动前列明变更并等我确认）：', ...details] : []),
      ...(opts.error ? ['', `刚才安装遇到报错：${opts.error}，请先帮我排查并给出下一步建议。`] : []),
    ].join('\n')
  }
  return [
    'Please use the `anywhere-server-setup` skill to walk me through configuring and deploying my personal AnywhereAI server.',
    ...(details.length ? ['', 'Target server details (run read-only checks first and list planned changes for confirmation before modifying anything):', ...details] : []),
    ...(opts.error ? ['', `Installation failed with: ${opts.error}. Please diagnose and guide me through the fix first.`] : []),
  ].join('\n')
}

export function buildExternalAgentPrompt(lang: 'zh' | 'en', opts: TargetPromptInfo) {
  const details = formatTargetLines(lang, opts)
  if (lang === 'zh') {
    return [
      '请帮我完成 AnywhereAI 个人服务器的配置与部署（请勿要求我在聊天里粘贴密码或私钥正文）：',
      ...(details.length ? ['', '目标服务器信息：', ...details] : []),
      ...(opts.error ? ['', `刚才安装遇到报错：${opts.error}，请优先帮我排查并修复。`] : []),
      '',
      '请按顺序帮我处理：',
      '1. 如果我还没配好 SSH 密钥，先教我从云厂商控制台下载密钥或用 ssh-copy-id 配好免密登录，再核对主机指纹与 SSH 连通性。',
      '2. 只读检查系统（Linux x86_64/arm64、是否容器/有无 systemd、公网或内网网络环境、curl、tar、内存/磁盘、sudo 权限、是否已有旧安装和端口）。',
      '3. 在改动服务器前，先向我列出所有将进行的改动（安装/升级 /opt/anywhereai、systemd 或容器轻量守护托管、HTTPS 或内网直连端口）并等我确认；若为公司内网主机，请使用纯内网 HTTP 直连，不要使用 SSH -L 端口转发或 VPN/隧道。',
      '4. 执行官方安装脚本（`install-server.sh --print-json`），不仅要验证 `/healthz` 连通，还**必须验证内置总管 `anywhereai-chief` 正常运行且 `/var/lib/anywhereai-chief/node/device-token.json` 与 `status.json` 就绪**（若遇到总管未出现/500/配对码过期/`203/EXEC` 等常见坑请直接排查修好），明确告知我最终运行模式（容器托管命令 / 内网直连说明），并把电脑与手机连接码清晰发给我（同时告诉我以后随时可用 `sudo anywhereai-code` 获取新连接码或令牌）。',
    ].join('\n')
  }
  return [
    'Please help me configure and deploy my personal AnywhereAI server (never ask me to paste passwords or private key contents into chat):',
    ...(details.length ? ['', 'Target server details:', ...details] : []),
    ...(opts.error ? ['', `Installation failed with: ${opts.error}. Please diagnose and fix this first.`] : []),
    '',
    'Please walk through:',
    '1. If SSH key login is not ready yet, guide me to get a key from my cloud console or run ssh-copy-id, then verify host key fingerprint and SSH connectivity.',
    '2. Run read-only checks first (Linux x86_64/arm64, container/systemd status, public vs intranet network, curl, tar, RAM/disk, sudo access, existing install, firewall/ports).',
    '3. Before modifying the server, list every planned change (/opt/anywhereai, systemd or container lightweight supervisor, Caddy/HTTPS or direct intranet HTTP port) and wait for my confirmation. For corporate intranet hosts, use direct intranet HTTP only — never SSH -L port forwarding or VPN tunnels.',
    '4. Run the official installer (`install-server.sh --print-json`), verify BOTH `/healthz` AND that the built-in Chief (`anywhereai-chief`) is active with `/var/lib/anywhereai-chief/node/device-token.json` and a healthy `status.json` (fix any Chief startup/sync/pairing/Node-path issues before concluding), clearly report the deployment mode (supervisor commands / intranet notes), and return the computer & mobile connection codes (plus note that `sudo anywhereai-code` can mint fresh codes or client tokens anytime).',
  ].join('\n')
}

export function getInstallFailureSuggestions(code: string): string[] {
  switch (code) {
    case 'E_SSH_AUTH':
      return ['serverSetup.fix.auth1', 'serverSetup.fix.auth2', 'serverSetup.fix.auth3']
    case 'E_SSH_KEY_PUBLIC':
      return ['serverSetup.fix.keyPub1', 'serverSetup.fix.keyPub2']
    case 'E_SSH_KEY_PPK':
      return ['serverSetup.fix.keyPpk1']
    case 'E_SSH_KEY_PERMS':
      return ['serverSetup.fix.keyPerms1']
    case 'E_SSH_KEY_FORMAT':
    case 'E_SSH_KEY_MISSING':
      return ['serverSetup.fix.keyFmt1', 'serverSetup.fix.keyFmt2']
    case 'E_SSH_HOST_KEY_CHANGED':
      return ['serverSetup.fix.hostKey1', 'serverSetup.fix.hostKey2']
    case 'E_SSH_SUDO':
      return ['serverSetup.fix.sudo1', 'serverSetup.fix.sudo2']
    case 'E_SSH_UNREACHABLE':
    case 'E_SSH_TIMEOUT':
      return ['serverSetup.fix.net1', 'serverSetup.fix.net2']
    case 'E_INSTALL_DOWNLOAD':
      return ['serverSetup.fix.dl1', 'serverSetup.fix.dl2']
    case 'E_INSTALL_HEALTH':
    case 'E_INSTALL_CHIEF_FAILED':
    case 'E_INSTALL_NO_CARD':
      return ['serverSetup.fix.health1', 'serverSetup.fix.health2']
    default:
      return ['serverSetup.fix.generic1', 'serverSetup.fix.generic2']
  }
}

interface FailureState {
  code: string
  phase?: string
  detail?: string
}

export function AgentSetupChat({ go, onOpenAssistant, onConfigureModel, onConnected, agentMode = 'install-remote', view = 'full' }: AgentSetupChatProps) {
  const t = useT()
  const hub = useHub()
  const { lang, toast } = useStore()
  const bridge = window.aaSetup
  const desktop = Boolean(bridge)
  const sshOnly = view === 'ssh'

  const [quickApiOpen, setQuickApiOpen] = useState(false)
  const [setupAgentOpen, setSetupAgentOpen] = useState(false)
  const [setupEngine, setSetupEngine] = useState<'api' | 'cli'>('api')
  const [setupCliId, setSetupCliId] = useState<'claude' | 'codex'>('claude')
  const [setupErrorContext, setSetupErrorContext] = useState<string | undefined>(undefined)
  const [manualFormOpen, setManualFormOpen] = useState(sshOnly)

  const [sshHosts, setSshHosts] = useState<SshHostEntry[]>([])
  const [sshScanning, setSshScanning] = useState(false)
  const [sshQuery, setSshQuery] = useState('')
  const [sshExpanded, setSshExpanded] = useState(false)
  const [selectedAlias, setSelectedAlias] = useState<string>('')

  const [authMode, setAuthMode] = useState<SshAuthMode>('password')
  const [host, setHost] = useState('')
  const [user, setUser] = useState('root')
  const [port, setPort] = useState('22')
  const [keyPath, setKeyPath] = useState('')
  const [keyContent, setKeyContent] = useState('')
  const [passphrase, setPassphrase] = useState('')
  const [password, setPassword] = useState('')
  const [sudoPassword, setSudoPassword] = useState('')
  const [domain, setDomain] = useState('')
  const [servicePort, setServicePort] = useState('8787')
  const [sshKeys, setSshKeys] = useState<string[]>([])
  const [modelConfigured, setModelConfigured] = useState<boolean | null>(null)

  const [openingAgent, setOpeningAgent] = useState(false)
  const [agentNeedModel, setAgentNeedModel] = useState(false)
  const [agentError, setAgentError] = useState('')

  const [probing, setProbing] = useState(false)
  const [probe, setProbe] = useState<ServerProbeResult | null>(null)
  const [confirmed, setConfirmed] = useState(false)

  const [busy, setBusy] = useState(false)
  const [progress, setProgress] = useState<ServerProvisionProgress | null>(null)
  const [logs, setLogs] = useState<string[]>([])
  const [failure, setFailure] = useState<FailureState | null>(null)
  const [card, setCard] = useState<ServerProvisionResult | null>(null)
  const [connectingUrl, setConnectingUrl] = useState(false)
  const [verifiedInfo, setVerifiedInfo] = useState<{ url: string; devices: number; documents: number; latencyMs: number } | null>(null)

  useEffect(() => {
    return subscribeDesktopModelConfigured((info) => {
      if (info.configured) setModelConfigured(true)
    })
  }, [])

  // Clear ephemeral secrets when unmounting.
  useEffect(() => () => {
    setPassword('')
    setPassphrase('')
    setSudoPassword('')
    setKeyContent('')
  }, [])

  // Auto-detect local SSH config hosts, SSH keys, and desktop model readiness on mount.
  useEffect(() => {
    if (!bridge) return
    let live = true
    void setupValue(bridge.status()).then((s) => {
      if (!live) return
      const keys = s.sshKeys ?? []
      setSshKeys(keys)
      if (keys.length > 0) {
        setKeyPath((cur) => (cur === '' ? keys[0] : cur))
        setAuthMode((cur) => (cur === 'password' && !host ? 'keyFile' : cur))
      }
      if (Array.isArray(s.sshHosts)) setSshHosts(s.sshHosts)
      setModelConfigured(Boolean(s.model?.configured))
    }).catch(() => undefined)
    return () => { live = false }
  }, [bridge]) // eslint-disable-line react-hooks/exhaustive-deps

  // Subscribe to real streaming install progress events from desktop main process.
  useEffect(() => {
    if (!bridge?.onProvisionProgress) return
    return bridge.onProvisionProgress((evt) => {
      setProgress(evt)
      if (evt.logLine) {
        setLogs((prev) => [...prev.slice(-7), evt.logLine!])
      }
    })
  }, [bridge])

  const resetProbe = () => {
    setProbe(null)
    setConfirmed(false)
    setFailure(null)
  }

  const rescanSsh = async () => {
    if (!bridge?.scanSshHosts || sshScanning) return
    setSshScanning(true)
    try {
      const hosts = await setupValue(bridge.scanSshHosts())
      setSshHosts(hosts)
    } catch { /* keep previous list */ } finally {
      setSshScanning(false)
    }
  }

  const pickSshHost = (entry: SshHostEntry) => {
    resetProbe()
    if (selectedAlias === entry.alias) {
      setSelectedAlias('')
      setAuthMode(sshKeys.length > 0 ? 'keyFile' : 'password')
      return
    }
    setSelectedAlias(entry.alias)
    setAuthMode('alias')
    setHost(entry.hostName)
    setUser(entry.user || 'root')
    setPort(String(entry.port ?? 22))
    setKeyPath(entry.identityFile ?? '')
  }

  const clearSelectedHost = () => {
    resetProbe()
    setSelectedAlias('')
    setAuthMode(sshKeys.length > 0 ? 'keyFile' : 'password')
    if (!keyPath && sshKeys.length > 0) setKeyPath(sshKeys[0])
  }

  const pickKeyFile = async () => {
    if (!bridge?.pickSshKeyFile || busy || probing) return
    try {
      const res = await setupValue(bridge.pickSshKeyFile())
      if (!res.canceled && res.path) {
        setKeyPath(res.path)
        setAuthMode('keyFile')
        resetProbe()
      }
    } catch { /* ignore */ }
  }

  const filteredSshHosts = useMemo(() => {
    const q = sshQuery.trim().toLowerCase()
    if (!q) return sshHosts
    return sshHosts.filter((h) =>
      h.alias.toLowerCase().includes(q)
      || h.hostName.toLowerCase().includes(q)
      || (h.user && h.user.toLowerCase().includes(q))
      || h.source.toLowerCase().includes(q),
    )
  }, [sshHosts, sshQuery])

  const visibleSshHosts = sshQuery.trim() || sshExpanded ? filteredSshHosts : filteredSshHosts.slice(0, 6)
  const selectedEntry = sshHosts.find((h) => h.alias === selectedAlias)

  // Prompt info strictly omits password / passphrase / sudoPassword / keyContent!
  const currentPromptInfo = (errContext?: string): TargetPromptInfo => ({
    ...(selectedAlias && authMode === 'alias' ? { sshAlias: selectedAlias } : {}),
    host,
    user,
    port,
    keyPath: authMode === 'keyFile' ? keyPath : '',
    domain,
    authMode,
    ...(errContext ? { error: errContext } : {}),
  })

  const openChatAgent = async (errContext?: string) => {
    setAgentError('')
    setAgentNeedModel(false)

    // Preferred zero-Postgres conversational Bootstrap Agent (also handles SSH failure troubleshooting
    // without falling back to legacy openAssistant/local-DSH).
    if (bridge?.bootstrapStart) {
      setSetupErrorContext(errContext || undefined)
      const ready = await resolveDesktopModelConfigured(bridge, Boolean(modelConfigured))
      if (ready) {
        setModelConfigured(true)
        setSetupEngine('api')
        setSetupAgentOpen(true)
      } else {
        setQuickApiOpen(true)
      }
      return
    }

    if (bridge) {
      setOpeningAgent(true)
      try {
        const opened = await setupValue(bridge.openAssistant({ purpose: 'server-setup' }))
        setHub(opened.hub)
        prefillDraft(opened.sessionId, buildBundledDshPrompt(lang, currentPromptInfo(errContext)))
        if (onOpenAssistant) onOpenAssistant(opened.sessionId)
        else go?.('chat', opened.sessionId)
      } catch (e) {
        const code = isApiError(e) ? e.code : (e instanceof Error && /^E_/.test(e.message) ? e.message : 'E_SETUP_FAILED')
        if (code === 'E_MODEL_REQUIRED') setQuickApiOpen(true)
        else setAgentError(code)
      } finally {
        setOpeningAgent(false)
      }
      return
    }

    if (hub && go) {
      prefillDraft(CHIEF_SESSION, buildExternalAgentPrompt(lang, currentPromptInfo(errContext)))
      go('chat', CHIEF_SESSION)
    }
  }

  const copyPromptForAgent = async (errContext?: string) => {
    const prompt = buildExternalAgentPrompt(lang, currentPromptInfo(errContext))
    if (await copyText(prompt)) toast(t('serverSetup.agentHero.copied'), { tone: 'ok' })
    else toast(t('live.err.E_INTERNAL'), { tone: 'danger' })
  }

  const buildPayload = (includeConfirm: boolean) => {
    const usingAlias = authMode === 'alias' && Boolean(selectedAlias)
    const portNum = port.trim() ? Number(port.trim()) : 22
    const svcPortNum = servicePort.trim() ? Number(servicePort.trim()) : 8787
    return {
      authMode,
      ...(usingAlias ? { sshAlias: selectedAlias } : { host: host.trim() }),
      ...(user.trim() ? { user: user.trim() } : {}),
      ...(port.trim() ? { port: portNum } : {}),
      ...(authMode === 'keyFile' && keyPath.trim() ? { keyPath: keyPath.trim() } : {}),
      ...(authMode === 'keyPaste' && keyContent.trim() ? { keyContent } : {}),
      ...((authMode === 'keyFile' || authMode === 'keyPaste') && passphrase ? { passphrase } : {}),
      ...(authMode === 'password' && password ? { password } : {}),
      ...(sudoPassword ? { sudoPassword } : {}),
      ...(domain.trim() ? { domain: domain.trim() } : {}),
      ...(svcPortNum !== 8787 ? { servicePort: svcPortNum } : {}),
      ...(includeConfirm ? { confirmed } : {}),
    }
  }

  const validateClientInput = (): string | null => {
    const usingAlias = authMode === 'alias' && Boolean(selectedAlias)
    const trimmedHost = host.trim()
    if (authMode === 'alias' && !usingAlias) return 'E_SERVER_ADDRESS'
    if (!usingAlias && (!/^[A-Za-z0-9.:[\]-]{1,253}$/.test(trimmedHost) || trimmedHost.startsWith('-'))) return 'E_SERVER_ADDRESS'
    if (user.trim() && !/^(root|[A-Za-z_][A-Za-z0-9._-]{0,63})$/.test(user.trim())) return 'E_SSH_USER'
    const portNum = port.trim() ? Number(port.trim()) : 22
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return 'E_VALIDATION'
    const svcPortNum = servicePort.trim() ? Number(servicePort.trim()) : 8787
    if (!Number.isInteger(svcPortNum) || svcPortNum < 1 || svcPortNum > 65535) return 'E_VALIDATION'
    if (authMode === 'password' && !password) return 'E_SSH_PASSWORD_REQUIRED'
    if (authMode === 'keyFile' && !keyPath.trim()) return 'E_SSH_KEY_MISSING'
    if (authMode === 'keyPaste' && !keyContent.trim()) return 'E_SSH_KEY_MISSING'
    return null
  }

  const extractFailure = (e: unknown, fallback = 'E_SSH_FAILED'): FailureState => {
    if (e instanceof SetupActionError) {
      return { code: e.code, phase: e.phase, detail: e.detail }
    }
    if (isApiError(e)) return { code: e.code }
    if (e instanceof Error && /^E_[A-Z_]+$/.test(e.message)) return { code: e.message }
    return { code: fallback }
  }

  const runProbe = async () => {
    if (!bridge?.probeServer) { setFailure({ code: 'E_DESKTOP_REQUIRED' }); return }
    const bad = validateClientInput()
    if (bad) { setFailure({ code: bad }); return }
    setProbing(true)
    setFailure(null)
    setProbe(null)
    setConfirmed(false)
    setCard(null)
    setVerifiedInfo(null)
    try {
      const res = await setupValue(bridge.probeServer(buildPayload(false)))
      setProbe(res)
    } catch (e) {
      setFailure(extractFailure(e))
    } finally {
      setProbing(false)
    }
  }

  const migration = useDesktopRemoteMigration({
    bridge,
    onCompleted: async (res) => {
      const checked = await checkServer(res.hub)
      if (!res.hydrated || !isSameHubConfig(getHub(), checked.hub)) {
        setHub(checked.hub)
      }
      setVerifiedInfo({
        url: res.url,
        devices: checked.devices,
        documents: checked.documents,
        latencyMs: checked.latencyMs,
      })
      toast(formatMigrationReportToast(t, res.report), { tone: 'ok' })
      await onConnected?.(checked.hub, {
        devices: checked.devices,
        documents: checked.documents,
        latencyMs: checked.latencyMs,
      }, res.url)
    },
  })

  const connectAfterInstall = async (
    targetUrl: string,
    deviceCode: string,
    allowInsecureHttp = false,
  ) => {
    if (!bridge) return
    setConnectingUrl(true)
    setFailure(null)
    try {
      await migration.startRemoteConnect({
        url: targetUrl,
        code: deviceCode,
        allowInsecureHttp,
      })
    } catch (e) {
      setFailure(extractFailure(e, 'E_NETWORK'))
    } finally {
      setConnectingUrl(false)
    }
  }

  const startInstall = async () => {
    if (!bridge?.provisionServer) { setFailure({ code: 'E_DESKTOP_REQUIRED' }); return }
    if (!confirmed) { setFailure({ code: 'E_CONFIRMATION_REQUIRED' }); return }
    const bad = validateClientInput()
    if (bad) { setFailure({ code: bad }); return }

    setBusy(true)
    setFailure(null)
    setCard(null)
    setVerifiedInfo(null)
    setLogs([])
    setProgress({ phase: 'ssh', step: 1, totalSteps: 5, percent: 10, messageKey: 'setup.agentSetup.progressSsh' })
    try {
      const result = await setupValue(bridge.provisionServer(buildPayload(true)))
      setCard(result)
      // Wipe in-memory secrets immediately once provisioning completes.
      setPassword('')
      setPassphrase('')
      setSudoPassword('')
      setKeyContent('')

      // Auto-connect if HTTPS or loopback and reachable from Desktop.
      const isSecureOrLoopback = result.url.startsWith('https://')
        || /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(result.url)
      if (result.healthCheck?.reachable && isSecureOrLoopback) {
        await connectAfterInstall(result.url, result.deviceCode, false)
      }
    } catch (e) {
      setFailure(extractFailure(e))
    } finally {
      setBusy(false)
    }
  }

  const stepLabels = [
    'serverSetup.step1',
    'serverSetup.step2',
    'serverSetup.step3',
    'serverSetup.step4',
    'serverSetup.step5',
  ] as const

  const hasCredential = authMode === 'alias'
    ? Boolean(selectedAlias)
    : authMode === 'password'
      ? Boolean(host.trim() && password)
      : authMode === 'keyFile'
        ? Boolean(host.trim() && keyPath.trim())
        : Boolean(host.trim() && keyContent.trim())

  const canProbe = !busy && !probing && hasCredential
  const probeBlocked = Boolean(probe && probe.blockers.length > 0)
  const canInstall = !busy && !probing && Boolean(probe) && !probeBlocked && confirmed

  return (
    <div className="agent-setup">
      {/* 1. Primary hero: Interactive AI Agent setup */}
      {!sshOnly && (
      <div className="agent-setup-hero">
        <div className="agent-setup-hero-head">
          <span className="agent-setup-hero-mark" aria-hidden><AiMark size={18} strokeWidth={1.9} /></span>
          <div className="grow stack gap-1">
            <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
              <strong>{t('serverSetup.agentHero.title')}</strong>
              <Pill tone="accent">{t('live.server.recommended')}</Pill>
            </div>
            <p className="settings-hint">{t('serverSetup.agentHero.sub')}</p>
          </div>
        </div>

        {selectedEntry && (
          <div className="ssh-selected-bar">
            <Server size={14} aria-hidden />
            <span className="grow">
              {t('serverSetup.ssh.targetSelected', {
                alias: selectedEntry.alias,
                addr: `${selectedEntry.user ? `${selectedEntry.user}@` : ''}${selectedEntry.hostName}${selectedEntry.port && selectedEntry.port !== 22 ? `:${selectedEntry.port}` : ''}`,
              })}
            </span>
            <button type="button" className="model-picker-setdef" onClick={clearSelectedHost}>{t('serverSetup.ssh.clearTarget')}</button>
          </div>
        )}

        <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
          {desktop && (
            <Button
              variant="primary"
              icon={MessageSquare}
              disabled={openingAgent || busy}
              onClick={() => void openChatAgent()}
            >
              {openingAgent ? t('serverSetup.agentHero.opening') : t('serverSetup.agentHero.openDesktop')}
            </Button>
          )}
          {!desktop && hub && go && (
            <Button
              variant="primary"
              icon={Bot}
              onClick={() => void openChatAgent()}
            >
              {t('serverSetup.agentHero.openChief')}
            </Button>
          )}
          <Button
            variant={desktop || (hub && go) ? 'secondary' : 'primary'}
            icon={Copy}
            onClick={() => void copyPromptForAgent()}
          >
            {t('serverSetup.agentHero.copyPrompt')}
          </Button>
        </div>

        {desktop && agentNeedModel && (
          <div className="agent-setup-notice">
            <span className="settings-hint">{t('serverSetup.agentHero.needModel')}</span>
            <Button
              size="sm"
              variant="secondary"
              icon={Wrench}
              onClick={() => { if (onConfigureModel) onConfigureModel(); else setQuickApiOpen(true) }}
            >
              {t('serverSetup.agentHero.goModel')}
            </Button>
          </div>
        )}
        {agentError !== '' && <p className="settings-err" role="alert">{errText(t, agentError)}</p>}
        {!desktop && <p className="settings-hint">{t('serverSetup.agentHero.browserNote')}</p>}
      </div>
      )}

      {/* Inline 30s Quick API modal & Conversational Bootstrap Setup Agent modal */}
      <QuickApiModal
        open={quickApiOpen}
        onBack={() => setQuickApiOpen(false)}
        onClose={() => setQuickApiOpen(false)}
        onReadyApi={() => {
          setModelConfigured(true)
          setQuickApiOpen(false)
          setSetupEngine('api')
          setSetupAgentOpen(true)
        }}
        onUseLocalCli={(cliId) => {
          setQuickApiOpen(false)
          setSetupEngine('cli')
          setSetupCliId(cliId)
          setSetupAgentOpen(true)
        }}
      />
      <SetupAgentModal
        open={setupAgentOpen}
        mode={agentMode}
        engine={setupEngine}
        cliId={setupCliId}
        errorContext={setupErrorContext}
        onBack={() => { setSetupAgentOpen(false); setSetupErrorContext(undefined) }}
        onClose={() => { setSetupAgentOpen(false); setSetupErrorContext(undefined) }}
        onConnected={async (nextHub) => {
          try {
            const checked = await checkServer(nextHub)
            if (!isSameHubConfig(getHub(), checked.hub)) {
              setHub(checked.hub)
            }
            setVerifiedInfo({
              url: checked.hub.url,
              devices: checked.devices,
              documents: checked.documents,
              latencyMs: checked.latencyMs,
            })
            await onConnected?.(checked.hub, {
              devices: checked.devices,
              documents: checked.documents,
              latencyMs: checked.latencyMs,
            })
          } catch {
            await onConnected?.(nextHub)
          }
        }}
      />

      {/* 2. Built-in guidance covering cloud credentials, SSH fields, installed server, prerequisites */}
      {!sshOnly && <ServerSetupGuide defaultTab="credentials" />}

      {/* 3 & 4. Desktop: Folded manual SSH installer (keeps main view clean & form-free by default) */}
      {desktop && (
        <details
          className={cx('server-advanced-fold', sshOnly && 'is-flat')}
          open={sshOnly ? true : manualFormOpen}
          onToggle={(e) => { if (!sshOnly) setManualFormOpen((e.target as HTMLDetailsElement).open) }}
        >
          {!sshOnly && (
            <summary className="server-guide-summary">
              <span>{t('serverSetup.manualFoldSummary')}</span>
            </summary>
          )}
          <div className="stack gap-3" style={{ paddingTop: sshOnly ? 0 : 12 }}>
      {sshHosts.length > 0 && (
        <div className="ssh-hosts-panel">
          <div className="stack gap-1">
            <div className="row between gap-2 wrap" style={{ alignItems: 'center' }}>
              <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                <strong className="agent-setup-form-title">{t('serverSetup.ssh.title')}</strong>
                <Pill>{t('serverSetup.ssh.count', { n: sshHosts.length })}</Pill>
              </div>
              {bridge?.scanSshHosts && (
                <Button size="sm" variant="ghost" icon={RefreshCw} disabled={sshScanning || busy} onClick={() => void rescanSsh()}>
                  {sshScanning ? t('serverSetup.ssh.scanning') : t('serverSetup.ssh.rescan')}
                </Button>
              )}
            </div>
            <p className="settings-hint">{t('serverSetup.ssh.sub')}</p>
          </div>

          {sshHosts.length > 6 && (
            <div className="model-picker-search">
              <Search size={14} aria-hidden />
              <input
                type="search"
                className="input"
                value={sshQuery}
                placeholder={t('serverSetup.ssh.searchPh')}
                aria-label={t('serverSetup.ssh.searchPh')}
                onChange={(e) => setSshQuery(e.target.value)}
              />
            </div>
          )}
          <div className="ssh-host-grid" role="group" aria-label={t('serverSetup.ssh.title')}>
            {visibleSshHosts.map((h) => {
              const active = selectedAlias === h.alias && authMode === 'alias'
              const addr = `${h.user ? `${h.user}@` : ''}${h.hostName}${h.port && h.port !== 22 ? `:${h.port}` : ''}`
              return (
                <button
                  key={h.alias}
                  type="button"
                  className={cx('ssh-host-card', active && 'is-on')}
                  aria-pressed={active}
                  disabled={busy}
                  onClick={() => pickSshHost(h)}
                >
                  <div className="row between gap-2" style={{ alignItems: 'center', width: '100%' }}>
                    <span className="row gap-2" style={{ minWidth: 0, alignItems: 'center' }}>
                      <Server size={14} aria-hidden className="faint" style={{ flex: 'none' }} />
                      <strong className="clamp-1">{h.alias}</strong>
                    </span>
                    {active && <Check size={14} strokeWidth={2.4} aria-hidden className="ssh-host-check" />}
                  </div>
                  <code className="ssh-host-addr clamp-1">{addr}</code>
                  <div className="row gap-1 wrap">
                    {h.hasProxy && <span className="model-picker-tag">{t('serverSetup.ssh.proxy')}</span>}
                    {h.identityFile && <span className="model-picker-tag">{h.identityFile.split('/').pop()}</span>}
                    {h.source !== 'config' && <span className="model-picker-tag">{h.source}</span>}
                  </div>
                </button>
              )
            })}
          </div>
          {filteredSshHosts.length === 0 && <p className="settings-hint">{t('serverSetup.ssh.searchEmpty')}</p>}
          {!sshQuery.trim() && filteredSshHosts.length > 6 && (
            <div>
              <Button size="sm" variant="ghost" onClick={() => setSshExpanded((v) => !v)}>
                {sshExpanded ? t('serverSetup.ssh.collapse') : t('serverSetup.ssh.showAll', { n: filteredSshHosts.length })}
              </Button>
            </div>
          )}
        </div>
      )}

      {/* 4. Desktop: Guided SSH installer (IP + password OR private key OR pasted key OR alias) */}
        <div className="agent-setup-form-card">
          <div className="stack gap-1">
            <div className="agent-setup-form-title">{t('serverSetup.autoTitle')}</div>
            <p className="settings-hint">{t('serverSetup.autoSub')}</p>
          </div>

          {/* Auth mode tabs */}
          <div className="ssh-auth-tabs" role="tablist" aria-label={t('serverSetup.auth.label')}>
            {([
              ['password', Lock, 'serverSetup.auth.password'],
              ['keyFile', FileKey2, 'serverSetup.auth.keyFile'],
              ['keyPaste', KeyRound, 'serverSetup.auth.keyPaste'],
              ...(sshHosts.length > 0 ? [['alias', Terminal, 'serverSetup.auth.alias'] as const] : []),
            ] as const).map(([modeId, Icon, labelKey]) => {
              const active = authMode === modeId
              return (
                <button
                  key={modeId}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  disabled={busy || probing}
                  className={cx('ssh-auth-tab', active && 'is-on')}
                  onClick={() => {
                    setAuthMode(modeId)
                    if (modeId !== 'alias') setSelectedAlias('')
                    else if (!selectedAlias && sshHosts[0]) pickSshHost(sshHosts[0])
                    resetProbe()
                  }}
                >
                  <Icon size={13} aria-hidden />
                  <span>{t(labelKey)}</span>
                </button>
              )
            })}
          </div>

          <div className="agent-setup-form-grid">
            {authMode === 'alias' ? (
              <label className="agent-setup-field is-wide">
                <span className="field-label">{t('serverSetup.auth.alias')}</span>
                <input
                  className="input"
                  value={selectedAlias}
                  disabled={busy || probing}
                  placeholder="my-vps"
                  onChange={(e) => { setSelectedAlias(e.target.value); resetProbe() }}
                />
                <span className="settings-hint">{t('serverSetup.ssh.usingAlias', { alias: selectedAlias || '~/.ssh/config' })}</span>
              </label>
            ) : (
              <label className="agent-setup-field is-wide">
                <span className="field-label">{t('serverSetup.host')}</span>
                <input
                  className="input"
                  value={host}
                  disabled={busy || probing}
                  placeholder="203.0.113.10 / hub.example.com"
                  onChange={(e) => { setHost(e.target.value); resetProbe() }}
                />
                <span className="settings-hint">{t('serverSetup.hostHint')}</span>
              </label>
            )}

            <label className="agent-setup-field">
              <span className="field-label">{t('serverSetup.user')}</span>
              <input
                className="input"
                value={user}
                disabled={busy || probing}
                placeholder="root / ubuntu"
                onChange={(e) => { setUser(e.target.value); resetProbe() }}
              />
              <span className="settings-hint">{t('serverSetup.userHint')}</span>
            </label>

            <label className="agent-setup-field">
              <span className="field-label">{t('live.server.agent.port')}</span>
              <input
                className="input num"
                inputMode="numeric"
                value={port}
                disabled={busy || probing}
                placeholder="22"
                onChange={(e) => { setPort(e.target.value); resetProbe() }}
              />
              <span className="settings-hint">{t('serverSetup.portHint')}</span>
            </label>

            {authMode === 'password' && (
              <label className="agent-setup-field is-wide">
                <span className="field-label">{t('serverSetup.password')}</span>
                <input
                  className="input"
                  type="password"
                  autoComplete="new-password"
                  value={password}
                  disabled={busy || probing}
                  placeholder={t('serverSetup.passwordPh')}
                  onChange={(e) => { setPassword(e.target.value); resetProbe() }}
                />
                <span className="settings-hint">{t('serverSetup.passwordHint')}</span>
              </label>
            )}

            {authMode === 'keyFile' && (
              <>
                <div className="agent-setup-field is-wide">
                  <span className="field-label">{t('serverSetup.key')}</span>
                  <div className="row gap-2">
                    <input
                      className="input grow"
                      value={keyPath}
                      disabled={busy || probing}
                      placeholder="~/.ssh/id_ed25519"
                      onChange={(e) => { setKeyPath(e.target.value); resetProbe() }}
                    />
                    {bridge?.pickSshKeyFile && (
                      <Button size="sm" variant="secondary" icon={FolderOpen} disabled={busy || probing} onClick={() => void pickKeyFile()}>
                        {t('serverSetup.pickKey')}
                      </Button>
                    )}
                  </div>
                  <span className="settings-hint">{t('serverSetup.keyHint')}</span>
                </div>
                {sshKeys.length > 0 && (
                  <div className="agent-setup-keys is-wide">
                    <span className="settings-hint">{t('serverSetup.keysFound')}</span>
                    <div className="row gap-2 wrap">
                      {sshKeys.map((k) => (
                        <button
                          key={k}
                          type="button"
                          className={cx('agent-setup-key-chip', keyPath === k && 'is-on')}
                          disabled={busy || probing}
                          onClick={() => { setKeyPath(k); resetProbe() }}
                        >
                          <code>{k}</code>
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </>
            )}

            {authMode === 'keyPaste' && (
              <label className="agent-setup-field is-wide">
                <span className="field-label">{t('serverSetup.keyPasteLabel')}</span>
                <textarea
                  className="textarea ssh-key-textarea"
                  rows={4}
                  value={keyContent}
                  disabled={busy || probing}
                  placeholder={t('serverSetup.keyPastePh')}
                  spellCheck={false}
                  autoCapitalize="off"
                  autoCorrect="off"
                  onChange={(e) => { setKeyContent(e.target.value); resetProbe() }}
                />
                <span className="settings-hint">{t('serverSetup.keyPasteHint')}</span>
              </label>
            )}

            {(authMode === 'keyFile' || authMode === 'keyPaste') && (
              <label className="agent-setup-field is-wide">
                <span className="field-label">{t('serverSetup.passphrase')}</span>
                <input
                  className="input"
                  type="password"
                  autoComplete="new-password"
                  value={passphrase}
                  disabled={busy || probing}
                  placeholder={t('serverSetup.passphrasePh')}
                  onChange={(e) => { setPassphrase(e.target.value); resetProbe() }}
                />
              </label>
            )}

            {user.trim() && user.trim() !== 'root' && (
              <label className="agent-setup-field is-wide">
                <span className="field-label">{t('serverSetup.sudoPassword')}</span>
                <input
                  className="input"
                  type="password"
                  autoComplete="new-password"
                  value={sudoPassword}
                  disabled={busy || probing}
                  placeholder={t('serverSetup.sudoPasswordPh')}
                  onChange={(e) => { setSudoPassword(e.target.value); resetProbe() }}
                />
                <span className="settings-hint">{t('serverSetup.sudoPasswordHint')}</span>
              </label>
            )}

            <label className="agent-setup-field">
              <span className="field-label">{t('serverSetup.domain')}</span>
              <input
                className="input"
                value={domain}
                disabled={busy || probing}
                placeholder="hub.example.com"
                onChange={(e) => { setDomain(e.target.value); resetProbe() }}
              />
              <span className="settings-hint">{t('serverSetup.domainHint')}</span>
            </label>

            <label className="agent-setup-field">
              <span className="field-label">{t('serverSetup.servicePort')}</span>
              <input
                className="input num"
                inputMode="numeric"
                value={servicePort}
                disabled={busy || probing}
                placeholder="8787"
                onChange={(e) => { setServicePort(e.target.value); resetProbe() }}
              />
              <span className="settings-hint">{t('serverSetup.servicePortHint')}</span>
            </label>
          </div>

          {/* Step 1 action: Read-only preflight probe */}
          <div className="agent-setup-actions">
            <span className="settings-hint">{t('serverSetup.privacy')}</span>
            <Button
              variant={probe ? 'secondary' : 'primary'}
              icon={ShieldCheck}
              disabled={!canProbe}
              onClick={() => void runProbe()}
            >
              {probing ? t('serverSetup.probing') : probe ? t('serverSetup.reprobe') : t('serverSetup.probe')}
            </Button>
          </div>

          {/* Phase 1 Result: Preflight report + host key fingerprint + mandatory change confirmation */}
          {probe && (
            <div className="server-probe-card">
              <div className="row between gap-2 wrap" style={{ alignItems: 'center' }}>
                <strong>{t('serverSetup.probeTitle')}</strong>
                <Pill tone={probeBlocked ? 'danger' : 'ok'}>
                  {probeBlocked ? t('serverSetup.probeBlocked') : t('serverSetup.probeReady')}
                </Pill>
              </div>

              <div className="server-probe-grid">
                <div className="server-probe-kv">
                  <span>{t('serverSetup.probe.sys')}</span>
                  <code>
                    {probe.system.distro} ({probe.system.arch})
                    {probe.system.isContainer && probe.system.containerType && probe.system.containerType !== 'none'
                      ? ` · ${probe.system.containerType}`
                      : ''}
                  </code>
                </div>
                <div className="server-probe-kv">
                  <span>{t('serverSetup.probe.resources')}</span>
                  <code>{probe.system.memMb} MB RAM · {probe.system.diskFreeMb} MB free</code>
                </div>
                <div className="server-probe-kv">
                  <span>{t('serverSetup.probe.access')}</span>
                  <code>{probe.access.user} ({t(`serverSetup.sudo.${probe.access.sudoMode}`)})</code>
                </div>
                <div className="server-probe-kv">
                  <span>{t('serverSetup.probe.ports')}</span>
                  <code>{probe.firewall.portsNeeded.join(', ')}{probe.firewall.active ? ` (${probe.firewall.tool})` : ''}</code>
                </div>
                <div className="server-probe-kv">
                  <span>{t('serverSetup.probe.env')}</span>
                  <code>
                    {probe.system.hasSystemd ? t('serverSetup.probe.envSystemd') : t('serverSetup.probe.envSupervisor')}
                    {' · '}
                    {probe.network?.isIntranet ? t('serverSetup.probe.netIntranet') : t('serverSetup.probe.netPublic')}
                  </code>
                </div>
              </div>

              {probe.hostKey.fingerprint && (
                <div className="server-probe-fp">
                  <span className="settings-hint">
                    {t(probe.hostKey.status === 'new' ? 'serverSetup.probe.fpNew' : 'serverSetup.probe.fpKnown')}
                  </span>
                  <code>{probe.hostKey.keyType || 'SSH'} {probe.hostKey.fingerprint}</code>
                </div>
              )}

              {probe.blockers.length > 0 && (
                <div className="server-probe-alert is-danger" role="alert">
                  <div className="row gap-2" style={{ alignItems: 'center' }}>
                    <AlertTriangle size={14} aria-hidden />
                    <strong>{t('serverSetup.probe.blockersTitle')}</strong>
                  </div>
                  <ul>
                    {probe.blockers.map((b) => <li key={b}>{t(`serverSetup.blocker.${b}`)}</li>)}
                  </ul>
                </div>
              )}

              {probe.warnings.length > 0 && (
                <div className="server-probe-alert is-warn">
                  <strong>{t('serverSetup.probe.warningsTitle')}</strong>
                  <ul>
                    {probe.warnings.map((w) => (
                      <li key={w}>
                        {t(`serverSetup.warn.${w}`, {
                          port: String(probe.network?.listenPort ?? 8787),
                          container: probe.system.containerType || 'container',
                        })}
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {/* Explicit planned server changes list */}
              <div className="server-probe-changes">
                <strong>{t('serverSetup.probe.changesTitle')}</strong>
                <ul>
                  {probe.plannedActions.map((act) => (
                    <li key={act.id}>
                      <Pill tone={act.severity === 'destructive' ? 'warn' : undefined}>
                        {t(`serverSetup.severity.${act.severity}`)}
                      </Pill>
                      <span>
                        {t(`serverSetup.action.${act.id}`, {
                          target: act.target,
                          domain: String(act.params?.domain ?? ''),
                          port: String(act.params?.port ?? probe.network?.listenPort ?? 8787),
                        })}
                      </span>
                    </li>
                  ))}
                </ul>
              </div>

              {!probeBlocked && (
                <label className="server-confirm-check">
                  <input
                    type="checkbox"
                    checked={confirmed}
                    disabled={busy}
                    onChange={(e) => setConfirmed(e.target.checked)}
                  />
                  <span>{t('serverSetup.confirmText')}</span>
                </label>
              )}

              <div className="row" style={{ justifyContent: 'flex-end' }}>
                <Button variant="primary" disabled={!canInstall} onClick={() => void startInstall()}>
                  {busy ? t('serverSetup.running') : t('serverSetup.start')}
                </Button>
              </div>
            </div>
          )}

          {/* Phase 2: Real live progress & scrubbed output log */}
          {(busy || progress) && (
            <div className="server-progress-box" aria-live="polite">
              <div className="row between gap-2" style={{ alignItems: 'center' }}>
                <strong>{t(progress?.messageKey || 'serverSetup.running')}</strong>
                <span className="settings-hint num">{progress?.percent ?? 10}%</span>
              </div>
              <div className="server-progress-bar" role="progressbar" aria-valuenow={progress?.percent ?? 10} aria-valuemin={0} aria-valuemax={100}>
                <div className="server-progress-fill" style={{ width: `${Math.min(100, Math.max(5, progress?.percent ?? 10))}%` }} />
              </div>
              <ol className="agent-setup-steps">
                {stepLabels.map((k, idx) => {
                  const stepNum = idx + 1
                  const curStep = progress?.step ?? 1
                  const isDone = (progress?.percent === 100) || curStep > stepNum
                  const isCur = busy && curStep === stepNum
                  return (
                    <li key={k} className={cx('agent-setup-step', isDone && 'is-done', isCur && 'is-cur')}>
                      <span className="agent-setup-step-dot" aria-hidden>
                        {isDone ? <Check size={12} strokeWidth={2.5} /> : isCur ? <Loader2 size={12} className="spin" /> : stepNum}
                      </span>
                      <span>{t(k)}</span>
                    </li>
                  )
                })}
              </ol>
              {logs.length > 0 && (
                <pre className="server-progress-log">{logs.join('\n')}</pre>
              )}
            </div>
          )}

          {/* Actionable failure card with suggestions */}
          {failure && (
            <div className="agent-setup-err-box" role="alert">
              <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                <p className="settings-err" style={{ margin: 0 }}>{errText(t, failure.code)}</p>
                {failure.phase && <Pill tone="danger">{t(`serverSetup.phase.${failure.phase}`)}</Pill>}
              </div>
              {failure.detail && <code className="server-err-detail">{failure.detail}</code>}
              <ul className="server-fix-list">
                {getInstallFailureSuggestions(failure.code).map((k) => (
                  <li key={k}>{t(k)}</li>
                ))}
              </ul>
              <div className="row gap-2 wrap">
                <Button size="sm" variant="ghost" icon={MessageSquare} disabled={openingAgent} onClick={() => void openChatAgent(`${errText(t, failure.code)}${failure.detail ? ` (${failure.detail})` : ''}`)}>
                  {t('serverSetup.fixWithAgent')}
                </Button>
                <Button size="sm" variant="ghost" icon={Copy} onClick={() => void copyPromptForAgent(`${errText(t, failure.code)}${failure.detail ? ` (${failure.detail})` : ''}`)}>
                  {t('serverSetup.agentHero.copyPrompt')}
                </Button>
              </div>
            </div>
          )}

          {/* Post-install result + explicit connectivity verification */}
          {card && (
            <div className="agent-chat-card">
              <div className="row between gap-2 wrap" style={{ alignItems: 'center' }}>
                <strong>{t('serverSetup.cardTitle')}</strong>
                {verifiedInfo ? (
                  <Pill tone="ok">{t('serverSetup.verifiedBadge', { ms: verifiedInfo.latencyMs })}</Pill>
                ) : card.healthCheck?.reachable ? (
                  <Pill tone="ok">{t('serverSetup.healthOkBadge', { ms: card.healthCheck.latencyMs ?? 1 })}</Pill>
                ) : card.healthCheck?.intranetPortBlocked ? (
                  <Pill tone="warn">{t('serverSetup.healthIntranetBlockedBadge')}</Pill>
                ) : (
                  <Pill tone="warn">{t('serverSetup.healthLocalOnlyBadge')}</Pill>
                )}
              </div>

              {verifiedInfo && (
                <div className="onb-connected-bar" role="status">
                  <Check size={15} aria-hidden />
                  <span>
                    {t('serverSetup.verifiedDetail', {
                      url: verifiedInfo.url,
                      ms: verifiedInfo.latencyMs,
                      n: verifiedInfo.devices,
                      m: verifiedInfo.documents,
                    })}
                  </span>
                </div>
              )}

              {(card.serviceManager === 'supervisor' || card.isIntranet || (card.notices && card.notices.length > 0)) && (
                <div className="server-probe-alert is-warn" role="note">
                  <strong>{t('serverSetup.postNoticeTitle')}</strong>
                  <ul>
                    {(card.notices && card.notices.length > 0
                      ? card.notices
                      : [
                          ...(card.serviceManager === 'supervisor'
                            ? [card.containerType && card.containerType !== 'none' ? 'container_supervisor_mode' : 'non_systemd_supervisor_mode']
                            : []),
                          ...(card.isIntranet ? ['intranet_direct_http_mode'] : []),
                        ]
                    ).map((notice) => (
                      <li key={notice}>
                        {t(`serverSetup.postNotice.${notice}`, {
                          container: card.containerType || 'container',
                          host: card.listenHost || '0.0.0.0',
                          port: String(card.listenPort ?? 8787),
                          url: card.url,
                          cmd: card.manageCommand || '/opt/anywhereai/bin/anywhereai-ctl status',
                          log: card.logPath || '/var/log/anywhereai/core.log',
                        })}
                      </li>
                    ))}
                  </ul>
                  {card.manageCommand && (
                    <div className="settings-hint">
                      {t('serverSetup.manageCmdLabel')}：<code>{card.manageCommand}</code>
                      {card.logPath ? <> · {t('serverSetup.logPathLabel')}：<code>{card.logPath}</code></> : null}
                    </div>
                  )}
                </div>
              )}

              <div className="settings-hint">{t('serverSetup.serverUrl')}：<code>{card.url}</code></div>
              <div className="settings-hint">{t('serverSetup.computerCode')}：<code>{card.deviceCode}</code></div>
              <div className="settings-hint">{t('serverSetup.mobileCode')}：<code>{card.clientCode}</code></div>
              <div className="settings-hint">{t('serverSetup.codeCmdHint')}：<code>{card.codeCommand || 'sudo anywhereai-code'}</code></div>

              {!verifiedInfo && card.healthCheck && !card.healthCheck.reachable && card.healthCheck.intranetPortBlocked && (
                <div className="server-tunnel-box">
                  <p className="settings-hint">
                    {t('serverSetup.intranetBlockedNote', {
                      url: card.url,
                      port: String(card.listenPort ?? 8787),
                    })}
                  </p>
                  <div className="row gap-2 wrap">
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={connectingUrl}
                      onClick={() => void connectAfterInstall(card.url, card.deviceCode, true)}
                    >
                      {t('serverSetup.connectLanHttp')}
                    </Button>
                  </div>
                </div>
              )}

              {!verifiedInfo && card.healthCheck && !card.healthCheck.reachable && !card.healthCheck.intranetPortBlocked && card.healthCheck.tunnelCommand && (
                <div className="server-tunnel-box">
                  <p className="settings-hint">{t('serverSetup.tunnelNote')}</p>
                  <div className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                    <code className="grow">{card.healthCheck.tunnelCommand}</code>
                    <Button
                      size="sm"
                      variant="ghost"
                      icon={Copy}
                      onClick={() => void copyText(card.healthCheck!.tunnelCommand!).then((ok) => toast(t(ok ? 'serverSetup.copied' : 'sources.copyFailed'), { tone: ok ? 'ok' : 'danger' }))}
                    >
                      {t('serverSetup.copyTunnel')}
                    </Button>
                  </div>
                  <div className="row gap-2 wrap">
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={connectingUrl}
                      onClick={() => void connectAfterInstall(card.healthCheck!.tunnelUrl || 'http://127.0.0.1:8787', card.deviceCode, false)}
                    >
                      {connectingUrl ? t('first.busy') : t('serverSetup.connectViaTunnel')}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={connectingUrl}
                      onClick={() => void connectAfterInstall(card.url, card.deviceCode, true)}
                    >
                      {t('serverSetup.connectLanHttp')}
                    </Button>
                  </div>
                </div>
              )}

              {!verifiedInfo && card.healthCheck?.reachable && (
                <div className="row gap-2 wrap">
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={connectingUrl}
                    onClick={() => void connectAfterInstall(
                      card.url,
                      card.deviceCode,
                      card.url.startsWith('http://') && !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])/i.test(card.url),
                    )}
                  >
                    {connectingUrl ? t('first.busy') : t('serverSetup.connectNow')}
                  </Button>
                </div>
              )}

              <div className="row gap-2 wrap">
                <Button size="sm" icon={Copy} onClick={() => { void copyText(`${card.url}|${card.deviceCode}`).then((ok) => toast(t(ok ? 'serverSetup.copied' : 'sources.copyFailed'), { tone: ok ? 'ok' : 'danger' })) }}>{t('serverSetup.copy')}</Button>
                <Button size="sm" variant="ghost" icon={Copy} onClick={() => { void copyText(`${card.url}|${card.clientCode}`).then((ok) => toast(t(ok ? 'serverSetup.copied' : 'sources.copyFailed'), { tone: ok ? 'ok' : 'danger' })) }}>{t('serverSetup.copyMobile')}</Button>
                {verifiedInfo && <Button size="sm" variant="ghost" icon={Check} disabled>{t('serverSetup.connected')}</Button>}
              </div>
              <span className="settings-hint">{t('serverSetup.after')}</span>
            </div>
          )}
        </div>
          </div>
        </details>
      )}
      <MigrationConflictModal
        open={migration.open}
        inspection={migration.inspection}
        busy={migration.busy}
        progress={migration.progress}
        error={migration.error}
        onConfirm={migration.confirmPlan}
        onCancel={migration.cancel}
      />
    </div>
  )
}
