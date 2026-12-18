import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  INSPECTOR_MAIN_MIN_W,
  INSPECTOR_MAX_WORKSPACE_RATIO,
  INSPECTOR_MIN_W,
  INSPECTOR_PERSIST_MAX_W,
  clampInspectorWidth,
  computeInspectorWidthRange,
  defaultInspectorWidthFor,
  measureInspectorContainerBounds,
  sanitizePersistedInspectorWidth,
} from '../src/features/inspector/inspectorWidth.ts'

const here = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(here, '..')

test('computeInspectorWidthRange scales dynamically from narrow desktop to ultrawide screens while protecting main pane', () => {
  // 1100px narrow desktop (Chat: 50px rail + 268px list -> container=1050, left=268, workspace=782)
  const narrowChat = computeInspectorWidthRange({ containerWidth: 1050, leftPaneWidth: 268 })
  assert.equal(narrowChat.min, INSPECTOR_MIN_W)
  assert.equal(narrowChat.max, 462)
  assert.equal(narrowChat.workspaceWidth, 782)

  // 1100px with Chat left dock collapsed (0px rail + 68px dock -> container=1100, left=68, workspace=1032)
  const narrowCollapsed = computeInspectorWidthRange({ containerWidth: 1100, leftPaneWidth: 68 })
  assert.equal(narrowCollapsed.max, 712)

  // 1280px laptop (Chat expanded: workspace=962 -> max=642; collapsed: workspace=1212 -> max=892)
  assert.equal(computeInspectorWidthRange({ containerWidth: 1230, leftPaneWidth: 268 }).max, 642)
  assert.equal(computeInspectorWidthRange({ containerWidth: 1280, leftPaneWidth: 68 }).max, 892)

  // 1440px MacBook Pro (Chat expanded: workspace=1122 -> max=802; collapsed: workspace=1372 -> max=1052)
  assert.equal(computeInspectorWidthRange({ containerWidth: 1390, leftPaneWidth: 268 }).max, 802)
  assert.equal(computeInspectorWidthRange({ containerWidth: 1440, leftPaneWidth: 68 }).max, 1052)

  // 1920px Full HD (Chat expanded: workspace=1602 -> ratio 80% = 1281 <= 1602-320=1282)
  const fhdExpanded = computeInspectorWidthRange({ containerWidth: 1870, leftPaneWidth: 268 })
  assert.equal(fhdExpanded.max, Math.floor(1602 * INSPECTOR_MAX_WORKSPACE_RATIO))
  assert.ok(fhdExpanded.workspaceWidth - fhdExpanded.max >= INSPECTOR_MAIN_MIN_W)

  // 2560px ultrawide (80% workspace ratio keeps main pane balanced instead of a sliver, while granting ~1800-2000px)
  const uwCollapsed = computeInspectorWidthRange({ containerWidth: 2560, leftPaneWidth: 68 })
  assert.equal(uwCollapsed.max, Math.floor((2560 - 68) * INSPECTOR_MAX_WORKSPACE_RATIO))
  assert.ok(uwCollapsed.max > 1900)
  assert.ok(uwCollapsed.workspaceWidth - uwCollapsed.max >= INSPECTOR_MAIN_MIN_W)

  // Inbox at 1920px (50px rail + 276px inbox rail -> workspace=1594 -> max=1274)
  assert.equal(computeInspectorWidthRange({ containerWidth: 1870, leftPaneWidth: 276 }).max, 1274)
  // Inbox with outer rail collapsed (+50px -> workspace=1644 -> max=1315 via 80% cap)
  assert.equal(computeInspectorWidthRange({ containerWidth: 1920, leftPaneWidth: 276 }).max, Math.floor(1644 * INSPECTOR_MAX_WORKSPACE_RATIO))
})

test('computeInspectorWidthRange & clampInspectorWidth handle tiny, degenerate, and non-finite inputs safely', () => {
  // Very tight workspace where workspaceWidth - minMainWidth < minWidth -> clamps max cleanly to min (never max < min)
  const cramped = computeInspectorWidthRange({ containerWidth: 650, leftPaneWidth: 268 })
  assert.equal(cramped.min, INSPECTOR_MIN_W)
  assert.equal(cramped.max, INSPECTOR_MIN_W)
  assert.equal(clampInspectorWidth(900, { containerWidth: 650, leftPaneWidth: 268 }), INSPECTOR_MIN_W)
  assert.equal(clampInspectorWidth(100, { containerWidth: 650, leftPaneWidth: 268 }), INSPECTOR_MIN_W)

  // Zero / negative / NaN container width -> collapses safely to min
  assert.deepEqual(computeInspectorWidthRange({ containerWidth: 0, leftPaneWidth: 268 }), { min: INSPECTOR_MIN_W, max: INSPECTOR_MIN_W, workspaceWidth: 0 })
  assert.deepEqual(computeInspectorWidthRange({ containerWidth: Number.NaN, leftPaneWidth: -10 }), { min: INSPECTOR_MIN_W, max: INSPECTOR_MIN_W, workspaceWidth: 0 })
  assert.equal(clampInspectorWidth(Number.NaN, { containerWidth: 1400, leftPaneWidth: 268 }), INSPECTOR_MIN_W)
})

test('window resize narrowing clamps effective width while preserving wide persisted preference for restoration', () => {
  const savedPreference = sanitizePersistedInspectorWidth(1120, 380)
  assert.equal(savedPreference, 1120, 'persisted wide width must not be truncated by legacy 640/680px caps')

  // On 1920px monitor (workspace = 1602): effective width honors full saved preference
  const onWide = clampInspectorWidth(savedPreference, { containerWidth: 1870, leftPaneWidth: 268 })
  assert.equal(onWide, 1120)

  // Window shrinks to 1280px (workspace = 962): effective width dynamically clamps to 642 so main pane stays >= 320px
  const onNarrow = clampInspectorWidth(savedPreference, { containerWidth: 1230, leftPaneWidth: 268 })
  assert.equal(onNarrow, 642)

  // Window widens back to 1920px: effective width smoothly restores to original 1120px preference
  const restored = clampInspectorWidth(savedPreference, { containerWidth: 1870, leftPaneWidth: 268 })
  assert.equal(restored, 1120)

  // Sanitization bounds check
  assert.equal(sanitizePersistedInspectorWidth(120, 380), INSPECTOR_MIN_W)
  assert.equal(sanitizePersistedInspectorWidth(99999, 380), INSPECTOR_PERSIST_MAX_W)
  assert.equal(sanitizePersistedInspectorWidth('bad', 400), 400)
  assert.equal(sanitizePersistedInspectorWidth(undefined, 400), 400)
  assert.equal(defaultInspectorWidthFor(1440), 432)
  assert.equal(defaultInspectorWidthFor(1920), 440)
  assert.equal(defaultInspectorWidthFor(0), 400)
})

test('measureInspectorContainerBounds prefers live DOM geometry and falls back cleanly when hidden', () => {
  const fakeContainer = {
    getBoundingClientRect: () => ({ width: 1500 }),
    querySelector: (sel: string) => (sel === '.chat-list' ? { getBoundingClientRect: () => ({ width: 68 }) } : null),
  } as unknown as HTMLElement

  const live = measureInspectorContainerBounds({
    containerEl: fakeContainer,
    leftPaneSelector: '.chat-list',
    fallbackOuterRailW: 50,
    fallbackLeftPaneW: 268,
  })
  assert.equal(live.containerWidth, 1500)
  assert.equal(live.leftPaneWidth, 68)

  // Hidden keep-alive container (rect.width === 0) falls back to viewport width minus rail
  const hiddenContainer = {
    getBoundingClientRect: () => ({ width: 0 }),
    querySelector: () => null,
  } as unknown as HTMLElement
  const prevWin = (globalThis as Record<string, unknown>).window
  ;(globalThis as Record<string, unknown>).window = { innerWidth: 1600 }
  try {
    const fallback = measureInspectorContainerBounds({
      containerEl: hiddenContainer,
      leftPaneSelector: '.inbox-rail',
      fallbackOuterRailW: 50,
      fallbackLeftPaneW: 276,
    })
    assert.equal(fallback.containerWidth, 1550)
    assert.equal(fallback.leftPaneWidth, 276)
  } finally {
    ;(globalThis as Record<string, unknown>).window = prevWin
  }
})

test('Chat, Inbox, BrowserTab & CSS contracts enforce expanded dynamic resize range and drag pointer safety', () => {
  const chatTsx = readFileSync(resolve(webDir, 'src/pages/chat/index.tsx'), 'utf8')
  const inboxTsx = readFileSync(resolve(webDir, 'src/pages/inbox/index.tsx'), 'utf8')
  const browserTabTsx = readFileSync(resolve(webDir, 'src/features/inspector/BrowserTab.tsx'), 'utf8')
  const chatExtCss = readFileSync(resolve(webDir, 'src/features/chat/chat-ext.css'), 'utf8')
  const inboxCss = readFileSync(resolve(webDir, 'src/pages/inbox/inbox.css'), 'utf8')

  // Legacy hardcoded inspector caps (300..640 / 300..680) must be gone
  assert.doesNotMatch(chatTsx, /clampWidth\([^)]*,\s*300,\s*640\)/)
  assert.doesNotMatch(inboxTsx, /clampInboxW\([^)]*,\s*300,\s*680\)/)
  assert.match(chatTsx, /clampInspectorWidth\(/)
  assert.match(chatTsx, /sanitizePersistedInspectorWidth\(/)
  assert.match(chatTsx, /new ResizeObserver\(sync\)/)
  assert.match(inboxTsx, /clampInspectorWidth\(/)
  assert.match(inboxTsx, /sanitizePersistedInspectorWidth\(/)
  assert.match(inboxTsx, /new ResizeObserver\(sync\)/)

  // CSS floors aligned with INSPECTOR_MIN_W (240px) & INSPECTOR_MAIN_MIN_W (320px), preserving expanded fullscreen rule
  assert.match(chatExtCss, /\.page\.chat \.cx-inspector:not\(\.orca-sidebar-expanded\)\s*\{\s*flex-shrink:\s*1;\s*min-width:\s*240px;\s*\}/)
  assert.match(chatExtCss, /\.page\.chat:not\(\.chat-phone\):not\(\.chat-tablet\) \.chat-conv\s*\{\s*min-width:\s*320px;\s*\}/)
  assert.ok(chatExtCss.includes('.page.chat .cx-inspector.orca-sidebar-expanded { flex: 1 1 auto; width: auto; min-width: 0; border-left: 0; }'))
  assert.match(chatExtCss, /body\.is-pane-resizing iframe[\s\S]*pointer-events:\s*none !important;/)
  assert.match(inboxCss, /\.inbox-stage\s*\{[^}]*min-width:\s*320px;/)
  assert.match(inboxCss, /\.inbox-split \.cx-inspector:not\(\.orca-sidebar-expanded\)\s*\{[^}]*min-width:\s*240px;/)

  // Native Electron BrowserTab detaches overlay while body.is-pane-resizing so OS WebContentsView cannot swallow drag moves
  assert.match(browserTabTsx, /document\.body\.classList\.contains\('is-pane-resizing'\)/)
})
