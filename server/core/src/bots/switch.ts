/**
 * Lossless Bot Execution Mode Switching Protocol (`server <-> local` / executor rebind, Outcome 5). Own work.
 *
 * Keeps session identity (`ses_*`), full `session_events` timeline (`last_seq`), turn count, long-term memory
 * (`bots/<id>/memory` & `memory`), open inbox cards (`acceptances`), pending durable wakes (`chief_wakes`),
 * and queued messages (`sessions.queue` + `deliveries.payload`) on Core PostgreSQL.
 * Switching ONLY rebinds the execution layer `(execution_mode, executor_kind, host_device_id, host_agent_id, engine_ref)`
 * after passing the mandatory Capability Parity Gate (`evaluateCapabilityParity`).
 */
import { CHIEF_BOT_ID } from '@anywhereai/docs'
import {
  ProtocolError,
  isExternalBotRoleAllowed,
  nativeModeForTier,
  resolveTierForNativeMode,
  type AgentDecl,
  type BotPermissionMode,
  type BotSwitchHandoffMode,
  type BotSwitchHandoffSummary,
  type BotSwitchModeRequest,
  type BotSwitchModeResult,
  type DeliverParams,
  type JsonValue,
  type NodeHello,
} from '@anywhereai/protocol'
import type { DocDeps } from '../docs/commit.ts'
import type { Hub } from '../hub/hub.ts'
import type { SessionRow } from '../store/rows.ts'
import { newId } from '../util/ids.ts'
import { evaluateCapabilityParity, filterAdaptivePlatformTools, resolveAcpDialectId, resolveExecutorCapabilities, resolveExecutorEngine } from './capabilities.ts'
import { buildExecutorTakeoverWakeText, requestOutgoingAgentHandover, writeSwitchHandoffDocument } from './handoff.ts'
import { inferExecutorKindForAgent, resolveDshAgent } from './registry.ts'

interface PreservedQueueEntry {
  inputId: string
  clientMessageId?: string | undefined
  text: string
  when: DeliverParams['when']
  attachments?: DeliverParams['attachments'] | undefined
  origin?: DeliverParams['origin'] | undefined
  preview?: string | undefined
  hidden?: boolean | undefined
}

async function loadPreservedQueueEntries(hub: Hub, sess: SessionRow): Promise<PreservedQueueEntry[]> {
  const rawItems = Array.isArray(sess.queue) ? (sess.queue as Array<Record<string, unknown>>) : []
  if (rawItems.length === 0) return []
  const inputIds = rawItems
    .map((x) => (typeof x['inputId'] === 'string' ? x['inputId'] : ''))
    .filter(Boolean)
  const payloadByInput = new Map<string, Record<string, unknown>>()
  if (inputIds.length > 0) {
    const rows = (await hub.db.query<{ input_id: string; payload: Record<string, unknown> | null }>(
      `SELECT DISTINCT ON (input_id) input_id, payload
         FROM deliveries
        WHERE session_id = $1 AND input_id = ANY($2::text[]) AND payload IS NOT NULL
        ORDER BY input_id, updated_at DESC`,
      [sess.id, inputIds],
    )).rows
    for (const r of rows) {
      if (r.payload) payloadByInput.set(r.input_id, r.payload)
    }
  }
  const out: PreservedQueueEntry[] = []
  for (const item of rawItems) {
    const inputId = typeof item['inputId'] === 'string' ? item['inputId'] : ''
    if (!inputId) continue
    if (item['status'] === 'failed') continue
    const stored = payloadByInput.get(inputId)
    const text = typeof stored?.['text'] === 'string' && stored['text'].length > 0
      ? stored['text']
      : (typeof item['preview'] === 'string' ? item['preview'] : '')
    const attachments = Array.isArray(stored?.['attachments'])
      ? (stored['attachments'] as DeliverParams['attachments'])
      : undefined
    if (!text && (!attachments || attachments.length === 0)) continue
    const origin = (stored?.['origin'] ?? item['origin']) as DeliverParams['origin'] | undefined
    const preview = typeof stored?.['preview'] === 'string'
      ? stored['preview']
      : (typeof item['preview'] === 'string' ? item['preview'] : undefined)
    const hidden = stored?.['hidden'] === true
    const rawWhen = (stored?.['when'] ?? item['when']) as DeliverParams['when'] | undefined
    out.push({
      inputId,
      ...(typeof item['clientMessageId'] === 'string' ? { clientMessageId: item['clientMessageId'] } : {}),
      text,
      when: rawWhen ?? 'after_turn',
      ...(attachments ? { attachments } : {}),
      ...(origin ? { origin } : {}),
      ...(preview ? { preview } : {}),
      ...(hidden ? { hidden: true } : {}),
    })
  }
  return out
}

export async function replayReboundSessionQueue(
  hub: Hub,
  sessionId: string,
  entries: readonly PreservedQueueEntry[],
  switchId: string,
): Promise<number> {
  let replayed = 0
  for (const item of entries) {
    const replayCmid = `rebind:${switchId}:${item.inputId}`.slice(0, 180)
    try {
      const res = await hub.deliver(sessionId, {
        text: item.text,
        when: 'after_turn',
        inputId: item.inputId,
        clientMessageId: replayCmid,
        ...(item.attachments ? { attachments: item.attachments } : {}),
        ...(item.origin ? { origin: item.origin } : {}),
        ...(item.preview ? { preview: item.preview } : {}),
        ...(item.hidden === true ? { hidden: true } : {}),
      })
      if (res.landed === 'prompt' || res.landed === 'queue' || res.landed === 'steer') {
        replayed++
      }
    } catch (err) {
      hub.log.warn({ sessionId, inputId: item.inputId, err: err instanceof Error ? err.message : String(err) }, 'failed to replay preserved queue item after mode switch')
    }
  }
  return replayed
}

/**
 * Automatically replay preserved queued inputs for any Bot sessions that were rebound to `deviceId`
 * while `deviceId` was offline (`rebound_at IS NOT NULL AND queued_count > 0 AND queue_revision = 0`).
 */
export async function replayPendingRebindQueuesForDevice(hub: Hub, deviceId: string): Promise<number> {
  if (!hub.isOnline(deviceId)) return 0
  const rows = (await hub.db.query<{ id: string }>(
    `SELECT id FROM sessions
      WHERE device_id = $1
        AND bot_id IS NOT NULL
        AND rebound_at IS NOT NULL
        AND queued_count > 0
        AND queue_revision = 0
        AND state <> 'archived'
      ORDER BY rebound_at ASC, id ASC`,
    [deviceId],
  )).rows
  let total = 0
  for (const r of rows) {
    const sess = await hub.store.getRow(r.id)
    if (!sess || sess.device_id !== deviceId || sess.queued_count <= 0 || sess.queue_revision > 0) continue
    const entries = await loadPreservedQueueEntries(hub, sess)
    if (entries.length === 0) continue
    await hub.ensureDeviceSession(sess.id, { forceOpen: true }).catch(() => undefined)
    total += await replayReboundSessionQueue(hub, sess.id, entries, `reconnect_${String(sess.rebound_at ?? Date.now())}`)
  }
  return total
}

export async function executeBotModeSwitch(
  hub: Hub,
  botId: string,
  req: BotSwitchModeRequest,
  switchedBy?: string | null,
  opts: { tokenize?: DocDeps['tokenize'] } = {},
): Promise<BotSwitchModeResult> {
  const registry = hub.botRegistry
  if (!registry) {
    throw new ProtocolError('E_UNSUPPORTED_METHOD', 'bot registry is not initialized')
  }

  let bot = await registry.resolveBotIdOrAlias(botId)
  if (!bot && botId === CHIEF_BOT_ID) {
    bot = await registry.ensureChiefRow()
  }
  if (!bot || bot.status === 'deleted') {
    throw new ProtocolError('E_NOT_FOUND', 'bot not found in server registry', { botId })
  }
  const isBackgroundWorkerBot = bot.kind === 'monitor' || bot.kind === 'reporter'

  if ((req.permissionMode !== undefined || req.permissionModeId !== undefined || req.executionStance !== undefined) && isBackgroundWorkerBot) {
    throw new ProtocolError('E_FORBIDDEN', 'built-in worker bot permission mode or execution stance is locked', { botId: bot.id, kind: bot.kind })
  }
  if (req.executionStance !== undefined && !isBackgroundWorkerBot && req.executionStance !== 'delegate_only' && req.executionStance !== 'hands_on') {
    throw new ProtocolError('E_VALIDATION', 'interactive bots only support executionStance delegate_only or hands_on', { botId: bot.id, executionStance: req.executionStance })
  }

  // Fast path: built-in system worker bots (`monitor` / `reporter`) resetting back to dynamically follow Chief.
  if (req.followChiefConfig === true) {
    if (!isBackgroundWorkerBot) {
      throw new ProtocolError('E_VALIDATION', 'followChiefConfig is only supported for built-in system worker bots', { botId: bot.id, kind: bot.kind })
    }
    const prevTokenRow = (await hub.db.query<{ active_executor_token_id: string | null }>(
      `SELECT active_executor_token_id FROM bots WHERE id = $1`,
      [bot.id],
    ).catch(() => ({ rows: [] as Array<{ active_executor_token_id: string | null }> }))).rows[0]
    const prevTokenId = prevTokenRow?.active_executor_token_id ?? undefined
    const switchId = newId('sw')
    const now = Date.now()
    const wasBreakerOpen = bot.runtimeHealth === 'circuit_open' || bot.circuitBreaker?.open === true
    await hub.db.query(
      `UPDATE bots
          SET follow_chief_config = TRUE,
              model = NULL,
              effort = NULL,
              runtime_health = 'healthy',
              circuit_breaker = NULL,
              legacy_mirror_source = 'server_api',
              version = version + 1,
              updated_at = $2
        WHERE id = $1`,
      [bot.id, now],
    )
    if (prevTokenId) {
      await hub.revokeExecutorBotToken(bot.id, 'follow_chief_reset', { expectedTokenId: prevTokenId }).catch(() => undefined)
    } else {
      hub.clearHydratedBotSessionsForBot(bot.id)
    }
    await registry.ensureBuiltinWorkerToolPolicies(bot.id, bot.kind as 'monitor' | 'reporter').catch(() => undefined)
    if (bot.kind === 'reporter') {
      await registry.retireActiveReportWorkerSessions().catch(() => undefined)
    }
    const updatedBot = (await registry.getBot(bot.id))!
    if (wasBreakerOpen) {
      hub.fanout.publishGlobal({
        type: 'bot_circuit_breaker',
        botId: bot.id,
        open: false,
        reason: 'reset to follow Chief configuration',
        at: now,
      })
    }
    hub.fanout.publishGlobal({
      type: 'bot_registry_updated',
      botId: bot.id,
      executionMode: updatedBot.executionMode,
      executorKind: updatedBot.executorKind,
      ...(updatedBot.executorEngine ? { executorEngine: updatedBot.executorEngine } : {}),
      hostDeviceId: updatedBot.hostDeviceId ?? null,
      at: now,
    })
    const parity = updatedBot.capabilityReport ?? evaluateCapabilityParity({
      botKind: updatedBot.kind,
      executionMode: updatedBot.executionMode,
      executorKind: updatedBot.executorKind,
      declared: resolveExecutorCapabilities({
        executionMode: updatedBot.executionMode,
        executorKind: updatedBot.executorKind,
        botKind: updatedBot.kind,
        targetAgentId: updatedBot.hostAgentId ?? updatedBot.id,
        overrides: updatedBot.declaredCapabilities,
      }),
      allowedTools: updatedBot.permissionProfile.allowedTools,
      vaultWriteScope: updatedBot.permissionProfile.vaultWriteScope,
      now,
    })
    return {
      bot: updatedBot,
      switchId,
      sessionRebound: false,
      sessionId: null,
      preserved: {
        lastSeq: 0,
        turnCount: 0,
        queueCount: 0,
        openAcceptancesCount: 0,
        pendingWakesCount: 0,
        memoryPath: updatedBot.memoryPath,
      },
      queueReplayed: 0,
      queuePendingOffline: 0,
      capabilityParity: parity,
      handoff: {
        mode: 'skipped',
        outgoingSummaryCaptured: false,
        wakeEnqueued: false,
      },
    }
  }

  const targetMode = req.executionMode!
  let targetDeviceId: string | null = req.targetDeviceId !== undefined ? req.targetDeviceId : null

  if (req.targetDeviceId === undefined && req.executorKind !== 'external-mcp') {
    const hosts = await registry.listHostingTargets()
    const pool = targetMode === 'server' ? hosts.hosts.server : hosts.hosts.local
    const onlineMatch = pool.find((h) => h.online)
    if (onlineMatch) {
      targetDeviceId = onlineMatch.deviceId
    } else if (pool.length === 1) {
      targetDeviceId = pool[0]!.deviceId
    } else if (bot.hostDeviceId && targetMode === bot.executionMode) {
      targetDeviceId = bot.hostDeviceId
    } else {
      throw new ProtocolError('E_NO_AGENT', `no ${targetMode} host device available for mode switch; pass targetDeviceId explicitly`, {
        botId,
        executionMode: targetMode,
      })
    }
  }

  let targetHello: NodeHello | null | undefined
  let targetDeviceName = targetMode === 'server' ? 'Server' : 'Local'
  if (targetDeviceId !== null) {
    const dev = await hub.auth.getDevice(targetDeviceId)
    if (!dev || dev.revoked_at !== null) {
      throw new ProtocolError('E_NOT_FOUND', 'target device not found or revoked', { deviceId: targetDeviceId })
    }
    targetHello = dev.node_hello as NodeHello | null | undefined
    targetDeviceName = dev.name || targetDeviceId
  } else if (req.executorKind === 'external-mcp') {
    targetDeviceName = '外部 Bot (Routine Webhook)'
  }

  const agents = targetHello?.agents ?? []
  let targetAgentId: string
  if (req.targetAgentId !== undefined && req.targetAgentId !== null) {
    targetAgentId = req.targetAgentId
  } else if (bot.kind === 'chief') {
    const superAgent = agents.find((a) => a.kind === 'super')
    targetAgentId = superAgent?.id ?? (req.executorKind === 'dsh-builtin' ? CHIEF_BOT_ID : bot.hostAgentId ?? CHIEF_BOT_ID)
  } else if (agents.some((a) => a.id === bot.id)) {
    targetAgentId = bot.id
  } else if (agents.length === 1) {
    targetAgentId = agents[0]!.id
  } else {
    targetAgentId = bot.hostAgentId ?? bot.id
  }

  let targetDecl = agents.find(a => a.id === targetAgentId)
  let provisionDsh = false
  const targetExecutorKind = req.executorKind
    ?? (targetDeviceId === null ? 'external-mcp' : inferExecutorKindForAgent(targetDecl))
  if (targetExecutorKind === 'dsh-builtin' && bot.kind === 'chief' && targetDecl && targetDecl.kind !== 'super') {
    throw new ProtocolError('E_NO_AGENT', 'the Chief requires a super agent on the target device')
  }
  if (targetExecutorKind === 'dsh-builtin' && bot.kind !== 'chief') {
    if (!targetDeviceId) throw new ProtocolError('E_NO_AGENT', 'DSH requires a target device')
    const bindings = await registry.dshBindings(bot.id)
    const knownId = (bot.executorKind === 'dsh-builtin' && bot.hostDeviceId === targetDeviceId
      ? bot.hostAgentId ?? bot.id : null) ?? bindings.get(targetDeviceId)
    let runtime = resolveDshAgent(bot, targetDeviceId, agents, bindings)
    const host = isBackgroundWorkerBot ? undefined : agents.find(a => a.kind === 'super')
    const requested = req.targetAgentId
    if (requested != null && requested !== bot.id && requested !== host?.id && requested !== runtime?.id && requested !== knownId) {
      throw new ProtocolError('E_NO_AGENT', 'no matching DSH Bot on target device', { deviceId: targetDeviceId, agentId: targetAgentId })
    }
    if (!runtime && !hub.isOnline(targetDeviceId)) {
      throw new ProtocolError('E_DEVICE_OFFLINE', 'DSH host must be online to switch to this Bot')
    }
    const bindingUnavailable = () => new ProtocolError('E_CONFLICT', 'DSH Bot binding could not be verified on the target device', {
      reason: 'dsh_bot_binding_unavailable', deviceId: targetDeviceId, agentId: knownId ?? bot.id,
    })
    if (!runtime && knownId) {
      const refreshed = await hub.callDevice(targetDeviceId, 'node.agent.recheck', { agentId: knownId }).catch(() => undefined)
      const latest = (await hub.auth.getDevice(targetDeviceId))?.node_hello as NodeHello | null | undefined
      runtime = resolveDshAgent(bot, targetDeviceId, refreshed?.agents ?? latest?.agents ?? agents, bindings)
      if (!runtime) throw bindingUnavailable()
    }
    if (runtime && requested != null && requested === knownId && requested !== bot.id
        && requested !== runtime.id) throw bindingUnavailable()
    if (runtime) {
      const owner = (await registry.dshOwners(targetDeviceId)).get(runtime.id)
      if ((owner !== undefined && owner !== bot.id)
          || (bot.kind === 'project' && runtime.id !== bot.id && owner !== bot.id)) throw bindingUnavailable()
    }
    if (!runtime && !host) {
      throw new ProtocolError('E_NO_AGENT', 'no matching DSH Bot on target device', { deviceId: targetDeviceId, agentId: targetAgentId })
    }
    // A same-name orphan is not proof of ownership. Don't provision or attach it by name.
    if (!runtime && agents.some(a => a.kind === 'server-bot' && a.name?.trim().toLowerCase() === bot.name.trim().toLowerCase())) {
      throw bindingUnavailable()
    }
    provisionDsh = !runtime
    targetDecl = runtime ?? host
    targetAgentId = runtime?.id ?? bot.id
  }
  if (targetDeviceId !== null && agents.length > 0 && !targetDecl && req.executorKind !== 'external-mcp') {
    throw new ProtocolError('E_NO_AGENT', 'target agent is not declared on target device', {
      deviceId: targetDeviceId,
      agentId: targetAgentId,
    })
  }

  // Batch 3 External Bot Role Gate (Policy 2): ONLY custom/external, chief, and project manager roles are open.
  if (targetExecutorKind === 'external-mcp' && !isExternalBotRoleAllowed(bot.kind)) {
    throw new ProtocolError(
      'E_EXTERNAL_ROLE_LOCKED',
      `外部 Bot 首批仅开放自建 Bot、总管、项目管家三类角色；「${bot.kind === 'monitor' ? '监控' : '日报'}」类暂未开放，须待多并发无状态隔离与终态工具执行率实测达标后解锁`,
      {
        botId: bot.id,
        botKind: bot.kind,
        allowedRoles: ['chief', 'project', 'custom', 'external'],
        lockedRoles: ['monitor', 'reporter'],
      },
    )
  }

  // Mandatory Capability Parity Gate BEFORE mutating any state!
  const targetMeta = targetHello?.meta as Record<string, unknown> | undefined
  const rawTargetCaps = targetMeta?.['capabilities']
  const targetDeviceCaps = Array.isArray(rawTargetCaps) ? rawTargetCaps.filter((x): x is string => typeof x === 'string') : undefined
  const targetDeviceTransport = typeof targetMeta?.['transport'] === 'string' ? targetMeta['transport'] : undefined
  const targetExecutorEngine = resolveExecutorEngine({
    executorKind: targetExecutorKind,
    agentDecl: targetDecl,
    targetAgentId,
  })
  const hasIsolatedBotAuth = Boolean(bot.executorAuth?.configured && bot.executorAuth.engine === targetExecutorEngine)
  let externalConnectorOverrides: Partial<import('@anywhereai/protocol').ExecutorCapabilityDeclaration> = {}
  if (targetExecutorKind === 'external-mcp') {
    const explicitWakePoll = req.declaredCapabilities?.wakeTransport === 'wake_poll'
    if (!explicitWakePoll) {
      const extConn = hub.externalBots
        ? await hub.externalBots.getConnectorView(bot.id).catch(() => null)
        : null
      const configured = Boolean(extConn && extConn.triggerUrl)
      const tokenActive = Boolean(extConn?.mcpToken?.active)
      externalConnectorOverrides = {
        wakeTransport: 'routine_webhook',
        webhookConfigured: configured,
        callbackReachable: true,
        callbackVerified: Boolean(extConn?.verifiedAt),
        authReady: tokenActive,
        isolatedRuntime: true,
        offlineCapable: configured && tokenActive,
      }
    }
  }
  const checkCapabilities = (targetDecl: AgentDecl | undefined, targetAgentId: string) => {
    const declared = resolveExecutorCapabilities({
      executionMode: targetMode,
      executorKind: targetExecutorKind,
      botKind: bot.kind,
      agentDecl: targetDecl,
      targetAgentId,
      deviceCapabilities: targetDeviceCaps,
      deviceTransport: targetDeviceTransport,
      hasLocalVaultMirror: targetMode === 'server' && targetExecutorKind === 'dsh-builtin' ? Boolean(hub.cfg.AA_VAULT) : undefined,
      overrides: {
        ...(hasIsolatedBotAuth ? { authReady: true } : {}),
        ...externalConnectorOverrides,
        ...(req.declaredCapabilities ?? {}),
      },
    })
    const parity = evaluateCapabilityParity({
      botKind: bot.kind,
      executionMode: targetMode,
      executorKind: targetExecutorKind,
      declared,
      ...(targetExecutorKind === 'acp' ? { dialectId: resolveAcpDialectId(targetDecl, targetAgentId) } : {}),
      allowedTools: filterAdaptivePlatformTools(bot.permissionProfile.allowedTools, declared),
      vaultWriteScope: bot.permissionProfile.vaultWriteScope,
    })

    if (parity.status === 'rejected') {
      throw new ProtocolError('E_CAPABILITY_UNSUPPORTED', `cannot switch bot ${bot.id} to ${targetMode}/${targetExecutorKind} (${targetExecutorEngine}): required capabilities unsupported`, {
        botId: bot.id,
        executorEngine: targetExecutorEngine,
        capabilityParity: parity as unknown as JsonValue,
      })
    }
    if (parity.status === 'degraded' && req.allowDegraded !== true) {
      throw new ProtocolError('E_CAPABILITY_DEGRADED', `switching bot ${bot.id} to ${targetMode}/${targetExecutorKind} (${targetExecutorEngine}) runs in degraded mode; pass allowDegraded=true to confirm`, {
        botId: bot.id,
        executorEngine: targetExecutorEngine,
        capabilityParity: parity as unknown as JsonValue,
      })
    }
    return { declared, parity }
  }
  let { declared, parity } = checkCapabilities(targetDecl, targetAgentId)

  // Locate primary session to preserve
  let sessionId = isBackgroundWorkerBot ? null : bot.primarySessionId ?? null
  if (!sessionId && !isBackgroundWorkerBot) {
    const found = (await hub.db.query<{ id: string }>(
      `SELECT id FROM sessions
        WHERE (bot_id = $1 OR (bot_id IS NULL AND (agent_id = $1 OR agent_id = $2)))
          AND kind = 'normal' AND worker = false AND state <> 'archived'
        ORDER BY created_at ASC, id ASC LIMIT 1`,
      [bot.id, bot.executorKind === 'dsh-builtin' ? bot.hostAgentId ?? null : null],
    )).rows[0]
    sessionId = found?.id ?? null
  }

  let sess: SessionRow | undefined
  let preservedQueue: PreservedQueueEntry[] = []
  if (sessionId) {
    sess = await hub.store.getRow(sessionId)
    if (sess && sess.state === 'archived') {
      sessionId = null
      sess = undefined
    }
  }

  const busy = sess && (sess.state === 'running' || sess.state === 'waiting_user')
  if (sess && busy && req.force !== true) {
    throw new ProtocolError('E_CONFLICT', 'finish or stop the active turn before switching execution mode (or set force=true)', {
      sessionId: sess.id,
      state: sess.state,
    })
  }
  if (!provisionDsh && targetDeviceId && targetExecutorKind === 'dsh-builtin'
      && bot.kind !== 'chief' && !isBackgroundWorkerBot && targetAgentId !== bot.id) {
    await registry.rememberDshBinding(bot.id, targetDeviceId, targetAgentId)
  }
  if (!provisionDsh && targetDecl?.kind === 'server-bot' && targetDeviceId
      && !agents.some(a => a.id === targetAgentId)) {
    await hub.rememberBotAgent(targetDeviceId, targetDecl)
  }
  if (provisionDsh && targetDeviceId) {
    const agent = await registry.provisionDshAgent(bot, targetDeviceId, agents).catch((err: unknown) => {
      if (err instanceof ProtocolError && err.message === 'E_BOT_NAME_TAKEN') {
        throw new ProtocolError('E_CONFLICT', 'DSH Bot binding could not be verified on the target device', {
          reason: 'dsh_bot_binding_unavailable', deviceId: targetDeviceId,
        })
      }
      throw err
    })
    targetAgentId = agent.id
    const actual = checkCapabilities(agent, targetAgentId)
    declared = actual.declared
    parity = actual.parity
  }
  if (busy && sess?.device_id && hub.isOnline(sess.device_id)) {
    await hub.callDevice(sess.device_id, 'node.session.stop', {
      sessionId: sess.id,
      dropQueue: false,
      reason: 'execution_mode_switch',
    }).catch(() => undefined)
  }

  if (sess) {
    preservedQueue = await loadPreservedQueueEntries(hub, sess)
  }

  const [accCountRes, wakeCountRes] = await Promise.all([
    hub.db.query<{ n: string }>(
      `SELECT count(*)::text AS n
         FROM acceptances
        WHERE status = 'pending'
          AND (
            ($1::text IS NOT NULL AND owner_session_id = $1)
            OR ($2 = 'chief' AND owner_agent_id IS NULL)
            OR owner_agent_id = $2
          )`,
      [sessionId, bot.id],
    ),
    hub.db.query<{ n: string }>(
      `SELECT count(*)::text AS n
         FROM chief_wakes
        WHERE status IN ('pending', 'delivered')
          AND (($1 = 'chief' AND target_agent_id IS NULL) OR target_agent_id = $1)`,
      [bot.id],
    ),
  ])
  const openAcceptancesCount = Number(accCountRes.rows[0]?.n ?? 0)
  const pendingWakesCount = Number(wakeCountRes.rows[0]?.n ?? 0)

  const switchId = newId('sw')
  const prevMode = bot.executionMode
  const prevExecutorKind = bot.executorKind
  const prevEngine = bot.executorEngine ?? (prevExecutorKind === 'external-mcp' ? 'external' : 'dsh')
  const prevDeviceId = bot.hostDeviceId ?? sess?.device_id ?? null
  const prevAgentId = bot.hostAgentId ?? sess?.agent_id ?? null
  const prevEngineRef = sess?.engine_ref ?? null
  const prevDevRow = prevDeviceId ? await hub.auth.getDevice(prevDeviceId).catch(() => undefined) : undefined
  const prevDeviceName = prevExecutorKind === 'external-mcp'
    ? '外部 Bot (Routine Webhook)'
    : (prevDevRow?.name ?? prevDeviceId ?? (prevMode === 'server' ? 'Server' : 'Local'))

  const sameRuntime = prevDeviceId === targetDeviceId && prevExecutorKind === targetExecutorKind && prevAgentId === targetAgentId
  const wasBreakerOpen = bot.runtimeHealth === 'circuit_open' || bot.circuitBreaker?.open === true
  const prevTokenRow = (await hub.db.query<{ active_executor_token_id: string | null }>(
    `SELECT active_executor_token_id FROM bots WHERE id = $1`,
    [bot.id],
  ).catch(() => ({ rows: [] as Array<{ active_executor_token_id: string | null }> }))).rows[0]
  const prevActiveTokenId = prevTokenRow?.active_executor_token_id ?? undefined
  const engineChanged = prevEngine !== targetExecutorEngine
  const fromLabel = `${prevDeviceName} · ${prevEngine}`
  const toLabel = `${targetDeviceName} · ${targetExecutorEngine}`

  // Optional graceful outgoing handover: when requested and outgoing executor is idle & online,
  // ask it to summarize current state before we rebind the session to the incoming executor.
  let outgoingMemo: string | undefined
  if (!sameRuntime && req.gracefulHandoff === true && sess) {
    outgoingMemo = await requestOutgoingAgentHandover(hub, {
      sess,
      bot,
      fromLabel,
      toLabel,
      reason: req.reason,
      switchId,
      timeoutMs: req.handoffTimeoutMs ?? 25_000,
    })
    sess = (await hub.store.getRow(sess.id)) ?? sess
    preservedQueue = await loadPreservedQueueEntries(hub, sess)
  }

  const now = Date.now()
  const dshRef = targetExecutorKind === 'dsh-builtin' && bot.kind !== 'chief' ? targetAgentId : null
  const nextEngineRef = sameRuntime ? prevEngineRef ?? dshRef : dshRef

  // Cold-start safety: if this Bot/Chief had no primary session yet, provision one immediately so
  // wakes, Web/Mobile/Desktop Pet views, and future handoffs have a durable anchor.
  let createdPrimarySession = false
  const targetPermEngine = targetExecutorKind === 'dsh-builtin' ? 'dsh' : (targetExecutorEngine ?? 'dsh')
  const rawReqModeId = req.permissionModeId === undefined
    ? undefined
    : (req.permissionModeId === null ? null : (req.permissionModeId.trim() || null))
  let effectiveBotPermission: BotPermissionMode
  let effectiveBotModeId: string | null
  if (targetExecutorKind === 'external-mcp') {
    effectiveBotPermission = 'read'
    effectiveBotModeId = null
  } else if (bot.kind === 'monitor') {
    effectiveBotPermission = 'read'
    effectiveBotModeId = null
  } else if (bot.kind === 'reporter') {
    effectiveBotPermission = 'write'
    effectiveBotModeId = null
  } else if (rawReqModeId !== undefined) {
    effectiveBotModeId = rawReqModeId
    effectiveBotPermission = req.permissionMode
      ?? (rawReqModeId ? resolveTierForNativeMode(targetPermEngine, rawReqModeId) : undefined)
      ?? bot.permissionMode
      ?? 'full'
  } else if (req.permissionMode !== undefined) {
    effectiveBotPermission = req.permissionMode
    effectiveBotModeId = nativeModeForTier(targetPermEngine, effectiveBotPermission) ?? null
  } else if (engineChanged) {
    effectiveBotPermission = bot.permissionMode ?? 'full'
    effectiveBotModeId = nativeModeForTier(targetPermEngine, effectiveBotPermission) ?? null
  } else {
    effectiveBotPermission = bot.permissionMode ?? 'full'
    effectiveBotModeId = bot.permissionModeId ?? nativeModeForTier(targetPermEngine, effectiveBotPermission) ?? null
  }
  const effectiveExecutionStance = bot.kind === 'monitor'
    ? 'readonly_mcp'
    : bot.kind === 'reporter'
      ? 'vault_mcp_only'
      : (req.executionStance ?? bot.executionStance ?? (bot.kind === 'chief' || bot.kind === 'project' ? 'delegate_only' : 'hands_on'))
  if (!sess && !isBackgroundWorkerBot) {
    sess = await hub.store.createBotPrimarySession({
      botId: bot.id,
      agentId: targetAgentId,
      engineRef: nextEngineRef,
      deviceId: targetDeviceId,
      title: bot.name,
      executionMode: targetMode,
      executorKind: targetExecutorKind,
      permissionMode: effectiveBotPermission,
      modeId: effectiveBotModeId,
      switchId: sameRuntime ? null : switchId,
      reboundAt: now,
    })
    sessionId = sess.id
    createdPrimarySession = true
  }

  let sessionRebound = false
  let preservedLastSeq = Number(sess?.last_seq ?? 0)
  let preservedTurnCount = Number(sess?.turn_count ?? 0)

  // Platform Handoff Document: persist a structured Markdown handoff archive in Vault (`bots/<seg>/handoffs/...`)
  // BEFORE rebinding (commits with `session: 'bot-switch'` so `sessions.last_seq` stays untouched).
  const handoffMode: BotSwitchHandoffMode = sameRuntime || isBackgroundWorkerBot
    ? 'skipped'
    : (outgoingMemo ? 'graceful' : 'platform_snapshot')
  const writtenHandoff = !sameRuntime && !isBackgroundWorkerBot
    ? await writeSwitchHandoffDocument(hub, {
        bot,
        switchId,
        sessionId,
        switchedAt: now,
        fromMode: prevMode,
        toMode: targetMode,
        fromExecutorKind: prevExecutorKind,
        toExecutorKind: targetExecutorKind,
        fromEngine: prevEngine,
        toEngine: targetExecutorEngine,
        fromDeviceName: prevDeviceName,
        toDeviceName: targetDeviceName,
        reason: req.reason,
        handoffMode,
        outgoingMemo,
        preservedLastSeq,
        preservedTurnCount,
        preservedQueuePreviews: preservedQueue.map((q) => q.preview ?? q.text),
        ...(opts.tokenize ? { tokenize: opts.tokenize } : {}),
      })
    : undefined

  if (sess && !createdPrimarySession) {
    const modeNote = handoffMode === 'graceful' ? '前任主动交接 + 平台快照' : handoffMode === 'platform_snapshot' ? '平台交接快照' : ''
    const wakeNote = !sameRuntime && req.notifyNewExecutor === true && preservedQueue.length === 0
      ? '，正在唤醒新执行器阅读交接文档'
      : ''
    const handoffMeta = modeNote ? `${modeNote}${wakeNote}；` : ''
    const docHint = writtenHandoff ? `；交接文档：[[${writtenHandoff.docPath}]]` : ''
    const rebound = await hub.store.rebindSession(sess.id, {
      deviceId: targetDeviceId,
      agentId: targetAgentId,
      botId: bot.id,
      executionMode: targetMode,
      executorKind: targetExecutorKind,
      engineRef: nextEngineRef,
      reboundAt: now,
      switchId: sameRuntime ? null : switchId,
      clearModelEffort: engineChanged,
      allowBusy: req.force === true,
      expectedQueueRevision: Number(sess.queue_revision),
      permissionMode: effectiveBotPermission,
      modeId: effectiveBotModeId,
      noticeText: `Execution mode switched: ${fromLabel} → ${toLabel}（${handoffMeta}会话历史、长期记忆、卡片与队列已无损保留${docHint}）。`,
    })
    sessionRebound = true
    preservedLastSeq = rebound.previous.lastSeq
    preservedTurnCount = rebound.previous.turnCount
    hub.clearSessionInjectionState(sess.id)
  }

  await hub.db.tx(async (c) => {
    if (bot.kind === 'project' && bot.projectId && targetDeviceId !== null) {
      await c.query(
        `UPDATE projects SET bot_device_id = $2, updated_at = $3 WHERE id = $1`,
        [bot.projectId, targetDeviceId, now],
      )
    }
    // Re-home active sub-bot tokens onto the non-revoked targetDeviceId without touching bot_kind/agent_id/project_id/scope.
    if (bot.kind !== 'chief' && targetDeviceId !== null) {
      await c.query(
        `UPDATE device_tokens SET device_id = $2 WHERE agent_scope = true AND agent_id = $1 AND revoked_at IS NULL`,
        [bot.id, targetDeviceId],
      )
    }
    await c.query(
      `UPDATE bots
          SET execution_mode = $2,
              executor_kind = $3,
              executor_engine = $4,
              host_device_id = $5,
              host_agent_id = $6,
              primary_session_id = COALESCE($7, primary_session_id),
              follow_chief_config = FALSE,
              model = CASE WHEN $12::boolean THEN NULL ELSE model END,
              effort = CASE WHEN $12::boolean THEN NULL ELSE effort END,
              permission_mode = $13,
              permission_mode_id = $14,
              execution_stance = $15,
              declared_capabilities = $8::jsonb,
              capability_status = $9,
              capability_report = $10::jsonb,
              runtime_health = 'healthy',
              circuit_breaker = NULL,
              legacy_mirror_source = 'server_api',
              version = version + 1,
              updated_at = $11
        WHERE id = $1`,
      [
        bot.id,
        targetMode,
        targetExecutorKind,
        targetExecutorEngine,
        targetDeviceId,
        targetAgentId,
        sessionId,
        JSON.stringify(declared),
        parity.status,
        JSON.stringify(parity),
        now,
        engineChanged,
        effectiveBotPermission,
        effectiveBotModeId,
        effectiveExecutionStance,
      ],
    )
    await c.query(
      `INSERT INTO bot_execution_switches(
         id, bot_id, session_id, from_mode, to_mode, from_executor_kind, to_executor_kind,
         from_device_id, to_device_id, from_agent_id, to_agent_id, from_engine_ref, to_engine_ref,
         preserved_seq, preserved_queue_count, preserved_acceptances_count, capability_status,
         reason, switched_by, switched_at,
         handoff_doc_path, handoff_mode, handoff_summary, handoff_acked_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24)`,
      [
        switchId,
        bot.id,
        sessionId,
        prevMode,
        targetMode,
        prevExecutorKind,
        targetExecutorKind,
        prevDeviceId,
        targetDeviceId,
        prevAgentId,
        targetAgentId,
        prevEngineRef,
        nextEngineRef,
        preservedLastSeq,
        preservedQueue.length,
        openAcceptancesCount,
        parity.status,
        req.reason ?? null,
        switchedBy ?? null,
        now,
        writtenHandoff?.docPath ?? null,
        handoffMode,
        writtenHandoff?.summaryText ?? outgoingMemo ?? null,
        sameRuntime ? now : null,
      ],
    )
  })

  // Revoke any previous isolated executor token when moving away from the previous device/executor or recovering
  // from an open circuit breaker (Batch 1 Gate 1). Scoped to `prevActiveTokenId` so a concurrent delivery that
  // already minted a fresh token for the newly committed executor is never clobbered.
  if (!sameRuntime || wasBreakerOpen) {
    if (prevActiveTokenId) {
      await hub.revokeExecutorBotToken(bot.id, wasBreakerOpen && sameRuntime ? 'circuit_breaker_recovery' : 'executor_switched', {
        expectedTokenId: prevActiveTokenId,
      }).catch(() => undefined)
    } else {
      hub.clearHydratedBotSessionsForBot(bot.id)
    }
    if (!sameRuntime && prevExecutorKind === 'external-mcp' && targetExecutorKind !== 'external-mcp') {
      await hub.externalBots?.onSwitchedAway(bot.id, 'executor_switched').catch(() => undefined)
    }
  }
  if (isBackgroundWorkerBot) {
    await registry.ensureBuiltinWorkerToolPolicies(bot.id, bot.kind as 'monitor' | 'reporter').catch(() => undefined)
    if (bot.kind === 'reporter') {
      await registry.retireActiveReportWorkerSessions().catch(() => undefined)
    }
  }

  // Best-effort cleanup of old device's in-memory queue copies now that Core durably holds them.
  if (sess && prevDeviceId && prevDeviceId !== targetDeviceId && hub.isOnline(prevDeviceId) && preservedQueue.length > 0) {
    await hub.callDevice(prevDeviceId, 'node.session.stop', {
      sessionId: sess.id,
      dropQueue: true,
      reason: 'rebound_to_new_executor',
    }).catch(() => undefined)
  }

  let queueReplayed = 0
  let queuePendingOffline = 0
  if (sess && !isBackgroundWorkerBot && targetDeviceId && targetExecutorKind !== 'external-mcp') {
    if (hub.isOnline(targetDeviceId)) {
      await hub.ensureDeviceSession(sess.id, { forceOpen: true }).catch((err: unknown) => {
        hub.log.warn({ sessionId: sess.id, targetDeviceId, err: err instanceof Error ? err.message : String(err) }, 'ensureDeviceSession after mode switch deferred until first send')
      })
      if (preservedQueue.length > 0) {
        queueReplayed = await replayReboundSessionQueue(hub, sess.id, preservedQueue, switchId)
      }
    } else {
      queuePendingOffline = preservedQueue.length
    }
  } else if (preservedQueue.length > 0) {
    queuePendingOffline = preservedQueue.length
  }

  // Clear open breaker notification if the bot was previously in circuit_open state
  if (bot.runtimeHealth === 'circuit_open' || bot.circuitBreaker?.open) {
    hub.fanout.publishGlobal({
      type: 'bot_circuit_breaker',
      botId: bot.id,
      open: false,
      reason: `switched to ${targetMode}/${targetExecutorKind} (${targetExecutorEngine})`,
      at: now,
    })
  }

  hub.fanout.publishGlobal({
    type: 'bot_registry_updated',
    botId: bot.id,
    executionMode: targetMode,
    executorKind: targetExecutorKind,
    executorEngine: targetExecutorEngine,
    hostDeviceId: targetDeviceId,
    at: now,
  })

  // Optional silent incoming takeover wake: notify the new executor to absorb the handoff doc & memory immediately
  // (skipped when preserved queue items are already replaying, since the first replayed item already carries the handoff).
  let wakeEnqueued = false
  let wakeId: number | undefined
  if (!sameRuntime && !isBackgroundWorkerBot && req.notifyNewExecutor === true && preservedQueue.length === 0 && hub.wakes) {
    const enq = await hub.wakes.enqueueWithResult({
      kind: 'executor_handoff',
      priority: 82,
      hidden: true,
      dedupeKey: `executor_handoff:${switchId}`,
      targetAgentId: bot.id === CHIEF_BOT_ID ? null : bot.id,
      text: buildExecutorTakeoverWakeText({
        botName: bot.name,
        fromLabel,
        toLabel,
        switchId,
        handoffDocPath: writtenHandoff?.docPath,
        memoryPath: bot.memoryPath,
        reason: req.reason,
      }),
      payload: {
        switchId,
        botId: bot.id,
        fromLabel,
        toLabel,
        ...(writtenHandoff ? { handoffDocPath: writtenHandoff.docPath } : {}),
        ...(req.reason ? { reason: req.reason } : {}),
      },
    }).catch(() => ({ id: undefined }))
    if (enq.id !== undefined) {
      wakeEnqueued = true
      wakeId = enq.id
    }
  }

  // Kick wake dispatcher so any wakes held while the previous executor was offline or circuit_open (plus takeover wake) resume immediately!
  hub.onBotExecutorRecovered?.(bot.id)
  // Built-in system worker bots following Chief dynamically inherit Chief's new executor on next run.
  if (bot.id === CHIEF_BOT_ID) {
    await registry.notifyChiefFollowers({ revokeStaleTokens: !sameRuntime, retireReporterWorkers: true }).catch(() => undefined)
  }

  const updatedBot = (await registry.getBot(bot.id))!
  const handoff: BotSwitchHandoffSummary = {
    mode: handoffMode,
    ...(writtenHandoff ? { docPath: writtenHandoff.docPath } : {}),
    outgoingSummaryCaptured: Boolean(outgoingMemo),
    wakeEnqueued,
    ...(wakeId !== undefined ? { wakeId } : {}),
  }
  return {
    bot: updatedBot,
    switchId,
    sessionRebound,
    sessionId,
    preserved: {
      lastSeq: preservedLastSeq,
      turnCount: preservedTurnCount,
      queueCount: preservedQueue.length,
      openAcceptancesCount,
      pendingWakesCount,
      memoryPath: updatedBot.memoryPath,
    },
    queueReplayed,
    queuePendingOffline,
    capabilityParity: parity,
    handoff,
  }
}

/**
 * One-click fallback to the server default executor (`server` / `dsh-builtin`), used when a non-DSH
 * executor (`claude` / `codex`) trips its runtime circuit breaker or when the user chooses to return
 * to always-on server hosting. Preserves session history, memory, open inbox cards, pending wakes, and queue.
 */
export async function executeBotFallbackToDefault(
  hub: Hub,
  botId: string,
  switchedBy?: string | null,
  reason = 'one_click_fallback_to_server_default',
  opts: { tokenize?: DocDeps['tokenize'] } = {},
): Promise<BotSwitchModeResult> {
  const registry = hub.botRegistry
  if (!registry) {
    throw new ProtocolError('E_UNSUPPORTED_METHOD', 'bot registry is not initialized')
  }
  let bot = await registry.resolveBotIdOrAlias(botId)
  if (!bot && botId === CHIEF_BOT_ID) bot = await registry.ensureChiefRow()
  if (!bot || bot.status === 'deleted') {
    throw new ProtocolError('E_NOT_FOUND', 'bot not found in server registry', { botId })
  }

  const hosts = await registry.listHostingTargets()
  const serverHost = hosts.hosts.server.find((h) => h.online) ?? hosts.hosts.server[0]
  if (!serverHost) {
    throw new ProtocolError('E_NO_AGENT', 'no server default host (dsh-builtin) is available for fallback', { botId })
  }

  return executeBotModeSwitch(
    hub,
    botId,
    {
      executionMode: 'server',
      executorKind: 'dsh-builtin',
      targetDeviceId: serverHost.deviceId,
      force: true,
      reason,
    },
    switchedBy,
    opts,
  )
}
