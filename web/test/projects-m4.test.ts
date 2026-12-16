import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { build, type Plugin } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')

const makeTestPlugin = (opts?: { inlinePortal?: boolean; emptyStore?: boolean }): Plugin => ({
  name: 'test-web-shim',
  setup(b) {
    b.onResolve({ filter: /\.module\.css$/ }, (args) => ({
      path: args.path,
      namespace: 'css-module',
    }))
    b.onLoad({ filter: /.*/, namespace: 'css-module' }, () => ({
      contents: 'export default new Proxy({}, { get: (_t, p) => String(p) });',
      loader: 'js',
    }))
    if (opts?.emptyStore) {
      b.onLoad({ filter: /src\/lib\/store\.tsx$/ }, () => ({
        contents: 'export const useStore = () => ({ documentBodies: {}, docs: [], toast: () => {} });',
        loader: 'ts',
      }))
    }
    if (opts?.inlinePortal) {
      b.onLoad({ filter: /src\/ui\/index\.tsx$/ }, (args) => ({
        contents: readFileSync(args.path, 'utf8')
          .replace("import { createPortal } from 'react-dom'", 'const createPortal = (node: ReactNode) => node')
          .replace('document.body', 'null as unknown as Element'),
        loader: 'tsx',
      }))
      b.onLoad({ filter: /dsh-client-ui-primitives[\\/]lib[\\/]index\.js$/ }, (args) => ({
        contents: readFileSync(args.path, 'utf8')
          .replace('import { createPortal } from "react-dom";', 'const createPortal = (node) => node;')
          .replaceAll('document.body', 'null'),
        loader: 'js',
      }))
    }
    b.onResolve({ filter: /\.svg\?raw$/ }, (args) => ({
      path: resolve(args.resolveDir, args.path.replace(/\?raw$/, '')),
      namespace: 'raw-svg',
    }))
    b.onLoad({ filter: /.*/, namespace: 'raw-svg' }, (args) => ({
      contents: readFileSync(args.path, 'utf8'),
      loader: 'text',
    }))
    b.onLoad({ filter: /src\/lib\/i18n\.tsx$/ }, (args) => {
      const zhNames = readdirSync(resolve(webRoot, 'src/i18n/zh')).filter((f) => f.endsWith('.ts'))
      const enNames = readdirSync(resolve(webRoot, 'src/i18n/en')).filter((f) => f.endsWith('.ts'))
      const imports = [
        ...zhNames.map((f, i) => `import zh_${i} from '../i18n/zh/${f}'`),
        ...enNames.map((f, i) => `import en_${i} from '../i18n/en/${f}'`),
      ].join('\n')
      const zhObj = `{ ${zhNames.map((f, i) => `'${f}': zh_${i}`).join(', ')} }`
      const enObj = `{ ${enNames.map((f, i) => `'${f}': en_${i}`).join(', ')} }`
      const src = readFileSync(args.path, 'utf8')
        .replace(/import\.meta\.glob\(['"]\.\.\/i18n\/zh\/\*\.ts['"][^)]*\)/, zhObj)
        .replace(/import\.meta\.glob\(['"]\.\.\/i18n\/en\/\*\.ts['"][^)]*\)/, enObj)
      return { contents: `${imports}\n${src}`, loader: 'tsx' }
    })
    b.onLoad({ filter: /src\/lib\/pagePreload\.ts$/ }, (args) => ({
      contents: readFileSync(args.path, 'utf8').replace(/import\.meta\.glob\([^)]*\)/g, '{}'),
      loader: 'ts',
    }))
  },
})

const cjsBanner = `import { createRequire as __aaCreateRequire } from 'node:module'; const require = __aaCreateRequire(${JSON.stringify('file://' + resolve(webRoot, 'package.json'))});`

const loadTs = async <T = Record<string, unknown>>(rel: string, banner?: string): Promise<T> => {
  const entry = resolve(here, rel)
  const out = await build({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    plugins: [makeTestPlugin()],
    loader: { '.css': 'empty', '.svg': 'text' },
    alias: { zod: resolve(here, '../node_modules/zod') },
    define: { 'import.meta.env': '{}', 'process.env.NODE_ENV': '"production"' },
    banner: { js: `${cjsBanner}${banner ? `\n${banner}` : ''}` },
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<T>
}

const loadInlineTsx = async <T = Record<string, unknown>>(
  code: string,
  opts?: { inlinePortal?: boolean; emptyStore?: boolean },
): Promise<T> => {
  const out = await build({
    stdin: {
      contents: code,
      resolveDir: webRoot,
      loader: 'tsx',
    },
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    plugins: [makeTestPlugin(opts)],
    loader: { '.css': 'empty', '.svg': 'text' },
    alias: { zod: resolve(webRoot, 'node_modules/zod') },
    define: { 'import.meta.env': '{}', 'process.env.NODE_ENV': '"production"' },
    banner: { js: cjsBanner },
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<T>
}

const flush = (ms = 25) => new Promise<void>((r) => setTimeout(r, ms))

function makeFakeSource(url: string) {
  const listeners = new Map<string, ((ev: { data?: string; lastEventId?: string }) => void)[]>()
  return {
    url,
    closed: false,
    onopen: null as ((ev: unknown) => void) | null,
    onerror: null as ((ev: unknown) => void) | null,
    addEventListener(type: string, cb: (ev: { data?: string; lastEventId?: string }) => void) {
      listeners.set(type, [...(listeners.get(type) ?? []), cb])
    },
    emit(type: string, payload: unknown, lastEventId = '') {
      const data = typeof payload === 'string' ? payload : JSON.stringify(payload)
      for (const cb of listeners.get(type) ?? []) cb({ data, lastEventId })
    },
    close() { this.closed = true },
  }
}

function sampleProject(overrides: Record<string, unknown> = {}) {
  return {
    id: 'prj_1',
    name: 'AnywhereAI',
    slug: 'anywhere-ai',
    description: 'Core platform',
    status: 'active',
    deviceId: 'dev_mac',
    rootPath: '/Users/dev/AnywhereAI',
    docPath: 'projects/anywhere-ai',
    botAgentId: 'ag_bot_1',
    botDeviceId: 'dev_mac',
    botSessionId: 'ses_bot_1',
    defaultAgentId: 'claude',
    defaultPermission: 'write',
    defaultModel: null,
    defaultEffort: null,
    routingHint: 'Prefer Claude for UI',
    autonomyMode: 'auto_low_risk',
    statusSummary: 'Working on M4',
    statusMeta: {},
    createdAt: 1000,
    updatedAt: 2000,
    archivedAt: null,
    deviceName: 'MacBook Pro',
    deviceOnline: true,
    hasBot: true,
    stats: { totalSessions: 2, runningSessions: 1, waitingSessions: 1, pendingApprovals: 1 },
    ...overrides,
  }
}

test('projectsApi wraps CRUD/bot/collect/board endpoints and maps Project error codes symmetrically', async () => {
  const { HubClient, isApiError } = await loadTs<typeof import('../src/lib/api/client.ts')>('../src/lib/api/client.ts')
  const { createProjectsApi, PROJECT_BOT_MUTATION_TIMEOUT_MS } = await loadTs<typeof import('../src/lib/api/projects.ts')>('../src/lib/api/projects.ts')
  assert.ok(PROJECT_BOT_MUTATION_TIMEOUT_MS >= 60_000, 'project bot mutations must use an extended timeout (> 15 s default)')
  const { errText } = await loadTs<typeof import('../src/features/live/errors.ts')>('../src/features/live/errors.ts')
  const { default: enLive } = await loadTs<{ default: Record<string, string> }>('../src/i18n/en/live.ts')
  const { default: zhLive } = await loadTs<{ default: Record<string, string> }>('../src/i18n/zh/live.ts')

  const calls: { url: string; method: string; body?: string }[] = []
  let nextResponse: { status: number; json: unknown } = { status: 200, json: { projects: [sampleProject()] } }

  const client = new HubClient({
    hub: () => ({ url: 'http://hub.local', token: 'tok_test' }),
    fetch: async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      calls.push({ url, method: init?.method ?? 'GET', ...(typeof init?.body === 'string' ? { body: init.body } : {}) })
      return new Response(JSON.stringify(nextResponse.json), {
        status: nextResponse.status,
        headers: { 'content-type': 'application/json' },
      })
    },
    sleep: async () => {},
  })

  const api = createProjectsApi(client)

  const list = await api.list({ status: 'active', includeStats: true })
  assert.equal(list.length, 1)
  assert.equal(list[0]!.id, 'prj_1')
  assert.equal(calls[0]!.url, 'http://hub.local/api/v1/projects?status=active&includeStats=true')

  nextResponse = { status: 201, json: { project: sampleProject(), collectedSessions: 2, collectedSessionIds: ['s1', 's2'] } }
  const created = await api.create({ deviceId: 'dev_mac', rootPath: '/Users/dev/AnywhereAI', enableBot: true, docMode: 'create_template' })
  assert.equal(created.collectedSessions, 2)
  assert.equal(calls[1]!.method, 'POST')

  nextResponse = { status: 200, json: { project: sampleProject({ name: 'Renamed' }) } }
  const patched = await api.patch('prj_1', { name: 'Renamed' })
  assert.equal(patched.name, 'Renamed')
  assert.equal(calls[2]!.method, 'PATCH')

  nextResponse = { status: 200, json: { project: sampleProject({ hasBot: false, botAgentId: null, botSessionId: null }) } }
  const botOff = await api.configureBot('prj_1', { enabled: false })
  assert.equal(botOff.hasBot, false)
  assert.equal(calls[3]!.url, 'http://hub.local/api/v1/projects/prj_1/bot')

  nextResponse = { status: 200, json: { session: { id: 'ses_1', deviceId: 'dev_mac', agentId: 'claude', title: 'T', state: 'idle', startedBy: 'you', writes: true, createdAt: 1, lastAt: 2, projectId: 'prj_1', projectPin: 'manual' } } }
  const moved = await api.setSessionProject('ses_1', { projectId: 'prj_1', pin: 'manual' })
  assert.equal(moved.projectId, 'prj_1')
  assert.equal(calls[4]!.url, 'http://hub.local/api/v1/sessions/ses_1/project')

  nextResponse = {
    status: 200,
    json: {
      project: sampleProject(),
      deviceOnline: true,
      effectiveTier: 'act',
      agents: [{ id: 'claude', kind: 'cli', name: 'Claude Code', state: 'ready' }],
      sessions: [{ id: 'ses_1', agentId: 'claude', title: 'Fix bug', cwd: '/Users/dev/AnywhereAI', state: 'running', writes: true, lastAt: 2000, pendingCount: 0, projectPin: 'auto' }],
      waitingApprovals: [],
      docOverview: { path: 'projects/anywhere-ai', exists: true, revision: 3 },
    },
  }
  const board = await api.getBoard('prj_1')
  assert.ok(board)
  assert.equal(board.effectiveTier, 'act')
  assert.equal(board.docOverview.revision, 3)

  nextResponse = { status: 200, json: { project: sampleProject({ status: 'archived' }) } }
  const archived = await api.archive('prj_1')
  assert.equal(archived.status, 'archived')
  assert.equal(calls[6]!.method, 'DELETE')

  const makeT = (dict: Record<string, string>) => (k: string, vars?: Record<string, string | number>) => {
    let v = dict[k] ?? k
    if (vars) for (const [vk, vv] of Object.entries(vars)) v = v.replaceAll(`{${vk}}`, String(vv))
    return v
  }
  const tEn = makeT(enLive)
  const tZh = makeT(zhLive)

  // Verify project conflict/error keys resolve cleanly AND MCP duplicate_slug stays intact
  assert.equal(errText(tEn, 'E_CONFLICT', { reason: 'duplicate_slug' }), enLive['live.err.mcp.duplicateSlug'])
  assert.equal(errText(tEn, 'E_CONFLICT', { reason: 'duplicate_slug', scope: 'project' }), enLive['live.err.project.duplicateSlug'])

  const projectErrs: Array<{ status: number; code: string; details?: Record<string, unknown> }> = [
    { status: 409, code: 'E_CONFLICT', details: { reason: 'duplicate_project_root' } },
    { status: 409, code: 'E_CONFLICT', details: { reason: 'duplicate_slug', deviceId: 'dev_mac' } },
    { status: 404, code: 'E_DOC_NOT_FOUND' },
    { status: 409, code: 'E_WAITING_LOOP' },
    { status: 429, code: 'E_BUDGET' },
    { status: 503, code: 'E_DEVICE_OFFLINE' },
  ]
  for (const ec of projectErrs) {
    nextResponse = { status: ec.status, json: { error: { code: ec.code, message: ec.code, details: ec.details } } }
    let caught: unknown
    try {
      await api.patch('prj_1', { name: 'X' })
    } catch (e) {
      caught = e
    }
    assert.ok(isApiError(caught))
    const enMsg = errText(tEn, caught.code, caught.details)
    const zhMsg = errText(tZh, caught.code, caught.details)
    assert.ok(!enMsg.includes('Request failed ('), `generic fallback in en for ${ec.code}`)
    assert.ok(!zhMsg.includes('操作失败（'), `generic fallback in zh for ${ec.code}`)
    if (ec.code === 'E_BUDGET') {
      assert.equal(enMsg.includes('20/day'), false, 'E_BUDGET en text must not mention removed 20/day todo cap')
      assert.equal(zhMsg.includes('20 条'), false, 'E_BUDGET zh text must not mention removed 20/day todo cap')
    }
  }
})

test('ClientEventStream dispatches all 4 project_* SSE events via subscribeProjects', async () => {
  const origWin = globalThis.window
  const mem = new Map<string, string>()
  try {
    mem.set('aa.hub', JSON.stringify({ url: 'http://hub.local', token: 'tok_test' }))
    globalThis.window = {
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => {},
      aaSecrets: {
        get: (k: string) => mem.get(k) ?? null,
        set: (k: string, v: string) => mem.set(k, v),
        remove: (k: string) => mem.delete(k),
      },
    } as unknown as Window & typeof globalThis

    const { ClientEventStream } = await loadTs<typeof import('../src/lib/api/clientStream.ts')>(
      '../src/lib/api/clientStream.ts',
      '/* test-project-sse */',
    )

    let src: ReturnType<typeof makeFakeSource> | null = null
    const stream = new ClientEventStream({
      openSse: async (url) => {
        src = makeFakeSource(url)
        return { ok: true, status: 200, source: src, close: () => src?.close() }
      },
    })

    const received: Array<{ type: string; projectId: string; statusSummary?: string }> = []
    stream.subscribeProjects((ev) => received.push(ev))
    stream.start()
    await flush()
    assert.ok(src)

    src.emit('project_created', { type: 'project_created', projectId: 'prj_1', at: 100 }, '50')
    src.emit('project_updated', { type: 'project_updated', projectId: 'prj_1', at: 101 }, '51')
    src.emit('project_status_updated', { type: 'project_status_updated', projectId: 'prj_1', statusSummary: 'Ready', at: 102 }, '52')
    src.emit('project_archived', { type: 'project_archived', projectId: 'prj_1', at: 103 }, '53')
    await flush(30)

    assert.equal(received.length, 4)
    assert.deepEqual(received.map((x) => x.type), [
      'project_created',
      'project_updated',
      'project_status_updated',
      'project_archived',
    ])
    assert.equal(received[2]!.statusSummary, 'Ready')
    assert.equal(stream.cursor, '53')
    stream.stop()
  } finally {
    globalThis.window = origWin
  }
})

test('mappers preserve projectId/projectPin on Session and role/projectId on Agent', async () => {
  const mappers = await loadTs<typeof import('../src/lib/api/mappers.ts')>('../src/lib/api/mappers.ts')
  const mappedAgent = mappers.mapAgent({
    id: 'ag_bot_1',
    deviceId: 'dev_srv',
    deviceName: 'Server',
    deviceOnline: true,
    kind: 'server-bot',
    name: 'AnywhereAI 管家',
    role: '项目管家',
    projectId: 'prj_1',
    state: 'ready',
  })
  assert.equal(mappedAgent.projectId, 'prj_1')
  assert.equal(mappedAgent.role, '项目管家')

  const mappedSess = mappers.mapSession({
    id: 'ses_1',
    deviceId: 'dev_mac',
    agentId: 'claude',
    title: 'Implement M4',
    cwd: '/Users/dev/AnywhereAI',
    state: 'idle',
    startedBy: 'chief',
    writes: true,
    createdAt: 1000,
    lastAt: 2000,
    projectId: 'prj_1',
    projectPin: 'manual',
  })
  assert.equal(mappedSess.projectId, 'prj_1')
  assert.equal(mappedSess.projectPin, 'manual')
})

test('botUi helpers deduplicate Project Bots, filter device execution agents, and keep 2-arg chatListSessions compatible', async () => {
  const botUi = await loadTs<typeof import('../src/features/chat/botUi.ts')>('../src/features/chat/botUi.ts')
  const projectBotIds = botUi.collectProjectBotIds([
    { status: 'active', botAgentId: 'ag_bot_1', botDeviceId: 'dev_srv' },
    { status: 'archived', botAgentId: 'ag_bot_old', botDeviceId: 'dev_srv' },
  ])
  assert.ok(projectBotIds.has('ag_bot_1'))
  assert.ok(projectBotIds.has('dev_srv:ag_bot_1'))
  assert.ok(!projectBotIds.has('ag_bot_old'))

  const agents = [
    { id: 'chief', deviceId: null, kind: 'super' as const, role: 'super' },
    { id: 'dev_srv:ag_bot_1', deviceId: 'dev_srv', kind: 'server-bot' as const, role: 'Bot' },
    { id: 'dev_srv:ag_custom', deviceId: 'dev_srv', kind: 'server-bot' as const, role: 'Custom' },
    { id: 'dev_mac:claude', deviceId: 'dev_mac', kind: 'cli' as const, role: 'CLI' },
    { id: 'dev_gpu:codex', deviceId: 'dev_gpu', kind: 'cli' as const, role: 'CLI' },
  ]
  assert.equal(botUi.isProjectBotAgent(agents[1]!, projectBotIds), true)
  assert.equal(botUi.isProjectBotAgent(agents[2]!, projectBotIds), false)
  assert.equal(botUi.isDeviceExecutionAgent(agents[3]!, 'dev_mac', projectBotIds), true)
  assert.equal(botUi.isDeviceExecutionAgent(agents[4]!, 'dev_mac', projectBotIds), false)
  assert.equal(botUi.isDeviceExecutionAgent(agents[1]!, 'dev_srv', projectBotIds), false)

  const sessions = [
    { id: 's_chief', agentId: 'chief' },
    { id: 's_bot', agentId: 'dev_srv:ag_bot_1' },
    { id: 's_cli', agentId: 'dev_mac:claude' },
    { id: 's_orphan_bot', agentId: 'ag_bot_1' },
  ]
  // 2-arg call keeps backward compatibility
  const twoArg = botUi.chatListSessions(sessions, agents)
  assert.deepEqual(twoArg.map((s) => s.id), ['s_cli', 's_orphan_bot'])
  // 3-arg call also strips raw orphan Project Bot IDs
  const threeArg = botUi.chatListSessions(sessions, agents, projectBotIds)
  assert.deepEqual(threeArg.map((s) => s.id), ['s_cli'])
})

test('path normalization, deepest-prefix matching, 3-state doc binding, and workspace locking', async () => {
  const proj = await loadTs<typeof import('../src/lib/api/projects.ts')>('../src/lib/api/projects.ts')
  const ws = await loadTs<typeof import('../src/features/chat/workspaces.ts')>('../src/features/chat/workspaces.ts')

  assert.equal(proj.normalizeProjectPath('/Users/dev/app/'), '/Users/dev/app')
  assert.equal(proj.normalizeProjectPath('c:\\Work\\Repo\\'), 'C:/Work/Repo')
  assert.equal(proj.normalizeProjectPath('\\\\server\\share\\sub\\'), '//server/share/sub')
  assert.throws(() => proj.normalizeProjectPath('../relative'))
  assert.equal(proj.isPathWithinRoot('/work/app/sub', '/work/app'), true)
  assert.equal(proj.isPathWithinRoot('/work/app2', '/work/app'), false)
  assert.equal(proj.isPathWithinRoot('C:\\Work\\App\\src', 'c:/work/app'), true)

  const deepest = proj.pickDeepestProject(
    [
      { id: 'prj_root', rootPath: '/Users/dev' },
      { id: 'prj_app', rootPath: '/Users/dev/app' },
    ],
    '/Users/dev/app/packages/web',
  )
  assert.equal(deepest?.id, 'prj_app')

  const docMatch = proj.resolveProjectDocDefault({
    slug: 'anywhere-ai',
    availableDocs: ['projects/anywhere-ai', 'projects/other'],
  })
  assert.equal(docMatch.mode, 'existing')
  assert.equal(docMatch.matchedPath, 'projects/anywhere-ai')

  const docFolderMatch = proj.resolveProjectDocDefault({
    slug: 'anywhere-ai',
    availableDocs: ['projects/anywhere-ai/index', 'projects/other'],
  })
  assert.equal(docFolderMatch.mode, 'existing')
  assert.equal(docFolderMatch.matchedPath, 'projects/anywhere-ai/index')

  const docTemplate = proj.resolveProjectDocDefault({
    slug: 'new-proj',
    availableDocs: ['projects/other'],
  })
  assert.equal(docTemplate.mode, 'create_template')
  assert.equal(docTemplate.matchedPath, null)
  assert.equal(docTemplate.targetPath, 'projects/new-proj/index')

  const locked = ws.filterLockedWorkspaces(
    [
      { path: '/Users/dev', name: 'dev', suffix: '/Users', isDefault: true, current: false },
      { path: '/Users/dev/app/sub', name: 'sub', suffix: '/Users/dev/app', isDefault: false, current: true },
      { path: '/Users/dev/other', name: 'other', suffix: '/Users/dev', isDefault: false, current: false },
    ],
    '/Users/dev/app',
    '/Users/dev/app/sub',
  )
  assert.deepEqual(locked.map((r) => r.path), ['/Users/dev/app', '/Users/dev/app/sub'])

  const param = ws.draftParamOf('dev_mac:claude', 'prj_1')
  assert.equal(ws.draftAgentOf(param), 'dev_mac:claude')
  assert.equal(ws.draftProjectOf(param), 'prj_1')
  assert.equal(ws.draftAgentOf(ws.draftParamOf('dev_mac:claude')), 'dev_mac:claude')
  assert.equal(ws.draftProjectOf(ws.draftParamOf('dev_mac:claude')), undefined)
})

test('projectSidebar computes managed/plain groups, approval penetration, unassigned sessions, and migrates view pref', async () => {
  const sb = await loadTs<typeof import('../src/features/chat/projectSidebar.ts')>('../src/features/chat/projectSidebar.ts')
  assert.deepEqual(sb.parseSidebarViewPref(null), { group: 'project', filter: 'active' })
  assert.deepEqual(sb.parseSidebarViewPref(JSON.stringify({ group: 'workspace', filter: 'all' })), { group: 'project', filter: 'all' })

  const model = sb.computeProjectSidebarModel({
    projects: [
      sampleProject({ id: 'prj_plain', name: 'Blog', hasBot: false, botAgentId: null, botSessionId: null, stats: undefined, updatedAt: 3000 }),
      sampleProject({ id: 'prj_managed', name: 'AnywhereAI', hasBot: true, botAgentId: 'ag_bot_1', botDeviceId: 'dev_srv', botSessionId: 'ses_bot_1', stats: { totalSessions: 2, runningSessions: 1, waitingSessions: 1, pendingApprovals: 2 }, updatedAt: 2000 }),
    ],
    agents: [
      { id: 'dev_srv:ag_bot_1', kind: 'server-bot' },
      { id: 'dev_mac:claude', kind: 'cli' },
    ],
    pinned: new Set(['ses_pinned']),
    filterMode: 'active',
    projectBotIds: new Set(['ag_bot_1', 'dev_srv:ag_bot_1']),
    sessions: [
      { id: 'ses_bot_1', agentId: 'dev_srv:ag_bot_1', title: 'Keeper', state: 'idle', startedBy: 'you', writes: false, lastAt: '2026-11-29T09:00:00Z' },
      { id: 'ses_1', agentId: 'dev_mac:claude', title: 'Task A', projectId: 'prj_managed', state: 'waiting_user', pendingCount: 2, startedBy: 'chief', writes: true, lastAt: '2026-11-29T09:10:00Z' },
      { id: 'ses_2', agentId: 'dev_mac:claude', title: 'Task B', projectId: 'prj_plain', state: 'idle', startedBy: 'you', writes: true, lastAt: '2026-11-29T08:00:00Z' },
      { id: 'ses_free', agentId: 'dev_mac:claude', title: 'Scratch', state: 'idle', startedBy: 'you', writes: true, lastAt: '2026-11-29T07:00:00Z' },
      { id: 'ses_pinned', agentId: 'dev_mac:claude', title: 'Pinned', projectId: 'prj_managed', state: 'idle', startedBy: 'you', writes: true, lastAt: '2026-11-29T06:00:00Z' },
      { id: 'ses_arch', agentId: 'dev_mac:claude', title: 'Old', projectId: 'prj_managed', state: 'archived', startedBy: 'you', writes: true, lastAt: '2026-11-29T05:00:00Z' },
    ],
  })

  // Managed project sorts first; Bot session is excluded from childSessions
  assert.equal(model.projectGroups[0]!.project.id, 'prj_managed')
  assert.equal(model.projectGroups[0]!.pendingApprovals, 2)
  assert.deepEqual(model.projectGroups[0]!.sessions.map((s) => s.id), ['ses_1'])
  assert.equal(model.projectGroups[1]!.project.id, 'prj_plain')
  assert.deepEqual(model.projectGroups[1]!.sessions.map((s) => s.id), ['ses_2'])
  assert.deepEqual(model.pinnedSessions.map((s) => s.id), ['ses_pinned'])
  assert.deepEqual(model.unassignedSessions.map((s) => s.id), ['ses_free'])
})

test('agentEvents classifies origin.source=project_bot as routed user prompt and parseProjectToolReceipt parses dispatch/route tools', async () => {
  const evs = await loadTs<typeof import('../src/lib/agentEvents.ts')>('../src/lib/agentEvents.ts')
  const receipts = await loadTs<typeof import('../src/features/orca-chat/projectReceiptParser.ts')>('../src/features/orca-chat/projectReceiptParser.ts')

  const tr = evs.foldEvents([
    { t: 'user', id: 'u1', text: 'Fix SSE race condition', at: 1000, origin: { kind: 'automation', source: 'project_bot' } },
    { t: 'user', id: 'u2', text: 'Chief order', at: 2000, origin: { kind: 'automation', source: 'chief' } },
    { t: 'user', id: 'u3', text: 'Wake event', at: 3000, origin: { kind: 'automation', source: 'turn_done' } },
  ])
  assert.equal(tr.nodes[0]!.k, 'user')
  if (tr.nodes[0]!.k === 'user') assert.equal(tr.nodes[0]!.from, 'project_bot')
  if (tr.nodes[1]!.k === 'user') assert.equal(tr.nodes[1]!.from, 'chief')
  assert.equal(tr.nodes[2]!.k, 'hub')

  // markChiefKickoff does not overwrite project_bot
  const kicked = evs.markChiefKickoff(tr.nodes, 'chief')
  if (kicked[0]!.k === 'user') assert.equal(kicked[0]!.from, 'project_bot')

  const dispatchParsed = receipts.parseProjectToolReceipt(
    {
      name: 'mcp__anywhere__project_dispatch',
      kind: 'other',
      input: { project: 'prj_1', goal: 'Ship M4' },
      output: JSON.stringify({ ok: true, project_id: 'prj_1', bot_session_id: 'ses_bot_1' }),
    },
    { isProjectBotSession: false, isAnywhereSession: true },
  )
  assert.deepEqual(dispatchParsed, {
    kind: 'anywhere_dispatch',
    projectId: 'prj_1',
    projectRef: 'prj_1',
    botSessionId: 'ses_bot_1',
    goal: 'Ship M4',
  })

  const botRouteParsed = receipts.parseProjectToolReceipt(
    {
      name: 'mcp__anywhere__session_open',
      kind: 'other',
      input: { agent: 'codex', title: 'Fix race' },
      output: JSON.stringify({ ok: true, session_id: 'ses_2', agent_id: 'codex' }),
    },
    { isProjectBotSession: true, isAnywhereSession: false },
  )
  assert.deepEqual(botRouteParsed, {
    kind: 'bot_route',
    action: 'new',
    sessionId: 'ses_2',
    agentRef: 'codex',
    deviceId: undefined,
    title: 'Fix race',
  })

  // Regression: Antigravity lazy MCP `call_mcp_tool` wraps args in `{ ServerName, ToolName, Arguments }`
  const agyWrappedFailedSend = receipts.parseProjectToolReceipt(
    {
      name: 'call_mcp_tool',
      server: 'anywhere',
      rawTool: 'agent_send',
      kind: 'other',
      input: JSON.stringify({
        ServerName: 'anywhere',
        ToolName: 'agent_send',
        Arguments: {
          session: 'new',
          agent: 'dev_mac:antigravity',
          device: 'dev_mac',
          title: 'GitHub Issue 巡检',
          cwd: '/Users/dev/AnywhereAI',
        },
      }),
      output: JSON.stringify({ ok: false, code: 'E_UNAUTHENTICATED', message: 'Authentication required' }),
    },
    { isProjectBotSession: false, isAnywhereSession: true },
  )
  assert.deepEqual(agyWrappedFailedSend, {
    kind: 'anywhere_send',
    action: 'new',
    sessionId: undefined,
    agentRef: 'dev_mac:antigravity',
    deviceId: 'dev_mac',
    title: 'GitHub Issue 巡检',
    projectId: undefined,
    projectRef: undefined,
    cwd: '/Users/dev/AnywhereAI',
  })
})

test('zh and en i18n keys for projects.ts and live.ts are 1:1 symmetric and non-empty', async () => {
  const { default: zhProj } = await loadTs<{ default: Record<string, string> }>('../src/i18n/zh/projects.ts')
  const { default: enProj } = await loadTs<{ default: Record<string, string> }>('../src/i18n/en/projects.ts')
  const { default: zhLive } = await loadTs<{ default: Record<string, string> }>('../src/i18n/zh/live.ts')
  const { default: enLive } = await loadTs<{ default: Record<string, string> }>('../src/i18n/en/live.ts')

  assert.deepEqual(Object.keys(zhProj).sort(), Object.keys(enProj).sort())
  assert.deepEqual(Object.keys(zhLive).sort(), Object.keys(enLive).sort())
  for (const [k, v] of Object.entries(zhProj)) assert.ok(v.trim().length > 0, `empty zh key ${k}`)
  for (const [k, v] of Object.entries(enProj)) assert.ok(v.trim().length > 0, `empty en key ${k}`)
})

test('Switch inside <form> renders type="button", ProjectModal doc modes switch cleanly, and plain edit preserves uncached docPath', async () => {
  const proj = await loadTs<typeof import('../src/lib/api/projects.ts')>('../src/lib/api/projects.ts')

  // 3-state doc mode switching regression checks
  assert.equal(
    proj.resolveDocPathOnModeSelect({
      nextMode: 'existing',
      currentDocPath: 'projects/side-tool',
      effectiveSlug: 'side-tool',
      matchedDocPath: null,
      availableDocs: ['projects/other', 'projects/alpha'],
    }),
    'projects/other',
  )
  assert.equal(
    proj.resolveDocPathOnModeSelect({
      nextMode: 'existing',
      currentDocPath: 'projects/alpha',
      effectiveSlug: 'side-tool',
      matchedDocPath: 'projects/side-tool',
      availableDocs: ['projects/other', 'projects/side-tool'],
    }),
    'projects/side-tool',
  )
  assert.equal(
    proj.resolveDocPathOnModeSelect({
      nextMode: 'create_template',
      currentDocPath: 'projects/other',
      effectiveSlug: 'side-tool',
      matchedDocPath: null,
      availableDocs: ['projects/other'],
    }),
    'projects/side-tool/index',
  )
  assert.equal(
    proj.resolveDocPathOnModeSelect({
      nextMode: 'none',
      currentDocPath: 'projects/side-tool',
      effectiveSlug: 'side-tool',
      matchedDocPath: null,
      availableDocs: ['projects/other'],
    }),
    '',
  )

  const mod = await loadInlineTsx<{
    renderSwitchForm: () => string
    renderProjectModalEditPlainUncached: () => string
    renderProjectModalCreateOpen: () => string
  }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { Switch } from './src/ui/index.tsx'
    import { ProjectModal } from './src/features/chat/ProjectModal.tsx'

    export function renderSwitchForm() {
      return renderToStaticMarkup(
        <form onSubmit={() => { throw new Error('must not submit') }}>
          <Switch checked={true} onChange={() => {}} label="Enable Bot" />
        </form>
      )
    }

    export function renderProjectModalEditPlainUncached() {
      return renderToStaticMarkup(
        <ProjectModal
          open={true}
          mode="edit"
          project={{
            id: 'prj_plain',
            name: 'Blog',
            slug: 'blog',
            description: '',
            status: 'active',
            deviceId: 'dev_mac',
            rootPath: '/Users/dev/blog',
            docPath: 'projects/personal-blog',
            botAgentId: null,
            botDeviceId: null,
            botSessionId: null,
            defaultAgentId: null,
            defaultPermission: 'write',
            defaultModel: null,
            defaultEffort: null,
            routingHint: '',
            autonomyMode: 'auto_low_risk',
            statusSummary: '',
            statusMeta: {},
            createdAt: 1,
            updatedAt: 2,
            archivedAt: null,
            deviceName: 'Mac',
            deviceOnline: true,
            hasBot: false,
          }}
          onClose={() => {}}
        />
      )
    }

    export function renderProjectModalCreateOpen() {
      return renderToStaticMarkup(
        <ProjectModal
          open={true}
          mode="create"
          initialDeviceId="dev_mac"
          initialRootPath="/Users/dev/side-tool"
          onClose={() => {}}
        />
      )
    }
  `, { inlinePortal: true, emptyStore: true })

  const switchHtml = mod.renderSwitchForm()
  assert.match(switchHtml, /<button[^>]*type="button"[^>]*role="switch"/)

  const createHtml = mod.renderProjectModalCreateOpen()
  const formStart = createHtml.indexOf('<form class="prj-modal-form"')
  const formEnd = createHtml.indexOf('</form>', formStart)
  assert.ok(formStart >= 0 && formEnd > formStart)
  const formHtml = createHtml.slice(formStart, formEnd)
  const renderedButtons = formHtml.match(/<button\b[^>]*>/g) ?? []
  assert.ok(renderedButtons.length >= 4, `expected >= 4 buttons in streamlined ProjectModal create form, got ${renderedButtons.length}`)
  assert.match(formHtml, /class="prj-summary-card"/, 'create mode renders compact smart default summary card')
  assert.doesNotMatch(formHtml, /class="prj-bot-box"/, 'create mode keeps Keeper customization collapsed by default')
  const submitButtons = renderedButtons.filter((b) => /\btype="submit"/.test(b))
  assert.equal(submitButtons.length, 1, 'only Save/Create button may have type="submit"')
  for (const b of renderedButtons) {
    assert.match(b, /\btype="(button|submit)"/, `rendered button missing type attribute: ${b}`)
  }

  // Edit plain project with empty cached Vault docs preserves project.docPath in SelectField#prj-plain-doc
  const plainEditHtml = mod.renderProjectModalEditPlainUncached()
  assert.match(plainEditHtml, /id="prj-plain-doc"/)
  assert.match(plainEditHtml, /data-value="projects\/personal-blog"/)
  assert.match(plainEditHtml, /projects\/personal-blog\.md/)

  // Verify closure-guard refs and plain-edit preservation in ProjectModal.tsx source
  const modalSrc = readFileSync(resolve(webRoot, 'src/features/chat/ProjectModal.tsx'), 'utf8')
  assert.match(modalSrc, /rootPathRef\.current/)
  assert.match(modalSrc, /rootPathTouchedRef\.current/)
  assert.match(modalSrc, /!docModeTouched && mode === 'edit' \? project\.docPath : null/)
})

test('ProjectReceiptRow keeps invariant hook count, guards agent_send(session:"new"), supports project_id alias, and displays failed output', async () => {
  const receipts = await loadTs<typeof import('../src/features/orca-chat/projectReceiptParser.ts')>('../src/features/orca-chat/projectReceiptParser.ts')

  // 1. agent_send({ session: 'new' }) while running (no output yet)
  const runningNew = receipts.parseProjectToolReceipt(
    {
      name: 'mcp__anywhere__agent_send',
      kind: 'other',
      input: { agent: 'claude', session: 'new', message: 'Run tests' },
      output: undefined,
    },
    { isProjectBotSession: true, isAnywhereSession: false },
  )
  assert.deepEqual(runningNew, {
    kind: 'bot_route',
    action: 'new',
    sessionId: undefined,
    agentRef: 'claude',
    deviceId: undefined,
    title: undefined,
  })

  // 2. agent_send({ session: 'new' }) after completion resolves real sessionId
  const doneNew = receipts.parseProjectToolReceipt(
    {
      name: 'mcp__anywhere__agent_send',
      kind: 'other',
      input: { agent: 'claude', session: 'new', message: 'Run tests' },
      output: JSON.stringify({ ok: true, session_id: 'ses_real_1', agent_id: 'claude', title: 'Test Run' }),
    },
    { isProjectBotSession: true, isAnywhereSession: false },
  )
  assert.deepEqual(doneNew, {
    kind: 'bot_route',
    action: 'new',
    sessionId: 'ses_real_1',
    agentRef: 'claude',
    deviceId: undefined,
    title: 'Test Run',
  })

  // 3. project_dispatch with project_id alias and non-JSON failure output
  const failedDispatch = receipts.parseProjectToolReceipt(
    {
      name: 'mcp__anywhere__project_dispatch',
      kind: 'other',
      input: { project_id: 'prj_99', goal: 'Deploy' },
      output: 'E_CONFLICT: project is archived',
    },
    { isProjectBotSession: false, isAnywhereSession: true },
  )
  assert.deepEqual(failedDispatch, {
    kind: 'anywhere_dispatch',
    projectId: 'prj_99',
    projectRef: 'prj_99',
    botSessionId: undefined,
    goal: 'Deploy',
  })

  // 4. Hook-order invariance + SSR verification for ProjectReceiptRow
  const uiMod = await loadInlineTsx<{
    hasErrorReceiptOutput: (n: { k: 'tool'; id: string; name: string; kind: 'other'; status: 'running' | 'completed' | 'failed'; output?: string; at: number }) => boolean
    probeHookOrder: () => { botHooks: string[]; dispatchHooks: string[] }
    renderRunningNewBotRoute: () => string
    renderFailedDispatch: () => string
    renderFailedDispatchEmptyOutput: (output: string | undefined) => string
  }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { ProjectReceiptRow, ProjectTranscriptContext, hasErrorReceiptOutput } from './src/features/orca-chat/projectReceipts.tsx'
    import { I18nProvider } from './src/lib/i18n.tsx'

    export { hasErrorReceiptOutput }

    const env = {
      projects: [],
      sessions: [],
      agents: [{ id: 'dev_mac:claude', deviceId: 'dev_mac', deviceName: 'Mac', kind: 'cli', name: 'Claude Code', state: 'ready', role: 'CLI' }],
      devices: [{ id: 'dev_mac', name: 'Mac', platform: 'macos', state: 'online' }],
      go: () => {},
    }

    export function probeHookOrder() {
      const internals = (React as unknown as {
        __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE?: { H: unknown }
      }).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
      if (!internals) throw new Error('React internals missing')

      const runWithRecordedHooks = (props: Parameters<typeof ProjectReceiptRow.type>[0]) => {
        const hooks: string[] = []
        const prevH = internals.H
        internals.H = {
          readContext: (ctx: React.Context<unknown>) => { hooks.push('useContext'); return (ctx as unknown as { _currentValue: unknown })._currentValue },
          useContext: (ctx: React.Context<unknown>) => { hooks.push('useContext'); return (ctx as unknown as { _currentValue: unknown })._currentValue },
          useState: (init: unknown) => { hooks.push('useState'); return [typeof init === 'function' ? (init as () => unknown)() : init, () => {}] },
          useMemo: (fn: () => unknown) => { hooks.push('useMemo'); return fn() },
          useCallback: (fn: unknown) => { hooks.push('useCallback'); return fn },
          useRef: (v: unknown) => { hooks.push('useRef'); return { current: v } },
          useEffect: () => { hooks.push('useEffect') },
        }
        try {
          const Comp = (ProjectReceiptRow as unknown as { type: (p: typeof props) => React.ReactNode }).type
          Comp(props)
        } finally {
          internals.H = prevH
        }
        return hooks
      }

      const botHooks = runWithRecordedHooks({
        n: { k: 'tool', id: 't1', name: 'agent_send', kind: 'other', status: 'running', at: 1 },
        parsed: { kind: 'bot_route', action: 'new', agentRef: 'claude' },
      })
      const dispatchHooks = runWithRecordedHooks({
        n: { k: 'tool', id: 't2', name: 'project_dispatch', kind: 'other', status: 'failed', output: 'E_CONFLICT: project is archived', at: 2 },
        parsed: { kind: 'anywhere_dispatch', projectId: 'prj_99', projectRef: 'prj_99', goal: 'Deploy' },
      })
      return { botHooks, dispatchHooks }
    }

    export function renderRunningNewBotRoute() {
      return renderToStaticMarkup(
        <ProjectTranscriptContext.Provider value={env as never}>
          <ProjectReceiptRow
            n={{ k: 'tool', id: 't1', name: 'agent_send', kind: 'other', status: 'running', at: 1 }}
            parsed={{ kind: 'bot_route', action: 'new', agentRef: 'claude' }}
          />
        </ProjectTranscriptContext.Provider>
      )
    }

    export function renderFailedDispatch() {
      return renderToStaticMarkup(
        <ProjectTranscriptContext.Provider value={env as never}>
          <ProjectReceiptRow
            n={{ k: 'tool', id: 't2', name: 'project_dispatch', kind: 'other', status: 'failed', output: 'E_CONFLICT: project is archived', at: 2 }}
            parsed={{ kind: 'anywhere_dispatch', projectId: 'prj_99', projectRef: 'prj_99', goal: 'Deploy' }}
          />
        </ProjectTranscriptContext.Provider>
      )
    }

    export function renderFailedDispatchEmptyOutput(output: string | undefined) {
      return renderToStaticMarkup(
        <I18nProvider lang="en">
          <ProjectTranscriptContext.Provider value={env as never}>
            <ProjectReceiptRow
              n={{ k: 'tool', id: 't3', name: 'project_dispatch', kind: 'other', status: 'failed', output, at: 3 }}
              parsed={{ kind: 'anywhere_dispatch', projectId: 'prj_99', projectRef: 'prj_99', goal: 'Deploy' }}
            />
          </ProjectTranscriptContext.Provider>
        </I18nProvider>
      )
    }
  `)

  const { botHooks, dispatchHooks } = uiMod.probeHookOrder()
  assert.deepEqual(botHooks, dispatchHooks)

  const runningHtml = uiMod.renderRunningNewBotRoute()
  assert.ok(!runningHtml.includes('aa-receipt-link'), 'running session:"new" must not render broken navigation link')

  const failedHtml = uiMod.renderFailedDispatch()
  assert.ok(failedHtml.includes('is-terra'))
  assert.ok(failedHtml.includes('E_CONFLICT: project is archived'))

  // Failed dispatch with empty or undefined output still flags error & renders is-terra + failed badge, without empty <pre>
  assert.equal(uiMod.hasErrorReceiptOutput({ k: 'tool', id: 't_empty', name: 'project_dispatch', kind: 'other', status: 'failed', output: '', at: 3 }), true)
  assert.equal(uiMod.hasErrorReceiptOutput({ k: 'tool', id: 't_undef', name: 'project_dispatch', kind: 'other', status: 'failed', at: 4 }), true)
  assert.equal(uiMod.hasErrorReceiptOutput({ k: 'tool', id: 't_ok', name: 'project_dispatch', kind: 'other', status: 'completed', output: '', at: 5 }), false)
  for (const emptyOut of ['', undefined] as const) {
    const html = uiMod.renderFailedDispatchEmptyOutput(emptyOut)
    assert.ok(html.includes('is-terra'), `expected is-terra for failed dispatch with output=${String(emptyOut)}`)
    assert.ok(html.includes('aa-receipt-terra'), `expected failed badge for failed dispatch with output=${String(emptyOut)}`)
    assert.ok(!html.includes('aa-receipt-detail'), `must not render empty detail block for output=${String(emptyOut)}`)
    assert.ok(!html.includes('cx-out'), `must not render empty <pre> for output=${String(emptyOut)}`)
  }
})

test('filterLockedWorkspaces preserves Windows C:/ root and deduplicates case/separator variants', async () => {
  const proj = await loadTs<typeof import('../src/lib/api/projects.ts')>('../src/lib/api/projects.ts')
  const ws = await loadTs<typeof import('../src/features/chat/workspaces.ts')>('../src/features/chat/workspaces.ts')

  const winRoot = ws.filterLockedWorkspaces(
    [{ path: 'C:\\Work', name: 'Work', suffix: 'C:', isDefault: true, current: false }],
    'C:\\',
    'C:\\',
  )
  assert.equal(winRoot[0]!.path, 'C:/')
  assert.equal(winRoot[0]!.current, true)
  for (const r of winRoot) {
    assert.ok(proj.normalizeProjectPath(r.path))
  }

  const winCase = ws.filterLockedWorkspaces(
    [
      { path: 'c:\\work\\app', name: 'app', suffix: 'c:\\work', isDefault: true, current: false },
      { path: 'C:/Work/App', name: 'App', suffix: 'C:/Work', isDefault: false, current: false },
    ],
    'C:/Work/App',
    'c:\\work\\app',
  )
  assert.equal(winCase.length, 1)
  assert.equal(winCase[0]!.current, true)
})

test('computeProjectSidebarModel rolls up pinned waiting_user/running sessions without stats and excludes botSessionId when botDeviceId is null', async () => {
  const botUi = await loadTs<typeof import('../src/features/chat/botUi.ts')>('../src/features/chat/botUi.ts')
  const sb = await loadTs<typeof import('../src/features/chat/projectSidebar.ts')>('../src/features/chat/projectSidebar.ts')

  const proj = sampleProject({
    id: 'prj_m',
    deviceId: 'dev_1',
    botAgentId: 'ag_bot',
    botDeviceId: null,
    botSessionId: 'ses_bot',
    hasBot: true,
    stats: undefined,
  })

  const botIds = botUi.collectProjectBotIds([proj])
  assert.ok(botIds.has('ag_bot'))
  assert.ok(botIds.has('dev_1:ag_bot'))

  const model = sb.computeProjectSidebarModel({
    projects: [proj],
    agents: [],
    pinned: new Set(['ses_w', 'ses_r']),
    filterMode: 'active',
    sessions: [
      { id: 'ses_bot', agentId: 'dev_1:ag_bot', projectId: 'prj_m', title: 'Keeper', state: 'idle', startedBy: 'you', writes: false, lastAt: '2026-11-29T09:00:00Z' },
      { id: 'ses_w', agentId: 'dev_1:claude', projectId: 'prj_m', title: 'Approval', state: 'waiting_user', pendingCount: 2, startedBy: 'chief', writes: true, lastAt: '2026-11-29T09:10:00Z' },
      { id: 'ses_r', agentId: 'dev_1:claude', projectId: 'prj_m', title: 'Worker', state: 'running', startedBy: 'chief', writes: true, lastAt: '2026-11-29T09:05:00Z' },
    ],
  })

  assert.equal(model.projectGroups[0]!.sessions.length, 0)
  assert.equal(model.unassignedSessions.length, 0)
  assert.equal(model.pinnedSessions.some((s) => s.id === 'ses_bot'), false)
  assert.equal(model.projectGroups[0]!.pendingApprovals, 2)
  assert.equal(model.projectGroups[0]!.waitingCount, 1)
  assert.equal(model.projectGroups[0]!.runningCount, 1)

  // Verify chat-ext.css M4 rules contain zero hardcoded rgba()/rgb()/hex literals
  const chatExt = readFileSync(resolve(webRoot, 'src/features/chat/chat-ext.css'), 'utf8')
  const m4Css = chatExt.slice(chatExt.indexOf('/* ---- Create / Edit Project Modal'))
  assert.doesNotMatch(m4Css, /rgba?\s*\(/i)
  assert.doesNotMatch(m4Css, /#[0-9a-fA-F]{3,8}\b/)
})

test('WorkspaceControl renders only 1 row per equivalent Windows path and avoids redundant onChange on equivalent slash/case variants', async () => {
  const wcMod = await loadInlineTsx<{
    renderLockedOpen: (opts: {
      cwd: string
      lockedProject?: { name: string; rootPath: string; deviceId?: string }
      defaults?: { defaultCwd: string; permissionMode: 'read' | 'write' | 'full'; recentProjects: string[] }
    }) => { html: string; changedTo: string[]; triggerRowClick: (idx: number) => void }
  }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { WorkspaceControl } from './src/features/chat/WorkspaceControl.tsx'

    function collectRowClicks(node: unknown, out: Array<() => void> = []): Array<() => void> {
      if (!node || typeof node !== 'object') return out
      if (Array.isArray(node)) {
        for (const item of node) collectRowClicks(item, out)
        return out
      }
      const el = node as { type?: unknown; props?: { children?: unknown; onClick?: () => void; 'data-project-row'?: unknown; className?: string } }
      if (el.type === 'button' && el.props && 'data-project-row' in el.props && String(el.props.className ?? '').includes('aa-project-row') && el.props.onClick) {
        out.push(el.props.onClick)
      }
      if (el.props?.children) collectRowClicks(el.props.children, out)
      return out
    }

    export function renderLockedOpen(opts: {
      cwd: string
      lockedProject?: { name: string; rootPath: string; deviceId?: string }
      defaults?: { defaultCwd: string; permissionMode: 'read' | 'write' | 'full'; recentProjects: string[] }
    }) {
      const internals = (React as unknown as {
        __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE?: { H: unknown }
      }).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
      if (!internals) throw new Error('React internals missing')

      const changedTo: string[] = []
      let stateCall = 0
      const prevH = internals.H
      internals.H = {
        readContext: (ctx: React.Context<unknown>) => (ctx as unknown as { _currentValue: unknown })._currentValue,
        useContext: (ctx: React.Context<unknown>) => (ctx as unknown as { _currentValue: unknown })._currentValue,
        useState: (init: unknown) => {
          const idx = stateCall++
          if (idx === 0) return [true, () => {}] // open = true
          if (idx === 2 && opts.defaults) return [opts.defaults, () => {}] // defaults
          return [typeof init === 'function' ? (init as () => unknown)() : init, () => {}]
        },
        useMemo: (fn: () => unknown) => fn(),
        useCallback: (fn: unknown) => fn,
        useRef: (v: unknown) => ({ current: v }),
        useEffect: () => {},
      }

      let el: React.ReactNode
      try {
        el = WorkspaceControl({
          deviceId: 'dev_win',
          cwd: opts.cwd,
          disabled: false,
          lockedProject: opts.lockedProject,
          onChange: (p: string) => changedTo.push(p),
        })
      } finally {
        internals.H = prevH
      }

      const rowClicks = collectRowClicks(el)
      const html = renderToStaticMarkup(<>{el}</>)
      return {
        html,
        changedTo,
        triggerRowClick: (idx: number) => { rowClicks[idx]?.() },
      }
    }
  `, { inlinePortal: true })

  const extractListRows = (html: string) => {
    const listStart = html.indexOf('class="aa-project-list"')
    if (listStart < 0) return []
    const listEnd = html.indexOf('class="aa-project-actions"', listStart)
    const slice = html.slice(listStart, listEnd > listStart ? listEnd : undefined)
    return slice.match(/<button\b[^>]*data-project-row[^>]*>/g) ?? []
  }

  // Case 1: lockedProject 'C:\' with current = 'C:\' (no defaults yet) -> 1 row ('C:/'), no duplicate 'C:\'
  const winRoot = wcMod.renderLockedOpen({
    cwd: 'C:\\',
    lockedProject: { name: 'WinRoot', rootPath: 'C:\\' },
  })
  const winRootRows = extractListRows(winRoot.html)
  assert.equal(winRootRows.length, 1, `expected 1 row for C:\\, got ${winRootRows.length}: ${winRootRows.join(' | ')}`)
  assert.match(winRootRows[0]!, /title="C:\/"/)
  assert.match(winRootRows[0]!, /aria-pressed="true"/)
  winRoot.triggerRowClick(0)
  assert.deepEqual(winRoot.changedTo, [], 'clicking equivalent C:/ row when cwd=C:\\ must not trigger onChange')

  // Case 2: lockedProject 'C:/Work/App' with current = 'c:\work\app' and duplicate defaults -> 1 row, no duplicate
  const winCase = wcMod.renderLockedOpen({
    cwd: 'c:\\work\\app',
    lockedProject: { name: 'App', rootPath: 'C:/Work/App' },
    defaults: {
      defaultCwd: 'C:\\Users\\dev',
      permissionMode: 'write',
      recentProjects: ['C:\\Work\\App', 'c:\\work\\app', 'D:\\Other'],
    },
  })
  const winCaseRows = extractListRows(winCase.html)
  assert.equal(winCaseRows.length, 1, `expected 1 row for C:/Work/App vs c:\\work\\app, got ${winCaseRows.length}: ${winCaseRows.join(' | ')}`)
  assert.match(winCaseRows[0]!, /aria-pressed="true"/)
  winCase.triggerRowClick(0)
  assert.deepEqual(winCase.changedTo, [], 'clicking equivalent case/slash row must not trigger onChange')

  // Case 3: Unlocked mode where defaults.defaultCwd matches cwd via case/slash -> 1 checked row, clicking is no-op, House default button is disabled
  for (const recentProjects of [[], ['C:/Work/App'], ['C:\\Work\\App']] as const) {
    const winDefaultMatch = wcMod.renderLockedOpen({
      cwd: 'c:/work/app',
      defaults: {
        defaultCwd: 'C:\\Work\\App',
        permissionMode: 'write',
        recentProjects: [...recentProjects],
      },
    })
    const rows = extractListRows(winDefaultMatch.html)
    assert.equal(rows.length, 1, `expected 1 deduplicated row for recentProjects=${JSON.stringify(recentProjects)}, got ${rows.length}: ${rows.join(' | ')}`)
    const pressedRows = rows.filter((r) => /aria-pressed="true"/.test(r))
    assert.equal(pressedRows.length, 1, `expected 1 aria-pressed="true" row for recentProjects=${JSON.stringify(recentProjects)}`)
    winDefaultMatch.triggerRowClick(0)
    assert.deepEqual(winDefaultMatch.changedTo, [], `clicking equivalent unlocked row must not trigger onChange for recentProjects=${JSON.stringify(recentProjects)}`)
    const actionsHtml = winDefaultMatch.html.slice(winDefaultMatch.html.indexOf('class="aa-project-actions"'))
    const actionButtons = actionsHtml.match(/<button\b[^>]*data-project-row[^>]*>/g) ?? []
    assert.equal(actionButtons.length, 2)
    assert.match(actionButtons[1]!, /\bdisabled=""/, 'default action button must be disabled when defaults.defaultCwd equals cwd via Windows case/slash equivalence')
  }

  // Case 3C: Unlocked mode preserves non-absolute '~' fallback equality
  const tildeMatch = wcMod.renderLockedOpen({
    cwd: '~/work',
    defaults: {
      defaultCwd: '~/work',
      permissionMode: 'write',
      recentProjects: ['~/work', '~/other'],
    },
  })
  const tildeRows = extractListRows(tildeMatch.html)
  assert.equal(tildeRows.length, 2)
  assert.equal(tildeRows.filter((r) => /aria-pressed="true"/.test(r)).length, 1)
  tildeMatch.triggerRowClick(0)
  assert.deepEqual(tildeMatch.changedTo, [])
  const tildeActionsHtml = tildeMatch.html.slice(tildeMatch.html.indexOf('class="aa-project-actions"'))
  const tildeActionButtons = tildeActionsHtml.match(/<button\b[^>]*data-project-row[^>]*>/g) ?? []
  assert.match(tildeActionButtons[1]!, /\bdisabled=""/)

  // Case 4: Clicking a distinct subpath inside lockedProject still triggers onChange
  const winDistinct = wcMod.renderLockedOpen({
    cwd: 'c:\\work\\app',
    lockedProject: { name: 'App', rootPath: 'C:/Work/App' },
    defaults: {
      defaultCwd: 'C:\\Work\\App',
      permissionMode: 'write',
      recentProjects: ['C:/Work/App/sub'],
    },
  })
  const winDistinctRows = extractListRows(winDistinct.html)
  assert.equal(winDistinctRows.length, 2)
  winDistinct.triggerRowClick(1)
  assert.deepEqual(winDistinct.changedTo, ['C:/Work/App/sub'])
})

test('sameWorkspacePath, workspaceRows, filterLockedWorkspaces, resolveDocPathOnModeSelect, ProjectModal quickPaths, and DirectoryBrowser handle Windows/UNC/POSIX/~ paths consistently', async () => {
  const proj = await loadTs<typeof import('../src/lib/api/projects.ts')>('../src/lib/api/projects.ts')
  const ws = await loadTs<typeof import('../src/features/chat/workspaces.ts')>('../src/features/chat/workspaces.ts')

  // sameWorkspacePath: Windows, UNC, POSIX, '~', empty/null/undefined
  assert.equal(proj.sameWorkspacePath('c:\\work\\app', 'C:/Work/App/'), true)
  assert.equal(proj.sameWorkspacePath('//SERVER/Share', '\\\\server\\share\\'), true)
  assert.equal(proj.sameWorkspacePath('/Users/dev/app/', '/Users/dev/app'), true)
  assert.equal(proj.sameWorkspacePath('~', '~'), true)
  assert.equal(proj.sameWorkspacePath('~/work', '~/work'), true)
  assert.equal(proj.sameWorkspacePath('~/work', '/work'), false)
  assert.equal(proj.sameWorkspacePath('', ''), false)
  assert.equal(proj.sameWorkspacePath(undefined, undefined), false)
  assert.equal(proj.sameWorkspacePath(null, '/work'), false)

  // resolveDocPathOnModeSelect normalizes .md and leading slashes consistently
  assert.equal(
    proj.resolveDocPathOnModeSelect({
      nextMode: 'existing',
      currentDocPath: 'projects/other.md',
      effectiveSlug: 'alpha',
      matchedDocPath: '/projects/alpha.md',
      availableDocs: ['/projects/other.md', 'projects/alpha'],
    }),
    'projects/alpha',
  )
  assert.equal(
    proj.resolveDocPathOnModeSelect({
      nextMode: 'existing',
      currentDocPath: '/projects/other.md',
      effectiveSlug: 'beta',
      matchedDocPath: null,
      availableDocs: ['projects/first.md', 'projects/other'],
    }),
    'projects/other',
  )

  // workspaceRows: Windows case/slash dedup + isDefault + current + '~' + empty fallback
  const winRows = ws.workspaceRows('C:\\Work\\App', ['C:/Work/App', 'D:\\Other\\'], 'c:/work/app')
  assert.deepEqual(winRows.map((r) => r.path), ['C:\\Work\\App', 'D:\\Other\\'])
  assert.deepEqual(winRows.map((r) => r.isDefault), [true, false])
  assert.deepEqual(winRows.map((r) => r.current), [true, false])

  const tildeRows = ws.workspaceRows('~/work', ['~/work', '~/other'], '~/work')
  assert.deepEqual(tildeRows.map((r) => r.path), ['~/work', '~/other'])
  assert.deepEqual(tildeRows.map((r) => r.isDefault), [true, false])
  assert.deepEqual(tildeRows.map((r) => r.current), [true, false])

  assert.deepEqual(ws.workspaceRows(undefined, [], undefined), [])
  assert.deepEqual(ws.workspaceRows('', [''], ''), [])

  // filterLockedWorkspaces: explicit currentCwd clears stale row.current; undefined currentCwd preserves duplicate current:true
  const explicitOverride = ws.filterLockedWorkspaces(
    [
      { path: 'c:\\work\\app', name: 'app', suffix: 'c:\\work', isDefault: true, current: true },
      { path: 'C:/Work/App/sub', name: 'sub', suffix: 'C:/Work/App', isDefault: false, current: false },
    ],
    'C:/Work/App',
    'C:\\Work\\App\\sub',
  )
  assert.deepEqual(explicitOverride.map((r) => r.current), [false, true])

  const dedupPreserveCurrent = ws.filterLockedWorkspaces(
    [
      { path: 'c:\\work\\app', name: 'app', suffix: 'c:\\work', isDefault: false, current: false },
      { path: 'C:/Work/App', name: 'App', suffix: 'C:/Work', isDefault: false, current: true },
    ],
    'C:/Work/App',
    undefined,
  )
  assert.equal(dedupPreserveCurrent.length, 1)
  assert.equal(dedupPreserveCurrent[0]!.current, true)

  // ProjectModal quickPaths & DirectoryBrowser crumb/selection equivalence
  const uiMod = await loadInlineTsx<{
    renderProjectModalQuickPaths: (opts: {
      initialRootPath: string
      workspaces: { defaultCwd: string; recentProjects: string[] }
    }) => string
    renderDirectoryBrowser: (opts: {
      minRootPath?: string
      listing: { path: string; home?: string; parent?: string; crumbs: Array<{ name: string; path: string }>; entries: Array<{ name: string; path: string; hidden?: boolean }> }
      pathInput?: string | null
    }) => string
    formatDirInput: (p: string) => string
    stripTrailingSep: (p: string) => string
    splitDirInput: (raw: string, home?: string) => { dir: string | null; filter: string; targetPath: string | null }
    filterDirEntries: <T extends { name: string }>(entries: readonly T[], filter: string) => T[]
  }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { ProjectModal } from './src/features/chat/ProjectModal.tsx'
    import {
      DirectoryBrowser,
      filterDirEntries,
      formatDirInput,
      splitDirInput,
      stripTrailingSep,
      type WorkspaceListing,
    } from './src/features/chat/DirectoryBrowser.tsx'
    export { formatDirInput, stripTrailingSep, splitDirInput, filterDirEntries }

    function withMockedStates<T>(
      override: (idx: number, init: unknown) => { hit: true; value: unknown } | { hit: false },
      fn: () => T,
    ): T {
      const internals = (React as unknown as {
        __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE?: { H: unknown }
      }).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE
      if (!internals) throw new Error('React internals missing')

      let idx = 0
      const prevH = internals.H
      internals.H = {
        readContext: (ctx: React.Context<unknown>) => (ctx as unknown as { _currentValue: unknown })._currentValue,
        useContext: (ctx: React.Context<unknown>) => (ctx as unknown as { _currentValue: unknown })._currentValue,
        useState: (init: unknown) => {
          const cur = idx++
          const res = override(cur, init)
          if (res.hit) return [res.value, () => {}]
          return [typeof init === 'function' ? (init as () => unknown)() : init, () => {}]
        },
        useMemo: (fn2: () => unknown) => fn2(),
        useCallback: (fn2: unknown) => fn2,
        useRef: (v: unknown) => ({ current: v }),
        useEffect: () => {},
        useLayoutEffect: () => {},
        useId: () => 'test-id',
        useSyncExternalStore: (_sub: unknown, getSnapshot: () => unknown) => getSnapshot(),
      }
      try {
        return fn()
      } finally {
        internals.H = prevH
      }
    }

    export function renderProjectModalQuickPaths(opts: {
      initialRootPath: string
      workspaces: { defaultCwd: string; recentProjects: string[] }
    }) {
      const el = withMockedStates(
        (_idx, init) => (init === null ? { hit: true, value: opts.workspaces } : { hit: false }),
        () => ProjectModal({
          open: true,
          mode: 'create',
          initialDeviceId: 'dev_win',
          initialRootPath: opts.initialRootPath,
          onClose: () => {},
        }),
      )
      return renderToStaticMarkup(<>{el}</>)
    }

    export function renderDirectoryBrowser(opts: {
      minRootPath?: string
      listing: WorkspaceListing
      pathInput?: string | null
    }) {
      // DirectoryBrowser state index 0 is listing, index 1 is pathInput
      const el = withMockedStates(
        (idx) => idx === 0
          ? { hit: true, value: opts.listing }
          : idx === 1
            ? { hit: true, value: opts.pathInput ?? null }
            : { hit: false },
        () => DirectoryBrowser({
          open: true,
          deviceId: 'dev_win',
          startPath: opts.listing.path,
          minRootPath: opts.minRootPath,
          onClose: () => {},
          onOpen: () => {},
        }),
      )
      return renderToStaticMarkup(<>{el}</>)
    }
  `, { inlinePortal: true, emptyStore: true })

  const modalHtml = uiMod.renderProjectModalQuickPaths({
    initialRootPath: 'c:\\work\\app',
    workspaces: {
      defaultCwd: 'C:/Work/App',
      recentProjects: ['C:\\Work\\App', 'c:/work/app', 'D:\\Other'],
    },
  })
  const pickButtons = modalHtml.match(/<button\b[^>]*class="[^"]*\bprj-path-pick\b[^"]*"[^>]*>/g) ?? []
  assert.equal(pickButtons.length, 2, `expected 2 deduplicated quickPath pills, got ${pickButtons.length}`)
  assert.match(pickButtons[0]!, /\bis-active\b/)
  assert.doesNotMatch(pickButtons[1]!, /\bis-active\b/)

  // Pure path input helpers (POSIX root, top-level dir, filter, tilde, Windows, UNC)
  assert.equal(uiMod.formatDirInput('/'), '/')
  assert.equal(uiMod.formatDirInput('/workspace'), '/workspace/')
  assert.equal(uiMod.formatDirInput('C:\\'), 'C:\\')
  assert.equal(uiMod.formatDirInput('C:\\Work\\App'), 'C:\\Work\\App\\')
  assert.equal(uiMod.stripTrailingSep('/'), '/')
  assert.equal(uiMod.stripTrailingSep('/workspace/'), '/workspace')
  assert.deepEqual(uiMod.splitDirInput('/', '/Users/alice'), { dir: '/', filter: '', targetPath: '/' })
  assert.deepEqual(uiMod.splitDirInput('/workspace/', '/Users/alice'), { dir: '/workspace', filter: '', targetPath: '/workspace' })
  assert.deepEqual(uiMod.splitDirInput('/workspace/An', '/Users/alice'), { dir: '/workspace', filter: 'An', targetPath: '/workspace/An' })
  assert.deepEqual(uiMod.splitDirInput('/workspace', '/Users/alice'), { dir: '/', filter: 'workspace', targetPath: '/workspace' })
  assert.deepEqual(uiMod.splitDirInput('~/', '/Users/alice'), { dir: '/Users/alice', filter: '', targetPath: '/Users/alice' })
  assert.deepEqual(uiMod.splitDirInput('C:\\Work\\Ap'), { dir: 'C:\\Work', filter: 'Ap', targetPath: 'C:\\Work\\Ap' })
  assert.deepEqual(uiMod.splitDirInput('\\\\server\\share'), { dir: '\\\\server\\share', filter: '', targetPath: '\\\\server\\share' })
  assert.deepEqual(
    uiMod.filterDirEntries([{ name: 'myAny' }, { name: '.cache' }, { name: 'AnyApp' }], 'any').map((e) => e.name),
    ['AnyApp', 'myAny'],
  )

  // Locked Windows minRootPath suppresses `..` parent navigation while displaying subdirectories
  const dirWinHtml = uiMod.renderDirectoryBrowser({
    minRootPath: 'C:\\Work\\App',
    listing: {
      path: 'c:/work/app',
      parent: 'C:\\Work',
      crumbs: [
        { name: 'C:', path: 'C:/' },
        { name: 'Work', path: 'C:\\Work' },
        { name: 'App', path: 'C:\\Work\\App\\' },
      ],
      entries: [{ name: 'sub', path: 'c:/work/app/sub' }],
    },
  })
  assert.doesNotMatch(dirWinHtml, /data-dir-parent="true"/, 'locked minRootPath hides parent .. row')
  assert.match(dirWinHtml, /class="aa-dir-path-input"[^>]*value="c:\/work\/app\/"/)
  assert.match(dirWinHtml, /class="aa-dir-ok"/)
  assert.match(dirWinHtml, />sub<\/span>/)

  // Locked UNC minRootPath also suppresses `..` parent navigation
  const dirUncHtml = uiMod.renderDirectoryBrowser({
    minRootPath: '\\\\server\\share',
    listing: {
      path: '//SERVER/Share/',
      parent: '//SERVER',
      crumbs: [{ name: 'Share', path: '\\\\server\\share\\' }],
      entries: [],
    },
  })
  assert.doesNotMatch(dirUncHtml, /data-dir-parent="true"/, 'locked UNC minRootPath hides parent .. row')

  // Unlocked top-level POSIX directory shows `..` (pointing to `/`), hidden `.cache`, `AnyApp`, and enabled OK pill
  const dirPosixHtml = uiMod.renderDirectoryBrowser({
    listing: {
      path: '/workspace',
      parent: '/',
      crumbs: [{ name: '/', path: '/' }, { name: 'workspace', path: '/workspace' }],
      entries: [
        { name: '.cache', path: '/workspace/.cache', hidden: true },
        { name: 'AnyApp', path: '/workspace/AnyApp' },
      ],
    },
  })
  assert.match(dirPosixHtml, /class="aa-dir-path-input"[^>]*value="\/workspace\/"/)
  assert.match(dirPosixHtml, /data-dir-parent="true"[^>]*title="\/"/)
  assert.match(dirPosixHtml, />\.cache<\/span>/)
  assert.match(dirPosixHtml, />AnyApp<\/span>/)
  assert.match(dirPosixHtml, /<button[^>]*class="aa-dir-ok"[^>]*>OK<\/button>/)
  assert.doesNotMatch(dirPosixHtml, /<button[^>]*class="aa-dir-ok"[^>]*\bdisabled=""/)

  // Filesystem root `/` has no `..` parent row and keeps OK enabled
  const dirRootHtml = uiMod.renderDirectoryBrowser({
    listing: {
      path: '/',
      crumbs: [{ name: '/', path: '/' }],
      entries: [{ name: 'workspace', path: '/workspace' }, { name: 'Users', path: '/Users' }],
    },
  })
  assert.match(dirRootHtml, /class="aa-dir-path-input"[^>]*value="\/"/)
  assert.doesNotMatch(dirRootHtml, /data-dir-parent="true"/)
  assert.doesNotMatch(dirRootHtml, /<button[^>]*class="aa-dir-ok"[^>]*\bdisabled=""/)
})

test('Anywhere 1-hop agent_send & session_open receipt resolves owning plain project and waiting/view actions', async () => {
  const receipts = await loadTs<typeof import('../src/features/orca-chat/projectReceiptParser.ts')>('../src/features/orca-chat/projectReceiptParser.ts')

  const sendParsed = receipts.parseProjectToolReceipt(
    {
      name: 'mcp__anywhere__agent_send',
      kind: 'other',
      input: { session: 'ses_blog', message: 'Write post' },
      output: JSON.stringify({ ok: true, session_id: 'ses_blog' }),
    },
    { isProjectBotSession: false, isAnywhereSession: true },
  )
  assert.deepEqual(sendParsed, {
    kind: 'anywhere_send',
    action: 'reuse',
    sessionId: 'ses_blog',
    agentRef: undefined,
    deviceId: undefined,
    title: undefined,
    projectId: undefined,
    projectRef: undefined,
    cwd: undefined,
  })

  const openParsed = receipts.parseProjectToolReceipt(
    {
      name: 'mcp__anywhere__session_open',
      kind: 'other',
      input: { agent: 'claude', cwd: '/work/blog', title: 'Draft post' },
      output: JSON.stringify({ ok: true, session_id: 'ses_blog_new', agent_id: 'claude' }),
    },
    { isProjectBotSession: false, isAnywhereSession: true },
  )
  assert.deepEqual(openParsed, {
    kind: 'anywhere_send',
    action: 'new',
    sessionId: 'ses_blog_new',
    agentRef: 'claude',
    deviceId: undefined,
    title: 'Draft post',
    projectId: undefined,
    projectRef: undefined,
    cwd: '/work/blog',
  })

  const uiMod = await loadInlineTsx<{
    renderAnywhereSendPlain: () => string
    renderAnywhereSendWaiting: () => string
    renderAnywhereOpenByCwd: () => string
  }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { ProjectReceiptRow, ProjectTranscriptContext } from './src/features/orca-chat/projectReceipts.tsx'
    import { I18nProvider } from './src/lib/i18n.tsx'

    const env = {
      projects: [
        {
          id: 'prj_blog', name: 'Blog', slug: 'blog', description: '', status: 'active',
          deviceId: 'dev_mac', deviceName: 'MacBook', deviceOnline: true, rootPath: '/work/blog',
          docPath: null, botAgentId: null, botDeviceId: null, botSessionId: null,
          defaultAgentId: null, defaultPermission: 'write', defaultModel: null, defaultEffort: null,
          routingHint: '', autonomyMode: 'auto_low_risk', statusSummary: '', statusMeta: {},
          createdAt: 1, updatedAt: 2, archivedAt: null, hasBot: false,
        },
      ],
      sessions: [
        { id: 'ses_blog', deviceId: 'dev_mac', agentId: 'dev_mac:claude', projectId: 'prj_blog', title: 'Blog Sub', state: 'idle', startedBy: 'chief', writes: true, createdAt: 1, lastAt: '2026-11-29T10:00:00Z' },
        { id: 'ses_blog_wait', deviceId: 'dev_mac', agentId: 'dev_mac:claude', projectId: 'prj_blog', title: 'Blog Gate', state: 'waiting_user', pendingCount: 1, startedBy: 'chief', writes: true, createdAt: 1, lastAt: '2026-11-29T10:05:00Z' },
      ],
      agents: [
        { id: 'dev_mac:claude', deviceId: 'dev_mac', deviceName: 'MacBook', kind: 'cli', name: 'Claude Code', state: 'ready', role: 'CLI' },
      ],
      devices: [
        { id: 'dev_mac', name: 'MacBook', platform: 'macos', state: 'online' },
      ],
      isAnywhereSession: true,
      go: () => {},
    }

    export function renderAnywhereSendPlain() {
      return renderToStaticMarkup(
        <I18nProvider lang="zh">
          <ProjectTranscriptContext.Provider value={env as never}>
            <ProjectReceiptRow
              n={{ k: 'tool', id: 't_as', name: 'agent_send', kind: 'other', status: 'completed', output: JSON.stringify({ ok: true, session_id: 'ses_blog' }), at: 1 }}
              parsed={{ kind: 'anywhere_send', action: 'reuse', sessionId: 'ses_blog' }}
            />
          </ProjectTranscriptContext.Provider>
        </I18nProvider>
      )
    }

    export function renderAnywhereSendWaiting() {
      return renderToStaticMarkup(
        <I18nProvider lang="zh">
          <ProjectTranscriptContext.Provider value={env as never}>
            <ProjectReceiptRow
              n={{ k: 'tool', id: 't_as_w', name: 'agent_send', kind: 'other', status: 'completed', at: 2 }}
              parsed={{ kind: 'anywhere_send', action: 'reuse', sessionId: 'ses_blog_wait' }}
            />
          </ProjectTranscriptContext.Provider>
        </I18nProvider>
      )
    }

    export function renderAnywhereOpenByCwd() {
      return renderToStaticMarkup(
        <I18nProvider lang="zh">
          <ProjectTranscriptContext.Provider value={env as never}>
            <ProjectReceiptRow
              n={{ k: 'tool', id: 't_so', name: 'session_open', kind: 'other', status: 'completed', at: 3 }}
              parsed={{ kind: 'anywhere_send', action: 'new', sessionId: 'ses_new', agentRef: 'claude', title: 'Draft post', cwd: '/work/blog/posts' }}
            />
          </ProjectTranscriptContext.Provider>
        </I18nProvider>
      )
    }
  `)

  const plainHtml = uiMod.renderAnywhereSendPlain()
  assert.ok(plainHtml.includes('Blog'), '1-hop receipt must display owning plain project name Blog')
  assert.ok(plainHtml.includes('Blog Sub'), '1-hop receipt must display session title')
  assert.ok(plainHtml.includes('查看会话 →'), 'idle 1-hop receipt must display 查看会话 → action')
  assert.equal(plainHtml.includes('aa-receipt-hops'), false, '1-hop receipt must NOT render 2-hop collapsible child list')

  const waitHtml = uiMod.renderAnywhereSendWaiting()
  assert.ok(waitHtml.includes('Blog'), 'waiting 1-hop receipt displays owning project Blog')
  assert.ok(waitHtml.includes('is-terra'), 'waiting 1-hop receipt uses terra tone')
  assert.ok(waitHtml.includes('去批准 →'), 'waiting 1-hop receipt displays 去批准 → action')

  const openHtml = uiMod.renderAnywhereOpenByCwd()
  assert.ok(openHtml.includes('Blog'), 'session_open 1-hop receipt resolves owning project via cwd prefix')
  assert.ok(openHtml.includes('已新开'), 'session_open 1-hop receipt renders 已新开')
  assert.ok(openHtml.includes('Draft post'), 'session_open 1-hop receipt renders title')
})

test('anywhere_send receipt avoids cross-device project misattribution when targetSession is unsynced (Probe 1d regression)', async () => {
  const receipts = await loadTs<typeof import('../src/features/orca-chat/projectReceiptParser.ts')>('../src/features/orca-chat/projectReceiptParser.ts')

  // Extract deviceId from output.device.id, output.device_id, and input.device
  const fromDeviceObj = receipts.parseProjectToolReceipt(
    {
      name: 'mcp__anywhere__session_open',
      kind: 'other',
      input: { agent: 'claude', cwd: '/work/shared/sub', title: 'Win Obj' },
      output: JSON.stringify({ ok: true, session_id: 'ses_1', device: { id: 'dev_win', name: 'WinBox', state: 'online' } }),
    },
    { isProjectBotSession: false, isAnywhereSession: true },
  )
  assert.equal(fromDeviceObj?.kind, 'anywhere_send')
  if (fromDeviceObj?.kind === 'anywhere_send') assert.equal(fromDeviceObj.deviceId, 'dev_win')

  const fromDeviceIdField = receipts.parseProjectToolReceipt(
    {
      name: 'mcp__anywhere__agent_send',
      kind: 'other',
      input: { agent: 'claude', session: 'new', device: 'dev_mac' },
      output: JSON.stringify({ ok: true, session_id: 'ses_2', device_id: 'dev_win' }),
    },
    { isProjectBotSession: false, isAnywhereSession: true },
  )
  assert.equal(fromDeviceIdField?.kind, 'anywhere_send')
  if (fromDeviceIdField?.kind === 'anywhere_send') assert.equal(fromDeviceIdField.deviceId, 'dev_win')

  const fromInputDevice = receipts.parseProjectToolReceipt(
    {
      name: 'mcp__anywhere__session_open',
      kind: 'other',
      input: { agent: 'claude', device: 'dev_win', cwd: '/work/shared/sub' },
      output: undefined,
    },
    { isProjectBotSession: false, isAnywhereSession: true },
  )
  assert.equal(fromInputDevice?.kind, 'anywhere_send')
  if (fromInputDevice?.kind === 'anywhere_send') assert.equal(fromInputDevice.deviceId, 'dev_win')

  const uiMod = await loadInlineTsx<{
    renderProbe1dAgentRef: () => string
    renderBareAgentWithDevice: () => string
    renderAmbiguousNoDevice: () => string
  }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { ProjectReceiptRow, ProjectTranscriptContext, parseProjectToolReceipt } from './src/features/orca-chat/projectReceipts.tsx'
    import { I18nProvider } from './src/lib/i18n.tsx'

    const env = {
      projects: [
        {
          id: 'prj_same_mac', name: 'SamePathMac', slug: 'same-mac', description: '', status: 'active',
          deviceId: 'dev_mac', deviceName: 'MacBook', deviceOnline: true, rootPath: '/work/shared',
          docPath: null, botAgentId: null, botDeviceId: null, botSessionId: null,
          defaultAgentId: null, defaultPermission: 'write', defaultModel: null, defaultEffort: null,
          routingHint: '', autonomyMode: 'auto_low_risk', statusSummary: '', statusMeta: {},
          createdAt: 1, updatedAt: 2, archivedAt: null, hasBot: false,
        },
        {
          id: 'prj_same_win', name: 'SamePathWin', slug: 'same-win', description: '', status: 'active',
          deviceId: 'dev_win', deviceName: 'WinBox', deviceOnline: true, rootPath: '/work/shared',
          docPath: null, botAgentId: null, botDeviceId: null, botSessionId: null,
          defaultAgentId: null, defaultPermission: 'write', defaultModel: null, defaultEffort: null,
          routingHint: '', autonomyMode: 'auto_low_risk', statusSummary: '', statusMeta: {},
          createdAt: 1, updatedAt: 2, archivedAt: null, hasBot: false,
        },
      ],
      sessions: [],
      agents: [
        { id: 'dev_mac:claude', deviceId: 'dev_mac', deviceName: 'MacBook', kind: 'cli', name: 'Claude Mac', state: 'ready', role: 'CLI' },
        { id: 'dev_win:claude', deviceId: 'dev_win', deviceName: 'WinBox', kind: 'cli', name: 'Claude Win', state: 'ready', role: 'CLI' },
      ],
      devices: [
        { id: 'dev_mac', name: 'MacBook', platform: 'macos', state: 'online' },
        { id: 'dev_win', name: 'WinBox', platform: 'windows', state: 'online' },
      ],
      isAnywhereSession: true,
      go: () => {},
    }

    function renderNode(n: Parameters<typeof parseProjectToolReceipt>[0] & { k: 'tool'; id: string; status: 'running' | 'completed' | 'failed'; at: number }) {
      const parsed = parseProjectToolReceipt(n, { isProjectBotSession: false, isAnywhereSession: true })
      if (!parsed) throw new Error('expected parsed receipt')
      return renderToStaticMarkup(
        <I18nProvider lang="zh">
          <ProjectTranscriptContext.Provider value={env as never}>
            <ProjectReceiptRow n={n} parsed={parsed} />
          </ProjectTranscriptContext.Provider>
        </I18nProvider>
      )
    }

    // Exact Probe 1d scenario: unsynced targetSession, dev_win:claude in agentRef, identical /work/shared on dev_mac and dev_win
    export function renderProbe1dAgentRef() {
      return renderNode({
        k: 'tool',
        id: 't_1d',
        name: 'mcp__anywhere__session_open',
        kind: 'other',
        status: 'completed',
        input: { agent: 'dev_win:claude', cwd: '/work/shared/sub', title: 'Win Shared' },
        output: JSON.stringify({ ok: true, session_id: 'ses_not_yet_synced', agent_id: 'dev_win:claude' }),
        at: 1,
      })
    }

    // Bare agent 'claude' + device { id: 'dev_win' } in tool output must resolve both SamePathWin and Claude Win (WinBox)
    export function renderBareAgentWithDevice() {
      return renderNode({
        k: 'tool',
        id: 't_1d_dev',
        name: 'mcp__anywhere__session_open',
        kind: 'other',
        status: 'completed',
        input: { agent: 'claude', cwd: '/work/shared/sub', title: 'Win Bare' },
        output: JSON.stringify({ ok: true, session_id: 'ses_not_yet_synced_2', agent_id: 'claude', device: { id: 'dev_win', name: 'WinBox', state: 'online' } }),
        at: 2,
      })
    }

    // Without any device signal when two devices share /work/shared and both have 'claude', must not guess SamePathMac
    export function renderAmbiguousNoDevice() {
      return renderNode({
        k: 'tool',
        id: 't_1d_ambig',
        name: 'mcp__anywhere__session_open',
        kind: 'other',
        status: 'completed',
        input: { agent: 'claude', cwd: '/work/shared/sub', title: 'Ambig Shared' },
        output: JSON.stringify({ ok: true, session_id: 'ses_not_yet_synced_3', agent_id: 'claude' }),
        at: 3,
      })
    }
  `)

  const probe1dHtml = uiMod.renderProbe1dAgentRef()
  assert.ok(probe1dHtml.includes('SamePathWin'), `expected SamePathWin, got: ${probe1dHtml}`)
  assert.equal(probe1dHtml.includes('SamePathMac'), false, `must never misattribute to SamePathMac, got: ${probe1dHtml}`)
  assert.ok(probe1dHtml.includes('Claude Win (WinBox)'), `expected Claude Win (WinBox), got: ${probe1dHtml}`)

  const bareDevHtml = uiMod.renderBareAgentWithDevice()
  assert.ok(bareDevHtml.includes('SamePathWin'), `expected SamePathWin, got: ${bareDevHtml}`)
  assert.equal(bareDevHtml.includes('SamePathMac'), false, `must never misattribute to SamePathMac, got: ${bareDevHtml}`)
  assert.ok(bareDevHtml.includes('Claude Win (WinBox)'), `expected Claude Win (WinBox), got: ${bareDevHtml}`)
  assert.equal(bareDevHtml.includes('MacBook'), false, `must not pick MacBook for dev_win receipt, got: ${bareDevHtml}`)

  const ambigHtml = uiMod.renderAmbiguousNoDevice()
  assert.equal(ambigHtml.includes('SamePathMac'), false, `ambiguous cross-device cwd must not guess SamePathMac, got: ${ambigHtml}`)
  assert.equal(ambigHtml.includes('SamePathWin'), false, `ambiguous cross-device cwd must not guess SamePathWin, got: ${ambigHtml}`)
})

test('computeFloatingMenuPosition keeps portaled sidebar popover inside viewport bounds', async () => {
  const { computeFloatingMenuPosition } = await loadTs<typeof import('../src/features/chat/projectSidebar.ts')>(
    '../src/features/chat/projectSidebar.ts',
  )

  // Default 224px sidebar beside 50px icon rail: right-aligned to filter button, floats cleanly over rail without left clipping
  const normal = computeFloatingMenuPosition({
    anchor: { top: 120, bottom: 146, left: 206, right: 232 },
    menuWidth: 208,
    menuHeight: 280,
    viewportWidth: 1280,
    viewportHeight: 800,
  })
  assert.deepEqual(normal, { top: 152, left: 24 })

  // Narrow viewport/sidebar where anchor.right < menuWidth: clamps to 8px left margin instead of going negative
  const narrow = computeFloatingMenuPosition({
    anchor: { top: 120, bottom: 146, left: 160, right: 186 },
    menuWidth: 208,
    menuHeight: 280,
    viewportWidth: 360,
    viewportHeight: 800,
  })
  assert.deepEqual(narrow, { top: 152, left: 8 })

  // Anchor near bottom of viewport: flips above anchor
  const nearBottom = computeFloatingMenuPosition({
    anchor: { top: 680, bottom: 706, left: 206, right: 232 },
    menuWidth: 208,
    menuHeight: 280,
    viewportWidth: 1280,
    viewportHeight: 740,
  })
  assert.deepEqual(nearBottom, { top: 394, left: 24 })
})

test('errText & isUnsupportedRouteError distinguish 404 unsupported route vs device/project/bot/validation/bot-host errors', async () => {
  const { errText, isUnsupportedRouteError } = await loadTs<typeof import('../src/features/live/errors.ts')>('../src/features/live/errors.ts')
  const { default: enLive } = await loadTs<{ default: Record<string, string> }>('../src/i18n/en/live.ts')
  const { default: zhLive } = await loadTs<{ default: Record<string, string> }>('../src/i18n/zh/live.ts')
  const makeT = (dict: Record<string, string>) => (k: string, vars?: Record<string, string | number>) => {
    let v = dict[k] ?? k
    if (vars) for (const [vk, vv] of Object.entries(vars)) v = v.replaceAll(`{${vk}}`, String(vv))
    return v
  }
  const tEn = makeT(enLive)
  const tZh = makeT(zhLive)

  // Old Core server 404 without details (exact Fastify payload: code=E_NOT_FOUND, message="no such route")
  assert.equal(isUnsupportedRouteError({ code: 'E_NOT_FOUND', message: 'no such route' }), true)
  assert.equal(isUnsupportedRouteError({ code: 'E_NOT_FOUND', message: 'device not found', details: { deviceId: 'd1' } }), false)
  assert.equal(errText(tZh, 'E_NOT_FOUND', { scope: 'project' }, 'no such route'), zhLive['live.err.notFound.unsupportedRoute'])
  assert.equal(errText(tEn, 'E_NOT_FOUND', { scope: 'project' }, 'no such route'), enLive['live.err.notFound.unsupportedRoute'])

  // New Core server 404 with structured reason
  assert.equal(isUnsupportedRouteError({ code: 'E_NOT_FOUND', details: { reason: 'no_such_route' } }), true)
  assert.equal(errText(tZh, 'E_NOT_FOUND', { reason: 'no_such_route' }), zhLive['live.err.notFound.unsupportedRoute'])

  // Specific resource not-found errors never degrade to bare "没有找到"
  assert.equal(errText(tZh, 'E_NOT_FOUND', { reason: 'device_not_found', deviceId: 'dev_1' }), zhLive['live.err.notFound.device'])
  assert.equal(errText(tZh, 'E_NOT_FOUND', { projectId: 'prj_1' }), zhLive['live.err.notFound.project'])
  assert.equal(errText(tZh, 'E_NOT_FOUND', { agentId: 'bot_1' }), zhLive['live.err.notFound.bot'])
  assert.ok(errText(tZh, 'E_NOT_FOUND', undefined, 'source missing').includes('source missing'))

  // Project Bot host offline, agent mismatch, duplicate bot name, template doc fail, archived, forbidden, validation issues
  assert.equal(errText(tZh, 'E_NO_AGENT', { scope: 'project' }, 'no online device can create Bots'), zhLive['live.err.project.noBotHost'])
  assert.equal(errText(tEn, 'E_NO_AGENT', { reason: 'no_bot_host' }), enLive['live.err.project.noBotHost'])
  assert.ok(errText(tZh, 'E_NO_AGENT', { reason: 'agent_not_on_device', deviceId: 'd1', agentId: 'codex' }).includes('codex'))
  assert.equal(errText(tZh, 'E_CONFLICT', { scope: 'project' }, 'E_BOT_NAME_TAKEN'), zhLive['live.err.project.botNameTaken'])
  assert.ok(errText(tZh, 'E_CONFLICT', { reason: 'template_doc_failed', docPath: 'projects/anywhereai' }).includes('projects/anywhereai'))
  assert.equal(errText(tZh, 'E_CONFLICT', { reason: 'project_archived' }), zhLive['live.err.project.archived'])
  assert.equal(errText(tZh, 'E_FORBIDDEN', { otherDeviceId: 'dev_other' }), zhLive['live.err.project.agentOtherDevice'])
  assert.ok(errText(tZh, 'E_FORBIDDEN', { reason: 'forbidden_doc_path', docPath: 'sealed/secret' }).includes('sealed/secret'))
  assert.ok(errText(tZh, 'E_VALIDATION', { issues: [{ path: ['rootPath'], message: 'Required' }] }).includes('rootPath: Required'))
  assert.ok(errText(tEn, 'E_VALIDATION', undefined, 'path must be an absolute path').includes('path must be an absolute path'))
})
