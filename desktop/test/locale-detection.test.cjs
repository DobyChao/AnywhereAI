'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const os = require('node:os')
const path = require('node:path')
const fs = require('node:fs')

const {
  classifyLocaleTag,
  getDesktopSystemLocales,
  detectDesktopLangFromLocales,
  resolveDesktopInitialLang,
} = require('../src/locale.cjs')
const { createTrayPopoverManager } = require('../src/tray-popover.cjs')
const { createDesktopPetManager } = require('../src/desktop-pet.cjs')

test('desktop locale detection maps all Greater China locales to zh and respects OS preferred language order', () => {
  for (const tag of ['zh', 'zh-CN', 'zh-Hans-CN', 'zh-HK', 'zh-Hant-HK', 'zh-MO', 'zh-Hant-MO', 'zh-TW', 'zh-Hant-TW', 'zh-SG', 'yue-Hant-HK']) {
    assert.equal(classifyLocaleTag(tag), 'zh', `Expected ${tag} -> zh`)
    assert.equal(detectDesktopLangFromLocales([tag, 'en-US']), 'zh')
  }

  // System language first: English OS language wins even when region is HK/CN or zh is secondary
  assert.equal(detectDesktopLangFromLocales(['en-US', 'zh-Hans-CN']), 'en')
  assert.equal(detectDesktopLangFromLocales(['en-HK', 'zh-Hant-HK']), 'en')
  assert.equal(detectDesktopLangFromLocales(['en-CN']), 'en')

  // Preferred list fallback when #1 is unsupported
  assert.equal(detectDesktopLangFromLocales(['ja-JP', 'zh-TW']), 'zh')
  assert.equal(detectDesktopLangFromLocales(['fr-FR']), 'en')
  assert.equal(detectDesktopLangFromLocales(['bo-CN']), 'zh')

  // App preferred languages take precedence over Electron fallback app.getLocale()
  const mockApp = {
    getPreferredSystemLanguages: () => ['zh-Hant-HK', 'en-HK'],
    getLocale: () => 'en-US',
  }
  const collected = getDesktopSystemLocales(mockApp)
  assert.equal(collected[0], 'zh-Hant-HK')
  assert.equal(resolveDesktopInitialLang({ app: mockApp, rawPrefs: null }), 'zh')

  // Saved user preference overrides OS locale
  assert.equal(resolveDesktopInitialLang({ app: mockApp, rawPrefs: JSON.stringify({ lang: 'en' }) }), 'en')
  // Malformed prefs JSON gracefully falls back to OS locale
  assert.equal(resolveDesktopInitialLang({ app: mockApp, rawPrefs: '{bad json' }), 'zh')

  // Null / primitive / omitted options must never throw a destructuring TypeError
  for (const badInput of [undefined, null, '', '{"lang":"zh"}', 42, false]) {
    const res = resolveDesktopInitialLang(badInput)
    assert.ok(res === 'zh' || res === 'en', `Expected valid lang for input ${String(badInput)}, got ${res}`)
  }
})

test('trayPopover and desktopPet honor initialLang and update cleanly via setLang()', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aa-locale-test-'))
  try {
    let lastMenuTemplate = null
    const trayListeners = new Map()
    const MockWin = class {
      constructor() {
        this.webContents = { on() {}, send() {}, setWindowOpenHandler() {} }
      }
      on() {}
      once() {}
      loadFile() { return Promise.resolve() }
      setVisibleOnAllWorkspaces() {}
      setAlwaysOnTop() {}
      setIgnoreMouseEvents() {}
      isDestroyed() { return false }
      isVisible() { return false }
      hide() {}
      destroy() {}
    }
    const trayMgr = createTrayPopoverManager({
      app: { getPath: () => tmpDir },
      BrowserWindow: MockWin,
      Menu: { buildFromTemplate: (tpl) => { lastMenuTemplate = tpl; return tpl } },
      Tray: class {
        setToolTip() {}
        on(evt, fn) { trayListeners.set(evt, fn) }
        popUpContextMenu() {}
        destroy() {}
        isDestroyed() { return false }
      },
      nativeImage: {
        createFromBuffer: () => ({ isEmpty: () => false, setTemplateImage() {}, resize() { return this } }),
        createEmpty: () => ({ isEmpty: () => true, setTemplateImage() {} }),
      },
      nativeTheme: { shouldUseDarkColors: false, on() {}, removeListener() {} },
      screen: { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 800 } }) },
      ipcMain: { handle() {}, on() {}, removeHandler() {}, removeListener() {} },
      trusted: () => {},
      getMainWindow: () => null,
      showWindow: () => {},
      capture: () => {},
      quitApp: () => {},
      isPetEnabled: () => false,
      togglePet: () => {},
      loadBuildImage: () => ({ isEmpty: () => false, setTemplateImage() {}, resize() { return this } }),
      shortcut: 'CommandOrControl+J',
      initialLang: 'en',
    })
    assert.equal(typeof trayMgr.setLang, 'function')
    trayMgr.createTray()
    trayListeners.get('right-click')?.()
    assert.ok(Array.isArray(lastMenuTemplate))
    assert.equal(lastMenuTemplate[0].label, 'Open AnywhereAI')

    trayMgr.setLang('zh')
    trayListeners.get('right-click')?.()
    assert.equal(lastMenuTemplate[0].label, '打开 AnywhereAI')

    trayMgr.setLang('en')
    trayListeners.get('right-click')?.()
    assert.equal(lastMenuTemplate[0].label, 'Open AnywhereAI')
    trayMgr.shutdown()

    const petMgr = createDesktopPetManager({
      app: { getPath: () => tmpDir, on() {}, removeListener() {} },
      BrowserWindow: class {},
      screen: {
        getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 800 } }),
        getAllDisplays: () => [],
        on() {},
        removeListener() {},
      },
      ipcMain: { handle() {}, on() {}, removeHandler() {}, removeListener() {} },
      dialog: {},
      desktopCapturer: {},
      clipboard: {},
      nativeImage: {},
      systemPreferences: {},
      shell: {},
      openExternal: () => {},
      trusted: () => {},
      getMainWindow: () => null,
      showWindow: () => {},
      capture: () => {},
      onConfigChange: () => {},
      initialLang: 'en',
    })
    assert.equal(typeof petMgr.setLang, 'function')
    petMgr.setLang('zh')
    petMgr.setLang('en')
    petMgr.shutdown()
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
})
