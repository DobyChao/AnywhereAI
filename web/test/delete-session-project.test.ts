import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { build, type Plugin } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')

const makeTestPlugin = (opts?: { inlinePortal?: boolean }): Plugin => ({
  name: 'test-delete-shim',
  setup(b) {
    b.onResolve({ filter: /\.module\.css$/ }, (args) => ({ path: args.path, namespace: 'css-module' }))
    b.onLoad({ filter: /.*/, namespace: 'css-module' }, () => ({
      contents: 'export default new Proxy({}, { get: (_t, p) => String(p) });',
      loader: 'js',
    }))
    if (opts?.inlinePortal) {
      b.onLoad({ filter: /src\/ui\/index\.tsx$/ }, (args) => ({
        contents: readFileSync(args.path, 'utf8')
          .replace("import { createPortal } from 'react-dom'", 'const createPortal = (node: ReactNode) => node')
          .replace('document.body', 'null as unknown as Element'),
        loader: 'tsx',
      }))
    }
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
  },
})

const cjsBanner = `import { createRequire as __aaCreateRequire } from 'node:module'; const require = __aaCreateRequire(${JSON.stringify('file://' + resolve(webRoot, 'package.json'))});`

const loadInlineTsx = async <T = Record<string, unknown>>(
  code: string,
  opts?: { inlinePortal?: boolean },
): Promise<T> => {
  const out = await build({
    stdin: { contents: code, resolveDir: webRoot, loader: 'tsx' },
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

test('projectsApi.remove sends permanent=true (+ optional deleteSessions) while projectsApi.archive stays backward-compatible', async () => {
  const mod = await loadInlineTsx<{
    run: () => Promise<{ calls: Array<{ method: string; url: string }>; delRes1: any; delRes2: any; archRes: any }>
  }>(`
    import { HubClient } from './src/lib/api/client'
    import { createProjectsApi } from './src/lib/api/projects'

    export async function run() {
      const calls: Array<{ method: string; url: string }> = []
      const client = new HubClient({
        hub: () => ({ url: 'http://hub.local', token: 'tok' }),
        fetch: (async (url: any, init: any) => {
          calls.push({ method: init.method, url: String(url) })
          if (String(url).includes('permanent=true')) {
            const withSess = String(url).includes('deleteSessions=true')
            return new Response(JSON.stringify({
              deleted: true,
              projectId: 'prj_1',
              deletedSessionIds: withSess ? ['ses_a'] : [],
              detachedSessionIds: withSess ? [] : ['ses_a'],
            }), { status: 200, headers: { 'content-type': 'application/json' } })
          }
          return new Response(JSON.stringify({
            project: {
              id: 'prj_1', name: 'P1', slug: 'p1', description: '', status: 'archived',
              deviceId: 'd1', rootPath: '/work/p1', docPath: null, botAgentId: null, botDeviceId: null, botSessionId: null,
              defaultAgentId: null, defaultPermission: 'write', defaultModel: null, defaultEffort: null,
              routingHint: '', autonomyMode: 'auto_low_risk', statusSummary: '', statusMeta: {},
              createdAt: 1, updatedAt: 2, archivedAt: 2, hasBot: false,
            },
          }), { status: 200, headers: { 'content-type': 'application/json' } })
        }) as typeof fetch,
      })
      const api = createProjectsApi(client)
      const archRes = await api.archive('prj_1')
      const delRes1 = await api.remove('prj_1')
      const delRes2 = await api.remove('prj_1', { deleteSessions: true })
      return { calls, delRes1, delRes2, archRes }
    }
  `)

  const { calls, delRes1, delRes2, archRes } = await mod.run()
  assert.equal(calls.length, 3)
  assert.deepEqual(calls[0], { method: 'DELETE', url: 'http://hub.local/api/v1/projects/prj_1' })
  assert.deepEqual(calls[1], { method: 'DELETE', url: 'http://hub.local/api/v1/projects/prj_1?permanent=true' })
  assert.deepEqual(calls[2], { method: 'DELETE', url: 'http://hub.local/api/v1/projects/prj_1?permanent=true&deleteSessions=true' })
  assert.equal(archRes.status, 'archived')
  assert.deepEqual(delRes1, { deleted: true, projectId: 'prj_1', deletedSessionIds: [], detachedSessionIds: ['ses_a'] })
  assert.deepEqual(delRes2, { deleted: true, projectId: 'prj_1', deletedSessionIds: ['ses_a'], detachedSessionIds: [] })
})

test('removeCachedSession and storeDropSession drop deleted session immediately, and sessionIdOf resolves session_deleted', async () => {
  const mod = await loadInlineTsx<{
    run: () => {
      beforeIds: string[]
      afterIds: string[]
      storeBefore: boolean
      storeAfter: boolean
      sidFromFrame: string | undefined
    }
  }>(`
    import { put, snapshot } from './src/lib/cache'
    import { removeCachedSession } from './src/features/live/liveSessionHelpers'
    import { storeEnsure, storeGet, storeDropSession, __resetStore } from './src/features/live/sessionStore'
    import { sessionIdOf } from './src/lib/api/clientStream'

    export function run() {
      __resetStore()
      const hk = 'hub_test_del'
      const key = 'live:' + hk + ':sessions'
      put(key, [
        { id: 'ses_keep', agentId: 'claude', title: 'Keep', state: 'idle', startedBy: 'you', writes: false, lastAt: 2 },
        { id: 'ses_drop', agentId: 'claude', title: 'Drop', state: 'idle', startedBy: 'you', writes: false, lastAt: 1 },
      ])
      const beforeIds = (snapshot<any[]>(key)?.value ?? []).map((x) => x.id)
      storeEnsure(hk, 'ses_drop')
      const storeBefore = Boolean(storeGet(hk, 'ses_drop'))
      removeCachedSession(hk, 'ses_drop')
      storeDropSession(hk, 'ses_drop')
      const afterIds = (snapshot<any[]>(key)?.value ?? []).map((x) => x.id)
      const storeAfter = Boolean(storeGet(hk, 'ses_drop'))
      const sidFromFrame = sessionIdOf({ type: 'session_deleted', sessionId: 'ses_drop', projectId: null, at: 100 } as any)
      return { beforeIds, afterIds, storeBefore, storeAfter, sidFromFrame }
    }
  `)

  const r = mod.run()
  assert.deepEqual(r.beforeIds, ['ses_keep', 'ses_drop'])
  assert.deepEqual(r.afterIds, ['ses_keep'])
  assert.equal(r.storeBefore, true)
  assert.equal(r.storeAfter, false)
  assert.equal(r.sidFromFrame, 'ses_drop')
})

test('DeleteProjectDialog renders clear delete scope, preserved workspace path & Vault docs, and unchecked child-session option in zh and en', async () => {
  const mod = await loadInlineTsx<{
    renderBoth: () => { zhHtml: string; enHtml: string; archivedHtml: string }
  }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { I18nProvider } from './src/lib/i18n'
    import { DeleteProjectDialog } from './src/features/chat/DeleteProjectDialog'

    const baseProject = {
      id: 'prj_demo',
      name: 'Alpha Repo',
      slug: 'alpha-repo',
      description: '',
      status: 'active' as const,
      deviceId: 'dev_1',
      rootPath: '/Users/dev/alpha-repo',
      docPath: 'projects/alpha-repo/index',
      botAgentId: 'bot_alpha',
      botDeviceId: 'dev_1',
      botSessionId: 'ses_bot_alpha',
      defaultAgentId: 'claude',
      defaultPermission: 'write' as const,
      defaultModel: null,
      defaultEffort: null,
      routingHint: '',
      autonomyMode: 'auto_low_risk' as const,
      statusSummary: '',
      statusMeta: {},
      createdAt: 1,
      updatedAt: 2,
      archivedAt: null,
      hasBot: true,
    }

    export function renderBoth() {
      const zhHtml = renderToStaticMarkup(
        <I18nProvider lang="zh">
          <DeleteProjectDialog open={true} project={baseProject} childSessionCount={3} onConfirm={() => {}} onClose={() => {}} />
        </I18nProvider>
      )
      const enHtml = renderToStaticMarkup(
        <I18nProvider lang="en">
          <DeleteProjectDialog open={true} project={baseProject} childSessionCount={3} onConfirm={() => {}} onClose={() => {}} />
        </I18nProvider>
      )
      const archivedHtml = renderToStaticMarkup(
        <I18nProvider lang="en">
          <DeleteProjectDialog open={true} project={{ ...baseProject, status: 'archived', hasBot: false, botAgentId: null }} childSessionCount={2} onConfirm={() => {}} onClose={() => {}} />
        </I18nProvider>
      )
      return { zhHtml, enHtml, archivedHtml }
    }
  `, { inlinePortal: true })

  const { zhHtml, enHtml, archivedHtml } = mod.renderBoth()
  assert.match(zhHtml, /彻底删除项目「Alpha Repo」/)
  assert.match(zhHtml, /\/Users\/dev\/alpha-repo/)
  assert.match(zhHtml, /本机工作目录与全部代码文件完好无损/)
  assert.match(zhHtml, /Vault 中关联的项目文档与笔记完整保留/)
  assert.match(zhHtml, /项目专属管家 Bot/)
  assert.match(zhHtml, /delete-project-sessions-checkbox/)
  assert.doesNotMatch(zhHtml, /checked=""/)

  assert.match(enHtml, /Permanently delete project “Alpha Repo”/)
  assert.match(enHtml, /Local workspace directory and all code files on disk/)
  assert.match(enHtml, /Linked Vault project documents and notes/)
  assert.match(enHtml, /Also permanently delete 3 child execution session/)

  // Archived projects do not render the child sessions checkbox.
  assert.doesNotMatch(archivedHtml, /delete-project-sessions-checkbox/)
})
