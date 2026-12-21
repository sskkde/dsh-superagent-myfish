import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Ticket } from '../src/core/model.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

type WorkerToolBundleRequest = {
  ticketId: string; execution: { ticketId: string; assignmentId: string; ownerEpoch: number }
  bundles: readonly string[]; reason: string; requestNumber: number
}
type RuntimeInternals = {
  decorateRole: (agentCtx: unknown, input: Record<string, unknown>) => void
  handleWorkerToolBundleRequest: (request: WorkerToolBundleRequest) => Promise<Record<string, unknown>>
  applyToolBundleApproval: (record: Record<string, unknown>, commandId: string, rebuild: boolean) => Promise<Record<string, unknown>>
}
const internals = (host: Host): RuntimeInternals => host.runtime as unknown as RuntimeInternals
const TICKET_ID = 'a'.repeat(32)
const ASSIGNMENT_ID = 'b'.repeat(32)
const WORKSPACE = '/srv/worker-bundles'

function ticket(): Ticket {
  return {
    id: TICKET_ID, title: 'bundle e2e', decisionId: 'decision', mandate: { strength: 'explicit', basis: { rules: [] } } as unknown as Ticket['mandate'],
    channels: [], assignments: [{ id: ASSIGNMENT_ID, state: 'running', createdAt: '2026-12-22T00:00:00.000Z' }],
    inputs: [], undelivered: [], createdAt: '2026-12-22T00:00:00.000Z', updatedAt: '2026-12-22T00:00:00.000Z',
    origin: { triggerId: 'trigger', triggerIds: ['trigger'] },
    execution: { name: 'bundle-e2e', directory: WORKSPACE, assignment: '', backend: 'repository', tier: 'workspace-write', baseTier: 'workspace-write' },
  }
}

let host: Host | undefined
afterEach(async () => {
  await host?.stop()
  host = undefined
})

describe('worker capability bundle end-to-end wiring', () => {
  it('registers brain_decide with an optional tool_bundles selection', async () => {
    host = await startRuntime()
    const registered: { name: string; parameters: Record<string, unknown> }[] = []
    internals(host).decorateRole({ tools: { register: (tool: { name: string; parameters: Record<string, unknown> }) => registered.push(tool) } }, {
      logicalSessionId: 'brain:group:oc_team', role: 'brain', purpose: 'decision', generation: 1, audience: 'group', at: '2026-12-22T00:00:00.000Z',
    })
    const decide = registered.find(tool => tool.name === 'brain_decide')
    expect(decide).toBeDefined()
    expect((decide!.parameters.properties as Record<string, unknown>).tool_bundles).toBeDefined()
  })

  it('applies an in-pool same-tier bundle and refuses an owner-class request without a private channel', async () => {
    host = await startRuntime()
    const current = host.runtime.store.settings()
    await host.runtime.settings.save('executor', {
      ...current.executor,
      customBundles: [{
        id: 'docs', name: 'Docs', description: 'Documentation tools', tools: ['read'], enabled: true,
        minTier: 'read-only', requiresNetwork: false, approvalMode: 'brain',
      }],
    }, host.runtime.store.blockRevision('executor'), 'panel')
    const base = ticket()
    host.runtime.store.tickets.save(base)
    const request: WorkerToolBundleRequest = {
      ticketId: TICKET_ID, execution: { ticketId: TICKET_ID, assignmentId: ASSIGNMENT_ID, ownerEpoch: 1 },
      bundles: ['docs'], reason: 'Need the configured documentation tools.', requestNumber: 1,
    }
    const approved = await internals(host).handleWorkerToolBundleRequest(request)
    expect(approved).toMatchObject({ ok: true, status: 'brain_approved' })
    expect(host.runtime.store.tickets.get(TICKET_ID)?.execution?.allowedBundles).toContain('docs')

    const owner = { ...request, bundles: ['docs'], requestNumber: 2 }
    host.runtime.store.saveSettings({ ...host.runtime.store.settings(), executor: {
      ...host.runtime.store.settings().executor,
      customBundles: [{ ...host.runtime.store.settings().executor.customBundles[0]!, approvalMode: 'human' }],
    } })
    expect(await internals(host).handleWorkerToolBundleRequest(owner)).toMatchObject({ ok: false, code: 'TOOL_APPROVAL_CHANNEL_UNAVAILABLE' })
  })

  it('lists all seven new test files in the CI targeted suite', () => {
    const workflow = readFileSync(join(process.cwd(), '.github/workflows/verify.yml'), 'utf8')
    for (const file of ['tool-bundle-policy.spec.ts', 'role-sessions-lock-and-guard.spec.ts', 'worker-tool-bundles.spec.ts',
      'http-executor-bundles.spec.ts', 'brain-pending-recovery.spec.ts', 'context-hygiene-rotation.spec.ts', 'worker-bundles-e2e.spec.ts']) {
      expect(workflow).toContain(`tests/${file}`)
    }
  })
})
