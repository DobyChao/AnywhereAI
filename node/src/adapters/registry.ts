/**
 * Unified local & remote agent discovery and adapter factory registry
 * (Claude SDK/stream-json, Codex Shared Pool, built-in ACP Dialects, and user-defined custom ACP agents).
 */
import { homedir } from 'node:os'
import { findExecutable, probeVersion, refreshSearchDirs } from './env.ts'
import {
  ACP_LAUNCH_SPECS,
  commandsForAcpSpec,
  extraSearchDirsForAcp,
  getAcpAgentSpec,
  isBundledDshRuntimePath,
  probeAcpAuthStatus,
  resolveAllAcpSpecs,
  type AcpAgentSpec,
  type AcpInteropInfo,
  type CustomAcpAgentConfig,
} from './acp-dialects.ts'
import {
  mergeAgentCapabilities,
  resolveStructuredProfile,
  resolveVersionedAcpSpec,
  type AgentProfileConfig,
  type ResolvedStructuredProfile,
} from './agent-profiles.ts'
import { createDialectAcpAdapter } from './acp.ts'
import { createClaudeAdapter } from './claude.ts'
import { createCodexAdapter } from './codex.ts'
import { createZCodeAdapter } from './zcode.ts'
import type { ProviderOwnershipJournal } from '../runtime/ownership-journal.ts'
import type { AgentAdapter, AgentAdapterMetadata, PermissionTier, RemoteSpawnTransport } from './types.ts'

export interface ScannedAcpAgent {
  id: string
  name: string
  command: string
  args?: string[]
  installed: boolean
  path?: string
  version?: string
  signedIn?: 'yes' | 'no' | 'unknown'
  transport: 'acp'
  custom?: boolean
  extends?: string
  loginHint?: string
  loginCommand?: string
  resumeCommand?: string
  installHint?: string
  interop?: AcpInteropInfo
}

export const BUILTIN_STRUCTURED_AGENT_IDS = ['claude', 'codex', 'zcode', 'dsh'] as const
export const BUILTIN_ACP_AGENT_IDS: readonly string[] = ACP_LAUNCH_SPECS.map((s) => s.id)
export const ALL_KNOWN_AGENT_IDS: readonly string[] = [...BUILTIN_STRUCTURED_AGENT_IDS, ...BUILTIN_ACP_AGENT_IDS]
export const KNOWN_PROFILE_BASE_IDS: ReadonlySet<string> = new Set(['claude', 'codex', ...BUILTIN_ACP_AGENT_IDS])

export function isKnownAgentId(
  id: string,
  customSpecs?: readonly CustomAcpAgentConfig[],
  profiles?: readonly AgentProfileConfig[],
): boolean {
  return id === 'claude'
    || id === 'codex'
    || id === 'zcode'
    || id === 'dsh'
    || resolveStructuredProfile(id, profiles) !== undefined
    || getAcpAgentSpec(id, customSpecs, profiles) !== undefined
}

/** Resolve the first installed executable path across a spec's primary command and any aliases. */
export function resolveAcpExecutable(
  spec: AcpAgentSpec,
  opts: { homeDir?: string; searchPath?: string; includeShellPath?: boolean; extraSearchDirs?: readonly string[] } = {},
): { command: string; path: string } | undefined {
  const home = opts.homeDir ?? homedir()
  const searchPath = opts.searchPath ?? (process.env['PATH'] ?? process.env['Path'] ?? '')
  const extraDirs = [
    ...(opts.extraSearchDirs ?? []),
    ...extraSearchDirsForAcp(spec, home, { includeShellPath: opts.includeShellPath ?? true }),
  ]
  const exclude = spec.id === 'dsh-acp' ? isBundledDshRuntimePath : undefined
  for (const cmd of commandsForAcpSpec(spec)) {
    const bin = findExecutable(cmd, searchPath, extraDirs, exclude)
    if (bin !== undefined) {
      return { command: cmd, path: bin }
    }
  }
  return undefined
}

async function probeAcpInstall(bin: string, custom?: boolean): Promise<{ installed: boolean; version?: string }> {
  const probed = await probeVersion(bin).catch(() => ({ ok: false, version: undefined as string | undefined, spawnErrorCode: 'UNKNOWN', exitCode: null as number | null, timedOut: false }))
  if (probed.ok) {
    return { installed: true, ...(probed.version ? { version: probed.version } : {}) }
  }
  // Fatal launch failure (broken symlink, non-executable, missing interpreter, timeout) means unusable.
  const fatalLaunch = Boolean(probed.spawnErrorCode) || probed.exitCode === 126 || probed.exitCode === 127 || Boolean(probed.timedOut)
  if (fatalLaunch) {
    return { installed: false }
  }
  // Some CLIs don't accept `--version` (only `-V` or `--help`). Probe lightweight fallbacks before giving up.
  const altV = await probeVersion(bin, ['-V']).catch(() => ({ ok: false, version: undefined as string | undefined }))
  if (altV.ok) {
    return { installed: true, ...(altV.version ? { version: altV.version } : {}) }
  }
  const altHelp = await probeVersion(bin, ['--help']).catch(() => ({ ok: false }))
  if (altHelp.ok) {
    return { installed: true }
  }
  // Custom ACP wrappers sometimes only speak stdio ACP without version/help flags, yet spawned cleanly.
  return { installed: Boolean(custom) }
}

/** Concurrently probe all built-in ACP coding agents, profile overrides/extensions, and user-defined custom ACP agents. */
export async function scanInstalledAcpAgents(opts: {
  homeDir?: string
  includeMissing?: boolean
  customSpecs?: readonly CustomAcpAgentConfig[]
  profiles?: readonly AgentProfileConfig[]
  skipShellRefresh?: boolean
  includeShellPath?: boolean
  searchPath?: string
  extraSearchDirs?: readonly string[]
  env?: Record<string, string>
} = {}): Promise<ScannedAcpAgent[]> {
  const includeShellPath = opts.includeShellPath ?? true
  if (!opts.skipShellRefresh && includeShellPath) {
    await refreshSearchDirs().catch(() => undefined)
  }
  const home = opts.homeDir ?? homedir()
  const allSpecs = resolveAllAcpSpecs(opts.customSpecs, opts.profiles)
  const results = await Promise.all(
    allSpecs.map(async (spec): Promise<ScannedAcpAgent> => {
      const resolved = resolveAcpExecutable(spec, {
        homeDir: home,
        ...(opts.searchPath !== undefined ? { searchPath: opts.searchPath } : {}),
        ...(opts.extraSearchDirs !== undefined ? { extraSearchDirs: opts.extraSearchDirs } : {}),
        includeShellPath,
      })
      const base: ScannedAcpAgent = {
        id: spec.id,
        name: spec.name,
        command: resolved?.command ?? spec.command,
        args: spec.args({}),
        installed: false,
        transport: 'acp',
        ...(spec.custom ? { custom: true } : {}),
        ...(spec.extendsId ? { extends: spec.extendsId } : {}),
        ...(spec.loginHint ? { loginHint: spec.loginHint } : {}),
        ...(spec.loginCommand ? { loginCommand: spec.loginCommand } : {}),
        ...(spec.resumeCommand ? { resumeCommand: spec.resumeCommand } : {}),
        ...(spec.installHint ? { installHint: spec.installHint } : {}),
        ...(spec.interop ? { interop: spec.interop } : {}),
      }
      if (!resolved) return base
      const probed = await probeAcpInstall(resolved.path, spec.custom)
      const effectiveSpec = probed.installed && probed.version
        ? resolveVersionedAcpSpec(spec, probed.version)
        : spec
      const probeEnv: Record<string, string> = {
        HOME: home,
        ...(opts.env ?? {}),
        ...(effectiveSpec.env ?? {}),
      }
      const signedIn = probed.installed
        ? await probeAcpAuthStatus(effectiveSpec, resolved.path, { env: probeEnv })
        : 'unknown'
      return {
        ...base,
        args: effectiveSpec.args({}),
        ...(effectiveSpec.loginHint ? { loginHint: effectiveSpec.loginHint } : {}),
        ...(effectiveSpec.loginCommand ? { loginCommand: effectiveSpec.loginCommand } : {}),
        ...(effectiveSpec.resumeCommand ? { resumeCommand: effectiveSpec.resumeCommand } : {}),
        installed: probed.installed,
        path: resolved.path,
        ...(probed.version ? { version: probed.version.slice(0, 200) } : {}),
        ...(probed.installed && signedIn !== 'unknown' ? { signedIn } : {}),
      }
    }),
  )
  return opts.includeMissing ? results : results.filter((r) => r.installed)
}

function wrapStructuredAdapterWithProfile(
  inner: AgentAdapter,
  initial: ResolvedStructuredProfile,
  profiles: readonly AgentProfileConfig[],
): AgentAdapter {
  let current = initial
  const listeners = new Set<() => void>()
  const fingerprint = (r: ResolvedStructuredProfile): string =>
    JSON.stringify([r.capabilityOverrides ?? null, r.loginHint ?? null, r.loginCommand ?? null, r.resumeCommand ?? null, r.defaultModes ?? null])

  const emitChanged = (): void => {
    for (const cb of [...listeners]) {
      try { cb() } catch { /* ignore */ }
    }
  }

  return {
    get kind() { return inner.kind },
    async detect() {
      const res = await inner.detect()
      if (res.version) {
        const next = resolveStructuredProfile(initial.id, profiles, res.version)
        if (next && fingerprint(next) !== fingerprint(current)) {
          current = next
          emitChanged()
        }
      }
      return res
    },
    listModels: () => inner.listModels(),
    ...(inner.catalog ? { catalog: () => inner.catalog!() } : {}),
    ...(inner.defaultModel ? { defaultModel: () => inner.defaultModel!() } : {}),
    capabilities() {
      return mergeAgentCapabilities(inner.capabilities(), current.capabilityOverrides)
    },
    onCapabilitiesChanged(cb: () => void): () => void {
      listeners.add(cb)
      const unsubInner = inner.onCapabilitiesChanged?.(cb)
      return () => {
        listeners.delete(cb)
        unsubInner?.()
      }
    },
    metadata(): AgentAdapterMetadata {
      const baseMeta = inner.metadata?.()
      return {
        ...(baseMeta ?? {}),
        ...(current.loginHint ? { loginHint: current.loginHint } : {}),
        ...(current.loginCommand ? { loginCommand: current.loginCommand } : {}),
        ...(current.resumeCommand ? { resumeCommand: current.resumeCommand } : {}),
        ...(current.defaultModes && current.defaultModes.length > 0 ? { defaultModes: current.defaultModes } : {}),
      }
    },
    ...(inner.listSessions ? { listSessions: (cwd?: string) => inner.listSessions!(cwd) } : {}),
    ...(inner.askSide ? { askSide: (opts) => inner.askSide!(opts) } : {}),
    ...(inner.probeCapabilities ? { probeCapabilities: () => inner.probeCapabilities!() } : {}),
    ...(inner.listCommands ? { listCommands: (opts) => inner.listCommands!(opts) } : {}),
    open: (opts) => inner.open(opts),
    ...(inner.configure ? { configure: (opts) => inner.configure!(opts) } : {}),
    ...(inner.suggestTitle ? { suggestTitle: (snapshot) => inner.suggestTitle!(snapshot) } : {}),
    ...(inner.syncTitle ? { syncTitle: (engineRef, title, cwd) => inner.syncTitle!(engineRef, title, cwd) } : {}),
    ...(inner.loadHistory ? { loadHistory: (engineRef, opts) => inner.loadHistory!(engineRef, opts) } : {}),
    dispose: () => inner.dispose(),
  }
}

/** Return extra user-configured structured agent profiles (`extends: 'claude' | 'codex'`, excluding built-in `'claude'`/`'codex'`). */
export function listCustomStructuredProfiles(profiles?: readonly AgentProfileConfig[]): ResolvedStructuredProfile[] {
  if (!profiles || profiles.length === 0) return []
  const out: ResolvedStructuredProfile[] = []
  for (const p of profiles) {
    if (p.enabled === false || p.id === 'claude' || p.id === 'codex') continue
    const resolved = resolveStructuredProfile(p.id, profiles)
    if (resolved) out.push(resolved)
  }
  return out
}

/** Instantiate the appropriate adapter for any known agent id (`claude`, `codex`, built-in ACP, profile-extended, or custom ACP). */
export function createRegisteredAdapter(
  id: string,
  opts: {
    command?: string
    env?: Record<string, string>
    mode?: PermissionTier
    ownership?: ProviderOwnershipJournal
    customSpecs?: readonly CustomAcpAgentConfig[]
    profiles?: readonly AgentProfileConfig[]
    remote?: RemoteSpawnTransport
    defaultCwd?: string
    extraSearchDirs?: readonly string[]
  } = {},
): AgentAdapter {
  if (id === 'zcode') {
    if (opts.remote) throw new Error('ZCode requires a local CLI on the device node')
    return createZCodeAdapter({ command: opts.command ?? 'zcode', ...(opts.env ? { env: opts.env } : {}) })
  }
  const structuredProfile = resolveStructuredProfile(id, opts.profiles)
  if (structuredProfile) {
    const mergedEnv = { ...(structuredProfile.env ?? {}), ...(opts.env ?? {}) }
    const cmd = opts.command ?? structuredProfile.command ?? structuredProfile.baseRuntime
    const baseAdapter = structuredProfile.baseRuntime === 'claude'
      ? createClaudeAdapter(
          { command: cmd, ...(Object.keys(mergedEnv).length > 0 ? { env: mergedEnv } : {}) },
          {
            ...(opts.ownership ? { ownership: opts.ownership } : {}),
            ...(opts.remote ? { remote: opts.remote, transport: 'stream-json' } : {}),
          },
        )
      : createCodexAdapter(
          { command: cmd, ...(Object.keys(mergedEnv).length > 0 ? { env: mergedEnv } : {}) },
          {
            ...(opts.ownership ? { ownership: opts.ownership } : {}),
            ...(opts.remote ? { remote: opts.remote } : {}),
          },
        )
    return wrapStructuredAdapterWithProfile(baseAdapter, structuredProfile, opts.profiles ?? [])
  }
  if (id === 'claude') {
    return createClaudeAdapter(
      { command: opts.command ?? 'claude', ...(opts.env ? { env: opts.env } : {}) },
      {
        ...(opts.ownership ? { ownership: opts.ownership } : {}),
        ...(opts.remote ? { remote: opts.remote, transport: 'stream-json' } : {}),
      },
    )
  }
  if (id === 'codex') {
    return createCodexAdapter(
      { command: opts.command ?? 'codex', ...(opts.env ? { env: opts.env } : {}) },
      {
        ...(opts.ownership ? { ownership: opts.ownership } : {}),
        ...(opts.remote ? { remote: opts.remote } : {}),
      },
    )
  }
  if (id === 'dsh') {
    throw new Error("Agent id 'dsh' is reserved for the built-in DSH Super Agent host; use 'dsh-acp' for a locally installed DeepSeek Harness CLI")
  }
  if (getAcpAgentSpec(id, opts.customSpecs, opts.profiles)) {
    return createDialectAcpAdapter(id, opts)
  }
  throw new Error(`Unsupported agent id: ${id}`)
}
