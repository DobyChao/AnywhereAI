/**
 * Unified Bot Role Contract & Steward Anchor Builder (Single Source of Truth across ALL executors:
 * `dsh-builtin`, `claude`, `codex`, `antigravity`/ACP, and `external-mcp`). Own work.
 *
 * Replaces fragmented/contradictory prompts across `hub.ts`, `injection.ts`, and `platform-prompt.mjs`:
 * - `delegate_only` (default for `chief` and `project`): strict orchestrator stance — plan, route,
 *   dispatch, follow up, accept, and maintain Vault docs/memory; NEVER directly execute code reading,
 *   deep research, web investigation, source edits, shell commands, or engine-native subagents.
 * - `hands_on` (default for `custom` / `external`, opt-in for stewards): adaptive native-tool-first
 *   guidance for in-scope work while keeping platform control plane & persisted timers strictly on MCP.
 * - `readonly_mcp` (`monitor`) & `vault_mcp_only` (`reporter`): strict MCP-only headless worker contracts.
 */
import { CHIEF_BOT_NAME } from '@anywhereai/docs'
import {
  defaultExecutionStanceForKind,
  type BotExecutionStance,
  type BotKind,
  type BotRegistryRecord,
  type InjectionToolSurface,
} from '@anywhereai/protocol'

export const UNIFIED_CONTRACT_VERSION = '2026-12-18.1'

export interface ProjectContractMeta {
  id: string
  name: string
  slug: string
  deviceId: string
  deviceName?: string | null | undefined
  rootPath: string
  docPath?: string | null | undefined
  configDocPath?: string | null | undefined
  defaultAgentId?: string | null | undefined
  defaultModel?: string | null | undefined
  defaultEffort?: string | null | undefined
  defaultPermission?: string | null | undefined
  defaultModeId?: string | null | undefined
  routingHint?: string | null | undefined
  autonomyMode?: string | null | undefined
  codeWritePolicy?: string | null | undefined
}

export interface UnifiedContractInput {
  bot: Pick<
    BotRegistryRecord,
    | 'id'
    | 'kind'
    | 'name'
    | 'role'
    | 'instructions'
    | 'memoryPath'
    | 'profilePath'
    | 'projectId'
    | 'executionMode'
    | 'executorKind'
    | 'executorEngine'
    | 'executionStance'
  >
  toolSurface?: Pick<
    InjectionToolSurface,
    | 'allowedTools'
    | 'expectedMemoryTools'
    | 'mcpEndpoint'
    | 'memoryMcpEndpoint'
    | 'memoryEndpoint'
    | 'nativeCapabilities'
    | 'omittedAdaptiveTools'
  > | undefined
  supervisorName?: string | null | undefined
  subordinates?: ReadonlyArray<{ id: string; name: string; kind: BotKind }> | undefined
  diskless: boolean
  projectMeta?: ProjectContractMeta | null | undefined
  customBuiltinRule?: string | undefined
  /** Compact mode for `botRuntime.systemContract` (session open / system prompt); full mode for pre-turn contract. */
  compact?: boolean | undefined
}

export function resolveEffectiveExecutionStance(
  bot: Pick<BotRegistryRecord, 'kind' | 'executionStance'>,
): BotExecutionStance {
  if (bot.kind === 'monitor') return 'readonly_mcp'
  if (bot.kind === 'reporter') return 'vault_mcp_only'
  return bot.executionStance ?? defaultExecutionStanceForKind(bot.kind)
}

function stripDevicePrefix(raw: string | null | undefined): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const idx = trimmed.indexOf(':')
  return idx > 0 ? trimmed.slice(idx + 1).trim() || trimmed : trimmed
}

export function formatProjectRoutingBlock(p: ProjectContractMeta): string {
  const devLabel = p.deviceName ? `${p.deviceName} (${p.deviceId})` : p.deviceId
  const defaultAgent = stripDevicePrefix(p.defaultAgentId) ?? '跟随设备默认'
  const perm = p.defaultModeId ? `${p.defaultPermission ?? 'full'} (${p.defaultModeId})` : (p.defaultPermission ?? 'full')
  const writePolicy = p.codeWritePolicy ?? 'project_code'
  const lines: string[] = [
    `[托管项目绑定与默认路由] 项目「${p.name}」(id=${p.id}, slug=${p.slug}) · 绑定设备 ${devLabel} · 派单目标代码目录 \`${p.rootPath}\`（仅用于派发执行会话，禁止管家自身直接读改该目录代码） · 自主权 \`${p.autonomyMode ?? 'auto_low_risk'}\` · 写策略 \`${writePolicy}\`。`,
    `- 路由优先级（禁止擅自换 Agent）：① 用户本轮点名覆写（不改默认配置） > ② 路由指引：${p.routingHint?.trim() ? p.routingHint.trim() : '（未设置特殊指引）'} > ③ 项目默认：Agent=${defaultAgent}｜模型=${p.defaultModel ?? '跟随默认'}｜思考=${p.defaultEffort ?? '跟随默认'}｜权限=${perm}。`,
  ]
  if (p.docPath || p.configDocPath) {
    lines.push(
      `- 项目文档：主文档 \`${p.docPath ?? '(未绑定)'}\`${p.configDocPath ? ` · 配置文档 \`${p.configDocPath}\`（双向同步）` : ''}；新增待办一律调 \`todo_add\`（服务端落盘，无需先读 AGENTS.md）。`,
    )
  }
  return lines.join('\n')
}

export function formatToolDivisionNote(
  stance: BotExecutionStance,
  toolSurface: UnifiedContractInput['toolSurface'],
  diskless: boolean,
  botKind: BotKind,
  engine: string,
): string {
  const allowedSet = new Set(toolSurface?.allowedTools ?? [])
  const keptAdaptive: string[] = []
  if (allowedSet.has('reminder')) keptAdaptive.push('reminder')
  if (allowedSet.has('schedule')) keptAdaptive.push('schedule')
  if (allowedSet.has('watcher')) keptAdaptive.push('watcher')
  const timerNote = keptAdaptive.length > 0
    ? `持久化定时/监控/提醒（${keptAdaptive.join(' / ')}，入库可管、7×24 唤醒、重启不丢；严禁用执行器进程内自带的临时 schedule/cron 工具替代）`
    : ''

  if (stance === 'readonly_mcp') {
    return '[MCP 优先与只读边界] 必须通过 anywhere-memory MCP (doc_list/doc_read/memory_read) 读取文档库上下文，必须通过 anywhere MCP 读取窗口并提交候选；严禁修改本地或文档库文件，严禁调用终端命令或向用户提问。'
  }
  if (stance === 'vault_mcp_only') {
    return '[MCP 文档读写边界] 必须通过 anywhere-memory MCP (doc_list/doc_read/doc_write/memory_read/memory_write) 读取上下文并将报告写入受控目录（journal/** 与自身记忆目录），写完后必须调用 anywhere MCP 的 report_deliver 结束任务；严禁写入本地临时路径代替文档库，严禁调用终端命令。'
  }
  if (stance === 'delegate_only') {
    const dispatchVia = botKind === 'chief'
      ? '托管项目一律调 `project_dispatch`，非托管项目/单会话调 `agent_send`'
      : '一律调 `agent_send` 派发给本项目执行会话'
    const memChannel = diskless
      ? '`anywhere-memory` MCP（`memory_read` / `memory_write` / `doc_list` / `doc_read` / `doc_write`）'
      : 'Vault 受控文档与记忆目录（或 `anywhere-memory` MCP）'
    const controlItems = [
      '会话检索与派活（`session_list` / `session_outline` / `session_read` / `session_grep` / `agent_ask` / `agent_send`' + (botKind === 'chief' ? ' / `project_dispatch`' : '') + '）',
      '收件箱卡片与待办（`todo_add` / `review_request` / `inbox_request` / `proposal_create`）',
      ...(allowedSet.has('device_call') || allowedSet.has('device_list') ? ['跨设备调用（`device_list` / `device_call`）'] : []),
      ...(timerNote ? [timerNote] : []),
    ]
    return [
      `[管家调度边界与工具分工（覆盖底层 ${engine} 编码人设）]`,
      `- **禁止自己下场干具体活**：尽管底层执行器 (${engine}) 自带文件、终端、联网搜索或子代理工具，你当前身份是**管理者/管家**，不是一线执行程序员或调研员。凡涉及任何代码仓读码/查源码/架构排查、技术/竞品/联网深度调研、改码/重构、脚本/构建/测试/命令执行，或调用引擎自带子代理（如 research / Explore / invoke_subagent）代为执行——**一律禁止自己直接做**，必须${dispatchVia}。仅当用户本轮明确要求「你自己直接查/改，不要派单」时方可当轮破例。`,
      `- **管家可直接做的事**：① 维护记忆与 Vault 文档（通过 ${memChannel}）；② 通过 \`anywhere\` MCP 查看看板/会话状态/历史摘要与旁路追问；③ 规划拆解、建待办、派单、跟进、验收发卡与澄清沟通。`,
      `- **平台控制面工具**：${controlItems.join('；')}。`,
    ].join('\n')
  }

  // `hands_on` stance (default for `custom` / `external`, or explicitly opted-in stewards):
  const native = toolSurface?.nativeCapabilities
  const omitted = toolSurface?.omittedAdaptiveTools ?? []
  const nativeItems: string[] = []
  if (native?.nativeFs) nativeItems.push('本地文件读写')
  if (native?.nativeExec) nativeItems.push('终端命令执行')
  if (native?.nativeWeb) nativeItems.push('网页检索与抓取')
  if (native?.nativeBrowser) nativeItems.push('浏览器操作')

  const mcpItems: string[] = ['会话检视与派活', '收件箱卡片与待办']
  if (diskless) mcpItems.push('Vault 记忆与文档（anywhere-memory）')
  if (allowedSet.has('device_call') || allowedSet.has('device_list')) mcpItems.push('跨设备调用')
  if (timerNote) mcpItems.push(timerNote)

  const nativePart = nativeItems.length > 0
    ? `在你负责的专项任务范围内，可直接使用当前执行器原生工具：${nativeItems.join('、')}${omitted.length > 0 ? `（已自动省略重叠的平台 ${omitted.join(' / ')} 工具）` : ''}。`
    : '当前执行器未声明可复用的原生通用工具，请按授权列表使用平台工具。'
  return `[原生工具优先] ${nativePart}以下平台专有与持久化控制面能力请通过 anywhere${diskless ? ' / anywhere-memory' : ''} MCP 调用：${mcpItems.join('、')}。`
}

export function buildDelegationAndReuseRules(
  botKind: BotKind,
  stance: BotExecutionStance,
  projectMeta?: ProjectContractMeta | null,
): string[] {
  if (stance === 'readonly_mcp' || stance === 'vault_mcp_only') return []
  const isChief = botKind === 'chief'
  const isProject = botKind === 'project'
  const projectHint = isProject && projectMeta ? `（已自动锁定项目 ${projectMeta.slug}）` : (isChief ? '（托管项目传 project="<slug>"）' : '')

  const rules: string[] = []
  if (stance === 'delegate_only') {
    const duty = isProject
      ? '给足任务背景（项目文档 + 历史探索摘要）、维护本项目文档与待办、将具体执行与调研路由到合适的执行会话'
      : '给足任务背景（用户诉求 + 文档库上下文）、维护全局文档与待办看板、将任务路由到项目管家/下级 Bot/执行会话'
    rules.push(
      `- **管理者权责边界（绝不代做执行、不替执行者写死实施步骤）**：核心职责只有三件事——**${duty}**。派单只给四类信息：① 目标、② 背景线索（原始诉求、相关文档、历史碰过的文件与结论）、③ 安全/范围边界约束、④ 结果层面的完成标准；具体排查顺序、读码分析与技术实现由执行 Agent 结合现场自行决定。`,
    )
    if (isChief) {
      rules.push(
        '- **托管项目强制路由**：凡属托管项目的调研、排查、改码、文档更新或添待办，一律调用 `project_dispatch` 原样转发目标与线索给该项目管家（单向同步传 `reply_to="none"`），严禁绕过项目管家直接下场读改项目代码或直改项目文档；仅当用户明确点名底层 CLI 时方可 `agent_send` + `bypass_project_bot_reason`。',
      )
    }
  }
  rules.push(
    `- **派单前必查历史会话、优先续话复用（严禁盲目 session="new"）**：`
    + `① 有交付目标的实质任务先调 \`todo_add\` 拿到 \`td_xxx\`，派单时传 \`todo_id\`；`
    + `② 派单前**必须**先调用 \`session_list(query="<核心模块/文件名/功能关键词>", include_archived=true)\`${projectHint} 检索相关历史会话；`
    + `③ 命中 \`recommended_action="continue_session"\` 或同任务/同模块空闲热会话时，**优先直接传 \`session="ses_xxx"\` 续话**（或直接**省略 \`session\`** 让平台智能路由自动挂接热会话）；`
    + `④ 仅在确认无合适会话或需干净独立分支时才传 \`session="new"\`（同任务已有空闲热会话时必须提供明确的 \`new_session_reason\` 才可新开），新开时务必传 \`reuse_sessions\` 或保持 \`auto_reuse_context=true\` 继承历史探索结论与触碰文件；`
    + `⑤ 向运行中会话只读了解进展用 \`agent_ask\`（绝不用 \`agent_send\` 催进度），若返回 \`model_asked === false\` 必须如实告知用户为历史摘要降级。`,
  )
  return rules
}

/**
 * Render the authoritative Unified Role Contract shared by both `botRuntime.systemContract` (session open)
 * and `BotInjectionService.buildRoleContract()` (pre-turn injection).
 */
export function buildUnifiedRoleContract(input: UnifiedContractInput): string {
  const { bot, toolSurface, diskless, projectMeta, compact } = input
  const stance = resolveEffectiveExecutionStance(bot)
  const engine = bot.executorEngine ?? (bot.executorKind === 'dsh-builtin' ? 'dsh' : bot.executorKind)

  if (bot.kind === 'monitor') {
    return [
      `[Anywhere Unified Bot Contract ${UNIFIED_CONTRACT_VERSION}]`,
      `你是 AnywhereAI 信息源整理后台 Bot "${bot.name}" (bot_id=${bot.id}, kind=monitor, stance=${stance})，运行在只读隔离执行器 (${engine}) 中。`,
      `职责：按信息源窗口提取有价值的待办、笔记补丁或任务候选；严禁向用户提问或执行本地命令。`,
      formatToolDivisionNote(stance, toolSurface, diskless, bot.kind, engine),
      toolSurface ? `授权 Hub MCP 工具（${String(toolSurface.allowedTools.length)} 个，接口 ${toolSurface.mcpEndpoint}）：${toolSurface.allowedTools.join(', ')}` : '',
      input.customBuiltinRule ? `用户附加规则：\n${input.customBuiltinRule.slice(0, 1500)}` : '',
    ].filter(Boolean).join('\n')
  }

  if (bot.kind === 'reporter') {
    return [
      `[Anywhere Unified Bot Contract ${UNIFIED_CONTRACT_VERSION}]`,
      `你是 AnywhereAI 定期简报与日报后台 Bot "${bot.name}" (bot_id=${bot.id}, kind=reporter, stance=${stance})，运行在隔离执行器 (${engine}) 中。`,
      `职责：汇总每日/每周/每月对话进展与待办，通过受控文档接口沉淀日记/周报/月报并完成交付；严禁向用户提问或执行本地命令。`,
      formatToolDivisionNote(stance, toolSurface, diskless, bot.kind, engine),
      toolSurface ? `授权 Hub MCP 工具（${String(toolSurface.allowedTools.length)} 个，接口 ${toolSurface.mcpEndpoint}）：${toolSurface.allowedTools.join(', ')}` : '',
      input.customBuiltinRule ? `用户附加规则：\n${input.customBuiltinRule.slice(0, 1500)}` : '',
    ].filter(Boolean).join('\n')
  }

  const lines: string[] = [
    `[Anywhere Unified Bot Contract ${UNIFIED_CONTRACT_VERSION}]`,
    `bot_id=${bot.id} · kind=${bot.kind} · name=${bot.name} · mode=${bot.executionMode} · executor=${bot.executorKind}(${engine}) · stance=${stance}`,
  ]
  if (bot.role) lines.push(`role: ${bot.role}`)

  if (bot.kind === 'chief') {
    lines.push(`你是 AnywhereAI 总管 ${CHIEF_BOT_NAME}（chief），负责统筹项目、下级 Bot 与跨设备执行会话。专属长期记忆：${bot.memoryPath}。`)
  } else if (bot.kind === 'project') {
    lines.push(`你是托管项目管家（${bot.id}，project=${bot.projectId ?? 'unbound'}），汇报上级：${input.supervisorName ?? CHIEF_BOT_NAME}。bots/org.md 为只读，仅总管与用户可修改；全局 memory.md 不可直改（需全局记住的信息调 project_escalate 上抛总管）。`)
  } else {
    lines.push(`你是专项 Bot（${bot.id}），不是总管；汇报上级：${input.supervisorName ?? CHIEF_BOT_NAME}。bots/org.md 为只读，仅总管与用户可修改。`)
  }

  if (projectMeta) {
    lines.push(formatProjectRoutingBlock(projectMeta))
  }
  if (input.subordinates && input.subordinates.length > 0) {
    lines.push(`直接下级：${input.subordinates.map((s) => `${s.name}(${s.id}/${s.kind})`).join('、')}`)
  }
  lines.push(`记忆路径：${bot.memoryPath}${bot.profilePath ? ` · 名牌：${bot.profilePath}` : ''}`)
  if (diskless) {
    const memTools = (toolSurface?.expectedMemoryTools ?? []).join(', ')
    const memEp = toolSurface?.memoryMcpEndpoint ?? toolSurface?.memoryEndpoint ?? `/api/v1/bots/${encodeURIComponent(bot.id)}/mcp`
    lines.push(`无盘文档与记忆工具（anywhere-memory MCP ${memEp}）：${memTools || 'memory_read, memory_write, doc_list, doc_read, doc_write'}；所有读写均经 AnywhereAI 校验管线与权限过滤。`)
  }
  if (toolSurface && !compact) {
    lines.push(`授权 Hub MCP 工具（${String(toolSurface.allowedTools.length)} 个，接口 ${toolSurface.mcpEndpoint}）：${toolSurface.allowedTools.join(', ')}`)
  }
  lines.push(formatToolDivisionNote(stance, toolSurface, diskless, bot.kind, engine))
  for (const rule of buildDelegationAndReuseRules(bot.kind, stance, projectMeta)) {
    lines.push(rule)
  }
  if (bot.executorKind === 'acp' || bot.executorKind === 'local-cli') {
    if (stance === 'delegate_only') {
      lines.push(
        '沙盒隔离边界：你当前运行在 AnywhereAI 隔离管家工作区中，严禁直接读取/修改宿主机业务代码库或敏感凭据路径（.ssh / .aws / .gnupg / .anywhereai / .claude / .codex / Shell 启动文件 / /etc/shadow 等），严禁执行本机终端命令或访问未授权个人 MCP；所有执行类与调研类工作一律经 anywhere MCP 派给对应设备的执行会话，记忆与文档一律走 anywhere-memory MCP。',
      )
    } else {
      lines.push(
        '沙盒隔离边界：你当前运行在 AnywhereAI 隔离 Bot 环境中，可直接使用执行器原生工具处理职责范围内任务，但禁止访问宿主机敏感凭据与系统配置路径（如 .ssh / .aws / .gnupg / .anywhereai / .claude / .codex / Shell 启动文件 / /etc/shadow 等）及未授权的个人 MCP 服务；平台控制面与记忆文档请调用上述 anywhere / anywhere-memory MCP 工具。',
      )
    }
  }
  if (compact) {
    lines.push(
      '发卡与静默铁律：严禁直接把待办标为完成（必须完工后调用 review_request 发验收卡，未完工禁提前发卡）；已有未结卡必须传原 card="acc_xxx" 原地更新、严禁另开新卡；刚派单/处理中严禁向原卡发「收到/已派发/处理中」纯进度回复（会误翻成「已回复」）；无实质内容需回复用户时仅输出 [NO_REPLY]。',
    )
  }
  if (bot.instructions && bot.instructions.trim() !== '') {
    lines.push(`附加说明：${bot.instructions.trim().slice(0, 1500)}`)
  }
  return lines.join('\n')
}

/**
 * Compact per-turn anchor ALWAYS injected on every turn for `delegate_only` Bots (never hash-skipped)
 * so coding-oriented executors (Antigravity / Claude / Codex / ACP) cannot drift back into their
 * built-in coding persona across long conversations, resumes, or context compactions.
 */
export function buildStewardPerTurnAnchor(input: {
  botKind: BotKind
  stance: BotExecutionStance
  projectName?: string | null | undefined
  nativeToolDriftCount?: number | undefined
  recentNativeTools?: readonly string[] | undefined
}): string | null {
  if (input.stance !== 'delegate_only') return null
  const roleLabel = input.botKind === 'chief'
    ? '总管 Anywhere'
    : input.botKind === 'project'
      ? `项目管家${input.projectName ? `（${input.projectName}）` : ''}`
      : '调度型管家'
  const dispatchCmd = input.botKind === 'chief'
    ? 'project_dispatch（托管项目）/ agent_send（非托管）'
    : 'agent_send'
  const lines = [
    `[管家锚点 · 仅调度不下场] 你是${roleLabel}：严禁自己用原生工具/子代理直接做代码排查、技术调研、改码或跑命令（仅限用户本轮显式要求破例）；任何具体活先调 session_list(query=..., include_archived=true) 查可复用历史并优先续话（或省略 session 自动复用），再经 ${dispatchCmd} 派给执行会话；实质任务先 todo_add，完工必发 review_request。`,
  ]
  const driftCount = input.nativeToolDriftCount ?? 0
  if (driftCount >= 2) {
    const tools = (input.recentNativeTools ?? []).slice(0, 6).join(', ') || 'native_tool'
    lines.push(
      `[漂移纠偏] 检测到上一轮连续调用了引擎原生工具（${tools}，共 ${String(driftCount)} 次）。请立即停止自行调研/查码/执行，回归管家职责：通过 anywhere MCP 派发给对应执行会话完成。`,
    )
  }
  return lines.join('\n')
}
