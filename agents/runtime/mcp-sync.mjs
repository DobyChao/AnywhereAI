// Per-Super-Agent user MCP sync controller for DSH host.mjs.
// Isolates Chief, user-created server-bots, and Managed Project Bots via UnifiedMcpBridge while strictly excluding built-in workers.
import {
  BUILTIN_MONITOR_AGENT_ID,
  BUILTIN_MONITOR_BOT_NAME,
  BUILTIN_REPORTER_AGENT_ID,
  BUILTIN_REPORTER_BOT_NAME,
  NodeMcpSyncParamsSchema,
  isBuiltinWorkerBotName,
  isSuperAgentEligibleForMcp,
} from '@anywhereai/protocol'
import { UnifiedMcpBridge } from '@anywhereai/agents/core'
import { CHIEF_BOT_NAME, DEFAULT_BOT_ROLE, botList } from './bot-host.mjs'
import { resolveLiveAgent } from './host-commands.mjs'

const PREFIXED_REVISION_RE = /^(.*)-(\d+)$/
const NUMERIC_REVISION_RE = /^\d+$/

export function isMcpRevisionNewer(nextRevision, prevRevision, seenRevisions) {
  if (prevRevision === null || prevRevision === undefined) return true
  if (nextRevision === prevRevision || seenRevisions?.has(nextRevision)) return false
  if (NUMERIC_REVISION_RE.test(nextRevision) && NUMERIC_REVISION_RE.test(prevRevision)) {
    return BigInt(nextRevision) > BigInt(prevRevision)
  }
  const nextPref = PREFIXED_REVISION_RE.exec(nextRevision)
  const prevPref = PREFIXED_REVISION_RE.exec(prevRevision)
  if (nextPref && prevPref) {
    if (nextPref[1] === prevPref[1]) {
      return BigInt(nextPref[2]) > BigInt(prevPref[2])
    }
    return true
  }
  if (nextRevision === '0') return false
  return true
}

export function createHostMcpSyncController({
  ctx,
  api,
  chief,
  chiefId,
  getMonitorAgentId = () => undefined,
  getReporterAgentId = () => undefined,
  isMonitorBot = () => false,
  isReporterBot = () => false,
  projectBotsByAgentId,
  resolveAgent,
  lazyWakeNonChief = false,
  bridge: providedBridge,
  log,
} = {}) {
  const bridge = providedBridge ?? new UnifiedMcpBridge({
    log: log ?? {
      info: (msg) => ctx?.logger?.info?.(msg),
      warn: (msg) => ctx?.logger?.warn?.(msg),
    },
    monitorAgentId: getMonitorAgentId(),
    reporterAgentId: getReporterAgentId(),
  })

  const resolveAgentFn = resolveAgent ?? ((sessionId) => resolveLiveAgent(ctx, sessionId))

  let latestSync = null
  let lastRevision = null
  const seenRevisions = new Set()
  let syncQueue = Promise.resolve()

  const isEligible = (agentId, bot) => {
    const id = typeof agentId === 'string' ? agentId.trim() : ''
    if (!id) return false
    const monId = getMonitorAgentId()
    const repId = getReporterAgentId()
    if (
      id === BUILTIN_MONITOR_AGENT_ID ||
      id === BUILTIN_REPORTER_AGENT_ID ||
      id === BUILTIN_MONITOR_BOT_NAME ||
      id === BUILTIN_REPORTER_BOT_NAME ||
      isBuiltinWorkerBotName(id) ||
      (monId && id === monId) ||
      (repId && id === repId)
    ) {
      return false
    }
    if (bot) {
      if (isMonitorBot(bot) || isReporterBot(bot)) return false
    }
    return isSuperAgentEligibleForMcp(
      {
        id,
        kind: (id === 'chief' || id === 'dsh') ? 'super' : 'server-bot',
        name: bot?.name,
        role: bot?.role,
        projectId: bot?.projectId,
      },
      { monitorId: monId, reporterId: repId },
    )
  }

  const enqueue = (fn) => {
    const run = syncQueue.then(fn, fn)
    syncQueue = run.catch(() => undefined)
    return run
  }

  const syncLiveBot = async (agentId, bot, mounts, wakeIfMissing) => {
    if (!isEligible(agentId, bot)) {
      await bridge.unmountAgent(agentId)
      return
    }
    const desired = Array.isArray(mounts) ? mounts : []
    const alreadyMounted = bridge.mountedAgentIds().includes(agentId)
    if (desired.length === 0 && !alreadyMounted) return
    if (!wakeIfMissing && !alreadyMounted && desired.length === 0) return

    const sid = agentId === 'chief'
      ? (chiefId ?? chief?.sessionId ?? chief?.id)
      : (bot?.sessionId ?? bot?.id ?? agentId)
    if (typeof sid !== 'string' || sid === '') {
      if (desired.length === 0 && alreadyMounted) {
        await bridge.unmountAgent(agentId)
      }
      return
    }

    const liveAgent = !wakeIfMissing && typeof ctx?.get === 'function'
      ? ctx.get('agents')?.get?.(sid)
      : await resolveAgentFn(sid).catch(() => undefined)
    if (!liveAgent?.ctx) {
      if (desired.length === 0 && alreadyMounted) {
        await bridge.unmountAgent(agentId)
      }
      return
    }
    await bridge.syncAgent(agentId, liveAgent.ctx, desired)
  }

  return {
    bridge,
    hasMountedTool(agentId, toolName) {
      if (typeof agentId !== 'string' || agentId === '' || typeof toolName !== 'string' || toolName === '') return false
      return typeof bridge.hasMountedTool === 'function' ? bridge.hasMountedTool(agentId, toolName) : false
    },
    getLatestSync() {
      return latestSync
    },
    getStatus() {
      const out = {}
      for (const agentId of bridge.mountedAgentIds()) {
        out[agentId] = bridge.getAgentStatuses(agentId)
      }
      return { revision: lastRevision, agents: out }
    },
    handleSync(rawParams) {
      const parsed = NodeMcpSyncParamsSchema.safeParse(rawParams)
      if (!parsed.success) {
        throw Object.assign(new Error('invalid mcp.sync params'), { code: 'E_VALIDATION' })
      }
      const { agents, revision } = parsed.data
      return enqueue(async () => {
        if (!isMcpRevisionNewer(revision, lastRevision, seenRevisions)) {
          return {
            applied: false,
            agentCount: Object.keys(latestSync?.agents ?? {}).length,
            revision: lastRevision ?? revision,
          }
        }

        const sanitizedAgents = {}
        for (const [agentId, mounts] of Object.entries(agents)) {
          if (!isEligible(agentId, undefined)) continue
          sanitizedAgents[agentId] = [...mounts]
        }

        lastRevision = revision
        seenRevisions.add(revision)
        if (seenRevisions.size > 256) {
          const oldest = seenRevisions.values().next().value
          if (oldest !== undefined) seenRevisions.delete(oldest)
        }
        latestSync = { agents: sanitizedAgents, revision }

        // 1) Reconcile Chief (remote server uses 'chief'; desktop Local Edition uses 'dsh')
        await syncLiveBot('chief', chief, sanitizedAgents['chief'] ?? sanitizedAgents['dsh'] ?? [], true)

        // 2) Reconcile live user server-bots from DS-Bot state
        const state = await api('state', { locale: 'zh' }).catch(() => undefined)
        const hasValidStateBots =
          state !== undefined &&
          state !== null &&
          (Array.isArray(state.bots) || (typeof state.bots === 'object' && state.bots !== null))
        if (hasValidStateBots) {
          const liveIds = new Set(['chief'])
          for (const bot of botList(state.bots)) {
            const id = typeof bot.id === 'string' ? bot.id : ''
            if (!id || bot.name === CHIEF_BOT_NAME || bot.role !== DEFAULT_BOT_ROLE) continue
            if (!isEligible(id, bot)) {
              await bridge.unmountAgent(id)
              continue
            }
            liveIds.add(id)
            await syncLiveBot(id, bot, sanitizedAgents[id] ?? [], !lazyWakeNonChief)
          }

          // 3) Unmount any agent no longer present in DS-Bot state
          for (const mountedId of bridge.mountedAgentIds()) {
            if (!liveIds.has(mountedId)) {
              await bridge.unmountAgent(mountedId)
            }
          }
        }

        return {
          applied: true,
          agentCount: Object.keys(sanitizedAgents).length,
          revision,
        }
      })
    },
    syncBot(bot, agent) {
      if (!bot || !agent?.ctx) return Promise.resolve()
      const agentId = (bot.id === chief?.id || bot.name === CHIEF_BOT_NAME) ? 'chief' : bot.id
      if (typeof agentId !== 'string' || agentId === '') return Promise.resolve()
      if (latestSync === null && isEligible(agentId, bot)) return Promise.resolve()
      return enqueue(async () => {
        if (!isEligible(agentId, bot)) {
          await bridge.unmountAgent(agentId)
          return
        }
        if (latestSync === null) return
        const desired = latestSync.agents[agentId] ?? (agentId === 'chief' ? latestSync.agents['dsh'] : undefined) ?? []
        await bridge.syncAgent(agentId, agent.ctx, desired)
      })
    },
    unmountBot(agentId) {
      if (typeof agentId !== 'string' || agentId === '' || agentId === 'chief') return Promise.resolve()
      return enqueue(() => bridge.unmountAgent(agentId))
    },
    reconcileStateBots(bots) {
      return enqueue(async () => {
        const list = botList(bots)
        const liveBots = new Map()
        for (const bot of list) {
          const id = typeof bot.id === 'string' ? bot.id : ''
          if (!id || bot.name === CHIEF_BOT_NAME || bot.role !== DEFAULT_BOT_ROLE) continue
          if (isEligible(id, bot)) liveBots.set(id, bot)
        }
        for (const mountedId of bridge.mountedAgentIds()) {
          if (mountedId === 'chief') continue
          if (!liveBots.has(mountedId)) {
            await bridge.unmountAgent(mountedId)
          }
        }
        if (latestSync) {
          for (const [id, bot] of liveBots) {
            const desired = latestSync.agents[id]
            if (Array.isArray(desired) && desired.length > 0 && !bridge.mountedAgentIds().includes(id)) {
              await syncLiveBot(id, bot, desired, !lazyWakeNonChief)
            }
          }
        }
      })
    },
    close() {
      return enqueue(() => bridge.close())
    },
  }
}
