import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { Approvals } from '../src/router/approval.ts'
import { acceptApproval } from '../src/router/decide.ts'
import { Store } from '../src/app/store.ts'
import { record } from '../src/kv.ts'
import { GUARD_CODES, computeProfile, digestOf, installProfile, profileGuard, type CallGuard, type GuardContext, type ProfileInputs, type ToolHost } from '../src/router/tool-profile.ts'

const baseInputs: ProfileInputs = {
    router_required: ['read', 'write', 'read', 'search'],
    principal_grant: ['write', 'read', 'search'],
    role_allowed: ['read', 'write', 'search'],
    ticket_mandate: ['write', 'read'],
    current_state: ['read', 'write', 'admin'],
}

function validContext(overrides: Partial<GuardContext> = {}): GuardContext {
    return {
        policyEpoch: 4,
        expectedEpoch: 4,
        admissionDenied: false,
        terminal: false,
        argsDigest: 'digest-a',
        expectedArgsDigest: 'digest-a',
        dispatchCount: 0,
        maxDispatches: 2,
        elapsedMs: 10,
        maxElapsedMs: 100,
        ...overrides,
    }
}

/** Conservative live state for the guard; every field is an accessor because the guard re-reads it per call. */
function liveState(overrides: Partial<Record<'expectedEpoch' | 'admissionDenied' | 'terminal' | 'expectedArgsDigest' | 'dispatchCount' | 'maxDispatches' | 'elapsedMs' | 'maxElapsedMs', unknown>> = {}) {
    const pick = <T>(key: string, fallback: T): T => (typeof overrides[key as keyof typeof overrides] === 'function'
        ? (overrides[key as keyof typeof overrides] as () => T)()
        : (overrides[key as keyof typeof overrides] as T ?? fallback))
    return {
        // R2 §8.3: a dispatch is reserved before the body runs; the default reserve always succeeds, budget tests override it.
        reserveDispatch: () => true,
        expectedEpoch: () => pick('expectedEpoch', 0),
        admissionDenied: () => pick('admissionDenied', false),
        terminal: () => pick('terminal', false),
        expectedArgsDigest: () => pick('expectedArgsDigest', 'args'),
        dispatchCount: () => pick('dispatchCount', 0),
        maxDispatches: () => pick('maxDispatches', 2),
        elapsedMs: () => pick('elapsedMs', 0),
        maxElapsedMs: () => pick('maxElapsedMs', 10_000),
    }
}

function fakeToolHost() {
    const filters: { allow?: readonly string[]; deny?: readonly string[] }[] = []
    const guards: ((execution: { tool?: string; name?: string; arguments?: unknown }) => string | undefined)[] = []
    const restrictDispose = vi.fn()
    const guardDispose = vi.fn()
    const host: ToolHost = {
        tools: {
            restrict: filter => { filters.push(filter); return restrictDispose },
            guard: guard => { guards.push(guard); return guardDispose },
        },
    }
    return { host, filters, guards, restrictDispose, guardDispose }
}

describe('R2 tool profiles and approvals', () => {
    it('[UT10-POS-01] intersects authority sets, fingerprints canonically, and guards scope-local tools', () => {
        const profile = computeProfile(baseInputs)
        expect(profile.tools).toEqual(['read', 'write'])
        expect(computeProfile(baseInputs).hash).toBe(profile.hash)
        expect(computeProfile({ ...baseInputs, current_state: ['read'] }).hash).not.toBe(profile.hash)
        expect(computeProfile({ ...baseInputs, current_state: [] }).tools).toEqual([])

        const fake = fakeToolHost()
        const live = liveState({ expectedEpoch: 7, expectedArgsDigest: digestOf({}) })
        const dispose = installProfile(fake.host, profile, { argsDigest: 'args-1', policyEpoch: 7, ticketId: 'ticket-1' }, live)
        expect(fake.filters).toEqual([{ allow: ['read', 'write'] }])
        const guard = fake.guards[0]
        if (!guard) throw new Error('installProfile did not register a guard')
        expect(guard({ tool: 'read' })).toBeUndefined()
        // This scope-local tool is outside the inherited restrict() surface; the explicit guard still rejects it.
        expect(guard({ tool: 'scope-local-tool' })).toBe('TOOL_NOT_IN_PROFILE')
        expect(guard({ tool: 'scope-local-tool' })).toBe('TOOL_NOT_IN_PROFILE')
        // 没有实时运行态就没有证据：已授权的工具也必须被拒（fail closed，不是 fail open）
        const noState = fakeToolHost()
        installProfile(noState.host, profile, { argsDigest: 'args-1', policyEpoch: 7, ticketId: 'ticket-1' })
        expect(noState.guards[0]?.({ tool: 'read' })).toBe(GUARD_CODES.state)
        dispose()
        dispose()
        expect(fake.guardDispose).toHaveBeenCalledOnce()
        expect(fake.restrictDispose).toHaveBeenCalledOnce()
    })

    it('[UT10-POS-02] projects a decision tool onto the trigger the Router bound, so its payload digest can match', () => {
        const fake = fakeToolHost()
        const name = 'brain_decide'
        const profile = computeProfile({ router_required: [name], principal_grant: [name], role_allowed: [name], ticket_mandate: [name], current_state: [name] })
        const live = {
            ...liveState({ expectedEpoch: 0, expectedArgsDigest: digestOf({ trigger_id: 't1' }) }),
            projectArguments: (tool: string, args: unknown) => tool === name ? { trigger_id: (args as { trigger_id?: unknown })?.trigger_id } : undefined
        }
        installProfile(fake.host, profile, { argsDigest: 'bound', policyEpoch: 0, ticketId: 't1' }, live)
        const guard = fake.guards[0]
        if (!guard) throw new Error('installProfile did not register a guard')
        // The decider may choose any kind/reason; only the trigger id it was asked to decide is bound by the Router.
        expect(guard({ tool: name, arguments: { trigger_id: 't1', kind: 'ignore', reason: 'plain chat' } })).toBeUndefined()
        expect(guard({ tool: name, arguments: { trigger_id: 't2', kind: 'ignore' } })).toBe(GUARD_CODES.args)
    })

    it('[UT10-NEG-01] rejects stale, mismatched, terminal, and over-budget calls monotonically', () => {
        expect(profileGuard(validContext({ policyEpoch: 5 }))).toBe(GUARD_CODES.policyEpoch)
        expect(profileGuard(validContext({ argsDigest: 'changed' }))).toBe(GUARD_CODES.args)
        expect(profileGuard(validContext({ terminal: true }))).toBe(GUARD_CODES.terminal)
        expect(profileGuard(validContext({ dispatchCount: 3 }))).toBe(GUARD_CODES.dispatch)

        const fake = fakeToolHost()
        let epoch = 9
        let terminal = false
        let dispatches = 0
        const state = liveState({
            expectedEpoch: () => epoch, terminal: () => terminal, dispatchCount: () => dispatches,
            expectedArgsDigest: digestOf({}), maxDispatches: 2,
        })
        installProfile(fake.host, { tools: ['read'], hash: 'hash' }, { argsDigest: 'expected-args', policyEpoch: 9, ticketId: 'ticket-9' }, state)
        const guard = fake.guards[0]
        if (!guard) throw new Error('installProfile did not register a guard')
        // 参数变了就拒（批准覆盖的是那一次具体调用）
        expect(guard({ tool: 'read', arguments: { path: 'other.md' } })).toBe(GUARD_CODES.args)
        expect(guard({ tool: 'read' })).toBeUndefined()
        epoch = 10
        expect(guard({ tool: 'read' })).toBe(GUARD_CODES.policyEpoch)
        epoch = 9
        terminal = true
        expect(guard({ tool: 'read' })).toBe(GUARD_CODES.terminal)
        terminal = false
        dispatches = 3
        expect(guard({ tool: 'read' })).toBe(GUARD_CODES.dispatch)
        dispatches = 0
        expect(guard({ tool: 'read' })).toBeUndefined()
        const deniedContext = validContext({ policyEpoch: 5 })
        expect(profileGuard(deniedContext)).toBe(GUARD_CODES.policyEpoch)
        expect(profileGuard(deniedContext)).toBe(GUARD_CODES.policyEpoch)
    })

    it('[UT11-POS-02] reports per-tool guard refusals without exposing call arguments', () => {
        const fake = fakeToolHost()
        const onRefusal = vi.fn()
        const profile = { tools: ['orchestrator_read'], hash: 'task-tools' }
        const state = {
            ...liveState({ expectedEpoch: 0, expectedArgsDigest: digestOf({}), maxDispatches: 2 }),
            projectArguments: () => ({}), reserveDispatch: vi.fn(() => 'TASK_REPORT_SLOT_RESERVED'), onRefusal
        }
        installProfile(fake.host, profile, { argsDigest: 'bound', policyEpoch: 0, ticketId: 'task-1' }, state)
        const guard = fake.guards[0]
        if (!guard) throw new Error('installProfile did not register a guard')
        expect(guard({ name: 'orchestrator_read', arguments: { resource: 'private/value' } })).toBe('TASK_REPORT_SLOT_RESERVED')
        expect(state.reserveDispatch).toHaveBeenCalledWith('orchestrator_read')
        expect(onRefusal).toHaveBeenCalledWith('orchestrator_read', 'TASK_REPORT_SLOT_RESERVED')
        expect(JSON.stringify(onRefusal.mock.calls)).not.toContain('private/value')
    })

    it('[UT11-POS-01] admits two dispatches, rejects the third, and enforces elapsed time', () => {
        const check: CallGuard = { check: profileGuard }
        // The count is the budget already reserved: 0 and 1 leave room for exactly two real dispatches.
        expect(check.check(validContext({ dispatchCount: 0 }))).toBeUndefined()
        expect(check.check(validContext({ dispatchCount: 1 }))).toBeUndefined()
        const third = validContext({ dispatchCount: 2 })
        expect(check.check(third)).toBe(GUARD_CODES.dispatch)
        expect(check.check(third)).toBe(GUARD_CODES.dispatch)
        expect(check.check(validContext({ elapsedMs: 101 }))).toBe(GUARD_CODES.elapsed)
    })

    it('[UT11-NEG-01] shares cumulative nested-call budget and rejects an epoch change', () => {
        const check: CallGuard = { check: profileGuard }
        const batchResults = [0, 1, 2].map(dispatchCount => check.check(validContext({ dispatchCount })))
        expect(batchResults).toEqual([undefined, undefined, GUARD_CODES.dispatch])
        expect(check.check(validContext({ policyEpoch: 5 }))).toBe(GUARD_CODES.policyEpoch)
    })

    it('[UT13-POS-01] consumes an exact event-bound approval only once, through the original durable authority', () => {
        const directory = mkdtempSync(join(tmpdir(), 'r2-approvals-'))
        const store = new Store(join(directory, 'orchestrator.sqlite'))
        try {
            // Approvals 没有自己的库：记录经原 Store（Ticket 账本同一 KV 权威）读写，重启后第二个实例看到同一状态。
            const authority = {
                get: (name: string) => store.get(record(name)), set: (name: string, value: unknown) => store.set(record(name), value),
                keys: (prefix: string) => store.keys(prefix)
            }
            const approvals = new Approvals({ authority, now: () => '2026-11-11T09:00:00.000Z', ttlMs: 60_000 })
            const request = approvals.request({
                ticketId: 'ticket-1', assignmentId: 'assignment-1', ownerEpoch: 1, action: 'write', argsDigest: 'digest-1',
                target: 'repo/main', audience: 'owner-private', scope: 'owner-private:20001', recipient: 'owner', manifestDigest: 'manifest-1', id: 'approval-1'
            })
            const proof = {
                replyRef: request.id, argsDigest: 'digest-1', target: 'repo/main', audience: 'owner-private', action: 'write',
                scope: 'owner-private:20001', recipient: 'owner', manifestDigest: 'manifest-1', ticketId: 'ticket-1', assignmentId: 'assignment-1', ownerEpoch: 1
            }
            const current = { ticketId: 'ticket-1', assignmentId: 'assignment-1', ownerEpoch: 1 }
            const consumed = acceptApproval({ approvals, approvalId: request.id, proof, current })
            expect(consumed).toMatchObject({ ok: true, request: { id: request.id, consumedAt: '2026-11-11T09:00:00.000Z' } })
            expect(approvals.consume(request.id, proof)).toEqual({ ok: false, code: 'APPROVAL_ALREADY_CONSUMED' })
            // 权威账本持久：同一 Store 上重建的 Approvals（重启语义）看到的就是已消费状态。
            const restarted = new Approvals({ authority, now: () => '2026-11-11T09:00:00.000Z', ttlMs: 60_000 })
            expect(restarted.consume(request.id, proof)).toEqual({ ok: false, code: 'APPROVAL_ALREADY_CONSUMED' })
        } finally { store.close(); rmSync(directory, { recursive: true, force: true }) }
    })

    it('[UT13-NEG-01] rejects orphaned, expired, revoked, mismatched, cross-ticket and stale-epoch approval proofs', () => {
        let now = '2026-11-11T09:00:00.000Z'
        const directory = mkdtempSync(join(tmpdir(), 'r2-approvals-neg-'))
        const store = new Store(join(directory, 'orchestrator.sqlite'))
        try {
            const authority = {
                get: (name: string) => store.get(record(name)), set: (name: string, value: unknown) => store.set(record(name), value),
                keys: (prefix: string) => store.keys(prefix)
            }
            const create = (id: string, ttlMs = 60_000) => {
                const approvals = new Approvals({ authority, now: () => now, ttlMs })
                const request = approvals.request({
                    ticketId: 'ticket-1', assignmentId: 'assignment-1', ownerEpoch: 1, action: 'write', argsDigest: 'digest-1',
                    target: 'repo/main', audience: 'owner-private', scope: 'owner-private:20001', recipient: 'owner', manifestDigest: 'manifest-1', id
                })
                return {
                    approvals, request, proof: {
                        replyRef: id, argsDigest: 'digest-1', target: 'repo/main', audience: 'owner-private', action: 'write',
                        scope: 'owner-private:20001', recipient: 'owner', manifestDigest: 'manifest-1', ticketId: 'ticket-1', assignmentId: 'assignment-1', ownerEpoch: 1
                    }
                }
            }

            const orphan = create('orphan')
            expect(orphan.approvals.consume(orphan.request.id, { replyRef: null, approvalRef: null, argsDigest: 'digest-1', target: 'repo/main', audience: 'owner-private', action: 'write', scope: 'owner-private:20001', recipient: 'owner', manifestDigest: 'manifest-1', ticketId: 'ticket-1', assignmentId: 'assignment-1', ownerEpoch: 1 }))
                .toEqual({ ok: false, code: 'APPROVAL_MUST_REFERENCE_EVENT' })

            const expired = create('expired', 10)
            now = '2026-11-11T09:00:00.011Z'
            expect(expired.approvals.consume(expired.request.id, expired.proof)).toEqual({ ok: false, code: 'APPROVAL_EXPIRED' })
            now = '2026-11-11T09:00:00.000Z'

            const revoked = create('revoked')
            revoked.approvals.revoke(revoked.request.id)
            expect(revoked.approvals.consume(revoked.request.id, revoked.proof)).toEqual({ ok: false, code: 'APPROVAL_REVOKED' })

            const mismatch = create('mismatch')
            expect(mismatch.approvals.consume(mismatch.request.id, { ...mismatch.proof, argsDigest: 'other' }))
                .toEqual({ ok: false, code: 'APPROVAL_ARGS_MISMATCH' })
            expect(mismatch.approvals.consume(mismatch.request.id, { ...mismatch.proof, target: 'repo/other' }))
                .toEqual({ ok: false, code: 'APPROVAL_TARGET_MISMATCH' })
            expect(mismatch.approvals.consume(mismatch.request.id, { ...mismatch.proof, action: 'delete' }))
                .toEqual({ ok: false, code: 'APPROVAL_ACTION_MISMATCH' })
            expect(mismatch.approvals.consume(mismatch.request.id, { ...mismatch.proof, scope: 'other-scope' }))
                .toEqual({ ok: false, code: 'APPROVAL_SCOPE_MISMATCH' })
            expect(mismatch.approvals.consume(mismatch.request.id, { ...mismatch.proof, recipient: 'someone-else' }))
                .toEqual({ ok: false, code: 'APPROVAL_RECIPIENT_MISMATCH' })
            expect(mismatch.approvals.consume(mismatch.request.id, { ...mismatch.proof, manifestDigest: 'manifest-2' }))
                .toEqual({ ok: false, code: 'APPROVAL_MANIFEST_MISMATCH' })
            expect(mismatch.approvals.consume(mismatch.request.id, { ...mismatch.proof, audience: 'group:other' }))
                .toEqual({ ok: false, code: 'APPROVAL_AUDIENCE_MISMATCH' })
            // ExecutionRef 绑定（R2 复核 #4）：换票 / 换 assignment / 换 owner epoch 的重放都被拒——
            // 一张票、一任 owner 上的批准不能给另一张票或下一任 owner 用。
            expect(mismatch.approvals.consume(mismatch.request.id, { ...mismatch.proof, ticketId: 'ticket-2' }))
                .toEqual({ ok: false, code: 'APPROVAL_TICKET_MISMATCH' })
            expect(mismatch.approvals.consume(mismatch.request.id, { ...mismatch.proof, assignmentId: 'assignment-2' }))
                .toEqual({ ok: false, code: 'APPROVAL_ASSIGNMENT_MISMATCH' })
            expect(mismatch.approvals.consume(mismatch.request.id, { ...mismatch.proof, ownerEpoch: 2 }))
                .toEqual({ ok: false, code: 'APPROVAL_EPOCH_MISMATCH' })
            // acceptApproval 先对 Router 的当前权威 ExecutionRef 核 proof：换代后的旧 proof 在消费前即被拒。
            const stale = create('stale')
            expect(acceptApproval({
                approvals: stale.approvals, approvalId: stale.request.id, proof: stale.proof,
                current: { ticketId: 'ticket-1', assignmentId: 'assignment-2', ownerEpoch: 2 }
            }))
                .toEqual({ ok: false, code: 'APPROVAL_REF_STALE' })
            // 另一张票的 current 与 proof 都对不上被批准的那次操作。
            const otherTicket = create('other-ticket')
            expect(acceptApproval({
                approvals: otherTicket.approvals, approvalId: otherTicket.request.id, proof: { ...otherTicket.proof, ticketId: 'ticket-2' },
                current: { ticketId: 'ticket-2', assignmentId: 'assignment-1', ownerEpoch: 1 }
            }))
                .toEqual({ ok: false, code: 'APPROVAL_TICKET_MISMATCH' })
        } finally { store.close(); rmSync(directory, { recursive: true, force: true }) }
    })
})

// ---------------------------------------------------------------- UT12 路径/目标/受众（受控 workspace 路径解析）
import { resolveWorkspacePath } from '../src/router/tool-profile.ts'
import { validateDialogueFinal } from '../src/core/replies.ts'

describe('R2 path and target validation', () => {
    const root = '/srv/workspaces/task-1'
    const realpath = (path: string) => path.includes('/link-out/') ? '/srv/elsewhere/secret.txt' : path
    const isFile = () => true

    it('[UT12-POS-01] a normalized relative path inside the trusted root resolves to exactly that file', () => {
        const resolved = resolveWorkspacePath(root, 'docs/readme.md', { realpath, isFile })
        expect(resolved).toEqual({ ok: true, path: '/srv/workspaces/task-1/docs/readme.md' })
    })

    it('[UT12-NEG-01] traversal, absolute, non-normalized, symlink escape and unknown targets are refused', () => {
        expect(resolveWorkspacePath(root, '../etc/passwd', { realpath, isFile })).toMatchObject({ code: 'PATH_TRAVERSAL' })
        expect(resolveWorkspacePath(root, '/etc/passwd', { realpath, isFile })).toMatchObject({ code: 'PATH_ABSOLUTE' })
        expect(resolveWorkspacePath(root, 'docs//readme.md', { realpath, isFile })).toMatchObject({ code: 'PATH_NOT_NORMALIZED' })
        expect(resolveWorkspacePath(root, 'link-out/secret.txt', { realpath, isFile })).toMatchObject({ code: 'PATH_ESCAPES_ROOT' })
        expect(resolveWorkspacePath(root, '', { realpath, isFile })).toMatchObject({ code: 'PATH_EMPTY' })
        expect(resolveWorkspacePath(root, 'docs', { realpath, isFile: () => false })).toMatchObject({ code: 'PATH_NOT_A_FILE' })
    })

    it('[UT18-POS-01] only a closed chat/task_notice Dialogue output passes; task facts have no field to live in', () => {
        expect(validateDialogueFinal({ kind: 'chat', text: '在的。' })).toMatchObject({ ok: true })
        // A3: the notice carries the full contract projection — notice_kind (D15) and the execution_state projection are required.
        expect(validateDialogueFinal({ kind: 'task_notice', ticketId: 't1', status: 'running', noticeKind: 'ack', executionState: 'running', file: 'out/report.md' })).toMatchObject({ ok: true })
        expect(validateDialogueFinal({
            kind: 'task_notice', ticketId: 't1', status: 'done', noticeKind: 'terminal', executionState: 'completed',
            publicationState: 'ready', deliveryState: 'sent'
        })).toMatchObject({ ok: true })
        expect(validateDialogueFinal({ kind: 'task_notice', ticketId: 't1', status: 'done', executionState: 'completed' })).toMatchObject({ ok: false, code: 'DIALOGUE_NOTICE_WITHOUT_KIND' })
        expect(validateDialogueFinal({ kind: 'task_notice', ticketId: 't1', status: 'done', noticeKind: 'terminal' })).toMatchObject({ ok: false, code: 'DIALOGUE_NOTICE_WITHOUT_EXECUTION_STATE' })
        expect(validateDialogueFinal({ kind: 'task_notice', ticketId: 't1', status: 'running', noticeKind: 'ack', executionState: 'still-working' })).toMatchObject({ ok: false, code: 'DIALOGUE_NOTICE_WITHOUT_EXECUTION_STATE' })
        expect(validateDialogueFinal({ kind: 'task_notice', ticketId: 't1', status: 'done', noticeKind: 'terminal', executionState: 'completed', publicationState: 'leaked' })).toMatchObject({ ok: false, code: 'DIALOGUE_NOTICE_BAD_PUBLICATION_STATE' })
        expect(validateDialogueFinal({ kind: 'task_notice', ticketId: 't1', status: 'done', noticeKind: 'terminal', executionState: 'completed', deliveryState: 'read' })).toMatchObject({ ok: false, code: 'DIALOGUE_NOTICE_BAD_DELIVERY_STATE' })
        // 任务正文/结论/数字摘要没有合法字段：带上就是未知字段
        expect(validateDialogueFinal({ kind: 'task_notice', ticketId: 't1', status: 'done', noticeKind: 'terminal', executionState: 'completed', facts: '结论是……' })).toMatchObject({ ok: false, code: 'DIALOGUE_UNKNOWN_FIELD:facts' })
        expect(validateDialogueFinal({ kind: 'chat', text: '任务结论：一切正常', result: 'x' })).toMatchObject({ ok: false, code: 'DIALOGUE_UNKNOWN_FIELD:result' })
        expect(validateDialogueFinal({ kind: 'task_notice', status: 'done' })).toMatchObject({ ok: false, code: 'DIALOGUE_NOTICE_WITHOUT_TICKET' })
        expect(validateDialogueFinal({ kind: 'shout', text: 'x' })).toMatchObject({ ok: false, code: 'DIALOGUE_UNKNOWN_KIND' })
    })
})
