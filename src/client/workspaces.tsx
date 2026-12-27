/** Workspace ledger view: active/archived progress cards and the `.trash` recycle bin with second-confirm purge. */
import { usePoll, type ConsoleWorkspaceItemView, type ConsoleWorkspaceTrashItemView } from './api.ts'
import { Button, Tag, type TagTone } from './controls.tsx'
import type { DshSuperagentKey } from './locales.ts'
import { useAction, usePanel } from './provider.tsx'
import { when } from './text.ts'
import { ConfirmButton, Hint, LoadState, Section } from './widgets.tsx'

const KIND_TONE: Readonly<Record<ConsoleWorkspaceItemView['kind'], TagTone>> = {
  default_general: 'neutral',
  managed: 'info',
  external: 'outline',
}

/** `general` and external mounts never expose archive/restore controls; only managed workspaces do. */
export function workspaceMutable(item: { readonly kind: ConsoleWorkspaceItemView['kind']; readonly slug: string }): boolean {
  return item.kind === 'managed' && item.slug !== 'general'
}

/** A recycle-bin entry is purgeable only from the `.trash` group and never for the `general` workspace. */
export function workspacePurgeable(entry: ConsoleWorkspaceTrashItemView): boolean {
  return entry.entryId.trim() !== '' && entry.slug !== 'general'
}

function WorkspaceCard({ item, onChanged }: { item: ConsoleWorkspaceItemView; onChanged: () => Promise<unknown> }) {
  const { t, call, notify, navigate } = usePanel()
  const archive = useAction(async () => {
    const result = await call('POST console/workspaces/:slug/archive', { slug: item.slug })
    if (!result.ok) { notify(t('workspaces.mutationFailed', { code: result.code })); return }
    notify(t('workspaces.archivedDone'))
  }, { reload: onChanged })
  const restore = useAction(async () => {
    const result = await call('POST console/workspaces/:slug/restore', { slug: item.slug })
    if (!result.ok) { notify(t('workspaces.mutationFailed', { code: result.code })); return }
    notify(t('workspaces.restoredDone'))
  }, { reload: onChanged })
  const mutable = workspaceMutable(item)
  return <li className="dt-row" data-slug={item.slug} data-kind={item.kind}>
    <div className="dt-row-main">
      <div className="dt-row-title">
        <span>{item.title || item.slug}</span>
        <Tag tone={KIND_TONE[item.kind]}>{t(`workspaces.kind.${item.kind}` as DshSuperagentKey)}</Tag>
      </div>
      <div className="dt-row-meta">
        <span>{t('workspaces.stage')}：{item.stage || t('empty')}</span>
        <span>{t('workspaces.updatedAt')}：{when(item.updatedAt, t('lang'))}</span>
      </div>
      <dl className="dt-values">
        <div style={{ display: 'contents' }}><dt>{t('workspaces.summary')}</dt>
          <dd>{item.summary || t('workspaces.noProgress')}</dd></div>
        <div style={{ display: 'contents' }}><dt>{t('workspaces.nextStep')}</dt><dd>{item.nextStep || t('empty')}</dd></div>
      </dl>
      {item.recentTicketIds.length > 0 && <div className="dt-row-meta">
        <span>{t('workspaces.tickets')}</span>
        {item.recentTicketIds.map(id => <button key={id} type="button" className="dt-textlink"
          onClick={() => navigate({ page: 'orchestration', id, query: { tab: 'execution' } })}>{id}</button>)}
      </div>}
      {mutable && <div className="dt-row-buttons">
        {item.status === 'archived'
          ? <Button variant="outline" size="sm" disabled={restore.busy}
            onClick={() => { void restore.run() }}>{t('workspaces.restore')}</Button>
          : <Button variant="outline" size="sm" disabled={archive.busy}
            onClick={() => { void archive.run() }}>{t('workspaces.archive')}</Button>}
      </div>}
    </div>
  </li>
}

function TrashCard({ entry, onChanged }: { entry: ConsoleWorkspaceTrashItemView; onChanged: () => Promise<unknown> }) {
  const { t, call, notify } = usePanel()
  const purge = async () => {
    const result = await call('DELETE console/workspaces/trash/:entryId',
      { entryId: entry.entryId, body: { confirm: true } })
    if (!result.ok) { notify(t('workspaces.purgeFailed', { code: result.code })); return }
    notify(t('workspaces.purgeDone', { title: entry.title || entry.slug }))
    await onChanged()
  }
  return <li className="dt-row" data-trash-entry={entry.entryId} data-slug={entry.slug}>
    <div className="dt-row-main">
      <div className="dt-row-title"><span>{entry.title || entry.slug}</span></div>
      <div className="dt-row-meta">
        <span>{entry.slug}</span>
        <span>{when(entry.updatedAt, t('lang'))}</span>
      </div>
      {workspacePurgeable(entry) && <div className="dt-row-buttons">
        <ConfirmButton variant="outline" icon="trash" label={t('workspaces.purge')} title={t('workspaces.purge')}
          message={t('workspaces.purgeConfirm', { title: entry.title || entry.slug })} onConfirm={purge} />
      </div>}
    </div>
  </li>
}

export function WorkspacesPage() {
  const { t, call } = usePanel()
  const { data, error, reload } = usePoll(() => call('GET console/workspaces'), [call])
  if (!data) return <LoadState error={error} loading={error === undefined} />
  return <div className="dt-form">
    {error && <p className="dt-error" role="status">{error.message}</p>}
    <p className="dt-hint">{t('workspaces.intro')}</p>
    <Section title={t('workspaces.active')} count={data.active.length}>
      {data.active.length
        ? <ul className="dt-list dt-cards">{data.active.map(item => <WorkspaceCard key={item.slug} item={item}
          onChanged={reload} />)}</ul>
        : <Hint>{t('workspaces.empty')}</Hint>}
    </Section>
    <Section title={t('workspaces.archived')} count={data.archived.length}>
      {data.archived.length
        ? <ul className="dt-list dt-cards">{data.archived.map(item => <WorkspaceCard key={item.slug} item={item}
          onChanged={reload} />)}</ul>
        : <Hint>{t('workspaces.empty')}</Hint>}
    </Section>
    <Section title={t('workspaces.trash')} count={data.trash.length}>
      <p className="dt-hint">{t('workspaces.trashHint')}</p>
      {data.trash.length
        ? <ul className="dt-list dt-cards">{data.trash.map(entry => <TrashCard key={entry.entryId} entry={entry}
          onChanged={reload} />)}</ul>
        : <Hint>{t('workspaces.trashEmpty')}</Hint>}
    </Section>
    <Hint>{t('overview.generatedAt', { time: when(data.generatedAt, t('lang')) })}</Hint>
  </div>
}
