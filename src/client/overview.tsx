/** Overview page: the four component health cards of the unified console and the unfinished-onboarding banner. */
import type { TagTone } from './controls.tsx'
import { Button, Icon, Tag } from './controls.tsx'
import { usePoll, type ConsoleComponentHealth } from './api.ts'
import { usePanel } from './provider.tsx'
import { Hint, LoadState } from './widgets.tsx'
import type { DshSuperagentKey } from './locales.ts'
import { localized, when } from './text.ts'

export type ConsoleComponentState = ConsoleComponentHealth['state']

/** Map a console component state to the palette tag tone shared by the health cards. */
export function consoleHealthTone(state: ConsoleComponentState): TagTone {
  switch (state) {
    case 'ok': return 'success'
    case 'degraded': return 'warning'
    case 'down': return 'danger'
    case 'not_installed': return 'neutral'
    case 'unknown': return 'quiet'
  }
  return 'neutral'
}

function HealthCard({ health }: { health: ConsoleComponentHealth }) {
  const { t } = usePanel()
  return <article className="dt-card" data-state={health.state}>
    <div className="dt-card-head">
      <div className="dt-row-main"><div className="dt-row-title"><span className="dt-card-title">{localized(t, health.title)}</span></div></div>
      <Tag tone={consoleHealthTone(health.state)}>{t(`console.state.${health.state}`)}</Tag>
    </div>
    <p className="dt-hint">{health.detail}</p>
    {!health.installed && <Hint>{t('console.notInstalled')}</Hint>}
  </article>
}

export function OverviewPage() {
  const { t, call, navigate } = usePanel()
  const { data, error, reload } = usePoll(() => call('GET console/overview'), [call])
  if (!data) return <LoadState error={error} loading />
  const missing = data.onboarding.missingFields.map(key => t(`profile.field.${key}` as DshSuperagentKey))
  return <div className="dt-form">
    {error && <p className="dt-error" role="status">{error.message}</p>}
    {data.onboarding.visible && !data.onboarding.completed && <section className="dt-card" aria-label={t('overview.onboardingTitle')}>
      <div className="dt-card-head"><div className="dt-row-main"><div className="dt-row-title">
        <span className="dt-card-title">{t('overview.onboardingTitle')}</span>
      </div></div><Icon name="user" /></div>
      <p className="dt-hint">{t('overview.onboardingHint')}</p>
      <p className="dt-hint">{missing.length ? t('overview.missingFields', { fields: missing.join(t('listSeparator')) })
        : t('overview.readyToComplete')}</p>
      <div className="dt-row-buttons">
        <Button variant="primary" size="sm" icon={<Icon name="chevron-right" size={14} />}
          onClick={() => navigate({ page: 'profile' })}>{t('overview.openProfile')}</Button>
      </div>
    </section>}
    <section className="dt-section">
      <h2 className="dt-section-title"><span className="dt-section-name">{t('overview.components')}</span>
        <span className="dt-count">{data.components.length}</span>
        <Button variant="ghost" size="sm" icon={<Icon name="refresh" size={14} />} aria-label={t('retry')} title={t('retry')}
          onClick={() => { void reload() }} /></h2>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '12px' }}>
        {data.components.map(health => <HealthCard key={health.id} health={health} />)}
      </div>
      {!data.components.length && <Hint>{t('empty')}</Hint>}
    </section>
    <Hint>{t('overview.generatedAt', { time: when(data.generatedAt, t('lang')) })}</Hint>
  </div>
}
