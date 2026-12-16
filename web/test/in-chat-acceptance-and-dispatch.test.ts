/**
 * Unit & SSR tests for Phase 3:
 * - In-Chat Acceptance (`selectSessionAcceptances`, `AcceptanceTab`, Inspector `'acceptance'` tab & persistence)
 * - Bidirectional dispatch/session links (`[[session:<id>|label]]`, `extractDispatchedSessionRef`,
 *   `extractAcceptanceRef`, `Transcript` inline jump/acceptance pills, and `ProjectContextBar` actions).
 */
import { describe, it, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import {
  addLauncherTab,
  convertTabTo,
  createInitialWorkspaceTabs,
  inspectorTabOf,
  openSingletonWorkspaceTab,
  sanitizeWorkspaceTabs,
  selectWorkspaceTab,
} from '../src/features/inspector/workspaceTabs.ts'
import {
  clearAllSessionInspectorStates,
  normalizeInspectorTab,
  readSessionInspectorState,
  writeSessionInspectorState,
} from '../src/features/inspector/panelSessionStore.ts'
import {
  INSPECTOR_FILES_STORAGE_KEY,
  bindSessionPersistKey,
  clearAllSessionFiles,
  fileSessionKey,
  flushInspectorFilesPersistence,
  readSessionWorkspaceTabs,
  writeSessionWorkspaceTabs,
} from '../src/features/inspector/fileSessionStore.ts'
import {
  encodeInternalMarkdownLinks,
  encodeSessionHref,
  extractAcceptanceIdFromText,
  extractAcceptanceRef,
  extractDispatchedSessionRef,
  linkifyDocRefs,
  normalizeSessionTarget,
  sessionIdFromHref,
  splitPlainTextTokens,
  stripWikilinksForPreview,
} from '../src/features/chat/wikilinks.ts'
import { formatReminderSummary } from '../src/features/notifications/reminderSummary.ts'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')
const cacheRoot = join(webRoot, 'node_modules', '.cache', 'in-chat-acceptance-test')

async function loadInlineTsx<T = Record<string, unknown>>(contents: string): Promise<T> {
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
  if (!g.matchMedia) g.matchMedia = () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} })
  // Node >= 21 ships a global `navigator` whose language follows the host locale; pin zh-CN for Chinese SSR assertions.
  Object.defineProperty(g, 'navigator', { value: { language: 'zh-CN', languages: ['zh-CN'] }, configurable: true, writable: true })
  if (!g.location) {
    g.location = { hash: '', search: '?aa-demo', pathname: '/' }
  }
  if (!g.window) {
    g.window = {
      localStorage: g.localStorage, matchMedia: g.matchMedia, navigator: g.navigator,
      location: g.location,
      addEventListener: () => {}, removeEventListener: () => {},
      setInterval: () => 0, clearInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {},
      requestAnimationFrame: () => 0, cancelAnimationFrame: () => {},
    }
  }
  if (!g.document) g.document = { body: {}, activeElement: null, visibilityState: 'visible', addEventListener: () => {}, removeEventListener: () => {}, querySelector: () => null }
  mkdirSync(cacheRoot, { recursive: true })
  const dir = mkdtempSync(join(cacheRoot, 'run-'))
  const outfile = join(dir, 'bundle.mjs')
  try {
    await build({
      stdin: { contents, resolveDir: webRoot, loader: 'tsx', sourcefile: 'inline-in-chat-acc.tsx' },
      bundle: true,
      format: 'esm',
      platform: 'node',
      outfile,
      jsx: 'automatic',
      external: ['react', 'react-dom', 'react-dom/*', 'lucide-react', 'zustand', 'zod', 'qrcode', '@tanstack/react-virtual', 'shiki', 'shiki/*', '@shikijs/langs', '@shikijs/langs/*', 'mermaid'],
      logLevel: 'silent',
      define: { 'import.meta.env': '{"DEV":true}' },
      plugins: [
        {
          name: 'stub-web-assets',
          setup(b) {
            b.onResolve({ filter: /\.css$/ }, (args) => ({ path: args.path, namespace: 'empty-css' }))
            b.onLoad({ filter: /.*/, namespace: 'empty-css' }, () => ({ contents: '', loader: 'js' }))
            b.onResolve({ filter: /^@xterm\/(xterm|addon-fit)$/ }, (args) => ({ path: args.path, namespace: 'stub-xterm' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-xterm' }, () => ({ contents: 'export class Terminal {}; export class FitAddon {}', loader: 'js' }))
            b.onResolve({ filter: /\.svg\?raw$/ }, (args) => ({ path: args.path, namespace: 'stub-svg' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-svg' }, () => ({ contents: 'export default "<svg viewBox=\\"0 0 16 16\\"></svg>"', loader: 'js' }))
            b.onResolve({ filter: /\.md\?raw$/ }, (args) => ({ path: args.path, namespace: 'stub-md' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-md' }, () => ({ contents: 'export default ""', loader: 'js' }))
            b.onLoad({ filter: /web[\\/]src[\\/]lib[\\/]i18n\.tsx$/ }, (args) => {
              let src = readFileSync(args.path, 'utf8')
              const namespaces = ['browser', 'chat', 'common', 'inbox', 'live', 'projects', 'settings', 'todoLaunch', 'workbench']
              const block = (lang: 'zh' | 'en', varName: string) =>
                namespaces.map((ns) => `import ${lang}_${ns} from '../i18n/${lang}/${ns}.ts'`).join('\n')
                + `\nconst ${varName}: Record<string, Record<string, string>> = {\n`
                + namespaces.map((ns) => `  '../i18n/${lang}/${ns}.ts': ${lang}_${ns},`).join('\n')
                + '\n}'
              src = block('zh', 'zhFiles') + '\n' + block('en', 'enFiles') + '\n' + src
              src = src.replace(/const zhFiles = import\.meta\.glob[^\n]+/, '// inlined')
              src = src.replace(/const enFiles = import\.meta\.glob[^\n]+/, '// inlined')
              return { contents: src, loader: 'tsx' }
            })
            b.onResolve({ filter: /^pdfjs-dist$/ }, (args) => ({ path: args.path, namespace: 'stub-pdfjs' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-pdfjs' }, () => ({ contents: 'export const GlobalWorkerOptions = {}; export const getDocument = () => ({ promise: Promise.reject(new Error("stub")) });', loader: 'js' }))
            b.onResolve({ filter: /RichFilePreview$/ }, (args) => ({ path: args.path, namespace: 'stub-rich' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-rich' }, () => ({ contents: 'export function RichFilePreview() { return null }', loader: 'js' }))
            b.onLoad({ filter: /web[\\/]src[\\/].*\.(ts|tsx)$/ }, (args) => {
              const src = readFileSync(args.path, 'utf8')
              if (!src.includes('useSyncExternalStore')) return undefined
              const patched = src.replace(
                /import\s*\{([^}]*)\buseSyncExternalStore\b([^}]*)\}\s*from\s*['"]react['"]/,
                "import {$1useSyncExternalStore as __qaOrigUseSync$2} from 'react'\nconst useSyncExternalStore = (<T,>(sub: () => () => void, snap: () => T, srv?: () => T) => __qaOrigUseSync(sub, snap, srv ?? snap))",
              )
              return patched === src ? undefined : { contents: patched, loader: args.path.endsWith('.tsx') ? 'tsx' : 'ts' }
            })
          },
        },
      ],
    })
    return await import(pathToFileURL(outfile).href) as T
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

describe('wikilinks session links & dispatch / acceptance extractors', () => {
  it('parses [[session:<id>|label]] safely while preserving doc, worker, and code blocks', () => {
    assert.equal(normalizeSessionTarget('session:ses_work_123'), 'ses_work_123')
    assert.equal(normalizeSessionTarget('session：ses_work_456'), 'ses_work_456')
    assert.equal(normalizeSessionTarget('session:../etc/passwd'), undefined)
    assert.equal(normalizeSessionTarget('session:javascript:alert(1)'), undefined)
    assert.equal(normalizeSessionTarget('worker:ses_work_123'), undefined)

    assert.equal(encodeSessionHref('ses_work_123'), 'aa-session:ses_work_123')
    assert.equal(sessionIdFromHref('aa-session:ses_work_123'), 'ses_work_123')
    assert.equal(sessionIdFromHref('#/session/ses_work_123'), 'ses_work_123')
    assert.equal(sessionIdFromHref('aa-worker:ses_work_123'), undefined)
    assert.equal(sessionIdFromHref('aa-session:../bad'), undefined)

    const sample = '已派发 [[session:ses_work_123|查看实验会话]]，同时可参考 [[projects/demo|项目文档]] 和 `[[session:ses_code|ignore]]`'
    const md = encodeInternalMarkdownLinks(linkifyDocRefs(sample))
    assert.ok(md.includes('[查看实验会话](aa-session:ses_work_123)'), `expected aa-session link in: ${md}`)
    assert.ok(md.includes('[项目文档](aa-doc:projects/demo)'), `expected aa-doc link in: ${md}`)
    assert.ok(md.includes('`[[session:ses_code|ignore]]`'), 'inline code span must remain untouched')

    const tokens = splitPlainTextTokens(sample)
    assert.deepEqual(
      tokens.filter((t) => t.kind !== 'text').map((t) => ({ kind: t.kind, label: t.label, href: t.href })),
      [
        { kind: 'session', label: '查看实验会话', href: 'aa-session:ses_work_123' },
        { kind: 'doc', label: '项目文档', href: 'aa-doc:projects/demo' },
      ],
    )

    assert.equal(stripWikilinksForPreview('[[session:ses_work_123|查看实验会话]] 完成'), '查看实验会话 完成')
    assert.equal(stripWikilinksForPreview('[[session:ses_work_123]]'), '查看执行会话')

    const rem = formatReminderSummary('已启动 [[session:ses_work_123|实验会话]]')
    assert.equal(rem.plain, '已启动 实验会话')
    assert.equal(rem.rich, '已启动 [[session:ses_work_123|实验会话]]')
  })

  it('extractDispatchedSessionRef finds dispatched work sessions from agent_send / session_open / dispatch tools', () => {
    assert.deepEqual(
      extractDispatchedSessionRef(
        'mcp__anywhere__agent_send',
        { session: 'new', agent: 'claude', title: 'Run benchmark' },
        JSON.stringify({ ok: true, session_id: 'ses_bench_01', agent_name: 'Claude Code', title: 'Run benchmark' }),
      ),
      { sessionId: 'ses_bench_01', agentName: 'Claude Code', title: 'Run benchmark' },
    )

    assert.deepEqual(
      extractDispatchedSessionRef(
        'session_open',
        { agent_id: 'codex' },
        { sessionId: 'ses_open_02', title: 'Patch API' },
      ),
      { sessionId: 'ses_open_02', agentName: 'codex', title: 'Patch API' },
    )

    assert.deepEqual(
      extractDispatchedSessionRef(
        'dispatch',
        { agent: 'dsh' },
        { result: { child_session_id: 'ses_disp_03' } },
      ),
      { sessionId: 'ses_disp_03', agentName: 'dsh' },
    )

    assert.deepEqual(
      extractDispatchedSessionRef(
        'call_mcp_tool',
        {
          ServerName: 'anywhere',
          ToolName: 'agent_send',
          Arguments: { session: 'ses_agy_04', agent: 'dev_mac:antigravity', title: 'Issue #35 fix' },
        },
        JSON.stringify({ ok: true }),
      ),
      { sessionId: 'ses_agy_04', agentName: 'dev_mac:antigravity', title: 'Issue #35 fix' },
    )

    // Must ignore literal "new" and non-dispatch tools
    assert.equal(extractDispatchedSessionRef('agent_send', { session: 'new' }, ''), null)
    assert.equal(extractDispatchedSessionRef('Read', { file_path: 'a.ts' }, JSON.stringify({ session_id: 'ses_read_99' })), null)
  })

  it('extractAcceptanceRef and extractAcceptanceIdFromText extract acceptance IDs safely', () => {
    assert.deepEqual(
      extractAcceptanceRef(
        'mcp__anywhere__acceptance_create',
        { title: 'Benchmark report' },
        JSON.stringify({ ok: true, acceptanceId: 'acc_report_1' }),
      ),
      { acceptanceId: 'acc_report_1', title: 'Benchmark report' },
    )

    assert.deepEqual(
      extractAcceptanceRef('some_tool', {}, JSON.stringify({ acceptance_id: 'acc_from_out_2', title: 'Ready' })),
      { acceptanceId: 'acc_from_out_2', title: 'Ready' },
    )

    assert.deepEqual(
      extractAcceptanceRef(
        'call_mcp_tool',
        {
          ServerName: 'anywhere',
          ToolName: 'review_request',
          Arguments: { card: 'acc_agy_9', title: 'PR #36 Review' },
        },
        JSON.stringify({ ok: true }),
      ),
      { acceptanceId: 'acc_agy_9', title: 'PR #36 Review' },
    )

    assert.equal(extractAcceptanceIdFromText('- acceptance_created: acceptanceId=acc_hub_77 · 交付已就绪'), 'acc_hub_77')
    assert.equal(extractAcceptanceIdFromText('normal message without id'), undefined)
  })
})

describe('Inspector acceptance workspace tab & per-session persistence', () => {
  it('supports singleton acceptance tab, launcher conversion, allowedTabs guard, and reload persistence', () => {
    assert.equal(normalizeInspectorTab('acceptance'), 'acceptance')
    assert.equal(normalizeInspectorTab('acceptance', ['files', 'browser']), 'files')

    const initAcc = createInitialWorkspaceTabs({ sessionId: 'ses_acc', initialTab: 'acceptance' })
    assert.equal(initAcc.tabs.length, 1)
    assert.equal(initAcc.tabs[0]?.kind, 'acceptance')
    assert.equal(inspectorTabOf(initAcc.tabs[0]), 'acceptance')

    // Singleton reuse & launcher conversion
    let st = createInitialWorkspaceTabs({ sessionId: 'ses_acc' })
    st = openSingletonWorkspaceTab(st, 'ses_acc', 'acceptance').state
    assert.deepEqual(st.tabs.map((t) => t.kind), ['files', 'acceptance'])
    const accId = st.activeId
    st = selectWorkspaceTab(st, st.tabs[0]!.id)
    st = openSingletonWorkspaceTab(st, 'ses_acc', 'acceptance').state
    assert.equal(st.tabs.length, 2)
    assert.equal(st.activeId, accId)

    let stLaunch = createInitialWorkspaceTabs({ sessionId: 'ses_acc2' })
    stLaunch = addLauncherTab(stLaunch).state
    stLaunch = convertTabTo(stLaunch, stLaunch.activeId, 'ses_acc2', { kind: 'acceptance' }).state
    assert.deepEqual(stLaunch.tabs.map((t) => t.kind), ['files', 'acceptance'])

    // Disallowed in Inbox (`['files', 'browser']`)
    const stripped = sanitizeWorkspaceTabs(st, { sessionId: 'ses_acc', allowedTabs: ['files', 'browser'] })
    assert.deepEqual(stripped.tabs.map((t) => t.kind), ['files'])

    // Persists across simulated reload in both panelSessionStore & fileSessionStore
    const storeMap = new Map<string, string>()
    const fakeStorage: Storage = {
      get length() { return storeMap.size },
      clear() { storeMap.clear() },
      getItem(k: string) { return storeMap.get(k) ?? null },
      key(i: number) { return [...storeMap.keys()][i] ?? null },
      removeItem(k: string) { storeMap.delete(k) },
      setItem(k: string, v: string) { storeMap.set(k, v) },
    }
    const prevStorage = (globalThis as { localStorage?: Storage }).localStorage
    Object.defineProperty(globalThis, 'localStorage', { value: fakeStorage, configurable: true, writable: true })
    clearAllSessionInspectorStates('test.insp.acc')
    clearAllSessionFiles()
    try {
      writeSessionInspectorState('test.insp.acc', 'hub\u0000ses_acc', { hidden: false, tab: 'acceptance', manual: false, expanded: false })
      const panelRestored = readSessionInspectorState('test.insp.acc', 'hub\u0000ses_acc', { hidden: true, tab: 'files' })
      assert.equal(panelRestored.tab, 'acceptance')
      assert.equal(panelRestored.hidden, false)

      const liveKey = fileSessionKey('uuid-a', 'ses_acc')
      const persistKey = fileSessionKey('stable-hub', 'ses_acc')
      bindSessionPersistKey(liveKey, persistKey)
      writeSessionWorkspaceTabs(liveKey, st)
      flushInspectorFilesPersistence()
      const raw = fakeStorage.getItem(INSPECTOR_FILES_STORAGE_KEY)
      assert.ok(raw)
      clearAllSessionFiles()
      fakeStorage.setItem(INSPECTOR_FILES_STORAGE_KEY, raw)

      const reloadKey = fileSessionKey('uuid-b', 'ses_acc')
      bindSessionPersistKey(reloadKey, persistKey)
      const restoredWs = readSessionWorkspaceTabs(reloadKey)
      assert.deepEqual(restoredWs?.tabs.map((t) => t.kind), ['files', 'acceptance'])
    } finally {
      clearAllSessionInspectorStates('test.insp.acc')
      clearAllSessionFiles()
      if (prevStorage === undefined) delete (globalThis as { localStorage?: Storage }).localStorage
      else Object.defineProperty(globalThis, 'localStorage', { value: prevStorage, configurable: true, writable: true })
    }
  })
})

test('selectSessionAcceptances filters & orders acceptances for Chief, Project, and direct sessions', async () => {
  const mod = await loadInlineTsx<{
    runChecks: () => {
      chiefIds: string[]
      projectIds: string[]
      directIds: string[]
      emptyIds: string[]
    }
  }>(`
    import { selectSessionAcceptances } from './src/features/inspector/AcceptanceTab'
    import type { Acceptance } from './src/lib/api/extraction'

    export function runChecks() {
      const mk = (p: Partial<Acceptance> & { id: string }): Acceptance => ({
        status: 'pending',
        createdAt: 100,
        ...p,
      })
      const list: Acceptance[] = [
        mk({ id: 'acc_old_active', projectId: 'prj_a', sessionId: 'ses_a1', ownerSessionId: 'ses_bot_a', createdAt: 100 }),
        mk({ id: 'acc_new_active', projectId: 'prj_b', sessionId: 'ses_b1', ownerSessionId: 'ses_chief', createdAt: 300 }),
        mk({ id: 'acc_waiting', projectId: 'prj_a', sessionId: 'ses_a2', turnState: 'waiting_agent', createdAt: 500 }),
        mk({ id: 'acc_done', status: 'accepted', projectId: 'prj_a', sessionId: 'ses_a1', createdAt: 900 }),
        mk({ id: 'acc_rejected', status: 'rejected', ownerSessionId: 'ses_chief', createdAt: 950 }),
        mk({ id: 'acc_direct', sessionId: 'ses_solo', createdAt: 200 }),
      ]
      return {
        chiefIds: selectSessionAcceptances(list, { sessionId: 'ses_chief', isSuper: true }).map((a) => a.id),
        projectIds: selectSessionAcceptances(list, { sessionId: 'ses_bot_a', projectId: 'prj_a' }).map((a) => a.id),
        directIds: selectSessionAcceptances(list, { sessionId: 'ses_solo' }).map((a) => a.id),
        emptyIds: selectSessionAcceptances(list, {}).map((a) => a.id),
      }
    }
  `)

  const res = mod.runChecks()
  // Chief gets all pending (active-for-user newest first, then waiting_agent)
  assert.deepEqual(res.chiefIds, ['acc_new_active', 'acc_direct', 'acc_old_active', 'acc_waiting'])
  // Project gets prj_a pending items (active before waiting)
  assert.deepEqual(res.projectIds, ['acc_old_active', 'acc_waiting'])
  // Direct session gets only its own
  assert.deepEqual(res.directIds, ['acc_direct'])
  // Empty context gets nothing
  assert.deepEqual(res.emptyIds, [])
})

test('SSR: AcceptanceTab, Inspector acceptance tab, Transcript inline pills, and ProjectContextBar render cleanly', async () => {
  const mod = await loadInlineTsx<{
    renderAll: () => {
      accDemoHtml: string
      accEmptyHtml: string
      inspHtml: string
      transcriptHtml: string
      ctxBotHtml: string
      ctxChildHtml: string
      ctxNoBadgeHtml: string
    }
  }>(`
    import { renderToStaticMarkup } from 'react-dom/server'
    import { I18nProvider } from './src/lib/i18n'
    import { StoreProvider } from './src/lib/store'
    import { AcceptanceTab } from './src/features/inspector/AcceptanceTab'
    import { Inspector } from './src/features/inspector/Inspector'
    import { Transcript } from './src/features/chat/Transcript'
    import { ProjectContextBar } from './src/features/chat/ProjectContextBar'
    import { SessionLeaseStatusPills } from './src/features/chat/SessionOwnershipControls'
    import type { InspectorStore } from './src/features/inspector/useInspector'
    import type { TNode } from './src/lib/agentEvents'
    import type { Agent, Device, ProjectView, Session } from './src/data/types'

    const noopGo = () => {}

    export function renderAll() {
      const accDemoHtml = renderToStaticMarkup(
        <I18nProvider lang="zh">
          <StoreProvider>
            <AcceptanceTab sessionId="se_chief" isSuper go={noopGo} onOpenWorkSession={() => {}} />
          </StoreProvider>
        </I18nProvider>
      )

      const accEmptyHtml = renderToStaticMarkup(
        <I18nProvider lang="zh">
          <StoreProvider>
            <AcceptanceTab sessionId="se_unknown_no_items" go={noopGo} />
          </StoreProvider>
        </I18nProvider>
      )

      const fakeStore: InspectorStore = {
        cacheKey: null,
        visible: true,
        wide: true,
        hidden: false,
        expanded: false,
        tab: 'acceptance',
        selectedId: null,
        activeDiffPath: null,
        activeAcceptanceId: 'in_1',
        pendingUrl: null,
        pendingDir: null,
        fileReq: null,
        diffReq: null,
        subagentReq: null,
        acceptanceReq: { id: 1, acceptanceId: 'in_1' },
        closedFileReq: null,
        terminalReq: 0,
        files: [],
        activePath: null,
        presented: [],
        changes: [],
        subagents: [],
        supported: null,
        loading: false,
        error: null,
        openPanel: () => {},
        closePanel: () => {},
        togglePanel: () => {},
        setExpanded: () => {},
        toggleExpanded: () => {},
        setTab: () => {},
        selectSubagent: () => {},
        openSubagent: () => {},
        selectAcceptance: () => {},
        openAcceptance: () => {},
        openDiff: () => {},
        openTerminal: () => {},
        openUrl: () => {},
        openDirectory: () => {},
        openFile: () => {},
        openPresented: () => {},
        reloadFile: () => {},
        downloadFile: async () => ({ ok: false, code: 'E_OFFLINE' }),
        setActiveFile: () => {},
        closeFile: () => {},
        listDirectory: async () => ({ ok: false, error: 'E_OFFLINE' }),
        refresh: async () => {},
      }

      const inspHtml = renderToStaticMarkup(
        <I18nProvider lang="zh">
          <StoreProvider>
            <Inspector
              store={{ ...fakeStore, expanded: true }}
              sessionId="se_chief"
              events={[]}
              fullscreenOverlay
              pendingAcceptancesCount={3}
              acceptanceCtx={{ sessionId: 'se_chief', isSuper: true, onOpenWorkSession: () => {} }}
              go={noopGo}
            />
          </StoreProvider>
        </I18nProvider>
      )

      const nodes: TNode[] = [
        {
          k: 'tool',
          id: 't_dispatch',
          name: 'mcp__anywhere__agent_send',
          kind: 'other',
          status: 'done',
          input: { session: 'new', agent: 'claude' },
          output: JSON.stringify({ session_id: 'ses_work_77', title: 'Fix tests' }),
          at: 100,
          turn: 1,
        },
        {
          k: 'tool',
          id: 't_acc',
          name: 'mcp__anywhere__acceptance_create',
          kind: 'other',
          status: 'done',
          input: { title: 'Test report' },
          output: JSON.stringify({ acceptanceId: 'acc_99' }),
          at: 110,
          turn: 1,
        },
        {
          k: 'hub',
          id: 'h_acc',
          text: '[Anywhere hub event]\\n- acceptance_created: acceptanceId=acc_101 · 新交付已就绪',
          at: 120,
        },
        {
          k: 'assistant',
          id: 'a_1',
          text: '已派给执行助手，详情看 [[session:ses_work_77|实验执行会话]]。',
          streaming: false,
          at: 130,
          turn: 1,
        },
      ]

      const transcriptHtml = renderToStaticMarkup(
        <I18nProvider lang="zh">
          <StoreProvider>
            <Transcript
              nodes={nodes}
              running={false}
              chiefSession={false}
              canResult={false}
              onResult={() => {}}
              go={noopGo}
              empty={null}
              loading={null}
              onOpenWorkSession={() => {}}
              onOpenAcceptance={() => {}}
            />
          </StoreProvider>
        </I18nProvider>
      )

      const devices: Device[] = [
        { id: 'dv_1', name: 'MacBook', platform: 'macos', state: 'online', active: true, lastSeen: '2026-11-18T09:00:00', tools: [] },
      ]
      const botAgent: Agent = {
        id: 'ag_bot', name: '论文管家', role: 'Project Keeper', kind: 'server-bot', deviceId: null, state: 'idle',
        model: 'deepseek-v4', tokensToday: 0, docScope: { read: '**', write: '**' },
      }
      const cliAgent: Agent = {
        id: 'dv_1:claude', name: 'Claude Code', role: 'Code', kind: 'cli', deviceId: 'dv_1', deviceName: 'MacBook', state: 'idle',
        model: 'claude', tokensToday: 0, docScope: { read: '**', write: '**' },
      }
      const proj: ProjectView = {
        id: 'prj_1', slug: 'paper', name: '论文项目A', status: 'active', deviceId: 'dv_1', deviceName: 'MacBook',
        deviceOnline: true, rootPath: '/Users/me/paper', hasBot: true, botSessionId: 'ses_bot_1', botAgentId: 'ag_bot',
        docPath: 'projects/paper', defaultPermission: 'write', autonomyMode: 'auto_low_risk', createdAt: 1, updatedAt: 1,
      }
      const sess: Session = {
        id: 'ses_child_1', agentId: 'dv_1:claude', title: '跑小规模实验', state: 'idle', startedBy: 'chief', writes: true, lastAt: '2026-11-18T09:10:00',
      }

      const ctxBotHtml = renderToStaticMarkup(
        <I18nProvider lang="zh">
          <ProjectContextBar
            session={sess}
            agent={botAgent}
            devices={devices}
            go={noopGo}
            onOpenProjectSettings={() => {}}
            pendingAcceptancesCount={2}
            onOpenAcceptance={() => {}}
          />
        </I18nProvider>
      )

      const ctxChildHtml = renderToStaticMarkup(
        <StoreProvider>
          <I18nProvider lang="zh">
            <ProjectContextBar
              ownerProject={proj}
              session={sess}
              agent={cliAgent}
              devices={devices}
              go={noopGo}
              onOpenProjectSettings={() => {}}
              pendingAcceptancesCount={2}
              onOpenAcceptance={() => {}}
              onBackToProjectBot={() => {}}
              todos={[{
                id: 'td_1',
                text: '跑小规模实验',
                done: true,
                state: 'done',
                by: 'human',
                activeSessionId: 'ses_child_1',
              }]}
              ownershipControl={(
                <SessionLeaseStatusPills
                  compact
                  ownership={{
                    mode: 'bot_dispatched',
                    isBotOwned: true,
                    isUserOwned: false,
                    hasHumanLease: false,
                    isPausedByHuman: true,
                    queuedWriteCount: 0,
                    queuedWrites: [],
                    mobilePillKind: 'paused',
                  }}
                  onTakeOver={() => {}}
                  onHandBack={() => {}}
                />
              )}
            />
          </I18nProvider>
        </StoreProvider>
      )

      const ctxNoBadgeHtml = renderToStaticMarkup(
        <I18nProvider lang="zh">
          <ProjectContextBar
            ownerProject={proj}
            session={sess}
            agent={cliAgent}
            devices={devices}
            go={noopGo}
            onOpenProjectSettings={() => {}}
          />
        </I18nProvider>
      )

      return { accDemoHtml, accEmptyHtml, inspHtml, transcriptHtml, ctxBotHtml, ctxChildHtml, ctxNoBadgeHtml }
    }
  `)

  const out = mod.renderAll()
  assert.match(out.accDemoHtml, /data-testid="inspector-acceptance-pane"/)
  assert.match(out.accDemoHtml, /data-testid="acceptance-switcher"/)
  assert.match(out.accDemoHtml, /data-testid="acceptance-view-work-session"/)
  assert.match(out.accDemoHtml, /查看执行会话 →/)

  assert.match(out.accEmptyHtml, /data-testid="acceptance-empty"/)

  assert.match(out.inspHtml, /data-tab="acceptance"/)
  assert.match(out.inspHtml, /data-tab-kind="acceptance"/)
  assert.match(out.inspHtml, /data-testid="inspector-acceptance-pane"/)
  assert.match(out.inspHtml, />3</)

  assert.match(out.transcriptHtml, /aa-session:ses_work_77/, 'session wikilink renders as aa-session href')
  assert.match(out.transcriptHtml, /data-testid="transcript-open-work-session"/)
  assert.match(out.transcriptHtml, /去「项目」看执行会话 →/)
  assert.match(out.transcriptHtml, /data-testid="transcript-open-acceptance"/)
  assert.match(out.transcriptHtml, /data-acceptance-id="acc_99"/)
  assert.match(out.transcriptHtml, /data-acceptance-id="acc_101"/)
  assert.match(out.transcriptHtml, /原地验收 →/)

  assert.equal(out.ctxBotHtml, '', 'ProjectContextBar renders nothing when ownerProject is absent (Project Bot has 0px top bar)')

  assert.match(out.ctxChildHtml, /data-testid="ctx-open-acceptance"/)
  assert.match(out.ctxChildHtml, /待验收 2/)
  assert.match(out.ctxChildHtml, /data-testid="ctx-back-to-keeper"/)
  assert.match(out.ctxChildHtml, /返回「论文项目A」项目管家/)
  assert.match(out.ctxChildHtml, /data-testid="ctx-todo-pill"/)
  assert.match(out.ctxChildHtml, /已完成/)
  assert.match(out.ctxChildHtml, /data-testid="session-lease-paused"/)
  assert.match(out.ctxChildHtml, /已中止/)
  assert.match(out.ctxChildHtml, /接管/)
  assert.doesNotMatch(out.ctxChildHtml, /返回项目管家/, 'no redundant right-side Back to Keeper button')

  assert.doesNotMatch(out.ctxNoBadgeHtml, /data-testid="ctx-open-acceptance"/, 'hides pending pill when count is omitted/0')
})
