/**
 * R5 §5/§7.1: bounded owner-page DTOs for MyFish. Every builder reads the core's admin port only; the page never
 * receives raw OpenViking bodies, other audiences' rows, hidden session metadata or file downloads.
 */
import type {
  ContractAudience,
  DiaryAdminView,
  ForgetProgressView,
  MyFishAdminSurface,
  MyFishStatusView,
  PersonaHistoryEntry,
  RuleUnit,
  SamplesAdminView,
} from 'dsh-my-fish'

export interface MyFishOwnerPort {
  readonly storage: { readonly mode: string }
  readonly admin: MyFishAdminSurface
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
