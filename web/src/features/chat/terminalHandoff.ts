/**
 * Lossless Chat <-> Terminal session handoff command builder.
 * Generates shell-safe commands to resume any structured or ACP coding agent session directly inside
 * the device PTY terminal (`TerminalTab`) with the exact working directory and native session/thread id.
 */

export interface TerminalHandoffInput {
  /** Agent id (may be namespaced as `<deviceId>:<agentId>` or bare `claude`/`codex`/`opencode`/...). */
  agentId: string
  /** Native engine session/thread ref (e.g. Claude session UUID, Codex thread id, ACP sessionId). */
  engineRef?: string | null
  /** Session working directory. */
  cwd?: string | null
  /** Optional node-declared resume command template (supports `{{sessionId}}` placeholder). */
  resumeCommand?: string | null
  /** Optional display name used in the button label when rendering a profile-declared resume command. */
  agentName?: string | null
}

export interface TerminalHandoffSpec {
  /** Human-friendly short label for the button/tooltip. */
  label: string
  /** Shell command to send to the PTY (without trailing newline). */
  command: string
  /** Normalized bare agent id (e.g. `claude`, `codex`, `opencode`). */
  agent: string
}

/** POSIX single-quote shell escaping: safe against arbitrary spaces, `$`, backticks, quotes, and newlines. */
export function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`
}

/** Quote a working directory while preserving leading `~` / `~/` home expansion in POSIX shells. */
export function shellQuotePath(dir: string): string {
  if (dir === '~') return '"$HOME"'
  if (dir.startsWith('~/')) return `"$HOME"/${shellQuote(dir.slice(2))}`
  return shellQuote(dir)
}

export function normalizeAgentId(agentId: string): string {
  const tail = agentId.includes(':') ? agentId.split(':').pop() ?? agentId : agentId
  return tail.toLowerCase().trim()
}

/** Build the shell command to hand off a Chat session into the live device Terminal. */
export function buildResumeTerminalCommand(input: TerminalHandoffInput): TerminalHandoffSpec | null {
  const agent = normalizeAgentId(input.agentId)
  if (!agent || agent === 'dsh') return null
  const ref = input.engineRef?.trim() || undefined
  const cwd = input.cwd?.trim() || undefined

  const customResume = input.resumeCommand?.trim()
  if (customResume && !/[\r\n\0]/.test(customResume)) {
    const hasPlaceholder = customResume.includes('{{sessionId}}')
    let cliCmd: string
    if (hasPlaceholder) {
      if (ref) {
        cliCmd = customResume.replaceAll('{{sessionId}}', shellQuote(ref))
      } else {
        // Without a session id, drop the resume flag/placeholder and launch the base CLI binary.
        cliCmd = customResume.split(/\s+/)[0] || customResume
      }
    } else {
      cliCmd = customResume
    }
    const displayName = input.agentName?.trim() || agent
    const label = ref && hasPlaceholder ? `Resume in ${displayName}` : `Open ${displayName}`
    const command = cwd ? `cd ${shellQuotePath(cwd)} && ${cliCmd}` : cliCmd
    return { label, command, agent }
  }

  let cliCmd: string | null = null
  let label = ''

  switch (agent) {
    case 'zcode':
      cliCmd = ref ? `zcode --resume ${shellQuote(ref)}` : 'zcode'
      label = ref ? 'Resume in ZCode CLI' : 'Open ZCode CLI'
      break
    case 'claude':
    case 'claude-acp':
      cliCmd = ref ? `claude --resume ${shellQuote(ref)}` : 'claude'
      label = ref ? 'Resume in Claude CLI' : 'Open Claude CLI'
      break
    case 'codex':
    case 'codex-acp':
      cliCmd = ref ? `codex resume ${shellQuote(ref)}` : 'codex'
      label = ref ? 'Resume in Codex CLI' : 'Open Codex CLI'
      break
    case 'dsh-acp':
      cliCmd = 'dsh'
      label = 'Open DeepSeek Harness CLI'
      break
    case 'gemini':
      cliCmd = ref ? `gemini --resume ${shellQuote(ref)}` : 'gemini'
      label = ref ? 'Resume in Gemini CLI' : 'Open Gemini CLI'
      break
    case 'antigravity':
      cliCmd = ref ? `agy --conversation ${shellQuote(ref)}` : 'agy'
      label = ref ? 'Resume in Antigravity CLI' : 'Open Antigravity CLI'
      break
    case 'opencode':
    case 'opencode2':
    case 'mimo':
      cliCmd = ref ? `${agent} -s ${shellQuote(ref)}` : agent
      label = ref ? `Resume in ${agent}` : `Open ${agent}`
      break
    case 'codebuddy':
      cliCmd = ref ? `codebuddy --resume ${shellQuote(ref)}` : 'codebuddy'
      label = ref ? 'Resume in CodeBuddy' : 'Open CodeBuddy'
      break
    case 'grok':
      cliCmd = ref ? `grok --resume ${shellQuote(ref)}` : 'grok'
      label = ref ? 'Resume in Grok CLI' : 'Open Grok CLI'
      break
    case 'cursor':
      cliCmd = ref ? `cursor-agent --resume ${shellQuote(ref)}` : 'cursor-agent'
      label = ref ? 'Resume in Cursor Agent' : 'Open Cursor Agent'
      break
    case 'kimi':
      cliCmd = ref ? `kimi --session ${shellQuote(ref)}` : 'kimi'
      label = ref ? 'Resume in Kimi CLI' : 'Open Kimi CLI'
      break
    case 'copilot':
      cliCmd = ref ? `copilot --resume ${shellQuote(ref)}` : 'copilot'
      label = ref ? 'Resume in Copilot CLI' : 'Open Copilot CLI'
      break
    case 'qwen-code':
      cliCmd = ref ? `qwen --resume ${shellQuote(ref)}` : 'qwen'
      label = ref ? 'Resume in Qwen Code' : 'Open Qwen Code'
      break
    case 'goose':
      cliCmd = ref ? `goose session -r --name ${shellQuote(ref)}` : 'goose session'
      label = ref ? 'Resume in Goose' : 'Open Goose'
      break
    case 'kiro':
      cliCmd = 'kiro-cli chat'
      label = 'Open Kiro CLI'
      break
    case 'qoder':
      cliCmd = 'qodercli'
      label = 'Open Qoder CLI'
      break
    case 'minimax-code':
      cliCmd = 'mcode'
      label = 'Open MiniMax Code'
      break
    case 'mistral-vibe':
      cliCmd = 'vibe'
      label = 'Open Mistral Vibe'
      break
    case 'junie':
      cliCmd = 'junie'
      label = 'Open Junie'
      break
    case 'iflow':
      cliCmd = 'iflow'
      label = 'Open iFlow CLI'
      break
    case 'hermes':
    case 'cline':
    case 'devin':
    case 'droid':
    case 'omp':
    case 'auggie':
    case 'kilo':
      cliCmd = agent
      label = `Open ${agent}`
      break
    default:
      return null
  }

  const command = cwd ? `cd ${shellQuotePath(cwd)} && ${cliCmd}` : cliCmd
  return { label, command, agent }
}

export interface TerminalLoginSpec {
  /** Shell command to initiate CLI sign-in inside the device PTY (null when custom CLI has no known safe command). */
  command: string | null
  /** Short follow-up mode so UI can tailor instructions (`slash_login` = type `/login` after launch, `browser_oauth` = open printed auth URL). */
  mode: 'browser_oauth' | 'slash_login' | 'cli_prompt'
  /** Normalized agent id (e.g. `cursor`, `codebuddy`, `antigravity`, `claude`, `codex`). */
  agent: string
  /** Optional extra step text (e.g. `/login` for interactive CLIs). */
  followUp?: string
}

/** Build the CLI sign-in command for any built-in or custom agent to run inside the device's interactive PTY. */
export function buildLoginTerminalCommand(
  agentId: string,
  runtime?: string | null,
  loginHint?: string | null,
  loginCommand?: string | null,
): TerminalLoginSpec {
  const fromId = normalizeAgentId(agentId)
  const fromRt = runtime ? normalizeAgentId(runtime.startsWith('acp:') ? runtime.slice(4) : runtime) : ''
  const key = fromId || fromRt

  const declared = loginCommand?.trim()
  if (declared && !/[\r\n\0]/.test(declared)) {
    const mode: TerminalLoginSpec['mode'] = /--login|\blogin\b/i.test(declared) ? 'browser_oauth' : 'cli_prompt'
    return { agent: key || 'agent', command: declared, mode }
  }

  const resolve = (id: string): TerminalLoginSpec | null => {
    switch (id) {
      case 'zcode':
        return { agent: id, command: 'zcode login', mode: 'browser_oauth' }
      case 'claude':
      case 'claude-acp':
      case 'claude-code':
        return { agent: id, command: 'claude login', mode: 'browser_oauth' }
      case 'codex':
      case 'codex-acp':
        return { agent: id, command: 'codex login', mode: 'browser_oauth' }
      case 'dsh-acp':
        return { agent: id, command: 'dsh', mode: 'cli_prompt' }
      case 'antigravity':
        return { agent: id, command: 'agy acp --login', mode: 'browser_oauth' }
      case 'cursor':
        return { agent: id, command: 'cursor-agent login', mode: 'browser_oauth' }
      case 'codebuddy':
        return { agent: id, command: 'codebuddy', mode: 'slash_login', followUp: '/login' }
      case 'gemini':
        return { agent: id, command: 'gemini', mode: 'browser_oauth' }
      case 'opencode':
        return { agent: id, command: 'opencode auth login', mode: 'cli_prompt' }
      case 'opencode2':
        return { agent: id, command: 'opencode2 auth login', mode: 'cli_prompt' }
      case 'kimi':
        return { agent: id, command: 'kimi login', mode: 'browser_oauth' }
      case 'qwen-code':
        return { agent: id, command: 'qwen', mode: 'cli_prompt' }
      case 'goose':
        return { agent: id, command: 'goose configure', mode: 'cli_prompt' }
      case 'copilot':
        return { agent: id, command: 'copilot login', mode: 'browser_oauth' }
      case 'grok':
        return { agent: id, command: 'grok login', mode: 'cli_prompt' }
      case 'cline':
        return { agent: id, command: 'cline auth', mode: 'cli_prompt' }
      case 'kiro':
        return { agent: id, command: 'kiro-cli login', mode: 'browser_oauth' }
      case 'kilo':
        return { agent: id, command: 'kilo auth', mode: 'cli_prompt' }
      case 'mimo':
        return { agent: id, command: 'mimo auth login', mode: 'cli_prompt' }
      case 'devin':
        return { agent: id, command: 'devin login', mode: 'browser_oauth' }
      case 'droid':
        return { agent: id, command: 'droid login', mode: 'browser_oauth' }
      case 'omp':
        return { agent: id, command: 'omp login', mode: 'browser_oauth' }
      case 'auggie':
        return { agent: id, command: 'auggie login', mode: 'browser_oauth' }
      case 'qoder':
        return { agent: id, command: 'qodercli', mode: 'cli_prompt' }
      case 'minimax-code':
        return { agent: id, command: 'mcode', mode: 'cli_prompt' }
      case 'glm-cli':
        return { agent: id, command: 'glm-acp-agent --setup', mode: 'cli_prompt' }
      case 'mistral-vibe':
        return { agent: id, command: 'vibe', mode: 'cli_prompt' }
      case 'junie':
        return { agent: id, command: 'junie', mode: 'cli_prompt' }
      case 'iflow':
        return { agent: id, command: 'iflow', mode: 'cli_prompt' }
      default:
        return null
    }
  }

  const direct = resolve(fromId) ?? (fromRt ? resolve(fromRt) : null)
  if (direct) return direct

  // Custom ACP agents: extract a single backtick-quoted command from `loginHint` if present (never execute arbitrary prose).
  const backtick = loginHint ? /`([^`\r\n]{1,120})`/.exec(loginHint)?.[1]?.trim() : undefined
  return {
    agent: key || 'agent',
    command: backtick || null,
    mode: 'cli_prompt',
  }
}
