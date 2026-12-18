// Unified runtime policy core for ALL AnywhereAI Bot roles (Chief, Custom Subordinate Bots, Project Bots, Monitor, Reporter).
// Centralizes:
//   1) `tools.restrict({ allow })` for global DSH tools (refreshed on `tools/change`);
//   2) `llm/stream` tool filtering for locally-scoped tools (DS-Bot `rt.teamTools`, MCP tools, etc.) with
//      proper `markAgentLoopRequest` resolution across workspace & packaged desktop install anchors;
//   3) `system-prompt/assemble` filtering to strip DS-Bot's conflicting `bot-identity` section (group chat / create_bot /
//      "no headings" rules) and `tool:<name>` guidance for every disallowed tool;
//   4) `tools/pre-execute` hard guard and idempotent `anywhere-platform-contract` section registration.
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { isBuiltinWorkerBotName } from './bot-host.mjs'
import {
  canonicalPath,
  checkSensitiveHostPath,
  extractNativeToolPaths,
  isPathWithin,
  resolveCandidatePath,
  validateBotVaultWriteScope,
  vaultRelativePosix,
} from './path-guard.mjs'

/** 3-tier manager write policy for project code directories (v4 A5; default open: `project_code`). Vault writes remain allowed via native tools in all tiers. */
export const CODE_WRITE_POLICIES = new Set(['vault_only', 'repo_markdown', 'project_code'])
export const DEFAULT_CODE_WRITE_POLICY = 'project_code'

function listHasToolName(list, name) {
  if (!list) return false
  const bare = name.startsWith('mcp__anywhere__') ? name.slice('mcp__anywhere__'.length) : null
  if (list instanceof Set) {
    return list.has(name) || (bare !== null && list.has(bare))
  }
  if (Array.isArray(list)) {
    return list.includes(name) || (bare !== null && list.includes(bare))
  }
  return false
}

/**
 * Adaptive platform MCP tool filter: honors explicit `excludedMcpTools` / `omittedAdaptiveTools`
 * (accepting either `mcp__anywhere__*` or bare names).
 * NOTE: Hub-persisted `schedule`, `watcher`, and `reminder` are durable control-plane tools and are
 * never auto-excluded based on ephemeral executor-native timer/cron flags (`nativeSchedule`/`nativeMonitor`/`nativeReminder`).
 */
export function isAdaptivelyExcludedMcpTool(name, opts) {
  if (!opts || typeof name !== 'string') return false
  if (listHasToolName(opts.excludedMcpTools, name) || listHasToolName(opts.omittedAdaptiveTools, name)) {
    return true
  }
  return false
}

export const REMOTE_FS_WRITE_TOOLS = new Set([
  'fs.write',
  'fs.edit',
  'fs.patch',
  'fs.apply_patch',
  'fs.delete',
  'fs.remove',
  'fs.mkdir',
  'fs.move',
  'fs.rename',
])

export function normalizeCodeWritePolicy(raw) {
  if (typeof raw === 'string') {
    const clean = raw.trim().toLowerCase()
    if (CODE_WRITE_POLICIES.has(clean)) return clean
  }
  return DEFAULT_CODE_WRITE_POLICY
}

export function isMarkdownFilePath(filePath) {
  if (typeof filePath !== 'string') return false
  return /\.(?:md|mdx|markdown)$/i.test(filePath.trim())
}

function unquoteConfigScalar(raw) {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  if (!trimmed) return ''
  if (trimmed.length >= 2 && trimmed[0] === '"' && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed)
      return typeof parsed === 'string' ? parsed.trim() : ''
    } catch {
      return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\').trim()
    }
  }
  if (trimmed.length >= 2 && trimmed[0] === "'" && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'").trim()
  }
  return trimmed.replace(/\s+#.*$/, '').trim()
}

function parseProjectConfigMeta(body) {
  if (typeof body !== 'string') return null
  const lines = body.replace(/\r\n/g, '\n').split('\n')
  if (lines[0]?.trim() !== '---') return null
  let docType = ''
  let rootPath = ''
  let codeWritePolicy = DEFAULT_CODE_WRITE_POLICY
  let deviceId = ''
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]
    if (line.trim() === '---') break
    const m = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line)
    if (!m) continue
    const key = m[1].toLowerCase()
    const val = unquoteConfigScalar(m[2])
    if (key === 'type') docType = val
    else if (key === 'root_path') rootPath = val
    else if (key === 'code_write_policy' && val) codeWritePolicy = normalizeCodeWritePolicy(val)
    else if (key === 'device_id') deviceId = val
  }
  if (docType && docType !== 'project-config') return null
  if (!rootPath) return null
  return { rootPath, codeWritePolicy, deviceId: deviceId || null }
}

function collectVaultProjectConfigs(vaultRoot) {
  if (typeof vaultRoot !== 'string' || vaultRoot.trim() === '') return []
  const projectsDir = join(vaultRoot.trim(), 'projects')
  if (!existsSync(projectsDir)) return []
  const configs = []
  const walk = (dir, depth) => {
    if (depth > 6) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const ent of entries) {
      if (ent.name.startsWith('.')) continue
      const full = join(dir, ent.name)
      if (ent.isDirectory()) {
        walk(full, depth + 1)
      } else if (ent.isFile() && ent.name.toLowerCase() === 'config.md') {
        try {
          const parsed = parseProjectConfigMeta(readFileSync(full, 'utf8'))
          if (parsed) configs.push(parsed)
        } catch {
          // Ignore unreadable config doc.
        }
      }
    }
  }
  walk(projectsDir, 0)
  return configs
}

function normLexicalPath(p) {
  const clean = String(p ?? '').trim().replace(/\\/g, '/').replace(/\/+$/, '')
  return process.platform === 'darwin' || process.platform === 'win32' ? clean.toLowerCase() : clean
}

function isLexicalPathWithin(target, root) {
  const t = normLexicalPath(target)
  const r = normLexicalPath(root)
  if (!t || !r) return false
  return t === r || t.startsWith(`${r}/`)
}

/**
 * Fallback project write-policy resolver scanning `vault/projects/<...>/config.md`.
 * Returns the deepest matching project `{ rootPath, codeWritePolicy, deviceId }` containing `targetPath`
 * (matching canonical path first, plus lexical normalized path for remote device targets), or `null`.
 */
export function resolveVaultProjectWritePolicy(vaultRoot, targetPath, opts = {}) {
  if (!vaultRoot || typeof targetPath !== 'string' || targetPath.trim() === '') return null
  const configs = collectVaultProjectConfigs(vaultRoot)
  if (configs.length === 0) return null
  const filterDevice = typeof opts?.deviceId === 'string' && opts.deviceId.trim() !== '' ? opts.deviceId.trim() : null
  const targetCanonical = canonicalPath(targetPath)
  let best = null
  let bestDepth = -1
  for (const cfg of configs) {
    if (filterDevice && cfg.deviceId && cfg.deviceId !== filterDevice) continue
    const cfgCanonical = canonicalPath(cfg.rootPath)
    const matched = isPathWithin(targetCanonical, cfgCanonical) || isLexicalPathWithin(targetPath, cfg.rootPath)
    if (!matched) continue
    const depth = Math.max(cfgCanonical.length, normLexicalPath(cfg.rootPath).length)
    if (depth > bestDepth) {
      bestDepth = depth
      best = cfg
    }
  }
  return best
}

function checkRemoteDeviceFsWritePolicy({ callArgs, vault, resolveProjectWritePolicy, roleLabel }) {
  const remoteTool = typeof callArgs?.tool === 'string' ? callArgs.tool.trim().toLowerCase() : ''
  if (!REMOTE_FS_WRITE_TOOLS.has(remoteTool)) return { ok: true }
  const remoteTarget = String(callArgs?.args?.path ?? callArgs?.params?.path ?? callArgs?.path ?? '').trim()
  if (!remoteTarget) return { ok: true }
  const deviceId = typeof callArgs?.device === 'string' ? callArgs.device.trim() : (typeof callArgs?.device_id === 'string' ? callArgs.device_id.trim() : undefined)
  const projMatch = typeof resolveProjectWritePolicy === 'function'
    ? resolveProjectWritePolicy(remoteTarget, { deviceId })
    : resolveVaultProjectWritePolicy(vault, remoteTarget, { deviceId })
  if (!projMatch || !projMatch.rootPath) return { ok: true }
  const policy = normalizeCodeWritePolicy(projMatch.codeWritePolicy)
  if (policy === 'project_code') return { ok: true, policy }
  if (policy === 'repo_markdown') {
    if (isMarkdownFilePath(remoteTarget)) return { ok: true, policy }
    return {
      ok: false,
      policy,
      reason: `当前项目写权限策略为「含仓库 Markdown 文档」（repo_markdown）：${roleLabel}仅允许通过 device_call 修改项目仓库内的 Markdown（.md）文档，禁止修改非 Markdown 文件（${remoteTarget}）。请通过 agent_send / project_dispatch 派发执行会话完成代码修改。`,
    }
  }
  return {
    ok: false,
    policy,
    reason: `当前项目写权限策略为「仅 Vault 文档」（vault_only）：项目代码目录（${projMatch.rootPath}）对${roleLabel}只读，禁止通过 device_call(${remoteTool}) 直接写入（${remoteTarget}）。请通过 agent_send / project_dispatch 派发执行会话处理，或在项目设置中调整写权限策略。`,
  }
}

/**
 * Enforce path-based 3-tier write policy for manager bots writing outside Vault.
 * Native write tools are NEVER removed globally so Vault writes always succeed; outside Vault:
 *  - `project_code` (default open): allows normal host/project filesystem writes (only sensitive host paths
 *    checked by `checkSensitiveHostPath` and Vault scope rules remain restricted).
 *  - `repo_markdown` (opt-in): allows `.md`/`.mdx`/`.markdown` files inside `rootPath`; denies code/out-of-root writes.
 *  - `vault_only` (opt-in): project code directory & non-Vault paths are read-only.
 */
export function checkManagerProjectWritePolicy({
  resolved,
  rawTarget,
  rootPath = null,
  codeWritePolicy = DEFAULT_CODE_WRITE_POLICY,
  roleLabel = '项目管家',
} = {}) {
  const policy = normalizeCodeWritePolicy(codeWritePolicy)
  if (!resolved) {
    return { ok: false, policy, reason: `${roleLabel}写入目标路径无效（${String(rawTarget ?? '')}）。` }
  }
  if (policy === 'project_code') {
    return { ok: true, policy }
  }
  const canonicalRootPath = typeof rootPath === 'string' && rootPath.trim() !== '' ? canonicalPath(rootPath.trim()) : null
  if (policy === 'repo_markdown') {
    if (!canonicalRootPath) {
      return {
        ok: false,
        policy,
        reason: `当前项目写权限策略为「含仓库 Markdown 文档」（repo_markdown）：${roleLabel}未绑定本地代码目录，禁止写入非 Vault 路径（${rawTarget}）。`,
      }
    }
    if (!isPathWithin(resolved.canonical, canonicalRootPath)) {
      return {
        ok: false,
        policy,
        reason: `当前项目写权限策略为「含仓库 Markdown 文档」（repo_markdown）：${roleLabel}仅允许写入 Vault 文档树与绑定项目目录（${rootPath}）内的 Markdown 文件，禁止写入越界路径（${rawTarget}）。`,
      }
    }
    if (isMarkdownFilePath(resolved.canonical)) {
      return { ok: true, policy }
    }
    return {
      ok: false,
      policy,
      reason: `当前项目写权限策略为「含仓库 Markdown 文档」（repo_markdown）：${roleLabel}仅可直接修改 Vault 文档与项目仓库内的 Markdown（.md）文档，禁止直接改动代码文件（${rawTarget}）。请通过 agent_send 派发执行会话完成代码修改，或在项目设置中调整写权限策略。`,
    }
  }
  return {
    ok: false,
    policy,
    reason: canonicalRootPath
      ? `当前项目写权限策略为「仅 Vault 文档」（vault_only）：项目代码目录（${rootPath}）及非 Vault 路径对${roleLabel}只读，禁止直接写入（${rawTarget}）。请通过 agent_send 派发执行会话处理仓库修改，或在项目设置中切换为「含仓库 Markdown 文档」或「允许直接改项目代码」。`
      : `当前项目写权限策略为「仅 Vault 文档」（vault_only）：${roleLabel}仅允许写入绑定项目文档树与自身档案目录，禁止写入非 Vault 路径（${rawTarget}）。`,
  }
}

/** Native DSH read/search tools. */
export const NATIVE_READ_TOOLS = new Set([
  'read',
  'read_image',
  'glob',
  'grep',
  'ls',
  'list',
  'find',
  'search',
  'read_file',
  'view_file',
])

/** Native DSH file mutation tools. */
export const NATIVE_WRITE_TOOLS = new Set([
  'write',
  'edit',
  'apply_patch',
  'write_file',
  'edit_file',
  'multi_edit',
  'replace_file_content',
])

export const NATIVE_FILE_TOOLS = new Set([
  ...NATIVE_READ_TOOLS,
  ...NATIVE_WRITE_TOOLS,
])

/** Native DSH shell, web, and skill tools permitted for Chief, Project Bots & Custom Subordinate Bots (excludes schedule_*, *_mcp_resource*, plugin_manager, todo_write). */
export const NATIVE_EXEC_WEB_TOOLS = new Set([
  'bash',
  'pwsh',
  'job_output',
  'job_list',
  'job_kill',
  'working_directory',
  'web_search',
  'web_fetch',
  'skill',
  'present',
])

/** DS-Bot team tools actually supported by AnywhereAI UI, multi-bot collaboration & long-lived own-chat recall. */
export const DS_BOT_COLLAB_TOOLS = new Set([
  'ask_user',
  'list_bots',
  'message_bot',
  'read_own_chat',
])

/** DS-Bot persistent browser plugin tool surfaces (`task` = 1 tool; `script` = 3 tools; `refs` = 12 tools). */
export const DS_BOT_BROWSER_TASK_TOOLS = new Set([
  'browser_task',
])

export const DS_BOT_BROWSER_SCRIPT_TOOLS = new Set([
  'browser_exec',
  'browser_handoff',
  'browser_resume',
])

export const DS_BOT_BROWSER_REFS_TOOLS = new Set([
  'browser_open',
  'browser_snapshot',
  'browser_click',
  'browser_upload',
  'browser_type',
  'browser_select',
  'browser_press',
  'browser_tabs',
  'browser_back',
  'browser_screenshot',
  'browser_handoff',
  'browser_resume',
])

export const DS_BOT_ALL_BROWSER_TOOLS = new Set([
  ...DS_BOT_BROWSER_TASK_TOOLS,
  ...DS_BOT_BROWSER_SCRIPT_TOOLS,
  ...DS_BOT_BROWSER_REFS_TOOLS,
])

/**
 * Canonical Hub MCP whitelist for Chief (built-in Super Agent, 29 tools).
 * Excludes worker-only tools (`project_escalate`, `candidate_write`, `window_skip`, `report_deliver`, `notify_anywhere`,
 * `source_window_get`, `source_windows_list`) and all deprecated/removed tools.
 */
export const CHIEF_MCP_TOOLS = new Set([
  'mcp__anywhere__chief_board',
  'mcp__anywhere__project_board',
  'mcp__anywhere__agent_list',
  'mcp__anywhere__session_list',
  'mcp__anywhere__session_outline',
  'mcp__anywhere__session_read',
  'mcp__anywhere__session_grep',
  'mcp__anywhere__agent_ask',
  'mcp__anywhere__agent_send',
  'mcp__anywhere__agent_stop',
  'mcp__anywhere__task_cancel',
  'mcp__anywhere__session_archive',
  'mcp__anywhere__project_dispatch',
  'mcp__anywhere__review_request',
  'mcp__anywhere__inbox_request',
  'mcp__anywhere__todo_add',
  'mcp__anywhere__proposal_create',
  'mcp__anywhere__device_list',
  'mcp__anywhere__device_call',
  'mcp__anywhere__project_status_update',
  'mcp__anywhere__sources_list',
  'mcp__anywhere__source_query',
  'mcp__anywhere__custom_source',
  'mcp__anywhere__candidates_pending',
  'mcp__anywhere__candidate_resolve',
  'mcp__anywhere__reminder',
  'mcp__anywhere__schedule',
  'mcp__anywhere__watcher',
  'mcp__anywhere__pack',
])

/**
 * Default Hub MCP whitelist for Custom Subordinate Bots (11 tools; `project_dispatch` added dynamically only when
 * `bots/org.md` assigns supervised Managed Project Bots).
 */
export const CUSTOM_BOT_DEFAULT_MCP_TOOLS = new Set([
  'mcp__anywhere__agent_list',
  'mcp__anywhere__session_list',
  'mcp__anywhere__session_outline',
  'mcp__anywhere__session_read',
  'mcp__anywhere__session_grep',
  'mcp__anywhere__agent_ask',
  'mcp__anywhere__agent_send',
  'mcp__anywhere__review_request',
  'mcp__anywhere__inbox_request',
  'mcp__anywhere__proposal_create',
  'mcp__anywhere__notify_anywhere',
])

export const CHIEF_NATIVE_TOOLS = new Set([
  ...NATIVE_FILE_TOOLS,
  ...NATIVE_EXEC_WEB_TOOLS,
])

/**
 * DS-Bot and DSH system-prompt sections that conflict with AnywhereAI's platform contract, Vault memory, or tool policy:
 * - `bot-identity`: DS-Bot's English group-chat / `create_bot` / `show_view` / `request_secret` / "no headings" rules;
 * - `bot-memory`: DS-Bot's separate memory prompt citing blocked `remember`/`forget`/`recall` & `<DSH_HOME>/bot/memory`;
 * - `harness:identity` / `deployment:persona-prefix`: generic DeepSeek Harness & "coding agent" identity prefix;
 * - `mcp-resource-servers`: instructs calling blocked `list_mcp_resources` / `read_mcp_resource` tools;
 * - `ui:deliverable-file-references`: DSH desktop file-link & `present` rules (replaced per-role in platform-prompt.mjs);
 * - `computer-use:ds-bot`: DS-Bot CUA guidance (defensive drop).
 */
export const DEFAULT_DROPPED_PROMPT_SECTIONS = new Set([
  'bot-identity',
  'bot-memory',
  'harness:identity',
  'deployment:persona-prefix',
  'mcp-resource-servers',
  'ui:deliverable-file-references',
  'computer-use:ds-bot',
])

/** Redundant / conflicting DSH & DS-Bot clock injections superseded by AnywhereAI's user-timezone `[当前时间]`. */
export const STRIPPED_TIME_CONTEXT_KINDS = new Set([
  'time-context',
  'ds-bot-time-context',
])

export const CHIEF_DENY_REASON =
  '该工具不属于当前总管（Anywhere）的授权白名单（如群聊、独立记忆/建 Bot、冲突的 schedule_* 或非总管专用工具已被平台屏蔽）；请使用平台原生文件工具、ask_user、message_bot、read_own_chat、browser_task 或已授权的 mcp__anywhere__* / 外部 MCP 工具。'

export const SUBORDINATE_BOT_DENY_REASON =
  '该工具不属于当前专项 Bot 的授权白名单；请使用原生文件/执行工具、ask_user、message_bot、已授权的 mcp__anywhere__* 协作工具或显式绑定的外部 MCP 工具。'

export const BUILTIN_WORKER_MESSAGE_DENY_REASON =
  '信息源Bot 与 简报Bot 是平台内置单向后台管道角色，仅由信息源监控管线与日程调度触发，禁止总管或其他 Bot 通过 message_bot 主动发消息或对话。如需查看信息源或待处理候选，请直接调用 mcp__anywhere__sources_list / source_query / candidates_pending；如需查看日报或复盘，请直接读取文档库。'

export const BUILTIN_WORKER_LIST_DENY_REASON =
  '信息源Bot 与 简报Bot 是平台内置后台管道角色，不属于可对话的团队 Bot，不可通过 list_bots 检索或通过 message_bot 对话。'

export const PROJECT_BOT_MESSAGE_DENY_REASON =
  '托管项目管家（Project Bot）禁止通过 message_bot 直接对话（避免与 project_dispatch / project_escalate 双通道重复唤醒及多轮消息轰炸）。请统一使用 mcp__anywhere__project_dispatch(project=..., goal=..., reply_to=...)；若仅为单向同步、无需对方回复确认，请传 reply_to="none"。查项目进展请直接用 project_board / session_list。'

export const MESSAGE_BOT_PING_PONG_DENY_REASON =
  '防消息轰炸熔断：10 分钟内无用户新消息介入时，禁止通过 message_bot 与同一 Bot 连续多轮往返（上限 2 次）。请直接汇总当前结论或阻塞一次性告知用户，或调用 inbox_request 请用户决策。'

const BUILTIN_WORKER_IDS = new Set(['ag_monitor', 'ag_reporter'])
const MESSAGE_BOT_PING_PONG_WINDOW_MS = 10 * 60_000
const MESSAGE_BOT_PING_PONG_MAX_SENDS = 2

function normalizePeerRef(raw) {
  if (typeof raw !== 'string') return ''
  return raw
    .trim()
    .replace(/^["'`「『]+|["'`」』]+$/g, '')
    .trim()
    .replace(/^@+/, '')
    .trim()
}

export function isBuiltinWorkerPeerRef(rawRef, customChecker) {
  const clean = normalizePeerRef(rawRef)
  if (clean === '') return false
  if (BUILTIN_WORKER_IDS.has(clean.toLowerCase())) return true
  if (isBuiltinWorkerBotName(clean)) return true
  if (typeof customChecker === 'function' && Boolean(customChecker(clean))) return true
  return false
}

export function isManagedProjectBotPeerRef(rawRef, customChecker) {
  const clean = normalizePeerRef(rawRef)
  if (clean === '') return false
  if (typeof customChecker === 'function' && Boolean(customChecker(clean))) return true
  return false
}

function hasHumanUserMessage(messages) {
  if (!Array.isArray(messages)) return false
  return messages.some((msg) => {
    if (!msg || typeof msg !== 'object' || msg.role !== 'user') return false
    const src = msg.source
    if (src === undefined || src === null) return true
    if (typeof src === 'object' && src.kind === 'user') return true
    return false
  })
}

function checkAndRecordMessageBotSend(state, args) {
  if (args?.reply_to === 'user') return { allowed: true }
  const peerKey = normalizePeerRef(args?.to).toLowerCase()
  if (peerKey === '') return { allowed: true }
  const now = state.now()
  const cutoff = Math.max(now - MESSAGE_BOT_PING_PONG_WINDOW_MS, state.lastHumanUserAt ?? 0)
  const prev = state.messageBotSends.get(peerKey) ?? []
  const recent = prev.filter((ts) => ts > cutoff)
  if (recent.length >= MESSAGE_BOT_PING_PONG_MAX_SENDS) {
    state.messageBotSends.set(peerKey, recent)
    return { allowed: false, count: recent.length }
  }
  recent.push(now)
  state.messageBotSends.set(peerKey, recent)
  if (state.messageBotSends.size > 128) {
    for (const [k, list] of state.messageBotSends) {
      if (list.every((ts) => ts <= cutoff)) state.messageBotSends.delete(k)
    }
  }
  return { allowed: true, count: recent.length }
}

function extractToolCallArgs(exec) {
  const raw = exec?.input ?? exec?.args ?? exec?.arguments ?? exec?.params
  if (raw === null || raw === undefined) return {}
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

function extractTextFromToolContent(content) {
  if (!Array.isArray(content)) return undefined
  const parts = content
    .filter((block) => block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
  return parts.length > 0 ? parts.join('\n') : undefined
}

export function filterTeamNamesText(text, isBlockedRef) {
  if (typeof text !== 'string' || !text.includes('Team:')) return text
  return text.replace(/(Team:\s*)([^\n]+)/g, (_m, prefix, listStr) => {
    const kept = String(listStr)
      .split(',')
      .map((s) => s.trim())
      .filter((name) => name !== '' && !isBlockedRef(name))
    return `${prefix}${kept.join(', ')}`
  })
}

export function filterListBotsOutput(text, isBlockedRef) {
  if (typeof text !== 'string' || text === '') return text
  const lines = text.split('\n')
  const out = []
  let inBotsSection = false
  let skippingBot = false
  for (const line of lines) {
    if (line === 'Bots:') {
      inBotsSection = true
      skippingBot = false
      out.push(line)
      continue
    }
    if (inBotsSection && (line === '' || line.startsWith('Group chats:'))) {
      inBotsSection = false
      skippingBot = false
      out.push(line)
      continue
    }
    if (inBotsSection) {
      if (line.startsWith('- ')) {
        const rest = line.slice(2)
        const cutParen = rest.indexOf(' (')
        const cutDash = rest.indexOf(' — ')
        let end = rest.length
        if (cutParen >= 0 && cutParen < end) end = cutParen
        if (cutDash >= 0 && cutDash < end) end = cutDash
        const botName = rest.slice(0, end).trim()
        if (isBlockedRef(botName)) {
          skippingBot = true
          continue
        }
        skippingBot = false
        out.push(line)
        continue
      }
      if (skippingBot && (line.startsWith('  ') || line.startsWith('\t'))) {
        continue
      }
      skippingBot = false
    }
    out.push(line)
  }
  return filterTeamNamesText(out.join('\n'), isBlockedRef)
}

function attachPeerBotChannelGuards(agent, getCustomChecker) {
  if (!agent?.ctx || typeof agent.ctx.on !== 'function') return
  agent.ctx.on('tools/post-execute', async (exec, result, next) => {
    const name = exec?.name
    if (name !== 'list_bots' && name !== 'message_bot') return next()
    if (!result || result.isError) return next()
    const rawText = typeof result.value === 'string' ? result.value : extractTextFromToolContent(result.content)
    if (typeof rawText !== 'string') return next()
    const isBlocked = (ref) => isBuiltinWorkerPeerRef(ref, getCustomChecker())
    const filtered = name === 'list_bots'
      ? filterListBotsOutput(rawText, isBlocked)
      : filterTeamNamesText(rawText, isBlocked)
    if (filtered === rawText) return next()
    if (typeof result.value === 'string') {
      return { kind: 'accept', value: filtered }
    }
    return { kind: 'accept', content: [{ type: 'text', text: filtered }] }
  })
}

/**
 * Resolve DS-Bot persistent browser plugin configuration from env (`AA_BROWSER_PLUGIN=task|script|refs|off`).
 * Defaults to `'task'` (single isolated `browser_task(goal)` tool with per-Bot persistent profile & ARIA refs).
 */
export function resolveBrowserPluginConfig(env = process.env) {
  const raw = typeof env?.AA_BROWSER_PLUGIN === 'string' ? env.AA_BROWSER_PLUGIN.trim().toLowerCase() : ''
  const plugin = raw === 'off' || raw === 'none' || raw === '0' || raw === 'false'
    ? null
    : raw === 'script'
      ? 'script'
      : raw === 'refs'
        ? 'refs'
        : 'task'
  const allowedTools = plugin === 'script'
    ? new Set(DS_BOT_BROWSER_SCRIPT_TOOLS)
    : plugin === 'refs'
      ? new Set(DS_BOT_BROWSER_REFS_TOOLS)
      : plugin === 'task'
        ? new Set(DS_BOT_BROWSER_TASK_TOOLS)
        : new Set()
  const headless = env?.AA_BROWSER_HEADLESS === '0' || env?.AA_BROWSER_HEADLESS === 'false' ? false : true
  return { plugin, allowedTools, headless }
}

/**
 * Matches third-party MCP tool names (`mcp__<slug>__<tool>`) while strictly excluding reserved platform
 * `mcp__anywhere__*` tools (which must pass each role's explicit allowlist).
 */
export function isUserMcpToolName(name) {
  return (
    typeof name === 'string' &&
    name.startsWith('mcp__') &&
    !name.startsWith('mcp__anywhere__') &&
    name.indexOf('__', 5) > 5
  )
}

export function isChiefToolAllowed(name, opts = {}) {
  if (typeof name !== 'string' || name === '') return false
  if (isAdaptivelyExcludedMcpTool(name, opts)) return false
  const isDelegateOnly = opts.executionStance === 'delegate_only'
  if (isDelegateOnly) {
    if (NATIVE_FILE_TOOLS.has(name) || name === 'present') return true
  } else {
    if (CHIEF_NATIVE_TOOLS.has(name)) return true
  }
  if (DS_BOT_COLLAB_TOOLS.has(name)) return true
  if (!isDelegateOnly) {
    const browserCfg = opts.browserPlugin !== undefined
      ? resolveBrowserPluginConfig({ AA_BROWSER_PLUGIN: opts.browserPlugin === null ? 'off' : String(opts.browserPlugin) })
      : resolveBrowserPluginConfig()
    if (browserCfg.allowedTools.has(name)) return true
  }
  if (CHIEF_MCP_TOOLS.has(name)) return true
  if (isUserMcpToolName(name)) {
    return typeof opts.isUserMcpTool === 'function' ? Boolean(opts.isUserMcpTool(name)) : true
  }
  return false
}

export function isSubordinateBotToolAllowed(name, opts = {}) {
  if (typeof name !== 'string' || name === '') return false
  if (isAdaptivelyExcludedMcpTool(name, opts)) return false
  if (CHIEF_NATIVE_TOOLS.has(name)) return true
  if (DS_BOT_COLLAB_TOOLS.has(name)) return true
  if (opts.allowBrowser === true) {
    const browserCfg = opts.browserPlugin !== undefined
      ? resolveBrowserPluginConfig({ AA_BROWSER_PLUGIN: opts.browserPlugin === null ? 'off' : String(opts.browserPlugin) })
      : resolveBrowserPluginConfig()
    if (browserCfg.allowedTools.has(name)) return true
  }
  if (CUSTOM_BOT_DEFAULT_MCP_TOOLS.has(name)) return true
  if (opts.allowProjectDispatch === true && name === 'mcp__anywhere__project_dispatch') return true
  if (isUserMcpToolName(name)) {
    return typeof opts.isUserMcpTool === 'function' ? Boolean(opts.isUserMcpTool(name)) : true
  }
  return false
}

// ── Shared DSH runtime enforcement primitives ────────────────────────────────────────────────────────────────

let markAgentLoopRequestFn
let markAgentLoopRequestPromise
let markAgentLoopRequestSettled = false

export function ensureMarkAgentLoopRequest() {
  if (markAgentLoopRequestSettled) return Promise.resolve(markAgentLoopRequestFn)
  if (markAgentLoopRequestPromise) return markAgentLoopRequestPromise

  const candidates = [
    import.meta.url,
    process.env.AA_DSH_INSTALL_ANCHOR,
    new URL('../../desktop/runtime/package.json', import.meta.url),
  ]
  let anyResolvable = false
  for (const anchor of candidates) {
    if (!anchor) continue
    try {
      if (typeof anchor === 'string' && !anchor.startsWith('file:') && !existsSync(anchor)) continue
      if (anchor instanceof URL && !existsSync(anchor)) continue
      const req = createRequire(anchor)
      const mod = req('@deepseek-ai/dsh-llm')
      if (typeof mod?.markAgentLoopRequest === 'function') {
        markAgentLoopRequestFn = mod.markAgentLoopRequest
        markAgentLoopRequestSettled = true
        markAgentLoopRequestPromise = Promise.resolve(markAgentLoopRequestFn)
        return markAgentLoopRequestPromise
      }
    } catch (err) {
      if (err?.code !== 'MODULE_NOT_FOUND') anyResolvable = true
      // Try next anchor or async ESM fallback.
    }
  }

  if (!anyResolvable) {
    markAgentLoopRequestSettled = true
    markAgentLoopRequestPromise = Promise.resolve(undefined)
    return markAgentLoopRequestPromise
  }

  markAgentLoopRequestPromise = (async () => {
    try {
      for (const anchor of candidates) {
        if (!anchor) continue
        try {
          if (anchor === import.meta.url) {
            const mod = await import('@deepseek-ai/dsh-llm')
            if (typeof mod?.markAgentLoopRequest === 'function') {
              markAgentLoopRequestFn = mod.markAgentLoopRequest
              return markAgentLoopRequestFn
            }
          } else {
            if (typeof anchor === 'string' && !anchor.startsWith('file:') && !existsSync(anchor)) continue
            if (anchor instanceof URL && !existsSync(anchor)) continue
            const req = createRequire(anchor)
            const resolved = req.resolve('@deepseek-ai/dsh-llm')
            const mod = await import(pathToFileURL(resolved).href)
            if (typeof mod?.markAgentLoopRequest === 'function') {
              markAgentLoopRequestFn = mod.markAgentLoopRequest
              return markAgentLoopRequestFn
            }
          }
        } catch {
          // Try next candidate.
        }
      }
      return undefined
    } finally {
      markAgentLoopRequestSettled = true
    }
  })()
  return markAgentLoopRequestPromise
}

const rootLlmFilters = new WeakMap()

/**
 * Detect DS-Bot's nested `browser_task` tool-loop LLM request.
 * `ds-bot/src/host/browser/session-model.js` reuses the owning Bot's `sessionId` and supplies the 12 internal
 * ARIA-ref driver tools (`browser_open`, `browser_snapshot`, `browser_click`, ...). Only sessions authorized
 * for `browser_task` may pass those nested driver tools through `llm/stream` unfiltered.
 */
export function isBrowserTaskDriverCall(options, checkToolAllowed) {
  if (typeof checkToolAllowed !== 'function' || !checkToolAllowed('browser_task')) return false
  if (!Array.isArray(options?.tools) || options.tools.length === 0) return false
  return options.tools.every((tool) => DS_BOT_BROWSER_REFS_TOOLS.has(tool?.name ?? tool?.function?.name))
}

/**
 * Filter `options.tools` in `llm/stream` for a single agent/session. This catches locally-scoped tools
 * (like DS-Bot `rt.teamTools`) that DSH's `tools.restrict()` cannot mask.
 */
export function registerSessionLlmToolFilter(agent, predicate, label = 'anywhere: llm tool filter') {
  const rootCtx = agent?.ctx?.root ?? agent?.ctx
  if (!rootCtx || typeof rootCtx.on !== 'function') return
  ensureMarkAgentLoopRequest()

  let sessionMap = rootLlmFilters.get(rootCtx)
  if (!sessionMap) {
    sessionMap = new Map()
    rootLlmFilters.set(rootCtx, sessionMap)
    rootCtx.on('llm/stream', (options, next) => {
      const sid = options?.sessionId
      const check = typeof sid === 'string' && sid !== '' ? sessionMap.get(sid) : undefined
      if (!check || !Array.isArray(options?.tools)) return next()
      if (isBrowserTaskDriverCall(options, check)) return next()
      const filtered = options.tools.filter((tool) => {
        const name = tool?.name ?? tool?.function?.name
        return check(name)
      })
      if (filtered.length === options.tools.length) return next()
      const llm = (typeof rootCtx.get === 'function' ? rootCtx.get('llm') : undefined) ?? rootCtx.llm
      if (llm && typeof llm.stream === 'function') {
        const nextOpts = { ...options, tools: filtered }
        if (typeof markAgentLoopRequestFn === 'function') {
          markAgentLoopRequestFn(nextOpts)
          return llm.stream(nextOpts)
        }
        if (markAgentLoopRequestSettled) {
          return llm.stream(nextOpts)
        }
        return (async function* () {
          const mark = await ensureMarkAgentLoopRequest()
          if (typeof mark === 'function') mark(nextOpts)
          const stream = llm.stream(nextOpts)
          if (stream && typeof stream[Symbol.asyncIterator] === 'function') {
            yield* stream
          } else {
            await stream
          }
        })()
      }
      return next()
    })
  }

  const keys = []
  const sessionId = agent?.session?.id
  if (typeof sessionId === 'string' && sessionId !== '') keys.push(sessionId)
  if (typeof agent?.id === 'string' && agent.id !== '' && !keys.includes(agent.id)) keys.push(agent.id)
  const addedKeys = keys.filter((k) => sessionMap.get(k) !== predicate)
  for (const k of addedKeys) sessionMap.set(k, predicate)
  if (addedKeys.length > 0 && typeof agent?.ctx?.effect === 'function') {
    agent.ctx.effect(() => () => {
      for (const k of addedKeys) {
        if (sessionMap.get(k) === predicate) sessionMap.delete(k)
      }
    }, label)
  }
}

/**
 * Explicitly drop per-session LLM tool filter predicates when a worker session closes,
 * ensuring no residual closure stays pinned in `rootLlmFilters` even if a mock/external scope skipped `ctx.effect`.
 */
export function unregisterSessionLlmToolFilter(rootCtx, ...sessionIds) {
  if (!rootCtx) return
  const resolvedRoot = rootCtx?.root ?? rootCtx
  const sessionMap = rootLlmFilters.get(resolvedRoot)
  if (!sessionMap) return
  for (const id of sessionIds) {
    if (typeof id === 'string' && id !== '') sessionMap.delete(id)
  }
}

export function resolveRestrictableToolNames(agent, scopedTools, globalSource) {
  const view = typeof scopedTools?.view === 'function' ? scopedTools.view(agent) : undefined
  if (view && view.restrictableNames && typeof view.restrictableNames[Symbol.iterator] === 'function') {
    return [...view.restrictableNames].filter((n) => typeof n === 'string' && n !== '' && n !== 'run_code')
  }
  const scopedDefs = typeof scopedTools?.definitions === 'function' ? (scopedTools.definitions(agent) ?? []) : []
  const fallbackDefs =
    scopedDefs.length > 0
      ? scopedDefs
      : (globalSource && globalSource !== scopedTools && typeof globalSource.definitions === 'function'
          ? (globalSource.definitions() ?? [])
          : [])
  return [...new Set(fallbackDefs.map((t) => t?.name).filter((n) => typeof n === 'string' && n !== '' && n !== 'run_code'))]
}

/**
 * Apply and maintain `tools.restrict({ allow })` for global DSH tools on `agent.ctx`, refreshing on `tools/change`.
 */
export function attachGlobalToolRestriction(agent, { rootTools, isGlobalAllowed }) {
  const allowedGlobal = []
  const deniedGlobal = []
  const scopedTools = typeof agent?.ctx?.get === 'function' ? agent.ctx.get('tools') : undefined
  const globalSource = rootTools ?? scopedTools
  let reapply
  if (scopedTools && typeof scopedTools.restrict === 'function') {
    let restrictDisposer
    let lastKey = ''
    const applyRestriction = (recordInitial) => {
      const candidateNames = resolveRestrictableToolNames(agent, scopedTools, globalSource)
      const allow = candidateNames.filter((n) => isGlobalAllowed(n)).sort()
      const deny = candidateNames.filter((n) => !isGlobalAllowed(n)).sort()
      const key = allow.length > 0 ? `allow:${allow.join(',')}` : deny.length > 0 ? `deny:${deny.join(',')}` : ''
      if (key === '' || key === lastKey) return
      lastKey = key
      if (typeof restrictDisposer === 'function') {
        try { restrictDisposer() } catch { /* ignore */ }
        restrictDisposer = undefined
      }
      if (allow.length > 0) {
        restrictDisposer = scopedTools.restrict({ allow })
        if (recordInitial) {
          allowedGlobal.push(...allow)
          deniedGlobal.push(...deny)
        }
      } else if (deny.length > 0) {
        restrictDisposer = scopedTools.restrict({ deny })
        if (recordInitial) {
          deniedGlobal.push(...deny)
        }
      }
    }
    reapply = () => applyRestriction(false)
    applyRestriction(true)
    if (typeof agent.ctx.on === 'function') {
      agent.ctx.on('tools/change', () => applyRestriction(false))
    }
  }
  return { allowedGlobal, deniedGlobal, reapply }
}

const promptFiltersInstalled = new WeakSet()

/**
 * Filter assembled system-prompt sections on `agent.ctx` via DSH's `system-prompt/assemble` hook, and strip duplicate
 * DSH / DS-Bot clock injections (`time-context`, `ds-bot-time-context`) on `agent.ctx`'s `agent/pre-step` waterfall:
 * - Drops conflicting DS-Bot / DSH sections (`DEFAULT_DROPPED_PROMPT_SECTIONS`);
 * - Drops `tool:<name>` guidance sections for any tool disallowed by `isToolAllowed`;
 * - Filters `assembled.tools` when present on older DSH assemblies;
 * - Removes preset-level `dsh-time-context` ("Browser time zone unavailable. Ask the user...") and `ds-bot-time-context`.
 */
export function attachPromptAssemblyFilter(agent, { dropSections = DEFAULT_DROPPED_PROMPT_SECTIONS, isToolAllowed, onHumanUserMessage } = {}) {
  if (!agent?.ctx || typeof agent.ctx.on !== 'function') return false
  if (promptFiltersInstalled.has(agent)) return true
  promptFiltersInstalled.add(agent)
  agent.ctx.on('system-prompt/assemble', async (_assembly, _context, next) => {
    const assembled = await next()
    if (!assembled || typeof assembled !== 'object') return assembled
    const nextSections = Array.isArray(assembled.sections)
      ? assembled.sections.filter((section) => {
          const sname = typeof section?.name === 'string' ? section.name : ''
          if (dropSections.has(sname)) return false
          if (sname.startsWith('tool:') && typeof isToolAllowed === 'function') {
            const toolName = sname.slice(5)
            if (toolName && !isToolAllowed(toolName)) return false
          }
          return true
        })
      : assembled.sections
    const nextTools = Array.isArray(assembled.tools) && typeof isToolAllowed === 'function'
      ? assembled.tools.filter((tool) => isToolAllowed(tool?.name ?? tool?.function?.name))
      : assembled.tools
    return {
      ...assembled,
      sections: nextSections,
      ...(Array.isArray(assembled.tools) ? { tools: nextTools } : {}),
    }
  })
  agent.ctx.on('agent/pre-step', async (payload, next) => {
    if (typeof onHumanUserMessage === 'function' && hasHumanUserMessage(payload?.messages)) {
      onHumanUserMessage()
    }
    const decision = await next()
    if (!decision || decision.kind === 'reject' || !Array.isArray(decision.messages)) return decision
    if (typeof onHumanUserMessage === 'function' && hasHumanUserMessage(decision.messages)) {
      onHumanUserMessage()
    }
    const nextMessages = decision.messages.filter((msg) => !STRIPPED_TIME_CONTEXT_KINDS.has(msg?.source?.kind))
    if (nextMessages.length === decision.messages.length) return decision
    return { ...decision, messages: nextMessages }
  }, { prepend: true })
  return true
}

const contractSections = new WeakMap()

/**
 * Idempotently register/update `anywhere-platform-contract` on `agent.ctx` (never root `ctx`).
 */
export function syncContractSection(agent, contractText, label = 'anywhere: platform contract') {
  if (typeof contractText !== 'string' || contractText === '') return false
  if (!agent?.ctx?.systemPrompt || typeof agent.ctx.systemPrompt.section !== 'function') return false
  const prev = contractSections.get(agent)
  if (prev && prev.text === contractText) return true
  if (typeof prev?.dispose === 'function') {
    try { prev.dispose() } catch { /* ignore */ }
  }
  let sectionDispose
  const reg = () => {
    sectionDispose = agent.ctx.systemPrompt.section({
      name: 'anywhere-platform-contract',
      order: 640,
      interpolate: false,
      text: contractText,
    })
    return sectionDispose
  }
  const effectDispose = typeof agent.ctx.effect === 'function'
    ? agent.ctx.effect(reg, label)
    : reg()
  contractSections.set(agent, {
    text: contractText,
    dispose: () => {
      if (typeof effectDispose === 'function') effectDispose()
      else if (typeof sectionDispose === 'function') sectionDispose()
    },
  })
  return true
}

// ── Chief & Custom Subordinate Bot 3-layer policy enforcers ──────────────────────────────────────────────────

const chiefStates = new WeakMap()

export function enforceChiefPolicy({ agent, rootTools, vault = null, contractText, isUserMcpTool, browserPlugin, executionStance, nativeCapabilities, excludedMcpTools, omittedAdaptiveTools, isBuiltinWorkerTarget, isManagedProjectBotTarget, resolveProjectWritePolicy, now = Date.now } = {}) {
  if (!agent || !agent.ctx) {
    return { alreadyApplied: false, updated: false, allowedGlobal: [], deniedGlobal: [], guarded: false, promptOverridden: false, promptFiltered: false }
  }
  const normalizedVault = typeof vault === 'string' && vault.trim() !== '' ? vault.trim() : null
  const existing = chiefStates.get(agent)
  if (existing) {
    const nextUserMcp = typeof isUserMcpTool === 'function' ? isUserMcpTool : existing.isUserMcpTool
    const nextBrowser = browserPlugin !== undefined ? browserPlugin : existing.browserPlugin
    const nextExecutionStance = executionStance !== undefined ? executionStance : existing.executionStance
    const nextNativeCaps = nativeCapabilities !== undefined ? nativeCapabilities : existing.nativeCapabilities
    const nextExcludedMcp = excludedMcpTools !== undefined ? excludedMcpTools : existing.excludedMcpTools
    const nextOmittedAdaptive = omittedAdaptiveTools !== undefined ? omittedAdaptiveTools : existing.omittedAdaptiveTools
    const nextWorkerTarget = typeof isBuiltinWorkerTarget === 'function' ? isBuiltinWorkerTarget : existing.isBuiltinWorkerTarget
    const nextProjectBotTarget = typeof isManagedProjectBotTarget === 'function' ? isManagedProjectBotTarget : existing.isManagedProjectBotTarget
    const nextResolveProjectPolicy = typeof resolveProjectWritePolicy === 'function' ? resolveProjectWritePolicy : existing.resolveProjectWritePolicy
    const mcpChanged =
      nextUserMcp !== existing.isUserMcpTool ||
      nextBrowser !== existing.browserPlugin ||
      nextExecutionStance !== existing.executionStance ||
      nextNativeCaps !== existing.nativeCapabilities ||
      nextExcludedMcp !== existing.excludedMcpTools ||
      nextOmittedAdaptive !== existing.omittedAdaptiveTools
    if (normalizedVault) existing.vault = normalizedVault
    existing.isUserMcpTool = nextUserMcp
    existing.browserPlugin = nextBrowser
    existing.executionStance = nextExecutionStance
    existing.nativeCapabilities = nextNativeCaps
    existing.excludedMcpTools = nextExcludedMcp
    existing.omittedAdaptiveTools = nextOmittedAdaptive
    existing.isBuiltinWorkerTarget = nextWorkerTarget
    existing.isManagedProjectBotTarget = nextProjectBotTarget
    existing.resolveProjectWritePolicy = nextResolveProjectPolicy
    if (typeof now === 'function') existing.now = now
    registerSessionLlmToolFilter(agent, existing.checkToolAllowed, 'anywhere: chief llm tool filter')
    if (mcpChanged && typeof existing.reapplyRestriction === 'function') existing.reapplyRestriction()
    const promptOverridden = syncContractSection(agent, contractText, 'anywhere: chief platform contract')
    return { alreadyApplied: true, updated: mcpChanged || promptOverridden, allowedGlobal: [], deniedGlobal: [], guarded: true, promptOverridden, promptFiltered: true }
  }

  const state = {
    vault: normalizedVault,
    isUserMcpTool: typeof isUserMcpTool === 'function' ? isUserMcpTool : undefined,
    browserPlugin,
    executionStance,
    nativeCapabilities,
    excludedMcpTools,
    omittedAdaptiveTools,
    isBuiltinWorkerTarget: typeof isBuiltinWorkerTarget === 'function' ? isBuiltinWorkerTarget : undefined,
    isManagedProjectBotTarget: typeof isManagedProjectBotTarget === 'function' ? isManagedProjectBotTarget : undefined,
    resolveProjectWritePolicy: typeof resolveProjectWritePolicy === 'function' ? resolveProjectWritePolicy : undefined,
    now: typeof now === 'function' ? now : Date.now,
    lastHumanUserAt: 0,
    messageBotSends: new Map(),
    reapplyRestriction: undefined,
    checkToolAllowed: null,
  }
  state.checkToolAllowed = (name) => isChiefToolAllowed(name, {
    isUserMcpTool: state.isUserMcpTool,
    browserPlugin: state.browserPlugin,
    executionStance: state.executionStance,
    nativeCapabilities: state.nativeCapabilities,
    excludedMcpTools: state.excludedMcpTools,
    omittedAdaptiveTools: state.omittedAdaptiveTools,
  })
  chiefStates.set(agent, state)

  registerSessionLlmToolFilter(agent, state.checkToolAllowed, 'anywhere: chief llm tool filter')
  const { allowedGlobal, deniedGlobal, reapply } = attachGlobalToolRestriction(agent, {
    rootTools,
    isGlobalAllowed: (name) => state.checkToolAllowed(name),
  })
  state.reapplyRestriction = reapply
  const promptFiltered = attachPromptAssemblyFilter(agent, {
    isToolAllowed: (name) => state.checkToolAllowed(name),
    onHumanUserMessage: () => {
      state.lastHumanUserAt = state.now()
      state.messageBotSends.clear()
    },
  })

  let guarded = false
  if (typeof agent.ctx.on === 'function') {
    agent.ctx.on('tools/pre-execute', async (exec, next) => {
      const name = exec?.name
      if (!state.checkToolAllowed(name)) {
        return { kind: 'deny', reason: CHIEF_DENY_REASON }
      }
      if (NATIVE_READ_TOOLS.has(name) || NATIVE_WRITE_TOOLS.has(name)) {
        const mode = NATIVE_WRITE_TOOLS.has(name) ? 'write' : 'read'
        const rawArgs = exec?.input ?? exec?.args ?? exec?.arguments ?? exec?.params
        const baseDir = exec?.cwd ?? agent?.session?.cwd ?? state.vault ?? process.cwd()
        const targets = extractNativeToolPaths(name, rawArgs, mode)
        for (const t of targets) {
          const resolved = resolveCandidatePath(t, baseDir)
          const hostCheck = checkSensitiveHostPath(resolved, { mode, vaultRoot: state.vault })
          if (!hostCheck.ok) return { kind: 'deny', reason: hostCheck.reason }
          const relPosix = state.vault ? vaultRelativePosix(resolved, state.vault) : null
          if (state.executionStance === 'delegate_only' && state.vault && relPosix === null) {
            return {
              kind: 'deny',
              reason: `总管当前处于「仅调度不下场（delegate_only）」模式，禁止直接读取或修改非 Vault 代码目录（${t}）；请通过 project_dispatch / agent_send 派发给对应执行会话处理。`,
            }
          }
          if (mode === 'write') {
            if (relPosix !== null) {
              const scope = validateBotVaultWriteScope({ relPosix, role: 'chief' })
              if (!scope.ok) return { kind: 'deny', reason: scope.reason }
            } else {
              const projMatch = typeof state.resolveProjectWritePolicy === 'function'
                ? state.resolveProjectWritePolicy(resolved.canonical)
                : (state.vault ? resolveVaultProjectWritePolicy(state.vault, resolved.canonical) : null)
              if (projMatch && projMatch.rootPath) {
                const policyCheck = checkManagerProjectWritePolicy({
                  resolved,
                  rawTarget: t,
                  rootPath: projMatch.rootPath,
                  codeWritePolicy: projMatch.codeWritePolicy,
                  roleLabel: '总管',
                })
                if (!policyCheck.ok) return { kind: 'deny', reason: policyCheck.reason }
              }
            }
          }
        }
      }
      if (name === 'mcp__anywhere__device_call') {
        const callArgs = extractToolCallArgs(exec)
        const remoteCheck = checkRemoteDeviceFsWritePolicy({
          callArgs,
          vault: state.vault,
          resolveProjectWritePolicy: state.resolveProjectWritePolicy,
          roleLabel: '总管',
        })
        if (!remoteCheck.ok) return { kind: 'deny', reason: remoteCheck.reason }
      }
      if (name === 'message_bot') {
        const args = extractToolCallArgs(exec)
        if (isBuiltinWorkerPeerRef(args.to, state.isBuiltinWorkerTarget)) {
          return { kind: 'deny', reason: BUILTIN_WORKER_MESSAGE_DENY_REASON }
        }
        if (isManagedProjectBotPeerRef(args.to, state.isManagedProjectBotTarget)) {
          return { kind: 'deny', reason: PROJECT_BOT_MESSAGE_DENY_REASON }
        }
        const limitCheck = checkAndRecordMessageBotSend(state, args)
        if (!limitCheck.allowed) {
          return { kind: 'deny', reason: MESSAGE_BOT_PING_PONG_DENY_REASON }
        }
      }
      if (exec?.name === 'list_bots') {
        const args = extractToolCallArgs(exec)
        if (typeof args.bot === 'string' && args.bot.trim() !== '' && isBuiltinWorkerPeerRef(args.bot, state.isBuiltinWorkerTarget)) {
          return { kind: 'deny', reason: BUILTIN_WORKER_LIST_DENY_REASON }
        }
      }
      return next()
    })
    attachPeerBotChannelGuards(agent, () => state.isBuiltinWorkerTarget)
    guarded = true
  }

  const promptOverridden = syncContractSection(agent, contractText, 'anywhere: chief platform contract')
  return { alreadyApplied: false, updated: false, allowedGlobal, deniedGlobal, guarded, promptOverridden, promptFiltered }
}

const subordinateStates = new WeakMap()

export function enforceSubordinateBotPolicy({
  agent,
  rootTools,
  vault = null,
  botId = null,
  contractText,
  isUserMcpTool,
  allowProjectDispatch = false,
  allowBrowser = false,
  browserPlugin,
  nativeCapabilities,
  excludedMcpTools,
  omittedAdaptiveTools,
  isBuiltinWorkerTarget,
  isManagedProjectBotTarget,
  now = Date.now,
} = {}) {
  if (!agent || !agent.ctx) {
    return { alreadyApplied: false, updated: false, allowedGlobal: [], deniedGlobal: [], guarded: false, promptOverridden: false, promptFiltered: false }
  }
  const normalizedVault = typeof vault === 'string' && vault.trim() !== '' ? vault.trim() : null
  const normalizedBotId = typeof botId === 'string' && botId.trim() !== '' ? botId.trim() : (typeof agent.id === 'string' && agent.id.trim() !== '' ? agent.id.trim() : null)
  const existing = subordinateStates.get(agent)
  if (existing) {
    const nextUserMcp = typeof isUserMcpTool === 'function' ? isUserMcpTool : existing.isUserMcpTool
    const nextDispatch = Boolean(allowProjectDispatch)
    const nextBrowser = Boolean(allowBrowser)
    const nextPlugin = browserPlugin !== undefined ? browserPlugin : existing.browserPlugin
    const nextNativeCaps = nativeCapabilities !== undefined ? nativeCapabilities : existing.nativeCapabilities
    const nextExcludedMcp = excludedMcpTools !== undefined ? excludedMcpTools : existing.excludedMcpTools
    const nextOmittedAdaptive = omittedAdaptiveTools !== undefined ? omittedAdaptiveTools : existing.omittedAdaptiveTools
    const nextWorkerTarget = typeof isBuiltinWorkerTarget === 'function' ? isBuiltinWorkerTarget : existing.isBuiltinWorkerTarget
    const nextProjectBotTarget = typeof isManagedProjectBotTarget === 'function' ? isManagedProjectBotTarget : existing.isManagedProjectBotTarget
    const changed =
      nextUserMcp !== existing.isUserMcpTool ||
      nextDispatch !== existing.allowProjectDispatch ||
      nextBrowser !== existing.allowBrowser ||
      nextPlugin !== existing.browserPlugin ||
      nextNativeCaps !== existing.nativeCapabilities ||
      nextExcludedMcp !== existing.excludedMcpTools ||
      nextOmittedAdaptive !== existing.omittedAdaptiveTools
    if (normalizedVault) existing.vault = normalizedVault
    if (normalizedBotId) existing.botId = normalizedBotId
    existing.isUserMcpTool = nextUserMcp
    existing.allowProjectDispatch = nextDispatch
    existing.allowBrowser = nextBrowser
    existing.browserPlugin = nextPlugin
    existing.nativeCapabilities = nextNativeCaps
    existing.excludedMcpTools = nextExcludedMcp
    existing.omittedAdaptiveTools = nextOmittedAdaptive
    existing.isBuiltinWorkerTarget = nextWorkerTarget
    existing.isManagedProjectBotTarget = nextProjectBotTarget
    if (typeof now === 'function') existing.now = now
    registerSessionLlmToolFilter(agent, existing.checkToolAllowed, 'anywhere: subordinate-bot llm tool filter')
    if (changed && typeof existing.reapplyRestriction === 'function') existing.reapplyRestriction()
    const promptOverridden = syncContractSection(agent, contractText, 'anywhere: subordinate-bot platform contract')
    return { alreadyApplied: true, updated: changed || promptOverridden, allowedGlobal: [], deniedGlobal: [], guarded: true, promptOverridden, promptFiltered: true }
  }

  const state = {
    vault: normalizedVault,
    botId: normalizedBotId,
    isUserMcpTool: typeof isUserMcpTool === 'function' ? isUserMcpTool : undefined,
    allowProjectDispatch: Boolean(allowProjectDispatch),
    allowBrowser: Boolean(allowBrowser),
    browserPlugin,
    nativeCapabilities,
    excludedMcpTools,
    omittedAdaptiveTools,
    isBuiltinWorkerTarget: typeof isBuiltinWorkerTarget === 'function' ? isBuiltinWorkerTarget : undefined,
    isManagedProjectBotTarget: typeof isManagedProjectBotTarget === 'function' ? isManagedProjectBotTarget : undefined,
    now: typeof now === 'function' ? now : Date.now,
    lastHumanUserAt: 0,
    messageBotSends: new Map(),
    reapplyRestriction: undefined,
    checkToolAllowed: null,
  }
  state.checkToolAllowed = (name) => isSubordinateBotToolAllowed(name, {
    isUserMcpTool: state.isUserMcpTool,
    allowProjectDispatch: state.allowProjectDispatch,
    allowBrowser: state.allowBrowser,
    browserPlugin: state.browserPlugin,
    nativeCapabilities: state.nativeCapabilities,
    excludedMcpTools: state.excludedMcpTools,
    omittedAdaptiveTools: state.omittedAdaptiveTools,
  })
  subordinateStates.set(agent, state)

  registerSessionLlmToolFilter(agent, state.checkToolAllowed, 'anywhere: subordinate-bot llm tool filter')
  const { allowedGlobal, deniedGlobal, reapply } = attachGlobalToolRestriction(agent, {
    rootTools,
    isGlobalAllowed: (name) => state.checkToolAllowed(name),
  })
  state.reapplyRestriction = reapply
  const promptFiltered = attachPromptAssemblyFilter(agent, {
    isToolAllowed: (name) => state.checkToolAllowed(name),
    onHumanUserMessage: () => {
      state.lastHumanUserAt = state.now()
      state.messageBotSends.clear()
    },
  })

  let guarded = false
  if (typeof agent.ctx.on === 'function') {
    agent.ctx.on('tools/pre-execute', async (exec, next) => {
      const name = exec?.name
      if (!state.checkToolAllowed(name)) {
        return { kind: 'deny', reason: SUBORDINATE_BOT_DENY_REASON }
      }
      if (NATIVE_READ_TOOLS.has(name) || NATIVE_WRITE_TOOLS.has(name)) {
        const mode = NATIVE_WRITE_TOOLS.has(name) ? 'write' : 'read'
        const rawArgs = exec?.input ?? exec?.args ?? exec?.arguments ?? exec?.params
        const baseDir = exec?.cwd ?? agent?.session?.cwd ?? state.vault ?? process.cwd()
        const targets = extractNativeToolPaths(name, rawArgs, mode)
        for (const t of targets) {
          const resolved = resolveCandidatePath(t, baseDir)
          const hostCheck = checkSensitiveHostPath(resolved, { mode, vaultRoot: state.vault })
          if (!hostCheck.ok) return { kind: 'deny', reason: hostCheck.reason }
          const relPosix = state.vault ? vaultRelativePosix(resolved, state.vault) : null
          if (state.executionStance === 'delegate_only' && state.vault && relPosix === null) {
            return {
              kind: 'deny',
              reason: `总管当前处于「仅调度不下场（delegate_only）」模式，禁止直接读取或修改非 Vault 代码目录（${t}）；请通过 project_dispatch / agent_send 派发给对应执行会话处理。`,
            }
          }
          if (mode === 'write') {
            if (relPosix !== null) {
              const scope = validateBotVaultWriteScope({
                relPosix,
                role: 'custom_bot',
                botId: state.botId,
              })
              if (!scope.ok) return { kind: 'deny', reason: scope.reason }
            } else if (state.vault) {
              const projMatch = resolveVaultProjectWritePolicy(state.vault, resolved.canonical)
              if (projMatch && projMatch.rootPath) {
                const policyCheck = checkManagerProjectWritePolicy({
                  resolved,
                  rawTarget: t,
                  rootPath: projMatch.rootPath,
                  codeWritePolicy: projMatch.codeWritePolicy,
                  roleLabel: '专项 Bot',
                })
                if (!policyCheck.ok) return { kind: 'deny', reason: policyCheck.reason }
              }
            }
          }
        }
      }
      if (name === 'message_bot') {
        const args = extractToolCallArgs(exec)
        if (isBuiltinWorkerPeerRef(args.to, state.isBuiltinWorkerTarget)) {
          return { kind: 'deny', reason: BUILTIN_WORKER_MESSAGE_DENY_REASON }
        }
        if (isManagedProjectBotPeerRef(args.to, state.isManagedProjectBotTarget)) {
          return { kind: 'deny', reason: PROJECT_BOT_MESSAGE_DENY_REASON }
        }
        const limitCheck = checkAndRecordMessageBotSend(state, args)
        if (!limitCheck.allowed) {
          return { kind: 'deny', reason: MESSAGE_BOT_PING_PONG_DENY_REASON }
        }
      }
      if (exec?.name === 'list_bots') {
        const args = extractToolCallArgs(exec)
        if (typeof args.bot === 'string' && args.bot.trim() !== '' && isBuiltinWorkerPeerRef(args.bot, state.isBuiltinWorkerTarget)) {
          return { kind: 'deny', reason: BUILTIN_WORKER_LIST_DENY_REASON }
        }
      }
      return next()
    })
    attachPeerBotChannelGuards(agent, () => state.isBuiltinWorkerTarget)
    guarded = true
  }

  const promptOverridden = syncContractSection(agent, contractText, 'anywhere: subordinate-bot platform contract')
  return { alreadyApplied: false, updated: false, allowedGlobal, deniedGlobal, guarded, promptOverridden, promptFiltered }
}
