/**
 * D7 Step 2 (#110): memory boundary. Owns the memory-authority control view, diary/expression-sample observation
 * triggers and the durable inbound/outbound provenance bindings (canonical capture, source meta and strict-v2 active
 * provenance windows). Store/KV rows stay the single fact source; revocation and admission stay on Runtime.
 */
import type { SourceRef } from 'dsh-my-fish'
import type { MemoryAuthorityView } from '../channel-binding.ts'
import { MYFISH_POLICY_SCOPE, type AuthorityMemoryScope, type MyFishMemoryAuthority } from '../../router/myfish-memory-authority.ts'
import type { AdmissionBarrier } from '../../router/admission.ts'
import type { ChannelPolicy } from '../../channel/acl.ts'
import { QQ_SOURCE } from '../../channel/qq-channel.ts'
import { eventKeyOf } from '../../contract/schema-v1.ts'
import { KV } from '../../kv.ts'
import type { ChannelRef, Ticket, Trigger } from '../../core/index.ts'
import type { Store } from '../store.ts'
import { taskErrorCode } from './role-scheduler.ts'
import type {
    DialogueJob, DialogueSessionRow, InboundCaptureRow, MemoryScopeRow, ProvenanceSourceRow, RuntimeSourceMeta,
    ScopeProvenanceRow, ScopeWithdrawalRow, SentCaptureRow,
} from '../runtime.ts'

const CAPTURE_INBOUND_PREFIX = 'myfish:capture:inbound:'
const CAPTURE_SENT_PREFIX = 'myfish:capture:sent:'
const CAPTURE_DIALOGUE_PREFIX = 'myfish:capture:dialogue:'
export const MEMORY_SCOPE_PREFIX = 'myfish:memory:scope:'
/**
 * R4/R5 long-term source lifecycle (strict v2 only): a bounded active window of already-verified canonical sources
 * per audience scope, plus durable records of provably revoked scopes. These are small metadata rows; they never
 * replace sourceMeta/tombstones and are never consulted by the legacy strict v1 provider.
 */
export const MEMORY_PROVENANCE_PREFIX = 'myfish:memory:provenance:'
export const MEMORY_SCOPE_WITHDRAWAL_PREFIX = 'myfish:memory:withdrawal:scope:'
/** Active window size. Overflow is normal recycling (dropped from the window only), never a revocation. */
const MEMORY_PROVENANCE_WINDOW = 32
export const CANONICAL_INBOUND_SOURCE_PREFIX = 'myfish:inbound:'
export const CANONICAL_SENT_SOURCE_PREFIX = 'myfish:sent:'
export const CANONICAL_SOURCE_ID_MAX_LENGTH = 256
/** Bounded retention: capture bindings are small, but they must not grow without limit in the one KV authority. */
const CAPTURE_BINDING_LIMIT = 512

/** Parse the Router's own conversation scope (`qq:<group|private>:<thread>`); anything else is not a revocable scope. */
export function parseRevocationScope(scope: string): { kind: 'group' | 'private'; thread: string } | undefined {
    const match = /^qq:(group|private):(.+)$/u.exec(scope)
    return match === null ? undefined : { kind: match[1] as 'group' | 'private', thread: match[2]! }
}

export function isBoundedIdentity(value: unknown, maxLength = 256): value is string {
    return typeof value === 'string' && value.length > 0 && value.length <= maxLength
        && value === value.trim() && !/[\s\p{Cc}]/u.test(value)
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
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

export function isRuntimeSourceMeta(value: unknown, id: string): value is RuntimeSourceMeta {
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

export function isScopeProvenanceRow(value: unknown, scopeId: string): value is ScopeProvenanceRow {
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

export function isScopeWithdrawalRow(value: unknown, scopeId: string): value is ScopeWithdrawalRow {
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

/** Thin Runtime port: durable facts stay in Store/KV; Runtime keeps admission, revocation and cross-module callbacks. */
export interface MemoryCoordinatorHost {
    readonly store: Store
    readonly admission: AdmissionBarrier
    readonly sourceMeta: Map<string, RuntimeSourceMeta>
    readonly sourceTombstones: Map<string, { generation: number; revision: string | null }>
    readonly memoryAuthority?: MyFishMemoryAuthority
    readonly myFishCoreSource?: () => unknown
    readonly personaLearningEnabledSource?: () => boolean
    readonly channelPolicyHealthy: boolean
    managementOwnerId(): string
    traceRouter(kind: string, detail: Record<string, unknown>): void
    revokeSources(sources: readonly { id: string; revision?: string; generation?: number }[], reason: string,
        extraConsumers?: Iterable<string>): { sessions: number; drafts: number; indexEntries: number; durable: boolean }
    isCanonicalMaintenanceSourceId(sourceId: string): boolean
    currentTrustedMaintenancePolicy(): ChannelPolicy | null
    maintenanceScopeAllowed(scope: string, owner: string, policy: ChannelPolicy): boolean
    openVikingMemoryControl(): { getControlSnapshot?: () => Promise<unknown> } | undefined
}

export class MemoryCoordinator {
    constructor(private readonly host: MemoryCoordinatorHost) {}

    uniqueInboundCapture(inboundId: string): InboundCaptureRow | null {
        let found: InboundCaptureRow | null = null
        for (const key of this.host.store.keys(CAPTURE_INBOUND_PREFIX)) {
            const row = this.host.store.get<InboundCaptureRow>(key)
            if (row?.schema_version !== 1 || row.inbound_id !== inboundId) continue
            if (found !== null) return null
            found = row
        }
        return found
    }

    uniqueSentCapture(intentId: string): SentCaptureRow | null {
        let found: SentCaptureRow | null = null
        for (const key of this.host.store.keys(CAPTURE_SENT_PREFIX)) {
            const row = this.host.store.get<SentCaptureRow>(key)
            if (row?.schema_version !== 1) continue
            if (row.intent_id !== intentId && !(Array.isArray(row.intent_ids) && row.intent_ids.includes(intentId))) continue
            if (found !== null) return null
            found = row
        }
        return found
    }

    otherInboundCaptureExists(inboundId: string, messageId: string): boolean {
        const currentKey = `${CAPTURE_INBOUND_PREFIX}${messageId}`
        return this.host.store.keys(CAPTURE_INBOUND_PREFIX).some(key => {
            if (key === currentKey) return false
            const row = this.host.store.get<InboundCaptureRow>(key)
            return row?.schema_version === 1 && row.inbound_id === inboundId
        })
    }

    /**
     * #79 T04/D4: the origin and the replying channel are the same audience only for a private self-ticket or a
     * same-group reply. A group-origin ticket whose verified `taskChannel` is the owner's private chat is
     * cross-audience: its group words must never enter the private Dialogue history or private inbound capture.
     */
    sameAudienceTicketReply(origin: Trigger | undefined, ticket: Ticket | undefined, channel: ChannelRef | undefined): boolean {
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
    inboundCaptureBound(inboundId: string): boolean {
        return this.host.store.keys(CAPTURE_INBOUND_PREFIX).some(key => {
            const row = this.host.store.get<InboundCaptureRow>(key)
            return row?.schema_version === 1 && row.inbound_id === inboundId
        })
    }

    otherSentCaptureExists(intentId: string, messageId: string): boolean {
        const currentKey = `${CAPTURE_SENT_PREFIX}${messageId}`
        return this.host.store.keys(CAPTURE_SENT_PREFIX).some(key => {
            if (key === currentKey) return false
            const row = this.host.store.get<SentCaptureRow>(key)
            return row?.schema_version === 1
                && (row.intent_id === intentId || (Array.isArray(row.intent_ids) && row.intent_ids.includes(intentId)))
        })
    }

    revokeAmbiguousCanonicalSource(sourceId: string, revisionHint: string | null, reason: string): void {
        if (!this.host.isCanonicalMaintenanceSourceId(sourceId)) return
        const tombstone = this.host.sourceTombstones.get(sourceId) ?? this.host.store.get(KV.router.sourceTombstone(sourceId))
        const meta = this.host.sourceMeta.get(sourceId) ?? this.host.store.get(KV.router.sourceMeta(sourceId))
        const generations = [1, tombstone?.generation ?? 0, meta?.generation ?? 0]
        const generation = Math.max(...generations.filter(value => Number.isSafeInteger(value) && value >= 0))
        const revision = meta?.revision ?? tombstone?.revision ?? revisionHint ?? undefined
        this.host.revokeSources([{ id: sourceId, revision, generation }], reason)
    }

    /**
     * Builds only metadata for the exact durable QQ receive bound to the Router's canonical inbound row. No request/body
     * labels, ticket projections or model-authored fields supply the scope or source revision.
     */
    canonicalInboundSourceMeta(sourceId: string, trigger: Trigger, row: InboundCaptureRow,
        receive: ReturnType<Store['channelReceive']['get']>): RuntimeSourceMeta | null {
        const owner = this.host.managementOwnerId()
        const meta = trigger.meta
        const channel = trigger.channel
        const uniqueBinding = this.uniqueInboundCapture(trigger.id)
        if (owner === '' || uniqueBinding === null || uniqueBinding.inbound_id !== row.inbound_id
            || uniqueBinding.source_event_id !== row.source_event_id || uniqueBinding.audience !== row.audience
            || receive === undefined || !isPlainObject(meta) || channel === undefined
            || sourceId !== `${CANONICAL_INBOUND_SOURCE_PREFIX}${trigger.id}`
            || !this.host.isCanonicalMaintenanceSourceId(sourceId)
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
        const policy = this.host.currentTrustedMaintenancePolicy()
        const scopeId = `qq:${addressKind}:${conversationId}`
        if (policy === null || !this.host.maintenanceScopeAllowed(scopeId, owner, policy)) return null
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
    canonicalSentSourceMetaForChannel(sourceId: string, intentId: string, channel: ChannelRef,
        messageKind: DialogueJob['kind']): RuntimeSourceMeta | null {
        const owner = this.host.managementOwnerId()
        if (owner === '' || messageKind !== 'reply' || sourceId !== `${CANONICAL_SENT_SOURCE_PREFIX}${intentId}`
            || !this.host.isCanonicalMaintenanceSourceId(sourceId) || this.uniqueSentCapture(intentId) === null) return null
        const kind = channel.address?.kind
        const conversationId = channel.address?.conversation_id
        if (channel.source !== QQ_SOURCE || (kind !== 'private' && kind !== 'group')
            || !isBoundedIdentity(conversationId, 256) || channel.thread !== conversationId) return null
        if (kind === 'private' && conversationId !== owner) return null
        const policy = this.host.currentTrustedMaintenancePolicy()
        const scopeId = `qq:${kind}:${conversationId}`
        if (policy === null || !this.host.maintenanceScopeAllowed(scopeId, owner, policy)) return null
        return {
            id: sourceId, owner, audience: kind === 'private' ? 'private' : 'group',
            groupId: conversationId, revision: intentId, generation: 1, at: new Date().toISOString(),
        }
    }


    rememberCanonicalSourceMeta(entry: RuntimeSourceMeta): boolean {
        if (!this.host.isCanonicalMaintenanceSourceId(entry.id) || entry.generation !== 1) return false
        if (this.host.sourceTombstones.has(entry.id) || this.host.store.get(KV.router.sourceTombstone(entry.id)) !== undefined) return false
        const existing = this.host.sourceMeta.get(entry.id) ?? this.host.store.get(KV.router.sourceMeta(entry.id))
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
    recordProvenanceSource(entry: RuntimeSourceMeta): void {
        try {
            if (!this.host.isCanonicalMaintenanceSourceId(entry.id) || entry.generation !== 1) return
            if ((entry.audience !== 'private' && entry.audience !== 'group') || entry.groupId === null) return
            if (!isBoundedIdentity(entry.groupId, 256) || !isBoundedIdentity(entry.owner, 128)) return
            const scopeId = `qq:${entry.audience}:${entry.groupId}`
            if (parseRevocationScope(scopeId) === undefined) return
            const key = `${MEMORY_PROVENANCE_PREFIX}${scopeId}`
            const prior = this.host.store.get<ScopeProvenanceRow>(key)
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
            this.host.store.set(key, row)
        } catch {
            // Provenance is an admission input, not the capture authority; a failed write leaves v2 fail-closed.
        }
    }

    /**
     * Remove one revoked source from its scope's v2 active window. This is withdrawal handling, not normal recycling;
     * the tombstone/sourceMeta rows are kept untouched so the relay can still name the original owner and revision.
     */
    removeProvenanceSource(sourceId: string): void {
        try {
            if (!this.host.isCanonicalMaintenanceSourceId(sourceId)) return
            const meta = this.host.sourceMeta.get(sourceId) ?? this.host.store.get(KV.router.sourceMeta(sourceId))
            if (!isRuntimeSourceMeta(meta, sourceId)) return
            if ((meta.audience !== 'private' && meta.audience !== 'group') || meta.groupId === null) return
            const scopeId = `qq:${meta.audience}:${meta.groupId}`
            const key = `${MEMORY_PROVENANCE_PREFIX}${scopeId}`
            const prior = this.host.store.get<ScopeProvenanceRow>(key)
            if (!isScopeProvenanceRow(prior, scopeId)) return
            const active = prior.active.filter(item => item.source_id !== sourceId)
            if (active.length === prior.active.length) return
            if (active.length === 0) {
                this.host.store.delete(key)
                return
            }
            this.host.store.set(key, Object.freeze({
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
    rememberSourceMeta(entry: RuntimeSourceMeta): void {
        // Persist first: a failed write rolls back the ticket transaction and must not leave a phantom meta.
        this.host.store.set(KV.router.sourceMeta(entry.id), entry)
        this.host.sourceMeta.set(entry.id, entry)
    }

    /**
     * Durable proof of one whole-scope revocation, keyed by the owner that held it at denial time. The first record
     * for an (owner, scope) pair is never overwritten or cleared automatically: a later regrant must not erase the
     * fact that this owner's scope was withdrawn.
     */
    rememberScopeWithdrawal(scope: string, ownerHint?: string | null): void {
        try {
            const parsed = parseRevocationScope(scope)
            if (parsed === undefined) return
            // `null` is an explicit "owner unprovable" signal: never guess the current owner for an old scope.
            if (ownerHint === null) return
            const hinted = typeof ownerHint === 'string' ? ownerHint.trim() : ''
            // `qq:private:<thread>` itself proves the owner; a hint must never attribute another owner's private scope.
            const owner = parsed.kind === 'private' ? parsed.thread : (hinted !== '' ? hinted : this.host.managementOwnerId())
            if (!isBoundedIdentity(owner, 128)) return
            const key = `${MEMORY_SCOPE_WITHDRAWAL_PREFIX}${scope}:${owner}`
            const existing = this.host.store.get<ScopeWithdrawalRow>(key)
            if (existing !== undefined) {
                if (!isScopeWithdrawalRow(existing, scope) || existing.owner_id !== owner) return
                return
            }
            this.host.store.set(key, Object.freeze({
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
    rememberSourceConsumer(sourceId: string, consumer: string): void {
        const key = KV.router.sourceConsumers(sourceId)
        const prior = this.host.store.get(key)
        const consumers = [...new Set([...(prior?.consumers ?? []), consumer])].sort()
        this.host.store.set(key, { consumers, at: new Date().toISOString() })
    }
    durableConsumersOf(sourceId: string): readonly string[] {
        return this.host.store.get(KV.router.sourceConsumers(sourceId))?.consumers ?? []
    }

    /** Best-effort read of the memory plugin's strict-authority control snapshot; absent/failed degrades to not-applicable. */
    async memoryAuthorityView(): Promise<MemoryAuthorityView | undefined> {
        const port = this.host.openVikingMemoryControl()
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

    /**
     * After the canonical owner-private inbound is durably bound and the unchanged reply is queued, feed that SAME
     * inbound to existing Core intake. Diary/sample behavior remains independent; Persona is a separate, default-off,
     * exact-match branch using only trusted owner/source/policy facts and fixed code-owned rule text.
     */
    async observeOwnerDiary(job: DialogueJob, inboundMessageId: string | null): Promise<void> {
        try {
            if (inboundMessageId === null || job.captureInbound !== true || job.kind !== 'reply' || job.resultDelivery !== undefined) return
            if (job.audience !== 'private' || job.trigger.human !== true || job.trigger.meta?.control === true) return
            const owner = this.host.managementOwnerId()
            if (owner === '' || job.trigger.actor.id !== owner) return
            const row = this.inboundCaptureRow(inboundMessageId)
            if (row === null) { this.host.traceRouter('diary-skipped', { triggerId: job.trigger.id, code: 'INBOUND_UNBOUND' }); return }
            const core = this.host.myFishCoreSource?.() as { observeInteraction?: (input: unknown) => Promise<{
                ok: boolean; code: string; diary_entry_id: string | null; sample_id: string | null
                persona_code?: string; persona_revision?: string | null
            }> } | undefined
            if (typeof core?.observeInteraction !== 'function') {
                this.host.traceRouter('diary-skipped', { triggerId: job.trigger.id, code: 'MYFISH_CORE_MISSING' }); return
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
            const sourceState = this.host.memoryAuthority?.sourceState(row.inbound_id)
            const ownerBinding = this.host.memoryAuthority?.currentOwner()
            const canonical = this.host.memoryAuthority?.canonicalInbound({ data: { id: inboundMessageId } })
            const receive = this.host.store.channelReceive.get(row.inbound_id)
            const receivedAt = new Date(receive?.received_at_ms ?? NaN)
            const ownerPrivate = (audience: unknown): boolean => typeof audience === 'object' && audience !== null
                && (audience as { kind?: unknown }).kind === 'owner_private'
            const metaAudience = typeof meta?.audience === 'object' && meta.audience !== null
                ? (meta.audience as { kind?: unknown }).kind
                : undefined
            let learningEnabled = false
            try { learningEnabled = this.host.personaLearningEnabledSource?.() === true } catch { learningEnabled = false }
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
                            const current = this.host.memoryAuthority?.currentOwner()
                            return this.host.personaLearningEnabledSource?.() === true && this.host.channelPolicyHealthy
                                && !this.host.admission.state(MYFISH_POLICY_SCOPE).denied && !this.host.admission.state(job.scope).denied
                                && current?.ok === true && current.owner_id === owner && current.policy_epoch === ownerBinding.policy_epoch
                        } catch { return false }
                    },
                    is_source_current: (ref: SourceRef): boolean => {
                        try {
                            const state = this.host.memoryAuthority?.sourceState(ref.id)
                            const receipt = this.host.store.channelReceive.get(ref.id)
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
            if (result.ok) this.host.traceRouter('diary-observed', details)
            else this.host.traceRouter('diary-skipped', details)
        } catch (error) {
            // The send is already queued/committed; ingestion errors never rethrow into or revise the reply.
            this.host.traceRouter('diary-failed', { triggerId: job.trigger.id, error: String(error) })
        }
    }

    /** R4 §6.2: durable binding for the user message that carried one real inbound (no row, no capture). */
    recordInboundCapture(messageId: string, trigger: Trigger, audience: 'group' | 'private' | 'task'): void {
        if (!trigger.human) return
        // The channel-receive row is the independent proof retained by the intake; without it no binding is created.
        if (this.host.store.channelReceive.get(trigger.id) === undefined) return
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
        this.host.store.set(`${CAPTURE_INBOUND_PREFIX}${messageId}`, row)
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
                this.host.store.channelReceive.get(trigger.id))
            if (sourceMeta !== null) this.rememberCanonicalSourceMeta(sourceMeta)
        } catch {
            // Existing capture remains unchanged; missing source metadata means maintenance authorization denies.
        }
    }

    /** R4 §6.2 / D8: durable binding from one assistant tool message to every Outbox intent it actually produced. */
    recordSentCapture(messageId: string, intentIds: string | readonly string[], channel: ChannelRef, kind: DialogueJob['kind']): void {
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
        this.host.store.set(`${CAPTURE_SENT_PREFIX}${messageId}`, row)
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
    inboundCaptureRow(messageId: string): (InboundCaptureRow & { readonly text: string }) | null {
        const row = this.host.store.get<InboundCaptureRow>(`${CAPTURE_INBOUND_PREFIX}${messageId}`)
        if (row === undefined || row.schema_version !== 1 || typeof row.inbound_id !== 'string') return null
        const trigger = this.host.store.triggers.get(row.inbound_id)
        return trigger === undefined ? null : { ...row, text: trigger.text }
    }

    /** Marks one opened role session as Dialogue so an assistant final there may wait for its Outbox binding. */
    recordDialogueSession(sessionId: string, audience: 'group' | 'private' | 'task'): void {
        const contract = audience === 'private' ? 'owner_private' : audience === 'group' ? 'group' : 'task_private'
        const row: DialogueSessionRow = { schema_version: 1, audience: contract, opened_at: new Date().toISOString() }
        this.host.store.set(`${CAPTURE_DIALOGUE_PREFIX}${sessionId}`, row)
        this.pruneCaptureBindings(CAPTURE_DIALOGUE_PREFIX)
    }

    dialogueSessionRow(sessionId: string): DialogueSessionRow | null {
        const row = this.host.store.get<DialogueSessionRow>(`${CAPTURE_DIALOGUE_PREFIX}${sessionId}`)
        return row === undefined || row.schema_version !== 1 ? null : row
    }
    /**
     * The trusted memory scope of one role session. Group sessions get exactly
     * one peer (`qq-group-<id>`) and no self root; private sessions get self and
     * no peer; task sessions are marked `none` so the memory plugin stays out.
     */
    recordMemoryScope(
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
        this.host.store.set(`${MEMORY_SCOPE_PREFIX}${sessionId}`, row)
        this.pruneCaptureBindings(MEMORY_SCOPE_PREFIX)
    }
    memoryScopeRow(sessionId: string): AuthorityMemoryScope | null {
        const row = this.host.store.get<MemoryScopeRow>(`${MEMORY_SCOPE_PREFIX}${sessionId}`)
        if (row === undefined || row.schema_version !== 1) return null
        if (row.kind === 'none') return Object.freeze({ kind: 'none' as const })
        if (row.kind !== 'scoped' || typeof row.allow_self !== 'boolean' || !Array.isArray(row.peer_ids)) return null
        // A global policy deny closes every live memory view, including private.
        if (this.host.admission.state(MYFISH_POLICY_SCOPE).denied) {
            return Object.freeze({ kind: 'none' as const })
        }
        // A revoked group must not keep a live memory view, even if its old
        // Agent Session/plugin state is still resident in this process.
        if (typeof row.scope_id === 'string' && this.host.admission.state(row.scope_id).denied) {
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

    sentCaptureRow(messageId: string): string | readonly string[] | null {
        const row = this.host.store.get<SentCaptureRow>(`${CAPTURE_SENT_PREFIX}${messageId}`)
        if (row === undefined || row.schema_version !== 1) return null
        if (Array.isArray(row.intent_ids) && row.intent_ids.length > 0
            && row.intent_ids.every(intentId => typeof intentId === 'string' && intentId !== '')) {
            return Object.freeze([...row.intent_ids])
        }
        return typeof row.intent_id === 'string' && row.intent_id !== '' ? row.intent_id : null
    }

    pruneCaptureBindings(prefix: string): void {
        const keys = this.host.store.keys(prefix)
        if (keys.length <= CAPTURE_BINDING_LIMIT) return
        for (const key of keys.slice(0, keys.length - CAPTURE_BINDING_LIMIT)) this.host.store.delete(key)
    }

    /**
     * #79 T04/D4: the first Dialogue user message of a same-audience human ticket (delayed ack, fast-path
     * result_delivery or a same-audience task notice) becomes that origin's canonical inbound binding exactly once.
     * Cross-audience `taskChannel` tickets are skipped, and this never uses `captureInbound`, so owner-diary
     * observation stays limited to plain `reply` chat turns.
     */
    bindTicketDialogueInbound(job: DialogueJob, messageId: string): void {
        try {
            const ticketId = job.captureOriginTicketId ?? job.ticketId
            if (ticketId === undefined) return
            const ticket = this.host.store.tickets.get(ticketId)
            if (ticket === undefined) return
            const origin = this.host.store.triggers.get(ticket.origin.triggerId)
            if (origin === undefined || origin.human !== true) return
            const channel = job.channel ?? origin.channel
            if (!this.sameAudienceTicketReply(origin, ticket, channel)) return
            const audience = origin.channel?.address.kind
            if (audience !== 'group' && audience !== 'private') return
            if (this.inboundCaptureBound(origin.id)) return
            this.recordInboundCapture(messageId, origin, audience)
        } catch (error) {
            this.host.traceRouter('ticket-inbound-capture-failed', { triggerId: job.trigger.id, error: taskErrorCode(error) })
        }
    }
}
