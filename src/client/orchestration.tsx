/** Orchestration tab: hosts the existing Source / Trigger / Eval / Execution views as secondary tabs. */
import type { DecisionFilter } from './api.ts'
import { SegmentedTabs } from './controls.tsx'
import { EvalStatus } from './eval.tsx'
import { ExecutionStatus } from './execution.tsx'
import { usePanel, usePanelData } from './provider.tsx'
import { ORCHESTRATION_TABS, type OrchestrationRoute, type OrchestrationTab } from './route.ts'
import type { ThreadFilter, TicketFilter } from '../app/api.ts'
import { SourceStatus } from './source.tsx'
import { ThreadPage } from './thread.tsx'
import { TicketPage } from './ticket.tsx'
import { TriggerStatus } from './trigger.tsx'
import { WorkspacesPage } from './workspaces.tsx'

export function OrchestrationPage({ route }: { route: OrchestrationRoute }) {
  const { t, navigate } = usePanel()
  const { state, error, reload } = usePanelData()
  const tab = route.query.tab
  const waiting = error ? <p className="dt-error" role="alert">{error.message}</p> : <p className="dt-hint">{t('loading')}</p>
  const switchTab = (next: OrchestrationTab) => navigate({ page: 'orchestration', query: { tab: next } }, true)
  const page = (() => {
    switch (tab) {
      case 'source': return <SourceStatus />
      case 'trigger': return route.id !== undefined
        ? <ThreadPage key={route.id} id={route.id} target={route.query.trigger} />
        : <TriggerStatus filter={(route.query.filter as ThreadFilter | undefined) ?? 'subscribed'} />
      case 'eval': return <EvalStatus filter={(route.query.filter as DecisionFilter | undefined) ?? 'work'}
        window={route.query.window} paused={!!state?.paused} />
      case 'execution': return route.id !== undefined ? <TicketPage key={route.id} id={route.id} />
        : state ? <ExecutionStatus filter={(route.query.filter as TicketFilter | undefined) ?? 'open'} state={state} reload={reload} /> : waiting
      case 'workspaces': return <WorkspacesPage />
    }
  })()
  return <div className="dt-form">
    <SegmentedTabs className="dt-tabs" label={t('orchestration.tabs')} value={tab} onChange={switchTab}
      items={ORCHESTRATION_TABS.map(value => ({ value, label: t(`tab.${value}`), id: `dt-orch-tab-${value}`, panelId: 'dt-orch-page' }))} />
    {error && state && <p className="dt-error" role="status">{error.message}</p>}
    <section id="dt-orch-page" role="tabpanel" aria-labelledby={`dt-orch-tab-${tab}`}>{page}</section>
  </div>
}
