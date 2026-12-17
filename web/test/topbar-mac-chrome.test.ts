import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(here, '..')
const cacheRoot = join(webDir, 'node_modules', '.cache', 'topbar-mac-chrome-test')

const loadTs = async <T = Record<string, unknown>>(rel: string): Promise<T> => {
  const entry = resolve(here, rel)
  mkdirSync(cacheRoot, { recursive: true })
  const tmpDir = mkdtempSync(join(cacheRoot, 'mod-'))
  const outFile = join(tmpDir, 'bundle.mjs')
  try {
    await build({
      entryPoints: [entry],
      outfile: outFile,
      bundle: true,
      format: 'esm',
      platform: 'node',
      jsx: 'automatic',
      external: ['react', 'react-dom', 'react-dom/*', 'lucide-react', 'zustand', 'zod', 'qrcode'],
      logLevel: 'silent',
      define: { 'import.meta.env': '{}' },
      plugins: [{
        name: 'stub-css-and-assets',
        setup(b) {
          b.onResolve({ filter: /\.css$/ }, (args) => ({ path: args.path, namespace: 'empty-css' }))
          b.onLoad({ filter: /.*/, namespace: 'empty-css' }, () => ({ contents: '', loader: 'js' }))
          b.onResolve({ filter: /\.svg(\?raw)?$/ }, (args) => ({ path: args.path, namespace: 'stub-svg' }))
          b.onLoad({ filter: /.*/, namespace: 'stub-svg' }, () => ({ contents: 'export default "<svg></svg>"', loader: 'js' }))
          b.onResolve({ filter: /\.md\?raw$/ }, (args) => ({ path: args.path, namespace: 'stub-md' }))
          b.onLoad({ filter: /.*/, namespace: 'stub-md' }, () => ({ contents: 'export default ""', loader: 'js' }))
        },
      }],
    })
    return (await import(pathToFileURL(outFile).href)) as T
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

function createFakeDomEnv() {
  const props = new Map<string, string>()
  const dataset: Record<string, string> = {}
  const fsListeners = new Set<(on: boolean) => void>()
  const mqListeners = new Set<() => void>()
  let darkMatches = false
  let observerCb: (() => void) | null = null

  const root = {
    dataset,
    style: {
      setProperty: (k: string, v: string) => { props.set(k, v) },
      getPropertyValue: (k: string) => props.get(k) ?? '',
      removeProperty: (k: string) => { props.delete(k) },
    },
  }

  class FakeMutationObserver {
    constructor(cb: () => void) { observerCb = cb }
    observe() {}
    disconnect() { observerCb = null }
  }

  return {
    props,
    dataset,
    fsListeners,
    mqListeners,
    setDarkMatches(v: boolean) {
      darkMatches = v
      for (const fn of mqListeners) fn()
    },
    triggerMutation() { observerCb?.() },
    root,
    MutationObserver: FakeMutationObserver,
    matchMedia: () => ({
      get matches() { return darkMatches },
      addEventListener: (_e: string, fn: () => void) => { mqListeners.add(fn) },
      removeEventListener: (_e: string, fn: () => void) => { mqListeners.delete(fn) },
    }),
  }
}

test('native windowChrome & installChrome: macOS hiddenInset collapses in fullscreen, restores cleanly on exit, and defends against missing titleBar', async () => {
  const g = globalThis as Record<string, unknown>
  const prevWin = g.window
  const prevDoc = g.document
  const prevMO = g.MutationObserver
  const prevGCS = g.getComputedStyle
  const prevMM = g.matchMedia

  const env = createFakeDomEnv()
  let fsState = false
  const overlayCalls: Array<{ color: string; symbolColor: string; height?: number }> = []

  g.document = { documentElement: env.root, querySelector: () => null }
  g.MutationObserver = env.MutationObserver
  g.matchMedia = env.matchMedia
  g.getComputedStyle = () => ({
    getPropertyValue: (name: string) => (name === '--bg' ? (env.dataset.theme === 'dark' ? '#111115' : '#ededed') : '#141414'),
  })
  g.window = {
    matchMedia: env.matchMedia,
    aaNative: {
      platform: 'darwin',
      titleBar: { style: 'hiddenInset', insetLeft: 80, insetRight: 8, height: 38 },
      isFullscreen: () => fsState,
      onFullscreen: (cb: (on: boolean) => void) => {
        env.fsListeners.add(cb)
        return () => { env.fsListeners.delete(cb) }
      },
      setTitleBarOverlay: (opts: { color: string; symbolColor: string; height?: number }) => {
        overlayCalls.push(opts)
      },
    },
  }

  try {
    const mod = await loadTs<typeof import('../src/lib/native.ts')>('../src/lib/native.ts')

    // 1. Normal macOS Electron launch
    const teardown = mod.installChrome()
    assert.equal(env.dataset.chrome, 'hiddenInset')
    assert.equal(env.dataset.fullscreen, 'off')
    assert.equal(env.props.get('--strip-inset-left'), '80px')
    assert.equal(env.props.get('--strip-inset-right'), '8px')
    assert.equal(env.props.get('--strip-h'), '38px')

    // 2. Enter fullscreen -> insets collapse to 0px and data-fullscreen becomes "on"
    fsState = true
    for (const cb of env.fsListeners) cb(true)
    assert.equal(env.dataset.fullscreen, 'on')
    assert.equal(env.props.get('--strip-inset-left'), '0px')
    assert.equal(env.props.get('--strip-inset-right'), '0px')

    // 3. Leave fullscreen -> even if isFullscreen() hadn't flipped yet, explicit event payload restores 80px inset immediately
    for (const cb of env.fsListeners) cb(false)
    assert.equal(env.dataset.fullscreen, 'off')
    assert.equal(env.props.get('--strip-inset-left'), '80px')
    assert.equal(env.props.get('--strip-inset-right'), '8px')

    // 4. System dark-mode transition triggers titlebar overlay sync
    const beforeOverlay = overlayCalls.length
    env.setDarkMatches(true)
    assert.equal(overlayCalls.length, beforeOverlay + 1)

    teardown()

    // 5. Defensive fallback when darwin Electron bridge omits titleBar
    fsState = false
    ;(g.window as Record<string, unknown>).aaNative = { platform: 'darwin', isFullscreen: () => false }
    assert.deepEqual(mod.windowChrome(), { style: 'hiddenInset', insetLeft: 80, insetRight: 8, height: 38 })
    assert.deepEqual(mod.windowChrome(true), { style: 'hiddenInset', insetLeft: 0, insetRight: 0, height: 38 })

    // 6. Windows/Linux overlay chrome preserves right caption inset and does not leak macOS left inset
    ;(g.window as Record<string, unknown>).aaNative = {
      platform: 'win32',
      titleBar: { style: 'overlay', insetLeft: 8, insetRight: 146, height: 38 },
      isFullscreen: () => false,
    }
    assert.deepEqual(mod.windowChrome(), { style: 'overlay', insetLeft: 8, insetRight: 146, height: 38 })

    // 7. Plain web browser (no aaNative) stays zero inset
    delete (g.window as Record<string, unknown>).aaNative
    assert.deepEqual(mod.windowChrome(), { style: 'overlay', insetLeft: 0, insetRight: 0, height: 44 })
  } finally {
    g.window = prevWin
    g.document = prevDoc
    g.MutationObserver = prevMO
    g.getComputedStyle = prevGCS
    g.matchMedia = prevMM
  }
})

test('Shell.tsx & CSS contracts: TopStrip reacts to fullscreen changes (no stale is-fullscreen class) and preserves macOS/Win/Web/Mobile safe insets', () => {
  const shellTsx = readFileSync(resolve(webDir, 'src/shell/Shell.tsx'), 'utf8')
  const shellCss = readFileSync(resolve(webDir, 'src/styles/shell.css'), 'utf8')
  const phoneCss = readFileSync(resolve(webDir, 'src/styles/phone.css'), 'utf8')
  const docsCss = readFileSync(resolve(webDir, 'src/pages/docs/docs.css'), 'utf8')

  // Shell.tsx must subscribe reactively via useFullscreen() + onFullscreenChange instead of calling raw isFullscreen() in JSX.
  assert.match(shellTsx, /export function useFullscreen\(\): boolean/)
  assert.match(shellTsx, /return onFullscreenChange\(\(on\) => setFs\(Boolean\(on\)\)\)/)
  assert.doesNotMatch(
    shellTsx,
    /className=\{cx\(['"]topstrip['"],\s*isFullscreen\(\)/,
    'TopStrip must not read unsubscribed isFullscreen() directly during render (causes stale .is-fullscreen after exiting fullscreen)',
  )
  assert.match(shellTsx, /className=\{cx\(['"]topstrip['"],\s*fullscreen && ['"]is-fullscreen['"]\)\}/)
  assert.match(shellTsx, /desktopPhoneChrome\s*=\s*typeof window !== 'undefined' && Boolean\(window\.aaNative\) && !fullscreen && \(immersive \|\| ownBar\)/)

  // shell.css: macOS darwin fallback rule must precede fullscreen zeroing rules so fullscreen still collapses --tb-l to 0px.
  const darwinFallbackIdx = shellCss.indexOf('.topstrip[data-platform="darwin"]')
  const fullscreenRuleIdx = shellCss.indexOf('.topstrip.is-fullscreen')
  assert.ok(darwinFallbackIdx >= 0, 'shell.css must include darwin fallback inset')
  assert.ok(fullscreenRuleIdx > darwinFallbackIdx, 'fullscreen zeroing rules must appear after darwin fallback inset')
  assert.match(shellCss, /\.topstrip\[data-platform="darwin"\]\s*\{[^}]*--tb-l:\s*max\(var\(--strip-inset-left,\s*80px\)/)

  // phone.css: narrow desktop Electron (<720px) inset padding must be strictly scoped to desktop chrome (never pure Web/Mobile).
  assert.match(
    phoneCss,
    /:root:is\(\[data-chrome="hiddenInset"\],\s*\[data-chrome="overlay"\]\):not\(\[data-fullscreen="on"\]\)\s+\.app-phone\s*>\s*\.topstrip\.phone-bar/,
  )
  assert.match(phoneCss, /\.app-phone\.has-desktop-chrome\s*>\s*\.main\s*\{\s*top:\s*var\(--strip-h,\s*38px\);\s*\}/)

  // docs.css: Docs HTML fullscreen bar must respect traffic-light insets and neutralize topstrip drag region.
  assert.match(docsCss, /\.app:has\(\.docs-html-stage\.is-fullscreen\)\s*>\s*\.topstrip/)
  assert.match(docsCss, /\.docs-html-stage\.is-fullscreen\s+\.docs-html-bar[\s\S]*var\(--strip-inset-left,\s*0px\)/)
})
