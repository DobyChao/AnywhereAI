/**
 * Orca-style Work Run / Tool Row / Subagent Group renderer.
 *
 * Key upgrades:
 *  - Multi-step work runs (`WorkRunGroup`) collapse by default into ONE clean Orca card:
 *      • While running: live-streams the latest active tool call (semantic icon pill + shimmer action + target chip + step counter).
 *      • Once completed: displays a concise, smartly synthesized total headline + step count + elapsed time + aggregate diff pill.
 *  - Full deep-linkage to the unified Orca Right Workbench (`SidebarLinks`):
 *      • Subagent rows & `collab.wait` entries jump straight to that subagent's lane in the sidebar.
 *      • Diff stat pills & `TurnDiffRollup` jump straight to the Changes tab on that file.
 *      • File path chips open the live file from device in the Files tab.
 *      • Shell tools offer 1-click Terminal tab launch; web URLs open in the Browser tab.
 *  - Every row and group is `React.memo`-isolated on Copy-on-Write `TNode` references from `TranscriptFolder`.
 */
import { Fragment, createContext, memo, useContext, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react'
import { AlertCircle, Brain, Check, CircleHelp, Copy, ExternalLink, FilePen, Layers, ListChecks, PanelRightOpen, TerminalSquare, Wrench } from 'lucide-react'
import { Bot, FileText, Globe, Search, Terminal } from '../../ui/icons'
import { StateDot, TerminalBlock, ReadBlock, DiffBlock, JsonTree } from '@deepseek-ai/dsh-client-ui-primitives'
import { copyText } from '../../lib/clipboard'
import { OrcaDisclosureRow } from './OrcaDisclosureRow'
import {
  countGroupActions,
  subagentCallOf,
  parseAgentStates,
  countSubagentStatuses,
  extractSubagentIdsFromOutput,
  formatAgentName,
  type SubagentRunStatus,
} from '../../../../packages/protocol/src/tool-semantics.ts'
import { toolArgsOf, toolField, toolPartialField, toolHasArgs, toolSemantic, toolDiffs, toolTodos, type AgentGroupNode, type ToolNode, type TNode } from '../../lib/agentEvents'
import { toolFilePaths, type FileOpenRequest } from '../inspector/model'
import { useT } from '../../lib/i18n'
import { cx } from '../../ui'
import { isQuestionTool, questionToolDetails } from '../chat/questionPresentation'
import { buildTurnDiffRollup, cachedToolDiffStats, isToolCallFailed, summarizeWorkRunOutcome } from '../chat/engine/toolEngine'
import { TurnDiffRollup } from '../chat/TurnDiffRollup'
import { extractAcceptanceRef, extractDispatchedSessionRef } from '../chat/wikilinks'
import { Rich } from './OrcaRichText'
import { ProjectReceiptRow, ProjectTranscriptContext, parseProjectToolReceipt } from './projectReceipts'

/** threadId -> display name of that sub-agent (derived from the folded agent groups), so a `collab.wait` row can name them. */
export const SubagentNames = createContext<ReadonlyMap<string, string>>(new Map())

/** parentToolCallId -> child subagent id (derived from folded `AgentGroupNode.parentCallId`), so spawn tool rows jump directly to their child lane. */
export const SubagentToolLinks = createContext<ReadonlyMap<string, string>>(new Map())

function subagentCallForTool(n: ToolNode) {
  return subagentCallOf(n.name, n.input) ?? (n.rawTool ? subagentCallOf(n.rawTool, n.input) : undefined)
}

export interface SidebarLinks {
  onOpenFile?: (target: FileOpenRequest) => void
  onOpenSubagent?: (id: string) => void
  onOpenDiff?: (path?: string) => void
  onOpenTerminal?: () => void
  onOpenUrl?: (url: string) => void
  onOpenWorkSession?: (sessionId: string) => void
  onOpenAcceptance?: (acceptanceId?: string) => void
}

export type ProcNode = Extract<TNode, { k: 'thought' | 'tool' | 'plan' | 'agent' }>
type WorkStepNode = Extract<ProcNode, { k: 'thought' | 'tool' | 'plan' }>

const toolIcon = { read: FileText, edit: FilePen, run: Terminal, search: Search, web: Globe, other: Wrench } as const
const secs = (a: number, b?: number) => Math.max(1, Math.round(((b ?? Date.now()) - a) / 1000))
const HTTP_URL = /^https?:\/\/\S+$/i

type IconTone = 'shell' | 'read' | 'edit' | 'web' | 'mcp' | 'plan' | 'agent' | 'thought' | 'running' | 'error' | 'other'

function IconPill({ tone, children }: { tone: IconTone; children: ReactNode }) {
  return <span className={cx('orca-icon-pill', `is-${tone}`)} aria-hidden>{children}</span>
}

function toolTone(category: string, kind: string, running: boolean, failed: boolean): IconTone {
  if (running) return 'running'
  if (failed) return 'error'
  if (category === 'mcp') return 'mcp'
  if (category === 'subagent') return 'agent'
  if (category === 'todo' || category === 'plan') return 'plan'
  if (category === 'edit' || category === 'write' || kind === 'edit') return 'edit'
  if (category === 'read' || category === 'glob' || category === 'list' || category === 'search' || kind === 'read' || kind === 'search') return 'read'
  if (category === 'web_search' || category === 'web_fetch' || kind === 'web') return 'web'
  if (category === 'shell' || kind === 'run') return 'shell'
  return 'other'
}

function sameNodeArray(a: readonly TNode[], b: readonly TNode[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

function sameLinks(a: SidebarLinks, b: SidebarLinks): boolean {
  return (
    a.onOpenFile === b.onOpenFile &&
    a.onOpenSubagent === b.onOpenSubagent &&
    a.onOpenDiff === b.onOpenDiff &&
    a.onOpenTerminal === b.onOpenTerminal &&
    a.onOpenUrl === b.onOpenUrl &&
    a.onOpenWorkSession === b.onOpenWorkSession &&
    a.onOpenAcceptance === b.onOpenAcceptance
  )
}

function useToolLabels() {
  const t = useT()
  return useMemo(() => ({
    copy: t('cx.copy'), copied: t('cx.copied'), codeLabel: t('cx.tool.code'), wrapLabel: t('cx.tool.wrap'), unwrapLabel: t('cx.tool.unwrap'),
    collapse: t('cx.fold.less'), collapseAria: t('cx.fold.less'), expand: (n: number) => t('cx.tool.moreLines', { n }), expandAria: (n: number) => t('cx.tool.moreLines', { n }),
    commandLine: (n: number) => t('cx.tool.commandLine', { n }), signal: (signal: string) => signal, exitCode: (n: number) => t('cx.tool.exitCode', { n }),
    noExitCode: t('cx.tool.stopped'), running: t('cx.agent.running'), failed: t('cx.agent.failed'), done: t('cx.agent.done'), noOutput: t('cx.tool.noOutput'),
    window: (shown: number, total: number) => t('cx.tool.lines', { shown, total }),
  }), [t])
}

function InlineCopyButton({ text, label, copiedLabel, testId }: { text: string; label: string; copiedLabel: string; testId?: string }) {
  const [copied, setCopied] = useState(false)
  const timerRef = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(timerRef.current), [])
  return (
    <button
      type="button"
      className={cx('cx-tool-copy-btn', copied && 'is-copied')}
      data-testid={testId}
      aria-label={copied ? copiedLabel : label}
      title={copied ? copiedLabel : label}
      onClick={(e) => {
        e.stopPropagation()
        void copyText(text).then((ok) => {
          if (!ok) return
          setCopied(true)
          window.clearTimeout(timerRef.current)
          timerRef.current = window.setTimeout(() => setCopied(false), 1600)
        })
      }}
    >
      {copied ? <Check size={12} aria-hidden /> : <Copy size={12} aria-hidden />}
      <span>{copied ? copiedLabel : label}</span>
    </button>
  )
}

function CopyablePre({ text, className, ariaLabel, copyLabel, copiedLabel }: { text: string; className?: string; ariaLabel?: string; copyLabel: string; copiedLabel: string }) {
  return (
    <div className="cx-out-wrap">
      <div className="cx-out-actions">
        <InlineCopyButton text={text} label={copyLabel} copiedLabel={copiedLabel} testId="tool-pre-copy" />
      </div>
      <pre className={cx('cx-out', className)} tabIndex={0} aria-label={ariaLabel}>{text}</pre>
    </div>
  )
}

export function UnknownRow({ name, anchorKey, groupIndex }: { name: string; anchorKey?: string; groupIndex?: number }) {
  const t = useT()
  return <div className="chat-line faint cx-unknown" role="status" data-orca-key={anchorKey} data-orca-gidx={groupIndex}><AlertCircle size={14} aria-hidden />{t('cx.unknown', { name })}</div>
}

export function toolTitle(n: ToolNode, t: ReturnType<typeof useT>): string {
  if (n.name === 'subagent.spawn') return n.status === 'running' ? t('cx.tool.subagent.spawnRunning') : t('cx.tool.subagent.spawnDone')
  if (n.kind === 'other' && n.title) return n.title
  if (n.name.startsWith('collab.')) {
    const action = n.name.slice('collab.'.length)
    if (action === 'wait') {
      const args = toolArgsOf(n)
      const recv = args.args && typeof args.args === 'object' ? (args.args as { receivers?: unknown }).receivers : undefined
      const empty = Array.isArray(recv) && recv.length === 0
      if (empty) return t('cx.tool.collab.waitEmpty')
      return n.status === 'running' ? t('cx.tool.collab.waiting') : t('cx.tool.collab.waited')
    }
    if (action === 'spawnAgent' || action === 'spawn_agent') return t('cx.tool.collab.spawn')
    return t('cx.tool.collab.other')
  }
  if (n.status === 'failed') return t('cx.tool.failed')
  if (n.status === 'stopped') return t('cx.tool.stopped')
  const running = n.status === 'running'
  const sem = toolSemantic(n)
  if (sem.category === 'shell' && sem.intent && sem.intent !== 'run' && sem.intent !== 'other') {
    return t(running ? `cx.tool.intent.running.${sem.intent}` : `cx.tool.intent.${sem.intent}`)
  }
  if (sem.category === 'mcp' && sem.mcp) {
    return t(running ? 'cx.tool.cat.running.mcp' : 'cx.tool.cat.mcp', { server: sem.mcp.server })
  }
  if (['write', 'glob', 'list', 'web_search', 'todo', 'subagent', 'notebook', 'plan'].includes(sem.category)) {
    return t(running ? `cx.tool.cat.running.${sem.category}` : `cx.tool.cat.${sem.category}`)
  }
  const k = sem.category === 'other' ? n.kind : sem.kind
  return t(running ? 'cx.tool.running.' + k : 'cx.tool.completed.' + k)
}

/** Extract concise target chip text for live latest-tool preview in WorkRunGroup. */
function toolPreviewTarget(n: ToolNode): string | undefined {
  const sem = toolSemantic(n)
  const kind = sem.category === 'other' ? n.kind : sem.kind
  const field = (...keys: string[]) => toolField(n, ...keys) ?? toolPartialField(n, ...keys)
  if (kind === 'run') return sem.command ?? field('command', 'cmd') ?? n.title
  if (kind === 'read' || kind === 'edit' || kind === 'search') return sem.target ?? field('path', 'file_path') ?? n.title
  if (sem.category === 'web_search' || sem.category === 'web_fetch') return sem.target
  if (sem.category === 'mcp') return sem.mcp?.tool ?? sem.target
  if (sem.category === 'subagent') return sem.target
  return n.title
}

function subagentTitle(
  call: { action: string; receivers: string[] },
  states: ReadonlyArray<{ id: string; status: SubagentRunStatus }>,
  status: string,
  t: ReturnType<typeof useT>,
): string {
  const running = status === 'running'
  const n = call.receivers.length > 0 ? call.receivers.length : states.length
  const key = `cx.agent.call.${call.action}${running ? '' : '.done'}`
  return call.action === 'wait' && running && n === 0 ? t('cx.agent.call.waitAny') : t(key, { n })
}

function subagentLabel(id: string, names: ReadonlyMap<string, string>): string {
  return names.get(id) ?? `${id.slice(0, 8)}…`
}

function subagentWaitSummary(
  call: { action: string; receivers: string[] },
  states: ReadonlyArray<{ id: string; status: SubagentRunStatus; message?: string }>,
  names: ReadonlyMap<string, string>,
  t: ReturnType<typeof useT>,
): string | undefined {
  const ids = call.receivers.length > 0 ? call.receivers : states.map((s) => s.id)
  if (ids.length === 0) return undefined
  const label = (id: string): string => names.get(id) ?? id.slice(0, 8)
  const listed = ids.slice(0, 3).map(label).join(' · ') + (ids.length > 3 ? ` +${ids.length - 3}` : '')
  const by = new Map<string, SubagentRunStatus>()
  for (const s of states) by.set(s.id, s.status)
  const c = { running: 0, done: 0, failed: 0, stopped: 0 }
  for (const id of ids) c[by.get(id) ?? 'running']++
  const parts = (['running', 'done', 'failed', 'stopped'] as const)
    .filter((k) => c[k] > 0)
    .map((k) => t(`cx.agent.count.${k}`, { n: c[k] }))
  return `${listed}${parts.length ? ' — ' + parts.join(' · ') : ''}`
}

export function ToolDetails({ n, onOpenFile, onOpenSubagent }: { n: ToolNode } & SidebarLinks) {
  const t = useT()
  const labels = useToolLabels()
  const subNames = useContext(SubagentNames)
  const subToolLinks = useContext(SubagentToolLinks)
  const filePaths = useMemo(() => toolFilePaths(n.input, n.locations), [n.input, n.locations])

  if (isQuestionTool(n.name)) {
    return (
      <div className="cx-question-record">
        {questionToolDetails(n.input).map((q, i) => (
          <div key={i}>
            <p>{q.text}</p>
            {q.options.length > 0 && <ul>{q.options.map((o, j) => <li key={j}>{o}</li>)}</ul>}
          </div>
        ))}
        <span className="faint">{n.status === 'running' ? t('cx.question.waiting') : t('cx.question.completed')}</span>
      </div>
    )
  }

  const view = toolArgsOf(n)
  const field = (...keys: string[]) => toolField(n, ...keys)
  const partial = n.inputPartial === true && !!view.raw
  const sem0 = toolSemantic(n)
  const subCall = subagentCallForTool(n)

  if (subCall !== undefined) {
    const states = subCall.action === 'wait' ? parseAgentStates(n.output) : []
    const byId = new Map(states.map((st) => [st.id, st]))
    const outputIds = extractSubagentIdsFromOutput(n.output)
    const linkedSubId = subToolLinks.get(n.id)
    const ids = [...new Set([
      ...(linkedSubId ? [linkedSubId] : []),
      ...subCall.receivers,
      ...states.map((st) => st.id),
      ...outputIds,
    ])]
    if (ids.length === 0 && subCall.action === 'spawn') ids.push(n.id)
    const fallbackStatus: SubagentRunStatus = n.status === 'running' ? 'running' : n.status === 'failed' ? 'failed' : n.status === 'stopped' ? 'stopped' : 'done'
    const roleLabel = subCall.role ? (formatAgentName(subCall.role) ?? subCall.role) : undefined
    const trimmedOut = n.output?.trim()
    const isEmptyWaitJson = subCall.action === 'wait' && (trimmedOut === '{}' || trimmedOut === '[]')
    const plain = trimmedOut && subCall.action !== 'wait' && !/^\s*[\[{]/.test(trimmedOut) ? trimmedOut : undefined
    const rawStructuredOut = ids.length === 0 && trimmedOut && !plain && !isEmptyWaitJson ? trimmedOut : undefined
    return (
      <div className="cx-subcall">
        {subCall.prompt && <p className="cx-subcall-prompt">{subCall.prompt}</p>}
        {ids.map((id) => {
          const st = byId.get(id)
          const effectiveStatus = st?.status ?? fallbackStatus
          const label = subNames.get(id) ?? (id === ids[0] && roleLabel ? roleLabel : subagentLabel(id, subNames))
          return (
            <div key={id} className="cx-subcall-state">
              <StateDot state={effectiveStatus === 'done' ? 'done' : effectiveStatus === 'failed' ? 'error' : effectiveStatus === 'running' ? 'ongoing' : 'idle'} />
              {onOpenSubagent ? (
                <button
                  type="button"
                  className="orca-sub-jump-link"
                  data-testid="tool-subagent-detail-open"
                  data-subagent-id={id}
                  title={t('cx.agent.openInSidebar')}
                  onClick={() => onOpenSubagent(id)}
                >
                  <span>{label}</span>
                  <PanelRightOpen size={11} aria-hidden />
                </button>
              ) : (
                <span>{label}</span>
              )}
              <span className="faint">{effectiveStatus === 'running' ? t('cx.agent.call.running') : t(`cx.agent.${effectiveStatus}`)}</span>
              {st?.message && <span className="faint clamp-1">{st.message}</span>}
            </div>
          )
        })}
        {plain && <p className="cx-subcall-result">{plain}</p>}
        {rawStructuredOut && <CopyablePre text={rawStructuredOut} copyLabel={t('cx.tool.copyOutput')} copiedLabel={t('cx.copied')} />}
        {ids.length === 0 && !subCall.prompt && !plain && !rawStructuredOut && <p className="cx-inspector-note">{t('cx.subcall.none')}</p>}
      </div>
    )
  }

  if (sem0.category === 'shell' || (sem0.category === 'other' && n.kind === 'run')) {
    const partialCmd = partial ? toolPartialField(n, 'command', 'cmd') : undefined
    const partialCwd = partial ? toolPartialField(n, 'cwd', 'workdir') : undefined
    const command = sem0.command ?? field('command', 'cmd') ?? partialCmd ?? n.title ?? (partial ? view.raw : undefined) ?? n.name
    return (
      <>
        <div className="cx-term-copy-bar">
          <InlineCopyButton
            text={command}
            label={t('cx.tool.copyCommand')}
            copiedLabel={t('cx.copied')}
            testId="tool-copy-command"
          />
          {n.output ? (
            <InlineCopyButton
              text={n.output}
              label={t('cx.tool.copyOutput')}
              copiedLabel={t('cx.copied')}
              testId="tool-copy-output"
            />
          ) : null}
        </div>
        <TerminalBlock
          command={command}
          cwd={field('cwd', 'workdir') ?? partialCwd}
          output={n.output}
          copyText={n.output ? undefined : command}
          exitCode={n.exitCode}
          running={n.status === 'running'}
          runStateDot={false}
          labels={labels}
        />
        {n.outputTruncated && (
          <p className="orca-trunc-banner">
            Output bounded for stability{n.outputBytes ? ` (${Math.round(n.outputBytes / 1024)} KiB total)` : ''}
          </p>
        )}
      </>
    )
  }

  const diffs = toolDiffs(n).map((f) => ({ ...f, oldText: f.oldText ?? null }))
  const todos = toolTodos(n)
  if (todos.length > 0) {
    return (
      <ol className="chat-steps-list">
        {todos.map((e, i) => (
          <li key={i} className={cx('chat-step', `chat-step-${e.status}`)}>
            <StateDot state={e.status === 'done' ? 'done' : e.status === 'running' ? 'ongoing' : 'idle'} appearance="step" />
            <span>{e.text}</span>
          </li>
        ))}
      </ol>
    )
  }

  return (
    <>
      {onOpenFile && filePaths.length > 0 && (
        <div className="cx-tool-paths">
          {filePaths.map((path) => (
            <button
              key={path}
              type="button"
              className="cx-path-link"
              title={path}
              onClick={() => onOpenFile({ path, text: n.output, eof: n.status !== 'running' })}
            >
              {path}
            </button>
          ))}
        </div>
      )}
      {(sem0.category === 'read' || (sem0.category === 'other' && n.kind === 'read')) && n.output ? (
        <ReadBlock
          label={field('path', 'file_path') ?? n.title}
          lines={n.output.split('\n').map((text, i) => ({ number: i + 1, text }))}
          totalLines={n.output.split('\n').length}
          labels={labels}
        />
      ) : (
        <>
          {partial ? <pre className="cx-out cx-args-live" tabIndex={0} aria-label={t('cx.tool.argsStreaming')}>{view.raw}</pre> : null}
          {!partial && view.args && !diffs.length ? (
            <JsonTree
              data={view.args}
              label={t('cx.tool.input')}
              copyable={true}
              labels={{
                copyValue: t('cx.copy'), copyJson: t('cx.copy'), copyPath: t('cx.copy'),
                copyPrettyJson: t('cx.copy'), copyCompactJson: t('cx.copy'), copied: t('cx.copied'),
                copyFailed: t('cx.tool.copyFailed'), collapseNode: t('cx.fold.less'), expandNode: t('cx.tool.expand'),
                copyButtonTitle: (action) => action,
              }}
            />
          ) : null}
          {!partial && !view.args && view.raw ? (
            <CopyablePre text={view.raw} copyLabel={t('cx.tool.copyArgs')} copiedLabel={t('cx.copied')} />
          ) : null}
          {n.output && (
            <CopyablePre text={n.output} copyLabel={t('cx.tool.copyOutput')} copiedLabel={t('cx.copied')} />
          )}
          {n.name.startsWith('collab.wait') && (n.output === '{}' || n.output === '') && !partial ? (
            <p className="cx-inspector-note">{t('cx.tool.collab.empty')}</p>
          ) : null}
        </>
      )}
      {n.outputTruncated && (
        <p className="orca-trunc-banner cx-trunc-note">
          Output bounded for stability{n.outputBytes ? ` (${Math.round(n.outputBytes / 1024)} KiB total)` : ''}
        </p>
      )}
      {diffs.length ? <DiffBlock diffs={diffs} labels={labels} /> : null}
    </>
  )
}

export const ToolRow = memo(function ToolRow({
  n,
  onOpenFile,
  onOpenSubagent,
  onOpenDiff,
  onOpenTerminal,
  onOpenUrl,
  onOpenWorkSession,
  onOpenAcceptance,
}: { n: ToolNode } & SidebarLinks) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const sem = useMemo(() => toolSemantic(n), [n.name, n.input, n.kind, n.locations, n.server])
  const dispatchedRef = useMemo(
    () => extractDispatchedSessionRef(n.rawTool || n.name, n.input, n.output),
    [n.rawTool, n.name, n.input, n.output],
  )
  const acceptanceRef = useMemo(
    () => extractAcceptanceRef(n.rawTool || n.name, n.input, n.output),
    [n.rawTool, n.name, n.input, n.output],
  )
  const Icon = isQuestionTool(n.name)
    ? CircleHelp
    : sem.category === 'todo' || sem.category === 'plan'
      ? ListChecks
      : sem.category === 'subagent'
        ? Bot
        : sem.category === 'glob'
          ? Search
          : toolIcon[sem.category === 'other' ? n.kind : sem.kind]
  const field = (...keys: string[]) => toolField(n, ...keys)
  const kind = sem.category === 'other' ? n.kind : sem.kind
  const command = kind === 'run' ? (sem.command ?? field('command', 'cmd') ?? toolPartialField(n, 'command', 'cmd') ?? n.title) : undefined
  const path = kind === 'read' || kind === 'edit' || kind === 'search'
    ? (sem.target ?? field('path', 'file_path') ?? toolPartialField(n, 'path', 'file_path') ?? n.title)
    : sem.category === 'web_search' || sem.category === 'web_fetch'
      ? sem.target
      : sem.category === 'mcp' && sem.target && sem.target !== sem.mcp?.tool
        ? sem.target
        : undefined
  const filePaths = useMemo(() => toolFilePaths(n.input, n.locations), [n.input, n.locations])
  const clickablePath = path && filePaths.includes(path) ? path : filePaths[0]
  const webUrl = (sem.category === 'web_fetch' || sem.category === 'web_search') && path && HTTP_URL.test(path) ? path : undefined
  const args = toolArgsOf(n)
  const subNames = useContext(SubagentNames)
  const subToolLinks = useContext(SubagentToolLinks)
  const sub = subagentCallForTool(n)
  const subStatuses = useMemo(() => (sub?.action === 'wait' ? parseAgentStates(n.output) : []), [sub?.action, n.output])
  const outputSubIds = useMemo(() => (sub !== undefined ? extractSubagentIdsFromOutput(n.output) : []), [sub, n.output])
  const linkedSubId = subToolLinks.get(n.id)
  const firstSubId = linkedSubId ?? sub?.receivers[0] ?? subStatuses[0]?.id ?? outputSubIds[0] ?? (sub?.action === 'spawn' ? n.id : undefined)
  const subRoleLabel = sub?.role ? (formatAgentName(sub.role) ?? sub.role) : undefined
  const rowDiffs = useMemo(() => toolDiffs(n), [n.diff, n.input, n.inputPartial, n.name])
  const todoList = useMemo(() => toolTodos(n), [n.input, n.inputPartial, n.name])
  const detail = sub !== undefined ? true : !!(n.output || rowDiffs.length || todoList.length || toolHasArgs(n) || (n.inputPartial && !!args.raw) || command)
  const failed = isToolCallFailed(n)
  const totals = useMemo(() => {
    if (failed || n.status === 'stopped' || rowDiffs.length === 0) return null
    const stats = cachedToolDiffStats(n, toolDiffs)
    return stats.added > 0 || stats.removed > 0 ? stats : null
  }, [failed, n, rowDiffs])
  const diffTarget = rowDiffs[0]?.path ?? clickablePath
  const summary = isQuestionTool(n.name)
    ? questionToolDetails(n.input).map((q) => q.text).join(' · ')
    : sub?.action === 'spawn' || sub?.action === 'send'
      ? sub.prompt
      : sub !== undefined
        ? subagentWaitSummary(sub, subStatuses, subNames, t)
        : undefined
  const openFile = clickablePath && onOpenFile
    ? (e: ReactMouseEvent<HTMLButtonElement>) => { e.stopPropagation(); onOpenFile({ path: clickablePath, text: n.output, eof: n.status !== 'running' }) }
    : undefined

  const tone = toolTone(sub !== undefined ? 'subagent' : sem.category, kind, n.status === 'running', failed)

  const hasNativeFrame = !isQuestionTool(n.name) && sub === undefined && (
    sem.category === 'shell' || (sem.category === 'other' && n.kind === 'run')
    || ((sem.category === 'read' || (sem.category === 'other' && n.kind === 'read')) && !!n.output)
    || rowDiffs.length > 0
  )

  return (
    <OrcaDisclosureRow
      className={cx('cx-step', 'orca-tool-step', `is-${tone}`)}
      icon={
        <IconPill tone={tone}>
          {n.status === 'running' ? <StateDot state="ongoing" /> : failed ? <StateDot state="error" /> : <Icon size={13} aria-hidden />}
        </IconPill>
      }
      title={isQuestionTool(n.name) ? t('cx.question.title') : sub !== undefined ? subagentTitle(sub, subStatuses, n.status, t) : toolTitle(n, t)}
      open={open}
      expandable={detail}
      onToggle={() => setOpen((v) => !v)}
      running={n.status === 'running'}
      keepContentWhenOpen
      collapsedContent={
        <>
          {sem.category === 'mcp' && sem.mcp?.tool && <span className="orca-mcp-badge">{sem.mcp.tool}</span>}
          {subRoleLabel && subRoleLabel !== summary && <span className="cx-agent-chip">{subRoleLabel}</span>}
          {summary && <span className="cx-step-title clamp-1">{summary}</span>}
          {todoList.length > 0 && <span className="cx-step-title orca-count-pill clamp-1">{todoList.filter((e) => e.status === 'done').length}/{todoList.length}</span>}
          {sem.category === 'subagent' && !summary && sem.target && sem.target !== subRoleLabel && <span className="cx-step-title clamp-1">{sem.target}</span>}
          {command && <span className="cx-step-title orca-code-pill clamp-1 cx-mono">{command}</span>}
          {webUrl ? (onOpenUrl ? (
            <button
              type="button"
              className="cx-step-title orca-code-pill clamp-1 cx-mono orca-url-link"
              title={webUrl}
              onClick={(e) => { e.stopPropagation(); onOpenUrl(webUrl) }}
            >
              {webUrl}
            </button>
          ) : (
            <a
              href={webUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="cx-step-title orca-code-pill clamp-1 cx-mono orca-url-link"
              title={webUrl}
              onClick={(e) => e.stopPropagation()}
            >
              {webUrl}
            </a>
          )) : path && (openFile
            ? <button type="button" className="cx-step-title orca-code-pill clamp-1 cx-mono cx-path-link" title={path} onClick={openFile}>{path}</button>
            : <span className="cx-step-title orca-code-pill clamp-1 cx-mono">{path}</span>)}
          {!path && clickablePath && openFile && (
            <button type="button" className="cx-step-title orca-code-pill clamp-1 cx-mono cx-path-link" title={clickablePath} onClick={openFile}>{clickablePath}</button>
          )}
          {n.status === 'stopped' && <span className="orca-status-pill is-stopped">{t('cx.tool.stopped')}</span>}
          {totals && (onOpenDiff ? (
            <button
              type="button"
              className="orca-diff-pill is-clickable"
              title={t('cx.tool.viewDiffInSidebar')}
              onClick={(e) => { e.stopPropagation(); onOpenDiff(diffTarget) }}
            >
              <span className="cx-add">+{totals.added}</span>
              <span className="cx-del">−{totals.removed}</span>
            </button>
          ) : (
            <span className="orca-diff-pill">
              <span className="cx-add">+{totals.added}</span>
              <span className="cx-del">−{totals.removed}</span>
            </span>
          ))}
          {dispatchedRef && onOpenWorkSession && (
            <button
              type="button"
              className="orca-inline-pill is-session"
              data-testid="transcript-open-work-session"
              data-session-id={dispatchedRef.sessionId}
              title={dispatchedRef.title || dispatchedRef.agentName || dispatchedRef.sessionId}
              onClick={(e) => { e.stopPropagation(); onOpenWorkSession(dispatchedRef.sessionId) }}
            >
              <span>{t('wb.tx.openWorkSession')}</span>
            </button>
          )}
          {acceptanceRef && onOpenAcceptance && (
            <button
              type="button"
              className="orca-inline-pill is-acceptance"
              data-testid="transcript-open-acceptance"
              data-acceptance-id={acceptanceRef.acceptanceId}
              title={acceptanceRef.title || acceptanceRef.acceptanceId}
              onClick={(e) => { e.stopPropagation(); onOpenAcceptance(acceptanceRef.acceptanceId) }}
            >
              <span>{t('wb.tx.acceptInline')}</span>
            </button>
          )}
          {sub !== undefined && firstSubId && onOpenSubagent && (
            <button
              type="button"
              className="orca-sidebar-jump is-visible"
              data-testid="tool-subagent-open-sidebar"
              data-subagent-id={firstSubId}
              title={t('cx.agent.openInSidebar')}
              aria-label={t('cx.agent.openInSidebar')}
              onClick={(e) => { e.stopPropagation(); onOpenSubagent(firstSubId) }}
            >
              <PanelRightOpen size={12} aria-hidden />
            </button>
          )}
          {command && onOpenTerminal && (
            <button
              type="button"
              className="orca-sidebar-jump"
              title={t('cx.tool.openTerminalInSidebar')}
              aria-label={t('cx.tool.openTerminalInSidebar')}
              onClick={(e) => { e.stopPropagation(); onOpenTerminal() }}
            >
              <TerminalSquare size={12} aria-hidden />
            </button>
          )}
        </>
      }
    >
      {open && (
        <div className={cx('cx-step-body', hasNativeFrame && 'is-framed')}>
          <ToolDetails n={n} onOpenFile={onOpenFile} onOpenSubagent={onOpenSubagent} onOpenDiff={onOpenDiff} onOpenTerminal={onOpenTerminal} onOpenUrl={onOpenUrl} />
        </div>
      )}
    </OrcaDisclosureRow>
  )
}, (a, b) => a.n === b.n && sameLinks(a, b))

export const ThoughtRow = memo(function ThoughtRow({ n }: { n: Extract<TNode, { k: 'thought' }> }) {
  const t = useT()
  const [open, setOpen] = useState(false)
  return (
    <OrcaDisclosureRow
      className="cx-step orca-thought-step"
      icon={<IconPill tone={n.streaming ? 'running' : 'thought'}><Brain size={13} aria-hidden /></IconPill>}
      title={n.streaming ? t('chat.thinking') : t('cx.thought.completed')}
      open={open}
      expandable
      onToggle={() => setOpen((v) => !v)}
      running={n.streaming}
    >
      {open && <div className="cx-thought"><Rich text={n.text} streaming={n.streaming} /></div>}
    </OrcaDisclosureRow>
  )
}, (a, b) => a.n === b.n)

export const PlanRow = memo(function PlanRow({ n }: { n: Extract<TNode, { k: 'plan' }> }) {
  const t = useT()
  const done = n.entries.filter((e) => e.status === 'done').length
  const [open, setOpen] = useState(true)
  return (
    <OrcaDisclosureRow
      className="cx-step orca-plan-step"
      icon={<IconPill tone="plan"><ListChecks size={13} aria-hidden /></IconPill>}
      title={t('cx.plan', { done, total: n.entries.length })}
      open={open}
      expandable
      onToggle={() => setOpen((v) => !v)}
    >
      {open && (
        <ol className="chat-steps-list">
          {n.entries.map((e, i) => (
            <li key={i} className={cx('chat-step', `chat-step-${e.status}`)}>
              <StateDot state={e.status === 'done' ? 'done' : e.status === 'running' ? 'ongoing' : 'idle'} appearance="step" />
              <span>{e.text}</span>
            </li>
          ))}
        </ol>
      )}
    </OrcaDisclosureRow>
  )
}, (a, b) => a.n === b.n)

function SubStatus({ n }: { n: TNode }) {
  const t = useT()
  if (n.k === 'notice') return <div className={cx('cx-notice', n.tone === 'error' && 'is-error')} role="status"><AlertCircle size={14} aria-hidden /><span className="cx-notice-text">{n.tone === 'stopped' ? t('cx.notice.stopped') : n.tone === 'overflow' ? t('cx.notice.overflow') : n.text || t('cx.notice.info')}</span></div>
  if (n.k === 'retry') return <div className="cx-notice" role="status"><AlertCircle size={14} aria-hidden /><span className="cx-notice-text">{t('cx.retry', { n: n.attempt })}{n.reason ? ` ${n.reason}` : ''}</span></div>
  if (n.k === 'input') return <div className={cx('cx-notice', (n.state === 'dropped' || n.state === 'withdrawn') && 'is-error')} role="status"><AlertCircle size={14} aria-hidden /><span className="cx-notice-text">{t(`cx.input.${n.state}`)}{n.reason ? ` ${n.reason}` : ''}</span></div>
  if (n.k === 'compaction') return <div className="cx-divider"><span>{n.status === 'started' ? t('cx.compact.running') : n.status === 'done' ? t('cx.compact.done') : t('cx.compact.failed')}</span></div>
  if (n.k === 'unknown') return <UnknownRow name={n.name} />
  return null
}

function AgentCard({ n, onOpenSubagent }: { n: AgentGroupNode; onOpenSubagent?: (id: string) => void }) {
  const t = useT()
  const childId = n.path[n.path.length - 1] ?? n.id
  const rows: Array<[string, string]> = []
  if (n.model) rows.push([t('cx.agent.card.model'), n.effort ? `${n.model} · ${n.effort}` : n.model])
  else if (n.effort) rows.push([t('cx.agent.card.effort'), n.effort])
  if (n.cwd) rows.push([t('cx.agent.card.cwd'), n.cwd])
  rows.push([t('cx.agent.card.status'), t(`cx.agent.${n.status}`)])
  if (n.toolCount > 0) rows.push([t('cx.agent.card.tools'), String(n.toolCount)])
  const result = n.summary?.trim()
  return (
    <div className="orca-agent-card-wrap">
      <dl className="cx-agent-card" data-status={n.status}>
        <dt>{t('cx.agent.card.task')}</dt><dd className="cx-agent-card-task">{n.name}</dd>
        {rows.map(([k, v]) => [
          <dt key={k + 't'}>{k}</dt>,
          <dd key={k + 'd'} className={k === t('cx.agent.card.cwd') ? 'cx-mono' : undefined}>{v}</dd>,
        ])}
        {result ? [
          <dt key="rt">{t('cx.agent.card.result')}</dt>,
          <dd key="rd" className="cx-agent-card-result">{result.length > 400 ? result.slice(0, 400) + '…' : result}</dd>,
        ] : null}
      </dl>
      {onOpenSubagent && (
        <button
          type="button"
          className="orca-agent-sidebar-btn"
          onClick={() => onOpenSubagent(childId)}
        >
          <PanelRightOpen size={13} aria-hidden />
          <span>{t('cx.agent.openInSidebar')}</span>
          <ExternalLink size={11} aria-hidden className="faint" />
        </button>
      )}
    </div>
  )
}

function ProcessList({ nodes, ...links }: { nodes: TNode[] } & SidebarLinks) {
  return (
    <div className="cx-group">
      {nodes.map((n) =>
        n.k === 'tool' ? <ToolRow key={n.id} n={n} {...links} />
          : n.k === 'thought' ? <ThoughtRow key={n.id} n={n} />
            : n.k === 'plan' ? <PlanRow key={n.id} n={n} />
              : n.k === 'agent' ? <AgentRow key={n.id} n={n} {...links} />
                : n.k === 'assistant' && n.text ? <div key={n.id} className="cx-thought"><Rich text={n.text} /></div>
                  : <SubStatus key={n.id} n={n} />)}
    </div>
  )
}

const liveClockListeners = new Set<(now: number) => void>()
let liveClockTimer: number | null = null

function subscribeLiveClock(listener: (now: number) => void): () => void {
  liveClockListeners.add(listener)
  if (liveClockTimer === null && typeof window !== 'undefined') {
    liveClockTimer = window.setInterval(() => {
      const ts = Date.now()
      for (const fn of liveClockListeners) fn(ts)
    }, 1000)
  }
  return () => {
    liveClockListeners.delete(listener)
    if (liveClockListeners.size === 0 && liveClockTimer !== null && typeof window !== 'undefined') {
      window.clearInterval(liveClockTimer)
      liveClockTimer = null
    }
  }
}

function useSharedSecondTick(active: boolean): number {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    setNow(Date.now())
    return subscribeLiveClock(setNow)
  }, [active])
  return now
}

export const AgentRow = memo(function AgentRow({ n, ...links }: { n: AgentGroupNode } & SidebarLinks) {
  const t = useT()
  const running = n.status === 'running'
  const [open, setOpen] = useState<boolean | null>(null)
  const isOpen = open ?? running
  const now = useSharedSecondTick(running)
  const elapsed = secs(n.at, n.endAt ?? now)
  const state = t(`cx.agent.${n.status}`)
  const tail = running && n.lastTool ? t('cx.agent.last', { tool: n.lastTool }) : ''
  const childId = n.path[n.path.length - 1] ?? n.id
  return (
    <OrcaDisclosureRow
      className="cx-step cx-agent orca-agent-card-row"
      title={t('cx.agent.title', { name: n.name })}
      icon={
        <IconPill tone={running ? 'running' : n.status === 'failed' ? 'error' : 'agent'}>
          {running ? <StateDot state="ongoing" /> : n.status === 'failed' ? <StateDot state="error" /> : <Bot size={13} aria-hidden />}
        </IconPill>
      }
      open={isOpen}
      expandable
      onToggle={() => setOpen(!isOpen)}
      running={running}
      keepContentWhenOpen
      collapsedContent={
        <>
          <span className="cx-step-title clamp-1">{t('cx.agent.summary', { state, n: n.toolCount, s: elapsed })}{tail ? ` · ${tail}` : ''}</span>
          {n.model && <span className="cx-agent-chip">{n.model}{n.effort ? ` · ${n.effort}` : ''}</span>}
          {links.onOpenSubagent && (
            <button
              type="button"
              className="orca-sidebar-jump is-visible"
              data-testid="agent-open-sidebar"
              data-subagent-id={childId}
              title={t('cx.agent.openInSidebar')}
              aria-label={t('cx.agent.openInSidebar')}
              onClick={(e) => { e.stopPropagation(); links.onOpenSubagent!(childId) }}
            >
              <PanelRightOpen size={12} aria-hidden />
            </button>
          )}
        </>
      }
    >
      {isOpen && (
        <div className="cx-agent-body">
          <AgentCard n={n} onOpenSubagent={links.onOpenSubagent} />
          <ProcessList nodes={n.nodes} {...links} />
          {n.summary && !running && <div className="cx-thought"><Rich text={n.summary} /></div>}
        </div>
      )}
    </OrcaDisclosureRow>
  )
}, (a, b) => a.n === b.n && sameLinks(a, b))

export const AgentWorkflow = memo(function AgentWorkflow({ agents, ...links }: { agents: AgentGroupNode[] } & SidebarLinks) {
  const t = useT()
  const active = agents.some((a) => a.status === 'running')
  const [open, setOpen] = useState<boolean | null>(null)
  const isOpen = open ?? active
  const c = countSubagentStatuses(agents.map((a) => a.status))
  const allAgentsFailed = agents.length > 0 && c.failed === agents.length
  const parts = (['running', 'done', 'failed', 'stopped'] as const)
    .filter((k) => c[k] > 0)
    .map((k) => t(`cx.agent.count.${k}`, { n: c[k] }))
  const title = t(active ? 'cx.agent.workflow.running' : 'cx.agent.workflow.done', { n: agents.length })
  return (
    <OrcaDisclosureRow
      className="cx-step cx-agent cx-workflow orca-agent-card-row"
      icon={
        <IconPill tone={active ? 'running' : allAgentsFailed ? 'error' : 'agent'}>
          {active ? <StateDot state="ongoing" /> : allAgentsFailed ? <StateDot state="error" /> : <Bot size={13} aria-hidden />}
        </IconPill>
      }
      title={title}
      open={isOpen}
      expandable
      onToggle={() => setOpen(!isOpen)}
      running={active}
      keepContentWhenOpen
      collapsedContent={
        <>
          <span className="cx-step-title clamp-1">{parts.join(' · ')}</span>
          {links.onOpenSubagent && agents[0] && (
            <button
              type="button"
              className="orca-sidebar-jump is-visible"
              title={t('cx.agent.openInSidebar')}
              aria-label={t('cx.agent.openInSidebar')}
              onClick={(e) => { e.stopPropagation(); links.onOpenSubagent!(agents[0]!.path[agents[0]!.path.length - 1] ?? agents[0]!.id) }}
            >
              <PanelRightOpen size={12} aria-hidden />
            </button>
          )}
        </>
      }
    >
      {isOpen && <div className="cx-agent-body">{agents.map((a) => <AgentRow key={a.id} n={a} {...links} />)}</div>}
    </OrcaDisclosureRow>
  )
}, (a, b) => sameNodeArray(a.agents, b.agents) && sameLinks(a, b))

/** Priority order used ONLY when a large run spans > 2 distinct tool categories so completed headlines stay crisp. */
const ACTION_PRIORITY: Record<string, number> = {
  edit: 0,
  command: 1,
  agent: 2,
  mcp: 3,
  web: 4,
  plan: 5,
  read: 6,
  search: 7,
  other: 8,
}

/**
 * Default-collapsed Orca Work-Run card for multi-step work segments (tools + thoughts + plans):
 *  - While running: displays the live latest tool call (icon + action + target chip + step counter).
 *  - Once completed: displays ONE concise synthesized headline + step count + elapsed time + aggregate diff pill.
 */
export const ToolGroup = memo(function ToolGroup({
  nodes,
  live = false,
  ...links
}: { nodes: WorkStepNode[]; live?: boolean } & SidebarLinks) {
  const t = useT()
  const [open, setOpen] = useState(false)

  const toolNodes = useMemo(() => nodes.filter((n): n is ToolNode => n.k === 'tool'), [nodes])
  const hasRunningStep = useMemo(
    () => nodes.some((n) => (n.k === 'tool' && n.status === 'running') || (n.k === 'thought' && n.streaming)),
    [nodes],
  )
  const active = live || hasRunningStep
  const { failedCount, allFailed, partialFailed } = useMemo(() => summarizeWorkRunOutcome(toolNodes), [toolNodes])

  // Pick latest active step (prefer currently running tool/thought; fallback to last step in run).
  const latestNode = useMemo<WorkStepNode>(() => {
    for (let i = nodes.length - 1; i >= 0; i--) {
      const item = nodes[i]!
      if (item.k === 'tool' && item.status === 'running') return item
      if (item.k === 'thought' && item.streaming) return item
    }
    return nodes[nodes.length - 1]!
  }, [nodes])

  // Aggregate diff stats across applied edits inside this work run (unified with TurnDiffRollup).
  const aggDiff = useMemo(() => {
    const rollup = buildTurnDiffRollup(toolNodes, toolDiffs)
    if (rollup.files.length === 0 || (rollup.totalAdded === 0 && rollup.totalRemoved === 0)) return null
    return { added: rollup.totalAdded, removed: rollup.totalRemoved, firstPath: rollup.files[0]?.path }
  }, [toolNodes])

  const groupDispatchedRef = useMemo(() => {
    for (let i = toolNodes.length - 1; i >= 0; i--) {
      const tn = toolNodes[i]!
      const ref = extractDispatchedSessionRef(tn.rawTool || tn.name, tn.input, tn.output)
      if (ref) return ref
    }
    return null
  }, [toolNodes])

  const groupAcceptanceRef = useMemo(() => {
    for (let i = toolNodes.length - 1; i >= 0; i--) {
      const tn = toolNodes[i]!
      const ref = extractAcceptanceRef(tn.rawTool || tn.name, tn.input, tn.output)
      if (ref) return ref
    }
    return null
  }, [toolNodes])

  // Elapsed wall time of this work run once completed.
  const elapsedSec = useMemo(() => {
    let start = Infinity
    let end = 0
    for (const n of nodes) {
      if (n.k === 'plan') continue
      if (n.at < start) start = n.at
      const finish = n.endAt ?? n.at
      if (finish > end) end = finish
    }
    if (!Number.isFinite(start) || end <= start) return 0
    const s = Math.round((end - start) / 1000)
    return s >= 1 ? s : 0
  }, [nodes])

  // Synthesize completed total headline (keep exact natural phrasing for 1-2 buckets; pick top 2 highest-signal buckets for 3+).
  const counts = useMemo(() => countGroupActions(toolNodes.map(toolSemantic)), [toolNodes])
  const completedTitle = useMemo(() => {
    if (allFailed) {
      return toolNodes.length > 1
        ? t('cx.workrun.allFailed', { n: toolNodes.length })
        : t('cx.tool.failed')
    }
    if (counts.length === 0) return t('cx.workrun.stepsDone', { n: nodes.length })
    const selected = counts.length <= 2
      ? counts
      : [...counts].sort((a, b) => (ACTION_PRIORITY[a.action] ?? 9) - (ACTION_PRIORITY[b.action] ?? 9)).slice(0, 2)
    return selected
      .map((c) => t(`cx.tool.grp.done.${c.action}${c.count === 1 ? '.one' : ''}`, { n: c.count, f: c.files || c.count }))
      .join(t('cx.tool.group.join'))
  }, [allFailed, counts, nodes.length, t, toolNodes.length])

  // Compute live header title, target chip, and semantic icon tone.
  let headerTitle: string
  let liveTarget: string | undefined
  let tone: IconTone
  let iconEl: ReactNode

  if (active) {
    if (latestNode.k === 'tool') {
      const sem = toolSemantic(latestNode)
      const kind = sem.category === 'other' ? latestNode.kind : sem.kind
      headerTitle = toolTitle(latestNode, t)
      liveTarget = toolPreviewTarget(latestNode)
      tone = toolTone(sem.category, kind, true, false)
    } else if (latestNode.k === 'thought') {
      headerTitle = t('chat.thinking')
      tone = 'running'
    } else {
      headerTitle = t('cx.tool.grp.running.plan')
      tone = 'running'
    }
    iconEl = <StateDot state="ongoing" />
  } else {
    headerTitle = completedTitle
    const primary = counts.length <= 2
      ? counts[0]?.action
      : [...counts].sort((a, b) => (ACTION_PRIORITY[a.action] ?? 9) - (ACTION_PRIORITY[b.action] ?? 9))[0]?.action
    tone = allFailed ? 'error'
      : primary === 'edit' ? 'edit'
        : primary === 'read' || primary === 'search' ? 'read'
          : primary === 'mcp' ? 'mcp'
            : primary === 'web' ? 'web'
              : primary === 'plan' ? 'plan'
                : 'shell'
    const DoneIcon = allFailed ? AlertCircle
      : primary === 'edit' ? FilePen
        : primary === 'read' ? FileText
          : primary === 'search' ? Search
            : primary === 'web' ? Globe
              : primary === 'plan' ? ListChecks
                : primary === 'command' ? Terminal
                  : Layers
    iconEl = <DoneIcon size={13} aria-hidden />
  }

  return (
    <OrcaDisclosureRow
      className={cx('cx-step', 'orca-tool-group', 'orca-workrun', active && 'is-live', allFailed && !active && 'is-error')}
      icon={<IconPill tone={tone}>{iconEl}</IconPill>}
      title={headerTitle}
      open={open}
      expandable
      onToggle={() => setOpen((v) => !v)}
      running={active}
      keepContentWhenOpen
      collapsedContent={
        <>
          {active && liveTarget && (
            <span className="cx-step-title orca-code-pill clamp-1 cx-mono">{liveTarget}</span>
          )}
          <span className="orca-workrun-meta">
            <span className="orca-count-pill">
              {active ? t('cx.workrun.stepLive', { n: nodes.length }) : t('cx.workrun.stepCount', { n: nodes.length })}
            </span>
            {!active && partialFailed && (
              <span className="orca-partial-err-pill">
                {t(failedCount === 1 ? 'cx.workrun.partialErrors.one' : 'cx.workrun.partialErrors', { n: failedCount })}
              </span>
            )}
            {!active && elapsedSec > 0 && <span className="orca-dur-pill">{elapsedSec}s</span>}
            {groupDispatchedRef && links.onOpenWorkSession && (
              <button
                type="button"
                className="orca-inline-pill is-session"
                data-testid="transcript-open-work-session"
                data-session-id={groupDispatchedRef.sessionId}
                onClick={(e) => { e.stopPropagation(); links.onOpenWorkSession!(groupDispatchedRef.sessionId) }}
              >
                <span>{t('wb.tx.openWorkSession')}</span>
              </button>
            )}
            {groupAcceptanceRef && links.onOpenAcceptance && (
              <button
                type="button"
                className="orca-inline-pill is-acceptance"
                data-testid="transcript-open-acceptance"
                data-acceptance-id={groupAcceptanceRef.acceptanceId}
                onClick={(e) => { e.stopPropagation(); links.onOpenAcceptance!(groupAcceptanceRef.acceptanceId) }}
              >
                <span>{t('wb.tx.acceptInline')}</span>
              </button>
            )}
            {aggDiff && (links.onOpenDiff ? (
              <button
                type="button"
                className="orca-diff-pill is-clickable"
                title={t('cx.tool.viewDiffInSidebar')}
                onClick={(e) => { e.stopPropagation(); links.onOpenDiff!(aggDiff.firstPath) }}
              >
                <span className="cx-add">+{aggDiff.added}</span>
                <span className="cx-del">−{aggDiff.removed}</span>
              </button>
            ) : (
              <span className="orca-diff-pill">
                <span className="cx-add">+{aggDiff.added}</span>
                <span className="cx-del">−{aggDiff.removed}</span>
              </span>
            ))}
          </span>
        </>
      }
    >
      {open && (
        <div className="cx-tool-group-body orca-workrun-body">
          {nodes.map((n) =>
            n.k === 'tool' ? <ToolRow key={n.id} n={n} {...links} />
              : n.k === 'thought' ? <ThoughtRow key={n.id} n={n} />
                : <PlanRow key={n.id} n={n} />,
          )}
        </div>
      )}
    </OrcaDisclosureRow>
  )
}, (a, b) => a.live === b.live && sameNodeArray(a.nodes, b.nodes) && sameLinks(a, b))

/** Concise single-line live headline for a Bot bubble's collapsed working drawer header. */
export function botStepHeadline(node: ProcNode, t: ReturnType<typeof useT>): string {
  if (node.k === 'thought') return t('chat.thinking')
  if (node.k === 'plan') return t('cx.bot.turn.planning')
  if (node.k === 'agent') return node.name || t('cx.tool.subagent.spawnRunning')
  const verb = isQuestionTool(node.name) ? t('cx.question.title') : toolTitle(node, t)
  const rawTarget = toolPreviewTarget(node)?.trim()
  if (rawTarget && rawTarget !== verb) {
    const clean = rawTarget.replace(/\s+/g, ' ')
    const short = clean.length > 42 ? clean.slice(0, 41) + '…' : clean
    return `${verb} · ${short}`
  }
  return verb
}

export const ProcessGroup = memo(function ProcessGroup({
  nodes,
  live,
  flatBotTimeline = false,
  onOpenFile,
  onOpenSubagent,
  onOpenDiff,
  onOpenTerminal,
  onOpenUrl,
  onOpenWorkSession,
  onOpenAcceptance,
}: {
  nodes: ProcNode[]
  live: boolean
  /** Bot-only drawer mode: render steps directly as a clean vertical timeline (avoids double-folding inside the already-collapsed Bot drawer). */
  flatBotTimeline?: boolean
} & SidebarLinks) {
  const links: SidebarLinks = { onOpenFile, onOpenSubagent, onOpenDiff, onOpenTerminal, onOpenUrl, onOpenWorkSession, onOpenAcceptance }
  const projectEnv = useContext(ProjectTranscriptContext)
  const isBotProj = Boolean(projectEnv?.botProject)
  const isAnywhere = Boolean(projectEnv?.isAnywhereSession)

  const receiptById = useMemo(() => {
    const map = new Map<string, ReturnType<typeof parseProjectToolReceipt>>()
    for (const n of nodes) {
      if (n.k !== 'tool') continue
      const parsed = parseProjectToolReceipt(n, { isProjectBotSession: isBotProj, isAnywhereSession: isAnywhere })
      if (parsed) map.set(n.id, parsed)
    }
    return map
  }, [nodes, isBotProj, isAnywhere])

  const grouped = useMemo(() => {
    const isSubTool = (n: ProcNode): boolean => n.k === 'tool' && subagentCallForTool(n) !== undefined
    const isReceipt = (n: ProcNode): boolean => n.k === 'tool' && receiptById.has(n.id)
    const isWorkStep = (n: ProcNode): n is WorkStepNode =>
      (n.k === 'tool' && !isQuestionTool(n.name) && !isSubTool(n) && !isReceipt(n)) || n.k === 'thought' || n.k === 'plan'

    const out: Array<ProcNode[] | { workflow: AgentGroupNode[]; calls: ToolNode[] }> = []
    let i = 0
    while (i < nodes.length) {
      const n = nodes[i]!
      if (n.k === 'agent' || isSubTool(n)) {
        let j = i
        const span: ProcNode[] = []
        while (j < nodes.length && (nodes[j]!.k === 'agent' || isSubTool(nodes[j]!))) span.push(nodes[j++]!)
        const agents = span.filter((x): x is AgentGroupNode => x.k === 'agent')
        if (agents.length > 1) {
          const representedCallIds = new Set<string>()
          const representedAgentIds = new Set<string>()
          for (const a of agents) {
            if (a.parentCallId) representedCallIds.add(a.parentCallId)
            const cid = a.path[a.path.length - 1]
            if (cid) representedAgentIds.add(cid)
          }
          out.push({
            workflow: agents,
            calls: span.filter((x): x is ToolNode => {
              if (x.k !== 'tool') return false
              const sc = subagentCallForTool(x)
              if (sc?.action !== 'spawn') return true
              if (representedCallIds.has(x.id) || representedAgentIds.has(x.id)) return false
              const outIds = extractSubagentIdsFromOutput(x.output)
              if (sc.receivers.some((id) => representedAgentIds.has(id)) || outIds.some((id) => representedAgentIds.has(id))) {
                return false
              }
              // Keep unrepresented / failed parallel spawns visible so they are never silently dropped.
              return true
            }),
          })
          i = j
          continue
        }
      }
      // Collapse consecutive work steps (tools + intermediate thoughts/plans) into ONE work run when at least 1 tool is present.
      // In Bot drawer timeline mode (`flatBotTimeline`), render each step directly so expanding the bubble drawer shows steps in 1 click.
      if (isWorkStep(n)) {
        let j = i
        const span: WorkStepNode[] = []
        while (j < nodes.length && isWorkStep(nodes[j]!)) span.push(nodes[j++]! as WorkStepNode)
        const hasTool = span.some((x) => x.k === 'tool')
        if (!flatBotTimeline && span.length > 1 && hasTool) {
          out.push(span)
        } else {
          for (const item of span) out.push([item])
        }
        i = j
        continue
      }
      out.push([n])
      i++
    }
    return out
  }, [nodes, receiptById, flatBotTimeline])

  const onlyReceipts = nodes.length > 0 && nodes.every((n) => n.k === 'tool' && receiptById.has(n.id))

  return (
    <div className={cx('cx-group', onlyReceipts && 'is-receipts-only', flatBotTimeline && 'is-bot-timeline')}>
      {grouped.map((g, idx) =>
        !Array.isArray(g) ? (
          <Fragment key={g.workflow[0]!.id || `wf-${idx}`}>
            <AgentWorkflow agents={g.workflow} {...links} />
            {g.calls.map((c, ci) => <ToolRow key={c.id || `call-${idx}-${ci}`} n={c} {...links} />)}
          </Fragment>
        ) : g.length > 1 ? (
          <ToolGroup key={g[0]!.id || `grp-${idx}`} nodes={g as WorkStepNode[]} live={live && idx === grouped.length - 1} {...links} />
        ) : (() => {
          const n = g[0]!
          const rowKey = n.id || `node-${idx}`
          if (n.k === 'tool') {
            const receipt = receiptById.get(n.id)
            if (receipt) {
              return (
                <ProjectReceiptRow
                  key={rowKey}
                  n={n}
                  parsed={receipt}
                  onOpenWorkSession={onOpenWorkSession}
                  onOpenAcceptance={onOpenAcceptance}
                />
              )
            }
            return <ToolRow key={rowKey} n={n} {...links} />
          }
          return n.k === 'thought' ? <ThoughtRow key={rowKey} n={n} />
            : n.k === 'agent' ? <AgentRow key={rowKey} n={n} {...links} />
              : <PlanRow key={rowKey} n={n} />
        })(),
      )}
      <TurnDiffRollup nodes={nodes} onOpenFile={onOpenFile} onOpenDiff={onOpenDiff} />
    </div>
  )
}, (a, b) => a.live === b.live && a.flatBotTimeline === b.flatBotTimeline && sameLinks(a, b) && sameNodeArray(a.nodes, b.nodes))
