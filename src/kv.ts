/**
 * Typed key-value store keys and key families grouped by the single component that owns and writes each family.
 * Readers and writers refer to a record by its entry here so each key is spelled once with its value type.
 */
import type { PromptVersion } from './app/prompts.ts'
import type { SettingsVersion } from './app/store.ts'
import type { SettingsSave } from './policy.ts'
import type { Retry } from './sources/github.ts'
import type { RolePromptMaterialManifest } from './router/role-sessions.ts'
import type { OnboardingSessionRecord, PendingProfileEditRecord } from './router/onboarding.ts'
import type { ExecutionTier } from './core/model.ts'
import type { RuntimeOwnerBindingRecord } from './app/channel-binding.ts'
import type { PairingWindowRecord } from './app/pairing.ts'

export type { OnboardingSessionRecord, PendingProfileEditRecord } from './router/onboarding.ts'

/** One durable Brain trigger awaiting a decision or a scheduled retry. */
export interface PendingTriggerRecord {
  triggerId: string
  at: string
  attempts: number
  lastError?: string
  nextRetryAt?: string
}

/** Owner-private one-time approval request for a Worker capability-bundle change. */
export interface ToolApprovalRequestRecord {
  id: string
  codeHash: string
  owner: string
  conversation: string
  createdAt: string
  expiresAt: string
  consumedAt: string | null
  revokedAt: string | null
  ticketId: string
  assignmentId: string
  ownerEpoch: number
  bundles: string[]
  reason: string
  currentTier: ExecutionTier
  requestedTier?: ExecutionTier
  project?: string
}

/** One Dialogue reply recorded for the matching Brain logical session, projected once after its Outbox receipt is sent. */
export interface BrainReplyProjectionEntry {
  readonly receipt_id: string
  readonly at: string
  readonly kind: 'reply' | 'acknowledgement' | 'notice'
  readonly text: string
  readonly projected_at?: string
}
/** A bounded, ordered reply projection row keyed by the matching `brain:<audience>:<thread>` logical session. */
export interface BrainReplyProjectionRow {
  readonly schema_version: 1
  readonly replies: readonly BrainReplyProjectionEntry[]
}

export type WorkspaceKind = 'default_general' | 'managed' | 'external'
export type WorkspaceStatus = 'active' | 'paused' | 'done' | 'archived' | 'trashed'
/**
 * T04 structural forward declaration of the T05 workspace progress ledger row stored under
 * `KV.workspaces.record(slug)`. T05 owns the runtime module; keeping the shape here lets this key family
 * be fully typed in the same change that introduces it.
 */
export interface WorkspaceLedgerRecord {
  readonly slug: string
  readonly kind: WorkspaceKind
  readonly owner: string
  readonly audience: 'owner_private' | 'group'
  readonly groupId: string | null
  readonly title: string
  readonly goal: string
  readonly stage: string
  readonly summary: string
  readonly nextStep: string
  readonly status: WorkspaceStatus
  readonly recentTicketIds: readonly string[]
  readonly trashPath?: string
  readonly updatedAt: string
}

/** T04 structural forward declaration of the T05 two-step trash proposal stored per owner. */
export interface PendingWorkspaceTrashRecord {
  readonly proposalId: string
  readonly slug: string
  readonly title: string
  readonly summary: string
  readonly createdAt: string
  readonly expiresAt: string
}

/** D4 (#59): one completed ticket in a per-audience recent summary window (max 5, newest first; `summary` is sanitized and ≤300 chars). */
export interface RecentTicketSummaryRecord {
  ticketId: string
  title: string
  completedAt: string
  deliveryState: 'queued' | 'file_approval_sent' | 'file_sent' | 'chat_delivered' | 'sealed_silent' | 'gated' | 'delivery_unknown' | 'delivery_failed'
  filename?: string
  summary: string
}

/** D2 (#102): one received QQ event whose dispatch to a role has not yet completed. */
export type DispatchIntentState = 'pending' | 'queued' | 'delivered' | 'expired' | 'dead_letter'
export type DispatchIntentRole = 'brain' | 'dialogue' | 'none'
/** D2 (#102): the recoverable Dialogue dispatch details once the Router (or a Brain handoff) hands a trigger to Dialogue. */
export interface DispatchIntentDialogue {
  readonly logicalSessionId: string
  readonly clarification: boolean
  readonly bypass: boolean
  readonly handoff?: Record<string, unknown>
  /** D2 (#117): the batch Outbox receipt id that consumed this intent, so every trigger in the batch can settle it. */
  readonly receiptId?: string
}
/**
 * D2 (#102): durable dispatch intent written in the receive transaction. It is the crash-window truth for a received
 * event that has not yet reached its target role; `state` advances pending -> queued -> delivered (or expired/dead_letter).
 */
export interface DispatchIntentRecord {
  readonly schema_version: 1
  readonly eventKey: string
  readonly triggerId: string
  readonly role: DispatchIntentRole
  readonly action: string
  readonly reason: string
  readonly ticketId: string | null
  readonly needsClarification: boolean
  readonly logicalSessionId: string | null
  readonly routeGeneration: number
  readonly createdAtMs: number
  state: DispatchIntentState
  updatedAtMs?: number
  detail?: string
  dialogue?: DispatchIntentDialogue
}

/** D2 (#104): one queue-refused dispatch awaiting bounded exponential backoff. */
export type QueueRetryKind = 'brain-trigger' | 'brain-callback' | 'dialogue-chat' | 'dialogue-notice'
export interface QueueRetryRecord {
  readonly schema_version: 1
  readonly id: string
  readonly kind: QueueRetryKind
  readonly role: 'brain' | 'dialogue'
  readonly logicalSessionId: string
  readonly lane?: string
  readonly payloadId: string
  readonly payload?: Record<string, unknown>
  readonly attempts: number
  readonly maxAttempts: number
  readonly createdAtMs: number
  readonly firstFailedAtMs: number
  readonly nextRetryAtMs: number
  readonly expiresAtMs?: number
  readonly lastError?: string
}

/** D2 (#104): one queue-retry record that exhausted its bounded attempts; retained for an auditable trace. */
export interface DeadLetterRecord {
  readonly schema_version: 1
  readonly id: string
  readonly kind: QueueRetryKind
  readonly payloadId: string
  readonly logicalSessionId?: string
  readonly attempts: number
  readonly reason: string
  readonly payload?: Record<string, unknown>
  readonly at: string
}

/** Key of a KV record whose value has type `V`; a plain string represents an untyped key. */
export type Key<V> = string & { readonly __value?: V }
/** Family of KV records sharing a prefix: callable to build a key from its name parts, and exposing `prefix` for listing. */
export type Family<V, A extends unknown[]> = ((...name: A) => Key<V>) & { readonly prefix: string }
/** Define a single typed KV key; external Source plugins use `record` and `family` to type their own keys. */
export const record = <V>(key: string) => key as Key<V>
/** Define a KV key family whose keys join `prefix` and name parts with `:` (or a custom `format`). */
export function family<V, A extends unknown[] = [string]>(prefix: string, format = (...name: A) => name.join(':')): Family<V, A> {
  return Object.assign((...name: A) => `${prefix}${format(...name)}` as Key<V>, { prefix })
}

export const KV = {
  /** Store: current database schema version. */
  store: { schema: record<number>('schema') },
  /** Settings: current revision, per-block revision, and saved settings snapshots (including the current one). */
  settings: { revision: record<number>('settings-revision'),
    block: family<number, [block: SettingsSave]>('settings-block-revision:'),
    version: family<SettingsVersion, [revision: number]>('settings-version:') },
  /** Prompts: current revision and saved prompt versions. */
  prompts: { revision: record<number>('prompt-revision'), version: family<PromptVersion, [revision: number]>('prompt-version:'),
    /** The built-in text of a prompt part an override was edited from, by its `base`, which shows what an upgrade changed. */
    builtIn: family<string, [base: string]>('prompt-built-in:') },
  /** Runtime: the main Session's ID. */
  runtime: { masterId: record<string>('master-id') },
  /** Sessions: prompt revisions each Session has worked under, ordered oldest first; the last entry (`.at(-1)`) is its active revision. */
  sessions: { prompts: family<number[], [session: string]>('session-prompts:'),
    /** R2 generation fence: the verified role-session record `Sessions.ensure` writes when it created the session through the setup path. */
    verified: family<{ generation: number; at: string }, [session: string]>('session-verified:') },
  /** Onboarding: the owner-private first-run draft, the pending two-step profile edit, and the controlled runtime binding records. */
  onboarding: {
    session: family<OnboardingSessionRecord, [ownerId: string]>('myfish:onboarding:session:'),
    pendingEdit: family<PendingProfileEditRecord, [ownerId: string]>('myfish:onboarding:pending-edit:'),
    /** T04 D4: the single runtime owner binding truth source; only the Web Owner API / pairing state machine may write it. */
    channelBindings: record<RuntimeOwnerBindingRecord>('myfish:onboarding:channel-bindings'),
    /** T04 D3: the single active five-minute 8-character pairing window. */
    pairingWindow: record<PairingWindowRecord>('myfish:onboarding:pairing-window'),
  },
  /** T05 workspace ledger key families; defined here so the controlled KV authority owns every row name. */
  workspaces: {
    record: family<WorkspaceLedgerRecord, [slug: string]>('myfish:workspaces:record:'),
    pendingTrash: family<PendingWorkspaceTrashRecord, [ownerId: string]>('myfish:workspaces:pending-trash:'),
  },
  /** Router: one-time file approvals, durably held in the same KV authority as the ticket ledger (R2 §8.3). */
  approvals: { request: family<import('./router/approval.ts').StoredApproval, [id: string]>('approval-request:') },
  /** Router: one-time tier-management codes, stored only by SHA-256 hash. */
  tierApproval: { request: family<import('./router/tier-management.ts').TierApprovalRecord, [codeHash: string]>('tier-approval:'),
    management: family<{ owner: string; conversation: string; source: 'qq'; updatedAt: string }, [owner: string]>('tier-management-conversation:') },
  /** Router: independent one-time project-creation approvals, stored only by SHA-256 hash. */
  projectApproval: { request: family<import('./router/project-management.ts').ProjectApprovalRecord, [codeHash: string]>('project-approval:'),
    byTrigger: family<{ codeHash: string; id: string; at: string }, [triggerId: string]>('project-approval-trigger:') },
  /** Router: tool-bundle approval codes, stored independently from file, tier, and project approvals. */
  toolApproval: { request: family<ToolApprovalRequestRecord, [codeHash: string]>('tool-approval:') },
  /** R3 artifacts: the immutable manifest view, its independent publication control, staging refs, and the archive quota. */
  artifacts: {
    manifest: family<import('./app/artifacts.ts').ArtifactManifestV1, [id: string]>('artifact-manifest:'),
    publication: family<import('./app/artifacts.ts').ArtifactPublicationV1, [id: string]>('artifact-publication:'),
    staging: family<import('./app/artifacts.ts').StagedRefV1, [id: string]>('artifact-staging:'),
    /** The deterministic sealed package of one manifest (fixed sort; its hash is bound into the delivery intent). */
    package: family<{ package_artifact_id: string; sha256: string; bytes: number; filename: string; mime: string }, [manifestId: string]>('artifact-package:'),
    blob: family<{ bytes: number; mime: string; at: string }, [sha256: string]>('artifact-blob:'),
    quota: record<{ archiveBytes: number; blobBytes: number; at: string }>('artifact-quota'),
    /** A8: the one-shot archive-quota threshold alert (raised once per crossing; cleared when usage drops back below). */
    quotaAlert: record<{ exceeded: boolean; at: string }>('artifact-quota-alert'),
    /** A8: staging copies whose cleanup FAILED — the durable ops todo list; a later successful release removes its entry. */
    stagingCleanupFailed: family<{ staging_id: string; bytes: number; failed_at: string }, [stagingId: string]>('artifact-staging-cleanup-failed:'),
    /** Per-ticket task document counter for the per-task artifact budget (R3 §3.3). */
    taskUsage: family<{ files: number; bytes: number; manifestIds: string[] }, [ticketId: string]>('artifact-task-usage:') },
  /** R3 channel capability evidence: the verified file capability of one source kind (contract §8.4). */
  channel: { capability: family<import('./app/artifacts.ts').ChannelCapabilitiesV1, [source: string]>('channel-capability:') },
  /** Router: durable admission barrier records, one per scope, in the same authority (R2 §8.4). */
  router: { admission: family<import('./router/admission.ts').AdmissionRecord, [scope: string]>('router-admission:'),
    /** D6: Brain triggers awaiting a decision or scheduled retry, grouped by logical role Session. */
    pendingTriggers: family<PendingTriggerRecord[], [logicalSessionId: string]>('router-pending-triggers:'),
    /** D4: bounded recent completed-ticket summaries for one audience logical session (newest first, max 5). */
    recentTicketSummaries: family<RecentTicketSummaryRecord[], [logicalSessionId: string]>('router-recent-tickets:'),
    /** D5: last activity time for one logical Brain or Dialogue role Session. */
    roleActivity: family<{ lastActivityAt: string }, [logicalSessionId: string]>('router-role-activity:'),
    /** E03 revocation chain: the persisted Session generation per logical role session; a swap is written BEFORE the next open so a restart never reuses a polluted transcript. */
    sessionGeneration: family<number, [logicalSession: string]>('router-session-generation:'),
    /** Content-free Diary/Expression fingerprints ever exposed to one exact role transcript; used to fence stale restores. */
    rolePromptMaterials: family<RolePromptMaterialManifest, [agentSession: string]>('router-role-prompt-materials:'),
    /** E03: the last trusted channel-policy snapshot (owner/group grants) observed from the host accessor; a removal revokes by diff. */
    channelPolicy: record<{ owner_ids: string[]; allowed_groups: string[] }>('router-channel-policy'),
    /** E03: durable source tombstone/watermark. A slice at or below this generation is never served, indexed or re-added, including after restart. */
    sourceTombstone: family<{ generation: number; revision: string | null; reason: string; at: string }, [source: string]>('router-source-tombstone:'),
    /** E03: durable real consumers of a source (other Sessions included), so a revocation after restart still fences them all. */
    sourceConsumers: family<{ consumers: string[]; at: string }, [source: string]>('router-source-consumers:'),
    /** E03: minimal durable source metadata (no slice text), so an end after restart still tombstones the exact revision. */
    sourceMeta: family<{ id: string; owner: string; audience: 'group' | 'private' | 'self'; groupId: string | null; revision: string; generation: number; at: string }, [source: string]>('router-source-meta:'),
    /** E03: retry marker written when a policy-outage generation bump could not be persisted; startup retries it before roles. */
    policyFence: family<{ at: string }, [logical: string]>('router-policy-fence:'),
    /** Bounded Dialogue replies awaiting append-only projection into the matching Brain logical session. */
    brainReplies: family<BrainReplyProjectionRow, [logical: string]>('router-brain-replies:'),
    /** D2 (#102): received-but-not-yet-dispatched intent, written in the channel receive transaction. */
    dispatchIntent: family<DispatchIntentRecord, [eventKey: string]>('router-dispatch-intent:'),
    /** D2 (#104): queue-refused dispatches awaiting bounded backoff. */
    retryQueue: family<QueueRetryRecord, [id: string]>('router-retry-queue:'),
    /** D2 (#104): exhausted retry records retained as durable dead letters. */
    deadLetter: family<DeadLetterRecord, [id: string]>('router-dead-letter:'),
    /** Event-level dedupe for one Worker-callback Brain wake (report revision or endedAt). */
    brainWake: family<{ readonly schema_version: 1; readonly at: string; readonly kind: 'report' | 'ended' }, [eventId: string]>('myfish:brain:wake:'),
    /** Event-level dedupe shared by a real progress notice and its fixed fallback. */
    brainNotify: family<{ readonly schema_version: 1; readonly at: string; readonly kind: 'notify' | 'fallback'; readonly receipt_id?: string },
      [eventId: string]>('myfish:brain:notify:'),
    /** One fixed local-project rejection notice per trigger. */
    brainProjectNotice: family<{ readonly schema_version: 1; readonly at: string; readonly code: string; readonly receipt_id: string },
      [triggerId: string]>('myfish:brain:project-notice:') },
  /** M34 单任务批次许可（R3 SnowLuma 详案 §5.3）：原 Store/KV 内的一条授权控制记录。 */
  m34: { permit: record<import('./app/m34-run-permit.ts').M34RunPermitV1>('m34-run-permit') },
  /** Schema 11 migration: legacy main-Session queues imported into the effect table. */
  queues: { relays: record<{ id: string; text: string }[]>('relay-queue'), unsubscribed: record<string[]>('subscription-results'),
    prompts: record<number | null>('prompt-notification'), settings: record<number | null>('settings-notification') },
  /** Per-Source resolved display names mapping a named ID (such as a Feishu chat ID) to its display name. */
  sources: { labels: family<Record<string, string>, [source: string]>('source-labels:') },
  /**
   * GitHub Source: notification cursor and pending retries; per-Issue/PR read cursor shared by notification and polled reads;
   * per-stream cursor, start times by kind, and ETag; default-branch CI state; and per-PR CI fingerprint and revision (`revision`
   * counts reported CI changes so each produces a distinct Trigger ID).
   */
  github: { since: record<string>('github-since'), retries: record<Record<string, Retry>>('github-retry'),
    cursor: family<string, [number: number]>('github-cursor:'),
    stream: family<{ since: string; started: Record<string, string>; etag?: string }, [stream: string]>('github-stream:'),
    branchCi: record<{ branch?: string; failures?: string[]; revision: number }>('github-branch-ci'),
    ci: family<{ fingerprint: string; revision: number }, [number: number]>('github-ci:') },
  /**
   * Feishu Source: known chats (`true` for direct messages); per-chat history cursor and active topics mapped from topic ID
   * to last-seen timestamp; and per-polled-thread seen message IDs and initialization flag.
   */
  feishu: { chats: record<Record<string, boolean>>('feishu-chats'), history: family<string, [chat: string]>('feishu-history:'),
    topics: family<Record<string, string>, [chat: string]>('feishu-history-threads:'),
    seen: family<string[], [thread: string]>('thread-seen:'), initialized: family<boolean, [thread: string]>('thread-initialized:') },
}
