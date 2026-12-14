/**
 * Information-source extraction pipeline (design: docs/backend/source-extraction-pipeline.md §4/§6/§9).
 *
 * Own authenticated client mirroring `packages/protocol/src/extraction.ts` — the web does not depend on that package,
 * so the wire types are restated here and every untrusted `payload` is narrowed by a guard before the UI reads it.
 * Backend source of truth: server/core/src/extract/routes.ts (+ proposals/service.ts for views).
 *
 * Contract notes (verified against the running routes, 2026-11-22):
 *  - `payload` is model output: never trusted, only read through `docPatchPayloadOf` / `todoPayloadOf` / `taskPayloadOf`.
 *  - `POST /proposals/:id/decide` returns HTTP 200 `{ok:false, code, proposal}` when the proposal is approved but the
 *    dispatch failed (device offline etc.); the proposal stays `approved` and the worker retries. That is a success
 *    for the approval, not an HTTP error, so it is surfaced as `ok:false` + `code` for the card to explain inline.
 *  - `GET /windows` currently answers raw snake_case rows (`source_id`, `event_count`, `closed_at`, …), so
 *    `parseWindows` normalizes both spellings and drops rows it cannot identify.
 *  - `PUT /sources/:id/policy` is the only PUT in the client (`HubClient.request` accepts it).
 *
 * Pure helpers (diff rows, confidence tiers, proposal target summary, policy presets, window parsing) are checked by
 * scripts/live-api.mjs; the hook is inert without a hub (demo mode never renders fake extraction data).
 */
import { useCallback, useEffect, useSyncExternalStore } from 'react'
import { ApiError, isApiError } from './client'
import { hubClient } from './index'
import { useHub } from './hub'
import { clientStream } from './clientStream'
import { markReminderKeysRead } from '../../features/notifications/reminderReadStore'

// ── mirrored protocol types ───────────────────────────────────────────────────────────────────────────────
export type CandidateKind = 'doc_patch' | 'todo' | 'task'
export type CandidateStatus = 'pending' | 'needs_review' | 'approved' | 'rejected' | 'applied' | 'superseded' | 'expired'
export type DedupeAction = 'new' | 'append' | 'update' | 'suppress'
export type ProposalStatus = 'draft' | 'pending' | 'approved' | 'dispatched' | 'running' | 'awaiting_acceptance' | 'done' | 'failed' | 'rejected' | 'deferred'
export type ProposalRisk = 'low' | 'medium' | 'high'
export type SideEffectKind = 'doc_write' | 'external_send' | 'device_tool' | 'spend' | 'delete'
export type PolicyLevel = 'off' | 'approve' | 'auto_append' | 'auto_all'
export type PolicyPreset = 'conservative' | 'daily' | 'hands_off'
export type WindowState = 'closed' | 'processing' | 'done' | 'skipped' | 'failed'
export type AcceptanceStatus = 'pending' | 'accepted' | 'rejected'
export type InboxCardKind = 'acceptance' | 'blocker'
export type BlockerKind = 'credential' | 'permission' | 'decision' | 'input'
export type PermissionMode = 'read' | 'write' | 'full'

export interface EvidenceRef {
  sourceId: string
  externalId: string
  occurredAt?: string
  quote?: string
  subjectId?: string
}
export interface DedupeHit { path: string; section?: string; score: number; excerpt?: string }
export interface DedupeInfo { hits: DedupeHit[]; action: DedupeAction }

/** Raw candidate row. `payload` stays `unknown` until a kind-specific guard reads it. */
export interface Candidate {
  id: string
  sourceId: string
  windowId?: string
  kind: CandidateKind
  title: string
  confidence: number
  evidence: EvidenceRef[]
  payload: unknown
  dedupe?: DedupeInfo
  status: CandidateStatus
  decisionBy?: 'user' | 'system'
  decisionAt?: number
  decisionReason?: string
  appliedChangesetId?: string
  proposalId?: string
  createdAt: number
  expiresAt?: number
}

export interface DocTarget { path: string; section?: string; base_revision: number; create: boolean; template?: string }
export interface PatchOp { op: 'append' | 'replace_text' | 'set_field'; text: string; find?: string }
export interface DocPatchPayload { target: DocTarget; patch: PatchOp; why: string }
export interface TodoTarget { path: string; section: string; base_revision: number }
export interface TodoLine { text: string; due?: string; prio?: 'high' | 'medium' | 'low'; project?: string; source?: string }
export interface TodoPayload { target: TodoTarget; line: TodoLine; why: string }
export interface SideEffect { kind: SideEffectKind; detail: string }
export interface TaskPayload { goal: string; doneWhen: string[]; sideEffectsHint: SideEffect[]; why: string }

export interface ProposalContext { turns?: number; cwd?: string; taskId?: string; summary?: string }
export interface ProposalTarget {
  mode: 'reuse' | 'new' | 'project_bot'
  projectId?: string
  botAgentId?: string
  fallbackMode?: 'reuse' | 'new'
  sessionId?: string
  context?: ProposalContext
  agentId?: string
  deviceId?: string
  cwd?: string
  permission?: PermissionMode
  title?: string
  /** new session: model / reasoning effort chosen from the device catalogue (absent = the agent's default) */
  model?: string
  effort?: string
}
export interface ProposalBudget { tokens?: number; minutes?: number }
export interface Proposal {
  id: string
  candidateId?: string
  title: string
  goal: string
  doneWhen: string[]
  target: ProposalTarget
  message: string
  sideEffects: SideEffect[]
  budget?: ProposalBudget
  risk: ProposalRisk
  contentHash: string
  status: ProposalStatus
  taskId?: string
  resultSummary?: string
  rejectionReason?: string
  decisionNote?: string
  evidence?: EvidenceRef[]
  createdAt: number
  updatedAt: number
}

export interface AcceptanceDocLink {
  path: string
  title?: string
}

export interface AcceptanceFileLink {
  deviceId?: string
  deviceName?: string
  path?: string
  attachmentId?: string
  name?: string
  size?: number
  sha256?: string
  title?: string
  description?: string
  mimeType?: string
}

export interface AcceptanceUrlLink {
  url: string
  title?: string
  description?: string
}

export interface AcceptanceImage {
  deviceId?: string
  deviceName?: string
  path?: string
  attachmentId?: string
  url?: string
  title?: string
  caption?: string
  mimeType?: string
}

export interface AcceptanceTodoLink {
  todoId: string
  docPath: string
  text?: string
}

export interface AcceptanceCompletedTodo {
  todoId: string
  docPath: string
  changesetId?: string
  completedAt?: number
}

export interface InboxInputOption {
  id: string
  label: string
  hint?: string
}

export interface AcceptanceReply {
  id: string
  by: 'user' | 'agent'
  action?: 'reply' | 'accept' | 'reject' | 'update'
  text: string
  createdAt: number
}

export interface AcceptanceDiffFileStat {
  path: string
  added?: number
  removed?: number
}

export interface AcceptanceDiffSnapshot {
  filesChanged: number
  insertions?: number
  deletions?: number
  files?: AcceptanceDiffFileStat[]
  diffSummary?: string
  testOutput?: string
  attachmentId?: string
  capturedAt?: number
}

export type AcceptanceLivenessState = 'ok' | 'dispatch_error' | 'stalled_silent'
export type AcceptanceTurnState = 'drafting' | 'needs_user' | 'waiting_agent' | 'reworking' | 'stale_no_reply'

export interface Acceptance {
  id: string
  cardKind?: InboxCardKind
  blockerKind?: BlockerKind
  proposalId?: string
  taskId?: string
  taskState?: string
  pausedByHuman?: boolean
  parentTaskId?: string
  parentTaskTitle?: string
  originSessionId?: string
  ticketIds?: string[]
  status: AcceptanceStatus
  turnState?: AcceptanceTurnState
  userRepliedAt?: number
  staleNotifiedAt?: number
  readAt?: number
  draftFallbackAt?: number
  userLockedAt?: number
  reworkStartedAt?: number
  reworkLastEventAt?: number
  livenessState?: AcceptanceLivenessState
  livenessDetail?: string
  livenessCheckedAt?: number
  title?: string
  context?: string
  actionNeeded?: string
  usageHint?: string
  options?: InboxInputOption[]
  allowCustomInput?: boolean
  sensitiveInput?: boolean
  criteria?: string[]
  summary?: string
  noDeliverablesReason?: string
  diffSnapshot?: AcceptanceDiffSnapshot
  projectId?: string
  projectName?: string
  projectSlug?: string
  projectDocPath?: string
  sessionId?: string
  sessionTitle?: string
  docs?: AcceptanceDocLink[]
  files?: AcceptanceFileLink[]
  links?: AcceptanceUrlLink[]
  images?: AcceptanceImage[]
  todos?: AcceptanceTodoLink[]
  completedTodos?: AcceptanceCompletedTodo[]
  ownerAgentId?: string
  ownerSessionId?: string
  ownerName?: string
  replies?: AcceptanceReply[]
  decisionNote?: string
  reason?: string
  decidedBy?: 'user' | 'system'
  decidedAt?: number
  createdAt: number
  updatedAt?: number
}

export interface InboxInProgressTaskDto {
  id: string
  title: string
  state: string
  parentTaskId?: string
  projectId?: string
  originSessionId?: string
  ownerAgentId?: string
  sessionIds?: string[]
}

export interface InboxWaitingLeaseDto {
  id: string
  sessionId?: string
  projectId?: string
  taskId?: string
  title: string
  actor?: string
  createdAt?: number
}

export type CompletedInboxItem =
  | { kind: 'acceptance'; id: string; decidedAt: number; acceptance: Acceptance }
  | { kind: 'proposal'; id: string; decidedAt: number; proposal: Proposal }
  | { kind: 'confirmation'; id: string; decidedAt: number; confirmation: SessionConfirmation }

export interface CandidateDiff { added: string[]; removed: string[] }
export interface CandidatePreview {
  path: string
  section?: string
  current: string
  body: string
  diff: CandidateDiff
  staleness?: string
}
export interface CandidateDetail { candidate: Candidate; preview: CandidatePreview | null }
export interface ProposalDetail { proposal: Proposal; acceptance: Acceptance | null }

export interface PolicyRule {
  candidateKind?: CandidateKind
  zone: string
  level: PolicyLevel
  threshold: number
  dailyCap: number
}
export interface ExtractionPolicy { sourceId: string; defaultLevel: PolicyLevel; rules: PolicyRule[]; dailyCap?: number; updatedAt?: number }
export interface PolicyUpdateInput { preset?: PolicyPreset; defaultLevel?: PolicyLevel; rules?: PolicyRule[]; dailyCap?: number }

export interface SourceAnalysis {
  sourceId: string
  configured: boolean
  model?: string
  paused: boolean
  cloudAnalysis: boolean
  pendingWindows: number
  processingWindows: number
  lastProcessedAt?: number
  lastError?: string
  candidates24h: Record<string, number>
  tokens24h: number
  policy: ExtractionPolicy
}

export interface AnalysisRunResult {
  ok: boolean
  closedWindows: number
  windows: number
  candidates: number
  proposals: number
  autoApplied: number
  errors: number
}

/** `GET /windows` row normalized to camelCase (the route still answers snake_case for most fields). */
export interface SourceWindow {
  id: string
  sourceId: string
  subjectId?: string
  subjectKind?: string
  eventCount: number
  state: WindowState
  attempts: number
  closedReason?: string
  closedAt: number
  processedAt?: number
  lastError?: string
  firstOccurredAt?: number
  lastOccurredAt?: number
  /** Set when the window ran in its own monitor session (worker sessions); absent on older hubs. */
  sessionId?: string
  /** true once that worker session has been archived (the window is finished either way; the id is still copyable). */
  sessionArchived?: boolean
}

export interface CandidateQuery { status?: CandidateStatus; kind?: CandidateKind; source?: string; limit?: number }
export type ConfirmationAction = 'agent_stop' | 'session_archive'
export type ConfirmationStatus = 'pending' | 'approved' | 'rejected' | 'expired'
export interface SessionConfirmation {
  id: string
  sessionId: string
  action: ConfirmationAction
  reason: string
  dropQueue: boolean
  requestedBy: string
  status: ConfirmationStatus
  decisionReason?: string
  createdAt: number
  decidedAt?: number
  decidedBy?: string
  sessionTitle: string
  sessionState: string
  privacy: 'normal' | 'private' | 'sensitive'
  agentId: string
  deviceId: string | null
  deviceName?: string
}
export interface ExtractionInboxData {
  candidates: Candidate[]
  proposals: Proposal[]
  acceptances: Acceptance[]
  confirmations?: SessionConfirmation[]
  draftingAcceptances?: Acceptance[]
  inProgressTasks?: InboxInProgressTaskDto[]
  waitingHumanLease?: InboxWaitingLeaseDto[]
}

export interface ConfirmationDecisionBody { action: 'approve' | 'reject'; reason?: string }
export interface ConfirmationDecisionResult { ok: boolean; confirmation?: SessionConfirmation; code?: string }

export interface CandidateDecisionBody { action: 'approve' | 'reject'; reason?: string; payload?: unknown; expectedTitle?: string }
export interface CandidateDecisionResult { ok: boolean; candidateId?: string; changesetId?: string; diff?: CandidateDiff; candidate?: Candidate }
export interface CandidateBatchDecisionBody {
  ids: string[]
  action: 'approve' | 'reject'
  reason?: string
  allowDocPatchAppend?: boolean
  rebaseStaleTodos?: boolean
}
export interface CandidateBatchItemResult {
  id: string
  ok: boolean
  status: 'applied' | 'rejected' | 'skipped' | 'failed'
  kind?: CandidateKind
  changesetId?: string
  targetPath?: string
  error?: { code: string; message: string }
}
export interface CandidateBatchDecideResponse {
  ok: boolean
  action: 'approve' | 'reject'
  total: number
  succeededCount: number
  failedCount: number
  results: CandidateBatchItemResult[]
}
export interface ProposalDecisionBody {
  action: 'approve' | 'reject' | 'defer'; acceptance?: 'user' | 'auto'; message?: string; reason?: string
  /** the user's reply: appended to what the executing agent receives (approve) or kept as the reason (reject / defer) */
  note?: string
  /** approve, new-session proposals: model / effort picked from the device catalogue */
  model?: string; effort?: string
  /** optional target override (e.g. switch project_bot -> direct CLI on bound device or back) */
  target?: ProposalTarget
}
/** `ok:false` + `code` = approved but dispatch failed (worker retries); the proposal is still approved. */
export interface ProposalDecisionResult { ok: boolean; proposal: Proposal | null; code?: string }
export interface AcceptanceDecisionBody { action: 'accept' | 'reject' | 'reply'; reason?: string; note?: string; optionId?: string }
export interface AcceptanceDecisionResult { ok: boolean; acceptance?: Acceptance; completedTodos?: AcceptanceCompletedTodo[] }

// ── runtime guards ─────────────────────────────────────────────────────────────────────────────────────────
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined)
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])

const candidateKindOf = (v: unknown): CandidateKind | undefined => (v === 'doc_patch' || v === 'todo' || v === 'task' ? v : undefined)
const candidateStatusOf = (v: unknown): CandidateStatus | undefined =>
  v === 'pending' || v === 'needs_review' || v === 'approved' || v === 'rejected' || v === 'applied' || v === 'superseded' || v === 'expired' ? v : undefined
const proposalStatusOf = (v: unknown): ProposalStatus | undefined =>
  v === 'draft' || v === 'pending' || v === 'approved' || v === 'dispatched' || v === 'running' || v === 'awaiting_acceptance' || v === 'done' || v === 'failed' || v === 'rejected' || v === 'deferred' ? v : undefined
const riskOf = (v: unknown): ProposalRisk | undefined => (v === 'low' || v === 'medium' || v === 'high' ? v : undefined)
const policyLevelOf = (v: unknown): PolicyLevel | undefined => (v === 'off' || v === 'approve' || v === 'auto_append' || v === 'auto_all' ? v : undefined)
const policyZoneOf = (v: unknown): string => (typeof v === 'string' && v !== '' ? v : 'any')
const windowStateOf = (v: unknown): WindowState | undefined =>
  v === 'closed' || v === 'processing' || v === 'done' || v === 'skipped' || v === 'failed' ? v : undefined
const acceptanceStatusOf = (v: unknown): AcceptanceStatus | undefined => (v === 'pending' || v === 'accepted' || v === 'rejected' ? v : undefined)
const sideEffectKindOf = (v: unknown): SideEffectKind | undefined =>
  v === 'doc_write' || v === 'external_send' || v === 'device_tool' || v === 'spend' || v === 'delete' ? v : undefined
const permissionOf = (v: unknown): PermissionMode | undefined => (v === 'read' || v === 'write' || v === 'full' ? v : undefined)
const prioOf = (v: unknown): TodoLine['prio'] => (v === 'high' || v === 'medium' || v === 'low' ? v : undefined)

function parseEvidence(raw: unknown): EvidenceRef[] {
  const out: EvidenceRef[] = []
  for (const e of arr(raw)) {
    if (!isObj(e)) continue
    const sourceId = str(e.sourceId), externalId = str(e.externalId)
    if (!sourceId || !externalId) continue
    out.push({
      sourceId, externalId,
      ...(str(e.occurredAt) ? { occurredAt: str(e.occurredAt) as string } : {}),
      ...(str(e.quote) ? { quote: str(e.quote) as string } : {}),
      ...(str(e.subjectId) ? { subjectId: str(e.subjectId) as string } : {}),
    })
  }
  return out
}

function parseSideEffects(raw: unknown): SideEffect[] {
  const out: SideEffect[] = []
  for (const s of arr(raw)) {
    if (!isObj(s)) continue
    const kind = sideEffectKindOf(s.kind)
    if (!kind) continue
    out.push({ kind, detail: typeof s.detail === 'string' ? s.detail : '' })
  }
  return out
}

function parseDedupe(raw: unknown): DedupeInfo | undefined {
  if (!isObj(raw)) return undefined
  const hits: DedupeHit[] = []
  for (const h of arr(raw.hits)) {
    if (!isObj(h)) continue
    const path = str(h.path), score = num(h.score)
    if (!path || score === undefined) continue
    hits.push({
      path, score: Math.max(0, Math.min(1, score)),
      ...(str(h.section) ? { section: str(h.section) as string } : {}),
      ...(str(h.excerpt) ? { excerpt: str(h.excerpt) as string } : {}),
    })
  }
  const action: DedupeAction = raw.action === 'append' || raw.action === 'update' || raw.action === 'suppress' ? raw.action : 'new'
  return { hits, action }
}

/** Parse one candidate row; malformed rows are dropped (never invented). */
export function parseCandidate(raw: unknown): Candidate | undefined {
  if (!isObj(raw)) return undefined
  const id = str(raw.id), sourceId = str(raw.sourceId), title = str(raw.title), kind = candidateKindOf(raw.kind)
  if (!id || !sourceId || !title || !kind) return undefined
  const status = candidateStatusOf(raw.status) ?? 'pending'
  const dedupe = parseDedupe(raw.dedupe)
  return {
    id, sourceId, kind, title, status,
    confidence: num(raw.confidence) ?? 0,
    evidence: parseEvidence(raw.evidence),
    payload: raw.payload ?? null,
    ...(str(raw.windowId) ? { windowId: str(raw.windowId) as string } : {}),
    ...(dedupe ? { dedupe } : {}),
    ...(raw.decisionBy === 'user' || raw.decisionBy === 'system' ? { decisionBy: raw.decisionBy } : {}),
    ...(num(raw.decisionAt) !== undefined ? { decisionAt: num(raw.decisionAt) as number } : {}),
    ...(str(raw.decisionReason) ? { decisionReason: str(raw.decisionReason) as string } : {}),
    ...(str(raw.appliedChangesetId) ? { appliedChangesetId: str(raw.appliedChangesetId) as string } : {}),
    ...(str(raw.proposalId) ? { proposalId: str(raw.proposalId) as string } : {}),
    createdAt: num(raw.createdAt) ?? 0,
    ...(num(raw.expiresAt) !== undefined ? { expiresAt: num(raw.expiresAt) as number } : {}),
  }
}

/** Read a `doc_patch` payload (target + patch) or undefined when the stored JSON is not one. */
export function docPatchPayloadOf(payload: unknown): DocPatchPayload | undefined {
  if (!isObj(payload)) return undefined
  const target = payload.target, patch = payload.patch
  if (!isObj(target) || !isObj(patch)) return undefined
  const path = str(target.path)
  const op = patch.op === 'append' || patch.op === 'replace_text' || patch.op === 'set_field' ? patch.op : undefined
  const text = str(patch.text)
  if (!path || !op || text === undefined) return undefined
  return {
    target: {
      path,
      base_revision: num(target.base_revision) ?? 0,
      create: target.create === true,
      ...(str(target.section) ? { section: str(target.section) as string } : {}),
      ...(str(target.template) ? { template: str(target.template) as string } : {}),
    },
    patch: { op, text, ...(str(patch.find) ? { find: str(patch.find) as string } : {}) },
    why: typeof payload.why === 'string' ? payload.why : '',
  }
}

/** Read a `todo` payload (target + line) or undefined when the stored JSON is not one. */
export function todoPayloadOf(payload: unknown): TodoPayload | undefined {
  if (!isObj(payload)) return undefined
  const target = payload.target, line = payload.line
  if (!isObj(target) || !isObj(line)) return undefined
  const path = str(target.path), section = str(target.section), text = str(line.text)
  if (!path || !section || !text) return undefined
  return {
    target: { path, section, base_revision: num(target.base_revision) ?? 0 },
    line: {
      text,
      ...(str(line.due) ? { due: str(line.due) as string } : {}),
      ...(prioOf(line.prio) ? { prio: prioOf(line.prio) } : {}),
      ...(str(line.project) ? { project: str(line.project) as string } : {}),
      ...(str(line.source) ? { source: str(line.source) as string } : {}),
    },
    why: typeof payload.why === 'string' ? payload.why : '',
  }
}

/** Read a `task` payload (goal + doneWhen + sideEffect hints) or undefined when the stored JSON is not one. */
export function taskPayloadOf(payload: unknown): TaskPayload | undefined {
  if (!isObj(payload)) return undefined
  const goal = str(payload.goal)
  const doneWhen = arr(payload.doneWhen).filter((x): x is string => typeof x === 'string' && x.trim() !== '')
  if (!goal || doneWhen.length === 0) return undefined
  return { goal, doneWhen, sideEffectsHint: parseSideEffects(payload.sideEffectsHint), why: typeof payload.why === 'string' ? payload.why : '' }
}

export function parseProposalTarget(raw: unknown): ProposalTarget | undefined {
  if (!isObj(raw)) return undefined
  const mode = raw.mode === 'reuse' || raw.mode === 'new' || raw.mode === 'project_bot' ? raw.mode : undefined
  if (!mode) return undefined
  const fallbackMode = raw.fallbackMode === 'reuse' || raw.fallbackMode === 'new' ? raw.fallbackMode : undefined
  const c = raw.context
  const context: ProposalContext | undefined = isObj(c)
    ? {
        ...(num(c.turns) !== undefined ? { turns: num(c.turns) as number } : {}),
        ...(str(c.cwd) ? { cwd: str(c.cwd) as string } : {}),
        ...(str(c.taskId) ? { taskId: str(c.taskId) as string } : {}),
        ...(str(c.summary) ? { summary: str(c.summary) as string } : {}),
      }
    : undefined
  const permission = permissionOf(raw.permission)
  return {
    mode,
    ...(str(raw.projectId) ? { projectId: str(raw.projectId) as string } : {}),
    ...(str(raw.botAgentId) ? { botAgentId: str(raw.botAgentId) as string } : {}),
    ...(fallbackMode ? { fallbackMode } : {}),
    ...(str(raw.sessionId) ? { sessionId: str(raw.sessionId) as string } : {}),
    ...(context ? { context } : {}),
    ...(str(raw.agentId) ? { agentId: str(raw.agentId) as string } : {}),
    ...(str(raw.deviceId) ? { deviceId: str(raw.deviceId) as string } : {}),
    ...(str(raw.cwd) ? { cwd: str(raw.cwd) as string } : {}),
    ...(permission ? { permission } : {}),
    ...(str(raw.title) ? { title: str(raw.title) as string } : {}),
    ...(str(raw.model) ? { model: str(raw.model) as string } : {}),
    ...(str(raw.effort) ? { effort: str(raw.effort) as string } : {}),
  }
}

function parseBudget(raw: unknown): ProposalBudget | undefined {
  if (!isObj(raw)) return undefined
  const tokens = num(raw.tokens), minutes = num(raw.minutes)
  if (tokens === undefined && minutes === undefined) return undefined
  return { ...(tokens !== undefined ? { tokens } : {}), ...(minutes !== undefined ? { minutes } : {}) }
}

/** Parse one proposal view; malformed rows are dropped. */
export function parseProposal(raw: unknown): Proposal | undefined {
  if (!isObj(raw)) return undefined
  const id = str(raw.id), title = str(raw.title), status = proposalStatusOf(raw.status)
  if (!id || !title || !status) return undefined
  const target = parseProposalTarget(raw.target) ?? { mode: 'new' }
  const doneWhen = arr(raw.doneWhen).filter((x): x is string => typeof x === 'string')
  const budget = parseBudget(raw.budget)
  const evidence = parseEvidence(raw.evidence)
  return {
    id, title, status,
    goal: typeof raw.goal === 'string' ? raw.goal : '',
    doneWhen,
    target,
    message: typeof raw.message === 'string' ? raw.message : '',
    sideEffects: parseSideEffects(raw.sideEffects),
    ...(budget ? { budget } : {}),
    risk: riskOf(raw.risk) ?? 'medium',
    contentHash: str(raw.contentHash) ?? '',
    ...(str(raw.candidateId) ? { candidateId: str(raw.candidateId) as string } : {}),
    ...(str(raw.taskId) ? { taskId: str(raw.taskId) as string } : {}),
    ...(str(raw.resultSummary) ? { resultSummary: str(raw.resultSummary) as string } : {}),
    ...(str(raw.rejectionReason) ? { rejectionReason: str(raw.rejectionReason) as string } : {}),
    ...(str(raw.decisionNote) ? { decisionNote: str(raw.decisionNote) as string } : {}),
    ...(evidence.length > 0 ? { evidence } : {}),
    createdAt: num(raw.createdAt) ?? 0,
    updatedAt: num(raw.updatedAt) ?? 0,
  }
}

function parseAcceptanceDocs(raw: unknown): AcceptanceDocLink[] {
  const out: AcceptanceDocLink[] = []
  const seen = new Set<string>()
  for (const item of arr(raw)) {
    if (typeof item === 'string') {
      const path = item.trim().replace(/^\/+/, '').replace(/\.md$/i, '')
      if (!path || seen.has(path)) continue
      seen.add(path)
      out.push({ path })
    } else if (isObj(item)) {
      const path = str(item.path)?.replace(/^\/+/, '').replace(/\.md$/i, '')
      if (!path || seen.has(path)) continue
      seen.add(path)
      const title = str(item.title)
      out.push({ path, ...(title ? { title } : {}) })
    }
  }
  return out
}

function isSafeHttpUrl(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  try {
    const u = new URL(trimmed)
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || !u.hostname) return undefined
    if (u.username || u.password) return undefined
    return u.href
  } catch {
    return undefined
  }
}

function isSafeDevicePath(raw: string): boolean {
  if (!raw || raw.length > 4_000 || raw.includes('\0') || /[\r\n]/.test(raw)) return false
  if (raw.split(/[\\/]+/).includes('..')) return false
  return raw.startsWith('/') || raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\') || /^[A-Za-z]:[\\/]/.test(raw)
}

function parseAcceptanceFiles(raw: unknown): AcceptanceFileLink[] {
  const out: AcceptanceFileLink[] = []
  const seen = new Set<string>()
  for (const item of arr(raw)) {
    if (!isObj(item)) continue
    const rawDev = str(item.deviceId)
    const rawPath = str(item.path)
    const hasDevice = Boolean(rawDev && rawPath && isSafeDevicePath(rawPath))
    const attachmentId = str(item.attachmentId)
    if (!hasDevice && !attachmentId) continue
    const key = hasDevice ? `dev:${rawDev!}\u0000${rawPath!}` : `att:${attachmentId!}`
    if (seen.has(key)) continue
    seen.add(key)
    const deviceName = hasDevice ? str(item.deviceName) : undefined
    const name = str(item.name)
    const size = typeof item.size === 'number' && Number.isFinite(item.size) && item.size >= 0 ? Math.floor(item.size) : undefined
    const sha256 = str(item.sha256)
    const title = str(item.title)
    const description = str(item.description)
    const mimeType = str(item.mimeType)
    out.push({
      ...(hasDevice ? { deviceId: rawDev!, path: rawPath! } : {}),
      ...(deviceName ? { deviceName } : {}),
      ...(attachmentId ? { attachmentId } : {}),
      ...(name ? { name } : {}),
      ...(size !== undefined ? { size } : {}),
      ...(sha256 && /^[0-9a-f]{64}$/i.test(sha256) ? { sha256: sha256.toLowerCase() } : {}),
      ...(title ? { title } : {}),
      ...(description ? { description } : {}),
      ...(mimeType ? { mimeType } : {}),
    })
  }
  return out
}

function parseAcceptanceLinks(raw: unknown): AcceptanceUrlLink[] {
  const out: AcceptanceUrlLink[] = []
  const seen = new Set<string>()
  for (const item of arr(raw)) {
    if (typeof item === 'string') {
      const url = isSafeHttpUrl(item)
      if (!url || seen.has(url)) continue
      seen.add(url)
      out.push({ url })
    } else if (isObj(item)) {
      const rawUrl = str(item.url)
      const url = rawUrl ? isSafeHttpUrl(rawUrl) : undefined
      if (!url || seen.has(url)) continue
      seen.add(url)
      const title = str(item.title)
      const description = str(item.description)
      out.push({
        url,
        ...(title ? { title } : {}),
        ...(description ? { description } : {}),
      })
    }
  }
  return out
}

function parseAcceptanceImages(raw: unknown): AcceptanceImage[] {
  const out: AcceptanceImage[] = []
  const seen = new Set<string>()
  for (const item of arr(raw)) {
    if (!isObj(item)) continue
    const deviceId = str(item.deviceId)
    const rawPath = str(item.path)
    const path = rawPath && isSafeDevicePath(rawPath) ? rawPath : undefined
    const attachmentId = str(item.attachmentId)
    const rawUrl = str(item.url)
    const url = rawUrl ? isSafeHttpUrl(rawUrl) : undefined
    const hasDevice = Boolean(deviceId && path)
    if (!hasDevice && !attachmentId && !url) continue
    const key = hasDevice ? `dev:${deviceId!}\u0000${path!}` : attachmentId ? `att:${attachmentId}` : `url:${url!}`
    if (seen.has(key)) continue
    seen.add(key)
    const deviceName = hasDevice ? str(item.deviceName) : undefined
    const title = str(item.title)
    const caption = str(item.caption)
    const mimeType = str(item.mimeType)
    out.push({
      ...(hasDevice ? { deviceId: deviceId!, path: path! } : {}),
      ...(deviceName ? { deviceName } : {}),
      ...(attachmentId ? { attachmentId } : {}),
      ...(url ? { url } : {}),
      ...(title ? { title } : {}),
      ...(caption ? { caption } : {}),
      ...(mimeType ? { mimeType } : {}),
    })
  }
  return out
}

function parseAcceptanceReplies(raw: unknown): AcceptanceReply[] {
  const out: AcceptanceReply[] = []
  for (const item of arr(raw)) {
    if (!isObj(item)) continue
    const id = str(item.id)
    const by = item.by === 'user' || item.by === 'agent' ? item.by : undefined
    const text = str(item.text)
    const createdAt = num(item.createdAt)
    const action = item.action === 'reply' || item.action === 'accept' || item.action === 'reject' || item.action === 'update' ? item.action : undefined
    if (!id || !by || !text || createdAt === undefined) continue
    out.push({ id, by, text, createdAt, ...(action ? { action } : {}) })
  }
  return out
}

function parseInputOptions(raw: unknown): InboxInputOption[] {
  const out: InboxInputOption[] = []
  const seen = new Set<string>()
  for (const item of arr(raw)) {
    if (!isObj(item)) continue
    const id = str(item.id)
    const label = str(item.label)
    if (!id || !label || seen.has(id)) continue
    seen.add(id)
    const hint = str(item.hint) ?? str(item.detail)
    out.push({ id, label, ...(hint ? { hint } : {}) })
  }
  return out
}

function parseTodoLinks(raw: unknown): AcceptanceTodoLink[] {
  const out: AcceptanceTodoLink[] = []
  const seen = new Set<string>()
  for (const item of arr(raw)) {
    if (!isObj(item)) continue
    const todoId = str(item.todoId) ?? str(item.id)
    const docPath = str(item.docPath)
    if (!todoId || !docPath || seen.has(todoId)) continue
    seen.add(todoId)
    const text = str(item.text)
    out.push({ todoId, docPath, ...(text ? { text } : {}) })
  }
  return out
}

function parseCompletedTodos(raw: unknown): AcceptanceCompletedTodo[] {
  const out: AcceptanceCompletedTodo[] = []
  for (const item of arr(raw)) {
    if (!isObj(item)) continue
    const todoId = str(item.todoId) ?? str(item.id)
    const docPath = str(item.docPath)
    if (!todoId || !docPath) continue
    const changesetId = str(item.changesetId)
    const completedAt = num(item.completedAt)
    out.push({ todoId, docPath, ...(changesetId ? { changesetId } : {}), ...(completedAt !== undefined ? { completedAt } : {}) })
  }
  return out
}

const cardKindOf = (v: unknown): InboxCardKind => (v === 'blocker' ? 'blocker' : 'acceptance')
const blockerKindOf = (v: unknown): BlockerKind | undefined =>
  v === 'credential' || v === 'permission' || v === 'decision' || v === 'input' ? v : undefined
const turnStateOf = (v: unknown): AcceptanceTurnState | undefined =>
  v === 'drafting' || v === 'needs_user' || v === 'waiting_agent' || v === 'reworking' || v === 'stale_no_reply' ? v : undefined
const livenessStateOf = (v: unknown): AcceptanceLivenessState | undefined =>
  v === 'ok' || v === 'dispatch_error' || v === 'stalled_silent' ? v : undefined

function parseDiffSnapshot(raw: unknown): AcceptanceDiffSnapshot | undefined {
  if (!isObj(raw)) return undefined
  const filesChanged = num(raw.filesChanged) ?? num(raw.files_changed)
  const files: AcceptanceDiffFileStat[] = []
  for (const item of arr(raw.files)) {
    if (!isObj(item)) continue
    const path = str(item.path)
    if (!path) continue
    const added = num(item.added) ?? num(item.additions) ?? num(item.insertions)
    const removed = num(item.removed) ?? num(item.deletions)
    files.push({
      path,
      ...(added !== undefined ? { added: Math.max(0, Math.trunc(added)) } : {}),
      ...(removed !== undefined ? { removed: Math.max(0, Math.trunc(removed)) } : {}),
    })
  }
  const insertions = num(raw.insertions) ?? num(raw.additions)
  const deletions = num(raw.deletions)
  const diffSummary = str(raw.diffSummary) ?? str(raw.diff_summary) ?? str(raw.diffStat)
  const testOutput = str(raw.testOutput) ?? str(raw.test_output)
  const attachmentId = str(raw.attachmentId)
  const capturedAt = num(raw.capturedAt)
  const fc = filesChanged !== undefined ? Math.max(0, Math.trunc(filesChanged)) : files.length
  if (fc === 0 && !insertions && !deletions && !diffSummary && !testOutput && files.length === 0) return undefined
  return {
    filesChanged: fc,
    ...(insertions !== undefined ? { insertions: Math.max(0, Math.trunc(insertions)) } : {}),
    ...(deletions !== undefined ? { deletions: Math.max(0, Math.trunc(deletions)) } : {}),
    ...(files.length > 0 ? { files } : {}),
    ...(diffSummary ? { diffSummary } : {}),
    ...(testOutput ? { testOutput } : {}),
    ...(attachmentId ? { attachmentId } : {}),
    ...(capturedAt !== undefined ? { capturedAt } : {}),
  }
}

export function acceptanceTurnStateOf(a: Pick<Acceptance, 'status' | 'turnState'>): AcceptanceTurnState {
  if (
    a.turnState === 'drafting'
    || a.turnState === 'waiting_agent'
    || a.turnState === 'reworking'
    || a.turnState === 'stale_no_reply'
    || a.turnState === 'needs_user'
  ) {
    return a.turnState
  }
  return 'needs_user'
}

/** True when a pending card actively requires user action (counts toward badges & active reminders). */
export function isAcceptanceActiveForUser(a: Pick<Acceptance, 'status' | 'turnState'>): boolean {
  if (a.status !== 'pending') return false
  const st = acceptanceTurnStateOf(a)
  return st !== 'waiting_agent' && st !== 'reworking' && st !== 'drafting'
}

/** True when the user already replied / requested rework and the card is waiting for the assistant's follow-up. */
export function isAcceptanceWaitingAgent(a: Pick<Acceptance, 'status' | 'turnState'>): boolean {
  if (a.status !== 'pending') return false
  const st = acceptanceTurnStateOf(a)
  return st === 'waiting_agent' || st === 'reworking'
}

/** True when a card is in `drafting` (sub-session finished; Keeper is curating deliverables). */
export function isAcceptanceDrafting(a: Pick<Acceptance, 'status' | 'turnState'>): boolean {
  return a.status === 'pending' && acceptanceTurnStateOf(a) === 'drafting'
}

/** True when a card is actively in `reworking`. */
export function isAcceptanceReworking(a: Pick<Acceptance, 'status' | 'turnState'>): boolean {
  return a.status === 'pending' && acceptanceTurnStateOf(a) === 'reworking'
}

/** True when a waiting card passed the no-reply threshold and was re-activated once. */
export function isAcceptanceStaleNoReply(a: Pick<Acceptance, 'status' | 'turnState'>): boolean {
  return a.status === 'pending' && acceptanceTurnStateOf(a) === 'stale_no_reply'
}

export function parseAcceptance(raw: unknown): Acceptance | undefined {
  if (!isObj(raw)) return undefined
  const id = str(raw.id), status = acceptanceStatusOf(raw.status)
  const proposalId = str(raw.proposalId)
  const title = str(raw.title)
  const context = str(raw.context)
  const actionNeeded = str(raw.actionNeeded)
  const summary = str(raw.summary)
  if (!id || !status || (!proposalId && !title && !summary && !context && !actionNeeded)) return undefined
  const cardKind = cardKindOf(raw.cardKind)
  const blockerKind = blockerKindOf(raw.blockerKind)
  const turnState = turnStateOf(raw.turnState)
  const userRepliedAt = num(raw.userRepliedAt)
  const staleNotifiedAt = num(raw.staleNotifiedAt)
  const readAt = num(raw.readAt)
  const draftFallbackAt = num(raw.draftFallbackAt)
  const userLockedAt = num(raw.userLockedAt)
  const reworkStartedAt = num(raw.reworkStartedAt)
  const reworkLastEventAt = num(raw.reworkLastEventAt)
  const livenessState = livenessStateOf(raw.livenessState)
  const livenessDetail = str(raw.livenessDetail)
  const livenessCheckedAt = num(raw.livenessCheckedAt)
  const taskState = str(raw.taskState) ?? str(raw.task_state)
  const pausedByHuman = raw.pausedByHuman === true || raw.paused_by_human === true || taskState === 'paused_by_human'
  const diffSnapshot = parseDiffSnapshot(raw.diffSnapshot)
  const ticketIds = arr(raw.ticketIds).filter((x): x is string => typeof x === 'string' && x.trim() !== '')
  const criteria = arr(raw.criteria).filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim())
  const docs = parseAcceptanceDocs(raw.docs)
  const files = parseAcceptanceFiles(raw.files)
  const links = parseAcceptanceLinks(raw.links)
  const images = parseAcceptanceImages(raw.images)
  const options = parseInputOptions(raw.options)
  const todos = parseTodoLinks(raw.todos)
  const completedTodos = parseCompletedTodos(raw.completedTodos)
  const replies = parseAcceptanceReplies(raw.replies)
  return {
    id,
    cardKind,
    ...(blockerKind ? { blockerKind } : {}),
    status,
    ...(turnState ? { turnState } : {}),
    ...(userRepliedAt !== undefined ? { userRepliedAt } : {}),
    ...(staleNotifiedAt !== undefined ? { staleNotifiedAt } : {}),
    ...(readAt !== undefined ? { readAt } : {}),
    ...(draftFallbackAt !== undefined ? { draftFallbackAt } : {}),
    ...(userLockedAt !== undefined ? { userLockedAt } : {}),
    ...(reworkStartedAt !== undefined ? { reworkStartedAt } : {}),
    ...(reworkLastEventAt !== undefined ? { reworkLastEventAt } : {}),
    ...(livenessState ? { livenessState } : {}),
    ...(livenessDetail ? { livenessDetail } : {}),
    ...(livenessCheckedAt !== undefined ? { livenessCheckedAt } : {}),
    ...(proposalId ? { proposalId } : {}),
    ...(str(raw.taskId) ? { taskId: str(raw.taskId) as string } : {}),
    ...(taskState ? { taskState } : {}),
    ...(pausedByHuman ? { pausedByHuman: true } : {}),
    ...(str(raw.parentTaskId) ? { parentTaskId: str(raw.parentTaskId) as string } : {}),
    ...(str(raw.parentTaskTitle) ? { parentTaskTitle: str(raw.parentTaskTitle) as string } : {}),
    ...(str(raw.originSessionId) ? { originSessionId: str(raw.originSessionId) as string } : {}),
    ...(ticketIds.length > 0 ? { ticketIds } : {}),
    ...(title ? { title } : {}),
    ...(context ? { context } : {}),
    ...(actionNeeded ? { actionNeeded } : {}),
    ...(str(raw.usageHint) ? { usageHint: str(raw.usageHint) as string } : {}),
    ...(options.length > 0 ? { options } : {}),
    ...(typeof raw.allowCustomInput === 'boolean' ? { allowCustomInput: raw.allowCustomInput } : {}),
    ...(typeof raw.sensitiveInput === 'boolean' ? { sensitiveInput: raw.sensitiveInput } : {}),
    ...(criteria.length > 0 ? { criteria } : {}),
    ...(summary ? { summary } : {}),
    ...(str(raw.noDeliverablesReason) ? { noDeliverablesReason: str(raw.noDeliverablesReason) as string } : {}),
    ...(diffSnapshot ? { diffSnapshot } : {}),
    ...(str(raw.projectId) ? { projectId: str(raw.projectId) as string } : {}),
    ...(str(raw.projectName) ? { projectName: str(raw.projectName) as string } : {}),
    ...(str(raw.projectSlug) ? { projectSlug: str(raw.projectSlug) as string } : {}),
    ...(str(raw.projectDocPath) ? { projectDocPath: str(raw.projectDocPath) as string } : {}),
    ...(str(raw.sessionId) ? { sessionId: str(raw.sessionId) as string } : {}),
    ...(str(raw.sessionTitle) ? { sessionTitle: str(raw.sessionTitle) as string } : {}),
    ...(docs.length > 0 ? { docs } : {}),
    ...(files.length > 0 ? { files } : {}),
    ...(links.length > 0 ? { links } : {}),
    ...(images.length > 0 ? { images } : {}),
    ...(todos.length > 0 ? { todos } : {}),
    ...(completedTodos.length > 0 ? { completedTodos } : {}),
    ...(str(raw.ownerAgentId) ? { ownerAgentId: str(raw.ownerAgentId) as string } : {}),
    ...(str(raw.ownerSessionId) ? { ownerSessionId: str(raw.ownerSessionId) as string } : {}),
    ...(str(raw.ownerName) ? { ownerName: str(raw.ownerName) as string } : {}),
    ...(replies.length > 0 ? { replies } : {}),
    ...(str(raw.decisionNote) ? { decisionNote: str(raw.decisionNote) as string } : {}),
    ...(str(raw.reason) ? { reason: str(raw.reason) as string } : {}),
    ...(raw.decidedBy === 'user' || raw.decidedBy === 'system' ? { decidedBy: raw.decidedBy } : {}),
    ...(num(raw.decidedAt) !== undefined ? { decidedAt: num(raw.decidedAt) as number } : {}),
    createdAt: num(raw.createdAt) ?? 0,
    ...(num(raw.updatedAt) !== undefined ? { updatedAt: num(raw.updatedAt) as number } : {}),
  }
}

function parseCandidateList(raw: unknown): Candidate[] {
  const list = Array.isArray(raw) ? raw : isObj(raw) && Array.isArray(raw.candidates) ? raw.candidates : []
  return list.flatMap((x) => parseCandidate(x) ?? [])
}

function parseProposalList(raw: unknown): Proposal[] {
  const list = Array.isArray(raw) ? raw : isObj(raw) && Array.isArray(raw.proposals) ? raw.proposals : []
  return list.flatMap((x) => parseProposal(x) ?? [])
}

function parseAcceptanceList(raw: unknown): Acceptance[] {
  const list = Array.isArray(raw) ? raw : isObj(raw) && Array.isArray(raw.acceptances) ? raw.acceptances : []
  return list.flatMap((x) => parseAcceptance(x) ?? [])
}

const confirmActionOf = (v: unknown): ConfirmationAction | undefined =>
  v === 'agent_stop' || v === 'session_archive' ? v : undefined
const confirmStatusOf = (v: unknown): ConfirmationStatus =>
  v === 'approved' || v === 'rejected' || v === 'expired' ? v : 'pending'
const privacyOf = (v: unknown): 'normal' | 'private' | 'sensitive' =>
  v === 'private' || v === 'sensitive' ? v : 'normal'

export function parseConfirmation(raw: unknown): SessionConfirmation | undefined {
  if (!isObj(raw)) return undefined
  const id = str(raw.id), sessionId = str(raw.sessionId), action = confirmActionOf(raw.action)
  if (!id || !sessionId || !action) return undefined
  const privacy = privacyOf(raw.privacy)
  const rawTitle = typeof raw.sessionTitle === 'string' ? raw.sessionTitle : ''
  return {
    id,
    sessionId,
    action,
    reason: typeof raw.reason === 'string' ? raw.reason : '',
    dropQueue: raw.dropQueue === true,
    requestedBy: str(raw.requestedBy) ?? 'chief',
    status: confirmStatusOf(raw.status),
    ...(str(raw.decisionReason) ? { decisionReason: str(raw.decisionReason) as string } : {}),
    createdAt: num(raw.createdAt) ?? 0,
    ...(num(raw.decidedAt) !== undefined ? { decidedAt: num(raw.decidedAt) as number } : {}),
    ...(str(raw.decidedBy) ? { decidedBy: str(raw.decidedBy) as string } : {}),
    sessionTitle: privacy === 'normal' ? rawTitle : '',
    sessionState: str(raw.sessionState) ?? 'idle',
    privacy,
    agentId: str(raw.agentId) ?? '',
    deviceId: str(raw.deviceId) ?? null,
    ...(str(raw.deviceName) ? { deviceName: str(raw.deviceName) as string } : {}),
  }
}

function parseConfirmationList(raw: unknown): SessionConfirmation[] {
  const list = Array.isArray(raw) ? raw : isObj(raw) && Array.isArray(raw.confirmations) ? raw.confirmations : []
  return list.flatMap((x) => parseConfirmation(x) ?? [])
}

function parseInProgressTasks(raw: unknown): InboxInProgressTaskDto[] {
  const out: InboxInProgressTaskDto[] = []
  for (const item of arr(raw)) {
    if (!isObj(item)) continue
    const id = str(item.id)
    const title = str(item.title) ?? id
    const state = str(item.state) ?? 'running'
    if (!id || !title) continue
    const sessionIds = arr(item.sessionIds).filter((x): x is string => typeof x === 'string' && x.length > 0)
    out.push({
      id,
      title,
      state,
      ...(str(item.parentTaskId) ? { parentTaskId: str(item.parentTaskId)! } : {}),
      ...(str(item.projectId) ? { projectId: str(item.projectId)! } : {}),
      ...(str(item.originSessionId) ? { originSessionId: str(item.originSessionId)! } : {}),
      ...(str(item.ownerAgentId) ? { ownerAgentId: str(item.ownerAgentId)! } : {}),
      ...(sessionIds.length > 0 ? { sessionIds } : {}),
    })
  }
  return out
}

function parseWaitingHumanLease(raw: unknown): InboxWaitingLeaseDto[] {
  const out: InboxWaitingLeaseDto[] = []
  for (const item of arr(raw)) {
    if (!isObj(item)) continue
    const id = str(item.id)
    const title = str(item.title) ?? str(item.message) ?? id
    if (!id || !title) continue
    out.push({
      id,
      title,
      ...(str(item.sessionId ?? item.session_id) ? { sessionId: str(item.sessionId ?? item.session_id)! } : {}),
      ...(str(item.projectId ?? item.project_id) ? { projectId: str(item.projectId ?? item.project_id)! } : {}),
      ...(str(item.taskId ?? item.task_id) ? { taskId: str(item.taskId ?? item.task_id)! } : {}),
      ...(str(item.actor) ? { actor: str(item.actor)! } : {}),
      ...(num(item.createdAt ?? item.created_at) !== undefined ? { createdAt: num(item.createdAt ?? item.created_at)! } : {}),
    })
  }
  return out
}

/** `{candidates, proposals, acceptances, confirmations, draftingAcceptances?, inProgressTasks?, waitingHumanLease?}` → typed lists (malformed rows dropped). */
export function parseExtractionInbox(raw: unknown): ExtractionInboxData {
  if (!isObj(raw)) return { candidates: [], proposals: [], acceptances: [], confirmations: [] }
  return {
    candidates: parseCandidateList(raw.candidates),
    proposals: parseProposalList(raw.proposals),
    acceptances: parseAcceptanceList(raw.acceptances),
    confirmations: parseConfirmationList(raw.confirmations),
    ...(raw.draftingAcceptances !== undefined ? { draftingAcceptances: parseAcceptanceList(raw.draftingAcceptances) } : {}),
    ...(raw.inProgressTasks !== undefined ? { inProgressTasks: parseInProgressTasks(raw.inProgressTasks) } : {}),
    ...(raw.waitingHumanLease !== undefined ? { waitingHumanLease: parseWaitingHumanLease(raw.waitingHumanLease) } : {}),
  }
}

/** Parse `GET /api/v1/inbox/completed` → flat reverse-chronological completed archive (acceptances + agent approvals only). */
export function parseCompletedInbox(raw: unknown): CompletedInboxItem[] {
  const list = Array.isArray(raw) ? raw : isObj(raw) && Array.isArray(raw.items) ? raw.items : []
  const out: CompletedInboxItem[] = []
  for (const row of list) {
    if (!isObj(row)) continue
    const kind = row.kind
    if (kind === 'acceptance') {
      const acceptance = parseAcceptance(row.acceptance)
      if (!acceptance) continue
      const decidedAt = num(row.decidedAt) ?? acceptance.decidedAt ?? acceptance.updatedAt ?? acceptance.createdAt
      out.push({ kind: 'acceptance', id: str(row.id) ?? acceptance.id, decidedAt, acceptance })
    } else if (kind === 'proposal') {
      const proposal = parseProposal(row.proposal)
      if (!proposal) continue
      const decidedAt = num(row.decidedAt) ?? proposal.updatedAt ?? proposal.createdAt
      out.push({ kind: 'proposal', id: str(row.id) ?? proposal.id, decidedAt, proposal })
    } else if (kind === 'confirmation') {
      const confirmation = parseConfirmation(row.confirmation)
      if (!confirmation) continue
      const decidedAt = num(row.decidedAt) ?? confirmation.decidedAt ?? confirmation.createdAt
      out.push({ kind: 'confirmation', id: str(row.id) ?? confirmation.id, decidedAt, confirmation })
    }
  }
  return out
}

function parseDiff(raw: unknown): CandidateDiff {
  return {
    added: arr(isObj(raw) ? raw.added : undefined).filter((x): x is string => typeof x === 'string'),
    removed: arr(isObj(raw) ? raw.removed : undefined).filter((x): x is string => typeof x === 'string'),
  }
}

/** Parse one candidate + preview; throws `E_VALIDATION` when the response is not a candidate at all. */
export function parseCandidateDetail(raw: unknown): CandidateDetail {
  const o = isObj(raw) ? raw : {}
  const candidate = parseCandidate(o.candidate)
  if (!candidate) throw new ApiError('E_VALIDATION', 'malformed candidate response')
  const p = o.preview
  if (!isObj(p) || !str(p.path)) return { candidate, preview: null }
  return {
    candidate,
    preview: {
      path: str(p.path) as string,
      ...(str(p.section) ? { section: str(p.section) as string } : {}),
      current: typeof p.current === 'string' ? p.current : '',
      body: typeof p.body === 'string' ? p.body : '',
      diff: parseDiff(p.diff),
      ...(str(p.staleness) ? { staleness: str(p.staleness) as string } : {}),
    },
  }
}

export function parseProposalDetail(raw: unknown): ProposalDetail {
  const o = isObj(raw) ? raw : {}
  const proposal = parseProposal(o.proposal)
  if (!proposal) throw new ApiError('E_VALIDATION', 'malformed proposal response')
  return { proposal, acceptance: parseAcceptance(o.acceptance) ?? null }
}

function parsePolicyRule(raw: unknown): PolicyRule | undefined {
  if (!isObj(raw)) return undefined
  const level = policyLevelOf(raw.level)
  if (!level) return undefined
  const kind = candidateKindOf(raw.candidateKind)
  return {
    zone: policyZoneOf(raw.zone),
    level,
    threshold: num(raw.threshold) ?? 0.8,
    dailyCap: num(raw.dailyCap) ?? 20,
    ...(kind ? { candidateKind: kind } : {}),
  }
}

export function parsePolicy(raw: unknown, sourceId: string): ExtractionPolicy {
  const o = isObj(raw) ? raw : {}
  const cap = num(o.dailyCap)
  return {
    sourceId: str(o.sourceId) ?? sourceId,
    defaultLevel: policyLevelOf(o.defaultLevel) ?? 'approve',
    rules: arr(o.rules).flatMap((x) => parsePolicyRule(x) ?? []),
    ...(cap !== undefined ? { dailyCap: cap } : {}),
    ...(num(o.updatedAt) !== undefined ? { updatedAt: num(o.updatedAt) as number } : {}),
  }
}

function parseCounts(raw: unknown): Record<string, number> {
  const out: Record<string, number> = {}
  if (!isObj(raw)) return out
  for (const [k, v] of Object.entries(raw)) { const n = num(v); if (n !== undefined) out[k] = n }
  return out
}

export function parseAnalysis(raw: unknown, fallbackSourceId: string): SourceAnalysis {
  const o = isObj(raw) ? raw : {}
  return {
    sourceId: str(o.sourceId) ?? fallbackSourceId,
    configured: o.configured === true,
    paused: o.paused === true,
    cloudAnalysis: o.cloudAnalysis === true,
    pendingWindows: num(o.pendingWindows) ?? 0,
    processingWindows: num(o.processingWindows) ?? 0,
    candidates24h: parseCounts(o.candidates24h),
    tokens24h: num(o.tokens24h) ?? 0,
    policy: parsePolicy(o.policy, fallbackSourceId),
    ...(str(o.model) ? { model: str(o.model) as string } : {}),
    ...(num(o.lastProcessedAt) !== undefined ? { lastProcessedAt: num(o.lastProcessedAt) as number } : {}),
    ...(str(o.lastError) ? { lastError: str(o.lastError) as string } : {}),
  }
}

/** Backend window rows are snake_case today; accept both spellings and drop unidentifiable rows. */
export function parseWindows(raw: unknown): SourceWindow[] {
  const list = Array.isArray(raw) ? raw : isObj(raw) ? arr(raw.windows) : []
  const out: SourceWindow[] = []
  for (const it of list) {
    if (!isObj(it)) continue
    const id = str(it.id), sourceId = str(it.sourceId) ?? str(it.source_id)
    if (!id || !sourceId) continue
    const first = num(it.firstOccurredAt) ?? num(it.first_occurred_at)
    const last = num(it.lastOccurredAt) ?? num(it.last_occurred_at)
    const processed = num(it.processedAt) ?? num(it.processed_at)
    const reason = str(it.closedReason) ?? str(it.closed_reason)
    const subjectId = str(it.subjectId) ?? str(it.subject_id)
    const subjectKind = str(it.subjectKind) ?? str(it.subject_kind)
    const lastError = str(it.lastError) ?? str(it.last_error)
    // Worker session link (optional: an older hub answers neither field).
    const sessionId = str(it.sessionId) ?? str(it.session_id)
    const archivedRaw = it.sessionArchived ?? it.session_archived
    const sessionArchived = archivedRaw === true ? true : archivedRaw === false ? false : undefined
    out.push({
      id, sourceId,
      eventCount: num(it.eventCount) ?? num(it.event_count) ?? 0,
      state: windowStateOf(it.state) ?? 'closed',
      attempts: num(it.attempts) ?? 0,
      closedAt: num(it.closedAt) ?? num(it.closed_at) ?? 0,
      ...(subjectId ? { subjectId } : {}),
      ...(subjectKind ? { subjectKind } : {}),
      ...(reason ? { closedReason: reason } : {}),
      ...(processed !== undefined ? { processedAt: processed } : {}),
      ...(lastError ? { lastError } : {}),
      ...(first !== undefined ? { firstOccurredAt: first } : {}),
      ...(last !== undefined ? { lastOccurredAt: last } : {}),
      ...(sessionId ? { sessionId } : {}),
      ...(sessionArchived !== undefined ? { sessionArchived } : {}),
    })
  }
  return out
}

// ── pure card helpers (checked by scripts/live-api.mjs) ───────────────────────────────────────────────────
export type ConfidenceTier = 'high' | 'medium' | 'low'
/** Three honest levels (DESIGN.md §4: no pseudo-precise percentages). */
export function confidenceTier(confidence: number): ConfidenceTier {
  if (confidence >= 0.75) return 'high'
  if (confidence >= 0.5) return 'medium'
  return 'low'
}

export const DEDUPE_MIN_SCORE = 0.6
/** Dedupe hits worth showing on the card (design §5.3): high enough to matter, strongest first. */
export function visibleDedupeHits(dedupe: DedupeInfo | undefined, min = DEDUPE_MIN_SCORE): DedupeHit[] {
  return (dedupe?.hits ?? []).filter((h) => h.score >= min).slice().sort((a, b) => b.score - a.score)
}

export interface DiffRow { kind: 'added' | 'removed'; text: string }
/** At most `max` diff lines for the card; `omitted` is the count behind "还有 N 行". Removals lead, then additions. */
export function diffRows(diff: CandidateDiff | undefined, max = 12): { rows: DiffRow[]; omitted: number } {
  const all: DiffRow[] = [
    ...(diff?.removed ?? []).map((text) => ({ kind: 'removed' as const, text })),
    ...(diff?.added ?? []).map((text) => ({ kind: 'added' as const, text })),
  ]
  const cap = Math.max(0, Math.floor(max))
  return { rows: all.slice(0, cap), omitted: Math.max(0, all.length - cap) }
}

/** Shorten an opaque wire id for display without inventing a name. */
export function shortId(id: string, keep = 6): string {
  const s = id.trim()
  return s.length <= keep + 4 ? s : '…' + s.slice(-keep)
}

export interface ProposalTargetView {
  mode: 'reuse' | 'new' | 'project_bot'
  projectId?: string
  botAgentId?: string
  fallbackMode?: 'reuse' | 'new'
  sessionId?: string
  sessionShort?: string
  contextSummary?: string
  contextTurns?: number
  deviceId?: string
  agentId?: string
  cwd?: string
  permission?: PermissionMode
  title?: string
  model?: string
  effort?: string
}
/** "Reuse this session" vs "new session on device/agent" vs "project keeper bot" — the one thing the approval is about (design §6.0). */
export function proposalTargetView(target: ProposalTarget): ProposalTargetView {
  return {
    mode: target.mode,
    ...(target.projectId ? { projectId: target.projectId } : {}),
    ...(target.botAgentId ? { botAgentId: target.botAgentId } : {}),
    ...(target.fallbackMode ? { fallbackMode: target.fallbackMode } : {}),
    ...(target.sessionId ? { sessionId: target.sessionId, sessionShort: shortId(target.sessionId) } : {}),
    ...(target.context?.summary ? { contextSummary: target.context.summary } : {}),
    ...(target.context?.turns !== undefined ? { contextTurns: target.context.turns } : {}),
    ...(target.deviceId ? { deviceId: target.deviceId } : {}),
    ...(target.agentId ? { agentId: target.agentId } : {}),
    ...(target.cwd ? { cwd: target.cwd } : {}),
    ...(target.permission ? { permission: target.permission } : {}),
    ...(target.title ? { title: target.title } : {}),
    ...(target.model ? { model: target.model } : {}),
    ...(target.effort ? { effort: target.effort } : {}),
  }
}

/** Inline "later auto-accept" is only offered for reversible document writes (design §6.3). */
export function canAutoAccept(sideEffects: readonly SideEffect[]): boolean {
  return sideEffects.length > 0 && sideEffects.every((s) => s.kind === 'doc_write')
}

/** Visual weight for a side effect: outward sends / spending / deletion warn, device control is amber, doc writes are agent-purple. */
export function sideEffectTone(kind: SideEffectKind): 'danger' | 'warn' | 'agent' {
  if (kind === 'external_send' || kind === 'spend' || kind === 'delete') return 'danger'
  return kind === 'device_tool' ? 'warn' : 'agent'
}

const DAILY_PRESET_ZONES = new Set<string>(['journal', 'knowledge', 'inbox', 'calendar', 'areas', 'any'])

/** Infer the shipped preset from a stored policy; undefined = custom/mixed rules. */
export function policyPresetOf(policy: ExtractionPolicy): PolicyPreset | undefined {
  if (policy.defaultLevel === 'auto_all') {
    if (
      policy.rules.length === 0
      || policy.rules.every((r) => r.zone === 'any' && r.level === 'auto_all' && !r.candidateKind)
    ) {
      return 'hands_off'
    }
    return undefined
  }
  if (policy.defaultLevel !== 'approve') return undefined
  if (policy.rules.length === 0) return 'conservative'
  if (
    policy.rules.every(
      (r) => r.level === 'auto_append' && !r.candidateKind && DAILY_PRESET_ZONES.has(r.zone),
    )
  ) {
    return 'daily'
  }
  return undefined
}

export type AnalysisBlockReason = 'paused' | 'cloud_off' | 'model' | 'unknown'
/** Map the hub's `E_ANALYSIS_UNAVAILABLE` message to a concrete reason (the route sends plain English). */
export function analysisUnavailableReason(message: string | undefined): AnalysisBlockReason {
  const m = (message ?? '').toLowerCase()
  if (m.includes('paused')) return 'paused'
  if (m.includes('cloud analysis')) return 'cloud_off'
  if (m.includes('no model') || m.includes('aa_llm')) return 'model'
  return 'unknown'
}

/** The candidate kinds that get their own card in the inbox (task candidates surface as proposals instead). */
export const candidateCardsOf = (data: ExtractionInboxData): Candidate[] => data.candidates.filter((c) => c.kind !== 'task')
/** Task candidates are handed to Anywhere (wake event); the inbox only shows that they are waiting for its proposal. */
export const taskCandidatesOf = (data: ExtractionInboxData): Candidate[] => data.candidates.filter((c) => c.kind === 'task' && c.status === 'pending')
/** Task candidates whose assessment failed (`needs_review`): need the user to Retry or Ignore. */
export const failedTaskCandidatesOf = (data: ExtractionInboxData): Candidate[] => data.candidates.filter((c) => c.kind === 'task' && c.status === 'needs_review')
export const activeAcceptancesOf = (data: ExtractionInboxData): Acceptance[] =>
  data.acceptances.filter((a) => isAcceptanceActiveForUser(a))
export const waitingAcceptancesOf = (data: ExtractionInboxData): Acceptance[] =>
  data.acceptances.filter((a) => isAcceptanceWaitingAgent(a))
export const extractionPendingCount = (data: ExtractionInboxData): number =>
  candidateCardsOf(data).length + taskCandidatesOf(data).length + failedTaskCandidatesOf(data).length + data.proposals.length + activeAcceptancesOf(data).length + (data.confirmations?.length ?? 0)

/** ApiError code (or E_NETWORK for a transport failure) — the same convention the live pages use. */
export const errorCodeOf = (e: unknown): string => (isApiError(e) ? e.code : e instanceof Error && /^E_[A-Z0-9_]+$/.test(e.message) ? e.message : 'E_NETWORK')

// ── endpoints ─────────────────────────────────────────────────────────────────────────────────────────────
const seg = (id: string): string => encodeURIComponent(id)
const decisionError = (what: string): ApiError => new ApiError('E_VALIDATION', `malformed ${what} response`)

/** Everything waiting in the extraction pipeline (candidates + proposals + delivery acceptances). */
export async function listExtractionInbox(): Promise<ExtractionInboxData> {
  return parseExtractionInbox(await hubClient.get<unknown>('/api/v1/extraction/inbox'))
}

export async function listCandidates(query: CandidateQuery = {}): Promise<Candidate[]> {
  const r = await hubClient.get<unknown>('/api/v1/candidates', {
    query: {
      ...(query.status !== undefined ? { status: query.status } : {}),
      ...(query.kind !== undefined ? { kind: query.kind } : {}),
      ...(query.source !== undefined ? { source: query.source } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    },
  })
  return parseCandidateList(r)
}

export async function listProposals(query: { status?: string; limit?: number } = {}): Promise<Proposal[]> {
  const r = await hubClient.get<unknown>('/api/v1/proposals', {
    query: {
      ...(query.status !== undefined ? { status: query.status } : {}),
      ...(query.limit !== undefined ? { limit: query.limit } : {}),
    },
  })
  const rows = Array.isArray(r) ? r : isObj(r) ? arr(r.proposals ?? r.items) : []
  return rows.flatMap((x) => {
    const p = parseProposal(x)
    return p ? [p] : []
  })
}

/** One candidate with the exact diff approval would produce (null preview = target cannot be previewed). */
export async function getCandidate(id: string): Promise<CandidateDetail> {
  return parseCandidateDetail(await hubClient.get<unknown>(`/api/v1/candidates/${seg(id)}`))
}

export async function decideCandidate(id: string, body: CandidateDecisionBody): Promise<CandidateDecisionResult> {
  const raw = await hubClient.post<unknown>(`/api/v1/candidates/${seg(id)}/decide`, body)
  const o = isObj(raw) ? raw : {}
  const diff = o.diff !== undefined ? parseDiff(o.diff) : undefined
  const candidate = parseCandidate(o.candidate)
  return {
    ok: o.ok === true,
    ...(str(o.candidateId) ? { candidateId: str(o.candidateId) as string } : {}),
    ...(str(o.changesetId) ? { changesetId: str(o.changesetId) as string } : {}),
    ...(diff !== undefined && (diff.added.length > 0 || diff.removed.length > 0) ? { diff } : {}),
    ...(candidate ? { candidate } : {}),
  }
}

export function parseCandidateBatchResponse(raw: unknown): CandidateBatchDecideResponse {
  const o = isObj(raw) ? raw : {}
  const action: 'approve' | 'reject' = o.action === 'reject' ? 'reject' : 'approve'
  const results: CandidateBatchItemResult[] = []
  for (const item of arr(o.results)) {
    if (!isObj(item)) continue
    const id = str(item.id)
    if (!id) continue
    const status =
      item.status === 'applied' || item.status === 'rejected' || item.status === 'skipped' || item.status === 'failed'
        ? item.status
        : item.ok === true
          ? (action === 'reject' ? 'rejected' : 'applied')
          : 'failed'
    const kind = candidateKindOf(item.kind)
    const errObj = isObj(item.error) && str(item.error.code)
      ? { code: str(item.error.code) as string, message: typeof item.error.message === 'string' ? item.error.message : '' }
      : undefined
    results.push({
      id,
      ok: item.ok === true,
      status,
      ...(kind ? { kind } : {}),
      ...(str(item.changesetId) ? { changesetId: str(item.changesetId) as string } : {}),
      ...(str(item.targetPath) ? { targetPath: str(item.targetPath) as string } : {}),
      ...(errObj ? { error: errObj } : {}),
    })
  }
  const succeededCount = num(o.succeededCount) ?? results.filter((r) => r.ok).length
  const failedCount = num(o.failedCount) ?? results.filter((r) => !r.ok).length
  return {
    ok: o.ok === true,
    action,
    total: num(o.total) ?? results.length,
    succeededCount,
    failedCount,
    results,
  }
}

export async function batchDecideCandidates(body: CandidateBatchDecisionBody): Promise<CandidateBatchDecideResponse> {
  const raw = await hubClient.post<unknown>('/api/v1/candidates/batch-decide', body)
  return parseCandidateBatchResponse(raw)
}

export async function retryCandidate(id: string): Promise<boolean> {
  const raw = await hubClient.post<unknown>(`/api/v1/candidates/${seg(id)}/retry`, {})
  return isObj(raw) && raw.ok === true
}

export async function getProposal(id: string): Promise<ProposalDetail> {
  return parseProposalDetail(await hubClient.get<unknown>(`/api/v1/proposals/${seg(id)}`))
}

/** Approve/reject/defer one proposal. `ok:false` + `code` means approved but dispatch failed (worker retries). */
export async function decideProposal(id: string, body: ProposalDecisionBody): Promise<ProposalDecisionResult> {
  const raw = await hubClient.post<unknown>(`/api/v1/proposals/${seg(id)}/decide`, body)
  if (!isObj(raw)) throw decisionError('proposal decision')
  const proposal = parseProposal(raw.proposal)
  if (proposal === undefined && raw.ok === true) throw decisionError('proposal decision')
  return {
    ok: raw.ok === true,
    proposal: proposal ?? null,
    ...(str(raw.code) ? { code: str(raw.code) as string } : {}),
  }
}

/** Second approval gate: accept, reply to, or return a pending acceptance / blocker card. */
export async function decideAcceptance(id: string, body: AcceptanceDecisionBody): Promise<AcceptanceDecisionResult> {
  const raw = await hubClient.post<unknown>(`/api/v1/acceptances/${seg(id)}/decide`, body)
  if (!isObj(raw)) return { ok: false }
  const acceptance = parseAcceptance(raw.acceptance)
  const completedTodos = parseCompletedTodos(raw.completedTodos)
  if (raw.ok === true) {
    clearAcceptanceAcrossSurfaces(acceptance ?? { id }, body.action, acceptance)
  }
  return {
    ok: raw.ok === true,
    ...(acceptance ? { acceptance } : {}),
    ...(completedTodos.length > 0 ? { completedTodos } : {}),
  }
}

/** Reopen a previously rejected/discarded acceptance card (v4 §A4). */
export async function reopenAcceptance(id: string, body?: { note?: string }): Promise<{ ok: boolean; acceptance?: Acceptance }> {
  const raw = await hubClient.post<unknown>(`/api/v1/acceptances/${seg(id)}/reopen`, body ?? {})
  if (!isObj(raw)) return { ok: false }
  const acceptance = parseAcceptance(raw.acceptance)
  if (raw.ok === true) {
    completedInboxStore.removeAcceptanceLocal(id)
    if (acceptance) {
      extractionStore.upsertAcceptanceLocal(acceptance)
      resolvedAcceptanceStore.setLocal(acceptance)
    } else {
      resolvedAcceptanceStore.invalidate(id)
    }
    void extractionStore.load()
    void completedInboxStore.load()
  }
  return { ok: raw.ok === true, ...(acceptance ? { acceptance } : {}) }
}

/** Retry a stalled / dispatch-errored acceptance rework (v4 §A4 two-level liveness). */
export async function retryAcceptance(id: string, body?: { note?: string }): Promise<{ ok: boolean; acceptance?: Acceptance; wakeEnqueued?: boolean }> {
  const raw = await hubClient.post<unknown>(`/api/v1/acceptances/${seg(id)}/retry`, body ?? {})
  if (!isObj(raw)) return { ok: false }
  const acceptance = parseAcceptance(raw.acceptance)
  if (raw.ok === true && acceptance) {
    extractionStore.upsertAcceptanceLocal(acceptance)
    resolvedAcceptanceStore.setLocal(acceptance)
  }
  return {
    ok: raw.ok === true,
    ...(acceptance ? { acceptance } : {}),
    ...(typeof raw.wakeEnqueued === 'boolean' ? { wakeEnqueued: raw.wakeEnqueued } : {}),
  }
}

/** Fetch a single acceptance card by ID (including older decided cards outside the top-50 completed list). */
export async function getAcceptance(id: string): Promise<Acceptance | null> {
  const raw = await hubClient.get<unknown>(`/api/v1/acceptances/${seg(id)}`)
  const obj = isObj(raw) ? raw : {}
  return parseAcceptance(obj.acceptance ?? raw) ?? null
}

/** Save an independent snapshot copy of a workspace deliverable file into the Vault (v4 §D). */
export async function syncAcceptanceFileToDoc(
  id: string,
  body: { fileIndex?: number; path?: string; deviceId?: string; targetPath?: string },
): Promise<{ ok: boolean; docPath?: string; changesetId?: string }> {
  const raw = await hubClient.post<unknown>(`/api/v1/acceptances/${seg(id)}/sync-doc`, body)
  if (!isObj(raw)) return { ok: false }
  return {
    ok: raw.ok === true,
    ...(str(raw.docPath) ? { docPath: str(raw.docPath)! } : {}),
    ...(str(raw.changesetId) ? { changesetId: str(raw.changesetId)! } : {}),
  }
}

/** List acceptances with optional drafting inclusion (for Chat inline status strip). */
export async function listAcceptances(query: { includeDrafting?: boolean } = {}): Promise<Acceptance[]> {
  const raw = await hubClient.get<unknown>('/api/v1/acceptances', query.includeDrafting ? { query: { includeDrafting: 'true' } } : undefined)
  return parseAcceptanceList(raw)
}

/**
 * Cross-surface 0ms red-dot clear: immediately removes or transitions the card in `extractionStore`
 * and marks every matching `reminderReadStore` key read so Inbox badge, notification bell, Chat inline card,
 * and Inspector AcceptanceTab stay instantaneously synchronized.
 */
export function clearAcceptanceAcrossSurfaces(
  acceptance: Pick<Acceptance, 'id' | 'replies'>,
  action: 'accept' | 'reject' | 'reply' | 'cancel',
  updatedAcceptance?: Acceptance,
): void {
  const now = Date.now()
  const existing =
    extractionStore.getSnapshot().data.acceptances.find((a) => a.id === acceptance.id)
    ?? (extractionStore.getSnapshot().data.draftingAcceptances ?? []).find((a) => a.id === acceptance.id)
  const keys = new Set<string>([`ext:acc:${acceptance.id}`])
  for (const rep of [...(existing?.replies ?? []), ...(acceptance.replies ?? []), ...(updatedAcceptance?.replies ?? [])]) {
    if (rep.by === 'agent' && rep.id) keys.add(`ext:acc:${acceptance.id}:rep:${rep.id}`)
  }
  markReminderKeysRead([...keys])

  if (action === 'accept' || action === 'reject' || action === 'cancel') {
    const decidedStatus: AcceptanceStatus = action === 'accept' ? 'accepted' : 'rejected'
    const decidedAcc: Acceptance = updatedAcceptance
      ? { ...updatedAcceptance, status: updatedAcceptance.status === 'pending' ? decidedStatus : updatedAcceptance.status, decidedAt: updatedAcceptance.decidedAt ?? now }
      : existing
        ? { ...existing, status: decidedStatus, decidedAt: now, updatedAt: now }
        : { id: acceptance.id, status: decidedStatus, createdAt: now, decidedAt: now, updatedAt: now }
    extractionStore.removeAcceptanceLocal(acceptance.id)
    completedInboxStore.upsertAcceptanceLocal(decidedAcc, decidedAcc.decidedAt ?? now)
    resolvedAcceptanceStore.setLocal(decidedAcc)
    void completedInboxStore.load()
  } else if (updatedAcceptance) {
    const nextAcc: Acceptance = { ...updatedAcceptance, readAt: Math.max(updatedAcceptance.readAt ?? 0, now) }
    extractionStore.upsertAcceptanceLocal(nextAcc)
    resolvedAcceptanceStore.setLocal(nextAcc)
  } else if (existing) {
    const nextAcc: Acceptance = {
      ...existing,
      turnState: 'reworking',
      userRepliedAt: now,
      reworkStartedAt: existing.reworkStartedAt ?? now,
      readAt: Math.max(existing.readAt ?? 0, now),
    }
    extractionStore.upsertAcceptanceLocal(nextAcc)
    resolvedAcceptanceStore.setLocal(nextAcc)
  }
}

/** Persist server-authoritative read state for a pending acceptance / blocker card across devices. */
export async function markAcceptanceRead(id: string): Promise<boolean> {
  extractionStore.markAcceptanceReadLocal(id, Date.now())
  try {
    const raw = await hubClient.post<unknown>(`/api/v1/acceptances/${seg(id)}/read`, {})
    return isObj(raw) && raw.ok === true
  } catch {
    return false
  }
}

/** Approve or reject a Chief request to stop or archive a user-started session. */
export async function decideSessionConfirmation(id: string, body: ConfirmationDecisionBody): Promise<ConfirmationDecisionResult> {
  const raw = await hubClient.post<unknown>(`/api/v1/session-confirmations/${seg(id)}/decide`, body)
  if (!isObj(raw)) throw decisionError('session confirmation')
  const confirmation = parseConfirmation(raw.confirmation)
  return {
    ok: raw.ok === true,
    ...(confirmation ? { confirmation } : {}),
    ...(str(raw.code) ? { code: str(raw.code) as string } : {}),
  }
}

export async function getAnalysis(sourceId: string): Promise<SourceAnalysis> {
  const raw = await hubClient.get<unknown>(`/api/v1/sources/${seg(sourceId)}/analysis`)
  return parseAnalysis(raw, sourceId)
}

/** Runs up to 3 closed windows; a missing model answers 503 `E_ANALYSIS_UNAVAILABLE` (mapped to an ApiError). */
export async function runAnalysis(sourceId: string): Promise<AnalysisRunResult> {
  const raw = await hubClient.post<unknown>(`/api/v1/sources/${seg(sourceId)}/analysis/run`, {})
  const o = isObj(raw) ? raw : {}
  return {
    ok: o.ok === true,
    closedWindows: num(o.closedWindows) ?? 0,
    windows: num(o.windows) ?? 0,
    candidates: num(o.candidates) ?? 0,
    proposals: num(o.proposals) ?? 0,
    autoApplied: num(o.autoApplied) ?? 0,
    errors: num(o.errors) ?? 0,
  }
}

export async function getPolicy(sourceId: string): Promise<ExtractionPolicy> {
  const raw = await hubClient.get<unknown>(`/api/v1/sources/${seg(sourceId)}/policy`)
  return parsePolicy(isObj(raw) ? raw.policy : undefined, sourceId)
}

export async function putPolicy(sourceId: string, body: PolicyUpdateInput): Promise<ExtractionPolicy> {
  const raw = await hubClient.request<unknown>('PUT', `/api/v1/sources/${seg(sourceId)}/policy`, { body })
  return parsePolicy(isObj(raw) ? raw.policy : undefined, sourceId)
}

export async function listWindows(sourceId?: string): Promise<SourceWindow[]> {
  return parseWindows(await hubClient.get<unknown>('/api/v1/windows', { query: sourceId ? { source: sourceId, limit: 20 } : { limit: 20 } }))
}

export async function listCompletedInbox(limit = 50): Promise<CompletedInboxItem[]> {
  return parseCompletedInbox(await hubClient.get<unknown>('/api/v1/inbox/completed', { query: { limit } }))
}

export async function retryWindow(id: string): Promise<boolean> {
  const raw = await hubClient.post<unknown>(`/api/v1/windows/${seg(id)}/retry`, {})
  return isObj(raw) && raw.ok === true
}

// ── live inbox store (inert without a hub: demo mode stays mock-only) ─────────────────────────────────
/** Fallback reconciler only: the hub pushes `inbox_changed` the moment a candidate / proposal / acceptance is created or decided. */
export const EXTRACTION_POLL_MS = 30_000
const PUSH_DEBOUNCE_MS = 150
const EMPTY_INBOX = (): ExtractionInboxData => ({
  candidates: [],
  proposals: [],
  acceptances: [],
  confirmations: [],
  draftingAcceptances: [],
  inProgressTasks: [],
  waitingHumanLease: [],
})

export interface LiveExtractionInbox {
  data: ExtractionInboxData
  loading: boolean
  /** True once at least one fetch for the active hub has succeeded. */
  hydrated: boolean
  error: ApiError | null
  refresh(): Promise<void>
  count: number
}

interface ExtSnapshot { data: ExtractionInboxData; loading: boolean; hydrated: boolean; hubKey: string; error: ApiError | null }

/** Reuse the previous object for every row that did not change, so unchanged cards are not re-rendered by a refetch. */
function reuseRows<T extends { id: string }>(prev: readonly T[], next: readonly T[]): readonly T[] {
  const byId = new Map(prev.map((x) => [x.id, x]))
  let same = prev.length === next.length
  const out = next.map((n, i) => {
    const p = byId.get(n.id)
    const keep = p !== undefined && JSON.stringify(p) === JSON.stringify(n) ? p : n
    if (same && prev[i] !== keep) same = false
    return keep
  })
  return same ? prev : out
}

/**
 * ONE shared store behind every `useExtractionInbox()` caller (the shell's badge/notifications and the inbox page).
 * Refetches are silent: `loading` is only true for the very first load, and a response that changed nothing keeps the
 * previous snapshot object, so a push or a poll never makes the list flash or re-render.
 */
class ExtractionStore {
  private snap: ExtSnapshot = { data: EMPTY_INBOX(), loading: false, hydrated: false, hubKey: '', error: null }
  private readonly subs = new Set<() => void>()
  private refs = 0
  private key = ''
  private teardown: (() => void) | null = null
  private inflight: Promise<void> | null = null
  private again = false
  private everLoaded = false
  private pushTimer: number | null = null
  private lastAt = 0

  getSnapshot = (): ExtSnapshot => this.snap
  subscribe = (fn: () => void): (() => void) => { this.subs.add(fn); return () => { this.subs.delete(fn) } }
  private set(next: ExtSnapshot): void { this.snap = next; for (const fn of [...this.subs]) fn() }

  /** Optimistically mark a pending acceptance card read in memory so unread indicators clear with 0 ms latency. */
  markAcceptanceReadLocal(id: string, at = Date.now()): void {
    const cur = this.snap.data.acceptances
    let changed = false
    const nextAcc = cur.map((a) => {
      if (a.id !== id) return a
      const nextReadAt = Math.max(a.readAt ?? 0, at)
      if (a.readAt === nextReadAt) return a
      changed = true
      return { ...a, readAt: nextReadAt }
    })
    if (!changed) return
    this.set({ ...this.snap, data: { ...this.snap.data, acceptances: nextAcc } })
  }

  /** Optimistically drop a decided/cancelled acceptance from memory so Inbox badges clear with 0 ms latency. */
  removeAcceptanceLocal(id: string): void {
    const nextAcc = this.snap.data.acceptances.filter((a) => a.id !== id)
    const nextDraft = (this.snap.data.draftingAcceptances ?? []).filter((a) => a.id !== id)
    if (nextAcc.length === this.snap.data.acceptances.length && nextDraft.length === (this.snap.data.draftingAcceptances ?? []).length) return
    this.set({
      ...this.snap,
      data: { ...this.snap.data, acceptances: nextAcc, draftingAcceptances: nextDraft },
    })
  }

  /** Optimistically upsert a pending acceptance card in memory (e.g. after rework reply or retry). */
  upsertAcceptanceLocal(acceptance: Acceptance): void {
    const cur = this.snap.data.acceptances
    const idx = cur.findIndex((a) => a.id === acceptance.id)
    const nextAcc = idx >= 0
      ? cur.map((a, i) => (i === idx ? acceptance : a))
      : [acceptance, ...cur]
    this.set({ ...this.snap, data: { ...this.snap.data, acceptances: nextAcc } })
  }

  /** Start (or re-key) the store for a hub. Returns the release function. */
  acquire(key: string): () => void {
    this.refs++
    if (this.key !== key) { this.stop(); this.key = key; this.start() }
    else if (this.teardown === null) this.start()
    return () => { this.refs--; if (this.refs <= 0) { this.refs = 0; this.stop(); this.key = '' } }
  }

  private start(): void {
    this.everLoaded = false
    this.set({ data: EMPTY_INBOX(), loading: true, hydrated: false, hubKey: this.key, error: null })
    void this.load()
    const poll = window.setInterval(() => { void this.load() }, EXTRACTION_POLL_MS)
    const onVisible = (): void => { if (document.visibilityState !== 'hidden' && Date.now() - this.lastAt > EXTRACTION_POLL_MS / 2) this.schedule() }
    document.addEventListener('visibilitychange', onVisible)
    const stream = clientStream()
    let last = stream.state
    const offPush = stream.subscribeInbox(() => this.schedule())
    const offReset = stream.subscribeReset(() => this.schedule(1_200))
    const offState = stream.onState((st) => {
      if (st === 'live' && last !== 'live' && stream.shouldReconcileRest()) this.schedule(1_200)
      last = st
    })
    this.teardown = () => {
      window.clearInterval(poll)
      document.removeEventListener('visibilitychange', onVisible)
      offPush(); offReset(); offState()
      if (this.pushTimer !== null) { window.clearTimeout(this.pushTimer); this.pushTimer = null }
    }
  }

  private stop(): void {
    this.teardown?.(); this.teardown = null
    this.inflight = null; this.again = false
    this.everLoaded = false
    if (this.snap.data.candidates.length || this.snap.data.proposals.length || this.snap.data.acceptances.length || (this.snap.data.confirmations?.length ?? 0) || this.snap.loading || this.snap.hydrated || this.snap.hubKey !== '' || this.snap.error) this.set({ data: EMPTY_INBOX(), loading: false, hydrated: false, hubKey: '', error: null })
  }

  private schedule(delayMs = PUSH_DEBOUNCE_MS): void {
    if (this.pushTimer !== null) return
    this.pushTimer = window.setTimeout(() => { this.pushTimer = null; void this.load() }, delayMs)
  }

  /** Silent refetch; overlapping requests collapse into one trailing rerun so the newest server state always wins. */
  load = async (): Promise<void> => {
    if (this.key === '') return
    if (this.inflight) { this.again = true; return this.inflight }
    const key = this.key
    const run = (async () => {
      try {
        const next = await listExtractionInbox()
        if (this.key !== key) return
        const prev = this.snap
        const data: ExtractionInboxData = {
          candidates: reuseRows(prev.data.candidates, next.candidates) as Candidate[],
          proposals: reuseRows(prev.data.proposals, next.proposals) as Proposal[],
          acceptances: reuseRows(prev.data.acceptances, next.acceptances) as Acceptance[],
          confirmations: reuseRows(prev.data.confirmations ?? [], next.confirmations ?? []) as SessionConfirmation[],
          draftingAcceptances: reuseRows(prev.data.draftingAcceptances ?? [], next.draftingAcceptances ?? []) as Acceptance[],
          inProgressTasks: reuseRows(prev.data.inProgressTasks ?? [], next.inProgressTasks ?? []) as InboxInProgressTaskDto[],
          waitingHumanLease: reuseRows(prev.data.waitingHumanLease ?? [], next.waitingHumanLease ?? []) as InboxWaitingLeaseDto[],
        }
        const unchanged =
          data.candidates === prev.data.candidates
          && data.proposals === prev.data.proposals
          && data.acceptances === prev.data.acceptances
          && data.confirmations === (prev.data.confirmations ?? [])
          && data.draftingAcceptances === (prev.data.draftingAcceptances ?? [])
          && data.inProgressTasks === (prev.data.inProgressTasks ?? [])
          && data.waitingHumanLease === (prev.data.waitingHumanLease ?? [])
        this.everLoaded = true; this.lastAt = Date.now()
        if (!unchanged || prev.loading || !prev.hydrated || prev.hubKey !== key || prev.error) this.set({ data: unchanged ? prev.data : data, loading: false, hydrated: true, hubKey: key, error: null })
      } catch (e) {
        if (this.key !== key) return
        const err = isApiError(e) ? e : new ApiError('E_NETWORK', 'hub unreachable')
        // a failed background refresh keeps what is on screen; the error is only surfaced when there is nothing to show yet
        if (!this.everLoaded || this.snap.error?.code !== err.code) this.set({ ...this.snap, loading: false, hydrated: this.everLoaded, hubKey: key, error: err })
      }
    })()
    this.inflight = run
    await run
    this.inflight = null
    if (this.again) { this.again = false; await this.load() }
  }
}

const extractionStore = new ExtractionStore()

/** Number of items waiting on the user in the extraction pipeline (shell badge + notifications use this too). */
export function useExtractionInbox(): LiveExtractionInbox {
  const hub = useHub()
  const key = hub ? `${hub.url}\u0000${hub.token}` : ''
  useEffect(() => (key ? extractionStore.acquire(key) : undefined), [key])
  const snap = useSyncExternalStore(extractionStore.subscribe, extractionStore.getSnapshot)
  const refresh = useCallback(() => extractionStore.load(), [])
  const live = key !== ''
  const sameHub = live && snap.hubKey === key
  const data = sameHub ? snap.data : EMPTY_INBOX()
  return {
    data,
    loading: live ? (sameHub ? snap.loading : true) : false,
    hydrated: sameHub ? snap.hydrated : false,
    error: sameHub ? snap.error : null,
    refresh,
    count: sameHub ? extractionPendingCount(snap.data) : 0,
  }
}

// ── completed inbox archive store (inert without a hub) ────────────────────────────────────────────────
const EMPTY_COMPLETED: CompletedInboxItem[] = []

export interface LiveCompletedInbox {
  items: CompletedInboxItem[]
  loading: boolean
  error: ApiError | null
  refresh(): Promise<void>
}

interface CompletedSnapshot { items: CompletedInboxItem[]; loading: boolean; error: ApiError | null }

class CompletedInboxStore {
  private snap: CompletedSnapshot = { items: EMPTY_COMPLETED, loading: false, error: null }
  private readonly subs = new Set<() => void>()
  private refs = 0
  private key = ''
  private teardown: (() => void) | null = null
  private inflight: Promise<void> | null = null
  private again = false
  private everLoaded = false
  private pushTimer: number | null = null
  private lastAt = 0

  getSnapshot = (): CompletedSnapshot => this.snap
  subscribe = (fn: () => void): (() => void) => { this.subs.add(fn); return () => { this.subs.delete(fn) } }
  private set(next: CompletedSnapshot): void { this.snap = next; for (const fn of [...this.subs]) fn() }

  /** Optimistically record a decided acceptance with 0ms latency so Chat & Inbox Completed stay instantaneously synced. */
  upsertAcceptanceLocal(acceptance: Acceptance, decidedAt = Date.now()): void {
    const entry: CompletedInboxItem = { kind: 'acceptance', id: acceptance.id, decidedAt, acceptance }
    const cur = this.snap.items
    const idx = cur.findIndex((item) => item.kind === 'acceptance' && item.id === acceptance.id)
    const nextItems = idx >= 0
      ? cur.map((item, i) => (i === idx ? entry : item))
      : [entry, ...cur]
    this.set({ ...this.snap, items: nextItems })
  }

  /** Optimistically drop a reopened acceptance from the Completed archive with 0ms latency. */
  removeAcceptanceLocal(id: string): void {
    const nextItems = this.snap.items.filter((item) => !(item.kind === 'acceptance' && item.id === id))
    if (nextItems.length === this.snap.items.length) return
    this.set({ ...this.snap, items: nextItems })
  }

  acquire(key: string): () => void {
    this.refs++
    if (this.key !== key) { this.stop(); this.key = key; this.start() }
    else if (this.teardown === null) this.start()
    return () => { this.refs--; if (this.refs <= 0) { this.refs = 0; this.stop(); this.key = '' } }
  }

  private start(): void {
    this.everLoaded = false
    this.set({ items: EMPTY_COMPLETED, loading: true, error: null })
    void this.load()
    const onVisible = (): void => { if (document.visibilityState !== 'hidden' && Date.now() - this.lastAt > EXTRACTION_POLL_MS) this.schedule() }
    document.addEventListener('visibilitychange', onVisible)
    const stream = clientStream()
    let last = stream.state
    const offPush = stream.subscribeInbox(() => this.schedule())
    const offReset = stream.subscribeReset(() => this.schedule(1_800))
    const offState = stream.onState((st) => {
      if (st === 'live' && last !== 'live' && stream.shouldReconcileRest()) this.schedule(1_800)
      last = st
    })
    this.teardown = () => {
      document.removeEventListener('visibilitychange', onVisible)
      offPush(); offReset(); offState()
      if (this.pushTimer !== null) { window.clearTimeout(this.pushTimer); this.pushTimer = null }
    }
  }

  private stop(): void {
    this.teardown?.(); this.teardown = null
    this.inflight = null; this.again = false
    if (this.snap.items.length || this.snap.loading || this.snap.error) this.set({ items: EMPTY_COMPLETED, loading: false, error: null })
  }

  private schedule(delayMs = PUSH_DEBOUNCE_MS): void {
    if (this.pushTimer !== null) return
    this.pushTimer = window.setTimeout(() => { this.pushTimer = null; void this.load() }, delayMs)
  }

  load = async (): Promise<void> => {
    if (this.key === '') return
    if (this.inflight) { this.again = true; return this.inflight }
    const key = this.key
    const run = (async () => {
      try {
        const next = await listCompletedInbox(50)
        if (this.key !== key) return
        const prev = this.snap
        const byKey = new Map(prev.items.map((x) => [`${x.kind}:${x.id}`, x]))
        let same = prev.items.length === next.length
        const kept = next.map((n, i) => {
          const p = byKey.get(`${n.kind}:${n.id}`)
          const row = p !== undefined && JSON.stringify(p) === JSON.stringify(n) ? p : n
          if (same && prev.items[i] !== row) same = false
          return row
        })
        this.everLoaded = true; this.lastAt = Date.now()
        if (!same || prev.loading || prev.error) this.set({ items: same ? prev.items : kept, loading: false, error: null })
      } catch (e) {
        if (this.key !== key) return
        const err = isApiError(e) ? e : new ApiError('E_NETWORK', 'hub unreachable')
        if (!this.everLoaded || this.snap.error?.code !== err.code) this.set({ ...this.snap, loading: false, error: err })
      }
    })()
    this.inflight = run
    await run
    this.inflight = null
    if (this.again) { this.again = false; await this.load() }
  }
}

const completedInboxStore = new CompletedInboxStore()

/** Flat completed archive for the Inbox "已完成" tab (acceptances + agent-initiated proposals/confirmations only). */
export function useCompletedInbox(): LiveCompletedInbox {
  const hub = useHub()
  const key = hub ? `${hub.url}\u0000${hub.token}` : ''
  useEffect(() => (key ? completedInboxStore.acquire(key) : undefined), [key])
  const snap = useSyncExternalStore(completedInboxStore.subscribe, completedInboxStore.getSnapshot)
  const refresh = useCallback(() => completedInboxStore.load(), [])
  const live = key !== ''
  return {
    items: live ? snap.items : EMPTY_COMPLETED,
    loading: live ? snap.loading : false,
    error: live ? snap.error : null,
    refresh,
  }
}

/**
 * Lazy on-demand cache for older historical acceptance cards referenced in Chat transcripts that
 * have aged out of both the pending inbox (`extractionStore`) and the top-50 completed archive
 * (`completedInboxStore`). Keeps status strictly aligned with server truth & SSE `inbox_changed`.
 */
class ResolvedAcceptanceStore {
  private map = new Map<string, Acceptance | null>()
  private readonly inflight = new Set<string>()
  private readonly subs = new Set<() => void>()
  private hubKey = ''
  private offInbox: (() => void) | null = null
  private ver = 0

  getVersion = (): number => this.ver
  subscribe = (fn: () => void): (() => void) => { this.subs.add(fn); return () => { this.subs.delete(fn) } }
  private emit(): void { this.ver++; for (const fn of [...this.subs]) fn() }

  ensureHub(key: string): void {
    if (this.hubKey === key) return
    this.hubKey = key
    this.map.clear()
    this.inflight.clear()
    this.offInbox?.()
    this.offInbox = null
    if (key) {
      const stream = clientStream()
      this.offInbox = stream.subscribeInbox(() => {
        if (this.map.size === 0) return
        // Re-verify any previously looked-up historical cards when inbox changes on another surface/device.
        const ids = [...this.map.keys()]
        for (const id of ids) {
          this.map.delete(id)
          void this.fetch(key, id)
        }
      })
    }
    this.emit()
  }

  get(id: string): Acceptance | null | undefined {
    return this.map.get(id)
  }

  setLocal(acceptance: Acceptance): void {
    this.map.set(acceptance.id, acceptance)
    this.emit()
  }

  invalidate(id: string): void {
    if (!this.map.has(id)) return
    this.map.delete(id)
    this.emit()
  }

  fetch(key: string, id: string): Promise<void> {
    if (!key || !id || this.map.has(id) || this.inflight.has(id)) return Promise.resolve()
    this.inflight.add(id)
    return getAcceptance(id)
      .then((acc) => {
        if (this.hubKey !== key) return
        this.map.set(id, acc)
        this.emit()
      })
      .catch((e) => {
        if (this.hubKey !== key) return
        if (isApiError(e) && e.code === 'E_NOT_FOUND') {
          this.map.set(id, null)
          this.emit()
        }
      })
      .finally(() => {
        this.inflight.delete(id)
      })
  }
}

const resolvedAcceptanceStore = new ResolvedAcceptanceStore()

/**
 * Look up an acceptance card across live pending (`extractionStore`), drafting, completed archive
 * (`completedInboxStore`), and lazily via `GET /api/v1/acceptances/:id` for older historical rows.
 * Guarantees 100% live bidirectional sync between Chat and Inbox.
 */
export function useResolvedAcceptance(
  acceptanceId: string | undefined,
  opts?: {
    acceptances?: readonly Acceptance[]
    draftingAcceptances?: readonly Acceptance[]
    completedAcceptances?: readonly Acceptance[]
    enabled?: boolean
  },
): Acceptance | null | undefined {
  const hub = useHub()
  const key = hub ? `${hub.url}\u0000${hub.token}` : ''
  const live = opts?.enabled !== false && key !== ''
  useSyncExternalStore(resolvedAcceptanceStore.subscribe, resolvedAcceptanceStore.getVersion)

  const fromPending = acceptanceId
    ? (opts?.acceptances?.find((a) => a.id === acceptanceId) ?? opts?.draftingAcceptances?.find((a) => a.id === acceptanceId))
    : undefined
  const fromCompleted = !fromPending && acceptanceId
    ? opts?.completedAcceptances?.find((a) => a.id === acceptanceId)
    : undefined
  const cached = !fromPending && !fromCompleted && live && acceptanceId
    ? resolvedAcceptanceStore.get(acceptanceId)
    : undefined

  useEffect(() => {
    if (!live) return
    resolvedAcceptanceStore.ensureHub(key)
    if (acceptanceId && !fromPending && !fromCompleted && resolvedAcceptanceStore.get(acceptanceId) === undefined) {
      void resolvedAcceptanceStore.fetch(key, acceptanceId)
    }
  }, [live, key, acceptanceId, fromPending, fromCompleted])

  return fromPending ?? fromCompleted ?? cached
}

/** Test-only / helper getter to inspect completed inbox items synchronously in unit tests. */
export function getCompletedInboxSnapshotForTest(): readonly CompletedInboxItem[] {
  return completedInboxStore.getSnapshot().items
}
