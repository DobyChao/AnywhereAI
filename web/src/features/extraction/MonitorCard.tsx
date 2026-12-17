/**
 * The monitor's compact status card, shown in the Sources sidebar only (never in Chat).
 * Stays light and collapsible by default so the sidebar breathes, while keeping full metrics,
 * warnings, and custom bot rules one click away.
 */
import { useMemo, useState, type ReactElement } from 'react'
import { ChevronDown, ChevronUp, SlidersHorizontal } from 'lucide-react'
import type { Agent } from '../../data/types'
import { useLang, useT } from '../../lib/i18n'
import { relTime } from '../../lib/format'
import { Button, Card, Pill } from '../../ui'
import { executorEngineDisplayName } from '../../lib/api/botExecutors'
import { monitorTone, monitorTodayCandidates, useMonitor, type MonitorData } from '../../lib/api/monitor'
import { useLiveAgents } from '../live/useLive'
import { isMonitorAgent } from '../chat/botUi'
import { BuiltinBotRulesModal, BuiltinBotRuleTriggerButton } from '../bots/BuiltinBotRules'
import { BotSettingsModal } from '../bots/BotSettingsModal'

export function MonitorCard(): ReactElement {
  const t = useT(), lang = useLang()
  const monitor = useMonitor()
  const liveAgents = useLiveAgents()
  const [rulesOpen, setRulesOpen] = useState(false)
  const [configOpen, setConfigOpen] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const m = monitor.data
  const tone = monitorTone(m)
  const today = monitorTodayCandidates(m)
  const todayWindows = m?.today.windows
  const activeSessions = m?.workerSessions?.active ?? 0
  const lastIso = safeIsoOf(m?.lastProcessedAt)
  const monitorAgent = useMemo<Agent | null>(() => {
    const found = liveAgents.data.find((a) => isMonitorAgent(a, m?.agentId ?? null))
    if (found) return found
    if (!m) return null
    const id = m.bot?.botId || m.agentId || 'ag_monitor'
    return {
      id,
      botId: id,
      name: m.name || t('sources.monitor.title'),
      role: '',
      kind: 'server-bot',
      deviceId: m.bot?.deviceId ?? null,
      deviceName: m.bot?.deviceName,
      state: m.bot?.online ? 'idle' : 'offline',
      model: m.bot?.model || m.model || '',
      tokensToday: m.today.tokens,
      docScope: { read: '*', write: '' },
      ...(m.bot?.executionMode ? { executionMode: m.bot.executionMode } : {}),
      ...(m.bot?.executorKind ? { executorKind: m.bot.executorKind } : {}),
      ...(m.bot?.executorEngine ? { executorEngine: m.bot.executorEngine } : {}),
      ...(m.bot?.followChiefConfig !== undefined ? { followChiefConfig: m.bot.followChiefConfig } : {}),
    }
  }, [liveAgents.data, m, t])
  const engineLabel = m?.bot?.executorKind
    ? (m.bot.executorKind === 'dsh-builtin'
        ? t('botExecPicker.builtinEngine')
        : executorEngineDisplayName(m.bot.executorEngine, m.bot.executorKind))
    : ''
  const runnerLabel =
    m === null
      ? t('common.loading')
      : m.mode === 'bot'
        ? [m.bot?.deviceName, engineLabel].filter(Boolean).join(' / ') || '—'
        : t('sources.monitor.mode.worker')

  return (
    <Card as="section" className={cxMonitor('sources-monitor', tone)} aria-label={t('sources.monitor.title')}>
      <div className="sources-monitor-head">
        <button
          type="button"
          className="sources-monitor-title-btn"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          <span className={cxMonitor('sources-monitor-dot', tone)} aria-hidden />
          <span className="sources-monitor-name">{t('sources.monitor.title')}</span>
          <span className={cxMonitor('sources-monitor-status', tone)}>
            {t(`sources.monitor.tone.${tone}`)}
          </span>
        </button>
        <BuiltinBotRuleTriggerButton botKey="monitor" onClick={() => setRulesOpen(true)} />
      </div>

      {m !== null && (!m.enabled || !m.configured) ? (
        <div className="sources-monitor-warn stack gap-2">
          <p style={{ margin: 0 }}>{t(m.enabled ? 'sources.monitor.notConfigured' : 'sources.monitor.disabled')}</p>
          {!m.configured && (
            <div>
              <Button size="sm" variant="secondary" onClick={() => { window.location.hash = '#/settings/agents?tab=model' }}>
                {t('live.monitor.configureAgent')}
              </Button>
            </div>
          )}
        </div>
      ) : null}

      <div className="sources-monitor-summary">
        <span className="sources-monitor-metric">
          <span>{t('sources.monitor.today')}</span>
          <strong className="tabular">{m ? today : '—'}</strong>
        </span>
        <span className="sources-monitor-metric">
          <span>{t('sources.monitor.queue')}</span>
          <strong className="tabular">
            {m ? m.queue.pendingWindows : '—'}
            {m && m.queue.processingWindows > 0 ? ` +${m.queue.processingWindows}` : ''}
          </strong>
        </span>
        <button
          type="button"
          className="sources-monitor-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          <span>{t(expanded ? 'sources.monitor.collapse' : 'sources.monitor.details')}</span>
          {expanded ? <ChevronUp size={13} aria-hidden /> : <ChevronDown size={13} aria-hidden />}
        </button>
      </div>

      {activeSessions > 0 ? (
        <p className="sources-monitor-last">{t('sources.monitor.workerSessions', { n: activeSessions })}</p>
      ) : null}
      {m?.lastError !== undefined ? <p className="sources-monitor-warn">{t('sources.monitor.lastError', { code: m.lastError })}</p> : null}

      {expanded && (
        <div className="sources-monitor-details">
          <dl className="sources-monitor-kv">
            <div>
              <dt>{t('sources.monitor.executorLabel')}</dt>
              <dd className="row gap-1 wrap" style={{ alignItems: 'center' }}>
                <span>{runnerLabel}</span>
                {m?.bot?.followChiefConfig && <Pill>{t('settings.botExec.followChief.badge')}</Pill>}
              </dd>
            </div>
            <div>
              <dt>{t('sources.monitor.modelLabel')}</dt>
              <dd>{m ? (m.model || '—') : '—'}</dd>
            </div>
            <div>
              <dt>{t('sources.monitor.tokens')}</dt>
              <dd className="tabular">{m ? m.today.tokens : '—'}</dd>
            </div>
            <div>
              <dt>{t('sources.monitor.windows')}</dt>
              <dd className="tabular">{m ? (todayWindows ?? '—') : '—'}</dd>
            </div>
          </dl>
          {monitorAgent && (
            <div className="row gap-2" style={{ marginTop: 8 }}>
              <Button
                size="sm"
                variant="secondary"
                icon={SlidersHorizontal}
                data-testid="monitor-card-configure-btn"
                onClick={() => setConfigOpen(true)}
              >
                {t('settings.daily.configureBot')}
              </Button>
            </div>
          )}
          {lastIso && (
            <p className="sources-monitor-last">
              {t('sources.monitor.lastRun', { time: relTime(lastIso, lang) })}
            </p>
          )}
          <p className="sources-monitor-note">{t('sources.monitor.note')}</p>
        </div>
      )}

      <BuiltinBotRulesModal botKey={rulesOpen ? 'monitor' : null} onClose={() => setRulesOpen(false)} />
      <BotSettingsModal
        open={configOpen}
        agent={monitorAgent}
        initialTab="runtime"
        live
        allAgents={liveAgents.data}
        onClose={() => setConfigOpen(false)}
        onUpdated={async () => {
          await Promise.all([monitor.refresh(), liveAgents.refresh()]).catch(() => undefined)
        }}
      />
    </Card>
  )
}

const cxMonitor = (base: string, tone: string): string => [base, `is-${tone}`].join(' ')
const safeIsoOf = (ms: number | undefined): string | null => {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0 || Math.abs(ms) > 8.64e15) return null
  const d = new Date(ms)
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

export type { MonitorData }
