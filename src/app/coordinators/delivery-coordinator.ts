/**
 * D7 Step 2 (#110): delivery boundary. Owns short-result text, sealed-file/approval progression, gated notices and the
 * recent-ticket summary. The Outbox durable receipt (`onDeliverySettled`) is the only authority that advances a summary
 * to `chat_delivered` / `file_sent`; submission paths only record queued/approval/gated/sealed states.
 */
import {
    executionRefOf, key, latestAssignment, latestReport, runningAssignment, ticketDeliveryMode,
    type ChannelRef, type Ticket, type Trigger,
} from '../../core/index.ts'
import { executionStateProjection } from '../../core/replies.ts'
import { KV, type Key, type QueueRetryKind, type RecentTicketSummaryRecord } from '../../kv.ts'
import { QQ_SOURCE } from '../../channel/qq-channel.ts'
import type { ChannelPolicy } from '../../channel/acl.ts'
import type { AcceptanceAdapter } from '../acceptance-adapter.ts'
import type { Approvals } from '../../router/approval.ts'
import { myFishFileManifestExecutionCode, myFishFileOriginScopeCode, requestMyFishFileApproval, type FileDeliveryApprovalV1 } from '../myfish-file-gate.ts'
import { resolveReportDeliveryText, isShortTaskResult, shouldDeliverReportAsText } from '../intent.ts'
import type { Outbox } from '../outbox.ts'
import { sanitizeResultDeliveryText } from '../redaction.ts'
import type { Setup } from '../setup.ts'
import type { Store } from '../store.ts'
import type { BrainCallback, BrainJob, DialogueJob } from '../runtime.ts'

/** #70 D3: the two explicit constraints every Dialogue notice prompt carries (no machine wording, no invented facts). */
export const DIALOGUE_NOTICE_CONSTRAINTS = '不要用“已排队”“任务已受理”“工单”这类机器内部说法；仅当系统明确说明当前并发已满时才可以轻提排队等待，其他情况不要主动提等候或排队；不要编造结果、耗时、数字、路径、命令或堆栈。'
/** #48 D10: fixed redacted receipt when an approved file delivery is still blocked or fails in the Outbox. */
export const BRAIN_DELIVERY_FAILED_FALLBACK = '文件没有发出去：QQ 文件上传能力未开启或校验未通过，文件仍封存在控制台，可在「QQ 渠道」检查后重新发送。'
/** #48 D7: the system instruction that makes a Dialogue turn relay a short result naturally (1–3 private / 1–2 group bubbles). */
export const RESULT_DELIVERY_INSTRUCTION = '本轮是任务结果交付：请用自然口语（按你的日常说话风格）如实转述下面给出的结果要点、关键数据和来源链接；不要编造事实、数字或链接，不要提绝对路径或内部细节。'

/** Thin Runtime port: durable facts stay in Store/Outbox; Runtime keeps orchestration and cross-module callbacks. */
export interface DeliveryCoordinatorHost {
    readonly store: Store
    readonly outbox: Outbox
    readonly approvals: Approvals
    readonly setup: Setup
    readonly acceptance: AcceptanceAdapter
    readonly privateThreadOwners: Map<string, string>
    readonly processingPaused: boolean
    readonly channelPolicyHealthy: boolean
    readonly channelPolicySource?: () => ChannelPolicy | undefined
    configured(): boolean
    managementOwnerId(): string
    qqFileCapabilityEnabled(): boolean
    traceRouter(kind: string, detail: Record<string, unknown>): void
    sessionGeneration(logicalSessionId: string): number
    roleScope(trigger: Trigger): string
    ticketAudienceChannel(ticket: Ticket): { channel: ChannelRef; audience: 'private' | 'group'; logical: string } | undefined
    environmentPrivateTarget(channel: ChannelRef | undefined, triggerChannel: ChannelRef | undefined): string | undefined
    environmentReportTextOf(origin: Trigger | undefined, channel: ChannelRef): string | undefined
    enqueueBrainCallback(callback: BrainCallback, origin: Trigger,
        options?: { wake?: { key: Key<unknown>; value: unknown }; retryRecordId?: string; trace?: Record<string, unknown>; refusedTrace?: string }): boolean
    enqueueImmediateDialogueJob(job: DialogueJob,
        options?: { kind?: QueueRetryKind; retryRecordId?: string; refusedTrace?: string }): boolean
    removePendingTrigger(logicalSessionId: string, triggerId: string): void
    artifactDeliveryKey(ticket: Ticket, manifestRevision: number, packageSha256: string): string
    canDeliverArtifact(job: BrainJob): boolean
    deliverShortResult(ticket: Ticket, channel: ChannelRef, origin: Trigger | undefined,
        assignment: Ticket['assignments'][number] | undefined, report: NonNullable<Ticket['assignments'][number]['report']>,
        deliveryText: string, forceText?: boolean): void
    enqueueArtifactDeliverConfirmation(job: BrainJob, ticket: Ticket, info: { manifestId: string; manifestRevision: number; filename: string }): void
    enqueueGatedFileNotice(ticket: Ticket, channel: ChannelRef, origin: Trigger | undefined,
        assignment: Ticket['assignments'][number] | undefined, deliveryText: string): boolean
    enqueueResultDelivery(ticket: Ticket, channel: ChannelRef, origin: Trigger | undefined, assignment: Ticket['assignments'][number] | undefined,
        text: string): boolean
    enqueueResultDeliveryDialogue(job: BrainJob, callback: BrainCallback, text: string, fallback: boolean): void
    enqueueTaskNotice(ticket: Ticket, channel: ChannelRef, filename: string, intentId: string): void
    latestReadySealedArtifact(ticketId: string): { manifestId: string; manifestRevision: number; filename: string; bytes: number; packageSha256: string } | undefined
    requestArtifactFileApproval(ticket: Ticket, channel: ChannelRef, info: {
        ticketId: string; manifestId: string; manifestRevision: number; filename: string; bytes: number; packageSha256: string
    }, intentId: string): boolean
    recordRecentTicketSummary(ticket: Ticket, channel: ChannelRef, deliveryState: RecentTicketSummaryRecord['deliveryState'],
        input: { summary: string; filename?: string; completedAt?: string }): void
    updateRecentTicketSummaryState(ticketId: string, deliveryState: RecentTicketSummaryRecord['deliveryState'], filename?: string): void
    recentSummaryText(report: Ticket['assignments'][number]['report'] | undefined, deliveryText: string, audience: 'private' | 'group'): string
    longResultSummaryText(report: Ticket['assignments'][number]['report'] | undefined, deliveryText: string, audience: 'private' | 'group'): string
    recentTicketSummaries(logicalSessionId: string): RecentTicketSummaryRecord[]
}

export class DeliveryCoordinator {
    constructor(private readonly host: DeliveryCoordinatorHost) {}
    /** D4 (#59): the conclusion summary of a sealed/ready report (preferred sanitized `report.summary`, else body). */
    recentSummaryText(report: Ticket['assignments'][number]['report'] | undefined, deliveryText: string, audience: 'private' | 'group'): string {
        const preferred = typeof report?.summary === 'string' ? report.summary.trim() : ''
        const raw = preferred !== '' ? preferred : deliveryText.trim()
        return sanitizeResultDeliveryText(raw, 300, { audience })
    }

    /** D3 (#58): the ≤1000-character conversational conclusion handed to Dialogue for a long/attachment result. */
    longResultSummaryText(report: Ticket['assignments'][number]['report'] | undefined, deliveryText: string, audience: 'private' | 'group'): string {
        const preferred = typeof report?.summary === 'string' ? report.summary.trim() : ''
        const raw = preferred !== '' ? preferred : deliveryText.trim()
        return sanitizeResultDeliveryText(raw, 1000, { audience })
    }

    /** D4 (#59): insert or replace one ticket in its audience's bounded recent-summary window (max 5, newest first). */
    recordRecentTicketSummary(ticket: Ticket, channel: ChannelRef, deliveryState: RecentTicketSummaryRecord['deliveryState'],
        input: { summary: string; filename?: string; completedAt?: string }): void {
        try {
            const audience: 'private' | 'group' = channel.address.kind === 'private' ? 'private' : 'group'
            const logical = `brain:${audience}:${channel.thread}`
            const key = KV.router.recentTicketSummaries(logical)
            const existing = this.host.store.get(key)
            const list = Array.isArray(existing)
                ? existing.filter(record => record !== null && typeof record === 'object' && record.ticketId !== ticket.id)
                : []
            const previous = Array.isArray(existing) ? existing.find(record => record?.ticketId === ticket.id) : undefined
            const report = latestReport(ticket)
            const completedAt = input.completedAt ?? previous?.completedAt ?? report?.at ?? latestAssignment(ticket)?.endedAt ?? new Date().toISOString()
            this.host.store.set(key, [{
                ticketId: ticket.id,
                title: sanitizeResultDeliveryText(ticket.title, 120, { audience }),
                completedAt,
                deliveryState,
                ...(input.filename === undefined ? {} : { filename: sanitizeResultDeliveryText(input.filename, 160, { audience }) }),
                summary: sanitizeResultDeliveryText(input.summary, 300, { audience }),
            }, ...list].slice(0, 5))
        } catch (error) {
            this.host.traceRouter('recent-ticket-summary-write-failed', { ticketId: ticket.id, error: String(error) })
        }
    }

    /** D4 (#59/#103): move an existing summary to a new delivery state (submission → `queued`, Outbox receipt → terminal). */
    updateRecentTicketSummaryState(ticketId: string, deliveryState: RecentTicketSummaryRecord['deliveryState'], filename?: string): void {
        const ticket = this.host.store.tickets.get(ticketId)
        if (ticket === undefined) return
        const target = this.host.ticketAudienceChannel(ticket)
        if (target === undefined) return
        try {
            const key = KV.router.recentTicketSummaries(target.logical)
            const existing = this.host.store.get(key)
            const list = Array.isArray(existing) ? existing : []
            const found = list.find(record => record?.ticketId === ticketId)
            if (found === undefined) {
                const report = latestReport(ticket)
                if (report === undefined) return
                this.host.recordRecentTicketSummary(ticket, target.channel, deliveryState, {
                    summary: this.host.recentSummaryText(report, resolveReportDeliveryText(report), target.audience),
                    ...(filename === undefined ? {} : { filename }), completedAt: report.at,
                })
                return
            }
            const updated: RecentTicketSummaryRecord = {
                ...found, deliveryState,
                ...(filename === undefined ? {} : { filename: sanitizeResultDeliveryText(filename, 160, { audience: target.audience }) }),
            }
            this.host.store.set(key, [updated, ...list.filter(record => record?.ticketId !== ticketId)].slice(0, 5))
        } catch (error) {
            this.host.traceRouter('recent-ticket-summary-write-failed', { ticketId, error: String(error) })
        }
    }

    /** D4 (#59): the recent completed-ticket summaries visible to exactly one audience logical session. */
    recentTicketSummaries(logicalSessionId: string): RecentTicketSummaryRecord[] {
        const stored = this.host.store.get(KV.router.recentTicketSummaries(logicalSessionId))
        if (!Array.isArray(stored)) return []
        return stored.filter((record): record is RecentTicketSummaryRecord => record !== null && typeof record === 'object'
            && typeof record.ticketId === 'string' && typeof record.summary === 'string').slice(0, 5)
    }

    /**
     * D3 (#58): the owner-private real-message gate of the zero-Worker `deliver_artifact` action. Independent of the
     * deployment mode and projects root: only a real, non-injected owner message in the owner's own QQ private
     * conversation may ask for an already sealed artifact to be sent.
     */
    canDeliverArtifact(job: BrainJob): boolean {
        if (job.callback !== undefined || job.control || job.attachTarget !== undefined) return false
        if (this.host.processingPaused) return false
        const owner = this.host.managementOwnerId()
        const trigger = job.trigger
        const channel = trigger.channel
        if (owner === '' || trigger.source !== QQ_SOURCE || trigger.human !== true) return false
        if (trigger.actor.source !== QQ_SOURCE || trigger.actor.id !== owner) return false
        if (channel === undefined || channel.source !== QQ_SOURCE || channel.address.kind !== 'private') return false
        if (channel.thread !== trigger.actor.id || channel.address.conversation_id !== trigger.actor.id) return false
        if (trigger.meta?.injected === true || trigger.meta?.replayed === true) return false
        return true
    }

    /** D3 (#58): the latest published-ready manifest WITH a sealed package record for one ticket. */
    latestReadySealedArtifact(ticketId: string): { manifestId: string; manifestRevision: number; filename: string; bytes: number; packageSha256: string } | undefined {
        const ticket = this.host.store.tickets.get(ticketId)
        // D8: a status_only ledger placeholder is never a sendable sealed artifact.
        if (ticket !== undefined && latestReport(ticket)?.document?.kind === 'status_only') return undefined
        const ready: { manifestId: string; manifestRevision: number; createdAt: string; filename: string; bytes: number; packageSha256: string }[] = []
        for (const name of this.host.store.keys(KV.artifacts.manifest.prefix)) {
            const manifest = this.host.store.get(KV.artifacts.manifest(name.slice(KV.artifacts.manifest.prefix.length)))
            if (manifest === undefined || manifest.ticket_id !== ticketId) continue
            if (manifest.origin.kind === 'ledger_status') continue
            if (this.host.store.get(KV.artifacts.publication(manifest.manifest_id))?.state !== 'ready') continue
            const pkg = this.host.store.get(KV.artifacts.package(manifest.manifest_id))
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
    deliverArtifactDecision(job: BrainJob, view: BrainJob, trigger: Trigger, args: {
        ticket_id?: string; decision_basis?: string; include_memory_summary?: boolean
    }): Record<string, unknown> {
        if (!this.host.canDeliverArtifact(view)) return { refused: 'NOT_OWNER_PRIVATE' }
        const ticketId = (args.ticket_id ?? '').trim()
        if (ticketId === '') return { refused: 'deliver_artifact needs ticket_id' }
        const ticket = this.host.store.tickets.get(ticketId)
        if (ticket === undefined) return { refused: 'TICKET_NOT_FOUND' }
        const target = this.host.ticketAudienceChannel(ticket)
        if (target === undefined || target.channel.address.kind !== 'private') return { refused: 'NOT_OWNER_PRIVATE' }
        if (target.logical !== job.logicalSessionId || target.channel.thread !== trigger.actor.id) return { refused: 'TICKET_NOT_IN_AUDIENCE' }
        const sealed = this.host.latestReadySealedArtifact(ticket.id)
        if (sealed === undefined) return { refused: 'NO_SEALED_ARTIFACT' }
        const origin = this.host.store.triggers.get(ticket.origin.triggerId)
        const assignment = runningAssignment(ticket) ?? latestAssignment(ticket)
        const report = latestReport(ticket)
        const deliveryText = resolveReportDeliveryText(report)
        const summary = this.host.recentSummaryText(report, deliveryText, 'private')
            || sanitizeResultDeliveryText(ticket.title, 300, { audience: 'private' })
        const fileCapabilityOn = this.host.qqFileCapabilityEnabled()
        if (fileCapabilityOn) {
            const intentId = key('artifact-delivery', this.host.artifactDeliveryKey(ticket, sealed.manifestRevision, sealed.packageSha256))
            const issued = this.host.requestArtifactFileApproval(ticket, target.channel, { ticketId: ticket.id, ...sealed }, intentId)
            if (!issued) return { refused: 'ARTIFACT_APPROVAL_NOT_ISSUED' }
            this.host.enqueueArtifactDeliverConfirmation(job, ticket, sealed)
            this.host.recordRecentTicketSummary(ticket, target.channel, 'file_approval_sent', { summary, filename: sealed.filename })
            this.host.traceRouter('deliver-artifact-approval', { ticketId: ticket.id, intentId, manifestId: sealed.manifestId })
        } else {
            const enqueued = this.host.enqueueGatedFileNotice(ticket, target.channel, origin, assignment, summary !== '' ? summary : deliveryText)
            if (!enqueued) return { refused: 'ARTIFACT_GATED_NOTICE_NOT_ISSUED' }
            this.host.recordRecentTicketSummary(ticket, target.channel, 'gated', { summary, filename: sealed.filename })
            this.host.traceRouter('deliver-artifact-gated', { ticketId: ticket.id, manifestId: sealed.manifestId })
        }
        job.decisionResults.set(trigger.id, {
            trigger, kind: 'deliver_artifact', ticketId: ticket.id,
            ...(args.decision_basis === undefined ? {} : { decisionBasis: args.decision_basis }),
            includeMemorySummary: args.include_memory_summary === true,
        })
        job.decided = job.triggers.every(item => job.decisionResults.has(item.id))
        job.decisionKind = 'deliver_artifact'
        this.host.removePendingTrigger(job.logicalSessionId, trigger.id)
        return { decision: 'deliver_artifact', ticket: ticket.id, file: sealed.filename,
            approval: fileCapabilityOn ? 'requested' : 'gated' }
    }

    /** D3 (#58): a short, closed Dialogue notice confirming a one-shot file-approval request (fixed redacted fallback). */
    enqueueArtifactDeliverConfirmation(job: BrainJob, ticket: Ticket, info: { manifestId: string; manifestRevision: number; filename: string }): void {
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
            generation: this.host.sessionGeneration(logical), prompt, receiptId, kind: 'notice', channel, fallbackText,
        }
        const registered = this.host.enqueueImmediateDialogueJob(dialogueJob, {
            kind: 'dialogue-notice', refusedTrace: 'artifact-deliver-confirmation-queue-refused',
        })
        if (!registered) return
        this.host.traceRouter('artifact-deliver-confirmation', { logicalSessionId: logical, ticketId: ticket.id })
    }

    /** The stable delivery key of one artifact delivery: target, notice kind, document origin, manifest revision and package hash (R3 §3.4). */
    artifactDeliveryKey(ticket: Ticket, manifestRevision: number, packageSha256: string): string {
        const origin = this.host.store.triggers.get(ticket.origin.triggerId)
        const channel = ticket.taskChannel ?? origin?.channel
        const target = `${channel?.source ?? 'unknown'}:${channel?.address.kind ?? 'unknown'}:${channel?.address.conversation_id ?? 'unknown'}`
        return key('delivery', target, 'terminal', JSON.stringify({ ticket_id: ticket.id, origin: ticket.origin, ended: ticket.ended?.outcome ?? null }),
            String(manifestRevision), packageSha256)
    }

    /**
     * #48 D7/D8: the ONE short-result text delivery path, shared by the ready-report wake and the sealed publication seam.
     * It records the per-ticket text-delivery marker (suppressing the terminal file notice and any `status_only` seal),
     * traces the intent, and in local mode hands the text to the controlled `result_delivery` callback; a repository
     * backend runtime keeps its historical direct Outbox text send so a short result still reaches the owner.
     */
    deliverShortResult(ticket: Ticket, channel: ChannelRef, origin: Trigger | undefined,
        assignment: Ticket['assignments'][number] | undefined, report: NonNullable<Ticket['assignments'][number]['report']>,
        deliveryText: string, forceText = false): void {
        const textIntentId = key('text-delivery', ticket.id, report.at ?? '', String(report.revision ?? ''))
        // Brain callbacks exist only in the local deployment backend (see `wakeBrainForEvent`); a repository-backend
        // runtime keeps its historical direct Outbox text send so a short result still reaches the owner.
        const localDeployment = this.host.configured() && this.host.setup.deployment.mode === 'local'
        if (localDeployment) {
            const registered = this.host.enqueueResultDelivery(ticket, channel, origin, assignment, deliveryText)
            if (!registered) {
                // D2 (#104): never write the text-delivery dedupe marker before the callback has a recoverable registration.
                this.host.traceRouter('task-text-delivery-deferred', { ticketId: ticket.id, intentId: textIntentId, reason: 'CALLBACK_QUEUE_UNAVAILABLE' })
                return
            }
            this.host.store.set(`myfish:text-delivery:${ticket.id}`, { intentId: textIntentId, at: report.at ?? new Date().toISOString() })
            this.host.traceRouter('task-text-delivery', { ticketId: ticket.id, intentId: textIntentId, chars: deliveryText.length })
            return
        }
        const reportArtifacts = report.document?.artifacts ?? []
        if (forceText || shouldDeliverReportAsText({ channelKind: channel.address.kind, reportBody: deliveryText, artifactCount: reportArtifacts.length })) {
            this.host.outbox.send({
                id: textIntentId, channel, text: deliveryText, kind: 'notice', ticketId: ticket.id,
                ...(assignment === undefined ? {} : { execution: { ticketId: ticket.id, assignmentId: assignment.id, ownerEpoch: ticket.assignments.length } })
            })
        }
        this.host.store.set(`myfish:text-delivery:${ticket.id}`, { intentId: textIntentId, at: report.at ?? new Date().toISOString() })
        this.host.traceRouter('task-text-delivery', { ticketId: ticket.id, intentId: textIntentId, chars: deliveryText.length })
    }

    /**
     * A sealed document is published: record the unique artifact intent on the ONE Outbox (idempotent by delivery key) and
     * enqueue the Dialogue role's closed task notice. The notice carries only the neutral filename — never the body.
     */
    onArtifactPublished(info: { ticketId: string; manifestId: string; manifestRevision: number; filename: string; bytes: number; packageSha256: string }): void {
        const ticket = this.host.store.tickets.get(info.ticketId)
        if (ticket === undefined) return
        const origin = this.host.store.triggers.get(ticket.origin.triggerId)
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
        const recentSummary = this.host.recentSummaryText(report, deliveryText, audience)
        const longSummary = this.host.longResultSummaryText(report, deliveryText, audience)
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
        const environmentOrigin = this.host.acceptance.testDirectory.isEnvironmentOrigin(origin)
        if (environmentOrigin) {
            const target = this.host.environmentPrivateTarget(channel, origin?.channel)
            const reportAssignment = report === undefined ? undefined : ticket.assignments.findLast(item => item.report === report)
            const generationLive = report !== undefined && reportAssignment === ticket.assignments.at(-1)
            const environmentText = target === undefined || report?.document === undefined || !generationLive
                ? undefined : this.host.environmentReportTextOf(origin!, channel)
            if (environmentText !== undefined && reportArtifacts.length === 0) {
                const reportedAt = report?.at ?? ''
                const textIntentId = key('text-delivery', ticket.id, reportedAt, String(report?.revision ?? ''))
                this.host.outbox.send({
                    id: textIntentId, channel, text: environmentText, kind: 'notice', ticketId: ticket.id,
                    ...(reportAssignment === undefined ? {} : { execution: {
                        ticketId: ticket.id, assignmentId: reportAssignment.id, ownerEpoch: ticket.assignments.indexOf(reportAssignment) + 1,
                    } })
                })
                this.host.store.set(`myfish:text-delivery:${ticket.id}`, { intentId: textIntentId, at: reportedAt })
                this.host.traceRouter('task-text-delivery', { ticketId: ticket.id, intentId: textIntentId, chars: environmentText.length, environment: true })
                return
            }
            this.host.traceRouter('environment-report-denied', {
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
            this.host.deliverShortResult(ticket, channel, origin, assignment, report, deliveryText)
            this.host.recordRecentTicketSummary(ticket, channel, 'queued', { summary: windowSummary })
            return
        }
        // #48 D8: a `status_only` placeholder manifest (a ledger-status fallback or a report document of kind status_only)
        // is never delivered as a file or a file-approval card; it stays an internal ledger/console record and no
        // `myfish.file.upload` approval is ever minted for it.
        const manifestOrigin = this.host.store.get(KV.artifacts.manifest(info.manifestId))?.origin.kind
        if (report?.document?.kind === 'status_only' || manifestOrigin === 'ledger_status') {
            this.host.traceRouter('status-only-no-file-approval', { ticketId: ticket.id, manifestId: info.manifestId })
            return
        }
        // Historical M34/B5 file branches stay isolated and take precedence over the chat default (an explicit file batch).
        const b5FilesOnly = this.host.acceptance.files.strict()
        const m34Permit = this.host.acceptance.m34.active()
        const historicalFile = b5FilesOnly || m34Permit
        // D3 (#58): delivery_mode=chat seals a long or attachment-bearing result silently in the console. The owner still
        // gets a short sanitized conversational conclusion through result_delivery; no file-approval card or gated notice.
        if (deliveryMode === 'chat' && !historicalFile) {
            if (report?.state === 'ready') {
                const conclusion = longSummary !== '' ? longSummary : '任务已完成，完整结果已封存在控制台。'
                this.host.deliverShortResult(ticket, channel, origin, assignment, report, conclusion, true)
                this.host.recordRecentTicketSummary(ticket, channel, 'sealed_silent', {
                    summary: recentSummary !== '' ? recentSummary : windowSummary,
                    filename: info.filename,
                })
                this.host.traceRouter('chat-silent-seal', {
                    ticketId: ticket.id, manifestId: info.manifestId, attachments: reportArtifacts.length,
                })
                return
            }
            this.host.traceRouter('chat-delivery-no-approval', { ticketId: ticket.id, manifestId: info.manifestId })
            return
        }
        const fileCapabilityOn = this.host.qqFileCapabilityEnabled()
        // D3 (#58): delivery_mode=file speaks the brief conclusion, then asks for the one-time file approval when QQ
        // private file upload is verified. Without the capability the existing gated notice already carries the
        // summary + enable-upload guidance (so no duplicate result_delivery); a group target never receives a file approval.
        if (deliveryMode === 'file') {
            if (channel.address.kind !== 'private') {
                if (!textDelivered && report !== undefined) {
                    const conclusion = fileSummary !== '' ? fileSummary : '任务已完成，完整结果已封存在控制台。'
                    this.host.deliverShortResult(ticket, channel, origin, assignment, report, conclusion, true)
                    textDelivered = true
                }
                this.host.recordRecentTicketSummary(ticket, channel, 'queued', {
                    summary: windowSummary,
                    filename: info.filename,
                })
                this.host.traceRouter('file-approval-group-suppressed', { ticketId: ticket.id, manifestId: info.manifestId })
                return
            }
            if (fileCapabilityOn && !historicalFile) {
                if (!textDelivered && report !== undefined) {
                    const conclusion = fileSummary !== '' ? fileSummary : '任务已完成，完整结果已封存在控制台。'
                    this.host.deliverShortResult(ticket, channel, origin, assignment, report, conclusion, true)
                    textDelivered = true
                }
                this.host.recordRecentTicketSummary(ticket, channel, 'queued', {
                    summary: windowSummary,
                    filename: info.filename,
                })
            }
        }
        const intentId = key('artifact-delivery', this.host.artifactDeliveryKey(ticket, info.manifestRevision, info.packageSha256))
        // Historical M34 remains an isolated branch. A non-M34 R4/R5 file is not placed on the Outbox until a precise
        // owner-private approval has been consumed; the approval transaction creates this one stable file intent.
        if (b5FilesOnly && m34Permit) {
            this.host.traceRouter('file-approval-not-issued', { ticketId: ticket.id, intentId, code: 'B5_FILE_SUPPLEMENT_M34_CONFLICT' })
            return
        }
        // #48 D10: the QQ private file capability gate runs before ANY file path (including a live M34 permit); an M34
        // batch that needs the file therefore also requires the owner to enable QQ file upload in the console first.
        const m34Bound = !b5FilesOnly && fileCapabilityOn && this.host.acceptance.m34.bindArtifact(intentId, info, channel)
        if (!b5FilesOnly && fileCapabilityOn && (m34Bound || m34Permit)) {
            this.host.outbox.send({
                id: intentId, channel, text: '', kind: 'notice', ticketId: ticket.id,
                ...(assignment !== undefined ? { execution: { ticketId: ticket.id, assignmentId: assignment.id, ownerEpoch: ticket.assignments.length } } : {}),
                artifact: {
                    manifestId: info.manifestId, manifestRevision: info.manifestRevision, packageArtifactId: key('artifact-package', info.manifestId),
                    bytes: info.bytes, packageSha256: info.packageSha256, filename: info.filename, deliveryKey: intentId, noticeKind: 'terminal'
                }
            })
            if (!m34Bound) this.host.enqueueTaskNotice(ticket, channel, info.filename, intentId)
            this.host.recordRecentTicketSummary(ticket, channel, 'queued', {
                summary: windowSummary,
                filename: info.filename,
            })
            return
        }
        // #48 D10: a long document (> SHORT_TASK_TEXT_MAX) or workspace attachment to the owner's DM is gated on the
        // QQ private file capability. When it is not enabled/verified, no "待批准" card is sent; Brain → Dialogue gets a
        // summary plus the explicit "sealed in the console, enable QQ file upload first" guidance instead.
        if (!fileCapabilityOn) {
            this.host.traceRouter('file-approval-gated', { ticketId: ticket.id, intentId, code: 'FILE_CAPABILITY_NOT_ENABLED' })
            const enqueued = this.host.enqueueGatedFileNotice(ticket, channel, origin, assignment, gatedSummary)
            if (enqueued) {
                this.host.recordRecentTicketSummary(ticket, channel, 'gated', {
                    summary: windowSummary,
                    filename: info.filename,
                })
            }
            return
        }
        const issued = this.host.requestArtifactFileApproval(ticket, channel, info, intentId)
        if (issued) {
            this.host.recordRecentTicketSummary(ticket, channel, 'file_approval_sent', {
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
    enqueueResultDelivery(ticket: Ticket, channel: ChannelRef, origin: Trigger | undefined, assignment: Ticket['assignments'][number] | undefined,
        text: string): boolean {
        if (origin === undefined) return false
        const eventId = `result:${ticket.id}:${String(assignment?.report?.revision ?? assignment?.report?.at ?? '')}`
        const key = KV.router.brainWake(eventId)
        if (this.host.store.get(key) !== undefined) return true
        const callback: BrainCallback = {
            eventId, ticketId: ticket.id, ...(assignment === undefined ? {} : { assignmentId: assignment.id }), state: 'result',
            summary: '任务结果已产出，等待交付', channel, resultDeliveryText: text,
        }
        return this.host.enqueueBrainCallback(callback, origin, {
            wake: { key, value: { schema_version: 1, at: new Date().toISOString(), kind: 'report' } },
            trace: { result: true }, refusedTrace: 'result-delivery-queue-refused',
        })
    }

    /** #48 D7: Brain failed before consuming a result_delivery callback — relay the short text directly to Dialogue. */
    enqueueResultDeliveryFallback(job: BrainJob, callback: BrainCallback, origin: Trigger): void {
        if (callback.consumed === true || callback.resultDeliveryText === undefined) return
        callback.consumed = true
        this.host.enqueueResultDeliveryDialogue(job, callback, callback.resultDeliveryText, true)
    }

    /** #48 D7: enqueue the Dialogue `result_delivery` turn carrying the short result text (1–3 private / 1–2 group bubbles). */
    enqueueResultDeliveryDialogue(job: BrainJob, callback: BrainCallback, text: string, fallback: boolean): void {
        try {
            const audience: 'group' | 'private' = callback.channel.address.kind === 'private' ? 'private' : 'group'
            const logical = `dialogue:${audience}:${callback.channel.thread}`
            const receiptId = `result-delivery:${callback.eventId}`
            const notifyKey = KV.router.brainNotify(callback.eventId)
            if (this.host.store.get(notifyKey) !== undefined) return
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
            const ticket = this.host.store.tickets.get(callback.ticketId)
            const execution = ticket === undefined ? undefined : executionRefOf(ticket)
            const dialogueJob: DialogueJob = {
                trigger: job.trigger, logicalSessionId: logical, scope: job.scope, audience,
                generation: this.host.sessionGeneration(logical), prompt, receiptId, kind: 'reply',
                channel: callback.channel, captureOriginTicketId: callback.ticketId,
                ...(execution === undefined ? {} : { ticketId: callback.ticketId, execution }),
                // D7: if the Dialogue turn fails or ends empty, the fallback bubble is the faithful result text itself
                // (never a generic "could not reply" line that would drop the result the user asked for).
                fallbackText: safeText,
                resultDelivery: { ticketId: callback.ticketId, text: safeText, audience,
                    ...(safeTitle === undefined ? {} : { title: safeTitle }) },
            }
            const registered = this.host.enqueueImmediateDialogueJob(dialogueJob, {
                kind: 'dialogue-notice', refusedTrace: 'result-delivery-queue-refused',
            })
            if (!registered) return
            this.host.store.set(notifyKey, { schema_version: 1, at: new Date().toISOString(), kind: 'notify', receipt_id: receiptId })
            this.host.traceRouter(fallback ? 'result-delivery-fallback' : 'result-delivery', { logicalSessionId: job.logicalSessionId, eventId: callback.eventId, receiptId })
        } catch (error) {
            this.host.traceRouter('result-delivery-failed', { logicalSessionId: job.logicalSessionId, eventId: callback.eventId, error: String(error) })
        }
    }

    /** #48 D10: file-capability-gated long document/attachment — Brain → Dialogue sends a summary + enable-upload guidance. */
    enqueueGatedFileNotice(ticket: Ticket, channel: ChannelRef, origin: Trigger | undefined,
        assignment: Ticket['assignments'][number] | undefined, deliveryText: string): boolean {
        if (origin === undefined) return false
        const audience: 'group' | 'private' = channel.address.kind === 'private' ? 'private' : 'group'
        const eventId = `file-gated:${ticket.id}:${String(assignment?.report?.revision ?? assignment?.report?.at ?? '')}`
        const key = KV.router.brainWake(eventId)
        if (this.host.store.get(key) !== undefined) return true
        const summary = sanitizeResultDeliveryText(deliveryText, 300, { audience })
        const callback: BrainCallback = {
            eventId, ticketId: ticket.id, ...(assignment === undefined ? {} : { assignmentId: assignment.id }), state: 'gated',
            summary: summary !== '' ? summary : '完整文档或附件已封存在控制台。', channel, gatedFile: true, title: ticket.title,
        }
        const registered = this.host.enqueueBrainCallback(callback, origin, {
            wake: { key, value: { schema_version: 1, at: new Date().toISOString(), kind: 'report' } },
            trace: { gated: true },
        })
        if (!registered) return false
        this.host.store.set(`myfish:file-gated:${ticket.id}`, { eventId, at: new Date().toISOString() })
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
    onDeliverySettled(info: { intentId: string; ticketId?: string; kind: 'text' | 'artifact' | 'image';
        state: 'sent' | 'unknown' | 'failed'; reason?: string }): void {
        try {
            if (info.ticketId === undefined) return
            const ticket = this.host.store.tickets.get(info.ticketId)
            if (ticket === undefined) return
            const target = this.host.ticketAudienceChannel(ticket)
            if (target === undefined) return
            const stored = this.host.store.get(KV.router.recentTicketSummaries(target.logical))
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
                this.host.updateRecentTicketSummaryState(info.ticketId, info.state === 'unknown' ? 'delivery_unknown' : 'delivery_failed')
                return
            }
            if (info.kind === 'artifact') {
                // The approved file is the final result of a file-mode ticket; a short conclusion already marked
                // `chat_delivered` does not hide its file receipt. Trusted evidence reconciling an `unknown` file
                // submit may promote `delivery_unknown`, but a failed delivery is never overwritten.
                const reconciled = info.reason === 'RECONCILED_VIA_EVIDENCE'
                if (current.deliveryState !== 'queued' && current.deliveryState !== 'chat_delivered'
                    && !(reconciled && current.deliveryState === 'delivery_unknown')) return
                this.host.updateRecentTicketSummaryState(info.ticketId, 'file_sent')
                return
            }
            // Text/image bubbles (including a rich result relay) advance only a still-queued summary.
            if (current.deliveryState !== 'queued') return
            this.host.updateRecentTicketSummaryState(info.ticketId, 'chat_delivered')
        } catch (error) {
            this.host.traceRouter('delivery-settled-summary-failed', { intentId: info.intentId, error: String(error) })
        }
    }

    /**
     * #48 D10: an approved file intent was refused by the Outbox gate or settled failed/unknown. Send the owner's private
     * chat a redacted failure receipt (never the group, never the raw error/path/key).
     */
    onArtifactDeliveryFailed(info: { intentId: string; ticketId?: string; reason: string; mayHaveSubmitted: boolean }): void {
        try {
            const reason = String(info.reason ?? '').replace(/[^A-Z0-9_]/g, '').slice(0, 48) || 'DELIVERY_FAILED'
            const ticket = info.ticketId === undefined ? undefined : this.host.store.tickets.get(info.ticketId)
            if (ticket === undefined) return
            const origin = this.host.store.triggers.get(ticket.origin.triggerId)
            const channel = ticket.taskChannel ?? origin?.channel
            if (origin === undefined || channel === undefined || channel.address.kind !== 'private' || channel.source !== QQ_SOURCE) return
            const audience: 'private' = 'private'
            const logical = `dialogue:${audience}:${channel.thread}`
            const receiptId = key('artifact-delivery-failed', info.intentId, reason)
            if (this.host.store.receipts.get(receiptId) !== undefined) return
            const notifyKey = `myfish:artifact-failed-notice:${receiptId}`
            if (this.host.store.get(notifyKey) !== undefined) return
            const prompt = `${BRAIN_DELIVERY_FAILED_FALLBACK} 请用一条自然的短句把它告诉主人（脱敏原因代码：${reason}）。不要输出原始错误、路径或密钥。`
            const dialogueJob: DialogueJob = {
                trigger: origin, logicalSessionId: logical, scope: this.host.roleScope({ ...origin, channel }), audience,
                generation: this.host.sessionGeneration(logical), prompt, receiptId, kind: 'notice', channel,
                fallbackText: BRAIN_DELIVERY_FAILED_FALLBACK, captureOriginTicketId: ticket.id,
            }
            if (!this.host.enqueueImmediateDialogueJob(dialogueJob, { kind: 'dialogue-notice' })) return
            this.host.store.set(notifyKey, { schema_version: 1, at: new Date().toISOString(), receipt_id: receiptId })
            this.host.traceRouter('artifact-delivery-failed-notice', { ticketId: ticket.id, intentId: info.intentId, reason })
        } catch (error) {
            this.host.traceRouter('artifact-delivery-failed-notice-error', { intentId: info.intentId, error: String(error) })
        }
    }

    /**
     * R4/R5: show the sealed package metadata in a deterministic owner-private control notice, then wait for the exact
     * authenticated owner command. The approval and this notice share the existing Store/Outbox; the file itself is not
     * queued until the approval consumer atomically commits its one Outbox intent.
     */
    requestArtifactFileApproval(ticket: Ticket, channel: ChannelRef, info: {
        ticketId: string; manifestId: string; manifestRevision: number; filename: string; bytes: number; packageSha256: string
    }, intentId: string): boolean {
        // #48 D10: the QQ private file capability must still be enabled/verified immediately before the pending card is issued.
        if (!this.host.qqFileCapabilityEnabled()) {
            this.host.traceRouter('file-approval-gated', { ticketId: ticket.id, intentId, code: 'FILE_CAPABILITY_NOT_ENABLED' })
            return false
        }
        const ownerId = this.host.managementOwnerId()
        const policy = this.host.channelPolicySource?.()
        const execution = executionRefOf(ticket)
        const manifest = this.host.store.get(KV.artifacts.manifest(info.manifestId))
        const publication = this.host.store.get(KV.artifacts.publication(info.manifestId))
        const pkg = this.host.store.get(KV.artifacts.package(info.manifestId))
        // #48 D9: the regular path allows the 5 MiB inline cap and `.md`/`.zip` packages; the isolated B5 supplement keeps
        // its original 64 KiB Markdown-only bound.
        const fileMode = this.host.acceptance.files.profile()
        const maxBytes = fileMode.maxBytes
        const extensionAllowed = pkg !== undefined && (pkg.filename.toLowerCase().endsWith('.md')
            || (fileMode.allowsZip && pkg.filename.toLowerCase().endsWith('.zip')))
        if (ownerId === '' || !this.host.channelPolicyHealthy || policy === undefined || !policy.owner_ids.includes(ownerId)
            || channel.source !== 'qq' || channel.address.kind !== 'private' || channel.thread !== ownerId
            || channel.address.conversation_id !== ownerId || execution === undefined || myFishFileOriginScopeCode(this.host.store, ticket.id, policy) !== undefined
            || this.host.store.receipts.get(intentId) !== undefined || manifest === undefined || publication?.state !== 'ready' || pkg === undefined
            || manifest.ticket_id !== ticket.id || manifest.manifest_revision !== info.manifestRevision
            || myFishFileManifestExecutionCode(this.host.store, manifest, execution) !== undefined
            || manifest.manifest_sha256 === '' || (manifest.audience !== 'owner_private' && manifest.audience !== 'task_private')
            || pkg.package_artifact_id !== key('artifact-package', info.manifestId) || pkg.bytes !== info.bytes || pkg.sha256 !== info.packageSha256
            || pkg.filename !== info.filename || pkg.bytes <= 0 || pkg.bytes > maxBytes
            || !extensionAllowed) {
            this.host.traceRouter('file-approval-not-issued', { ticketId: ticket.id, intentId, code: 'FILE_APPROVAL_PRECONDITION_FAILED' })
            return false
        }
        const fileDelivery: FileDeliveryApprovalV1 = {
            intentId, channel: { source: channel.source, thread: channel.thread,
                address: { conversation_id: channel.address.conversation_id, kind: 'private' } },
            manifestId: info.manifestId, manifestRevision: info.manifestRevision, packageArtifactId: pkg.package_artifact_id,
            bytes: pkg.bytes, packageSha256: pkg.sha256, filename: pkg.filename, deliveryKey: intentId, noticeKind: 'terminal',
        }
        let delivered = false
        this.host.store.atomic(() => {
            const issued = requestMyFishFileApproval(this.host.approvals, {
                ticketId: ticket.id, execution, recipient: ownerId, manifestDigest: manifest.manifest_sha256, fileDelivery,
                ...(fileMode.b5Strict ? { b5Strict: true } : {}),
            })
            if (!issued.ok) {
                this.host.traceRouter('file-approval-not-issued', { ticketId: ticket.id, intentId, code: issued.code })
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
            this.host.outbox.send({ id: key('artifact-file-approval-prompt', intentId), channel: fileDelivery.channel, text: prompt,
                kind: 'notice', ticketId: ticket.id, execution })
            delivered = true
        })
        return delivered
    }

    /**
     * R3 §3.5: the natural expression of a published document is the Dialogue role's closed task notice — ticket id, state,
     * the neutral file locator and the next action. #71: it runs in the target channel's unified Dialogue session and
     * its prompt never carries the document body, conclusions, numbers or commands.
     */
    enqueueTaskNotice(ticket: Ticket, channel: ChannelRef, filename: string, intentId: string): void {
        const origin = this.host.store.triggers.get(ticket.origin.triggerId)
        if (origin === undefined) return
        const audience: 'group' | 'private' = channel.address.kind === 'private' ? 'private' : 'group'
        const logical = `dialogue:${audience}:${channel.thread}`
        // A3: the published-document notice carries the full contract projection — D15 `terminal`, the ledger state, the
        // document's publication fact, and the one Outbox's delivery fact for THIS intent (never a result number or a body).
        const notice = {
            kind: 'task_notice', ticketId: ticket.id, status: 'done', noticeKind: 'terminal',
            executionState: executionStateProjection(ticket), publicationState: 'ready' as const,
            deliveryState: this.host.outbox.inspectAttempt(intentId)?.state ?? 'none' as const, file: filename, nextAction: 'none'
        }
        if (channel.address.kind === 'private') this.host.privateThreadOwners.set(channel.thread, origin.actor.id)
        // #48 D10: suppress the second terminal notice once a file-capability-gated summary was already sent for this ticket.
        if (this.host.store.get(`myfish:file-gated:${ticket.id}`) !== undefined) return
        const job: DialogueJob = {
            trigger: origin, logicalSessionId: logical, scope: `qq:${audience}:${channel.thread}`, audience,
            generation: this.host.sessionGeneration(logical),
            prompt: `用一句自然的日常口语（跟对方说同一种语言）把下面这份通知告诉对方，就像顺手说一声那样。${DIALOGUE_NOTICE_CONSTRAINTS}不要编造结论；文件名可以自然带过。\n${JSON.stringify(notice)}`,
            receiptId: key('artifact-notice', intentId), kind: 'notice', fallbackText: '任务文档已生成，文件将单独发送。',
            ticketId: ticket.id, captureOriginTicketId: ticket.id, channel,
            ...((() => {
                const assignment = runningAssignment(ticket) ?? latestAssignment(ticket)
                return assignment === undefined ? {} : { execution: { ticketId: ticket.id, assignmentId: assignment.id, ownerEpoch: ticket.assignments.length } }
            })())
        }
        this.host.enqueueImmediateDialogueJob(job, { kind: 'dialogue-notice' })
    }
}
