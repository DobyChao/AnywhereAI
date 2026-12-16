/** Settings → Daily journal & periodic report history: Core-owned schedule + recent report worker sessions drawer entrypoint. */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { Cloud, FileText, SlidersHorizontal } from 'lucide-react'
import { RefreshCw } from '../../ui/icons'
import type { PageProps } from '../../App'
import type { Agent } from '../../data/types'
import { getHub, HubClient, isApiError } from '../../lib/api'
import { useLiveMode } from '../../lib/api/hub'
import {
  executorEngineDisplayName,
  getBotRegistryDetail,
  isBotCircuitOpen,
  type BotRegistryRecordView,
} from '../../lib/api/botExecutors'
import { fetchRecentReports, openWorkerDrawer, retryReportHandoff, type RecentReportItem, type ReportHandoffStatus } from '../../lib/api/reports'
import { useLiveAgents } from '../../features/live/useLive'
import { isReporterAgent } from '../../features/chat/botUi'
import { useLang, useT } from '../../lib/i18n'
import { relTime } from '../../lib/format'
import { useStore } from '../../lib/store'
import { Button, Card, Pill, SectionHeader, Switch, TimeField, cx } from '../../ui'
import { DAILY_TIME_PRESETS } from './lookControls'
import { Advanced } from './shared'
import { BuiltinBotRulesCard } from '../../features/bots/BuiltinBotRules'
import { BotCircuitBreakerBanner } from '../../features/bots/BotCircuitBreakerBanner'
import { BotSettingsModal } from '../../features/bots/BotSettingsModal'

interface Settings { enabled: boolean; localTime: string; timezone: string; lastRunDate: string | null }

const client = () => new HubClient({ hub: () => getHub() ?? null })

const reportStateTone = (state: RecentReportItem['state']): 'ok' | 'warn' | 'danger' =>
  state === 'delivered' ? 'ok' : state === 'failed' ? 'danger' : 'warn'

const handoffStateTone = (status: ReportHandoffStatus): 'ok' | 'warn' | 'danger' =>
  status === 'acked' ? 'ok' : (status === 'failed' || status === 'dropped' || status === 'expired' || status === 'skipped' || status === 'missing') ? 'danger' : 'warn'

export function DailyDigestSettings({ go }: { go?: PageProps['go'] }) {
  const t = useT()
  const lang = useLang()
  const live = useLiveMode()
  const toast = useStore().toast
  const [s, setS] = useState<Settings | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState(false)
  const [recent, setRecent] = useState<RecentReportItem[]>([])
  const [loadingRecent, setLoadingRecent] = useState(false)
  const [retryingId, setRetryingId] = useState<string | null>(null)
  const liveAgents = useLiveAgents()
  const [reporterReg, setReporterReg] = useState<BotRegistryRecordView | null>(null)
  const [reporterConfigOpen, setReporterConfigOpen] = useState(false)

  const loadReporterReg = useCallback(() => {
    if (!live || !getHub()) return
    void getBotRegistryDetail('ag_reporter')
      .then((res) => setReporterReg(res.bot))
      .catch(() => setReporterReg(null))
  }, [live])

  const load = useCallback(() => {
    if (!live || !getHub()) return
    setError(false)
    void client().request<Settings>('GET', '/api/v1/daily-digest')
      .then((v) => { setS(v); setError(false) })
      .catch(() => setError(true))
  }, [live])

  const loadRecent = useCallback(() => {
    if (!live || !getHub()) return
    setLoadingRecent(true)
    void fetchRecentReports(20)
      .then(setRecent)
      .catch(() => setRecent([]))
      .finally(() => setLoadingRecent(false))
  }, [live])

  useEffect(() => { load(); loadRecent(); loadReporterReg() }, [load, loadRecent, loadReporterReg])

  const reporterAgent = useMemo<Agent | null>(() => {
    const found = liveAgents.data.find((a) => isReporterAgent(a))
    if (found) return found
    if (!reporterReg) return null
    return {
      id: reporterReg.id,
      botId: reporterReg.id,
      name: reporterReg.name,
      role: reporterReg.role ?? '',
      kind: 'server-bot',
      deviceId: reporterReg.hostDeviceId ?? null,
      state: 'idle',
      model: reporterReg.model ?? '',
      tokensToday: 0,
      docScope: { read: '*', write: 'journal/*' },
      executionMode: reporterReg.executionMode,
      executorKind: reporterReg.executorKind,
      executorEngine: reporterReg.executorEngine,
      hostDeviceId: reporterReg.hostDeviceId ?? null,
      hostAgentId: reporterReg.hostAgentId ?? null,
      followChiefConfig: reporterReg.followChiefConfig,
      inheritedFromChief: reporterReg.inheritedFromChief,
    }
  }, [liveAgents.data, reporterReg])

  const localTz = () => Intl.DateTimeFormat().resolvedOptions().timeZone

  const patch = async (p: Partial<Settings>) => {
    if (!s || saving) return
    const prev = s
    const next = { ...s, ...p }
    setS(next); setSaving(true)
    try {
      const v = await client().request<Settings>('PATCH', '/api/v1/daily-digest', { body: p })
      setS(v); toast(t('settings.daily.saved'), { tone: 'ok' })
    } catch (e) {
      setS(prev)
      toast(t('settings.daily.failed') + (isApiError(e) ? ` · ${e.code}` : ''), { tone: 'danger' })
    } finally { setSaving(false) }
  }

  const retryHandoff = async (runId: string) => {
    if (retryingId !== null) return
    setRetryingId(runId)
    try {
      await retryReportHandoff(runId)
      toast(t('reports.handoff.retried'), { tone: 'ok' })
      loadRecent()
    } catch (e) {
      toast(t('reports.handoff.retryFailed') + (isApiError(e) ? ` · ${e.code}` : ''), { tone: 'danger' })
    } finally {
      setRetryingId(null)
    }
  }

  return (
    <div className="settings-stack">
      {!live ? (
        <div className="settings-banner">
          <div className="grow stack gap-1">
            <strong>{t('settings.daily.title')}</strong>
            <p className="settings-hint">{t('settings.daily.liveOnly')}</p>
          </div>
          {go && <Button size="sm" icon={Cloud} onClick={() => go('settings', 'server')}>{t('settings.notif.offline.action')}</Button>}
        </div>
      ) : (
        <>
        <Card className="settings-card">
          <SectionHeader title={t('settings.daily.title')} sub={t('settings.daily.sub')} />
          {error ? (
            <div className="settings-banner">
              <p className="settings-hint grow">{t('settings.daily.loadFailed')}</p>
              <Button size="sm" icon={RefreshCw} onClick={load}>{t('live.server.browser.refresh')}</Button>
            </div>
          ) : !s ? <p className="settings-hint">{t('common.loading')}</p> : (
            <>
              <div className="settings-row">
                <div className="settings-row-text">
                  <span className="settings-row-label">{t('settings.daily.enable')}</span>
                  <span className="settings-hint">{t('settings.daily.enableHint')}</span>
                </div>
                <div className="settings-row-ctl"><Switch checked={s.enabled} onChange={(v) => void patch({ enabled: v, timezone: localTz() })} label={t('settings.daily.enable')} /></div>
              </div>
              <div className="settings-row">
                <div className="settings-row-text">
                  <span className="settings-row-label">{t('settings.daily.time')}</span>
                  <span className="settings-hint">{t('settings.daily.timezone', { tz: s.timezone })}</span>
                </div>
                <div className="settings-row-ctl">
                  <div className="daily-time-ctl">
                    <div className="daily-preset-pills" role="group" aria-label={t('settings.daily.time')}>
                      {DAILY_TIME_PRESETS.map((pr) => (
                        <button
                          key={pr.time}
                          type="button"
                          disabled={saving || !s.enabled}
                          className={cx('daily-preset-pill', s.localTime === pr.time && 'is-on')}
                          onClick={() => { if (s.localTime !== pr.time) void patch({ localTime: pr.time, timezone: localTz() }) }}
                        >
                          {pr.time}
                        </button>
                      ))}
                    </div>
                    <TimeField
                      value={s.localTime}
                      disabled={saving || !s.enabled}
                      ariaLabel={t('settings.daily.time')}
                      sheetTitle={t('settings.daily.time')}
                      onChange={(v) => v && void patch({ localTime: v, timezone: localTz() })}
                    />
                  </div>
                </div>
              </div>
              <p className="settings-hint">{t('settings.daily.resultHint', { date: new Date().toLocaleDateString('en-CA') })}</p>

              {(reporterReg || reporterAgent) && (
                <div className="stack gap-2" style={{ marginTop: 4 }}>
                  <div className="settings-row">
                    <div className="settings-row-text">
                      <span className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                        <span className="settings-row-label">{t('settings.daily.reporterExecutorTitle')}</span>
                        {(reporterReg?.followChiefConfig ?? reporterAgent?.followChiefConfig) && (
                          <Pill>{t('settings.botExec.followChief.badge')}</Pill>
                        )}
                      </span>
                      <span className="settings-meta-chips">
                        {(reporterAgent?.deviceName || reporterReg?.executionMode) && (
                          <span className="settings-meta-chip">
                            {reporterAgent?.deviceName
                              || (reporterReg?.executionMode === 'local'
                                ? t('settings.botExec.mode.localShort')
                                : t('settings.botExec.mode.serverShort'))}
                          </span>
                        )}
                        {(reporterReg?.executorKind ?? reporterAgent?.executorKind) && (
                          <span className="settings-meta-chip">
                            {(reporterReg?.executorKind ?? reporterAgent?.executorKind) === 'dsh-builtin'
                              ? t('botExecPicker.builtinEngine')
                              : executorEngineDisplayName(
                                  reporterReg?.executorEngine ?? reporterAgent?.executorEngine,
                                  reporterReg?.executorKind ?? reporterAgent?.executorKind,
                                )}
                          </span>
                        )}
                        {(reporterReg?.model || reporterAgent?.preferences?.model) && (
                          <span className="settings-meta-chip">
                            {reporterReg?.model || reporterAgent?.preferences?.model}
                          </span>
                        )}
                      </span>
                    </div>
                    <div className="settings-row-ctl">
                      <Button
                        size="sm"
                        variant="secondary"
                        icon={SlidersHorizontal}
                        data-testid="daily-digest-configure-reporter-btn"
                        onClick={() => setReporterConfigOpen(true)}
                      >
                        {t('settings.daily.configureBot')}
                      </Button>
                    </div>
                  </div>
                  {reporterReg && isBotCircuitOpen(reporterReg) && (
                    <BotCircuitBreakerBanner
                      bot={reporterReg}
                      compact
                      onFallbackDone={(updated) => {
                        setReporterReg(updated)
                        void liveAgents.refresh()
                      }}
                      onOpenExecutors={() => setReporterConfigOpen(true)}
                    />
                  )}
                </div>
              )}

              <Advanced title={t('settings.daily.history.title')}>
                <div className="stack gap-3">
                  <div className="row between gap-2">
                    <span className="settings-hint">{t('settings.daily.history.sub')}</span>
                    <Button size="sm" variant="ghost" icon={RefreshCw} disabled={loadingRecent} onClick={loadRecent}>
                      {t('live.server.browser.refresh')}
                    </Button>
                  </div>
                  {recent.length === 0 ? (
                    <p className="settings-hint">{t('settings.daily.history.empty')}</p>
                  ) : (
                    <ul className="settings-home-blocks">
                      {recent.map((r) => (
                        <li key={r.id} className="settings-home-block">
                          <div className="grow stack gap-1">
                            <span className="row gap-2 wrap" style={{ alignItems: 'center' }}>
                              <Pill tone={reportStateTone(r.state)}>{t(`reports.runState.${r.state}`)}</Pill>
                              {r.handoffStatus && (
                                <Pill tone={handoffStateTone(r.handoffStatus)}>
                                  {t(`reports.handoff.${r.handoffStatus}`)}
                                </Pill>
                              )}
                              <span>{t(`cx.hub.type.${r.reportKind}`)} · {r.periodKey}</span>
                              <span className="muted">{relTime(new Date(r.deliveredAt ?? r.startedAt).toISOString(), lang)}</span>
                            </span>
                            {r.headline && <span className="settings-hint clamp-2">{r.headline}</span>}
                            {(r.handoffError || r.error) && (
                              <span className="settings-hint clamp-1" title={r.handoffError || r.error || undefined}>
                                {r.handoffError || r.error}
                              </span>
                            )}
                          </div>
                          <div className="row gap-1" style={{ alignItems: 'center' }}>
                            {r.canRetryHandoff && (
                              <Button
                                size="sm"
                                variant="ghost"
                                icon={RefreshCw}
                                disabled={retryingId === r.id}
                                onClick={() => void retryHandoff(r.id)}
                              >
                                {t('reports.handoff.retry')}
                              </Button>
                            )}
                            {r.workerSessionId && (
                              <Button
                                size="sm"
                                variant="ghost"
                                icon={FileText}
                                onClick={() => openWorkerDrawer(r.workerSessionId!, {
                                  title: `${t(`cx.hub.type.${r.reportKind}`)} · ${r.periodKey}`,
                                  scopeKind: r.scopeKind,
                                  periodLabel: r.periodKey,
                                  reportsIncluded: [r.reportKind],
                                  targetDocPath: r.targetDocPath,
                                  workerState: r.workerState,
                                })}
                              >
                                {t('reports.drawer.inspectBtn')}
                              </Button>
                            )}
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </Advanced>
            </>
          )}
        </Card>
        <BuiltinBotRulesCard bots={['reporter']} />
        <BotSettingsModal
          open={reporterConfigOpen}
          agent={reporterAgent}
          initialTab="runtime"
          live={live}
          allAgents={liveAgents.data}
          onClose={() => setReporterConfigOpen(false)}
          onUpdated={async (updated) => {
            if (updated) setReporterReg(updated)
            else loadReporterReg()
            await liveAgents.refresh().catch(() => undefined)
          }}
        />
        </>
      )}
    </div>
  )
}
