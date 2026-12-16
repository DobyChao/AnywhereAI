/**
 * Unified Server-Side Bot Capability Injection Layer (`BotInjectionService`, Outcomes 3 & 4). Own work.
 *
 * Replaces host-only hooks as the single source of pre-turn context assembly, role-scoped tool surface
 * generation, capability parity gating, and injection receipt / drift detection.
 *
 * Consumers:
 *   1) Built-in DSH Host (`agents/src/bridge.ts` -> `POST /api/v1/bots/:id/injection/prepare` & `/ack`)
 *   2) Hub -> Local CLI/ACP executors (`Hub.deliver` -> `contextEnvelope` on `node.session.send` -> `injectionAck`)
 *   3) External executors (`botKind: 'external'` via `BotRuntimeClient` over HTTP using their own revocable token)
 *
 * Security invariants (Batch 1 coexistence):
 * - A sub-bot token can ONLY prepare/ack injections for its OWN `agentId` (never Chief, never another Bot).
 * - Chief board & Vault overview are NEVER included for non-Chief Bots.
 * - Memory & document snippets strictly respect `AGENT_VISIBLE_DOC_SQL` (zero `sealed/` or `agent_access='none'` leak).
 * - Tool surface strictly mirrors `ToolRouter.listFor(principal)` and blocks external MCP for `monitor`/`reporter`.
 */
import { createHash } from 'node:crypto'
import { CHIEF_BOT_ID, CHIEF_BOT_NAME } from '@anywhereai/docs'
import {
  AGENT_TOOL_NAMES,
  BOT_MEMORY_ALL_TOOLS,
  ProtocolError,
  type AgentDecl,
  type BotCircuitBreakerState,
  type BotExecutionMode,
  type BotExecutorKind,
  type BotKind,
  type BotRegistryRecord,
  type ExternalMcpSurfaceItem,
  type InjectionAck,
  type InjectionContextDelta,
  type InjectionDriftReport,
  type InjectionToolSurface,
  type McpServerHealthEntry,
  type NodeHello,
  type PreTurnInjectionBundle,
  type PreTurnInjectionRequest,
} from '@anywhereai/protocol'
import type { Db } from '../db/pool.ts'
import type { Config } from '../config.ts'
import type { Log } from '../util/logger.ts'
import type { Hub } from '../hub/hub.ts'
import type { Principal } from '../auth/service.ts'
import type { ToolRouter } from '../chief/tools.ts'
import { buildChiefBoard } from '../chief/board.ts'
import { buildVaultOverview } from '../extract/structure.ts'
import { buildBotMemoryContext } from '../docs/memory.ts'
import { newId } from '../util/ids.ts'
import {
  evaluateCapabilityParity,
  extractNativeCapabilities,
  resolveAcpDialectId,
  resolveBotEffectiveTools,
  resolveExecutorCapabilities,
} from './capabilities.ts'
import { buildPostRebindHandoffSnapshot } from './handoff.ts'
import { expectedMemoryToolsForKind } from './memory-mcp.ts'
import type { BotRegistryService } from './registry.ts'

export const UNIFIED_INJECTION_CONTRACT_VERSION = '2026-12-07.3'

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
const ALL_HUB_TOOL_SET = new Set<string>(AGENT_TOOL_NAMES)
const ALL_MEMORY_TOOL_SET = new Set<string>(BOT_MEMORY_ALL_TOOLS)

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')

function formatTimeContext(nowMs: number, timeZone: string): string {
  let tz = timeZone
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz })
  } catch {
    tz = 'Asia/Shanghai'
  }
  const now = new Date(nowMs)
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(now).map((p) => [p.type, p.value]),
  )
  const date = `${parts['year']}-${parts['month']}-${parts['day']}`
  const weekday = WEEKDAYS[new Date(`${date}T12:00:00Z`).getUTCDay()] ?? ''
  return `[当前时间] 用户本地时间 ${date}（${weekday}）${parts['hour']}:${parts['minute']}，时区 ${tz}。"今天""明天""周五""下周二"等相对日期都按这个时间换算；这条是系统上下文，不是用户的话。`
}

function formatAdaptiveNativeToolNote(
  toolSurface: InjectionToolSurface,
  diskless: boolean,
): string {
  const native = toolSurface.nativeCapabilities
  const omitted = toolSurface.omittedAdaptiveTools ?? []
  const allowedSet = new Set(toolSurface.allowedTools)

  const nativeItems: string[] = []
  if (native?.nativeFs) nativeItems.push('本地文件读写')
  if (native?.nativeExec) nativeItems.push('终端命令执行')
  if (native?.nativeWeb) nativeItems.push('网页检索与抓取')
  if (native?.nativeBrowser) nativeItems.push('浏览器操作')

  const mcpItems: string[] = ['会话检视与派活', '收件箱卡片与待办']
  if (diskless) mcpItems.push('Vault 记忆与文档（anywhere-memory）')
  if (allowedSet.has('device_call') || allowedSet.has('device_list')) mcpItems.push('跨设备调用')
  const keptAdaptive: string[] = []
  if (allowedSet.has('reminder')) keptAdaptive.push('reminder')
  if (allowedSet.has('schedule')) keptAdaptive.push('schedule')
  if (allowedSet.has('watcher')) keptAdaptive.push('watcher')
  if (keptAdaptive.length > 0) {
    mcpItems.push(`持久化定时/监控/提醒（${keptAdaptive.join(' / ')}，入库可管、7×24 唤醒、重启不丢；严禁用执行器进程内自带的临时 schedule/cron 工具替代）`)
  }

  const nativePart = nativeItems.length > 0
    ? `优先直接使用当前执行器原生工具：${nativeItems.join('、')}${omitted.length > 0 ? `（已自动省略重叠的平台 ${omitted.join(' / ')} 工具）` : ''}。`
    : '当前执行器未声明可复用的原生通用工具，请按授权列表使用平台工具。'
  return `[原生工具优先] ${nativePart}以下平台专有与持久化控制面能力请通过 anywhere${diskless ? ' / anywhere-memory' : ''} MCP 调用：${mcpItems.join('、')}。`
}

function boundText(text: string, maxChars: number, marker: string): string {
  const clean = text.replace(/\r\n/g, '\n').trim()
  const points = Array.from(clean)
  if (points.length <= maxChars) return clean
  const budget = Math.max(0, maxChars - Array.from(marker).length)
  let cut = points.slice(0, budget).join('')
  const lastBreak = cut.lastIndexOf('\n')
  if (lastBreak > budget * 0.5) cut = cut.slice(0, lastBreak)
  return cut + marker
}

function formatScopedProjectBoard(board: Record<string, unknown>, maxChars: number): string {
  const p = (board['project'] ?? {}) as Record<string, unknown>
  const docOverview = (board['docOverview'] ?? null) as Record<string, unknown> | null
  const lines: string[] = []
  const devName = typeof p['deviceName'] === 'string' && p['deviceName'] !== '' ? `${p['deviceName']} (${String(p['deviceId'] ?? '')})` : String(p['deviceId'] ?? '')
  lines.push(`[Project Board] ${String(p['name'] ?? '')} (id=${String(p['id'] ?? '')}, slug=${String(p['slug'] ?? '')}) · status=${String(p['status'] ?? 'active')} · device=${devName} [${board['deviceOnline'] === true ? 'online' : 'offline'}] · tier=${String(board['effectiveTier'] ?? 'read')} · autonomy=${String(p['autonomyMode'] ?? 'auto_low_risk')}`)
  const docPath = typeof docOverview?.['path'] === 'string' ? docOverview['path'] : (typeof p['docPath'] === 'string' ? p['docPath'] : null)
  lines.push(`root=${String(p['rootPath'] ?? '')} · doc=${docPath ?? '(unbound)'}`)
  if (typeof p['statusSummary'] === 'string' && p['statusSummary'].trim() !== '') {
    lines.push(`statusSummary: ${p['statusSummary'].trim()}`)
  }
  const pendingCards = Array.isArray(board['pendingAcceptances']) ? (board['pendingAcceptances'] as Array<Record<string, unknown>>) : []
  if (pendingCards.length > 0) {
    lines.push(`pendingCards (${String(pendingCards.length)}) [更新须传原 card="acc_xxx"，严禁另开新卡]:`)
    for (const c of pendingCards.slice(0, 6)) {
      const todos = Array.isArray(c['todoIds']) ? (c['todoIds'] as unknown[]).filter((x): x is string => typeof x === 'string' && x !== '') : []
      const todoTag = todos.length > 0 ? ` todo=${todos.slice(0, 2).join(',')}` : ''
      const sessTag = typeof c['sessionId'] === 'string' && c['sessionId'] !== '' ? ` ses=${c['sessionId']}` : ''
      lines.push(`- ${String(c['id'] ?? '')} [${String(c['cardKind'] ?? 'acceptance')}/${String(c['turnState'] ?? 'needs_user')}] "${String(c['title'] ?? c['id'] ?? '')}"${todoTag}${sessTag}`)
    }
  }
  const sessions = Array.isArray(board['sessions']) ? (board['sessions'] as Array<Record<string, unknown>>) : []
  if (sessions.length > 0) {
    lines.push(`sessions (${String(sessions.length)}):`)
    for (const s of sessions.slice(0, 10)) {
      const title = typeof s['title'] === 'string' && s['title'] !== '' ? s['title'] : String(s['id'] ?? '')
      lines.push(`- ${String(s['id'] ?? '')} [${String(s['state'] ?? 'idle')}] ${String(s['agentId'] ?? '')} "${title}"`)
    }
  } else {
    lines.push('sessions: none')
  }
  return boundText(lines.join('\n'), maxChars, '\n... [project board truncated]')
}

export interface BotInjectionDeps {
  db: Db
  hub: Hub
  cfg: Config
  log: Log
  registry: BotRegistryService
  router: ToolRouter
  now?: (() => number) | undefined
}

interface ReceiptRow {
  id: string
  bot_id: string
  session_id: string | null
  turn: number
  bundle_hash: string
  contract_hash: string
  tool_surface_hash: string
  expected_tools: string[]
  expected_memory_tools: string[] | null
  executor_kind: BotExecutorKind
  execution_mode: BotExecutionMode
  injected_sections: string[]
  skipped_sections: string[]
  degraded_capabilities: string[]
  prompt_compensated: string[]
  client_ack_hash: string | null
  client_applied_sections: string[] | null
  client_tool_names: string[] | null
  client_memory_tool_names: string[] | null
  mcp_server_statuses: McpServerHealthEntry[] | null
  live_verified: boolean | null
  drift_detected: boolean
  drift_details: Record<string, unknown> | null
  issued_at: number
  acked_at: number | null
}

export class BotInjectionService {
  private readonly db: Db
  private readonly hub: Hub
  private readonly cfg: Config
  private readonly log: Log
  private readonly registry: BotRegistryService
  private readonly router: ToolRouter
  private readonly now: () => number

  constructor(deps: BotInjectionDeps) {
    this.db = deps.db
    this.hub = deps.hub
    this.cfg = deps.cfg
    this.log = deps.log
    this.registry = deps.registry
    this.router = deps.router
    this.now = deps.now ?? Date.now
  }

  /**
   * Build the effective `Principal` used to evaluate `ToolRouter.listFor` & `ProjectsService.getBoard`
   * for `bot`, ensuring the tool surface strictly matches the Bot's cryptographic role (`botKind`).
   */
  private syntheticPrincipalForBot(bot: BotRegistryRecord): Principal {
    if (bot.kind === 'chief') {
      return { kind: 'token', role: 'client', deviceId: bot.hostDeviceId ?? 'dev_bot_internal', tokenId: 'tok_injection_chief', scope: 'read', agent: true, botKind: 'chief' }
    }
    return {
      kind: 'token',
      role: 'client',
      deviceId: bot.hostDeviceId ?? 'dev_bot_internal',
      tokenId: `tok_injection_${bot.id}`,
      scope: 'read',
      agent: true,
      agentId: bot.id,
      ...(bot.kind === 'project' && bot.projectId ? { projectId: bot.projectId } : {}),
      botKind: bot.kind,
    }
  }

  /**
   * Enforce strict Batch 1 identity isolation:
   * - Admin can prepare/ack for any Bot.
   * - Chief token (`agent=true, agentId=undefined, botKind='chief'|undefined`) can prepare/ack for `'chief'`,
   *   and when `allowHostDelegate` is set (built-in DSH host preparing for a co-hosted subordinate bot) can prepare
   *   with the subordinate bot's own restricted synthetic principal (never leaking Chief's board/tools!).
   * - Any non-Chief Bot token (`agentId !== undefined`) can ONLY prepare/ack for its OWN `botId === principal.agentId`.
   */
  assertCallerAuthorized(botId: string, principal: Principal, opts: { allowHostDelegate?: boolean } = {}): void {
    if (principal.kind === 'admin') return
    if (principal.role !== 'client' || principal.agent !== true) {
      throw new ProtocolError('E_FORBIDDEN', 'bot injection endpoints require an agent-scoped bot token or admin token')
    }
    const isChiefToken = principal.agentId === undefined && (principal.botKind === undefined || principal.botKind === 'chief')
    if (isChiefToken) {
      if (botId === CHIEF_BOT_ID || opts.allowHostDelegate === true) return
      throw new ProtocolError('E_FORBIDDEN', 'chief token cannot impersonate a subordinate bot without host delegation')
    }
    if (principal.agentId !== botId) {
      throw new ProtocolError('E_FORBIDDEN', 'bot token may only access injection bundles for its own botId', {
        tokenBotId: principal.agentId ?? null,
        requestedBotId: botId,
      })
    }
  }

  private async resolveExternalMcpSurface(bot: BotRegistryRecord): Promise<ExternalMcpSurfaceItem[]> {
    if (!bot.permissionProfile.canAccessMcpRelay) return []
    const rows = (await this.db.query<{
      server_id: string
      slug: string
      name: string
      allowed_tools_json: string[] | null
    }>(
      `SELECT s.id AS server_id, s.slug, s.name, b.allowed_tools_json
         FROM mcp_agent_bindings b
         JOIN mcp_servers s ON s.id = b.server_id
        WHERE b.agent_id = $1 AND b.enabled = true AND s.enabled = true
        ORDER BY s.slug ASC, s.id ASC`,
      [bot.id],
    )).rows
    return rows.map((r) => ({
      serverId: r.server_id,
      slug: r.slug,
      name: r.name,
      relayPath: `/api/v1/mcp/relay/${r.server_id}`,
      allowedTools: Array.isArray(r.allowed_tools_json) ? r.allowed_tools_json : null,
    }))
  }

  private buildRoleContract(
    bot: BotRegistryRecord,
    toolSurface: InjectionToolSurface,
    opts: { supervisorName: string | null; subordinates: Array<{ id: string; name: string; kind: BotKind }>; diskless: boolean },
  ): string {
    const lines: string[] = [
      `[Anywhere Unified Bot Contract ${UNIFIED_INJECTION_CONTRACT_VERSION}]`,
      `bot_id=${bot.id} · kind=${bot.kind} · name=${bot.name} · mode=${bot.executionMode} · executor=${bot.executorKind}`,
    ]
    if (bot.role) lines.push(`role: ${bot.role}`)
    if (bot.kind === 'chief') {
      lines.push(`你是内置总管 ${CHIEF_BOT_NAME}（chief），负责协调项目、下级 Bot 与设备会话。专属长期记忆：${bot.memoryPath}。`)
    } else if (bot.kind === 'monitor') {
      lines.push(`你是只读信息源Bot（${bot.id}），严禁写入 Vault 文档或执行外部写操作。`)
    } else if (bot.kind === 'reporter') {
      lines.push(`你是简报Bot（${bot.id}），仅允许在 journal/ 与专属目录 ${bot.memoryPath} 写入，结束前必须调用 report_deliver。`)
    } else if (bot.kind === 'project') {
      lines.push(`你是托管项目管家（${bot.id}，project=${bot.projectId ?? 'unbound'}），汇报上级：${opts.supervisorName ?? CHIEF_BOT_NAME}。bots/org.md 为只读，仅总管与用户可修改。`)
    } else {
      lines.push(`你是专项 Bot（${bot.id}），不是总管；汇报上级：${opts.supervisorName ?? CHIEF_BOT_NAME}。bots/org.md 为只读，仅总管与用户可修改。`)
    }
    if (opts.subordinates.length > 0) {
      lines.push(`直接下级：${opts.subordinates.map((s) => `${s.name}(${s.id}/${s.kind})`).join('、')}`)
    }
    lines.push(`记忆路径：${bot.memoryPath}${bot.profilePath ? ` · 名牌：${bot.profilePath}` : ''}`)
    if (opts.diskless) {
      const memTools = (toolSurface.expectedMemoryTools ?? []).join(', ')
      lines.push(`无盘文档与记忆工具（anywhere-memory MCP ${toolSurface.memoryMcpEndpoint ?? toolSurface.memoryEndpoint}）：${memTools || 'memory_read, memory_write, doc_list, doc_read, doc_write'}；所有读写均经 AnywhereAI 校验管线与权限过滤。`)
    }
    lines.push(`授权 Hub MCP 工具（${String(toolSurface.allowedTools.length)} 个，接口 ${toolSurface.mcpEndpoint}）：${toolSurface.allowedTools.join(', ')}`)
    lines.push(formatAdaptiveNativeToolNote(toolSurface, opts.diskless))
    if (bot.executorKind === 'acp' || bot.executorKind === 'local-cli') {
      lines.push('沙盒隔离边界：你当前运行在 AnywhereAI 隔离 Bot 环境中，可直接使用执行器原生工具处理正常项目与工作区任务，但禁止访问宿主机敏感凭据与系统配置路径（如 .ssh / .aws / .gnupg / .anywhereai / .claude / .codex / Shell 启动文件 / /etc/shadow 等）及未授权的个人 MCP 服务；平台控制面与记忆文档请调用上述 anywhere / anywhere-memory MCP 工具。')
    }
    if (bot.instructions && bot.instructions.trim() !== '') {
      lines.push(`附加说明：${bot.instructions.trim().slice(0, 1500)}`)
    }
    return lines.join('\n')
  }

  private buildConventionsBlock(bot: BotRegistryRecord, toolSurface: InjectionToolSurface, diskless: boolean): string {
    const rules: string[] = [
      '[Anywhere 统一行为约定]',
      '- `[NO_REPLY]` 静默约定：若本轮唤醒仅属内部回声/确认/无实质进展且无需向用户回复，完成内部记录后仅输出 `[NO_REPLY]` 结束本轮，切勿刷屏。',
      '- 发卡与待办铁律：有 `todo_add` 权限时，派发实质执行任务前先 `todo_add` 建待办再传 `todo_id` 调 `agent_send`；严禁直接将未完成待办改为 `- [x]` 或 `state=done`；仅在任务完工交付时调用 `review_request` 发验收卡（未完工禁提前发卡）；产出可交互 `.html` 原型/演示/报告时必须原样附在 `files`（或 Vault `docs`）直发收件箱供用户交互预览，严禁用静态截图代替可交互 HTML（HTML 须离线自包含，勿依赖外网 CDN 脚本）；已有未结卡必须传原 `card="acc_xxx"` 原地更新，严禁另开新卡；刚派单/处理中严禁向原卡发「收到/已派发/处理中」类纯进度回复（会误将原卡状态翻成「已回复」）。',
      `- 记忆归属与读写：专属长期记忆位于 \`${bot.memoryPath}\`（共享背景在 \`memory\`）；${diskless ? `请直接调用 \`anywhere-memory\` MCP 工具（\`memory_read\` / \`memory_write\` / \`doc_list\` / \`doc_read\` / \`doc_write\`，接口 \`${toolSurface.memoryMcpEndpoint ?? toolSurface.memoryEndpoint}\`）读写记忆与受控文档。` : `可通过本地 Vault 或服务端接口 \`${toolSurface.memoryEndpoint}\` 读写。`}`,
    ]
    if (bot.kind !== 'chief') {
      rules.push('- 组织关系约束：`bots/org.md` 仅总管 Anywhere 与人类用户可写，下级 Bot 严禁修改组织架构。')
    }
    return rules.join('\n')
  }

  /**
   * Prepare one pre-turn injection bundle + role tool surface + capability parity check,
   * and issue a durable `receiptId` (`inj_*`) for executor acknowledgement & drift detection.
   */
  async prepare(
    botId: string,
    rawReq: PreTurnInjectionRequest,
    principal: Principal,
    opts: { allowHostDelegate?: boolean } = {},
  ): Promise<PreTurnInjectionBundle> {
    this.assertCallerAuthorized(botId, principal, opts)

    let bot = await this.registry.getBot(botId)
    if (!bot && botId === CHIEF_BOT_ID) {
      bot = await this.registry.ensureChiefRow()
    }
    if (!bot || bot.status === 'deleted') {
      throw new ProtocolError('E_NOT_FOUND', 'bot not found in server registry', { botId })
    }

    const executionMode = rawReq.executionMode ?? bot.executionMode
    const executorKind = rawReq.executorKind ?? bot.executorKind
    const sessionId = rawReq.sessionId ?? bot.primarySessionId ?? null
    const turn = rawReq.turn ?? 0

    let agentDecl: AgentDecl | undefined
    let deviceCaps: readonly string[] | undefined
    let deviceTransport: string | undefined
    if (bot.hostDeviceId) {
      const dev = await this.hub.auth.getDevice(bot.hostDeviceId)
      const hello = dev?.node_hello as NodeHello | null | undefined
      agentDecl = hello?.agents?.find((a) => a.id === (bot.hostAgentId ?? bot.id))
      const metaObj = hello?.meta as Record<string, unknown> | undefined
      const rawCaps = metaObj?.['capabilities']
      deviceCaps = Array.isArray(rawCaps) ? rawCaps.filter((x): x is string => typeof x === 'string') : undefined
      if (typeof metaObj?.['transport'] === 'string') deviceTransport = metaObj['transport']
    }

    const effectivePrincipal = this.syntheticPrincipalForBot(bot)
    const [listedTools, externalMcpServers] = await Promise.all([
      this.router.listFor(effectivePrincipal, { skipAdaptiveFilter: true }),
      this.resolveExternalMcpSurface(bot),
    ])

    const hasIsolatedBotAuth = Boolean(bot.executorAuth?.configured && bot.executorAuth.engine === bot.executorEngine)
    const liveAuthReady = agentDecl !== undefined && !hasIsolatedBotAuth
      ? (agentDecl.state !== 'needs_login' && agentDecl.state !== 'unavailable')
      : undefined
    const declared = resolveExecutorCapabilities({
      executionMode,
      executorKind,
      botKind: bot.kind,
      agentDecl,
      targetAgentId: bot.hostAgentId ?? bot.id,
      deviceCapabilities: deviceCaps,
      deviceTransport,
      hasLocalVaultMirror: executionMode === 'server' ? Boolean(this.cfg.AA_VAULT) : undefined,
      persistedCapabilities: bot.declaredCapabilities,
      overrides: {
        ...(liveAuthReady !== undefined ? { authReady: liveAuthReady } : {}),
        ...(hasIsolatedBotAuth ? { authReady: true } : {}),
        ...(rawReq.declaredCapabilities ?? {}),
      },
    })

    if (Array.isArray(rawReq.declaredCapabilities?.probedNativeTools) && rawReq.declaredCapabilities.probedNativeTools.length > 0) {
      await this.registry.recordProbedNativeTools(bot.id, rawReq.declaredCapabilities.probedNativeTools).catch(() => false)
    }

    const baseAllowedTools = listedTools.map((t) => t.name)
    const effectiveTools = resolveBotEffectiveTools({
      baseTools: baseAllowedTools,
      executorKind,
      executorEngine: declared.executorEngine,
      botKind: bot.kind,
      agentDecl,
      targetAgentId: bot.hostAgentId ?? bot.id,
      persistedDeclared: bot.declaredCapabilities,
      declared: rawReq.declaredCapabilities,
      probedNativeTools: declared.probedNativeTools,
    })
    const allowedTools = effectiveTools.tools
    const omittedAdaptiveTools = effectiveTools.omittedAdaptiveTools
    const nativeCapabilities = extractNativeCapabilities(effectiveTools.nativeCapabilities)

    const parity = evaluateCapabilityParity({
      botKind: bot.kind,
      executionMode,
      executorKind,
      declared,
      ...(executorKind === 'acp' ? { dialectId: resolveAcpDialectId(agentDecl, bot.hostAgentId ?? bot.id) } : {}),
      allowedTools,
      vaultWriteScope: bot.permissionProfile.vaultWriteScope,
      now: this.now(),
    })

    if (parity.status === 'rejected') {
      throw new ProtocolError('E_CAPABILITY_UNSUPPORTED', `executor (${executorKind}/${executionMode}) cannot satisfy required capabilities for ${bot.kind} bot`, {
        botId: bot.id,
        capabilityParity: parity as unknown as import('@anywhereai/protocol').JsonValue,
      })
    }
    if (rawReq.strictParity === true && parity.status === 'degraded' && rawReq.allowDegraded !== true) {
      throw new ProtocolError('E_CAPABILITY_DEGRADED', `executor (${executorKind}/${executionMode}) is degraded for ${bot.kind} bot; set allowDegraded=true to accept`, {
        botId: bot.id,
        capabilityParity: parity as unknown as import('@anywhereai/protocol').JsonValue,
      })
    }

    const expectedMemoryTools = [...expectedMemoryToolsForKind(bot.kind)]
    const toolSurfaceCore = {
      mcpEndpoint: '/api/v1/mcp',
      memoryMcpEndpoint: `/api/v1/bots/${encodeURIComponent(bot.id)}/mcp`,
      memoryEndpoint: `/api/v1/bots/${encodeURIComponent(bot.id)}/memory`,
      docsEndpoint: `/api/v1/bots/${encodeURIComponent(bot.id)}/docs`,
      allowedTools,
      expectedMemoryTools,
      externalMcpServers,
      docWriteScope: bot.permissionProfile.vaultWriteScope,
      serverDocApiAvailable: true,
      nativeCapabilities,
      ...(omittedAdaptiveTools.length > 0 ? { omittedAdaptiveTools } : {}),
    }
    const toolSurface: InjectionToolSurface = {
      ...toolSurfaceCore,
      hash: sha256(JSON.stringify(toolSurfaceCore)),
    }

    // Resolve org supervisor & direct subordinates from server registry
    const allBots = await this.registry.listBots({ includeDeleted: false })
    const supervisor = bot.reportsTo ? allBots.find((b) => b.id === bot.reportsTo) : undefined
    const subordinates = allBots
      .filter((b) => b.reportsTo === bot.id && b.kind !== 'monitor' && b.kind !== 'reporter')
      .map((b) => ({ id: b.id, name: b.name, kind: b.kind }))

    const diskless = !declared.localVaultMirror
    const contractText = this.buildRoleContract(bot, toolSurface, {
      supervisorName: supervisor?.name ?? (bot.reportsTo === CHIEF_BOT_ID ? CHIEF_BOT_NAME : bot.reportsTo),
      subordinates,
      diskless,
    })
    const contractHash = sha256(contractText)
    const reset = rawReq.clientState?.reset === true
    const prevHashes = reset ? {} : (rawReq.clientState?.sectionHashes ?? {})
    const contractChanged = reset || rawReq.clientState?.contractHash !== contractHash

    const contextDeltas: InjectionContextDelta[] = []
    const skippedSections: string[] = []
    const pushSection = (
      kind: InjectionContextDelta['kind'],
      sourceKind: string,
      text: string,
      optsSec: { alwaysInject?: boolean; promptCompensated?: boolean } = {},
    ): void => {
      const clean = text.trim()
      if (!clean) return
      const hash = sha256(clean)
      if (!optsSec.alwaysInject && prevHashes[kind] === hash) {
        skippedSections.push(kind)
        return
      }
      contextDeltas.push({
        kind,
        sourceKind,
        text: clean,
        hash,
        changed: true,
        promptCompensated: optsSec.promptCompensated === true,
      })
    }

    const isInteractive = bot.kind === 'chief' || bot.kind === 'project' || bot.kind === 'custom' || bot.kind === 'external'
    const nowMs = this.now()

    if (isInteractive) {
      const tzSettings = await this.hub.proactivity?.get().catch(() => undefined)
      const tz = tzSettings?.timezone || 'Asia/Shanghai'
      pushSection('time', 'anywhere-time', formatTimeContext(nowMs, tz), { alwaysInject: true })
    }

    if (bot.kind === 'chief') {
      const [board, vaultOverview, mem] = await Promise.all([
        buildChiefBoard(this.db, {
          maxChars: this.cfg.AA_CHIEF_BOARD_CHARS,
          now: nowMs,
          isOnline: (id) => this.hub.isOnline(id),
          offlineSince: (id) => this.hub.offlineSinceOf(id),
        }),
        (async () => {
          const botTeamSummary = await this.hub.botOrg?.buildChiefTeamOverview().catch(() => undefined)
          return buildVaultOverview(this.db, {
            maxChars: this.cfg.AA_CHIEF_VAULT_CHARS,
            vaultPath: this.cfg.AA_VAULT,
            compact: true,
            includeCuratedMemory: false,
            ...(botTeamSummary ? { botTeamSummary } : {}),
          })
        })(),
        buildBotMemoryContext(this.db, { botId: CHIEF_BOT_ID, includeActiveProjects: false }),
      ])
      pushSection('board', 'anywhere-digest', board.text)
      pushSection('vault_overview', 'anywhere-vault', vaultOverview.text)
      if (mem.text) pushSection('memory', 'anywhere-memory', mem.text)
    } else if (bot.kind === 'project') {
      const [projBoard, mem] = await Promise.all([
        bot.projectId && this.hub.projects
          ? this.hub.projects.getBoard(bot.projectId, effectivePrincipal).catch(() => undefined)
          : Promise.resolve(undefined),
        buildBotMemoryContext(this.db, { botId: bot.id, includeActiveProjects: true }),
      ])
      if (projBoard) {
        pushSection('project_board', 'anywhere-digest', formatScopedProjectBoard(projBoard as unknown as Record<string, unknown>, this.cfg.AA_CHIEF_BOARD_CHARS))
      }
      if (mem.text) pushSection('memory', 'anywhere-memory', mem.text)
    } else if (bot.kind === 'custom' || bot.kind === 'external') {
      const mem = await buildBotMemoryContext(this.db, { botId: bot.id, includeActiveProjects: true })
      if (mem.text) pushSection('memory', 'anywhere-memory', mem.text)
    }

    if (isInteractive) {
      const promptCompensatedConventions = declared.preTurnHook !== 'native_hook' || declared.noReplySuppression !== 'native'
      pushSection(
        'conventions',
        'anywhere-conventions',
        this.buildConventionsBlock(bot, toolSurface, diskless),
        { promptCompensated: promptCompensatedConventions },
      )
    }

    // If this session was rebound across executors, inject a bounded continuity handoff block once per switch
    // (durably marked consumed via `bot_execution_switches.handoff_acked_at` upon clean ack).
    if (sessionId) {
      const handoff = await buildPostRebindHandoffSnapshot(this.db, bot, sessionId)
      if (handoff?.text) {
        pushSection('handoff', 'anywhere-handoff', handoff.text, { promptCompensated: true })
      }
    }

    const bundleHash = sha256(JSON.stringify({
      botId: bot.id,
      botKind: bot.kind,
      contractHash,
      toolSurfaceHash: toolSurface.hash,
      deltas: contextDeltas.map((d) => ({ kind: d.kind, hash: d.hash })),
      skipped: skippedSections,
    }))

    const receiptId = newId('inj')
    await this.db.query(
      `INSERT INTO bot_injection_receipts(
         id, bot_id, session_id, turn, bundle_hash, contract_hash, tool_surface_hash, expected_tools, expected_memory_tools,
         executor_kind, execution_mode, injected_sections, skipped_sections, degraded_capabilities,
         prompt_compensated, issued_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10,$11,$12::jsonb,$13::jsonb,$14::jsonb,$15::jsonb,$16)`,
      [
        receiptId,
        bot.id,
        sessionId,
        turn,
        bundleHash,
        contractHash,
        toolSurface.hash,
        JSON.stringify(allowedTools),
        JSON.stringify(expectedMemoryTools),
        executorKind,
        executionMode,
        JSON.stringify(contextDeltas.map((d) => d.kind)),
        JSON.stringify(skippedSections),
        JSON.stringify(parity.degradedReasons),
        JSON.stringify(parity.promptCompensatedBehaviors),
        nowMs,
      ],
    )

    return {
      receiptId,
      botId: bot.id,
      botKind: bot.kind,
      sessionId,
      turn,
      executionMode,
      executorKind,
      issuedAt: nowMs,
      bundleHash,
      contract: {
        version: UNIFIED_INJECTION_CONTRACT_VERSION,
        hash: contractHash,
        text: contractText,
        changed: contractChanged,
      },
      contextDeltas,
      skippedSections,
      toolSurface,
      capabilityParity: parity,
      conventions: {
        noReplyToken: '[NO_REPLY]',
        silentAbsorb: isInteractive,
        cardRulesRequired: isInteractive,
        memoryPath: bot.memoryPath,
        orgDocReadOnly: bot.kind !== 'chief',
      },
    }
  }

  /**
   * Acknowledge an injection bundle from an executor and run drift detection
   * (contract hash, injected sections, missing Hub tools, unauthorized extra Hub tools).
   */
  async ack(
    botId: string,
    input: InjectionAck,
    principal: Principal,
    opts: { allowHostDelegate?: boolean; tripBreakerOnCapabilityLoss?: boolean } = {},
  ): Promise<InjectionDriftReport> {
    this.assertCallerAuthorized(botId, principal, opts)

    const row = (await this.db.query<ReceiptRow>(
      `SELECT * FROM bot_injection_receipts WHERE id = $1 AND bot_id = $2`,
      [input.receiptId, botId],
    )).rows[0]
    if (!row) {
      throw new ProtocolError('E_NOT_FOUND', 'injection receipt not found for this bot', {
        receiptId: input.receiptId,
        botId,
      })
    }

    const contractDrift = input.appliedContractHash !== row.contract_hash
    const bundleDrift = input.appliedBundleHash !== row.bundle_hash

    const appliedSet = new Set(input.appliedSections)
    const missingSections = (row.injected_sections ?? []).filter((s) => !appliedSet.has(s))

    const expectedTools = Array.isArray(row.expected_tools) ? row.expected_tools : []
    const expectedSet = new Set(expectedTools)

    const normalizedMountedHubTools = new Set<string>()
    for (const rawName of input.mountedTools) {
      if (rawName.startsWith('mcp__anywhere__')) {
        normalizedMountedHubTools.add(rawName.slice('mcp__anywhere__'.length))
      } else if (ALL_HUB_TOOL_SET.has(rawName)) {
        normalizedMountedHubTools.add(rawName)
      }
    }

    const missingTools = expectedTools.filter((t) => !normalizedMountedHubTools.has(t))
    const unauthorizedExtraTools = [...normalizedMountedHubTools].filter((t) => !expectedSet.has(t))

    // Verify per-Bot Memory MCP tools when reported by live-verified non-DSH executors (`claude`/`codex`)
    const expectedMemoryTools = Array.isArray(row.expected_memory_tools) ? row.expected_memory_tools : []
    const normalizedMountedMemoryTools = new Set<string>()
    if (Array.isArray(input.mountedMemoryTools)) {
      for (const rawName of input.mountedMemoryTools) {
        if (rawName.startsWith('mcp__anywhere-memory__')) {
          normalizedMountedMemoryTools.add(rawName.slice('mcp__anywhere-memory__'.length))
        } else if (ALL_MEMORY_TOOL_SET.has(rawName)) {
          normalizedMountedMemoryTools.add(rawName)
        }
      }
    }
    const checkMemoryTools = input.liveVerified === true || Array.isArray(input.mountedMemoryTools)
    const missingMemoryTools = checkMemoryTools
      ? expectedMemoryTools.filter((t) => !normalizedMountedMemoryTools.has(t))
      : []

    // Verify live MCP server connection statuses when reported
    const mcpServerErrors: string[] = []
    if (Array.isArray(input.mcpServerStatuses)) {
      for (const st of input.mcpServerStatuses) {
        const statusLower = st.status.toLowerCase()
        if (statusLower !== 'connected' && statusLower !== 'ok' && statusLower !== 'ready') {
          mcpServerErrors.push(`${st.name}: ${st.status}${st.error ? ` (${st.error})` : ''}`)
        } else if (st.error) {
          mcpServerErrors.push(`${st.name}: ${st.error}`)
        }
      }
    }

    const driftDetected = contractDrift
      || bundleDrift
      || missingSections.length > 0
      || missingTools.length > 0
      || missingMemoryTools.length > 0
      || unauthorizedExtraTools.length > 0
      || mcpServerErrors.length > 0

    const issues: string[] = []
    if (contractDrift) issues.push('contract_hash_mismatch')
    if (bundleDrift) issues.push('bundle_hash_mismatch')
    if (missingSections.length > 0) issues.push(`missing_sections:${missingSections.join(',')}`)
    if (missingTools.length > 0) issues.push(`missing_tools:${missingTools.join(',')}`)
    if (missingMemoryTools.length > 0) issues.push(`missing_memory_tools:${missingMemoryTools.join(',')}`)
    if (unauthorizedExtraTools.length > 0) issues.push(`unauthorized_extra_tools:${unauthorizedExtraTools.join(',')}`)
    if (mcpServerErrors.length > 0) issues.push(`mcp_server_errors:${mcpServerErrors.join('; ')}`)
    const summary = driftDetected ? `drift detected: ${issues.join('; ')}` : 'ok: injection & tool surface verified'

    const ackedAt = this.now()
    if (Array.isArray(input.probedNativeTools) && input.probedNativeTools.length > 0) {
      await this.registry.recordProbedNativeTools(botId, input.probedNativeTools).catch(() => false)
    }
    const driftDetails = {
      contractDrift,
      bundleDrift,
      missingSections,
      missingTools,
      missingMemoryTools,
      unauthorizedExtraTools,
      mcpServerErrors,
      liveVerified: input.liveVerified === true,
      ...(input.isolated !== undefined ? { isolated: input.isolated } : {}),
      ...(Array.isArray(input.probedNativeTools) && input.probedNativeTools.length > 0
        ? { probedNativeTools: [...input.probedNativeTools] }
        : {}),
      summary,
      ...(input.notes ? { notes: input.notes } : {}),
    }

    await this.db.query(
      `UPDATE bot_injection_receipts
          SET client_ack_hash = $2,
              client_applied_sections = $3::jsonb,
              client_tool_names = $4::jsonb,
              client_memory_tool_names = $5::jsonb,
              mcp_server_statuses = $6::jsonb,
              live_verified = $7,
              drift_detected = $8,
              drift_details = $9::jsonb,
              acked_at = $10
        WHERE id = $1`,
      [
        row.id,
        input.appliedBundleHash,
        JSON.stringify(input.appliedSections),
        JSON.stringify(input.mountedTools),
        input.mountedMemoryTools !== undefined ? JSON.stringify(input.mountedMemoryTools) : null,
        input.mcpServerStatuses !== undefined ? JSON.stringify(input.mcpServerStatuses) : null,
        input.liveVerified === true,
        driftDetected,
        JSON.stringify(driftDetails),
        ackedAt,
      ],
    )

    // Mark pending switch handoff(s) durably consumed once the incoming executor acknowledges
    // applying the `handoff` section without drift, so Core restarts never re-inject stale handoffs.
    if (!driftDetected && appliedSet.has('handoff') && (row.injected_sections ?? []).includes('handoff')) {
      await this.db.query(
        `UPDATE bot_execution_switches
            SET handoff_acked_at = $2
          WHERE bot_id = $1 AND handoff_acked_at IS NULL`,
        [botId, ackedAt],
      ).catch(() => undefined)
    }

    // Runtime capability-loss circuit breaker (Rule #5):
    // When a live-verified CLI executor (`claude` / `codex`) loses required tools, memory tools, MCP connection,
    // unauthorized extra tools appear, or injected sections are dropped, trip the breaker immediately rather than
    // silently degrading into a crippled chatbot!
    const hasFatalCapabilityLoss = missingTools.length > 0
      || missingMemoryTools.length > 0
      || unauthorizedExtraTools.length > 0
      || mcpServerErrors.length > 0
      || missingSections.length > 0
      || contractDrift
    const shouldTripBreaker = hasFatalCapabilityLoss
      && (opts.tripBreakerOnCapabilityLoss === true || (input.liveVerified === true && (row.executor_kind === 'local-cli' || row.executor_kind === 'acp')))

    let circuitTripped = false
    let circuitBreaker: BotCircuitBreakerState | null = null
    if (shouldTripBreaker) {
      circuitBreaker = await this.registry.tripCircuitBreaker(botId, {
        code: 'E_BOT_CIRCUIT_OPEN',
        reason: summary,
        receiptId: row.id,
        missingTools,
        missingMemoryTools,
        unauthorizedExtraTools,
        missingSections,
        mcpServerErrors,
      })
      circuitTripped = true
    }

    if (driftDetected) {
      this.log.warn({ botId, receiptId: row.id, issues, circuitTripped }, 'bot injection drift detected')
    }

    return {
      ok: true,
      receiptId: row.id,
      botId,
      driftDetected,
      contractDrift,
      bundleDrift,
      missingSections,
      missingTools,
      ...(missingMemoryTools.length > 0 ? { missingMemoryTools } : {}),
      unauthorizedExtraTools,
      ...(mcpServerErrors.length > 0 ? { mcpServerErrors } : {}),
      ...(circuitTripped ? { circuitTripped, circuitBreaker } : {}),
      summary,
      ackedAt,
    }
  }

  /** List recent injection receipts & drift summary for a Bot (auditing/verification). */
  async listReceipts(botId: string, limit = 20): Promise<{
    botId: string
    total: number
    driftedCount: number
    receipts: Array<Record<string, unknown>>
  }> {
    const [rowsRes, countRes] = await Promise.all([
      this.db.query<ReceiptRow>(
        `SELECT * FROM bot_injection_receipts WHERE bot_id = $1 ORDER BY issued_at DESC, turn DESC, id DESC LIMIT $2`,
        [botId, Math.max(1, Math.min(100, limit))],
      ),
      this.db.query<{ total: string; drifted: string }>(
        `SELECT count(*)::text AS total, count(*) FILTER (WHERE drift_detected)::text AS drifted
           FROM bot_injection_receipts WHERE bot_id = $1`,
        [botId],
      ),
    ])
    return {
      botId,
      total: Number(countRes.rows[0]?.total ?? 0),
      driftedCount: Number(countRes.rows[0]?.drifted ?? 0),
      receipts: rowsRes.rows.map((r) => {
        const dd = (r.drift_details && typeof r.drift_details === 'object' ? r.drift_details : undefined) as Record<string, unknown> | undefined
        return {
          receiptId: r.id,
          botId: r.bot_id,
          sessionId: r.session_id,
          turn: r.turn,
          bundleHash: r.bundle_hash,
          contractHash: r.contract_hash,
          toolSurfaceHash: r.tool_surface_hash,
          expectedTools: r.expected_tools,
          expectedMemoryTools: r.expected_memory_tools ?? [],
          executorKind: r.executor_kind,
          executionMode: r.execution_mode,
          injectedSections: r.injected_sections,
          skippedSections: r.skipped_sections,
          degradedCapabilities: r.degraded_capabilities,
          promptCompensated: r.prompt_compensated,
          clientAckHash: r.client_ack_hash,
          clientAppliedSections: r.client_applied_sections,
          clientToolNames: r.client_tool_names,
          clientMemoryToolNames: r.client_memory_tool_names ?? null,
          mcpServerStatuses: r.mcp_server_statuses ?? null,
          liveVerified: r.live_verified === true,
          driftDetected: r.drift_detected,
          driftDetails: r.drift_details,
          ...(typeof dd?.['summary'] === 'string' ? { summary: dd['summary'] } : {}),
          ...(Array.isArray(dd?.['missingTools']) ? { missingTools: dd['missingTools'] } : {}),
          ...(Array.isArray(dd?.['missingMemoryTools']) ? { missingMemoryTools: dd['missingMemoryTools'] } : {}),
          ...(Array.isArray(dd?.['mcpServerErrors']) ? { mcpServerErrors: dd['mcpServerErrors'] } : {}),
          issuedAt: Number(r.issued_at),
          ackedAt: r.acked_at !== null ? Number(r.acked_at) : null,
        }
      }),
    }
  }
}
