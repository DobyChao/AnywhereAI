'use strict'

const CHINESE_PRIMARY_SUBTAGS = new Set(['zh', 'yue', 'cmn', 'wuu', 'nan', 'hak'])
const GREATER_CHINA_REGIONS = new Set(['cn', 'hk', 'mo', 'tw'])

function normalizeTag(raw) {
  return String(raw || '').trim().toLowerCase().replace(/_/g, '-')
}

function classifyLocaleTag(rawTag) {
  if (typeof rawTag !== 'string') return null
  const norm = normalizeTag(rawTag)
  if (!norm) return null
  const primary = norm.split('-')[0]
  if (!primary) return null
  if (CHINESE_PRIMARY_SUBTAGS.has(primary)) return 'zh'
  if (primary === 'en') return 'en'
  return null
}

function extractRegionSubtag(parts) {
  for (let i = 1; i < parts.length; i += 1) {
    const seg = parts[i]
    if (/^[a-z]{2}$/.test(seg)) return seg
  }
  return null
}

function safeIntlLocale() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale || ''
  } catch {
    return ''
  }
}

/**
 * Collect ordered OS preferred locale tags from Electron's `app` APIs (falling back to Node `Intl`).
 * Uses `app.getPreferredSystemLanguages()` first so macOS `zh-Hant-HK` / `zh-Hant-MO` / `yue-*`
 * are preserved even when Electron only bundles `zh_CN.lproj` and `zh_TW.lproj`.
 */
function getDesktopSystemLocales(app) {
  const out = []
  const seen = new Set()
  const push = (tag) => {
    if (typeof tag !== 'string') return
    const trimmed = tag.trim()
    if (!trimmed) return
    const key = normalizeTag(trimmed)
    if (seen.has(key)) return
    seen.add(key)
    out.push(trimmed)
  }

  try {
    const preferred = app && typeof app.getPreferredSystemLanguages === 'function'
      ? app.getPreferredSystemLanguages()
      : null
    if (Array.isArray(preferred)) preferred.forEach(push)
  } catch { /* ignore */ }

  try {
    const locale = app && typeof app.getLocale === 'function' ? app.getLocale() : ''
    push(locale)
  } catch { /* ignore */ }

  push(safeIntlLocale())
  return out
}

function detectDesktopLangFromLocales(locales, fallbackLang = 'en') {
  const list = Array.isArray(locales) ? locales : []
  for (const tag of list) {
    const matched = classifyLocaleTag(tag)
    if (matched) return matched
  }
  for (const tag of list) {
    const region = extractRegionSubtag(normalizeTag(tag).split('-'))
    if (region && GREATER_CHINA_REGIONS.has(region)) return 'zh'
  }
  return fallbackLang === 'zh' ? 'zh' : 'en'
}

/**
 * Resolve desktop initial UI language (`'zh' | 'en'`) for native shell surfaces (tray / desktop pet)
 * before the renderer finishes its first snapshot sync:
 * saved `preferences.json` `lang` > OS system language.
 */
function resolveDesktopInitialLang(options) {
  const { app, rawPrefs, locales } = (options && typeof options === 'object') ? options : {}
  if (typeof rawPrefs === 'string' && rawPrefs.trim()) {
    try {
      const parsed = JSON.parse(rawPrefs)
      if (parsed && (parsed.lang === 'zh' || parsed.lang === 'en')) return parsed.lang
    } catch { /* malformed prefs JSON; fall back to OS locale */ }
  }
  const candidates = Array.isArray(locales) ? locales : getDesktopSystemLocales(app)
  return detectDesktopLangFromLocales(candidates, 'en')
}

module.exports = {
  classifyLocaleTag,
  getDesktopSystemLocales,
  detectDesktopLangFromLocales,
  resolveDesktopInitialLang,
}
