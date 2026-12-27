/** Execution status view (active Tickets and pause control) and Execution settings group (Executor capacity and workspace environment). */
import { useEffect, useRef, useState } from 'react'
import { TICKET_FILTERS, type TicketFilter } from '../app/api.ts'
import { LIMITS } from '../limits.ts'
import { usePoll, type ExecutorToolRow, type Settings, type SettingsView, type SourceView, type StateView } from './api.ts'
import { Button, DisclosureRow, Icon, InfoTip, Input, Pill, Switch } from './controls.tsx'
import { SaveBar } from './draft.tsx'
import { usePanel } from './provider.tsx'
import { TicketLine } from './rows.tsx'
import { settingsRoute } from './route.ts'
import { ConfigHistory, Field, Fields, ModelField, numberOf, useBlockDraft, useSettings } from './settings-kit.tsx'
import { localized } from './text.ts'
import { ConfirmButton, Hint, LabelValue, LoadMore, LoadState, Section, StatusHead } from './widgets.tsx'

export function ExecutionStatus({ filter: current, state, reload }: {
  filter: TicketFilter; state: StateView; reload: () => Promise<void>
}) {
  const { t, call, navigate } = usePanel()
  const [limit, setLimit] = useState(20)
  const { data, error, reload: reloadTickets } = usePoll(() => call('GET tickets', { query: { state: current, limit } }), [current, limit])
  const { paused, load: { maxWorkers } } = state
  // Pausing uses its own block revision so toggling pause does not invalidate an open Execution settings draft.
  const pause = async () => { await call('POST executor/pause', { body: { paused: !paused } }); await reload() }
  const status = state.setup.problem ? { tone: 'warning', label: t('executorWaitingSetup') } : paused ? { tone: 'warning',
    label: t('processingPaused') }
    : { tone: 'ongoing', label: t('executorRunning') }
  const action = paused ? 'resumeProcessing' : 'pauseProcessing'
  return <>
    <StatusHead hint={t('executionStatusIntro')} settings="execution" />
    <div className="dt-row-meta dt-status-line">
      <span className="dt-status-text" data-state={status.tone}>{status.label}</span>
      {!state.setup.problem && <>
        <LabelValue label={t('executingLabel')}
          value={`${state.load.running} / ${maxWorkers}`} /><LabelValue label={t('queuedLabel')} value={state.load.queued} />
      </>}
      <ConfirmButton variant="outline" icon={paused ? 'play' : 'pause'} label={t(action)} title={t(action)} message={t(paused
        ? 'resumeProcessingConfirm' : 'pauseProcessingConfirm')}
        onConfirm={pause} />
    </div>
    <div className="dt-filters">
      {TICKET_FILTERS.map(value => <Pill key={value} active={current === value}
        onClick={() => { setLimit(20); navigate({ page: 'execution', query: value === 'open' ? {} : { filter: value } },
          true) }}>{t(`ticketFilter.${value}`)}</Pill>)}
    </div>
    {current === 'idle' && <Hint>{t('idleHint')}</Hint>}
    <LoadState error={error} loading={!data} />
    {data && (data.items.length ? <ul className="dt-list">{data.items.map(ticket => ticket.stage === 'person'
      ? <TicketLine key={ticket.id} ticket={ticket} question
        onChanged={reloadTickets} /> : <TicketLine key={ticket.id} ticket={ticket} />)}</ul> : <Hint>{t('none')}</Hint>)}
    {data?.next_offset != null && <LoadMore onMore={() => setLimit(limit + 20)} />}
  </>
}

const firstSentence = (text: string): string => /^[^。；;.]*(?:[。；;]|\.(?=\s|$))?/.exec(text)?.[0] ?? text
function EnvironmentVariables({ groups, sources,
  onPick }: { groups: SettingsView['environment']['variables']; sources: SourceView[]; onPick: (key: string) => void }) {
  const { t } = usePanel()
  const [open, setOpen] = useState(false)
  const owner = (id: string) => id === 'executor' ? t('term.executor') : localized(t, sources.find(source => source.id === id)?.title ?? id)
  const count = groups.reduce((sum, group) => sum + group.variables.length, 0)
  return <DisclosureRow icon={<Icon name="hash" />} title={<>{t('environmentVariables')} <span className="dt-count">{count}</span></>}
    open={open} onToggle={() => setOpen(!open)}>
    <div className="dt-disclosure-body">
      <Hint>{t('environmentPick')}</Hint>
      <table className="dt-table">
        <thead><tr><th>{t('environmentKey')}</th><th>{t('environmentDescription')}</th><th>{t('environmentOwner')}</th></tr></thead>
        <tbody>{groups.flatMap(group => group.variables.map(variable => <tr key={variable.key}>
          <td><button type="button" className="dt-textlink dt-mono" onClick={() => onPick(variable.key)}>{variable.key}</button></td>
          <td title={localized(t, variable.description)}>{firstSentence(localized(t, variable.description))}</td>
          <td>{owner(group.owner)}{!group.enabled && <span className="dt-hint"> · {t('sourceOff')}</span>}</td>
        </tr>))}</tbody>
      </table>
    </div>
  </DisclosureRow>
}
type CustomBundle = Settings['executor']['customBundles'][number]

/** Editor for deployment-defined custom capability slots: identity, selected tools, tier and approval mode. */
function BundleSlots({ bundles, tools, onChange }: {
  bundles: readonly CustomBundle[]; tools: readonly ExecutorToolRow[]; onChange: (next: CustomBundle[]) => void
}) {
  const { t } = usePanel()
  const patch = (index: number, next: Partial<CustomBundle>) => onChange(bundles.map((bundle, at) => at === index ? { ...bundle, ...next } : bundle))
  const add = () => onChange([...bundles, {
    id: `slot_${bundles.length + 1}`, name: '', description: '', tools: [], enabled: true,
    minTier: 'read-only', requiresNetwork: false, approvalMode: 'human',
  }])
  return <div className="dt-form dt-block">
    <h3 className="dt-block-title">{t('customBundles')}<InfoTip text={t('customBundlesHint')} /></h3>
    {bundles.length === 0 && <Hint>{t('customBundlesEmpty')}</Hint>}
    {bundles.map((bundle, index) => <div key={index} className="dt-form">
      <div className="dt-row">
        <Field label={t('bundleId')} hint={t('bundleIdHint')}><Input className="dt-mono" value={bundle.id}
          onChange={event => patch(index, { id: event.target.value })} /></Field>
        <Field label={t('bundleName')}><Input value={bundle.name} onChange={event => patch(index, { name: event.target.value })} /></Field>
      </div>
      <Field label={t('bundleDescription')}><Input value={bundle.description}
        onChange={event => patch(index, { description: event.target.value })} /></Field>
      <Field label={t('bundleTools')} hint={t('bundleToolsHint')}>
        <select multiple className="dt-select" value={[...bundle.tools]}
          onChange={event => patch(index, { tools: [...event.target.selectedOptions].map(option => option.value) })}>
          {tools.map(tool => <option key={tool.name} value={tool.name}>{tool.name}</option>)}
        </select>
      </Field>
      <div className="dt-row">
        <Field label={t('bundleMinTier')}>
          <select className="dt-select" value={bundle.minTier} onChange={event => patch(index, { minTier: event.target.value as CustomBundle['minTier'] })}>
            <option value="read-only">{t('tier.readOnly')}</option>
            <option value="workspace-write">{t('tier.workspaceWrite')}</option>
            <option value="danger-full-access">{t('tier.dangerFullAccess')}</option>
          </select>
        </Field>
        <Field label={t('bundleApprovalMode')}>
          <select className="dt-select" value={bundle.approvalMode} onChange={event => patch(index, { approvalMode: event.target.value as CustomBundle['approvalMode'] })}>
            <option value="brain">{t('bundleApprovalBrain')}</option>
            <option value="human">{t('bundleApprovalHuman')}</option>
          </select>
        </Field>
      </div>
      <div className="dt-row">
        <div className="dt-switch-row"><span>{t('bundleEnabled')}</span><Switch checked={bundle.enabled}
          onChange={enabled => patch(index, { enabled })} label={t('bundleEnabled')} /></div>
        <div className="dt-switch-row"><span>{t('bundleRequiresNetwork')}</span><Switch checked={bundle.requiresNetwork}
          onChange={requiresNetwork => patch(index, { requiresNetwork })} label={t('bundleRequiresNetwork')} /></div>
        <Button variant="outline" onClick={() => onChange(bundles.filter((_bundle, at) => at !== index))}>{t('bundleRemove')}</Button>
      </div>
    </div>)}
    <Button variant="outline" onClick={add}>{t('bundleAdd')}</Button>
  </div>
}

export function ExecutionSettings() {
  const { t, call, navigate } = usePanel()
  const { blocks, environment, sources, effectiveModels } = useSettings().settings
  // Keep raw user text (such as separators between blocked commands) in the draft and parse only on save.
  const executor = blocks.executor.value
  const saved = { ...executor, maxWorkers: String(executor.maxWorkers), blockedCommands: executor.blockedCommands.join(' '),
    localProjects: Object.entries(executor.localProjects).map(([name, directory]) => `${name}=${directory}`).join('\n'),
    networkDeniedProjectsText: executor.networkDeniedProjects.join('\n') }
  const draft = useBlockDraft('executor', saved, blocks.executor.revision, value => {
    const { networkDeniedProjectsText, ...rest } = value
    return { ...rest, maxWorkers: numberOf(value.maxWorkers), blockedCommands: value.blockedCommands.split(/[\s,]+/).filter(Boolean),
      localProjects: Object.fromEntries(value.localProjects.split('\n').flatMap(line => {
        const at = line.indexOf('=')
        return at > 0 ? [[line.slice(0, at).trim(), line.slice(at + 1).trim()]] : []
      })), networkDeniedProjects: networkDeniedProjectsText.split(/[\s,]+/).filter(Boolean) }
  })
  const value = draft.value
  const edit = (next: Partial<typeof value>) => draft.edit({ ...value, ...next })
  const [toolCatalog, setToolCatalog] = useState<ExecutorToolRow[]>([])
  useEffect(() => {
    let alive = true
    call('GET executor/tools').then(result => { if (alive) setToolCatalog(result.tools) }, () => { /* the editor remains usable without a catalog */ })
    return () => { alive = false }
  }, [call])
  const prepare = useRef<HTMLTextAreaElement>(null)
  const insert = (key: string) => {
    const field = prepare.current
    const at = field?.selectionStart ?? value.prepare.length, to = field?.selectionEnd ?? at
    edit({ prepare: `${value.prepare.slice(0, at)}"$${key}"${value.prepare.slice(to)}` })
    requestAnimationFrame(() => { field?.focus(); const caret = at + key.length + 3; field?.setSelectionRange(caret, caret) })
  }
  return <div className="dt-form">
    <form className="dt-form" onSubmit={event => { void draft.submit(event) }}>
      <Fields disabled={draft.busy}>
        <div className="dt-form dt-block">
          <h2 className="dt-block-title">{t('term.executor')}<InfoTip text={t('executorIntro')} /></h2>
          <Section title={t('executorModel')} hint={t('executorModelHint')}><ModelField id="dt-worker-model" value={value.model}
            onChange={model => edit({ model })} />
            {effectiveModels?.worker && <div className="dt-row-meta" data-source={effectiveModels.worker.source}>
              <span className="dt-hint">{t('models.effective')}: <span className="dt-mono">{effectiveModels.worker.provider} / {effectiveModels.worker.model}{effectiveModels.worker.reasoningEffort ? ` · ${effectiveModels.worker.reasoningEffort}` : ''}</span></span>
              <span className="dt-tag" data-tone={effectiveModels.worker.source === 'sqlite' ? 'info' : 'neutral'}>{t(`models.source.${effectiveModels.worker.source}`)}</span>
            </div>}
            <div className="dt-row-buttons">
              <Button variant="ghost" size="sm" onClick={() => navigate(settingsRoute('models'))}>{t('models.role.worker')} · {t('settingsGroup.models')}</Button>
            </div>
          </Section>
          <Field label={t('maxWorkers')} hint={t('maxWorkersHint')}>
            <Input type="number" min={LIMITS.maxWorkers.min} max={LIMITS.maxWorkers.max} required value={value.maxWorkers}
              onChange={event => edit({ maxWorkers: event.target.value })} />
          </Field>
          <Field label={t('defaultTier')} hint={t('defaultTierHint')}>
            <select className="dt-select" value={value.defaultTier} onChange={event => edit({ defaultTier: event.target.value as typeof value.defaultTier })}>
              <option value="read-only">{t('tier.readOnly')}</option>
              <option value="workspace-write">{t('tier.workspaceWrite')}</option>
              <option value="danger-full-access">{t('tier.dangerFullAccess')}</option>
            </select>
          </Field>
          <div className="dt-switch-row">
            <div className="dt-field-head">{t('webResearchEnabled')}<InfoTip text={t('webResearchEnabledHint')} /></div>
            <Switch checked={value.webResearchEnabled} onChange={webResearchEnabled => edit({ webResearchEnabled })}
              label={t('webResearchEnabled')} />
          </div>
          <Field label={t('networkDeniedProjects')} hint={t('networkDeniedProjectsHint')}>
            <textarea className="dt-textarea dt-mono" rows={2} spellCheck={false} value={value.networkDeniedProjectsText}
              onChange={event => edit({ networkDeniedProjectsText: event.target.value })} />
          </Field>
          <BundleSlots bundles={value.customBundles} tools={toolCatalog} onChange={customBundles => edit({ customBundles })} />
        </div>
        <div className="dt-form dt-block">
          <h2 className="dt-block-title">{t('term.environment')}<InfoTip text={t('environmentIntro')} /></h2>
          <Field label={t('executionDirectory')} hint={t('executionDirectoryHint')} note={value.directory ? undefined
            : t('executionDirectoryDefault', { root: environment.root })}>
            <Input className="dt-mono" value={value.directory} placeholder={t('executionDirectoryEmpty')} spellCheck={false} pattern="/.*"
              onChange={event => edit({ directory: event.target.value })} />
          </Field>
          <Field label={t('localProjects')} hint={t('localProjectsHint')}>
            <textarea className="dt-textarea dt-mono" rows={3} spellCheck={false} placeholder={t('localProjectsEmpty')}
              value={value.localProjects} onChange={event => edit({ localProjects: event.target.value })} />
          </Field>
          <Field label={t('projectsRoot')} hint={t('projectsRootHint')}>
            <Input className="dt-mono" value={value.projectsRoot} placeholder={t('projectsRootEmpty')} spellCheck={false} pattern="/.*"
              onChange={event => edit({ projectsRoot: event.target.value })} />
          </Field>
          <Field label={t('prepareCommand')} hint={t('prepareCommandHint')}>
            <textarea ref={prepare} className="dt-textarea dt-mono" rows={3} maxLength={LIMITS.prepareCommand} spellCheck={false}
              placeholder={t('prepareCommandEmpty')} value={value.prepare}
              onChange={event => edit({ prepare: event.target.value })} />
          </Field>
          <EnvironmentVariables groups={environment.variables} sources={sources} onPick={insert} />
          <Field label={t('blockedCommands')} hint={t('blockedCommandsHint')}>
            <Input className="dt-mono" value={value.blockedCommands} placeholder={t('blockedCommandsNone')} spellCheck={false}
              onChange={event => edit({ blockedCommands: event.target.value })} />
          </Field>
        </div>
      </Fields>
      <SaveBar {...draft} onDiscard={draft.discard} />
    </form>
    <ConfigHistory blocks={['executor', 'pause']} />
  </div>
}
