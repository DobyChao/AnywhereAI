/**
 * Single runtime source of truth for the running client version across Electron, Capacitor, and Web/PWA.
 */
declare const __AA_APP_VERSION__: string | undefined

const FALLBACK_VERSION = '0.1.7'

let cachedMobileVersion: string | null = null
let mobileHydrateStarted = false
const listeners = new Set<() => void>()

function emit() {
  for (const fn of listeners) {
    try { fn() } catch { /* ignore */ }
  }
}

export function getBuildVersion(): string {
  try {
    if (typeof __AA_APP_VERSION__ === 'string' && __AA_APP_VERSION__.trim()) {
      return __AA_APP_VERSION__.trim()
    }
  } catch { /* running under node --test without Vite define */ }
  return FALLBACK_VERSION
}

export function getAppVersion(): string {
  if (typeof window !== 'undefined') {
    const nativeVer = typeof window.aaNative?.version === 'string' ? window.aaNative.version.trim() : ''
    if (nativeVer) return nativeVer
  }
  if (cachedMobileVersion) return cachedMobileVersion
  return getBuildVersion()
}

export function subscribeAppVersion(cb: () => void): () => void {
  listeners.add(cb)
  if (!mobileHydrateStarted) {
    mobileHydrateStarted = true
    void hydrateCapacitorAppVersion()
  }
  return () => { listeners.delete(cb) }
}

async function hydrateCapacitorAppVersion(): Promise<void> {
  if (typeof window === 'undefined') return
  const appPlugin = window.Capacitor?.Plugins?.App
  if (!appPlugin || typeof appPlugin.getInfo !== 'function') return
  try {
    const info = await appPlugin.getInfo()
    const v = typeof info?.version === 'string' ? info.version.trim() : ''
    if (v && v !== cachedMobileVersion) {
      cachedMobileVersion = v
      emit()
    }
  } catch { /* fall back to build version */ }
}
