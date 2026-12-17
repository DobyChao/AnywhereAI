/**
 * Create & Edit Project Modal (Feature 21 — Streamlined Single-Page Create + Dynamic Model/Effort Inheritance):
 *  - Create mode: Single Device + Directory -> Project Name -> Default Execution Agent with live inherited
 *    Model/Effort bar (reads persisted `agent.preferences` -> live device catalog default, never hardcoded;
 *    inline "Change" override synced two-way with `projects/<slug>/config.md`) -> 1-line Smart Default summary
 *    strip with expandable "Customize" panel (Keeper toggle/avatar/doc, existing sessions, MCP, advanced governance).
 *  - Edit mode: preserves 1:1 (deviceId, rootPath), surfaces metadata/agent/model/Keeper/doc bindings directly,
 *    collapsible governance + direct `config.md` link, and Archive Project with ConfirmDialog.
 */
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react'
import { ChevronDown, ChevronRight, FileText, Folder, FolderOpen, RefreshCw } from 'lucide-react'
import type {
  Agent,
  ProjectAutonomyMode,
  ProjectDocMode,
  ProjectPermission,
  ProjectView,
} from '../../data/types'
import type { AgentModeDecl, ProjectCodeWritePolicy } from '../../lib/api/protocol'
import { useLang, useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { projectConfigDocPath } from '../../lib/projectConfig'
import { hubClient, getHub, hubKey, stableHubKey } from '../../lib/api'
import { isApiError } from '../../lib/api/client'
import { effortsOf, useAgentCatalog } from '../../lib/api/catalog'
import { useAgentCommands } from '../../lib/api/commands'
import {
  nativeModeForTier,
  permissionCatalogFor,
  preferredFullModeId,
  tierForNativeMode,
} from '../../../../packages/protocol/src/permission-modes.ts'
import {
  basenameOfPath,
  isPathWithinRoot,
  normalizeProjectDocPath,
  projectsApi,
  resolveDocPathOnModeSelect,
  resolveProjectDocDefault,
  sameWorkspacePath,
  slugifyProjectName,
} from '../../lib/api/projects'
import { removeCachedBotAgent, removeCachedProject, removeCachedSession, useLiveAgents, useLiveDevices, useLiveProjects, useLiveSessions } from '../live/useLive'
import { storeDropSession } from '../live/sessionStore'
import { docSync } from '../live/docSync'
import { errText, isUnsupportedRouteError } from '../live/errors'
import { getMcpStore, useBotMcpBindings, useMcpServers } from '../mcp/mcpStore'
import { BotMcpBindingPicker } from '../../components/mcp/BotMcpBindingPicker'
import { switchBotExecutor } from '../../lib/api/botExecutors'
import {
  buildEqualExecutorGroups,
  pickDefaultExecutorSelection,
  resolveExecutorSelection,
  type ExecutorSelection,
} from '../bots/botExecutorPickerModel'
import { BotExecutorLinePicker } from '../bots/BotExecutorLinePicker'
import { CompactBotAvatarField } from '../bots/CompactBotAvatarField'
import { sessionTitle } from './sessionTitle'
import {
  AutoGrowTextarea,
  Button,
  ConfirmDialog,
  Overlay,
  Pill,
  SelectField,
  Switch,
  cx,
  isQuietCatAgent,
  resolveBotAvatar,
  saveBotAvatar,
  suggestBotAvatar,
  toneHex,
  type BotAvatarSpec,
} from '../../ui'
import { collectProjectBotIds, isDeviceExecutionAgent } from './botUi'
import { DirectoryBrowser } from './DirectoryBrowser'
import { DeleteProjectDialog } from './DeleteProjectDialog'
import { derivePermissionTierFromModeId, resolveModeDesc, resolveModeLabel } from './modeControl'
import { permissionEngineOf, permissionLabel, permissionView } from './permissionLabel'
import { resolveProjectModelDisplay } from './projectModelDefaults'
import './chat-ext.css'

type DeviceWorkspaces = { defaultCwd: string; recentProjects: string[]; home?: string }

export interface ProjectModalProps {
  open: boolean
  mode: 'create' | 'edit'
  project?: ProjectView
  initialDeviceId?: string
  initialRootPath?: string
  initialEnableBot?: boolean
  onClose: () => void
  onOpenDoc?: (path: string) => void
  onCreated?: (project: ProjectView) => void | Promise<void>
  onUpdated?: (project: ProjectView) => void | Promise<void>
  onArchived?: (projectId: string) => void | Promise<void>
  onDeleted?: (projectId: string, deletedSessionIds?: string[]) => void | Promise<void>
}

export function ProjectModal({
  open,
  mode,
  project,
  initialDeviceId,
  initialRootPath,
  initialEnableBot,
  onClose,
  onOpenDoc,
  onCreated,
  onUpdated,
  onArchived,
  onDeleted,
}: ProjectModalProps) {
  const t = useT()
  const lang = useLang()
  const { documentBodies, docs, toast } = useStore()
  const devices = useLiveDevices()
  const agents = useLiveAgents()
  const sessions = useLiveSessions()
  const projects = useLiveProjects({ status: 'active', includeStats: false })

  const eligibleDevices = useMemo(() => {
    const list = devices.raw.filter((d) => !d.revoked && (d.role === 'device' || (Array.isArray(d.agents) && d.agents.length > 0)))
    return list.sort((a, b) => Number(b.online) - Number(a.online))
  }, [devices.raw])

  const projectBotIds = useMemo(() => collectProjectBotIds(projects.data), [projects.data])

  const [deviceId, setDeviceId] = useState(() => (mode === 'edit' && project ? project.deviceId : (initialDeviceId || '')))
  const [rootPath, setRootPath] = useState(() => (mode === 'edit' && project ? project.rootPath : (initialRootPath ?? '')))
  const rootPathRef = useRef(rootPath)
  rootPathRef.current = rootPath
  const rootPathTouchedRef = useRef(mode === 'edit' || Boolean(initialRootPath))
  const [name, setName] = useState(() => (mode === 'edit' && project ? project.name : (initialRootPath ? basenameOfPath(initialRootPath) : '')))
  const [nameTouched, setNameTouched] = useState(() => mode === 'edit' && Boolean(project))
  const [description, setDescription] = useState(() => (mode === 'edit' && project ? (project.description ?? '') : ''))
  const [workspaces, setWorkspaces] = useState<DeviceWorkspaces | null>(null)
  const [browserOpen, setBrowserOpen] = useState(false)
  const [selectedExistingIds, setSelectedExistingIds] = useState<Set<string>>(() => new Set())

  const [enableBot, setEnableBot] = useState(() => (mode === 'edit' && project ? project.hasBot : true))
  const [botName, setBotName] = useState('')
  const [botNameTouched, setBotNameTouched] = useState(false)
  const [defaultAgentId, setDefaultAgentId] = useState(() => (mode === 'edit' && project ? (project.defaultAgentId ?? '') : ''))
  const [docMode, setDocMode] = useState<ProjectDocMode>(() => (mode === 'edit' && project && project.docPath === null ? 'none' : 'create_template'))
  const [docModeTouched, setDocModeTouched] = useState(() => mode === 'edit' && project?.docPath === null)
  const [docPath, setDocPath] = useState(() => (mode === 'edit' && project ? (project.docPath ?? '') : ''))

  const takenAvatars = useMemo(
    () => agents.data.filter((a) => isQuietCatAgent(a) && a.kind !== 'super').map((a) => resolveBotAvatar(a)),
    [agents.data],
  )
  const [avatar, setAvatar] = useState<BotAvatarSpec>(() => suggestBotAvatar('', '', takenAvatars))
  const [avatarTouched, setAvatarTouched] = useState(false)

  const [customOpen, setCustomOpen] = useState(false)
  const [modelOverrideOpen, setModelOverrideOpen] = useState(false)
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [keeperExecExpanded, setKeeperExecExpanded] = useState(false)
  const [keeperExecSelection, setKeeperExecSelection] = useState<ExecutorSelection>({ deviceId: '', agentKey: null })
  const [keeperExecTouched, setKeeperExecTouched] = useState(false)
  const [autonomyMode, setAutonomyMode] = useState<ProjectAutonomyMode>('auto_low_risk')
  const [codeWritePolicy, setCodeWritePolicy] = useState<ProjectCodeWritePolicy>('project_code')
  const [defaultPermission, setDefaultPermission] = useState<ProjectPermission>('full')
  const [defaultModeId, setDefaultModeId] = useState('')
  const [defaultModel, setDefaultModel] = useState('')
  const [defaultEffort, setDefaultEffort] = useState('')
  const [routingHint, setRoutingHint] = useState('')

  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [archiveConfirm, setArchiveConfirm] = useState(false)
  const [deleteConfirm, setDeleteConfirm] = useState(false)

  useEffect(() => {
    if (!open) {
      setArchiveConfirm(false)
      setDeleteConfirm(false)
    }
  }, [open])

  const existingBotId = mode === 'edit' && project?.hasBot && project.botAgentId ? project.botAgentId : null
  const { servers: mcpServers } = useMcpServers(open)
  const liveBotMcp = useBotMcpBindings(existingBotId, Boolean(open && existingBotId))
  const [selectedMcpIds, setSelectedMcpIds] = useState<string[]>([])
  const [mcpOpen, setMcpOpen] = useState(false)

  // Vault `projects/*` docs available locally
  const vaultProjectDocs = useMemo(() => {
    const set = new Set<string>()
    const isSelectableMainDoc = (norm: string) =>
      norm.startsWith('projects/')
      && norm !== 'projects/AGENTS'
      && !norm.endsWith('/config')
      && !norm.includes('/tasks/')
      && !norm.includes('/task-details/')
    for (const key of Object.keys(documentBodies)) {
      const norm = normalizeProjectDocPath(key)
      if (isSelectableMainDoc(norm)) set.add(norm)
    }
    const walk = (nodes: typeof docs) => {
      for (const n of nodes) {
        if (n.type !== 'folder' && !n.virtual) {
          const norm = normalizeProjectDocPath(n.path)
          if (isSelectableMainDoc(norm)) set.add(norm)
        }
        if (n.children) {
          walk(n.children)
        }
      }
    }
    walk(docs)
    return [...set].sort()
  }, [documentBodies, docs])

  // Initialize form state when modal opens
  useEffect(() => {
    if (!open) return
    setError('')
    setBusy(false)
    setArchiveConfirm(false)
    setCustomOpen(false)
    setModelOverrideOpen(false)
    setAdvancedOpen(false)
    setKeeperExecExpanded(false)
    setKeeperExecTouched(false)
    setSelectedMcpIds([])
    setMcpOpen(false)

    if (mode === 'edit' && project) {
      setDeviceId(project.deviceId)
      setRootPath(project.rootPath)
      rootPathTouchedRef.current = true
      setName(project.name)
      setNameTouched(true)
      setDescription(project.description ?? '')
      setEnableBot(initialEnableBot ?? project.hasBot)
      const existingBot = project.botAgentId
        ? agents.data.find((a) => a.id === project.botAgentId || a.id === `${project.botDeviceId ?? ''}:${project.botAgentId}`)
        : undefined
      setBotName(existingBot?.name ?? `${project.name} ${t('projects.modal.keeperSuffix')}`)
      setBotNameTouched(Boolean(existingBot?.name))
      setDefaultAgentId(project.defaultAgentId ?? '')
      const resolved = resolveProjectDocDefault({
        existingDocPath: project.docPath,
        slug: project.slug,
        availableDocs: vaultProjectDocs,
      })
      if (project.docPath === null) {
        setDocMode('none')
        setDocPath('')
        setDocModeTouched(true)
      } else {
        setDocMode(resolved.mode)
        setDocPath(resolved.targetPath)
        setDocModeTouched(false)
      }
      setAvatar(existingBot ? resolveBotAvatar(existingBot) : suggestBotAvatar(project.name, '', takenAvatars))
      setAvatarTouched(Boolean(existingBot))
      setAutonomyMode(project.autonomyMode)
      setCodeWritePolicy(project.codeWritePolicy ?? 'project_code')
      setDefaultPermission(project.defaultPermission)
      setDefaultModeId(project.defaultModeId ?? '')
      setDefaultModel(project.defaultModel ?? '')
      setDefaultEffort(project.defaultEffort ?? '')
      setRoutingHint(project.routingHint ?? '')
      return
    }

    const firstDevice = initialDeviceId || eligibleDevices[0]?.id || ''
    setDeviceId(firstDevice)
    setRootPath(initialRootPath ?? '')
    rootPathTouchedRef.current = Boolean(initialRootPath)
    const derivedName = initialRootPath ? basenameOfPath(initialRootPath) : ''
    setName(derivedName)
    setNameTouched(false)
    setDescription('')
    setEnableBot(true)
    setBotName(derivedName ? `${derivedName} ${t('projects.modal.keeperSuffix')}` : '')
    setBotNameTouched(false)
    setDefaultAgentId('')
    setDocModeTouched(false)
    setDocMode('create_template')
    setDocPath(derivedName ? `projects/${slugifyProjectName(derivedName)}/index` : '')
    setAvatar(suggestBotAvatar(derivedName, '', takenAvatars))
    setAvatarTouched(false)
    setAutonomyMode('auto_low_risk')
    setCodeWritePolicy('project_code')
    setDefaultPermission('full')
    setDefaultModeId('')
    setDefaultModel('')
    setDefaultEffort('')
    setRoutingHint('')
    setSelectedExistingIds(new Set())
  }, [open, mode, project?.id]) // eslint-disable-line react-hooks/exhaustive-deps

  // Fetch workspaces for selected device in create mode
  useEffect(() => {
    if (!open || mode !== 'create' || !deviceId) {
      setWorkspaces(null)
      return
    }
    let dead = false
    void hubClient.get<DeviceWorkspaces>(`/api/v1/devices/${encodeURIComponent(deviceId)}/workspaces`)
      .then((res) => {
        if (dead) return
        setWorkspaces(res)
        if (!rootPathRef.current && !rootPathTouchedRef.current) {
          const candidate = res.recentProjects[0] ?? res.defaultCwd ?? ''
          if (candidate) setRootPath(candidate)
        }
      })
      .catch(() => { if (!dead) setWorkspaces(null) })
    return () => { dead = true }
  }, [open, mode, deviceId]) // eslint-disable-line react-hooks/exhaustive-deps

  // Derive name & botName automatically while untouched
  useEffect(() => {
    if (!open || mode !== 'create' || nameTouched) return
    const nextName = rootPath.trim() ? basenameOfPath(rootPath) : ''
    setName(nextName)
  }, [open, mode, rootPath, nameTouched])

  useEffect(() => {
    if (!open || botNameTouched) return
    setBotName(name.trim() ? `${name.trim()} ${t('projects.modal.keeperSuffix')}` : '')
  }, [open, name, botNameTouched, t])

  useEffect(() => {
    if (!open || avatarTouched) return
    setAvatar(suggestBotAvatar(botName || name, '', takenAvatars))
  }, [open, botName, name, avatarTouched, takenAvatars])

  const effectiveSlug = useMemo(
    () => (mode === 'edit' && project ? project.slug : slugifyProjectName(name.trim() || basenameOfPath(rootPath) || 'project')),
    [mode, project, name, rootPath],
  )

  const docDefault = useMemo(
    () => resolveProjectDocDefault({
      existingDocPath: mode === 'edit' ? project?.docPath : undefined,
      slug: effectiveSlug,
      availableDocs: vaultProjectDocs,
    }),
    [mode, project?.docPath, effectiveSlug, vaultProjectDocs],
  )

  useEffect(() => {
    if (!open || docModeTouched) return
    setDocMode(docDefault.mode)
    setDocPath(docDefault.targetPath)
  }, [open, docModeTouched, docDefault.mode, docDefault.targetPath])

  useEffect(() => {
    if (!open || mode !== 'create' || docMode !== 'create_template') return
    setDocPath(`projects/${effectiveSlug}/index`)
  }, [open, mode, docMode, effectiveSlug])

  const plainDocOptions = useMemo(() => {
    const existing = mode === 'edit' && project?.docPath ? normalizeProjectDocPath(project.docPath) : ''
    if (!existing || vaultProjectDocs.includes(existing)) return vaultProjectDocs
    return [existing, ...vaultProjectDocs]
  }, [mode, project?.docPath, vaultProjectDocs])

  const plainDocValue = docMode === 'none'
    ? ''
    : docMode === 'existing'
      ? docPath
      : (!docModeTouched && mode === 'edit' && project?.docPath
          ? normalizeProjectDocPath(project.docPath)
          : '')

  // Execution agents scoped strictly to `deviceId`
  const deviceAgents = useMemo<Agent[]>(
    () => agents.data.filter((a) => isDeviceExecutionAgent(a, deviceId, projectBotIds)),
    [agents.data, deviceId, projectBotIds],
  )

  useEffect(() => {
    if (!open) return
    if (defaultAgentId && deviceAgents.some((a) => a.id === defaultAgentId || a.id === `${deviceId}:${defaultAgentId}` || a.id.endsWith(':' + defaultAgentId))) return
    setDefaultAgentId(deviceAgents[0]?.id ?? '')
  }, [open, deviceId, deviceAgents, defaultAgentId])

  const selectedExecAgent = useMemo(
    () => deviceAgents.find((a) => a.id === defaultAgentId || a.id.endsWith(':' + defaultAgentId)) ?? deviceAgents[0],
    [deviceAgents, defaultAgentId],
  )
  const devOnline = eligibleDevices.find((d) => d.id === deviceId)?.online ?? true
  const catalog = useAgentCatalog(
    open && devOnline && selectedExecAgent?.deviceId ? selectedExecAgent.id : undefined,
    selectedExecAgent?.deviceId ?? undefined,
  )
  const cmdState = useAgentCommands(
    open && devOnline && selectedExecAgent?.deviceId ? selectedExecAgent.id : undefined,
    selectedExecAgent?.deviceId ?? undefined,
    rootPath.trim() && !rootPath.trim().startsWith('~') ? rootPath.trim() : undefined,
  )
  const models = catalog.data?.models ?? []
  const modelDisplay = useMemo(
    () => resolveProjectModelDisplay({
      agent: selectedExecAgent,
      catalog: catalog.data,
      loading: catalog.loading,
      deviceOnline: devOnline,
      overrideModel: defaultModel,
      overrideEffort: defaultEffort,
    }),
    [selectedExecAgent, catalog.data, catalog.loading, devOnline, defaultModel, defaultEffort],
  )
  const efforts = useMemo(
    () => effortsOf(catalog.data, modelDisplay.effectiveModelId),
    [catalog.data, modelDisplay.effectiveModelId],
  )
  const selectedEngine = useMemo(() => permissionEngineOf(selectedExecAgent), [selectedExecAgent])
  const nativeModes = useMemo<AgentModeDecl[]>(() => {
    const live = cmdState.data?.modes
    if (live && live.length > 0) return live
    const staticCat = permissionCatalogFor(selectedEngine)
    if (staticCat && staticCat.modes.length > 0) {
      return staticCat.modes.map((m) => ({
        id: m.id,
        label: m.label,
        ...(m.description ? { description: m.description } : {}),
      }))
    }
    return []
  }, [cmdState.data?.modes, selectedEngine])

  const effectiveDefaultModeId = useMemo(() => {
    if (nativeModes.length === 0) return ''
    if (defaultModeId && nativeModes.some((m) => m.id === defaultModeId)) return defaultModeId
    if (defaultPermission === 'full') {
      const fullId = preferredFullModeId(nativeModes, selectedEngine)
      if (fullId) return fullId
    }
    const mapped = nativeModeForTier(selectedEngine, defaultPermission)
    if (mapped && nativeModes.some((m) => m.id === mapped)) return mapped
    return nativeModes[0]?.id ?? ''
  }, [nativeModes, defaultModeId, defaultPermission, selectedEngine])

  const handleSelectDefaultAgent = (nextAgentId: string) => {
    if (nextAgentId === defaultAgentId) return
    setDefaultAgentId(nextAgentId)
    setDefaultModel('')
    setDefaultEffort('')
    setDefaultModeId('')
  }

  const handleSelectNativeMode = (nextModeId: string) => {
    setDefaultModeId(nextModeId)
    const tier = tierForNativeMode(selectedEngine, nextModeId) ?? derivePermissionTierFromModeId(nextModeId, defaultPermission)
    setDefaultPermission(tier)
  }

  // Auto-detect matching sessions on `deviceId` inside `rootPath` (never silently swept in; user chooses which to include)
  const matchedSessions = useMemo(() => {
    if (!deviceId || !rootPath.trim()) return []
    return sessions.data.filter((s) => {
      if (s.state === 'archived' || !s.cwd) return false
      if (!s.agentId.startsWith(deviceId + ':')) return false
      const ag = agents.data.find((a) => a.id === s.agentId)
      if (!ag || ag.kind === 'super' || ag.kind === 'server-bot') return false
      return isPathWithinRoot(s.cwd, rootPath)
    })
  }, [sessions.data, agents.data, deviceId, rootPath])
  const matchedSessionsCount = matchedSessions.length

  useEffect(() => {
    setSelectedExistingIds((cur) => {
      if (cur.size === 0) return cur
      const valid = new Set(matchedSessions.map((s) => s.id))
      const next = new Set([...cur].filter((id) => valid.has(id)))
      return next.size === cur.size ? cur : next
    })
  }, [matchedSessions])

  const quickPaths = useMemo(() => {
    if (!workspaces) return []
    const out: string[] = []
    const add = (p?: string) => {
      if (p && !out.some((existing) => sameWorkspacePath(existing, p))) out.push(p)
    }
    for (const p of workspaces.recentProjects) add(p)
    add(workspaces.defaultCwd)
    return out.slice(0, 4)
  }, [workspaces])

  const deviceName = eligibleDevices.find((d) => d.id === deviceId)?.name ?? project?.deviceName ?? deviceId
  const effectiveDocPath = docMode === 'none'
    ? null
    : (docPath.trim() ? normalizeProjectDocPath(docPath) : docDefault.targetPath)

  const wireDefaultAgentId = selectedExecAgent
    ? (selectedExecAgent.id.startsWith(deviceId + ':') ? selectedExecAgent.id.slice(deviceId.length + 1) : selectedExecAgent.id)
    : null

  // Equal-footed Device + Agent options for the Project Keeper Bot itself (any paired device, any available Agent).
  const keeperExecModel = useMemo(
    () => buildEqualExecutorGroups({
      devices: devices.raw,
      agents: agents.data,
      projectDeviceId: deviceId || null,
    }),
    [devices.raw, agents.data, deviceId],
  )
  const effectiveKeeperExecSelection = useMemo<ExecutorSelection>(() => {
    if (keeperExecTouched && keeperExecSelection.deviceId && keeperExecModel.devices.some((d) => d.deviceId === keeperExecSelection.deviceId)) {
      return keeperExecSelection
    }
    return pickDefaultExecutorSelection(keeperExecModel)
  }, [keeperExecTouched, keeperExecSelection, keeperExecModel])
  const selectedKeeperExec = useMemo(
    () => resolveExecutorSelection(keeperExecModel, effectiveKeeperExecSelection),
    [keeperExecModel, effectiveKeeperExecSelection],
  )
  const keeperExecMissing = mode === 'create' && enableBot && keeperExecModel.devices.length > 0 && !selectedKeeperExec.isValidForCreate

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (busy || keeperExecMissing) return
    const cleanName = name.trim()
    const cleanRoot = rootPath.trim()
    if (!deviceId || !cleanRoot || !cleanName) return
    setBusy(true)
    setError('')
    try {
      if (mode === 'create') {
        const res = await projectsApi.create({
          name: cleanName,
          ...(description.trim() ? { description: description.trim() } : {}),
          deviceId,
          rootPath: cleanRoot,
          enableBot,
          collectExisting: false,
          defaultPermission,
          ...(effectiveDefaultModeId ? { defaultModeId: effectiveDefaultModeId } : {}),
          autonomyMode,
          codeWritePolicy,
          ...(wireDefaultAgentId ? { defaultAgentId: wireDefaultAgentId } : {}),
          ...(defaultModel ? { defaultModel } : {}),
          ...(defaultEffort ? { defaultEffort } : {}),
          ...(routingHint.trim() ? { routingHint: routingHint.trim() } : {}),
          ...(enableBot ? {
            botName: (botName.trim() || `${cleanName} ${t('projects.modal.keeperSuffix')}`).slice(0, 120),
            botColor: toneHex(avatar.tone),
            docMode,
            ...(effectiveDocPath ? { docPath: effectiveDocPath } : { docPath: null }),
          } : {
            ...(docMode === 'existing' && effectiveDocPath ? { docPath: effectiveDocPath } : {}),
          }),
        })
        if (selectedExistingIds.size > 0) {
          for (const sid of selectedExistingIds) {
            await projectsApi.setSessionProject(sid, { projectId: res.project.id, pin: 'manual' }).catch(() => undefined)
          }
        }
        if (res.project.botAgentId) {
          saveBotAvatar({ id: res.project.botAgentId, name: botName.trim() || cleanName }, avatar)
          // If the user selected a non-default device or non-DSH Agent for the Project Keeper, rebind it immediately.
          const picked = selectedKeeperExec.agent
          const needsRebind = Boolean(
            picked
            && (
              picked.executorKind !== 'dsh-builtin'
              || (res.project.botDeviceId && picked.deviceId !== res.project.botDeviceId)
            ),
          )
          if (needsRebind && picked) {
            try {
              await switchBotExecutor(res.project.botAgentId, {
                executionMode: picked.executionMode,
                executorKind: picked.executorKind,
                targetDeviceId: picked.deviceId,
                targetAgentId: picked.agentId,
                reason: 'create_project_keeper_executor',
              })
            } catch (switchErr) {
              toast(
                isApiError(switchErr)
                  ? errText(t, switchErr.code, switchErr.details, switchErr.message)
                  : errText(t, 'E_NETWORK'),
                { tone: 'danger' },
              )
            }
          }
          if (selectedMcpIds.length > 0) {
            let bindFailed = 0
            for (const sid of selectedMcpIds) {
              try {
                await getMcpStore().getState().upsertBinding(sid, res.project.botAgentId, { enabled: true })
              } catch {
                bindFailed++
              }
            }
            if (bindFailed > 0) {
              toast(t('mcp.botPicker.bindPartialFail', { n: bindFailed }), { tone: 'danger' })
            }
          }
        }
        void docSync.hydrate().catch(() => undefined)
        await Promise.all([projects.refresh(), sessions.refresh(), agents.refresh()]).catch(() => undefined)
        toast(t('projects.modal.createdToast', { name: res.project.name }), { tone: 'ok' })
        await Promise.resolve(onCreated?.(res.project)).catch(() => undefined)
        onClose()
        return
      }

      if (!project) return
      let updated = await projectsApi.patch(project.id, {
        name: cleanName,
        description: description.trim(),
        ...(cleanRoot && cleanRoot !== project.rootPath ? { rootPath: cleanRoot } : {}),
        defaultAgentId: wireDefaultAgentId,
        defaultPermission,
        defaultModeId: effectiveDefaultModeId || null,
        defaultModel: defaultModel || null,
        defaultEffort: defaultEffort || null,
        routingHint: routingHint.trim(),
        autonomyMode,
        codeWritePolicy,
        ...(!enableBot ? {
          docPath: docMode === 'existing' && effectiveDocPath
            ? effectiveDocPath
            : (!docModeTouched && mode === 'edit' ? project.docPath : null),
        } : {}),
      })
      if (enableBot) {
        updated = await projectsApi.configureBot(project.id, {
          enabled: true,
          docMode,
          docPath: docMode === 'none' ? null : (effectiveDocPath ?? docDefault.targetPath),
          botName: (botName.trim() || `${cleanName} ${t('projects.modal.keeperSuffix')}`).slice(0, 120),
          botColor: toneHex(avatar.tone),
          defaultAgentId: wireDefaultAgentId,
          defaultPermission,
          defaultModeId: effectiveDefaultModeId || null,
          defaultModel: defaultModel || null,
          defaultEffort: defaultEffort || null,
          autonomyMode,
          codeWritePolicy,
          routingHint: routingHint.trim(),
        })
        if (updated.botAgentId) {
          saveBotAvatar({ id: updated.botAgentId, name: botName.trim() || cleanName }, avatar)
          if (!existingBotId && selectedMcpIds.length > 0) {
            let bindFailed = 0
            for (const sid of selectedMcpIds) {
              try {
                await getMcpStore().getState().upsertBinding(sid, updated.botAgentId, { enabled: true })
              } catch {
                bindFailed++
              }
            }
            if (bindFailed > 0) {
              toast(t('mcp.botPicker.bindPartialFail', { n: bindFailed }), { tone: 'danger' })
            }
          }
        }
        if (docMode === 'create_template') {
          void docSync.hydrate().catch(() => undefined)
        }
      } else if (project.hasBot) {
        updated = await projectsApi.configureBot(project.id, { enabled: false })
      }
      void docSync.hydrate().catch(() => undefined)
      await Promise.all([projects.refresh(), sessions.refresh(), agents.refresh()]).catch(() => undefined)
      toast(t('projects.modal.updatedToast', { name: updated.name }), { tone: 'ok' })
      await Promise.resolve(onUpdated?.(updated)).catch(() => undefined)
      onClose()
    } catch (err) {
      if (isApiError(err)) {
        setError(errText(
          t,
          err.code,
          { ...(typeof err.details === 'object' && err.details ? err.details as Record<string, unknown> : {}), scope: 'project' },
          err.message,
        ))
      } else if (err instanceof Error && err.message.trim()) {
        setError(err.message.trim())
      } else {
        setError(errText(t, 'E_NETWORK'))
      }
    } finally {
      setBusy(false)
    }
  }

  const handleArchive = async () => {
    if (!project || busy) return
    setBusy(true)
    setError('')
    try {
      await projectsApi.archive(project.id)
      void docSync.hydrate().catch(() => undefined)
      await Promise.all([projects.refresh(), sessions.refresh(), agents.refresh()]).catch(() => undefined)
      toast(t('projects.modal.archivedToast', { name: project.name }))
      await Promise.resolve(onArchived?.(project.id)).catch(() => undefined)
      onClose()
    } catch (err) {
      setError(isApiError(err)
        ? errText(
            t,
            err.code,
            { ...(typeof err.details === 'object' && err.details ? err.details as Record<string, unknown> : {}), scope: 'project' },
            err.message,
          )
        : errText(t, 'E_NETWORK'))
    } finally {
      setBusy(false)
    }
  }

  const projectChildSessionsCount = useMemo(() => {
    if (!project) return 0
    return sessions.data.filter(
      (s) => s.projectId === project.id && s.id !== project.botSessionId && !s.botId,
    ).length
  }, [project, sessions.data])

  const handleDelete = async (opts: { deleteSessions: boolean }) => {
    if (!project || busy) return
    setBusy(true)
    setError('')
    try {
      const res = await projectsApi.remove(project.id, { deleteSessions: opts.deleteSessions })
      setDeleteConfirm(false)
      removeCachedProject(project.id)
      if (project.botAgentId) removeCachedBotAgent(project.botAgentId, project.botDeviceId)
      const hub = getHub()
      if (hub) {
        const hk = hubKey(hub)
        const persistKey = `live:${stableHubKey(hub)}:sessions`
        const dropIds = new Set<string>(res.deletedSessionIds)
        if (project.botSessionId) dropIds.add(project.botSessionId)
        for (const sid of dropIds) {
          removeCachedSession(hk, sid, persistKey)
          storeDropSession(hk, sid)
        }
      }
      void docSync.hydrate().catch(() => undefined)
      await Promise.all([projects.refresh(), sessions.refresh(), agents.refresh()]).catch(() => undefined)
      toast(t('projects.modal.deletedToast', { name: project.name }), { tone: 'ok' })
      await Promise.resolve(onDeleted?.(project.id, res.deletedSessionIds)).catch(() => undefined)
      onClose()
    } catch (err) {
      setError(isApiError(err)
        ? errText(
            t,
            err.code,
            { ...(typeof err.details === 'object' && err.details ? err.details as Record<string, unknown> : {}), scope: 'project' },
            err.message,
          )
        : errText(t, 'E_NETWORK'))
    } finally {
      setBusy(false)
    }
  }

  const submitLabel = busy
    ? t('common.saving')
    : mode === 'edit'
      ? t('common.save')
      : !enableBot
        ? t('projects.modal.submitPlain')
        : docMode === 'create_template'
          ? t('projects.modal.submitTemplate')
          : t('projects.modal.submitManaged')

  const serverProjectsUnsupported = isUnsupportedRouteError(projects.error)
  const visibleError = error || (serverProjectsUnsupported ? errText(t, 'E_NOT_FOUND', { reason: 'no_such_route', scope: 'project' }, projects.error?.message) : '')

  const noExistingDocs = vaultProjectDocs.length === 0
  const resolvedBotDisplayName = botName.trim() || (name.trim() ? `${name.trim()} ${t('projects.modal.keeperSuffix')}` : t('projects.sidebar.keeper'))
  const modelInheritLead = (() => {
    const agName = selectedExecAgent?.name ?? t('common.agent')
    if (modelDisplay.source === 'override') {
      return { prefix: t('projects.modal.modelSourceOverride'), value: modelDisplay.summary || defaultModel || defaultEffort }
    }
    if (modelDisplay.source === 'preference') {
      return { prefix: t('projects.modal.modelSourcePref'), value: modelDisplay.summary }
    }
    if (modelDisplay.source === 'agent_default') {
      return { prefix: t('projects.modal.modelSourceAgentDefault', { agent: agName }), value: modelDisplay.summary }
    }
    if (modelDisplay.source === 'loading') {
      return { prefix: t('projects.modal.modelSourceLoading', { agent: agName }), value: '' }
    }
    if (modelDisplay.source === 'offline') {
      return { prefix: t('projects.modal.modelSourceOffline', { agent: agName }), value: '' }
    }
    return { prefix: t('projects.modal.modelSourceNative', { agent: agName }), value: '' }
  })()

  const canCustomizeModel = Boolean(selectedExecAgent && (models.length > 0 || defaultModel || defaultEffort))
  const modelDefaultOptLabel = modelDisplay.inheritedModelLabel
    ? t('projects.modal.followDefaultWith', { value: modelDisplay.inheritedModelLabel })
    : t('projects.modal.followDefault')
  const effortDefaultOptLabel = modelDisplay.inheritedEffortLabel
    ? t('projects.modal.followDefaultWith', { value: modelDisplay.inheritedEffortLabel })
    : t('projects.modal.followDefault')

  const agentAndModelSection = deviceId ? (
    <div className="prj-modal-section">
      <div className="prj-modal-row-head">
        <label className="field-label">{t('projects.modal.defaultAgentShort')}</label>
        <span className="prj-modal-meta">{t('projects.modal.onDevice', { device: deviceName })}</span>
      </div>

      {deviceAgents.length > 0 ? (
        <div className="prj-agent-pills" role="radiogroup" aria-label={t('projects.modal.defaultAgent', { device: deviceName })}>
          {deviceAgents.map((a) => {
            const active = selectedExecAgent?.id === a.id
            return (
              <button
                key={a.id}
                type="button"
                role="radio"
                aria-checked={active}
                disabled={busy}
                className={cx('prj-agent-pill', active && 'is-active')}
                onClick={() => handleSelectDefaultAgent(a.id)}
              >
                {a.name}
              </button>
            )
          })}
        </div>
      ) : (
        <div className="prj-model-bar is-muted">{t('projects.modal.noDeviceAgents')}</div>
      )}

      {selectedExecAgent && (
        <div className={cx('prj-model-bar', modelDisplay.isOverride && 'is-override')}>
          <div className="prj-model-bar-head">
            <span className="prj-model-bar-copy">
              <span className="prj-model-bar-prefix">{modelInheritLead.prefix}</span>
              {modelInheritLead.value && <strong className="prj-model-bar-val">{modelInheritLead.value}</strong>}
            </span>
            <div className="prj-model-bar-acts">
              {canCustomizeModel ? (
                <button
                  type="button"
                  className="prj-inline-toggle"
                  aria-expanded={modelOverrideOpen}
                  disabled={busy}
                  onClick={() => setModelOverrideOpen((v) => !v)}
                >
                  <span>{modelOverrideOpen ? t('projects.modal.collapse') : t('projects.modal.changeModel')}</span>
                  {modelOverrideOpen ? <ChevronDown size={13} aria-hidden /> : <ChevronRight size={13} aria-hidden />}
                </button>
              ) : devOnline && !catalog.loading ? (
                <button
                  type="button"
                  className="prj-inline-toggle"
                  disabled={busy}
                  onClick={() => void catalog.refresh()}
                >
                  <RefreshCw size={12} aria-hidden />
                  <span>{t('common.retry')}</span>
                </button>
              ) : null}
            </div>
          </div>

          {modelOverrideOpen && canCustomizeModel && (
            <div className="prj-model-bar-body">
              <div className="prj-modal-grid-2">
                <div className="prj-modal-field">
                  <label className="field-label" htmlFor="prj-model">{t('chat.bot.model')}</label>
                  <SelectField
                    id="prj-model"
                    value={defaultModel}
                    disabled={busy}
                    ariaLabel={t('chat.bot.model')}
                    sheetTitle={t('chat.bot.model')}
                    options={[
                      { value: '', label: modelDefaultOptLabel },
                      ...models.map((m) => ({ value: m.id, label: m.name ?? m.id })),
                    ]}
                    onChange={(v) => { setDefaultModel(v); setDefaultEffort('') }}
                  />
                </div>
                {efforts.length > 0 && (
                  <div className="prj-modal-field">
                    <label className="field-label" htmlFor="prj-effort">{t('chat.bot.effort')}</label>
                    <SelectField
                      id="prj-effort"
                      value={defaultEffort}
                      disabled={busy}
                      ariaLabel={t('chat.bot.effort')}
                      sheetTitle={t('chat.bot.effort')}
                      options={[
                        { value: '', label: effortDefaultOptLabel },
                        ...efforts.map((x) => ({ value: x.id, label: x.name ?? x.id })),
                      ]}
                      onChange={setDefaultEffort}
                    />
                  </div>
                )}
              </div>
              <div className="prj-model-bar-foot">
                <span className="prj-adv-sub">{t('projects.modal.modelDocNote')}</span>
                {modelDisplay.isOverride && (
                  <button
                    type="button"
                    className="prj-inline-toggle"
                    disabled={busy}
                    onClick={() => { setDefaultModel(''); setDefaultEffort('') }}
                  >
                    {t('projects.modal.resetModelDefault')}
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  ) : null

  const matchedSessionsSection = mode === 'create' && matchedSessions.length > 0 ? (
    <div className="prj-collect-box">
      <div className="prj-collect-head">
        <span className="prj-collect-title">
          {t('projects.modal.collectPickTitle', { n: selectedExistingIds.size, total: matchedSessions.length })}
        </span>
        <button
          type="button"
          className="prj-collect-toggle"
          disabled={busy}
          onClick={() => {
            if (selectedExistingIds.size === matchedSessions.length) setSelectedExistingIds(new Set())
            else setSelectedExistingIds(new Set(matchedSessions.map((s) => s.id)))
          }}
        >
          {selectedExistingIds.size === matchedSessions.length ? t('chat.import.clearSel') : t('chat.import.selectAll')}
        </button>
      </div>
      <div className="prj-collect-list">
        {matchedSessions.map((s) => {
          const ag = agents.data.find((a) => a.id === s.agentId)
          const checked = selectedExistingIds.has(s.id)
          return (
            <label key={s.id} className="prj-collect-row">
              <input
                type="checkbox"
                checked={checked}
                disabled={busy}
                onChange={(ev) => {
                  setSelectedExistingIds((cur) => {
                    const next = new Set(cur)
                    if (ev.target.checked) next.add(s.id)
                    else next.delete(s.id)
                    return next
                  })
                }}
              />
              <span className="prj-collect-name clamp-1">{sessionTitle(s.title, t)}</span>
              {ag && <span className="prj-collect-agent">{ag.name}</span>}
            </label>
          )
        })}
      </div>
    </div>
  ) : null

  const keeperDocAndMcpFields = (
    <>
      {enableBot ? (
        <div className="prj-flat-group">
          <CompactBotAvatarField
            id="prj-bot-name"
            label={t('projects.modal.botName')}
            name={botName}
            onNameChange={(next) => { setBotName(next); setBotNameTouched(true) }}
            placeholder={name.trim() ? `${name.trim()} ${t('projects.modal.keeperSuffix')}` : t('projects.modal.botName')}
            avatar={avatar}
            onAvatarChange={(next) => { setAvatar(next); setAvatarTouched(true) }}
            disabled={busy}
            maxLength={80}
          />

          <div className="prj-doc-selector">
            <label className="field-label">{t('projects.modal.docLabel')}</label>
            <div className="prj-doc-tabs" role="radiogroup" aria-label={t('projects.modal.docLabel')}>
              {([
                ['existing', t('projects.modal.docExisting')],
                ['create_template', t('projects.modal.docCreateTemplate')],
                ['none', t('projects.modal.docNone')],
              ] as const).map(([m, label]) => {
                const disabledOpt = m === 'existing' && noExistingDocs
                return (
                  <button
                    key={m}
                    type="button"
                    role="radio"
                    aria-checked={docMode === m}
                    disabled={disabledOpt || busy}
                    className={cx('prj-doc-tab', docMode === m && 'is-active')}
                    onClick={() => {
                      setDocMode(m)
                      setDocModeTouched(true)
                      setDocPath(resolveDocPathOnModeSelect({
                        nextMode: m,
                        currentDocPath: docPath,
                        effectiveSlug,
                        matchedDocPath: docDefault.matchedPath,
                        availableDocs: vaultProjectDocs,
                      }))
                    }}
                  >
                    {label}
                  </button>
                )
              })}
            </div>

            {docMode === 'existing' && (
              <div className="prj-doc-detail">
                <SelectField
                  mono
                  value={docPath || docDefault.matchedPath || vaultProjectDocs[0] || ''}
                  disabled={busy}
                  ariaLabel={t('projects.modal.docExisting')}
                  sheetTitle={t('projects.modal.docExisting')}
                  options={vaultProjectDocs.map((p) => ({ value: p, label: `${p}.md` }))}
                  onChange={setDocPath}
                />
              </div>
            )}

            {docMode === 'create_template' && (
              <div className="prj-doc-detail">
                <span className="prj-mono">{(docPath || `projects/${effectiveSlug}/index`)}.md</span>
              </div>
            )}
          </div>

          {(existingBotId ? mcpServers.length > 0 : mcpServers.some((s) => s.enabled)) && (
            <div className="prj-modal-field">
              <div className="row between gap-2">
                <label className="field-label">{t('mcp.botPicker.title')}</label>
                {(existingBotId
                  ? liveBotMcp.bindings.filter((b) => b.enabled).length
                  : selectedMcpIds.length) > 0 && (
                  <Pill tone="accent">
                    {existingBotId
                      ? liveBotMcp.bindings.filter((b) => b.enabled).length
                      : selectedMcpIds.length}
                  </Pill>
                )}
              </div>
              {existingBotId ? (
                <BotMcpBindingPicker mode="live" agentId={existingBotId} />
              ) : (
                <BotMcpBindingPicker
                  mode="draft"
                  selectedServerIds={selectedMcpIds}
                  disabled={busy}
                  onChange={setSelectedMcpIds}
                />
              )}
            </div>
          )}
        </div>
      ) : (
        plainDocOptions.length > 0 && (
          <div className="prj-modal-field">
            <label className="field-label" htmlFor="prj-plain-doc">{t('projects.modal.plainDocOptional')}</label>
            <SelectField
              id="prj-plain-doc"
              mono
              value={plainDocValue}
              disabled={busy}
              ariaLabel={t('projects.modal.plainDocOptional')}
              sheetTitle={t('projects.modal.plainDocOptional')}
              options={[
                { value: '', label: t('projects.modal.docNone') },
                ...plainDocOptions.map((p) => ({ value: p, label: `${p}.md` })),
              ]}
              onChange={(v) => {
                if (v) { setDocMode('existing'); setDocPath(v); setDocModeTouched(true) }
                else { setDocMode('none'); setDocPath(''); setDocModeTouched(true) }
              }}
            />
          </div>
        )
      )}
    </>
  )

  const codeWritePolicyField = (
    <div className="prj-modal-field" data-testid="project-code-write-policy">
      <span className="field-label">{t('projects.modal.codeWritePolicyTitle')}</span>
      <div className="prj-policy-opts" role="radiogroup" aria-label={t('projects.modal.codeWritePolicyTitle')}>
        {(['project_code', 'repo_markdown', 'vault_only'] as const).map((policy) => (
          <button
            key={policy}
            type="button"
            role="radio"
            aria-checked={codeWritePolicy === policy}
            disabled={busy}
            data-testid={`code-write-policy-${policy}`}
            className={cx('prj-policy-opt', codeWritePolicy === policy && 'is-active')}
            onClick={() => setCodeWritePolicy(policy)}
          >
            <span className="prj-policy-opt-title">{t(`projects.codeWritePolicy.${policy}`)}</span>
            <span className="prj-policy-opt-desc">{t(`projects.codeWritePolicy.${policy}.desc`)}</span>
          </button>
        ))}
      </div>
    </div>
  )

  const governanceFields = (
    <div className="prj-flat-group">
      <div className="prj-adv-row">
        <span className="field-label">{t('projects.modal.autonomyTitle')}</span>
        <div className="prj-seg" role="radiogroup" aria-label={t('projects.modal.autonomyTitle')}>
          {(['auto_low_risk', 'ask_all'] as const).map((m) => (
            <button
              key={m}
              type="button"
              role="radio"
              aria-checked={autonomyMode === m}
              className={cx('prj-seg-btn', autonomyMode === m && 'is-active')}
              onClick={() => setAutonomyMode(m)}
            >
              {t(`projects.autonomy.${m}`)}
            </button>
          ))}
        </div>
      </div>

      {mode === 'create' && codeWritePolicyField}

      <div className="prj-modal-field">
        <label className="field-label" htmlFor="prj-perm">{t('projects.modal.defaultPerm')}</label>
        {nativeModes.length > 0 ? (
          <SelectField
            id="prj-perm"
            value={effectiveDefaultModeId}
            disabled={busy}
            ariaLabel={t('projects.modal.defaultPerm')}
            sheetTitle={t('projects.modal.defaultPerm')}
            options={nativeModes.map((m) => ({
              value: m.id,
              label: resolveModeLabel(m, t),
              meta: m.id,
              hint: resolveModeDesc(m, t),
            }))}
            onChange={handleSelectNativeMode}
          />
        ) : (
          <SelectField
            id="prj-perm"
            value={defaultPermission}
            disabled={busy}
            ariaLabel={t('projects.modal.defaultPerm')}
            sheetTitle={t('projects.modal.defaultPerm')}
            options={(['full', 'write', 'read'] as const).map((perm) => ({
              value: perm,
              label: permissionLabel(permissionView({ engine: selectedEngine, tier: perm }), t),
            }))}
            onChange={(v) => { setDefaultPermission(v as ProjectPermission); setDefaultModeId('') }}
          />
        )}
      </div>

      <div className="prj-modal-field">
        <label className="field-label" htmlFor="prj-routing-hint">{t('projects.modal.routingHint')}</label>
        <AutoGrowTextarea
          id="prj-routing-hint"
          className="textarea"
          minRows={2}
          maxLength={1000}
          disabled={busy}
          placeholder={t('projects.modal.routingHintPh')}
          value={routingHint}
          onChange={(e) => setRoutingHint(e.target.value)}
        />
      </div>

      {mode === 'edit' && project && (
        <div className="prj-doc-detail">
          <FileText size={13} aria-hidden />
          <span className="prj-mono grow">
            {(project.configDocPath || projectConfigDocPath(project.docPath, project.slug))}.md
          </span>
          {onOpenDoc && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={busy}
              onClick={() => onOpenDoc(project.configDocPath || projectConfigDocPath(project.docPath, project.slug))}
            >
              {t('projects.modal.openConfigDoc')}
            </Button>
          )}
        </div>
      )}
    </div>
  )

  return (
    <>
      <Overlay
        open={open}
        onClose={() => !busy && onClose()}
        title={mode === 'create' ? t('projects.modal.createTitle') : t('projects.modal.editTitle')}
        wide={mode === 'edit'}
      >
        <form className="prj-modal-form" onSubmit={(e) => void submit(e)}>
          {/* 1. Directory */}
          <div className="prj-modal-section">
            <div className="prj-modal-row-head">
              <label className="field-label">{t('projects.modal.dirLabel')}</label>
              {mode === 'create' ? (
                <div className="prj-seg" role="tablist" aria-label={t('projects.modal.deviceLabel')}>
                  {eligibleDevices.map((d) => (
                    <button
                      key={d.id}
                      type="button"
                      role="tab"
                      aria-selected={deviceId === d.id}
                      className={cx('prj-seg-btn', deviceId === d.id && 'is-active')}
                      onClick={() => { rootPathTouchedRef.current = false; setDeviceId(d.id); setRootPath('') }}
                    >
                      {d.name}
                    </button>
                  ))}
                </div>
              ) : (
                <span className="prj-modal-readonly-pill">{deviceName}</span>
              )}
            </div>

            <div className="prj-path-input-row">
              <input
                className="input prj-mono"
                value={rootPath}
                disabled={busy}
                placeholder="/Users/you/code/project"
                aria-label={t('projects.modal.rootPath')}
                data-testid="prj-root-path-input"
                onChange={(e) => { rootPathTouchedRef.current = true; setRootPath(e.target.value) }}
              />
              <Button
                type="button"
                variant="secondary"
                size="sm"
                icon={FolderOpen}
                disabled={!deviceId || busy}
                onClick={() => setBrowserOpen(true)}
              >
                {t('projects.modal.browse')}
              </Button>
            </div>

            {mode === 'create' && quickPaths.length > 0 && (
              <div className="prj-path-picks is-compact">
                {quickPaths.map((p) => {
                  const selected = sameWorkspacePath(rootPath, p)
                  return (
                    <button
                      key={p}
                      type="button"
                      title={p}
                      className={cx('prj-path-pick prj-path-chip', selected && 'is-active')}
                      onClick={() => { rootPathTouchedRef.current = true; setRootPath(p) }}
                    >
                      <Folder size={12} aria-hidden />
                      <span className="clamp-1">{basenameOfPath(p)}</span>
                    </button>
                  )
                })}
              </div>
            )}
            {mode === 'edit' && project && !sameWorkspacePath(rootPath, project.rootPath) && (
              <span className="settings-hint" data-testid="prj-root-path-changed-hint">
                {t('projects.modal.rootPathChangedHint')}
              </span>
            )}
          </div>

          {/* 2. Name (+ Description in edit mode) */}
          {mode === 'create' ? (
            <div className="prj-modal-field">
              <label className="field-label" htmlFor="prj-name-input">{t('projects.modal.name')}</label>
              <input
                id="prj-name-input"
                className="input"
                value={name}
                maxLength={120}
                disabled={busy}
                placeholder={t('projects.modal.namePh')}
                onChange={(e) => { setName(e.target.value); setNameTouched(true) }}
              />
            </div>
          ) : (
            <div className="prj-modal-grid-2">
              <div className="prj-modal-field">
                <label className="field-label" htmlFor="prj-name-input">{t('projects.modal.name')}</label>
                <input
                  id="prj-name-input"
                  className="input"
                  value={name}
                  maxLength={120}
                  disabled={busy}
                  placeholder={t('projects.modal.namePh')}
                  onChange={(e) => { setName(e.target.value); setNameTouched(true) }}
                />
              </div>
              <div className="prj-modal-field">
                <label className="field-label" htmlFor="prj-desc-input">{t('projects.modal.description')}</label>
                <input
                  id="prj-desc-input"
                  className="input"
                  value={description}
                  maxLength={500}
                  disabled={busy}
                  placeholder={t('projects.modal.descriptionPh')}
                  onChange={(e) => setDescription(e.target.value)}
                />
              </div>
            </div>
          )}

          {/* 3. Project Keeper (unique toggle + lightweight 1-line executor picker) */}
          <div className="prj-keeper-block">
            <div className="row between gap-2">
              <span className="field-label" style={{ margin: 0 }}>{t('projects.modal.enableBot')}</span>
              <Switch
                checked={enableBot}
                onChange={(v) => setEnableBot(v)}
                label={t('projects.modal.enableBot')}
              />
            </div>

            {mode === 'create' && enableBot && keeperExecModel.devices.length > 0 && (
              <BotExecutorLinePicker
                model={keeperExecModel}
                selection={effectiveKeeperExecSelection}
                onChange={(next) => {
                  setKeeperExecSelection(next)
                  setKeeperExecTouched(true)
                }}
                expanded={keeperExecExpanded || keeperExecMissing}
                onToggleExpanded={() => setKeeperExecExpanded((v) => !v)}
                label={t('projects.modal.keeperRunOn')}
                disabled={busy}
                onOpenDevices={() => {
                  onClose()
                  if (typeof window !== 'undefined') window.location.hash = '#/settings/devices'
                }}
                testId="create-project-keeper-executor-picker"
              />
            )}
          </div>

          {/* Create Mode: Single flat "More settings" disclosure (zero nested folds, zero duplicate toggles) */}
          {mode === 'create' ? (
            <div className="prj-summary-card">
              <button
                type="button"
                className="prj-more-toggle"
                aria-expanded={customOpen}
                disabled={busy}
                onClick={() => setCustomOpen((v) => !v)}
              >
                {customOpen ? <ChevronDown size={13} aria-hidden /> : <ChevronRight size={13} aria-hidden />}
                <span>{t('projects.modal.moreSettings')}</span>
                {!customOpen && matchedSessionsCount > 0 && (
                  <Pill>{t('projects.modal.matchedSessionsBadge', { n: matchedSessionsCount })}</Pill>
                )}
              </button>

              {customOpen && (
                <div className="prj-summary-body">
                  {agentAndModelSection}
                  <div className="prj-modal-field">
                    <label className="field-label" htmlFor="prj-desc-input">{t('projects.modal.description')}</label>
                    <input
                      id="prj-desc-input"
                      className="input"
                      value={description}
                      maxLength={500}
                      disabled={busy}
                      placeholder={t('projects.modal.descriptionPh')}
                      onChange={(e) => setDescription(e.target.value)}
                    />
                  </div>
                  {matchedSessionsSection}
                  {keeperDocAndMcpFields}
                  {governanceFields}
                </div>
              )}
            </div>
          ) : (
            <>
              {keeperDocAndMcpFields}
              {codeWritePolicyField}
              <div className="prj-adv-wrap">
                <button
                  type="button"
                  className="prj-more-toggle"
                  aria-expanded={advancedOpen}
                  disabled={busy}
                  onClick={() => setAdvancedOpen((v) => !v)}
                >
                  {advancedOpen ? <ChevronDown size={13} aria-hidden /> : <ChevronRight size={13} aria-hidden />}
                  <span>{t('projects.modal.moreSettings')}</span>
                </button>
                {advancedOpen && (
                  <div className="prj-summary-body">
                    {agentAndModelSection}
                    {governanceFields}
                  </div>
                )}
              </div>
            </>
          )}

          {visibleError && <p className="chat-bot-error" role="alert">{visibleError}</p>}

          <div className="prj-modal-footer">
            {mode === 'edit' && project && (
              <div className="prj-modal-footer-danger">
                <Button type="button" variant="secondary" size="sm" disabled={busy} onClick={() => setArchiveConfirm(true)}>
                  {t('projects.menu.archive')}
                </Button>
                <Button
                  type="button"
                  variant="danger"
                  size="sm"
                  data-testid="project-modal-delete-btn"
                  disabled={busy}
                  onClick={() => setDeleteConfirm(true)}
                >
                  {t('projects.menu.delete')}
                </Button>
              </div>
            )}
            <span className="grow" />
            <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
              {t('common.cancel')}
            </Button>
            <Button
              type="submit"
              variant="primary"
              data-testid="create-project-submit"
              disabled={busy || !deviceId || !rootPath.trim() || !name.trim() || keeperExecMissing}
            >
              {submitLabel}
            </Button>
          </div>
        </form>
      </Overlay>

      <DirectoryBrowser
        open={browserOpen}
        deviceId={deviceId || undefined}
        startPath={rootPath || workspaces?.defaultCwd}
        onClose={() => setBrowserOpen(false)}
        onOpen={(picked) => { setBrowserOpen(false); rootPathTouchedRef.current = true; setRootPath(picked) }}
      />

      {mode === 'edit' && project && (
        <>
          <ConfirmDialog
            open={archiveConfirm}
            danger
            title={t('projects.archive.title', { name: project.name })}
            body={t('projects.archive.body', { name: project.name })}
            confirmLabel={t('projects.menu.archive')}
            onConfirm={() => void handleArchive()}
            onClose={() => setArchiveConfirm(false)}
          />
          <DeleteProjectDialog
            open={deleteConfirm}
            project={project}
            childSessionCount={projectChildSessionsCount}
            busy={busy}
            onConfirm={(opts) => void handleDelete(opts)}
            onClose={() => setDeleteConfirm(false)}
          />
        </>
      )}
    </>
  )
}
