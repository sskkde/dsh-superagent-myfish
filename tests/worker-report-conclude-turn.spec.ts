/**
 * T01 (#77): a Worker `orchestrator_report` handoff/terminal report concludes its DSH turn immediately.
 *
 * The in-memory host fixture has no DSH agent loop, so each test calls the real registered `orchestrator_report` tool with
 * the execution context DSH hands it and models the loop's rule around the result: a successful result that invoked the
 * host's `concludeTurn` marker ends the Worker turn, while a result without the marker permits another model step.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { tool, type Tool } from '../src/app/tools/tool.ts'
import { Commands } from '../src/infra/commands.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let host: Host | undefined
afterEach(async () => { await host?.stop(); host = undefined })
const newHost = async (): Promise<Host> => (host = await startRuntime())

const reportOf = (h: Host, sessionId: string) => {
  const report = h.tools.get(sessionId)?.get('orchestrator_report')
  if (report === undefined) throw new Error('orchestrator_report is not registered for this worker Session')
  return report
}
/** The minimal DSH execution context the host fixture forwards to a registered tool. */
const turnContext = (onConclude: () => void) => ({ signal: new AbortController().signal, concludeTurn: onConclude })

/**
 * The host fixture has no DSH agent loop, so model its rule around the real tool: a successful result that carried
 * `concludeTurn` ends the Worker turn, while one without the marker permits another model step (at most two here).
 */
async function workerSteps(h: Host, sessionId: string, args: Record<string, unknown>): Promise<{
  result: Record<string, unknown>; steps: number; concluded: number
}> {
  const report = reportOf(h, sessionId)
  let steps = 0
  let concluded = 0
  let result: Record<string, unknown> = {}
  while (steps < 2) {
    steps += 1
    concluded = 0
    result = await report.execute(args, turnContext(() => { concluded += 1 })) as Record<string, unknown>
    if (concluded > 0) break
  }
  return { result, steps, concluded }
}

const terminalStates = ['ready', 'blocked', 'failed', 'dropped'] as const

describe('worker orchestrator_report concludeTurn', () => {
  it.each(terminalStates)('concludes the Worker turn once on a successful %s report and leaves no closing step', async state => {
    const h = await newHost()
    const { ticket, sessionId } = await h.acceptedTicket(feishu('811', '@bot 汇报任务状态'))
    const { result, steps, concluded } = await workerSteps(h, sessionId,
      { state, summary: `${state} report` },
    )
    await h.runtime.idle()
    expect(result).toMatchObject({ reported: true })
    expect(concluded).toBe(1)
    expect(steps).toBe(1)
    expect(h.runtime.store.tickets.get(ticket.id)?.assignments.at(-1)?.report).toMatchObject({ state })
  })

  it('does not conclude on progress, so the Worker continues to its next step', async () => {
    const h = await newHost()
    const { ticket, sessionId } = await h.acceptedTicket(feishu('812', '@bot 先报进度'))
    const { result, steps, concluded } = await workerSteps(h, sessionId,
      { state: 'progress', summary: 'still working' },
    )
    await h.runtime.idle()
    expect(result).toMatchObject({ reported: true, notification: 'internal_only' })
    expect(concluded).toBe(0)
    expect(steps).toBe(2)
    expect(h.runtime.store.tickets.get(ticket.id)?.assignments.at(-1)?.report).toMatchObject({ state: 'progress' })
  })

  it('concludes exactly once when progress is followed by a terminal report', async () => {
    const h = await newHost()
    const { ticket, sessionId } = await h.acceptedTicket(feishu('813', '@bot 先进度再交卷'))
    const report = reportOf(h, sessionId)
    let concluded = 0
    const context = () => turnContext(() => { concluded += 1 })
    await report.execute({ state: 'progress', summary: 'halfway' }, context())
    expect(concluded).toBe(0)
    const result = await report.execute({ state: 'ready', summary: 'done' }, context()) as Record<string, unknown>
    await h.runtime.idle()
    expect(result).toMatchObject({ reported: true, notification: 'orchestrator' })
    expect(concluded).toBe(1)
    expect(h.runtime.store.tickets.get(ticket.id)?.ended?.outcome).toBe('completed')
  })

  it('does not conclude when the ticket has already ended', async () => {
    const h = await newHost()
    const { ticket, sessionId } = await h.acceptedTicket(feishu('814', '@bot 晚到的上报'))
    h.runtime.engine.stopTicket(ticket.id)
    let concluded = 0
    await expect(reportOf(h, sessionId).execute(
      { state: 'progress', summary: 'late' },
      turnContext(() => { concluded += 1 }),
    )).rejects.toThrow('Ticket ended')
    expect(concluded).toBe(0)
  })

  it('does not conclude when the report transaction throws', async () => {
    const h = await newHost()
    const { ticket, sessionId } = await h.acceptedTicket(feishu('815', '@bot 会被拒绝的上报'))
    let concluded = 0
    await expect(reportOf(h, sessionId).execute(
      { state: 'ready', summary: 'done', human_action: 'Ship it?' },
      turnContext(() => { concluded += 1 }),
    )).rejects.toThrow('cannot also be a ready result')
    expect(concluded).toBe(0)
    expect(h.runtime.store.tickets.get(ticket.id)?.assignments.at(-1)?.report).toBeUndefined()
  })

  it('does not conclude when the PR claim is refused', async () => {
    const h = await newHost()
    const { ticket, sessionId } = await h.acceptedTicket(feishu('816', '@bot 提交不属于本单的 PR'))
    vi.mocked(Commands.prototype.gh).mockImplementation(async args => args[1]?.includes('/pulls/')
      ? { state: 'open', user: { login: 'someone' }, html_url: 'https://github.com/acme/widgets/pull/7',
          head: { ref: 'feature/other', sha: 'head-1', repo: { full_name: 'acme/widgets' } } }
      : { default_branch: 'master', permissions: { push: true } })
    let concluded = 0
    await expect(reportOf(h, sessionId).execute(
      { state: 'progress', summary: 'pr open', pr_number: 7 },
      turnContext(() => { concluded += 1 }),
    )).rejects.toThrow('PR does not belong to this ticket')
    expect(concluded).toBe(0)
    expect(h.runtime.store.tickets.get(ticket.id)?.follows).toBeUndefined()
  })

  it('stays silent in the exit path when a ready Worker concludes its own turn', async () => {
    const h = await newHost()
    const { ticket, sessionId } = await h.acceptedTicket(feishu('817', '@bot 交卷后把后台留在原位'))
    // Keep the ticket open so the ready report reaches the workerIdle handedOff branch instead of ending immediately.
    h.runtime.engine.bindThread(ticket.id, { source: 'github', id: '7' }, true)
    let concluded = 0
    await reportOf(h, sessionId).execute(
      { state: 'ready', summary: 'PR ready' },
      turnContext(() => { concluded += 1 }),
    )
    expect(concluded).toBe(1)
    const agent = h.agents.get(sessionId)!
    agent.status = 'idle'
    h.ctx.emit('agent/status', { agent, status: 'idle' } as never)
    await vi.waitFor(() => expect(h.runtime.store.tickets.get(ticket.id)?.assignments.at(-1)?.idleAt).toBeDefined())
    await h.runtime.idle()
    const missing = h.relays(h.runtime.masterId)
      .some(item => String(item.summary ?? '').includes('Worker ended without a status report'))
    expect(missing).toBe(false)
    expect(h.runtime.store.tickets.get(ticket.id)?.assignments.at(-1)?.report).toMatchObject({ state: 'ready', summary: 'PR ready' })
    expect(h.runtime.store.tickets.get(ticket.id)?.ended).toBeUndefined()
  })

  it('still accepts a host execution without concludeTurn', async () => {
    const h = await newHost()
    const { ticket, sessionId } = await h.acceptedTicket(feishu('818', '@bot 旧宿主'))
    const result = await reportOf(h, sessionId).execute(
      { state: 'progress', summary: 'old host' },
      { signal: new AbortController().signal },
    ) as Record<string, unknown>
    await h.runtime.idle()
    expect(result).toMatchObject({ reported: true, notification: 'internal_only' })
    expect(h.runtime.store.tickets.get(ticket.id)?.assignments.at(-1)?.report).toMatchObject({ state: 'progress' })
  })
})

describe('Tool execute compatibility', () => {
  it('leaves legacy (args, signal) implementations assignable and callable with the optional context', async () => {
    let seenSignal: AbortSignal | undefined
    const legacy: Tool = tool({
      name: 'legacy_worker_tool',
      description: 'A tool written before the optional execution context.',
      schema: z.object({ text: z.string() }),
      execute: async (args, signal) => { seenSignal = signal; return { echoed: args.text } },
    })
    const controller = new AbortController()
    const result = await legacy.execute({ text: 'ok' }, controller.signal, { concludeTurn: () => {} })
    expect(result).toEqual({ echoed: 'ok' })
    expect(seenSignal).toBe(controller.signal)
  })
})
