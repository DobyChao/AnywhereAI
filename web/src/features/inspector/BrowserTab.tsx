// Native web-page presentation, own implementation following DSH ui-sidebar-browser's
// navigation/presentation separation. The Electron guest is independent of React DOM mounting.
import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowLeft, ArrowRight, ExternalLink, Loader2, RotateCw, Square } from 'lucide-react'
import { Globe } from '../../ui/icons'
import { useT } from '../../lib/i18n'
import { useActivePage } from '../../lib/active'
import { openExternal } from '../../lib/native'
import { browserAvailable, subscribeBrowserTabEvents, type BrowserFrameState } from '../../lib/browserNative'
import { sanitizeBrowserUrl } from './browserTabs'
import './browser-tab.css'

export interface BrowserTabStateUpdate {
  url: string
  title: string
  loading: boolean
  error: string | null
}

export interface BrowserTabProps {
  id: string
  active: boolean
  initialUrl?: string
  focusAddressTick?: number
  onTitle?: (title: string, url: string) => void
  onStateChange?: (update: BrowserTabStateUpdate) => void
  onOpenRequested?: (url: string) => void
}
const emptyFrame = (id: string): BrowserFrameState => ({ id, url: '', title: '', loading: false, canBack: false, canForward: false, error: null })

export function BrowserTab({
  id,
  active,
  initialUrl = '',
  focusAddressTick = 0,
  onTitle,
  onStateChange,
  onOpenRequested,
}: BrowserTabProps) {
  const t = useT()
  const pageActive = useActivePage()
  const [everActive, setEverActive] = useState(active)
  const [state, setState] = useState<BrowserFrameState>(() => emptyFrame(id))
  const [address, setAddress] = useState(initialUrl)
  const [error, setError] = useState<string | null>(null)
  const [ready, setReady] = useState(false)
  const viewport = useRef<HTMLDivElement>(null)
  const addressInput = useRef<HTMLInputElement>(null)
  const initial = useRef(initialUrl)
  const editing = useRef(false)
  const opening = useRef(false)
  const mounted = useRef(true)
  useEffect(() => () => { mounted.current = false }, [])
  const lastFocusTick = useRef(0)
  const callbacks = useRef({ onTitle, onStateChange, onOpenRequested })
  callbacks.current = { onTitle, onStateChange, onOpenRequested }

  const reportError = useCallback((code: string, fallbackUrl = '') => {
    setError(code)
    callbacks.current.onStateChange?.({ url: fallbackUrl, title: '', loading: false, error: code })
  }, [])

  const accept = useCallback((value: BrowserFrameState) => {
    setState(value)
    if (value.url && !editing.current) setAddress(value.url)
    setError(value.error)
    callbacks.current.onStateChange?.({
      url: value.url,
      title: value.title,
      loading: value.loading,
      error: value.error,
    })
    if (value.url) {
      let fallbackTitle = value.url
      try { fallbackTitle = new URL(value.url).hostname || value.url } catch { /* keep raw */ }
      callbacks.current.onTitle?.(value.title || fallbackTitle, value.url)
    }
  }, [])

  useEffect(() => { if (active) setEverActive(true) }, [active])

  // Focus the address bar when explicitly requested (e.g. clicking `+` New Tab or pressing Cmd/Ctrl+T).
  useEffect(() => {
    if (!active || !pageActive || focusAddressTick <= lastFocusTick.current) return
    lastFocusTick.current = focusAddressTick
    const frame = requestAnimationFrame(() => {
      addressInput.current?.focus()
      addressInput.current?.select()
    })
    return () => cancelAnimationFrame(frame)
  }, [active, pageActive, focusAddressTick])

  useEffect(() => {
    const bridge = window.aaBrowser
    if (!bridge || !everActive) return
    let cancelled = false
    setReady(false)
    opening.current = true
    const off = subscribeBrowserTabEvents(id, (event) => {
      if (cancelled) return
      if (event.kind === 'state') accept(event.state)
      else if (callbacks.current.onOpenRequested) callbacks.current.onOpenRequested(event.url)
      else void bridge.navigate({ id, url: event.url }).then(result => { if (!cancelled && !result.ok) reportError(result.error.code, event.url) })
    })
    const rawInit = initial.current.trim()
    const safeInit = rawInit ? sanitizeBrowserUrl(rawInit) : ''
    if (rawInit && !safeInit) {
      opening.current = false
      reportError('E_BROWSER_URL', rawInit)
      return () => {
        cancelled = true
        off()
      }
    }
    void bridge.open({ id, url: safeInit || '' }).then(result => {
      opening.current = false
      if (cancelled) { if (result.ok) void bridge.close({ id }).catch(() => undefined); return }
      if (result.ok) { accept(result.value); setReady(true) } else reportError(result.error.code, safeInit || '')
    }).catch(() => {
      opening.current = false
      if (!cancelled) reportError('E_BROWSER_UNAVAILABLE', safeInit || '')
    })
    return () => {
      cancelled = true
      opening.current = false
      off()
      void bridge.close({ id }).catch(() => undefined)
    }
  }, [id, everActive, accept, reportError])

  // Native content is clipped to the placeholder, and detached when a page, tab, or modal covers it.
  useEffect(() => {
    const bridge = window.aaBrowser, element = viewport.current
    if (!bridge || !element || !ready) return
    let frame = 0
    const sync = () => {
      frame = 0
      const rect = element.getBoundingClientRect()
      const style = getComputedStyle(element)
      const modal = [...document.querySelectorAll<HTMLElement>('[role="dialog"]')].some(el => {
        const s = getComputedStyle(el); return s.display !== 'none' && s.visibility !== 'hidden' && el.getBoundingClientRect().height > 0
      })
      const paneResizing = document.body.classList.contains('is-pane-resizing')
      const visible = active && pageActive && !!state.url && !error && !document.hidden && !modal && !paneResizing
        && style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0
      void bridge.layout({ id, visible, bounds: { x: rect.x, y: rect.y, width: rect.width, height: rect.height } }).catch(() => undefined)
    }
    const schedule = () => { if (!frame) frame = requestAnimationFrame(sync) }
    const resize = new ResizeObserver(schedule)
    resize.observe(element)
    const changes = new MutationObserver(schedule)
    changes.observe(document.body, { attributes: true, childList: true, subtree: true, attributeFilter: ['class', 'style', 'data-active', 'aria-hidden'] })
    window.addEventListener('resize', schedule)
    window.addEventListener('scroll', schedule, true)
    document.addEventListener('visibilitychange', schedule)
    sync()
    return () => {
      if (frame) cancelAnimationFrame(frame)
      resize.disconnect(); changes.disconnect()
      window.removeEventListener('resize', schedule); window.removeEventListener('scroll', schedule, true)
      document.removeEventListener('visibilitychange', schedule)
      void bridge.layout({ id, visible: false }).catch(() => undefined)
    }
  }, [id, active, pageActive, ready, state.url, error])

  const navigate = () => {
    const bridge = window.aaBrowser
    const target = address.trim()
    if (!target || !bridge || opening.current) return
    const safeUrl = sanitizeBrowserUrl(target)
    if (!safeUrl) {
      editing.current = false
      reportError('E_BROWSER_URL', state.url || target)
      return
    }
    setError(null)
    editing.current = false
    if (!ready) {
      opening.current = true
      void bridge.open({ id, url: safeUrl }).then(result => {
        opening.current = false
        if (!mounted.current) { if (result.ok) void bridge.close({ id }).catch(() => undefined); return }
        if (result.ok) { accept(result.value); setReady(true) } else reportError(result.error.code, safeUrl)
      }).catch(() => {
        opening.current = false
        if (mounted.current) reportError('E_BROWSER_UNAVAILABLE', safeUrl)
      })
      return
    }
    void bridge.navigate({ id, url: safeUrl }).then(result => {
      if (!mounted.current) return
      if (result.ok) accept(result.value)
      else reportError(result.error.code, state.url || safeUrl)
    }).catch(() => { if (mounted.current) reportError('E_BROWSER_UNAVAILABLE', state.url || safeUrl) })
  }
  const action = (value: 'back' | 'forward' | 'reload' | 'stop') => {
    if (!ready || !window.aaBrowser) return
    void window.aaBrowser.action({ id, action: value }).then(result => {
      if (!mounted.current) return
      if (result.ok) accept(result.value)
      else reportError(result.error.code, state.url)
    }).catch(() => { if (mounted.current) reportError('E_BROWSER_UNAVAILABLE', state.url) })
  }
  const failure = error === 'E_BROWSER_URL' ? t('browser.error.url') : error === 'E_BROWSER_CERTIFICATE'
    ? t('browser.error.certificate') : error === 'E_BROWSER_LIMIT' ? t('browser.error.limit') : t('browser.error.load')
  const available = browserAvailable()
  const safeExternalUrl = sanitizeBrowserUrl(state.url || initialUrl || '')
  return (
    <div
      className="aa-browser-tab"
      data-testid="browser-tab"
      data-browser-id={id}
      data-active={active ? 'true' : 'false'}
      hidden={!active}
      style={active ? undefined : { display: 'none' }}
    >
      <div className="aa-browser-toolbar">
        <button type="button" className="aa-browser-tool" disabled={!state.canBack} onClick={() => action('back')} aria-label={t('browser.back')} title={t('browser.back')}><ArrowLeft size={16} /></button>
        <button type="button" className="aa-browser-tool" disabled={!state.canForward} onClick={() => action('forward')} aria-label={t('browser.forward')} title={t('browser.forward')}><ArrowRight size={16} /></button>
        <button type="button" className="aa-browser-tool" disabled={!state.url} onClick={() => action(state.loading ? 'stop' : 'reload')} aria-label={t(state.loading ? 'browser.stop' : 'browser.reload')} title={t(state.loading ? 'browser.stop' : 'browser.reload')}>
          {state.loading ? <Square size={14} /> : <RotateCw size={15} />}
        </button>
        <form className="aa-browser-address-box" onSubmit={event => { event.preventDefault(); navigate() }}>
          <input
            ref={addressInput}
            className="aa-browser-address"
            value={address}
            aria-label={t('browser.address')}
            placeholder={t('browser.address.placeholder')}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            disabled={!available}
            onFocus={() => { editing.current = true }}
            onBlur={() => { editing.current = false }}
            onChange={event => setAddress(event.target.value)}
          />
          <button type="submit" className="aa-browser-go" disabled={!available || !address.trim()} aria-label={t('browser.go')} title={t('browser.go')}>
            {state.loading ? <Loader2 size={14} className="cx-spin" /> : <ArrowRight size={14} />}
          </button>
        </form>
        <button
          type="button"
          className="aa-browser-tool"
          disabled={!safeExternalUrl}
          onClick={() => { if (safeExternalUrl) openExternal(safeExternalUrl) }}
          aria-label={t('browser.openExternal')}
          title={t('browser.openExternal')}
        >
          <ExternalLink size={14} />
        </button>
      </div>
      <div ref={viewport} className="aa-browser-viewport" data-testid="browser-viewport">
        {!available ? <div className="aa-browser-empty" role="status"><Globe size={32} /><p>{t('browser.unavailable')}</p></div>
          : error ? <div className="aa-browser-empty" role="alert"><Globe size={32} /><p>{failure}</p><button type="button" onClick={navigate}>{t('browser.retry')}</button></div>
            : !state.url ? <div className="aa-browser-empty"><Globe size={42} strokeWidth={1.2} /><p>{t('browser.empty')}</p></div> : null}
      </div>
    </div>
  )
}
export default BrowserTab
