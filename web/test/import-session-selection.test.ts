import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(here, '..')

const loadSelection = async () => {
  const out = await build({
    entryPoints: [resolve(webDir, 'src/features/chat/importSessionSelection.ts')],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<
    typeof import('../src/features/chat/importSessionSelection.ts')
  >
}

const mkRow = (agentId: string, engineRef: string, extra: Partial<import('../src/features/chat/importSessionSelection.ts').ExternalSessionRow> = {}) => ({
  agentId,
  engine: agentId,
  engineRef,
  title: `${agentId}-${engineRef}`,
  ...extra,
})

test('ImportSession selection preserves picked sessions across search and agent filter reloads, while dropping newly imported rows', async () => {
  const { reconcileSelectionAfterLoad, rowKeyOf, toggleRowSelection } = await loadSelection()
  const claude1 = mkRow('claude', 'c1')
  const claude2 = mkRow('claude', 'c2')
  const codex1 = mkRow('codex', 'x1')

  // Select two Claude sessions
  let sel = new Map<string, typeof claude1>()
  let res = toggleRowSelection(sel, [claude1, claude2], claude1)
  sel = res.next
  res = toggleRowSelection(sel, [claude1, claude2], claude2)
  sel = res.next
  assert.equal(sel.size, 2)

  // Switch filter to Codex (only codex1 is loaded) -> both Claude selections MUST survive
  sel = reconcileSelectionAfterLoad(sel, [codex1])
  assert.equal(sel.size, 2)
  assert.ok(sel.has(rowKeyOf(claude1)))
  assert.ok(sel.has(rowKeyOf(claude2)))

  // Pick codex1 as well -> total 3 across two agents
  res = toggleRowSelection(sel, [codex1], codex1)
  sel = res.next
  assert.equal(sel.size, 3)

  // Reload where claude1 is now already imported and codex1 has updated title
  const claude1Imported = { ...claude1, importedSessionId: 'ses_imported_1' }
  const codex1Fresh = { ...codex1, title: 'Updated Codex Title' }
  sel = reconcileSelectionAfterLoad(sel, [claude1Imported, codex1Fresh])
  assert.equal(sel.size, 2)
  assert.ok(!sel.has(rowKeyOf(claude1)), 'already-imported session must be pruned from selection')
  assert.ok(sel.has(rowKeyOf(claude2)), 'off-filter selection must stay selected')
  assert.equal(sel.get(rowKeyOf(codex1))?.title, 'Updated Codex Title')
})

test('ImportSession Shift+Click selects and deselects contiguous importable ranges while skipping already-imported rows', async () => {
  const { rowKeyOf, toggleRowSelection } = await loadSelection()
  const rows = [
    mkRow('claude', 'r0'),
    mkRow('claude', 'r1', { importedSessionId: 'ses_existing' }),
    mkRow('claude', 'r2'),
    mkRow('claude', 'r3'),
    mkRow('claude', 'r4'),
  ]

  // Click r0
  let state = toggleRowSelection(new Map(), rows, rows[0]!)
  assert.deepEqual([...state.next.keys()], [rowKeyOf(rows[0]!)])

  // Shift+Click r3 -> selects r0, r2, r3 (skips imported r1)
  state = toggleRowSelection(state.next, rows, rows[3]!, { shiftKey: true, anchorKey: state.anchorKey })
  assert.deepEqual([...state.next.keys()].sort(), [rowKeyOf(rows[0]!), rowKeyOf(rows[2]!), rowKeyOf(rows[3]!)].sort())
  assert.ok(!state.next.has(rowKeyOf(rows[1]!)))

  // Shift+Click r2 (already selected) from anchor r3 -> deselects r2 and r3, leaving r0
  state = toggleRowSelection(state.next, rows, rows[2]!, { shiftKey: true, anchorKey: state.anchorKey })
  assert.deepEqual([...state.next.keys()], [rowKeyOf(rows[0]!)])
})

test('toggleVisibleSelection only toggles the currently visible importable rows and preserves off-filter picks', async () => {
  const { rowKeyOf, toggleVisibleSelection } = await loadSelection()
  const hiddenClaude = mkRow('claude', 'c1')
  const codexA = mkRow('codex', 'x1')
  const codexB = mkRow('codex', 'x2')

  const initial = new Map([[rowKeyOf(hiddenClaude), hiddenClaude]])
  const afterSelectAll = toggleVisibleSelection(initial, [codexA, codexB])
  assert.equal(afterSelectAll.size, 3)

  const afterDeselectVisible = toggleVisibleSelection(afterSelectAll, [codexA, codexB])
  assert.deepEqual([...afterDeselectVisible.keys()], [rowKeyOf(hiddenClaude)])
})

test('ImportSession modal always loads chat-ext.css and pins its batch-import footer inside the modal viewport', () => {
  const tsx = readFileSync(resolve(webDir, 'src/features/chat/ImportSession.tsx'), 'utf8')
  const css = readFileSync(resolve(webDir, 'src/features/chat/chat-ext.css'), 'utf8')

  // Must directly import chat-ext.css so Settings -> Agents works even if Chat was never opened
  assert.match(tsx, /import\s+['"]\.\/chat-ext\.css['"]/, 'ImportSession.tsx must directly import ./chat-ext.css')
  assert.match(tsx, /className="chat-import-modal"/, 'ImportSessionModal Overlay must pass chat-import-modal class')

  // Modal body must clamp flex height so .chat-import-list scrolls internally and .chat-import-footer stays pinned
  assert.match(css, /\.modal\.chat-import-modal\s*>\s*\.sheet-body[\s\S]*?overflow:\s*hidden/, 'modal sheet-body must clamp overflow so footer stays pinned')
  const listRule = css.match(/\.chat-import-list\s*\{([^}]+)\}/)
  assert.ok(listRule, '.chat-import-list rule must exist')
  assert.match(listRule[1]!, /flex:\s*1\s+1\s+auto/, '.chat-import-list must flex-fill remaining modal height')
  assert.match(listRule[1]!, /min-height:\s*0/, '.chat-import-list must set min-height: 0 so it shrinks cleanly')
  assert.doesNotMatch(listRule[1]!, /max-height:\s*52vh/, '.chat-import-list must not hardcode 52vh that pushes footer off-screen')

  const footerRule = css.match(/\.chat-import-footer\s*\{([^}]+)\}/)
  assert.ok(footerRule, '.chat-import-footer rule must exist')
  assert.match(footerRule[1]!, /flex:\s*none/, '.chat-import-footer must stay pinned with flex: none')
})

test('buildExternalSessionsQuery defaults to hiding background plugins and forwards opt-in flag & -keyword queries', async () => {
  const { buildExternalSessionsQuery } = await loadSelection()

  assert.deepEqual(
    buildExternalSessionsQuery({ agentFilter: '', query: '   ', limit: 200, includeBackgroundPlugins: false }),
    { limit: '200' },
    'default query omits includeBackgroundPlugins and empty filters',
  )

  assert.deepEqual(
    buildExternalSessionsQuery({ agentFilter: 'claude', query: ' auth -observer -"Condense the tool payload" ', limit: 200, includeBackgroundPlugins: false }),
    { agentId: 'claude', query: 'auth -observer -"Condense the tool payload"', limit: '200' },
    'preserves -keyword and quoted exclusion syntax when trimmed',
  )

  assert.deepEqual(
    buildExternalSessionsQuery({ agentFilter: 'claude', query: '', limit: 500, includeBackgroundPlugins: true }),
    { agentId: 'claude', includeBackgroundPlugins: '1', limit: '500' },
    'explicit toggle sets includeBackgroundPlugins=1',
  )
})

test('ImportSession modal wires background plugin toggle, hidden count hints, badge rendering, and pinned filter bar', () => {
  const tsx = readFileSync(resolve(webDir, 'src/features/chat/ImportSession.tsx'), 'utf8')
  const css = readFileSync(resolve(webDir, 'src/features/chat/chat-ext.css'), 'utf8')

  assert.match(tsx, /useState\(false\)/, 'showBackgroundPlugins must default to false')
  assert.match(tsx, /chat\.import\.showBackgroundPlugins/, 'must render explicit background plugin toggle label')
  assert.match(tsx, /chat\.import\.hiddenBackgroundHint/, 'must render hidden observer count hint')
  assert.match(tsx, /chat\.import\.emptyHiddenBackground/, 'must explain empty state when only observer sessions were hidden')
  assert.match(tsx, /chat\.import\.revealHiddenBackground/, 'must offer one-click reveal from empty state')
  assert.match(tsx, /row\.isBackgroundPlugin/, 'must badge background plugin rows when shown')
  assert.match(css, /\.chat-import-filterbar,\s*\.chat-import-selbar\s*\{\s*flex:\s*none;\s*\}/, '.chat-import-filterbar must stay pinned')
})
