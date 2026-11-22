/**
 * R4/R5 file gate: the batch's bounded owner-private file budget — private targets only, ≤4 accepted intents in
 * total (accepted or failed occupy a slot), one non-sensitive Markdown of at most 65,536 bytes, one attempt per intent.
 */
import { describe, expect, it } from 'vitest'
import { Store } from '../src/app/store.ts'
import { createMyFishFileGate, MYFISH_FILE_ATTEMPT_LIMIT } from '../src/app/myfish-file-gate.ts'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync } from 'node:fs'

const receipt = (kind: 'private' | 'group', bytes = 212, filename = 'task-x-r1.md') => ({
  ticketId: 't1', channel: { source: 'qq', thread: '200000001', address: { conversation_id: '200000001', kind } },
  artifact: { manifestId: 'm', manifestRevision: 1, packageArtifactId: 'p', bytes, packageSha256: 'a'.repeat(64), filename, deliveryKey: 'k', noticeKind: 'terminal' },
})

describe('R4/R5 file gate', () => {
  it('accepts an owner-private Markdown intent and charges its slot permanently', () => {
    const store = new Store(join(mkdtempSync(join(tmpdir(), 'file-gate-')), 'gate.sqlite'))
    const gate = createMyFishFileGate(store)
    expect(gate.verifyIntent('i1', receipt('private'))).toEqual({ ok: true })
    expect(store.get('myfish.file-attempts')).toBe(1)
    store.close()
  })
  it('refuses group targets, non-Markdown names and oversize files without charging a slot', () => {
    const store = new Store(join(mkdtempSync(join(tmpdir(), 'file-gate-')), 'gate.sqlite'))
    const gate = createMyFishFileGate(store)
    expect(gate.verifyIntent('g1', receipt('group'))).toEqual({ ok: false, code: 'FILE_TARGET_NOT_PRIVATE' })
    expect(gate.verifyIntent('z1', receipt('private', 10, 'task-x-r1.zip'))).toEqual({ ok: false, code: 'FILE_NOT_MARKDOWN' })
    expect(gate.verifyIntent('b1', receipt('private', 65_537))).toEqual({ ok: false, code: 'FILE_OVERSIZE' })
    expect(store.get('myfish.file-attempts')).toBeUndefined()
    store.close()
  })
  it('stops at the batch budget of four accepted intents and never re-admits a consumed intent', () => {
    const store = new Store(join(mkdtempSync(join(tmpdir(), 'file-gate-')), 'gate.sqlite'))
    const gate = createMyFishFileGate(store)
    for (let i = 0; i < MYFISH_FILE_ATTEMPT_LIMIT; i++) expect(gate.verifyIntent(`i${i}`, receipt('private'))).toEqual({ ok: true })
    expect(gate.verifyIntent('i-over', receipt('private'))).toEqual({ ok: false, code: 'FILE_BUDGET_EXCEEDED' })
    expect(store.get('myfish.file-attempts')).toBe(MYFISH_FILE_ATTEMPT_LIMIT)
    store.close()
  })
})
