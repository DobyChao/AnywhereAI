import { toolArgsOf, toolSemantic, type ToolNode } from '../../lib/agentEvents'

export type AgentAskDegradationReason = 'agent_unsupported' | 'device_offline' | 'fork_failed' | 'timeout'

export type ParsedProjectToolReceipt =
  | {
      kind: 'anywhere_dispatch'
      projectId?: string
      projectRef?: string
      botSessionId?: string
      taskId?: string
      goal?: string
    }
  | {
      kind: 'bot_route'
      action: 'new' | 'reuse'
      sessionId?: string
      agentRef?: string
      deviceId?: string
      title?: string
    }
  | {
      kind: 'anywhere_send'
      action: 'new' | 'reuse'
      sessionId?: string
      agentRef?: string
      deviceId?: string
      title?: string
      projectId?: string
      projectRef?: string
      cwd?: string
    }
  | {
      kind: 'agent_ask'
      sessionId?: string
      agentRef?: string
      deviceId?: string
      question?: string
      requestedMode?: string
      modeUsed?: 'fork' | 'snapshot' | 'digest'
      modelAsked: boolean
      degraded: boolean
      degradationReason?: AgentAskDegradationReason
      degradationNotice?: string
      answer?: string
      disclaimer?: string
    }

function tryJson(raw: string | undefined): Record<string, unknown> | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{')) return undefined
  try {
    const v: unknown = JSON.parse(trimmed)
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)

function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/**
 * Unwrap ACP/Antigravity lazy MCP dispatcher envelopes (`{ ServerName, ToolName, Arguments: {...} }`)
 * so `agent_send` / `project_dispatch` / `agent_ask` receipt fields resolve accurately.
 */
function unwrapReceiptArgs(rawArgs: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!rawArgs) return undefined
  const nested = rawArgs['Arguments'] ?? rawArgs['arguments']
  if (isRec(nested)) return nested
  if (typeof nested === 'string') {
    const parsed = tryJson(nested)
    if (parsed) return parsed
  }
  return rawArgs
}

export function canonicalAnywhereToolName(
  n: Pick<ToolNode, 'name' | 'rawTool' | 'server' | 'input' | 'kind' | 'locations'>,
): string | undefined {
  const rawArgs = toolArgsOf(n as ToolNode).args
  if (rawArgs) {
    const srv = str(rawArgs['ServerName']) ?? str(rawArgs['serverName']) ?? str(rawArgs['server_name'])
    const toolName = str(rawArgs['ToolName']) ?? str(rawArgs['toolName']) ?? str(rawArgs['tool_name'])
    if (srv === 'anywhere' && toolName) return toolName
  }
  const sem = toolSemantic(n as ToolNode)
  if (sem.category === 'mcp' && sem.mcp?.server === 'anywhere' && sem.mcp.tool && sem.mcp.tool !== 'call_mcp_tool') {
    return sem.mcp.tool
  }
  for (const cand of [n.rawTool, n.name]) {
    if (!cand) continue
    if (cand.startsWith('mcp__anywhere__')) return cand.slice('mcp__anywhere__'.length)
    if (cand === 'project_dispatch' || cand === 'agent_send' || cand === 'session_open' || cand === 'agent_ask') return cand
  }
  return undefined
}

export function parseProjectToolReceipt(
  n: Pick<ToolNode, 'name' | 'rawTool' | 'server' | 'input' | 'output' | 'kind' | 'locations'>,
  opts: { isProjectBotSession: boolean; isAnywhereSession: boolean },
): ParsedProjectToolReceipt | null {
  const tool = canonicalAnywhereToolName(n)
  if (!tool) return null
  const inArgs = unwrapReceiptArgs(toolArgsOf(n as ToolNode).args)
  const outObj = tryJson(n.output)

  if (tool === 'project_dispatch' && opts.isAnywhereSession) {
    const inProject = str(inArgs?.project) ?? str(inArgs?.project_id)
    const taskId = str(outObj?.task_id) ?? str(outObj?.taskId) ?? str(inArgs?.task_id) ?? str(inArgs?.task)
    return {
      kind: 'anywhere_dispatch',
      projectId: str(outObj?.project_id) ?? str(outObj?.projectId) ?? str(inArgs?.project_id) ?? inProject,
      projectRef: str(outObj?.project_name) ?? inProject,
      botSessionId: str(outObj?.bot_session_id) ?? str(outObj?.botSessionId),
      ...(taskId ? { taskId } : {}),
      goal: str(inArgs?.goal) ?? str(outObj?.goal),
    }
  }

  if ((tool === 'agent_send' || tool === 'session_open') && (opts.isProjectBotSession || opts.isAnywhereSession)) {
    const rawInSession = str(inArgs?.session)
    const isExplicitNew = rawInSession === 'new'
    const newSession = tool === 'session_open' || isExplicitNew || outObj?.new_session === true || outObj?.created === true
    const resolvedSessionId = str(outObj?.session_id) ?? str(outObj?.sessionId) ?? (isExplicitNew ? undefined : rawInSession)
    const agentRef = str(outObj?.agent_id) ?? str(inArgs?.agent)
    const deviceObj = outObj?.device && typeof outObj.device === 'object' && !Array.isArray(outObj.device)
      ? (outObj.device as Record<string, unknown>)
      : undefined
    const deviceId =
      str(deviceObj?.id)
      ?? str(outObj?.device_id)
      ?? str(outObj?.deviceId)
      ?? str(inArgs?.device)
    const title = str(outObj?.title) ?? str(inArgs?.title)
    if (opts.isProjectBotSession) {
      return {
        kind: 'bot_route',
        action: newSession ? 'new' : 'reuse',
        sessionId: resolvedSessionId,
        agentRef,
        deviceId,
        title,
      }
    }
    return {
      kind: 'anywhere_send',
      action: newSession ? 'new' : 'reuse',
      sessionId: resolvedSessionId,
      agentRef,
      deviceId,
      title,
      projectId: str(outObj?.project_id) ?? str(outObj?.projectId) ?? str(inArgs?.project_id),
      projectRef: str(outObj?.project_name) ?? str(inArgs?.project),
      cwd: str(outObj?.cwd) ?? str(inArgs?.cwd),
    }
  }

  if (tool === 'agent_ask') {
    const rawMode = str(outObj?.mode_used) ?? str(outObj?.modeUsed)
    const modeUsed = rawMode === 'fork' || rawMode === 'snapshot' || rawMode === 'digest' ? rawMode : undefined
    const requestedMode = str(outObj?.requested_mode) ?? str(outObj?.requestedMode) ?? str(inArgs?.mode)
    const modelAsked = typeof outObj?.model_asked === 'boolean'
      ? outObj.model_asked
      : typeof outObj?.modelAsked === 'boolean'
        ? outObj.modelAsked
        : (modeUsed === 'fork' || modeUsed === 'snapshot')
    const degraded = typeof outObj?.degraded === 'boolean'
      ? outObj.degraded
      : (modeUsed === 'digest' && requestedMode !== 'digest')
    const rawReason = str(outObj?.degradation_reason) ?? str(outObj?.degradationReason)
    const validReason = rawReason === 'agent_unsupported' || rawReason === 'device_offline' || rawReason === 'fork_failed' || rawReason === 'timeout'
      ? rawReason
      : (degraded && Array.isArray(outObj?.available_modes) && outObj.available_modes.every((m) => m === 'digest')
          ? 'agent_unsupported'
          : undefined)
    const deviceObj = outObj?.device && typeof outObj.device === 'object' && !Array.isArray(outObj.device)
      ? (outObj.device as Record<string, unknown>)
      : undefined
    return {
      kind: 'agent_ask',
      sessionId: str(outObj?.session_id) ?? str(outObj?.sessionId) ?? str(inArgs?.session),
      agentRef: str(outObj?.agent_id) ?? str(outObj?.agentId) ?? str(inArgs?.agent),
      deviceId: str(deviceObj?.id) ?? str(outObj?.device_id) ?? str(outObj?.deviceId) ?? str(inArgs?.device),
      question: str(inArgs?.question) ?? str(outObj?.question),
      requestedMode,
      modeUsed,
      modelAsked,
      degraded,
      degradationReason: validReason,
      degradationNotice: str(outObj?.degradation_notice) ?? str(outObj?.degradationNotice),
      answer: str(outObj?.answer),
      disclaimer: str(outObj?.disclaimer),
    }
  }

  return null
}
