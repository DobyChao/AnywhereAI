// Preload: the only bridge between the web UI and the OS. contextIsolation is on, nodeIntegration is off,
// so the page gets exactly these functions and nothing else. Keep this surface small (SECURITY: it is the trust boundary).
const { contextBridge, ipcRenderer } = require('electron')

const sub = (channel, cb) => {
  const h = (_e, ...args) => cb(...args)
  ipcRenderer.on(channel, h)
  return () => ipcRenderer.removeListener(channel, h)
}

const MAC = process.platform === 'darwin'
const STRIP_H = 38 // must match main.cjs / shell.css --strip-h
// Cache fullscreen state in renderer memory to avoid synchronous IPC on every React render.
let cachedFullscreen = null
let inFlightDeepLink = null
const fullscreenListeners = new Set()
ipcRenderer.on('aa:fullscreen', (_e, on) => {
  const next = !!on
  const changed = cachedFullscreen !== next
  cachedFullscreen = next
  if (!changed) return
  for (const cb of [...fullscreenListeners]) {
    try { cb(next) } catch { /* ignore listener errors */ }
  }
})

contextBridge.exposeInMainWorld('aaNative', {
  platform: process.platform,
  version: ipcRenderer.sendSync('aa:version'),
  // Window chrome: where the OS draws its window buttons, so the web top strip can pad around them.
  titleBar: {
    style: MAC ? 'hiddenInset' : 'overlay',
    insetLeft: MAC ? 80 : 8,
    insetRight: MAC ? 8 : 146,
    height: STRIP_H,
  },
  isFullscreen: () => {
    if (cachedFullscreen === null) cachedFullscreen = !!ipcRenderer.sendSync('aa:is-fullscreen')
    return cachedFullscreen
  },
  onFullscreen: (cb) => {
    if (typeof cb !== 'function') return () => {}
    fullscreenListeners.add(cb)
    return () => { fullscreenListeners.delete(cb) }
  },
  toggleMaximize: () => ipcRenderer.send('aa:toggle-maximize'),
  setTitleBarOverlay: (opts) => ipcRenderer.send('aa:titlebar-overlay', {
    color: String(opts?.color || '').slice(0, 32),
    symbolColor: String(opts?.symbolColor || '').slice(0, 32),
    height: Number(opts?.height) || STRIP_H,
  }),
  notify: (title, body, opts) => ipcRenderer.invoke(
    'aa:notify',
    title == null ? '' : String(title).slice(0, 200),
    body == null ? '' : String(body).slice(0, 500),
    typeof opts?.hash === 'string' ? opts.hash.slice(0, 500) : undefined,
    opts && typeof opts === 'object'
      ? {
          ...(typeof opts.key === 'string' ? { key: opts.key.slice(0, 180) } : {}),
          ...(Array.isArray(opts.tags) ? { tags: opts.tags.slice(0, 12).map((t) => String(t).slice(0, 180)) } : {}),
        }
      : undefined,
  ),
  setBadge: (n) => {
    const v = Number(n)
    ipcRenderer.send('aa:badge', Number.isFinite(v) && v > 0 ? Math.min(99, Math.floor(v)) : 0)
  },
  onCapture: (cb) => sub('aa:capture', cb),
  onNavigate: (cb) => sub('aa:navigate', cb),
  onDeepLink: (cb) => sub('aa:deep-link', cb),
  onSystemResume: (cb) => sub('aa:system-resume', cb),
  consumeDeepLink: () => {
    if (!inFlightDeepLink) {
      inFlightDeepLink = ipcRenderer.invoke('aa:consume-deep-link').finally(() => {
        inFlightDeepLink = null
      })
    }
    return inFlightDeepLink
  },
  openExternal: (url) => ipcRenderer.send('aa:open-external', String(url)),
  writeClipboard: (text) => ipcRenderer.send('aa:clipboard-write', String(text).slice(0, 2000000)),
  downloadFile: (input) => ipcRenderer.invoke('aa:download:start', {
    id: String(input?.id || '').slice(0, 80),
    url: String(input?.url || '').slice(0, 8192),
    filename: String(input?.filename || 'download').slice(0, 300),
    ...(typeof input?.expectedSize === 'number' ? { expectedSize: input.expectedSize } : {}),
    ...(typeof input?.expectedSha256 === 'string' ? { expectedSha256: input.expectedSha256.slice(0, 80) } : {}),
  }),
  cancelDownload: (id) => ipcRenderer.invoke('aa:download:cancel', String(id || '').slice(0, 80)),
  onDownloadProgress: (cb) => sub('aa:download-progress', cb),
  revealDownloadedFile: (savedPath) => ipcRenderer.invoke('aa:download:reveal', String(savedPath || '').slice(0, 4096)),
  openDownloadedFile: (savedPath) => ipcRenderer.invoke('aa:download:open', String(savedPath || '').slice(0, 4096)),
})

// Device node + storage (additive; separate globals so the aaNative allow-list is unchanged). Each call maps to ONE fixed channel;
// results are { ok, value } | { ok:false, error } and the main process re-validates every argument.
const call = (channel, ...args) => ipcRenderer.invoke(channel, ...args)
contextBridge.exposeInMainWorld('aaDevice', {
  status: () => call('aa:device:status'),
  pair: (code, hubUrl) => call('aa:device:pair', { code: String(code).slice(0, 512), ...(hubUrl ? { hubUrl: String(hubUrl).slice(0, 2048) } : {}) }),
  start: () => call('aa:device:start'),
  stop: () => call('aa:device:stop'),
  health: () => call('aa:device:health'),
  dshStart: () => call('aa:device:dsh-start'),
  dshStop: () => call('aa:device:dsh-stop'),
})
contextBridge.exposeInMainWorld('aaStorage', {
  get: () => call('aa:storage:get'),
  validate: (key, path) => call('aa:storage:validate', { key: String(key), path: String(path).slice(0, 4096) }),
  // path omitted => the main process opens a native folder picker.
  move: (key, path) => call('aa:storage:move', { key: String(key), ...(path ? { path: String(path).slice(0, 4096) } : {}) }),
  reveal: (key) => call('aa:storage:reveal', { key: String(key) }),
})

// Device-local append-only JSONL session log: history paints from this file; the hub only supplies deltas.
contextBridge.exposeInMainWorld('aaSessionLog', {
  read: (space, id) => call('aa:sessionlog:read', { space: String(space), id: String(id) }),
  append: (space, id, events) => call('aa:sessionlog:append', { space: String(space), id: String(id), events: Array.isArray(events) ? events : [] }),
  meta: (space, id) => call('aa:sessionlog:meta', { space: String(space), id: String(id) }),
  setMeta: (space, id, meta) => call('aa:sessionlog:setmeta', { space: String(space), id: String(id), meta: meta && typeof meta === 'object' ? meta : {} }),
  drop: (space, id) => call('aa:sessionlog:drop', { space: String(space), id: String(id) }),
})
contextBridge.exposeInMainWorld('aaSetup', {
  ...Object.fromEntries(['status','disconnect','startLocal','connectRemote','scanAgents','scanSshHosts','configureModel','syncModelToServer','listModels','enableAgents','openAssistant','disconnectAgent','joinRemote','inspectMigration','connectRemoteWithMigrationCheck','completeRemoteSwitch','resolvePendingMigration','cancelPendingRemoteSwitch','vaultSyncStatus','probeServer','provisionServer','pickSshKeyFile','bootstrapStart','bootstrapSend','bootstrapStop','bootstrapSubmitSecret','bootstrapConfirm','bootstrapClose','listCustomAcp','saveCustomAcp','deleteCustomAcp','getInteropPrefs','setInteropPrefs'].map(method => [method, input => call('aa:setup:' + method, input)])),
  onProvisionProgress: (cb) => sub('aa:setup:provision-progress', cb),
  onMigrationProgress: (cb) => sub('aa:setup:migration-progress', cb),
  onPendingMigrationChanged: (cb) => sub('aa:setup:pending-migration-changed', cb),
  onVaultSyncState: (cb) => sub('aa:setup:vault-sync-state', cb),
  onBootstrapEvent: (cb) => sub('aa:setup:bootstrap-event', cb),
  onAgentsUpdated: (cb) => sub('aa:setup:agents-updated', cb),
})
contextBridge.exposeInMainWorld('aaRemote', Object.fromEntries(['list','probe','add','update','connect','disconnect','disconnectAgent','remove','removeByDeviceId'].map(method => [method, input => call('aa:remote:' + method, input)])))
// Cache browser secrets and small JSON stores in renderer memory so React `useSyncExternalStore`
// snapshots (`getHub()`) never fire dozens of blocking `ipcRenderer.sendSync` calls on every keystroke.
const secretCache = new Map()
ipcRenderer.on('aa:secrets:changed', () => { secretCache.clear() })
const secretCall = (method, ...args) => { const r = ipcRenderer.sendSync('aa:secrets:' + method, ...args); if (!r?.ok) throw new Error('E_SECURE_STORAGE_UNAVAILABLE'); return r.value }
contextBridge.exposeInMainWorld('aaSecrets', {
  get: (key) => {
    if (secretCache.has(key)) return secretCache.get(key)
    const v = secretCall('get', key)
    secretCache.set(key, v)
    return v
  },
  set: (key, value) => {
    const r = secretCall('set', key, value)
    secretCache.set(key, value)
    return r
  },
  remove: (key) => {
    const r = secretCall('remove', key)
    secretCache.set(key, null)
    return r
  },
})

// Reminder bookkeeping store (userData file; survives the random loopback origin per launch). Additive, small surface.
let cachedPendingSeen
let hasCachedPendingSeen = false
contextBridge.exposeInMainWorld('aaPendingSeen', {
  get: () => {
    if (hasCachedPendingSeen) return cachedPendingSeen
    cachedPendingSeen = ipcRenderer.sendSync('aa:pending-seen:get')
    hasCachedPendingSeen = true
    return cachedPendingSeen
  },
  set: (value) => {
    const s = String(value).slice(0, 200000)
    const ok = ipcRenderer.sendSync('aa:pending-seen:set', s)
    if (ok) {
      cachedPendingSeen = s
      hasCachedPendingSeen = true
    }
    return ok
  },
})

let cachedPrefs
let hasCachedPrefs = false
let cachedSystemLocales = null
contextBridge.exposeInMainWorld('aaPreferences', {
  get: () => {
    if (hasCachedPrefs) return cachedPrefs
    cachedPrefs = ipcRenderer.sendSync('aa:prefs:get')
    hasCachedPrefs = true
    return cachedPrefs
  },
  set: (v) => {
    const ok = ipcRenderer.sendSync('aa:prefs:set', v)
    if (ok) {
      cachedPrefs = v
      hasCachedPrefs = true
    }
    return ok
  },
  systemLocales: () => {
    if (Array.isArray(cachedSystemLocales)) return cachedSystemLocales
    const res = ipcRenderer.sendSync('aa:prefs:system-locales')
    cachedSystemLocales = Array.isArray(res) ? res.filter((x) => typeof x === 'string') : []
    return cachedSystemLocales
  },
})

// Native browser workspace: fixed operations only. Guests have no preload and cannot access this bridge.
// Direct local PTY (this computer + locally hosted SSH relays). Other remote machines use the hub terminal path.
contextBridge.exposeInMainWorld('aaTerminal', {
  canDirect: (input) => call('aa:terminal:can-direct', input),
  open: (input) => call('aa:terminal:open', input),
  input: (input) => call('aa:terminal:input', input),
  resize: (input) => call('aa:terminal:resize', input),
  close: (input) => call('aa:terminal:close', input),
  onData: (cb) => sub('aa:terminal:data', cb),
  onExit: (cb) => sub('aa:terminal:exit', cb),
})

contextBridge.exposeInMainWorld('aaBrowser', {
  open: input => call('aa:browser:open', input),
  navigate: input => call('aa:browser:navigate', input),
  action: input => call('aa:browser:action', input),
  layout: input => call('aa:browser:layout', input),
  state: input => call('aa:browser:state', input),
  close: input => call('aa:browser:close', input),
  onEvent: cb => sub('aa:browser:event', cb),
})

// Local on-device speech-to-text (SenseVoice ONNX in desktop/runtime; audio never leaves this machine).
contextBridge.exposeInMainWorld('aaSpeech', {
  status: () => call('aa:speech:status'),
  configure: (patch) => call('aa:speech:configure', patch && typeof patch === 'object' ? {
    ...(typeof patch.enabled === 'boolean' ? { enabled: patch.enabled } : {}),
    ...(typeof patch.modelDir === 'string' ? { modelDir: patch.modelDir.slice(0, 4096) } : {}),
    ...(typeof patch.downloadSource === 'string' ? { downloadSource: patch.downloadSource.slice(0, 32) } : {}),
    ...(typeof patch.language === 'string' ? { language: patch.language.slice(0, 32) } : {}),
    ...(typeof patch.inputDeviceId === 'string' ? { inputDeviceId: patch.inputDeviceId.slice(0, 256) } : {}),
    ...(typeof patch.autoPromptDownload === 'boolean' ? { autoPromptDownload: patch.autoPromptDownload } : {}),
  } : {}),
  validateDir: (dirPath) => call('aa:speech:validate-dir', { path: typeof dirPath === 'string' ? dirPath.slice(0, 4096) : '' }),
  pickDir: () => call('aa:speech:pick-dir'),
  revealDir: () => call('aa:speech:reveal-dir'),
  deleteModels: () => call('aa:speech:delete-models'),
  unload: () => call('aa:speech:unload'),
  requestMicPermission: () => call('aa:speech:request-mic'),
  prepare: (opts) => call('aa:speech:prepare', opts && typeof opts === 'object' ? {
    ...(typeof opts.downloadSource === 'string' ? { downloadSource: opts.downloadSource.slice(0, 32) } : {}),
    ...(typeof opts.modelDir === 'string' ? { modelDir: opts.modelDir.slice(0, 4096) } : {}),
  } : {}),
  cancelPrepare: () => call('aa:speech:cancel-prepare'),
  transcribe: (input) => call('aa:speech:transcribe', {
    audioBase64: typeof input?.audioBase64 === 'string' ? input.audioBase64 : '',
    language: typeof input?.language === 'string' ? input.language : 'auto',
  }),
  cancelTranscribe: () => call('aa:speech:cancel-transcribe'),
  onStatus: (cb) => sub('aa:speech:status', cb),
})

// Desktop Pet (always-on-top Quiet Cat window): strict allow-list, main-window origin only.
contextBridge.exposeInMainWorld('aaPet', {
  status: () => call('aa:pet:status'),
  configure: (patch) => call('aa:pet:configure', patch && typeof patch === 'object' ? {
    ...(typeof patch.enabled === 'boolean' ? { enabled: patch.enabled } : {}),
    ...(typeof patch.scale === 'string' ? { scale: patch.scale.slice(0, 8) } : {}),
    ...(typeof patch.autoSleep === 'boolean' ? { autoSleep: patch.autoSleep } : {}),
    ...(typeof patch.showProactivePill === 'boolean' ? { showProactivePill: patch.showProactivePill } : {}),
  } : {}),
  resetPosition: () => call('aa:pet:reset-position'),
  syncSnapshot: (snapshot) => ipcRenderer.send('aa:pet:sync', snapshot && typeof snapshot === 'object' ? snapshot : {}),
  notifyResult: (result) => ipcRenderer.send('aa:pet:result', result && typeof result === 'object' ? result : {}),
  onAction: (cb) => sub('aa:pet:action', cb),
  onConfig: (cb) => sub('aa:pet:config', cb),
})

// macOS Menu Bar (Tray) notification icon & popover bridge (strict allow-list, main-window origin only).
contextBridge.exposeInMainWorld('aaTray', {
  getState: () => call('aa:tray:get-state'),
  setEnabled: (enabled) => call('aa:tray:set-enabled', Boolean(enabled)),
  syncReminders: (payload) => ipcRenderer.send('aa:tray:sync', payload && typeof payload === 'object' ? payload : {}),
  dismissOsNotifications: (match) => ipcRenderer.send('aa:tray:dismiss-os-notifs', match && typeof match === 'object' ? {
    all: Boolean(match.all),
    keys: Array.isArray(match.keys) ? match.keys.slice(0, 100).map((k) => String(k).slice(0, 180)) : [],
    hashes: Array.isArray(match.hashes) ? match.hashes.slice(0, 100).map((h) => String(h).slice(0, 500)) : [],
  } : {}),
  onState: (cb) => sub('aa:tray:state', cb),
  onCommand: (cb) => sub('aa:tray:command', cb),
})

// In-app Desktop Updater & Desktop-driven Server Auto-Upgrade bridge (strict allow-list, main-window origin only).
contextBridge.exposeInMainWorld('aaUpdater', {
  getState: () => call('aa:updater:state'),
  check: (opts) => call('aa:updater:check', opts && typeof opts === 'object' ? {
    silent: Boolean(opts.silent),
    ...(typeof opts.mirrorPrefix === 'string' ? { mirrorPrefix: opts.mirrorPrefix.slice(0, 512) } : {}),
  } : {}),
  download: (opts) => call('aa:updater:download', opts && typeof opts === 'object' ? {
    ...(typeof opts.mirrorPrefix === 'string' ? { mirrorPrefix: opts.mirrorPrefix.slice(0, 512) } : {}),
  } : {}),
  cancelDownload: () => call('aa:updater:cancel-download'),
  installAndRestart: (opts) => call('aa:updater:install', opts && typeof opts === 'object' ? {
    ...(opts.serverUpgrade && typeof opts.serverUpgrade === 'object' ? {
      serverUpgrade: {
        triggered: Boolean(opts.serverUpgrade.triggered),
        ...(typeof opts.serverUpgrade.fromVersion === 'string' ? { fromVersion: opts.serverUpgrade.fromVersion.slice(0, 64) } : {}),
        ...(typeof opts.serverUpgrade.toVersion === 'string' ? { toVersion: opts.serverUpgrade.toVersion.slice(0, 64) } : {}),
      },
    } : {}),
  } : {}),
  setMirrorPrefix: (mirrorPrefix) => call('aa:updater:set-mirror', {
    mirrorPrefix: typeof mirrorPrefix === 'string' ? mirrorPrefix.slice(0, 512) : '',
  }),
  setAutoDownload: (enabled) => call('aa:updater:set-auto-download', {
    enabled: Boolean(enabled),
  }),
  applyWebHotUpdate: (opts) => call('aa:updater:web-apply', opts && typeof opts === 'object' ? {
    ...(typeof opts.mirrorPrefix === 'string' ? { mirrorPrefix: opts.mirrorPrefix.slice(0, 512) } : {}),
    ...(opts.deferReload === true ? { deferReload: true } : {}),
  } : {}),
  reloadWebBundle: () => call('aa:updater:web-reload'),
  cancelWebHotUpdate: () => call('aa:updater:web-cancel'),
  confirmWebBundle: () => call('aa:updater:web-confirm'),
  rollbackWebHotUpdate: () => call('aa:updater:web-rollback'),
  dismissReminder: (opts) => call('aa:updater:dismiss-reminder', opts && typeof opts === 'object' ? {
    action: opts.action === 'skip' ? 'skip' : 'later',
  } : { action: 'later' }),
  clearJustUpdated: () => call('aa:updater:clear-just-updated'),
  openDownload: (opts) => call('aa:updater:open-download', opts && typeof opts === 'object' ? {
    preferReleasePage: Boolean(opts.preferReleasePage),
  } : {}),
  onState: (cb) => sub('aa:updater:state-changed', cb),
  getServerContext: () => call('aa:updater:server-context'),
  inspectServer: (input) => call('aa:updater:server-inspect', input && typeof input === 'object' ? input : {}),
  upgradeServer: (input) => call('aa:updater:server-upgrade', input && typeof input === 'object' ? input : {}),
  autoUpgradeServer: (input) => call('aa:updater:server-auto-upgrade', input && typeof input === 'object' ? {
    ...(input.force === true ? { force: true } : {}),
    ...(typeof input.mirrorPrefix === 'string' ? { mirrorPrefix: input.mirrorPrefix.slice(0, 512) } : {}),
  } : {}),
  getServerAutoState: () => call('aa:updater:server-auto-state'),
  resetServerAutoState: () => call('aa:updater:server-auto-reset'),
  cancelServerUpgrade: () => call('aa:updater:server-cancel'),
  onServerProgress: (cb) => sub('aa:updater:server-progress', cb),
  onServerAutoState: (cb) => sub('aa:updater:server-state', cb),
})

// Desktop diagnostics & DevTools bridge (additive separate global so aaNative allow-list stays untouched; main-window origin only).
contextBridge.exposeInMainWorld('aaDiagnostics', {
  getInfo: () => call('aa:diagnostics:info'),
  toggleDevTools: () => call('aa:diagnostics:toggle-devtools'),
  openDevTools: () => call('aa:diagnostics:open-devtools'),
  openLogDir: () => call('aa:diagnostics:open-log-dir'),
  setVerbose: (verbose) => call('aa:diagnostics:set-verbose', { verbose: Boolean(verbose) }),
  clearLogs: () => call('aa:diagnostics:clear-logs'),
  getRecentLogs: (opts) => call('aa:diagnostics:recent-logs', opts && typeof opts === 'object' ? {
    ...(typeof opts.maxLines === 'number' ? { maxLines: opts.maxLines } : {}),
    ...(typeof opts.maxBytesPerChannel === 'number' ? { maxBytesPerChannel: opts.maxBytesPerChannel } : {}),
  } : {}),
  reportRendererError: (entry) => call('aa:diagnostics:report-error', entry && typeof entry === 'object' ? {
    ...(typeof entry.kind === 'string' ? { kind: entry.kind.slice(0, 60) } : {}),
    ...(typeof entry.level === 'string' ? { level: entry.level.slice(0, 16) } : {}),
    ...(typeof entry.message === 'string' ? { message: entry.message.slice(0, 800) } : {}),
    ...(typeof entry.route === 'string' ? { route: entry.route.slice(0, 200) } : {}),
    ...(typeof entry.source === 'string' ? { source: entry.source.slice(0, 300) } : {}),
    ...(typeof entry.code === 'string' ? { code: entry.code.slice(0, 100) } : {}),
    ...(typeof entry.status === 'number' ? { status: entry.status } : {}),
    ...(typeof entry.method === 'string' ? { method: entry.method.slice(0, 16) } : {}),
    ...(typeof entry.path === 'string' ? { path: entry.path.slice(0, 240) } : {}),
    ...(typeof entry.stack === 'string' ? { stack: entry.stack.slice(0, 1200) } : {}),
  } : {}),
})
