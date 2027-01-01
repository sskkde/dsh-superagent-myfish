/**
 * D7 Step 2 (#110): inbound dispatch boundary. Owns the post-receive hook, the Jev shadow/bypass routing path and
 * the durable `dispatch_intent` state machine. Queue scheduling and delivery summaries stay in their own modules.
 */
import { randomUUID } from 'node:crypto'
import type { Trigger } from '../../core/index.ts'
import type { Decision } from '../../router/decide.ts'
import type { JevDeploymentConfig, JevMode } from '../../deployment.ts'
import { jevRequestFields, type JevAdapterOptions } from '../../router/jev-adapter.ts'
import type { JevAudit, JevSignalPort } from '../../router/jev-port.ts'
import type { JevPersistedAudit } from '../../router/jev-persisted-audit.ts'
import { KV, type DispatchIntentDialogue, type DispatchIntentRecord, type DispatchIntentState, type QueueRetryKind } from '../../kv.ts'
import type { Store } from '../store.ts'
import type { DialogueHandoff } from '../runtime.ts'
import { dialogueBubbleReceiptId } from './role-scheduler.ts'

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

/** Thin Runtime port: durable facts stay in Store/KV; Runtime keeps orchestration and cross-module callbacks. */
export interface InboundDispatcherHost {
    readonly store: Store
    readonly stopped: AbortController
    readonly ctx: { readonly logger: { warn(format: string, ...args: unknown[]): void } }
    readonly jevOptions?: JevAdapterOptions
    readonly jevAdapter?: JevSignalPort & { readonly auditTrail: () => readonly JevAudit[] }
    readonly jevDynamicEnabled: boolean
    jevRequestCount: number
    lastJevOutcome: string | null
    jevMode(): JevMode
    jevDynamicAvailable(): boolean
    jevAuditLog(): JevPersistedAudit
    effectiveJevConfig(): JevDeploymentConfig
    traceRouter(kind: string, detail: Record<string, unknown>): void
    handleApproval(trigger: Trigger, approval: { id: string; decision?: unknown }): void
    enqueueDialogue(trigger: Trigger, clarification: boolean, handoff?: DialogueHandoff, bypass?: boolean, retryRecordId?: string): boolean
    enqueueBrain(trigger: Trigger, freshMessage?: boolean): void
    clearQueueRetry(kind: QueueRetryKind, payloadId: string): void
    updateDispatchIntent(triggerId: string, state: DispatchIntentState, patch?: { detail?: string; dialogue?: DispatchIntentDialogue; clearDialogue?: boolean }): void
    jevChatBypassEligible(trigger: Trigger, decision: Decision): Promise<boolean>
    dispatchBrainWithJevBypass(trigger: Trigger, decision: Decision): void
}

export class InboundDispatcher {
    constructor(private readonly host: InboundDispatcherHost) {}
    /** QQ Router hook, called after the receive transaction committed: schedule the Brain or Dialogue turn. */
    afterReceive(trigger: Trigger, decision: Decision): void {
        this.host.traceRouter('route-decision', {
            triggerId: trigger.id, audience: trigger.channel?.address?.kind ?? 'group',
            addressed: trigger.addressed ?? null, action: decision.action, reason: decision.reason,
            ticketId: decision.ticketId, needsClarification: decision.needsClarification
        })
        try {
            // A precise approval reference is a product action, not a chat turn: consume/revoke it against the ledger and answer with a
            // fixed private status. The approval id must come from the owner's private message (checked by the Router parser).
            const approval = trigger.meta?.approval
            if (approval !== null && typeof approval === 'object' && typeof (approval as { id?: unknown }).id === 'string') {
                this.host.handleApproval(trigger, approval as { id: string; decision?: unknown })
                this.host.updateDispatchIntent(trigger.id, 'delivered')
                return
            }
            if (decision.action === 'dialogue') this.host.enqueueDialogue(trigger, decision.needsClarification)
            else if (decision.action === 'brain') {
                if (this.host.jevMode() === 'bypass') this.host.dispatchBrainWithJevBypass(trigger, decision)
                else this.host.enqueueBrain(trigger, true)
            } else this.host.updateDispatchIntent(trigger.id, 'delivered')
        } catch (error) {
            // The receive transaction has already committed: a dispatch failure here must stay explainable durably. The
            // channel's transaction catch used to swallow exactly this error after the commit — the R4 real run's invisible
            // route (route-decision traced, then no ticket, no outbox, no session, no failure anywhere). Never rethrow: the
            // receipt the bridge returns must stay 'accepted' and truthful about the committed receive.
            this.host.traceRouter('after-receive-failure', { triggerId: trigger.id, action: decision.action, error: String(error) })
            this.host.ctx.logger.warn('dsh-superagent: afterReceive dispatch failed: %s', String(error))
        }
    }

    /**
     * R4 §9/§11: the shadow observation path is unchanged for OFF/SHADOW routing; BYPASS classifies only at dispatch.
     * The adapter still enforces one attempt, deadline and closed response validation.
     */
    observeJev(input: { text: string; scope: string }): void {
        if (this.host.jevMode() !== 'shadow') return
        // #46 D3: the dynamic transport reads the merged config per call; when it is currently unavailable (missing key
        // env, invalid endpoint) the port is OFF (fail-closed) and no request is made.
        if (this.host.jevDynamicEnabled && this.host.jevDynamicAvailable() === false) return
        const adapter = this.host.jevAdapter
        if (adapter === undefined || !adapter.enabled) return
        const safe = jevSafeInput(input.text)
        if (safe.length === 0) return
        this.host.jevRequestCount++
        const fields = jevRequestFields(`jev-${randomUUID()}`, 'route', safe)
        void adapter.classify(fields, this.host.stopped.signal).then((outcome: { ok: boolean; code?: string; audit?: JevAudit }) => {
            this.host.lastJevOutcome = outcome.ok ? 'ok' : (outcome.code ?? 'JEV_UNKNOWN')
            // Every real request/result lands one bounded audit record; input, credentials and raw provider data stay out.
            if (outcome.audit !== undefined) this.host.jevAuditLog().record(outcome.audit)
        }).catch((error: unknown) => {
            this.host.lastJevOutcome = 'JEV_TRANSPORT_ERROR'
            void error
            this.host.jevAuditLog().record({
                request_id: fields.request_id, kind: fields.kind, question_revision: this.host.jevOptions?.questionRevision ?? 'jev-q-v1',
                input_sha256: fields.input_sha256, started_at: new Date().toISOString(), elapsed_ms: 0,
                outcome: 'JEV_TRANSPORT_ERROR', attempts: 1, shadow: true,
            })
        })
    }

    async jevChatBypassEligible(trigger: Trigger, decision: Decision): Promise<boolean> {
        if (this.host.jevMode() !== 'bypass' || decision.needsClarification === true || !jevBypassTriggerSafe(trigger)) return false
        if (this.host.jevDynamicEnabled && this.host.jevDynamicAvailable() === false) return false
        const adapter = this.host.jevAdapter
        const channel = trigger.channel
        if (adapter === undefined || !adapter.enabled || channel === undefined) return false
        // Conservatively close the shortcut for every live ticket on this exact conversation; this includes any pending
        // clarification state and prevents follow-up/task context from being misclassified as a fresh chat.
        const activeTicket = this.host.store.tickets.active().some(ticket => ticket.channels.some(item =>
            item.source === channel.source && item.thread === channel.thread
            && item.address.kind === channel.address.kind && item.address.conversation_id === channel.address.conversation_id))
        if (activeTicket) return false
        const safe = jevSafeInput(trigger.text)
        if (safe.length === 0) return false
        this.host.jevRequestCount++
        const fields = jevRequestFields(`jev-${randomUUID()}`, 'route', safe)
        const startedAt = Date.now()
        let outcome: Awaited<ReturnType<typeof adapter.classify>>
        try {
            outcome = await adapter.classify(fields, this.host.stopped.signal)
        } catch {
            this.host.lastJevOutcome = 'JEV_TRANSPORT_ERROR'
            this.host.jevAuditLog().record({
                request_id: fields.request_id, kind: fields.kind, question_revision: this.host.jevOptions?.questionRevision ?? 'jev-q-v1',
                input_sha256: fields.input_sha256, started_at: new Date(startedAt).toISOString(),
                elapsed_ms: Math.max(0, Date.now() - startedAt), outcome: 'JEV_TRANSPORT_ERROR', attempts: 1, shadow: false,
            })
            return false
        }
        this.host.lastJevOutcome = outcome.ok ? 'ok' : outcome.code
        if (outcome.audit !== undefined) this.host.jevAuditLog().record(outcome.audit)
        if (!outcome.ok || this.host.jevMode() !== 'bypass') return false
        if (outcome.response.signal.kind !== 'route' || outcome.response.signal.intent !== 'chat') return false
        const configuredMinimum = this.host.effectiveJevConfig().bypassMinConfidence
        const minimum = typeof configuredMinimum === 'number' && Number.isFinite(configuredMinimum)
            && configuredMinimum >= 0 && configuredMinimum <= 1 ? configuredMinimum : 0.85
        return typeof outcome.response.signal.confidence === 'number' && outcome.response.signal.confidence >= minimum
    }

    dispatchBrainWithJevBypass(trigger: Trigger, decision: Decision): void {
        let dispatched = false
        const dispatch = (bypass: boolean): void => {
            if (dispatched) return
            dispatched = true
            try {
                if (bypass) {
                    if (!this.host.enqueueDialogue(trigger, false, undefined, true)) this.host.enqueueBrain(trigger, true)
                } else this.host.enqueueBrain(trigger, true)
            } catch (error) {
                this.host.traceRouter('after-receive-failure', { triggerId: trigger.id, action: decision.action, error: String(error) })
                this.host.ctx.logger.warn('dsh-superagent: afterReceive dispatch failed: %s', String(error))
            }
        }
        void this.host.jevChatBypassEligible(trigger, decision).then(dispatch).catch((error: unknown) => {
            this.host.traceRouter('jev-bypass-fallback', { triggerId: trigger.id, code: 'JEV_TRANSPORT_ERROR' })
            void error
            dispatch(false)
        })
    }

    /** D2 (#102): advance one durable dispatch intent without ever downgrading a terminal state. */
    updateDispatchIntent(triggerId: string, state: DispatchIntentState,
        patch: { detail?: string; dialogue?: DispatchIntentDialogue; clearDialogue?: boolean } = {}): void {
        try {
            const key = KV.router.dispatchIntent(triggerId)
            const current = this.host.store.get(key)
            if (current === undefined) return
            if (current.state === 'delivered' || current.state === 'expired' || current.state === 'dead_letter') return
            const next: DispatchIntentRecord = {
                ...current, state, updatedAtMs: Date.now(),
                ...(patch.detail === undefined ? {} : { detail: patch.detail }),
            }
            if (patch.dialogue !== undefined) next.dialogue = patch.dialogue
            if (patch.clearDialogue === true) delete next.dialogue
            this.host.store.set(key, next)
        } catch { /* a dispatch-state write failure must never affect routing */ }
    }

    /** D2 (#102): a Brain trigger is delivered unless it is still handed off to Dialogue. */
    markBrainDispatchDelivered(triggerIds: readonly string[]): void {
        for (const triggerId of triggerIds) {
            const intent = this.host.store.get(KV.router.dispatchIntent(triggerId))
            if (intent === undefined) continue
            this.host.clearQueueRetry('brain-trigger', triggerId)
            if (intent.dialogue !== undefined) continue
            this.host.updateDispatchIntent(triggerId, 'delivered')
        }
    }

    /** D2 (#102): one complete Dialogue chat batch settles every trigger it consumed. */
    markDialogueDispatchDelivered(triggerIds: readonly string[]): void {
        for (const triggerId of triggerIds) {
            const intent = this.host.store.get(KV.router.dispatchIntent(triggerId))
            if (intent === undefined) continue
            this.host.clearQueueRetry('dialogue-chat', triggerId)
            this.host.updateDispatchIntent(triggerId, 'delivered', { clearDialogue: true })
        }
    }

    /** D2 (#102): a crash after the Outbox receipt exists must not replay an already-answered chat turn. */
    dialogueDispatchReachedOutbox(triggerId: string): boolean {
        const legacyReceiptId = `dialogue:${triggerId}`
        const recorded = this.host.store.get(KV.router.dispatchIntent(triggerId))?.dialogue?.receiptId
        // D2 (#117): a debounced batch writes its receipt id onto every consumed intent; only fall back to the
        // per-trigger legacy id when no batch receipt was recorded.
        const receiptIds = recorded === undefined || recorded === legacyReceiptId
            ? [legacyReceiptId] : [recorded, legacyReceiptId]
        return receiptIds.some(receiptId => this.host.store.receipts.get(receiptId) !== undefined
            || this.host.store.receipts.get(dialogueBubbleReceiptId(receiptId, 0)) !== undefined)
    }
}
