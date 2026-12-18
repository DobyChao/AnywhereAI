/**
 * Streamlined Bot & Project Info / Memory panel for the Right Sidebar (Inspector).
 *
 * Strictly minimal, zero overlap, zero duplicated device/directory blocks, zero misleading "New session":
 *   - Compact identity row with inline pending-acceptance pill, compact Project Settings gear (for Keepers), and "Configure".
 *   - Clickable borderless runtime chip strip (Device + online dot, Engine, Model, Effort) -> opens Bot Config.
 *   - Grouped expandable single-row entries (Project Note when Keeper, Bot Memory, Global Memory, Profile) with bespoke duotone glyphs.
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { ArrowUpRight, ChevronRight, Settings } from 'lucide-react'
import { botMemoryPath, botProfilePath } from '../../../../packages/docs/src/botOrg'
import { nativeModeForTier, permissionCatalogFor } from '../../../../packages/protocol/src/permission-modes.ts'
import type { Agent, ProjectView } from '../../data/types'
import type { PageProps } from '../../App'
import { hubClient, useLiveMode } from '../../lib/api'
import { effortOf, effortsOf, type AgentCatalog } from '../../lib/api/catalog'
import { wireAgentId } from '../../lib/api/mappers'
import { basenameOfPath } from '../../lib/api/projects'
import { useStore } from '../../lib/store'
import { useT } from '../../lib/i18n'
import { BotAvatar, BrandIcon, Dot, cx } from '../../ui'
import { formatEffortLabel, isBuiltinWorkerBot } from '../chat/botUi'
import { resolveModeLabel } from '../chat/modeControl'
import { executorEngineDisplayName } from '../../lib/api/botExecutors'
import type { BotSettingsTab } from '../bots/BotSettingsModal'
import { openDocQuickPreview } from '../docs/docQuickPreview'
import { Markdown } from '../../pages/docs/markdown'

export interface BotModelConfigContext {
  model?: string
  effort?: string
  catalog?: AgentCatalog
  loading?: boolean
  saving?: boolean
  error?: string
  canSwitch?: boolean
  disabled?: boolean
  disabledReason?: string
  awaitingModel?: boolean
  onOpenModelSetup?: () => void
  onConfigure?: (patch: { model?: string; effort?: string }) => void | Promise<void>
}

export interface BotInfoContext {
  agent: Agent
  isChief: boolean
  project?: ProjectView
  pendingAcceptancesCount?: number
  modelConfig?: BotModelConfigContext
  onOpenAcceptance?: () => void
  onOpenProjectSettings?: (project: ProjectView) => void
  onEditBot?: (tab?: BotSettingsTab) => void
}

type DocTab = 'note' | 'memory' | 'global' | 'profile'

interface DocCacheEntry {
  raw: string
  body: string
  loaded: boolean
  missing: boolean
}

const EMPTY_DOC_CACHE: Record<DocTab, DocCacheEntry> = {
  note: { raw: '', body: '', loaded: false, missing: false },
  memory: { raw: '', body: '', loaded: false, missing: false },
  global: { raw: '', body: '', loaded: false, missing: false },
  profile: { raw: '', body: '', loaded: false, missing: false },
}

function stripFrontmatter(raw: string): string {
  const s = raw.replace(/^\uFEFF/, '')
  if (!s.startsWith('---')) return s.trim()
  const m = s.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/)
  return (m ? s.slice(m[0].length) : s).trim()
}

const TEMPLATE_PLACEHOLDER_ROLE_RE = /(?:请由本\s*Bot\s*根据实际职责持续完善|update this nameplate as responsibilities evolve)/i
const TEMPLATE_PLACEHOLDER_BULLET_RE = /^\s*[-*]\s*[（(](?:记录|填写|此处|如：|待补充|暂无|请本\s*Bot|Record|Write|Add|Note|Update with|e\.g\.|TBD|TODO|placeholder)[^）)]*[）)]\s*$/i
const SYSTEM_GUIDE_BLOCKQUOTE_RE = /^(?:本文件是|This file is |全局共性|Shared global|用于记录)/i

/** True when a role/summary string is still an untouched default template placeholder. */
export function isTemplatePlaceholderRole(text: string | null | undefined): boolean {
  const s = (text ?? '').trim()
  return Boolean(s && TEMPLATE_PLACEHOLDER_ROLE_RE.test(s))
}

/**
 * Strips leading generated title (`# Name · 长期记忆`), system boilerplate guide blockquotes,
 * unfilled template placeholder bullets, and resulting empty headings so genuine memories sit right at the top.
 */
export function cleanMemoryMarkdown(raw: string): string {
  const lines = raw.replace(/\r\n/g, '\n').split('\n')
  let idx = 0

  // Skip leading blank lines
  while (idx < lines.length && !lines[idx]!.trim()) idx++

  // Skip auto-generated H1 heading (e.g., `# Anywhere · 长期记忆`)
  if (idx < lines.length && /^#\s+/.test(lines[idx]!)) {
    idx++
    while (idx < lines.length && !lines[idx]!.trim()) idx++
  }

  // Skip leading system guide blockquote(s)
  while (idx < lines.length && lines[idx]!.trimStart().startsWith('>')) {
    const quoteLines: string[] = []
    let q = idx
    while (q < lines.length && lines[q]!.trimStart().startsWith('>')) {
      quoteLines.push(lines[q]!.replace(/^\s*>\s?/, ''))
      q++
    }
    const joined = quoteLines.join(' ').trim()
    if (SYSTEM_GUIDE_BLOCKQUOTE_RE.test(joined) || /长期记忆|专属长期记忆|long-term memory|名牌|nameplate/i.test(joined)) {
      idx = q
      while (idx < lines.length && !lines[idx]!.trim()) idx++
    } else {
      break
    }
  }

  // Filter out unfilled template placeholder bullet lines
  const filtered = lines.slice(idx).filter((line) => !TEMPLATE_PLACEHOLDER_BULLET_RE.test(line))

  // Remove section headings that have no real content beneath them
  const out: string[] = []
  for (let i = 0; i < filtered.length; i++) {
    const line = filtered[i]!
    if (/^#{1,6}\s+/.test(line)) {
      let j = i + 1
      while (j < filtered.length && !filtered[j]!.trim()) j++
      const next = filtered[j]
      if (next === undefined || /^#{1,6}\s+/.test(next)) {
        continue
      }
    }
    out.push(line)
  }

  return out.join('\n').trim()
}

function countMemoryEntries(cleaned: string): number {
  if (!cleaned) return 0
  return cleaned
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => Boolean(line) && !/^#{1,6}\s+/.test(line) && !/^[-*_]{3,}$/.test(line))
    .length
}

/** Bespoke 24×24 outline + single Morandi accent dot glyphs echoing AnywhereAI's Quiet Cat visual language. */
function BotDocGlyph({ kind }: { kind: DocTab }) {
  if (kind === 'note') {
    return (
      <svg className="aa-botinfo-doc-glyph" width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden>
        <path
          d="M14.5 3.5H7.2a1.7 1.7 0 0 0-1.7 1.7v13.6a1.7 1.7 0 0 0 1.7 1.7h9.6a1.7 1.7 0 0 0 1.7-1.7V7.8l-4-4.3Z"
          fill="currentColor"
          fillOpacity={0.07}
          stroke="currentColor"
          strokeWidth={1.65}
          strokeLinejoin="round"
        />
        <path d="M14.2 3.5v4.3h4.3" stroke="currentColor" strokeWidth={1.6} strokeLinejoin="round" />
        <circle cx="9.6" cy="11.8" r="1.8" fill="var(--ok)" />
        <path d="M12.8 11.8h2.6M9.2 15.4h6.2" stroke="currentColor" strokeWidth={1.55} strokeLinecap="round" strokeOpacity={0.72} />
      </svg>
    )
  }
  if (kind === 'memory') {
    return (
      <svg className="aa-botinfo-doc-glyph" width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden>
        <path
          d="M6.5 4.8C6.5 3.8 7.3 3 8.3 3h7.4c1 0 1.8.8 1.8 1.8v14.8c0 .7-.78 1.12-1.36.73L12 17.5l-4.14 2.83c-.58.39-1.36-.03-1.36-.73V4.8Z"
          fill="currentColor"
          fillOpacity={0.08}
          stroke="currentColor"
          strokeWidth={1.65}
          strokeLinejoin="round"
        />
        <circle cx="12" cy="9.5" r="2.2" fill="var(--terra)" />
      </svg>
    )
  }
  if (kind === 'global') {
    return (
      <svg className="aa-botinfo-doc-glyph" width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden>
        <path
          d="M11.2 4.1a1.6 1.6 0 0 1 1.6 0l6.6 3.6a.75.75 0 0 1 0 1.32l-6.6 3.6a1.6 1.6 0 0 1-1.6 0l-6.6-3.6a.75.75 0 0 1 0-1.32l6.6-3.6Z"
          fill="var(--info)"
          fillOpacity={0.34}
          stroke="currentColor"
          strokeWidth={1.6}
          strokeLinejoin="round"
        />
        <path
          d="M4.5 12.6l6.7 3.65a1.6 1.6 0 0 0 1.6 0l6.7-3.65"
          stroke="currentColor"
          strokeWidth={1.6}
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeOpacity={0.72}
        />
        <path
          d="M4.5 16.4l6.7 3.65a1.6 1.6 0 0 0 1.6 0l6.7-3.65"
          stroke="currentColor"
          strokeWidth={1.6}
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeOpacity={0.4}
        />
      </svg>
    )
  }
  return (
    <svg className="aa-botinfo-doc-glyph" width="17" height="17" viewBox="0 0 24 24" fill="none" aria-hidden>
      <path d="M9.6 6.2V4.8a1.2 1.2 0 0 1 1.2-1.2h2.4a1.2 1.2 0 0 1 1.2 1.2v1.4" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" />
      <rect x="3.5" y="6.2" width="17" height="13.2" rx="3.2" fill="currentColor" fillOpacity={0.08} stroke="currentColor" strokeWidth={1.65} />
      <circle cx="8.5" cy="12.8" r="2.2" fill="var(--agent)" />
      <path d="M13 11.2h4.2M13 14.5h2.8" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeOpacity={0.8} />
    </svg>
  )
}

function normalizeDocPath(raw?: string | null): string {
  return (raw ?? '').trim().replace(/^\/+/, '').replace(/\.md$/i, '')
}

function encodeDocPath(path: string): string {
  return path.split('/').filter(Boolean).map(encodeURIComponent).join('/')
}

export function BotInfoTab({
  ctx,
  go,
}: {
  ctx: BotInfoContext
  go: PageProps['go']
}) {
  const t = useT()
  const liveOn = useLiveMode()
  const { documentBodies } = useStore()
  const {
    agent,
    isChief,
    project,
    pendingAcceptancesCount = 0,
    modelConfig,
    onOpenAcceptance,
    onOpenProjectSettings,
    onEditBot,
  } = ctx

  const wireId = useMemo(() => {
    if (isChief || agent.kind === 'super') return 'chief'
    if (project?.botAgentId) return project.botAgentId
    if (agent.deviceId) return wireAgentId(agent.deviceId, agent.id)
    return agent.id.includes(':') ? agent.id.slice(agent.id.indexOf(':') + 1) : agent.id
  }, [isChief, agent.kind, agent.deviceId, agent.id, project?.botAgentId])

  const projectNotePath = useMemo(() => normalizeDocPath(project?.docPath), [project?.docPath])
  const projectNoteMeta = useMemo(() => (project?.docPath ? basenameOfPath(project.docPath) : ''), [project?.docPath])
  const memoryPath = useMemo(() => botMemoryPath(wireId), [wireId])
  const profilePath = useMemo(() => (isChief ? null : botProfilePath(wireId)), [isChief, wireId])
  const globalMemoryPath = 'memory'

  const [openDocId, setOpenDocId] = useState<DocTab | null>(null)
  const [docsState, setDocsState] = useState<Record<DocTab, DocCacheEntry>>(EMPTY_DOC_CACHE)

  useEffect(() => {
    setOpenDocId(null)
  }, [wireId, projectNotePath])

  const fetchDocEntry = useCallback(async (path: string): Promise<DocCacheEntry> => {
    if (!liveOn) {
      const local = documentBodies[path] ?? documentBodies[`${path}.md`] ?? ''
      const body = local ? stripFrontmatter(local) : ''
      return { raw: local, body, loaded: true, missing: !body }
    }
    try {
      const res = await hubClient.get<{ doc?: { body?: string } }>(`/api/v1/docs/${encodeDocPath(path)}`)
      const raw = res?.doc?.body ?? ''
      const body = stripFrontmatter(raw)
      return { raw, body, loaded: true, missing: !body }
    } catch {
      return { raw: '', body: '', loaded: true, missing: true }
    }
  }, [liveOn, documentBodies])

  useEffect(() => {
    let dead = false
    setDocsState(EMPTY_DOC_CACHE)
    const tasks: Array<readonly [DocTab, string]> = [
      ...(projectNotePath ? ([['note', projectNotePath]] as const) : []),
      ['memory', memoryPath],
      ['global', globalMemoryPath],
      ...(profilePath ? ([['profile', profilePath]] as const) : []),
    ]
    for (const [key, path] of tasks) {
      void fetchDocEntry(path).then((entry) => {
        if (dead) return
        setDocsState((prev) => ({ ...prev, [key]: entry }))
      })
    }
    return () => { dead = true }
  }, [projectNotePath, memoryPath, globalMemoryPath, profilePath, fetchDocEntry])

  const cleanModel = useMemo(() => {
    const m = (agent.model ?? '').trim()
    const low = m.toLowerCase()
    if (!m || low === 'agent' || low === 'default' || low === 'auto' || low === 'm') return ''
    return m
  }, [agent.model])

  const selectedModel = useMemo(() => {
    const m = ((modelConfig?.model ?? modelConfig?.catalog?.model ?? agent.preferences?.model ?? cleanModel) || project?.defaultModel || '').trim()
    const low = m.toLowerCase()
    if (!m || low === 'agent' || low === 'default' || low === 'auto' || low === 'm') return ''
    return m
  }, [modelConfig?.model, modelConfig?.catalog?.model, agent.preferences?.model, cleanModel, project?.defaultModel])

  const modelDisplayName = useMemo(() => {
    if (!selectedModel) return ''
    const match = (modelConfig?.catalog?.models ?? []).find((m) => m.id === selectedModel)
    const display = (match?.name ?? '').trim()
    return display || selectedModel
  }, [modelConfig?.catalog?.models, selectedModel])

  const modelEfforts = useMemo(
    () => effortsOf(modelConfig?.catalog, selectedModel || undefined).filter((e) => Boolean(e.id)),
    [modelConfig?.catalog, selectedModel],
  )

  const selectedEffort = useMemo(() => {
    const raw = (modelConfig?.effort ?? '').trim()
    if (raw && (modelEfforts.length === 0 || modelEfforts.some((e) => e.id === raw))) return raw
    return effortOf(modelConfig?.catalog, selectedModel || undefined) ?? ''
  }, [modelConfig?.effort, modelConfig?.catalog, selectedModel, modelEfforts])

  const effortDisplayName = useMemo(() => {
    if (!selectedEffort) return ''
    const match = modelEfforts.find((e) => e.id === selectedEffort)
    return formatEffortLabel(match ?? { id: selectedEffort }, t)
  }, [modelEfforts, selectedEffort, t])

  const hostLabel = useMemo(() => {
    const dev = (agent.deviceName ?? project?.deviceName ?? '').trim()
    if (dev) return dev
    if (!liveOn) return ''
    return (agent.executionMode ?? 'server') === 'server'
      ? t('settings.botExec.mode.serverShort')
      : t('settings.botExec.mode.localShort')
  }, [agent.deviceName, project?.deviceName, agent.executionMode, liveOn, t])

  const engineLabel = useMemo(() => {
    if (!liveOn && !agent.executorEngine && !agent.executorKind) return ''
    const kind = agent.executorKind ?? (agent.runtime === 'dsh' || !agent.executorEngine ? 'dsh-builtin' : undefined)
    if (kind === 'dsh-builtin') return t('botExecPicker.builtinEngine')
    return executorEngineDisplayName(agent.executorEngine, kind)
  }, [agent.executorEngine, agent.executorKind, agent.runtime, liveOn, t])

  const permissionDisplayName = useMemo(() => {
    if (isBuiltinWorkerBot(agent) || agent.executorKind === 'external-mcp') return ''
    const isKeeper = Boolean(project || agent.projectId)
    if (isKeeper && agent.executorKind !== 'local-cli' && agent.executorKind !== 'acp') return ''
    const raw = agent.permissionMode ?? agent.defaultPermission ?? (liveOn || isChief || isKeeper ? 'full' : undefined)
    if (raw !== 'full' && raw !== 'write' && raw !== 'read') return ''
    const engine = agent.executorEngine ?? (agent.runtime === 'dsh' ? 'dsh' : agent.runtime) ?? 'dsh'
    const modeId = agent.permissionModeId || nativeModeForTier(engine, raw)
    if (modeId) {
      const catMode = permissionCatalogFor(engine)?.modes.find((m) => m.id === modeId)
      return resolveModeLabel(catMode ?? { id: modeId, label: modeId }, t)
    }
    return t(`botSettings.permission.${raw}.short`)
  }, [project, agent, liveOn, isChief, t])

  const docEntries = useMemo(() => {
    const memCleaned = cleanMemoryMarkdown(docsState.memory.body)
    const memCount = countMemoryEntries(memCleaned)
    const globalCleaned = cleanMemoryMarkdown(docsState.global.body)
    const globalCount = countMemoryEntries(globalCleaned)

    const list: Array<{
      id: DocTab
      label: string
      path: string
      meta: string
      monoMeta?: boolean
      loaded: boolean
      cleanedBody: string
      emptyLabel?: string
    }> = []

    if (projectNotePath) {
      list.push({
        id: 'note',
        label: t('wb.info.projectNote'),
        path: projectNotePath,
        meta: projectNoteMeta,
        monoMeta: true,
        loaded: docsState.note.loaded,
        cleanedBody: docsState.note.body.trim(),
        emptyLabel: t('wb.info.projectNoteEmpty'),
      })
    }

    list.push(
      {
        id: 'memory',
        label: t('wb.info.botMemory'),
        path: memoryPath,
        meta: memCount > 0 ? t('wb.info.entryCount', { n: memCount }) : '',
        loaded: docsState.memory.loaded,
        cleanedBody: memCleaned,
      },
      {
        id: 'global',
        label: t('wb.info.globalMemory'),
        path: globalMemoryPath,
        meta: globalCount > 0 ? t('wb.info.entryCount', { n: globalCount }) : '',
        loaded: docsState.global.loaded,
        cleanedBody: globalCleaned,
      },
    )

    if (profilePath) {
      const profCleaned = cleanMemoryMarkdown(docsState.profile.body)
      const profIsUntouched = !docsState.profile.body || TEMPLATE_PLACEHOLDER_ROLE_RE.test(docsState.profile.raw || docsState.profile.body)
      list.push({
        id: 'profile',
        label: t('wb.info.profile'),
        path: profilePath,
        meta: !profIsUntouched && profCleaned ? t('wb.info.profileFilled') : '',
        loaded: docsState.profile.loaded,
        cleanedBody: profIsUntouched ? '' : profCleaned,
      })
    }

    return list
  }, [docsState, projectNotePath, projectNoteMeta, memoryPath, globalMemoryPath, profilePath, t])

  const stanceDisplayName = useMemo(() => {
    if (isBuiltinWorkerBot(agent)) return ''
    const isKeeper = Boolean(project || agent.projectId)
    const raw = agent.executionStance ?? (isChief || isKeeper ? 'delegate_only' : undefined)
    if (raw !== 'delegate_only' && raw !== 'hands_on') return ''
    return t(`botSettings.stance.${raw}.short`)
  }, [agent, project, isChief, t])

  const hasRuntimeTags = Boolean(hostLabel || engineLabel || modelDisplayName || permissionDisplayName || stanceDisplayName || modelConfig?.awaitingModel)
  const hostOnlineState = project
    ? (project.deviceOnline === false ? 'offline' : project.deviceOnline === true ? 'online' : undefined)
    : undefined

  return (
    <div className="aa-botinfo" data-testid="inspector-botinfo-pane">
      {/* Compact Identity Header */}
      <div className="aa-botinfo-head">
        <span className={cx('aa-botinfo-avatar', isChief && 'is-chief')} aria-hidden>
          {isChief ? <BrandIcon brand="anywhere" variant="mono" size={18} /> : <BotAvatar agent={agent} size={20} />}
        </span>
        <div className="aa-botinfo-ident">
          <div className="aa-botinfo-name clamp-1">{agent.name}</div>
          <div className="aa-botinfo-state-row">
            <span className="aa-botinfo-state">
              <Dot state={agent.state === 'offline' ? 'offline' : agent.state === 'working' ? 'working' : 'online'} />
              <span>{t(`status.agent.${agent.state || 'idle'}`)}</span>
            </span>
            {pendingAcceptancesCount > 0 && onOpenAcceptance && (
              <button
                type="button"
                className="aa-botinfo-pending-pill"
                data-testid="botinfo-open-acceptance"
                onClick={onOpenAcceptance}
              >
                {t('wb.ctx.pendingAcceptanceShort', { n: pendingAcceptancesCount })}
              </button>
            )}
          </div>
        </div>
        {(onEditBot || (project && onOpenProjectSettings)) && (
          <div className="aa-botinfo-head-acts">
            {project && onOpenProjectSettings && (
              <button
                type="button"
                className="aa-botinfo-icon-btn"
                data-testid="botinfo-project-settings"
                aria-label={t('projects.menu.settings')}
                title={t('projects.menu.settings')}
                onClick={() => onOpenProjectSettings(project)}
              >
                <Settings size={13.5} strokeWidth={1.8} aria-hidden />
              </button>
            )}
            {onEditBot && (
              <button
                type="button"
                className="aa-botinfo-cfg-btn"
                data-testid="botinfo-edit-bot"
                onClick={() => onEditBot('runtime')}
              >
                {t('wb.info.configureBtn')}
              </button>
            )}
          </div>
        )}
      </div>

      {/* Clickable Borderless Runtime Tag Strip (Device lives strictly here, zero duplication) */}
      {hasRuntimeTags && (
        modelConfig?.awaitingModel ? (
          <div className="aa-botinfo-runtime-strip" data-testid="botinfo-model-field">
            <span className="aa-botinfo-tag is-warn">{t('chat.chief.modelNotSet')}</span>
            {modelConfig.onOpenModelSetup && (
              <button type="button" className="aa-botinfo-link" onClick={modelConfig.onOpenModelSetup}>
                {t('chat.chief.needModelCta')}
              </button>
            )}
          </div>
        ) : onEditBot ? (
          <button
            type="button"
            className="aa-botinfo-runtime-strip is-clickable"
            data-testid="botinfo-edit-executor"
            onClick={() => onEditBot('runtime')}
          >
            <span className="aa-botinfo-tags">
              {hostLabel && (
                <span className="aa-botinfo-tag is-strong">
                  {hostOnlineState && <Dot state={hostOnlineState} />}
                  <span>{hostLabel}</span>
                </span>
              )}
              {engineLabel && <span className="aa-botinfo-tag">{engineLabel}</span>}
              {modelDisplayName && (
                <span className="aa-botinfo-tag" data-testid="botinfo-model-field">{modelDisplayName}</span>
              )}
              {effortDisplayName && (
                <span className="aa-botinfo-tag" data-testid="botinfo-effort-field" aria-label={t('wb.info.effort')}>
                  {effortDisplayName}
                </span>
              )}
              {permissionDisplayName && (
                <span className="aa-botinfo-tag" data-testid="botinfo-permission-field" aria-label={t('botSettings.permission.label')}>
                  {permissionDisplayName}
                </span>
              )}
              {stanceDisplayName && (
                <span className="aa-botinfo-tag" data-testid="botinfo-stance-field" aria-label={t('botSettings.stance.label')}>
                  {stanceDisplayName}
                </span>
              )}
            </span>
            <ChevronRight size={13} className="aa-botinfo-chev" aria-hidden />
          </button>
        ) : (
          <div className="aa-botinfo-runtime-strip" data-testid="botinfo-edit-executor">
            <span className="aa-botinfo-tags">
              {hostLabel && (
                <span className="aa-botinfo-tag is-strong">
                  {hostOnlineState && <Dot state={hostOnlineState} />}
                  <span>{hostLabel}</span>
                </span>
              )}
              {engineLabel && <span className="aa-botinfo-tag">{engineLabel}</span>}
              {modelDisplayName && (
                <span className="aa-botinfo-tag" data-testid="botinfo-model-field">{modelDisplayName}</span>
              )}
              {effortDisplayName && (
                <span className="aa-botinfo-tag" data-testid="botinfo-effort-field" aria-label={t('wb.info.effort')}>
                  {effortDisplayName}
                </span>
              )}
              {permissionDisplayName && (
                <span className="aa-botinfo-tag" data-testid="botinfo-permission-field" aria-label={t('botSettings.permission.label')}>
                  {permissionDisplayName}
                </span>
              )}
              {stanceDisplayName && (
                <span className="aa-botinfo-tag" data-testid="botinfo-stance-field" aria-label={t('botSettings.stance.label')}>
                  {stanceDisplayName}
                </span>
              )}
            </span>
          </div>
        )
      )}

      {/* Grouped Single-Row Expandable Entries (Project Note, Memory & Profile) */}
      <section className="aa-botinfo-mem" aria-label={t('wb.info.memory')}>
        <div className="aa-botinfo-doc-group" role="list">
          {docEntries.map((entry) => {
            const isOpen = openDocId === entry.id
            return (
              <div key={entry.id} className={cx('aa-botinfo-doc-item', isOpen && 'is-open')} role="listitem">
                <div className="aa-botinfo-doc-head">
                  <button
                    type="button"
                    className="aa-botinfo-doc-row"
                    aria-expanded={isOpen}
                    data-testid={`botinfo-doc-row-${entry.id}`}
                    onClick={() => setOpenDocId((prev) => (prev === entry.id ? null : entry.id))}
                  >
                    <span className="aa-botinfo-doc-left">
                      <BotDocGlyph kind={entry.id} />
                      <span className="aa-botinfo-doc-title clamp-1">{entry.label}</span>
                    </span>
                    <span className="aa-botinfo-doc-right">
                      {entry.meta && (
                        <span className={cx('aa-botinfo-doc-meta', entry.monoMeta && 'is-mono')} title={entry.path}>
                          {entry.meta}
                        </span>
                      )}
                      <ChevronRight
                        size={13}
                        className={cx('aa-botinfo-doc-chev', isOpen && 'is-open')}
                        aria-hidden
                      />
                    </span>
                  </button>
                  <button
                    type="button"
                    className="aa-botinfo-doc-edit"
                    aria-label={t('wb.info.openDoc')}
                    title={t('wb.info.openDoc')}
                    data-testid={`botinfo-doc-edit-${entry.id}`}
                    onClick={() => go('docs', entry.path)}
                  >
                    <ArrowUpRight size={13} strokeWidth={1.9} aria-hidden />
                  </button>
                </div>

                {isOpen && (
                  <div className="aa-botinfo-doc-body" data-testid="botinfo-memory-body">
                    {!entry.loaded ? (
                      <div className="aa-botinfo-doc-empty">
                        <span>{t('common.loading')}</span>
                      </div>
                    ) : !entry.cleanedBody ? (
                      <div className="aa-botinfo-doc-empty">
                        <span>{entry.emptyLabel ?? t('wb.info.memoryEmpty')}</span>
                        <button
                          type="button"
                          className="aa-botinfo-doc-empty-cta"
                          onClick={() => go('docs', entry.path)}
                        >
                          <span>{t('wb.info.editShort')}</span>
                          <ArrowUpRight size={12} strokeWidth={2} aria-hidden />
                        </button>
                      </div>
                    ) : (
                      <div className="aa-botinfo-md">
                        <Markdown
                          body={entry.cleanedBody}
                          ctx={{
                            resolve: (target) => ({ path: target.replace(/\.md$/i, ''), title: target }),
                            open: (path) => openDocQuickPreview({ path }),
                            docPath: entry.path,
                          }}
                        />
                      </div>
                    )}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </section>
    </div>
  )
}
