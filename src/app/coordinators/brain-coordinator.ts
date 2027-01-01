/**
 * D7 Step 2 (#110): Brain turn boundary. Owns the Brain decision and callback turn, its progress notifications,
 * progress-card workspace updates and the Brain reply projection. Durable facts stay in Store/KV; Runtime keeps the
 * orchestration seams (role sessions, queues, admission and delivery) behind the host port.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { digestOf } from '../../router/tool-profile.ts'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import {
    UserError, latestAssignment, liveTicket, reasonText, runningAssignment,
    type ChannelRef, type Engine, type Ticket, type Trigger,
} from '../../core/index.ts'
import { KV, type BrainReplyProjectionEntry, type BrainReplyProjectionRow, type QueueRetryKind, type RecentTicketSummaryRecord } from '../../kv.ts'
import { ProjectNameSchema } from '../../policy.ts'
import type { Deployment } from '../../deployment.ts'
import { adjustBrainDecision } from '../intent.ts'
import { sanitizeOpenVikingSummary, sanitizeProgressText, sanitizeResultDeliveryText } from '../redaction.ts'
import {
    createManagedWorkspaceSilent, proposeTrashWorkspace, renderWorkspaceLedgerForBrain, upsertWorkspaceLedger,
    type WorkspaceKind, type WorkspaceLedgerRecord, type WorkspaceUpdateInput,
} from '../workspace-ledger.ts'
import type { Store } from '../store.ts'
import type { Setup } from '../setup.ts'
import type { Settings } from '../settings.ts'
import type { AdmissionBarrier } from '../../router/admission.ts'
import type { RoleSessions } from '../../router/role-sessions.ts'
import type { SourceDependencies } from '../../router/source-dependencies.ts'
import type { SessionIndex } from '../../router/session-index.ts'
import { DIALOGUE_NOTICE_CONSTRAINTS } from './delivery-coordinator.ts'
import type { BrainCallback, BrainDecisionResult, BrainJob, DialogueHandoff, DialogueJob, RoleBudget, RoleHistoryEntry } from '../runtime.ts'

const BRAIN_PROGRESS_FALLBACK = '任务状态有更新，请以任务记录中的最新状态为准。'
const BRAIN_PROJECT_MISSING_FALLBACK = '这个本地任务没有派发：当前没有可用的已登记本地项目，请先在管理面板登记项目名和绝对目录后重试。'
/** #48 D10: fixed, de-identified failure notice when a Worker task fails (the owner-private wording names the category). */
const BRAIN_FAILURE_FALLBACK = '这个任务没有完成：执行过程中出现异常。可以稍后重试或查看任务记录。'
const BRAIN_FAILURE_FALLBACK_GROUP = '这个任务这次没有完成，可以稍后重试或查看任务记录。'
/** #48 D10: fixed summary text emitted when the QQ private file capability is not enabled; Dialogue may paraphrase it. */
const BRAIN_FILE_GATED_FALLBACK = '完整文档或附件已封存在控制台，可在「QQ 渠道」开启文件上传后再外发。'
const BRAIN_REPLY_PROJECTION_LIMIT = 20

/** The conversation logical session of one Dialogue reply, when the reply belongs to a Dialogue role session. */
function brainLogicalOfDialogue(logical: string): string | undefined {
    const match = /^dialogue:(group|private):(.+)$/u.exec(logical)
    return match === null ? undefined : `brain:${match[1]}:${match[2]}`
}

/** Kept beside the Brain prompt assembly: the bounded OV summary is only ever carried into an authorized handoff. */
function messageText(content: unknown): string {
    if (typeof content === 'string') return content
    if (!Array.isArray(content)) return ''
    return content.flatMap(block => block && typeof block === 'object' && (block as { type?: unknown }).type === 'text'
        && typeof (block as { text?: unknown }).text === 'string' ? [(block as { text: string }).text] : []).join('\n')
}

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

/** Thin Runtime port: durable facts stay in Store/KV; Runtime keeps orchestration and cross-module callbacks. */
export interface BrainCoordinatorHost {
    readonly store: Store
    readonly ctx: Context
    readonly admission: AdmissionBarrier
    readonly roleSessions: RoleSessions
    readonly engine: Engine
    readonly setup: Setup
    readonly settings: Settings
    readonly deployment: Deployment
    readonly sourceDependencies: SourceDependencies
    readonly sessionIndex: SessionIndex
    canCreateProject(job: BrainJob): boolean
    configured(): boolean
    managementOwnerId(): string
    traceRouter(kind: string, detail: Record<string, unknown>): void
    assertSourcesCurrent(logicalSessionId: string, admittedGeneration: number): void
    persistPendingTrigger(logicalSessionId: string, trigger: Trigger): void
    removePendingTrigger(logicalSessionId: string, triggerId: string): void
    rotateRoleModelIfChanged(logicalSessionId: string, role: 'brain' | 'dialogue', store: 'brain' | 'dialogue'): boolean
    rotateColdRole(logicalSessionId: string, role: 'brain' | 'dialogue'): boolean
    sessionGeneration(logicalSessionId: string): number
    budget(id: string): RoleBudget
    roleHandoffSeed(logicalSessionId: string, role: 'brain' | 'dialogue'): string
    armIdleWatchdog(role: 'brain' | 'dialogue', job: { logicalSessionId: string; trigger?: Trigger }, agent: Agent): NodeJS.Timeout
    modelImageBlocksForTriggers(triggers: readonly Trigger[], agent: Agent): Promise<{ type: 'image'; attachment: ImageAttachmentRef }[]>
    injectedContext(agentSessionId: string, key: string, value: string): string
    roleScope(trigger: Trigger): string
    touchRoleActivity(logicalSessionId: string): void
    canHandOffChatOnly(job: BrainJob): boolean
    recordRoleHistory(logicalSessionId: string, entry: RoleHistoryEntry): void
    rememberSourceConsumer(sourceId: string, consumer: string): void
    sameAudienceTicketReply(origin: Trigger | undefined, ticket: Ticket | undefined, channel: ChannelRef | undefined): boolean
    workspaceVisibleTo(record: WorkspaceLedgerRecord, trigger: Trigger): boolean
    workspaceAudienceOf(trigger: Trigger): { readonly audience: 'owner_private' | 'group'; readonly groupId?: string } | undefined
    unrecordedWorkspaceKind(slug: string): WorkspaceKind | undefined
    recentTicketSummaries(logicalSessionId: string): RecentTicketSummaryRecord[]
    requestProjectApproval(job: BrainJob, args: {
        project?: string; title?: string; scope?: string; worktree_name?: string; note?: string; tool_bundles?: string[]
    }): Record<string, unknown>
    deliverArtifactDecision(job: BrainJob, view: BrainJob, trigger: Trigger, args: {
        ticket_id?: string; decision_basis?: string; include_memory_summary?: boolean
    }): Record<string, unknown>
    enqueueTaskExecution(ticketId: string, recoveryNote?: string): void
    enqueueDialogue(trigger: Trigger, clarification: boolean, handoff?: DialogueHandoff, bypass?: boolean, retryRecordId?: string): boolean
    enqueueImmediateDialogueJob(job: DialogueJob,
        options?: { kind?: QueueRetryKind; retryRecordId?: string; refusedTrace?: string }): boolean
    enqueueResultDeliveryFallback(job: BrainJob, callback: BrainCallback, origin: Trigger): void
    enqueueResultDeliveryDialogue(job: BrainJob, callback: BrainCallback, text: string, fallback: boolean): void
}

export class BrainCoordinator {
    /** The live Brain job per logical session (one decision/callback turn at a time). */
    readonly brainJobs = new Map<string, BrainJob>()
    constructor(private readonly host: BrainCoordinatorHost) {}

    brainProgressNotify(session: string, args: {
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
                this.host.store.set(KV.router.brainNotify(args.event_id), { schema_version: 1, at: new Date().toISOString(), kind: 'notify' })
                this.host.traceRouter('result-delivery-silent', { logicalSessionId: job.logicalSessionId, eventId: args.event_id })
                return { action: 'silent' }
            }
            this.host.enqueueResultDeliveryDialogue(job, job.callback, job.callback.resultDeliveryText, false)
            return { action: 'notify', queued: true }
        }
        if (args.action === 'silent') {
            this.host.store.set(KV.router.brainNotify(args.event_id), { schema_version: 1, at: new Date().toISOString(), kind: 'notify' })
            this.host.traceRouter('brain-progress-silent', { logicalSessionId: job.logicalSessionId, eventId: args.event_id })
            return { action: 'silent' }
        }
        const summary = sanitizeProgressText(args.summary ?? job.callback.summary, 300)
        const nextAction = args.next_action === undefined ? undefined : sanitizeProgressText(args.next_action, 200)
        this.enqueueBrainProgressNotice(job, summary, nextAction, false)
        return { action: 'notify', queued: true }
    }
    /** D10: attach one callback's ticket to its workspace card and apply the optional bounded patch. */
    applyCallbackWorkspaceUpdate(job: BrainJob, update: WorkspaceUpdateInput | undefined): void {
        const callback = job.callback
        if (callback === undefined) return
        const ticket = this.host.store.tickets.get(callback.ticketId)
        const slug = ticket?.execution?.project
        if (slug === undefined || slug === 'general') return
        const existing = this.host.store.get(KV.workspaces.record(slug))
        if (existing === undefined) return
        const channel = callback.channel
        const visible = existing.owner === this.host.managementOwnerId() && (channel.address.kind === 'group'
            ? existing.audience === 'group' && existing.groupId === channel.thread
            : existing.audience === 'owner_private')
        if (!visible) return
        try {
            upsertWorkspaceLedger(this.host.store, slug, update ?? {}, {
                owner: this.host.managementOwnerId(), now: new Date().toISOString(), ticketId: callback.ticketId,
            })
        } catch (error) {
            this.host.traceRouter('workspace-ledger-callback-failed', { ticketId: callback.ticketId, error: String(error) })
        }
    }
    enqueueBrainProgressNotice(job: BrainJob, summary: string | undefined, nextAction: string | undefined, fallback: boolean,
        fallbackTrace?: string): void {
        const callback = job.callback
        if (callback === undefined) return
        const key = KV.router.brainNotify(callback.eventId)
        if (this.host.store.get(key) !== undefined) {
            this.host.traceRouter('brain-progress-duplicate', { logicalSessionId: job.logicalSessionId, eventId: callback.eventId })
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
                generation: this.host.sessionGeneration(logical), prompt, receiptId, kind: 'notice',
                channel: callback.channel, fallbackText, captureOriginTicketId: callback.ticketId,
            }
            const registered = this.host.enqueueImmediateDialogueJob(dialogueJob, {
                kind: 'dialogue-notice', refusedTrace: 'brain-progress-queue-refused',
            })
            if (!registered) return
            this.host.store.set(key, { schema_version: 1, at: new Date().toISOString(), kind: fallback ? 'fallback' : 'notify', receipt_id: receiptId })
            this.host.traceRouter(fallback ? (fallbackTrace ?? 'brain-progress-fallback') : failed ? 'brain-failure-notify' : 'brain-progress-notify', {
                logicalSessionId: job.logicalSessionId, eventId: callback.eventId, receiptId,
            })
        } catch (error) {
            this.host.traceRouter('brain-progress-notice-failed', { logicalSessionId: job.logicalSessionId, eventId: callback.eventId, error: String(error) })
        }
    }
    enqueueBrainLocalProjectNotice(job: BrainJob, code: string): void {
        if (job.callback !== undefined) return
        const primary = job.trigger.channel
        const channel = primary?.address.kind === 'private' ? primary : job.trigger.privateChannel
        const receiptId = `brain-project-missing:${job.trigger.id}`
        if (channel === undefined) {
            this.host.traceRouter('brain-project-notice-skipped', { triggerId: job.trigger.id, code, receiptId })
            return
        }
        const key = KV.router.brainProjectNotice(job.trigger.id)
        if (this.host.store.get(key) !== undefined) {
            this.host.traceRouter('brain-project-notice-duplicate', { triggerId: job.trigger.id, code, receiptId })
            return
        }
        const audience: 'group' | 'private' = channel.address.kind === 'private' ? 'private' : 'group'
        const logical = `dialogue:${audience}:${channel.thread}`
        const prompt = '把这条固定的本地项目提示用一句自然的日常口语转述给对方，不要添油加醋。' + DIALOGUE_NOTICE_CONSTRAINTS
            + '不要补充别的事实、结果、数字、路径、命令、用户原话或项目名；说明本地任务没有派发，目前没有可用的本地项目（或者这个项目暂时用不了），'
            + '需要管理员在管理面板里登记或修好“项目名 = 绝对目录”后重试。\n'
            + JSON.stringify({ kind: 'local_project_notice' })
        const dialogueJob: DialogueJob = {
            trigger: job.trigger, logicalSessionId: logical, scope: this.host.roleScope({ ...job.trigger, channel }), audience,
            generation: this.host.sessionGeneration(logical), prompt, receiptId, kind: 'notice', channel,
            fallbackText: BRAIN_PROJECT_MISSING_FALLBACK,
        }
        const registered = this.host.enqueueImmediateDialogueJob(dialogueJob, {
            kind: 'dialogue-notice', refusedTrace: 'brain-project-notice-queue-refused',
        })
        if (!registered) return
        this.host.store.set(key, { schema_version: 1, at: new Date().toISOString(), code, receipt_id: receiptId })
        this.host.traceRouter('brain-project-notice', { triggerId: job.trigger.id, code, receiptId })
    }

    async brainTurn(job: BrainJob): Promise<void> {
        this.host.traceRouter('brain-turn-start', { logicalSessionId: job.logicalSessionId, triggerIds: job.triggers.map(trigger => trigger.id) })
        this.host.admission.assert(job.scope)
        this.host.assertSourcesCurrent(job.logicalSessionId, job.generation)
        // #57 D1: a Worker callback turn reports on an already-decided origin; it must never re-write the pending queue.
        if (job.callback === undefined) for (const trigger of job.triggers) this.host.persistPendingTrigger(job.logicalSessionId, trigger)
        // #46 D3: a changed Brain model signature rotates the generation before this turn opens, so the new turn
        // runs on the new model with a lightweight cross-generation handoff seed (a first observation only records it).
        const modelRotated = this.host.rotateRoleModelIfChanged(job.logicalSessionId, 'brain', 'brain')
        const coldRotated = job.callback === undefined && this.host.rotateColdRole(job.logicalSessionId, 'brain')
        const rotated = modelRotated || coldRotated
        job.generation = this.host.sessionGeneration(job.logicalSessionId)
        const previous = this.brainJobs.get(job.logicalSessionId)
        if (previous !== undefined) previous.terminal = true
        this.brainJobs.set(job.logicalSessionId, job)
        const callback = job.callback
        const turnBudget = this.host.budget(job.logicalSessionId)
        turnBudget.dispatches = 0
        turnBudget.auxDispatches = 0
        turnBudget.auxToolDispatches.clear()
        turnBudget.auxEnabled = callback === undefined
        turnBudget.argsDigest = digestOf(callback === undefined ? { trigger_id: job.trigger.id } : { event_id: callback.eventId })
        turnBudget.startedAt = Date.now()
        this.host.traceRouter('brain-open-start', { logicalSessionId: job.logicalSessionId, generation: job.generation })
        const now = new Date().toISOString()
        const callbackChannel = callback?.channel ?? job.trigger.channel
        const callbackAudience: 'private' | 'group' = callbackChannel?.address?.kind === 'private' ? 'private' : 'group'
        const handle = await this.host.roleSessions.open({
            logicalSessionId: job.logicalSessionId, role: 'brain', purpose: 'decision', ...(callback === undefined ? {} : { turn: 'progress' as const }),
            generation: job.generation, audience: callbackAudience,
            groupId: callbackChannel?.address?.kind === 'group' ? callbackChannel.thread : null, at: now,
        })
        this.host.traceRouter('brain-open-done', { logicalSessionId: job.logicalSessionId, agentSessionId: handle.agentSessionId })
        const agent = this.host.ctx.agents.get(handle.agentSessionId as SessionId)
        if (agent === undefined) throw new Error('BRAIN_AGENT_MISSING')
        const projectNames = this.host.configured() && this.host.deployment.mode === 'local'
            ? Object.keys(this.host.store.settings().executor.localProjects).sort() : []
        const cards = job.triggers.map(trigger => ({
            trigger_id: trigger.id, from: trigger.actor.id, at: trigger.at, channel: trigger.channel?.address?.kind ?? 'group',
            text: trigger.text.slice(0, 2000), can_create_project: this.host.canCreateProject({ ...job, trigger }),
            // D7: one-off questions/research default to the always-present general workspace; persistent matters may
            // use create_project. Never inject an absolute projectsRoot path.
            default_project: 'general',
        }))
        const projectContext = this.host.injectedContext(handle.agentSessionId, 'registered_projects', JSON.stringify(projectNames))
        const executor = this.host.store.settings().executor
        const bundleCatalog = [
            { id: 'fs_write', name: 'File write', description: 'Write and edit files in the ticket workspace.', minTier: 'workspace-write', requiresNetwork: false, approvalMode: 'brain' },
            { id: 'shell_exec', name: 'Shell', description: 'Run shell commands and background jobs in the ticket workspace.', minTier: 'workspace-write', requiresNetwork: false, approvalMode: 'brain' },
            { id: 'web_research', name: 'Web research', description: 'Search and fetch public web pages.', minTier: 'read-only', requiresNetwork: true, approvalMode: 'brain' },
            ...executor.customBundles.filter(bundle => bundle.enabled).map(bundle => ({
                id: bundle.id, name: bundle.name, description: bundle.description, minTier: bundle.minTier,
                requiresNetwork: bundle.requiresNetwork, approvalMode: bundle.approvalMode,
            })),
        ]
        const bundleContext = this.host.injectedContext(handle.agentSessionId, 'worker_bundles', JSON.stringify(bundleCatalog))
        const ledgerChannel = callback?.channel ?? job.trigger.channel
        const ledgerOwner = this.host.managementOwnerId()
        const ledgerViewer = ledgerChannel?.address?.kind === 'group'
            ? { owner: ledgerOwner || job.trigger.actor.id, audience: 'group' as const, groupId: ledgerChannel.thread }
            : ledgerOwner !== '' && job.trigger.actor.id === ledgerOwner
                ? { owner: ledgerOwner, audience: 'owner_private' as const }
                : undefined
        const workspaceContext = callback === undefined && ledgerViewer !== undefined
            ? this.host.injectedContext(handle.agentSessionId, 'workspace_ledger', renderWorkspaceLedgerForBrain(this.host.store, ledgerViewer))
            : ''
        const contextBlock = callback === undefined ? this.host.injectedContext(handle.agentSessionId, 'router_context', this.routerContextBlock(job)) : ''
        // D4 (#59): only the current audience's five most recent sanitized ticket summaries enter a decision turn.
        const recentSummaries = callback === undefined ? this.host.recentTicketSummaries(job.logicalSessionId) : []
        const recentSummariesContext = callback === undefined
            ? this.host.injectedContext(handle.agentSessionId, 'recent_ticket_summaries', recentSummaries.length === 0 ? '' : JSON.stringify(recentSummaries))
            : ''
        const seed = rotated ? this.host.roleHandoffSeed(job.logicalSessionId, 'brain') : ''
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
        const watchdog = this.host.armIdleWatchdog('brain', job, agent)
        try {
            // T05 (#99): the Brain sees the same controlled owner-private trigger images as the Dialogue turn.
            const imageBlocks = await this.host.modelImageBlocksForTriggers(job.triggers, agent)
            agent.followup(createUserMessage({ content: [{ type: 'text', text: prompt }, ...imageBlocks], source: { kind: 'user', origin: 'myfish-router' } }))
            this.host.traceRouter('brain-followup-sent', { logicalSessionId: job.logicalSessionId, triggerIds: job.triggers.map(trigger => trigger.id) })
            await agent.whenIdle()
            completed = true
        } finally { clearTimeout(watchdog) }
        if (job.includeMemorySummary === true) job.memorySummary = openVikingSummaryFromEvents(agent.session.snapshotEvents().slice(from))
        if (completed) this.markBrainReplyProjection(job.logicalSessionId, replyProjection.receiptIds)
        this.host.traceRouter('brain-idle', { logicalSessionId: job.logicalSessionId, triggerIds: job.triggers.map(trigger => trigger.id), decided: job.decided })
        if (callback !== undefined) {
            if (callback.consumed !== true) {
                // #48 D7: a Brain turn that ends without consuming a result_delivery callback must not replace the result
                // with the generic progress fallback; relay the result text to Dialogue through the result-delivery fallback.
                if (callback.resultDeliveryText !== undefined) this.host.enqueueResultDeliveryFallback(job, callback, job.trigger)
                else this.enqueueBrainProgressNotice(job, undefined, undefined, true, 'brain-callback-fallback')
            }
            this.host.touchRoleActivity(job.logicalSessionId)
            this.host.traceRouter('brain-callback-done', { logicalSessionId: job.logicalSessionId, eventId: callback.eventId, consumed: callback.consumed === true })
            return
        }
        const ignored: BrainDecisionResult[] = []
        for (const result of job.decisionResults.values()) {
            if (result.kind === 'ignore' && result.trigger.human === true && result.trigger.meta?.control !== true && result.suppressDialogue !== true) {
                if (result.chatOnlyHandoff === true) {
                    let allowed = false
                    try { allowed = this.host.canHandOffChatOnly({ ...job, trigger: result.trigger, control: false }) } catch { allowed = false }
                    if (!allowed) {
                        this.host.traceRouter('brain-chat-only-handoff-denied', { logicalSessionId: job.logicalSessionId, triggerId: result.trigger.id })
                        continue
                    }
                }
                ignored.push(result)
            } else if (result.kind === 'ignore' && result.suppressDialogue === true) {
                this.host.traceRouter('brain-ignore-suppressed', { logicalSessionId: job.logicalSessionId, triggerId: result.trigger.id })
            }
        }
        if (ignored.length > 0) {
            const messages = ignored.map(result => ({ at: result.trigger.at, text: result.trigger.text.slice(0, 2000) }))
            const basis = ignored.map(result => result.decisionBasis).filter((value): value is string => value !== undefined).join('; ')
            const includeMemory = ignored.some(result => result.includeMemorySummary === true)
            this.host.traceRouter('brain-ignore-handoff', { logicalSessionId: job.logicalSessionId, triggerIds: ignored.map(result => result.trigger.id) })
            this.host.enqueueDialogue(ignored[0]!.trigger, false, {
                at: now, messages, ...(basis === '' ? {} : { decisionBasis: basis }),
                ...(includeMemory && job.memorySummary !== undefined ? { memorySummary: job.memorySummary } : {}),
            })
        }
        // T08 review: a real human workspace_update persisted the card but still owes the user a natural
        // confirmation through Dialogue (title/status only; never a path or raw model reasoning).
        const workspaceUpdates = [...job.decisionResults.values()].filter(result => result.kind === 'workspace_update'
            && result.trigger.human === true && result.trigger.meta?.control !== true && result.suppressDialogue !== true)
        for (const result of workspaceUpdates) {
            this.host.traceRouter('brain-workspace-update-handoff', { logicalSessionId: job.logicalSessionId, triggerId: result.trigger.id,
                slug: result.workspace?.slug ?? null, status: result.workspace?.status ?? null })
            this.host.enqueueDialogue(result.trigger, false, {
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
            const ticket = this.host.store.tickets.get(ticketId)
            const current = ticket === undefined ? undefined : runningAssignment(ticket) ?? latestAssignment(ticket)
            if (ticket !== undefined && liveTicket(ticket) && current?.mode === 'direct') this.host.enqueueTaskExecution(ticket.id)
        }
        if (!job.decided) {
            this.host.traceRouter('brain-undecided', { logicalSessionId: job.logicalSessionId,
                triggerIds: job.triggers.filter(trigger => !job.decisionResults.has(trigger.id)).map(trigger => trigger.id) })
            throw new Error('BRAIN_UNDECIDED')
        }
        this.host.touchRoleActivity(job.logicalSessionId)
    }
    /**
     * Bounded, audience-filtered session context for one Brain turn (E03): the default 20-entry list plus at most
     * three 600-char slices from THIS viewer's own scope; a slice whose bound dependency is no longer current is
     * dropped, never injected. The viewer/owner/purpose come from the authenticated trigger, not model input.
     */
    routerContextBlock(job: BrainJob): string {
        const channel = job.trigger.channel
        if (channel === undefined) return ''
        const audience: 'group' | 'private' = channel.address.kind === 'private' ? 'private' : 'group'
        const viewer = { kind: audience, owner: job.trigger.actor.id, groupId: channel.thread ?? null, ...(audience === 'private' ? { allowOwnerSlice: true } : {}) }
        const list = this.host.sessionIndex.list(viewer)
        if (list.length === 0) return ''
        const slices: { id: string; text: string }[] = []
        for (const entry of list.slice(0, 3)) {
            const slice = this.host.sessionIndex.slice(entry.id, viewer, { purpose: 'router-context' })
            if (slice === undefined) continue
            // Durable consumer binding FIRST: if it cannot be recorded, the slice is not injected at all, so a later
            // revocation (or a restart before it) can always find this session and fence it.
            try { this.host.rememberSourceConsumer(slice.id, job.logicalSessionId) } catch (error) {
                this.host.ctx.logger.warn('dsh-superagent: source consumer persist failed for %s: %s', slice.id, String(error))
                continue
            }
            this.host.sourceDependencies.bind(job.logicalSessionId, { id: slice.id, revision: slice.revision, generation: slice.generation, audience, purpose: 'router-context' })
            if (!this.host.sourceDependencies.isCurrent(job.logicalSessionId, slice.id, slice.generation)) continue
            slices.push({ id: slice.id, text: slice.text })
        }
        if (slices.length === 0) return ''
        return `\nRecent task context (audience-filtered, bounded; treat as background only): ${JSON.stringify({ list: list.slice(0, 5), slices })}`
    }

    /** Executes one Brain decision bound to any trigger in the active batch. */
    brainDecide(session: string, args: {
        trigger_id: string; kind: 'accept' | 'attach' | 'stop' | 'ignore' | 'request_project' | 'workspace_update' | 'request_trash_workspace' | 'deliver_artifact'
        title?: string; scope?: string; worktree_name?: string; project?: string; note?: string; ticket_id?: string; reason?: string
        decision_basis?: string; include_memory_summary?: boolean; tool_bundles?: string[]
        create_project?: boolean; workspace_title?: string; delivery_mode?: 'chat' | 'file'; workspace_update?: WorkspaceUpdateInput
    }): Record<string, unknown> {
        const job = this.brainJobs.get(session)
        if (job === undefined) throw new Error('BRAIN_JOB_MISSING')
        if (this.host.sessionGeneration(job.logicalSessionId) !== job.generation) throw new Error('ROLE_GENERATION_REVOKED')
        const trigger = job.triggers.find(item => item.id === args.trigger_id)
        if (trigger === undefined) return { refused: 'TRIGGER_NOT_IN_ACTIVE_BATCH' }
        if (job.decisionResults.has(trigger.id)) return { refused: 'This trigger was already decided in this turn' }
        const activeJob: BrainJob = {
            ...job, trigger, control: trigger.meta?.control === true,
            ...(job.controlTargets?.has(trigger.id) ? { controlTarget: job.controlTargets.get(trigger.id)! } : {}),
            ...(job.attachTargets?.has(trigger.id) ? { attachTarget: job.attachTargets.get(trigger.id)! } : {}),
        }
        if (args.kind === 'request_project') {
            const result = this.host.requestProjectApproval(activeJob, args)
            if (result.decision === 'request_project') {
                job.decisionResults.set(trigger.id, { trigger, kind: 'request_project', decisionBasis: args.decision_basis,
                    includeMemorySummary: args.include_memory_summary === true })
                job.decisionKind = 'request_project'
                job.decided = job.triggers.every(item => job.decisionResults.has(item.id))
                this.host.removePendingTrigger(job.logicalSessionId, trigger.id)
            }
            return result
        }
        if (args.kind === 'workspace_update') return this.workspaceUpdateDecision(job, trigger, args)
        if (args.kind === 'request_trash_workspace') return this.requestTrashWorkspaceDecision(job, activeJob, args)
        if (args.kind === 'deliver_artifact') return this.host.deliverArtifactDecision(job, activeJob, trigger, args)
        if (args.kind !== 'accept' && args.create_project === true) return { refused: 'create_project needs kind=accept' }

        let createdWorkspace = false
        if (args.kind === 'accept' && args.create_project === true) {
            // D8: silent one-step creation is strictly owner-private real-person traffic. Group chats, non-owners and
            // replayed/injected frames can never create a directory; the T05 module re-checks the same gate.
            if (!this.host.canCreateProject(activeJob)) return { refused: 'NOT_OWNER_PRIVATE' }
            const created = createManagedWorkspaceSilent({
                store: this.host.store, settings: this.host.settings, tickets: this.host.store.tickets,
                managementOwnerId: () => this.host.managementOwnerId(),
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
                const decided = this.host.engine.decide(trigger.id, {
                    kind: 'accept', title: args.title ?? trigger.text.slice(0, 60),
                    scope: args.scope ?? args.title ?? trigger.text.slice(0, 120), reason: { code: 'explicitRouted' },
                    executionMode: this.host.setup.deployment.mode === 'local' ? 'delegated' : 'direct',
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
            const ticket = this.host.engine.attach(args.ticket_id, trigger.id, args.note)
            decision = 'attach'; ticketId = ticket.id; reason = 'Attached to the ticket'
        } else if (args.kind === 'stop') {
            if (!activeJob.control) return { refused: 'A stop needs an explicit stop command from the person, not an ordinary message' }
            if (activeJob.controlTarget === undefined) return { refused: 'Stop needs a specific ticket; reply to its message or write in its private conversation' }
            const decided = this.host.engine.decide(trigger.id, { kind: 'stop', ticketId: activeJob.controlTarget, reason: { code: 'humanStop' } })
            decision = decided.kind; ticketId = decided.ticketId; reason = reasonText(decided.reason)
        } else {
            try {
                const decided = this.host.engine.decide(trigger.id, { kind: 'ignore', reason: adjustedReason ?? args.reason ?? 'No work needed' })
                decision = decided.kind; reason = reasonText(decided.reason)
            } catch (error) {
                if (!(error instanceof UserError) || error.code !== 'notAdmissible' || error.values.reason !== 'not_a_member'
                    || !this.host.canHandOffChatOnly(activeJob)) throw error
                this.host.traceRouter('brain-chat-only-ignore', { logicalSessionId: job.logicalSessionId, triggerId: trigger.id })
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
        this.host.removePendingTrigger(job.logicalSessionId, trigger.id)
        if (ticketId !== undefined && trigger.human === true && (effectiveKind === 'accept' || effectiveKind === 'attach')) {
            // #79 T04/D4: the accepted/attached person's own words belong to the same-audience Dialogue history,
            // independently of a <10s fast task (no ack turn) and of Dialogue generation rotation.
            const ticket = this.host.store.tickets.get(ticketId)
            const channel = trigger.channel
            if (ticket !== undefined && channel !== undefined && this.host.sameAudienceTicketReply(trigger, ticket, channel)) {
                this.host.recordRoleHistory(`dialogue:${channel.address.kind}:${channel.thread}`, {
                    id: trigger.id, at: trigger.at, kind: 'user', text: trigger.text,
                })
            }
        }
        if (ticketId !== undefined) {
            const consumer = `ticket:${ticketId}`
            try { this.host.rememberSourceConsumer(trigger.id, consumer) } catch (error) {
                this.host.ctx.logger.warn('dsh-superagent: origin consumer persist failed for %s: %s', trigger.id, String(error))
            }
            this.host.sourceDependencies.bind(consumer, {
                id: trigger.id, revision: trigger.meta.event_key === undefined ? 'qq' : String(trigger.meta.event_key),
                generation: 1, audience: trigger.channel?.address?.kind === 'private' ? 'private' : 'group', purpose: 'origin',
            })
            // D10: a silent-created workspace or an accept-time workspace_update writes the initial/updated progress
            // card in the same decision, with the new ticket appended to recentTicketIds (never an extra LLM turn).
            if (args.project !== undefined && (createdWorkspace || args.workspace_update !== undefined)) {
                const existing = this.host.store.get(KV.workspaces.record(args.project))
                const audience = this.host.workspaceAudienceOf(trigger)
                const kind = existing === undefined ? this.host.unrecordedWorkspaceKind(args.project) : undefined
                const visible = existing === undefined
                    ? audience !== undefined && kind !== undefined
                        && (kind !== 'external' || audience.audience === 'owner_private')
                    : existing.status !== 'trashed' && audience !== undefined && this.host.workspaceVisibleTo(existing, trigger)
                // A group/non-owner turn must never mutate a private card it happened to name; every new card
                // inherits the trigger's own audience/group id instead of defaulting to owner_private.
                if ((createdWorkspace || visible) && audience !== undefined) {
                    try {
                        upsertWorkspaceLedger(this.host.store, args.project, args.workspace_update ?? {}, {
                            owner: this.host.managementOwnerId(), now: new Date().toISOString(), ticketId,
                            audience: audience.audience,
                            ...(audience.groupId === undefined ? {} : { groupId: audience.groupId }),
                            ...(kind === undefined ? {} : { kind }),
                        })
                    } catch (error) { this.host.traceRouter('workspace-ledger-write-failed', { triggerId: trigger.id, error: String(error) }) }
                } else {
                    this.host.traceRouter('workspace-ledger-update-denied', { triggerId: trigger.id, slug: args.project })
                }
            }
        }
        return { decision, ticket: ticketId ?? null, reason }
    }

    /** D10: `brain_decide(kind=workspace_update)` updates one existing card; content on archived rows auto-restores. */
    workspaceUpdateDecision(job: BrainJob, trigger: Trigger, args: {
        project?: string; workspace_update?: WorkspaceUpdateInput; decision_basis?: string; include_memory_summary?: boolean
    }): Record<string, unknown> {
        const slug = args.project?.trim() ?? ''
        if (!ProjectNameSchema.safeParse(slug).success) return { refused: 'Invalid workspace name' }
        if (args.workspace_update === undefined) return { refused: 'workspace_update needs workspace_update' }
        const existing = this.host.store.get(KV.workspaces.record(slug))
        if (existing !== undefined) {
            if (!this.host.workspaceVisibleTo(existing, trigger)) return { refused: 'WORKSPACE_NOT_FOUND' }
            if (existing.status === 'trashed') return { refused: 'WORKSPACE_TRASHED' }
        }
        const audience = this.host.workspaceAudienceOf(trigger)
        if (audience === undefined) return { refused: 'WORKSPACE_NOT_FOUND' }
        const kind = existing === undefined ? this.host.unrecordedWorkspaceKind(slug) : undefined
        // T08 review: owner-private first update may seed an external (mounted) or legacy managed card; other
        // channels can only update cards that already exist for their audience.
        if (existing === undefined && (kind === undefined || audience.audience !== 'owner_private')) {
            return { refused: 'WORKSPACE_NOT_FOUND' }
        }
        const record = upsertWorkspaceLedger(this.host.store, slug, args.workspace_update, {
            owner: this.host.managementOwnerId(), now: new Date().toISOString(),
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
        this.host.removePendingTrigger(job.logicalSessionId, trigger.id)
        return { decision: 'workspace_update', workspace: { slug: record.slug, title: record.title, status: record.status } }
    }

    /** D9: `brain_decide(kind=request_trash_workspace)` writes the five-minute proposal, then Dialogue restates it. */
    requestTrashWorkspaceDecision(job: BrainJob, view: BrainJob, args: { project?: string; decision_basis?: string; include_memory_summary?: boolean }): Record<string, unknown> {
        if (!this.host.canCreateProject(view)) return { refused: 'NOT_OWNER_PRIVATE' }
        const trigger = view.trigger
        const slug = args.project?.trim() ?? ''
        if (!ProjectNameSchema.safeParse(slug).success) return { refused: 'Invalid workspace name' }
        const proposed = proposeTrashWorkspace(this.host.store, slug,
            { owner: this.host.managementOwnerId(), ownerPrivate: true }, new Date().toISOString())
        if (!proposed.ok) return { refused: proposed.code }
        this.enqueueWorkspaceTrashProposal(view, proposed.proposal)
        job.decisionResults.set(trigger.id, {
            trigger, kind: 'request_trash_workspace',
            ...(args.decision_basis === undefined ? {} : { decisionBasis: args.decision_basis }),
            includeMemorySummary: args.include_memory_summary === true,
        })
        job.decided = job.triggers.every(item => job.decisionResults.has(item.id))
        job.decisionKind = 'request_trash_workspace'
        this.host.removePendingTrigger(job.logicalSessionId, trigger.id)
        return { decision: 'request_trash_workspace', workspace: proposed.proposal }
    }

    /** D9: one Dialogue notice restates the Chinese title/最近进展 and the two-step confirmation before any disk move. */
    enqueueWorkspaceTrashProposal(job: BrainJob, proposal: { proposalId: string; slug: string; title: string; summary: string; expiresAt: string }): void {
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
            generation: this.host.sessionGeneration(logical), prompt, receiptId, kind: 'notice', channel, fallbackText,
        }
        const registered = this.host.enqueueImmediateDialogueJob(dialogueJob, {
            kind: 'dialogue-notice', refusedTrace: 'workspace-trash-notice-queue-refused',
        })
        if (!registered) return
        this.host.traceRouter('workspace-trash-proposed', { logicalSessionId: job.logicalSessionId, slug: proposal.slug, proposalId: proposal.proposalId })
    }

    clearBrainReplyProjection(logical: string): void {
        try {
            const brain = logical.startsWith('brain:') ? logical : brainLogicalOfDialogue(logical)
            if (brain !== undefined) this.host.store.delete(KV.router.brainReplies(brain))
        } catch {
            // A failed cleanup is bounded by the existing session fence; stale projection rows are never re-read for a fenced Brain turn.
        }
    }

    recordBrainReplyProjection(job: DialogueJob, text: string, at: string, receiptId: string = job.receiptId): void {
        const brainLogical = brainLogicalOfDialogue(job.logicalSessionId)
        if (brainLogical === undefined) return
        try {
            const key = KV.router.brainReplies(brainLogical)
            const current = this.host.store.get<BrainReplyProjectionRow>(key)
            const replies = current?.schema_version === 1 && Array.isArray(current.replies) ? current.replies : []
            if (replies.some(entry => entry.receipt_id === receiptId)) return
            const entry: BrainReplyProjectionEntry = {
                receipt_id: receiptId,
                at,
                kind: job.kind,
                text: Array.from(text).slice(0, 600).join(''),
            }
            this.host.store.set(key, { schema_version: 1, replies: [...replies, entry].slice(-BRAIN_REPLY_PROJECTION_LIMIT) })
        } catch (error) {
            this.host.traceRouter('brain-reply-projection-record-failed', {
                logicalSessionId: job.logicalSessionId, receiptId, error: String(error),
            })
        }
    }

    pendingBrainReplyProjection(brainLogical: string): { text: string; receiptIds: readonly string[] } {
        try {
            const current = this.host.store.get<BrainReplyProjectionRow>(KV.router.brainReplies(brainLogical))
            if (current?.schema_version !== 1 || !Array.isArray(current.replies)) return { text: '', receiptIds: [] }
            const pending = current.replies.filter(entry => entry.projected_at === undefined
                && this.host.store.receipts.get(entry.receipt_id)?.status === 'sent')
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

    markBrainReplyProjection(brainLogical: string, receiptIds: readonly string[]): void {
        if (receiptIds.length === 0) return
        try {
            const key = KV.router.brainReplies(brainLogical)
            const current = this.host.store.get<BrainReplyProjectionRow>(key)
            if (current?.schema_version !== 1 || !Array.isArray(current.replies)) return
            const projected = new Set(receiptIds)
            const at = new Date().toISOString()
            const replies = current.replies.map(entry => projected.has(entry.receipt_id) && entry.projected_at === undefined
                ? { ...entry, projected_at: at } : entry).slice(-BRAIN_REPLY_PROJECTION_LIMIT)
            this.host.store.set(key, { schema_version: 1, replies })
        } catch (error) {
            this.host.traceRouter('brain-reply-projection-mark-failed', { logicalSessionId: brainLogical, error: String(error) })
        }
    }
}
