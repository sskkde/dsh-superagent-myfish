/**
 * D7 Step 2 (#110): queue scheduling boundary. Owns the durable pending-trigger ledger, ordinary trigger vs callback
 * lane isolation, bounded retry backoff, dead letters and the five-minute Dialogue dispatch window. The Store/KV
 * records remain the single source of truth: this module only advances them and delegates execution to Runtime.
 */
import { UserError, type Trigger, type TriggerDisposition } from '../../core/index.ts'
import {
    KV, type DeadLetterRecord, type DispatchIntentDialogue, type DispatchIntentState, type Key, type PendingTriggerRecord,
    type QueueRetryKind, type QueueRetryRecord,
} from '../../kv.ts'
import type { RoleQueues } from '../../router/role-queues.ts'
import type { Store } from '../store.ts'
import type { BrainCallback, BrainJob, DialogueHandoff, DialogueJob, DialogueQueueInput, RoleHistoryEntry } from '../runtime.ts'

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

/** Keep durable diagnostics to stable error codes or class names; never persist arbitrary provider/tool messages. */
export function taskErrorCode(error: unknown): string {
    if (error instanceof UserError) return error.code.replace(/[A-Z]/g, letter => `_${letter}`).toUpperCase()
    const message = error instanceof Error ? error.message : ''
    const code = /^([A-Z][A-Z0-9_]{0,79})(?::|$)/.exec(message)?.[1]
    return code ?? (error instanceof Error && /^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(error.name) ? error.name : 'UNKNOWN_ERROR')
}

/** Feishu marks a direct chat with `address.direct:'true'` and no `kind`; QQ uses `kind:'private'`. */
export function isPrivateChannel(channel: { readonly address: { readonly kind?: string; readonly direct?: string } }): boolean {
    return channel.address.kind === 'private' || channel.address.direct === 'true'
}

/** D4: the independent Outbox intent id of one bubble (the assistant message keeps its single capture binding). */
export function dialogueBubbleReceiptId(turnReceiptId: string, index: number): string {
    return `${turnReceiptId}:b${index}`
}

/** Thin Runtime port: durable facts stay in Store/KV; Runtime keeps orchestration and cross-module callbacks. */
export interface RoleSchedulerHost {
    readonly store: Store
    readonly ctx: { readonly logger: { warn(format: string, ...args: unknown[]): void } }
    readonly roleQueues: RoleQueues
    readonly immediateQueues: RoleQueues
    readonly queuedBrainTriggers: Set<string>
    readonly pendingRetryTimers: Map<string, NodeJS.Timeout>
    readonly queueRetryTimers: Map<string, NodeJS.Timeout>
    readonly roleScopes: Map<string, string>
    readonly privateThreadOwners: Map<string, string>
    dialoguePending: Map<string, Map<string, DialogueQueueInput>>
    readonly dialogueDrainTimers: Map<string, NodeJS.Timeout>
    closing(): boolean
    traceRouter(kind: string, detail: Record<string, unknown>): void
    syncDialogueQueueConfig(): void
    roleScope(trigger: Trigger): string
    attachTargetFor(trigger: Trigger): string | undefined
    recordRoleHistory(logicalSessionId: string, entry: RoleHistoryEntry): void
    sessionGeneration(logicalSessionId: string): number
    bumpRoleGeneration(logicalSessionId: string, reason: string): number
    touchRoleActivity(logicalSessionId: string): void
    hasUnresolvedHandback(disposition: TriggerDisposition): boolean
    schedule(key: string, work: () => Promise<void>): void
    brainTurn(job: BrainJob): Promise<void>
    dialogueTurn(job: DialogueJob): Promise<void>
    enqueueBrainProgressNotice(job: BrainJob, summary: string | undefined, nextAction: string | undefined, fallback: boolean, fallbackTrace?: string): void
    enqueueResultDeliveryFallback(job: BrainJob, callback: BrainCallback, origin: Trigger): void
    handleApproval(trigger: Trigger, approval: { id: string; decision?: unknown }): void
    updateDispatchIntent(triggerId: string, state: DispatchIntentState, patch?: { detail?: string; dialogue?: DispatchIntentDialogue; clearDialogue?: boolean }): void
    markBrainDispatchDelivered(triggerIds: readonly string[]): void
    markDialogueDispatchDelivered(triggerIds: readonly string[]): void
    dialogueDispatchReachedOutbox(triggerId: string): boolean
    pendingTriggerRecords(logicalSessionId: string): PendingTriggerRecord[]
    isSettledDecision(triggerId: string): boolean
    pruneSettledPendingTriggers(logicalSessionId: string): PendingTriggerRecord[]
    persistPendingTrigger(logicalSessionId: string, trigger: Trigger): void
    removePendingTrigger(logicalSessionId: string, triggerId: string): void
    resetExhaustedPendingTriggers(logicalSessionId: string): void
    makeBrainJob(trigger: Trigger, logicalSessionId: string): BrainJob
    batchBrainJob(base: BrainJob, ids: readonly string[]): BrainJob | undefined
    recoverPendingBrain(): void
    schedulePendingRetry(logicalSessionId: string, retryAt: number): void
    enqueuePendingBrain(logicalSessionId: string, retryingTriggerId?: string): void
    retryPendingBrainJob(job: BrainJob, error: unknown): Promise<void>
    queueRetryId(kind: QueueRetryKind, payloadId: string): string
    clearQueueRetry(kind: QueueRetryKind, payloadId: string): void
    clearQueueRetryTimer(id: string): void
    scheduleQueueRetry(id: string, retryAtMs: number): void
    deferQueueRetry(input: {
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
    }, retrying: boolean): 'retry' | 'dead_letter'
    deadLetterQueueRetry(record: QueueRetryRecord, reason: string): void
    expireDialogueDispatch(record: QueueRetryRecord): void
    dialogueChatExpired(record: QueueRetryRecord): boolean
    processQueueRetry(id: string): void
    recoverQueueRetries(): void
    recoverDispatchIntents(): void
    enqueueBrain(trigger: Trigger, freshMessage?: boolean): void
    enqueueBrainCallback(callback: BrainCallback, origin: Trigger,
        options?: { wake?: { key: Key<unknown>; value: unknown }; retryRecordId?: string; trace?: Record<string, unknown>; refusedTrace?: string }): boolean
    startBrainCallbackJob(callback: BrainCallback, origin: Trigger, logical: string, trace: Record<string, unknown>): void
    enqueueDialogue(trigger: Trigger, clarification: boolean, handoff?: DialogueHandoff, bypass?: boolean, retryRecordId?: string): boolean
    drainDialogueQueue(logical: string): Promise<void>
    armDialogueDrain(logical: string, readyAt: number): void
    scheduleImmediateDialogueJob(job: DialogueJob): void
    enqueueImmediateDialogueJob(job: DialogueJob,
        options?: { kind?: QueueRetryKind; retryRecordId?: string; refusedTrace?: string }): boolean
    buildDialogueChatJob(logical: string, itemIds: readonly string[]): DialogueJob | undefined
    recordDialogueBatchReceipt(logical: string, inputs: readonly DialogueQueueInput[], receiptId: string): void
    runDialogueChatJob(job: DialogueJob): Promise<void>
}

export class RoleScheduler {
    constructor(private readonly host: RoleSchedulerHost) {}
    pendingTriggerRecords(logicalSessionId: string): PendingTriggerRecord[] {
        const records = this.host.store.get(KV.router.pendingTriggers(logicalSessionId))
        return Array.isArray(records) ? records.filter(record => record !== null && typeof record === 'object'
            && typeof record.triggerId === 'string' && typeof record.at === 'string' && Number.isSafeInteger(record.attempts)) : []
    }

    /**
     * Whether a stored Decision already settled the trigger: an explicit `requeue` and an unresolved worker `handback`
     * keep it open, while the decision paths that never write `decisionId` are removed synchronously by
     * `removePendingTrigger` and so keep their existing handling.
     */
    isSettledDecision(triggerId: string): boolean {
        const disposition = this.host.store.triggers.disposition(triggerId)
        if (disposition?.decisionId === undefined || disposition.requeued === true) return false
        return !this.host.hasUnresolvedHandback(disposition)
    }

    /** Drop stale pending records for already-settled triggers; delete the key once nothing remains. */
    pruneSettledPendingTriggers(logicalSessionId: string): PendingTriggerRecord[] {
        const records = this.host.pendingTriggerRecords(logicalSessionId)
        const kept = records.filter(record => !this.host.isSettledDecision(record.triggerId))
        if (kept.length === records.length) return records
        if (kept.length === 0) this.host.store.delete(KV.router.pendingTriggers(logicalSessionId))
        else this.host.store.set(KV.router.pendingTriggers(logicalSessionId), kept)
        return kept
    }

    persistPendingTrigger(logicalSessionId: string, trigger: Trigger): void {
        const records = this.host.pruneSettledPendingTriggers(logicalSessionId)
        if (this.host.isSettledDecision(trigger.id)) return
        const existing = records.find(record => record.triggerId === trigger.id)
        if (existing !== undefined) return
        this.host.store.set(KV.router.pendingTriggers(logicalSessionId), [...records, {
            triggerId: trigger.id, at: trigger.at, attempts: 0,
        }])
    }

    removePendingTrigger(logicalSessionId: string, triggerId: string): void {
        const records = this.host.pendingTriggerRecords(logicalSessionId).filter(record => record.triggerId !== triggerId)
        if (records.length === 0) this.host.store.delete(KV.router.pendingTriggers(logicalSessionId))
        else this.host.store.set(KV.router.pendingTriggers(logicalSessionId), records)
    }

    resetExhaustedPendingTriggers(logicalSessionId: string): void {
        const records = this.host.pendingTriggerRecords(logicalSessionId)
        if (!records.some(record => record.attempts > BRAIN_PENDING_MAX_RETRIES)) return
        this.host.store.set(KV.router.pendingTriggers(logicalSessionId), records.map(record => record.attempts > BRAIN_PENDING_MAX_RETRIES
            ? { triggerId: record.triggerId, at: record.at, attempts: 0 } : record))
    }

    makeBrainJob(trigger: Trigger, logicalSessionId: string): BrainJob {
        const attachTarget = this.host.attachTargetFor(trigger)
        const controlTarget = typeof trigger.meta?.controlTarget === 'string' ? trigger.meta.controlTarget : undefined
        return {
            trigger, triggers: Object.freeze([trigger]), scope: this.host.roleScope(trigger), logicalSessionId,
            decided: false, terminal: false, decisionResults: new Map(), generation: this.host.sessionGeneration(logicalSessionId),
            control: trigger.meta?.control === true,
            ...(controlTarget === undefined ? {} : { controlTarget }),
            ...(attachTarget === undefined ? {} : { attachTarget }),
        }
    }

    batchBrainJob(base: BrainJob, ids: readonly string[]): BrainJob | undefined {
        if (base.callback !== undefined) return base
        const unique = [...new Set(ids)]
        const triggers = unique.map(id => this.host.store.triggers.get(id)).filter((item): item is Trigger => item !== undefined)
        if (triggers.length === 0) return undefined
        const attachTargets = new Map<string, string>()
        const controlTargets = new Map<string, string>()
        for (const trigger of triggers) {
            const attach = this.host.attachTargetFor(trigger)
            const control = trigger.meta?.controlTarget
            if (attach !== undefined) attachTargets.set(trigger.id, attach)
            if (typeof control === 'string') controlTargets.set(trigger.id, control)
        }
        return {
            ...base, trigger: triggers[0]!, triggers: Object.freeze(triggers), decided: false,
            decisionResults: new Map(), generation: this.host.sessionGeneration(base.logicalSessionId),
            control: triggers.some(trigger => trigger.meta?.control === true),
            ...(controlTargets.size === 0 ? {} : { controlTargets }),
            ...(attachTargets.size === 0 ? {} : { attachTargets }),
        }
    }

    /** Re-enqueue every durable unresolved Brain trigger before background passes start (restart recovery). */
    recoverPendingBrain(): void {
        for (const key of this.host.store.keys(KV.router.pendingTriggers.prefix)) {
            const logicalSessionId = key.slice(KV.router.pendingTriggers.prefix.length)
            if (logicalSessionId === '') continue
            try {
                this.host.pruneSettledPendingTriggers(logicalSessionId)
                this.host.enqueuePendingBrain(logicalSessionId)
            } catch (error) {
                this.host.traceRouter('brain-pending-recovery-failed', { logicalSessionId, error: taskErrorCode(error) })
            }
        }
    }

    schedulePendingRetry(logicalSessionId: string, retryAt: number): void {
        const previous = this.host.pendingRetryTimers.get(logicalSessionId)
        if (previous !== undefined) clearTimeout(previous)
        const timer = setTimeout(() => {
            this.host.pendingRetryTimers.delete(logicalSessionId)
            if (!this.host.closing()) this.host.enqueuePendingBrain(logicalSessionId)
        }, Math.max(0, retryAt - Date.now()))
        timer.unref?.()
        this.host.pendingRetryTimers.set(logicalSessionId, timer)
    }

    enqueuePendingBrain(logicalSessionId: string, retryingTriggerId?: string): void {
        if (this.host.closing()) return
        const records = this.host.pruneSettledPendingTriggers(logicalSessionId)
        const now = Date.now()
        const future = records.map(record => Date.parse(record.nextRetryAt ?? '')).filter(time => Number.isFinite(time) && time > now)
        if (future.length > 0) this.host.schedulePendingRetry(logicalSessionId, Math.min(...future))
        const due = records.filter(record => record.attempts <= BRAIN_PENDING_MAX_RETRIES
            && (record.nextRetryAt === undefined || Date.parse(record.nextRetryAt) <= now))
        let base: BrainJob | undefined
        for (const record of due) {
            if (this.host.queuedBrainTriggers.has(record.triggerId)) continue
            const trigger = this.host.store.triggers.get(record.triggerId)
            if (trigger === undefined || trigger.channel === undefined) continue
            // #101 D1: user triggers are queued on the trigger lane; callbacks are consumed from a separate lane.
            const queued = this.host.immediateQueues.enqueue('brain', logicalSessionId, { id: trigger.id, at: Date.parse(record.at) || Date.now() }, BRAIN_TRIGGER_LANE)
            if (!queued.accepted) {
                this.host.traceRouter('brain-queue-refused', { logical: logicalSessionId, triggerId: trigger.id, code: queued.code ?? 'unknown' })
                const deferred = this.host.deferQueueRetry({
                    kind: 'brain-trigger', role: 'brain', logicalSessionId, lane: BRAIN_TRIGGER_LANE, payloadId: trigger.id,
                    payload: { triggerId: trigger.id }, maxAttempts: QUEUE_RETRY_MAX_ATTEMPTS, createdAtMs: Date.now(),
                }, retryingTriggerId === trigger.id)
                if (deferred === 'dead_letter') {
                    // D2 (#104): a permanently refused Brain trigger is removed from the pending ledger so a restart
                    // cannot revive it; the durable dead letter is the auditable stop.
                    this.host.removePendingTrigger(logicalSessionId, trigger.id)
                    this.host.updateDispatchIntent(trigger.id, 'dead_letter', { detail: 'BRAIN_QUEUE_RETRY_EXHAUSTED' })
                    this.host.traceRouter('brain-queue-dead-letter', { logical: logicalSessionId, triggerId: trigger.id })
                } else {
                    this.host.updateDispatchIntent(trigger.id, 'queued')
                }
                continue
            }
            this.host.clearQueueRetry('brain-trigger', trigger.id)
            this.host.updateDispatchIntent(trigger.id, 'queued')
            this.host.queuedBrainTriggers.add(trigger.id)
            base ??= this.host.makeBrainJob(trigger, logicalSessionId)
            this.host.roleScopes.set(logicalSessionId, base.scope)
        }
        if (base === undefined) return
        this.host.traceRouter('brain-enqueued', { logical: logicalSessionId, triggerIds: due.map(record => record.triggerId) })
        this.host.schedule(`brain:${logicalSessionId}`, async () => {
            const batch = this.host.immediateQueues.next('brain', logicalSessionId, BRAIN_TRIGGER_LANE)
            if (batch === undefined) return
            const job = this.host.batchBrainJob(base!, batch.items.map(item => item.id))
            let decided = false
            try {
                if (job !== undefined) { await this.host.brainTurn(job); decided = true }
            } catch (error) {
                if (job !== undefined) await this.host.retryPendingBrainJob(job, error)
                this.host.ctx.logger.warn('dsh-superagent: Brain batch failed for %s: %s', logicalSessionId, String(error))
            } finally {
                this.host.immediateQueues.complete('brain', logicalSessionId, batch.batchId, BRAIN_TRIGGER_LANE)
                // #101 D1: keep each trigger reserved while it runs and release it only after its turn completed or was
                // released for retry; releasing at dequeue let a rescan enqueue the same trigger a second time.
                for (const item of batch.items) this.host.queuedBrainTriggers.delete(item.id)
            }
            if (decided && job !== undefined) this.host.markBrainDispatchDelivered(job.triggers.map(trigger => trigger.id))
        })
    }

    async retryPendingBrainJob(job: BrainJob, error: unknown): Promise<void> {
        const unresolved = job.triggers.filter(trigger => !job.decisionResults.has(trigger.id))
        if (unresolved.length === 0) return
        this.host.bumpRoleGeneration(job.logicalSessionId, 'brain decision failed; discard stale transcript')
        const at = Date.now()
        const records = this.host.pendingTriggerRecords(job.logicalSessionId)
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
        this.host.store.set(KV.router.pendingTriggers(job.logicalSessionId), updated)
        this.host.touchRoleActivity(job.logicalSessionId)
        if (Number.isFinite(nextRetryAt)) this.host.schedulePendingRetry(job.logicalSessionId, nextRetryAt)
    }

    queueRetryId(kind: QueueRetryKind, payloadId: string): string {
        return `${kind}:${payloadId}`
    }

    clearQueueRetry(kind: QueueRetryKind, payloadId: string): void {
        const id = this.host.queueRetryId(kind, payloadId)
        this.host.clearQueueRetryTimer(id)
        if (this.host.store.get(KV.router.retryQueue(id)) !== undefined) this.host.store.delete(KV.router.retryQueue(id))
    }

    clearQueueRetryTimer(id: string): void {
        const timer = this.host.queueRetryTimers?.get(id)
        if (timer !== undefined) { clearTimeout(timer); this.host.queueRetryTimers?.delete(id) }
    }

    scheduleQueueRetry(id: string, retryAtMs: number): void {
        this.host.clearQueueRetryTimer(id)
        const timer = setTimeout(() => {
            this.host.queueRetryTimers.delete(id)
            if (!this.host.closing()) this.host.processQueueRetry(id)
        }, Math.max(0, retryAtMs - Date.now()))
        timer.unref?.()
        this.host.queueRetryTimers?.set(id, timer)
    }

    /**
     * D2 (#104): persist one queue-refused dispatch and schedule bounded exponential backoff. Re-deferring an already
     * stored record without `retrying` is idempotent (a duplicate event never burns an attempt); a retry attempt that
     * is refused again increments the attempt and eventually becomes a durable dead letter with a router trace.
     */
    deferQueueRetry(input: {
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
        const id = this.host.queueRetryId(input.kind, input.payloadId)
        const now = Date.now()
        const existing = this.host.store.get(KV.router.retryQueue(id))
        const maxAttempts = existing?.maxAttempts ?? input.maxAttempts ?? QUEUE_RETRY_MAX_ATTEMPTS
        const attempts = existing === undefined ? 1 : retrying ? existing.attempts + 1 : existing.attempts
        if (attempts > maxAttempts) {
            const dead: DeadLetterRecord = {
                schema_version: 1, id, kind: input.kind, payloadId: input.payloadId,
                logicalSessionId: input.logicalSessionId, attempts, reason: 'QUEUE_RETRY_EXHAUSTED',
                ...(existing?.payload === undefined && input.payload === undefined ? {} : { payload: existing?.payload ?? input.payload }),
                at: new Date(now).toISOString(),
            }
            this.host.clearQueueRetryTimer(id)
            this.host.store.delete(KV.router.retryQueue(id))
            this.host.store.set(KV.router.deadLetter(id), dead)
            this.host.traceRouter('queue-dead-letter', {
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
        this.host.store.set(KV.router.retryQueue(id), record)
        this.host.scheduleQueueRetry(id, nextRetryAtMs)
        this.host.traceRouter('queue-retry-scheduled', {
            retryId: id, queueKind: input.kind, role: input.role, payloadId: input.payloadId,
            logicalSessionId: input.logicalSessionId, attempts, maxAttempts, nextRetryAtMs,
        })
        return 'retry'
    }

    deadLetterQueueRetry(record: QueueRetryRecord, reason: string): void {
        this.host.clearQueueRetryTimer(record.id)
        this.host.store.delete(KV.router.retryQueue(record.id))
        const dead: DeadLetterRecord = {
            schema_version: 1, id: record.id, kind: record.kind, payloadId: record.payloadId,
            logicalSessionId: record.logicalSessionId, attempts: record.attempts, reason,
            ...(record.payload === undefined ? {} : { payload: record.payload }),
            at: new Date().toISOString(),
        }
        this.host.store.set(KV.router.deadLetter(record.id), dead)
        this.host.traceRouter('queue-dead-letter', {
            retryId: record.id, queueKind: record.kind, payloadId: record.payloadId,
            logicalSessionId: record.logicalSessionId, attempts: record.attempts, reason,
        })
    }

    expireDialogueDispatch(record: QueueRetryRecord): void {
        this.host.clearQueueRetry('dialogue-chat', record.payloadId)
        this.host.updateDispatchIntent(record.payloadId, 'expired', { detail: 'DIALOGUE_DISPATCH_WINDOW_EXPIRED' })
        this.host.traceRouter('dialogue-dispatch-expired', {
            triggerId: record.payloadId, logicalSessionId: record.logicalSessionId,
            ageMs: Date.now() - record.createdAtMs, windowMs: DIALOGUE_DISPATCH_WINDOW_MS,
        })
    }

    /** D2 (#117): every ordinary Dialogue chat (Router chat or Brain→Dialogue handoff) expires five minutes after receipt. */
    dialogueChatExpired(record: QueueRetryRecord): boolean {
        const expiresAtMs = record.expiresAtMs ?? record.createdAtMs + DIALOGUE_DISPATCH_WINDOW_MS
        return Date.now() >= expiresAtMs
    }

    processQueueRetry(id: string): void {
        const record = this.host.store.get(KV.router.retryQueue(id))
        if (record === undefined) return
        if (record.kind === 'dialogue-chat') {
            if (this.host.dialogueDispatchReachedOutbox(record.payloadId)) {
                this.host.clearQueueRetry('dialogue-chat', record.payloadId)
                this.host.markDialogueDispatchDelivered([record.payloadId])
                return
            }
            if (this.host.dialogueChatExpired(record)) {
                this.host.expireDialogueDispatch(record)
                return
            }
        }
        try {
            if (record.kind === 'brain-trigger') {
                if (this.host.isSettledDecision(record.payloadId)) {
                    this.host.clearQueueRetry('brain-trigger', record.payloadId)
                    this.host.updateDispatchIntent(record.payloadId, 'delivered')
                    return
                }
                this.host.enqueuePendingBrain(record.logicalSessionId, record.payloadId)
                return
            }
            if (record.kind === 'brain-callback') {
                const payload = record.payload ?? {}
                const callback = payload.callback as unknown as BrainCallback | undefined
                const originTriggerId = typeof payload.originTriggerId === 'string' ? payload.originTriggerId : ''
                const origin = originTriggerId === '' ? undefined : this.host.store.triggers.get(originTriggerId)
                if (callback === undefined || origin === undefined) {
                    this.host.deadLetterQueueRetry(record, 'BRAIN_CALLBACK_PAYLOAD_MISSING')
                    return
                }
                const wake = payload.wake as { key: Key<unknown>; value: unknown } | undefined
                this.host.enqueueBrainCallback(callback, origin, {
                    retryRecordId: record.id,
                    ...(wake === undefined ? {} : { wake }),
                    ...(callback.resultDeliveryText === undefined
                        ? callback.gatedFile === true ? { trace: { gated: true } } : {}
                        : { trace: { result: true } }),
                })
                return
            }
            if (record.kind === 'dialogue-chat') {
                const trigger = this.host.store.triggers.get(record.payloadId)
                if (trigger === undefined) {
                    this.host.deadLetterQueueRetry(record, 'TRIGGER_MISSING')
                    this.host.updateDispatchIntent(record.payloadId, 'dead_letter', { detail: 'DIALOGUE_TRIGGER_MISSING' })
                    return
                }
                const payload = record.payload ?? {}
                const handoff = payload.handoff as unknown as DialogueHandoff | undefined
                this.host.enqueueDialogue(trigger, payload.clarification === true, handoff, payload.bypass === true, record.id)
                return
            }
            if (record.kind === 'dialogue-notice') {
                const job = (record.payload ?? {}).job as unknown as DialogueJob | undefined
                if (job === undefined) {
                    this.host.deadLetterQueueRetry(record, 'DIALOGUE_NOTICE_PAYLOAD_MISSING')
                    return
                }
                this.host.enqueueImmediateDialogueJob(job, { kind: 'dialogue-notice', retryRecordId: record.id })
            }
        } catch (error) {
            this.host.traceRouter('queue-retry-failed', {
                retryId: record.id, queueKind: record.kind, payloadId: record.payloadId, error: taskErrorCode(error),
            })
            const deferred = this.host.deferQueueRetry({
                kind: record.kind, role: record.role, logicalSessionId: record.logicalSessionId,
                ...(record.lane === undefined ? {} : { lane: record.lane }), payloadId: record.payloadId,
                ...(record.payload === undefined ? {} : { payload: record.payload }),
                maxAttempts: record.maxAttempts, createdAtMs: record.createdAtMs,
                ...(record.expiresAtMs === undefined ? {} : { expiresAtMs: record.expiresAtMs }),
                lastError: taskErrorCode(error),
            }, true)
            if (deferred === 'dead_letter' && record.kind === 'brain-trigger') {
                this.host.removePendingTrigger(record.logicalSessionId, record.payloadId)
                this.host.updateDispatchIntent(record.payloadId, 'dead_letter', { detail: 'BRAIN_QUEUE_RETRY_EXHAUSTED' })
            }
        }
    }

    /** D2 (#104): re-arm every durable queue retry at startup (and expire an already-overdue Dialogue chat). */
    recoverQueueRetries(): void {
        for (const key of this.host.store.keys(KV.router.retryQueue.prefix)) {
            const id = key.slice(KV.router.retryQueue.prefix.length)
            if (id === '') continue
            try {
                const record = this.host.store.get(KV.router.retryQueue(id))
                if (record === undefined) continue
                if (record.kind === 'dialogue-chat') {
                    if (this.host.dialogueDispatchReachedOutbox(record.payloadId)) {
                        this.host.clearQueueRetry('dialogue-chat', record.payloadId)
                        this.host.markDialogueDispatchDelivered([record.payloadId])
                        continue
                    }
                    if (this.host.dialogueChatExpired(record)) {
                        this.host.expireDialogueDispatch(record)
                        continue
                    }
                }
                this.host.scheduleQueueRetry(id, record.nextRetryAtMs)
            } catch (error) {
                this.host.traceRouter('queue-retry-recovery-failed', { retryId: id, error: taskErrorCode(error) })
            }
        }
    }

    /** D2 (#102): re-drive received-but-unfinished dispatch intents after a restart without re-ingesting the event. */
    recoverDispatchIntents(): void {
        for (const key of this.host.store.keys(KV.router.dispatchIntent.prefix)) {
            try {
                const intent = this.host.store.get(KV.router.dispatchIntent(key.slice(KV.router.dispatchIntent.prefix.length)))
                if (intent === undefined || typeof intent.triggerId !== 'string') continue
                if (intent.state === 'delivered' || intent.state === 'expired' || intent.state === 'dead_letter') continue
                const trigger = this.host.store.triggers.get(intent.triggerId)
                if (trigger === undefined) {
                    this.host.updateDispatchIntent(intent.triggerId, 'dead_letter', { detail: 'DISPATCH_TRIGGER_MISSING' })
                    this.host.traceRouter('dispatch-intent-dead-letter', { triggerId: intent.triggerId, reason: 'TRIGGER_MISSING' })
                    continue
                }
                // A precise approval reference is a product action, not a chat turn. A crash between the committed receive
                // and afterReceive must consume/revoke the approval on recovery too, not silently mark it delivered.
                const approval = trigger.meta?.approval
                if (approval !== null && typeof approval === 'object' && typeof (approval as { id?: unknown }).id === 'string') {
                    this.host.handleApproval(trigger, approval as { id: string; decision?: unknown })
                    this.host.updateDispatchIntent(trigger.id, 'delivered')
                    continue
                }
                const dialogue = intent.dialogue
                if (dialogue !== undefined) {
                    if (this.host.dialogueDispatchReachedOutbox(intent.triggerId)) {
                        this.host.markDialogueDispatchDelivered([intent.triggerId])
                        continue
                    }
                    if (Date.now() - intent.createdAtMs >= DIALOGUE_DISPATCH_WINDOW_MS) {
                        this.host.clearQueueRetry('dialogue-chat', intent.triggerId)
                        this.host.updateDispatchIntent(intent.triggerId, 'expired', { detail: 'DIALOGUE_DISPATCH_WINDOW_EXPIRED' })
                        this.host.traceRouter('dialogue-dispatch-expired', {
                            triggerId: intent.triggerId, logicalSessionId: dialogue.logicalSessionId,
                            ageMs: Date.now() - intent.createdAtMs, windowMs: DIALOGUE_DISPATCH_WINDOW_MS,
                        })
                        continue
                    }
                    const handoff = dialogue.handoff as unknown as DialogueHandoff | undefined
                    if (!this.host.enqueueDialogue(trigger, dialogue.clarification, handoff, dialogue.bypass) && dialogue.bypass) {
                        this.host.enqueueBrain(trigger)
                    }
                    continue
                }
                if (intent.role === 'dialogue') {
                    if (this.host.dialogueDispatchReachedOutbox(intent.triggerId)) {
                        this.host.markDialogueDispatchDelivered([intent.triggerId])
                        continue
                    }
                    if (Date.now() - intent.createdAtMs >= DIALOGUE_DISPATCH_WINDOW_MS) {
                        this.host.clearQueueRetry('dialogue-chat', intent.triggerId)
                        this.host.updateDispatchIntent(intent.triggerId, 'expired', { detail: 'DIALOGUE_DISPATCH_WINDOW_EXPIRED' })
                        this.host.traceRouter('dialogue-dispatch-expired', {
                            triggerId: intent.triggerId, logicalSessionId: intent.logicalSessionId,
                            ageMs: Date.now() - intent.createdAtMs, windowMs: DIALOGUE_DISPATCH_WINDOW_MS,
                        })
                        continue
                    }
                    this.host.enqueueDialogue(trigger, intent.needsClarification)
                    continue
                }
                if (intent.role === 'brain') {
                    if (this.host.isSettledDecision(intent.triggerId)) {
                        this.host.clearQueueRetry('brain-trigger', intent.triggerId)
                        this.host.updateDispatchIntent(intent.triggerId, 'delivered')
                        continue
                    }
                    // recoverPendingBrain() runs first and may already have queued this trigger; do not enqueue it twice.
                    if (this.host.queuedBrainTriggers.has(intent.triggerId)) continue
                    this.host.enqueueBrain(trigger)
                    continue
                }
                this.host.updateDispatchIntent(intent.triggerId, 'delivered')
            } catch (error) {
                this.host.traceRouter('dispatch-intent-recovery-failed', { key, error: taskErrorCode(error) })
            }
        }
    }

    /** Persist and schedule all currently due undecided triggers for one Brain conversation. */
    enqueueBrain(trigger: Trigger, freshMessage = false): void {
        const channel = trigger.channel
        if (channel === undefined) return
        const audience: 'group' | 'private' = channel.address.kind === 'private' ? 'private' : 'group'
        const logical = `brain:${audience}:${channel.thread}`
        if (freshMessage) this.host.resetExhaustedPendingTriggers(logical)
        this.host.persistPendingTrigger(logical, trigger)
        // D2 (#102): the durable pending trigger is the recoverable task registration; a Jev fallback clears any
        // previous Dialogue handoff marker so the Brain turn owns the final delivery state.
        this.host.updateDispatchIntent(trigger.id, 'queued', { clearDialogue: true })
        this.host.recordRoleHistory(logical, { id: trigger.id, at: trigger.at, kind: 'user', text: trigger.text })
        if (audience === 'private') this.host.privateThreadOwners.set(channel.thread, trigger.actor.id)
        const scope = this.host.roleScope(trigger)
        this.host.roleScopes.set(logical, scope)
        this.host.traceRouter('brain-enqueued', { logical, triggerId: trigger.id })
        this.host.enqueuePendingBrain(logical)
    }

    /**
     * D2 (#104): register one Worker-callback Brain turn on its own lane. A full lane writes a durable retry record
     * instead of dropping the callback; the optional wake key is only written once that registration succeeds.
     */
    enqueueBrainCallback(callback: BrainCallback, origin: Trigger,
        options: { wake?: { key: Key<unknown>; value: unknown }; retryRecordId?: string; trace?: Record<string, unknown>; refusedTrace?: string } = {}): boolean {
        const audience: 'group' | 'private' = callback.channel.address.kind === 'private' ? 'private' : 'group'
        const logical = `brain:${audience}:${callback.channel.thread}`
        const queued = this.host.immediateQueues.enqueue('brain', logical, { id: callback.eventId, at: Date.now() }, BRAIN_CALLBACK_LANE)
        if (!queued.accepted) {
            this.host.traceRouter(options.refusedTrace ?? 'brain-callback-queue-refused', { logical, eventId: callback.eventId, code: queued.code ?? 'unknown' })
            const deferred = this.host.deferQueueRetry({
                kind: 'brain-callback', role: 'brain', logicalSessionId: logical, lane: BRAIN_CALLBACK_LANE,
                payloadId: callback.eventId,
                payload: { callback, originTriggerId: origin.id, ...(options.wake === undefined ? {} : { wake: options.wake }) },
                maxAttempts: QUEUE_RETRY_MAX_ATTEMPTS, createdAtMs: Date.now(),
            }, options.retryRecordId !== undefined)
            if (deferred === 'retry') {
                this.host.traceRouter('brain-callback-queue-deferred', { logical, eventId: callback.eventId, ticketId: callback.ticketId })
                if (options.wake !== undefined) this.host.store.set(options.wake.key, options.wake.value)
                return true
            }
            return false
        }
        this.host.clearQueueRetry('brain-callback', callback.eventId)
        this.host.startBrainCallbackJob(callback, origin, logical, options.trace ?? {})
        if (options.wake !== undefined) this.host.store.set(options.wake.key, options.wake.value)
        return true
    }

    startBrainCallbackJob(callback: BrainCallback, origin: Trigger, logical: string, trace: Record<string, unknown>): void {
        const job: BrainJob = {
            trigger: origin, triggers: Object.freeze([origin]), scope: this.host.roleScope({ ...origin, channel: callback.channel }), logicalSessionId: logical,
            decided: false, terminal: false, decisionResults: new Map(), generation: this.host.sessionGeneration(logical), control: false, callback,
        }
        this.host.roleScopes.set(logical, job.scope)
        this.host.traceRouter('brain-callback-enqueued', { logical, eventId: callback.eventId, ticketId: callback.ticketId, ...trace })
        this.host.schedule(`brain:${logical}`, async () => {
            const batch = this.host.immediateQueues.next('brain', logical, BRAIN_CALLBACK_LANE)
            try {
                await this.host.brainTurn(job)
            } catch (error) {
                // #47 D6 / #48 D7: a callback turn that throws still falls back once. A result_delivery callback keeps its
                // faithful result text; every other callback gets the fixed de-identified fallback notice.
                if (job.callback?.consumed !== true) {
                    if (callback.resultDeliveryText !== undefined) this.host.enqueueResultDeliveryFallback(job, callback, origin)
                    else this.host.enqueueBrainProgressNotice(job, undefined, undefined, true, 'brain-callback-fallback')
                }
                throw error
            } finally {
                if (batch !== undefined) this.host.immediateQueues.complete('brain', logical, batch.batchId, BRAIN_CALLBACK_LANE)
            }
        })
    }

    /**
     * Schedules the Dialogue's natural-expression turn for a chat message the Router admitted.
     * D6: ordinary chat is queued with the configured sliding debounce; one drain timer per logical session wakes the
     * serial tail at `nextReadyAt`. A queue double without a readiness clock (isolated legacy hosts) is treated as
     * immediately ready, keeping the pre-debounce behavior.
     */
    enqueueDialogue(trigger: Trigger, clarification: boolean, handoff?: DialogueHandoff, bypass = false, retryRecordId?: string): boolean {
        const channel = trigger.channel
        if (channel === undefined) return false
        const audience: 'group' | 'private' = isPrivateChannel(channel) ? 'private' : 'group'
        const logical = `dialogue:${audience}:${channel.thread}`
        const existingIntent = this.host.store.get(KV.router.dispatchIntent(trigger.id))
        const dialoguePatch: DispatchIntentDialogue = {
            logicalSessionId: logical, clarification, bypass,
            ...(handoff === undefined ? {} : { handoff: handoff as unknown as Record<string, unknown> }),
        }
        const createdAtMs = existingIntent?.createdAtMs ?? Date.now()
        // D2 (#117): ordinary Dialogue chat is always windowed by its receive time, including a Brain→Dialogue handoff
        // (Jev bypass, Brain ignore/workspace handoff) whose original intent action/role is still `brain`.
        const expiresAtMs = createdAtMs + DIALOGUE_DISPATCH_WINDOW_MS
        this.host.syncDialogueQueueConfig()
        const queued = this.host.roleQueues.enqueue('dialogue', logical, { id: trigger.id, at: Date.now() })
        if (!queued.accepted) {
            this.host.traceRouter('dialogue-queue-refused', { logical, triggerId: trigger.id, code: queued.code ?? 'unknown' })
            // A Jev bypass is only an optimization: a refused bypass falls back to one durable Brain dispatch instead of
            // keeping a second recoverable Dialogue copy that would answer the same message twice.
            if (bypass) return false
            if (Date.now() >= expiresAtMs) {
                this.host.clearQueueRetry('dialogue-chat', trigger.id)
                this.host.updateDispatchIntent(trigger.id, 'expired', { detail: 'DIALOGUE_DISPATCH_WINDOW_EXPIRED' })
                this.host.traceRouter('dialogue-dispatch-expired', {
                    triggerId: trigger.id, logical, ageMs: Date.now() - createdAtMs, windowMs: DIALOGUE_DISPATCH_WINDOW_MS,
                })
                return false
            }
            // D2 (#104): a refused Dialogue chat is durably retained and retried with bounded backoff instead of lost.
            const deferred = this.host.deferQueueRetry({
                kind: 'dialogue-chat', role: 'dialogue', logicalSessionId: logical, payloadId: trigger.id,
                payload: {
                    triggerId: trigger.id, clarification,
                    ...(handoff === undefined ? {} : { handoff: handoff as unknown as Record<string, unknown> }), bypass,
                },
                maxAttempts: QUEUE_RETRY_MAX_ATTEMPTS, createdAtMs,
                expiresAtMs,
            }, retryRecordId !== undefined)
            if (deferred === 'retry') {
                this.host.updateDispatchIntent(trigger.id, 'queued', { dialogue: dialoguePatch })
                this.host.traceRouter('dialogue-queue-deferred', { logical, triggerId: trigger.id })
                this.host.ctx.logger.warn('dsh-superagent: dialogue queue full for %s; deferred', logical)
                return true
            }
            this.host.updateDispatchIntent(trigger.id, 'dead_letter', { detail: 'DIALOGUE_QUEUE_RETRY_EXHAUSTED' })
            this.host.traceRouter('dialogue-queue-dead-letter', { logical, triggerId: trigger.id })
            return false
        }
        this.host.clearQueueRetry('dialogue-chat', trigger.id)
        this.host.updateDispatchIntent(trigger.id, 'queued', { dialogue: dialoguePatch })
        let outer = this.host.dialoguePending instanceof Map ? this.host.dialoguePending : undefined
        if (outer === undefined) { outer = new Map(); this.host.dialoguePending = outer }
        let pending = outer.get(logical)
        if (pending === undefined) { pending = new Map(); outer.set(logical, pending) }
        pending.set(trigger.id, { trigger, clarification, ...(handoff === undefined ? {} : { handoff }), bypass })
        if (audience === 'private') this.host.privateThreadOwners.set(channel.thread, trigger.actor.id)
        this.host.recordRoleHistory(logical, { id: trigger.id, at: trigger.at, kind: 'user', text: trigger.text })
        this.host.roleScopes.set(logical, this.host.roleScope(trigger))
        this.host.traceRouter('dialogue-enqueued', { logical, triggerId: trigger.id, debounced: true })
        this.host.schedule(`dialogue:${logical}`, () => this.host.drainDialogueQueue(logical))
        return true
    }

    /** One serial drain of the debounced Dialogue chat queue for `logical`. */
    async drainDialogueQueue(logical: string): Promise<void> {
        this.host.syncDialogueQueueConfig()
        const batch = this.host.roleQueues.next('dialogue', logical)
        if (batch === undefined) {
            const readiness = (this.host.roleQueues as { nextReadyAt?: (role: 'dialogue', sessionId: string) => number | undefined })
                .nextReadyAt?.('dialogue', logical)
            if (readiness !== undefined) { this.host.armDialogueDrain(logical, readiness); return }
            const pendingIds = [...(this.host.dialoguePending instanceof Map
                ? this.host.dialoguePending.get(logical)?.keys() ?? []
                : [])]
            if (pendingIds.length === 0) return
            const legacyJob = this.host.buildDialogueChatJob(logical, pendingIds)
            if (legacyJob === undefined) return
            await this.host.runDialogueChatJob(legacyJob)
            this.host.markDialogueDispatchDelivered(pendingIds)
            return
        }
        const job = this.host.buildDialogueChatJob(logical, batch.items.map(item => item.id))
        try {
            if (job !== undefined) {
                await this.host.runDialogueChatJob(job)
                this.host.markDialogueDispatchDelivered(batch.items.map(item => item.id))
            }
        } finally {
            // D6: complete the batch and re-arm the next readiness instant even when this turn throws; otherwise one bad
            // turn would silently strand every message queued behind it.
            this.host.roleQueues.complete('dialogue', logical, batch.batchId)
            const pendingCount = (this.host.roleQueues as { pending?: (role: 'dialogue', sessionId: string) => number })
                .pending?.('dialogue', logical) ?? 0
            if (pendingCount > 0) {
                const readiness = (this.host.roleQueues as { nextReadyAt?: (role: 'dialogue', sessionId: string) => number | undefined })
                    .nextReadyAt?.('dialogue', logical)
                if (readiness !== undefined) this.host.armDialogueDrain(logical, readiness)
            }
        }
    }

    /** D6: wake the serial tail at one debounce readiness instant; a newer instant supersedes the previous timer. */
    armDialogueDrain(logical: string, readyAt: number): void {
        const previous = this.host.dialogueDrainTimers.get(logical)
        if (previous !== undefined) clearTimeout(previous)
        const timer = setTimeout(() => {
            this.host.dialogueDrainTimers.delete(logical)
            this.host.schedule(`dialogue:${logical}`, () => this.host.drainDialogueQueue(logical))
        }, Math.max(0, readyAt - Date.now()))
        timer.unref?.()
        this.host.dialogueDrainTimers.set(logical, timer)
    }

    /** D2 (#104): run one queued immediate Dialogue job on its serial tail. */
    scheduleImmediateDialogueJob(job: DialogueJob): void {
        this.host.roleScopes.set(job.logicalSessionId, job.scope)
        this.host.schedule(`dialogue:${job.logicalSessionId}`, async () => {
            const batch = this.host.immediateQueues.next('dialogue', job.logicalSessionId)
            try { await this.host.dialogueTurn(job) } finally { if (batch !== undefined) this.host.immediateQueues.complete('dialogue', job.logicalSessionId, batch.batchId) }
        })
    }

    /**
     * D2 (#104): register one closed-schema Dialogue notice/result job on the immediate lane. A full lane persists the
     * whole job in the durable retry queue so a result or failure notice is never lost to queue pressure.
     */
    enqueueImmediateDialogueJob(job: DialogueJob,
        options: { kind?: QueueRetryKind; retryRecordId?: string; refusedTrace?: string } = {}): boolean {
        const queued = this.host.immediateQueues.enqueue('dialogue', job.logicalSessionId, { id: job.receiptId, at: Date.now() })
        if (!queued.accepted) {
            this.host.traceRouter(options.refusedTrace ?? 'dialogue-notice-queue-refused', {
                logical: job.logicalSessionId, receiptId: job.receiptId, code: queued.code ?? 'unknown',
            })
            const deferred = this.host.deferQueueRetry({
                kind: options.kind ?? 'dialogue-notice', role: 'dialogue', logicalSessionId: job.logicalSessionId,
                payloadId: job.receiptId, payload: { job }, maxAttempts: QUEUE_RETRY_MAX_ATTEMPTS, createdAtMs: Date.now(),
            }, options.retryRecordId !== undefined)
            if (deferred === 'retry') {
                this.host.traceRouter('dialogue-notice-queue-deferred', { logical: job.logicalSessionId, receiptId: job.receiptId })
                return true
            }
            return false
        }
        this.host.clearQueueRetry(options.kind ?? 'dialogue-notice', job.receiptId)
        this.host.scheduleImmediateDialogueJob(job)
        return true
    }

    /** Build the turn for one drained batch from the trusted inputs recorded at enqueue time (latest trigger first-class). */
    buildDialogueChatJob(logical: string, itemIds: readonly string[]): DialogueJob | undefined {
        const pending = this.host.dialoguePending instanceof Map ? this.host.dialoguePending.get(logical) : undefined
        if (pending === undefined) return undefined
        const inputs: DialogueQueueInput[] = []
        for (const id of itemIds) {
            const input = pending.get(id)
            if (input === undefined) continue
            pending.delete(id)
            inputs.push(input)
        }
        if (pending.size === 0) this.host.dialoguePending.delete(logical)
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
        this.host.recordDialogueBatchReceipt(logical, inputs, receiptId)
        return {
            trigger, logicalSessionId: logical, scope: this.host.roleScope(trigger), audience, generation: this.host.sessionGeneration(logical),
            prompt: `${instruction}${inputBlock}${handoffBlock}`,
            receiptId, kind: 'reply', captureInbound: inputs.some(input => input.trigger.human),
            ...(sourceEventId === undefined ? {} : { sourceEventId }),
            ...(inputs.some(input => input.bypass) ? { bypass: true } : {}),
        }
    }

    /** D2 (#117): persist the batch receipt id on every intent before the Outbox can enqueue the turn. */
    recordDialogueBatchReceipt(logical: string, inputs: readonly DialogueQueueInput[], receiptId: string): void {
        for (const input of inputs) {
            const triggerId = input.trigger.id
            const intent = this.host.store.get(KV.router.dispatchIntent(triggerId))
            if (intent === undefined) continue
            const dialogue = intent.dialogue ?? {
                logicalSessionId: logical, clarification: input.clarification, bypass: input.bypass,
                ...(input.handoff === undefined ? {} : { handoff: input.handoff as unknown as Record<string, unknown> }),
            }
            this.host.updateDispatchIntent(triggerId, intent.state, { dialogue: { ...dialogue, receiptId } })
        }
    }

    /** One drained chat turn; a Jev bypass that never reached the Outbox falls back to Brain exactly once. */
    async runDialogueChatJob(job: DialogueJob): Promise<void> {
        try {
            await this.host.dialogueTurn(job)
        } catch (error) {
            const reachedOutbox = this.host.store.receipts.get(job.receiptId) !== undefined
                || this.host.store.receipts.get(dialogueBubbleReceiptId(job.receiptId, 0)) !== undefined
            if (job.bypass === true && !reachedOutbox) {
                this.host.traceRouter('jev-bypass-dialogue-failed', { logicalSessionId: job.logicalSessionId, triggerId: job.trigger.id, error: String(error) })
                try { this.host.enqueueBrain(job.trigger) } catch (fallbackError) {
                    this.host.traceRouter('jev-bypass-dialogue-fallback-failed', { logicalSessionId: job.logicalSessionId, triggerId: job.trigger.id, error: String(fallbackError) })
                }
            }
            throw error
        }
    }
}
