/**
 * Three-step cold-start wizard (D1–D4): channel binding with QQ pairing code or manual fallback,
 * default workspace/capability check, and the shared #21 base-profile editor.
 */
import { useEffect, useRef, useState } from 'react'
import {
  usePoll, type ConsoleBindingSource, type ConsoleFiveLayerAuditItem, type ConsoleNapcatQrInstalledView,
  type ConsolePairingActiveView,
} from './api.ts'
import { Button, Input, Tag, type TagTone } from './controls.tsx'
import type { DshSuperagentKey } from './locales.ts'
import { ProfileEditorPanel } from './myfish.tsx'
import { usePanel } from './provider.tsx'
import { settingsRoute } from './route.ts'
import { errorText } from './text.ts'
import { Hint, LoadState } from './widgets.tsx'

export type WizardStep = 1 | 2 | 3

/** Channel selector options; only QQ is wired in this release, leaving room for later channels. */
export const CHANNEL_OPTIONS = [{ id: 'qq', label: 'QQ OneBot/NapCat' }] as const
export type WizardChannel = typeof CHANNEL_OPTIONS[number]['id']

/** Seconds left on a pairing window, derived from `expiresAt` when present and `remainingMs` otherwise. */
export function pairingRemainingSeconds(pairing: ConsolePairingActiveView, nowMs: number): number {
  const expiresAtMs = Date.parse(pairing.expiresAt)
  const remaining = Number.isFinite(expiresAtMs) ? expiresAtMs - nowMs : pairing.remainingMs
  return Math.max(0, Math.ceil(remaining / 1000))
}

/** Advance from step 1 to step 2 exactly once when a poll observes unbound → bound. */
export function wizardStepAfterBinding(previous: ConsoleBindingSource | undefined, next: ConsoleBindingSource, step: WizardStep): WizardStep {
  return previous === 'unbound' && next !== 'unbound' && step === 1 ? 2 : step
}

/** Map a five-layer audit status to a tag tone shared by the overview card and wizard. */
export function auditStatusTone(status: ConsoleFiveLayerAuditItem['status']): TagTone {
  switch (status) {
    case 'ok': return 'success'
    case 'missing': return 'warning'
    case 'conflict': return 'danger'
    case 'not_applicable': return 'neutral'
  }
  return 'neutral'
}

export function auditLayerLabel(t: (key: DshSuperagentKey) => string, layer: ConsoleFiveLayerAuditItem['layer']): string {
  return t(`audit.layer.${layer}` as DshSuperagentKey)
}

/** Layer-by-layer audit rows; the overview uses this together with the one-click align action. */
export function FiveLayerAuditList({ items }: { items: readonly ConsoleFiveLayerAuditItem[] }) {
  const { t } = usePanel()
  if (items.length === 0) return <Hint>{t('empty')}</Hint>
  return <ul className="dt-list dt-cards">{items.map(item => <li key={item.layer} className="dt-row"
    data-layer={item.layer} data-status={item.status}>
    <div className="dt-row-main">
      <div className="dt-row-title">{auditLayerLabel(t, item.layer)}</div>
      <div className="dt-row-meta">
        <Tag tone={auditStatusTone(item.status)}>{t(`audit.status.${item.status}` as DshSuperagentKey)}</Tag>
        {item.status === 'missing' && item.autoFixable && <Tag tone="info">{t('audit.autoFixable')}</Tag>}
        {item.detail !== '' && <span>{item.detail}</span>}
      </div>
    </div>
  </li>)}</ul>
}

export interface OnboardingWizardProps {
  step?: WizardStep
  onStepChange?: (step: WizardStep) => void
  onBound?: () => Promise<unknown> | void
  onFinished?: () => void
}

export function OnboardingWizard({ step: controlledStep, onStepChange, onBound, onFinished }: OnboardingWizardProps = {}) {
  const { t, call, navigate, notify } = usePanel()
  const [internalStep, setInternalStep] = useState<WizardStep>(1)
  const step: WizardStep = controlledStep ?? internalStep
  const setStep = (next: WizardStep) => {
    if (controlledStep === undefined) setInternalStep(next)
    onStepChange?.(next)
  }
  const [busy, setBusy] = useState(false)
  const [channel, setChannel] = useState<WizardChannel>('qq')
  const [manualId, setManualId] = useState('')
  const [qr, setQr] = useState<ConsoleNapcatQrInstalledView | undefined>(undefined)
  const [qrBusy, setQrBusy] = useState(false)
  const [reloginBusy, setReloginBusy] = useState(false)
  const bootstrap = usePoll(() => call('GET console/onboarding/bootstrap'), [call], 2000)
  const data = bootstrap.data
  const binding = data?.binding
  const pairing = data?.pairing
  const pairingCode = pairing?.active === true ? pairing.code : undefined
  const qq = usePoll(() => call('GET console/qq'), [call], 5000)
  const qqView = qq.data
  const qqInstalled = qqView !== undefined && qqView.installed ? qqView : undefined
  const napcatRunning = qqInstalled?.napcat.running === true
  const previousSource = useRef<ConsoleBindingSource | undefined>(undefined)
  const [nowMs, setNowMs] = useState(() => Date.now())

  // Polling observes the QQ confirmation and advances the wizard without any extra click.
  useEffect(() => {
    if (binding === undefined) return
    const next = wizardStepAfterBinding(previousSource.current, binding.source, step)
    previousSource.current = binding.source
    if (next !== step) {
      setStep(next)
      void Promise.resolve(onBound?.()).catch(() => {})
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [binding?.source])

  useEffect(() => {
    if (pairingCode === undefined) return
    setNowMs(Date.now())
    const timer = setInterval(() => setNowMs(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [pairingCode])

  const refreshQr = async () => {
    setQrBusy(true)
    try {
      const value = await call('GET console/qq/napcat/qr')
      if (value.installed) setQr(value)
      else { setQr(undefined); notify(t('wizard.napcatUnavailable')) }
    } catch (failure) { notify(errorText(failure)) } finally { setQrBusy(false) }
  }
  useEffect(() => {
    if (step !== 1 || !napcatRunning || qr !== undefined) return
    void refreshQr()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, napcatRunning, qr === undefined])

  const relogin = async () => {
    setReloginBusy(true)
    try {
      const value = await call('POST console/qq/napcat/relogin')
      notify(value.installed ? t('qq.reloginStarted') : t('wizard.napcatUnavailable'))
    } catch (failure) { notify(errorText(failure)) } finally { setReloginBusy(false) }
  }

  const startPairing = async () => {
    setBusy(true)
    try {
      const result = await call('POST console/onboarding/pairing/start')
      if (!result.ok) { notify(t('wizard.pairingStartedFailed', { code: result.code })); return }
      notify(t('wizard.pairingStarted', { code: result.code }))
      await bootstrap.reload()
    } catch (failure) { notify(errorText(failure)) } finally { setBusy(false) }
  }

  const cancelPairing = async () => {
    setBusy(true)
    try {
      await call('POST console/onboarding/pairing/cancel')
      notify(t('wizard.pairingCancelled'))
      await bootstrap.reload()
    } catch (failure) { notify(errorText(failure)) } finally { setBusy(false) }
  }

  const manualBind = async () => {
    setBusy(true)
    try {
      const result = await call('POST console/onboarding/bind-manual', { body: { channel, accountId: manualId.trim() } })
      if (!result.ok) { notify(t('wizard.manualFailed', { code: result.code })); return }
      notify(t('wizard.manualBound'))
      await bootstrap.reload()
      await Promise.resolve(onBound?.())
      setStep(2)
    } catch (failure) { notify(errorText(failure)) } finally { setBusy(false) }
  }

  if (data === undefined) return <LoadState error={bootstrap.error} loading={bootstrap.error === undefined} />
  const bound = data.binding.source !== 'unbound'
  const remaining = pairing?.active === true ? pairingRemainingSeconds(pairing, nowMs) : 0
  const workspace = data.workspace

  return <section className="dt-card dt-form" aria-label={t('wizard.title')} data-testid="onboarding-wizard" data-step={step}>
    <div className="dt-card-head">
      <div className="dt-row-main"><div className="dt-row-title"><span className="dt-card-title">{t('wizard.title')}</span></div></div>
      <Tag tone={bound ? 'success' : 'warning'}>{t('wizard.stepLabel', { step: String(step) })}</Tag>
    </div>
    {bootstrap.error && <p className="dt-error" role="status">{bootstrap.error.message}</p>}
    <ol className="dt-values" aria-label={t('wizard.title')}>
      {([1, 2, 3] as const).map(value => <li key={value} aria-current={value === step ? 'step' : undefined}>
        {value}. {t(`wizard.step${value}`)}
      </li>)}
    </ol>

    {step === 1 && <>
      <div className="dt-field">
        <label htmlFor="wizard-channel">{t('wizard.channel')}</label>
        <select id="wizard-channel" className="dt-select" value={channel}
          onChange={event => setChannel(event.target.value as WizardChannel)}>
          {CHANNEL_OPTIONS.map(option => <option key={option.id} value={option.id}>{option.label}</option>)}
        </select>
        <Hint>{t('wizard.channelHint')}</Hint>
      </div>
      {bound
        ? <section className="dt-card" aria-label={t('wizard.bound')}>
          <div className="dt-card-head"><div className="dt-row-main"><div className="dt-row-title">
            <span className="dt-card-title">{t('wizard.bound')}</span></div></div>
            <Tag tone="success">{t('overview.ownerSource.' + data.binding.source as DshSuperagentKey)}</Tag></div>
          <dl className="dt-values">
            <div style={{ display: 'contents' }}><dt>{t('wizard.owner')}</dt><dd>{data.binding.managementOwnerId || t('empty')}</dd></div>
            <div style={{ display: 'contents' }}><dt>{t('wizard.channel')}</dt><dd>{data.binding.channels.map(item =>
              `${item.channel.toUpperCase()} ${item.accountId}`).join(t('listSeparator')) || t('empty')}</dd></div>
          </dl>
          <Hint>{t('wizard.boundHint')}</Hint>
        </section>
        : <>
          {pairing?.active === true
            ? <section className="dt-card" aria-label={t('wizard.pairingCode')} data-testid="pairing-code">
              <span className="dt-hint">{t('wizard.pairingCode')}</span>
              <p className="dt-card-title" style={{ fontSize: '1.6rem', letterSpacing: '0.2em', margin: '4px 0' }}>{pairing.code}</p>
              <Hint>{t('wizard.pairingHint')}</Hint>
              <div className="dt-row-meta">
                <Tag tone={remaining > 0 ? 'info' : 'warning'}>{t('wizard.pairingExpires', { seconds: String(remaining) })}</Tag>
                <Tag tone="outline">{t('wizard.pairingAttempts', { count: String(pairing.attemptsRemaining) })}</Tag>
              </div>
              <div className="dt-row-buttons">
                <Button variant="outline" size="sm" disabled={busy} onClick={() => { void cancelPairing() }}>{t('wizard.cancelPairing')}</Button>
              </div>
            </section>
            : <div className="dt-row-buttons">
              <Button variant="primary" disabled={busy} onClick={() => { void startPairing() }}>{t('wizard.startPairing')}</Button>
            </div>}
          <section className="dt-card" aria-label={t('wizard.napcatState')}>
            <div className="dt-card-head"><div className="dt-row-main"><div className="dt-row-title">
              <span className="dt-card-title">{t('wizard.napcatState')}</span></div></div>
              {qqInstalled && <Tag tone={napcatRunning ? 'success' : 'warning'}>{napcatRunning ? t('wizard.napcatRunning') : t('wizard.napcatStopped')}</Tag>}
            </div>
            {qq.error ? <p className="dt-error" role="status">{errorText(qq.error)}</p> : !qq.data ? <Hint>{t('loading')}</Hint>
              : !qqInstalled ? <Hint>{t('wizard.napcatUnavailable')}</Hint>
              : <>
                <p className="dt-hint">{t('wizard.channelHint')}</p>
                {qr !== undefined && qr.ok && qr.fresh && qr.dataUrl
                  ? <img src={qr.dataUrl} alt={t('qq.qrAlt')} width={180} height={180}
                    style={{ background: '#fff', padding: 8, borderRadius: 12 }} />
                  : qr !== undefined && <Hint>{qr.reason ?? t('qq.qrUnavailable')}</Hint>}
                <div className="dt-row-buttons">
                  <Button variant="outline" size="sm" disabled={qrBusy} onClick={() => { void refreshQr() }}>{t('wizard.qrRefresh')}</Button>
                  <Button variant="ghost" size="sm" disabled={reloginBusy} onClick={() => { void relogin() }}>{t('wizard.relogin')}</Button>
                </div>
              </>}
          </section>
          <details className="dt-card" aria-label={t('wizard.manual')}>
            <summary className="dt-card-title">{t('wizard.manual')}</summary>
            <Hint>{t('wizard.manualHint')}</Hint>
            <div className="dt-row-buttons">
              <Input aria-label={t('wizard.manualPlaceholder')} placeholder={t('wizard.manualPlaceholder')}
                value={manualId} onChange={event => setManualId(event.target.value)} />
              <Button variant="outline" size="sm" disabled={busy || manualId.trim() === ''}
                onClick={() => { void manualBind() }}>{t('wizard.manualBind')}</Button>
            </div>
          </details>
        </>}
      <div className="dt-row-buttons">
        <Button variant="primary" disabled={!bound} onClick={() => setStep(2)}>{t('wizard.next')}</Button>
      </div>
    </>}

    {step === 2 && <>
      <h3 className="dt-section-name">{t('wizard.workspace')}</h3>
      <dl className="dt-values">
        <div style={{ display: 'contents' }}><dt>{t('wizard.projectsRoot')}</dt><dd className="dt-mono">{workspace.projectsRoot || t('empty')}</dd></div>
        <div style={{ display: 'contents' }}><dt>{t('wizard.general')}</dt><dd className="dt-mono">{workspace.general || t('empty')}</dd></div>
        <div style={{ display: 'contents' }}><dt>{t('wizard.defaultTier')}</dt><dd>{workspace.defaultTier || t('empty')}</dd></div>
        <div style={{ display: 'contents' }}><dt>{t('wizard.webResearch')}</dt><dd>
          <Tag tone={workspace.webResearchEnabled ? 'success' : 'outline'}>{workspace.webResearchEnabled
            ? t('wizard.webResearchOn') : t('wizard.webResearchOff')}</Tag></dd></div>
        <div style={{ display: 'contents' }}><dt>{t('wizard.searchBackend')}</dt><dd>
          <Tag tone={workspace.searchBackendAvailable ? 'success' : 'neutral'}>{workspace.searchBackendAvailable
            ? t('wizard.searchBackendReady') : t('wizard.searchBackendMissing')}</Tag></dd></div>
      </dl>
      <div className="dt-row-buttons">
        <Button variant="outline" size="sm" onClick={() => navigate(settingsRoute('execution'))}>{t('wizard.workspaceEdit')}</Button>
      </div>
      <FiveLayerAuditList items={data.fiveLayerAudit} />
      <div className="dt-row-buttons">
        <Button variant="outline" onClick={() => setStep(1)}>{t('wizard.back')}</Button>
        <Button variant="primary" disabled={!bound} onClick={() => setStep(3)}>{t('wizard.next')}</Button>
      </div>
    </>}

    {step === 3 && <>
      <Hint>{t('wizard.profileSyncHint')}</Hint>
      {bound ? <ProfileEditorPanel onChanged={onBound} /> : <Hint>{t('wizard.boundHint')}</Hint>}
      <div className="dt-row-buttons">
        <Button variant="outline" onClick={() => setStep(2)}>{t('wizard.back')}</Button>
        <Button variant="primary" disabled={!bound} onClick={() => { notify(t('wizard.done')); onFinished?.() }}>{t('wizard.finish')}</Button>
      </div>
    </>}
  </section>
}
