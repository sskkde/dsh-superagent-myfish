/**
 * D7 Step 2 (#110): Dialogue turn boundary. Owns the dialogue turn (legacy and tool-loop), debounced typing,
 * barge-in, bubble/sticker emission and the result-delivery paraphrase flow. Durable facts stay in Store/Outbox;
 * Runtime keeps the role-session, admission and queue seams behind the host port.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { digestOf } from '../../router/tool-profile.ts'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import {
    computeBubbleDelayMs, DialogueBargeInController, REACT_EMOJI_MAP, shouldInterruptDialogue, type ReactEmoji,
} from '../../router/dialogue-turn-control.ts'
import { validateDialogueFinal } from '../../core/replies.ts'
import type { DialogueRoleDeliveryBinding, Trigger } from '../../core/index.ts'
import type { DialogueConfig } from '../../policy.ts'
import type { Outbox } from '../outbox.ts'
import type { Store } from '../store.ts'
import type { AdmissionBarrier } from '../../router/admission.ts'
import type { RoleQueues } from '../../router/role-queues.ts'
import type { RoleOpenInput, RoleSessions } from '../../router/role-sessions.ts'
import {
    STICKER_AUTO_FILL_MIN_TAG_COUNT, type StickerImage, type StickerIngestService, type StickerRecord, type StickerStore,
    type StickerWebCandidateInput,
} from '../../stickers/index.ts'
import { dialogueBubbleReceiptId, taskErrorCode } from './role-scheduler.ts'
import type {
    DialogueBridgePorts, DialogueHumanInboundSignal, DialogueJob, DialogueToolTurnState, RoleBudget,
} from '../runtime.ts'

const STICKER_RECENT_GLOBAL_LIMIT = 16
const STICKER_RECENT_SESSION_LIMIT = 8
export const DIALOGUE_FALLBACK = '（这条消息我暂时没能组织好回复。）'
/** Structural default used by isolated hosts whose Store double does not expose settings (production always reads Settings). */
const DIALOGUE_RUNTIME_DEFAULTS: DialogueConfig = {
    toolLoopEnabled: true, maxBubblesPrivate: 4, maxBubblesGroup: 2, maxBubbleChars: 500,
    debounceCoalesceMs: 1500, debounceMaxWaitMs: 5000, typingEnabled: true,
    typingDebounceExtendEnabled: true, typingExtendMs: 1500,
    ackEmojiEnabled: false, ackDelayMs: 0,
}

/** T05/D1: task notices are exactly one full bubble and may never end silently; #48 D7 result_delivery is a controlled exception. */
function isDialogueNotice(job: DialogueJob): boolean {
    return job.kind !== 'reply' && job.resultDelivery === undefined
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

/** Thin Runtime port: durable facts stay in Store/Outbox; Runtime keeps orchestration and cross-module callbacks. */
export interface DialogueCoordinatorHost {
    readonly store: Store
    readonly outbox: Outbox
    readonly admission: AdmissionBarrier
    readonly roleSessions: RoleSessions
    readonly roleQueues: RoleQueues
    readonly ctx: Context
    readonly stickerStore: StickerStore
    readonly stickerIngest: StickerIngestService
    readonly stickerAutoFillCandidateSource?: (tag: string) => Promise<readonly StickerWebCandidateInput[]>
    readonly dialogueBridgePorts: DialogueBridgePorts
    readonly lifetime: AbortSignal
    managementOwnerId(): string
    traceRouter(kind: string, detail: Record<string, unknown>): void
    assertSourcesCurrent(logicalSessionId: string, admittedGeneration: number): void
    rotateRoleModelIfChanged(logicalSessionId: string, role: 'brain' | 'dialogue', store: 'brain' | 'dialogue'): boolean
    rotateColdRole(logicalSessionId: string, role: 'brain' | 'dialogue'): boolean
    bumpRoleGeneration(logicalSessionId: string, reason: string): number
    sessionGeneration(logicalSessionId: string): number
    budget(id: string): RoleBudget
    roleHandoffSeed(logicalSessionId: string, role: 'brain' | 'dialogue'): string
    armIdleWatchdog(role: 'brain' | 'dialogue', job: { logicalSessionId: string; trigger?: Trigger }, agent: Agent): NodeJS.Timeout
    modelImageBlocksForTriggers(triggers: readonly Trigger[], agent: Agent): Promise<{ type: 'image'; attachment: ImageAttachmentRef }[]>
    touchRoleActivity(logicalSessionId: string): void
    recordBrainReplyProjection(job: DialogueJob, text: string, at: string, receiptId?: string): void
    recordInboundCapture(messageId: string, trigger: Trigger, audience: 'group' | 'private' | 'task'): void
    bindTicketDialogueInbound(job: DialogueJob, messageId: string): void
    recordDialogueSession(sessionId: string, audience: 'group' | 'private' | 'task'): void
    recordSentCapture(messageId: string, intentIds: string | readonly string[], channel: NonNullable<DialogueJob['channel']>, kind: DialogueJob['kind']): void
    observeOwnerDiary(job: DialogueJob, inboundMessageId: string | null): Promise<void>
    armDialogueDrain(logical: string, readyAt: number): void
}

export class DialogueCoordinator {
    /** T05/D1–D5: live tool-turn state per logical Dialogue session; a reused Session never sees a previous turn. */
    readonly dialogueToolTurns = new Map<string, DialogueToolTurnState>()
    /** T05/D3/D5: one barge-in controller and the per-session typing/recent-sticker state. */
    readonly dialogueBargeIn = new DialogueBargeInController()
    /** T05 (#99): bounded recent sticker ids for global/session anti-repeat selection (Runtime getter keeps the test seam). */
    readonly stickerRecentIds: string[] = []
    readonly stickerRecentBySession = new Map<string, string[]>()
    /** D9: last observed tool-loop mode per logical Dialogue session; a hot change fences the reused Session profile. */
    private readonly dialogueToolLoopModes = new Map<string, boolean>()
    constructor(private readonly host: DialogueCoordinatorHost) {}

    /** Read the Dialogue block defensively: a minimal test host may not expose `settings()`. */
    dialogueConfig(): DialogueConfig {
        try {
            const settings = this.host.store.settings?.()
            if (settings?.dialogue !== undefined) return settings.dialogue
        } catch { /* fall through to the documented defaults */ }
        return DIALOGUE_RUNTIME_DEFAULTS
    }
    /** D9: apply hot updates of the debounce windows before every enqueue/drain/typing extension. */
    syncDialogueQueueConfig(): void {
        const dialogue = this.dialogueConfig()
        const queue = this.host.roleQueues as { configure?: (options: { coalesceMs?: number; maxWaitMs?: number }) => unknown } | undefined
        queue?.configure?.({ coalesceMs: dialogue.debounceCoalesceMs, maxWaitMs: dialogue.debounceMaxWaitMs })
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
        const readyAt = this.host.roleQueues.extendCoalesce('dialogue', logical, dialogue.typingExtendMs)
        if (readyAt !== undefined) this.host.armDialogueDrain(logical, readyAt)
        this.host.traceRouter('dialogue-peer-typing', { logical, eventType: signal.event_type, readyAt: readyAt ?? null })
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
        this.host.traceRouter('dialogue-barge-in', {
            logical, mentionedBot: signal.mentionedBot, replyToBot: signal.replyToBot, interrupted,
        })
    }

    async dialogueTurn(job: DialogueJob): Promise<void> {
        this.host.traceRouter('dialogue-turn-start', { logicalSessionId: job.logicalSessionId, triggerId: job.trigger.id, kind: job.kind })
        // #46 D3: a changed Dialogue model signature rotates the generation before this turn opens (a first observation
        // only records it); the rotated first turn gets a lightweight handoff seed.
        const modelRotated = this.host.rotateRoleModelIfChanged(job.logicalSessionId, 'dialogue', 'dialogue')
        // D5: only a long idle period rotates a Dialogue generation; the rotated first turn gets a lightweight handoff seed.
        const coldRotated = this.host.rotateColdRole(job.logicalSessionId, 'dialogue')
        const rotated = modelRotated || coldRotated
        // D9 hot switch: a changed tool-loop mode must rebuild the reused Session profile (and its tool registry), not just
        // change the branch this turn takes. The first observation of a logical session only records the mode.
        const toolLoopMode = this.dialogueConfig().toolLoopEnabled
        const previousToolLoopMode = this.dialogueToolLoopModes.get(job.logicalSessionId)
        this.dialogueToolLoopModes.set(job.logicalSessionId, toolLoopMode)
        if (previousToolLoopMode !== undefined && previousToolLoopMode !== toolLoopMode) {
            this.host.bumpRoleGeneration(job.logicalSessionId, 'dialogue tool loop mode changed')
        }
        job.generation = this.host.sessionGeneration(job.logicalSessionId)
        // T05/D4: a Dialogue turn owns a fresh tool-step budget. `budget()` survives across role turns by logical session,
        // so without this reset the second and later turns would inherit the previous turn's dispatch count and elapsed time.
        this.host.budget(job.logicalSessionId).dispatches = 0
        this.host.budget(job.logicalSessionId).argsDigest = digestOf({})
        this.host.budget(job.logicalSessionId).startedAt = Date.now()
        // Prepare point of the four-barrier (E03): a denied scope or a revoked consumed source never opens a turn.
        this.host.admission.assert(job.scope)
        this.host.assertSourcesCurrent(job.logicalSessionId, job.generation)
        const now = new Date().toISOString()
        const roleInput: RoleOpenInput = {
            // #71: Dialogue keeps only channel/audience, role and generation isolation — every turn is the unified chat session.
            logicalSessionId: job.logicalSessionId, role: 'dialogue', purpose: 'chat', generation: job.generation,
            audience: job.audience,
            groupId: job.channel?.address?.kind === 'group' ? job.channel.thread : null,
            at: now
        }
        const handle = await this.host.roleSessions.open(roleInput)
        this.host.traceRouter('dialogue-open-done', { logicalSessionId: job.logicalSessionId, agentSessionId: handle.agentSessionId })
        const agent = this.host.ctx.agents.get(handle.agentSessionId as SessionId)
        if (agent === undefined) throw new Error('DIALOGUE_AGENT_MISSING')
        // R4 §6.2: only assistant finals produced in a Dialogue session are capture candidates; Brain/Worker/task
        // sessions are recorded nowhere and their messages stay non-canonical.
        this.host.recordDialogueSession(handle.agentSessionId, job.audience)
        if (job.sourceEventId === undefined) {
            const sourceEventId = job.trigger.meta?.source_event_id
            if (typeof sourceEventId === 'string') job.sourceEventId = sourceEventId
        }
        const dialogue = this.dialogueConfig()
        if (dialogue.toolLoopEnabled) await this.dialogueToolLoopTurn(job, agent, roleInput, handle, now, rotated)
        else await this.dialogueLegacyTurn(job, agent, roleInput, handle, now, rotated)
    }

    /** One user message into the Dialogue session; only the first real-inbound message of a chat turn becomes canonical. */
    async askDialogue(
        job: DialogueJob, agent: Agent, text: string, inbound: boolean, inboundRef: { id: string | null },
    ): Promise<{ text: string; messageId: string | null }> {
        const from = agent.session.snapshotEvents().length
        // T05 (#99): pass controlled trigger image attachments into the current turn's multimodal model input.
        const imageBlocks = inbound ? await this.host.modelImageBlocksForTriggers([job.trigger], agent) : []
        const message = createUserMessage({
            content: [{ type: 'text', text }, ...imageBlocks], source: { kind: 'user', origin: 'myfish-router' },
        })
        if (inbound && job.captureInbound === true) {
            this.host.recordInboundCapture(message.id, job.trigger, job.audience)
            inboundRef.id = message.id
        } else if (inbound) {
            this.host.bindTicketDialogueInbound(job, message.id)
        }
        const watchdog = this.host.armIdleWatchdog('dialogue', job, agent)
        try {
            agent.followup(message)
            await agent.whenIdle()
        } finally { clearTimeout(watchdog) }
        return assistantMessageSince(agent, from)
    }

    /** D9 one-click fallback: the legacy single-text Dialogue path, byte-for-byte behavior when `toolLoopEnabled === false`. */
    async dialogueLegacyTurn(
        job: DialogueJob, agent: Agent, roleInput: RoleOpenInput, handle: { readonly agentSessionId: string }, now: string, rotated: boolean,
    ): Promise<void> {
        const inboundRef: { id: string | null } = { id: null }
        const ask = (text: string, inbound: boolean) => this.askDialogue(job, agent, text, inbound, inboundRef)
        const seed = rotated ? this.host.roleHandoffSeed(job.logicalSessionId, 'dialogue') : ''
        let reply = await ask(`${job.prompt}\n当前为纯文本回退模式：不要调用任何工具，直接输出自然回复。${seed}\n\n现在时间：${now}`, true)
        let text = reply.text
        let sentMessageId: string | null = reply.messageId
        let checked = validateDialogueFinal({ kind: 'chat', text })
        // Model-round point (E03): the barrier and the consumed-source watermark are re-read before every further
        // model round, not only at send.
        this.host.admission.assert(job.scope)
        this.host.assertSourcesCurrent(job.logicalSessionId, job.generation)
        // Validate, but do not adopt additions midway through this outer Dialogue turn.
        this.host.roleSessions.validateCurrent(roleInput)
        this.host.admission.assert(job.scope)
        this.host.assertSourcesCurrent(job.logicalSessionId, job.generation)
        if (!checked.ok) {
            const firstCode = checked.code
            this.host.traceRouter('dialogue-validate-retry', { logicalSessionId: job.logicalSessionId, triggerId: job.trigger.id,
                dialogueKind: job.kind, code: firstCode, emptyReply: reply.text.trim() === '' })
            reply = await ask('Your previous answer was not acceptable. Reply with one short natural sentence only, no task facts, numbers or commands.', false)
            text = reply.text
            sentMessageId = reply.messageId
            checked = validateDialogueFinal({ kind: 'chat', text })
            if (!checked.ok || checked.value.kind !== 'chat') {
                this.host.traceRouter('dialogue-fallback', { logicalSessionId: job.logicalSessionId, triggerId: job.trigger.id,
                    dialogueKind: job.kind, firstCode, retryCode: checked.ok ? `DIALOGUE_UNEXPECTED_KIND:${checked.value.kind}` : checked.code,
                    emptyReply: reply.text.trim() === '', fallbackKind: job.fallbackText !== undefined ? 'job' : 'default' })
                text = job.fallbackText ?? DIALOGUE_FALLBACK
            } else text = checked.value.text
        } else if (checked.value.kind !== 'chat') {
            this.host.traceRouter('dialogue-fallback', { logicalSessionId: job.logicalSessionId, triggerId: job.trigger.id,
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
        this.host.admission.assert(job.scope)
        this.host.roleSessions.validateCurrent(roleInput)
        this.host.admission.assert(job.scope)
        this.host.assertSourcesCurrent(job.logicalSessionId, job.generation)
        const sentChannel = job.channel ?? job.trigger.channel!
        if (sentMessageId !== null) this.host.recordSentCapture(sentMessageId, job.receiptId, sentChannel, job.kind)
        this.host.outbox.send({
            id: job.receiptId, channel: sentChannel, text, kind: job.kind,
            ...(job.ticketId === undefined ? {} : { ticketId: job.ticketId }), ...(job.execution === undefined ? {} : { execution: job.execution }),
            roleSession: this.dialogueRoleSession(roleInput, handle.agentSessionId),
        })
        this.host.recordBrainReplyProjection(job, text, new Date().toISOString())
        this.host.touchRoleActivity(job.logicalSessionId)
        this.host.traceRouter('dialogue-sent', { logicalSessionId: job.logicalSessionId, receiptId: job.receiptId, captureBound: sentMessageId !== null })
        // 2026-11-21 real-run fix: the committed canonical owner interaction feeds the bounded diary/sample aggregates.
        await this.host.observeOwnerDiary(job, inboundRef.id)
    }
    /** The Outbox's live Dialogue-session binding shared by the legacy path and every tool-loop bubble. */
    dialogueRoleSession(roleInput: RoleOpenInput, agentSessionId: string): DialogueRoleDeliveryBinding {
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
    async dialogueToolLoopTurn(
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
            const seed = rotated ? this.host.roleHandoffSeed(job.logicalSessionId, 'dialogue') : ''
            const group = job.audience === 'group'
            let stickerPrompt = ''
            if (!notice) {
                let stickerTags: string[] = []
                try { stickerTags = this.host.stickerStore.listAvailableTags() } catch { /* a damaged index must not break chatting */ }
                stickerPrompt = dialogueStickerTagPrompt(stickerTags)
            }
            let reply = await this.askDialogue(job, agent, `${job.prompt}${dialogueToolProtocol(dialogue, notice, resultDelivery, group)}${stickerPrompt}${seed}\n\n现在时间：${now}`, true, inboundRef)
            if (controller.signal.aborted) state.interrupted = true
            // D7: no tool call + a non-empty bare text -> one short correction round; never silently lose a real
            // sentence. The first text need not already pass validation: any direct text is the wrong protocol.
            if (!state.interrupted && state.steps === 0 && reply.text.trim() !== '') {
                this.host.traceRouter('dialogue-tool-loop-bare-text', {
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
                    this.host.traceRouter('dialogue-tool-loop-bare-fallback', {
                        logicalSessionId: job.logicalSessionId, triggerId: job.trigger.id, messageId: reply.messageId,
                    })
                    const emitted = await this.emitDialogueBubble(state, second.value.kind === 'chat' ? second.value.text : reply.text, 0,
                        reply.messageId)
                    if (!emitted.ok) this.host.traceRouter('dialogue-tool-loop-bare-fallback-failed', { logicalSessionId: job.logicalSessionId, code: emitted.code })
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
            if (state.interrupted) this.host.traceRouter('dialogue-tool-loop-interrupted', {
                logicalSessionId: job.logicalSessionId, sentBubbles: state.sent.length,
            })
            if (state.sent.length > 0) {
                const aggregate = state.sent.map(bubble => bubble.text).join('')
                this.host.recordBrainReplyProjection(job, aggregate, new Date().toISOString(), state.sent[0]!.receiptId)
                this.host.touchRoleActivity(job.logicalSessionId)
                this.host.traceRouter('dialogue-sent', {
                    logicalSessionId: job.logicalSessionId, receiptId: job.receiptId,
                    bubbles: state.sent.length, captureBound: state.captureByMessage.size > 0,
                })
                await this.host.observeOwnerDiary(job, inboundRef.id)
            } else if (!state.interrupted) {
                this.host.traceRouter('dialogue-silent', { logicalSessionId: job.logicalSessionId, triggerId: job.trigger.id, emojis: state.emojis })
            }
        } finally {
            // D8 replay race: bindings must be durable before the turn stops being "active", including aborted or thrown
            // turns; the cleanup below must run even if the binding write itself fails.
            try { this.finalizeDialogueToolTurn(state) }
            catch (error) {
                this.host.traceRouter('dialogue-capture-finalize-failed', {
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
    async dialogueFallbackOrSilent(state: DialogueToolTurnState): Promise<void> {
        if (state.interrupted) return
        if (state.job.fallbackText === undefined && !state.notice) {
            this.host.traceRouter('dialogue-empty-silent', { logicalSessionId: state.logicalSessionId, triggerId: state.job.trigger.id })
            return
        }
        const fallback = state.job.fallbackText ?? DIALOGUE_FALLBACK
        const emitted = await this.emitDialogueBubble(state, fallback, 0, null)
        this.host.traceRouter('dialogue-fallback', {
            logicalSessionId: state.logicalSessionId, triggerId: state.job.trigger.id,
            fallbackKind: state.job.fallbackText === undefined ? 'default' : 'job', sent: emitted.ok,
        })
    }
    /** D8: bind every assistant message that carried tool calls to the bubbles it actually produced. */
    finalizeDialogueToolTurn(state: DialogueToolTurnState): void {
        if (state.sent.length === 0) return
        const channel = state.job.channel ?? state.job.trigger.channel
        if (channel === undefined) return
        for (const [messageId, intentIds] of state.captureByMessage) {
            if (intentIds.length > 0) this.host.recordSentCapture(messageId, intentIds, channel, state.job.kind)
        }
    }
    /** Strip `signal`-only execute arguments down to the one method DSH calls for an early turn end. */
    dialogueToolGuard(state: DialogueToolTurnState | undefined, exec: ToolRunContext, allowConcluded = false): string | undefined {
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
    async emitDialogueBubble(state: DialogueToolTurnState, text: string, index: number,
        captureMessageId: string | null): Promise<{ ok: true; receiptId: string } | { ok: false; code: string }> {
        if (state.interrupted || state.controller.signal.aborted) return { ok: false, code: 'USER_INTERRUPTED' }
        const channel = state.job.channel ?? state.job.trigger.channel
        if (channel === undefined) return { ok: false, code: 'DIALOGUE_CHANNEL_MISSING' }
        const receiptId = dialogueBubbleReceiptId(state.job.receiptId, index)
        try {
            // Send point of the E03 four-barrier, re-evaluated for EVERY bubble: revocation cannot be washed by a batch.
            this.host.admission.assert(state.job.scope)
            this.host.roleSessions.validateCurrent(state.roleInput)
            this.host.admission.assert(state.job.scope)
            this.host.assertSourcesCurrent(state.logicalSessionId, state.job.generation)
            if (state.interrupted || state.controller.signal.aborted) return { ok: false, code: 'USER_INTERRUPTED' }
            this.host.outbox.send({
                id: receiptId, channel, text, kind: state.job.kind,
                ...(state.job.ticketId === undefined ? {} : { ticketId: state.job.ticketId }),
                ...(state.job.execution === undefined ? {} : { execution: state.job.execution }),
                roleSession: this.dialogueRoleSession(state.roleInput, state.handle.agentSessionId),
            })
        } catch (error) {
            this.host.traceRouter('dialogue-bubble-refused', {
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
        this.host.traceRouter('dialogue-bubble-sent', {
            logicalSessionId: state.logicalSessionId, receiptId, index, chars: Array.from(text).length,
        })
        return { ok: true, receiptId }
    }
    /** D4: bounded typing pause; `true` means the AbortSignal fired and the bubble must not be sent. */
    waitForDialogueDelay(ms: number, signal: AbortSignal): Promise<boolean> {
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
    async dialogueTyping(state: DialogueToolTurnState, event: 'typing' | 'stop'): Promise<void> {
        if (!state.typingEnabled || state.typingChannel !== 'private') return
        const conversationId = state.job.channel?.address?.conversation_id ?? state.job.trigger.channel?.address?.conversation_id
        if (typeof conversationId !== 'string' || conversationId === '') return
        if (event === 'typing') state.typingStarted = true
        try {
            await this.host.dialogueBridgePorts.sendInputStatus({ channel: 'private', conversation_id: conversationId, event_type: event })
        } catch { /* typing is best-effort; the text path is unaffected */ }
    }
    /** The assistant message that carried the tool call currently executing, for multi-bubble capture binding. */
    currentAssistantMessageId(state: DialogueToolTurnState): string | null {
        try {
            const events = state.agent.session.snapshotEvents().slice(state.turnEventStart).filter(event => event.type === 'assistant/message')
            const last = events.at(-1)
            if (last?.type !== 'assistant/message') return null
            const id = (last.data.message as { id?: unknown }).id
            return typeof id === 'string' && id !== '' ? id : null
        } catch { return null }
    }
    /** T05/D4: `send_bubble` tool body. */
    async dialogueSendBubble(logicalSessionId: string, args: { text: string }, exec: ToolRunContext): Promise<Record<string, unknown>> {
        const state = this.dialogueToolTurns.get(logicalSessionId)
        const refused = this.dialogueToolGuard(state, exec)
        if (refused !== undefined || state === undefined) return { ok: false, code: refused ?? 'DIALOGUE_TURN_NOT_ACTIVE' }
        // D7: validate before claiming a slot, so a rejected bubble never consumes a position or the hard limit.
        const text = truncateDialogueBubble(args.text, state.maxBubbleChars)
        if (text !== args.text) {
            this.host.traceRouter('dialogue-bubble-truncated', {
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
    async dialogueSendSticker(logicalSessionId: string, args: { tag: string }, exec: ToolRunContext): Promise<Record<string, unknown>> {
        const state = this.dialogueToolTurns.get(logicalSessionId)
        const refused = this.dialogueToolGuard(state, exec)
        if (refused !== undefined || state === undefined) return { ok: false, code: refused ?? 'DIALOGUE_TURN_NOT_ACTIVE' }
        if (state.notice) return { ok: false, code: 'STICKER_NOTICE_FORBIDDEN' }
        if (!Number.isFinite(state.stickers)) state.stickers = 0
        const tag = typeof args.tag === 'string' ? args.tag.trim() : ''
        if (tag === '') return { ok: false, code: 'STICKER_TAG_INVALID' }
        if (state.stickers >= 1) return { ok: false, code: 'STICKER_TURN_LIMIT' }
        const store = this.host.stickerStore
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
    async emitDialogueSticker(
        state: DialogueToolTurnState, picked: StickerRecord, tag: string, image: StickerImage, index: number, captureMessageId: string | null,
    ): Promise<{ ok: true; receiptId: string } | { ok: false; code: string }> {
        if (state.interrupted || state.controller.signal.aborted) return { ok: false, code: 'USER_INTERRUPTED' }
        const channel = state.job.channel ?? state.job.trigger.channel
        if (channel === undefined) return { ok: false, code: 'DIALOGUE_CHANNEL_MISSING' }
        const receiptId = dialogueBubbleReceiptId(state.job.receiptId, index)
        const summary = `[表情包: ${tag}]`
        try {
            // Send point of the E03 four-barrier, re-evaluated for every expression (text or sticker).
            this.host.admission.assert(state.job.scope)
            this.host.roleSessions.validateCurrent(state.roleInput)
            this.host.admission.assert(state.job.scope)
            this.host.assertSourcesCurrent(state.logicalSessionId, state.job.generation)
            if (state.interrupted || state.controller.signal.aborted) return { ok: false, code: 'USER_INTERRUPTED' }
            this.host.outbox.send({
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
            this.host.traceRouter('dialogue-sticker-refused', {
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
        this.host.traceRouter('dialogue-sticker-sent', {
            logicalSessionId: state.logicalSessionId, receiptId, index, stickerId: picked.id, tag,
        })
        return { ok: true, receiptId }
    }
    /** T05 (#99): bounded global/session recent-sticker memory used to avoid consecutive repeats. */
    rememberStickerSent(logicalSessionId: string, stickerId: string): void {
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
    isOwnerPrivateStickerAudience(job: DialogueJob): boolean {
        if (job.audience !== 'private') return false
        const trigger = job.trigger
        const channel = job.channel ?? trigger.channel
        if (channel === undefined || channel.address.kind !== 'private') return false
        if (trigger.human !== true) return false
        const meta = trigger.meta
        if (meta?.injected === true || meta?.replayed === true || meta?.control === true) return false
        const owner = this.host.managementOwnerId()
        if (owner === '') return false
        return trigger.actor.id === owner
    }
    /** T05 (#99): fire-and-forget background auto-fill; never blocks or fails the Dialogue reply. */
    scheduleStickerAutoFill(tag: string): void {
        void this.runStickerAutoFill(tag).catch(error => {
            this.host.traceRouter('sticker-auto-fill-failed', { tag, error: taskErrorCode(error) })
        })
    }
    /** T05/D6 (#99): owner-private auto-fill subject to the ingest service's daily limit (10) and tag cooldown. */
    async runStickerAutoFill(tag: string): Promise<void> {
        const ingest = this.host.stickerIngest
        if (ingest === undefined || ingest === null || typeof ingest.autoFill !== 'function') return
        if (typeof ingest.autoFillStatus === 'function') {
            try {
                const status = ingest.autoFillStatus(tag, { audience: 'owner_private' })
                if (status?.allowed !== true) return
            } catch { return }
        }
        try {
            if (this.host.stickerStore.list({ tag }).length >= STICKER_AUTO_FILL_MIN_TAG_COUNT) return
        } catch { return }
        let candidates: readonly StickerWebCandidateInput[]
        try {
            candidates = this.host.stickerAutoFillCandidateSource !== undefined
                ? await this.host.stickerAutoFillCandidateSource(tag)
                : await this.defaultStickerAutoFillCandidates(tag)
        } catch { candidates = [] }
        try {
            await ingest.autoFill({ audience: 'owner_private', tag, candidates })
        } catch (error) {
            this.host.traceRouter('sticker-auto-fill-failed', { tag, error: taskErrorCode(error) })
        }
    }
    /** T05/D6 (#99): production candidate discovery through the host web-search seam; direct HTTPS image URLs only. */
    async defaultStickerAutoFillCandidates(tag: string): Promise<StickerWebCandidateInput[]> {
        const web = this.host.ctx.get('web' as never) as
            | { search?: (request: { query: string; maxResults?: number }, signal?: AbortSignal) => Promise<{ sources?: readonly { url?: unknown }[] }> }
            | undefined
        if (web === undefined || web === null || typeof web.search !== 'function') return []
        let result: { sources?: readonly { url?: unknown }[] } | undefined
        try { result = await web.search({ query: `${tag} 表情包`, maxResults: 6 }, this.host.lifetime) } catch { return [] }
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
    async dialogueReactEmoji(logicalSessionId: string, args: { emoji: string }, exec: ToolRunContext): Promise<Record<string, unknown>> {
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
            const result = await this.host.dialogueBridgePorts.sendEmojiLike({
                channel: state.job.audience === 'group' ? 'group' : 'private',
                conversation_id: conversationId, message_id: messageId, emoji_id: reaction.emojiId,
            })
            if (result.ok !== true) {
                this.host.traceRouter('dialogue-emoji-unavailable', {
                    logicalSessionId, emoji: reaction.emoji, code: result.code ?? 'EMOJI_UNAVAILABLE',
                })
                return { ok: false, code: result.code ?? 'EMOJI_UNAVAILABLE' }
            }
            state.emojiSuccesses += 1
            this.host.traceRouter('dialogue-emoji-sent', { logicalSessionId, emoji: reaction.emoji, messageId })
            return { ok: true, emoji: reaction.emoji }
        } catch (error) {
            this.host.traceRouter('dialogue-emoji-failed', { logicalSessionId, emoji: reaction.emoji, error: taskErrorCode(error) })
            return { ok: false, code: 'EMOJI_UNAVAILABLE' }
        }
    }
    /** T05/D2: `finish_turn` tool body; `silent` is forbidden for every task-notice turn. */
    dialogueFinishTurn(logicalSessionId: string, args: { mode: 'done' | 'silent' }, exec: ToolRunContext): Record<string, unknown> {
        const state = this.dialogueToolTurns.get(logicalSessionId)
        const refused = this.dialogueToolGuard(state, exec, true)
        if (refused !== undefined || state === undefined) return { ok: false, code: refused ?? 'DIALOGUE_TURN_NOT_ACTIVE' }
        if (args.mode === 'silent' && !state.allowSilent) return { ok: false, code: 'SILENT_FORBIDDEN' }
        state.concluded = true
        concludeToolTurn(exec)
        return { ok: true, mode: args.mode, bubbles: state.bubbles, stickers: state.stickers }
    }
}
