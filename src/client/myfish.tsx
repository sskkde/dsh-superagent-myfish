/** R5 §7.1: the MyFish owner page — bounded, audience-checked state only; no memory bodies, no file downloads. */
import { useState, type ReactNode } from 'react'
import type { DiaryPage, EnvironmentRuleView, PersonaPage, StatusPage } from '../app/views/myfish.ts'
import type { ForgetProgressView, SamplesAdminView } from 'dsh-my-fish'
import { Button, Tag } from './controls.tsx'
import { usePoll } from './api.ts'
import { useAction, usePanel } from './provider.tsx'
import { errorText, when } from './text.ts'

interface PageData {
  status: StatusPage
  persona: PersonaPage
  samples: SamplesAdminView
  diary: DiaryPage
  forget: ForgetProgressView
  environment: EnvironmentRuleView
}

function Card({ title, hint, children }: { title: string; hint?: string; children: ReactNode }) {
  return <section className="dt-card">
    <div className="dt-card-head"><div className="dt-row-main"><div className="dt-row-title"><span className="dt-card-title">{title}</span></div></div></div>
    {hint && <p className="dt-hint">{hint}</p>}
    {children}
  </section>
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
    <p className="dt-hint">{t('myfish.intro')}</p>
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
