/**
 * T06 (#46 D1–D4): unified "Models" settings group.
 * Shows the read-only DSH global default model plus five cards — Brain, Dialogue, Worker, Eval and Jev.
 * Brain/Dialogue save through `PUT settings/models`; Jev saves through `PUT settings/jev` (which stores only the
 * `apiKeyEnv` variable NAME and shows a redacted "configured / not detected" status — never a secret value).
 * Worker/Eval share `executor.model` / `eval.model` with the Execution and Eval settings pages via direct links.
 */
import { useEffect, useId, useState } from 'react'
import { Button, InfoTip, Input, Switch, Tag } from './controls.tsx'
import { SaveBar } from './draft.tsx'
import { usePanel } from './provider.tsx'
import { ConfigHistory, Field, Fields, useBlockDraft, useSettings } from './settings-kit.tsx'
import { settingsRoute } from './route.ts'
import { errorText, valueLabel } from './text.ts'
import { Hint, LabelValue, Section } from './widgets.tsx'
import type { ApiResponse } from '../app/api.ts'
import type { SettingsEffectiveModel, SettingsEffectiveModels, SettingsJevStatus, SettingsRuntimeBlocks } from './api.ts'

type RoleModel = { provider: string; model: string; reasoningEffort?: string } | null
type RoleModelsConfig = { brain: RoleModel; dialogue: RoleModel }
type JevDraft = {
  enabled: boolean | null
  provider: 'neohorse' | 'openai-chat' | null
  mode: 'off' | 'shadow' | 'bypass' | null
  endpoint: string | null
  model: string | null
  apiKeyEnv: string | null
  deadlineMs: string | null
  bypassMinConfidence: string | null
}
/** Normalize one effective model route into a display string; never includes a secret. */
export function effectiveModelText(effective: SettingsEffectiveModel | undefined): string {
  if (effective === undefined) return ''
  const effort = effective.reasoningEffort ? ` · ${effective.reasoningEffort}` : ''
  return `${effective.provider} / ${effective.model}${effort}`
}
/** Parse an optional numeric draft field: empty inherits (null), a numeric string becomes a number. */
const optionalNumber = (text: string | null | undefined): number | null => {
  const trimmed = (text ?? '').trim()
  return trimmed === '' ? null : Number(trimmed)
}
/** Convert the saved Jev block into the editable draft (numbers kept as strings to preserve "inherited / empty"). */
export function jevDraft(value: SettingsRuntimeBlocks['jev']['value']): JevDraft {
  return {
    enabled: value.enabled ?? null,
    provider: value.provider ?? null,
    mode: value.mode ?? null,
    endpoint: value.endpoint ?? null,
    model: value.model ?? null,
    apiKeyEnv: value.apiKeyEnv ?? null,
    deadlineMs: value.deadlineMs === null || value.deadlineMs === undefined ? null : String(value.deadlineMs),
    bypassMinConfidence: value.bypassMinConfidence === null || value.bypassMinConfidence === undefined ? null
      : String(value.bypassMinConfidence),
  }
}
/** Turn the editable Jev draft back into the wire block; empty strings clear the inherited value. */
export function jevValueFromDraft(draft: JevDraft): SettingsRuntimeBlocks['jev']['value'] {
  const text = (value: string | null): string | null => {
    const trimmed = (value ?? '').trim()
    return trimmed === '' ? null : trimmed
  }
  return {
    enabled: draft.enabled,
    provider: draft.provider,
    mode: draft.mode,
    endpoint: text(draft.endpoint),
    model: text(draft.model),
    apiKeyEnv: text(draft.apiKeyEnv),
    deadlineMs: optionalNumber(draft.deadlineMs),
    bypassMinConfidence: optionalNumber(draft.bypassMinConfidence),
  }
}

/** Normalize one role value to the public provider/model/reasoningEffort shape (never carries a secret or blank provider/model). */
export function roleDraft(value: RoleModel): RoleModel {
  if (value === null || value === undefined) return null
  const provider = (value.provider ?? '').trim()
  const model = (value.model ?? '').trim()
  if (provider === '' && model === '') return null
  const reasoningEffort = (value.reasoningEffort ?? '').trim()
  return { provider, model, ...(reasoningEffort === '' ? {} : { reasoningEffort }) }
}

/** The read-only DSH global default card: provider/model/reasoningEffort with a fixed source badge. */
export function DshDefaultCard({ dshDefault }: { dshDefault: SettingsEffectiveModels['dshDefault'] }) {
  const { t } = usePanel()
  return <Section title={t('models.dshDefault')} hint={t('models.dshDefaultHint')}>
    {dshDefault === undefined
      ? <Hint>{t('models.dshDefaultUnavailable')}</Hint>
      : <div className="dt-row-meta">
        <LabelValue label={t('models.effective')} value={<span className="dt-mono">{effectiveModelText({ ...dshDefault, source: 'dsh-default' })}</span>} />
        <Tag tone="neutral">{t('models.source.dsh-default')}</Tag>
      </div>}
  </Section>
}

function EffectiveLine({ effective }: { effective: SettingsEffectiveModel | undefined }) {
  const { t } = usePanel()
  if (effective === undefined) return <Hint>{t('models.effectiveUnavailable')}</Hint>
  const tone = effective.source === 'sqlite' ? 'info' : effective.source === 'yaml' ? 'warning' : 'neutral'
  return <div className="dt-row-meta" data-source={effective.source}>
    <LabelValue label={t('models.effective')} value={<span className="dt-mono">{effectiveModelText(effective)}</span>} />
    <Tag tone={tone}>{t(`models.source.${effective.source}`)}</Tag>
  </div>
}

/** One editable Brain / Dialogue role card: provider + model + optional reasoning effort, null inherits. */
export function RoleModelCard({ role, value, onChange, effective, hint }: {
  role: 'brain' | 'dialogue'; value: RoleModel; onChange: (next: RoleModel) => void
  effective: SettingsEffectiveModel | undefined; hint: string
}) {
  const { t, call } = usePanel()
  const [catalog, setCatalog] = useState<ApiResponse<'GET models'>>()
  const [error, setError] = useState<string>()
  useEffect(() => { call('GET models').then(setCatalog, failure => setError(errorText(failure))) }, [call])
  const id = useId()
  const current = { provider: value?.provider ?? '', model: value?.model ?? '', effort: value?.reasoningEffort ?? '' }
  const set = (next: Partial<typeof current>) => {
    const { provider, model, effort } = { ...current, ...next }
    onChange(provider.trim() || model.trim() || effort.trim()
      ? { provider: provider.trim(), model: model.trim(), ...(effort.trim() ? { reasoningEffort: effort.trim() } : {}) } : null)
  }
  const models = catalog?.groups.find(group => group.id === current.provider.trim())?.models ?? []
  return <Section title={t(`models.role.${role}`)} hint={hint}>
    <EffectiveLine effective={effective} />
    {error && <p className="dt-error">{t('modelCatalogError', { error })}</p>}
    <div className="dt-grid3">
      <Field label={t('modelProvider')}>
        <Input list={`${id}-providers`} className="dt-mono" spellCheck={false} value={current.provider} placeholder={t('models.inheritProvider')}
          onChange={event => set({ provider: event.target.value })} />
      </Field>
      <Field label={t('modelName')}>
        <Input list={`${id}-models`} className="dt-mono" spellCheck={false} value={current.model} placeholder={t('models.inheritModel')}
          onChange={event => set({ model: event.target.value })} />
      </Field>
      <Field label={t('modelEffort')}>
        <Input list={`${id}-efforts`} className="dt-mono" spellCheck={false} value={current.effort} placeholder={t('modelEffortDefault')}
          onChange={event => set({ effort: event.target.value })} />
      </Field>
    </div>
    <datalist id={`${id}-providers`}>{catalog?.groups.map(group => <option key={group.id}
      value={group.id}>{group.name}</option>)}</datalist>
    <datalist id={`${id}-models`}>{models.map(model => <option key={model.id} value={model.id}>{model.name}</option>)}</datalist>
    <datalist id={`${id}-efforts`}>
      {(models.find(model => model.id === current.model.trim())?.reasoning?.efforts ?? []).map(effort => <option key={effort.id}
        value={effort.id}>{effort.name}</option>)}
    </datalist>
  </Section>
}

/** Read-only Worker / Eval card showing the shared effective model and a direct link to the editor page. */
function SharedRoleCard({ role, effective }: { role: 'worker' | 'eval'; effective: SettingsEffectiveModel | undefined }) {
  const { t, navigate } = usePanel()
  const group = role === 'worker' ? 'execution' : 'eval'
  return <Section title={t(`models.role.${role}`)} hint={t(`models.${role}Hint`)}>
    <EffectiveLine effective={effective} />
    <div className="dt-row-buttons">
      <Button variant="outline" size="sm" onClick={() => navigate(settingsRoute(group))}>
        {t(role === 'worker' ? 'models.openExecution' : 'models.openEval')}
      </Button>
    </div>
  </Section>
}

/** Read-only status summary for the Jev bypass: variable NAME plus configured/not-detected, never a secret. */
export function JevStatusCard({ status }: { status: SettingsJevStatus | undefined }) {
  const { t } = usePanel()
  if (status === undefined) return <Hint>{t('models.effectiveUnavailable')}</Hint>
  return <>
    <div className="dt-row-meta">
      <LabelValue label={t('models.jevConfigured')} value={<Tag tone={status.configured ? 'success' : 'neutral'}>{status.configured
        ? t('models.jevConfigured') : t('models.jevNotConfigured')}</Tag>} />
      <LabelValue label={t('models.jevMode')} value={valueLabel(t, 'models.jevMode', status.mode)} />
      <LabelValue label={t('models.jevProvider')} value={status.provider} />
    </div>
    <div className="dt-row-meta">
      <LabelValue label={t('models.jevApiKeyEnv')} value={<span className="dt-mono">{status.apiKeyEnv || t('empty')}</span>} />
      <Tag tone={status.envConfigured ? 'success' : 'warning'}>{status.apiKeyEnv.trim() === '' ? t('models.jevEnvUnknown')
        : status.envConfigured ? t('models.jevEnvConfigured', { name: status.apiKeyEnv })
          : t('models.jevEnvMissing', { name: status.apiKeyEnv })}</Tag>
    </div>
    {status.warning && <p className="dt-error" role="alert">{t('models.jevWarning', { warning: status.warning })}</p>}
  </>
}

/** Build the Jev block from the current draft and save it through `PUT settings/jev`. */
export function JevBlock({ status }: { status: SettingsJevStatus | undefined }) {
  const { t } = usePanel()
  const { runtimeBlocks } = useSettings().settings
  const saved: JevDraft = jevDraft(runtimeBlocks?.jev.value ?? defaultJevBlock())
  const draft = useBlockDraft('jev', saved, runtimeBlocks?.jev.revision ?? 0, value => jevValueFromDraft(value))
  const value = draft.value
  const edit = (next: Partial<JevDraft>) => draft.edit({ ...value, ...next })
  const text = (field: string, next: string | null) => edit({ [field]: next } as Partial<JevDraft>)
  const enabledChecked = value.enabled === null ? status?.configured === true : value.enabled
  const enabledInherit = value.enabled === null ? t('models.jevEnabledInherit', { value: status?.configured ? t('yes') : t('no') })
    : value.enabled ? t('yes') : t('no')
  return <form className="dt-form dt-block" onSubmit={event => { void draft.submit(event) }}>
    <Fields disabled={draft.busy}>
      <h2 className="dt-block-title">{t('models.role.jev')}<InfoTip text={t('models.jevHint')} /></h2>
      <JevStatusCard status={status} />
      <div className="dt-switch-row">
        <div className="dt-field-head">{t('models.jevEnabled')}: {enabledInherit}</div>
        <Switch checked={enabledChecked} label={t('models.jevEnabled')}
          onChange={checked => edit({ enabled: checked })} />
        {value.enabled !== null && <Button variant="ghost" size="sm" onClick={() => edit({ enabled: null })}>{t('models.inherit')}</Button>}
      </div>
      <div className="dt-row">
        <Field label={t('models.jevProvider')}>
          <select className="dt-select" value={value.provider ?? ''}
            onChange={event => edit({ provider: event.target.value === '' ? null : event.target.value as JevDraft['provider'] })}>
            <option value="">{t('models.jevProviderInherit')}</option>
            <option value="neohorse">{t('models.jevProvider.neohorse')}</option>
            <option value="openai-chat">{t('models.jevProvider.openai-chat')}</option>
          </select>
        </Field>
        <Field label={t('models.jevMode')}>
          <select className="dt-select" value={value.mode ?? ''}
            onChange={event => edit({ mode: event.target.value === '' ? null : event.target.value as JevDraft['mode'] })}>
            <option value="">{t('models.jevModeInherit')}</option>
            <option value="off">{t('models.jevMode.off')}</option>
            <option value="shadow">{t('models.jevMode.shadow')}</option>
            <option value="bypass">{t('models.jevMode.bypass')}</option>
          </select>
        </Field>
      </div>
      <Field label={t('models.jevEndpoint')} hint={t('models.jevEndpointNote')}>
        <Input className="dt-mono" spellCheck={false} value={value.endpoint ?? ''} placeholder={t('models.inherit')}
          onChange={event => text('endpoint', event.target.value)} />
      </Field>
      <Field label={t('models.jevModel')}>
        <Input className="dt-mono" spellCheck={false} value={value.model ?? ''} placeholder={t('models.inherit')}
          onChange={event => text('model', event.target.value)} />
      </Field>
      <Field label={t('models.jevApiKeyEnv')} hint={t('models.jevApiKeyEnvHint')}>
        <Input className="dt-mono" spellCheck={false} value={value.apiKeyEnv ?? ''} placeholder={t('models.inherit')}
          onChange={event => text('apiKeyEnv', event.target.value)} />
      </Field>
      <div className="dt-row">
        <Field label={t('models.jevDeadline')}>
          <Input type="number" min={1} max={60000} value={value.deadlineMs ?? ''} placeholder={t('models.inherit')}
            onChange={event => text('deadlineMs', event.target.value)} />
        </Field>
        <Field label={t('models.jevBypassMinConfidence')}>
          <Input type="number" min={0} max={1} step={0.01} value={value.bypassMinConfidence ?? ''} placeholder={t('models.inherit')}
            onChange={event => text('bypassMinConfidence', event.target.value)} />
        </Field>
      </div>
    </Fields>
    <SaveBar {...draft} onDiscard={draft.discard} />
  </form>
}

/** The wire shape of an empty Jev block when the host is older and omits `runtimeBlocks`. */
function defaultJevBlock(): SettingsRuntimeBlocks['jev']['value'] {
  return { enabled: null, provider: null, mode: null, endpoint: null, model: null, apiKeyEnv: null, deadlineMs: null,
    bypassMinConfidence: null }
}

/** The Models settings group page: DSH default + Brain/Dialogue editor + Worker/Eval links + Jev editor. */
export function ModelsPage() {
  const { t } = usePanel()
  const { settings } = useSettings()
  const runtimeBlocks = settings.runtimeBlocks
  const effective = settings.effectiveModels
  const savedModels: RoleModelsConfig = runtimeBlocks?.models.value ?? { brain: null, dialogue: null }
  const saved: RoleModelsConfig = { brain: roleDraft(savedModels.brain), dialogue: roleDraft(savedModels.dialogue) }
  const draft = useBlockDraft('models', saved, runtimeBlocks?.models.revision ?? 0)
  const value = draft.value
  const edit = (next: Partial<RoleModelsConfig>) => draft.edit({ ...value, ...next })
  return <div className="dt-form">
    <p className="dt-hint">{t('models.intro')}</p>
    <DshDefaultCard dshDefault={effective?.dshDefault} />
    <form className="dt-form dt-block" onSubmit={event => { void draft.submit(event) }}>
      <Fields disabled={draft.busy}>
        <RoleModelCard role="brain" value={value.brain} effective={effective?.brain} hint={t('models.brainHint')}
          onChange={brain => edit({ brain })} />
        <RoleModelCard role="dialogue" value={value.dialogue} effective={effective?.dialogue} hint={t('models.dialogueHint')}
          onChange={dialogue => edit({ dialogue })} />
      </Fields>
      <SaveBar {...draft} onDiscard={draft.discard} />
    </form>
    <div className="dt-form dt-block">
      <SharedRoleCard role="worker" effective={effective?.worker} />
      <SharedRoleCard role="eval" effective={effective?.eval} />
    </div>
    <JevBlock status={settings.jevStatus} />
    <ConfigHistory blocks={['models', 'jev']} />
  </div>
}
