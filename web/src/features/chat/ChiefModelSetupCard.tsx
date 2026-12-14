/**
 * Conversation prompt shown inside Chief (Anywhere)'s chat when Chief is active in standby mode
 * without a configured Model API gateway & model (or bound local agent executor).
 *
 * When ready Chief-eligible local agents (`Claude Code` / `Codex` / `Antigravity`) are detected,
 * surfaces one-click zero-API local activation alongside Model API configuration.
 */
import { KeyRound, Loader2, Settings2, Terminal } from 'lucide-react'
import { BrandIcon, Button, cx } from '../../ui'
import { brandOfAgent } from '../../ui/brands'
import { useT } from '../../lib/i18n'
import type { ReadyChiefLocalOption } from '../../pages/settings/onboardingChief'

export interface ChiefModelSetupCardProps {
  canOpenQuickModal: boolean
  onConfigure: () => void
  onOpenSettings: () => void
  /** Ready local/paired agents (`claude` / `codex` / `antigravity`) that can immediately activate Chief without an API key. */
  readyLocalAgents?: readonly ReadyChiefLocalOption[]
  /** Key of the local agent currently being bound as Chief (disables actions & shows spinner). */
  activatingAgentKey?: string | null
  /** One-click activation handler for a ready local agent option. */
  onUseLocalAgent?: (option: ReadyChiefLocalOption) => void
}

export function ChiefModelSetupCard({
  canOpenQuickModal,
  onConfigure,
  onOpenSettings,
  readyLocalAgents = [],
  activatingAgentKey = null,
  onUseLocalAgent,
}: ChiefModelSetupCardProps) {
  const t = useT()
  const hasLocal = readyLocalAgents.length > 0 && Boolean(onUseLocalAgent)
  const primaryLocal = hasLocal ? readyLocalAgents[0] : null
  const extraLocals = hasLocal ? readyLocalAgents.slice(1) : []
  const busy = Boolean(activatingAgentKey)

  const title = hasLocal ? t('chat.chief.activateTitle') : t('chat.chief.needModelTitle')
  const body = hasLocal ? t('chat.chief.activateBodyWithLocal') : t('chat.chief.needModelBody')

  return (
    <div
      className="chat-chief-setup"
      data-testid="chief-awaiting-model-card"
      role="region"
      aria-label={title}
    >
      <div className="chat-chief-setup-mark" aria-hidden>
        <BrandIcon brand="anywhere" variant="mono" size={24} />
      </div>
      <h2 className="chat-chief-setup-title">{title}</h2>
      <p className="chat-chief-setup-body">{body}</p>

      {primaryLocal && onUseLocalAgent && (
        <div className="chat-chief-local-wrap" data-testid="chief-local-agent-options">
          <Button
            variant="primary"
            size="md"
            block
            disabled={busy}
            data-testid={`chief-use-local-btn-${primaryLocal.agentId}`}
            onClick={() => onUseLocalAgent(primaryLocal)}
          >
            {activatingAgentKey === primaryLocal.key ? (
              <>
                <Loader2 size={14} className="spin" aria-hidden />
                <span>{t('chat.chief.activatingLocal', { name: primaryLocal.name })}</span>
              </>
            ) : (
              <>
                <span className="chat-chief-local-ic" aria-hidden>
                  {(() => {
                    const b = brandOfAgent({ id: primaryLocal.agentId, name: primaryLocal.name })
                    return b ? <BrandIcon brand={b} variant="mono" size={14} /> : <Terminal size={14} />
                  })()}
                </span>
                <span>{t('chat.chief.useLocalCta', { name: primaryLocal.name })}</span>
              </>
            )}
          </Button>
          {extraLocals.length > 0 && (
            <div className="chat-chief-local-others">
              <span className="chat-chief-local-others-label">{t('chat.chief.orUseLocal')}</span>
              {extraLocals.map((opt) => {
                const b = brandOfAgent({ id: opt.agentId, name: opt.name })
                const isActivating = activatingAgentKey === opt.key
                return (
                  <button
                    key={opt.key}
                    type="button"
                    disabled={busy}
                    data-testid={`chief-use-local-btn-${opt.agentId}`}
                    className={cx('chat-chief-local-chip', isActivating && 'is-busy')}
                    onClick={() => onUseLocalAgent(opt)}
                  >
                    {isActivating
                      ? <Loader2 size={12} className="spin" aria-hidden />
                      : (b ? <BrandIcon brand={b} variant="mono" size={12} /> : <Terminal size={12} aria-hidden />)}
                    <span>{opt.name}</span>
                  </button>
                )
              })}
            </div>
          )}
        </div>
      )}

      <div className="chat-chief-setup-actions">
        <Button
          variant={hasLocal ? 'secondary' : 'primary'}
          size="md"
          icon={KeyRound}
          disabled={busy}
          data-testid="chief-configure-model-btn"
          onClick={onConfigure}
        >
          {t('chat.chief.needModelCta')}
        </Button>
        {canOpenQuickModal && (
          <Button
            variant="ghost"
            size="md"
            icon={Settings2}
            disabled={busy}
            data-testid="chief-open-settings-btn"
            onClick={onOpenSettings}
          >
            {t('chat.chief.needModelSettings')}
          </Button>
        )}
      </div>
    </div>
  )
}
