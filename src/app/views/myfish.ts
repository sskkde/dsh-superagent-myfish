/**
 * R5 §5/§7.1: bounded owner-page DTOs for MyFish. Every builder reads the core's admin port only; the page never
 * receives raw OpenViking bodies, other audiences' rows, hidden session metadata or file downloads.
 */
import type {
  BaseProfileFieldKey,
  ContractAudience,
  DiaryAdminView,
  ForgetProgressView,
  MyFishAdminSurface,
  MyFishProfileWriteSurface,
  MyFishStatusView,
  OnboardingProfileRecord,
  OnboardingStatus,
  PersonaHistoryEntry,
  RuleUnit,
  SamplesAdminView,
} from 'dsh-my-fish'
import { PROFILE_FIELD_KEYS, PROFILE_FIELD_LIMITS } from 'dsh-my-fish'

export interface MyFishOwnerPort {
  readonly storage: { readonly mode: string }
  readonly admin: MyFishAdminSurface
  /** T01: optional controlled profile write surface; legacy core shapes without it stay readable only. */
  readonly profileWrite?: MyFishProfileWriteSurface
}

/** The two identity items the onboarding flow treats as its core completion gate. */
export const PROFILE_REQUIRED_FIELDS = Object.freeze(['aiName', 'ownerAddress'] as const)

export interface ProfileFieldView {
  readonly key: BaseProfileFieldKey
  readonly value: string
  readonly maxLength: number
}

/** Bounded profile page DTO: the durable record plus the form layout (field keys and limits), never storage internals. */
export interface ProfilePage {
  readonly profile: OnboardingProfileRecord
  readonly fields: readonly ProfileFieldView[]
  readonly requiredFields: readonly BaseProfileFieldKey[]
}

export function profilePage(record: OnboardingProfileRecord): ProfilePage {
  return {
    profile: record,
    fields: PROFILE_FIELD_KEYS.map(key => ({ key, value: record.fields[key] ?? '', maxLength: PROFILE_FIELD_LIMITS[key] })),
    requiredFields: [...PROFILE_REQUIRED_FIELDS],
  }
}

/** Result of one memory-plugin `syncOwnerProfile()` call; only this closed status crosses the host boundary. */
export interface ProfileSyncResult {
  readonly status: 'synced' | 'local_only' | 'pending_retry' | 'failed'
  readonly reason?: string
}

export interface ProfileSaveView {
  readonly ok: boolean
  readonly code?: string
  readonly profile: OnboardingProfileRecord | null
}

export interface RestartOnboardingView {
  readonly ok: boolean
  readonly code?: string
  readonly profile: OnboardingProfileRecord | null
  readonly status?: OnboardingStatus
}

export interface PersonaRuleView {
  readonly rule_id: string
  readonly category: RuleUnit['category']
  readonly instruction: string
  readonly evidence_count: number
}

export interface PersonaPage {
  readonly revision: string
  readonly rules: readonly PersonaRuleView[]
  readonly history: readonly PersonaHistoryEntry[]
  /** Identity anchors are owner-only and never editable from this panel (no mutation route exists). */
  readonly anchors: { readonly identity_revision: string; readonly mode: 'owner_only'; readonly writable_from_panel: false }
}

export interface StatusPage {
  readonly status: MyFishStatusView
}

export interface DiaryPage {
  readonly audience: ContractAudience
  readonly view: DiaryAdminView
}

/** Environment subscription/rule status of the single test-only directory source. */
export interface EnvironmentRuleView {
  readonly kind: 'myfish-test-directory'
  readonly state: 'not_installed' | 'not_configured' | 'disabled' | 'enabled' | 'blocked'
  readonly root_id: string | null
  readonly subscription_id: string | null
  readonly rule_id: string | null
  readonly detail: string
  readonly events_seen: number
  readonly last_event_at: string | null
}

export async function statusPage(port: MyFishOwnerPort): Promise<StatusPage> {
  return { status: await port.admin.status() }
}

export async function personaPage(port: MyFishOwnerPort): Promise<PersonaPage> {
  const [active, history] = await Promise.all([port.admin.persona(), port.admin.personaHistory(20)])
  return {
    revision: active.revision,
    rules: active.rules.map((rule) => Object.freeze({
      rule_id: rule.rule_id,
      category: rule.category,
      instruction: rule.instruction,
      evidence_count: rule.evidence_refs.length,
    })),
    history,
    anchors: { identity_revision: (await port.admin.status()).identityRevision, mode: 'owner_only', writable_from_panel: false },
  }
}

export async function diaryPage(port: MyFishOwnerPort, audience: ContractAudience, limit?: number, offset?: number): Promise<DiaryPage> {
  return { audience, view: await port.admin.diaryView({ audience, limit, offset }) }
}

export function samplesPage(port: MyFishOwnerPort, limit?: number, offset?: number): Promise<SamplesAdminView> {
  return port.admin.samplesView({ limit, offset })
}

export function forgetPage(port: MyFishOwnerPort): Promise<ForgetProgressView> {
  return port.admin.forgetProgress()
}

export function environmentPage(status: Omit<EnvironmentRuleView, 'kind'> | undefined): EnvironmentRuleView {
  return status === undefined
    ? { kind: 'myfish-test-directory', state: 'not_installed', root_id: null, subscription_id: null, rule_id: null,
        detail: 'The test-directory Source is not installed in this host.', events_seen: 0, last_event_at: null }
    : { kind: 'myfish-test-directory', ...status }
}
