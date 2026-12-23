/** Memory page: OpenViking health, queue state, redacted effective config and manual maintenance actions. */
import { useState } from 'react'
import type { ConsoleMemoryDrainView, ConsoleMemoryHealthView, ConsoleMemoryInstalledView, ConsoleMemoryView } from './api.ts'
import { usePoll } from './api.ts'
import { Button, Icon, Tag } from './controls.tsx'
import { usePanel } from './provider.tsx'
import { isCredentialKey } from './qq.tsx'
import { errorText, when } from './text.ts'
import { Hint, KeyValues, LoadState, Section } from './widgets.tsx'
import type { DshSuperagentKey } from './locales.ts'

export interface MemoryConfigRow {
  knob: string
  value: string
  source: string
  overridden: readonly string[]
  conflict: boolean
}

/** Narrow a memory API response to the installed view; `{installed:false}` renders the degraded page. */
export function memoryInstalled(view: ConsoleMemoryView): view is ConsoleMemoryInstalledView {
  return view.installed
}

function valueText(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value)
  try { return JSON.stringify(value) ?? String(value) } catch { return String(value) }
}

/** Flatten the server's redacted effective config and join each knob with its provenance row. */
export function memoryConfigRows(view: ConsoleMemoryInstalledView): MemoryConfigRow[] {
  const sources = new Map(view.configSources.map(item => [item.knob, item]))
  return Object.entries(view.effectiveConfig).filter(([knob]) => !isCredentialKey(knob)).map(([knob, raw]) => {
    const record = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined
    const source = sources.get(knob)
    const value = record !== undefined && 'value' in record ? record.value : raw
    return {
      knob,
      value: valueText(value),
      source: (source?.source ?? valueText(record?.source)) || 'unknown',
      overridden: source?.overridden ?? [],
      conflict: source?.conflict ?? false,
    }
  })
}

function Degraded() {
  const { t } = usePanel()
  return <section className="dt-card" aria-label={t('memory.title')}>
    <div className="dt-card-head"><div className="dt-row-main"><div className="dt-row-title"><span className="dt-card-title">{t('memory.title')}</span></div></div>
      <Tag tone="neutral">{t('console.state.not_installed')}</Tag></div>
    <p className="dt-hint">{t('memory.degradedHint')}</p>
  </section>
}

export function MemoryPage() {
  const { t, call, notify } = usePanel()
  const { data, error, reload } = usePoll(() => call('GET console/memory'), [call])
  const [busy, setBusy] = useState(false)
  const [health, setHealth] = useState<ConsoleMemoryHealthView | { installed: false }>()
  const [drained, setDrained] = useState<ConsoleMemoryDrainView | { installed: false }>()
  if (!data) return <LoadState error={error} loading />
  if (!data.installed) return <div className="dt-form"><Degraded /></div>
  const view = data as ConsoleMemoryInstalledView
  const rows = memoryConfigRows(view)
  const healthCheck = async () => {
    setBusy(true)
    try {
      const result = await call('POST console/memory/health-check')
      setHealth(result)
      if (result.installed) notify(t('memory.healthResult', { status: result.status }))
      await reload()
    } catch (failure) { notify(errorText(failure)) } finally { setBusy(false) }
  }
  const drain = async () => {
    setBusy(true)
    try {
      const result = await call('POST console/memory/drain')
      setDrained(result)
      if (result.installed) notify(t('memory.drained', { replayed: result.replayed, failed: result.failed }))
      await reload()
    } catch (failure) { notify(errorText(failure)) } finally { setBusy(false) }
  }
  return <div className="dt-form">
    {error && <p className="dt-error" role="status">{error.message}</p>}
    <p className="dt-hint">{t('memory.intro')}</p>
    <Section title={t('memory.health')} count={view.connected ? t('qq.online') : t('qq.offline')}>
      <KeyValues rows={[
        [t('memory.connected'), <Tag tone={view.connected ? 'success' : 'warning'}>{view.connected ? t('yes') : t('no')}</Tag>],
        [t('memory.drainHealth'), <Tag tone={view.drainHealth === 'ok' ? 'success' : view.drainHealth === 'down' ? 'danger' : 'neutral'}>
          {t(`memory.drain.${view.drainHealth}` as DshSuperagentKey)}</Tag>],
        [t('memory.mode'), view.mode],
        [t('memory.strict'), view.strictEnabled ? t('yes') : t('no')],
        [t('memory.endpoint'), view.endpoint || t('empty')],
        [t('memory.lastCommit'), view.lastCommitAt ? when(view.lastCommitAt, t('lang')) : t('empty')],
      ]} />
      <div className="dt-stats">
        <span className="dt-stat"><span className="dt-stat-label">{t('memory.sessionsTotal')}</span><span className="dt-stat-value">{view.activeSessions.total}</span></span>
        <span className="dt-stat"><span className="dt-stat-label">{t('memory.sessionsReady')}</span><span className="dt-stat-value">{view.activeSessions.ready}</span></span>
        <span className="dt-stat"><span className="dt-stat-label">{t('memory.pendingWrites')}</span><span className="dt-stat-value">{view.activeSessions.pendingWrites}</span></span>
        <span className="dt-stat"><span className="dt-stat-label">{t('memory.sessionsDisabled')}</span><span className="dt-stat-value">{view.activeSessions.disabled}</span></span>
        <span className="dt-stat"><span className="dt-stat-label">{t('memory.pendingQueue')}</span><span className="dt-stat-value">{view.pendingQueueCount}</span></span>
        <span className="dt-stat"><span className="dt-stat-label">{t('memory.held')}</span><span className="dt-stat-value">{view.heldCount}</span></span>
      </div>
      <div className="dt-row-buttons">
        <Button variant="outline" size="sm" icon={<Icon name="refresh" size={14} />} disabled={busy}
          onClick={() => { void healthCheck() }}>{t('memory.healthCheck')}</Button>
        <Button variant="outline" size="sm" icon={<Icon name="play" size={14} />} disabled={busy}
          onClick={() => { void drain() }}>{t('memory.drain')}</Button>
      </div>
      {health && health.installed && <Hint>{t('memory.healthResult', { status: health.status })}</Hint>}
      {drained && drained.installed && <Hint>{t('memory.drained', { replayed: drained.replayed, failed: drained.failed })}</Hint>}
    </Section>
    <Section title={t('memory.config')} hint={t('memory.configHint')} count={rows.length}>
      {rows.length === 0 ? <Hint>{t('memory.noConfig')}</Hint> : <div className="dt-list">
        {rows.map(row => <div key={row.knob} className="dt-row"><div className="dt-row-main">
          <div className="dt-row-title dt-mono">{row.knob}</div>
          <div className="dt-row-meta"><span>{row.value}</span><Tag tone={row.conflict ? 'warning' : 'outline'}>{row.source}</Tag>
            {row.overridden.length > 0 && <span>{t('memory.overridden')}: {row.overridden.join(', ')}</span>}</div>
        </div></div>)}
      </div>}
    </Section>
    {view.overrideConflicts.length > 0 && <Section title={t('memory.conflicts')}>
      {view.overrideConflicts.map((item, index) => <p key={index} className="dt-hint dt-mono">{valueText(item)}</p>)}
    </Section>}
  </div>
}
