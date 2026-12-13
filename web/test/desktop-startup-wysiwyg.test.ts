import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(here, '..')
const cacheRoot = join(webDir, 'node_modules', '.cache', 'desktop-startup-wysiwyg-test')

const loadTs = async <T = Record<string, unknown>>(rel: string): Promise<T> => {
  const entry = resolve(here, rel)
  const out = await build({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    define: { 'import.meta.env': '{}' },
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<T>
}

const loadInlineTsx = async <T = Record<string, unknown>>(code: string): Promise<T> => {
  const g = globalThis as Record<string, unknown>
  const map = new Map<string, string>()
  const fakeStorage = {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => { map.set(k, String(v)) },
    removeItem: (k: string) => { map.delete(k) },
    clear: () => { map.clear() },
    get length() { return map.size },
    key: (i: number) => [...map.keys()][i] ?? null,
  }
  const matchMedia = (q: string) => ({
    matches: q.includes('min-width: 1100px') || q.includes('min-width: 720px'),
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
  })
  g.localStorage = fakeStorage
  g.matchMedia = matchMedia
  const nav = { language: 'zh-CN', languages: ['zh-CN'], platform: 'MacIntel' }
  if (!g.navigator) g.navigator = nav
  g.window = {
    localStorage: fakeStorage,
    matchMedia,
    navigator: nav,
    location: { hash: '#/chat', search: '', pathname: '/' },
    history: { back: () => {}, forward: () => {}, state: null },
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => true,
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
  }
  g.document = {
    body: null,
    documentElement: { dataset: {}, style: { setProperty: () => {} } },
    activeElement: null,
    visibilityState: 'visible',
    addEventListener: () => {},
    removeEventListener: () => {},
    querySelector: () => null,
  }

  mkdirSync(cacheRoot, { recursive: true })
  const tmpDir = mkdtempSync(join(cacheRoot, 'inline-'))
  const outFile = join(tmpDir, 'bundle.mjs')
  try {
    await build({
      stdin: { contents: code, resolveDir: webDir, loader: 'tsx' },
      outfile: outFile,
      bundle: true,
      format: 'esm',
      platform: 'node',
      external: ['react', 'react-dom', 'react-dom/*', 'lucide-react', 'zustand', 'zod', 'qrcode', '@tanstack/react-virtual', 'shiki', 'shiki/*', '@shikijs/langs', '@shikijs/langs/*'],
      logLevel: 'silent',
      jsx: 'automatic',
      define: { 'import.meta.env': '{}' },
      plugins: [
        {
          name: 'stub-web-assets',
          setup(b) {
            b.onResolve({ filter: /^@xterm\// }, (args) => ({ path: args.path, namespace: 'stub-xterm' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-xterm' }, () => ({
              contents: 'export class Terminal {}; export class FitAddon {}; export default {}',
              loader: 'js',
            }))
            b.onResolve({ filter: /\.css$/ }, (args) => ({ path: args.path, namespace: 'empty-css' }))
            b.onLoad({ filter: /.*/, namespace: 'empty-css' }, () => ({ contents: '', loader: 'js' }))
            b.onResolve({ filter: /\.svg\?raw$/ }, (args) => ({ path: args.path, namespace: 'stub-svg' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-svg' }, () => ({
              contents: 'export default "<svg viewBox=\\"0 0 16 16\\"></svg>"',
              loader: 'js',
            }))
            b.onResolve({ filter: /\.md\?raw$/ }, (args) => ({ path: args.path, namespace: 'stub-md' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-md' }, () => ({
              contents: 'export default ""',
              loader: 'js',
            }))
            b.onLoad({ filter: /[\\/]src[\\/]lib[\\/]pagePreload\.ts$/ }, () => ({
              contents: 'export const prefetchPage = () => {}; export const preloadAllPages = () => {}; export const loadPage = () => () => null;',
              loader: 'js',
            }))
            b.onLoad({ filter: /[\\/]src[\\/]ui[\\/]Toast\.tsx$/ }, () => ({
              contents: 'export const Toasts = () => null; export const toast = () => {};',
              loader: 'js',
            }))
            b.onLoad({ filter: /web[\\/]src[\\/]lib[\\/]i18n\.tsx$/ }, (args) => {
              let src = readFileSync(args.path, 'utf8')
              const namespaces = ['chat', 'common', 'firstRun', 'live', 'onboarding', 'projects', 'settings', 'todoLaunch', 'workbench']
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
            b.onLoad({ filter: /[\\/]src[\\/]lib[\\/]api[\\/]hub\.ts$/ }, (args) => ({
              contents: readFileSync(args.path, 'utf8').replace(
                'useSyncExternalStore(subscribe, getHub, () => null)',
                'useSyncExternalStore(subscribe, getHub, getHub)',
              ),
              loader: 'ts',
            }))
            b.onLoad({ filter: /web[\\/]src[\\/].*\.(ts|tsx)$/ }, (args) => {
              const src = readFileSync(args.path, 'utf8')
              if (!src.includes('useSyncExternalStore')) return undefined
              const patched = src.replace(
                /import\s*\{([^}]*)\buseSyncExternalStore\b([^}]*)\}\s*from\s*['"]react['"]/,
                "import {$1useSyncExternalStore as __dswOrigUseSync$2} from 'react'\nconst useSyncExternalStore = (<T,>(sub: () => () => void, snap: () => T, srv?: () => T) => __dswOrigUseSync(sub, snap, srv ?? snap))",
              )
              return patched === src ? undefined : { contents: patched, loader: args.path.endsWith('.tsx') ? 'tsx' : 'ts' }
            })
          },
        },
      ],
    })
    return await import(pathToFileURL(outFile).href) as T
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

test('cache persistKey survives distinct in-memory hub keys and clears on clearPersistedPrefix', async () => {
  const store = new Map<string, string>()
  const g = globalThis as Record<string, unknown>
  const prevLS = g.localStorage
  const lsProxy = new Proxy(
    {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, String(v)) },
      removeItem: (k: string) => { store.delete(k) },
      clear: () => { store.clear() },
      get length() { return store.size },
      key: (i: number) => [...store.keys()][i] ?? null,
    },
    {
      ownKeys: () => [...store.keys()],
      getOwnPropertyDescriptor: (_t, prop) => (
        typeof prop === 'string' && store.has(prop)
          ? { enumerable: true, configurable: true, value: store.get(prop) }
          : undefined
      ),
    },
  )
  g.localStorage = lsProxy
  try {
    const cache = await loadTs<{
      put: <T>(key: string, value: T, persist?: boolean | string) => void
      snapshot: <T>(key: string, persistKey?: string) => { value: T; at: number } | null
      clearPersistedPrefix: (prefix: string) => void
      __setSnapshotBudget: (bytes: number) => void
    }>('../src/lib/cache.ts')

    const stableKey = 'live:https://hub.example.com:agents'
    cache.put('live:uuid-boot-1:agents', [{ id: 'chief', name: 'Anywhere' }], stableKey)
    cache.__setSnapshotBudget(1_536_000)

    const rehydrated = cache.snapshot<{ id: string; name: string }[]>('live:uuid-boot-2:agents', stableKey)
    assert.ok(rehydrated, 'new boot UUID should rehydrate instantly from stable persistKey')
    assert.equal(rehydrated.value[0]?.id, 'chief')

    cache.clearPersistedPrefix('live:')
    const afterClear = cache.snapshot<{ id: string; name: string }[]>('live:uuid-boot-3:agents', stableKey)
    assert.equal(afterClear, null, 'clearPersistedPrefix should drop persisted live snapshots on hub switch')
  } finally {
    g.localStorage = prevLS
  }
})

test('stripHeavySessionListFields strips commands so 100-session cache persists across restarts and IDB overflow handles oversized snapshots', async () => {
  const lsStore = new Map<string, string>()
  const idbStore = new Map<string, unknown>()
  const g = globalThis as Record<string, unknown>
  const prevLS = g.localStorage
  const prevIDB = g.indexedDB
  const lsProxy = new Proxy(
    {
      getItem: (k: string) => lsStore.get(k) ?? null,
      setItem: (k: string, v: string) => { lsStore.set(k, String(v)) },
      removeItem: (k: string) => { lsStore.delete(k) },
      clear: () => { lsStore.clear() },
      get length() { return lsStore.size },
      key: (i: number) => [...lsStore.keys()][i] ?? null,
    },
    {
      ownKeys: () => [...lsStore.keys()],
      getOwnPropertyDescriptor: (_t, prop) => (
        typeof prop === 'string' && lsStore.has(prop)
          ? { enumerable: true, configurable: true, value: lsStore.get(prop) }
          : undefined
      ),
    },
  )
  // Minimal in-memory IndexedDB stub supporting get/put/delete/openCursor for overflow cache verification.
  const fakeIdb = {
    open() {
      const req: Record<string, any> = {}
      const db = {
        objectStoreNames: { contains: () => true },
        createObjectStore: () => ({}),
        transaction() {
          const tx: Record<string, any> = {}
          const finish = () => queueMicrotask(() => tx.oncomplete?.())
          return Object.assign(tx, {
            objectStore: () => ({
              get(k: string) {
                const r: Record<string, any> = {}
                queueMicrotask(() => { r.result = idbStore.get(k); r.onsuccess?.(); finish() })
                return r
              },
              put(v: unknown, k: string) { idbStore.set(k, v); finish() },
              delete(k: string) { idbStore.delete(k); finish() },
              openCursor() {
                const r: Record<string, any> = {}
                const keys = [...idbStore.keys()]
                let idx = 0
                const step = () => {
                  if (idx >= keys.length) { r.result = null; r.onsuccess?.(); finish(); return }
                  const k = keys[idx++]!
                  r.result = { key: k, delete: () => idbStore.delete(k), continue: () => queueMicrotask(step) }
                  r.onsuccess?.()
                }
                queueMicrotask(step)
                return r
              },
            }),
          })
        },
      }
      queueMicrotask(() => { req.result = db; req.onsuccess?.() })
      return req
    },
  }
  g.localStorage = lsProxy
  g.indexedDB = fakeIdb
  try {
    const mod = await loadInlineTsx<{
      runCheck: () => Promise<{
        strippedBytes: number
        lsRestoredCount: number
        lsRestoredHasCommands: boolean
        overflowRestoredCount: number
      }>
    }>(`
      import { put, snapshot, hydratePersisted, __setSnapshotBudget } from './src/lib/cache.ts'
      import { stripHeavySessionListFields, patchCachedSessionMeta } from './src/features/live/liveSessionHelpers.ts'

      export async function runCheck() {
        const bigCommands = Array.from({ length: 120 }, (_, i) => ({
          name: 'cmd_' + i,
          description: 'A long slash command description repeated across every session ' + 'x'.repeat(80),
          source: 'native' as const,
        }))
        const sessions = Array.from({ length: 100 }, (_, i) => stripHeavySessionListFields({
          id: 'ses_' + i,
          agentId: 'antigravity',
          deviceId: 'dev_1',
          title: 'Project session ' + i,
          state: 'idle',
          startedBy: 'you',
          writes: true,
          noProject: false,
          permissionMode: 'full',
          queued: 0,
          privacy: 'normal',
          kind: 'normal',
          createdAt: 1000 + i,
          lastAt: 2000 + i,
          lastSeq: 10,
          turnCount: 3,
          titleSource: 'user',
          pendingCount: 0,
          projectId: 'prj_1',
          projectPin: 'auto',
          commands: bigCommands,
        }))
        const persistKey = 'live:local-app:sessions'
        put('live:boot-1:sessions', sessions, persistKey)
        patchCachedSessionMeta('boot-1', { ...sessions[0]!, title: 'Updated title', commands: bigCommands }, persistKey)
        __setSnapshotBudget(3_072_000)

        const rawLs = globalThis.localStorage.getItem('aa.cache.' + persistKey) ?? ''
        const lsRestored = snapshot<any[]>('live:boot-2:sessions', persistKey)

        // Also test an oversized >600KB snapshot spilling cleanly to IndexedDB overflow instead of being dropped.
        const hugeKey = 'live:local-app:huge-list'
        const hugeItems = Array.from({ length: 300 }, (_, i) => ({ id: 'big_' + i, blob: 'z'.repeat(2200) }))
        put('live:boot-1:huge', hugeItems, hugeKey)
        __setSnapshotBudget(3_072_000)
        await new Promise((r) => setTimeout(r, 20))
        const overflowRestored = await hydratePersisted<any[]>('live:boot-2:huge', hugeKey)

        return {
          strippedBytes: rawLs.length,
          lsRestoredCount: lsRestored?.value.length ?? 0,
          lsRestoredHasCommands: Boolean(lsRestored?.value.some((s) => s.commands !== undefined)),
          overflowRestoredCount: overflowRestored?.value.length ?? 0,
        }
      }
    `)
    const res = await mod.runCheck()
    assert.ok(res.strippedBytes > 0 && res.strippedBytes < 100_000, `100 slim sessions should fit easily in localStorage (got ${res.strippedBytes} bytes)`)
    assert.equal(res.lsRestoredCount, 100, 'all 100 sessions should restore synchronously across restart')
    assert.equal(res.lsRestoredHasCommands, false, 'patchCachedSessionMeta must not re-introduce heavy commands into persisted session list')
    assert.equal(res.overflowRestoredCount, 300, 'oversized >512KB snapshot must survive restart via IndexedDB overflow')
  } finally {
    g.localStorage = prevLS
    g.indexedDB = prevIDB
  }
})

test('patchCachedSessionMeta never evicts target Chief/Keeper session when 100 newer CLI sessions exist', async () => {
  const mod = await loadInlineTsx<{
    runCheck: () => { count: number; hasTarget: boolean }
  }>(`
    import { put, snapshot, invalidate } from './src/lib/cache.ts'
    import { patchCachedSessionMeta } from './src/features/live/liveSessionHelpers.ts'

    export function runCheck() {
      const hk = 'hk_evict_test'
      const key = 'live:' + hk + ':sessions'
      const newer100 = Array.from({ length: 100 }, (_, i) => ({
        id: 'ses_cli_' + (i + 1),
        agentId: 'claude',
        deviceId: 'dev_mac',
        state: 'idle',
        lastAt: 200_000 - i * 10,
      }))
      const olderChief = {
        id: 'ses_chief_old',
        agentId: 'chief',
        deviceId: 'dev_srv',
        state: 'idle',
        lastAt: 10_000,
      }
      try {
        put(key, newer100, false)
        patchCachedSessionMeta(hk, olderChief as never, 'live:stable:sessions')
        const after = snapshot<Array<{ id: string }>>(key)
        return {
          count: after?.value.length ?? -1,
          hasTarget: Boolean(after?.value.some((s) => s.id === 'ses_chief_old')),
        }
      } finally {
        invalidate(key, 'live:stable:sessions')
      }
    }
  `)

  const res = mod.runCheck()
  assert.equal(res.count, 100, 'bounded list remains capped at 100 entries')
  assert.equal(res.hasTarget, true, 'target older Chief session is retained and never evicted')
})

test('findLatestAgentSession resolves Chief across migrated device prefixes and canonical aliases', async () => {
  const botUi = await loadTs<{
    findLatestAgentSession: (
      agent: { id: string; kind: string; deviceId?: string | null },
      sessions: Array<{ id: string; agentId: string; updatedAt: string; archivedAt?: string | null }>,
    ) => { id: string } | undefined
  }>('../src/features/chat/botUi.ts')

  const chief = { id: 'dev_new:chief', kind: 'super', deviceId: 'dev_new' }
  const sessions = [
    { id: 'ses_cli_1', agentId: 'dev_new:claude', updatedAt: '2026-12-04T12:00:00Z' },
    { id: 'ses_chief_migrated', agentId: 'dev_old:chief', updatedAt: '2026-12-03T10:00:00Z' },
  ]
  const found = botUi.findLatestAgentSession(chief, sessions)
  assert.equal(found?.id, 'ses_chief_migrated', 'Chief should match legacy dev_old:chief session')
})

test('Shell desktop TopStrip SSR renders sidebar toggle, back/forward arrows, and search icon without title text or center search pill', async () => {
  const mod = await loadInlineTsx<{ renderTopStrip: () => string }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { Shell } from './src/shell/Shell.tsx'
    import { StoreProvider } from './src/lib/store.tsx'
    import { I18nProvider } from './src/lib/i18n.tsx'

    export function renderTopStrip() {
      return renderToStaticMarkup(
        <StoreProvider>
          <I18nProvider lang="zh">
            <Shell page="chat" go={() => {}}>
              <div>chat body</div>
            </Shell>
          </I18nProvider>
        </StoreProvider>
      )
    }
  `)

  const html = mod.renderTopStrip()
  assert.ok(html.includes('data-testid="strip-sidebar-toggle"'), 'TopStrip renders sidebar toggle button')
  assert.ok(html.includes('data-testid="strip-nav-back"'), 'TopStrip renders back navigation arrow')
  assert.ok(html.includes('data-testid="strip-nav-forward"'), 'TopStrip renders forward navigation arrow')
  assert.ok(html.includes('data-testid="strip-search-btn"'), 'TopStrip renders compact search icon button')
  assert.ok(html.includes('data-testid="strip-title-slot"'), 'TopStrip provides centered title slot for topbar Bot pill')
  assert.equal(html.includes('data-testid="strip-context-title"'), false, 'TopStrip omits desktop context title text')
  assert.equal(html.includes('data-testid="strip-search-pill"'), false, 'TopStrip omits centered search pill')
  assert.equal(html.includes('data-testid="strip-devices-pill"'), false, 'TopStrip omits noisy devices/agents pill')
  assert.ok(html.includes('aa-icon-calendar'), 'Left rail Today tab uses calendar icon matching demo')

  const chatSrc = readFileSync(resolve(webDir, 'src/pages/chat/index.tsx'), 'utf8')
  assert.match(chatSrc, /<WindowBarContent slot="title">[\s\S]*data-testid="chat-bot-float-pill"/, 'Chat portals Bot pill into topbar title slot instead of floating over transcript')
})

test('Bot sidebar and ServerModeDock SSR match WYSIWYG demo structure cleanly', async () => {
  const mod = await loadInlineTsx<{ renderAll: () => { botsHtml: string; projectsHtml: string; localDockHtml: string; remoteDockHtml: string } }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { SessionList } from './src/pages/chat/index.tsx'
    import { ServerModeDock } from './src/features/devices/ServerModeDock.tsx'
    import { setHub, clearHub } from './src/lib/api/hub.ts'
    import { StoreProvider } from './src/lib/store.tsx'
    import { I18nProvider } from './src/lib/i18n.tsx'

    const agents = [
      { id: 'chief', name: '总管 Anywhere', role: 'Super Agent', kind: 'super', deviceId: null, state: 'idle', model: 'm', tokensToday: 0, docScope: { read: '*', write: '*' } },
      { id: 'dev_srv:bot_1', name: 'AnywhereAI 管家', role: '项目管家', kind: 'server-bot', deviceId: 'dev_srv', projectId: 'prj_1', state: 'idle', model: 'm', tokensToday: 0, docScope: { read: '*', write: '*' } },
      { id: 'dev_srv:bot_2', name: '周报与文案助手', role: '按你偏好的简洁风格整理更新', kind: 'server-bot', deviceId: 'dev_srv', state: 'idle', model: 'm', tokensToday: 0, docScope: { read: '*', write: '*' } },
    ]
    const projects = [
      {
        id: 'prj_1', name: 'AnywhereAI', slug: 'anywhereai', description: '', status: 'active',
        deviceId: 'dev_mac', deviceName: 'MacBook Pro', deviceOnline: true, rootPath: '~/data/AnywhereAI/platform',
        docPath: 'projects/anywhereai.md', botAgentId: 'dev_srv:bot_1', botDeviceId: 'dev_srv', botSessionId: 'ses_bot_1',
        defaultAgentId: null, defaultPermission: 'write', defaultModel: null, defaultEffort: null,
        routingHint: '', autonomyMode: 'auto_low_risk', statusSummary: '', statusMeta: {},
        createdAt: 1, updatedAt: 100, archivedAt: null, hasBot: true,
      },
    ]
    const sessions = [
      { id: 'se_chief', agentId: 'chief', title: '总管 Anywhere', state: 'idle', lastAt: '2026-12-04T12:00:00Z', lastPreview: '已取消全部监控：巡检定时任务已删掉', unread: false },
      { id: 'ses_bot_1', agentId: 'dev_srv:bot_1', projectId: 'prj_1', title: 'AnywhereAI 管家', state: 'waiting_user', pendingCount: 2, lastAt: '2026-12-04T12:00:00Z', unread: false },
    ]
    const noop = () => {}

    export function renderAll() {
      const botsHtml = renderToStaticMarkup(
        <StoreProvider>
          <I18nProvider lang="zh">
            <SessionList
              sessions={sessions as never}
              projects={projects as never}
              projectBotIds={new Set(['dev_srv:bot_1'])}
              selectedId="se_chief"
              selectedAgentId="chief"
              agents={agents.filter((a) => !('projectId' in a && a.projectId)) as never}
              allAgents={agents as never}
              devices={[]}
              loading={false}
              pinned={new Set()}
              unread={{}}
              onPick={noop}
              onPickAgent={noop}
              onCreateProject={noop}
              onEditProject={noop}
              onArchiveProject={noop}
              onRenameProject={noop}
              onNewProjectSession={noop}
              onOpenProjectDoc={noop}
              onAddBot={noop}
              onPin={noop}
              onRename={noop}
              onArchive={noop}
              onFork={noop}
            />
          </I18nProvider>
        </StoreProvider>
      )
      const projectsHtml = renderToStaticMarkup(
        <StoreProvider>
          <I18nProvider lang="zh">
            <SessionList
              sessions={sessions as never}
              projects={projects as never}
              projectBotIds={new Set(['dev_srv:bot_1'])}
              selectedId="ses_bot_1"
              selectedAgentId="dev_srv:bot_1"
              agents={agents.filter((a) => !('projectId' in a && a.projectId)) as never}
              allAgents={agents as never}
              devices={[]}
              loading={false}
              pinned={new Set()}
              initialTab="projects"
              unread={{}}
              onPick={noop}
              onPickAgent={noop}
              onCreateProject={noop}
              onEditProject={noop}
              onArchiveProject={noop}
              onRenameProject={noop}
              onNewProjectSession={noop}
              onOpenProjectDoc={noop}
              onAddBot={noop}
              onPin={noop}
              onRename={noop}
              onArchive={noop}
              onFork={noop}
            />
          </I18nProvider>
        </StoreProvider>
      )
      clearHub()
      const localDockHtml = renderToStaticMarkup(
        <StoreProvider>
          <I18nProvider lang="zh">
            <ServerModeDock go={noop} />
          </I18nProvider>
        </StoreProvider>
      )
      setHub({ url: 'https://203.0.113.10', token: 'tok_test_1234' })
      let remoteDockHtml = ''
      try {
        remoteDockHtml = renderToStaticMarkup(
          <StoreProvider>
            <I18nProvider lang="zh">
              <ServerModeDock go={noop} />
            </I18nProvider>
          </StoreProvider>
        )
      } finally {
        clearHub()
      }
      return { botsHtml, projectsHtml, localDockHtml, remoteDockHtml }
    }
  `)

  const { botsHtml, projectsHtml, localDockHtml, remoteDockHtml } = mod.renderAll()
  assert.equal(botsHtml.includes('chat-core-badge'), false, 'No noisy 核心 badge in clean Plan A sidebar')
  assert.equal(botsHtml.includes('日常日程 · 跨项目协调'), false, 'No meaningless static filler subtitle on Chief')
  assert.ok(botsHtml.includes('data-testid="bots-create-btn"') && botsHtml.includes('chat-bots-divider'), 'Plan A renders unified + button and hairline divider')
  assert.ok(botsHtml.includes('已取消全部监控：巡检定时任务已删掉'), 'Bot row renders real latest agent reply preview')
  assert.ok(botsHtml.includes('~/data/AnywhereAI/platform') && botsHtml.includes('chat-keeper-row'), 'Bot tab keeps full-size Project Keeper cards with compact project root config')
  assert.ok(botsHtml.includes('data-bot-card="true"') && botsHtml.includes('chat-bot-tile is-chief'), 'Bot rows render enlarged icon-tile cards')
  assert.ok(botsHtml.includes('chat-bot-dot') && botsHtml.includes('chat-bot-progress-pill') && botsHtml.includes('项进展待看'), 'Bot cards show status dot and progress pill')
  assert.ok(projectsHtml.includes('data-testid="project-pinned-keeper-prj_1"') && projectsHtml.includes('~/data/AnywhereAI/platform'), 'Pinned Keeper card inside Projects tab falls back to compact project root config when no reply preview exists')
  assert.ok(projectsHtml.includes('chat-proj-keeper-card is-sel') && projectsHtml.includes('chat-pending') && projectsHtml.includes('>2<'), 'Pinned Keeper card surfaces active highlight and pending count badge')
  assert.ok(localDockHtml.includes('本地版') && localDockHtml.includes('推荐部署') && localDockHtml.includes('部署 7×24 服务器版') && localDockHtml.includes('合盖不掉线 · 手机与多电脑同步'), 'Local ServerModeDock matches demo copy')
  assert.ok(remoteDockHtml.includes('7×24 服务器版') && remoteDockHtml.includes('203.0.113.10') && remoteDockHtml.includes('管理'), 'Remote ServerModeDock renders clean non-truncating title + host + manage tag')
})

test('BotInfoTab SSR renders concise Project/Bot metadata & Memory switcher cleanly, and sidebar CSS keeps blue strictly on active Send button', async () => {
  const mod = await loadInlineTsx<{ renderInfo: () => string }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { BotInfoTab } from './src/features/inspector/BotInfoTab.tsx'
    import { StoreProvider } from './src/lib/store.tsx'
    import { I18nProvider } from './src/lib/i18n.tsx'

    const agent = {
      id: 'dev_srv:bot_1', name: 'AnywhereAI 项目总管', role: '项目管家', kind: 'server-bot',
      deviceId: 'dev_srv', projectId: 'prj_1', state: 'idle', model: 'claude-sonnet-4',
      tokensToday: 0, docScope: { read: '*', write: '*' },
    }
    const project = {
      id: 'prj_1', name: 'AnywhereAI', slug: 'anywhereai', description: '', status: 'active',
      deviceId: 'dev_mac', deviceName: 'MacBook Pro', deviceOnline: true, rootPath: '/Users/alice/data/AnywhereAI/platform',
      docPath: 'projects/anywhereai.md', botAgentId: 'bot_1', botDeviceId: 'dev_srv', botSessionId: 'ses_bot_1',
      defaultAgentId: 'claude', defaultPermission: 'write', defaultModel: null, defaultEffort: null,
      routingHint: '', autonomyMode: 'auto_low_risk', statusSummary: '', statusMeta: {},
      createdAt: 1, updatedAt: 100, archivedAt: null, hasBot: true,
    }

    export function renderInfo() {
      return renderToStaticMarkup(
        <StoreProvider>
          <I18nProvider lang="zh">
            <BotInfoTab
              ctx={{
                agent: agent as never,
                isChief: false,
                project: project as never,
                pendingAcceptancesCount: 1,
                onOpenAcceptance: () => {},
                onOpenProjectSettings: () => {},
              }}
              go={() => {}}
            />
          </I18nProvider>
        </StoreProvider>
      )
    }
  `)

  const html = mod.renderInfo()
  assert.ok(html.includes('data-testid="inspector-botinfo-pane"'), 'BotInfoTab mounts cleanly')
  assert.ok(html.includes('AnywhereAI 项目总管') && html.includes('MacBook Pro') && html.includes('anywhereai.md') && html.includes('claude-sonnet-4'), 'renders concise bot runtime and project note metadata without duplicating directory')
  assert.equal(html.includes('~/data/AnywhereAI/platform'), false, 'omits duplicated project root directory block (Files tab owns workspace root)')
  assert.equal(html.includes('botinfo-new-session'), false, 'omits misleading New Session button inside Bot panel')
  assert.equal(html.includes('botinfo-open-sessions'), false, 'omits redundant Work Sessions chip (left sidebar owns project session list)')
  assert.ok(html.includes('data-testid="botinfo-project-settings"'), 'renders compact Project Settings gear button in header')
  assert.ok(html.includes('项目笔记') && html.includes('专属记忆') && html.includes('全局记忆') && html.includes('名片'), 'renders Project Note + Bot memory & profile entries')
  assert.ok(
    html.includes('aa-botinfo-doc-group')
      && html.includes('data-testid="botinfo-doc-row-note"')
      && html.includes('data-testid="botinfo-doc-edit-note"')
      && html.includes('data-testid="botinfo-doc-row-memory"')
      && html.includes('data-testid="botinfo-doc-row-global"')
      && html.includes('data-testid="botinfo-doc-row-profile"')
      && html.includes('data-testid="botinfo-doc-edit-memory"')
      && html.includes('aa-botinfo-doc-glyph'),
    'renders grouped single-row expandable entries (Project Note first) with bespoke duotone glyphs',
  )
  assert.equal(html.includes('data-testid="botinfo-memory-body"'), false, 'entries stay collapsed by default with zero inline prose clutter')
  assert.equal(html.includes('以后记住'), false, 'omits verbose empty-state hint text by default')
  assert.ok(html.includes('待验收 1'), 'renders concise pending acceptance pill')
  assert.equal(html.includes('data-testid="botinfo-permission-field"'), false, 'Project Keeper omits Bot permission tag (Project Settings governs keeper policy)')

  const chatCss = readFileSync(resolve(webDir, 'src/pages/chat/chat.css'), 'utf8')
  const extCss = readFileSync(resolve(webDir, 'src/features/chat/chat-ext.css'), 'utf8')
  const chiefTileBlock = chatCss.slice(chatCss.indexOf('.chat-bot-tile.is-chief'), chatCss.indexOf('.chat-bot-card-body'))
  assert.equal(chiefTileBlock.includes('var(--accent)'), false, 'Chief Bot icon tile must not use blue var(--accent)')
  const waAddBlock = chatCss.slice(chatCss.indexOf('.chat-wa-add-btn'), chatCss.indexOf('.chat-wa-body'))
  assert.equal(waAddBlock.includes('var(--accent)') || waAddBlock.includes('var(--info)'), false, 'Work Agents + 添加 button must not be blue')
  assert.ok(extCss.includes('.chat-submit.is-ready{background:linear-gradient(180deg,#3b82f6'), 'Active Send button uses tactile sapphire-blue gradient')
})

test('BotInfoTab hides synthetic runtime strings from role and renders interactive per-Bot model & effort switchers', async () => {
  const mod = await loadInlineTsx<{
    renderChief: () => string
    renderCustom: () => string
    mapChiefRole: () => string
    cleanSynthetic: () => string
  }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { BotInfoTab } from './src/features/inspector/BotInfoTab.tsx'
    import { cleanBotDutyText } from './src/features/chat/botUi.ts'
    import { mapAgent } from './src/lib/api/mappers.ts'
    import { StoreProvider } from './src/lib/store.tsx'
    import { I18nProvider } from './src/lib/i18n.tsx'

    const catalog = {
      agentId: 'chief',
      models: [
        {
          id: 'deepseek-flash',
          name: 'DeepSeek-V4.1-Flash',
          efforts: [{ id: 'off', name: 'Off' }, { id: 'low', name: 'Low' }, { id: 'high', name: 'High' }, { id: 'max', name: 'Max' }],
          defaultEffort: 'high',
        },
        {
          id: 'deepseek-v4-pro',
          name: 'DeepSeek-V4-Pro',
          efforts: [{ id: 'off', name: 'Off' }, { id: 'low', name: 'Low' }, { id: 'high', name: 'High' }, { id: 'max', name: 'Max' }],
          defaultEffort: 'high',
        },
      ],
      model: 'deepseek-flash',
      effort: 'high',
      canSwitch: true,
      source: 'runtime' as const,
    }

    export function mapChiefRole() {
      const mapped = mapAgent({
        id: 'chief',
        deviceId: 'dev_srv',
        deviceName: 'AnywhereAI Super Agent',
        deviceOnline: true,
        kind: 'super',
        name: 'Anywhere',
        state: 'ready',
        engine: { runtime: 'dsh', version: '0.2.2-rc.1', model: 'deepseek-flash' },
      })
      return mapped.role
    }

    export function cleanSynthetic() {
      return cleanBotDutyText('AnywhereAI Super Agent dsh 0.2.2-rc.1', { deviceName: 'AnywhereAI Super Agent', runtime: 'dsh' })
    }

    export function renderChief() {
      const chiefAgent = {
        id: 'dev_srv:chief',
        name: 'Anywhere',
        role: 'AnywhereAI Super Agent dsh 0.2.2-rc.1',
        kind: 'super',
        deviceId: 'dev_srv',
        deviceName: 'AnywhereAI Super Agent',
        runtime: 'dsh',
        state: 'idle',
        model: 'deepseek-flash',
        tokensToday: 0,
        docScope: { read: '*', write: '*' },
      }
      return renderToStaticMarkup(
        <StoreProvider>
          <I18nProvider lang="zh">
            <BotInfoTab
              ctx={{
                agent: chiefAgent as never,
                isChief: true,
                modelConfig: {
                  model: 'deepseek-flash',
                  effort: 'high',
                  catalog,
                  canSwitch: true,
                  onConfigure: () => {},
                },
              }}
              go={() => {}}
            />
          </I18nProvider>
        </StoreProvider>
      )
    }

    export function renderCustom() {
      const customAgent = {
        id: 'dev_srv:bot_lit',
        name: '论文助手',
        role: '负责文献检索与论文精读',
        kind: 'server-bot',
        deviceId: 'dev_srv',
        deviceName: 'AnywhereAI Super Agent',
        runtime: 'dsh',
        state: 'idle',
        model: 'deepseek-v4-pro',
        tokensToday: 0,
        docScope: { read: '*', write: '*' },
      }
      return renderToStaticMarkup(
        <StoreProvider>
          <I18nProvider lang="zh">
            <BotInfoTab
              ctx={{
                agent: customAgent as never,
                isChief: false,
                modelConfig: {
                  model: 'deepseek-v4-pro',
                  effort: 'max',
                  catalog: { ...catalog, agentId: 'bot_lit', model: 'deepseek-v4-pro', effort: 'max' },
                  canSwitch: true,
                  onConfigure: () => {},
                },
              }}
              go={() => {}}
            />
          </I18nProvider>
        </StoreProvider>
      )
    }
  `)

  assert.equal(mod.mapChiefRole(), '', 'mapAgent must not synthesize runtime string into Bot role')
  assert.equal(mod.cleanSynthetic(), '', 'cleanBotDutyText filters out synthetic runtime version string')

  const chiefHtml = mod.renderChief()
  assert.equal(chiefHtml.includes('AnywhereAI Super Agent dsh 0.2.2-rc.1'), false, 'synthetic runtime string never leaks into Chief panel')
  assert.equal(chiefHtml.includes('data-testid="botinfo-role-value"'), false, 'BotInfoTab omits inline role prose paragraph above document list')
  assert.equal(chiefHtml.includes('个人总管 · '), false, 'Chief panel must not use middle-dot prefix style')
  assert.ok(chiefHtml.includes('data-testid="botinfo-model-field"') && chiefHtml.includes('DeepSeek-V4.1-Flash'), 'Chief renders switchable model picker')
  assert.ok(chiefHtml.includes('data-testid="botinfo-effort-field"') && chiefHtml.includes('思考强度') && chiefHtml.includes('高'), 'Chief renders localized Chinese thinking effort picker')
  assert.ok(chiefHtml.includes('data-testid="botinfo-permission-field"') && chiefHtml.includes('完全访问'), 'Chief renders default DSH native full-access permission tag in runtime strip')

  const customHtml = mod.renderCustom()
  assert.equal(customHtml.includes('data-testid="botinfo-role-value"'), false, 'Custom Bot omits inline role prose paragraph (Profile doc owns full duty details)')
  assert.ok(customHtml.includes('DeepSeek-V4-Pro') && customHtml.includes('最大'), 'Custom Bot renders its own independent model and effort')
})

test('cleanMemoryMarkdown strips template title, system guide blockquote, and unfilled placeholders while keeping real memories', async () => {
  const mod = await loadInlineTsx<{ clean: (md: string) => string }>(`
    import { cleanMemoryMarkdown } from './src/features/inspector/BotInfoTab.tsx'
    export const clean = cleanMemoryMarkdown
  `)

  const emptyTemplate = [
    '# Anywhere · 长期记忆',
    '',
    '> 本文件是内置总管 **Anywhere**（`chief`）的专属长期记忆：用于记录用户对总管本人的长期调度规则。',
    '',
    '## 专属长期要求',
    '- （记录用户对本 Bot 提出的长期行为约束、口径要求或固定规则）',
    '',
    '## 常用工作偏好与经验',
    '- （记录本 Bot 沉淀的可复用工作习惯）',
  ].join('\n')
  assert.equal(mod.clean(emptyTemplate), '', 'unfilled default memory template cleans to empty string')

  const mixedMemory = [
    '# Anywhere · 长期记忆',
    '',
    '> 本文件是内置总管 **Anywhere**（`chief`）的专属长期记忆。',
    '',
    '## 专属长期要求',
    '- （记录用户对本 Bot 提出的长期行为约束）',
    '- 回复保持简洁，不要用中点拼接',
    '',
    '## 常用工作偏好与经验',
    '- （待补充）',
  ].join('\n')
  const cleaned = mod.clean(mixedMemory)
  assert.ok(cleaned.includes('回复保持简洁，不要用中点拼接'), 'preserves real user memory bullet')
  assert.equal(cleaned.includes('长期记忆'), false, 'strips auto-generated H1 heading')
  assert.equal(cleaned.includes('专属长期记忆'), false, 'strips system guide blockquote')
  assert.equal(cleaned.includes('记录用户对本 Bot'), false, 'strips unfilled placeholder bullet')
  assert.equal(cleaned.includes('常用工作偏好与经验'), false, 'drops headings that have zero real content beneath them')
})

test('BotInfoTab hides untouched default specialist template role boilerplate', async () => {
  const mod = await loadInlineTsx<{
    isPlaceholder: (s: string) => boolean
    renderDefaultSpecialist: () => string
  }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { BotInfoTab, isTemplatePlaceholderRole } from './src/features/inspector/BotInfoTab.tsx'
    import { StoreProvider } from './src/lib/store.tsx'
    import { I18nProvider } from './src/lib/i18n.tsx'

    export const isPlaceholder = isTemplatePlaceholderRole

    export function renderDefaultSpecialist() {
      const specialist = {
        id: 'dev_srv:bot_test',
        name: '测试 bot',
        role: '作为「测试 bot」协助处理本领域专项事务（请由本 Bot 根据实际职责持续完善）',
        kind: 'server-bot',
        deviceId: 'dev_srv',
        state: 'idle',
        tokensToday: 0,
        docScope: { read: '*', write: '*' },
      }
      return renderToStaticMarkup(
        <StoreProvider>
          <I18nProvider lang="zh">
            <BotInfoTab ctx={{ agent: specialist as never, isChief: false }} go={() => {}} />
          </I18nProvider>
        </StoreProvider>
      )
    }
  `)

  assert.equal(mod.isPlaceholder('作为「测试 bot」协助处理本领域专项事务（请由本 Bot 根据实际职责持续完善）'), true)
  assert.equal(mod.isPlaceholder('Specialist assistant "Test Bot" (update this nameplate as responsibilities evolve)'), true)
  assert.equal(mod.isPlaceholder('负责前端组件回归测试与 UI 走查'), false)

  const html = mod.renderDefaultSpecialist()
  assert.equal(html.includes('data-testid="botinfo-role-value"'), false, 'omits untouched template boilerplate role paragraph')
  assert.equal(html.includes('请由本 Bot 根据实际职责持续完善'), false, 'never renders default template hint text')
})
