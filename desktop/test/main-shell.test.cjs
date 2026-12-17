'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const Module = require('node:module')
const { EventEmitter } = require('node:events')
const { Readable } = require('node:stream')

const mainShell = require('../src/main.cjs')

// =========================================================================
// 1. Window Bounds Persistence, Multi-Display Clamping & Titlebar Reachability
// =========================================================================

test('main-shell: window bounds restoration rejects corrupt JSON primitives, clamps oversized/shrunk monitors, and prevents off-top unreachable titlebar', () => {
  assert.equal(typeof mainShell.parseWindowState, 'function')
  assert.equal(typeof mainShell.resolveInitialWindowBounds, 'function')
  assert.equal(typeof mainShell.clampWindowBoundsToDisplays, 'function')

  // Corrupt / non-object JSON must never crash createWindow
  assert.deepEqual(mainShell.parseWindowState(null), {})
  assert.deepEqual(mainShell.parseWindowState('null'), {})
  assert.deepEqual(mainShell.parseWindowState('123'), {})
  assert.deepEqual(mainShell.parseWindowState('[]'), {})
  assert.deepEqual(mainShell.parseWindowState('{bad json'), {})

  const laptop = { id: 1, workArea: { x: 0, y: 25, width: 1440, height: 875 } }
  const external = { id: 2, workArea: { x: 1440, y: 0, width: 2560, height: 1400 } }

  // Saved 4K external monitor bounds when external monitor is now disconnected -> must drop off-screen coords & clamp size to laptop!
  const afterUnplug = mainShell.resolveInitialWindowBounds(
    { x: 1600, y: 80, width: 2200, height: 1200, maximized: false, fullscreen: false },
    [laptop],
    laptop,
  )
  assert.equal(afterUnplug.x, undefined)
  assert.equal(afterUnplug.y, undefined)
  assert.ok(afterUnplug.width <= laptop.workArea.width, `width ${afterUnplug.width} must fit laptop`)
  assert.ok(afterUnplug.height <= laptop.workArea.height, `height ${afterUnplug.height} must fit laptop`)
  assert.ok(afterUnplug.width >= 380 && afterUnplug.height >= 560)

  // Titlebar above display top edge (y = -300, height = 800 on workArea y = 25): MUST NOT stay unreachable at y = -300!
  const offTop = mainShell.resolveInitialWindowBounds(
    { x: 200, y: -300, width: 1000, height: 700 },
    [laptop],
    laptop,
  )
  assert.ok(offTop.y === undefined || offTop.y >= laptop.workArea.y, `titlebar y=${offTop.y} must never open above workArea.y=${laptop.workArea.y}`)

  // Non-numeric / negative / tiny saved dimensions fall back safely and enforce minWidth/minHeight
  const corruptSize = mainShell.resolveInitialWindowBounds(
    { x: 100, y: 100, width: 'bad', height: -100 },
    [laptop],
    laptop,
  )
  assert.ok(Number.isFinite(corruptSize.width) && corruptSize.width >= 380)
  assert.ok(Number.isFinite(corruptSize.height) && corruptSize.height >= 560)

  // Valid bounds on connected external display survive intact
  const onExt = mainShell.resolveInitialWindowBounds(
    { x: 1600, y: 80, width: 1400, height: 900 },
    [laptop, external],
    laptop,
  )
  assert.equal(onExt.x, 1600)
  assert.equal(onExt.y, 80)
  assert.equal(onExt.width, 1400)
  assert.equal(onExt.height, 900)

  // Live window stranded on disconnected external monitor -> clampWindowBoundsToDisplays brings it onto laptop
  const rescued = mainShell.clampWindowBoundsToDisplays(
    { x: 1600, y: 100, width: 1800, height: 1100 },
    [laptop],
    laptop,
  )
  assert.ok(rescued.x >= laptop.workArea.x && rescued.x + rescued.width <= laptop.workArea.x + laptop.workArea.width)
  assert.ok(rescued.y >= laptop.workArea.y && rescued.y + rescued.height <= laptop.workArea.y + laptop.workArea.height)
})

test('main-shell: BrowserWindow enables backgroundThrottling: false and titlebar overlay rejects 5/7-digit hex colors', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.cjs'), 'utf8')
  assert.match(src, /backgroundThrottling\s*:\s*false/, 'main BrowserWindow must explicitly set backgroundThrottling: false')

  assert.equal(typeof mainShell.sanitizeTitleBarOverlay, 'function')
  const fallback = { color: '#ededed', symbolColor: '#141414' }
  // Valid 3/6/8-digit hex accepted
  const ok = mainShell.sanitizeTitleBarOverlay({ color: '#111115', symbolColor: '#fff', height: 40 }, fallback)
  assert.deepEqual(ok, { color: '#111115', symbolColor: '#fff', height: 40 })
  // Invalid 5-digit & 7-digit hex rejected back to fallback
  const bad = mainShell.sanitizeTitleBarOverlay({ color: '#12345', symbolColor: '#1234567', height: 999 }, fallback)
  assert.equal(bad.color, '#ededed')
  assert.equal(bad.symbolColor, '#141414')
  assert.equal(bad.height, 72)
})

// =========================================================================
// 2. Global Quick-Capture Shortcut Registration, Fallback, Rebind & Cleanup
// =========================================================================

test('main-shell: createShortcutManager handles invalid accelerators, conflict fallback, leak-free rebind with rollback, and quit cleanup', () => {
  assert.equal(typeof mainShell.createShortcutManager, 'function')
  const active = new Map()
  const busy = new Set(['CommandOrControl+Shift+Space'])
  const fakeGs = {
    register(accel, cb) {
      if (accel === 'INVALID++KEY' || accel.includes('\n')) throw new TypeError('Invalid accelerator')
      if (busy.has(accel)) return false
      active.set(accel, cb)
      return true
    },
    unregister(accel) {
      active.delete(accel)
    },
    unregisterAll() {
      active.clear()
    },
  }

  let triggered = 0
  const mgr = mainShell.createShortcutManager({
    globalShortcut: fakeGs,
    onTrigger: () => { triggered += 1 },
  })

  // 1. Invalid preferred accelerator does NOT throw; falls back cleanly to non-busy fallback
  const r1 = mgr.register('INVALID++KEY', ['CommandOrControl+Shift+Space', 'CommandOrControl+Alt+Shift+Space'])
  assert.equal(r1.ok, true)
  assert.equal(r1.accelerator, 'CommandOrControl+Alt+Shift+Space')
  assert.equal(active.size, 1)
  active.get('CommandOrControl+Alt+Shift+Space')()
  assert.equal(triggered, 1)

  // 2. Rebinding to a new valid accelerator unregisters old accelerator (zero leak!)
  const r2 = mgr.rebind('CommandOrControl+Shift+J')
  assert.equal(r2.ok, true)
  assert.equal(mgr.current(), 'CommandOrControl+Shift+J')
  assert.equal(active.has('CommandOrControl+Alt+Shift+Space'), false, 'old shortcut must be unregistered on rebind')
  assert.equal(active.size, 1)

  // 3. Rebinding to a conflicting/invalid accelerator rolls back cleanly to previous shortcut
  const r3 = mgr.rebind('CommandOrControl+Shift+Space')
  assert.equal(r3.ok, false)
  assert.equal(mgr.current(), 'CommandOrControl+Shift+J', 'failed rebind must restore previous accelerator')
  assert.equal(active.has('CommandOrControl+Shift+J'), true)

  // 4. dispose cleans up registered shortcut
  mgr.dispose()
  assert.equal(mgr.current(), null)
  assert.equal(active.size, 0)
})

// =========================================================================
// 3. `anywhereai://` Deep Link Validation & Cold/Warm Lifecycle
// =========================================================================

test('main-shell: parseSafeDeepLink accepts valid connect/open links and blocks protocol spoofing, credentials, traversal, and oversized URLs', () => {
  assert.equal(typeof mainShell.parseSafeDeepLink, 'function')
  assert.equal(typeof mainShell.extractDeepLinkFromArgv, 'function')

  // Valid pairing & widget deep links
  const connect = mainShell.parseSafeDeepLink('anywhereai://connect?url=https%3A%2F%2Fhub.example.com&code=ABCD-EFGH')
  assert.ok(connect && connect.startsWith('anywhereai://connect?'))
  const openDoc = mainShell.parseSafeDeepLink('anywhereai://open?page=docs&param=inbox%2Ftasks')
  assert.ok(openDoc && openDoc.startsWith('anywhereai://open?'))
  const openInbox = mainShell.parseSafeDeepLink('anywhereai://open?page=inbox')
  assert.equal(openInbox, 'anywhereai://open?page=inbox')
  // Decoded param containing a literal '%' (e.g. encoded as %25) must be preserved safely
  const openPercent = mainShell.parseSafeDeepLink('anywhereai://open?page=docs&param=Q1%25-notes')
  assert.equal(openPercent, 'anywhereai://open?page=docs&param=Q1%25-notes')

  // Malformed, spoofed, credential-bearing, traversal, control-char, or oversized URLs -> MUST BE NULL!
  const badLinks = [
    '',
    'https://hub.example.com',
    'anywhereai://',
    'anywhereai://[invalid',
    'anywhereai://evil-route?foo=bar',
    'anywhereai://open@evil.com?page=inbox',
    'anywhereai://connect?url=javascript:alert(1)&code=ABCD-1234',
    'anywhereai://connect?url=file:///etc/passwd&code=ABCD-1234',
    'anywhereai://connect?url=https://user:pass@hub.example.com&code=ABCD-1234',
    'anywhereai://connect?url=https://hub.example.com&code=BAD!CODE',
    'anywhereai://open?page=../../etc/passwd',
    'anywhereai://open?page=docs&param=../../etc/passwd',
    'anywhereai://open?page=docs&param=%252e%252e%252fsecret',
    'anywhereai://open?page=docs&param=foo%25%252e%252e%2fbar',
    'anywhereai://open?page=docs&param=foo%25%252e.%2fbar',
    'anywhereai://open?page=docs&param=javascript:alert(1)',
    'anywhereai://open?page=docs&param=javascript%253Aalert(1)',
    'anywhereai://open?page=inbox\r\nX-Inject: 1',
    `anywhereai://open?page=docs&param=${'a'.repeat(2100)}`,
  ]
  for (const raw of badLinks) {
    assert.equal(mainShell.parseSafeDeepLink(raw), null, `must reject unsafe deep link: ${raw.slice(0, 80)}`)
  }

  // extractDeepLinkFromArgv skips invalid argv entries and picks valid deep link
  assert.equal(
    mainShell.extractDeepLinkFromArgv(['electron', '.', 'anywhereai://evil', 'anywhereai://open?page=inbox']),
    'anywhereai://open?page=inbox',
  )
})

test('main-shell: createDeepLinkCoordinator buffers cold-start links, reopens closed window on warm macOS open-url, and clears pendingDeepLink after live send', () => {
  assert.equal(typeof mainShell.createDeepLinkCoordinator, 'function')

  let ready = false
  let win = null
  let showCalls = 0
  const sent = []

  const makeWin = (loading) => ({
    destroyed: false,
    isDestroyed() { return this.destroyed },
    webContents: {
      isLoading: () => loading,
      send: (ch, val) => sent.push({ ch, val }),
    },
  })

  const dl = mainShell.createDeepLinkCoordinator({
    isAppReady: () => ready,
    getWindow: () => win,
    showWindow: () => {
      showCalls += 1
      if (!win || win.isDestroyed()) win = makeWin(true)
    },
  })

  // 1. Cold start before app ready -> buffers without creating window
  dl.deliver('anywhereai://open?page=inbox')
  assert.equal(showCalls, 0)
  assert.equal(dl.consume(), 'anywhereai://open?page=inbox')
  assert.equal(dl.consume(), null)

  // 2. Warm macOS open-url when user closed main window (win === null, appReady === true) -> MUST call showWindow() and keep link buffered until consumed!
  ready = true
  win = null
  dl.deliver('anywhereai://connect?url=https%3A%2F%2Fhub.example.com&code=WXYZ-1234')
  assert.equal(showCalls, 1, 'warm open-url with closed window must reopen main window')
  assert.equal(sent.length, 0, 'newly created window is still loading, so wait for consume()')
  assert.equal(dl.consume(), 'anywhereai://connect?url=https%3A%2F%2Fhub.example.com&code=WXYZ-1234')

  // 3. Warm delivery when window is open & loaded -> sends live IPC AND clears pendingDeepLink so reload/remount NEVER replays it!
  win = makeWin(false)
  dl.deliver('anywhereai://open?page=calendar')
  assert.equal(sent.length, 1)
  assert.deepEqual(sent[0], { ch: 'aa:deep-link', val: 'anywhereai://open?page=calendar' })
  assert.equal(dl.consume(), null, 'pendingDeepLink must be cleared after live IPC delivery to prevent stale replay')
})

// =========================================================================
// 4. Main-Window Command Buffering (navigate / capture) while loading
// =========================================================================

test('main-shell: createMainWindowCommandBuffer delivers navigate/capture immediately when ready and buffers while window is loading', () => {
  assert.equal(typeof mainShell.createMainWindowCommandBuffer, 'function')
  const sent = []
  let loading = true
  const wc = Object.assign(new EventEmitter(), {
    isLoading: () => loading,
    send: (ch, payload) => sent.push({ ch, payload }),
  })
  const w = { isDestroyed: () => false, webContents: wc }

  const buf = mainShell.createMainWindowCommandBuffer()
  buf.bindWindow(w)

  // Called right after createWindow() while page is still loading -> buffered, NOT dropped!
  buf.sendNavigate(w, '#/inbox/req_42')
  buf.sendCapture(w)
  assert.equal(sent.length, 0)

  // Once page finishes loading -> both flush cleanly!
  loading = false
  wc.emit('did-finish-load')
  assert.deepEqual(sent, [
    { ch: 'aa:navigate', payload: '#/inbox/req_42' },
    { ch: 'aa:capture', payload: undefined },
  ])

  // Subsequent calls while loaded send immediately
  buf.sendNavigate(w, '#/today')
  assert.equal(sent.length, 3)
  assert.deepEqual(sent[2], { ch: 'aa:navigate', payload: '#/today' })
})

// =========================================================================
// 5. pending-seen.json Atomic Store, Corrupt Recovery, Dock Badge & Preload
// =========================================================================

test('main-shell: createAsyncJsonStore recovers from corrupt JSON, enforces UTF-8 byte cap, and prevents async/sync temp-file races', async () => {
  assert.equal(typeof mainShell.createAsyncJsonStore, 'function')
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-jsonstore-'))
  const file = path.join(tmpDir, 'pending-seen.json')

  try {
    // Corrupt JSON on disk -> get() must recover cleanly by returning null (NOT raw "{broken")
    fs.writeFileSync(file, '{broken json', 'utf8')
    const store1 = mainShell.createAsyncJsonStore(() => file, 200000)
    assert.equal(store1.get(), null, 'corrupt pending-seen.json must recover to null')

    // Valid write + sync flush right after async set -> newer value MUST win with zero temp-file collision
    const store2 = mainShell.createAsyncJsonStore(() => file, 200000)
    assert.equal(store2.set(JSON.stringify({ old: 1 })), true)
    assert.equal(store2.set(JSON.stringify({ fresh: 2 })), true)
    store2.flushSync()
    await new Promise((r) => setTimeout(r, 40))
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { fresh: 2 })

    // Multi-byte UTF-8 size limit enforced by byte length, not UTF-16 code units
    const smallStore = mainShell.createAsyncJsonStore(() => path.join(tmpDir, 'small.json'), 20)
    const multiByte = JSON.stringify({ k: '你'.repeat(8) }) // 16 chars, 32 UTF-8 bytes > 20
    assert.throws(() => smallStore.set(multiByte), /invalid/)

    // No stray .tmp files left behind
    const tmps = fs.readdirSync(tmpDir).filter((f) => f.endsWith('.tmp'))
    assert.deepEqual(tmps, [])
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('main-shell & preload: Dock badge clamps overflow cleanly and notify coerces null/undefined safely', () => {
  assert.equal(typeof mainShell.normalizeBadgeCount, 'function')
  assert.equal(mainShell.normalizeBadgeCount(0), 0)
  assert.equal(mainShell.normalizeBadgeCount(-5), 0)
  assert.equal(mainShell.normalizeBadgeCount(NaN), 0)
  assert.equal(mainShell.normalizeBadgeCount(Infinity), 0)
  assert.equal(mainShell.normalizeBadgeCount(42), 42)
  assert.equal(mainShell.normalizeBadgeCount(150), 99)
  assert.equal(mainShell.normalizeBadgeCount(4294967296), 99, '4294967296 must clamp to 99, not wrap to 0')
  assert.equal(mainShell.normalizeBadgeCount(2147483648), 99, '2147483648 must clamp to 99, not wrap negative')

  assert.equal(typeof mainShell.sanitizeNotificationPayload, 'function')
  const notif = mainShell.sanitizeNotificationPayload(undefined, null, 'javascript:alert(1)', { key: ' k1 ', tags: ['t1', ''] })
  assert.equal(notif.title, '')
  assert.equal(notif.body, '')
  assert.equal(notif.hash, '#/inbox')
  assert.equal(notif.key, 'k1')
  assert.deepEqual(notif.tags, ['t1'])

  // Exercise real preload.cjs with mocked electron Module._load
  const exposed = {}
  const sent = []
  const invoked = []
  const fakeElectron = {
    contextBridge: { exposeInMainWorld: (name, obj) => { exposed[name] = obj } },
    ipcRenderer: {
      on: () => {},
      removeListener: () => {},
      send: (ch, ...args) => sent.push({ ch, args }),
      sendSync: (ch) => (ch === 'aa:version' ? '0.1.0' : false),
      invoke: (ch, ...args) => { invoked.push({ ch, args }); return Promise.resolve(true) },
    },
  }
  const origLoad = Module._load
  const preloadPath = require.resolve('../src/preload.cjs')
  delete require.cache[preloadPath]
  Module._load = function (req) {
    if (req === 'electron') return fakeElectron
    return origLoad.apply(this, arguments)
  }
  try {
    require(preloadPath)
  } finally {
    Module._load = origLoad
    delete require.cache[preloadPath]
  }

  // preload setBadge must NOT wrap 4294967296 to 0
  exposed.aaNative.setBadge(4294967296)
  assert.deepEqual(sent.at(-1), { ch: 'aa:badge', args: [99] })

  // preload notify must coerce null/undefined to '' rather than 'undefined'/'null'
  exposed.aaNative.notify(undefined, null)
  assert.equal(invoked.at(-1).args[0], '')
  assert.equal(invoked.at(-1).args[1], '')
})

test('preload: concurrent consumeDeepLink calls on mount coalesce so sibling React consumers both receive cold-start link without replay', async () => {
  const exposed = {}
  let invokeCount = 0
  let resolveFirst
  const fakeElectron = {
    contextBridge: { exposeInMainWorld: (name, obj) => { exposed[name] = obj } },
    ipcRenderer: {
      on: () => {},
      removeListener: () => {},
      send: () => {},
      sendSync: (ch) => (ch === 'aa:version' ? '0.1.0' : false),
      invoke: (ch) => {
        if (ch !== 'aa:consume-deep-link') return Promise.resolve(null)
        invokeCount += 1
        if (invokeCount === 1) {
          return new Promise((r) => { resolveFirst = r })
        }
        return Promise.resolve(null)
      },
    },
  }
  const origLoad = Module._load
  const preloadPath = require.resolve('../src/preload.cjs')
  delete require.cache[preloadPath]
  Module._load = function (req) {
    if (req === 'electron') return fakeElectron
    return origLoad.apply(this, arguments)
  }
  try {
    require(preloadPath)
  } finally {
    Module._load = origLoad
    delete require.cache[preloadPath]
  }

  // Simulate App.tsx (child) and StoreProvider (parent) calling consumeDeepLink() in same mount tick
  const p1 = exposed.aaNative.consumeDeepLink()
  const p2 = exposed.aaNative.consumeDeepLink()
  assert.equal(invokeCount, 1, 'concurrent consumeDeepLink calls must coalesce into one IPC')
  resolveFirst('anywhereai://open?page=inbox')
  assert.deepEqual(await Promise.all([p1, p2]), [
    'anywhereai://open?page=inbox',
    'anywhereai://open?page=inbox',
  ])

  // Subsequent call after resolution must invoke IPC again (gets null -> no stale replay!)
  const p3 = await exposed.aaNative.consumeDeepLink()
  assert.equal(invokeCount, 2)
  assert.equal(p3, null)
})

// =========================================================================
// 7. macOS Cmd+V Paste Safeguard & Native Editable Context Menu
// =========================================================================

test('main-shell: isMacPasteShortcutInput matches macOS Cmd+V (incl. CapsLock & IME KeyV) and avoids Dvorak/non-macOS conflicts', () => {
  assert.equal(typeof mainShell.isMacPasteShortcutInput, 'function')
  const base = { type: 'keyDown', key: 'v', code: 'KeyV', meta: true, control: false, alt: false, shift: false }
  assert.equal(mainShell.isMacPasteShortcutInput(base, true), true)
  assert.equal(mainShell.isMacPasteShortcutInput({ ...base, key: 'V' }, true), true)
  assert.equal(mainShell.isMacPasteShortcutInput({ ...base, key: 'Process', code: 'KeyV' }, true), true)
  assert.equal(mainShell.isMacPasteShortcutInput({ ...base, key: 'м', code: 'KeyV' }, true), true)
  // Dvorak Cmd+K on physical KeyV must NOT trigger paste
  assert.equal(mainShell.isMacPasteShortcutInput({ ...base, key: 'k', code: 'KeyV' }, true), false)
  // Non-macOS, keyUp, extra modifiers must not match
  assert.equal(mainShell.isMacPasteShortcutInput(base, false), false)
  assert.equal(mainShell.isMacPasteShortcutInput({ ...base, type: 'keyUp' }, true), false)
  assert.equal(mainShell.isMacPasteShortcutInput({ ...base, shift: true }, true), false)
  assert.equal(mainShell.isMacPasteShortcutInput({ ...base, alt: true }, true), false)
  assert.equal(mainShell.isMacPasteShortcutInput({ ...base, control: true }, true), false)
})

test('main-shell: buildEditableContextMenuTemplate provides Cut/Copy/Paste on editable fields, Copy on selection, and wires main window listeners', () => {
  assert.equal(typeof mainShell.buildEditableContextMenuTemplate, 'function')
  const macEditable = mainShell.buildEditableContextMenuTemplate(
    { isEditable: true, selectionText: '', editFlags: { canCut: false, canCopy: false, canPaste: false, canSelectAll: true } },
    { mac: true },
  )
  assert.deepEqual(
    macEditable.map((item) => item.role || item.type),
    ['cut', 'copy', 'paste', 'pasteAndMatchStyle', 'separator', 'selectAll'],
  )
  // Paste must remain enabled on editable targets even if Blink editFlags.canPaste is stale
  assert.equal(macEditable.find((item) => item.role === 'paste').enabled, true)
  assert.equal(macEditable.find((item) => item.role === 'cut').enabled, false)

  const winEditable = mainShell.buildEditableContextMenuTemplate(
    { isEditable: true, selectionText: 'abc', editFlags: { canCut: true, canCopy: true, canPaste: true, canSelectAll: true } },
    { mac: false },
  )
  assert.deepEqual(
    winEditable.map((item) => item.role || item.type),
    ['cut', 'copy', 'paste', 'separator', 'selectAll'],
  )

  const nonEditableSelected = mainShell.buildEditableContextMenuTemplate({ isEditable: false, selectionText: 'hello', editFlags: { canCopy: true } })
  assert.deepEqual(nonEditableSelected, [{ role: 'copy', enabled: true }])

  const nonEditableBlank = mainShell.buildEditableContextMenuTemplate({ isEditable: false, selectionText: '   ', editFlags: {} })
  assert.deepEqual(nonEditableBlank, [])

  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.cjs'), 'utf8')
  assert.match(src, /win\.webContents\.on\('before-input-event'/, 'main BrowserWindow must wire macOS Cmd+V before-input-event safeguard')
  assert.match(src, /win\.webContents\.on\('context-menu'/, 'main BrowserWindow must wire native editable context-menu')
})

// =========================================================================
// 8. Cold-Start Shell Boot (Fresh Install Without preferences.json)
// =========================================================================

test('main-shell: startDesktopShell boots cleanly on fresh install without preferences.json and respects saved menu lang', async () => {
  async function bootWithPrefs({ prefsContent, preferredLanguages }) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-cold-start-'))
    const userDataDir = path.join(tmpDir, 'userData')
    fs.mkdirSync(userDataDir, { recursive: true })
    if (prefsContent !== null) {
      fs.writeFileSync(path.join(userDataDir, 'preferences.json'), prefsContent, 'utf8')
    }

    let menuTemplate = null
    let resolveReady
    const readyPromise = new Promise((r) => { resolveReady = r })
    const appEmitter = new EventEmitter()
    const fakeApp = Object.assign(appEmitter, {
      isPackaged: false,
      commandLine: { appendSwitch() {} },
      getPath: (key) => (key === 'userData' ? userDataDir : tmpDir),
      setPath() {},
      getAppPath: () => path.join(__dirname, '..'),
      getVersion: () => '0.1.5-test',
      getPreferredSystemLanguages: () => preferredLanguages,
      getLocale: () => preferredLanguages[0] || 'en-US',
      setAsDefaultProtocolClient() {},
      requestSingleInstanceLock: () => true,
      whenReady: () => readyPromise,
      setBadgeCount() {},
      quit() {},
      exit() {},
    })

    class FakeBrowserWindow extends EventEmitter {
      constructor() {
        super()
        this.webContents = Object.assign(new EventEmitter(), {
          mainFrame: { url: 'http://127.0.0.1:19999/' },
          setWindowOpenHandler() {},
          setBackgroundThrottling() {},
          send() {},
          executeJavaScript: () => Promise.resolve(),
          reloadIgnoringCache() {},
        })
      }
      isDestroyed() { return false }
      isMinimized() { return false }
      isMaximized() { return false }
      isFullScreen() { return false }
      getNormalBounds() { return { x: 0, y: 0, width: 1200, height: 800 } }
      getBounds() { return { x: 0, y: 0, width: 1200, height: 800 } }
      setBounds() {}
      setBackgroundColor() {}
      setTitleBarOverlay() {}
      setVisibleOnAllWorkspaces() {}
      setAlwaysOnTop() {}
      setIgnoreMouseEvents() {}
      maximize() {}
      unmaximize() {}
      setFullScreen() {}
      show() {}
      hide() {}
      focus() {}
      restore() {}
      close() {}
      destroy() {}
      loadURL() { return Promise.resolve() }
      loadFile() { return Promise.resolve() }
    }

    const fakeElectron = {
      app: fakeApp,
      BrowserWindow: FakeBrowserWindow,
      Menu: {
        buildFromTemplate: (tpl) => tpl,
        setApplicationMenu: (tpl) => { menuTemplate = tpl },
      },
      Notification: { isSupported: () => false },
      Tray: class extends EventEmitter {
        setToolTip() {}
        popUpContextMenu() {}
        destroy() {}
        isDestroyed() { return false }
      },
      globalShortcut: { register: () => true, unregister() {}, unregisterAll() {} },
      ipcMain: { on() {}, handle() {}, removeListener() {}, removeHandler() {} },
      nativeImage: {
        createFromPath: () => ({ isEmpty: () => true, setTemplateImage() {}, addRepresentation() {}, resize() { return this } }),
        createFromBuffer: () => ({ isEmpty: () => false, setTemplateImage() {}, addRepresentation() {}, resize() { return this } }),
        createEmpty: () => ({ isEmpty: () => true, setTemplateImage() {} }),
      },
      nativeTheme: Object.assign(new EventEmitter(), { shouldUseDarkColors: false }),
      powerMonitor: new EventEmitter(),
      screen: Object.assign(new EventEmitter(), {
        getPrimaryDisplay: () => ({ id: 1, workArea: { x: 0, y: 0, width: 1440, height: 900 } }),
        getAllDisplays: () => [{ id: 1, workArea: { x: 0, y: 0, width: 1440, height: 900 } }],
      }),
      shell: { openExternal() {}, openPath: () => Promise.resolve('') },
      session: {
        defaultSession: {
          setPermissionRequestHandler() {},
          setPermissionCheckHandler() {},
          webRequest: { onHeadersReceived() {} },
        },
      },
      dialog: { showErrorBox() {}, showOpenDialog: () => Promise.resolve({ canceled: true, filePaths: [] }) },
      safeStorage: { isEncryptionAvailable: () => false },
      clipboard: { writeText() {} },
      systemPreferences: { getMediaAccessStatus: () => 'granted', askForMediaAccess: () => Promise.resolve(true) },
      desktopCapturer: { getSources: () => Promise.resolve([]) },
      utilityProcess: { fork() { throw new Error('unused') } },
    }

    const fakeSetup = {
      prepareShell: () => Promise.resolve('http://127.0.0.1:19999'),
      restoreAdapters: () => Promise.resolve(),
      status: () => Promise.resolve({}),
      shutdown: () => Promise.resolve(),
      forceTerminateChildren() {},
      localDeviceId: () => 'dev-test',
      resolveRelayTerminal: () => null,
      gatewayTarget: () => null,
      secretStore: { get: () => null, set: () => true, remove: () => true },
      remote: {},
    }

    const beforeListeners = new Set(process.listeners('unhandledRejection'))
    const origLoad = Module._load
    const mainPath = require.resolve('../src/main.cjs')
    const setupPath = require.resolve('../src/setup.cjs')
    const updaterPath = require.resolve('../src/updater.cjs')
    const serverUpdaterPath = require.resolve('../src/server-updater.cjs')
    const savedNoAutostart = process.env.AA_MAIN_NO_AUTOSTART
    const hadResourcesPath = Object.prototype.hasOwnProperty.call(process, 'resourcesPath')
    const savedResourcesPath = process.resourcesPath
    process.env.AA_MAIN_NO_AUTOSTART = '1'
    process.resourcesPath = tmpDir
    delete require.cache[mainPath]

    Module._load = function (req, parent, isMain) {
      if (req === 'electron') return fakeElectron
      const resolved = (() => {
        try { return Module._resolveFilename(req, parent, isMain) } catch { return null }
      })()
      if (resolved === setupPath) return { createSetupRuntime: () => fakeSetup }
      if (resolved === updaterPath) {
        return {
          createAppUpdater: () => ({
            getState: () => ({}),
            startAutoCheck() {},
            stopAutoCheck() {},
            shutdown() {},
          }),
        }
      }
      if (resolved === serverUpdaterPath) {
        return {
          createServerUpdater: () => ({
            isUpgrading: () => false,
            getServerContext: () => ({}),
          }),
        }
      }
      return origLoad.apply(this, arguments)
    }

    try {
      const freshMain = require(mainPath)
      freshMain.startDesktopShell()
      resolveReady()
      // Let app.whenReady().then(...) complete buildMenu()
      await new Promise((r) => setTimeout(r, 30))
      fakeApp.emit('before-quit', { preventDefault() {} })
      fakeApp.emit('will-quit')
      await new Promise((r) => setTimeout(r, 10))
      return menuTemplate
    } finally {
      Module._load = origLoad
      delete require.cache[mainPath]
      if (savedNoAutostart === undefined) delete process.env.AA_MAIN_NO_AUTOSTART
      else process.env.AA_MAIN_NO_AUTOSTART = savedNoAutostart
      if (hadResourcesPath) process.resourcesPath = savedResourcesPath
      else delete process.resourcesPath
      for (const fn of process.listeners('unhandledRejection')) {
        if (!beforeListeners.has(fn)) process.removeListener('unhandledRejection', fn)
      }
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  }

  // Case 1: Fresh install (no preferences.json at all) on zh-CN OS -> must NOT crash and must build Chinese menu
  const zhMenu = await bootWithPrefs({ prefsContent: null, preferredLanguages: ['zh-CN', 'en-US'] })
  assert.ok(Array.isArray(zhMenu), 'expected application menu template on fresh install')
  assert.ok(zhMenu.some((m) => m.label === '文件'), `expected zh File menu on fresh zh-CN install, got ${JSON.stringify(zhMenu.map((m) => m.label))}`)

  // Case 2: Saved preferences.json overrides OS locale -> must build English menu on zh-CN OS
  const enMenu = await bootWithPrefs({ prefsContent: JSON.stringify({ lang: 'en' }), preferredLanguages: ['zh-CN'] })
  assert.ok(Array.isArray(enMenu), 'expected application menu template when preferences.json exists')
  assert.ok(enMenu.some((m) => m.label === 'File'), `expected en File menu when prefs lang=en, got ${JSON.stringify(enMenu.map((m) => m.label))}`)
})

// Regression: updater downloads used Node's global fetch, which ignores the OS
// system proxy. Electron's net.request honours the OS system proxy / PAC / WPAD
// while surfacing 3xx redirects via the 'redirect' event (unlike net.fetch with
// redirect:'manual', which throws 'Redirect was cancelled' in Electron 44).
test('main-shell: createSystemProxyFetch routes via net.request with manual 302 redirects, streaming, abort, and fallbacks', async () => {
  assert.equal(typeof mainShell.createSystemProxyFetch, 'function')

  const calls = []
  const fakeNet = {
    request(opts) {
      calls.push(opts)
      const req = new EventEmitter()
      req.aborted = false
      req.followed = false
      req.abort = () => {
        req.aborted = true
        // Simulate Chromium emitting a cancellation error + close after aborting a manual redirect.
        queueMicrotask(() => {
          req.emit('error', new Error('Redirect was cancelled'))
          req.emit('close')
        })
      }
      req.followRedirect = () => { req.followed = true }
      req.end = () => {
        // Mirror Electron 44 ClientRequest (Writable): 'finish' + 'close' fire on request-body end BEFORE response/redirect.
        queueMicrotask(() => {
          req.emit('finish')
          req.emit('close')
        })
        queueMicrotask(() => {
          if (opts.url.endsWith('/release.zip')) {
            req.emit('redirect', 302, 'GET', 'https://release-assets.githubusercontent.com/anywhereai.zip', {
              location: ['https://release-assets.githubusercontent.com/anywhereai.zip'],
            })
            return
          }
          if (opts.url.endsWith('/empty')) {
            const res = new EventEmitter()
            res.statusCode = 204
            res.statusMessage = 'No Content'
            res.headers = {}
            req.emit('response', res)
            return
          }
          if (opts.url.endsWith('/drop')) {
            const res = new EventEmitter()
            res.statusCode = 200
            res.statusMessage = 'OK'
            res.headers = { 'content-length': '100' }
            req.emit('response', res)
            queueMicrotask(() => {
              res.emit('data', Buffer.from('partial'))
              res.emit('aborted')
            })
            return
          }
          if (opts.url.endsWith('/slow')) {
            const res = new EventEmitter()
            res.statusCode = 200
            res.statusMessage = 'OK'
            res.headers = {}
            req.emit('response', res)
            queueMicrotask(() => res.emit('data', Buffer.from('chunk-1')))
            return
          }
          const res = new EventEmitter()
          res.statusCode = 200
          res.statusMessage = 'OK'
          res.headers = { 'content-length': '11', 'content-type': 'application/octet-stream' }
          req.emit('response', res)
          queueMicrotask(() => {
            res.emit('data', Buffer.from('hello '))
            res.emit('data', Buffer.from('world'))
            res.emit('end')
          })
        })
      }
      return req
    },
  }

  let ready = true
  const fallbackCalls = []
  const fallback = async (input, init) => {
    fallbackCalls.push([input, init])
    return new Response('fallback', { status: 200 })
  }
  const fetchImpl = mainShell.createSystemProxyFetch(fakeNet, fallback, { isReady: () => ready })

  // 1. Manual 302 redirect returns 302 + Location header (never throws 'Redirect was cancelled').
  const r302 = await fetchImpl('https://github.com/Fanzy27/AnywhereAI/releases/download/v0.1.6/release.zip', {
    method: 'GET',
    headers: { accept: 'application/octet-stream' },
    redirect: 'manual',
  })
  assert.equal(r302.status, 302)
  assert.equal(r302.ok, false)
  assert.equal(r302.headers.get('location'), 'https://release-assets.githubusercontent.com/anywhereai.zip')
  assert.equal(r302.body, null)
  assert.equal(calls[0].method, 'GET')
  assert.equal(calls[0].redirect, 'manual')
  assert.equal(calls[0].credentials, 'omit', 'public update downloads must not attach session cookies')
  assert.equal(calls[0].useSessionCookies, false)
  assert.equal(calls[0].bypassCustomProtocolHandlers, true)
  assert.equal(calls[0].headers.accept, 'application/octet-stream')

  // 2. Final 200 OK response streams cleanly through Readable.fromWeb(res.body).
  const r200 = await fetchImpl(r302.headers.get('location'), { method: 'GET', redirect: 'manual' })
  assert.equal(r200.status, 200)
  assert.equal(r200.ok, true)
  assert.equal(r200.headers.get('content-length'), '11')
  assert.equal(typeof r200.body.getReader, 'function')
  const chunks = []
  for await (const chunk of Readable.fromWeb(r200.body)) chunks.push(Buffer.from(chunk))
  assert.equal(Buffer.concat(chunks).toString('utf8'), 'hello world')

  // 3. Null-body status (204) constructs a valid Response cleanly.
  const r204 = await fetchImpl('https://example.com/empty', { method: 'GET', redirect: 'manual' })
  assert.equal(r204.status, 204)
  assert.equal(r204.body, null)

  // 4. Mid-stream network drop fails the stream instead of silently truncating.
  const rDrop = await fetchImpl('https://example.com/drop', { method: 'GET', redirect: 'manual' })
  await assert.rejects(async () => {
    for await (const _chunk of Readable.fromWeb(rDrop.body)) { /* consume */ }
  }, /aborted/i)

  // 5. AbortSignal pre-aborted & mid-stream abort reject/fail cleanly.
  const preAborted = new AbortController()
  preAborted.abort(new Error('cancelled before start'))
  await assert.rejects(
    fetchImpl('https://example.com/final', { method: 'GET', redirect: 'manual', signal: preAborted.signal }),
    /cancelled before start/,
  )

  const midCtl = new AbortController()
  const rSlow = await fetchImpl('https://example.com/slow', { method: 'GET', redirect: 'manual', signal: midCtl.signal })
  const reader = rSlow.body.getReader()
  const first = await reader.read()
  assert.equal(Buffer.from(first.value).toString('utf8'), 'chunk-1')
  midCtl.abort(new Error('user stopped download'))
  await assert.rejects(reader.read(), /user stopped download/)

  // 6. Before app.isReady() -> falls back to fallbackFetch instead of crashing Electron net.
  ready = false
  const rFallback = await fetchImpl('https://example.com/early', { method: 'GET', redirect: 'manual' })
  assert.equal(await rFallback.text(), 'fallback')
  assert.equal(fallbackCalls.length, 1)

  // 7. No net.request (tests / non-Electron hosts): fall back directly to fallbackFetch.
  assert.equal(mainShell.createSystemProxyFetch(null, fallback), fallback)
  assert.equal(mainShell.createSystemProxyFetch({}, fallback), fallback)
  assert.equal(mainShell.createSystemProxyFetch({ fetch: async () => ({}) }, fallback), fallback)

  // 8. Both updaters in the shell are wired with the proxy-aware fetch.
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.cjs'), 'utf8')
  assert.match(src, /const updaterFetch = createSystemProxyFetch\(net\b/)
  assert.equal((src.match(/fetchImpl: updaterFetch/g) || []).length, 2, 'app updater and web hot updater both use updaterFetch')
})

// =========================================================================
// 9. macOS Traffic-Light Safe Area & Fullscreen State Synchronization
// =========================================================================

test('main-shell: isWindowFullscreen handles normal, native fullscreen, simple fullscreen, destroyed, and throwing windows', () => {
  assert.equal(typeof mainShell.isWindowFullscreen, 'function')
  assert.equal(mainShell.isWindowFullscreen(null), false)
  assert.equal(mainShell.isWindowFullscreen({ isDestroyed: () => true, isFullScreen: () => true }), false)
  assert.equal(mainShell.isWindowFullscreen({ isDestroyed: () => false, isFullScreen: () => false, isSimpleFullScreen: () => false }), false)
  assert.equal(mainShell.isWindowFullscreen({ isDestroyed: () => false, isFullScreen: () => true, isSimpleFullScreen: () => false }), true)
  assert.equal(mainShell.isWindowFullscreen({ isDestroyed: () => false, isFullScreen: () => false, isSimpleFullScreen: () => true }), true)
  assert.equal(mainShell.isWindowFullscreen({ isDestroyed: () => false, isFullScreen: () => { throw new Error('gone') } }), false)

  // macOS inset must match between main.cjs and preload.cjs and clear macOS 26/27 wider traffic lights (~74px).
  const mainSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.cjs'), 'utf8')
  const preloadSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'preload.cjs'), 'utf8')
  const mainInset = mainSrc.match(/const INSET_LEFT = MAC \? (\d+) : 8/)
  const preloadInset = preloadSrc.match(/insetLeft:\s*MAC \? (\d+) : 8/)
  assert.ok(mainInset && preloadInset, 'main.cjs and preload.cjs must declare MAC INSET_LEFT')
  assert.equal(mainInset[1], preloadInset[1], 'main.cjs and preload.cjs MAC INSET_LEFT must stay in sync')
  assert.ok(Number(mainInset[1]) >= 78, `macOS INSET_LEFT (${mainInset[1]}) must clear Liquid Glass traffic lights (~74px)`)

  // Fullscreen sync must cover reload (did-finish-load), hide/show, restore, native & HTML fullscreen.
  for (const evt of ['did-finish-load', 'show', 'restore', 'enter-full-screen', 'leave-full-screen', 'enter-html-full-screen', 'leave-html-full-screen']) {
    assert.ok(mainSrc.includes(`'${evt}'`), `main.cjs must sync fullscreen on ${evt}`)
  }
})

test('preload: aaNative.onFullscreen updates cachedFullscreen before callbacks and deduplicates redundant sync events', () => {
  const preloadPath = path.join(__dirname, '..', 'src', 'preload.cjs')
  const exposed = {}
  const ipcListeners = new Map()
  let syncCalls = 0
  let mockMainFs = false

  const fakeElectron = {
    contextBridge: {
      exposeInMainWorld: (key, val) => { exposed[key] = val },
    },
    ipcRenderer: {
      on: (ch, fn) => {
        if (!ipcListeners.has(ch)) ipcListeners.set(ch, new Set())
        ipcListeners.get(ch).add(fn)
      },
      removeListener: (ch, fn) => { ipcListeners.get(ch)?.delete(fn) },
      send: () => {},
      sendSync: (ch) => {
        if (ch === 'aa:version') return '0.1.7'
        if (ch === 'aa:is-fullscreen') { syncCalls += 1; return mockMainFs }
        return null
      },
      invoke: async () => ({ ok: true }),
    },
  }

  const origLoad = Module._load
  delete require.cache[require.resolve(preloadPath)]
  Module._load = function (request, parent, isMain) {
    if (request === 'electron') return fakeElectron
    return origLoad.call(this, request, parent, isMain)
  }
  try {
    require(preloadPath)
  } finally {
    Module._load = origLoad
    delete require.cache[require.resolve(preloadPath)]
  }

  const native = exposed.aaNative
  assert.ok(native, 'preload must expose aaNative')
  assert.equal(native.isFullscreen(), false)
  assert.equal(syncCalls, 1)

  const seen = []
  const off = native.onFullscreen((on) => {
    // Cache must already reflect the new state inside the callback so isFullscreen() is never stale.
    seen.push({ arg: on, cached: native.isFullscreen() })
  })

  const emitFs = (val) => {
    for (const fn of ipcListeners.get('aa:fullscreen') || []) fn({}, val)
  }

  // Redundant false sync (e.g. did-finish-load / show when already false) must not spam callbacks.
  emitFs(false)
  assert.deepEqual(seen, [])

  // Enter fullscreen -> callback receives true and isFullscreen() already returns true.
  emitFs(true)
  assert.deepEqual(seen, [{ arg: true, cached: true }])
  assert.equal(native.isFullscreen(), true)

  // Duplicate true ignored.
  emitFs(true)
  assert.equal(seen.length, 1)

  // Leave fullscreen -> callback receives false and isFullscreen() already returns false.
  emitFs(false)
  assert.deepEqual(seen, [
    { arg: true, cached: true },
    { arg: false, cached: false },
  ])
  assert.equal(native.isFullscreen(), false)

  // Unsubscribe stops notifications.
  off()
  emitFs(true)
  assert.equal(seen.length, 2)
  assert.equal(native.isFullscreen(), true)
})
