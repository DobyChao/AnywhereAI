// Runtime policy for Managed Project Bots (项目管家).
// A Project Bot acts as a full-capability project collaborator + router with native filesystem read/write,
// native exec/web/skill/present (`NATIVE_EXEC_WEB_TOOLS`), browser plugin (`browser_task` etc.), `ask_user`,
// `read_own_chat`, its 21 canonical granted `mcp__anywhere__*` tools (18 project/device tools + scoped
// `reminder`/`schedule`/`watcher`, adaptively filtered when native executor capabilities overlap), and
// explicitly bound third-party user MCP tools.
// Peer-bot spam channels (`list_bots`/`message_bot`/`create_bot`/`subagent`) and unapproved `mcp__*` tools
// remain denied via `policy-core.mjs`, and sensitive host paths + Vault scope remain guarded at `tools/pre-execute`.
// Default write policy is open (`project_code`); `repo_markdown` and `vault_only` remain opt-in tightenings.
// Keep `PROJECT_BOT_MCP_TOOLS` in sync with `PROJECT_BOT_TOOLS` (`packages/protocol/src/project.ts`).
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  CODE_WRITE_POLICIES,
  DEFAULT_CODE_WRITE_POLICY,
  NATIVE_EXEC_WEB_TOOLS,
  NATIVE_READ_TOOLS,
  NATIVE_WRITE_TOOLS,
  REMOTE_FS_WRITE_TOOLS,
  attachGlobalToolRestriction,
  attachPromptAssemblyFilter,
  checkManagerProjectWritePolicy,
  isAdaptivelyExcludedMcpTool,
  isMarkdownFilePath,
  isUserMcpToolName,
  normalizeCodeWritePolicy,
  registerSessionLlmToolFilter,
  resolveBrowserPluginConfig,
  syncContractSection,
} from './policy-core.mjs'
import {
  checkSensitiveHostPath,
  extractNativeToolPaths,
  resolveCandidatePath,
  validateBotVaultWriteScope,
  vaultRelativePosix,
} from './path-guard.mjs'

export {
  CODE_WRITE_POLICIES,
  DEFAULT_CODE_WRITE_POLICY,
  checkManagerProjectWritePolicy,
  isMarkdownFilePath,
  isUserMcpToolName,
  normalizeCodeWritePolicy,
}

export const PROJECT_BOT_MCP_TOOL = 'mcp__anywhere__project_board'

export const PROJECT_BOT_MCP_TOOLS = new Set([
  'mcp__anywhere__project_board',
  'mcp__anywhere__device_list',
  'mcp__anywhere__device_call',
  'mcp__anywhere__agent_list',
  'mcp__anywhere__session_list',
  'mcp__anywhere__session_outline',
  'mcp__anywhere__session_read',
  'mcp__anywhere__session_grep',
  'mcp__anywhere__agent_ask',
  'mcp__anywhere__agent_send',
  'mcp__anywhere__agent_stop',
  'mcp__anywhere__task_cancel',
  'mcp__anywhere__proposal_create',
  'mcp__anywhere__review_request',
  'mcp__anywhere__inbox_request',
  'mcp__anywhere__todo_add',
  'mcp__anywhere__project_status_update',
  'mcp__anywhere__project_escalate',
  'mcp__anywhere__reminder',
  'mcp__anywhere__schedule',
  'mcp__anywhere__watcher',
])

export const PROJECT_BOT_NATIVE_READ_TOOLS = NATIVE_READ_TOOLS
export const PROJECT_BOT_NATIVE_WRITE_TOOLS = NATIVE_WRITE_TOOLS
export const PROJECT_BOT_NATIVE_EXEC_WEB_TOOLS = NATIVE_EXEC_WEB_TOOLS

export const PROJECT_BOT_NATIVE_INTERACTION_TOOLS = new Set([
  'ask_user',
  'read_own_chat',
])

export const PROJECT_BOT_NATIVE_TOOLS = new Set([
  ...PROJECT_BOT_NATIVE_READ_TOOLS,
  ...PROJECT_BOT_NATIVE_WRITE_TOOLS,
  ...PROJECT_BOT_NATIVE_EXEC_WEB_TOOLS,
  ...PROJECT_BOT_NATIVE_INTERACTION_TOOLS,
])

export const PROJECT_BOT_DENY_REASON =
  '项目管家仅允许使用原生文件/执行/联网/浏览器工具、ask_user、read_own_chat、已授权的 21 个项目/设备/定时 MCP 工具及显式绑定的外部 MCP 工具，禁止跨 Bot 私聊（list_bots/message_bot）、新建 Bot 或启动独立子 Agent。'

export function isProjectBotToolAllowed(name, opts = {}) {
  if (typeof name !== 'string' || name === '') return false
  if (isAdaptivelyExcludedMcpTool(name, opts)) return false
  const isDelegateOnly = opts.executionStance === 'delegate_only'
  if (isDelegateOnly) {
    if (PROJECT_BOT_NATIVE_READ_TOOLS.has(name) || PROJECT_BOT_NATIVE_WRITE_TOOLS.has(name) || PROJECT_BOT_NATIVE_INTERACTION_TOOLS.has(name) || name === 'present') {
      return true
    }
  } else {
    if (PROJECT_BOT_NATIVE_TOOLS.has(name)) return true
    const browserCfg = opts.browserPlugin !== undefined
      ? resolveBrowserPluginConfig({ AA_BROWSER_PLUGIN: opts.browserPlugin === null ? 'off' : String(opts.browserPlugin) })
      : resolveBrowserPluginConfig()
    if (browserCfg.allowedTools.has(name)) return true
  }
  if (PROJECT_BOT_MCP_TOOLS.has(name)) return true
  if (typeof opts?.isUserMcpTool === 'function' && isUserMcpToolName(name)) {
    return Boolean(opts.isUserMcpTool(name))
  }
  return false
}

/** Normalize a Vault-relative project doc path (`projects/foo` — no leading/trailing slashes, no `.md`, no reserved roots). */
export function normalizeProjectDocPath(docPath) {
  if (typeof docPath !== 'string') return null
  const trimmed = docPath.trim()
  if (trimmed === '' || trimmed.includes('\0')) return null
  if (/^[a-zA-Z]:/.test(trimmed) || /^(\\\\|\/\/)/.test(trimmed)) return null
  let clean = trimmed.replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/^\/+|\/+$/g, '')
  clean = clean.replace(/\.md$/i, '').replace(/\/+$/g, '')
  if (clean === '') return null
  const segments = clean.split('/')
  if (segments.some((s) => s === '' || s === '.' || s === '..')) return null
  if (segments.some((s) => s.toLowerCase() === 'agents' || s.toLowerCase() === '_module')) return null
  const head = segments[0].toLowerCase()
  if (head === 'sealed' || head === 'system' || head === 'journal' || head === 'inbox' || clean.toLowerCase() === 'memory') {
    return null
  }
  return clean
}

const agentStates = new WeakMap()

function extractExecArgs(exec) {
  const raw = exec?.input ?? exec?.args ?? exec?.arguments ?? exec?.params
  if (!raw) return {}
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw)
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
    } catch {
      return {}
    }
  }
  return typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
}

/** Read live `code_write_policy` from `projects/<slug>/config.md` when not explicitly supplied to `enforceProjectBotPolicy`. */
function readConfigDocCodeWritePolicy(vault, configDocPath) {
  if (!vault || !configDocPath) return null
  try {
    const body = readFileSync(join(vault, `${configDocPath}.md`), 'utf8')
    const lines = body.replace(/\r\n/g, '\n').split('\n')
    if (lines[0]?.trim() !== '---') return null
    for (let i = 1; i < lines.length; i++) {
      const line = lines[i]
      if (line.trim() === '---') break
      const m = /^code_write_policy\s*:\s*['"]?([a-z_]+)['"]?/i.exec(line.trim())
      if (m && CODE_WRITE_POLICIES.has(m[1].toLowerCase())) {
        return m[1].toLowerCase()
      }
    }
  } catch {
    // Config doc absent or unreadable -> fall back to DEFAULT_CODE_WRITE_POLICY ('project_code').
  }
  return null
}

function resolveEffectiveCodeWritePolicy(state) {
  if (state.explicitCodeWritePolicy) return state.explicitCodeWritePolicy
  return readConfigDocCodeWritePolicy(state.vault, state.configDocPath) ?? DEFAULT_CODE_WRITE_POLICY
}

function resolveProjectBotSandboxMode(codeWritePolicy) {
  return normalizeCodeWritePolicy(codeWritePolicy) === 'vault_only'
    ? 'workspace-write'
    : 'danger-full-access'
}

/**
 * Configure one Project Bot agent scope with path-based 3-tier write enforcement (`project_code` default open,
 * opt-in `repo_markdown` / `vault_only`), full native file/exec/web/browser tools, `ask_user`, `read_own_chat`,
 * its 21 canonical `mcp__anywhere__*` tools (adaptively filtered when native executor capabilities overlap),
 * and explicitly bound third-party user MCP tools approved by `isUserMcpTool`.
 * Native write tools stay globally enabled so Vault writes ALWAYS work; sensitive host paths, Vault scope, and
 * any opt-in project write restrictions are enforced strictly at `tools/pre-execute`.
 * Idempotent per agent instance; live updates to `docPath`, `configDocPath`, `codeWritePolicy`, `contractText`,
 * `browserPlugin`, `nativeCapabilities`, `excludedMcpTools`, `omittedAdaptiveTools`, or `isUserMcpTool` refresh
 * enforcement, sandbox mode, and prompt sections without stacking listeners.
 */
export function enforceProjectBotPolicy({
  agent,
  rootTools,
  setSandboxMode,
  setApprovalPolicy,
  vault = null,
  docPath = null,
  configDocPath = null,
  rootPath = null,
  botId = null,
  codeWritePolicy,
  code_write_policy,
  browserPlugin,
  executionStance,
  nativeCapabilities,
  excludedMcpTools,
  omittedAdaptiveTools,
  contractText,
  isUserMcpTool,
} = {}) {
  const rawPolicyInput = codeWritePolicy !== undefined ? codeWritePolicy : code_write_policy
  const hasExplicitPolicy = rawPolicyInput !== undefined && rawPolicyInput !== null && String(rawPolicyInput).trim() !== ''
  const normalizedExplicitPolicy = hasExplicitPolicy ? normalizeCodeWritePolicy(rawPolicyInput) : null

  if (!agent || !agent.ctx) {
    return {
      alreadyApplied: false,
      updated: false,
      docPath: normalizeProjectDocPath(docPath),
      configDocPath: normalizeProjectDocPath(configDocPath),
      codeWritePolicy: normalizedExplicitPolicy ?? DEFAULT_CODE_WRITE_POLICY,
      allowedGlobal: [],
      deniedGlobal: [],
      sandboxConfigured: false,
      guarded: false,
      promptOverridden: false,
    }
  }

  const normalizedDocPath = normalizeProjectDocPath(docPath)
  const normalizedConfigDocPath = normalizeProjectDocPath(configDocPath)
  const normalizedVault = typeof vault === 'string' && vault.trim() !== '' ? vault.trim() : null
  const normalizedRootPath = typeof rootPath === 'string' && rootPath.trim() !== '' ? rootPath.trim() : null
  const normalizedBotId = typeof botId === 'string' && botId.trim() !== '' ? botId.trim() : (typeof agent.id === 'string' && agent.id.trim() !== '' ? agent.id.trim() : null)
  const existing = agentStates.get(agent)
  if (existing) {
    const nextContract = typeof contractText === 'string' ? contractText : existing.contractText
    const nextUserMcpTool = typeof isUserMcpTool === 'function' ? isUserMcpTool : existing.isUserMcpTool
    const nextVault = normalizedVault ?? existing.vault
    const nextRootPath = rootPath !== undefined ? normalizedRootPath : existing.rootPath
    const nextBotId = normalizedBotId ?? existing.botId
    const nextExplicitPolicy = rawPolicyInput !== undefined ? normalizedExplicitPolicy : existing.explicitCodeWritePolicy
    const nextBrowserPlugin = browserPlugin !== undefined ? browserPlugin : existing.browserPlugin
    const nextExecutionStance = executionStance !== undefined ? executionStance : existing.executionStance
    const nextNativeCapabilities = nativeCapabilities !== undefined ? nativeCapabilities : existing.nativeCapabilities
    const nextExcludedMcpTools = excludedMcpTools !== undefined ? excludedMcpTools : existing.excludedMcpTools
    const nextOmittedAdaptiveTools = omittedAdaptiveTools !== undefined ? omittedAdaptiveTools : existing.omittedAdaptiveTools
    const nextSetSandboxMode = typeof setSandboxMode === 'function' ? setSandboxMode : existing.setSandboxMode
    const nextSetApprovalPolicy = typeof setApprovalPolicy === 'function' ? setApprovalPolicy : existing.setApprovalPolicy
    const docChanged = existing.docPath !== normalizedDocPath
    const cfgChanged = existing.configDocPath !== normalizedConfigDocPath
    const rootChanged = existing.rootPath !== nextRootPath || existing.vault !== nextVault || existing.botId !== nextBotId
    const policyChanged = existing.explicitCodeWritePolicy !== nextExplicitPolicy
    const promptChanged = nextContract !== existing.contractText
    const surfaceChanged =
      nextUserMcpTool !== existing.isUserMcpTool ||
      nextBrowserPlugin !== existing.browserPlugin ||
      nextExecutionStance !== existing.executionStance ||
      nextNativeCapabilities !== existing.nativeCapabilities ||
      nextExcludedMcpTools !== existing.excludedMcpTools ||
      nextOmittedAdaptiveTools !== existing.omittedAdaptiveTools
    registerSessionLlmToolFilter(agent, existing.checkToolAllowed, 'anywhere: project-bot llm tool filter')
    if (!docChanged && !cfgChanged && !rootChanged && !policyChanged && !promptChanged && !surfaceChanged) {
      if (typeof nextSetApprovalPolicy === 'function' && existing.approvalPolicy !== 'never') {
        nextSetApprovalPolicy(agent, 'never')
        existing.setApprovalPolicy = nextSetApprovalPolicy
        existing.approvalPolicy = 'never'
      }
      return {
        alreadyApplied: true,
        updated: false,
        docPath: existing.docPath,
        configDocPath: existing.configDocPath,
        codeWritePolicy: resolveEffectiveCodeWritePolicy(existing),
        allowedGlobal: [],
        deniedGlobal: [],
        sandboxConfigured: true,
        guarded: true,
        promptOverridden: Boolean(existing.contractText),
      }
    }
    existing.docPath = normalizedDocPath
    existing.configDocPath = normalizedConfigDocPath
    existing.vault = nextVault
    existing.rootPath = nextRootPath
    existing.botId = nextBotId
    existing.explicitCodeWritePolicy = nextExplicitPolicy
    existing.browserPlugin = nextBrowserPlugin
    existing.executionStance = nextExecutionStance
    existing.nativeCapabilities = nextNativeCapabilities
    existing.excludedMcpTools = nextExcludedMcpTools
    existing.omittedAdaptiveTools = nextOmittedAdaptiveTools
    existing.isUserMcpTool = nextUserMcpTool
    existing.setSandboxMode = nextSetSandboxMode
    existing.setApprovalPolicy = nextSetApprovalPolicy
    const effectivePolicy = resolveEffectiveCodeWritePolicy(existing)
    const nextSandboxMode = resolveProjectBotSandboxMode(effectivePolicy)
    if (typeof existing.setSandboxMode === 'function' && agent.session && nextSandboxMode !== existing.sandboxMode) {
      existing.setSandboxMode(agent.session, nextSandboxMode)
      existing.sandboxMode = nextSandboxMode
    }
    if (typeof existing.setApprovalPolicy === 'function' && existing.approvalPolicy !== 'never') {
      existing.setApprovalPolicy(agent, 'never')
      existing.approvalPolicy = 'never'
    }
    if (surfaceChanged && typeof existing.reapplyRestriction === 'function') {
      existing.reapplyRestriction()
    }
    if (promptChanged) {
      existing.contractText = nextContract
      syncContractSection(agent, nextContract, 'anywhere: project-bot platform contract')
    }
    return {
      alreadyApplied: true,
      updated: true,
      docPath: existing.docPath,
      configDocPath: existing.configDocPath,
      codeWritePolicy: effectivePolicy,
      allowedGlobal: [],
      deniedGlobal: [],
      sandboxConfigured: true,
      guarded: true,
      promptOverridden: Boolean(existing.contractText),
    }
  }

  const state = {
    vault: normalizedVault,
    docPath: normalizedDocPath,
    configDocPath: normalizedConfigDocPath,
    rootPath: normalizedRootPath,
    botId: normalizedBotId,
    explicitCodeWritePolicy: normalizedExplicitPolicy,
    browserPlugin,
    executionStance,
    nativeCapabilities,
    excludedMcpTools,
    omittedAdaptiveTools,
    setSandboxMode: typeof setSandboxMode === 'function' ? setSandboxMode : undefined,
    setApprovalPolicy: typeof setApprovalPolicy === 'function' ? setApprovalPolicy : undefined,
    sandboxMode: null,
    approvalPolicy: null,
    contractText: typeof contractText === 'string' ? contractText : '',
    isUserMcpTool: typeof isUserMcpTool === 'function' ? isUserMcpTool : undefined,
    reapplyRestriction: undefined,
    checkToolAllowed: null,
  }
  state.checkToolAllowed = (name) => isProjectBotToolAllowed(name, {
    isUserMcpTool: state.isUserMcpTool,
    browserPlugin: state.browserPlugin,
    executionStance: state.executionStance,
    nativeCapabilities: state.nativeCapabilities,
    excludedMcpTools: state.excludedMcpTools,
    omittedAdaptiveTools: state.omittedAdaptiveTools,
  })
  agentStates.set(agent, state)

  registerSessionLlmToolFilter(agent, state.checkToolAllowed, 'anywhere: project-bot llm tool filter')
  const { allowedGlobal, deniedGlobal, reapply } = attachGlobalToolRestriction(agent, {
    rootTools,
    isGlobalAllowed: (name) => state.checkToolAllowed(name),
  })
  state.reapplyRestriction = reapply
  attachPromptAssemblyFilter(agent, { isToolAllowed: (name) => state.checkToolAllowed(name) })

  let sandboxConfigured = false
  const initialPolicy = resolveEffectiveCodeWritePolicy(state)
  const initialSandboxMode = resolveProjectBotSandboxMode(initialPolicy)
  if (typeof state.setSandboxMode === 'function' && agent.session) {
    state.setSandboxMode(agent.session, initialSandboxMode)
    state.sandboxMode = initialSandboxMode
    sandboxConfigured = true
  }
  if (typeof state.setApprovalPolicy === 'function') {
    state.setApprovalPolicy(agent, 'never')
    state.approvalPolicy = 'never'
  }

  let guarded = false
  if (typeof agent.ctx.on === 'function') {
    agent.ctx.on('tools/pre-execute', async (exec, next) => {
      const name = exec?.name
      if (!state.checkToolAllowed(name)) {
        return { kind: 'deny', reason: PROJECT_BOT_DENY_REASON }
      }
      const rawArgs = exec?.input ?? exec?.args ?? exec?.arguments ?? exec?.params
      const baseDir = exec?.cwd ?? agent?.session?.cwd ?? state.rootPath ?? state.vault ?? process.cwd()
      if (PROJECT_BOT_NATIVE_READ_TOOLS.has(name)) {
        const targets = extractNativeToolPaths(name, rawArgs, 'read')
        for (const t of targets) {
          const resolved = resolveCandidatePath(t, baseDir)
          const hostCheck = checkSensitiveHostPath(resolved, { mode: 'read', vaultRoot: state.vault })
          if (!hostCheck.ok) return { kind: 'deny', reason: hostCheck.reason }
          const vaultRel = state.vault ? vaultRelativePosix(resolved, state.vault) : null
          if (state.executionStance === 'delegate_only' && state.vault && vaultRel === null) {
            return {
              kind: 'deny',
              reason: `项目管家当前处于「仅调度不下场（delegate_only）」模式，禁止直接读取非 Vault 项目源码文件（${t}）；请先调 session_list 查历史再通过 agent_send 派给执行会话调研。`,
            }
          }
        }
      } else if (PROJECT_BOT_NATIVE_WRITE_TOOLS.has(name)) {
        const targets = extractNativeToolPaths(name, rawArgs, 'write')
        if (targets.length === 0) {
          return { kind: 'deny', reason: '项目管家写入工具必须显式指定合法目标路径。' }
        }
        const effectivePolicy = resolveEffectiveCodeWritePolicy(state)
        for (const t of targets) {
          const resolved = resolveCandidatePath(t, baseDir)
          const hostCheck = checkSensitiveHostPath(resolved, { mode: 'write', vaultRoot: state.vault })
          if (!hostCheck.ok) return { kind: 'deny', reason: hostCheck.reason }
          const vaultRel = state.vault ? vaultRelativePosix(resolved, state.vault) : null
          if (vaultRel !== null) {
            const scope = validateBotVaultWriteScope({
              relPosix: vaultRel,
              role: 'project_bot',
              botId: state.botId,
              docPath: state.docPath,
              configDocPath: state.configDocPath,
            })
            if (!scope.ok) return { kind: 'deny', reason: scope.reason }
            continue
          }
          if (state.executionStance === 'delegate_only') {
            return {
              kind: 'deny',
              reason: `项目管家当前处于「仅调度不下场（delegate_only）」模式，禁止直接修改非 Vault 项目目录文件（${t}）；请通过 agent_send 派发执行会话完成代码或仓库修改。`,
            }
          }
          const projectPolicy = checkManagerProjectWritePolicy({
            resolved,
            rawTarget: t,
            rootPath: state.rootPath,
            codeWritePolicy: effectivePolicy,
            roleLabel: '项目管家',
          })
          if (!projectPolicy.ok) {
            return { kind: 'deny', reason: projectPolicy.reason }
          }
        }
      } else if (name === 'mcp__anywhere__device_call') {
        const callArgs = extractExecArgs(exec)
        const remoteTool = typeof callArgs.tool === 'string' ? callArgs.tool.trim().toLowerCase() : ''
        if (REMOTE_FS_WRITE_TOOLS.has(remoteTool)) {
          const effectivePolicy = resolveEffectiveCodeWritePolicy(state)
          const remoteTarget = String(
            callArgs?.args?.path ?? callArgs?.params?.path ?? callArgs?.path ?? '',
          ).trim()
          if (effectivePolicy === 'vault_only') {
            return {
              kind: 'deny',
              reason: `当前项目写权限策略为「仅 Vault 文档」（vault_only）：禁止通过 device_call(${remoteTool}) 直接修改远端项目目录文件（${remoteTarget || '未指定路径'}）。请通过 agent_send 派发执行会话处理，或在项目设置中调整写权限策略。`,
            }
          }
          if (effectivePolicy === 'repo_markdown' && !isMarkdownFilePath(remoteTarget)) {
            return {
              kind: 'deny',
              reason: `当前项目写权限策略为「含仓库 Markdown 文档」（repo_markdown）：仅允许通过 device_call 修改 Markdown（.md）文档，禁止修改非 Markdown 文件（${remoteTarget || '未指定路径'}）。请通过 agent_send 派发执行会话完成代码修改。`,
            }
          }
        }
      }
      return next()
    })
    guarded = true
  }

  const promptOverridden = syncContractSection(agent, state.contractText, 'anywhere: project-bot platform contract')
  return {
    alreadyApplied: false,
    updated: false,
    docPath: state.docPath,
    configDocPath: state.configDocPath,
    codeWritePolicy: resolveEffectiveCodeWritePolicy(state),
    allowedGlobal,
    deniedGlobal,
    sandboxConfigured,
    guarded,
    promptOverridden,
  }
}
