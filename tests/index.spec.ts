import { expect, it, vi } from 'vitest'
import { Config, type Machine } from '../src/deployment.ts'
import type { ChannelPolicy } from '../src/channel/acl.ts'
import { apply } from '../src/index.ts'

// Stub Runtime to capture the resolved Machine settings, the restart callback and the trusted channel-policy
// accessor `apply` installs (F02: the mock must carry every method apply calls — a missing one fails the test
// before its own assertions, which is how the real Runtime's setChannelPolicySource was misread as missing).
const runtimes = vi.hoisted(() => [] as { machine: Machine; restart: () => void; policySource?: () => ChannelPolicy | undefined }[])
vi.mock('../src/app/runtime.ts', () => ({ Runtime: class {
  ready = Promise.resolve()
  policySource: (() => ChannelPolicy | undefined) | undefined = undefined
  constructor(_ctx: unknown, readonly machine: Machine, readonly restart: () => void) { runtimes.push(this) }
  configured() { return true }
  sources = { register: () => () => {} }
  setCoreSource() {}
  setMyFishCoreSource() {}
  setManagementOwnerIdSource() {}
  // Same signature as the real Runtime: the accessor is re-read on every use, never a snapshot.
  setChannelPolicySource(read: () => ChannelPolicy | undefined): void { this.policySource = read }
  async stop() {}
} }))
/** Simulate the Cordis loader updating a volatile configuration reference in place. */
const commit = (reference: unknown, value: unknown) => { (reference as Record<symbol, (value: unknown) => void>)[Symbol.for('cosmokit.volatile.write')]!(value) }

function context() {
  const handlers = new Map<string, () => void>()
  const configure = vi.fn(() => () => {})
  const describe = vi.fn(() => [])
  const ctx = {
    on: vi.fn((name: string, handler: () => void) => { handlers.set(name, handler) }),
    inject: vi.fn((_services: string[], callback: (child: unknown) => void) => { callback({ effect: (effect: () => unknown) => effect(), settings: { configure } }) }),
    effect: vi.fn(),
    fiber: { restart: vi.fn(async () => {}) },
    get: vi.fn((name: string) => name === 'settings' ? { describe } : undefined),
    logger: { info: vi.fn(), error: vi.fn() },
  }
  return { ctx, handlers, configure, describe }
}

it('reads a limit DSH commits a new value of without a restart, and asks DSH to generate no settings page', async () => {
  const { ctx, handlers, configure } = context()
  const config = Config({ stateDir: '/srv/state', promptMaxChars: 5000 })
  await apply(ctx as never, config)
  expect(configure).toHaveBeenCalledExactlyOnceWith({ auto: false }, ctx.fiber)
  const { machine } = runtimes.at(-1)!
  expect(machine.promptMaxChars.get()).toBe(5000)
  commit(config.promptMaxChars, 8000)
  expect(machine.promptMaxChars.get()).toBe(8000)
  expect(handlers.has('loader/volatile-update')).toBe(false)
  expect(ctx.fiber.restart).not.toHaveBeenCalled()
})

it('asks DSH to read its settings entry again once a restart it started finished', async () => {
  const { ctx, describe } = context()
  let finish = () => {}
  ctx.fiber.restart.mockImplementation(() => new Promise<void>(resolve => { finish = resolve }))
  await apply(ctx as never, Config({ stateDir: '/srv/state' }))
  // Saving a Source account change restarts dsh-superagent, which re-runs setup and refreshes the settings descriptor.
  runtimes.at(-1)!.restart()
  await Promise.resolve()
  expect(describe).not.toHaveBeenCalled()
  finish()
  await vi.waitFor(() => { expect(describe).toHaveBeenCalledTimes(1) })
})

it('refuses keys of the previous configuration before registering anything', async () => {
  const { ctx } = context()
  await expect(apply(ctx as never, Config({ stateDir: '/srv/state', github: { cli: 'gh' } } as never))).rejects.toThrow('github (now on the GitHub Source)')
  expect(ctx.on).not.toHaveBeenCalled()
  expect(ctx.inject).not.toHaveBeenCalled()
})

it('installs the trusted channel-policy accessor that reads the current volatile policy on every call', async () => {
  const { ctx } = context()
  const config = Config({ stateDir: '/srv/state',
    channelPolicy: { ownerIds: ['10001'], allowedGroups: ['20001'], transportToken: 'token-1', hostCapability: 'cap-1' } })
  await apply(ctx as never, config)
  // These mock assertions only prove that `apply` installs an accessor reading the CURRENT volatile configuration;
  // that the real Runtime propagates a revocation to its consumers stays a real-Runtime acceptance duty.
  const source = runtimes.at(-1)!.policySource
  expect(typeof source).toBe('function')
  expect(source?.()).toEqual({ owner_ids: ['10001'], allowed_groups: ['20001'] })
  // A volatile configuration change applies without a restart: the SAME accessor reads the new grants.
  commit(config.channelPolicy, { ownerIds: ['10002'], allowedGroups: ['20001'], transportToken: 'token-2', hostCapability: 'cap-2' })
  expect(source?.()).toEqual({ owner_ids: ['10002'], allowed_groups: ['20001'] })
  // After a revocation it reads the current (revoked) policy — never a snapshot captured at apply time.
  commit(config.channelPolicy, { ownerIds: [], allowedGroups: ['20001'], transportToken: 'token-3', hostCapability: 'cap-3' })
  expect(source?.()).toEqual({ owner_ids: [], allowed_groups: ['20001'] })
})
