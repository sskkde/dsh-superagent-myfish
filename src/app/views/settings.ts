/** Settings view combining versioned configuration blocks, per-source forms and policy metadata, and execution environment details. */
import { SETUP_FIELDS } from '../../deployment.ts'
import { KV } from '../../kv.ts'
import { policyVersion } from '../../policy.ts'
import type { SourceRegistry } from '../../sources/registry.ts'
import { declaredVariables, executionRoot } from '../execution-environment.ts'
import type { Store } from '../store.ts'
import { problemOf, sourceHealth, type HealthMap, type SetupState } from './sources.ts'

function policyOf(sources: SourceRegistry, id: string, health: HealthMap) {
  const policy = sources.kind(id)?.policy
  if (!policy) return {}
  const part = sources.policyPart(id)!
  const config = sources.instance(id)?.config ?? {}
  const sync = policy.sync && { label: policy.sync.label, ready: policy.sync.ready(part), health: health[`sync:${id}`] }
  return { policy: { fields: policy.fields, explicit: policy.explicit, ...policy.rows ? { rows: policy.rows(config) } : {}, ...sync
    ? { sync } : {} } }
}

/** #46 D2: one effective role model route plus which tier supplied it (`sqlite` > `yaml` > `dsh-default`). */
export interface EffectiveModelView {
  readonly source: 'sqlite' | 'yaml' | 'dsh-default'
  readonly provider: string
  readonly model: string
  readonly reasoningEffort?: string
}
/** #46 D1/D3: redacted Jev status (the API key variable NAME and a boolean only; never the value/endpoint). */
export interface JevModelStatusView {
  readonly configured: boolean
  readonly mode: string
  readonly provider: string
  readonly apiKeyEnv: string
  readonly envConfigured: boolean
  readonly warning?: string
}
/** #48 D9: redacted QQ private file capability status. */
export interface QqFileCapabilityStatusView {
  readonly enabled: boolean
  readonly verifiedModes: readonly string[]
  readonly maxInlineBytes?: number
  readonly maxFileBytes?: number
  readonly verifiedAt?: string
}
/** Optional live runtime facts (read live by the HTTP route; omitted by older callers/tests). */
export interface SettingsLiveStatus {
  readonly models?: {
    readonly brain?: EffectiveModelView
    readonly dialogue?: EffectiveModelView
    readonly worker?: EffectiveModelView
    readonly eval?: EffectiveModelView
    readonly dshDefault?: { readonly provider: string; readonly model: string; readonly reasoningEffort?: string } | undefined
  }
  readonly jev?: JevModelStatusView
  readonly qqFile?: QqFileCapabilityStatusView
}

/**
 * Builds the settings view by block (`{ value, revision }`), per-Source configuration and restart-sensitive fields,
 * and execution environment details (`stateDir` provides the default ticket working directory root).
 */
export function settingsView(store: Store, sources: SourceRegistry, health: HealthMap, setup: SetupState, stateDir: string,
  live?: SettingsLiveStatus) {
  const settings = store.settings()
  const block = <V>(name: 'policy' | 'eval' | 'executor' | 'dialogue' | 'models' | 'jev', value: V) => ({ value, revision: store.blockRevision(name) })
  // T03/T05 runtime blocks (dialogue/models/jev). They are always present at runtime; the property is typed optional
  // only so the older console fixture (which enters through `ApiResponse<'GET settings'>`) still typechecks.
  const withRuntimeBlocks: boolean = true
  const runtimeBlocks = { dialogue: block('dialogue', settings.dialogue), models: block('models', settings.models), jev: block('jev', settings.jev) }
  return {
    policyVersion: policyVersion(settings),
    blocks: { policy: block('policy', settings.policy), eval: block('eval', settings.eval), executor: block('executor',
      settings.executor) },
    ...(withRuntimeBlocks ? { runtimeBlocks } : {}),
    ...(live?.models === undefined ? {} : { effectiveModels: live.models }),
    ...(live?.jev === undefined ? {} : { jevStatus: live.jev }),
    ...(live?.qqFile === undefined ? {} : { qqFileCapability: live.qqFile }),
    sources: sources.instances(settings).map(instance => {
      const kind = sources.kind(instance.kind)
      const problem = problemOf(instance.id, setup)
      const { id, title } = sourceHealth(sources, instance, health)
      return { id, kind: instance.kind, title, description: kind?.description ?? { zh: '', en: '' }, installed: instance.installed,
        value: { enabled: instance.enabled, config: instance.config }, revision: store.blockRevision(`source:${instance.id}`),
        restarts: SETUP_FIELDS[instance.id] ?? [], fields: kind?.fields ?? [], facts: kind?.facts?.(setup.deployment) ?? {},
        labels: store.get(KV.sources.labels(instance.id)) ?? {}, ...problem ? { problem } : {}, ...policyOf(sources, instance.id, health) }
    }),
    environment: { root: executionRoot(settings, stateDir), variables: declaredVariables(sources, settings) },
  }
}
export type SettingsView = ReturnType<typeof settingsView>
export type SourceSettingsView = SettingsView['sources'][number]
