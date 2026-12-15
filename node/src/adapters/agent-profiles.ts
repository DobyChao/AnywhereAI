/**
 * Declarative multi-version agent profile & version-rule compatibility system.
 *
 * Enables two core workflows without recompiling AnywhereAI:
 *   1. Minor CLI adaptation: override built-in agent launch args, env, auth checks, modes,
 *      login/resume commands, or capabilities — optionally gated by `versionRules[].whenVersion`.
 *   2. Multi-version coexistence: declare additional side-by-side agent profiles (e.g.
 *      `antigravity-canary`, `claude-beta`, `cursor-nightly`) that inherit all built-in dialect
 *      hooks/parsers via `extends` while using a distinct binary path, env, or args.
 *
 * Config location precedence: explicit path > `AA_AGENT_PROFILES` env > `<AA_HOME|~/.anywhereai>/agent-profiles.json`.
 */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import type { AgentCapabilities, AgentModeDecl, AskMode } from '@anywhereai/protocol'
import { findExecutable } from './env.ts'
import type { AcpAgentSpec, AcpDialectHooks, AcpPermissionModes } from './acp-dialects.ts'

export const AGENT_PROFILES_FILENAME = 'agent-profiles.json'

export const RESERVED_PROFILE_IDS = new Set(['dsh', 'ds-bot', 'chief', 'super', 'zcode'])
export const STRUCTURED_EXTENDABLE_IDS = new Set(['claude', 'codex'])

const PROFILE_ID_RE = /^[a-z0-9][a-z0-9_-]{1,39}$/
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/
const INTERNAL_BOT_COMMAND_NAMES = new Set(['ds-bot'])

const VALID_FORK_VALUES = new Set(['native', 'snapshot', 'none'])
const VALID_ASK_MODES = new Set<AskMode>(['fork', 'snapshot', 'digest', 'readonly_resume'])
const VALID_MODEL_DISCOVERY = new Set(['initialize', 'command', 'session', 'none'])
const DEFAULT_TRANSIENT_AUTH_RE = /tls handshake timeout|timed?\s*out|econnrefused|econnreset|enotfound|eai_again|network\s+error|socket hang up|502\b|503\b|504\b/i

export interface ParsedCliVersion {
  readonly major: number
  readonly minor: number
  readonly patch: number
  readonly prerelease: readonly (string | number)[]
  readonly raw: string
}

export interface DeclarativeAuthCheck {
  /** Non-interactive CLI arguments executed to check sign-in status. */
  args: string[]
  /** Case-insensitive regex matching combined stdout+stderr when signed in. */
  signedInPattern?: string
  /** Case-insensitive regex matching combined stdout+stderr when signed out. */
  signedOutPattern?: string
  /** Case-insensitive regex matching transient network/timeout errors (forced to `'unknown'`). */
  transientErrorPattern?: string
  /** Environment variables whose non-empty value immediately counts as signed in. */
  envKeys?: string[]
  /** When true and `signedInPattern` is omitted, exit code 0 with non-empty output counts as `'yes'`. */
  exitZeroMeansSignedIn?: boolean
  /** Timeout in ms for running the auth probe (1_000..60_000). */
  timeoutMs?: number
}

export interface AgentCapabilityOverrides {
  fork?: 'native' | 'snapshot' | 'none'
  ask?: AskMode[]
  steer?: boolean
  resume?: boolean
  compact?: boolean
  planMode?: boolean
  commands?: boolean
  skills?: boolean
  imagePrompts?: boolean
  discover?: boolean
  contextUsage?: boolean
  terminalHandoff?: boolean
  nativeFs?: boolean
  nativeExec?: boolean
  nativeWeb?: boolean
  nativeBrowser?: boolean
  nativeSchedule?: boolean
  nativeReminder?: boolean
  nativeMonitor?: boolean
}

export interface DeclarativeFullAccessMode extends AgentModeDecl {
  wireModeId?: string
}

export interface AgentProfilePatch {
  command?: string
  commands?: string[]
  args?: string[]
  extraArgs?: string[]
  fullModeArgs?: string[]
  env?: Record<string, string>
  modelDiscovery?: 'initialize' | 'command' | 'session' | 'none'
  fallbackSessionDiscovery?: boolean
  modelListArgs?: string[]
  authCheck?: DeclarativeAuthCheck
  loginHint?: string
  loginCommand?: string
  resumeCommand?: string
  installHint?: string
  permissionModes?: AcpPermissionModes
  fullAccessMode?: DeclarativeFullAccessMode
  defaultModes?: AgentModeDecl[]
  withheldCommands?: string[]
  compactCommand?: string
  supportsResume?: boolean
  autoApproveInFullMode?: boolean
  clientCapabilities?: Record<string, unknown>
  capabilities?: AgentCapabilityOverrides
}

export interface AgentProfileVersionRule extends AgentProfilePatch {
  /** Version range expression, e.g. `">=1.5.25"`, `"<1.5.20"`, `"^2.0.0 || >=1.9.5"`, `"*"`. */
  whenVersion: string
}

export interface AgentProfileConfig extends AgentProfilePatch {
  /** Built-in agent id to override (e.g. `antigravity`, `claude`) or a new id for a coexisting version (e.g. `antigravity-canary`). */
  id: string
  /** Display name (required for brand-new standalone profiles; optional when overriding or extending a built-in). */
  name?: string
  /** Built-in agent id to inherit dialect/hooks/transport from (e.g. `antigravity`, `cursor`, `claude`, `codex`). */
  extends?: string
  /** Set `false` to keep the entry in JSON while disabling it. Defaults to `true`. */
  enabled?: boolean
  /** Ordered version-gated overrides evaluated against detected or runtime-reported CLI version. */
  versionRules?: AgentProfileVersionRule[]
}

export interface ResolvedStructuredProfile {
  readonly id: string
  readonly baseRuntime: 'claude' | 'codex'
  readonly name?: string
  readonly command?: string
  readonly env?: Record<string, string>
  readonly loginHint?: string
  readonly loginCommand?: string
  readonly resumeCommand?: string
  readonly defaultModes?: readonly AgentModeDecl[]
  readonly capabilityOverrides?: AgentCapabilityOverrides
  readonly profile: AgentProfileConfig
}

const isRec = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v)

function validationError(message: string): Error & { code: 'E_VALIDATION' } {
  return Object.assign(new Error(message), { code: 'E_VALIDATION' as const })
}

function baseExecutableName(rawCmd: string): string {
  const s = rawCmd.trim()
  if (!s) return ''
  const parts = s.split(/[\\/]+/).filter(Boolean)
  const base = (parts[parts.length - 1] ?? '').toLowerCase()
  return base.replace(/\.(exe|cmd|bat|com|sh|mjs|cjs)$/i, '')
}

/** True when a path points inside AnywhereAI's own bundled internal DSH runtime (never a user's standalone CLI). */
export function isBundledDshRuntimePath(rawPath: string): boolean {
  const norm = rawPath.trim().replace(/\\/g, '/').toLowerCase()
  if (!norm) return false
  if (norm.includes('/dsh-runtime/')) return true
  if (norm.includes('/runtime/node_modules/@deepseek-ai/dsh')) return true
  if (norm.includes('/runtime/node_modules/.bin/dsh')) return true
  if (norm.includes('/opt/anywhereai/') && (norm.endsWith('/host.mjs') || /\/dsh(\.(exe|cmd|bat|com|sh|mjs|cjs))?$/.test(norm))) {
    return true
  }
  if (norm.endsWith('/runtime/host.mjs') || norm.endsWith('/runtime/src/host.mjs')) return true
  return false
}

/** True when a command name, path, or symlink resolves to AnywhereAI's bundled internal DSH runtime. */
export function isBundledDshRuntimeCommand(rawCmd: string, env?: Readonly<Record<string, string>>): boolean {
  const cmd = rawCmd.trim()
  if (!cmd) return false
  if (INTERNAL_BOT_COMMAND_NAMES.has(baseExecutableName(cmd))) return true
  if (isBundledDshRuntimePath(cmd)) return true
  const expanded = cmd === '~'
    ? homedir()
    : (cmd.startsWith('~/') || cmd.startsWith('~\\'))
      ? join(homedir(), cmd.slice(2))
      : cmd
  const candidates: string[] = []
  if (isAbsolute(expanded) || /[\\/]/.test(expanded)) {
    candidates.push(expanded)
  } else {
    const found = findExecutable(expanded)
    if (found) candidates.push(found)
    const envPath = env ? Object.entries(env).find(([k]) => k.toUpperCase() === 'PATH')?.[1] : undefined
    if (envPath) {
      const foundInEnv = findExecutable(expanded, envPath, [])
      if (foundInEnv && !candidates.includes(foundInEnv)) candidates.push(foundInEnv)
    }
  }
  for (const cand of candidates) {
    if (INTERNAL_BOT_COMMAND_NAMES.has(baseExecutableName(cand)) || isBundledDshRuntimePath(cand)) return true
    try {
      const real = realpathSync(cand)
      if (INTERNAL_BOT_COMMAND_NAMES.has(baseExecutableName(real)) || isBundledDshRuntimePath(real)) return true
    } catch { /* missing or unreadable target */ }
  }
  return false
}

// ── CLI version parsing & range matching ────────────────────────────────────────────────────────────────────────

function parsePrerelease(raw: string | undefined): readonly (string | number)[] {
  if (!raw) return []
  return raw.split('.').filter(Boolean).map((part) => (/^\d+$/.test(part) ? Number.parseInt(part, 10) : part))
}

/** Extract a semver-like version tuple from arbitrary CLI `--version` output (e.g. `agy 1.5.25`, `2026.12.01-beta.2`, `v2.184`). */
export function parseCliVersion(raw: string | undefined): ParsedCliVersion | undefined {
  if (!raw || typeof raw !== 'string') return undefined
  const s = raw.trim()
  if (!s) return undefined

  const full = /(?:^|[^0-9.])v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?(?=$|[^0-9.])/.exec(s)
  if (full) {
    return {
      major: Number.parseInt(full[1]!, 10),
      minor: Number.parseInt(full[2]!, 10),
      patch: Number.parseInt(full[3]!, 10),
      prerelease: parsePrerelease(full[4]),
      raw: s,
    }
  }

  const twoPart = /(?:^|[^0-9.])v?(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?=$|[^0-9.])/.exec(s)
  if (twoPart) {
    return {
      major: Number.parseInt(twoPart[1]!, 10),
      minor: Number.parseInt(twoPart[2]!, 10),
      patch: 0,
      prerelease: parsePrerelease(twoPart[3]),
      raw: s,
    }
  }
  return undefined
}

/** Standard SemVer 2.0 ordering: returns negative if a < b, 0 if equal, positive if a > b. */
export function compareCliVersions(a: ParsedCliVersion, b: ParsedCliVersion): number {
  if (a.major !== b.major) return a.major - b.major
  if (a.minor !== b.minor) return a.minor - b.minor
  if (a.patch !== b.patch) return a.patch - b.patch

  const aPre = a.prerelease
  const bPre = b.prerelease
  if (aPre.length === 0 && bPre.length === 0) return 0
  if (aPre.length === 0) return 1
  if (bPre.length === 0) return -1

  const len = Math.max(aPre.length, bPre.length)
  for (let i = 0; i < len; i++) {
    const ai = aPre[i]
    const bi = bPre[i]
    if (ai === undefined) return -1
    if (bi === undefined) return 1
    if (ai === bi) continue
    if (typeof ai === 'number' && typeof bi === 'number') return ai - bi
    if (typeof ai === 'number') return -1
    if (typeof bi === 'number') return 1
    return ai < bi ? -1 : 1
  }
  return 0
}

interface ParsedComparator {
  op: '*' | '>=' | '<=' | '>' | '<' | '=' | '^' | '~'
  version?: ParsedCliVersion
  hasMinor?: boolean
  hasPatch?: boolean
}

const COMPARATOR_RE = /^(>=|<=|>|<|==|=|\^|~)?\s*v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

function parseComparatorToken(token: string): ParsedComparator | undefined {
  const t = token.trim()
  if (!t) return undefined
  if (t === '*' || t === 'x' || t === 'X') return { op: '*' }
  const m = COMPARATOR_RE.exec(t)
  if (!m) return undefined
  const rawOp = m[1] ?? '='
  const op: ParsedComparator['op'] = rawOp === '==' ? '=' : (rawOp as ParsedComparator['op'])
  const major = Number.parseInt(m[2]!, 10)
  const hasMinor = m[3] !== undefined
  const minor = hasMinor ? Number.parseInt(m[3]!, 10) : 0
  const hasPatch = m[4] !== undefined
  const patch = hasPatch ? Number.parseInt(m[4]!, 10) : 0
  return {
    op,
    version: { major, minor, patch, prerelease: parsePrerelease(m[5]), raw: t },
    hasMinor,
    hasPatch,
  }
}

function parseVersionRangeClauses(range: string): ParsedComparator[][] | undefined {
  const trimmed = range.trim()
  if (!trimmed || trimmed.length > 200) return undefined
  const orParts = trimmed.split('||')
  const clauses: ParsedComparator[][] = []
  for (const part of orParts) {
    const tokens = part.trim().split(/[\s,]+/).filter(Boolean)
    if (tokens.length === 0) return undefined
    const comps: ParsedComparator[] = []
    for (const tok of tokens) {
      const parsed = parseComparatorToken(tok)
      if (!parsed) return undefined
      comps.push(parsed)
    }
    clauses.push(comps)
  }
  return clauses.length > 0 ? clauses : undefined
}

/** Validate whether a `whenVersion` range string is syntactically valid. */
export function isValidVersionRange(range: string): boolean {
  return parseVersionRangeClauses(range) !== undefined
}

function matchesComparator(v: ParsedCliVersion, c: ParsedComparator): boolean {
  if (c.op === '*') return true
  const target = c.version!
  const cmp = compareCliVersions(v, target)
  switch (c.op) {
    case '>=':
      return cmp >= 0
    case '>':
      return cmp > 0
    case '<':
      return cmp < 0
    case '<=':
      if (!c.hasMinor && target.prerelease.length === 0) {
        const upper: ParsedCliVersion = { major: target.major + 1, minor: 0, patch: 0, prerelease: [], raw: '' }
        return compareCliVersions(v, upper) < 0
      }
      if (!c.hasPatch && target.prerelease.length === 0) {
        const upper: ParsedCliVersion = { major: target.major, minor: target.minor + 1, patch: 0, prerelease: [], raw: '' }
        return compareCliVersions(v, upper) < 0
      }
      return cmp <= 0
    case '=':
      if (!c.hasMinor && target.prerelease.length === 0) {
        return v.major === target.major
      }
      if (!c.hasPatch && target.prerelease.length === 0) {
        return v.major === target.major && v.minor === target.minor
      }
      return cmp === 0
    case '^': {
      if (cmp < 0) return false
      const upper: ParsedCliVersion = target.major > 0
        ? { major: target.major + 1, minor: 0, patch: 0, prerelease: [], raw: '' }
        : target.minor > 0
          ? { major: 0, minor: target.minor + 1, patch: 0, prerelease: [], raw: '' }
          : { major: 0, minor: 0, patch: target.patch + 1, prerelease: [], raw: '' }
      return compareCliVersions(v, upper) < 0
    }
    case '~': {
      if (cmp < 0) return false
      const upper: ParsedCliVersion = !c.hasMinor
        ? { major: target.major + 1, minor: 0, patch: 0, prerelease: [], raw: '' }
        : { major: target.major, minor: target.minor + 1, patch: 0, prerelease: [], raw: '' }
      return compareCliVersions(v, upper) < 0
    }
  }
}

/** Test whether a detected CLI version string satisfies a semver-like `whenVersion` range. */
export function matchesVersionRange(rawVersion: string | undefined, range: string): boolean {
  const clauses = parseVersionRangeClauses(range)
  if (!clauses) return false
  // Unconstrained wildcard clause matches even when version is unknown.
  if (clauses.some((clause) => clause.every((c) => c.op === '*'))) return true
  const parsed = parseCliVersion(rawVersion)
  if (!parsed) return false
  return clauses.some((clause) => clause.every((c) => matchesComparator(parsed, c)))
}

// ── Validation helpers ──────────────────────────────────────────────────────────────────────────────────────────

function validateStringArgList(raw: unknown, field: string, maxItems = 64): string[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw) || raw.length > maxItems) {
    throw validationError(`${field} must be an array of up to ${maxItems} strings`)
  }
  const out: string[] = []
  for (const item of raw) {
    if (typeof item !== 'string' || item.length > 1_024 || /[\r\n\0]/.test(item)) {
      throw validationError(`Invalid ACP argument entry in ${field}`)
    }
    out.push(item)
  }
  return out
}

function validateCommandString(raw: unknown, field: string): string {
  const cmd = typeof raw === 'string' ? raw.trim() : ''
  if (!cmd || cmd.length > 512 || cmd.startsWith('-') || /[\r\n\0]/.test(cmd)) {
    throw validationError(`${field} must be a valid binary name or path`)
  }
  return cmd
}

function validateEnvMap(raw: unknown, field = 'env'): Record<string, string> | undefined {
  if (raw === undefined) return undefined
  if (!isRec(raw)) throw validationError(`${field} must be an object`)
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw)) {
    if (!ENV_KEY_RE.test(k) || typeof v !== 'string' || v.length > 4_096 || /[\0]/.test(v)) {
      throw validationError(`Invalid env variable: ${k}`)
    }
    out[k] = v
  }
  return Object.keys(out).length > 0 ? out : undefined
}

function validateRegexPattern(raw: unknown, field: string): string | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 256 || /[\r\n\0]/.test(raw)) {
    throw validationError(`${field} must be a non-empty regex string (<= 256 chars)`)
  }
  try {
    // Compile once during validation to fail fast on malformed patterns.
    void new RegExp(raw, 'i')
  } catch (err) {
    throw validationError(`Invalid regex in ${field}: ${err instanceof Error ? err.message : String(err)}`)
  }
  return raw
}

function validateOptionalShortText(raw: unknown, field: string, maxLen: number): string | undefined {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string') throw validationError(`${field} must be a string`)
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  if (/[\r\n\0]/.test(trimmed)) throw validationError(`${field} must not contain control characters`)
  return trimmed.slice(0, maxLen)
}

function validateAuthCheck(raw: unknown): DeclarativeAuthCheck | undefined {
  if (raw === undefined) return undefined
  if (!isRec(raw)) throw validationError('authCheck must be an object')
  const args = validateStringArgList(raw['args'], 'authCheck.args', 32)
  if (!args || args.length === 0) {
    throw validationError('authCheck.args must be a non-empty string array')
  }
  const signedInPattern = validateRegexPattern(raw['signedInPattern'], 'authCheck.signedInPattern')
  const signedOutPattern = validateRegexPattern(raw['signedOutPattern'], 'authCheck.signedOutPattern')
  const transientErrorPattern = validateRegexPattern(raw['transientErrorPattern'], 'authCheck.transientErrorPattern')
  let envKeys: string[] | undefined
  if (raw['envKeys'] !== undefined) {
    if (!Array.isArray(raw['envKeys']) || raw['envKeys'].length > 16) {
      throw validationError('authCheck.envKeys must be an array of up to 16 env var names')
    }
    envKeys = []
    for (const k of raw['envKeys']) {
      if (typeof k !== 'string' || !ENV_KEY_RE.test(k)) {
        throw validationError(`Invalid env key in authCheck.envKeys: ${String(k)}`)
      }
      envKeys.push(k)
    }
  }
  let exitZeroMeansSignedIn: boolean | undefined
  if (raw['exitZeroMeansSignedIn'] !== undefined) {
    if (typeof raw['exitZeroMeansSignedIn'] !== 'boolean') {
      throw validationError('authCheck.exitZeroMeansSignedIn must be a boolean')
    }
    exitZeroMeansSignedIn = raw['exitZeroMeansSignedIn']
  }
  let timeoutMs: number | undefined
  if (raw['timeoutMs'] !== undefined) {
    if (typeof raw['timeoutMs'] !== 'number' || !Number.isFinite(raw['timeoutMs']) || raw['timeoutMs'] < 1_000 || raw['timeoutMs'] > 60_000) {
      throw validationError('authCheck.timeoutMs must be a number between 1000 and 60000')
    }
    timeoutMs = Math.round(raw['timeoutMs'])
  }
  return {
    args,
    ...(signedInPattern ? { signedInPattern } : {}),
    ...(signedOutPattern ? { signedOutPattern } : {}),
    ...(transientErrorPattern ? { transientErrorPattern } : {}),
    ...(envKeys && envKeys.length > 0 ? { envKeys } : {}),
    ...(exitZeroMeansSignedIn !== undefined ? { exitZeroMeansSignedIn } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  }
}

function validateModeDecl(raw: unknown, field: string): AgentModeDecl {
  if (!isRec(raw)) throw validationError(`${field} entry must be an object`)
  const id = validateOptionalShortText(raw['id'], `${field}.id`, 120)
  const label = validateOptionalShortText(raw['label'], `${field}.label`, 200)
  if (!id || !label) throw validationError(`${field} entry requires non-empty id and label`)
  const description = validateOptionalShortText(raw['description'], `${field}.description`, 500)
  return { id, label, ...(description ? { description } : {}) }
}

function validatePermissionModes(raw: unknown): AcpPermissionModes | undefined {
  if (raw === undefined) return undefined
  if (!isRec(raw)) throw validationError('permissionModes must be an object')
  const read = validateOptionalShortText(raw['read'], 'permissionModes.read', 120)
  const write = validateOptionalShortText(raw['write'], 'permissionModes.write', 120)
  const full = validateOptionalShortText(raw['full'], 'permissionModes.full', 120)
  const configId = validateOptionalShortText(raw['configId'], 'permissionModes.configId', 120)
  let fullAtLaunch: boolean | undefined
  if (raw['fullAtLaunch'] !== undefined) {
    if (typeof raw['fullAtLaunch'] !== 'boolean') throw validationError('permissionModes.fullAtLaunch must be a boolean')
    fullAtLaunch = raw['fullAtLaunch']
  }
  return {
    ...(read ? { read } : {}),
    ...(write ? { write } : {}),
    ...(full ? { full } : {}),
    ...(fullAtLaunch !== undefined ? { fullAtLaunch } : {}),
    ...(configId ? { configId } : {}),
  }
}

function validateCapabilitiesOverride(raw: unknown): AgentCapabilityOverrides | undefined {
  if (raw === undefined) return undefined
  if (!isRec(raw)) throw validationError('capabilities must be an object')
  const out: AgentCapabilityOverrides = {}
  if (raw['fork'] !== undefined) {
    if (typeof raw['fork'] !== 'string' || !VALID_FORK_VALUES.has(raw['fork'])) {
      throw validationError('capabilities.fork must be native, snapshot, or none')
    }
    out.fork = raw['fork'] as 'native' | 'snapshot' | 'none'
  }
  if (raw['ask'] !== undefined) {
    if (!Array.isArray(raw['ask']) || raw['ask'].length > 8) {
      throw validationError('capabilities.ask must be an array of ask modes')
    }
    const modes: AskMode[] = []
    for (const item of raw['ask']) {
      if (typeof item !== 'string' || !VALID_ASK_MODES.has(item as AskMode)) {
        throw validationError(`Invalid ask mode in capabilities.ask: ${String(item)}`)
      }
      if (!modes.includes(item as AskMode)) modes.push(item as AskMode)
    }
    out.ask = modes
  }
  const boolKeys = [
    'steer',
    'resume',
    'compact',
    'planMode',
    'commands',
    'skills',
    'imagePrompts',
    'discover',
    'contextUsage',
    'terminalHandoff',
    'nativeFs',
    'nativeExec',
    'nativeWeb',
    'nativeBrowser',
    'nativeSchedule',
    'nativeReminder',
    'nativeMonitor',
  ] as const
  for (const key of boolKeys) {
    if (raw[key] !== undefined) {
      if (typeof raw[key] !== 'boolean') throw validationError(`capabilities.${key} must be a boolean`)
      out[key] = raw[key] as boolean
    }
  }
  return Object.keys(out).length > 0 ? out : undefined
}

/** Validate the shared declarative patch fields usable in both profiles and versionRules (and extended custom ACP entries). */
export function validateAgentProfilePatch(raw: Record<string, unknown>, inheritedEnv?: Readonly<Record<string, string>>): AgentProfilePatch {
  const out: AgentProfilePatch = {}
  const env = validateEnvMap(raw['env'])
  const effectiveEnv = env ? { ...(inheritedEnv ?? {}), ...env } : inheritedEnv
  if (env) out.env = env

  if (raw['command'] !== undefined) {
    const cmd = validateCommandString(raw['command'], 'command')
    if (isBundledDshRuntimeCommand(cmd, effectiveEnv)) {
      throw validationError('Built-in DSH runtime cannot be referenced in an agent profile')
    }
    out.command = cmd
  }
  if (raw['commands'] !== undefined) {
    if (!Array.isArray(raw['commands']) || raw['commands'].length === 0 || raw['commands'].length > 16) {
      throw validationError('commands must be a non-empty array of up to 16 binary names/paths')
    }
    const cmds = raw['commands'].map((c, idx) => {
      const cmd = validateCommandString(c, `commands[${idx}]`)
      if (isBundledDshRuntimeCommand(cmd, effectiveEnv)) {
        throw validationError('Built-in DSH runtime cannot be referenced in an agent profile')
      }
      return cmd
    })
    out.commands = cmds
  }

  const args = validateStringArgList(raw['args'], 'args', 64)
  if (args !== undefined) out.args = args
  const extraArgs = validateStringArgList(raw['extraArgs'], 'extraArgs', 64)
  if (extraArgs !== undefined) out.extraArgs = extraArgs
  const fullModeArgs = validateStringArgList(raw['fullModeArgs'], 'fullModeArgs', 32)
  if (fullModeArgs !== undefined) out.fullModeArgs = fullModeArgs

  if (raw['modelDiscovery'] !== undefined) {
    if (typeof raw['modelDiscovery'] !== 'string' || !VALID_MODEL_DISCOVERY.has(raw['modelDiscovery'])) {
      throw validationError('modelDiscovery must be initialize, command, session, or none')
    }
    out.modelDiscovery = raw['modelDiscovery'] as AgentProfilePatch['modelDiscovery']
  }
  if (raw['fallbackSessionDiscovery'] !== undefined) {
    if (typeof raw['fallbackSessionDiscovery'] !== 'boolean') {
      throw validationError('fallbackSessionDiscovery must be a boolean')
    }
    out.fallbackSessionDiscovery = raw['fallbackSessionDiscovery']
  }
  const modelListArgs = validateStringArgList(raw['modelListArgs'], 'modelListArgs', 32)
  if (modelListArgs !== undefined) out.modelListArgs = modelListArgs

  const authCheck = validateAuthCheck(raw['authCheck'])
  if (authCheck) out.authCheck = authCheck

  const loginHint = validateOptionalShortText(raw['loginHint'], 'loginHint', 300)
  if (loginHint) out.loginHint = loginHint
  const loginCommand = validateOptionalShortText(raw['loginCommand'], 'loginCommand', 500)
  if (loginCommand) out.loginCommand = loginCommand
  const resumeCommand = validateOptionalShortText(raw['resumeCommand'], 'resumeCommand', 500)
  if (resumeCommand) out.resumeCommand = resumeCommand
  const installHint = validateOptionalShortText(raw['installHint'], 'installHint', 300)
  if (installHint) out.installHint = installHint

  const permissionModes = validatePermissionModes(raw['permissionModes'])
  if (permissionModes) out.permissionModes = permissionModes

  if (raw['fullAccessMode'] !== undefined) {
    if (!isRec(raw['fullAccessMode'])) throw validationError('fullAccessMode must be an object')
    const baseMode = validateModeDecl(raw['fullAccessMode'], 'fullAccessMode')
    const wireModeId = validateOptionalShortText(raw['fullAccessMode']['wireModeId'], 'fullAccessMode.wireModeId', 120)
    out.fullAccessMode = { ...baseMode, ...(wireModeId ? { wireModeId } : {}) }
  }

  if (raw['defaultModes'] !== undefined) {
    if (!Array.isArray(raw['defaultModes']) || raw['defaultModes'].length > 32) {
      throw validationError('defaultModes must be an array of up to 32 mode declarations')
    }
    out.defaultModes = raw['defaultModes'].map((m) => validateModeDecl(m, 'defaultModes'))
  }

  const withheldCommands = validateStringArgList(raw['withheldCommands'], 'withheldCommands', 64)
  if (withheldCommands !== undefined) out.withheldCommands = withheldCommands

  const compactCommand = validateOptionalShortText(raw['compactCommand'], 'compactCommand', 120)
  if (compactCommand) out.compactCommand = compactCommand

  if (raw['supportsResume'] !== undefined) {
    if (typeof raw['supportsResume'] !== 'boolean') throw validationError('supportsResume must be a boolean')
    out.supportsResume = raw['supportsResume']
  }
  if (raw['autoApproveInFullMode'] !== undefined) {
    if (typeof raw['autoApproveInFullMode'] !== 'boolean') throw validationError('autoApproveInFullMode must be a boolean')
    out.autoApproveInFullMode = raw['autoApproveInFullMode']
  }

  if (raw['clientCapabilities'] !== undefined) {
    if (!isRec(raw['clientCapabilities'])) throw validationError('clientCapabilities must be an object')
    out.clientCapabilities = { ...raw['clientCapabilities'] }
  }

  const capabilities = validateCapabilitiesOverride(raw['capabilities'])
  if (capabilities) out.capabilities = capabilities

  return out
}

export function validateVersionRules(raw: unknown, inheritedEnv?: Readonly<Record<string, string>>): AgentProfileVersionRule[] | undefined {
  if (raw === undefined) return undefined
  if (!Array.isArray(raw) || raw.length > 32) {
    throw validationError('versionRules must be an array of up to 32 rules')
  }
  const rules: AgentProfileVersionRule[] = []
  for (const item of raw) {
    if (!isRec(item)) throw validationError('Each versionRules entry must be an object')
    const whenVersion = typeof item['whenVersion'] === 'string' ? item['whenVersion'].trim() : ''
    if (!whenVersion || !isValidVersionRange(whenVersion)) {
      throw validationError(`Invalid whenVersion range: ${whenVersion || '(empty)'}`)
    }
    const patch = validateAgentProfilePatch(item, inheritedEnv)
    rules.push({ whenVersion, ...patch })
  }
  return rules.length > 0 ? rules : undefined
}

/** Validate a single profile entry from `agent-profiles.json`. */
export function validateAgentProfile(
  raw: unknown,
  knownBaseIds?: ReadonlySet<string>,
): AgentProfileConfig {
  if (!isRec(raw)) throw validationError('Agent profile entry must be an object')
  const id = typeof raw['id'] === 'string' ? raw['id'].trim().toLowerCase() : ''
  if (!PROFILE_ID_RE.test(id) || RESERVED_PROFILE_IDS.has(id)) {
    throw validationError(`Invalid or reserved profile id: ${id || '(empty)'}`)
  }

  let enabled: boolean | undefined
  if (raw['enabled'] !== undefined) {
    if (typeof raw['enabled'] !== 'boolean') throw validationError('enabled must be a boolean')
    enabled = raw['enabled']
  }

  let extendsId: string | undefined
  if (raw['extends'] !== undefined) {
    const ext = typeof raw['extends'] === 'string' ? raw['extends'].trim().toLowerCase() : ''
    if (!PROFILE_ID_RE.test(ext) || RESERVED_PROFILE_IDS.has(ext)) {
      throw validationError(`Invalid or reserved extends target: ${ext || '(empty)'}`)
    }
    if (knownBaseIds && !knownBaseIds.has(ext)) {
      throw validationError(`Unknown extends target: ${ext}`)
    }
    extendsId = ext
  }

  const name = validateOptionalShortText(raw['name'], 'name', 80)
  const patch = validateAgentProfilePatch(raw)
  const versionRules = validateVersionRules(raw['versionRules'], patch.env)

  const isBuiltInOverride = knownBaseIds ? knownBaseIds.has(id) : false
  if (!isBuiltInOverride && !extendsId) {
    if (!name) throw validationError(`Standalone profile '${id}' requires a display name`)
    if (!patch.command && (!patch.commands || patch.commands.length === 0)) {
      throw validationError(`Standalone profile '${id}' requires a command or extends`)
    }
  }

  return {
    id,
    ...(name ? { name } : {}),
    ...(extendsId ? { extends: extendsId } : {}),
    ...(enabled !== undefined ? { enabled } : {}),
    ...patch,
    ...(versionRules ? { versionRules } : {}),
  }
}

// ── File resolution & mtime-cached loading ──────────────────────────────────────────────────────────────────────

/** Resolve the path to `agent-profiles.json`: explicit path > `AA_AGENT_PROFILES` > `<aaHomeDir|AA_HOME|~/.anywhereai>/agent-profiles.json`. */
export function resolveAgentProfilesPath(opts: {
  filePath?: string
  aaHomeDir?: string
  homeDir?: string
  env?: NodeJS.ProcessEnv
} = {}): string {
  if (opts.filePath?.trim()) return opts.filePath.trim()
  const env = opts.env ?? process.env
  const fromEnv = env['AA_AGENT_PROFILES']?.trim()
  if (fromEnv) return fromEnv
  const aaHome = opts.aaHomeDir?.trim()
    || env['AA_HOME']?.trim()
    || join(opts.homeDir ?? homedir(), '.anywhereai')
  return join(aaHome, AGENT_PROFILES_FILENAME)
}

interface ProfilesCacheEntry {
  mtimeMs: number
  size: number
  profiles: readonly AgentProfileConfig[]
}

const profilesCache = new Map<string, ProfilesCacheEntry>()

/** Clear the mtime cache (primarily for tests). */
export function clearAgentProfilesCache(): void {
  profilesCache.clear()
}

/**
 * Load and validate `agent-profiles.json` safely with mtime caching.
 * Missing files return `[]`; malformed files or individual invalid entries warn via `onWarn` and never crash startup.
 */
export function loadAgentProfilesFile(opts: {
  filePath?: string
  aaHomeDir?: string
  homeDir?: string
  env?: NodeJS.ProcessEnv
  knownBaseIds?: ReadonlySet<string>
  includeDisabled?: boolean
  onWarn?: (message: string) => void
} = {}): AgentProfileConfig[] {
  const path = resolveAgentProfilesPath(opts)
  if (!existsSync(path)) {
    profilesCache.delete(path)
    return []
  }

  let st: { mtimeMs: number; size: number }
  try {
    st = statSync(path)
  } catch (err) {
    opts.onWarn?.(`Could not stat agent profiles at ${path}: ${err instanceof Error ? err.message : String(err)}`)
    return []
  }

  const cacheKey = `${path}|${opts.includeDisabled ? 'all' : 'enabled'}`
  const cached = profilesCache.get(cacheKey)
  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    return [...cached.profiles]
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch (err) {
    opts.onWarn?.(`Invalid JSON in agent profiles (${path}): ${err instanceof Error ? err.message : String(err)}`)
    return []
  }

  const rawList: unknown[] = Array.isArray(parsed)
    ? parsed
    : isRec(parsed) && Array.isArray(parsed['profiles'])
      ? parsed['profiles']
      : []
  if (!Array.isArray(parsed) && !(isRec(parsed) && Array.isArray(parsed['profiles']))) {
    opts.onWarn?.(`Agent profiles (${path}) must be a JSON array or {"profiles": [...]}`)
    return []
  }

  const out: AgentProfileConfig[] = []
  const seen = new Set<string>()
  for (let i = 0; i < rawList.length; i++) {
    try {
      const entry = validateAgentProfile(rawList[i], opts.knownBaseIds)
      if (!opts.includeDisabled && entry.enabled === false) continue
      if (seen.has(entry.id)) {
        opts.onWarn?.(`Duplicate agent profile id '${entry.id}' in ${path}; keeping first entry`)
        continue
      }
      seen.add(entry.id)
      out.push(entry)
    } catch (err) {
      opts.onWarn?.(`Skipping invalid agent profile #${i} in ${path}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  profilesCache.set(cacheKey, { mtimeMs: st.mtimeMs, size: st.size, profiles: out })
  return [...out]
}

// ── Runtime application helpers ─────────────────────────────────────────────────────────────────────────────────

function stripAnsiSimple(text: string): string {
  const withoutAnsi = text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
  return withoutAnsi
    .split('\n')
    .map((line) => {
      const cr = line.lastIndexOf('\r')
      return cr >= 0 ? line.slice(cr + 1) : line
    })
    .join('\n')
}

/** Compile a declarative `authCheck` entry into an `AcpAgentSpec.parseAuthStatus` function. */
export function buildDeclarativeAuthParser(
  check: DeclarativeAuthCheck,
): (res: { code: number | null; stdout: string; stderr: string; env?: NodeJS.ProcessEnv }) => 'yes' | 'no' | 'unknown' {
  const signedInRe = check.signedInPattern ? new RegExp(check.signedInPattern, 'i') : undefined
  const signedOutRe = check.signedOutPattern ? new RegExp(check.signedOutPattern, 'i') : undefined
  const transientRe = check.transientErrorPattern ? new RegExp(check.transientErrorPattern, 'i') : DEFAULT_TRANSIENT_AUTH_RE
  const envKeys = check.envKeys ?? []

  return (res) => {
    for (const key of envKeys) {
      if (res.env?.[key]?.trim()) return 'yes'
    }
    const cleanOut = stripAnsiSimple(res.stdout).trim()
    const cleanErr = stripAnsiSimple(res.stderr).trim()
    const combined = `${cleanOut}\n${cleanErr}`.trim()
    if (signedOutRe && combined && signedOutRe.test(combined)) return 'no'
    if (res.code !== 0 && combined && transientRe.test(combined)) return 'unknown'
    if (signedInRe && combined && signedInRe.test(combined)) return 'yes'
    if (check.exitZeroMeansSignedIn && res.code === 0 && combined.length > 0) return 'yes'
    return 'unknown'
  }
}

/** Apply declarative capability overrides cleanly onto base `AgentCapabilities`. */
export function mergeAgentCapabilities(
  base: AgentCapabilities,
  overrides?: AgentCapabilityOverrides,
): AgentCapabilities {
  if (!overrides) return base
  const next: AgentCapabilities = { ...base, ask: [...base.ask] }
  if (overrides.fork !== undefined) next.fork = overrides.fork
  if (overrides.ask !== undefined) {
    next.ask = [...overrides.ask]
  } else if (overrides.fork !== undefined) {
    if (overrides.fork === 'none') {
      next.ask = next.ask.filter((m) => m !== 'fork')
    } else if (overrides.fork === 'native') {
      if (!next.ask.includes('fork')) next.ask = ['fork', ...next.ask]
    } else if (overrides.fork === 'snapshot') {
      next.ask = next.ask.filter((m) => m !== 'fork')
      if (!next.ask.includes('snapshot')) next.ask = ['snapshot', ...next.ask]
    }
  }
  if (overrides.steer !== undefined) next.steer = overrides.steer
  if (overrides.resume !== undefined) next.resume = overrides.resume
  if (overrides.compact !== undefined) next.compact = overrides.compact
  if (overrides.planMode !== undefined) next.planMode = overrides.planMode
  if (overrides.commands !== undefined) next.commands = overrides.commands
  if (overrides.skills !== undefined) next.skills = overrides.skills
  if (overrides.imagePrompts !== undefined) next.imagePrompts = overrides.imagePrompts
  if (overrides.discover !== undefined) next.discover = overrides.discover
  if (overrides.contextUsage !== undefined) next.contextUsage = overrides.contextUsage
  if (overrides.terminalHandoff !== undefined) next.terminalHandoff = overrides.terminalHandoff
  if (overrides.nativeFs !== undefined) next.nativeFs = overrides.nativeFs
  if (overrides.nativeExec !== undefined) next.nativeExec = overrides.nativeExec
  if (overrides.nativeWeb !== undefined) next.nativeWeb = overrides.nativeWeb
  if (overrides.nativeBrowser !== undefined) next.nativeBrowser = overrides.nativeBrowser
  if (overrides.nativeSchedule !== undefined) next.nativeSchedule = overrides.nativeSchedule
  if (overrides.nativeReminder !== undefined) next.nativeReminder = overrides.nativeReminder
  if (overrides.nativeMonitor !== undefined) next.nativeMonitor = overrides.nativeMonitor
  return next
}

function mergeCapabilityOverrides(
  base?: AgentCapabilityOverrides,
  patch?: AgentCapabilityOverrides,
): AgentCapabilityOverrides | undefined {
  if (!base && !patch) return undefined
  return {
    ...(base ?? {}),
    ...(patch ?? {}),
    ...(patch?.ask ? { ask: [...patch.ask] } : base?.ask ? { ask: [...base.ask] } : {}),
  }
}

function mergeClientCapabilities(
  base?: Record<string, unknown>,
  patch?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (!base && !patch) return undefined
  if (!base) return { ...patch }
  if (!patch) return { ...base }
  const merged: Record<string, unknown> = { ...base, ...patch }
  if (isRec(base['_meta']) && isRec(patch['_meta'])) {
    merged['_meta'] = { ...base['_meta'], ...patch['_meta'] }
  }
  return merged
}

function mergeDialectHooks(base: AcpDialectHooks | undefined, patch: AgentProfilePatch): AcpDialectHooks | undefined {
  const hasDialectOverride =
    patch.permissionModes !== undefined
    || patch.fullAccessMode !== undefined
    || patch.defaultModes !== undefined
    || patch.withheldCommands !== undefined
    || patch.compactCommand !== undefined
    || patch.supportsResume !== undefined
    || patch.autoApproveInFullMode !== undefined
    || patch.clientCapabilities !== undefined
  if (!hasDialectOverride) return base

  const mergedPerm = patch.permissionModes
    ? { ...(base?.permissionModes ?? {}), ...patch.permissionModes }
    : base?.permissionModes
  const mergedClientCaps = mergeClientCapabilities(base?.clientCapabilities, patch.clientCapabilities)

  return {
    ...(base ?? {}),
    ...(mergedPerm ? { permissionModes: mergedPerm } : {}),
    ...(patch.fullAccessMode ? { fullAccessMode: { ...patch.fullAccessMode } } : {}),
    ...(patch.defaultModes ? { defaultModes: patch.defaultModes.map((m) => ({ ...m })) } : {}),
    ...(patch.withheldCommands ? { withheldCommands: [...patch.withheldCommands] } : {}),
    ...(patch.compactCommand ? { compactCommand: patch.compactCommand } : {}),
    ...(patch.supportsResume !== undefined ? { supportsResume: patch.supportsResume } : {}),
    ...(patch.autoApproveInFullMode !== undefined ? { autoApproveInFullMode: patch.autoApproveInFullMode } : {}),
    ...(mergedClientCaps ? { clientCapabilities: mergedClientCaps } : {}),
  }
}

/** Layer a single declarative patch onto an `AcpAgentSpec`, preserving inherited dialect hooks, parsers, and cleanup routines. */
export function applyPatchToAcpSpec(
  base: AcpAgentSpec,
  patch: AgentProfilePatch,
  meta?: {
    id?: string
    name?: string
    custom?: boolean
    extendsId?: string
    versionRules?: readonly AgentProfileVersionRule[]
  },
): AcpAgentSpec {
  const command = patch.command ?? patch.commands?.[0] ?? base.command
  const commands = patch.commands
    ? [...patch.commands]
    : patch.command
      ? [patch.command]
      : base.commands
  const baseArgsFn = base.args
  const argsFn: AcpAgentSpec['args'] = (
    patch.args !== undefined || (patch.extraArgs && patch.extraArgs.length > 0) || (patch.fullModeArgs && patch.fullModeArgs.length > 0)
  )
    ? (opts) => {
        const core = patch.args !== undefined ? [...patch.args] : [...baseArgsFn(opts)]
        if (patch.extraArgs && patch.extraArgs.length > 0) core.push(...patch.extraArgs)
        if (opts.mode === 'full' && patch.fullModeArgs && patch.fullModeArgs.length > 0) core.push(...patch.fullModeArgs)
        return core
      }
    : baseArgsFn

  const env = base.env || patch.env ? { ...(base.env ?? {}), ...(patch.env ?? {}) } : undefined
  const dialect = mergeDialectHooks(base.dialect, patch)
  const capabilityOverrides = mergeCapabilityOverrides(base.capabilityOverrides, patch.capabilities)
  const nextRules = meta?.versionRules !== undefined ? meta.versionRules : base.versionRules

  return {
    ...base,
    id: meta?.id ?? base.id,
    name: meta?.name ?? base.name,
    command,
    ...(commands ? { commands } : {}),
    args: argsFn,
    ...(env ? { env } : {}),
    ...(patch.modelDiscovery !== undefined ? { modelDiscovery: patch.modelDiscovery } : {}),
    ...(patch.fallbackSessionDiscovery !== undefined ? { fallbackSessionDiscovery: patch.fallbackSessionDiscovery } : {}),
    ...(patch.modelListArgs !== undefined ? { modelListArgs: [...patch.modelListArgs] } : {}),
    ...(patch.authCheck
      ? {
          authCheckArgs: [...patch.authCheck.args],
          ...(patch.authCheck.timeoutMs !== undefined ? { authCheckTimeoutMs: patch.authCheck.timeoutMs } : {}),
          parseAuthStatus: buildDeclarativeAuthParser(patch.authCheck),
        }
      : {}),
    ...(patch.loginHint !== undefined ? { loginHint: patch.loginHint } : {}),
    ...(patch.loginCommand !== undefined ? { loginCommand: patch.loginCommand } : {}),
    ...(patch.resumeCommand !== undefined ? { resumeCommand: patch.resumeCommand } : {}),
    ...(patch.installHint !== undefined ? { installHint: patch.installHint } : {}),
    ...(dialect ? { dialect } : {}),
    ...(capabilityOverrides ? { capabilityOverrides } : {}),
    ...(meta?.custom !== undefined ? { custom: meta.custom } : {}),
    ...(meta?.extendsId !== undefined ? { extendsId: meta.extendsId } : base.extendsId ? { extendsId: base.extendsId } : {}),
    ...(nextRules && nextRules.length > 0 ? { versionRules: nextRules } : {}),
  }
}

/** Apply a full `AgentProfileConfig` onto a base `AcpAgentSpec`, preserving `versionRules` for runtime version evaluation. */
export function applyProfileToAcpSpec(
  base: AcpAgentSpec,
  profile: AgentProfileConfig,
  detectedVersion?: string,
): AcpAgentSpec {
  const combinedRules = [
    ...(base.versionRules ?? []),
    ...(profile.versionRules ?? []),
  ]
  const layered = applyPatchToAcpSpec(base, profile, {
    id: profile.id,
    ...(profile.name ? { name: profile.name } : {}),
    ...(profile.id !== base.id ? { custom: true, extendsId: profile.extends ?? base.id } : {}),
    ...(combinedRules.length > 0 ? { versionRules: combinedRules } : {}),
  })
  return detectedVersion ? resolveVersionedAcpSpec(layered, detectedVersion) : layered
}

/** Evaluate any `versionRules` attached to an `AcpAgentSpec` against `detectedVersion` (in order; later matches override earlier ones). */
export function resolveVersionedAcpSpec(spec: AcpAgentSpec, detectedVersion?: string): AcpAgentSpec {
  const rules = spec.versionRules
  if (!rules || rules.length === 0 || !detectedVersion) return spec
  let current = spec
  let matchedAny = false
  for (const rule of rules) {
    if (!matchesVersionRange(detectedVersion, rule.whenVersion)) continue
    matchedAny = true
    current = applyPatchToAcpSpec(current, rule)
  }
  return matchedAny ? current : spec
}

/** Merge declarative overrides (and matching `versionRules`) for structured adapters (`claude`, `codex`, or profiles extending them). */
export function resolveStructuredProfile(
  id: string,
  profiles?: readonly AgentProfileConfig[],
  detectedVersion?: string,
): ResolvedStructuredProfile | undefined {
  const profile = profiles?.find((p) => p.id === id && p.enabled !== false)
  if (!profile) {
    return undefined
  }
  const baseRuntime = profile.id === 'claude' || profile.extends === 'claude'
    ? 'claude'
    : profile.id === 'codex' || profile.extends === 'codex'
      ? 'codex'
      : undefined
  if (!baseRuntime) return undefined

  let command = profile.command ?? profile.commands?.[0]
  let env: Record<string, string> | undefined = profile.env ? { ...profile.env } : undefined
  let loginHint = profile.loginHint
  let loginCommand = profile.loginCommand
  let resumeCommand = profile.resumeCommand
  let defaultModes: readonly AgentModeDecl[] | undefined = profile.defaultModes
  let capabilityOverrides: AgentCapabilityOverrides | undefined = profile.capabilities
    ? { ...profile.capabilities, ...(profile.capabilities.ask ? { ask: [...profile.capabilities.ask] } : {}) }
    : undefined

  if (detectedVersion && profile.versionRules) {
    for (const rule of profile.versionRules) {
      if (!matchesVersionRange(detectedVersion, rule.whenVersion)) continue
      if (rule.command) command = rule.command
      else if (rule.commands?.[0]) command = rule.commands[0]
      if (rule.env) env = { ...(env ?? {}), ...rule.env }
      if (rule.loginHint !== undefined) loginHint = rule.loginHint
      if (rule.loginCommand !== undefined) loginCommand = rule.loginCommand
      if (rule.resumeCommand !== undefined) resumeCommand = rule.resumeCommand
      if (rule.defaultModes !== undefined) defaultModes = rule.defaultModes
      if (rule.capabilities) capabilityOverrides = mergeCapabilityOverrides(capabilityOverrides, rule.capabilities)
    }
  }

  return {
    id: profile.id,
    baseRuntime,
    ...(profile.name ? { name: profile.name } : {}),
    ...(command ? { command } : {}),
    ...(env ? { env } : {}),
    ...(loginHint ? { loginHint } : {}),
    ...(loginCommand ? { loginCommand } : {}),
    ...(resumeCommand ? { resumeCommand } : {}),
    ...(defaultModes ? { defaultModes } : {}),
    ...(capabilityOverrides ? { capabilityOverrides } : {}),
    profile,
  }
}
