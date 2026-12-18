/**
 * Canonical distinction between a session's logical Bot identity (`sessions.bot_id`)
 * and its runtime executor adapter ID (`sessions.agent_id`).
 *
 * Historically in DSH-only mode, `sessions.agent_id` served both roles. Once a Bot
 * switches to `executor_kind = 'acp' | 'local-cli'` (e.g. Antigravity / Claude / Codex),
 * `sessions.agent_id` becomes the runtime executor ID (`'antigravity'`, `'claude'`, `'codex'`)
 * while `sessions.bot_id` retains the authoritative Bot identity (`'chief'`, `'session-...'`,
 * custom bot ID, etc.). Every wake, receipt, ownership, busy-check, and filtering query
 * MUST consult `bot_id` first and only fall back to `agent_id` for legacy rows where `bot_id IS NULL`.
 */

export const RAW_EXECUTOR_AGENT_IDS = ['antigravity', 'claude', 'codex', 'codex-acp'] as const

const RAW_EXECUTOR_AGENT_SET = new Set<string>(RAW_EXECUTOR_AGENT_IDS)

/** True when `id` is a bare runtime executor ID (not a logical Bot ID). */
export function isRawExecutorAgentId(id: string | null | undefined): boolean {
  if (typeof id !== 'string') return false
  return RAW_EXECUTOR_AGENT_SET.has(id.trim())
}

/**
 * Authoritative logical Bot identity of a session row/meta:
 * prefers `bot_id` whenever present; falls back to `agent_id` only for legacy rows with `bot_id IS NULL`.
 */
export function effectiveSessionBotId(s: { bot_id?: string | null; botId?: string | null; agent_id?: string | null; agentId?: string | null }): string | null {
  const botId = (s.bot_id ?? s.botId)?.trim()
  if (botId) return botId
  const agentId = (s.agent_id ?? s.agentId)?.trim()
  return agentId || null
}

/** True when a session belongs to the built-in Chief (`Anywhere`), regardless of executor (`dsh` / `acp` / `local-cli`). */
export function isChiefSessionIdentity(s: { bot_id?: string | null; botId?: string | null; agent_id?: string | null; agentId?: string | null }): boolean {
  const botId = (s.bot_id ?? s.botId)?.trim()
  if (botId) return botId === 'chief'
  const agentId = (s.agent_id ?? s.agentId)?.trim()
  return agentId === 'chief'
}

export interface ReceiptOriginSessionInfo {
  id?: string | null
  agent_id?: string | null
  bot_id?: string | null
  state?: string | null
}

export interface ReceiptProjectInfo {
  bot_agent_id?: string | null
  bot_session_id?: string | null
  status?: string | null
}

/**
 * Resolve `chief_wakes.target_agent_id` for a `reply_to = 'bot'` dispatch receipt.
 *
 * Guarantees that switching a Project Bot or Custom Bot to `acp` / `local-cli` (where
 * `sessions.agent_id` becomes `'antigravity'` / `'claude'` / `'codex'`) never leaks
 * the bare executor ID into `chief_wakes.target_agent_id`.
 */
export function resolveReceiptBotWakeTarget(input: {
  fromSession?: string | null
  originSession?: ReceiptOriginSessionInfo | null
  project?: ReceiptProjectInfo | null
}): string | undefined {
  let originBotId: string | undefined
  const origin = input.originSession
  if (origin && origin.state !== 'archived') {
    const explicitBotId = origin.bot_id?.trim()
    if (explicitBotId) {
      if (explicitBotId !== 'chief') originBotId = explicitBotId
    } else {
      const legacyAgentId = origin.agent_id?.trim()
      if (legacyAgentId && legacyAgentId !== 'chief' && !isRawExecutorAgentId(legacyAgentId)) {
        originBotId = legacyAgentId
      }
    }
  }

  const proj = input.project
  if (proj) {
    const projBotId = proj.bot_agent_id?.trim() || undefined
    const fromMatchesProjectBot = Boolean(input.fromSession && proj.bot_session_id && input.fromSession === proj.bot_session_id)
    if (projBotId && (!originBotId || originBotId === projBotId || fromMatchesProjectBot)) {
      return proj.status !== 'archived' ? projBotId : undefined
    }
    if (originBotId) return originBotId
    return undefined
  }

  return originBotId
}

const col = (alias: string, name: string): string => (alias ? `${alias}.${name}` : name)

/** SQL expression for a session's effective logical identity (`COALESCE(bot_id, agent_id)`). */
export function effectiveSessionIdentitySql(alias = 's'): string {
  return `COALESCE(${col(alias, 'bot_id')}, ${col(alias, 'agent_id')})`
}

/**
 * SQL predicate matching sessions owned by logical Bot `paramExpr` (e.g. `'$1'`).
 * Matches switched ACP/CLI sessions via `bot_id = $1` AND legacy DSH sessions via
 * `bot_id IS NULL AND agent_id = $1`, without colliding with ordinary user executor sessions.
 */
export function sessionMatchesBotSql(paramExpr: string, alias = 's'): string {
  const botCol = col(alias, 'bot_id')
  const agentCol = col(alias, 'agent_id')
  return `(${botCol} = ${paramExpr} OR (${botCol} IS NULL AND ${agentCol} = ${paramExpr}))`
}

/**
 * SQL predicate matching the built-in Chief's primary session regardless of executor.
 * When `deviceAlias` is provided (joined `devices` table), also matches legacy DSH `kind = 'super'` declarations.
 */
export function sessionIsChiefSql(sessionAlias = 's', deviceAlias?: string): string {
  const botCol = col(sessionAlias, 'bot_id')
  const agentCol = col(sessionAlias, 'agent_id')
  if (!deviceAlias) {
    return `(${botCol} = 'chief' OR (${botCol} IS NULL AND ${agentCol} = 'chief'))`
  }
  return `(${botCol} = 'chief' OR (${botCol} IS NULL AND (${agentCol} = 'chief' OR EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(${deviceAlias}.node_hello->'agents', '[]'::jsonb)) ag WHERE ag->>'id' = ${agentCol} AND ag->>'kind' = 'super'))))`
}

/** SQL predicate excluding Chief's own session regardless of executor (`dsh` / `acp` / `local-cli`). */
export function sessionNotChiefSql(alias = 's'): string {
  return `COALESCE(${col(alias, 'bot_id')}, ${col(alias, 'agent_id')}) <> 'chief'`
}
