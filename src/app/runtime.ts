/** Application composition root and lifecycle manager for dsh-superagent. */
import { Service, type Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { } from '@deepseek-ai/dsh-api-session-controller'
import type { } from '@deepseek-ai/dsh-session-persistence'
import type { } from '@deepseek-ai/dsh-workspace'
import type { } from '@deepseek-ai/dsh-permission-presets'
import type { } from '@deepseek-ai/dsh-system-prompt'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { } from '@deepseek-ai/dsh-skill'
import type { } from '@deepseek-ai/dsh-subprocess'
import type { BaseProfileFields, OnboardingProfileRecord, OnboardingStatus, OvSyncStatus, ProfileWriteAuthContext, ProfileWriteResult, SourceRef } from 'dsh-my-fish'
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { lockSync } from 'proper-lockfile'
import {
    executionRefOf, executionMatches, Engine, key, liveTicket, runningAssignment, latestAssignment, latestReport, reasonText, threadKey, ticketStage, DIRECT_MAX_DISPATCHES, DIRECT_MAX_TOOL_MS, ticketDeliveryMode,
    type ChannelRef, type DialogueRoleDeliveryBinding, type EngineForSettings, type ExecutionRef, type OutboundMessage, type ReceiveResult, type RoutePlan, type Ticket, type Trigger, type TriggerDisposition, UserError
} from '../core/index.ts'
import { allowedSender, policyVersion, ProjectNameSchema, settingsPolicy, type DialogueConfig, type JevSettings, type RoleModel } from '../policy.ts'
import { SourceRegistry } from '../sources/registry.ts'
import { eventKeyOf } from '../contract/schema-v1.ts'
import { Commands } from '../infra/commands.ts'
import type { Deployment, JevDeploymentConfig, Machine } from '../deployment.ts'
import { environmentOf, ticketEnvironment, type Variable } from './execution-environment.ts'
import { canonicalProjectDirectory, canonicalProjectsRoot, projectsRootRevision, resolveManagedProjectTarget } from './local-projects.ts'
import { resolveTier, tierRevision as tierRevisionOf, tierToolRefusal, type TierAuthorization } from './local-tiers.ts'
import {
    alignMissingLayers,
    auditFiveLayers,
    resolveEffectiveOwnerBinding,
    type EffectiveOwnerBinding,
    type FiveLayerAuditItem,
    type FiveLayerAuditInput,
    type MemoryAuthorityView,
    type StaticOwnerPolicyView,
} from './channel-binding.ts'
import {
    activePairingStatus,
    bindOwnerManual as bindOwnerManualRecord,
    cancelPairing as cancelPairingWindow,
    consumePairingAttempt,
    startPairing as startPairingWindow,
    type PairingAttemptResult,
} from './pairing.ts'
import {
    cancelTrashWorkspace,
    confirmTrashWorkspace,
    createManagedWorkspaceSilent,
    parseTrashConfirmationReply,
    proposeTrashWorkspace,
    purgeTrashedWorkspace as purgeTrashedWorkspaceDirectory,
    renderWorkspaceLedgerForBrain,
    unarchiveWorkspace,
    upsertWorkspaceLedger,
    type WorkspaceLedgerRecord,
    type WorkspaceKind,
    type WorkspaceUpdateInput,
} from './workspace-ledger.ts'
import { ToolApprovalBroker } from './tool-approvals.ts'
import { issueProjectApproval, type ProjectApprovalRecord } from '../router/project-management.ts'
import type { TierApplyResult } from '../router/tier-management.ts'
import type { SetupProblem } from '../setup.ts'
import { DshExecutor, sourceTrigger, ticketOfSession, triggerMessage, workerSessionId } from '../executor/dsh.ts'
import { ticketCard } from './cards.ts'
import { MasterAssessor } from './assessment.ts'
import { adjustBrainDecision, classifyWorkerFailure, environmentReportText, ENVIRONMENT_QUEUE_TEXT, isShortTaskResult, resolveReportDeliveryText, shouldDeliverReportAsText } from './intent.ts'
import { KV, type BrainReplyProjectionEntry, type BrainReplyProjectionRow, type DeadLetterRecord, type DispatchIntentDialogue,
    type DispatchIntentRecord, type DispatchIntentState, type PendingTriggerRecord, type QueueRetryKind, type QueueRetryRecord,
    type Key, type RecentTicketSummaryRecord, type ToolApprovalRequestRecord } from '../kv.ts'
import {
    advanceOnboarding, advanceToCollectingOnBind, beginOnboarding, buildOnboardingSkippedReply, detectProfileEditIntent, extractProfileFields,
    isOwnerPrivateActor, isSkipReply, isWorkInstruction, postBindOpeningMessage, resolvePendingProfileEdit, resumeOnboarding,
    type OnboardingSessionRecord, type OnboardingStep, type OwnerActorContext,
} from '../router/onboarding.ts'
import { Store } from './store.ts'
import { sanitizeOpenVikingSummary, sanitizeProgressText, sanitizeResultDeliveryText } from './redaction.ts'
import { evalsHealth } from './views/overview.ts'
import { executorLoad } from './views/tickets.ts'
import { TextCache } from './cache.ts'
import { Effects } from './effects.ts'
import { Prompts } from './prompts.ts'
import { registerHttp, type HttpHost } from './http.ts'
import type { LinkTarget } from './views/records.ts'
import { candidateCard, repliedTo, sourceLink, type LinkHost } from './links.ts'
import { eventNotice, followupNotice } from './notices.ts'
import { pullEndNotices } from '../sources/github-pull.ts'
import { HealthBoard } from '../infra/health.ts'
import { Outbox } from './outbox.ts'
import { QQ_SOURCE, type QqBridgeFileResult, type QqOnboardingDispatch, type QqOnboardingInput, type QqOnboardingIntake } from '../channel/qq-channel.ts'
import { Artifacts, inlineBase64WireBytes, readSealedReportText } from './artifacts.ts'
import { consumeMyFishFileApproval, createMyFishFileGate, hasB5FileSupplementMarker, MYFISH_FILE_MAX_BYTES, MYFISH_FILE_REGULAR_MAX_BYTES, myFishFileManifestExecutionCode, myFishFileOriginScopeCode, requestMyFishFileApproval } from './myfish-file-gate.ts'
import { createRound2TextReservation, hasRound2TextBudgetMarker } from './myfish-round2-text-budget.ts'
import { bindB6ActionTicket, claimB6ActionEvent, createB6ActionTextReservation, type B6ActionGrant, type B6ActionOwnerAuthority } from './myfish-b6-action-budget.ts'
import type { B6ModelBudget } from './myfish-b6-model-budget.ts'
import { m34PermitActive } from './m34-run-permit.ts'
import { bindM34Artifact, bindM34Ticket, createM34Gates, deliveryTargetDigest, parseM34RunPermit } from './m34-run-permit.ts'
import { Passes } from './passes.ts'
import { Setup } from './setup.ts'
import { feishuSettings } from '../sources/feishu.ts'
import { health, type Health, type SourceContext, type SourceHost } from '../sources/host.ts'
import { Sessions } from './sessions.ts'
import { Settings } from './settings.ts'
import { sourceContextOf, type SourceContextDeps } from './source-context.ts'
import type { ResourceHost } from './resources.ts'
import { mainTools, type MainToolsHost } from './tools/main.ts'
import { executorTools, type ExecutorToolsHost, type WorkerToolBundleRequest } from './tools/executor.ts'
import { issueToolBundleApproval, type ToolBundleApplyResult } from '../router/tool-bundle-management.ts'
import { classifyBundleRequest } from '../router/tool-bundle-policy.ts'
import { createUserMessage, type LlmCallConfig, type PreparedLlmCall } from '@deepseek-ai/dsh-llm'
import type { ImageAttachmentRef, ImageMediaType } from '@deepseek-ai/dsh-attachment'
import { z } from 'zod'
import { validateDialogueFinal, executionStateProjection } from '../core/replies.ts'
import { AdmissionBarrier, type AdmissionRecord, type AdmissionStore } from '../router/admission.ts'
import { Approvals, MYFISH_FILE_UPLOAD_ACTION, type FileDeliveryApprovalV1 } from '../router/approval.ts'
import { decide, acceptApproval, type Decision } from '../router/decide.ts'
import { RoleQueues } from '../router/role-queues.ts'
import { computeBubbleDelayMs, DialogueBargeInController, REACT_EMOJI_MAP, shouldInterruptDialogue, type ReactEmoji } from '../router/dialogue-turn-control.ts'
import { isRolePromptMaterialManifest, RoleSessions, type RoleOpenInput, type RolePromptMaterialManifest, type RoleSnapshot } from '../router/role-sessions.ts'
import { computeProfile, digestOf, type ToolProfile } from '../router/tool-profile.ts'
import { SessionIndex, type IndexEntry } from '../router/session-index.ts'
import { SourceDependencies } from '../router/source-dependencies.ts'
import { validateMyFishCoreShape, validateMyFishOwnerPort } from '../router/myfish-management.ts'
import type { ChannelPolicy } from '../channel/acl.ts'
import { createJevAdapter, jevRequestFields, type JevAdapterOptions } from '../router/jev-adapter.ts'
import { JEV_DEADLINE_MS_DEFAULT, type JevAudit, type JevSignalPort, type JevTransport } from '../router/jev-port.ts'
import { JEVAUDIT_MAX_ENTRIES, JevPersistedAudit, type JevAuditRecord } from '../router/jev-persisted-audit.ts'
import { configuredJevMode, createDynamicJevTransport, jevConfigProblem } from '../router/jev-openai-chat.ts'
import { createMyFishMemoryAuthority, MYFISH_POLICY_SCOPE, type AuthorityMaintenanceSessionScope, type AuthorityMaintenanceSource, type AuthorityMemoryScope, type AuthorityProvenanceSource, type MaintenanceSourceRef, type MaintenanceView, type MaintenanceWithdrawal, type MyFishMemoryAuthority } from '../router/myfish-memory-authority.ts'
import type { EnvironmentRuleView, MyFishOwnerPort, ProfileSyncResult, RestartOnboardingView } from './views/myfish.ts'
import type { MemoryControlPort, QqControlPort } from './views/console.ts'
import {
    MYFISH_TEST_DIRECTORY,
    TestDirectoryWatcher,
    type EnvironmentEvent,
    type EnvironmentIntakeResult,
    type TestDirectoryConfig,
} from '../sources/myfish-test-directory.ts'
import { randomUUID } from 'node:crypto'
import {
    createStickerConsolePort, StickerIngestService, StickerStore, STICKER_AUTO_FILL_MIN_TAG_COUNT, STICKER_MAX_IMAGE_BYTES,
    type StickerConsolePort, type StickerImage, type StickerRecord, type StickerVisionReview, type StickerVisionReviewRequest, type StickerVisionReviewer,
    type StickerWebCandidateInput,
} from '../stickers/index.ts'


/** Dispatch budget of one role turn (R2 §8.3): at most four real dispatches per logical session and decision turn.
 * Refused calls reserve too, so two malformed tool calls would otherwise leave no room to correct them inside the turn;
 * four keeps one retry pair while still bounding a runaway loop. The wall-time budget must cover real model round trips
 * inside the turn (a decision turn can wait on the provider for each step), so it matches the Eval's own timeout bound
 * instead of a sub-second local assumption; a turn that exceeds it fails closed. */
const ROLE_MAX_DISPATCHES = 4
const ROLE_MAX_ELAPSED_MS = 120_000
/** R4 real-run diagnosability: a role turn whose driver never reaches quiescence (a wedged `whenIdle`) is cancelled
 * after this bound so the role's serial tail (`roleTail`) can never stall every later turn of that session silently. */
const ROLE_TURN_IDLE_TIMEOUT_MS = 120_000
const BRAIN_PENDING_MAX_RETRIES = 3
const BRAIN_RETRY_BASE_MS = 1_000
/** D2 (#102): ordinary Dialogue chat is only recovered inside this post-receive window; older intents expire. */
const DIALOGUE_DISPATCH_WINDOW_MS = 5 * 60_000
/** D2 (#104): bounded exponential backoff for queue-refused dispatches before they become durable dead letters. */
const QUEUE_RETRY_MAX_ATTEMPTS = 5
const QUEUE_RETRY_BASE_MS = 1_000
const QUEUE_RETRY_MAX_DELAY_MS = 30_000
/** #101 D1: ordinary user trigger decisions and Worker/result callbacks use independent Brain queue lanes. */
const BRAIN_TRIGGER_LANE = 'trigger'
const BRAIN_CALLBACK_LANE = 'callback'
const BRAIN_COLD_IDLE_MS = 60 * 60_000
const DIALOGUE_COLD_IDLE_MS = 8 * 60 * 60_000
const ROLE_HISTORY_LIMIT = 16
/** T07/D10: the bounded progress-card patch accepted from `brain_decide` and `brain_progress_notify`. */
const WorkspaceUpdateSchema = z.object({
    title: z.string().max(48).optional(),
    goal: z.string().max(120).optional(),
    stage: z.string().max(48).optional(),
    summary: z.string().max(200).optional(),
    next_step: z.string().max(120).optional(),
    nextStep: z.string().max(120).optional(),
    status: z.enum(['active', 'paused', 'done', 'archived']).optional(),
}).strict()
/** 2026-11-21 real-run fix: a ticket is offered as a follow-up attach target only while it was active inside this window. */
const ATTACH_FOLLOWUP_WINDOW_MS = 30 * 60_000
/**
 * R3 §3.1: the tool profile of a direct execution round — the executor's own controlled surface. No shell, interpreter,
 * build or network tool is ever part of it: unverified capabilities stay closed, and the round's budget is the ticket's
 * durable direct budget (two dispatches, 10s of tool time for the WHOLE ticket).
 */
const TASK_TOOLS: readonly string[] = ['orchestrator_read', 'orchestrator_thread_unrelated', 'orchestrator_thread_follow', 'orchestrator_trigger_handback', 'orchestrator_report']
/** T05/D1: the complete Dialogue expression surface; all names are scope-local (registered by `decorateRole`). */
const DIALOGUE_TOOLS: readonly string[] = ['send_bubble', 'send_sticker', 'react_emoji', 'finish_turn']
/** T05/D2: a bounded single turn can never exceed its bubble quota plus one reaction and one finish call. */
const DIALOGUE_MAX_TOOL_DISPATCHES = 12
/** T07/D5: the read-only OpenViking memory tools (owner private and group Brain decision turns). */
const BRAIN_MEMORY_READ_TOOLS: readonly string[] = ['memory_search', 'memory_read']
/** T07/D5: the write/delete OpenViking memory tools (strictly owner-private real-human decision turns). */
const BRAIN_MEMORY_WRITE_TOOLS: readonly string[] = ['memory_remember', 'memory_forget']
/** T05 (#99): read-only sticker library tools (owner private and group Brain decision turns). */
const BRAIN_STICKER_READ_TOOLS: readonly string[] = ['sticker_list']
/** T05 (#99): sticker library write/ingest tools (strictly owner-private real-human decision turns). */
const BRAIN_STICKER_WRITE_TOOLS: readonly string[] = ['sticker_ingest_current_image', 'sticker_ingest_url', 'sticker_update_tags', 'sticker_delete']
/**
 * D4 (#59) / D5 (#60): the Brain's auxiliary tools. They are read-through context helpers (never terminal decisions):
 * they are projected to the single sentinel `{ brain_aux_op: true }`, never call `exec.concludeTurn()`, and are bounded
 * independently of the pending-trigger `brain_decide` slots. T07 extends this single list with the audience-gated
 * OpenViking memory tools (`memory_search` / `memory_read` / `memory_remember` / `memory_forget`), reusing the same
 * projection, digest-set membership, dispatch ledger and per-turn cap below.
 */
const BRAIN_AUX_TOOLS: readonly string[] = ['read_ticket_report', ...BRAIN_MEMORY_READ_TOOLS, ...BRAIN_MEMORY_WRITE_TOOLS,
    ...BRAIN_STICKER_READ_TOOLS, ...BRAIN_STICKER_WRITE_TOOLS]
/** At most six auxiliary tool calls in one Brain decision turn (the T07 memory tools share this same cap). */
const BRAIN_AUX_MAX_DISPATCHES = 6
/** T07/D5 per-tool auxiliary caps, checked in the same centralized reservation path (`memory_forget` ≤3 per turn). */
const BRAIN_AUX_PER_TOOL_MAX: Readonly<Partial<Record<string, number>>> = {
    memory_forget: 3,
    sticker_ingest_current_image: 2,
    sticker_ingest_url: 2,
    sticker_update_tags: 3,
    sticker_delete: 3,
}
/** T05 (#99): model-visible trigger images are bounded per turn (the channel accepts at most four). */
const MAX_MODEL_IMAGE_ATTACHMENTS = 4
/** T05 (#99): bounded anti-repeat memory for sticker selection (must stay above the per-tag candidate count). */
const STICKER_RECENT_GLOBAL_LIMIT = 16
const STICKER_RECENT_SESSION_LIMIT = 8
/** T07/D5 OpenViking memory tool bounds (enforced before the plugin/wire call). */
const MEMORY_SEARCH_DEFAULT_LIMIT = 8
const MEMORY_SEARCH_MAX_LIMIT = 20
const MEMORY_SEARCH_MAX_QUERY_CHARS = 500
const MEMORY_SEARCH_ABSTRACT_MAX_CHARS = 300
const MEMORY_READ_DEFAULT_MAX_CHARS = 4000
const MEMORY_READ_MAX_CHARS = 4000
const MEMORY_REMEMBER_MAX_CHARS = 2000
const MEMORY_CATEGORY_HINT_MAX_CHARS = 64
const MEMORY_URI_MAX_CHARS = 1024
const MEMORY_URI_UNSAFE_RE = /[\u0000-\u001f\u007f\\?#%*]/u
const MEMORY_SEGMENT_RE = /^[A-Za-z0-9_.@-]{1,128}$/u
const MEMORY_DIR_NAMES: ReadonlySet<string> = new Set(['profile', 'preferences', 'entities', 'events', 'experiences', 'trajectories'])
/** Keep durable diagnostics to stable error codes or class names; never persist arbitrary provider/tool messages. */
function taskErrorCode(error: unknown): string {
    if (error instanceof UserError) return error.code.replace(/[A-Z]/g, letter => `_${letter}`).toUpperCase()
    const message = error instanceof Error ? error.message : ''
    const code = /^([A-Z][A-Z0-9_]{0,79})(?::|$)/.exec(message)?.[1]
    return code ?? (error instanceof Error && /^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(error.name) ? error.name : 'UNKNOWN_ERROR')
}
/** The only text allowed when a Dialogue turn fails both times: fixed, sanitized, no task facts. */
export const DIALOGUE_FALLBACK = '（这条消息我暂时没能组织好回复。）'
/** #70 D3: the two explicit constraints every Dialogue notice prompt carries (no machine wording, no invented facts). */
const DIALOGUE_NOTICE_CONSTRAINTS = '不要用“已排队”“任务已受理”“工单”这类机器内部说法；仅当系统明确说明当前并发已满时才可以轻提排队等待，其他情况不要主动提等候或排队；不要编造结果、耗时、数字、路径、命令或堆栈。'
/** Structural default used by isolated hosts whose Store double does not expose settings (production always reads Settings). */
const DIALOGUE_RUNTIME_DEFAULTS: DialogueConfig = {
    toolLoopEnabled: true, maxBubblesPrivate: 4, maxBubblesGroup: 2, maxBubbleChars: 500,
    debounceCoalesceMs: 1500, debounceMaxWaitMs: 5000, typingEnabled: true,
    typingDebounceExtendEnabled: true, typingExtendMs: 1500,
    ackEmojiEnabled: false, ackDelayMs: 0,
}

/** Parse the Router's own conversation scope (`qq:<group|private>:<thread>`); anything else is not a revocable scope. */
function parseRevocationScope(scope: string): { kind: 'group' | 'private'; thread: string } | undefined {
    const match = /^qq:(group|private):(.+)$/u.exec(scope)
    return match === null ? undefined : { kind: match[1] as 'group' | 'private', thread: match[2]! }
}

function isBoundedIdentity(value: unknown, maxLength = 256): value is string {
    return typeof value === 'string' && value.length > 0 && value.length <= maxLength
        && value === value.trim() && !/[\s\p{Cc}]/u.test(value)
}

/** T07/D5: expose only bounded, non-sensitive plugin/error codes in memory tool results. */
function memoryErrorCode(value: unknown, fallback: string): string {
    return typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/u.test(value) ? value : fallback
}

/** T07/D5: one safe memory path segment (subject or peer id); never `.` or `..`. */
function isSafeMemoryId(value: string): boolean {
    return value !== '.' && value !== '..' && MEMORY_SEGMENT_RE.test(value)
}

/**
 * T07/D5: structural validation of one `viking://` memory URI: only `user/<subject>/memories/...` or
 * `user/<subject>/peers/<peer>/memories/...`; no traversal, glob, query, percent-encoding, backslash, trailing slash,
 * empty segment or root. `leafFile` additionally requires one concrete memory file leaf (never a directory bucket).
 */
function isMemoryUriShape(uri: unknown, leafFile: boolean): uri is string {
    if (typeof uri !== 'string' || uri.length === 0 || uri.length > MEMORY_URI_MAX_CHARS) return false
    if (MEMORY_URI_UNSAFE_RE.test(uri) || uri.endsWith('/')) return false
    const segments = uri.split('/')
    if (segments.length < 6 || segments[0] !== 'viking:' || segments[1] !== '' || segments[2] !== 'user') return false
    if (!isSafeMemoryId(segments[3] ?? '')) return false
    const tail = segments.slice(4)
    let rest: string[]
    if (tail[0] === 'memories') {
        rest = tail.slice(1)
    } else if (tail[0] === 'peers' && tail.length >= 4 && isSafeMemoryId(tail[1] ?? '') && tail[2] === 'memories') {
        rest = tail.slice(3)
    } else {
        return false
    }
    if (rest.length === 0) return false
    if (rest.some(segment => segment === '' || segment === '.' || segment === '..')) return false
    if (leafFile) {
        const leaf = rest[rest.length - 1] ?? ''
        if (MEMORY_DIR_NAMES.has(leaf) || !/\.[A-Za-z0-9]{1,16}$/u.test(leaf)) return false
    }
    return true
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
    const prototype = Object.getPrototypeOf(value)
    return prototype === Object.prototype || prototype === null
}

function hasExactObjectKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
    if (!isPlainObject(value)) return false
    const actual = Reflect.ownKeys(value)
    return actual.length === keys.length && keys.every(key => Object.hasOwn(value, key))
        && actual.every(key => typeof key === 'string' && keys.includes(key))
}

interface HostDefaultModelService { readonly currentSelection: () => unknown }

function trustedModelRoute(value: unknown, source: 'eval' | 'host' | 'brainModel' | 'dialogueModel' | 'models' | 'executor'): { provider: string; model: string; reasoningEffort?: string } {
    if (!isPlainObject(value)) throw new Error(`ROLE_MODEL_ROUTE_UNAVAILABLE:${source}:selection`)
    const { provider, model, reasoningEffort } = value
    if (!isBoundedIdentity(provider) || !isBoundedIdentity(model)) throw new Error(`ROLE_MODEL_ROUTE_UNAVAILABLE:${source}:provider-model`)
    if (reasoningEffort !== undefined && !isBoundedIdentity(reasoningEffort)) throw new Error(`ROLE_MODEL_ROUTE_UNAVAILABLE:${source}:reasoning-effort`)
    return { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) }
}

/** #46 D2: which configuration tier supplied one effective model route. */
export type ModelSource = 'sqlite' | 'yaml' | 'dsh-default'
/** #46 D2: the resolved effective route for one role (or `available:false` when no tier had a route to offer). */
export interface EffectiveModelRoute {
    readonly source: ModelSource
    readonly provider: string
    readonly model: string
    readonly reasoningEffort?: string
}
export type EffectiveRoleName = 'brain' | 'dialogue' | 'worker' | 'eval'
/** #46 D3: generic bridge file-payload shape passed to `sendRouterFile` (inline_base64 carries `contentBase64`, never a path). */
export type QqFileBridgePayload = { channel: 'private' | 'group'; conversation_id: string; path: string; name: string; client_msg_id: string;
    mode?: 'local_path' | 'inline_base64'; contentBase64?: string; content_base64?: string }
/** #46 D9: the redacted result of the controlled bridge file-capability probe (never a secret or absolute path). */
export interface QqFileCapabilityProbeResult {
    readonly ok: boolean
    readonly connected: boolean
    readonly routerOnly: boolean
    readonly modes: readonly ('inline_base64' | 'local_path')[]
    readonly maxInlineBytes?: number
    readonly maxFileBytes?: number
    readonly implementation: string
    readonly code?: string
}
/** #46 D9: the host-only QQ private file seam installed by the composition root when the bridge is present. */
export type QqFileCapabilityProbe = () => Promise<QqFileCapabilityProbeResult>
export type QqFileCapabilityTransport = { probe: QqFileCapabilityProbe; sendFile: (payload: QqFileBridgePayload) => Promise<QqBridgeFileResult> }

function hostDefaultModelRoute(ctx: Context): { provider: string; model: string; reasoningEffort?: string } {
    const service = ctx.get('agentDefaultModel' as never) as HostDefaultModelService | undefined
    if (typeof service !== 'object' || service === null || typeof service.currentSelection !== 'function') {
        throw new Error('ROLE_MODEL_ROUTE_UNAVAILABLE:host:agentDefaultModel')
    }
    let selection: unknown
    try { selection = service.currentSelection() } catch (error) {
        throw new Error('ROLE_MODEL_ROUTE_UNAVAILABLE:host:selection', { cause: error })
    }
    return trustedModelRoute(selection, 'host')
}

function isRuntimeSourceMeta(value: unknown, id: string): value is RuntimeSourceMeta {
    if (!hasExactObjectKeys(value, ['id', 'owner', 'audience', 'groupId', 'revision', 'generation', 'at'])) return false
    return value.id === id && isBoundedIdentity(value.owner, 128)
        && (value.audience === 'group' || value.audience === 'private' || value.audience === 'self')
        && (value.groupId === null || isBoundedIdentity(value.groupId, 256))
        && isBoundedIdentity(value.revision, 256)
        && Number.isSafeInteger(value.generation) && (value.generation as number) >= 1
        && isBoundedIdentity(value.at, 64)
}

function isProvenanceSourceRow(value: unknown): value is ProvenanceSourceRow {
    if (!hasExactObjectKeys(value, ['source_id', 'revision', 'generation', 'registered_at'])) return false
    return isBoundedIdentity(value.source_id, CANONICAL_SOURCE_ID_MAX_LENGTH)
        && isBoundedIdentity(value.revision, 256)
        && Number.isSafeInteger(value.generation) && (value.generation as number) >= 1
        && isBoundedIdentity(value.registered_at, 64)
}

function isScopeProvenanceRow(value: unknown, scopeId: string): value is ScopeProvenanceRow {
    if (!hasExactObjectKeys(value, ['schema_version', 'scope_id', 'owner_id', 'active', 'updated_at'])) return false
    if (value.schema_version !== 1 || value.scope_id !== scopeId || !isBoundedIdentity(value.owner_id, 128)
        || !isBoundedIdentity(value.updated_at, 64) || !Array.isArray(value.active)
        || value.active.length === 0 || value.active.length > MEMORY_PROVENANCE_WINDOW) return false
    if (!value.active.every(entry => isProvenanceSourceRow(entry))) return false
    const ids = new Set<string>()
    for (const entry of value.active) {
        if (ids.has(entry.source_id)) return false
        ids.add(entry.source_id)
    }
    return true
}

function isScopeWithdrawalRow(value: unknown, scopeId: string): value is ScopeWithdrawalRow {
    if (!hasExactObjectKeys(value, ['schema_version', 'owner_id', 'scope_id', 'at'])) return false
    return value.schema_version === 1 && value.scope_id === scopeId && isBoundedIdentity(value.owner_id, 128)
        && isBoundedIdentity(value.at, 64)
}

function exactAudience(value: unknown, kind: 'private' | 'group', conversationId: string): boolean {
    if (!isPlainObject(value)) return false
    const keys = Reflect.ownKeys(value)
    if (kind === 'private') return keys.length === 1 && keys[0] === 'kind' && value.kind === 'owner_private'
    return keys.length === 2 && keys.includes('kind') && keys.includes('id')
        && value.kind === 'group' && value.id === conversationId
}

/**
 * R4 §9: deterministic local de-identification before ANY Jev exposure. Links, absolute paths, long digit runs
 * (ids/phones) and control characters are removed; the result is capped at the contract's 1024 Unicode characters.
 * Nothing here is a privacy proof — it is the minimum filter the adapter requires before its own length gate.
 */
export function jevSafeInput(text: string): string {
    const cleaned = text
        .replace(/https?:\/\/\S+/gu, ' ')
        .replace(/[A-Za-z]:\\[^\s]+/gu, ' ')
        .replace(/\/(?:[\w.-]+\/)+[\w.-]+/gu, ' ')
        .replace(/\d{5,}/gu, ' ')
        .replace(/[\u0000-\u001f\u007f]/gu, ' ')
        .replace(/\s+/gu, ' ')
        .trim()
    return [...cleaned].slice(0, 1024).join('')
}
const JEV_BYPASS_SENSITIVE = /(?:帮我|请帮|帮忙|任务|工单|项目|执行|处理|完成|创建|新建|修改|编辑|删除|写入|生成|总结|汇总|翻译|解释|计算|比较|计划|安排|排查|检查|查找|查询|搜索|下载|上传|安装|部署|构建|测试|修复|运行|提交|推送|审批|批准|拒绝|授权|权限|提权|管理|设置|配置|开始|继续|停止|取消|撤销|同意|审核|\b(?:please|can you|could you|would you|help me|i need you to|task|ticket|project|execute|deploy|install|build|test|fix|delete|create|update|modify|write|summari[sz]e|translate|explain|analy[sz]e|calculate|draft|review|plan|compare|convert|schedule|look up|send|share|email|organize|book|search|download|upload|commit|push|approve|approval|authorize|permission|grant|revoke|admin)\b)/iu
const JEV_BYPASS_CROSS_TURN = /(?:刚才|之前|上次|上一轮|上一条|前面|前一个|那个|这个|它|那件事|接着|再来|如上|按照|根据|回复|引用|你刚才|我刚才|\b(?:previous|earlier|above|that|those|it|them|continue|again|follow[ -]?up|same|last time|as before)\b)/iu
function jevBypassTriggerSafe(trigger: Trigger): boolean {
    if (trigger.human !== true || trigger.channel === undefined) return false
    const meta = trigger.meta as Record<string, unknown> | undefined
    if (meta?.control === true || meta?.approval !== undefined || meta?.command !== undefined
        || meta?.management === true || meta?.controlTarget !== undefined) return false
    if (['reply_to', 'replyTo', 'quoted_message_id', 'quote', 'reference'].some(key => meta?.[key] !== undefined)) return false
    const text = trigger.text.trim()
    if (text === '' || /^\s*(?:\/|!|#)/u.test(text)) return false
    if (/^\s*(?:管理|审批|批准|拒绝|授权|权限|提权|设置|配置|停止|取消|撤销)(?:\s|$)/u.test(text)) return false
    return !JEV_BYPASS_SENSITIVE.test(text) && !JEV_BYPASS_CROSS_TURN.test(text)
}
/** The conversation scope of a logical role session (`brain:group:<thread>` / `dialogue:private:<thread>`). */
function scopeOfLogical(logical: string): string | undefined {
    const match = /^(?:brain|dialogue):(group|private):(.+)$/u.exec(logical)
    return match === null ? undefined : `qq:${match[1]}:${match[2]}`
}
function brainLogicalOfDialogue(logical: string): string | undefined {
    const match = /^dialogue:(group|private):(.+)$/u.exec(logical)
    return match === null ? undefined : `brain:${match[1]}:${match[2]}`
}
const BRAIN_REPLY_PROJECTION_LIMIT = 20

/** The core plugin's read-only identity snapshot (Brain/Dialogue prompt sections and revisions; R4 adds diary projection). */
export interface RoleSnapshotSource {
    snapshot(input: { role: 'brain' | 'dialogue'; audience: 'group' | 'private' | 'task'; at: string; basePromptOverride?: string }): {
        readonly revision: string
        readonly personaRevision: string
        readonly diaryRevision: string
        readonly moodRevision: string
        readonly moodAsOf: string | null
        readonly audience: 'group' | 'owner_private' | 'task_private'
        readonly diary: readonly { readonly entry_id: string; readonly at: string; readonly text: string }[]
        readonly expressionSamples?: readonly { readonly sample_id: string; readonly text: string }[]
        readonly sections: readonly { readonly id: string; readonly text: string }[]
        readonly personaSources?: readonly { readonly ref: { readonly id: string; readonly revision: string; readonly generation: number; readonly audience: 'group' | 'owner_private' | 'task_private'; readonly purpose: string }; readonly owner: string; readonly policy_epoch: number }[]
    }
}
interface RoleBudget {
    dispatches: number
    startedAt: number
    argsDigest: string
    epoch: number
    /** D4/D5: auxiliary tool calls already reserved in this turn (reset by `brainTurn`, capped at six). */
    auxDispatches: number
    /** D5: per-tool auxiliary counts for tools with a tighter cap than the shared six-call ceiling. */
    auxToolDispatches: Map<string, number>
    /** True for a real decision turn, whose dispatch ceiling includes the auxiliary allowance. */
    auxEnabled: boolean
}
interface BrainCallback {
    readonly eventId: string
    readonly ticketId: string
    readonly assignmentId?: string
    readonly state: string
    readonly summary: string
    readonly nextAction?: string
    readonly channel: ChannelRef
    readonly documentKind?: string
    /** #47 D6: the de-identified failure category for a Worker `failed` callback (never the raw failure text). */
    readonly failureCategory?: string
    /** #48 D7: the de-identified short result text of a `result_delivery` callback; Dialogue relays it naturally. */
    readonly resultDeliveryText?: string
    /** #48 D7: the ticket title (never a path) carried into the Dialogue result relay. */
    readonly title?: string
    /** #48 D10: a file-capability-gated long-document/attachment delivery whose approval card is withheld; the notice degrades to a summary. */
    readonly gatedFile?: boolean
    /** #48 D8: the fixed file-delivery failure receipt text (approval approved but the Outbox gate refused/failed). */
    readonly deliveryFailure?: string
    consumed?: boolean
}
interface BrainDecisionResult {
    readonly trigger: Trigger
    readonly kind: 'accept' | 'attach' | 'stop' | 'ignore' | 'request_project' | 'workspace_update' | 'request_trash_workspace' | 'deliver_artifact'
    readonly ticketId?: string
    readonly decisionBasis?: string
    readonly memorySummary?: string
    readonly includeMemorySummary?: boolean
    readonly chatOnlyHandoff?: boolean
    readonly suppressDialogue?: boolean
    /** D10: the progress card written by a workspace_update, carried into the Dialogue handoff. */
    readonly workspace?: { readonly slug: string; readonly title: string; readonly status: string }
}
interface BrainJob {
    readonly trigger: Trigger; readonly triggers: readonly Trigger[]
    readonly scope: string; readonly logicalSessionId: string; readonly control: boolean
    readonly controlTargets?: ReadonlyMap<string, string>
    readonly attachTargets?: ReadonlyMap<string, string>
    readonly decisionResults: Map<string, BrainDecisionResult>
    /** The unique ticket the Router resolved for a stop command; a model-chosen ticket id is never used. */
    readonly controlTarget?: string
    /** The one live ticket on this message's exact channel; attach is allowed only to it (none/several -> refused). */
    readonly attachTarget?: string
    decided: boolean; terminal: boolean
    /** The ticket this decision created, when it was an accept that produced one; the Router drives its direct execution round. */
    ticketId?: string
    /** The decision kind the model recorded via brain_decide; `ignore` of a human chat hands expression to Dialogue. */
    decisionKind?: 'accept' | 'attach' | 'stop' | 'ignore' | 'request_project' | 'workspace_update' | 'request_trash_workspace' | 'deliver_artifact'
    /** A group task with no verified private target is refused without a group-visible explanation. */
    suppressDialogue?: boolean
    chatOnlyHandoff?: boolean
    /** Concise decision basis the Brain supplied for the handoff (never its raw reasoning). */
    decisionBasis?: string
    /** Whether the Brain explicitly asked to carry this turn's filtered OV summary into Dialogue. */
    includeMemorySummary?: boolean
    /** Filtered, bounded OV summary from this Brain turn, only kept for an authorized handoff. */
    memorySummary?: string
    /** A trusted Worker callback turn; its prompt is a controlled event, never a user message. */
    readonly callback?: BrainCallback
    /** The Session generation this job is admitted under; a revocation bump invalidates it (E03). */
    generation: number
}
interface DialogueHandoff {
    readonly at: string
    readonly decisionBasis?: string
    readonly memorySummary?: string
    readonly messages?: readonly { readonly at: string; readonly text: string }[]
    /** D10: the workspace card facts (title/status, never a path) the Dialogue turn should confirm. */
    readonly workspace?: { readonly slug: string; readonly title: string; readonly status: string }
}
/** #48 D7: a controlled `result_delivery` handoff — the (de-identified) result text a short task hands to Dialogue for natural relay. */
export interface ResultDeliveryHandoff {
    readonly ticketId: string
    readonly title?: string
    readonly text: string
    /** `group` relay keeps the 1–2 bubble group quota; `private` allows 1–3 bubbles. */
    readonly audience: 'group' | 'private'
}
interface RoleHistoryEntry {
    readonly id: string
    readonly at: string
    readonly kind: 'user' | 'reply'
    readonly text: string
}
/** #71: every Dialogue turn opens the one unified `chat` session of its channel/audience and generation. */
interface DialogueJob {
    readonly trigger: Trigger
    readonly logicalSessionId: string
    readonly scope: string
    readonly audience: 'group' | 'private' | 'task'
    readonly prompt: string
    readonly receiptId: string
    readonly kind: 'reply' | 'acknowledgement' | 'notice'
    /** #48 D7: the controlled result_delivery callback (Brain → Dialogue) that may split into 1–3 private / 1–2 group bubbles. */
    readonly resultDelivery?: ResultDeliveryHandoff
    /** Where the message is sent; an acknowledged group task's acknowledgement goes to the owner's private channel. */
    readonly channel?: ChannelRef
    readonly ticketId?: string
    /** #79 T04/D4: the same-audience human ticket whose first Dialogue user message binds its origin's inbound capture. */
    readonly captureOriginTicketId?: string
    readonly execution?: { ticketId: string; assignmentId: string; ownerEpoch: number }
    /** B04: only a genuine mouth failure uses this fixed desensitized text; the composed output always wins. */
    readonly fallbackText?: string
    /** R4 §6.2: this turn delivers a real inbound, so its user message becomes a canonical capture binding. */
    readonly captureInbound?: boolean
    /** A Jev chat-bypass turn: if it fails before any Outbox receipt exists, fall back to Brain instead of losing the reply. */
    readonly bypass?: boolean
    /** D3: trusted QQ source message id used to bind `react_emoji`; the model never supplies it. */
    sourceEventId?: string
    /** The Session generation this job is admitted under; a revocation bump invalidates it (E03). */
    generation: number
}

/** T05/D4: one accepted plain-chat input waiting in the Dialogue debounce window. */
interface DialogueQueueInput {
    readonly trigger: Trigger
    readonly clarification: boolean
    readonly handoff?: DialogueHandoff
    readonly bypass: boolean
}

/** T05/D4: one bubble actually handed to the unique Outbox during a Dialogue tool turn. */
interface DialogueToolSentBubble {
    readonly receiptId: string
    readonly text: string
    /** Bubble position in this turn; parallel tool calls claim it synchronously before any await. */
    readonly index: number
}

/**
 * T05/D1–D5: the per-turn state behind the three scope-local Dialogue tools. It lives in the Runtime (not in the profile
 * closure) because a role Session is reused across turns; every `dialogueTurn` installs a fresh state and clears it in
 * `finally`, so a stale tool call can never write into a later turn.
 */
interface DialogueToolTurnState {
    readonly logicalSessionId: string
    readonly job: DialogueJob
    readonly roleInput: RoleOpenInput
    readonly handle: { readonly agentSessionId: string }
    readonly agent: Agent
    readonly controller: AbortController
    readonly maxBubbles: number
    readonly maxBubbleChars: number
    readonly maxSteps: number
    /** Task notices are one complete bubble, never `silent`. */
    readonly notice: boolean
    /** #48 D7: result delivery allows 1–3 (private) / 1–2 (group) bubbles and visible facts; a plain notice stays 1 bubble. */
    readonly resultDelivery: boolean
    readonly allowSilent: boolean
    readonly typingEnabled: boolean
    readonly typingChannel: 'private' | 'group' | 'task'
    bubbles: number
    /** T05 (#99): stickers claimed in this turn; the hard limit is one. */
    stickers: number
    /** Next bubble index claimed synchronously; parallel tool calls must not all observe the same count. */
    nextBubbleIndex: number
    /** Serial tail of the bubble pipeline: bubble i waits for i-1 before typing/waiting/emitting. */
    bubbleTail: Promise<void>
    /** Attempts are capped by `emojis`; only a bridge-confirmed success counts for the emoji-only fallback decision. */
    emojis: number
    emojiSuccesses: number
    steps: number
    /** Session event count when this turn was installed, so capture binding cannot read an older turn's assistant message. */
    turnEventStart: number
    interrupted: boolean
    concluded: boolean
    typingStarted: boolean
    readonly sent: DialogueToolSentBubble[]
    /** Assistant message id that carried each tool call -> the bubbles it produced (D8 multi-bubble binding). */
    readonly captureByMessage: Map<string, string[]>
}

export interface DialogueBridgePorts {
    sendInputStatus(payload: { channel: 'private' | 'group'; conversation_id: string; event_type: 'typing' | 'stop' }): Promise<{ ok?: boolean; code?: string }>
    sendEmojiLike(payload: { channel: 'private' | 'group'; conversation_id: string; message_id: string; emoji_id: string }): Promise<{ ok?: boolean; code?: string; message_id?: string }>
}

/** T05/D5: the trusted inbound facts the QQ channel hands to the Router for Barge-in. */
export interface DialogueHumanInboundSignal {
    readonly channel: 'private' | 'group'
    readonly conversationId: string
    readonly mentionedBot: boolean
    readonly replyToBot: boolean
    readonly human: boolean
}

/** T05/D1: task notices are exactly one full bubble and may never end silently; #48 D7 result_delivery is a controlled exception. */
function isDialogueNotice(job: DialogueJob): boolean {
    return job.kind !== 'reply' && job.resultDelivery === undefined
}

/** Feishu marks a direct chat with `address.direct:'true'` and no `kind`; QQ uses `kind:'private'`. */
function isPrivateChannel(channel: { readonly address: { readonly kind?: string; readonly direct?: string } }): boolean {
    return channel.address.kind === 'private' || channel.address.direct === 'true'
}

/** T05/D1/D7: the ordinary-chat bubble quota; notices are capped at one regardless of audience, result_delivery keeps 1–3 private / 1–2 group. */
export function dialogueBubbleLimit(
    settings: { readonly maxBubblesPrivate: number; readonly maxBubblesGroup: number },
    audience: 'group' | 'private' | 'task', notice: boolean, resultDelivery = false,
): number {
    if (notice) return 1
    const cap = audience === 'group' ? Math.min(2, settings.maxBubblesGroup) : Math.min(3, settings.maxBubblesPrivate)
    return resultDelivery ? cap : audience === 'group' ? settings.maxBubblesGroup : settings.maxBubblesPrivate
}

/** D4: truncation is chosen over rejection so one over-long model sentence cannot discard the whole reply. */
export function truncateDialogueBubble(text: string, maxChars: number): string {
    const characters = Array.from(text)
    return characters.length <= maxChars ? text : characters.slice(0, maxChars).join('')
}

/** D4: the independent Outbox intent id of one bubble (the assistant message keeps its single capture binding). */
export function dialogueBubbleReceiptId(turnReceiptId: string, index: number): string {
    return `${turnReceiptId}:b${index}`
}

/** D3: resolve only the verified semantic names; a raw face id is never accepted from the model. */
export function resolveDialogueReaction(value: unknown): { emoji: ReactEmoji; emojiId: string } | undefined {
    if (typeof value !== 'string' || !Object.hasOwn(REACT_EMOJI_MAP, value)) return undefined
    const emoji = value as ReactEmoji
    return { emoji, emojiId: REACT_EMOJI_MAP[emoji] }
}

/** D1: every tool-loop Dialogue turn carries the same closed expression protocol (notices are stricter). */
function dialogueToolProtocol(dialogue: DialogueConfig, notice: boolean, resultDelivery = false, group = false): string {
    if (notice) {
        return '\n本轮是任务通知：必须使用 send_bubble 工具发送恰好 1 条完整短句；禁止 finish_turn({mode:"silent"})；不要直接输出裸文本。'
    }
    if (resultDelivery) {
        const maxPrivate = Math.min(3, dialogue.maxBubblesPrivate)
        const maxGroup = Math.min(2, dialogue.maxBubblesGroup)
        return `\n本轮是任务结果交付：请用 send_bubble({text}) 分条自然口语化转述给定结果（私聊 1–${maxPrivate} 条、群聊 1–${maxGroup} 条，每条不超过 ${dialogue.maxBubbleChars} 字）；忠实转述要点、关键数据和来源链接，不编造事实或链接。结束时调用 finish_turn({mode:'done'})。不要直接输出裸文本。`
    }
    // #94 D3: `react_emoji` is a group-only expression; private chats always answer with natural text bubbles.
    if (group) {
        return `\n本轮必须使用工具表达：用 send_bubble({text}) 分条回复（普通闲聊私聊最多 ${dialogue.maxBubblesPrivate} 条、群聊最多 ${dialogue.maxBubblesGroup} 条，每条不超过 ${dialogue.maxBubbleChars} 字）；可先 react_emoji 再 send_bubble，或 react_emoji + finish_turn({mode:'silent'}) 只贴表情；需要表情包时用 send_sticker({tag}) 从给定可用标签中选一张（单轮最多 1 张）；结束时调用 finish_turn({mode:'done'|'silent'})。不要直接输出裸文本。`
    }
    return `\n本轮必须使用工具表达：用 send_bubble({text}) 分条回复（普通闲聊私聊最多 ${dialogue.maxBubblesPrivate} 条、群聊最多 ${dialogue.maxBubblesGroup} 条，每条不超过 ${dialogue.maxBubbleChars} 字）；需要表情包时用 send_sticker({tag}) 从给定可用标签中选一张（单轮最多 1 张）；直接使用 send_bubble 回复，结束时调用 finish_turn({mode:'done'})。不要直接输出裸文本。`
}

/**
 * T05/D5 (#99): the ONLY sticker information injected into Dialogue — compact tag names from
 * `StickerStore.listAvailableTags()`. Filenames, paths, counts and full manifests never enter the prompt.
 */
export function dialogueStickerTagPrompt(tags: readonly string[]): string {
    const unique: string[] = []
    for (const raw of tags) {
        if (typeof raw !== 'string') continue
        const tag = raw.trim()
        if (tag === '' || unique.includes(tag)) continue
        unique.push(tag)
        if (unique.length >= 40) break
    }
    if (unique.length === 0) return '\n当前暂无可用表情包标签（不要调用 send_sticker）。'
    return `\n当前可用表情包标签（仅写标签名，供 send_sticker 选择；单轮最多 1 张）：${unique.join('、')}。`
}

/** T05/D6 (#99): only direct HTTPS image URLs are candidate auto-fill material; SSRF checks still run in ingest. */
function isHttpsStickerImageUrl(raw: string): boolean {
    try {
        const url = new URL(raw)
        return url.protocol === 'https:' && /\.(?:png|jpe?g|gif|webp)$/iu.test(url.pathname)
    } catch { return false }
}

/** T05 (#99): parse the reviewer's closed JSON reply; malformed output yields `{}` (tag fallback / quality rejection). */
function parseStickerReviewText(text: string): StickerVisionReview {
    const trimmed = text.trim()
    const start = trimmed.indexOf('{')
    const end = trimmed.lastIndexOf('}')
    if (start < 0 || end <= start) return {}
    try {
        const parsed: unknown = JSON.parse(trimmed.slice(start, end + 1))
        if (!isPlainObject(parsed)) return {}
        const approved = typeof parsed.approved === 'boolean' ? parsed.approved : undefined
        const tags = Array.isArray(parsed.tags) ? parsed.tags.filter((tag): tag is string => typeof tag === 'string') : undefined
        return { ...(approved === undefined ? {} : { approved }), ...(tags === undefined ? {} : { tags }) }
    } catch { return {} }
}

/** T05 (#99): validate one controlled `trigger.meta.attachments[]` entry (owner-private image reference, never a path). */
function controlledImageAttachmentRef(raw: unknown): ImageAttachmentRef | undefined {
    if (!isPlainObject(raw)) return undefined
    const { attachmentId, mediaType, bytes, width, height } = raw
    if (typeof attachmentId !== 'string' || attachmentId.trim() === '' || attachmentId.length > 256) return undefined
    if (mediaType !== 'image/png' && mediaType !== 'image/jpeg' && mediaType !== 'image/gif' && mediaType !== 'image/webp') return undefined
    if (typeof bytes !== 'number' || !Number.isSafeInteger(bytes) || bytes <= 0 || bytes > STICKER_MAX_IMAGE_BYTES) return undefined
    if (typeof width !== 'number' || !Number.isSafeInteger(width) || width <= 0 || width > 8192) return undefined
    if (typeof height !== 'number' || !Number.isSafeInteger(height) || height <= 0 || height > 8192) return undefined
    return {
        attachmentId: attachmentId as ImageAttachmentRef['attachmentId'], mediaType,
        bytes, width, height,
    }
}

/** T05 (#99): controlled image references attached to one trigger, paired with the channel's ordinary/image kind. */
function controlledTriggerImages(trigger: Trigger): { ref: ImageAttachmentRef; ordinary: boolean }[] {
    const meta = trigger.meta
    const attachments = isPlainObject(meta) && Array.isArray(meta.attachments) ? meta.attachments : []
    const kinds = isPlainObject(meta) && Array.isArray(meta.image_kinds) ? meta.image_kinds : []
    const images: { ref: ImageAttachmentRef; ordinary: boolean }[] = []
    for (let index = 0; index < attachments.length && images.length < MAX_MODEL_IMAGE_ATTACHMENTS; index += 1) {
        const ref = controlledImageAttachmentRef(attachments[index])
        if (ref === undefined) continue
        const kind = kinds[index]
        images.push({ ref, ordinary: kind === undefined || kind === 'image' })
    }
    return images
}

/** T05 (#99): compact, path-free view of one sticker record for model-facing tool results. */
function compactStickerRecord(record: StickerRecord): Record<string, unknown> {
    return {
        id: record.id, tags: [...record.tags], mime: record.mime, bytes: record.bytes,
        source: record.source, createdAt: record.createdAt, lastSentAt: record.lastSentAt,
    }
}

/** Invoke DSH's native `exec.concludeTurn()` when the host provides it (older harnesses and fixtures may not). */
function concludeToolTurn(exec: ToolRunContext): void {
    try { (exec as { concludeTurn?: () => void }).concludeTurn?.() } catch { /* a concluded turn must not throw from plumbing */ }
}

/** The assistant text produced after `from` events plus its DSH message id, or an empty answer. */
function assistantMessageSince(agent: Agent, from: number): { text: string; messageId: string | null } {
    const events = agent.session.snapshotEvents().slice(from).filter(event => event.type === 'assistant/message')
    const last = events.at(-1)
    if (last?.type !== 'assistant/message') return { text: '', messageId: null }
    const text = last.data.message.content.filter(block => block.type === 'text').map(block => block.text).join('\n').trim()
    const id = (last.data.message as { id?: unknown }).id
    return { text, messageId: typeof id === 'string' && id !== '' ? id : null }
}

function messageText(content: unknown): string {
    if (typeof content === 'string') return content
    if (!Array.isArray(content)) return ''
    return content.flatMap(block => block && typeof block === 'object' && (block as { type?: unknown }).type === 'text'
        && typeof (block as { text?: unknown }).text === 'string' ? [(block as { text: string }).text] : []).join('\n')
}

const BRAIN_PROGRESS_FALLBACK = '任务状态有更新，请以任务记录中的最新状态为准。'
const BRAIN_PROJECT_MISSING_FALLBACK = '这个本地任务没有派发：当前没有可用的已登记本地项目，请先在管理面板登记项目名和绝对目录后重试。'
/** #48 D10: fixed, de-identified failure notice when a Worker task fails (the owner-private wording names the category). */
const BRAIN_FAILURE_FALLBACK = '这个任务没有完成：执行过程中出现异常。可以稍后重试或查看任务记录。'
const BRAIN_FAILURE_FALLBACK_GROUP = '这个任务这次没有完成，可以稍后重试或查看任务记录。'
/** #48 D10: fixed summary text emitted when the QQ private file capability is not enabled; Dialogue may paraphrase it. */
const BRAIN_FILE_GATED_FALLBACK = '完整文档或附件已封存在控制台，可在「QQ 渠道」开启文件上传后再外发。'
/** #48 D10: fixed redacted receipt when an approved file delivery is still blocked or fails in the Outbox. */
const BRAIN_DELIVERY_FAILED_FALLBACK = '文件没有发出去：QQ 文件上传能力未开启或校验未通过，文件仍封存在控制台，可在「QQ 渠道」检查后重新发送。'
/** #48 D7: the system instruction that makes a Dialogue turn relay a short result naturally (1–3 private / 1–2 group bubbles). */
const RESULT_DELIVERY_INSTRUCTION = '本轮是任务结果交付：请用自然口语（按你的日常说话风格）如实转述下面给出的结果要点、关键数据和来源链接；不要编造事实、数字或链接，不要提绝对路径或内部细节。'
/** #46 D3: persist the last observed model signature per logical Brain/Dialogue session, keyed by role. */
const ROLE_MODEL_SIGNATURE_PREFIX = 'myfish:router:role-model-signature:'

function openVikingSummaryFromEvents(events: readonly { type?: string; data?: unknown }[]): string | undefined {
    const chunks: string[] = []
    for (const event of events) {
        if (event?.type !== 'user/message' && event?.type !== 'plugin/message') continue
        const data = event.data as { message?: unknown; source?: unknown; content?: unknown } | undefined
        const message = event.type === 'plugin/message' ? (data?.message ?? data) : data
        if (message === null || typeof message !== 'object') continue
        const source = (message as { source?: { kind?: unknown; plugin?: unknown } }).source
        const kind = typeof source?.kind === 'string' ? source.kind : ''
        const plugin = typeof source?.plugin === 'string' ? source.plugin : ''
        if (kind !== 'plugin:openviking-memory' && plugin !== 'openviking-memory') continue
        const text = messageText((message as { content?: unknown }).content)
        for (const match of text.matchAll(/<openviking-context\b[^>]*>([\s\S]*?)<\/openviking-context>/giu)) {
            if (match[1]?.trim()) chunks.push(match[1].trim())
        }
    }
    if (chunks.length === 0) return undefined
    return sanitizeOpenVikingSummary(chunks.join('\n\n')).slice(0, 1200)
}

/**
 * R4 §6.2: durable canonical-capture bindings. A row is written only from trusted Router state (a real inbound it
 * delivered, or an assistant final it handed to the unique Outbox); the broker's authority reads them by message id.
 */
interface InboundCaptureRow {
    readonly schema_version: 1
    readonly inbound_id: string
    readonly audience: 'group' | 'owner_private' | 'task_private'
    readonly source_event_id: string | null
    readonly delivered_at: string
    /** QQ/member id from the trusted trigger actor; content attribution only, never a peer/authorization value. */
    readonly member_id: string | null
}
interface SentCaptureRow {
    readonly schema_version: 1
    /** First bound intent (legacy single-bubble shape and maintenance-source lookup remain valid). */
    readonly intent_id: string
    /** D8 multi-bubble: every actually sent bubble bound to the same assistant tool message. */
    readonly intent_ids?: readonly string[]
    readonly at: string
}
interface DialogueSessionRow { readonly schema_version: 1; readonly audience: 'group' | 'owner_private' | 'task_private'; readonly opened_at: string }
interface MemoryScopeRow {
    readonly schema_version: 1
    readonly kind: 'scoped' | 'none'
    readonly allow_self: boolean
    readonly peer_ids: readonly string[]
    /** Optional read/capture permissions; a pre-existing row without them keeps the legacy read+write behavior. */
    readonly allow_read?: boolean
    readonly allow_capture?: boolean
    /** Trusted audience scope used for a current revocation check; null for owner-private. */
    readonly scope_id: string | null
    readonly opened_at: string
    /**
     * Strict-mode provenance only (`maintenanceScopeInputs`): the logical role session and the exact generation the
     * Agent Session was opened at. Optional so every pre-existing row still satisfies the upstream `memoryScopeRow`
     * contract; a row without the link fails closed in strict mode and nowhere else.
     */
    readonly logical_session_id?: string
    readonly generation?: number
}
interface RuntimeSourceMeta {
    readonly id: string
    readonly owner: string
    readonly audience: 'group' | 'private' | 'self'
    readonly groupId: string | null
    readonly revision: string
    readonly generation: number
    readonly at: string
}
/**
 * One entry of the strict-v2 active provenance window. It is written only after the canonical source was verified
 * (same trigger/receive/capture/receipt chain as sourceMeta), so a pruned capture binding later does not erase the
 * fact that this exact revision/generation was verified. It never overrides a tombstone.
 */
interface ProvenanceSourceRow {
    readonly source_id: string
    readonly revision: string
    readonly generation: number
    readonly registered_at: string
}
/** Durable bounded window of verified canonical sources for one audience scope. */
interface ScopeProvenanceRow {
    readonly schema_version: 1
    readonly scope_id: string
    readonly owner_id: string
    readonly active: readonly ProvenanceSourceRow[]
    readonly updated_at: string
}
/** Durable proof that an entire audience scope was revoked, with the owner that held it at revocation time. */
interface ScopeWithdrawalRow {
    readonly schema_version: 1
    readonly owner_id: string
    readonly scope_id: string
    readonly at: string
}
const CAPTURE_INBOUND_PREFIX = 'myfish:capture:inbound:'
const CAPTURE_SENT_PREFIX = 'myfish:capture:sent:'
const CAPTURE_DIALOGUE_PREFIX = 'myfish:capture:dialogue:'
const MEMORY_SCOPE_PREFIX = 'myfish:memory:scope:'
/**
 * R4/R5 long-term source lifecycle (strict v2 only): a bounded active window of already-verified canonical sources
 * per audience scope, plus durable records of provably revoked scopes. These are small metadata rows; they never
 * replace sourceMeta/tombstones and are never consulted by the legacy strict v1 provider.
 */
const MEMORY_PROVENANCE_PREFIX = 'myfish:memory:provenance:'
const MEMORY_SCOPE_WITHDRAWAL_PREFIX = 'myfish:memory:withdrawal:scope:'
/** Active window size. Overflow is normal recycling (dropped from the window only), never a revocation. */
const MEMORY_PROVENANCE_WINDOW = 32
const CANONICAL_INBOUND_SOURCE_PREFIX = 'myfish:inbound:'
const CANONICAL_SENT_SOURCE_PREFIX = 'myfish:sent:'
const CANONICAL_SOURCE_ID_MAX_LENGTH = 256
const ROLE_HISTORY_PREFIX = 'router-role-history:'
/** Bounded retention: capture bindings are small, but they must not grow without limit in the one KV authority. */
const CAPTURE_BINDING_LIMIT = 512
// Source plugins interact with dsh-superagent exclusively through the `SourceHost` service interface.
declare module '@deepseek-ai/cordis' { interface Context { orchestrator: SourceHost } }
const now = (): string => new Date().toISOString()

/** The control subset of the `openvikingMemory` plugin that T06 binds into the aggregate console and onboarding flow. */
export interface OpenVikingMemoryPort extends MemoryControlPort {
    syncOwnerProfile(fields: BaseProfileFields, options?: { readonly dshSessionId?: string }): Promise<ProfileSyncResult>
    /**
     * T07/D5: controlled, audience-scoped memory operations. Optional so older plugin builds keep their exact T06
     * behavior; a missing method degrades to a bounded `MEMORY_TOOL_UNAVAILABLE` tool result instead of throwing.
     */
    searchMemories?(input: { query: string; dshSessionId: string; limit?: number }): Promise<{
        ok: boolean; items?: { uri: string; abstract?: string; score?: number }[]; code?: string
    }>
    readMemory?(input: { uri: string; dshSessionId: string; maxChars?: number }): Promise<{
        ok: boolean; uri?: string; content?: string; truncated?: boolean; code?: string
    }>
    rememberFact?(input: { content: string; dshSessionId: string; categoryHint?: string }): Promise<{
        ok: boolean; status: 'queued' | 'local_only' | 'failed'; code?: string
    }>
    forgetMemory?(input: { uri: string; dshSessionId: string }): Promise<{ ok: boolean; uri?: string; code?: string }>
}

export interface OnboardingRuntimeDeps {
    readonly store: Store
    /** The validated MyFish owner port (profile read/write), re-read per decision; absent means the core is missing. */
    readonly profile: () => MyFishOwnerPort | undefined
    /** The optional memory plugin control surface; absent means OV sync degrades to local-only. */
    readonly memory: () => OpenVikingMemoryPort | undefined
    /** The single bound deployment owner (empty when unbound). */
    readonly ownerId: () => string
    /** The live DSH Agent session id backing one owner-private logical role session, when one is open. */
    readonly dshSessionId: (ownerId: string) => string | undefined
    /** Bump the live Brain generation after a successful OV profile sync so the memory plugin re-delivers its block. */
    readonly refreshBrain: (ownerId: string) => void
}

const ONBOARDING_SAVE_FAILED = '档案保存失败，请稍后重试。'

function onboardingAuth(updatedBy: ProfileWriteAuthContext['updatedBy']): ProfileWriteAuthContext {
    return { actor: 'owner', audience: 'owner_private', ...(updatedBy === undefined ? {} : { updatedBy }) }
}

/** Map the memory plugin's closed sync result onto the durable `ovSync` status (never persist raw provider detail). */
function ovSyncStatusOf(result: ProfileSyncResult | undefined): OvSyncStatus {
    if (result === undefined) return { state: 'local_only', detail: 'ov_sync_unavailable' }
    if (result.status === 'synced') return { state: 'synced', syncedAt: new Date().toISOString() }
    const code = typeof result.reason === 'string' && /^[a-z0-9_:-]{1,64}$/u.test(result.reason) ? result.reason : result.status
    return { state: result.status, detail: code }
}

/**
 * T06 / Issue #29: runtime-side orchestration for the first-run QQ onboarding and daily two-step profile edits.
 *
 * Every state transition is decided by the pure policy layer (`src/router/onboarding.ts`); this class only persists
 * the records in KV, writes the owner profile through the validated `profileWrite` surface and triggers the controlled
 * OV sync. It is invoked at the trusted QQ intake seam before `resolveDecision`, so an active onboarding turn never
 * reaches Brain, Dialogue or the Jev bypass.
 */
export class OnboardingRuntime implements QqOnboardingIntake {
    readonly #deps: OnboardingRuntimeDeps

    constructor(deps: OnboardingRuntimeDeps) {
        this.#deps = deps
    }

    async handle(input: QqOnboardingInput): Promise<QqOnboardingDispatch | undefined> {
        // Strict owner-private gate: group chats, Worker traffic, injected/replayed frames and non-owners never enter.
        if (input.human !== true || input.channel !== 'private' || !input.ownerIds.includes(input.actorId)) return undefined
        const context: OwnerActorContext = { ownerId: input.actorId, actorId: input.actorId, audience: 'owner_private' }
        if (!isOwnerPrivateActor(context)) return undefined
        const port = this.#profilePort()
        if (port === undefined) return undefined
        const record = await this.#readProfile(port)
        if (record === undefined) return undefined
        const ownerId = context.ownerId
        const at = input.at

        // 1) A pending daily edit owns confirmation/cancellation answers before anything else.
        const pending = this.#deps.store.get(KV.onboarding.pendingEdit(ownerId))
        if (pending !== undefined) {
            const resolution = resolvePendingProfileEdit({ context, proposal: pending, text: input.text, at })
            if (resolution.kind === 'confirmed') {
                const updated = await this.#applyFields(port, ownerId, resolution.fields, 'qq_confirmed_edit')
                // Keep the proposal pending when the write failed so the owner can confirm again instead of losing the edit.
                if (updated === undefined) return { reply: ONBOARDING_SAVE_FAILED }
                this.#deps.store.delete(KV.onboarding.pendingEdit(ownerId))
                return { reply: resolution.reply }
            }
            if (resolution.kind === 'cancelled') {
                this.#deps.store.delete(KV.onboarding.pendingEdit(ownerId))
                return { reply: resolution.reply }
            }
            if (resolution.kind === 'expired') {
                this.#deps.store.delete(KV.onboarding.pendingEdit(ownerId))
                // An expired proposal only answers an actual confirm/cancel attempt; an unrelated message falls through.
                if (resolution.reply !== '') return { reply: resolution.reply }
            } else if (resolution.kind === 'invalid' || resolution.kind === 'refused') {
                this.#deps.store.delete(KV.onboarding.pendingEdit(ownerId))
            }
            // `unrelated`: keep the proposal pending and keep evaluating this message as a fresh turn.
        }

        // 2) An active onboarding session consumes every ordinary owner-private turn.
        const session = this.#deps.store.get(KV.onboarding.session(ownerId))
        if (session !== undefined) {
            if (session.stage === 'paused_for_task') {
                // A formal task keeps the guide paused and the message goes to the ordinary Brain route.
                if (isWorkInstruction(input.text)) return undefined
                if (isSkipReply(input.text)) {
                    return this.#applyStep(port, ownerId, session, { kind: 'skipped', reply: buildOnboardingSkippedReply() })
                }
                // The guide resumes only once no task is live; otherwise a task follow-up would be hijacked.
                if (this.#hasLiveTicket()) return undefined
                const resumed = resumeOnboarding({ context, session, at })
                if (resumed.kind !== 'reply') return undefined
                this.#deps.store.set(KV.onboarding.session(ownerId), resumed.session)
                // A message that already carries profile fields is a real answer, not just "continue".
                if (extractProfileFields(input.text).keys.length === 0) return { reply: resumed.reply }
                return this.#applyStep(port, ownerId, resumed.session,
                    advanceOnboarding({ context, session: resumed.session, text: input.text, at }))
            }
            return this.#applyStep(port, ownerId, session, advanceOnboarding({ context, session, text: input.text, at }))
        }

        // 3) First owner-private contact on an uninitialized instance: legacy exemption vs. true empty instance.
        if (record.status === 'uninitialized') {
            if (await this.#hasHistory()) {
                await this.#setStatus(port, 'legacy_exempt', 'system_migration')
                return undefined
            }
            return this.#beginGuide(port, ownerId, context, input.text, at, 'system_migration', record.fields)
        }
        // A status write may have succeeded before a crash lost the session; restart the guide from the durable status.
        if (record.status === 'in_progress') {
            return this.#beginGuide(port, ownerId, context, input.text, at, 'qq_onboarding', record.fields)
        }

        // 4) Daily owner-private oral edit: only an explicit whitelisted change produces a TTL proposal.
        const detection = detectProfileEditIntent({ context, text: input.text, current: record.fields, at })
        if (detection.kind === 'proposal') {
            this.#deps.store.set(KV.onboarding.pendingEdit(ownerId), detection.proposal)
            return { reply: detection.reply }
        }
        return undefined
    }

    /** Persist and fan out one policy step; the caller owns the fallback session for a failed completion write. */
    async #applyStep(port: MyFishOwnerPort, ownerId: string, session: OnboardingSessionRecord, step: OnboardingStep): Promise<QqOnboardingDispatch | undefined> {
        if (step.kind === 'reply') {
            this.#deps.store.set(KV.onboarding.session(ownerId), step.session)
            return { reply: step.reply }
        }
        if (step.kind === 'paused_for_task') {
            this.#deps.store.set(KV.onboarding.session(ownerId), step.session)
            return undefined
        }
        if (step.kind === 'completed') {
            const updated = await this.#complete(port, ownerId, step.fields)
            if (updated === undefined) {
                // Keep the awaiting_confirm session so the owner can confirm again after a transient write failure.
                this.#deps.store.set(KV.onboarding.session(ownerId), session)
                return { reply: ONBOARDING_SAVE_FAILED }
            }
            this.#deps.store.delete(KV.onboarding.session(ownerId))
            return { reply: step.reply }
        }
        if (step.kind === 'skipped') {
            const updated = await this.#setStatus(port, 'skipped', 'qq_onboarding')
            if (updated === undefined) return { reply: ONBOARDING_SAVE_FAILED }
            this.#deps.store.delete(KV.onboarding.session(ownerId))
            return { reply: step.reply }
        }
        // `ignored` (already paused) or `refused` (gate): hand the turn back without inventing a reply.
        return undefined
    }

    /** True while any task is live; a paused guide must not hijack a task's follow-up traffic. */
    #hasLiveTicket(): boolean {
        try { return this.#deps.store.tickets.open().length > 0 } catch { return true }
    }

    /** HTTP `syncOwnerProfile` port: sync the currently bound owner's profile fields with the live DSH session id. */
    async syncOwnerProfile(fields: BaseProfileFields): Promise<ProfileSyncResult | undefined> {
        return this.#syncForOwner(this.#deps.ownerId(), fields)
    }

    /** HTTP `restartOnboarding` port: clear this owner's guide records and return the profile to `in_progress`. */
    async restartOnboarding(): Promise<RestartOnboardingView | undefined> {
        const port = this.#profilePort()
        if (port === undefined || port.profileWrite === undefined) return { ok: false, code: 'PROFILE_UNAVAILABLE', profile: null }
        const ownerId = this.#deps.ownerId()
        if (ownerId === '') return { ok: false, code: 'MANAGEMENT_OWNER_UNBOUND', profile: null }
        try {
            this.#deps.store.delete(KV.onboarding.session(ownerId))
            this.#deps.store.delete(KV.onboarding.pendingEdit(ownerId))
            const updated = await this.#setStatus(port, 'in_progress', 'web_panel')
            if (updated === undefined) {
                return { ok: false, code: 'RESTART_ONBOARDING_FAILED', profile: await this.#readProfile(port) ?? null }
            }
            return { ok: true, status: 'in_progress', profile: updated }
        } catch {
            return { ok: false, code: 'RESTART_ONBOARDING_FAILED', profile: null }
        }
    }

    /** Start the guide unless the very first message is already a formal task; then pause and hand it to Brain. */
    async #beginGuide(port: MyFishOwnerPort, ownerId: string, context: OwnerActorContext, text: string, at: string,
        updatedBy: ProfileWriteAuthContext['updatedBy'], draft?: BaseProfileFields): Promise<QqOnboardingDispatch | undefined> {
        const begun = beginOnboarding({ context, at, ...(draft === undefined ? {} : { draft }) })
        if (begun.kind !== 'reply') return undefined
        // A restored `in_progress` guide must honor an explicit "skip" as the first reply instead of re-asking the opener.
        if (isSkipReply(text)) {
            const skipped = advanceOnboarding({ context, session: begun.session, text, at })
            if (skipped.kind !== 'skipped') return undefined
            const updated = await this.#setStatus(port, 'skipped', updatedBy)
            if (updated === undefined) return { reply: ONBOARDING_SAVE_FAILED }
            this.#deps.store.delete(KV.onboarding.session(ownerId))
            return { reply: skipped.reply }
        }
        if (isWorkInstruction(text)) {
            const paused = advanceOnboarding({ context, session: begun.session, text, at })
            if (paused.kind === 'paused_for_task') {
                await this.#setStatus(port, 'in_progress', updatedBy)
                this.#deps.store.set(KV.onboarding.session(ownerId), paused.session)
                return undefined
            }
        }
        // A first message that already contains profile fields is a real answer, not a greeting: answer it directly.
        if (extractProfileFields(text).keys.length > 0) {
            const first = advanceOnboarding({ context, session: begun.session, text, at })
            if (first.kind === 'reply') {
                await this.#setStatus(port, 'in_progress', updatedBy)
                this.#deps.store.set(KV.onboarding.session(ownerId), first.session)
                return { reply: first.reply }
            }
        }
        await this.#setStatus(port, 'in_progress', updatedBy)
        this.#deps.store.set(KV.onboarding.session(ownerId), begun.session)
        return { reply: begun.reply }
    }

    #profilePort(): MyFishOwnerPort | undefined {
        const port = this.#deps.profile()
        if (port === undefined || typeof port.admin?.profile !== 'function' || port.profileWrite === undefined) return undefined
        return port
    }

    async #readProfile(port: MyFishOwnerPort): Promise<OnboardingProfileRecord | undefined> {
        try { return await port.admin.profile() } catch { return undefined }
    }

    async #setStatus(port: MyFishOwnerPort, status: OnboardingStatus, updatedBy: ProfileWriteAuthContext['updatedBy']): Promise<OnboardingProfileRecord | undefined> {
        const write = port.profileWrite
        if (write === undefined) return undefined
        const current = await this.#readProfile(port)
        if (current === undefined) return undefined
        try {
            const result = await write.setStatus(status, current.revision, onboardingAuth(updatedBy), { ...(updatedBy === undefined ? {} : { updatedBy }) })
            return result.ok ? result.record : undefined
        } catch { return undefined }
    }

    /** Write the completed draft fields, mark the lifecycle, then persist the mapped OV sync status. */
    async #complete(port: MyFishOwnerPort, ownerId: string, fields: BaseProfileFields): Promise<OnboardingProfileRecord | undefined> {
        return this.#applyFields(port, ownerId, fields, 'qq_onboarding', 'completed')
    }

    async #applyFields(port: MyFishOwnerPort, ownerId: string, fields: BaseProfileFields, updatedBy: ProfileWriteAuthContext['updatedBy'],
        status?: OnboardingStatus): Promise<OnboardingProfileRecord | undefined> {
        const write = port.profileWrite
        if (write === undefined) return undefined
        const current = await this.#readProfile(port)
        if (current === undefined) return undefined
        let saved: ProfileWriteResult
        try {
            saved = await write.save(fields, current.revision, onboardingAuth(updatedBy),
                status === undefined ? { ...(updatedBy === undefined ? {} : { updatedBy }) } : { ...(updatedBy === undefined ? {} : { updatedBy }), status })
        } catch { return undefined }
        if (!saved.ok) return undefined
        const sync = await this.#syncForOwner(ownerId, saved.record.fields)
        try {
            const updated = await write.updateOvSync(ovSyncStatusOf(sync), saved.record.revision)
            return updated.ok ? updated.record : saved.record
        } catch { return saved.record }
    }

    async #syncForOwner(ownerId: string, fields: BaseProfileFields): Promise<ProfileSyncResult | undefined> {
        let memory: OpenVikingMemoryPort | undefined
        try { memory = this.#deps.memory() } catch { return undefined }
        if (memory === undefined || typeof memory.syncOwnerProfile !== 'function') return undefined
        const dshSessionId = this.#deps.dshSessionId(ownerId)
        let result: ProfileSyncResult | undefined
        try {
            result = await memory.syncOwnerProfile(fields, dshSessionId === undefined ? {} : { dshSessionId })
        } catch { return { status: 'failed', reason: 'ov_sync_failed' } }
        if (result?.status === 'synced') {
            try { this.#deps.refreshBrain(ownerId) } catch { /* generation refresh is best effort; the local profile is authoritative */ }
        }
        return result
    }

    /** A true empty instance has no local trigger/thread history and no OV memory activity; anything else is a legacy install. */
    async #hasHistory(): Promise<boolean> {
        try {
            if (this.#deps.store.db.prepare('SELECT 1 AS present FROM trigger LIMIT 1').get() !== undefined) return true
            if (this.#deps.store.threads.list().length > 0) return true
        } catch { /* fall through to the OV probe */ }
        let memory: OpenVikingMemoryPort | undefined
        try { memory = this.#deps.memory() } catch { return false }
        if (memory === undefined || typeof memory.getControlSnapshot !== 'function') return false
        try {
            const snapshot = await memory.getControlSnapshot() as {
                readonly activeSessions?: { readonly pendingWrites?: unknown }
                readonly pendingQueueCount?: unknown
                readonly heldCount?: unknown
                readonly lastCommitAt?: unknown
            } | undefined
            // `activeSessions.total` also counts the host's own bootstrap Session on a fresh install, so it is NOT a
            // history signal. Pending OV writes/queue/held rows or a real commit prove previous memory activity.
            const pendingWrites = snapshot?.activeSessions?.pendingWrites
            const pending = snapshot?.pendingQueueCount
            const held = snapshot?.heldCount
            return (typeof pendingWrites === 'number' && pendingWrites > 0)
                || (typeof pending === 'number' && pending > 0)
                || (typeof held === 'number' && held > 0)
                || typeof snapshot?.lastCommitAt === 'string'
        } catch { return false }
    }
}

/**
 * Composition root of dsh-superagent that connects `Store`, `Setup`, `Engine`, `SourceRegistry`, `Effects`, `Outbox`, `Passes`, `Sessions`, `Settings`, `Prompts`, `DshExecutor`, and `MasterAssessor`.
 * Exposes the `SourceHost` service on the Cordis context for source plugins and coordinates startup, setup checks, HTTP route registration, and graceful shutdown.
 * Locks the state directory before opening SQLite so concurrent processes cannot corrupt or double-migrate state.
 */
export class Runtime extends Service implements SourceHost {
    readonly store: Store
    readonly setup: Setup
    readonly prompts: Prompts
    readonly effects: Effects
    readonly sources: SourceRegistry
    readonly commands: Commands
    readonly sessions: Sessions
    readonly settings: Settings
    readonly executor: DshExecutor
    readonly assessor: MasterAssessor
    readonly outbox: Outbox
    readonly toolApprovals: ToolApprovalBroker
    /** R3 §3.3: the ArtifactPort — controlled immutable sealing, delivery preparation and revocation for task documents. */
    readonly artifacts: Artifacts
    readonly engine: Engine
    readonly passes: Passes
    readonly ready: Promise<void>
    private readonly board = new HealthBoard()
    private readonly runtimeHealth = this.board.claim('runtime', { state: 'starting', detail: '' })
    readonly masterId: string
    private readonly sourceLinks = new TextCache(200_000)
    private readonly stopped = new AbortController()
    private readonly disposers: (() => void)[] = []
    private releaseLock?: () => Promise<void>
    private closingFlag = false
    private stopping?: Promise<void>
    private readonly sourceDeps: SourceContextDeps
    private readonly toolHost: MainToolsHost & ExecutorToolsHost
    /** Product R2 composition (R2 §8): the Router's durable state and the role sessions it drives. */
    readonly approvals: Approvals
    readonly admission: AdmissionBarrier
    /** D6: the Dialogue plain-chat queue, configured from `settings.dialogue` (debounced + typing extension). */
    readonly roleQueues: RoleQueues
    /**
     * Brain decisions and pipeline notices keep the legacy zero-delay queue so control/task paths never wait on chat
     * debounce. #101 D1: ordinary Brain triggers and Worker/result callbacks additionally use independent lanes.
     */
    private readonly immediateQueues: RoleQueues
    readonly roleSessions: RoleSessions
    /** T06: first-run onboarding / daily profile-edit orchestrator consumed at the trusted QQ intake seam. */
    readonly onboarding: OnboardingRuntime
    /** T07/D9: owner-private natural-language workspace-trash confirmation consumed at the same trusted seam. */
    readonly workspaceTrashConfirmation: { handle(input: QqOnboardingInput): Promise<QqOnboardingDispatch | undefined> } = {
        handle: input => this.handleWorkspaceTrashConfirmation(input),
    }
    readonly sessionIndex: SessionIndex
    readonly sourceDependencies: SourceDependencies
    /** Trusted host channel-policy accessor (volatile: the config port is re-read, never cached from model input). */
    private channelPolicySource?: () => ChannelPolicy | undefined
    /** Last trusted policy snapshot; the index and admission filters use it, so a removed grant stops immediately. */
    private channelPolicy?: { owner_ids: string[]; allowed_groups: string[] }
    /** Durable source tombstones/watermarks loaded BEFORE any role opens (E03 restart recovery). */
    private readonly sourceTombstones = new Map<string, { generation: number; revision: string | null }>()
    /** Minimal durable source metadata loaded at startup; the slice text is NOT rehydrated. */
    private readonly sourceMeta = new Map<string, RuntimeSourceMeta>()
    private channelPolicyHealthy = true
    private policyFenced = false
    private policyFenceUnpersisted = false
    /** Private DM thread -> verified owner, for revoking a removed owner's private scopes. */
    private readonly privateThreadOwners = new Map<string, string>()
    private coreSource?: () => RoleSnapshotSource | undefined
    /** R5: the full core object (admin/management), re-read per request through its validated owner port. */
    private myFishCoreSource?: () => unknown
    /** R5 §4.2: the single deployment management owner read fresh from the volatile channel policy. */
    private managementOwnerIdSource?: () => string
    /** T07/D4: the raw deployment-YAML owner view, used only for static-lock precedence (never the merged policy). */
    private staticOwnerPolicySource?: () => StaticOwnerPolicyView | undefined
    /** T07/D5: composition-root listener that pushes the effective owner into the QQ bridge's runtime allow-list. */
    private onboardingBindingListener?: (ownerId: string) => void
    /** T07/D6: the last runtime allow-list actually handed to the bridge (for the five-layer boot audit). */
    private runtimeAllowUsers: readonly string[] = []
    /** T06 lifecycle: revokes unused tool-approval codes when a ticket stops, rebuilds, or changes tier. */
    private toolBundleRevoker?: (ticketId: string) => number
    /** Explicit deployment opt-in; absent or unreadable is closed and never inferred from an owner message. */
    private personaLearningEnabledSource?: () => boolean
    /** R4 §9: the typed Jev shadow port; its transport is absent until an approved endpoint installs one. */
    private jevOptions?: JevAdapterOptions
    private jevAdapter?: JevSignalPort & { readonly auditTrail: () => readonly JevAudit[] }
    private jevAuditStore?: JevPersistedAudit
    private jevRequestCount = 0
    private lastJevOutcome: string | null = null
    /** R4 §4.2: trusted facts for the OpenViking broker (owner/epoch/audience/deny/Outbox receipt). */
    private memoryAuthority?: MyFishMemoryAuthority
    /** R5 §7.3: the test-directory source's own status accessor (undefined when that kind is not installed). */
    private environmentStatusSource?: () => Omit<EnvironmentRuleView, 'kind'> | undefined
    /** The single bounded watcher of the configured test directory; started only after setup and stopped with the runtime. */
    private environmentWatcher?: TestDirectoryWatcher
    private readonly roleBudgets = new Map<string, RoleBudget>()
    private readonly brainJobs = new Map<string, BrainJob>()
    /**
     * #101 D1: triggers that own a queued item or an in-flight decision turn (pending = durable record in
     * `KV.router.pendingTriggers`; queued/running = reserved here; decided = removed from pending by `brain_decide`;
     * retry = released here with `attempts`/`nextRetryAt` persisted for the next rescan). A trigger is added on
     * enqueue and released only when its own batch turn finishes or is released for retry.
     */
    private readonly queuedBrainTriggers = new Set<string>()
    private readonly pendingRetryTimers = new Map<string, NodeJS.Timeout>()
    /** D2 (#104): one wake-up timer per durable queue-retry record. */
    private readonly queueRetryTimers = new Map<string, NodeJS.Timeout>()
    /** Per-agent-session fingerprints for incremental Router context blocks (projects, context, future capability bundles). */
    private readonly injectedRoleContext = new Map<string, Map<string, string>>()
    /** The conversation AdmissionScope each logical role session belongs to, for the per-call guard. */
    private readonly roleScopes = new Map<string, string>()
    private readonly roleTail = new Map<string, Promise<void>>()
    /** T05/D4: plain-chat inputs accumulated in the Dialogue debounce window, keyed by logical session and queue item id. */
    private dialoguePending = new Map<string, Map<string, DialogueQueueInput>>()
    /** T05/D6: one wake-up timer per logical session for the debounced queue readiness instant. */
    private readonly dialogueDrainTimers = new Map<string, NodeJS.Timeout>()
    /** T05/D3/D4/D5: live tool-turn state, barge-in controller and bridge ports (private chat typing + emoji reaction). */
    private readonly dialogueToolTurns = new Map<string, DialogueToolTurnState>()
    /** T05 (#99): shared sticker library rooted at `<stateDir>/stickers/`; `stickerIngest` is also consumed by T04's inbound hook. */
    stickerStore: StickerStore
    stickerIngest: StickerIngestService
    /** Host/test seam for background auto-fill candidate discovery; production falls back to `ctx.web.search`. */
    private stickerAutoFillCandidateSource?: (tag: string) => Promise<readonly StickerWebCandidateInput[]>
    /** T05 (#99): bounded recent sticker ids for global/session anti-repeat selection. */
    private readonly stickerRecentIds: string[] = []
    private readonly stickerRecentBySession = new Map<string, string[]>()
    /** D9: last observed tool-loop mode per logical Dialogue session; a hot change fences the reused Session profile. */
    private readonly dialogueToolLoopModes = new Map<string, boolean>()
    /** #46 D3: last observed model signature per logical Brain/Dialogue session; a hot change rotates its generation. */
    private readonly roleModelSignatures = new Map<string, string>()
    /** #48 D9: host-only QQ private file transport installed by the composition root when the bridge is present. */
    private qqFileTransport?: QqFileCapabilityTransport
    /** #46 D3: true when the Jev adapter is driven by the dynamic transport (false in fixture hosts that inject a static one). */
    private jevDynamicEnabled = false
    private readonly dialogueBargeIn = new DialogueBargeInController()
    private dialogueBridgePorts: DialogueBridgePorts = {
        sendInputStatus: async () => ({ ok: false, code: 'BRIDGE_SEAM_UNAVAILABLE' }),
        sendEmojiLike: async () => ({ ok: false, code: 'BRIDGE_SEAM_UNAVAILABLE' }),
    }
    /** E03 revocation chain: live Session generation per logical session; a revoke swaps it and persists first. */
    private readonly roleGenerations = new Map<string, number>()
    /** Non-zero while a main-Session tool is executing an Engine command, suppressing self-triggered domain event notices. */
    private quiet = 0
    /** A5: the live agent session of each task-execution round, by ticket — the delivery target of its new Inputs. */
    private readonly taskSessions = new Map<string, string>()
    /** A6: the reverse of `taskSessions` — the ticket whose task round runs in one agent session, for usage settlement. */
    private readonly taskTicketsByAgent = new Map<string, string>()
    // Programmatic fixture seam only: production plugin setup passes it only from an explicit run-only b6CaseGrant.
    constructor(ctx: Context, readonly machine: Machine, restart: () => void,
        private readonly b6Isolation?: Readonly<{
            grant: B6ActionGrant; now: () => number; real?: boolean; openModelRound?: boolean; modelBudget?: B6ModelBudget
        }>) {
        super(ctx, 'orchestrator')
        const runtime = this
        // Lock the state directory before opening the database so another process cannot migrate or write concurrently.
        mkdirSync(machine.stateDir, { recursive: true, mode: 0o700 })
        const compromised = (error: Error) => { this.runtimeHealth.set({ state: 'error', detail: error.message }); this.stopped.abort() }
        const release = lockSync(machine.stateDir, { stale: 30_000, onCompromised: compromised })
        this.releaseLock = async () => { release() }
        let opened: Store | undefined
        try {
            const report = (error: unknown) => { ctx.logger.warn('dsh-superagent: %s', String(error)) }
            const store = opened = this.store = new Store(join(machine.stateDir, 'orchestrator.sqlite'), report)
            const setup = this.setup = new Setup({ context: ctx, machine, lifetime: this.lifetime, restart })
            const executionAllowed = (ticket: Ticket): boolean => !setup.configured() || executionMatches(ticket.execution, setup.deployment.mode)
            const deployed = () => setup.configured()
                ? environmentOf({ deployment: setup.deployment, sources: this.sources, settings: store.settings() }) : undefined
            const feishu = () => setup.configured() && !!setup.deployment.feishu
            const local = () => setup.configured() && setup.deployment.mode === 'local'
            const prompts = this.prompts = new Prompts(store, () => machine.promptMaxChars.get(), deployed, feishu, local)
            const masterId = this.masterId = store.get(KV.runtime.masterId) ?? `orchestrator-${key(machine.stateDir)}`
            store.set(KV.runtime.masterId, masterId)
            const commands = this.commands = new Commands(() => setup.deployment, setup.commandEnvironment, this.lifetime)
            const board = this.board
            // M34 单任务批次许可（R3 SnowLuma 详案 §5.3）：有许可记录时 Effects dispatch/Outbox deliver/本
            // pass 只放行绑定 trigger 的任务与绑定 artifact intent；无许可记录时行为与原来完全一致。
            const m34 = createM34Gates(store, error => { ctx.logger.warn('dsh-superagent: %s', error) })
            const effects = this.effects = new Effects(store, board, () => Date.now(), m34.effectGate)
            const sources = this.sources = new SourceRegistry(() => store.settings(), board, kind => {
                // Sync source member lists once startup completes when a source plugin loads dynamically.
                if (kind.policy?.sync) void this.ready?.then(() => this.settings.syncable().includes(kind.kind) ? this.settings.sync(kind.kind) : undefined)
                    .catch(() => { /* sync() records its failure in health. */ })
                return () => { }
            })
            const links: LinkHost = { store, links: this.sourceLinks, commands, sources, lifetime: this.lifetime }
            const link = (trigger: Trigger, signal?: AbortSignal) => sourceLink(links, trigger, signal)
            const environment = (ticket: Ticket) => this.ticketEnvironment(ticket)
            const resources: ResourceHost = {
                store, pages: new TextCache(4_000_000), prompts, commands, masterId, context: ctx,
                promptVersion: id => this.sessions.promptVersion(id), mayRead: (id, revision) => this.sessions.mayRead(id, revision),
                feishuPageSize: () => feishuSettings(sources).readPageSize, sourceLink: link
            }
            const sessions = this.sessions = new Sessions({
                context: ctx, store, prompts, effects, health: board.claim('models'), masterId,
                lifetime: this.lifetime,
                closing: () => this.closing(), environment,
                // #82: the MyFish Router owns the local deployment; never wake or inject the legacy orchestrator Session.
                suppressLegacyMainSession: () => local(),
                tools: (agent, ticket, execution) => ticket ? executorTools(this.toolHost, ticket, execution) : mainTools(this.toolHost, agent),
                get approvalChannel() { return runtime.toolApprovals },
                tierFor: ticketId => this.tierFor(ticketId),
                tierRefusal: (ticketId, tool) => this.tierRefusal(ticketId, tool),
                budgetRefusal: (ticketId, tool, argsDigest) => this.workerBudgetGuard()(ticketId, tool, argsDigest),
                onTaskUsage: (agentSessionId, tokens, ticketId) => this.settleTaskUsage(agentSessionId, tokens, ticketId),
                bindingRefusal: (ticketId, tool, argsDigest) => {
                    const bound = this.inheritedUnresolvedBindings(ticketId).find(item => item.tool === tool && item.argsDigest === argsDigest)
                    return bound === undefined ? undefined
                        : `UNRESOLVED_EFFECT_BOUND: owner #${bound.ownerEpoch} reported this exact ${tool} call unresolved; verify it instead of redoing it`
                }
            })
            const policyChanged: EngineForSettings['policyChanged'] = (from, to, effects) => { this.engine.policyChanged(from, to, effects) }
            this.settings = new Settings({
                store, sources, engine: { policyChanged }, health: board, context: ctx, lifetime: this.lifetime, sessions,
                sourceHost: this, setup, requestPass: () => { this.passes.request() }
            })
            this.executor = new DshExecutor({
                context: ctx, get engine() { return runtime.engine }, store, effects, health: board.claim('worker'), machine,
                get deployment() { return setup.deployment }, executionAllowed,
                cancelToolApprovals: ticketId => { this.toolApprovals.cancelTicket(ticketId); this.revokeToolBundleCodes(ticketId) },
                trustedTierOrigin: trigger => this.trustedTierOrigin(trigger),
                tierRevision: () => tierRevisionOf(store.settings().executor.defaultTier),
                lifetime: this.lifetime, sessions, closing: () => this.closing(), paused: () => this.paused(), environment, sourceLink: link,
                repliedTo: trigger => repliedTo({ store, sources }, trigger),
                onDirectPending: ticketId => { const ticket = store.tickets.get(ticketId); if (ticket === undefined || !executionAllowed(ticket)) return
                    this.enqueueTaskExecution(ticketId,
                    'The host restarted during this direct execution round. Confirm which effects actually completed before continuing; never redo an effect that is already confirmed or reported unresolved.') },
                deliverToDirectTask: async (ticketId, inputId, text) => {
                    // A5: the message goes into the round's own session, behind the same admission barrier the round runs under —
                    // a revoked scope or a fenced session refuses before the model ever sees the input.
                    const logical = `task:${ticketId}`
                    if (this.admissionDeniedForRole(logical)) return false
                    const sessionId = this.taskSessions.get(ticketId)
                    if (sessionId === undefined) return false
                    await sessions.prompt(sessionId, inputId, text, 'steer')
                    return true
                }
            })
            this.assessor = new MasterAssessor({
                get engine() { return runtime.engine }, commands, get deployment() { return setup.deployment }, effects,
                settings: () => store.settings(), paused: () => this.paused(), threadContext: trigger => sources.threadContext(trigger),
                // #82: in MyFish Router takeover (local deployment) the legacy main Session is suppressed, including
                // leftover assessment candidate cards, so this last direct-prompt path must not wake it either.
                deliver: (id, text) => local() ? Promise.resolve() : sessions.prompt(masterId, id, text, 'steer'),
                candidateCard: candidate => candidateCard(links, candidate)
            })
            const fileGate = createMyFishFileGate(store, {
                ownerId: () => runtime.managementOwnerId(), policy: () => runtime.channelPolicySource?.(),
                ...(machine.requireB5FileSupplement ? { requireSupplement: true } : {}),
                ...(machine.b5FileSupplement === undefined ? {} : { supplement: machine.b5FileSupplement }),
            })
            const b5FilesOnly = () => machine.requireB5FileSupplement === true || hasB5FileSupplementMarker(store)
            const historicalTextGate = machine.b5BudgetGrant !== undefined || machine.round2TextGrant !== undefined || hasRound2TextBudgetMarker(store)
            if (b6Isolation !== undefined && (historicalTextGate || b5FilesOnly() || m34PermitActive(store))) {
                throw new Error('B6_ISOLATION_EXISTING_BUDGET_CONFLICT')
            }
            const reserveTextAttempt = b6Isolation !== undefined
                ? createB6ActionTextReservation(store, b6Isolation.grant, runtime.b6OwnerAuthority(), b6Isolation.now)
                : historicalTextGate ? createRound2TextReservation(store, machine.b5BudgetGrant ?? machine.round2TextGrant,
                    () => runtime.managementOwnerId()) : undefined
            const outbox = this.outbox = new Outbox({
                store, effects, sources, commands, paused: () => this.paused(), m34Gate: m34.outboxGate, executionAllowed,
                // R4/R5: the batch's own bounded owner-private file budget governs artifact delivery. A live M34 permit (the R3
                // batch's armed/claimed single-task authorization) still takes precedence for its own bound intent; a closed or
                // absent one never gates a new run's intents again.
                artifactGate: {
                    verifyIntent: (intentId, receipt) => {
                        if (b6Isolation !== undefined) return { ok: false, code: 'B6_ISOLATION_FILES_DENIED' }
                        if (!m34PermitActive(store)) return fileGate.verifyIntent(intentId, receipt)
                        if (b5FilesOnly()) return { ok: false, code: 'B5_FILE_SUPPLEMENT_M34_CONFLICT' }
                        return m34.outboxGate.verifyIntent(intentId, receipt)
                    },
                    close: (reason, detail) => { if (!b5FilesOnly()) m34.outboxGate.close(reason, detail) },
                },
                validateDialogueDelivery: (binding, message) => this.validateDialogueDelivery(binding, message),
                ...(reserveTextAttempt === undefined ? {} : { reserveTextAttempt }),
                ...(b6Isolation === undefined ? {} : { requireDurableDelivery: true }),
                // #48 D10: an approved file that the Outbox gate refuses/fails still sends the owner a redacted receipt.
                onArtifactDeliveryFailed: info => this.onArtifactDeliveryFailed(info),
                // D4 (#103): the durable Outbox receipt is the only source of truth for a delivered result summary.
                onDeliverySettled: info => this.onDeliverySettled(info),
                artifacts: {
                    prepareDelivery: (manifestId, attemptId, intentId, mode) => {
                        const sealed = this.artifacts
                        if (sealed === undefined) throw new Error('ARTIFACTS_UNAVAILABLE')
                        return sealed.prepareDelivery(manifestId, attemptId, intentId, mode)
                    },
                    releaseStage: stagingId => {
                        const sealed = this.artifacts
                        return sealed === undefined ? { released: false } : sealed.releaseStage(stagingId)
                    },
                }
            })
            this.toolApprovals = new ToolApprovalBroker({ store, outbox: this.outbox, managementOwnerId: () => this.managementOwnerId(),
                tierRevision: () => tierRevisionOf(store.settings().executor.defaultTier),
                deploymentMode: () => setup.configured() ? setup.deployment.mode : 'repository' })
            const artifacts = this.artifacts = new Artifacts({
                store, effects, stateDir: machine.stateDir, now: () => new Date().toISOString(),
                workspaceOf: ticketId => store.tickets.get(ticketId)?.execution?.directory,
                limitsOf: ticket => {
                    // A4: the per-task narrowed view — the acceptance-time snapshot min'd with the current settings, so a
                    // settings widening never widens an accepted ticket and a narrowing applies to open tickets too.
                    const settings = store.settings().delivery
                    const recorded = ticket.deliveryConstraints
                    return recorded === undefined ? { ...settings } : {
                        maxFilesPerTask: Math.min(recorded.maxFilesPerTask, settings.maxFilesPerTask),
                        maxTaskBytes: Math.min(recorded.maxTaskBytes, settings.maxTaskBytes),
                        archiveQuotaBytes: Math.min(recorded.archiveQuotaBytes, settings.archiveQuotaBytes),
                    }
                },
                authorizationHolds: ticket => {
                    // R3 §3.3: publication requires the CURRENT trusted policy to still list the task's owner; without a readable
                    // policy nothing publishes (fail closed), independent of who asked for the document.
                    const policy = this.channelPolicySource?.()
                    if (policy === undefined) return false
                    const origin = store.triggers.get(ticket.origin.triggerId)
                    if (origin === undefined) return false
                    // A test-directory event is not from a person: its actor is the trusted source itself. Its publication is
                    // authorized by the explicit enabled test-only rule plus a policy owner to receive the report (the delivery
                    // target is still owner-private and re-checked per send by the Outbox), never by the source's actor id.
                    if (origin.source === MYFISH_TEST_DIRECTORY) return policy.owner_ids.length > 0
                    return policy.owner_ids.includes(origin.actor.id)
                },
                onPublished: info => this.onArtifactPublished(info),
                onManifestExpanded: info => {
                    // A4: an expanded manifest invalidates the smaller manifest's pending approvals machine-side; the expansion
                    // itself already re-checked the current authorization (ARTIFACT_EXPANSION_UNAUTHORIZED otherwise).
                    const revoked = this.approvals.revokePendingForTicket(info.ticketId)
                    if (revoked.length) this.ctx.logger.warn('dsh-superagent: manifest %s r%d expanded (%s); revoked %d pending approval(s)',
                        info.manifestId, info.manifestRevision, info.expanded.join(', '), revoked.length)
                }
            })
            const { assessor, executor } = this
            const policy = () => settingsPolicy(store.settings(), sources)
            const engine = this.engine = new Engine({
                repo: store, scope: sources, policy, assessor, executor,
                outbox, prepareTicket: (ticket, outcome) => executor.prepare(ticket, outcome), executionAllowed,
                tierRevision: () => tierRevisionOf(store.settings().executor.defaultTier),
                tierChanged: ticketId => this.executor.tierChanged(ticketId),
                // A4: each ticket snapshots the delivery limits in force at its acceptance.
                deliveryLimits: () => {
                    const delivery = store.settings().delivery; return {
                        maxFilesPerTask: delivery.maxFilesPerTask,
                        maxTaskBytes: delivery.maxTaskBytes, archiveQuotaBytes: delivery.archiveQuotaBytes
                    }
                }, emit: event => {
                    runtime.wakeBrainForEvent(event as { type: string; data: Record<string, unknown> })
                    // Notify the main Session only about domain events it did not initiate itself.
                    const notice = this.quiet ? undefined : eventNotice(event, id => store.tickets.get(id))
                    if (notice) sessions.notify(...notice)
                    // A person's message that reached an open ticket is the ticket's; the main Session hears of it in the same transaction,
                    // and of one for an ended ticket once it resumes, unless it routed the message there itself.
                    const followed = !this.quiet && (event.type === 'trigger.received' || event.type === 'ticket.resumed' || event.type === 'trigger.followup')
                    const followup = followed ? followupNotice(store, sources, event.data.triggerId) : undefined
                    if (followup) sessions.relay(followup.id, followup.text)
                    // B04: a ticket that ended via a pull request is notified through the Dialogue role's closed schema
                    // (one Dialogue turn per trusted target); the mechanical text is only the mouth-failure fallback.
                    const ended = event.type === 'ticket.ended' ? store.tickets.get(event.data.ticketId) : undefined
                    if (ended && setup.configured() && setup.deployment.mode === 'repository' && setup.deployment.repository !== undefined) {
                        const request = store.triggers.get(ended.origin.triggerId)?.text ?? ''
                        runtime.enqueueTicketTerminal(ended.id, pullEndNotices(ended, request, setup.deployment.repository))
                    }
                    // R2 §8.2: an acknowledgement is natural expression, so it is composed by the Dialogue role from a closed notice,
                    // not by the deciding model and not by a mechanical template — except the non-human test-directory event,
                    // whose queue acknowledgement is the deterministic text (`enqueueTicketAck`).
                    if (event.type === 'ticket.created') {
                        const ticket = store.tickets.get(event.data.ticketId)
                        const origin = ticket === undefined ? undefined : store.triggers.get(ticket.origin.triggerId)
                        if (ticket !== undefined && origin !== undefined) {
                            // R2-4: the searchable projection carries the verified owner/audience, and only bounded task metadata.
                            const channel = ticket.taskChannel ?? origin.channel
                            // Persist the minimal source metadata FIRST: a failed write rolls back the ticket transaction and
                            // must not leave an in-memory index projection that no durable tombstone can name.
                            runtime.rememberSourceMeta({
                                id: `ticket:${ticket.id}`, owner: origin.actor.id,
                                audience: channel?.address?.kind === 'private' ? 'private' : 'group', groupId: channel?.thread ?? null,
                                revision: policyVersion(store.settings()), generation: 1, at: ticket.updatedAt
                            })
                            runtime.sessionIndex.add({
                                id: `ticket:${ticket.id}`, owner: origin.actor.id,
                                audience: channel?.address?.kind === 'private' ? 'private' : 'group', groupId: channel?.thread ?? null,
                                topic: ticket.title.slice(0, 80), at: ticket.updatedAt, revision: policyVersion(store.settings()), generation: 1,
                                text: ticket.title.slice(0, 600)
                            })
                        }
                        // M34 单任务许可：原 Engine 创建 Ticket 后在这里一次绑定票号；绑定任务本批不排 ack
                        // 自然通知轮（详案 §5.3——只要文件，不要通知，外发文本恒 0）。
                        // The isolated B6 intake emits ACK itself only after the ticket is durably bound to the claim.
                        if (b6Isolation === undefined && !runtime.m34ClaimTicket(event.data.ticketId)) runtime.enqueueTicketAck(event.data.ticketId)
                    }
                    // R3 §3.2: an executor document reported with a Report is sealed by the fixed-code publisher effect after the
                    // report transaction commits — never by a model round and never by an arbitrary write tool.
                    if (event.type === 'assignment.reported' && event.data.hasDocument) {
                        runtime.effects.enqueue('artifact_publish', `artifact:${event.data.ticketId}:${event.data.assignmentId}`,
                            { ticketId: event.data.ticketId, assignmentId: event.data.assignmentId, mode: 'report' })
                    }
                    // A ticket that ended no longer feeds the index, and the material bound to it stops being reusable.
                    // E03: revoke the exact source id/revision/generation through the durable tombstone chain, and fence EVERY
                    // real consumer (other Sessions included) — not only the ticket's own conversation.
                    if (event.type === 'ticket.ended') {
                        const id = `ticket:${event.data.ticketId}`
                        const roundAgent = runtime.taskSessions.get(event.data.ticketId)
                        runtime.taskSessions.delete(event.data.ticketId)
                        if (roundAgent !== undefined) runtime.taskTicketsByAgent.delete(roundAgent)
                        const entry = runtime.sessionIndex.get(id) ?? runtime.sourceMeta.get(id)
                        runtime.revokeSources([{ id, ...(entry === undefined ? {} : { revision: entry.revision, generation: entry.generation }) }], 'ticket ended')
                        // R3 §3.2: an end that carries no executor document gets the ledger's mechanical status-only fallback —
                        // real references only, no reconstructed Report, and it never blocks or delays the control that already happened.
                        const endedHere = store.tickets.get(event.data.ticketId)
                        // #47 D6: a failed/automatic end must not enqueue a `status_only` placeholder seal.
                        const failedEnd = endedHere?.ended?.outcome === 'failed' || event.data.automatic === true
                        // #48 D7: a short result already delivered as text (`myfish:text-delivery:<ticket>`) never gets a
                        // mechanical `status_only` placeholder seal — the text delivery is the whole result.
                        const textDelivered = store.get(`myfish:text-delivery:${event.data.ticketId}`) !== undefined
                        if (endedHere !== undefined && !failedEnd && !textDelivered
                            && !endedHere.assignments.some(item => item.report?.document !== undefined)) {
                            runtime.effects.enqueue('artifact_publish', `artifact-status:${event.data.ticketId}`,
                                { ticketId: event.data.ticketId, mode: 'status_only', reason: event.data.outcome })
                        }
                    }
                }
            })
            // Update the `evals` health entry on every pass if an evaluation failed as unavailable within the last hour.
            const evals = board.claim('evals', { state: 'ready', detail: 'No unavailable Eval in the last hour' })
            const evaluateDue = () => { engine.evaluateDue(); evals.set(evalsHealth(store)) }
            const passes = this.passes = new Passes({
                engine: { receive: trigger => engine.receive(runtime.withRoute(trigger)), evaluateDue }, effects,
                health: this.runtimeHealth, lifetime: this.lifetime, configured: () => setup.configured(), closing: () => this.closing(),
                securityTick: () => { this.observeChannelPolicy() }, holdEvaluateDue: () => m34.holdEvaluateDue()
            })
            this.sourceDeps = {
                store, engine, outbox, commands, sources, get ready() { return runtime.ready },
                get deployment() { return setup.deployment }, configured: () => setup.configured(),
                get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem }, receive: trigger => passes.receive(trigger)
            }
            this.toolHost = {
                context: ctx, engine, store, prompts, sessions, settings: this.settings, assessor, resources,
                get github() { return runtime.context({ kind: 'github', health: ['github'] }) },
                requestPass: () => { passes.request() }, sendReplies: () => outbox.sent(),
                onToolBundleRequest: request => this.handleWorkerToolBundleRequest(request),
                canIngestStickerUrl: ticket => this.canIngestStickerUrl(ticket),
                ingestStickerUrl: input => this.ingestStickerUrlForWorker(input),
                quietly: run => { this.quiet++; try { return run() } finally { this.quiet-- } }
            }
            // R2 product composition: approvals and admission live in the same Store as the ticket ledger; role sessions,
            // queues, the context index and source dependencies are constructed here (not in a fixture) and driven by the QQ
            // Router path.
            const authority = {
                get: (name: string): unknown => store.get(name),
                set: (name: string, value: unknown): void => { store.set(name, value as never) },
                keys: (prefix: string): string[] => store.keys(prefix),
            }
            this.approvals = new Approvals({ authority })
            const admissionStore: AdmissionStore = {
                get: (scope: string) => store.get(KV.router.admission(scope)),
                set: (record: AdmissionRecord) => { store.set(KV.router.admission(record.scope), record) },
            }
            this.admission = new AdmissionBarrier(admissionStore)
            // R4 §4.2: the narrow authority the OV broker reads. Values are computed per call from current trusted state.
            this.memoryAuthority = createMyFishMemoryAuthority({
                ownerId: () => this.managementOwnerId(),
                policyEpoch: () => this.admission.epoch(MYFISH_POLICY_SCOPE),
                audienceOf: scope => /^qq:private:[^:]+$/u.test(scope) ? 'owner_private'
                    : /^qq:group:[^:]+$/u.test(scope) ? 'group' : /^task:[^:]+$/u.test(scope) ? 'task_private' : null,
                sourceState: sourceId => {
                    const tombstone = this.sourceTombstones.get(sourceId) ?? this.store.get(KV.router.sourceTombstone(sourceId))
                    if (tombstone !== undefined) return {
                        denied: true, generation: tombstone.generation, revision: tombstone.revision ?? null,
                    }
                    if (this.isCanonicalMaintenanceSourceId(sourceId)) {
                        const canonical = this.canonicalMaintenanceSource(sourceId)
                        return canonical === null
                            ? { denied: false, generation: 0, revision: null }
                            : { denied: false, generation: canonical.generation, revision: canonical.revision }
                    }
                    const meta = this.sourceMeta.get(sourceId) ?? this.store.get(KV.router.sourceMeta(sourceId))
                    return {
                        denied: false,
                        generation: meta?.generation ?? 0,
                        revision: meta?.revision ?? null,
                    }
                },
                maintenanceSource: sourceId => this.canonicalMaintenanceSource(sourceId),
                maintenanceViewAllowed: view => this.maintenanceViewAllowed(view),
                // R4/R5 closeout (package B, strict mode): the exact admission tuple the memory plugin relays to the
                // OpenViking authority. Both callbacks re-read the durable admission/policy/scope facts on every call;
                // they are only consulted when the plugin's `authorityAdmission` switch is explicitly on.
                maintenanceScopeOfSession: sessionId => this.maintenanceSessionScopeOf(sessionId),
                maintenanceSourceIds: scopeId => this.maintenanceSourceIdsForScope(scopeId),
                // Strict v2 (long-term lifecycle) and the defensive relay read-only view. Both are dormant unless the
                // fresh v2 provider asks for them; the legacy v1 provider keeps using the callbacks above only.
                maintenanceProvenanceWindow: scopeId => this.maintenanceProvenanceWindow(scopeId),
                maintenanceWithdrawals: () => this.maintenanceWithdrawals(),
                sentReceipt: intentId => {
                    const receipt = this.store.receipts.get(intentId)
                    if (receipt === undefined || receipt.status !== 'sent') return null
                    const confirmation = receipt.delivery?.channel_confirmation
                    const channel = receipt.channel
                    return {
                        intent_id: intentId,
                        message_id: confirmation?.channel_message_id ?? null,
                        channel: channel === undefined ? null : {
                            source: channel.source,
                            thread: channel.thread,
                            kind: channel.address?.kind === 'private' ? 'private' : 'group',
                        },
                        at: receipt.delivery?.updated_at ?? null,
                    }
                },
                // rev5 (D1): the full receipt state, so a durably `dropped` intent is never mistaken for one still in flight.
                receiptStatus: intentId => {
                    const receipt = this.store.receipts.get(intentId)
                    return receipt === undefined ? 'missing'
                        : receipt.status === 'sent' ? 'sent'
                        : receipt.status === 'pending' ? 'pending'
                        : 'dropped'
                },
                // R4 §6.2: the real inbound and assistant-final bindings; both are durable and re-checked on every capture.
                inboundCapture: messageId => this.inboundCaptureRow(messageId),
                inboundReceipt: inboundId => {
                    const receive = this.store.channelReceive.get(inboundId)
                    return receive === undefined
                        ? null
                        : { trigger_id: receive.trigger_id, audience: typeof receive.audience === 'string' ? receive.audience : null }
                },
                sentCapture: messageId => this.sentCaptureRow(messageId),
                // D8: the authoritative sent body of each bubble lives on its own Outbox receipt; the canonical text is
                // the ordered concatenation of only the `sent` bubbles in myfish-memory-authority.canonicalSent.
                sentReceiptText: intentId => {
                    const receipt = this.store.receipts.get(intentId)
                    return receipt !== undefined && receipt.status === 'sent' ? receipt.text : null
                },
                dialogueSession: sessionId => this.dialogueSessionRow(sessionId) !== null,
                // D8 replay race: the map is keyed by logical session, so compare the DSH agent-session id held by each turn.
                dialogueTurnActive: sessionId => [...this.dialogueToolTurns.values()].some(state => state.handle.agentSessionId === sessionId),
                memoryScopeOfSession: sessionId => this.memoryScopeRow(sessionId),
            })
            // R4 §9 / #46 D3: the adapter is a REAL composition-root object; the default is OFF (0 calls). The dynamic
            // transport reads the merged runtime config and `process.env[apiKeyEnv]` on every send, so a saved override or
            // a rotated key takes effect without a restart; an unavailable/invalid config degrades to Brain (fail-closed).
            this.jevOptions = {
                transport: createDynamicJevTransport(() => this.effectiveJevConfig()),
                enabled: () => this.jevDynamicEnabled,
                shadow: () => this.jevMode() !== 'bypass',
                questionRevision: 'jev-q-v1',
                policyEpoch: () => this.admission.epoch(MYFISH_POLICY_SCOPE),
                // #46 D3: read the deadline on every classify so a saved runtime override takes effect on the next call.
                deadlineMs: () => this.effectiveJevConfig().deadlineMs ?? JEV_DEADLINE_MS_DEFAULT,
            }
            this.jevDynamicEnabled = true
            this.jevAdapter = createJevAdapter(this.jevOptions)
            // D6/D9: ordinary Dialogue chat is the only debounced queue; control commands, approvals, management commands,
            // onboarding and pipeline notices do not wait on the chat window (the QQ intake consumes control traffic before
            // any role turn, and Brain/notice turns keep the legacy zero-delay queue).
            const dialogueDefaults = store.settings().dialogue
            this.roleQueues = new RoleQueues({
                coalesceMs: dialogueDefaults.debounceCoalesceMs, maxWaitMs: dialogueDefaults.debounceMaxWaitMs, maxPending: 32,
            })
            this.immediateQueues = new RoleQueues({ coalesceMs: 0, maxWaitMs: 0, maxPending: 32 })
            // The OV plugin reads this service per operation; providing it later would make broker reads fail closed until then.
            try { ctx.provide('myFishMemoryAuthority', this.memoryAuthority) }
            catch (error) { ctx.logger.warn('dsh-superagent: myFishMemoryAuthority already provided: %s', String(error)) }
            // Internal trusted lookup for the later capture adapter. It returns source refs only after the durable
            // canonical binding and, for assistant finals, the unique Outbox receipt are currently verified.
            try {
                ctx.provide('myFishMemorySourceReferences', Object.freeze({
                    inbound: (messageId: string) => this.canonicalMaintenanceSourceRef('inbound', messageId),
                    sent: (messageId: string) => this.canonicalMaintenanceSourceRef('sent', messageId),
                }))
            } catch (error) {
                ctx.logger.warn('dsh-superagent: myFishMemorySourceReferences already provided: %s', String(error))
            }
            this.sessionIndex = new SessionIndex(entry => this.isEntryAuthorized(entry))
            this.sourceDependencies = new SourceDependencies()
            const roleInputsBySessionId = new Map<string, RoleOpenInput>()
            const roleHost = {
                agents: {
                    create: async (options: unknown) => {
                        const input = options as { sessionId: string; agentOptions?: unknown; setup?: unknown }
                        try { return await ctx.agents.create(input as never) as never }
                        catch (error) {
                            // A restored transcript is resumable only when a durable item-fingerprint manifest proves
                            // none of its previously exposed Diary/Expression material was withdrawn.
                            if ((error as { name?: unknown }).name !== 'SessionAlreadyExistsError' && !String(error).includes('already exists')) throw error
                            const manifest = this.store.get(KV.router.rolePromptMaterials(input.sessionId))
                            if (!isRolePromptMaterialManifest(manifest)) {
                                const roleInput = roleInputsBySessionId.get(input.sessionId)
                                if (roleInput !== undefined) this.fenceRolePromptSession(roleInput.logicalSessionId,
                                    input.sessionId, 'restored role transcript has no prompt-material manifest')
                                throw new Error('ROLE_SESSION_PROMPT_MANIFEST_MISSING')
                            }
                            return await ctx.agents.resume({ resumeSessionId: input.sessionId, agentOptions: input.agentOptions, setup: input.setup } as never) as never
                        } finally {
                            roleInputsBySessionId.delete(input.sessionId)
                        }
                    },
                },
                snapshot: (input: { role: 'brain' | 'dialogue' | 'worker'; audience: 'group' | 'private' | 'task'; at: string }) => this.roleSnapshot(input),
                loadPromptMaterialManifest: (agentSessionId: string) => this.store.get(KV.router.rolePromptMaterials(agentSessionId)),
                savePromptMaterialManifest: (agentSessionId: string, manifest: RolePromptMaterialManifest) =>
                    this.store.set(KV.router.rolePromptMaterials(agentSessionId), manifest),
                onPromptMaterialWithdrawal: (logicalSessionId: string, agentSessionId: string, reason: string) =>
                    this.fenceRolePromptSession(logicalSessionId, agentSessionId, reason),
                bindPersonaSources: (logicalSessionId: string, sources: NonNullable<RoleSnapshot['personaSources']>) => {
                    try {
                        if (this.personaLearningEnabledSource?.() !== true || !this.channelPolicyHealthy
                            || this.admission.state(MYFISH_POLICY_SCOPE).denied) return false
                        const owner = this.managementOwnerId()
                        const ownerBinding = this.memoryAuthority?.currentOwner()
                        if (owner === '' || this.admission.state(`qq:private:${owner}`).denied
                            || ownerBinding?.ok !== true || ownerBinding.owner_id !== owner
                            || sources.some(source => source.owner !== owner || source.policy_epoch !== ownerBinding.policy_epoch || source.ref.audience !== 'owner_private')) return false
                        for (const source of sources) {
                            const state = this.memoryAuthority?.sourceState(source.ref.id)
                            if (state?.denied === true || (state !== undefined && state.generation !== source.ref.generation)) return false
                        }
                        for (const source of sources) {
                            const ref = source.ref
                            const personaEntry: RuntimeSourceMeta = {
                                id: ref.id, owner: source.owner, audience: 'private', groupId: source.owner,
                                revision: ref.revision, generation: ref.generation, at: new Date().toISOString(),
                            }
                            this.rememberSourceMeta(personaEntry)
                            this.recordProvenanceSource(personaEntry)
                            this.rememberSourceConsumer(ref.id, logicalSessionId)
                            this.sourceDependencies.bind(logicalSessionId, {
                                id: ref.id, revision: ref.revision, generation: ref.generation, audience: 'private', purpose: 'persona-behavior',
                            })
                            if (!this.sourceDependencies.isCurrent(logicalSessionId, ref.id, ref.generation)) return false
                        }
                        return true
                    } catch {
                        // A failed dependency bind suppresses only the learned section; native chat remains unaffected.
                        return false
                    }
                },
                profile: (input: { role: 'brain' | 'dialogue' | 'worker'; purpose?: string; taskRef?: string; turn?: 'decision' | 'progress'; audience: 'group' | 'private' | 'task' }) => this.roleProfile(input),
                beforeOpen: (sessionId: string, input: RoleOpenInput) => {
                    this.recordMemoryScope(sessionId, input, input.role)
                    roleInputsBySessionId.set(sessionId, input)
                    if (this.b6Isolation?.real === true && input.purpose === 'task-execution'
                        && input.taskRef !== undefined && this.isB6GrantTicket(input.taskRef)) {
                        this.b6Isolation?.modelBudget?.registerSession(sessionId)
                    }
                },
                decorate: (agentCtx: unknown, _agent: unknown, input: RoleOpenInput) => this.decorateRole(agentCtx, input),
                scopeLocal: (input: { role: 'brain' | 'dialogue' | 'worker'; purpose?: string; taskRef?: string; turn?: 'decision' | 'progress'; audience: 'group' | 'private' | 'task' }) =>
                    this.scopeLocalTools(input),
                agentOptions: (role: RoleOpenInput['role']) => {
                    // #46 D2: Worker uses executor.model; Brain/Dialogue use `models.*` (SQLite) over YAML over the DSH
                    // default. Eval/Orchestrator keep the shared `eval.model` route (never the Brain/Dialogue override).
                    if (role === 'worker') return store.settings().executor.model ?? {}
                    if (this.b6Isolation?.real === true && role === 'brain') return { provider: 'pinaic', model: 'gpt-6-luna', maxTokens: 800 }
                    const roleModel = role === 'brain' ? store.settings().models.brain : store.settings().models.dialogue
                    const yamlModel = role === 'brain' ? this.machine.brainModel : this.machine.dialogueModel
                    const configRoute = roleModel !== null && roleModel !== undefined ? roleModel : yamlModel
                    const route = configRoute !== undefined
                        ? trustedModelRoute(configRoute, roleModel !== null && roleModel !== undefined ? 'models' : role === 'brain' ? 'brainModel' : 'dialogueModel')
                        : hostDefaultModelRoute(ctx)
                    return { provider: route.provider, model: route.model,
                        ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }) }
                },
                admissionDenied: (id: string) => this.admissionDeniedForRole(id),
                projectArguments: (tool: string, args: unknown) => tool === 'brain_decide'
                    ? { trigger_id: (args as { trigger_id?: unknown } | null | undefined)?.trigger_id }
                    : tool === 'brain_progress_notify'
                        ? { event_id: (args as { event_id?: unknown } | null | undefined)?.event_id }
                        : BRAIN_AUX_TOOLS.includes(tool) ? { brain_aux_op: true }
                            : DIALOGUE_TOOLS.includes(tool) ? {}
                                : TASK_TOOLS.includes(tool) ? { task_execution: true } : undefined,
                reserveDispatch: (id: string, toolName: string) => this.reserveDispatch(id, toolName),
                toolRefused: (id: string, toolName: string, reason: string) => this.traceTaskRefusal(id, toolName, reason),
                terminal: (id: string) => {
                    const ticket = this.taskTicketOf(id)
                    return ticket !== undefined ? !liveTicket(ticket) : this.brainJobs.get(id)?.terminal === true
                },
                dispatchCount: (id: string) => {
                    const ticket = this.taskTicketOf(id)
                    return ticket !== undefined ? (ticket.taskBudget?.dispatches ?? 0) : this.budget(id).dispatches
                },
                maxDispatches: (id: string) => { const ticket = this.taskTicketOf(id); return ticket !== undefined ? this.directDispatchLimit(ticket) : this.brainDispatchLimit(id) },
                elapsedMs: (id: string) => {
                    const ticket = this.taskTicketOf(id)
                    return ticket !== undefined ? (ticket.taskBudget?.toolMs ?? 0) : Date.now() - this.budget(id).startedAt
                },
                maxElapsedMs: () => ROLE_MAX_ELAPSED_MS,
                expectedArgsDigest: (id: string) => this.taskTicketOf(id) !== undefined
                    ? digestOf({ task_execution: true })
                    : id.startsWith('dialogue:') ? digestOf({}) : this.budget(id).argsDigest,
                // A Dialogue turn has no Router-approved operation argument: its three scope-local tools are the
                // operation, so the per-call digest is the constant empty projection and the batch set is absent.
                expectedArgsDigests: (id: string) => id.startsWith('dialogue:') ? undefined : this.expectedBrainArgsDigests(id),
                policyEpoch: (id: string) => {
                    const ticket = this.taskTicketOf(id)
                    return ticket !== undefined ? ticket.assignments.length : this.budget(id).epoch
                },
            }
            this.roleSessions = new RoleSessions(roleHost)
            // T05 (#99): one shared sticker library/ingest service for inbound capture, Dialogue sending, Brain tools and console.
            const stickerStore = this.stickerStore = new StickerStore({ stateDir: machine.stateDir })
            this.stickerIngest = new StickerIngestService({ store: stickerStore, reviewer: this.createStickerReviewer() })
            this.onboarding = new OnboardingRuntime({
                store: this.store,
                profile: () => this.myFish(),
                memory: () => this.openVikingMemoryControl(),
                ownerId: () => this.managementOwnerId(),
                dshSessionId: ownerId => this.roleSessions.agentSessionIdOf(`brain:private:${ownerId}`)
                    ?? this.roleSessions.agentSessionIdOf(`dialogue:private:${ownerId}`),
                refreshBrain: ownerId => this.refreshOwnerBrainGeneration(ownerId),
            })
            this.ready = this.initialize()
        } catch (error) {
            // Release the database and state lock if initialization fails so an in-process restart can reacquire them.
            try { opened?.close() } finally { release() }
            throw error
        }
    }
    get health(): Readonly<Record<string, Health>> { return this.board.all }
    /** Aborted when dsh-superagent stops or loses its state directory lock, cancelling running reads and subprocesses. */
    get lifetime(): AbortSignal { return this.stopped.signal }
    context(kind: { kind: string; health: readonly string[] }): SourceContext { return sourceContextOf(this.sourceDeps, kind) }
    /** Resolved deployment; throws while waiting for setup (`!configured()`). */
    get deployment(): Deployment { return this.setup.deployment }
    configured(): boolean { return this.setup.configured() }
    /** Whether processing is paused; the Router's policy input. */
    get processingPaused(): boolean { return this.paused() }
    get setupProblem(): SetupProblem | undefined { return this.setup.problem }
    /** Why the Feishu bot is unavailable even though the Feishu Source configures a CLI. */
    get feishuProblem(): SetupProblem | undefined { return this.setup.feishuProblem }
    links(): LinkTarget {
        const resolved = this.setup.configured() ? this.setup.deployment : undefined
        const links = resolved ? { ...resolved.mode === 'repository' && resolved.repository !== undefined ? { repository: resolved.repository } : {},
          ...(resolved.feishu ? { feishu: resolved.feishu } : {}) } : {}
        return channel => this.sources.link(channel, links)
    }
    ticketEnvironment(ticket: Ticket): Variable[] {
        const trigger = sourceTrigger(this, ticket)
        const { setup: { deployment }, sources } = this
        return ticketEnvironment({ deployment, sources, settings: this.store.settings(), ticket, ...trigger ? { trigger } : {} })
    }
    checkSetup(): void { this.setup.check() }
    /**
     * R1 §7.2: a Source that does not hand the Router a route plan gets one here. A message continues the ticket whose own
     * origin message roots its thread (`root_id`); otherwise exactly one live/resumable ticket is reached, and anything else
     * is assessed without fanning the message out to the other subscribed tickets.
     */
    private withRoute(trigger: Trigger): Trigger {
        if (trigger.meta?.route !== undefined) return trigger
        const ids = new Set<string>()
        for (const key of trigger.threads.map(threadKey)) {
            const thread = this.store.threads.get(key)
            for (const id of thread?.subscriptions ?? []) if (!thread?.context?.includes(id)) ids.add(id)
        }
        const candidates = [...ids].map(id => this.store.tickets.get(id)).filter((ticket): ticket is Ticket =>
            ticket !== undefined && (liveTicket(ticket) || (trigger.human && ticket.ended?.by !== 'human')))
        const root = typeof trigger.meta?.rootId === 'string' ? trigger.meta.rootId : undefined
        const rooted = root === undefined ? [] : candidates.filter(ticket => {
            const origin = this.store.triggers.get(ticket.origin.triggerId)
            return origin?.meta?.messageId === root
        })
        const chosen = rooted.length === 1 ? rooted : candidates.length === 1 ? candidates : []
        const route: RoutePlan = chosen.length === 1 ? { mode: 'exact', ticketId: chosen[0]!.id } : { mode: 'evaluate' }
        return { ...trigger, meta: { ...trigger.meta, route } }
    }
    /** The per-call admission fact for a role session: its own role scope or the conversation scope it belongs to. */
    admissionDeniedForRole(logicalSessionId: string, admittedGeneration?: number): boolean {
        // An unreadable/removed trusted policy is a denial for every audience consumer, independent of the
        // role/scope admission record and of whether the in-memory refs were already cleared.
        if (this.channelPolicySource !== undefined && !this.channelPolicyHealthy) return true
        // E03 tool-call point: the profile guard re-reads this on EVERY tool call. A revocation bumps the
        // durable generation, so a call from a turn opened before the bump is denied even though the in-memory
        // dependency refs were already cleared (the stale-ref check alone would fail open here).
        if (admittedGeneration !== undefined && this.sessionGeneration(logicalSessionId) !== admittedGeneration) return true
        if (this.admission.state(`role:${logicalSessionId}`).denied) return true
        // A source revoked mid-turn is a live-state denial for every real call of this consumer, independent of
        // whether its conversation scope was also denied (ticket/source revocation is not a scope deny).
        if (this.sourceDependencies.isStale(logicalSessionId)) return true
        const scope = this.roleScopes.get(logicalSessionId)
        return scope !== undefined && this.admission.state(scope).denied
    }
    /** Install the trusted host channel-policy accessor. It is re-read on every security tick, never model input. */
    setChannelPolicySource(read: () => ChannelPolicy | undefined): void { this.channelPolicySource = read }

    /**
     * E03 revocation of one SOURCE id/revision/generation, not one scope. Durable order:
     * source tombstone/watermark and the consumers' bumped Session generations are written first (inside the
     * caller's transaction when there is one), then, after commit, the projection is torn down, live transcripts
     * are fenced and unsent drafts are withdrawn. A persistence failure keeps the in-memory tombstone/fence in
     * force (fail closed) and reports `durable:false`.
     */
    private revokeSources(sources: readonly { id: string; revision?: string; generation?: number }[], reason: string,
        extraConsumers: Iterable<string> = []): { sessions: number; drafts: number; indexEntries: number; durable: boolean } {
        const ids = [...new Set(sources.map(source => source.id))]
        const consumers = new Set<string>(extraConsumers)
        // In-memory consumers plus the DURABLE consumer list (a revocation after restart must fence sessions that
        // consumed the source before the process restarted and therefore are absent from the in-memory map).
        for (const id of ids) {
            for (const consumer of this.sourceDependencies.consumersOf(id)) consumers.add(consumer)
            for (const consumer of this.durableConsumersOf(id)) consumers.add(consumer)
        }
        let durable = true
        const at = new Date().toISOString()
        const bumps: { logical: string; generation: number }[] = []
        for (const logical of consumers) {
            const generation = this.sessionGeneration(logical) + 1
            try { this.store.set(KV.router.sessionGeneration(logical), generation) }
            catch (error) {
                durable = false
                // The failed durable bump still fences this process: never reuse the polluted transcript while open.
                this.roleGenerations.set(logical, generation)
                this.ctx.logger.warn('dsh-superagent: Session generation persist failed for %s: %s', logical, String(error))
            }
            bumps.push({ logical, generation })
        }
        const tombstones: { id: string; generation: number; revision: string | null }[] = []
        for (const source of sources) {
            const generation = source.generation ?? this.sourceDependencies.latestGeneration(source.id) ?? 1
            const revision = source.revision ?? null
            try { this.store.set(KV.router.sourceTombstone(source.id), { generation, revision, reason, at }) }
            catch (error) {
                durable = false
                this.sourceTombstones.set(source.id, { generation, revision })
                this.ctx.logger.warn('dsh-superagent: source tombstone persist failed for %s: %s', source.id, String(error))
            }
            tombstones.push({ id: source.id, generation, revision })
        }
        let sessions = 0
        let drafts = 0
        let indexEntries = 0
        const apply = (): void => {
            for (const bump of bumps) {
                this.roleGenerations.set(bump.logical, bump.generation)
                sessions += this.roleSessions.fenceLogicalSession(bump.logical, `source revoked: ${reason}`)
                this.sourceDependencies.clear(bump.logical)
                drafts += this.withdrawDraftsFor(bump.logical)
            }
            this.revokeStaleProjectApprovals()
            for (const tombstone of tombstones) {
                this.sourceTombstones.set(tombstone.id, { generation: tombstone.generation, revision: tombstone.revision })
                if (this.sessionIndex.revoke(tombstone.id)) indexEntries++
            }
            // Keep the watermark even after the map entry is gone: a re-bind at or below it must never be current.
            for (const id of ids) this.sourceDependencies.revoke(id)
            // A durable revocation releases the ephemeral consumer list, but NEVER the sourceMeta row: the preserved
            // meta is the original-owner/scope/revision evidence the relay withdrawals are derived from. The tombstone
            // stays authoritative over it on every read.
            if (durable) for (const id of ids) {
                try { this.store.delete(KV.router.sourceConsumers(id)) } catch { /* The tombstone already fences them. */ }
                this.removeProvenanceSource(id)
            }
        }
        // Outside a transaction this runs immediately; inside one it is discarded on rollback and runs after commit.
        this.store.afterCommit(apply)
        return { sessions, drafts, indexEntries, durable }
    }

    /** The conversation-chain revocation (E03): durable deny first, then every real source consumer, not only this scope. */
    revokeSourceScope(scope: string, reason: string, ownerHint?: string | null): { denied: string; sessions: number; drafts: number; indexEntries: number; durable: boolean } {
        let durable = true
        // Durable relay evidence with the owner that held the scope at revocation time (never the later owner): a
        // group scope alone does not name its owner, so withdrawals for a scope with no source would be unprovable.
        // `null` means the owner cannot be proven: no row is written and the relay fails closed for that scope.
        this.rememberScopeWithdrawal(scope, ownerHint)
        this.revokeProjectApprovalsForScope(scope)
        try { this.admission.deny(scope, reason) }
        catch (error) {
            durable = false
            this.ctx.logger.warn('dsh-superagent: durable scope deny failed for %s: %s', scope, String(error))
        }
        const parsed = parseRevocationScope(scope)
        const affected = new Set<string>()
        for (const [logical, known] of this.roleScopes) if (known === scope) affected.add(logical)
        const indexed = parsed === undefined ? [] : this.sessionIndex.entriesInScope(parsed.kind, parsed.thread)
        const durableEntries = parsed === undefined ? [] : [...this.sourceMeta.values()].filter(meta => (parsed.kind === 'group'
            ? meta.audience === 'group' && meta.groupId === parsed.thread
            : meta.audience === 'private' && meta.groupId === parsed.thread)
            // sourceMeta is preserved as original-owner relay evidence; an already-tombstoned source needs no re-write.
            && !this.sourceTombstones.has(meta.id) && this.store.get(KV.router.sourceTombstone(meta.id)) === undefined)
        const seen = new Set<string>()
        const entries = [...indexed, ...durableEntries].filter(entry => seen.has(entry.id) ? false : (seen.add(entry.id), true))
        const result = this.revokeSources(entries.map(entry => ({ id: entry.id, revision: entry.revision, generation: entry.generation })), reason, affected)
        // Withdraw drafts even when no consumer/entry is known for the scope yet.
        const drafts = result.drafts + this.withdrawScopeDrafts(scope)
        return {
            denied: this.admission.state(scope).denied ? scope : scope, sessions: result.sessions, drafts,
            indexEntries: result.indexEntries, durable: durable && result.durable
        }
    }

    private currentTrustedMaintenancePolicy(): ChannelPolicy | null {
        try {
            if (this.channelPolicySource === undefined || !this.channelPolicyHealthy || this.policyFenced
                || this.policyFenceUnpersisted || this.channelPolicy === undefined) return null
            const live = this.channelPolicySource()
            if (live === undefined) return null
            const normalize = (ids: unknown): string[] | null => Array.isArray(ids) && ids.every(id => isBoundedIdentity(id, 256))
                ? [...new Set(ids as string[])].sort()
                : null
            const ownerIds = normalize(live.owner_ids)
            const allowedGroups = normalize(live.allowed_groups)
            const cachedOwnerIds = normalize(this.channelPolicy.owner_ids)
            const cachedGroups = normalize(this.channelPolicy.allowed_groups)
            if (ownerIds === null || allowedGroups === null || cachedOwnerIds === null || cachedGroups === null) return null
            const observed: ChannelPolicy = { owner_ids: ownerIds, allowed_groups: allowedGroups }
            if (JSON.stringify(ownerIds) !== JSON.stringify(cachedOwnerIds)
                || JSON.stringify(allowedGroups) !== JSON.stringify(cachedGroups)) {
                // Apply this exact live snapshot through the existing deny/tombstone chain before denying this call.
                // A later apparent regrant then observes the persisted revocations instead of reviving old refs.
                const result = this.observeChannelPolicy(() => observed)
                if (!result.durable) this.channelPolicyHealthy = false
                return null
            }
            return observed
        } catch {
            return null
        }
    }

    private maintenanceScopeAllowed(scope: string, owner: string, policy: ChannelPolicy): boolean {
        const parsed = parseRevocationScope(scope)
        if (parsed === undefined || this.admission.state(MYFISH_POLICY_SCOPE).denied || this.admission.state(scope).denied) return false
        if (parsed.kind === 'private') return parsed.thread === owner && policy.owner_ids.includes(owner)
        return policy.owner_ids.includes(owner) && policy.allowed_groups.includes(parsed.thread)
    }

    /** Current trusted policy/owner/barrier check used by both the source facts and the maintenance view callback. */
    private maintenanceViewAllowed(view: MaintenanceView): boolean {
        try {
            if (view.purpose !== 'memory_maintenance' || (view.phase !== 'extract' && view.phase !== 'merge')
                || !isBoundedIdentity(view.ownerId, 128) || !isBoundedIdentity(view.targetScopeId)
                || !isBoundedIdentity(view.scopeId) || !Number.isSafeInteger(view.policyEpoch) || view.policyEpoch < 0) return false
            const owner = this.managementOwnerId()
            const policy = this.currentTrustedMaintenancePolicy()
            if (owner === '' || owner !== view.ownerId || policy === null || !policy.owner_ids.includes(owner)
                || this.admission.state(MYFISH_POLICY_SCOPE).denied
                || this.admission.epoch(MYFISH_POLICY_SCOPE) !== view.policyEpoch) return false
            const target = parseRevocationScope(view.targetScopeId)
            const sourceScope = parseRevocationScope(view.scopeId)
            if (target === undefined || sourceScope === undefined
                || (target.kind === 'private' && target.thread !== owner)
                || !this.maintenanceScopeAllowed(view.targetScopeId, owner, policy)
                || !this.maintenanceScopeAllowed(view.scopeId, owner, policy)) return false
            if (target.kind === 'group' && (sourceScope.kind !== 'group' || view.scopeId !== view.targetScopeId)) return false
            if (target.kind === 'private' && sourceScope.kind === 'private' && view.scopeId !== view.targetScopeId) return false
            if (view.sourceId === null) return view.scopeId === view.targetScopeId && view.revision === null && view.generation === null
            if (!isBoundedIdentity(view.sourceId) || !isBoundedIdentity(view.revision)
                || !Number.isSafeInteger(view.generation) || (view.generation as number) <= 0) return false
            const source = this.canonicalMaintenanceSource(view.sourceId)
            return source !== null && source.ownerId === owner && source.scopeId === view.scopeId
                && source.revision === view.revision && source.generation === view.generation
        } catch {
            return false
        }
    }

    /**
     * R4/R5 closeout (package B, strict mode): the trusted audience scope of one opened DSH role Session, or null when
     * the Session has no current, permitted, same-owner memory namespace. The exact DSH agent-session id is the only
     * accepted key; an OpenViking-derived id is not a registration and fails closed.
     */
    private maintenanceSessionScopeOf(sessionId: string): AuthorityMaintenanceSessionScope | null {
        try {
            if (!isBoundedIdentity(sessionId, 256)) return null
            const row = this.store.get<MemoryScopeRow>(`${MEMORY_SCOPE_PREFIX}${sessionId}`)
            if (row === undefined || row.schema_version !== 1 || row.kind !== 'scoped') return null
            if (typeof row.scope_id !== 'string') return null
            const owner = this.managementOwnerId()
            const policy = this.currentTrustedMaintenancePolicy()
            if (owner === '' || policy === null || this.admission.state(MYFISH_POLICY_SCOPE).denied) return null
            if (!this.maintenanceScopeAllowed(row.scope_id, owner, policy)) return null
            const parsed = parseRevocationScope(row.scope_id)
            if (parsed === undefined) return null
            // Strict-mode link: the row must name the exact logical role Session that opened this Agent Session and
            // the generation it was admitted at. A prompt/policy fence bumps `sessionGeneration(logical)` without any
            // canonical source tombstone, so a row left behind by the fenced Session must stop admitting here. Rows
            // written before this link existed (or any inconsistent logical/scope pair) fail closed in strict mode.
            const logicalSessionId = row.logical_session_id
            const admittedGeneration = row.generation
            if (typeof logicalSessionId !== 'string' || !isBoundedIdentity(logicalSessionId, 256)
                || !Number.isSafeInteger(admittedGeneration) || (admittedGeneration as number) < 1) return null
            const suffix = `${parsed.kind}:${parsed.thread}`
            if (!logicalSessionId.endsWith(`:${suffix}`)) return null
            const rolePrefix = logicalSessionId.slice(0, logicalSessionId.length - suffix.length - 1)
            if (!isBoundedIdentity(rolePrefix, 64) || rolePrefix.includes(':')) return null
            if (this.sessionGeneration(logicalSessionId) !== admittedGeneration) return null
            // A canonical source tombstone is a local withdrawal the OpenViking authority has never seen (the product
            // has no relay yet). OpenViking's grant keeps its old sources and only re-checks scope/epoch per permit, so
            // a fresh same-scope admission could expose data the SA already withdrew. Block the whole scope instead of
            // silently serving a source-filtered view; a regrant/restoration does not reopen it.
            if (this.hasUnrelayedCanonicalWithdrawal(row.scope_id)) return null
            if (parsed.kind === 'private') {
                if (parsed.thread !== owner || row.allow_self !== true || row.peer_ids.length !== 0) return null
                return Object.freeze({ scopeId: row.scope_id, allow_self: true, peer_ids: Object.freeze([] as string[]) })
            }
            const peer = `qq-group-${parsed.thread}`
            if (row.allow_self !== false || row.peer_ids.length !== 1 || row.peer_ids[0] !== peer) return null
            return Object.freeze({ scopeId: row.scope_id, allow_self: false, peer_ids: Object.freeze([peer]) })
        } catch {
            return null
        }
    }

    /**
     * The canonical source ids currently registered for one permitted audience scope. Candidates are returned BEFORE
     * any per-source verdict: the authority re-verifies every id (canonical binding, owner, same scope, live
     * generation, tombstone) and fails the whole tuple closed on a stale/revoked/missing candidate.
     */
    private maintenanceSourceIdsForScope(scopeId: string): readonly string[] | null {
        try {
            const owner = this.managementOwnerId()
            const policy = this.currentTrustedMaintenancePolicy()
            if (owner === '' || policy === null || this.admission.state(MYFISH_POLICY_SCOPE).denied) return null
            const parsed = parseRevocationScope(scopeId)
            if (parsed === undefined || !this.maintenanceScopeAllowed(scopeId, owner, policy)) return null
            const ids: string[] = []
            for (const fullKey of this.store.keys(KV.router.sourceMeta.prefix)) {
                const id = fullKey.slice(KV.router.sourceMeta.prefix.length)
                if (!this.isCanonicalMaintenanceSourceId(id)) continue
                const meta = this.store.get<RuntimeSourceMeta>(fullKey)
                if (meta === undefined || !isRuntimeSourceMeta(meta, id)) continue
                if (parsed.kind === 'group'
                    ? meta.audience !== 'group' || meta.groupId !== parsed.thread
                    : meta.audience !== 'private' || meta.groupId !== parsed.thread) continue
                ids.push(id)
            }
            return Object.freeze(ids.sort())
        } catch {
            return null
        }
    }

    /** The audience scope a canonical source id belongs to, from durable facts only (the id, or its Outbox receipt). */
    private canonicalSourceScopeOf(sourceId: string): string | null {
        try {
            if (sourceId.startsWith(CANONICAL_INBOUND_SOURCE_PREFIX)) {
                const eventKey = sourceId.slice(CANONICAL_INBOUND_SOURCE_PREFIX.length)
                const match = /^qq:v1:[^:]+:(private|group):([^:]+):.+$/u.exec(eventKey)
                if (match === null || !isBoundedIdentity(match[2], 256)) return null
                return `qq:${match[1]}:${match[2]}`
            }
            if (sourceId.startsWith(CANONICAL_SENT_SOURCE_PREFIX)) {
                const intentId = sourceId.slice(CANONICAL_SENT_SOURCE_PREFIX.length)
                const receipt = this.store.receipts.get(intentId)
                const kind = receipt?.channel.address?.kind
                const conversationId = receipt?.channel.address?.conversation_id
                if ((kind !== 'private' && kind !== 'group') || !isBoundedIdentity(conversationId, 256)) return null
                return `qq:${kind}:${conversationId}`
            }
            return null
        } catch {
            return null
        }
    }

    /**
     * Whether a canonical source tombstone was never relayed to the OpenViking authority. A tombstone that cannot be
     * attributed to an audience scope blocks every scope (fail closed): the alternative is guessing which provider
     * data it covered.
     */
    private hasUnrelayedCanonicalWithdrawal(scopeId: string): boolean {
        // The in-memory ledger also holds a revocation whose durable tombstone write FAILED. It still fences this
        // process (fail closed), so a same-runtime regrant must not slip past a row that only sees the store.
        for (const sourceId of this.sourceTombstones.keys()) {
            if (!this.isCanonicalMaintenanceSourceId(sourceId)) continue
            const scope = this.canonicalSourceScopeOf(sourceId)
            if (scope === null || scope === scopeId) return true
        }
        for (const fullKey of this.store.keys(KV.router.sourceTombstone.prefix)) {
            const sourceId = fullKey.slice(KV.router.sourceTombstone.prefix.length)
            if (!this.isCanonicalMaintenanceSourceId(sourceId)) continue
            const scope = this.canonicalSourceScopeOf(sourceId)
            if (scope === null || scope === scopeId) return true
        }
        return false
    }

    /**
     * Strict-v2 active window: the durable, already-verified canonical sources of ONE permitted audience scope.
     * Unlike v1 this does not require a live capture binding (retention may prune it); it does require the preserved
     * sourceMeta row to still agree on owner/scope/revision/generation and no tombstone anywhere. Any disagreement
     * fails the whole scope closed; the legacy v1 provider never reads this.
     */
    private maintenanceProvenanceWindow(scopeId: string): readonly AuthorityProvenanceSource[] | null {
        try {
            const owner = this.managementOwnerId()
            const policy = this.currentTrustedMaintenancePolicy()
            if (owner === '' || policy === null || this.admission.state(MYFISH_POLICY_SCOPE).denied) return null
            if (parseRevocationScope(scopeId) === undefined || !this.maintenanceScopeAllowed(scopeId, owner, policy)) return null
            const row = this.store.get<ScopeProvenanceRow>(`${MEMORY_PROVENANCE_PREFIX}${scopeId}`)
            if (!isScopeProvenanceRow(row, scopeId) || row.owner_id !== owner) return null
            const out: AuthorityProvenanceSource[] = []
            for (const entry of row.active) {
                if (!this.isCanonicalMaintenanceSourceId(entry.source_id)) return null
                const meta = this.sourceMeta.get(entry.source_id) ?? this.store.get(KV.router.sourceMeta(entry.source_id))
                if (!isRuntimeSourceMeta(meta, entry.source_id) || meta.groupId === null) return null
                const expectedScope = meta.audience === 'private'
                    ? `qq:private:${meta.groupId}` : meta.audience === 'group' ? `qq:group:${meta.groupId}` : null
                if (expectedScope !== scopeId || meta.owner !== owner
                    || meta.revision !== entry.revision || meta.generation !== entry.generation) return null
                if (this.sourceTombstones.has(entry.source_id)
                    || this.store.get(KV.router.sourceTombstone(entry.source_id)) !== undefined) return null
                out.push(Object.freeze({
                    id: entry.source_id,
                    ownerId: owner,
                    scopeId,
                    revision: entry.revision,
                    generation: entry.generation,
                }))
            }
            return Object.freeze(out)
        } catch {
            return null
        }
    }

    /**
     * Read-only defensive relay metadata: every known canonical withdrawal, with the owner that held it at the
     * time. One item per tombstoned source (original owner from the preserved sourceMeta) plus one empty-source item
     * per provably revoked scope that has no source item. Never filtered by the CURRENT owner, never auto-cleared.
     * `[]` = nothing to relay; `null` = the state cannot be verified (unknown scope/owner, corrupt row), so the
     * caller must reject rather than guess.
     */
    private maintenanceWithdrawals(): readonly MaintenanceWithdrawal[] | null {
        try {
            const facts: MaintenanceWithdrawal[] = []
            const seenSources = new Set<string>()
            const scopesWithSourceFacts = new Set<string>()
            const scopeKey = (owner: string, scope: { readonly allow_self: boolean; readonly peer_ids: readonly string[] }): string =>
                `${owner}|${scope.allow_self ? 'self' : `peer:${scope.peer_ids[0] ?? ''}`}`
            const scopeOfMeta = (meta: RuntimeSourceMeta): { readonly allow_self: boolean; readonly peer_ids: readonly string[] } | null => {
                if (meta.groupId === null || !isBoundedIdentity(meta.groupId, 256)) return null
                if (meta.audience === 'private') return Object.freeze({ allow_self: true, peer_ids: Object.freeze([] as string[]) })
                if (meta.audience === 'group') return Object.freeze({ allow_self: false, peer_ids: Object.freeze([`qq-group-${meta.groupId}`]) })
                return null
            }
            // 1) one item per canonical source tombstone (durable plus an in-memory deny whose persist failed).
            const tombstoneIds = new Set<string>(this.sourceTombstones.keys())
            for (const fullKey of this.store.keys(KV.router.sourceTombstone.prefix)) {
                tombstoneIds.add(fullKey.slice(KV.router.sourceTombstone.prefix.length))
            }
            for (const id of tombstoneIds) {
                if (!this.isCanonicalMaintenanceSourceId(id) || seenSources.has(id)) continue
                const meta = this.sourceMeta.get(id) ?? this.store.get(KV.router.sourceMeta(id))
                // An old tombstone whose original owner/scope evidence is gone is NOT guessed: fail closed globally.
                if (!isRuntimeSourceMeta(meta, id) || !isBoundedIdentity(meta.owner, 128)) return null
                const scope = scopeOfMeta(meta)
                if (scope === null) return null
                const tombstone = this.sourceTombstones.get(id) ?? this.store.get(KV.router.sourceTombstone(id))
                if (tombstone !== undefined
                    && (!Number.isSafeInteger(tombstone.generation) || tombstone.generation < 1)) return null
                const generation = tombstone === undefined ? meta.generation : tombstone.generation
                seenSources.add(id)
                scopesWithSourceFacts.add(scopeKey(meta.owner, scope))
                facts.push(Object.freeze({
                    ownerId: meta.owner,
                    scope,
                    sources: Object.freeze([Object.freeze({ source_id: id, generation })]),
                }))
            }
            // 2) provably revoked whole scopes, including a scope removed before it ever had a trusted source.
            const deniedScopes = new Set<string>()
            for (const fullKey of this.store.keys(KV.router.admission.prefix)) {
                const scopeId = fullKey.slice(KV.router.admission.prefix.length)
                const record = this.store.get<AdmissionRecord>(fullKey)
                if (record === undefined || record.denied !== true) continue
                if (parseRevocationScope(scopeId) === undefined) return null
                deniedScopes.add(scopeId)
            }
            const scopeOwners = new Map<string, Set<string>>()
            for (const fullKey of this.store.keys(MEMORY_SCOPE_WITHDRAWAL_PREFIX)) {
                const row = this.store.get<ScopeWithdrawalRow>(fullKey)
                if (row === undefined) return null
                if (!isScopeWithdrawalRow(row, row.scope_id)) return null
                const parsed = parseRevocationScope(row.scope_id)
                if (parsed === undefined) return null
                if (parsed.kind === 'private' && row.owner_id !== parsed.thread) return null
                deniedScopes.add(row.scope_id)
                let owners = scopeOwners.get(row.scope_id)
                if (owners === undefined) {
                    owners = new Set()
                    scopeOwners.set(row.scope_id, owners)
                }
                owners.add(row.owner_id)
            }
            for (const scopeId of [...deniedScopes].sort()) {
                const parsed = parseRevocationScope(scopeId)
                if (parsed === undefined) return null
                const owners = new Set<string>(scopeOwners.get(scopeId) ?? [])
                if (parsed.kind === 'private') owners.add(parsed.thread)
                if (owners.size === 0) {
                    // A group scope name alone does not prove its owner. Only an already-known source fact for this
                    // exact peer may name it; otherwise the whole relay state fails closed.
                    for (const fact of facts) {
                        if (fact.scope !== null && fact.scope.allow_self === false
                            && fact.scope.peer_ids[0] === `qq-group-${parsed.thread}`) {
                            owners.add(fact.ownerId)
                        }
                    }
                }
                if (owners.size === 0) return null
                const scope = parsed.kind === 'private'
                    ? Object.freeze({ allow_self: true, peer_ids: Object.freeze([] as string[]) })
                    : Object.freeze({ allow_self: false, peer_ids: Object.freeze([`qq-group-${parsed.thread}`]) })
                for (const owner of [...owners].sort()) {
                    if (!isBoundedIdentity(owner, 128)) return null
                    if (scopesWithSourceFacts.has(scopeKey(owner, scope))) continue
                    facts.push(Object.freeze({ ownerId: owner, scope, sources: Object.freeze([]) }))
                }
            }
            facts.sort((left, right) => {
                const leftKey = `${left.ownerId}|${left.scope === null ? 'unknown' : left.scope.allow_self ? 'self' : `peer:${left.scope.peer_ids[0] ?? ''}`}|${left.sources[0]?.source_id ?? ''}`
                const rightKey = `${right.ownerId}|${right.scope === null ? 'unknown' : right.scope.allow_self ? 'self' : `peer:${right.scope.peer_ids[0] ?? ''}`}|${right.sources[0]?.source_id ?? ''}`
                return leftKey.localeCompare(rightKey)
            })
            return Object.freeze(facts)
        } catch {
            return null
        }
    }

    private isCanonicalMaintenanceSourceId(sourceId: string): boolean {
        if (!isBoundedIdentity(sourceId, CANONICAL_SOURCE_ID_MAX_LENGTH)) return false
        const inbound = sourceId.startsWith(CANONICAL_INBOUND_SOURCE_PREFIX)
        const sent = sourceId.startsWith(CANONICAL_SENT_SOURCE_PREFIX)
        if (inbound === sent) return false
        const prefix = inbound ? CANONICAL_INBOUND_SOURCE_PREFIX : CANONICAL_SENT_SOURCE_PREFIX
        return isBoundedIdentity(sourceId.slice(prefix.length), CANONICAL_SOURCE_ID_MAX_LENGTH - prefix.length)
    }

    private uniqueInboundCapture(inboundId: string): InboundCaptureRow | null {
        let found: InboundCaptureRow | null = null
        for (const key of this.store.keys(CAPTURE_INBOUND_PREFIX)) {
            const row = this.store.get<InboundCaptureRow>(key)
            if (row?.schema_version !== 1 || row.inbound_id !== inboundId) continue
            if (found !== null) return null
            found = row
        }
        return found
    }

    private uniqueSentCapture(intentId: string): SentCaptureRow | null {
        let found: SentCaptureRow | null = null
        for (const key of this.store.keys(CAPTURE_SENT_PREFIX)) {
            const row = this.store.get<SentCaptureRow>(key)
            if (row?.schema_version !== 1) continue
            if (row.intent_id !== intentId && !(Array.isArray(row.intent_ids) && row.intent_ids.includes(intentId))) continue
            if (found !== null) return null
            found = row
        }
        return found
    }

    private otherInboundCaptureExists(inboundId: string, messageId: string): boolean {
        const currentKey = `${CAPTURE_INBOUND_PREFIX}${messageId}`
        return this.store.keys(CAPTURE_INBOUND_PREFIX).some(key => {
            if (key === currentKey) return false
            const row = this.store.get<InboundCaptureRow>(key)
            return row?.schema_version === 1 && row.inbound_id === inboundId
        })
    }

    /**
     * #79 T04/D4: the origin and the replying channel are the same audience only for a private self-ticket or a
     * same-group reply. A group-origin ticket whose verified `taskChannel` is the owner's private chat is
     * cross-audience: its group words must never enter the private Dialogue history or private inbound capture.
     */
    private sameAudienceTicketReply(origin: Trigger | undefined, ticket: Ticket | undefined, channel: ChannelRef | undefined): boolean {
        if (origin === undefined || ticket === undefined || channel === undefined) return false
        if (ticket.taskChannel !== undefined) return false
        const originChannel = origin.channel
        if (originChannel === undefined) return false
        const kind = originChannel.address.kind
        if (kind === 'private') return channel.address.kind === 'private' && channel.thread === originChannel.thread
        if (kind === 'group') return channel.address.kind === 'group' && channel.thread === originChannel.thread
        return false
    }

    /** #79 T04/D4: whether one origin already owns any durable inbound capture binding (at most one is ever bound). */
    private inboundCaptureBound(inboundId: string): boolean {
        return this.store.keys(CAPTURE_INBOUND_PREFIX).some(key => {
            const row = this.store.get<InboundCaptureRow>(key)
            return row?.schema_version === 1 && row.inbound_id === inboundId
        })
    }

    private otherSentCaptureExists(intentId: string, messageId: string): boolean {
        const currentKey = `${CAPTURE_SENT_PREFIX}${messageId}`
        return this.store.keys(CAPTURE_SENT_PREFIX).some(key => {
            if (key === currentKey) return false
            const row = this.store.get<SentCaptureRow>(key)
            return row?.schema_version === 1
                && (row.intent_id === intentId || (Array.isArray(row.intent_ids) && row.intent_ids.includes(intentId)))
        })
    }

    private revokeAmbiguousCanonicalSource(sourceId: string, revisionHint: string | null, reason: string): void {
        if (!this.isCanonicalMaintenanceSourceId(sourceId)) return
        const tombstone = this.sourceTombstones.get(sourceId) ?? this.store.get(KV.router.sourceTombstone(sourceId))
        const meta = this.sourceMeta.get(sourceId) ?? this.store.get(KV.router.sourceMeta(sourceId))
        const generations = [1, tombstone?.generation ?? 0, meta?.generation ?? 0]
        const generation = Math.max(...generations.filter(value => Number.isSafeInteger(value) && value >= 0))
        const revision = meta?.revision ?? tombstone?.revision ?? revisionHint ?? undefined
        this.revokeSources([{ id: sourceId, revision, generation }], reason)
    }

    /**
     * Builds only metadata for the exact durable QQ receive bound to the Router's canonical inbound row. No request/body
     * labels, ticket projections or model-authored fields supply the scope or source revision.
     */
    private canonicalInboundSourceMeta(sourceId: string, trigger: Trigger, row: InboundCaptureRow,
        receive: ReturnType<Store['channelReceive']['get']>): RuntimeSourceMeta | null {
        const owner = this.managementOwnerId()
        const meta = trigger.meta
        const channel = trigger.channel
        const uniqueBinding = this.uniqueInboundCapture(trigger.id)
        if (owner === '' || uniqueBinding === null || uniqueBinding.inbound_id !== row.inbound_id
            || uniqueBinding.source_event_id !== row.source_event_id || uniqueBinding.audience !== row.audience
            || receive === undefined || !isPlainObject(meta) || channel === undefined
            || sourceId !== `${CANONICAL_INBOUND_SOURCE_PREFIX}${trigger.id}`
            || !this.isCanonicalMaintenanceSourceId(sourceId)
            || trigger.id !== receive.event_key || receive.trigger_id !== trigger.id
            || trigger.source !== QQ_SOURCE || trigger.human !== true || meta.event_key !== trigger.id
            || meta.control === true || meta.injected !== false || meta.replayed !== false
            || channel.source !== QQ_SOURCE || trigger.actor.source !== QQ_SOURCE
            || !isBoundedIdentity(trigger.actor.id, 128)) return null
        const addressKind = channel.address.kind
        const conversationId = channel.address.conversation_id
        const sourceEventId = meta.source_event_id
        const botId = meta.bot_id
        if ((addressKind !== 'private' && addressKind !== 'group') || !isBoundedIdentity(conversationId, 256)
            || channel.thread !== conversationId || trigger.threads[0]?.source !== QQ_SOURCE
            || trigger.threads[0]?.id !== conversationId || !isBoundedIdentity(sourceEventId, 256)
            || typeof botId !== 'number' || !Number.isSafeInteger(botId) || botId < 0
            || typeof receive.payload_sha256 !== 'string' || !/^[0-9a-f]{64}$/u.test(receive.payload_sha256)) return null
        if (eventKeyOf({ botId, channel: addressKind, conversationId, sourceEventId }) !== trigger.id) return null
        if (!exactAudience(receive.audience, addressKind, conversationId)
            || !exactAudience(meta.audience, addressKind, conversationId)
            || row.inbound_id !== trigger.id || row.source_event_id !== sourceEventId
            || row.audience !== (addressKind === 'private' ? 'owner_private' : 'group')) return null
        if (addressKind === 'private' && (conversationId !== owner || trigger.actor.id !== owner)) return null
        const policy = this.currentTrustedMaintenancePolicy()
        const scopeId = `qq:${addressKind}:${conversationId}`
        if (policy === null || !this.maintenanceScopeAllowed(scopeId, owner, policy)) return null
        return {
            id: sourceId, owner,
            audience: addressKind === 'private' ? 'private' : 'group',
            groupId: conversationId,
            revision: receive.payload_sha256,
            generation: 1,
            at: row.delivered_at,
        }
    }

    /** A source is canonical only when one durable capture binding still resolves to a sent QQ `reply` receipt. */
    private canonicalSentSourceMetaForChannel(sourceId: string, intentId: string, channel: ChannelRef,
        messageKind: DialogueJob['kind']): RuntimeSourceMeta | null {
        const owner = this.managementOwnerId()
        if (owner === '' || messageKind !== 'reply' || sourceId !== `${CANONICAL_SENT_SOURCE_PREFIX}${intentId}`
            || !this.isCanonicalMaintenanceSourceId(sourceId) || this.uniqueSentCapture(intentId) === null) return null
        const kind = channel.address?.kind
        const conversationId = channel.address?.conversation_id
        if (channel.source !== QQ_SOURCE || (kind !== 'private' && kind !== 'group')
            || !isBoundedIdentity(conversationId, 256) || channel.thread !== conversationId) return null
        if (kind === 'private' && conversationId !== owner) return null
        const policy = this.currentTrustedMaintenancePolicy()
        const scopeId = `qq:${kind}:${conversationId}`
        if (policy === null || !this.maintenanceScopeAllowed(scopeId, owner, policy)) return null
        return {
            id: sourceId, owner, audience: kind === 'private' ? 'private' : 'group',
            groupId: conversationId, revision: intentId, generation: 1, at: new Date().toISOString(),
        }
    }

    private canonicalMaintenanceSource(sourceId: string): AuthorityMaintenanceSource | null {
        try {
            if (!this.isCanonicalMaintenanceSourceId(sourceId)) return null
            const tombstone = this.sourceTombstones.get(sourceId) ?? this.store.get(KV.router.sourceTombstone(sourceId))
            if (tombstone !== undefined) return null
            const stored = this.sourceMeta.get(sourceId) ?? this.store.get(KV.router.sourceMeta(sourceId))
            if (!isRuntimeSourceMeta(stored, sourceId) || stored.generation !== 1) return null
            const owner = this.managementOwnerId()
            if (owner === '') return null // unavailable owner is not evidence of revocation
            if (stored.owner !== owner) {
                // A trusted positive owner change is a revocation signal; run the same durable metadata/tombstone chain
                // before returning, so switching back cannot make this old source current again.
                const policy = this.currentTrustedMaintenancePolicy()
                if (policy !== null) this.observeChannelPolicy(() => policy)
                return null
            }
            let current: RuntimeSourceMeta | null = null
            if (sourceId.startsWith(CANONICAL_INBOUND_SOURCE_PREFIX)) {
                const inboundId = sourceId.slice(CANONICAL_INBOUND_SOURCE_PREFIX.length)
                const row = this.uniqueInboundCapture(inboundId)
                const trigger = this.store.triggers.get(inboundId)
                const receive = this.store.channelReceive.get(inboundId)
                if (row === null || trigger === undefined) return null
                current = this.canonicalInboundSourceMeta(sourceId, trigger, row, receive)
            } else {
                const intentId = sourceId.slice(CANONICAL_SENT_SOURCE_PREFIX.length)
                const receipt = this.store.receipts.get(intentId)
                if (receipt === undefined || receipt.id !== intentId || receipt.status !== 'sent'
                    || receipt.delivery?.state !== 'sent'
                    || receipt.delivery.channel_confirmation?.level !== 'transport-echo') return null
                current = this.canonicalSentSourceMetaForChannel(sourceId, intentId, receipt.channel, 'reply')
            }
            if (current === null || current.owner !== stored.owner || current.audience !== stored.audience
                || current.groupId !== stored.groupId || current.revision !== stored.revision
                || current.generation !== stored.generation) return null
            const scopeId = `qq:${current.audience === 'private' ? 'private' : 'group'}:${current.groupId}`
            return { id: sourceId, scopeId, ownerId: current.owner, revision: current.revision, generation: current.generation }
        } catch {
            return null
        }
    }

    private canonicalMaintenanceSourceRef(kind: 'inbound' | 'sent', messageId: string): MaintenanceSourceRef | null {
        try {
            if (!isBoundedIdentity(messageId, CANONICAL_SOURCE_ID_MAX_LENGTH)) return null
            const sourceId = kind === 'inbound'
                ? (() => { const row = this.inboundCaptureRow(messageId); return row === null ? '' : `${CANONICAL_INBOUND_SOURCE_PREFIX}${row.inbound_id}` })()
                : (() => { const captured = this.sentCaptureRow(messageId); const intentId = typeof captured === 'string' ? captured : captured?.[0]; return intentId === undefined || intentId === null ? '' : `${CANONICAL_SENT_SOURCE_PREFIX}${intentId}` })()
            if (sourceId === '') return null
            const source = this.canonicalMaintenanceSource(sourceId)
            if (source === null) return null
            const state = this.memoryAuthority?.sourceState(sourceId)
            if (state === undefined || state.denied || state.generation !== source.generation || state.revision !== source.revision) return null
            return Object.freeze({ id: source.id, revision: source.revision, generation: source.generation })
        } catch {
            return null
        }
    }

    private rememberCanonicalSourceMeta(entry: RuntimeSourceMeta): boolean {
        if (!this.isCanonicalMaintenanceSourceId(entry.id) || entry.generation !== 1) return false
        if (this.sourceTombstones.has(entry.id) || this.store.get(KV.router.sourceTombstone(entry.id)) !== undefined) return false
        const existing = this.sourceMeta.get(entry.id) ?? this.store.get(KV.router.sourceMeta(entry.id))
        if (existing !== undefined) {
            const consistent = isRuntimeSourceMeta(existing, entry.id) && existing.owner === entry.owner
                && existing.audience === entry.audience && existing.groupId === entry.groupId
                && existing.revision === entry.revision && existing.generation === entry.generation
            // A pre-existing meta row (e.g. written by an older build) gets its strict-v2 provenance window backfilled.
            if (consistent) this.recordProvenanceSource(entry)
            return consistent
        }
        try {
            this.rememberSourceMeta(entry)
            this.recordProvenanceSource(entry)
            return true
        } catch { return false }
    }

    /**
     * Strict-v2 long-term lifecycle: remember one already-verified canonical source in its scope's bounded active
     * window. This row is the only strict input that survives capture-binding retention; tombstones, sourceMeta and
     * the owner/policy fences stay authoritative over it. Overflow drops the oldest window entry (normal recycling,
     * never a revocation), and a failed write only leaves v2 fail-closed — capture itself is unaffected.
     */
    private recordProvenanceSource(entry: RuntimeSourceMeta): void {
        try {
            if (!this.isCanonicalMaintenanceSourceId(entry.id) || entry.generation !== 1) return
            if ((entry.audience !== 'private' && entry.audience !== 'group') || entry.groupId === null) return
            if (!isBoundedIdentity(entry.groupId, 256) || !isBoundedIdentity(entry.owner, 128)) return
            const scopeId = `qq:${entry.audience}:${entry.groupId}`
            if (parseRevocationScope(scopeId) === undefined) return
            const key = `${MEMORY_PROVENANCE_PREFIX}${scopeId}`
            const prior = this.store.get<ScopeProvenanceRow>(key)
            let active: ProvenanceSourceRow[]
            if (prior === undefined) {
                active = []
            } else {
                // A malformed/foreign window is never overwritten into a "trusted" one; v2 stays fail-closed.
                if (!isScopeProvenanceRow(prior, scopeId)) return
                active = prior.owner_id === entry.owner ? [...prior.active] : []
            }
            const next: ProvenanceSourceRow = Object.freeze({
                source_id: entry.id,
                revision: entry.revision,
                generation: entry.generation,
                registered_at: new Date().toISOString(),
            })
            const merged = active.filter(item => item.source_id !== entry.id)
            merged.push(next)
            const row: ScopeProvenanceRow = Object.freeze({
                schema_version: 1 as const,
                scope_id: scopeId,
                owner_id: entry.owner,
                active: Object.freeze(merged.slice(-MEMORY_PROVENANCE_WINDOW)),
                updated_at: new Date().toISOString(),
            })
            this.store.set(key, row)
        } catch {
            // Provenance is an admission input, not the capture authority; a failed write leaves v2 fail-closed.
        }
    }

    /**
     * Remove one revoked source from its scope's v2 active window. This is withdrawal handling, not normal recycling;
     * the tombstone/sourceMeta rows are kept untouched so the relay can still name the original owner and revision.
     */
    private removeProvenanceSource(sourceId: string): void {
        try {
            if (!this.isCanonicalMaintenanceSourceId(sourceId)) return
            const meta = this.sourceMeta.get(sourceId) ?? this.store.get(KV.router.sourceMeta(sourceId))
            if (!isRuntimeSourceMeta(meta, sourceId)) return
            if ((meta.audience !== 'private' && meta.audience !== 'group') || meta.groupId === null) return
            const scopeId = `qq:${meta.audience}:${meta.groupId}`
            const key = `${MEMORY_PROVENANCE_PREFIX}${scopeId}`
            const prior = this.store.get<ScopeProvenanceRow>(key)
            if (!isScopeProvenanceRow(prior, scopeId)) return
            const active = prior.active.filter(item => item.source_id !== sourceId)
            if (active.length === prior.active.length) return
            if (active.length === 0) {
                this.store.delete(key)
                return
            }
            this.store.set(key, Object.freeze({
                schema_version: 1 as const,
                scope_id: scopeId,
                owner_id: prior.owner_id,
                active: Object.freeze(active),
                updated_at: new Date().toISOString(),
            }))
        } catch {
            // A failed window update is fail-closed for v2 (the tombstone still blocks the scope).
        }
    }

    /** Persist minimal source metadata (no text) so a post-restart end still names the exact revision. */
    private rememberSourceMeta(entry: RuntimeSourceMeta): void {
        // Persist first: a failed write rolls back the ticket transaction and must not leave a phantom meta.
        this.store.set(KV.router.sourceMeta(entry.id), entry)
        this.sourceMeta.set(entry.id, entry)
    }

    /**
     * Durable proof of one whole-scope revocation, keyed by the owner that held it at denial time. The first record
     * for an (owner, scope) pair is never overwritten or cleared automatically: a later regrant must not erase the
     * fact that this owner's scope was withdrawn.
     */
    private rememberScopeWithdrawal(scope: string, ownerHint?: string | null): void {
        try {
            const parsed = parseRevocationScope(scope)
            if (parsed === undefined) return
            // `null` is an explicit "owner unprovable" signal: never guess the current owner for an old scope.
            if (ownerHint === null) return
            const hinted = typeof ownerHint === 'string' ? ownerHint.trim() : ''
            // `qq:private:<thread>` itself proves the owner; a hint must never attribute another owner's private scope.
            const owner = parsed.kind === 'private' ? parsed.thread : (hinted !== '' ? hinted : this.managementOwnerId())
            if (!isBoundedIdentity(owner, 128)) return
            const key = `${MEMORY_SCOPE_WITHDRAWAL_PREFIX}${scope}:${owner}`
            const existing = this.store.get<ScopeWithdrawalRow>(key)
            if (existing !== undefined) {
                if (!isScopeWithdrawalRow(existing, scope) || existing.owner_id !== owner) return
                return
            }
            this.store.set(key, Object.freeze({
                schema_version: 1 as const,
                owner_id: owner,
                scope_id: scope,
                at: new Date().toISOString(),
            }))
        } catch {
            // The scope deny/tombstone chain is authoritative; an unrecorded scope then makes withdrawals fail closed.
        }
    }

    /** Remember a real consumer of a source durably (bind happens before the slice enters the prompt). */
    private rememberSourceConsumer(sourceId: string, consumer: string): void {
        const key = KV.router.sourceConsumers(sourceId)
        const prior = this.store.get(key)
        const consumers = [...new Set([...(prior?.consumers ?? []), consumer])].sort()
        this.store.set(key, { consumers, at: new Date().toISOString() })
    }
    private durableConsumersOf(sourceId: string): readonly string[] {
        return this.store.get(KV.router.sourceConsumers(sourceId))?.consumers ?? []
    }

    /**
     * Policy unavailability must fence already-admitted consumers durably, not just hide new index entries:
     * every known consumer's Session generation is bumped (old transcript cannot reopen) and its audience
     * scope is denied with a reason that a later successful policy read may clear.
     */
    private fencePolicyConsumers(reason: string): void {
        const logicals = new Set<string>([...this.roleGenerations.keys(), ...this.roleScopes.keys()])
        for (const [id] of this.sourceMeta) for (const consumer of this.durableConsumersOf(id)) logicals.add(consumer)
        for (const logical of logicals) {
            const generation = this.sessionGeneration(logical) + 1
            try {
                this.store.set(KV.router.sessionGeneration(logical), generation)
                try { this.store.delete(KV.router.policyFence(logical)) } catch { /* no stale marker */ }
            } catch (error) {
                // The in-memory fence is not enough: a later healthy read or a restart must not reopen the old
                // generation. Persist a retry marker; startup retries the bump before any role session opens.
                this.ctx.logger.warn('dsh-superagent: policy fence generation failed for %s: %s', logical, String(error))
                try { this.store.set(KV.router.policyFence(logical), { at: new Date().toISOString() }) }
                catch (markerError) {
                    // Store cannot persist either record. A filesystem sentinel under stateDir is an independent durable
                    // retry record; if even that fails, the process stays fail-closed and the failure must be handled
                    // operationally (no software can persist without a working store/filesystem).
                    try { this.rememberPolicyFenceOnDisk(logical) }
                    catch (sentinelError) {
                        this.policyFenceUnpersisted = true
                        this.ctx.logger.warn('dsh-superagent: policy fence sentinel failed for %s: %s', logical, String(sentinelError))
                        throw new Error(`E03 policy fence could not be persisted for ${logical}; refusing to continue healthy`)
                    }
                    this.ctx.logger.warn('dsh-superagent: policy fence retry marker used filesystem sentinel for %s', logical)
                }
            }
            this.roleGenerations.set(logical, generation)
            this.roleSessions.fenceLogicalSession(logical, reason)
            this.clearBrainReplyProjection(logical)
        }
        this.revokeStaleProjectApprovals()
    }

    /** Number of unsent drafts waiting for this logical consumer's conversation. */
    private withdrawDraftsFor(logical: string): number {
        const scope = this.roleScopes.get(logical) ?? scopeOfLogical(logical)
        return scope === undefined ? 0 : this.withdrawScopeDrafts(scope)
    }
    private withdrawScopeDrafts(scope: string): number {
        const parsed = parseRevocationScope(scope)
        if (parsed === undefined) return 0
        const target = `qq:${parsed.kind}:${parsed.thread}`
        let drafts = 0
        for (const receipt of this.store.receipts.waiting()) {
            const thread = receipt.channel?.thread
            const kind = receipt.channel?.address?.kind === 'private' ? 'private' : 'group'
            if (thread !== undefined && target === `qq:${kind}:${thread}`) { this.outbox.withdraw(receipt.id); drafts++ }
        }
        return drafts
    }
    /** The live authority check for an index entry: source tombstone/watermark plus the CURRENT trusted policy. */
    private isEntryAuthorized(entry: IndexEntry): boolean {
        const tombstone = this.sourceTombstones.get(entry.id)
        if (tombstone !== undefined && entry.generation <= tombstone.generation) return false
        // With a configured policy source, an unreadable/never-read policy is not an allow-all: no audience entry
        // is served until the trusted accessor succeeds.
        if (this.channelPolicySource !== undefined && !this.channelPolicyHealthy) return false
        const policy = this.channelPolicy
        if (policy === undefined) return true
        if (entry.audience === 'group') return entry.groupId !== null && policy.allowed_groups.includes(entry.groupId)
        if (entry.audience === 'private') return policy.owner_ids.includes(entry.owner)
        return true
    }
    /** Outbox submit-time check for a queued Dialogue receipt; only the bound prompt generation may still deliver it. */
    private validateDialogueDelivery(binding: DialogueRoleDeliveryBinding, message: OutboundMessage): boolean {
        try {
            const scope = scopeOfLogical(binding.logicalSessionId)
            const parsed = scope === undefined ? undefined : parseRevocationScope(scope)
            if (binding.role !== 'dialogue' || scope === undefined || parsed === undefined
                || binding.audience !== (parsed.kind === 'group' ? 'group' : 'private')
                // #71: old in-flight receipts still carry their taskRef binding; new unified receipts have none,
                // and a legacy binding still rejects a receipt mismatched to another ticket.
                || (binding.taskRef !== undefined && message.ticketId !== binding.taskRef) || message.channel.source !== 'qq'
                || message.channel.thread !== parsed.thread || message.channel.address.conversation_id !== parsed.thread
                || message.channel.address.kind !== parsed.kind
                || this.sessionGeneration(binding.logicalSessionId) !== binding.generation) return false
            this.admission.assert(scope)
            this.assertSourcesCurrent(binding.logicalSessionId, binding.generation)
            const input: RoleOpenInput = {
                logicalSessionId: binding.logicalSessionId, role: 'dialogue', purpose: binding.purpose,
                generation: binding.generation, audience: binding.audience,
                ...(binding.taskRef === undefined ? {} : { taskRef: binding.taskRef }), at: new Date().toISOString(),
            }
            return this.roleSessions.validateDelivery(input, binding.agentSessionId)
        } catch {
            return false
        }
    }
    /** Persist the generation fence before a Dialogue transcript that saw withdrawn Diary/Expression material can be reused. */
    private fenceRolePromptSession(logical: string, _agentSessionId: string, reason: string): void {
        const generation = this.sessionGeneration(logical) + 1
        try {
            this.store.set(KV.router.sessionGeneration(logical), generation)
            try { this.store.delete(KV.router.policyFence(logical)) } catch { /* a successful generation write is authoritative */ }
        } catch (error) {
            // Match the existing E03 fail-closed recovery chain: a marker or filesystem sentinel retries the bump on restart.
            this.roleGenerations.set(logical, generation)
            this.ctx.logger.warn('dsh-superagent: prompt withdrawal generation persist failed for %s: %s', logical, String(error))
            try { this.store.set(KV.router.policyFence(logical), { at: new Date().toISOString() }) }
            catch {
                try { this.rememberPolicyFenceOnDisk(logical) }
                catch (sentinelError) {
                    this.policyFenceUnpersisted = true
                    this.ctx.logger.warn('dsh-superagent: prompt withdrawal fence sentinel failed for %s: %s', logical, String(sentinelError))
                    throw new Error(`E03 prompt withdrawal fence could not be persisted for ${logical}; refusing to continue healthy`)
                }
            }
        }
        this.roleGenerations.set(logical, generation)
        this.roleSessions.fenceLogicalSession(logical, reason)
        this.clearBrainReplyProjection(logical)
        this.withdrawDraftsFor(logical)
        this.revokeStaleProjectApprovals()
    }
    private clearBrainReplyProjection(logical: string): void {
        try {
            const brain = logical.startsWith('brain:') ? logical : brainLogicalOfDialogue(logical)
            if (brain !== undefined) this.store.delete(KV.router.brainReplies(brain))
        } catch {
            // A failed cleanup is bounded by the existing session fence; stale projection rows are never re-read for a fenced Brain turn.
        }
    }
    /** Refuse a role turn whose consumed sources were revoked while it was composing (tool-call/model-round/send points). */
    private assertSourcesCurrent(logical: string, admittedGeneration: number): void {
        if (this.policyFenceUnpersisted) throw new Error('ROLE_GENERATION_FENCE_UNPERSISTED')
        if (this.channelPolicySource !== undefined && !this.channelPolicyHealthy) throw new Error('CHANNEL_POLICY_UNAVAILABLE')
        // A revocation always bumps the consumer's durable generation. Comparing the job's admitted generation
        // catches it even after the in-memory dependency refs were cleared; the ref check catches a source that
        // was revoked and rebound at the same generation by a stale path.
        if (this.sessionGeneration(logical) !== admittedGeneration) throw new Error('ROLE_GENERATION_REVOKED')
        if (this.sourceDependencies.isStale(logical)) throw new Error('ROLE_SOURCE_REVOKED')
    }
    /**
     * Observe the trusted host policy on every security tick and at startup. A grant removed since the last
     * snapshot is revoked through the SAME production chain as an explicit revoke; the snapshot is persisted
     * only after the revocations, so a crash retries instead of assuming the grant is gone.
     */
    observeChannelPolicy(policy: () => ChannelPolicy | undefined = this.channelPolicySource ?? (() => undefined)): { revoked: string[]; durable: boolean } {
        let next: ChannelPolicy | undefined
        try { next = policy() } catch (error) {
            // FAIL CLOSED: never keep trusting the last cached grants when the current trusted policy cannot be read.
            this.channelPolicyHealthy = false
            if (!this.policyFenced) { this.policyFenced = true; this.fencePolicyConsumers('trusted policy unavailable: read failed') }
            this.ctx.logger.warn('dsh-superagent: channel policy read failed: %s', String(error))
            return { revoked: [], durable: false }
        }
        if (next === undefined) {
            // A configured accessor that now reports no policy after a cached grant is a revoked grant, not an
            // allow-all: keep the old grants out of service and fail closed like a read error.
            if (this.channelPolicy !== undefined) {
                this.channelPolicyHealthy = false
                if (!this.policyFenced) { this.policyFenced = true; this.fencePolicyConsumers('trusted policy unavailable: removed') }
                return { revoked: [], durable: false }
            }
            this.channelPolicyHealthy = true
            return { revoked: [], durable: true }
        }
        // A store failure during the outage fence means the old transcript generation may still be durable.
        // Do not advertise a healthy policy until the fence has been retried and persisted (startup does that).
        if (this.policyFenceUnpersisted) return { revoked: [], durable: false }
        this.channelPolicyHealthy = true
        const normalized = { owner_ids: [...new Set(next.owner_ids)].sort(), allowed_groups: [...new Set(next.allowed_groups)].sort() }
        // A working policy clears ONLY the fences created by policy unavailability for scopes it still allows.
        // Source revocations keep their deny because their reason is not this prefix.
        this.policyFenced = false
        const prior = this.channelPolicy
        this.channelPolicy = normalized
        const revoked: string[] = []
        let durable = true
        let currentOwner = ''
        try { currentOwner = this.managementOwnerId() } catch { /* the maintenance authority stays closed until it is readable */ }
        if (currentOwner !== '') for (const meta of [...this.sourceMeta.values()]) {
            if (!this.isCanonicalMaintenanceSourceId(meta.id)
                || (meta.owner === currentOwner && normalized.owner_ids.includes(meta.owner))) continue
            // sourceMeta is preserved after a revocation (relay evidence), so do not re-run the same tombstone on
            // every security tick: the durable/in-memory tombstone is already authoritative.
            if (this.sourceTombstones.has(meta.id) || this.store.get(KV.router.sourceTombstone(meta.id)) !== undefined) continue
            // A canonical source owned by a prior manager is tombstoned before a later policy re-grant can revive it.
            const result = this.revokeSources([{ id: meta.id, revision: meta.revision, generation: meta.generation }],
                'canonical source owner binding changed')
            durable &&= result.durable
        }
        if (prior === undefined) {
            try { this.store.set(KV.router.channelPolicy, normalized) }
            catch (error) { this.channelPolicyHealthy = false; this.ctx.logger.warn('dsh-superagent: channel policy persist failed: %s', String(error)); return { revoked, durable: false } }
            if (!durable) this.channelPolicyHealthy = false
            return { revoked, durable }
        }
        const removedGroups = prior.allowed_groups.filter(id => !normalized.allowed_groups.includes(id))
        const removedOwners = prior.owner_ids.filter(id => !normalized.owner_ids.includes(id))
        const priorOwners = [...prior.owner_ids].sort()
        for (const group of removedGroups) {
            const scopeId = `qq:group:${group}`
            // A group removal is attributed to the owners that held it BEFORE this tick, never to a post-transfer
            // owner. If the prior policy named no owner, the owner is unprovable: skip the row and let the relay fail
            // closed for that scope instead of guessing the current owner.
            for (const owner of priorOwners.slice(1)) this.rememberScopeWithdrawal(scopeId, owner)
            const result = this.revokeSourceScope(scopeId, 'group removed from the trusted channel policy',
                priorOwners.length === 0 ? null : priorOwners[0])
            revoked.push(scopeId)
            durable &&= result.durable
        }
        for (const owner of removedOwners) {
            const threads = new Set<string>([owner])
            for (const entry of this.sessionIndex.entriesForOwner(owner)) if (entry.groupId !== null) threads.add(entry.groupId)
            for (const [thread, knownOwner] of this.privateThreadOwners) if (knownOwner === owner) threads.add(thread)
            for (const thread of threads) {
                // ownerHint: the scope belonged to the REMOVED owner; never record the later owner's identity on it.
                const result = this.revokeSourceScope(`qq:private:${thread}`, 'owner removed from the trusted channel policy', owner)
                revoked.push(`qq:private:${thread}`)
                durable &&= result.durable
            }
        }
        try { this.store.set(KV.router.channelPolicy, normalized) }
        catch (error) { durable = false; this.ctx.logger.warn('dsh-superagent: channel policy persist failed: %s', String(error)) }
        if (!durable) this.channelPolicyHealthy = false
        return { revoked, durable }
    }
    /** E03 restart recovery: persisted Session generations load before any role session can open (deny-before-reuse). */
    private recoverSessionGenerations(): void {
        for (const fullKey of this.store.keys(KV.router.sessionGeneration.prefix)) {
            const logical = fullKey.slice(KV.router.sessionGeneration.prefix.length)
            const generation = this.store.get(KV.router.sessionGeneration(logical))
            if (typeof generation === 'number' && Number.isSafeInteger(generation) && generation >= 1) {
                this.roleGenerations.set(logical, generation)
            }
        }
        this.revokeStaleProjectApprovals()
    }
    /** E03 restart recovery: durable source tombstones/watermarks and the last trusted policy load before roles open. */
    private recoverSourceMeta(): void {
        for (const fullKey of this.store.keys(KV.router.sourceMeta.prefix)) {
            const id = fullKey.slice(KV.router.sourceMeta.prefix.length)
            const meta = this.store.get(KV.router.sourceMeta(id))
            if (meta !== undefined && Number.isSafeInteger(meta.generation) && meta.generation >= 1) this.sourceMeta.set(id, meta)
        }
    }
    private policyFenceSentinelPath(): string { return join(this.machine.stateDir, '.policy-fence-unpersisted.json') }
    private rememberPolicyFenceOnDisk(logical: string): void {
        const path = this.policyFenceSentinelPath()
        let logicals: string[] = []
        try { const parsed = JSON.parse(readFileSync(path, 'utf8')); logicals = Array.isArray(parsed.logicals) ? parsed.logicals : [] } catch { logicals = [] }
        if (!logicals.includes(logical)) logicals.push(logical)
        const tmp = `${path}.tmp-${process.pid}-${Date.now()}`
        writeFileSync(tmp, JSON.stringify({ logicals, at: new Date().toISOString() }), { mode: 0o600 })
        const fd = openSync(tmp, 'r')
        try { fsyncSync(fd) } finally { closeSync(fd) }
        renameSync(tmp, path)
    }
    /** A filesystem sentinel survives a store outage; retry the marked generations before roles open. */
    private recoverPolicyFenceSentinel(): void {
        const path = this.policyFenceSentinelPath()
        if (!existsSync(path)) return
        let doc
        try { doc = JSON.parse(readFileSync(path, 'utf8')) } catch (error) { throw new Error(`E03 policy fence sentinel is unreadable: ${String(error)}`) }
        for (const logical of Array.isArray(doc?.logicals) ? doc.logicals : []) {
            const generation = this.sessionGeneration(String(logical)) + 1
            try { this.store.set(KV.router.sessionGeneration(String(logical)), generation) }
            catch (error) { throw new Error(`E03 recovery cannot persist sentinel generation for ${String(logical)}: ${String(error)}`) }
            this.roleGenerations.set(String(logical), generation)
        }
        unlinkSync(path)
        this.revokeStaleProjectApprovals()
    }
    private recoverPolicyFenceMarkers(): void {
        for (const fullKey of this.store.keys(KV.router.policyFence.prefix)) {
            const logical = fullKey.slice(KV.router.policyFence.prefix.length)
            const generation = this.sessionGeneration(logical) + 1
            try { this.store.set(KV.router.sessionGeneration(logical), generation) }
            catch (error) { throw new Error(`E03 recovery cannot persist a policy-fence generation for ${logical}: ${String(error)}`) }
            this.roleGenerations.set(logical, generation)
            try { this.store.delete(KV.router.policyFence(logical)) } catch { /* tombstone remains authoritative */ }
        }
        this.revokeStaleProjectApprovals()
    }
    private recoverSourceRevocations(): void {
        for (const fullKey of this.store.keys(KV.router.sourceTombstone.prefix)) {
            const id = fullKey.slice(KV.router.sourceTombstone.prefix.length)
            const record = this.store.get(KV.router.sourceTombstone(id))
            if (record !== undefined && Number.isSafeInteger(record.generation) && record.generation >= 1) {
                this.sourceTombstones.set(id, { generation: record.generation, revision: record.revision ?? null })
            }
        }
        const policy = this.store.get(KV.router.channelPolicy)
        if (policy !== undefined) this.channelPolicy = { owner_ids: [...policy.owner_ids], allowed_groups: [...policy.allowed_groups] }
        // If a prior revocation could not persist a consumer's generation, the durable consumer list is still
        // present with its tombstone. Retry the bump BEFORE roles open; failure to persist must stop startup.
        for (const [id] of this.sourceTombstones) {
            for (const consumer of this.durableConsumersOf(id)) {
                const generation = this.sessionGeneration(consumer) + 1
                try { this.store.set(KV.router.sessionGeneration(consumer), generation) }
                catch (error) { throw new Error(`E03 recovery cannot persist generation for ${consumer}: ${String(error)}`) }
                this.roleGenerations.set(consumer, generation)
            }
            // The bump is durable now; release the retry record so the next restart does not bump again.
            try { this.store.delete(KV.router.sourceConsumers(id)) } catch { /* the tombstone still fences */ }
        }
        this.revokeStaleProjectApprovals()
    }
    /**
     * Consume an approval referenced by a message. The current ExecutionRef is read from the ticket ledger here, so the
     * caller (a message or a model) cannot hand in a stale proof's own ref as the authority (R2 §8.3).
     */
    consumeApproval(approvalId: string, proof: Parameters<Approvals['consume']>[1]): { ok: true; request: unknown } | { ok: false; code: string } {
        const ticket = this.store.tickets.get(proof.ticketId)
        // A terminal ticket has no live owner: the last Assignment's ref is not a right to consume a new approval.
        if (ticket === undefined || !liveTicket(ticket)) return { ok: false, code: 'APPROVAL_TICKET_MISMATCH' }
        // The current owner is the running Assignment, else the one the live ticket is about to start; an ended ticket has none.
        const current = executionRefOf(ticket)
        if (current === undefined) return { ok: false, code: 'APPROVAL_TICKET_MISMATCH' }
        return acceptApproval({ approvals: this.approvals, approvalId, proof, current })
    }
    receive(trigger: Trigger): ReceiveResult { return this.passes.receive(trigger) }
    idle(): Promise<void> { return this.passes.idle() }
    pump(): Promise<void> { return this.passes.pump() }
    sendReplies(): Promise<void> { return this.outbox.sent() }
    private closing(): boolean { return this.closingFlag }
    /** Hold evaluation, dispatch, and outbound delivery while paused or awaiting setup; sources still record incoming triggers. */
    private paused(): boolean { return !this.setup.configured() || this.store.settings().paused }
    /**
     * R3 §3.1: the delegated task budget guard of one worker tool dispatch — durable on the ticket, so a handoff, restart
     * or re-evaluation never resets it, and model usage the provider never reported is never recorded as 0.
     * A7: a binding-style unresolved effect a PREVIOUS owner recorded blocks the matching `{tool, argsDigest}` call
     * BEFORE anything else — a refused call must not consume the budget either.
     */
    private workerBudgetRefusal(ticketId: string, tool: string, argsDigest?: string): string | undefined {
        if (argsDigest !== undefined) {
            const bound = this.inheritedUnresolvedBindings(ticketId).find(item => item.tool === tool && item.argsDigest === argsDigest)
            if (bound !== undefined) {
                return `UNRESOLVED_EFFECT_BOUND: owner #${bound.ownerEpoch} reported this exact ${tool} call unresolved; verify it instead of redoing it`
            }
        }
        const ticket = this.store.tickets.get(ticketId)
        if (ticket === undefined || !liveTicket(ticket)) return 'Ticket ended; new work needs a new authorized ticket'
        const limits = this.store.settings().executor.taskBudget
        const budget = ticket.taskBudget ?? { dispatches: 0, toolMs: 0 }
        if (budget.dispatches >= limits.maxDispatches) return 'TASK_DISPATCH_BUDGET_EXCEEDED'
        const assignment = runningAssignment(ticket)
        const now = Date.now()
        const wall = (budget.wallMs ?? 0) + (budget.wallUpdatedAt !== undefined ? Math.max(0, now - Date.parse(budget.wallUpdatedAt)) : 0)
        if (wall >= limits.wallTimeMs) return 'TASK_WALL_TIME_EXCEEDED'
        this.store.atomic(() => {
            const current = this.store.tickets.get(ticketId)
            if (current === undefined || !liveTicket(current)) return
            const taskBudget = current.taskBudget ?? { dispatches: 0, toolMs: 0 }
            const chargedNow = Date.now()
            const charged = (taskBudget.wallMs ?? 0) + (taskBudget.wallUpdatedAt !== undefined ? Math.max(0, chargedNow - Date.parse(taskBudget.wallUpdatedAt)) : 0)
            current.taskBudget = { ...taskBudget, dispatches: taskBudget.dispatches + 1, wallMs: charged, wallUpdatedAt: new Date(chargedNow).toISOString() }
            this.store.tickets.save(current)
        })
        return undefined
    }
    /** The composition root's worker tool budget guard, wired into every Executor Session's per-call guard. */
    private workerBudgetGuard(): (ticketId: string, tool: string, argsDigest?: string) => string | undefined {
        return (ticketId, tool, argsDigest) => this.workerBudgetRefusal(ticketId, tool, argsDigest)
    }
    /** Effective tier authorization for a live ticket, using the current global default and grant. */
    private tierFor(ticketId: string): TierAuthorization {
        const ticket = this.store.tickets.get(ticketId)
        if (ticket === undefined) return { tier: 'read-only', source: 'global', allowed: false, reason: 'TICKET_MISSING' }
        if (!executionMatches(ticket.execution, this.setup.deployment.mode)) {
            return { tier: 'read-only', source: 'global', allowed: false, reason: 'EXECUTION_BACKEND_MISMATCH' }
        }
        const settings = this.store.settings()
        return resolveTier(ticket, settings.executor.defaultTier, tierRevisionOf(settings.executor.defaultTier))
    }
    /** Per-call tier guard; blocks every call after grant expiry/revocation, a global narrowing, or a write tool at read-only. */
    private tierRefusal(ticketId: string, tool: string): string | undefined {
        const ticket = this.store.tickets.get(ticketId)
        if (ticket === undefined || !liveTicket(ticket)) return undefined
        const settings = this.store.settings()
        return tierToolRefusal(ticket, settings.executor.defaultTier, tierRevisionOf(settings.executor.defaultTier), tool)
    }
    /** A6: settles provider-reported usage of one model step onto the ticket's durable budget; a superseded or unknown owner's usage is dropped. */
    private settleTaskUsage(agentSessionId: string, tokens: number, explicitTicketId?: string): void {
        const ticketId = explicitTicketId ?? this.taskTicketsByAgent.get(agentSessionId) ?? ticketOfSession(agentSessionId)
        if (ticketId === undefined) return
        const ticket = this.store.tickets.get(ticketId)
        if (ticket === undefined || !liveTicket(ticket)) return
        const ref = executionRefOf(ticket)
        if (ref === undefined) return
        try { this.engine.recordTaskTokens(ref, tokens) } catch { /* superseded owner: not charged */ }
    }
    /**
     * A7: the `{tool, argsDigest}` bindings previous owners of the ticket reported unresolved — machine-enforced facts
     * the CURRENT owner must verify, never redo. The binding's own owner may still re-call its own binding.
     */
    private inheritedUnresolvedBindings(ticketId: string): { tool: string; argsDigest: string; ownerEpoch: number }[] {
        const ticket = this.store.tickets.get(ticketId)
        if (ticket === undefined) return []
        const current = runningAssignment(ticket) ?? latestAssignment(ticket)
        const currentEpoch = current === undefined ? 0 : ticket.assignments.findIndex(item => item.id === current.id) + 1
        return ticket.assignments.slice(0, Math.max(0, currentEpoch - 1)).flatMap((assignment, index) =>
            (assignment.report?.unresolvedBindings ?? []).map(binding => ({ ...binding, ownerEpoch: index + 1 })))
    }
    private async initialize(): Promise<void> {
        // Register management HTTP routes before setup completes so operators can fix setup problems in the UI.
        this.disposers.push(registerHttp(this.ctx, this.httpHost()))
        if (!await this.setup.run(this.store.settings())) {
            this.runtimeHealth.set({ ...health('paused', 'setupPending'), at: now() })
            return
        }
        // E03: recover the revoked generations, source tombstones and the last trusted channel policy BEFORE any
        // role session opens, so a restart cannot reuse a transcript whose authority was revoked before it ended.
        this.recoverSessionGenerations()
        this.recoverSourceMeta()
        this.recoverPolicyFenceMarkers()
        this.recoverPolicyFenceSentinel()
        this.recoverSourceRevocations()
        this.observeChannelPolicy()
        // R3 §3.3: sealed manifests and staging reconcile on file evidence BEFORE any delivery effect runs, so a crash
        // window (bytes sealed, ready not yet written) converges without re-running any execution.
        const artifactRecovery = this.artifacts.reconcile()
        this.ctx.logger.info('dsh-superagent: artifact reconciliation ready=%d failed=%d stagingReleased=%d',
            artifactRecovery.ready, artifactRecovery.failed, artifactRecovery.stagingReleased)
        this.sessions.install()
        this.executor.install()
        await this.sessions.ensure(this.masterId, this.machine.stateDir, 'dsh-superagent orchestrator', 'orchestrator')
        for (const id of this.settings.syncable()) await this.settings.sync(id).catch(() => { /* sync() records its failure in health. */ })
        // If stop() was called while awaiting setup, session creation, or policy sync, do not start background loops.
        if (this.closing()) return
        // #78 T03 (D3): end historical local delegated failed zombies before recovery or background dispatch touches them.
        this.reconcileStaleFailedLocalTickets()
        this.executor.resume()
        this.recoverPendingBrain()
        // D2 (#102/#104): recover dispatched-but-unfinished intents and queue-refused retries before background passes.
        this.recoverDispatchIntents()
        this.recoverQueueRetries()
        this.passes.start()
        this.startEnvironmentWatcher()
        this.effects.start()
        this.runtimeHealth.set(this.setup.deployment.mode === 'local'
            ? { ...health('ready', 'localModeReady'), at: now() }
            : { state: 'ready', detail: 'Orchestrator is ready', at: now() })
    }
    private httpHost(): HttpHost {
        const runtime = this
        const { store, sources, prompts, sessions, settings, engine, executor, health, machine, masterId, ready, sourceLinks, setup, passes } = this
        return {
            store, sources, prompts, sessions, settings, engine, executor, health, machine, masterId, ready, sourceLinks,
            get deployment() { return setup.deployment },
            get setupProblem() { return setup.problem }, get feishuProblem() { return setup.feishuProblem },
            configured: () => setup.configured(), links: () => runtime.links(), ticketEnvironment: ticket => runtime.ticketEnvironment(ticket),
            checkSetup: () => { setup.check() }, requestPass: () => { passes.request() }, models: () => this.ctx.sessionController.modelCatalog(),
            managementOwnerId: () => runtime.managementOwnerId(),
            managementEpoch: scope => runtime.managementEpoch(scope),
            myFish: () => runtime.myFish(),
            environmentRule: () => runtime.environmentRuleStatus(),
            // T06: optional aggregation ports; a component that is absent (or only half-installed) reports
            // `{ installed: false }` through the HTTP layer instead of failing the whole console.
            qqControl: () => runtime.qqBridgeControl(),
            memoryControl: () => runtime.openVikingMemoryControl(),
            // T05 (#99): the shared sticker console port consumed by T06's `/console/stickers` routes.
            stickerConsole: () => runtime.stickerConsole(),
            syncOwnerProfile: fields => runtime.onboarding.syncOwnerProfile(fields),
            restartOnboarding: () => runtime.onboarding.restartOnboarding(),
            // T07: the T06 optional cold-start / workspace-ledger ports, bound to this Runtime.
            onboardingBootstrap: () => runtime.onboardingBootstrap(),
            startPairing: channel => runtime.startPairing(channel),
            cancelPairing: () => runtime.cancelPairing(),
            bindOwnerManual: input => runtime.bindOwnerManual(input),
            alignOnboardingLayers: () => runtime.alignOnboardingLayers(),
            unbindOwner: () => runtime.unbindOwner(),
            listWorkspaces: () => runtime.listWorkspaces(),
            archiveWorkspace: slug => runtime.archiveWorkspace(slug),
            restoreWorkspace: slug => runtime.restoreWorkspace(slug),
            purgeTrashedWorkspace: entryId => runtime.purgeTrashedWorkspace(entryId),
            // #46 D4 / #48 D9: bind live settings status and host-only QQ private file capability controls.
            settingsLiveStatus: () => runtime.settingsLiveStatus(),
            probeQqFileCapability: () => runtime.probeQqFileCapability(),
            setQqFileCapabilityEnabled: enabled => runtime.setQqFileCapabilityEnabled(enabled),
        }
    }
    /** T05 (#99): sticker console port bound to the shared Runtime store/ingest (T06 `HttpHost.stickerConsole` consumes it). */
    stickerConsole(): StickerConsolePort {
        return createStickerConsolePort(this.stickerStore, this.stickerIngest)
    }
    /** T05 (#99): the shared ingest service under its T04-discovery alias (same object as `stickerIngest`). */
    get stickerIngestService(): StickerIngestService { return this.stickerIngest }
    /** Host/test seam: install the candidate URL loader used by owner-private background sticker auto-fill. */
    setStickerAutoFillCandidateSource(source: (tag: string) => Promise<readonly StickerWebCandidateInput[]>): void {
        this.stickerAutoFillCandidateSource = source
    }
    /** T05 (#99): the effective Dialogue model route used by the lightweight multimodal sticker reviewer. */
    private dialogueModelRoute(): { provider: string; model: string; reasoningEffort?: string } | undefined {
        try {
            const roleModel = this.store.settings().models.dialogue
            const yamlModel = this.machine.dialogueModel
            const configRoute = roleModel !== null && roleModel !== undefined ? roleModel : yamlModel
            if (configRoute !== undefined) return trustedModelRoute(configRoute, roleModel !== null && roleModel !== undefined ? 'models' : 'dialogueModel')
            return hostDefaultModelRoute(this.ctx)
        } catch { return undefined }
    }
    /**
     * T05 (#99): production sticker reviewer bound to the existing Dialogue lightweight multimodal route. The wrapper
     * is always returned and resolves the host attachment store and LLM service lazily on every review call, so a
     * Runtime constructed before those services mount still reviews once they are available. Missing services, the
     * prepared call's image modality, or the route are surfaced as throws so ingest safely falls back to `待整理`
     * (tag mode) or rejects the candidate (quality mode). No network or model call happens here.
     */
    private createStickerReviewer(): StickerVisionReviewer {
        const runtime = this
        return {
            async reviewImage(request: StickerVisionReviewRequest): Promise<StickerVisionReview> {
                const attachments = runtime.ctx.get('attachments' as never) as
                    | { saveImage?: (input: { data: Buffer; mediaType: ImageMediaType; name: string }) => Promise<ImageAttachmentRef> } | undefined
                const llm = runtime.ctx.get('llm' as never) as
                    | { prepareCall?: (config: LlmCallConfig, signal?: AbortSignal) => Promise<PreparedLlmCall> } | undefined
                const route = runtime.dialogueModelRoute()
                if (route === undefined) throw new Error('STICKER_REVIEW_ROUTE_UNAVAILABLE')
                if (attachments === undefined || llm === undefined) throw new Error('STICKER_REVIEW_SERVICES_UNAVAILABLE')
                const saveImage = attachments.saveImage
                const prepareCall = llm.prepareCall
                if (typeof saveImage !== 'function' || typeof prepareCall !== 'function') {
                    throw new Error('STICKER_REVIEW_SERVICES_UNAVAILABLE')
                }
                const prepared = await prepareCall.call(llm, {
                    provider: route.provider, model: route.model, maxTokens: 512, temperature: 0,
                }, request.signal)
                if (Array.isArray(prepared.inputModalities) && !prepared.inputModalities.includes('image')) {
                    throw new Error('STICKER_REVIEW_MODEL_NO_IMAGE')
                }
                if (typeof prepared.stream !== 'function') throw new Error('STICKER_REVIEW_STREAM_UNAVAILABLE')
                const saved = await saveImage.call(attachments, {
                    data: Buffer.from(request.image), mediaType: request.mime, name: `sticker-${request.sha256.slice(0, 12)}`,
                })
                const instructions = request.mode === 'quality'
                    ? `Judge whether this image is a suitable chat sticker: no obvious ads or broken content, and it fits the target tag "${request.targetTag ?? request.suggestedTags[0] ?? ''}". Return JSON {"approved": true|false, "tags": ["标签1", ...]} with 1-3 concise Chinese tags (prefer existing tags).`
                    : 'Choose 1-3 concise Chinese tags for this chat sticker, preferring existing tags. Return JSON {"tags": ["标签1", ...]}.'
                const prompt = `${instructions}\nExisting tags: ${request.existingTags.slice(0, 30).join('、')}\nSuggested tags: ${request.suggestedTags.slice(0, 10).join('、')}\nSource: ${request.source}`
                const message = createUserMessage({
                    content: [{ type: 'text', text: prompt }, { type: 'image', attachment: saved }],
                    source: { kind: 'user', origin: 'myfish-router' },
                })
                let deltaText = ''
                let blockText = ''
                for await (const chunk of prepared.stream({
                    ...prepared.config, provider: prepared.config.provider, model: prepared.config.model,
                    messages: [message], system: 'You review chat stickers. Return only one compact JSON object with no prose.', signal: request.signal,
                })) {
                    if (chunk.type === 'text-delta') deltaText += chunk.text
                    else if (chunk.type === 'block-end' && chunk.block.type === 'text') blockText += chunk.block.text
                }
                return parseStickerReviewText(blockText !== '' ? blockText : deltaText)
            },
        }
    }
    // ---- R2 product roles: Router → Brain/Dialogue through the real composition root (R2 §8).

    /** Sets the snapshot provider (the core plugin's service): without it role sessions fail closed. */
    setCoreSource(source: () => RoleSnapshotSource | undefined): void { this.coreSource = source }

    /** R5: the full core service (validated admin/management), re-read per request; never cached across a restart. */
    setMyFishCoreSource(source: () => unknown): void { this.myFishCoreSource = source }

    /** Whether a new ticket's trigger is the bound deployer's own message in an authenticated private conversation. */
    trustedTierOrigin(trigger: Trigger): boolean {
      const owner = this.managementOwnerId()
      if (owner === '' || !trigger.human || trigger.actor.id !== owner) return false
      const channel = trigger.channel
      const privateChannel = channel !== undefined && (channel.address.kind === 'private' || channel.address.direct === 'true')
        ? channel : trigger.privateChannel
      const privateAddress = privateChannel?.address
      if (privateAddress === undefined || (privateAddress.kind !== 'private' && privateAddress.direct !== 'true')) return false
      return true
    }
    /** Apply a tier-management global command: only the panel-trusted settings path changes defaultTier. */
    async applyTierGlobal(tier: import('../core/index.ts').ExecutionTier, revision: string, approvalRef: string): Promise<TierApplyResult> {
      const settings = this.store.settings()
      if (revision !== tierRevisionOf(settings.executor.defaultTier)) return { ok: false, code: 'TIER_CONFIGURATION_CHANGED' }
      try {
        await this.settings.save('executor', { ...settings.executor, defaultTier: tier }, this.store.blockRevision('executor'), 'panel')
      } catch { return { ok: false, code: 'TIER_APPLY_FAILED' } }
      for (const ticket of this.store.tickets.open()) if (!this.setup.configured() || executionMatches(ticket.execution, this.setup.deployment.mode)) {
        this.toolApprovals.cancelTicket(ticket.id)
        this.revokeToolBundleCodes(ticket.id)
        this.executor.tierPolicyChanged(ticket.id)
      }
      void approvalRef
      return { ok: true }
    }
    /** Apply a tier-management ticket command; a running Session is stopped, never upgraded in place. */
    async applyTierTicket(ticketId: string, tier: import('../core/index.ts').ExecutionTier, revision: string, approvalRef: string): Promise<TierApplyResult> {
      const ticket = this.store.tickets.get(ticketId)
      if (ticket === undefined || !liveTicket(ticket) || !executionMatches(ticket.execution, this.setup.deployment.mode)) return { ok: false, code: 'TIER_TARGET_CHANGED' }
      if (revision !== tierRevisionOf(this.store.settings().executor.defaultTier)) return { ok: false, code: 'TIER_CONFIGURATION_CHANGED' }
      const current = resolveTier(ticket, this.store.settings().executor.defaultTier, revision)
      const actual = ticket.execution?.tier ?? 'read-only'
      if (current.allowed && current.tier === tier && actual === tier) return { ok: true }
      this.toolApprovals.cancelTicket(ticketId)
      this.revokeToolBundleCodes(ticketId)
      const assignment = runningAssignment(ticket) ?? latestAssignment(ticket)
      const running = assignment !== undefined && (assignment.state === 'running'
        || this.ctx.agents.get(workerSessionId(ticketId, assignment.id) as never) !== undefined)
      try { this.engine.setTicketTierGrant(ticketId, { tier, approvalRef, revision }) }
      catch { return { ok: false, code: 'TIER_APPLY_FAILED' } }
      if (assignment?.state === 'ended') {
        this.engine.rebuildTicketForTier(ticketId, 'Permission tier changed; this Assignment starts under the new authorization.')
        return { ok: true, rebuild: 'complete' }
      }
      if (!running) return { ok: true }
      const stopped = await this.executor.stopAndWait(ticket, assignment!, 'permission tier changed')
      if (!stopped) {
        this.executor.tierPolicyChanged(ticketId)
        return { ok: false, code: 'TIER_STOP_UNCONFIRMED' }
      }
      this.engine.rebuildTicketForTier(ticketId, 'Permission tier changed; this Assignment starts under the new authorization.')
      return { ok: true, rebuild: 'complete' }
    }
    /**
     * Worker-initiated capability request. Same-tier in-pool bundles are trusted Router/Brain decisions and apply hot;
     * out-of-pool or cross-tier requests become owner-private one-time codes in the independent tool-approval family.
     */
    private async handleWorkerToolBundleRequest(request: WorkerToolBundleRequest): Promise<Record<string, unknown>> {
        const ticket = this.store.tickets.get(request.ticketId)
        if (ticket === undefined || !liveTicket(ticket) || !executionMatches(ticket.execution, this.setup.deployment.mode)) {
            return { ok: false, code: 'TOOL_TARGET_CHANGED' }
        }
        const currentTier = ticket.execution?.tier ?? 'read-only'
        const executor = this.store.settings().executor
        const classification = classifyBundleRequest({ bundles: request.bundles, executor, project: ticket.execution?.project, currentTier })
        if (classification.kind === 'refused') return { ok: false, code: classification.code }
        if (classification.kind === 'owner') {
            const owner = this.managementOwnerId()
            const conversation = owner === '' ? undefined : this.store.get(KV.tierApproval.management(owner))?.conversation
            const issued = issueToolBundleApproval({
                store: this.store, outbox: this.outbox, managementOwnerId: () => this.managementOwnerId(),
                managementConversation: () => conversation,
                deploymentMode: () => this.setup.deployment.mode,
                applyApproval: (record, commandId, rebuild) => this.applyToolBundleApproval(record, commandId, rebuild),
            }, { ticketId: request.ticketId, bundles: [...request.bundles], reason: request.reason })
            return issued.ok
                ? { ok: true, status: 'owner_approval', request_id: issued.record.id, expires_at: issued.record.expiresAt }
                : { ok: false, code: issued.code }
        }
        const applied = await this.applyToolBundleApproval({
            id: `tool-request-${request.ticketId}-${request.requestNumber}`,
            codeHash: '', owner: this.managementOwnerId(), conversation: '', createdAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(), consumedAt: null, revokedAt: null,
            ticketId: request.ticketId, assignmentId: request.execution.assignmentId, ownerEpoch: request.execution.ownerEpoch,
            bundles: [...request.bundles], reason: request.reason, currentTier,
        }, `tool-request:${request.ticketId}:${request.requestNumber}`, false)
        return applied.ok ? { ok: true, status: 'brain_approved', bundles: request.bundles } : { ok: false, code: applied.code }
    }
    /** Persists an approved bundle set and, for a cross-tier approval, stops the old Session before rebuilding it. */
    async applyToolBundleApproval(record: ToolApprovalRequestRecord, commandId: string, rebuild: boolean): Promise<ToolBundleApplyResult> {
        let ticket = this.store.tickets.get(record.ticketId)
        if (ticket === undefined || !liveTicket(ticket) || !executionMatches(ticket.execution, this.setup.deployment.mode)) {
            return { ok: false, code: 'TOOL_TARGET_CHANGED' }
        }
        const assignment = runningAssignment(ticket) ?? latestAssignment(ticket)
        const epoch = assignment === undefined ? 0 : ticket.assignments.findIndex(item => item.id === assignment.id) + 1
        if (assignment === undefined || assignment.id !== record.assignmentId || epoch !== record.ownerEpoch) {
            return { ok: false, code: 'TOOL_TARGET_CHANGED' }
        }
        const requestedTier = record.requestedTier ?? ticket.execution?.tier ?? 'read-only'
        if (requestedTier !== (ticket.execution?.tier ?? 'read-only')) {
            const tierResult = await this.applyTierTicket(ticket.id, requestedTier, tierRevisionOf(this.store.settings().executor.defaultTier), record.id)
            if (!tierResult.ok) return tierResult
            ticket = this.store.tickets.get(record.ticketId)
            if (ticket === undefined) return { ok: false, code: 'TOOL_TARGET_CHANGED' }
        }
        const execution = ticket.execution
        if (execution === undefined) return { ok: false, code: 'TOOL_TARGET_CHANGED' }
        const merged = [...new Set([...(execution.allowedBundles ?? []), ...record.bundles])]
        this.store.tickets.save({ ...ticket, execution: { ...execution, allowedBundles: merged } })
        this.sessions.refreshWorkerTools(ticket.id)
        void commandId
        void rebuild
        return { ok: true, ...(requestedTier !== (record.currentTier ?? 'read-only') ? { rebuild: 'complete' as const } : {}) }
    }
    /** R5 §4.2: the volatile single management owner binding (deployment config); empty means unbound. */
    setManagementOwnerIdSource(read: () => string): void { this.managementOwnerIdSource = read }
    /** T07/D4: install the raw deployment YAML owner view; `resolveEffectiveOwnerBinding` owns the lock precedence. */
    setStaticOwnerPolicySource(read: () => StaticOwnerPolicyView | undefined): void { this.staticOwnerPolicySource = read }
    /**
     * T07/D5: install the bridge allow-list sync and run it once for the current effective binding. The composition
     * root supplies a closure over `ctx.qqBridge.setRuntimeAllowUsers` and the host capability; the Runtime never keeps
     * or logs that capability.
     */
    setOnboardingBindingListener(listener: (ownerId: string) => void): void {
        this.onboardingBindingListener = listener
        try { listener(this.effectiveOwnerBinding().managementOwnerId) }
        catch (error) { this.ctx.logger.warn('dsh-superagent: onboarding binding listener failed: %s', String(error)) }
    }
    /** T07/D6: record the last allow-list actually handed to the bridge (account ids only, never a secret). */
    noteRuntimeAllowUsers(users: readonly string[]): void { this.runtimeAllowUsers = [...users] }
    /** T06: installs the tool-approval code revoker without coupling the runtime to the QQ intake module. */
    setToolBundleRevoker(revoke: (ticketId: string) => number): void { this.toolBundleRevoker = revoke }
    private revokeToolBundleCodes(ticketId: string): void {
        try { this.toolBundleRevoker?.(ticketId) } catch { /* approval-code revocation is best effort; the apply path still revalidates */ }
    }
    /** Explicit static deployment opt-in; missing/failed reads stay disabled. */
    setPersonaLearningEnabledSource(read: () => boolean): void { this.personaLearningEnabledSource = read }

    managementOwnerId(): string {
        const direct = this.managementOwnerIdSource?.()
        return (direct === undefined ? this.effectiveOwnerBinding().managementOwnerId : direct).trim()
    }

    /** T07/D4: effective owner binding after static-YAML precedence; never carries bridge secrets. */
    effectiveOwnerBinding(): EffectiveOwnerBinding {
        let policy: StaticOwnerPolicyView | undefined
        try { policy = this.staticOwnerPolicySource?.() } catch { policy = undefined }
        return resolveEffectiveOwnerBinding(policy, policy?.managementOwnerId, this.store.get(KV.onboarding.channelBindings))
    }

    /** T06/T07 D2–D6: the cold-start bootstrap snapshot used by the onboarding whitelist routes. */
    async onboardingBootstrap(): Promise<unknown> {
        const binding = this.effectiveOwnerBinding()
        let audit: readonly FiveLayerAuditItem[] = []
        try { audit = await this.auditOnboardingLayers(binding) }
        catch (error) { this.ctx.logger.warn('dsh-superagent: onboarding audit failed: %s', String(error)) }
        const settings = this.store.settings()
        const projectsRoot = settings.executor.projectsRoot !== '' ? settings.executor.projectsRoot : join(this.machine.stateDir, 'projects')
        const generalWorkspace = settings.executor.localProjects.general ?? join(projectsRoot, 'general')
        return {
            binding,
            fiveLayerAudit: audit,
            pairing: activePairingStatus(this.store, new Date().toISOString()),
            workspace: {
                projectsRoot,
                generalWorkspace,
                defaultTier: settings.executor.defaultTier,
                webResearchEnabled: settings.executor.webResearchEnabled,
                searchBackendAvailable: this.searchBackendAvailable(),
                channelConfigured: this.qqBridgeService() !== undefined,
            },
            generatedAt: new Date().toISOString(),
        }
    }

    /** T06/D3: open one five-minute pairing window (single-active, refuses when statically locked or already bound). */
    async startPairing(channel: 'qq'): Promise<unknown> {
        const effective = this.effectiveOwnerBinding()
        if (effective.source === 'static_yaml') return { ok: false, code: 'STATIC_LOCKED' }
        if (effective.source === 'runtime_binding') return { ok: false, code: 'ALREADY_BOUND' }
        try { return startPairingWindow(this.store, channel, new Date().toISOString(), this.staticOwnerPolicySource?.()) }
        catch { return { ok: false, code: 'PAIRING_START_FAILED' } }
    }

    /** T06/D3: cancel the active pairing window; true when one existed. */
    async cancelPairing(): Promise<unknown> { return cancelPairingWindow(this.store) }

    /** T06/D3 folded manual fallback: same five-layer empowerment as the 8-character code path. */
    async bindOwnerManual(input: { readonly channel: 'qq'; readonly accountId: string }): Promise<unknown> {
        const effective = this.effectiveOwnerBinding()
        if (effective.source === 'static_yaml') return { ok: false, code: 'STATIC_LOCKED' }
        if (effective.source === 'runtime_binding') return { ok: false, code: 'ALREADY_BOUND' }
        const result = bindOwnerManualRecord(this.store, input, new Date().toISOString(), this.staticOwnerPolicySource?.())
        if (!result.ok) return result
        const workspace = await this.applyOwnerBinding(result.record)
        return { ok: true, record: result.record, binding: this.effectiveOwnerBinding(), workspace }
    }

    /**
     * T06/D3: the bridge's pre-router 8-character pairing guard. Only a successful bind returns `matched:true`;
     * every refusal is a silent fall-through so the bridge's ordinary whitelist stays authoritative. The confirmation
     * reply is returned to the bridge, which sends it through its own controlled private-chat path.
     */
    async handlePairingMessage(input: { readonly userId: string; readonly nickname: string; readonly text: string; readonly botId: number }): Promise<{ matched: boolean; replyText?: string }> {
        if (this.effectiveOwnerBinding().source === 'static_yaml') return { matched: false }
        let attempt: PairingAttemptResult
        try {
            attempt = consumePairingAttempt(this.store, {
                channel: 'qq', accountId: input.userId, text: input.text, audience: 'owner_private',
                injected: false, replayed: false, now: new Date().toISOString(),
            })
        } catch { return { matched: false } }
        if (!attempt.ok) return { matched: false }
        await this.applyOwnerBinding(attempt.record)
        const profile = await this.readOwnerProfileFields()
        const at = new Date().toISOString()
        this.store.set(KV.onboarding.session(attempt.record.managementOwnerId),
            advanceToCollectingOnBind(this.store, attempt.record.managementOwnerId, at))
        return { matched: true, replyText: postBindOpeningMessage(profile) }
    }

    /** T06/D6: one-click alignment for an old instance; only writable SQLite/bridge layers are touched. */
    async alignOnboardingLayers(): Promise<unknown> {
        try {
            const binding = this.effectiveOwnerBinding()
            const input = await this.onboardingAuditInput(binding)
            const pending: Promise<void>[] = []
            const result = alignMissingLayers({
                ...input,
                apply: {
                    extendChannelAllowUsers: ownerId => {
                        try { this.onboardingBindingListener?.(ownerId) }
                        catch (error) { this.ctx.logger.warn('dsh-superagent: channel allow-list alignment failed: %s', String(error)) }
                    },
                    addSourceAllowed: ownerId => {
                        pending.push(this.addSourceAllowed(ownerId).catch(error => {
                            this.ctx.logger.warn('dsh-superagent: policy source alignment failed: %s', String(error))
                        }))
                    },
                    ensureDefaultWorkspace: plan => {
                        try { this.ensureDefaultWorkspaceAndCapabilities(plan) }
                        catch (error) { this.ctx.logger.warn('dsh-superagent: default workspace alignment failed: %s', String(error)) }
                    },
                    setDefaultTier: () => {
                        try { this.settings.applyBootstrapExecutorDefaults({ stateDir: this.machine.stateDir, defaultTier: 'workspace-write' }) }
                        catch (error) { this.ctx.logger.warn('dsh-superagent: default tier alignment failed: %s', String(error)) }
                    },
                    enableWebResearch: () => {
                        try { this.settings.applyBootstrapExecutorDefaults({ stateDir: this.machine.stateDir, webResearchEnabled: true }) }
                        catch (error) { this.ctx.logger.warn('dsh-superagent: web research alignment failed: %s', String(error)) }
                    },
                },
            })
            await Promise.all(pending)
            // T08 review: report the post-alignment audit and never count a layer whose callback failed (for
            // example a bridge that refused the runtime allow-list) as applied.
            const audit = await this.auditOnboardingLayers(binding)
            const failed = new Set(result.applied.filter(layer => {
                const row = audit.find(item => item.layer === layer)
                return row === undefined || row.status !== 'ok'
            }))
            const applied = result.applied.filter(layer => !failed.has(layer))
            const skipped = [...result.skipped, ...result.applied.filter(layer => failed.has(layer))]
            return { ok: true, audit, applied, skipped }
        } catch (error) {
            this.ctx.logger.warn('dsh-superagent: onboarding alignment failed: %s', String(error))
            return { ok: false, code: 'ALIGN_FAILED', audit: [], applied: [], skipped: [] }
        }
    }

    /** T06/D4: unbind the runtime owner (never a static YAML lock) and fence its scopes through the E03 chain. */
    async unbindOwner(): Promise<unknown> {
        const binding = this.effectiveOwnerBinding()
        if (binding.locked || binding.source === 'static_yaml') return { ok: false, code: 'STATIC_LOCKED' }
        if (binding.source !== 'runtime_binding') return { ok: false, code: 'NOT_BOUND' }
        const owner = binding.managementOwnerId
        try {
            this.store.atomic(() => {
                this.store.delete(KV.onboarding.channelBindings)
                this.store.delete(KV.workspaces.pendingTrash(owner))
            })
        } catch { return { ok: false, code: 'UNBIND_FAILED' } }
        try { this.onboardingBindingListener?.('') }
        catch (error) { this.ctx.logger.warn('dsh-superagent: bridge allow-list clear failed: %s', String(error)) }
        try { await this.removeSourceAllowed(owner) }
        catch (error) { this.ctx.logger.warn('dsh-superagent: policy source unbind failed: %s', String(error)) }
        // E03: revoke the removed owner's private/group scopes explicitly before the merged policy accessor turns
        // unbound. The observer below normally does this for a removed owner, but an accessor that reports `undefined`
        // after unbind takes the fail-closed outage path and would otherwise skip the per-scope tombstones.
        this.revokeOwnerScopes(owner)
        // Clear the durable observed ACL too: `startPairing`/`bindOwnerManual` treat a stored owner list as a static
        // lock, so leaving the pre-unbind snapshot would make the instance impossible to pair again.
        try { this.store.delete(KV.router.channelPolicy) } catch { /* the explicit tombstones above are authoritative */ }
        this.observeChannelPolicy()
        return { ok: true, binding: this.effectiveOwnerBinding() }
    }

    /** T05/T06 D10: all ledger rows for the console workspace view; trashed rows carry only a relative trash entry. */
    async listWorkspaces(): Promise<unknown> {
        const bySlug = new Map<string, WorkspaceLedgerRecord>()
        for (const fullKey of this.store.keys(KV.workspaces.record.prefix)) {
            const slug = fullKey.slice(KV.workspaces.record.prefix.length)
            const record = this.store.get(KV.workspaces.record(slug))
            if (record !== undefined) bySlug.set(slug, record)
        }
        // T08 review: mounted projects without a ledger row still appear in the console (names and kinds only,
        // never host directories). Below-root registrations stay managed; everything else is external.
        const settings = this.store.settings()
        const owner = this.managementOwnerId()
        const generatedAt = new Date().toISOString()
        for (const slug of Object.keys(settings.executor.localProjects)) {
            if (bySlug.has(slug)) continue
            const kind = this.unrecordedWorkspaceKind(slug) ?? 'external'
            bySlug.set(slug, {
                slug, kind, owner, audience: 'owner_private', groupId: null,
                title: kind === 'default_general' ? '通用工作区' : slug,
                goal: '', stage: '', summary: '', nextStep: '', status: 'active', recentTicketIds: [], updatedAt: generatedAt,
            })
        }
        return { workspaces: [...bySlug.values()], generatedAt }
    }

    /** T05/T06 D9: logical archive (never touches disk). `general` is protected. */
    async archiveWorkspace(slug: string): Promise<unknown> {
        if (slug === 'general') return { ok: false, code: 'WORKSPACE_GENERAL_PROTECTED' }
        if (!ProjectNameSchema.safeParse(slug).success) return { ok: false, code: 'INVALID_WORKSPACE_SLUG' }
        const existing = this.store.get(KV.workspaces.record(slug))
        if (existing === undefined) return { ok: false, code: 'WORKSPACE_NOT_FOUND' }
        if (existing.status === 'trashed') return { ok: false, code: 'WORKSPACE_TRASHED' }
        const record = upsertWorkspaceLedger(this.store, slug, { status: 'archived' },
            { owner: this.managementOwnerId(), now: new Date().toISOString() })
        return record === undefined ? { ok: false, code: 'WORKSPACE_NOT_FOUND' } : { ok: true, workspace: record }
    }

    /** T05/T06 D9: explicit archived → active restoration. */
    async restoreWorkspace(slug: string): Promise<unknown> {
        if (!ProjectNameSchema.safeParse(slug).success) return { ok: false, code: 'INVALID_WORKSPACE_SLUG' }
        const existing = this.store.get(KV.workspaces.record(slug))
        if (existing === undefined) return { ok: false, code: 'WORKSPACE_NOT_FOUND' }
        if (existing.status === 'trashed') return { ok: false, code: 'WORKSPACE_TRASHED' }
        const record = unarchiveWorkspace(this.store, slug, new Date().toISOString())
        return record === undefined ? { ok: false, code: 'WORKSPACE_NOT_FOUND' } : { ok: true, workspace: record }
    }

    /** T05/T06 D9: owner-confirmed physical cleanup of exactly one relative `.trash` entry. */
    async purgeTrashedWorkspace(entryId: string): Promise<unknown> {
        const result = purgeTrashedWorkspaceDirectory(this.store.settings().executor.projectsRoot, entryId)
        if (!result.ok) return result
        // T08 review: once the directory is gone, drop the matching trashed ledger row so the recycle bin
        // shrinks and the same workspace name can be created again.
        try {
            for (const fullKey of this.store.keys(KV.workspaces.record.prefix)) {
                const record = this.store.get<WorkspaceLedgerRecord>(fullKey)
                if (record !== undefined && record.status === 'trashed' && record.trashPath === entryId) {
                    this.store.delete(fullKey)
                }
            }
        } catch {
            return { ok: false, code: 'TRASH_PURGE_FAILED' }
        }
        return result
    }

    /**
     * T07/D9: owner-private natural-language trash confirmation used by the QQ channel before ordinary routing.
     * A pending proposal owns only this owner, expires after five minutes and is cleared on cancel/expiry. The
     * confirmation performs the T05 atomic rename + unregister + `trashed` ledger write; no Engine row is created.
     */
    async handleWorkspaceTrashConfirmation(input: QqOnboardingInput): Promise<QqOnboardingDispatch | undefined> {
        if (input.human !== true || input.channel !== 'private') return undefined
        const owner = this.managementOwnerId()
        if (owner === '' || input.actorId !== owner || !input.ownerIds.includes(owner)) return undefined
        const pending = this.store.get(KV.workspaces.pendingTrash(owner))
        if (pending === undefined) return undefined
        const at = Date.parse(input.at)
        if (!Number.isFinite(at)) return undefined
        const intent = parseTrashConfirmationReply(input.text)
        if (at >= Date.parse(pending.expiresAt)) {
            this.store.delete(KV.workspaces.pendingTrash(owner))
            return intent === 'unrelated' ? undefined : { reply: '删除提案已超过 5 分钟，已自动取消。' }
        }
        if (intent === 'confirm') {
            const result = confirmTrashWorkspace(
                { store: this.store, settings: this.settings, tickets: this.store.tickets },
                pending.slug, { owner, ownerPrivate: true }, input.at)
            if (result.ok) return { reply: `已将「${pending.title}」移入回收站（可恢复）。` }
            if (result.code === 'TRASH_PROPOSAL_EXPIRED') return { reply: '删除提案已超过 5 分钟，已自动取消。' }
            this.store.delete(KV.workspaces.pendingTrash(owner))
            return { reply: `无法移入回收站（${result.code}），提案已取消。` }
        }
        if (intent === 'cancel') {
            cancelTrashWorkspace(this.store, owner)
            return { reply: '已取消删除，工作区保持不变。' }
        }
        return undefined
    }

    /** T07/D5: the five-layer audit input for the current effective binding (no path or secret in the output). */
    private async onboardingAuditInput(binding: EffectiveOwnerBinding): Promise<FiveLayerAuditInput> {
        const memory = await this.memoryAuthorityView()
        return {
            binding,
            settings: this.store.settings(),
            stateDir: this.machine.stateDir,
            channelConfigured: this.qqBridgeService() !== undefined,
            channelAllowUsers: [...this.runtimeAllowUsers],
            hostAcl: { managementOwnerId: this.managementOwnerId(), ownerIds: [...binding.ownerIds] },
            ...(memory === undefined ? {} : { memory }),
            searchBackendAvailable: this.searchBackendAvailable(),
        }
    }

    private async auditOnboardingLayers(binding: EffectiveOwnerBinding): Promise<readonly FiveLayerAuditItem[]> {
        return auditFiveLayers(await this.onboardingAuditInput(binding))
    }

    /** Best-effort read of the memory plugin's strict-authority control snapshot; absent/failed degrades to not-applicable. */
    private async memoryAuthorityView(): Promise<MemoryAuthorityView | undefined> {
        const port = this.openVikingMemoryControl()
        if (port === undefined || typeof port.getControlSnapshot !== 'function') return undefined
        try {
            const snapshot = await port.getControlSnapshot() as {
                readonly subjectBindingMode?: unknown
                readonly authorityAdmission?: unknown
                readonly authoritySubjectBinding?: unknown
            }
            const mode = snapshot?.subjectBindingMode
            if (mode !== 'static' && mode !== 'dynamic' && mode !== 'invalid') return undefined
            const binding = typeof snapshot.authoritySubjectBinding === 'object' && snapshot.authoritySubjectBinding !== null
                ? snapshot.authoritySubjectBinding as { subject?: unknown; ownerId?: unknown }
                : {}
            return {
                authorityAdmission: snapshot.authorityAdmission === true || mode === 'static' || mode === 'dynamic' || mode === 'invalid',
                subject: typeof binding.subject === 'string' ? binding.subject : '',
                ownerId: typeof binding.ownerId === 'string' ? binding.ownerId : '',
            }
        } catch { return undefined }
    }

    /** T07/D10: a Brain card update may only touch a workspace visible to the trigger's viewer. */
    private workspaceVisibleTo(record: WorkspaceLedgerRecord, trigger: Trigger): boolean {
        const owner = this.managementOwnerId()
        if (owner === '' || record.owner !== owner) return false
        const channel = trigger.channel
        if (channel === undefined) return false
        if (channel.address.kind === 'group') return record.audience === 'group' && record.groupId === channel.thread
        return record.audience === 'owner_private' && trigger.human === true && trigger.actor.id === owner
    }

    /**
     * T08 review: the ledger audience implied by the authenticated trigger. A private trigger only counts when
     * it is the bound management owner's own human message; groups carry their exact group id.
     */
    private workspaceAudienceOf(trigger: Trigger): { readonly audience: 'owner_private' | 'group'; readonly groupId?: string } | undefined {
        const owner = this.managementOwnerId()
        const channel = trigger.channel
        if (owner === '' || channel === undefined) return undefined
        if (channel.address.kind === 'group') return { audience: 'group', groupId: channel.thread }
        if (trigger.human === true && trigger.actor.id === owner) return { audience: 'owner_private' }
        return undefined
    }

    /** T08 review: classification for a mounted project that has no ledger row yet (never leaks its directory). */
    private unrecordedWorkspaceKind(slug: string): WorkspaceKind | undefined {
        if (slug === 'general') return 'default_general'
        const settings = this.store.settings()
        const directory = settings.executor.localProjects[slug]
        if (directory === undefined) return undefined
        try {
            const canonical = canonicalProjectDirectory(slug, directory)
            const root = canonicalProjectsRoot(settings.executor.projectsRoot)
            return dirname(canonical) === root && canonical === join(root, slug) ? 'managed' : 'external'
        } catch {
            return 'external'
        }
    }

    /** A usable DSH web-search service is the "search backend available" signal; never performs a network call. */
    private searchBackendAvailable(): boolean {
        try {
            const web = this.ctx.get('web' as never) as { search?: unknown } | null | undefined
            return web !== undefined && web !== null && typeof web.search === 'function'
        } catch { return false }
    }

    /** The raw `ctx.qqBridge` service, without requiring the console's full panel port. */
    private qqBridgeService(): Record<string, unknown> | undefined {
        try {
            const service = this.ctx.get('qqBridge' as never) as Record<string, unknown> | null | undefined
            return service === undefined || service === null ? undefined : service
        } catch { return undefined }
    }

    /** T07/D5 layer 3: append the bound owner to `policy.sources.qq.allowed` with the normal settings revision. */
    private async addSourceAllowed(ownerId: string): Promise<void> {
        const settings = this.store.settings()
        const source = settings.policy.sources['qq']
        if (source?.allowed.some(entry => entry.id === ownerId) === true) return
        const policy = {
            ...settings.policy,
            sources: {
                ...settings.policy.sources,
                qq: {
                    ...(source ?? { allowed: [], admission: {} }),
                    allowed: [...(source?.allowed ?? []), { id: ownerId, name: 'Owner' }],
                },
            },
        }
        await this.settings.save('policy', policy, this.store.blockRevision('policy'), 'panel')
    }

    /** T07/D4: remove the runtime owner's QQ sender grant on unbind; other configured senders stay untouched. */
    private async removeSourceAllowed(ownerId: string): Promise<void> {
        const settings = this.store.settings()
        const source = settings.policy.sources['qq']
        if (source === undefined || !source.allowed.some(entry => entry.id === ownerId)) return
        const policy = {
            ...settings.policy,
            sources: {
                ...settings.policy.sources,
                qq: { ...source, allowed: source.allowed.filter(entry => entry.id !== ownerId) },
            },
        }
        await this.settings.save('policy', policy, this.store.blockRevision('policy'), 'panel')
    }

    /**
     * T07/D5 layers 4–5: create/reuse `<stateDir>/projects` + `general`, register `general`, request
     * `workspace-write`, and enable web research when a usable search backend was detected. One settings revision.
     */
    ensureDefaultWorkspaceAndCapabilities(plan?: { readonly projectsRoot?: string; readonly generalPath?: string }): { projectsRoot: string; generalPath: string; changed: boolean } {
        if (plan?.projectsRoot !== undefined) mkdirSync(plan.projectsRoot, { recursive: true, mode: 0o700 })
        if (plan?.generalPath !== undefined) mkdirSync(plan.generalPath, { recursive: true, mode: 0o700 })
        const searchBackendAvailable = this.searchBackendAvailable()
        const result = this.settings.applyBootstrapExecutorDefaults({
            stateDir: this.machine.stateDir,
            ...(plan?.projectsRoot === undefined ? {} : { projectsRoot: plan.projectsRoot }),
            ...(plan?.generalPath === undefined ? {} : { generalPath: plan.generalPath }),
            defaultTier: 'workspace-write',
            ...(searchBackendAvailable ? { webResearchEnabled: true } : {}),
        })
        try {
            const owner = this.effectiveOwnerBinding().managementOwnerId
            upsertWorkspaceLedger(this.store, 'general', { title: '通用工作区' },
                { owner, now: new Date().toISOString() })
            // A very first unbound boot may have seeded the general row without an owner; the successful bind now
            // makes it owner-private so it is no longer an anonymous orphan in storage.
            const general = this.store.get(KV.workspaces.record('general'))
            if (general !== undefined && owner !== '' && general.owner !== owner) {
                this.store.set(KV.workspaces.record('general'), { ...general, owner })
            }
        } catch { /* the settings registration is authoritative; the general ledger row is seeded best-effort */ }
        return result
    }

    /** T07/D5: the atomic five-layer aftermath of a successful bind (8-character code or manual fallback). */
    private async applyOwnerBinding(record: { readonly managementOwnerId: string }): Promise<{ projectsRoot: string; generalPath: string; changed: boolean }> {
        const owner = record.managementOwnerId
        // Layer 1 first: the next inbound message must already be allowed by the bridge.
        try { this.onboardingBindingListener?.(owner) }
        catch (error) { this.ctx.logger.warn('dsh-superagent: bridge allow-list sync failed: %s', String(error)) }
        // A fresh bind is a new trust epoch for this owner's DM: clear any tombstone left by an earlier unbind. Group
        // scopes are never re-allowed implicitly; they still require the deployment's allowed_groups policy.
        try { this.admission.allow(`qq:private:${owner}`) } catch (error) {
            this.ctx.logger.warn('dsh-superagent: bind admission allow failed: %s', String(error))
        }
        // Layer 3: order/worker admission.
        try { await this.addSourceAllowed(owner) }
        catch (error) { this.ctx.logger.warn('dsh-superagent: policy source binding failed: %s', String(error)) }
        // Layers 4–5: default workspace/tier/web research.
        let workspace: { projectsRoot: string; generalPath: string; changed: boolean }
        try { workspace = this.ensureDefaultWorkspaceAndCapabilities() }
        catch (error) {
            this.ctx.logger.warn('dsh-superagent: default workspace bootstrap failed: %s', String(error))
            const settings = this.store.settings()
            workspace = { projectsRoot: settings.executor.projectsRoot, generalPath: settings.executor.localProjects.general ?? '', changed: false }
        }
        // Layer 2 + the E03 policy snapshot: the merged accessor now reports the new owner.
        this.observeChannelPolicy()
        // Layer 4 OV: the memory authority resolves the live owner per call; refresh any live Brain generation so
        // the plugin re-evaluates its strict subject binding without waiting for a restart.
        this.refreshOwnerBrainGeneration(owner)
        return workspace
    }

    /** E03 helper for an unbind before any policy snapshot existed (deny owner-private/groups, never guess a successor). */
    private revokeOwnerScopes(owner: string): void {
        for (const thread of this.ownerPrivateThreads(owner)) {
            try { this.revokeSourceScope(`qq:private:${thread}`, 'owner unbound from runtime binding', owner) }
            catch (error) { this.ctx.logger.warn('dsh-superagent: unbind scope revocation failed: %s', String(error)) }
        }
        const groups = new Set<string>()
        for (const entry of this.sessionIndex.entriesForOwner(owner)) if (entry.groupId !== null) groups.add(entry.groupId)
        for (const group of groups) {
            try { this.revokeSourceScope(`qq:group:${group}`, 'owner unbound from runtime binding', owner) }
            catch (error) { this.ctx.logger.warn('dsh-superagent: unbind group revocation failed: %s', String(error)) }
        }
    }

    /** All private thread ids attributed to one owner (its own DM plus any private thread it opened). */
    private ownerPrivateThreads(owner: string): string[] {
        const threads = new Set<string>([owner])
        for (const [thread, known] of this.privateThreadOwners) if (known === owner) threads.add(thread)
        for (const entry of this.sessionIndex.entriesForOwner(owner)) if (entry.groupId !== null) threads.add(entry.groupId)
        return [...threads]
    }

    private async readOwnerProfileFields(): Promise<BaseProfileFields> {
        const port = this.myFish()
        if (port === undefined || typeof port.admin?.profile !== 'function') return {}
        try { return (await port.admin.profile()).fields } catch { return {} }
    }

    managementEpoch(scope: string): number { return this.admission.epoch(scope) }

    /**
     * #46 D4 / #48 D9: the live, de-identified status block the settings view carries (effective models with source
     * labels, Jev env/key status and QQ file capability). Never includes a secret value, endpoint or absolute path.
     */
    settingsLiveStatus(): {
        models: {
            brain?: EffectiveModelRoute; dialogue?: EffectiveModelRoute; worker?: EffectiveModelRoute; eval?: EffectiveModelRoute;
            dshDefault?: { provider: string; model: string; reasoningEffort?: string }
        }
        jev: { configured: boolean; mode: string; provider: string; apiKeyEnv: string; envConfigured: boolean; warning?: string }
        qqFile: { enabled: boolean; verifiedModes: readonly string[]; maxInlineBytes?: number; maxFileBytes?: number; verifiedAt?: string }
    } {
        const models = this.effectiveModelsView()
        return {
            models: {
                ...(models.brain === undefined ? {} : { brain: models.brain }),
                ...(models.dialogue === undefined ? {} : { dialogue: models.dialogue }),
                ...(models.worker === undefined ? {} : { worker: models.worker }),
                ...(models.eval === undefined ? {} : { eval: models.eval }),
                ...(models.dshDefault === undefined ? {} : { dshDefault: models.dshDefault }),
            },
            jev: this.jevModelStatus(),
            qqFile: this.qqFileCapabilityStatus(),
        }
    }

    /** The validated owner page port; absent while the core is absent (the route then refuses). */
    myFish(): ReturnType<typeof validateMyFishOwnerPort> { return validateMyFishOwnerPort(this.myFishCoreSource?.()) }

    /**
     * T06: the optional QQ bridge control surface (`ctx.qqBridge`). A missing or half-installed service returns
     * undefined so the console degrades to `{ installed: false }`; it never throws through the HTTP layer.
     */
    qqBridgeControl(): QqControlPort | undefined {
        let service: Record<string, unknown> | null | undefined
        try { service = this.ctx.get('qqBridge' as never) as Record<string, unknown> | null | undefined } catch { return undefined }
        if (service === undefined || service === null) return undefined
        const required = ['panelSnapshot', 'applyPanelPatch', 'napcatStatus', 'napcatQr', 'napcatRelogin'] as const
        if (!required.every(name => typeof service[name] === 'function')) return undefined
        return service as unknown as QqControlPort
    }

    /**
     * T06: the optional OpenViking memory control surface (`ctx.openvikingMemory`). Only a full control port is
     * exposed; an absent plugin degrades the memory console and the profile sync to local-only behavior.
     */
    openVikingMemoryControl(): OpenVikingMemoryPort | undefined {
        let service: Record<string, unknown> | null | undefined
        try { service = this.ctx.get('openvikingMemory' as never) as Record<string, unknown> | null | undefined } catch { return undefined }
        if (service === undefined || service === null) return undefined
        const required = ['getControlSnapshot', 'checkHealthNow', 'triggerDrainNow', 'syncOwnerProfile'] as const
        if (!required.every(name => typeof service[name] === 'function')) return undefined
        return service as unknown as OpenVikingMemoryPort
    }

    /** T06/D5: after an OV profile sync, rotate only the live Brain generation so `profileDelivered` is re-evaluated. */
    private refreshOwnerBrainGeneration(ownerId: string): void {
        if (ownerId === '') return
        const logical = `brain:private:${ownerId}`
        if (!this.roleGenerations.has(logical) && !this.roleScopes.has(logical)) return
        try { this.bumpRoleGeneration(logical, 'owner-profile-synced') }
        catch (error) { this.ctx.logger.warn('dsh-superagent: Brain generation refresh after profile sync failed: %s', String(error)) }
    }

    /** R5 §7.3: status of the test-directory Source (undefined when that kind is not installed). */
    setEnvironmentStatusSource(read: () => Omit<EnvironmentRuleView, 'kind'> | undefined): void { this.environmentStatusSource = read }
    environmentRuleStatus(): Omit<EnvironmentRuleView, 'kind'> | undefined { return this.environmentStatusSource?.() }

    /**
     * R5 §7.3: starts the one bounded watcher. Reads are gated by the instance's own explicit subscription and test-only
     * rule; a disabled/unconfigured instance never touches the directory. Its events become deterministic direct Tickets
     * (`executionMode: 'direct'`) so no Worker launch or extra model decision is needed to open the scoped task.
     */
    private startEnvironmentWatcher(): void {
        if (this.environmentWatcher !== undefined) return
        const watcher = new TestDirectoryWatcher({
            config: () => {
                const instance = this.sources.instance(MYFISH_TEST_DIRECTORY) as { enabled: boolean; config: TestDirectoryConfig } | undefined
                return instance?.enabled === true ? instance.config : undefined
            },
            intake: { submit: event => this.submitEnvironmentEvent(event) },
            ...(this.b6Isolation === undefined ? {} : { now: () => new Date(this.b6Isolation!.now()).toISOString() }),
            seen: {
                read: () => {
                    const stored = this.store.get('myfish.test-directory.seen')
                    return typeof stored === 'object' && stored !== null && !Array.isArray(stored) ? stored as Record<string, string> : {}
                },
                write: value => { this.store.set('myfish.test-directory.seen', value as never) },
            },
        })
        this.environmentWatcher = watcher
        this.environmentStatusSource = () => watcher.status()
        watcher.start()
    }

    private b6OwnerAuthority(): B6ActionOwnerAuthority {
        return {
            currentOwnerId: () => this.managementOwnerId(),
            isOwnerAdmitted: ownerId => {
                const channel: ChannelRef = { source: QQ_SOURCE, thread: ownerId, address: { conversation_id: ownerId, kind: 'private' } }
                return this.environmentPrivateTarget(channel, channel) === ownerId
            },
        }
    }

    private isB6GrantTicket(ticketId: string): boolean {
        const state = this.store.get('myfish.b6-action-text-budget') as { ticketId?: unknown } | undefined
        return typeof state === 'object' && state !== null && state.ticketId === ticketId
    }

    /** One accepted environment change becomes one deterministic, read-only direct task; duplicates and filtered events never do. */
    private async submitEnvironmentEvent(event: EnvironmentEvent): Promise<EnvironmentIntakeResult> {
        const isolation = this.b6Isolation
        try {
            if (isolation !== undefined) {
                const claim = claimB6ActionEvent(this.store, isolation.grant, event, this.b6OwnerAuthority(), isolation.now)
                if (!claim.ok) return { ok: false, code: claim.code }
                if (!claim.created) return claim.ticketId === undefined ? { ok: false, code: 'B6_ACTION_TICKET_MISSING' }
                    : { ok: true, ticket_id: claim.ticketId }
            }
            // Round-2 B6: the round reads the exact Chinese metadata line the owner-private report will repeat, so the
            // model never needs to paraphrase the event. Missing/malformed intake metadata fails closed here: it is never
            // interpolated into a legacy model line, and no trigger/ticket is created for an event that cannot be reported.
            const reportLine = environmentReportText({
                relative_path: event.relative_path,
                bytes: event.bytes,
                sha256: event.sha256,
                observed_at: event.observed_at,
            })
            if (reportLine === undefined) {
                this.ctx.logger.warn('dsh-superagent: environment event %s refused: metadata cannot be rendered', event.event_id)
                return { ok: false, code: 'ENV_METADATA_INVALID' }
            }
            const trigger: Trigger = {
                id: event.event_id,
                source: MYFISH_TEST_DIRECTORY,
                threads: [{ source: MYFISH_TEST_DIRECTORY, id: event.root_id }],
                actor: { source: MYFISH_TEST_DIRECTORY, id: 'test-directory' },
                human: false,
                at: event.observed_at,
                // The whole reportable fact set is in this line: the round's read tools cannot reach the source file's body,
                // and the direct budget has no room for speculative reads.
                text: reportLine,
                // The event is this instance's own explicit-subscription intake: it is addressed to the assistant, and its
                // bounded report belongs to the policy owner's verified private conversation (never a group, never the source).
                addressed: 'direct',
                ...(this.channelPolicySource?.()?.owner_ids[0] === undefined ? {} : {
                    channel: {
                        source: QQ_SOURCE, thread: this.channelPolicySource()!.owner_ids[0]!,
                        address: { conversation_id: this.channelPolicySource()!.owner_ids[0]!, kind: 'private' }
                    },
                }),
                meta: {
                    // The Engine's decide() consumes the queued Eval of this trigger. A `none` route stores the trigger
                    // without an Eval, so the deterministic direct ticket could never be opened; `evaluate` queues the
                    // Eval that decide() immediately accepts as a direct ticket (no Worker and no extra model decision).
                    route: { mode: 'evaluate' },
                    subscription_id: event.subscription_id,
                    rule_id: event.rule_id,
                    root_id: event.root_id,
                    relative_path: event.relative_path,
                    sha256: event.sha256,
                    bytes: event.bytes,
                },
            }
            const received = this.passes.receive(trigger)
            if (received === 'duplicate') return { ok: false, code: 'EVENT_DUPLICATE' }
            if (received === 'filtered') return { ok: false, code: 'EVENT_NOT_SUBSCRIBED' }
            const decision = this.engine.decide(event.event_id, {
                kind: 'accept',
                title: `Test-directory change: ${event.relative_path}`,
                // The deterministic worktree base: the executor appends the ticket id, and the model never names this ticket.
                name: 'env-report',
                scope: `myfish-test-directory:${event.rule_id}`,
                reason: { code: 'environmentRule', values: { rule: event.rule_id, path: event.relative_path } },
                executionMode: 'direct',
                // The environment change is not a person: it is accepted only because the deployment policy enables its
                // explicit test-only rule, and `admitsInferred` checks that exact rule id before opening the direct ticket.
                rules: [event.rule_id],
                // The direct round's read tools reach only the ledger and triggers, never the source file's body: the report
                // is composed from the event's own bounded metadata. The note keeps the round from spending its small
                // dispatch budget on reads the tools refuse.
                note: 'The request line above already contains every reportable fact (file name, size in bytes, sha256, observed '
                    + 'time); the changed file\'s body is not readable and must not be requested. The durable dispatch budget of this '
                    + 'ticket allows exactly ONE tool call: submit orchestrator_report (state=ready, a one-sentence summary of the '
                    + 'change event) as your first and only tool call — any read before it makes the report impossible.',
            })
            // The deterministic ticket never goes through a Brain decision turn, so its direct execution round is opened here,
            // exactly as `brainTurn` does after its own accept; the executor's restart `resume()` only covers pre-existing tickets.
            if (decision.ticketId === undefined) return { ok: false, code: 'TICKET_NOT_CREATED' }
            if (isolation !== undefined) {
                const binding = bindB6ActionTicket(this.store, isolation.grant, event.event_id, decision.ticketId,
                    this.b6OwnerAuthority(), isolation.now)
                if (!binding.ok) return { ok: false, code: binding.code }
                this.enqueueTicketAck(decision.ticketId)
                if (isolation.openModelRound === true) this.enqueueTaskExecution(decision.ticketId)
            } else {
                this.enqueueTaskExecution(decision.ticketId)
            }
            return { ok: true, ticket_id: decision.ticketId }
        } catch (error) {
            // Ordinary watchers may retry uncommitted intake. A one-shot B6 claim must never release the trigger for replay.
            if (isolation === undefined) {
                try { this.store.triggers.forget(event.event_id) } catch { /* keep the ledger record rather than corrupt it */ }
            }
            // The refusal code carries the underlying UserError code so the test-only status page can show WHY an intake
            // failed without exposing file content; non-UserError failures keep the bare code.
            const reason = error instanceof UserError ? error.code
                : error instanceof Error && 'issues' in error && Array.isArray((error as { issues?: { path: PropertyKey[] }[] }).issues)
                    ? `zod:${(error as { issues: { path: PropertyKey[]; message?: string; code?: string }[] }).issues
                        .map(issue => `${issue.path.join('.')}|${issue.code ?? ''}|${(issue.message ?? '').slice(0, 80)}`).join(';').slice(0, 180)}`
                    : error instanceof Error ? error.name : 'error'
            this.ctx.logger.warn('dsh-superagent: environment event %s failed: %s', event.relative_path, String(error))
            return { ok: false, code: reason === 'error' ? 'ENV_INTAKE_FAILED' : `ENV_INTAKE_FAILED:${reason}` }
        }
    }

    /** R4 §9: install/remove the typed Jev transport; real endpoints only after the approved preflight. */
    setJevTransport(transport: JevTransport | undefined): void { if (this.jevOptions !== undefined) this.jevOptions.transport = transport }
    jevStatus(): { enabled: boolean; requests: number; last: string | null; audit: readonly JevAudit[]; audit_path: string | null; persisted_audit: readonly JevAuditRecord[] } {
        return {
            enabled: this.jevAdapter?.enabled === true, requests: this.jevRequestCount, last: this.lastJevOutcome,
            audit: this.jevAdapter?.auditTrail() ?? [],
            // rev5 (D2): the durable audit face — the state-dir file and its entries, readable after a restart, are the
            // verifiable evidence for real Jev calls (the in-process trail alone proved nothing).
            audit_path: this.jevAuditPath(),
            persisted_audit: this.jevAuditLog().entries(),
        }
    }

    /** rev5 (D2): the persisted Jev audit log under the state dir (created lazily, never on the hot import path). */
    private jevAuditLog(): JevPersistedAudit {
        if (this.jevAuditStore === undefined) {
            this.jevAuditStore = new JevPersistedAudit(this.machine.stateDir, JEVAUDIT_MAX_ENTRIES,
                message => this.ctx.logger.warn('dsh-superagent: %s', message))
        }
        return this.jevAuditStore
    }
    private jevAuditPath(): string | null {
        try { return this.jevAuditLog().path } catch { return null }
    }

    private jevMode(): ReturnType<typeof configuredJevMode> {
        try { return configuredJevMode(this.effectiveJevConfig()) } catch { return 'off' }
    }

    /** #46 D2: the merged Jev configuration — runtime SQLite `jev` block (non-null fields) over deployment YAML. */
    effectiveJevConfig(): JevDeploymentConfig {
        let yaml: JevDeploymentConfig = {}
        try { yaml = this.machine.jev?.get() ?? {} } catch { yaml = {} }
        let runtime: JevSettings | undefined
        try { runtime = this.store.settings?.().jev } catch { runtime = undefined }
        const pick = <T>(local: T | null | undefined, deployed: T | undefined): T | undefined =>
            local === null || local === undefined ? deployed : local
        const endpoint = pick(runtime?.endpoint, yaml.endpoint)
        const model = pick(runtime?.model, yaml.model)
        const apiKeyEnv = pick(runtime?.apiKeyEnv, yaml.apiKeyEnv)
        const provider = pick(runtime?.provider, yaml.provider)
        const mode = pick(runtime?.mode, yaml.mode)
        const enabled = pick(runtime?.enabled, yaml.enabled)
        const deadlineMs = pick(runtime?.deadlineMs, yaml.deadlineMs)
        const bypassMinConfidence = pick(runtime?.bypassMinConfidence, yaml.bypassMinConfidence)
        return {
            ...(enabled === undefined ? {} : { enabled }),
            ...(provider === undefined ? {} : { provider }),
            ...(mode === undefined ? {} : { mode }),
            // An empty string clears the inherited YAML endpoint/model/key-env value.
            endpoint: endpoint === '' ? '' : endpoint ?? '',
            model: model === '' ? '' : model ?? '',
            apiKeyEnv: apiKeyEnv === '' ? '' : apiKeyEnv ?? '',
            ...(deadlineMs === undefined ? {} : { deadlineMs }),
            ...(bypassMinConfidence === undefined ? {} : { bypassMinConfidence }),
        }
    }

    /** #46 D1/D3: redacted Jev status (never echoes the endpoint, API key value or any environment value). */
    jevModelStatus(): { configured: boolean; mode: string; provider: string; apiKeyEnv: string; envConfigured: boolean; warning?: string } {
        const config = this.effectiveJevConfig()
        const mode = configuredJevMode(config)
        const provider = config.provider ?? 'neohorse'
        const apiKeyEnv = config.apiKeyEnv ?? ''
        const envConfigured = apiKeyEnv !== '' && typeof process.env[apiKeyEnv] === 'string' && process.env[apiKeyEnv]!.trim() !== ''
        const configured = mode !== 'off' && (config.endpoint ?? '').trim() !== '' && (config.model ?? '').trim() !== '' && apiKeyEnv.trim() !== ''
        const problem = jevConfigProblem(config)
        // Only warn when a Jev route is actually requested (enabled / a non-off mode / an endpoint is set); an inherited
        // empty config stays quiet ("off") instead of claiming the Jev bypass is already active and degraded.
        const requested = config.enabled === true || mode !== 'off' || (config.endpoint ?? '') !== ''
        let warning: string | undefined
        if (problem !== undefined) warning = problem
        else if (requested && !envConfigured) {
            warning = apiKeyEnv.trim() === '' ? 'Jev 未配置 apiKeyEnv，旁路已停用并回退 Brain' : `缺少环境变量 ${apiKeyEnv}：Jev 旁路已停用并回退 Brain`
        }
        return { configured, mode, provider, apiKeyEnv, envConfigured, ...(warning === undefined ? {} : { warning }) }
    }

    /** #46 D3: whether the merged Jev config + live `process.env[apiKeyEnv]` currently yield a usable transport. */
    private jevDynamicAvailable(): boolean {
        try {
            const config = this.effectiveJevConfig()
            if (jevConfigProblem(config) !== undefined) return false
            if (configuredJevMode(config) === 'off') return false
            if ((config.endpoint ?? '').trim() === '' || (config.model ?? '').trim() === '') return false
            const env = config.apiKeyEnv ?? ''
            if (env.trim() === '') return false
            const value = process.env[env]
            return typeof value === 'string' && value.trim() !== ''
        } catch { return false }
    }

    /** #46 D2: resolve one role's effective model with precedence SQLite override > deployment YAML > DSH default. */
    resolveEffectiveModel(role: EffectiveRoleName): EffectiveModelRoute | undefined {
        let settings: ReturnType<Store['settings']> | undefined
        try { settings = this.store.settings?.() } catch { settings = undefined }
        const sqlite = (value: RoleModel | null | undefined): RoleModel | undefined =>
            value === null || value === undefined ? undefined : value
        const configured: { value: RoleModel; source: ModelSource } | undefined =
            role === 'brain'
                ? (sqlite(settings?.models.brain) !== undefined ? { value: sqlite(settings?.models.brain)!, source: 'sqlite' }
                    : this.machine.brainModel !== undefined ? { value: this.machine.brainModel, source: 'yaml' } : undefined)
                : role === 'dialogue'
                    ? (sqlite(settings?.models.dialogue) !== undefined ? { value: sqlite(settings?.models.dialogue)!, source: 'sqlite' }
                        : this.machine.dialogueModel !== undefined ? { value: this.machine.dialogueModel, source: 'yaml' } : undefined)
                    : role === 'worker'
                        ? (sqlite(settings?.executor.model) !== undefined ? { value: sqlite(settings?.executor.model)!, source: 'sqlite' } : undefined)
                        : (sqlite(settings?.eval.model) !== undefined ? { value: sqlite(settings?.eval.model)!, source: 'sqlite' } : undefined)
        if (configured !== undefined) {
            const value = configured.value
            return { source: configured.source, provider: value.provider, model: value.model,
                ...(value.reasoningEffort === undefined ? {} : { reasoningEffort: value.reasoningEffort }) }
        }
        try {
            const route = hostDefaultModelRoute(this.ctx)
            return { source: 'dsh-default', provider: route.provider, model: route.model,
                ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }) }
        } catch { return undefined }
    }

    /** #46 D2: all four roles' effective model routes plus the read-only DSH global default (never mutated). */
    effectiveModelsView(): {
        brain: EffectiveModelRoute | undefined; dialogue: EffectiveModelRoute | undefined; worker: EffectiveModelRoute | undefined;
        eval: EffectiveModelRoute | undefined; dshDefault: { provider: string; model: string; reasoningEffort?: string } | undefined
    } {
        let dshDefault: { provider: string; model: string; reasoningEffort?: string } | undefined
        try {
            const route = hostDefaultModelRoute(this.ctx)
            dshDefault = { provider: route.provider, model: route.model,
                ...(route.reasoningEffort === undefined ? {} : { reasoningEffort: route.reasoningEffort }) }
        } catch { dshDefault = undefined }
        return {
            brain: this.resolveEffectiveModel('brain'), dialogue: this.resolveEffectiveModel('dialogue'),
            worker: this.resolveEffectiveModel('worker'), eval: this.resolveEffectiveModel('eval'), dshDefault,
        }
    }

    /** #46 D3: the model signature (provider/model/reasoningEffort) the Brain/Dialogue role currently resolves to. */
    private modelSignature(role: 'brain' | 'dialogue'): string {
        const route = this.resolveEffectiveModel(role)
        return route === undefined ? '' : JSON.stringify([route.provider, route.model, route.reasoningEffort ?? ''])
    }

    /** #46 D3: a changed Brain/Dialogue model signature rotates the logical session's generation (first observation only records it). */
    private rotateRoleModelIfChanged(logicalSessionId: string, role: 'brain' | 'dialogue', store: 'brain' | 'dialogue'): boolean {
        const signature = this.modelSignature(role)
        if (signature === '') return false
        const key = `${ROLE_MODEL_SIGNATURE_PREFIX}${role}:${logicalSessionId}`
        let previous = this.roleModelSignatures.get(key)
        if (previous === undefined) {
            try { previous = this.store.get<string>(key) } catch { previous = undefined }
        }
        if (previous === undefined) {
            this.roleModelSignatures.set(key, signature)
            try { this.store.set(key, signature) } catch { /* signature memo is advisory */ }
            return false
        }
        if (previous === signature) return false
        this.roleModelSignatures.set(key, signature)
        try { this.store.set(key, signature) } catch { /* signature memo is advisory */ }
        this.bumpRoleGeneration(logicalSessionId, `${store} model changed`)
        return true
    }

    /** #48 D9: install the host-only QQ private file transport (probe + send file) once the bridge is present. */
    setQqFileCapabilityTransport(transport: QqFileCapabilityTransport): void { this.qqFileTransport = transport }

    /** #48 D9: redacted view of the QQ private file capability record stored under `KV.channel.capability('qq')`. */
    qqFileCapabilityStatus(): { enabled: boolean; verifiedModes: readonly string[]; maxInlineBytes?: number; maxFileBytes?: number; verifiedAt?: string } {
        const record = this.store.get(KV.channel.capability('qq'))
        if (record === undefined || record.file_enabled !== true) return { enabled: false, verifiedModes: [] }
        return {
            enabled: true, verifiedModes: [...record.staging_modes],
            ...(record.verified_max_file_bytes === undefined ? {} : { maxFileBytes: record.verified_max_file_bytes }),
            // #48 D9: the outward `maxInlineBytes` is the raw decoded limit, not the base64 wire size.
            ...(record.verified_max_inline_bytes !== undefined ? { maxInlineBytes: record.verified_max_inline_bytes }
                : record.verified_max_wire_bytes === undefined ? {} : { maxInlineBytes: record.verified_max_wire_bytes }),
            ...(record.verified_at === undefined ? {} : { verifiedAt: record.verified_at }),
        }
    }

    /**
     * #48 D9: host-only capability probe. Probes the bridge's `probeRouterFileCapability` seam through the composition
     * root, validates it, and on success writes the verified `ChannelCapabilitiesV1` evidence record to
     * `KV.channel.capability('qq')`; stays default-off when the bridge is absent or the probe fails.
     */
    async probeQqFileCapability(): Promise<{ ok: boolean; enabled: boolean; connected: boolean; routerOnly: boolean; modes: readonly string[];
        maxInlineBytes?: number; maxFileBytes?: number; implementation?: string; code?: string }> {
        const transport = this.qqFileTransport
        if (transport === undefined) return { ok: false, enabled: false, connected: false, routerOnly: false, modes: [], code: 'BRIDGE_PROBE_UNAVAILABLE' }
        let result: QqFileCapabilityProbeResult
        try { result = await transport.probe() } catch { return { ok: false, enabled: false, connected: false, routerOnly: false, modes: [], code: 'BRIDGE_PROBE_FAILED' } }
        const usableModes = result.modes.filter(mode => mode === 'inline_base64' || mode === 'local_path')
        if (!result.ok || !result.connected || !result.routerOnly || usableModes.length === 0) {
            return { ok: false, enabled: false, connected: result.connected, routerOnly: result.routerOnly, modes: usableModes,
                ...(result.maxInlineBytes === undefined ? {} : { maxInlineBytes: result.maxInlineBytes }),
                ...(result.maxFileBytes === undefined ? {} : { maxFileBytes: result.maxFileBytes }),
                ...(result.implementation === '' ? {} : { implementation: result.implementation }),
                code: result.code ?? 'FILE_CAPABILITY_NOT_AVAILABLE' }
        }
        const record = {
            schema_version: 1 as const,
            adapter_instance_id: 'qq',
            implementation: result.implementation || 'qq-bridge',
            backend_version: 'probe',
            target_digest: digestOf(`qq:private:owner:${this.managementOwnerId()}`),
            text_enabled: true,
            file_enabled: true,
            staging_modes: usableModes as ('local_path' | 'shared_path' | 'inline_base64')[],
            // #48 D9: the bridge reports the raw decoded inline limit; the Outbox gate compares base64 wire bytes, so the
            // record binds BOTH the raw limit (for the redacted status view) and its wire expansion.
            ...(result.maxInlineBytes === undefined ? {} : {
                verified_max_wire_bytes: inlineBase64WireBytes(result.maxInlineBytes),
                verified_max_inline_bytes: result.maxInlineBytes,
            }),
            ...(result.maxFileBytes === undefined ? {} : { verified_max_file_bytes: result.maxFileBytes }),
            allowed_mime: ['.md', '.zip'],
            evidence_refs: ['host-capability-probe'],
            verified_at: new Date().toISOString(),
            config_revision: 1,
        }
        this.store.set(KV.channel.capability('qq'), record)
        return { ok: true, enabled: true, connected: true, routerOnly: true, modes: usableModes,
            ...(result.maxInlineBytes === undefined ? {} : { maxInlineBytes: result.maxInlineBytes }),
            ...(result.maxFileBytes === undefined ? {} : { maxFileBytes: result.maxFileBytes }),
            implementation: result.implementation || 'qq-bridge' }
    }

    /** #48 D9: enable (via probe) or disable (revoke the capability record) the QQ private file upload capability. */
    async setQqFileCapabilityEnabled(enabled: boolean): Promise<{ ok: boolean; enabled: boolean; modes?: readonly string[]; code?: string }> {
        if (enabled) {
            const probed = await this.probeQqFileCapability()
            return probed.ok ? { ok: true, enabled: true, modes: probed.modes } : { ok: false, enabled: false, code: probed.code ?? 'FILE_CAPABILITY_NOT_AVAILABLE' }
        }
        const existing = this.store.get(KV.channel.capability('qq'))
        if (existing !== undefined) {
            const revoked = { ...existing, file_enabled: false, evidence_refs: [...existing.evidence_refs, 'host-capability-disabled'] }
            this.store.set(KV.channel.capability('qq'), revoked)
        }
        return { ok: true, enabled: false }
    }

    /** #48 D10: whether the QQ file capability is enabled and verified (gate for issuing a file-approval card). */
    private qqFileCapabilityEnabled(): boolean {
        const record = this.store.get(KV.channel.capability('qq'))
        if (record === undefined || record.file_enabled !== true) return false
        const modes = record.staging_modes
        return modes.includes('inline_base64') || modes.includes('local_path')
    }

/**
 * R4 §9/§11: the shadow observation path is unchanged for OFF/SHADOW routing; BYPASS classifies only at dispatch.
 * The adapter still enforces one attempt, deadline and closed response validation.
 */
    observeJev(input: { text: string; scope: string }): void {
        if (this.jevMode() !== 'shadow') return
        // #46 D3: the dynamic transport reads the merged config per call; when it is currently unavailable (missing key
        // env, invalid endpoint) the port is OFF (fail-closed) and no request is made.
        if (this.jevDynamicEnabled && this.jevDynamicAvailable() === false) return
        const adapter = this.jevAdapter
        if (adapter === undefined || !adapter.enabled) return
        const safe = jevSafeInput(input.text)
        if (safe.length === 0) return
        this.jevRequestCount++
        const fields = jevRequestFields(`jev-${randomUUID()}`, 'route', safe)
        void adapter.classify(fields, this.stopped.signal).then((outcome: { ok: boolean; code?: string; audit?: JevAudit }) => {
            this.lastJevOutcome = outcome.ok ? 'ok' : (outcome.code ?? 'JEV_UNKNOWN')
            // Every real request/result lands one bounded audit record; input, credentials and raw provider data stay out.
            if (outcome.audit !== undefined) this.jevAuditLog().record(outcome.audit)
        }).catch((error: unknown) => {
            this.lastJevOutcome = 'JEV_TRANSPORT_ERROR'
            void error
            this.jevAuditLog().record({
                request_id: fields.request_id, kind: fields.kind, question_revision: this.jevOptions?.questionRevision ?? 'jev-q-v1',
                input_sha256: fields.input_sha256, started_at: new Date().toISOString(), elapsed_ms: 0,
                outcome: 'JEV_TRANSPORT_ERROR', attempts: 1, shadow: true,
            })
        })
    }

    private async jevChatBypassEligible(trigger: Trigger, decision: Decision): Promise<boolean> {
        if (this.jevMode() !== 'bypass' || decision.needsClarification === true || !jevBypassTriggerSafe(trigger)) return false
        if (this.jevDynamicEnabled && this.jevDynamicAvailable() === false) return false
        const adapter = this.jevAdapter
        const channel = trigger.channel
        if (adapter === undefined || !adapter.enabled || channel === undefined) return false
        // Conservatively close the shortcut for every live ticket on this exact conversation; this includes any pending
        // clarification state and prevents follow-up/task context from being misclassified as a fresh chat.
        const activeTicket = this.store.tickets.active().some(ticket => ticket.channels.some(item =>
            item.source === channel.source && item.thread === channel.thread
            && item.address.kind === channel.address.kind && item.address.conversation_id === channel.address.conversation_id))
        if (activeTicket) return false
        const safe = jevSafeInput(trigger.text)
        if (safe.length === 0) return false
        this.jevRequestCount++
        const fields = jevRequestFields(`jev-${randomUUID()}`, 'route', safe)
        const startedAt = Date.now()
        let outcome: Awaited<ReturnType<typeof adapter.classify>>
        try {
            outcome = await adapter.classify(fields, this.stopped.signal)
        } catch {
            this.lastJevOutcome = 'JEV_TRANSPORT_ERROR'
            this.jevAuditLog().record({
                request_id: fields.request_id, kind: fields.kind, question_revision: this.jevOptions?.questionRevision ?? 'jev-q-v1',
                input_sha256: fields.input_sha256, started_at: new Date(startedAt).toISOString(),
                elapsed_ms: Math.max(0, Date.now() - startedAt), outcome: 'JEV_TRANSPORT_ERROR', attempts: 1, shadow: false,
            })
            return false
        }
        this.lastJevOutcome = outcome.ok ? 'ok' : outcome.code
        if (outcome.audit !== undefined) this.jevAuditLog().record(outcome.audit)
        if (!outcome.ok || this.jevMode() !== 'bypass') return false
        if (outcome.response.signal.kind !== 'route' || outcome.response.signal.intent !== 'chat') return false
        const configuredMinimum = this.effectiveJevConfig().bypassMinConfidence
        const minimum = typeof configuredMinimum === 'number' && Number.isFinite(configuredMinimum)
            && configuredMinimum >= 0 && configuredMinimum <= 1 ? configuredMinimum : 0.85
        return typeof outcome.response.signal.confidence === 'number' && outcome.response.signal.confidence >= minimum
    }

    private dispatchBrainWithJevBypass(trigger: Trigger, decision: Decision): void {
        let dispatched = false
        const dispatch = (bypass: boolean): void => {
            if (dispatched) return
            dispatched = true
            try {
                if (bypass) {
                    if (!this.enqueueDialogue(trigger, false, undefined, true)) this.enqueueBrain(trigger, true)
                } else this.enqueueBrain(trigger, true)
            } catch (error) {
                this.traceRouter('after-receive-failure', { triggerId: trigger.id, action: decision.action, error: String(error) })
                this.ctx.logger.warn('dsh-superagent: afterReceive dispatch failed: %s', String(error))
            }
        }
        void this.jevChatBypassEligible(trigger, decision).then(dispatch).catch((error: unknown) => {
            this.traceRouter('jev-bypass-fallback', { triggerId: trigger.id, code: 'JEV_TRANSPORT_ERROR' })
            void error
            dispatch(false)
        })
    }

    /** Admission scope of a conversation: group and private never share a barrier. */
    private roleScope(trigger: Trigger): string {
        const kind = trigger.channel?.address?.kind === 'private' ? 'private' : 'group'
        return `qq:${kind}:${trigger.channel?.thread ?? trigger.threads[0]?.id ?? 'unknown'}`
    }
    private budget(id: string): RoleBudget {
        let budget = this.roleBudgets.get(id)
        if (budget === undefined) {
            budget = { dispatches: 0, startedAt: Date.now(), argsDigest: '', epoch: 1, auxDispatches: 0,
                auxToolDispatches: new Map(), auxEnabled: false }
            this.roleBudgets.set(id, budget)
        }
        return budget
    }
    /** The ticket behind a `task:<ticketId>` logical session id, for the task rounds' live budget and epoch facts (R3 §3.1). */
    private taskTicketOf(logicalSessionId: string): Ticket | undefined {
        return logicalSessionId.startsWith('task:') ? this.store.tickets.get(logicalSessionId.slice('task:'.length)) : undefined
    }
    /**
     * Atomically reserves one dispatch. A role turn's budget is the in-memory per-turn ledger; a `task:` round's budget is
     * the ticket's durable task budget, reserved in the Engine's own transaction (R3 §3.1): two dispatches competing for
     * the last direct slot let exactly one through.
     */
    /**
     * The dispatch allowance of one ticket's direct round. The QQ Router's short tasks keep the R3 contract (2); a
     * deterministic environment-report round gets two extra slots because its read tools reach only the ledger, the model
     * may spend a slot inspecting the trigger, and the report must still be possible. Tool time stays bounded for both.
     */
    private directDispatchLimit(ticket: Ticket): number {
        return this.store.triggers.get(ticket.origin.triggerId)?.source === MYFISH_TEST_DIRECTORY
            ? DIRECT_MAX_DISPATCHES + 2 : DIRECT_MAX_DISPATCHES
    }
    private reserveDispatch(id: string, toolName = ''): boolean | string {
        const ticket = this.taskTicketOf(id)
        if (ticket !== undefined) {
            const current = runningAssignment(ticket) ?? latestAssignment(ticket)
            if (current === undefined) return 'TASK_ASSIGNMENT_MISSING'
            const source = this.store.triggers.get(ticket.origin.triggerId)?.source
            const maxDispatches = this.directDispatchLimit(ticket)
            const used = ticket.taskBudget?.dispatches ?? 0
            // A direct QQ round must retain one real call for its final report. A second context read is refused at the guard
            // (and durably traced) rather than consuming the last slot and leaving the accepted ticket permanently reportless.
            // The deterministic environment source keeps its separately tested bounded/report-first protocol and dispatch limit.
            if (source !== MYFISH_TEST_DIRECTORY && toolName !== 'orchestrator_report' && used >= maxDispatches - 1) {
                return 'TASK_REPORT_SLOT_RESERVED'
            }
            try {
                this.engine.reserveTaskDispatch({ ticketId: ticket.id, assignmentId: current.id, ownerEpoch: ticket.assignments.length },
                    maxDispatches, DIRECT_MAX_TOOL_MS)
                return true
            } catch (error) {
                const code = error instanceof Error ? error.message : ''
                return code === 'DISPATCH_BUDGET_EXCEEDED' || code === 'TIME_BUDGET_EXCEEDED' ? code : 'TASK_DISPATCH_REFUSED'
            }
        }
        const budget = this.budget(id)
        // D4/D5: auxiliary tools (read_ticket_report and T07's memory tools) have their own per-turn cap; their
        // reservations never consume the slots the still-undecided triggers need for `brain_decide`.
        if (BRAIN_AUX_TOOLS.includes(toolName)) {
            const job = this.brainJobs.get(id)
            if (id.startsWith('dialogue:') || id.startsWith('task:') || job === undefined || job.callback !== undefined) {
                return 'BRAIN_AUX_NOT_ALLOWED'
            }
            // T07/D5: the audience-gated profile is re-checked at reservation time, so a group turn can never write or
            // delete memory even if a stale/forged call reaches this path (belt and suspenders over the tool profile).
            const audience = this.brainAudienceOfJob(job)
            if (!this.brainAuxToolsFor(audience).includes(toolName)) {
                return BRAIN_MEMORY_WRITE_TOOLS.includes(toolName) ? 'MEMORY_WRITE_NOT_ALLOWED'
                    : BRAIN_STICKER_WRITE_TOOLS.includes(toolName) ? 'STICKER_WRITE_NOT_ALLOWED'
                        : 'BRAIN_AUX_NOT_ALLOWED'
            }
            if (budget.auxDispatches >= BRAIN_AUX_MAX_DISPATCHES) return 'BRAIN_AUX_DISPATCH_LIMIT'
            const toolCap = BRAIN_AUX_PER_TOOL_MAX[toolName]
            if (toolCap !== undefined && (budget.auxToolDispatches.get(toolName) ?? 0) >= toolCap) return 'BRAIN_AUX_TOOL_LIMIT'
            const unresolved = job.triggers.filter(trigger => !job.decisionResults.has(trigger.id)).length
            if (budget.dispatches + 1 + unresolved > this.brainDispatchLimit(id)) return 'BRAIN_DECIDE_SLOT_RESERVED'
            budget.auxDispatches += 1
            budget.auxToolDispatches.set(toolName, (budget.auxToolDispatches.get(toolName) ?? 0) + 1)
            budget.dispatches += 1
            return true
        }
        if (budget.dispatches >= this.brainDispatchLimit(id)) return false
        budget.dispatches += 1
        return true
    }
    /**
     * D4/D5: the audience-gated auxiliary tool list of one Brain decision turn. It is the single extension point for
     * T07's OpenViking tools (owner private: four memory tools; group: read-only pair). The role profile and its
     * scope-local registration both derive from here, so a tool can never be exposed without its audience gate.
     */
    private brainAuxToolsFor(audience: 'group' | 'private' | 'task'): readonly string[] {
        if (audience === 'task') return []
        if (audience === 'group') return ['read_ticket_report', ...BRAIN_MEMORY_READ_TOOLS, ...BRAIN_STICKER_READ_TOOLS]
        return BRAIN_AUX_TOOLS
    }
    /** T07/D5: the trusted audience of one Brain job (a callback turn falls back to its callback channel). */
    private brainAudienceOfJob(job: BrainJob): 'private' | 'group' {
        const channel = job.callback?.channel ?? job.trigger.channel
        return channel?.address?.kind === 'private' ? 'private' : 'group'
    }
    /** D5 (#60): the tools this scope registers itself for one Brain turn profile. */
    private scopeLocalTools(input: { role: 'brain' | 'dialogue' | 'worker'; purpose?: string; taskRef?: string; turn?: 'decision' | 'progress'; audience: 'group' | 'private' | 'task' }): readonly string[] {
        if (input.role === 'dialogue') return this.dialogueConfig().toolLoopEnabled ? [...DIALOGUE_TOOLS] : []
        if (input.role !== 'brain') return []
        if (input.purpose === 'task-execution') return [...TASK_TOOLS]
        // Callback turns see only the progress tool; auxiliary tools are never registered/visible there (the scope-local
        // declaration keeps the legacy decision name for the profile installer, whose guard still narrows to progress).
        if (input.turn === 'progress') return ['brain_decide', 'brain_progress_notify']
        return ['brain_decide', 'brain_progress_notify', ...this.brainAuxToolsFor(input.audience)]
    }
    /**
     * The tool profile of one role session (R3 §3.1): the profile consumes the session's trusted purpose, not just the
     * role — a Brain decision turn sees only `brain_decide`, a direct execution round sees only the executor's controlled
     * task surface, and Dialogue's tool loop sees exactly its three scope-local expression tools. No profile ever widens
     * what the caller was admitted to.
     */
    private roleProfile(input: { role: 'brain' | 'dialogue' | 'worker'; purpose?: string; taskRef?: string; turn?: 'decision' | 'progress'; audience: 'group' | 'private' | 'task' }): ToolProfile | undefined {
        if (input.role === 'worker') return undefined
        if (input.role === 'dialogue') {
            // D9: the one-click fallback exposes no expression tools at all; the empty profile is the Session-level gate.
            const names = this.dialogueConfig().toolLoopEnabled ? [...DIALOGUE_TOOLS] : []
            return computeProfile({ router_required: names, principal_grant: names, role_allowed: names, ticket_mandate: names, current_state: names })
        }
        if (input.purpose === 'task-execution') {
            const names = [...TASK_TOOLS]
            return computeProfile({ router_required: names, principal_grant: names, role_allowed: names, ticket_mandate: names, current_state: names })
        }
        const names = input.turn === 'progress' ? ['brain_progress_notify']
            : ['brain_decide', ...this.brainAuxToolsFor(input.audience)]
        return computeProfile({ router_required: names, principal_grant: names, role_allowed: names, ticket_mandate: names, current_state: names })
    }
    private roleSnapshot(input: { role: 'brain' | 'dialogue' | 'worker'; audience: 'group' | 'private' | 'task'; at: string }): RoleSnapshot {
        const core = this.coreSource?.()
        // R4D-03: the ctx boundary validates the runtime object's CONTRACT shape — a TS cast is never a validation, and an
        // unknown/mismatched service fails closed exactly like a missing one.
        if (core === undefined || !validateMyFishCoreShape(core)) throw new Error('ROLE_SNAPSHOT_SOURCE_MISSING')
        if (input.role === 'worker') throw new Error('ROLE_SNAPSHOT_NOT_FOR_WORKER')
        const snapshot = (core as RoleSnapshotSource).snapshot({
            role: input.role, audience: input.audience, at: input.at,
            basePromptOverride: this.prompts.myFishOverride(this.prompts.current().config, input.role),
        })
        const expectedAudience = input.audience === 'group' ? 'group' : input.audience === 'private' ? 'owner_private' : 'task_private'
        if (snapshot.audience !== expectedAudience) throw new Error('ROLE_SNAPSHOT_AUDIENCE_MISMATCH')
        if (input.role === 'dialogue' && snapshot.sections.some(section => section.id === 'expression-samples')
            && !Array.isArray(snapshot.expressionSamples)) throw new Error('ROLE_SNAPSHOT_SOURCE_MISSING')
        const hasPersonaSection = snapshot.sections.some((section) => section.id === 'persona-behavior')
        const personaSources = snapshot.personaSources
        if (personaSources === undefined ? hasPersonaSection : hasPersonaSection !== (personaSources.length > 0)) throw new Error('ROLE_SNAPSHOT_SOURCE_MISSING')
        if (personaSources !== undefined) {
            const seen = new Set<string>()
            for (const source of personaSources) {
                const ref = source?.ref
                if (typeof source?.owner !== 'string' || source.owner === '' || !Number.isSafeInteger(source.policy_epoch) || source.policy_epoch < 0
                    || typeof ref?.id !== 'string' || ref.id === '' || typeof ref.revision !== 'string' || ref.revision === ''
                    || !Number.isSafeInteger(ref.generation) || ref.generation < 0 || ref.audience !== 'owner_private'
                    || typeof ref.purpose !== 'string' || ref.purpose === '' || seen.has(ref.id)) throw new Error('ROLE_SNAPSHOT_SOURCE_MISSING')
                seen.add(ref.id)
            }
        }
        return {
            revision: snapshot.revision, personaRevision: snapshot.personaRevision, diaryRevision: snapshot.diaryRevision,
            moodRevision: snapshot.moodRevision, sections: snapshot.sections,
            // R4: the diary projection reaches only the Dialogue role (Worker never loads it); mood stays null in P0.
            moodAsOf: snapshot.moodAsOf,
            diary: input.role === 'dialogue' ? snapshot.diary : [],
            expressionSamples: input.role === 'dialogue' ? snapshot.expressionSamples ?? [] : [],
            personaSources: snapshot.personaSources ?? [],
        }
    }
    /** Registers the Brain's controlled decision tool inside its role scope, before the profile's guard is installed. */
    private decorateRole(agentCtx: unknown, input: RoleOpenInput): void {
        if (input.role === 'dialogue') {
            // D9: with the tool loop disabled the legacy path must not register the three expression tools at all.
            if (this.dialogueConfig().toolLoopEnabled) this.decorateDialogue(agentCtx, input)
            return
        }
        if (input.role !== 'brain') return
        // R3 §3.1: a direct execution round gets the executor's controlled task surface bound to the ticket's trusted ref —
        // never brain_decide, and never any tool outside the task profile (no shell, no interpreter, no network).
        if (input.purpose === 'task-execution') { this.decorateTaskExecution(agentCtx, input); return }
        const ctx = agentCtx as { tools: { register(options: unknown): unknown } }
        const session = input.logicalSessionId
        const register = (name: string, description: string, schema: z.ZodType, execute: (args: never, exec: ToolRunContext) => unknown): void => {
            ctx.tools.register({
                name, description, parameters: z.toJSONSchema(schema),
                output: { schema: { type: 'object', additionalProperties: true }, render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }] },
                execute: async (args: unknown, exec: ToolRunContext) => execute(schema.parse(args) as never, exec)
            }) as never
        }
        register('brain_decide',
            'Record the routing decision for the trigger in your prompt. kind=accept creates the authorized ticket; with create_project=true (owner private chat only) it also silently creates one managed workspace under projectsRoot; delivery_mode=chat (default) is a conversational answer with the full artifact sealed silently in the console, while delivery_mode=file is only for an explicit request for a report, exported document or sent file; kind=attach adds it to an existing ticket; kind=stop stops that ticket; kind=ignore records why no work is needed; kind=request_project asks the deployer to approve creating a new local project; kind=deliver_artifact (owner private chat only, with ticket_id) instantly requests the one-time file-send approval for a ticket whose artifact is already sealed, with no new Worker round; kind=workspace_update updates one progress card / archives / auto-restores it; kind=request_trash_workspace proposes moving one managed workspace to the recoverable trash (the owner must confirm in a second message).',
            z.object({
                trigger_id: z.string().min(1),
                kind: z.enum(['accept', 'attach', 'stop', 'ignore', 'request_project', 'workspace_update', 'request_trash_workspace', 'deliver_artifact']),
                title: z.string().max(200).optional(),
                scope: z.string().max(500).optional(),
                worktree_name: z.string().max(64).optional(),
                project: ProjectNameSchema.optional().describe('Registered local project/workspace name in local mode; never a path.'),
                workspace_title: z.string().max(48).optional().describe('Chinese display title for a silently created managed workspace.'),
                create_project: z.boolean().optional().describe('With kind=accept: create one managed workspace silently, then dispatch into it. Only a real owner-private message may use this.'),
                delivery_mode: z.enum(['chat', 'file']).optional().describe('With kind=accept: chat (default) replies conversationally and seals the full artifact silently; file only when the owner explicitly asked for a report, export or file.'),
                workspace_update: WorkspaceUpdateSchema.optional().describe('Optional progress-card patch applied by the same decision/callback; never a physical delete.'),
                note: z.string().max(400).optional(),
                ticket_id: z.string().optional(),
                reason: z.string().max(500).optional(),
                decision_basis: z.string().max(400).optional(),
                include_memory_summary: z.boolean().optional(),
                tool_bundles: z.array(z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/)).max(16).optional()
                    .describe('Optional capability bundle ids selected for an accepted ticket.'),
            }).strict(),
            (args, exec) => {
                const result = this.brainDecide(session, args)
                if (this.brainJobs.get(session)?.decided === true) exec.concludeTurn()
                return result
            }) as never
        register('brain_progress_notify',
            'Report one trusted Worker callback progress event to the user (notify) or keep it silent (silent). Only call this in a Worker callback turn, once with that exact event_id.',
            z.object({
                event_id: z.string().min(1),
                action: z.enum(['notify', 'silent']),
                summary: z.string().max(300).optional(),
                next_action: z.string().max(200).optional(),
                workspace_update: WorkspaceUpdateSchema.optional().describe('Optional progress-card patch applied with this callback (zero extra LLM turns).'),
            }).strict(),
            (args, exec) => {
                const result = this.brainProgressNotify(session, args)
                const job = this.brainJobs.get(session)
                if (job?.callback?.consumed === true && this.store.get(KV.router.brainNotify(job.callback.eventId)) !== undefined) exec.concludeTurn()
                return result
            }) as never
        // D4 (#59): the read-only sealed-report reader is a decision-turn auxiliary tool only. It is registered here
        // like the other Brain tools, while the per-turn profile (and its guard) exposes it ONLY on a non-task-execution
        // decision turn; callback/progress turns (turn === 'progress') never see it in their profile and are refused.
        register('read_ticket_report',
            'Read one bounded, sanitized page of a completed ticket\'s sealed report (same audience only). Read-only and optional: it never decides the trigger and never ends the turn; use it to check an earlier result before deciding. Answer only from the returned fields.',
            z.object({
                ticket_id: z.string().min(1).describe('The completed ticket id returned earlier to this same audience.'),
                offset: z.number().int().min(0).optional().describe('Character offset into the sealed report text (default 0).'),
                max_chars: z.number().int().min(1).max(4000).optional().describe('Maximum characters to return (default and hard cap 4000).'),
            }).strict(),
            (args) => this.readTicketReport(session, args as { ticket_id: string; offset?: number; max_chars?: number })) as never
        // T07 (#60): the controlled OpenViking memory tools. Every one is an optional auxiliary helper (never calls
        // exec.concludeTurn()); the per-turn profile, the runtime gate below and the reservation ledger all enforce
        // the audience split (owner private: four tools; group: read-only search/read) and the write/delete owner gate.
        register('memory_search',
            "Search this chat's long-term OpenViking memory for relevant facts. Read-only and optional: call it before brain_decide; it never decides the trigger and never ends the turn. Answer only from the returned fields. Owner private chat searches the owner's memory; group chat searches only this group's memory.",
            z.object({
                query: z.string().min(1).describe('Search query (up to 500 characters).'),
                limit: z.number().int().min(1).max(20).optional().describe('Maximum results to return (1-20, default 8).'),
            }).strict(),
            (args) => this.memorySearch(session, args as { query: string; limit?: number })) as never
        register('memory_read',
            "Read one bounded, sanitized memory file from this chat's OpenViking memory scope. Read-only and optional: it never decides the trigger and never ends the turn. Use the exact viking:// memory URI returned by memory_search.",
            z.object({
                uri: z.string().min(1).describe("Exact viking:// memory file URI within this chat's memory scope."),
                max_chars: z.number().int().min(1).max(4000).optional().describe('Maximum characters to return (default and hard cap 4000).'),
            }).strict(),
            (args) => this.memoryRead(session, args as { uri: string; max_chars?: number })) as never
        register('memory_remember',
            'Store one durable long-term OpenViking memory fact (owner private chat only, real owner message only). Use this instead of dispatching a Worker to write a file when the owner asks to remember something. Optional: it never decides the trigger and never ends the turn.',
            z.object({
                content: z.string().min(1).describe('One concrete fact to remember (at most 2000 characters).'),
                category_hint: z.string().max(64).optional().describe('Optional category hint (at most 64 characters).'),
            }).strict(),
            (args) => this.memoryRemember(session, args as { content: string; category_hint?: string })) as never
        register('memory_forget',
            "Delete one exact memory file from the owner's OpenViking memory (owner private chat only, real owner message only). Resolve the exact single-file URI with memory_search/memory_read first; directories, roots, wildcards and paths outside the owner memory root are refused. Optional: it never decides the trigger and never ends the turn.",
            z.object({
                uri: z.string().min(1).describe('Exact single viking:// memory file URI to delete.'),
            }).strict(),
            (args) => this.memoryForget(session, args as { uri: string })) as never
        // T05 (#99): controlled sticker library management. `sticker_list` is read-only for both audiences; every write
        // tool is owner-private only (profile, reservation and runtime gates all re-check the audience). No tool ever
        // returns a filename or filesystem path.
        register('sticker_list',
            'List the chat sticker library: tag names with image counts, plus compact sticker entries (id, tags) optionally filtered by tag. Read-only, available in owner private and group chats; never call this to decide the trigger.',
            z.object({
                tag: z.string().max(64).optional().describe('Optional tag filter (exact tag name).'),
                limit: z.number().int().min(1).max(50).optional().describe('Maximum sticker entries to return (1-50, default 20).'),
            }).strict(),
            (args) => this.stickerList(session, args as { tag?: string; limit?: number })) as never
        register('sticker_ingest_current_image',
            'Owner private chat only: store an ordinary image/screenshot from this turn into the chat sticker library (the user explicitly asked to save it). Never use for group chats or without an explicit owner request.',
            z.object({
                attachment_index: z.number().int().min(0).max(3).optional().describe('0-based index among this turn\'s ordinary image attachments (default 0).'),
                tags: z.array(z.string().max(64)).max(3).optional().describe('Optional explicit tags (1-3); omitted means auto-tag.'),
            }).strict(),
            (args) => this.stickerIngestCurrentImage(session, args as { attachment_index?: number; tags?: string[] })) as never
        register('sticker_ingest_url',
            'Owner private chat only: save candidate HTTPS image URLs (for example search results) into the sticker library. Every URL goes through SSRF-safe download and multimodal quality review; rejected candidates are reported by reason code only.',
            z.object({
                urls: z.array(z.string().max(2048)).min(1).max(6).describe('1-6 candidate HTTPS image URLs.'),
                tag: z.string().max(64).optional().describe('Optional target tag the images are searched for.'),
                tags: z.array(z.string().max(64)).max(3).optional().describe('Optional extra tag hints.'),
            }).strict(),
            (args) => this.stickerIngestUrl(session, args as { urls: string[]; tag?: string; tags?: string[] })) as never
        register('sticker_update_tags',
            'Owner private chat only: replace all tags on one stored sticker. Resolve the sticker id with sticker_list first.',
            z.object({
                sticker_id: z.string().min(1).max(128).describe('Sticker id returned by sticker_list.'),
                tags: z.array(z.string().max(64)).min(1).max(3).describe('Replacement tags (1-3).'),
            }).strict(),
            (args) => this.stickerUpdateTags(session, args as { sticker_id: string; tags: string[] })) as never
        register('sticker_delete',
            'Owner private chat only: delete one stored sticker from the chat sticker library. Resolve the sticker id with sticker_list first.',
            z.object({
                sticker_id: z.string().min(1).max(128).describe('Sticker id returned by sticker_list.'),
            }).strict(),
            (args) => this.stickerDelete(session, args as { sticker_id: string })) as never
    }
    /**
     * T05/D1–D5: register the Dialogue role's three scope-local expression tools. The execute closures resolve the
     * CURRENT turn state by logical session id, so a reused physical Session can never read a previous turn's counters.
     */
    private decorateDialogue(agentCtx: unknown, input: RoleOpenInput): void {
        const ctx = agentCtx as { tools: { register(options: unknown): unknown } }
        const session = input.logicalSessionId
        const register = (name: string, description: string, schema: z.ZodType,
            execute: (args: never, exec: ToolRunContext) => unknown): void => {
            ctx.tools.register({
                name, description, parameters: z.toJSONSchema(schema),
                output: { schema: { type: 'object', additionalProperties: true }, render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }] },
                execute: async (args: unknown, exec: ToolRunContext) => execute(schema.parse(args) as never, exec)
            }) as never
        }
        register('send_bubble',
            'Send one natural short chat bubble to the user. Call this once per bubble; parallel calls in one step are allowed up to the turn limit. The first bubble is sent immediately; later bubbles wait a natural typing pause.',
            z.object({
                text: z.string().trim().min(1).max(2000).describe('One short natural sentence for this bubble.'),
            }).strict(),
            (args, exec) => this.dialogueSendBubble(session, args, exec)) as never
        register('send_sticker',
            'Send one chat sticker from the library by tag. Use only tags from the provided available-sticker-tag list. At most one sticker per turn; combine with send_bubble or send it alone before finish_turn({mode:"done"}).',
            z.object({
                tag: z.string().trim().min(1).max(64).describe('One available sticker tag name.'),
            }).strict(),
            (args, exec) => this.dialogueSendSticker(session, args, exec)) as never
        register('react_emoji',
            'React to the message that triggered this turn with one semantic emoji. The target message is bound by the host; never supply a message id or a raw emoji id. At most once per turn. Combine with send_bubble, or with finish_turn({mode:"silent"}) for an emoji-only reply.',
            z.object({
                emoji: z.enum(['thumbs_up', 'haha', 'heart', 'ok', 'cry', 'surprised', 'clap', 'salute', 'sweat', 'thinking'])
                    .describe('Verified semantic reaction name.'),
            }).strict(),
            (args, exec) => this.dialogueReactEmoji(session, args, exec)) as never
        register('finish_turn',
            'Finish this Dialogue turn immediately. mode=done keeps everything already sent; mode=silent means no more text (for an emoji-only reply). Task-notice turns must use done and may never finish silently.',
            z.object({ mode: z.enum(['done', 'silent']) }).strict(),
            (args, exec) => this.dialogueFinishTurn(session, args, exec)) as never
    }
    /**
     * Binds the executor's tools of ONE direct execution round to the ticket's current trusted ExecutionRef (R3 §3.1).
     * Every tool call re-validates the ref against the live ledger (the Engine's `requireCurrent`), so after a handoff or
     * an end the old round can neither report nor read this ticket's resources.
     */
    private decorateTaskExecution(agentCtx: unknown, input: RoleOpenInput): void {
        if (input.taskRef === undefined) throw new Error('TASK_EXECUTION_WITHOUT_TASK_REF')
        const ticket = this.store.tickets.get(input.taskRef)
        if (ticket === undefined) throw new Error('TASK_EXECUTION_TICKET_MISSING')
        const assignment = runningAssignment(ticket) ?? latestAssignment(ticket)
        if (assignment === undefined || assignment.mode !== 'direct' || assignment.state === 'ended') {
            throw new Error('TASK_EXECUTION_NEEDS_DIRECT_OWNER')
        }
        const ctx = agentCtx as { tools: { register(options: unknown): unknown } }
        const ref = { ticketId: ticket.id, assignmentId: assignment.id, ownerEpoch: ticket.assignments.length }
        for (const tool of executorTools(this.toolHost, ticket, ref)) {
            ctx.tools.register({
                name: tool.name, description: tool.description, parameters: z.toJSONSchema(tool.schema),
                output: { schema: { type: 'object', additionalProperties: true }, render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }] },
                execute: async (args: unknown) => {
                    // R3 §3.1: the measured execution time of every real dispatch — including refused and aborted ones — is
                    // recorded against the ticket's durable direct budget; a stale owner's measurement is dropped, not charged
                    // to the new owner.
                    const started = Date.now()
                    try {
                        this.traceTaskExecution(ticket.id, assignment.id, 'tool-started', {
                            tool: tool.name,
                            dispatches: this.store.tickets.get(ticket.id)?.taskBudget?.dispatches ?? 0
                        })
                        const parsed = tool.schema.parse(args) as never
                        // A7: this round is the CURRENT owner — a previous owner's unresolved binding refuses the matching call
                        // (tool name AND argument digest) before any dispatch; the binding's own owner may still verify its own.
                        const bound = this.inheritedUnresolvedBindings(ticket.id).find(item => item.tool === tool.name && item.argsDigest === digestOf(parsed))
                        if (bound !== undefined) {
                            throw new Error(`UNRESOLVED_EFFECT_BOUND: owner #${bound.ownerEpoch} reported this exact ${tool.name} call unresolved; verify it instead of redoing it`)
                        }
                        const result = await tool.execute(parsed, this.lifetime)
                        this.traceTaskExecution(ticket.id, assignment.id, 'tool-succeeded', { tool: tool.name, duration_ms: Date.now() - started })
                        return result
                    } catch (error) {
                        this.traceTaskExecution(ticket.id, assignment.id, 'tool-failed', { tool: tool.name, code: taskErrorCode(error), duration_ms: Date.now() - started })
                        throw error
                    } finally {
                        try { this.engine.recordTaskDispatch(ref, Date.now() - started) }
                        catch { this.traceTaskExecution(ticket.id, assignment.id, 'dispatch-time-not-recorded', { tool: tool.name }) }
                    }
                }
            }) as never
        }
    }
    private canHandOffChatOnly(job: BrainJob): boolean {
        const trigger = job.trigger
        const channel = trigger.channel
        const meta = trigger.meta
        if (trigger.source !== QQ_SOURCE || trigger.human !== true || trigger.addressed !== 'direct') return false
        if (!isPlainObject(meta) || meta.event_key !== trigger.id) return false
        if (meta.control === true || meta.approval !== undefined
            || meta.injected !== false || meta.replayed !== false
            || (typeof meta.reply_to === 'string' && meta.reply_to !== '')) return false
        const route = meta.route
        if (!isPlainObject(route) || route.mode !== 'none') return false
        if (channel === undefined || channel.source !== QQ_SOURCE || channel.address.kind !== 'private') return false
        if (trigger.actor.source !== QQ_SOURCE || !isBoundedIdentity(trigger.actor.id, 128)) return false
        if (channel.thread !== trigger.actor.id || channel.address.conversation_id !== trigger.actor.id) return false
        if (trigger.threads.length !== 1 || trigger.threads[0]?.source !== QQ_SOURCE || trigger.threads[0]?.id !== channel.thread) return false
        if (trigger.privateChannel !== undefined) return false
        if (job.control || job.controlTarget !== undefined || job.attachTarget !== undefined || job.suppressDialogue === true) return false
        if (job.scope !== this.roleScope(trigger)) return false
        if (!this.sources.scope({ source: trigger.source, meta }).listened) return false
        const disposition = this.store.triggers.disposition(trigger.id)
        if (disposition === undefined || disposition.filtered !== undefined) return false
        const receive = this.store.channelReceive.get(trigger.id)
        if (receive === undefined || receive.event_key !== trigger.id || receive.trigger_id !== trigger.id) return false
        if (!isPlainObject(receive.audience) || receive.audience.kind !== 'owner_private') return false
        if (!isPlainObject(meta.audience) || meta.audience.kind !== 'owner_private') return false
        const stored = this.store.triggers.get(trigger.id)
        if (stored === undefined || stored.id !== trigger.id || stored.source !== QQ_SOURCE
            || stored.human !== true || stored.addressed !== 'direct') return false
        if (stored.actor.source !== QQ_SOURCE || stored.actor.id !== trigger.actor.id) return false
        const storedChannel = stored.channel
        if (storedChannel === undefined || storedChannel.source !== QQ_SOURCE || storedChannel.address.kind !== 'private'
            || storedChannel.thread !== trigger.actor.id || storedChannel.address.conversation_id !== trigger.actor.id) return false
        let policy: ChannelPolicy | undefined
        try { policy = this.channelPolicySource?.() } catch { return false }
        if (policy === undefined || !this.channelPolicyHealthy || this.policyFenced
            || !policy.owner_ids.includes(trigger.actor.id)) return false
        if (this.paused()) return false
        this.assertSourcesCurrent(job.logicalSessionId, job.generation)
        this.admission.assert(job.scope)
        return true
    }
    /** Executes one Brain decision bound to any trigger in the active batch. */
    private brainDecide(session: string, args: {
        trigger_id: string; kind: 'accept' | 'attach' | 'stop' | 'ignore' | 'request_project' | 'workspace_update' | 'request_trash_workspace' | 'deliver_artifact'
        title?: string; scope?: string; worktree_name?: string; project?: string; note?: string; ticket_id?: string; reason?: string
        decision_basis?: string; include_memory_summary?: boolean; tool_bundles?: string[]
        create_project?: boolean; workspace_title?: string; delivery_mode?: 'chat' | 'file'; workspace_update?: WorkspaceUpdateInput
    }): Record<string, unknown> {
        const job = this.brainJobs.get(session)
        if (job === undefined) throw new Error('BRAIN_JOB_MISSING')
        if (this.sessionGeneration(job.logicalSessionId) !== job.generation) throw new Error('ROLE_GENERATION_REVOKED')
        const trigger = job.triggers.find(item => item.id === args.trigger_id)
        if (trigger === undefined) return { refused: 'TRIGGER_NOT_IN_ACTIVE_BATCH' }
        if (job.decisionResults.has(trigger.id)) return { refused: 'This trigger was already decided in this turn' }
        const activeJob: BrainJob = {
            ...job, trigger, control: trigger.meta?.control === true,
            ...(job.controlTargets?.has(trigger.id) ? { controlTarget: job.controlTargets.get(trigger.id)! } : {}),
            ...(job.attachTargets?.has(trigger.id) ? { attachTarget: job.attachTargets.get(trigger.id)! } : {}),
        }
        if (args.kind === 'request_project') {
            const result = this.requestProjectApproval(activeJob, args)
            if (result.decision === 'request_project') {
                job.decisionResults.set(trigger.id, { trigger, kind: 'request_project', decisionBasis: args.decision_basis,
                    includeMemorySummary: args.include_memory_summary === true })
                job.decisionKind = 'request_project'
                job.decided = job.triggers.every(item => job.decisionResults.has(item.id))
                this.removePendingTrigger(job.logicalSessionId, trigger.id)
            }
            return result
        }
        if (args.kind === 'workspace_update') return this.workspaceUpdateDecision(job, trigger, args)
        if (args.kind === 'request_trash_workspace') return this.requestTrashWorkspaceDecision(job, activeJob, args)
        if (args.kind === 'deliver_artifact') return this.deliverArtifactDecision(job, activeJob, trigger, args)
        if (args.kind !== 'accept' && args.create_project === true) return { refused: 'create_project needs kind=accept' }

        let createdWorkspace = false
        if (args.kind === 'accept' && args.create_project === true) {
            // D8: silent one-step creation is strictly owner-private real-person traffic. Group chats, non-owners and
            // replayed/injected frames can never create a directory; the T05 module re-checks the same gate.
            if (!this.canCreateProject(activeJob)) return { refused: 'NOT_OWNER_PRIVATE' }
            const created = createManagedWorkspaceSilent({
                store: this.store, settings: this.settings, tickets: this.store.tickets,
                managementOwnerId: () => this.managementOwnerId(),
            }, {
                ...(args.project === undefined ? {} : { project: args.project }),
                ...(args.workspace_title === undefined ? {} : { workspace_title: args.workspace_title }),
                ...(args.title === undefined ? {} : { title: args.title }),
                ...(args.workspace_update === undefined ? {} : { workspace_update: args.workspace_update }),
                ...(args.scope === undefined ? {} : { goal: args.scope.slice(0, 120) }),
                now: new Date().toISOString(),
                trigger,
                ownerPrivate: true,
            })
            if (!created.ok) return { refused: created.code }
            createdWorkspace = true
            args = { ...args, project: created.record.slug, title: args.title ?? args.workspace_title ?? created.record.title }
        }

        activeJob.decisionBasis = args.decision_basis
        activeJob.includeMemorySummary = args.include_memory_summary === true
        job.includeMemorySummary ||= args.include_memory_summary === true
        let decision = ''
        let ticketId: string | undefined
        let reason = ''
        let effectiveKind: 'accept' | 'attach' | 'stop' | 'ignore' = args.kind as 'accept' | 'attach' | 'stop' | 'ignore'
        let adjustedReason: string | undefined
        if (args.kind === 'accept' || args.kind === 'ignore') {
            const adjusted = adjustBrainDecision({
                kind: args.kind, text: trigger.text,
                group: trigger.channel?.address?.kind === 'group', hasPrivateChannel: trigger.privateChannel !== undefined,
            })
            effectiveKind = adjusted.kind
            adjustedReason = adjusted.reason
            if (adjusted.suppressDialogue === true) activeJob.suppressDialogue = true
        }
        if (effectiveKind === 'accept') {
            try {
                // D3 (#58): persist the delivery mode (chat default) and carry it to the Worker as a bounded routing note.
                const deliveryMode = args.delivery_mode ?? 'chat'
                const deliverySuffix = `delivery_mode=${deliveryMode}`
                const baseNote = (args.note ?? '').trim()
                const acceptNote = baseNote === ''
                    ? deliverySuffix
                    : `${baseNote.slice(0, Math.max(0, 400 - deliverySuffix.length - 1))} ${deliverySuffix}`.slice(0, 400)
                const decided = this.engine.decide(trigger.id, {
                    kind: 'accept', title: args.title ?? trigger.text.slice(0, 60),
                    scope: args.scope ?? args.title ?? trigger.text.slice(0, 120), reason: { code: 'explicitRouted' },
                    executionMode: this.setup.deployment.mode === 'local' ? 'delegated' : 'direct',
                    deliveryMode,
                    ...(args.worktree_name ? { name: args.worktree_name } : {}), ...(args.project ? { project: args.project } : {}), note: acceptNote,
                    ...(args.tool_bundles === undefined ? {} : { tool_bundles: args.tool_bundles }),
                } as never)
                decision = decided.kind; ticketId = decided.ticketId; reason = reasonText(decided.reason)
            } catch (error) {
                if (error instanceof UserError && (error.code === 'localProjectMissing'
                    || error.code === 'localProjectUnknown' || error.code === 'localProjectUnavailable')) this.enqueueBrainLocalProjectNotice(activeJob, error.code)
                throw error
            }
        } else if (args.kind === 'attach') {
            if (!args.ticket_id) return { refused: 'attach needs ticket_id' }
            if (activeJob.attachTarget === undefined || args.ticket_id !== activeJob.attachTarget) {
                return { refused: 'Attach needs exactly one live ticket on this conversation; reply to its message instead' }
            }
            const ticket = this.engine.attach(args.ticket_id, trigger.id, args.note)
            decision = 'attach'; ticketId = ticket.id; reason = 'Attached to the ticket'
        } else if (args.kind === 'stop') {
            if (!activeJob.control) return { refused: 'A stop needs an explicit stop command from the person, not an ordinary message' }
            if (activeJob.controlTarget === undefined) return { refused: 'Stop needs a specific ticket; reply to its message or write in its private conversation' }
            const decided = this.engine.decide(trigger.id, { kind: 'stop', ticketId: activeJob.controlTarget, reason: { code: 'humanStop' } })
            decision = decided.kind; ticketId = decided.ticketId; reason = reasonText(decided.reason)
        } else {
            try {
                const decided = this.engine.decide(trigger.id, { kind: 'ignore', reason: adjustedReason ?? args.reason ?? 'No work needed' })
                decision = decided.kind; reason = reasonText(decided.reason)
            } catch (error) {
                if (!(error instanceof UserError) || error.code !== 'notAdmissible' || error.values.reason !== 'not_a_member'
                    || !this.canHandOffChatOnly(activeJob)) throw error
                this.traceRouter('brain-chat-only-ignore', { logicalSessionId: job.logicalSessionId, triggerId: trigger.id })
                activeJob.chatOnlyHandoff = true
                decision = 'ignore'; reason = 'Ordinary chat; hand to Dialogue'
            }
        }
        job.decisionResults.set(trigger.id, {
            trigger, kind: effectiveKind, ...(ticketId === undefined ? {} : { ticketId }),
            ...(args.decision_basis === undefined ? {} : { decisionBasis: args.decision_basis }),
            includeMemorySummary: args.include_memory_summary === true,
            ...(activeJob.chatOnlyHandoff === true ? { chatOnlyHandoff: true } : {}),
            ...(activeJob.suppressDialogue === true ? { suppressDialogue: true } : {}),
        })
        job.decided = job.triggers.every(item => job.decisionResults.has(item.id))
        job.decisionKind = effectiveKind
        if (ticketId !== undefined) job.ticketId = ticketId
        this.removePendingTrigger(job.logicalSessionId, trigger.id)
        if (ticketId !== undefined && trigger.human === true && (effectiveKind === 'accept' || effectiveKind === 'attach')) {
            // #79 T04/D4: the accepted/attached person's own words belong to the same-audience Dialogue history,
            // independently of a <10s fast task (no ack turn) and of Dialogue generation rotation.
            const ticket = this.store.tickets.get(ticketId)
            const channel = trigger.channel
            if (ticket !== undefined && channel !== undefined && this.sameAudienceTicketReply(trigger, ticket, channel)) {
                this.recordRoleHistory(`dialogue:${channel.address.kind}:${channel.thread}`, {
                    id: trigger.id, at: trigger.at, kind: 'user', text: trigger.text,
                })
            }
        }
        if (ticketId !== undefined) {
            const consumer = `ticket:${ticketId}`
            try { this.rememberSourceConsumer(trigger.id, consumer) } catch (error) {
                this.ctx.logger.warn('dsh-superagent: origin consumer persist failed for %s: %s', trigger.id, String(error))
            }
            this.sourceDependencies.bind(consumer, {
                id: trigger.id, revision: trigger.meta.event_key === undefined ? 'qq' : String(trigger.meta.event_key),
                generation: 1, audience: trigger.channel?.address?.kind === 'private' ? 'private' : 'group', purpose: 'origin',
            })
            // D10: a silent-created workspace or an accept-time workspace_update writes the initial/updated progress
            // card in the same decision, with the new ticket appended to recentTicketIds (never an extra LLM turn).
            if (args.project !== undefined && (createdWorkspace || args.workspace_update !== undefined)) {
                const existing = this.store.get(KV.workspaces.record(args.project))
                const audience = this.workspaceAudienceOf(trigger)
                const kind = existing === undefined ? this.unrecordedWorkspaceKind(args.project) : undefined
                const visible = existing === undefined
                    ? audience !== undefined && kind !== undefined
                        && (kind !== 'external' || audience.audience === 'owner_private')
                    : existing.status !== 'trashed' && audience !== undefined && this.workspaceVisibleTo(existing, trigger)
                // A group/non-owner turn must never mutate a private card it happened to name; every new card
                // inherits the trigger's own audience/group id instead of defaulting to owner_private.
                if ((createdWorkspace || visible) && audience !== undefined) {
                    try {
                        upsertWorkspaceLedger(this.store, args.project, args.workspace_update ?? {}, {
                            owner: this.managementOwnerId(), now: new Date().toISOString(), ticketId,
                            audience: audience.audience,
                            ...(audience.groupId === undefined ? {} : { groupId: audience.groupId }),
                            ...(kind === undefined ? {} : { kind }),
                        })
                    } catch (error) { this.traceRouter('workspace-ledger-write-failed', { triggerId: trigger.id, error: String(error) }) }
                } else {
                    this.traceRouter('workspace-ledger-update-denied', { triggerId: trigger.id, slug: args.project })
                }
            }
        }
        return { decision, ticket: ticketId ?? null, reason }
    }

    /**
     * D3 (#58): the owner-private real-message gate of the zero-Worker `deliver_artifact` action. Independent of the
     * deployment mode and projects root: only a real, non-injected owner message in the owner's own QQ private
     * conversation may ask for an already sealed artifact to be sent.
     */
    private canDeliverArtifact(job: BrainJob): boolean {
        if (job.callback !== undefined || job.control || job.attachTarget !== undefined) return false
        if (this.processingPaused) return false
        const owner = this.managementOwnerId()
        const trigger = job.trigger
        const channel = trigger.channel
        if (owner === '' || trigger.source !== QQ_SOURCE || trigger.human !== true) return false
        if (trigger.actor.source !== QQ_SOURCE || trigger.actor.id !== owner) return false
        if (channel === undefined || channel.source !== QQ_SOURCE || channel.address.kind !== 'private') return false
        if (channel.thread !== trigger.actor.id || channel.address.conversation_id !== trigger.actor.id) return false
        if (trigger.meta?.injected === true || trigger.meta?.replayed === true) return false
        return true
    }
    /**
     * D4 (#59): the audience logical session a ticket's result belongs to. A group-origin task's verified private task
     * channel wins over its origin channel, exactly like `wakeBrainForEvent` / `enqueueResultDelivery`.
     */
    private ticketAudienceChannel(ticket: Ticket): { channel: ChannelRef; audience: 'private' | 'group'; logical: string } | undefined {
        const origin = this.store.triggers.get(ticket.origin.triggerId)
        const channel = ticket.taskChannel ?? origin?.channel
        if (channel === undefined) return undefined
        const audience: 'private' | 'group' = channel.address.kind === 'private' ? 'private' : 'group'
        return { channel, audience, logical: `brain:${audience}:${channel.thread}` }
    }
    /** D3 (#58): the latest published-ready manifest WITH a sealed package record for one ticket. */
    private latestReadySealedArtifact(ticketId: string): { manifestId: string; manifestRevision: number; filename: string; bytes: number; packageSha256: string } | undefined {
        const ticket = this.store.tickets.get(ticketId)
        // D8: a status_only ledger placeholder is never a sendable sealed artifact.
        if (ticket !== undefined && latestReport(ticket)?.document?.kind === 'status_only') return undefined
        const ready: { manifestId: string; manifestRevision: number; createdAt: string; filename: string; bytes: number; packageSha256: string }[] = []
        for (const name of this.store.keys(KV.artifacts.manifest.prefix)) {
            const manifest = this.store.get(KV.artifacts.manifest(name.slice(KV.artifacts.manifest.prefix.length)))
            if (manifest === undefined || manifest.ticket_id !== ticketId) continue
            if (manifest.origin.kind === 'ledger_status') continue
            if (this.store.get(KV.artifacts.publication(manifest.manifest_id))?.state !== 'ready') continue
            const pkg = this.store.get(KV.artifacts.package(manifest.manifest_id))
            if (pkg === undefined) continue
            ready.push({
                manifestId: manifest.manifest_id, manifestRevision: manifest.manifest_revision, createdAt: manifest.created_at ?? '',
                filename: pkg.filename, bytes: pkg.bytes, packageSha256: pkg.sha256,
            })
        }
        ready.sort((a, b) => b.manifestRevision - a.manifestRevision || b.createdAt.localeCompare(a.createdAt))
        const latest = ready[0]
        if (latest === undefined) return undefined
        return { manifestId: latest.manifestId, manifestRevision: latest.manifestRevision,
            filename: latest.filename, bytes: latest.bytes, packageSha256: latest.packageSha256 }
    }
    /**
     * D3 (#58): `brain_decide(kind=deliver_artifact)` — zero Worker, zero new assignment/Session. It validates the
     * owner-private real message, same-audience ticket ownership and an already sealed ready manifest/package, then
     * reuses the one-shot file approval path (or the gated guidance when QQ file upload is off) and lets Dialogue
     * confirm briefly. Refusals are bounded codes; private content is never returned to a group or non-owner turn.
     */
    private deliverArtifactDecision(job: BrainJob, view: BrainJob, trigger: Trigger, args: {
        ticket_id?: string; decision_basis?: string; include_memory_summary?: boolean
    }): Record<string, unknown> {
        if (!this.canDeliverArtifact(view)) return { refused: 'NOT_OWNER_PRIVATE' }
        const ticketId = (args.ticket_id ?? '').trim()
        if (ticketId === '') return { refused: 'deliver_artifact needs ticket_id' }
        const ticket = this.store.tickets.get(ticketId)
        if (ticket === undefined) return { refused: 'TICKET_NOT_FOUND' }
        const target = this.ticketAudienceChannel(ticket)
        if (target === undefined || target.channel.address.kind !== 'private') return { refused: 'NOT_OWNER_PRIVATE' }
        if (target.logical !== job.logicalSessionId || target.channel.thread !== trigger.actor.id) return { refused: 'TICKET_NOT_IN_AUDIENCE' }
        const sealed = this.latestReadySealedArtifact(ticket.id)
        if (sealed === undefined) return { refused: 'NO_SEALED_ARTIFACT' }
        const origin = this.store.triggers.get(ticket.origin.triggerId)
        const assignment = runningAssignment(ticket) ?? latestAssignment(ticket)
        const report = latestReport(ticket)
        const deliveryText = resolveReportDeliveryText(report)
        const summary = this.recentSummaryText(report, deliveryText, 'private')
            || sanitizeResultDeliveryText(ticket.title, 300, { audience: 'private' })
        const fileCapabilityOn = this.qqFileCapabilityEnabled()
        if (fileCapabilityOn) {
            const intentId = key('artifact-delivery', this.artifactDeliveryKey(ticket, sealed.manifestRevision, sealed.packageSha256))
            const issued = this.requestArtifactFileApproval(ticket, target.channel, { ticketId: ticket.id, ...sealed }, intentId)
            if (!issued) return { refused: 'ARTIFACT_APPROVAL_NOT_ISSUED' }
            this.enqueueArtifactDeliverConfirmation(job, ticket, sealed)
            this.recordRecentTicketSummary(ticket, target.channel, 'file_approval_sent', { summary, filename: sealed.filename })
            this.traceRouter('deliver-artifact-approval', { ticketId: ticket.id, intentId, manifestId: sealed.manifestId })
        } else {
            const enqueued = this.enqueueGatedFileNotice(ticket, target.channel, origin, assignment, summary !== '' ? summary : deliveryText)
            if (!enqueued) return { refused: 'ARTIFACT_GATED_NOTICE_NOT_ISSUED' }
            this.recordRecentTicketSummary(ticket, target.channel, 'gated', { summary, filename: sealed.filename })
            this.traceRouter('deliver-artifact-gated', { ticketId: ticket.id, manifestId: sealed.manifestId })
        }
        job.decisionResults.set(trigger.id, {
            trigger, kind: 'deliver_artifact', ticketId: ticket.id,
            ...(args.decision_basis === undefined ? {} : { decisionBasis: args.decision_basis }),
            includeMemorySummary: args.include_memory_summary === true,
        })
        job.decided = job.triggers.every(item => job.decisionResults.has(item.id))
        job.decisionKind = 'deliver_artifact'
        this.removePendingTrigger(job.logicalSessionId, trigger.id)
        return { decision: 'deliver_artifact', ticket: ticket.id, file: sealed.filename,
            approval: fileCapabilityOn ? 'requested' : 'gated' }
    }
    /** D3 (#58): a short, closed Dialogue notice confirming a one-shot file-approval request (fixed redacted fallback). */
    private enqueueArtifactDeliverConfirmation(job: BrainJob, ticket: Ticket, info: { manifestId: string; manifestRevision: number; filename: string }): void {
        const channel = job.trigger.channel
        if (channel === undefined || channel.address.kind !== 'private') return
        const logical = `dialogue:private:${channel.thread}`
        const receiptId = key('artifact-deliver', ticket.id, info.manifestId, String(info.manifestRevision))
        const safeFilename = sanitizeResultDeliveryText(info.filename, 120, { audience: 'private' })
        const payload = { kind: 'artifact_delivery_confirmation', ticket_id: ticket.id, file: safeFilename }
        const prompt = 'Express this file-delivery confirmation as one short natural sentence in the language of the original message. '
            + 'Tell the owner that a one-time file-send confirmation was issued in this private chat and that the file is sent only after approval. '
            + 'Do not add paths, results, numbers, commands or internal details.\n' + JSON.stringify(payload)
        const fallbackText = '文件发送确认已发起，请在私聊中按提示批准后接收。'
        const dialogueJob: DialogueJob = {
            trigger: job.trigger, logicalSessionId: logical, scope: job.scope, audience: 'private',
            generation: this.sessionGeneration(logical), prompt, receiptId, kind: 'notice', channel, fallbackText,
        }
        const registered = this.enqueueImmediateDialogueJob(dialogueJob, {
            kind: 'dialogue-notice', refusedTrace: 'artifact-deliver-confirmation-queue-refused',
        })
        if (!registered) return
        this.traceRouter('artifact-deliver-confirmation', { logicalSessionId: logical, ticketId: ticket.id })
    }
    /**
     * D4 (#59): bounded, read-only sealed-report reader for a Brain decision turn. It enforces same-audience ownership
     * from the ticket's trusted delivery channel, reads through `readSealedReportText` (≤4,000 characters, no host
     * paths), sanitizes the returned text with the audience-aware result rules and never calls `concludeTurn()`.
     */
    private readTicketReport(session: string, args: { ticket_id: string; offset?: number; max_chars?: number }): Record<string, unknown> {
        const job = this.brainJobs.get(session)
        if (job === undefined) return { ok: false, refused: 'BRAIN_JOB_MISSING', code: 'BRAIN_JOB_MISSING' }
        if (job.callback !== undefined) return { ok: false, refused: 'READ_TICKET_REPORT_NOT_DECISION', code: 'READ_TICKET_REPORT_NOT_DECISION' }
        const ticket = this.store.tickets.get(args.ticket_id)
        if (ticket === undefined) return { ok: false, refused: 'TICKET_NOT_FOUND', code: 'TICKET_NOT_FOUND' }
        const target = this.ticketAudienceChannel(ticket)
        if (target === undefined) return { ok: false, refused: 'TICKET_CHANNEL_UNKNOWN', code: 'TICKET_CHANNEL_UNKNOWN' }
        if (target.logical !== job.logicalSessionId) return { ok: false, refused: 'TICKET_NOT_IN_AUDIENCE', code: 'TICKET_NOT_IN_AUDIENCE' }
        if (ticket.ended === undefined) return { ok: false, refused: 'TICKET_NOT_COMPLETED', code: 'TICKET_NOT_COMPLETED', ticket_id: ticket.id }
        if (latestReport(ticket)?.document?.kind === 'status_only') {
            return { ok: false, refused: 'NO_SEALED_REPORT', code: 'NO_SEALED_REPORT', ticket_id: ticket.id }
        }
        const maxChars = typeof args.max_chars === 'number' ? Math.max(1, Math.min(4000, Math.trunc(args.max_chars))) : 4000
        const offset = typeof args.offset === 'number' ? Math.max(0, Math.trunc(args.offset)) : 0
        const result = readSealedReportText(this.store, this.machine.stateDir, ticket.id, { offset, maxChars })
        if (!result.ok) return { ok: false, code: result.code ?? 'ARTIFACT_READ_FAILED', ticket_id: ticket.id }
        const text = sanitizeResultDeliveryText(result.text ?? '', maxChars, { audience: target.audience })
        return {
            ok: true, ticket_id: ticket.id, text,
            totalChars: result.totalChars ?? 0, truncated: result.truncated === true,
            ...(result.filename === undefined ? {} : { filename: sanitizeResultDeliveryText(result.filename, 200, { audience: target.audience }) }),
            ...(result.entries === undefined ? {} : { entries: result.entries.map(entry => sanitizeResultDeliveryText(entry, 200, { audience: target.audience })) }),
            offset, maxChars,
        }
    }
    /**
     * T07/D5: the shared gate of every Brain memory tool. It resolves the live Brain job/turn, re-checks the
     * audience-gated profile, resolves the current DSH Agent Session id (the memory plugin maps that id to its
     * recorded scope) and checks the optional plugin port. Every failure is a bounded code, never a throw.
     */
    private memoryToolGate(session: string, toolName: string): {
        ok: true; job: BrainJob; audience: 'private' | 'group'; dshSessionId: string; port: OpenVikingMemoryPort
    } | { ok: false; code: string } {
        const job = this.brainJobs.get(session)
        if (job === undefined) return { ok: false, code: 'BRAIN_JOB_MISSING' }
        if (job.callback !== undefined) return { ok: false, code: 'MEMORY_NOT_DECISION_TURN' }
        const audience = this.brainAudienceOfJob(job)
        if (!this.brainAuxToolsFor(audience).includes(toolName)) return { ok: false, code: 'MEMORY_WRITE_NOT_ALLOWED' }
        const port = this.openVikingMemoryControl()
        if (port === undefined) return { ok: false, code: 'MEMORY_UNAVAILABLE' }
        const dshSessionId = this.roleSessions.agentSessionIdOf(session)
        if (dshSessionId === undefined || dshSessionId === '') return { ok: false, code: 'MEMORY_SESSION_UNAVAILABLE' }
        return { ok: true, job, audience, dshSessionId, port }
    }
    /**
     * T07/D5: only a genuine owner-private QQ human message may write or delete long-term memory. Callback turns,
     * control/approval/management commands, injected/replayed frames, group chats, non-owners and mismatched private
     * channels are all refused (a mixed batch must contain only eligible triggers).
     */
    private canWriteOwnerMemory(job: BrainJob): boolean {
        if (job.callback !== undefined || job.control) return false
        if (this.brainAudienceOfJob(job) !== 'private') return false
        const owner = this.managementOwnerId()
        if (owner === '' || job.triggers.length === 0) return false
        const isOwnerPrivateHuman = (trigger: Trigger): boolean => {
            const channel = trigger.channel
            const meta = trigger.meta
            if (trigger.source !== QQ_SOURCE || trigger.human !== true) return false
            if (trigger.actor.source !== QQ_SOURCE || trigger.actor.id !== owner) return false
            if (channel === undefined || channel.source !== QQ_SOURCE || channel.address.kind !== 'private') return false
            if (channel.thread !== trigger.actor.id || channel.address.conversation_id !== trigger.actor.id) return false
            if (meta?.injected === true || meta?.replayed === true || meta?.control === true) return false
            if (meta?.approval !== undefined || meta?.management === true || meta?.command !== undefined) return false
            return true
        }
        return job.triggers.every(isOwnerPrivateHuman)
    }
    /** T07/D5: bounded, sanitized memory_search (owner private or group, audience-scoped by the plugin session). */
    private async memorySearch(session: string, args: { query: string; limit?: number }): Promise<Record<string, unknown>> {
        const gate = this.memoryToolGate(session, 'memory_search')
        if (!gate.ok) return { ok: false, code: gate.code }
        const query = typeof args.query === 'string' ? args.query.trim() : ''
        if (query === '') return { ok: false, code: 'INVALID_QUERY' }
        if (query.length > MEMORY_SEARCH_MAX_QUERY_CHARS) return { ok: false, code: 'QUERY_TOO_LONG' }
        const rawLimit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.trunc(args.limit) : MEMORY_SEARCH_DEFAULT_LIMIT
        const limit = Math.max(1, Math.min(MEMORY_SEARCH_MAX_LIMIT, rawLimit))
        const search = gate.port.searchMemories
        if (typeof search !== 'function') return { ok: false, code: 'MEMORY_TOOL_UNAVAILABLE' }
        let response: Awaited<ReturnType<NonNullable<OpenVikingMemoryPort['searchMemories']>>> | undefined
        try {
            response = await search.call(gate.port, { query, dshSessionId: gate.dshSessionId, limit })
        } catch {
            return { ok: false, code: 'SEARCH_FAILED' }
        }
        if (response === undefined || response.ok !== true) return { ok: false, code: memoryErrorCode(response?.code, 'SEARCH_FAILED') }
        const items: { uri: string; abstract?: string; score?: number }[] = []
        const rawItems: unknown[] = Array.isArray(response.items) ? response.items : []
        for (const rawItem of rawItems) {
            if (items.length >= limit) break
            if (typeof rawItem !== 'object' || rawItem === null) continue
            const candidate = rawItem as { uri?: unknown; abstract?: unknown; score?: unknown }
            const uri = candidate.uri
            if (!isMemoryUriShape(uri, false)) continue
            const entry: { uri: string; abstract?: string; score?: number } = { uri }
            if (typeof candidate.abstract === 'string') {
                const safeAbstract = sanitizeResultDeliveryText(candidate.abstract, MEMORY_SEARCH_ABSTRACT_MAX_CHARS, { audience: gate.audience })
                if (safeAbstract !== '') entry.abstract = safeAbstract
            }
            if (typeof candidate.score === 'number' && Number.isFinite(candidate.score)) entry.score = candidate.score
            items.push(entry)
        }
        return { ok: true, items }
    }
    /** T07/D5: bounded, sanitized memory_read with a hard 4000-character ceiling. */
    private async memoryRead(session: string, args: { uri: string; max_chars?: number }): Promise<Record<string, unknown>> {
        const gate = this.memoryToolGate(session, 'memory_read')
        if (!gate.ok) return { ok: false, code: gate.code }
        const uri = args.uri
        if (!isMemoryUriShape(uri, false)) return { ok: false, code: 'INVALID_URI' }
        const rawMax = typeof args.max_chars === 'number' && Number.isFinite(args.max_chars) ? Math.trunc(args.max_chars) : MEMORY_READ_DEFAULT_MAX_CHARS
        const maxChars = Math.max(1, Math.min(MEMORY_READ_MAX_CHARS, rawMax))
        const read = gate.port.readMemory
        if (typeof read !== 'function') return { ok: false, code: 'MEMORY_TOOL_UNAVAILABLE' }
        let response: Awaited<ReturnType<NonNullable<OpenVikingMemoryPort['readMemory']>>> | undefined
        try {
            response = await read.call(gate.port, { uri, dshSessionId: gate.dshSessionId, maxChars })
        } catch {
            return { ok: false, code: 'READ_FAILED' }
        }
        if (response === undefined || response.ok !== true) return { ok: false, code: memoryErrorCode(response?.code, 'READ_FAILED') }
        if (typeof response.content !== 'string') return { ok: false, code: 'READ_FAILED' }
        const rawContent = response.content
        const content = sanitizeResultDeliveryText(rawContent, maxChars, { audience: gate.audience })
        const truncated = response.truncated === true || rawContent.length > maxChars
        return { ok: true, uri, content, truncated, maxChars }
    }
    /** T07/D5: owner-private memory_remember. Sanitizes the fact, bounds the category hint and never throws. */
    private async memoryRemember(session: string, args: { content: string; category_hint?: string }): Promise<Record<string, unknown>> {
        const gate = this.memoryToolGate(session, 'memory_remember')
        if (!gate.ok) return { ok: false, status: 'failed', code: gate.code }
        if (!this.canWriteOwnerMemory(gate.job)) return { ok: false, status: 'failed', code: 'NOT_OWNER_PRIVATE' }
        const rawContent = typeof args.content === 'string' ? args.content : ''
        if (rawContent.trim() === '') return { ok: false, status: 'failed', code: 'INVALID_CONTENT' }
        if (rawContent.length > MEMORY_REMEMBER_MAX_CHARS) return { ok: false, status: 'failed', code: 'CONTENT_TOO_LONG' }
        const content = sanitizeResultDeliveryText(rawContent, MEMORY_REMEMBER_MAX_CHARS, { audience: 'private' })
        if (content.trim() === '') return { ok: false, status: 'failed', code: 'INVALID_CONTENT' }
        const rawHint = typeof args.category_hint === 'string' ? args.category_hint.trim() : ''
        const categoryHint = rawHint === '' ? undefined
            : sanitizeResultDeliveryText(rawHint, MEMORY_CATEGORY_HINT_MAX_CHARS, { audience: 'private' })
        const remember = gate.port.rememberFact
        if (typeof remember !== 'function') return { ok: false, status: 'failed', code: 'MEMORY_TOOL_UNAVAILABLE' }
        let response: Awaited<ReturnType<NonNullable<OpenVikingMemoryPort['rememberFact']>>> | undefined
        try {
            response = await remember.call(gate.port, {
                content, dshSessionId: gate.dshSessionId,
                ...(categoryHint === undefined || categoryHint === '' ? {} : { categoryHint }),
            })
        } catch {
            return { ok: false, status: 'failed', code: 'REMEMBER_FAILED' }
        }
        const rawStatus = response?.status
        const status = rawStatus === 'queued' || rawStatus === 'local_only' || rawStatus === 'failed' ? rawStatus : 'failed'
        const ok = status === 'queued' && response?.ok === true
        const rawCode = response?.code
        const code = rawCode === undefined || rawCode === '' ? undefined : memoryErrorCode(rawCode, 'REMEMBER_FAILED')
        return { ok, status, ...(code === undefined ? {} : { code }) }
    }
    /** T07/D5: owner-private single-leaf memory_forget (never directories, roots, wildcards or traversal). */
    private async memoryForget(session: string, args: { uri: string }): Promise<Record<string, unknown>> {
        const gate = this.memoryToolGate(session, 'memory_forget')
        if (!gate.ok) return { ok: false, code: gate.code }
        if (!this.canWriteOwnerMemory(gate.job)) return { ok: false, code: 'NOT_OWNER_PRIVATE' }
        const uri = args.uri
        if (!isMemoryUriShape(uri, true)) return { ok: false, code: 'INVALID_URI' }
        const forget = gate.port.forgetMemory
        if (typeof forget !== 'function') return { ok: false, code: 'MEMORY_TOOL_UNAVAILABLE' }
        let response: Awaited<ReturnType<NonNullable<OpenVikingMemoryPort['forgetMemory']>>> | undefined
        try {
            response = await forget.call(gate.port, { uri, dshSessionId: gate.dshSessionId })
        } catch {
            return { ok: false, code: 'DELETE_FAILED' }
        }
        if (response === undefined || response.ok !== true) return { ok: false, code: memoryErrorCode(response?.code, 'DELETE_FAILED') }
        return { ok: true, uri }
    }
    /**
     * T05 (#99): shared gate of the Brain sticker tools. Decision turns only; the audience-gated profile is re-checked
     * on every call so a group turn can never see or invoke a write/ingest tool. Writes additionally require the
     * strict owner-private human gate shared with the memory tools.
     */
    private stickerToolGate(session: string, toolName: string): { ok: true; job: BrainJob } | { ok: false; code: string } {
        const job = this.brainJobs.get(session)
        if (job === undefined) return { ok: false, code: 'BRAIN_JOB_MISSING' }
        if (job.callback !== undefined) return { ok: false, code: 'STICKER_NOT_DECISION_TURN' }
        if (!this.brainAuxToolsFor(this.brainAudienceOfJob(job)).includes(toolName)) return { ok: false, code: 'STICKER_WRITE_NOT_ALLOWED' }
        return { ok: true, job }
    }
    /** T05 (#99): compact tag counts and path-free sticker entries; read-only and available in group chats. */
    private stickerList(session: string, args: { tag?: string; limit?: number }): Record<string, unknown> {
        const gate = this.stickerToolGate(session, 'sticker_list')
        if (!gate.ok) return { ok: false, code: gate.code }
        try {
            const tags = this.stickerStore.listTagsWithCounts().map(summary => ({
                tag: summary.tag, count: summary.count, preset: summary.preset, fallback: summary.fallback,
            }))
            const tag = typeof args.tag === 'string' ? args.tag.trim() : ''
            const rawLimit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.trunc(args.limit) : 20
            const limit = Math.max(1, Math.min(50, rawLimit))
            const records = this.stickerStore.list(tag === '' ? {} : { tag })
            return { ok: true, tags, stickers: records.slice(0, limit).map(compactStickerRecord), total: records.length, limit }
        } catch { return { ok: false, code: 'STICKER_STORE_UNAVAILABLE' } }
    }
    /** T05 (#99): explicit owner request to store an ordinary current-turn image (never automatic, never in groups). */
    private async stickerIngestCurrentImage(session: string, args: { attachment_index?: number; tags?: string[] }): Promise<Record<string, unknown>> {
        const gate = this.stickerToolGate(session, 'sticker_ingest_current_image')
        if (!gate.ok) return { ok: false, code: gate.code }
        if (!this.canWriteOwnerMemory(gate.job)) return { ok: false, code: 'STICKER_WRITE_NOT_ALLOWED' }
        const images: ImageAttachmentRef[] = []
        for (const trigger of gate.job.triggers) {
            for (const image of controlledTriggerImages(trigger)) if (image.ordinary) images.push(image.ref)
        }
        const rawIndex = typeof args.attachment_index === 'number' && Number.isFinite(args.attachment_index) ? Math.trunc(args.attachment_index) : 0
        const ref = images[Math.max(0, Math.min(images.length - 1, rawIndex))]
        if (ref === undefined) return { ok: false, code: 'STICKER_CURRENT_IMAGE_UNAVAILABLE' }
        const attachments = this.ctx.get('attachments' as never) as
            | { readImage?: (ref: ImageAttachmentRef, signal?: AbortSignal) => Promise<{ data: Uint8Array }> } | undefined
        const readImage = attachments?.readImage
        if (typeof readImage !== 'function' || attachments === undefined) return { ok: false, code: 'STICKER_ATTACHMENT_UNAVAILABLE' }
        const read = await readImage.call(attachments, ref, this.lifetime).catch(() => null)
        if (read === null) return { ok: false, code: 'STICKER_ATTACHMENT_UNAVAILABLE' }
        const data = read.data
        const ingest = this.stickerIngest
        const tags = (args.tags ?? []).map(tag => tag.trim()).filter(tag => tag !== '')
        let result: Awaited<ReturnType<StickerIngestService['ingestFromPrivateChat']>> | undefined
        try {
            if (typeof ingest.ingestFromPrivateChat !== 'function') return { ok: false, code: 'STICKER_INGEST_UNAVAILABLE' }
            result = await ingest.ingestFromPrivateChat(tags.length > 0 ? { buffer: data, tags } : { buffer: data })
        } catch { return { ok: false, code: 'STICKER_INGEST_FAILED' } }
        if (result === undefined) return { ok: false, code: 'STICKER_INGEST_FAILED' }
        if (!result.ok) return { ok: false, code: 'STICKER_INGEST_REJECTED', reason: result.reason }
        return {
            ok: true, status: result.status, sticker: compactStickerRecord(result.record),
            tagsApplied: [...result.tagsApplied], fallbackUsed: result.fallbackUsed,
        }
    }
    /** T05 (#99): owner-requested web/source candidate URLs; SSRF download and multimodal quality review live in ingest. */
    private async stickerIngestUrl(session: string, args: { urls: string[]; tag?: string; tags?: string[] }): Promise<Record<string, unknown>> {
        const gate = this.stickerToolGate(session, 'sticker_ingest_url')
        if (!gate.ok) return { ok: false, code: gate.code }
        if (!this.canWriteOwnerMemory(gate.job)) return { ok: false, code: 'STICKER_WRITE_NOT_ALLOWED' }
        return await this.ingestStickerUrlCandidates(args)
    }
    /**
     * T05/D6 (#99): a Worker may ingest web-found sticker URLs only for a live ticket opened by a genuine owner-private
     * human message. Group-origin tickets (including group tasks with a verified private `taskChannel`) stay read-only.
     */
    private canIngestStickerUrl(ticket: Ticket): boolean {
        if (!liveTicket(ticket)) return false
        if (ticket.taskChannel !== undefined) return false
        const trigger = this.store.triggers.get(ticket.origin.triggerId)
        if (trigger === undefined || trigger.human !== true) return false
        if (trigger.channel?.address?.kind !== 'private') return false
        const owner = this.managementOwnerId()
        return owner !== '' && trigger.actor.id === owner
    }
    /** T05/D6 (#99): shared candidate ingestion behind the Brain decision tool and the Worker URL-ingest bridge. */
    private async ingestStickerUrlCandidates(args: { urls: string[]; tag?: string; tags?: string[] }): Promise<Record<string, unknown>> {
        const urls = args.urls.map(url => url.trim()).filter(url => url !== '').slice(0, 6)
        if (urls.length === 0) return { ok: false, code: 'STICKER_URL_REQUIRED' }
        const ingest = this.stickerIngest
        if (typeof ingest.ingestWebSearch !== 'function') return { ok: false, code: 'STICKER_INGEST_UNAVAILABLE' }
        const tag = typeof args.tag === 'string' && args.tag.trim() !== '' ? args.tag.trim() : undefined
        const suggestedTags = (args.tags ?? []).map(item => item.trim()).filter(item => item !== '')
        const candidates = urls.map(url => ({ url, ...(suggestedTags.length === 0 ? {} : { suggestedTags }) }))
        let result: Awaited<ReturnType<StickerIngestService['ingestWebSearch']>> | undefined
        try {
            result = await ingest.ingestWebSearch({ candidates, ...(tag === undefined ? {} : { tag }) })
        } catch { return { ok: false, code: 'STICKER_INGEST_FAILED' } }
        if (result === undefined) return { ok: false, code: 'STICKER_INGEST_FAILED' }
        return {
            ok: true,
            added: result.added.map(compactStickerRecord),
            attempts: result.attempts.map(attempt => ({
                status: attempt.status,
                ...(attempt.reason === undefined ? {} : { reason: attempt.reason }),
            })),
        }
    }
    /** T05/D6 (#99): Worker bridge; the owner-private check is repeated at call time (belt and suspenders). */
    private async ingestStickerUrlForWorker(input: { ticketId: string; execution: ExecutionRef; urls: string[]; tag?: string; tags?: string[] }): Promise<Record<string, unknown>> {
        try {
            const ticket = this.store.tickets.get(input.ticketId)
            if (ticket === undefined || !this.canIngestStickerUrl(ticket)) return { ok: false, code: 'STICKER_WRITE_NOT_ALLOWED' }
            return await this.ingestStickerUrlCandidates({
                urls: input.urls,
                ...(input.tag === undefined ? {} : { tag: input.tag }),
                ...(input.tags === undefined ? {} : { tags: input.tags }),
            })
        } catch {
            return { ok: false, code: 'STICKER_INGEST_FAILED' }
        }
    }
    /** T05 (#99): owner-private tag replacement for one stored sticker. */
    private stickerUpdateTags(session: string, args: { sticker_id: string; tags: string[] }): Record<string, unknown> {
        const gate = this.stickerToolGate(session, 'sticker_update_tags')
        if (!gate.ok) return { ok: false, code: gate.code }
        if (!this.canWriteOwnerMemory(gate.job)) return { ok: false, code: 'STICKER_WRITE_NOT_ALLOWED' }
        try {
            const record = this.stickerStore.updateTags(args.sticker_id, args.tags)
            if (record === null) return { ok: false, code: 'STICKER_NOT_FOUND' }
            return { ok: true, sticker: compactStickerRecord(record) }
        } catch { return { ok: false, code: 'STICKER_STORE_UNAVAILABLE' } }
    }
    /** T05 (#99): owner-private deletion of one stored sticker. */
    private stickerDelete(session: string, args: { sticker_id: string }): Record<string, unknown> {
        const gate = this.stickerToolGate(session, 'sticker_delete')
        if (!gate.ok) return { ok: false, code: gate.code }
        if (!this.canWriteOwnerMemory(gate.job)) return { ok: false, code: 'STICKER_WRITE_NOT_ALLOWED' }
        try {
            if (!this.stickerStore.remove(args.sticker_id)) return { ok: false, code: 'STICKER_NOT_FOUND' }
            return { ok: true, removed: true, sticker_id: args.sticker_id }
        } catch { return { ok: false, code: 'STICKER_STORE_UNAVAILABLE' } }
    }
    /** D4 (#59): the conclusion summary of a sealed/ready report (preferred sanitized `report.summary`, else body). */
    private recentSummaryText(report: Ticket['assignments'][number]['report'] | undefined, deliveryText: string, audience: 'private' | 'group'): string {
        const preferred = typeof report?.summary === 'string' ? report.summary.trim() : ''
        const raw = preferred !== '' ? preferred : deliveryText.trim()
        return sanitizeResultDeliveryText(raw, 300, { audience })
    }
    /** D3 (#58): the ≤1000-character conversational conclusion handed to Dialogue for a long/attachment result. */
    private longResultSummaryText(report: Ticket['assignments'][number]['report'] | undefined, deliveryText: string, audience: 'private' | 'group'): string {
        const preferred = typeof report?.summary === 'string' ? report.summary.trim() : ''
        const raw = preferred !== '' ? preferred : deliveryText.trim()
        return sanitizeResultDeliveryText(raw, 1000, { audience })
    }
    /** D4 (#59): insert or replace one ticket in its audience's bounded recent-summary window (max 5, newest first). */
    private recordRecentTicketSummary(ticket: Ticket, channel: ChannelRef, deliveryState: RecentTicketSummaryRecord['deliveryState'],
        input: { summary: string; filename?: string; completedAt?: string }): void {
        try {
            const audience: 'private' | 'group' = channel.address.kind === 'private' ? 'private' : 'group'
            const logical = `brain:${audience}:${channel.thread}`
            const key = KV.router.recentTicketSummaries(logical)
            const existing = this.store.get(key)
            const list = Array.isArray(existing)
                ? existing.filter(record => record !== null && typeof record === 'object' && record.ticketId !== ticket.id)
                : []
            const previous = Array.isArray(existing) ? existing.find(record => record?.ticketId === ticket.id) : undefined
            const report = latestReport(ticket)
            const completedAt = input.completedAt ?? previous?.completedAt ?? report?.at ?? latestAssignment(ticket)?.endedAt ?? new Date().toISOString()
            this.store.set(key, [{
                ticketId: ticket.id,
                title: sanitizeResultDeliveryText(ticket.title, 120, { audience }),
                completedAt,
                deliveryState,
                ...(input.filename === undefined ? {} : { filename: sanitizeResultDeliveryText(input.filename, 160, { audience }) }),
                summary: sanitizeResultDeliveryText(input.summary, 300, { audience }),
            }, ...list].slice(0, 5))
        } catch (error) {
            this.traceRouter('recent-ticket-summary-write-failed', { ticketId: ticket.id, error: String(error) })
        }
    }
    /** D4 (#59/#103): move an existing summary to a new delivery state (submission → `queued`, Outbox receipt → terminal). */
    private updateRecentTicketSummaryState(ticketId: string, deliveryState: RecentTicketSummaryRecord['deliveryState'], filename?: string): void {
        const ticket = this.store.tickets.get(ticketId)
        if (ticket === undefined) return
        const target = this.ticketAudienceChannel(ticket)
        if (target === undefined) return
        try {
            const key = KV.router.recentTicketSummaries(target.logical)
            const existing = this.store.get(key)
            const list = Array.isArray(existing) ? existing : []
            const found = list.find(record => record?.ticketId === ticketId)
            if (found === undefined) {
                const report = latestReport(ticket)
                if (report === undefined) return
                this.recordRecentTicketSummary(ticket, target.channel, deliveryState, {
                    summary: this.recentSummaryText(report, resolveReportDeliveryText(report), target.audience),
                    ...(filename === undefined ? {} : { filename }), completedAt: report.at,
                })
                return
            }
            const updated: RecentTicketSummaryRecord = {
                ...found, deliveryState,
                ...(filename === undefined ? {} : { filename: sanitizeResultDeliveryText(filename, 160, { audience: target.audience }) }),
            }
            this.store.set(key, [updated, ...list.filter(record => record?.ticketId !== ticketId)].slice(0, 5))
        } catch (error) {
            this.traceRouter('recent-ticket-summary-write-failed', { ticketId, error: String(error) })
        }
    }
    /** D4 (#59): the recent completed-ticket summaries visible to exactly one audience logical session. */
    private recentTicketSummaries(logicalSessionId: string): RecentTicketSummaryRecord[] {
        const stored = this.store.get(KV.router.recentTicketSummaries(logicalSessionId))
        if (!Array.isArray(stored)) return []
        return stored.filter((record): record is RecentTicketSummaryRecord => record !== null && typeof record === 'object'
            && typeof record.ticketId === 'string' && typeof record.summary === 'string').slice(0, 5)
    }

    /** D10: `brain_decide(kind=workspace_update)` updates one existing card; content on archived rows auto-restores. */
    private workspaceUpdateDecision(job: BrainJob, trigger: Trigger, args: {
        project?: string; workspace_update?: WorkspaceUpdateInput; decision_basis?: string; include_memory_summary?: boolean
    }): Record<string, unknown> {
        const slug = args.project?.trim() ?? ''
        if (!ProjectNameSchema.safeParse(slug).success) return { refused: 'Invalid workspace name' }
        if (args.workspace_update === undefined) return { refused: 'workspace_update needs workspace_update' }
        const existing = this.store.get(KV.workspaces.record(slug))
        if (existing !== undefined) {
            if (!this.workspaceVisibleTo(existing, trigger)) return { refused: 'WORKSPACE_NOT_FOUND' }
            if (existing.status === 'trashed') return { refused: 'WORKSPACE_TRASHED' }
        }
        const audience = this.workspaceAudienceOf(trigger)
        if (audience === undefined) return { refused: 'WORKSPACE_NOT_FOUND' }
        const kind = existing === undefined ? this.unrecordedWorkspaceKind(slug) : undefined
        // T08 review: owner-private first update may seed an external (mounted) or legacy managed card; other
        // channels can only update cards that already exist for their audience.
        if (existing === undefined && (kind === undefined || audience.audience !== 'owner_private')) {
            return { refused: 'WORKSPACE_NOT_FOUND' }
        }
        const record = upsertWorkspaceLedger(this.store, slug, args.workspace_update, {
            owner: this.managementOwnerId(), now: new Date().toISOString(),
            audience: audience.audience,
            ...(audience.groupId === undefined ? {} : { groupId: audience.groupId }),
            ...(kind === undefined ? {} : { kind }),
        })
        if (record === undefined) return { refused: 'WORKSPACE_NOT_FOUND' }
        if (args.include_memory_summary === true) job.includeMemorySummary = true
        job.decisionResults.set(trigger.id, {
            trigger, kind: 'workspace_update',
            ...(args.decision_basis === undefined ? {} : { decisionBasis: args.decision_basis }),
            includeMemorySummary: args.include_memory_summary === true,
            workspace: { slug: record.slug, title: record.title, status: record.status },
        })
        job.decided = job.triggers.every(item => job.decisionResults.has(item.id))
        job.decisionKind = 'workspace_update'
        this.removePendingTrigger(job.logicalSessionId, trigger.id)
        return { decision: 'workspace_update', workspace: { slug: record.slug, title: record.title, status: record.status } }
    }

    /** D9: `brain_decide(kind=request_trash_workspace)` writes the five-minute proposal, then Dialogue restates it. */
    private requestTrashWorkspaceDecision(job: BrainJob, view: BrainJob, args: { project?: string; decision_basis?: string; include_memory_summary?: boolean }): Record<string, unknown> {
        if (!this.canCreateProject(view)) return { refused: 'NOT_OWNER_PRIVATE' }
        const trigger = view.trigger
        const slug = args.project?.trim() ?? ''
        if (!ProjectNameSchema.safeParse(slug).success) return { refused: 'Invalid workspace name' }
        const proposed = proposeTrashWorkspace(this.store, slug,
            { owner: this.managementOwnerId(), ownerPrivate: true }, new Date().toISOString())
        if (!proposed.ok) return { refused: proposed.code }
        this.enqueueWorkspaceTrashProposal(view, proposed.proposal)
        job.decisionResults.set(trigger.id, {
            trigger, kind: 'request_trash_workspace',
            ...(args.decision_basis === undefined ? {} : { decisionBasis: args.decision_basis }),
            includeMemorySummary: args.include_memory_summary === true,
        })
        job.decided = job.triggers.every(item => job.decisionResults.has(item.id))
        job.decisionKind = 'request_trash_workspace'
        this.removePendingTrigger(job.logicalSessionId, trigger.id)
        return { decision: 'request_trash_workspace', workspace: proposed.proposal }
    }

    /** D9: one Dialogue notice restates the Chinese title/最近进展 and the two-step confirmation before any disk move. */
    private enqueueWorkspaceTrashProposal(job: BrainJob, proposal: { proposalId: string; slug: string; title: string; summary: string; expiresAt: string }): void {
        const channel = job.trigger.channel
        if (channel === undefined || channel.address.kind !== 'private') return
        const logical = `dialogue:private:${channel.thread}`
        const receiptId = `workspace-trash:${proposal.proposalId}`
        const payload = { title: proposal.title, summary: proposal.summary, expires_at: proposal.expiresAt }
        const prompt = 'Express this workspace deletion proposal as one short natural sentence in the language of the original message. '
            + 'Restate the Chinese title and the most recent progress, say it will be moved to the recoverable recycle bin after confirmation, '
            + 'and ask the owner to confirm or cancel within five minutes. Do not add absolute paths, commands, numbers or facts.\n'
            + JSON.stringify(payload)
        const fallbackText = `要删除「${proposal.title}」吗？最近进展：${proposal.summary || '无'}。5 分钟内回复“确认删除”将移入回收站（可恢复）。`
        const dialogueJob: DialogueJob = {
            trigger: job.trigger, logicalSessionId: logical, scope: job.scope, audience: 'private',
            generation: this.sessionGeneration(logical), prompt, receiptId, kind: 'notice', channel, fallbackText,
        }
        const registered = this.enqueueImmediateDialogueJob(dialogueJob, {
            kind: 'dialogue-notice', refusedTrace: 'workspace-trash-notice-queue-refused',
        })
        if (!registered) return
        this.traceRouter('workspace-trash-proposed', { logicalSessionId: job.logicalSessionId, slug: proposal.slug, proposalId: proposal.proposalId })
    }
    /** Minimal local-project facts exposed to the Brain: names only, never an absolute directory. */
    private canCreateProject(job: BrainJob): boolean {
        if (job.callback !== undefined || job.control || job.attachTarget !== undefined) return false
        if (!this.configured() || this.deployment.mode !== 'local' || this.processingPaused) return false
        const owner = this.managementOwnerId()
        const trigger = job.trigger
        const channel = trigger.channel
        if (owner === '' || trigger.source !== QQ_SOURCE || trigger.human !== true || trigger.actor.id !== owner) return false
        if (channel === undefined || channel.source !== QQ_SOURCE || channel.address.kind !== 'private') return false
        if (channel.thread !== trigger.actor.id) return false
        if (trigger.meta?.injected === true || trigger.meta?.replayed === true) return false
        try { canonicalProjectsRoot(this.store.settings().executor.projectsRoot) } catch { return false }
        return true
    }
    /** Records a pending project approval bound to this trigger; the original trigger waits for the deployer's one-time code. */
    private requestProjectApproval(job: BrainJob, args: {
        project?: string; title?: string; scope?: string; worktree_name?: string; note?: string; tool_bundles?: string[]
    }): Record<string, unknown> {
        if (!this.canCreateProject(job)) return { refused: 'Project creation is not available for this message' }
        const project = args.project?.trim() ?? ''
        if (!ProjectNameSchema.safeParse(project).success) return { refused: 'Invalid project name' }
        const settings = this.store.settings()
        if (settings.executor.localProjects[project] !== undefined) return { refused: 'Project is already registered' }
        let target: { root: string; directory: string }
        try {
            target = resolveManagedProjectTarget(settings.executor.projectsRoot, project)
        } catch {
            return { refused: 'Project target is unavailable' }
        }
        const channel = job.trigger.channel!
        try {
            const issued = issueProjectApproval({ store: this.store, outbox: this.outbox }, {
                owner: this.managementOwnerId(), conversation: channel.thread, project,
                projectsRoot: target.root, targetDirectory: target.directory,
                projectsRootRevision: projectsRootRevision(target.root),
                pendingTask: {
                    triggerId: job.trigger.id,
                    title: args.title ?? job.trigger.text.slice(0, 60),
                    scope: args.scope ?? args.title ?? job.trigger.text.slice(0, 120),
                    ...(args.worktree_name === undefined ? {} : { worktreeName: args.worktree_name }),
                    ...(args.note === undefined ? {} : { note: args.note }),
                    ...(args.tool_bundles === undefined ? {} : { toolBundles: [...args.tool_bundles] }),
                    policyEpoch: this.admission.epoch(job.scope), sessionGeneration: job.generation,
                    logicalSessionId: job.logicalSessionId,
                },
            })
            if (!issued.ok) return { refused: 'A project approval is already pending for this message' }
        } catch {
            return { refused: 'Project approval could not be issued' }
        }
        job.decided = true
        job.decisionKind = 'request_project'
        return { decision: 'request_project', project, approval_sent: true }
    }
    /** Creates the ticket for a consumed project approval and dispatches the real Worker; called only after the directory is registered. */
    dispatchApprovedProjectTask(record: ProjectApprovalRecord): { ok: true; ticketId: string } | { ok: false; code: string } {
        if (!this.configured() || this.deployment.mode !== 'local') return { ok: false, code: 'PROJECT_MODE_CHANGED' }
        if (this.processingPaused) return { ok: false, code: 'PROJECT_PROCESSING_PAUSED' }
        const trigger = this.store.triggers.get(record.pendingTask.triggerId)
        if (trigger === undefined) return { ok: false, code: 'PROJECT_TRIGGER_MISSING' }
        const settings = this.store.settings()
        const configured = settings.executor.localProjects[record.project]
        if (configured === undefined) return { ok: false, code: 'PROJECT_NOT_REGISTERED' }
        try {
            if (canonicalProjectDirectory(record.project, configured) !== record.targetDirectory) return { ok: false, code: 'PROJECT_TARGET_CHANGED' }
        } catch {
            return { ok: false, code: 'PROJECT_TARGET_CHANGED' }
        }
        try {
            const decided = this.engine.decide(record.pendingTask.triggerId, {
                kind: 'accept', title: record.pendingTask.title, scope: record.pendingTask.scope,
                reason: { code: 'explicitRouted' }, executionMode: 'delegated', project: record.project,
                ...(record.pendingTask.worktreeName === undefined ? {} : { name: record.pendingTask.worktreeName }),
                ...(record.pendingTask.note === undefined ? {} : { note: record.pendingTask.note }),
                ...(record.pendingTask.toolBundles === undefined ? {} : { tool_bundles: [...record.pendingTask.toolBundles] }),
            })
            if (decided.kind !== 'accept' || decided.ticketId === undefined) return { ok: false, code: 'PROJECT_DISPATCH_REFUSED' }
            const consumer = `ticket:${decided.ticketId}`
            try { this.rememberSourceConsumer(record.pendingTask.triggerId, consumer) } catch (error) {
                this.ctx.logger.warn('dsh-superagent: origin consumer persist failed for %s: %s', record.pendingTask.triggerId, String(error))
            }
            this.sourceDependencies.bind(consumer, {
                id: record.pendingTask.triggerId,
                revision: trigger.meta?.event_key === undefined ? 'qq' : String(trigger.meta.event_key),
                generation: 1, audience: 'private', purpose: 'origin',
            })
            return { ok: true, ticketId: decided.ticketId }
        } catch (error) {
            return { ok: false, code: error instanceof UserError ? error.code : 'PROJECT_DISPATCH_FAILED' }
        }
    }
    /** Fail closed every unconsumed approval whose owning role session no longer matches its admitted generation. */
    private revokeStaleProjectApprovals(): void {
        try {
            const at = new Date().toISOString()
            for (const fullKey of this.store.keys(KV.projectApproval.request.prefix)) {
                const codeHash = fullKey.slice(KV.projectApproval.request.prefix.length)
                const record = this.store.get(KV.projectApproval.request(codeHash))
                if (record === undefined || record.consumedAt !== null || record.revokedAt !== null) continue
                if (this.sessionGeneration(record.pendingTask.logicalSessionId) !== record.pendingTask.sessionGeneration) {
                    this.store.set(KV.projectApproval.request(codeHash), { ...record, revokedAt: at })
                }
            }
        } catch { /* a cleanup failure must never undo a revocation or block startup */ }
    }
    /** Revoke pending approvals bound to a revoked private conversation, even when no role session is live anymore. */
    private revokeProjectApprovalsForScope(scope: string): void {
        const parsed = parseRevocationScope(scope)
        if (parsed?.kind !== 'private') return
        try {
            const at = new Date().toISOString()
            for (const fullKey of this.store.keys(KV.projectApproval.request.prefix)) {
                const codeHash = fullKey.slice(KV.projectApproval.request.prefix.length)
                const record = this.store.get(KV.projectApproval.request(codeHash))
                if (record === undefined || record.consumedAt !== null || record.revokedAt !== null) continue
                if (record.conversation === parsed.thread || record.pendingTask.logicalSessionId === `brain:private:${parsed.thread}`) {
                    this.store.set(KV.projectApproval.request(codeHash), { ...record, revokedAt: at })
                }
            }
        } catch { /* the scope denial remains authoritative */ }
    }
    /**
     * R4 real-run diagnosability: a durable Router trace in the same orchestrator store as the ledger. A routed `none`
     * (deny/silent/brain/dialogue are indistinguishable in `meta.route` alone), a failed role turn or an undecided Brain
     * round must leave an explainable reason here — the host logger is not persisted, so this is the record an operator
     * can read afterwards. Tracing never breaks routing; bounded to the most recent 100 entries.
     */
    /** Durable task-execution facts; records phases and refusal codes only, never prompts, args, document bodies, or tool output. */
    private traceTaskExecution(ticketId: string, assignmentId: string, phase: string, detail: Record<string, unknown> = {}): void {
        try {
            const prefix = `myfish:task:trace:${ticketId}:`
            const traceKey = `${prefix}${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
            this.store.set(traceKey, {
                schema_version: 1, ticket_id: ticketId, assignment_id: assignmentId,
                phase, at: new Date().toISOString(), ...detail
            })
            const entries = this.store.keys(prefix)
            for (const stale of entries.slice(0, Math.max(0, entries.length - 64))) this.store.delete(stale)
        } catch { /* task tracing must never affect task execution */ }
    }
    /** The tool-profile guard's persistent refusal hook for one task round. */
    private traceTaskRefusal(logicalSessionId: string, toolName: string, reason: string): void {
        const ticket = this.taskTicketOf(logicalSessionId)
        if (ticket === undefined) return
        const assignment = runningAssignment(ticket) ?? latestAssignment(ticket)
        if (assignment === undefined) return
        const tool = TASK_TOOLS.includes(toolName) ? toolName : 'unknown'
        const code = /^[A-Z][A-Z0-9_]{0,79}$/.test(reason) ? reason : 'GUARD_REFUSED'
        this.traceTaskExecution(ticket.id, assignment.id, 'tool-refused', {
            tool, code,
            dispatches: ticket.taskBudget?.dispatches ?? 0, max_dispatches: this.directDispatchLimit(ticket),
            tool_ms: ticket.taskBudget?.toolMs ?? 0
        })
    }
    private traceRouter(kind: string, detail: Record<string, unknown>): void {
        try {
            const key = `myfish:router:trace:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
            this.store.set(key, { kind, at: new Date().toISOString(), ...detail })
            const traces = this.store.keys('myfish:router:trace:')
            for (const stale of traces.slice(0, Math.max(0, traces.length - 100))) this.store.delete(stale)
        } catch { /* a trace write failure must never affect routing */ }
    }
    /** QQ Router hook, called after the receive transaction committed: schedule the Brain or Dialogue turn. */
    afterReceive(trigger: Trigger, decision: Decision): void {
        this.traceRouter('route-decision', {
            triggerId: trigger.id, audience: trigger.channel?.address?.kind ?? 'group',
            addressed: trigger.addressed ?? null, action: decision.action, reason: decision.reason,
            ticketId: decision.ticketId, needsClarification: decision.needsClarification
        })
        try {
            // A precise approval reference is a product action, not a chat turn: consume/revoke it against the ledger and answer with a
            // fixed private status. The approval id must come from the owner's private message (checked by the Router parser).
            const approval = trigger.meta?.approval
            if (approval !== null && typeof approval === 'object' && typeof (approval as { id?: unknown }).id === 'string') {
                this.handleApproval(trigger, approval as { id: string; decision?: unknown })
                this.updateDispatchIntent(trigger.id, 'delivered')
                return
            }
            if (decision.action === 'dialogue') this.enqueueDialogue(trigger, decision.needsClarification)
            else if (decision.action === 'brain') {
                if (this.jevMode() === 'bypass') this.dispatchBrainWithJevBypass(trigger, decision)
                else this.enqueueBrain(trigger, true)
            } else this.updateDispatchIntent(trigger.id, 'delivered')
        } catch (error) {
            // The receive transaction has already committed: a dispatch failure here must stay explainable durably. The
            // channel's transaction catch used to swallow exactly this error after the commit — the R4 real run's invisible
            // route (route-decision traced, then no ticket, no outbox, no session, no failure anywhere). Never rethrow: the
            // receipt the bridge returns must stay 'accepted' and truthful about the committed receive.
            this.traceRouter('after-receive-failure', { triggerId: trigger.id, action: decision.action, error: String(error) })
            this.ctx.logger.warn('dsh-superagent: afterReceive dispatch failed: %s', String(error))
        }
    }
    /**
     * T05/D4/D5: install the QQ bridge's host-only light-interaction ports. A host without the bridge seam keeps the
     * fail-closed defaults (`BRIDGE_SEAM_UNAVAILABLE`): typing/emoji stay unavailable, text sending is unaffected.
     */
    setDialogueBridgePorts(ports: DialogueBridgePorts): void {
        this.dialogueBridgePorts = ports
    }
    /**
     * T05/D6: a private peer's typing notice slides the pending Dialogue debounce window by `typingExtendMs`. The
     * RoleQueues hard cap (`firstEnqueuedAt + maxWaitMs`) always wins, so a continuously typing peer cannot starve the
     * queue. `stop` never extends, and no ledger/Trigger/memory row is written for this pure in-memory signal.
     */
    notePeerTyping(signal: { channel: 'private'; conversation_id: string; event_type: 'typing' | 'stop'; at_ms: number }): void {
        if (signal.channel !== 'private' || signal.event_type !== 'typing') return
        const dialogue = this.dialogueConfig()
        if (!dialogue.typingDebounceExtendEnabled || dialogue.typingExtendMs <= 0) return
        const conversationId = typeof signal.conversation_id === 'string' ? signal.conversation_id.trim() : ''
        if (conversationId === '') return
        this.syncDialogueQueueConfig()
        const logical = `dialogue:private:${conversationId}`
        const readyAt = this.roleQueues.extendCoalesce('dialogue', logical, dialogue.typingExtendMs)
        if (readyAt !== undefined) this.armDialogueDrain(logical, readyAt)
        this.traceRouter('dialogue-peer-typing', { logical, eventType: signal.event_type, readyAt: readyAt ?? null })
    }
    /**
     * T05/D5: a validated human inbound reaches the Router before any management/onboarding/route branch. It interrupts
     * only the matching live Dialogue round: private chats on any new human message; groups only on @bot or reply-to-bot.
     */
    noteDialogueInbound(signal: DialogueHumanInboundSignal): void {
        if (!shouldInterruptDialogue(signal)) return
        const conversationId = typeof signal.conversationId === 'string' ? signal.conversationId.trim() : ''
        if (conversationId === '') return
        const logical = `dialogue:${signal.channel}:${conversationId}`
        const interrupted = this.dialogueBargeIn.interrupt(logical)
        this.traceRouter('dialogue-barge-in', {
            logical, mentionedBot: signal.mentionedBot, replyToBot: signal.replyToBot, interrupted,
        })
    }
    /** The one live ticket already on this message's exact channel (source, audience kind, conversation and thread), if any. */
    private attachTargetFor(trigger: Trigger): string | undefined {
        const channel = trigger.channel
        if (channel === undefined) return undefined
        // #78 T03 (D3): an abnormal/failed latest report must never become a follow-up attach candidate.
        const matches = this.store.tickets.active().filter(ticket => ticket.assignments.at(-1)?.report?.state !== 'failed'
            && ticket.channels.some(item =>
                item.source === channel.source && item.thread === channel.thread
                && item.address.kind === channel.address.kind && item.address.conversation_id === channel.address.conversation_id))
        if (matches.length === 0) return undefined
        // 2026-11-22 restore (P1-1): the private-chat guard verified by the 2026-11-21/22 real run. An ordinary owner
        // message on a QQ private channel (no explicit reply_to) is a NEW intent, not a follow-up to whatever ticket
        // happens to be open on that conversation — even a recently active one. Explicit reply_to / continuation-word
        // routing is handled by the QQ channel layer before this point; the 30-minute activity window below stays in
        // force only for non-private / non-QQ channels.
        if (channel.source === QQ_SOURCE && channel.address.kind === 'private' && trigger.human === true
            && !(typeof trigger.meta?.reply_to === 'string' && trigger.meta.reply_to !== '')) {
            this.traceRouter('attach-target-private-new-intent', { triggerId: trigger.id, candidateCount: matches.length })
            return undefined
        }
        // 2026-11-21 real-run fix, for channels outside the private guard above: an ordinary message must not silently
        // attach to an old, idle ticket (the env ticket `1c664de8…` swallowed the follow-up semantics). Follow-up attach
        // is offered only while the ticket was itself active inside a bounded window. The activity clock EXCLUDES this
        // message's own intake: intake records the trigger as an input (and bumps `updatedAt`) before the Brain turn is
        // even scheduled, so the raw timestamps always look fresh. Last activity = the newest previous input/assignment fact.
        const lastActivity = (ticket: Ticket): number => {
            const facts: number[] = [Date.parse(ticket.createdAt)]
            for (const input of ticket.inputs) if (!('triggerId' in input) || input.triggerId !== trigger.id) facts.push(Date.parse(input.at))
            for (const assignment of ticket.assignments) facts.push(Date.parse(assignment.endedAt ?? assignment.startedAt ?? assignment.createdAt))
            return Math.max(...facts.filter(value => !Number.isNaN(value)))
        }
        const now = Date.now()
        const recent = matches.filter(ticket => now - lastActivity(ticket) <= ATTACH_FOLLOWUP_WINDOW_MS)
        for (const stale of matches) {
            if (!recent.includes(stale)) this.traceRouter('attach-target-stale', {
                triggerId: trigger.id, ticketId: stale.id,
                ageMs: now - lastActivity(stale), windowMs: ATTACH_FOLLOWUP_WINDOW_MS
            })
        }
        return recent.length === 1 ? recent[0]!.id : undefined
    }

    /**
     * After the canonical owner-private inbound is durably bound and the unchanged reply is queued, feed that SAME
     * inbound to existing Core intake. Diary/sample behavior remains independent; Persona is a separate, default-off,
     * exact-match branch using only trusted owner/source/policy facts and fixed code-owned rule text.
     */
    private async observeOwnerDiary(job: DialogueJob, inboundMessageId: string | null): Promise<void> {
        try {
            if (inboundMessageId === null || job.captureInbound !== true || job.kind !== 'reply' || job.resultDelivery !== undefined) return
            if (job.audience !== 'private' || job.trigger.human !== true || job.trigger.meta?.control === true) return
            const owner = this.managementOwnerId()
            if (owner === '' || job.trigger.actor.id !== owner) return
            const row = this.inboundCaptureRow(inboundMessageId)
            if (row === null) { this.traceRouter('diary-skipped', { triggerId: job.trigger.id, code: 'INBOUND_UNBOUND' }); return }
            const core = this.myFishCoreSource?.() as { observeInteraction?: (input: unknown) => Promise<{
                ok: boolean; code: string; diary_entry_id: string | null; sample_id: string | null
                persona_code?: string; persona_revision?: string | null
            }> } | undefined
            if (typeof core?.observeInteraction !== 'function') {
                this.traceRouter('diary-skipped', { triggerId: job.trigger.id, code: 'MYFISH_CORE_MISSING' }); return
            }
            const meta = job.trigger.meta as Record<string, unknown> | undefined
            const sourceRevision = typeof meta?.event_key === 'string' ? meta.event_key : ''
            const sourceEventId = typeof meta?.source_event_id === 'string' ? meta.source_event_id : ''
            const botId = meta?.bot_id
            const address = job.trigger.channel?.address
            const expectedEventKey = typeof botId === 'number' && Number.isSafeInteger(botId) && botId >= 0
                && typeof address?.conversation_id === 'string' && address.kind === 'private' && address.conversation_id === owner
                && sourceEventId !== ''
                ? eventKeyOf({ botId, channel: 'private', conversationId: address.conversation_id, sourceEventId })
                : ''
            const sourceState = this.memoryAuthority?.sourceState(row.inbound_id)
            const ownerBinding = this.memoryAuthority?.currentOwner()
            const canonical = this.memoryAuthority?.canonicalInbound({ data: { id: inboundMessageId } })
            const receive = this.store.channelReceive.get(row.inbound_id)
            const receivedAt = new Date(receive?.received_at_ms ?? NaN)
            const ownerPrivate = (audience: unknown): boolean => typeof audience === 'object' && audience !== null
                && (audience as { kind?: unknown }).kind === 'owner_private'
            const metaAudience = typeof meta?.audience === 'object' && meta.audience !== null
                ? (meta.audience as { kind?: unknown }).kind
                : undefined
            let learningEnabled = false
            try { learningEnabled = this.personaLearningEnabledSource?.() === true } catch { learningEnabled = false }
            const exactBoundEvent = expectedEventKey !== '' && sourceRevision === expectedEventKey
                && job.trigger.id === expectedEventKey && row.inbound_id === expectedEventKey
                && receive?.event_key === expectedEventKey && receive.trigger_id === expectedEventKey
                && row.source_event_id === sourceEventId && row.audience === 'owner_private'
                && ownerPrivate(receive.audience) && metaAudience === 'owner_private'
                && Number.isFinite(receivedAt.getTime())
                && meta?.injected === false && meta.replayed === false && meta.reply_to === null
            const personaPolicy = exactBoundEvent && canonical?.ok === true && canonical.inbound_id === expectedEventKey
                && canonical.audience === 'owner_private' && canonical.text === row.text
                && sourceState?.denied === false && sourceState.generation >= 0
                && ownerBinding?.ok === true && ownerBinding.owner_id === owner
                ? {
                    enabled: learningEnabled,
                    owner_id: ownerBinding.owner_id,
                    policy_epoch: ownerBinding.policy_epoch,
                    received_at: receivedAt.toISOString(),
                    // Same-process read-only guards, never accepted from the channel payload or persisted as evidence.
                    is_current: (): boolean => {
                        try {
                            const current = this.memoryAuthority?.currentOwner()
                            return this.personaLearningEnabledSource?.() === true && this.channelPolicyHealthy
                                && !this.admission.state(MYFISH_POLICY_SCOPE).denied && !this.admission.state(job.scope).denied
                                && current?.ok === true && current.owner_id === owner && current.policy_epoch === ownerBinding.policy_epoch
                        } catch { return false }
                    },
                    is_source_current: (ref: SourceRef): boolean => {
                        try {
                            const state = this.memoryAuthority?.sourceState(ref.id)
                            const receipt = this.store.channelReceive.get(ref.id)
                            return state?.denied === false && state.generation === ref.generation
                                && (state.revision === null || state.revision === ref.revision)
                                && receipt?.trigger_id === ref.id && receipt.event_key === ref.revision && ownerPrivate(receipt.audience)
                        } catch { return false }
                    },
                }
                : undefined
            const result = await core.observeInteraction({
                inbound_id: row.inbound_id,
                source_event_id: row.source_event_id,
                text: row.text,
                audience: row.audience,
                at: job.trigger.at,
                source_revision: sourceRevision === '' ? 'qq' : sourceRevision,
                source_generation: sourceState?.generation ?? 0,
                ...(personaPolicy === undefined ? {} : { persona_learning: personaPolicy }),
            })
            const details = {
                triggerId: job.trigger.id, code: result.code,
                diaryEntryId: result.diary_entry_id, sampleId: result.sample_id,
                ...(result.persona_code === undefined ? {} : { personaCode: result.persona_code, personaRevision: result.persona_revision ?? null }),
            }
            if (result.ok) this.traceRouter('diary-observed', details)
            else this.traceRouter('diary-skipped', details)
        } catch (error) {
            // The send is already queued/committed; ingestion errors never rethrow into or revise the reply.
            this.traceRouter('diary-failed', { triggerId: job.trigger.id, error: String(error) })
        }
    }
    /** The live (recovered or bumped) generation of a logical role session; observability for the E03 fence. */
    sessionGenerationOf(logicalSessionId: string): number { return this.sessionGeneration(logicalSessionId) }
    /** E03: the live Session generation of a logical role session; a revocation swap persists a bumped value first. */
    private sessionGeneration(logicalSessionId: string): number {
        let generation = this.roleGenerations.get(logicalSessionId)
        if (generation === undefined) {
            generation = this.store.get(KV.router.sessionGeneration(logicalSessionId)) ?? 1
            this.roleGenerations.set(logicalSessionId, generation)
        }
        return generation
    }
    private bumpRoleGeneration(logicalSessionId: string, reason: string): number {
        const generation = this.sessionGeneration(logicalSessionId) + 1
        try { this.store.set(KV.router.sessionGeneration(logicalSessionId), generation) }
        catch (error) { this.ctx.logger.warn('dsh-superagent: Session generation persist failed for %s: %s', logicalSessionId, String(error)) }
        this.roleGenerations.set(logicalSessionId, generation)
        this.roleSessions.fenceLogicalSession(logicalSessionId, reason)
        this.traceRouter('role-generation-rotated', { logicalSessionId, generation, reason })
        return generation
    }
    private touchRoleActivity(logicalSessionId: string): void {
        try { this.store.set(KV.router.roleActivity(logicalSessionId), { lastActivityAt: new Date().toISOString() }) }
        catch (error) { this.traceRouter('role-activity-persist-failed', { logicalSessionId, error: taskErrorCode(error) }) }
    }
    private hasActiveTicketForLogical(logicalSessionId: string): boolean {
        const match = /^(?:brain|dialogue):(group|private):(.+)$/u.exec(logicalSessionId)
        if (match === null) return false
        const [, audience, thread] = match
        return this.store.tickets.active().some(ticket => ticket.channels.some(channel =>
            channel.thread === thread && channel.address.kind === audience))
    }
    private rotateColdRole(logicalSessionId: string, role: 'brain' | 'dialogue'): boolean {
        const activity = this.store.get(KV.router.roleActivity(logicalSessionId))
        const lastAt = activity?.lastActivityAt
        if (typeof lastAt !== 'string') return false
        const time = Date.parse(lastAt)
        if (!Number.isFinite(time)) return false
        const threshold = role === 'brain' ? BRAIN_COLD_IDLE_MS : DIALOGUE_COLD_IDLE_MS
        if (Date.now() - time < threshold || role === 'brain' && this.hasActiveTicketForLogical(logicalSessionId)) return false
        this.bumpRoleGeneration(logicalSessionId, `${role} cold idle`)
        return true
    }
    private roleHistory(logicalSessionId: string): RoleHistoryEntry[] {
        const raw = this.store.get<unknown>(`${ROLE_HISTORY_PREFIX}${logicalSessionId}`)
        if (!Array.isArray(raw)) return []
        return raw.filter((entry): entry is RoleHistoryEntry => isPlainObject(entry)
            && typeof entry.id === 'string' && typeof entry.at === 'string'
            && (entry.kind === 'user' || entry.kind === 'reply') && typeof entry.text === 'string')
            .slice(-ROLE_HISTORY_LIMIT)
    }
    private recordRoleHistory(logicalSessionId: string, entry: RoleHistoryEntry): void {
        try {
            const history = this.roleHistory(logicalSessionId)
            if (history.some(item => item.id === entry.id)) return
            this.store.set(`${ROLE_HISTORY_PREFIX}${logicalSessionId}`, [...history, {
                ...entry, text: Array.from(entry.text).slice(0, 600).join(''),
            }].slice(-ROLE_HISTORY_LIMIT))
        } catch (error) { this.traceRouter('role-history-persist-failed', { logicalSessionId, error: taskErrorCode(error) }) }
    }
    private roleHandoffSeed(logicalSessionId: string, role: 'brain' | 'dialogue'): string {
        const history = this.roleHistory(logicalSessionId).slice(-8)
        const turns = history.map(entry => ({ at: entry.at, kind: entry.kind, text: entry.text }))
        if (role === 'dialogue') return turns.length === 0 ? '' : `\nRecent conversation handoff seed (context only): ${JSON.stringify(turns)}`
        const match = /^(?:brain):(group|private):(.+)$/u.exec(logicalSessionId)
        const tickets = match === null ? [] : this.store.tickets.list().filter(ticket => ticket.channels.some(channel =>
            channel.thread === match[2] && channel.address.kind === match[1]))
        const active = tickets.filter(ticket => liveTicket(ticket)).map(ticket => ({ id: ticket.id, title: ticket.title.slice(0, 160) }))
        const ended = tickets.filter(ticket => ticket.ended !== undefined).slice(0, 3).map(ticket => ({
            id: ticket.id, title: ticket.title.slice(0, 160), outcome: ticket.ended?.outcome ?? 'ended',
        }))
        const seed = { recent_turns: turns, active_tickets: active, recently_ended_tickets: ended }
        return turns.length === 0 && active.length === 0 && ended.length === 0 ? ''
            : `\nLightweight cross-generation handoff seed: ${JSON.stringify(seed)}`
    }
    private injectedContext(agentSessionId: string, key: string, value: string): string {
        let fingerprints = this.injectedRoleContext.get(agentSessionId)
        if (fingerprints === undefined) { fingerprints = new Map(); this.injectedRoleContext.set(agentSessionId, fingerprints) }
        const fingerprint = digestOf(value)
        if (fingerprints.get(key) === fingerprint) return ''
        fingerprints.set(key, fingerprint)
        return value === '' ? '' : `\n${key}: ${value}`
    }
    private brainDispatchLimit(logicalSessionId: string): number {
        // T05: the Dialogue tool surface is a single bounded turn (bubbles + one reaction + finish); it is not a Brain
        // batch, so its profile guard budget is the tool-step ceiling rather than the four-dispatch decision budget.
        if (logicalSessionId.startsWith('dialogue:')) return DIALOGUE_MAX_TOOL_DISPATCHES
        const job = this.brainJobs.get(logicalSessionId)
        if (job === undefined || job.callback !== undefined) return ROLE_MAX_DISPATCHES
        const base = ROLE_MAX_DISPATCHES + Math.max(0, job.triggers.length - 1)
        // D4/D5: a real decision turn also admits the bounded auxiliary allowance (never a callback/progress turn).
        return this.roleBudgets.get(logicalSessionId)?.auxEnabled === true ? base + BRAIN_AUX_MAX_DISPATCHES : base
    }
    private expectedBrainArgsDigests(logicalSessionId: string): ReadonlySet<string> {
        if (this.taskTicketOf(logicalSessionId) !== undefined) return new Set([digestOf({ task_execution: true })])
        const job = this.brainJobs.get(logicalSessionId)
        if (job?.callback !== undefined) return new Set([digestOf({ event_id: job.callback.eventId })])
        if (job === undefined) return new Set()
        const digests = new Set(job.triggers.filter(trigger => !job.decisionResults.has(trigger.id))
            .map(trigger => digestOf({ trigger_id: trigger.id })))
        // D4/D5: auxiliary tools share one sentinel projection, isolated from each pending trigger's `{ trigger_id }`.
        digests.add(digestOf({ brain_aux_op: true }))
        return digests
    }
    private pendingTriggerRecords(logicalSessionId: string): PendingTriggerRecord[] {
        const records = this.store.get(KV.router.pendingTriggers(logicalSessionId))
        return Array.isArray(records) ? records.filter(record => record !== null && typeof record === 'object'
            && typeof record.triggerId === 'string' && typeof record.at === 'string' && Number.isSafeInteger(record.attempts)) : []
    }
    /** A handback stays open while the ticket that returned the trigger still exists and has not ended. */
    private hasUnresolvedHandback(disposition: TriggerDisposition): boolean {
        const handbacks = disposition.handbacks
        if (handbacks === undefined || handbacks.length === 0) return false
        return handbacks.some(item => {
            const ticket = this.store.tickets.get(item.ticketId)
            return ticket !== undefined && ticket.ended === undefined
        })
    }
    /**
     * Whether a stored Decision already settled the trigger: an explicit `requeue` and an unresolved worker `handback`
     * keep it open, while the decision paths that never write `decisionId` are removed synchronously by
     * `removePendingTrigger` and so keep their existing handling.
     */
    private isSettledDecision(triggerId: string): boolean {
        const disposition = this.store.triggers.disposition(triggerId)
        if (disposition?.decisionId === undefined || disposition.requeued === true) return false
        return !this.hasUnresolvedHandback(disposition)
    }
    /** Drop stale pending records for already-settled triggers; delete the key once nothing remains. */
    private pruneSettledPendingTriggers(logicalSessionId: string): PendingTriggerRecord[] {
        const records = this.pendingTriggerRecords(logicalSessionId)
        const kept = records.filter(record => !this.isSettledDecision(record.triggerId))
        if (kept.length === records.length) return records
        if (kept.length === 0) this.store.delete(KV.router.pendingTriggers(logicalSessionId))
        else this.store.set(KV.router.pendingTriggers(logicalSessionId), kept)
        return kept
    }
    private persistPendingTrigger(logicalSessionId: string, trigger: Trigger): void {
        const records = this.pruneSettledPendingTriggers(logicalSessionId)
        if (this.isSettledDecision(trigger.id)) return
        const existing = records.find(record => record.triggerId === trigger.id)
        if (existing !== undefined) return
        this.store.set(KV.router.pendingTriggers(logicalSessionId), [...records, {
            triggerId: trigger.id, at: trigger.at, attempts: 0,
        }])
    }
    private removePendingTrigger(logicalSessionId: string, triggerId: string): void {
        const records = this.pendingTriggerRecords(logicalSessionId).filter(record => record.triggerId !== triggerId)
        if (records.length === 0) this.store.delete(KV.router.pendingTriggers(logicalSessionId))
        else this.store.set(KV.router.pendingTriggers(logicalSessionId), records)
    }
    private resetExhaustedPendingTriggers(logicalSessionId: string): void {
        const records = this.pendingTriggerRecords(logicalSessionId)
        if (!records.some(record => record.attempts > BRAIN_PENDING_MAX_RETRIES)) return
        this.store.set(KV.router.pendingTriggers(logicalSessionId), records.map(record => record.attempts > BRAIN_PENDING_MAX_RETRIES
            ? { triggerId: record.triggerId, at: record.at, attempts: 0 } : record))
    }
    private makeBrainJob(trigger: Trigger, logicalSessionId: string): BrainJob {
        const attachTarget = this.attachTargetFor(trigger)
        const controlTarget = typeof trigger.meta?.controlTarget === 'string' ? trigger.meta.controlTarget : undefined
        return {
            trigger, triggers: Object.freeze([trigger]), scope: this.roleScope(trigger), logicalSessionId,
            decided: false, terminal: false, decisionResults: new Map(), generation: this.sessionGeneration(logicalSessionId),
            control: trigger.meta?.control === true,
            ...(controlTarget === undefined ? {} : { controlTarget }),
            ...(attachTarget === undefined ? {} : { attachTarget }),
        }
    }
    private batchBrainJob(base: BrainJob, ids: readonly string[]): BrainJob | undefined {
        if (base.callback !== undefined) return base
        const unique = [...new Set(ids)]
        const triggers = unique.map(id => this.store.triggers.get(id)).filter((item): item is Trigger => item !== undefined)
        if (triggers.length === 0) return undefined
        const attachTargets = new Map<string, string>()
        const controlTargets = new Map<string, string>()
        for (const trigger of triggers) {
            const attach = this.attachTargetFor(trigger)
            const control = trigger.meta?.controlTarget
            if (attach !== undefined) attachTargets.set(trigger.id, attach)
            if (typeof control === 'string') controlTargets.set(trigger.id, control)
        }
        return {
            ...base, trigger: triggers[0]!, triggers: Object.freeze(triggers), decided: false,
            decisionResults: new Map(), generation: this.sessionGeneration(base.logicalSessionId),
            control: triggers.some(trigger => trigger.meta?.control === true),
            ...(controlTargets.size === 0 ? {} : { controlTargets }),
            ...(attachTargets.size === 0 ? {} : { attachTargets }),
        }
    }
    /** Re-enqueue every durable unresolved Brain trigger before background passes start (restart recovery). */
    private recoverPendingBrain(): void {
        for (const key of this.store.keys(KV.router.pendingTriggers.prefix)) {
            const logicalSessionId = key.slice(KV.router.pendingTriggers.prefix.length)
            if (logicalSessionId === '') continue
            try {
                this.pruneSettledPendingTriggers(logicalSessionId)
                this.enqueuePendingBrain(logicalSessionId)
            } catch (error) {
                this.traceRouter('brain-pending-recovery-failed', { logicalSessionId, error: taskErrorCode(error) })
            }
        }
    }
    private queueRetryId(kind: QueueRetryKind, payloadId: string): string {
        return `${kind}:${payloadId}`
    }
    /** D2 (#102): advance one durable dispatch intent without ever downgrading a terminal state. */
    private updateDispatchIntent(triggerId: string, state: DispatchIntentState,
        patch: { detail?: string; dialogue?: DispatchIntentDialogue; clearDialogue?: boolean } = {}): void {
        try {
            const key = KV.router.dispatchIntent(triggerId)
            const current = this.store.get(key)
            if (current === undefined) return
            if (current.state === 'delivered' || current.state === 'expired' || current.state === 'dead_letter') return
            const next: DispatchIntentRecord = {
                ...current, state, updatedAtMs: Date.now(),
                ...(patch.detail === undefined ? {} : { detail: patch.detail }),
            }
            if (patch.dialogue !== undefined) next.dialogue = patch.dialogue
            if (patch.clearDialogue === true) delete next.dialogue
            this.store.set(key, next)
        } catch { /* a dispatch-state write failure must never affect routing */ }
    }
    /** D2 (#102): a Brain trigger is delivered unless it is still handed off to Dialogue. */
    private markBrainDispatchDelivered(triggerIds: readonly string[]): void {
        for (const triggerId of triggerIds) {
            const intent = this.store.get(KV.router.dispatchIntent(triggerId))
            if (intent === undefined) continue
            this.clearQueueRetry('brain-trigger', triggerId)
            if (intent.dialogue !== undefined) continue
            this.updateDispatchIntent(triggerId, 'delivered')
        }
    }
    /** D2 (#102): one complete Dialogue chat batch settles every trigger it consumed. */
    private markDialogueDispatchDelivered(triggerIds: readonly string[]): void {
        for (const triggerId of triggerIds) {
            const intent = this.store.get(KV.router.dispatchIntent(triggerId))
            if (intent === undefined) continue
            this.clearQueueRetry('dialogue-chat', triggerId)
            this.updateDispatchIntent(triggerId, 'delivered', { clearDialogue: true })
        }
    }
    /** D2 (#102): a crash after the Outbox receipt exists must not replay an already-answered chat turn. */
    private dialogueDispatchReachedOutbox(triggerId: string): boolean {
        const legacyReceiptId = `dialogue:${triggerId}`
        const recorded = this.store.get(KV.router.dispatchIntent(triggerId))?.dialogue?.receiptId
        // D2 (#117): a debounced batch writes its receipt id onto every consumed intent; only fall back to the
        // per-trigger legacy id when no batch receipt was recorded.
        const receiptIds = recorded === undefined || recorded === legacyReceiptId
            ? [legacyReceiptId] : [recorded, legacyReceiptId]
        return receiptIds.some(receiptId => this.store.receipts.get(receiptId) !== undefined
            || this.store.receipts.get(dialogueBubbleReceiptId(receiptId, 0)) !== undefined)
    }
    private clearQueueRetry(kind: QueueRetryKind, payloadId: string): void {
        const id = this.queueRetryId(kind, payloadId)
        this.clearQueueRetryTimer(id)
        if (this.store.get(KV.router.retryQueue(id)) !== undefined) this.store.delete(KV.router.retryQueue(id))
    }
    private clearQueueRetryTimer(id: string): void {
        const timer = this.queueRetryTimers?.get(id)
        if (timer !== undefined) { clearTimeout(timer); this.queueRetryTimers?.delete(id) }
    }
    private scheduleQueueRetry(id: string, retryAtMs: number): void {
        this.clearQueueRetryTimer(id)
        const timer = setTimeout(() => {
            this.queueRetryTimers.delete(id)
            if (!this.closing()) this.processQueueRetry(id)
        }, Math.max(0, retryAtMs - Date.now()))
        timer.unref?.()
        this.queueRetryTimers?.set(id, timer)
    }
    /**
     * D2 (#104): persist one queue-refused dispatch and schedule bounded exponential backoff. Re-deferring an already
     * stored record without `retrying` is idempotent (a duplicate event never burns an attempt); a retry attempt that
     * is refused again increments the attempt and eventually becomes a durable dead letter with a router trace.
     */
    private deferQueueRetry(input: {
        kind: QueueRetryKind
        role: 'brain' | 'dialogue'
        logicalSessionId: string
        lane?: string
        payloadId: string
        payload?: Record<string, unknown>
        maxAttempts?: number
        createdAtMs?: number
        expiresAtMs?: number
        lastError?: string
    }, retrying: boolean): 'retry' | 'dead_letter' {
        const id = this.queueRetryId(input.kind, input.payloadId)
        const now = Date.now()
        const existing = this.store.get(KV.router.retryQueue(id))
        const maxAttempts = existing?.maxAttempts ?? input.maxAttempts ?? QUEUE_RETRY_MAX_ATTEMPTS
        const attempts = existing === undefined ? 1 : retrying ? existing.attempts + 1 : existing.attempts
        if (attempts > maxAttempts) {
            const dead: DeadLetterRecord = {
                schema_version: 1, id, kind: input.kind, payloadId: input.payloadId,
                logicalSessionId: input.logicalSessionId, attempts, reason: 'QUEUE_RETRY_EXHAUSTED',
                ...(existing?.payload === undefined && input.payload === undefined ? {} : { payload: existing?.payload ?? input.payload }),
                at: new Date(now).toISOString(),
            }
            this.clearQueueRetryTimer(id)
            this.store.delete(KV.router.retryQueue(id))
            this.store.set(KV.router.deadLetter(id), dead)
            this.traceRouter('queue-dead-letter', {
                retryId: id, queueKind: input.kind, payloadId: input.payloadId,
                logicalSessionId: input.logicalSessionId, attempts, reason: dead.reason,
            })
            return 'dead_letter'
        }
        const createdAtMs = existing?.createdAtMs ?? input.createdAtMs ?? now
        const expiresAtMs = existing?.expiresAtMs ?? input.expiresAtMs
            ?? (input.kind === 'dialogue-chat' ? createdAtMs + DIALOGUE_DISPATCH_WINDOW_MS : undefined)
        const delay = Math.min(QUEUE_RETRY_MAX_DELAY_MS, QUEUE_RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1))
        const nextRetryAtMs = existing !== undefined && !retrying ? existing.nextRetryAtMs : now + delay
        const record: QueueRetryRecord = {
            schema_version: 1, id, kind: input.kind, role: input.role, logicalSessionId: input.logicalSessionId,
            ...((existing?.lane ?? input.lane) === undefined ? {} : { lane: existing?.lane ?? input.lane }),
            payloadId: input.payloadId,
            ...(existing?.payload === undefined && input.payload === undefined ? {} : { payload: existing?.payload ?? input.payload }),
            attempts, maxAttempts, createdAtMs, firstFailedAtMs: existing?.firstFailedAtMs ?? now, nextRetryAtMs,
            ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
            ...((existing?.lastError ?? input.lastError) === undefined ? {} : { lastError: existing?.lastError ?? input.lastError }),
        }
        this.store.set(KV.router.retryQueue(id), record)
        this.scheduleQueueRetry(id, nextRetryAtMs)
        this.traceRouter('queue-retry-scheduled', {
            retryId: id, queueKind: input.kind, role: input.role, payloadId: input.payloadId,
            logicalSessionId: input.logicalSessionId, attempts, maxAttempts, nextRetryAtMs,
        })
        return 'retry'
    }
    private deadLetterQueueRetry(record: QueueRetryRecord, reason: string): void {
        this.clearQueueRetryTimer(record.id)
        this.store.delete(KV.router.retryQueue(record.id))
        const dead: DeadLetterRecord = {
            schema_version: 1, id: record.id, kind: record.kind, payloadId: record.payloadId,
            logicalSessionId: record.logicalSessionId, attempts: record.attempts, reason,
            ...(record.payload === undefined ? {} : { payload: record.payload }),
            at: new Date().toISOString(),
        }
        this.store.set(KV.router.deadLetter(record.id), dead)
        this.traceRouter('queue-dead-letter', {
            retryId: record.id, queueKind: record.kind, payloadId: record.payloadId,
            logicalSessionId: record.logicalSessionId, attempts: record.attempts, reason,
        })
    }
    private expireDialogueDispatch(record: QueueRetryRecord): void {
        this.clearQueueRetry('dialogue-chat', record.payloadId)
        this.updateDispatchIntent(record.payloadId, 'expired', { detail: 'DIALOGUE_DISPATCH_WINDOW_EXPIRED' })
        this.traceRouter('dialogue-dispatch-expired', {
            triggerId: record.payloadId, logicalSessionId: record.logicalSessionId,
            ageMs: Date.now() - record.createdAtMs, windowMs: DIALOGUE_DISPATCH_WINDOW_MS,
        })
    }
    /** D2 (#117): every ordinary Dialogue chat (Router chat or Brain→Dialogue handoff) expires five minutes after receipt. */
    private dialogueChatExpired(record: QueueRetryRecord): boolean {
        const expiresAtMs = record.expiresAtMs ?? record.createdAtMs + DIALOGUE_DISPATCH_WINDOW_MS
        return Date.now() >= expiresAtMs
    }
    private processQueueRetry(id: string): void {
        const record = this.store.get(KV.router.retryQueue(id))
        if (record === undefined) return
        if (record.kind === 'dialogue-chat') {
            if (this.dialogueDispatchReachedOutbox(record.payloadId)) {
                this.clearQueueRetry('dialogue-chat', record.payloadId)
                this.markDialogueDispatchDelivered([record.payloadId])
                return
            }
            if (this.dialogueChatExpired(record)) {
                this.expireDialogueDispatch(record)
                return
            }
        }
        try {
            if (record.kind === 'brain-trigger') {
                if (this.isSettledDecision(record.payloadId)) {
                    this.clearQueueRetry('brain-trigger', record.payloadId)
                    this.updateDispatchIntent(record.payloadId, 'delivered')
                    return
                }
                this.enqueuePendingBrain(record.logicalSessionId, record.payloadId)
                return
            }
            if (record.kind === 'brain-callback') {
                const payload = record.payload ?? {}
                const callback = payload.callback as unknown as BrainCallback | undefined
                const originTriggerId = typeof payload.originTriggerId === 'string' ? payload.originTriggerId : ''
                const origin = originTriggerId === '' ? undefined : this.store.triggers.get(originTriggerId)
                if (callback === undefined || origin === undefined) {
                    this.deadLetterQueueRetry(record, 'BRAIN_CALLBACK_PAYLOAD_MISSING')
                    return
                }
                const wake = payload.wake as { key: Key<unknown>; value: unknown } | undefined
                this.enqueueBrainCallback(callback, origin, {
                    retryRecordId: record.id,
                    ...(wake === undefined ? {} : { wake }),
                    ...(callback.resultDeliveryText === undefined
                        ? callback.gatedFile === true ? { trace: { gated: true } } : {}
                        : { trace: { result: true } }),
                })
                return
            }
            if (record.kind === 'dialogue-chat') {
                const trigger = this.store.triggers.get(record.payloadId)
                if (trigger === undefined) {
                    this.deadLetterQueueRetry(record, 'TRIGGER_MISSING')
                    this.updateDispatchIntent(record.payloadId, 'dead_letter', { detail: 'DIALOGUE_TRIGGER_MISSING' })
                    return
                }
                const payload = record.payload ?? {}
                const handoff = payload.handoff as unknown as DialogueHandoff | undefined
                this.enqueueDialogue(trigger, payload.clarification === true, handoff, payload.bypass === true, record.id)
                return
            }
            if (record.kind === 'dialogue-notice') {
                const job = (record.payload ?? {}).job as unknown as DialogueJob | undefined
                if (job === undefined) {
                    this.deadLetterQueueRetry(record, 'DIALOGUE_NOTICE_PAYLOAD_MISSING')
                    return
                }
                this.enqueueImmediateDialogueJob(job, { kind: 'dialogue-notice', retryRecordId: record.id })
            }
        } catch (error) {
            this.traceRouter('queue-retry-failed', {
                retryId: record.id, queueKind: record.kind, payloadId: record.payloadId, error: taskErrorCode(error),
            })
            const deferred = this.deferQueueRetry({
                kind: record.kind, role: record.role, logicalSessionId: record.logicalSessionId,
                ...(record.lane === undefined ? {} : { lane: record.lane }), payloadId: record.payloadId,
                ...(record.payload === undefined ? {} : { payload: record.payload }),
                maxAttempts: record.maxAttempts, createdAtMs: record.createdAtMs,
                ...(record.expiresAtMs === undefined ? {} : { expiresAtMs: record.expiresAtMs }),
                lastError: taskErrorCode(error),
            }, true)
            if (deferred === 'dead_letter' && record.kind === 'brain-trigger') {
                this.removePendingTrigger(record.logicalSessionId, record.payloadId)
                this.updateDispatchIntent(record.payloadId, 'dead_letter', { detail: 'BRAIN_QUEUE_RETRY_EXHAUSTED' })
            }
        }
    }
    /** D2 (#104): re-arm every durable queue retry at startup (and expire an already-overdue Dialogue chat). */
    private recoverQueueRetries(): void {
        for (const key of this.store.keys(KV.router.retryQueue.prefix)) {
            const id = key.slice(KV.router.retryQueue.prefix.length)
            if (id === '') continue
            try {
                const record = this.store.get(KV.router.retryQueue(id))
                if (record === undefined) continue
                if (record.kind === 'dialogue-chat') {
                    if (this.dialogueDispatchReachedOutbox(record.payloadId)) {
                        this.clearQueueRetry('dialogue-chat', record.payloadId)
                        this.markDialogueDispatchDelivered([record.payloadId])
                        continue
                    }
                    if (this.dialogueChatExpired(record)) {
                        this.expireDialogueDispatch(record)
                        continue
                    }
                }
                this.scheduleQueueRetry(id, record.nextRetryAtMs)
            } catch (error) {
                this.traceRouter('queue-retry-recovery-failed', { retryId: id, error: taskErrorCode(error) })
            }
        }
    }
    /** D2 (#102): re-drive received-but-unfinished dispatch intents after a restart without re-ingesting the event. */
    private recoverDispatchIntents(): void {
        for (const key of this.store.keys(KV.router.dispatchIntent.prefix)) {
            try {
                const intent = this.store.get(KV.router.dispatchIntent(key.slice(KV.router.dispatchIntent.prefix.length)))
                if (intent === undefined || typeof intent.triggerId !== 'string') continue
                if (intent.state === 'delivered' || intent.state === 'expired' || intent.state === 'dead_letter') continue
                const trigger = this.store.triggers.get(intent.triggerId)
                if (trigger === undefined) {
                    this.updateDispatchIntent(intent.triggerId, 'dead_letter', { detail: 'DISPATCH_TRIGGER_MISSING' })
                    this.traceRouter('dispatch-intent-dead-letter', { triggerId: intent.triggerId, reason: 'TRIGGER_MISSING' })
                    continue
                }
                // A precise approval reference is a product action, not a chat turn. A crash between the committed receive
                // and afterReceive must consume/revoke the approval on recovery too, not silently mark it delivered.
                const approval = trigger.meta?.approval
                if (approval !== null && typeof approval === 'object' && typeof (approval as { id?: unknown }).id === 'string') {
                    this.handleApproval(trigger, approval as { id: string; decision?: unknown })
                    this.updateDispatchIntent(trigger.id, 'delivered')
                    continue
                }
                const dialogue = intent.dialogue
                if (dialogue !== undefined) {
                    if (this.dialogueDispatchReachedOutbox(intent.triggerId)) {
                        this.markDialogueDispatchDelivered([intent.triggerId])
                        continue
                    }
                    if (Date.now() - intent.createdAtMs >= DIALOGUE_DISPATCH_WINDOW_MS) {
                        this.clearQueueRetry('dialogue-chat', intent.triggerId)
                        this.updateDispatchIntent(intent.triggerId, 'expired', { detail: 'DIALOGUE_DISPATCH_WINDOW_EXPIRED' })
                        this.traceRouter('dialogue-dispatch-expired', {
                            triggerId: intent.triggerId, logicalSessionId: dialogue.logicalSessionId,
                            ageMs: Date.now() - intent.createdAtMs, windowMs: DIALOGUE_DISPATCH_WINDOW_MS,
                        })
                        continue
                    }
                    const handoff = dialogue.handoff as unknown as DialogueHandoff | undefined
                    if (!this.enqueueDialogue(trigger, dialogue.clarification, handoff, dialogue.bypass) && dialogue.bypass) {
                        this.enqueueBrain(trigger)
                    }
                    continue
                }
                if (intent.role === 'dialogue') {
                    if (this.dialogueDispatchReachedOutbox(intent.triggerId)) {
                        this.markDialogueDispatchDelivered([intent.triggerId])
                        continue
                    }
                    if (Date.now() - intent.createdAtMs >= DIALOGUE_DISPATCH_WINDOW_MS) {
                        this.clearQueueRetry('dialogue-chat', intent.triggerId)
                        this.updateDispatchIntent(intent.triggerId, 'expired', { detail: 'DIALOGUE_DISPATCH_WINDOW_EXPIRED' })
                        this.traceRouter('dialogue-dispatch-expired', {
                            triggerId: intent.triggerId, logicalSessionId: intent.logicalSessionId,
                            ageMs: Date.now() - intent.createdAtMs, windowMs: DIALOGUE_DISPATCH_WINDOW_MS,
                        })
                        continue
                    }
                    this.enqueueDialogue(trigger, intent.needsClarification)
                    continue
                }
                if (intent.role === 'brain') {
                    if (this.isSettledDecision(intent.triggerId)) {
                        this.clearQueueRetry('brain-trigger', intent.triggerId)
                        this.updateDispatchIntent(intent.triggerId, 'delivered')
                        continue
                    }
                    // recoverPendingBrain() runs first and may already have queued this trigger; do not enqueue it twice.
                    if (this.queuedBrainTriggers.has(intent.triggerId)) continue
                    this.enqueueBrain(trigger)
                    continue
                }
                this.updateDispatchIntent(intent.triggerId, 'delivered')
            } catch (error) {
                this.traceRouter('dispatch-intent-recovery-failed', { key, error: taskErrorCode(error) })
            }
        }
    }
    /**
     * #78 T03 (D3): before #47 D5, a local delegated Worker that reported `failed` could leave its ticket open forever
     * (`person/failed` waiting state) and occupy later private-conversation routing. In local deployment mode only, end
     * those historical zombies as the executor's `failed` outcome, like a new failed local report (D5): the failed end
     * neither wakes Brain nor queues a stale user notice or status_only seal, and a repository ticket or direct owner
     * keeps its old failure/retry semantics. Idempotent: ended tickets leave `open()`, so a repeated start does nothing.
     */
    private reconcileStaleFailedLocalTickets(): void {
        if (!this.setup.configured() || this.setup.deployment.mode !== 'local') return
        for (const ticket of this.store.tickets.open()) {
            if (ticket.ended !== undefined || ticket.execution?.backend !== 'local') continue
            const latest = ticket.assignments.at(-1)
            if (latest === undefined || (latest.mode ?? 'delegated') !== 'delegated' || latest.report?.state !== 'failed') continue
            try {
                this.engine.endTicketByExecutor(ticket.id, 'failed', 'staleLocalWorkerFailure')
                this.traceRouter('stale-failed-ticket-reconciled', {
                    ticketId: ticket.id, assignmentId: latest.id, backend: 'local', outcome: 'failed',
                })
            } catch (error) {
                this.traceRouter('stale-failed-ticket-reconcile-failed', { ticketId: ticket.id, code: taskErrorCode(error) })
            }
        }
    }
    private schedulePendingRetry(logicalSessionId: string, retryAt: number): void {
        const previous = this.pendingRetryTimers.get(logicalSessionId)
        if (previous !== undefined) clearTimeout(previous)
        const timer = setTimeout(() => {
            this.pendingRetryTimers.delete(logicalSessionId)
            if (!this.closing()) this.enqueuePendingBrain(logicalSessionId)
        }, Math.max(0, retryAt - Date.now()))
        timer.unref?.()
        this.pendingRetryTimers.set(logicalSessionId, timer)
    }
    private enqueuePendingBrain(logicalSessionId: string, retryingTriggerId?: string): void {
        if (this.closing()) return
        const records = this.pruneSettledPendingTriggers(logicalSessionId)
        const now = Date.now()
        const future = records.map(record => Date.parse(record.nextRetryAt ?? '')).filter(time => Number.isFinite(time) && time > now)
        if (future.length > 0) this.schedulePendingRetry(logicalSessionId, Math.min(...future))
        const due = records.filter(record => record.attempts <= BRAIN_PENDING_MAX_RETRIES
            && (record.nextRetryAt === undefined || Date.parse(record.nextRetryAt) <= now))
        let base: BrainJob | undefined
        for (const record of due) {
            if (this.queuedBrainTriggers.has(record.triggerId)) continue
            const trigger = this.store.triggers.get(record.triggerId)
            if (trigger === undefined || trigger.channel === undefined) continue
            // #101 D1: user triggers are queued on the trigger lane; callbacks are consumed from a separate lane.
            const queued = this.immediateQueues.enqueue('brain', logicalSessionId, { id: trigger.id, at: Date.parse(record.at) || Date.now() }, BRAIN_TRIGGER_LANE)
            if (!queued.accepted) {
                this.traceRouter('brain-queue-refused', { logical: logicalSessionId, triggerId: trigger.id, code: queued.code ?? 'unknown' })
                const deferred = this.deferQueueRetry({
                    kind: 'brain-trigger', role: 'brain', logicalSessionId, lane: BRAIN_TRIGGER_LANE, payloadId: trigger.id,
                    payload: { triggerId: trigger.id }, maxAttempts: QUEUE_RETRY_MAX_ATTEMPTS, createdAtMs: Date.now(),
                }, retryingTriggerId === trigger.id)
                if (deferred === 'dead_letter') {
                    // D2 (#104): a permanently refused Brain trigger is removed from the pending ledger so a restart
                    // cannot revive it; the durable dead letter is the auditable stop.
                    this.removePendingTrigger(logicalSessionId, trigger.id)
                    this.updateDispatchIntent(trigger.id, 'dead_letter', { detail: 'BRAIN_QUEUE_RETRY_EXHAUSTED' })
                    this.traceRouter('brain-queue-dead-letter', { logical: logicalSessionId, triggerId: trigger.id })
                } else {
                    this.updateDispatchIntent(trigger.id, 'queued')
                }
                continue
            }
            this.clearQueueRetry('brain-trigger', trigger.id)
            this.updateDispatchIntent(trigger.id, 'queued')
            this.queuedBrainTriggers.add(trigger.id)
            base ??= this.makeBrainJob(trigger, logicalSessionId)
            this.roleScopes.set(logicalSessionId, base.scope)
        }
        if (base === undefined) return
        this.traceRouter('brain-enqueued', { logical: logicalSessionId, triggerIds: due.map(record => record.triggerId) })
        this.schedule(`brain:${logicalSessionId}`, async () => {
            const batch = this.immediateQueues.next('brain', logicalSessionId, BRAIN_TRIGGER_LANE)
            if (batch === undefined) return
            const job = this.batchBrainJob(base!, batch.items.map(item => item.id))
            let decided = false
            try {
                if (job !== undefined) { await this.brainTurn(job); decided = true }
            } catch (error) {
                if (job !== undefined) await this.retryPendingBrainJob(job, error)
                this.ctx.logger.warn('dsh-superagent: Brain batch failed for %s: %s', logicalSessionId, String(error))
            } finally {
                this.immediateQueues.complete('brain', logicalSessionId, batch.batchId, BRAIN_TRIGGER_LANE)
                // #101 D1: keep each trigger reserved while it runs and release it only after its turn completed or was
                // released for retry; releasing at dequeue let a rescan enqueue the same trigger a second time.
                for (const item of batch.items) this.queuedBrainTriggers.delete(item.id)
            }
            if (decided && job !== undefined) this.markBrainDispatchDelivered(job.triggers.map(trigger => trigger.id))
        })
    }
    private async retryPendingBrainJob(job: BrainJob, error: unknown): Promise<void> {
        const unresolved = job.triggers.filter(trigger => !job.decisionResults.has(trigger.id))
        if (unresolved.length === 0) return
        this.bumpRoleGeneration(job.logicalSessionId, 'brain decision failed; discard stale transcript')
        const at = Date.now()
        const records = this.pendingTriggerRecords(job.logicalSessionId)
        let nextRetryAt = Number.POSITIVE_INFINITY
        const updated = records.map(record => {
            if (!unresolved.some(trigger => trigger.id === record.triggerId)) return record
            const attempts = record.attempts + 1
            const next = attempts <= BRAIN_PENDING_MAX_RETRIES
                ? new Date(at + BRAIN_RETRY_BASE_MS * 2 ** (attempts - 1)).toISOString() : undefined
            if (next !== undefined) nextRetryAt = Math.min(nextRetryAt, Date.parse(next))
            return { triggerId: record.triggerId, at: record.at, attempts,
                lastError: taskErrorCode(error), ...(next === undefined ? {} : { nextRetryAt: next }) }
        })
        this.store.set(KV.router.pendingTriggers(job.logicalSessionId), updated)
        this.touchRoleActivity(job.logicalSessionId)
        if (Number.isFinite(nextRetryAt)) this.schedulePendingRetry(job.logicalSessionId, nextRetryAt)
    }
    /** Consume or revoke the referenced approval for the ticket ledger's current owner, then say so privately. */
    private handleApproval(trigger: Trigger, approval: { id: string; decision?: unknown }): void {
        const channel = trigger.channel
        if (channel === undefined) return
        const request = this.approvals.get(approval.id)
        let status: 'approved' | 'rejected' | 'invalid' = 'invalid'
        if (request?.action === MYFISH_FILE_UPLOAD_ACTION) {
            const fileDecision = this.channelPolicyHealthy ? consumeMyFishFileApproval({
                store: this.store, approvals: this.approvals, outbox: this.outbox, trigger, approvalId: request.id,
                decision: approval.decision === 'reject' ? 'reject' : 'approve', ownerId: this.managementOwnerId(),
                policy: () => this.channelPolicySource?.(),
            }) : { ok: false as const, code: 'CHANNEL_POLICY_UNAVAILABLE' }
            status = fileDecision.ok ? fileDecision.status : 'invalid'
            if (!fileDecision.ok) this.ctx.logger.warn('dsh-superagent: file approval %s not consumed: %s', request.id, fileDecision.code)
            // D4 (#59/#103): approval only queues the one Outbox file intent; the summary advances to `file_sent` only
            // when the Outbox durable receipt explicitly settles `sent`.
            if (fileDecision.ok && fileDecision.status === 'approved') {
                this.updateRecentTicketSummaryState(request.ticketId, 'queued', request.fileDelivery?.filename)
            }
        } else if (request !== undefined && approval.decision === 'reject') {
            this.approvals.revoke(request.id)
            status = 'rejected'
        } else if (request !== undefined) {
            const consumed = this.consumeApproval(request.id, {
                replyRef: request.id, approvalRef: request.id, ticketId: request.ticketId, assignmentId: request.assignmentId,
                ownerEpoch: request.ownerEpoch, argsDigest: request.argsDigest, target: request.target, audience: request.audience,
                action: request.action, scope: request.scope, recipient: request.recipient, manifestDigest: request.manifestDigest,
            })
            status = consumed.ok ? 'approved' : 'invalid'
            if (!consumed.ok) this.ctx.logger.warn('dsh-superagent: approval %s not consumed: %s', request.id, consumed.code)
        }
        // B06 (§5 C04.2): the control action persisted above completes regardless of expression; the status
        // sentence is the Dialogue role's only natural expression, with a fixed desensitized fallback. An
        // expression failure never re-consumes or revokes the action.
        this.enqueueApprovalStatus(trigger, channel, approval.id, status)
    }
    /** Expresses a persisted approval outcome through the Dialogue closed schema; the fixed text is mouth-failure-only. */
    private enqueueApprovalStatus(trigger: Trigger, channel: ChannelRef, approvalId: string, status: 'approved' | 'rejected' | 'invalid'): void {
        const audience: 'group' | 'private' = channel.address.kind === 'private' ? 'private' : 'group'
        const logical = `dialogue:${audience}:${channel.thread}`
        const notice = { kind: 'approval_status', approval: approvalId.slice(0, 8), status }
        const fallback = status === 'approved' ? '审批已通过。' : status === 'rejected' ? '审批已拒绝。' : '审批未生效。'
        const job: DialogueJob = {
            trigger, logicalSessionId: logical, scope: `qq:${audience}:${channel.thread}`,
            audience, generation: this.sessionGeneration(logical), receiptId: key('approval-status', approvalId, trigger.id), kind: 'notice',
            prompt: `用一句自然的日常口语（跟对方说同一种语言）把下面这个审批结果告诉对方，就像随口说一声那样。${DIALOGUE_NOTICE_CONSTRAINTS}不要补充编号、结论或额外信息。\n${JSON.stringify(notice)}`,
            fallbackText: fallback, channel
        }
        this.enqueueImmediateDialogueJob(job, { kind: 'dialogue-notice' })
    }
    /** Persist and schedule all currently due undecided triggers for one Brain conversation. */
    private enqueueBrain(trigger: Trigger, freshMessage = false): void {
        const channel = trigger.channel
        if (channel === undefined) return
        const audience: 'group' | 'private' = channel.address.kind === 'private' ? 'private' : 'group'
        const logical = `brain:${audience}:${channel.thread}`
        if (freshMessage) this.resetExhaustedPendingTriggers(logical)
        this.persistPendingTrigger(logical, trigger)
        // D2 (#102): the durable pending trigger is the recoverable task registration; a Jev fallback clears any
        // previous Dialogue handoff marker so the Brain turn owns the final delivery state.
        this.updateDispatchIntent(trigger.id, 'queued', { clearDialogue: true })
        this.recordRoleHistory(logical, { id: trigger.id, at: trigger.at, kind: 'user', text: trigger.text })
        if (audience === 'private') this.privateThreadOwners.set(channel.thread, trigger.actor.id)
        const scope = this.roleScope(trigger)
        this.roleScopes.set(logical, scope)
        this.traceRouter('brain-enqueued', { logical, triggerId: trigger.id })
        this.enqueuePendingBrain(logical)
    }
    private wakeBrainForEvent(event: { type: string; data: Record<string, unknown> }): void {
        try {
            if (this.setup.deployment.mode !== 'local') return
            const ticketId = typeof event.data.ticketId === 'string' ? event.data.ticketId : ''
            const ticket = this.store.tickets.get(ticketId)
            if (ticket === undefined) return
            // #47 D6: a failed ticket ends automatically (`automatic: true`) and must not wake Brain a second time; the
            // `assignment.reported` failed branch below already handled the single notification.
            if (event.type === 'ticket.ended' && (ticket.ended?.outcome === 'failed' || event.data.automatic === true)) return
            const origin = this.store.triggers.get(ticket.origin.triggerId)
            const channel = ticket.taskChannel ?? origin?.channel
            if (origin === undefined || channel === undefined) return
            const assignment = event.type === 'assignment.reported' && typeof event.data.assignmentId === 'string'
                ? ticket.assignments.find(item => item.id === event.data.assignmentId)
                : runningAssignment(ticket) ?? latestAssignment(ticket)
            if (assignment === undefined || assignment.mode !== 'delegated') return
            let callback: BrainCallback | undefined
            if (event.type === 'assignment.reported') {
                const report = assignment.report
                const attention = ticket.attention !== undefined
                const state = attention ? 'human_action' : String(event.data.state ?? report?.state ?? '')
                // #48 D7/D8: a ready result is closed by the ONE delivery path. A report with a sealed document is handled
                // by the `artifact_publish` effect → `onArtifactPublished`; a summary-only short result is handed to the
                // controlled `result_delivery` callback here directly. Neither sends the legacy `report:` progress notice.
                if (state === 'ready') {
                    if (event.data.hasDocument === true) return
                    const deliveryText = resolveReportDeliveryText(report)
                    if (report !== undefined && report.state === 'ready') {
                        const audience: 'private' | 'group' = channel.address.kind === 'private' ? 'private' : 'group'
                        if (isShortTaskResult(deliveryText)) {
                            this.deliverShortResult(ticket, channel, origin, assignment, report, deliveryText)
                            this.recordRecentTicketSummary(ticket, channel, 'queued', {
                                summary: sanitizeResultDeliveryText(deliveryText, 300, { audience }),
                            })
                            return
                        }
                        // D3 (#58): a long summary-only result (no document) still speaks a bounded <=1000-char
                        // conclusion through result_delivery and keeps the full text silently sealed in the console.
                        const conclusion = sanitizeResultDeliveryText(deliveryText, 1000, { audience })
                        if (conclusion !== '') {
                            this.deliverShortResult(ticket, channel, origin, assignment, report, conclusion, true)
                            this.recordRecentTicketSummary(ticket, channel, 'sealed_silent', {
                                summary: sanitizeResultDeliveryText(deliveryText, 300, { audience }),
                            })
                            this.traceRouter('chat-silent-seal', { ticketId: ticket.id, summaryOnly: true })
                            return
                        }
                    }
                }
                if (!attention && state !== 'ready' && state !== 'blocked' && state !== 'failed') return
                const eventId = `report:${ticket.id}:${assignment.id}:${String(report?.revision ?? report?.at ?? assignment.endedAt ?? assignment.startedAt ?? '')}`
                // #47 D6: the raw failure summary is classified to a fixed de-identified category; the raw text never leaves.
                const failed = state === 'failed'
                const failureCategory = failed ? classifyWorkerFailure(report?.summary) : undefined
                callback = {
                    eventId, ticketId: ticket.id, assignmentId: assignment.id, state, channel,
                    summary: failed ? '任务执行失败' : state === 'ready' ? '任务已产出结果，等待交付'
                        : state === 'blocked' ? '任务被阻塞，需要人工处理' : '任务需要人工操作',
                    ...(failureCategory === undefined ? {} : { failureCategory }),
                    ...(attention ? { nextAction: '请查看并处理待确认问题' } : {}),
                    ...(typeof event.data.documentKind === 'string' ? { documentKind: event.data.documentKind }
                        : report?.document?.kind === undefined ? {} : { documentKind: report.document.kind }),
                }
            } else if (event.type === 'ticket.ended') {
                if (ticket.ended === undefined || assignment.report?.state === 'ready') return
                callback = {
                    eventId: `ended:${ticket.id}:${ticket.ended.at}`, ticketId: ticket.id, assignmentId: assignment.id,
                    state: 'ended', summary: '任务已结束', nextAction: '查看任务记录', channel,
                    ...(assignment.report?.document?.kind === undefined ? {} : { documentKind: assignment.report.document.kind }),
                }
            } else return
            const key = KV.router.brainWake(callback.eventId)
            if (this.store.get(key) !== undefined) return
            // D2 (#104): the dedupe key is written only after the callback is queued (or a durable retry record exists),
            // so a refused callback can never be hidden by an already-written wake key.
            this.enqueueBrainCallback(callback, origin, { wake: {
                key, value: { schema_version: 1, at: new Date().toISOString(), kind: event.type === 'ticket.ended' ? 'ended' : 'report' },
            } })
        } catch (error) {
            this.traceRouter('brain-wake-failed', { type: event.type, error: String(error) })
        }
    }
    /**
     * D2 (#104): register one Worker-callback Brain turn on its own lane. A full lane writes a durable retry record
     * instead of dropping the callback; the optional wake key is only written once that registration succeeds.
     */
    private enqueueBrainCallback(callback: BrainCallback, origin: Trigger,
        options: { wake?: { key: Key<unknown>; value: unknown }; retryRecordId?: string; trace?: Record<string, unknown>; refusedTrace?: string } = {}): boolean {
        const audience: 'group' | 'private' = callback.channel.address.kind === 'private' ? 'private' : 'group'
        const logical = `brain:${audience}:${callback.channel.thread}`
        const queued = this.immediateQueues.enqueue('brain', logical, { id: callback.eventId, at: Date.now() }, BRAIN_CALLBACK_LANE)
        if (!queued.accepted) {
            this.traceRouter(options.refusedTrace ?? 'brain-callback-queue-refused', { logical, eventId: callback.eventId, code: queued.code ?? 'unknown' })
            const deferred = this.deferQueueRetry({
                kind: 'brain-callback', role: 'brain', logicalSessionId: logical, lane: BRAIN_CALLBACK_LANE,
                payloadId: callback.eventId,
                payload: { callback, originTriggerId: origin.id, ...(options.wake === undefined ? {} : { wake: options.wake }) },
                maxAttempts: QUEUE_RETRY_MAX_ATTEMPTS, createdAtMs: Date.now(),
            }, options.retryRecordId !== undefined)
            if (deferred === 'retry') {
                this.traceRouter('brain-callback-queue-deferred', { logical, eventId: callback.eventId, ticketId: callback.ticketId })
                if (options.wake !== undefined) this.store.set(options.wake.key, options.wake.value)
                return true
            }
            return false
        }
        this.clearQueueRetry('brain-callback', callback.eventId)
        this.startBrainCallbackJob(callback, origin, logical, options.trace ?? {})
        if (options.wake !== undefined) this.store.set(options.wake.key, options.wake.value)
        return true
    }
    private startBrainCallbackJob(callback: BrainCallback, origin: Trigger, logical: string, trace: Record<string, unknown>): void {
        const job: BrainJob = {
            trigger: origin, triggers: Object.freeze([origin]), scope: this.roleScope({ ...origin, channel: callback.channel }), logicalSessionId: logical,
            decided: false, terminal: false, decisionResults: new Map(), generation: this.sessionGeneration(logical), control: false, callback,
        }
        this.roleScopes.set(logical, job.scope)
        this.traceRouter('brain-callback-enqueued', { logical, eventId: callback.eventId, ticketId: callback.ticketId, ...trace })
        this.schedule(`brain:${logical}`, async () => {
            const batch = this.immediateQueues.next('brain', logical, BRAIN_CALLBACK_LANE)
            try {
                await this.brainTurn(job)
            } catch (error) {
                // #47 D6 / #48 D7: a callback turn that throws still falls back once. A result_delivery callback keeps its
                // faithful result text; every other callback gets the fixed de-identified fallback notice.
                if (job.callback?.consumed !== true) {
                    if (callback.resultDeliveryText !== undefined) this.enqueueResultDeliveryFallback(job, callback, origin)
                    else this.enqueueBrainProgressNotice(job, undefined, undefined, true, 'brain-callback-fallback')
                }
                throw error
            } finally {
                if (batch !== undefined) this.immediateQueues.complete('brain', logical, batch.batchId, BRAIN_CALLBACK_LANE)
            }
        })
    }
    private brainProgressNotify(session: string, args: {
        event_id: string; action: 'notify' | 'silent'; summary?: string; next_action?: string; workspace_update?: WorkspaceUpdateInput
    }): Record<string, unknown> {
        const job = this.brainJobs.get(session)
        if (job === undefined) throw new Error('BRAIN_JOB_MISSING')
        if (job.callback === undefined) throw new Error('BRAIN_PROGRESS_NOT_CALLBACK')
        if (args.event_id !== job.callback.eventId) throw new Error('BRAIN_PROGRESS_EVENT_MISMATCH')
        if (job.callback.consumed === true) return { refused: 'This callback event was already consumed in this turn' }
        job.callback.consumed = true
        // D10: the callback turn carries the optional progress-card patch; it is applied in this same turn, with no
        // extra LLM round, before the notify/silent expression decision.
        this.applyCallbackWorkspaceUpdate(job, args.workspace_update)
        // #48 D7: the result_delivery callback carries the short result text; notifying hands it to Dialogue for a
        // natural 1–3 (private) / 1–2 (group) relay. `silent` still records the event without a dialogue turn.
        if (job.callback.resultDeliveryText !== undefined) {
            if (args.action === 'silent') {
                this.store.set(KV.router.brainNotify(args.event_id), { schema_version: 1, at: new Date().toISOString(), kind: 'notify' })
                this.traceRouter('result-delivery-silent', { logicalSessionId: job.logicalSessionId, eventId: args.event_id })
                return { action: 'silent' }
            }
            this.enqueueResultDeliveryDialogue(job, job.callback, job.callback.resultDeliveryText, false)
            return { action: 'notify', queued: true }
        }
        if (args.action === 'silent') {
            this.store.set(KV.router.brainNotify(args.event_id), { schema_version: 1, at: new Date().toISOString(), kind: 'notify' })
            this.traceRouter('brain-progress-silent', { logicalSessionId: job.logicalSessionId, eventId: args.event_id })
            return { action: 'silent' }
        }
        const summary = sanitizeProgressText(args.summary ?? job.callback.summary, 300)
        const nextAction = args.next_action === undefined ? undefined : sanitizeProgressText(args.next_action, 200)
        this.enqueueBrainProgressNotice(job, summary, nextAction, false)
        return { action: 'notify', queued: true }
    }
    /** D10: attach one callback's ticket to its workspace card and apply the optional bounded patch. */
    private applyCallbackWorkspaceUpdate(job: BrainJob, update: WorkspaceUpdateInput | undefined): void {
        const callback = job.callback
        if (callback === undefined) return
        const ticket = this.store.tickets.get(callback.ticketId)
        const slug = ticket?.execution?.project
        if (slug === undefined || slug === 'general') return
        const existing = this.store.get(KV.workspaces.record(slug))
        if (existing === undefined) return
        const channel = callback.channel
        const visible = existing.owner === this.managementOwnerId() && (channel.address.kind === 'group'
            ? existing.audience === 'group' && existing.groupId === channel.thread
            : existing.audience === 'owner_private')
        if (!visible) return
        try {
            upsertWorkspaceLedger(this.store, slug, update ?? {}, {
                owner: this.managementOwnerId(), now: new Date().toISOString(), ticketId: callback.ticketId,
            })
        } catch (error) {
            this.traceRouter('workspace-ledger-callback-failed', { ticketId: callback.ticketId, error: String(error) })
        }
    }
    private enqueueBrainProgressNotice(job: BrainJob, summary: string | undefined, nextAction: string | undefined, fallback: boolean,
        fallbackTrace?: string): void {
        const callback = job.callback
        if (callback === undefined) return
        const key = KV.router.brainNotify(callback.eventId)
        if (this.store.get(key) !== undefined) {
            this.traceRouter('brain-progress-duplicate', { logicalSessionId: job.logicalSessionId, eventId: callback.eventId })
            return
        }
        try {
            const audience: 'group' | 'private' = callback.channel.address.kind === 'private' ? 'private' : 'group'
            const logical = `dialogue:${audience}:${callback.channel.thread}`
            const receiptId = `brain-progress:${callback.eventId}`
            // #47 D6 / #48 D10: each callback class has its own fixed, de-identified fallback and prompt instruction so a
            // failed task, a refused file delivery and a file-capability-gated long document never use the progress wording.
            const failed = callback.failureCategory !== undefined
            const failureFallback = audience === 'group' ? BRAIN_FAILURE_FALLBACK_GROUP : BRAIN_FAILURE_FALLBACK
            const fallbackText = callback.deliveryFailure ?? (callback.gatedFile ? BRAIN_FILE_GATED_FALLBACK : failed ? failureFallback : BRAIN_PROGRESS_FALLBACK)
            const failureLine = failed && audience === 'private' && callback.failureCategory !== undefined
                ? `私聊主人可附上脱敏分类：${callback.failureCategory}（不要输出原始错误、堆栈、密钥、环境变量值或绝对路径）。`
                : ''
            const gatedLine = callback.gatedFile
                ? '请告知：完整文档/附件已封存在控制台，可在「QQ 渠道」开启文件上传后再外发（不要提绝对路径或内部细节）。'
                : ''
            const receipt = callback.deliveryFailure !== undefined
                ? `文件未能发送（脱敏原因：${callback.deliveryFailure}）。请告知用户可以稍后在「QQ 渠道」检查文件上传能力后再试。`
                : ''
            const payload = {
                ticket_id: callback.ticketId,
                state: callback.state,
                summary: fallback ? fallbackText : (summary ?? callback.summary),
                ...(callback.failureCategory === undefined ? {} : { failure_category: callback.failureCategory }),
                ...(callback.deliveryFailure === undefined ? {} : { delivery_failure: callback.deliveryFailure }),
                ...(nextAction === undefined && callback.nextAction === undefined ? {} : { next_action: nextAction ?? callback.nextAction }),
                document_kind: callback.documentKind,
            }
            const instruction = failed
                ? `${fallback ? '把这条已经定好的失败说明用一句自然的日常口语转述给对方，不要添油加醋。' : '用一句自然的日常口语（跟对方说同一种语言）把下面这件事没办成的情况告诉对方。'}${failureLine}${DIALOGUE_NOTICE_CONSTRAINTS}不要输出原始错误、密钥、环境变量值或绝对路径。`
                : callback.deliveryFailure !== undefined
                    ? `用一句自然的日常口语（跟对方说同一种语言）把下面这条文件没发出去的情况告诉对方，就像随口说一声那样。${receipt}${DIALOGUE_NOTICE_CONSTRAINTS}不要补充别的事实或命令。`
                    : callback.gatedFile
                        ? `用一句自然的日常口语（跟对方说同一种语言）把下面这条文件已封存的说明告诉对方，就像随口说一声那样。${gatedLine}${DIALOGUE_NOTICE_CONSTRAINTS}`
                        : `${fallback ? '把这条已经定好的进展说明用一句自然的日常口语转述给对方，不要添油加醋。' : '用一句自然的日常口语（跟对方说同一种语言）把下面这件事的进展告诉对方，就像随手说一声那样。'}${DIALOGUE_NOTICE_CONSTRAINTS}`
            const prompt = `${instruction}\n${JSON.stringify(payload)}`
            const dialogueJob: DialogueJob = {
                trigger: job.trigger, logicalSessionId: logical, scope: job.scope, audience,
                generation: this.sessionGeneration(logical), prompt, receiptId, kind: 'notice',
                channel: callback.channel, fallbackText, captureOriginTicketId: callback.ticketId,
            }
            const registered = this.enqueueImmediateDialogueJob(dialogueJob, {
                kind: 'dialogue-notice', refusedTrace: 'brain-progress-queue-refused',
            })
            if (!registered) return
            this.store.set(key, { schema_version: 1, at: new Date().toISOString(), kind: fallback ? 'fallback' : 'notify', receipt_id: receiptId })
            this.traceRouter(fallback ? (fallbackTrace ?? 'brain-progress-fallback') : failed ? 'brain-failure-notify' : 'brain-progress-notify', {
                logicalSessionId: job.logicalSessionId, eventId: callback.eventId, receiptId,
            })
        } catch (error) {
            this.traceRouter('brain-progress-notice-failed', { logicalSessionId: job.logicalSessionId, eventId: callback.eventId, error: String(error) })
        }
    }
    private enqueueBrainLocalProjectNotice(job: BrainJob, code: string): void {
        if (job.callback !== undefined) return
        const primary = job.trigger.channel
        const channel = primary?.address.kind === 'private' ? primary : job.trigger.privateChannel
        const receiptId = `brain-project-missing:${job.trigger.id}`
        if (channel === undefined) {
            this.traceRouter('brain-project-notice-skipped', { triggerId: job.trigger.id, code, receiptId })
            return
        }
        const key = KV.router.brainProjectNotice(job.trigger.id)
        if (this.store.get(key) !== undefined) {
            this.traceRouter('brain-project-notice-duplicate', { triggerId: job.trigger.id, code, receiptId })
            return
        }
        const audience: 'group' | 'private' = channel.address.kind === 'private' ? 'private' : 'group'
        const logical = `dialogue:${audience}:${channel.thread}`
        const prompt = '把这条固定的本地项目提示用一句自然的日常口语转述给对方，不要添油加醋。' + DIALOGUE_NOTICE_CONSTRAINTS
            + '不要补充别的事实、结果、数字、路径、命令、用户原话或项目名；说明本地任务没有派发，目前没有可用的本地项目（或者这个项目暂时用不了），'
            + '需要管理员在管理面板里登记或修好“项目名 = 绝对目录”后重试。\n'
            + JSON.stringify({ kind: 'local_project_notice' })
        const dialogueJob: DialogueJob = {
            trigger: job.trigger, logicalSessionId: logical, scope: this.roleScope({ ...job.trigger, channel }), audience,
            generation: this.sessionGeneration(logical), prompt, receiptId, kind: 'notice', channel,
            fallbackText: BRAIN_PROJECT_MISSING_FALLBACK,
        }
        const registered = this.enqueueImmediateDialogueJob(dialogueJob, {
            kind: 'dialogue-notice', refusedTrace: 'brain-project-notice-queue-refused',
        })
        if (!registered) return
        this.store.set(key, { schema_version: 1, at: new Date().toISOString(), code, receipt_id: receiptId })
        this.traceRouter('brain-project-notice', { triggerId: job.trigger.id, code, receiptId })
    }
    /**
     * Arms a bounded watchdog for one awaited role turn: a driver that never reaches quiescence (a wedged `whenIdle`) is
     * cancelled after the role budget so the role's serial tail (`roleTail`) can never silently stall every later turn of
     * that logical session — the trigger's undecided state is still traced by the caller after the await settles.
     */
    private armIdleWatchdog(role: 'brain' | 'dialogue', job: { logicalSessionId: string; trigger?: Trigger }, agent: Agent): NodeJS.Timeout {
        const startedAt = Date.now()
        const timer = setTimeout(() => {
            this.traceRouter(`${role}-idle-timeout`, {
                logicalSessionId: job.logicalSessionId, triggerId: job.trigger?.id ?? null,
                elapsedMs: Date.now() - startedAt, timeoutMs: ROLE_TURN_IDLE_TIMEOUT_MS,
                reason: 'whenIdle exceeded the role turn budget; the agent driver is cancelled to release the serial role tail'
            })
            this.ctx.logger.warn('dsh-superagent: %s turn idle timeout for %s', role, job.logicalSessionId)
            try { agent.cancel({ kind: 'hook', reason: 'role-turn-idle-timeout' }) } catch { /* already settled */ }
        }, ROLE_TURN_IDLE_TIMEOUT_MS)
        timer.unref?.()
        return timer
    }
    private async brainTurn(job: BrainJob): Promise<void> {
        this.traceRouter('brain-turn-start', { logicalSessionId: job.logicalSessionId, triggerIds: job.triggers.map(trigger => trigger.id) })
        this.admission.assert(job.scope)
        this.assertSourcesCurrent(job.logicalSessionId, job.generation)
        // #57 D1: a Worker callback turn reports on an already-decided origin; it must never re-write the pending queue.
        if (job.callback === undefined) for (const trigger of job.triggers) this.persistPendingTrigger(job.logicalSessionId, trigger)
        // #46 D3: a changed Brain model signature rotates the generation before this turn opens, so the new turn
        // runs on the new model with a lightweight cross-generation handoff seed (a first observation only records it).
        const modelRotated = this.rotateRoleModelIfChanged(job.logicalSessionId, 'brain', 'brain')
        const coldRotated = job.callback === undefined && this.rotateColdRole(job.logicalSessionId, 'brain')
        const rotated = modelRotated || coldRotated
        job.generation = this.sessionGeneration(job.logicalSessionId)
        const previous = this.brainJobs.get(job.logicalSessionId)
        if (previous !== undefined) previous.terminal = true
        this.brainJobs.set(job.logicalSessionId, job)
        const callback = job.callback
        const turnBudget = this.budget(job.logicalSessionId)
        turnBudget.dispatches = 0
        turnBudget.auxDispatches = 0
        turnBudget.auxToolDispatches.clear()
        turnBudget.auxEnabled = callback === undefined
        turnBudget.argsDigest = digestOf(callback === undefined ? { trigger_id: job.trigger.id } : { event_id: callback.eventId })
        turnBudget.startedAt = Date.now()
        this.traceRouter('brain-open-start', { logicalSessionId: job.logicalSessionId, generation: job.generation })
        const now = new Date().toISOString()
        const callbackChannel = callback?.channel ?? job.trigger.channel
        const callbackAudience: 'private' | 'group' = callbackChannel?.address?.kind === 'private' ? 'private' : 'group'
        const handle = await this.roleSessions.open({
            logicalSessionId: job.logicalSessionId, role: 'brain', purpose: 'decision', ...(callback === undefined ? {} : { turn: 'progress' as const }),
            generation: job.generation, audience: callbackAudience,
            groupId: callbackChannel?.address?.kind === 'group' ? callbackChannel.thread : null, at: now,
        })
        this.traceRouter('brain-open-done', { logicalSessionId: job.logicalSessionId, agentSessionId: handle.agentSessionId })
        const agent = this.ctx.agents.get(handle.agentSessionId as SessionId)
        if (agent === undefined) throw new Error('BRAIN_AGENT_MISSING')
        const projectNames = this.configured() && this.deployment.mode === 'local'
            ? Object.keys(this.store.settings().executor.localProjects).sort() : []
        const cards = job.triggers.map(trigger => ({
            trigger_id: trigger.id, from: trigger.actor.id, at: trigger.at, channel: trigger.channel?.address?.kind ?? 'group',
            text: trigger.text.slice(0, 2000), can_create_project: this.canCreateProject({ ...job, trigger }),
            // D7: one-off questions/research default to the always-present general workspace; persistent matters may
            // use create_project. Never inject an absolute projectsRoot path.
            default_project: 'general',
        }))
        const projectContext = this.injectedContext(handle.agentSessionId, 'registered_projects', JSON.stringify(projectNames))
        const executor = this.store.settings().executor
        const bundleCatalog = [
            { id: 'fs_write', name: 'File write', description: 'Write and edit files in the ticket workspace.', minTier: 'workspace-write', requiresNetwork: false, approvalMode: 'brain' },
            { id: 'shell_exec', name: 'Shell', description: 'Run shell commands and background jobs in the ticket workspace.', minTier: 'workspace-write', requiresNetwork: false, approvalMode: 'brain' },
            { id: 'web_research', name: 'Web research', description: 'Search and fetch public web pages.', minTier: 'read-only', requiresNetwork: true, approvalMode: 'brain' },
            ...executor.customBundles.filter(bundle => bundle.enabled).map(bundle => ({
                id: bundle.id, name: bundle.name, description: bundle.description, minTier: bundle.minTier,
                requiresNetwork: bundle.requiresNetwork, approvalMode: bundle.approvalMode,
            })),
        ]
        const bundleContext = this.injectedContext(handle.agentSessionId, 'worker_bundles', JSON.stringify(bundleCatalog))
        const ledgerChannel = callback?.channel ?? job.trigger.channel
        const ledgerOwner = this.managementOwnerId()
        const ledgerViewer = ledgerChannel?.address?.kind === 'group'
            ? { owner: ledgerOwner || job.trigger.actor.id, audience: 'group' as const, groupId: ledgerChannel.thread }
            : ledgerOwner !== '' && job.trigger.actor.id === ledgerOwner
                ? { owner: ledgerOwner, audience: 'owner_private' as const }
                : undefined
        const workspaceContext = callback === undefined && ledgerViewer !== undefined
            ? this.injectedContext(handle.agentSessionId, 'workspace_ledger', renderWorkspaceLedgerForBrain(this.store, ledgerViewer))
            : ''
        const contextBlock = callback === undefined ? this.injectedContext(handle.agentSessionId, 'router_context', this.routerContextBlock(job)) : ''
        // D4 (#59): only the current audience's five most recent sanitized ticket summaries enter a decision turn.
        const recentSummaries = callback === undefined ? this.recentTicketSummaries(job.logicalSessionId) : []
        const recentSummariesContext = callback === undefined
            ? this.injectedContext(handle.agentSessionId, 'recent_ticket_summaries', recentSummaries.length === 0 ? '' : JSON.stringify(recentSummaries))
            : ''
        const seed = rotated ? this.roleHandoffSeed(job.logicalSessionId, 'brain') : ''
        const replyProjection = this.pendingBrainReplyProjection(job.logicalSessionId)
        const callbackPayload = callback === undefined ? undefined : {
            event_id: callback.eventId, ticket_id: callback.ticketId, assignment_id: callback.assignmentId,
            state: callback.state, summary: callback.summary, next_action: callback.nextAction, document_kind: callback.documentKind,
            ...(callback.failureCategory === undefined ? {} : { failure_category: callback.failureCategory }),
            ...(callback.resultDeliveryText === undefined ? {} : { result_delivery: true, result_text: sanitizeResultDeliveryText(callback.resultDeliveryText, 1000, { audience: callbackAudience }) }),
            ...(callback.gatedFile === true ? { gated_file: true } : {}),
        }
        const prompt = callback === undefined
            ? `Only decide listed trigger cards; call brain_decide with the exact trigger_id for each decision.\n${JSON.stringify(cards)}${projectContext}${bundleContext}${workspaceContext}${contextBlock}${recentSummariesContext}${seed}${replyProjection.text}`
            : `Trusted Worker callback, not a new user request. Call brain_progress_notify once with this exact event_id; do not call brain_decide or change ticket state.\n${JSON.stringify(callbackPayload)}${replyProjection.text}`
        const from = agent.session.snapshotEvents().length
        let completed = false
        const watchdog = this.armIdleWatchdog('brain', job, agent)
        try {
            // T05 (#99): the Brain sees the same controlled owner-private trigger images as the Dialogue turn.
            const imageBlocks = await this.modelImageBlocksForTriggers(job.triggers, agent)
            agent.followup(createUserMessage({ content: [{ type: 'text', text: prompt }, ...imageBlocks], source: { kind: 'user', origin: 'myfish-router' } }))
            this.traceRouter('brain-followup-sent', { logicalSessionId: job.logicalSessionId, triggerIds: job.triggers.map(trigger => trigger.id) })
            await agent.whenIdle()
            completed = true
        } finally { clearTimeout(watchdog) }
        if (job.includeMemorySummary === true) job.memorySummary = openVikingSummaryFromEvents(agent.session.snapshotEvents().slice(from))
        if (completed) this.markBrainReplyProjection(job.logicalSessionId, replyProjection.receiptIds)
        this.traceRouter('brain-idle', { logicalSessionId: job.logicalSessionId, triggerIds: job.triggers.map(trigger => trigger.id), decided: job.decided })
        if (callback !== undefined) {
            if (callback.consumed !== true) {
                // #48 D7: a Brain turn that ends without consuming a result_delivery callback must not replace the result
                // with the generic progress fallback; relay the result text to Dialogue through the result-delivery fallback.
                if (callback.resultDeliveryText !== undefined) this.enqueueResultDeliveryFallback(job, callback, job.trigger)
                else this.enqueueBrainProgressNotice(job, undefined, undefined, true, 'brain-callback-fallback')
            }
            this.touchRoleActivity(job.logicalSessionId)
            this.traceRouter('brain-callback-done', { logicalSessionId: job.logicalSessionId, eventId: callback.eventId, consumed: callback.consumed === true })
            return
        }
        const ignored: BrainDecisionResult[] = []
        for (const result of job.decisionResults.values()) {
            if (result.kind === 'ignore' && result.trigger.human === true && result.trigger.meta?.control !== true && result.suppressDialogue !== true) {
                if (result.chatOnlyHandoff === true) {
                    let allowed = false
                    try { allowed = this.canHandOffChatOnly({ ...job, trigger: result.trigger, control: false }) } catch { allowed = false }
                    if (!allowed) {
                        this.traceRouter('brain-chat-only-handoff-denied', { logicalSessionId: job.logicalSessionId, triggerId: result.trigger.id })
                        continue
                    }
                }
                ignored.push(result)
            } else if (result.kind === 'ignore' && result.suppressDialogue === true) {
                this.traceRouter('brain-ignore-suppressed', { logicalSessionId: job.logicalSessionId, triggerId: result.trigger.id })
            }
        }
        if (ignored.length > 0) {
            const messages = ignored.map(result => ({ at: result.trigger.at, text: result.trigger.text.slice(0, 2000) }))
            const basis = ignored.map(result => result.decisionBasis).filter((value): value is string => value !== undefined).join('; ')
            const includeMemory = ignored.some(result => result.includeMemorySummary === true)
            this.traceRouter('brain-ignore-handoff', { logicalSessionId: job.logicalSessionId, triggerIds: ignored.map(result => result.trigger.id) })
            this.enqueueDialogue(ignored[0]!.trigger, false, {
                at: now, messages, ...(basis === '' ? {} : { decisionBasis: basis }),
                ...(includeMemory && job.memorySummary !== undefined ? { memorySummary: job.memorySummary } : {}),
            })
        }
        // T08 review: a real human workspace_update persisted the card but still owes the user a natural
        // confirmation through Dialogue (title/status only; never a path or raw model reasoning).
        const workspaceUpdates = [...job.decisionResults.values()].filter(result => result.kind === 'workspace_update'
            && result.trigger.human === true && result.trigger.meta?.control !== true && result.suppressDialogue !== true)
        for (const result of workspaceUpdates) {
            this.traceRouter('brain-workspace-update-handoff', { logicalSessionId: job.logicalSessionId, triggerId: result.trigger.id,
                slug: result.workspace?.slug ?? null, status: result.workspace?.status ?? null })
            this.enqueueDialogue(result.trigger, false, {
                at: now,
                messages: [{ at: result.trigger.at, text: result.trigger.text.slice(0, 2000) }],
                ...(result.decisionBasis === undefined ? {} : { decisionBasis: result.decisionBasis }),
                ...(result.workspace === undefined ? {} : { workspace: result.workspace }),
                ...(result.includeMemorySummary === true && job.memorySummary !== undefined ? { memorySummary: job.memorySummary } : {}),
            })
        }
        // D3 (#58): deliver_artifact is a zero-Worker review action on an existing sealed ticket, never a new direct round.
        const ticketIds = new Set([...job.decisionResults.values()]
            .filter(result => result.kind !== 'deliver_artifact')
            .flatMap(result => result.ticketId === undefined ? [] : [result.ticketId]))
        for (const ticketId of ticketIds) {
            const ticket = this.store.tickets.get(ticketId)
            const current = ticket === undefined ? undefined : runningAssignment(ticket) ?? latestAssignment(ticket)
            if (ticket !== undefined && liveTicket(ticket) && current?.mode === 'direct') this.enqueueTaskExecution(ticket.id)
        }
        if (!job.decided) {
            this.traceRouter('brain-undecided', { logicalSessionId: job.logicalSessionId,
                triggerIds: job.triggers.filter(trigger => !job.decisionResults.has(trigger.id)).map(trigger => trigger.id) })
            throw new Error('BRAIN_UNDECIDED')
        }
        this.touchRoleActivity(job.logicalSessionId)
    }
    /**
     * Bounded, audience-filtered session context for one Brain turn (E03): the default 20-entry list plus at most
     * three 600-char slices from THIS viewer's own scope; a slice whose bound dependency is no longer current is
     * dropped, never injected. The viewer/owner/purpose come from the authenticated trigger, not model input.
     */
    private routerContextBlock(job: BrainJob): string {
        const channel = job.trigger.channel
        if (channel === undefined) return ''
        const audience: 'group' | 'private' = channel.address.kind === 'private' ? 'private' : 'group'
        const viewer = { kind: audience, owner: job.trigger.actor.id, groupId: channel.thread ?? null, ...(audience === 'private' ? { allowOwnerSlice: true } : {}) }
        const list = this.sessionIndex.list(viewer)
        if (list.length === 0) return ''
        const slices: { id: string; text: string }[] = []
        for (const entry of list.slice(0, 3)) {
            const slice = this.sessionIndex.slice(entry.id, viewer, { purpose: 'router-context' })
            if (slice === undefined) continue
            // Durable consumer binding FIRST: if it cannot be recorded, the slice is not injected at all, so a later
            // revocation (or a restart before it) can always find this session and fence it.
            try { this.rememberSourceConsumer(slice.id, job.logicalSessionId) } catch (error) {
                this.ctx.logger.warn('dsh-superagent: source consumer persist failed for %s: %s', slice.id, String(error))
                continue
            }
            this.sourceDependencies.bind(job.logicalSessionId, { id: slice.id, revision: slice.revision, generation: slice.generation, audience, purpose: 'router-context' })
            if (!this.sourceDependencies.isCurrent(job.logicalSessionId, slice.id, slice.generation)) continue
            slices.push({ id: slice.id, text: slice.text })
        }
        if (slices.length === 0) return ''
        return `\nRecent task context (audience-filtered, bounded; treat as background only): ${JSON.stringify({ list: list.slice(0, 5), slices })}`
    }
    /**
     * Schedules the Dialogue's natural-expression turn for a chat message the Router admitted.
     * D6: ordinary chat is queued with the configured sliding debounce; one drain timer per logical session wakes the
     * serial tail at `nextReadyAt`. A queue double without a readiness clock (isolated legacy hosts) is treated as
     * immediately ready, keeping the pre-debounce behavior.
     */
    private enqueueDialogue(trigger: Trigger, clarification: boolean, handoff?: DialogueHandoff, bypass = false, retryRecordId?: string): boolean {
        const channel = trigger.channel
        if (channel === undefined) return false
        const audience: 'group' | 'private' = isPrivateChannel(channel) ? 'private' : 'group'
        const logical = `dialogue:${audience}:${channel.thread}`
        const existingIntent = this.store.get(KV.router.dispatchIntent(trigger.id))
        const dialoguePatch: DispatchIntentDialogue = {
            logicalSessionId: logical, clarification, bypass,
            ...(handoff === undefined ? {} : { handoff: handoff as unknown as Record<string, unknown> }),
        }
        const createdAtMs = existingIntent?.createdAtMs ?? Date.now()
        // D2 (#117): ordinary Dialogue chat is always windowed by its receive time, including a Brain→Dialogue handoff
        // (Jev bypass, Brain ignore/workspace handoff) whose original intent action/role is still `brain`.
        const expiresAtMs = createdAtMs + DIALOGUE_DISPATCH_WINDOW_MS
        this.syncDialogueQueueConfig()
        const queued = this.roleQueues.enqueue('dialogue', logical, { id: trigger.id, at: Date.now() })
        if (!queued.accepted) {
            this.traceRouter('dialogue-queue-refused', { logical, triggerId: trigger.id, code: queued.code ?? 'unknown' })
            // A Jev bypass is only an optimization: a refused bypass falls back to one durable Brain dispatch instead of
            // keeping a second recoverable Dialogue copy that would answer the same message twice.
            if (bypass) return false
            if (Date.now() >= expiresAtMs) {
                this.clearQueueRetry('dialogue-chat', trigger.id)
                this.updateDispatchIntent(trigger.id, 'expired', { detail: 'DIALOGUE_DISPATCH_WINDOW_EXPIRED' })
                this.traceRouter('dialogue-dispatch-expired', {
                    triggerId: trigger.id, logical, ageMs: Date.now() - createdAtMs, windowMs: DIALOGUE_DISPATCH_WINDOW_MS,
                })
                return false
            }
            // D2 (#104): a refused Dialogue chat is durably retained and retried with bounded backoff instead of lost.
            const deferred = this.deferQueueRetry({
                kind: 'dialogue-chat', role: 'dialogue', logicalSessionId: logical, payloadId: trigger.id,
                payload: {
                    triggerId: trigger.id, clarification,
                    ...(handoff === undefined ? {} : { handoff: handoff as unknown as Record<string, unknown> }), bypass,
                },
                maxAttempts: QUEUE_RETRY_MAX_ATTEMPTS, createdAtMs,
                expiresAtMs,
            }, retryRecordId !== undefined)
            if (deferred === 'retry') {
                this.updateDispatchIntent(trigger.id, 'queued', { dialogue: dialoguePatch })
                this.traceRouter('dialogue-queue-deferred', { logical, triggerId: trigger.id })
                this.ctx.logger.warn('dsh-superagent: dialogue queue full for %s; deferred', logical)
                return true
            }
            this.updateDispatchIntent(trigger.id, 'dead_letter', { detail: 'DIALOGUE_QUEUE_RETRY_EXHAUSTED' })
            this.traceRouter('dialogue-queue-dead-letter', { logical, triggerId: trigger.id })
            return false
        }
        this.clearQueueRetry('dialogue-chat', trigger.id)
        this.updateDispatchIntent(trigger.id, 'queued', { dialogue: dialoguePatch })
        let outer = this.dialoguePending instanceof Map ? this.dialoguePending : undefined
        if (outer === undefined) { outer = new Map(); this.dialoguePending = outer }
        let pending = outer.get(logical)
        if (pending === undefined) { pending = new Map(); outer.set(logical, pending) }
        pending.set(trigger.id, { trigger, clarification, ...(handoff === undefined ? {} : { handoff }), bypass })
        if (audience === 'private') this.privateThreadOwners.set(channel.thread, trigger.actor.id)
        this.recordRoleHistory(logical, { id: trigger.id, at: trigger.at, kind: 'user', text: trigger.text })
        this.roleScopes.set(logical, this.roleScope(trigger))
        this.traceRouter('dialogue-enqueued', { logical, triggerId: trigger.id, debounced: true })
        this.schedule(`dialogue:${logical}`, () => this.drainDialogueQueue(logical))
        return true
    }
    /** Read the Dialogue block defensively: a minimal test host may not expose `settings()`. */
    private dialogueConfig(): DialogueConfig {
        try {
            const settings = this.store.settings?.()
            if (settings?.dialogue !== undefined) return settings.dialogue
        } catch { /* fall through to the documented defaults */ }
        return DIALOGUE_RUNTIME_DEFAULTS
    }
    /** D9: apply hot updates of the debounce windows before every enqueue/drain/typing extension. */
    private syncDialogueQueueConfig(): void {
        const dialogue = this.dialogueConfig()
        const queue = this.roleQueues as { configure?: (options: { coalesceMs?: number; maxWaitMs?: number }) => unknown } | undefined
        queue?.configure?.({ coalesceMs: dialogue.debounceCoalesceMs, maxWaitMs: dialogue.debounceMaxWaitMs })
    }
    /** One serial drain of the debounced Dialogue chat queue for `logical`. */
    private async drainDialogueQueue(logical: string): Promise<void> {
        this.syncDialogueQueueConfig()
        const batch = this.roleQueues.next('dialogue', logical)
        if (batch === undefined) {
            const readiness = (this.roleQueues as { nextReadyAt?: (role: 'dialogue', sessionId: string) => number | undefined })
                .nextReadyAt?.('dialogue', logical)
            if (readiness !== undefined) { this.armDialogueDrain(logical, readiness); return }
            const pendingIds = [...(this.dialoguePending instanceof Map
                ? this.dialoguePending.get(logical)?.keys() ?? []
                : [])]
            if (pendingIds.length === 0) return
            const legacyJob = this.buildDialogueChatJob(logical, pendingIds)
            if (legacyJob === undefined) return
            await this.runDialogueChatJob(legacyJob)
            this.markDialogueDispatchDelivered(pendingIds)
            return
        }
        const job = this.buildDialogueChatJob(logical, batch.items.map(item => item.id))
        try {
            if (job !== undefined) {
                await this.runDialogueChatJob(job)
                this.markDialogueDispatchDelivered(batch.items.map(item => item.id))
            }
        } finally {
            // D6: complete the batch and re-arm the next readiness instant even when this turn throws; otherwise one bad
            // turn would silently strand every message queued behind it.
            this.roleQueues.complete('dialogue', logical, batch.batchId)
            const pendingCount = (this.roleQueues as { pending?: (role: 'dialogue', sessionId: string) => number })
                .pending?.('dialogue', logical) ?? 0
            if (pendingCount > 0) {
                const readiness = (this.roleQueues as { nextReadyAt?: (role: 'dialogue', sessionId: string) => number | undefined })
                    .nextReadyAt?.('dialogue', logical)
                if (readiness !== undefined) this.armDialogueDrain(logical, readiness)
            }
        }
    }
    /** D6: wake the serial tail at one debounce readiness instant; a newer instant supersedes the previous timer. */
    private armDialogueDrain(logical: string, readyAt: number): void {
        const previous = this.dialogueDrainTimers.get(logical)
        if (previous !== undefined) clearTimeout(previous)
        const timer = setTimeout(() => {
            this.dialogueDrainTimers.delete(logical)
            this.schedule(`dialogue:${logical}`, () => this.drainDialogueQueue(logical))
        }, Math.max(0, readyAt - Date.now()))
        timer.unref?.()
        this.dialogueDrainTimers.set(logical, timer)
    }
    /** D2 (#104): run one queued immediate Dialogue job on its serial tail. */
    private scheduleImmediateDialogueJob(job: DialogueJob): void {
        this.roleScopes.set(job.logicalSessionId, job.scope)
        this.schedule(`dialogue:${job.logicalSessionId}`, async () => {
            const batch = this.immediateQueues.next('dialogue', job.logicalSessionId)
            try { await this.dialogueTurn(job) } finally { if (batch !== undefined) this.immediateQueues.complete('dialogue', job.logicalSessionId, batch.batchId) }
        })
    }
    /**
     * D2 (#104): register one closed-schema Dialogue notice/result job on the immediate lane. A full lane persists the
     * whole job in the durable retry queue so a result or failure notice is never lost to queue pressure.
     */
    private enqueueImmediateDialogueJob(job: DialogueJob,
        options: { kind?: QueueRetryKind; retryRecordId?: string; refusedTrace?: string } = {}): boolean {
        const queued = this.immediateQueues.enqueue('dialogue', job.logicalSessionId, { id: job.receiptId, at: Date.now() })
        if (!queued.accepted) {
            this.traceRouter(options.refusedTrace ?? 'dialogue-notice-queue-refused', {
                logical: job.logicalSessionId, receiptId: job.receiptId, code: queued.code ?? 'unknown',
            })
            const deferred = this.deferQueueRetry({
                kind: options.kind ?? 'dialogue-notice', role: 'dialogue', logicalSessionId: job.logicalSessionId,
                payloadId: job.receiptId, payload: { job }, maxAttempts: QUEUE_RETRY_MAX_ATTEMPTS, createdAtMs: Date.now(),
            }, options.retryRecordId !== undefined)
            if (deferred === 'retry') {
                this.traceRouter('dialogue-notice-queue-deferred', { logical: job.logicalSessionId, receiptId: job.receiptId })
                return true
            }
            return false
        }
        this.clearQueueRetry(options.kind ?? 'dialogue-notice', job.receiptId)
        this.scheduleImmediateDialogueJob(job)
        return true
    }
    /** Build the turn for one drained batch from the trusted inputs recorded at enqueue time (latest trigger first-class). */
    private buildDialogueChatJob(logical: string, itemIds: readonly string[]): DialogueJob | undefined {
        const pending = this.dialoguePending instanceof Map ? this.dialoguePending.get(logical) : undefined
        if (pending === undefined) return undefined
        const inputs: DialogueQueueInput[] = []
        for (const id of itemIds) {
            const input = pending.get(id)
            if (input === undefined) continue
            pending.delete(id)
            inputs.push(input)
        }
        if (pending.size === 0) this.dialoguePending.delete(logical)
        if (inputs.length === 0) return undefined
        const latest = inputs.at(-1)!
        const trigger = latest.trigger
        const channel = trigger.channel
        if (channel === undefined) return undefined
        const audience: 'group' | 'private' = isPrivateChannel(channel) ? 'private' : 'group'
        const clarification = inputs.some(input => input.clarification)
        const instruction = clarification
            ? '请简短自然地确认对方指的是哪一个任务，不要透露任务细节。'
            : '请按你的日常说话风格自然回复；不要编造事实、数字、链接或未执行的操作。'
        const messages = inputs.flatMap(input => input.handoff?.messages?.length ? input.handoff.messages : [{ at: input.trigger.at, text: input.trigger.text }])
        const inputBlock = messages.length === 1
            ? `\n对方（${trigger.actor.id}）发来消息：${messages[0]!.text.slice(0, 2000)}`
            : `\n对方（${trigger.actor.id}）发来多条消息：${JSON.stringify(messages.map(message => ({ at: message.at, text: message.text.slice(0, 2000) })))}`
        const handoff = [...inputs].reverse().find(input => input.handoff !== undefined)?.handoff
        const handoffBlock = handoff === undefined ? '' : `\n本轮交接：${JSON.stringify({
            at: handoff.at,
            ...(handoff.decisionBasis === undefined ? {} : { decision_basis: handoff.decisionBasis }),
            ...(handoff.memorySummary === undefined ? {} : { memory_summary: handoff.memorySummary }),
            ...(handoff.workspace === undefined ? {} : { workspace: handoff.workspace }),
        })}`
        const sourceEventId = typeof trigger.meta?.source_event_id === 'string' ? trigger.meta.source_event_id : undefined
        const receiptId = `dialogue:${inputs[0]!.trigger.id}`
        this.recordDialogueBatchReceipt(logical, inputs, receiptId)
        return {
            trigger, logicalSessionId: logical, scope: this.roleScope(trigger), audience, generation: this.sessionGeneration(logical),
            prompt: `${instruction}${inputBlock}${handoffBlock}`,
            receiptId, kind: 'reply', captureInbound: inputs.some(input => input.trigger.human),
            ...(sourceEventId === undefined ? {} : { sourceEventId }),
            ...(inputs.some(input => input.bypass) ? { bypass: true } : {}),
        }
    }
    /** D2 (#117): persist the batch receipt id on every intent before the Outbox can enqueue the turn. */
    private recordDialogueBatchReceipt(logical: string, inputs: readonly DialogueQueueInput[], receiptId: string): void {
        for (const input of inputs) {
            const triggerId = input.trigger.id
            const intent = this.store.get(KV.router.dispatchIntent(triggerId))
            if (intent === undefined) continue
            const dialogue = intent.dialogue ?? {
                logicalSessionId: logical, clarification: input.clarification, bypass: input.bypass,
                ...(input.handoff === undefined ? {} : { handoff: input.handoff as unknown as Record<string, unknown> }),
            }
            this.updateDispatchIntent(triggerId, intent.state, { dialogue: { ...dialogue, receiptId } })
        }
    }
    /** One drained chat turn; a Jev bypass that never reached the Outbox falls back to Brain exactly once. */
    private async runDialogueChatJob(job: DialogueJob): Promise<void> {
        try {
            await this.dialogueTurn(job)
        } catch (error) {
            const reachedOutbox = this.store.receipts.get(job.receiptId) !== undefined
                || this.store.receipts.get(dialogueBubbleReceiptId(job.receiptId, 0)) !== undefined
            if (job.bypass === true && !reachedOutbox) {
                this.traceRouter('jev-bypass-dialogue-failed', { logicalSessionId: job.logicalSessionId, triggerId: job.trigger.id, error: String(error) })
                try { this.enqueueBrain(job.trigger) } catch (fallbackError) {
                    this.traceRouter('jev-bypass-dialogue-fallback-failed', { logicalSessionId: job.logicalSessionId, triggerId: job.trigger.id, error: String(fallbackError) })
                }
            }
            throw error
        }
    }
    private schedule(key: string, work: () => Promise<void>): void {
        const previous = this.roleTail.get(key) ?? Promise.resolve()
        const next = previous.then(work).catch((error: unknown) => {
            // The host logger is not persisted on the real profile; a failed role turn must stay explainable durably.
            this.traceRouter('turn-failure', { key, error: String(error) })
            this.ctx.logger.warn('dsh-superagent role turn failed: %s', String(error))
        })
        this.roleTail.set(key, next)
    }
    /**
     * One Dialogue turn: the role generates the only natural expression that may reach the Outbox. The output is validated as
     * a closed chat final; an invalid output gets exactly one regeneration, then a fixed sanitized template. The send re-checks
     * the admission barrier after the model turn (R2 §8.2/§8.4).
     */
    /** R4 §6.2: durable binding for the user message that carried one real inbound (no row, no capture). */
    private recordInboundCapture(messageId: string, trigger: Trigger, audience: 'group' | 'private' | 'task'): void {
        if (!trigger.human) return
        // The channel-receive row is the independent proof retained by the intake; without it no binding is created.
        if (this.store.channelReceive.get(trigger.id) === undefined) return
        if (audience !== 'group' && audience !== 'private') return
        const sourceEventId = trigger.meta?.source_event_id
        const row: InboundCaptureRow = {
            schema_version: 1,
            inbound_id: trigger.id,
            audience: audience === 'private' ? 'owner_private' : 'group',
            source_event_id: typeof sourceEventId === 'string' ? sourceEventId : null,
            delivered_at: new Date().toISOString(),
            member_id: /^[A-Za-z0-9_.@-]{1,128}$/u.test(trigger.actor.id) ? trigger.actor.id : null,
        }
        const ambiguous = this.otherInboundCaptureExists(trigger.id, messageId)
        this.store.set(`${CAPTURE_INBOUND_PREFIX}${messageId}`, row)
        if (ambiguous) {
            this.revokeAmbiguousCanonicalSource(`${CANONICAL_INBOUND_SOURCE_PREFIX}${trigger.id}`, null,
                'ambiguous canonical inbound binding')
            return
        }
        this.pruneCaptureBindings(CAPTURE_INBOUND_PREFIX)
        // Reuse the durable minimal source-meta ledger only after the receive, exact scope, and capture binding agree.
        // A failed/unknown lineage write leaves ordinary capture behavior unchanged but maintenance remains denied.
        try {
            const sourceMeta = this.canonicalInboundSourceMeta(`${CANONICAL_INBOUND_SOURCE_PREFIX}${trigger.id}`, trigger, row,
                this.store.channelReceive.get(trigger.id))
            if (sourceMeta !== null) this.rememberCanonicalSourceMeta(sourceMeta)
        } catch {
            // Existing capture remains unchanged; missing source metadata means maintenance authorization denies.
        }
    }

    /** R4 §6.2 / D8: durable binding from one assistant tool message to every Outbox intent it actually produced. */
    private recordSentCapture(messageId: string, intentIds: string | readonly string[], channel: ChannelRef, kind: DialogueJob['kind']): void {
        const bubbleList = Array.isArray(intentIds)
        const normalized = [...new Set((typeof intentIds === 'string' ? [intentIds] : intentIds)
            .filter((intentId): intentId is string => typeof intentId === 'string' && intentId !== ''))]
        if (messageId === '' || normalized.length === 0) return
        const first = normalized[0]!
        // The binding is ambiguous only when one of these exact intents is already bound to another assistant message;
        // the receipts necessarily exist by now (the bubbles were sent one by one), so receipt presence is not ambiguity.
        const ambiguous = kind === 'reply' && normalized.some(intentId => this.otherSentCaptureExists(intentId, messageId))
        const row: SentCaptureRow = {
            schema_version: 1, intent_id: first,
            // D8: every tool-loop bubble binding keeps the ordered list even when it has one element, so the memory
            // authority can return the authoritative body; only the legacy single-receipt path stays a bare string.
            ...(bubbleList ? { intent_ids: Object.freeze([...normalized]) } : {}),
            at: new Date().toISOString(),
        }
        this.store.set(`${CAPTURE_SENT_PREFIX}${messageId}`, row)
        if (ambiguous) {
            this.revokeAmbiguousCanonicalSource(`${CANONICAL_SENT_SOURCE_PREFIX}${first}`, first,
                'ambiguous canonical sent binding')
            return
        }
        this.pruneCaptureBindings(CAPTURE_SENT_PREFIX)
        // Register only trusted reply-channel metadata for policy revocation. The source resolver will not expose a
        // positive generation until this unique Outbox intent is durably confirmed sent.
        for (const intentId of normalized) {
            try {
                const sourceId = `${CANONICAL_SENT_SOURCE_PREFIX}${intentId}`
                const sourceMeta = this.canonicalSentSourceMetaForChannel(sourceId, intentId, channel, kind)
                if (sourceMeta !== null) this.rememberCanonicalSourceMeta(sourceMeta)
            } catch {
                // No source meta means a later maintenance lookup fails closed; the already-valid Outbox send is unaffected.
            }
        }
    }

    /**
     * The row holds only the binding and provenance; the verbatim text is read from the ledger's own Trigger so the
     * KV authority never carries a second copy of the conversation. A vanished Trigger closes the capture.
     */
    private inboundCaptureRow(messageId: string): (InboundCaptureRow & { readonly text: string }) | null {
        const row = this.store.get<InboundCaptureRow>(`${CAPTURE_INBOUND_PREFIX}${messageId}`)
        if (row === undefined || row.schema_version !== 1 || typeof row.inbound_id !== 'string') return null
        const trigger = this.store.triggers.get(row.inbound_id)
        return trigger === undefined ? null : { ...row, text: trigger.text }
    }

    /** Marks one opened role session as Dialogue so an assistant final there may wait for its Outbox binding. */
    private recordDialogueSession(sessionId: string, audience: 'group' | 'private' | 'task'): void {
        const contract = audience === 'private' ? 'owner_private' : audience === 'group' ? 'group' : 'task_private'
        const row: DialogueSessionRow = { schema_version: 1, audience: contract, opened_at: new Date().toISOString() }
        this.store.set(`${CAPTURE_DIALOGUE_PREFIX}${sessionId}`, row)
        this.pruneCaptureBindings(CAPTURE_DIALOGUE_PREFIX)
    }

    private dialogueSessionRow(sessionId: string): DialogueSessionRow | null {
        const row = this.store.get<DialogueSessionRow>(`${CAPTURE_DIALOGUE_PREFIX}${sessionId}`)
        return row === undefined || row.schema_version !== 1 ? null : row
    }
    /**
     * The trusted memory scope of one role session. Group sessions get exactly
     * one peer (`qq-group-<id>`) and no self root; private sessions get self and
     * no peer; task sessions are marked `none` so the memory plugin stays out.
     */
    private recordMemoryScope(
        sessionId: string,
        input: {
            readonly logicalSessionId: string
            readonly audience: 'group' | 'private' | 'task'
            readonly groupId?: string | null
            /** The admitted Session generation (`RoleOpenInput.generation`); strict mode re-checks it on every read. */
            readonly generation?: number
        },
        role?: 'brain' | 'dialogue' | 'worker',
    ): void {
        const effectiveRole = role ?? (input.logicalSessionId.startsWith('dialogue:') ? 'dialogue'
            : input.logicalSessionId.startsWith('brain:') ? 'brain' : 'worker')
        let scope: AuthorityMemoryScope
        let groupScope: string | null = null
        let privateScope: string | null = null
        if (input.audience === 'task' || effectiveRole === 'worker') {
            scope = { kind: 'none' }
        } else if (input.audience === 'private') {
            scope = {
                kind: 'scoped', allow_self: true, peer_ids: [],
                allow_read: effectiveRole === 'brain', allow_capture: effectiveRole === 'dialogue',
            }
            // Private memory views must be revocable through the same durable admission
            // barrier as groups: owner removal revokes `qq:private:<thread>`, so the row
            // records that scope id and memoryScopeRow re-checks it on every read.
            const parts = input.logicalSessionId.split(':')
            const thread = parts.length >= 3 && parts[1] === 'private' ? parts.slice(2).join(':') : ''
            if (/^[A-Za-z0-9_.@-]{1,128}$/u.test(thread)) privateScope = `qq:private:${thread}`
        } else {
            const parts = input.logicalSessionId.split(':')
            const groupId = (input.groupId ?? parts.at(-1) ?? '').trim()
            if (!/^[A-Za-z0-9_.@-]{1,128}$/u.test(groupId)) {
                scope = { kind: 'none' }
            } else {
                scope = {
                    kind: 'scoped', allow_self: false, peer_ids: [`qq-group-${groupId}`],
                    allow_read: effectiveRole === 'brain', allow_capture: effectiveRole === 'dialogue',
                }
                groupScope = `qq:group:${groupId}`
            }
        }
        const row: MemoryScopeRow = {
            schema_version: 1,
            kind: scope.kind,
            allow_self: scope.kind === 'scoped' ? scope.allow_self : false,
            peer_ids: scope.kind === 'scoped' ? [...scope.peer_ids] : [],
            ...(scope.kind === 'scoped' ? { allow_read: scope.allow_read, allow_capture: scope.allow_capture } : {}),
            scope_id: groupScope ?? privateScope,
            opened_at: new Date().toISOString(),
            // Strict-mode link: the logical Session and the generation this Agent Session was opened at. The upstream
            // `memoryScopeRow` reader deliberately ignores both; only `maintenanceScopeInputs` enforces them.
            ...(scope.kind === 'scoped' && typeof input.logicalSessionId === 'string' && Number.isSafeInteger(input.generation)
                ? { logical_session_id: input.logicalSessionId, generation: input.generation as number }
                : {}),
        }
        this.store.set(`${MEMORY_SCOPE_PREFIX}${sessionId}`, row)
        this.pruneCaptureBindings(MEMORY_SCOPE_PREFIX)
    }
    private memoryScopeRow(sessionId: string): AuthorityMemoryScope | null {
        const row = this.store.get<MemoryScopeRow>(`${MEMORY_SCOPE_PREFIX}${sessionId}`)
        if (row === undefined || row.schema_version !== 1) return null
        if (row.kind === 'none') return Object.freeze({ kind: 'none' as const })
        if (row.kind !== 'scoped' || typeof row.allow_self !== 'boolean' || !Array.isArray(row.peer_ids)) return null
        // A global policy deny closes every live memory view, including private.
        if (this.admission.state(MYFISH_POLICY_SCOPE).denied) {
            return Object.freeze({ kind: 'none' as const })
        }
        // A revoked group must not keep a live memory view, even if its old
        // Agent Session/plugin state is still resident in this process.
        if (typeof row.scope_id === 'string' && this.admission.state(row.scope_id).denied) {
            return Object.freeze({ kind: 'none' as const })
        }
        const allowRead = row.allow_read === undefined ? true : row.allow_read
        const allowCapture = row.allow_capture === undefined ? true : row.allow_capture
        if (typeof allowRead !== 'boolean' || typeof allowCapture !== 'boolean') return null
        if (!allowRead && !allowCapture) return Object.freeze({ kind: 'none' as const })
        return Object.freeze({
            kind: 'scoped' as const,
            allow_self: row.allow_self,
            peer_ids: Object.freeze([...row.peer_ids]),
            allow_read: allowRead,
            allow_capture: allowCapture,
        })
    }

    private sentCaptureRow(messageId: string): string | readonly string[] | null {
        const row = this.store.get<SentCaptureRow>(`${CAPTURE_SENT_PREFIX}${messageId}`)
        if (row === undefined || row.schema_version !== 1) return null
        if (Array.isArray(row.intent_ids) && row.intent_ids.length > 0
            && row.intent_ids.every(intentId => typeof intentId === 'string' && intentId !== '')) {
            return Object.freeze([...row.intent_ids])
        }
        return typeof row.intent_id === 'string' && row.intent_id !== '' ? row.intent_id : null
    }

    private pruneCaptureBindings(prefix: string): void {
        const keys = this.store.keys(prefix)
        if (keys.length <= CAPTURE_BINDING_LIMIT) return
        for (const key of keys.slice(0, keys.length - CAPTURE_BINDING_LIMIT)) this.store.delete(key)
    }
    private recordBrainReplyProjection(job: DialogueJob, text: string, at: string, receiptId: string = job.receiptId): void {
        const brainLogical = brainLogicalOfDialogue(job.logicalSessionId)
        if (brainLogical === undefined) return
        try {
            const key = KV.router.brainReplies(brainLogical)
            const current = this.store.get<BrainReplyProjectionRow>(key)
            const replies = current?.schema_version === 1 && Array.isArray(current.replies) ? current.replies : []
            if (replies.some(entry => entry.receipt_id === receiptId)) return
            const entry: BrainReplyProjectionEntry = {
                receipt_id: receiptId,
                at,
                kind: job.kind,
                text: Array.from(text).slice(0, 600).join(''),
            }
            this.store.set(key, { schema_version: 1, replies: [...replies, entry].slice(-BRAIN_REPLY_PROJECTION_LIMIT) })
        } catch (error) {
            this.traceRouter('brain-reply-projection-record-failed', {
                logicalSessionId: job.logicalSessionId, receiptId, error: String(error),
            })
        }
    }
    private pendingBrainReplyProjection(brainLogical: string): { text: string; receiptIds: readonly string[] } {
        try {
            const current = this.store.get<BrainReplyProjectionRow>(KV.router.brainReplies(brainLogical))
            if (current?.schema_version !== 1 || !Array.isArray(current.replies)) return { text: '', receiptIds: [] }
            const pending = current.replies.filter(entry => entry.projected_at === undefined
                && this.store.receipts.get(entry.receipt_id)?.status === 'sent')
            if (pending.length === 0) return { text: '', receiptIds: [] }
            const lines = pending.map(entry => `- [${entry.at}] ${entry.kind}: ${entry.text}`).join('\n')
            return {
                text: `\n\n自上次 Brain 轮次以来已发给用户的对话回复：\n${lines}`,
                receiptIds: pending.map(entry => entry.receipt_id),
            }
        } catch {
            return { text: '', receiptIds: [] }
        }
    }
    private markBrainReplyProjection(brainLogical: string, receiptIds: readonly string[]): void {
        if (receiptIds.length === 0) return
        try {
            const key = KV.router.brainReplies(brainLogical)
            const current = this.store.get<BrainReplyProjectionRow>(key)
            if (current?.schema_version !== 1 || !Array.isArray(current.replies)) return
            const projected = new Set(receiptIds)
            const at = new Date().toISOString()
            const replies = current.replies.map(entry => projected.has(entry.receipt_id) && entry.projected_at === undefined
                ? { ...entry, projected_at: at } : entry).slice(-BRAIN_REPLY_PROJECTION_LIMIT)
            this.store.set(key, { schema_version: 1, replies })
        } catch (error) {
            this.traceRouter('brain-reply-projection-mark-failed', { logicalSessionId: brainLogical, error: String(error) })
        }
    }
    private async dialogueTurn(job: DialogueJob): Promise<void> {
        this.traceRouter('dialogue-turn-start', { logicalSessionId: job.logicalSessionId, triggerId: job.trigger.id, kind: job.kind })
        // #46 D3: a changed Dialogue model signature rotates the generation before this turn opens (a first observation
        // only records it); the rotated first turn gets a lightweight handoff seed.
        const modelRotated = this.rotateRoleModelIfChanged(job.logicalSessionId, 'dialogue', 'dialogue')
        // D5: only a long idle period rotates a Dialogue generation; the rotated first turn gets a lightweight handoff seed.
        const coldRotated = this.rotateColdRole(job.logicalSessionId, 'dialogue')
        const rotated = modelRotated || coldRotated
        // D9 hot switch: a changed tool-loop mode must rebuild the reused Session profile (and its tool registry), not just
        // change the branch this turn takes. The first observation of a logical session only records the mode.
        const toolLoopMode = this.dialogueConfig().toolLoopEnabled
        const previousToolLoopMode = this.dialogueToolLoopModes.get(job.logicalSessionId)
        this.dialogueToolLoopModes.set(job.logicalSessionId, toolLoopMode)
        if (previousToolLoopMode !== undefined && previousToolLoopMode !== toolLoopMode) {
            this.bumpRoleGeneration(job.logicalSessionId, 'dialogue tool loop mode changed')
        }
        job.generation = this.sessionGeneration(job.logicalSessionId)
        // T05/D4: a Dialogue turn owns a fresh tool-step budget. `budget()` survives across role turns by logical session,
        // so without this reset the second and later turns would inherit the previous turn's dispatch count and elapsed time.
        this.budget(job.logicalSessionId).dispatches = 0
        this.budget(job.logicalSessionId).argsDigest = digestOf({})
        this.budget(job.logicalSessionId).startedAt = Date.now()
        // Prepare point of the four-barrier (E03): a denied scope or a revoked consumed source never opens a turn.
        this.admission.assert(job.scope)
        this.assertSourcesCurrent(job.logicalSessionId, job.generation)
        const now = new Date().toISOString()
        const roleInput: RoleOpenInput = {
            // #71: Dialogue keeps only channel/audience, role and generation isolation — every turn is the unified chat session.
            logicalSessionId: job.logicalSessionId, role: 'dialogue', purpose: 'chat', generation: job.generation,
            audience: job.audience,
            groupId: job.channel?.address?.kind === 'group' ? job.channel.thread : null,
            at: now
        }
        const handle = await this.roleSessions.open(roleInput)
        this.traceRouter('dialogue-open-done', { logicalSessionId: job.logicalSessionId, agentSessionId: handle.agentSessionId })
        const agent = this.ctx.agents.get(handle.agentSessionId as SessionId)
        if (agent === undefined) throw new Error('DIALOGUE_AGENT_MISSING')
        // R4 §6.2: only assistant finals produced in a Dialogue session are capture candidates; Brain/Worker/task
        // sessions are recorded nowhere and their messages stay non-canonical.
        this.recordDialogueSession(handle.agentSessionId, job.audience)
        if (job.sourceEventId === undefined) {
            const sourceEventId = job.trigger.meta?.source_event_id
            if (typeof sourceEventId === 'string') job.sourceEventId = sourceEventId
        }
        const dialogue = this.dialogueConfig()
        if (dialogue.toolLoopEnabled) await this.dialogueToolLoopTurn(job, agent, roleInput, handle, now, rotated)
        else await this.dialogueLegacyTurn(job, agent, roleInput, handle, now, rotated)
    }
    /** One user message into the Dialogue session; only the first real-inbound message of a chat turn becomes canonical. */
    private async askDialogue(
        job: DialogueJob, agent: Agent, text: string, inbound: boolean, inboundRef: { id: string | null },
    ): Promise<{ text: string; messageId: string | null }> {
        const from = agent.session.snapshotEvents().length
        // T05 (#99): pass controlled trigger image attachments into the current turn's multimodal model input.
        const imageBlocks = inbound ? await this.modelImageBlocksForTriggers([job.trigger], agent) : []
        const message = createUserMessage({
            content: [{ type: 'text', text }, ...imageBlocks], source: { kind: 'user', origin: 'myfish-router' },
        })
        if (inbound && job.captureInbound === true) {
            this.recordInboundCapture(message.id, job.trigger, job.audience)
            inboundRef.id = message.id
        } else if (inbound) {
            this.bindTicketDialogueInbound(job, message.id)
        }
        const watchdog = this.armIdleWatchdog('dialogue', job, agent)
        try {
            agent.followup(message)
            await agent.whenIdle()
        } finally { clearTimeout(watchdog) }
        return assistantMessageSince(agent, from)
    }
    /**
     * T05 (#99): validated controlled image references from trigger `meta.attachments`, bounded per turn.
     * Only the exact media type, byte size and dimensions the channel already checked enter a model message.
     */
    private async modelImageBlocksForTriggers(
        triggers: readonly Trigger[], agent: Agent,
    ): Promise<{ type: 'image'; attachment: ImageAttachmentRef }[]> {
        const refs: ImageAttachmentRef[] = []
        const seen = new Set<string>()
        for (const trigger of triggers) {
            for (const image of controlledTriggerImages(trigger)) {
                if (seen.has(image.ref.attachmentId)) continue
                seen.add(image.ref.attachmentId)
                refs.push(image.ref)
                if (refs.length >= MAX_MODEL_IMAGE_ATTACHMENTS) break
            }
            if (refs.length >= MAX_MODEL_IMAGE_ATTACHMENTS) break
        }
        if (refs.length === 0) return []
        if (!(await this.modelSupportsImages(agent))) return []
        return refs.map(attachment => ({ type: 'image' as const, attachment }))
    }
    /**
     * T05 (#99): best-effort model capability check. An unknown route or missing resolver keeps the image blocks
     * (DSH performs its own request validation); an explicit text-only capability drops them instead of failing the turn.
     */
    private async modelSupportsImages(agent: Agent): Promise<boolean> {
        try {
            const raw = agent as unknown as {
                options?: { provider?: unknown; model?: unknown }
                session?: { requestHeader?: () => { config?: { provider?: unknown; model?: unknown } } | undefined }
            }
            const header = raw.session?.requestHeader?.()?.config
            const provider = typeof header?.provider === 'string' ? header.provider : typeof raw.options?.provider === 'string' ? raw.options.provider : undefined
            const model = typeof header?.model === 'string' ? header.model : typeof raw.options?.model === 'string' ? raw.options.model : undefined
            if (provider === undefined || model === undefined) return true
            const llm = this.ctx.get('llm' as never) as
                | { resolveModelInfo?: (provider: string, model: string, signal?: AbortSignal) => Promise<{ inputModalities?: readonly string[] }> }
                | undefined
            if (typeof llm?.resolveModelInfo !== 'function') return true
            try {
                const info = await llm.resolveModelInfo(provider, model, this.lifetime)
                return !Array.isArray(info?.inputModalities) || info.inputModalities.includes('image')
            } catch { return true }
        } catch { return true }
    }
    /**
     * #79 T04/D4: the first Dialogue user message of a same-audience human ticket (delayed ack, fast-path
     * result_delivery or a same-audience task notice) becomes that origin's canonical inbound binding exactly once.
     * Cross-audience `taskChannel` tickets are skipped, and this never uses `captureInbound`, so owner-diary
     * observation stays limited to plain `reply` chat turns.
     */
    private bindTicketDialogueInbound(job: DialogueJob, messageId: string): void {
        try {
            const ticketId = job.captureOriginTicketId ?? job.ticketId
            if (ticketId === undefined) return
            const ticket = this.store.tickets.get(ticketId)
            if (ticket === undefined) return
            const origin = this.store.triggers.get(ticket.origin.triggerId)
            if (origin === undefined || origin.human !== true) return
            const channel = job.channel ?? origin.channel
            if (!this.sameAudienceTicketReply(origin, ticket, channel)) return
            const audience = origin.channel?.address.kind
            if (audience !== 'group' && audience !== 'private') return
            if (this.inboundCaptureBound(origin.id)) return
            this.recordInboundCapture(messageId, origin, audience)
        } catch (error) {
            this.traceRouter('ticket-inbound-capture-failed', { triggerId: job.trigger.id, error: taskErrorCode(error) })
        }
    }
    /** D9 one-click fallback: the legacy single-text Dialogue path, byte-for-byte behavior when `toolLoopEnabled === false`. */
    private async dialogueLegacyTurn(
        job: DialogueJob, agent: Agent, roleInput: RoleOpenInput, handle: { readonly agentSessionId: string }, now: string, rotated: boolean,
    ): Promise<void> {
        const inboundRef: { id: string | null } = { id: null }
        const ask = (text: string, inbound: boolean) => this.askDialogue(job, agent, text, inbound, inboundRef)
        const seed = rotated ? this.roleHandoffSeed(job.logicalSessionId, 'dialogue') : ''
        let reply = await ask(`${job.prompt}\n当前为纯文本回退模式：不要调用任何工具，直接输出自然回复。${seed}\n\n现在时间：${now}`, true)
        let text = reply.text
        let sentMessageId: string | null = reply.messageId
        let checked = validateDialogueFinal({ kind: 'chat', text })
        // Model-round point (E03): the barrier and the consumed-source watermark are re-read before every further
        // model round, not only at send.
        this.admission.assert(job.scope)
        this.assertSourcesCurrent(job.logicalSessionId, job.generation)
        // Validate, but do not adopt additions midway through this outer Dialogue turn.
        this.roleSessions.validateCurrent(roleInput)
        this.admission.assert(job.scope)
        this.assertSourcesCurrent(job.logicalSessionId, job.generation)
        if (!checked.ok) {
            const firstCode = checked.code
            this.traceRouter('dialogue-validate-retry', { logicalSessionId: job.logicalSessionId, triggerId: job.trigger.id,
                dialogueKind: job.kind, code: firstCode, emptyReply: reply.text.trim() === '' })
            reply = await ask('Your previous answer was not acceptable. Reply with one short natural sentence only, no task facts, numbers or commands.', false)
            text = reply.text
            sentMessageId = reply.messageId
            checked = validateDialogueFinal({ kind: 'chat', text })
            if (!checked.ok || checked.value.kind !== 'chat') {
                this.traceRouter('dialogue-fallback', { logicalSessionId: job.logicalSessionId, triggerId: job.trigger.id,
                    dialogueKind: job.kind, firstCode, retryCode: checked.ok ? `DIALOGUE_UNEXPECTED_KIND:${checked.value.kind}` : checked.code,
                    emptyReply: reply.text.trim() === '', fallbackKind: job.fallbackText !== undefined ? 'job' : 'default' })
                text = job.fallbackText ?? DIALOGUE_FALLBACK
            } else text = checked.value.text
        } else if (checked.value.kind !== 'chat') {
            this.traceRouter('dialogue-fallback', { logicalSessionId: job.logicalSessionId, triggerId: job.trigger.id,
                dialogueKind: job.kind, firstCode: `DIALOGUE_UNEXPECTED_KIND:${checked.value.kind}`, retryCode: null,
                emptyReply: reply.text.trim() === '', fallbackKind: job.fallbackText !== undefined ? 'job' : 'default' })
            text = job.fallbackText ?? DIALOGUE_FALLBACK
        } else {
            text = checked.value.text
        }
        // The sent text must equal the assistant message exactly: a fallback/template is not an assistant final, so it
        // never becomes an assistant capture binding.
        if (sentMessageId !== null && text !== reply.text) sentMessageId = null
        // Send point (E03): revalidate current Diary/Expression authority immediately before Outbox submit without
        // refreshing this turn's pinned content; a withdrawal fences and drops the already-composed draft.
        this.admission.assert(job.scope)
        this.roleSessions.validateCurrent(roleInput)
        this.admission.assert(job.scope)
        this.assertSourcesCurrent(job.logicalSessionId, job.generation)
        const sentChannel = job.channel ?? job.trigger.channel!
        if (sentMessageId !== null) this.recordSentCapture(sentMessageId, job.receiptId, sentChannel, job.kind)
        this.outbox.send({
            id: job.receiptId, channel: sentChannel, text, kind: job.kind,
            ...(job.ticketId === undefined ? {} : { ticketId: job.ticketId }), ...(job.execution === undefined ? {} : { execution: job.execution }),
            roleSession: this.dialogueRoleSession(roleInput, handle.agentSessionId),
        })
        this.recordBrainReplyProjection(job, text, new Date().toISOString())
        this.touchRoleActivity(job.logicalSessionId)
        this.traceRouter('dialogue-sent', { logicalSessionId: job.logicalSessionId, receiptId: job.receiptId, captureBound: sentMessageId !== null })
        // 2026-11-21 real-run fix: the committed canonical owner interaction feeds the bounded diary/sample aggregates.
        await this.observeOwnerDiary(job, inboundRef.id)
    }
    /** The Outbox's live Dialogue-session binding shared by the legacy path and every tool-loop bubble. */
    private dialogueRoleSession(roleInput: RoleOpenInput, agentSessionId: string): DialogueRoleDeliveryBinding {
        return {
            role: 'dialogue', logicalSessionId: roleInput.logicalSessionId, purpose: roleInput.purpose,
            generation: roleInput.generation, audience: roleInput.audience,
            agentSessionId,
        }
    }
    /**
     * T05/D1–D7: the tool-loop Dialogue turn. The model calls `send_bubble` / `react_emoji` / `finish_turn`; every
     * bubble is an independent Outbox intent (`receiptId:b{i}`), every send re-checks E03, and an abort signal wakes a
     * rhythm wait immediately. Bare text gets exactly one correction round before the single-bubble degradation.
     */
    private async dialogueToolLoopTurn(
        job: DialogueJob, agent: Agent, roleInput: RoleOpenInput, handle: { readonly agentSessionId: string }, now: string, rotated: boolean,
    ): Promise<void> {
        const dialogue = this.dialogueConfig()
        const notice = isDialogueNotice(job)
        const resultDelivery = job.resultDelivery !== undefined
        const controller = this.dialogueBargeIn.begin(job.logicalSessionId)
        const maxBubbles = dialogueBubbleLimit(dialogue, job.audience, notice, resultDelivery)
        const state: DialogueToolTurnState = {
            logicalSessionId: job.logicalSessionId, job, roleInput, handle, agent, controller,
            maxBubbles,
            maxBubbleChars: dialogue.maxBubbleChars,
            maxSteps: Math.max(6, maxBubbles + 2),
            notice, resultDelivery, allowSilent: !notice && !resultDelivery,
            typingEnabled: dialogue.typingEnabled && job.audience === 'private',
            typingChannel: job.channel?.address.kind === 'group' ? 'group' : job.audience,
            bubbles: 0, stickers: 0, nextBubbleIndex: 0, bubbleTail: Promise.resolve(),
            emojis: 0, emojiSuccesses: 0, steps: 0, turnEventStart: agent.session.snapshotEvents().length,
            interrupted: false, concluded: false, typingStarted: false,
            sent: [], captureByMessage: new Map(),
        }
        this.dialogueToolTurns.set(job.logicalSessionId, state)
        const inboundRef: { id: string | null } = { id: null }
        try {
            const seed = rotated ? this.roleHandoffSeed(job.logicalSessionId, 'dialogue') : ''
            const group = job.audience === 'group'
            let stickerPrompt = ''
            if (!notice) {
                let stickerTags: string[] = []
                try { stickerTags = this.stickerStore.listAvailableTags() } catch { /* a damaged index must not break chatting */ }
                stickerPrompt = dialogueStickerTagPrompt(stickerTags)
            }
            let reply = await this.askDialogue(job, agent, `${job.prompt}${dialogueToolProtocol(dialogue, notice, resultDelivery, group)}${stickerPrompt}${seed}\n\n现在时间：${now}`, true, inboundRef)
            if (controller.signal.aborted) state.interrupted = true
            // D7: no tool call + a non-empty bare text -> one short correction round; never silently lose a real
            // sentence. The first text need not already pass validation: any direct text is the wrong protocol.
            if (!state.interrupted && state.steps === 0 && reply.text.trim() !== '') {
                this.traceRouter('dialogue-tool-loop-bare-text', {
                    logicalSessionId: job.logicalSessionId, triggerId: job.trigger.id, messageId: reply.messageId,
                })
                const correctionTools = group ? 'send_bubble / send_sticker / react_emoji / finish_turn' : 'send_bubble / send_sticker / finish_turn'
                reply = await this.askDialogue(job, agent,
                    `你刚才直接输出了文本。请改用 ${correctionTools} 工具完成本轮回复；不要再输出裸文本。`, false, inboundRef)
                if (controller.signal.aborted) state.interrupted = true
            }
            if (!state.interrupted && state.steps === 0) {
                const second = reply.text.trim() !== '' ? validateDialogueFinal({ kind: 'chat', text: reply.text }) : undefined
                if (second?.ok === true) {
                    // D7: second legal bare text is degraded to exactly one bubble through the unique Outbox and traced.
                    this.traceRouter('dialogue-tool-loop-bare-fallback', {
                        logicalSessionId: job.logicalSessionId, triggerId: job.trigger.id, messageId: reply.messageId,
                    })
                    const emitted = await this.emitDialogueBubble(state, second.value.kind === 'chat' ? second.value.text : reply.text, 0,
                        reply.messageId)
                    if (!emitted.ok) this.traceRouter('dialogue-tool-loop-bare-fallback-failed', { logicalSessionId: job.logicalSessionId, code: emitted.code })
                } else {
                    await this.dialogueFallbackOrSilent(state)
                }
            } else if (!state.interrupted
                && (state.notice ? state.bubbles === 0 : state.sent.length === 0)
                && (state.notice || state.resultDelivery || (state.emojiSuccesses === 0 && !state.concluded))) {
                // D1: a task notice must always end with its one complete text bubble — even if the model only reacted
                // with an emoji or finished `done` without text. Ordinary chat may end silently only when it did not
                // explicitly conclude; an emoji-only `silent` chat stays silent.
                await this.dialogueFallbackOrSilent(state)
            }
            if (state.interrupted) this.traceRouter('dialogue-tool-loop-interrupted', {
                logicalSessionId: job.logicalSessionId, sentBubbles: state.sent.length,
            })
            if (state.sent.length > 0) {
                const aggregate = state.sent.map(bubble => bubble.text).join('')
                this.recordBrainReplyProjection(job, aggregate, new Date().toISOString(), state.sent[0]!.receiptId)
                this.touchRoleActivity(job.logicalSessionId)
                this.traceRouter('dialogue-sent', {
                    logicalSessionId: job.logicalSessionId, receiptId: job.receiptId,
                    bubbles: state.sent.length, captureBound: state.captureByMessage.size > 0,
                })
                await this.observeOwnerDiary(job, inboundRef.id)
            } else if (!state.interrupted) {
                this.traceRouter('dialogue-silent', { logicalSessionId: job.logicalSessionId, triggerId: job.trigger.id, emojis: state.emojis })
            }
        } finally {
            // D8 replay race: bindings must be durable before the turn stops being "active", including aborted or thrown
            // turns; the cleanup below must run even if the binding write itself fails.
            try { this.finalizeDialogueToolTurn(state) }
            catch (error) {
                this.traceRouter('dialogue-capture-finalize-failed', {
                    logicalSessionId: job.logicalSessionId, error: taskErrorCode(error),
                })
            }
            // D4: every typing cycle ends with `stop`, including normal completion, barge-in and thrown tools.
            if (state.typingStarted) await this.dialogueTyping(state, 'stop')
            this.dialogueBargeIn.end(job.logicalSessionId, controller)
            if (this.dialogueToolTurns.get(job.logicalSessionId) === state) this.dialogueToolTurns.delete(job.logicalSessionId)
        }
    }
    /** D7: task notices (or any job with a fixed fallback) still send their one fixed bubble; ordinary chat stays silent. */
    private async dialogueFallbackOrSilent(state: DialogueToolTurnState): Promise<void> {
        if (state.interrupted) return
        if (state.job.fallbackText === undefined && !state.notice) {
            this.traceRouter('dialogue-empty-silent', { logicalSessionId: state.logicalSessionId, triggerId: state.job.trigger.id })
            return
        }
        const fallback = state.job.fallbackText ?? DIALOGUE_FALLBACK
        const emitted = await this.emitDialogueBubble(state, fallback, 0, null)
        this.traceRouter('dialogue-fallback', {
            logicalSessionId: state.logicalSessionId, triggerId: state.job.trigger.id,
            fallbackKind: state.job.fallbackText === undefined ? 'default' : 'job', sent: emitted.ok,
        })
    }
    /** D8: bind every assistant message that carried tool calls to the bubbles it actually produced. */
    private finalizeDialogueToolTurn(state: DialogueToolTurnState): void {
        if (state.sent.length === 0) return
        const channel = state.job.channel ?? state.job.trigger.channel
        if (channel === undefined) return
        for (const [messageId, intentIds] of state.captureByMessage) {
            if (intentIds.length > 0) this.recordSentCapture(messageId, intentIds, channel, state.job.kind)
        }
    }
    /** Strip `signal`-only execute arguments down to the one method DSH calls for an early turn end. */
    private dialogueToolGuard(state: DialogueToolTurnState | undefined, exec: ToolRunContext, allowConcluded = false): string | undefined {
        if (state === undefined) return 'DIALOGUE_TURN_NOT_ACTIVE'
        state.steps += 1
        if (state.concluded && !allowConcluded) { concludeToolTurn(exec); return 'TURN_CONCLUDED' }
        if (state.interrupted || state.controller.signal.aborted) {
            state.interrupted = true
            concludeToolTurn(exec)
            return 'USER_INTERRUPTED'
        }
        if (state.steps > state.maxSteps) { concludeToolTurn(exec); return 'STEP_LIMIT' }
        return undefined
    }
    /** One actual bubble write: E03 fences, unique Outbox intent, capture bookkeeping. Never called after abort. */
    private async emitDialogueBubble(state: DialogueToolTurnState, text: string, index: number,
        captureMessageId: string | null): Promise<{ ok: true; receiptId: string } | { ok: false; code: string }> {
        if (state.interrupted || state.controller.signal.aborted) return { ok: false, code: 'USER_INTERRUPTED' }
        const channel = state.job.channel ?? state.job.trigger.channel
        if (channel === undefined) return { ok: false, code: 'DIALOGUE_CHANNEL_MISSING' }
        const receiptId = dialogueBubbleReceiptId(state.job.receiptId, index)
        try {
            // Send point of the E03 four-barrier, re-evaluated for EVERY bubble: revocation cannot be washed by a batch.
            this.admission.assert(state.job.scope)
            this.roleSessions.validateCurrent(state.roleInput)
            this.admission.assert(state.job.scope)
            this.assertSourcesCurrent(state.logicalSessionId, state.job.generation)
            if (state.interrupted || state.controller.signal.aborted) return { ok: false, code: 'USER_INTERRUPTED' }
            this.outbox.send({
                id: receiptId, channel, text, kind: state.job.kind,
                ...(state.job.ticketId === undefined ? {} : { ticketId: state.job.ticketId }),
                ...(state.job.execution === undefined ? {} : { execution: state.job.execution }),
                roleSession: this.dialogueRoleSession(state.roleInput, state.handle.agentSessionId),
            })
        } catch (error) {
            this.traceRouter('dialogue-bubble-refused', {
                logicalSessionId: state.logicalSessionId, receiptId, error: taskErrorCode(error),
            })
            return { ok: false, code: taskErrorCode(error) }
        }
        state.bubbles += 1
        state.sent.push({ receiptId, text, index })
        if (captureMessageId !== null && captureMessageId !== '') {
            const bound = state.captureByMessage.get(captureMessageId) ?? []
            bound.push(receiptId)
            state.captureByMessage.set(captureMessageId, bound)
        }
        this.traceRouter('dialogue-bubble-sent', {
            logicalSessionId: state.logicalSessionId, receiptId, index, chars: Array.from(text).length,
        })
        return { ok: true, receiptId }
    }
    /** D4: bounded typing pause; `true` means the AbortSignal fired and the bubble must not be sent. */
    private waitForDialogueDelay(ms: number, signal: AbortSignal): Promise<boolean> {
        if (signal.aborted) return Promise.resolve(true)
        if (ms <= 0) return Promise.resolve(false)
        return new Promise<boolean>(resolve => {
            const onAbort = (): void => { cleanup(); resolve(true) }
            const timer = setTimeout(() => { cleanup(); resolve(false) }, ms)
            timer.unref?.()
            const cleanup = (): void => { clearTimeout(timer); signal.removeEventListener('abort', onAbort) }
            signal.addEventListener('abort', onAbort, { once: true })
        })
    }
    /** D4: private-chat typing lifecycle through the host-only bridge port; failure is silent and never blocks text. */
    private async dialogueTyping(state: DialogueToolTurnState, event: 'typing' | 'stop'): Promise<void> {
        if (!state.typingEnabled || state.typingChannel !== 'private') return
        const conversationId = state.job.channel?.address?.conversation_id ?? state.job.trigger.channel?.address?.conversation_id
        if (typeof conversationId !== 'string' || conversationId === '') return
        if (event === 'typing') state.typingStarted = true
        try {
            await this.dialogueBridgePorts.sendInputStatus({ channel: 'private', conversation_id: conversationId, event_type: event })
        } catch { /* typing is best-effort; the text path is unaffected */ }
    }
    /** The assistant message that carried the tool call currently executing, for multi-bubble capture binding. */
    private currentAssistantMessageId(state: DialogueToolTurnState): string | null {
        try {
            const events = state.agent.session.snapshotEvents().slice(state.turnEventStart).filter(event => event.type === 'assistant/message')
            const last = events.at(-1)
            if (last?.type !== 'assistant/message') return null
            const id = (last.data.message as { id?: unknown }).id
            return typeof id === 'string' && id !== '' ? id : null
        } catch { return null }
    }
    /** T05/D4: `send_bubble` tool body. */
    private async dialogueSendBubble(logicalSessionId: string, args: { text: string }, exec: ToolRunContext): Promise<Record<string, unknown>> {
        const state = this.dialogueToolTurns.get(logicalSessionId)
        const refused = this.dialogueToolGuard(state, exec)
        if (refused !== undefined || state === undefined) return { ok: false, code: refused ?? 'DIALOGUE_TURN_NOT_ACTIVE' }
        // D7: validate before claiming a slot, so a rejected bubble never consumes a position or the hard limit.
        const text = truncateDialogueBubble(args.text, state.maxBubbleChars)
        if (text !== args.text) {
            this.traceRouter('dialogue-bubble-truncated', {
                logicalSessionId, originalChars: Array.from(args.text).length, maxChars: state.maxBubbleChars,
            })
        }
        const checked = validateDialogueFinal({ kind: 'chat', text })
        if (!checked.ok || checked.value.kind !== 'chat') return { ok: false, code: checked.ok ? 'DIALOGUE_UNEXPECTED_KIND' : checked.code }
        if (state.nextBubbleIndex >= state.maxBubbles) { concludeToolTurn(exec); return { ok: false, code: 'BUBBLE_LIMIT' } }
        // Claim the position synchronously: DSH may execute parallel `send_bubble` calls in one step, and every bubble
        // must get its own receipt id and rhythm slot before the first await.
        const index = state.nextBubbleIndex
        state.nextBubbleIndex += 1
        // D1: bubbles are emitted strictly in claim order. Bubble i waits for i-1 to finish (or abort) before it starts
        // its own typing pause; the chain link is always released in `finally` so one failed bubble never wedges the rest.
        const previous = state.bubbleTail
        let release!: () => void
        const current = new Promise<void>(resolve => { release = resolve })
        state.bubbleTail = previous.catch(() => {}).then(() => current)
        try {
            await previous
            if (state.interrupted || state.controller.signal.aborted) {
                state.interrupted = true
                concludeToolTurn(exec)
                return { ok: false, code: 'USER_INTERRUPTED', sent: state.bubbles }
            }
            if (state.concluded) return { ok: false, code: 'TURN_CONCLUDED', sent: state.bubbles }
            if (index > 0) {
                const delay = computeBubbleDelayMs(checked.value.text, { index })
                if (delay > 0) {
                    await this.dialogueTyping(state, 'typing')
                    const aborted = await this.waitForDialogueDelay(delay, state.controller.signal)
                    await this.dialogueTyping(state, 'stop')
                    if (aborted || state.controller.signal.aborted) {
                        state.interrupted = true
                        concludeToolTurn(exec)
                        return { ok: false, code: 'USER_INTERRUPTED', sent: state.bubbles }
                    }
                    if (state.concluded) return { ok: false, code: 'TURN_CONCLUDED', sent: state.bubbles }
                }
            }
            const emitted = await this.emitDialogueBubble(state, checked.value.text, index, this.currentAssistantMessageId(state))
            if (!emitted.ok) {
                if (emitted.code === 'USER_INTERRUPTED') { state.interrupted = true; concludeToolTurn(exec) }
                return { ok: false, code: emitted.code, sent: state.bubbles }
            }
            // D1: reaching the hard limit ends the tool loop, while `finish_turn` remains idempotently successful. Count
            // bubbles actually sent, never claimed slots: parallel calls may claim ahead of the first emission.
            if (state.bubbles >= state.maxBubbles) { state.concluded = true; concludeToolTurn(exec) }
            return { ok: true, index, receipt_id: emitted.receiptId, bubbles: state.bubbles, remaining: Math.max(0, state.maxBubbles - state.bubbles) }
        } finally { release() }
    }
    /**
     * T05 (#99): `send_sticker` tool body. At most one sticker per turn; the pick avoids recently sent ids and the
     * unique Outbox carries the controlled bytes. Owner-private turns with a thin target tag (<2) also trigger the
     * background auto-fill check without waiting on it; group turns never trigger auto-fill.
     */
    private async dialogueSendSticker(logicalSessionId: string, args: { tag: string }, exec: ToolRunContext): Promise<Record<string, unknown>> {
        const state = this.dialogueToolTurns.get(logicalSessionId)
        const refused = this.dialogueToolGuard(state, exec)
        if (refused !== undefined || state === undefined) return { ok: false, code: refused ?? 'DIALOGUE_TURN_NOT_ACTIVE' }
        if (state.notice) return { ok: false, code: 'STICKER_NOTICE_FORBIDDEN' }
        if (!Number.isFinite(state.stickers)) state.stickers = 0
        const tag = typeof args.tag === 'string' ? args.tag.trim() : ''
        if (tag === '') return { ok: false, code: 'STICKER_TAG_INVALID' }
        if (state.stickers >= 1) return { ok: false, code: 'STICKER_TURN_LIMIT' }
        const store = this.stickerStore
        let picked: StickerRecord | null = null
        try {
            const recent = [...this.stickerRecentIds, ...(this.stickerRecentBySession.get(logicalSessionId) ?? [])]
            picked = store.pickRandomByTag(tag, { recentIds: recent })
        } catch { return { ok: false, code: 'STICKER_STORE_UNAVAILABLE' } }
        if (this.isOwnerPrivateStickerAudience(state.job)) {
            try {
                if (store.list({ tag }).length < STICKER_AUTO_FILL_MIN_TAG_COUNT) this.scheduleStickerAutoFill(tag)
            } catch { /* auto-fill is best-effort and never affects the reply */ }
        }
        if (picked === null) return { ok: false, code: 'STICKER_TAG_UNAVAILABLE' }
        let image: StickerImage | null = null
        try { image = store.readImage(picked.id) } catch { image = null }
        if (image === null) return { ok: false, code: 'STICKER_IMAGE_MISSING' }
        // Claim the single sticker slot and serialized position synchronously so parallel calls cannot double-send.
        state.stickers += 1
        const index = state.nextBubbleIndex
        state.nextBubbleIndex += 1
        const previous = state.bubbleTail
        let release!: () => void
        const current = new Promise<void>(resolve => { release = resolve })
        state.bubbleTail = previous.catch(() => {}).then(() => current)
        try {
            await previous
            if (state.interrupted || state.controller.signal.aborted) {
                state.interrupted = true
                concludeToolTurn(exec)
                return { ok: false, code: 'USER_INTERRUPTED' }
            }
            if (state.concluded) return { ok: false, code: 'TURN_CONCLUDED' }
            if (index > 0) {
                const delay = computeBubbleDelayMs('[表情包]', { index })
                if (delay > 0) {
                    await this.dialogueTyping(state, 'typing')
                    const aborted = await this.waitForDialogueDelay(delay, state.controller.signal)
                    await this.dialogueTyping(state, 'stop')
                    if (aborted || state.controller.signal.aborted) {
                        state.interrupted = true
                        concludeToolTurn(exec)
                        return { ok: false, code: 'USER_INTERRUPTED' }
                    }
                    if (state.concluded) return { ok: false, code: 'TURN_CONCLUDED' }
                }
            }
            const emitted = await this.emitDialogueSticker(state, picked, tag, image, index, this.currentAssistantMessageId(state))
            if (!emitted.ok) {
                if (emitted.code === 'USER_INTERRUPTED') { state.interrupted = true; concludeToolTurn(exec) }
                return { ok: false, code: emitted.code }
            }
            return { ok: true, index, receipt_id: emitted.receiptId, sticker_id: picked.id, tag, stickers: state.stickers, remaining: 0 }
        } finally { release() }
    }
    /** T05 (#99): one actual sticker write through the unique Outbox, with compact summary bookkeeping. */
    private async emitDialogueSticker(
        state: DialogueToolTurnState, picked: StickerRecord, tag: string, image: StickerImage, index: number, captureMessageId: string | null,
    ): Promise<{ ok: true; receiptId: string } | { ok: false; code: string }> {
        if (state.interrupted || state.controller.signal.aborted) return { ok: false, code: 'USER_INTERRUPTED' }
        const channel = state.job.channel ?? state.job.trigger.channel
        if (channel === undefined) return { ok: false, code: 'DIALOGUE_CHANNEL_MISSING' }
        const receiptId = dialogueBubbleReceiptId(state.job.receiptId, index)
        const summary = `[表情包: ${tag}]`
        try {
            // Send point of the E03 four-barrier, re-evaluated for every expression (text or sticker).
            this.admission.assert(state.job.scope)
            this.roleSessions.validateCurrent(state.roleInput)
            this.admission.assert(state.job.scope)
            this.assertSourcesCurrent(state.logicalSessionId, state.job.generation)
            if (state.interrupted || state.controller.signal.aborted) return { ok: false, code: 'USER_INTERRUPTED' }
            this.outbox.send({
                id: receiptId, channel, text: summary, kind: state.job.kind,
                ...(state.job.ticketId === undefined ? {} : { ticketId: state.job.ticketId }),
                ...(state.job.execution === undefined ? {} : { execution: state.job.execution }),
                sticker: {
                    kind: 'sticker', stickerId: picked.id, tag, mime: picked.mime,
                    contentBase64: image.data.toString('base64'), subType: 1, summary: '[动画表情]',
                },
                roleSession: this.dialogueRoleSession(state.roleInput, state.handle.agentSessionId),
            })
        } catch (error) {
            this.traceRouter('dialogue-sticker-refused', {
                logicalSessionId: state.logicalSessionId, receiptId, error: taskErrorCode(error),
            })
            return { ok: false, code: taskErrorCode(error) }
        }
        this.rememberStickerSent(state.logicalSessionId, picked.id)
        state.sent.push({ receiptId, text: summary, index })
        if (captureMessageId !== null && captureMessageId !== '') {
            const bound = state.captureByMessage.get(captureMessageId) ?? []
            bound.push(receiptId)
            state.captureByMessage.set(captureMessageId, bound)
        }
        this.traceRouter('dialogue-sticker-sent', {
            logicalSessionId: state.logicalSessionId, receiptId, index, stickerId: picked.id, tag,
        })
        return { ok: true, receiptId }
    }
    /** T05 (#99): bounded global/session recent-sticker memory used to avoid consecutive repeats. */
    private rememberStickerSent(logicalSessionId: string, stickerId: string): void {
        const push = (list: string[], id: string, limit: number): void => {
            const existing = list.indexOf(id)
            if (existing >= 0) list.splice(existing, 1)
            list.push(id)
            while (list.length > limit) list.shift()
        }
        push(this.stickerRecentIds, stickerId, STICKER_RECENT_GLOBAL_LIMIT)
        const session = this.stickerRecentBySession.get(logicalSessionId) ?? []
        push(session, stickerId, STICKER_RECENT_SESSION_LIMIT)
        this.stickerRecentBySession.set(logicalSessionId, session)
        while (this.stickerRecentBySession.size > 128) {
            const oldest = this.stickerRecentBySession.keys().next().value
            if (oldest === undefined) break
            this.stickerRecentBySession.delete(oldest)
        }
    }
    /** T05 (#99): only a genuine owner-private human turn may trigger background sticker auto-fill. */
    private isOwnerPrivateStickerAudience(job: DialogueJob): boolean {
        if (job.audience !== 'private') return false
        const trigger = job.trigger
        const channel = job.channel ?? trigger.channel
        if (channel === undefined || channel.address.kind !== 'private') return false
        if (trigger.human !== true) return false
        const meta = trigger.meta
        if (meta?.injected === true || meta?.replayed === true || meta?.control === true) return false
        const owner = this.managementOwnerId()
        if (owner === '') return false
        return trigger.actor.id === owner
    }
    /** T05 (#99): fire-and-forget background auto-fill; never blocks or fails the Dialogue reply. */
    private scheduleStickerAutoFill(tag: string): void {
        void this.runStickerAutoFill(tag).catch(error => {
            this.traceRouter('sticker-auto-fill-failed', { tag, error: taskErrorCode(error) })
        })
    }
    /** T05/D6 (#99): owner-private auto-fill subject to the ingest service's daily limit (10) and tag cooldown. */
    private async runStickerAutoFill(tag: string): Promise<void> {
        const ingest = this.stickerIngest
        if (ingest === undefined || ingest === null || typeof ingest.autoFill !== 'function') return
        if (typeof ingest.autoFillStatus === 'function') {
            try {
                const status = ingest.autoFillStatus(tag, { audience: 'owner_private' })
                if (status?.allowed !== true) return
            } catch { return }
        }
        try {
            if (this.stickerStore.list({ tag }).length >= STICKER_AUTO_FILL_MIN_TAG_COUNT) return
        } catch { return }
        let candidates: readonly StickerWebCandidateInput[]
        try {
            candidates = this.stickerAutoFillCandidateSource !== undefined
                ? await this.stickerAutoFillCandidateSource(tag)
                : await this.defaultStickerAutoFillCandidates(tag)
        } catch { candidates = [] }
        try {
            await ingest.autoFill({ audience: 'owner_private', tag, candidates })
        } catch (error) {
            this.traceRouter('sticker-auto-fill-failed', { tag, error: taskErrorCode(error) })
        }
    }
    /** T05/D6 (#99): production candidate discovery through the host web-search seam; direct HTTPS image URLs only. */
    private async defaultStickerAutoFillCandidates(tag: string): Promise<StickerWebCandidateInput[]> {
        const web = this.ctx.get('web' as never) as
            | { search?: (request: { query: string; maxResults?: number }, signal?: AbortSignal) => Promise<{ sources?: readonly { url?: unknown }[] }> }
            | undefined
        if (web === undefined || web === null || typeof web.search !== 'function') return []
        let result: { sources?: readonly { url?: unknown }[] } | undefined
        try { result = await web.search({ query: `${tag} 表情包`, maxResults: 6 }, this.lifetime) } catch { return [] }
        const sources = Array.isArray(result?.sources) ? result.sources : []
        const candidates: StickerWebCandidateInput[] = []
        for (const source of sources) {
            const url = source?.url
            if (typeof url !== 'string' || !isHttpsStickerImageUrl(url)) continue
            candidates.push({ url, suggestedTags: [tag] })
            if (candidates.length >= 6) break
        }
        return candidates
    }
    /** T05/D3: `react_emoji` tool body; the target message id is always the host-bound `source_event_id`. */
    private async dialogueReactEmoji(logicalSessionId: string, args: { emoji: string }, exec: ToolRunContext): Promise<Record<string, unknown>> {
        const state = this.dialogueToolTurns.get(logicalSessionId)
        const refused = this.dialogueToolGuard(state, exec)
        if (refused !== undefined || state === undefined) return { ok: false, code: refused ?? 'DIALOGUE_TURN_NOT_ACTIVE' }
        // #94 D3: QQ private chats cannot take `set_msg_emoji_like`; refuse before touching the quota or the bridge.
        if (state.job.audience !== 'group') return { ok: false, code: 'PRIVATE_EMOJI_UNSUPPORTED' }
        if (state.emojis >= 1) return { ok: false, code: 'EMOJI_LIMIT' }
        const reaction = resolveDialogueReaction(args.emoji)
        if (reaction === undefined) return { ok: false, code: 'UNKNOWN_EMOJI' }
        const messageId = state.job.sourceEventId
            ?? (typeof state.job.trigger.meta?.source_event_id === 'string' ? state.job.trigger.meta.source_event_id : undefined)
        if (messageId === undefined || messageId === '') return { ok: false, code: 'SOURCE_MESSAGE_UNAVAILABLE' }
        const conversationId = state.job.channel?.address?.conversation_id ?? state.job.trigger.channel?.address?.conversation_id
        if (typeof conversationId !== 'string' || conversationId === '') return { ok: false, code: 'DIALOGUE_CHANNEL_MISSING' }
        // Attempts count, not successes: a missing bridge may not be retried into a spam loop inside one turn.
        state.emojis += 1
        try {
            const result = await this.dialogueBridgePorts.sendEmojiLike({
                channel: state.job.audience === 'group' ? 'group' : 'private',
                conversation_id: conversationId, message_id: messageId, emoji_id: reaction.emojiId,
            })
            if (result.ok !== true) {
                this.traceRouter('dialogue-emoji-unavailable', {
                    logicalSessionId, emoji: reaction.emoji, code: result.code ?? 'EMOJI_UNAVAILABLE',
                })
                return { ok: false, code: result.code ?? 'EMOJI_UNAVAILABLE' }
            }
            state.emojiSuccesses += 1
            this.traceRouter('dialogue-emoji-sent', { logicalSessionId, emoji: reaction.emoji, messageId })
            return { ok: true, emoji: reaction.emoji }
        } catch (error) {
            this.traceRouter('dialogue-emoji-failed', { logicalSessionId, emoji: reaction.emoji, error: taskErrorCode(error) })
            return { ok: false, code: 'EMOJI_UNAVAILABLE' }
        }
    }
    /** T05/D2: `finish_turn` tool body; `silent` is forbidden for every task-notice turn. */
    private dialogueFinishTurn(logicalSessionId: string, args: { mode: 'done' | 'silent' }, exec: ToolRunContext): Record<string, unknown> {
        const state = this.dialogueToolTurns.get(logicalSessionId)
        const refused = this.dialogueToolGuard(state, exec, true)
        if (refused !== undefined || state === undefined) return { ok: false, code: refused ?? 'DIALOGUE_TURN_NOT_ACTIVE' }
        if (args.mode === 'silent' && !state.allowSilent) return { ok: false, code: 'SILENT_FORBIDDEN' }
        state.concluded = true
        concludeToolTurn(exec)
        return { ok: true, mode: args.mode, bubbles: state.bubbles, stickers: state.stickers }
    }
    /**
     * A ticket was created: the acknowledgement is composed by Dialogue from a closed notice request, never by the decider.
     * A non-human test-directory event is the bounded exception: its queue acknowledgement is the deterministic text
     * (round-2 B6), and it NEVER falls through to the Dialogue path — an invalid/changed owner target or a stale
     * Assignment fails closed instead (no send, no re-target, no model-composed ack).
     * #94 D3: an owner-private human ticket acknowledges directly with natural spoken text — QQ private chats cannot
     * take `set_msg_emoji_like`, so there is no reaction and no delayed-text timer. Legacy persisted `ackEmojiEnabled` /
     * `ackDelayMs` values are ignored; a group task still acknowledges only in its verified owner-private task channel.
     */
    private enqueueTicketAck(ticketId: string): void {
        const ticket = this.store.tickets.get(ticketId)
        if (ticket === undefined) return
        const origin = this.store.triggers.get(ticket.origin.triggerId)
        if (origin === undefined) return
        // B03 outbound invariant: a group task's acknowledgement belongs to its verified private task channel.
        // A legacy group-origin ticket without one has NO ack target: it must never fall back to the group.
        const groupOrigin = origin.channel?.address?.kind === 'group'
        if (groupOrigin && ticket.taskChannel === undefined) return
        const channel = ticket.taskChannel ?? origin.channel
        if (channel === undefined) return
        const assignment = ticket.assignments.at(-1)
        const receiptId = `ack:${origin.id}`
        // Round-2 B6: a non-human environment event has no person's language or tone for Dialogue to follow, and the
        // real B6 run degraded exactly here to the generic fallback. Its acknowledgement is the deterministic queue
        // text on the same verified owner-private channel, under the SAME receipt id and Assignment ref (no new Outbox).
        if (origin.source === MYFISH_TEST_DIRECTORY && origin.human === false) {
            const target = this.environmentPrivateTarget(channel, origin.channel)
            // `ticket.created` fires with the new Assignment still `pending`; only an ended/terminal generation is refused.
            const live = assignment !== undefined && ticket.ended === undefined && assignment.state !== 'ended'
                && latestAssignment(ticket)?.id === assignment.id
            if (target === undefined || assignment === undefined || !live) {
                this.traceRouter('environment-ack-denied', {
                    ticketId: ticket.id,
                    code: target === undefined ? 'TARGET_UNAUTHORIZED' : 'ASSIGNMENT_NOT_LIVE',
                })
                return
            }
            this.outbox.send({
                id: receiptId, channel, text: ENVIRONMENT_QUEUE_TEXT, kind: 'acknowledgement', ticketId: ticket.id,
                execution: { ticketId: ticket.id, assignmentId: assignment.id, ownerEpoch: ticket.assignments.length }
            })
            this.traceRouter('environment-ack', { ticketId: ticket.id, receiptId })
            return
        }
        this.emitTicketAck(ticketId)
    }
    /**
     * #70 D3/D4: the acknowledgement prompt. Only the SAME private audience receives the clipped original words and
     * the real queue state; a group task's owner-private acknowledgement must never carry group text or group ids.
     */
    private ticketAckPrompt(ticket: Ticket, origin: Trigger): string {
        // A3: the full contract projection — D15 `ack` at the start, the read-only ledger state, no publication facts yet.
        const notice = { kind: 'task_notice', ticketId: ticket.id, status: 'queued', noticeKind: 'ack', executionState: executionStateProjection(ticket), nextAction: 'none' }
        const lines = [`用一句自然的日常口语（跟对方说同一种语言）把下面这件事的进展告诉对方，就像刚接下时随口说一声那样。${DIALOGUE_NOTICE_CONSTRAINTS}`]
        if (origin.channel?.address?.kind === 'private' && ticket.taskChannel === undefined) {
            lines.push(this.isWorkerQueueBusy(ticket.id)
                ? '现在并发已满，这件事需要排队稍等一会儿，可以顺口提一句，但不要说具体要等多久。'
                : '已接手开始处理了，照实说正在处理即可，不要暗示还需要等候。')
            const original = truncateDialogueBubble(origin.text ?? '', 120)
            if (original.trim() !== '') lines.push(`对方刚才的原话（可能已被截断，只保留前面一小段）：${JSON.stringify(original)}`)
        }
        lines.push(JSON.stringify(notice))
        return lines.join('\n')
    }
    /** #70 D4: true while the worker pool is saturated or another ticket is still queued for a slot. */
    private isWorkerQueueBusy(ticketId?: string): boolean {
        try {
            const active = this.executor.activeCount()
            if (active >= this.store.settings().executor.maxWorkers) return true
            let queued = executorLoad(this.store, active).queued
            // `ticket.created` fires before the launch effect runs, so the acknowledged ticket itself can still look
            // queued; only OTHER waiting tickets mean real contention for the same worker slots.
            if (ticketId !== undefined) {
                const ticket = this.store.tickets.get(ticketId)
                if (ticket !== undefined && ticket.ended === undefined) {
                    const stage = ticketStage(ticket)
                    if (stage.stage === 'working' && stage.action === 'queued') queued -= 1
                }
            }
            return queued > 0
        } catch { return false }
    }
    /** #70: enqueue the one Dialogue acknowledgement turn for a ticket; the text is composed from the closed notice. */
    private emitTicketAck(ticketId: string): void {
        const ticket = this.store.tickets.get(ticketId)
        if (ticket === undefined) return
        const origin = this.store.triggers.get(ticket.origin.triggerId)
        if (origin === undefined) return
        // B03 outbound invariant: a group task's acknowledgement belongs to its verified private task channel.
        const groupOrigin = origin.channel?.address?.kind === 'group'
        if (groupOrigin && ticket.taskChannel === undefined) return
        const channel = ticket.taskChannel ?? origin.channel
        if (channel === undefined) return
        const assignment = ticket.assignments.at(-1)
        const receiptId = `ack:${origin.id}`
        if (channel.address.kind === 'private') this.privateThreadOwners.set(channel.thread, origin.actor.id)
        const ackLogical = `dialogue:${channel.address.kind === 'private' ? 'private' : 'group'}:${channel.thread}`
        const job: DialogueJob = {
            trigger: origin, logicalSessionId: ackLogical, generation: this.sessionGeneration(ackLogical),
            scope: ticket.taskChannel === undefined ? this.roleScope(origin) : `qq:private:${channel.thread}`,
            audience: channel.address.kind === 'private' ? 'private' : 'group',
            prompt: this.ticketAckPrompt(ticket, origin),
            receiptId, kind: 'acknowledgement', ticketId: ticket.id, captureOriginTicketId: ticket.id, channel,
            ...(assignment === undefined ? {} : { execution: { ticketId: ticket.id, assignmentId: assignment.id, ownerEpoch: ticket.assignments.length } })
        }
        this.enqueueImmediateDialogueJob(job, { kind: 'dialogue-notice' })
    }
    /**
     * B04: a terminal PR notice is natural expression, so each target is expressed by the Dialogue role from a closed
     * notice request; the fixed desensitized text from `pullEndNotices` is used ONLY when the mouth fails twice.
     * The target/execution/idempotency facts are the trusted ones the Outbox fences on (never model-chosen).
     */
    private enqueueTicketTerminal(ticketId: string, messages: readonly OutboundMessage[]): void {
        const ticket = this.store.tickets.get(ticketId)
        const origin = ticket === undefined ? undefined : this.store.triggers.get(ticket.origin.triggerId)
        if (ticket === undefined || origin === undefined) return
        // Round-2 B6: a non-human directory ticket's only owner-facing terminal expression is its deterministic metadata
        // report (`onArtifactPublished`). Its ended path (`pullEndNotices` over a directory ticket's source threads) yields
        // no pull message today; this guard keeps every future terminal path from adding a second Dialogue text.
        if (origin.source === MYFISH_TEST_DIRECTORY && origin.human === false) return
        for (const message of messages) {
            if (message.kind !== 'notice') continue
            // A short group-origin task was already delivered as text; its sealed artifact is not sent as a second file notice.
            if (this.store.get(`myfish:text-delivery:${ticket.id}`) !== undefined) continue
            const audience: 'group' | 'private' = message.channel.address.kind === 'private' ? 'private' : 'group'
            const logical = `dialogue:${audience}:${message.channel.thread}`
            // A3: a terminal PR notice carries the same closed contract projection (D15 `terminal` + the ledger state);
            // the outcome word `updated` is the fallback text's own business, never a field of the notice.
            const notice = { kind: 'task_notice', ticketId, status: 'done', noticeKind: 'terminal', executionState: executionStateProjection(ticket), nextAction: 'none' }
            const job: DialogueJob = {
                trigger: origin,
                logicalSessionId: logical, scope: `qq:${audience}:${message.channel.thread}`, audience, generation: this.sessionGeneration(logical),
                prompt: `用一句自然的日常口语（跟对方说同一种语言）把下面这件事的状态告诉对方，就像顺手说一声那样。${DIALOGUE_NOTICE_CONSTRAINTS}不要编造链接。\n${JSON.stringify(notice)}`,
                receiptId: message.id, kind: 'notice', fallbackText: message.text, channel: message.channel, ticketId,
                captureOriginTicketId: ticketId,
                ...(message.execution === undefined ? {} : { execution: message.execution })
            }
            if (!this.enqueueImmediateDialogueJob(job, { kind: 'dialogue-notice' })) return
        }
    }

    /**
     * Schedules the Brain's direct execution round for a ticket whose current Assignment runs in `direct` mode (R3 §3.1).
     * The round is a separate purpose-isolated session per ticket: its budget is the ticket's durable direct budget, its
     * epoch is the ticket's owner epoch, and every tool call re-validates the trusted ExecutionRef against the ledger.
     * `recoveryNote` carries only what a crashed round must re-confirm — never a re-run of already-confirmed effects.
     */
    private enqueueTaskExecution(ticketId: string, recoveryNote?: string): void {
        // The isolated test supplies a report through the Engine; only an explicit real B6 case opens a direct model round.
        if (this.b6Isolation !== undefined && this.b6Isolation.openModelRound !== true) return
        const ticket = this.store.tickets.get(ticketId)
        if (ticket === undefined) return
        const assignment = runningAssignment(ticket) ?? latestAssignment(ticket)
        if (assignment === undefined || assignment.mode !== 'direct' || assignment.state === 'ended') return
        const dispatchLimit = this.directDispatchLimit(ticket)
        if (assignment.report === undefined && (ticket.taskBudget?.dispatches ?? 0) >= dispatchLimit) {
            this.traceTaskExecution(ticketId, assignment.id, 'round-skipped-budget-exhausted', {
                dispatches: ticket.taskBudget?.dispatches ?? 0, max_dispatches: dispatchLimit,
                pending_inputs: ticket.undelivered.length
            })
            // P1-3: a budget exhausted with no report can neither report nor act (the guard reserves the last slot for a
            // report, and a report call that fails after its reservation still spends the slot). When no round is open — a
            // restart recovery or a re-route onto a dead round — the ticket ends deterministically instead of staying open
            // forever; an open round ends the ticket itself when it idles without a report (the `round-idle-no-report` branch).
            if (this.taskSessions.get(ticketId) === undefined) this.endBudgetExhaustedTicket(ticketId)
            return
        }
        if (assignment.state === 'pending') this.engine.assignmentStarted(ticketId, assignment.id)
        const origin = this.store.triggers.get(ticket.origin.triggerId)
        const channel = ticket.taskChannel ?? origin?.channel
        const audience: 'group' | 'private' = channel?.address?.kind === 'private' ? 'private' : 'group'
        const scope = channel === undefined ? 'qq:unknown' : `qq:${audience}:${channel.thread}`
        const logical = `task:${ticketId}`
        this.roleScopes.set(logical, scope)
        this.traceTaskExecution(ticketId, assignment.id, 'round-queued', {
            recovery: recoveryNote !== undefined,
            dispatches: ticket.taskBudget?.dispatches ?? 0, max_dispatches: this.directDispatchLimit(ticket)
        })
        this.schedule(`brain:${logical}`, async () => {
            this.traceTaskExecution(ticketId, assignment.id, 'round-started', { recovery: recoveryNote !== undefined })
            try {
                const generation = this.sessionGeneration(logical)
                this.traceTaskExecution(ticketId, assignment.id, 'session-open-started')
                const handle = await this.roleSessions.open({
                    logicalSessionId: logical, role: 'brain', purpose: 'task-execution', generation,
                    audience: 'task', taskRef: ticketId, at: new Date().toISOString()
                })
                this.traceTaskExecution(ticketId, assignment.id, 'session-opened', { agent_session_id: handle.agentSessionId })
                const agent = this.ctx.agents.get(handle.agentSessionId as SessionId)
                if (agent === undefined) { this.traceTaskExecution(ticketId, assignment.id, 'agent-missing'); throw new Error('TASK_AGENT_MISSING') }
                const current = this.store.tickets.get(ticketId)
                if (current === undefined || !liveTicket(current)) return
                // E03 barrier at the round's prepare point: a denied scope or a revoked consumed source never opens the round.
                this.admission.assert(scope)
                this.taskSessions.set(ticketId, handle.agentSessionId)
                this.taskTicketsByAgent.set(handle.agentSessionId, ticketId)
                const card = {
                    ticket_id: ticketId, title: ticket.title.slice(0, 200),
                    ...(ticket.execution?.assignment ? { assignment: ticket.execution.assignment.slice(0, 2000) } : {}),
                    ...(recoveryNote ? { recovery: recoveryNote } : {}), ...(origin ? { request: origin.text.slice(0, 2000) } : {})
                }
                const environmentTask = origin?.source === MYFISH_TEST_DIRECTORY
                const prompt = `Execute the accepted task yourself, inside the mandate and the direct execution budget (at most `
                    + `${this.directDispatchLimit(ticket)} real tool dispatches and ${DIRECT_MAX_TOOL_MS} ms of tool time for the whole ticket; `
                    + `shell, interpreters, builds and any unapproved tool are closed). The Router has supplied the request and assignment below; `
                    + `do not spend dispatches re-reading this ticket or assignment. A final orchestrator_report is mandatory and consumes a real dispatch; `
                    + `for QQ direct tasks, use at most one non-report tool call and reserve a dispatch for the report. `
                    + (environmentTask ? `Follow the test-source assignment exactly; report only its permitted facts. `
                        : `For a self-contained Markdown request, report directly: state=ready, document_kind=result, document_body with the Markdown, `
                        + `and document_filename exactly as requested. A named Markdown body must be at most 65536 UTF-8 bytes and have no extra artifacts. `)
                    + `Never send results yourself and never redo an effect reported unresolved.\n${JSON.stringify(card)}`
                this.traceTaskExecution(ticketId, assignment.id, 'followup-sent', { dispatches: this.store.tickets.get(ticketId)?.taskBudget?.dispatches ?? 0 })
                agent.followup(createUserMessage({ content: [{ type: 'text', text: prompt }], source: { kind: 'user', origin: 'myfish-router' } }))
                this.traceTaskExecution(ticketId, assignment.id, 'idle-wait-started')
                await agent.whenIdle()
                const finalTicket = this.store.tickets.get(ticketId)
                const finalAssignment = finalTicket?.assignments.find(item => item.id === assignment.id)
                const report = finalAssignment?.report
                this.traceTaskExecution(ticketId, assignment.id, report ? 'round-idle-reported' : 'round-idle-no-report', {
                    ...(report ? { report_state: report.state, report_revision: report.revision ?? null, has_document: report.document !== undefined } : {}),
                    dispatches: finalTicket?.taskBudget?.dispatches ?? 0, max_dispatches: this.directDispatchLimit(finalTicket ?? ticket),
                    tool_ms: finalTicket?.taskBudget?.toolMs ?? 0
                })
                // A5: inputs that reached the ticket while no round was open are flushed into the now-live session.
                const flushed = this.store.tickets.get(ticketId)
                const flushAssignment = flushed !== undefined && liveTicket(flushed) ? runningAssignment(flushed) : undefined
                if (flushed !== undefined && flushAssignment !== undefined && flushAssignment.id === assignment.id && flushed.undelivered.length) {
                    this.executor.deliver(flushed, flushAssignment)
                }
                // P1-3: a round that idled with its dispatch budget spent and still no report is over — every later call is
                // refused, so the ticket ends deterministically instead of staying open (the R4 real run's stuck tickets).
                const spent = this.store.tickets.get(ticketId)
                if (spent !== undefined && liveTicket(spent) && report === undefined
                    && (spent.taskBudget?.dispatches ?? 0) >= this.directDispatchLimit(spent)) {
                    this.traceTaskExecution(ticketId, assignment.id, 'round-terminal-budget-exhausted', {
                        dispatches: spent.taskBudget?.dispatches ?? 0, max_dispatches: this.directDispatchLimit(spent),
                        pending_inputs: spent.undelivered.length
                    })
                    this.endBudgetExhaustedTicket(ticketId)
                }
            } catch (error) {
                this.traceTaskExecution(ticketId, assignment.id, 'round-failed', {
                    code: taskErrorCode(error),
                    dispatches: this.store.tickets.get(ticketId)?.taskBudget?.dispatches ?? 0
                })
                throw error
            }
        })
    }
    /**
     * The deterministic executor-side give-up of a direct ticket whose dispatch budget was spent without any report
     * (P1-3): the ledger records `dropped` — never a fabricated Report — and the `ticket.ended` handler's mechanical
     * status-only fallback notifies the owner. The ending also stops the executor, so no model round reopens.
     */
    private endBudgetExhaustedTicket(ticketId: string): void {
        this.engine.endTicketByExecutor(ticketId, 'dropped', 'dispatch budget exhausted without a report')
    }
    /** The stable delivery key of one artifact delivery: target, notice kind, document origin, manifest revision and package hash (R3 §3.4). */
    private artifactDeliveryKey(ticket: Ticket, manifestRevision: number, packageSha256: string): string {
        const origin = this.store.triggers.get(ticket.origin.triggerId)
        const channel = ticket.taskChannel ?? origin?.channel
        const target = `${channel?.source ?? 'unknown'}:${channel?.address.kind ?? 'unknown'}:${channel?.address.conversation_id ?? 'unknown'}`
        return key('delivery', target, 'terminal', JSON.stringify({ ticket_id: ticket.id, origin: ticket.origin, ended: ticket.ended?.outcome ?? null }),
            String(manifestRevision), packageSha256)
    }
    /**
     * Round-2 B6: the CURRENT policy-authorized owner-private target of a non-human directory event, or undefined.
     * The intake pins the trigger's channel from the owner policy at cut time; a later owner change, a substituted
     * `ticket.taskChannel`, a malformed address, an unreadable/unhealthy policy or a durably denied admission scope must
     * fail closed — never redirected to another channel, never handed to Dialogue.
     */
    private environmentPrivateTarget(channel: ChannelRef | undefined, triggerChannel: ChannelRef | undefined): string | undefined {
        // The delivery target must be the event's OWN channel: a substituted ticket target never redirects the report,
        // even when the live policy's first owner was changed to that new target as well.
        if (channel === undefined || triggerChannel === undefined) return undefined
        if (channel.source !== triggerChannel.source || channel.thread !== triggerChannel.thread
            || channel.address.kind !== triggerChannel.address.kind
            || channel.address.conversation_id !== triggerChannel.address.conversation_id) return undefined
        if (channel.source !== QQ_SOURCE || channel.address.kind !== 'private') return undefined
        const thread = channel.thread
        if (thread === '' || channel.address.conversation_id !== thread) return undefined
        const policy = this.channelPolicySource?.()
        if (policy === undefined || !this.channelPolicyHealthy) return undefined
        if (policy.owner_ids[0] !== thread || !policy.owner_ids.includes(thread)) return undefined
        // Deny-before-reuse: a durably removed (or revoked/re-granted) owner scope stays closed until explicitly allowed.
        if (this.admission.state(`qq:private:${thread}`).denied) return undefined
        return thread
    }
    /**
     * Round-2 B6: the test-directory report's exact Chinese metadata-only line, from the trusted trigger facts only.
     * `undefined` for any other origin, audience or malformed field; the caller fails the environment report closed
     * instead of falling back to the model's wording, a file, or another target.
     */
    private environmentReportTextOf(origin: Trigger | undefined, channel: ChannelRef): string | undefined {
        if (origin?.source !== MYFISH_TEST_DIRECTORY || origin.human !== false || channel.address.kind !== 'private') return undefined
        return environmentReportText({
            relative_path: origin.meta.relative_path,
            bytes: origin.meta.bytes,
            sha256: origin.meta.sha256,
            observed_at: origin.at,
        })
    }
    /**
     * #48 D7/D8: the ONE short-result text delivery path, shared by the ready-report wake and the sealed publication seam.
     * It records the per-ticket text-delivery marker (suppressing the terminal file notice and any `status_only` seal),
     * traces the intent, and in local mode hands the text to the controlled `result_delivery` callback; a repository
     * backend runtime keeps its historical direct Outbox text send so a short result still reaches the owner.
     */
    private deliverShortResult(ticket: Ticket, channel: ChannelRef, origin: Trigger | undefined,
        assignment: Ticket['assignments'][number] | undefined, report: NonNullable<Ticket['assignments'][number]['report']>,
        deliveryText: string, forceText = false): void {
        const textIntentId = key('text-delivery', ticket.id, report.at ?? '', String(report.revision ?? ''))
        // Brain callbacks exist only in the local deployment backend (see `wakeBrainForEvent`); a repository-backend
        // runtime keeps its historical direct Outbox text send so a short result still reaches the owner.
        const localDeployment = this.configured() && this.setup.deployment.mode === 'local'
        if (localDeployment) {
            const registered = this.enqueueResultDelivery(ticket, channel, origin, assignment, deliveryText)
            if (!registered) {
                // D2 (#104): never write the text-delivery dedupe marker before the callback has a recoverable registration.
                this.traceRouter('task-text-delivery-deferred', { ticketId: ticket.id, intentId: textIntentId, reason: 'CALLBACK_QUEUE_UNAVAILABLE' })
                return
            }
            this.store.set(`myfish:text-delivery:${ticket.id}`, { intentId: textIntentId, at: report.at ?? new Date().toISOString() })
            this.traceRouter('task-text-delivery', { ticketId: ticket.id, intentId: textIntentId, chars: deliveryText.length })
            return
        }
        const reportArtifacts = report.document?.artifacts ?? []
        if (forceText || shouldDeliverReportAsText({ channelKind: channel.address.kind, reportBody: deliveryText, artifactCount: reportArtifacts.length })) {
            this.outbox.send({
                id: textIntentId, channel, text: deliveryText, kind: 'notice', ticketId: ticket.id,
                ...(assignment === undefined ? {} : { execution: { ticketId: ticket.id, assignmentId: assignment.id, ownerEpoch: ticket.assignments.length } })
            })
        }
        this.store.set(`myfish:text-delivery:${ticket.id}`, { intentId: textIntentId, at: report.at ?? new Date().toISOString() })
        this.traceRouter('task-text-delivery', { ticketId: ticket.id, intentId: textIntentId, chars: deliveryText.length })
    }
    /**
     * A sealed document is published: record the unique artifact intent on the ONE Outbox (idempotent by delivery key) and
     * enqueue the Dialogue role's closed task notice. The notice carries only the neutral filename — never the body.
     */
    private onArtifactPublished(info: { ticketId: string; manifestId: string; manifestRevision: number; filename: string; bytes: number; packageSha256: string }): void {
        const ticket = this.store.tickets.get(info.ticketId)
        if (ticket === undefined) return
        const origin = this.store.triggers.get(ticket.origin.triggerId)
        const channel = ticket.taskChannel ?? origin?.channel
        if (channel === undefined) return
        const assignment = runningAssignment(ticket) ?? latestAssignment(ticket)
        // Owner decision (2026-11-28): a short task result is delivered as text, not as a file. This is limited to a
        // group-origin task's verified private task channel; ordinary private tickets and long results keep the artifact
        // path. The text is the task report body; no file intent is created and the terminal file notice is suppressed for
        // this ticket (see `enqueueTicketTerminal`), so no owner/group file is attempted.
        const report = latestReport(ticket)
        const reportArtifacts = report?.document?.artifacts ?? []
        // #48 D7/D8: a ready ticket whose result carries no workspace attachment is resolved to its user-visible text
        // (document_body first, summary fallback); at most SHORT_TASK_TEXT_MAX characters it is a short result.
        const deliveryText = resolveReportDeliveryText(report)
        const shortResult = report?.state === 'ready' && reportArtifacts.length === 0 && isShortTaskResult(deliveryText)
        // D3 (#58): the persisted ticket delivery mode decides chat-seal vs file-approval; historical tickets default to chat.
        const deliveryMode = ticketDeliveryMode(ticket)
        const audience: 'private' | 'group' = channel.address.kind === 'private' ? 'private' : 'group'
        const recentSummary = this.recentSummaryText(report, deliveryText, audience)
        const longSummary = this.longResultSummaryText(report, deliveryText, audience)
        const fileSummary = shortResult && deliveryText !== ''
            ? sanitizeResultDeliveryText(deliveryText, 1000, { audience })
            : longSummary
        const windowSummary = shortResult && deliveryText !== ''
            ? sanitizeResultDeliveryText(deliveryText, 300, { audience })
            : recentSummary !== '' ? recentSummary : sanitizeResultDeliveryText(ticket.title, 300, { audience })
        const gatedSummary = deliveryMode === 'file' && fileSummary !== '' ? fileSummary : deliveryText
        // Round-2 B6: a test-directory report is the card's exact Chinese metadata line (same user-visible facts, never the
        // file body or the model's wording), under the same text-delivery intent and marker that suppress the file notice.
        // A missing report, unrenderable metadata, an unexpected artifact, a non-private/changed/unauthorized owner target
        // or a report from a superseded Assignment FAILS CLOSED: the event source may never be expressed by the model's
        // wording or by a file, and never re-targeted to another owner/group.
        const environmentOrigin = origin?.source === MYFISH_TEST_DIRECTORY && origin.human === false
        if (environmentOrigin) {
            const target = this.environmentPrivateTarget(channel, origin?.channel)
            const reportAssignment = report === undefined ? undefined : ticket.assignments.findLast(item => item.report === report)
            const generationLive = report !== undefined && reportAssignment === ticket.assignments.at(-1)
            const environmentText = target === undefined || report?.document === undefined || !generationLive
                ? undefined : this.environmentReportTextOf(origin!, channel)
            if (environmentText !== undefined && reportArtifacts.length === 0) {
                const reportedAt = report?.at ?? ''
                const textIntentId = key('text-delivery', ticket.id, reportedAt, String(report?.revision ?? ''))
                this.outbox.send({
                    id: textIntentId, channel, text: environmentText, kind: 'notice', ticketId: ticket.id,
                    ...(reportAssignment === undefined ? {} : { execution: {
                        ticketId: ticket.id, assignmentId: reportAssignment.id, ownerEpoch: ticket.assignments.indexOf(reportAssignment) + 1,
                    } })
                })
                this.store.set(`myfish:text-delivery:${ticket.id}`, { intentId: textIntentId, at: reportedAt })
                this.traceRouter('task-text-delivery', { ticketId: ticket.id, intentId: textIntentId, chars: environmentText.length, environment: true })
                return
            }
            this.traceRouter('environment-report-denied', {
                ticketId: ticket.id,
                code: target === undefined ? 'TARGET_UNAUTHORIZED'
                    : report?.document === undefined ? 'NO_REPORT_DOCUMENT'
                        : reportArtifacts.length > 0 ? 'UNEXPECTED_ARTIFACTS'
                            : !generationLive ? 'STALE_REPORT_GENERATION' : 'METADATA_UNRENDERABLE',
            })
            return
        }
        // #48 D7: a short result (≤ SHORT_TASK_TEXT_MAX, no attachment) is never sealed as a file and never gets a file
        // approval. It runs through the controlled `result_delivery` callback: Brain → Dialogue relays the text in
        // 1–3 private / 1–2 group bubbles (a private task result to the owner's private chat, an ordinary group result in
        // its own group). A private ticket result and every long document/attachment still go only to the owner's DM.
        // It is checked BEFORE the status-only guard so a summary-only ready report (whose ledger fallback manifest is
        // `status_only`) still delivers its short text instead of silently vanishing.
        let textDelivered = false
        if (shortResult && report !== undefined && deliveryMode !== 'file') {
            // Any other short result (e.g. a group channel in a repository deployment) has no Brain role to relay it;
            // the marker inside `deliverShortResult` still suppresses the file notice, so it ends as a clean text send
            // rather than an approval.
            this.deliverShortResult(ticket, channel, origin, assignment, report, deliveryText)
            this.recordRecentTicketSummary(ticket, channel, 'queued', { summary: windowSummary })
            return
        }
        // #48 D8: a `status_only` placeholder manifest (a ledger-status fallback or a report document of kind status_only)
        // is never delivered as a file or a file-approval card; it stays an internal ledger/console record and no
        // `myfish.file.upload` approval is ever minted for it.
        const manifestOrigin = this.store.get(KV.artifacts.manifest(info.manifestId))?.origin.kind
        if (report?.document?.kind === 'status_only' || manifestOrigin === 'ledger_status') {
            this.traceRouter('status-only-no-file-approval', { ticketId: ticket.id, manifestId: info.manifestId })
            return
        }
        // Historical M34/B5 file branches stay isolated and take precedence over the chat default (an explicit file batch).
        const b5FilesOnly = this.machine.requireB5FileSupplement === true || hasB5FileSupplementMarker(this.store)
        const m34Permit = m34PermitActive(this.store)
        const historicalFile = b5FilesOnly || m34Permit
        // D3 (#58): delivery_mode=chat seals a long or attachment-bearing result silently in the console. The owner still
        // gets a short sanitized conversational conclusion through result_delivery; no file-approval card or gated notice.
        if (deliveryMode === 'chat' && !historicalFile) {
            if (report?.state === 'ready') {
                const conclusion = longSummary !== '' ? longSummary : '任务已完成，完整结果已封存在控制台。'
                this.deliverShortResult(ticket, channel, origin, assignment, report, conclusion, true)
                this.recordRecentTicketSummary(ticket, channel, 'sealed_silent', {
                    summary: recentSummary !== '' ? recentSummary : windowSummary,
                    filename: info.filename,
                })
                this.traceRouter('chat-silent-seal', {
                    ticketId: ticket.id, manifestId: info.manifestId, attachments: reportArtifacts.length,
                })
                return
            }
            this.traceRouter('chat-delivery-no-approval', { ticketId: ticket.id, manifestId: info.manifestId })
            return
        }
        const fileCapabilityOn = this.qqFileCapabilityEnabled()
        // D3 (#58): delivery_mode=file speaks the brief conclusion, then asks for the one-time file approval when QQ
        // private file upload is verified. Without the capability the existing gated notice already carries the
        // summary + enable-upload guidance (so no duplicate result_delivery); a group target never receives a file approval.
        if (deliveryMode === 'file') {
            if (channel.address.kind !== 'private') {
                if (!textDelivered && report !== undefined) {
                    const conclusion = fileSummary !== '' ? fileSummary : '任务已完成，完整结果已封存在控制台。'
                    this.deliverShortResult(ticket, channel, origin, assignment, report, conclusion, true)
                    textDelivered = true
                }
                this.recordRecentTicketSummary(ticket, channel, 'queued', {
                    summary: windowSummary,
                    filename: info.filename,
                })
                this.traceRouter('file-approval-group-suppressed', { ticketId: ticket.id, manifestId: info.manifestId })
                return
            }
            if (fileCapabilityOn && !historicalFile) {
                if (!textDelivered && report !== undefined) {
                    const conclusion = fileSummary !== '' ? fileSummary : '任务已完成，完整结果已封存在控制台。'
                    this.deliverShortResult(ticket, channel, origin, assignment, report, conclusion, true)
                    textDelivered = true
                }
                this.recordRecentTicketSummary(ticket, channel, 'queued', {
                    summary: windowSummary,
                    filename: info.filename,
                })
            }
        }
        const intentId = key('artifact-delivery', this.artifactDeliveryKey(ticket, info.manifestRevision, info.packageSha256))
        // Historical M34 remains an isolated branch. A non-M34 R4/R5 file is not placed on the Outbox until a precise
        // owner-private approval has been consumed; the approval transaction creates this one stable file intent.
        if (b5FilesOnly && m34Permit) {
            this.traceRouter('file-approval-not-issued', { ticketId: ticket.id, intentId, code: 'B5_FILE_SUPPLEMENT_M34_CONFLICT' })
            return
        }
        // #48 D10: the QQ private file capability gate runs before ANY file path (including a live M34 permit); an M34
        // batch that needs the file therefore also requires the owner to enable QQ file upload in the console first.
        const m34Bound = !b5FilesOnly && fileCapabilityOn && this.m34BindArtifact(intentId, info, channel)
        if (!b5FilesOnly && fileCapabilityOn && (m34Bound || m34Permit)) {
            this.outbox.send({
                id: intentId, channel, text: '', kind: 'notice', ticketId: ticket.id,
                ...(assignment !== undefined ? { execution: { ticketId: ticket.id, assignmentId: assignment.id, ownerEpoch: ticket.assignments.length } } : {}),
                artifact: {
                    manifestId: info.manifestId, manifestRevision: info.manifestRevision, packageArtifactId: key('artifact-package', info.manifestId),
                    bytes: info.bytes, packageSha256: info.packageSha256, filename: info.filename, deliveryKey: intentId, noticeKind: 'terminal'
                }
            })
            if (!m34Bound) this.enqueueTaskNotice(ticket, channel, info.filename, intentId)
            this.recordRecentTicketSummary(ticket, channel, 'queued', {
                summary: windowSummary,
                filename: info.filename,
            })
            return
        }
        // #48 D10: a long document (> SHORT_TASK_TEXT_MAX) or workspace attachment to the owner's DM is gated on the
        // QQ private file capability. When it is not enabled/verified, no "待批准" card is sent; Brain → Dialogue gets a
        // summary plus the explicit "sealed in the console, enable QQ file upload first" guidance instead.
        if (!fileCapabilityOn) {
            this.traceRouter('file-approval-gated', { ticketId: ticket.id, intentId, code: 'FILE_CAPABILITY_NOT_ENABLED' })
            const enqueued = this.enqueueGatedFileNotice(ticket, channel, origin, assignment, gatedSummary)
            if (enqueued) {
                this.recordRecentTicketSummary(ticket, channel, 'gated', {
                    summary: windowSummary,
                    filename: info.filename,
                })
            }
            return
        }
        const issued = this.requestArtifactFileApproval(ticket, channel, info, intentId)
        if (issued) {
            this.recordRecentTicketSummary(ticket, channel, 'file_approval_sent', {
                summary: windowSummary,
                filename: info.filename,
            })
        }
    }
    /**
     * #48 D7: the controlled `result_delivery` callback (Brain → Dialogue). A short result text is handed to Brain, which
     * confirms with `brain_progress_notify`, and Dialogue relays it naturally (1–3 private / 1–2 group bubbles). The
     * target is the ticket's private task channel when it has one (a private/group task result goes to the owner's DM),
     * or the origin conversation for an ordinary group ticket with no private mapping.
     */
    private enqueueResultDelivery(ticket: Ticket, channel: ChannelRef, origin: Trigger | undefined, assignment: Ticket['assignments'][number] | undefined,
        text: string): boolean {
        if (origin === undefined) return false
        const eventId = `result:${ticket.id}:${String(assignment?.report?.revision ?? assignment?.report?.at ?? '')}`
        const key = KV.router.brainWake(eventId)
        if (this.store.get(key) !== undefined) return true
        const callback: BrainCallback = {
            eventId, ticketId: ticket.id, ...(assignment === undefined ? {} : { assignmentId: assignment.id }), state: 'result',
            summary: '任务结果已产出，等待交付', channel, resultDeliveryText: text,
        }
        return this.enqueueBrainCallback(callback, origin, {
            wake: { key, value: { schema_version: 1, at: new Date().toISOString(), kind: 'report' } },
            trace: { result: true }, refusedTrace: 'result-delivery-queue-refused',
        })
    }
    /** #48 D7: Brain failed before consuming a result_delivery callback — relay the short text directly to Dialogue. */
    private enqueueResultDeliveryFallback(job: BrainJob, callback: BrainCallback, origin: Trigger): void {
        if (callback.consumed === true || callback.resultDeliveryText === undefined) return
        callback.consumed = true
        this.enqueueResultDeliveryDialogue(job, callback, callback.resultDeliveryText, true)
    }
    /** #48 D7: enqueue the Dialogue `result_delivery` turn carrying the short result text (1–3 private / 1–2 group bubbles). */
    private enqueueResultDeliveryDialogue(job: BrainJob, callback: BrainCallback, text: string, fallback: boolean): void {
        try {
            const audience: 'group' | 'private' = callback.channel.address.kind === 'private' ? 'private' : 'group'
            const logical = `dialogue:${audience}:${callback.channel.thread}`
            const receiptId = `result-delivery:${callback.eventId}`
            const notifyKey = KV.router.brainNotify(callback.eventId)
            if (this.store.get(notifyKey) !== undefined) return
            const safeText = sanitizeResultDeliveryText(text, 1000, { audience })
            const safeTitle = callback.title === undefined ? undefined : sanitizeResultDeliveryText(callback.title, 120, { audience })
            const payload = {
                kind: 'result_delivery', ticket_id: callback.ticketId,
                result_text: safeText,
                ...(safeTitle === undefined ? {} : { title: safeTitle }),
            }
            const prompt = `${RESULT_DELIVERY_INSTRUCTION}${audience === 'group' ? '群聊结果限制 1–2 条短气泡。' : '私聊结果限制 1–3 条短气泡。'} 可以保留关键数据与来源链接。\n${JSON.stringify(payload)}`
            // R1 §7.2: a ticket-bound Outbox intent must cite its trusted Assignment ref; the Outbox refuses a
            // ticketId-only intent at submit. A result delivery is bound to the reporting ticket, so cite it here.
            const ticket = this.store.tickets.get(callback.ticketId)
            const execution = ticket === undefined ? undefined : executionRefOf(ticket)
            const dialogueJob: DialogueJob = {
                trigger: job.trigger, logicalSessionId: logical, scope: job.scope, audience,
                generation: this.sessionGeneration(logical), prompt, receiptId, kind: 'reply',
                channel: callback.channel, captureOriginTicketId: callback.ticketId,
                ...(execution === undefined ? {} : { ticketId: callback.ticketId, execution }),
                // D7: if the Dialogue turn fails or ends empty, the fallback bubble is the faithful result text itself
                // (never a generic "could not reply" line that would drop the result the user asked for).
                fallbackText: safeText,
                resultDelivery: { ticketId: callback.ticketId, text: safeText, audience,
                    ...(safeTitle === undefined ? {} : { title: safeTitle }) },
            }
            const registered = this.enqueueImmediateDialogueJob(dialogueJob, {
                kind: 'dialogue-notice', refusedTrace: 'result-delivery-queue-refused',
            })
            if (!registered) return
            this.store.set(notifyKey, { schema_version: 1, at: new Date().toISOString(), kind: 'notify', receipt_id: receiptId })
            this.traceRouter(fallback ? 'result-delivery-fallback' : 'result-delivery', { logicalSessionId: job.logicalSessionId, eventId: callback.eventId, receiptId })
        } catch (error) {
            this.traceRouter('result-delivery-failed', { logicalSessionId: job.logicalSessionId, eventId: callback.eventId, error: String(error) })
        }
    }
    /** #48 D10: file-capability-gated long document/attachment — Brain → Dialogue sends a summary + enable-upload guidance. */
    private enqueueGatedFileNotice(ticket: Ticket, channel: ChannelRef, origin: Trigger | undefined,
        assignment: Ticket['assignments'][number] | undefined, deliveryText: string): boolean {
        if (origin === undefined) return false
        const audience: 'group' | 'private' = channel.address.kind === 'private' ? 'private' : 'group'
        const eventId = `file-gated:${ticket.id}:${String(assignment?.report?.revision ?? assignment?.report?.at ?? '')}`
        const key = KV.router.brainWake(eventId)
        if (this.store.get(key) !== undefined) return true
        const summary = sanitizeResultDeliveryText(deliveryText, 300, { audience })
        const callback: BrainCallback = {
            eventId, ticketId: ticket.id, ...(assignment === undefined ? {} : { assignmentId: assignment.id }), state: 'gated',
            summary: summary !== '' ? summary : '完整文档或附件已封存在控制台。', channel, gatedFile: true, title: ticket.title,
        }
        const registered = this.enqueueBrainCallback(callback, origin, {
            wake: { key, value: { schema_version: 1, at: new Date().toISOString(), kind: 'report' } },
            trace: { gated: true },
        })
        if (!registered) return false
        this.store.set(`myfish:file-gated:${ticket.id}`, { eventId, at: new Date().toISOString() })
        return true
    }
    /**
     * D4 (#103): derive the ticket's recent-summary delivery state from the Outbox durable receipt. Submission only
     * records `queued`; `sent` advances to `file_sent` / `chat_delivered`, `unknown` becomes `delivery_unknown` (never
     * auto-resent) and `failed` becomes `delivery_failed`. A summary already sealed/gated/delivered (or already
     * failed/unknown) is not moved by incidental ticket-bound notices, and a failure is never overwritten by success;
     * the sole exception is a trusted evidence reconciliation (`RECONCILED_VIA_EVIDENCE`) of a file action, which may
     * advance `delivery_unknown` to `file_sent`.
     */
    private onDeliverySettled(info: { intentId: string; ticketId?: string; kind: 'text' | 'artifact' | 'image';
        state: 'sent' | 'unknown' | 'failed'; reason?: string }): void {
        try {
            if (info.ticketId === undefined) return
            const ticket = this.store.tickets.get(info.ticketId)
            if (ticket === undefined) return
            const target = this.ticketAudienceChannel(ticket)
            if (target === undefined) return
            const stored = this.store.get(KV.router.recentTicketSummaries(target.logical))
            const current = Array.isArray(stored)
                ? stored.find(record => record?.ticketId === info.ticketId) as RecentTicketSummaryRecord | undefined
                : undefined
            if (current === undefined) return
            if (info.state === 'unknown' || info.state === 'failed') {
                // Only an in-flight submission can become failed/unknown; a sealed/gated or already terminal summary is
                // final. A file receipt still overrides the conclusion text's `chat_delivered` for a file-mode ticket.
                const active = current.deliveryState === 'queued' || current.deliveryState === 'file_approval_sent'
                    || (info.kind === 'artifact' && current.deliveryState === 'chat_delivered')
                if (!active) return
                this.updateRecentTicketSummaryState(info.ticketId, info.state === 'unknown' ? 'delivery_unknown' : 'delivery_failed')
                return
            }
            if (info.kind === 'artifact') {
                // The approved file is the final result of a file-mode ticket; a short conclusion already marked
                // `chat_delivered` does not hide its file receipt. Trusted evidence reconciling an `unknown` file
                // submit may promote `delivery_unknown`, but a failed delivery is never overwritten.
                const reconciled = info.reason === 'RECONCILED_VIA_EVIDENCE'
                if (current.deliveryState !== 'queued' && current.deliveryState !== 'chat_delivered'
                    && !(reconciled && current.deliveryState === 'delivery_unknown')) return
                this.updateRecentTicketSummaryState(info.ticketId, 'file_sent')
                return
            }
            // Text/image bubbles (including a rich result relay) advance only a still-queued summary.
            if (current.deliveryState !== 'queued') return
            this.updateRecentTicketSummaryState(info.ticketId, 'chat_delivered')
        } catch (error) {
            this.traceRouter('delivery-settled-summary-failed', { intentId: info.intentId, error: String(error) })
        }
    }
    /**
     * #48 D10: an approved file intent was refused by the Outbox gate or settled failed/unknown. Send the owner's private
     * chat a redacted failure receipt (never the group, never the raw error/path/key).
     */
    private onArtifactDeliveryFailed(info: { intentId: string; ticketId?: string; reason: string; mayHaveSubmitted: boolean }): void {
        try {
            const reason = String(info.reason ?? '').replace(/[^A-Z0-9_]/g, '').slice(0, 48) || 'DELIVERY_FAILED'
            const ticket = info.ticketId === undefined ? undefined : this.store.tickets.get(info.ticketId)
            if (ticket === undefined) return
            const origin = this.store.triggers.get(ticket.origin.triggerId)
            const channel = ticket.taskChannel ?? origin?.channel
            if (origin === undefined || channel === undefined || channel.address.kind !== 'private' || channel.source !== QQ_SOURCE) return
            const audience: 'private' = 'private'
            const logical = `dialogue:${audience}:${channel.thread}`
            const receiptId = key('artifact-delivery-failed', info.intentId, reason)
            if (this.store.receipts.get(receiptId) !== undefined) return
            const notifyKey = `myfish:artifact-failed-notice:${receiptId}`
            if (this.store.get(notifyKey) !== undefined) return
            const prompt = `${BRAIN_DELIVERY_FAILED_FALLBACK} 请用一条自然的短句把它告诉主人（脱敏原因代码：${reason}）。不要输出原始错误、路径或密钥。`
            const dialogueJob: DialogueJob = {
                trigger: origin, logicalSessionId: logical, scope: this.roleScope({ ...origin, channel }), audience,
                generation: this.sessionGeneration(logical), prompt, receiptId, kind: 'notice', channel,
                fallbackText: BRAIN_DELIVERY_FAILED_FALLBACK, captureOriginTicketId: ticket.id,
            }
            if (!this.enqueueImmediateDialogueJob(dialogueJob, { kind: 'dialogue-notice' })) return
            this.store.set(notifyKey, { schema_version: 1, at: new Date().toISOString(), receipt_id: receiptId })
            this.traceRouter('artifact-delivery-failed-notice', { ticketId: ticket.id, intentId: info.intentId, reason })
        } catch (error) {
            this.traceRouter('artifact-delivery-failed-notice-error', { intentId: info.intentId, error: String(error) })
        }
    }
    /**
     * R4/R5: show the sealed package metadata in a deterministic owner-private control notice, then wait for the exact
     * authenticated owner command. The approval and this notice share the existing Store/Outbox; the file itself is not
     * queued until the approval consumer atomically commits its one Outbox intent.
     */
    private requestArtifactFileApproval(ticket: Ticket, channel: ChannelRef, info: {
        ticketId: string; manifestId: string; manifestRevision: number; filename: string; bytes: number; packageSha256: string
    }, intentId: string): boolean {
        // #48 D10: the QQ private file capability must still be enabled/verified immediately before the pending card is issued.
        if (!this.qqFileCapabilityEnabled()) {
            this.traceRouter('file-approval-gated', { ticketId: ticket.id, intentId, code: 'FILE_CAPABILITY_NOT_ENABLED' })
            return false
        }
        const ownerId = this.managementOwnerId()
        const policy = this.channelPolicySource?.()
        const execution = executionRefOf(ticket)
        const manifest = this.store.get(KV.artifacts.manifest(info.manifestId))
        const publication = this.store.get(KV.artifacts.publication(info.manifestId))
        const pkg = this.store.get(KV.artifacts.package(info.manifestId))
        // #48 D9: the regular path allows the 5 MiB inline cap and `.md`/`.zip` packages; the isolated B5 supplement keeps
        // its original 64 KiB Markdown-only bound.
        const b5FilesOnly = this.machine.requireB5FileSupplement === true || hasB5FileSupplementMarker(this.store)
        const maxBytes = b5FilesOnly ? MYFISH_FILE_MAX_BYTES : MYFISH_FILE_REGULAR_MAX_BYTES
        const extensionAllowed = pkg !== undefined && (pkg.filename.toLowerCase().endsWith('.md')
            || (!b5FilesOnly && pkg.filename.toLowerCase().endsWith('.zip')))
        if (ownerId === '' || !this.channelPolicyHealthy || policy === undefined || !policy.owner_ids.includes(ownerId)
            || channel.source !== 'qq' || channel.address.kind !== 'private' || channel.thread !== ownerId
            || channel.address.conversation_id !== ownerId || execution === undefined || myFishFileOriginScopeCode(this.store, ticket.id, policy) !== undefined
            || this.store.receipts.get(intentId) !== undefined || manifest === undefined || publication?.state !== 'ready' || pkg === undefined
            || manifest.ticket_id !== ticket.id || manifest.manifest_revision !== info.manifestRevision
            || myFishFileManifestExecutionCode(this.store, manifest, execution) !== undefined
            || manifest.manifest_sha256 === '' || (manifest.audience !== 'owner_private' && manifest.audience !== 'task_private')
            || pkg.package_artifact_id !== key('artifact-package', info.manifestId) || pkg.bytes !== info.bytes || pkg.sha256 !== info.packageSha256
            || pkg.filename !== info.filename || pkg.bytes <= 0 || pkg.bytes > maxBytes
            || !extensionAllowed) {
            this.traceRouter('file-approval-not-issued', { ticketId: ticket.id, intentId, code: 'FILE_APPROVAL_PRECONDITION_FAILED' })
            return false
        }
        const fileDelivery: FileDeliveryApprovalV1 = {
            intentId, channel: { source: channel.source, thread: channel.thread,
                address: { conversation_id: channel.address.conversation_id, kind: 'private' } },
            manifestId: info.manifestId, manifestRevision: info.manifestRevision, packageArtifactId: pkg.package_artifact_id,
            bytes: pkg.bytes, packageSha256: pkg.sha256, filename: pkg.filename, deliveryKey: intentId, noticeKind: 'terminal',
        }
        let delivered = false
        this.store.atomic(() => {
            const issued = requestMyFishFileApproval(this.approvals, {
                ticketId: ticket.id, execution, recipient: ownerId, manifestDigest: manifest.manifest_sha256, fileDelivery,
                ...(b5FilesOnly ? { b5Strict: true } : {}),
            })
            if (!issued.ok) {
                this.traceRouter('file-approval-not-issued', { ticketId: ticket.id, intentId, code: issued.code })
                return
            }
            const request = issued.request
            const expiresAtMs = Date.parse(request.expiresAt)
            if (request.consumedAt !== null || request.revokedAt !== null || !Number.isFinite(expiresAtMs) || expiresAtMs <= Date.now()) return
            const prompt = [
                '封存文件待一次性发送批准。批准只作用于以下精确文件、目标、任务所有者和清单；回复“批准 <审批ID>”批准，或“拒绝 <审批ID>”拒绝。',
                `审批 ID: ${request.id}`,
                `动作: ${request.action}`,
                `目标: QQ 私聊 ${ownerId}（owner_private）`,
                `Ticket: ${ticket.id}`,
                `ExecutionRef: ${execution.ticketId}/${execution.assignmentId}/${execution.ownerEpoch}`,
                `文件: ${fileDelivery.filename}`,
                `字节数: ${fileDelivery.bytes}`,
                `SHA-256: ${fileDelivery.packageSha256}`,
                `Manifest: ${fileDelivery.manifestId}@r${fileDelivery.manifestRevision} sha256=${request.manifestDigest}`,
                `Delivery key: ${fileDelivery.deliveryKey}`,
                `有效至: ${request.expiresAt}`,
            ].join('\n')
            this.outbox.send({ id: key('artifact-file-approval-prompt', intentId), channel: fileDelivery.channel, text: prompt,
                kind: 'notice', ticketId: ticket.id, execution })
            delivered = true
        })
        return delivered
    }
    /**
     * M34（详案 §5.3）：许可已认领且该票是绑定票时，原子绑定 trigger→ticket（一次）。返回是否发生了
     * 绑定——绑定任务据此跳过 ack/task_notice 自然通知轮。
     */
    private m34ClaimTicket(ticketId: string): boolean {
        const permit = parseM34RunPermit(this.store.get(KV.m34.permit))
        if (permit === undefined || permit.status !== 'claimed' || permit.trigger_ref === undefined) return false
        return bindM34Ticket(this.store, permit.trigger_ref, ticketId)
    }
    /** M34：Artifact 封存后一次绑定交付义务事实；非绑定票据返回 false，走原通知流程。 */
    private m34BindArtifact(intentId: string, info: { ticketId: string; manifestId: string; manifestRevision: number; filename: string; bytes: number; packageSha256: string },
        channel: ChannelRef): boolean {
        const permit = parseM34RunPermit(this.store.get(KV.m34.permit))
        if (permit === undefined || permit.status !== 'claimed' || permit.ticket_ref !== info.ticketId) return false
        const mime = this.store.get(KV.artifacts.package(info.manifestId))?.mime ?? ''
        return bindM34Artifact(this.store, {
            intent_id: intentId, manifest_id: info.manifestId, manifest_revision: info.manifestRevision,
            package_sha256: info.packageSha256, bytes: info.bytes, mime, filename: info.filename, delivery_key: intentId,
            target_digest: deliveryTargetDigest(channel)
        })
    }
    /**
     * R3 §3.5: the natural expression of a published document is the Dialogue role's closed task notice — ticket id, state,
     * the neutral file locator and the next action. #71: it runs in the target channel's unified Dialogue session and
     * its prompt never carries the document body, conclusions, numbers or commands.
     */
    private enqueueTaskNotice(ticket: Ticket, channel: ChannelRef, filename: string, intentId: string): void {
        const origin = this.store.triggers.get(ticket.origin.triggerId)
        if (origin === undefined) return
        const audience: 'group' | 'private' = channel.address.kind === 'private' ? 'private' : 'group'
        const logical = `dialogue:${audience}:${channel.thread}`
        // A3: the published-document notice carries the full contract projection — D15 `terminal`, the ledger state, the
        // document's publication fact, and the one Outbox's delivery fact for THIS intent (never a result number or a body).
        const notice = {
            kind: 'task_notice', ticketId: ticket.id, status: 'done', noticeKind: 'terminal',
            executionState: executionStateProjection(ticket), publicationState: 'ready' as const,
            deliveryState: this.outbox.inspectAttempt(intentId)?.state ?? 'none' as const, file: filename, nextAction: 'none'
        }
        if (channel.address.kind === 'private') this.privateThreadOwners.set(channel.thread, origin.actor.id)
        // #48 D10: suppress the second terminal notice once a file-capability-gated summary was already sent for this ticket.
        if (this.store.get(`myfish:file-gated:${ticket.id}`) !== undefined) return
        const job: DialogueJob = {
            trigger: origin, logicalSessionId: logical, scope: `qq:${audience}:${channel.thread}`, audience,
            generation: this.sessionGeneration(logical),
            prompt: `用一句自然的日常口语（跟对方说同一种语言）把下面这份通知告诉对方，就像顺手说一声那样。${DIALOGUE_NOTICE_CONSTRAINTS}不要编造结论；文件名可以自然带过。\n${JSON.stringify(notice)}`,
            receiptId: key('artifact-notice', intentId), kind: 'notice', fallbackText: '任务文档已生成，文件将单独发送。',
            ticketId: ticket.id, captureOriginTicketId: ticket.id, channel,
            ...((() => {
                const assignment = runningAssignment(ticket) ?? latestAssignment(ticket)
                return assignment === undefined ? {} : { execution: { ticketId: ticket.id, assignmentId: assignment.id, ownerEpoch: ticket.assignments.length } }
            })())
        }
        this.enqueueImmediateDialogueJob(job, { kind: 'dialogue-notice' })
    }

    /** Idempotent stop; concurrent or repeated calls share the same shutdown promise. */
    stop(): Promise<void> { return this.stopping ??= this.shutdown() }
    private async shutdown(): Promise<void> {
        this.closingFlag = true; this.environmentWatcher?.stop(); const passes = this.passes.stop(); this.stopped.abort()
        for (const timer of this.dialogueDrainTimers.values()) clearTimeout(timer)
        this.dialogueDrainTimers.clear()
        for (const timer of this.queueRetryTimers.values()) clearTimeout(timer)
        this.queueRetryTimers.clear()
        this.dialoguePending.clear()
        try {
            this.assessor.stop()
            const ids = [this.masterId, ...this.store.tickets.list().flatMap(ticket => ticket.assignments.map(assignment => `worker-${ticket.id}-${assignment.id}`))]
            const agents = ids.map(id => this.ctx.agents.get(id as SessionId)).filter((agent): agent is Agent => agent !== undefined)
            for (const agent of agents) agent.cancel({ kind: 'user' }, { keepInbox: true })
            await Promise.allSettled([passes, this.effects.drain(), ...agents.map(agent => agent.whenIdle())])
            // The workers' jobs and subagents stop too: their ends would start worker turns without the tool limits released below.
            await this.executor.shutdown()
            this.toolApprovals.dispose()
            this.executor.dispose()
            this.sessions.dispose()
            for (const dispose of this.disposers.reverse()) dispose()
            await this.ctx.sessionPersistence.flush()
        } finally {
            // Close the database before releasing the directory lock so another process cannot open the database mid-write; a compromised lock may already be released.
            this.setup.restore()
            try { this.store.close() } finally {
                const unreleased = (error: unknown) => {
                    this.ctx.logger.warn('dsh-superagent could not release its state directory lock: %s',
                        String(error))
                }
                await this.releaseLock?.().catch(unreleased)
            }
        }
    }
}
