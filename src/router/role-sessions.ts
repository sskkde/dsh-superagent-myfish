import { createHash } from 'node:crypto'
import type { AssembleContext } from '@deepseek-ai/dsh-system-prompt'
import { cwd } from 'node:process'
import { installProfile, type ToolHost } from './tool-profile.ts'

export type RoleName = 'brain' | 'dialogue' | 'worker'

export interface RoleSnapshot {
    readonly revision: string
    readonly personaRevision: string
    readonly diaryRevision: string
    readonly moodRevision: string
    readonly sections: readonly { readonly id: string; readonly text: string }[]
    /** R4: Dialogue-only diary projection (Worker/Brain never carry it); absent until the core provides one. */
    readonly diary?: readonly { readonly at: string; readonly text: string }[]
    /** R4: mood stays `null` while P1 mood is off; a value would mean the mood engine shipped. */
    readonly moodAsOf?: string | null
    /** Internal provenance-only dependencies for E03 fencing; never rendered into a prompt section. */
    readonly personaSources?: readonly { readonly ref: { readonly id: string; readonly revision: string; readonly generation: number; readonly audience: 'group' | 'owner_private' | 'task_private'; readonly purpose: string }; readonly owner: string; readonly policy_epoch: number }[]
}

export interface RoleOpenInput {
    readonly logicalSessionId: string
    readonly role: RoleName
    readonly purpose: string
    readonly generation: number
    readonly audience: 'group' | 'private' | 'task'
    /** Trusted group/thread id for a group session; never a model- or prompt-supplied value. */
    readonly groupId?: string | null
    readonly taskRef?: string
    readonly at: string
}

export interface RoleHandle {
    readonly key: string
    readonly role: RoleName
    readonly generation: number
    readonly snapshotRevision: string
    readonly personaRevision: string
    readonly profileHash: string
    readonly agentSessionId: string
    readonly fenced: boolean
}

export interface RoleSessionHost {
    readonly agents: {
        create(options: unknown): Promise<{ agent?: unknown; dispose?: () => Promise<void> | void }>
    }
    snapshot(input: { role: RoleName; audience: 'group' | 'private' | 'task'; at: string }): RoleSnapshot
    /** Bind active Persona provenance to the consumer generation; metadata only, never prompt text. */
    bindPersonaSources?(logicalSessionId: string, sources: NonNullable<RoleSnapshot['personaSources']>): boolean | void
    /**
     * The tool profile of ONE session, chosen from its trusted purpose (R3 §3.1): a Brain decision turn and a Brain
     * task-execution round share the role but never the surface. `undefined` means the host installs its own (already
     * tested) surface instead.
     */
    profile(input: Pick<RoleOpenInput, 'role' | 'purpose' | 'taskRef'>): { tools: readonly string[]; hash: string } | undefined
    /** Optional host decoration inside setup, before the profile is installed (product prompts/tools for the legacy roles). */
    decorate?(agentCtx: unknown, agent: unknown, input: RoleOpenInput): void | Promise<void>
    /** Tools this scope registers itself, which a profile may name although the inherited registry does not know them. */
    scopeLocal?(input: Pick<RoleOpenInput, 'role' | 'purpose' | 'taskRef'>): readonly string[]
    /** The session id the host needs for this role (defaults to a deterministic role id). */
    sessionId?(input: RoleOpenInput): string
    /** Register trusted per-session facts before the Agent is created; throwing aborts the open. */
    beforeOpen?(agentSessionId: string, input: RoleOpenInput): void
    /** Model route for a role (a fake route in the batch harness); omitted means the host's default route. */
    agentOptions?(role: RoleName): Record<string, unknown>
    /**
     * Live Router facts the per-call guard re-reads. They are REQUIRED: a role session without a live authority source
     * cannot be assembled (the Router is the single owner of policy epoch, admission and budgets — §8.2/§8.3). A host
     * that cannot supply them fails closed instead of running with "everything allowed" defaults.
     */
    /** Atomically reserve one real dispatch for `logicalSessionId`; a string is a bounded refusal code. */
    reserveDispatch?(logicalSessionId: string, toolName: string): boolean | string
    /** Persist a bounded tool refusal for task-execution sessions; implementations must not include args or output. */
    toolRefused?(logicalSessionId: string, toolName: string, reason: string): void
    admissionDenied(logicalSessionId: string, admittedGeneration?: number): boolean
    terminal(logicalSessionId: string): boolean
    dispatchCount(logicalSessionId: string): number
    maxDispatches(logicalSessionId?: string): number
    elapsedMs(logicalSessionId: string): number
    maxElapsedMs(): number
    /**
     * Digest of the arguments the Router approved for the operation this role is about to run. The Router owns it (it is
     * the same digest an Approval binds), so a call whose arguments drift away from the approved operation is refused.
     */
    expectedArgsDigest(logicalSessionId: string): string
    /**
     * R3 §3.1: projects the actual call arguments onto the operation the Router approved (e.g. the bound trigger id for a
     * decision tool, or the bound task for the executor tools). Forwarded into the per-call guard; without it the guard
     * would compare the RAW arguments against the approved operation's digest and refuse every call of a tool whose
     * payload is the model's own.
     */
    projectArguments?(toolName: string, args: unknown): unknown
    /** The Router's current policy epoch; a role session assembled under a stale epoch must not run. */
    policyEpoch(logicalSessionId: string): number
}

interface RoleAgentContext extends ToolHost {
    readonly systemPrompt: {
        section(input: { name: string; order: number; text: string | ((context: AssembleContext) => string); interpolate?: boolean }): () => void
    }
}

interface RoleRecord {
    handle: RoleHandle
    /** Mutable only between serialized outer role turns; the callback reads this fixed persona projection per assembly. */
    personaPin: { revision: string; text: string; sourceValid: boolean }
    disposeAgent?: () => Promise<void> | void
    disposers: (() => void)[]
    fenceReason?: string
}

function digest(value: unknown): string {
    return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex')
}

/**
 * Cache key of a role handle (R2 §8.4): role, purpose, audience, task reference and generation all participate, so the same
 * logical session asking with a different audience or task can never be handed the previous transcript.
 */
function roleKey(input: RoleOpenInput): string {
    return JSON.stringify([input.logicalSessionId, input.role, input.purpose, input.generation, input.audience, input.taskRef ?? null])
}

function personaBehaviorText(snapshot: RoleSnapshot): string {
    return snapshot.sections.find((section) => section.id === 'persona-behavior')?.text ?? ''
}

function personaBehaviorOrder(snapshot: RoleSnapshot): number {
    const before = snapshot.sections.findIndex((section) => section.id === 'diary' || section.id === 'expression-samples')
    return before < 0 ? snapshot.sections.length : Math.max(0, before - 0.5)
}

function releaseAll(disposers: (() => void)[]): void {
    let firstError: unknown
    for (const dispose of disposers.splice(0).reverse()) {
        try { dispose() } catch (error) { firstError ??= error }
    }
    if (firstError !== undefined) throw firstError
}

function releaseAllQuietly(disposers: (() => void)[]): void {
    for (const dispose of disposers.splice(0).reverse()) {
        try { dispose() } catch { /* The create() scope also rolls back setup effects. */ }
    }
}

/** Owns isolated, generation-fenced role sessions created by the host Agent API. */
export class RoleSessions {
    readonly #records = new Map<string, RoleRecord>()
    readonly #opening = new Map<string, Promise<RoleHandle>>()
    readonly #fenced = new Map<string, string>()
    readonly #host: RoleSessionHost
    readonly #now: () => string
    readonly #idFactory: (input: RoleOpenInput) => string

    constructor(host: RoleSessionHost, options: { now?: () => string; idFactory?: (input: RoleOpenInput) => string } = {}) {
        this.#host = host
        this.#now = options.now ?? (() => new Date().toISOString())
        // The DSH Session id must separate every dimension the cache key separates, taskRef included: two tasks sharing a
        // logical conversation/role must never share a transcript (R2 §8.4).
        this.#idFactory = options.idFactory ?? (input => host.sessionId?.(input)
            ?? `role-${digest([input.logicalSessionId, input.role, input.purpose, input.generation, input.audience, input.taskRef ?? null]).slice(0, 24)}`)
    }

    async open(input: RoleOpenInput): Promise<RoleHandle> {
        const key = roleKey(input)
        if (this.#fenced.has(key)) throw new Error('ROLE_SESSION_FENCED')
        // Pin a fresh immutable snapshot before every serialized outer turn. Only a published Persona revision refreshes
        // the scoped dynamic section; Diary/content changes do not fork or replace the existing role transcript.
        const snapshot = this.#host.snapshot({ role: input.role, audience: input.audience, at: input.at })
        const hasPersonaText = snapshot.sections.some((section) => section.id === 'persona-behavior')
        const personaSources = snapshot.personaSources
        const sourceValid = personaSources === undefined
            ? !hasPersonaText
            : (this.#host.bindPersonaSources?.(input.logicalSessionId, personaSources) ?? personaSources.length === 0)
        const existing = this.#records.get(key)
        if (existing) {
            if (existing.handle.fenced) throw new Error('ROLE_SESSION_FENCED')
            if (existing.personaPin.revision !== snapshot.personaRevision || existing.personaPin.sourceValid !== sourceValid) {
                existing.personaPin.revision = snapshot.personaRevision
                existing.personaPin.sourceValid = sourceValid
                existing.personaPin.text = sourceValid ? personaBehaviorText(snapshot) : ''
                existing.handle = Object.freeze({ ...existing.handle, snapshotRevision: snapshot.revision, personaRevision: snapshot.personaRevision })
            }
            return existing.handle
        }
        const pending = this.#opening.get(key)
        if (pending) {
            await pending
            // The first open may have waited for host setup. Recheck both the revision and source policy now.
            return this.open(input)
        }
        const opening = Promise.resolve().then(() => this.#create(input, key, snapshot, sourceValid))
        this.#opening.set(key, opening)
        try {
            const opened = await opening
            if (this.#fenced.has(key)) throw new Error('ROLE_SESSION_FENCED')
            return opened.personaRevision === snapshot.personaRevision ? opened : this.open(input)
        } finally {
            if (this.#opening.get(key) === opening) this.#opening.delete(key)
        }
    }

    current(key: string): RoleHandle | undefined {
        const handle = this.#records.get(key)?.handle
        return handle && !handle.fenced ? handle : undefined
    }

    fence(key: string, reason: string): void {
        this.#fenced.set(key, reason)
        const record = this.#records.get(key)
        if (!record || record.handle.fenced) return
        record.handle = Object.freeze({ ...record.handle, fenced: true })
        record.fenceReason = reason
    }

    /**
     * Fences every record of one logical session (any role, purpose, generation or audience). Used when the
     * authority for the session's scope is revoked (E03): the live transcripts of that scope may not be
     * reused; the next `open` at a bumped generation builds a fresh session. Returns the fenced count.
     */
    fenceLogicalSession(logicalSessionId: string, reason: string): number {
        let fenced = 0
        for (const [key, record] of this.#records) {
            let owner: string | undefined
            try { owner = (JSON.parse(key) as [string, ...unknown[]])[0] } catch { continue }
            if (owner !== logicalSessionId) continue
            this.#fenced.set(key, reason)
            if (!record.handle.fenced) {
                record.handle = Object.freeze({ ...record.handle, fenced: true })
                record.fenceReason = reason
                fenced++
            }
        }
        for (const key of this.#opening.keys()) {
            let owner: string | undefined
            try { owner = (JSON.parse(key) as [string, ...unknown[]])[0] } catch { continue }
            if (owner === logicalSessionId && !this.#fenced.has(key)) {
                this.#fenced.set(key, reason)
                fenced++
            }
        }
        return fenced
    }

    async dispose(key: string): Promise<void> {
        const pending = this.#opening.get(key)
        if (pending && !this.#records.has(key)) {
            try { await pending } catch { /* The pending create may have been denied by a concurrent fence. */ }
        }
        const record = this.#records.get(key)
        if (!record) { this.#fenced.delete(key); return }
        this.#records.delete(key)
        let firstError: unknown
        try { releaseAll(record.disposers) } catch (error) { firstError = error }
        try { await record.disposeAgent?.() } catch (error) { firstError ??= error }
        this.#fenced.delete(key)
        if (firstError !== undefined) throw firstError
    }

    keys(): readonly string[] {
        return Object.freeze([...this.#records.keys()])
    }

    async #create(input: RoleOpenInput, key: string, snapshot: RoleSnapshot, sourceValid: boolean): Promise<RoleHandle> {
        const profile = this.#host.profile({ role: input.role, purpose: input.purpose, taskRef: input.taskRef })
        const agentSessionId = this.#idFactory(input)
        if (!agentSessionId) throw new Error('ROLE_AGENT_SESSION_ID_EMPTY')
        const disposers: (() => void)[] = []
        const personaPin = { revision: snapshot.personaRevision, text: sourceValid ? personaBehaviorText(snapshot) : '', sourceValid }
        const pinnedBehavior = (): string => {
            // An active Agent must not assemble another request on a generation fenced by source revocation.
            if (this.#fenced.has(key)) throw new Error('ROLE_SESSION_FENCED')
            return personaPin.text
        }
        let setupReady = false
        const expected = {
            // 没有 Router 提供的"本次操作参数摘录"时，退回会话身份摘要会让每次真实调用都被拒（fail closed 的正确方向），
            // 因此宿主必须显式提供；缺读取器时上面的循环已经抛 ROLE_HOST_MISSING_LIVE_STATE。
            argsDigest: this.#host.expectedArgsDigest(input.logicalSessionId),
            policyEpoch: this.#host.policyEpoch(input.logicalSessionId),
            ticketId: input.taskRef ?? input.logicalSessionId,
        }
        const setup = async (rawAgentCtx: unknown, rawAgent: unknown) => {
            const agentCtx = rawAgentCtx as RoleAgentContext
            try {
                let personaSectionRegistered = false
                snapshot.sections.forEach((section, index) => {
                    if (section.id === 'persona-behavior') {
                        personaSectionRegistered = true
                        disposers.push(agentCtx.systemPrompt.section({
                            name: `dsh-role-${input.role}-persona-behavior`,
                            order: index,
                            text: pinnedBehavior,
                            interpolate: false,
                        }))
                    } else {
                        disposers.push(agentCtx.systemPrompt.section({
                            name: `dsh-role-${input.role}-${section.id}`,
                            order: index,
                            text: section.text,
                            interpolate: false,
                        }))
                    }
                })
                if (!personaSectionRegistered) {
                    // Register an empty provider too: a first future Persona revision can be projected without replacing
                    // the role/session, while each open pins the provider to that turn's one immutable snapshot.
                    disposers.push(agentCtx.systemPrompt.section({
                        name: `dsh-role-${input.role}-persona-behavior`,
                        order: personaBehaviorOrder(snapshot),
                        text: pinnedBehavior,
                        interpolate: false,
                    }))
                }
                // 宿主自己的产品装修（现有 Prompt/工具面）先装，再由 profile 的 restrict/guard 收窄。
                if (this.#host.decorate !== undefined) await this.#host.decorate(agentCtx, rawAgent, input)
                // 每次真实调用都对着这一轮的实时状态重新核（§8.3）；没有实时状态就拒绝，绝不 fail-open。
                const host = this.#host
                for (const reader of ['admissionDenied', 'terminal', 'dispatchCount', 'maxDispatches', 'elapsedMs', 'maxElapsedMs', 'expectedArgsDigest', 'policyEpoch'] as const) {
                    if (typeof host[reader] !== 'function') throw new Error(`ROLE_HOST_MISSING_LIVE_STATE:${reader}`)
                }
                if (profile !== undefined) {
                    disposers.push(installProfile(agentCtx, profile, expected, {
                        expectedEpoch: () => host.policyEpoch(input.logicalSessionId),
                        admissionDenied: () => host.admissionDenied(input.logicalSessionId, input.generation),
                        terminal: () => host.terminal(input.logicalSessionId),
                        // 每次调用都读当前授权摘要，不是装配时的快照（R2 §8.3）。
                        expectedArgsDigest: () => host.expectedArgsDigest(input.logicalSessionId),
                        // R3 §3.1: the host's projection reaches the guard — the approved operation, not the raw payload, is what
                        // the digest binds (a decision tool's payload is the decider's own; a task round's payload is the task).
                        projectArguments: (toolName, args) => host.projectArguments?.(toolName, args),
                        dispatchCount: () => host.dispatchCount(input.logicalSessionId),
                        maxDispatches: () => host.maxDispatches(input.logicalSessionId),
                        elapsedMs: () => host.elapsedMs(input.logicalSessionId),
                        maxElapsedMs: () => host.maxElapsedMs(),
                        reserveDispatch: toolName => host.reserveDispatch?.(input.logicalSessionId, toolName) ?? false,
                        onRefusal: (toolName, reason) => host.toolRefused?.(input.logicalSessionId, toolName, reason),
                    }, { scopeLocal: host.scopeLocal?.({ role: input.role, purpose: input.purpose, taskRef: input.taskRef }) }))
                }
                setupReady = true
                return { commit: () => undefined }
            } catch (error) {
                releaseAllQuietly(disposers)
                throw error
            }
        }
        let created: Awaited<ReturnType<RoleSessionHost['agents']['create']>> | undefined
        try {
            this.#host.beforeOpen?.(agentSessionId, input)
            created = await this.#host.agents.create({
                sessionId: agentSessionId,
                meta: { cwd: cwd() },
                agentOptions: this.#host.agentOptions?.(input.role) ?? {},
                setup,
            })
            if (!setupReady) throw new Error('ROLE_SETUP_NOT_COMPLETED')
            if (this.#fenced.has(key)) throw new Error('ROLE_SESSION_FENCED')
            const handle: RoleHandle = Object.freeze({
                key,
                role: input.role,
                generation: input.generation,
                snapshotRevision: snapshot.revision,
                personaRevision: snapshot.personaRevision,
                profileHash: profile?.hash ?? 'host-surface',
                agentSessionId,
                fenced: false,
            })
            this.#records.set(key, { handle, personaPin, ...(created.dispose ? { disposeAgent: created.dispose } : {}), disposers })
            return handle
        } catch (error) {
            releaseAllQuietly(disposers)
            try { await created?.dispose?.() } catch { /* Preserve the setup/create failure. */ }
            throw error
        }
    }
}
