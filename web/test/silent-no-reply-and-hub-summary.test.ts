import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')
const cacheRoot = join(webRoot, 'node_modules', '.cache', 'silent-no-reply-test')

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
      stdin: { contents, resolveDir: webRoot, loader: 'tsx', sourcefile: 'inline-silent-no-reply.tsx' },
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

test('P1-6 & Option 1 Silent Divider UX: [NO_REPLY] (incl. stray 1-char suffix) folds into centered divider with accurate action summaries and HubRow summaries', async () => {
  const mod = await loadInlineTsx<{
    runChecks: () => {
      silentChecks: boolean[]
      summaries: Record<string, string | undefined>
      silentTurnNumbers: number[]
      finalAnswerIds: string[]
      silentChiefHtml: string
      groupedSilentHtml: string
      normalChiefHtml: string
    }
  }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { foldEvents, finalAnswerIds, isSilentNoReplyText, silentTurnNumbers } from './src/lib/agentEvents.ts'
    import { OrcaTranscript } from './src/features/orca-chat/OrcaTranscript.tsx'
    import { summarizeRawAutomationText } from './src/features/orca-chat/OrcaMessageRow.tsx'
    import { StoreProvider } from './src/lib/store'
    import { I18nProvider } from './src/lib/i18n'

    export function runChecks() {
      const silentChecks = [
        isSilentNoReplyText('[NO_REPLY]'),
        isSilentNoReplyText('  \`[PASS]\`  '),
        isSilentNoReplyText('[pass]'),
        isSilentNoReplyText('[NO_REPLY]根\\n'),
        isSilentNoReplyText('[NO_REPLY]。'),
        isSilentNoReplyText('[NO_REPLY] 但我还要补充一句'),
        isSilentNoReplyText('[NO_REPLY]晚上好。今天你从早忙到十点多'),
        isSilentNoReplyText('已处理完毕'),
      ]

      const summaries = {
        batch: summarizeRawAutomationText('[后台协作汇总（共 3 条）]\\n1. 项目管家上抛'),
        escalation: summarizeRawAutomationText('[项目管家上抛 · AnywhereAI (prj_1) · blocker]\\n主题：请撤销 4 条重复任务\\n说明：...'),
        reply: summarizeRawAutomationText('[Reply from 文献助理]\\n**已整理完 5 篇论文**'),
        dispatch: summarizeRawAutomationText('[Anywhere 转发任务 · AnywhereAI (prj_1)]\\n任务内容：核实配额状态'),
        utr: summarizeRawAutomationText('[用户直接会话汇报 · 项目「sample-project」· Antigravity (antigravity) · 第 105 轮 · 正常完成 (done)]\\n会话：「勘察」\\n用户提问：可以，试试这几种方法'),
        stuck: summarizeRawAutomationText('session ses_123 "AppWorld 洁净重跑 (fork)" has been running without activity for 15 min'),
        other: summarizeRawAutomationText('plain unstructured hub text'),
      }

      const t0 = 1796360000000
      const silentTx = foldEvents([
        {
          t: 'user',
          id: 'u_hub_1',
          text: '[项目管家上抛 · AnywhereAI (prj_1) · blocker]\\n主题：请撤销 4 条重复任务\\n说明：详情',
          origin: { kind: 'automation', source: 'wake:project_escalation' },
          at: t0,
          seq: 1,
        },
        { t: 'turn.start', turn: 1, at: t0 + 100, seq: 2 },
        { t: 'tool.start', id: 'tc_cancel', name: 'mcp__anywhere__task_cancel', kind: 'other', title: 'task_cancel', at: t0 + 200, seq: 3 },
        { t: 'tool.update', id: 'tc_cancel', status: 'done', output: '{"ok":true}', at: t0 + 400, seq: 4 },
        { t: 'text.delta', id: 'asst_silent', text: '[NO_REPLY]', at: t0 + 500, seq: 5 },
        { t: 'text.end', id: 'asst_silent', at: t0 + 550, seq: 6 },
        { t: 'turn.end', turn: 1, reason: 'done', at: t0 + 600, seq: 7 },
      ])

      // 5 consecutive mixed silent turns: 0-step ignore ([NO_REPLY]根), read-only check, task cancel, dispatch, doc write + status
      const groupedTx = foldEvents([
        { t: 'user', id: 'u_before', text: '两边先并行查', at: t0, seq: 1 },
        { t: 'turn.start', turn: 1, at: t0 + 100, seq: 2 },
        { t: 'text.delta', id: 'a_before', text: '收到，我会后台跟进。', at: t0 + 200, seq: 3 },
        { t: 'turn.end', turn: 1, reason: 'done', at: t0 + 300, seq: 4 },

        // Silent 1: 0-step ignore with stray 1-char suffix [NO_REPLY]根
        { t: 'user', id: 'h1', text: '[用户直接会话汇报 · 项目「x」· 第 1 轮 · 正常完成 (done)]\\n用户提问：ok', origin: { kind: 'automation', source: 'wake:user_turn_report' }, at: t0 + 1000, seq: 5 },
        { t: 'turn.start', turn: 2, at: t0 + 1100, seq: 6 },
        { t: 'text.delta', id: 's1', text: '[NO_REPLY]', at: t0 + 1200, seq: 7 },
        { t: 'text.delta', id: 's1', text: '根\\n', at: t0 + 1210, seq: 8 },
        { t: 'turn.end', turn: 2, reason: 'done', at: t0 + 1300, seq: 9 },

        // Silent 2: read-only check
        { t: 'user', id: 'h2', text: 'session ses_a "AppWorld" has been running without activity for 15 min', origin: { kind: 'automation', source: 'wake:agent_stuck' }, at: t0 + 2000, seq: 10 },
        { t: 'turn.start', turn: 3, at: t0 + 2100, seq: 11 },
        { t: 'tool.start', id: 't_read', name: 'mcp__anywhere__session_read', kind: 'read', title: 'session_read', at: t0 + 2200, seq: 12 },
        { t: 'tool.update', id: 't_read', status: 'done', output: '{"ok":true}', at: t0 + 2300, seq: 13 },
        { t: 'text.delta', id: 's2', text: '[NO_REPLY]', at: t0 + 2400, seq: 14 },
        { t: 'turn.end', turn: 3, reason: 'done', at: t0 + 2500, seq: 15 },

        // Silent 3: task cancel
        { t: 'user', id: 'h3', text: '[后台协作汇总（共 1 条）]', origin: { kind: 'automation', source: 'wake:turn_done' }, at: t0 + 3000, seq: 16 },
        { t: 'turn.start', turn: 4, at: t0 + 3100, seq: 17 },
        { t: 'tool.start', id: 't_can', name: 'mcp__anywhere__task_cancel', kind: 'other', title: 'task_cancel', at: t0 + 3200, seq: 18 },
        { t: 'tool.update', id: 't_can', status: 'done', output: '{"ok":true}', at: t0 + 3300, seq: 19 },
        { t: 'text.delta', id: 's3', text: '[NO_REPLY]', at: t0 + 3400, seq: 20 },
        { t: 'turn.end', turn: 4, reason: 'done', at: t0 + 3500, seq: 21 },

        // Silent 4: dispatch
        { t: 'user', id: 'h4', text: '[定时巡检]', origin: { kind: 'automation', source: 'wake:schedule' }, at: t0 + 4000, seq: 22 },
        { t: 'turn.start', turn: 5, at: t0 + 4100, seq: 23 },
        { t: 'tool.start', id: 't_send', name: 'mcp__anywhere__agent_send', kind: 'other', title: 'agent_send', at: t0 + 4200, seq: 24 },
        { t: 'tool.update', id: 't_send', status: 'done', output: '{"ok":true}', at: t0 + 4300, seq: 25 },
        { t: 'text.delta', id: 's4', text: '[NO_REPLY]', at: t0 + 4400, seq: 26 },
        { t: 'turn.end', turn: 5, reason: 'done', at: t0 + 4500, seq: 27 },

        // Silent 5: doc write (2 docs) + status update
        { t: 'user', id: 'h5', text: '[用户直接会话汇报 · 项目「x」· 第 2 轮 · 正常完成 (done)]\\n用户提问：跑完了', origin: { kind: 'automation', source: 'wake:user_turn_report' }, at: t0 + 5000, seq: 28 },
        { t: 'turn.start', turn: 6, at: t0 + 5100, seq: 29 },
        { t: 'tool.start', id: 't_doc', name: 'doc_write', server: 'anywhere-memory', kind: 'edit', title: 'doc_write', input: { Arguments: { writes: [{ path: 'projects/x/a' }, { path: 'projects/x' }] } }, at: t0 + 5200, seq: 30 },
        { t: 'tool.update', id: 't_doc', status: 'done', output: '{"ok":true}', at: t0 + 5300, seq: 31 },
        { t: 'tool.start', id: 't_st', name: 'project_status_update', server: 'anywhere', kind: 'other', title: 'project_status_update', at: t0 + 5400, seq: 32 },
        { t: 'tool.update', id: 't_st', status: 'done', output: '{"ok":true}', at: t0 + 5500, seq: 33 },
        { t: 'text.delta', id: 's5', text: '[NO_REPLY]根\\n', at: t0 + 5600, seq: 34 },
        { t: 'turn.end', turn: 6, reason: 'done', at: t0 + 5700, seq: 35 },

        { t: 'user', id: 'u_after', text: '最新状态怎么样？', at: t0 + 6000, seq: 36 },
        { t: 'turn.start', turn: 7, at: t0 + 6100, seq: 37 },
        { t: 'text.delta', id: 'a_after', text: '都已更新完成。', at: t0 + 6200, seq: 38 },
        { t: 'turn.end', turn: 7, reason: 'done', at: t0 + 6300, seq: 39 },
      ])

      const normalTx = foldEvents([
        { t: 'user', id: 'u_human_1', text: '现在进度如何？', at: t0 + 1000, seq: 8 },
        { t: 'turn.start', turn: 2, at: t0 + 1100, seq: 9 },
        { t: 'text.delta', id: 'asst_real', text: '已撤销 4 条重复任务，保留在跑的 1 条。', at: t0 + 1300, seq: 10 },
        { t: 'text.end', id: 'asst_real', at: t0 + 1350, seq: 11 },
        { t: 'turn.end', turn: 2, reason: 'done', at: t0 + 1400, seq: 12 },
      ])

      const renderTx = (tx: ReturnType<typeof foldEvents>) =>
        renderToStaticMarkup(
          <StoreProvider>
            <I18nProvider lang="zh">
              <OrcaTranscript
                nodes={tx.nodes}
                turns={tx.turns}
                running={false}
                chiefSession={true}
                loading={false}
                empty={null}
                canResult={false}
                onResult={() => {}}
                go={() => {}}
              />
            </I18nProvider>
          </StoreProvider>,
        )

      return {
        silentChecks,
        summaries,
        silentTurnNumbers: [...silentTurnNumbers(silentTx.nodes, silentTx.turns)],
        finalAnswerIds: [...finalAnswerIds(silentTx.nodes, silentTx.turns).values()],
        silentChiefHtml: renderTx(silentTx),
        groupedSilentHtml: renderTx(groupedTx),
        normalChiefHtml: renderTx(normalTx),
      }
    }
  `)

  const out = mod.runChecks()
  assert.deepEqual(out.silentChecks, [true, true, true, true, true, false, false, false])
  assert.equal(out.summaries.batch, '后台协作汇总（共 3 条）')
  assert.equal(out.summaries.escalation, '项目管家上抛 · AnywhereAI：请撤销 4 条重复任务')
  assert.equal(out.summaries.reply, '来自 文献助理：已整理完 5 篇论文')
  assert.equal(out.summaries.dispatch, '转发至 AnywhereAI：核实配额状态')
  assert.equal(out.summaries.utr, '会话汇报 第 105 轮：可以，试试这几种方法')
  assert.equal(out.summaries.stuck, '会话无活动 15 min：AppWorld 洁净重跑 (fork)')
  assert.equal(out.summaries.other, undefined)

  assert.deepEqual(out.silentTurnNumbers, [1])
  assert.deepEqual(out.finalAnswerIds, [], '[NO_REPLY] must never be marked as a visible final answer')

  // Single silent turn folds into Option 1 centered divider with honest action label
  assert.ok(!out.silentChiefHtml.includes('[NO_REPLY]'), 'literal [NO_REPLY] must never leak into chat UI')
  assert.ok(!out.silentChiefHtml.includes('data-turn-closure'), 'silent absorbed turn must not show empty-reply closure warning')
  assert.ok(out.silentChiefHtml.includes('data-silent-run="1"'), 'single silent turn must render centered silent divider')
  assert.ok(out.silentChiefHtml.includes('后台处理'), 'single silent divider must use neutral background label')
  assert.ok(out.silentChiefHtml.includes('撤销了 1 个任务'), 'single silent divider must summarize actual task_cancel action')

  // 5 consecutive mixed silent turns (including 0-step [NO_REPLY]根) collapse into ONE centered divider between normal turns
  assert.ok(!out.groupedSilentHtml.includes('[NO_REPLY]'), 'stray [NO_REPLY]根 must never leak into chat UI')
  assert.ok(out.groupedSilentHtml.includes('data-silent-run="5"'), '5 consecutive silent turns must merge into one run')
  assert.ok(out.groupedSilentHtml.includes('后台处理 5 次'), 'merged silent divider must show run count')
  assert.ok(out.groupedSilentHtml.includes('派发 1 次、改 2 篇文档'), 'merged silent divider must summarize mixed real actions')
  assert.ok(out.groupedSilentHtml.includes('收到，我会后台跟进。') && out.groupedSilentHtml.includes('都已更新完成。'), 'surrounding visible dialogue must remain intact')
  assert.ok(!out.groupedSilentHtml.includes('自动消息'), 'claimed hub rows must stay folded inside the silent divider by default')

  // Normal Chief turn renders visible reply cleanly
  assert.ok(out.normalChiefHtml.includes('已撤销 4 条重复任务，保留在跑的 1 条。'))
})
