// Real DeviceNode + DSH/ds-bot Chief over the same authenticated WS as every other device. Own integration.
import { fork } from 'node:child_process'
import { mkdirSync, readFileSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { hostname, totalmem } from 'node:os'
import { fileURLToPath } from 'node:url'
import { DeviceNode, DraftEmitter, fileTokenStore, buildDeviceTools } from '@anywhereai/node'
import { ProtocolError } from '@anywhereai/protocol'
import { bufferUnroutedMessage, createDshAdapter } from './adapter.mjs'
import { bareModel, botList, removeMissingBotAgents, runBotAgentSync } from './bot-host.mjs'
import { providerConfig } from './provider.mjs'
import { HostChannel } from './channel.mjs'
import { ensurePairedBeforeStandby, writeChiefStatus } from './chief-lifecycle.mjs'

const root = process.env.AA_HOME
if (!root || !process.env.ANYWHERE_HUB_URL) throw new Error('AA_HOME and ANYWHERE_HUB_URL are required')
for (const d of ['home', 'node', 'workspace', 'vault', 'shell', 'dsh']) mkdirSync(join(root, d), { recursive: true, mode: 0o700 })
const store = fileTokenStore(join(root, 'node', 'device-token.json'))
const statusFile = join(root, 'node', 'status.json')
const isChief = process.env.AA_DSH_ROLE !== 'agent'

const hubBase = process.env.ANYWHERE_HUB_URL.replace(/\/+$/, '')
const url = new URL(process.env.ANYWHERE_HUB_URL); url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'; url.pathname = '/api/v1/link'
const currentSecrets = () => [process.env.AA_MODEL_API_KEY, process.env.DEEPSEEK_API_KEY, process.env.ANYWHERE_AGENT_TOKEN, process.env.AA_PAIR_CODE].filter(Boolean)
const recordStatus = (payload) => writeChiefStatus(statusFile, { hubUrl: hubBase, ...payload }, currentSecrets())

const fetchRemoteModelConfig = async () => {
  const token = process.env.ANYWHERE_AGENT_TOKEN
  if (!token) return { ok: false, status: 0, config: null }
  try {
    const res = await fetch(`${hubBase}/api/v1/chief/runtime-model`, {
      method: 'GET',
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    })
    if (!res.ok) return { ok: false, status: res.status, config: null }
    const body = await res.json()
    return { ok: true, status: res.status, config: body && typeof body === 'object' ? body : null }
  } catch {
    return { ok: false, status: 0, config: null }
  }
}

let standbyAborted = false
const onEarlyStop = () => { standbyAborted = true }
process.once('SIGTERM', onEarlyStop)
process.once('SIGINT', onEarlyStop)

// Pair BEFORE entering the model-standby loop so a 1-hour AA_PAIR_CODE never expires while waiting for Model API.
let pairedCreds
try {
  recordStatus({ state: 'pairing' })
  const paired = await ensurePairedBeforeStandby({
    hubBase,
    hubWsUrl: url.toString(),
    store,
    pairCode: process.env.AA_PAIR_CODE,
    isChief,
    hostName: hostname(),
    isAborted: () => standbyAborted,
  })
  pairedCreds = paired.credentials
  delete process.env.AA_PAIR_CODE
} catch (error) {
  if (standbyAborted) process.exit(0)
  const msg = error instanceof Error ? error.message : String(error)
  const code = (error && typeof error === 'object' && typeof error.code === 'string') ? error.code : 'E_CHIEF_PAIR_FAILED'
  recordStatus({ state: 'error', code, error: msg })
  console.error(JSON.stringify({ level: 'error', code: 'E_CHIEF_RUNTIME_START', reasonCode: code, error: msg }))
  process.exit(1)
}

let loadedRemoteModelStamp = 0
let loadedRemoteModelFingerprint = ''
const serializeModelCapabilitiesEnv = (raw) => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return ''
  const entries = Object.entries(raw)
    .filter(([k, v]) => typeof k === 'string' && k.trim() !== '' && v && typeof v === 'object')
    .sort(([a], [b]) => a.localeCompare(b))
  if (entries.length === 0) return ''
  return JSON.stringify(Object.fromEntries(entries))
}
const remoteModelFingerprint = (cfg) => {
  if (!cfg || typeof cfg !== 'object') return ''
  return JSON.stringify([
    cfg.protocol ?? '',
    cfg.wireApi ?? '',
    cfg.baseUrl ?? '',
    cfg.primaryModel ?? '',
    Array.isArray(cfg.models) ? cfg.models : [],
    serializeModelCapabilitiesEnv(cfg.modelCapabilities),
  ])
}
const hasEnvModelKey = Boolean(
  (process.env.AA_MODEL_KEY_ENV && process.env[process.env.AA_MODEL_KEY_ENV]) ||
  process.env.AA_MODEL_API_KEY ||
  process.env.DEEPSEEK_API_KEY,
)
if (!hasEnvModelKey && process.env.ANYWHERE_AGENT_TOKEN) {
  let announced = false
  let authWarned = false
  let lastHeartbeat = 0
  while (!standbyAborted) {
    const res = await fetchRemoteModelConfig()
    const remoteCfg = res.config
    if (remoteCfg?.configured && remoteCfg.baseUrl && remoteCfg.apiKey && remoteCfg.primaryModel) {
      process.env.AA_MODEL_PROVIDER = 'user-configured'
      process.env.AA_MODEL_PROTOCOL = remoteCfg.wireApi || (remoteCfg.protocol === 'anthropic' ? 'anthropic-messages' : 'openai-completions')
      process.env.AA_MODEL_BASE_URL = remoteCfg.baseUrl
      process.env.AA_MODEL_ID = remoteCfg.primaryModel
      process.env.AA_MODEL_LIST = Array.isArray(remoteCfg.models) && remoteCfg.models.length
        ? remoteCfg.models.join(',')
        : remoteCfg.primaryModel
      const capsJson = serializeModelCapabilitiesEnv(remoteCfg.modelCapabilities)
      if (capsJson) process.env.AA_MODEL_CAPABILITIES = capsJson
      else delete process.env.AA_MODEL_CAPABILITIES
      process.env.AA_MODEL_KEY_ENV = 'AA_MODEL_API_KEY'
      process.env.AA_MODEL_API_KEY = remoteCfg.apiKey
      loadedRemoteModelStamp = Number(remoteCfg.updatedAt) || 0
      loadedRemoteModelFingerprint = remoteModelFingerprint(remoteCfg)
      console.log(JSON.stringify({ level: 'info', status: 'model_loaded', model: remoteCfg.primaryModel }))
      break
    }
    if (res.status === 401 || res.status === 403) {
      recordStatus({ state: 'error', deviceId: pairedCreds?.deviceId, code: 'E_CHIEF_AGENT_TOKEN_INVALID', error: `ANYWHERE_AGENT_TOKEN rejected by hub (HTTP ${res.status})` })
      if (!authWarned) {
        authWarned = true
        console.error(JSON.stringify({ level: 'error', code: 'E_CHIEF_AGENT_TOKEN_INVALID', status: res.status, message: 'Chief agent token was rejected by hub; re-run install-server.sh to refresh credentials.' }))
      }
    } else {
      authWarned = false
      const now = Date.now()
      if (!announced || now - lastHeartbeat >= 30_000) {
        lastHeartbeat = now
        recordStatus({ state: 'awaiting_model', deviceId: pairedCreds?.deviceId, message: 'Chief paired and standing by for Model API.' })
      }
      if (!announced) {
        announced = true
        console.log(JSON.stringify({ level: 'info', status: 'awaiting_model', deviceId: pairedCreds?.deviceId, message: 'Chief standing by — configure Model API in the AnywhereAI client to activate.' }))
      }
    }
    await new Promise((r) => setTimeout(r, 5000))
  }
  if (standbyAborted) process.exit(0)
}
process.off('SIGTERM', onEarlyStop)
process.off('SIGINT', onEarlyStop)
recordStatus({ state: 'starting', deviceId: pairedCreds?.deviceId, model: process.env.AA_MODEL_ID || process.env.AA_CHIEF_MODEL || 'deepseek-flash' })

function resolveHostMaxOldSpaceMb() {
  const explicit = Number.parseInt(process.env.AA_CHIEF_HOST_MAX_OLD_SPACE_MB || '', 10)
  if (Number.isFinite(explicit) && explicit >= 192) return explicit
  if (typeof process.env.NODE_OPTIONS === 'string' && /--max-old-space-size(?:=|\s+)\d+/.test(process.env.NODE_OPTIONS)) {
    return undefined
  }
  let memMb = Math.floor(totalmem() / (1024 * 1024))
  if (process.platform === 'linux') {
    for (const p of ['/sys/fs/cgroup/memory.max', '/sys/fs/cgroup/memory/memory.limit_in_bytes']) {
      try {
        const raw = readFileSync(p, 'utf8').trim()
        if (raw && raw !== 'max') {
          const limMb = Math.floor(Number(raw) / (1024 * 1024))
          if (Number.isFinite(limMb) && limMb >= 256 && limMb < memMb) memMb = limMb
        }
      } catch { /* cgroup file absent */ }
    }
  }
  if (memMb <= 2600) return 384
  if (memMb <= 4600) return 640
  if (memMb <= 8600) return 1024
  return 1536
}

const hostEnv = {
  ...process.env,
  AA_VAULT: process.env.AA_VAULT || join(root,'vault'),
  HOME: join(root, 'home'),
  DSH_HOME: join(root, 'dsh'),
  VIPS_CONCURRENCY: process.env.VIPS_CONCURRENCY || '1',
  MALLOC_ARENA_MAX: process.env.MALLOC_ARENA_MAX || '2',
}; delete hostEnv.AA_PAIR_CODE
const hostMaxOldSpaceMb = resolveHostMaxOldSpaceMb()
const hostExecArgv = ['--expose-internals', ...(hostMaxOldSpaceMb ? [`--max-old-space-size=${hostMaxOldSpaceMb}`] : [])]
const child = fork(fileURLToPath(new URL('./host.mjs', import.meta.url)), [], { cwd: join(root, 'workspace'), execArgv: hostExecArgv, env: hostEnv, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
const issuedSecrets = currentSecrets()
// Structured status only: never relay third-party logs containing request bodies or credentials.
child.stdout.on('data', () => {})
child.stderr.on('data', bytes => {
  // The host's own structured error/warn lines (payload-free diagnostics) are forwarded; third-party log bodies stay dropped.
  for (const line of String(bytes).split('\n')) {
    const text = line.trim()
    if (text === '') continue
    try {
      const record = JSON.parse(text)
      if (record && (record.level === 'error' || record.level === 'warn') && typeof record.code === 'string') {
        const serialized = JSON.stringify(record)
        if (!issuedSecrets.some(secret => serialized.includes(secret))) console.log(serialized)
      }
    } catch { /* not ours: drop */ }
  }
})
const provider = providerConfig()
const model = provider.model
let adapter
const channel = new HostChannel(child, {
  onExit() {
    // A dead engine must not remain advertised as an online agent.
    if (!stopping) {
      recordStatus({ state: 'error', deviceId: pairedCreds?.deviceId, code: 'E_CHIEF_HOST_EXIT', error: 'Chief DSH host process exited unexpectedly' })
      void stop().then(() => { process.exitCode = 1 })
    }
  },
})
const ready = channel.ready
const observeVault = params => node.link.request('core.vault.observe', params)
const providerModels = provider.plugin?.config?.models ?? provider.plugin?.config?.providers?.[provider.provider]?.models ?? [{ id: model, name: model }]
const catalog = { models: providerModels.map(m=>({id:String(m.id),name:String(m.name??m.id),...(Number.isFinite(m.contextWindow)&&m.contextWindow>0?{contextWindow:Math.round(m.contextWindow)}:{})})), model }
adapter = createDshAdapter({channel,DraftEmitter,model,role:process.env.AA_DSH_ROLE === 'agent' ? 'agent' : 'chief',forkSupported:process.env.AA_DSH_ROLE === 'agent',observeVault,catalog})
// Every non-Chief Bot is its own DSH agent: one adapter pinned to that Bot id over the same host process.
// Enable eagerResume so permanent Project Bot sessions restore their event observer on startup and background wakes
// never overflow the 512-frame `unrouted` buffer before the user opens the session.
const serverBotAgent = ({ id, name, role: botRole, model: botModel }) => ({ id, name, kind: 'server-bot', eagerResume: true, ...(botRole ? { role: botRole } : {}), ...(botModel ? { model: botModel } : {}), adapter: createDshAdapter({ channel, DraftEmitter, model: botModel || model, role: 'chief', fixedBotId: id, forkSupported: false, observeVault, catalog }) })
// The hub's `node.bot.create` path: DS-Bot creates (and persists) the Bot, the host pins the platform
// tools on it and answers with its identity; the node declares that identity as a `server-bot` agent.
// A create in flight is held out of the runtime-state mirror: node.bot.create declares it itself, so
// a feed refresh racing the create cannot add the same Bot twice.
const pendingBotNames = new Set()
const deletedBotIds = new Set()
const botHost = isChief ? {
  async delete(input) {
    const id = typeof input?.agentId === 'string' ? input.agentId : ''
    if (id) {
      deletedBotIds.add(id)
      if (botSyncTimer) { clearTimeout(botSyncTimer); botSyncTimer = undefined }
      if (pendingBots) pendingBots = botList(pendingBots).filter(b => b.id !== id)
    }
    try {
      const r = await channel.request('bot.delete', { agentId: input.agentId })
      return { deleted: r?.deleted === true }
    } catch (error) {
      const code = typeof error?.code === 'string' && /^E_[A-Z0-9_]+$/.test(error.code) ? error.code : 'E_INTERNAL'
      if (id && code !== 'E_NOT_FOUND') deletedBotIds.delete(id)
      throw new ProtocolError(code, error instanceof Error ? error.message : 'bot delete failed')
    }
  },
  async create(input) {
    if (typeof input?.name === 'string' && input.name !== '') pendingBotNames.add(input.name)
    // Capture early kickoff frames emitted by DS-Bot while `bot.create` awaits tool mounting,
    // before the new Bot's `createDshAdapter` subscribes to `channel.onMessage`.
    const earlyById = new Map()
    const offEarly = channel.onMessage((msg) => {
      if (msg && typeof msg.id === 'string' && msg.id !== '') {
        bufferUnroutedMessage(earlyById, msg.id, msg)
      }
    })
    let earlyDetached = false
    const detachEarly = () => {
      if (earlyDetached) return
      earlyDetached = true
      offEarly()
    }
    try {
      const r = await channel.request('bot.create', input)
      detachEarly()
      const agent = serverBotAgent({ id: r.agentId, name: r.name, ...(r.role ? { role: r.role } : {}), model: r.model ?? model })
      const targetIds = new Set([r.sessionId, r.agentId, r.botId].filter((id) => typeof id === 'string' && id !== ''))
      for (const id of targetIds) {
        for (const msg of earlyById.get(id) ?? []) agent.adapter.routeMessage(msg)
      }
      return { agent }
    } catch (error) {
      // Keep the runtime's platform-known code/message/details (E_CONFLICT for duplicate Bot name, E_VALIDATION for DS-Bot refusal):
      // the hub turns it into the right HTTP status and the UI explains the real reason instead of a generic conflict/failure.
      const code = typeof error?.code === 'string' && /^E_[A-Z0-9_]+$/.test(error.code) ? error.code : 'E_INTERNAL'
      const msg = error instanceof Error ? error.message : 'bot create failed'
      const rawDetails = error && typeof error === 'object' && error.details && typeof error.details === 'object' && !Array.isArray(error.details) ? error.details : undefined
      const details = rawDetails ?? (msg === 'E_BOT_NAME_TAKEN' ? { reason: 'bot_name_taken' } : undefined)
      throw new ProtocolError(code, msg, details)
    } finally {
      detachEarly()
      if (typeof input?.name === 'string') pendingBotNames.delete(input.name)
    }
  },
} : undefined
const location = key => ({ path: key === 'vault' ? process.env.AA_VAULT || join(root,key) : join(root, key), source: 'env' })
const locations = { home: location('home'), workspace: location('workspace'), vault: location('vault'), shellData: location('shell') }
// The built-in Super Agent is shown as `Anywhere`; DS-Bot keeps calling it Chief internally (host.mjs finds it by that name).
const agents = [{ id: isChief ? 'chief' : 'dsh', name: isChief ? 'Anywhere' : 'DSH', kind: isChief ? 'super' : 'local', model, eagerResume: true, adapter }]
const hostModeCapability = process.env.AA_HOST_ROLE === 'local' ? 'local-bot-host' : 'server-bot-host'
// Allow any user who installs CLI/ACP agents (Antigravity, Claude Code, Codex, Cursor, etc.) on this server
// to scan, enable, disable, and run them from the client just like on an ordinary desktop device.
const cliHomeDir = process.env.AA_CLI_HOME?.trim() || join(root, 'home')
const extraCliPathDirs = [
  ...(process.env.AA_CLI_PATH || '').split(delimiter),
  ...(process.env.AA_CLI_EXTRA_DIRS || '').split(delimiter),
].map((s) => s.trim()).filter(Boolean)
const cliExtraSearchDirs = [...new Set([
  ...extraCliPathDirs,
  join(cliHomeDir, '.gemini', 'bin'),
  join(cliHomeDir, '.local', 'bin'),
  join(root, '.gemini', 'bin'),
  join(root, '.local', 'bin'),
  '/opt/anywhereai/bin',
  '/usr/local/bin',
  '/usr/bin',
])]
const cliAgentHost = process.env.AA_DISABLE_CLI_SCAN === '1'
  ? undefined
  : {
      enabled: true,
      cliHomeDir,
      extraSearchDirs: cliExtraSearchDirs,
      cliEnv: { HOME: cliHomeDir },
    }
const node = new DeviceNode({ hubUrl: url.toString(), stateDir: join(root, 'node'), homeDir: join(root, 'home'), locations, store, tools: buildDeviceTools({ locations, homeDir: join(root, 'home'), env: process.env, exec: process.env.AA_DEVICE_EXEC === '1' }), device: { name: isChief ? 'AnywhereAI Super Agent' : 'AnywhereAI DSH', platform: process.platform === 'darwin' ? 'macos' : 'linux', os: { name: process.platform }, app: { name: isChief ? 'AnywhereAI Chief' : 'AnywhereAI DSH', version: '0.1.6' } }, agents, ...(botHost ? { botHost } : {}), ...(cliAgentHost ? { cliAgentHost } : {}), capabilities: [isChief ? 'chief' : 'dsh', 'dsh-host', ...(isChief ? [hostModeCapability] : [])], monitorAgentId: process.env.ANYWHERE_BOT_AGENT_ID, reporterAgentId: process.env.ANYWHERE_REPORTER_AGENT_ID, onMcpSync: async (payload) => { if (!stopping) await channel.request('mcp.sync', payload) }, log: (level, message, fields = {}) => { const line = JSON.stringify({ level, message, ...fields }); if (!issuedSecrets.some(secret => line.includes(secret))) console.log(line) } })
// DS-Bot keeps every created Bot in its own state, so the node mirrors that list into `node.hello`:
// a Bot missing from the agent list is added, a renamed one is updated, and only a real change refreshes.
const refreshAgents = async () => {
  await node.refreshAgents({ incremental: true })
  if (node.link.state() === 'online') void node.link.request('core.node.update', { node: node.buildHello() }).catch(() => undefined)
}
let botSyncTimer, pendingBots, botSyncBooted = false, nodeStarted = false, botsDirtyDuringStart = false
const applyBots = bots => {
  const visible = botList(bots).filter(bot => !pendingBotNames.has(bot.name) && !deletedBotIds.has(bot.id))
  const normalizeBotModel = raw => (raw ? (bareModel(provider.provider, raw) ?? model) : model)
  let changed = runBotAgentSync({
    agents,
    bots: visible,
    normalizeModel: normalizeBotModel,
    addAgent: spec => serverBotAgent({ id: spec.id, name: spec.name, ...(spec.role ? { role: spec.role } : {}), model: normalizeBotModel(spec.model) }),
    updateAgent: (agent, change) => {
      agent.name = change.name
      if (change.role !== undefined) agent.role = change.role
      if (change.model !== undefined) agent.model = change.model
    },
  })
  // A Bot deleted on the runtime must leave the declaration too (add/rename alone would keep a ghost agent).
  if (removeMissingBotAgents({ agents, bots: visible })) changed = true
  if (changed) {
    // Before `node.start()` finishes, `agents` is updated in place so `node.start()` declares all persisted
    // Bots in a single boot pass without racing a concurrent `refreshAgents()` + eager-resume burst.
    if (!nodeStarted) { botsDirtyDuringStart = true; return }
    void refreshAgents().catch(() => undefined)
  }
}
if (botHost) channel.onMessage(message => {
  if (message?.type !== 'runtime-state') return
  pendingBots = message.state?.bots ?? []
  // The boot snapshot is applied at once (before node.start), so a restart's first hello already
  // carries the persisted Bots; later snapshots are debounced because a feed burst is one state.
  if (!botSyncBooted) { botSyncBooted = true; applyBots(pendingBots); return }
  if (botSyncTimer) return
  botSyncTimer = setTimeout(() => { botSyncTimer = undefined; applyBots(pendingBots) }, 250)
  botSyncTimer.unref?.()
})
let stopping
// Stop DeviceNode BEFORE terminating host.mjs so active sessions close cleanly and `r.off`
// listeners detach before channel disposal rejects any in-flight IPC requests.
const stop = () => stopping ??= node.stop().catch(() => undefined).finally(() => channel.dispose()).then(() => { process.exitCode = 0 })
process.once('SIGTERM', () => void stop()); process.once('SIGINT', () => void stop())
try {
  if (!store.load()) { if (!process.env.AA_PAIR_CODE) throw new Error('AA_PAIR_CODE is required for initial pairing'); await node.link.pair(process.env.AA_PAIR_CODE) }
  // The pairing code is one use and is not inherited by the model host.
  delete process.env.AA_PAIR_CODE
  await ready
  botsDirtyDuringStart = false
  await node.start()
  nodeStarted = true
  recordStatus({ state: 'online', deviceId: pairedCreds?.deviceId, model })
  if (botsDirtyDuringStart && !stopping) {
    botsDirtyDuringStart = false
    void refreshAgents().catch(() => undefined)
  }
  const cachedMcpSync = node.getLatestMcpSync()
  if (cachedMcpSync && !stopping) {
    await channel.request('mcp.sync', cachedMcpSync).catch(() => undefined)
  }
  if (loadedRemoteModelStamp > 0 && process.env.ANYWHERE_AGENT_TOKEN) {
    const watchTimer = setInterval(async () => {
      if (stopping) return
      const next = (await fetchRemoteModelConfig()).config
      const nextStamp = Number(next?.updatedAt) || 0
      const nextFingerprint = remoteModelFingerprint(next)
      if (next?.configured && (nextStamp > loadedRemoteModelStamp || (nextFingerprint !== '' && nextFingerprint !== loadedRemoteModelFingerprint))) {
        console.log(JSON.stringify({ level: 'info', status: 'model_updated', message: 'Remote model configuration updated; restarting Chief cleanly.' }))
        clearInterval(watchTimer)
        void stop()
      }
    }, 10_000)
    watchTimer.unref?.()
  }
  console.log(JSON.stringify({ level: 'info', message: 'Chief DeviceNode started', hostname: hostname(), model }))
} catch (error) {
  const errMsg = error instanceof Error ? error.message : String(error)
  recordStatus({ state: 'error', deviceId: pairedCreds?.deviceId, code: 'E_CHIEF_RUNTIME_START', error: errMsg })
  console.error(JSON.stringify({ level: 'error', code: 'E_CHIEF_RUNTIME_START', error: errMsg }))
  await stop(); process.exitCode = 1
}
