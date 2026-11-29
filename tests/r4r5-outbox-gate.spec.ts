/**
 * R4/R5 P1-3: the batch file gate wired through the ONE Outbox — once the four owner-private attempt budget is spent,
 * a new artifact intent is refused before any staging or submit, the refusal reason stays on the attempt ledger
 * (`not_submitted` + code), and neither the failed intent nor its pending receipt is ever re-sent.
 * The old run's 8 `M34_NO_PERMIT` and 16 pending receipts stay frozen evidence: this test only drives a NEW store.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Effects, Outbox, Store } from '../src/index.ts'
import { createMyFishFileGate, MYFISH_FILE_ATTEMPT_LIMIT } from '../src/app/myfish-file-gate.ts'
import type { ArtifactPayload, OutboundMessage, Ticket } from '../src/core/index.ts'
import type { Commands } from '../src/infra/commands.ts'

const TICKET_ID = 'ticket-gate-1'
const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

const ticketOf = (): Ticket => {
    const at = new Date().toISOString()
    return {
        id: TICKET_ID, title: 'R4/R5 gate ticket', decisionId: 'decision-1', channels: [],
        assignments: [{ id: 'assignment-1', state: 'ended', createdAt: at, mode: 'direct',
            report: { state: 'ready', summary: 'done', at, revision: 1, document: { kind: 'result', body: 'body', artifacts: [] } } }],
        inputs: [], undelivered: [], createdAt: at, updatedAt: at,
        origin: { triggerId: 'trigger-gate-1', triggerIds: ['trigger-gate-1'] },
        ended: { at, by: 'executor', outcome: 'completed' }, ledgerRevision: 3,
        mandate: { strength: 'explicit', policyVersion: 'p1', basis: { via: 'addressed', addressed: 'direct' }, actor: { source: 'qq', id: '10001' }, scope: 'qq:private:10001' },
        taskChannel: { source: 'qq', thread: '10001', address: { kind: 'private', conversation_id: '10001' } },
    }
}

const payloadOf = (manifestId: string): ArtifactPayload => ({
    manifestId, manifestRevision: 1, packageArtifactId: 'package-1', bytes: 200,
    packageSha256: 'a'.repeat(64), filename: 'task-r4r5-x-r1.md', deliveryKey: 'dk-gate', noticeKind: 'terminal',
})

it('refuses a file intent once the four-attempt batch budget is spent: reason kept on the ledger, never resent', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'r4r5-gate-outbox-'))
    dirs.push(stateDir)
    const store = new Store(join(stateDir, 'orchestrator.sqlite'), () => {})
    const clock = { nowMs: 1_700_000_000_000 }
    const effects = new Effects(store, { claim: () => ({ set() { }, release() { }, get: () => ({ state: 'ready' as const, detail: '' }) }) }, () => clock.nowMs)
    store.tickets.save(ticketOf())
    const gate = createMyFishFileGate(store, { ownerId: () => '10001' })
    // The batch's real usage: all four attempts already occupied (failed and unknown outcomes each held a slot).
    store.set('myfish.file-attempts', MYFISH_FILE_ATTEMPT_LIMIT)
    const sends: OutboundMessage[] = []
    const sources = {
        instance: (): { id: string; kind: string; enabled: boolean; config: Record<string, never> } => ({ id: 'qq', kind: 'qq', enabled: true, config: {} }),
        channelAllowed: () => true,
        durable: () => true,
        artifactCapability: () => undefined,
        send: async (message: OutboundMessage): Promise<{ status: 'sent' }> => { sends.push(message); return { status: 'sent' } },
    }
    const outbox = new Outbox({
        store, effects, sources: sources as never, commands: {} as Commands, paused: () => false,
        artifactGate: { verifyIntent: gate.verifyIntent, close: () => { } },
    })
    const channel = store.tickets.get(TICKET_ID)!.taskChannel!
    const intentId = 'intent-gate-exhausted'
    outbox.send({ id: intentId, channel, text: '', kind: 'notice', ticketId: TICKET_ID,
        execution: { ticketId: TICKET_ID, assignmentId: 'assignment-1', ownerEpoch: 1 }, artifact: payloadOf('manifest-gate-1') })
    effects.start()
    await outbox.sent()
    // Refused before any staging or submit, with the reason kept durably on the attempt ledger.
    expect(sends).toHaveLength(0)
    expect(store.deliveries.get(intentId)).toMatchObject({ state: 'failed', attempts: 1, may_have_submitted: false })
    const attempt = store.deliveries.get(intentId)!.attempts_detail!.at(-1)!
    expect(attempt).toMatchObject({ outcome: 'not_submitted', reason_code: 'FILE_BUDGET_EXCEEDED' })
    expect(store.get('myfish.file-attempts')).toBe(MYFISH_FILE_ATTEMPT_LIMIT)
    // The receipt stays pending as evidence, and a redelivery drive sends nothing: a refused file intent is never resent.
    expect(store.receipts.get(intentId)?.status).toBe('pending')
    effects.enqueue('reply', intentId, {})
    await outbox.sent()
    await vi.waitFor(() => expect(store.deliveries.get(intentId)).toMatchObject({ state: 'failed', attempts: 1 }))
    expect(sends).toHaveLength(0)
    store.close()
})
