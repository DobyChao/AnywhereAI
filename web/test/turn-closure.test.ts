import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')
const cacheRoot = join(webRoot, 'node_modules', '.cache', 'turn-closure-test')

const loadInlineTsx = async <T = Record<string, unknown>>(contents: string): Promise<T> => {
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
  if (!g.matchMedia) g.matchMedia = () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} })
  if (!g.navigator) g.navigator = { language: 'zh-CN', languages: ['zh-CN'] }
  if (!g.window) {
    g.window = {
      localStorage: g.localStorage, matchMedia: g.matchMedia, navigator: g.navigator,
      location: { hash: '', search: '', pathname: '/' },
      addEventListener: () => {}, removeEventListener: () => {},
      setInterval: () => 0, clearInterval: () => {}, setTimeout: () => 0, clearTimeout: () => {},
    }
  }
  if (!g.document) g.document = { body: {}, activeElement: null, visibilityState: 'visible', addEventListener: () => {}, removeEventListener: () => {}, querySelector: () => null }
  mkdirSync(cacheRoot, { recursive: true })
  const dir = mkdtempSync(join(cacheRoot, 'run-'))
  const outfile = join(dir, 'bundle.mjs')
  try {
    await build({
      stdin: { contents, resolveDir: webRoot, loader: 'tsx', sourcefile: 'inline-turn-closure.tsx' },
      bundle: true,
      format: 'esm',
      platform: 'node',
      outfile,
      jsx: 'automatic',
      external: ['react', 'react-dom', 'react-dom/*', 'lucide-react', 'zustand', 'zod', 'qrcode', '@tanstack/react-virtual', 'shiki', 'shiki/*', '@shikijs/langs', '@shikijs/langs/*'],
      logLevel: 'silent',
      define: { 'import.meta.env': '{}' },
      plugins: [
        {
          name: 'stub-web-assets',
          setup(b) {
            b.onResolve({ filter: /\.css$/ }, (args) => ({ path: args.path, namespace: 'empty-css' }))
            b.onLoad({ filter: /.*/, namespace: 'empty-css' }, () => ({ contents: '', loader: 'js' }))
            b.onResolve({ filter: /\.svg\?raw$/ }, (args) => ({ path: args.path, namespace: 'stub-svg' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-svg' }, () => ({ contents: 'export default "<svg viewBox=\\"0 0 16 16\\"></svg>"', loader: 'js' }))
            b.onResolve({ filter: /\.md\?raw$/ }, (args) => ({ path: args.path, namespace: 'stub-md' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-md' }, () => ({ contents: 'export default ""', loader: 'js' }))
            b.onLoad({ filter: /web[\\/]src[\\/]lib[\\/]i18n\.tsx$/ }, (args) => {
              let src = readFileSync(args.path, 'utf8')
              const namespaces = ['chat', 'common', 'live', 'projects', 'settings', 'todoLaunch']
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
            b.onLoad({ filter: /web[\\/]src[\\/].*\.(ts|tsx)$/ }, (args) => {
              const src = readFileSync(args.path, 'utf8')
              if (!src.includes('useSyncExternalStore')) return undefined
              const patched = src.replace(
                /import\s*\{([^}]*)\buseSyncExternalStore\b([^}]*)\}\s*from\s*['"]react['"]/,
                "import {$1useSyncExternalStore as __acOrigUseSync$2} from 'react'\nconst useSyncExternalStore = (<T,>(sub: () => () => void, snap: () => T, srv?: () => T) => __acOrigUseSync(sub, snap, srv ?? snap))",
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

test('OrcaTranscript renders explicit closure footer for 0-summary finished turns, deduplicates reconciled interrupt notices, and leaves normal turns untouched', async () => {
  const mod = await loadInlineTsx<{
    renderCases: () => { normalHtml: string; trailingThoughtHtml: string; noSummaryHtml: string; reconciledHtml: string }
  }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { foldEvents } from './src/lib/agentEvents.ts'
    import { OrcaTranscript } from './src/features/orca-chat/OrcaTranscript.tsx'
    import { StoreProvider } from './src/lib/store'
    import { I18nProvider } from './src/lib/i18n'

    const baseProps = {
      running: false,
      chiefSession: false,
      loading: false,
      empty: null,
      canResult: false,
      onResult: () => {},
      go: () => {},
    }

    export function renderCases() {
      const t0 = 1796058000000

      // Case 1: Normal completed turn WITH final reply summary
      const normalTx = foldEvents([
        { t: 'user', id: 'u1', text: 'Fix bug', at: t0, seq: 1 },
        { t: 'turn.start', turn: 1, at: t0 + 100, seq: 2 },
        { t: 'tool.start', id: 'tc1', name: 'read_file', kind: 'read', title: 'Read file', at: t0 + 500, seq: 3 },
        { t: 'tool.update', id: 'tc1', status: 'done', at: t0 + 1000, seq: 4 },
        { t: 'text.delta', id: 'a1', text: '已完成修复并验证通过。', at: t0 + 2000, seq: 5 },
        { t: 'turn.end', turn: 1, reason: 'done', at: t0 + 2500, seq: 6 },
      ])

      // Case 1b: Completed turn WITH final reply followed by a trailing thought chunk (must NOT show no-summary footer)
      const trailingThoughtTx = foldEvents([
        { t: 'user', id: 'u1b', text: 'Analyze metrics', at: t0, seq: 1 },
        { t: 'turn.start', turn: 1, at: t0 + 100, seq: 2 },
        { t: 'tool.start', id: 'tc1', name: 'read_file', kind: 'read', title: 'Read report', at: t0 + 500, seq: 3 },
        { t: 'tool.update', id: 'tc1', status: 'done', at: t0 + 1000, seq: 4 },
        { t: 'text.delta', id: 'a1', text: '要不要我补跑剥离推理算 action？', at: t0 + 2000, seq: 5 },
        { t: 'thought.delta', id: 'th_tail', text: 'Late post-answer thought summary.', at: t0 + 2300, seq: 6 },
        { t: 'turn.end', turn: 1, reason: 'done', at: t0 + 2500, seq: 7 },
      ])

      // Case 2: Completed turn with tools but 0 chars final reply
      const noSummaryTx = foldEvents([
        { t: 'user', id: 'u2', text: 'Edit files', at: t0, seq: 1 },
        { t: 'turn.start', turn: 1, at: t0 + 100, seq: 2 },
        { t: 'tool.start', id: 'tc1', name: 'read_file', kind: 'read', title: 'Read a.ts', at: t0 + 500, seq: 3 },
        { t: 'tool.update', id: 'tc1', status: 'done', at: t0 + 1000, seq: 4 },
        { t: 'tool.start', id: 'tc2', name: 'edit_file', kind: 'edit', title: 'Edit a.ts', at: t0 + 1500, seq: 5 },
        { t: 'tool.update', id: 'tc2', status: 'done', at: t0 + 2000, seq: 6 },
        { t: 'turn.end', turn: 1, reason: 'done', at: t0 + 5100, seq: 7 },
      ])

      // Case 3: Abnormal interruption reconciled with E_SESSION_RECONCILED (must collapse redundant '已停止' notice)
      const reconciledTx = foldEvents([
        { t: 'user', id: 'u3', text: 'Long task', at: t0, seq: 1 },
        { t: 'turn.start', turn: 1, at: t0 + 100, seq: 2 },
        { t: 'tool.start', id: 'tc1', name: 'bash', kind: 'run', title: 'Run test', at: t0 + 500, seq: 3 },
        { t: 'tool.update', id: 'tc1', status: 'error', at: t0 + 3000, seq: 4 },
        { t: 'turn.end', turn: 1, reason: 'cancelled', at: t0 + 3000, seq: 5 },
        { t: 'notice', id: 'n1', tone: 'warn', code: 'E_SESSION_RECONCILED', text: 'no_active_runtime', at: t0 + 3000, seq: 6 },
      ])

      return {
        normalHtml: renderToStaticMarkup(<StoreProvider><I18nProvider lang="zh"><OrcaTranscript {...baseProps} nodes={normalTx.nodes} turns={normalTx.turns} /></I18nProvider></StoreProvider>),
        trailingThoughtHtml: renderToStaticMarkup(<StoreProvider><I18nProvider lang="zh"><OrcaTranscript {...baseProps} nodes={trailingThoughtTx.nodes} turns={trailingThoughtTx.turns} /></I18nProvider></StoreProvider>),
        noSummaryHtml: renderToStaticMarkup(<StoreProvider><I18nProvider lang="zh"><OrcaTranscript {...baseProps} nodes={noSummaryTx.nodes} turns={noSummaryTx.turns} /></I18nProvider></StoreProvider>),
        reconciledHtml: renderToStaticMarkup(<StoreProvider><I18nProvider lang="zh"><OrcaTranscript {...baseProps} nodes={reconciledTx.nodes} turns={reconciledTx.turns} /></I18nProvider></StoreProvider>),
      }
    }
  `)

  const { normalHtml, trailingThoughtHtml, noSummaryHtml, reconciledHtml } = mod.renderCases()

  // Case 1: Normal summary renders reply and NO fallback closure banner
  assert.match(normalHtml, /已完成修复并验证通过/)
  assert.ok(!normalHtml.includes('data-turn-closure'), 'normal turn with final reply must not render no-summary closure footer')

  // Case 1b: Trailing thought after a full reply must NOT trigger false no-summary closure banner
  assert.match(trailingThoughtHtml, /要不要我补跑剥离推理算 action/)
  assert.ok(!trailingThoughtHtml.includes('data-turn-closure'), 'trailing thought alone after final answer must not render no-summary closure footer')

  // Case 2: 0-summary finished turn renders explicit closure footer with tool count and duration
  assert.ok(noSummaryHtml.includes('data-turn-closure="done"'), '0-summary finished turn must render explicit closure footer')
  assert.match(noSummaryHtml, /本轮已结束 · 已执行 2 次工具调用，未输出文字总结/)
  assert.match(noSummaryHtml, /5 秒/)

  // Case 3: Reconciled abnormal interruption shows ONE clear notice (collapsing redundant generic '已停止')
  assert.match(reconciledHtml, /本轮已异常中断（未收到收尾回复），状态已与设备同步/)
  assert.ok(!reconciledHtml.includes('>已停止<'), 'redundant generic stopped notice must collapse when E_SESSION_RECONCILED follows')
})

test('OrcaTranscript collapses generic stopped notice across hidden nodes and renders Bot kickoff vs reconciled turns cleanly', async () => {
  const mod = await loadInlineTsx<{
    renderBotCases: () => { botNormalHtml: string; botReconciledHiddenHtml: string }
  }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { foldEvents } from './src/lib/agentEvents.ts'
    import { OrcaTranscript } from './src/features/orca-chat/OrcaTranscript.tsx'
    import { StoreProvider } from './src/lib/store'
    import { I18nProvider } from './src/lib/i18n'

    const botProps = {
      running: false,
      chiefSession: true,
      loading: false,
      empty: null,
      canResult: false,
      onResult: () => {},
      go: () => {},
    }

    export function renderBotCases() {
      const t0 = 1796058000000

      // Normal completed Project Bot kickoff turn (1 reasoning step, 2s, normal closing reply)
      const botNormalTx = foldEvents([
        { t: 'turn.start', turn: 1, at: t0, seq: 1 },
        { t: 'thought.delta', id: '1:a1', text: '整理 opsd-shift 项目配置。', at: t0 + 400, seq: 2 },
        { t: 'text.delta', id: '1:a1', text: '项目管家已就位，当前一切就绪，等你直接交代任务。', at: t0 + 1800, seq: 3 },
        { t: 'turn.end', turn: 1, reason: 'done', at: t0 + 2000, seq: 4 },
      ])

      // Truly interrupted Bot turn with a hidden non-goal info node sitting between turn.end(cancelled) and E_SESSION_RECONCILED
      const botReconciledHiddenTx = foldEvents([
        { t: 'turn.start', turn: 1, at: t0, seq: 1 },
        { t: 'thought.delta', id: '1:a1', text: '检查仓库状态。', at: t0 + 400, seq: 2 },
        { t: 'turn.end', turn: 1, reason: 'cancelled', at: t0 + 2000, seq: 3 },
        { t: 'info', model: 'deepseek-chat', at: t0 + 2000, seq: 4 },
        { t: 'notice', id: 'n_rec', tone: 'warn', code: 'E_SESSION_RECONCILED', text: 'no_active_runtime', at: t0 + 2000, seq: 5 },
      ])

      return {
        botNormalHtml: renderToStaticMarkup(<StoreProvider><I18nProvider lang="zh"><OrcaTranscript {...botProps} nodes={botNormalTx.nodes} turns={botNormalTx.turns} /></I18nProvider></StoreProvider>),
        botReconciledHiddenHtml: renderToStaticMarkup(<StoreProvider><I18nProvider lang="zh"><OrcaTranscript {...botProps} nodes={botReconciledHiddenTx.nodes} turns={botReconciledHiddenTx.turns} /></I18nProvider></StoreProvider>),
      }
    }
  `)

  const { botNormalHtml, botReconciledHiddenHtml } = mod.renderBotCases()

  // Normal completed kickoff turn: shows 1 step / 2s and reply, with ZERO stopped/reconciled markers
  assert.match(botNormalHtml, /完成了 1 个步骤/)
  assert.match(botNormalHtml, /已工作 2 秒/)
  assert.match(botNormalHtml, /当前一切就绪，等你直接交代任务。/)
  assert.ok(!botNormalHtml.includes('已停止生成'), 'normal Bot kickoff must not show 已停止生成')
  assert.ok(!botNormalHtml.includes('本轮已异常中断'), 'normal Bot kickoff must not show E_SESSION_RECONCILED')

  // Truly interrupted Bot turn with hidden info node in between: shows ONE reconciled notice and collapses generic 已停止
  assert.match(botReconciledHiddenHtml, /本轮已异常中断（未收到收尾回复），状态已与设备同步/)
  assert.ok(!botReconciledHiddenHtml.includes('>已停止<'), 'generic stopped notice must collapse across hidden nodes when E_SESSION_RECONCILED follows')
})
