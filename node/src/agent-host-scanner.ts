/**
 * Host-side CLI & ACP Agent Scanner and Persistent Dynamic Registry for any DeviceNode
 * (Linux servers running `anywhereai-chief`, headless nodes, and desktop/Mac nodes alike).
 *
 * Scans `claude`, `codex`, custom structured profiles, and all built-in + custom ACP dialects
 * (`antigravity`, `cursor`, `gemini`, `opencode`, etc.) under the configured `cliHomeDir` and
 * `extraSearchDirs`, and persists enabled IDs atomically to `<stateDir>/cli-agents.json`.
 */
import { execFile } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { z } from 'zod'
import type { ScannedDeviceAgent } from '@anywhereai/protocol'
import { readJsonFile, writeFileAtomic } from './fsutil.ts'
import { cleanEnv, findExecutable, getSearchDirs, probeVersion, refreshSearchDirs, resolveSpawnLaunch } from './adapters/env.ts'
import {
  getAcpAgentSpec,
  type CustomAcpAgentConfig,
  validateCustomAcpAgent,
} from './adapters/acp-dialects.ts'
import {
  loadAgentProfilesFile,
  resolveStructuredProfile,
  type AgentProfileConfig,
} from './adapters/agent-profiles.ts'
import {
  createRegisteredAdapter,
  isKnownAgentId,
  KNOWN_PROFILE_BASE_IDS,
  listCustomStructuredProfiles,
  resolveAcpExecutable,
  scanInstalledAcpAgents,
} from './adapters/registry.ts'
import type { ProviderOwnershipJournal } from './runtime/ownership-journal.ts'
import type { AgentAdapter } from './adapters/types.ts'
import { findZCode, scanZCodeAgent } from './adapters/zcode.ts'

const RESERVED_BUILTIN_IDS = new Set(['dsh', 'ds-bot', 'chief', 'ag_chief'])

export function isReservedBuiltinAgentId(id: string): boolean {
  const norm = id.trim().toLowerCase()
  return norm.length === 0 || RESERVED_BUILTIN_IDS.has(norm)
}

export interface PersistedCliAgentsFile {
  version: 1
  enabledIds: string[]
  customAcpAgents: CustomAcpAgentConfig[]
  updatedAt?: number | undefined
}

const PersistedSchema = z.object({
  version: z.literal(1).optional(),
  enabledIds: z.array(z.string().min(1).max(120)).max(100).default([]),
  customAcpAgents: z.array(z.unknown()).max(50).optional(),
  updatedAt: z.number().int().optional(),
})

export function readPersistedCliAgents(filePath: string): PersistedCliAgentsFile {
  const raw = readJsonFile(filePath)
  const parsed = PersistedSchema.safeParse(raw)
  if (!parsed.success) {
    return { version: 1, enabledIds: [], customAcpAgents: [] }
  }
  const enabledIds = [...new Set(
    parsed.data.enabledIds
      .map((id) => id.trim())
      .filter((id) => id.length > 0 && !isReservedBuiltinAgentId(id)),
  )]
  const customAcpAgents: CustomAcpAgentConfig[] = []
  for (const item of parsed.data.customAcpAgents ?? []) {
    try {
      const valid = validateCustomAcpAgent(item)
      if (!isReservedBuiltinAgentId(valid.id)) customAcpAgents.push(valid)
    } catch { /* skip malformed entry */ }
  }
  return {
    version: 1,
    enabledIds,
    customAcpAgents,
    ...(parsed.data.updatedAt !== undefined ? { updatedAt: parsed.data.updatedAt } : {}),
  }
}

export function writePersistedCliAgents(filePath: string, data: Omit<PersistedCliAgentsFile, 'version'>): void {
  const payload: PersistedCliAgentsFile = {
    version: 1,
    enabledIds: [...new Set(data.enabledIds.map((id) => id.trim()).filter((id) => id.length > 0 && !isReservedBuiltinAgentId(id)))],
    customAcpAgents: data.customAcpAgents,
    updatedAt: data.updatedAt ?? Date.now(),
  }
  writeFileAtomic(filePath, `${JSON.stringify(payload, null, 2)}\n`)
}

export interface HostCliScanOptions {
  homeDir?: string | undefined
  aaHomeDir?: string | undefined
  extraSearchDirs?: readonly string[] | undefined
  searchPath?: string | undefined
  env?: Readonly<Record<string, string>> | undefined
  selectedIds?: readonly string[] | undefined
  customSpecs?: readonly CustomAcpAgentConfig[] | undefined
  profiles?: readonly AgentProfileConfig[] | undefined
  includeMissing?: boolean | undefined
  skipShellRefresh?: boolean | undefined
}

function dedupeDirs(dirs: readonly (string | undefined)[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const d of dirs) {
    const clean = d?.trim()
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
  }
  return out
}

function hasClaudeLocalAuth(home: string, env: Record<string, string>): boolean {
  if (env['ANTHROPIC_API_KEY']?.trim() || env['ANTHROPIC_AUTH_TOKEN']?.trim() || env['CLAUDE_CODE_OAUTH_TOKEN']?.trim()) {
    return true
  }
  const cfgDir = env['CLAUDE_CONFIG_DIR']?.trim() || join(home, '.claude')
  for (const cand of [join(cfgDir, '.credentials.json'), join(cfgDir, 'credentials.json')]) {
    try {
      if (existsSync(cand) && readFileSync(cand, 'utf8').trim().length > 2) return true
    } catch { /* ignore */ }
  }
  return false
}

async function probeClaudeSignedIn(bin: string, home: string, extraEnv: Record<string, string>): Promise<'yes' | 'no' | 'unknown'> {
  if (hasClaudeLocalAuth(home, extraEnv)) return 'yes'
  const env = cleanEnv(process.env, { HOME: home, ...extraEnv })
  const launch = resolveSpawnLaunch(bin, ['auth', 'status', '--json'])
  return new Promise<'yes' | 'no' | 'unknown'>((resolve) => {
    try {
      execFile(launch.file, launch.args, { encoding: 'utf8', timeout: 4_000, env, windowsHide: true, ...(launch.options ?? {}) }, (err, stdout, stderr) => {
        const text = `${String(stdout ?? '')}\n${String(stderr ?? '')}`.trim()
        try {
          const parsed = JSON.parse(String(stdout ?? '')) as { loggedIn?: unknown; authenticated?: unknown }
          if (parsed && typeof parsed === 'object') {
            if (parsed.loggedIn === true || parsed.authenticated === true) { resolve('yes'); return }
            if (parsed.loggedIn === false || parsed.authenticated === false) { resolve('no'); return }
          }
        } catch { /* fall through */ }
        if (!err && /"loggedIn"\s*:\s*true|logged\s+in/i.test(text)) { resolve('yes'); return }
        if (/not\s+logged\s+in|"loggedIn"\s*:\s*false/i.test(text)) { resolve('no'); return }
        resolve('unknown')
      })
    } catch {
      resolve('unknown')
    }
  })
}

function hasCodexLocalAuth(home: string, env: Record<string, string>): boolean {
  if (env['OPENAI_API_KEY']?.trim()) return true
  const codexHome = env['CODEX_HOME']?.trim() || join(home, '.codex')
  for (const cand of [join(codexHome, 'auth.json'), join(codexHome, 'config.toml')]) {
    try {
      if (!existsSync(cand)) continue
      const text = readFileSync(cand, 'utf8').trim()
      if (cand.endsWith('auth.json') && text.length > 2 && text !== '{}') return true
      if (cand.endsWith('config.toml') && /\b(model_provider|api_key|base_url)\b/i.test(text)) return true
    } catch { /* ignore */ }
  }
  return false
}

export function loadSafeHostAgentProfiles(homeDir: string, aaHomeDir?: string): AgentProfileConfig[] {
  try {
    return loadAgentProfilesFile({
      homeDir,
      ...(aaHomeDir ? { aaHomeDir } : {}),
      knownBaseIds: KNOWN_PROFILE_BASE_IDS,
    }).filter((p) => p && !isReservedBuiltinAgentId(p.id))
  } catch {
    return []
  }
}

export function buildHostCliSearchDirs(opts: {
  homeDir: string
  extraSearchDirs?: readonly string[] | undefined
  searchPath?: string | undefined
}): string[] {
  const basePath = opts.searchPath ?? (process.env['PATH'] ?? process.env['Path'] ?? '')
  const discovered = getSearchDirs(opts.homeDir, {
    basePath,
    extraDirs: opts.extraSearchDirs ? [...opts.extraSearchDirs] : [],
    includeShellPath: true,
  })
  return dedupeDirs([
    ...(opts.extraSearchDirs ?? []),
    ...discovered,
    ...(process.platform === 'darwin' ? ['/opt/homebrew/bin', '/usr/local/bin'] : process.platform === 'linux' ? ['/usr/local/bin', '/usr/bin'] : []),
  ])
}

/**
 * Scan installed CLI (`claude`, `codex`, structured profiles) and ACP (`antigravity`, `cursor`, `gemini`, ...)
 * agents on this host without side effects. Returns Desktop-compatible `ScannedDeviceAgent[]`.
 */
export async function scanHostCliAgents(opts: HostCliScanOptions = {}): Promise<ScannedDeviceAgent[]> {
  if (!opts.skipShellRefresh) {
    await refreshSearchDirs().catch(() => undefined)
  }
  const home = opts.homeDir?.trim() || homedir()
  const basePath = opts.searchPath ?? (process.env['PATH'] ?? process.env['Path'] ?? '')
  const searchDirs = buildHostCliSearchDirs({
    homeDir: home,
    extraSearchDirs: opts.extraSearchDirs,
    searchPath: basePath,
  })
  const selectedSet = new Set((opts.selectedIds ?? []).map((id) => id.trim()).filter(Boolean))
  const extraEnv: Record<string, string> = { HOME: home, ...(opts.env ?? {}) }
  const customSpecs = (opts.customSpecs ?? []).filter((c) => c && !isReservedBuiltinAgentId(c.id))
  const profiles = opts.profiles ?? loadSafeHostAgentProfiles(home, opts.aaHomeDir)
  const includeMissing = opts.includeMissing !== false

  const zcode = scanZCodeAgent({ selected: selectedSet.has('zcode'), searchPath: basePath, extraSearchDirs: searchDirs, env: extraEnv })
  const structuredBase = await Promise.all(
    (['claude', 'codex'] as const).map(async (id): Promise<ScannedDeviceAgent> => {
      const name = id === 'claude' ? 'Claude Code' : 'Codex'
      const loginHint = id === 'claude'
        ? 'Run `claude` or `claude auth login` on this device to sign in'
        : 'Run `codex login` on this device to sign in'
      const loginCommand = id === 'claude' ? 'claude' : 'codex login'
      const installHint = id === 'claude'
        ? 'Install via `npm install -g @anthropic-ai/claude-code`'
        : 'Install via `npm install -g @openai/codex`'
      const bin = findExecutable(id, basePath, searchDirs)
      if (!bin) {
        return {
          id,
          name,
          command: id,
          installed: false,
          selected: selectedSet.has(id),
          readiness: 'unavailable',
          configured: false,
          loginHint,
          loginCommand,
          installHint,
        }
      }
      const p = await probeVersion(bin).catch(() => ({ ok: false, version: undefined as string | undefined }))
      if (!p.ok) {
        return {
          id,
          name,
          command: id,
          installed: false,
          path: bin,
          selected: selectedSet.has(id),
          readiness: 'unavailable',
          configured: false,
          error: 'E_AGENT_UNAVAILABLE',
          loginHint,
          loginCommand,
          installHint,
        }
      }
      const signedIn: 'yes' | 'no' | 'unknown' = id === 'claude'
        ? await probeClaudeSignedIn(bin, home, extraEnv)
        : (hasCodexLocalAuth(home, extraEnv) ? 'yes' : 'unknown')
      const readiness: 'ready' | 'needs_login' = signedIn === 'no' ? 'needs_login' : 'ready'
      return {
        id,
        name,
        command: id,
        installed: true,
        path: bin,
        ...(p.version ? { version: p.version.slice(0, 200) } : {}),
        selected: selectedSet.has(id),
        readiness,
        configured: readiness === 'ready',
        ...(signedIn !== 'unknown' ? { signedIn } : {}),
        loginHint,
        loginCommand,
        installHint,
      }
    }),
  )

  const extraStructuredProfiles = listCustomStructuredProfiles(profiles)
  const extraStructured = await Promise.all(
    extraStructuredProfiles.map(async (sp): Promise<ScannedDeviceAgent> => {
      const cmd = sp.command || sp.baseRuntime
      const bin = findExecutable(cmd, basePath, searchDirs)
      if (!bin) {
        return {
          id: sp.id,
          name: sp.name || sp.id,
          command: cmd,
          installed: false,
          custom: true,
          extends: sp.baseRuntime,
          selected: selectedSet.has(sp.id),
          readiness: 'unavailable',
          configured: false,
          ...(sp.loginHint ? { loginHint: sp.loginHint } : {}),
          ...(sp.loginCommand ? { loginCommand: sp.loginCommand } : {}),
          ...(sp.resumeCommand ? { resumeCommand: sp.resumeCommand } : {}),
        }
      }
      const p = await probeVersion(bin).catch(() => ({ ok: false, version: undefined as string | undefined }))
      return {
        id: sp.id,
        name: sp.name || sp.id,
        command: cmd,
        installed: Boolean(p.ok),
        path: bin,
        ...(p.version ? { version: p.version.slice(0, 200) } : {}),
        custom: true,
        extends: sp.baseRuntime,
        selected: selectedSet.has(sp.id),
        readiness: p.ok ? 'ready' : 'unavailable',
        configured: Boolean(p.ok),
        ...(sp.loginHint ? { loginHint: sp.loginHint } : {}),
        ...(sp.loginCommand ? { loginCommand: sp.loginCommand } : {}),
        ...(sp.resumeCommand ? { resumeCommand: sp.resumeCommand } : {}),
      }
    }),
  )

  const acpScanned = await scanInstalledAcpAgents({
    homeDir: home,
    includeMissing: true,
    customSpecs,
    profiles,
    skipShellRefresh: true,
    searchPath: basePath,
    extraSearchDirs: searchDirs,
    env: extraEnv,
  })
  const acpCards: ScannedDeviceAgent[] = acpScanned
    .filter((a) => !isReservedBuiltinAgentId(a.id))
    .map((a) => ({
      id: a.id,
      name: a.name,
      command: a.command,
      ...(Array.isArray(a.args) ? { args: a.args } : {}),
      installed: a.installed,
      ...(a.path ? { path: a.path } : {}),
      ...(a.version ? { version: a.version.slice(0, 200) } : {}),
      selected: selectedSet.has(a.id),
      readiness: !a.installed ? 'unavailable' : a.signedIn === 'no' ? 'needs_login' : 'ready',
      configured: a.installed && a.signedIn !== 'no',
      ...(a.signedIn && a.signedIn !== 'unknown' ? { signedIn: a.signedIn } : {}),
      transport: 'acp',
      ...(a.custom ? { custom: true } : {}),
      ...(a.extends ? { extends: a.extends } : {}),
      ...(a.loginHint ? { loginHint: a.loginHint } : {}),
      ...(a.loginCommand ? { loginCommand: a.loginCommand } : {}),
      ...(a.resumeCommand ? { resumeCommand: a.resumeCommand } : {}),
      ...(a.installHint ? { installHint: a.installHint } : {}),
    }))

  const all = [...structuredBase, await zcode, ...extraStructured, ...acpCards]
  return includeMissing ? all : all.filter((a) => a.installed)
}

export interface BuildDynamicCliAgentOptions {
  homeDir: string
  aaHomeDir?: string | undefined
  defaultCwd: string
  extraSearchDirs?: readonly string[] | undefined
  cliEnv?: Readonly<Record<string, string>> | undefined
  ownership?: ProviderOwnershipJournal | undefined
  customSpecs?: readonly CustomAcpAgentConfig[] | undefined
  profiles?: readonly AgentProfileConfig[] | undefined
}

/** Instantiate a live CLI/ACP `AgentEntry` (`kind: 'cli'`) for any valid scanned/known agent id on this host. */
export function buildDynamicCliAgent(
  id: string,
  opts: BuildDynamicCliAgentOptions,
): { id: string; name: string; kind: 'cli'; adapter: AgentAdapter } {
  const cleanId = id.trim()
  if (isReservedBuiltinAgentId(cleanId)) {
    throw new Error(`Agent id "${cleanId}" is reserved for the built-in Super Agent runtime`)
  }
  const profiles = opts.profiles ?? loadSafeHostAgentProfiles(opts.homeDir, opts.aaHomeDir)
  const customSpecs = (opts.customSpecs ?? []).filter((c) => c && !isReservedBuiltinAgentId(c.id))
  if (!isKnownAgentId(cleanId, customSpecs, profiles)) {
    throw new Error(`Unknown CLI/ACP agent id: ${cleanId}`)
  }

  const searchDirs = buildHostCliSearchDirs({
    homeDir: opts.homeDir,
    extraSearchDirs: opts.extraSearchDirs,
  })
  const basePath = process.env['PATH'] ?? process.env['Path'] ?? ''
  const mergedPath = dedupeDirs([...searchDirs, ...basePath.split(delimiter)]).join(delimiter)
  const adapterEnv: Record<string, string> = {
    HOME: opts.homeDir,
    ...(mergedPath ? { PATH: mergedPath } : {}),
    ...(opts.cliEnv ?? {}),
  }

  let displayName = cleanId
  let resolvedBin: string | undefined
  if (cleanId === 'claude') {
    displayName = 'Claude Code'
    resolvedBin = findExecutable('claude', mergedPath, searchDirs)
  } else if (cleanId === 'codex') {
    displayName = 'Codex'
    resolvedBin = findExecutable('codex', mergedPath, searchDirs)
  } else if (cleanId === 'zcode') {
    displayName = 'ZCode CLI'
    resolvedBin = findZCode('zcode', mergedPath, searchDirs)
  } else {
    const sp = resolveStructuredProfile(cleanId, profiles)
    if (sp) {
      displayName = sp.name || sp.id
      resolvedBin = findExecutable(sp.command || sp.baseRuntime, mergedPath, searchDirs)
    } else {
      const acpSpec = getAcpAgentSpec(cleanId, customSpecs, profiles)
      if (acpSpec) {
        displayName = acpSpec.name || acpSpec.id
        resolvedBin = resolveAcpExecutable(acpSpec, {
          homeDir: opts.homeDir,
          searchPath: mergedPath,
          extraSearchDirs: searchDirs,
        })?.path
      }
    }
  }

  const adapter = createRegisteredAdapter(cleanId, {
    ...(resolvedBin ? { command: resolvedBin } : {}),
    env: adapterEnv,
    defaultCwd: opts.defaultCwd,
    extraSearchDirs: searchDirs,
    ...(opts.ownership ? { ownership: opts.ownership } : {}),
    customSpecs,
    profiles,
  })

  return {
    id: cleanId,
    name: displayName,
    kind: 'cli',
    adapter,
  }
}
