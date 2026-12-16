import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(here, '..')
const cacheRoot = join(webDir, 'node_modules', '.cache', 'decision-cards-test')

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
  if (!g.navigator) g.navigator = { language: 'zh-CN', languages: ['zh-CN'] }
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
      external: ['react', 'react-dom', 'react-dom/*', 'lucide-react', 'zustand', 'zod', 'qrcode'],
      logLevel: 'silent',
      jsx: 'automatic',
      define: { 'import.meta.env': '{}' },
      plugins: [
        {
          name: 'stub-web-assets',
          setup(b) {
            b.onResolve({ filter: /\.css$/ }, (args) => ({ path: args.path, namespace: 'empty-css' }))
            b.onLoad({ filter: /.*/, namespace: 'empty-css' }, () => ({ contents: '', loader: 'js' }))
            b.onResolve({ filter: /\.svg\?raw$/ }, (args) => ({ path: args.path, namespace: 'stub-svg' }))
            b.onLoad({ filter: /.*/, namespace: 'stub-svg' }, () => ({
              contents: 'export default "<svg viewBox=\\"0 0 16 16\\"></svg>"',
              loader: 'js',
            }))
            b.onLoad({ filter: /web[\\/]src[\\/]lib[\\/]i18n\.tsx$/ }, (args) => {
              const zh = readFileSync(join(webDir, 'src/i18n/zh/chat.ts'), 'utf8')
              const en = readFileSync(join(webDir, 'src/i18n/en/chat.ts'), 'utf8')
              void zh; void en; void args
              return {
                contents: `
                  import React, { createContext, useContext } from 'react'
                  import zhChat from '../i18n/zh/chat'
                  import zhInbox from '../i18n/zh/inbox'
                  import enChat from '../i18n/en/chat'
                  import enInbox from '../i18n/en/inbox'
                  const dict = { zh: { ...zhChat, ...zhInbox }, en: { ...enChat, ...enInbox } }
                  const Ctx = createContext({ lang: 'zh', t: (k: string) => dict.zh[k] ?? k })
                  export function I18nProvider({ lang = 'zh', children }: { lang?: 'zh' | 'en'; children: React.ReactNode }) {
                    const t = (k: string, params?: Record<string, unknown>) => {
                      let s = dict[lang][k] ?? dict.zh[k] ?? k
                      if (params) for (const [pk, pv] of Object.entries(params)) s = s.split('{' + pk + '}').join(String(pv))
                      return s
                    }
                    return React.createElement(Ctx.Provider, { value: { lang, t } }, children)
                  }
                  export const useT = () => useContext(Ctx).t
                  export const useLang = () => useContext(Ctx).lang
                `,
                loader: 'tsx',
              }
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

test('inbox parseInbox preserves allowOther=true and DecisionPanel renders Other and Decline controls', async () => {
  const mod = await loadInlineTsx<{
    renderInboxQuestion: (allowOther: boolean, withDecline: boolean) => string
    parsedAllowOther: () => { t: boolean | undefined; f: boolean | undefined }
  }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { I18nProvider } from './src/lib/i18n'
    import { parseInbox } from './src/lib/api/inbox'
    import { DecisionPanel } from './src/features/chat/decisionCards'

    export function parsedAllowOther() {
      const items = parseInbox({
        items: [{
          sessionId: 'ses_1',
          requestId: 'req_1',
          kind: 'question',
          askedAt: 1000,
          title: 'few-shot-RL 管家',
          questions: [
            { id: 'q1', text: '这个项目想先从哪儿动?', allowOther: true, options: [{ id: 'a', label: 'A' }] },
            { id: 'q2', text: '严格单选', allowOther: false, options: [{ id: 'b', label: 'B' }] },
          ],
        }],
      })
      return { t: items[0]?.questions?.[0]?.allowOther, f: items[0]?.questions?.[1]?.allowOther }
    }

    export function renderInboxQuestion(allowOther: boolean, withDecline: boolean) {
      const [item] = parseInbox({
        items: [{
          sessionId: 'ses_1',
          requestId: 'req_1',
          kind: 'question',
          askedAt: 1000,
          title: 'few-shot-RL 管家',
          questions: [
            { id: 'q1', text: '这个项目想先从哪儿动?', allowOther, options: [{ id: 'a', label: '先钉框架' }] },
          ],
        }],
      })
      const node = { k: 'question' as const, id: item!.requestId, questions: item!.questions!, at: item!.askedAt, turn: 0 }
      return renderToStaticMarkup(
        <I18nProvider lang="zh">
          <DecisionPanel
            item={{ kind: 'question', id: node.id, at: node.at, node }}
            surface="inbox"
            handlers={{
              answer: () => {},
              ...(withDecline ? { declineQuestion: () => {} } : {}),
            }}
          />
        </I18nProvider>
      )
    }
  `)

  assert.deepEqual(mod.parsedAllowOther(), { t: true, f: false })
  const withOtherAndDecline = mod.renderInboxQuestion(true, true)
  assert.match(withOtherAndDecline, /其他…/, 'inbox question with allowOther=true must render Other row')
  assert.match(withOtherAndDecline, /cx-decision-decline/, 'question card must render Decline button when handler is wired')
  assert.match(withOtherAndDecline, /拒答/)

  const strictNoOther = mod.renderInboxQuestion(false, true)
  assert.doesNotMatch(strictNoOther, /其他…/, 'strict question with allowOther=false must not render Other row')
  assert.match(strictNoOther, /拒答/)

  const noDeclineHandler = mod.renderInboxQuestion(true, false)
  assert.doesNotMatch(noDeclineHandler, /cx-decision-decline/)
})

test('chat collapsed PendingDecisions stays inside .chat-bottom-dock and fade seam stays compact', () => {
  const chatTsx = readFileSync(join(webDir, 'src/pages/chat/index.tsx'), 'utf8')
  const startIdx = chatTsx.indexOf('{pending.length > 0 ? (')
  const endIdx = chatTsx.indexOf(') : (', startIdx)
  const pendingBlock = chatTsx.slice(startIdx, endIdx)
  assert.ok(pendingBlock.includes('<div className="chat-bottom-dock">'), 'pending branch must wrap dock in .chat-bottom-dock')
  assert.ok(
    pendingBlock.indexOf('<div className="chat-bottom-dock">') < pendingBlock.indexOf('<PendingDecisions'),
    'PendingDecisions must mount inside .chat-bottom-dock so the top fade never covers the collapsed bar',
  )

  const css = readFileSync(join(webDir, 'src/features/chat/chat-ext.css'), 'utf8')
  const m = css.match(/\.page\.chat:not\(\.chat-phone\)\s*\.chat-bottom-dock\{([^}]+)\}/)
  assert.ok(m, 'desktop .chat-bottom-dock rule must exist')
  const marginMatch = m[1]!.match(/margin-top:\s*-(\d+)px/)
  const padMatch = m[1]!.match(/padding-top:\s*(\d+)px/)
  assert.ok(marginMatch && padMatch)
  const negMargin = Number(marginMatch[1])
  const padTop = Number(padMatch[1])
  assert.ok(negMargin <= 32, `fade seam negative margin should stay compact (<=32px), got -${negMargin}px`)
  assert.ok(padTop >= negMargin, `padding-top (${padTop}px) should clear the negative margin (${negMargin}px)`)
})

test('question presentation recognizes ask_question and leading (Recommended) option badges', async () => {
  const mod = await loadInlineTsx<{
    isQuestionTool: (name: string) => boolean
    recommendedOption: (label: string) => { label: string; recommended: boolean }
    renderElicitationCard: () => string
  }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { I18nProvider } from './src/lib/i18n'
    import { DecisionPanel } from './src/features/chat/decisionCards'
    export { isQuestionTool, recommendedOption } from './src/features/chat/questionPresentation'
    export function renderElicitationCard() {
      const node = {
        k: 'question' as const,
        id: 'acp-form-test',
        at: 1000,
        turn: 1,
        questions: [
          {
            id: 'q1',
            text: '“全量测试”的任务范围与每题 repeat 次数？',
            allowOther: true,
            options: [
              { id: '1', label: '(Recommended) test_normal + test_challenge × 3' },
              { id: '2', label: '仅 test_normal × 3' },
            ],
          },
          {
            id: 'q2',
            text: '迁移实验目标？',
            multi: true,
            allowOther: true,
            options: [
              { id: '1', label: '(Recommended) 跨家族 Executor' },
              { id: '2', label: '同家族小模型 Executor' },
            ],
          },
        ],
      }
      return renderToStaticMarkup(
        <I18nProvider lang="zh">
          <DecisionPanel
            item={{ kind: 'question', id: node.id, at: node.at, node }}
            surface="chat"
            count={1}
            handlers={{ answer: () => {}, declineQuestion: () => {} }}
          />
        </I18nProvider>
      )
    }
  `)

  assert.equal(mod.isQuestionTool('Run ask_question'), true)
  assert.equal(mod.isQuestionTool('ask_question'), true)
  assert.equal(mod.isQuestionTool('read_file'), false)
  assert.deepEqual(mod.recommendedOption('(Recommended) Apple'), { label: 'Apple', recommended: true })
  assert.deepEqual(mod.recommendedOption('（推荐）全量测试'), { label: '全量测试', recommended: true })
  assert.deepEqual(mod.recommendedOption('Apple (Recommended)'), { label: 'Apple', recommended: true })
  assert.deepEqual(mod.recommendedOption('(Recommended)'), { label: '(Recommended)', recommended: false })

  const html = mod.renderElicitationCard()
  assert.match(html, /test_normal \+ test_challenge × 3/)
  assert.match(html, /仅 test_normal × 3/)
  assert.match(html, /cx-choice-badge[^>]*>推荐</)
  assert.match(html, /其他…/)
  assert.match(html, /1 \/ 2/)
})
