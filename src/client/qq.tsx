/** QQ channel page: bridge/NapCat health, QR login, and the non-secret high-frequency settings. */
import { useEffect, useState } from 'react'
import type { ConsoleNapcatReloginView, ConsoleQqInstalledView, ConsoleQqView } from './api.ts'
import { usePoll } from './api.ts'
import { Button, Icon, Input, Switch, Tag } from './controls.tsx'
import { usePanel } from './provider.tsx'
import { errorText, when } from './text.ts'
import { Hint, LoadState, Section } from './widgets.tsx'

const SECRET_WORDS = ['apikey', 'accesstoken', 'routerauthtoken', 'hostcapability', 'transporttoken', 'napcattoken', 'webuitoken',
  'secret', 'password', 'passwd', 'authorization', 'cookie', 'credential'] as const

/** Whether a config key names a credential; the console must never render or submit one. */
export function isCredentialKey(key: string): boolean {
  const normalized = key.replace(/[^a-z0-9]/giu, '').toLowerCase()
  return normalized === 'token' || normalized.endsWith('token') || SECRET_WORDS.some(word => normalized === word || normalized.endsWith(word))
}

/** Drop credential-named rows before rendering or building a settings patch. */
export function publicEntries(record: Readonly<Record<string, unknown>>): [string, unknown][] {
  return Object.entries(record).filter(([key, value]) => value !== null && value !== undefined && !isCredentialKey(key))
}

/** Narrow a QQ API response to the installed view; `{installed:false}` renders the degraded page. */
export function qqInstalled(view: ConsoleQqView): view is ConsoleQqInstalledView {
  return view.installed
}

function editText(value: unknown): string {
  if (Array.isArray(value)) return value.map(item => String(item)).join(', ')
  return value === null || value === undefined ? '' : String(value)
}

/** Build the editable text drafts for the safe QQ settings snapshot. */
export function qqDraft(record: Readonly<Record<string, unknown>>): Record<string, string> {
  return Object.fromEntries(publicEntries(record).map(([key, value]) => [key, editText(value)]))
}

/** Convert edited drafts back to typed entries, using the snapshot's original type for each key. */
export function qqEntriesFromDraft(access: Readonly<Record<string, unknown>>, switches: Readonly<Record<string, unknown>>,
  draft: Readonly<Record<string, string>>): { key: string; value: unknown }[] {
  const entries = new Map<string, unknown>()
  for (const [key, original] of [...publicEntries(access), ...publicEntries(switches)]) {
    const text = draft[key]
    if (text === undefined) continue
    if (typeof original === 'boolean') entries.set(key, text === 'true')
    else if (typeof original === 'number') {
      const number = Number(text)
      if (Number.isFinite(number)) entries.set(key, number)
    } else if (Array.isArray(original)) entries.set(key, text.split(/[,\n]/u).map(item => item.trim()).filter(Boolean))
    else entries.set(key, text)
  }
  return [...entries].map(([key, value]) => ({ key, value }))
}

function seconds(value: number): string {
  if (value < 60) return `${value}s`
  const minutes = Math.floor(value / 60)
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

function Stat({ label, value }: { label: string; value: string | number }) {
  return <span className="dt-stat"><span className="dt-stat-label">{label}</span><span className="dt-stat-value">{value}</span></span>
}

function Degraded({ title, hint }: { title: string; hint: string }) {
  const { t } = usePanel()
  return <section className="dt-card" aria-label={title}>
    <div className="dt-card-head"><div className="dt-row-main"><div className="dt-row-title"><span className="dt-card-title">{title}</span></div></div>
      <Tag tone="neutral">{t('console.state.not_installed')}</Tag></div>
    <p className="dt-hint">{hint}</p>
  </section>
}

function QqQrCard() {
  const { t, call, notify } = usePanel()
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<ConsoleNapcatReloginView>()
  const { data, error } = usePoll(() => call('GET console/qq/napcat/qr'), [call], 5000)
  const relogin = async () => {
    setBusy(true)
    try {
      const value = await call('POST console/qq/napcat/relogin')
      if (value.installed) { setResult(value); notify(t('qq.reloginStarted')) } else notify(t('qq.degradedHint'))
    } catch (failure) { notify(errorText(failure)) } finally { setBusy(false) }
  }
  if (!data) return <Section title={t('qq.qr')}><LoadState error={error} loading /></Section>
  if (!data.installed) return <Section title={t('qq.qr')}><Hint>{t('qq.degradedHint')}</Hint></Section>
  return <Section title={t('qq.qr')} hint={t('qq.qrHint')}>
    {data.ok && data.fresh && data.dataUrl
      ? <img src={data.dataUrl} alt={t('qq.qrAlt')} width={180} height={180} style={{ background: '#fff', padding: 8, borderRadius: 12 }} />
      : <Hint>{data.reason ?? t('qq.qrUnavailable')}</Hint>}
    <div className="dt-row-buttons">
      <Button variant="outline" size="sm" icon={<Icon name="refresh" size={14} />} disabled={busy}
        onClick={() => { void relogin() }}>{t('qq.relogin')}</Button>
      {data.ok && <Tag tone={data.fresh ? 'success' : 'warning'}>{data.fresh
        ? t('qq.qrFresh', { age: seconds(Math.max(0, data.ageSeconds)) }) : t('qq.qrStale')}</Tag>}
    </div>
    {result && result.installed && <Hint>{t('qq.reloginResult', { action: result.action || t('empty'), pid: String(result.pid) })}</Hint>}
  </Section>
}

function QqSettingsCard({ view, onChanged }: { view: ConsoleQqInstalledView; onChanged: () => Promise<unknown> }) {
  const { t, call, notify } = usePanel()
  const [draft, setDraft] = useState(() => ({ ...qqDraft(view.access), ...qqDraft(view.switches) }))
  const [busy, setBusy] = useState(false)
  useEffect(() => { setDraft({ ...qqDraft(view.access), ...qqDraft(view.switches) }) }, [view.access, view.switches])
  const accessRows = publicEntries(view.access)
  const switchRows = publicEntries(view.switches)
  const row = (key: string, value: unknown) => <div className="dt-field" key={key}>
    <span className="dt-field-head"><span className="dt-mono">{key}</span></span>
    {typeof value === 'boolean'
      ? <Switch checked={draft[key] === 'true'} label={key} onChange={next => setDraft(current => ({ ...current, [key]: String(next) }))} />
      : <Input type={typeof value === 'number' ? 'number' : 'text'} value={draft[key] ?? ''} aria-label={key}
          onChange={event => setDraft(current => ({ ...current, [key]: event.target.value }))} />}
  </div>
  const save = async () => {
    setBusy(true)
    try {
      const result = await call('PUT console/qq/settings', { body: { entries: qqEntriesFromDraft(view.access, view.switches, draft) } })
      if (!result.installed) { notify(t('qq.degradedHint')); return }
      if (!result.ok) { notify(result.reason ?? t('qq.saveFailed')); return }
      notify(t('qq.saved', { count: result.count }))
      await onChanged()
    } catch (failure) { notify(errorText(failure)) } finally { setBusy(false) }
  }
  return <Section title={t('qq.settings')} hint={t('qq.settingsHint')}>
    {!accessRows.length && !switchRows.length && <Hint>{t('qq.noEditable')}</Hint>}
    {accessRows.length > 0 && <div className="dt-form">
      <h3 className="dt-section-title">{t('qq.access')}</h3>
      {accessRows.map(([key, value]) => row(key, value))}
    </div>}
    {switchRows.length > 0 && <div className="dt-form">
      <h3 className="dt-section-title">{t('qq.switches')}</h3>
      {switchRows.map(([key, value]) => row(key, value))}
    </div>}
    <div className="dt-row-buttons">
      <Button variant="primary" size="sm" disabled={busy} onClick={() => { void save() }}>{t('qq.save')}</Button>
      <span className="dt-hint">{t('qq.secretHidden')}</span>
    </div>
  </Section>
}

export function QqPage() {
  const { t, call } = usePanel()
  const { data, error, reload } = usePoll(() => call('GET console/qq'), [call])
  if (!data) return <LoadState error={error} loading />
  if (!data.installed) return <div className="dt-form"><Degraded title={t('qq.title')} hint={t('qq.degradedHint')} /></div>
  const view = data as ConsoleQqInstalledView
  const inbound = view.connection.lastInboundAt === null ? t('empty') : when(new Date(view.connection.lastInboundAt).toISOString(), t('lang'))
  return <div className="dt-form">
    {error && <p className="dt-error" role="status">{error.message}</p>}
    <p className="dt-hint">{t('qq.intro')}</p>
    {!view.ok && <p className="dt-error">{view.reason ?? t('qq.unhealthy')}</p>}
    <Section title={t('qq.connection')} count={view.connection.connected ? t('qq.online') : t('qq.offline')}>
      <div className="dt-stats">
        <Stat label={t('qq.botOnline')} value={view.connection.botOnline ? t('yes') : t('no')} />
        <Stat label={t('qq.botAccount')} value={view.account.botQq || t('empty')} />
        <Stat label={t('qq.lastInbound')} value={inbound} />
        <Stat label={t('qq.uptime')} value={seconds(view.connection.uptimeSeconds)} />
      </div>
      {view.connection.topReason && <Hint>{t('qq.topReason')}: {view.connection.topReason}</Hint>}
      <div className="dt-row-meta"><span>{t('qq.napcat')}</span><Tag tone={view.napcat.running ? 'success' : 'warning'}>{view.napcat.running
        ? t('qq.napcatRunning') : t('qq.napcatStopped')}</Tag>{view.napcat.port !== null && <span>{t('qq.napcatPort', {
          port: String(view.napcat.port) })}</span>}</div>
    </Section>
    <QqQrCard />
    <QqSettingsCard view={view} onChanged={reload} />
    {view.patch.exists && <Hint>{t('qq.patch', { reason: view.patch.reason })}</Hint>}
  </div>
}
