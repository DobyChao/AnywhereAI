/**
 * M5 Unit, Contract, Static Hygiene & SSR Tests (Features 16 frontend, 22, 23 & DESIGN.md §9):
 * 1. i18n parity (`zh`/`en`) & token-only CSS enforcement on all M5 CSS additions
 * 2. Proposal target parsing & view (`project_bot`, `projectId`, `botAgentId`, `fallbackMode`)
 * 3. TodoLaunch auto-project resolution, device & rootPath lock, Project Bot #1 ranking, E_DEVICE_OFFLINE
 * 4. Command Palette (`⌘K`) `project` group & `GlobalSearchResponse.projects` parsing
 * 5. Docs `<!-- from:project-bot:<id> -->` splitHidden/joinHidden + `parseBlocks` + Markdown `.docs-ab` SSR
 * 6. Deep-links (`prj~<id>`, `project:<id>`), `phoneProjects.ts` helpers & `phoneImmersive`
 * 7. Real JSX + CSS-mocked SSR renders via esbuild + react-dom/server:
 *    - `PhoneChatList` (FolderPlus, 3-tab filter, Managed BotAvatar + badge vs Plain Folder, separated Project Keeper rail shortcuts)
 *    - `PhoneProjectDetail` (Managed pinned Keeper + 2 pills vs Plain quiet caption, <=1 primary CTA, PhoneActionSheet)
 *    - `AboutPanel` (linkedProject workdir, projectSessions, agent revision undo button)
 *    - `AgentRow` / `AgentDetail` / `ReassignList` (Console Keeper label, real docScope, Bot exclusion)
 *    - `TodoLaunchPopover` + `WidgetProjects` + `ProjectModal` (`initialEnableBot`) inside real `StoreProvider`
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'
import { renderToStaticMarkup } from 'react-dom/server'
import React from 'react'

const WEB = resolve(dirname(new URL(import.meta.url).pathname), '..')
const CACHE_ROOT = join(WEB, 'node_modules', '.cache', 'projects-m5-test')
const requireFromWeb = createRequire(join(WEB, 'package.json'))
const esbuild = requireFromWeb('esbuild') as typeof import('esbuild')

function ensureStorageShim(): void {
  const g = globalThis as Record<string, unknown>
  if (!g.localStorage) {
    const map = new Map<string, string>()
    g.localStorage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => { map.set(k, String(v)) },
      removeItem: (k: string) => { map.delete(k) },
      clear: () => { map.clear() },
      get length() { return map.size },
      key: (i: number) => [...map.keys()][i] ?? null,
    }
  }
  if (!g.matchMedia) {
    g.matchMedia = () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} })
  }
  if (!g.navigator) {
    g.navigator = { language: 'zh-CN', languages: ['zh-CN'] }
  }
  if (!g.window) {
    g.window = {
      localStorage: g.localStorage,
      matchMedia: g.matchMedia,
      navigator: g.navigator,
      location: { hash: '', search: '', pathname: '/' },
      addEventListener: () => {},
      removeEventListener: () => {},
      setInterval: () => 0,
      clearInterval: () => {},
      setTimeout: () => 0,
      clearTimeout: () => {},
    }
  }
  if (!g.document) {
    g.document = {
      body: {},
      activeElement: null,
      visibilityState: 'visible',
      addEventListener: () => {},
      removeEventListener: () => {},
      querySelector: () => null,
    }
  }
}
ensureStorageShim()

function makeTestPlugin(opts?: { inlinePortal?: boolean }): import('esbuild').Plugin {
  return {
    name: 'm5-test-shims',
    setup(build) {
      build.onResolve({ filter: /\.css$/ }, (args) => ({ path: args.path, namespace: 'empty-css' }))
      build.onLoad({ filter: /.*/, namespace: 'empty-css' }, () => ({ contents: '', loader: 'js' }))

      build.onResolve({ filter: /\.svg\?raw$/ }, (args) => ({ path: args.path, namespace: 'stub-svg' }))
      build.onLoad({ filter: /.*/, namespace: 'stub-svg' }, () => ({
        contents: 'export default "<svg viewBox=\\"0 0 16 16\\"></svg>"',
        loader: 'js',
      }))

      build.onLoad({ filter: /web[\\/]src[\\/]lib[\\/]i18n\.tsx$/ }, (args) => {
        let src = readFileSync(args.path, 'utf8')
        const namespaces = [
          'browser', 'calendar', 'chat', 'common', 'console', 'docs',
          'firstRun', 'inbox', 'live', 'mcp', 'onboarding', 'projects',
          'settings', 'sources', 'today', 'todoLaunch', 'workbench',
        ]
        const buildDictBlock = (lang: 'zh' | 'en', varName: string) =>
          namespaces
            .map((ns) => `import ${lang}_${ns} from '../i18n/${lang}/${ns}.ts'`)
            .join('\n')
          + `\nconst ${varName}: Record<string, Record<string, string>> = {\n`
          + namespaces.map((ns) => `  '../i18n/${lang}/${ns}.ts': ${lang}_${ns},`).join('\n')
          + `\n}`
        src = buildDictBlock('zh', 'zhFiles') + '\n' + buildDictBlock('en', 'enFiles') + '\n' + src
        src = src.replace(
          /const zhFiles = import\.meta\.glob[^\n]+/,
          '// zhFiles inlined for Node test',
        )
        src = src.replace(
          /const enFiles = import\.meta\.glob[^\n]+/,
          '// enFiles inlined for Node test',
        )
        return { contents: src, loader: 'tsx' }
      })

      build.onLoad({ filter: /web[\\/]src[\\/]lib[\\/]pagePreload\.ts$/ }, () => ({
        contents: 'export function preloadPage(): void {} export function preloadPages(): void {}',
        loader: 'ts',
      }))

      // React 19 renderToStaticMarkup requires getServerSnapshot (3rd arg) on useSyncExternalStore;
      // pass getSnapshot as server fallback strictly inside SSR tests so real StoreProvider & useLive execute unaltered.
      // When inlinePortal is requested, unwrap createPortal(x, target) -> x so overlays render in static markup.
      build.onLoad({ filter: /web[\\/]src[\\/].*\.(ts|tsx)$/ }, (args) => {
        if (/i18n\.tsx$|pagePreload\.ts$/.test(args.path)) return undefined
        const src = readFileSync(args.path, 'utf8')
        let patched = src
        if (patched.includes('useSyncExternalStore')) {
          patched = patched.replace(
            /import\s*\{([^}]*)\buseSyncExternalStore\b([^}]*)\}\s*from\s*['"]react['"]/,
            "import {$1useSyncExternalStore as __m5OrigUseSync$2} from 'react'\nconst useSyncExternalStore = (<T,>(sub: () => () => void, snap: () => T, srv?: () => T) => __m5OrigUseSync(sub, snap, srv ?? snap))",
          )
        }
        if (opts?.inlinePortal && patched.includes('createPortal')) {
          patched = patched.replace(
            /import\s*\{([^}]*)\bcreatePortal\b([^}]*)\}\s*from\s*['"]react-dom['"]/,
            "import {$1createPortal as __m5UnusedCreatePortal$2} from 'react-dom'\nconst createPortal = (node: unknown) => node as React.ReactPortal",
          )
        }
        if (patched === src) return undefined
        return { contents: patched, loader: args.path.endsWith('.tsx') ? 'tsx' : 'ts' }
      })
    },
  }
}

const EXTERNAL_PKGS = ['react', 'react-dom', 'react-dom/*', 'lucide-react', 'zustand', 'zod', 'esbuild', 'qrcode']

async function loadTs<T = Record<string, unknown>>(relPath: string, opts?: { inlinePortal?: boolean }): Promise<T> {
  mkdirSync(CACHE_ROOT, { recursive: true })
  const dir = mkdtempSync(join(CACHE_ROOT, 'mod-'))
  const out = join(dir, 'bundle.mjs')
  try {
    await esbuild.build({
      entryPoints: [join(WEB, relPath)],
      outfile: out,
      bundle: true,
      format: 'esm',
      platform: 'node',
      jsx: 'automatic',
      external: EXTERNAL_PKGS,
      plugins: [makeTestPlugin(opts)],
    })
    return (await import(pathToFileURL(out).href)) as T
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function loadInlineTsx<T = Record<string, unknown>>(code: string, opts?: { inlinePortal?: boolean; demoMode?: boolean }): Promise<T> {
  mkdirSync(CACHE_ROOT, { recursive: true })
  const dir = mkdtempSync(join(CACHE_ROOT, 'inline-'))
  const entry = join(WEB, '.__m5_test_entry.tsx')
  const out = join(dir, 'bundle.mjs')
  writeFileSync(entry, code, 'utf8')
  try {
    await esbuild.build({
      entryPoints: [entry],
      outfile: out,
      bundle: true,
      format: 'esm',
      platform: 'node',
      jsx: 'automatic',
      ...(opts?.demoMode ? { define: { 'import.meta.env': '{"VITE_AA_DEMO":"force"}' } } : {}),
      external: EXTERNAL_PKGS,
      plugins: [makeTestPlugin(opts)],
    })
    return (await import(pathToFileURL(out).href)) as T
  } finally {
    rmSync(entry, { force: true })
    rmSync(dir, { recursive: true, force: true })
  }
}

/* ============================================================================
 * 1. Static Checks: i18n parity & token-only M5 CSS rules
 * ========================================================================== */

test('i18n zh/en parity holds across all files touched in M5', () => {
  for (const file of ['common.ts', 'projects.ts', 'todoLaunch.ts']) {
    const zh = readFileSync(join(WEB, 'src/i18n/zh', file), 'utf8')
    const en = readFileSync(join(WEB, 'src/i18n/en', file), 'utf8')
    const keys = (src: string) => [...src.matchAll(/^\s*"([^"]+)":/gm)].map((m) => m[1]).sort()
    assert.deepEqual(keys(zh), keys(en), `i18n key mismatch in ${file}`)
  }
})

test('M5 CSS additions use CSS custom properties cleanly (no hardcoded hex/rgb colors)', () => {
  const checks: { file: string; marker: string }[] = [
    { file: 'src/pages/chat/phone-chat.css', marker: 'Mobile Projects: Level 1 list' },
    { file: 'src/features/chat/chat-ext.css', marker: 'M5 Feature 23:' },
    { file: 'src/features/extraction/extraction.css', marker: 'Project binding & ProposalCard' },
    { file: 'src/pages/docs/docs.css', marker: 'Linked project bar, Bot revision receipt' },
    { file: 'src/pages/today/today.css', marker: '.wb-proj-item', endMarker: '/* Docs / Pinned widget */' },
  ] as { file: string; marker: string; endMarker?: string }[]
  for (const { file, marker, endMarker } of checks) {
    const src = readFileSync(join(WEB, file), 'utf8')
    const idx = src.indexOf(marker)
    assert.ok(idx >= 0, `expected M5 marker "${marker}" in ${file}`)
    const endIdx = endMarker ? src.indexOf(endMarker, idx) : -1
    const tail = endIdx > idx ? src.slice(idx, endIdx) : src.slice(idx)
    assert.equal(/#[0-9a-fA-F]{3,8}\b/.test(tail), false, `hardcoded hex color in ${file} after ${marker}`)
    assert.equal(/\brgba?\s*\(/i.test(tail), false, `hardcoded rgb()/rgba() in ${file} after ${marker}`)
  }
})

/* ============================================================================
 * 2. Extraction Proposal Target (`mode: 'project_bot'`)
 * ========================================================================== */

test('parseProposalTarget & proposalTargetView preserve project_bot, projectId, botAgentId & fallbackMode', async () => {
  const mod = await loadTs<{
    parseProposalTarget: (raw: unknown) => {
      mode: string; projectId?: string; botAgentId?: string; fallbackMode?: string; agentId?: string; deviceId?: string; cwd?: string
    }
    proposalTargetView: (t: unknown) => {
      mode: string; projectId?: string; botAgentId?: string; fallbackMode?: string; agentName: string; cwd?: string
    }
  }>('src/lib/api/extraction.ts')

  const parsed = mod.parseProposalTarget({
    mode: 'project_bot',
    projectId: 'prj_1',
    botAgentId: 'dev_mac:bot_1',
    fallbackMode: 'new',
    agentId: 'claude',
    deviceId: 'dev_mac',
    cwd: '~/Work/AnywhereAI',
  })
  assert.equal(parsed.mode, 'project_bot')
  assert.equal(parsed.projectId, 'prj_1')
  assert.equal(parsed.botAgentId, 'dev_mac:bot_1')
  assert.equal(parsed.fallbackMode, 'new')
  assert.equal(parsed.deviceId, 'dev_mac')
  assert.equal(parsed.cwd, '~/Work/AnywhereAI')

  const view = mod.proposalTargetView(parsed)
  assert.equal(view.mode, 'project_bot')
  assert.equal(view.projectId, 'prj_1')
  assert.equal(view.botAgentId, 'dev_mac:bot_1')
  assert.equal(view.fallbackMode, 'new')
  assert.equal((view as unknown as { agentId?: string }).agentId, 'claude')
})

/* ============================================================================
 * 3. TodoLaunchPopover Core (auto-project, lock, Bot #1, E_DEVICE_OFFLINE)
 * ========================================================================== */

test('resolveTodoProject, rankAgents & resolveLaunchPreview enforce project bindings and E_DEVICE_OFFLINE', async () => {
  const core = await loadTs<{
    resolveTodoProject: (projects: unknown[], todo: unknown) => { id: string } | undefined
    rankAgents: (ctx: unknown, todo: unknown) => { agent: { id: string }; isProjectBotTarget?: boolean; online: boolean; score: number }[]
    resolveLaunchPreview: (ctx: unknown, todo: unknown, override?: unknown) => {
      agent?: { id: string }
      isProjectBotTarget?: boolean
      device?: { id: string }
      cwd: string
      cwdLockedRoot?: string
      blocker?: string
      willQueue?: boolean
    }
  }>('src/lib/todoLaunchCore.ts')

  const projects = [
    {
      id: 'prj_1',
      name: 'AnywhereAI',
      slug: 'anywhereai',
      description: '',
      status: 'active',
      deviceId: 'dev_mac',
      deviceName: 'MacBook Pro',
      deviceOnline: true,
      rootPath: '/Users/dev/AnywhereAI',
      docPath: 'projects/anywhereai.md',
      hasBot: true,
      botAgentId: 'bot_1',
      botDeviceId: 'dev_mac',
      botSessionId: 'sess_bot_1',
      defaultAgentId: 'claude',
      defaultPermission: 'write',
      defaultModel: null,
      defaultEffort: null,
      routingHint: '',
      autonomyMode: 'auto_low_risk',
      statusSummary: 'Sprint M5',
      statusMeta: {},
      createdAt: 1,
      updatedAt: 100,
      archivedAt: null,
    },
  ]

  const devices = [
    { id: 'dev_mac', name: 'MacBook Pro', platform: 'macos', state: 'online', active: true, lastSeen: '2026-11-29T10:00:00Z', tools: [] },
    { id: 'dev_win', name: 'Workstation', platform: 'windows', state: 'online', active: false, lastSeen: '2026-11-29T10:00:00Z', tools: [] },
  ]

  const agents = [
    { id: 'dev_mac:bot_1', name: 'AnywhereAI 管家', role: 'Project Keeper', kind: 'server-bot', deviceId: 'dev_mac', projectId: 'prj_1', state: 'idle', model: 'sonnet', tokensToday: 0, docScope: { read: '*', write: '*' } },
    { id: 'dev_mac:claude', name: 'Claude Code', role: 'CLI', kind: 'cli', deviceId: 'dev_mac', state: 'idle', model: 'sonnet', tokensToday: 0, docScope: { read: '*', write: '*' } },
    { id: 'dev_win:codex', name: 'Codex', role: 'CLI', kind: 'cli', deviceId: 'dev_win', state: 'idle', model: 'o3', tokensToday: 0, docScope: { read: '*', write: '*' } },
    { id: 'chief', name: 'Anywhere', role: 'Chief', kind: 'super', deviceId: null, state: 'idle', model: 'sonnet', tokensToday: 0, docScope: { read: '*', write: '*' } },
  ]

  const todoByDoc = {
    id: 'td_1',
    text: 'Fix M5 mobile drawer',
    done: false,
    projectPath: 'projects/anywhereai.md',
    doc: { path: 'projects/anywhereai.md', title: 'AnywhereAI' },
  }
  const todoByTag = {
    id: 'td_2',
    text: 'Verify @project(anywhereai) build',
    done: false,
  }
  const todoByField = {
    id: 'td_2b',
    text: 'Verify build',
    done: false,
    project: 'anywhereai',
  }

  assert.equal(core.resolveTodoProject(projects, todoByDoc)?.id, 'prj_1')
  assert.equal(core.resolveTodoProject(projects, todoByTag)?.id, 'prj_1')
  assert.equal(core.resolveTodoProject(projects, todoByField)?.id, 'prj_1')

  const ranked = core.rankAgents({ agents, devices, sessions: [], projects }, todoByDoc) as unknown as {
    agent: { id: string }
    isProjectBotTarget?: boolean
    online: boolean
    score: number
  }[]
  assert.equal(ranked[0]?.isProjectBotTarget, true)
  assert.equal(ranked[0]?.agent.id, 'dev_mac:bot_1')
  // Device lock excludes Workstation's Codex & Chief when project is bound
  assert.equal(ranked.some((r) => r.agent.id === 'dev_win:codex'), false)
  assert.equal(ranked.some((r) => r.agent.id === 'chief'), false)
  assert.equal(ranked.some((r) => r.agent.id === 'dev_mac:claude'), true)

  // Override cwd outside project root snaps back to bound rootPath
  const previewOutside = core.resolveLaunchPreview(
    { agents, devices, sessions: [], todos: [], projects },
    todoByDoc,
    { agentId: 'dev_mac:claude', cwd: '/Users/dev/OtherRepo' },
  )
  assert.equal(previewOutside.device?.id, 'dev_mac')
  assert.equal(previewOutside.cwd, '/Users/dev/AnywhereAI')
  assert.equal(previewOutside.cwdLockedRoot, '/Users/dev/AnywhereAI')

  // Valid subpath within rootPath is preserved
  const previewInside = core.resolveLaunchPreview(
    { agents, devices, sessions: [], todos: [], projects },
    todoByDoc,
    { agentId: 'dev_mac:claude', cwd: '/Users/dev/AnywhereAI/platform/web' },
  )
  assert.equal(previewInside.cwd, '/Users/dev/AnywhereAI/platform/web')

  // Bound device offline sets blocker = E_DEVICE_OFFLINE and NEVER falls back to dev_win
  const offlineDevices = devices.map((d) => d.id === 'dev_mac' ? { ...d, state: 'offline' } : d)
  const offlinePreview = core.resolveLaunchPreview(
    { agents, devices: offlineDevices, sessions: [], todos: [], projects },
    todoByDoc,
  )
  assert.equal(offlinePreview.blocker, 'E_DEVICE_OFFLINE')
  assert.equal(offlinePreview.willQueue, false)
  assert.equal(offlinePreview.device?.id, 'dev_mac')

  // Backward compatibility when `projects` is omitted
  const legacyPreview = core.resolveLaunchPreview(
    { agents, devices, sessions: [], todos: [] },
    { id: 'td_3', text: 'Unbound todo', done: false, tags: [] },
  )
  assert.ok(legacyPreview.agent?.id)
})

/* ============================================================================
 * 4. Command Palette (`⌘K`) `project` Group & Search Response Parsing
 * ========================================================================== */

test('parseGlobalSearchResponse & buildCommandItems index projects cleanly', async () => {
  const cmd = await loadTs<{
    parseGlobalSearchResponse: (raw: unknown) => {
      projects: { id: string; name: string; slug: string; deviceId: string; rootPath: string; hasBot: boolean }[]
      sessions: unknown[]
      messages: unknown[]
      docs: unknown[]
    }
    buildCommandItems: (input: Record<string, unknown>) => {
      items: { id: string; group: string; title: string; exec: { kind: string; page?: string; param?: string } }[]
      groups: string[]
    }
  }>('src/features/command/commandModel.ts')

  const parsed = cmd.parseGlobalSearchResponse({
    projects: [{ id: 'prj_9', name: 'Thesis', slug: 'thesis', deviceId: 'dev_1', deviceName: 'Mac', rootPath: '/Users/x/Thesis', hasBot: true }],
    sessions: [],
    messages: [],
    docs: [],
  })
  assert.equal(parsed.projects.length, 1)
  assert.equal(parsed.projects[0]?.id, 'prj_9')
  assert.equal(parsed.projects[0]?.hasBot, true)

  // Missing `projects` key falls back safely to empty array
  assert.deepEqual(cmd.parseGlobalSearchResponse({ sessions: [] }).projects, [])

  const built = cmd.buildCommandItems({
    query: 'thesis',
    lang: 'zh',
    live: true,
    docs: [],
    documentBodies: {},
    projects: [
      {
        id: 'prj_9',
        name: 'Thesis',
        slug: 'thesis',
        description: '',
        status: 'active',
        deviceId: 'dev_1',
        deviceName: 'Mac',
        rootPath: '/Users/x/Thesis',
        docPath: null,
        botAgentId: 'bot_9',
        botDeviceId: 'dev_1',
        botSessionId: 'sess_bot_9',
        defaultAgentId: null,
        defaultPermission: 'write',
        defaultModel: null,
        defaultEffort: null,
        routingHint: '',
        autonomyMode: 'auto_low_risk',
        statusSummary: 'Drafting chapter 3',
        statusMeta: {},
        createdAt: 1,
        updatedAt: 10,
        archivedAt: null,
        hasBot: true,
      },
    ],
    sessions: [],
    agents: [],
    todos: [],
    events: [],
    inbox: [],
    sources: [],
    devices: [],
    pageOrder: ['today', 'chat'],
    labels: {
      pageTitles: { today: '今天', chat: '对话' },
      tabs: {},
      quickAskTitle: '问 Anywhere',
      quickAskSub: '',
      statusLabel: (s: string) => s,
      sourceKind: (k: string) => k,
      devicePlatform: (p: string) => p,
    },
    t: (k: string) => k,
  })
  const projHit = built.items.find((i) => i.group === 'project' && i.id === 'project:prj_9')
  assert.ok(projHit)
  assert.equal(projHit.exec.kind, 'nav')
  assert.equal(projHit.exec.page, 'chat')
  assert.equal(projHit.exec.param, 'sess_bot_9')

  // Plain project without sessions falls back cleanly to project:<id> deep-link
  const builtPlain = cmd.buildCommandItems({
    query: 'plainproj',
    lang: 'en',
    live: true,
    docs: [],
    documentBodies: {},
    projects: [
      {
        id: 'prj_plain',
        name: 'PlainProj',
        slug: 'plainproj',
        description: '',
        status: 'active',
        deviceId: 'dev_1',
        deviceName: 'Mac',
        rootPath: '/Users/x/PlainProj',
        docPath: null,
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
        updatedAt: 10,
        archivedAt: null,
        hasBot: false,
      },
    ],
    sessions: [],
    agents: [],
    todos: [],
    events: [],
    inbox: [],
    sources: [],
    devices: [],
    pageOrder: ['today', 'chat'],
    labels: {
      pageTitles: { today: 'Today', chat: 'Chat' },
      tabs: {},
      quickAskTitle: 'Ask Anywhere',
      quickAskSub: '',
      statusLabel: (s: string) => s,
      sourceKind: (k: string) => k,
      devicePlatform: (p: string) => p,
    },
    t: (k: string) => k,
  })
  const plainHit = builtPlain.items.find((i) => i.group === 'project' && i.id === 'project:prj_plain')
  assert.equal(plainHit?.exec.param, 'project:prj_plain')
})

/* ============================================================================
 * 5. Docs Project Bot Provenance Comment (`<!-- from:project-bot:<id> -->`)
 * ========================================================================== */

test('liveEdit & Markdown handle <!-- from:project-bot:<id> --> without leaking raw HTML comments', async () => {
  const liveEdit = await loadTs<{
    splitHidden: (raw: string) => { text: string; tail: string }
    joinHidden: (text: string, tail: string) => string
  }>('src/pages/docs/liveEdit.ts')

  const line = '- Bot updated progress <!-- from:project-bot:prj_1 -->'
  const split = liveEdit.splitHidden(line)
  assert.equal(split.text, '- Bot updated progress')
  assert.match(split.tail, /from:project-bot:prj_1/)
  assert.equal(liveEdit.joinHidden('- Edited progress', split.tail), '- Edited progress <!-- from:project-bot:prj_1 -->')

  const sample = '## Sprint Status\n\nProject Bot added an update. <!-- from:project-bot:prj_1 -->'
  const mdMod = await loadInlineTsx<{ renderDoc: (body: string) => string }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { Markdown } from './src/pages/docs/markdown.tsx'
    import { StoreProvider } from './src/lib/store.tsx'
    import { I18nProvider } from './src/lib/i18n.tsx'

    export function renderDoc(body: string) {
      return renderToStaticMarkup(
        <StoreProvider>
          <I18nProvider lang="zh">
            <Markdown
              body={body}
              ctx={{ docs: [], todos: [], curPath: 'projects/anywhereai.md', onOpen: () => {}, onOpenTodo: () => {} }}
            />
          </I18nProvider>
        </StoreProvider>
      )
    }
  `)
  const html = mdMod.renderDoc(sample)
  assert.ok(html.includes('docs-ab'), 'expected .docs-ab purple agent bar class')
  assert.equal(html.includes('from:project-bot:'), false, 'raw HTML provenance comment must not leak')

  // BUG-2 regressions: spaced, mixed (both orders), and multiple provenance markers
  const spacedHtml = mdMod.renderDoc('## Heading <!-- from : project-bot : prj_2 -->')
  assert.ok(spacedHtml.includes('docs-ab'), 'spaced project-bot marker activates .docs-ab')
  assert.ok(spacedHtml.includes('Heading'), 'heading text preserved')
  assert.equal(spacedHtml.includes('&lt;!--'), false, 'spaced marker must not leak HTML comment')

  const mixedHtml = mdMod.renderDoc('Line with both <!-- agent:Chief@5m --> <!-- from:project-bot:prj_1 -->')
  assert.ok(mixedHtml.includes('docs-ab'), 'mixed markers activate .docs-ab')
  assert.ok(mixedHtml.includes('Line with both'), 'prose text preserved for mixed markers')
  assert.equal(mixedHtml.includes('&lt;!--'), false, 'mixed markers must not leak HTML comments')
  assert.equal(mixedHtml.includes('agent:Chief'), false, 'agent comment must not leak when paired with project-bot')

  const mixedRevHtml = mdMod.renderDoc('Line reversed <!-- from:project-bot:prj_1 --> <!-- agent:Chief@5m -->')
  assert.ok(mixedRevHtml.includes('docs-ab'), 'reversed mixed markers activate .docs-ab')
  assert.equal(mixedRevHtml.includes('&lt;!--'), false, 'reversed mixed markers must not leak HTML comments')

  const multiHtml = mdMod.renderDoc('Two markers <!-- from:project-bot:prj_1 --> <!-- from:project-bot:prj_2 -->')
  assert.ok(multiHtml.includes('docs-ab'), 'repeated project-bot markers activate .docs-ab')
  assert.ok(multiHtml.includes('Two markers'), 'prose text preserved for repeated markers')
  assert.equal(multiHtml.includes('&lt;!--'), false, 'repeated project-bot markers must not leak HTML comments')
})

/* ============================================================================
 * 6. Deep-links & Pure Mobile Project Helpers (`phoneProjects.ts`)
 * ========================================================================== */

test('workspaces deep-links, phoneImmersive & phoneProjects helpers match Feature 23 specs', async () => {
  const ws = await loadTs<{
    projectParamOf: (id: string) => string
    projectIdOfParam: (param?: string) => string | undefined
    deepLinkProjectIdOf: (param?: string) => string | undefined
  }>('src/features/chat/workspaces.ts')
  const ph = await loadTs<{
    phoneImmersive: (page: string, param?: string) => boolean
  }>('src/shell/phone.ts')
  const pp = await loadTs<{
    sortPhoneRailAgents: <T extends { kind: string; name: string }>(agents: T[]) => T[]
    computePhoneChatListModel: (opts: unknown) => {
      projectRows: { project: { id: string }; childCount: number; pendingApprovals: number; deviceShortName: string }[]
      standaloneRows: { id: string }[]
      totalProjectsCount: number
      totalStandaloneCount: number
    }
    buildPhoneProjectActions: (project: { hasBot: boolean; docPath: string | null }, t: (k: string) => string) => { id: string; danger?: boolean }[]
  }>('src/features/chat/phoneProjects.ts')

  assert.equal(ws.projectParamOf('prj_42'), 'prj~prj_42')
  assert.equal(ws.projectIdOfParam('prj~prj_42'), 'prj_42')
  assert.equal(ws.deepLinkProjectIdOf('project:prj_42'), 'prj_42')
  assert.equal(ws.deepLinkProjectIdOf('prj~prj_42'), 'prj_42')
  assert.equal(ph.phoneImmersive('chat', 'prj~prj_42'), true)
  assert.equal(ph.phoneImmersive('chat', undefined), false)

  const sorted = pp.sortPhoneRailAgents([
    { kind: 'cli', name: 'Claude' },
    { kind: 'server-bot', name: 'Secretary' },
    { kind: 'super', name: 'Anywhere' },
  ])
  assert.deepEqual(sorted.map((a) => a.kind), ['super', 'server-bot', 'cli'])

  const managedActions = pp.buildPhoneProjectActions({ hasBot: true, docPath: 'projects/a.md' }, (k) => k)
  assert.deepEqual(managedActions.map((a) => a.id), ['newSession', 'settings', 'openDoc', 'archive', 'delete'])
  assert.equal(managedActions.at(-1)?.danger, true)

  const plainActions = pp.buildPhoneProjectActions({ hasBot: false, docPath: null }, (k) => k)
  assert.deepEqual(plainActions.map((a) => a.id), ['newSession', 'settings', 'archive', 'delete'])

  const listModel = pp.computePhoneChatListModel({
    projects: [
      { id: 'p1', name: 'Managed', slug: 'm', description: '', status: 'active', deviceId: 'd1', deviceName: 'MacBook Pro', rootPath: '/a', docPath: null, botAgentId: 'b1', botDeviceId: 'd1', botSessionId: 'sb1', defaultAgentId: null, defaultPermission: 'write', defaultModel: null, defaultEffort: null, routingHint: '', autonomyMode: 'auto_low_risk', statusSummary: 'OK', statusMeta: {}, createdAt: 1, updatedAt: 10, archivedAt: null, hasBot: true },
    ],
    sessions: [
      { id: 'sb1', agentId: 'b1', title: 'Bot', state: 'idle', startedBy: 'chief', writes: false, lastAt: '2026-11-29T10:00:00Z', projectId: 'p1' },
      { id: 's1', agentId: 'd1:claude', title: 'Child', state: 'waiting_user', pendingCount: 2, startedBy: 'you', writes: true, lastAt: '2026-11-29T10:05:00Z', projectId: 'p1' },
      { id: 's2', agentId: 'chief', title: 'Standalone', state: 'idle', startedBy: 'you', writes: false, lastAt: '2026-11-29T09:00:00Z' },
    ],
    agents: [
      { id: 'b1', name: 'Managed Bot', role: 'Keeper', kind: 'server-bot', deviceId: 'd1', projectId: 'p1', state: 'idle', model: 'm', tokensToday: 0, docScope: { read: '*', write: '*' } },
    ],
    filter: 'projects',
    query: '',
    previews: {},
    projectBotIds: new Set(['b1']),
    translateTitle: (s: string) => s,
  })
  assert.equal(listModel.totalProjectsCount, 1)
  assert.equal(listModel.totalStandaloneCount, 1)
  assert.equal(listModel.projectRows[0]?.pendingApprovals, 2)
  assert.equal(listModel.projectRows[0]?.deviceShortName, 'MacBook')
  assert.equal(listModel.standaloneRows.length, 0)
})

/* ============================================================================
 * 7. Real JSX SSR Verification (Mobile Level 1 & 2, Docs, Console, Store Widgets)
 * ========================================================================== */

test('SSR PhoneChatList & PhoneProjectDetail satisfy Feature 23 layout and <=1 primary CTA', async () => {
  const ui = await loadInlineTsx<{
    renderList: () => string
    renderManagedDetail: () => string
    renderPlainDetail: () => string
  }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { PhoneChatList, PhoneProjectDetail } from './src/pages/chat/PhoneChat.tsx'
    import { StoreProvider } from './src/lib/store.tsx'
    import { I18nProvider } from './src/lib/i18n.tsx'

    const managed = {
      id: 'prj_m', name: 'AnywhereAI', slug: 'anywhereai', description: '', status: 'active',
      deviceId: 'dev_1', deviceName: 'MacBook Pro', deviceOnline: true, rootPath: '~/Work/AnywhereAI',
      docPath: 'projects/anywhereai.md', botAgentId: 'bot_m', botDeviceId: 'dev_1', botSessionId: 'sess_bot',
      defaultAgentId: 'claude', defaultPermission: 'write', defaultModel: null, defaultEffort: null,
      routingHint: '', autonomyMode: 'auto_low_risk', statusSummary: 'PR #12 merged', statusMeta: {},
      createdAt: 1, updatedAt: 100, archivedAt: null, hasBot: true,
    }
    const plain = {
      ...managed, id: 'prj_p', name: 'BlogDraft', slug: 'blog', hasBot: false,
      botAgentId: null, botDeviceId: null, botSessionId: null, docPath: null, statusSummary: '',
    }
    const agents = [
      { id: 'chief', name: 'Anywhere', role: 'Chief', kind: 'super', deviceId: null, state: 'idle', model: 'm', tokensToday: 0, docScope: { read: '*', write: '*' } },
      { id: 'bot_m', name: 'AnywhereAI Bot', role: 'Keeper', kind: 'server-bot', deviceId: 'dev_1', projectId: 'prj_m', state: 'idle', model: 'm', tokensToday: 0, docScope: { read: '*', write: '*' } },
      { id: 'dev_1:claude', name: 'Claude Code', role: 'CLI', kind: 'cli', deviceId: 'dev_1', state: 'idle', model: 'm', tokensToday: 0, docScope: { read: '*', write: '*' } },
    ]
    const sessions = [
      { id: 'sess_bot', agentId: 'bot_m', title: 'Keeper', state: 'idle', startedBy: 'chief', writes: false, lastAt: '2026-11-29T10:00:00Z', projectId: 'prj_m' },
      { id: 'sess_1', agentId: 'dev_1:claude', title: 'Fix drawer', state: 'waiting_user', pendingCount: 2, startedBy: 'you', writes: true, lastAt: '2026-11-29T10:05:00Z', projectId: 'prj_m' },
      { id: 'sess_free', agentId: 'chief', title: 'Quick note', state: 'idle', startedBy: 'you', writes: false, lastAt: '2026-11-29T09:00:00Z' },
    ]

    export function renderList() {
      return renderToStaticMarkup(
        <StoreProvider>
          <I18nProvider lang="zh">
            <PhoneChatList
              sessions={sessions as never}
              agents={agents as never}
              allAgents={agents as never}
              projects={[managed, plain] as never}
              projectBotIds={new Set(['bot_m'])}
              unread={{}}
              previews={{}}
              onQ={() => {}}
              onPick={() => {}}
              onPickAgent={() => {}}
              onAddBot={() => {}}
              onNew={() => {}}
              onPickProject={() => {}}
              onCreateProject={() => {}}
            />
          </I18nProvider>
        </StoreProvider>
      )
    }

    export function renderManagedDetail() {
      return renderToStaticMarkup(
        <StoreProvider>
          <I18nProvider lang="zh">
            <PhoneProjectDetail
              project={managed as never}
              botAgent={agents[1] as never}
              sessions={[sessions[1]] as never}
              agents={agents as never}
              unread={{}}
              previews={{ sess_1: 'Waiting on approval' }}
              deviceOnline={true}
              onBack={() => {}}
              onPickSession={() => {}}
              onOpenBot={() => {}}
              onNewSession={() => {}}
              onEditProject={() => {}}
              onOpenDoc={() => {}}
              onArchiveProject={() => {}}
            />
          </I18nProvider>
        </StoreProvider>
      )
    }

    export function renderPlainDetail() {
      return renderToStaticMarkup(
        <StoreProvider>
          <I18nProvider lang="zh">
            <PhoneProjectDetail
              project={plain as never}
              sessions={[]}
              agents={agents as never}
              unread={{}}
              previews={{}}
              deviceOnline={true}
              onBack={() => {}}
              onPickSession={() => {}}
              onOpenBot={() => {}}
              onNewSession={() => {}}
              onEditProject={() => {}}
              onArchiveProject={() => {}}
            />
          </I18nProvider>
        </StoreProvider>
      )
    }
  `, { inlinePortal: true })

  const listHtml = ui.renderList()
  assert.equal(listHtml.includes('projects.sidebar.create'), false)
  assert.ok(listHtml.includes('创建新项目'), 'FolderPlus create project button rendered')
  assert.ok(listHtml.includes('role="tablist"'), '3-way segmented filter rendered')
  assert.ok(listHtml.includes('项目 (2)'), 'project count shown in segmented filter')
  assert.ok(listHtml.includes('ph-proj-badge'), 'pending approval badge rendered')
  // Rail keeps global Bots first and surfaces Project Bot 'AnywhereAI Bot' in a separated Project Keeper shortcut with visible project ownership
  const railSlice = listHtml.split('<div class="ph-agents"')[1]?.split('</div>')[0] ?? ''
  assert.ok(railSlice.includes('ph-agents-sep'), 'Project Keepers separated from global Bots / device CLIs in top phone rail')
  assert.ok(railSlice.includes('data-project-keeper="prj_m"') && railSlice.includes('AnywhereAI Bot'), 'Project Bot surfaced as dedicated shortcut in top phone rail')
  assert.ok(railSlice.includes('ph-agent-project') && railSlice.includes('AnywhereAI'), 'Project Bot shortcut displays owning project name')

  const managedHtml = ui.renderManagedDetail()
  assert.ok(managedHtml.includes('ph-proj-bot-card'), 'Managed detail renders pinned Keeper card')
  assert.ok(managedHtml.includes('路由 + 文档'), 'Doc capability pill rendered')
  assert.ok(managedHtml.includes('找项目管家'), 'Primary Keeper CTA rendered')
  assert.ok(managedHtml.includes('在此项目新建会话'), 'Secondary new session button rendered')
  const primaryMatchesManaged = managedHtml.match(/btn-primary/g) ?? []
  assert.equal(primaryMatchesManaged.length, 1, 'Managed detail dock keeps strictly 1 primary CTA')

  const plainHtml = ui.renderPlainDetail()
  assert.equal(plainHtml.includes('ph-proj-bot-card'), false, 'Plain detail omits Keeper card')
  assert.ok(plainHtml.includes('ph-proj-plain-cap'), 'Plain detail renders quiet caption')
  assert.equal(plainHtml.includes('dashed'), false, 'No dashed upsell banner')
  const primaryMatchesPlain = plainHtml.match(/btn-primary/g) ?? []
  assert.equal(primaryMatchesPlain.length, 1, 'Plain detail dock keeps strictly 1 primary CTA')
})

test('SSR Docs AboutPanel, Console AgentRow/AgentDetail/ReassignList & Store-backed components render cleanly', async () => {
  const mod = await loadInlineTsx<{
    renderAbout: () => string
    renderConsole: () => string
    renderStorePages: () => { todoPop: string; widget: string; projModal: string }
  }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { AboutPanel } from './src/pages/docs/parts.tsx'
    import { AgentRow, AgentDetail, ReassignList } from './src/pages/console/index.tsx'
    import { TodoLaunchPopover } from './src/features/todo-launch/TodoLaunchPopover.tsx'
    import { ProjectModal } from './src/features/chat/ProjectModal.tsx'
    import { WidgetProjects } from './src/widgets/index.tsx'
    import { StoreProvider } from './src/lib/store.tsx'
    import { I18nProvider } from './src/lib/i18n.tsx'

    const proj = {
      id: 'prj_x', name: 'AnywhereAI', slug: 'anywhereai', description: '', status: 'active',
      deviceId: 'd1', deviceName: 'MacBook Pro', deviceOnline: true, rootPath: '/Users/x/AnywhereAI',
      docPath: 'projects/anywhereai.md', botAgentId: 'bot_x', botDeviceId: 'd1', botSessionId: 'sess_bot',
      defaultAgentId: 'claude', defaultPermission: 'write', defaultModel: null, defaultEffort: null,
      routingHint: '', autonomyMode: 'auto_low_risk', statusSummary: 'Ready', statusMeta: {},
      createdAt: 1, updatedAt: 100, archivedAt: null, hasBot: true,
    }
    const botAgent = {
      id: 'bot_x', name: 'Bot X', role: 'Keeper', kind: 'server-bot', deviceId: 'd1',
      projectId: 'prj_x', state: 'idle', model: 'sonnet', tokensToday: 1200, docScope: { read: '*', write: '*' },
    }

    export function renderAbout() {
      return renderToStaticMarkup(
        <I18nProvider lang="zh">
          <AboutPanel
            node={{ path: 'projects/anywhereai.md', title: 'AnywhereAI', type: 'project', zone: 'shared', updatedAt: '2026-11-29T10:00:00' } as never}
            body={'# AnywhereAI\\n\\n## Progress\\nDone.'}
            backlinks={[]}
            revs={[
              { by: 'Bot X', agent: true, ago: 1, at: '2026-11-29T10:00:00Z', summary: 'edit', changesetId: 'cs_123' },
            ]}
            linkedProject={proj as never}
            projectSessions={[{ id: 's_1', agentId: 'd1:claude', title: 'Fix M5', state: 'idle', startedBy: 'you', writes: true, lastAt: '2026-11-29T10:00:00Z', projectId: 'prj_x' }] as never}
            hideTitle={true}
            onOpen={() => {}}
            onRevertChangeset={() => {}}
          />
        </I18nProvider>
      )
    }

    export function renderConsole() {
      return renderToStaticMarkup(
        <StoreProvider>
          <I18nProvider lang="zh">
            <ul>
              <AgentRow agent={botAgent as never} project={proj as never} selected={false} onOpen={() => {}} go={() => {}} />
            </ul>
            <AgentDetail agent={botAgent as never} project={proj as never} onClose={() => {}} go={() => {}} onPause={() => {}} panel={false} />
            <ReassignList projectBotIds={new Set(['bot_x'])} onPick={() => {}} />
          </I18nProvider>
        </StoreProvider>
      )
    }

    export function renderStorePages() {
      const todo = { id: 't1', text: 'Ship M5', done: false, tags: [] }
      const todoPop = renderToStaticMarkup(
        <StoreProvider>
          <I18nProvider lang="zh">
            <TodoLaunchPopover todo={todo as never} open={true} onClose={() => {}} />
          </I18nProvider>
        </StoreProvider>
      )
      const widget = renderToStaticMarkup(
        <StoreProvider>
          <I18nProvider lang="zh">
            <WidgetProjects go={() => {}} />
          </I18nProvider>
        </StoreProvider>
      )
      const projModal = renderToStaticMarkup(
        <StoreProvider>
          <I18nProvider lang="zh">
            <ProjectModal open={true} initialEnableBot={true} onClose={() => {}} onSaved={() => {}} />
          </I18nProvider>
        </StoreProvider>
      )
      return { todoPop, widget, projModal }
    }
  `, { inlinePortal: true, demoMode: true })

  const aboutHtml = mod.renderAbout()
  assert.ok(aboutHtml.includes('/Users/x/AnywhereAI'), 'AboutPanel renders project rootPath')
  assert.ok(aboutHtml.includes('Fix M5'), 'AboutPanel renders project child session')
  assert.ok(aboutHtml.includes('docs-rev-undo'), 'AboutPanel renders undo button for agent changeset')

  const consoleHtml = mod.renderConsole()
  assert.ok(consoleHtml.includes('项目管家 · AnywhereAI'), `Console labels Project Bot cleanly; got: ${consoleHtml.slice(0, 500)}`)
  assert.ok(consoleHtml.includes('仅本项目 · MacBook Pro · /Users/x/AnywhereAI'), 'Console shows device/root isolation badge')
  assert.ok(consoleHtml.includes('projects/anywhereai/**'), 'Console replaces * scope with normalized project dir scope')
  // ReassignList rendered no Project Bot ('AnywhereAI' / 'Bot X' inside .console-pick is excluded)
  const pickSlice = consoleHtml.split('class="list console-pick"')[1] ?? ''
  assert.equal(pickSlice.includes('Bot X'), false, 'ReassignList excludes Project Bots')

  const pages = mod.renderStorePages()
  assert.ok(pages.todoPop.includes('class="tl"'), `TodoLaunchPopover renders in real StoreProvider; got: ${pages.todoPop.slice(0, 300)}`)
  assert.ok(pages.widget.includes('wb-proj-list'), 'WidgetProjects renders in real StoreProvider')
  assert.ok(pages.projModal.length > 0, 'ProjectModal with initialEnableBot renders cleanly')
})

test('BUG-1 regression: TaskProposalCard never leaks cross-device agentId and disables Approve when bound device has 0 CLIs', async () => {
  const mod = await loadInlineTsx<{
    renderCases: () => { managedZeroCli: string; plainZeroCli: string; managedBotDefault: string }
  }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { TaskProposalCard } from './src/features/extraction/ExtractionCards.tsx'
    import { put, invalidate } from './src/lib/cache.ts'
    import { StoreProvider } from './src/lib/store.tsx'
    import { I18nProvider } from './src/lib/i18n.tsx'

    const managedProject = {
      id: 'prj_1', name: 'App', slug: 'app', description: '', status: 'active',
      deviceId: 'dev_mac', deviceName: 'MacBook Pro', deviceOnline: true, rootPath: '/repo',
      docPath: 'projects/app.md', botAgentId: 'bot_1', botDeviceId: 'dev_mac', botSessionId: 'sess_bot_1',
      defaultAgentId: null, defaultPermission: 'write', defaultModel: null, defaultEffort: null,
      routingHint: '', autonomyMode: 'auto_low_risk', statusSummary: 'Ready', statusMeta: {},
      createdAt: 1, updatedAt: 100, archivedAt: null, hasBot: true,
    }
    const plainProject = {
      ...managedProject, id: 'prj_plain', name: 'PlainApp', slug: 'plainapp',
      hasBot: false, botAgentId: null, botDeviceId: null, botSessionId: null, docPath: null,
    }
    const devices = [
      { id: 'dev_mac', name: 'MacBook Pro', platform: 'macos', createdAt: 1, revoked: false, online: true, agents: [] },
      { id: 'dev_win', name: 'Workstation', platform: 'windows', createdAt: 1, revoked: false, online: true, agents: [] },
    ]
    const agentsZeroMacCli = [
      { id: 'bot_1', deviceId: 'dev_mac', deviceName: 'MacBook Pro', deviceOnline: true, kind: 'server-bot', name: 'App Keeper', projectId: 'prj_1', state: 'ready' },
      { id: 'codex', deviceId: 'dev_win', deviceName: 'Workstation', deviceOnline: true, kind: 'cli', name: 'Codex', state: 'ready' },
    ]
    const agentsWithMacCli = [
      ...agentsZeroMacCli,
      { id: 'claude', deviceId: 'dev_mac', deviceName: 'MacBook Pro', deviceOnline: true, kind: 'cli', name: 'Claude Code', state: 'ready' },
    ]

    function renderCard(proposal: Record<string, unknown>) {
      return renderToStaticMarkup(
        <StoreProvider>
          <I18nProvider lang="zh">
            <TaskProposalCard
              proposal={proposal as never}
              onChanged={async () => {}}
              onDispatchFailed={() => {}}
            />
          </I18nProvider>
        </StoreProvider>
      )
    }

    export function renderCases() {
      try {
        put('live:demo:projects:status=active', [managedProject, plainProject])
        put('live:demo:devices', devices)
        put('live:demo:agents', agentsZeroMacCli)

        const managedZeroCli = renderCard({
          id: 'prop_cross_1',
          title: 'Run build check',
          goal: 'Verify app build',
          doneWhen: ['Build green'],
          target: { mode: 'new', projectId: 'prj_1', deviceId: 'dev_mac', agentId: 'dev_win:codex', cwd: '/etc/evil' },
          message: 'Run npm test',
          sideEffects: [],
          risk: 'low',
          contentHash: 'h1',
          status: 'pending',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        })

        const plainZeroCli = renderCard({
          id: 'prop_cross_2',
          title: 'Run lint check',
          goal: 'Verify plain project lint',
          doneWhen: ['Lint green'],
          target: { mode: 'new', projectId: 'prj_plain', deviceId: 'dev_mac', agentId: 'dev_win:codex', cwd: '/etc/evil' },
          message: 'Run lint',
          sideEffects: [],
          risk: 'low',
          contentHash: 'h2',
          status: 'pending',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        })

        put('live:demo:agents', agentsWithMacCli)
        const managedBotDefault = renderCard({
          id: 'prop_bot_1',
          title: 'Coordinate release',
          goal: 'Route via keeper',
          doneWhen: ['Release tagged'],
          target: { mode: 'project_bot', projectId: 'prj_1', botAgentId: 'bot_1', deviceId: 'dev_mac', cwd: '/repo' },
          message: 'Prepare release',
          sideEffects: [],
          risk: 'low',
          contentHash: 'h3',
          status: 'pending',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        })

        return { managedZeroCli, plainZeroCli, managedBotDefault }
      } finally {
        invalidate('live:demo:projects:status=active')
        invalidate('live:demo:devices')
        invalidate('live:demo:agents')
      }
    }
  `)

  const { managedZeroCli, plainZeroCli, managedBotDefault } = mod.renderCases()

  for (const [label, html] of [['managedZeroCli', managedZeroCli], ['plainZeroCli', plainZeroCli]] as const) {
    assert.equal(html.includes('dev_win:codex'), false, `${label}: cross-device agentId must never leak`)
    assert.equal(html.includes('Codex'), false, `${label}: cross-device agent name must never leak`)
    assert.equal(html.includes('/etc/evil'), false, `${label}: out-of-root cwd must clamp to project root`)
    assert.ok(html.includes('绑定设备暂无可用 CLI Agent'), `${label}: empty CLI notice rendered`)
    assert.match(html, /<button[^>]*disabled=""[^>]*>批准并派活<\/button>/, `${label}: Approve button disabled when bound device has 0 CLIs`)
  }

  assert.ok(managedBotDefault.includes('ext-proj-badge'), 'canonical project_bot proposal renders project badge')
  assert.ok(managedBotDefault.includes('交给项目管家路由（推荐）'), 'canonical project_bot proposal renders keeper mode tab')
  assert.doesNotMatch(managedBotDefault, /<button[^>]*disabled=""[^>]*>批准并派活<\/button>/, 'canonical project_bot Approve button remains enabled')
})

test('M5 regression: TaskProposalCard falls back from stale project_bot target to direct_cli when project is downgraded to plain', async () => {
  const mod = await loadInlineTsx<{
    renderDowngraded: () => { withCli: string; zeroCli: string }
  }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { TaskProposalCard } from './src/features/extraction/ExtractionCards.tsx'
    import { put, invalidate } from './src/lib/cache.ts'
    import { StoreProvider } from './src/lib/store.tsx'
    import { I18nProvider } from './src/lib/i18n.tsx'

    const downgradedPlain = {
      id: 'prj_down', name: 'DownApp', slug: 'downapp', description: '', status: 'active',
      deviceId: 'dev_mac', deviceName: 'MacBook Pro', deviceOnline: true, rootPath: '/repo/down',
      docPath: null, botAgentId: null, botDeviceId: null, botSessionId: null,
      defaultAgentId: null, defaultPermission: 'write', defaultModel: null, defaultEffort: null,
      routingHint: '', autonomyMode: 'auto_low_risk', statusSummary: '', statusMeta: {},
      createdAt: 1, updatedAt: 100, archivedAt: null, hasBot: false,
    }
    const devices = [
      { id: 'dev_mac', name: 'MacBook Pro', platform: 'macos', createdAt: 1, revoked: false, online: true, agents: [] },
    ]
    const agentsWithCli = [
      { id: 'claude', deviceId: 'dev_mac', deviceName: 'MacBook Pro', deviceOnline: true, kind: 'cli', name: 'Claude Code', state: 'ready' },
    ]
    const staleBotProposal = {
      id: 'prop_stale_bot',
      title: 'Fix downgraded project build',
      goal: 'Verify fallback to direct CLI',
      doneWhen: ['Tests pass'],
      target: { mode: 'project_bot', projectId: 'prj_down', botAgentId: 'old_bot', deviceId: 'dev_mac', cwd: '/repo/down' },
      message: 'Fix build',
      sideEffects: [],
      risk: 'low',
      contentHash: 'h_down',
      status: 'pending',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }

    function renderCard() {
      return renderToStaticMarkup(
        <StoreProvider>
          <I18nProvider lang="zh">
            <TaskProposalCard
              proposal={staleBotProposal as never}
              onChanged={async () => {}}
              onDispatchFailed={() => {}}
            />
          </I18nProvider>
        </StoreProvider>
      )
    }

    export function renderDowngraded() {
      try {
        put('live:demo:projects:status=active', [downgradedPlain])
        put('live:demo:devices', devices)
        put('live:demo:agents', agentsWithCli)
        const withCli = renderCard()

        put('live:demo:agents', [])
        const zeroCli = renderCard()
        return { withCli, zeroCli }
      } finally {
        invalidate('live:demo:projects:status=active')
        invalidate('live:demo:devices')
        invalidate('live:demo:agents')
      }
    }
  `)

  const { withCli, zeroCli } = mod.renderDowngraded()
  assert.equal(withCli.includes('交给项目管家路由'), false, 'downgraded plain project must not render keeper route toggle')
  assert.equal(withCli.includes('自动调度执行 Agent'), false, 'downgraded plain project must not stay on stale project_bot mode')
  assert.ok(withCli.includes('Claude Code') && withCli.includes('/repo/down'), 'downgraded plain project falls back to direct CLI on bound device')
  assert.doesNotMatch(withCli, /<button[^>]*disabled=""[^>]*>批准并派活<\/button>/, 'Approve remains enabled when bound device has CLI')

  assert.ok(zeroCli.includes('绑定设备暂无可用 CLI Agent'), 'downgraded plain project with 0 CLIs shows missingBoundCli warning')
  assert.match(zeroCli, /<button[^>]*disabled=""[^>]*>批准并派活<\/button>/, 'downgraded plain project with 0 CLIs disables Approve')
})

test('todo-launch regressions: project-scoped attach/resume isolation, device-bot cwd lock, and Docs Start buttons', async () => {
  const core = await loadTs<{
    isExecAgentKind: (kind?: string) => boolean
    resolveLaunchPreview: (ctx: unknown, todo: unknown, override?: unknown) => {
      agent?: { id: string }
      mode: string
      cwd: string
      cwdLockedRoot?: string
      boundSession?: { id: string }
      attachable: { id: string }[]
    }
  }>('src/lib/todoLaunchCore.ts')

  const projectA = {
    id: 'prj_a', name: 'Project A', slug: 'project-a', description: '', status: 'active',
    deviceId: 'dev_mac', deviceName: 'MacBook Pro', deviceOnline: true, rootPath: '/Users/dev/ProjectA',
    docPath: 'projects/project-a', hasBot: false, botAgentId: null, botDeviceId: null, botSessionId: null,
    defaultAgentId: 'dsh', defaultPermission: 'write', defaultModel: null, defaultEffort: null,
    routingHint: '', autonomyMode: 'auto_low_risk', statusSummary: '', statusMeta: {},
    createdAt: 1, updatedAt: 100, archivedAt: null,
  }
  const devices = [
    { id: 'dev_mac', name: 'MacBook Pro', platform: 'macos', state: 'online', active: true, lastSeen: '2026-11-30T10:00:00Z', tools: [] },
  ]
  const agents = [
    { id: 'dev_mac:dsh', name: 'DSH', role: 'Device Agent', kind: 'device-bot', deviceId: 'dev_mac', state: 'idle', model: 'sonnet', tokensToday: 0, docScope: { read: '*', write: '*' } },
    { id: 'dev_mac:claude', name: 'Claude Code', role: 'CLI', kind: 'cli', deviceId: 'dev_mac', state: 'idle', model: 'sonnet', tokensToday: 0, docScope: { read: '*', write: '*' } },
  ]
  const sessions = [
    { id: 'ses_same', agentId: 'dev_mac:claude', title: 'Same project', cwd: '/Users/dev/ProjectA/web', projectId: 'prj_a', state: 'idle', startedBy: 'you', writes: true, engineRef: 'eng_same', lastAt: '2026-11-30T10:00:00Z' },
    { id: 'ses_other', agentId: 'dev_mac:claude', title: 'Other project', cwd: '/Users/dev/ProjectB', projectId: 'prj_b', state: 'idle', startedBy: 'you', writes: true, engineRef: 'eng_other', lastAt: '2026-11-30T10:01:00Z' },
    { id: 'ses_unbound', agentId: 'dev_mac:claude', title: 'Unbound session', cwd: '/Users/dev/Scratch', projectId: null, state: 'idle', startedBy: 'you', writes: true, engineRef: 'eng_unbound', lastAt: '2026-11-30T10:02:00Z' },
  ]
  const todo = {
    id: 'td_iso', text: 'Ship feature', done: false, project: 'project-a',
    sessionIds: ['ses_other', 'ses_unbound'],
    doc: { path: 'projects/project-a', line: 5 },
  }

  // 1. device-bot execution agent automatically receives project rootPath & lock
  assert.equal(core.isExecAgentKind('cli'), true)
  assert.equal(core.isExecAgentKind('device-bot'), true)
  assert.equal(core.isExecAgentKind('server-bot'), false)
  const dshPreview = core.resolveLaunchPreview({ agents, devices, sessions, todos: [todo], projects: [projectA] }, todo, { agentId: 'dev_mac:dsh' })
  assert.equal(dshPreview.agent?.id, 'dev_mac:dsh')
  assert.equal(dshPreview.cwd, '/Users/dev/ProjectA')
  assert.equal(dshPreview.cwdLockedRoot, '/Users/dev/ProjectA')

  // 2. attachable & boundSession strictly exclude cross-project and unbound sessions
  const claudePreview = core.resolveLaunchPreview({ agents, devices, sessions, todos: [todo], projects: [projectA] }, todo, { agentId: 'dev_mac:claude' })
  assert.equal(claudePreview.boundSession, undefined, 'cross-project / unbound historical sessions must not become boundSession')
  assert.equal(claudePreview.mode, 'new', 'must not auto-resume a session from another project')
  assert.deepEqual(claudePreview.attachable.map((s) => s.id), ['ses_same'], 'attachable must only include sessions belonging to the bound project')

  // Explicit cross-project sessionId override is ignored
  const crossAttach = core.resolveLaunchPreview({ agents, devices, sessions, todos: [todo], projects: [projectA] }, todo, { agentId: 'dev_mac:claude', sessionId: 'ses_other' })
  assert.equal(crossAttach.mode, 'new')

  // 3. TodoLaunchPopover uses isExecAgentKind (covers both cli and device-bot) and renders workdir input
  const popSrc = readFileSync(join(WEB, 'src/features/todo-launch/TodoLaunchPopover.tsx'), 'utf8')
  assert.ok(popSrc.includes('isExecAgentKind(pv.agent?.kind)'), 'TodoLaunchPopover must treat device-bot execution agents identically to cli for workdir lock')
  assert.equal(popSrc.includes("pv.agent?.kind === 'cli'"), false, 'TodoLaunchPopover must not hardcode cli-only workdir visibility')

  // 4. Docs Markdown & QueryBlock render Start buttons for open project todos and omit Start on completed todos
  const seededMod = await loadInlineTsx<{ renderIndexedDoc: () => { html: string; openCount: number; doneCount: number } }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { Markdown } from './src/pages/docs/markdown.tsx'
    import { StoreProvider, useStore } from './src/lib/store.tsx'
    import { I18nProvider } from './src/lib/i18n.tsx'
    import { BODIES } from './src/pages/docs/data.ts'

    let captured = { openCount: 0, doneCount: 0 }
    function Inner() {
      const { todos } = useStore()
      const projDoc = Object.keys(BODIES.zh).find((p) => p.startsWith('projects/') && todos.some((t) => t.doc?.path === p && !t.done))
      if (!projDoc) throw new Error('no demo project doc with open todo')
      const body = BODIES.zh[projDoc] + '\\n\\n\`\`\`query\\ntasks project=self\\n\`\`\`\\n'
      const openTodos = todos.filter((t) => t.doc?.path === projDoc && !t.done)
      const doneTodos = todos.filter((t) => t.doc?.path === projDoc && t.done)
      captured = { openCount: openTodos.length, doneCount: doneTodos.length }
      return (
        <Markdown
          body={body}
          ctx={{
            resolve: () => null,
            open: () => {},
            docPath: projDoc,
            onOpenTodoDetail: () => {},
            onStartTodo: () => {},
            onOpenTodoSession: () => {},
          }}
        />
      )
    }

    export function renderIndexedDoc() {
      const html = renderToStaticMarkup(
        <StoreProvider>
          <I18nProvider lang="zh">
            <Inner />
          </I18nProvider>
        </StoreProvider>
      )
      return { html, ...captured }
    }
  `, { demoMode: true })
  const { html: docHtml, openCount } = seededMod.renderIndexedDoc()
  assert.ok(openCount >= 1, 'demo project doc should have at least one open todo')
  assert.ok(docHtml.includes('docs-todo-chip'), 'project doc task lines and query blocks must render TodoSessionChip')
  assert.ok(docHtml.includes('tl-start docs-todo-chip') || docHtml.includes('tl-chip'), 'open project todos render Start or active session chip')
  assert.ok(docHtml.includes('docs-query-list'), 'QueryBlock renders project todos')
  // Every done task list item must NOT contain a Start button
  const doneItems = [...docHtml.matchAll(/<li[^>]*class="[^"]*is-task[^"]*"[^>]*>[\s\S]*?<\/li>/g)]
    .map((m) => m[0])
    .filter((li) => li.includes('docs-struck'))
  for (const li of doneItems) {
    assert.equal(li.includes('tl-start'), false, 'completed todo list item must not render Start button')
  }
})
