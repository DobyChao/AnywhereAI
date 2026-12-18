/**
 * Claude Agent SDK structured session engine.
 * Adapted from Orca's `src/main/claude/` (`claude-stream-json-connection.ts`, `claude-agent-sdk-control-requests.ts`,
 * `claude-structured-inbound-control.ts`, `claude-subagent-task-frames.ts`) — stablyai/orca, MIT, Copyright (c) 2026 Lovecast Inc.
 *
 * Key upgrades over raw `--print` CLI spawning:
 *  - Official `@anthropic-ai/claude-agent-sdk` `query()` streaming transport with `spawnClaudeCodeProcess` routed
 *    through AnywhereAI's POSIX process-group supervisor (`spawnSupervisedProcess`) & optional ownership journal.
 *  - First-class `canUseTool` policy: NEVER auto-approves `AskUserQuestion` or `ExitPlanMode` even in `full` mode;
 *    honors AbortSignal so interrupted turns cleanly cancel pending UI requests.
 *  - Live `supportedModels()`, `setModel()`, `setPermissionMode()`, `interrupt()`, and `getContextUsage()`.
 *  - Full sub-agent task lifecycle (`task_started`, `task_progress`, `task_notification`) + `parent_tool_use_id` lineage.
 *  - Non-blocking async transcript fork (`fs/promises`) and deterministic 128 KiB UTF-8 tool output bounding.
 */
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, posix } from 'node:path'
import type * as ClaudeSdkModule from '@anthropic-ai/claude-agent-sdk'
import type {
  CanUseTool,
  Options as ClaudeSdkOptions,
  PermissionMode as ClaudePermissionMode,
  PermissionResult,
  PermissionUpdate,
  Query as ClaudeSdkQuery,
  SDKUserMessage,
  SpawnOptions,
  SpawnedProcess,
} from '@anthropic-ai/claude-agent-sdk'
import {
  boundText,
  classifyFailure,
  classifyTool,
  DEFAULT_TOOL_OUTPUT_MAX_BYTES,
  isNativePermissionMode,
  subagentCallOf,
  tierForNativeMode,
  type InputOrigin,
  type SessionEventDraft,
  type SlashCommandDecl,
} from '@anywhereai/protocol'
import { cleanEnv, findExecutable } from './env.ts'
import { DraftEmitter } from './emitter.ts'
import { ClaudeStreamProjection } from './claude-stream.ts'
import { claudeQuestions, claudeQuestionInput } from './claude-questions.ts'
import { CLAUDE_MODES, discoverClaudeFilesystemCommands, mergeClaudeCommands, type RawClaudeSdkCommand } from './claude-commands.ts'
import { spawnSupervisedProcess, type SupervisedProcess } from '../runtime/supervisor.ts'
import type { OwnershipHandle, ProviderOwnershipJournal } from '../runtime/ownership-journal.ts'
import type { AdapterSession, AdapterSessionState, AnswerInput, CommandListResult, ExecuteCommandOptions, ExecuteCommandResult, ForkOptions, LaunchSpec, LiveCapabilitySnapshot, LocalAttachment, ModelInfo, OpenOptions, PermissionTier, RemoteSpawnTransport, SubagentListOutcome } from './types.ts'
import { CLAUDE_STEWARD_DISALLOWED_TOOLS, evaluateBotToolPermission, extractNonMcpNativeTools, resolveBotWorkingDir, type ResolvedBotRuntime } from '../bot-executor-isolation.ts'
import { stripLocalAttachments } from '../attachments.ts'
import { clampChars } from '../link/sanitize.ts'
import { extractToolCallDescription } from './background-helpers.ts'

function isRec(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v)
}

const CLAUDE_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

export function buildClaudeUserContent(
  text: string,
  attachments?: readonly LocalAttachment[],
): Array<Record<string, unknown>> {
  let enriched = text
  const imageBlocks: Array<Record<string, unknown>> = []
  for (const att of attachments ?? []) {
    const mt = att.mediaType?.toLowerCase() ?? (att.kind === 'image' ? 'image/png' : undefined)
    if (att.base64Image && mt && CLAUDE_IMAGE_MIMES.has(mt)) {
      imageBlocks.push({
        type: 'image',
        source: { type: 'base64', media_type: mt, data: att.base64Image },
      })
      if (att.localPath) {
        const note = `[Attachment: ${att.name} (${att.localPath})]`
        enriched = enriched ? `${enriched}\n${note}` : note
      }
    } else {
      const note = att.localPath ? `[Attachment: ${att.name} (${att.localPath})]` : `[Attachment: ${att.name}]`
      enriched = enriched ? `${enriched}\n${note}` : note
    }
  }
  const blocks: Array<Record<string, unknown>> = []
  if (enriched !== '' || imageBlocks.length === 0) {
    blocks.push({ type: 'text', text: enriched })
  }
  blocks.push(...imageBlocks)
  return blocks
}

export type NormalizedClaudeTaskType = 'agent' | 'shell' | 'workflow' | 'tool' | 'other'

export interface ClaudeTaskClassification {
  taskType: NormalizedClaudeTaskType
  nativeType?: string
  isSubagent: boolean
  suppressed: boolean
}

/**
 * Classify a Claude Code `system` `task_started` frame into a valid protocol `TaskTypeSchema` value
 * and decide whether it represents a genuine subagent (adapted from Orca's `claude-subagent-task-frames.ts`).
 * Background shells (`local_bash`), workflows, monitors, and ambient/skip-transcript housekeeping tasks
 * are NEVER treated as subagents.
 */
export function classifyClaudeTaskFrame(msg: Record<string, unknown>): ClaudeTaskClassification {
  const rawTaskType = typeof msg['task_type'] === 'string' && msg['task_type'].trim() !== '' ? msg['task_type'].trim() : undefined
  const subagentType = typeof msg['subagent_type'] === 'string' && msg['subagent_type'].trim() !== '' ? msg['subagent_type'].trim() : undefined
  const desc = typeof msg['description'] === 'string' ? msg['description'] : undefined
  const isForkedCommand =
    msg['subtype'] === 'task_started' &&
    rawTaskType === 'local_agent' &&
    msg['is_backgrounded'] === false &&
    msg['spawn_depth'] === 1 &&
    typeof msg['tool_use_id'] !== 'string' &&
    desc?.startsWith('/') === true
  const suppressed = !isForkedCommand && (msg['ambient'] === true || msg['skip_transcript'] === true)

  let taskType: NormalizedClaudeTaskType
  switch (rawTaskType) {
    case 'agent':
    case 'local_agent':
    case 'remote_agent':
    case 'local_subagent':
    case 'subagent':
    case 'teammate':
    case 'in_process_teammate':
      taskType = 'agent'
      break
    case 'local_bash':
    case 'bash':
    case 'shell':
    case 'background_shell':
      taskType = 'shell'
      break
    case 'workflow':
    case 'local_workflow':
      taskType = 'workflow'
      break
    case 'monitor':
    case 'tool':
      taskType = 'tool'
      break
    case undefined:
      taskType = subagentType !== undefined ? 'agent' : 'other'
      break
    default:
      taskType = 'other'
      break
  }

  return {
    taskType,
    ...(rawTaskType !== undefined ? { nativeType: rawTaskType } : {}),
    isSubagent: !suppressed && taskType === 'agent',
    suppressed,
  }
}

/** Tools that MUST always reach the user even when permission mode is `full` (Orca safety invariant). */
export const NEVER_AUTO_APPROVE_TOOLS: ReadonlySet<string> = new Set(['AskUserQuestion', 'ExitPlanMode'])

/** Read-only Claude tools that do not mutate files or execute commands. */
export const CLAUDE_SDK_READ_TOOLS: ReadonlySet<string> = new Set([
  'Read', 'Glob', 'Grep', 'LS', 'WebFetch', 'WebSearch', 'TodoWrite', 'NotebookRead',
])

let cachedSdkModule: Promise<typeof ClaudeSdkModule> | null = null
export function loadClaudeAgentSdk(): Promise<typeof ClaudeSdkModule> {
  cachedSdkModule ??= import('@anthropic-ai/claude-agent-sdk')
  return cachedSdkModule
}

export function mapPermissionTierToClaudeMode(tier: PermissionTier | undefined): ClaudePermissionMode {
  if (tier === 'full') return 'bypassPermissions'
  if (tier === 'read') return 'plan'
  return 'acceptEdits'
}

interface PendingPermission {
  resolve(res: PermissionResult): void
  toolName: string
  input: Record<string, unknown>
  suggestions?: PermissionUpdate[]
  path: readonly string[]
}

/** Async push-pull queue feeding `SDKUserMessage` into `query({ prompt })`. */
class UserMessageQueue {
  private readonly items: SDKUserMessage[] = []
  private waiter: ((result: IteratorResult<SDKUserMessage>) => void) | undefined
  private closed = false

  push(
    content: string | Array<Record<string, unknown>>,
    opts: { priority?: 'now' | 'next' | 'later'; sessionId?: string } = {},
  ): void {
    if (this.closed) return
    const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : content
    const msg: SDKUserMessage = {
      type: 'user',
      message: { role: 'user', content: blocks as unknown as SDKUserMessage['message']['content'] },
      parent_tool_use_id: null,
      ...(opts.priority ? { priority: opts.priority } : {}),
      ...(opts.sessionId ? { session_id: opts.sessionId } : {}),
    }
    if (this.waiter) {
      const w = this.waiter
      this.waiter = undefined
      w({ value: msg, done: false })
    } else if (opts.priority === 'now') {
      // Preserve FIFO order among multiple 'now' messages while jumping ahead of non-'now' queued messages.
      let insertAt = 0
      while (insertAt < this.items.length && (this.items[insertAt] as { priority?: string }).priority === 'now') {
        insertAt++
      }
      this.items.splice(insertAt, 0, msg)
    } else {
      this.items.push(msg)
    }
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    if (this.waiter) {
      const w = this.waiter
      this.waiter = undefined
      w({ value: undefined as unknown as SDKUserMessage, done: true })
    }
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage, void> {
    while (true) {
      if (this.items.length > 0) {
        yield this.items.shift()!
        continue
      }
      if (this.closed) return
      const next = await new Promise<IteratorResult<SDKUserMessage>>((resolve) => {
        this.waiter = resolve
      })
      if (next.done) return
      yield next.value
    }
  }
}

export interface ClaudeSdkSessionDeps {
  spec: LaunchSpec
  idleReclaimMs: number
  claudeRoot?: string
  ownership?: ProviderOwnershipJournal
  queryImpl?: typeof ClaudeSdkModule.query
  onToolsUpdated?: ((tools: readonly string[]) => void) | undefined
}

export function claudeConfigDirFor(spec: LaunchSpec, claudeRoot?: string): string {
  if (claudeRoot) return claudeRoot
  const env = cleanEnv(process.env, spec.env ?? {})
  return env['CLAUDE_CONFIG_DIR'] ?? join(env['HOME'] ?? homedir(), '.claude')
}

export function findClaudeTranscriptPath(spec: LaunchSpec, engineRef: string, claudeRoot?: string): string | undefined {
  if (!/^[A-Za-z0-9_-]+$/u.test(engineRef)) return undefined
  const projects = join(claudeConfigDirFor(spec, claudeRoot), 'projects')
  let dirs: string[]
  try {
    dirs = readdirSync(projects, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => join(projects, d.name))
  } catch {
    return undefined
  }
  for (const dir of dirs) {
    const file = join(dir, `${engineRef}.jsonl`)
    if (existsSync(file)) return file
  }
  return undefined
}

const CLAUDE_TERMINAL_STOPS = new Set(['end_turn', 'max_tokens', 'stop_sequence', 'refusal'])
const CLAUDE_FORK_SKIP_TYPES = new Set([
  'file-history-snapshot',
  'custom-title',
  'ai-title',
  'summary',
  'last-prompt',
  'agent-name',
  'pr-link',
  'tag',
])
const CLAUDE_STALE_FORK_FIELDS = ['teamName', 'agentName', 'slug', 'sourceToolAssistantUUID'] as const

function extractClaudePlainText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const item of content) {
    if (typeof item === 'string') parts.push(item)
    else if (isRec(item) && item['type'] === 'text' && typeof item['text'] === 'string') parts.push(item['text'])
  }
  return parts.join('\n')
}

function isClaudeUserTurnStart(obj: Record<string, unknown>): boolean {
  if (obj['type'] !== 'user' || obj['isSidechain'] === true || obj['isMeta'] === true || obj['isCompactSummary'] === true || obj['isSynthetic'] === true) return false
  const msg = isRec(obj['message']) ? obj['message'] : undefined
  const content = msg ? msg['content'] : obj['content']
  if (Array.isArray(content) && content.some((b) => isRec(b) && b['type'] === 'tool_result')) return false
  const text = extractClaudePlainText(content).trim()
  if (text.startsWith('<task-notification')) return false
  return true
}

function isClaudeCompletedAssistant(obj: Record<string, unknown>): boolean {
  if (obj['type'] !== 'assistant' || obj['isSidechain'] === true) return false
  const msg = isRec(obj['message']) ? obj['message'] : undefined
  if (!msg) return true
  const stop = msg['stop_reason']
  return typeof stop === 'string' && CLAUDE_TERMINAL_STOPS.has(stop)
}

export interface RewrittenClaudeTranscript {
  forkRef: string
  rewritten: string
  hasCompletedTurn: boolean
  sliced: boolean
}

/**
 * Rewrite a Claude Code JSONL transcript for a forked session:
 *  - Optionally slices to the completed turn enclosing `upToAt` (message-level fork) or the latest completed turn
 *    (`onlyCompletedTurns`, so an in-flight turn can be forked at `last_turn_end` without waiting or leaking partial state).
 *  - Drops sidechain entries, undo snapshots (`file-history-snapshot`), and old session titles (`custom-title`/`ai-title`).
 *  - Remaps every message `uuid` and repairs `parentUuid` / `logicalParentUuid` chains to fresh UUIDs so the fork has an
 *    independent identity (parity with `@anthropic-ai/claude-agent-sdk`'s `forkSession`).
 */
export function rewriteClaudeTranscriptForFork(
  body: string,
  sourceId: string,
  opts: {
    upToAt?: number | undefined
    upToTurn?: number | undefined
    totalCompletedTurns?: number | undefined
    historicalCut?: boolean | undefined
    onlyCompletedTurns?: boolean | undefined
    forkRef?: string | undefined
  } = {},
): RewrittenClaudeTranscript {
  const forkRef = opts.forkRef ?? randomUUID()
  const rawLines = body.split(/\r?\n/u).filter((l) => l.trim().length > 0)
  type ParsedLine = { raw: string; obj: Record<string, unknown> | null; ts: number | undefined }
  const parsed: ParsedLine[] = rawLines.map((raw) => {
    try {
      const v: unknown = JSON.parse(raw)
      if (isRec(v)) {
        const rawTs = typeof v['timestamp'] === 'string' ? Date.parse(v['timestamp']) : NaN
        return { raw, obj: v, ts: Number.isFinite(rawTs) ? rawTs : undefined }
      }
    } catch { /* preserve unparseable line via raw rewrite */ }
    return { raw, obj: null, ts: undefined }
  })

  const turnStarts: number[] = []
  for (let i = 0; i < parsed.length; i++) {
    const obj = parsed[i]!.obj
    if (obj && isClaudeUserTurnStart(obj)) turnStarts.push(i)
  }

  interface TurnSpan { start: number; rawEnd: number; cleanEnd: number; completedEnd: number; completed: boolean }
  const turns: TurnSpan[] = []
  for (let t = 0; t < turnStarts.length; t++) {
    const start = t === 0 ? 0 : turnStarts[t]!
    const rawEnd = (t + 1 < turnStarts.length ? turnStarts[t + 1]! : parsed.length) - 1
    let cleanEnd = rawEnd
    while (cleanEnd > start && parsed[cleanEnd]!.obj?.['type'] === 'queue-operation') {
      cleanEnd -= 1
    }
    let lastCompletedAssistant = -1
    for (let i = start; i <= cleanEnd; i++) {
      const obj = parsed[i]!.obj
      if (obj && isClaudeCompletedAssistant(obj)) {
        lastCompletedAssistant = i
      }
    }
    const completed = t < turnStarts.length - 1 || lastCompletedAssistant >= 0
    // If the turn completed once, then received a wakeup (e.g. `<task-notification>`) and began
    // an in-flight tool_use continuation that has not reached a completed assistant response yet,
    // `onlyCompletedTurns` must trim back to `lastCompletedAssistant` to avoid leaving a dangling tool_use.
    let completedEnd = cleanEnd
    if (lastCompletedAssistant >= 0 && lastCompletedAssistant < cleanEnd) {
      let hasInflightContinuation = false
      for (let i = lastCompletedAssistant + 1; i <= cleanEnd; i++) {
        const obj = parsed[i]!.obj
        if (!obj) continue
        const typ = obj['type']
        if (typ === 'user' || (typ === 'assistant' && !isClaudeCompletedAssistant(obj))) {
          hasInflightContinuation = true
          break
        }
      }
      if (hasInflightContinuation) completedEnd = lastCompletedAssistant
    }
    turns.push({ start, rawEnd, cleanEnd, completedEnd, completed })
  }

  const hasCompletedTurn = turns.length > 0
    ? turns.some((t) => t.completed)
    : parsed.some((p) => p.obj !== null && isClaudeCompletedAssistant(p.obj))

  let sliceEnd = parsed.length
  const completedTurnIndices: number[] = []
  for (let t = 0; t < turns.length; t++) {
    if (turns[t]!.completed) completedTurnIndices.push(t)
  }

  if (
    opts.upToTurn !== undefined
    && opts.totalCompletedTurns !== undefined
    && opts.totalCompletedTurns === completedTurnIndices.length
    && opts.upToTurn >= 1
    && opts.upToTurn <= completedTurnIndices.length
  ) {
    // Exact completed-turn ordinal match (immune to remote SSH / Hub clock skew and same-ms ties).
    const selectedTurn = completedTurnIndices[opts.upToTurn - 1]!
    sliceEnd = (opts.onlyCompletedTurns ? turns[selectedTurn]!.completedEnd : turns[selectedTurn]!.cleanEnd) + 1
  } else if (opts.upToAt !== undefined || opts.upToTurn !== undefined) {
    if (turns.length > 0) {
      const anyTs = opts.upToAt !== undefined && parsed.some((p) => (
        p.ts !== undefined
        && p.obj?.['type'] !== 'queue-operation'
        && p.obj?.['isSidechain'] !== true
        && !(typeof p.obj?.['type'] === 'string' && CLAUDE_FORK_SKIP_TYPES.has(p.obj['type']))
      ))
      if (anyTs && opts.upToAt !== undefined) {
        let selectedTurn = -1
        for (let t = 0; t < turns.length; t++) {
          const span = turns[t]!
          for (let i = span.start; i <= span.cleanEnd; i++) {
            const p = parsed[i]!
            if (p.obj?.['type'] === 'queue-operation' || p.obj?.['isSidechain'] === true) continue
            if (typeof p.obj?.['type'] === 'string' && CLAUDE_FORK_SKIP_TYPES.has(p.obj['type'])) continue
            if (p.ts !== undefined && p.ts <= opts.upToAt) {
              selectedTurn = t
            }
          }
        }
        if (selectedTurn < 0) {
          selectedTurn = opts.upToTurn !== undefined && opts.upToTurn >= 1 && opts.upToTurn <= completedTurnIndices.length
            ? completedTurnIndices[opts.upToTurn - 1]!
            : 0
        }
        if (opts.onlyCompletedTurns && !turns[selectedTurn]!.completed) {
          let fallback = -1
          for (let t = selectedTurn - 1; t >= 0; t--) {
            if (turns[t]!.completed) { fallback = t; break }
          }
          if (fallback < 0) return { forkRef, rewritten: '', hasCompletedTurn: false, sliced: true }
          selectedTurn = fallback
        }
        sliceEnd = (opts.onlyCompletedTurns ? turns[selectedTurn]!.completedEnd : turns[selectedTurn]!.cleanEnd) + 1
      } else if (opts.upToTurn !== undefined && opts.upToTurn >= 1 && opts.upToTurn <= completedTurnIndices.length) {
        const selectedTurn = completedTurnIndices[opts.upToTurn - 1]!
        sliceEnd = (opts.onlyCompletedTurns ? turns[selectedTurn]!.completedEnd : turns[selectedTurn]!.cleanEnd) + 1
      } else if (opts.onlyCompletedTurns) {
        const lastCompleted = completedTurnIndices.at(-1) ?? -1
        if (lastCompleted < 0) return { forkRef, rewritten: '', hasCompletedTurn: false, sliced: false }
        sliceEnd = turns[lastCompleted]!.completedEnd + 1
      }
    } else {
      if (opts.onlyCompletedTurns && !hasCompletedTurn) {
        return { forkRef, rewritten: '', hasCompletedTurn: false, sliced: false }
      }
      const anyTs = opts.upToAt !== undefined && parsed.some((p) => p.ts !== undefined)
      if (anyTs && opts.upToAt !== undefined) {
        let lastMatch = -1
        for (let i = 0; i < parsed.length; i++) {
          if (parsed[i]!.ts !== undefined && parsed[i]!.ts! <= opts.upToAt) lastMatch = i
        }
        sliceEnd = lastMatch >= 0 ? lastMatch + 1 : parsed.length
      }
    }
  } else if (opts.onlyCompletedTurns) {
    if (turns.length > 0) {
      const lastCompleted = completedTurnIndices.at(-1) ?? -1
      if (lastCompleted < 0) return { forkRef, rewritten: '', hasCompletedTurn: false, sliced: false }
      sliceEnd = turns[lastCompleted]!.completedEnd + 1
    } else if (!hasCompletedTurn) {
      return { forkRef, rewritten: '', hasCompletedTurn: false, sliced: false }
    }
  }

  const window = parsed.slice(0, sliceEnd)
  const oldField = `"sessionId":${JSON.stringify(sourceId)}`
  const newField = `"sessionId":${JSON.stringify(forkRef)}`
  const hasSessionId = window.some((p) => (
    p.obj !== null
      ? p.obj['sessionId'] === sourceId || p.obj['session_id'] === sourceId
      : p.raw.includes(oldField)
  ))
  if (!hasSessionId) {
    throw Object.assign(new Error('Claude transcript has no session id'), {
      code: 'E_CONFLICT',
      details: { reason: 'fork_transcript_empty' },
    })
  }

  const parentLookup = new Map<string, string | null>()
  for (const p of window) {
    if (p.obj && typeof p.obj['uuid'] === 'string' && p.obj['uuid']) {
      parentLookup.set(p.obj['uuid'], typeof p.obj['parentUuid'] === 'string' ? p.obj['parentUuid'] : null)
    }
  }

  const kept = window.filter((p) => {
    if (p.obj === null) return true
    if (p.obj['isSidechain'] === true) return false
    const t = typeof p.obj['type'] === 'string' ? p.obj['type'] : ''
    if (CLAUDE_FORK_SKIP_TYPES.has(t)) return false
    return true
  })
  if (kept.length === 0) {
    throw Object.assign(new Error('Claude transcript has no forkable entries'), {
      code: 'E_CONFLICT',
      details: { reason: 'fork_transcript_empty' },
    })
  }

  const uuidMap = new Map<string, string>()
  for (const p of kept) {
    if (p.obj && typeof p.obj['uuid'] === 'string' && p.obj['uuid']) {
      uuidMap.set(p.obj['uuid'], randomUUID())
    }
  }

  const remapParent = (rawParent: unknown): string | null => {
    let cur = typeof rawParent === 'string' && rawParent ? rawParent : null
    const seen = new Set<string>()
    while (cur !== null) {
      const mapped = uuidMap.get(cur)
      if (mapped !== undefined) return mapped
      if (seen.has(cur)) break
      seen.add(cur)
      cur = parentLookup.get(cur) ?? null
    }
    return null
  }

  const outLines: string[] = []
  for (const p of kept) {
    if (p.obj !== null) {
      const next: Record<string, unknown> = { ...p.obj }
      if (next['sessionId'] === sourceId) next['sessionId'] = forkRef
      if (next['session_id'] === sourceId) next['session_id'] = forkRef
      const hasUuid = typeof next['uuid'] === 'string' && uuidMap.has(next['uuid'])
      if (hasUuid) {
        next['uuid'] = uuidMap.get(next['uuid'] as string)
        for (const field of CLAUDE_STALE_FORK_FIELDS) {
          if (field in next) delete next[field]
        }
      }
      if (typeof next['parentUuid'] === 'string') {
        next['parentUuid'] = remapParent(next['parentUuid'])
      }
      if (typeof next['logicalParentUuid'] === 'string') {
        next['logicalParentUuid'] = remapParent(next['logicalParentUuid'])
      }
      outLines.push(JSON.stringify(next))
    } else {
      outLines.push(p.raw.split(oldField).join(newField))
    }
  }

  return {
    forkRef,
    rewritten: `${outLines.join('\n')}\n`,
    hasCompletedTurn,
    sliced: sliceEnd < parsed.length,
  }
}

async function writeForkFileAtomic(sourcePath: string, forkRef: string, rewritten: string): Promise<string> {
  const target = join(dirname(sourcePath), `${forkRef}.jsonl`)
  const pending = `${target}.pending`
  try {
    await writeFile(pending, rewritten, { mode: 0o600 })
    await rename(pending, target)
  } catch (err) {
    await unlink(pending).catch(() => undefined)
    throw err
  }
  return forkRef
}

/** Non-blocking atomic clone of a Claude JSONL transcript to a new session UUID. */
export async function cloneClaudeTranscriptAsync(
  sourcePath: string,
  sourceId: string,
  opts: { upToAt?: number | undefined } = {},
): Promise<string> {
  const body = await readFile(sourcePath, 'utf8')
  const { forkRef, rewritten } = rewriteClaudeTranscriptForFork(body, sourceId, {
    ...(opts.upToAt !== undefined ? { upToAt: opts.upToAt } : {}),
  })
  return writeForkFileAtomic(sourcePath, forkRef, rewritten)
}

const REMOTE_READ_TRANSCRIPT_SH = [
  'root="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/projects"',
  'found=""',
  'for f in "$root"/*/"$1.jsonl"; do',
  '  if [ -f "$f" ]; then found="$f"; break; fi',
  'done',
  'if [ -z "$found" ]; then exit 44; fi',
  'printf "__AA_PATH__:%s\\n" "$found"',
  'cat "$found"',
].join('\n')

const REMOTE_WRITE_TRANSCRIPT_SH = [
  'umask 077',
  'tmp="$1/$2.jsonl.pending"',
  'dst="$1/$2.jsonl"',
  'if cat > "$tmp" && chmod 600 "$tmp" && mv -f "$tmp" "$dst"; then',
  '  exit 0',
  'else',
  '  rm -f "$tmp"',
  '  exit 1',
  'fi',
].join('\n')

async function readRemoteClaudeTranscript(
  remote: RemoteSpawnTransport,
  spec: LaunchSpec,
  sourceId: string,
): Promise<{ path: string; body: string } | undefined> {
  if (!/^[A-Za-z0-9_-]+$/u.test(sourceId)) return undefined
  const res = await remote.exec({
    command: 'sh',
    args: ['-c', REMOTE_READ_TRANSCRIPT_SH, 'aa-claude-fork', sourceId],
    ...(spec.env ? { env: { ...spec.env } } : {}),
    timeoutMs: 15_000,
  })
  if (res.code === 44) return undefined
  if (res.code !== 0) {
    const detail = res.stderr.trim() || `exit ${String(res.code)}`
    throw Object.assign(new Error(`Failed to read remote Claude transcript: ${detail}`), {
      code: 'E_AGENT_UNAVAILABLE',
      details: { reason: 'fork_remote_read_failed' },
    })
  }
  const nl = res.stdout.indexOf('\n')
  const head = nl >= 0 ? res.stdout.slice(0, nl).trim() : res.stdout.trim()
  if (!head.startsWith('__AA_PATH__:')) return undefined
  const remotePath = head.slice('__AA_PATH__:'.length).trim()
  if (!remotePath) return undefined
  const body = nl >= 0 ? res.stdout.slice(nl + 1) : ''
  return { path: remotePath, body }
}

async function writeRemoteClaudeTranscript(
  remote: RemoteSpawnTransport,
  spec: LaunchSpec,
  remotePath: string,
  forkRef: string,
  rewritten: string,
): Promise<string> {
  const targetDir = posix.dirname(remotePath)
  const res = await remote.exec({
    command: 'sh',
    args: ['-c', REMOTE_WRITE_TRANSCRIPT_SH, 'aa-claude-fork', targetDir, forkRef],
    ...(spec.env ? { env: { ...spec.env } } : {}),
    stdin: rewritten,
    timeoutMs: 15_000,
  })
  if (res.code !== 0) {
    const detail = res.stderr.trim() || `exit ${String(res.code)}`
    throw Object.assign(new Error(`Failed to write remote Claude transcript: ${detail}`), {
      code: 'E_AGENT_UNAVAILABLE',
      details: { reason: 'fork_remote_write_failed' },
    })
  }
  return forkRef
}

/** Shared native fork flow for both local (SDK / stream-json) and SSH-remote Claude sessions. */
export async function forkClaudeSessionTranscript(params: {
  spec: LaunchSpec
  claudeRoot?: string | undefined
  remote?: RemoteSpawnTransport | undefined
  isDead: () => boolean
  isRunning: () => boolean
  currentEngineRef: () => string | undefined
  whenEngineRef: () => Promise<string | undefined>
  waitIdle: (ms: number) => Promise<void>
  boundary: 'last_turn_end' | 'now'
  opts?: ForkOptions | undefined
}): Promise<{ forkRef: string }> {
  if (params.isDead()) {
    throw Object.assign(new Error('Claude session is closed'), {
      code: 'E_AGENT_UNAVAILABLE',
      details: { reason: 'session_closed' },
    })
  }

  let sourceId = params.currentEngineRef()
  if (!sourceId) {
    if (!params.isRunning()) {
      throw Object.assign(new Error('Claude session has no conversation to fork yet; send a message first'), {
        code: 'E_NO_ENGINE_REF',
        details: { reason: 'fork_no_engine_ref' },
      })
    }
    sourceId = await Promise.race([
      params.whenEngineRef(),
      new Promise<undefined>((resolve) => {
        const t = setTimeout(() => resolve(undefined), 5_000)
        t.unref()
      }),
    ])
  }
  if (!sourceId) {
    const busy = params.isRunning()
    throw Object.assign(
      new Error(busy ? 'Claude is still initializing the first turn; wait for it to finish and retry' : 'Claude session has no engine id yet'),
      { code: busy ? 'E_CONFLICT' : 'E_NO_ENGINE_REF', details: { reason: busy ? 'fork_busy' : 'fork_no_engine_ref' } },
    )
  }

  const upToAt = params.opts?.upToAt
  const upToTurn = params.opts?.upToTurn
  const totalCompletedTurns = params.opts?.totalCompletedTurns
  const historicalCut = params.opts?.historicalCut
  const cutOpts = {
    ...(upToAt !== undefined ? { upToAt } : {}),
    ...(upToTurn !== undefined ? { upToTurn } : {}),
    ...(totalCompletedTurns !== undefined ? { totalCompletedTurns } : {}),
    ...(historicalCut !== undefined ? { historicalCut } : {}),
  }

  const loadSource = async (): Promise<{ path: string; body: string } | undefined> => {
    if (params.remote) return readRemoteClaudeTranscript(params.remote, params.spec, sourceId)
    const p = findClaudeTranscriptPath(params.spec, sourceId, params.claudeRoot)
    if (!p) return undefined
    const body = await readFile(p, 'utf8')
    return { path: p, body }
  }

  const writeFork = async (sourcePath: string, forkRef: string, rewritten: string): Promise<{ forkRef: string }> => {
    if (params.remote) {
      await writeRemoteClaudeTranscript(params.remote, params.spec, sourcePath, forkRef, rewritten)
      return { forkRef }
    }
    await writeForkFileAtomic(sourcePath, forkRef, rewritten)
    return { forkRef }
  }

  // While a turn is running and the caller asked for `last_turn_end`, fork immediately from the already-persisted
  // completed turn prefix on disk instead of stalling (and timing out) behind the active turn.
  if (params.isRunning() && params.boundary === 'last_turn_end') {
    const existing = await loadSource()
    if (existing) {
      const candidate = rewriteClaudeTranscriptForFork(existing.body, sourceId, {
        ...cutOpts,
        onlyCompletedTurns: true,
      })
      if (candidate.hasCompletedTurn && candidate.rewritten !== '') {
        return writeFork(existing.path, candidate.forkRef, candidate.rewritten)
      }
    }
    // No completed turn on disk yet (first turn still running): wait briefly for it to settle.
    await params.waitIdle(12_000)
  } else if (params.isRunning()) {
    await params.waitIdle(12_000)
  }

  const source = await loadSource()
  if (!source) {
    throw Object.assign(new Error('Claude has not persisted this session yet; send a message first'), {
      code: 'E_NO_ENGINE_REF',
      details: { reason: 'fork_not_persisted' },
    })
  }
  const { forkRef, rewritten } = rewriteClaudeTranscriptForFork(source.body, sourceId, cutOpts)
  return writeFork(source.path, forkRef, rewritten)
}

export class ClaudeSdkSession implements AdapterSession {
  readonly sessionId: string
  /** Claude's permission response takes a reason on deny: the user's reply goes to the model with the decision. */
  takesAnswerMessage(requestId: string, denied: boolean): boolean { return denied && this.pending.has(requestId) }
  private readonly emitter: DraftEmitter
  private readonly stream = new ClaudeStreamProjection()
  private readonly deps: ClaudeSdkSessionDeps
  private readonly inbox = new UserMessageQueue()
  private readonly pending = new Map<string, PendingPermission>()
  private readonly activeTaskIds = new Set<string>()
  private readonly fgTaskIds = new Set<string>()
  private readonly excludedTaskIds = new Set<string>()
  /** Display-only fallback descriptions keyed by tool_use_id (attached only when an authoritative `system:task_started` omits description). */
  private readonly toolCallDescriptions = new Map<string, string>()
  private readonly streamedToolInput = new Map<string, string>()
  private readonly toolParents = new Map<string, string[]>()
  private readonly subagentCatalog = new Map<string, { taskId: string; name?: string; parentId: string; depth: number; status: 'running' | 'done' | 'failed' | 'stopped' }>()
  private readonly taskToChildId = new Map<string, string>()
  private readonly linkedSubagentIds = new Set<string>()
  private readonly idWaiters: Array<(id: string | undefined) => void> = []
  private idleWaiters: Array<() => void> = []
  private queryHandle: ClaudeSdkQuery | undefined
  private supervised: SupervisedProcess | undefined
  private ownershipHandle: OwnershipHandle | undefined
  private engineId: string | undefined
  private mode: PermissionTier = 'full'
  private planMode = false
  private modeId = 'acceptEdits'
  private lastNonPlanModeId: ClaudePermissionMode = 'acceptEdits'
  private effort: string | undefined
  private cwd = ''
  private discoveredCommands: SlashCommandDecl[] = []
  private sdkCommands: RawClaudeSdkCommand[] = []
  private fsCommands: SlashCommandDecl[] = []
  private initSlashCommands: string[] = []
  private initSkills: string[] = []
  private lastCommandsKey = ''
  private running = false
  private steeredPending = false
  private awaitingLateSteerTurn = false
  private cancelRequested = false
  private dead = false
  private idleTimer: ReturnType<typeof setTimeout> | undefined
  private contextWindow: number | undefined
  private botRuntime: ResolvedBotRuntime | undefined
  private initTools: string[] = []
  private initMcpServers: Array<{ name: string; status: string; error?: string }> = []

  constructor(sessionId: string, deps: ClaudeSdkSessionDeps) {
    this.sessionId = sessionId
    this.deps = deps
    this.emitter = new DraftEmitter(sessionId)
  }

  isPlanMode(): boolean { return this.planMode }
  currentModeId(): string { return this.modeId }

  engineRef(): string | undefined { return this.engineId }
  whenEngineRef(): Promise<string | undefined> {
    if (this.engineId !== undefined || this.dead) return Promise.resolve(this.engineId)
    return new Promise((resolve) => this.idWaiters.push(resolve))
  }
  state(): AdapterSessionState { return this.dead ? 'closed' : this.running ? 'running' : 'idle' }
  canSteer(): boolean { return this.running && !this.dead }
  activeTasks(): number { return this.activeTaskIds.size + this.fgTaskIds.size }
  pendingRequests(): number { return this.pending.size }
  onEvent(cb: (draft: SessionEventDraft) => void): () => void { return this.emitter.onEvent(cb) }

  async start(opts: OpenOptions): Promise<void> {
    this.botRuntime = opts.botRuntime
    this.mode = opts.botRuntime ? (opts.botRuntime.permissionMode ?? 'full') : (opts.mode ?? 'full')
    this.cwd = opts.botRuntime ? resolveBotWorkingDir(opts.botRuntime, opts.cwd) : opts.cwd
    this.effort = opts.effort
    this.planMode = opts.botRuntime ? false : (opts.planMode === true || opts.modeId === 'plan' || this.mode === 'read')
    const bin = findExecutable(this.deps.spec.command)
    if (!bin && !this.deps.queryImpl) {
      throw Object.assign(new Error(`${this.deps.spec.command}: not found`), { code: 'NOT_FOUND' })
    }
    if (opts.engineRef) this.resolveEngineId(opts.engineRef)

    const queryFn = this.deps.queryImpl ?? (await loadClaudeAgentSdk()).query
    const env = opts.botRuntime
      ? { ...opts.botRuntime.isolatedEnv }
      : cleanEnv(process.env, this.deps.spec.env ?? {})
    const validSdkModes = new Set(['default', 'acceptEdits', 'bypassPermissions', 'dontAsk', 'auto', 'plan'])
    const permMode: ClaudePermissionMode = opts.botRuntime
      ? 'default'
      : this.planMode
        ? 'plan'
        : opts.modeId && validSdkModes.has(opts.modeId)
          ? (opts.modeId as ClaudePermissionMode)
          : mapPermissionTierToClaudeMode(this.mode)
    if (opts.botRuntime) {
      const requestedBotModeId = opts.botRuntime.permissionModeId ?? opts.modeId
      const logicalMode: ClaudePermissionMode = requestedBotModeId && validSdkModes.has(requestedBotModeId)
        ? (requestedBotModeId as ClaudePermissionMode)
        : mapPermissionTierToClaudeMode(this.mode)
      this.planMode = logicalMode === 'plan' || opts.planMode === true
      this.modeId = this.planMode ? 'plan' : logicalMode
      const impliedTier = tierForNativeMode('claude', this.modeId)
      if (impliedTier !== undefined) this.mode = impliedTier
      else if (this.modeId === 'auto' || this.modeId === 'dontAsk') this.mode = 'write'
      this.lastNonPlanModeId = logicalMode !== 'plan'
        ? logicalMode
        : mapPermissionTierToClaudeMode(this.mode === 'read' ? 'full' : this.mode)
    } else {
      this.modeId = permMode
      if (!this.planMode) {
        const impliedTier = tierForNativeMode('claude', permMode)
        if (impliedTier !== undefined) this.mode = impliedTier
      }
      this.lastNonPlanModeId = permMode !== 'plan'
        ? permMode
        : (this.mode === 'read' ? 'default' : mapPermissionTierToClaudeMode(this.mode))
    }

    const canUseTool: CanUseTool = (toolName, input, ctx) => this.handleCanUseTool(toolName, input, ctx)

    const spawnClaudeCodeProcess = (spawnOpts: SpawnOptions): SpawnedProcess => {
      const mergedEnv: NodeJS.ProcessEnv = opts.botRuntime
        ? { ...env }
        : { ...env, ...spawnOpts.env }
      const cmd = bin ?? spawnOpts.command
      const args = [...(this.deps.spec.args ?? []), ...spawnOpts.args]
      const proc = spawnSupervisedProcess({
        command: cmd,
        args,
        cwd: opts.botRuntime ? this.cwd : (spawnOpts.cwd ?? opts.cwd),
        env: mergedEnv,
        lifetime: 'session',
        closeRequest: 'stdin-end-and-sigterm',
      })
      this.supervised = proc
      if (this.deps.ownership) {
        void proc.pgid.then((pgid) => {
          if (pgid && !this.dead) {
            this.ownershipHandle = this.deps.ownership!.register({
              pgid,
              agentId: 'claude',
              sessionId: this.sessionId,
            })
          }
        })
      }
      if (spawnOpts.signal) {
        if (spawnOpts.signal.aborted) {
          void proc.stop({ immediate: true })
        } else {
          spawnOpts.signal.addEventListener('abort', () => { void proc.stop() }, { once: true })
        }
      }
      return proc.child as unknown as SpawnedProcess
    }

    const botMcpServers: Record<string, { type: 'http'; url: string; headers: Record<string, string> }> | undefined = opts.botRuntime
      ? {
          anywhere: { type: 'http', url: opts.botRuntime.mcpUrl, headers: { Authorization: `Bearer ${opts.botRuntime.botToken}` } },
          'anywhere-memory': { type: 'http', url: opts.botRuntime.memoryMcpUrl, headers: { Authorization: `Bearer ${opts.botRuntime.botToken}` } },
          ...Object.fromEntries(opts.botRuntime.externalMcpServers.map((s) => [s.name, { type: 'http' as const, url: s.url, headers: { Authorization: `Bearer ${opts.botRuntime!.botToken}` } }])),
        }
      : undefined
    const effectiveModel = opts.model && opts.model !== 'default' ? opts.model : opts.botRuntime?.providerAuth?.model
    const effectiveSystem = opts.botRuntime ? opts.botRuntime.systemContract : opts.system

    const isDelegateOnly = opts.botRuntime?.executionStance === 'delegate_only'
    const sdkOptions: ClaudeSdkOptions = {
      cwd: this.cwd,
      env,
      includePartialMessages: true,
      permissionMode: permMode,
      settingSources: opts.botRuntime ? [] : ['user', 'project', 'local'],
      ...(opts.botRuntime ? { strictMcpConfig: true, mcpServers: botMcpServers } : { skills: 'all' }),
      ...(isDelegateOnly ? { disallowedTools: [...CLAUDE_STEWARD_DISALLOWED_TOOLS] } : {}),
      // Enables `bypassPermissions` as an available target for live `setPermissionMode()` switches
      // without activating it until `permissionMode` is explicitly `bypassPermissions`.
      allowDangerouslySkipPermissions: true,
      ...(effectiveModel && effectiveModel !== 'default' ? { model: effectiveModel } : {}),
      ...(opts.effort ? { effort: opts.effort as ClaudeSdkOptions['effort'] } : {}),
      ...(opts.engineRef ? { resume: opts.engineRef } : {}),
      ...(effectiveSystem ? { systemPrompt: { type: 'preset', preset: 'claude_code', append: effectiveSystem } } : {}),
      ...(bin ? { pathToClaudeCodeExecutable: bin } : {}),
      canUseTool,
      spawnClaudeCodeProcess,
    }

    this.queryHandle = queryFn({
      prompt: this.inbox,
      options: sdkOptions,
    })

    void this.pumpStream(this.queryHandle)
    void this.refreshSdkCommands()
    this.bumpIdle()
  }

  private async handleCanUseTool(
    toolName: string,
    input: Record<string, unknown>,
    ctx: {
      signal: AbortSignal
      suggestions?: PermissionUpdate[]
      decisionReason?: string
      toolUseID: string
      agentID?: string
    },
  ): Promise<PermissionResult> {
    const path = ctx.agentID ? [ctx.agentID] : []
    const mustAsk = NEVER_AUTO_APPROVE_TOOLS.has(toolName)

    if (ctx.signal.aborted) {
      return { behavior: 'deny', message: 'Turn cancelled', interrupt: false, toolUseID: ctx.toolUseID }
    }

    const isHeadlessWorkerBot = this.botRuntime?.botKind === 'monitor' || this.botRuntime?.botKind === 'reporter'
    if (this.botRuntime && (!mustAsk || isHeadlessWorkerBot)) {
      const decision = evaluateBotToolPermission(toolName, input, {
        allowedMcpServerNames: this.botRuntime.allowedMcpServerNames,
        cwd: this.cwd,
        hostHomeDir: this.botRuntime.hostHomeDir,
        botHomeDir: this.botRuntime.homeDir,
        botWorkspaceDir: this.botRuntime.workspaceDir,
        botKind: this.botRuntime.botKind,
        engine: 'claude',
        permissionMode: this.planMode ? 'read' : this.mode,
        permissionModeId: this.planMode ? 'plan' : this.modeId,
        ...(this.botRuntime.executionStance ? { executionStance: this.botRuntime.executionStance } : {}),
      })
      if (decision.action === 'allow') {
        return { behavior: 'allow', updatedInput: input, toolUseID: ctx.toolUseID }
      }
      if (decision.action === 'deny') {
        return {
          behavior: 'deny',
          message: decision.reason ?? `Bot security boundary blocked tool "${toolName}".`,
          interrupt: false,
          toolUseID: ctx.toolUseID,
        }
      }
    }

    if (!this.botRuntime && !mustAsk && ((this.mode === 'full' && !this.planMode) || ((this.mode === 'read' || this.planMode) && CLAUDE_SDK_READ_TOOLS.has(toolName)))) {
      return { behavior: 'allow', updatedInput: input, toolUseID: ctx.toolUseID }
    }

    const requestId = randomUUID()
    const isQuestion = toolName === 'AskUserQuestion'
    let parsedQuestions: ReturnType<typeof claudeQuestions>['questions'] | undefined
    if (isQuestion) {
      try {
        parsedQuestions = claudeQuestions(input).questions
      } catch {
        this.emitter.emit({ kind: 'notice', tone: 'error', code: 'E_CLAUDE_QUESTION_SCHEMA' }, path)
        return { behavior: 'deny', message: 'Invalid question schema', toolUseID: ctx.toolUseID }
      }
    }

    const callId = typeof ctx.toolUseID === 'string' && ctx.toolUseID !== '' ? ctx.toolUseID.slice(0, 200) : undefined
    if (isQuestion && parsedQuestions) {
      this.emitter.emit({
        kind: 'app_request',
        requestId,
        type: 'claude/AskUserQuestion',
        requestKind: 'question',
        ...(callId ? { callId } : {}),
        action: clampChars(parsedQuestions[0]?.text ?? 'AskUserQuestion', 2_000),
        questions: parsedQuestions,
      }, path)
    } else {
      const hasSuggestions = Array.isArray(ctx.suggestions) && ctx.suggestions.length > 0
      const sem = classifyTool(toolName, input)
      const rawDetail = ctx.decisionReason ?? sem.target ?? (Object.keys(input).length > 0 ? boundText(JSON.stringify(input), 2_000, { mode: 'head' }).text : undefined)
      const detail = rawDetail ? clampChars(rawDetail, 2_000) : undefined
      this.emitter.emit({
        kind: 'app_request',
        requestId,
        type: 'claude.can_use_tool',
        requestKind: 'approval',
        ...(callId ? { callId } : {}),
        action: clampChars(toolName, 2_000),
        ...(detail ? { detail } : {}),
        optionsSource: 'synthesized',
        options: [
          { id: 'allow', kind: 'allow_once', name: 'Allow once' },
          ...(hasSuggestions ? [{ id: 'always', kind: 'allow_always', name: 'Always allow' }] : []),
          { id: 'deny', kind: 'deny', name: 'Deny' },
        ],
      }, path)
    }

    return new Promise<PermissionResult>((resolve) => {
      const onAbort = (): void => {
        if (!this.pending.delete(requestId)) return
        this.emitter.emit({ kind: 'app_request_cancelled', requestId }, path)
        resolve({ behavior: 'deny', message: 'Turn cancelled', interrupt: false, toolUseID: ctx.toolUseID })
      }
      if (ctx.signal.aborted) {
        onAbort()
        return
      }
      ctx.signal.addEventListener('abort', onAbort, { once: true })
      this.pending.set(requestId, {
        toolName,
        input,
        path,
        ...(ctx.suggestions ? { suggestions: ctx.suggestions } : {}),
        resolve: (res) => {
          ctx.signal.removeEventListener('abort', onAbort)
          resolve({ ...res, toolUseID: ctx.toolUseID })
        },
      })
    })
  }

  private async pumpStream(q: ClaudeSdkQuery): Promise<void> {
    try {
      for await (const rawMsg of q) {
        if (this.dead) break
        this.onSdkMessage(rawMsg as unknown as Record<string, unknown>)
      }
      if (!this.dead) {
        this.finishDead(0, 'stream ended')
      }
    } catch (err) {
      if (!this.dead) {
        const message = err instanceof Error ? err.message : String(err)
        this.finishDead(1, message)
      }
    }
  }

  private pathOfParent(parentId: string | undefined): string[] {
    if (!parentId) return []
    return [...(this.toolParents.get(parentId) ?? []), parentId]
  }

  /** Read-only subagent catalog for the inspector sidebar (agent tasks only; never includes background shells). */
  async listSubagents(): Promise<SubagentListOutcome> {
    const parentsWithKids = new Set<string>()
    for (const r of this.subagentCatalog.values()) parentsWithKids.add(r.parentId)
    const rows = [...this.subagentCatalog.entries()].map(([id, r]) => ({
      id,
      ...(r.name !== undefined ? { name: r.name } : {}),
      mode: 'one-shot' as const,
      activity: (r.status === 'running' ? 'running' : 'inactive') as 'running' | 'inactive',
      parentId: r.parentId,
      depth: r.depth,
      hasChildren: parentsWithKids.has(id),
    }))
    return { supported: rows.length > 0, subagents: rows }
  }

  private resumeLateSteerTurnIfNeeded(path: readonly string[]): void {
    if (path.length > 0 || this.running || !this.awaitingLateSteerTurn) return
    this.awaitingLateSteerTurn = false
    clearTimeout(this.idleTimer)
    this.running = true
    this.emitter.emit({ kind: 'turn_started' })
  }

  /** Collect active subagent callIds and every ancestor along their paths so bounded eviction never breaks nested routing. */
  private protectedToolParentIds(): Set<string> {
    const keep = new Set<string>()
    for (const [childId, rec] of this.subagentCatalog) {
      if (rec.status !== 'running' && !this.activeTaskIds.has(rec.taskId)) continue
      keep.add(childId)
      const ancestors = this.toolParents.get(childId)
      if (ancestors) for (const a of ancestors) keep.add(a)
    }
    return keep
  }

  private recordToolParent(callId: string, path: readonly string[]): void {
    this.toolParents.set(callId, [...path])
    if (this.toolParents.size > 512) {
      this.pruneToolParents(512)
    }
  }

  private pruneToolParents(maxSize: number): void {
    if (!this.running && this.activeTaskIds.size === 0) {
      this.toolParents.clear()
      return
    }
    if (this.toolParents.size <= maxSize) return
    const keep = this.protectedToolParentIds()
    for (const key of this.toolParents.keys()) {
      if (this.toolParents.size <= maxSize) break
      if (!keep.has(key)) this.toolParents.delete(key)
    }
  }

  private settleSubagentTask(taskId: string, status: 'done' | 'failed' | 'stopped'): void {
    const childId = this.taskToChildId.get(taskId) ?? (this.subagentCatalog.has(taskId) ? taskId : undefined)
    if (childId !== undefined) {
      const rec = this.subagentCatalog.get(childId)
      if (rec !== undefined) rec.status = status
    }
    if (!this.running && this.activeTaskIds.size === 0) {
      this.toolParents.clear()
    }
  }

  private settleForegroundSubagents(status: 'done' | 'failed' | 'stopped'): void {
    for (const rec of this.subagentCatalog.values()) {
      if (rec.status === 'running' && !this.activeTaskIds.has(rec.taskId)) {
        rec.status = status
      }
    }
  }

  private settleAllRunningSubagents(status: 'done' | 'failed' | 'stopped'): void {
    for (const rec of this.subagentCatalog.values()) {
      if (rec.status === 'running') rec.status = status
    }
    this.toolParents.clear()
  }

  /** Register a subagent in `subagentCatalog` and emit `session_linked` once (deduped across tool_call, parent_tool_use_id, and task_started). */
  private ensureSubagentCatalogEntry(childId: string, parentPath: readonly string[], opts: { taskId?: string; name?: string } = {}): void {
    const parentOwnerId = parentPath.length > 0 ? parentPath[parentPath.length - 1]! : this.sessionId
    const existing = this.subagentCatalog.get(childId)
    const taskId = opts.taskId ?? existing?.taskId ?? childId
    const name = opts.name ?? existing?.name ?? this.toolCallDescriptions.get(childId)
    this.taskToChildId.set(taskId, childId)
    this.subagentCatalog.set(childId, {
      taskId,
      ...(name !== undefined ? { name } : {}),
      parentId: existing?.parentId ?? parentOwnerId,
      depth: existing?.depth ?? (parentPath.length + 1),
      status: existing?.status ?? 'running',
    })
    if (!this.linkedSubagentIds.has(childId)) {
      this.linkedSubagentIds.add(childId)
      this.emitter.emit({ kind: 'session_linked', parent: parentOwnerId, child: childId, via: 'tool_call' }, parentPath)
    }
  }

  private onSdkMessage(msg: Record<string, unknown>): void {
    const type = typeof msg['type'] === 'string' ? msg['type'] : ''
    const parentId = typeof msg['parent_tool_use_id'] === 'string' && msg['parent_tool_use_id'] ? msg['parent_tool_use_id'] : undefined
    const path = this.pathOfParent(parentId)
    if (parentId !== undefined && !this.excludedTaskIds.has(parentId) && !this.subagentCatalog.has(parentId)) {
      this.ensureSubagentCatalogEntry(parentId, path.slice(0, -1))
    }

    if (typeof msg['session_id'] === 'string' && msg['session_id'] && !this.engineId) {
      this.resolveEngineId(msg['session_id'])
    }

    if (type === 'stream_event' || type === 'assistant') {
      this.resumeLateSteerTurnIfNeeded(path)
      for (const body of this.stream.project(msg, path)) {
        if (body.kind === 'tool_call_started' && typeof body.callId === 'string') {
          this.recordToolParent(body.callId, path)
          const desc = extractToolCallDescription(body.input)
          if (desc) {
            if (this.toolCallDescriptions.size >= 256) this.toolCallDescriptions.delete(this.toolCallDescriptions.keys().next().value!)
            this.toolCallDescriptions.set(body.callId, desc)
          }
          const subCall = typeof body.tool === 'string' ? subagentCallOf(body.tool, body.input) : undefined
          if (subCall?.action === 'spawn') {
            this.ensureSubagentCatalogEntry(body.callId, path, { ...(desc ?? subCall.role ?? subCall.prompt ? { name: desc ?? subCall.role ?? subCall.prompt } : {}) })
          }
        } else if (body.kind === 'tool_call_input_delta' && typeof body.callId === 'string' && typeof body.delta === 'string') {
          const prevBuf = this.streamedToolInput.get(body.callId) ?? ''
          if (prevBuf.length < 65_536) {
            const nextBuf = prevBuf + body.delta
            this.streamedToolInput.set(body.callId, nextBuf)
            // Only attempt a parse when the delta can complete an object: checking the tail first avoids
            // trimming the whole growing buffer on every delta (O(n²) for large tool inputs).
            const tail = body.delta.trimEnd()
            const trimmed = tail === '' || tail.endsWith('}') ? nextBuf.trim() : ''
            if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
              const desc = extractToolCallDescription(trimmed)
              if (desc) {
                if (this.toolCallDescriptions.size >= 256) this.toolCallDescriptions.delete(this.toolCallDescriptions.keys().next().value!)
                this.toolCallDescriptions.set(body.callId, desc)
              }
              const subRec = this.subagentCatalog.get(body.callId)
              if (subRec && !subRec.name) {
                const subFallback = desc ?? subagentCallOf('Agent', trimmed)?.role ?? subagentCallOf('Agent', trimmed)?.prompt
                if (subFallback) subRec.name = subFallback
              }
            }
          }
        } else if (body.kind === 'tool_call_input' && typeof body.callId === 'string') {
          this.streamedToolInput.delete(body.callId)
          const desc = extractToolCallDescription(body.input)
          if (desc) {
            if (this.toolCallDescriptions.size >= 256) this.toolCallDescriptions.delete(this.toolCallDescriptions.keys().next().value!)
            this.toolCallDescriptions.set(body.callId, desc)
          }
          const subRec = this.subagentCatalog.get(body.callId)
          if (subRec && !subRec.name) {
            const subFallback = desc ?? subagentCallOf('Agent', body.input)?.role ?? subagentCallOf('Agent', body.input)?.prompt
            if (subFallback) subRec.name = subFallback
          }
        }
        this.emitter.emit(body, path)
      }
      return
    }

    if (type === 'user') {
      const message = msg['message'] as { content?: unknown } | undefined
      const rawContent = message?.content
      const content = Array.isArray(rawContent) ? rawContent : []
      for (const rawBlock of content) {
        if (!rawBlock || typeof rawBlock !== 'object') continue
        const block = rawBlock as Record<string, unknown>
        if (block['type'] !== 'tool_result' || typeof block['tool_use_id'] !== 'string') continue
        const callId = block['tool_use_id']
        this.streamedToolInput.delete(callId)
        const subRec = this.subagentCatalog.get(callId)
        if (subRec && subRec.status === 'running' && !this.activeTaskIds.has(subRec.taskId)) {
          subRec.status = block['is_error'] === true ? 'failed' : 'done'
        }
        if (!subRec || (subRec.status !== 'running' && !this.activeTaskIds.has(subRec.taskId))) {
          this.toolParents.delete(callId)
        }
        const rawOut = extractToolResultText(block['content'])
        const bounded = rawOut !== undefined ? boundText(rawOut, DEFAULT_TOOL_OUTPUT_MAX_BYTES) : undefined
        this.emitter.emit({
          kind: 'tool_call_ended',
          callId,
          result: block['is_error'] === true ? 'failed' : 'ok',
          ...(bounded !== undefined ? { content: [{ type: 'text', text: bounded.text }] } : {}),
        }, path)
      }
      return
    }

    if (type === 'system') {
      const sub = typeof msg['subtype'] === 'string' ? msg['subtype'] : ''
      if (sub === 'init') {
        if (typeof msg['session_id'] === 'string' && msg['session_id']) this.resolveEngineId(msg['session_id'])
        if (typeof msg['model'] === 'string' && msg['model']) this.emitter.emit({ kind: 'model', model: msg['model'] })
        const hasSlash = Array.isArray(msg['slash_commands'])
        const hasSkills = Array.isArray(msg['skills'])
        if (hasSlash) {
          this.initSlashCommands = (msg['slash_commands'] as unknown[]).filter((x): x is string => typeof x === 'string')
        }
        if (hasSkills) {
          this.initSkills = (msg['skills'] as unknown[]).filter((x): x is string => typeof x === 'string')
        }
        if (hasSlash || hasSkills) {
          this.rebuildCommands(true)
        }
        if (Array.isArray(msg['tools'])) {
          this.initTools = (msg['tools'] as unknown[]).filter((x): x is string => typeof x === 'string')
          this.deps.onToolsUpdated?.(this.initTools)
        }
        if (Array.isArray(msg['mcp_servers'])) {
          this.initMcpServers = (msg['mcp_servers'] as unknown[])
            .filter((x): x is Record<string, unknown> => x !== null && typeof x === 'object')
            .map((s) => ({
              name: String(s['name'] ?? ''),
              status: String(s['status'] ?? 'unknown'),
              ...(typeof s['error'] === 'string' && s['error'] ? { error: s['error'] } : {}),
            }))
            .filter((s) => s.name !== '')
        }
        if (!this.botRuntime && typeof msg['permissionMode'] === 'string' && msg['permissionMode'] !== '') {
          const perm = msg['permissionMode']
          const nextPlan = perm === 'plan'
          if (!nextPlan) this.lastNonPlanModeId = perm as ClaudePermissionMode
          if (perm !== this.modeId || nextPlan !== this.planMode) {
            this.modeId = perm
            this.planMode = nextPlan
            const tier = nextPlan ? undefined : tierForNativeMode('claude', perm)
            if (tier !== undefined) this.mode = tier
            this.emitter.emit({ kind: 'mode_changed', planMode: nextPlan, modeId: perm, ...(tier !== undefined ? { permissionMode: tier } : {}) })
          }
        }
      } else if (sub === 'status') {
        if (msg['status'] === 'requesting') this.resumeLateSteerTurnIfNeeded(path)
        if (msg['status'] === 'compacting') this.emitter.emit({ kind: 'compaction_started' })
        if (!this.botRuntime && typeof msg['permissionMode'] === 'string' && msg['permissionMode'] !== '') {
          const perm = msg['permissionMode']
          const nextPlan = perm === 'plan'
          if (!nextPlan) this.lastNonPlanModeId = perm as ClaudePermissionMode
          if (perm !== this.modeId || nextPlan !== this.planMode) {
            this.modeId = perm
            this.planMode = nextPlan
            const tier = nextPlan ? undefined : tierForNativeMode('claude', perm)
            if (tier !== undefined) this.mode = tier
            this.emitter.emit({ kind: 'mode_changed', planMode: nextPlan, modeId: perm, ...(tier !== undefined ? { permissionMode: tier } : {}) })
          }
        }
      } else if (sub === 'local_command_output') {
        if (typeof msg['content'] === 'string' && msg['content'] !== '') {
          if (this.running) this.emitter.emit({ kind: 'text_delta', text: msg['content'] })
          else this.emitter.emit({ kind: 'notice', tone: 'info', text: msg['content'].slice(0, 2_000) })
        }
      } else if (sub === 'compact_boundary') {
        this.emitter.emit({ kind: 'compaction_ended', outcome: 'completed' })
      } else if (sub === 'task_started' && typeof msg['task_id'] === 'string') {
        const taskId = msg['task_id']
        const classified = classifyClaudeTaskFrame(msg)
        if (classified.suppressed) {
          this.excludedTaskIds.add(taskId)
          return
        }
        const toolUseId = typeof msg['tool_use_id'] === 'string' && msg['tool_use_id'] !== '' ? msg['tool_use_id'] : undefined
        const fallbackDesc = toolUseId ? this.toolCallDescriptions.get(toolUseId) : undefined
        const description = (typeof msg['description'] === 'string' && msg['description'].trim() !== '' ? clampChars(msg['description'].trim(), 2_000) : undefined) ?? fallbackDesc
        const childId = classified.isSubagent ? (toolUseId ?? taskId) : undefined
        if (classified.isSubagent && childId !== undefined) {
          this.ensureSubagentCatalogEntry(childId, path, {
            taskId,
            ...(description !== undefined ? { name: description } : {}),
          })
          const rec = this.subagentCatalog.get(childId)
          if (rec) rec.status = 'running'
        }
        const isBg =
          msg['background'] === true
          || msg['is_backgrounded'] === true
          || classified.nativeType === 'monitor'
          || classified.taskType === 'workflow'
        if (isBg) {
          this.fgTaskIds.delete(taskId)
          this.activeTaskIds.add(taskId)
        } else {
          this.fgTaskIds.add(taskId)
        }
        const persistent = msg['persistent'] === true
        this.emitter.emit({
          kind: 'task_started',
          taskId,
          taskType: classified.taskType,
          ...(classified.nativeType !== undefined ? { nativeType: clampChars(classified.nativeType, 100) } : {}),
          ...(description !== undefined ? { description } : {}),
          ...(toolUseId !== undefined ? { toolCallId: toolUseId } : {}),
          ...(childId !== undefined ? { childSessionId: childId } : {}),
          background: isBg,
          ...(persistent ? { persistent: true } : {}),
          stoppable: true,
        }, path)
      } else if (sub === 'task_progress' && typeof msg['task_id'] === 'string') {
        const taskId = msg['task_id']
        if (this.excludedTaskIds.has(taskId)) return
        const description = typeof msg['description'] === 'string' && msg['description'].trim() !== '' ? clampChars(msg['description'].trim(), 2_000) : undefined
        this.emitter.emit({
          kind: 'task_updated',
          taskId,
          status: 'running',
          ...(description !== undefined ? { description } : {}),
        }, path)
      } else if (sub === 'task_updated' && typeof msg['task_id'] === 'string') {
        const taskId = msg['task_id']
        if (this.excludedTaskIds.has(taskId)) return
        const patch = isRec(msg['patch']) ? msg['patch'] : msg
        const rawStatus = typeof patch['status'] === 'string' ? patch['status'].toLowerCase() : undefined
        const isBg = patch['is_backgrounded'] === true || patch['background'] === true
        const description = typeof patch['description'] === 'string' && patch['description'].trim() !== '' ? clampChars(patch['description'].trim(), 2_000) : undefined
        if (rawStatus === 'completed' || rawStatus === 'failed' || rawStatus === 'stopped' || rawStatus === 'killed' || rawStatus === 'cancelled' || rawStatus === 'canceled' || rawStatus === 'done' || rawStatus === 'error') {
          this.activeTaskIds.delete(taskId)
          this.fgTaskIds.delete(taskId)
          const finalStatus = rawStatus === 'completed' || rawStatus === 'done' ? 'completed' : rawStatus === 'failed' || rawStatus === 'error' ? 'failed' : 'stopped'
          const childId = this.taskToChildId.get(taskId)
          if (childId !== undefined) {
            const rec = this.subagentCatalog.get(childId)
            if (rec !== undefined) rec.status = finalStatus === 'completed' ? 'done' : finalStatus
          }
          this.emitter.emit({
            kind: 'task_ended',
            taskId,
            status: finalStatus,
            ...(typeof patch['error'] === 'string' ? { summary: patch['error'] } : {}),
          }, path)
        } else {
          if (isBg) {
            this.fgTaskIds.delete(taskId)
            this.activeTaskIds.add(taskId)
          }
          this.emitter.emit({
            kind: 'task_updated',
            taskId,
            ...(rawStatus === 'running' || rawStatus === 'pending' || rawStatus === 'paused' ? { status: rawStatus } : {}),
            ...(isBg ? { background: true, stoppable: true } : {}),
            ...(description !== undefined ? { description } : {}),
          }, path)
        }
      } else if (sub === 'background_tasks_changed') {
        const rawList = Array.isArray(msg['tasks']) ? msg['tasks'] : []
        const seenLive = new Set<string>()
        for (const item of rawList) {
          if (!isRec(item)) continue
          const taskId = typeof item['task_id'] === 'string' ? item['task_id'] : typeof item['id'] === 'string' ? item['id'] : undefined
          if (!taskId || this.excludedTaskIds.has(taskId)) continue
          const rawStatus = typeof item['status'] === 'string' ? item['status'].toLowerCase() : 'running'
          if (rawStatus === 'completed' || rawStatus === 'failed' || rawStatus === 'stopped' || rawStatus === 'killed' || rawStatus === 'cancelled' || rawStatus === 'canceled') {
            if (this.activeTaskIds.delete(taskId)) {
              const finalStatus = rawStatus === 'completed' ? 'completed' : rawStatus === 'failed' ? 'failed' : 'stopped'
              this.settleSubagentTask(taskId, finalStatus === 'completed' ? 'done' : finalStatus)
              this.emitter.emit({ kind: 'task_ended', taskId, status: finalStatus }, path)
            }
            continue
          }
          seenLive.add(taskId)
          if (!this.activeTaskIds.has(taskId)) {
            this.fgTaskIds.delete(taskId)
            this.activeTaskIds.add(taskId)
            const classified = classifyClaudeTaskFrame(item)
            const desc = typeof item['description'] === 'string' && item['description'].trim() !== '' ? clampChars(item['description'].trim(), 2_000) : undefined
            this.emitter.emit({
              kind: 'task_started',
              taskId,
              taskType: classified.taskType,
              ...(classified.nativeType ? { nativeType: clampChars(classified.nativeType, 100) } : {}),
              ...(desc ? { description: desc } : {}),
              background: true,
              ...(item['persistent'] === true ? { persistent: true } : {}),
              stoppable: true,
            }, path)
          }
        }
        // Any previously active background task absent from the authoritative live roster has finished.
        for (const prevId of [...this.activeTaskIds]) {
          if (!seenLive.has(prevId)) {
            this.activeTaskIds.delete(prevId)
            this.settleSubagentTask(prevId, 'done')
            this.emitter.emit({ kind: 'task_ended', taskId: prevId, status: 'completed' }, path)
          }
        }
      } else if (sub === 'task_notification' && typeof msg['task_id'] === 'string') {
        const taskId = msg['task_id']
        if (this.excludedTaskIds.has(taskId)) {
          const rawSt = typeof msg['status'] === 'string' ? msg['status'].toLowerCase() : ''
          if (rawSt !== 'running' && rawSt !== 'in_progress' && rawSt !== 'event' && rawSt !== 'update') {
            this.excludedTaskIds.delete(taskId)
          }
          return
        }
        const rawSt = typeof msg['status'] === 'string' ? msg['status'].toLowerCase() : ''
        if (rawSt === 'running' || rawSt === 'in_progress' || rawSt === 'event' || rawSt === 'update') {
          this.emitter.emit({
            kind: 'task_updated',
            taskId,
            status: 'running',
            ...(typeof msg['summary'] === 'string' && msg['summary'].trim() !== '' ? { description: clampChars(msg['summary'].trim(), 2_000) } : {}),
          }, path)
          return
        }
        this.activeTaskIds.delete(taskId)
        this.fgTaskIds.delete(taskId)
        const finalStatus = rawSt === 'completed' || rawSt === 'done' ? 'completed' : rawSt === 'stopped' || rawSt === 'killed' || rawSt === 'cancelled' || rawSt === 'canceled' ? 'stopped' : 'failed'
        this.settleSubagentTask(taskId, finalStatus === 'completed' ? 'done' : finalStatus)
        this.emitter.emit({
          kind: 'task_ended',
          taskId,
          status: finalStatus,
          ...(typeof msg['summary'] === 'string' ? { summary: msg['summary'] } : {}),
        }, path)
      }
      return
    }

    if (type === 'result') {
      this.stream.reset()
      this.toolCallDescriptions.clear()
      this.streamedToolInput.clear()
      this.fgTaskIds.clear()
      this.emitResultUsage(msg)
      const isErr = msg['is_error'] === true
      const sub = typeof msg['subtype'] === 'string' ? msg['subtype'] : ''
      const isSuccess = !isErr && sub === 'success'
      const errText = extractResultError(msg)
      const terminalReason = typeof msg['terminal_reason'] === 'string' ? msg['terminal_reason'] : ''
      const aborted = /^aborted(?:_|$)/i.test(terminalReason)
        || (sub === 'error_during_execution' && /interrupt|abort|cancel/i.test(errText))
      const hasExplicitStopReason = Object.prototype.hasOwnProperty.call(msg, 'stop_reason')
      const stopReason = hasExplicitStopReason ? msg['stop_reason'] : undefined
      const isPreemptedSteerResult = this.steeredPending
        && !this.cancelRequested
        && (
          (isSuccess && hasExplicitStopReason && (stopReason === null || stopReason === 'tool_use'))
          || aborted
        )
      if (isPreemptedSteerResult) {
        this.pruneToolParents(512)
        // Real Claude Code 2.1.x terminates the preempted turn with an intermediate `result`
        // (`stop_reason: null` during text streaming or `stop_reason: 'tool_use'` after a tool)
        // and immediately executes the coalesced steered message(s). Keep `running = true`
        // and suppress premature `turn_ended` until the steered continuation finishes.
        this.steeredPending = false
        return
      }
      this.settleForegroundSubagents(!isErr ? 'done' : aborted ? 'stopped' : 'failed')
      if (this.activeTaskIds.size === 0) {
        this.toolParents.clear()
      } else {
        this.pruneToolParents(512)
      }
      const hadSteeredPending = this.steeredPending
      this.steeredPending = false
      this.cancelRequested = false
      this.awaitingLateSteerTurn = hadSteeredPending && isSuccess && !aborted
      const outcome = isSuccess
        ? { kind: 'completed' as const }
        : aborted
          ? { kind: 'aborted' as const }
          : { kind: 'failed' as const, failure: classifyFailure(errText), reason: clampChars(errText || sub || 'Claude turn failed', 8_000) }
      this.running = false
      this.emitter.emit({ kind: 'turn_ended', outcome })
      this.notifyIdle()
      this.bumpIdle()
      // Best-effort refresh of real context usage window after turn settles
      void this.refreshContextUsage()
    }
  }

  private emitResultUsage(msg: Record<string, unknown>): void {
    const usage = msg['usage'] as Record<string, unknown> | undefined
    const modelUsage = msg['modelUsage'] as Record<string, Record<string, unknown>> | undefined
    if (modelUsage) {
      for (const entry of Object.values(modelUsage)) {
        if (typeof entry?.['contextWindow'] === 'number' && entry['contextWindow'] > 0) {
          this.contextWindow = entry['contextWindow']
          break
        }
      }
    }
    if (!usage) return
    const input = num(usage['input_tokens']) ?? 0
    const output = num(usage['output_tokens']) ?? 0
    const cacheRead = num(usage['cache_read_input_tokens']) ?? 0
    const cacheCreate = num(usage['cache_creation_input_tokens']) ?? 0
    const totalContext = input + cacheRead + cacheCreate
    const win = this.contextWindow ?? null
    const pct = win && win > 0 ? Math.round((totalContext / win) * 1000) / 10 : null
    this.emitter.emit({
      kind: 'usage',
      usage: {
        context: { tokens: totalContext > 0 ? totalContext : null, contextWindow: win, percent: pct },
        tokens: {
          input: totalContext,
          output,
          ...(cacheRead > 0 ? { cacheRead } : {}),
          ...(cacheCreate > 0 ? { cacheWrite: cacheCreate } : {}),
        },
      },
    })
  }

  private async refreshContextUsage(): Promise<void> {
    if (!this.queryHandle || this.dead) return
    try {
      const fn = (this.queryHandle as unknown as { getContextUsage?: () => Promise<Record<string, unknown>> }).getContextUsage
      if (typeof fn !== 'function') return
      const res = await fn.call(this.queryHandle)
      const total = num(res?.['totalTokens'])
      const max = num(res?.['maxTokens'])
      const pct = num(res?.['percentage'])
      if (max && max > 0) this.contextWindow = max
      if (total !== undefined && max !== undefined && max > 0) {
        this.emitter.emit({
          kind: 'usage',
          usage: {
            context: { tokens: total, contextWindow: max, percent: pct ?? Math.round((total / max) * 1000) / 10 },
          },
        })
      }
    } catch { /* older CLI may not implement get_context_usage */ }
  }

  async prompt(inputId: string, text: string, origin?: InputOrigin, attachments?: readonly LocalAttachment[]): Promise<void> {
    if (this.dead) throw new Error('Claude SDK session is closed')
    clearTimeout(this.idleTimer)
    const trimmed = text.trim()
    const planMatch = /^\/plan(?:\s+([\s\S]+))?$/i.exec(trimmed)
    if (planMatch) {
      const arg = (planMatch[1] ?? '').trim()
      const wireAtts = stripLocalAttachments(attachments)
      if (!arg || /^(on|off|enter|exit|true|false)$/i.test(arg)) {
        const nextPlan = !arg ? !this.planMode : /^(on|enter|true)$/i.test(arg)
        this.emitter.emit({ kind: 'user_message', input: text, inputId, evidence: 'acknowledged', ...(origin ? { origin } : {}), ...(wireAtts ? { attachments: wireAtts } : {}) })
        this.emitter.emit({ kind: 'turn_started' })
        await this.setPlanMode(nextPlan)
        this.emitter.emit({ kind: 'text_delta', text: nextPlan ? 'Plan mode enabled.' : 'Plan mode disabled.' })
        this.emitter.emit({ kind: 'turn_ended', outcome: { kind: 'completed' } })
        this.bumpIdle()
        return
      }
      await this.setPlanMode(true)
      this.steeredPending = false
      this.awaitingLateSteerTurn = false
      this.cancelRequested = false
      this.running = true
      this.emitter.emit({ kind: 'user_message', input: text, inputId, evidence: 'acknowledged', ...(origin ? { origin } : {}), ...(wireAtts ? { attachments: wireAtts } : {}) })
      this.emitter.emit({ kind: 'turn_started' })
      this.inbox.push(buildClaudeUserContent(arg, attachments), { ...(this.engineId ? { sessionId: this.engineId } : {}) })
      return
    }
    this.steeredPending = false
    this.awaitingLateSteerTurn = false
    this.cancelRequested = false
    this.running = true
    const wireAtts = stripLocalAttachments(attachments)
    this.emitter.emit({ kind: 'user_message', input: text, inputId, evidence: 'acknowledged', ...(origin ? { origin } : {}), ...(wireAtts ? { attachments: wireAtts } : {}) })
    this.emitter.emit({ kind: 'turn_started' })
    this.inbox.push(buildClaudeUserContent(text, attachments), { ...(this.engineId ? { sessionId: this.engineId } : {}) })
  }

  async steer(inputId: string, text: string, origin?: InputOrigin, attachments?: readonly LocalAttachment[]): Promise<boolean> {
    if (!this.running || this.dead) return false
    if (/^\/compact(?:\s|$)/i.test(text.trim())) return false
    this.steeredPending = true
    this.cancelRequested = false
    const wireAtts = stripLocalAttachments(attachments)
    this.emitter.emit({ kind: 'user_message', input: text, inputId, evidence: 'acknowledged', ...(origin ? { origin } : {}), ...(wireAtts ? { attachments: wireAtts } : {}) })
    this.inbox.push(buildClaudeUserContent(text, attachments), { priority: 'now', ...(this.engineId ? { sessionId: this.engineId } : {}) })
    return true
  }

  async cancel(): Promise<void> {
    this.cancelRequested = true
    this.steeredPending = false
    this.awaitingLateSteerTurn = false
    // Immediately unblock any pending `canUseTool` permission/question prompts before interrupting, so the CLI
    // does not stall waiting for a permission response before honoring the interrupt control request.
    if (this.pending.size > 0) {
      for (const [reqId, p] of [...this.pending]) {
        this.pending.delete(reqId)
        this.emitter.emit({ kind: 'app_request_cancelled', requestId: reqId }, p.path)
        p.resolve({ behavior: 'deny', message: 'Turn cancelled by user.', interrupt: true })
      }
    }
    if (!this.queryHandle || this.dead) return
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        this.queryHandle.interrupt(),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, 5_000)
          timer.unref?.()
        }),
      ])
    } catch { /* ignore */ } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  async stopTask(taskId: string): Promise<boolean> {
    if (!this.queryHandle || this.dead) return false
    const fn = (this.queryHandle as unknown as { stopTask?: (id: string) => Promise<void> }).stopTask
    if (typeof fn !== 'function') return false
    try {
      await fn.call(this.queryHandle, taskId)
      if (this.activeTaskIds.delete(taskId) || this.fgTaskIds.delete(taskId)) {
        this.settleSubagentTask(taskId, 'stopped')
        this.emitter.emit({ kind: 'task_ended', taskId, status: 'stopped' })
      } else {
        this.settleSubagentTask(taskId, 'stopped')
      }
      return true
    } catch {
      return false
    }
  }

  async answer(requestId: string, input: AnswerInput): Promise<boolean> {
    const entry = this.pending.get(requestId)
    if (!entry) return false
    const allow = input.answers !== undefined ||
      (input.optionId !== undefined
        ? input.optionId === 'allow' || input.optionId === 'always'
        : input.decision === 'allow_once' || input.decision === 'allow_always')
    if (allow) {
      let updatedInput: Record<string, unknown> = entry.input
      if (entry.toolName === 'AskUserQuestion') {
        // Validate BEFORE deleting from `this.pending` so an invalid answer rejects cleanly
        // (`E_CLAUDE_INVALID_ANSWER`) and leaves the pending question intact for retry.
        updatedInput = claudeQuestionInput(entry.input, input.answers)
      }
      this.pending.delete(requestId)
      const always = input.decision === 'allow_always' || input.optionId === 'always'
      entry.resolve({
        behavior: 'allow',
        updatedInput,
        ...(always && entry.suggestions ? { updatedPermissions: entry.suggestions } : {}),
        decisionClassification: always ? 'user_permanent' : 'user_temporary',
      })
    } else {
      this.pending.delete(requestId)
      const reason = input.message?.trim()
      const isQuestion = entry.toolName === 'AskUserQuestion'
      entry.resolve({
        behavior: 'deny',
        message: isQuestion
          ? (reason ? `User declined to answer the question: ${reason}` : 'User declined to answer the question')
          : (reason ? `User denied tool call: ${reason}` : 'User denied tool call'),
        decisionClassification: 'user_reject',
      })
    }
    return true
  }

  /** Live model switching without restarting the underlying Claude CLI process. */
  async setModel(model: string | null | undefined): Promise<void> {
    if (!this.queryHandle || this.dead) return
    await this.queryHandle.setModel(model && model !== 'default' ? model : undefined)
    if (model) this.emitter.emit({ kind: 'model', model })
  }

  /** Live permission tier switching without restarting the process. */
  async setPermissionTier(tier: PermissionTier): Promise<void> {
    if (this.botRuntime) {
      // Keep wire permissionMode at 'default' so canUseTool always inspects sensitive host paths & personal MCPs.
      this.mode = tier
      this.planMode = false
      const target = mapPermissionTierToClaudeMode(tier)
      this.modeId = target
      this.lastNonPlanModeId = target
      this.emitter.emit({ kind: 'mode_changed', planMode: false, modeId: target, permissionMode: tier })
      return
    }
    const prevMode = this.mode
    this.mode = tier
    if (tier !== 'read') this.lastNonPlanModeId = mapPermissionTierToClaudeMode(tier)
    if (tier === 'read') {
      await this.setPlanMode(true)
      return
    }
    // Switching an explicit read-only session to write/full exits plan mode; an already-writable session that was
    // toggled into plan mode keeps plan mode until explicitly left.
    if (this.planMode && prevMode !== 'read') return
    const target = mapPermissionTierToClaudeMode(tier)
    if (this.queryHandle && !this.dead && typeof this.queryHandle.setPermissionMode === 'function') {
      await this.queryHandle.setPermissionMode(target)
    }
    this.planMode = false
    this.modeId = target
    this.emitter.emit({ kind: 'mode_changed', planMode: false, modeId: target, permissionMode: tier })
  }

  /** Live MCP server & tool introspection via SDK `queryHandle.mcpServerStatus()` + `system/init` tools. */
  async inspectCapabilities(): Promise<LiveCapabilitySnapshot> {
    if (this.dead) {
      return {
        liveVerified: true,
        isolated: Boolean(this.botRuntime),
        mountedTools: [],
        mountedMemoryTools: [],
        mcpServerStatuses: [{ name: 'anywhere', status: 'disconnected', error: 'claude sdk session closed', toolCount: 0 }],
      }
    }
    const mountedTools: string[] = []
    const mountedMemoryTools: string[] = []
    const mcpServerStatuses: Array<{ name: string; status: string; error?: string; toolCount?: number }> = []
    const seenServers = new Set<string>()
    const q = this.queryHandle as unknown as { mcpServerStatus?: () => Promise<Array<Record<string, unknown>>> } | undefined
    if (q && typeof q.mcpServerStatus === 'function') {
      const deadline = Date.now() + 5_000
      let list: Array<Record<string, unknown>> = []
      let emptyAttempts = 0
      while (!this.dead && Date.now() < deadline) {
        list = await q.mcpServerStatus().catch(() => [])
        const anyPending = list.some((s) => String(s['status'] ?? '').toLowerCase() === 'pending')
        if (list.length > 0 && !anyPending) break
        // Avoid spinning the full 5s deadline when no MCP servers exist. For isolated Bot sessions, never
        // bail early on empty `mcpServerStatus()` unless initTools/initMcpServers already confirm both
        // mandatory servers (`anywhere` and `anywhere-memory`) so cold-start registration never trips the circuit breaker.
        if (!anyPending && list.length === 0) {
          if (this.botRuntime) {
            const hasInitAnywhere = this.initTools.some((t) => t.startsWith('mcp__anywhere__'))
              || this.initMcpServers.some((s) => s.name === 'anywhere' && s.status !== 'pending')
            const hasInitMemory = this.initTools.some((t) => t.startsWith('mcp__anywhere-memory__'))
              || this.initMcpServers.some((s) => s.name === 'anywhere-memory' && s.status !== 'pending')
            if (hasInitAnywhere && hasInitMemory) break
          } else {
            emptyAttempts++
            if (this.initTools.length > 0 || emptyAttempts >= 3) break
          }
        }
        await new Promise((r) => setTimeout(r, 150))
      }
      for (const srv of list) {
        const name = typeof srv['name'] === 'string' ? srv['name'] : ''
        if (!name) continue
        seenServers.add(name)
        const status = typeof srv['status'] === 'string' ? srv['status'] : 'unknown'
        const errText = typeof srv['error'] === 'string' && srv['error'] ? srv['error'] : undefined
        const rawTools = Array.isArray(srv['tools']) ? (srv['tools'] as Array<Record<string, unknown> | string>) : []
        const names = rawTools
          .map((t) => (typeof t === 'string' ? t : (typeof t?.['name'] === 'string' ? t['name'] : '')))
          .filter(Boolean)
        mcpServerStatuses.push({ name, status, ...(errText ? { error: errText } : {}), toolCount: names.length })
        if (name === 'anywhere') {
          for (const tn of names) mountedTools.push(tn.startsWith('mcp__anywhere__') ? tn : `mcp__anywhere__${tn}`)
        } else if (name === 'anywhere-memory') {
          for (const tn of names) mountedMemoryTools.push(tn.startsWith('mcp__anywhere-memory__') ? tn : `mcp__anywhere-memory__${tn}`)
        }
      }
    }
    if (mountedTools.length === 0 && mountedMemoryTools.length === 0 && (this.initTools.length > 0 || this.initMcpServers.length > 0)) {
      for (const t of this.initTools) {
        if (t.startsWith('mcp__anywhere__')) mountedTools.push(t)
        else if (t.startsWith('mcp__anywhere-memory__')) mountedMemoryTools.push(t)
      }
      for (const s of this.initMcpServers) {
        if (!seenServers.has(s.name)) {
          seenServers.add(s.name)
          mcpServerStatuses.push(s)
        }
      }
    }
    if (this.botRuntime) {
      for (const reqName of ['anywhere', 'anywhere-memory']) {
        if (!seenServers.has(reqName)) {
          mcpServerStatuses.push({ name: reqName, status: 'missing', error: `required MCP server "${reqName}" not mounted in Claude SDK session`, toolCount: 0 })
        }
      }
    }
    const probedNativeTools = extractNonMcpNativeTools(this.initTools)
    return {
      liveVerified: true,
      isolated: Boolean(this.botRuntime),
      mountedTools,
      mountedMemoryTools,
      ...(probedNativeTools.length > 0 ? { probedNativeTools } : {}),
      mcpServerStatuses,
    }
  }

  probedNativeTools(): string[] {
    return extractNonMcpNativeTools(this.initTools)
  }

  /** Live plan mode toggle without dropping the session or write lease. */
  async setPlanMode(enabled: boolean): Promise<void> {
    if (this.botRuntime) {
      // Keep wire permissionMode at 'default' so canUseTool always inspects sensitive host paths & personal MCPs.
      this.planMode = enabled
      const target: ClaudePermissionMode = enabled ? 'plan' : (this.lastNonPlanModeId || mapPermissionTierToClaudeMode(this.mode))
      this.modeId = target
      const tier = enabled ? undefined : tierForNativeMode('claude', target)
      if (tier !== undefined) this.mode = tier
      this.emitter.emit({ kind: 'mode_changed', planMode: enabled, modeId: target, ...(enabled ? {} : { permissionMode: this.mode }) })
      return
    }
    const target: ClaudePermissionMode = enabled ? 'plan' : this.lastNonPlanModeId
    if (this.queryHandle && !this.dead && typeof this.queryHandle.setPermissionMode === 'function') {
      await this.queryHandle.setPermissionMode(target)
    }
    this.planMode = enabled
    this.modeId = target
    const tier = enabled ? undefined : tierForNativeMode('claude', target)
    if (tier !== undefined) this.mode = tier
    this.emitter.emit({ kind: 'mode_changed', planMode: enabled, modeId: target, ...(tier !== undefined ? { permissionMode: tier } : {}) })
  }

  /** Live Claude permissionMode switch by mode id (`plan`, `acceptEdits`, `default`, `bypassPermissions`, ...). */
  async setModeId(modeId: string | null): Promise<void> {
    if (this.botRuntime) {
      if (modeId === 'plan') {
        await this.setPlanMode(true)
        return
      }
      if (modeId === null) {
        await this.setPlanMode(false)
        return
      }
      if (!isNativePermissionMode('claude', modeId) && modeId !== 'dontAsk' && modeId !== 'auto') {
        this.emitter.emit({ kind: 'notice', tone: 'warn', code: 'E_CLAUDE_MODE_UNKNOWN', text: `Claude Code has no permission mode "${modeId}"; keeping ${this.modeId}.` })
        return
      }
      this.planMode = false
      this.modeId = modeId
      this.lastNonPlanModeId = modeId as ClaudePermissionMode
      const tier = tierForNativeMode('claude', modeId) ?? (modeId === 'auto' || modeId === 'dontAsk' ? 'write' : this.mode)
      this.mode = tier
      this.emitter.emit({ kind: 'mode_changed', planMode: false, modeId, permissionMode: tier })
      return
    }
    if (modeId === 'plan') {
      await this.setPlanMode(true)
      return
    }
    if (modeId === null) {
      await this.setPlanMode(false)
      return
    }
    if (!isNativePermissionMode('claude', modeId) && modeId !== 'dontAsk' && modeId !== 'auto') {
      this.emitter.emit({ kind: 'notice', tone: 'warn', code: 'E_CLAUDE_MODE_UNKNOWN', text: `Claude Code has no permission mode "${modeId}"; keeping ${this.modeId}.` })
      return
    }
    if (this.queryHandle && !this.dead && typeof this.queryHandle.setPermissionMode === 'function') {
      await this.queryHandle.setPermissionMode(modeId as ClaudePermissionMode)
    }
    this.planMode = false
    this.modeId = modeId
    this.lastNonPlanModeId = modeId as ClaudePermissionMode
    const tier = tierForNativeMode('claude', modeId)
    if (tier !== undefined) this.mode = tier
    this.emitter.emit({ kind: 'mode_changed', planMode: false, modeId, ...(tier !== undefined ? { permissionMode: tier } : {}) })
  }

  /** Live reasoning effort switch via `applyFlagSettings({ effortLevel })`. */
  async setEffort(effort: string | null | undefined): Promise<void> {
    this.effort = effort ?? undefined
    const q = this.queryHandle as unknown as { applyFlagSettings?: (settings: { effortLevel?: string | null }) => Promise<void> } | undefined
    if (q && !this.dead && typeof q.applyFlagSettings === 'function') {
      await q.applyFlagSettings({ effortLevel: effort ?? null })
    }
    if (effort) this.emitter.emit({ kind: 'effort', effort })
  }

  private rebuildCommands(emitIfChanged: boolean): void {
    const merged = mergeClaudeCommands({
      sdkCommands: this.sdkCommands,
      initSlashCommands: this.initSlashCommands,
      initSkills: this.initSkills,
      fsCommands: this.fsCommands,
    })
    this.discoveredCommands = merged
    if (!emitIfChanged) return
    const hasRuntimeDiscovery = this.sdkCommands.length > 0 || this.fsCommands.length > 0 || this.initSlashCommands.length > 0 || this.initSkills.length > 0
    if (!hasRuntimeDiscovery) return
    const key = JSON.stringify(merged.map((c) => [c.name, c.source, c.scope, c.description]))
    if (key !== this.lastCommandsKey) {
      this.lastCommandsKey = key
      this.emitter.emit({ kind: 'commands_updated', commands: merged, modes: [...CLAUDE_MODES] })
    }
  }

  private async refreshSdkCommands(timeoutMs = 3_000): Promise<void> {
    if (this.dead) return
    const q = this.queryHandle as unknown as {
      initializationResult?: () => Promise<{ commands?: RawClaudeSdkCommand[]; current_permission_mode?: string }>
      supportedCommands?: () => Promise<RawClaudeSdkCommand[]>
    } | undefined
    const withTimeout = <T>(p: Promise<T>): Promise<T | undefined> =>
      Promise.race([p.catch(() => undefined), new Promise<undefined>((r) => { const t = setTimeout(() => r(undefined), timeoutMs); t.unref() })])

    const [initRes, supCmds, fsCmds] = await Promise.all([
      q && typeof q.initializationResult === 'function' ? withTimeout(q.initializationResult()) : Promise.resolve(undefined),
      q && typeof q.supportedCommands === 'function' ? withTimeout(q.supportedCommands()) : Promise.resolve(undefined),
      discoverClaudeFilesystemCommands({ claudeConfigDir: this.deps.claudeRoot ?? claudeConfigDirFor(this.deps.spec), cwd: this.cwd }).catch(() => [] as SlashCommandDecl[]),
    ])
    if (this.dead) return
    if (Array.isArray(supCmds) && supCmds.length > 0) {
      this.sdkCommands = supCmds
    } else if (Array.isArray(initRes?.commands) && initRes.commands.length > 0) {
      this.sdkCommands = initRes.commands
    }
    this.fsCommands = fsCmds
    if (!this.botRuntime && typeof initRes?.current_permission_mode === 'string' && initRes.current_permission_mode !== '') {
      const perm = initRes.current_permission_mode
      const nextPlan = perm === 'plan'
      if (!nextPlan) this.lastNonPlanModeId = perm as ClaudePermissionMode
      if (perm !== this.modeId || nextPlan !== this.planMode) {
        this.modeId = perm
        this.planMode = nextPlan
        const tier = nextPlan ? undefined : tierForNativeMode('claude', perm)
        if (tier !== undefined) this.mode = tier
      }
    }
    this.rebuildCommands(true)
  }

  async listCommands(): Promise<CommandListResult> {
    await this.refreshSdkCommands(3_000)
    if (this.discoveredCommands.length === 0) {
      this.rebuildCommands(false)
    }
    return {
      commands: this.discoveredCommands,
      modes: [...CLAUDE_MODES],
      planMode: this.planMode,
      modeId: this.modeId,
      source: 'runtime',
    }
  }

  async executeCommand(opts: ExecuteCommandOptions): Promise<ExecuteCommandResult> {
    if (this.dead) return { ok: false, error: 'Claude SDK session is closed' }
    const cmd = opts.command.trim().replace(/^\/+/, '')
    const cleanArgs = opts.args?.trim() ?? ''
    if (!cmd) return { ok: false, error: 'Command must not be empty' }

    if (cmd === 'plan') {
      if (!cleanArgs) {
        await this.setPlanMode(!this.planMode)
      } else if (/^(on|enter|true)$/i.test(cleanArgs)) {
        await this.setPlanMode(true)
      } else if (/^(off|exit|false)$/i.test(cleanArgs)) {
        await this.setPlanMode(false)
      } else {
        await this.setPlanMode(true)
        if (this.running) {
          const steered = await this.steer(randomUUID(), cleanArgs, { kind: 'user' }, opts.attachments)
          if (!steered) {
            await this.prompt(randomUUID(), cleanArgs, { kind: 'user' }, opts.attachments)
          }
        } else {
          await this.prompt(randomUUID(), cleanArgs, { kind: 'user' }, opts.attachments)
        }
      }
      return {
        ok: true,
        handled: true,
        planMode: this.planMode,
        modeId: this.modeId,
        output: this.planMode ? 'Plan mode enabled' : 'Plan mode disabled',
      }
    }

    if (cmd === 'compact' && this.running) {
      return { ok: false, error: 'Finish the active turn before running /compact' }
    }

    if (cmd === 'model' && cleanArgs !== '') {
      await this.setModel(cleanArgs)
      return { ok: true, handled: true, output: `Switched model to ${cleanArgs}` }
    }

    if (cmd === 'effort' && cleanArgs !== '') {
      await this.setEffort(cleanArgs)
      return { ok: true, handled: true, output: `Effort set to ${cleanArgs}` }
    }

    const slashText = cleanArgs ? `/${cmd} ${cleanArgs}` : `/${cmd}`
    if (this.running) {
      const steered = await this.steer(randomUUID(), slashText, { kind: 'user' }, opts.attachments)
      if (!steered) {
        await this.prompt(randomUUID(), slashText, { kind: 'user' }, opts.attachments)
      }
    } else {
      await this.prompt(randomUUID(), slashText, { kind: 'user' }, opts.attachments)
    }
    return { ok: true, handled: true }
  }

  /** Query live model catalogue from the active SDK session (`supportedModels()`). */
  async supportedModels(): Promise<ModelInfo[] | undefined> {
    if (!this.queryHandle || this.dead) return undefined
    try {
      const list = await this.queryHandle.supportedModels()
      return mapSdkModels(list)
    } catch {
      return undefined
    }
  }

  /**
   * Native Claude Code side-channel question (`control_request { subtype: "side_question" }`,
   * same wire path as CLI `/btw`). Runs concurrently with an active turn without tools,
   * without taking a write lease, and without mutating the target session transcript.
   */
  async askSideQuestion(question: string, timeoutMs: number): Promise<string> {
    if (this.dead || !this.queryHandle) {
      throw Object.assign(new Error('Claude SDK session is not active'), { code: 'E_FORK_UNSUPPORTED' })
    }
    const handle = this.queryHandle as unknown as {
      initializationResult?: () => Promise<unknown>
      askSideQuestion?: (q: string) => Promise<{ response?: unknown; synthetic?: unknown } | null | undefined>
    }
    if (typeof handle.askSideQuestion !== 'function') {
      throw Object.assign(new Error('Claude SDK runtime does not expose askSideQuestion'), { code: 'E_FORK_UNSUPPORTED' })
    }
    const budget = Math.max(1_000, timeoutMs)
    let timer: NodeJS.Timeout | undefined
    const run = async (): Promise<string> => {
      if (typeof handle.initializationResult === 'function') {
        await handle.initializationResult().catch(() => undefined)
      }
      const res = await handle.askSideQuestion!(question)
      if (res == null || typeof res.response !== 'string') {
        throw Object.assign(new Error('Claude side question returned no answer'), { code: 'E_FORK_UNSUPPORTED' })
      }
      const text = res.response.trim()
      if (text === '' || (res.synthetic === true && text.startsWith('(API error:'))) {
        throw Object.assign(new Error(text || 'Claude side question returned an empty answer'), { code: 'E_AGENT_UNAVAILABLE' })
      }
      return text
    }
    try {
      return await Promise.race([
        run(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(Object.assign(new Error('Claude side question timed out'), { code: 'TIMEOUT' })), budget)
          timer.unref()
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  async fork(boundary: 'last_turn_end' | 'now', opts?: ForkOptions): Promise<{ forkRef: string }> {
    return forkClaudeSessionTranscript({
      spec: this.deps.spec,
      claudeRoot: this.deps.claudeRoot,
      isDead: () => this.dead,
      isRunning: () => this.running,
      currentEngineRef: () => this.engineId,
      whenEngineRef: () => this.whenEngineRef(),
      waitIdle: (ms) => this.waitIdle(ms),
      boundary,
      opts,
    })
  }

  async close(): Promise<void> {
    if (this.dead) return
    clearTimeout(this.idleTimer)
    const wasRunning = this.running
    this.dead = true
    this.running = false
    this.resolveEngineId(undefined)
    for (const [reqId, p] of this.pending) {
      this.emitter.emit({ kind: 'app_request_cancelled', requestId: reqId })
      p.resolve({ behavior: 'deny', message: 'Session closed' })
    }
    this.pending.clear()
    this.activeTaskIds.clear()
    this.fgTaskIds.clear()
    this.toolCallDescriptions.clear()
    this.streamedToolInput.clear()
    this.settleAllRunningSubagents('stopped')
    if (wasRunning) {
      this.emitter.emit({ kind: 'turn_ended', outcome: { kind: 'aborted' } })
    }
    this.inbox.close()
    try { this.queryHandle?.close() } catch { /* ignore */ }
    this.queryHandle = undefined
    const sup = this.supervised
    this.supervised = undefined
    if (sup) await sup.stop().catch(() => undefined)
    this.ownershipHandle?.remove()
    this.ownershipHandle = undefined
    this.notifyIdle()
  }

  private finishDead(code: number | null, reason?: string): void {
    if (this.dead) return
    clearTimeout(this.idleTimer)
    this.dead = true
    this.resolveEngineId(undefined)
    for (const [reqId, p] of this.pending) {
      this.emitter.emit({ kind: 'app_request_cancelled', requestId: reqId })
      p.resolve({ behavior: 'deny', message: 'Runtime exited' })
    }
    this.pending.clear()
    this.activeTaskIds.clear()
    this.fgTaskIds.clear()
    this.toolCallDescriptions.clear()
    this.streamedToolInput.clear()
    this.settleAllRunningSubagents(code === 0 ? 'done' : 'failed')
    if (this.running) {
      this.running = false
      this.emitter.emit({
        kind: 'turn_ended',
        outcome: code === 0
          ? { kind: 'completed' }
          : { kind: 'failed', failure: 'runtime_exited', reason: clampChars(reason ?? 'Claude exited', 8_000) },
      })
    }
    this.emitter.emit({ kind: 'exited', code, ...(reason ? { reason: clampChars(reason, 2_000) } : {}) })
    this.ownershipHandle?.remove()
    this.ownershipHandle = undefined
    this.notifyIdle()
  }

  private resolveEngineId(id: string | undefined): void {
    if (id !== undefined && this.engineId === undefined) this.engineId = id
    while (this.idWaiters.length > 0) this.idWaiters.shift()!(this.engineId)
  }

  private waitIdle(ms: number): Promise<void> {
    if (!this.running) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const done = (): void => { clearTimeout(timer); this.idleWaiters = this.idleWaiters.filter((x) => x !== onIdle) }
      const onIdle = (): void => { done(); resolve() }
      const timer = setTimeout(() => {
        done()
        reject(Object.assign(new Error('Claude is still working; wait for the current turn to finish and retry'), {
          code: 'E_CONFLICT',
          details: { reason: 'fork_busy' },
        }))
      }, ms)
      timer.unref()
      this.idleWaiters.push(onIdle)
    })
  }

  private notifyIdle(): void {
    const ws = this.idleWaiters
    this.idleWaiters = []
    for (const w of ws) w()
  }

  private bumpIdle(): void {
    clearTimeout(this.idleTimer)
    if (this.deps.idleReclaimMs <= 0 || this.dead) return
    this.idleTimer = setTimeout(() => {
      if (!this.running && this.activeTaskIds.size === 0 && this.pending.size === 0) void this.close()
      else this.bumpIdle()
    }, this.deps.idleReclaimMs)
    this.idleTimer.unref()
  }
}

export function mapSdkModels(raw: ReadonlyArray<{ value?: unknown; displayName?: unknown; description?: unknown; supportedEffortLevels?: unknown; supportsEffort?: unknown }>): ModelInfo[] {
  const out: ModelInfo[] = []
  const seen = new Set<string>()
  for (const m of raw) {
    const id = typeof m.value === 'string' ? m.value : undefined
    if (!id || seen.has(id)) continue
    seen.add(id)
    const name = typeof m.displayName === 'string' && m.displayName ? m.displayName : id
    const efforts = m.supportsEffort === false
      ? undefined
      : Array.isArray(m.supportedEffortLevels)
        ? m.supportedEffortLevels.filter((x): x is string => typeof x === 'string')
        : undefined
    out.push({
      id,
      name,
      ...(efforts && efforts.length > 0 ? { efforts } : {}),
      ...(id === 'default' ? { default: true } : {}),
    })
  }
  return out
}

function extractToolResultText(content: unknown): string | undefined {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return undefined
  const parts: string[] = []
  for (const c of content) {
    if (typeof c === 'string') parts.push(c)
    else if (c && typeof c === 'object' && typeof (c as { text?: unknown }).text === 'string') {
      parts.push((c as { text: string }).text)
    }
  }
  return parts.length > 0 ? parts.join('\n') : undefined
}

function extractResultError(msg: Record<string, unknown>): string {
  if (typeof msg['result'] === 'string' && msg['result']) return msg['result']
  if (Array.isArray(msg['errors']) && msg['errors'].length > 0) {
    return msg['errors'].map((e) => String(e)).join('; ')
  }
  return ''
}

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}
