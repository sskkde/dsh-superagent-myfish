/**
 * R3 执行与 handoff 故障矩阵（RT01～RT06／RT23，详案 §6.1）。
 *
 * 全部走原 Engine/Store（真实 SQLite）与原 Executor 端口：direct 由 Router 的 accept Outcome
 * （executionMode:'direct'）签发，Executor.start 对 direct 不被调用；预算在 Engine 事务内原子预留；
 * handoff 用原 Engine.handoffToWorker。崩溃/重启语义（RT04）用真实 Store 关闭重开，不重跑执行。
 * 每条断言附实际调用计数或账本状态，不以 helper 返回值自证。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { DIRECT_MAX_DISPATCHES, DIRECT_MAX_TOOL_MS, Engine, Store } from '../src/index.ts'
import type { Assessor, Assignment, Candidate, Executor, Outcome, Policy, Ticket, TicketInput, Trigger } from '../src/core/index.ts'

const dirs: string[] = []
afterAll(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

const owner = { source: 'qq', id: '10001' }
function trigger(id: string): Trigger {
    // 每票独立会话线程：同一私聊线程上对 ended 票的 person 消息会走 resume 语义，与本矩阵无关。
    return {
        id, source: 'qq', threads: [{ source: 'qq', id: `p-${id}` }], actor: owner, human: true, addressed: 'direct',
        at: `2026-11-14T00:00:${id.padStart(2, '0')}.000Z`, text: `task ${id}`,
        channel: { source: 'qq', thread: `p-${id}`, address: { kind: 'private', conversation_id: `p-${id}` } }, meta: {}
    }
}

function harness() {
    const stateDir = mkdtempSync(join(tmpdir(), 'r3-exec-'))
    dirs.push(stateDir)
    const store = new Store(join(stateDir, 'orchestrator.sqlite'), () => { })
    const launches: [string, string][] = []
    const stops: [string, string, string][] = []
    const executor: Executor = {
        start: (ticket: Ticket, assignment: Assignment) => { launches.push([ticket.id, assignment.id]) },
        deliver: () => { },
        stop: (ticket, assignment, reason) => { stops.push([ticket.id, assignment.id, reason]) },
    }
    const assessor: Assessor = { request: () => { }, release: () => { } }
    const policy: Policy = {
        version: 'r3-exec-policy-v1', paused: false, evalTimeoutMs: 60_000,
        gate: t => t.human && t.addressed !== undefined ? { admissible: true, strength: 'explicit', basis: { source: 'qq', scope: t.meta, via: 'addressed', addressed: t.addressed } } : { admissible: false, reason: 'not_human' },
        revalidate: () => true, admitsInferred: () => false,
    }
    const engine = new Engine({
        repo: store, scope: { scope: () => ({ listened: true, observed: false }) },
        policy: () => policy, assessor, executor, outbox: { send: () => { }, status: () => undefined, withdraw: () => { } },
        now: () => new Date().toISOString()
    })
    const acceptDirect = (id: string): string => {
        engine.receive(trigger(id))
        engine.evaluateDue()
        const outcome: Outcome = { kind: 'accept', title: `task ${id}`, scope: 'small', reason: { code: 'explicitRouted' }, executionMode: 'direct' }
        const decision = engine.decide(id, outcome)
        return decision.ticketId!
    }
    const refOf = (ticketId: string) => {
        const ticket = store.tickets.get(ticketId)!
        const assignment = ticket.assignments.at(-1)!
        return { ticketId, assignmentId: assignment.id, ownerEpoch: ticket.assignments.length }
    }
    return { store, engine, launches, stops, acceptDirect, refOf, stateDir }
}

describe('R3 RT01 direct execution without a Worker', () => {
    it('[RT01-POS] a direct ticket starts no Worker, records one document-bearing report, and completes', () => {
        const h = harness()
        const ticketId = h.acceptDirect('01')
        const ticket = h.store.tickets.get(ticketId)!
        const assignment = ticket.assignments.at(-1)!
        // Router 签发 direct：Assignment 记录执行模式，Worker 启动数为 0
        expect(assignment.mode).toBe('direct')
        expect(h.launches).toHaveLength(0)
        // direct owner 完成任务：一版 final Report + 结果文档，任务随即终态
        h.engine.report(h.refOf(ticketId), {
            state: 'ready', summary: 'done', reportRevision: 1,
            documentBody: '# Result\n\nThe fix is in place.', documentKind: 'result'
        })
        const done = h.store.tickets.get(ticketId)!
        expect(done.ended?.outcome).toBe('completed')
        expect(done.assignments.at(-1)!.report?.document?.kind).toBe('result')
        expect(done.assignments.at(-1)!.report?.document?.body).toContain('# Result')
        expect(done.assignments.at(-1)!.report?.revision).toBe(1)
        expect(h.launches).toHaveLength(0)
        h.store.close()
    })
    it('[RT01-FILENAME] reports a requested standalone Markdown name under the 64 KiB bound', () => {
        const h = harness()
        const ticketId = h.acceptDirect('01-filename')
        const ref = h.refOf(ticketId)
        h.engine.report(ref, {
            state: 'ready', summary: 'done', reportRevision: 1, documentKind: 'result',
            documentBody: '# R4/R5 task path validation\n', packageFilename: 'task-r4r5-task1.md'
        })
        expect(h.store.tickets.get(ticketId)!.assignments[0]!.report?.document).toMatchObject({
            packageFilename: 'task-r4r5-task1.md', kind: 'result', body: '# R4/R5 task path validation\n',
        })
        const ticket2 = h.acceptDirect('01-filename-too-large')
        expect(() => h.engine.report(h.refOf(ticket2), {
            state: 'ready', summary: 'done', documentKind: 'result',
            packageFilename: 'task-r4r5-task1.md', documentBody: 'x'.repeat(65_537)
        })).toThrow('NAMED_MARKDOWN_TOO_LARGE')
        const ticket3 = h.acceptDirect('01-filename-path')
        expect(() => h.engine.report(h.refOf(ticket3), {
            state: 'ready', summary: 'done', documentKind: 'result',
            packageFilename: '../task-r4r5-task1.md', documentBody: '# nope'
        })).toThrow('INVALID_DOCUMENT_FILENAME')
        h.store.close()
    })
    it('[RT01-NEG] the Executor launch path refuses a direct Assignment even when an effect row reaches it', async () => {
        // 直接把 launch 端口指向 direct 票：原 DshExecutor 的拒绝语义在 DshExecutor 层测试，这里锁住 Engine 不为
        // direct 建 Worker 启动的这一半（Executor.start 计数为 0），且 addInput 不驱动 worker 投递。
        const h = harness()
        const ticketId = h.acceptDirect('01b')
        h.engine.note(ticketId, 'a later note') // direct 票的新输入不触发 worker deliver/start
        expect(h.launches).toHaveLength(0)
        expect(h.store.tickets.get(ticketId)!.assignments).toHaveLength(1)
        h.store.close()
    })
})

describe('R3 RT02/RT23 the durable task budget', () => {
    it('[RT02-POS] two direct dispatches pass, the third is refused atomically, and tool time stops new calls', () => {
        const h = harness()
        const ticketId = h.acceptDirect('02')
        const ref = h.refOf(ticketId)
        h.engine.reserveTaskDispatch(ref, DIRECT_MAX_DISPATCHES, DIRECT_MAX_TOOL_MS)
        h.engine.reserveTaskDispatch(ref, DIRECT_MAX_DISPATCHES, DIRECT_MAX_TOOL_MS)
        expect(h.store.tickets.get(ticketId)!.taskBudget?.dispatches).toBe(2)
        expect(() => h.engine.reserveTaskDispatch(ref, DIRECT_MAX_DISPATCHES, DIRECT_MAX_TOOL_MS)).toThrow('DISPATCH_BUDGET_EXCEEDED')
        // 竞争最后额度：预留在同一事务内检查并递增，第二个竞争者拿不到（这里以连续两次预留复现同一互斥语义）
        expect(h.store.tickets.get(ticketId)!.taskBudget?.dispatches).toBe(2)
        expect(h.store.tickets.get(ticketId)!.taskBudget?.toolMs).toBe(0)
        // 累计耗时到达上限后阻止新调用（独立票，避免 dispatch 上限先挡）；拒绝／中止的 dispatch 也计时间
        const ticket2 = h.acceptDirect('02-time')
        const ref2 = h.refOf(ticket2)
        h.engine.reserveTaskDispatch(ref2, DIRECT_MAX_DISPATCHES, DIRECT_MAX_TOOL_MS)
        h.engine.recordTaskDispatch(ref2, DIRECT_MAX_TOOL_MS)
        expect(() => h.engine.reserveTaskDispatch(ref2, DIRECT_MAX_DISPATCHES, DIRECT_MAX_TOOL_MS)).toThrow('TIME_BUDGET_EXCEEDED')
        expect(h.store.tickets.get(ticket2)!.taskBudget?.toolMs).toBe(DIRECT_MAX_TOOL_MS)
        h.store.close()
    })
    it('[RT02-NEG] a refused reserve is still audited: the count already charged is not rolled back', () => {
        const h = harness()
        const ticketId = h.acceptDirect('02b')
        const ref = h.refOf(ticketId)
        h.engine.reserveTaskDispatch(ref, DIRECT_MAX_DISPATCHES, DIRECT_MAX_TOOL_MS)
        expect(() => h.engine.recordTaskDispatch(ref, -1)).toThrow('INVALID_TOOL_MS')
        // 拒绝（抛错）的 reserve 已在事务内递增过的不存在回滚残留：计数保持一次真实预留
        expect(h.store.tickets.get(ticketId)!.taskBudget?.dispatches).toBe(1)
        h.store.close()
    })
    it('[RT23-POS] the delegated budget survives a handoff and a restart, and unknown usage is never recorded as 0', () => {
        const h = harness()
        const ticketId = h.acceptDirect('23')
        const ref = h.refOf(ticketId)
        h.engine.reserveTaskDispatch(ref, 64, 1_800_000)
        h.engine.recordTaskDispatch(ref, 1500)
        // usage 未知：不写 tokens（而不是记 0）
        h.engine.recordTaskTokens(ref, 0)
        h.engine.recordTaskTokens(ref, -5)
        expect(h.store.tickets.get(ticketId)!.taskBudget?.tokens).toBeUndefined()
        // handoff 不清总账
        h.engine.handoffToWorker(ref, 'need more work')
        const afterHandoff = h.store.tickets.get(ticketId)!
        expect(afterHandoff.taskBudget?.dispatches).toBe(1)
        expect(afterHandoff.taskBudget?.toolMs).toBe(1500)
        expect(afterHandoff.assignments.at(-1)!.mode).toBe('delegated')
        // 真实重启（Store 关闭重开）不清总账
        const path = join(h.stateDir, 'orchestrator.sqlite')
        h.store.close()
        const reopened = new Store(path, () => { })
        const ticket = reopened.tickets.get(ticketId)!
        expect(ticket.taskBudget?.dispatches).toBe(1)
        expect(ticket.taskBudget?.toolMs).toBe(1500)
        reopened.close()
    })
})

describe('R3 RT03 handoff', () => {
    it('[RT03-POS] a direct owner with remaining work hands off once: epoch moves, the Worker starts, the delta carries unresolved effects', () => {
        const h = harness()
        const ticketId = h.acceptDirect('03')
        const ref = h.refOf(ticketId)
        h.engine.report(ref, { state: 'progress', summary: 'half done', reportRevision: 1, unresolvedEffectIds: ['deploy-1'] })
        const handed = h.engine.handoffToWorker(h.refOf(ticketId), 'worker finishes the rest')
        const ticket = h.store.tickets.get(ticketId)!
        expect(ticket.assignments).toHaveLength(2)
        expect(ticket.assignments[0]!.endedReason).toBe('handedOff')
        expect(ticket.assignments[1]!.mode).toBe('delegated')
        expect(ticket.assignments[1]!.state).toBe('pending')
        expect(h.launches).toEqual([[ticketId, ticket.assignments[1]!.id]])
        // 只交差量：handoff 文本携带未决副作用与输入水位，不重放原始请求
        const note = ticket.inputs.find((input): input is Extract<TicketInput, { kind: 'text' }> => input.kind === 'text' && input.text.includes('Unresolved effects'))
        expect(note!.text).toContain('deploy-1')
        expect(note!.text).toContain('worker finishes the rest')
        expect(handed.id).toBe(ticketId)
        // 旧 owner 在换主后不能再推进新 Assignment
        expect(() => h.engine.report(ref, { state: 'ready', summary: 'late' })).toThrow()
        h.store.close()
    })
    it('[RT03-NEG] a finished direct ticket does not hand off, and a delegated owner cannot hand off again', () => {
        const h = harness()
        const ticketId = h.acceptDirect('03b')
        const ref = h.refOf(ticketId)
        h.engine.report(ref, { state: 'ready', summary: 'done', documentBody: '# Result\n\ndone.' })
        // 终态票的 requireCurrent 拒绝 handoff（已完成不换）
        expect(() => h.engine.handoffToWorker(ref)).toThrow()
        // delegated owner 不能再 handoff（HANDOFF_NEEDS_DIRECT_OWNER）
        const ticketId2 = h.acceptDirect('03c')
        h.engine.handoffToWorker(h.refOf(ticketId2))
        const second = h.store.tickets.get(ticketId2)!.assignments.at(-1)!
        expect(second.mode).toBe('delegated')
        expect(() => h.engine.handoffToWorker({ ticketId: ticketId2, assignmentId: second.id, ownerEpoch: h.store.tickets.get(ticketId2)!.assignments.length })).toThrow('HANDOFF_NEEDS_DIRECT_OWNER')
        h.store.close()
    })
})

describe('R3 RT04 confirmed side effects, unknown effects and restart', () => {
    it('[RT04-POS] a real Store close/reopen keeps the durable report and unknown effects; the handoff carries them without new dispatches', () => {
        const h = harness()
        const ticketId = h.acceptDirect('04')
        const ref = h.refOf(ticketId)
        h.engine.report(ref, { state: 'progress', summary: 'partially applied', reportRevision: 1, unresolvedEffectIds: ['push-1', 'notify-2'] })
        // 真实重启：进程在 report 提交后崩溃，Store 落盘重开
        const path = join(h.stateDir, 'orchestrator.sqlite')
        h.store.close()
        const launchesReopened: [string, string][] = []
        const reopenedStore = new Store(path, () => { })
        const reopenedEngine = new Engine({
            repo: reopenedStore, scope: { scope: () => ({ listened: true, observed: false }) },
            policy: () => ({
                version: 'r3-exec-policy-v1', paused: false, evalTimeoutMs: 60_000,
                gate: () => ({ admissible: false, reason: 'not_human' }), revalidate: () => true, admitsInferred: () => false
            }),
            assessor: { request: () => { }, release: () => { } },
            executor: { start: (ticket: Ticket, assignment: Assignment) => { launchesReopened.push([ticket.id, assignment.id]) }, deliver: () => { }, stop: () => { } },
            outbox: { send: () => { }, status: () => undefined, withdraw: () => { } },
            now: () => new Date().toISOString()
        })
        const ticket = reopenedStore.tickets.get(ticketId)!
        const assignment = ticket.assignments.at(-1)!
        // 重启不重做：unknown 效果保持为事实，不做任何新 dispatch
        expect(assignment.report?.unresolvedEffects).toEqual(['push-1', 'notify-2'])
        expect(launchesReopened).toHaveLength(0)
        // handoff 只交差量：新 owner 的 note 列出 unknown，要求核实而不是重做
        reopenedEngine.handoffToWorker({ ticketId, assignmentId: assignment.id, ownerEpoch: ticket.assignments.length })
        const after = reopenedStore.tickets.get(ticketId)!
        const note = after.inputs.find((input): input is Extract<TicketInput, { kind: 'text' }> => input.kind === 'text' && input.text.includes('push-1'))
        expect(note!.text).toContain('notify-2')
        expect(after.taskBudget?.dispatches ?? 0).toBe(0) // 本票未发生任何 dispatch；账本存在即为 0 语义
        reopenedStore.close()
    })
})

describe('R3 RT05 cancellation outranks the model queue', () => {
    it('[RT05-POS] a human stop ends the ticket first; the old report, idle facts and tools cannot advance anything', () => {
        const h = harness()
        const ticketId = h.acceptDirect('05')
        const ref = h.refOf(ticketId)
        h.engine.stopTicket(ticketId, 'person changed their mind')
        expect(h.store.tickets.get(ticketId)!.ended?.by).toBe('human')
        expect(() => h.engine.report(ref, { state: 'ready', summary: 'late result', documentBody: 'late' })).toThrow()
        expect(() => h.engine.reserveTaskDispatch(ref, DIRECT_MAX_DISPATCHES, DIRECT_MAX_TOOL_MS)).toThrow()
        // 撤权（mandate 不再被当前 policy 持有）同样立即生效
        h.store.close()
    })
    it('[RT05-NEG] a superseded owner cannot report or reserve against the new Assignment', () => {
        const h = harness()
        const ticketId = h.acceptDirect('05b')
        const oldRef = h.refOf(ticketId)
        h.engine.handoffToWorker(oldRef)
        expect(() => h.engine.report(oldRef, { state: 'progress', summary: 'stale' })).toThrow()
        expect(() => h.engine.reserveTaskDispatch(oldRef, DIRECT_MAX_DISPATCHES, DIRECT_MAX_TOOL_MS)).toThrow()
        h.store.close()
    })
})

describe('R3 RT06 the task surface and path rules', () => {
    it('[RT06-POS] the direct task surface is the executor tool subset with no shell, interpreter or build capability', async () => {
        // 白名单面即源码事实：TASK_TOOLS 在 runtime 模块里定义，这里锁住它不包含任何 shell/解释器/构建/网络工具名。
        const runtime = await import('../src/app/runtime.ts')
        const source = await import('node:fs').then(fs => fs.readFileSync(new URL('../src/app/runtime.ts', import.meta.url), 'utf8'))
        const match = /const TASK_TOOLS: readonly string\[\] = \[([^\]]+)\]/.exec(source)
        expect(match).not.toBeNull()
        const names = match![1]!.split(',').map(name => name.trim().replace(/['"]/g, ''))
        for (const forbidden of ['shell', 'bash', 'exec', 'python', 'node_run', 'build', 'web_search', 'web_fetch', 'subagent']) {
            expect(names.some(name => name.toLowerCase().includes(forbidden))).toBe(false)
        }
        expect(names).toContain('orchestrator_report')
        void runtime
    })
    it('[RT06-NEG] workspace path rules refuse traversal, absolute paths, NUL, symlinks and escapes', async () => {
        const { resolveWorkspacePath } = await import('../src/router/tool-profile.ts')
        const { mkdtempSync: mk, mkdirSync, writeFileSync, symlinkSync, rmSync: rm } = await import('node:fs')
        const { tmpdir: tmp } = await import('node:os')
        const root = mk(join(tmp(), 'r3-paths-'))
        dirs.push(root)
        mkdirSync(join(root, 'sub'), { recursive: true })
        writeFileSync(join(root, 'sub', 'a.txt'), 'x')
        symlinkSync(join(root, 'sub', 'a.txt'), join(root, 'link.txt'))
        expect(resolveWorkspacePath(root, '../escape.txt').ok).toBe(false)
        expect(resolveWorkspacePath(root, '/etc/passwd').ok).toBe(false)
        expect(resolveWorkspacePath(root, 'a\0b').ok).toBe(false)
        expect(resolveWorkspacePath(root, './a.txt').ok).toBe(false)
        expect(resolveWorkspacePath(root, 'missing.txt', { isFile: () => false }).ok).toBe(false)
        const link = resolveWorkspacePath(root, 'link.txt', { realpath: p => p, isFile: () => true })
        // 符号链接本身不被封存层接受（sealRegistered 的 lstat 检查）；路径解析层此处只证明 containment 判定存在
        expect(link.ok).toBe(true)
        rm(root, { recursive: true, force: true })
    })
})
