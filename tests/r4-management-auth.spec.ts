/**
 * R5 §5: management authentication and command binding.
 *
 * 覆盖：`admitOwner` 的 fail-closed 结果、同一 owner Peer 才能进入任何管理路由、MyFish 家族额外要求单一
 * managementOwnerId、Web 变更命令绑定服务端 peer + command id 且幂等/冲突、伪造 body 身份无效。
 */
import { describe, expect, it } from 'vitest'
import { admitOwner, registerHttp, type HttpHost } from '../src/app/http.ts'
import type { ManagementAuthContext } from 'dsh-my-fish'

type Handler = (req: unknown, res: unknown) => Promise<void>
const peers: Record<string, unknown> = {
  owner: { peer: { id: 'owner-peer', principal: { kind: 'owner' } } },
  api: { peer: { id: 'api-peer', principal: { kind: 'api' } } },
  expired: { rejection: 401 },
}
const ownerOf = (mode: string) => ({ get: (name: string) => name === 'connection' ? { admit: () => peers[mode] } : undefined })

describe('R5 management auth: the owner Peer is the only identity', () => {
  it('admits exactly the owner principal and refuses everything else before any lookup', () => {
    expect(admitOwner(ownerOf('owner'), { headers: {} })).toEqual({ ok: true, peerId: 'owner-peer' })
    expect(admitOwner(ownerOf('api'), { headers: {} })).toEqual({ ok: false, status: 403 })
    expect(admitOwner(ownerOf('expired'), { headers: {} })).toEqual({ ok: false, status: 401 })
    expect(admitOwner({ get: () => undefined }, { headers: {} })).toEqual({ ok: false, status: 503 })
    // A body/header claiming an owner identity is never read by the admission.
    expect(admitOwner(ownerOf('api'), { headers: { 'x-owner-id': '10001', cookie: 'owner=1' } })).toEqual({ ok: false, status: 403 })
  })
})

function serve(mode: string, runtime: Partial<Record<keyof HttpHost, unknown>>) {
  let handler: Handler = async () => {}
  const ctx = { webServer: { host: '127.0.0.1', port: 3082, register: (route: { handler: Handler }) => { handler = route.handler; return () => {} } },
    get: (name: string) => name === 'connection' ? { admit: () => peers[mode] } : undefined }
  registerHttp(ctx as never, { ready: Promise.resolve(), ...runtime } as unknown as HttpHost)
  return async (method: string, path: string, body?: unknown) => {
    let status = 0, text = ''
    const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))]
    const req = { method, url: `/orchestrator/api/${path}`,
      headers: { host: '127.0.0.1:3082', 'x-orchestrator-request': '1' },
      async *[Symbol.asyncIterator]() { yield* chunks } }
    await handler(req, { writeHead: (code: number) => { status = code }, end: (data: string) => { text = data } })
    return { status, body: JSON.parse(text) as Record<string, unknown> }
  }
}

describe('R5 management auth: MyFish family binding and command replay', () => {
  const recorded: { command: unknown; auth: ManagementAuthContext }[] = []
  const port = {
    storage: { mode: 'domain' },
    admin: {
      status: async () => ({ revision: 'r', identityRevision: 'r', storageMode: 'domain', timeZone: 'Asia/Shanghai',
        personaRevision: 'p', personaRuleCount: 0, diaryRevision: 'd', diaryEntries: 0, diaryRemoved: 0,
        diaryQuota: { day_key: '', appended: 0 }, samples: { pending: 0, approved: 0, revoked: 0 }, mood: 'disabled',
        generatedAt: '2026-11-19T00:00:00.000Z' }),
      persona: async () => ({ revision: 'p', rules: [] }),
      personaHistory: async () => [],
      diaryView: async () => ({ revision: 'd', entries: [], quota: { day_key: '', appended: 0 }, limits: { daily: 3, entry_code_points: 300, injection_tokens: 1200 } }),
      samplesView: async () => ({ summary: { pending: 0, approved: 0, revoked: 0 }, items: [] }),
      forgetProgress: async () => ({ persona_revoked_sources: 0, diary_removed_entries: 0, expression_revoked_samples: 0 }),
    },
    management: {
      execute: async (command: unknown, auth: ManagementAuthContext) => {
        recorded.push({ command, auth })
        return { command_id: auth.sourceEventRef, source_event_ref: auth.sourceEventRef, verified_actor_ref: 'owner',
          operation: 'expression_review', object_id: 's1', before_revision: 'rev-0', after_revision: 'rev-1',
          policy_epoch: auth.policyEpoch, disposition: 'accepted' }
      },
    },
  }

  it('binds the server-side peer and command id, replays idempotently and conflicts on changed parameters', async () => {
    const call = serve('owner', { managementOwnerId: () => '10001', managementEpoch: () => 7,
      myFish: () => port as never, environmentRule: () => undefined })
    const body = { command_id: 'cmd-12345678', quote_sha256: 'a'.repeat(64), review_revision: 'rev-0' }
    expect(await call('POST', 'myfish/samples/s1/approve', body)).toMatchObject({ status: 200, body: { disposition: 'accepted' } })
    expect(recorded).toHaveLength(1)
    expect(recorded[0]!.auth).toMatchObject({ actor: 'owner', audience: 'owner_private', sourceEventRef: 'web:owner-peer:cmd-12345678', policyEpoch: 7 })
    // Same id + same parameters: the first result, no second mutation.
    expect(await call('POST', 'myfish/samples/s1/approve', body)).toMatchObject({ status: 200 })
    expect(recorded).toHaveLength(1)
    // Same id + different parameters: a conflict, never a silent second review.
    expect(await call('POST', 'myfish/samples/s1/approve', { ...body, review_revision: 'rev-9' }))
      .toEqual({ status: 409, body: { error: 'This command id was already used with different parameters' } })
    // A body that impersonates another actor/audience does not change the server-derived auth.
    expect(await call('POST', 'myfish/samples/s1/approve', { ...body, command_id: 'cmd-87654321', actor_id: 'other', audience: 'group' }))
      .toMatchObject({ status: 200 })
    expect(recorded[1]!.auth.sourceEventRef).toBe('web:owner-peer:cmd-87654321')
    expect(recorded[1]!.auth.audience).toBe('owner_private')
  })

  it('refuses non-owner peers and unbound deployments before the MyFish port is touched', async () => {
    const api = serve('api', { managementOwnerId: () => '10001', myFish: () => port as never })
    expect((await api('GET', 'myfish/status')).status).toBe(403)
    const unbound = serve('owner', { managementOwnerId: () => '', myFish: () => port as never })
    expect(await unbound('GET', 'myfish/status')).toEqual({ status: 403, body: { error: 'Management owner binding is not configured' } })
    const noCore = serve('owner', { managementOwnerId: () => '10001', myFish: () => undefined })
    expect(await noCore('GET', 'myfish/status')).toEqual({ status: 503, body: { error: 'The MyFish core is unavailable' } })
  })
})
