// Multi-Bot host logic shared by the DSH host process and the device node.
// Kept out of host.mjs/device.mjs (both boot-level scripts) so the DS-Bot wiring is unit-testable:
// create-bot parameters, Bot binding for open/models/configure, the per-Bot Anywhere MCP mount and
// the runtime-state -> server-bot agent synchronisation.
import { unregisterSessionLlmToolFilter } from './policy-core.mjs'
export const DEFAULT_BOT_ROLE = 'AnywhereAI Bot'
export const CHIEF_BOT_NAME = 'Chief'
export const MONITOR_BOT_NAME = '信息源Bot'
export const MONITOR_BOT_BRIEF = '信息源整理 Bot'
export const LEGACY_MONITOR_BOT_NAMES = ['监控员']
export const LEGACY_MONITOR_BOT_BRIEFS = ['信息源监控员']
export const REPORTER_BOT_NAME = '简报Bot'
export const REPORTER_BOT_BRIEF = '定期简报 Bot'
export const LEGACY_REPORTER_BOT_NAMES = ['报告员']
export const LEGACY_REPORTER_BOT_BRIEFS = ['定期报告员']
export const PROJECT_BOT_BRIEF = '项目管家'
export const PROJECT_BOT_ROLE = 'project-bot'
/** The platform tools every Bot must see once its Anywhere MCP server is mounted. */
export const ANYWHERE_MCP_TOOL = 'mcp__anywhere__agent_list'

const MONITOR_BOT_NAME_SET = new Set([MONITOR_BOT_NAME, ...LEGACY_MONITOR_BOT_NAMES].map((s) => s.trim().toLowerCase()))
const REPORTER_BOT_NAME_SET = new Set([REPORTER_BOT_NAME, ...LEGACY_REPORTER_BOT_NAMES].map((s) => s.trim().toLowerCase()))
const MONITOR_BOT_BRIEF_SET = new Set([MONITOR_BOT_BRIEF, ...LEGACY_MONITOR_BOT_BRIEFS].map((s) => s.trim().toLowerCase()))
const REPORTER_BOT_BRIEF_SET = new Set([REPORTER_BOT_BRIEF, ...LEGACY_REPORTER_BOT_BRIEFS].map((s) => s.trim().toLowerCase()))

export function isMonitorBotName(name) {
  return typeof name === 'string' && MONITOR_BOT_NAME_SET.has(name.trim().toLowerCase())
}

export function isReporterBotName(name) {
  return typeof name === 'string' && REPORTER_BOT_NAME_SET.has(name.trim().toLowerCase())
}

export function isBuiltinWorkerBotName(name) {
  return isMonitorBotName(name) || isReporterBotName(name)
}

export function isMonitorBotBrief(brief) {
  return typeof brief === 'string' && MONITOR_BOT_BRIEF_SET.has(brief.trim().toLowerCase())
}

export function isReporterBotBrief(brief) {
  return typeof brief === 'string' && REPORTER_BOT_BRIEF_SET.has(brief.trim().toLowerCase())
}

/** A model is stored provider-qualified; a ref that already carries the provider is left alone. */
export function modelRef(provider, model) {
  if (typeof model !== 'string' || model === '') return undefined
  return model.startsWith(provider + '/') ? model : `${provider}/${model}`
}

/** The UI speaks in bare model ids; DS-Bot stores provider-qualified refs. */
export function bareModel(provider, ref) {
  if (typeof ref !== 'string' || ref === '') return undefined
  return ref.startsWith(provider + '/') ? ref.slice(provider.length + 1) : ref
}

/**
 * Extract the human-readable duty/brief line of a Bot (`bot.brief`, else `职责：...` from `bot.instructions`).
 * Never returns internal platform marker strings such as `DEFAULT_BOT_ROLE`.
 */
export function extractBotDuty(bot) {
  if (!bot || typeof bot !== 'object') return undefined
  const brief = typeof bot.brief === 'string' ? bot.brief.trim() : ''
  if (brief !== '' && brief !== DEFAULT_BOT_ROLE && brief !== PROJECT_BOT_ROLE) return brief
  const role = typeof bot.role === 'string' ? bot.role.trim() : ''
  if (role !== '' && role !== DEFAULT_BOT_ROLE && role !== PROJECT_BOT_ROLE) return role
  const instructions = typeof bot.instructions === 'string' ? bot.instructions : ''
  const match = /^职责：(.+)$/m.exec(instructions)
  const duty = match?.[1]?.trim() ?? ''
  return duty !== '' ? duty : undefined
}

/**
 * Build the authoritative runtime model catalogue for a DSH host by combining live `ctx.get('llm')`
 * provider metadata (real models, context windows, and `reasoning.efforts` / `defaultEffort`) with
 * pre-boot HTTP discovery (`discovered.models`). Never invents models or effort levels.
 */
export async function resolveRuntimeModelCatalog({ llm, provider, discovered, fallbackModel } = {}) {
  const discoveredModels = Array.isArray(discovered?.models) ? discovered.models : []
  const discoveredById = new Map(discoveredModels.map((m) => [String(m.id), m]))
  let liveListed = []
  if (llm && typeof llm.listModels === 'function' && typeof provider === 'string' && provider !== '') {
    try {
      const rows = await llm.listModels(provider)
      if (Array.isArray(rows)) liveListed = rows.filter((m) => m && typeof m.id === 'string' && m.id.trim() !== '')
    } catch { /* fall back to discovered models */ }
  }
  const orderedIds = []
  const seen = new Set()
  const liveById = new Map()
  for (const m of liveListed) liveById.set(String(m.id), m)
  const pushId = (id) => {
    const clean = typeof id === 'string' ? id.trim() : ''
    if (!clean || seen.has(clean)) return
    seen.add(clean)
    orderedIds.push(clean)
  }
  // When the live DSH LLM service returned a non-empty list, those entries are the exact models `ds-bot`
  // `resolveModel()` accepts; keep configured/discovered ordering first, then append remaining live models.
  if (liveListed.length > 0) {
    if (fallbackModel && liveById.has(fallbackModel)) pushId(fallbackModel)
    for (const m of discoveredModels) {
      if (liveById.has(String(m.id))) pushId(String(m.id))
    }
    for (const m of liveListed) pushId(String(m.id))
  } else {
    for (const m of discoveredModels) pushId(String(m.id))
    if (orderedIds.length === 0 && fallbackModel) pushId(fallbackModel)
  }

  const enriched = await Promise.all(orderedIds.map(async (id) => {
    const disc = discoveredById.get(id)
    const live = liveById.get(id)
    let info
    if (llm && typeof llm.resolveModelInfo === 'function' && typeof provider === 'string' && provider !== '') {
      try { info = await llm.resolveModelInfo(provider, id) } catch { info = undefined }
    }
    const name = (typeof info?.name === 'string' && info.name.trim())
      || (typeof live?.name === 'string' && live.name.trim())
      || (typeof disc?.name === 'string' && disc.name.trim())
      || id
    const rawCw = info?.context?.contextWindow ?? live?.contextWindow ?? disc?.contextWindow
    const contextWindow = Number.isFinite(rawCw) && rawCw > 0 ? Math.round(rawCw) : undefined
    const liveEfforts = Array.isArray(info?.reasoning?.efforts)
      ? info.reasoning.efforts
          .filter((e) => e && typeof e.id === 'string' && e.id.trim() !== '')
          .map((e) => ({ id: String(e.id), name: String(e.name ?? e.id) }))
      : []
    const discEfforts = Array.isArray(disc?.efforts)
      ? disc.efforts
          .filter((e) => e && typeof e.id === 'string' && e.id.trim() !== '')
          .map((e) => ({ id: String(e.id), name: String(e.name ?? e.id) }))
      : []
    const efforts = liveEfforts.length > 0 ? liveEfforts : discEfforts
    const rawDefaultEffort = info?.reasoning?.defaultEffort ?? disc?.defaultEffort
    const defaultEffort = typeof rawDefaultEffort === 'string' && rawDefaultEffort.trim() !== ''
      ? rawDefaultEffort.trim()
      : undefined
    return {
      id,
      name,
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(efforts.length > 0 ? { efforts } : {}),
      ...(defaultEffort !== undefined ? { defaultEffort } : {}),
    }
  }))

  return {
    models: enriched,
    source: liveListed.length > 0 ? 'runtime' : (discovered?.source === 'runtime' ? 'runtime' : 'static'),
  }
}

/**
 * Migrate a persisted Bot's provider-qualified model ref when the host switches providers (e.g. `anywhere-user/deepseek-flash`
 * -> `deepseek-official/deepseek-flash`, or vice versa) or when its old model is no longer in `availableModels`.
 * Returns `undefined` when already on the active provider with a valid model (preserving per-Bot overrides).
 */
export function reconcileBotModelRef({ currentModel, provider, defaultModel, availableModels } = {}) {
  if (typeof provider !== 'string' || provider === '') return undefined
  const cur = typeof currentModel === 'string' ? currentModel.trim() : ''
  const known = Array.isArray(availableModels)
    ? new Set(availableModels.map((m) => (typeof m === 'string' ? m : String(m?.id ?? ''))).filter(Boolean))
    : undefined
  if (cur.startsWith(provider + '/')) {
    const bare = cur.slice(provider.length + 1).trim()
    if (bare !== '' && (!known || known.size === 0 || known.has(bare))) return undefined
    const fallback = typeof defaultModel === 'string' && defaultModel !== '' ? defaultModel : undefined
    return fallback ? modelRef(provider, fallback) : undefined
  }
  const slashIdx = cur.indexOf('/')
  const bare = slashIdx >= 0 ? cur.slice(slashIdx + 1).trim() : cur
  const targetModel = bare !== '' && (!known || known.size === 0 || known.has(bare))
    ? bare
    : (typeof defaultModel === 'string' && defaultModel !== '' ? defaultModel : undefined)
  if (!targetModel) return undefined
  return modelRef(provider, targetModel)
}

/** Both DS-Bot state shapes are valid here: the view's array and the stored id -> Bot map. */
export function botList(bots) {
  if (Array.isArray(bots)) return bots.filter(bot => bot !== null && typeof bot === 'object')
  if (bots !== null && typeof bots === 'object') return Object.values(bots).filter(bot => bot !== null && typeof bot === 'object')
  return []
}

/** The platform's common instructions first, the caller's own words after them. */
export function joinInstructions(...parts) {
  return parts.filter(part => typeof part === 'string' && part.trim() !== '').map(part => part.trim()).join('\n\n')
}

/**
 * The `/api/bot` `create-bot` payload. The model is always provider-qualified (falling back to the
 * host's default model), and `workDir` pins the Bot to the runtime's workspace just like the Chief's.
 * `role` is the platform marker that separates platform Bots from other DS-Bot bots (device-agent
 * helpers, bots made in DS-Bot's own UI); the caller's human role line travels as `brief` + instructions.
 */
export function buildCreateBotPayload({ name, role, color, instructions, model, effort, provider, defaultModel, platformInstructions, workDir }) {
  const ref = modelRef(provider, model ?? defaultModel)
  return {
    name,
    role: DEFAULT_BOT_ROLE,
    ...(typeof role === 'string' && role.trim() !== '' ? { brief: role.trim() } : {}),
    ...(typeof color === 'string' && color !== '' ? { color } : {}),
    instructions: joinInstructions(platformInstructions, typeof role === 'string' && role.trim() !== '' ? `职责：${role.trim()}` : undefined, instructions),
    ...(ref !== undefined ? { model: ref } : {}),
    ...(typeof effort === 'string' && effort !== '' ? { effort } : {}),
    ...(typeof workDir === 'string' && workDir !== '' ? { workDir } : {}),
  }
}

/** A Bot is addressable by its id, its live chat session id or one of its earlier parts. */
export function botByRef(bots, ref) {
  if (typeof ref !== 'string' || ref === '') return undefined
  return botList(bots).find(bot => bot.id === ref || bot.sessionId === ref || (Array.isArray(bot.parts) && bot.parts.includes(ref)))
}

/**
 * The Bot a `models` / `configure` command targets: an explicit botId, else an explicit engineRef,
 * else the session's current binding, else the Chief — the previous behaviour when nothing is named.
 */
export function selectBot({ bots, chief, binding, botId, engineRef } = {}) {
  const list = botList(bots)
  const named = (botId !== undefined ? botByRef(list, botId) : undefined) ?? (engineRef !== undefined ? botByRef(list, engineRef) : undefined)
  if (named !== undefined) return named
  if (typeof binding?.botId === 'string') {
    const held = list.find(bot => bot.id === binding.botId)
    if (held !== undefined) return held
  }
  return chief
}

/**
 * Bind an `open` / `bind` request. A Bot named by the caller (botId first, then an engineRef matching
 * the Bot's id, sessionId or parts) wins over the Chief; without one the previous Chief semantics are
 * kept, including the device-Agent path that creates its own Bot for a new native session. A model or
 * effort carried by the request is applied to the bound Bot's settings, as before.
 */
export async function resolveOpenBot({ api, p = {}, chief, role = 'chief', needsState = false, provider = '', defaultModel, platformInstructions = '' }) {
  let bot = chief
  let hasSettings = false
  if (needsState) {
    const state = await api('state', { locale: 'zh' })
    const bots = botList(state?.bots)
    const explicit = p.botId !== undefined || p.engineRef !== undefined
    const named = (p.botId !== undefined ? botByRef(bots, p.botId) : undefined) ?? (p.engineRef !== undefined ? botByRef(bots, p.engineRef) : undefined)
    if (named !== undefined) { bot = named; hasSettings = true }
    // An explicit ref that names no live Bot keeps the Chief: creating a Bot for a stale ref would
    // silently spawn a bot nobody asked for.
    else if (!explicit || role !== 'chief') {
      bot = await api('create-bot', {
        name: p.title || 'AnywhereAI DSH',
        role: 'Device Agent',
        model: modelRef(provider, p.model ?? defaultModel),
        ...(p.effort ? { effort: p.effort } : {}),
        instructions: platformInstructions,
        workDir: p.cwd,
      })
      hasSettings = true
    }
  } else if (bot !== undefined && (p.model !== undefined || p.effort !== undefined)) {
    // Even when binding directly to Chief without fetching full state, honor explicit per-Bot model/effort
    // carried by the platform session (e.g. restored after a host restart).
    hasSettings = true
  }
  // A model/effort change is a Bot-setting change: DS-Bot resolves the level against that model's own catalogue.
  if (hasSettings && bot !== undefined) {
    const wantModel = p.model ? modelRef(provider, p.model) : undefined
    const modelDiff = wantModel !== undefined && String(bot.model ?? '') !== wantModel
    const effortDiff = p.effort !== undefined && String(bot.effort ?? '') !== p.effort
    if (modelDiff || effortDiff) {
      await api('update-bot', { id: bot.id, ...(modelDiff ? { model: wantModel } : {}), ...(effortDiff ? { effort: p.effort } : {}) })
      if (modelDiff) bot.model = wantModel
      if (effortDiff) bot.effort = p.effort
    }
  }
  return bot
}

const inFlightBotMounts = new WeakMap()
const mountedBotForks = new WeakMap()
const appliedBotContracts = new WeakMap()

/** Dispose any mounted MCP client fork and platform-contract section owned by a closing/archived agent. */
export async function disposeBotTools(agent) {
  if (!agent || typeof agent !== 'object') return
  const contract = appliedBotContracts.get(agent)
  appliedBotContracts.delete(agent)
  if (typeof contract?.dispose === 'function') {
    try { contract.dispose() } catch { /* best effort */ }
  }
  const mounted = mountedBotForks.get(agent)
  mountedBotForks.delete(agent)
  inFlightBotMounts.delete(agent)
  if (typeof mounted?.fork?.dispose === 'function') {
    await Promise.resolve(mounted.fork.dispose()).catch(() => undefined)
  }
}

/**
 * Register or update the `anywhere-platform-contract` system-prompt section strictly on one Bot's
 * own `agent.ctx` (never on root `ctx`), so Chief's contract can NEVER leak into subordinate Bots.
 * Idempotent when `contractText` is unchanged; cleanly disposes and re-registers on org/config edits.
 */
export function applyBotContractSection({ agent, contractText, label = 'anywhere: platform contract' } = {}) {
  if (!agent?.ctx?.systemPrompt || typeof agent.ctx.systemPrompt.section !== 'function') {
    return { applied: false, unchanged: false }
  }
  if (typeof contractText !== 'string' || contractText === '') {
    return { applied: false, unchanged: false }
  }
  const prev = appliedBotContracts.get(agent)
  if (prev && prev.text === contractText) {
    return { applied: true, unchanged: true }
  }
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
  const dispose = () => {
    if (typeof effectDispose === 'function') effectDispose()
    else if (typeof sectionDispose === 'function') sectionDispose()
  }
  appliedBotContracts.set(agent, { text: contractText, dispose })
  return { applied: true, unchanged: false }
}

const LEGACY_CHIEF_INSTRUCTION_RE = /个人助理\s*Anywhere（系统内部角色名\s*Chief）|系统内部角色名\s*Chief|你是\s*AnywhereAI\s*的\s*个人助理\s*Anywhere/

/** True when a persisted Bot's `instructions` string contains leaked Chief role instructions. */
export function isLegacyChiefInstructions(text) {
  return typeof text === 'string' && LEGACY_CHIEF_INSTRUCTION_RE.test(text)
}

/**
 * Repair a custom subordinate Bot's persisted DS-Bot `instructions`:
 * - Strips any previously leaked Chief instructions paragraph (and any earlier generated subordinate base paragraph
 *   when the bot's base instructions are refreshed),
 * - Preserves the user's `职责：...` line and any custom instructions written by the user,
 * - Prepends the accurate `subordinateBaseInstructions`.
 */
export function reconcileSubordinateBotInstructions(existingInstructions, subordinateBaseInstructions, { role } = {}) {
  const existing = typeof existingInstructions === 'string' ? existingInstructions.trim() : ''
  const base = typeof subordinateBaseInstructions === 'string' ? subordinateBaseInstructions.trim() : ''
  if (!base) return { changed: false, instructions: existing }
  const hasLeak = isLegacyChiefInstructions(existing)
  const hasBase = existing.includes(base)
  if (!hasLeak && hasBase) return { changed: false, instructions: existing }
  if (!hasLeak && existing !== '' && existing.includes('你不是总管：平台中仅内置默认 Bot Anywhere')) {
    return { changed: false, instructions: existing }
  }
  const paragraphs = existing
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
    .filter((p) => {
      if (LEGACY_CHIEF_INSTRUCTION_RE.test(p)) return false
      if (/^你是\s*AnywhereAI\s*平台中的下级专项\s*Bot/.test(p)) return false
      if (/^你是\s*AnywhereAI\s*的\s*设备\s*DSH\s*Agent/.test(p)) return false
      return true
    })
  const roleLine = typeof role === 'string' && role.trim() !== '' ? `职责：${role.trim()}` : ''
  const hasRoleLine = roleLine !== '' && paragraphs.some((p) => p.includes(roleLine))
  const next = joinInstructions(base, hasRoleLine ? undefined : roleLine, ...paragraphs)
  return { changed: next !== existing, instructions: next }
}

/**
 * Fetch the live Bot organization snapshot (`GET /api/v1/chief/bot-org`) from Core.
 * Best-effort: returns `undefined` on network/404/parse errors so the host degrades cleanly.
 */
export async function fetchBotOrg({ hubUrl, chiefToken, fetchImpl = fetch } = {}) {
  if (typeof hubUrl !== 'string' || hubUrl === '' || typeof chiefToken !== 'string' || chiefToken === '') {
    return undefined
  }
  try {
    const r = await fetchImpl(`${hubUrl.replace(/\/+$/, '')}/api/v1/chief/bot-org`, {
      method: 'GET',
      headers: { authorization: 'Bearer ' + chiefToken },
      signal: AbortSignal.timeout(10_000),
    })
    if (!r.ok) return undefined
    const out = await r.json().catch(() => null)
    if (!out || typeof out !== 'object' || !Array.isArray(out.members)) return undefined
    return out
  } catch {
    return undefined
  }
}

/**
 * Fetch the canonical server Bot Registry export (`GET /api/v1/chief/bot-registry`) from Core.
 * Best-effort: returns `undefined` on network/404/parse errors so the host falls back to `bot-org` / local DS-Bot state.
 */
export async function fetchBotRegistry({ hubUrl, chiefToken, fetchImpl = fetch } = {}) {
  if (typeof hubUrl !== 'string' || hubUrl === '' || typeof chiefToken !== 'string' || chiefToken === '') {
    return undefined
  }
  try {
    const r = await fetchImpl(`${hubUrl.replace(/\/+$/, '')}/api/v1/chief/bot-registry`, {
      method: 'GET',
      headers: { authorization: 'Bearer ' + chiefToken },
      signal: AbortSignal.timeout(10_000),
    })
    if (!r.ok) return undefined
    const out = await r.json().catch(() => null)
    if (!out || typeof out !== 'object' || !Array.isArray(out.bots)) return undefined
    return out
  } catch {
    return undefined
  }
}

/**
 * Resolve one Bot's authoritative prompt/org metadata by preferring the server Bot Registry snapshot
 * (`GET /api/v1/chief/bot-registry`) and seamlessly falling back to `bot-org` and local DS-Bot state.
 */
export function resolveBotMetaFromRegistry({ bot, fallbackKind, registrySnapshot, orgSnapshot } = {}) {
  const botId = typeof bot?.id === 'string' && bot.id !== '' ? bot.id : undefined
  const regBots = Array.isArray(registrySnapshot?.bots) ? registrySnapshot.bots : []
  const regEntry = botId ? regBots.find((b) => b && b.id === botId) : undefined
  const orgMembers = Array.isArray(orgSnapshot?.members) ? orgSnapshot.members : []
  const orgMember = botId ? orgMembers.find((m) => m && m.id === botId) : undefined

  const reportsTo = regEntry?.reportsTo ?? orgMember?.reportsTo ?? 'chief'
  const regSup = reportsTo && reportsTo !== 'chief' ? regBots.find((b) => b && b.id === reportsTo) : undefined
  const orgSup = reportsTo && reportsTo !== 'chief' ? orgMembers.find((m) => m && m.id === reportsTo) : undefined
  const chiefEntry = regBots.find((b) => b && b.id === 'chief')
  const supervisorName = regEntry?.supervisorName
    ?? orgMember?.supervisorName
    ?? (reportsTo === 'chief'
      ? (chiefEntry?.name ?? orgSnapshot?.chief?.name ?? 'Anywhere')
      : (regSup?.name ?? orgSup?.name ?? reportsTo))

  const subordinates = Array.isArray(regEntry?.subordinates)
    ? regEntry.subordinates
        .filter((s) => s && s.kind !== 'monitor' && s.kind !== 'reporter')
        .map((s) => ({
          id: s.id,
          name: s.name,
          kind: s.kind,
          ...(s.profilePath ? { profilePath: s.profilePath } : {}),
        }))
    : (botId
        ? orgMembers
            .filter((m) => m && m.reportsTo === botId && m.kind !== 'monitor' && m.kind !== 'reporter')
            .map((m) => ({ id: m.id, name: m.name, kind: m.kind, profilePath: m.profilePath, summary: m.summary }))
        : [])

  const roleHint = (typeof regEntry?.role === 'string' && regEntry.role.trim() !== '' ? regEntry.role.trim() : undefined)
    ?? (typeof bot?.brief === 'string' && bot.brief.trim() !== '' && bot.brief.trim() !== DEFAULT_BOT_ROLE ? bot.brief.trim() : undefined)
    ?? (typeof bot?.role === 'string' && bot.role.trim() !== '' && bot.role.trim() !== DEFAULT_BOT_ROLE && bot.role.trim() !== PROJECT_BOT_ROLE ? bot.role.trim() : undefined)
  const profilePath = regEntry?.profilePath ?? orgMember?.profilePath
  const memoryPath = regEntry?.memoryPath ?? orgMember?.memoryPath
  const executionMode = regEntry?.executionMode ?? registrySnapshot?.defaultExecutionMode
  const executorKind = regEntry?.executorKind

  return {
    botId,
    botName: regEntry?.name ?? orgMember?.name ?? (typeof bot?.name === 'string' && bot.name.trim() !== '' ? bot.name.trim() : botId),
    kind: regEntry?.kind ?? orgMember?.kind ?? fallbackKind,
    ...(roleHint ? { role: roleHint } : {}),
    reportsTo,
    supervisorName,
    orgDocPath: orgSnapshot?.orgDocPath ?? 'bots/org',
    ...(profilePath ? { profilePath } : {}),
    ...(memoryPath ? { memoryPath } : {}),
    ...(executionMode ? { executionMode } : {}),
    ...(executorKind ? { executorKind } : {}),
    subordinates,
  }
}

/**
 * Compute an idempotent DS-Bot `update-bot` patch from an authoritative server Bot Registry entry.
 * Keeps Chief's internal DS-Bot sentinel name (`Chief`) untouched so host restarts always locate Chief,
 * never writes a model id unknown to the local DSH provider (e.g. a Claude/Codex model while rebound),
 * and preserves platform base instructions ahead of the user's custom instructions.
 */
/** DS-Bot `updateBot` silently truncates `name` to 40 chars and `role` to 24 chars (and stores `role`, not `brief`). */
const DSH_BOT_NAME_MAX_LEN = 40
const DSH_BOT_ROLE_MAX_LEN = 24
const DSH_VALID_COLOR_RE = /^(?:#[0-9a-f]{6}|[a-z][a-z0-9_-]{1,23})$/i

export function reconcileBotFromRegistry({
  bot,
  regEntry,
  provider,
  isChief = false,
  baseInstructions = '',
  availableModels,
} = {}) {
  if (!bot || typeof bot !== 'object' || !regEntry || typeof regEntry !== 'object') {
    return { changed: false, patch: {} }
  }
  const isSystemWorker = regEntry.kind === 'monitor' || regEntry.kind === 'reporter'
  const patch = {}
  const regName = typeof regEntry.name === 'string' ? regEntry.name.trim().slice(0, DSH_BOT_NAME_MAX_LEN).trim() : ''
  const curName = String(bot.name ?? '').trim().slice(0, DSH_BOT_NAME_MAX_LEN).trim()
  if (!isChief && !isSystemWorker && regName !== '' && regName !== curName) {
    patch.name = regName
  }
  const rawRegRole = typeof regEntry.role === 'string' ? regEntry.role.trim() : ''
  const regRole = rawRegRole.slice(0, DSH_BOT_ROLE_MAX_LEN).trim()
  const curRole = String(bot.role ?? bot.brief ?? '').trim().slice(0, DSH_BOT_ROLE_MAX_LEN).trim()
  if (!isSystemWorker && regRole !== '' && regRole !== DEFAULT_BOT_ROLE && regRole !== curRole) {
    patch.role = regRole
  }
  const regColor = typeof regEntry.color === 'string' ? regEntry.color.trim() : ''
  if (!isSystemWorker && regColor !== '' && DSH_VALID_COLOR_RE.test(regColor) && regColor !== String(bot.color ?? '').trim()) {
    patch.color = regColor
  }
  const regModel = typeof regEntry.model === 'string' ? regEntry.model.trim() : ''
  if (regModel !== '' && typeof provider === 'string' && provider !== '') {
    const bare = bareModel(provider, regModel) ?? regModel
    const known = Array.isArray(availableModels)
      ? new Set(availableModels.map((m) => (typeof m === 'string' ? m : String(m?.id ?? ''))).filter(Boolean))
      : undefined
    const modelAccepted = !known || known.size === 0 || known.has(bare)
    if (modelAccepted) {
      const wantRef = modelRef(provider, bare)
      if (wantRef !== undefined && wantRef !== String(bot.model ?? '').trim()) {
        patch.model = wantRef
      }
    }
  }
  const regEffort = typeof regEntry.effort === 'string' ? regEntry.effort.trim() : ''
  if (regEffort !== '' && regEffort !== String(bot.effort ?? '').trim()) {
    const targetBareModel = bareModel(provider, patch.model ?? bot.model)
    const modelEntry = Array.isArray(availableModels) && targetBareModel
      ? availableModels.find((m) => typeof m === 'object' && m !== null && String(m.id ?? '') === targetBareModel)
      : undefined
    const allowedEfforts = Array.isArray(modelEntry?.efforts)
      ? modelEntry.efforts
          .map((e) => (typeof e === 'string' ? e : String(e?.id ?? '')).trim())
          .filter(Boolean)
      : []
    if (allowedEfforts.length === 0) {
      patch.effort = regEffort
    } else {
      const matched = allowedEfforts.find((e) => e.toLowerCase() === regEffort.toLowerCase())
      if (matched !== undefined && matched !== String(bot.effort ?? '').trim()) {
        patch.effort = matched
      }
    }
  }
  const regInstructions = !isSystemWorker && typeof regEntry.instructions === 'string' ? regEntry.instructions.trim() : ''
  if (regInstructions !== '') {
    const roleLine = !isChief && rawRegRole !== '' ? `职责：${rawRegRole}` : undefined
    const hasRoleLine = roleLine !== undefined && regInstructions.includes(roleLine)
    const composed = joinInstructions(baseInstructions, hasRoleLine ? undefined : roleLine, regInstructions)
    if (composed !== '' && composed !== String(bot.instructions ?? '').trim()) {
      patch.instructions = composed
    }
  }
  return { changed: Object.keys(patch).length > 0, patch }
}

/**
 * Mount the platform MCP server on one Bot's agent scope (idempotent: an agent that already publishes
 * `mcp__anywhere__*` with the same `fingerprint` is left alone, and concurrent calls for the same agent
 * serialize cleanly). When `fingerprint` changes (e.g. a Project Bot's project defaults or routingHint
 * changed), the previous MCP fork is disposed and re-mounted so `tools/list` refreshes live.
 */
export async function ensureBotTools({ sessionController, mcpClient, bot, config, requiredTool = ANYWHERE_MCP_TOOL, fingerprint }) {
  const sessionId = typeof bot?.sessionId === 'string' && bot.sessionId !== '' ? bot.sessionId : bot?.id
  if (typeof sessionId !== 'string' || sessionId === '') throw new Error('E_BOT_NO_SESSION')
  const resolved = await sessionController.resolveAgent(sessionId)
  const agent = resolved?.agent
  if (agent === undefined || agent === null) {
    const rawErr = resolved?.error
    const detail = rawErr instanceof Error
      ? rawErr.message
      : (rawErr !== null && typeof rawErr === 'object' && typeof rawErr.message === 'string' ? rawErr.message : '')
    const rawCode = rawErr !== null && typeof rawErr === 'object' && typeof rawErr.code === 'string' ? rawErr.code : undefined
    const msg = detail !== '' ? `E_BOT_AGENT_UNAVAILABLE: ${detail}` : 'E_BOT_AGENT_UNAVAILABLE'
    throw Object.assign(new Error(msg), {
      code: 'E_AGENT_UNAVAILABLE',
      details: { sessionId, ...(rawCode ? { causeCode: rawCode } : {}) },
      ...(rawErr instanceof Error ? { cause: rawErr } : {}),
    })
  }
  const toolNames = () => agent.ctx.get('tools').definitions(agent).map(tool => tool.name)
  const needsMount = () => {
    if (!toolNames().includes(requiredTool)) return true
    if (fingerprint !== undefined) {
      const held = mountedBotForks.get(agent)
      if (held && held.fingerprint !== fingerprint) return true
    }
    return false
  }
  if (needsMount()) {
    let pending = inFlightBotMounts.get(agent)
    if (pending === undefined) {
      pending = Promise.resolve()
        .then(async () => {
          const prev = mountedBotForks.get(agent)
          const fpChanged = fingerprint !== undefined && prev !== undefined && prev.fingerprint !== fingerprint
          if (fpChanged && typeof prev?.fork?.dispose === 'function') {
            await Promise.resolve(prev.fork.dispose()).catch(() => undefined)
            mountedBotForks.delete(agent)
          }
          if (!toolNames().includes(requiredTool) || fpChanged) {
            const fork = agent.ctx.plugin(mcpClient, config)
            await fork.await()
            mountedBotForks.set(agent, { fork, fingerprint })
          }
        })
        .finally(() => {
          if (inFlightBotMounts.get(agent) === pending) inFlightBotMounts.delete(agent)
        })
      inFlightBotMounts.set(agent, pending)
    }
    await pending
  }
  const names = toolNames()
  if (!names.includes(requiredTool)) throw new Error('E_BOT_TOOLS_UNAVAILABLE')
  return { agent, toolNames: names }
}

function parseDshBotError(reason) {
  const idx = reason.indexOf('{')
  if (idx >= 0) {
    try {
      const parsed = JSON.parse(reason.slice(idx))
      if (parsed && typeof parsed === 'object') {
        return {
          botCode: typeof parsed.code === 'string' ? parsed.code : undefined,
          botMessage: typeof parsed.message === 'string' ? parsed.message.trim() : undefined,
        }
      }
    } catch { /* truncated JSON: fall back to regex */ }
  }
  const msgMatch = /"message"\s*:\s*"([^"]+)"/.exec(reason)
  const codeMatch = /"code"\s*:\s*"([^"]+)"/.exec(reason)
  return {
    botCode: codeMatch?.[1],
    botMessage: msgMatch?.[1]?.trim(),
  }
}

/**
 * The `bot.create` command: DS-Bot creates (and persists) the Bot, the platform tools are mounted on
 * its agent scope, then the host state is refreshed so every device sees the new Bot. Returns the
 * identity the device node needs to declare its `server-bot` agent.
 */
export function makeCreateBot({
  api,
  ensureBotTools: mountTools,
  refresh,
  provider,
  defaultModel,
  platformInstructions,
  subordinateBotInstructions,
  buildSubordinateBotInstructions,
  projectBotInstructions,
  buildProjectBotInstructions,
  projectWorkDir,
  workDir,
  onBeforeCreate,
  onAfterCreate,
  onCreateFailed,
}) {
  return async function createBot(input = {}) {
    const isProjBot = input.role === PROJECT_BOT_BRIEF || input.role === PROJECT_BOT_ROLE || Boolean(input.projectMeta?.projectId)
    const projectMeta = input.projectMeta && typeof input.projectMeta === 'object' ? input.projectMeta : undefined
    const computedProjectInstructions = isProjBot && typeof buildProjectBotInstructions === 'function'
      ? buildProjectBotInstructions(projectMeta)
      : projectBotInstructions
    const computedSubordinateInstructions = !isProjBot && typeof buildSubordinateBotInstructions === 'function'
      ? buildSubordinateBotInstructions(input)
      : subordinateBotInstructions
    const effectiveInstructions = isProjBot && typeof computedProjectInstructions === 'string' && computedProjectInstructions !== ''
      ? computedProjectInstructions
      : (typeof computedSubordinateInstructions === 'string' && computedSubordinateInstructions !== ''
          ? computedSubordinateInstructions
          : platformInstructions)
    const effectiveWorkDir = isProjBot && typeof projectWorkDir === 'string' && projectWorkDir !== ''
      ? projectWorkDir
      : workDir
    const createIntent = {
      kind: isProjBot ? 'project-bot' : 'subordinate-bot',
      name: input.name,
      role: typeof input.role === 'string' && input.role.trim() !== '' ? input.role.trim() : undefined,
      instructions: typeof input.instructions === 'string' && input.instructions.trim() !== '' ? input.instructions.trim() : undefined,
      projectMeta,
    }
    onBeforeCreate?.(createIntent)
    let bot
    try {
      bot = await api('create-bot', buildCreateBotPayload({
        name: input.name, role: input.role, color: input.color, instructions: input.instructions,
        model: input.model, effort: input.effort, provider, defaultModel,
        platformInstructions: effectiveInstructions, workDir: effectiveWorkDir,
      }))
    } catch (error) {
      onCreateFailed?.(createIntent)
      // DS-Bot uses `bot/refused` for ALL non-internal refusals (duplicate name, unavailable model/effort, invalid name/workDir, etc.).
      // Map only true duplicate-name errors to E_CONFLICT/E_BOT_NAME_TAKEN; preserve the actual refusal message for other refusals.
      const reason = error instanceof Error ? error.message : String(error)
      const { botCode, botMessage } = parseDshBotError(reason)
      const detail = (botMessage || reason).slice(0, 240)
      if (/already exists/i.test(detail)) {
        throw Object.assign(new Error('E_BOT_NAME_TAKEN'), {
          code: 'E_CONFLICT',
          details: { reason: 'bot_name_taken', detail },
        })
      }
      if (botCode === 'bot/refused' || botCode === 'bot/invalid' || /bot\/(refused|invalid)/i.test(reason)) {
        throw Object.assign(new Error(detail), {
          code: 'E_VALIDATION',
          details: { reason: 'bot_refused', ...(botCode ? { botCode } : {}) },
        })
      }
      throw error
    }
    onAfterCreate?.(bot, createIntent)
    await mountTools(bot, projectMeta)
    void refresh()
    const duty = extractBotDuty(bot) ?? (typeof input.role === 'string' && input.role.trim() !== '' ? input.role.trim() : undefined)
    return { botId: bot.id, agentId: bot.id, name: bot.name, ...(duty !== undefined ? { role: duty } : {}), model: bareModel(provider, bot.model), effort: bot.effort, sessionId: bot.sessionId ?? bot.id }
  }
}

/**
 * Which `server-bot` agents the DS-Bot Bot list is missing, and which known ones were renamed or had their
 * duty/model updated. The Chief is already declared by the host, so it is never duplicated here.
 */
export function planBotAgentSync({ agents, bots, chiefName = CHIEF_BOT_NAME, normalizeModel }) {
  const known = new Map((agents ?? []).map(agent => [agent.id, agent]))
  const seen = new Set()
  const add = [], rename = [], update = []
  for (const bot of botList(bots)) {
    const id = typeof bot.id === 'string' ? bot.id : ''
    // Only platform Bots are advertised as agents. DS-Bot also holds other bots (device-agent helpers created by the
    // old per-session path, bots made in DS-Bot's own UI); they are not part of this platform's Bot list.
    if (id === '' || bot.name === chiefName || bot.role !== DEFAULT_BOT_ROLE || seen.has(id)) continue
    seen.add(id)
    const name = typeof bot.name === 'string' && bot.name !== '' ? bot.name : id
    const model = typeof bot.model === 'string' && bot.model !== '' ? bot.model : undefined
    const role = extractBotDuty(bot)
    const normalizedModel = typeof normalizeModel === 'function' ? normalizeModel(model) : model
    const agent = known.get(id)
    if (agent === undefined) {
      add.push({ id, name, ...(model !== undefined ? { model } : {}), ...(role !== undefined ? { role } : {}) })
    } else {
      if (agent.name !== name) rename.push({ agent, name })
      const roleDiff = role !== undefined && agent.role !== role
      const modelDiff = normalizedModel !== undefined && agent.model !== normalizedModel
      if (agent.name !== name || roleDiff || modelDiff) {
        update.push({
          agent,
          name,
          ...(role !== undefined ? { role } : {}),
          ...(normalizedModel !== undefined ? { model: normalizedModel } : {}),
        })
      }
    }
  }
  return { add, rename, update }
}

/**
 * Drop `server-bot` agents whose Bot no longer exists in the runtime snapshot (a Bot deleted through DS-Bot).
 * Without this, a deletion would leave a ghost declaration until the host restarts. Returns whether anything changed.
 */
export function removeMissingBotAgents({ agents, bots, chiefName = CHIEF_BOT_NAME }) {
  const live = new Set(botList(bots).filter(bot => typeof bot.id === 'string' && bot.id !== '' && bot.name !== chiefName).map(bot => bot.id))
  let changed = false
  for (const agent of [...agents]) {
    if (agent.kind === 'server-bot' && !live.has(agent.id)) {
      agents.splice(agents.indexOf(agent), 1)
      try { agent.adapter?.detach?.() } catch { /* best effort */ }
      changed = true
    }
  }
  return changed
}

/**
 * Request a restricted monitor-bot MCP token (and tool-policy registration) from Core using the Chief's token.
 * Best-effort: returns `undefined` when the hub is temporarily unreachable so `refresh()` can retry later.
 */
export async function provisionMonitorBotToken({ hubUrl, chiefToken, agentId, fetchImpl = fetch } = {}) {
  if (typeof hubUrl !== 'string' || hubUrl === '' || typeof chiefToken !== 'string' || chiefToken === '' || typeof agentId !== 'string' || agentId === '') {
    return undefined
  }
  try {
    const r = await fetchImpl(`${hubUrl.replace(/\/+$/, '')}/api/v1/chief/monitor-bot`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + chiefToken },
      body: JSON.stringify({ agentId }),
      signal: AbortSignal.timeout(10_000),
    })
    if (!r.ok) return undefined
    const out = await r.json().catch(() => null)
    return typeof out?.token === 'string' && out.token !== '' ? out.token : undefined
  } catch {
    return undefined
  }
}

/**
 * Ensure the built-in `信息源Bot` exists in DS-Bot on a Chief host and obtain its restricted Anywhere MCP token.
 * Idempotent across host restarts: reuses an existing `信息源Bot` (or legacy `监控员`) and migrates its name in place.
 */
export async function ensureMonitorBot({
  api,
  provider = '',
  defaultModel,
  monitorInstructions = '',
  workDir,
  configuredBotId,
  configuredToken,
  hubUrl,
  chiefToken,
  fetchImpl = fetch,
  onBeforeCreate,
  onAfterCreate,
  onCreateFailed,
} = {}) {
  const state = await api('state', { locale: 'zh' })
  const bots = botList(state?.bots)
  let bot = (typeof configuredBotId === 'string' && configuredBotId !== '' ? botByRef(bots, configuredBotId) : undefined)
    ?? bots.find(b => b.role === DEFAULT_BOT_ROLE && b.name === MONITOR_BOT_NAME)
    ?? bots.find(b => b.role === DEFAULT_BOT_ROLE && isMonitorBotName(b.name))
  if (bot === undefined) {
    const createIntent = { kind: 'monitor', name: MONITOR_BOT_NAME, role: MONITOR_BOT_BRIEF }
    onBeforeCreate?.(createIntent)
    try {
      bot = await api('create-bot', buildCreateBotPayload({
        name: MONITOR_BOT_NAME,
        role: MONITOR_BOT_BRIEF,
        instructions: '',
        provider,
        defaultModel,
        platformInstructions: monitorInstructions,
        workDir,
      }))
      onAfterCreate?.(bot, createIntent)
    } catch (error) {
      onCreateFailed?.(createIntent)
      throw error
    }
  } else {
    const patch = {}
    if (bot.name !== MONITOR_BOT_NAME) {
      patch.name = MONITOR_BOT_NAME
    }
    if (typeof defaultModel === 'string' && defaultModel !== '') {
      const fallbackModel = modelRef(provider, defaultModel)
      const currentModel = typeof bot.model === 'string' ? bot.model : ''
      if (fallbackModel !== undefined && (currentModel === '' || (provider !== '' && !currentModel.startsWith(provider + '/')))) {
        patch.model = fallbackModel
      }
    }
    const desiredInstructions = typeof monitorInstructions === 'string' && monitorInstructions.trim() !== ''
      ? joinInstructions(monitorInstructions, `职责：${MONITOR_BOT_BRIEF}`)
      : ''
    if (desiredInstructions !== '' && bot.instructions !== desiredInstructions) {
      patch.instructions = desiredInstructions
    }
    if (Object.keys(patch).length > 0) {
      await api('update-bot', { id: bot.id, ...patch })
      Object.assign(bot, patch)
    }
  }
  const token = (typeof configuredToken === 'string' && configuredToken !== '')
    ? configuredToken
    : await provisionMonitorBotToken({ hubUrl, chiefToken, agentId: bot.id, fetchImpl })
  return { bot, monitorAgentId: bot.id, monitorToken: token }
}

/**
 * Request a restricted reporter-bot MCP token (and tool-policy registration) from Core using the Chief's token.
 * Best-effort: returns `undefined` when the hub is temporarily unreachable so `refresh()` can retry later.
 */
export async function provisionReporterBotToken({ hubUrl, chiefToken, agentId, fetchImpl = fetch } = {}) {
  if (typeof hubUrl !== 'string' || hubUrl === '' || typeof chiefToken !== 'string' || chiefToken === '' || typeof agentId !== 'string' || agentId === '') {
    return undefined
  }
  try {
    const r = await fetchImpl(`${hubUrl.replace(/\/+$/, '')}/api/v1/chief/reporter-bot`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + chiefToken },
      body: JSON.stringify({ agentId }),
      signal: AbortSignal.timeout(10_000),
    })
    if (!r.ok) return undefined
    const out = await r.json().catch(() => null)
    return typeof out?.token === 'string' && out.token !== '' ? out.token : undefined
  } catch {
    return undefined
  }
}

/**
 * Ensure the built-in `简报Bot` exists in DS-Bot on a Chief host and obtain its restricted Anywhere MCP token.
 * Idempotent across host restarts: reuses an existing `简报Bot` (or legacy `报告员`) and migrates its name in place.
 */
export async function ensureReporterBot({
  api,
  provider = '',
  defaultModel,
  reporterInstructions = '',
  workDir,
  configuredBotId,
  configuredToken,
  hubUrl,
  chiefToken,
  fetchImpl = fetch,
  onBeforeCreate,
  onAfterCreate,
  onCreateFailed,
} = {}) {
  const state = await api('state', { locale: 'zh' })
  const bots = botList(state?.bots)
  let bot = (typeof configuredBotId === 'string' && configuredBotId !== '' ? botByRef(bots, configuredBotId) : undefined)
    ?? bots.find(b => b.role === DEFAULT_BOT_ROLE && b.name === REPORTER_BOT_NAME)
    ?? bots.find(b => b.role === DEFAULT_BOT_ROLE && isReporterBotName(b.name))
  if (bot === undefined) {
    const createIntent = { kind: 'reporter', name: REPORTER_BOT_NAME, role: REPORTER_BOT_BRIEF }
    onBeforeCreate?.(createIntent)
    try {
      bot = await api('create-bot', buildCreateBotPayload({
        name: REPORTER_BOT_NAME,
        role: REPORTER_BOT_BRIEF,
        instructions: '',
        provider,
        defaultModel,
        platformInstructions: reporterInstructions,
        workDir,
      }))
      onAfterCreate?.(bot, createIntent)
    } catch (error) {
      onCreateFailed?.(createIntent)
      throw error
    }
  } else {
    const patch = {}
    if (bot.name !== REPORTER_BOT_NAME) {
      patch.name = REPORTER_BOT_NAME
    }
    if (typeof defaultModel === 'string' && defaultModel !== '') {
      const fallbackModel = modelRef(provider, defaultModel)
      const currentModel = typeof bot.model === 'string' ? bot.model : ''
      if (fallbackModel !== undefined && (currentModel === '' || (provider !== '' && !currentModel.startsWith(provider + '/')))) {
        patch.model = fallbackModel
      }
    }
    // Keep the built-in reporter Bot's editable instructions synced with the latest platform role line across upgrades.
    const desiredInstructions = typeof reporterInstructions === 'string' && reporterInstructions.trim() !== ''
      ? joinInstructions(reporterInstructions, `职责：${REPORTER_BOT_BRIEF}`)
      : ''
    if (desiredInstructions !== '' && bot.instructions !== desiredInstructions) {
      patch.instructions = desiredInstructions
    }
    if (Object.keys(patch).length > 0) {
      await api('update-bot', { id: bot.id, ...patch })
      Object.assign(bot, patch)
    }
  }
  const token = (typeof configuredToken === 'string' && configuredToken !== '')
    ? configuredToken
    : await provisionReporterBotToken({ hubUrl, chiefToken, agentId: bot.id, fetchImpl })
  return { bot, reporterAgentId: bot.id, reporterToken: token }
}

function hasKnownBotId(knownProjectBotIds, bot) {
  if (!knownProjectBotIds) return false
  const id = typeof bot?.id === 'string' && bot.id !== '' ? bot.id : undefined
  const botId = typeof bot?.botId === 'string' && bot.botId !== '' ? bot.botId : undefined
  const sid = typeof bot?.sessionId === 'string' && bot.sessionId !== '' ? bot.sessionId : undefined
  if (knownProjectBotIds instanceof Map || knownProjectBotIds instanceof Set) {
    return (id !== undefined && knownProjectBotIds.has(id))
      || (botId !== undefined && knownProjectBotIds.has(botId))
      || (sid !== undefined && knownProjectBotIds.has(sid))
  }
  if (Array.isArray(knownProjectBotIds)) {
    return (id !== undefined && knownProjectBotIds.includes(id))
      || (botId !== undefined && knownProjectBotIds.includes(botId))
      || (sid !== undefined && knownProjectBotIds.includes(sid))
  }
  return false
}

/**
 * Identify a Managed Project Bot fail-closed from Core's registry or DS-Bot's role/brief/instructions markers
 * (including during `create-bot` before Core commits `projects.bot_agent_id` to Postgres, and on session bindings).
 */
export function isProjectBot(bot, knownProjectBotIds) {
  if (bot === undefined || bot === null || typeof bot !== 'object') return false
  if (hasKnownBotId(knownProjectBotIds, bot)) return true
  if (bot.brief === PROJECT_BOT_BRIEF || bot.role === PROJECT_BOT_ROLE || bot.role === PROJECT_BOT_BRIEF) return true
  if (bot.botBrief === PROJECT_BOT_BRIEF || bot.botRole === PROJECT_BOT_ROLE || bot.botRole === PROJECT_BOT_BRIEF || bot.isProjectBotHint === true) return true
  if (typeof bot.projectId === 'string' && bot.projectId.trim() !== '') return true
  if (typeof bot.instructions === 'string' && bot.instructions.includes(`职责：${PROJECT_BOT_BRIEF}`)) return true
  return false
}

/**
 * Fetch active/paused Managed Project Bot descriptors from Core (`GET /api/v1/chief/project-bots`).
 * Best-effort: returns `undefined` on 404/network/parse errors so callers can degrade fail-closed.
 */
export async function fetchProjectBots({ hubUrl, chiefToken, fetchImpl = fetch } = {}) {
  if (typeof hubUrl !== 'string' || hubUrl === '' || typeof chiefToken !== 'string' || chiefToken === '') {
    return undefined
  }
  try {
    const r = await fetchImpl(`${hubUrl.replace(/\/+$/, '')}/api/v1/chief/project-bots`, {
      method: 'GET',
      headers: { authorization: 'Bearer ' + chiefToken },
      signal: AbortSignal.timeout(10_000),
    })
    if (!r.ok) return undefined
    const out = await r.json().catch(() => null)
    const rawList = Array.isArray(out?.projectBots)
      ? out.projectBots
      : (Array.isArray(out?.bots) ? out.bots : (Array.isArray(out) ? out : undefined))
    if (!Array.isArray(rawList)) return undefined
    return rawList.filter((item) =>
      item !== null && typeof item === 'object'
      && typeof item.projectId === 'string' && item.projectId !== ''
      && typeof item.botAgentId === 'string' && item.botAgentId !== '')
  } catch {
    return undefined
  }
}

/**
 * Request a restricted project-bot MCP token (and 14-tool policy registration) from Core using the Chief's token.
 * Best-effort: returns `undefined` when Core is unreachable or the project binding is not committed yet.
 */
export async function provisionProjectBot({ hubUrl, chiefToken, agentId, projectId, fetchImpl = fetch } = {}) {
  if (
    typeof hubUrl !== 'string' || hubUrl === ''
    || typeof chiefToken !== 'string' || chiefToken === ''
    || typeof agentId !== 'string' || agentId === ''
    || typeof projectId !== 'string' || projectId === ''
  ) {
    return undefined
  }
  try {
    const r = await fetchImpl(`${hubUrl.replace(/\/+$/, '')}/api/v1/chief/project-bot`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + chiefToken },
      body: JSON.stringify({ agentId, projectId }),
      signal: AbortSignal.timeout(10_000),
    })
    if (!r.ok) return undefined
    const out = await r.json().catch(() => null)
    if (typeof out?.token !== 'string' || out.token === '') return undefined
    return {
      agentId: typeof out.agentId === 'string' && out.agentId !== '' ? out.agentId : agentId,
      projectId: typeof out.projectId === 'string' && out.projectId !== '' ? out.projectId : projectId,
      token: out.token,
      tools: Array.isArray(out.tools) ? out.tools.filter((t) => typeof t === 'string') : [],
    }
  } catch {
    return undefined
  }
}

export async function provisionProjectBotToken(opts = {}) {
  const provisioned = await provisionProjectBot(opts)
  return provisioned?.token
}

/**
 * Request an independent, revocable custom-bot MCP token (`bot_kind='custom'`) from Core using the Chief's token.
 * Best-effort: returns `undefined` when Core is unreachable or rejects provisioning (callers MUST fail closed).
 */
export async function provisionCustomBot({ hubUrl, chiefToken, agentId, botKind = 'custom', fetchImpl = fetch } = {}) {
  if (
    typeof hubUrl !== 'string' || hubUrl === ''
    || typeof chiefToken !== 'string' || chiefToken === ''
    || typeof agentId !== 'string' || agentId === ''
  ) {
    return undefined
  }
  try {
    const r = await fetchImpl(`${hubUrl.replace(/\/+$/, '')}/api/v1/chief/custom-bot`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + chiefToken },
      body: JSON.stringify({ agentId, botKind }),
      signal: AbortSignal.timeout(10_000),
    })
    if (!r.ok) return undefined
    const out = await r.json().catch(() => null)
    if (typeof out?.token !== 'string' || out.token === '') return undefined
    return {
      agentId: typeof out.agentId === 'string' && out.agentId !== '' ? out.agentId : agentId,
      botKind: typeof out.botKind === 'string' && out.botKind !== '' ? out.botKind : botKind,
      token: out.token,
    }
  } catch {
    return undefined
  }
}

export async function provisionCustomBotToken(opts = {}) {
  const provisioned = await provisionCustomBot(opts)
  return provisioned?.token
}

/**
 * Apply one `runtime-state` Bot snapshot to the device's agent list. Returns whether anything changed,
 * so the caller only refreshes node.hello when a Bot was added or renamed (a repeated snapshot is a
 * no-op: no duplicate agents, no refresh storm).
 */
export function runBotAgentSync({ agents, bots, addAgent, renameAgent, updateAgent, normalizeModel, chiefName = CHIEF_BOT_NAME }) {
  const { add, rename, update } = planBotAgentSync({ agents, bots, chiefName, normalizeModel })
  if (typeof updateAgent === 'function') {
    if (add.length === 0 && update.length === 0) return false
    for (const spec of add) agents.push(addAgent(spec))
    for (const change of update) updateAgent(change.agent, change)
    return true
  }
  if (add.length === 0 && rename.length === 0) return false
  for (const spec of add) agents.push(addAgent(spec))
  for (const change of rename) renameAgent(change.agent, change.name)
  return true
}

// ── worker sessions (monitor worker round) ─────────────────────────────────────────────────────────────────────
/**
 * The monitor Bot a worker-session request addresses: the caller's explicit `botId` first, then the configured monitor
 * agent id, then the built-in 信息源Bot (or legacy 监控员). Undefined = the runtime has no monitor Bot, so no worker session can exist.
 */
export function selectMonitorWorkerBot({ bots, botId, monitorAgentId, monitorName = MONITOR_BOT_NAME, defaultRole = DEFAULT_BOT_ROLE } = {}) {
  const list = botList(bots)
  const byId = (id) => (typeof id === 'string' && id !== '' ? list.find(bot => bot.id === id) : undefined)
  const matchesName = (name) => (monitorName === MONITOR_BOT_NAME ? isMonitorBotName(name) : name === monitorName)
  return byId(botId) ?? byId(monitorAgentId) ?? list.find(bot => bot.role === defaultRole && matchesName(bot.name))
}

/**
 * The reporter Bot a periodic report worker-session request addresses.
 * Strictly returns only a Reporter bot (never hijacks 信息源Bot or another bot if `botId` belongs to them).
 */
export function selectReporterWorkerBot({ bots, botId, reporterAgentId, reporterName = REPORTER_BOT_NAME, defaultRole = DEFAULT_BOT_ROLE } = {}) {
  const list = botList(bots)
  const matchesName = (name) => (reporterName === REPORTER_BOT_NAME ? isReporterBotName(name) : name === reporterName)
  const isReporter = (bot) => Boolean(
    bot && typeof bot === 'object' && (
      (typeof reporterAgentId === 'string' && reporterAgentId !== '' && (bot.id === reporterAgentId || bot.sessionId === reporterAgentId)) ||
      (bot.role === defaultRole && matchesName(bot.name))
    )
  )
  const reporters = list.filter(isReporter)
  if (typeof botId === 'string' && botId !== '') {
    const exactReporter = reporters.find(bot => bot.id === botId || bot.sessionId === botId)
    if (exactReporter !== undefined) return exactReporter
    const nonReporterMatch = list.find(bot => bot.id === botId || bot.sessionId === botId)
    if (nonReporterMatch !== undefined) return undefined
    if (!matchesName(botId)) return undefined
  }
  const byId = (id) => (typeof id === 'string' && id !== '' ? reporters.find(bot => bot.id === id) : undefined)
  return byId(reporterAgentId) ?? reporters[0]
}

/**
 * Determine whether a worker `open` request explicitly targets the built-in Reporter bot.
 * Requires a non-empty string `requestedBotId` so `undefined === undefined` can never hijack
 * a default monitor worker `open` when `reporterAgentId` or `targetReporter.sessionId` is unset.
 */
export function shouldUseReporterWorker({
  requestedBotId,
  targetReporter,
  reporterAgentId,
  reporterName = REPORTER_BOT_NAME,
  defaultRole = DEFAULT_BOT_ROLE,
} = {}) {
  const hasRequestedBotId = typeof requestedBotId === 'string' && requestedBotId !== ''
  if (!hasRequestedBotId || targetReporter === undefined || targetReporter === null || typeof targetReporter !== 'object') {
    return false
  }
  const matchesName = (name) => (reporterName === REPORTER_BOT_NAME ? isReporterBotName(name) : name === reporterName)
  const hasReporterAgentId = typeof reporterAgentId === 'string' && reporterAgentId !== ''
  const targetIsReporter =
    (hasReporterAgentId && (targetReporter.id === reporterAgentId || targetReporter.sessionId === reporterAgentId)) ||
    (targetReporter.role === defaultRole && matchesName(targetReporter.name))
  if (!targetIsReporter) return false
  return (
    requestedBotId === targetReporter.id ||
    requestedBotId === targetReporter.sessionId ||
    (hasReporterAgentId && requestedBotId === reporterAgentId) ||
    matchesName(requestedBotId)
  )
}

/**
 * Create one EXTRA native session for the monitor Bot and mount its read-only platform tools on it (monitor worker
 * round). The native session is the isolated context a source window is processed in — it is never the Bot's permanent
 * conversation. Steps: create the session, name it (best effort), obtain the restricted monitor MCP config when the
 * host has none, then mount the platform tools whose read-only prefix the caller locks afterwards.
 *
 * Throws `E_DSH_MONITOR_POLICY` when no restricted monitor MCP configuration exists (a worker session must never run
 * without its source_* tools); the half-created native session is archived best-effort first.
 *
 * @returns {Promise<{sessionId: string, botId?: string, agent?: object}>}
 */
export async function createMonitorWorkerSession({ controller, sessionTitle, bot, title, cwd, mcpClient, config, requiredTool, provisionToken, mountTools, workspaceRegistry } = {}) {
  if (controller === undefined || controller === null || typeof controller.create !== 'function') {
    throw Object.assign(new Error('the runtime has no session controller'), { code: 'E_DSH_SESSION_CONTROLLER' })
  }
  const created = await controller.create({ cwd: cwd ?? process.cwd() })
  const sessionId = created?.sessionId
  if (typeof sessionId !== 'string' || sessionId === '') {
    throw Object.assign(new Error('the runtime created no session'), { code: 'E_DSH_SESSION_NOT_CREATED' })
  }
  // A rename failure only costs the display title: the window identity is the platform session id.
  if (typeof title === 'string' && title !== '' && sessionTitle !== undefined && typeof sessionTitle.rename === 'function') {
    try {
      const resolved = typeof controller.resolveAgent === 'function' ? await controller.resolveAgent(sessionId) : undefined
      const session = resolved?.agent?.session
      if (session !== undefined && session !== null) sessionTitle.rename(session, title)
    } catch { /* best effort */ }
  }
  let monitorConfig = config
  if (monitorConfig === undefined && typeof provisionToken === 'function') {
    const agentId = typeof bot?.id === 'string' ? bot.id : ''
    if (agentId !== '') monitorConfig = await provisionToken(agentId)
  }
  if (monitorConfig === undefined) {
    await archiveQuietly(workspaceRegistry, sessionId)
    throw Object.assign(new Error('E_DSH_MONITOR_POLICY'), { code: 'E_DSH_MONITOR_POLICY' })
  }
  try {
    // `ensureBotTools` resolves the agent by `bot.sessionId`; naming the NEW native session is what mounts the
    // restricted `mcp__anywhere__*` tool set on this conversation instead of on the Bot's permanent one.
    const mounted = await mountTools({ sessionController: controller, mcpClient, bot: { ...(bot ?? {}), sessionId }, config: monitorConfig, requiredTool })
    return { sessionId, ...(typeof bot?.id === 'string' && bot.id !== '' ? { botId: bot.id } : {}), ...(mounted?.agent !== undefined ? { agent: mounted.agent } : {}) }
  } catch (error) {
    await archiveQuietly(workspaceRegistry, sessionId)
    throw error
  }
}

/** Best-effort archive of a half-created native session; never masks the caller's own failure. */
async function archiveQuietly(workspaceRegistry, sessionId) {
  if (workspaceRegistry === undefined || typeof workspaceRegistry.archiveSession !== 'function') return
  try { await workspaceRegistry.archiveSession(sessionId, { stopActivity: true }) } catch { /* best effort */ }
}

async function disposeWorkerAgentQuietly(liveAgent, sessionId, rootCtx) {
  unregisterSessionLlmToolFilter(rootCtx, sessionId, liveAgent?.id)
  if (!liveAgent || typeof liveAgent !== 'object') return
  await disposeBotTools(liveAgent)
  const disposeFn = typeof liveAgent?.ctx?.scope?.dispose === 'function'
    ? () => liveAgent.ctx.scope.dispose()
    : (typeof liveAgent?.dispose === 'function' ? () => liveAgent.dispose() : undefined)
  if (!disposeFn) return
  let timer
  try {
    await Promise.race([
      Promise.resolve().then(disposeFn).catch(() => undefined),
      new Promise((resolve) => {
        timer = setTimeout(resolve, 3_000)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/**
 * Archive the native session behind one pinned worker binding (the host `stop` path). Archiving stops the window's
 * running work; when the archive call is unavailable/fails the activity is stopped instead, and the live worker agent's
 * Cordis scope, MCP client fork, and LLM tool filter are disposed so completed worker rounds never leak RAM.
 * The Bot's permanent conversation is never touched.
 */
export async function closePinnedWorkerSession({ held, workspaceRegistry, controller, agents, rootCtx } = {}) {
  if (held === undefined || held === null || held.pinned !== true) return { archived: false, closed: false }
  const sessionId = typeof held.sessionId === 'string' && held.sessionId !== '' ? held.sessionId : undefined
  if (sessionId === undefined) return { archived: false, closed: true }
  const liveAgent = typeof agents?.get === 'function' ? agents.get(sessionId) : undefined
  let archived = false
  if (workspaceRegistry !== undefined && typeof workspaceRegistry.archiveSession === 'function') {
    try {
      await workspaceRegistry.archiveSession(sessionId, { stopActivity: true })
      archived = true
    } catch { /* fall through to stopping the activity only */ }
  }
  if (!archived && controller !== undefined && controller !== null && typeof controller.cancel === 'function') {
    try { await controller.cancel({ sessionId }) } catch { /* the binding is closed either way */ }
  }
  await disposeWorkerAgentQuietly(liveAgent, sessionId, rootCtx)
  return { archived, closed: true }
}

/**
 * Replace one stopped worker binding with a closed tombstone and bound the tombstone set. A tombstone keeps the
 * archived native session id so a late delivery to the stopped platform session fails with `E_SESSION_ARCHIVED`
 * instead of falling back to the Bot's permanent conversation (`nativeFor`'s chief fallback).
 */
export function rememberClosedBinding(bindings, platformSessionId, held, maxClosed = 512) {
  bindings.set(platformSessionId, { ...held, closed: true })
  if (bindings.size <= maxClosed) return
  for (const [id, binding] of bindings) {
    if (id === platformSessionId || binding?.closed !== true) continue
    bindings.delete(id)
    if (bindings.size <= maxClosed) return
  }
}

// ── Platform Bot kickoff interception (replaces DS-Bot's built-in `[Bot team setup]` kickoff prompt) ───────────

/** Normalize a Bot display name the same way DS-Bot cleans & compares Bot names (`trim().slice(0, 40)`). */
export function normalizeBotNameKey(name) {
  if (typeof name !== 'string') return ''
  return name.trim().slice(0, 40).replace(/\s+/g, ' ').toLowerCase()
}

function extractMessageText(message) {
  if (!message || typeof message !== 'object') return ''
  if (typeof message.content === 'string') return message.content
  if (!Array.isArray(message.content)) return ''
  return message.content
    .filter((block) => block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
}

/** True for DS-Bot's automatic Bot creation kickoff (`source.kind === 'bot'`, `source.role === 'kickoff'`, non-room). */
export function isBotKickoffMessage(message) {
  return Boolean(
    message
    && typeof message === 'object'
    && message.role === 'user'
    && message.source?.kind === 'bot'
    && message.source?.role === 'kickoff'
    && !message.source?.roomId,
  )
}

/** True when DS-Bot's kickoff is Chief's rare `AFTER_USER` variant (user wrote before model became ready). */
export function isAfterUserKickoffMessage(message) {
  if (!isBotKickoffMessage(message)) return false
  return /their message above has no answer yet/i.test(extractMessageText(message))
}

/**
 * Intercept DS-Bot's automatic `[Bot team setup]` kickoff inside DSH's `agent/pre-step` waterfall (registered
 * outermost with `{ prepend: true }`):
 * - `{ action: 'suppress' }` (e.g. built-in `信息源Bot` / `简报Bot`): notifies DS-Bot's `resume.js` via
 *   `agent/inbox/discarded` so the queued delivery is forgotten, and returns `{ kind: 'enter', messages: [] }`
 *   without calling `next()` so the turn completes cleanly with zero LLM calls.
 * - `{ action: 'rewrite', text }`: lets downstream pre-step listeners attach normal context, then swaps the
 *   DS-Bot kickoff message body for the platform-native initialization prompt while preserving `source.role === 'kickoff'`
 *   and `source.exchangeId` for DS-Bot's turn/resume/part bookkeeping and tagging `source.anywhereKind`.
 */
export function installBotKickoffInterceptor({
  ctx,
  resolveKickoff,
  createUserMessage,
  sourceKind = 'anywhere-bot-kickoff',
} = {}) {
  if (!ctx || typeof ctx.on !== 'function' || typeof resolveKickoff !== 'function') {
    return () => {}
  }
  const discardForResume = (agent, message) => {
    if (typeof ctx.emit !== 'function') return
    try {
      ctx.emit('agent/inbox/discarded', { agent, message })
    } catch {
      /* best effort */
    }
  }
  const listener = async (payload, next) => {
    const incoming = Array.isArray(payload?.messages) ? payload.messages : []
    const kickoffs = incoming.filter(isBotKickoffMessage)
    if (kickoffs.length === 0) return next()

    const decisions = new Map()
    const decisionsByExchangeId = new Map()
    for (const orig of kickoffs) {
      const resolved = await resolveKickoff({
        agent: payload.agent,
        message: orig,
        afterUser: isAfterUserKickoffMessage(orig),
        signal: payload.signal,
      })
      if (resolved && typeof resolved === 'object') {
        decisions.set(orig, resolved)
        const exId = typeof orig.source?.exchangeId === 'string' && orig.source.exchangeId !== '' ? orig.source.exchangeId : ''
        if (exId) decisionsByExchangeId.set(exId, resolved)
      }
    }
    if (decisions.size === 0) return next()

    const actionFor = (msg) => {
      const direct = decisions.get(msg)
      if (direct) return direct
      if (isBotKickoffMessage(msg)) {
        const exId = typeof msg.source?.exchangeId === 'string' && msg.source.exchangeId !== '' ? msg.source.exchangeId : ''
        if (exId) return decisionsByExchangeId.get(exId)
      }
      return undefined
    }

    if (incoming.every((msg) => actionFor(msg)?.action === 'suppress')) {
      for (const orig of kickoffs) discardForResume(payload.agent, orig)
      return { kind: 'enter', messages: [] }
    }

    const decision = await next()
    if (!decision || decision.kind === 'reject' || payload.signal?.aborted || !Array.isArray(decision.messages)) {
      return decision
    }

    const nextMessages = []
    for (const msg of decision.messages) {
      const action = actionFor(msg)
      if (!action) {
        nextMessages.push(msg)
        continue
      }
      if (action.action === 'suppress') {
        discardForResume(payload.agent, msg)
        continue
      }
      if (action.action === 'rewrite' && typeof action.text === 'string' && action.text.trim() !== '') {
        const nextSource = {
          ...(msg.source && typeof msg.source === 'object' ? msg.source : {}),
          anywhereKind: sourceKind,
        }
        const replacement = typeof createUserMessage === 'function'
          ? createUserMessage({ content: [{ type: 'text', text: action.text }], source: nextSource })
          : { ...msg, role: 'user', content: [{ type: 'text', text: action.text }], source: nextSource }
        nextMessages.push(replacement)
        continue
      }
      nextMessages.push(msg)
    }
    return { ...decision, messages: nextMessages }
  }
  return ctx.on('agent/pre-step', listener, { prepend: true })
}

// ── Runtime hygiene: DS-Bot skill filter, profile-update / handoff / restart / compaction sanitizers ─────────

/** DS-Bot bundled skills that target features absent from AnywhereAI (e.g. DS-Bot group chats / `group_goal`). */
export const BLOCKED_DS_BOT_SKILLS = new Set([
  'goal-grill',
])

const filteredSkillRegistries = new WeakSet()

/**
 * Wrap DSH's host-plane `skills` registry idempotently to hide blocked DS-Bot skills (`goal-grill`) from both
 * `dsh-tool-skill` (model catalog) and slash/skill listing (`host-commands.mjs`), while leaving `office` /
 * `office-tools` and user/shared Markdown skills untouched.
 */
export function installBlockedSkillsFilter(ctx, blockedNames = BLOCKED_DS_BOT_SKILLS) {
  const skills = typeof ctx?.get === 'function' ? ctx.get('skills') : ctx?.skills
  if (!skills || typeof skills !== 'object') return false
  if (filteredSkillRegistries.has(skills)) return true
  const blocked = blockedNames instanceof Set ? blockedNames : new Set(Array.isArray(blockedNames) ? blockedNames : [])
  if (blocked.size === 0) return false
  filteredSkillRegistries.add(skills)

  if (typeof skills.snapshot === 'function') {
    const origSnapshot = skills.snapshot.bind(skills)
    skills.snapshot = async (options) => {
      const snap = await origSnapshot(options)
      if (!snap || !Array.isArray(snap.skills)) return snap
      const filtered = snap.skills.filter((item) => !blocked.has(item?.name))
      return filtered.length === snap.skills.length ? snap : { ...snap, skills: filtered }
    }
  }
  if (typeof skills.list === 'function') {
    const origList = skills.list.bind(skills)
    skills.list = async (options) => {
      const items = await origList(options)
      if (!Array.isArray(items)) return items
      return items.filter((item) => !blocked.has(item?.name))
    }
  }
  if (typeof skills.get === 'function') {
    const origGet = skills.get.bind(skills)
    skills.get = async (name, options) => {
      if (blocked.has(name)) return undefined
      return origGet(name, options)
    }
  }
  if (typeof skills.invalidateCache === 'function') {
    try { skills.invalidateCache() } catch { /* ignore */ }
  }
  return true
}

/**
 * De-brand DS-Bot / DeepSeek Harness runtime framing (compaction prompts, handoff notes, pause/restart notices)
 * into AnywhereAI terminology while preserving every structural heading (`## Goals`, etc.), `[part N #seq]` anchor,
 * and `read_own_chat` recall reference.
 */
export function sanitizeRuntimeBridgeText(text) {
  if (typeof text !== 'string' || text === '') return text
  return text
    .replaceAll(
      "read_group_chat shows the group's latest messages, and read_own_chat your own chat.",
      'read_own_chat searches every part of your own chat.',
    )
    .replaceAll(
      'This request comes from DS Bot, not from the user',
      'This request comes from AnywhereAI, not from the user',
    )
    .replaceAll('DS Bot put this note together', 'AnywhereAI put this note together')
    .replaceAll('DS Bot moved ', 'AnywhereAI moved ')
    .replaceAll('DS Bot paused your turn', 'AnywhereAI paused your turn')
    .replace(/\bDeepSeek Harness\b/g, 'AnywhereAI')
    .replace(/\bDS Bot\b/g, 'AnywhereAI')
}

/** True when an assistant reply is the intentional silent-absorption marker (`[NO_REPLY]` / `[PASS]`). */
export function isSilentNoReplyText(text) {
  if (typeof text !== 'string') return false
  const clean = text.trim().replace(/^`+|`+$/g, '').trim()
  return /^\[(?:NO_REPLY|PASS)\](?:[^\s\p{P}\p{S}]?[\s\p{P}\p{S}]*)$/iu.test(clean)
}

/** True for a DS-Bot `[Reply from ...]` relay whose body is strictly `[NO_REPLY]` / `[PASS]`. */
export function isSilentBotReplyMessage(message) {
  if (!message || typeof message !== 'object' || message.role !== 'user') return false
  if (message.source?.kind !== 'bot' || message.source?.roomId) return false
  const raw = extractMessageText(message).trim()
  if (raw === '') return false
  const isReplyRole = message.source?.role === 'reply'
  const isRelayReply = message.source?.form === 'relay' && raw.startsWith('[Reply from ')
  if (!isReplyRole && !isRelayReply) return false
  const nl = raw.indexOf('\n')
  const body = nl >= 0 && raw.startsWith('[Reply from ') ? raw.slice(nl + 1).trim() : raw
  return isSilentNoReplyText(body)
}

/** True for DS-Bot's automatic profile/instructions update notice (`source.kind === 'bot'`, `source.role === 'update'`). */
export function isBotProfileUpdateMessage(message) {
  return Boolean(
    message
    && typeof message === 'object'
    && message.role === 'user'
    && message.source?.kind === 'bot'
    && message.source?.role === 'update'
    && !message.source?.roomId,
  )
}

function isRuntimeGeneratedBotNotice(message) {
  if (!message || typeof message !== 'object' || message.source?.kind !== 'bot') return false
  const role = message.source?.role
  if (role === 'handoff' || message.source?.handoff === true || role === 'resume' || role === 'continue') {
    return true
  }
  const text = extractMessageText(message)
  return text.startsWith('DS Bot paused your turn') || text.startsWith('[Handoff ')
}

function sanitizeMessageBlocks(message, { headerOnly = false } = {}) {
  const rewriteText = (raw) => {
    if (typeof raw !== 'string' || raw === '') return raw
    if (!headerOnly) return sanitizeRuntimeBridgeText(raw)
    const nl = raw.indexOf('\n')
    const head = nl === -1 ? raw : raw.slice(0, nl)
    const rest = nl === -1 ? '' : raw.slice(nl)
    const nextHead = sanitizeRuntimeBridgeText(head)
    return nextHead === head ? raw : `${nextHead}${rest}`
  }

  if (typeof message.content === 'string') {
    const next = rewriteText(message.content)
    return next === message.content ? message : { ...message, content: next }
  }
  if (!Array.isArray(message.content)) return message
  let changed = false
  const nextContent = message.content.map((block) => {
    if (!block || typeof block !== 'object' || block.type !== 'text' || typeof block.text !== 'string') return block
    const next = rewriteText(block.text)
    if (next === block.text) return block
    changed = true
    return { ...block, text: next }
  })
  return changed ? { ...message, content: nextContent } : message
}

const DEFAULT_STRIPPED_CLOCK_KINDS = new Set(['time-context', 'ds-bot-time-context'])

/**
 * Unified root-level `agent/pre-step` filter for Bot runtime messages:
 * 1) Handles `role === 'update'` notices via `resolveUpdate` (suppresses internal startup/upgrade syncs & builtin
 *    workers; rewrites user-initiated profile/instruction edits into a concise Chinese platform update notice).
 * 2) Strips redundant/conflicting DSH & DS-Bot clock injections (`time-context`, `ds-bot-time-context`).
 * 3) De-brands DS-Bot handoff/resume/pause/restart runtime framing while preserving all anchors & user content.
 */
export function installBotRuntimeMessageFilter({
  ctx,
  resolveUpdate,
  createUserMessage,
  updateSourceKind = 'anywhere-bot-update',
  stripTimeContextKinds = DEFAULT_STRIPPED_CLOCK_KINDS,
} = {}) {
  if (!ctx || typeof ctx.on !== 'function') return () => {}
  const discardForResume = (agent, message) => {
    if (typeof ctx.emit !== 'function') return
    try {
      ctx.emit('agent/inbox/discarded', { agent, message })
    } catch {
      /* best effort */
    }
  }

  const listener = async (payload, next) => {
    const incoming = Array.isArray(payload?.messages) ? payload.messages : []
    const silentReplies = incoming.filter(isSilentBotReplyMessage)
    const updates = typeof resolveUpdate === 'function' ? incoming.filter(isBotProfileUpdateMessage) : []

    const decisions = new Map()
    const decisionsByExchangeId = new Map()
    for (const orig of silentReplies) {
      decisions.set(orig, { action: 'suppress' })
      const exId = typeof orig.source?.exchangeId === 'string' && orig.source.exchangeId !== '' ? orig.source.exchangeId : ''
      if (exId) decisionsByExchangeId.set(exId, { action: 'suppress' })
    }
    for (const orig of updates) {
      const resolved = await resolveUpdate({
        agent: payload.agent,
        message: orig,
        rawText: extractMessageText(orig),
        signal: payload.signal,
      })
      if (resolved && typeof resolved === 'object') {
        decisions.set(orig, resolved)
        const exId = typeof orig.source?.exchangeId === 'string' && orig.source.exchangeId !== '' ? orig.source.exchangeId : ''
        if (exId) decisionsByExchangeId.set(exId, resolved)
      }
    }

    const actionFor = (msg) => {
      const direct = decisions.get(msg)
      if (direct) return direct
      if (isSilentBotReplyMessage(msg)) return { action: 'suppress' }
      if (isBotProfileUpdateMessage(msg)) {
        const exId = typeof msg.source?.exchangeId === 'string' && msg.source.exchangeId !== '' ? msg.source.exchangeId : ''
        if (exId) return decisionsByExchangeId.get(exId)
      }
      return undefined
    }

    if ((updates.length > 0 || silentReplies.length > 0) && incoming.every((msg) => actionFor(msg)?.action === 'suppress')) {
      for (const orig of [...silentReplies, ...updates]) discardForResume(payload.agent, orig)
      return { kind: 'enter', messages: [] }
    }

    const decision = await next()
    if (!decision || decision.kind === 'reject' || payload.signal?.aborted || !Array.isArray(decision.messages)) {
      return decision
    }

    let changed = false
    const nextMessages = []
    for (const msg of decision.messages) {
      if (stripTimeContextKinds.has(msg?.source?.kind)) {
        changed = true
        continue
      }

      const action = actionFor(msg)
      if (action) {
        if (action.action === 'suppress') {
          discardForResume(payload.agent, msg)
          changed = true
          continue
        }
        if (action.action === 'rewrite' && typeof action.text === 'string' && action.text.trim() !== '') {
          const nextSource = {
            ...(msg.source && typeof msg.source === 'object' ? msg.source : {}),
            anywhereKind: updateSourceKind,
          }
          const replacement = typeof createUserMessage === 'function'
            ? createUserMessage({ content: [{ type: 'text', text: action.text }], source: nextSource })
            : { ...msg, role: 'user', content: [{ type: 'text', text: action.text }], source: nextSource }
          nextMessages.push(replacement)
          changed = true
          continue
        }
      }

      if (msg?.source?.kind === 'bot') {
        if (isRuntimeGeneratedBotNotice(msg)) {
          const cleaned = sanitizeMessageBlocks(msg, { headerOnly: false })
          if (cleaned !== msg) changed = true
          nextMessages.push(cleaned)
          continue
        }
        if (msg.source?.resumed === true || msg.source?.resent === true) {
          const cleaned = sanitizeMessageBlocks(msg, { headerOnly: true })
          if (cleaned !== msg) changed = true
          nextMessages.push(cleaned)
          continue
        }
      }

      nextMessages.push(msg)
    }

    return changed ? { ...decision, messages: nextMessages } : decision
  }

  return ctx.on('agent/pre-step', listener, { prepend: true })
}

const compactionSanitizersInstalled = new WeakSet()

/**
 * Sanitize DS-Bot compaction / handoff / steward LLM requests (`purpose === 'compaction'`) in place on `llm/stream`
 * so prompts reference AnywhereAI rather than DS Bot / DeepSeek Harness while keeping all structural headers intact.
 */
export function installCompactionPromptSanitizer(ctx) {
  const rootCtx = ctx?.root ?? ctx
  if (!rootCtx || typeof rootCtx.on !== 'function') return () => {}
  if (compactionSanitizersInstalled.has(rootCtx)) return () => {}
  compactionSanitizersInstalled.add(rootCtx)

  return rootCtx.on('llm/stream', (options, next) => {
    if (options?.purpose !== 'compaction') return next()
    let changed = false
    let nextSystem = options.system
    if (typeof options.system === 'string') {
      const cleaned = sanitizeRuntimeBridgeText(options.system)
      if (cleaned !== options.system) {
        nextSystem = cleaned
        changed = true
      }
    }
    let nextMessages = options.messages
    if (Array.isArray(options.messages) && options.messages.length > 0) {
      const lastIdx = options.messages.length - 1
      const lastMsg = options.messages[lastIdx]
      if (lastMsg && lastMsg.role === 'user') {
        const cleanedLast = sanitizeMessageBlocks(lastMsg, { headerOnly: false })
        if (cleanedLast !== lastMsg) {
          nextMessages = [...options.messages.slice(0, lastIdx), cleanedLast]
          changed = true
        }
      }
    }
    if (!changed) return next()
    const llm = (typeof rootCtx.get === 'function' ? rootCtx.get('llm') : undefined) ?? rootCtx.llm
    if (llm && typeof llm.stream === 'function') {
      return llm.stream({
        ...options,
        ...(nextSystem !== options.system ? { system: nextSystem } : {}),
        ...(nextMessages !== options.messages ? { messages: nextMessages } : {}),
      })
    }
    return next()
  })
}
