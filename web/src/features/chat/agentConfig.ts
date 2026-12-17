/**
 * Pure resolution helpers for per-agent persisted session defaults (permission / native mode / model / effort).
 * Keeps DraftSession, Conversation, and Project defaults aligned with `packages/protocol/src/permission-modes.ts`.
 */
import type { Agent, ProjectView } from '../../data/types'
import { wireCatalogAgentId } from '../../lib/api/catalog'
import { isPathWithinRoot, pickDeepestProject, sameWorkspacePath } from '../../lib/api/projects'
import {
  DEFAULT_SESSION_PERMISSION_TIER,
  ENGINE_PERMISSION_CATALOGS,
  isNativePermissionMode,
  nativeModeForTier,
  permissionCatalogFor,
  tierForNativeMode,
  type SessionPermissionTier,
} from '../../../../packages/protocol/src/permission-modes.ts'
import { derivePermissionTierFromModeId } from './modeControl'
import { permissionEngineOf } from './permissionLabel'

const ALL_CONCRETE_NATIVE_MODES = new Set<string>(
  ENGINE_PERMISSION_CATALOGS.flatMap((c) => c.modes.map((m) => m.id)),
)
const ACP_FALLBACK_MODES = new Set<string>(['default', 'accept-edits', 'auto', 'plan'])

/**
 * True when `agentId` matches a project's explicitly configured `defaultAgentId`.
 * Normalizes both sides (handles raw wire ids and `<deviceId>:<agentId>` UI ids) and returns
 * `false` when the project does not pin a default agent so agent-specific model/effort never leak.
 */
export function matchesProjectDefaultAgent(
  agentId: string | undefined | null,
  defaultAgentId: string | undefined | null,
): boolean {
  const normDefault = defaultAgentId ? wireCatalogAgentId(defaultAgentId.trim()) : ''
  const normAgent = agentId ? wireCatalogAgentId(agentId.trim()) : ''
  return Boolean(normDefault && normAgent && normAgent === normDefault)
}

/**
 * True when `modeId` is safe to apply on `engine` (rejects native modes belonging exclusively
 * to another concrete engine, while preserving `plan` and unknown live custom CLI/ACP modes).
 */
export function isModeCompatibleWithEngine(
  engine: string | undefined,
  modeId: string | undefined | null,
): boolean {
  if (!modeId) return false
  if (modeId === 'plan') return true
  if (!engine) return true
  const cat = permissionCatalogFor(engine)
  if (!cat) return true
  if (cat.engine !== 'acp') {
    if (isNativePermissionMode(engine, modeId)) return true
    return !ALL_CONCRETE_NATIVE_MODES.has(modeId)
  }
  if (ACP_FALLBACK_MODES.has(modeId)) return true
  return !ALL_CONCRETE_NATIVE_MODES.has(modeId)
}

function tildePathWithin(targetRaw: string, rootRaw: string): boolean {
  const target = targetRaw.trim().replace(/\\/g, '/').replace(/\/+$/, '')
  const root = rootRaw.trim().replace(/\\/g, '/').replace(/\/+$/, '')
  if (!target.startsWith('~') || !root.startsWith('~')) return false
  return target === root || target.startsWith(`${root}/`)
}

/**
 * Resolve which active project owns `cwd` on the draft page, supporting POSIX, Windows, UNC,
 * and `~` (demo/tilde) paths without losing project attribution on agent switches.
 */
export function resolveDraftMatchedProject<T extends Pick<ProjectView, 'id' | 'rootPath'>>(input: {
  cwd?: string
  deviceProjects: readonly T[]
  lockedProject?: T
}): T | undefined {
  const { cwd, deviceProjects, lockedProject } = input
  if (cwd === undefined) return lockedProject
  if (!cwd.startsWith('~')) {
    const fromList = pickDeepestProject(deviceProjects, cwd)
    if (fromList) return fromList
    if (
      lockedProject
      && (sameWorkspacePath(cwd, lockedProject.rootPath) || isPathWithinRoot(cwd, lockedProject.rootPath))
    ) {
      return lockedProject
    }
    return undefined
  }
  let best: { project: T; len: number } | undefined
  for (const project of deviceProjects) {
    if (!tildePathWithin(cwd, project.rootPath)) continue
    const len = project.rootPath.trim().replace(/\\/g, '/').replace(/\/+$/, '').length
    if (!best || len > best.len || (len === best.len && project.id < best.project.id)) {
      best = { project, len }
    }
  }
  if (best) return best.project
  if (lockedProject && tildePathWithin(cwd, lockedProject.rootPath)) return lockedProject
  return undefined
}

export interface DraftRetryConfig {
  permissionMode?: SessionPermissionTier
  modeId?: string
  planMode?: boolean
  model?: string
  effort?: string
}

export interface ResolvedDraftConfig {
  permissionMode: SessionPermissionTier
  modeId: string | undefined
  planMode: boolean
  model: string | undefined
  effort: string | undefined
}

/**
 * Derive the session permission tier for a native mode id picked on DraftSession.
 * Preserves the existing write lease when toggling into `plan`, and uses the canonical
 * `permission-modes.ts` engine catalog for every non-plan native mode before falling back.
 */
export function deriveDraftPermissionTier(
  engine: string | undefined,
  modeId: string | undefined,
  current: SessionPermissionTier,
): SessionPermissionTier {
  if (!modeId || modeId === 'plan') return derivePermissionTierFromModeId(modeId, current)
  return tierForNativeMode(engine, modeId) ?? derivePermissionTierFromModeId(modeId, current)
}

/**
 * Resolve initial DraftSession configuration using strict precedence:
 *  1. Retry state (when an open failed and returned to the draft screen)
 *  2. Locked Project defaults (`config.md` / migration 0053)
 *  3. Persisted per-agent preferences (`agent.preferences` from Hub `agent_preferences`)
 *  4. Device/platform defaults (`agent.defaultPermission` -> `DEFAULT_SESSION_PERMISSION_TIER` `'full'`)
 */
export function resolveInitialDraftConfig(input: {
  agent: Pick<Agent, 'id' | 'name' | 'kind' | 'runtime' | 'defaultPermission' | 'preferences'>
  lockedProject?: Pick<ProjectView, 'defaultAgentId' | 'defaultPermission' | 'defaultModeId' | 'defaultModel' | 'defaultEffort'>
  retry?: DraftRetryConfig
}): ResolvedDraftConfig {
  const { agent, lockedProject, retry } = input
  const saved = agent.preferences
  const engine = permissionEngineOf(agent)
  const isProjectDefaultAgent = Boolean(
    lockedProject && matchesProjectDefaultAgent(agent.id, lockedProject.defaultAgentId),
  )

  const permissionMode: SessionPermissionTier =
    retry?.permissionMode
    ?? lockedProject?.defaultPermission
    ?? saved?.permissionMode
    ?? agent.defaultPermission
    ?? DEFAULT_SESSION_PERMISSION_TIER

  const savedModeCompatible = Boolean(saved?.modeId && isModeCompatibleWithEngine(engine, saved.modeId))
  const projectModeCompatible = Boolean(
    lockedProject?.defaultModeId && isModeCompatibleWithEngine(engine, lockedProject.defaultModeId),
  )

  let modeId: string | undefined
  if (retry?.modeId !== undefined) {
    modeId = isModeCompatibleWithEngine(engine, retry.modeId)
      ? retry.modeId
      : nativeModeForTier(engine, permissionMode)
  } else if (lockedProject) {
    if ((isProjectDefaultAgent || !lockedProject.defaultAgentId) && projectModeCompatible) {
      modeId = lockedProject.defaultModeId ?? undefined
    } else if (
      savedModeCompatible
      && saved?.permissionMode === lockedProject.defaultPermission
      && saved.modeId !== 'plan'
    ) {
      modeId = saved.modeId
    } else {
      modeId = nativeModeForTier(engine, permissionMode)
    }
  } else if (savedModeCompatible) {
    modeId = saved?.modeId
  } else if (saved?.permissionMode) {
    modeId = nativeModeForTier(engine, saved.permissionMode)
  }

  const planMode = retry?.planMode !== undefined ? retry.planMode : modeId === 'plan'

  const projectModel = isProjectDefaultAgent ? lockedProject?.defaultModel ?? undefined : undefined
  const projectEffort = isProjectDefaultAgent ? lockedProject?.defaultEffort ?? undefined : undefined
  const model = retry?.model ?? projectModel ?? saved?.model

  const modelChangedFromSaved = Boolean(
    (retry?.model !== undefined || projectModel !== undefined)
    && saved?.model !== undefined
    && (retry?.model ?? projectModel) !== saved.model,
  )
  const effort = retry?.effort ?? projectEffort ?? (modelChangedFromSaved ? undefined : saved?.effort)

  return { permissionMode, modeId, planMode, model, effort }
}
