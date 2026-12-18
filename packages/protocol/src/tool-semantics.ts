/**
 * Tool semantics: ONE pure place that decides what a tool call *is* (category, target, human label) from its native name and
 * arguments. Replaces the name-regex guessing that used to live in web-bridge `toolKindOf` and oarBridge, and the `READ_TOOLS`
 * set in the Claude adapter. No imports (no zod): safe to load statically from web, node and the protocol bridge.
 *
 * Design borrowed from T3 Code (MIT, pingdotgg/t3code): adapters/presentation classify a call into a typed category and derive
 * a readable label from the command ("npm test" -> "Run tests") instead of printing the raw tool name plus a JSON tree.
 * Re-written here (no code copied; T3's work-log/commandLabel.ts is 1.4k lines on top of `unbash` and Effect types).
 * Heuristics only: an unknown tool/command always degrades to category `other` / the raw command, never to a wrong guess.
 */

export type ToolCategory =
  | 'shell' | 'read' | 'write' | 'edit' | 'search' | 'glob' | 'list'
  | 'web_fetch' | 'web_search' | 'todo' | 'plan' | 'subagent' | 'question' | 'mcp' | 'notebook' | 'other'

/** The 6 coarse kinds the wire protocol / transcript already use. */
export type CoarseToolKind = 'read' | 'edit' | 'run' | 'search' | 'web' | 'other'

export type CommandIntent =
  | 'test' | 'build' | 'install' | 'lint' | 'format' | 'typecheck' | 'git' | 'read' | 'list' | 'search' | 'run' | 'dev' | 'other'

export interface ToolSemantic {
  category: ToolCategory
  kind: CoarseToolKind
  /** The thing acted on: file path, command, query, url, sub-agent description. */
  target?: string
  /** For shell: the command with wrappers (`bash -lc`, leading `cd x &&`) removed. */
  command?: string
  intent?: CommandIntent
  /** Short human label without the target, e.g. "Run tests", "Read file", "MCP: github". English; the UI may map by `label`/category. */
  label: string
  /** Every file path the call touches (for click-through into the file inspector). */
  paths: string[]
  /** MCP server / tool when `category === 'mcp'`. */
  mcp?: { server: string; tool: string }
  /** True when the call cannot change anything (read/search/list/web/todo). */
  readOnly: boolean
}

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined)

/** Parse tool input that may be an object, a JSON string, or a partial streamed string. */
export function toolArgs(input: unknown): Record<string, unknown> | undefined {
  if (isObj(input)) return input
  if (typeof input === 'string') {
    const s = input.trim()
    if (s.startsWith('{')) { try { const v: unknown = JSON.parse(s); return isObj(v) ? v : undefined } catch { return undefined } }
  }
  return undefined
}

const first = (o: Record<string, unknown> | undefined, ...keys: string[]): string | undefined => {
  if (!o) return undefined
  for (const k of keys) { const v = str(o[k]); if (v !== undefined) return v }
  return undefined
}

/** `mcp__server__tool` (Claude), `server.tool` / `server:tool` is NOT guessed: only the explicit prefix forms are recognised. */
function parseMcp(name: string, server?: string): { server: string; tool: string } | undefined {
  const m = /^mcp__(.+?)__(.+)$/.exec(name)
  if (m) return { server: m[1]!, tool: m[2]! }
  if (server !== undefined && server !== '') return { server, tool: name }
  return undefined
}

// ── shell command label ───────────────────────────────────────────────────────────────────────────────────────────────
/** Strip `bash -lc '…'` / `sh -c "…"` / `zsh -ic …` wrappers and leading `cd <dir> &&` / `set -e;` prefixes. */
export function unwrapShell(raw: string): string {
  let s = raw.trim()
  for (let i = 0; i < 3; i++) {
    const m = /^(?:\/\S*\/)?(?:bash|sh|zsh|dash)\s+(?:-[a-zA-Z]+\s+)*-[a-zA-Z]*c\s+(['"])([\s\S]*)\1\s*$/.exec(s)
    if (!m) break
    s = m[2]!.trim()
  }
  for (let i = 0; i < 4; i++) {
    const m = /^(?:cd\s+\S+|set\s+-[a-z]+|export\s+\S+=\S*|source\s+\S+)\s*(?:&&|;)\s*([\s\S]+)$/.exec(s)
    if (!m) break
    s = m[1]!.trim()
  }
  return s
}

const RUNNER = String.raw`(?:npm|pnpm|yarn|bun|npx|pnpx|bunx)`
const TEST = new RegExp(String.raw`^(?:${RUNNER}\s+(?:run\s+)?test\b|(?:npx\s+)?(?:vitest|jest|mocha|playwright\s+test|ava)\b|pytest\b|python3?\s+-m\s+(?:pytest|unittest)\b|uv\s+run\s+pytest\b|go\s+test\b|cargo\s+(?:test|nextest)\b|node\s+--test\b|mvn\s+test\b|gradle\w*\s+test\b|dotnet\s+test\b|rspec\b|phpunit\b)`)
const BUILD = new RegExp(String.raw`^(?:${RUNNER}\s+(?:run\s+)?(?:build|compile|bundle)\b|tsc(?:\s|$)|(?:npx\s+)?(?:vite\s+build|webpack|rollup|esbuild|tsup|next\s+build)\b|go\s+build\b|cargo\s+(?:build|check)\b|make(?:\s|$)|mvn\s+(?:package|compile)\b|gradle\w*\s+build\b|docker\s+(?:build|compose\s+build)\b)`)
const INSTALL = new RegExp(String.raw`^(?:${RUNNER}\s+(?:install|i|ci|add)\b|yarn(?:\s*)$|pip3?\s+install\b|uv\s+(?:sync|add|pip\s+install)\b|poetry\s+install\b|go\s+(?:get|mod\s+download)\b|cargo\s+(?:add|fetch)\b|brew\s+install\b|apt(?:-get)?\s+install\b)`)
const LINT = new RegExp(String.raw`^(?:${RUNNER}\s+(?:run\s+)?lint\b|(?:npx\s+)?(?:eslint|oxlint|biome\s+(?:check|lint)|ruff(?:\s+check)?|flake8|pylint|golangci-lint|clippy)\b|cargo\s+clippy\b)`)
const FORMAT = new RegExp(String.raw`^(?:${RUNNER}\s+(?:run\s+)?(?:format|fmt)\b|(?:npx\s+)?(?:prettier|biome\s+format|black|gofmt|rustfmt)\b|ruff\s+format\b|cargo\s+fmt\b)`)
const TYPECHECK = new RegExp(String.raw`^(?:${RUNNER}\s+(?:run\s+)?(?:typecheck|tsc|check-types)\b|(?:npx\s+)?(?:tsc\s+(?:-p\s+\S+\s+)?--noEmit|vue-tsc|pyright|mypy)\b)`)
const DEV = new RegExp(String.raw`^(?:${RUNNER}\s+(?:run\s+)?(?:dev|start|serve|watch)\b|(?:npx\s+)?(?:vite|next\s+dev|nodemon)(?:\s|$)|python3?\s+-m\s+http\.server\b|flask\s+run\b|uvicorn\b|docker\s+compose\s+up\b)`)
const READCMD = /^(?:cat|head|tail|less|more|bat|nl|wc|stat|file|sed\s+-n|awk)\b/
const LISTCMD = /^(?:ls|ll|tree|find\s+\S+\s+-maxdepth|fd|du)\b/
const SEARCHCMD = /^(?:grep|rg|ag|ack|find|fd|git\s+(?:grep|log\s+-S))\b/

const INTENT_LABEL: Record<CommandIntent, string> = {
  test: 'Run tests', build: 'Build', install: 'Install dependencies', lint: 'Lint', format: 'Format code', typecheck: 'Type check',
  git: 'Git', read: 'Read file', list: 'List files', search: 'Search', run: 'Run command', dev: 'Run dev server', other: 'Run command',
}

/** Classify the FIRST command of a pipeline/`&&` chain (the one that decides what the step is about). */
export function commandIntent(command: string): CommandIntent {
  const head = command.split(/\s*(?:&&|\|\||;|\|)\s*/)[0]!.trim().replace(/^(?:\w+=\S+\s+)+/, '')
  if (head === '') return 'other'
  if (/^git\b/.test(head)) return 'git'
  if (TEST.test(head)) return 'test'
  if (TYPECHECK.test(head)) return 'typecheck'
  if (LINT.test(head)) return 'lint'
  if (FORMAT.test(head)) return 'format'
  if (BUILD.test(head)) return 'build'
  if (INSTALL.test(head)) return 'install'
  if (DEV.test(head)) return 'dev'
  if (SEARCHCMD.test(head)) return 'search'
  if (READCMD.test(head)) return 'read'
  if (LISTCMD.test(head)) return 'list'
  return 'run'
}

function gitLabel(command: string): string {
  const m = /^git\s+(?:-C\s+\S+\s+)?([a-z-]+)/.exec(command.trim())
  const sub = m?.[1]
  const map: Record<string, string> = { status: 'Git status', diff: 'Git diff', log: 'Git log', commit: 'Git commit', push: 'Git push', pull: 'Git pull', checkout: 'Git checkout', switch: 'Git switch', add: 'Git add', branch: 'Git branch', merge: 'Git merge', rebase: 'Git rebase', stash: 'Git stash', show: 'Git show', clone: 'Git clone' }
  return (sub !== undefined && map[sub]) || 'Git'
}

// ── name tables (unified across Claude SDK, Codex, DSH, and all 17 Orca ACP agents) ──────────────────────────────────
const NAME: Array<[RegExp, ToolCategory]> = [
  [/^(?:bash|shell|exec|exec_command|run_command|local_shell|shell_command|terminal|powershell|bash_local|local_bash|shell_exec|run_shell|run_shell_command|execute_command|run_terminal_cmd|cmd)$/i, 'shell'],
  [/^(?:read|read_file|readFile|view|view_file|view_file_outline|cat|open_file|fs_read|vault_read|present_file|present_files)$/i, 'read'],
  [/^(?:write|write_file|writeFile|create_file|create|fs_write|vault_write|write_to_file)$/i, 'write'],
  [/^(?:edit|multiedit|multi_edit|edit_file|editFile|str_replace_editor|str_replace_based_edit_tool|apply_patch|patch|patch_file|replace|replace_in_file|replace_file_content|multi_replace_file_content|fileChange|file_change|fs_edit|fs_patch|vault_edit)$/i, 'edit'],
  [/^(?:notebookedit|notebook_edit|notebookread|notebook_read)$/i, 'notebook'],
  [/^(?:grep|grep_search|search|search_files|search_code|codebase_search|ripgrep|rg|find_in_files|code_search|fs_grep|fs_search|vault_search)$/i, 'search'],
  [/^(?:glob|find_files|file_search|fs_glob|find_by_name)$/i, 'glob'],
  [/^(?:ls|list|list_dir|list_directory|list_files|fs_list|dir)$/i, 'list'],
  [/^(?:webfetch|web_fetch|fetch|fetch_url|fetch_webpage|browse|open_url|web_browse|read_url_content)$/i, 'web_fetch'],
  [/^(?:websearch|web_search|webSearch|search_web)$/i, 'web_search'],
  [/^(?:todowrite|todo_write|update_plan|todo_list|todolist|task_update|taskcreate|taskupdate|tasklist|write_todos)$/i, 'todo'],
  [/^(?:exitplanmode|exit_plan_mode|enterplanmode|enter_plan_mode|proposed_plan)$/i, 'plan'],
  [/^(?:task|agent|task_agent|subagent|sub_agent|subagent\.\w+|subagent_\w+|invoke_subagent|run_subagent|call_subagent|browser_subagent|manage_subagents|define_subagent|spawn|spawn_agent|spawnAgent|spawn_subagent|send_input|wait_agent|close_agent|resume_agent|collab\.\w+|delegate|delegate_task|agent_ask|agent_dispatch)$/i, 'subagent'],
  [/^(?:askuserquestion|ask_user_question|request_user_input|user_input|user_questions)$/i, 'question'],
]

const CATEGORY_KIND: Record<ToolCategory, CoarseToolKind> = {
  shell: 'run', read: 'read', write: 'edit', edit: 'edit', notebook: 'edit', search: 'search', glob: 'search', list: 'read',
  web_fetch: 'web', web_search: 'web', todo: 'other', plan: 'other', subagent: 'other', question: 'other', mcp: 'other', other: 'other',
}
const READ_ONLY: ReadonlySet<ToolCategory> = new Set(['read', 'search', 'glob', 'list', 'web_fetch', 'web_search', 'todo', 'plan', 'question'])

const CATEGORY_LABEL: Record<ToolCategory, string> = {
  shell: 'Run command', read: 'Read file', write: 'Write file', edit: 'Edit file', notebook: 'Edit notebook', search: 'Search', glob: 'Find files',
  list: 'List files', web_fetch: 'Fetch page', web_search: 'Web search', todo: 'Update plan', plan: 'Plan', subagent: 'Sub-agent',
  question: 'Ask a question', mcp: 'MCP tool', other: 'Tool',
}

export interface ClassifyOptions {
  /** A kind the runtime already asserted (ACP `kind`, adapter `toolKind`); used only when the name says nothing. */
  hintKind?: CoarseToolKind | undefined
  /** MCP server name when the runtime reports it separately (OAR `server`). */
  server?: string | undefined
}

/** File paths a call touches: explicit fields first, then the shapes edit tools use. */
export function toolPaths(args: Record<string, unknown> | undefined, locations?: ReadonlyArray<{ path: string }>): string[] {
  const out: string[] = []
  const push = (v: unknown): void => { const s = str(v); if (s !== undefined && !out.includes(s)) out.push(s) }
  for (const l of locations ?? []) push(l.path)
  if (args) {
    for (const k of ['file_path', 'path', 'filePath', 'filepath', 'file', 'target_file', 'target_path', 'notebook_path', 'filename', 'fileName', 'Path', 'TargetFile', 'AbsolutePath', 'FilePath', 'File']) push(args[k])
    for (const k of ['paths', 'files', 'Paths', 'Files']) { const v = args[k]; if (Array.isArray(v)) for (const x of v) push(isObj(x) ? (x.path ?? x.file_path ?? x.file ?? x.Path ?? x.TargetFile) : x) }
    const edits = args.edits ?? args.changes ?? args.replacementChunks ?? args.ReplacementChunks
    if (Array.isArray(edits)) for (const e of edits) if (isObj(e)) push(e.path ?? e.file_path ?? e.file ?? e.Path ?? e.TargetFile)
    // Extract file paths from Codex `*** Begin Patch` or standard unified diff headers
    const rawPatch = str(args.patch) ?? str(args.diff) ?? str(args.input)
    if (rawPatch !== undefined && (rawPatch.includes('*** Update File:') || rawPatch.includes('*** Add File:') || rawPatch.includes('+++ '))) {
      for (const m of rawPatch.matchAll(/^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+)$/gm)) push(m[1])
      for (const m of rawPatch.matchAll(/^\+\+\+\s+(?:b\/)?(.+)$/gm)) if (m[1] !== '/dev/null') push(m[1])
    }
  }
  return out.slice(0, 50)
}

/** Classify one tool call. Pure and total: any input yields a usable result. */
export function classifyTool(name: string, input?: unknown, opts: ClassifyOptions = {}, locations?: ReadonlyArray<{ path: string }>): ToolSemantic {
  const args = toolArgs(input)
  const mcp = parseMcp(name, opts.server)
  let category: ToolCategory = 'other'
  if (mcp) category = 'mcp'
  else {
    for (const [re, c] of NAME) if (re.test(name)) { category = c; break }
    if (category === 'other') {
      const lower = name.toLowerCase()
      if (lower === 'send_message') {
        const hasImKey = args !== undefined && (
          'channel' in args || 'channel_id' in args || 'channelId' in args || 'chat' in args ||
          'chat_id' in args || 'chatId' in args || 'to' in args || 'to_user' in args || 'toUser' in args ||
          'to_email' in args || 'email' in args || 'subject' in args || 'phone' in args ||
          'phone_number' in args || 'phoneNumber' in args || 'webhook' in args || 'room' in args ||
          'room_id' in args || 'roomId' in args || 'open_id' in args || 'openId' in args ||
          'receive_id' in args || 'receiveId' in args || 'user_id' in args || 'userId' in args ||
          'group_id' in args || 'groupId' in args || 'guild_id' in args || 'guildId' in args ||
          'peer' in args || 'jid' in args || 'slack_channel' in args || 'slack_ts' in args || 'thread_ts' in args
        )
        const recipientVal = str(args?.Recipient ?? args?.recipient)
        const recipientLooksLikeIm = recipientVal !== undefined && (
          recipientVal.includes('@') || /^(?:oc_|ou_|on_|#|\+\d{5,})/.test(recipientVal)
        )
        const hasSubagentKey = args !== undefined && (
          ('Recipient' in args && !recipientLooksLikeIm) ||
          ('recipient' in args && !recipientLooksLikeIm) ||
          'conversationId' in args || 'conversation_id' in args ||
          'agent_id' in args || 'agentId' in args ||
          'thread_id' in args || 'threadId' in args ||
          'subagent_id' in args || 'subagentId' in args ||
          'receiver_thread_id' in args || 'receiverThreadId' in args
        )
        if (!hasImKey && hasSubagentKey) category = 'subagent'
      } else if (lower === 'wait' && args !== undefined) {
        const hasListArg = [
          'ids', 'receivers', 'receiver_ids', 'receiverIds', 'agents', 'agent_ids', 'agentIds',
          'subagents', 'subagent_ids', 'subagentIds', 'thread_ids', 'threadIds',
          'conversationIds', 'ConversationIds', 'conversation_ids',
        ].some((k) => Array.isArray(args[k]))
        const hasSingleArg = [
          'agent_id', 'agentId', 'subagent_id', 'subagentId', 'receiver_id', 'receiverId',
          'thread_id', 'threadId', 'conversationId', 'conversation_id',
        ].some((k) => str(args[k]) !== undefined)
        if (hasListArg || hasSingleArg) {
          category = 'subagent'
        }
      }
    }
    if (category === 'other' && opts.hintKind !== undefined) {
      const byHint: Record<CoarseToolKind, ToolCategory> = { read: 'read', edit: 'edit', run: 'shell', search: 'search', web: 'web_fetch', other: 'other' }
      category = byHint[opts.hintKind]
    }
  }
  // `apply_patch` / `str_replace` style writes that carry no `file_path` but a diff body stay `edit`; a Write with an existing-file flag is still `write`.
  const paths = toolPaths(args, locations)
  const base: ToolSemantic = {
    category, kind: CATEGORY_KIND[category], label: CATEGORY_LABEL[category], paths, readOnly: READ_ONLY.has(category),
  }

  switch (category) {
    case 'shell': {
      const raw = first(args, 'command', 'cmd', 'script', 'CommandLine', 'Command') ?? (typeof input === 'string' && !input.trim().startsWith('{') ? input.trim() : undefined)
      if (raw === undefined) return base
      const command = unwrapShell(raw)
      const intent = commandIntent(command)
      const readOnly = intent === 'read' || intent === 'list' || intent === 'search' || (intent === 'git' && /^git\s+(?:-C\s+\S+\s+)?(?:status|diff|log|show|branch(?!\s+-[dDmM])|blame|rev-parse|remote\s+-v)\b/.test(command))
      return { ...base, command, target: command, intent, label: intent === 'git' ? gitLabel(command) : INTENT_LABEL[intent], readOnly }
    }
    case 'read': case 'write': case 'edit': case 'notebook': case 'list': {
      const target = paths[0] ?? first(args, 'dir', 'directory', 'folder', 'DirectoryPath', 'SearchDirectory', 'SearchPath')
      return target !== undefined ? { ...base, target } : base
    }
    case 'search': case 'glob': {
      const target = first(args, 'pattern', 'query', 'regex', 'glob', 'q', 'Query', 'Pattern', 'PatternForSearch')
      return target !== undefined ? { ...base, target } : base
    }
    case 'web_fetch': {
      const target = first(args, 'url', 'uri', 'Url', 'URL', 'Uri')
      return target !== undefined ? { ...base, target } : base
    }
    case 'web_search': {
      const target = first(args, 'query', 'q', 'search_query', 'Query')
      return target !== undefined ? { ...base, target } : base
    }
    case 'subagent': {
      const target = first(
        args,
        'description', 'Description', 'Role', 'role', 'agent_role', 'agentRole',
        'subagent_type', 'subagentType', 'TaskName', 'task_name', 'name', 'title',
        'TypeName', 'typeName', 'prompt', 'Prompt', 'task', 'Task', 'message', 'Message',
      )
      return target !== undefined ? { ...base, target: target.slice(0, 200) } : base
    }
    case 'mcp':
      return { ...base, label: `MCP: ${mcp!.server}`, target: mcp!.tool, mcp: mcp!, readOnly: false }
    default:
      return base
  }
}

/** Convenience for places that only need the coarse kind (replaces regex `toolKindOf`). */
export function coarseKindOf(name: string, input?: unknown, opts?: ClassifyOptions): CoarseToolKind {
  return classifyTool(name, input, opts).kind
}

// ── derived detail: file diffs and todo entries from the call's own arguments ───────────────────────────────────────────
export interface DerivedDiff { path: string; oldText: string | null; newText: string }
export interface DerivedTodo { text: string; status: 'pending' | 'running' | 'done' }

const MAX_DIFF_TEXT = 200_000
const clip = (s: string): string => (s.length > MAX_DIFF_TEXT ? s.slice(0, MAX_DIFF_TEXT) : s)

/**
 * Parse a standard unified diff (`--- a/foo` / `+++ b/foo` / `@@`) OR a Codex `*** Begin Patch`
 * (`*** Update File:` / `*** Add File:` / `*** Delete File:`) into `DerivedDiff[]` so every agent's
 * patch tool renders real inline diffs and `+N -M` counts identically.
 */
export function parsePatchToDiffs(patchText: string, fallbackPath?: string): DerivedDiff[] {
  if (!patchText || patchText.length > 500_000) return []
  const out: DerivedDiff[] = []
  // 1) Codex `*** Begin Patch` format
  if (patchText.includes('*** Update File:') || patchText.includes('*** Add File:') || patchText.includes('*** Delete File:')) {
    const sections = patchText.split(/^(?=\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+)/m)
    for (const sec of sections) {
      const hdr = /^\*\*\*\s+(Update|Add|Delete)\s+File:\s+(.+?)\r?\n([\s\S]*)$/.exec(sec)
      if (!hdr) continue
      const action = hdr[1]!
      const filePath = hdr[2]!.trim()
      const body = hdr[3]!
      const oldLines: string[] = []
      const newLines: string[] = []
      for (const line of body.split('\n')) {
        if (line.startsWith('*** End Patch') || line.startsWith('*** Move to:')) break
        if (line.startsWith('@@')) continue
        if (line.startsWith('-')) oldLines.push(line.slice(1))
        else if (line.startsWith('+')) newLines.push(line.slice(1))
        else if (line.startsWith(' ')) { oldLines.push(line.slice(1)); newLines.push(line.slice(1)) }
      }
      if (action === 'Add') out.push({ path: filePath, oldText: null, newText: clip(newLines.join('\n')) })
      else if (action === 'Delete') out.push({ path: filePath, oldText: clip(oldLines.join('\n')), newText: '' })
      else if (oldLines.length > 0 || newLines.length > 0) out.push({ path: filePath, oldText: clip(oldLines.join('\n')), newText: clip(newLines.join('\n')) })
    }
    return out
  }
  // 2) Standard unified diff (`--- a/...` / `+++ b/...`)
  const lines = patchText.split('\n')
  let curPath: string | undefined = fallbackPath
  let oldLines: string[] = []
  let newLines: string[] = []
  let inHunk = false
  const flush = (): void => {
    if (curPath && (oldLines.length > 0 || newLines.length > 0)) {
      out.push({ path: curPath, oldText: oldLines.length > 0 ? clip(oldLines.join('\n')) : null, newText: clip(newLines.join('\n')) })
    }
    oldLines = []; newLines = []; inHunk = false
  }
  for (const line of lines) {
    if (line.startsWith('diff --git ')) { flush(); const m = / b\/(.+)$/.exec(line); curPath = m?.[1]?.trim() ?? curPath; continue }
    if (line.startsWith('--- ')) { continue }
    if (line.startsWith('+++ ')) {
      const p = line.slice(4).trim().replace(/^b\//, '')
      if (p !== '/dev/null' && p !== curPath) { flush(); curPath = p }
      continue
    }
    if (line.startsWith('@@')) { inHunk = true; continue }
    if (!inHunk) continue
    if (line.startsWith('-')) oldLines.push(line.slice(1))
    else if (line.startsWith('+')) newLines.push(line.slice(1))
    else if (line.startsWith(' ')) { oldLines.push(line.slice(1)); newLines.push(line.slice(1)) }
  }
  flush()
  return out
}

/**
 * File changes a call makes, read from its ARGUMENTS (so it works while the call is still running and for runtimes that
 * return no diff): Claude `Edit` (old_string/new_string), `MultiEdit` (edits[]), `Write` (content -> whole-file add),
 * Codex `apply_patch` / `changes[]`, DSH `fs_edit`/`fs_patch`, and ACP `replace_in_file` / unified diff patches.
 */
export function deriveDiffs(name: string, input: unknown): DerivedDiff[] {
  const sem = classifyTool(name, input)
  const args = toolArgs(input)
  if (!args || (sem.category !== 'edit' && sem.category !== 'write')) return []
  const path = sem.paths[0] ?? ''
  const out: DerivedDiff[] = []
  const pair = (o: Record<string, unknown>, p: string): void => {
    if (!p) return
    const oldText = typeof o.old_string === 'string' ? o.old_string : typeof o.old_str === 'string' ? o.old_str : typeof o.oldText === 'string' ? o.oldText : typeof o.targetContent === 'string' ? o.targetContent : typeof o.TargetContent === 'string' ? o.TargetContent : typeof o.Target === 'string' ? o.Target : typeof o.search === 'string' ? o.search : undefined
    const newText = typeof o.new_string === 'string' ? o.new_string : typeof o.new_str === 'string' ? o.new_str : typeof o.newText === 'string' ? o.newText : typeof o.replacementContent === 'string' ? o.replacementContent : typeof o.ReplacementContent === 'string' ? o.ReplacementContent : typeof o.Replacement === 'string' ? o.Replacement : typeof o.replace === 'string' ? o.replace : undefined
    if (newText !== undefined) out.push({ path: p, oldText: oldText === undefined ? null : clip(oldText), newText: clip(newText) })
  }
  const editList = args.edits ?? args.replacementChunks ?? args.ReplacementChunks
  if (Array.isArray(editList)) {
    for (const e of editList) if (isObj(e)) pair(e, str(e.path) ?? str(e.file_path) ?? str(e.Path) ?? str(e.TargetFile) ?? path)
  } else if (Array.isArray(args.changes)) {
    for (const c of args.changes) {
      if (!isObj(c)) continue
      const cp = str(c.path) ?? str(c.file_path) ?? str(c.Path) ?? path
      if (typeof c.diff === 'string') out.push(...parsePatchToDiffs(c.diff, cp))
      else pair(c, cp)
    }
  } else if (path) {
    pair(args, path)
  }
  if (out.length === 0) {
    const rawPatch = str(args.patch) ?? str(args.diff) ?? (typeof args.input === 'string' ? args.input : undefined)
    if (rawPatch) out.push(...parsePatchToDiffs(rawPatch, path || undefined))
  }
  if (out.length === 0 && sem.category === 'write' && path) {
    const content = typeof args.content === 'string' ? args.content : typeof args.Content === 'string' ? args.Content : typeof args.file_text === 'string' ? args.file_text : typeof args.text === 'string' ? args.text : typeof args.codeContent === 'string' ? args.codeContent : typeof args.CodeContent === 'string' ? args.CodeContent : undefined
    if (content !== undefined) out.push({ path, oldText: null, newText: clip(content) })
  }
  return out
}

// ── exact diff line counting, snapshot composition, and whole-file hunk compaction ────────────────────────────────────
const MAX_COUNT_MYERS_D = 2_000
const MAX_HUNK_MYERS_D = 512
const MAX_HUNK_MYERS_LINES = 12_000

/** Split diff text into lines using POSIX terminator rules (a single trailing `\n` terminates the last line). */
export function splitDiffLines(text: string | null | undefined): string[] {
  if (!text) return []
  return (text.endsWith('\n') ? text.slice(0, -1) : text).split('\n')
}

function trimCommonEnds(oldLines: readonly string[], newLines: readonly string[]): {
  prefix: number
  suffix: number
  aLen: number
  bLen: number
} {
  const n = oldLines.length
  const m = newLines.length
  const minLen = Math.min(n, m)
  let prefix = 0
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) prefix++
  let suffix = 0
  while (suffix < minLen - prefix && oldLines[n - 1 - suffix] === newLines[m - 1 - suffix]) suffix++
  return { prefix, suffix, aLen: n - prefix - suffix, bLen: m - prefix - suffix }
}

/**
 * Count exact added/removed lines for a `DerivedDiff` using common prefix/suffix trimming + bounded Myers O((N+M)D)
 * shortest edit script, falling back to a true line-multiset difference (never returning the whole file length).
 */
export function countDiffLines(diff: Pick<DerivedDiff, 'oldText' | 'newText'>): { added: number; removed: number } {
  const oldLines = splitDiffLines(diff.oldText)
  const newLines = splitDiffLines(diff.newText)
  if (oldLines.length === 0) return { added: newLines.length, removed: 0 }
  if (newLines.length === 0) return { added: 0, removed: oldLines.length }

  const { prefix, aLen, bLen } = trimCommonEnds(oldLines, newLines)
  if (aLen === 0 && bLen === 0) return { added: 0, removed: 0 }
  if (aLen === 0) return { added: bLen, removed: 0 }
  if (bLen === 0) return { added: 0, removed: aLen }

  const maxD = Math.min(aLen + bLen, MAX_COUNT_MYERS_D)
  if (Math.abs(aLen - bLen) <= maxD) {
    const offset = maxD + 1
    const v = new Int32Array(2 * maxD + 3).fill(-1)
    v[offset + 1] = 0
    for (let d = 0; d <= maxD; d++) {
      for (let k = -d; k <= d; k += 2) {
        const fromRight = k !== -d ? v[offset + k - 1]! : -1
        const fromDown = d === 0 || k !== d ? v[offset + k + 1]! : -1
        const candRight = fromRight >= 0 && fromRight < aLen ? fromRight + 1 : -1
        const candDown = fromDown >= 0 && fromDown - k <= bLen ? fromDown : -1
        let x = candDown >= candRight ? candDown : candRight
        if (x < 0) {
          v[offset + k] = -1
          continue
        }
        let y = x - k
        while (x < aLen && y < bLen && oldLines[prefix + x] === newLines[prefix + y]) {
          x++
          y++
        }
        v[offset + k] = x
        if (x === aLen && y === bLen) {
          return {
            added: (d + bLen - aLen) >> 1,
            removed: (d + aLen - bLen) >> 1,
          }
        }
      }
    }
  }

  // Linear-time multiset fallback when a single diff exceeds MAX_COUNT_MYERS_D edits
  const counts = new Map<string, number>()
  for (let i = 0; i < aLen; i++) {
    const line = oldLines[prefix + i]!
    counts.set(line, (counts.get(line) ?? 0) + 1)
  }
  let shared = 0
  for (let j = 0; j < bLen; j++) {
    const line = newLines[prefix + j]!
    const c = counts.get(line)
    if (c !== undefined && c > 0) {
      shared++
      counts.set(line, c - 1)
    }
  }
  return { added: bLen - shared, removed: aLen - shared }
}

/**
 * Compose consecutive diffs for the SAME file path when they form an exact snapshot chain (`prev.newText === next.oldText`)
 * or consecutive whole-file writes (`prev.oldText === null && next.oldText === null`), eliminating double-counted churn.
 */
export function composeFileDiffs<T extends DerivedDiff>(diffs: readonly T[]): T[] {
  const out: T[] = []
  for (const d of diffs) {
    const prev = out[out.length - 1]
    if (prev && ((d.oldText !== null && prev.newText === d.oldText) || (prev.oldText === null && d.oldText === null))) {
      out[out.length - 1] = { ...prev, newText: d.newText }
    } else {
      out.push(d)
    }
  }
  return out
}

/**
 * Compact a whole-file `{ path, oldText, newText }` diff (such as ACP `ContentBlock::Diff`) into focused hunks
 * with `context` surrounding unchanged lines so large files do not bloat wire frames or lose mid-file edits when clamped.
 */
export function compactDiffToHunks(diff: DerivedDiff, context = 3): DerivedDiff[] {
  if (diff.oldText === null) return [diff]
  const oldLines = splitDiffLines(diff.oldText)
  const newLines = splitDiffLines(diff.newText)
  const { prefix, suffix, aLen, bLen } = trimCommonEnds(oldLines, newLines)
  if (aLen === 0 && bLen === 0) return []
  if (oldLines.length <= 2 * context + 1 && newLines.length <= 2 * context + 1) return [diff]

  const trimmedSlice = (): DerivedDiff => {
    const preStart = Math.max(0, prefix - context)
    const oldEnd = oldLines.length - Math.max(0, suffix - context)
    const newEnd = newLines.length - Math.max(0, suffix - context)
    return {
      path: diff.path,
      oldText: oldLines.slice(preStart, oldEnd).join('\n'),
      newText: newLines.slice(preStart, newEnd).join('\n'),
    }
  }

  if (aLen === 0 || bLen === 0) return [trimmedSlice()]

  const maxD = Math.min(aLen + bLen, MAX_HUNK_MYERS_D)
  if (aLen + bLen > MAX_HUNK_MYERS_LINES || Math.abs(aLen - bLen) > maxD) {
    return [trimmedSlice()]
  }

  const offset = maxD + 1
  const v = new Int32Array(2 * maxD + 3).fill(-1)
  v[offset + 1] = 0
  const trace: Int32Array[] = []
  let finalD = -1

  outer: for (let d = 0; d <= maxD; d++) {
    const snap = new Int32Array(2 * d + 1).fill(-1)
    for (let k = -d; k <= d; k += 2) {
      const fromRight = k !== -d ? v[offset + k - 1]! : -1
      const fromDown = d === 0 || k !== d ? v[offset + k + 1]! : -1
      const candRight = fromRight >= 0 && fromRight < aLen ? fromRight + 1 : -1
      const candDown = fromDown >= 0 && fromDown - k <= bLen ? fromDown : -1
      let x = candDown >= candRight ? candDown : candRight
      if (x < 0) {
        v[offset + k] = -1
        continue
      }
      let y = x - k
      while (x < aLen && y < bLen && oldLines[prefix + x] === newLines[prefix + y]) {
        x++
        y++
      }
      v[offset + k] = x
      snap[k + d] = x
      if (x === aLen && y === bLen) {
        trace.push(snap)
        finalD = d
        break outer
      }
    }
    trace.push(snap)
  }

  if (finalD < 0) return [trimmedSlice()]

  // Backtrack Myers trace into ordered edit ops over the trimmed middle region
  type Op = { kind: 'eq' | 'del' | 'add'; line: string }
  const revOps: Op[] = []
  let x = aLen
  let y = bLen
  for (let d = finalD; d > 0; d--) {
    const k = x - y
    const prev = trace[d - 1]!
    const prevRight = k - 1 >= -(d - 1) && k - 1 <= d - 1 ? prev[(k - 1) + (d - 1)]! : -1
    const prevDown = k + 1 >= -(d - 1) && k + 1 <= d - 1 ? prev[(k + 1) + (d - 1)]! : -1
    const candRight = prevRight >= 0 && prevRight < aLen ? prevRight + 1 : -1
    const candDown = prevDown >= 0 && prevDown - k <= bLen ? prevDown : -1
    if (candDown >= candRight) {
      const prevX = prevDown
      const prevY = prevX - (k + 1)
      while (x > prevX && y > prevY + 1) {
        x--
        y--
        revOps.push({ kind: 'eq', line: oldLines[prefix + x]! })
      }
      revOps.push({ kind: 'add', line: newLines[prefix + prevY]! })
      x = prevX
      y = prevY
    } else {
      const prevX = prevRight
      const prevY = prevX - (k - 1)
      while (x > prevX + 1 && y > prevY) {
        x--
        y--
        revOps.push({ kind: 'eq', line: oldLines[prefix + x]! })
      }
      revOps.push({ kind: 'del', line: oldLines[prefix + prevX]! })
      x = prevX
      y = prevY
    }
  }
  while (x > 0 && y > 0) {
    x--
    y--
    revOps.push({ kind: 'eq', line: oldLines[prefix + x]! })
  }
  revOps.reverse()

  // Split ops into hunks whenever a run of > 2 * context equal lines separates two changes
  const hunks: DerivedDiff[] = []
  let curOld: string[] = oldLines.slice(Math.max(0, prefix - context), prefix)
  let curNew: string[] = curOld.slice()
  let eqRun: string[] = []

  for (const op of revOps) {
    if (op.kind === 'eq') {
      eqRun.push(op.line)
    } else {
      if (eqRun.length > 0) {
        if (eqRun.length > 2 * context) {
          const tail = eqRun.slice(0, context)
          curOld.push(...tail)
          curNew.push(...tail)
          hunks.push({ path: diff.path, oldText: curOld.join('\n'), newText: curNew.join('\n') })
          const lead = eqRun.slice(eqRun.length - context)
          curOld = lead.slice()
          curNew = lead.slice()
        } else {
          curOld.push(...eqRun)
          curNew.push(...eqRun)
        }
        eqRun = []
      }
      if (op.kind === 'del') curOld.push(op.line)
      else curNew.push(op.line)
    }
  }
  const trailing = oldLines.slice(oldLines.length - suffix, oldLines.length - suffix + Math.min(suffix, context))
  curOld.push(...trailing)
  curNew.push(...trailing)
  hunks.push({ path: diff.path, oldText: curOld.join('\n'), newText: curNew.join('\n') })
  return hunks
}

/**
 * Single canonical producer normalizer shared by DSH `projector.mjs`, Node adapters, and `web-bridge.ts`:
 * resolves toolKind, human title, file locations, and MCP server/tool once at the boundary.
 */
export interface CanonicalToolStart {
  toolKind: CoarseToolKind
  title?: string
  locations?: Array<{ path: string }>
  server?: string
  toolName?: string
  semantic: ToolSemantic
}

export function canonicalizeToolStart(
  tool: string,
  input?: unknown,
  opts: ClassifyOptions = {},
  locations?: ReadonlyArray<{ path: string }>,
): CanonicalToolStart {
  const semantic = classifyTool(tool, input, opts, locations)
  const paths = semantic.paths
  const locs = locations && locations.length > 0
    ? locations.map((l) => ({ path: l.path }))
    : paths.length > 0 ? paths.slice(0, 12).map((path) => ({ path })) : undefined
  const title = semantic.target ? semantic.target.slice(0, 120) : undefined
  return {
    toolKind: semantic.kind,
    ...(title !== undefined ? { title } : {}),
    ...(locs !== undefined ? { locations: locs } : {}),
    ...(semantic.mcp ? { server: semantic.mcp.server, toolName: semantic.mcp.tool } : {}),
    semantic,
  }
}

/** Todo / plan entries of a `TodoWrite`-style call (`todos:[{content,status}]`, Codex `plan:[{step,status}]`). */
export function deriveTodos(name: string, input: unknown): DerivedTodo[] {
  if (classifyTool(name, input).category !== 'todo') return []
  const args = toolArgs(input)
  const list = args?.todos ?? args?.plan ?? args?.items ?? args?.steps
  if (!Array.isArray(list)) return []
  const out: DerivedTodo[] = []
  for (const it of list) {
    if (!isObj(it)) continue
    const text = str(it.content) ?? str(it.step) ?? str(it.text) ?? str(it.title) ?? str(it.activeForm)
    if (text === undefined) continue
    const st = String(it.status ?? '').toLowerCase()
    out.push({ text: text.slice(0, 2000), status: st === 'completed' || st === 'done' ? 'done' : st === 'in_progress' || st === 'inprogress' || st === 'running' ? 'running' : 'pending' })
  }
  return out.slice(0, 200)
}

/** Group key and phrase for a run of consecutive tool calls: counts by action ("Read 3 files, ran 2 commands"). */
export type GroupAction = 'read' | 'edit' | 'command' | 'search' | 'web' | 'mcp' | 'agent' | 'plan' | 'other'
export function groupActionOf(sem: ToolSemantic): GroupAction {
  switch (sem.category) {
    case 'read': case 'list': return 'read'
    case 'write': case 'edit': case 'notebook': return 'edit'
    case 'shell': return sem.intent === 'read' || sem.intent === 'list' ? 'read' : sem.intent === 'search' ? 'search' : 'command'
    case 'search': case 'glob': return 'search'
    case 'web_fetch': case 'web_search': return 'web'
    case 'mcp': return 'mcp'
    case 'subagent': return 'agent'
    case 'todo': case 'plan': return 'plan'
    default: return 'other'
  }
}
export function countGroupActions(sems: ReadonlyArray<ToolSemantic>): Array<{ action: GroupAction; count: number; files: number }> {
  const order: GroupAction[] = []
  const map = new Map<GroupAction, { count: number; files: Set<string> }>()
  for (const s of sems) {
    const a = groupActionOf(s)
    let e = map.get(a)
    if (!e) { e = { count: 0, files: new Set() }; map.set(a, e); order.push(a) }
    e.count++
    for (const p of s.paths) e.files.add(p)
  }
  return order.map((action) => ({ action, count: map.get(action)!.count, files: map.get(action)!.files.size }))
}

// ── sub-agent calls (Codex collab.* / Claude Agent|Task / Antigravity invoke_subagent) ────────────────────────────────
export type SubagentAction = 'spawn' | 'wait' | 'send' | 'close' | 'list' | 'other'
export interface SubagentCall {
  action: SubagentAction
  /** What was delegated (spawn/send prompt), trimmed. */
  prompt?: string
  /** Role / subagent type label when provided by the caller (e.g. Role / subagent_type / TypeName). */
  role?: string
  /** Child ids this call names (Codex thread ids, Antigravity conversationIds, Claude agentIds). */
  receivers: string[]
}

const SUBAGENT_RECEIVER_ARRAY_KEYS = [
  'receivers', 'ids', 'agent_ids', 'agentIds', 'thread_ids', 'threadIds',
  'ConversationIds', 'conversationIds', 'subagent_ids', 'subagentIds',
  'receiver_thread_ids', 'receiverThreadIds', 'new_thread_ids', 'newThreadIds', 'children',
] as const

const SUBAGENT_RECEIVER_SINGLE_KEYS = [
  'child', 'child_id', 'childId', 'childSessionId', 'child_session_id',
  'Recipient', 'recipient', 'conversationId', 'conversation_id',
  'agent_id', 'agentId', 'thread_id', 'threadId',
  'subagent_id', 'subagentId', 'receiver_thread_id', 'receiverThreadId',
  'new_thread_id', 'newThreadId', 'target_id', 'targetId', 'id',
] as const

const NON_SUBAGENT_IDS = new Set(['true', 'false', 'null', 'undefined', 'running', 'completed', 'pending', 'failed', 'error', 'done', 'stopped', 'idle', 'active'])

function pushUniqueId(out: string[], raw: unknown, cap = 32): void {
  if (out.length >= cap) return
  const s = str(raw)
  if (s === undefined || s.length < 3 || s.length > 160) return
  if (s === '.' || s === '..' || s.includes('..') || s.includes('/') || s.includes('\\') || /[\x00-\x1f\x7f\s]/.test(s)) return
  if (NON_SUBAGENT_IDS.has(s.toLowerCase())) return
  if (!out.includes(s)) out.push(s)
}

/** Read a sub-agent tool call. `undefined` when the tool is not a sub-agent call. */
export function subagentCallOf(name: string, input?: unknown): SubagentCall | undefined {
  const sem = classifyTool(name, input)
  if (sem.category !== 'subagent') return undefined
  const args = toolArgs(input)
  const norm = name.toLowerCase().replace(/[^a-z0-9]/g, '')
  const raw = name.toLowerCase().replace(/^(?:collab|subagent)[._-]?/, '').replace(/[_.-]/g, '')
  let action: SubagentAction = 'other'
  if (norm === 'managesubagents') {
    const subAction = String(args?.Action ?? args?.action ?? '').toLowerCase()
    if (/^(?:kill|stop|close)/.test(subAction)) action = 'close'
    else if (subAction === 'list') action = 'list'
    else action = 'other'
  } else if (
    norm === 'task' || norm === 'agent' || norm === 'taskagent' || norm === 'subagent' ||
    norm === 'spawn' || norm === 'spawnagent' || norm === 'spawnsubagent' || norm === 'subagentspawn' ||
    norm === 'invokesubagent' || norm === 'runsubagent' || norm === 'callsubagent' || norm === 'browsersubagent' ||
    norm === 'delegate' || norm === 'delegatetask' || norm === 'agentask' || norm === 'agentdispatch' ||
    norm === 'resumeagent' || norm === 'collabspawnagent' || norm === 'collabspawn' || norm === 'collabresumeagent' ||
    raw.startsWith('spawn') || raw.startsWith('invoke') || raw.startsWith('delegate') || raw.startsWith('resume')
  ) {
    action = 'spawn'
  } else if (norm === 'wait' || norm === 'waitagent' || norm === 'subagentwait' || raw.startsWith('wait')) {
    action = 'wait'
  } else if (
    norm === 'sendinput' || norm === 'sendmessage' || norm === 'subagentprompt' || norm === 'subagentsend' ||
    raw.startsWith('send') || raw === 'followup' || raw === 'prompt'
  ) {
    action = 'send'
  } else if (norm === 'closeagent' || norm === 'subagentclose' || raw.startsWith('close') || raw.startsWith('stop') || raw.startsWith('kill')) {
    action = 'close'
  } else if (norm === 'subagentlist' || norm === 'listsubagents' || raw.startsWith('list')) {
    action = 'list'
  }

  const receivers: string[] = []
  if (args) {
    for (const k of SUBAGENT_RECEIVER_ARRAY_KEYS) {
      const v = args[k]
      if (Array.isArray(v)) for (const x of v) pushUniqueId(receivers, x)
    }
    for (const k of SUBAGENT_RECEIVER_SINGLE_KEYS) {
      pushUniqueId(receivers, args[k])
    }
  }
  const prompt = first(args, 'prompt', 'Prompt', 'message', 'Message', 'input', 'Input', 'description', 'Description', 'task', 'Task', 'TaskSummary')
  const role = first(args, 'Role', 'role', 'agent_role', 'agentRole', 'subagent_type', 'subagentType', 'nickname', 'agent_nickname', 'TypeName', 'typeName', 'TaskName', 'task_name', 'name')
  return {
    action,
    receivers,
    ...(prompt !== undefined ? { prompt: prompt.slice(0, 500) } : {}),
    ...(role !== undefined ? { role: role.slice(0, 120) } : {}),
  }
}

const OUTPUT_ID_SINGLE_KEYS = new Set([
  'conversationId', 'conversation_id', 'childSessionId', 'child_session_id',
  'subagentId', 'subagent_id', 'agentId', 'agent_id', 'threadId', 'thread_id',
  'receiver_thread_id', 'receiverThreadId', 'new_thread_id', 'newThreadId',
  'child', 'child_id', 'childId',
])

const OUTPUT_ID_ARRAY_KEYS = new Set([
  'conversationIds', 'ConversationIds', 'agentIds', 'agent_ids', 'threadIds', 'thread_ids',
  'receiver_thread_ids', 'receiverThreadIds', 'new_thread_ids', 'newThreadIds', 'receivers',
])

const OUTPUT_ID_TEXT_RE = /\b(?:conversationId|conversation_id|childSessionId|child_session_id|subagentId|subagent_id|agentId|agent_id|threadId|thread_id)\b\s*[:=]\s*["'`]?([A-Za-z0-9][A-Za-z0-9._:-]{4,127})["'`]?/gi
const OUTPUT_ID_TAG_RE = /<(?:agent_id|conversation_id|child_session_id|subagent_id|thread_id)>([A-Za-z0-9][A-Za-z0-9._:-]{4,127})<\/(?:agent_id|conversation_id|child_session_id|subagent_id|thread_id)>/gi

const GENERIC_STATUS_WRAPPERS = new Set([
  'result', 'data', 'response', 'payload', 'meta', 'state', 'status', 'info',
  'task', 'session', 'agent', 'subagent', 'output', 'summary', 'details',
  'item', 'tool', 'call', 'ok', 'success', 'message', 'error', 'body', 'value',
])

/**
 * Extract child sub-agent / conversation / thread IDs from a tool output payload
 * (structured JSON object, JSON string, or text with labeled IDs like `conversationId: ...` / `agentId: ...`).
 */
export function extractSubagentIdsFromOutput(output: unknown): string[] {
  const out: string[] = []
  const topLevelStatusKeys: string[] = []
  const walk = (v: unknown, depth: number): void => {
    if (depth > 3 || out.length >= 32 || v === null || v === undefined) return
    if (Array.isArray(v)) {
      for (const item of v) walk(item, depth + 1)
      return
    }
    if (!isObj(v)) return
    for (const [k, val] of Object.entries(v)) {
      if (OUTPUT_ID_SINGLE_KEYS.has(k)) {
        pushUniqueId(out, val)
      } else if (OUTPUT_ID_ARRAY_KEYS.has(k) && Array.isArray(val)) {
        for (const x of val) pushUniqueId(out, x)
      } else if ((k === 'agents_states' || k === 'statuses' || k === 'agents') && isObj(val)) {
        for (const id of Object.keys(val)) pushUniqueId(out, id)
      } else if (isObj(val) || Array.isArray(val)) {
        // Recognise Codex agents_states directly at top level: { "<threadId>": { status: ... } },
        // while never mistaking generic wrapper keys like `result`/`data`/`response` for subagent IDs.
        if (depth === 0 && isObj(val) && 'status' in val && typeof val.status === 'string' && !GENERIC_STATUS_WRAPPERS.has(k.toLowerCase())) {
          pushUniqueId(topLevelStatusKeys, k)
        }
        walk(val, depth + 1)
      }
    }
  }

  if (typeof output === 'string') {
    const trimmed = output.trim()
    if (trimmed === '') return out
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        walk(JSON.parse(trimmed), 0)
      } catch {
        // fall through to regex extraction
      }
    }
    for (const m of trimmed.matchAll(OUTPUT_ID_TEXT_RE)) pushUniqueId(out, m[1])
    for (const m of trimmed.matchAll(OUTPUT_ID_TAG_RE)) pushUniqueId(out, m[1])
    if (out.length === 0) for (const id of topLevelStatusKeys) pushUniqueId(out, id)
    return out
  }

  walk(output, 0)
  if (out.length === 0) for (const id of topLevelStatusKeys) pushUniqueId(out, id)
  return out
}

export type SubagentRunStatus = 'running' | 'done' | 'failed' | 'stopped'
/** "2 working · 1 done" style counts (T3 `summarizeSubagentStatuses`), as data so the UI can localise. */
export function countSubagentStatuses(statuses: ReadonlyArray<SubagentRunStatus>): Record<SubagentRunStatus, number> {
  const c: Record<SubagentRunStatus, number> = { running: 0, done: 0, failed: 0, stopped: 0 }
  for (const s of statuses) c[s]++
  return c
}

/** Codex `agents_states` result of a wait: `{threadId: {status, message}}` -> per-child status and last message. */
export function parseAgentStates(output: unknown): Array<{ id: string; status: SubagentRunStatus; message?: string }> {
  let v: unknown = output
  if (typeof v === 'string') { try { v = JSON.parse(v) } catch { return [] } }
  if (!isObj(v)) return []
  const out: Array<{ id: string; status: SubagentRunStatus; message?: string }> = []
  for (const [id, st] of Object.entries(v)) {
    const o = isObj(st) ? st : {}
    const raw = String(o.status ?? (typeof st === 'string' ? st : '')).toLowerCase()
    const status: SubagentRunStatus = /complete|done|finish|shutdown/.test(raw) ? 'done' : /fail|error|notfound/.test(raw) ? 'failed' : /interrupt|stop|cancel|closed/.test(raw) ? 'stopped' : 'running'
    const message = str(o.completed) ?? str(o.message) ?? str(o.result) ?? str(o.summary)
    out.push({ id, status, ...(message !== undefined ? { message: message.slice(0, 600) } : {}) })
  }
  return out
}

/** Human name for an engine sub-agent label: `/root/pwd_only` -> "Pwd Only" (T3 `formatSubagentDisplayTitle`). */
export function formatAgentName(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined
  const t = raw.replace(/^Subagent:\s*/i, '').trim()
  if (t === '') return undefined
  const m = /^\/root\/(?:[^/]+\/)*([^/]+)\/?$/u.exec(t)
  if (m === null) return t
  const name = m[1]!.replace(/[_-]+/gu, ' ').trim()
  return (name.charAt(0).toUpperCase() + name.slice(1)) || t
}
