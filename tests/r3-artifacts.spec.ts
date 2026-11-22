/**
 * R3 Artifact 封存/读取/撤权/配额矩阵（RT07～RT12／RT18部分／RT21／RT22，详案 §6.1）。
 *
 * 全部走原 Store（真实 SQLite）+ 原 ArtifactPort（src/app/artifacts.ts）：真实临时文件封存、
 * 规范 manifest hash 重算、机械 ZIP 回读 CRC 校验、配额与撤权账本。发布走真实 artifact_publish
 * effect handler（构造器注册的那一个，不是第二实现）。read_for_execution 不存在（R3 默认关闭）
 * 在这里以 API 形状锁死。真实崩溃窗口的恢复在 r3-outbox / crash-child 覆盖。
 */
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { Artifacts, canonicalJson, manifestHash, zipVerify, MAX_DOCUMENT_BYTES, KV, Store } from '../src/index.ts'
import type { ArtifactsHost, ArtifactManifestV1 } from '../src/app/artifacts.ts'
import type { Effects } from '../src/app/effects.ts'
import type { Ticket } from '../src/core/index.ts'

const dirs: string[] = []
afterAll(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })

const TICKET_ID = 'ticket-artifacts-1'
const REPORT = '# Result\n\nThe task completed; verified facts only in this body.'

interface PublishPayload { ticketId: string; assignmentId?: string; mode: 'report' | 'status_only'; reason?: string }

interface Rig {
    store: Store
    artifacts: Artifacts
    stateDir: string
    workspace: string
    published: { ticketId: string; manifestId: string; manifestRevision: number; filename: string; bytes: number; packageSha256: string }[]
    limits: { maxFilesPerTask: number; maxTaskBytes: number; archiveQuotaBytes: number }
    authorized: boolean
    /** 把一份持久 document 写进票的最终 Report（finalReport durable 形态），供 publisher 效果消费。 */
    setDocument(body: string, artifacts?: { relative_name: string; mime: string }[], kind?: 'result' | 'status_only', state?: 'progress' | 'waiting' | 'ready' | 'blocked' | 'failed' | 'dropped'): void
    /** 通过真实 artifact_publish effect handler 同步执行一次发布（不是测试内的第二实现）。 */
    runPublish(mode: 'report' | 'status_only', reason?: string): Promise<void>
}

function rig(overrides: Partial<Pick<Rig, 'limits' | 'authorized'>> = {}): Rig {
    const stateDir = mkdtempSync(join(tmpdir(), 'r3-artifacts-'))
    dirs.push(stateDir)
    const store = new Store(join(stateDir, 'orchestrator.sqlite'), () => { })
    const workspace = join(stateDir, 'workspace')
    mkdirSync(workspace, { recursive: true })
    const reportOf = (): NonNullable<Ticket['assignments'][number]['report']> => ({ state: 'ready', summary: 'done', at: new Date().toISOString(), revision: 1 })
    const ticket: Ticket = {
        id: TICKET_ID, title: 'R3 artifact ticket', decisionId: 'decision-1', channels: [],
        assignments: [{ id: 'assignment-1', state: 'ended', createdAt: new Date().toISOString(), mode: 'direct', report: reportOf() }],
        inputs: [], undelivered: [], createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
        origin: { triggerId: 'trigger-artifacts-1', triggerIds: ['trigger-artifacts-1'] },
        ended: { at: new Date().toISOString(), by: 'executor', outcome: 'completed' },
        ledgerRevision: 7, mandate: { strength: 'explicit', policyVersion: 'p1', basis: { via: 'addressed', addressed: 'direct' }, actor: { source: 'qq', id: '10001' }, scope: 'small' },
    }
    store.tickets.save(ticket)
    let publishHandler: ((payload: PublishPayload) => Promise<void>) | undefined
    const effects = {
        enqueue: () => { }, cancel: () => { }, idle: async () => { },
        handle: (_kind: string, run: (payload: PublishPayload) => Promise<void>) => { publishHandler = run }
    } as unknown as Effects
    const rigR: Rig = {
        store, artifacts: undefined as unknown as Artifacts, stateDir, workspace, published: [],
        limits: overrides.limits ?? { maxFilesPerTask: 32, maxTaskBytes: 52_428_800, archiveQuotaBytes: 1_073_741_824 },
        authorized: overrides.authorized ?? true,
        setDocument(body, artifacts = [], kind = 'result', state = 'ready') {
            const current = store.tickets.get(TICKET_ID)!
            const assignment = current.assignments[0]!
            assignment.report = { ...reportOf(), state, document: { kind, body, artifacts } }
            store.tickets.save(current)
        },
        async runPublish(mode, reason) {
            if (publishHandler === undefined) throw new Error('artifact_publish handler not registered')
            await publishHandler({ ticketId: TICKET_ID, ...(mode === 'report' ? { assignmentId: 'assignment-1' } : {}), mode, ...(reason ? { reason } : {}) })
        },
    }
    const host: ArtifactsHost = {
        store, effects, stateDir, now: () => new Date().toISOString(),
        workspaceOf: () => workspace,
        limitsOf: () => rigR.limits,
        authorizationHolds: () => rigR.authorized,
        onPublished: info => { rigR.published.push(info) },
    }
    rigR.artifacts = new Artifacts(host)
    return rigR
}

async function publishViaPort(r: Rig, body = REPORT, artifacts: { relative_name: string; mime: string }[] = []): Promise<ArtifactManifestV1 | undefined> {
    const ticket = r.store.tickets.get(TICKET_ID)!
    return await r.artifacts.publishFromDocument(ticket, ticket.assignments[0]!, { kind: 'result', body, artifacts })
}

const storedManifests = (r: Rig): ArtifactManifestV1[] => r.store.keys(KV.artifacts.manifest.prefix)
    .map(name => r.store.get(KV.artifacts.manifest(name.slice(KV.artifacts.manifest.prefix.length)))!)

describe('R3 RT07 every terminal outcome has a real-origin document', () => {
    it('[RT07-POS] a reported document seals to one ready manifest whose hash recomputes bit-for-bit, and the publisher fires once', async () => {
        const r = rig()
        r.setDocument(REPORT)
        await r.runPublish('report')
        const manifests = storedManifests(r)
        expect(manifests).toHaveLength(1)
        const stored = manifests[0]!
        expect(r.store.get(KV.artifacts.publication(stored.manifest_id))?.state).toBe('ready')
        // 规范 hash 可由存储的不可变字段逐位重算（排除自身 hash 与 publication）
        const { manifest_sha256: _hash, ...base } = stored
        expect(manifestHash(base)).toBe(stored.manifest_sha256)
        const names = stored.entries.map(entry => entry.relative_name)
        expect(names).toEqual([...names].sort())
        // 发布回调恰好一次（交付义务来自同一事件）
        expect(r.published).toHaveLength(1)
        expect(r.published[0]!.manifestId).toBe(stored.manifest_id)
        expect(r.published[0]!.packageSha256).toMatch(/^[0-9a-f]{64}$/)
        r.store.close()
    })
    it('[RT07-NEG] a document body over 262144 bytes is refused without silent truncation, and a result kind needs a ready state', async () => {
        const r = rig()
        r.setDocument('x'.repeat(MAX_DOCUMENT_BYTES + 1))
        await expect(r.runPublish('report')).rejects.toThrow('DOCUMENT_TOO_LARGE')
        // result 文档只能由 ready 报告产生：把最终报告的 state 换成 blocked 再试
        r.setDocument('# partial', [], 'result', 'blocked')
        await expect(r.runPublish('report')).rejects.toThrow('RESULT_DOCUMENT_REQUIRES_READY')
        // 超限同样在端口处被拒（publish 不信任调用方已校验）
        r.setDocument(REPORT)
        const ticket = r.store.tickets.get(TICKET_ID)!
        await expect(r.artifacts.publishFromDocument(ticket, ticket.assignments[0]!,
            { kind: 'result', body: 'y'.repeat(MAX_DOCUMENT_BYTES + 1), artifacts: [] })).rejects.toThrow('DOCUMENT_TOO_LARGE')
        r.store.close()
    })
})

describe('R3 explicit Markdown package filenames', () => {
    it('seals the exact safe owner-requested filename into the manifest and delivery package', async () => {
        const r = rig()
        r.setDocument(REPORT)
        const ticket = r.store.tickets.get(TICKET_ID)!
        ticket.assignments[0]!.report!.document!.packageFilename = 'task-r4r5-task1.md'
        r.store.tickets.save(ticket)
        await r.runPublish('report')
        const manifest = storedManifests(r)[0]!
        expect(manifest.package_filename).toBe('task-r4r5-task1.md')
        expect(r.published[0]!.filename).toBe('task-r4r5-task1.md')
        const { manifest_sha256: _hash, ...base } = manifest
        expect(manifestHash(base)).toBe(manifest.manifest_sha256)
        await expect(r.artifacts.publishFromDocument(ticket, ticket.assignments[0]!, {
            kind: 'result', body: '# valid', artifacts: [], packageFilename: '../unsafe.md',
        })).rejects.toThrow('INVALID_DOCUMENT_FILENAME')
        await expect(r.artifacts.publishFromDocument(ticket, ticket.assignments[0]!, {
            kind: 'result', body: 'x'.repeat(65_537), artifacts: [], packageFilename: 'task-r4r5-task1.md',
        })).rejects.toThrow('NAMED_MARKDOWN_TOO_LARGE')
        r.store.close()
    })
})

describe('R3 RT08/RT12 idempotency, revisions and the crash window', () => {
    it('[RT08-POS] finalReport durable → Assignment closed → unpublished: reconcile converges on sealed bytes and never re-opens the owner', async () => {
        const r = rig()
        r.setDocument(REPORT)
        await r.runPublish('report')
        const id = r.published[0]!.manifestId
        // 把 publication 打回 pending（模拟 ready 写之前崩溃），字节已在封存根
        r.store.set(KV.artifacts.publication(id), { manifest_id: id, state: 'pending', at: new Date().toISOString() })
        const before = r.store.tickets.get(TICKET_ID)!
        const recovered = r.artifacts.reconcile()
        expect(recovered.ready).toBe(1)
        expect(r.store.get(KV.artifacts.publication(id))?.state).toBe('ready')
        expect(r.store.tickets.get(TICKET_ID)!.assignments).toHaveLength(before.assignments.length)
        // 同源同内容重复 publish 幂等：同一 manifest id，不产生新版本
        const ticket = r.store.tickets.get(TICKET_ID)!
        const again = await r.artifacts.publishFromDocument(ticket, ticket.assignments[0]!, { kind: 'result', body: REPORT, artifacts: [] })
        expect(again!.manifest_id).toBe(id)
        r.store.close()
    })
    it('[RT08-NEG] a pending manifest whose bytes are missing fails closed without re-running any execution', async () => {
        const r = rig()
        r.setDocument(REPORT)
        await r.runPublish('report')
        const id = r.published[0]!.manifestId
        r.store.set(KV.artifacts.publication(id), { manifest_id: id, state: 'pending', at: new Date().toISOString() })
        const stored = r.store.get(KV.artifacts.manifest(id))!
        rmSync(join(r.stateDir, 'artifacts', 'content', stored.entries[0]!.sha256))
        const recovered = r.artifacts.reconcile()
        expect(recovered.failed).toBe(1)
        const publication = r.store.get(KV.artifacts.publication(id))
        expect(publication?.state).toBe('failed')
        expect(publication?.failure).toContain('not re-run')
        r.store.close()
    })
    it('[RT12-NEG] changed content publishes a NEW revision with supersedes, never overwriting the old version', async () => {
        const r = rig()
        const first = await publishViaPort(r, REPORT)
        const second = await publishViaPort(r, '# Result\n\nCorrected conclusion after verification.')
        expect(second!.manifest_id).not.toBe(first!.manifest_id)
        expect(second!.manifest_revision).toBe(first!.manifest_revision + 1)
        expect(second!.supersedes_manifest_id).toBe(first!.manifest_id)
        // 旧版本原样保留
        expect(r.store.get(KV.artifacts.manifest(first!.manifest_id))?.manifest_sha256).toBe(first!.manifest_sha256)
        r.store.close()
    })
})

describe('R3 RT10/RT11 sealing path rules and the bounded package', () => {
    it('[RT11-POS] a single Markdown ships as MD; multiple artifacts ship as a verified fixed-order ZIP with index and manifest', async () => {
        const r = rig()
        writeFileSync(join(r.workspace, 'result-data.csv'), 'a,b\n1,2\n')
        r.setDocument(REPORT)
        await r.runPublish('report')
        const singleId = r.published[0]!.manifestId
        const staged1 = r.artifacts.prepareDelivery(singleId, 'attempt-1', 'intent-1')
        expect(staged1.filename.endsWith('.md')).toBe(true)
        expect(readFileSync(staged1.stagingPath).length).toBe(staged1.bytes)
        // 多必要产物：ZIP 固定排序 + index + manifest；包内不含自身 hash 自引用
        r.setDocument(REPORT + '\n\nwith data', [{ relative_name: 'result-data.csv', mime: 'text/csv' }])
        await r.runPublish('report')
        const zipId = r.published[1]!.manifestId
        const staged2 = r.artifacts.prepareDelivery(zipId, 'attempt-2', 'intent-2')
        expect(staged2.filename.endsWith('.zip')).toBe(true)
        const zipBytes = readFileSync(staged2.stagingPath)
        const entries = zipVerify(zipBytes)
        const names = entries.map(entry => entry.name)
        expect(names[0]).toBe('index.md')
        expect(names[1]).toBe('manifest.json')
        expect(names.indexOf('result-data.csv')).toBeGreaterThan(1)
        expect(names.indexOf('report.md')).toBeGreaterThan(1)
        // CRC 逐条回验已在 zipVerify 内完成；损坏字节必须被拒绝
        const corrupted = Buffer.from(zipBytes)
        corrupted[corrupted.length - 12] = (corrupted[corrupted.length - 12]! + 1) % 256
        expect(() => zipVerify(corrupted)).toThrow()
        r.store.close()
    })
    it('[RT10-POS] symlink, directory, traversal and denied-name artifacts are refused before any byte is sealed', async () => {
        const r = rig()
        writeFileSync(join(r.workspace, 'secret.txt'), 'plain')
        symlinkSync(join(r.workspace, 'secret.txt'), join(r.workspace, 'link.txt'))
        mkdirSync(join(r.workspace, 'a-dir'))
        writeFileSync(join(r.workspace, 'server.log'), 'log line')
        await expect(publishViaPort(r, REPORT, [{ relative_name: 'link.txt', mime: 'text/plain' }])).rejects.toThrow('ARTIFACT_PATH_SYMLINK')
        await expect(publishViaPort(r, REPORT, [{ relative_name: 'a-dir', mime: 'text/plain' }])).rejects.toThrow()
        await expect(publishViaPort(r, REPORT, [{ relative_name: '../outside.txt', mime: 'text/plain' }])).rejects.toThrow('ARTIFACT_PATH_')
        await expect(publishViaPort(r, REPORT, [{ relative_name: '.git/config', mime: 'text/plain' }])).rejects.toThrow('ARTIFACT_ENTRY_DENIED')
        await expect(publishViaPort(r, REPORT, [{ relative_name: 'server.log', mime: 'text/plain' }])).rejects.toThrow('ARTIFACT_ENTRY_DENIED')
        await expect(publishViaPort(r, REPORT, [{ relative_name: 'id_rsa', mime: 'text/plain' }])).rejects.toThrow('ARTIFACT_ENTRY_DENIED')
        // 拒绝后零封存字节
        expect(readdirSync(join(r.stateDir, 'artifacts', 'content'))).toHaveLength(0)
        r.store.close()
    })
    it('[RT10-NEG] sealed bytes never change when the workspace file changes afterwards', async () => {
        const r = rig()
        writeFileSync(join(r.workspace, 'data.bin'), Buffer.from([1, 2, 3]))
        const manifest = await publishViaPort(r, REPORT, [{ relative_name: 'data.bin', mime: 'application/octet-stream' }])
        const entry = manifest!.entries.find(item => item.relative_name === 'data.bin')!
        const sealed = readFileSync(join(r.stateDir, 'artifacts', 'content', entry.sha256))
        expect(sealed).toEqual(Buffer.from([1, 2, 3]))
        // 工作区文件后来被改：封存根的字节与 hash 不变
        writeFileSync(join(r.workspace, 'data.bin'), Buffer.from([9, 9]))
        expect(readFileSync(join(r.stateDir, 'artifacts', 'content', entry.sha256))).toEqual(sealed)
        r.store.close()
    })
})

describe('R3 RT09 the ledger status-only fallback', () => {
    it('[RT09-POS] a status-only manifest binds the real ledger revision, omits absent references, and invents no outcome', async () => {
        const r = rig()
        const ticket = r.store.tickets.get(TICKET_ID)!
        const manifest = await r.artifacts.publishStatusOnly(ticket, 'owner_unavailable')
        expect(manifest?.origin.kind).toBe('ledger_status')
        expect(manifest?.origin).toMatchObject({ ticket_id: ticket.id, ledger_revision: 7 })
        // 票确有 Assignment/Report：last_execution/last_report_revision 携带真实值
        expect((manifest!.origin as { last_execution?: unknown }).last_execution).toMatchObject({ assignment_id: 'assignment-1', owner_epoch: 1 })
        expect((manifest!.origin as { last_report_revision?: unknown }).last_report_revision).toBe(1)
        const bodyEntry = manifest!.entries[0]!
        const sealedBody = readFileSync(join(r.stateDir, 'artifacts', 'content', bodyEntry.sha256)).toString('utf8')
        expect(sealedBody).toContain('owner_unavailable')
        expect(sealedBody).not.toContain('completed the task')
        // 无 Assignment 的票：引用省略，不补 0
        const empty: Ticket = { ...ticket, id: 'ticket-empty-2', assignments: [], inputs: [], undelivered: [], ledgerRevision: 3 }
        r.store.tickets.save(empty)
        const fallback = await r.artifacts.publishStatusOnly(empty, 'owner_unavailable')
        expect(fallback?.origin).toMatchObject({ ledger_revision: 3 })
        expect((fallback!.origin as { last_execution?: unknown }).last_execution).toBeUndefined()
        expect((fallback!.origin as { last_report_revision?: unknown }).last_report_revision).toBeUndefined()
        r.store.close()
    })
    it('[RT09-NEG] result and ledger_status origins cannot mix: each publish path produces exactly its own origin kind', async () => {
        const r = rig()
        r.setDocument(REPORT)
        await r.runPublish('report')
        expect(storedManifests(r).every(manifest => manifest.origin.kind === 'execution_report')).toBe(true)
        // status-only 路径永远是 ledger_status，且正文不携带任何执行结果
        const ticket = r.store.tickets.get(TICKET_ID)!
        const fallback = await r.artifacts.publishStatusOnly(ticket, 'owner_unavailable')
        expect(fallback!.origin.kind).toBe('ledger_status')
        r.store.close()
    })
})

describe('R3 RT21 inspection is metadata-only and historical reads stay closed', () => {
    it('[RT21-POS] no read_for_execution exists on the port; inspect never returns a path or a body', async () => {
        const r = rig()
        r.setDocument(REPORT)
        await r.runPublish('report')
        const id = r.published[0]!.manifestId
        const artifacts = r.artifacts as unknown as Record<string, unknown>
        // R3 默认关闭历史读取：ArtifactPort 上不存在任何 read_for_execution 入口
        expect(artifacts['read_for_execution']).toBeUndefined()
        expect(artifacts['readForExecution']).toBeUndefined()
        const view = r.artifacts.inspect(id)
        expect(view?.publication).toBe('ready')
        expect(JSON.stringify(view)).not.toContain('artifacts/content')
        expect(JSON.stringify(view)).not.toContain('# Result')
        // 查无权限与查无对象对低权限不区分：都是 undefined / 同形状视图
        expect(r.artifacts.inspect('missing-manifest')).toBeUndefined()
        r.store.close()
    })
    it('[RT21-NEG] a revoked manifest reflects its denied state through the same metadata view', async () => {
        const r = rig()
        r.setDocument(REPORT)
        await r.runPublish('report')
        const id = r.published[0]!.manifestId
        r.artifacts.revoke(id, 'owner revoked')
        expect(r.artifacts.inspect(id)?.publication).toBe('revoked')
        r.store.close()
    })
})

describe('R3 RT22 quotas, revocation and restore refusal', () => {
    it('[RT22-POS] a full per-task or archive quota stops NEW archives and keeps the status-only reserve open', async () => {
        const r = rig({ limits: { maxFilesPerTask: 1, maxTaskBytes: 100, archiveQuotaBytes: 1_073_741_824 } })
        await publishViaPort(r)
        // 配额满：新增被拒
        await expect(publishViaPort(r, '# Result\n\nsecond')).rejects.toThrow('ARTIFACT_QUOTA')
        // status-only 预留：配额满也放行
        const ticket = r.store.tickets.get(TICKET_ID)!
        const fallback = await r.artifacts.publishStatusOnly(ticket, 'owner_unavailable')
        expect(fallback).toBeDefined()
        r.store.close()
    })
    it('[RT22-NEG] revoke denies durably first, a cleanup failure stays visible, restore does not exist, and delivery is refused', async () => {
        const r = rig()
        r.setDocument(REPORT)
        await r.runPublish('report')
        const id = r.published[0]!.manifestId
        // 清理失败可见：把 content 目录设为只读，unlink 失败后 publication 记录 cleanup_failed
        const contentDir = join(r.stateDir, 'artifacts', 'content')
        chmodSync(contentDir, 0o500)
        const revoked = r.artifacts.revoke(id, 'owner revoked')
        expect(revoked.state).toBe('revoked')
        const publication = r.store.get(KV.artifacts.publication(id))
        expect(publication?.state).toBe('revoked')
        expect(publication?.revocation?.cleanup_failed).toBe(true)
        chmodSync(contentDir, 0o700)
        // restore 不存在：撤权是终态，没有复活 API
        const artifacts = r.artifacts as unknown as Record<string, unknown>
        expect(artifacts['restore']).toBeUndefined()
        expect(artifacts['unrevoke']).toBeUndefined()
        // 撤权后 prepare_delivery 拒绝
        expect(() => r.artifacts.prepareDelivery(id, 'attempt-x', 'intent-x')).toThrow('ARTIFACT_NOT_READY')
        r.store.close()
    })
})

describe('R3 manifest canonicalization', () => {
    it('canonicalJson sorts keys recursively and manifestHash excludes itself and publication', () => {
        expect(canonicalJson({ b: 1, a: { d: 2, c: [3, { z: 1, y: 2 }] } })).toBe('{"a":{"c":[3,{"y":2,"z":1}],"d":2},"b":1}')
        const base = {
            schema_version: 1 as const, manifest_id: 'm1', manifest_revision: 1, ticket_id: 't', created_at: 'now',
            origin: { kind: 'ledger_status' as const, ticket_id: 't', ledger_revision: 1 },
            subject_id: 't', audience: 'owner_private' as const, entries: []
        }
        expect(manifestHash(base)).toBe(manifestHash({ ...base, manifest_revision: 1 }))
        expect(manifestHash(base)).not.toBe(manifestHash({ ...base, manifest_revision: 2 }))
    })
})
