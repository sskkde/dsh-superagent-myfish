/** Profile & persona page: the onboarding wizard/profile form plus the bounded MyFish owner state. */
import { useEffect, useState, type ReactNode } from 'react'
import type { BaseProfileFieldKey, ForgetProgressView, OnboardingStatus, SamplesAdminView } from 'dsh-my-fish'
import type { DiaryPage, EnvironmentRuleView, PersonaPage, ProfilePage, StatusPage } from '../app/views/myfish.ts'
import { Button, Input, Tag } from './controls.tsx'
import { usePoll } from './api.ts'
import { useAction, usePanel } from './provider.tsx'
import { errorText, when } from './text.ts'
import { ConfirmButton, Hint, LoadState } from './widgets.tsx'
import type { DshSuperagentKey } from './locales.ts'

interface PageData {
  status: StatusPage
  persona: PersonaPage
  samples: SamplesAdminView
  diary: DiaryPage
  forget: ForgetProgressView
  environment: EnvironmentRuleView
}

/** Count a field budget in Unicode code points, matching the host's own validation unit. */
export function fieldBudget(value: string, maxLength: number): { used: number; max: number; remaining: number } {
  const used = [...value].length
  return { used, max: maxLength, remaining: Math.max(0, maxLength - used) }
}

/** Turn the server's ordered field view into an editable draft covering every whitelisted profile key. */
export function profileDraft(page: ProfilePage): Record<BaseProfileFieldKey, string> {
  return Object.fromEntries(page.fields.map(field => [field.key, field.value])) as Record<BaseProfileFieldKey, string>
}

function Card({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return <section className="dt-card">
    <div className="dt-card-head"><div className="dt-row-main"><div className="dt-row-title"><span className="dt-card-title">{title}</span></div></div></div>
    {hint && <p className="dt-hint">{hint}</p>}
    {children}
  </section>
}

function ProfileSummary({ page }: { page: ProfilePage }) {
  const { t } = usePanel()
  const record = page.profile
  const status = t(`profile.status.${record.status}` as DshSuperagentKey)
  return <Card title={t('profile.summary')} hint={t('profile.summaryHint')}>
    <dl className="dt-values">
      <div style={{ display: 'contents' }}><dt>{t('profile.status')}</dt><dd><Tag tone={record.status === 'completed' ? 'success'
        : record.status === 'skipped' ? 'warning' : 'outline'}>{status}</Tag></dd></div>
      <div style={{ display: 'contents' }}><dt>{t('profile.revision')}</dt><dd>{record.revision}</dd></div>
      <div style={{ display: 'contents' }}><dt>{t('profile.updatedAt')}</dt><dd>{when(record.updatedAt, t('lang'))}</dd></div>
      <div style={{ display: 'contents' }}><dt>{t('profile.updatedBy')}</dt><dd>{t(
        `profile.updatedBy.${record.updatedBy}` as DshSuperagentKey)}</dd></div>
      <div style={{ display: 'contents' }}><dt>{t('profile.ovSync')}</dt><dd>{t(
        `profile.ovSync.${record.ovSync.state}` as DshSuperagentKey)}{record.ovSync.detail ? ` · ${record.ovSync.detail}` : ''}</dd></div>
      <div style={{ display: 'contents' }}><dt>{t('profile.avatar')}</dt><dd>{t('profile.avatarUnavailable')}</dd></div>
    </dl>
  </Card>
}

function ProfileField({ field, value, disabled, onChange }: {
  field: ProfilePage['fields'][number]; value: string; disabled: boolean; onChange: (key: BaseProfileFieldKey, value: string) => void
}) {
  const { t } = usePanel()
  const budget = fieldBudget(value, field.maxLength)
  const id = `profile-field-${field.key}`
  return <div className="dt-field">
    <span className="dt-field-head"><label htmlFor={id}>{t(`profile.field.${field.key}` as DshSuperagentKey)}</label>
      <span className="dt-count">{budget.used}/{field.maxLength}</span></span>
    {field.maxLength > 60
      ? <textarea id={id} className="dt-textarea" rows={3} maxLength={field.maxLength} value={value} disabled={disabled}
          onChange={event => onChange(field.key, event.target.value)} />
      : <Input id={id} maxLength={field.maxLength} value={value} disabled={disabled}
          onChange={event => onChange(field.key, event.target.value)} />}
  </div>
}

function ProfileEditor({ page, onChanged }: { page: ProfilePage; onChanged: () => Promise<unknown> }) {
  const { t, call, notify } = usePanel()
  const [draft, setDraft] = useState(() => profileDraft(page))
  const [busy, setBusy] = useState(false)
  useEffect(() => { setDraft(profileDraft(page)) }, [page.profile.revision])
  const set = (key: BaseProfileFieldKey, value: string) => setDraft(current => ({ ...current, [key]: value }))
  const missing = page.requiredFields.filter(key => (draft[key] ?? '').trim() === '')
  const save = async (status?: OnboardingStatus) => {
    setBusy(true)
    try {
      const body = { fields: draft, expectedRevision: page.profile.revision, ...(status === undefined ? {} : { status }) }
      const result = await call('PUT myfish/profile', { body })
      if (!result.ok) { notify(t('profile.saveFailed', { code: result.code ?? 'unknown' })); return }
      notify(status === 'completed' ? t('profile.completed') : t('profile.saved'))
      await onChanged()
    } catch (failure) { notify(errorText(failure)) } finally { setBusy(false) }
  }
  const retry = useAction(() => call('POST myfish/profile/retry-ov-sync'), { reload: onChanged })
  const restart = async () => {
    try {
      const result = await call('POST myfish/profile/restart-onboarding')
      if (!result.ok) { notify(t('profile.saveFailed', { code: result.code ?? 'unknown' })); return }
      notify(t('profile.restartStarted'))
      await onChanged()
    } catch (failure) { notify(errorText(failure)) }
  }
  return <Card title={t('profile.editor')} hint={t('profile.editorHint')}>
    {page.fields.map(field => <ProfileField key={field.key} field={field} value={draft[field.key] ?? ''} disabled={busy} onChange={set} />)}
    {missing.length > 0 && page.profile.status !== 'completed' && <Hint>{t('profile.missingRequired', {
      fields: missing.map(key => t(`profile.field.${key}` as DshSuperagentKey)).join(t('listSeparator')) })}</Hint>}
    <div className="dt-row-buttons">
      <Button variant="primary" disabled={busy} onClick={() => { void save() }}>{t('profile.save')}</Button>
      {page.profile.status !== 'completed' && <Button variant="outline" disabled={busy || missing.length > 0}
        onClick={() => { void save('completed') }}>{t('profile.complete')}</Button>}
      <Button variant="ghost" disabled={retry.busy} onClick={() => { void retry.run() }}>{t('profile.retrySync')}</Button>
      <ConfirmButton variant="outline" icon="refresh" label={t('profile.restart')} title={t('profile.restart')}
        message={t('profile.restartConfirm')} onConfirm={restart} />
    </div>
  </Card>
}

function WizardCard({ page }: { page: ProfilePage }) {
  const { t } = usePanel()
  const keys = page.fields.map(field => field.key)
  const missing = page.requiredFields.filter(key => page.fields.find(field => field.key === key)?.value.trim() === '')
  return <Card title={t('profile.wizard')} hint={t('profile.wizardHint')}>
    <ol className="dt-values">{keys.map(key => <li key={key}>{t(`profile.field.${key}` as DshSuperagentKey)}</li>)}</ol>
    <p className="dt-hint">{t('profile.requiredHint')}</p>
    {missing.length > 0 && <p className="dt-error">{t('profile.missingRequired', {
      fields: missing.map(key => t(`profile.field.${key}` as DshSuperagentKey)).join(t('listSeparator')) })}</p>}
  </Card>
}

/**
 * Reusable #21 base-profile block for the cold-start wizard's third step. It polls the same
 * `GET myfish/profile` document the profile tab uses, so edits are shared with the QQ private chat.
 */
export function ProfileEditorPanel({ onChanged }: { onChanged?: () => Promise<unknown> | void } = {}) {
  const { t, call } = usePanel()
  const profile = usePoll(() => call('GET myfish/profile'), [call])
  if (profile.error) return <LoadState error={profile.error} loading={false} />
  if (!profile.data) return <p className="dt-hint">{t('loading')}</p>
  return <>
    {profile.data.profile.status !== 'completed' && <WizardCard page={profile.data} />}
    <ProfileSummary page={profile.data} />
    <ProfileEditor page={profile.data} onChanged={async () => { await profile.reload(); await onChanged?.() }} />
  </>
}

function StatusCard({ data }: { data: StatusPage }) {
  const { t } = usePanel()
  const status = data.status
  const storage = t(`myfish.storage.${status.storageMode}` as 'myfish.storage.domain')
  return <Card title={t('myfish.status')} hint={t('myfish.statusHint')}>
    <dl className="dt-values">
      <div style={{ display: 'contents' }}><dt>{t('myfish.storage')}</dt><dd>{storage}</dd></div>
      <div style={{ display: 'contents' }}><dt>{t('myfish.identityRevision')}</dt><dd>{status.identityRevision}</dd></div>
      <div style={{ display: 'contents' }}><dt>{t('myfish.personaRevision')}</dt><dd>{status.personaRevision} · {status.personaRuleCount}</dd></div>
      <div style={{ display: 'contents' }}><dt>{t('myfish.diaryRevision')}</dt><dd>{status.diaryEntries} (+{status.diaryRemoved} {t('myfish.removed')})</dd></div>
      <div style={{ display: 'contents' }}><dt>{t('myfish.samples')}</dt><dd>{status.samples.pending}/{status.samples.approved}/{status.samples.revoked}</dd></div>
      <div style={{ display: 'contents' }}><dt>{t('myfish.mood')}</dt><dd>{status.mood === 'disabled' ? t('myfish.moodOff') : status.mood}</dd></div>
      <div style={{ display: 'contents' }}><dt>{t('myfish.generatedAt')}</dt><dd>{when(status.generatedAt, t('lang'))}</dd></div>
    </dl>
  </Card>
}

function PersonaCard({ data }: { data: PersonaPage }) {
  const { t } = usePanel()
  return <Card title={t('myfish.persona')} hint={t('myfish.personaHint')}>
    {data.rules.length === 0
      ? <p className="dt-hint">{t('myfish.rulesEmpty')}</p>
      : <ul className="dt-list">{data.rules.map(rule => <li key={rule.rule_id} className="dt-row">
          <div className="dt-row-main">
            <div className="dt-row-title">{rule.instruction}</div>
            <div className="dt-row-meta"><span>{rule.category}</span><span>{rule.rule_id}</span><span>{rule.evidence_count} {t('myfish.evidence')}</span></div>
          </div>
        </li>)}</ul>}
    <p className="dt-hint">{t('myfish.anchors')}{data.anchors.identity_revision}</p>
    {data.history.length > 0 && <ul className="dt-list">{data.history.slice(-5).reverse().map(item => <li key={item.revision} className="dt-row">
      <div className="dt-row-main"><div className="dt-row-meta"><span>{item.kind}</span><span>{item.ruleCount}</span><span>{when(item.at, t('lang'))}</span><span>{item.revision}</span></div></div>
    </li>)}</ul>}
  </Card>
}

function DiaryCard({ data }: { data: DiaryPage }) {
  const { t } = usePanel()
  return <Card title={t('myfish.diary')} hint={t('myfish.diaryHint')}>
    {data.view.entries.length === 0
      ? <p className="dt-hint">{t('myfish.diaryEmpty')}</p>
      : <ul className="dt-list">{data.view.entries.map(entry => <li key={entry.entry_id} className="dt-row">
          <div className="dt-row-main">
            <div className="dt-row-title">{entry.text}</div>
            <div className="dt-row-meta"><span>{entry.layer}</span><span>{entry.uncertainty}</span><span>{when(entry.event_start, t('lang'))}</span>
              {entry.removed && <Tag tone="warning">{t('myfish.removed')}</Tag>}<span>{entry.entry_id}</span></div>
          </div>
        </li>)}</ul>}
    <p className="dt-hint">{t('myfish.diaryQuota', { appended: data.view.quota.appended, daily: data.view.limits.daily })}</p>
  </Card>
}

function SamplesCard({ data, onChanged }: { data: SamplesAdminView; onChanged: () => Promise<unknown> }) {
  const { t, call } = usePanel()
  const approve = useAction((id: string, quote: string, revision: string) => call('POST myfish/samples/:id/approve', {
    id,
    body: { command_id: `web-${crypto.randomUUID()}`, quote_sha256: quote, review_revision: revision },
  }), { reload: onChanged })
  const revoke = useAction((id: string, revision: string) => call('POST myfish/samples/:id/revoke', {
    id,
    body: { command_id: `web-${crypto.randomUUID()}`, expected_revision: revision },
  }), { reload: onChanged })
  return <Card title={t('myfish.samplesTitle')} hint={t('myfish.samplesHint')}>
    {data.items.length === 0
      ? <p className="dt-hint">{t('myfish.samplesEmpty')}</p>
      : <ul className="dt-list">{data.items.map(sample => <li key={sample.sample_id} className="dt-row">
          <div className="dt-row-main">
            <div className="dt-row-title">{sample.text}</div>
            <div className="dt-row-meta"><span>{sample.review}</span><span>{sample.audience}</span><span>{sample.review_revision}</span>
              <span>{when(sample.created_at, t('lang'))}</span></div>
            <div className="dt-row-buttons">
              {sample.review === 'pending' && <Button size="sm" variant="outline" disabled={approve.busy}
                onClick={() => { void approve.run(sample.sample_id, sample.quote_sha256, sample.review_revision) }}>{t('myfish.approve')}</Button>}
              {(sample.review === 'pending' || sample.review === 'approved') && <Button size="sm" variant="ghost" disabled={revoke.busy}
                onClick={() => { void revoke.run(sample.sample_id, sample.review_revision) }}>{t('myfish.revoke')}</Button>}
            </div>
          </div>
        </li>)}</ul>}
    <p className="dt-hint">{t('myfish.samplesCounts', { pending: data.summary.pending, approved: data.summary.approved, revoked: data.summary.revoked })}</p>
  </Card>
}

function ForgetCard({ data }: { data: ForgetProgressView }) {
  const { t } = usePanel()
  return <Card title={t('myfish.forget')} hint={t('myfish.forgetHint')}>
    <dl className="dt-values">
      <div style={{ display: 'contents' }}><dt>{t('myfish.forgetPersona')}</dt><dd>{data.persona_revoked_sources}</dd></div>
      <div style={{ display: 'contents' }}><dt>{t('myfish.forgetDiary')}</dt><dd>{data.diary_removed_entries}</dd></div>
      <div style={{ display: 'contents' }}><dt>{t('myfish.forgetSamples')}</dt><dd>{data.expression_revoked_samples}</dd></div>
    </dl>
  </Card>
}

function EnvironmentCard({ data }: { data: EnvironmentRuleView }) {
  const { t } = usePanel()
  return <Card title={t('myfish.environment')} hint={t('myfish.environmentHint')}>
    <dl className="dt-values">
      <div style={{ display: 'contents' }}><dt>{t('myfish.environmentState')}</dt><dd>{data.state}</dd></div>
      <div style={{ display: 'contents' }}><dt>{t('myfish.environmentRoot')}</dt><dd>{data.root_id ?? t('empty')}</dd></div>
      <div style={{ display: 'contents' }}><dt>{t('myfish.environmentSubscription')}</dt><dd>{data.subscription_id ?? t('empty')}</dd></div>
      <div style={{ display: 'contents' }}><dt>{t('myfish.environmentRule')}</dt><dd>{data.rule_id ?? t('empty')}</dd></div>
      <div style={{ display: 'contents' }}><dt>{t('myfish.environmentEvents')}</dt><dd>{data.events_seen}{data.last_event_at ? ` · ${when(data.last_event_at, t('lang'))}` : ''}</dd></div>
    </dl>
    <p className="dt-hint">{data.detail}</p>
  </Card>
}

export function MyFishPage() {
  const { t, call } = usePanel()
  const [diaryLimit, setDiaryLimit] = useState(50)
  const profile = usePoll(() => call('GET myfish/profile'), [call])
  const profilePage = profile.data
  const { data, error, reload } = usePoll<PageData>(async () => {
    const [status, persona, samples, diary, forget, environment] = await Promise.all([
      call('GET myfish/status'),
      call('GET myfish/persona'),
      call('GET myfish/samples', { query: { limit: 50 } }),
      call('GET myfish/diary', { query: { audience: 'owner_private', limit: diaryLimit } }),
      call('GET myfish/forget-progress'),
      call('GET myfish/environment-rule'),
    ])
    return { status, persona, samples, diary, forget, environment } as PageData
  }, [call, diaryLimit])
  if (error) return <p className="dt-error" role="alert">{errorText(error)}</p>
  if (!data) return <p className="dt-hint">{t('loading')}</p>
  return <div className="dt-form">
    <p className="dt-hint">{t('profile.intro')}</p>
    {profile.error ? <LoadState error={profile.error} loading={false} /> : profilePage ? <>
      {profilePage.profile.status !== 'completed' && <WizardCard page={profilePage} />}
      <ProfileSummary page={profilePage} />
      <ProfileEditor page={profilePage} onChanged={profile.reload} />
    </> : <p className="dt-hint">{t('loading')}</p>}
    <StatusCard data={data.status} />
    <PersonaCard data={data.persona} />
    <DiaryCard data={data.diary} />
    {data.diary.view.entries.length >= diaryLimit && diaryLimit < 100 && <div className="dt-row-buttons">
      <Button size="sm" variant="outline" onClick={() => setDiaryLimit(Math.min(100, diaryLimit + 50))}>{t('myfish.loadMore')}</Button>
    </div>}
    <SamplesCard data={data.samples} onChanged={reload} />
    <ForgetCard data={data.forget} />
    <EnvironmentCard data={data.environment} />
  </div>
}
