/**
 * Adversarial regression tests for Area 1:
 * Draft Session, QueueDock, Steer, atomic draft restoration, and True Fork UI.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webRoot = resolve(here, '..')
const cacheRoot = join(webRoot, 'node_modules', '.cache', 'qa-workbench-chat-test')

async function loadBundledTs<T = Record<string, unknown>>(rel: string): Promise<T> {
  const out = await build({
    entryPoints: [resolve(here, rel)],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    loader: { '.md': 'text', '.css': 'empty' },
    define: { 'import.meta.env': '{}' },
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<T>
}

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
    }
  }
  if (!g.document) g.document = { body: {}, activeElement: null, visibilityState: 'visible', addEventListener: () => {}, removeEventListener: () => {}, querySelector: () => null }
  mkdirSync(cacheRoot, { recursive: true })
  const dir = mkdtempSync(join(cacheRoot, 'run-'))
  const outfile = join(dir, 'bundle.mjs')
  try {
    await build({
      stdin: { contents, resolveDir: webRoot, loader: 'tsx', sourcefile: 'inline-qa-chat.tsx' },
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

test('restoreDraftInRecord atomically restores failed/rejected send text & attachments only when latest draft is empty', async () => {
  const runs = await loadBundledTs<typeof import('../src/features/chat/useChatRuns.ts') & {
    restoreDraftInRecord?: (
      drafts: Record<string, { text: string; attachments: unknown[] }>,
      sid: string,
      fallback: { text: string; attachments: unknown[] },
    ) => Record<string, { text: string; attachments: unknown[] }>
  }>('../src/features/chat/useChatRuns.ts')

  assert.equal(typeof runs.restoreDraftInRecord, 'function', 'restoreDraftInRecord must be exported from useChatRuns.ts')

  const att = { id: 'att_1', name: 'spec.png', kind: 'image', mediaType: 'image/png', size: 1024, ref: 'ref_1' }
  // 1. Empty draft (post-clear) restores both text and attachments
  const restored = runs.restoreDraftInRecord!({ ses_1: { text: '', attachments: [] } }, 'ses_1', {
    text: 'retry me',
    attachments: [att],
  })
  assert.deepEqual(restored.ses_1, { text: 'retry me', attachments: [att] })

  // 2. Missing session key also restores cleanly (pure-attachment send supported)
  const pureAtt = runs.restoreDraftInRecord!({}, 'ses_2', { text: '', attachments: [att] })
  assert.deepEqual(pureAtt.ses_2, { text: '', attachments: [att] })

  // 3. Non-empty newer user draft is NEVER clobbered
  const existing = { ses_1: { text: 'new typing', attachments: [] } }
  const kept = runs.restoreDraftInRecord!(existing, 'ses_1', { text: 'old failed', attachments: [att] })
  assert.strictEqual(kept, existing)

  // 4. Non-empty newer attachment draft is NEVER clobbered
  const existingAtt = { ses_1: { text: '', attachments: [{ id: 'att_new' }] } }
  const keptAtt = runs.restoreDraftInRecord!(existingAtt, 'ses_1', { text: 'old failed', attachments: [] })
  assert.strictEqual(keptAtt, existingAtt)

  // 5. Empty fallback is a no-op
  const emptyBase = { ses_1: { text: '', attachments: [] } }
  assert.strictEqual(runs.restoreDraftInRecord!(emptyBase, 'ses_1', { text: '   ', attachments: [] }), emptyBase)
})

test('AssistantMsg hides fork button on in-progress/monitoring turns while keeping fork enabled on completed turns', async () => {
  const mod = await loadInlineTsx<{
    canForkAssistantMessage?: (opts: { chiefSession: boolean; hasHandler: boolean; turnMeta?: { endedAt?: number } }) => boolean
    renderPair: () => { completedHtml: string; activeHtml: string; chiefHtml: string }
  }>(`
    import { renderToStaticMarkup } from 'react-dom/server'
    import { I18nProvider } from './src/lib/i18n'
    import { StoreProvider } from './src/lib/store'
    import * as RowMod from './src/features/orca-chat/OrcaMessageRow'
    import type { AssistantNode } from './src/lib/agentEvents'

    export const canForkAssistantMessage = (RowMod as Record<string, unknown>).canForkAssistantMessage

    const msg1: AssistantNode = { k: 'assistant', id: 'm1', text: 'Turn 1 complete', at: 1000, streaming: false, turn: 1 }
    const msg2: AssistantNode = { k: 'assistant', id: 'm2', text: 'Turn 2 intermediate update', at: 2000, streaming: false, turn: 2 }
    const noop = () => {}

    export function renderPair() {
      const completedHtml = renderToStaticMarkup(
        <I18nProvider lang="en">
          <StoreProvider>
            <RowMod.AssistantMsg
              n={msg1}
              chiefSession={false}
              canResult={false}
              onResult={noop}
              onForkMessage={noop}
              go={noop as never}
              tail={true}
              turnMeta={{ startedAt: 900, endedAt: 1500, status: 'completed' }}
            />
          </StoreProvider>
        </I18nProvider>
      )
      const activeHtml = renderToStaticMarkup(
        <I18nProvider lang="en">
          <StoreProvider>
            <RowMod.AssistantMsg
              n={msg2}
              chiefSession={false}
              canResult={false}
              onResult={noop}
              onForkMessage={noop}
              go={noop as never}
              tail={true}
              turnMeta={{ startedAt: 1900, status: 'running' }}
            />
          </StoreProvider>
        </I18nProvider>
      )
      const chiefHtml = renderToStaticMarkup(
        <I18nProvider lang="en">
          <StoreProvider>
            <RowMod.AssistantMsg
              n={msg1}
              chiefSession={true}
              canResult={false}
              onResult={noop}
              onForkMessage={noop}
              go={noop as never}
              tail={true}
              turnMeta={{ startedAt: 900, endedAt: 1500, status: 'completed' }}
            />
          </StoreProvider>
        </I18nProvider>
      )
      return { completedHtml, activeHtml, chiefHtml }
    }
  `)

  assert.equal(typeof mod.canForkAssistantMessage, 'function', 'canForkAssistantMessage helper must be exported')
  assert.equal(mod.canForkAssistantMessage!({ chiefSession: false, hasHandler: true, turnMeta: { endedAt: 1500 } }), true)
  assert.equal(mod.canForkAssistantMessage!({ chiefSession: false, hasHandler: true, turnMeta: {} }), false)
  assert.equal(mod.canForkAssistantMessage!({ chiefSession: false, hasHandler: true, turnMeta: undefined }), true)
  assert.equal(mod.canForkAssistantMessage!({ chiefSession: true, hasHandler: true, turnMeta: { endedAt: 1500 } }), false)

  const { completedHtml, activeHtml, chiefHtml } = mod.renderPair()
  assert.match(completedHtml, /aa-icon-fork/, 'completed turn keeps Fork action even if a later turn is running')
  assert.doesNotMatch(activeHtml, /aa-icon-fork/, 'unclosed/active turn must not expose mid-turn Fork action')
  assert.doesNotMatch(chiefHtml, /aa-icon-fork/, 'chief session hides Fork action')
})

test('Chat page handles draft first-message rejection, project-scoped draftRetry, busy queue restore, and fork guards', () => {
  const chatSrc = readFileSync(new URL('../src/pages/chat/index.tsx', import.meta.url), 'utf8')
  const docksSrc = readFileSync(new URL('../src/features/chat/docks.tsx', import.meta.url), 'utf8')

  // 1. startFromDraft handles `{ landed: 'rejected' }` on first message delivery
  assert.match(chatSrc, /startFromDraft[\s\S]*?landed === 'rejected'/, 'startFromDraft must check res.landed === "rejected"')

  // 2. draftRetry stores and matches projectId so retries never leak across projects
  assert.match(chatSrc, /draftRetry\?\.agentId === draftAgent\.id && \(draftRetry\.projectId \?\? undefined\) === \(draftLockedProject\?\.id \?\? undefined\)/, 'retryForDraft must match both agentId and projectId')

  // 3. Conversation.send restores draft even when effectiveWhen === "after_turn" fails/rejects
  assert.doesNotMatch(chatSrc, /const restoreDraftOnFail = \(\) => \{\s*if \(effectiveWhen === 'after_turn'\) return/, 'busy queue send failure must NOT skip draft restoration')
  assert.match(chatSrc, /runs\.restoreDraftIfEmpty\(/, 'Conversation.send / startFromDraft must use atomic restoreDraftIfEmpty')

  // 4. forkSession has in-flight lock and guards integer upToAt + upToSeq + refresh failure resilience
  assert.match(chatSrc, /forkingRef/, 'forkSession must guard against double-click duplicate forks')
  assert.match(chatSrc, /Math\.trunc\(upToAt\)/, 'forkSession must truncate upToAt to an integer')
  assert.match(chatSrc, /safeUpToSeq/, 'forkSession must forward exact upToSeq for middle-node fork')

  // 5. QueueDock guards IME keyCode === 229 and prevents double-commit / cancel-then-blur commit
  assert.match(docksSrc, /e\.keyCode === 229/, 'QueueDock must guard WebKit/Safari IME keyCode === 229')
  assert.match(docksSrc, /onMouseDown=\{\(e\) => e\.preventDefault\(\)\}/, 'QueueDock remove/interrupt actions prevent blur-commit race while editing')
})

test('TranscriptFolder tracks turn endedSeq and AssistantMsg fork button sends the selected historical turn boundary (not latest)', async () => {
  const mod = await loadInlineTsx<{
    fold: () => {
      turn1At: number
      turn1EndedAt: number | undefined
      turn1EndedSeq: number | undefined
      turn2EndedAt: number | undefined
      turn2EndedSeq: number | undefined
    }
  }>(`
    import { foldEvents } from './src/lib/agentEvents'

    export function fold() {
      const tr = foldEvents([
        { t: 'user', id: 'u1', text: 'first', at: 1000, seq: 1 },
        { t: 'turn.start', turn: 1, at: 1000, seq: 2 },
        { t: 'text.delta', id: 'm1', text: 'reply 1', at: 1000, seq: 3 },
        { t: 'turn.end', turn: 1, reason: 'done', at: 1000, seq: 4 },
        { t: 'user', id: 'u2', text: 'second', at: 1000, seq: 5 },
        { t: 'turn.start', turn: 2, at: 1000, seq: 6 },
        { t: 'text.delta', id: 'm2', text: 'reply 2', at: 2000, seq: 7 },
        { t: 'turn.end', turn: 2, reason: 'done', at: 2000, seq: 8 },
      ])
      const a1 = tr.nodes.find((n) => n.k === 'assistant' && n.text === 'reply 1')
      return {
        turn1At: a1 && a1.k === 'assistant' ? a1.at : -1,
        turn1EndedAt: tr.turns[1]?.endedAt,
        turn1EndedSeq: tr.turns[1]?.endedSeq,
        turn2EndedAt: tr.turns[2]?.endedAt,
        turn2EndedSeq: tr.turns[2]?.endedSeq,
      }
    }
  `)
  const res = mod.fold()
  const rowSrc = readFileSync(new URL('../src/features/orca-chat/OrcaMessageRow.tsx', import.meta.url), 'utf8')
  assert.equal(res.turn1At, 1000)
  assert.equal(res.turn1EndedAt, 1000)
  assert.equal(res.turn1EndedSeq, 4, 'Turn 1 must carry its exact durable turn_ended seq (4), distinct from Turn 2 (8)')
  assert.equal(res.turn2EndedAt, 2000)
  assert.equal(res.turn2EndedSeq, 8)
  assert.equal(
    rowSrc.includes('onForkMessage!(turnMeta?.endedAt ?? n.at, turnMeta?.endedSeq ?? n.seq)'),
    true,
    'AssistantMsg fork button must pass selected turn endedAt and endedSeq',
  )
})

test('QueueDock commits edited text on steer, uses Save button while editing, and sessionStore optimistic queue handles stale echoes and rollbacks', async () => {
  const docksSrc = readFileSync(new URL('../src/features/chat/docks.tsx', import.meta.url), 'utf8')
  const useLiveSrc = readFileSync(new URL('../src/features/live/useLive.ts', import.meta.url), 'utf8')
  const chatSrc = readFileSync(new URL('../src/pages/chat/index.tsx', import.meta.url), 'utf8')

  // 1. Clicking interrupt (→) while editing must pass edited text atomically to onSteer(q.id, next) rather than discarding it
  assert.match(docksSrc, /if \(next && next !== baseline\)\s*\{\s*onSteer\(q\.id, next\)/, 'QueueDock must commit edited text atomically into onSteer')
  assert.match(docksSrc, /<textarea[\s\S]*?cx-queue-edit/, 'QueueDock must use textarea so multiline queued messages preserve newlines on edit')
  assert.match(docksSrc, /data-queue-action="save"/, 'QueueDock must render an explicit Save button while editing')
  assert.match(docksSrc, /q\.fullText \?\? q\.text/, 'QueueDock must edit fullText instead of truncated preview')
  assert.match(useLiveSrc, /const pendingQueueEdits = new Map/, 'useLive must track in-flight queue edits at module level across session switches')
  assert.match(useLiveSrc, /const queueControlLanes = new Map/, 'useLive must serialize per-session queue mutations at module level')
  assert.match(chatSrc, /patchCachedSessionMeta\(hk, r\.session/, 'forkSession must patch session list cache and navigate immediately')

  // 2. Exercise composable storeOptimisticQueue overlays + storeSetQueue + truncated item edit guard
  const mod = await loadInlineTsx<{
    run: () => {
      afterOptimistic: string | undefined
      afterStaleEcho: string | undefined
      afterNewServerRev: string | undefined
      afterRollbackIgnoredWhenSuperseded: string | undefined
      afterRollbackOnSameRev: string | undefined
      afterSequentialFirstCommit: string | undefined
      afterOverlappingSendsFirstCommit: string[]
      afterFreshSessionRev0Snapshot: string[]
      afterCommitSameRevPrompt: number
      truncatedEditable: boolean
    }
  }>(`
    import { storeGet, storeOptimisticQueue, storeSetQueue } from './src/features/live/sessionStore'
    import { isQueuedItemEditable } from './src/features/chat/docks'

    export function run() {
      const hub = 'http://hub.local'
      const sid = 'ses_opt_queue_1'
      const itemA = { inputId: 'u1', status: 'queued' as const, position: 0, preview: 'old text' }
      storeSetQueue(hub, sid, { sessionId: sid, revision: 10, items: [itemA] })

      // Optimistic edit survives stale rev=10 echo; when rev=11 changes u1 to a different server text, server wins
      const h1 = storeOptimisticQueue(hub, sid, (items, ctx) => {
        if (ctx.serverRev > 10 && ctx.serverItems.find((x) => x.inputId === 'u1')?.preview !== 'old text') return items
        return items.map((x) => (x.inputId === 'u1' ? { ...x, preview: 'new text' } : x))
      })
      const afterOptimistic = storeGet(hub, sid)?.queue?.items[0]?.preview
      storeSetQueue(hub, sid, { sessionId: sid, revision: 10, items: [itemA] })
      const afterStaleEcho = storeGet(hub, sid)?.queue?.items[0]?.preview
      storeSetQueue(hub, sid, { sessionId: sid, revision: 11, items: [{ ...itemA, preview: 'server confirmed' }] })
      const afterNewServerRev = storeGet(hub, sid)?.queue?.items[0]?.preview
      h1.rollback()
      const afterRollbackIgnoredWhenSuperseded = storeGet(hub, sid)?.queue?.items[0]?.preview

      // Double overlapping failed edits: both roll back cleanly to exact server item ('server confirmed')
      const h2a = storeOptimisticQueue(hub, sid, (items) => items.map((x) => (x.inputId === 'u1' ? { ...x, preview: 'failed edit 1' } : x)))
      const h2b = storeOptimisticQueue(hub, sid, (items) => items.map((x) => (x.inputId === 'u1' ? { ...x, preview: 'failed edit 2' } : x)))
      h2a.rollback()
      h2b.rollback()
      const afterRollbackOnSameRev = storeGet(hub, sid)?.queue?.items[0]?.preview

      // Sequential overlapping edits (edit1 commits rev=12 'v1' while edit2 'v2' is still queued): UI must stay 'v2' without snapping back to 'v1'
      const hSeq1 = storeOptimisticQueue(hub, sid, (items) => items.map((x) => (x.inputId === 'u1' ? { ...x, preview: 'v1' } : x)))
      const hSeq2 = storeOptimisticQueue(hub, sid, (items) => items.map((x) => (x.inputId === 'u1' ? { ...x, preview: 'v2' } : x)))
      hSeq1.commit({ sessionId: sid, revision: 12, items: [{ ...itemA, preview: 'v1' }] })
      const afterSequentialFirstCommit = storeGet(hub, sid)?.queue?.items[0]?.preview
      hSeq2.commit({ sessionId: sid, revision: 13, items: [{ ...itemA, preview: 'v2' }] })

      // Overlapping queued sends A and B: when A commits with rev=14 ([u1, sA]), B stays visible without flicker
      const sA = { inputId: 'sA', status: 'queued' as const, position: 1, preview: 'send A' }
      const sB = { inputId: 'sB', status: 'queued' as const, position: 2, preview: 'send B' }
      const hSendA = storeOptimisticQueue(hub, sid, (items) => (items.some((x) => x.inputId === 'sA') ? items : [...items, sA]))
      const hSendB = storeOptimisticQueue(hub, sid, (items) => (items.some((x) => x.inputId === 'sB') ? items : [...items, sB]))
      hSendA.commit({ sessionId: sid, revision: 14, items: [{ ...itemA, preview: 'v2' }, sA] })
      const afterOverlappingSendsFirstCommit = (storeGet(hub, sid)?.queue?.items ?? []).map((x) => x.inputId)
      hSendB.commit({ sessionId: sid, revision: 15, items: [{ ...itemA, preview: 'v2' }, sA, sB] })

      // Fresh session (serverQueue === null): initial rev=0 empty snapshot must NOT wipe in-flight optimistic send
      const sidFresh = 'ses_opt_queue_fresh'
      const hFresh = storeOptimisticQueue(hub, sidFresh, (items) => (items.some((x) => x.inputId === 'f1') ? items : [...items, { inputId: 'f1', status: 'queued' as const, position: 0, preview: 'first queued' }]))
      storeSetQueue(hub, sidFresh, { sessionId: sidFresh, revision: 0, items: [] })
      const afterFreshSessionRev0Snapshot = (storeGet(hub, sidFresh)?.queue?.items ?? []).map((x) => x.inputId)
      hFresh.rollback()

      // Commit/rollback when server returns empty queue at same rev=0 (e.g. after_turn ran immediately as prompt)
      const sid2 = 'ses_opt_queue_2'
      storeSetQueue(hub, sid2, { sessionId: sid2, revision: 0, items: [] })
      const h3 = storeOptimisticQueue(hub, sid2, (items) => [...items, { inputId: 'u2', status: 'queued' as const, position: 0, preview: 'queued?' }])
      h3.rollback()
      storeSetQueue(hub, sid2, { sessionId: sid2, revision: 0, items: [] })
      const afterCommitSameRevPrompt = storeGet(hub, sid2)?.queue?.items.length ?? -1

      const truncatedEditable = isQueuedItemEditable({ origin: { kind: 'user' }, cancellable: true, textTruncated: true })

      return {
        afterOptimistic,
        afterStaleEcho,
        afterNewServerRev,
        afterRollbackOnSameRev,
        afterRollbackIgnoredWhenSuperseded,
        afterSequentialFirstCommit,
        afterOverlappingSendsFirstCommit,
        afterFreshSessionRev0Snapshot,
        afterCommitSameRevPrompt,
        truncatedEditable,
      }
    }
  `)
  const res = mod.run()
  assert.equal(res.afterOptimistic, 'new text')
  assert.equal(res.afterStaleEcho, 'new text', 'stale SSE echo at baseRev must NOT clobber active optimistic edit')
  assert.equal(res.afterNewServerRev, 'server confirmed', 'newer server revision with distinct text must supersede optimistic edit')
  assert.equal(res.afterRollbackIgnoredWhenSuperseded, 'server confirmed', 'late rollback must NOT overwrite newer server revision')
  assert.equal(res.afterRollbackOnSameRev, 'server confirmed', 'double failed edits must roll back cleanly to exact server item')
  assert.equal(res.afterSequentialFirstCommit, 'v2', 'committing edit1 must NOT snap UI back from edit2 to edit1')
  assert.deepEqual(res.afterOverlappingSendsFirstCommit, ['u1', 'sA', 'sB'], 'committing send A must NOT flicker out in-flight send B')
  assert.deepEqual(res.afterFreshSessionRev0Snapshot, ['f1'], 'initial rev=0 empty snapshot must NOT wipe in-flight optimistic send')
  assert.equal(res.afterCommitSameRevPrompt, 0, 'rollback + rev=0 empty queue must clear optimistic item')
  assert.equal(res.truncatedEditable, false, 'truncated >40k-char or legacy >200-char items must disable inline edit rather than corrupting text')
})

test('errText renders localized messages for E_FORK_UNSUPPORTED historical_fork_unsupported and fork_point_unresolved reasons', async () => {
  const mod = await loadInlineTsx<{
    check: () => {
      zhHist: string
      zhUnresolved: string
      zhFallback: string
      enHist: string
      enUnresolved: string
      enFallback: string
    }
  }>(`
    import { errText } from './src/features/live/errors'
    import zhLive from './src/i18n/zh/live'
    import enLive from './src/i18n/en/live'
    const makeT = (dict: Record<string, string>) => (k: string) => dict[k] ?? k
    const tZh = makeT(zhLive)
    const tEn = makeT(enLive)
    export function check() {
      return {
        zhHist: errText(tZh, 'E_FORK_UNSUPPORTED', { reason: 'historical_fork_unsupported' }),
        zhUnresolved: errText(tZh, 'E_FORK_UNSUPPORTED', { reason: 'fork_point_unresolved' }),
        zhFallback: errText(tZh, 'E_FORK_UNSUPPORTED', {}),
        enHist: errText(tEn, 'E_FORK_UNSUPPORTED', { reason: 'historical_fork_unsupported' }),
        enUnresolved: errText(tEn, 'E_FORK_UNSUPPORTED', { reason: 'fork_point_unresolved' }),
        enFallback: errText(tEn, 'E_FORK_UNSUPPORTED', {}),
      }
    }
  `)
  const res = mod.check()
  assert.equal(res.zhHist.includes('最新一轮') || res.zhHist.includes('历史节点'), true)
  assert.equal(res.zhUnresolved.includes('定位') || res.zhUnresolved.includes('节点'), true)
  assert.notEqual(res.zhFallback, res.zhHist)
  assert.match(res.enHist, /latest|earlier|historical/i)
  assert.match(res.enUnresolved, /locate|resolve|selected/i)
  assert.notEqual(res.enFallback, res.enHist)
})
