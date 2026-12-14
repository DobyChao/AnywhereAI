// Cross-platform Playwright Chromium wrapper for DS-Bot's built-in browser plugin (`playwrightUrl`).
// Resolves Playwright-managed Chromium/Headless-Shell across server (`PLAYWRIGHT_BROWSERS_PATH` / `$AA_HOME/browsers`)
// and desktop (`AA_USER_HOME` cache + system Chrome/Edge/Chromium) without modifying upstream `ds-bot`,
// and ensures Linux systemd (`NoNewPrivileges=true`) / container / AppArmor hosts launch cleanly with `--no-sandbox`.
import { accessSync, constants, existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'

const SANDBOX_ERROR_RE = /no usable sandbox|failed to move to new namespace|suid sandbox|zygote|operation not permitted|setuid_sandbox/i

export function isExecutableFile(filePath, platform = process.platform) {
  if (typeof filePath !== 'string' || filePath.trim() === '') return false
  try {
    const st = statSync(filePath)
    if (!st.isFile()) return false
    if (platform !== 'win32') {
      accessSync(filePath, constants.X_OK)
    }
    return true
  } catch {
    return false
  }
}

function headlessShellRelativeCandidates(platform, arch) {
  if (platform === 'linux') {
    return arch === 'arm64'
      ? [
          ['chrome-headless-shell-linux-arm64', 'chrome-headless-shell'],
          ['chrome-linux', 'headless_shell'],
        ]
      : [
          ['chrome-headless-shell-linux64', 'chrome-headless-shell'],
          ['chrome-linux', 'headless_shell'],
        ]
  }
  if (platform === 'darwin') {
    return arch === 'arm64'
      ? [
          ['chrome-headless-shell-mac-arm64', 'chrome-headless-shell'],
          ['chrome-mac', 'headless_shell'],
        ]
      : [
          ['chrome-headless-shell-mac-x64', 'chrome-headless-shell'],
          ['chrome-mac', 'headless_shell'],
        ]
  }
  if (platform === 'win32') {
    return [
      ['chrome-headless-shell-win64', 'chrome-headless-shell.exe'],
      ['chrome-win', 'headless_shell.exe'],
    ]
  }
  return []
}

function fullChromiumRelativeCandidates(platform, arch) {
  if (platform === 'linux') {
    return arch === 'arm64'
      ? [
          ['chrome-linux-arm64', 'chrome'],
          ['chrome-linux', 'chrome'],
        ]
      : [
          ['chrome-linux64', 'chrome'],
          ['chrome-linux', 'chrome'],
        ]
  }
  if (platform === 'darwin') {
    return arch === 'arm64'
      ? [
          ['chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'],
          ['chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'],
        ]
      : [
          ['chrome-mac-x64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'],
          ['chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'],
        ]
  }
  if (platform === 'win32') {
    return [
      ['chrome-win64', 'chrome.exe'],
      ['chrome-win', 'chrome.exe'],
    ]
  }
  return []
}

function listRevisionDirs(cacheDir, prefix, readDirFn = readdirSync) {
  let entries
  try {
    entries = readDirFn(cacheDir, { withFileTypes: true })
  } catch {
    return []
  }
  const matched = []
  for (const ent of entries) {
    const name = typeof ent === 'string' ? ent : ent?.name
    if (typeof name !== 'string' || !name.startsWith(prefix)) continue
    if (typeof ent !== 'string' && typeof ent?.isDirectory === 'function' && !ent.isDirectory()) continue
    const revStr = name.slice(prefix.length)
    const rev = /^\d+$/.test(revStr) ? Number(revStr) : 0
    matched.push({ name, rev })
  }
  matched.sort((a, b) => b.rev - a.rev || b.name.localeCompare(a.name))
  return matched.map((m) => join(cacheDir, m.name))
}

function findInPlaywrightCache(cacheDir, { headless, platform, arch, pathExists, readDirFn }) {
  const groups = headless
    ? [
        { prefix: 'chromium_headless_shell-', rels: headlessShellRelativeCandidates(platform, arch) },
        { prefix: 'chromium-', rels: fullChromiumRelativeCandidates(platform, arch) },
      ]
    : [
        { prefix: 'chromium-', rels: fullChromiumRelativeCandidates(platform, arch) },
      ]
  for (const group of groups) {
    const revDirs = listRevisionDirs(cacheDir, group.prefix, readDirFn)
    for (const revDir of revDirs) {
      for (const segments of group.rels) {
        const candidate = join(revDir, ...segments)
        if (pathExists(candidate)) return candidate
      }
    }
  }
  return undefined
}

export function candidatePlaywrightCacheDirs({ env = process.env, platform = process.platform } = {}) {
  const dirs = []
  const push = (d) => {
    if (typeof d !== 'string') return
    const trimmed = d.trim()
    if (!trimmed || trimmed === '0') return
    if (!dirs.includes(trimmed)) dirs.push(trimmed)
  }

  push(env?.PLAYWRIGHT_BROWSERS_PATH)
  if (env?.AA_HOME) push(join(env.AA_HOME, 'browsers'))
  if (platform === 'linux') {
    push('/var/lib/anywhereai-chief/browsers')
    push('/var/lib/anywhereai/browsers')
    push('/var/lib/anywhereai/data/browser/browsers')
  }

  const homes = []
  for (const h of [env?.AA_USER_HOME, env?.HOME]) {
    if (typeof h === 'string' && h.trim() !== '' && !homes.includes(h.trim())) {
      homes.push(h.trim())
    }
  }
  for (const home of homes) {
    if (platform === 'darwin') {
      push(join(home, 'Library', 'Caches', 'ms-playwright'))
    } else if (platform === 'linux') {
      push(join(home, '.cache', 'ms-playwright'))
    } else if (platform === 'win32') {
      if (env?.LOCALAPPDATA) push(join(env.LOCALAPPDATA, 'ms-playwright'))
      push(join(home, 'AppData', 'Local', 'ms-playwright'))
    }
  }

  return dirs
}

export function systemBrowserCandidates({ env = process.env, platform = process.platform } = {}) {
  if (platform === 'darwin') {
    const list = [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    ]
    const userHome = typeof env?.AA_USER_HOME === 'string' && env.AA_USER_HOME.trim() !== '' ? env.AA_USER_HOME.trim() : ''
    if (userHome) {
      list.push(
        join(userHome, 'Applications', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'),
        join(userHome, 'Applications', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
      )
    }
    return list
  }
  if (platform === 'linux') {
    return [
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/bin/microsoft-edge',
      '/usr/bin/microsoft-edge-stable',
      '/snap/bin/chromium',
    ]
  }
  if (platform === 'win32') {
    const pf = env?.PROGRAMFILES || 'C:\\Program Files'
    const pf86 = env?.['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)'
    const local = env?.LOCALAPPDATA || ''
    const list = [
      join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    ]
    if (local) {
      list.push(
        join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        join(local, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      )
    }
    return list
  }
  return []
}

/**
 * Resolve an existing Chromium / Chrome / Headless-Shell binary across server & desktop layouts.
 */
export function resolveBrowserExecutable({
  headless = true,
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  playwrightChromium,
  pathExists,
  readDirFn = readdirSync,
} = {}) {
  const exists = typeof pathExists === 'function' ? pathExists : (p) => isExecutableFile(p, platform)

  const explicit = typeof env?.AA_BROWSER_EXECUTABLE_PATH === 'string' ? env.AA_BROWSER_EXECUTABLE_PATH.trim() : ''
  if (explicit && exists(explicit)) {
    return { executablePath: explicit, source: 'env', searchedCaches: [] }
  }

  const searchedCaches = candidatePlaywrightCacheDirs({ env, platform })
  for (const cacheDir of searchedCaches) {
    const found = findInPlaywrightCache(cacheDir, { headless, platform, arch, pathExists: exists, readDirFn })
    if (found) {
      return { executablePath: found, source: 'playwright-cache', cacheDir, searchedCaches }
    }
  }

  if (playwrightChromium && typeof playwrightChromium.executablePath === 'function') {
    try {
      const pwDefault = playwrightChromium.executablePath()
      if (pwDefault && exists(pwDefault)) {
        return { executablePath: pwDefault, source: 'playwright-default', searchedCaches }
      }
    } catch { /* ignore */ }
  }

  for (const sysPath of systemBrowserCandidates({ env, platform })) {
    if (exists(sysPath)) {
      return { executablePath: sysPath, source: 'system', searchedCaches }
    }
  }

  return { executablePath: undefined, source: 'none', searchedCaches }
}

export function shouldUseLinuxNoSandbox({
  platform = process.platform,
  env = process.env,
  procStatusPath = '/proc/self/status',
  existsFn = existsSync,
  readTextFn = (p) => readFileSync(p, 'utf8'),
} = {}) {
  if (platform !== 'linux') return false
  const raw = typeof env?.AA_BROWSER_NO_SANDBOX === 'string' ? env.AA_BROWSER_NO_SANDBOX.trim().toLowerCase() : ''
  if (raw === '0' || raw === 'false') return false
  if (raw === '1' || raw === 'true') return true
  if (existsFn('/.dockerenv') || existsFn('/run/.containerenv')) return true
  try {
    const status = readTextFn(procStatusPath)
    if (/^NoNewPrivs:\s*1\b/m.test(status)) return true
  } catch { /* ignore */ }
  return false
}

export function appendNoSandboxArgs(args) {
  const next = Array.isArray(args) ? [...args] : []
  if (!next.includes('--no-sandbox')) next.push('--no-sandbox')
  if (!next.includes('--disable-setuid-sandbox')) next.push('--disable-setuid-sandbox')
  return next
}

export const LOW_MEM_HEADLESS_ARGS = Object.freeze([
  '--disable-gpu',
  '--disable-software-rasterizer',
  '--disable-extensions',
  '--disable-background-networking',
  '--disable-sync',
  '--disable-default-apps',
  '--disable-component-update',
  '--no-first-run',
  '--metrics-recording-only',
  '--mute-audio',
  '--renderer-process-limit=2',
  '--js-flags=--max-old-space-size=192',
])

export function appendLowMemBrowserArgs(args, { headless = true, env = process.env } = {}) {
  const next = Array.isArray(args) ? [...args] : []
  if (!headless || env?.AA_BROWSER_LOW_MEM === '0') return next
  const existingPrefixes = new Set(next.map((flag) => String(flag).split('=')[0]))
  for (const flag of LOW_MEM_HEADLESS_ARGS) {
    const prefix = flag.split('=')[0]
    if (!existingPrefixes.has(prefix)) {
      next.push(flag)
      existingPrefixes.add(prefix)
    }
  }
  return next
}

function resolveMaxBrowserTabs(env) {
  const raw = env?.AA_BROWSER_MAX_TABS
  if (raw === undefined || raw === '') return 6
  const parsed = Number.parseInt(String(raw), 10)
  if (!Number.isFinite(parsed) || parsed <= 0) return 0
  return Math.max(1, Math.min(32, parsed))
}

function attachTabGuard(context, maxTabs) {
  if (!maxTabs || !context || typeof context.on !== 'function' || typeof context.pages !== 'function') return context
  context.on('page', () => {
    try {
      const open = context.pages().filter((p) => typeof p?.isClosed !== 'function' || !p.isClosed())
      if (open.length <= maxTabs) return
      const excess = open.length - maxTabs
      for (let i = 0; i < excess; i += 1) {
        const victim = open[i]
        if (victim && typeof victim.close === 'function') {
          void Promise.resolve(victim.close()).catch(() => {})
        }
      }
    } catch { /* best effort tab pruning */ }
  })
  return context
}

export function isSandboxLaunchError(err) {
  const msg = err instanceof Error ? err.message : String(err ?? '')
  return SANDBOX_ERROR_RE.test(msg)
}

export function formatMissingBrowserError({ platform = process.platform, searchedCaches = [] } = {}) {
  const checked = searchedCaches.length > 0 ? ` (searched: ${searchedCaches.slice(0, 4).join(', ')})` : ''
  if (platform === 'linux') {
    return `No headless Chromium/Chrome executable found on this server${checked}. Re-run AnywhereAI install-server.sh (without --without-browser) or install chromium-headless-shell / system chromium.`
  }
  return `No Chromium/Chrome executable found on this machine${checked}. Install Google Chrome/Edge or Playwright Chromium and retry.`
}

let cachedPlaywrightCore

function loadPlaywrightCore() {
  if (cachedPlaywrightCore) return cachedPlaywrightCore
  const anchors = [
    process.env.AA_DSH_INSTALL_ANCHOR,
    import.meta.url,
    new URL('../../desktop/runtime/package.json', import.meta.url),
  ]
  for (const anchor of anchors) {
    if (!anchor) continue
    try {
      if (typeof anchor === 'string' && !anchor.startsWith('file:') && !existsSync(anchor)) continue
      if (anchor instanceof URL && !existsSync(anchor)) continue
      const req = createRequire(anchor)
      const mod = req('playwright-core')
      if (mod?.chromium) {
        cachedPlaywrightCore = mod
        return cachedPlaywrightCore
      }
    } catch { /* try next anchor */ }
  }
  throw new Error('playwright-core could not be resolved from AnywhereAI runtime.')
}

/**
 * Wrap a Playwright `chromium` browser type with automatic binary discovery and Linux sandbox resilience.
 */
export function createWrappedChromium(getBaseChromium, hooks = {}) {
  const envFn = hooks.getEnv ?? (() => process.env)
  const platform = hooks.platform ?? process.platform
  const arch = hooks.arch ?? process.arch

  function prepareLaunchOptions(baseChromium, options = {}) {
    const env = envFn()
    const headless = options?.headless !== false
    const next = { ...options }
    if (!next.executablePath) {
      const resolved = resolveBrowserExecutable({
        headless,
        env,
        platform,
        arch,
        playwrightChromium: baseChromium,
        pathExists: hooks.pathExists,
        readDirFn: hooks.readDirFn,
      })
      if (!resolved.executablePath) {
        throw new Error(formatMissingBrowserError({ platform, searchedCaches: resolved.searchedCaches }))
      }
      next.executablePath = resolved.executablePath
    }
    if (headless && env?.AA_BROWSER_LOW_MEM !== '0') {
      next.args = appendLowMemBrowserArgs(next.args, { headless, env })
    }
    const useNoSandbox = shouldUseLinuxNoSandbox({
      platform,
      env,
      procStatusPath: hooks.procStatusPath,
      existsFn: hooks.existsFn,
      readTextFn: hooks.readTextFn,
    })
    if (useNoSandbox) {
      next.chromiumSandbox = false
      next.args = appendNoSandboxArgs(next.args)
    }
    return { next, useNoSandbox }
  }

  async function invokeLaunch(methodName, invokeArgs, optionsArgIndex) {
    const base = getBaseChromium()
    const rawOpts = invokeArgs[optionsArgIndex] ?? {}
    const { next, useNoSandbox } = prepareLaunchOptions(base, rawOpts)
    const maxTabs = resolveMaxBrowserTabs(envFn())
    const callArgs = [...invokeArgs]
    callArgs[optionsArgIndex] = next
    try {
      const launched = await base[methodName](...callArgs)
      return methodName === 'launchPersistentContext' ? attachTabGuard(launched, maxTabs) : launched
    } catch (err) {
      if (platform === 'linux' && !useNoSandbox && isSandboxLaunchError(err)) {
        const retryOpts = {
          ...next,
          chromiumSandbox: false,
          args: appendNoSandboxArgs(next.args),
        }
        const retryArgs = [...invokeArgs]
        retryArgs[optionsArgIndex] = retryOpts
        const launched = await base[methodName](...retryArgs)
        return methodName === 'launchPersistentContext' ? attachTabGuard(launched, maxTabs) : launched
      }
      throw err
    }
  }

  return new Proxy({}, {
    get(_target, prop) {
      if (prop === 'launchPersistentContext') {
        return (userDataDir, options) => invokeLaunch('launchPersistentContext', [userDataDir, options], 1)
      }
      if (prop === 'launch') {
        return (options) => invokeLaunch('launch', [options], 0)
      }
      if (prop === 'executablePath') {
        return () => {
          const base = getBaseChromium()
          const resolved = resolveBrowserExecutable({
            headless: true,
            env: envFn(),
            platform,
            arch,
            playwrightChromium: base,
            pathExists: hooks.pathExists,
            readDirFn: hooks.readDirFn,
          })
          return resolved.executablePath ?? base.executablePath()
        }
      }
      const base = getBaseChromium()
      const val = base[prop]
      return typeof val === 'function' ? val.bind(base) : val
    },
  })
}

export const chromium = createWrappedChromium(() => loadPlaywrightCore().chromium)

export default { chromium }
