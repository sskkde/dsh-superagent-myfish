/**
 * [E02-POS-01] The real plugin entry drives the whole product chain: `apply(ctx, config)` constructs the
 * product Runtime itself (original Store/Engine/Effects/Outbox), the REAL QQ bridge's transport
 * authentication admits the handler registration, and an owner's chat message flows bridge → authenticated
 * handler → Router decision → Dialogue role → unique Outbox → qq SourceKind → bridge send → mock OneBot.
 * The test never calls `new Runtime(...)` or `bridge.setRouterHandler(...)` itself — `apply` does both.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import net from 'node:net'
import { Context } from '@deepseek-ai/cordis'
import { SettingsSchema } from '../src/policy.ts'
import { Commands } from '../src/infra/commands.ts'
import { Store } from '../src/index.ts'
import { KV } from '../src/kv.ts'
import { key } from '../src/core/ids.ts'
import { credentialHelper, workerGitConfig } from '../src/infra/environment.ts'
import type { Approvals } from '../src/router/approval.ts'
import { CHAT, MEMBER, jobRegistry, subagentRuntime } from './fixtures/host.ts'

const here = new URL('.', import.meta.url).pathname
const workspaceRoot = resolve(here, '../..')
const qqRoot = resolve(workspaceRoot, 'dsh-qq-onebot-bridge-myfish-fork')

let directory: string
beforeEach(async () => { directory = mkdtempSync(join(tmpdir(), 'e02-apply-')) })
afterEach(async () => { vi.restoreAllMocks(); rmSync(directory, { recursive: true, force: true }) })

const freePort = async (): Promise<number> => await new Promise(resolvePromise => {
  const server = net.createServer()
  server.listen(0, '127.0.0.1', () => { const { port } = server.address() as { port: number }; server.close(() => resolvePromise(port)) })
})

interface FakeAgent { id: string; status: string; followup: ReturnType<typeof vi.fn>; session: { snapshotEvents: () => unknown[] }; whenIdle: () => Promise<void>; cancel: ReturnType<typeof vi.fn> }

it('[E02-POS-01] apply(ctx, config) assembles the product chain; the authenticated bridge carries a Dialogue reply to the mock OneBot', async () => {
  // Outbound CLI commands answer exactly like the host fixture's seeds (setup validation only).
  const AGENT = join(directory, 'agent-gh'), BOT = join(directory, 'lark-bot')
  const repository = { default_branch: 'master', permissions: { push: true } }
  vi.spyOn(Commands.prototype, 'gh').mockImplementation(async args => args[1] === 'user' ? { login: 'agent-bot' } : repository)
  vi.spyOn(Commands.prototype, 'lark').mockResolvedValue({ users: [{ member_id: MEMBER, name: 'Alice' }], has_more: false })
  vi.spyOn(Commands.prototype, 'git').mockResolvedValue('')
  vi.spyOn(Commands.prototype, 'run').mockResolvedValue('{"ok":true,"data":{}}')
  for (const cli of [AGENT, BOT]) writeFileSync(cli, '#!/bin/sh\n', { mode: 0o755 })

  // Fake host session surface (the same shape startRuntime uses): sessions exist, produce no model text.
  const agents = new Map<string, FakeAgent>()
  const steps = new Map<string, () => void>()
  const sessionTools = new Map<string, Map<string, { execute: (args: unknown) => Promise<unknown> }>>()
  const controller = {
    // RC2 create contract: setup completes BEFORE the handle publishes; the per-agent ctx carries the
    // tools/systemPrompt/skills surface the product sessions decorate.
    create: vi.fn(async ({ sessionId, setup }: { sessionId: string; setup?: (agentCtx: unknown, agent: unknown) => Promise<unknown> }) => {
      if (agents.has(sessionId)) return { agent: agents.get(sessionId), dispose: async () => {} }
      const agentCtx = new Context()
      const toolsMap = new Map<string, { execute: (args: unknown) => Promise<unknown> }>()
      sessionTools.set(sessionId, toolsMap)
      agentCtx.reflect.provide('tools', { register: (tool: { name: string; execute: (args: unknown) => Promise<unknown> }) => { toolsMap.set(tool.name, tool); return () => toolsMap.delete(tool.name) }, get: () => undefined, restrict: () => () => {}, guard: () => () => {} })
      agentCtx.reflect.provide('skills', { register: () => () => {} })
      agentCtx.reflect.provide('systemPrompt', { section: () => () => {} })
      const agent: FakeAgent = {
        id: sessionId, status: 'idle', followup: vi.fn(), cancel: vi.fn(),
        session: { snapshotEvents: () => [] },
        whenIdle: () => Promise.resolve(),
      }
      await setup?.(agentCtx, agent)
      agents.set(sessionId, agent)
      steps.set(sessionId, () => {})
      return { agent, dispose: async () => {} }
    }),
    selectModel: vi.fn(async () => {}), resolveAgent: vi.fn(async (id: string) => agents.has(id) ? { agent: agents.get(id) } : { error: { code: 'session/not-found' } }),
    rename: vi.fn(async () => {}), prompt: vi.fn(), inspect: vi.fn(async () => ({ events: [] })),
  }
  const reader = { read: async () => ({ events: [] }), [Symbol.asyncDispose]: async () => {} }
  const persistence = { flush: vi.fn(async () => {}), open: vi.fn(async () => reader) }
  let httpHandler: ((req: unknown, res: { writeHead: (code: number) => void; end: (data?: string) => void }) => Promise<void>) | undefined
  const webServer = { host: '127.0.0.1', port: 0, register: (route: { handler: typeof httpHandler }) => { httpHandler = route.handler; return () => {} } }
  const jobs = jobRegistry(((id: string) => agents.get(id)) as never)
  const subagents = subagentRuntime(agents as never)

  // Seed the store the Runtime will open: sources configured so setup completes (deployment gates pause).
  const stateDir = join(directory, 'state')
  const seeded = new Store(join(stateDir, 'orchestrator.sqlite'))
  const sources = { github: { enabled: true, config: { repository: 'acme/widgets', cli: AGENT } }, feishu: { enabled: true, config: { cli: BOT, chats: [{ chatId: CHAT, listen: 'all' }], directMessages: true } } }
  seeded.saveSettings(SettingsSchema.parse({ ...seeded.settings(), sources,
    policy: { ...seeded.settings().policy, sources: { feishu: { allowed: [{ id: MEMBER, name: 'Alice' }] }, github: { allowed: [{ id: 'alice' }] }, qq: { allowed: [{ id: '10001', name: 'Owner' }] } } } }))
  seeded.close()

  // REAL QQ bridge (router-only) on loopback with a real OneBot server; the bridge is provided AS the
  // qqBridge service, so `apply`'s `ctx.inject(['qqBridge'])` registers against it — the test never does.
  const { QQBridge } = await import(resolve(qqRoot, 'lib/bridge.js'))
  const { OneBotServer } = await import(resolve(qqRoot, 'lib/onebot.js'))
  const onebotPort = await freePort()
  const quietLogger = { info() {}, warn() {}, error() {}, debug() {} }
  const onebot = new OneBotServer({ host: '127.0.0.1', port: onebotPort, cwd: stateDir, botQq: 90000 }, quietLogger)
  const bridge = new QQBridge(
    { logger: quietLogger, on: () => () => {} },
    { cwd: stateDir, routerOnly: true, botQq: 90000, routerAuthToken: 'e02-transport-token', allowGroups: [20001], allowUsers: [10001], hostCapability: 'e02-host-capability' },
    onebot, quietLogger,
  )
  const started = await onebot.start({ timeoutMs: 8000 })
  expect(started.ok).toBe(true)

  const ctx = new Context()
  const services: Record<string, unknown> = {
    agents: Object.assign(agents, { create: controller.create }),
    sessionController: controller, sessionPersistence: persistence,
    agentDefaultModel: { currentSelection: () => ({ provider: 'host-provider', model: 'host-model' }) },
    workspaceRegistry: { create: async (cwd: string) => ({ id: cwd }) },
    permissionPresets: { set: () => {} },
    tools: { register: () => () => {} },
    systemPrompt: { section: () => () => {} },
    skills: { register: () => () => {} },
    webServer, llm: { resolveCallConfig: vi.fn(async (value: unknown) => value) },
    // Setup's deployment probes answer exactly like the host fixture's seeds.
    subprocess: { spawn: vi.fn((spec: { argv: readonly string[] }) => {
      const answers: Record<string, string> = {
        [`${AGENT} api user`]: '{"login":"agent-bot","id":7}',
        [`${AGENT} api repos/acme/widgets --jq {name: .full_name, push: .permissions.push}`]: '{"name":"acme/widgets","push":true}\n',
        [`${BOT} auth status`]: JSON.stringify({ appId: 'cli_bot', brand: 'feishu', identities: { bot: { status: 'ready' } } }),
        [`${BOT} config strict-mode`]: 'strict-mode: bot (source: profile)',
        [`${BOT} api GET /open-apis/bot/v3/info --as bot --format ndjson`]: '{"bot":{"open_id":"ou_bot"},"code":0,"msg":"ok"}',
        ['git config -z --show-origin --get-all credential.https://github.com.helper']: `file:${workerGitConfig(stateDir)}\0${credentialHelper(AGENT)}\0`,
        ['git config -z --show-scope --get-regexp ^(credential\\..*|http\\..*extraheader)$']: `global\0credential.helper\n\0global\0credential.https://github.com.helper\n${credentialHelper(AGENT)}\0`,
      }
      const argv = [...spec.argv]
      while (argv[0] === 'env' || /^[A-Z_]+=/.test(argv[0] ?? '')) argv.shift()
      const text = answers[argv.join(' ')] ?? ''
      const reader = (value: string) => ({ readFrom: () => ({ text: value, nextOffset: value.length, lossy: false }) })
      const exited = { exitCode: 0, signal: null }
      return { done: Promise.resolve(exited), collected: { stdout: reader(text), stderr: reader('') } }
    }) },
    jobs: jobs.service, subagents: subagents.service,
  }
  for (const [name, service] of Object.entries(services)) ctx.reflect.provide(name, service)
  // The settings and qqBridge services resolve through the host seam the way DSH attaches them
  // (ctx.provide + property), which `apply`'s `ctx.inject([...])` requires.
  ctx.provide('settings')
  ;(ctx as unknown as { settings: unknown }).settings = { configure: () => {}, describe: () => {} }
  // The core plugin's identity snapshot service, exposed the way the DSH host exposes services.
  ctx.provide('myFishCore')
  ;(ctx as unknown as { myFishCore: unknown }).myFishCore = (await import(resolve(workspaceRoot, 'dsh-my-fish/lib/index.js'))).createMyFishCore()
  const { attachExtensionService } = await import(resolve(qqRoot, 'lib/extension.js'))
  // Log the registration result: a refusal (or a thrown one) is what silences the chain.
  // The bridge object handed to the plugin keeps the real setRouterHandler/sendRouterText seams.
  const bridged = {
    setRouterHandler: (handler: unknown, options?: { capability?: string }) => (bridge as unknown as { setRouterHandler: (h: unknown, o?: { capability?: string }) => unknown }).setRouterHandler(handler, options),
    sendRouterText: (payload: unknown, options?: { capability?: string }) => (bridge as unknown as { sendRouterText: (p: unknown, o?: { capability?: string }) => unknown }).sendRouterText(payload, options),
  }
  attachExtensionService(ctx as never, bridged as never)

  const { apply } = await import('../src/index.ts')
  const config = {
    stateDir, promptMaxChars: 100_000, admissionContextMaxPages: 200, admissionContextTimeoutMs: 8000,
    channelPolicy: { get: () => ({ ownerIds: ['10001'], allowedGroups: [20001], transportToken: 'e02-transport-token', hostCapability: 'e02-host-capability' }) },
  }
  await apply(ctx as never, config as never)
  // The bridge only routes inbound frames once it started (it subscribes to the server events).
  bridge.start()
  // The product Runtime is reachable as the plugin's service; the test NEVER constructed it directly.
  // F01: the approvals field is typed with the REAL Approvals (the Store-KV authority adapter) — the old
  // hand-written shape invented a keys() method that does not exist and lied to typecheck.
  const runtime = (ctx as unknown as { orchestrator: {
    store: Store; ready: Promise<void>; processingPaused: boolean; receive: (t: unknown) => unknown
    approvals: Approvals
  } }).orchestrator
  expect(runtime).toBeDefined()
  expect(runtime.store).toBeInstanceOf(Store)

  // Mock OneBot client on the REAL server: owner's private chat message in.
  const { default: WebSocket } = await import(resolve(qqRoot, 'node_modules/ws/index.js'))
  const replies: { action: string; payload: Record<string, unknown> }[] = []
  const socket = new WebSocket(`ws://127.0.0.1:${onebotPort}`)
  await new Promise<void>((resolvePromise, rejectPromise) => {
    socket.on('open', () => resolvePromise())
    socket.on('error', rejectPromise)
    socket.on('message', (raw: unknown) => {
      const frame = JSON.parse(String(raw)) as { echo?: string; action?: string; payload?: Record<string, unknown> }
      if (frame.echo !== undefined && frame.action?.startsWith('send_')) {
        replies.push({ action: frame.action, payload: frame as unknown as Record<string, unknown> })
        socket.send(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: `MOCK-${replies.length}` }, echo: frame.echo }))
      }
    })
  })
  socket.send(JSON.stringify({
    self_id: 90000, time: Math.floor(Date.now() / 1000), post_type: 'message', message_type: 'private',
    user_id: 10001, message_id: 'e02-msg-1', raw_message: '你好', message: '你好',
    sender: { user_id: 10001, nickname: 'owner' }, sub_type: 'friend',
  }))
  // The Router routes an owner's private chat to the Brain; its decision tool (registered by the real
  // decorateRole inside the real role session) is driven exactly as a model tool call would drive it.
  const deadlineBrain = Date.now() + 15_000
  while (![...agents.keys()].some(id => id.startsWith('role-')) && Date.now() < deadlineBrain) await new Promise(resolvePromise => setTimeout(resolvePromise, 100))
  const brainSession = [...sessionTools.keys()].find(id => sessionTools.get(id)?.has('brain_decide'))
  expect(brainSession).toBeDefined()
  // Count the REAL product tool executions this entry drives (not an inference from persisted state).
  let brainDecideCalls = 0
  const brainTools = sessionTools.get(brainSession!)!
  const decisionTool = brainTools.get('brain_decide')!
  brainTools.set('brain_decide', { execute: async (args: unknown) => { brainDecideCalls++; return await decisionTool.execute(args) } })
  const waitForBrainBound = async (sessionId: string, triggerId: string): Promise<void> => {
    const brainAgent = agents.get(sessionId)!
    const bound = (): boolean => {
      const call = (brainAgent.followup as unknown as { mock: { calls: unknown[][] } }).mock.calls.at(-1)
      const message = (call?.[0] ?? null) as { content: { text: string }[] } | null
      const text = message?.content.map((block: { text: string }) => block.text).join('') ?? ''
      return text.includes(triggerId)
    }
    const deadline = Date.now() + 15_000
    while (!bound() && Date.now() < deadline) await new Promise(resolvePromise => setTimeout(resolvePromise, 100))
    expect(bound()).toBe(true)
  }
  const latestTriggerId = (): { id: string } => JSON.parse(String((runtime.store as unknown as { db: { prepare: (sql: string) => { all: () => { value: unknown }[] } } }).db.prepare('SELECT value FROM trigger').all().at(-1)!.value)) as { id: string }
  await waitForBrainBound(brainSession!, latestTriggerId().id)
  const firstDecision = await sessionTools.get(brainSession!)!.get('brain_decide')!.execute({ trigger_id: latestTriggerId().id, kind: 'ignore', reason: 'chat' })
  expect(firstDecision).toMatchObject({ decision: 'ignore' })
  // One owner private task request becomes a ticket through the real Brain decision tool; the creation
  // acknowledgement is composed by the DIALOGUE role and delivered via the unique Outbox to the bridge.
  socket.send(JSON.stringify({
    self_id: 90000, time: Math.floor(Date.now() / 1000), post_type: 'message', message_type: 'private',
    user_id: 10001, message_id: 'e02-msg-2', raw_message: '请把回归修一下', message: '请把回归修一下',
    sender: { user_id: 10001, nickname: 'owner' }, sub_type: 'friend',
  }))
  const deadlineTrigger = Date.now() + 10_000
  while ((runtime.store as unknown as { db: { prepare: (sql: string) => { all: () => unknown[] } } }).db.prepare('SELECT value FROM trigger').all().length < 2 && Date.now() < deadlineTrigger) await new Promise(resolvePromise => setTimeout(resolvePromise, 100))
  await waitForBrainBound(brainSession!, latestTriggerId().id)
  const accepted = await sessionTools.get(brainSession!)!.get('brain_decide')!.execute({ trigger_id: latestTriggerId().id, kind: 'accept', title: '修复回归', scope: '修复回归', worktree_name: 'fix-regression' })
  expect(accepted).toMatchObject({ decision: 'accept' })
  expect(brainDecideCalls).toBe(2)
  // The chain runs: accept -> ticket.created -> enqueueTicketAck -> Dialogue role turn -> Outbox -> bridge send.
  const deadline = Date.now() + 15_000
  while (replies.length === 0 && Date.now() < deadline) await new Promise(resolvePromise => setTimeout(resolvePromise, 100))
  expect(replies.length).toBeGreaterThan(0)
  expect(replies[0]!.action).toBe('send_private_msg')
  // The receipt the Outbox persisted is the only send fact: kind acknowledgement, owner-private target,
  // delivery attempt settled sent through the real SourceRegistry -> bridge seam.
  await new Promise(resolvePromise => setTimeout(resolvePromise, 300))
  const storeRows = (runtime.store as unknown as { db: { prepare: (sql: string) => { all: () => { value: unknown }[] } } }).db.prepare('SELECT value FROM outbox').all().map(row => JSON.parse(String(row.value))) as { id: string; kind: string; status: string; channel: { address: { conversation_id: string; kind: string } }; delivery?: { state: string } }[]
  const ackRow = storeRows.find(row => row.kind === 'acknowledgement')
  expect(ackRow).toBeDefined()
  expect(ackRow!.status).toBe('sent')
  expect(ackRow!.channel.address).toMatchObject({ conversation_id: '10001', kind: 'private' })
  expect(ackRow!.delivery?.state).toBe('sent')
  // The group conversation received nothing, and the product roles ran inside the apply-built Runtime.
  expect(storeRows.every(row => row.channel.address.kind === 'private')).toBe(true)
  expect([...(runtime as unknown as { roleSessions: { keys: () => string[] } }).roleSessions.keys()].length).toBeGreaterThanOrEqual(2)

  // [B06] Approval matrix through the SAME authenticated bridge handler. This is a combination test with a
  // MOCK host API (not the real RC2 isolated host): apply-built Runtime + real QQ bridge + mock OneBot frames.
  const ticket = runtime.store.tickets.get((accepted as { ticket: string }).ticket)!
  const assignment = ticket.assignments.at(-1)!
  const approvalBase = { ticketId: ticket.id, assignmentId: assignment.id, ownerEpoch: ticket.assignments.length,
    action: 'write', argsDigest: 'args-1', target: 'workspace/readme.md', audience: 'owner-private',
    scope: `qq:private:10001`, recipient: '10001', manifestDigest: 'manifest-1' }
  const sendMsg = (messageId: string, text: string, options: { group?: boolean; userId?: number } = {}): void => {
    const privateFrame = { post_type: 'message', message_type: 'private', user_id: options.userId ?? 10001,
      message_id: messageId, raw_message: text, message: text,
      sender: { user_id: options.userId ?? 10001, nickname: 'owner' }, sub_type: 'friend' }
    const groupFrame = { post_type: 'message', message_type: 'group', group_id: 20001, user_id: options.userId ?? 10001,
      message_id: messageId, raw_message: text, message: text,
      sender: { user_id: options.userId ?? 10001, nickname: 'owner' }, sub_type: 'normal' }
    socket.send(JSON.stringify({ self_id: 90000, time: Math.floor(Date.now() / 1000), ...(options.group ? groupFrame : privateFrame) }))
  }
  const waitUntil = async (predicate: () => boolean, ms = 10_000): Promise<void> => {
    const until = Date.now() + ms
    while (!predicate() && Date.now() < until) await new Promise(resolvePromise => setTimeout(resolvePromise, 100))
    expect(predicate()).toBe(true)
  }
  // F01: consumption is counted from the DURABLE authority (the original Store's approval KV family), reading each
  // record through the same typed keys the ledger writes — never through an invented in-memory keys().
  const approvalRecord = (id: string): { consumedAt: string | null; revokedAt: string | null } | undefined =>
    runtime.store.get(KV.approvals.request(id))
  const consumedRecords = (): number => runtime.store.keys(KV.approvals.request)
    .map(name => runtime.store.get(name))
    .filter(record => record !== undefined && record.consumedAt !== null).length
  const consumeSpy = vi.spyOn(runtime.approvals, 'consume')
  // The runtime derives each approval-status receipt id as key('approval-status', approvalId, triggerId)
  // (src/app/runtime.ts enqueueApprovalStatus) — content-hashed, so the rows are identified by the same
  // derivation, not by an id prefix.
  const approvalStatusReceiptId = (approvalId: string, messageId: string): string => key('approval-status', approvalId, `qq:v1:90000:private:10001:${messageId}`)
  const approvalStatusRows = (approvalId: string, messageId: string): number => (runtime.store as unknown as { db: { prepare: (sql: string) => { all: () => { value: unknown }[] } } }).db.prepare('SELECT value FROM outbox').all()
    .map(row => JSON.parse(String(row.value)) as { id: string }).filter(row => row.id === approvalStatusReceiptId(approvalId, messageId)).length
  const consumedBefore = consumedRecords()
  // owner private exact approve ID -> one durable consumption; the normal status goes through Dialogue/Outbox.
  const approveRequest = runtime.approvals.request(approvalBase)
  sendMsg('e02-approve-1', `批准 ${approveRequest.id}`)
  await waitUntil(() => approvalRecord(approveRequest.id)?.consumedAt != null)
  expect(consumedRecords()).toBe(consumedBefore + 1)
  await waitUntil(() => (runtime.store as unknown as { db: { prepare: (sql: string) => { all: () => { value: unknown }[] } } }).db.prepare('SELECT value FROM outbox').all()
    .map(row => JSON.parse(String(row.value)) as { id: string; status: string }).some(row => row.id === approvalStatusReceiptId(approveRequest.id, 'e02-approve-1') && row.status === 'sent'))
  // The approval's observable action count: exactly one status receipt is emitted, through Dialogue/Outbox.
  expect(approvalStatusRows(approveRequest.id, 'e02-approve-1')).toBe(1)
  // Replay (new event, same id) is refused and does not consume again.
  const approveConsumedAt = approvalRecord(approveRequest.id)!.consumedAt
  sendMsg('e02-approve-2', `批准 ${approveRequest.id}`)
  await new Promise(resolvePromise => setTimeout(resolvePromise, 500))
  expect(approvalRecord(approveRequest.id)?.consumedAt).toBe(approveConsumedAt)
  expect(consumedRecords()).toBe(consumedBefore + 1)
  // Two approval frames for the SAME id queued back-to-back: exactly one may consume.
  const concurrentRequest = runtime.approvals.request({ ...approvalBase, argsDigest: 'args-1b' })
  sendMsg('e02-concurrent-1', `批准 ${concurrentRequest.id}`)
  sendMsg('e02-concurrent-2', `批准 ${concurrentRequest.id}`)
  await waitUntil(() => approvalRecord(concurrentRequest.id)?.consumedAt != null)
  await new Promise(resolvePromise => setTimeout(resolvePromise, 500))
  expect(consumedRecords(), 'the concurrent pair consumes exactly one').toBe(consumedBefore + 2)
  // owner private exact reject ID: the wait is on the PERSISTED revokedAt (record exists first).
  const rejectRequest = runtime.approvals.request({ ...approvalBase, target: 'workspace/readme.md', action: 'write', argsDigest: 'args-2' })
  sendMsg('e02-reject-1', `拒绝 ${rejectRequest.id}`)
  await waitUntil(() => approvalRecord(rejectRequest.id)?.revokedAt != null)
  expect(approvalRecord(rejectRequest.id)?.consumedAt).toBeNull()
  // bare confirmation, non-owner, group message and a stale epoch are all refused (no consumption); each
  // record exists (it was requested through the durable authority) and its consumedAt stays null.
  const bareRequest = runtime.approvals.request({ ...approvalBase, argsDigest: 'args-3' })
  sendMsg('e02-bare', '批准')
  await new Promise(resolvePromise => setTimeout(resolvePromise, 400))
  expect(approvalRecord(bareRequest.id)).toBeDefined()
  expect(approvalRecord(bareRequest.id)?.consumedAt).toBeNull()
  const foreignRequest = runtime.approvals.request({ ...approvalBase, argsDigest: 'args-4' })
  sendMsg('e02-nonowner', `批准 ${foreignRequest.id}`, { userId: 10002 })
  await new Promise(resolvePromise => setTimeout(resolvePromise, 400))
  expect(approvalRecord(foreignRequest.id)).toBeDefined()
  expect(approvalRecord(foreignRequest.id)?.consumedAt).toBeNull()
  const groupRequest = runtime.approvals.request({ ...approvalBase, argsDigest: 'args-5' })
  sendMsg('e02-group-approval', `批准 ${groupRequest.id}`, { group: true })
  await new Promise(resolvePromise => setTimeout(resolvePromise, 500))
  expect(approvalRecord(groupRequest.id)).toBeDefined()
  expect(approvalRecord(groupRequest.id)?.consumedAt).toBeNull()
  const staleRequest = runtime.approvals.request({ ...approvalBase, argsDigest: 'args-6', assignmentId: 'superseded-assignment', ownerEpoch: Math.max(1, ticket.assignments.length - 1) })
  sendMsg('e02-old-epoch', `批准 ${staleRequest.id}`)
  await new Promise(resolvePromise => setTimeout(resolvePromise, 500))
  expect(approvalRecord(staleRequest.id)).toBeDefined()
  expect(approvalRecord(staleRequest.id)?.consumedAt).toBeNull()
  // expired record (durable expiresAt in the past): the handler still refuses to consume it.
  const expiredRequest = runtime.approvals.request({ ...approvalBase, argsDigest: 'args-7' })
  const storedExpired = runtime.store.get(KV.approvals.request(expiredRequest.id))!
  runtime.store.set(KV.approvals.request(expiredRequest.id), { ...storedExpired, expiresAt: '2000-01-01T00:00:00.000Z' })
  sendMsg('e02-expired', `批准 ${expiredRequest.id}`)
  await new Promise(resolvePromise => setTimeout(resolvePromise, 500))
  expect(approvalRecord(expiredRequest.id)).toBeDefined()
  expect(approvalRecord(expiredRequest.id)?.consumedAt).toBeNull()
  // terminal ticket: a late approval cannot consume the last Assignment's ref.
  const terminalRequest = runtime.approvals.request({ ...approvalBase, argsDigest: 'args-8' })
  ;(runtime as unknown as { engine: { stopTicket: (id: string) => void } }).engine.stopTicket(ticket.id)
  await new Promise(resolvePromise => setTimeout(resolvePromise, 300))
  sendMsg('e02-terminal', `批准 ${terminalRequest.id}`)
  await new Promise(resolvePromise => setTimeout(resolvePromise, 500))
  expect(approvalRecord(terminalRequest.id)).toBeDefined()
  expect(approvalRecord(terminalRequest.id)?.consumedAt).toBeNull()
  // Observed successes across the whole matrix: the exact approve and the concurrent pair each consume once.
  // No product tool is bound to these prototype approvals; the Brain tool path is counted separately (2 calls).
  const successfulConsumptions = consumeSpy.mock.results.filter(result => result.type === 'return' && (result.value as { ok?: boolean })?.ok === true).length
  expect(successfulConsumptions).toBe(2)
  expect(consumedRecords()).toBe(consumedBefore + 2)
  socket.close()
  await (runtime as unknown as { stop: () => Promise<void> }).stop()
}, 40_000)
