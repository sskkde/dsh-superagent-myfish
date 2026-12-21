import { createHash } from 'node:crypto'

export interface ProfileInputs {
    readonly router_required: readonly string[]
    readonly principal_grant: readonly string[]
    readonly role_allowed: readonly string[]
    readonly ticket_mandate: readonly string[]
    readonly current_state: readonly string[]
}

export interface ToolProfile {
    readonly tools: readonly string[]
    readonly hash: string
}

export interface GuardContext {
    readonly policyEpoch: number
    readonly expectedEpoch: number
    readonly admissionDenied: boolean
    readonly terminal: boolean
    readonly argsDigest: string
    readonly expectedArgsDigest: string
    readonly expectedArgsDigests?: ReadonlySet<string>
    readonly dispatchCount: number
    readonly maxDispatches: number
    readonly elapsedMs: number
    readonly maxElapsedMs: number
}

export interface CallGuard {
    check(context: GuardContext): string | undefined
}

export interface ToolHost {
    readonly tools: {
        restrict(filter: { allow?: readonly string[]; deny?: readonly string[] }): () => void
        /** RC2 passes a ToolExecution whose tool name is `name`; older call sites used `tool`, so both are accepted. */
        guard(guard: (execution: { tool?: string; name?: string; arguments?: unknown }) => string | undefined): () => void
        /** Names of the tools this scope can currently inherit; restrict() rejects names that are absent. */
        schemas?(scope?: string): readonly { name: string }[]
    }
}

/**
 * Resolve a tool-supplied relative path inside a trusted workspace root (R2 §8.3/UT12): the root is identified by an id
 * the host owns, never by the model; `..`, absolute paths, NUL bytes and symlink escapes are refused. The caller passes
 * the realpath function so tests and production share one implementation and the target check is the same object the
 * authorization check approved.
 */
export function resolveWorkspacePath(
    root: string,
    candidate: unknown,
    options: { realpath?: (path: string) => string; isFile?: (path: string) => boolean } = {},
): { ok: true; path: string } | { ok: false; code: string } {
    if (typeof candidate !== 'string' || candidate === '') return { ok: false, code: 'PATH_EMPTY' }
    if (candidate.includes('\0')) return { ok: false, code: 'PATH_NUL' }
    if (candidate.startsWith('/') || /^[a-zA-Z]:/.test(candidate)) return { ok: false, code: 'PATH_ABSOLUTE' }
    const segments = candidate.split(/[\\/]/)
    if (segments.some(segment => segment === '..')) return { ok: false, code: 'PATH_TRAVERSAL' }
    if (segments.some(segment => segment === '.' || segment === '')) return { ok: false, code: 'PATH_NOT_NORMALIZED' }
    const joined = `${root.replace(/\\/g, '/')}/${segments.join('/')}`
    const real = options.realpath ?? (path => path)
    let resolved: string
    let base: string
    try {
        resolved = real(joined)
        base = real(root)
    } catch {
        return { ok: false, code: 'PATH_UNKNOWN' }
    }
    if (resolved !== base && !resolved.startsWith(`${base}/`)) return { ok: false, code: 'PATH_ESCAPES_ROOT' }
    if (options.isFile !== undefined && !options.isFile(resolved)) return { ok: false, code: 'PATH_NOT_A_FILE' }
    return { ok: true, path: resolved }
}

/** A stable digest of one call's arguments, so a guard can tell "same approval" from "changed arguments". */
export function digestOf(value: unknown): string {
    return createHash('sha256').update(JSON.stringify(value ?? null), 'utf8').digest('hex').slice(0, 32)
}

export const GUARD_CODES = {
    state: 'GUARD_STATE_UNAVAILABLE',
    policyEpoch: 'POLICY_EPOCH_STALE',
    admission: 'SCOPE_DENIED',
    terminal: 'TICKET_TERMINAL',
    args: 'ARGS_MISMATCH',
    triggerNotInActiveBatch: 'TRIGGER_NOT_IN_ACTIVE_BATCH',
    dispatch: 'DISPATCH_BUDGET_EXCEEDED',
    elapsed: 'TIME_BUDGET_EXCEEDED',
} as const

function sha256(text: string): string {
    return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** Intersect all authority layers, canonicalize the resulting tool set, and fingerprint it. */
export function computeProfile(inputs: ProfileInputs): ToolProfile {
    const required = new Set(inputs.router_required)
    const granted = new Set(inputs.principal_grant)
    const role = new Set(inputs.role_allowed)
    const mandate = new Set(inputs.ticket_mandate)
    const current = new Set(inputs.current_state)
    const tools = [...required]
        .filter(name => granted.has(name) && role.has(name) && mandate.has(name) && current.has(name))
        .sort()
    return Object.freeze({ tools: Object.freeze(tools), hash: sha256(JSON.stringify(tools)).slice(0, 16) })
}

/** Pure, monotone fail-closed check for the current policy and dispatch budgets. */
export function profileGuard(context: GuardContext): string | undefined {
    if (context.policyEpoch !== context.expectedEpoch) return GUARD_CODES.policyEpoch
    if (context.admissionDenied) return GUARD_CODES.admission
    if (context.terminal) return GUARD_CODES.terminal
    if (context.expectedArgsDigests !== undefined) {
        if (!context.expectedArgsDigests.has(context.argsDigest)) return GUARD_CODES.triggerNotInActiveBatch
    } else if (context.argsDigest !== context.expectedArgsDigest) {
        return GUARD_CODES.args
    }
    // Budget is consumed before the body runs; with a per-call reservation the current count is the already-reserved one.
    if (context.dispatchCount >= context.maxDispatches) return GUARD_CODES.dispatch
    if (context.elapsedMs > context.maxElapsedMs) return GUARD_CODES.elapsed
    return undefined
}

/**
 * The live facts one call must be checked against (§8.3: every real invocation re-reads the current authorization,
 * epoch, ticket state and budgets). A profile guard without these facts cannot decide, so it denies — a missing
 * runtime state is a missing capability, never an implicit allow.
 */
export interface ToolRuntimeState {
    /** Atomically reserve one real dispatch; absent means the caller cannot prove its budget (fail closed). */
    reserveDispatch?(toolName: string): boolean | string
    /** Records a bounded refusal code without arguments or tool results. */
    onRefusal?(toolName: string, reason: string): void
    expectedEpoch(): number
    admissionDenied(): boolean
    terminal(): boolean
    expectedArgsDigest(): string
    /** Active argument digests for the current Brain batch; takes precedence over the single-operation digest. */
    expectedArgsDigests?(): ReadonlySet<string>
    /**
     * Projects the actual call arguments onto the operation the Router approved (e.g. the bound trigger id for a
     * decision tool whose payload is the decider's own). Omitted means the digest covers the raw arguments.
     */
    projectArguments?(toolName: string, args: unknown): unknown
    dispatchCount(): number
    maxDispatches(): number
    elapsedMs(): number
    maxElapsedMs(): number
}

interface RuntimeExecution {
    readonly tool?: string
    readonly name?: string
    readonly arguments?: unknown
}

/**
 * Install both the inherited tool filter and an invocation guard. The guard is also
 * necessary for scope-local tools, which a DSH scoped restrict() intentionally does not filter.
 */
export function installProfile(
    agentCtx: ToolHost,
    profile: ToolProfile,
    expected: { argsDigest: string; policyEpoch: number; ticketId: string },
    state?: ToolRuntimeState,
    options: { scopeLocal?: readonly string[] } = {},
): () => void {
    const allowed = new Set(profile.tools)
    const bound = Object.freeze({ ...expected })
    // RC2 restrict() throws on names that are not currently registered globally. A profile naming a capability this
    // build does not expose must narrow to what exists (§8.3: missing capability ends the decision, it never widens it);
    // the guard below still refuses every name outside the profile.
    const known = agentCtx.tools.schemas === undefined
        ? undefined
        : new Set(agentCtx.tools.schemas().map(schema => schema.name))
    // 名字存在但当前构建没有 → 明确的"能力不可用"信号（Router 据此重评），绝不静默降级成"少几个工具继续跑"。
    // A profile may also name tools this scope registers itself (scope-local): `restrict` cannot filter them, so they are
    // excluded from the inherited filter and remain covered by the per-call guard below.
    const local = new Set(options.scopeLocal ?? [])
    if (known !== undefined) {
        const missing = [...allowed].filter(name => !known.has(name) && !local.has(name))
        if (missing.length > 0) throw new Error(`PROFILE_TOOL_UNAVAILABLE: ${missing.join(', ')}`)
    }
    const restrictable = [...allowed].filter(name => known === undefined || known.has(name)).sort()
    const disposeRestrict = agentCtx.tools.restrict({ allow: restrictable })
    let disposeGuard: (() => void) | undefined
    let disposed = false
    try {
        disposeGuard = agentCtx.tools.guard(execution => {
            const runtime = execution as RuntimeExecution
            // RC2 的执行对象用 `name`；早期调用点用 `tool`。两者都接受，缺失即拒绝（不猜）。
            const toolName = runtime.tool ?? runtime.name
            const refuse = (reason: string): string => {
                try { state?.onRefusal?.(typeof toolName === 'string' ? toolName : '<unknown>', reason) } catch { /* tracing never affects the guard */ }
                return reason
            }
            if (typeof toolName !== 'string' || toolName === '') return refuse('TOOL_NOT_IN_PROFILE')
            if (!allowed.has(toolName)) return refuse('TOOL_NOT_IN_PROFILE')
            if (state === undefined) return refuse(GUARD_CODES.state)
            // The arguments of THIS call must still match what the approval/mandate covered.
            // 没有参数就无法证明"还是同一操作"：按空参数集计算，让 expectedArgsDigest 的比较自己决定放行与否。
            const projected = state.projectArguments?.(toolName, runtime.arguments)
            const argsDigest = digestOf(projected ?? runtime.arguments ?? {})
            const expectedArgsDigests = state.expectedArgsDigests?.()
            const verdict = profileGuard({
                policyEpoch: bound.policyEpoch,
                expectedEpoch: state.expectedEpoch(),
                admissionDenied: state.admissionDenied(),
                terminal: state.terminal(),
                argsDigest,
                // Legacy hosts retain single-digest validation; batch hosts validate only against the active set.
                expectedArgsDigest: expectedArgsDigests === undefined ? state.expectedArgsDigest() : bound.argsDigest,
                ...(expectedArgsDigests === undefined ? {} : { expectedArgsDigests }),
                dispatchCount: state.dispatchCount(),
                maxDispatches: state.maxDispatches(),
                elapsedMs: state.elapsedMs(),
                maxElapsedMs: state.maxElapsedMs(),
            })
            if (verdict !== undefined) return refuse(verdict)
            // Reserve the dispatch atomically before the tool body runs; a failed reservation is a bounded refusal code.
            if (state.reserveDispatch === undefined) return refuse(GUARD_CODES.dispatch)
            const reservation = state.reserveDispatch(toolName)
            return reservation === true ? undefined : refuse(typeof reservation === 'string' ? reservation : GUARD_CODES.dispatch)
        })
    } catch (error) {
        disposeRestrict()
        throw error
    }
    return () => {
        if (disposed) return
        disposed = true
        disposeGuard?.()
        disposeRestrict()
    }
}
