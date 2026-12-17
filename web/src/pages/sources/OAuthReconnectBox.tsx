/**
 * Re-authorization control for existing OAuth2 information sources (Feishu/Lark, Gmail, Outlook, Slack, Discord).
 * Uses the server-side popup/browser OAuth flow (`POST /api/v1/sources/oauth/:provider/start` with `sourceId`)
 * so raw OAuth tokens never leave the Hub, while letting dropped/expired sources reconnect cleanly in-place.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { ExternalLink, LogIn } from 'lucide-react'
import { RefreshCw } from '../../ui/icons'
import { useT } from '../../lib/i18n'
import { isApiError } from '../../lib/api/client'
import { openExternal } from '../../lib/native'
import {
  sourcesApi,
  type OAuthAppStatus,
  type OAuthProviderId,
  type SourceSubject,
} from '../../lib/api/sources'
import { Button } from '../../ui'

interface PendingOAuthReconnect {
  provider: OAuthProviderId
  sourceId: string
  sessionId: string
  authorizeUrl: string
  startedAt: number
  openedBrowser: boolean
}

const PENDING_KEY = 'aa.oauth.reconnect.pending'
const PENDING_TTL_MS = 15 * 60_000

function readPending(provider: OAuthProviderId, sourceId: string): PendingOAuthReconnect | null {
  try {
    const raw = localStorage.getItem(PENDING_KEY)
    if (!raw) return null
    const p = JSON.parse(raw) as PendingOAuthReconnect
    if (!p?.sessionId || !p.startedAt || Date.now() - p.startedAt > PENDING_TTL_MS) {
      localStorage.removeItem(PENDING_KEY)
      return null
    }
    if (p.provider !== provider || p.sourceId !== sourceId) return null
    return p
  } catch {
    return null
  }
}

function savePending(p: PendingOAuthReconnect): void {
  try {
    localStorage.setItem(PENDING_KEY, JSON.stringify(p))
  } catch {
    /* ignore storage errors */
  }
}

function clearPending(): void {
  try {
    localStorage.removeItem(PENDING_KEY)
  } catch {
    /* ignore */
  }
}

export function OAuthReconnectBox({
  provider,
  sourceId,
  hasSecret,
  compact,
  onReconnected,
}: {
  provider: OAuthProviderId
  sourceId: string
  hasSecret?: boolean
  compact?: boolean
  onReconnected(payload: { accountLabel?: string; subjects: SourceSubject[] }): void | Promise<void>
}) {
  const t = useT()
  const [appStatus, setAppStatus] = useState<OAuthAppStatus | null | undefined>(undefined)
  const [phase, setPhase] = useState<'idle' | 'starting' | 'waiting' | 'error' | 'expired'>('idle')
  const [authorizeUrl, setAuthorizeUrl] = useState('')
  const [openedBrowser, setOpenedBrowser] = useState(false)
  const [errDetail, setErrDetail] = useState('')
  const [unconfiguredError, setUnconfiguredError] = useState(false)

  const aliveRef = useRef(true)
  const genRef = useRef(0)
  const sessionIdRef = useRef<string | null>(null)
  const timerRef = useRef<number | null>(null)
  const popupRef = useRef<Window | null>(null)
  const onReconnectedRef = useRef(onReconnected)
  onReconnectedRef.current = onReconnected
  const pollOnceRef = useRef<(sid: string, gen: number) => Promise<void>>(async () => {})

  const clearPoll = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current)
      timerRef.current = null
    }
  }, [])

  useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      genRef.current++
      clearPoll()
    }
  }, [clearPoll])

  useEffect(() => {
    let mounted = true
    setAppStatus(undefined)
    void sourcesApi
      .oauthApps()
      .then((res) => {
        if (!mounted) return
        setAppStatus(res.apps.find((a) => a.provider === provider) ?? null)
      })
      .catch(() => {
        if (mounted) setAppStatus(null)
      })
    return () => {
      mounted = false
    }
  }, [provider])

  const pollOnce = useCallback(
    async (sid: string, gen: number) => {
      if (!aliveRef.current || genRef.current !== gen || sessionIdRef.current !== sid) return
      try {
        const res = await sourcesApi.pollOAuthSession(sid)
        if (!aliveRef.current || genRef.current !== gen || sessionIdRef.current !== sid) return
        if (res.status === 'completed') {
          clearPoll()
          clearPending()
          sessionIdRef.current = null
          setPhase('idle')
          setErrDetail('')
          try {
            popupRef.current?.close()
          } catch {
            /* ignore cross-origin close */
          }
          await onReconnectedRef.current({
            accountLabel: res.accountLabel,
            subjects: res.subjects ?? [],
          })
          return
        }
        if (res.status === 'error') {
          clearPoll()
          clearPending()
          sessionIdRef.current = null
          setErrDetail(res.errorMessage || res.errorCode || 'E_CONNECTOR_AUTH')
          setPhase('error')
          return
        }
        if (res.status === 'expired') {
          clearPoll()
          clearPending()
          sessionIdRef.current = null
          setPhase('expired')
          return
        }
        timerRef.current = window.setTimeout(() => {
          void pollOnceRef.current(sid, gen)
        }, 1200)
      } catch (e) {
        if (!aliveRef.current || genRef.current !== gen) return
        if (readPending(provider, sourceId)?.sessionId === sid) {
          timerRef.current = window.setTimeout(() => {
            void pollOnceRef.current(sid, gen)
          }, 3000)
        } else {
          setErrDetail(isApiError(e) ? e.message || e.code : 'E_NETWORK')
          setPhase('error')
        }
      }
    },
    [clearPoll, provider, sourceId],
  )
  pollOnceRef.current = pollOnce

  // Resume an in-flight OAuth reconnect if the user navigated away and came back.
  useEffect(() => {
    clearPoll()
    const g = ++genRef.current
    const pending = readPending(provider, sourceId)
    if (pending) {
      sessionIdRef.current = pending.sessionId
      setAuthorizeUrl(pending.authorizeUrl)
      setOpenedBrowser(pending.openedBrowser)
      setPhase('waiting')
      timerRef.current = window.setTimeout(() => {
        void pollOnceRef.current(pending.sessionId, g)
      }, 300)
    } else {
      sessionIdRef.current = null
      setPhase('idle')
      setAuthorizeUrl('')
      setErrDetail('')
      setOpenedBrowser(false)
      setUnconfiguredError(false)
    }
    return () => clearPoll()
  }, [provider, sourceId, clearPoll])

  useEffect(() => {
    const pollIfPending = () => {
      const sid = sessionIdRef.current
      if (!sid) return
      clearPoll()
      void pollOnceRef.current(sid, genRef.current)
    }
    const onVisible = () => {
      if (document.visibilityState === 'visible') pollIfPending()
    }
    const onMessage = (ev: MessageEvent) => {
      const d = ev.data as { type?: string; sessionId?: string } | null
      if (d?.type === 'anywhereai:oauth' && d.sessionId && d.sessionId === sessionIdRef.current) {
        pollIfPending()
      }
    }
    window.addEventListener('focus', pollIfPending)
    document.addEventListener('visibilitychange', onVisible)
    window.addEventListener('message', onMessage)
    return () => {
      window.removeEventListener('focus', pollIfPending)
      document.removeEventListener('visibilitychange', onVisible)
      window.removeEventListener('message', onMessage)
    }
  }, [clearPoll])

  const startReconnect = async () => {
    clearPoll()
    const g = ++genRef.current
    sessionIdRef.current = null
    setPhase('starting')
    setErrDetail('')
    setUnconfiguredError(false)

    // Open popup synchronously inside click handler so browsers do not block it.
    let popup: Window | null = null
    try {
      const w = 560
      const h = 720
      const left = Math.max(0, Math.round((window.screen.width - w) / 2))
      const top = Math.max(0, Math.round((window.screen.height - h) / 2))
      popup = window.open(
        'about:blank',
        'anywhereai_oauth_popup',
        `width=${w},height=${h},left=${left},top=${top},resizable=yes,scrollbars=yes`,
      )
    } catch {
      popup = null
    }
    popupRef.current = popup

    try {
      const started = await sourcesApi.startOAuth(provider, { sourceId })
      if (!aliveRef.current || genRef.current !== g) {
        try {
          popup?.close()
        } catch {
          /* ignore */
        }
        return
      }
      sessionIdRef.current = started.sessionId
      setAuthorizeUrl(started.authorizeUrl)
      setPhase('waiting')
      const blocked = !popup || popup.closed
      if (!blocked && popup) {
        popup.location.href = started.authorizeUrl
        popup.focus()
      } else {
        setOpenedBrowser(true)
        openExternal(started.authorizeUrl)
      }
      savePending({
        provider,
        sourceId,
        sessionId: started.sessionId,
        authorizeUrl: started.authorizeUrl,
        startedAt: Date.now(),
        openedBrowser: blocked,
      })
      timerRef.current = window.setTimeout(() => {
        void pollOnceRef.current(started.sessionId, g)
      }, 1000)
    } catch (e) {
      try {
        popup?.close()
      } catch {
        /* ignore */
      }
      if (!aliveRef.current || genRef.current !== g) return
      const msg = isApiError(e) ? e.message || e.code : 'E_CONNECTOR_CONFIG'
      if (isApiError(e) && e.code === 'E_CONNECTOR_CONFIG' && /not configured/i.test(e.message)) {
        setUnconfiguredError(true)
      }
      setErrDetail(msg)
      setPhase('error')
    }
  }

  const cancelReconnect = () => {
    clearPoll()
    clearPending()
    genRef.current++
    sessionIdRef.current = null
    setPhase('idle')
    setErrDetail('')
    try {
      popupRef.current?.close()
    } catch {
      /* ignore */
    }
  }

  const canAttemptOAuth =
    !unconfiguredError && (appStatus === undefined || appStatus?.configured === true || Boolean(hasSecret))

  if (!canAttemptOAuth) {
    return <p className="sources-calm-note">{t('sources.legacyOAuthNotice')}</p>
  }

  return (
    <div className={compact ? 'sources-oauth-reconnect is-compact' : 'sources-oauth-reconnect'}>
      {phase === 'waiting' ? (
        <div className="sources-oauth-waiting">
          <p className="sources-calm-note" style={{ margin: 0 }}>
            {t(openedBrowser ? 'sources.oauth.waitingBrowser' : 'sources.oauth.waitingPopup')}
          </p>
          <div className="sources-actions" style={{ marginTop: 0 }}>
            {authorizeUrl && (
              <Button
                variant="secondary"
                size={compact ? 'sm' : undefined}
                className="sources-pill-cta"
                icon={ExternalLink}
                onClick={() => openExternal(authorizeUrl)}
              >
                {t('sources.oauth.reopen')}
              </Button>
            )}
            <Button
              variant="ghost"
              size={compact ? 'sm' : undefined}
              className="sources-pill-cta"
              onClick={cancelReconnect}
            >
              {t('sources.oauth.cancel')}
            </Button>
          </div>
        </div>
      ) : (
        <div className="sources-oauth-actions-row">
          <Button
            variant={compact ? 'secondary' : 'primary'}
            size={compact ? 'sm' : undefined}
            className="sources-pill-cta"
            icon={phase === 'starting' ? RefreshCw : LogIn}
            disabled={phase === 'starting'}
            onClick={() => void startReconnect()}
          >
            {phase === 'starting'
              ? t('sources.oauth.starting')
              : phase === 'error' || phase === 'expired'
                ? t('sources.oauth.retry')
                : t('sources.oauth.reconnectBtn')}
          </Button>
          {phase === 'expired' && (
            <span className="sources-oauth-err">{t('sources.oauth.expired')}</span>
          )}
          {phase === 'error' && errDetail && (
            <span className="sources-oauth-err">{t('sources.oauth.failed', { detail: errDetail })}</span>
          )}
        </div>
      )}
    </div>
  )
}
