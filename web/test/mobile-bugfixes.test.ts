import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join, resolve } from 'node:path'
import { build } from 'esbuild'

const here = dirname(fileURLToPath(import.meta.url))
const webDir = resolve(here, '..')
const cacheRoot = join(webDir, 'node_modules', '.cache', 'mobile-bugfixes-test')

const loadTs = async <T = Record<string, unknown>>(rel: string, banner?: string): Promise<T> => {
  const entry = resolve(here, rel)
  const out = await build({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    write: false,
    platform: 'node',
    logLevel: 'silent',
    define: { 'import.meta.env': '{}' },
    ...(banner ? { banner: { js: banner } } : {}),
  })
  return import('data:text/javascript;base64,' + Buffer.from(out.outputFiles[0]!.text).toString('base64')) as Promise<T>
}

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
              let src = readFileSync(args.path, 'utf8')
              const namespaces = ['chat', 'common', 'live', 'projects', 'todoLaunch']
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
                "import {$1useSyncExternalStore as __mbOrigUseSync$2} from 'react'\nconst useSyncExternalStore = (<T,>(sub: () => () => void, snap: () => T, srv?: () => T) => __mbOrigUseSync(sub, snap, srv ?? snap))",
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

const flush = (ms = 20) => new Promise<void>((r) => setTimeout(r, ms))

function makeFakeSource(url: string) {
  const listeners = new Map<string, ((ev: { data?: string; lastEventId?: string }) => void)[]>()
  return {
    url,
    closed: false,
    onopen: null as ((ev: unknown) => void) | null,
    onerror: null as ((ev: unknown) => void) | null,
    addEventListener(type: string, cb: (ev: { data?: string; lastEventId?: string }) => void) {
      listeners.set(type, [...(listeners.get(type) ?? []), cb])
    },
    close() { this.closed = true },
  }
}

test('Bug #1: ClientEventStream sets connectTimeoutMs, auto-recovers stalled sockets, and wakes on notifyReachable/onNetworkChange', async () => {
  const origWin = globalThis.window
  const mem = new Map<string, string>()
  try {
    mem.set('aa.hub', JSON.stringify({ url: 'http://hub.test', token: 'tok-mobile' }))
    globalThis.window = {
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => {},
      aaSecrets: {
        get: (k: string) => mem.get(k) ?? null,
        set: (k: string, v: string) => mem.set(k, v),
        remove: (k: string) => mem.delete(k),
      },
    } as unknown as Window & typeof globalThis

    const { ClientEventStream } = await loadTs<typeof import('../src/lib/api/clientStream.ts')>(
      '../src/lib/api/clientStream.ts',
      '/* mobile-bug1-stream */',
    )

    let failMode = false
    const seenOpts: { url: string; headers?: Record<string, string>; connectTimeoutMs?: number }[] = []
    const stream = new ClientEventStream({
      connectTimeoutMs: 12_000,
      staleTimeoutMs: 60,
      openSse: async (url, opts) => {
        seenOpts.push({ url, headers: opts?.headers, connectTimeoutMs: opts?.connectTimeoutMs })
        const src = makeFakeSource(url)
        if (failMode) return { ok: false, status: 0, source: src, close: () => src.close() }
        return { ok: true, status: 200, source: src, close: () => src.close() }
      },
    })

    const waitUntil = async (cond: () => boolean, timeoutMs = 1_500) => {
      const deadline = Date.now() + timeoutMs
      while (!cond() && Date.now() < deadline) await flush(15)
    }

    stream.start()
    await waitUntil(() => stream.state === 'live')
    assert.equal(stream.state, 'live')
    assert.equal(seenOpts[0]?.connectTimeoutMs, 12_000, 'connectTimeoutMs must be forwarded to openSse')

    // Stall watchdog fires when no bytes/heartbeats arrive for staleTimeoutMs -> reconnects automatically
    await waitUntil(() => seenOpts.length >= 2 && stream.state === 'live')
    assert.ok(seenOpts.length >= 2, `expected stall watchdog to reopen SSE (attempts=${seenOpts.length})`)
    assert.equal(stream.state, 'live')

    // Simulate network drop -> notifyReachable wakes stream out of reconnecting backoff immediately
    failMode = true
    stream.onNetworkChange()
    stream.kick()
    await waitUntil(() => stream.state === 'reconnecting')
    assert.equal(stream.state, 'reconnecting')
    const attemptsBeforeWake = seenOpts.length
    failMode = false
    stream.notifyReachable()
    await waitUntil(() => seenOpts.length > attemptsBeforeWake && stream.state === 'live')
    assert.ok(seenOpts.length > attemptsBeforeWake, 'notifyReachable should trigger an immediate reconnect')
    assert.equal(stream.state, 'live')

    stream.stop()
  } finally {
    globalThis.window = origWin
  }
})

test('Bug #1: openFetchSse reads via getReader() without Symbol.asyncIterator and delivers early EOF to onerror', async () => {
  const { openFetchSse } = await loadTs<typeof import('../src/lib/api/stream.ts')>('../src/lib/api/stream.ts')

  const chunks = [new TextEncoder().encode('event: meta\nid: 7\ndata: {"ok":true}\n\n')]
  let idx = 0
  const bodyWithoutAsyncIterator = {
    getReader() {
      return {
        async read() {
          if (idx < chunks.length) return { value: chunks[idx++]!, done: false }
          return { value: undefined, done: true }
        },
        releaseLock() {},
      }
    },
  }

  const fakeFetch = (async () => ({
    ok: true,
    status: 200,
    body: bodyWithoutAsyncIterator,
  })) as unknown as typeof fetch

  const h = await openFetchSse('http://hub.test/api/v1/client/events', { fetchFn: fakeFetch })
  assert.equal(h.ok, true)

  const received: { data?: string; lastEventId?: string }[] = []
  let errored = false
  h.source.addEventListener('meta', (ev) => received.push(ev))
  h.source.onerror = () => { errored = true }

  await flush(30)
  assert.equal(received.length, 1, 'frame delivered even when attached synchronously after openFetchSse resolves')
  assert.equal(received[0]?.lastEventId, '7')
  assert.equal(errored, true, 'EOF triggers onerror attached after openFetchSse resolves')
  h.close()
})

test('Bug #1: HubClient.onReachable fires on HTTP 2xx/4xx responses and stays silent on network/5xx errors', async () => {
  const { HubClient } = await loadTs<typeof import('../src/lib/api/client.ts')>('../src/lib/api/client.ts')
  let calls = 0
  let nextStatus = 200
  const client = new HubClient({
    hub: () => ({ url: 'http://hub.test', token: 'tok' }),
    retries: 0,
    fetch: (async () => ({
      ok: nextStatus >= 200 && nextStatus < 300,
      status: nextStatus,
      text: async () => '{}',
    })) as unknown as typeof fetch,
  })
  const off = client.onReachable(() => { calls++ })
  await client.raw('GET', '/healthz')
  assert.equal(calls, 1)
  nextStatus = 502
  await client.raw('GET', '/healthz')
  assert.equal(calls, 1, '5xx proxy failure must not count as reachable')
  off()
})

test('Bug #2 & #3: mobile CSS provides high-contrast sheet controls, sticky todo footer, and no stale immersive list top padding', () => {
  const phoneCss = readFileSync(resolve(webDir, 'src/styles/phone.css'), 'utf8')
  const todoCss = readFileSync(resolve(webDir, 'src/features/todo-launch/todo-launch.css'), 'utf8')
  const phoneChatCss = readFileSync(resolve(webDir, 'src/pages/chat/phone-chat.css'), 'utf8')

  assert.ok(phoneCss.includes('--ph-field:'), 'phone.css defines --ph-field contrast token for bottom sheets')
  assert.ok(phoneCss.includes('.sheet .btn-secondary'), 'phone.css styles secondary buttons inside mobile sheets')
  assert.ok(todoCss.includes('.sheet .tl-foot') && todoCss.includes('position: sticky'), 'todo-launch.css pins footer sticky on mobile')
  assert.equal(
    phoneChatCss.includes('.app-phone.is-immersive .ph-chat-list { padding-top: var(--ph-top); }'),
    false,
    'stale .is-immersive padding-top on .ph-chat-list must be removed to avoid sticky-header float bug',
  )
  const serverSrc = readFileSync(resolve(webDir, '../server/core/src/http/server.ts'), 'utf8')
  assert.ok(serverSrc.includes('last-event-id'), 'server CORS allows last-event-id header for cross-origin mobile/desktop clients')
})

test('Bug #4: computeNativeKeyboardViewport avoids double-subtracting keyboardHeight when Android resizes WebView', async () => {
  const { computeNativeKeyboardViewport } = await loadTs<typeof import('../src/shell/phone.ts')>('../src/shell/phone.ts')

  // Closed keyboard
  assert.deepEqual(computeNativeKeyboardViewport({ innerHeight: 850, baseHeight: 850, keyboardHeight: 0 }), {
    viewportHeight: 850,
    extraInset: 0,
    open: false,
  })

  // iOS (resize: "none"): window.innerHeight stays 850 -> subtract full keyboardHeight
  assert.deepEqual(computeNativeKeyboardViewport({ innerHeight: 850, baseHeight: 850, keyboardHeight: 320 }), {
    viewportHeight: 530,
    extraInset: 320,
    open: true,
  })

  // Android after OS/resizeOnFullScreen shrinks WebView from 850 -> 530: MUST NOT subtract 320 again!
  assert.deepEqual(computeNativeKeyboardViewport({ innerHeight: 530, baseHeight: 850, keyboardHeight: 320 }), {
    viewportHeight: 530,
    extraInset: 0,
    open: true,
  })

  // Android 15 edge-to-edge (gesture bar included in imeHeight 320 while innerHeight shrunk by 296 -> 554): 0px gap!
  assert.deepEqual(computeNativeKeyboardViewport({ innerHeight: 554, baseHeight: 850, keyboardHeight: 320 }), {
    viewportHeight: 554,
    extraInset: 0,
    open: true,
  })
})

test('Bug #5 & #3: PhoneChatList distinguishes agents on different devices in rail, session rows, search, and renders error banner cleanly', async () => {
  const pp = await loadTs<typeof import('../src/features/chat/phoneProjects.ts')>('../src/features/chat/phoneProjects.ts')

  const devices = [
    { id: 'dev_mac', name: 'my-mac' },
    { id: 'dev_srv', name: 'aliyun-server' },
  ]
  const agents = [
    { id: 'chief', name: 'Anywhere', role: 'Chief', kind: 'super' as const, deviceId: null, state: 'idle' as const, model: 'm', tokensToday: 0, docScope: { read: '*' as const, write: '*' as const } },
    { id: 'dev_srv:claude', name: 'Claude Code', role: 'CLI', kind: 'cli' as const, deviceId: 'dev_srv', deviceName: 'aliyun-server', state: 'idle' as const, model: 'm', tokensToday: 0, docScope: { read: '*' as const, write: '*' as const } },
    { id: 'dev_mac:claude', name: 'Claude Code', role: 'CLI', kind: 'cli' as const, deviceId: 'dev_mac', deviceName: 'my-mac', state: 'idle' as const, model: 'm', tokensToday: 0, docScope: { read: '*' as const, write: '*' as const } },
    { id: 'dev_srv:codex', name: 'Codex', role: 'CLI', kind: 'cli' as const, deviceId: 'dev_srv', deviceName: 'aliyun-server', state: 'idle' as const, model: 'm', tokensToday: 0, docScope: { read: '*' as const, write: '*' as const } },
    { id: 'dev_mac:codex', name: 'Codex', role: 'CLI', kind: 'cli' as const, deviceId: 'dev_mac', deviceName: 'my-mac', state: 'idle' as const, model: 'm', tokensToday: 0, docScope: { read: '*' as const, write: '*' as const } },
  ]
  const sessions = [
    { id: 's_mac', agentId: 'dev_mac:claude', title: '打个招呼', state: 'idle' as const, startedBy: 'you' as const, writes: true, lastAt: '2026-11-30T10:00:00Z' },
    { id: 's_srv', agentId: 'dev_srv:codex', title: '打个招呼', state: 'idle' as const, startedBy: 'you' as const, writes: true, lastAt: '2026-11-30T09:00:00Z' },
  ]

  assert.equal(pp.agentDeviceLabel(agents[0]!, devices), '')
  assert.equal(pp.agentDeviceLabel(agents[2]!, devices), 'my-mac')
  assert.equal(pp.agentDeviceLabel(agents[1]!, devices), 'aliyun-server')

  // Grouping in rail keeps same-device agents adjacent
  const sorted = pp.sortPhoneRailAgents(agents)
  assert.equal(sorted[0]?.kind, 'super')
  assert.deepEqual(sorted.slice(1).map((a) => a.deviceId), ['dev_srv', 'dev_srv', 'dev_mac', 'dev_mac'])

  // Searching by device name matches standalone sessions on that device
  const filtered = pp.computePhoneChatListModel({
    projects: [],
    sessions,
    agents,
    devices,
    filter: 'all',
    query: 'my-mac',
    previews: {},
    translateTitle: (s) => s,
  })
  assert.deepEqual(filtered.standaloneRows.map((s) => s.id), ['s_mac'])

  // SSR render verifies device labels on top rail, standalone rows, and network error banner
  const ui = await loadInlineTsx<{ render: () => string }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { PhoneChatList } from './src/pages/chat/PhoneChat.tsx'
    import { StoreProvider } from './src/lib/store.tsx'
    import { I18nProvider } from './src/lib/i18n.tsx'

    const agents = ${JSON.stringify(agents)}
    const sessions = ${JSON.stringify(sessions)}

    export function render() {
      return renderToStaticMarkup(
        <StoreProvider>
          <I18nProvider lang="zh">
            <PhoneChatList
              agents={agents as never}
              allAgents={agents as never}
              sessions={sessions as never}
              unread={{}}
              previews={{ s_mac: '你好', s_srv: 'OK' }}
              liveOn={true}
              online={false}
              sessionsError="中枢响应超时"
              onRetrySessions={() => {}}
              onPick={() => {}}
              onPickAgent={() => {}}
              onAddBot={() => {}}
            />
          </I18nProvider>
        </StoreProvider>
      )
    }
  `)

  const html = ui.render()
  assert.ok(html.includes('class="ph-agent-device">my-mac</span>'), 'rail shows device name under Mac agents')
  assert.ok(html.includes('class="ph-agent-device">aliyun-server</span>'), 'rail shows device name under Server agents')
  assert.ok(html.includes('class="ph-session-meta">Claude Code · my-mac</span>'), 'session row shows agent + Mac device')
  assert.ok(html.includes('class="ph-session-meta">Codex · aliyun-server</span>'), 'session row shows agent + Server device')
  assert.ok(html.includes('class="ph-list-conn"') && html.includes('中枢响应超时'), 'list shows inline network error banner with retry')
})

test('MobileOnboarding (Plan A): appearance & manual setup stay in on-demand sheets (connect stage only) & inherits desktop/server daily digest', async () => {
  const src = readFileSync(resolve(webDir, 'src/pages/settings/MobileOnboarding.tsx'), 'utf8')
  const onbSrc = readFileSync(resolve(webDir, 'src/pages/settings/Onboarding.tsx'), 'utf8')
  const zhSettings = readFileSync(resolve(webDir, 'src/i18n/zh/settings.ts'), 'utf8')
  const enSettings = readFileSync(resolve(webDir, 'src/i18n/en/settings.ts'), 'utf8')

  const { shouldSkipMobileDailySetup } = await loadInlineTsx<{
    shouldSkipMobileDailySetup: (checked: { documents: number; devices: number }) => boolean
  }>(`
    export { shouldSkipMobileDailySetup } from './src/pages/settings/MobileOnboarding.tsx'
  `)

  assert.equal(shouldSkipMobileDailySetup({ documents: 0, devices: 1 }), false, 'virgin server still offers initial daily setup')
  assert.equal(shouldSkipMobileDailySetup({ documents: 1, devices: 1 }), true, 'existing workspace skips duplicate mobile daily setup')
  assert.equal(shouldSkipMobileDailySetup({ documents: 8, devices: 2 }), true, 'desktop-configured server skips duplicate mobile daily setup')

  // Plan A: no inline `.mobile-look-bar` cluttering the landing screen; ThemeModePicker lives inside the
  // on-demand `sheet === 'look'` Overlay strictly inside `stage === 'connect'` (never repeated in daily stage)
  assert.equal(src.includes('mobile-look-bar'), false, 'Plan A removes the inline mobile-look-bar from the landing canvas')
  const connectIdx = src.indexOf("stage === 'connect' ?")
  const lookSheetIdx = src.indexOf("open={sheet === 'look'}")
  const themePickerIdx = src.indexOf('<ThemeModePicker')
  const secondThemePickerIdx = src.indexOf('<ThemeModePicker', themePickerIdx + 1)
  const dailyStageIdx = src.indexOf('className="mobile-daily-stage"', connectIdx)
  assert.ok(connectIdx > 0 && lookSheetIdx > connectIdx && lookSheetIdx < dailyStageIdx, 'look Overlay must live inside stage === connect only')
  assert.ok(themePickerIdx > lookSheetIdx && themePickerIdx < dailyStageIdx, 'ThemeModePicker must render inside the look Overlay only')
  assert.equal(secondThemePickerIdx, -1, 'ThemeModePicker must appear only once in MobileOnboarding')

  // Desktop/web Onboarding must also avoid clobbering existing server daily digest when untouched
  assert.ok(
    onbSrc.includes('if (checked.documents === 0 || dailyTouchedRef.current) await saveDailySchedule(checked.hub)'),
    'Onboarding.finish must not overwrite existing server daily digest unless touched',
  )
  assert.ok(zhSettings.includes('"mobileSetup.connectedSynced"'), 'zh settings i18n defines mobileSetup.connectedSynced')
  assert.ok(enSettings.includes('"mobileSetup.connectedSynced"'), 'en settings i18n defines mobileSetup.connectedSynced')
})

test('ScanCode: native Capacitor scanner bypasses WebView Overlay (zero black-box flash) and silences user cancel', async () => {
  const scanSrc = readFileSync(resolve(webDir, 'src/ui/ScanCode.tsx'), 'utf8')
  assert.ok(scanSrc.includes('{!nativeAvailable && ('), 'Overlay must not mount at all when native scanner is available')

  const mod = await loadInlineTsx<{
    isNativeScanAvailable: () => boolean
    isScanCancelError: (err: unknown) => boolean
    runNativeQrScan: (t: (k: string) => string) => Promise<{ value?: string; cancelled?: boolean; error?: string }>
  }>(`
    export { isNativeScanAvailable, isScanCancelError, runNativeQrScan } from './src/ui/ScanCode.tsx'
  `)

  assert.equal(mod.isScanCancelError(new Error('scan canceled.')), true)
  assert.equal(mod.isScanCancelError('User canceled'), true)
  assert.equal(mod.isScanCancelError(new Error('User denied access to camera.')), false)

  const prevWindow = (globalThis as Record<string, unknown>).window
  try {
    // Android: skips app-level requestPermissions and returns scanned QR directly
    let androidPermCalled = false
    ;(globalThis as Record<string, unknown>).window = {
      Capacitor: {
        isNativePlatform: () => true,
        getPlatform: () => 'android',
        Plugins: {
          BarcodeScanner: {
            isSupported: async () => ({ supported: true }),
            isGoogleBarcodeScannerModuleAvailable: async () => ({ available: true }),
            requestPermissions: async () => { androidPermCalled = true; return { camera: 'granted' } },
            scan: async () => ({ barcodes: [{ rawValue: 'https://hub.example.com|ABCD-1234' }] }),
          },
        },
      },
    }
    assert.equal(mod.isNativeScanAvailable(), true)
    const okRes = await mod.runNativeQrScan((k) => k)
    assert.equal(okRes.value, 'https://hub.example.com|ABCD-1234')
    assert.equal(androidPermCalled, false, 'Android Google Code Scanner does not trigger redundant app camera permission prompt')

    // User cancels native scan → silent cancelled flag, no error
    ;(globalThis as Record<string, unknown>).window = {
      Capacitor: {
        isNativePlatform: () => true,
        getPlatform: () => 'ios',
        Plugins: {
          BarcodeScanner: {
            isSupported: async () => ({ supported: true }),
            requestPermissions: async () => ({ camera: 'granted' }),
            scan: async () => { throw new Error('scan canceled.') },
          },
        },
      },
    }
    const cancelRes = await mod.runNativeQrScan((k) => k)
    assert.deepEqual(cancelRes, { cancelled: true })

    // iOS camera permission denied → clean scan.camera error
    ;(globalThis as Record<string, unknown>).window = {
      Capacitor: {
        isNativePlatform: () => true,
        getPlatform: () => 'ios',
        Plugins: {
          BarcodeScanner: {
            isSupported: async () => ({ supported: true }),
            requestPermissions: async () => ({ camera: 'denied' }),
            scan: async () => ({ barcodes: [] }),
          },
        },
      },
    }
    const deniedRes = await mod.runNativeQrScan((k) => k)
    assert.deepEqual(deniedRes, { error: 'scan.camera' })
  } finally {
    if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window
    else (globalThis as Record<string, unknown>).window = prevWindow
  }
})

test('Mobile UX Polish #1: TodoDetailSheet uses lightweight SelectField/DateField/AutoGrowTextarea and zero raw selects/date inputs', async () => {
  const todoSrc = readFileSync(resolve(webDir, 'src/features/todo-launch/TodoDetailSheet.tsx'), 'utf8')
  const phoneCss = readFileSync(resolve(webDir, 'src/styles/phone.css'), 'utf8')
  const uiCss = readFileSync(resolve(webDir, 'src/styles/ui.css'), 'utf8')

  assert.equal(/<select\b/.test(todoSrc), false, 'TodoDetailSheet must not render raw native <select>')
  assert.equal(/type=["']date["']/.test(todoSrc), false, 'TodoDetailSheet must not render raw native <input type="date">')
  assert.equal(/<textarea\b/.test(todoSrc), false, 'TodoDetailSheet must use AutoGrowTextarea instead of scrollable <textarea>')
  assert.ok(todoSrc.includes('<DateField'), 'TodoDetailSheet renders DateField')
  assert.ok(todoSrc.includes('<SelectField'), 'TodoDetailSheet renders SelectField')
  assert.ok(todoSrc.includes('<AutoGrowTextarea'), 'TodoDetailSheet renders AutoGrowTextarea')
  assert.ok(uiCss.includes('.ui-autogrow') && uiCss.includes('overflow: hidden !important'), 'AutoGrowTextarea disables internal scroll trapping')
  assert.ok(phoneCss.includes('.sheet {') && phoneCss.includes('background: var(--surface);'), 'mobile sheets use airy var(--surface) background')
})

test('Mobile UX Polish #2: doc.write events never render inline document-update receipt rows in chat', async () => {
  const eventsMod = await loadTs<typeof import('../src/lib/agentEvents.ts')>('../src/lib/agentEvents.ts')
  const tr = eventsMod.foldEvents([
    { t: 'turn.start', turn: 1, at: 1 },
    { t: 'doc.write', path: 'projects/anywhereai', revision: 7, changesetId: 'cs_7', change: 'update', session: 'ses_bot', at: 2 },
    { t: 'doc.write', path: 'projects/anywhereai/todo-1', revision: 1, changesetId: 'cs_8', change: 'create', session: 'tool:project_todo_add', at: 3 },
    { t: 'text.delta', id: 'm1', text: 'Done.', at: 4 },
    { t: 'turn.end', turn: 1, reason: 'done', at: 5 },
  ])
  assert.deepEqual(tr.nodes.filter((n) => n.k === 'doc'), [], 'foldEvents must not emit doc receipt nodes')
  assert.ok(tr.nodes.some((n) => n.k === 'assistant' && n.text === 'Done.'), 'assistant reply stays intact')

  const transcriptSrc = readFileSync(resolve(webDir, 'src/features/orca-chat/OrcaTranscript.tsx'), 'utf8')
  assert.ok(transcriptSrc.includes("if (n.k === 'doc') continue"), 'OrcaTranscript filters out doc nodes before block assembly')
  assert.ok(transcriptSrc.includes("case 'doc': return null"), 'OrcaTranscript never renders DocumentReceipt')
})

test('Mobile UX Polish #3: PhoneChatList, PhoneProjectDetail & PhoneConvBar highlight running agents and Project Bots clearly', async () => {
  const ui = await loadInlineTsx<{
    renderAll: () => { listHtml: string; detailHtml: string; convBarHtml: string }
  }>(`
    import React from 'react'
    import { renderToStaticMarkup } from 'react-dom/server'
    import { PhoneChatList, PhoneProjectDetail, PhoneConvBar } from './src/pages/chat/PhoneChat.tsx'
    import { StoreProvider } from './src/lib/store.tsx'
    import { I18nProvider } from './src/lib/i18n.tsx'

    const agents = [
      { id: 'chief', name: 'Anywhere', role: 'Chief', kind: 'super', deviceId: null, state: 'idle', model: 'm', tokensToday: 0, docScope: { read: '*', write: '*' } },
      { id: 'dev_1:claude', name: 'Claude Code', role: 'CLI', kind: 'cli', deviceId: 'dev_1', deviceName: 'remote-box', state: 'idle', model: 'm', tokensToday: 0, docScope: { read: '*', write: '*' } },
      { id: 'bot_proj', name: 'AnywhereAI 项目总管', role: 'Keeper', kind: 'server-bot', deviceId: 'dev_1', projectId: 'prj_1', state: 'working', model: 'm', tokensToday: 0, docScope: { read: '*', write: '*' } },
    ]
    const projects = [
      {
        id: 'prj_1', name: 'AnywhereAI', slug: 'anywhereai', description: '', status: 'active',
        deviceId: 'dev_1', deviceName: 'remote-box', deviceOnline: true, rootPath: '~/AnywhereAI',
        docPath: 'projects/anywhereai', botAgentId: 'bot_proj', botDeviceId: 'dev_1', botSessionId: 'ses_bot',
        defaultAgentId: 'claude', defaultPermission: 'write', defaultModel: null, defaultEffort: null,
        routingHint: '', autonomyMode: 'auto_low_risk', statusSummary: 'Working', statusMeta: {},
        createdAt: 1, updatedAt: 100, archivedAt: null, hasBot: true,
      },
    ]
    const allSessions = [
      { id: 'ses_bot', agentId: 'bot_proj', title: 'AnywhereAI 项目总管', state: 'running', startedBy: 'you', writes: false, lastAt: '2026-11-30T10:05:00Z', projectId: 'prj_1' },
      { id: 'ses_cli', agentId: 'dev_1:claude', title: 'Fix mobile UI', state: 'running', startedBy: 'you', writes: true, lastAt: '2026-11-30T10:06:00Z' },
    ]
    const phoneSessions = allSessions.filter((s) => s.agentId !== 'bot_proj')

    export function renderAll() {
      const wrap = (node: React.ReactNode) => renderToStaticMarkup(
        <StoreProvider><I18nProvider lang="zh">{node}</I18nProvider></StoreProvider>
      )
      return {
        listHtml: wrap(
          <PhoneChatList
            agents={agents as never}
            allAgents={agents as never}
            projects={projects as never}
            projectBotIds={new Set(['bot_proj'])}
            sessions={phoneSessions as never}
            allSessions={allSessions as never}
            unread={{}}
            previews={{ ses_cli: 'Updating pickers…' }}
            onPick={() => {}}
            onPickAgent={() => {}}
            onAddBot={() => {}}
            onPickProject={() => {}}
          />
        ),
        detailHtml: wrap(
          <PhoneProjectDetail
            project={projects[0] as never}
            botAgent={agents[2] as never}
            botSession={allSessions[0] as never}
            sessions={[]}
            agents={agents as never}
            unread={{}}
            previews={{}}
            deviceOnline={true}
            onBack={() => {}}
            onPickSession={() => {}}
            onOpenBot={() => {}}
            onNewSession={() => {}}
            onEditProject={() => {}}
            onArchiveProject={() => {}}
          />
        ),
        convBarHtml: wrap(
          <PhoneConvBar
            title="AnywhereAI 项目总管"
            agent={agents[2] as never}
            sessionState="running"
            onBack={() => {}}
          />
        ),
      }
    }
  `)

  const { listHtml, detailHtml, convBarHtml } = ui.renderAll()
  assert.ok(listHtml.includes('ph-running-bar'), 'chat list renders compact running-now jump strip when agents are running')
  assert.ok(listHtml.includes('data-running-session="ses_bot"'), 'running strip surfaces running Project Bot session')
  assert.ok(listHtml.includes('data-running-session="ses_cli"'), 'running strip surfaces running CLI session')
  assert.ok(listHtml.includes('data-running="true"'), 'top agent rail highlights running CLI agent with data-running')
  assert.ok(listHtml.includes('ph-avatar tone-claude is-running'), 'top agent rail applies live running ring to running CLI avatar')
  assert.ok(listHtml.includes('ph-agent-live">运行中</span>'), 'top agent rail displays live 运行中 tag under running agent')
  assert.ok(listHtml.includes('ph-project-row is-running'), 'project row highlights when its Project Bot is running')
  assert.ok(listHtml.includes('ph-session chat-session-item is-running'), 'running standalone session row carries is-running accent')
  assert.ok(listHtml.includes('ph-live-pill is-running'), 'running rows display crisp live status pill')
  assert.ok(detailHtml.includes('ph-proj-bot-card is-running'), 'Project Detail Keeper card highlights when Project Bot is running')
  assert.ok(convBarHtml.includes('ph-conv-bar is-running'), 'active conversation bar marks running state')
  assert.ok(convBarHtml.includes('ph-conv-live is-running') && convBarHtml.includes('运行中'), 'active conversation bar shows live 运行中 indicator')
  assert.ok(convBarHtml.includes('ph-conv-progress'), 'active conversation bar renders animated progress shimmer line')
})

test('Mobile Chat #4: wide Markdown tables remain horizontally scrollable on touch/hybrid WebViews and PhonePush yields to h-scroll', () => {
  const orcaCss = readFileSync(resolve(webDir, 'src/features/orca-chat/orca-chat.css'), 'utf8')
  const phoneChatTsx = readFileSync(resolve(webDir, 'src/pages/chat/PhoneChat.tsx'), 'utf8')
  const docsCss = readFileSync(resolve(webDir, 'src/pages/docs/docs.css'), 'utf8')

  assert.ok(
    orcaCss.includes('.page.chat .cx-assistant-body .md-table-wide') && orcaCss.includes('overflow-x: auto !important'),
    'orca-chat.css overrides DSH hover-media overflow-x: hidden so wide tables always scroll horizontally on mobile WebViews',
  )
  assert.ok(
    orcaCss.includes('touch-action: pan-x pan-y'),
    'orca-chat.css enables horizontal + vertical touch panning on wide tables/code blocks',
  )
  assert.ok(
    !orcaCss.includes('.page.chat .cx-assistant-body table {\n  border-radius: 8px;\n  overflow: hidden;'),
    'legacy overflow: hidden on table element is removed so wide tables are never clipped',
  )
  assert.ok(
    phoneChatTsx.includes('isInsideHScroll'),
    'PhonePush edge-swipe back yields when touch starts inside a horizontally scrollable table/code block',
  )
  assert.ok(
    docsCss.includes('.docs-tablewrap') && docsCss.includes('touch-action: pan-x pan-y'),
    'docs-tablewrap supports smooth touch horizontal panning',
  )
})

test('Mobile Chat #5: cross-device session unread dot syncs via server lastReadAt and avoids redundant read POSTs', async () => {
  const unread = await loadTs<typeof import('../src/features/chat/sessionUnread.ts')>('../src/features/chat/sessionUnread.ts')
  const mappers = await loadTs<typeof import('../src/lib/api/mappers.ts')>('../src/lib/api/mappers.ts')

  const mapped = mappers.mapSession({
    id: 'ses_sync',
    agentId: 'claude',
    deviceId: 'dev_mac',
    title: '交叉实验',
    state: 'idle',
    startedBy: 'you',
    writes: true,
    createdAt: 1_700_000_000_000,
    lastAt: 1_700_000_010_000,
    lastReadAt: 1_700_000_010_000,
  } as never)
  assert.equal(mapped.lastReadAt, 1_700_000_010_000, 'mapSession preserves server lastReadAt watermark')

  // Desktop read the session -> server lastReadAt >= lastAt -> Phone clears blue dot even with empty localStorage seenAt
  assert.equal(
    unread.isSessionUnread(mapped, undefined, {}, true),
    false,
    'session marked read on desktop (server lastReadAt >= lastAt) is not unread on phone',
  )
  assert.equal(
    unread.pendingServerReadWatermark(mapped, {}),
    null,
    'already-read session does not trigger redundant POST /read',
  )

  // New turn arrives later -> lastAt > lastReadAt -> unread blue dot reappears on both desktop & phone
  const nextTurn = { ...mapped, lastAt: new Date(1_700_000_020_000).toISOString() }
  assert.equal(
    unread.isSessionUnread(nextTurn, undefined, { ses_sync: 1_700_000_010_000 }, true),
    true,
    'new activity after lastReadAt shows unread blue dot',
  )
  assert.equal(
    unread.pendingServerReadWatermark(nextTurn, {}),
    1_700_000_020_000,
    'opening updated session produces exact lastAt watermark to push to hub',
  )
  assert.equal(
    unread.pendingServerReadWatermark(nextTurn, { ses_sync: 1_700_000_020_000 }),
    null,
    'in-flight synced watermark deduplicates repeat POST /read calls',
  )

  // When Chat page is inactive (keep-alive background), selected session still reports unread rather than silently clearing
  assert.equal(
    unread.isSessionUnread(nextTurn, 'ses_sync', {}, false),
    true,
    'inactive keep-alive chat tab does not silently suppress unread dot',
  )
})

test('Mobile Chat #6: phone Back from chat conversation returns to session list instead of previous session', async () => {
  const native = await loadTs<typeof import('../src/lib/native.ts')>('../src/lib/native.ts')

  assert.equal(native.resolvePhoneBackHash('#/chat/ses_new_2'), '#/chat', 'chat session backs to session list')
  assert.equal(native.resolvePhoneBackHash('#/chat/new~dev:claude'), '#/chat', 'chat draft backs to session list')
  assert.equal(native.resolvePhoneBackHash('#/chat/prj~proj_1'), '#/chat', 'project detail backs to session list')
  assert.equal(native.resolvePhoneBackHash('#/chat'), '#/today', 'chat root backs to Home instead of closed session')
  assert.equal(native.resolvePhoneBackHash('#/settings/agents'), '#/settings', 'settings subpage backs to settings root')
  assert.equal(native.resolvePhoneBackHash('#/calendar'), '#/settings', 'calendar backs to More/settings')
  assert.equal(native.resolvePhoneBackHash('#/today'), null, 'Home root minimizes app')

  // Active screen handler (e.g. Chat convBack) takes precedence over fallback hash resolution
  let calls = 0
  const off = native.registerBackHandler(() => { calls++; return true })
  try {
    let minimized = false
    assert.equal(native.dispatchBackAction(() => { minimized = true }), true)
    assert.equal(calls, 1, 'registered conversation back handler is invoked on Back press')
    assert.equal(minimized, false, 'app is not minimized when conversation handler handles Back')
  } finally {
    off()
  }
})

test('Mobile Chat #7: tapping Anywhere/Bot enters existing session in 0ms without blocking on POST /sessions and always warms chiefSession', async () => {
  const botUi = await loadTs<typeof import('../src/features/chat/botUi.ts')>('../src/features/chat/botUi.ts')

  const chief = { id: 'dev_srv:chief', kind: 'super' as const, deviceId: 'dev_srv' }
  const helperBot = { id: 'dev_srv:bot_weekly', kind: 'server-bot' as const, deviceId: 'dev_srv' }
  const macClaude = { id: 'dev_mac:claude', kind: 'cli' as const, deviceId: 'dev_mac' }
  const srvClaude = { id: 'dev_srv:claude', kind: 'cli' as const, deviceId: 'dev_srv' }

  const sessions = [
    { id: 'ses_chief_old', agentId: 'dev_srv:chief', state: 'archived' as const, lastAt: '2026-12-01T12:00:00Z' },
    { id: 'ses_chief_live', agentId: 'dev_srv:chief', state: 'idle' as const, lastAt: '2026-12-01T08:00:00Z' },
    { id: 'ses_bot_legacy', agentId: 'bot_weekly', state: 'idle' as const, lastAt: '2026-12-01T09:00:00Z' },
    { id: 'ses_proj_1', agentId: 'dev_srv:bot_p1', state: 'idle' as const, lastAt: '2026-12-01T11:05:00Z' },
    { id: 'ses_proj_2', agentId: 'dev_srv:bot_p2', state: 'idle' as const, lastAt: '2026-12-01T11:04:00Z' },
    { id: 'ses_proj_3', agentId: 'dev_srv:bot_p3', state: 'idle' as const, lastAt: '2026-12-01T11:03:00Z' },
    { id: 'ses_cli_mac_1', agentId: 'dev_mac:claude', state: 'idle' as const, lastAt: '2026-12-01T11:02:00Z' },
    { id: 'ses_cli_mac_2', agentId: 'dev_mac:claude', state: 'idle' as const, lastAt: '2026-12-01T11:06:00Z' },
    { id: 'ses_cli_bare', agentId: 'claude', state: 'idle' as const, lastAt: '2026-12-01T11:10:00Z' },
  ]

  assert.equal(botUi.findLatestAgentSession(chief, sessions)?.id, 'ses_chief_live', 'resolves Anywhere permanent session while ignoring archived rows')
  assert.equal(botUi.findLatestAgentSession(helperBot, sessions)?.id, 'ses_bot_legacy', 'matches legacy unprefixed bot session id safely')
  assert.equal(botUi.findLatestAgentSession(macClaude, sessions)?.id, 'ses_cli_mac_2', 'picks newest active CLI session on matching device')
  assert.equal(botUi.findLatestAgentSession(srvClaude, sessions), undefined, 'never cross-matches bare CLI wire id onto another device')
  assert.equal(botUi.findLatestAgentSession(chief, []), undefined, 'returns undefined on fresh hub so createLiveSession fallback still runs')

  // Even when 5+ other sessions are newer than Anywhere, chiefSession stays prioritized first in warm prefetch
  const warmed = botUi.selectWarmSessionIds({
    sessions,
    chiefSessionId: 'ses_chief_live',
    excludeId: 'ses_cli_bare',
    limit: 5,
  })
  assert.equal(warmed[0], 'ses_chief_live', 'Anywhere permanent session is always warmed first')
  assert.deepEqual(
    warmed,
    ['ses_chief_live', 'ses_cli_mac_2', 'ses_proj_1', 'ses_proj_2', 'ses_proj_3', 'ses_cli_mac_1'],
    'includes chiefSession plus top 5 recent non-archived sessions while excluding optimistic draft & archived rows',
  )

  // Deduplicates when chiefSession is already inside the top 5
  const warmedRecentChief = botUi.selectWarmSessionIds({
    sessions: sessions.map((s) => (s.id === 'ses_chief_live' ? { ...s, lastAt: '2026-12-01T12:00:00Z' } : s)),
    chiefSessionId: 'ses_chief_live',
    excludeId: 'ses_cli_bare',
    limit: 5,
  })
  assert.deepEqual(
    warmedRecentChief,
    ['ses_chief_live', 'ses_cli_mac_2', 'ses_proj_1', 'ses_proj_2', 'ses_proj_3'],
    'deduplicates chiefSession when already in top 5',
  )

  // Regression guard: chat page must not short-circuit Bot clicks directly into blocking quickNew/createLiveSession
  const chatSrc = readFileSync(resolve(webDir, 'src/pages/chat/index.tsx'), 'utf8')
  assert.equal(
    chatSrc.includes('if (isBot(agent)) { quickNew(agent); return }'),
    false,
    'onPickAgent must enter existing Bot/Anywhere sessions synchronously instead of calling quickNew -> POST /sessions',
  )
  assert.ok(
    chatSrc.includes('const current = findLatestAgentSession(a, sessions)'),
    'quickNew must navigate immediately to existing Bot session before falling back to createLiveSession',
  )
  assert.ok(
    chatSrc.includes('selectWarmSessionIds({ sessions, chiefSessionId: chiefSession?.id'),
    'Chat page must prioritize chiefSession in background prefetch warming',
  )
})
