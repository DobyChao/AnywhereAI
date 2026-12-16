/**
 * Runtime Circuit Breaker alert banner for Bot sessions & Settings > Agents.
 * Shown whenever a Bot's non-DSH executor (`claude` / `codex`) loses mandatory capabilities at runtime.
 * Enforces Batch 3 Rule #5: explicit circuit-open state + one-click lossless fallback to server default (`dsh-builtin`).
 */
import { useState } from 'react'
import { AlertTriangle, RotateCcw, SlidersHorizontal } from 'lucide-react'
import { Button, Pill, cx } from '../../ui'
import { useT } from '../../lib/i18n'
import { useStore } from '../../lib/store'
import { isApiError } from '../../lib/api/client'
import { errText } from '../live/errors'
import {
  fallbackBotToDefault,
  isBotCircuitOpen,
  parseCircuitBreakerDiagnostics,
  type BotRegistryRecordView,
} from '../../lib/api/botExecutors'
import './bot-executors.css'

export function BotCircuitBreakerBanner({
  bot,
  compact = false,
  onFallbackDone,
  onOpenExecutors,
}: {
  bot: BotRegistryRecordView | null | undefined
  compact?: boolean
  onFallbackDone?: (updated: BotRegistryRecordView) => void
  onOpenExecutors?: () => void
}) {
  const t = useT()
  const { toast } = useStore()
  const [busy, setBusy] = useState(false)

  if (!bot || !isBotCircuitOpen(bot)) return null

  const breaker = bot.circuitBreaker
  const diag = parseCircuitBreakerDiagnostics({ breaker })
  const missingToolCount = diag.missingTools.length + diag.missingMemoryTools.length
  const headline = diag.cause === 'token_revoked'
    ? t('settings.botExec.breaker.tokenRevokedHeadline')
    : diag.cause === 'mcp_error'
      ? t('settings.botExec.breaker.mcpErrorHeadline')
      : diag.cause === 'missing_tools'
        ? t('settings.botExec.breaker.missingToolsHeadline', { n: missingToolCount })
        : (diag.plainReason || t('settings.botExec.breaker.defaultReason'))

  const handleFallback = async () => {
    if (busy) return
    setBusy(true)
    try {
      const res = await fallbackBotToDefault(bot.id, 'user_one_click_circuit_breaker_fallback')
      toast(t('settings.botExec.fallback.done', { name: bot.name }), { tone: 'ok' })
      onFallbackDone?.(res.bot)
    } catch (err) {
      toast(
        isApiError(err) ? errText(t, err.code, err.details, err.message) : errText(t, 'E_NETWORK'),
        { tone: 'danger' },
      )
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      className={cx('bot-breaker-banner', compact && 'is-compact')}
      role="alert"
      data-testid="bot-circuit-breaker-banner"
      data-bot-id={bot.id}
    >
      <div className="bot-breaker-head">
        <div className="bot-breaker-title-row">
          <AlertTriangle size={16} aria-hidden />
          <span>{t('settings.botExec.breaker.title', { name: bot.name })}</span>
          <Pill tone="danger">{breaker?.code ?? 'E_BOT_CIRCUIT_OPEN'}</Pill>
        </div>
        {breaker?.receiptId && (
          <span className="settings-hint" style={{ fontSize: 11.5 }}>
            {t('settings.botExec.breaker.receipt', { id: breaker.receiptId })}
          </span>
        )}
      </div>

      <div className="bot-breaker-body" data-testid="bot-circuit-breaker-headline">
        {headline}
      </div>

      {diag.hasDetails && (
        <details className="bot-breaker-details" data-testid="bot-circuit-breaker-details">
          <summary>{t('settings.botExec.breaker.detailsToggle')}</summary>
          <div className="bot-breaker-details-body" data-testid="bot-circuit-breaker-issues">
            {diag.mcpServerErrors.length > 0 && (
              <div className="bot-breaker-detail-sec">
                <span className="bot-breaker-detail-label">{t('settings.botExec.breaker.mcpErrorsLabel')}</span>
                <ul className="bot-breaker-issues">
                  {diag.mcpServerErrors.map((errItem) => (
                    <li key={errItem}>{errItem}</li>
                  ))}
                </ul>
              </div>
            )}
            {diag.missingTools.length > 0 && (
              <div className="bot-breaker-detail-sec">
                <span className="bot-breaker-detail-label">
                  {t('settings.botExec.breaker.missingToolsLabel', { n: diag.missingTools.length })}
                </span>
                <div className="bot-breaker-chip-list">
                  {diag.missingTools.map((toolName) => (
                    <code key={toolName} className="bot-breaker-chip">{toolName}</code>
                  ))}
                </div>
              </div>
            )}
            {diag.missingMemoryTools.length > 0 && (
              <div className="bot-breaker-detail-sec">
                <span className="bot-breaker-detail-label">
                  {t('settings.botExec.breaker.missingMemToolsLabel', { n: diag.missingMemoryTools.length })}
                </span>
                <div className="bot-breaker-chip-list">
                  {diag.missingMemoryTools.map((toolName) => (
                    <code key={toolName} className="bot-breaker-chip">{toolName}</code>
                  ))}
                </div>
              </div>
            )}
            {diag.unauthorizedExtraTools.length > 0 && (
              <div className="bot-breaker-detail-sec">
                <span className="bot-breaker-detail-label">
                  {t('settings.botExec.breaker.extraToolsLabel', { n: diag.unauthorizedExtraTools.length })}
                </span>
                <div className="bot-breaker-chip-list">
                  {diag.unauthorizedExtraTools.map((toolName) => (
                    <code key={toolName} className="bot-breaker-chip">{toolName}</code>
                  ))}
                </div>
              </div>
            )}
            {diag.missingSections.length > 0 && (
              <div className="bot-breaker-detail-sec">
                <span className="bot-breaker-detail-label">
                  {t('settings.botExec.breaker.missingSectionsLabel', { n: diag.missingSections.length })}
                </span>
                <div className="bot-breaker-chip-list">
                  {diag.missingSections.map((secName) => (
                    <code key={secName} className="bot-breaker-chip">{secName}</code>
                  ))}
                </div>
              </div>
            )}
            {diag.rawDetail && (
              <div className="bot-breaker-detail-sec">
                <span className="bot-breaker-detail-label">{t('settings.botExec.breaker.rawLabel')}</span>
                <pre className="bot-breaker-raw">{diag.rawDetail}</pre>
              </div>
            )}
          </div>
        </details>
      )}

      <div className="bot-breaker-actions">
        <Button
          size="sm"
          variant="primary"
          icon={RotateCcw}
          disabled={busy}
          data-testid="bot-circuit-fallback-btn"
          onClick={() => void handleFallback()}
        >
          {busy ? t('settings.botExec.fallback.busy') : t('settings.botExec.fallback.btn')}
        </Button>
        {onOpenExecutors && (
          <Button size="sm" variant="ghost" icon={SlidersHorizontal} onClick={onOpenExecutors}>
            {t('settings.botExec.openDetails')}
          </Button>
        )}
      </div>
    </div>
  )
}
