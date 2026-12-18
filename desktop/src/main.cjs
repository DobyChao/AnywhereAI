// AnywhereAI desktop shell (Electron): macOS / Windows / Linux.
// This shell hosts the web UI and adds what a browser can't: tray, global shortcut, native notifications, dock badge, single instance.
// It is also the window chrome: the OS title bar is hidden and the web UI draws one continuous drag strip at the top
// (macOS traffic lights / Windows-Linux caption buttons blend into it — see docs/shell-cache-titlebar.md).
// Later it also hosts the device node (tools the Super Agent can call on this computer) — see design doc §3.2.
const path = require('node:path')
const fs = require('node:fs')

const MAC = process.platform === 'darwin'
const STRIP_H = 38                 // height of the web drag strip == window controls overlay height
const INSET_LEFT = MAC ? 80 : 8    // macOS: clear traffic lights (x=14; macOS 14/15 ~66px, macOS 26/27 ~74px + buffer)
const INSET_RIGHT = MAC ? 8 : 146  // Windows/Linux: clear the caption buttons drawn by titleBarOverlay (3 × ~46px + slack)
const MIN_WIN_W = 380
const MIN_WIN_H = 560
const DEFAULT_WIN_W = 1280
const DEFAULT_WIN_H = 820
const DEFAULT_CAPTURE_SHORTCUT = 'CommandOrControl+Shift+Space'
const FALLBACK_CAPTURE_SHORTCUTS = ['CommandOrControl+Alt+Shift+Space', 'CommandOrControl+Shift+J']

const HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i
const SAFE_HASH_RE = /^#\/[^\s\x00-\x1f]{0,480}$/
const ALLOWED_DEEP_PAGES = new Set(['today', 'inbox', 'chat', 'calendar', 'docs', 'sources', 'settings'])
const CONNECT_CODE_RE = /^[A-Za-z0-9-]{4,64}$/

// ---------- pure shell helpers (exported for unit tests; zero Electron dependency) ----------
function isWindowFullscreen(targetWin) {
  if (!targetWin || targetWin.isDestroyed?.()) return false
  try {
    if (targetWin.isFullScreen?.()) return true
    if (typeof targetWin.isSimpleFullScreen === 'function' && targetWin.isSimpleFullScreen()) return true
  } catch { /* ignore destroyed window */ }
  return false
}

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304])

function toFetchHeaders(rawHeaders, fallbackLocation) {
  const headers = new Headers()
  if (rawHeaders && typeof rawHeaders === 'object') {
    for (const [key, val] of Object.entries(rawHeaders)) {
      if (!key || val == null) continue
      if (Array.isArray(val)) {
        for (const item of val) {
          if (item != null) {
            try { headers.append(key, String(item)) } catch { /* ignore invalid header */ }
          }
        }
      } else {
        try { headers.append(key, String(val)) } catch { /* ignore invalid header */ }
      }
    }
  }
  if (typeof fallbackLocation === 'string' && fallbackLocation && !headers.get('location')) {
    try { headers.set('location', fallbackLocation) } catch { /* ignore */ }
  }
  return headers
}

function makeAbortError(signal) {
  const reason = signal?.reason
  if (reason instanceof Error) return reason
  const err = new Error(typeof reason === 'string' && reason ? reason : 'The operation was aborted')
  err.name = 'AbortError'
  return err
}

// Node's global fetch (undici) ignores the OS system proxy, so updater downloads
// crawl or fail on proxied networks (e.g. Windows system proxy). Electron's
// `net.request` goes through Chromium's network stack (honouring system proxy /
// PAC / WPAD) AND exposes HTTP redirects via its `'redirect'` event — unlike
// `net.fetch(..., { redirect: 'manual' })`, which throws `Redirect was cancelled`
// on 302 responses (e.g. GitHub Releases asset downloads) in Electron 44.
// Wrap `net.request` as the fetchImpl the updaters already accept; fall back to
// global fetch when `net` is unavailable or before Electron `app.isReady()`.
function createSystemProxyFetch(netModule, fallbackFetch = globalThis.fetch, opts = {}) {
  if (!netModule || typeof netModule.request !== 'function') return fallbackFetch
  const isReady = typeof opts?.isReady === 'function' ? opts.isReady : null

  return (input, init = {}) => {
    if (isReady && !isReady()) return fallbackFetch(input, init)

    const url = typeof input === 'string' ? input : String(input?.url ?? input ?? '')
    const method = String(init?.method || 'GET').toUpperCase()
    const redirect = init?.redirect || 'follow'
    const signal = init?.signal
    if (signal?.aborted) return Promise.reject(makeAbortError(signal))

    const reqHeaders = {}
    if (init?.headers) {
      try {
        new Headers(init.headers).forEach((value, key) => {
          reqHeaders[key] = value
        })
      } catch { /* ignore malformed headers */ }
    }

    return new Promise((resolve, reject) => {
      let settled = false
      let streamController = null
      let streamClosed = false

      let req
      try {
        const reqOpts = {
          method,
          url,
          redirect,
          // Update artifacts are public downloads: never attach session cookies,
          // and never let a custom protocol handler intercept the request.
          credentials: 'omit',
          useSessionCookies: false,
          bypassCustomProtocolHandlers: true,
        }
        if (Object.keys(reqHeaders).length > 0) reqOpts.headers = reqHeaders
        if (typeof init?.cache === 'string') reqOpts.cache = init.cache
        req = netModule.request(reqOpts)
      } catch (err) {
        reject(err)
        return
      }

      const detachAbort = () => {
        if (signal && typeof signal.removeEventListener === 'function') {
          try { signal.removeEventListener('abort', onAbort) } catch { /* ignore */ }
        }
      }

      const safeAbortReq = () => {
        try { req.abort() } catch { /* ignore */ }
      }

      const failStream = (err) => {
        if (streamClosed) return
        streamClosed = true
        detachAbort()
        try { streamController?.error(err) } catch { /* ignore */ }
      }

      const closeStream = () => {
        if (streamClosed) return
        streamClosed = true
        detachAbort()
        try { streamController?.close() } catch { /* ignore */ }
      }

      const onAbort = () => {
        const err = makeAbortError(signal)
        safeAbortReq()
        if (!settled) {
          settled = true
          streamClosed = true
          detachAbort()
          reject(err)
        } else {
          failStream(err)
        }
      }

      if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onAbort, { once: true })
      }

      req.on('redirect', (statusCode, _redirectMethod, redirectUrl, responseHeaders) => {
        if (settled) return
        if (redirect === 'manual') {
          settled = true
          streamClosed = true
          detachAbort()
          const status = Number(statusCode)
          if (!Number.isInteger(status) || status < 300 || status > 399) {
            safeAbortReq()
            reject(new Error(`Invalid redirect status: ${statusCode}`))
            return
          }
          const headers = toFetchHeaders(responseHeaders, redirectUrl)
          safeAbortReq()
          resolve(new Response(null, { status, headers }))
          return
        }
        if (redirect === 'error') {
          settled = true
          streamClosed = true
          detachAbort()
          safeAbortReq()
          reject(new TypeError('Redirect blocked'))
          return
        }
        try {
          req.followRedirect()
        } catch (err) {
          settled = true
          streamClosed = true
          detachAbort()
          reject(err)
        }
      })

      req.on('response', (response) => {
        if (settled) return
        settled = true
        const status = Number(response?.statusCode)
        if (!Number.isInteger(status) || status < 200 || status > 599) {
          streamClosed = true
          detachAbort()
          safeAbortReq()
          reject(new Error(`Invalid HTTP status: ${response?.statusCode}`))
          return
        }
        const statusText = typeof response?.statusMessage === 'string' ? response.statusMessage : ''
        const headers = toFetchHeaders(response?.headers)

        if (method === 'HEAD' || NULL_BODY_STATUSES.has(status)) {
          streamClosed = true
          detachAbort()
          resolve(new Response(null, { status, statusText, headers }))
          return
        }

        const body = new ReadableStream({
          start(controller) {
            streamController = controller
            // Electron IncomingMessage requires 'end' to be attached before 'data'.
            response.on('end', () => {
              closeStream()
            })
            response.on('error', (err) => {
              failStream(err instanceof Error ? err : new Error(String(err || 'Response stream error')))
            })
            response.on('aborted', () => {
              failStream(signal?.aborted ? makeAbortError(signal) : new Error('Response stream aborted'))
            })
            response.on('data', (chunk) => {
              if (streamClosed) return
              try {
                controller.enqueue(chunk instanceof Uint8Array ? chunk : Buffer.from(chunk))
              } catch (err) {
                failStream(err instanceof Error ? err : new Error(String(err)))
                safeAbortReq()
              }
            })
          },
          cancel() {
            streamClosed = true
            detachAbort()
            safeAbortReq()
          },
        })

        resolve(new Response(body, { status, statusText, headers }))
      })

      req.on('error', (err) => {
        const errorObj = err instanceof Error ? err : new Error(String(err || 'Network request failed'))
        if (!settled) {
          settled = true
          streamClosed = true
          detachAbort()
          reject(errorObj)
        } else {
          failStream(errorObj)
        }
      })

      req.on('abort', () => {
        if (!settled) {
          settled = true
          streamClosed = true
          detachAbort()
          reject(makeAbortError(signal))
        } else {
          failStream(signal?.aborted ? makeAbortError(signal) : new Error('Network request aborted'))
        }
      })

      try {
        if (init?.body != null) req.write(init.body)
        req.end()
      } catch (err) {
        if (!settled) {
          settled = true
          streamClosed = true
          detachAbort()
          reject(err)
        }
      }
    })
  }
}

function parseWindowState(raw) {
  let obj = raw
  if (typeof raw === 'string') {
    try { obj = JSON.parse(raw) } catch { return {} }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {}
  return obj
}

function isWindowReachableOnDisplay(b, workArea) {
  if (!b || !workArea) return false
  if (!Number.isFinite(b.x) || !Number.isFinite(b.y) || !Number.isFinite(b.width) || !Number.isFinite(b.height)) return false
  if (b.width <= 0 || b.height <= 0 || workArea.width <= 0 || workArea.height <= 0) return false
  // Titlebar/drag-strip top edge MUST sit inside or at the top of workArea (never stranded above the menu bar).
  const topReachable = b.y >= workArea.y && b.y <= workArea.y + workArea.height - 40
  const horizVisible = b.x + b.width > workArea.x + 80 && b.x < workArea.x + workArea.width - 80
  return topReachable && horizVisible
}

function clampSizeToWorkArea(rawW, rawH, workArea) {
  const waW = Number.isFinite(workArea?.width) && workArea.width > 0 ? Math.floor(workArea.width) : DEFAULT_WIN_W
  const waH = Number.isFinite(workArea?.height) && workArea.height > 0 ? Math.floor(workArea.height) : DEFAULT_WIN_H
  const minW = Math.min(MIN_WIN_W, waW)
  const minH = Math.min(MIN_WIN_H, waH)
  const baseW = typeof rawW === 'number' && Number.isFinite(rawW) && rawW > 0 ? Math.round(rawW) : DEFAULT_WIN_W
  const baseH = typeof rawH === 'number' && Number.isFinite(rawH) && rawH > 0 ? Math.round(rawH) : DEFAULT_WIN_H
  return {
    width: Math.max(minW, Math.min(waW, baseW)),
    height: Math.max(minH, Math.min(waH, baseH)),
  }
}

function resolveInitialWindowBounds(rawState, displays = [], primaryDisplay = null) {
  const st = parseWindowState(rawState)
  const primaryWa = primaryDisplay?.workArea || displays[0]?.workArea || { x: 0, y: 0, width: DEFAULT_WIN_W, height: DEFAULT_WIN_H }
  const hasCoords = typeof st.x === 'number' && Number.isFinite(st.x) && typeof st.y === 'number' && Number.isFinite(st.y)
  const hasRawSize = typeof st.width === 'number' && Number.isFinite(st.width) && st.width > 0
    && typeof st.height === 'number' && Number.isFinite(st.height) && st.height > 0

  let matchedDisplay = null
  if (hasCoords) {
    const probeW = hasRawSize ? Math.max(MIN_WIN_W, Math.round(st.width)) : DEFAULT_WIN_W
    const probeH = hasRawSize ? Math.max(MIN_WIN_H, Math.round(st.height)) : DEFAULT_WIN_H
    const probe = { x: Math.round(st.x), y: Math.round(st.y), width: probeW, height: probeH }
    matchedDisplay = displays.find((d) => isWindowReachableOnDisplay(probe, d?.workArea)) || null
  }

  const targetWa = matchedDisplay?.workArea || primaryWa
  const { width, height } = clampSizeToWorkArea(st.width, st.height, targetWa)

  let x
  let y
  if (matchedDisplay && hasCoords) {
    const minX = targetWa.x - width + Math.min(120, width)
    const maxX = targetWa.x + targetWa.width - Math.min(120, width)
    x = Math.max(minX, Math.min(maxX, Math.round(st.x)))
    const maxY = Math.max(targetWa.y, targetWa.y + targetWa.height - Math.min(80, height))
    y = Math.max(targetWa.y, Math.min(maxY, Math.round(st.y)))
  }

  return {
    width,
    height,
    x,
    y,
    maximized: st.maximized === true,
    fullscreen: st.fullscreen === true,
  }
}

function clampWindowBoundsToDisplays(bounds, displays = [], primaryDisplay = null) {
  const primaryWa = primaryDisplay?.workArea || displays[0]?.workArea || { x: 0, y: 0, width: DEFAULT_WIN_W, height: DEFAULT_WIN_H }
  const cur = parseWindowState(bounds)
  const matched = displays.find((d) => isWindowReachableOnDisplay(cur, d?.workArea))
  const wa = matched?.workArea || primaryWa
  const { width, height } = clampSizeToWorkArea(cur.width, cur.height, wa)
  const rawX = typeof cur.x === 'number' && Number.isFinite(cur.x) ? Math.round(cur.x) : wa.x + Math.round((wa.width - width) / 2)
  const rawY = typeof cur.y === 'number' && Number.isFinite(cur.y) ? Math.round(cur.y) : wa.y + Math.round((wa.height - height) / 2)
  const maxX = Math.max(wa.x, wa.x + wa.width - width)
  const maxY = Math.max(wa.y, wa.y + wa.height - height)
  return {
    x: Math.max(wa.x, Math.min(maxX, rawX)),
    y: Math.max(wa.y, Math.min(maxY, rawY)),
    width,
    height,
  }
}

function sanitizeTitleBarOverlay(opts, fallback = { color: '#ededed', symbolColor: '#141414' }) {
  const rawColor = typeof opts?.color === 'string' ? opts.color.trim() : ''
  const rawSym = typeof opts?.symbolColor === 'string' ? opts.symbolColor.trim() : ''
  const color = HEX_COLOR_RE.test(rawColor) ? rawColor : fallback.color
  const symbolColor = HEX_COLOR_RE.test(rawSym) ? rawSym : fallback.symbolColor
  const rawH = Number(opts?.height)
  const height = Number.isFinite(rawH) && rawH > 0 ? Math.max(28, Math.min(72, Math.round(rawH))) : STRIP_H
  return { color, symbolColor, height }
}

function normalizeBadgeCount(n) {
  const v = Number(n)
  if (!Number.isFinite(v) || v <= 0) return 0
  return Math.min(99, Math.floor(v))
}

function sanitizeNotificationPayload(title, body, hash, meta) {
  const safeTitle = typeof title === 'string' ? title.slice(0, 200) : ''
  const safeBody = typeof body === 'string' ? body.slice(0, 500) : ''
  const safeHash = typeof hash === 'string' && SAFE_HASH_RE.test(hash) ? hash : '#/inbox'
  const key = meta && typeof meta.key === 'string' ? meta.key.trim().slice(0, 180) : ''
  const tags = meta && Array.isArray(meta.tags)
    ? meta.tags.slice(0, 12).map((t) => (typeof t === 'string' ? t.trim().slice(0, 180) : '')).filter(Boolean)
    : []
  return { title: safeTitle, body: safeBody, hash: safeHash, key, tags }
}

function parseSafeDeepLink(rawUrl) {
  if (typeof rawUrl !== 'string') return null
  const trimmed = rawUrl.trim()
  if (!trimmed || trimmed.length > 2048 || /[\x00-\x1f\x7f\s]/.test(trimmed)) return null
  if (!/^anywhereai:\/\//i.test(trimmed)) return null
  let parsed
  try { parsed = new URL(trimmed) } catch { return null }
  if (parsed.protocol !== 'anywhereai:') return null
  if (parsed.username || parsed.password) return null
  const host = parsed.hostname.toLowerCase()
  if (host === 'connect') {
    const code = (parsed.searchParams.get('code') ?? parsed.searchParams.get('join') ?? '').trim()
    if (!CONNECT_CODE_RE.test(code)) return null
    const rawHub = (parsed.searchParams.get('url') ?? parsed.searchParams.get('hub') ?? '').trim()
    if (rawHub) {
      if (rawHub.length > 1024 || /[\x00-\x1f\x7f\s]/.test(rawHub)) return null
      let hubUrl
      try { hubUrl = new URL(rawHub) } catch { return null }
      if ((hubUrl.protocol !== 'https:' && hubUrl.protocol !== 'http:') || hubUrl.username || hubUrl.password) return null
    }
    return trimmed
  }
  if (host === 'open') {
    const page = (parsed.searchParams.get('page') ?? '').trim().toLowerCase()
    if (!ALLOWED_DEEP_PAGES.has(page)) return null
    const param = (parsed.searchParams.get('param') ?? '').trim()
    if (param) {
      if (param.length > 400 || /[\x00-\x1f\x7f]/.test(param)) return null
      if (/^(?:javascript|vbscript|data|file):/i.test(param)) return null
      if (/(?:\.|%2e){2}/i.test(param)) return null
      let decoded = param
      try { decoded = decodeURIComponent(param) } catch { decoded = param }
      if (/[\x00-\x1f\x7f]/.test(decoded) || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(decoded) || decoded.includes('..')) return null
      if (/^(?:javascript|vbscript|data|file):/i.test(decoded)) return null
    }
    return trimmed
  }
  return null
}

function extractDeepLinkFromArgv(argv = []) {
  for (const arg of argv) {
    const safe = parseSafeDeepLink(arg)
    if (safe) return safe
  }
  return null
}

function createDeepLinkCoordinator({ isAppReady, getWindow, showWindow }) {
  let pendingDeepLink = null
  return {
    seed(rawUrl) {
      const safe = parseSafeDeepLink(rawUrl)
      if (safe) pendingDeepLink = safe
      return safe
    },
    deliver(rawUrl) {
      const safe = parseSafeDeepLink(rawUrl)
      if (!safe) return false
      pendingDeepLink = safe
      if (!isAppReady?.()) return true
      showWindow?.()
      const w = getWindow?.()
      if (w && !w.isDestroyed() && !w.webContents.isLoading()) {
        pendingDeepLink = null
        try { w.webContents.send('aa:deep-link', safe) } catch { pendingDeepLink = safe }
      }
      return true
    },
    consume() {
      const url = pendingDeepLink
      pendingDeepLink = null
      return url
    },
    peek() {
      return pendingDeepLink
    },
  }
}

function createMainWindowCommandBuffer() {
  let pendingNavigate = null
  let pendingCapture = false
  const bound = new WeakSet()

  const flush = (w) => {
    if (!w || w.isDestroyed() || w.webContents.isLoading()) return
    if (pendingNavigate) {
      const hash = pendingNavigate
      pendingNavigate = null
      try { w.webContents.send('aa:navigate', hash) } catch { /* ignore */ }
    }
    if (pendingCapture) {
      pendingCapture = false
      try { w.webContents.send('aa:capture') } catch { /* ignore */ }
    }
  }

  return {
    bindWindow(w) {
      if (!w || !w.webContents || bound.has(w)) return
      bound.add(w)
      w.webContents.on('did-finish-load', () => flush(w))
    },
    sendNavigate(w, hash) {
      if (typeof hash !== 'string' || !SAFE_HASH_RE.test(hash)) return
      if (!w || w.isDestroyed()) { pendingNavigate = hash; return }
      if (w.webContents.isLoading()) {
        pendingNavigate = hash
        return
      }
      pendingNavigate = null
      try { w.webContents.send('aa:navigate', hash) } catch { /* ignore */ }
    },
    sendCapture(w) {
      if (!w || w.isDestroyed()) { pendingCapture = true; return }
      if (w.webContents.isLoading()) {
        pendingCapture = true
        return
      }
      pendingCapture = false
      try { w.webContents.send('aa:capture') } catch { /* ignore */ }
    },
  }
}

function isValidAcceleratorCandidate(accel) {
  return typeof accel === 'string' && accel.trim().length > 0 && accel.trim().length <= 120 && !/[\x00-\x1f\x7f]/.test(accel)
}

function isMacPasteShortcutInput(input, mac = MAC) {
  if (!mac || !input || input.type !== 'keyDown') return false
  if (!input.meta || input.control || input.alt || input.shift) return false
  const key = String(input.key || '')
  if (key.toLowerCase() === 'v') return true
  return input.code === 'KeyV' && !/^[a-z]$/i.test(key)
}

function shouldHideMainWindowOnClose({ quitting = false, hasTray = false, platform = process.platform } = {}) {
  if (quitting) return false
  // SHELL-01: On macOS (and on Windows/Linux with tray), closing the main window hides it instead of destroying
  // the renderer process, keeping SSE, menu-bar sync, background alerts, and Desktop Pet actions alive.
  return platform === 'darwin' || Boolean(hasTray)
}

function buildAppMenuTemplate({ mac = MAC, lang = 'en', dev = false, actions = {} } = {}) {
  const zh = lang === 'zh'
  const L = zh
    ? {
        preferences: '偏好设置…',
        file: '文件',
        newChat: '新建对话',
        quickCapture: '快速记录',
        closeWindow: '关闭窗口',
        edit: '编辑',
        view: '视图',
        toggleSidebar: '切换侧栏',
        toggleInspector: '切换右侧工作台',
        back: '后退',
        forward: '前进',
        reload: '重新加载',
        fullscreen: '切换全屏',
        zoomIn: '放大',
        zoomOut: '缩小',
        resetZoom: '实际大小',
        devTools: '开发者工具',
        window: '窗口',
        minimize: '最小化',
        zoom: '缩放',
        front: '前置全部窗口',
        help: '帮助',
        shortcuts: '键盘快捷键速查',
        diagnostics: '诊断与开发者工具',
        openLogs: '打开日志目录',
        quit: '退出 AnywhereAI',
      }
    : {
        preferences: 'Settings…',
        file: 'File',
        newChat: 'New Conversation',
        quickCapture: 'Quick Capture',
        closeWindow: 'Close Window',
        edit: 'Edit',
        view: 'View',
        toggleSidebar: 'Toggle Sidebar',
        toggleInspector: 'Toggle Right Workbench',
        back: 'Back',
        forward: 'Forward',
        reload: 'Reload',
        fullscreen: 'Toggle Full Screen',
        zoomIn: 'Zoom In',
        zoomOut: 'Zoom Out',
        resetZoom: 'Actual Size',
        devTools: 'Toggle Developer Tools',
        window: 'Window',
        minimize: 'Minimize',
        zoom: 'Zoom',
        front: 'Bring All to Front',
        help: 'Help',
        shortcuts: 'Keyboard Shortcuts',
        diagnostics: 'Diagnostics & DevTools',
        openLogs: 'Open Logs Folder',
        quit: 'Quit AnywhereAI',
      }
  return [
    ...(mac
      ? [
          {
            label: 'AnywhereAI',
            submenu: [
              { role: 'about' },
              { type: 'separator' },
              { label: L.preferences, accelerator: 'CommandOrControl+,', click: () => actions.openSettings?.() },
              { type: 'separator' },
              { role: 'services' },
              { type: 'separator' },
              { role: 'hide' },
              { role: 'hideOthers' },
              { role: 'unhide' },
              { type: 'separator' },
              { label: L.quit, role: 'quit' },
            ],
          },
        ]
      : []),
    {
      label: L.file,
      submenu: [
        { label: L.newChat, accelerator: 'CommandOrControl+N', click: () => actions.newConversation?.() },
        { label: L.quickCapture, accelerator: 'CommandOrControl+J', click: () => actions.capture?.() },
        ...(!mac ? [{ type: 'separator' }, { label: L.preferences, accelerator: 'CommandOrControl+,', click: () => actions.openSettings?.() }] : []),
        { type: 'separator' },
        mac
          ? { label: L.closeWindow, accelerator: 'CommandOrControl+W', click: () => actions.closeWindow?.() }
          : { label: L.quit, role: 'quit' },
      ],
    },
    { label: L.edit, role: 'editMenu' },
    {
      label: L.view,
      submenu: [
        { label: L.toggleSidebar, accelerator: 'CommandOrControl+\\', click: () => actions.toggleSidebar?.() },
        { label: L.toggleInspector, accelerator: 'CommandOrControl+Shift+B', click: () => actions.toggleInspector?.() },
        { label: L.back, accelerator: 'CommandOrControl+[', click: () => actions.goBack?.() },
        { label: L.forward, accelerator: 'CommandOrControl+]', click: () => actions.goForward?.() },
        { type: 'separator' },
        { label: L.reload, role: 'reload' },
        { label: L.fullscreen, role: 'togglefullscreen' },
        { label: L.zoomIn, role: 'zoomIn' },
        { label: L.zoomOut, role: 'zoomOut' },
        { label: L.resetZoom, role: 'resetZoom' },
        { type: 'separator' },
        { label: L.devTools, role: 'toggleDevTools' },
      ],
    },
    {
      label: L.window,
      submenu: [
        { label: L.minimize, accelerator: 'CommandOrControl+M', click: () => actions.minimizeWindow?.() },
        { label: L.zoom, role: 'zoom' },
        ...(mac ? [{ type: 'separator' }, { label: L.front, role: 'front' }] : []),
      ],
    },
    {
      label: L.help,
      role: 'help',
      submenu: [
        { label: L.shortcuts, accelerator: 'CommandOrControl+/', click: () => actions.openShortcuts?.() },
        { type: 'separator' },
        { label: L.diagnostics, click: () => actions.openDiagnostics?.() },
        { label: L.openLogs, click: () => actions.openLogs?.() },
      ],
    },
  ]
}

function buildEditableContextMenuTemplate(params, { mac = MAC, lang = 'en', onCopyText, onOpenLink, onCopyImage } = {}) {
  const editFlags = params?.editFlags || {}
  const hasSelection = typeof params?.selectionText === 'string' && params.selectionText.trim().length > 0
  if (params?.isEditable) {
    return [
      { role: 'cut', enabled: Boolean(editFlags.canCut) },
      { role: 'copy', enabled: Boolean(editFlags.canCopy) },
      { role: 'paste', enabled: true },
      ...(mac ? [{ role: 'pasteAndMatchStyle', enabled: true }] : []),
      { type: 'separator' },
      { role: 'selectAll', enabled: editFlags.canSelectAll !== false },
    ]
  }
  const items = []
  if (hasSelection) {
    items.push({ role: 'copy', enabled: editFlags.canCopy !== false })
  }
  const rawLink = typeof params?.linkURL === 'string' ? params.linkURL.trim() : ''
  if (rawLink && /^(?:https?:|mailto:)/i.test(rawLink)) {
    if (items.length) items.push({ type: 'separator' })
    items.push(
      { label: lang === 'zh' ? '复制链接地址' : 'Copy Link Address', click: () => onCopyText?.(rawLink) },
      { label: lang === 'zh' ? '在浏览器中打开' : 'Open Link in Browser', click: () => onOpenLink?.(rawLink) },
    )
  }
  if (params?.mediaType === 'image' && typeof onCopyImage === 'function') {
    if (items.length) items.push({ type: 'separator' })
    items.push({ label: lang === 'zh' ? '复制图片' : 'Copy Image', click: () => onCopyImage() })
  }
  return items
}

function createShortcutManager({ globalShortcut, onTrigger }) {
  let activeAccel = null

  const tryRegister = (accel) => {
    if (!isValidAcceleratorCandidate(accel) || !globalShortcut || typeof globalShortcut.register !== 'function') return false
    const clean = accel.trim()
    try {
      return Boolean(globalShortcut.register(clean, onTrigger))
    } catch {
      return false
    }
  }

  const tryUnregister = (accel) => {
    if (!accel || !globalShortcut || typeof globalShortcut.unregister !== 'function') return
    try { globalShortcut.unregister(accel) } catch { /* ignore */ }
  }

  return {
    register(preferred, fallbacks = []) {
      const seen = new Set()
      const candidates = [preferred, ...(Array.isArray(fallbacks) ? fallbacks : [])]
        .filter(isValidAcceleratorCandidate)
        .map((s) => s.trim())
        .filter((s) => { if (seen.has(s)) return false; seen.add(s); return true })
      if (activeAccel) {
        tryUnregister(activeAccel)
        activeAccel = null
      }
      for (const accel of candidates) {
        if (tryRegister(accel)) {
          activeAccel = accel
          return { ok: true, accelerator: accel }
        }
      }
      return { ok: false, accelerator: null }
    },
    rebind(nextAccel) {
      if (!isValidAcceleratorCandidate(nextAccel)) return { ok: false, accelerator: activeAccel }
      const clean = nextAccel.trim()
      if (clean === activeAccel) return { ok: true, accelerator: activeAccel }
      const prev = activeAccel
      if (prev) {
        tryUnregister(prev)
        activeAccel = null
      }
      if (tryRegister(clean)) {
        activeAccel = clean
        return { ok: true, accelerator: clean }
      }
      if (prev && tryRegister(prev)) {
        activeAccel = prev
      }
      return { ok: false, accelerator: activeAccel }
    },
    current() {
      return activeAccel
    },
    dispose() {
      if (activeAccel) {
        tryUnregister(activeAccel)
        activeAccel = null
      }
      try { globalShortcut?.unregisterAll?.() } catch { /* ignore */ }
    },
  }
}

// Reminder bookkeeping (which pending requests the user was already told about). The UI's origin is a random loopback port,
// so localStorage is wiped on every launch; this file lives in userData instead so a request is announced exactly once.
function createAsyncJsonStore(fileFn, maxBytes) {
  let loaded = false
  let value = null
  let pending = null
  let writeSeq = 0
  let tmpSeq = 0
  let writeChain = Promise.resolve()

  const persistAtomic = async (file, text, seq) => {
    await fs.promises.mkdir(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.${++tmpSeq}.tmp`
    try {
      await fs.promises.writeFile(tmp, text, { mode: 0o600 })
      if (seq !== writeSeq) {
        await fs.promises.unlink(tmp).catch(() => {})
        return
      }
      await fs.promises.rename(tmp, file)
    } catch {
      await fs.promises.unlink(tmp).catch(() => {})
    }
  }

  return {
    get() {
      if (loaded) return value
      loaded = true
      try {
        const raw = fs.readFileSync(fileFn(), 'utf8')
        if (Buffer.byteLength(raw, 'utf8') > maxBytes) {
          value = null
          return value
        }
        JSON.parse(raw)
        value = raw
      } catch {
        value = null
      }
      return value
    },
    set(next) {
      if (typeof next !== 'string' || Buffer.byteLength(next, 'utf8') > maxBytes) throw new Error('invalid')
      JSON.parse(next)
      loaded = true
      if (value === next) return true
      value = next
      pending = next
      const seq = ++writeSeq
      const file = fileFn()
      writeChain = writeChain.then(async () => {
        if (pending === null || seq !== writeSeq) return
        const toWrite = pending
        pending = null
        await persistAtomic(file, toWrite, seq)
      })
      return true
    },
    flushSync() {
      if (pending === null) return
      const toWrite = pending
      pending = null
      writeSeq += 1
      const file = fileFn()
      const tmp = `${file}.${process.pid}.${++tmpSeq}.tmp`
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(tmp, toWrite, { mode: 0o600 })
        fs.renameSync(tmp, file)
      } catch {
        try { fs.unlinkSync(tmp) } catch { /* ignore */ }
      }
    },
  }
}

function createQuitCoordinator({
  onStart,
  syncCleanup = [],
  asyncShutdown,
  forceTerminate,
  quit,
  forceExit,
  timeoutMs = 4_500,
  postQuitFallbackMs = 1_000,
}) {
  let quitting = false
  let shuttingDown = false
  let stopped = false
  let hardTimer = null
  let postQuitTimer = null

  const clearTimers = () => {
    if (hardTimer) { clearTimeout(hardTimer); hardTimer = null }
    if (postQuitTimer) { clearTimeout(postQuitTimer); postQuitTimer = null }
  }

  const finishGraceful = () => {
    if (stopped) return
    stopped = true
    if (hardTimer) { clearTimeout(hardTimer); hardTimer = null }
    postQuitTimer = setTimeout(() => {
      postQuitTimer = null
      try { forceTerminate?.() } catch { /* ignore */ }
      try { forceExit?.(0) } catch { /* ignore */ }
    }, postQuitFallbackMs)
    postQuitTimer.unref?.()
    try {
      quit?.()
    } catch {
      clearTimers()
      try { forceTerminate?.() } catch { /* ignore */ }
      try { forceExit?.(0) } catch { /* ignore */ }
    }
  }

  const finishForced = () => {
    if (stopped) return
    stopped = true
    clearTimers()
    try { forceTerminate?.() } catch { /* ignore */ }
    try { forceExit?.(0) } catch { /* ignore */ }
  }

  return {
    isQuitting: () => quitting,
    isShuttingDown: () => shuttingDown,
    isStopped: () => stopped,
    markWillQuit: () => { clearTimers() },
    handleBeforeQuit(event) {
      quitting = true
      if (stopped) return
      event?.preventDefault?.()
      if (shuttingDown) return
      shuttingDown = true
      try { onStart?.() } catch { /* ignore */ }
      for (const fn of syncCleanup) {
        try { fn?.() } catch { /* isolate individual cleanup failures */ }
      }
      hardTimer = setTimeout(finishForced, timeoutMs)
      hardTimer.unref?.()
      Promise.resolve()
        .then(() => asyncShutdown?.())
        .catch(() => undefined)
        .finally(finishGraceful)
    },
  }
}

function startDesktopShell() {
  const { app, BrowserWindow, Menu, Notification, Tray, globalShortcut, ipcMain, nativeImage, nativeTheme, net, powerMonitor, screen, shell, session, dialog, safeStorage, clipboard, systemPreferences, desktopCapturer, utilityProcess } = require('electron')
  const { registerDeviceIpc } = require('./device-node.cjs')
  const { createSetupRuntime } = require('./setup.cjs')
  const { createBootstrapAgentManager } = require('./bootstrap-agent.cjs')
  const { applyPackagedUiCsp, resolveDevOrigin } = require('./csp.cjs')
  const { installMicrophonePermissions } = require('./microphone-permissions.cjs')
  const { registerLocalSpeechIpc } = require('./local-speech.cjs')
  const { createDesktopPetManager } = require('./desktop-pet.cjs')
  const { createTrayPopoverManager } = require('./tray-popover.cjs')
  const { getDesktopSystemLocales, resolveDesktopInitialLang } = require('./locale.cjs')
  const { createAppUpdater } = require('./updater.cjs')
  const { createWebHotUpdater } = require('./web-hot-updater.cjs')
  const { createServerUpdater } = require('./server-updater.cjs')
  const { createDiagnosticsManager, registerDiagnosticsIpc, parseElectronConsoleMessageArgs } = require('./diagnostics.cjs')

  // The UI keeps polling the hub's waiting list while the window is hidden/minimised (that is when a reminder matters).
  // Chromium throttles background timers and backgrounds occluded renderers by default — turn both off for this shell.
  app.commandLine.appendSwitch('disable-background-timer-throttling')
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
  app.commandLine.appendSwitch('disable-renderer-backgrounding')
  if (process.env.AA_SHELL_DATA) app.setPath('userData', process.env.AA_SHELL_DATA)

  const diagnostics = createDiagnosticsManager({
    userDataDir: app.getPath('userData'),
    appVersion: app.getVersion(),
    argv: process.argv,
    env: process.env,
  })
  app.on('child-process-gone', (_event, details) => {
    if (details?.reason && details.reason !== 'clean-exit') {
      diagnostics.log('main', 'error', 'electron.child_process_gone', {
        type: details.type,
        reason: details.reason,
        exitCode: details.exitCode,
        serviceName: details.serviceName,
      })
    }
  })
  process.on('unhandledRejection', (reason) => {
    diagnostics.log('main', 'error', 'main.unhandled_rejection', {
      error: reason instanceof Error ? reason : String(reason ?? ''),
    })
  })

  let uiOrigin
  let shellReady = false
  const DEV = process.argv.includes('--dev')
  const DEV_URL = process.env.AA_DEV_URL || 'http://127.0.0.1:5180/'
  const SHORTCUT = process.env.AA_CAPTURE_SHORTCUT || DEFAULT_CAPTURE_SHORTCUT
  const WEB_INDEX = app.isPackaged ? path.join(process.resourcesPath, 'web', 'index.html') : path.join(__dirname, '..', '..', 'web', 'dist', 'index.html')
  const BUILD = path.join(__dirname, '..', 'build')

  let win = null
  let trayPopover = null
  let desktopPet = null
  let quitting = false
  let pendingActivate = false
  let overlayTheme = { color: '#ededed', symbolColor: '#141414' }
  const commandBuffer = createMainWindowCommandBuffer()
  const deepLinks = createDeepLinkCoordinator({
    isAppReady: () => shellReady,
    getWindow: () => win,
    showWindow: () => showWindow(),
  })

  deepLinks.seed(extractDeepLinkFromArgv(process.argv))

  // Register `anywhereai://` protocol so server installers & external AI Agents can trigger 1-click pairing.
  try {
    if (process.defaultApp && process.argv.length >= 2) {
      app.setAsDefaultProtocolClient('anywhereai', process.execPath, [path.resolve(process.argv[1])])
    } else {
      app.setAsDefaultProtocolClient('anywhereai')
    }
  } catch { /* non-fatal on headless/sandboxed OS */ }

  app.on('open-url', (event, url) => {
    event.preventDefault()
    deepLinks.deliver(url)
  })

  // ---------- single instance ----------
  const allowMultiInstance = process.env.AA_ALLOW_MULTI_INSTANCE === '1' && Boolean(process.env.AA_SHELL_DATA)
  if (!allowMultiInstance) {
    if (!app.requestSingleInstanceLock()) { app.quit(); return } else {
      app.on('second-instance', (_event, commandLine) => {
        const link = extractDeepLinkFromArgv(commandLine)
        if (link) deepLinks.deliver(link)
        else if (shellReady) showWindow()
      })
    }
  }

  // ---------- window state (remember size/position/full-screen, atomic persistence) ----------
  const stateFile = () => path.join(app.getPath('userData'), 'window-state.json')
  const readState = () => { try { return parseWindowState(fs.readFileSync(stateFile(), 'utf8')) } catch { return {} } }
  let saveStateTimer = null
  let pendingStatePayload = null
  let stateWriteSeq = 0
  let stateTmpSeq = 0
  let stateWriteChain = Promise.resolve()

  const snapshotWindowState = () => {
    if (!win || win.isDestroyed() || win.isMinimized()) return null
    // getNormalBounds() is the restored size (not the maximised/full-screen one), so it is safe to record in any state.
    return JSON.stringify({ ...win.getNormalBounds(), maximized: win.isMaximized(), fullscreen: isWindowFullscreen(win) })
  }
  const flushStateAsync = () => {
    if (saveStateTimer) { clearTimeout(saveStateTimer); saveStateTimer = null }
    const payload = pendingStatePayload ?? snapshotWindowState()
    pendingStatePayload = null
    if (!payload) return
    const target = stateFile()
    const seq = ++stateWriteSeq
    stateWriteChain = stateWriteChain.then(async () => {
      if (seq !== stateWriteSeq) return
      const tmp = `${target}.${process.pid}.${++stateTmpSeq}.tmp`
      try {
        await fs.promises.mkdir(path.dirname(target), { recursive: true })
        await fs.promises.writeFile(tmp, payload, { mode: 0o600 })
        if (seq !== stateWriteSeq) { await fs.promises.unlink(tmp).catch(() => {}); return }
        await fs.promises.rename(tmp, target)
      } catch {
        await fs.promises.unlink(tmp).catch(() => {})
      }
    })
  }
  const flushStateSync = () => {
    if (saveStateTimer) { clearTimeout(saveStateTimer); saveStateTimer = null }
    const payload = pendingStatePayload ?? snapshotWindowState()
    pendingStatePayload = null
    if (!payload) return
    stateWriteSeq += 1
    const target = stateFile()
    const tmp = `${target}.${process.pid}.${++stateTmpSeq}.tmp`
    try {
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(tmp, payload, { mode: 0o600 })
      fs.renameSync(tmp, target)
    } catch {
      try { fs.unlinkSync(tmp) } catch { /* ignore */ }
    }
  }
  const saveState = (immediate = false) => {
    const payload = snapshotWindowState()
    if (!payload) return
    pendingStatePayload = payload
    if (immediate) {
      flushStateAsync()
      return
    }
    if (saveStateTimer) clearTimeout(saveStateTimer)
    saveStateTimer = setTimeout(flushStateAsync, 250)
  }

  const rescueWindowBounds = () => {
    if (!win || win.isDestroyed() || win.isMinimized() || win.isFullScreen() || win.isMaximized()) return
    try {
      const current = win.getBounds()
      const displays = screen.getAllDisplays()
      const primary = screen.getPrimaryDisplay()
      const next = clampWindowBoundsToDisplays(current, displays, primary)
      if (next.x !== current.x || next.y !== current.y || next.width !== current.width || next.height !== current.height) {
        win.setBounds(next, false)
        saveState(false)
      }
    } catch { /* ignore */ }
  }

  const isAppUrl = (url) => { try { const u = new URL(url); return u.origin === uiOrigin || (DEV && u.origin === new URL(DEV_URL).origin) } catch { return false } }

  function createWindow() {
    if (quitting) return null
    const st = readState()
    const initial = resolveInitialWindowBounds(st, screen.getAllDisplays(), screen.getPrimaryDisplay())
    const winIcon = !MAC ? path.join(BUILD, 'icon.png') : undefined
    win = new BrowserWindow({
      width: initial.width, height: initial.height,
      ...(initial.x !== undefined && initial.y !== undefined ? { x: initial.x, y: initial.y } : {}),
      minWidth: MIN_WIN_W, minHeight: MIN_WIN_H, show: false, title: 'AnywhereAI', backgroundColor: overlayTheme.color,
      ...(winIcon ? { icon: winIcon } : {}),
      // Frameless chrome: the UI draws the top strip; the OS keeps its window buttons.
      titleBarStyle: MAC ? 'hiddenInset' : 'hidden',
      ...(MAC ? { trafficLightPosition: { x: 14, y: 13 } }
        : { titleBarOverlay: { color: overlayTheme.color, symbolColor: overlayTheme.symbolColor, height: STRIP_H } }),
      webPreferences: {
        preload: path.join(__dirname, 'preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
        backgroundThrottling: false,
      },
    })
    commandBuffer.bindWindow(win)
    try { win.webContents.setBackgroundThrottling?.(false) } catch { /* ignore */ }
    if (initial.maximized) win.maximize()
    if (initial.fullscreen) win.setFullScreen(true)
    const createdWin = win
    let revealed = false
    const revealWindow = () => {
      if (revealed || quitting || !createdWin || createdWin.isDestroyed()) return
      revealed = true
      clearTimeout(revealFallbackTimer)
      createdWin.show()
      if (pendingActivate) {
        pendingActivate = false
        createdWin.focus()
      }
    }
    const revealFallbackTimer = setTimeout(revealWindow, 2_500)
    revealFallbackTimer.unref?.()
    createdWin.once('ready-to-show', revealWindow)
    createdWin.once('closed', () => clearTimeout(revealFallbackTimer))

    // Navigation lock: the window may only ever show our own UI. Everything else opens in the system browser.
    win.webContents.on('will-navigate', (e, url) => { if (!isAppUrl(url)) { e.preventDefault(); openExternal(url) } })
    win.webContents.setWindowOpenHandler(({ url }) => { openExternal(url); return { action: 'deny' } })
    win.webContents.on('console-message', (event, level, message, line, sourceId) => {
      const parsed = parseElectronConsoleMessageArgs(event, level, message, line, sourceId)
      // Electron reports only safe diagnostics; never echo user messages or secrets.
      if (/Uncaught|Maximum update depth|Minified React error|Refused to/.test(parsed.message))
        console.error('E_RENDERER_FAILURE')
      if (parsed.level === 'warn' || parsed.level === 'error' || parsed.level === 'fatal') {
        diagnostics.log('main', parsed.level, 'renderer.console', {
          message: parsed.message,
          ...(parsed.sourceId ? { sourceId: parsed.sourceId } : {}),
          ...(parsed.line !== undefined ? { line: parsed.line } : {}),
        })
      }
    })
    win.webContents.on('render-process-gone', (_event, details) => {
      diagnostics.log('main', 'error', 'renderer.process_gone', {
        reason: details?.reason,
        exitCode: details?.exitCode,
      })
    })
    win.webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (isMainFrame && errorCode !== -3) {
        diagnostics.log('main', 'error', 'renderer.did_fail_load', {
          errorCode,
          errorDescription,
          url: validatedURL,
        })
      }
    })
    // Safeguard macOS Cmd+V (incl. Chinese IME / CapsLock / responder-chain desync after focus or Keychain transitions).
    win.webContents.on('before-input-event', (event, input) => {
      if (!isMacPasteShortcutInput(input, MAC)) return
      event.preventDefault()
      if (!input.isAutoRepeat) {
        try { win.webContents.paste() } catch { /* ignore */ }
      }
    })
    // Standard editable + link/image context menu when page code does not preventDefault().
    win.webContents.on('context-menu', (_event, params) => {
      const tpl = buildEditableContextMenuTemplate(params, {
        mac: MAC,
        lang: currentMenuLang,
        onCopyText: (text) => { try { clipboard.writeText(text) } catch { /* ignore */ } },
        onOpenLink: (url) => openExternal(url),
        onCopyImage: () => { try { win.webContents.copyImageAt(params.x, params.y) } catch { /* ignore */ } },
      })
      if (!tpl.length) return
      try { Menu.buildFromTemplate(tpl).popup({ window: win }) } catch { /* ignore */ }
    })

    const syncFullscreen = (override) => {
      if (!createdWin || createdWin.isDestroyed()) return
      const on = typeof override === 'boolean' ? override : isWindowFullscreen(createdWin)
      try { createdWin.webContents.send('aa:fullscreen', on) } catch { /* window closed */ }
    }
    createdWin.webContents.on('did-finish-load', () => { syncFullscreen() })

    win.on('resize', () => saveState(false)); win.on('move', () => saveState(false)); win.on('maximize', () => saveState(true)); win.on('unmaximize', () => saveState(true))
    // Suppress Desktop Pet proactive alert popups while the main window is focused/open in foreground.
    win.on('focus', () => {
      desktopPet?.syncMainWindowFocus?.()
      try { appUpdater?.maybeCheckOnActivity?.({ reason: 'focus' }) } catch { /* ignore */ }
    })
    win.on('blur', () => { desktopPet?.syncMainWindowFocus?.() })
    win.on('show', () => { syncFullscreen(); desktopPet?.syncMainWindowFocus?.() })
    win.on('restore', () => {
      syncFullscreen()
      desktopPet?.syncMainWindowFocus?.()
      try { appUpdater?.maybeCheckOnActivity?.({ reason: 'focus' }) } catch { /* ignore */ }
    })
    // Keep Desktop Pet permanently pinned on top whenever the main window minimizes or hides.
    win.on('minimize', () => { desktopPet?.syncMainWindowFocus?.({ immediateUnsuppress: true }); setTimeout(() => desktopPet?.ensureOnTop?.(), 40) })
    win.on('hide', () => { desktopPet?.syncMainWindowFocus?.({ immediateUnsuppress: true }); setTimeout(() => desktopPet?.ensureOnTop?.(), 40) })
    // Full screen changes the traffic-light inset (it disappears), so the UI has to know.
    win.on('enter-full-screen', () => { saveState(true); syncFullscreen(true); desktopPet?.ensureOnTop?.() })
    win.on('leave-full-screen', () => { saveState(true); syncFullscreen(false); desktopPet?.ensureOnTop?.() })
    win.on('enter-html-full-screen', () => { syncFullscreen(true) })
    win.on('leave-html-full-screen', () => { syncFullscreen() })
    // Close = hide (keep assistant, SSE, menu-bar & Desktop Pet alive); Quit from Cmd+Q / tray really exits.
    win.on('close', (e) => {
      flushStateSync()
      if (shouldHideMainWindowOnClose({ quitting, hasTray: Boolean(trayPopover?.getTray?.()), platform: process.platform })) {
        e.preventDefault()
        win.hide()
      }
    })
    win.on('closed', () => { win = null; desktopPet?.syncMainWindowFocus?.({ immediateUnsuppress: true }) })

    if (DEV) win.loadURL(DEV_URL); else win.loadURL(uiOrigin)
    return win
  }

  function showWindow(hash) {
    if (quitting) return
    if (!shellReady) {
      pendingActivate = true
      if (hash) commandBuffer.sendNavigate(null, hash)
      return
    }
    if (!win || win.isDestroyed()) createWindow()
    if (!win || win.isDestroyed()) return
    if (win.isMinimized()) win.restore()
    win.show(); win.focus()
    if (hash) navigate(hash)
  }
  const navigate = (hash) => commandBuffer.sendNavigate(win, hash)
  const capture = () => { showWindow(); commandBuffer.sendCapture(win) }

  function openExternal(url) { try { const u = new URL(url); if (u.protocol === 'https:' || u.protocol === 'http:' || u.protocol === 'mailto:') shell.openExternal(url) } catch { /* ignore malformed */ } }

  function loadBuildImage(file, file2x) {
    const unpacked = path.join(BUILD.replace(/app\.asar([/\\]|$)/, 'app.asar.unpacked$1'), file)
    let img = nativeImage.createFromPath(fs.existsSync(unpacked) ? unpacked : path.join(BUILD, file))
    if (img.isEmpty()) {
      try { img = nativeImage.createFromBuffer(fs.readFileSync(path.join(BUILD, file))) } catch { /* ignore */ }
    }
    if (!img.isEmpty() && file2x) {
      try {
        const buf2x = fs.readFileSync(path.join(BUILD, file2x))
        img.addRepresentation({ scaleFactor: 2.0, buffer: buf2x })
      } catch { /* optional @2x */ }
    }
    return img
  }

  const shortcutManager = createShortcutManager({ globalShortcut, onTrigger: capture })

  // ---------- tray (macOS menu bar notification icon + anchored popover / alert window) ----------
  function createTray() {
    trayPopover?.createTray?.()
  }

  const trusted = e => { if (!win || win.isDestroyed() || e.sender !== win.webContents || e.senderFrame !== win.webContents.mainFrame || !isAppUrl(e.senderFrame.url)) throw new Error('forbidden') }

  // ---------- IPC (validated: the page is untrusted input to main) ----------
  ipcMain.on('aa:version', (e) => { e.returnValue = (win && !win.isDestroyed() && e.sender === win.webContents) ? app.getVersion() : '' })
  ipcMain.on('aa:is-fullscreen', (e) => { e.returnValue = !!win && !win.isDestroyed() && e.sender === win.webContents && isWindowFullscreen(win) })
  ipcMain.on('aa:toggle-maximize', (e) => { try { trusted(e) } catch { return } if (!win || win.isDestroyed()) return; win.isMaximized() ? win.unmaximize() : win.maximize() })
  // Sync desktop window backing color (all platforms) and Windows/Linux OS caption buttons with the page theme.
  ipcMain.on('aa:titlebar-overlay', (e, opts) => {
    try { trusted(e) } catch { return }
    if (!win || win.isDestroyed()) return
    const next = sanitizeTitleBarOverlay(opts, overlayTheme)
    overlayTheme = { color: next.color, symbolColor: next.symbolColor }
    try { win.setBackgroundColor(next.color) } catch { /* older Electron */ }
    if (!MAC) {
      try { win.setTitleBarOverlay(next) } catch { /* older Electron */ }
    }
  })
  const activeOsNotifications = new Set()
  ipcMain.handle('aa:notify', (e, title, body, hash, meta) => {
    trusted(e)
    if (!Notification.isSupported()) return false
    const safe = sanitizeNotificationPayload(title, body, hash, meta)
    const n = new Notification({ title: safe.title, body: safe.body, silent: false })
    const entry = { n, hash: safe.hash, key: safe.key, tags: safe.tags }
    activeOsNotifications.add(entry)
    n.on('close', () => { activeOsNotifications.delete(entry) })
    n.on('click', () => {
      activeOsNotifications.delete(entry)
      showWindow(safe.hash)
    })
    n.show()
    return true
  })
  ipcMain.on('aa:tray:dismiss-os-notifs', (e, match) => {
    try { trusted(e) } catch { return }
    const all = Boolean(match?.all)
    const keySet = new Set(Array.isArray(match?.keys) ? match.keys.map((k) => String(k).trim()).filter(Boolean) : [])
    const hashSet = new Set(Array.isArray(match?.hashes) ? match.hashes.map((h) => String(h).trim()).filter(Boolean) : [])
    if (!all && keySet.size === 0 && hashSet.size === 0) return
    for (const entry of [...activeOsNotifications]) {
      if (
        all
        || (entry.key && keySet.has(entry.key))
        || (entry.hash && hashSet.has(entry.hash))
        || entry.tags.some((t) => keySet.has(t))
      ) {
        try { entry.n.close() } catch { /* ignore */ }
        activeOsNotifications.delete(entry)
      }
    }
  })
  ipcMain.on('aa:badge', (e, n) => {
    try { trusted(e) } catch { return }
    const count = normalizeBadgeCount(n)
    if (process.platform === 'darwin' || process.platform === 'linux') app.setBadgeCount(count)
    trayPopover?.setFallbackBadge?.(count)
  })
  ipcMain.on('aa:open-external', (e, url) => { try { trusted(e) } catch { return } openExternal(url) })
  ipcMain.handle('aa:consume-deep-link', (e) => {
    trusted(e)
    return deepLinks.consume()
  })
  // Copy buttons & copy-shortcut fallback use this when the renderer's async clipboard API is unavailable.
  ipcMain.on('aa:clipboard-write', (e, text) => { try { trusted(e); if (typeof text === 'string' && text.length <= 2000000) clipboard.writeText(text) } catch { /* ignore */ } })

  let appUpdater = null
  const enableWebHotUpdater = (!DEV && app.isPackaged) || process.env.AA_ENABLE_WEB_HOT_UPDATE === '1'
  // Updater downloads must honour the OS system proxy (see createSystemProxyFetch).
  const updaterFetch = createSystemProxyFetch(net, globalThis.fetch, {
    isReady: () => (typeof app.isReady === 'function' ? app.isReady() : true),
  })
  const webHotUpdater = enableWebHotUpdater
    ? createWebHotUpdater({
        app,
        fetchImpl: updaterFetch,
        builtinWebDir: path.dirname(WEB_INDEX),
        onReloadWindow: () => {
          try { win?.webContents?.reloadIgnoringCache?.() } catch { /* window closed */ }
        },
        onStateChange: () => {
          try {
            if (appUpdater) win?.webContents?.send('aa:updater:state-changed', appUpdater.getState())
          } catch { /* window closed */ }
        },
      })
    : null

  // Device node + storage locations (aa.device.* / aa.storage.*): strict allow-list, main-window origin only; see device-node.cjs.
  const devOrigin = DEV ? resolveDevOrigin({ dev: DEV, devUrl: DEV_URL }) : undefined
  const setup = createSetupRuntime({
    app,
    safeStorage,
    webIndex: WEB_INDEX,
    getWebDir: webHotUpdater ? () => webHotUpdater.getActiveWebDir() : undefined,
    getManager: () => deviceIpc.manager(),
    hasManager: () => deviceIpc.hasManager(),
    dev: DEV,
    devUrl: DEV_URL,
    devOrigin,
    onProvisionProgress: (evt) => {
      try { win?.webContents?.send('aa:setup:provision-progress', evt) } catch { /* window closed */ }
    },
    onMigrationProgress: (evt) => {
      try { win?.webContents?.send('aa:setup:migration-progress', evt) } catch { /* window closed */ }
    },
    onPendingMigrationChanged: (evt) => {
      try { win?.webContents?.send('aa:setup:pending-migration-changed', evt) } catch { /* window closed */ }
    },
    onVaultSyncState: (evt) => {
      try { win?.webContents?.send('aa:setup:vault-sync-state', evt) } catch { /* window closed */ }
    },
    onSecretsChanged: () => {
      try { win?.webContents?.send('aa:secrets:changed') } catch { /* window closed */ }
    },
    onAgentsUpdated: (payload) => {
      try { win?.webContents?.send('aa:setup:agents-updated', payload) } catch { /* window closed */ }
    },
    onLocalCoreReady: () => {
      try { win?.webContents?.send('aa:system-resume') } catch { /* window closed */ }
    },
    // Local Core + embedded PG run in a utility process (set AA_INPROCESS_CORE=1 to keep them in main).
    utilityProcess,
    diagnostics,
    onLocalCoreState: (state) => {
      if (state?.state === 'restarting') {
        console.warn('[aa] local Core process exited; restarting in', state.retryInMs, 'ms')
        diagnostics.log('main', 'warn', 'local_core.restarting', state)
      }
      if (state?.state === 'running' && state.outOfProcess && DEV) console.log('[aa] local Core running in utility process on port', state.port)
    },
  })
  const bootstrapAgent = createBootstrapAgentManager({
    setup,
    emitEvent: (evt) => {
      try { win?.webContents?.send('aa:setup:bootstrap-event', evt) } catch { /* window closed */ }
    },
  })
  const deviceIpc = registerDeviceIpc({ app, ipcMain, dialog, shell, getWindow: () => win, isAppUrl, setup, diagnostics })
  registerDiagnosticsIpc({ ipcMain, shell, trusted, getWindow: () => win, diagnostics })
  // Separate, sandboxed webpage guests for the right-side workspace. No app preload or credentials are shared.
  const browserHost = require('./browser-host.cjs').registerBrowserIpc({ ipcMain, trusted, getWindow: () => win, isAppUrl })
  const localTerminal = require('./local-terminal.cjs').registerLocalTerminal({
    ipcMain,
    trusted,
    app,
    getWindow: () => win,
    getLocalDeviceId: () => setup.localDeviceId(),
    resolveRelayTerminal: (deviceId, cwd) => setup.resolveRelayTerminal(deviceId, cwd),
    lazyPty: true,
  })
  // Device-local append-only session log (JSONL): the UI paints history from here and syncs only deltas.
  require('./session-log.cjs').registerSessionLogIpc({ app, ipcMain, trusted })
  // Device-local SenseVoice speech-to-text (audio never leaves this computer).
  const localSpeech = registerLocalSpeechIpc({ app, ipcMain, dialog, shell, trusted, getWindow: () => win, systemPreferences })
  const prefsStore = createAsyncJsonStore(() => path.join(app.getPath('userData'), 'preferences.json'), 100000)
  const initialDesktopLang = resolveDesktopInitialLang({ app, rawPrefs: prefsStore.get() })
  // Always-on-top transparent Quiet Cat desktop pet (1+2 hybrid edge docking + Scheme B Spotlight & persistent alert card).
  desktopPet = createDesktopPetManager({
    app,
    BrowserWindow,
    Menu,
    screen,
    ipcMain,
    dialog,
    desktopCapturer,
    clipboard,
    nativeImage,
    systemPreferences,
    shell,
    openExternal,
    buildContextMenuTemplate: buildEditableContextMenuTemplate,
    trusted,
    getMainWindow: () => win,
    showWindow,
    capture,
    onConfigChange: () => { trayPopover?.handlePetConfigChange?.() },
    initialLang: initialDesktopLang,
  })
  // macOS menu bar (tray) icon badge, anchored arrival alert box, and quick-toggle popover (auto-paused when Desktop Pet is ON).
  trayPopover = createTrayPopoverManager({
    app,
    BrowserWindow,
    Menu,
    Tray,
    clipboard,
    openExternal,
    buildContextMenuTemplate: buildEditableContextMenuTemplate,
    nativeImage,
    nativeTheme,
    screen,
    ipcMain,
    trusted,
    getMainWindow: () => win,
    showWindow,
    capture,
    quitApp: () => { quitting = true; app.quit() },
    isPetEnabled: () => Boolean(desktopPet?.getConfig?.().enabled),
    togglePet: () => desktopPet?.toggle?.(),
    loadBuildImage,
    shortcut: SHORTCUT,
    getShortcut: () => shortcutManager.current(),
    initialLang: initialDesktopLang,
  })
  // Streaming file downloads into ~/Downloads with integrity check + reveal/open (strictly scoped to Hub/gateway URLs).
  require('./downloads.cjs').registerDownloadIpc({
    app, ipcMain, shell, trusted, getWindow: () => win,
    getAllowedOrigins: () => {
      const out = []
      for (const raw of [uiOrigin, DEV ? DEV_URL : undefined, setup.gatewayTarget?.()]) {
        if (!raw) continue
        try { out.push(new URL(raw).origin) } catch { /* ignore */ }
      }
      return out
    },
  })
  // In-app Desktop Updater & Desktop-driven Remote Server Auto-Upgrader (strict trusted main-window IPC).
  let serverUpdater = null
  appUpdater = createAppUpdater({
    app,
    diagnostics,
    fetchImpl: updaterFetch,
    openExternal,
    webHotUpdater,
    autoDownload: process.env.AA_DISABLE_AUTO_UPDATE_DOWNLOAD !== '1',
    hubManifestFetcher: async ({ refresh = false } = {}) => {
      const st = await setup.status().catch(() => null)
      if (!st || st.mode !== 'remote' || !st.hub?.url || !st.hub?.token) return null
      let hubUrl
      try {
        hubUrl = new URL(String(st.hub.url).trim())
      } catch {
        return null
      }
      const isHttpsHub = hubUrl.protocol === 'https:'
      const isLoopbackHttpHub =
        hubUrl.protocol === 'http:' &&
        ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(hubUrl.hostname.toLowerCase())
      if (!isHttpsHub && !isLoopbackHttpHub) return null
      const base = `${hubUrl.origin}${hubUrl.pathname}`.replace(/\/+$/, '')
      const url = `${base}/api/v1/update/manifest${refresh ? '?refresh=1' : ''}`
      const ctl = new AbortController()
      const timer = setTimeout(() => ctl.abort(), 10_000)
      timer.unref?.()
      try {
        const res = await fetch(url, {
          method: 'GET',
          headers: { authorization: `Bearer ${st.hub.token}`, accept: 'application/json' },
          redirect: 'manual',
          signal: ctl.signal,
        })
        if (!res.ok) return null
        // Cap response body at 2 MB to prevent memory exhaustion from an untrusted or compromised Hub
        const MAX_BYTES = 2 * 1024 * 1024
        let rawText = ''
        if (res.body && typeof res.body.getReader === 'function') {
          const reader = res.body.getReader()
          const chunks = []
          let total = 0
          for (;;) {
            const { value, done } = await reader.read()
            if (done) break
            total += value.byteLength
            if (total > MAX_BYTES) {
              try { await reader.cancel() } catch { /* ignore */ }
              return null
            }
            chunks.push(Buffer.from(value))
          }
          rawText = Buffer.concat(chunks).toString('utf8')
        } else {
          rawText = await res.text()
          if (Buffer.byteLength(rawText, 'utf8') > MAX_BYTES) return null
        }
        const raw = JSON.parse(rawText)
        // Only honor unsigned `x-aa-manifest-trust` when fetched over TLS (`https://`); HTTP Hubs require Ed25519 signature.
        const trust = isHttpsHub ? String(res.headers.get('x-aa-manifest-trust') || '').trim() : ''
        return { raw, trust }
      } catch {
        return null
      } finally {
        clearTimeout(timer)
      }
    },
    isServerUpgrading: () => Boolean(serverUpdater?.isUpgrading?.()),
    requestGracefulQuit: () => { quitting = true; app.quit() },
    onStateChange: (st) => {
      try { win?.webContents?.send('aa:updater:state-changed', st) } catch { /* window closed */ }
    },
  })
  serverUpdater = createServerUpdater({
    app,
    setup,
    appUpdater,
    onProgress: (evt) => {
      try { win?.webContents?.send('aa:updater:server-progress', evt) } catch { /* window closed */ }
    },
    onStateChange: (st) => {
      try { win?.webContents?.send('aa:updater:server-state', st) } catch { /* window closed */ }
    },
  })
  const handleUpdater = (channel, fn) => {
    ipcMain.handle(channel, async (e, input) => {
      trusted(e)
      try {
        return { ok: true, value: await fn(input) }
      } catch (err) {
        const code = typeof err?.code === 'string' && /^E_[A-Z0-9_]+$/.test(err.code)
          ? err.code
          : (/^E_[A-Z0-9_]+$/.test(String(err?.message || '')) ? String(err.message) : 'E_UPDATER_FAILED')
        return {
          ok: false,
          error: {
            code,
            message: String(err?.message || 'Updater operation failed').slice(0, 300),
            ...(typeof err?.detail === 'string' && err.detail ? { detail: err.detail.slice(0, 800) } : {}),
          },
        }
      }
    })
  }
  handleUpdater('aa:updater:state', () => appUpdater.getState())
  handleUpdater('aa:updater:check', (opts) => appUpdater.check(opts))
  handleUpdater('aa:updater:download', (opts) => appUpdater.download(opts))
  handleUpdater('aa:updater:cancel-download', () => appUpdater.cancelDownload())
  handleUpdater('aa:updater:install', (opts) => appUpdater.installAndRestart(opts))
  handleUpdater('aa:updater:set-mirror', (input) => appUpdater.setMirrorPrefix(typeof input?.mirrorPrefix === 'string' ? input.mirrorPrefix : ''))
  handleUpdater('aa:updater:set-auto-download', (input) => appUpdater.setAutoDownload(input?.enabled !== false))
  handleUpdater('aa:updater:web-apply', (opts) => appUpdater.applyWebHotUpdate(opts))
  handleUpdater('aa:updater:web-reload', () => appUpdater.reloadWebBundle())
  handleUpdater('aa:updater:web-cancel', () => appUpdater.cancelWebHotUpdate())
  handleUpdater('aa:updater:web-confirm', () => appUpdater.confirmWebBundle())
  handleUpdater('aa:updater:web-rollback', () => appUpdater.rollbackWebHotUpdate())
  handleUpdater('aa:updater:dismiss-reminder', (opts) => appUpdater.dismissReminder(opts))
  handleUpdater('aa:updater:clear-just-updated', () => appUpdater.clearJustUpdated())
  handleUpdater('aa:updater:open-download', (opts) => appUpdater.openDownload(opts))
  handleUpdater('aa:updater:server-context', () => serverUpdater.getServerContext())
  handleUpdater('aa:updater:server-inspect', (input) => serverUpdater.inspectServer(input))
  handleUpdater('aa:updater:server-upgrade', (input) => serverUpdater.upgradeServer(input))
  handleUpdater('aa:updater:server-auto-upgrade', (input) => serverUpdater.autoUpgradeServer(input))
  handleUpdater('aa:updater:server-auto-state', () => serverUpdater.getAutoState())
  handleUpdater('aa:updater:server-auto-reset', () => serverUpdater.resetAutoState())
  handleUpdater('aa:updater:server-cancel', () => serverUpdater.cancelUpgrade())
  for (const method of ['status', 'disconnect', 'startLocal', 'connectRemote', 'scanAgents', 'scanSshHosts', 'configureModel', 'syncModelToServer', 'listModels', 'enableAgents', 'openAssistant', 'disconnectAgent', 'joinRemote', 'inspectMigration', 'connectRemoteWithMigrationCheck', 'completeRemoteSwitch', 'resolvePendingMigration', 'cancelPendingRemoteSwitch', 'vaultSyncStatus', 'probeServer', 'provisionServer', 'listCustomAcp', 'saveCustomAcp', 'deleteCustomAcp', 'getInteropPrefs', 'setInteropPrefs']) {
    ipcMain.handle('aa:setup:' + method, async (e, input) => {
      trusted(e)
      try {
        return { ok: true, value: await setup[method](input) }
      } catch (err) {
        const code = /^E_[A-Z_]+$/.test(err?.message) ? err.message : (typeof err?.code === 'string' && /^E_[A-Z_]+$/.test(err.code) ? err.code : 'E_SETUP_FAILED')
        return {
          ok: false,
          error: {
            code,
            message: String(err?.message || 'Setup failed').slice(0, 240),
            ...(typeof err?.phase === 'string' ? { phase: err.phase.slice(0, 40) } : {}),
            ...(typeof err?.detail === 'string' && err.detail ? { detail: err.detail.slice(0, 600) } : {}),
          },
        }
      }
    })
  }
  ipcMain.handle('aa:setup:pickSshKeyFile', async (e) => {
    trusted(e)
    try {
      const homeDir = app.getPath('home') || require('node:os').homedir()
      const sshDir = path.join(homeDir, '.ssh')
      const res = await dialog.showOpenDialog(win, {
        title: 'Select SSH private key',
        defaultPath: fs.existsSync(sshDir) ? sshDir : homeDir,
        properties: ['openFile', 'showHiddenFiles'],
      })
      if (res.canceled || !res.filePaths?.[0]) return { ok: true, value: { canceled: true } }
      return { ok: true, value: { canceled: false, path: res.filePaths[0] } }
    } catch (err) {
      return { ok: false, error: { code: 'E_PICKER_FAILED', message: String(err?.message || 'Picker failed').slice(0, 240) } }
    }
  })
  for (const [ipcName, fn] of [
    ['bootstrapStart', (input) => bootstrapAgent.start(input)],
    ['bootstrapSend', (input) => bootstrapAgent.send(input)],
    ['bootstrapStop', (input) => bootstrapAgent.stop(input)],
    ['bootstrapSubmitSecret', (input) => bootstrapAgent.submitSecret(input)],
    ['bootstrapConfirm', (input) => bootstrapAgent.submitConfirm(input)],
    ['bootstrapClose', (input) => bootstrapAgent.close(input)],
  ]) {
    ipcMain.handle('aa:setup:' + ipcName, async (e, input) => {
      trusted(e)
      try {
        return { ok: true, value: await fn(input) }
      } catch (err) {
        const code = /^E_[A-Z_]+$/.test(err?.message) ? err.message : 'E_SETUP_FAILED'
        return { ok: false, error: { code, message: String(err?.message || 'Bootstrap agent failed').slice(0, 240) } }
      }
    })
  }
  for (const method of ['list', 'probe', 'add', 'update', 'connect', 'disconnect', 'disconnectAgent', 'remove', 'removeByDeviceId']) {
    ipcMain.handle('aa:remote:' + method, async (e, input) => { trusted(e); try { return {ok:true,value:await setup.remote[method](input)} } catch(err) { return {ok:false,error:{code:/^E_[A-Z_]+$/.test(err.message)?err.message:(typeof err?.code==='string'&&/^E_[A-Z_]+$/.test(err.code)?err.code:'E_REMOTE_FAILED'),message:String(err?.message||'Remote relay failed').slice(0,240)}} } })
  }
  for (const method of ['get', 'set', 'remove']) ipcMain.on('aa:secrets:' + method, (e, ...args) => { try { trusted(e); e.returnValue = {ok:true,value:setup.secretStore[method](...args)} } catch { e.returnValue = {ok:false} } })

  const pendingSeenStore = createAsyncJsonStore(() => path.join(app.getPath('userData'), 'pending-seen.json'), 200000)
  ipcMain.on('aa:pending-seen:get', (e) => { try { trusted(e); e.returnValue = pendingSeenStore.get() } catch { e.returnValue = null } })
  ipcMain.on('aa:pending-seen:set', (e, value) => { try { trusted(e); e.returnValue = pendingSeenStore.set(value) } catch { e.returnValue = false } })

  // Installation preferences survive changing loopback ports; only the fixed non-secret settings key is allowed.
  ipcMain.on('aa:prefs:get', (e) => { try { trusted(e); e.returnValue = prefsStore.get() } catch { e.returnValue = null } })
  ipcMain.on('aa:prefs:set', (e, value) => {
    try {
      trusted(e)
      const ok = prefsStore.set(value)
      if (ok && typeof value === 'string') {
        try {
          const parsed = JSON.parse(value)
          if (parsed && (parsed.lang === 'zh' || parsed.lang === 'en')) {
            desktopPet?.setLang?.(parsed.lang)
            trayPopover?.setLang?.(parsed.lang)
            if (parsed.lang !== currentMenuLang) {
              currentMenuLang = parsed.lang
              buildMenu()
            }
          }
        } catch { /* ignore */ }
      }
      e.returnValue = ok
    } catch { e.returnValue = false }
  })
  ipcMain.on('aa:prefs:system-locales', (e) => { try { trusted(e); e.returnValue = getDesktopSystemLocales(app) } catch { e.returnValue = [] } })

  // ---------- app menu (bilingual macOS/Win/Linux standard menu + Cmd+, / Cmd+N / Cmd+\ / Cmd+[/]) ----------
  let currentMenuLang = initialDesktopLang
  function buildMenu() {
    const mac = process.platform === 'darwin'
    const tpl = buildAppMenuTemplate({
      mac,
      lang: currentMenuLang,
      dev: DEV,
      actions: {
        openSettings: () => showWindow('#/settings'),
        newConversation: () => showWindow('#/chat'),
        capture,
        closeWindow: () => { if (win && !win.isDestroyed()) win.close() },
        minimizeWindow: () => { if (win && !win.isDestroyed()) win.minimize() },
        toggleSidebar: () => {
          if (win && !win.isDestroyed()) {
            try { win.webContents.executeJavaScript("window.dispatchEvent(new CustomEvent('anywhereai:toggle-sidebar'))").catch(() => undefined) } catch { /* ignore */ }
          }
        },
        toggleInspector: () => {
          if (win && !win.isDestroyed()) {
            try { win.webContents.executeJavaScript("window.dispatchEvent(new CustomEvent('anywhereai:toggle-inspector'))").catch(() => undefined) } catch { /* ignore */ }
          }
        },
        openShortcuts: () => {
          showWindow()
          if (win && !win.isDestroyed()) {
            try { win.webContents.executeJavaScript("window.dispatchEvent(new CustomEvent('anywhereai:open-shortcuts'))").catch(() => undefined) } catch { /* ignore */ }
          }
        },
        openDiagnostics: () => showWindow('#/settings/about'),
        openLogs: () => {
          const dir = diagnostics.ensureLogDir()
          void shell.openPath(dir).catch(() => undefined)
        },
        goBack: () => {
          if (win && !win.isDestroyed()) {
            try { win.webContents.executeJavaScript('window.history.back()').catch(() => undefined) } catch { /* ignore */ }
          }
        },
        goForward: () => {
          if (win && !win.isDestroyed()) {
            try { win.webContents.executeJavaScript('window.history.forward()').catch(() => undefined) } catch { /* ignore */ }
          }
        },
      },
    })
    Menu.setApplicationMenu(Menu.buildFromTemplate(tpl))
  }

  // ---------- lifecycle ----------
  // Register Dock/App activation immediately so clicking the Dock icon is never dropped during startup.
  app.on('activate', () => showWindow())

  app.whenReady().then(async () => {
    if (quitting) return
    if (MAC && app.dock) {
      const dockIcon = loadBuildImage('icon.png')
      if (!dockIcon.isEmpty()) app.dock.setIcon(dockIcon)
    }
    // A package without the device runtime cannot load @anywhereai/node: say so instead of silently showing the
    // local computer as offline in the UI.
    const deviceRuntime = path.join(process.resourcesPath, 'runtime', 'node_modules', '@anywhereai', 'node', 'dist', 'index.js')
    if (app.isPackaged && !fs.existsSync(deviceRuntime)) {
      dialog.showErrorBox('AnywhereAI 安装包不完整', '缺少设备运行时（resources/runtime）。请重新安装完整版本；本次启动将退出。')
      app.quit()
      return
    }
    // Fast-path shell boot (<5 ms): start loopback gateway + hydrate remote target & aa.hub BEFORE heavy runtime work,
    // so the main window, menu bar tray, and Dock activation respond immediately on launch.
    uiOrigin = await setup.prepareShell()
    if (quitting || !uiOrigin) return
    shellReady = true
    // Scoped permissions: notifications, clipboard-sanitized-write, and audio-only microphone access
    // for the owned main window (triggering macOS systemPreferences.askForMediaAccess when needed).
    installMicrophonePermissions({ session: session.defaultSession, getWindow: () => win, isAppUrl, systemPreferences })
    // Tight CSP for the packaged UI: only own files, inline styles (React style props), data:/blob: images; preserve existing CSP & /api/ responses.
    if (!DEV) session.defaultSession.webRequest.onHeadersReceived((d, cb) => cb({ responseHeaders: applyPackagedUiCsp(d.responseHeaders, d.url) }))
    shortcutManager.register(SHORTCUT, [DEFAULT_CAPTURE_SHORTCUT, ...FALLBACK_CAPTURE_SHORTCUTS])
    buildMenu(); createWindow(); createTray(); desktopPet.startIfEnabled(); webHotUpdater?.armBootWatchdog?.(); appUpdater.startAutoCheck()
    screen?.on?.('display-removed', rescueWindowBounds)
    screen?.on?.('display-metrics-changed', rescueWindowBounds)
    app.on('browser-window-blur', () => { setTimeout(() => desktopPet?.ensureOnTop?.(), 40) })
    let lastSystemWakeAt = 0
    const dispatchSystemWake = () => {
      if (quitting) return
      const now = Date.now()
      // Coalesce back-to-back OS wake signals (e.g. macOS/Windows firing `resume` followed immediately by `unlock-screen`).
      if (now - lastSystemWakeAt < 500) return
      lastSystemWakeAt = now
      try { setup.wakeConnections?.() } catch { /* ignore */ }
      try { appUpdater?.maybeCheckOnActivity?.({ reason: 'wake' }) } catch { /* ignore */ }
      if (win && !win.isDestroyed()) {
        try { win.webContents.send('aa:system-resume') } catch { /* ignore */ }
      }
    }
    powerMonitor?.on?.('resume', dispatchSystemWake)
    powerMonitor?.on?.('unlock-screen', dispatchSystemWake)

    // Heavy runtime startup (shell PATH probe, agent adapters, device node, Vault sync, local PG/Core/DSH)
    // runs asynchronously in the background after the window is already up.
    void (async () => {
      if (quitting) return
      await setup.restoreAdapters()
      if (quitting) return
      await setup.status().catch(() => undefined)
    })().catch(() => undefined)
  }).catch((err) => {
    diagnostics.log('main', 'fatal', 'shell.boot_failed', { error: err })
    console.error('E_SHELL_BOOT_FAILED', err instanceof Error ? err.message : String(err))
    if (!quitting) {
      quitting = true
      app.quit()
    }
  })

  const quitCoordinator = createQuitCoordinator({
    onStart: () => {
      quitting = true
      try { flushStateSync() } catch { /* ignore */ }
      try { pendingSeenStore.flushSync() } catch { /* ignore */ }
      try { prefsStore.flushSync() } catch { /* ignore */ }
    },
    syncCleanup: [
      () => screen?.removeListener?.('display-removed', rescueWindowBounds),
      () => screen?.removeListener?.('display-metrics-changed', rescueWindowBounds),
      () => browserHost?.closeAll?.(),
      () => {
        // Hide and destroy the main window immediately for instant Quit feedback and to cut all renderer HTTP/SSE sockets.
        const w = win
        win = null
        if (w && !w.isDestroyed()) {
          try { w.hide() } catch { /* ignore */ }
          try { w.destroy() } catch { /* ignore */ }
        }
      },
      () => bootstrapAgent.closeAll(),
      () => localTerminal?.disposeAll?.(),
      () => trayPopover?.shutdown?.(),
      () => desktopPet?.shutdown?.(),
      () => localSpeech.shutdown(),
      () => appUpdater.shutdown(),
    ],
    asyncShutdown: () => setup.shutdown(),
    forceTerminate: () => setup.forceTerminateChildren?.(),
    quit: () => app.quit(),
    forceExit: (code) => app.exit(code),
    timeoutMs: 4_500,
    postQuitFallbackMs: 1_000,
  })
  app.on('before-quit', (e) => quitCoordinator.handleBeforeQuit(e))
  app.on('will-quit', () => {
    quitCoordinator.markWillQuit()
    shortcutManager.dispose()
  })
  app.on('window-all-closed', () => { if (process.platform !== 'darwin' && !trayPopover?.getTray?.()) app.quit() })
}

if (process.versions.electron && process.type === 'browser' && process.env.AA_MAIN_NO_AUTOSTART !== '1') {
  startDesktopShell()
}

module.exports = {
  STRIP_H,
  INSET_LEFT,
  INSET_RIGHT,
  MIN_WIN_W,
  MIN_WIN_H,
  isWindowFullscreen,
  parseWindowState,
  isWindowReachableOnDisplay,
  resolveInitialWindowBounds,
  clampWindowBoundsToDisplays,
  sanitizeTitleBarOverlay,
  normalizeBadgeCount,
  sanitizeNotificationPayload,
  parseSafeDeepLink,
  extractDeepLinkFromArgv,
  createDeepLinkCoordinator,
  createMainWindowCommandBuffer,
  createShortcutManager,
  createAsyncJsonStore,
  createQuitCoordinator,
  isMacPasteShortcutInput,
  shouldHideMainWindowOnClose,
  buildAppMenuTemplate,
  buildEditableContextMenuTemplate,
  createSystemProxyFetch,
  startDesktopShell,
}
