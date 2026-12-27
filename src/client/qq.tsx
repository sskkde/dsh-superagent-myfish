/** QQ channel page: bridge/NapCat health, QR login, and the non-secret high-frequency settings. */
import { useEffect, useState } from 'react'
import type { ConsoleNapcatReloginView, ConsoleQqFileCapability, ConsoleQqFileCapabilityProbeView, ConsoleQqInstalledView,
  ConsoleQqView } from './api.ts'
import { usePoll } from './api.ts'
import { Button, Icon, Input, Switch, Tag } from './controls.tsx'
import type { DshSuperagentKey } from './locales.ts'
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

export type QqFieldKind = 'boolean' | 'number' | 'times' | 'list' | 'patterns' | 'text'

/**
 * Read row kinds from `view.groups` so drafts can restore the exact wire types (`list` → number[],
 * `times`/`patterns` → string[]). A `switchNumber` row contributes both its boolean switch and its numeric sub-key.
 */
export function qqFieldTypes(groups: readonly unknown[]): ReadonlyMap<string, QqFieldKind> {
  const types = new Map<string, QqFieldKind>()
  const addRow = (row: unknown) => {
    if (typeof row !== 'object' || row === null || Array.isArray(row)) return
    const record = row as Record<string, unknown>
    const key = typeof record.key === 'string' ? record.key : ''
    if (!key) return
    const type = typeof record.type === 'string' ? record.type : ''
    if (type === 'switchNumber') {
      types.set(key, 'boolean')
      const number = record.number
      if (typeof number === 'object' && number !== null && !Array.isArray(number)) {
        const numberKey = (number as Record<string, unknown>).key
        if (typeof numberKey === 'string' && numberKey) types.set(numberKey, 'number')
      }
    } else if (type === 'boolean' || type === 'number' || type === 'times' || type === 'list' || type === 'patterns') {
      types.set(key, type)
    }
  }
  for (const group of groups) {
    if (typeof group !== 'object' || group === null || Array.isArray(group)) continue
    const record = group as Record<string, unknown>
    // Accept both the real `groups[].rows[]` shape and a flat row list (some T05 fixture builders expose rows directly).
    if (typeof record.key === 'string') { addRow(record); continue }
    const rows = record.rows
    if (!Array.isArray(rows)) continue
    for (const row of rows) addRow(row)
  }
  return types
}

export interface QqDraftError {
  readonly key: string
  readonly code: DshSuperagentKey
}

export interface QqDraftPatch {
  readonly entries: { key: string; value: unknown }[]
  readonly errors: readonly QqDraftError[]
}

/** Split an array field on commas/newlines; regex patterns keep their commas and split on newlines only. */
function arrayText(text: string, kind: QqFieldKind): string[] {
  return (kind === 'patterns' ? text.split('\n') : text.split(/[,\n]/u)).map(item => item.trim()).filter(Boolean)
}

/**
 * Build a validated diff patch from the editable drafts against the server snapshot.
 *
 * Only changed keys are returned: a real T03 snapshot carries 43 keys while the HTTP schema allows 40 per write.
 * Array element types are restored from `view.groups` (`list` → positive-integer number[], `times` → string[]).
 */
export function qqPatchFromDraft(access: Readonly<Record<string, unknown>>, switches: Readonly<Record<string, unknown>>,
  draft: Readonly<Record<string, string>>, groups: readonly unknown[] = []): QqDraftPatch {
  const fieldTypes = qqFieldTypes(groups)
  const entries: { key: string; value: unknown }[] = []
  const errors: QqDraftError[] = []
  for (const [key, original] of [...publicEntries(access), ...publicEntries(switches)]) {
    const text = draft[key]
    if (text === undefined) continue
    const kind: QqFieldKind = fieldTypes.get(key) ?? (typeof original === 'boolean' ? 'boolean' : typeof original === 'number' ? 'number'
      : Array.isArray(original) ? (original.every(item => typeof item === 'number') ? 'list' : 'times') : 'text')
    let value: unknown
    switch (kind) {
      case 'boolean':
        value = text === 'true'
        break
      case 'number': {
        const number = Number(text.trim())
        if (text.trim() === '' || !Number.isFinite(number) || !Number.isInteger(number)) {
          errors.push({ key, code: 'qq.invalidNumber' })
          continue
        }
        value = number
        break
      }
      case 'list': {
        const numbers = arrayText(text, kind).map(item => /^\d+$/u.test(item) ? Number(item) : Number.NaN)
        if (numbers.some(item => !Number.isSafeInteger(item) || item <= 0)) {
          errors.push({ key, code: 'qq.invalidPositiveInteger' })
          continue
        }
        value = numbers
        break
      }
      case 'times':
      case 'patterns':
        value = arrayText(text, kind)
        break
      default:
        value = text
    }
    if (JSON.stringify(value) !== JSON.stringify(original)) entries.push({ key, value })
  }
  return { entries, errors }
}

/** Changed entries only; invalid fields are omitted. Use `qqPatchFromDraft` when validation errors must be shown. */
export function qqEntriesFromDraft(access: Readonly<Record<string, unknown>>, switches: Readonly<Record<string, unknown>>,
  draft: Readonly<Record<string, string>>, groups: readonly unknown[] = []): { key: string; value: unknown }[] {
  return qqPatchFromDraft(access, switches, draft, groups).entries
}

/** Keep unsaved edits when a poll delivers a new server snapshot; a dirty draft must never be overwritten. */
export function qqSyncDraft(current: Readonly<Record<string, string>>, server: Readonly<Record<string, string>>,
  dirty: boolean): Record<string, string> {
  return dirty ? { ...current } : { ...server }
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

/** Format a byte limit for the file capability card; falls back to the raw number when unknown. */
export function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined) return ''
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(bytes % (1024 * 1024) === 0 ? 0 : 1)} MiB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KiB`
  return `${bytes} B`
}

/** Normalize the redacted capability status: keep only known transfer modes and numeric limits (never a secret or path). */
export function qqFileCapabilityView(value: ConsoleQqFileCapability | undefined): ConsoleQqFileCapability {
  const modes = (value?.verifiedModes ?? []).filter(mode => mode === 'inline_base64' || mode === 'local_path')
  return { enabled: value?.enabled === true, verifiedModes: modes, ...(value?.maxInlineBytes === undefined ? {} : { maxInlineBytes: value.maxInlineBytes }),
    ...(value?.maxFileBytes === undefined ? {} : { maxFileBytes: value.maxFileBytes }),
    ...(value?.verifiedAt === undefined ? {} : { verifiedAt: value.verifiedAt }) }
}

/** Whether a probe result reports at least one usable private-file transfer mode (inline_base64 or local_path). */
export function qqFileProbeUsable(probe: ConsoleQqFileCapabilityProbeView | undefined): boolean {
  return probe?.ok === true && probe.enabled === true
    && probe.modes.some(mode => mode === 'inline_base64' || mode === 'local_path')
}

/**
 * #48 D9: QQ private file upload capability card (owner private chat only, default off).
 * Shows the redacted status, a probe button, verified transfer modes and byte limits, and an enable/disable toggle.
 */
export function QqFileCapabilityCard({ capability, onChanged }: {
  capability: ConsoleQqFileCapability | undefined; onChanged: () => Promise<unknown>
}) {
  const { t, call, notify } = usePanel()
  const [busy, setBusy] = useState(false)
  const [probe, setProbe] = useState<ConsoleQqFileCapabilityProbeView>()
  const status = qqFileCapabilityView(capability)
  const probeNow = async () => {
    setBusy(true)
    try {
      const result = await call('POST console/qq/file-capability/probe')
      setProbe(result)
      if (result.ok) notify(t('qq.fileProbeOk'))
      else notify(t('qq.fileProbeFailed', { code: result.code ?? 'unknown' }))
      await onChanged()
    } catch (failure) { notify(errorText(failure)) } finally { setBusy(false) }
  }
  const toggle = async (enabled: boolean) => {
    setBusy(true)
    try {
      const result = await call('PUT console/qq/file-capability', { body: { enabled } })
      const done = enabled ? result.enabled === true : result.enabled !== true
      if (done) notify(t(result.enabled ? 'qq.fileEnabledDone' : 'qq.fileDisabledDone'))
      else notify(t('qq.fileProbeFailed', { code: result.warning ?? 'unknown' }))
      await onChanged()
    } catch (failure) { notify(errorText(failure)) } finally { setBusy(false) }
  }
  const modes = status.verifiedModes
  return <Section title={t('qq.fileCapability')} hint={t('qq.fileCapabilityHint')}
    badge={<Tag tone={status.enabled ? 'success' : 'neutral'}>{status.enabled ? t('qq.fileEnabled') : t('qq.fileDisabled')}</Tag>}>
    <div className="dt-row-meta">
      <span>{t('qq.fileModes')}: {modes.length
        ? modes.map(mode => t(`qq.fileMode.${mode}` as DshSuperagentKey)).join(t('listSeparator')) : t('qq.fileNoModes')}</span>
    </div>
    {(status.maxInlineBytes !== undefined || status.maxFileBytes !== undefined) && <div className="dt-row-meta">
      <span>{t('qq.fileLimits')}: {status.maxInlineBytes !== undefined && t('qq.fileMaxInline', { bytes: formatBytes(status.maxInlineBytes) })}
        {status.maxInlineBytes !== undefined && status.maxFileBytes !== undefined ? ' · ' : ''}
        {status.maxFileBytes !== undefined && t('qq.fileMaxFile', { bytes: formatBytes(status.maxFileBytes) })}</span>
    </div>}
    {status.verifiedAt && <Hint>{t('qq.fileVerifiedAt', { at: when(status.verifiedAt, t('lang')) })}</Hint>}
    {probe && <div className="dt-row-meta">
      <span>{t('qq.fileProbeConnected', { value: probe.connected ? t('yes') : t('no') })}</span>
      <span>{t('qq.fileProbeModes', { modes: probe.modes.length
        ? probe.modes.map(mode => t(`qq.fileMode.${mode}` as DshSuperagentKey)).join(t('listSeparator')) : t('qq.fileNoModes') })}</span>
      {(probe.maxInlineBytes !== undefined || probe.maxFileBytes !== undefined) && <span>
        {probe.maxInlineBytes !== undefined && t('qq.fileMaxInline', { bytes: formatBytes(probe.maxInlineBytes) })}
        {probe.maxInlineBytes !== undefined && probe.maxFileBytes !== undefined ? ' · ' : ''}
        {probe.maxFileBytes !== undefined && t('qq.fileMaxFile', { bytes: formatBytes(probe.maxFileBytes) })}</span>}
    </div>}
    <div className="dt-row-buttons">
      <Button variant="outline" size="sm" icon={<Icon name="refresh" size={14} />} disabled={busy}
        onClick={() => { void probeNow() }}>{t('qq.fileProbe')}</Button>
      <Button variant={status.enabled ? 'ghost' : 'primary'} size="sm" disabled={busy}
        onClick={() => { void toggle(!status.enabled) }}>{status.enabled ? t('qq.fileDisable') : t('qq.fileEnable')}</Button>
    </div>
  </Section>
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
  const serverDraft = { ...qqDraft(view.access), ...qqDraft(view.switches) }
  const [draft, setDraft] = useState(serverDraft)
  const [dirty, setDirty] = useState(false)
  const [busy, setBusy] = useState(false)
  const signature = JSON.stringify([view.access, view.switches])
  useEffect(() => {
    const next = { ...qqDraft(view.access), ...qqDraft(view.switches) }
    setDraft(current => qqSyncDraft(current, next, dirty))
    // Polling replaces the response object every 5s; only a real config-content change may touch the draft.
  }, [signature, dirty])
  const fieldTypes = qqFieldTypes(view.groups)
  const patch = qqPatchFromDraft(view.access, view.switches, draft, view.groups)
  const edit = (key: string, value: string) => {
    setDraft(current => ({ ...current, [key]: value }))
    setDirty(true)
  }
  const accessRows = publicEntries(view.access)
  const switchRows = publicEntries(view.switches)
  const row = (key: string, value: unknown) => {
    const kind = fieldTypes.get(key)
    const array = kind === 'list' || kind === 'times' || kind === 'patterns' || Array.isArray(value)
    return <div className="dt-field" key={key}>
      <span className="dt-field-head"><span className="dt-mono">{key}</span></span>
      {typeof value === 'boolean'
        ? <Switch checked={draft[key] === 'true'} label={key} onChange={next => edit(key, String(next))} />
        : array
          ? <span className="dt-input" style={{ height: 'auto', minHeight: 56, alignItems: 'stretch', padding: '4px 8px' }}>
            <textarea aria-label={key} rows={2} value={draft[key] ?? ''} onChange={event => edit(key, event.target.value)}
              style={{ flex: 1, minWidth: 0, border: 'none', outline: 'none', background: 'transparent', resize: 'vertical',
                font: 'inherit', fontSize: 14, lineHeight: '22px', color: 'inherit' }} />
          </span>
          : <Input type={typeof value === 'number' ? 'number' : 'text'} value={draft[key] ?? ''} aria-label={key}
            onChange={event => edit(key, event.target.value)} />}
    </div>
  }
  const save = async () => {
    if (patch.errors.length) {
      const problem = patch.errors[0]!
      notify(t(problem.code, { key: problem.key }))
      return
    }
    if (!patch.entries.length) {
      notify(t('qq.noChanges'))
      return
    }
    setBusy(true)
    try {
      const result = await call('PUT console/qq/settings', { body: { entries: patch.entries } })
      if (!result.installed) { notify(t('qq.degradedHint')); return }
      if (!result.ok) { notify(result.reason ?? t('qq.saveFailed')); return }
      notify(t('qq.saved', { count: result.count }))
      await onChanged()
      setDirty(false)
    } catch (failure) { notify(errorText(failure)) } finally { setBusy(false) }
  }
  const firstError = patch.errors[0]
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
      <Button variant="primary" size="sm" disabled={busy || patch.errors.length > 0 || patch.entries.length === 0}
        onClick={() => { void save() }}>{t('qq.save')}</Button>
      <span className="dt-hint">{t('qq.secretHidden')}</span>
    </div>
    {firstError && <p className="dt-error" role="alert">{t(firstError.code, { key: firstError.key })}</p>}
    {!firstError && patch.entries.length === 0 && <Hint>{t('qq.noChanges')}</Hint>}
  </Section>
}

export function QqPage() {
  const { t, call } = usePanel()
  const { data, error, reload } = usePoll(() => call('GET console/qq'), [call])
  const { data: settingsData, reload: reloadSettings } = usePoll(() => call('GET settings'), [call], 15000)
  if (!data) return <LoadState error={error} loading />
  if (!data.installed) return <div className="dt-form"><Degraded title={t('qq.title')} hint={t('qq.degradedHint')} /></div>
  const view = data as ConsoleQqInstalledView
  const inboundAt = view.connection.lastInboundAt
  const inbound = inboundAt === null || inboundAt <= 0 ? t('empty') : when(new Date(inboundAt).toISOString(), t('lang'))
  return <div className="dt-form">
    {error && <p className="dt-error" role="status">{error.message}</p>}
    <p className="dt-hint">{t('qq.intro')}</p>
    <Hint>{t('qq.controlHint')}</Hint>
    {!view.ok && <p className="dt-error">{view.reason ?? t('qq.unhealthy')}</p>}
    <Section title={t('qq.connection')} count={view.connection.connected ? t('qq.online') : t('qq.offline')}>
      <div className="dt-stats">
        <Stat label={t('qq.botOnline')} value={view.connection.botOnline ? t('yes') : t('no')} />
        <Stat label={t('qq.botAccount')} value={view.account.botQq || t('empty')} />
        <Stat label={t('qq.lastInbound')} value={inbound} />
        <Stat label={t('qq.uptime')} value={seconds(view.connection.uptimeSeconds)} />
      </div>
      {view.connection.topReason && <Hint>{t('qq.topReason')}: {t('qq.topReasonCount', {
        reason: view.connection.topReason.reason, count: view.connection.topReason.count })}</Hint>}
      <div className="dt-row-meta"><span>{t('qq.napcat')}</span><Tag tone={view.napcat.running ? 'success' : 'warning'}>{view.napcat.running
        ? t('qq.napcatRunning') : t('qq.napcatStopped')}</Tag>{view.napcat.port !== null && <span>{t('qq.napcatPort', {
          port: String(view.napcat.port) })}</span>}</div>
    </Section>
    <QqQrCard />
    <QqFileCapabilityCard capability={settingsData?.qqFileCapability}
      onChanged={async () => { await Promise.all([reload(), reloadSettings()]) }} />
    <QqSettingsCard view={view} onChanged={reload} />
    {view.patch.exists && <Hint>{t('qq.patch', { reason: view.patch.reason })}</Hint>}
  </div>
}
