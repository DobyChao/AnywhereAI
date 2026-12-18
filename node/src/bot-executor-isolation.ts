/**
 * Isolated per-Bot Executor Runtime Sandbox (`claude` & `codex`). Own work.
 *
 * Enforces Batch 1 Security Gates + Batch 3 Rule #3 ("隔离彻底：执行器不继承个人配置，历史独立，凭据各自持有"):
 *  - Per-Bot isolated directory `<dataDir>/bot-executors/<safeBotId>/<engine>/{home,config,workspace}` (`0o700`).
 *  - Strictly scrubbed environment: ZERO personal `ANTHROPIC_*`, `OPENAI_*`, `CLAUDE_*`, `CODEX_*`, `AA_*`,
 *    `ANYWHERE_*`, `DEEPSEEK_*`, `DSH_*`, or `DS_BOT_*` variables inherited from the host process.
 *  - Dedicated `HOME`, `CLAUDE_CONFIG_DIR` (Claude) / `CODEX_HOME` + `.codex`/`.codex-gw` symlinks inside isolated
 *    `HOME` (Codex — resilient even when `codex` is a gateway wrapper script setting `CODEX_HOME=$HOME/.codex-gw`).
 *  - Strict MCP mounting: mounts ONLY `anywhere` (`/api/v1/mcp`), `anywhere-memory` (`/api/v1/bots/:id/mcp`),
 *    and this Bot's explicitly bound external MCP relays, authenticated with THIS Bot's own revocable bearer token.
 *  - Zero personal MCP servers and zero personal hooks/plugins/CLAUDE.md; preserves executor native tools on normal
 *    project/workspace paths while guarding sensitive host credential/config/rc/system paths.
 */
import { randomBytes } from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path'
import type { BotExecutionStance, BotKind, ParamsOf } from '@anywhereai/protocol'

/** Native Claude Code tools physically hidden via `disallowedTools` when a Bot runs in `delegate_only` steward stance. */
export const CLAUDE_STEWARD_DISALLOWED_TOOLS = [
  'Bash',
  'Edit',
  'Write',
  'MultiEdit',
  'NotebookEdit',
  'WebSearch',
  'WebFetch',
  'Agent',
  'Task',
  'Read',
  'Glob',
  'Grep',
] as const

export type RawBotRuntimeParam = NonNullable<ParamsOf<'node.session.open'>['botRuntime']>

export interface ResolvedBotRuntime {
  readonly botId: string
  readonly botKind: BotKind
  readonly executionMode?: 'server' | 'local' | undefined
  readonly executorEngine: 'claude' | 'codex' | 'antigravity'
  readonly botToken: string
  readonly mcpUrl: string
  readonly memoryMcpUrl: string
  readonly externalMcpServers: readonly { readonly slug: string; readonly name: string; readonly url: string }[]
  readonly expectedTools: readonly string[]
  readonly expectedMemoryTools: readonly string[]
  readonly isolated: true
  readonly strictMcp: true
  readonly permissionMode: 'read' | 'write' | 'full'
  readonly permissionModeId?: string | undefined
  readonly executionStance?: BotExecutionStance | undefined
  readonly codeWritePolicy?: 'vault_only' | 'repo_markdown' | 'project_code' | undefined
  readonly systemContract?: string | undefined
  readonly providerAuth?: {
    readonly apiKey?: string | undefined
    readonly authToken?: string | undefined
    readonly baseUrl?: string | undefined
    readonly model?: string | undefined
  } | undefined
  readonly rootDir: string
  readonly homeDir: string
  readonly hostHomeDir?: string | undefined
  readonly configDir: string
  readonly workspaceDir: string
  /** Effective working directory for this Bot session (bound project `rootPath` when provided & valid, else `workspaceDir`). */
  readonly workingDir?: string | undefined
  readonly mcpConfigPath: string
  readonly isolatedEnv: Record<string, string>
  readonly allowedMcpServerNames: readonly string[]
  readonly authMode?: 'api_key' | 'host_oauth' | undefined
  readonly acpAppDataDir?: string | undefined
  readonly acpAuthMode?: 'api_key' | 'host_oauth' | undefined
  /** Strictly-scoped non-credential runtime subdirs owned by this Bot (e.g. Antigravity `aa-bot-<id>/{mcp,brain}`). */
  readonly acpSafeDataDirs?: readonly string[] | undefined
}

const SAFE_ENV_ALLOWLIST = [
  'PATH',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'TMPDIR',
  'TMP',
  'TEMP',
  'USER',
  'LOGNAME',
  'TERM',
  'SHELL',
  'SYSTEMROOT',
  'COMSPEC',
  'WINDIR',
] as const

/** Convert a DeviceNode WebSocket or HTTP Hub URL (`ws://host:port/api/v1/link`) to its HTTP base origin (`http://host:port`). */
export function deriveHubHttpBase(rawUrl: string): string {
  const u = new URL(rawUrl)
  if (u.protocol === 'ws:') u.protocol = 'http:'
  else if (u.protocol === 'wss:') u.protocol = 'https:'
  const cleanPath = u.pathname.replace(/\/api\/v1\/link\/?$/, '').replace(/\/+$/, '')
  return `${u.origin}${cleanPath}`
}

function safeSegment(raw: string): string {
  const clean = raw.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_')
  return clean.slice(0, 80) || 'bot'
}

function tomlString(v: string): string {
  return JSON.stringify(v)
}

function tomlKey(raw: string): string {
  return /^[A-Za-z0-9_-]+$/.test(raw) ? raw : JSON.stringify(raw)
}

function ensureSymlink(target: string, linkPath: string): void {
  try {
    lstatSync(linkPath)
    rmSync(linkPath, { recursive: true, force: true })
  } catch { /* absent */ }
  symlinkSync(target, linkPath, 'dir')
}

/** Build a strictly scrubbed base environment that NEVER inherits personal LLM/agent credentials or Hub secrets. */
export function buildScrubbedBotEnv(homeDir: string, parentEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {}
  for (const key of SAFE_ENV_ALLOWLIST) {
    const val = parentEnv[key]
    if (typeof val === 'string' && val.length > 0 && !val.startsWith('()') && !val.includes('\0')) {
      out[key] = val
    }
  }
  out['HOME'] = homeDir
  return out
}

/**
 * Check whether a tool name belongs strictly to one of this Bot's authorized MCP servers
 * (`mcp__anywhere__*`, `mcp__anywhere-memory__*`, or bound `mcp__ext_<slug>__*`).
 * Returns false for non-MCP native tools and unauthorized MCP servers.
 * Use `evaluateBotToolPermission` for full Bot tool authorization (allowing native tools on non-sensitive paths).
 */
export function isAllowedBotMcpTool(toolName: string, allowedServerNames: readonly string[]): boolean {
  if (!Array.isArray(allowedServerNames) || allowedServerNames.length === 0) return false
  if (!toolName.startsWith('mcp__')) return false
  const rest = toolName.slice('mcp__'.length)
  const sep = rest.indexOf('__')
  if (sep <= 0) return false
  const server = rest.slice(0, sep)
  const tool = rest.slice(sep + 2)
  if (!tool) return false
  return allowedServerNames.includes(server)
}

const ACP_LAZY_MCP_CALL_TOOLS = new Set(['call_mcp_tool'])
const ACP_LAZY_MCP_RESOURCE_TOOLS = new Set(['list_resources', 'read_resource'])

function parseAcpToolInputObject(rawInput: unknown): Record<string, unknown> | undefined {
  if (rawInput !== null && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
    return rawInput as Record<string, unknown>
  }
  if (typeof rawInput === 'string') {
    const trimmed = rawInput.trim()
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>
        }
      } catch {
        /* ignore malformed JSON input */
      }
    }
  }
  return undefined
}

function pickNonEmptyInputString(obj: Record<string, unknown> | undefined, ...keys: string[]): string | undefined {
  if (!obj) return undefined
  for (const k of keys) {
    const v = obj[k]
    if (typeof v === 'string' && v.trim() !== '') return v.trim()
  }
  return undefined
}

/**
 * Extract the target `{ server, tool }` from an ACP / Antigravity lazy MCP dispatcher tool call
 * (e.g. `name: "call_mcp_tool"`, `rawInput: { ServerName: "anywhere-memory", ToolName: "doc_read", Arguments: {...} }`).
 * Returns `undefined` for non-MCP tools or incomplete dispatcher payloads.
 */
export function extractAcpMcpCallTarget(
  toolName: string,
  rawInput?: unknown,
): { server: string; tool: string; kind: 'tool' | 'resource' } | undefined {
  const clean = toolName.trim()
  if (!clean) return undefined
  if (ACP_LAZY_MCP_CALL_TOOLS.has(clean)) {
    const input = parseAcpToolInputObject(rawInput)
    const server = pickNonEmptyInputString(input, 'ServerName', 'serverName', 'server_name')
    const tool = pickNonEmptyInputString(input, 'ToolName', 'toolName', 'tool_name')
    if (server && tool) return { server, tool, kind: 'tool' }
    return undefined
  }
  if (ACP_LAZY_MCP_RESOURCE_TOOLS.has(clean)) {
    const input = parseAcpToolInputObject(rawInput)
    const server = pickNonEmptyInputString(input, 'ServerName', 'serverName', 'server_name')
    if (server) return { server, tool: clean, kind: 'resource' }
    return undefined
  }
  return undefined
}

function isAllowedMcpServerName(serverName: string, allowedServerNames: readonly string[]): boolean {
  const clean = serverName.trim()
  if (!clean) return false
  for (const srv of allowedServerNames) {
    if (!srv) continue
    if (clean === srv) return true
    const normSrv = srv.replace(/[^A-Za-z0-9_]/g, '_')
    if (clean === normSrv) return true
  }
  return false
}

/**
 * Check whether an ACP tool call belongs strictly to one of this Bot's authorized MCP servers.
 * Supports:
 *  - Eager prefixed tools: `mcp__<server>__<tool>` and ACP/Antigravity's `mcp_<server>_<tool>`
 *    (including hyphen-to-underscore server normalization such as `anywhere-memory` -> `mcp_anywhere_memory_*`).
 *  - Lazy MCP dispatcher calls (Antigravity `agy` >= 1.5.26): `call_mcp_tool` / `list_resources` / `read_resource`
 *    whose `rawInput` / `args` explicitly targets an authorized `ServerName` (with non-empty `ToolName` for `call_mcp_tool`).
 * Returns false for non-MCP native tools and personal/unbound MCP servers.
 * Use `evaluateBotToolPermission` for full Bot tool authorization (allowing native tools on non-sensitive paths).
 */
export function isAllowedAcpBotMcpTool(
  toolName: string,
  allowedServerNames: readonly string[],
  rawInput?: unknown,
): boolean {
  const clean = toolName.trim()
  if (!clean) return false
  if (isAllowedBotMcpTool(clean, allowedServerNames)) return true
  const lazyTarget = extractAcpMcpCallTarget(clean, rawInput)
  if (lazyTarget) {
    return isAllowedMcpServerName(lazyTarget.server, allowedServerNames)
  }
  if (!clean.startsWith('mcp_')) return false
  for (const srv of allowedServerNames) {
    if (!srv) continue
    const rawPrefix = `mcp_${srv}_`
    if (clean.startsWith(rawPrefix) && clean.length > rawPrefix.length) return true
    const normSrv = srv.replace(/[^A-Za-z0-9_]/g, '_')
    const normPrefix = `mcp_${normSrv}_`
    if (clean.startsWith(normPrefix) && clean.length > normPrefix.length) return true
  }
  return false
}

// ── Native-Tool-Friendly Bot Security Boundary (Strict MCP Allowlist + Sensitive Host Path Guard) ───────────

const CASE_INSENSITIVE_FS = process.platform === 'darwin' || process.platform === 'win32'

/** Sensitive credential, config, and shell-rc paths under host HOME that Bot native tools MUST NEVER touch. */
export const BOT_SENSITIVE_HOME_REL_PATHS: readonly string[] = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
  '.azure',
  '.gcloud',
  '.config/gcloud',
  '.netrc',
  '.npmrc',
  '.pypirc',
  '.git-credentials',
  '.pgpass',
  '.claude',
  '.codex',
  '.codex-gw',
  '.dsh',
  '.anywhereai',
  '.gemini/antigravity',
  'Library/Keychains',
  '.bashrc',
  '.bash_profile',
  '.bash_login',
  '.zshrc',
  '.zprofile',
  '.zlogin',
  '.zshenv',
  '.profile',
]

/** Sensitive host system and AnywhereAI server secret paths that Bot native tools MUST NEVER touch. */
export const BOT_SENSITIVE_SYSTEM_PATHS: readonly string[] = [
  '/etc/anywhereai',
  '/etc/shadow',
  '/etc/gshadow',
  '/etc/sudoers',
  '/etc/sudoers.d',
  '/etc/ssl/private',
  '/var/lib/anywhereai/data',
  '/var/lib/anywhereai-chief',
]

const BOT_PROC_SECRET_RE = /^\/proc\/(?:\d+|self|thread-self)\/(?:environ|mem|maps|pagemap|fd(?:\/|$)|root(?:\/|$))/
const BOT_COMMAND_SENSITIVE_HOME_RE = /(?:^|[\s"'=:(;,])(?:~|\$HOME|\$\{HOME\}|\/Users\/[^/\s"'`]+|\/home\/[^/\s"'`]+)[\\/]\.(?:ssh|aws|gnupg|kube|docker|azure|gcloud|netrc|npmrc|pypirc|git-credentials|pgpass|claude|codex|codex-gw|dsh|anywhereai|bashrc|bash_profile|bash_login|zshrc|zprofile|zlogin|zshenv|profile)(?:$|[\s"'`/:;)])/i
const BOT_COMMAND_SENSITIVE_SUBPATH_RE = /(?:^|[\s"'=:(;,])(?:~|\$HOME|\$\{HOME\}|\/Users\/[^/\s"'`]+|\/home\/[^/\s"'`]+)[\\/](?:\.config[\\/]gcloud|\.gemini[\\/]antigravity|Library[\\/]Keychains)(?:$|[\s"'`/:;)])/i
const BOT_COMMAND_SENSITIVE_SYS_RE = /(?:^|[\s"'=:(;,])(?:\/etc\/(?:shadow|gshadow|sudoers(?:\.d)?|ssl\/private|anywhereai)|\/var\/lib\/(?:anywhereai\/data|anywhereai-chief)|\/proc\/(?:\d+|self|thread-self)\/(?:environ|mem|maps|pagemap|fd|root))(?:$|[\s"'`/:;)])/i

function normPathKey(p: string): string {
  const n = normalize(p).replace(/[\\/]+$/, '') || sep
  return CASE_INSENSITIVE_FS ? n.toLowerCase() : n
}

function pathWithin(candidate: string, root: string): boolean {
  if (!candidate || !root) return false
  const c = normPathKey(candidate)
  const r = normPathKey(root)
  if (c === r) return true
  const prefix = r.endsWith(sep) ? r : r + sep
  return c.startsWith(prefix)
}

function canonicalizeBotPath(absPath: string): string {
  const resolved = resolve(absPath)
  let cur = resolved
  const tail: string[] = []
  for (;;) {
    try {
      const real = realpathSync(cur)
      return tail.length === 0 ? real : resolve(real, ...tail.reverse())
    } catch {
      const parent = dirname(cur)
      if (parent === cur) return resolved
      const seg = cur.slice(parent.length).replace(/^[\\/]+/, '')
      if (seg) tail.push(seg)
      cur = parent
    }
  }
}

function expandPathVariants(paths: Iterable<string>): string[] {
  const out = new Set<string>()
  for (const p of paths) {
    if (!p || !p.trim()) continue
    const abs = resolve(p.trim())
    out.add(abs)
    try { out.add(canonicalizeBotPath(abs)) } catch { /* ignore */ }
  }
  return [...out]
}

export interface BotSensitivePathCheckOptions {
  readonly cwd?: string | undefined
  readonly hostHomeDir?: string | undefined
  readonly vaultRoot?: string | undefined
  /** This Bot's own isolated workspace directory (exempted from ancestor `/var/lib/anywhereai-chief` / `~/.anywhereai` blocks unless escaped via symlink/`..`). */
  readonly botWorkspaceDir?: string | undefined
  /** Additional strictly-scoped non-credential runtime dirs owned by this Bot (e.g. Antigravity's own `aa-bot-<id>/{mcp,brain}`, never covering `antigravity-oauth-token`). */
  readonly botExtraAllowedDirs?: readonly string[] | undefined
}

/**
 * Derive this Bot's own safe non-credential runtime subdirectories (Antigravity `mcp/` schemas and `brain/` spilled tool outputs).
 * Intentionally excludes the parent `aa-bot-<id>/` root so sibling `antigravity-oauth-token` stays strictly blocked.
 */
export function resolveBotSafeRuntimeDirs(
  rt?: Pick<ResolvedBotRuntime, 'acpAppDataDir' | 'acpSafeDataDirs' | 'isolatedEnv' | 'homeDir' | 'hostHomeDir'> | null,
): string[] {
  if (!rt) return []
  if (Array.isArray(rt.acpSafeDataDirs) && rt.acpSafeDataDirs.length > 0) {
    return [...rt.acpSafeDataDirs]
  }
  const appDir = rt.acpAppDataDir?.trim()
  if (!appDir) return []
  const baseHome = rt.isolatedEnv?.['HOME']?.trim() || rt.hostHomeDir?.trim() || rt.homeDir?.trim()
  if (!baseHome) return []
  const root = join(baseHome, '.gemini', appDir)
  return [join(root, 'mcp'), join(root, 'brain')]
}

export interface BotSensitivePathResult {
  readonly ok: boolean
  readonly reason?: string | undefined
}

/**
 * Inspect whether `rawPath` resolves to a sensitive host credential, personal agent config,
 * shell startup rc file, system secret path, or sealed Vault path.
 * Resolves symlinks (via deepest existing ancestor) and expands `~/` / `$HOME/` against host home.
 */
export function checkBotSensitiveHostPath(
  rawPath: string,
  opts: BotSensitivePathCheckOptions = {},
): BotSensitivePathResult {
  const trimmed = rawPath.trim()
  if (!trimmed || trimmed.includes('\0') || /[\r\n]/.test(trimmed)) {
    return { ok: false, reason: 'invalid path syntax' }
  }
  const hostHome = opts.hostHomeDir?.trim() || homedir()
  const baseCwd = opts.cwd?.trim() || process.cwd()

  // Expand `~/` or `$HOME/` against BOTH hostHome and process homedir to prevent sandbox HOME bypasses.
  const expandedTargets: string[] = []
  const tildeMatch = /^~(?:[\\/](.*))?$/.exec(trimmed)
  const envHomeMatch = /^\$(?:HOME|\{HOME\})(?:[\\/](.*))?$/.exec(trimmed)
  if (tildeMatch || envHomeMatch) {
    const rest = (tildeMatch?.[1] ?? envHomeMatch?.[1] ?? '').trim()
    for (const h of new Set([hostHome, homedir()].filter(Boolean))) {
      expandedTargets.push(rest ? join(h, rest) : h)
    }
  } else if (isAbsolute(trimmed)) {
    expandedTargets.push(trimmed)
  } else {
    expandedTargets.push(resolve(baseCwd, trimmed))
  }

  const candidates = new Set<string>()
  for (const target of expandedTargets) {
    const lexical = normalize(resolve(target))
    candidates.add(lexical)
    try { candidates.add(canonicalizeBotPath(lexical)) } catch { /* ignore */ }
  }

  // 1. /proc process secret paths
  for (const c of candidates) {
    if (BOT_PROC_SECRET_RE.test(c.replace(/\\/g, '/'))) {
      return { ok: false, reason: `blocked sensitive system path "${trimmed}"` }
    }
  }

  // Exempt paths whose lexical AND symlink-canonical targets all remain strictly inside THIS Bot's own
  // isolated workspace or safe non-credential runtime subdirs (e.g. `/var/lib/anywhereai-chief/node/bot-executors/<bot>/<engine>/workspace`
  // or `/var/lib/anywhereai-chief/home/.gemini/aa-bot-<id>/{mcp,brain}` on Linux servers).
  // Sibling credential files (such as `aa-bot-<id>/antigravity-oauth-token`), symlink escapes, or `..` traversals
  // out of these roots produce a candidate outside `safeBotRoots`, so they are NOT exempted and remain strictly blocked below.
  const rawSafeDirs = [
    ...(opts.botWorkspaceDir?.trim() ? [opts.botWorkspaceDir] : []),
    ...(opts.botExtraAllowedDirs ?? []),
  ]
  const safeBotRoots = rawSafeDirs.length > 0 ? expandPathVariants(rawSafeDirs) : []
  const withinBotOwnSafeDir =
    safeBotRoots.length > 0
    && candidates.size > 0
    && [...candidates].every((c) => safeBotRoots.some((wr) => pathWithin(c, wr)))

  if (!withinBotOwnSafeDir) {
    // 2. Host system secret paths
    const sysDenied = expandPathVariants(BOT_SENSITIVE_SYSTEM_PATHS)
    for (const c of candidates) {
      for (const root of sysDenied) {
        if (pathWithin(c, root)) {
          return { ok: false, reason: `blocked sensitive system path "${trimmed}"` }
        }
      }
    }

    // 3. Host home credential dirs, personal agent config dirs, and shell rc files
    const homeRoots = expandPathVariants([hostHome, homedir()])
    for (const h of homeRoots) {
      for (const rel of BOT_SENSITIVE_HOME_REL_PATHS) {
        const deniedRoot = join(h, rel)
        for (const c of candidates) {
          if (pathWithin(c, deniedRoot)) {
            return { ok: false, reason: `blocked sensitive host path "${rel}"` }
          }
        }
      }
    }
  }

  // 4. Optional Vault sealed/ and .anywhereai-* internal state guard
  if (opts.vaultRoot && opts.vaultRoot.trim()) {
    const vaultRoots = expandPathVariants([opts.vaultRoot])
    for (const c of candidates) {
      for (const vr of vaultRoots) {
        if (!pathWithin(c, vr)) continue
        const rel = relative(normPathKey(vr), normPathKey(c))
        if (!rel) continue
        const parts = rel.split(/[\\/]+/).filter(Boolean)
        if (parts[0]?.toLowerCase() === 'sealed') {
          return { ok: false, reason: 'blocked sealed Vault path' }
        }
        if (parts.some((seg) => seg.startsWith('.anywhereai-'))) {
          return { ok: false, reason: 'blocked internal Vault state file' }
        }
      }
    }
  }

  return { ok: true }
}

const BOT_FILE_PATH_KEYS = [
  'path', 'file_path', 'filePath', 'target_file', 'targetFile', 'filename', 'file',
  'TargetFile', 'Path', 'AbsolutePath', 'absolute_path', 'dir', 'directory', 'root',
  'cwd', 'Cwd', 'searchPath', 'search_path', 'SearchPath', 'SearchDirectory',
  'grantRoot', 'destination', 'dest', 'source', 'src', 'from', 'to',
] as const

const BOT_COMMAND_KEYS = ['command', 'CommandLine', 'commandLine', 'cmd', 'script'] as const

function extractApplyPatchFilePaths(patchText: string): string[] {
  const out: string[] = []
  const re = /^\*\*\*\s+(?:Add|Update|Delete)\s+File:\s*(.+)$|^\*\*\*\s+Move to:\s*(.+)$/gm
  let m: RegExpExecArray | null
  while ((m = re.exec(patchText)) !== null) {
    const p = (m[1] ?? m[2] ?? '').trim()
    if (p) out.push(p)
  }
  return out
}

/** Extract inspectable file paths and shell commands from a native tool input payload. */
export function extractBotToolInspectableInputs(
  toolName: string,
  rawInput?: unknown,
): { paths: string[]; commands: string[] } {
  const paths: string[] = []
  const commands: string[] = []
  const addPath = (v: unknown): void => {
    if (typeof v === 'string' && v.trim() !== '') paths.push(v.trim())
  }
  const addCmd = (v: unknown): void => {
    if (typeof v === 'string' && v.trim() !== '') {
      commands.push(v.trim())
    } else if (Array.isArray(v)) {
      const joined = v.filter((x): x is string => typeof x === 'string' && x.trim() !== '').join(' ').trim()
      if (joined) commands.push(joined)
    }
  }

  if (typeof rawInput === 'string') {
    const trimmed = rawInput.trim()
    if (trimmed.startsWith('{')) {
      const parsed = parseAcpToolInputObject(trimmed)
      if (parsed) return extractBotToolInspectableInputs(toolName, parsed)
    }
    if (toolName.toLowerCase().includes('patch')) {
      paths.push(...extractApplyPatchFilePaths(trimmed))
    }
    return { paths: [...new Set(paths)], commands }
  }

  const obj = parseAcpToolInputObject(rawInput)
  if (!obj) return { paths, commands }

  for (const key of BOT_FILE_PATH_KEYS) {
    addPath(obj[key])
  }
  for (const key of BOT_COMMAND_KEYS) {
    addCmd(obj[key])
  }
  if (typeof obj['pattern'] === 'string') {
    const pat = obj['pattern'].trim()
    if (pat.startsWith('/') || pat.startsWith('~/') || pat.startsWith('~\\')) {
      const prefix = pat.split(/[*?[\]{}]/)[0]?.replace(/[\\/]+$/, '')
      if (prefix) paths.push(prefix)
    }
  }
  if (typeof obj['patch'] === 'string') {
    paths.push(...extractApplyPatchFilePaths(obj['patch']))
  }
  if (typeof obj['input'] === 'string' && toolName.toLowerCase().includes('patch')) {
    paths.push(...extractApplyPatchFilePaths(obj['input']))
  }
  if (Array.isArray(obj['paths'])) {
    for (const item of obj['paths']) addPath(item)
  }
  if (Array.isArray(obj['files'])) {
    for (const item of obj['files']) {
      if (typeof item === 'string') addPath(item)
      else if (item && typeof item === 'object') {
        for (const k of BOT_FILE_PATH_KEYS) addPath((item as Record<string, unknown>)[k])
      }
    }
  }
  if (Array.isArray(obj['edits'])) {
    for (const e of obj['edits']) {
      if (e && typeof e === 'object') {
        for (const k of BOT_FILE_PATH_KEYS) addPath((e as Record<string, unknown>)[k])
      }
    }
  }
  // Codex `item/fileChange/requestApproval` carries `changes: Record<filePath, ...>` or array of change entries
  const changes = obj['changes']
  if (Array.isArray(changes)) {
    for (const c of changes) {
      if (typeof c === 'string') addPath(c)
      else if (c && typeof c === 'object') {
        for (const k of BOT_FILE_PATH_KEYS) addPath((c as Record<string, unknown>)[k])
      }
    }
  } else if (changes && typeof changes === 'object') {
    for (const k of Object.keys(changes as Record<string, unknown>)) addPath(k)
  }
  // Codex `item/permissions/requestApproval` carries `permissions.fileSystem.{read,write}`
  const perms = obj['permissions']
  if (perms && typeof perms === 'object' && !Array.isArray(perms)) {
    const fsPerms = (perms as Record<string, unknown>)['fileSystem']
    if (fsPerms && typeof fsPerms === 'object' && !Array.isArray(fsPerms)) {
      const fObj = fsPerms as Record<string, unknown>
      for (const listKey of ['read', 'write']) {
        if (Array.isArray(fObj[listKey])) {
          for (const item of fObj[listKey] as unknown[]) addPath(item)
        }
      }
    }
  }

  return { paths: [...new Set(paths)], commands: [...new Set(commands)] }
}

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function maskSafeBotWorkspaceRefs(commandText: string, botWorkspaceDir?: string, botExtraAllowedDirs?: readonly string[]): string {
  const rawDirs = [
    ...(botWorkspaceDir?.trim() ? [botWorkspaceDir] : []),
    ...(botExtraAllowedDirs ?? []),
  ]
  if (rawDirs.length === 0) return commandText
  const roots = expandPathVariants(rawDirs).sort((a, b) => b.length - a.length)
  let out = commandText
  for (const root of roots) {
    const cleanRoot = root.replace(/[\\/]+$/, '')
    if (!cleanRoot) continue
    const re = new RegExp(`${escapeRegExp(cleanRoot)}(?:[\\\\/][^\\s"'\`;|&<>]*)?`, CASE_INSENSITIVE_FS ? 'gi' : 'g')
    out = out.replace(re, (match) => (/(?:^|[\\/])\.\.(?:$|[\\/])/.test(match) ? match : '__AA_BOT_WS__'))
  }
  return out
}

/** Inspect a shell command string for direct references to sensitive host credential/config/system paths. */
export function checkBotCommandSensitivePaths(
  commandText: string,
  opts: BotSensitivePathCheckOptions = {},
): BotSensitivePathResult {
  const clean = commandText.trim()
  if (!clean) return { ok: true }
  // Tokenize simple path-like arguments (including quoted paths) first and verify each via `checkBotSensitiveHostPath`
  // (catches `..` traversals and symlink escapes even when rooted inside `botWorkspaceDir`).
  const tokens = clean.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) ?? []
  for (const rawTok of tokens) {
    const tok = rawTok.replace(/^["']|["']$/g, '').replace(/^[A-Za-z_][A-Za-z0-9_]*=/, '')
    if (!tok) continue
    if (
      tok.startsWith('/')
      || tok.startsWith('~/')
      || tok.startsWith('~\\')
      || tok === '~'
      || tok.startsWith('$HOME/')
      || tok.startsWith('${HOME}/')
    ) {
      const chk = checkBotSensitiveHostPath(tok, opts)
      if (!chk.ok) return chk
    }
  }
  const regexSubject = maskSafeBotWorkspaceRefs(clean, opts.botWorkspaceDir, opts.botExtraAllowedDirs)
  if (
    BOT_COMMAND_SENSITIVE_HOME_RE.test(regexSubject)
    || BOT_COMMAND_SENSITIVE_SUBPATH_RE.test(regexSubject)
    || BOT_COMMAND_SENSITIVE_SYS_RE.test(regexSubject)
  ) {
    return { ok: false, reason: 'command references a sensitive host credential, config, or system path' }
  }
  return { ok: true }
}

export interface BotToolPolicyOptions extends BotSensitivePathCheckOptions {
  readonly allowedMcpServerNames: readonly string[]
  readonly botHomeDir?: string | undefined
  readonly botKind?: BotKind | undefined
  readonly engine?: 'claude' | 'codex' | 'antigravity' | undefined
  readonly permissionMode?: 'read' | 'write' | 'full' | undefined
  /** Exact engine-native permission mode id (e.g. Antigravity 'turbo'/'auto'/'accept-edits'/'default'/'plan', Claude 'bypassPermissions'/'acceptEdits'/'default'/'plan', Codex 'danger-full-access'/'workspace-write'/'read-only'). */
  readonly permissionModeId?: string | undefined
  /** Behavioral stance (`delegate_only` restricts stewards from directly doing research, code reading, code edits, or shell execution). */
  readonly executionStance?: BotExecutionStance | undefined
  readonly acpToolKind?: string | undefined
}

export type BotToolPermissionAction = 'allow' | 'ask' | 'deny'

export interface BotToolPermissionDecision {
  readonly allowed: boolean
  readonly action: BotToolPermissionAction
  readonly category: 'authorized_mcp' | 'unauthorized_mcp' | 'native_tool' | 'sensitive_path_blocked' | 'permission_mode_blocked' | 'steward_delegation_required'
  readonly reason?: string | undefined
}

const BOT_READ_ONLY_NATIVE_TOOLS = new Set([
  'read',
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'glob',
  'grep',
  'grep_search',
  'find_by_name',
  'list_dir',
  'ls',
  'websearch',
  'webfetch',
  'search_web',
  'web_search',
  'read_url_content',
  'fetch',
  'todoread',
  'todo_read',
  'toolsearch',
  'taskget',
  'tasklist',
  'taskoutput',
  'command_status',
  'list_resources',
  'read_resource',
  'listmcpresourcestool',
  'readmcpresourcetool',
])

const BOT_FILE_WRITE_NATIVE_TOOLS = new Set([
  'write',
  'edit',
  'multiedit',
  'notebookedit',
  'write_file',
  'write_to_file',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'apply_patch',
])

function isBotPathWithinWorkspace(rawPath: string, opts: BotSensitivePathCheckOptions): boolean {
  const trimmed = rawPath.trim()
  if (!trimmed || trimmed.includes('\0') || /[\r\n]/.test(trimmed)) return false
  const allowedRoots = expandPathVariants(
    [opts.cwd, opts.botWorkspaceDir].filter((v): v is string => typeof v === 'string' && v.trim() !== ''),
  )
  if (allowedRoots.length === 0) return false
  const baseCwd = opts.cwd?.trim() || opts.botWorkspaceDir?.trim() || process.cwd()
  const hostHome = opts.hostHomeDir?.trim() || homedir()
  const targets: string[] = []
  const tildeMatch = /^~(?:[\\/](.*))?$/.exec(trimmed)
  const envHomeMatch = /^\$(?:HOME|\{HOME\})(?:[\\/](.*))?$/.exec(trimmed)
  if (tildeMatch || envHomeMatch) {
    const rest = (tildeMatch?.[1] ?? envHomeMatch?.[1] ?? '').trim()
    targets.push(rest ? join(hostHome, rest) : hostHome)
  } else if (isAbsolute(trimmed)) {
    targets.push(trimmed)
  } else {
    targets.push(resolve(baseCwd, trimmed))
  }
  for (const t of targets) {
    const lexical = normalize(resolve(t))
    let canonical = lexical
    try { canonical = canonicalizeBotPath(lexical) } catch { /* ignore */ }
    if (!allowedRoots.some((r) => pathWithin(lexical, r)) || !allowedRoots.some((r) => pathWithin(canonical, r))) {
      return false
    }
  }
  return true
}

function isMcpPrefixedOrDispatcherTool(toolName: string): boolean {
  const clean = toolName.trim()
  if (!clean) return false
  if (clean.startsWith('mcp__') || clean.startsWith('mcp_')) return true
  if (ACP_LAZY_MCP_CALL_TOOLS.has(clean) || ACP_LAZY_MCP_RESOURCE_TOOLS.has(clean)) return true
  const lower = clean.toLowerCase()
  return lower === 'listmcpresourcestool' || lower === 'readmcpresourcetool' || lower === 'list_mcp_resources' || lower === 'read_mcp_resource'
}

/** Filter a runtime-reported tool list down to unique non-MCP native executor tool names. */
export function extractNonMcpNativeTools(tools: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of tools) {
    if (typeof raw !== 'string') continue
    const clean = raw.trim()
    if (!clean || isMcpPrefixedOrDispatcherTool(clean) || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
    if (out.length >= 256) break
  }
  return out
}

/**
 * Unified Bot executor tool authorization policy (native-tool-first + real security isolation):
 * 1. Strict MCP allowlist: MCP tool calls (`mcp__*`, `mcp_*`, lazy `call_mcp_tool`/`list_resources`/`read_resource`)
 *    are permitted ONLY for `anywhere`, `anywhere-memory`, and this Bot's explicitly bound external MCP servers.
 *    Unapproved personal/plugin MCP servers are ALWAYS denied.
 * 2. Native executor tools (`Read`, `Write`, `Edit`, `Bash`, `WebSearch`, `WebFetch`, `read_file`, `write_file`,
 *    `edit_file`, `run_command`, `search_web`, `schedule`, browser tools, etc.) are ALLOWED on non-sensitive paths,
 *    while sensitive host credential/config/rc/system paths (`.ssh`, `.aws`, `.gnupg`, `.anywhereai`, `.claude`,
 *    `.codex`, shell rc files, `/etc/shadow`, etc.) remain strictly blocked wherever inspectable.
 */
export function evaluateBotToolPermission(
  toolName: string,
  rawInput: unknown,
  opts: BotToolPolicyOptions,
): BotToolPermissionDecision {
  const clean = toolName.trim()
  if (!clean) {
    return { allowed: false, action: 'deny', category: 'unauthorized_mcp', reason: 'empty tool name' }
  }

  // 1. Strict MCP server allowlist
  if (isMcpPrefixedOrDispatcherTool(clean)) {
    const allowedMcp = isAllowedAcpBotMcpTool(clean, opts.allowedMcpServerNames, rawInput)
    if (allowedMcp) {
      return { allowed: true, action: 'allow', category: 'authorized_mcp' }
    }
    return {
      allowed: false,
      action: 'deny',
      category: 'unauthorized_mcp',
      reason: `Bot sandbox blocked unauthorized MCP tool "${clean}". Only authorized servers (${opts.allowedMcpServerNames.join(', ')}) are permitted.`,
    }
  }

  // 2. Native executor tool: block sensitive host paths/commands in ALL permission modes.
  const { paths, commands } = extractBotToolInspectableInputs(clean, rawInput)
  for (const p of paths) {
    const res = checkBotSensitiveHostPath(p, opts)
    if (!res.ok) {
      return {
        allowed: false,
        action: 'deny',
        category: 'sensitive_path_blocked',
        reason: `Bot security boundary blocked native tool "${clean}": ${res.reason ?? 'sensitive host path'}.`,
      }
    }
  }
  for (const cmd of commands) {
    const res = checkBotCommandSensitivePaths(cmd, opts)
    if (!res.ok) {
      return {
        allowed: false,
        action: 'deny',
        category: 'sensitive_path_blocked',
        reason: `Bot security boundary blocked native command "${clean}": ${res.reason ?? 'sensitive host path'}.`,
      }
    }
  }

  // 2b. Headless background worker bots (`monitor` / `reporter`):
  //     Strictly operate through `anywhere` & `anywhere-memory` MCP (already allowed in step 1 above).
  //     Never prompt a human (`action: 'ask'` would deadlock a headless worker), never run shell commands,
  //     never read arbitrary host files outside the isolated bot sandbox, and never write local files instead of Vault MCP.
  if (opts.botKind === 'monitor' || opts.botKind === 'reporter') {
    const lowerWorkerTool = clean.toLowerCase()
    const isInteractiveAsk = lowerWorkerTool === 'askuserquestion' || lowerWorkerTool === 'ask_question'
    const isReadOnlyTool =
      BOT_READ_ONLY_NATIVE_TOOLS.has(lowerWorkerTool)
      || opts.acpToolKind === 'read'
      || opts.acpToolKind === 'search'
      || opts.acpToolKind === 'think'
    if (
      !isInteractiveAsk
      && commands.length === 0
      && isReadOnlyTool
      && (paths.length === 0 || paths.every((p) => isBotPathWithinWorkspace(p, opts)))
    ) {
      return { allowed: true, action: 'allow', category: 'native_tool' }
    }
    return {
      allowed: false,
      action: 'deny',
      category: 'permission_mode_blocked',
      reason: `Headless ${opts.botKind} worker blocked native tool "${clean}". Use anywhere / anywhere-memory MCP tools (doc_list, doc_read${opts.botKind === 'reporter' ? ', doc_write, report_deliver' : ', candidate_write, window_skip'}) instead.`,
    }
  }

  // 2c. Pure-orchestrator stewards (`delegate_only`, default for Chief & Project Bots):
  //     Authorized MCP tools (`anywhere`, `anywhere-memory`, bound `ext_*`) already passed step 1.
  //     Block native repo code reading, web search/fetch, edits, shell commands, and native subagent spawning
  //     so stewards strictly delegate concrete work to execution sessions instead of doing it themselves.
  if (opts.executionStance === 'delegate_only') {
    const lowerStewardTool = clean.toLowerCase()
    const isStewardMetaTool =
      lowerStewardTool === 'askuserquestion'
      || lowerStewardTool === 'ask_question'
      || lowerStewardTool === 'ask_user'
      || lowerStewardTool === 'read_own_chat'
      || lowerStewardTool === 'update_steps'
    if (isStewardMetaTool) {
      return { allowed: true, action: 'allow', category: 'native_tool' }
    }
    const isLocalFileRead =
      (lowerStewardTool === 'read'
        || lowerStewardTool === 'read_file'
        || lowerStewardTool === 'view_file'
        || lowerStewardTool === 'list_dir'
        || lowerStewardTool === 'ls')
      && commands.length === 0
      && paths.length > 0
      && Boolean(opts.botWorkspaceDir)
      && paths.every((p) => isBotPathWithinWorkspace(p, { hostHomeDir: opts.hostHomeDir, cwd: opts.botWorkspaceDir, botWorkspaceDir: opts.botWorkspaceDir }))
    if (isLocalFileRead) {
      return { allowed: true, action: 'allow', category: 'native_tool' }
    }
    const dispatchHint = opts.botKind === 'chief' ? 'project_dispatch / agent_send' : 'agent_send'
    return {
      allowed: false,
      action: 'deny',
      category: 'steward_delegation_required',
      reason: `管家边界拦截（delegate_only）：禁止直接使用执行器原生工具 "${clean}" 自行读码、调研、改码、跑命令或启动原生子代理。请先调 anywhere MCP 的 session_list(query=..., include_archived=true) 检索历史会话并优先续话，再通过 ${dispatchHint} 派发给对应执行会话（读写记忆与文档请调用 anywhere-memory MCP）。`,
    }
  }

  // 3. Configured Bot permission mode: honor exact engine-native modeId first, then coarse tier ('full' default | 'write' | 'read').
  const modeId = opts.permissionModeId?.trim() || undefined
  const mode = opts.permissionMode ?? 'full'
  const isFullNative = modeId === 'turbo'
    || modeId === 'bypassPermissions'
    || modeId === 'bypass'
    || modeId === 'danger-full-access'
    || modeId === 'yolo'
    || modeId === 'fullAccess'
    || modeId === 'full_access'
    || modeId === 'auto-high'
    || modeId === 'session'
    || (!modeId && mode === 'full')
  if (isFullNative) {
    return { allowed: true, action: 'allow', category: 'native_tool' }
  }

  const lower = clean.toLowerCase()
  const isReadOnly =
    BOT_READ_ONLY_NATIVE_TOOLS.has(lower)
    || opts.acpToolKind === 'read'
    || opts.acpToolKind === 'search'
    || opts.acpToolKind === 'think'
  if (isReadOnly) {
    return { allowed: true, action: 'allow', category: 'native_tool' }
  }

  const isReadOnlyMode = modeId === 'read-only'
    || modeId === 'readonly'
    || modeId === 'plan'
    || modeId === 'ask'
    || (!modeId && mode === 'read')
  if (isReadOnlyMode) {
    return {
      allowed: false,
      action: 'deny',
      category: 'permission_mode_blocked',
      reason: `Bot is in read-only permission mode${modeId ? ` (${modeId})` : ''}; mutating or shell tool "${clean}" is blocked.`,
    }
  }

  // Interactive ask-before-everything native modes ('default' / 'normal' / 'approve'): ask user for edits AND commands.
  if (modeId === 'default' || modeId === 'normal' || modeId === 'approve') {
    return {
      allowed: false,
      action: 'ask',
      category: 'native_tool',
      reason: `Bot native mode "${modeId}" requires user approval before executing "${clean}".`,
    }
  }

  // Antigravity/ACP native 'auto' / 'smart' modes: the wire engine already handles edits & safe commands natively
  // and only escalates irreversible/risky actions via session/request_permission — preserve that native prompt!
  if (
    opts.engine === 'antigravity'
    && (modeId === 'auto' || modeId === 'smart' || modeId === 'smart_approve' || modeId === 'auto-medium')
  ) {
    return {
      allowed: false,
      action: 'ask',
      category: 'native_tool',
      reason: `Antigravity native "${modeId}" mode requested user approval for "${clean}".`,
    }
  }

  // Edit-auto / workspace-write / Claude auto|dontAsk: auto-approve pure file writes strictly inside workspace/cwd;
  // shell commands or out-of-workspace writes either deny ('dontAsk') or prompt ('acceptEdits' / 'accept-edits' / 'workspace-write').
  const isFileWrite = BOT_FILE_WRITE_NATIVE_TOOLS.has(lower) || opts.acpToolKind === 'edit'
  if (isFileWrite && commands.length === 0 && paths.length > 0 && paths.every((p) => isBotPathWithinWorkspace(p, opts))) {
    return { allowed: true, action: 'allow', category: 'native_tool' }
  }
  if (modeId === 'dontAsk') {
    return {
      allowed: false,
      action: 'deny',
      category: 'permission_mode_blocked',
      reason: `Bot is in Claude "dontAsk" mode; unapproved tool "${clean}" is denied without prompting.`,
    }
  }
  return {
    allowed: false,
    action: 'ask',
    category: 'native_tool',
    reason: `Tool "${clean}" exceeds workspace-write mode and requires user approval.`,
  }
}

export interface LiveMcpProbeResult {
  readonly ok: boolean
  readonly tools: readonly string[]
  readonly status?: number | undefined
  readonly error?: string | undefined
}

export const DEFAULT_LIVE_MCP_PROBE_TIMEOUT_MS = 10_000
export const DEFAULT_LIVE_MCP_PROBE_RETRIES = 1
export const DEFAULT_LIVE_MCP_PROBE_RETRY_DELAY_MS = 300

const RETRYABLE_MCP_PROBE_STATUSES = new Set([408, 429, 500, 502, 503, 504])

/**
 * Lightweight stateless MCP `tools/list` probe using THIS Bot's isolated bearer token.
 * Catches mid-session token revocation, endpoint downtime, or tool-surface drops even when
 * a long-lived CLI child process still holds stale cached startup metadata.
 * Retries transient transport/timeout/5xx blips once without retrying deterministic 4xx auth rejections.
 */
export async function probeLiveMcpServerTools(
  url: string,
  botToken: string,
  opts: {
    timeoutMs?: number | undefined
    retries?: number | undefined
    retryDelayMs?: number | undefined
    fetchImpl?: typeof fetch | undefined
  } = {},
): Promise<LiveMcpProbeResult> {
  const fetchFn = opts.fetchImpl ?? fetch
  const timeoutMs = opts.timeoutMs ?? DEFAULT_LIVE_MCP_PROBE_TIMEOUT_MS
  const maxRetries = Math.max(0, Math.floor(opts.retries ?? DEFAULT_LIVE_MCP_PROBE_RETRIES))
  const retryDelayMs = Math.max(0, Math.floor(opts.retryDelayMs ?? DEFAULT_LIVE_MCP_PROBE_RETRY_DELAY_MS))

  let lastResult: LiveMcpProbeResult = { ok: false, tools: [], error: 'unreachable' }
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (attempt > 0 && retryDelayMs > 0) {
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, retryDelayMs * attempt)
        t.unref?.()
      })
    }
    try {
      const res = await fetchFn(url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${botToken}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
        signal: AbortSignal.timeout(timeoutMs),
      })
      if (!res.ok) {
        const text = await res.text().catch(() => '')
        let detail = `HTTP ${res.status}`
        try {
          const parsed = JSON.parse(text) as { error?: { code?: string; message?: string }; code?: string; message?: string }
          const code = parsed.error?.code ?? parsed.code
          const msg = parsed.error?.message ?? parsed.message
          if (code || msg) detail = `HTTP ${res.status} ${code ?? ''}${msg ? `: ${msg}` : ''}`.trim()
        } catch {
          if (text.trim()) detail = `HTTP ${res.status}: ${text.trim().slice(0, 160)}`
        }
        lastResult = { ok: false, tools: [], status: res.status, error: detail }
        if (attempt < maxRetries && RETRYABLE_MCP_PROBE_STATUSES.has(res.status)) continue
        return lastResult
      }
      const body = (await res.json()) as {
        result?: { tools?: Array<{ name?: unknown }> }
        error?: { code?: number; message?: string }
      }
      if (body?.error) {
        return {
          ok: false,
          tools: [],
          status: res.status,
          error: `MCP error ${body.error.code ?? ''}: ${body.error.message ?? 'unknown'}`.trim(),
        }
      }
      const rawTools = Array.isArray(body?.result?.tools) ? body.result.tools : []
      const tools = rawTools
        .map((t) => (typeof t?.name === 'string' ? t.name : ''))
        .filter((n) => n.length > 0)
      return { ok: true, tools, status: res.status }
    } catch (err) {
      lastResult = {
        ok: false,
        tools: [],
        error: err instanceof Error ? err.message : String(err),
      }
      if (attempt < maxRetries) continue
      return lastResult
    }
  }
  return lastResult
}

/**
 * Resolve the effective working directory for an isolated Bot executor session:
 * - Honors an explicit non-sensitive existing directory (e.g. a Project Bot's bound project `rootPath`)
 *   so native tools can read/write/run directly in the project directory without being jailed in an empty folder.
 * - Falls back cleanly to `botRuntime.workingDir` or `botRuntime.workspaceDir` when no valid directory is provided.
 */
export function resolveBotWorkingDir(
  botRuntime: Pick<ResolvedBotRuntime, 'workspaceDir' | 'workingDir' | 'hostHomeDir' | 'executionStance'>,
  requestedCwd?: string | null | undefined,
): string {
  // Pure-orchestrator stewards (`delegate_only`) and headless MCP workers MUST stay anchored in their
  // isolated workspace directory (containing materialized AGENTS.md/CLAUDE.md), never directly inside a
  // business code repository where coding agents reflexively scan/edit files instead of dispatching.
  if (
    botRuntime.executionStance === 'delegate_only'
    || botRuntime.executionStance === 'readonly_mcp'
    || botRuntime.executionStance === 'vault_mcp_only'
  ) {
    return botRuntime.workspaceDir
  }
  const candidates = [requestedCwd, botRuntime.workingDir]
  for (const raw of candidates) {
    const clean = typeof raw === 'string' ? raw.trim() : ''
    if (!clean) continue
    try {
      if (!statSync(clean).isDirectory()) continue
    } catch {
      continue
    }
    if (!checkBotSensitiveHostPath(clean, { hostHomeDir: botRuntime.hostHomeDir, botWorkspaceDir: botRuntime.workspaceDir }).ok) continue
    return clean
  }
  return botRuntime.workspaceDir
}

const CLAUDE_HOST_SETTINGS_AUTH_ENV_KEYS = [
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL_NAME',
  'ANTHROPIC_DEFAULT_SONNET_MODEL_NAME',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME',
  'ANTHROPIC_CUSTOM_MODEL_OPTION',
  'ANTHROPIC_CUSTOM_MODEL_OPTION_NAME',
  'ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
] as const

/**
 * Extract ONLY provider-auth & gateway-routing env keys from a host's `~/.claude/settings.json` `env` block
 * (never hooks, plugins, CLAUDE.md, permissions, or personal MCP servers). Used as a fallback when Claude Code
 * on this host authenticates via a gateway/custom provider configured in `settings.json` rather than `.credentials.json`
 * or macOS Keychain, because isolated Bot mode passes `--setting-sources ""`.
 */
function extractClaudeHostSettingsAuthEnv(hostHome: string): Record<string, string> | undefined {
  const settingsPath = join(hostHome, '.claude', 'settings.json')
  if (!existsSync(settingsPath)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(settingsPath, 'utf8')) as { env?: unknown }
    if (!parsed || typeof parsed !== 'object' || !parsed.env || typeof parsed.env !== 'object' || Array.isArray(parsed.env)) {
      return undefined
    }
    const rawEnv = parsed.env as Record<string, unknown>
    const hasAuthCred = (
      (typeof rawEnv['ANTHROPIC_AUTH_TOKEN'] === 'string' && rawEnv['ANTHROPIC_AUTH_TOKEN'].trim().length > 0)
      || (typeof rawEnv['ANTHROPIC_API_KEY'] === 'string' && rawEnv['ANTHROPIC_API_KEY'].trim().length > 0)
    )
    if (!hasAuthCred) return undefined
    const out: Record<string, string> = {}
    for (const key of CLAUDE_HOST_SETTINGS_AUTH_ENV_KEYS) {
      const val = rawEnv[key]
      if (typeof val === 'string' && val.trim().length > 0 && !val.includes('\0')) {
        out[key] = val
      }
    }
    return Object.keys(out).length > 0 ? out : undefined
  } catch {
    return undefined
  }
}

/**
 * On headless Linux servers (no D-Bus / OS keychain), Antigravity (`agy acp --app-data-dir <dir>`) stores
 * and reads its OAuth token file strictly inside `<HOME>/.gemini/<appDataDir>/antigravity-oauth-token`.
 * Stage ONLY `antigravity-oauth-token` (never personal settings, rules, skills, conversations, or MCPs)
 * into `<hostHome>/.gemini/<acpAppDataDir>/antigravity-oauth-token` when a host file token exists.
 */
function stageAntigravityHostOAuthToken(hostHome: string, acpAppDataDir: string): boolean {
  const sources = [
    join(hostHome, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'),
    join(hostHome, '.gemini', 'antigravity', 'antigravity-oauth-token'),
  ]
  let srcPath: string | undefined
  let srcStat: ReturnType<typeof statSync> | undefined
  for (const cand of sources) {
    try {
      if (!existsSync(cand)) continue
      const st = statSync(cand)
      if (st.isFile() && st.size > 2) {
        srcPath = cand
        srcStat = st
        break
      }
    } catch { /* ignore */ }
  }
  if (!srcPath || !srcStat) return false

  try {
    const targetDir = join(hostHome, '.gemini', acpAppDataDir)
    const targetPath = join(targetDir, 'antigravity-oauth-token')
    mkdirSync(targetDir, { recursive: true, mode: 0o700 })
    let shouldCopy = true
    if (existsSync(targetPath)) {
      try {
        const dstStat = statSync(targetPath)
        // Keep an existing non-empty bot token if it is at least as fresh as the host token (preserves refreshed tokens),
        // and refresh from host whenever the host re-logged in (`srcStat.mtimeMs > dstStat.mtimeMs`) or target is empty.
        if (dstStat.isFile() && dstStat.size > 2 && dstStat.mtimeMs >= srcStat.mtimeMs) {
          shouldCopy = false
        }
      } catch { /* overwrite unreadable target */ }
    }
    if (shouldCopy) {
      copyFileSync(srcPath, targetPath)
      try { chmodSync(targetPath, 0o600) } catch { /* ignore on platforms without POSIX chmod */ }
    }
    return true
  } catch {
    return false
  }
}

/** Materialize the per-Bot isolated config directory, MCP config, and scrubbed environment on disk (`0o700`/`0o600`). */
function writeFileAtomicSync(filePath: string, content: string, mode = 0o600): void {
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`
  writeFileSync(tmpPath, content, { mode })
  renameSync(tmpPath, filePath)
}

export function materializeBotExecutorSandbox(opts: {
  dataDir: string
  hubUrl: string
  runtime: RawBotRuntimeParam
  cwd?: string | undefined
  parentEnv?: NodeJS.ProcessEnv | undefined
}): ResolvedBotRuntime {
  const { runtime } = opts
  const hubBase = deriveHubHttpBase(opts.hubUrl)
  const resolveUrl = (pathOrUrl: string): string => {
    if (/^https?:\/\//i.test(pathOrUrl)) return pathOrUrl
    return `${hubBase}${pathOrUrl.startsWith('/') ? pathOrUrl : `/${pathOrUrl}`}`
  }

  const mcpUrl = resolveUrl(runtime.mcpPath ?? '/api/v1/mcp')
  const memoryMcpUrl = resolveUrl(runtime.memoryMcpPath)
  const externalMcpServers = (runtime.externalMcpServers ?? []).map((s) => ({
    slug: s.slug,
    name: `ext_${safeSegment(s.slug)}`,
    url: resolveUrl(s.relayPath),
  }))

  const rootDir = join(opts.dataDir, 'bot-executors', safeSegment(runtime.botId), runtime.executorEngine)
  const homeDir = join(rootDir, 'home')
  const configDir = join(rootDir, 'config')
  const workspaceDir = join(rootDir, 'workspace')
  for (const d of [rootDir, homeDir, configDir, workspaceDir]) {
    mkdirSync(d, { recursive: true, mode: 0o700 })
  }

  const allowedMcpServerNames = ['anywhere', 'anywhere-memory', ...externalMcpServers.map((s) => s.name)]
  const isolatedEnv = buildScrubbedBotEnv(homeDir, opts.parentEnv)
  const auth = runtime.providerAuth

  let mcpConfigPath: string
  let authMode: 'api_key' | 'host_oauth' | undefined
  let acpAppDataDir: string | undefined
  let acpAuthMode: 'api_key' | 'host_oauth' | undefined
  let acpSafeDataDirs: string[] | undefined
  const hostHome = opts.parentEnv?.['HOME']?.trim() || homedir()
  if (runtime.executorEngine === 'claude') {
    isolatedEnv['CLAUDE_CODE_DISABLE_AUTO_MEMORY'] = '1'
    const hasExplicitClaudeAuth = Boolean(auth?.apiKey || auth?.authToken)
    if (hasExplicitClaudeAuth) {
      authMode = 'api_key'
      isolatedEnv['CLAUDE_CONFIG_DIR'] = configDir
      try { rmSync(join(configDir, '.credentials.json'), { force: true }) } catch { /* ignore */ }
      if (auth?.apiKey) isolatedEnv['ANTHROPIC_API_KEY'] = auth.apiKey
      if (auth?.authToken) isolatedEnv['ANTHROPIC_AUTH_TOKEN'] = auth.authToken
      if (auth?.baseUrl) isolatedEnv['ANTHROPIC_BASE_URL'] = auth.baseUrl
    } else {
      // No per-Bot API key configured: support host OAuth subscription cleanly while keeping personal settings, hooks,
      // plugins, CLAUDE.md, personal MCP servers, and personal ANTHROPIC_API_KEY env 100% isolated.
      authMode = 'host_oauth'
      const hostCredsPath = join(hostHome, '.claude', '.credentials.json')
      if (existsSync(hostCredsPath)) {
        isolatedEnv['CLAUDE_CONFIG_DIR'] = configDir
        try {
          copyFileSync(hostCredsPath, join(configDir, '.credentials.json'))
        } catch {
          // Fall back to host HOME solely for Keychain/OAuth token lookup if file copy fails.
          delete isolatedEnv['CLAUDE_CONFIG_DIR']
          isolatedEnv['HOME'] = hostHome
        }
      } else {
        const hostSettingsAuthEnv = extractClaudeHostSettingsAuthEnv(hostHome)
        if (hostSettingsAuthEnv) {
          // Host Claude Code authenticates via a gateway / custom provider env block in `~/.claude/settings.json`.
          // Since `--setting-sources ""` disables loading `~/.claude/settings.json` (keeping hooks, plugins,
          // CLAUDE.md, permissions, and personal MCPs 100% isolated), carry over ONLY the whitelisted auth/routing
          // env keys into our fully isolated sandbox (`HOME = homeDir`, `CLAUDE_CONFIG_DIR = configDir`).
          isolatedEnv['CLAUDE_CONFIG_DIR'] = configDir
          Object.assign(isolatedEnv, hostSettingsAuthEnv)
        } else {
          // macOS Keychain / default OAuth store: omit CLAUDE_CONFIG_DIR and use host HOME solely for OAuth lookup.
          // `--setting-sources ""` and `--strict-mcp-config` still isolate all personal settings, CLAUDE.md, hooks,
          // plugins, and personal MCPs while preserving executor native tools under `can_use_tool` sensitive-path guards.
          isolatedEnv['HOME'] = hostHome
        }
      }
    }

    // Clean empty settings.json inside isolated configDir (zero personal hooks/plugins/env)
    writeFileAtomicSync(join(configDir, 'settings.json'), '{}\n', 0o600)

    const servers: Record<string, { type: 'http'; url: string; headers: Record<string, string> }> = {
      anywhere: {
        type: 'http',
        url: mcpUrl,
        headers: { Authorization: `Bearer ${runtime.botToken}` },
      },
      'anywhere-memory': {
        type: 'http',
        url: memoryMcpUrl,
        headers: { Authorization: `Bearer ${runtime.botToken}` },
      },
    }
    for (const ext of externalMcpServers) {
      servers[ext.name] = {
        type: 'http',
        url: ext.url,
        headers: { Authorization: `Bearer ${runtime.botToken}` },
      }
    }
    mcpConfigPath = join(configDir, 'mcp-config.json')
    writeFileAtomicSync(mcpConfigPath, `${JSON.stringify({ mcpServers: servers }, null, 2)}\n`, 0o600)
  } else if (runtime.executorEngine === 'antigravity') {
    // Antigravity (`agy acp`) isolated runtime:
    //  - Dedicated relative `--app-data-dir aa-bot-<safeBotId>` (never touches personal `~/.gemini/antigravity`)
    //  - `--include-default-customizations=false --disable-telemetry` (zero personal MCPs/skills/rules)
    //  - Strictly scrubbed env (zero personal ANTHROPIC_*, OPENAI_*, AA_*, DSH_* leakage)
    //  - Isolated `HOME` when per-Bot `GEMINI_API_KEY` is configured (`api_key`), or host `HOME` solely for local
    //    `agy` OAuth keychain/token (`host_oauth`) while still isolating app-data and MCP surface.
    acpAppDataDir = `aa-bot-${safeSegment(runtime.botId)}`
    const geminiKey = auth?.apiKey ?? auth?.authToken
    acpAuthMode = geminiKey ? 'api_key' : 'host_oauth'
    authMode = acpAuthMode
    isolatedEnv['AGY_CLI_DISABLE_AUTO_UPDATE'] = 'true'
    if (geminiKey) {
      isolatedEnv['GEMINI_API_KEY'] = geminiKey
    } else {
      isolatedEnv['HOME'] = hostHome
      stageAntigravityHostOAuthToken(hostHome, acpAppDataDir)
    }
    const appDataHome = isolatedEnv['HOME'] || homeDir
    const appDataRoot = join(appDataHome, '.gemini', acpAppDataDir)
    acpSafeDataDirs = [join(appDataRoot, 'mcp'), join(appDataRoot, 'brain')]
    const servers: Record<string, { type: 'http'; url: string; headers: Record<string, string> }> = {
      anywhere: {
        type: 'http',
        url: mcpUrl,
        headers: { Authorization: `Bearer ${runtime.botToken}` },
      },
      'anywhere-memory': {
        type: 'http',
        url: memoryMcpUrl,
        headers: { Authorization: `Bearer ${runtime.botToken}` },
      },
    }
    for (const ext of externalMcpServers) {
      servers[ext.name] = {
        type: 'http',
        url: ext.url,
        headers: { Authorization: `Bearer ${runtime.botToken}` },
      }
    }
    mcpConfigPath = join(configDir, 'mcp-config.json')
    writeFileAtomicSync(mcpConfigPath, `${JSON.stringify({ mcpServers: servers, appDataDir: acpAppDataDir, authMode: acpAuthMode }, null, 2)}\n`, 0o600)
  } else {
    // Codex isolated CODEX_HOME + symlinks inside isolated HOME so even `.codex-gw` wrappers resolve strictly here!
    isolatedEnv['CODEX_HOME'] = configDir
    isolatedEnv['AA_BOT_MCP_TOKEN'] = runtime.botToken
    ensureSymlink(configDir, join(homeDir, '.codex'))
    ensureSymlink(configDir, join(homeDir, '.codex-gw'))

    const openaiKey = auth?.apiKey ?? auth?.authToken
    if (openaiKey) {
      authMode = 'api_key'
      isolatedEnv['OPENAI_API_KEY'] = openaiKey
      writeFileAtomicSync(join(configDir, 'auth.json'), `${JSON.stringify({ OPENAI_API_KEY: openaiKey }, null, 2)}\n`, 0o600)
    } else {
      // No per-Bot OpenAI API key configured: keep CODEX_HOME, config.toml, MCPs, and history 100% isolated,
      // and stage ONLY OAuth tokens (never personal OPENAI_API_KEY or config.toml) if the host signed in via OAuth.
      authMode = 'host_oauth'
      let stagedOAuth = false
      for (const cand of [join(hostHome, '.codex', 'auth.json'), join(hostHome, '.codex-gw', 'auth.json')]) {
        if (!existsSync(cand)) continue
        try {
          const parsed = JSON.parse(readFileSync(cand, 'utf8')) as Record<string, unknown>
          const tokens = parsed?.['tokens']
          if (tokens && typeof tokens === 'object') {
            const tObj = tokens as Record<string, unknown>
            const hasToken = Boolean(
              (typeof tObj['access_token'] === 'string' && tObj['access_token'].trim())
              || (typeof tObj['refresh_token'] === 'string' && tObj['refresh_token'].trim())
              || (typeof tObj['id_token'] === 'string' && tObj['id_token'].trim()),
            )
            if (hasToken) {
              const oauthOnly: Record<string, unknown> = {
                ...(typeof parsed['auth_mode'] === 'string' ? { auth_mode: parsed['auth_mode'] } : { auth_mode: 'chatgpt' }),
                tokens,
                ...(typeof parsed['last_refresh'] === 'string' ? { last_refresh: parsed['last_refresh'] } : {}),
              }
              writeFileAtomicSync(join(configDir, 'auth.json'), `${JSON.stringify(oauthOnly, null, 2)}\n`, 0o600)
              stagedOAuth = true
              break
            }
          }
        } catch {
          /* ignore unreadable host auth.json */
        }
      }
      if (!stagedOAuth) {
        try { rmSync(join(configDir, 'auth.json'), { force: true }) } catch { /* ignore */ }
      }
    }

    const isDelegateOnly = runtime.executionStance === 'delegate_only'
    const botPermissionMode: 'read' | 'write' | 'full' = runtime.permissionMode ?? 'full'
    const rawCodexModeId = runtime.permissionModeId?.trim()
    const codexSandboxMode = isDelegateOnly
      ? 'read-only'
      : rawCodexModeId === 'read-only' || rawCodexModeId === 'plan'
        ? 'read-only'
        : rawCodexModeId === 'workspace-write' || rawCodexModeId === 'default'
          ? 'workspace-write'
          : rawCodexModeId === 'danger-full-access'
            ? 'danger-full-access'
            : botPermissionMode === 'read'
              ? 'read-only'
              : botPermissionMode === 'write'
                ? 'workspace-write'
                : 'danger-full-access'
    const tomlLines: string[] = [
      '# Isolated AnywhereAI Bot Codex runtime configuration (auto-generated).',
      `sandbox_mode = ${tomlString(codexSandboxMode)}`,
      'approval_policy = "on-request"',
      `web_search = ${isDelegateOnly ? '"disabled"' : '"live"'}`,
    ]
    if (auth?.model) {
      tomlLines.push(`model = ${tomlString(auth.model)}`)
    }
    if (auth?.baseUrl) {
      tomlLines.push('model_provider = "bot_isolated"')
      if (!auth.model) tomlLines.push('model = "gpt-5-codex"')
      tomlLines.push('')
      tomlLines.push('[model_providers.bot_isolated]')
      tomlLines.push('name = "Bot Isolated Provider"')
      tomlLines.push(`base_url = ${tomlString(auth.baseUrl)}`)
      tomlLines.push('env_key = "OPENAI_API_KEY"')
      tomlLines.push('wire_api = "responses"')
    }
    tomlLines.push(
      '',
      '[shell_environment_policy]',
      'inherit = "core"',
      'exclude = ["AA_*", "ANYWHERE_*", "*TOKEN*", "*KEY*", "*SECRET*"]',
      '',
      '[features]',
      'default_mode_request_user_input = true',
      '',
      '[mcp_servers.anywhere]',
      `url = ${tomlString(mcpUrl)}`,
      'bearer_token_env_var = "AA_BOT_MCP_TOKEN"',
      '',
      '[mcp_servers.anywhere-memory]',
      `url = ${tomlString(memoryMcpUrl)}`,
      'bearer_token_env_var = "AA_BOT_MCP_TOKEN"',
    )
    for (const ext of externalMcpServers) {
      tomlLines.push(
        '',
        `[mcp_servers.${tomlKey(ext.name)}]`,
        `url = ${tomlString(ext.url)}`,
        'bearer_token_env_var = "AA_BOT_MCP_TOKEN"',
      )
    }
    mcpConfigPath = join(configDir, 'config.toml')
    writeFileAtomicSync(mcpConfigPath, `${tomlLines.join('\n')}\n`, 0o600)
  }

  // Materialize role contract rule files inside the isolated Bot workspace so CLI/ACP executors
  // (Antigravity, Codex, Claude) retain the steward boundary across `session/resume`, compaction,
  // and engines that ignore non-standard `_meta.systemPrompt`.
  const workspaceRuleText = runtime.systemContract?.trim()
    || (runtime.executionStance === 'delegate_only'
      ? [
          `# AnywhereAI Steward Role Boundary (${runtime.botId}, stance=delegate_only)`,
          '- You are an orchestrator/steward, NOT a hands-on code executor or researcher.',
          '- NEVER read/edit project source code, run shell commands, search the web, or spawn native subagents directly.',
          '- Use `anywhere-memory` MCP for Vault memory/docs, and `anywhere` MCP (`session_list(query=..., include_archived=true)`, `agent_send`, `project_dispatch`, `todo_add`, `review_request`) for all execution work.',
        ].join('\n')
      : '')
  if (workspaceRuleText !== '') {
    const ruleContent = `${workspaceRuleText}\n`
    try {
      writeFileAtomicSync(join(workspaceDir, 'AGENTS.md'), ruleContent, 0o600)
      if (runtime.executorEngine === 'claude') {
        writeFileAtomicSync(join(workspaceDir, 'CLAUDE.md'), ruleContent, 0o600)
      } else if (runtime.executorEngine === 'antigravity') {
        const geminiDir = join(workspaceDir, '.gemini')
        mkdirSync(geminiDir, { recursive: true, mode: 0o700 })
        writeFileAtomicSync(join(geminiDir, 'GEMINI.md'), ruleContent, 0o600)
      }
    } catch {
      // Best-effort workspace rule file materialization; systemContract & pre-turn envelope remain active.
    }
  }

  const workingDir = resolveBotWorkingDir(
    { workspaceDir, hostHomeDir: hostHome, executionStance: runtime.executionStance },
    opts.cwd,
  )

  return {
    botId: runtime.botId,
    botKind: runtime.botKind,
    ...(runtime.executionMode ? { executionMode: runtime.executionMode } : {}),
    executorEngine: runtime.executorEngine,
    botToken: runtime.botToken,
    mcpUrl,
    memoryMcpUrl,
    externalMcpServers,
    expectedTools: [...runtime.expectedTools],
    expectedMemoryTools: [...runtime.expectedMemoryTools],
    isolated: true,
    strictMcp: true,
    permissionMode: runtime.permissionMode ?? 'full',
    ...(runtime.permissionModeId ? { permissionModeId: runtime.permissionModeId } : {}),
    ...(runtime.executionStance ? { executionStance: runtime.executionStance } : {}),
    ...(runtime.codeWritePolicy ? { codeWritePolicy: runtime.codeWritePolicy } : {}),
    ...(runtime.systemContract ? { systemContract: runtime.systemContract } : {}),
    ...(auth ? { providerAuth: { ...auth } } : {}),
    rootDir,
    homeDir,
    hostHomeDir: hostHome,
    configDir,
    workspaceDir,
    workingDir,
    mcpConfigPath,
    isolatedEnv,
    allowedMcpServerNames,
    ...(authMode !== undefined ? { authMode } : {}),
    ...(acpAppDataDir !== undefined ? { acpAppDataDir } : {}),
    ...(acpAuthMode !== undefined ? { acpAuthMode } : {}),
    ...(acpSafeDataDirs !== undefined ? { acpSafeDataDirs } : {}),
  }
}
