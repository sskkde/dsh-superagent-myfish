/** Overview page: the four component health cards, the cold-start entry / five-layer audit, and operational metrics. */
import { useState, type ReactNode } from 'react'
import type { TagTone } from './controls.tsx'
import { Button, Icon, Tag } from './controls.tsx'
import { usePoll, type ConsoleComponentHealth, type ConsoleOverviewView, type Problem } from './api.ts'
import { FiveLayerAuditList, OnboardingWizard, auditLayerLabel } from './onboarding-wizard.tsx'
import { useAction, usePanel, usePanelData } from './provider.tsx'
import { setupPage, type Route } from './route.ts'
import { TicketLine } from './rows.tsx'
import { healthText, localized, reasonLabel, valueLabel, readableMarkers, when } from './text.ts'
import { CheckSetupButton, ConfirmButton, Hint, LoadState, Section, SetupMessage } from './widgets.tsx'
import type { DshSuperagentKey } from './locales.ts'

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

/** Bound-state five-layer audit card with one-click alignment and (unless statically locked) unbind. */
function FiveLayerSection({ view, onAligned, onUnbound }: {
  view: ConsoleOverviewView; onAligned: () => Promise<unknown>; onUnbound: () => void
}) {
  const { t, call, notify } = usePanel()
  const align = useAction(async () => {
    const result = await call('POST console/onboarding/align')
    if (!result.ok) { notify(t('overview.auditFailed', { code: result.code ?? 'UNKNOWN' })); return }
    notify(result.applied.length
      ? t('overview.auditAligned', { layers: result.applied.map(layer =>
        auditLayerLabel(t, layer as ConsoleOverviewView['fiveLayerAudit'][number]['layer'])).join(t('listSeparator')) })
      : t('overview.auditNoChanges'))
    await onAligned()
  })
  const locked = view.binding.locked || view.binding.source === 'static_yaml'
  const unbind = async () => {
    const result = await call('POST console/onboarding/unbind')
    if (!result.ok) { notify(t('overview.auditUnbindFailed', { code: result.code })); return }
    notify(t('overview.auditUnbound'))
    await onAligned()
    onUnbound()
  }
  const canFix = view.fiveLayerAudit.some(item => item.status === 'missing' && item.autoFixable)
  return <section className="dt-section" aria-label={t('overview.auditTitle')}>
    <h2 className="dt-section-title"><span className="dt-section-name">{t('overview.auditTitle')}</span>
      <Tag tone="outline">{t(`overview.ownerSource.${view.binding.source}` as DshSuperagentKey)}</Tag></h2>
    <p className="dt-hint">{t('overview.auditHint')}</p>
    <FiveLayerAuditList items={view.fiveLayerAudit} />
    <div className="dt-row-buttons">
      {canFix && <Button variant="primary" size="sm" icon={<Icon name="refresh" size={14} />} disabled={align.busy}
        onClick={() => { void align.run() }}>{t('overview.auditAlign')}</Button>}
      {locked
        ? <Tag tone="outline">{t('overview.auditLocked')}</Tag>
        : <ConfirmButton variant="outline" icon="refresh" label={t('overview.auditUnbind')} title={t('overview.auditUnbind')}
          message={t('overview.auditUnbindConfirm')} onConfirm={unbind} />}
    </div>
  </section>
}

function ProblemLine({ problem, onChanged }: { problem: Problem; onChanged: () => Promise<void> }) {
  const { t, call, navigate } = usePanel()
  const post = useAction((request: () => Promise<unknown>) => request(), { reload: onChanged })
  const row = (title: string, detail: ReactNode, route: Route | undefined, hint?: string, actions?: ReactNode) => <li
    className="dt-row dt-link dt-att dt-att-error">
    <div className="dt-row-main">
      <div className="dt-att-what">{route ? <button type="button" className="dt-open dt-open-wrap"
        onClick={() => navigate(route)}>{title}</button> : title}</div>
      {detail}{hint && <Hint>{hint}</Hint>}{actions && <div className="dt-row-meta dt-row-buttons">{actions}</div>}
    </div>
  </li>
  const go = (label: string, route: Route) => <Button variant="outline" size="sm" icon={<Icon name="settings"
    size={14} />} onClick={() => navigate(route)}>{label}</Button>
  const raw = (text: string | undefined) => text && <p className="dt-error dt-clamp dt-mono">{text}</p>
  const worded = (text: string) => <p className="dt-error">{text}</p>
  switch (problem.kind) {
    // A failed Feishu bot check pauses only the Feishu Source; other setup problems halt the entire service.
    case 'setup': return row(t(problem.place === 'feishu' ? 'problemSetupFeishu' : 'problemSetup'), <p className="dt-error"><SetupMessage
      problem={problem} /></p>,
      setupPage(problem.place), t(`problemSetupFix.${problem.place}`), <CheckSetupButton />)
    case 'no-source': return row(t('problemNoSource'), undefined, { page: 'orchestration', query: { tab: 'source' } }, undefined,
      go(t('actionOpenSources'), { page: 'orchestration', query: { tab: 'source' } }))
    case 'no-allowed': return row(t('problemNoAllowed'), undefined, { page: 'orchestration', query: { tab: 'eval' } }, undefined,
      go(t('actionAddAllowed'), { page: 'orchestration', query: { tab: 'eval' } }))
    case 'executor-paused': return row(t('problemPaused'), undefined, { page: 'orchestration', query: { tab: 'execution' } }, undefined,
      <ConfirmButton variant="outline" icon="play" label={t('resumeProcessing')} title={t('resumeProcessing')}
        message={t('resumeProcessingConfirm')}
        onConfirm={async () => { await call('POST executor/pause', { body: { paused: false } }); await onChanged() }} />)
    case 'runtime-error': return row(t('problemRuntime', { name: valueLabel(t, 'health', problem.name) }), raw(problem.detail), undefined)
    case 'source-error': {
      const health = problem.source.health
      return row(t('sourceError', { source: localized(t, problem.source.title) }), health.code ? worded(healthText(t, health))
        : raw(health.detail), { page: 'orchestration', query: { tab: 'source' } }, t('sourceErrorHint'))
    }
    case 'eval-overdue': return row(t('problemEvalOverdue', { thread: readableMarkers(t, problem.thread.title) }), undefined,
      { page: 'orchestration', id: problem.thread.key, query: { tab: 'trigger' } })
    case 'eval-unavailable': return row(t('problemEvalUnavailable', { thread: readableMarkers(t, problem.thread.title) }), raw(reasonLabel(t,
      problem.reason)),
      { page: 'orchestration', id: problem.thread.key, query: { tab: 'trigger', trigger: problem.triggerId } }, undefined, <>
        <Button variant="outline" size="sm" icon={<Icon name="refresh" size={14} />} disabled={post.busy}
          onClick={() => { void post.run(() => call('POST triggers/:id/requeue', { id: problem.triggerId })) }}>{t('requeue')}</Button>
        <Button variant="outline" size="sm" icon={<Icon name="dismiss" size={14} />} disabled={post.busy}
          onClick={() => { void post.run(() => call('POST decisions/:id/dismiss', { id: problem.decisionId })) }}>{t('dismiss')}</Button>
      </>)
    case 'outgoing': return row(t('problemReply', { source: valueLabel(t, 'source', problem.outgoing.channel.source),
      attempts: problem.outgoing.attempts }),
      raw(problem.outgoing.error), undefined)
  }
}

export function OverviewPage() {
  const { t, call, navigate } = usePanel()
  const { setup } = usePanelData()
  const consolePoll = usePoll(() => call('GET console/overview'), [call])
  const operationalPoll = usePoll(() => call('GET overview'), [call])
  const [wizardOpen, setWizardOpen] = useState(false)
  const consoleView = consolePoll.data
  const data = operationalPoll.data
  if (!consoleView && !data) {
    const failure = consolePoll.error ?? operationalPoll.error
    return <LoadState error={failure} loading={failure === undefined} />
  }
  // Older hosts/overview snapshots may omit the T06 binding block; treat them as bound-legacy, never crash.
  const binding = consoleView?.binding
  const audit = consoleView?.fiveLayerAudit
  const unbound = binding?.source === 'unbound'
  if (wizardOpen && consoleView) {
    return <div className="dt-form">
      {consolePoll.error && <p className="dt-error" role="status">{consolePoll.error.message}</p>}
      <OnboardingWizard onBound={async () => { await consolePoll.reload(); await operationalPoll.reload() }}
        onFinished={() => { setWizardOpen(false); void consolePoll.reload(); void operationalPoll.reload() }} />
    </div>
  }
  const missing = consoleView ? consoleView.onboarding.missingFields.map(key => t(`profile.field.${key}` as DshSuperagentKey)) : []
  const stat = (label: string, value: ReactNode, route?: Route) => <span className="dt-stat">
    <span className="dt-stat-label">{label}</span>
    {route ? <button type="button" className="dt-textlink dt-stat-value" onClick={() => navigate(route)}>{value}</button> : <span
      className="dt-stat-value">{value}</span>}
  </span>
  const more = (route: Route) => <button type="button" className="dt-textlink dt-more-link"
    onClick={() => navigate(route)}>{t('details')}</button>
  return <div className="dt-form">
    {consolePoll.error && <p className="dt-error" role="status">{consolePoll.error.message}</p>}
    {operationalPoll.error && !unbound && <p className="dt-error" role="status">{operationalPoll.error.message}</p>}
    {consoleView && unbound && <section className="dt-card" aria-label={t('wizard.unboundTitle')}>
      <div className="dt-card-head"><div className="dt-row-main"><div className="dt-row-title">
        <span className="dt-card-title">{t('wizard.unboundTitle')}</span>
      </div></div><Icon name="user" /></div>
      <p className="dt-hint">{t('wizard.unboundHint')}</p>
      <div className="dt-row-buttons">
        <Button variant="primary" size="sm" icon={<Icon name="chevron-right" size={14} />}
          onClick={() => setWizardOpen(true)}>{t('wizard.open')}</Button>
      </div>
    </section>}
    {consoleView && binding !== undefined && Array.isArray(audit) && !unbound && <FiveLayerSection view={consoleView} onAligned={consolePoll.reload}
      onUnbound={() => setWizardOpen(true)} />}
    {consoleView && !unbound && consoleView.onboarding.visible && !consoleView.onboarding.completed && <section className="dt-card"
      aria-label={t('overview.onboardingTitle')}>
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
    {consoleView && <section className="dt-section">
      <h2 className="dt-section-title"><span className="dt-section-name">{t('overview.components')}</span>
        <span className="dt-count">{consoleView.components.length}</span>
        <Button variant="ghost" size="sm" icon={<Icon name="refresh" size={14} />} aria-label={t('retry')} title={t('retry')}
          onClick={() => { void consolePoll.reload() }} /></h2>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '12px' }}>
        {consoleView.components.map(health => <HealthCard key={health.id} health={health} />)}
      </div>
      {!consoleView.components.length && <Hint>{t('empty')}</Hint>}
    </section>}
    {data && <>
      <Section title={t('pendingTickets')} count={data.person.length}>
        {data.person.length ? <ul className="dt-list dt-cards">{data.person.map(ticket => <TicketLine key={ticket.id} ticket={ticket} question
          onChanged={operationalPoll.reload} />)}</ul>
          : <Hint>{t('needsYouNone')}</Hint>}
      </Section>
      {data.problems.length > 0 && <Section title={t('problems')} count={data.problems.length}>
        <ul className="dt-list dt-cards">{data.problems.map((problem, index) => <ProblemLine key={index} problem={problem}
          onChanged={operationalPoll.reload} />)}</ul>
      </Section>}
      <Section title={t('lastDay')} action={more({ page: 'orchestration', query: { tab: 'trigger', filter: 'recent' } })}>
        {/* Received and evaluated counts operate on Triggers rather than Threads or Decisions, so they do not link to filtered views. */}
        <div className="dt-stats">
          {stat(t('flowReceivedLabel'), data.flow.received)}
          {stat(t('flowFilteredLabel'), data.flow.filtered, data.flow.filtered ? { page: 'orchestration', query: { tab: 'source' } } : undefined)}
          {stat(t('flowJudgedLabel'), data.flow.judged)}
          {stat(t('flowAcceptedLabel'), data.flow.accepted, { page: 'orchestration', query: { tab: 'eval', window: '24h' } })}
          {data.flow.dropped > 0 && stat(t('flowDroppedLabel'), data.flow.dropped, { page: 'orchestration', query: { tab: 'source' } })}
        </div>
      </Section>
      <Section title={t('term.executor')} action={more({ page: 'orchestration', query: { tab: 'execution' } })}>
        {/* Pauses surface in `problems` above, so Executor counts render the same in both states; while setup waits, nothing runs. */}
        {setup?.problem ? <Hint>{t('executorWaitingSetup')}</Hint> : <div className="dt-stats">
          {stat(t('executingLabel'), `${data.executor.running} / ${data.executor.maxWorkers}`)}
          {stat(t('queuedLabel'), data.executor.queued)}
          {stat(t('idleLabel'), data.executor.idle)}
        </div>}
      </Section>
    </>}
    {consoleView && <Hint>{t('overview.generatedAt', { time: when(consoleView.generatedAt, t('lang')) })}</Hint>}
  </div>
}
