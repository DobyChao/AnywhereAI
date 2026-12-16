import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(here, '..')
const cacheRoot = join(webDir, 'node_modules', '.cache', 'bot-bubble-turn-test')

const loadInlineTsx = async <T = Record<string, unknown>>(code: string): Promise<T> => {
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
    g.document = { body: {}, activeElement: null, visibilityState: 'visible', addEventListener: () => {}, removeEventListener: () => {}, querySelector: () => null }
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
            b.onLoad({ filter: /web[\\/]src[\\/]lib[\\/]i18n\.tsx$/ }, (args) => {
              let src = readFileSync(args.path, 'utf8')
              const namespaces = ['chat', 'common', 'live', 'projects', 'todoLaunch', 'workbench']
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
                "import {$1useSyncExternalStore as __bbtOrigUseSync$2} from 'react'\nconst useSyncExternalStore = (<T,>(sub: () => () => void, snap: () => T, srv?: () => T) => __bbtOrigUseSync(sub, snap, srv ?? snap))",
              )
              return patched === src ? undefined : { contents: patched, loader: args.path.endsWith('.tsx') ? 'tsx' : 'ts' }
            })
          },
        },
      ],
    })
    return (await import(pathToFileURL(outFile).href)) as T
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

test('Bot Plan B two-tier bubble stays default-collapsed across working/streaming/done while leaving Work Agent transcript untouched', async () => {
  const ui = await loadInlineTsx<{
    renderAll: () => {
      botWorking: string
      botWorkingWithPending: string
      botStreaming: string
      botStreamingWithPending: string
      botDone: string
      botPending: string
      botPendingEchoOnly: string
      agentPendingEchoOnly: string
      agentWorking: string
      agentWorkingWithPending: string
      agentDone: string
    }
  }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { foldEvents } from './src/lib/agentEvents.ts'
    import { OrcaTranscript } from './src/features/orca-chat/OrcaTranscript.tsx'
    import { StoreProvider } from './src/lib/store.tsx'
    import { I18nProvider } from './src/lib/i18n.tsx'

    const t0 = 1796400000000
    const echoOnlyTx = foldEvents([
      { t: 'user', id: 'u1', text: '帮我查一下机票', at: t0, seq: 1 },
      { t: 'turn.start', turn: 1, at: t0 + 100, seq: 2 },
    ])

    const workingTx = foldEvents([
      { t: 'user', id: 'u1', text: '帮我查一下机票', at: t0, seq: 1 },
      { t: 'turn.start', turn: 1, at: t0 + 100, seq: 2 },
      { t: 'tool.start', callId: 'c1', name: 'read_file', kind: 'read', title: 'memory/prefs.md', input: { path: 'memory/prefs.md' }, at: t0 + 200, seq: 3 },
      { t: 'tool.update', callId: 'c1', status: 'done', output: 'ok', at: t0 + 500, seq: 4 },
      { t: 'tool.start', callId: 'c2', name: 'bash', kind: 'run', title: 'fetch_flights.py', input: { command: 'python fetch_flights.py' }, at: t0 + 600, seq: 5 },
    ])

    const streamingTx = foldEvents([
      { t: 'user', id: 'u1', text: '帮我查一下机票', at: t0, seq: 1 },
      { t: 'turn.start', turn: 1, at: t0 + 100, seq: 2 },
      { t: 'tool.start', callId: 'c1', name: 'read_file', kind: 'read', title: 'memory/prefs.md', input: { path: 'memory/prefs.md' }, at: t0 + 200, seq: 3 },
      { t: 'tool.update', callId: 'c1', status: 'done', output: 'ok', at: t0 + 500, seq: 4 },
      { t: 'tool.start', callId: 'c2', name: 'bash', kind: 'run', title: 'fetch_flights.py', input: { command: 'python fetch_flights.py' }, at: t0 + 600, seq: 5 },
      { t: 'tool.update', callId: 'c2', status: 'done', output: '¥712', at: t0 + 900, seq: 6 },
      { t: 'text.delta', id: 'a1', text: '查到了真实票价：深圳到北京最低 ¥712。', at: t0 + 1000, seq: 7 },
    ])

    const doneTx = foldEvents([
      { t: 'user', id: 'u1', text: '帮我查一下机票', at: t0, seq: 1 },
      { t: 'turn.start', turn: 1, at: t0 + 100, seq: 2 },
      { t: 'tool.start', callId: 'c1', name: 'read_file', kind: 'read', title: 'memory/prefs.md', input: { path: 'memory/prefs.md' }, at: t0 + 200, seq: 3 },
      { t: 'tool.update', callId: 'c1', status: 'done', output: 'ok', at: t0 + 500, seq: 4 },
      { t: 'tool.start', callId: 'c2', name: 'bash', kind: 'run', title: 'fetch_flights.py', input: { command: 'python fetch_flights.py' }, at: t0 + 600, seq: 5 },
      { t: 'tool.update', callId: 'c2', status: 'done', output: '¥712', at: t0 + 900, seq: 6 },
      { t: 'text.delta', id: 'a1', text: '查到了真实票价：深圳到北京最低 ¥712。', at: t0 + 1000, seq: 7 },
      { t: 'text.end', id: 'a1', at: t0 + 1200, seq: 8 },
      { t: 'turn.end', turn: 1, reason: 'done', at: t0 + 162100, seq: 9 },
    ])

    // Regression: standalone executedOn receipt after completed turn 1, followed by new user turn whose
    // wire turn.start uses turn=2 — ONLY the live turn below may render .is-running / 正在思考….
    const receiptThenLiveTurnTx = foldEvents([
      { t: 'user', id: 'u_login', text: '登录好了', at: t0, seq: 1 },
      { t: 'turn.start', turn: 1, at: t0 + 100, seq: 2 },
      { t: 'tool.start', callId: 'c_disp', name: 'agent_send', kind: 'other', at: t0 + 200, seq: 3 },
      { t: 'tool.update', callId: 'c_disp', status: 'done', output: '{}', at: t0 + 500, seq: 4 },
      { t: 'text.delta', id: 'a_login', text: '通道已恢复，已派 Mac 反重力巡检。', at: t0 + 1000, seq: 5 },
      { t: 'text.end', id: 'a_login', at: t0 + 1200, seq: 6 },
      { t: 'turn.end', turn: 1, reason: 'done', at: t0 + 15100, seq: 7 },
      { t: 'message', id: 'receipt:antigravity', role: 'agent', text: '只读核查已完成（未修改任何文件）。', executedOn: { deviceId: 'dev_mac', summary: 'antigravity: done' }, at: t0 + 40000, seq: 8 },
      { t: 'user', id: 'u_sched', text: '你怎么实现的定时任务，用你的工具吗', at: t0 + 60000, seq: 9 },
      { t: 'turn.start', turn: 2, at: t0 + 60100, seq: 10 },
      { t: 'thought.delta', id: 'th_sched', text: '检查定时任务实现…', at: t0 + 60500, seq: 11 },
    ])

    const renderTx = (
      tx: ReturnType<typeof foldEvents>,
      opts: { chief: boolean; running: boolean; pending?: boolean; livePendingTurn?: number },
    ) =>
      renderToStaticMarkup(
        <StoreProvider>
          <I18nProvider lang="zh">
            <OrcaTranscript
              nodes={tx.nodes}
              turns={tx.turns}
              running={opts.running}
              pendingSend={opts.livePendingTurn !== undefined
                ? { text: '帮我查一下机票', at: t0, showHeader: true, showBubble: false }
                : (opts.pending ? { text: '查机票', at: t0 } : undefined)}
              pendingTurn={opts.livePendingTurn}
              chiefSession={opts.chief}
              loading={false}
              empty={null}
              canResult={false}
              onResult={() => {}}
              go={() => {}}
            />
          </I18nProvider>
        </StoreProvider>,
      )

    export const renderAll = () => ({
      botWorking: renderTx(workingTx, { chief: true, running: true }),
      botWorkingWithPending: renderTx(workingTx, { chief: true, running: true, livePendingTurn: 1 }),
      botStreaming: renderTx(streamingTx, { chief: true, running: true }),
      botStreamingWithPending: renderTx(streamingTx, { chief: true, running: true, livePendingTurn: 1 }),
      botDone: renderTx(doneTx, { chief: true, running: false }),
      botReceiptThenLiveTurn: renderTx(receiptThenLiveTurnTx, { chief: true, running: true }),
      botPending: renderTx({ nodes: [], turns: {} } as never, { chief: true, running: false, pending: true }),
      botPendingEchoOnly: renderTx(echoOnlyTx, { chief: true, running: true, livePendingTurn: 1 }),
      agentPendingEchoOnly: renderTx(echoOnlyTx, { chief: false, running: true, livePendingTurn: 1 }),
      agentWorking: renderTx(workingTx, { chief: false, running: true }),
      agentWorkingWithPending: renderTx(workingTx, { chief: false, running: true, livePendingTurn: 1 }),
      agentDone: renderTx(doneTx, { chief: false, running: false }),
    })
  `)

  const out = ui.renderAll()

  // 1) Bot working (both direct & live user-initiated with pendingSend+pendingTurn): Plan B interactive drawer bubble,
  // default collapsed, live active step headline, clickable chevron, NEVER stuck on static PendingWorkHeader or .is-empty!
  for (const [label, html] of [
    ['botWorking', out.botWorking],
    ['botWorkingWithPending', out.botWorkingWithPending],
  ] as const) {
    assert.ok(html.includes('class="cx-bot-turn is-drawer-only is-running"'), `${label}: working Bot turn renders drawer-only bubble`)
    assert.ok(html.includes('data-bot-drawer-head=""'), `${label}: working Bot turn uses Plan B drawer header`)
    assert.ok(html.includes('aria-expanded="false"'), `${label}: working Bot turn defaults to collapsed and is expandable`)
    assert.ok(!html.includes('disabled=""'), `${label}: working Bot drawer header is clickable mid-turn`)
    assert.ok(!html.includes('data-bot-drawer-body=""'), `${label}: working Bot turn hides process steps while collapsed`)
    assert.ok(html.includes('已工作 '), `${label}: working Bot turn displays 已工作 inside the bubble`)
    assert.ok(html.includes('fetch_flights.py'), `${label}: working Bot drawer header previews active step headline`)
    assert.ok(!html.includes('data-pending-working'), `${label}: live Bot turn hands off from static PendingWorkHeader`)
    assert.ok(!html.includes('cx-bot-turn is-empty'), `${label}: live Bot turn never collapses into .is-empty`)
  }

  // 2) Bot streaming (both direct & live user-initiated with pendingSend+pendingTurn): Tier 1 stays interactive & collapsed while Tier 2 streams live reply
  for (const [label, html] of [
    ['botStreaming', out.botStreaming],
    ['botStreamingWithPending', out.botStreamingWithPending],
  ] as const) {
    assert.ok(html.includes('class="cx-bot-drawer has-body"'), `${label}: streaming Bot turn separates Tier 1 drawer from Tier 2 body`)
    assert.ok(html.includes('aria-expanded="false"') && !html.includes('data-bot-drawer-body=""'), `${label}: streaming Bot turn keeps drawer collapsed by default`)
    assert.ok(html.includes('已整理结果，正在回复…'), `${label}: streaming Bot drawer header switches to replying label`)
    assert.ok(html.includes('class="cx-bot-body"') && html.includes('深圳到北京最低 ¥712'), `${label}: streaming Bot reply renders live inside Tier 2 body`)
    assert.ok(!html.includes('data-pending-working'), `${label}: streaming Bot turn hands off from static PendingWorkHeader`)
  }

  // 3) Bot done: completed 2 steps + 已工作 2 分 42 秒 inside bubble, default collapsed + crisp Tier 2 reply
  assert.ok(out.botDone.includes('完成了 2 个步骤'), 'completed Bot drawer header shows step count')
  assert.ok(out.botDone.includes('已工作 2 分 42 秒'), 'completed Bot drawer shows total worked duration inside bubble')
  assert.ok(out.botDone.includes('aria-expanded="false"') && !out.botDone.includes('data-bot-drawer-body=""'), 'completed Bot drawer stays collapsed by default')
  assert.ok(out.botDone.includes('class="cx-bot-body"') && out.botDone.includes('深圳到北京最低 ¥712'), 'completed Bot reply sits in Tier 2 white body')

  // 3b) Regression: standalone executedOn receipt before a newly started turn (wire turn: 2 colliding with synthetic receipt slot)
  // MUST NOT acquire a running TurnHeader / "正在思考…" — only the single live turn below is running!
  const runningMatches = out.botReceiptThenLiveTurn.match(/cx-bot-turn[^"]*is-running/g) ?? []
  assert.equal(runningMatches.length, 1, `expected exactly 1 running bot turn, got ${runningMatches.length}: ${runningMatches.join(', ')}`)
  assert.ok(out.botReceiptThenLiveTurn.includes('只读核查已完成'), 'receipt body stays visible')
  const receiptIdx = out.botReceiptThenLiveTurn.indexOf('只读核查已完成')
  const runningIdx = out.botReceiptThenLiveTurn.indexOf('is-running')
  assert.ok(receiptIdx >= 0 && runningIdx > receiptIdx, 'running bot turn header must appear ONLY below the earlier receipt, never on the receipt itself')

  // 4) Bot pending (before any live turn block arrives): optimistic waiting pill still renders Plan B bot drawer style
  assert.ok(out.botPending.includes('is-bot-pending is-bot-drawer-head') && out.botPending.includes('已工作 '), 'PendingWorkHeader renders Bot bubble drawer style')
  assert.ok(out.botPendingEchoOnly.includes('data-pending-working=""') && out.botPendingEchoOnly.includes('is-bot-pending'), 'Before first turn block arrives, Bot keeps optimistic PendingWorkHeader')

  // 5) Non-Bot Work Agent isolation: ZERO Bot bubble classes & process remains expanded by default (including with live pendingSend+pendingTurn!)
  assert.ok(!out.agentWorking.includes('cx-bot-turn') && !out.agentWorking.includes('cx-bot-drawer') && !out.agentWorking.includes('data-bot-drawer-head'), 'Work Agent working view never receives Bot bubble markup')
  assert.ok(out.agentWorking.includes('aria-expanded="true"'), 'Work Agent working process remains expanded by default')
  assert.ok(out.agentPendingEchoOnly.includes('data-pending-working=""') && !out.agentPendingEchoOnly.includes('is-bot-pending'), 'Before first turn block arrives, Work Agent keeps non-Bot PendingWorkHeader')
  assert.ok(!out.agentWorkingWithPending.includes('data-pending-working') && out.agentWorkingWithPending.includes('data-turn-running="true"') && out.agentWorkingWithPending.includes('aria-expanded="true"'), 'Once live turn blocks arrive, Work Agent hands off to foldable TurnHeader with expand/collapse chevron')
  assert.ok(out.agentWorkingWithPending.includes('fetch_flights.py') && !out.agentWorkingWithPending.includes('cx-bot-turn'), 'Work Agent still renders live expanded process steps beneath foldable TurnHeader')
  assert.ok(!out.agentDone.includes('cx-bot-turn') && !out.agentDone.includes('cx-bot-drawer') && !out.agentDone.includes('完成了 2 个步骤'), 'Work Agent completed view keeps original TurnHeader and flat layout')
  assert.ok(out.agentDone.includes('已完成，用时 2 分 42 秒'), 'Work Agent keeps original Completed TurnHeader text')

  // 6) CSS contract: Bot reply/copy actions float OUTSIDE right-bottom edge (zero wasted bottom strip inside bubble)
  const chatExtCss = readFileSync(resolve(webDir, 'src/features/chat/chat-ext.css'), 'utf8')
  assert.ok(
    chatExtCss.includes('.page.chat .cx-bot-turn .cx-actions {\n    position: absolute;\n    left: 100%;\n    bottom: 2px;'),
    'Desktop Bot message actions must float outside the bubble right-bottom edge instead of reserving blank vertical height inside .cx-bot-body',
  )
  assert.equal(
    chatExtCss.includes('.page.chat .cx-bot-turn .cx-actions {\n    position: static;'),
    false,
    'Must not use position: static for desktop .cx-bot-turn .cx-actions (causes bottom whitespace inside Bot bubble)',
  )
})
