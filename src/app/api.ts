/** Type-only management API contract between the web panel and host routes, imported by the panel without bundling host code. */
import type { ModelCatalog } from '@deepseek-ai/dsh-api-session-controller/types'
import type { PromptConfig, Prompts } from './prompts.ts'
import type { PromptsView, StateView, TicketPageView } from './http.ts'
import type { HistoryView } from './settings-history.ts'
import type { OverviewView } from './views/overview.ts'
import type { SettingsView } from './views/settings.ts'
import type { SourceStatusView } from './views/sources.ts'
import type { DecisionListView, SearchView, ThreadDetailView, ThreadListView } from './views/threads.ts'
import type { TicketListView } from './views/tickets.ts'
import type {
  ConsoleMemoryDrainView,
  ConsoleMemoryHealthView,
  ConsoleMemoryView,
  ConsoleNapcatQrView,
  ConsoleNapcatReloginView,
  ConsoleOnboardingAlignView,
  ConsoleOnboardingBootstrapView,
  ConsoleManualBindView,
  ConsoleOverviewView,
  ConsolePairingStartView,
  ConsoleQqFileCapabilityProbeView,
  ConsoleQqFileCapabilityView,
  ConsoleQqSettingsView,
  ConsoleQqView,
  ConsoleStickerDeleteView,
  ConsoleStickerMutationView,
  ConsoleStickerPreviewView,
  ConsoleStickerUploadView,
  ConsoleStickersView,
  ConsoleTrashPurgeView,
  ConsoleUnbindView,
  ConsoleWorkspaceMutationView,
  ConsoleWorkspacesView,
} from './views/console.ts'
import type {
  DiaryPage,
  EnvironmentRuleView,
  PersonaPage,
  ProfilePage,
  ProfileSaveView,
  RestartOnboardingView,
  StatusPage,
} from './views/myfish.ts'
import type {
  BaseProfileFields,
  ForgetProgressView,
  ManagementReceipt,
  OnboardingStatus,
  SamplesAdminView,
} from 'dsh-my-fish'

export const TICKET_FILTERS = ['open', 'person', 'working', 'idle', 'ended'] as const
export const THREAD_FILTERS = ['subscribed', 'evaluating', 'recent', 'all'] as const
export type TicketFilter = typeof TICKET_FILTERS[number]
export type ThreadFilter = typeof THREAD_FILTERS[number]
/** T06 #88: sticker library limits mirrored for the client pre-check (the host enforces the same values in `src/stickers`). */
export const STICKER_CONSOLE_MAX_UPLOAD_BYTES = 5 * 1024 * 1024
export const STICKER_CONSOLE_MAX_TAGS = 3
export const STICKER_CONSOLE_MAX_TAG_LENGTH = 12
interface Paged { offset?: number; limit?: number }
/** Whether a context update was already injected into the main Session or is still pending delivery. */
type Delivery = 'injected' | 'pending'

export interface Api {
  'GET state': { response: StateView }
  'GET overview': { response: OverviewView }
  'GET search': { query: { q: string }; response: SearchView }
  'GET sources': { response: SourceStatusView[] }
  'GET settings': { response: SettingsView }
  'POST sources/:id/labels': { response: { added: string[] } }
  'GET threads': { query?: Paged & { filter?: ThreadFilter }; response: ThreadListView }
  'GET threads/:key': { query?: { limit?: number; before?: string; around?: string }; response: ThreadDetailView }
  'POST threads/:key/unsubscribe': { response: { removed: boolean; thread: string; context_delivery: Delivery } }
  'POST triggers/:id/requeue': { response: { queued: boolean } }
  'GET decisions': { query?: Paged & { kind?: string; window?: '24h' }; response: DecisionListView }
  'POST decisions/:id/dismiss': { response: { dismissed: true } }
  'GET tickets': { query?: Paged & { state?: TicketFilter }; response: TicketListView }
  'GET tickets/:id': { response: TicketPageView }
  'POST tickets/:id/retry': { response: { retried: true } }
  'POST tickets/:id/stop': { response: { stopped: true } }
  'POST executor/pause': { body: { paused: boolean }; response: { paused: boolean } }
  'GET executor/tools': { response: { tools: { name: string }[] } }
  'PUT settings/:block': { body: { value: unknown; revision: number }; response: { revision: number; restarting: boolean } }
  /**
   * #46 D4: explicit contract for the runtime Models and Jev settings blocks (same handler as `PUT settings/:block`,
   * same sameOrigin + admitOwner gate, optimistic-concurrency `revision`). `models` carries brain/dialogue RoleModel|null;
   * `jev` carries the nullable runtime override block (apiKeyEnv is a variable NAME only, never a secret value).
   */
  'PUT settings/models': { body: { value: unknown; revision: number }; response: { revision: number; restarting: boolean } }
  'PUT settings/jev': { body: { value: unknown; revision: number }; response: { revision: number; restarting: boolean } }
  'GET policy/history': { response: HistoryView }
  'POST policy-sync/:id': { response: { policy: unknown } }
  'POST setup/check': { response: { restarting: true } }
  'GET models': { response: ModelCatalog }
  'GET prompts': { query?: { revision?: number; offset?: number }; response: PromptsView }
  'PUT prompts': { body: { config: PromptConfig; baseRevision: number }; response: { revision: number; context_delivery: Delivery } }
  'POST prompts/preview': { body: PromptConfig; response: ReturnType<Prompts['preview']> }
  'GET myfish/status': { response: StatusPage }
  'GET myfish/persona': { response: PersonaPage }
  'GET myfish/diary': { query?: { audience?: 'group' | 'owner_private' | 'task_private'; limit?: number; offset?: number }; response: DiaryPage }
  'GET myfish/samples': { query?: { limit?: number; offset?: number }; response: SamplesAdminView }
  'GET myfish/forget-progress': { response: ForgetProgressView }
  'GET myfish/environment-rule': { response: EnvironmentRuleView }
  'POST myfish/samples/:id/approve': { body: { command_id: string; quote_sha256: string; review_revision: string }; response: ManagementReceipt | { ok: false; code: string } }
  'POST myfish/samples/:id/revoke': { body: { command_id: string; expected_revision: string }; response: ManagementReceipt | { ok: false; code: string } }
  // T05 unified aggregation API. Every route below is owner-bound in the host (same-origin + admitOwner + binding).
  'GET console/overview': { response: ConsoleOverviewView }
  // T06 cold-start onboarding and workspace-ledger routes. The unbound whitelist is defined in http.ts.
  'GET console/onboarding/bootstrap': { response: ConsoleOnboardingBootstrapView }
  'POST console/onboarding/pairing/start': { response: ConsolePairingStartView }
  'POST console/onboarding/pairing/cancel': { response: { cancelled: boolean } }
  'POST console/onboarding/bind-manual': { body: { accountId: string; channel?: 'qq' }; response: ConsoleManualBindView }
  'POST console/onboarding/align': { response: ConsoleOnboardingAlignView }
  'POST console/onboarding/unbind': { response: ConsoleUnbindView }
  'GET console/workspaces': { response: ConsoleWorkspacesView }
  'POST console/workspaces/:slug/archive': { response: ConsoleWorkspaceMutationView }
  'POST console/workspaces/:slug/restore': { response: ConsoleWorkspaceMutationView }
  'DELETE console/workspaces/trash/:entryId': { body: { confirm: true | string }; response: ConsoleTrashPurgeView }
  'GET myfish/profile': { response: ProfilePage }
  'PUT myfish/profile': { body: { fields?: BaseProfileFields; status?: OnboardingStatus; expectedRevision?: string }; response: ProfileSaveView }
  'POST myfish/profile/retry-ov-sync': { response: ProfileSaveView }
  'POST myfish/profile/restart-onboarding': { response: RestartOnboardingView }
  'GET console/qq': { response: ConsoleQqView }
  'PUT console/qq/settings': { body: { entries: { key: string; value: unknown }[] }; response: ConsoleQqSettingsView | { installed: false } }
  'GET console/qq/napcat/qr': { response: ConsoleNapcatQrView | { installed: false } }
  'POST console/qq/napcat/relogin': { response: ConsoleNapcatReloginView | { installed: false } }
  /** #48 D9: host-only QQ private file capability probe result (redacted: no secret, endpoint or absolute path). */
  'POST console/qq/file-capability/probe': { response: ConsoleQqFileCapabilityProbeView }
  /** #48 D9: enable/disable the QQ private file upload capability; returns the redacted capability status. */
  'PUT console/qq/file-capability': { body: { enabled: boolean }; response: ConsoleQqFileCapabilityView }
  'GET console/memory': { response: ConsoleMemoryView }
  'POST console/memory/health-check': { response: ConsoleMemoryHealthView | { installed: false } }
  'POST console/memory/drain': { response: ConsoleMemoryDrainView | { installed: false } }
  /**
   * T06 #88: chat sticker library console. Every route is owner-bound and same-origin (never in the unbound
   * onboarding whitelist); `GET console/stickers` degrades to `{ installed: false }` when the host port is absent.
   * Only `POST console/stickers` widens its body cap (JSON base64 for a ≤ 5 MiB image, or a raw binary image);
   * every other JSON route keeps the 128 KiB limit.
   */
  'GET console/stickers': { query?: { tag?: string }; response: ConsoleStickersView }
  'POST console/stickers': { body: { dataBase64: string; filename?: string; tags?: string[] }; response: ConsoleStickerUploadView }
  'PUT console/stickers/:id/tags': { body: { tags: string[] }; response: ConsoleStickerMutationView }
  'DELETE console/stickers/:id': { response: ConsoleStickerDeleteView }
  'GET console/stickers/:id/preview': { response: ConsoleStickerPreviewView }
}
type Path<K> = K extends `${string} ${infer P}` ? P : never
type Params<P> = P extends `${string}:${infer Name}/${infer Rest}` ? Record<Name, string> & Params<Rest>
  : P extends `${string}:${infer Name}` ? Record<Name, string> : unknown
export type RouteParams<K extends keyof Api> = Params<Path<K>>
export type ApiRequest<K extends keyof Api> = RouteParams<K> & Omit<Api[K], 'response'>
export type ApiResponse<K extends keyof Api> = Api[K]['response']
