/**
 * End-to-end regression tests for frontend subagent rendering and right-sidebar (Inspector) read-only inspection:
 *  1. `deriveSubagents`, `subagentLaneTranscript` (depth 1 + depth 2 + grandchildren), `subagentToolFallback`,
 *     and `subagentSignalSignature` across Antigravity (`invoke_subagent`), Claude (`Agent`/`Task`), and Codex (`collab.*`/`spawn_agent`).
 *  2. `OrcaToolRun` (`ProcessGroup`, `ToolRow`, `ToolDetails`) rendering for subagent tools:
 *     - Not swallowed into `ToolGroup`
 *     - Always-visible right-sidebar jump button (`orca-sidebar-jump is-visible`) with resolved child ID
 *     - Clean role/prompt display without duplicate target text or false `cx.subcall.none` error
 *  3. `SubagentsTab` read-only detail rendering:
 *     - Live/replayed `agentPath` stream (including depth-2)
 *     - Fallback prompt + result rendering when no `agentPath` stream arrived
 *     - Immediate detail render when `selectedId` is not yet in deferred `store.subagents`
 *  4. Structural guards on `Inspector.tsx` (mount hydration + pending deep-link race), `useInspector.ts` (re-probe after initial `supported:false`), and `chat/index.tsx` (mobile/narrow overlay fallback).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')
const cacheRoot = join(webRoot, 'node_modules', '.cache', 'subagent-inspector-e2e-test')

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
  if (!g.matchMedia) g.matchMedia = () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} })
  if (!g.navigator) g.navigator = { language: 'en-US', languages: ['en-US'] }
  if (!g.window) {
    g.window = {
      localStorage: g.localStorage, matchMedia: g.matchMedia, navigator: g.navigator,
      location: { hash: '', search: '', pathname: '/' },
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
      stdin: { contents, resolveDir: webRoot, loader: 'tsx', sourcefile: 'inline-subagent-e2e.tsx' },
      bundle: true,
      format: 'esm',
      platform: 'node',
      outfile,
      jsx: 'automatic',
      external: ['react', 'react-dom', 'react-dom/*', 'lucide-react', 'zustand', 'zod', 'qrcode', '@tanstack/react-virtual', 'shiki', 'shiki/*', '@shikijs/langs', '@shikijs/langs/*', '@xterm/xterm', '@xterm/addon-fit', 'mermaid'],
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
              const namespaces = ['browser', 'chat', 'common', 'live', 'projects', 'settings', 'todoLaunch', 'workbench']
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

test('inspector model: derives subagents across Antigravity/Claude/Codex, folds depth-2 lanes, and builds tool fallback', async () => {
  const mod = await loadInlineTsx<{
    runModelChecks: () => {
      agyIds: string[]
      agyFallback: Record<string, unknown>
      claudeIds: string[]
      codexIds: string[]
      depth1Text: string[]
      depth1HasNestedAgent: boolean
      depth2Text: string[]
      legacyLaneChild1Len: number
      legacyLaneChild2Len: number
      mixedDerivedIds: string[]
      signalBeforeTurnEnd: string
      signalAfterTurnEnd: string
      signalAfterSpawn: string
    }
  }>(`
    import { deriveSubagents, laneEvents, subagentLaneTranscript, subagentToolFallback, subagentSignalSignature } from './src/features/inspector/model'
    import type { AgentEvent } from './src/lib/agentEvents'

    export function runModelChecks() {
      // 1. Antigravity invoke_subagent with conversationId in output
      const agyEvents: AgentEvent[] = [
        { t: 'turn.start', turn: 1, at: 1 },
        {
          t: 'tool.start',
          callId: 'c_agy',
          name: 'invoke_subagent',
          kind: 'other',
          input: { TypeName: 'research', Role: 'Codebase Researcher', Prompt: 'Inspect Inspector.tsx' },
          at: 2,
        },
        {
          t: 'tool.update',
          callId: 'c_agy',
          status: 'done',
          output: 'Subagent started with conversationId: conv-agy-99',
          at: 3,
        },
      ]
      const agyDerived = deriveSubagents(agyEvents)
      const agyFallback = subagentToolFallback(agyEvents, 'conv-agy-99') as Record<string, unknown>

      // 2. Claude Agent tool call without task.start or agentPath
      const claudeEvents: AgentEvent[] = [
        { t: 'turn.start', turn: 1, at: 1 },
        {
          t: 'tool.start',
          callId: 'tu_claude_1',
          name: 'Agent',
          kind: 'other',
          input: { subagent_type: 'Explore', description: 'Check auth', prompt: 'Inspect auth middleware' },
          at: 2,
        },
        { t: 'tool.update', callId: 'tu_claude_1', status: 'done', output: 'Auth middleware looks solid.', at: 3 },
      ]
      const claudeDerived = deriveSubagents(claudeEvents)

      // 3. Codex collab.spawnAgent whose receivers arrive via tool.update
      const codexEvents: AgentEvent[] = [
        { t: 'turn.start', turn: 1, at: 1 },
        { t: 'tool.start', callId: 'cx_1', name: 'collab.spawnAgent', kind: 'other', input: { prompt: 'Run tests', receivers: [] }, at: 2 },
        { t: 'tool.update', callId: 'cx_1', input: { prompt: 'Run tests', receivers: ['thr_cx_42'] }, status: 'done', at: 3 },
      ]
      const codexDerived = deriveSubagents(codexEvents)

      // 4. Nested depth-2 lane transcript + backward-compatible laneEvents/laneTranscript
      const nestedEvents: AgentEvent[] = [
        { t: 'text.delta', id: 'm1', text: 'Outer work', agentPath: ['child-1'], at: 10 },
        { t: 'text.delta', id: 'm2', text: 'Inner depth-2 work', agentPath: ['child-1', 'child-2'], at: 11 },
      ]
      const legacyLaneChild1 = laneEvents(nestedEvents, 'child-1')
      const legacyLaneChild2 = laneEvents(nestedEvents, 'child-2')
      const depth1Tr = subagentLaneTranscript(nestedEvents, 'child-1')
      const depth2Tr = subagentLaneTranscript(nestedEvents, 'child-2')

      // 4b. Non-agent tasks (shell / workflow) never become derived subagents, and unlinked child lane under parent Task does not duplicate
      const mixedEvents: AgentEvent[] = [
        { t: 'turn.start', turn: 1, at: 1 },
        { t: 'task.start', taskId: 'sh_1', taskType: 'shell', description: 'npm test', background: true, at: 2 },
        { t: 'task.start', taskId: 'wf_1', taskType: 'workflow', childSessionId: 'wf_child', description: 'CI', background: true, at: 3 },
        { t: 'tool.start', callId: 'spawn_top', name: 'Task', kind: 'other', input: { description: 'Review diff' }, at: 4 },
        { t: 'task.start', taskId: 'tk1', taskType: 'agent', description: 'Review diff', toolCallId: 'spawn_top', childSessionId: 'thr_2', at: 5 },
        { t: 'text.delta', id: 'tm1', text: 'reviewing', agentPath: ['thr_2'], at: 6 },
        { t: 'tool.start', callId: 'sub_inner', name: 'Task', kind: 'other', input: { description: 'Deeper' }, agentPath: ['thr_2'], at: 7 },
        { t: 'text.delta', id: 'tm2', text: 'inner work', agentPath: ['thr_2', 'inner'], at: 8 },
      ]
      const mixedDerivedIds = deriveSubagents(mixedEvents).map((e) => e.id)

      // 5. subagentSignalSignature & subagentRefreshSignature: ignore plain turn.end and repeated streaming deltas in seen lane
      const base: AgentEvent[] = [
        { t: 'user', id: 'u1', text: 'hi', at: 1 },
        { t: 'turn.start', turn: 1, at: 2 },
      ]
      const signalBeforeTurnEnd = subagentSignalSignature(base)
      const signalAfterTurnEnd = subagentSignalSignature([...base, { t: 'turn.end', turn: 1, reason: 'done', at: 3 }])
      const withSpawn: AgentEvent[] = [
        ...base,
        { t: 'tool.start', callId: 'c1', name: 'invoke_subagent', kind: 'other', input: { Role: 'Scout', Prompt: 'Go' }, at: 4 },
      ]
      const signalAfterSpawn = subagentSignalSignature(withSpawn)
      const withFirstLaneChunk: AgentEvent[] = [...withSpawn, { t: 'text.delta', id: 'l1', text: 'hello ', agentPath: ['c1'], at: 5 }]
      const withSecondLaneChunk: AgentEvent[] = [...withFirstLaneChunk, { t: 'text.delta', id: 'l1', text: 'world', agentPath: ['c1'], at: 6 }]
      const signalAfterLane1 = subagentSignalSignature(withFirstLaneChunk)
      const signalAfterLane2 = subagentSignalSignature(withSecondLaneChunk)

      // 6. Running foreground task.start resolves running status (not done/inactive), and sibling grandchild spawns stay visible
      const fgRunningEvents: AgentEvent[] = [
        { t: 'turn.start', turn: 1, at: 1 },
        { t: 'tool.start', callId: 'fg_call', name: 'Agent', kind: 'other', input: { description: 'Live fg' }, at: 2 },
        { t: 'task.start', taskId: 'fg_task', taskType: 'agent', toolCallId: 'fg_call', childSessionId: 'fg_call', description: 'Live fg', background: false, at: 3 },
      ]
      const fgDerived = deriveSubagents(fgRunningEvents)
      const fgFallback = subagentToolFallback(fgRunningEvents, 'fg_call')

      const siblingGrandEvents: AgentEvent[] = [
        { t: 'turn.start', turn: 1, at: 1 },
        { t: 'text.delta', id: 'p1', text: 'Parent', agentPath: ['c_parent'], at: 2 },
        { t: 'tool.start', callId: 'c_parent#g1_call', name: 'Task', kind: 'other', input: { description: 'Grand 1' }, agentPath: ['c_parent'], at: 3 },
        { t: 'text.delta', id: 'g1m', text: 'G1 running', agentPath: ['c_parent', 'g1_lane'], at: 4 },
        { t: 'tool.start', callId: 'c_parent#g2_call', name: 'Task', kind: 'other', input: { description: 'Grand 2' }, agentPath: ['c_parent'], at: 5 },
      ]
      const siblingGrandIds = deriveSubagents(siblingGrandEvents).map((e) => e.id)

      return {
        agyIds: agyDerived.map((e) => e.id),
        agyFallback,
        claudeIds: claudeDerived.map((e) => e.id),
        codexIds: codexDerived.map((e) => e.id),
        depth1Text: depth1Tr.nodes.filter((n) => n.k === 'assistant').map((n) => n.text),
        depth1HasNestedAgent: depth1Tr.nodes.some((n) => n.k === 'agent'),
        depth2Text: depth2Tr.nodes.filter((n) => n.k === 'assistant').map((n) => n.text),
        legacyLaneChild1Len: legacyLaneChild1.length,
        legacyLaneChild2Len: legacyLaneChild2.length,
        mixedDerivedIds,
        signalBeforeTurnEnd,
        signalAfterTurnEnd,
        signalAfterSpawn,
        signalAfterLane1,
        signalAfterLane2,
        fgDerivedStatus: fgDerived.find((e) => e.id === 'fg_call')?.status,
        fgFallbackStatus: fgFallback.status,
        siblingGrandIds,
      }
    }
  `)

  const res = mod.runModelChecks()
  assert.deepEqual(res.agyIds, ['conv-agy-99'])
  assert.equal(res.agyFallback.role, 'Codebase Researcher')
  assert.equal(res.agyFallback.prompt, 'Inspect Inspector.tsx')
  assert.equal(res.agyFallback.output, undefined, 'trivial launch payload is not treated as final output')
  assert.deepEqual(res.claudeIds, ['tu_claude_1'])
  assert.deepEqual(res.codexIds, ['thr_cx_42'])
  assert.deepEqual(res.depth1Text, ['Outer work'])
  assert.equal(res.depth1HasNestedAgent, true, 'parent detail preserves nested grandchild agent card')
  assert.deepEqual(res.depth2Text, ['Inner depth-2 work'], 'depth-2 subagent detail renders its own transcript')
  assert.equal(res.legacyLaneChild1Len, 1, 'legacy laneEvents remains backward compatible for depth-1')
  assert.equal(res.legacyLaneChild2Len, 0, 'legacy laneEvents remains backward compatible for depth-2')
  assert.deepEqual(res.mixedDerivedIds, ['thr_2', 'inner'], 'non-agent tasks excluded and linked/nested Task calls do not duplicate')
  assert.equal(res.signalBeforeTurnEnd, res.signalAfterTurnEnd, 'plain turn.end does not trigger unsupported re-probe')
  assert.notEqual(res.signalBeforeTurnEnd, res.signalAfterSpawn, 'new subagent spawn DOES trigger re-probe')
  assert.notEqual(res.signalAfterSpawn, res.signalAfterLane1, 'first appearance of a child lane advances signal once')
  assert.equal(res.signalAfterLane1, res.signalAfterLane2, 'subsequent streaming text.delta chunks on seen lane do NOT flood /subagents polls')
  assert.equal(res.fgDerivedStatus, 'running', 'running foreground task.start stays running in deriveSubagents')
  assert.equal(res.fgFallbackStatus, 'running', 'running foreground task.start stays running in subagentToolFallback')
  assert.deepEqual(res.siblingGrandIds, ['c_parent', 'g1_lane', 'c_parent#g2_call'], 'second sibling grandchild spawn is not suppressed when first is unlinked')
})

test('OrcaToolRun & SubagentsTab: subagent tools stay standalone with visible sidebar jump buttons and read-only detail renders fallback + depth-2', async () => {
  const mod = await loadInlineTsx<{
    renderAll: () => {
      processHtml: string
      detailAgyHtml: string
      subTabFallbackHtml: string
      subTabDepth2Html: string
    }
  }>(`
    import { renderToStaticMarkup } from 'react-dom/server'
    import { I18nProvider } from './src/lib/i18n'
    import { StoreProvider } from './src/lib/store'
    import { ProcessGroup, SubagentNames, SubagentToolLinks, ToolDetails } from './src/features/orca-chat/OrcaToolRun'
    import { SubagentsTab } from './src/features/inspector/SubagentsTab'
    import type { AgentEvent, ToolNode } from './src/lib/agentEvents'
    import type { InspectorStore } from './src/features/inspector/useInspector'

    function wrap(el: any) {
      return (
        <I18nProvider>
          <StoreProvider>{el}</StoreProvider>
        </I18nProvider>
      )
    }

    export function renderAll() {
      const readTool: ToolNode = { k: 'tool', id: 't_read', name: 'Read', kind: 'read', input: { file_path: 'a.ts' }, status: 'done', at: 1, turn: 1 }
      const agySubTool: ToolNode = {
        k: 'tool',
        id: 't_agy',
        name: 'invoke_subagent',
        kind: 'other',
        input: { TypeName: 'research', Role: 'Codebase Researcher', Prompt: 'Audit inspector' },
        output: 'Subagent started with conversationId: conv-agy-7',
        status: 'done',
        at: 2,
        turn: 1,
      }
      const claudeSubTool: ToolNode = {
        k: 'tool',
        id: 't_claude',
        name: 'Agent',
        kind: 'other',
        input: { subagent_type: 'Explore', prompt: 'Check routes' },
        output: 'Routes verified.',
        status: 'done',
        at: 3,
        turn: 1,
      }

      const processHtml = renderToStaticMarkup(wrap(
        <SubagentNames.Provider value={new Map([['conv-agy-7', 'Codebase Researcher']])}>
          <SubagentToolLinks.Provider value={new Map([['t_agy', 'conv-agy-7']])}>
            <ProcessGroup nodes={[readTool, agySubTool, claudeSubTool]} live={false} onOpenSubagent={() => {}} />
          </SubagentToolLinks.Provider>
        </SubagentNames.Provider>
      ))

      const detailAgyHtml = renderToStaticMarkup(wrap(
        <SubagentNames.Provider value={new Map([['conv-agy-7', 'Codebase Researcher']])}>
          <SubagentToolLinks.Provider value={new Map([['t_agy', 'conv-agy-7']])}>
            <ToolDetails n={agySubTool} onOpenSubagent={() => {}} />
          </SubagentToolLinks.Provider>
        </SubagentNames.Provider>
      ))

      const fallbackEvents: AgentEvent[] = [
        {
          t: 'tool.start',
          callId: 't_claude',
          name: 'Agent',
          kind: 'other',
          input: { subagent_type: 'Explore', prompt: 'Check routes' },
          at: 10,
        },
        { t: 'tool.update', callId: 't_claude', status: 'done', output: 'Routes verified cleanly.', at: 20 },
      ]
      // Note: store.subagents is intentionally empty (simulating deferred value lag!) while selectedId is set
      const fakeStore = {
        selectedId: 't_claude',
        subagents: [],
        supported: false,
        loading: false,
        error: null,
        selectSubagent: () => {},
        openSubagent: () => {},
        openFile: () => {},
        openDiff: () => {},
        openTerminal: () => {},
        openUrl: () => {},
        refresh: async () => {},
      } as unknown as InspectorStore

      const subTabFallbackHtml = renderToStaticMarkup(wrap(
        <SubagentsTab store={fakeStore} sessionId="ses_1" events={fallbackEvents} go={() => {}} />
      ))

      const depth2Events: AgentEvent[] = [
        { t: 'text.delta', id: 'm1', text: 'Outer step', agentPath: ['c1'], at: 10 },
        { t: 'text.delta', id: 'm2', text: 'Deep leaf output', agentPath: ['c1', 'c2'], at: 11 },
      ]
      const depth2Store = {
        ...fakeStore,
        selectedId: 'c2',
        supported: true,
        subagents: [
          { id: 'c1', name: 'Parent Child', mode: 'one-shot', activity: 'inactive', status: 'inactive', depth: 1, hasChildren: true },
          { id: 'c2', name: 'Grandchild', mode: 'one-shot', activity: 'inactive', status: 'inactive', parentId: 'c1', depth: 2, hasChildren: false },
        ],
      } as unknown as InspectorStore

      const subTabDepth2Html = renderToStaticMarkup(wrap(
        <SubagentsTab store={depth2Store} sessionId="ses_1" events={depth2Events} go={() => {}} />
      ))

      // manage_subagents list JSON output renders output instead of false "no child session"
      const listToolNode: ToolNode = {
        k: 'tool',
        id: 't_list_1',
        name: 'manage_subagents',
        kind: 'other',
        status: 'done',
        input: { Action: 'list' },
        output: '{"subagents":[]}',
        at: 20,
      }
      const listDetailHtml = renderToStaticMarkup(wrap(
        <ToolDetails n={listToolNode} onOpenSubagent={() => {}} />
      ))

      // Parallel same-role workflow (2 AgentGroupNodes + 3rd failed/unrepresented spawn) keeps each card distinct & preserves 3rd spawn
      const parallelProcNodes: ProcNode[] = [
        { k: 'tool', id: 'sp_1', name: 'Agent', kind: 'other', status: 'done', input: { subagent_type: 'Explore', description: 'Same role' }, at: 30 },
        { k: 'agent', id: 'agent:sp_1', path: ['sp_1'], name: 'Same role', status: 'running', at: 31, parentCallId: 'sp_1', nodes: [], toolCount: 0 },
        { k: 'tool', id: 'sp_2', name: 'Agent', kind: 'other', status: 'done', input: { subagent_type: 'Explore', description: 'Same role' }, at: 32 },
        { k: 'agent', id: 'agent:sp_2', path: ['sp_2'], name: 'Same role', status: 'running', at: 33, parentCallId: 'sp_2', nodes: [], toolCount: 0 },
        { k: 'tool', id: 'sp_3_failed', name: 'Agent', kind: 'other', status: 'failed', input: { subagent_type: 'Explore', description: 'Third failed' }, output: 'quota exceeded', at: 34 },
      ]
      const parallelWorkflowHtml = renderToStaticMarkup(wrap(
        <ProcessGroup nodes={parallelProcNodes} onOpenSubagent={() => {}} />
      ))

      return { processHtml, detailAgyHtml, subTabFallbackHtml, subTabDepth2Html, listDetailHtml, parallelWorkflowHtml }
    }
  `)

  const { processHtml, detailAgyHtml, subTabFallbackHtml, subTabDepth2Html, listDetailHtml, parallelWorkflowHtml } = mod.renderAll()
  // Visible sidebar jump buttons rendered directly on subagent tool rows
  assert.match(processHtml, /data-testid="tool-subagent-open-sidebar"[^>]*data-subagent-id="conv-agy-7"/)
  assert.match(processHtml, /data-testid="tool-subagent-open-sidebar"[^>]*data-subagent-id="t_claude"/)
  assert.match(processHtml, /orca-sidebar-jump is-visible/)
  // ToolDetails renders clickable child button and never false "no child session" warning
  assert.match(detailAgyHtml, /data-testid="tool-subagent-detail-open"[^>]*data-subagent-id="conv-agy-7"/)
  assert.doesNotMatch(detailAgyHtml, /reported no child session|报告任何子会话/)
  // manage_subagents(list) JSON output shown cleanly without false "no child session" note
  assert.match(listDetailHtml, /subagents/)
  assert.doesNotMatch(listDetailHtml, /reported no child session|报告任何子会话/)
  // Parallel same-role workflow keeps distinct IDs per AgentRow AND preserves the unrepresented 3rd failed spawn
  assert.match(parallelWorkflowHtml, /data-testid="agent-open-sidebar"[^>]*data-subagent-id="sp_1"/)
  assert.match(parallelWorkflowHtml, /data-testid="agent-open-sidebar"[^>]*data-subagent-id="sp_2"/)
  assert.match(parallelWorkflowHtml, /data-testid="tool-subagent-open-sidebar"[^>]*data-subagent-id="sp_3_failed"/)
  // SubagentsTab immediately shows detail view with brief + read-only fallback output even when store.subagents lags
  assert.match(subTabFallbackHtml, /data-testid="inspector-subagent-detail"[^>]*data-subagent-id="t_claude"/)
  assert.match(subTabFallbackHtml, /Check routes/)
  assert.match(subTabFallbackHtml, /Routes verified cleanly\./)
  assert.match(subTabFallbackHtml, /orca-sub-readonly/)
  // Depth-2 subagent detail shows its own transcript and breadcrumb to parent
  assert.match(subTabDepth2Html, /data-testid="inspector-subagent-detail"[^>]*data-subagent-id="c2"/)
  assert.match(subTabDepth2Html, /Parent Child/)
  assert.match(subTabDepth2Html, /Deep leaf output/)
})

test('Inspector, useInspector, SubagentsTab, and chat/index.tsx preserve deep-link, 404/501 latch, session scope isolation, and mobile overlay invariants', () => {
  const inspectorSrc = readFileSync(join(webRoot, 'src/features/inspector/Inspector.tsx'), 'utf8')
  const useInspectorSrc = readFileSync(join(webRoot, 'src/features/inspector/useInspector.ts'), 'utf8')
  const subagentsTabSrc = readFileSync(join(webRoot, 'src/features/inspector/SubagentsTab.tsx'), 'utf8')
  const chatSrc = readFileSync(join(webRoot, 'src/pages/chat/index.tsx'), 'utf8')

  assert.match(inspectorSrc, /store\.tab === 'subagents' && store\.subagentReq && allowedTabs\.includes\('subagents'\)/, 'hydrateSessionWorkspace honors pending subagentReq')
  assert.match(inspectorSrc, /hasPendingDeepLink/, 'store.tab sync effect does not stomp unconsumed deep-link requests')
  assert.match(useInspectorSrc, /if \(supportedRef\.current === false && !newSubagentActivity\) return/, 'useInspector re-probes /subagents when genuine subagent activity arrives')
  assert.match(useInspectorSrc, /endpointUnsupportedRef\.current = true/, '404/501 latches endpointUnsupportedRef to prevent infinite re-polling')
  assert.match(useInspectorSrc, /subagentReqBox && subagentReqBox\.scope === fileCacheKey/, 'deep-link requests are scoped per session to prevent cross-session tab pollution')
  assert.match(useInspectorSrc, /panelStateBox\.scope === panelScope/, 'panelState resolves synchronously per session scope on Render 1')
  assert.match(subagentsTabSrc, /<SubagentComposer key=\{`\$\{sessionId\}\\u0000\$\{entry\.id\}`\}/, 'SubagentComposer key includes sessionId to prevent cross-session draft state bleed')
  assert.match(chatSrc, /onOpenSubagent=\{handleOpenChatSubagent\}/, 'Chat transcript routes subagent clicks through handleOpenChatSubagent')
  assert.match(chatSrc, /data-testid="chat-mobile-subagent-preview"/, 'Mobile/narrow viewports provide read-only SubagentsTab overlay fallback')
  assert.match(chatSrc, /setModalSubagentOpen\(false\); handleOpenChatFile\(req\)/, 'Mobile subagent overlay hands off file clicks cleanly')
})
